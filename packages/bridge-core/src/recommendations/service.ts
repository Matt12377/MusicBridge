import { randomUUID } from 'node:crypto';
import type {
  MousaDaily35Issue,
  MousaDaily35Item,
  MousaFeedbackEventInput,
  MousaFeedbackResult,
  MousaHeartPlaylistPage,
  MousaHeartSourceKind,
  MousaHeartToggleRequest,
  MousaHeartToggleResult,
  MousaLocalArtworkBatchResult,
  MousaLocalChannelId,
  MousaLocalChannelPlaylist,
  MousaLocalChannelPreview,
  MousaLocalChannelPreviewsResult,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts';
import { MOUSA_DAILY35_TARGET_COUNT, MOUSA_LOCAL_CHANNEL_IDS } from '@music-bridge/contracts';
import type { LocalFavoriteRepository } from '../favorites/repository.js';
import type { NeteasePort } from '../netease/types.js';
import { BridgeError } from '../shared/errors.js';
import type { LocalCatalogRecallPort } from './local-catalog-reader.js';
import { buildLocalChannelPlaylist } from './local-channel-recommender.js';
import { generateDaily35Plan, type AudioIndexPort } from './recommender.js';
import { RecommendationsStore } from './store.js';

export const DEFAULT_DAILY35_TIME_ZONE = 'Asia/Shanghai';
const COOLDOWN_DAYS = 28;
const RECENT_ACTIVITY_DAYS = 14;

export interface MobileFavoritesSnapshotItem {
  sourceKind: 'local' | 'netease' | 'mobile';
  sourceEntityId: string;
  entityLevel: 'track' | 'album';
  title: string;
  artists: readonly string[];
  album?: string;
  durationMs?: number;
  artworkUrl?: string;
}

export interface MousaDaily35ServiceOptions {
  store: RecommendationsStore;
  getAccountDomain: () => string;
  /** Audit #20: Optional async identity resolver invoked before archiving when domain is `netease:pending-identity`. */
  ensureAccountIdentity?: () => Promise<void>;
  netease?: NeteasePort;
  localFavorites?: LocalFavoriteRepository;
  getMobileFavoritesSnapshot?: (accountDomain: string) => Promise<readonly MobileFavoritesSnapshotItem[]>;
  localCatalog?: LocalCatalogRecallPort;
  audioIndex?: AudioIndexPort;
  allowDesktopCueSegments?: boolean;
  now?: () => number;
  neteaseRecallBudgetMs?: number;
  neteasePerCallTimeoutMs?: number;
}

export function formatServiceDate(nowMs: number, timeZone = DEFAULT_DAILY35_TIME_ZONE): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(new Date(nowMs));
    const y = parts.find(p => p.type === 'year')?.value;
    const m = parts.find(p => p.type === 'month')?.value;
    const d = parts.find(p => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // 非法时区回退至默认北京时间
  }
  if (timeZone !== DEFAULT_DAILY35_TIME_ZONE) {
    return formatServiceDate(nowMs, DEFAULT_DAILY35_TIME_ZONE);
  }
  const fallback = new Date(nowMs + 8 * 3_600_000);
  return `${fallback.getUTCFullYear()}-${String(fallback.getUTCMonth() + 1).padStart(2, '0')}-${String(fallback.getUTCDate()).padStart(2, '0')}`;
}

function resolveValidTimeZone(raw: string | undefined): string {
  const candidate = raw?.trim();
  if (!candidate) return DEFAULT_DAILY35_TIME_ZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_DAILY35_TIME_ZONE;
  }
}

export class MousaDaily35Service {
  private readonly store: RecommendationsStore;
  private readonly getAccountDomain: () => string;
  private readonly ensureAccountIdentity: (() => Promise<void>) | undefined;
  private readonly netease: NeteasePort | undefined;
  private readonly localFavorites: LocalFavoriteRepository | undefined;
  private readonly getMobileFavoritesSnapshot: ((accountDomain: string) => Promise<readonly MobileFavoritesSnapshotItem[]>) | undefined;
  private readonly localCatalog: LocalCatalogRecallPort | undefined;
  private readonly audioIndex: AudioIndexPort | undefined;
  private readonly allowDesktopCueSegments: boolean;
  private readonly now: () => number;
  private readonly neteaseRecallBudgetMs: number | undefined;
  private readonly neteasePerCallTimeoutMs: number | undefined;
  private readonly localChannelCache = new Map<string, { playlist: MousaLocalChannelPlaylist; seedSalt: number }>();

  // 按 (accountDomain, recommendationDate) 单飞，确保 Mac 与 iPhone 并发首取拿到同一期、同顺序
  private readonly inFlightIssues = new Map<string, Promise<MousaDaily35Issue>>();
  private readonly lastSyncedAt = new Map<string, number>();

