import type { RadarTargets } from './radar.js';
import type { MousaDaily35SlotTier, MousaFamiliarity, MousaRadarKind } from '@music-bridge/contracts';
import type { AcousticDspFeatures } from './audio-index.js';
import { separateArtists } from './daily-order.js';

export interface Daily35PolicyConfig {
  policyVersion: string;
  rrfK: number;
  maxRankCandidates: number;
  coreAcousticMinSim: number;
  adjacentAcousticMinSim: number;
  exploreAcousticMinSim: number;
  attributeMultiplierMin: number;
  attributeMultiplierMax: number;
  mmrRedundancyWeight: number;
  mmrCoverageWeight: number;
  mmrFatigueWeight: number;
  targetCount: number;
  targetCore: number;
  targetAdjacent: number;
  targetExplore: number;
  targetUnheardMin: number;
  maxPerPrimaryArtist: number;
  maxPerAlbum: number;
  /** 本地优先护栏：严格阶段最多允许多少首纯在线（无本地无损）网易云补齐曲目，保障本地曲库占绝大多数。 */
  maxNeteaseOnlyCount?: number;
}

export const DEFAULT_DAILY35_POLICY: Daily35PolicyConfig = {
  policyVersion: 'daily35-radar-v2.0',
  rrfK: 40,
  maxRankCandidates: 800,
  coreAcousticMinSim: 0.48,
  adjacentAcousticMinSim: 0.36,
  exploreAcousticMinSim: 0.30,
  attributeMultiplierMin: 0.85,
  attributeMultiplierMax: 1.15,
  mmrRedundancyWeight: 0.25,
  mmrCoverageWeight: 0.10,
  mmrFatigueWeight: 0.15,
  targetCount: 35,
  targetCore: 20,
  targetAdjacent: 10,
  targetExplore: 5,
  targetUnheardMin: 25,
  maxPerPrimaryArtist: 2,
  maxPerAlbum: 2,
  maxNeteaseOnlyCount: 8,
};

export interface RerankCandidateItem<T> {
  item: T;
  recordingId: string;
  workKey: string;
  artistKey: string;
  albumKey?: string;
  genreKey?: string;
  clusterId?: string;
  /** 真实由证据决定的候选分组：填充到其他槽位时绝不反向篡改其真实分组标签！ */
  trueTier: MousaDaily35SlotTier;
  radarKind?: MousaRadarKind;
  familiarity: MousaFamiliarity;
  score: number;
  inCooldown: boolean;
  directLocal?: boolean;
  embedding?: Float32Array;
  dsp?: AcousticDspFeatures;
}

export interface RerankSelectionResult<T> {
  ordered: Array<{ item: T; tier: MousaDaily35SlotTier; familiarity: MousaFamiliarity; score: number }>;
  degradationReasons: string[];
  tierCounts: { core: number; adjacent: number; explore: number };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function acousticSimilarity<T>(a: RerankCandidateItem<T>, b: RerankCandidateItem<T>): number {
  if (a.embedding && b.embedding) {
    const len = Math.min(a.embedding.length, b.embedding.length);
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < len; i += 1) {
      const va = a.embedding[i]!;
      const vb = b.embedding[i]!;
      dot += va * vb;
      na += va * va;
      nb += vb * vb;
    }
    const denom = Math.sqrt(na * nb);
    if (denom > 1e-12) return clamp(dot / denom, 0, 1);
  }
  if (a.dsp && b.dsp) {
    const dBass = Math.abs((a.dsp.subBass30_60 + a.dsp.bass60_120) - (b.dsp.subBass30_60 + b.dsp.bass60_120)) / 0.45;
    const dVocal = Math.abs(a.dsp.vocalRatio - b.dsp.vocalRatio) / 0.45;
    const dDr = Math.abs(a.dsp.dynamicRangeDb - b.dsp.dynamicRangeDb) / 16.0;
    const dCent = Math.abs(a.dsp.spectralCentroidHz - b.dsp.spectralCentroidHz) / 4500.0;
    const dist = (dBass + dVocal + dDr + dCent) / 4;
    return clamp(1 - dist, 0, 1);
  }
  // metadata-only 候选使用有界事实距离，绝不因缺向量而获得无限多样性加分
  let sim = 0.25;
  if (a.artistKey && a.artistKey === b.artistKey) sim += 0.45;
  if (a.albumKey && a.albumKey === b.albumKey) sim += 0.25;
  if (a.genreKey && a.genreKey === b.genreKey) sim += 0.15;
  return clamp(sim, 0, 1);
}

