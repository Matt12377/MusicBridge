import { diverseDirections, separateArtists, knownLosslessFormat } from './daily-order.js';
import { mapLegacyFlatGenreToDualAxis, isPrimaryGenreCode, getPrimaryGenreLabel } from '@music-bridge/contracts';
import { createHash } from 'node:crypto';
import type {
  MousaDaily35RecallChannel,
  MousaDaily35SlotTier,
  MousaRecordingLanguage,
  MousaRecordingSourceRef,
  MousaRecordingSummary,
} from '@music-bridge/contracts';
import { MOUSA_DAILY35_TARGET_COUNT } from '@music-bridge/contracts';
import type { NeteasePort, PlaylistSummary, TrackSummary } from '../netease/types.js';
import {
  computeFoldedWorkKey,
  type AcousticTrackRecord,
  type AudioIndexPort,
  type AudioNeighborHit,
  type AudioSeedRef,
} from './audio-index.js';
import type { LocalCatalogCandidateTrack, LocalCatalogRecallPort } from './local-catalog-reader.js';
import { primaryArtistKey } from './recording-identity.js';
import type {
  BackupCandidateRecord,
  LanguageFeedbackStats,
  RecentActivityRecord,
  RecommendationsStore,
  StoredHeartSeed,
} from './store.js';

export type { AudioIndexPort, AudioNeighborHit, AudioSeedRef, AcousticTrackRecord };

export interface GranularFeedbackSignals {
  artistFastSkips: ReadonlyMap<string, number>;
  genreFastSkips: ReadonlyMap<string, number>;
  genrePositiveListens: ReadonlyMap<string, number>;
  recordingFastSkips: ReadonlySet<string>;
}

export interface CandidateDraft {
  recordingId: string;
  recording: MousaRecordingSummary;
  seedRecordingId?: string;
  seedTitle?: string;
  reasonDetail?: string;
  labelHint?: string;
  albumSiblingAnchor?: string;
  dynamicRangeDb?: number;
  channels: Set<MousaDaily35RecallChannel>;
  channelRanks: Map<MousaDaily35RecallChannel, number>;
  evidenceTags: Set<string>;
  rawAffinity: number;
  isExplorationCandidate: boolean;
  isAdjacentCandidate: boolean;
}

export interface PlannedDaily35Slot {
  slotIndex: number;
  recordingId: string;
  slotTier: MousaDaily35SlotTier;
  seedRecordingId?: string;
  seedTitle?: string;
  recallChannels: MousaDaily35RecallChannel[];
  reasonText: string;
  evidenceTags: string[];
}

export interface Daily35GenerationOutput {
  items: PlannedDaily35Slot[];
  backupPool: BackupCandidateRecord[];
  indexVersion?: string;
}

const canonicalGenre=(key:string) => mapLegacyFlatGenreToDualAxis(key)?.primaryGenre ?? key;
const RRF_K = 40;
const MAX_PER_PRIMARY_ARTIST_SOFT = 2;
const TARGET_CORE = 20;
const TARGET_ADJACENT = 10;
const TARGET_EXPLORE = 5;

function deterministicHash(seed: string): number {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 8);
  return Number.parseInt(hex, 16);
}

function dayOfYear(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return 0;
  const start = Date.UTC(y, 0, 0);
  const current = Date.UTC(y, m - 1, d);
  return Math.floor((current - start) / 86_400_000);
}

/**
 * 选择多样化种子集群（避免所有种子集中在单一艺人或单一语种，绝不将不同口味平均成一个中心）。
 */
function selectMultiClusterSeeds(seeds: readonly StoredHeartSeed[], maxSeeds = 8): StoredHeartSeed[] {
  const trackSeeds = seeds.filter(s => s.entityLevel === 'track');
  const albumSeeds = seeds.filter(s => s.entityLevel === 'album');
  const ordered = [...trackSeeds, ...albumSeeds].sort((a, b) => {
    const timeA = a.sourceLikedAt ?? a.firstObservedAt;
    const timeB = b.sourceLikedAt ?? b.firstObservedAt;
    return timeB - timeA || b.updatedAt - a.updatedAt;
  });

  const clusters = new Map<string, StoredHeartSeed[]>();
  for (const seed of ordered) {
    const clusterKey = `${seed.recording.language}:${primaryArtistKey(seed.recording.artists)}`;
    const list = clusters.get(clusterKey) ?? [];
    list.push(seed);
    clusters.set(clusterKey, list);
  }

  // 轮询各兴趣簇取样，确保跨艺人、跨语种簇均能独立召回
  const selected: StoredHeartSeed[] = [];
  const iterators = [...clusters.values()];
  let round = 0;
  while (selected.length < maxSeeds) {
    let progressed = false;
    for (const group of iterators) {
      const pick = group[round];
      if (pick) {
        selected.push(pick);
        progressed = true;
        if (selected.length >= maxSeeds) break;
      }
    }
    if (!progressed) break;
    round += 1;
  }
  return selected;
}

function isPlayableForTarget(
  recording: MousaRecordingSummary,
  targetClient: 'desktop' | 'mobile' | 'roon',
  allowDesktopCueSegments: boolean,
): boolean {
  if (!recording.sources.length) return false;
  if (targetClient === 'roon') {
    return recording.sources.some(s => (s.playable && !s.isCueSegment) || s.sourceKind === 'roon' || s.sourceKind === 'netease');
  }
  if (targetClient === 'desktop' && allowDesktopCueSegments) {
    // 桌面 64-bit 原生 DAC/UPnP 链路支持精确帧起止的整轨 CUE 直放（仍要求 playable=true 且有父轨道坐标）
    return recording.sources.some(
      s => s.playable && (!s.isCueSegment || Boolean(s.parentTrackId)),
    );
  }
  // 手机直放或未启用原生 CUE 时：必须至少有一条非 CUE 可直放音源
  return recording.sources.some(s => s.playable && !s.isCueSegment);
}

function isAudiophileEdition(recording: MousaRecordingSummary): boolean {
  return recording.sources.some(s => {
    const ed = `${s.editionLabel ?? ''} ${s.audioFormat ?? ''}`;
    return /\b(sacd|xrcd|k2hd|mqa|shm|hi-?res|dsd|dsf|dff)\b|首版|发烧/iu.test(ed);
  });
}

