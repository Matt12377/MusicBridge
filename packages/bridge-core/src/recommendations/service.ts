import { randomUUID } from 'node:crypto';
import type {
  MousaDaily35Issue,
  MousaDaily35Item,
  MousaFeedbackEventInput,
  MousaFeedbackResult,
  MousaHeartbeatFeedbackResult,
  MousaHeartbeatFeedbackSignal,
  MousaHeartbeatMode,
  MousaHeartbeatNextResult,
  MousaHeartbeatSessionBatch,
  MousaHeartPlaylistPage,
  MousaHeartSourceKind,
  MousaHeartToggleRequest,
  MousaHeartToggleResult,
  MousaLocalArtworkBatchResult,
  MousaLocalChannelId,
  MousaLocalChannelPlaylist,
  MousaLocalChannelPreview,
  MousaLocalChannelPreviewsResult,
  MousaRecentLocalAlbumsResult,
  MousaRecordingSourceRef,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts';
import { MOUSA_DAILY35_TARGET_COUNT, MOUSA_LOCAL_CHANNEL_IDS } from '@music-bridge/contracts';
import type { SemanticInsightLookup } from '../music-analysis/music-analysis-service.js';
import type { LocalFavoriteRepository } from '../favorites/repository.js';
import type { NeteasePort } from '../netease/types.js';
import { BridgeError } from '../shared/errors.js';
import { collectDaily35CloudTasteSignals } from './cloud-taste.js';
import { HeartbeatRadioEngine } from './heartbeat.js';
import type { LocalCatalogRecallPort } from './local-catalog-reader.js';
import { buildLocalChannelPlaylist } from './local-channel-recommender.js';
import { buildPersonalTasteModel } from './personal-taste.js';
import { generateDaily35Plan, type AudioIndexPort } from './recommender.js';
import { DEFAULT_DAILY35_POLICY } from './reranker.js';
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
  /** 显式开启只读网易云协同口味融合与 v3 策略（默认 false，确保单测与离线隔离环境严格零外网）。 */
  enableCloudTaste?: boolean;
  localFavorites?: LocalFavoriteRepository;
  getMobileFavoritesSnapshot?: (accountDomain: string) => Promise<readonly MobileFavoritesSnapshotItem[]>;
  localCatalog?: LocalCatalogRecallPort;
  audioIndex?: AudioIndexPort;
  getSemanticInsights?: () => SemanticInsightLookup | null | undefined;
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

const MOBILE_LOCAL_TRACK_ID_RE = /^(?:mt|lt):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[0-9a-f-]+$/iu;

function normalizeLocalTrackEntityId(rawId: string): string {
  const trimmed = rawId.trim();
  const match = MOBILE_LOCAL_TRACK_ID_RE.exec(trimmed);
  return match ? match[1]! : trimmed;
}

export class MousaDaily35Service {
  private readonly store: RecommendationsStore;
  private readonly getAccountDomain: () => string;
  private readonly ensureAccountIdentity: (() => Promise<void>) | undefined;
  private readonly netease: NeteasePort | undefined;
  private readonly enableCloudTaste: boolean;
  private readonly neteaseRecallBudgetMs: number | undefined;
  private readonly neteasePerCallTimeoutMs: number | undefined;
  private readonly localCatalog: LocalCatalogRecallPort | undefined;
  private readonly audioIndex: AudioIndexPort | undefined;
  private readonly getSemanticInsights: (() => SemanticInsightLookup | null | undefined) | undefined;
  private readonly allowDesktopCueSegments: boolean;
  private readonly now: () => number;
  private readonly heartbeatEngine: HeartbeatRadioEngine;
  private readonly localChannelCache = new Map<string, { playlist: MousaLocalChannelPlaylist; seedSalt: number }>();
  private readonly localChannelPreviewsCache = new Map<string, { fetchedAt: number; result: MousaLocalChannelPreviewsResult }>();
  private readonly inFlightChannelPreviews = new Map<string, Promise<MousaLocalChannelPreviewsResult>>();
  private readonly profileSummaryCache = new Map<string, { fetchedAt: number; indexVersion: string | undefined; summary: MousaTasteProfileSummary }>();
  private readonly localOnlyIssuesCache = new Map<string, { fetchedAt: number; issue: MousaDaily35Issue }>();

  // 按 (accountDomain, recommendationDate) 单飞，确保 Mac 与 iPhone 并发首取拿到同一期、同顺序
  private readonly inFlightIssues = new Map<string, Promise<MousaDaily35Issue>>();

  constructor(options: MousaDaily35ServiceOptions) {
    this.store = options.store;
    this.getAccountDomain = options.getAccountDomain;
    this.ensureAccountIdentity = options.ensureAccountIdentity;
    this.enableCloudTaste = options.enableCloudTaste === true;
    this.netease = this.enableCloudTaste ? options.netease : undefined;
    this.neteaseRecallBudgetMs = options.neteaseRecallBudgetMs;
    this.neteasePerCallTimeoutMs = options.neteasePerCallTimeoutMs;
    this.localCatalog = options.localCatalog;
    this.audioIndex = options.audioIndex;
    this.getSemanticInsights = options.getSemanticInsights;
    this.allowDesktopCueSegments = options.allowDesktopCueSegments ?? false;
    this.now = options.now ?? (() => Date.now());
    this.heartbeatEngine = new HeartbeatRadioEngine({
      store: this.store,
      localCatalog: this.localCatalog,
      audioIndex: this.audioIndex,
      getSemanticInsights: this.getSemanticInsights,
      netease: this.netease,
      enableCloudTaste: this.enableCloudTaste,
      allowDesktopCueSegments: this.allowDesktopCueSegments,
      enrichRecording: rec => this.enrichRecordingArtwork(rec),
      now: this.now,
    });
  }

  private get targetPolicyVersion(): string {
    return this.enableCloudTaste ? 'daily35-radar-v3.0' : DEFAULT_DAILY35_POLICY.policyVersion;
  }

  invalidateLocalChannelCache(): void {
    this.localChannelCache.clear();
    this.localChannelPreviewsCache.clear();
    this.localOnlyIssuesCache.clear();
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
    const blockedIds = this.store.getBlockedRecordingIds(issue.accountDomain);
    const resolve = (item: MousaDaily35Item) => {
      if (!item.radarKind || !this.localCatalog?.hasTrackId || !item.recording.sources.some(s =>
        s.sourceKind === 'local' && !this.localCatalog!.hasTrackId!(s.parentTrackId ?? s.trackId ?? s.sourceEntityId))) return item;
      return { ...item, recording: this.enrichRecordingArtwork(item.recording, true) };
    };
    const resolved = issue.items.map(resolve);
    const eligible = (item: MousaDaily35Item) => !blockedIds.has(item.recording.recordingId)
      && this.isRecordingPlayableForClient(item.recording, targetClient)
      && (!item.radarKind || item.recording.sources.some(src => src.sourceKind !== 'local'
        || !this.localCatalog?.hasTrackId || this.localCatalog.hasTrackId(src.parentTrackId ?? src.trackId ?? src.sourceEntityId)));
    if (resolved.every(eligible)) return { ...issue, items: resolved };
    const activeIds = new Set(
      resolved
        .filter(eligible)
        .map(item => item.recording.recordingId),
    );
    const availableBackups = this.store
      .getIssueBackupItems(issue.issueId, issue.accountDomain)
      .map(resolve)
      .filter(
        b =>
          !activeIds.has(b.recording.recordingId) &&
          eligible(b),
      );
    const usedBackupIds = new Set<string>();

    const adaptedItems: MousaDaily35Item[] = [];
    for (const item of resolved) {
      if (eligible(item)) {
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
          // 保留备用曲真实分组，同时记录原主单槽位录音 ID 与替补标识，确保手机端反馈归因到实际播放录音。
          slotTier: pick.slotTier,
          canonicalRecordingId: item.recording.recordingId,
          isBackupReplacement: true,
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
      familiarityCounts: {
        unheard: adaptedItems.filter(i => i.familiarity === 'unheard_in_mousa').length,
        heardUnhearted: adaptedItems.filter(i => i.familiarity === 'heard_unhearted' || i.familiarity === 'long_unheard').length,
        hearted: adaptedItems.filter(i => i.familiarity === 'hearted').length,
      },
      items: adaptedItems,
    };
  }

  private resolveAccountDomain(override?: string): string {
    const domain = (override ?? this.getAccountDomain()).trim();
    return domain || 'mousa:owner';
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

  /**
   * D35-05：已彻底切断网易云/Roon 外部红心双向同步。
   * 保留方法签名以兼容旧客户端与 IPC 调用，直接返回当前 Mousa 私人红心总数，绝不拉取或覆盖平台红心。
   */
  async syncExternalHearts(options: { accountDomain?: string | undefined; force?: boolean | undefined } = {}): Promise<{ synced: number; totalActive: number }> {
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    if (accountDomain === 'netease:pending-identity') {
      return { synced: 0, totalActive: 0 };
    }
    const page = this.store.listAggregatedHearts({ accountDomain, offset: 0, limit: 1 });
    return { synced: 0, totalActive: page.total };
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

  private enrichRecordingArtwork(recording: MousaRecordingSummary, strictEdition = false): MousaRecordingSummary {
    let sources = recording.sources;
    let remappedArtworkHash: string | undefined;

    // 兼容历史手机端误存的临时 mt:/lt: 地址，统一还原为本机 collection 原生 trackId UUID 并去重。
    if (sources.some(src => src.sourceKind === 'local' && (MOBILE_LOCAL_TRACK_ID_RE.test(src.sourceEntityId) || (src.trackId ? MOBILE_LOCAL_TRACK_ID_RE.test(src.trackId) : false)))) {
      const deduped: MousaRecordingSourceRef[] = [];
      const seenLocal = new Map<string, number>();
      for (const src of sources) {
        if (src.sourceKind !== 'local') {
          deduped.push(src);
          continue;
        }
        const normEntity = normalizeLocalTrackEntityId(src.sourceEntityId);
        const normTrack = src.trackId ? normalizeLocalTrackEntityId(src.trackId) : normEntity;
        const normalized: MousaRecordingSourceRef = {
          ...src,
          sourceEntityId: normEntity,
          trackId: normTrack,
        };
        const key = `${normalized.isCueSegment ? 'cue' : 'track'}:${normTrack}`;
        const existingIdx = seenLocal.get(key);
        if (existingIdx === undefined) {
          seenLocal.set(key, deduped.length);
          deduped.push(normalized);
        } else {
          const prev = deduped[existingIdx]!;
          deduped[existingIdx] = {
            ...prev,
            playable: prev.playable || normalized.playable,
            ...(prev.editionLabel || normalized.editionLabel ? { editionLabel: prev.editionLabel ?? normalized.editionLabel } : {}),
            ...(prev.audioFormat || normalized.audioFormat ? { audioFormat: prev.audioFormat ?? normalized.audioFormat } : {}),
            ...(prev.artworkUrl || normalized.artworkUrl ? { artworkUrl: prev.artworkUrl ?? normalized.artworkUrl } : {}),
            ...(prev.albumId || normalized.albumId ? { albumId: prev.albumId ?? normalized.albumId } : {}),
          };
        }
      }
      sources = deduped;
    }

    // 跨机自愈：若持久化来源里记录的是另一台 Mac（如 M5 Ultra）生成的 UUID，
    // 按声学索引中的 NAS relative_path 实时映射为本机 collection.v1.sqlite 的原生 trackId。
    if (this.localCatalog?.hasTrackId && this.localCatalog?.resolveByRelativePath && (this.audioIndex?.lookupBySourceEntityId || this.audioIndex?.lookupTrackProfile)) {
      let mutated = false;
      const nextSources = sources.map(src => {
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
        const exactSource = profile.sourceEntityId === src.sourceEntityId
          || (!src.isCueSegment && !profile.isCueSegment && profile.localTrackId === effectiveTid);
        if (strictEdition && !exactSource) return src;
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

  private upgradeIssueItemLocalFirst(item: MousaDaily35Item): MousaDaily35Item {
    if (!this.enableCloudTaste || !this.localCatalog?.matchTrackToLocal) return item;
    if (item.recording.sources.some(s => s.sourceKind === 'local' && s.playable)) return item;
    const hit = this.localCatalog.matchTrackToLocal({
      title: item.recording.title,
      artists: item.recording.artists,
      ...(item.recording.album ? { album: item.recording.album } : {}),
      ...(item.recording.durationMs ? { durationMs: item.recording.durationMs } : {}),
      versionMarkers: item.recording.versionMarkers,
    });
    if (!hit) return item;
    const localSrc: MousaRecordingSourceRef = {
      sourceKind: 'local',
      sourceEntityId: hit.trackId,
      trackId: hit.trackId,
      playable: hit.playableDirect,
      isCueSegment: hit.isCueSegment,
      ...(hit.audioFormat ? { audioFormat: hit.audioFormat } : {}),
      ...(hit.editionLabel ? { editionLabel: hit.editionLabel } : {}),
    };
    return {
      ...item,
      recording: {
        ...item.recording,
        sources: [localSrc, ...item.recording.sources],
        ...(item.recording.localArtworkHash || !hit.artworkContentHash ? {} : { localArtworkHash: hit.artworkContentHash }),
      },
    };
  }

  private enrichIssueArtwork(issue: MousaDaily35Issue): MousaDaily35Issue {
    const canLocalUpgrade = this.enableCloudTaste && issue.policyVersion === 'daily35-radar-v3.0' && Boolean(this.localCatalog?.matchTrackToLocal);
    if (!issue.items.length || (!canLocalUpgrade && !this.localCatalog?.resolveTrackArtworkHash && !this.localCatalog?.resolveByRelativePath)) {
      return issue;
    }
    return {
      ...issue,
      items: issue.items.map(item => {
        const enriched: MousaDaily35Item = {
          ...item,
          recording: this.enrichRecordingArtwork(item.recording, !!item.radarKind),
        };
        return canLocalUpgrade ? this.upgradeIssueItemLocalFirst(enriched) : enriched;
      }),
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
    const normalizedSourceEntityId = request.sourceKind === 'local'
      ? normalizeLocalTrackEntityId(request.sourceEntityId)
      : request.sourceEntityId;

    // 来自日榜的已核实录音不能在点红心时丢掉 CUE 范围或发行版。
    const known = request.recordingId ? this.store.getRecordingSummary(request.recordingId) : undefined;
    const summary = known?.sources.some(src => src.sourceKind === request.sourceKind
      && src.sourceEntityId === normalizedSourceEntityId) ? known : this.store.upsertRecordingWithSource({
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
        sourceEntityId: normalizedSourceEntityId,
        playable: !request.isCueSegment,
        ...(request.audioFormat !== undefined ? { audioFormat: request.audioFormat } : {}),
        ...(request.isCueSegment !== undefined ? { isCueSegment: request.isCueSegment } : {}),
        ...(request.artworkUrl !== undefined ? { artworkUrl: request.artworkUrl } : {}),
        trackId: normalizedSourceEntityId,
      },
      nowMs,
    });

    const entityLevel = request.entityLevel ?? 'track';
    const shouldClearAll = !request.liked && request.clearAllSources === true;
    // D35-05：彻底切断 Mousa 红心向网易云上游 `likeTrack` 回写，私人红心仅操作当前成员的 Mousa 原生账本。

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
          sourceEntityId: normalizedSourceEntityId,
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

    this.profileSummaryCache.delete(accountDomain);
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
    localOnly?: boolean | undefined;
  } = {}): Promise<MousaDaily35Issue> {
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    const timeZone = resolveValidTimeZone(options.timeZone);
    const nowMs = this.now();
    const recommendationDate = formatServiceDate(nowMs, timeZone);
    const localOnly = options.localOnly === true;
    const activePolicyVersion = this.targetPolicyVersion;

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
    const localOnlyCacheKey = `${accountDomain}::${recommendationDate}::localOnly`;
    if (localOnly && !forceRefresh) {
      const cachedLocalOnly = this.localOnlyIssuesCache.get(localOnlyCacheKey);
      if (cachedLocalOnly && nowMs - cachedLocalOnly.fetchedAt < 30 * 60_000) {
        return this.enrichIssueArtwork(this.adaptIssueForTargetClient(cachedLocalOnly.issue, targetClient));
      }
    }

    const existing = this.store.getIssueByDate(accountDomain, recommendationDate);
    const isDegenerateColdStart = Boolean(
      existing
      && existing.seedCount === 0
      && !existing.items.some(item => item.radarKind)
      && existing.items.length >= 10
      && (
        new Set(existing.items.map(it => (it.recording.artists[0] ?? '').trim().toLocaleLowerCase())).size
          <= Math.min(3, Math.floor(existing.items.length / 4))
        || (liveIndexVersion && existing.items.every(it => it.analysisState === 'metadata_only'))
      ),
    );
    const shouldUpgradeUnindexed = Boolean(
      existing && (
        (!existing.indexVersion && liveIndexVersion)
        || existing.policyVersion !== activePolicyVersion
        || isDegenerateColdStart
      ),
    );
    if (!localOnly && existing && !shouldUpgradeUnindexed && !forceRefresh) {
      return this.enrichIssueArtwork(this.adaptIssueForTargetClient(existing, targetClient));
    }

    const flightKey = localOnly
      ? `${accountDomain}::${recommendationDate}::localOnly:${forceRefresh ? nowMs : 'std'}`
      : forceRefresh
        ? `${accountDomain}::${recommendationDate}::refresh:${existing?.revision ?? 0}`
        : `${accountDomain}::${recommendationDate}`;
    const pending = this.inFlightIssues.get(flightKey);
    if (pending) {
      return this.enrichIssueArtwork(this.adaptIssueForTargetClient(await pending, targetClient));
    }

    const job = (async (): Promise<MousaDaily35Issue> => {
      // D35-01 / D35-05：严禁在出榜前触发网易云外部红心同步；完全依赖当前成员的 Mousa 原生红心与收听证据。
      const seeds = this.store.getActiveHeartSeeds(accountDomain);
      if (seeds.length === 0 && !this.localCatalog) {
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
          policyVersion: activePolicyVersion,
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
          nowMs,
        );
        const languageStats = this.store.getLanguageFeedbackStats(accountDomain, nowMs);
        const granularFeedback = this.store.getGranularFeedbackSignals(
          accountDomain,
          nowMs - 30 * 86_400_000,
          nowMs,
        );
        const memory = this.store.getListeningMemory(accountDomain, nowMs, timeZone);
        const response = this.store.getRadarResponse(accountDomain, nowMs);
        const personalEvents = this.store.getPersonalBehaviorEvents(
          accountDomain,
          nowMs - 90 * 24 * 3600_000,
          2000,
          nowMs,
        );
        const refreshRevision = forceRefresh ? (existing ? existing.revision + 1 : 1) : undefined;

        const cloudTaste = this.enableCloudTaste && this.netease?.configured
          ? await collectDaily35CloudTasteSignals({
              store: this.store,
              netease: this.netease,
              accountDomain,
              recommendationDate,
              seeds,
              nowMs,
              ...(this.neteaseRecallBudgetMs !== undefined ? { totalBudgetMs: this.neteaseRecallBudgetMs } : {}),
              ...(this.neteasePerCallTimeoutMs !== undefined ? { perCallTimeoutMs: this.neteasePerCallTimeoutMs } : {}),
            }).catch(() => undefined)
          : undefined;

        const plan = await generateDaily35Plan({
          store: this.store,
          accountDomain,
          recommendationDate,
          seeds,
          recentActivity,
          personalEvents,
          heardMap: memory,
          memory,
          response,
          languageStats,
          granularFeedback,
          blockedIds,
          cooldownIds,
          // 首次打开的设备不决定全家的选曲。先排本成员的同一期，再按设备能力替补。
          targetClient: this.allowDesktopCueSegments ? 'desktop' : targetClient,
          allowDesktopCueSegments: this.allowDesktopCueSegments,
          ...(cloudTaste ? { cloudTaste } : {}),
          ...(localOnly ? { localOnly: true } : {}),
          policy: { policyVersion: activePolicyVersion },
          localCatalog: this.localCatalog,
          audioIndex: this.audioIndex,
          semanticInsights: this.getSemanticInsights?.() ?? null,
          nowMs,
          ...(refreshRevision !== undefined ? { refreshRevision } : {}),
        });

        if (plan.items.length === 0) {
          if (seeds.length === 0) {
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
              policyVersion: plan.policyVersion,
              tierCounts: { core: 0, adjacent: 0, explore: 0 },
              items: [],
            };
          }
          const previous = !localOnly ? this.store.getLatestIssue(accountDomain) : null;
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
            policyVersion: plan.policyVersion,
            degradationReasons: plan.degradationReasons,
            tierCounts: { core: 0, adjacent: 0, explore: 0 },
            items: [],
          };
        }

        if (localOnly) {
          const items: MousaDaily35Item[] = [];
          for (const slot of plan.items) {
            const rec = this.store.getRecordingSummary(slot.recordingId);
            if (!rec) continue;
            const heartState = this.store.getAggregatedHeartState(accountDomain, slot.recordingId);
            items.push({
              slotIndex: slot.slotIndex,
              recording: rec,
              slotTier: slot.slotTier,
              ...(slot.seedRecordingId ? { seedRecordingId: slot.seedRecordingId } : {}),
              ...(slot.seedTitle ? { seedTitle: slot.seedTitle } : {}),
              recallChannels: slot.recallChannels,
              reasonText: slot.reasonText,
              aggregatedLiked: heartState.aggregatedLiked,
              activeHeartSources: heartState.activeSources,
              replacedCount: 0,
              ...(slot.evidenceTags.length > 0 ? { evidenceTags: slot.evidenceTags } : {}),
              familiarity: slot.familiarity,
              radarKind: slot.radar.radarKind,
              analysisState: slot.analysisState,
            });
          }
          const tierCounts = { core: 0, adjacent: 0, explore: 0 };
          for (const it of items) {
            if (it.slotTier === 'core') tierCounts.core += 1;
            else if (it.slotTier === 'adjacent') tierCounts.adjacent += 1;
            else tierCounts.explore += 1;
          }
          const ephemeral: MousaDaily35Issue = {
            issueId: `d35-local:${recommendationDate}:${randomUUID().slice(0, 8)}`,
            accountDomain,
            recommendationDate,
            timeZone,
            revision: existing?.revision ?? 1,
            status: 'ready',
            seedCount: seeds.length,
            targetCount: MOUSA_DAILY35_TARGET_COUNT,
            generatedAt: nowMs,
            ...(plan.indexVersion ? { indexVersion: plan.indexVersion } : {}),
            policyVersion: plan.policyVersion,
            ...(plan.degradationReasons.length > 0 ? { degradationReasons: plan.degradationReasons } : {}),
            familiarityCounts: {
              unheard: items.filter(i => i.familiarity === 'unheard_in_mousa').length,
              heardUnhearted: items.filter(i => i.familiarity === 'heard_unhearted' || i.familiarity === 'long_unheard').length,
              hearted: items.filter(i => i.familiarity === 'hearted').length,
            },
            tierCounts,
            items,
          };
          this.localOnlyIssuesCache.set(localOnlyCacheKey, { fetchedAt: nowMs, issue: ephemeral });
          return ephemeral;
        }

        const saved = this.store.saveIssue({
          // Audit #R07: Keep existing issueId on in-place acoustic/policy upgrade or explicit refresh!
          issueId: (shouldUpgradeUnindexed || forceRefresh) && existing ? existing.issueId : `d35:${recommendationDate}:${randomUUID().slice(0, 8)}`,
          accountDomain,
          recommendationDate,
          timeZone,
          status: 'ready',
          seedCount: seeds.length,
          targetCount: MOUSA_DAILY35_TARGET_COUNT,
          indexVersion: plan.indexVersion,
          policyVersion: plan.policyVersion,
          degradationReasons: plan.degradationReasons,
          replaceIfUnindexed: shouldUpgradeUnindexed,
          replaceExisting: forceRefresh || shouldUpgradeUnindexed,
          generatedAt: nowMs,
          items: plan.items,
          backupPool: plan.backupPool,
        });
        this.profileSummaryCache.delete(accountDomain);
        return saved;
      } catch {
        const previous = !localOnly ? this.store.getLatestIssue(accountDomain) : null;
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
    const acceptedEventIds: string[] = [];

    for (const original of options.events) {
      let event = original;
      let localSourceKey: string | undefined;
      if (event.recordingId.startsWith('local-track:')) {
        // 普通曲库无需先点红心。只接收已授权目录中确实存在的单曲 UUID。
        const id = event.recordingId.slice('local-track:'.length);
        const valid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id)
          && (event.playbackOrigin === 'library' || event.playbackOrigin === 'search')
          && (event.eventType === 'effective_listen' || event.eventType === 'replay' || event.eventType === 'manual_skip')
          && !event.issueId && !event.excludeFromLearning && !event.interruptReason
          && event.playbackEndReason !== 'system_interrupt' && event.playbackEndReason !== 'playback_error';
        const track = valid ? this.localCatalog?.trackById?.(id) : undefined;
        if (!track || track.trackId !== id || track.isCueSegment || !track.playableDirect) {
          // 终止无效事件的离线重试，不向账本写入占位录音。
          if (event.idempotencyKey) acceptedEventIds.push(event.idempotencyKey);
          deduplicated++;
          continue;
        }
        const rec = this.store.upsertRecordingWithSource({
          title: track.title, artists: track.artists, album: track.album, durationMs: track.durationMs, year: track.year,
          ...this.localCatalog?.recordingTags?.(id),
          source: { sourceKind:'local', sourceEntityId:id, trackId:id, playable:true,
            ...(track.audioFormat ? {audioFormat:track.audioFormat} : {}),
            ...(track.editionLabel ? {editionLabel:track.editionLabel} : {}) }, nowMs,
        });
        event = { ...event, recordingId:rec.recordingId };
        localSourceKey = 'local:' + id;
      }
      const result = this.store.recordFeedbackAndApply({
        localSourceKey,
        eventId: randomUUID(),
        accountDomain,
        event,
        recommendationDate,
        nowMs,
      });
      if (event.idempotencyKey) {
        acceptedEventIds.push(event.idempotencyKey);
      }
      if (result.accepted) {
        accepted += 1;
      } else {
        deduplicated += 1;
      }
      if (result.issue) latestIssue = result.issue;
      for (const slot of result.replacedSlots) replacedSlots.add(slot);
    }

    if (accepted > 0) {
      this.profileSummaryCache.delete(accountDomain);
      for (const k of this.localOnlyIssuesCache.keys()) {
        if (k.startsWith(`${accountDomain}::`)) this.localOnlyIssuesCache.delete(k);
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
      ...(acceptedEventIds.length > 0 ? { acceptedEventIds } : {}),
      ...(adaptedIssue ? { issue: adaptedIssue } : {}),
      ...(replacedSlots.size > 0 ? { replacedSlots: [...replacedSlots].sort((a, b) => a - b) } : {}),
    };
  }

  getProfileSummary(accountDomainOverride?: string): MousaTasteProfileSummary {
    const resolvedDomain = this.resolveAccountDomain(accountDomainOverride);
    const accountDomain = resolvedDomain === 'netease:pending-identity' ? '__pending-identity-isolated__' : resolvedDomain;
    const nowMs = this.now();
    const liveIndexVersion = this.audioIndex?.indexVersion;
    const cached = this.profileSummaryCache.get(accountDomain);
    if (cached && cached.indexVersion === liveIndexVersion && nowMs - cached.fetchedAt < 30_000) {
      return cached.summary;
    }
    const seeds = this.store.getActiveHeartSeeds(accountDomain);
    let topGenres: Array<{ genre: string; weight: number }> | undefined;
    if (this.audioIndex?.computeSeedGenreWeights) {
      try {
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
    const personalEvents = this.store.getPersonalBehaviorEvents(accountDomain, nowMs - 90 * 24 * 3600_000, 1500, nowMs);
    const taste = buildPersonalTasteModel({
      seeds: seeds.slice(0, 120),
      recentEvents: personalEvents,
      ...(this.audioIndex?.lookupTrackProfile
        ? {
            lookupProfile: (recordingId, seed) =>
              this.audioIndex!.lookupTrackProfile!(
                seed
                  ? {
                      recordingId: seed.recording.recordingId,
                      title: seed.recording.title,
                      artists: seed.recording.artists,
                      ...(seed.recording.album ? { album: seed.recording.album } : {}),
                    }
                  : { recordingId, title: '', artists: [] },
              ),
          }
        : {}),
      nowMs,
    });
    const stats = this.audioIndex?.getIndexStats?.() ?? null;
    const base = this.store.getProfileSummary(accountDomain, liveIndexVersion, topGenres, stats, nowMs);
    const summary: MousaTasteProfileSummary = {
      ...base,
      policyVersion: this.targetPolicyVersion,
      ...(taste.clusters.length > 0
        ? {
            interestClusters: taste.clusters.map(c => ({
              id: c.id,
              label: c.label,
              seedCount: c.seedCount,
              recentActivity: c.recentActivity,
            })),
          }
        : {}),
      ...(taste.attributePreferences.length > 0
        ? {
            attributePreferences: taste.attributePreferences.map(p => ({
              attribute: p.attribute,
              label: p.label,
              direction: p.direction,
              confidence: p.confidence,
              sampleCount: p.sampleCount,
            })),
          }
        : {}),
      ...(taste.coListenPairCount > 0 ? { coListenPairCount: taste.coListenPairCount } : {}),
    };
    this.profileSummaryCache.set(accountDomain, { fetchedAt: nowMs, indexVersion: liveIndexVersion, summary });
    return summary;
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
      const sampleTrackIds: string[] = [];
      const seen = new Set<string>();
      for (const item of playlist.items) {
        const hash = item.recording.localArtworkHash;
        if (hash && !seen.has(hash)) {
          seen.add(hash);
          distinctHashes.push(hash);
          if (item.localTrackId) sampleTrackIds.push(item.localTrackId);
          if (distinctHashes.length >= 4) break;
        }
      }
      if (sampleTrackIds.length < 4) {
        for (const item of playlist.items) {
          if (item.localTrackId && !sampleTrackIds.includes(item.localTrackId)) {
            sampleTrackIds.push(item.localTrackId);
            if (sampleTrackIds.length >= 4) break;
          }
        }
      }
      channels.push({
        channelId,
        totalMatched: playlist.totalMatched,
        artworkHashes: distinctHashes,
        ...(sampleTrackIds.length > 0 ? { sampleTrackIds } : {}),
      });
    }
    return { channels };
  }

  /** 异步让出事件循环版本：构建单频道前后让出主线程，避免大曲库（15 万首）连续计算阻塞 Roon 心跳与音频流。 */
  async getLocalChannelPlaylistAsync(options: {
    channelId: MousaLocalChannelId;
    refresh?: boolean | undefined;
    targetCount?: number | undefined;
    timeZone?: string | undefined;
    accountDomain?: string | undefined;
  }): Promise<MousaLocalChannelPlaylist> {
    await new Promise<void>(resolve => setImmediate(resolve));
    const playlist = this.getLocalChannelPlaylist(options);
    await new Promise<void>(resolve => setImmediate(resolve));
    return playlist;
  }

  /** 异步让出事件循环版本：11 个本地分类频道按日单飞去重并共享缓存，避免并发请求踩踏阻塞 Roon 与移动端网关。 */
  async getLocalChannelPreviewsAsync(options: {
    timeZone?: string | undefined;
    accountDomain?: string | undefined;
  } = {}): Promise<MousaLocalChannelPreviewsResult> {
    const accountDomain = this.resolveAccountDomain(options.accountDomain);
    const timeZone = resolveValidTimeZone(options.timeZone);
    const nowMs = this.now();
    const generatedDate = formatServiceDate(nowMs, timeZone);
    const cacheKey = `${accountDomain}::${generatedDate}`;

    const cached = this.localChannelPreviewsCache.get(cacheKey);
    if (cached && nowMs - cached.fetchedAt < 60 * 60 * 1000) {
      return cached.result;
    }

    const existingFlight = this.inFlightChannelPreviews.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }

    const work = (async (): Promise<MousaLocalChannelPreviewsResult> => {
      // 预先加载一次可播曲库，使后续 11 个频道全部命中 localCatalog 内存缓存。
      await new Promise<void>(resolve => setImmediate(resolve));
      this.localCatalog?.listAllPlayableTracks?.();

      const channels: MousaLocalChannelPreview[] = [];
      for (const channelId of MOUSA_LOCAL_CHANNEL_IDS) {
        await new Promise<void>(resolve => setImmediate(resolve));
        const playlist = this.getLocalChannelPlaylist({
          channelId,
          timeZone,
          accountDomain,
        });
        const distinctHashes: string[] = [];
        const sampleTrackIds: string[] = [];
        const seen = new Set<string>();
        for (const item of playlist.items) {
          const hash = item.recording.localArtworkHash;
          if (hash && !seen.has(hash)) {
            seen.add(hash);
            distinctHashes.push(hash);
            if (item.localTrackId) sampleTrackIds.push(item.localTrackId);
            if (distinctHashes.length >= 4) break;
          }
        }
        if (sampleTrackIds.length < 4) {
          for (const item of playlist.items) {
            if (item.localTrackId && !sampleTrackIds.includes(item.localTrackId)) {
              sampleTrackIds.push(item.localTrackId);
              if (sampleTrackIds.length >= 4) break;
            }
          }
        }
        channels.push({
          channelId,
          totalMatched: playlist.totalMatched,
          artworkHashes: distinctHashes,
          ...(sampleTrackIds.length > 0 ? { sampleTrackIds } : {}),
        });
      }
      const result: MousaLocalChannelPreviewsResult = { channels };
      this.localChannelPreviewsCache.set(cacheKey, { fetchedAt: this.now(), result });
      return result;
    })();

    this.inFlightChannelPreviews.set(cacheKey, work);
    try {
      return await work;
    } finally {
      if (this.inFlightChannelPreviews.get(cacheKey) === work) {
        this.inFlightChannelPreviews.delete(cacheKey);
      }
    }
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

  async getLocalArtworkBatchAsync(options: {
    hashes?: readonly string[] | undefined;
    trackIds?: readonly string[] | undefined;
  }): Promise<MousaLocalArtworkBatchResult> {
    const items = this.localCatalog?.getArtworkBatchAsync
      ? await this.localCatalog.getArtworkBatchAsync({
          hashes: options.hashes,
          trackIds: options.trackIds,
        })
      : (this.localCatalog?.getArtworkBatch?.({
          hashes: options.hashes,
          trackIds: options.trackIds,
        }) ?? {});
    return { items };
  }

  getRecentLocalAlbums(options: { limit?: number | undefined } = {}): MousaRecentLocalAlbumsResult {
    const limit = typeof options.limit === 'number' && Number.isSafeInteger(options.limit)
      ? Math.max(1, Math.min(60, options.limit))
      : 20;
    const albums = this.localCatalog?.listRecentlyAddedAlbums?.(limit) ?? [];
    return { albums };
  }

  async heartbeatStart(options: {
    accountDomain?: string | undefined;
    seedRecordingId?: string | undefined;
    seedLocalTrackId?: string | undefined;
    seedNeteaseTrackId?: string | undefined;
    mode?: MousaHeartbeatMode | undefined;
    localOnly?: boolean | undefined;
    batchSize?: number | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
  } = {}): Promise<MousaHeartbeatSessionBatch> {
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    if (accountDomain === 'netease:pending-identity') {
      throw new BridgeError('ACCOUNT_PROFILE_UNAVAILABLE', '账号身份仍在确认中，请稍后再开启心动模式。', { httpStatus: 503 });
    }
    return this.heartbeatEngine.startSession({
      accountDomain,
      seedRecordingId: options.seedRecordingId,
      seedLocalTrackId: options.seedLocalTrackId,
      seedNeteaseTrackId: options.seedNeteaseTrackId,
      mode: options.mode,
      localOnly: options.localOnly,
      batchSize: options.batchSize,
      targetClient: options.targetClient,
    });
  }

  async heartbeatNext(options: {
    accountDomain?: string | undefined;
    sessionId: string;
    count?: number | undefined;
    mode?: MousaHeartbeatMode | undefined;
    localOnly?: boolean | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
  }): Promise<MousaHeartbeatNextResult> {
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    if (accountDomain === 'netease:pending-identity') {
      throw new BridgeError('ACCOUNT_PROFILE_UNAVAILABLE', '账号身份仍在确认中，请稍后重试。', { httpStatus: 503 });
    }
    return this.heartbeatEngine.nextBatch({
      accountDomain,
      sessionId: options.sessionId,
      count: options.count,
      mode: options.mode,
      localOnly: options.localOnly,
      targetClient: options.targetClient,
    });
  }

  async heartbeatFeedback(options: {
    accountDomain?: string | undefined;
    sessionId: string;
    recordingId: string;
    signal: MousaHeartbeatFeedbackSignal;
    listenedMs?: number | undefined;
    replacementCount?: number | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
  }): Promise<MousaHeartbeatFeedbackResult> {
    const accountDomain = await this.resolveAccountDomainReady(options.accountDomain);
    if (accountDomain === 'netease:pending-identity') {
      throw new BridgeError('ACCOUNT_PROFILE_UNAVAILABLE', '账号身份仍在确认中，请稍后重试。', { httpStatus: 503 });
    }
    const result = await this.heartbeatEngine.applyFeedback({
      accountDomain,
      sessionId: options.sessionId,
      recordingId: options.recordingId,
      signal: options.signal,
      listenedMs: options.listenedMs,
      replacementCount: options.replacementCount,
      targetClient: options.targetClient,
    });
    if (result.driftApplied) {
      this.profileSummaryCache.delete(accountDomain);
    }
    return result;
  }
}