/**
 * 每日 35 首核心重排器（MMR 声音去冗余 + 真实分组不造假 + 熟悉度独立控制 + 有限可解释降级）：
 * 1. 先为合格探索预留最多 5 席，避免核心补足抢占探索；探索不足 5 首时如实保留实际数量并记录降级原因，绝不给核心歌改贴 explore 标签；
 * 2. 使用真实 CLAP 512 维 + DSP 特征执行 MMR 贪心选择，避免 35 首听感雷同；
 * 3. 有限软放宽顺序：先放宽艺人/专辑/熟悉度软限 -> 再放宽 28 天冷却 -> 仍不足则如实返回实际数量；
 * 4. 选定 35 首后再做序排：前 10 首必含 ≥ 1 首合格探索、探索前中后穿插、同艺人隔开，不丢歌不换歌。
 */
export function selectDaily35WithMMR<T>(input: {
  candidates: readonly RerankCandidateItem<T>[];
  policy?: Partial<Daily35PolicyConfig>;
  rotationOffset: number;
  targets?: RadarTargets;
}): RerankSelectionResult<T> {
  const policy: Daily35PolicyConfig = { ...DEFAULT_DAILY35_POLICY, ...input.policy };
  const pool = [...input.candidates]
    .sort((a, b) => b.score - a.score)
    .slice(0, policy.maxRankCandidates);

  if (pool.length === 0) {
    return {
      ordered: [],
      degradationReasons: ['catalog_below_target_count'],
      tierCounts: { core: 0, adjacent: 0, explore: 0 },
    };
  }

  // 将分数归一化到 [0..1] 便于与 MMR 各项在可比有界尺度下融合
  const maxScore = Math.max(...pool.map(p => p.score), 1e-9);
  const minScore = Math.min(...pool.map(p => p.score), 0);
  const scoreSpan = Math.max(1e-9, maxScore - minScore);
  const normScore = (s: number) => clamp((s - minScore) / scoreSpan, 0, 1);

  const selected: Array<RerankCandidateItem<T>> = [];
  const usedIds = new Set<string>();
  const usedWorks = new Set<string>();
  const artistCounts = new Map<string, number>();
  const albumCounts = new Map<string, number>();
  const coveredClusters = new Set<string>();
  const degradationSet = new Set<string>();
  let familiarCount = 0;
  let neteaseOnlyCount = 0;
  const maxFamiliar = Math.max(0, policy.targetCount - policy.targetUnheardMin);
  const maxNeteaseOnly = policy.maxNeteaseOnlyCount ?? 8;

  const pickMMRBatch = (
    subset: readonly RerankCandidateItem<T>[],
    quota: number,
    opts: {
      strictArtistAlbum: boolean;
      strictCooldown: boolean;
      strictFamiliarity: boolean;
      strictWork: boolean;
      strictLocalCap?: boolean;
    },
  ): number => {
    let added = 0;
    while (added < quota && selected.length < policy.targetCount) {
      let best: RerankCandidateItem<T> | undefined;
      let bestValue = Number.NEGATIVE_INFINITY;

      for (const cand of subset) {
        if (usedIds.has(cand.recordingId)) continue;
        if (opts.strictWork && cand.workKey && usedWorks.has(cand.workKey)) continue;
        if (opts.strictCooldown && cand.inCooldown) continue;
        if (opts.strictLocalCap && cand.directLocal === false && neteaseOnlyCount >= maxNeteaseOnly) continue;
        if (opts.strictFamiliarity && cand.familiarity !== 'unheard_in_mousa' && familiarCount >= maxFamiliar) {
          continue;
        }
        const aCnt = artistCounts.get(cand.artistKey) ?? 0;
        const albCnt = cand.albumKey ? (albumCounts.get(cand.albumKey) ?? 0) : 0;
        if (opts.strictArtistAlbum) {
          if (aCnt >= policy.maxPerPrimaryArtist) continue;
          if (cand.albumKey && albCnt >= policy.maxPerAlbum) continue;
        }

        let maxSim = 0;
        for (const chosen of selected) {
          const s = acousticSimilarity(cand, chosen);
          if (s > maxSim) maxSim = s;
        }
        const uncoveredBonus = cand.clusterId && !coveredClusters.has(cand.clusterId) ? 1.0 : 0.0;
        const fatigue =
          (aCnt > 0 ? 0.45 * aCnt : 0)
          + (cand.familiarity === 'heard_unhearted' ? 0.35 : 0)
          + (cand.inCooldown ? 0.50 : 0);

        const mmrValue =
          normScore(cand.score)
          - maxSim * policy.mmrRedundancyWeight
          + uncoveredBonus * policy.mmrCoverageWeight
          - clamp(fatigue, 0, 1) * policy.mmrFatigueWeight;

        if (mmrValue > bestValue) {
          bestValue = mmrValue;
          best = cand;
        }
      }

      if (!best) break;
      selected.push(best);
      usedIds.add(best.recordingId);
      if (best.workKey) usedWorks.add(best.workKey);
      artistCounts.set(best.artistKey, (artistCounts.get(best.artistKey) ?? 0) + 1);
      if (best.albumKey) albumCounts.set(best.albumKey, (albumCounts.get(best.albumKey) ?? 0) + 1);
      if (best.clusterId) coveredClusters.add(best.clusterId);
      if (best.familiarity !== 'unheard_in_mousa') familiarCount += 1;
      if (best.directLocal === false) neteaseOnlyCount += 1;
      added += 1;
    }
    return added;
  };

  const strict = {strictArtistAlbum: true, strictCooldown: true, strictFamiliarity: true, strictWork: true, strictLocalCap: true};
  const discoveryPool = pool.filter(c => !['heart_return','repeat','rediscovery'].includes(c.radarKind ?? ''));
  const explorePool = discoveryPool.filter(c => c.trueTier === 'explore');
  const corePool = discoveryPool.filter(c => c.trueTier === 'core');
  const adjacentPool = discoveryPool.filter(c => c.trueTier === 'adjacent');

  // 先保护探索，再为七类实际来源选歌。缺少个人历史时归还位置，不能为凑数加入新红心。
  const exploreStrict = pickMMRBatch(explorePool, policy.targetExplore, strict);
  if (input.targets) {
    for (const kind of ['heart_return', 'repeat', 'rediscovery', 'artist_deep', 'adjacent', 'match'] as const) {
      const group = pool.filter(c => c.radarKind === kind);
      pickMMRBatch(group, input.targets[kind], strict);
    }
  }
  const countTier = (tier: MousaDaily35SlotTier) => selected.filter(c => c.trueTier === tier).length;
  pickMMRBatch(corePool, policy.targetCore - countTier('core'), strict);
  pickMMRBatch(adjacentPool, policy.targetAdjacent - countTier('adjacent'), strict);
  const coreStrict = countTier('core');
  const adjStrict = countTier('adjacent');
  pickMMRBatch(discoveryPool, policy.targetCount - selected.length, strict);

  // 第 2 步：若仍不足，放宽艺人/专辑/熟悉度软限（仍严格遵守 28 天冷却、唯一录音、唯一作品）
  if (selected.length < policy.targetCount) {
    const before = selected.length;
    pickMMRBatch(discoveryPool, policy.targetCount - selected.length, {
      strictArtistAlbum: false,
      strictCooldown: true,
      strictFamiliarity: false,
      strictWork: true,
    });
    if (selected.length > before) degradationSet.add('relaxed_soft_artist_album_or_familiarity');
  }

  // 第 3 步：若仍不足，放宽个人 28 天曝光冷却（硬屏蔽与成员隔离永不放宽）
  if (selected.length < policy.targetCount) {
    const before = selected.length;
    pickMMRBatch(discoveryPool, policy.targetCount - selected.length, {
      strictArtistAlbum: false,
      strictCooldown: false,
      strictFamiliarity: false,
      strictWork: true,
    });
    if (selected.length > before) degradationSet.add('relaxed_personal_cooldown');
  }

  // 第 3b 步（极小曲库兜底）：仅当所有唯一作品已耗尽仍不足目标数时，允许同作品不同版本（如 Live / 国语版）补充
  if (selected.length < policy.targetCount) {
    const before = selected.length;
    pickMMRBatch(discoveryPool, policy.targetCount - selected.length, {
      strictArtistAlbum: false,
      strictCooldown: false,
      strictFamiliarity: false,
      strictWork: false,
    });
    if (selected.length > before) degradationSet.add('relaxed_alternate_versions');
  }

  const pickedExplore = selected.filter(s => s.trueTier === 'explore');
  const rawCore = selected.filter(s => s.trueTier === 'core');
  const returns = rawCore.filter(c => c.familiarity !== 'unheard_in_mousa');
  const discoveries = rawCore.filter(c => c.familiarity === 'unheard_in_mousa');
  // 在强匹配中均匀穿插重温，避免前半张全是熟歌。
  const pickedCore = rawCore.map((_, i) => {
    const familiarBefore = Math.ceil(i * returns.length / rawCore.length);
    return Math.ceil((i + 1) * returns.length / rawCore.length) > familiarBefore
      ? returns[familiarBefore]! : discoveries[i - familiarBefore]!;
  });
  const pickedAdjacent = selected.filter(s => s.trueTier === 'adjacent');

  if (pickedExplore.length < policy.targetExplore && (exploreStrict < policy.targetExplore || selected.length < policy.targetCount)) {
    degradationSet.add('qualified_exploration_insufficient');
  }
  if (selected.length < policy.targetCount) {
    degradationSet.add('catalog_below_target_count');
  }
  if (coreStrict === 0 && adjStrict === 0 && pickedExplore.length === selected.length && selected.length > 0) {
    degradationSet.add('cold_start_stratified_exploration');
  }

  // 第 4 步：顺序编排（不丢歌、不换掉探索、前 10 首必含 ≥1 首合格探索并前中后穿插、同艺人间隔）
  const totalSelected = selected.length;
  const rot = ((input.rotationOffset % 3) + 3) % 3;
  const desiredExplorePositions = Array.from({ length: policy.targetExplore }, (_, i) =>
    Math.min(totalSelected - 1, Math.floor((i + 0.45) * totalSelected / policy.targetExplore) + rot));
  const exploreSlotSet = new Set(desiredExplorePositions.filter(pos => pos < totalSelected));
  if (totalSelected > 0 && pickedExplore.length > 0 && exploreSlotSet.size === 0) {
    exploreSlotSet.add(Math.min(4, totalSelected - 1));
  }

  const nonExploreQueue: Array<RerankCandidateItem<T>> = [];
  let ci = 0;
  let ai = 0;
  while (ci < pickedCore.length || ai < pickedAdjacent.length) {
    if (ci < pickedCore.length) nonExploreQueue.push(pickedCore[ci++]!);
    if (ci < pickedCore.length) nonExploreQueue.push(pickedCore[ci++]!);
    if (ai < pickedAdjacent.length) nonExploreQueue.push(pickedAdjacent[ai++]!);
  }

  const interleaved: Array<RerankCandidateItem<T>> = [];
  let ei = 0;
  let ni = 0;
  for (let slot = 0; slot < totalSelected; slot += 1) {
    if (exploreSlotSet.has(slot) && ei < pickedExplore.length) {
      interleaved.push(pickedExplore[ei++]!);
    } else if (ni < nonExploreQueue.length) {
      interleaved.push(nonExploreQueue[ni++]!);
    } else if (ei < pickedExplore.length) {
      interleaved.push(pickedExplore[ei++]!);
    }
  }

  // 开场优先同一层的本地直放曲，避免在线鉴权拖慢首播。顺序调整不改动任何发行版。
  const first = interleaved[0];
  if (first && !first.directLocal) {
    const next = interleaved.findIndex(c => c.directLocal && c.trueTier === first.trueTier);
    if (next > 0) [interleaved[0], interleaved[next]] = [interleaved[next]!, first];
  }
  const spaced = separateArtists(interleaved, entry => entry.artistKey, entry => entry.trueTier);
  const tierCounts = { core: 0, adjacent: 0, explore: 0 };
  const ordered = spaced.map(entry => {
    tierCounts[entry.trueTier] += 1;
    return {
      item: entry.item,
      tier: entry.trueTier,
      familiarity: entry.familiarity,
      score: entry.score,
    };
  });

  return {
    ordered,
    degradationReasons: [...degradationSet],
    tierCounts,
  };
}