function buildReasonText(draft: CandidateDraft, tier: MousaDaily35SlotTier): string {
  const seedRef = draft.seedTitle ? `「${draft.seedTitle}」` : '你的红心口味';
  if (draft.channels.has('audio-neighbor')) {
    const detail = draft.reasonDetail ? ` · ${draft.reasonDetail}` : '';
    if (tier === 'explore') return `声音质感与${seedRef}有暗线联系${detail}`;
    if (tier === 'adjacent') return `声学特征呼应${seedRef}${detail}`;
    return `声音听感接近你的红心${seedRef}${detail}`;
  }
  if (draft.channels.has('album-label-sibling')) {
    if (draft.albumSiblingAnchor) {
      return `来自红心「${draft.albumSiblingAnchor}」同专辑未听曲目`;
    }
    if (draft.labelHint) {
      return `同发烧厂牌「${draft.labelHint}」口碑录音 · 相邻延展`;
    }
    return `与${seedRef}同专辑/制作脉络的本地藏曲`;
  }
  if (draft.channels.has('acoustic-genre')) {
    const key = draft.recording.primaryGenre;
    const g = isPrimaryGenreCode(key) ? getPrimaryGenreLabel(key) : key;
    if (g) {
      return tier === 'explore'
        ? `你偏好的「${g}」细分风格 · 本地低曝光深曲`
        : `匹配你红心偏好的「${g}」流派与声学画像`;
    }
  }
  if (draft.channels.has('netease-simi-song')) {
    return tier === 'explore'
      ? `由${seedRef}延伸出的低曝光探索候选`
      : `与你红心的${seedRef}风格高度相近`;
  }
  if (draft.channels.has('netease-simi-playlist') || draft.channels.has('user-playlist-cooccurrence')) {
    return tier === 'explore'
      ? `来自含${seedRef}的精选歌单共现 · 新方向试听`
      : `常与${seedRef}出现在同批精选歌单`;
  }
  if (draft.channels.has('netease-simi-artist')) {
    return `与${seedRef}同脉络的相关艺人作品`;
  }
  if (draft.channels.has('netease-artist-top')) {
    return `同艺人或关联创作者的代表录音`;
  }
  if (draft.channels.has('recent-activity')) {
    return `呼应你近两周主动回听的音乐方向`;
  }
  if (draft.channels.has('local-deep-cut')) {
    return `来自你本地曲库中少听的深曲 · 探索位`;
  }
  if (draft.channels.has('local-library-meta')) {
    return tier === 'adjacent'
      ? `与${seedRef}同年代或制作脉络的本地藏曲`
      : `来自你本地曲库中与${seedRef}关联的录音`;
  }
  return `基于你的红心画像挑选的新发现`;
}