  constructor(options: MousaDaily35ServiceOptions) {
    this.store = options.store;
    this.getAccountDomain = options.getAccountDomain;
    this.ensureAccountIdentity = options.ensureAccountIdentity;
    this.netease = options.netease;
    this.localFavorites = options.localFavorites;
    this.getMobileFavoritesSnapshot = options.getMobileFavoritesSnapshot;
    this.localCatalog = options.localCatalog;
    this.audioIndex = options.audioIndex;
    this.allowDesktopCueSegments = options.allowDesktopCueSegments ?? false;
    this.now = options.now ?? (() => Date.now());
    this.neteaseRecallBudgetMs = options.neteaseRecallBudgetMs;
    this.neteasePerCallTimeoutMs = options.neteasePerCallTimeoutMs;
  }

  /**
   * Audit #R04: Deterministically adapt a frozen issue for clients with narrower playability
   * (e.g. `mobile` or `roon`, which cannot play whole-disc CUE segments).
   * Preserves the EXACT SAME `issueId`, `revision`, and order of all already-playable slots,
   * substituting CUE-only slots from the same issue's frozen `daily35_backup_pool` (or omitting if none).
   */
  private isRecordingPlayableForClient(
    recording: MousaRecordingSummary,
    targetClient: 'desktop' | 'mobile' | 'roon',
  ): boolean {
    const allowCue = targetClient === 'desktop' && this.allowDesktopCueSegments;
    return recording.sources.some(src => {
      if (!src.playable) return false;
      if (src.sourceKind === 'netease') return true;
      if (src.sourceKind === 'local') {
        if (!src.isCueSegment) return true;
        return allowCue && Boolean(src.parentTrackId);
      }
      return false;
    });
  }

  private adaptIssueForTargetClient(
    issue: MousaDaily35Issue,
    targetClient: 'desktop' | 'mobile' | 'roon',
  ): MousaDaily35Issue {
    if (issue.status !== 'ready' && issue.status !== 'stale_fallback') return issue;
    const hasUnplayable = issue.items.some(item => !this.isRecordingPlayableForClient(item.recording, targetClient));
    if (!hasUnplayable) return issue;

    const blockedIds = this.store.getBlockedRecordingIds(issue.accountDomain);
    const activeIds = new Set(
      issue.items
        .filter(item => this.isRecordingPlayableForClient(item.recording, targetClient))
        .map(item => item.recording.recordingId),
    );
    const availableBackups = this.store
      .getIssueBackupItems(issue.issueId, issue.accountDomain)
      .filter(
        b =>
          !activeIds.has(b.recording.recordingId) &&
          !blockedIds.has(b.recording.recordingId) &&
          this.isRecordingPlayableForClient(b.recording, targetClient),
      );
    const usedBackupIds = new Set<string>();

    const adaptedItems: MousaDaily35Item[] = [];
    for (const item of issue.items) {
      if (this.isRecordingPlayableForClient(item.recording, targetClient)) {
        adaptedItems.push(item);
        continue;
      }
      const pick =
        availableBackups.find(b => b.slotTier === item.slotTier && !usedBackupIds.has(b.recording.recordingId)) ??
        availableBackups.find(b => !usedBackupIds.has(b.recording.recordingId));
      if (pick) {
        usedBackupIds.add(pick.recording.recordingId);
        activeIds.add(pick.recording.recordingId);
        adaptedItems.push({
          ...pick,
          slotIndex: item.slotIndex,
          slotTier: item.slotTier,
        });
      }
    }

    const tierCounts = { core: 0, adjacent: 0, explore: 0 };
    for (const item of adaptedItems) {
      if (item.slotTier === 'core') tierCounts.core += 1;
      else if (item.slotTier === 'adjacent') tierCounts.adjacent += 1;
      else tierCounts.explore += 1;
    }

    return {
      ...issue,
      tierCounts,
      items: adaptedItems,
    };
  }

  private resolveAccountDomain(override?: string): string {
    const domain = (override ?? this.getAccountDomain()).trim();
    return domain || 'local-default';
  }

  private async resolveAccountDomainReady(override?: string): Promise<string> {
    let domain = this.resolveAccountDomain(override);
    if (!override && domain === 'netease:pending-identity' && this.ensureAccountIdentity) {
      try {
        await this.ensureAccountIdentity();
      } catch {
        // ignore identity fetch failure; caller handles pending domain cleanly
      }
      domain = this.resolveAccountDomain();
    }
    return domain;
  }

