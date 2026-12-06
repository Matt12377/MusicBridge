import { createHash } from 'node:crypto';
import type {
  MousaDaily35RecallChannel,
  MousaDaily35SlotTier,
  MousaHeartSourceKind,
  MousaRecordingLanguage,
  MousaRecordingSourceRef,
  MousaRecordingSummary,
} from '@music-bridge/contracts';
import { MOUSA_DAILY35_TARGET_COUNT } from '@music-bridge/contracts';
import type { NeteasePort, PlaylistSummary, TrackSummary } from '../netease/types.js';
import type { LocalCatalogCandidateTrack, LocalCatalogRecallPort } from './local-catalog-reader.js';
import { primaryArtistKey } from './recording-identity.js';
import type {
  BackupCandidateRecord,
  LanguageFeedbackStats,
  RecentActivityRecord,
  RecommendationsStore,
  StoredHeartSeed,
} from './store.js';

export interface AudioNeighborHit {
  recordingId: string;
  similarity: number;
  seedRecordingId: string;
  evidenceTags?: string[];
}

export interface AudioIndexPort {
  readonly indexVersion?: string;
  queryNeighbors(seedRecordingIds: readonly string[], limit: number): Promise<readonly AudioNeighborHit[]>;
}

export interface CandidateDraft {
  recordingId: string;
  recording: MousaRecordingSummary;
  seedRecordingId?: string;
  seedTitle?: string;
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
): boolean {
  if (!recording.sources.length) return false;
  if (targetClient === 'roon') {
    return recording.sources.some(s => s.playable || s.sourceKind === 'roon' || s.sourceKind === 'netease');
  }
  // 桌面与手机直放链路：必须至少有一条可直接播放的音源（排除仅有未分轨 CUE 段落且无替代源的条目）
  return recording.sources.some(s => s.playable && !s.isCueSegment);
}