export async function generateDaily35Plan(options: {
  store: RecommendationsStore;
  accountDomain: string;
  recommendationDate: string;
  seeds: readonly StoredHeartSeed[];
  recentActivity: readonly RecentActivityRecord[];
  languageStats: readonly LanguageFeedbackStats[];
  granularFeedback?: GranularFeedbackSignals | undefined;
  blockedIds: ReadonlySet<string>;
  cooldownIds: ReadonlySet<string>;
  targetClient: 'desktop' | 'mobile' | 'roon';
  allowDesktopCueSegments?: boolean | undefined;
  netease?: NeteasePort | undefined;
  localCatalog?: LocalCatalogRecallPort | undefined;
  audioIndex?: AudioIndexPort | undefined;
  nowMs: number;
  refreshRevision?: number | undefined;
  neteaseRecallBudgetMs?: number | undefined;
  neteasePerCallTimeoutMs?: number | undefined;
}): Promise<Daily35GenerationOutput> {
  const {
    store,
    seeds,
    recentActivity,
    languageStats,
    granularFeedback,
    blockedIds,
    cooldownIds,
    targetClient,
    netease,
    localCatalog,
    audioIndex,
    nowMs,
  } = options;
  const allowDesktopCue = targetClient === 'desktop' && options.allowDesktopCueSegments === true;

  const trackHeartSeeds = seeds.filter(s => s.entityLevel === 'track');
  const trackHeartRecordingIds = new Set(trackHeartSeeds.map(s => s.recording.recordingId));
  // Audit #R08: Build Traditional/Simplified same-recording signature index for active track hearts
  // (preserves distinct Live / Instrumental / Cantonese-vs-Mandarin / Remix / >15s duration variants!)
  const heartedWorkEntries = new Map<string, Array<{ markers: string; lang: string; durationMs?: number }>>();
  for (const s of trackHeartSeeds) {
    const fwk = computeFoldedWorkKey(s.recording.title, s.recording.artists);
    const list = heartedWorkEntries.get(fwk) ?? [];
    list.push({
      markers: s.recording.versionMarkers.join(','),
      lang: s.recording.language === 'unknown' ? '' : s.recording.language,
      ...(s.recording.durationMs ? { durationMs: s.recording.durationMs } : {}),
    });
    heartedWorkEntries.set(fwk, list);
  }
  const matchesHeartedSameRecording = (rec: MousaRecordingSummary): boolean => {
    if (trackHeartRecordingIds.has(rec.recordingId)) return true;
    const fwk = computeFoldedWorkKey(rec.title, rec.artists);
    const entries = heartedWorkEntries.get(fwk);
    if (!entries?.length) return false;
    const recMarkers = rec.versionMarkers.join(',');
    const recLang = rec.language === 'unknown' ? '' : rec.language;
    for (const h of entries) {
      if (h.markers !== recMarkers) continue;
      if (h.lang && recLang && h.lang !== recLang) continue;
      if (h.durationMs && rec.durationMs && Math.abs(h.durationMs - rec.durationMs) > 15_000) continue;
      return true;
    }
    return false;
  };
  const seedArtistKeys = new Set(seeds.map(s => primaryArtistKey(s.recording.artists)));
  const seedYears = seeds.map(s => s.recording.year).filter((y): y is number => y !== undefined);
  const selectedSeeds = selectMultiClusterSeeds(seeds, 8);
  const acousticSeeds = selectMultiClusterSeeds(seeds, 20);
  const seedSuffix = options.refreshRevision ? `:r${options.refreshRevision}` : '';
  const dateSeedHash = deterministicHash(`${options.accountDomain}:${options.recommendationDate}${seedSuffix}`);

  const candidates = new Map<string, CandidateDraft>();

  const registerAcousticTrack = (
    track: AcousticTrackRecord,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: { recordingId?: string | undefined; title?: string | undefined },
    opts?: {
      explore?: boolean;
      adjacent?: boolean;
      tags?: readonly string[];
      reasonDetail?: string;
      labelHint?: string;
      albumSiblingAnchor?: string;
    },
  ) => {
    // Audit #R02: ALWAYS verify valid local track ID FIRST before falling back to relativePath cross-Mac remapping!
    // Prevents an identical relativePath in another root from overriding a valid local track ID on the same Mac.
    let resolvedTrackId = track.localTrackId;
    const hasDirectLocalId = Boolean(localCatalog?.hasTrackId && localCatalog.hasTrackId(track.localTrackId));
    if (!hasDirectLocalId) {
      if (localCatalog?.resolveByRelativePath && track.relativePath) {
        const localHit = localCatalog.resolveByRelativePath(track.relativePath, {
          isCueSegment:track.isCueSegment,year:track.year,
          title: track.title,
          artists: track.artists,
          ...(track.album ? { album: track.album } : {}),
          ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}),
        });
        if (localHit) {
          resolvedTrackId = localHit.trackId;
        } else if (localCatalog.hasTrackId) {
          // Skip acoustic tracks missing from this Mac OR whose multi-root relativePath is ambiguous!
          return;
        }
      } else if (localCatalog?.hasTrackId) {
        return;
      }
    }
    const sourceEntityId = track.isCueSegment ? track.sourceEntityId : resolvedTrackId;
    const sourceRef: MousaRecordingSourceRef = {
      sourceKind: 'local',
      sourceEntityId,
      playable: true,
      ...(track.editionLabel ? { editionLabel: track.editionLabel } : {}),
      ...(track.audioFormat ? { audioFormat: track.audioFormat } : {}),
      isCueSegment: track.isCueSegment,
      ...(track.isCueSegment
        ? {
            parentTrackId: resolvedTrackId,
            ...(track.cueStartFrame !== undefined ? { cueStartFrame: track.cueStartFrame } : {}),
            ...(track.cueEndFrame !== undefined ? { cueEndFrame: track.cueEndFrame } : {}),
            ...(track.cueTimebaseHz !== undefined ? { cueTimebaseHz: track.cueTimebaseHz } : {}),
          }
        : {}),
      trackId: resolvedTrackId,
    };
    const verified=localCatalog?.recordingTags?.(resolvedTrackId);
    const summary = store.upsertRecordingWithSource({
      recordingId: track.recordingId,
      title: track.title,
      artists: track.artists,
      album: track.album,
      year: track.year,
      durationMs: track.durationMs,
      primaryGenre: verified?.primaryGenre ?? track.primaryGenre,
      subGenres: verified?.primaryGenre && canonicalGenre(track.primaryGenre)!==verified.primaryGenre ? [] : track.subGenres,
      explicitLanguage: verified?.explicitLanguage,
      vocalType: track.vocalType,
      moodTags: track.moodTags,
      genreConfidence: verified?.genreConfidence ?? track.genreConfidence,
      source: sourceRef,
      nowMs,
    });
    mergeCandidate(summary, channel, rank, seed, {
      ...(opts?.explore !== undefined ? { explore: opts.explore } : {}),
      ...(opts?.adjacent !== undefined ? { adjacent: opts.adjacent } : {}),
      ...(opts?.tags ? { tags: opts.tags } : {}),
      ...(opts?.reasonDetail ? { reasonDetail: opts.reasonDetail } : {}),
      ...(opts?.labelHint ? { labelHint: opts.labelHint } : {}),
      ...(opts?.albumSiblingAnchor ? { albumSiblingAnchor: opts.albumSiblingAnchor } : {}),
      dynamicRangeDb: track.dsp.dynamicRangeDb,
    });
  };

  const registerNeteaseTrack = (
    track: TrackSummary,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: StoredHeartSeed,
    opts?: { explore?: boolean; adjacent?: boolean; tag?: string },
  ) => {
    const sourceRef: MousaRecordingSourceRef = {
      sourceKind: 'netease',
      sourceEntityId: track.id,
      playable: true,
      ...(track.artworkUrl ? { artworkUrl: track.artworkUrl } : {}),
      trackId: track.id,
    };
    const summary = store.upsertRecordingWithSource({
      title: track.title,
      artists: track.artists,
      album: track.album,
      durationMs: track.durationMs,
      version: track.version,
      artworkUrl: track.artworkUrl,
      source: sourceRef,
      nowMs,
    });
    mergeCandidate(
      summary,
      channel,
      rank,
      seed ? { recordingId: seed.recording.recordingId, title: seed.recording.title } : undefined,
      {
        ...(opts?.explore !== undefined ? { explore: opts.explore } : {}),
        ...(opts?.adjacent !== undefined ? { adjacent: opts.adjacent } : {}),
        ...(opts?.tag ? { tags: [opts.tag] } : {}),
      },
    );
  };

  const registerLocalTrack = (
    track: LocalCatalogCandidateTrack,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: StoredHeartSeed,
    opts?: { explore?: boolean; adjacent?: boolean; tag?: string | undefined },
  ) => {
    if (localCatalog?.hasTrackId && !localCatalog.hasTrackId(track.trackId)) return;
    const sourceRef: MousaRecordingSourceRef = {
      sourceKind: 'local',
      sourceEntityId: track.trackId,
      playable: track.playableDirect,
      ...(track.editionLabel ? { editionLabel: track.editionLabel } : {}),
      ...(track.audioFormat ? { audioFormat: track.audioFormat } : {}),
      isCueSegment: track.isCueSegment,
      trackId: track.trackId,
    };
    const summary = store.upsertRecordingWithSource({
      title: track.title,
      artists: track.artists,
      album: track.album,
      year: track.year,
      durationMs: track.durationMs,
      ...localCatalog?.recordingTags?.(track.trackId),
      source: sourceRef,
      nowMs,
    });
    mergeCandidate(
      summary,
      channel,
      rank,
      seed ? { recordingId: seed.recording.recordingId, title: seed.recording.title } : undefined,
      {
        ...(opts?.explore !== undefined ? { explore: opts.explore } : {}),
        ...(opts?.adjacent !== undefined ? { adjacent: opts.adjacent } : {}),
        ...(opts?.tag ? { tags: [opts.tag] } : {}),
      },
    );
  };

  const mergeCandidate = (
    summary: MousaRecordingSummary,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: { recordingId?: string | undefined; title?: string | undefined },
    opts?: {
      explore?: boolean;
      adjacent?: boolean;
      tags?: readonly string[];
      reasonDetail?: string;
      labelHint?: string;
      albumSiblingAnchor?: string;
      dynamicRangeDb?: number;
    },
  ) => {
    if (blockedIds.has(summary.recordingId)) return;
    // 用户已经红心的单曲种子（含繁简体同版本本地锚点）不占新发现位置（Audit #R08）
    if (matchesHeartedSameRecording(summary)) return;
    if (!isPlayableForTarget(summary, targetClient, allowDesktopCue)) return;

    let draft = candidates.get(summary.recordingId);
    if (!draft) {
      draft = {
        recordingId: summary.recordingId,
        recording: summary,
        ...(seed?.recordingId ? { seedRecordingId: seed.recordingId } : {}),
        ...(seed?.title ? { seedTitle: seed.title } : {}),
        ...(opts?.reasonDetail ? { reasonDetail: opts.reasonDetail } : {}),
        ...(opts?.labelHint ? { labelHint: opts.labelHint } : {}),
        ...(opts?.albumSiblingAnchor ? { albumSiblingAnchor: opts.albumSiblingAnchor } : {}),
        ...(opts?.dynamicRangeDb !== undefined ? { dynamicRangeDb: opts.dynamicRangeDb } : {}),
        channels: new Set(),
        channelRanks: new Map(),
        evidenceTags: new Set(),
        rawAffinity: 0,
        isExplorationCandidate: false,
        isAdjacentCandidate: false,
      };
      candidates.set(summary.recordingId, draft);
    } else {
      draft.recording = summary;
      if (opts?.reasonDetail && !draft.reasonDetail) draft.reasonDetail = opts.reasonDetail;
      if (opts?.labelHint && !draft.labelHint) draft.labelHint = opts.labelHint;
      if (opts?.albumSiblingAnchor && !draft.albumSiblingAnchor) draft.albumSiblingAnchor = opts.albumSiblingAnchor;
      if (opts?.dynamicRangeDb !== undefined && draft.dynamicRangeDb === undefined) {
        draft.dynamicRangeDb = opts.dynamicRangeDb;
      }
      if (seed?.title && !draft.seedTitle) {
        draft.seedTitle = seed.title;
        if (seed.recordingId) draft.seedRecordingId = seed.recordingId;
      }
    }

    draft.channels.add(channel);
    const prevRank = draft.channelRanks.get(channel);
    if (prevRank === undefined || rank < prevRank) {
      draft.channelRanks.set(channel, rank);
    }
    if (opts?.explore) draft.isExplorationCandidate = true;
    if (opts?.adjacent) draft.isAdjacentCandidate = true;
    if (opts?.tags) {
      for (const t of opts.tags) {
        if (t) draft.evidenceTags.add(t);
      }
    }
  };

  // 汇总多簇声学种子（红心多簇 + 近 14 天高频回听临时强种子）
  const allAcousticSeedRefs: AudioSeedRef[] = acousticSeeds.map(s => ({
    recordingId: s.recording.recordingId,
    title: s.recording.title,
    artists: s.recording.artists,
    ...(s.recording.album ? { album: s.recording.album } : {}),
    versionMarkers: s.recording.versionMarkers,
    language: s.recording.language,
    ...(s.recording.durationMs ? { durationMs: s.recording.durationMs } : {}),
  }));
  for (const act of recentActivity) {
    if (act.replays >= 2 && !allAcousticSeedRefs.some(s => s.recordingId === act.recordingId)) {
      allAcousticSeedRefs.push({
        recordingId: act.recordingId,
        title: act.title,
        artists: act.artists,
      });
    }
  }

  // Audit #R08: Also exclude Traditional/Simplified same-recording local anchors of ALL active track hearts
  // across every acoustic recall channel (neighbor, genre, album/label sibling)!
  const excludeForAcoustic = new Set<string>([...blockedIds, ...trackHeartRecordingIds]);
  if (audioIndex?.resolveSameRecordingIdsForSeeds && trackHeartSeeds.length > 0) {
    try {
      const heartSeedRefs: AudioSeedRef[] = trackHeartSeeds.map(s => ({
        recordingId: s.recording.recordingId,
        title: s.recording.title,
        artists: s.recording.artists,
        ...(s.recording.album ? { album: s.recording.album } : {}),
        versionMarkers: s.recording.versionMarkers,
        language: s.recording.language,
        ...(s.recording.durationMs ? { durationMs: s.recording.durationMs } : {}),
      }));
      for (const id of audioIndex.resolveSameRecordingIdsForSeeds(heartSeedRefs)) {
        excludeForAcoustic.add(id);
        trackHeartRecordingIds.add(id);
      }
    } catch {
      // ignore
    }
  }

  // 计算用户红心 + 行为反馈校准后的流派偏好权重
  const seedGenreWeights = new Map<string, number>();
  if (audioIndex?.computeSeedGenreWeights && allAcousticSeedRefs.length > 0) {
    try {
      const rawWeights = audioIndex.computeSeedGenreWeights(allAcousticSeedRefs);
      for (const [g, w] of rawWeights.entries()) {
        seedGenreWeights.set(g, w);
      }
    } catch {
      // ignore
    }
  }
  if (granularFeedback) {
    for (const [g, pos] of granularFeedback.genrePositiveListens.entries()) {
      seedGenreWeights.set(g, (seedGenreWeights.get(g) ?? 0) + pos * 0.45);
    }
    for (const [g, skips] of granularFeedback.genreFastSkips.entries()) {
      const prev = seedGenreWeights.get(g) ?? 0;
      if (prev > 0) {
        seedGenreWeights.set(g, Math.max(0.05, prev * Math.max(0.45, 1 - skips * 0.12)));
      }
    }
  }

  // (excludeForAcoustic already populated above with blockedIds + trackHeartRecordingIds + #R08 folded anchors)

  // --- 通道 1：多兴趣簇 CLAP + 8 维发烧物理 DSP 声学向量近邻 ---
  if (audioIndex && allAcousticSeedRefs.length > 0) {
    try {
      const hits = await audioIndex.queryNeighbors(
        allAcousticSeedRefs.map(s => s.recordingId),
        84,
        {
          seeds: allAcousticSeedRefs,
          allowCueSegments: allowDesktopCue,
          excludeRecordingIds: excludeForAcoustic,
        },
      );
      hits.forEach((hit, idx) => {
        const seedMatch = acousticSeeds.find(s => s.recording.recordingId === hit.seedRecordingId);
        const seedMeta = {
          recordingId: hit.seedRecordingId,
          title: hit.seedTitle ?? seedMatch?.recording.title,
        };
        if (hit.track) {
          registerAcousticTrack(hit.track, 'audio-neighbor', idx, seedMeta, {
            adjacent: idx >= 30 && idx < 62,
            explore: idx >= 62,
            ...(hit.evidenceTags ? { tags: hit.evidenceTags } : {}),
            ...(hit.reasonDetail ? { reasonDetail: hit.reasonDetail } : {}),
          });
        } else {
          const rec = store.getRecordingSummary(hit.recordingId);
          if (!rec) return;
          mergeCandidate(rec, 'audio-neighbor', idx, seedMeta, {
            adjacent: idx >= 30 && idx < 62,
            explore: idx >= 62,
            ...(hit.evidenceTags ? { tags: hit.evidenceTags } : {}),
            ...(hit.reasonDetail ? { reasonDetail: hit.reasonDetail } : {}),
          });
        }
      });
    } catch {
      // 声学索引不可用时不阻塞其他通道
    }
  }

  // --- 通道 1b：四信号校准流派细分召回（替代粗放同年代兜底） ---
  if (audioIndex?.queryByGenres && seedGenreWeights.size > 0) {
    try {
      const genreHits = audioIndex.queryByGenres(seedGenreWeights, {
        limit: 42,
        allowCueSegments: allowDesktopCue,
        excludeArtists: seedArtistKeys,
        excludeRecordingIds: excludeForAcoustic,
        seedHash: dateSeedHash,
      });
      genreHits.forEach((tr, idx) => {
        const tags = [tr.primaryGenre, ...(tr.editionLabel ? [tr.editionLabel] : []), ...(tr.isCueSegment ? ['整轨 CUE'] : [])];
        registerAcousticTrack(tr, 'acoustic-genre', idx, undefined, {
          adjacent: idx < 28,
          explore: idx >= 28,
          tags,
        });
      });
    } catch {
      // ignore
    }
  }

  // --- 通道 1c：红心同专辑未听曲目 + 同发烧厂牌（宝丽金/瑞鸣/雨林/ECM/DG 等）延展 ---
  if (audioIndex?.queryAlbumAndLabelSiblings && allAcousticSeedRefs.length > 0) {
    try {
      const siblings = audioIndex.queryAlbumAndLabelSiblings(allAcousticSeedRefs, {
        limit: 24,
        allowCueSegments: allowDesktopCue,
        excludeRecordingIds: excludeForAcoustic,
      });
      siblings.forEach((hit, idx) => {
        const tags = [
          hit.reasonKind === 'same_album' ? '同专辑遗珠' : `厂牌 ${hit.labelHint ?? ''}`.trim(),
          hit.track.primaryGenre,
          ...(hit.track.isCueSegment ? ['整轨 CUE'] : []),
        ].filter(Boolean);
        registerAcousticTrack(
          hit.track,
          'album-label-sibling',
          idx,
          { recordingId: hit.anchorRecordingId, title: hit.anchorTitle },
          {
            adjacent: true,
            tags,
            ...(hit.reasonKind === 'same_album' && hit.anchorTitle ? { albumSiblingAnchor: hit.anchorTitle } : {}),
            ...(hit.reasonKind === 'same_label' && hit.labelHint ? { labelHint: hit.labelHint } : {}),
          },
        );
      });
    } catch {
      // ignore
    }
  }

  // --- 通道 2：网易云纯物品图谱召回（严禁调用 getDailyRecommendations 个性日榜） ---
  // Audit #R11: Hard cap on UNDERLYING in-flight provider calls (semaphore held until underlying promise settles!)
  // so timed-out slow requests NEVER stack unbounded concurrent provider calls beyond MAX_UNDERLYING_IN_FLIGHT.
  if (netease?.configured) {
    const NETEASE_RECALL_BUDGET_MS = options.neteaseRecallBudgetMs ?? 14_000;
    const PER_CALL_MAX_MS = options.neteasePerCallTimeoutMs ?? 4_500;
    const MAX_UNDERLYING_IN_FLIGHT = 4;
    const neteaseDeadline = Date.now() + NETEASE_RECALL_BUDGET_MS;

    let underlyingInFlight = 0;
    const slotWaiters: Array<() => void> = [];
    const releaseUnderlyingSlot = (): void => {
      underlyingInFlight = Math.max(0, underlyingInFlight - 1);
      while (underlyingInFlight < MAX_UNDERLYING_IN_FLIGHT && slotWaiters.length > 0) {
        const wake = slotWaiters.shift();
        wake?.();
      }
    };
    const acquireUnderlyingSlot = async (): Promise<boolean> => {
      while (underlyingInFlight >= MAX_UNDERLYING_IN_FLIGHT) {
        const remaining = neteaseDeadline - Date.now();
        if (remaining <= 150) return false;
        const woke = await new Promise<boolean>(resolve => {
          let settled = false;
          const finish = (ok: boolean): void => {
            if (settled) return;
            settled = true;
            clearTimeout(waitTimer);
            const idx = slotWaiters.indexOf(onWake);
            if (idx >= 0) slotWaiters.splice(idx, 1);
            resolve(ok);
          };
          const onWake = (): void => finish(true);
          slotWaiters.push(onWake);
          const waitTimer = setTimeout(() => finish(false), Math.min(PER_CALL_MAX_MS, remaining));
        });
        if (!woke) return false;
      }
      if (neteaseDeadline - Date.now() <= 150) return false;
      underlyingInFlight += 1;
      return true;
    };

    const callNeteaseSafe = async <T>(fn: () => Promise<T>): Promise<T | null> => {
      const remaining = neteaseDeadline - Date.now();
      if (remaining <= 150) return null;
      const acquired = await acquireUnderlyingSlot();
      if (!acquired) return null;
      const cap = Math.min(PER_CALL_MAX_MS, Math.max(50, neteaseDeadline - Date.now()));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const underlying = Promise.resolve()
        .then(fn)
        .catch(() => null)
        .finally(() => {
          releaseUnderlyingSlot();
        });
      try {
        return await Promise.race([
          underlying,
          new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), cap);
          }),
        ]);
      } catch {
        return null;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const runBounded = async (tasks: ReadonlyArray<() => Promise<void>>, concurrency: number): Promise<void> => {
      let nextIdx = 0;
      const worker = async (): Promise<void> => {
        while (nextIdx < tasks.length && Date.now() < neteaseDeadline) {
          const i = nextIdx;
          nextIdx += 1;
          await tasks[i]!();
        }
      };
      const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker());
      await Promise.all(workers);
    };

    const neteaseSeeds = selectedSeeds.filter(s => s.recording.sources.some(src => src.sourceKind === 'netease'));
    const neteaseSearchArtists = new Set<string>();
    const tasks: Array<() => Promise<void>> = [];

    // 2a. simiSong + simiPlaylist（对前 5 颗有网易云 ID 的种子）
    for (const seed of neteaseSeeds.slice(0, 5)) {
      const neteaseSource = seed.recording.sources.find(src => src.sourceKind === 'netease');
      if (!neteaseSource) continue;

      if (netease.getSimilarTracks) {
        tasks.push(async () => {
          const similar = await callNeteaseSafe(() => netease.getSimilarTracks!(neteaseSource.sourceEntityId));
          similar?.forEach((track, idx) => {
            registerNeteaseTrack(track, 'netease-simi-song', idx, seed, {
              adjacent: idx >= 4,
              tag: '相似单曲',
            });
          });
        });
      }

      if (netease.getSimilarPlaylists) {
        tasks.push(async () => {
          const playlists = await callNeteaseSafe(() => netease.getSimilarPlaylists!(neteaseSource.sourceEntityId));
          if (!playlists?.length) return;
          for (const pl of playlists.slice(0, 2)) {
            if (Date.now() >= neteaseDeadline) break;
            const detail = await callNeteaseSafe(() => netease.getPlaylist(pl.id, { offset: 0, limit: 15 }));
            detail?.tracks.items.forEach((track, idx) => {
              const artistKnown = seedArtistKeys.has(primaryArtistKey(track.artists));
              registerNeteaseTrack(track, 'netease-simi-playlist', idx, seed, {
                adjacent: !artistKnown && idx < 10,
                explore: !artistKnown && idx >= 10,
                tag: '歌单共现',
              });
            });
          }
        });
      }
    }

    // 2b. 艺人代表作与相似艺人（覆盖纯本地种子或网易云种子扩展）
    for (const seed of selectedSeeds.slice(0, 4)) {
      const leadArtist = seed.recording.artists[0];
      if (!leadArtist || leadArtist === '未知艺人' || neteaseSearchArtists.has(leadArtist)) continue;
      neteaseSearchArtists.add(leadArtist);
      tasks.push(async () => {
        const artistPage = await callNeteaseSafe(() => netease.searchArtists(leadArtist, { offset: 0, limit: 2 }));
        const matchedArtist = artistPage?.items[0];
        if (!matchedArtist || Date.now() >= neteaseDeadline) return;

        if (netease.getArtistTopTracks) {
          const topTracks = await callNeteaseSafe(() => netease.getArtistTopTracks!(matchedArtist.id));
          topTracks?.slice(0, 10).forEach((track, idx) => {
            registerNeteaseTrack(track, 'netease-artist-top', idx, seed, { tag: '艺人精选' });
          });
        }
        if (netease.getSimilarArtists && Date.now() < neteaseDeadline) {
          const simiArtists = await callNeteaseSafe(() => netease.getSimilarArtists!(matchedArtist.id));
          if (!simiArtists?.length) return;
          for (const simi of simiArtists.slice(0, 3)) {
            if (!netease.getArtistTopTracks || Date.now() >= neteaseDeadline) break;
            const simiTop = await callNeteaseSafe(() => netease.getArtistTopTracks!(simi.id));
            simiTop?.slice(0, 5).forEach((track, idx) => {
              registerNeteaseTrack(track, 'netease-simi-artist', idx, seed, {
                adjacent: idx < 3,
                explore: idx >= 3,
                tag: '相似艺人',
              });
            });
          }
        }
      });
    }

    // 2c. 用户自有歌单共现（抽样最多 3 个非空歌单）
    tasks.push(async () => {
      const userPlaylists = await callNeteaseSafe(() => netease.getUserPlaylists());
      if (!userPlaylists?.length) return;
      const nonEmpty = userPlaylists.filter(p => p.trackCount > 0);
      const startIdx = nonEmpty.length > 0 ? dateSeedHash % nonEmpty.length : 0;
      for (let i = 0; i < Math.min(3, nonEmpty.length); i += 1) {
        if (Date.now() >= neteaseDeadline) break;
        const pl = nonEmpty[(startIdx + i) % nonEmpty.length]!;
        const offset = pl.trackCount > 20 ? (dateSeedHash + i * 7) % Math.max(1, pl.trackCount - 15) : 0;
        const detail = await callNeteaseSafe(() => netease.getPlaylist(pl.id, { offset, limit: 15 }));
        detail?.tracks.items.forEach((track, idx) => {
          registerNeteaseTrack(track, 'user-playlist-cooccurrence', idx, selectedSeeds[0], {
            adjacent: idx >= 6,
            explore: idx >= 11,
            tag: '我的歌单关联',
          });
        });
      }
    });

    await runBounded(tasks, 4);
  }

  // --- 通道 3：近 7–14 天主动有效试听与回听扩展 ---
  const recentArtistBoost = new Map<string, number>();
  for (const act of recentActivity) {
    const key = primaryArtistKey(act.artists);
    recentArtistBoost.set(key, (recentArtistBoost.get(key) ?? 0) + act.replays * 2 + act.effectiveListens);
  }

  // --- 通道 4 & 5：本地曲库只读元数据召回（同艺人 / 同年代相邻 / 少听深曲探索） ---
  if (localCatalog) {
    const seedArtists = [...new Set(selectedSeeds.flatMap(s => s.recording.artists))].slice(0, 6);
    const sameArtistLocal = localCatalog.findByArtists(seedArtists, 36);
    sameArtistLocal.forEach((track, idx) => {
      const matchingSeed = selectedSeeds.find(s =>
        s.recording.artists.some(a => track.artists.some(ta => ta.toLocaleLowerCase() === a.toLocaleLowerCase())),
      );
      registerLocalTrack(track, 'local-library-meta', idx, matchingSeed ?? selectedSeeds[0], {
        tag: track.audioFormat ? `本地 ${track.audioFormat}` : '本地曲库',
      });
    });

    // 若尚未挂载声学流派索引，保留同年代兜底；已有声学流派索引时缩小年代召回作为温和补充
    const decadeLimit = seedGenreWeights.size > 0 ? 12 : 28;
    const decadeLocal = localCatalog.findByDecade(
      seedYears.length ? seedYears : [1995, 2005],
      seedArtistKeys,
      decadeLimit,
    );
    decadeLocal.forEach((track, idx) => {
      registerLocalTrack(track, 'local-library-meta', idx + 10, selectedSeeds[0], {
        adjacent: true,
        tag: track.year ? `${Math.floor(track.year / 10) * 10}s 年代` : '相邻风格',
      });
    });

    const deepCutLimit = options.refreshRevision ? 48 : 24;
    const deepCuts = localCatalog.sampleDeepCuts(deepCutLimit, dateSeedHash);
    deepCuts.forEach((track, idx) => {
      registerLocalTrack(track, 'local-deep-cut', idx, selectedSeeds[0], {
        explore: true,
        tag: '私人曲库深曲',
      });
    });
  }

  // --- 带试听分母的语种偏好权重（避免只看绝对红心数导致偏差） ---
  const langMultiplier = new Map<MousaRecordingLanguage, number>();
  for (const stat of languageStats) {
    if (stat.language === 'unknown' || stat.listened < 3) continue;
    const smoothedRate = (stat.hearted + 1) / (stat.listened + 4);
    const skipPenalty = stat.skipped > 0 ? Math.min(0.25, (stat.skipped / (stat.listened + 4)) * 0.3) : 0;
    langMultiplier.set(stat.language, 0.85 + smoothedRate * 0.65 - skipPenalty);
  }

  // 召回保留声学索引的原词表。排序时统一代号，避免同一风格在多个旧名下分摊。
  const canonicalWeights = new Map<string,number>();
  for (const [key,w] of seedGenreWeights) {
    const name=canonicalGenre(key);
    canonicalWeights.set(name,(canonicalWeights.get(name)??0)+w);
  }
  const fastSkips = new Map<string,number>();
  for (const [key,n] of granularFeedback?.genreFastSkips ?? []) {
    const name=canonicalGenre(key);
    fastSkips.set(name,(fastSkips.get(name)??0)+n);
  }
  // 归一化流派偏好分布 [0..1]
  let maxGenreWeight = 0;
  for (const w of canonicalWeights.values()) {
    if (w > maxGenreWeight) maxGenreWeight = w;
  }

  // --- 多通道 RRF 融合打分 + 细粒度 4 层微调 ---
  const scored: Array<{ draft: CandidateDraft; score: number }> = [];
  for (const draft of candidates.values()) {
    let rrf = 0;
    for (const [channel, rank] of draft.channelRanks.entries()) {
      const channelWeight =
        channel === 'audio-neighbor' ? 1.50
          : channel === 'netease-simi-song' ? 1.30
            : channel === 'acoustic-genre' ? 1.18
              : channel === 'netease-simi-playlist' || channel === 'user-playlist-cooccurrence' ? 1.10
                : channel === 'album-label-sibling' ? 1.08
                  : channel === 'local-deep-cut' ? 0.75
                    : 1.0;
      rrf += channelWeight / (RRF_K + rank + 1);
    }

    const artistKey = primaryArtistKey(draft.recording.artists);
    const recentBoost = Math.min(0.012, (recentArtistBoost.get(artistKey) ?? 0) * 0.002);
    const langBoost = langMultiplier.get(draft.recording.language) ?? 1.0;

    // 细粒度流派偏好乘子
    let genreMultiplier = 1.0;
    if (draft.recording.primaryGenre && maxGenreWeight > 0) {
      const gw = canonicalWeights.get(canonicalGenre(draft.recording.primaryGenre)) ?? 0;
      genreMultiplier = 0.94 + 0.18 * (gw / maxGenreWeight);
    }

    // 细粒度负反馈（前 15 秒秒切惩罚该曲、艺人及对应流派）
    let skipPenaltyFactor = 1.0;
    if (granularFeedback) {
      if (granularFeedback.recordingFastSkips.has(draft.recordingId)) {
        skipPenaltyFactor *= 0.55;
      }
      const aSkips = granularFeedback.artistFastSkips.get(artistKey) ?? 0;
      if (aSkips > 0) {
        skipPenaltyFactor *= Math.max(0.76, 1 - aSkips * 0.06);
      }
      const gSkips = draft.recording.primaryGenre
        ? (fastSkips.get(canonicalGenre(draft.recording.primaryGenre)) ?? 0)
        : 0;
      if (gSkips >= 2) {
        skipPenaltyFactor *= Math.max(0.82, 1 - (gSkips - 1) * 0.04);
      }
    }

    // 本地无损 + 高解析版次 / 高动态发烧加分
    const hasLocalLossless = draft.recording.sources.some(s => s.sourceKind === 'local' && s.playable && knownLosslessFormat(s.audioFormat));
    const losslessBonus = hasLocalLossless ? 1.015 : 1.0;
    const audiophileBonus =
      isAudiophileEdition(draft.recording) || (draft.dynamicRangeDb !== undefined && draft.dynamicRangeDb >= 13.5)
        ? 1.01
        : 1.0;

    const cooldownFactor = cooldownIds.has(draft.recordingId) ? 0.15 : 1.0;
    const tieBreak = (deterministicHash(`${options.recommendationDate}${seedSuffix}:${draft.recordingId}`) % 1000) * 1e-7;

    const finalScore =
      (rrf + recentBoost)
      * langBoost
      * genreMultiplier
      * skipPenaltyFactor
      * losslessBonus
      * audiophileBonus
      * cooldownFactor
      + tieBreak;
    draft.rawAffinity = finalScore;
    scored.push({ draft, score: finalScore });
  }

  scored.sort((a, b) => b.score - a.score);

  // --- 分桶（Core / Adjacent / Explore） ---
  const corePool: typeof scored = [];
  const adjacentPool: typeof scored = [];
  const explorePool: typeof scored = [];

  for (const entry of scored) {
    const { draft } = entry;
    const isUnknownArtist = !seedArtistKeys.has(primaryArtistKey(draft.recording.artists));
    if (draft.isExplorationCandidate || (draft.channels.has('local-deep-cut') && isUnknownArtist)) {
      explorePool.push(entry);
    } else if (
      draft.isAdjacentCandidate
      || draft.channels.has('album-label-sibling')
      || (isUnknownArtist && (draft.channels.has('netease-simi-artist') || draft.channels.has('netease-simi-playlist') || draft.channels.has('acoustic-genre')))
    ) {
      adjacentPool.push(entry);
    } else {
      corePool.push(entry);
    }
  }

  const usedWorks = new Set<string>();
  const directions = diverseDirections(explorePool,entry=>[...entry.draft.channels][0] ?? '');
  const usedIds = new Set<string>();
  const artistCounts = new Map<string, number>();

  const pickFrom = (
    pools: Array<typeof scored>,
    count: number,
    tier: MousaDaily35SlotTier,
    strictArtistCap: boolean,
    strictCooldown = strictArtistCap,
  ): Array<{ draft: CandidateDraft; tier: MousaDaily35SlotTier; score: number }> => {
    const picked: Array<{ draft: CandidateDraft; tier: MousaDaily35SlotTier; score: number }> = [];
    for (const pool of pools) {
      for (const entry of pool) {
        if (picked.length >= count) return picked;
        if (usedIds.has(entry.draft.recordingId)) continue;
        if (strictCooldown && cooldownIds.has(entry.draft.recordingId)) continue;
        const aKey = primaryArtistKey(entry.draft.recording.artists);
        const currentArtistCount = artistCounts.get(aKey) ?? 0;
        const workKey=computeFoldedWorkKey(entry.draft.recording.title,entry.draft.recording.artists);
        if (strictArtistCap && (currentArtistCount >= MAX_PER_PRIMARY_ARTIST_SOFT || (workKey && usedWorks.has(workKey)))) continue;
        if (workKey) usedWorks.add(workKey);
        usedIds.add(entry.draft.recordingId);
        artistCounts.set(aKey, currentArtistCount + 1);
        picked.push({ draft: entry.draft, tier, score: entry.score });
      }
    }
    return picked;
  };

  // 先在软限制（同主艺人 <= 2、避开 28 天冷却）内按 20 / 10 / 5 挑选
  const pickedCore = pickFrom([corePool, adjacentPool, scored], TARGET_CORE, 'core', true, true);
  const pickedAdjacent = pickFrom([adjacentPool, corePool, explorePool, scored], TARGET_ADJACENT, 'adjacent', true, true);
  const pickedExplore = pickFrom([directions, adjacentPool, scored], TARGET_EXPLORE, 'explore', true, true);

  const relaxNeeded = () => MOUSA_DAILY35_TARGET_COUNT - (pickedCore.length + pickedAdjacent.length + pickedExplore.length);
  // 第一阶段放宽同艺人上限但仍优先避开冷却/上版曲目，确保手动「换一批」优先给出全新曲目
  if (relaxNeeded() > 0) {
    pickedCore.push(...pickFrom([corePool, scored], Math.min(TARGET_CORE - pickedCore.length, relaxNeeded()), 'core', false, true));
  }
  if (relaxNeeded() > 0) {
    pickedAdjacent.push(...pickFrom([adjacentPool, scored], Math.min(TARGET_ADJACENT - pickedAdjacent.length, relaxNeeded()), 'adjacent', false, true));
  }
  if (relaxNeeded() > 0) {
    pickedExplore.push(...pickFrom([explorePool, scored], Math.min(TARGET_EXPLORE - pickedExplore.length, relaxNeeded()), 'explore', false, true));
  }
  if (relaxNeeded() > 0) {
    pickedCore.push(...pickFrom([scored], relaxNeeded(), 'core', false, true));
  }
  // 第二阶段候选仍不足 35 首时再放宽冷却
  if (relaxNeeded() > 0) {
    pickedCore.push(...pickFrom([corePool, scored], Math.min(TARGET_CORE - pickedCore.length, relaxNeeded()), 'core', false, false));
  }
  if (relaxNeeded() > 0) {
    pickedAdjacent.push(...pickFrom([adjacentPool, scored], Math.min(TARGET_ADJACENT - pickedAdjacent.length, relaxNeeded()), 'adjacent', false, false));
  }
  if (relaxNeeded() > 0) {
    pickedExplore.push(...pickFrom([explorePool, scored], Math.min(TARGET_EXPLORE - pickedExplore.length, relaxNeeded()), 'explore', false, false));
  }
  if (relaxNeeded() > 0) {
    pickedCore.push(...pickFrom([scored], relaxNeeded(), 'core', false, false));
  }

  // --- 槽位编排：前 10 首必含 >= 1 首探索位，探索位跨天自然轮换并穿插在前/中/后段 ---
  const totalSelected = pickedCore.length + pickedAdjacent.length + pickedExplore.length;
  const rotationOffset = (dayOfYear(options.recommendationDate) + (options.refreshRevision ?? 0)) % 3;
  const desiredExplorePositions = [
    3 + rotationOffset,
    10 + rotationOffset,
    17 + rotationOffset,
    24 + rotationOffset,
    31 + rotationOffset,
  ];
  const exploreSlotSet = new Set(desiredExplorePositions.filter(pos => pos < totalSelected));
  if (totalSelected > 0 && pickedExplore.length > 0 && exploreSlotSet.size === 0) {
    exploreSlotSet.add(Math.min(4, totalSelected - 1));
  }

  const nonExploreQueue: Array<{ draft: CandidateDraft; tier: MousaDaily35SlotTier; score: number }> = [];
  let ci = 0;
  let ai = 0;
  while (ci < pickedCore.length || ai < pickedAdjacent.length) {
    if (ci < pickedCore.length) nonExploreQueue.push(pickedCore[ci++]!);
    if (ci < pickedCore.length) nonExploreQueue.push(pickedCore[ci++]!);
    if (ai < pickedAdjacent.length) nonExploreQueue.push(pickedAdjacent[ai++]!);
  }

  const orderedSlots: Array<{ draft: CandidateDraft; tier: MousaDaily35SlotTier; score: number }> = [];
  let ei = 0;
  let ni = 0;
  for (let slot = 0; slot < totalSelected; slot += 1) {
    if (exploreSlotSet.has(slot) && ei < pickedExplore.length) {
      orderedSlots.push(pickedExplore[ei++]!);
    } else if (ni < nonExploreQueue.length) {
      orderedSlots.push(nonExploreQueue[ni++]!);
    } else if (ei < pickedExplore.length) {
      orderedSlots.push(pickedExplore[ei++]!);
    }
  }

  const spaced = separateArtists(orderedSlots,entry=>primaryArtistKey(entry.draft.recording.artists),entry=>entry.tier);
  const items: PlannedDaily35Slot[] = spaced.map((entry, idx) => ({
    slotIndex: idx,
    recordingId: entry.draft.recordingId,
    slotTier: entry.tier,
    ...(entry.draft.seedRecordingId ? { seedRecordingId: entry.draft.seedRecordingId } : {}),
    ...(entry.draft.seedTitle ? { seedTitle: entry.draft.seedTitle } : {}),
    recallChannels: [...entry.draft.channels],
    reasonText: buildReasonText(entry.draft, entry.tier),
    evidenceTags: [...entry.draft.evidenceTags].slice(0, 6),
  }));

  // Audit #R04: Prioritize universally playable (non-CUE) candidates first in backupPool
  // so mobile/Roon clients viewing a desktop-generated issue ALWAYS have non-CUE replacements ready!
  const remainingScored = scored.filter(e => !usedIds.has(e.draft.recordingId));
  const universalBackups = remainingScored.filter(e => isPlayableForTarget(e.draft.recording, 'mobile', false));
  const cueOnlyBackups = remainingScored.filter(e => !isPlayableForTarget(e.draft.recording, 'mobile', false));
  const orderedBackups = [...universalBackups, ...cueOnlyBackups];
  const backupPool: BackupCandidateRecord[] = [];
  for (const entry of orderedBackups) {
    const tier: MousaDaily35SlotTier = entry.draft.isExplorationCandidate
      ? 'explore'
      : entry.draft.isAdjacentCandidate
        ? 'adjacent'
        : 'core';
    backupPool.push({
      recordingId: entry.draft.recordingId,
      slotTier: tier,
      ...(entry.draft.seedRecordingId ? { seedRecordingId: entry.draft.seedRecordingId } : {}),
      ...(entry.draft.seedTitle ? { seedTitle: entry.draft.seedTitle } : {}),
      recallChannels: [...entry.draft.channels],
      reasonText: buildReasonText(entry.draft, tier),
      evidenceTags: [...entry.draft.evidenceTags].slice(0, 6),
      score: entry.score,
    });
    if (backupPool.length >= 80) break;
  }

  return {
    items,
    backupPool,
    ...(audioIndex?.indexVersion ? { indexVersion: audioIndex.indexVersion } : {}),
  };
}