  async syncExternalHearts(options: { accountDomain?: string | undefined; force?: boolean | undefined } = {}): Promise<{ synced: number; totalActive: number }> {
    // Audit D08: Resolve stable account identity FIRST; never read or write a shared pending-identity partition!
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    if (accountDomain === 'netease:pending-identity') {
      return { synced: 0, totalActive: 0 };
    }
    const nowMs = this.now();
    const last = this.lastSyncedAt.get(accountDomain) ?? 0;
    if (!options.force && nowMs - last < 60_000) {
      const page = this.store.listAggregatedHearts({ accountDomain, offset: 0, limit: 1 });
      return { synced: 0, totalActive: page.total };
    }

    let synced = 0;

    // 1. 同步网易云红心歌单（完整翻页直至遍历结束；若未证明遍历完严禁执行取消红心对账）
    const MAX_SYNC_PAGES = 1000;
    if (this.netease?.configured) {
      try {
        const activeMap = new Map<string, string>();
        let offset = 0;
        const limit = 100;
        let completedAllPages = false;
        for (let pageIndex = 0; pageIndex < MAX_SYNC_PAGES; pageIndex += 1) {
          const page = await this.netease.getLikedTracks({ offset, limit });
          for (const track of page.items) {
            const rec = this.store.upsertRecordingWithSource({
              title: track.title,
              artists: track.artists,
              album: track.album,
              durationMs: track.durationMs,
              version: track.version,
              artworkUrl: track.artworkUrl,
              source: {
                sourceKind: 'netease',
                sourceEntityId: track.id,
                playable: true,
                ...(track.artworkUrl ? { artworkUrl: track.artworkUrl } : {}),
                trackId: track.id,
              },
              nowMs,
            });
            activeMap.set(track.id, rec.recordingId);
          }
          if (!page.hasMore) {
            completedAllPages = true;
            break;
          }
          if (page.items.length === 0) {
            // 提供方宣称仍有下一页但返回空页：视为未完整遍历，避免误删尾部红心
            completedAllPages = false;
            break;
          }
          offset += page.items.length;
        }
        synced += this.store.reconcileSourceSnapshot({
          accountDomain,
          sourceKind: 'netease',
          entityLevel: 'track',
          activeEntities: activeMap,
          nowMs,
          reconcileRemovals: completedAllPages,
        });
      } catch {
        // 网易云离线或未登录时保留已有账本，不清空
      }
    }

    // 2. 同步桌面端本地/Roon 收藏（严格区分 track 与 album；完整翻页后才允许删除式对账）
    if (this.localFavorites) {
      try {
        const activeTrackMap = new Map<string, string>();
        const activeAlbumMap = new Map<string, string>();
        let offset = 0;
        let completedAllPages = false;
        for (let pageIndex = 0; pageIndex < MAX_SYNC_PAGES; pageIndex += 1) {
          const page = await this.localFavorites.listFavorites(undefined, { offset, limit: 100 });
          for (const item of page.items) {
            if (item.kind !== 'track' && item.kind !== 'album') continue;
            const rec = this.store.upsertRecordingWithSource({
              title: item.title,
              artists: item.artist ? [item.artist] : item.subtitle ? [item.subtitle] : ['未知艺人'],
              album: item.kind === 'album' ? item.title : item.album,
              year: item.year,
              durationMs: item.durationMs,
              version: item.version,
              source: {
                sourceKind: 'roon',
                sourceEntityId: item.favoriteId,
                playable: true,
              },
              nowMs,
            });
            if (item.kind === 'track') {
              activeTrackMap.set(item.favoriteId, rec.recordingId);
            } else {
              activeAlbumMap.set(item.favoriteId, rec.recordingId);
            }
          }
          if (!page.hasMore) {
            completedAllPages = true;
            break;
          }
          if (page.items.length === 0) {
            completedAllPages = false;
            break;
          }
          offset += page.items.length;
        }
        synced += this.store.reconcileSourceSnapshot({
          accountDomain,
          sourceKind: 'roon',
          entityLevel: 'track',
          activeEntities: activeTrackMap,
          nowMs,
          reconcileRemovals: completedAllPages,
        });
        synced += this.store.reconcileSourceSnapshot({
          accountDomain,
          sourceKind: 'roon',
          entityLevel: 'album',
          activeEntities: activeAlbumMap,
          nowMs,
          reconcileRemovals: completedAllPages,
        });
      } catch {
        // 忽略本地收藏读取异常
      }
    }

    // 3. 同步移动端加密收藏快照（我的收藏）
    if (this.getMobileFavoritesSnapshot) {
      try {
        const items = await this.getMobileFavoritesSnapshot(accountDomain);
        const activeMobileTracks = new Map<string, string>();
        const activeMobileAlbums = new Map<string, string>();
        for (const item of items) {
          const rec = this.store.upsertRecordingWithSource({
            title: item.title,
            artists: item.artists,
            album: item.album,
            durationMs: item.durationMs,
            artworkUrl: item.artworkUrl,
            source: {
              sourceKind: item.sourceKind === 'local' ? 'local' : item.sourceKind === 'netease' ? 'netease' : 'mobile',
              sourceEntityId: item.sourceEntityId,
              playable: true,
              ...(item.artworkUrl ? { artworkUrl: item.artworkUrl } : {}),
            },
            nowMs,
          });
          if (item.entityLevel === 'track') {
            activeMobileTracks.set(item.sourceEntityId, rec.recordingId);
          } else {
            activeMobileAlbums.set(item.sourceEntityId, rec.recordingId);
          }
        }
        synced += this.store.reconcileSourceSnapshot({
          accountDomain,
          sourceKind: 'mobile',
          entityLevel: 'track',
          activeEntities: activeMobileTracks,
          nowMs,
        });
        synced += this.store.reconcileSourceSnapshot({
          accountDomain,
          sourceKind: 'mobile',
          entityLevel: 'album',
          activeEntities: activeMobileAlbums,
          nowMs,
        });
      } catch {
        // 移动端加密收藏未初始化时跳过
      }
    }

    this.lastSyncedAt.set(accountDomain, nowMs);
    const page = this.store.listAggregatedHearts({ accountDomain, offset: 0, limit: 1 });
    return { synced, totalActive: page.total };
  }