function buildReasonText(draft: CandidateDraft, tier: MousaDaily35SlotTier): string {
  const seedRef = draft.seedTitle ? `「${draft.seedTitle}」` : '你的红心口味';
  if (draft.channels.has('audio-neighbor')) {
    if (tier === 'explore') return `声音质感与${seedRef}有暗线联系 · 跨方向探索`;
    if (tier === 'adjacent') return `声学特征呼应${seedRef} · 相邻兴趣延展`;
    return `声音听感接近你的红心${seedRef}`;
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
  blockedIds: ReadonlySet<string>;
  cooldownIds: ReadonlySet<string>;
  targetClient: 'desktop' | 'mobile' | 'roon';
  netease?: NeteasePort | undefined;
  localCatalog?: LocalCatalogRecallPort | undefined;
  audioIndex?: AudioIndexPort | undefined;
  nowMs: number;
}): Promise<Daily35GenerationOutput> {
  const { store, seeds, recentActivity, languageStats, blockedIds, cooldownIds, targetClient, netease, localCatalog, audioIndex, nowMs } = options;

  const trackHeartRecordingIds = new Set(seeds.filter(s => s.entityLevel === 'track').map(s => s.recording.recordingId));
  const seedArtistKeys = new Set(seeds.map(s => primaryArtistKey(s.recording.artists)));
  const seedYears = seeds.map(s => s.recording.year).filter((y): y is number => y !== undefined);
  const selectedSeeds = selectMultiClusterSeeds(seeds, 8);
  const dateSeedHash = deterministicHash(`${options.accountDomain}:${options.recommendationDate}`);

  const candidates = new Map<string, CandidateDraft>();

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
    mergeCandidate(summary, channel, rank, seed, opts);
  };

  const registerLocalTrack = (
    track: LocalCatalogCandidateTrack,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: StoredHeartSeed,
    opts?: { explore?: boolean; adjacent?: boolean; tag?: string | undefined },
  ) => {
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
      source: sourceRef,
      nowMs,
    });
    mergeCandidate(summary, channel, rank, seed, opts);
  };

  const mergeCandidate = (
    summary: MousaRecordingSummary,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: StoredHeartSeed,
    opts?: { explore?: boolean; adjacent?: boolean; tag?: string | undefined },
  ) => {
    if (blockedIds.has(summary.recordingId)) return;
    // 用户已经红心的单曲种子不占新发现位置
    if (trackHeartRecordingIds.has(summary.recordingId)) return;
    if (!isPlayableForTarget(summary, targetClient)) return;

    let draft = candidates.get(summary.recordingId);
    if (!draft) {
      draft = {
        recordingId: summary.recordingId,
        recording: summary,
        ...(seed ? { seedRecordingId: seed.recording.recordingId, seedTitle: seed.recording.title } : {}),
        channels: new Set(),
        channelRanks: new Map(),
        evidenceTags: new Set(),
        rawAffinity: 0,
        isExplorationCandidate: false,
        isAdjacentCandidate: false,
      };
      candidates.set(summary.recordingId, draft);
    } else {
      // 更新合并后的多音源列表（例如本地 FLAC 与网易云共享推荐位）
      draft.recording = summary;
    }

    draft.channels.add(channel);
    const prevRank = draft.channelRanks.get(channel);
    if (prevRank === undefined || rank < prevRank) {
      draft.channelRanks.set(channel, rank);
    }
    if (opts?.explore) draft.isExplorationCandidate = true;
    if (opts?.adjacent) draft.isAdjacentCandidate = true;
    if (opts?.tag) draft.evidenceTags.add(opts.tag);
  };

  // --- 通道 1：可选声学向量近邻（批次 C 接入 FP16 索引后自动启用） ---
  if (audioIndex && selectedSeeds.length > 0) {
    try {
      const hits = await audioIndex.queryNeighbors(
        selectedSeeds.map(s => s.recording.recordingId),
        80,
      );
      hits.forEach((hit, idx) => {
        const rec = store.getRecordingSummary(hit.recordingId);
        if (!rec) return;
        const seed = selectedSeeds.find(s => s.recording.recordingId === hit.seedRecordingId);
        mergeCandidate(rec, 'audio-neighbor', idx, seed, {
          adjacent: idx >= 35,
          explore: idx >= 60,
          tag: hit.evidenceTags?.[0],
        });
      });
    } catch {
      // 声学索引不可用时不阻塞其他通道
    }
  }

  // --- 通道 2：网易云纯物品图谱召回（严禁调用 getDailyRecommendations 个性日榜） ---
  if (netease?.configured) {
    const neteaseSeeds = selectedSeeds.filter(s => s.recording.sources.some(src => src.sourceKind === 'netease'));
    const neteaseSearchArtists = new Set<string>();

    // 2a. simiSong + simiPlaylist（对前 5 颗有网易云 ID 的种子）
    for (const seed of neteaseSeeds.slice(0, 5)) {
      const neteaseSource = seed.recording.sources.find(src => src.sourceKind === 'netease');
      if (!neteaseSource) continue;

      if (netease.getSimilarTracks) {
        const similar = await netease.getSimilarTracks(neteaseSource.sourceEntityId);
        similar.forEach((track, idx) => {
          registerNeteaseTrack(track, 'netease-simi-song', idx, seed, {
            adjacent: idx >= 4,
            tag: '相似单曲',
          });
        });
      }

      if (netease.getSimilarPlaylists) {
        const playlists = await netease.getSimilarPlaylists(neteaseSource.sourceEntityId);
        for (const pl of playlists.slice(0, 2)) {
          try {
            const detail = await netease.getPlaylist(pl.id, { offset: 0, limit: 15 });
            detail.tracks.items.forEach((track, idx) => {
              const artistKnown = seedArtistKeys.has(primaryArtistKey(track.artists));
              registerNeteaseTrack(track, 'netease-simi-playlist', idx, seed, {
                adjacent: !artistKnown && idx < 10,
                explore: !artistKnown && idx >= 10,
                tag: '歌单共现',
              });
            });
          } catch {
            // 单个歌单读取失败继续其余通道
          }
        }
      }
    }

    // 2b. 艺人代表作与相似艺人（覆盖纯本地种子或网易云种子扩展）
    for (const seed of selectedSeeds.slice(0, 4)) {
      const leadArtist = seed.recording.artists[0];
      if (!leadArtist || leadArtist === '未知艺人' || neteaseSearchArtists.has(leadArtist)) continue;
      neteaseSearchArtists.add(leadArtist);
      try {
        const artistPage = await netease.searchArtists(leadArtist, { offset: 0, limit: 2 });
        const matchedArtist = artistPage.items[0];
        if (!matchedArtist) continue;

        if (netease.getArtistTopTracks) {
          const topTracks = await netease.getArtistTopTracks(matchedArtist.id);
          topTracks.slice(0, 10).forEach((track, idx) => {
            registerNeteaseTrack(track, 'netease-artist-top', idx, seed, { tag: '艺人精选' });
          });
        }
        if (netease.getSimilarArtists) {
          const simiArtists = await netease.getSimilarArtists(matchedArtist.id);
          for (const simi of simiArtists.slice(0, 3)) {
            if (!netease.getArtistTopTracks) continue;
            const simiTop = await netease.getArtistTopTracks(simi.id);
            simiTop.slice(0, 5).forEach((track, idx) => {
              registerNeteaseTrack(track, 'netease-simi-artist', idx, seed, {
                adjacent: idx < 3,
                explore: idx >= 3,
                tag: '相似艺人',
              });
            });
          }
        }
      } catch {
        // 艺人检索失败不中断其余通道
      }
    }

    // 2c. 用户自有歌单共现（抽样最多 3 个非空歌单）
    try {
      const userPlaylists: readonly PlaylistSummary[] = await netease.getUserPlaylists();
      const nonEmpty = userPlaylists.filter(p => p.trackCount > 0);
      const startIdx = nonEmpty.length > 0 ? dateSeedHash % nonEmpty.length : 0;
      for (let i = 0; i < Math.min(3, nonEmpty.length); i += 1) {
        const pl = nonEmpty[(startIdx + i) % nonEmpty.length]!;
        try {
          const offset = pl.trackCount > 20 ? (dateSeedHash + i * 7) % Math.max(1, pl.trackCount - 15) : 0;
          const detail = await netease.getPlaylist(pl.id, { offset, limit: 15 });
          detail.tracks.items.forEach((track, idx) => {
            registerNeteaseTrack(track, 'user-playlist-cooccurrence', idx, selectedSeeds[0], {
              adjacent: idx >= 6,
              explore: idx >= 11,
              tag: '我的歌单关联',
            });
          });
        } catch {
          // 跳过单个失败歌单
        }
      }
    } catch {
      // 用户歌单不可用时跳过
    }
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

    const decadeLocal = localCatalog.findByDecade(
      seedYears.length ? seedYears : [1995, 2005],
      seedArtistKeys,
      28,
    );
    decadeLocal.forEach((track, idx) => {
      registerLocalTrack(track, 'local-library-meta', idx + 10, selectedSeeds[0], {
        adjacent: true,
        tag: track.year ? `${Math.floor(track.year / 10) * 10}s 年代` : '相邻风格',
      });
    });

    const deepCuts = localCatalog.sampleDeepCuts(24, dateSeedHash);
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
    // 贝叶斯平滑：先验 0.25 权重 4，样本少时自动衰减
    const smoothedRate = (stat.hearted + 1) / (stat.listened + 4);
    const skipPenalty = stat.skipped > 0 ? Math.min(0.25, (stat.skipped / (stat.listened + 4)) * 0.3) : 0;
    langMultiplier.set(stat.language, 0.85 + smoothedRate * 0.65 - skipPenalty);
  }

  // --- 多通道 RRF 融合打分 ---
  const scored: Array<{ draft: CandidateDraft; score: number }> = [];
  for (const draft of candidates.values()) {
    let rrf = 0;
    for (const [channel, rank] of draft.channelRanks.entries()) {
      const channelWeight =
        channel === 'audio-neighbor' ? 1.45
          : channel === 'netease-simi-song' ? 1.3
            : channel === 'netease-simi-playlist' || channel === 'user-playlist-cooccurrence' ? 1.1
              : channel === 'local-deep-cut' ? 0.75
                : 1.0;
      rrf += channelWeight / (RRF_K + rank + 1);
    }

    // 近期活跃艺人微调（不覆盖长期多簇）
    const artistKey = primaryArtistKey(draft.recording.artists);
    const recentBoost = Math.min(0.012, (recentArtistBoost.get(artistKey) ?? 0) * 0.002);
    // 带分母语种偏好微调
    const langBoost = langMultiplier.get(draft.recording.language) ?? 1.0;
    // 本地高解析版本轻微加分（保留同录音融合优势）
    const hasLocalLossless = draft.recording.sources.some(s => s.sourceKind === 'local' && s.playable);
    const losslessBonus = hasLocalLossless ? 1.06 : 1.0;
    // 28 天冷却软惩罚（有新鲜候选时优先新鲜；候选极少时允许放宽）
    const cooldownFactor = cooldownIds.has(draft.recordingId) ? 0.15 : 1.0;
    // 同日确定性微扰（确保同天固定排序、跨天有自然轮换）
    const tieBreak = (deterministicHash(`${options.recommendationDate}:${draft.recordingId}`) % 1000) * 1e-7;

    const finalScore = (rrf + recentBoost) * langBoost * losslessBonus * cooldownFactor + tieBreak;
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
    } else if (draft.isAdjacentCandidate || (isUnknownArtist && (draft.channels.has('netease-simi-artist') || draft.channels.has('netease-simi-playlist')))) {
      adjacentPool.push(entry);
    } else {
      corePool.push(entry);
    }
  }

  // 如果探索池/相邻池候选不足，从其余低曝光异艺人候选补充，保持真实分层比例
  const usedIds = new Set<string>();
  const artistCounts = new Map<string, number>();

  const pickFrom = (
    pools: Array<typeof scored>,
    count: number,
    tier: MousaDaily35SlotTier,
    strictArtistCap: boolean,
  ): Array<{ draft: CandidateDraft; tier: MousaDaily35SlotTier; score: number }> => {
    const picked: Array<{ draft: CandidateDraft; tier: MousaDaily35SlotTier; score: number }> = [];
    for (const pool of pools) {
      for (const entry of pool) {
        if (picked.length >= count) return picked;
        if (usedIds.has(entry.draft.recordingId)) continue;
        if (strictArtistCap && cooldownIds.has(entry.draft.recordingId)) continue;
        const aKey = primaryArtistKey(entry.draft.recording.artists);
        const currentArtistCount = artistCounts.get(aKey) ?? 0;
        if (strictArtistCap && currentArtistCount >= MAX_PER_PRIMARY_ARTIST_SOFT) continue;
        usedIds.add(entry.draft.recordingId);
        artistCounts.set(aKey, currentArtistCount + 1);
        picked.push({ draft: entry.draft, tier, score: entry.score });
      }
    }
    return picked;
  };

  // 先在软限制（同主艺人 <= 2、避开 28 天冷却）内按 20 / 10 / 5 挑选
  const pickedCore = pickFrom([corePool, adjacentPool, scored], TARGET_CORE, 'core', true);
  const pickedAdjacent = pickFrom([adjacentPool, corePool, explorePool, scored], TARGET_ADJACENT, 'adjacent', true);
  const pickedExplore = pickFrom([explorePool, adjacentPool, scored], TARGET_EXPLORE, 'explore', true);

  // 仅当严格软限制下不足 35 首时，先放宽软限制从剩余真实合格候选补足（绝不伪造或塞入不可播曲目）
  const relaxNeeded = () => MOUSA_DAILY35_TARGET_COUNT - (pickedCore.length + pickedAdjacent.length + pickedExplore.length);
  if (relaxNeeded() > 0) {
    pickedCore.push(...pickFrom([corePool, scored], Math.min(TARGET_CORE - pickedCore.length, relaxNeeded()), 'core', false));
  }
  if (relaxNeeded() > 0) {
    pickedAdjacent.push(...pickFrom([adjacentPool, scored], Math.min(TARGET_ADJACENT - pickedAdjacent.length, relaxNeeded()), 'adjacent', false));
  }
  if (relaxNeeded() > 0) {
    pickedExplore.push(...pickFrom([explorePool, scored], Math.min(TARGET_EXPLORE - pickedExplore.length, relaxNeeded()), 'explore', false));
  }
  if (relaxNeeded() > 0) {
    pickedCore.push(...pickFrom([scored], relaxNeeded(), 'core', false));
  }

  // --- 槽位编排：前 10 首必含 >= 1 首探索位，探索位跨天自然轮换并穿插在前/中/后段 ---
  const totalSelected = pickedCore.length + pickedAdjacent.length + pickedExplore.length;
  const rotationOffset = dayOfYear(options.recommendationDate) % 3; // 0, 1, 2
  const desiredExplorePositions = [
    3 + rotationOffset, // 前 10 首内（第 4/5/6 位）
    10 + rotationOffset,
    17 + rotationOffset,
    24 + rotationOffset,
    31 + rotationOffset,
  ];
  const exploreSlotSet = new Set(desiredExplorePositions.filter(pos => pos < totalSelected));
  // 若总数很少（如 7 首）且有探索曲，强制把第 1 首探索放到 min(4, totalSelected - 1) 位置
  if (totalSelected > 0 && pickedExplore.length > 0 && exploreSlotSet.size === 0) {
    exploreSlotSet.add(Math.min(4, totalSelected - 1));
  }

  // 交替排布 core 与 adjacent，避免连续同一类堆在一起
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

  const items: PlannedDaily35Slot[] = orderedSlots.map((entry, idx) => ({
    slotIndex: idx,
    recordingId: entry.draft.recordingId,
    slotTier: entry.tier,
    ...(entry.draft.seedRecordingId ? { seedRecordingId: entry.draft.seedRecordingId } : {}),
    ...(entry.draft.seedTitle ? { seedTitle: entry.draft.seedTitle } : {}),
    recallChannels: [...entry.draft.channels],
    reasonText: buildReasonText(entry.draft, entry.tier),
    evidenceTags: [...entry.draft.evidenceTags],
  }));

  // 剩余候选保留至备用池（最多 60 条），用于用户屏蔽单曲时原位无缝补齐
  const backupPool: BackupCandidateRecord[] = [];
  for (const entry of scored) {
    if (usedIds.has(entry.draft.recordingId)) continue;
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
      evidenceTags: [...entry.draft.evidenceTags],
      score: entry.score,
    });
    if (backupPool.length >= 60) break;
  }

  return {
    items,
    backupPool,
    ...(audioIndex?.indexVersion ? { indexVersion: audioIndex.indexVersion } : {}),
  };
}