  async listHearts(options: {
    accountDomain?: string | undefined;
    offset?: number | undefined;
    limit?: number | undefined;
    source?: MousaHeartSourceKind | 'all' | undefined;
    query?: string | undefined;
    autoSync?: boolean | undefined;
  } = {}): Promise<MousaHeartPlaylistPage> {
    // Audit D08: Resolve stable account identity FIRST; never read a shared pending-identity ledger!
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    if (accountDomain === 'netease:pending-identity') {
      return {
        accountDomain,
        items: [],
        total: 0,
        offset,
        limit,
        hasMore: false,
        sourceCounts: { netease: 0, local: 0, roon: 0, mobile: 0 },
      };
    }
    if (options.autoSync !== false) {
      await this.syncExternalHearts({ accountDomain });
    }
    const page = this.store.listAggregatedHearts({
      accountDomain,
      offset,
      limit,
      source: options.source ?? 'all',
      query: options.query,
    });
    return {
      ...page,
      items: page.items.map(entry => ({
        ...entry,
        recording: this.enrichRecordingArtwork(entry.recording),
      })),
    };
  }

  private enrichRecordingArtwork(recording: MousaRecordingSummary): MousaRecordingSummary {
    let sources = recording.sources;
    let remappedArtworkHash: string | undefined;

    // 跨机自愈：若持久化来源里记录的是另一台 Mac（如 M5 Ultra）生成的 UUID，
    // 按声学索引中的 NAS relative_path 实时映射为本机 collection.v1.sqlite 的原生 trackId。
    if (this.localCatalog?.hasTrackId && this.localCatalog?.resolveByRelativePath && (this.audioIndex?.lookupBySourceEntityId || this.audioIndex?.lookupTrackProfile)) {
      let mutated = false;
      const nextSources = recording.sources.map(src => {
        if (src.sourceKind !== 'local') return src;
        const effectiveTid = src.isCueSegment ? (src.parentTrackId ?? src.trackId) : (src.trackId ?? src.sourceEntityId);
        if (!effectiveTid || this.localCatalog!.hasTrackId!(effectiveTid)) return src;
        const profile = this.audioIndex!.lookupBySourceEntityId?.(src.sourceEntityId)
          ?? this.audioIndex!.lookupTrackProfile?.({
            recordingId: recording.recordingId,
            title: recording.title,
            artists: recording.artists,
            ...(recording.album ? { album: recording.album } : {}),
          });
        if (!profile?.relativePath) return src;
        const localHit = this.localCatalog!.resolveByRelativePath!(profile.relativePath,{
          title:profile.title,artists:profile.artists,album:profile.album,year:profile.year,
          isCueSegment:profile.isCueSegment,durationMs:profile.durationMs,
        });
        if (!localHit) return src;
        mutated = true;
        if (!remappedArtworkHash && localHit.artworkContentHash) {
          remappedArtworkHash = localHit.artworkContentHash;
        }
        return src.isCueSegment
          ? { ...src, parentTrackId: localHit.trackId, trackId: localHit.trackId }
          : { ...src, sourceEntityId: localHit.trackId, trackId: localHit.trackId };
      });
      if (mutated) sources = nextSources;
    }

    const sourceArtworkUrl = !recording.artworkUrl
      ? sources.find(s => typeof s.artworkUrl === 'string' && s.artworkUrl.length > 0)?.artworkUrl
      : undefined;
    const artworkUrl = recording.artworkUrl ?? sourceArtworkUrl;

    let localArtworkHash = recording.localArtworkHash;
    if (!artworkUrl && !localArtworkHash) {
      if (remappedArtworkHash) {
        localArtworkHash = remappedArtworkHash;
      } else if (this.localCatalog?.resolveTrackArtworkHash) {
        const localSrc = sources.find(s => s.sourceKind === 'local');
        if (localSrc) {
          localArtworkHash = this.localCatalog.resolveTrackArtworkHash(
            localSrc.parentTrackId ?? localSrc.trackId ?? localSrc.sourceEntityId,
          );
        }
      }
    }

    if (
      sources === recording.sources
      && artworkUrl === recording.artworkUrl
      && localArtworkHash === recording.localArtworkHash
    ) {
      return recording;
    }
    return {
      ...recording,
      sources,
      ...(artworkUrl ? { artworkUrl } : {}),
      ...(localArtworkHash ? { localArtworkHash } : {}),
    };
  }

  private enrichIssueArtwork(issue: MousaDaily35Issue): MousaDaily35Issue {
    if (!issue.items.length || (!this.localCatalog?.resolveTrackArtworkHash && !this.localCatalog?.resolveByRelativePath)) {
      return issue;
    }
    return {
      ...issue,
      items: issue.items.map(item => ({
        ...item,
        recording: this.enrichRecordingArtwork(item.recording),
      })),
    };
  }

  async toggleHeart(
    request: MousaHeartToggleRequest,
    options: { accountDomain?: string; propagateToUpstream?: boolean } = {},
  ): Promise<MousaHeartToggleResult> {
    // Audit D08: Confirm stable account identity BEFORE mutating heart ledger; reject pending-identity writes!
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    if (accountDomain === 'netease:pending-identity') {
      throw new BridgeError(
        'ACCOUNT_PROFILE_UNAVAILABLE',
        '网易云账号身份仍在确认中，暂不可写入红心账本，请稍后重试。',
        { httpStatus: 503 },
      );
    }
    const nowMs = this.now();

    const summary = this.store.upsertRecordingWithSource({
      recordingId: request.recordingId,
      title: request.title,
      artists: request.artists,
      album: request.album,
      year: request.year,
      durationMs: request.durationMs,
      version: request.version,
      artworkUrl: request.artworkUrl,
      source: {
        sourceKind: request.sourceKind,
        sourceEntityId: request.sourceEntityId,
        playable: !request.isCueSegment,
        ...(request.audioFormat !== undefined ? { audioFormat: request.audioFormat } : {}),
        ...(request.isCueSegment !== undefined ? { isCueSegment: request.isCueSegment } : {}),
        ...(request.artworkUrl !== undefined ? { artworkUrl: request.artworkUrl } : {}),
        trackId: request.sourceEntityId,
      },
      nowMs,
    });

    const entityLevel = request.entityLevel ?? 'track';
    const shouldClearAll = !request.liked && request.clearAllSources === true;

    // 收集需要同步到网易云上游的曲目 ID（跨源取消红心时，把该录音关联的活跃网易云红心一并取消）
    if (options.propagateToUpstream && this.netease?.configured) {
      const neteaseIdsToSync = new Set<string>();
      if (request.sourceKind === 'netease') {
        neteaseIdsToSync.add(request.sourceEntityId);
      }
      if (shouldClearAll) {
        const activeRows = this.store.listActiveHeartSourcesForRecording(accountDomain, summary.recordingId, entityLevel);
        for (const row of activeRows) {
          if (row.sourceKind === 'netease') neteaseIdsToSync.add(row.sourceEntityId);
        }
      }
      for (const neteaseId of neteaseIdsToSync) {
        try {
          await this.netease.likeTrack(neteaseId, request.liked);
        } catch {
          // 网易云上游偶发失败/风控时仍保留 Mousa 红心账本操作，避免手机或桌面红心回弹
        }
      }
    }

    const state = shouldClearAll
      ? this.store.clearAllHeartSourcesForRecording({
          accountDomain,
          recordingId: summary.recordingId,
          entityLevel,
          idempotencyKey: request.idempotencyKey,
          nowMs,
        })
      : this.store.setHeartSourceState({
          accountDomain,
          recordingId: summary.recordingId,
          sourceKind: request.sourceKind,
          sourceEntityId: request.sourceEntityId,
          entityLevel,
          liked: request.liked,
          sourceLikedAt: request.sourceLikedAt,
          idempotencyKey: request.idempotencyKey,
          nowMs,
        });

    if (entityLevel === 'track') {
      this.store.recordFeedbackEvent({
        eventId: randomUUID(),
        accountDomain,
        event: {
          eventType: request.liked ? 'heart' : 'unheart',
          recordingId: summary.recordingId,
          playbackOrigin: 'heart-playlist',
          ...(request.idempotencyKey ? { idempotencyKey: `heart-ev:${request.idempotencyKey}` } : {}),
        },
        nowMs,
      });
    }

    return {
      recordingId: summary.recordingId,
      aggregatedLiked: state.aggregatedLiked,
      activeSources: state.activeSources,
      ...(state.entry ? { entry: state.entry } : {}),
    };
  }

  async getDaily35Issue(options: {
    accountDomain?: string | undefined;
    timeZone?: string | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
    skipExternalSync?: boolean | undefined;
    refresh?: boolean | undefined;
  } = {}): Promise<MousaDaily35Issue> {
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    const timeZone = resolveValidTimeZone(options.timeZone);
    const nowMs = this.now();
    const recommendationDate = formatServiceDate(nowMs, timeZone);

    // Audit #20: Never archive a persistent Daily 35 issue under an unresolved pending-identity key!
    if (accountDomain === 'netease:pending-identity') {
      return {
        issueId: `pending-identity:${recommendationDate}`,
        accountDomain,
        recommendationDate,
        timeZone,
        revision: 1,
        status: 'needs_seed',
        seedCount: 0,
        targetCount: MOUSA_DAILY35_TARGET_COUNT,
        generatedAt: nowMs,
        tierCounts: { core: 0, adjacent: 0, explore: 0 },
        items: [],
      };
    }

    // 若当日已出榜：如果已带声学索引版本（或当前仍无声学索引），直接返回同一期同顺序；
    // 仅当旧期无声学索引而本机刚刚接通新声学索引时，执行一次性原地升级。
    // Audit #R04: 无论命中缓存还是合流在途生成，返回前均按 targetClient 保证每条槽位均可播！
    const targetClient = options.targetClient ?? 'desktop';
    const liveIndexVersion = this.audioIndex?.indexVersion;
    const forceRefresh = options.refresh === true;
    const existing = this.store.getIssueByDate(accountDomain, recommendationDate);
    const shouldUpgradeUnindexed = Boolean(existing && !existing.indexVersion && liveIndexVersion);
    if (existing && !shouldUpgradeUnindexed && !forceRefresh) {
      return this.enrichIssueArtwork(this.adaptIssueForTargetClient(existing, targetClient));
    }

    const flightKey = forceRefresh
      ? `${accountDomain}::${recommendationDate}::refresh:${existing?.revision ?? 0}`
      : `${accountDomain}::${recommendationDate}`;
    const pending = this.inFlightIssues.get(flightKey);
    if (pending) {
      return this.enrichIssueArtwork(this.adaptIssueForTargetClient(await pending, targetClient));
    }

    const job = (async (): Promise<MousaDaily35Issue> => {
      if (!options.skipExternalSync) {
        let syncTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.syncExternalHearts({ accountDomain }).catch(() => undefined),
            new Promise<void>(resolve => {
              syncTimer = setTimeout(resolve, 8_000);
              if (typeof syncTimer === 'object' && syncTimer !== null && 'unref' in syncTimer && typeof syncTimer.unref === 'function') {
                syncTimer.unref();
              }
            }),
          ]);
        } finally {
          if (syncTimer !== undefined) clearTimeout(syncTimer);
        }
      }
      const seeds = this.store.getActiveHeartSeeds(accountDomain);
      if (seeds.length === 0) {
        // 无任何红心：不生成空日榜占位（这样当用户点下首颗红心时当天立即出榜！）
        return {
          issueId: `needs-seed:${recommendationDate}`,
          accountDomain,
          recommendationDate,
          timeZone,
          revision: 1,
          status: 'needs_seed',
          seedCount: 0,
          targetCount: MOUSA_DAILY35_TARGET_COUNT,
          generatedAt: nowMs,
          tierCounts: { core: 0, adjacent: 0, explore: 0 },
          items: [],
        };
      }

      try {
        const blockedIds = this.store.getBlockedRecordingIds(accountDomain);
        const cooldownIds = new Set(this.store.getRecentRecommendedRecordingIds(
          accountDomain,
          nowMs - COOLDOWN_DAYS * 86_400_000,
        ));
        if (forceRefresh && existing) {
          for (const item of existing.items) {
            cooldownIds.add(item.recording.recordingId);
          }
        }
        const recentActivity = this.store.getRecentLearningActivity(
          accountDomain,
          nowMs - RECENT_ACTIVITY_DAYS * 86_400_000,
        );
        const languageStats = this.store.getLanguageFeedbackStats(accountDomain);
        const granularFeedback = this.store.getGranularFeedbackSignals(
          accountDomain,
          nowMs - 30 * 86_400_000,
        );
        const refreshRevision = forceRefresh ? (existing ? existing.revision + 1 : 1) : undefined;

        const plan = await generateDaily35Plan({
          store: this.store,
          accountDomain,
          recommendationDate,
          seeds,
          recentActivity,
          languageStats,
          granularFeedback,
          blockedIds,
          cooldownIds,
          targetClient,
          allowDesktopCueSegments: this.allowDesktopCueSegments,
          netease: this.netease,
          localCatalog: this.localCatalog,
          audioIndex: this.audioIndex,
          nowMs,
          ...(refreshRevision !== undefined ? { refreshRevision } : {}),
          ...(this.neteaseRecallBudgetMs !== undefined ? { neteaseRecallBudgetMs: this.neteaseRecallBudgetMs } : {}),
          ...(this.neteasePerCallTimeoutMs !== undefined ? { neteasePerCallTimeoutMs: this.neteasePerCallTimeoutMs } : {}),
        });

        if (plan.items.length === 0) {
          // 所有外部与本地候选均不可达时，展示带真实日期的上一期缓存
          const previous = this.store.getLatestIssue(accountDomain);
          if (previous) {
            return { ...previous, status: 'stale_fallback' };
          }
          return {
            issueId: `empty:${recommendationDate}`,
            accountDomain,
            recommendationDate,
            timeZone,
            revision: 1,
            status: 'ready',
            seedCount: seeds.length,
            targetCount: MOUSA_DAILY35_TARGET_COUNT,
            generatedAt: nowMs,
            tierCounts: { core: 0, adjacent: 0, explore: 0 },
            items: [],
          };
        }

        return this.store.saveIssue({
          // Audit #R07: Keep existing issueId on in-place acoustic upgrade or explicit refresh!
          issueId: (shouldUpgradeUnindexed || forceRefresh) && existing ? existing.issueId : `d35:${recommendationDate}:${randomUUID().slice(0, 8)}`,
          accountDomain,
          recommendationDate,
          timeZone,
          status: 'ready',
          seedCount: seeds.length,
          targetCount: MOUSA_DAILY35_TARGET_COUNT,
          indexVersion: plan.indexVersion,
          replaceIfUnindexed: shouldUpgradeUnindexed,
          replaceExisting: forceRefresh,
          generatedAt: nowMs,
          items: plan.items,
          backupPool: plan.backupPool,
        });
      } catch {
        const previous = this.store.getLatestIssue(accountDomain);
        if (previous) {
          return { ...previous, status: 'stale_fallback' };
        }
        throw new Error('今日 35 首生成暂不可用，请稍后重试。');
      }
    })();

    this.inFlightIssues.set(flightKey, job);
    try {
      return this.enrichIssueArtwork(this.adaptIssueForTargetClient(await job, targetClient));
    } finally {
      if (this.inFlightIssues.get(flightKey) === job) {
        this.inFlightIssues.delete(flightKey);
      }
    }
  }

  async submitFeedback(options: {
    accountDomain?: string | undefined;
    events: readonly MousaFeedbackEventInput[];
    timeZone?: string | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
  }): Promise<MousaFeedbackResult> {
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    const timeZone = resolveValidTimeZone(options.timeZone);
    const nowMs = this.now();
    const recommendationDate = formatServiceDate(nowMs, timeZone);

    if (accountDomain === 'netease:pending-identity') {
      return {
        accepted: 0,
        deduplicated: 0,
        replacedSlots: [],
      };
    }

    let accepted = 0;
    let deduplicated = 0;
    let latestIssue: MousaDaily35Issue | undefined;
    const replacedSlots = new Set<number>();

    for (const event of options.events) {
      const result = this.store.recordFeedbackEvent({
        eventId: randomUUID(),
        accountDomain,
        event,
        nowMs,
      });
      if (result.accepted) {
        accepted += 1;
      } else {
        deduplicated += 1;
        continue;
      }

      if (event.eventType === 'dislike_recording') {
        const swapped = this.store.blockRecordingAndReplaceSlot({
          accountDomain,
          recordingId: event.recordingId,
          recommendationDate,
          nowMs,
        });
        if (swapped.issue) latestIssue = swapped.issue;
        for (const slot of swapped.replacedSlots) replacedSlots.add(slot);
      }
    }

    // Audit D07: Always adapt feedback issue replies to the requesting targetClient!
    // If targetClient was not provided, omit `issue` so the client re-fetches its own target view cleanly.
    const adaptedIssue =
      latestIssue && options.targetClient
        ? this.enrichIssueArtwork(this.adaptIssueForTargetClient(latestIssue, options.targetClient))
        : undefined;

    return {
      accepted,
      deduplicated,
      ...(adaptedIssue ? { issue: adaptedIssue } : {}),
      ...(replacedSlots.size > 0 ? { replacedSlots: [...replacedSlots].sort((a, b) => a - b) } : {}),
    };
  }

  getProfileSummary(accountDomainOverride?: string): MousaTasteProfileSummary {
    const resolvedDomain = this.resolveAccountDomain(accountDomainOverride);
    const accountDomain = resolvedDomain === 'netease:pending-identity' ? '__pending-identity-isolated__' : resolvedDomain;
    let topGenres: Array<{ genre: string; weight: number }> | undefined;
    if (this.audioIndex?.computeSeedGenreWeights) {
      try {
        const seeds = this.store.getActiveHeartSeeds(accountDomain);
        const weights = this.audioIndex.computeSeedGenreWeights(
          seeds.slice(0, 80).map(s => ({
            recordingId: s.recording.recordingId,
            title: s.recording.title,
            artists: s.recording.artists,
            ...(s.recording.album ? { album: s.recording.album } : {}),
          })),
        );
        topGenres = [...weights.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([genre, weight]) => ({ genre, weight: Number(weight.toFixed(2)) }));
      } catch {
        topGenres = undefined;
      }
    }
    const stats = this.audioIndex?.getIndexStats?.() ?? null;
    return this.store.getProfileSummary(accountDomain, this.audioIndex?.indexVersion, topGenres, stats);
  }

  getLocalChannelPlaylist(options: {
    channelId: MousaLocalChannelId;
    refresh?: boolean | undefined;
    targetCount?: number | undefined;
    timeZone?: string | undefined;
    accountDomain?: string | undefined;
  }): MousaLocalChannelPlaylist {
    const accountDomain = this.resolveAccountDomain(options.accountDomain);
    const timeZone = resolveValidTimeZone(options.timeZone);
    const nowMs = this.now();
    const generatedDate = formatServiceDate(nowMs, timeZone);
    const targetCount = options.targetCount ?? MOUSA_DAILY35_TARGET_COUNT;
    const cacheKey = `${accountDomain}::${options.channelId}::${generatedDate}`;
    const existing = this.localChannelCache.get(cacheKey);

    if (existing && !options.refresh && existing.playlist.targetCount === targetCount) {
      // 刷新最新红心状态后直接返回当日缓存（毫秒级切换频道）
      const refreshedItems = existing.playlist.items.map(item => {
        const state = this.store.getAggregatedHeartState(accountDomain, item.recording.recordingId);
        return {
          ...item,
          aggregatedLiked: state.aggregatedLiked,
          activeHeartSources: state.activeSources,
        };
      });
      return { ...existing.playlist, items: refreshedItems };
    }

    const playableTracks = this.localCatalog?.listAllPlayableTracks?.() ?? [];
    const profile = this.store.getProfileSummary(accountDomain, this.audioIndex?.indexVersion);
    const heartedArtistWeights = new Map<string, number>();
    for (const entry of profile.topArtists) {
      const k = entry.artist.normalize('NFKC').toLowerCase().replace(/[\s\-_()[\]【】（）·•.,'"!?/&+]+/gu, '').trim();
      if (k) heartedArtistWeights.set(k, entry.weight);
    }
    const blockedRecordingIds = this.store.getBlockedRecordingIds(accountDomain);
    const seedSalt = options.refresh ? (existing ? existing.seedSalt + 1 : 1) : 0;
    const previousTrackIds = options.refresh && existing
      ? new Set(existing.playlist.items.map(i => i.localTrackId))
      : undefined;

    const playlist = buildLocalChannelPlaylist({
      channelId: options.channelId,
      accountDomain,
      generatedDate,
      seedSalt,
      targetCount,
      nowMs,
      playableTracks,
      heartedArtistWeights,
      blockedRecordingIds,
      ...(previousTrackIds ? { previousTrackIds } : {}),
      heartLookup: (recordingId) => {
        const state = this.store.getAggregatedHeartState(accountDomain, recordingId);
        return {
          aggregatedLiked: state.aggregatedLiked,
          activeHeartSources: state.activeSources,
        };
      },
    });

    this.localChannelCache.set(cacheKey, { playlist, seedSalt });
    return playlist;
  }

  getLocalChannelPreviews(options: {
    timeZone?: string | undefined;
    accountDomain?: string | undefined;
  } = {}): MousaLocalChannelPreviewsResult {
    const channels: MousaLocalChannelPreview[] = [];
    for (const channelId of MOUSA_LOCAL_CHANNEL_IDS) {
      const playlist = this.getLocalChannelPlaylist({
        channelId,
        timeZone: options.timeZone,
        accountDomain: options.accountDomain,
      });
      const distinctHashes: string[] = [];
      const seen = new Set<string>();
      for (const item of playlist.items) {
        const hash = item.recording.localArtworkHash;
        if (hash && !seen.has(hash)) {
          seen.add(hash);
          distinctHashes.push(hash);
          if (distinctHashes.length >= 4) break;
        }
      }
      channels.push({
        channelId,
        totalMatched: playlist.totalMatched,
        artworkHashes: distinctHashes,
      });
    }
    return { channels };
  }

  getLocalArtworkBatch(options: {
    hashes?: readonly string[] | undefined;
    trackIds?: readonly string[] | undefined;
  }): MousaLocalArtworkBatchResult {
    const items = this.localCatalog?.getArtworkBatch?.({
      hashes: options.hashes,
      trackIds: options.trackIds,
    }) ?? {};
    return { items };
  }
}
