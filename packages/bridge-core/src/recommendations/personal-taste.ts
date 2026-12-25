import type { MousaRecordingLanguage } from '@music-bridge/contracts';
import { getPrimaryGenreLabel, isPrimaryGenreCode, mapLegacyFlatGenreToDualAxis } from '@music-bridge/contracts';
import type { AcousticDspFeatures, AcousticTrackRecord } from './audio-index.js';
import { primaryArtistKey } from './recording-identity.js';
import type { StoredHeartSeed } from './store.js';

export interface PersonalInterestCluster {
  id: string;
  label: string;
  seeds: StoredHeartSeed[];
  genreHint?: string;
  languageHint?: MousaRecordingLanguage;
  vocalHint?: string;
  recentActivity: number;
  seedCount: number;
}

export interface PersonalAttributePreference {
  attribute: 'bass_weight' | 'vocal_prominence' | 'dynamic_range' | 'vocal_type';
  label: string;
  targetCenter: number;
  targetSpread: number;
  preferredCategory?: string;
  direction: string;
  confidence: 'high' | 'medium' | 'low' | 'insufficient';
  sampleCount: number;
}

export interface PersonalCoListenEdge {
  partnerRecordingId: string;
  sessionCount: number;
  lastOccurredAt: number;
  strength: number;
}

export interface PersonalBehaviorEvent {
  recordingId: string;
  eventType: string;
  playbackOrigin: string;
  selectionMode?: 'direct' | 'automatic';
  listenedMs: number | null;
  occurredAt: number;
  sessionId: string | null;
}

export interface PersonalTasteModel {
  clusters: PersonalInterestCluster[];
  attributePreferences: PersonalAttributePreference[];
  coListenNeighbors: Map<string, PersonalCoListenEdge[]>;
  coListenPairCount: number;
  recentPositiveIds: Set<string>;
}

const MAX_INTEREST_CLUSTERS = 10;
const RECENT_SAMPLE_CAP = 160;
const HISTORICAL_STRATIFIED_CAP = 320;
const RECENT_WINDOW_MS = 14 * 24 * 3600_000;
const SESSION_GAP_MS = 30 * 60_000;
const CO_LISTEN_WINDOW_SIZE = 5;
const MIN_CO_LISTEN_SESSIONS = 2;

function canonicalGenre(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return mapLegacyFlatGenreToDualAxis(raw)?.primaryGenre ?? raw;
}

function genreDisplayLabel(code: string | undefined): string {
  if (!code) return '综合听感';
  return isPrimaryGenreCode(code) ? getPrimaryGenreLabel(code) : code;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function cosineSim(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na * nb);
  return denom > 1e-12 ? dot / denom : 0;
}

function confidenceFromSamples(samples: number, distinctDays: number): 'high' | 'medium' | 'low' | 'insufficient' {
  if (samples >= 12 && distinctDays >= 3) return 'high';
  if (samples >= 6 && distinctDays >= 2) return 'medium';
  if (samples >= 3) return 'low';
  return 'insufficient';
}

/**
 * 构建当前成员的多兴趣方向（最多 8 个独立簇，不把所有红心平均成单一中心）：
 * - 有 CLAP 向量时，按余弦距离聚合为多兴趣声学方向，避免大簇淹没小众稳定口味；
 * - 无向量时按「主风格 + 人声/语种」或主艺人分组；
 * - 独立统计各方向最近 14 天活跃度，保留长期兴趣轮换席位。
 */
export function buildPersonalInterestClusters(input: {
  seeds: readonly StoredHeartSeed[];
  recentEvents: readonly PersonalBehaviorEvent[];
  lookupProfile?: (seed: StoredHeartSeed) => AcousticTrackRecord | null;
  embeddings?: ReadonlyMap<string, Float32Array>;
  nowMs: number;
}): PersonalInterestCluster[] {
  const ordered = [...input.seeds].sort((a, b) => {
    const ta = a.sourceLikedAt ?? a.firstObservedAt;
    const tb = b.sourceLikedAt ?? b.firstObservedAt;
    return tb - ta || b.updatedAt - a.updatedAt;
  });
  if (ordered.length === 0) return [];

  const recentCutoff = input.nowMs - RECENT_WINDOW_MS;
  const recentRecActivity = new Map<string, number>();
  for (const ev of input.recentEvents) {
    if (ev.occurredAt < recentCutoff) continue;
    if (ev.eventType === 'heart' || ev.eventType === 'replay' || ev.eventType === 'effective_listen') {
      const w = ev.eventType === 'heart' ? 1.5 : ev.selectionMode === 'automatic' ? 0.3 : ev.eventType === 'replay' ? 2 : 1;
      recentRecActivity.set(ev.recordingId, (recentRecActivity.get(ev.recordingId) ?? 0) + w);
    }
  }

  interface MutableCluster {
    id: string;
    seeds: StoredHeartSeed[];
    vecSum?: Float32Array;
    vecCount: number;
    genreCounts: Map<string, number>;
    langCounts: Map<MousaRecordingLanguage, number>;
    vocalCounts: Map<string, number>;
    recentActivity: number;
  }

  const clusters: MutableCluster[] = [];
  // 解除仅取最新 160 首的截断：保留最新 160 首近期活跃红心 + 从更早的全部历史红心中按艺人/时间分层均匀抽样最多 320 首（总计 480 首）
  const samplePool: StoredHeartSeed[] = ordered.slice(0, RECENT_SAMPLE_CAP);
  if (ordered.length > RECENT_SAMPLE_CAP) {
    const older = ordered.slice(RECENT_SAMPLE_CAP);
    const byArtist = new Map<string, StoredHeartSeed[]>();
    for (const s of older) {
      const ak = primaryArtistKey(s.recording.artists);
      const list = byArtist.get(ak) ?? [];
      list.push(s);
      byArtist.set(ak, list);
    }
    const artistLists = [...byArtist.values()].sort((a, b) => b.length - a.length);
    let round = 0;
    let added = 0;
    while (added < HISTORICAL_STRATIFIED_CAP) {
      let progressed = false;
      for (const list of artistLists) {
        const pick = list[round];
        if (pick) {
          samplePool.push(pick);
          added += 1;
          progressed = true;
          if (added >= HISTORICAL_STRATIFIED_CAP) break;
        }
      }
      if (!progressed) break;
      round += 1;
    }
  }

  for (const seed of samplePool) {
    const profile = input.lookupProfile?.(seed) ?? null;
    const emb = input.embeddings?.get(seed.recording.recordingId)
      ?? (profile ? input.embeddings?.get(profile.recordingId) : undefined);
    const genre = canonicalGenre(seed.recording.primaryGenre ?? profile?.primaryGenre);
    const vocal = seed.recording.vocalType ?? profile?.vocalType;
    const lang = seed.recording.language !== 'unknown' ? seed.recording.language : undefined;
    const activity = recentRecActivity.get(seed.recording.recordingId) ?? 0;

    let bestCluster: MutableCluster | undefined;
    let bestMatch = -1;

    for (const c of clusters) {
      if (emb && c.vecSum && c.vecCount > 0) {
        const sim = cosineSim(emb, c.vecSum);
        if (sim >= 0.68 && sim > bestMatch) {
          bestMatch = sim;
          bestCluster = c;
        }
      } else if (!emb && !c.vecSum) {
        const topG = [...c.genreCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
        const sameGenre = genre && topG && genre === topG;
        const sameArtist = c.seeds.some(s => primaryArtistKey(s.recording.artists) === primaryArtistKey(seed.recording.artists));
        const score = sameGenre ? 0.75 : sameArtist ? 0.70 : 0;
        if (score > 0.65 && score > bestMatch) {
          bestMatch = score;
          bestCluster = c;
        }
      }
    }

    if (!bestCluster && clusters.length < MAX_INTEREST_CLUSTERS) {
      bestCluster = {
        id: `interest_${clusters.length + 1}`,
        seeds: [],
        vecCount: 0,
        genreCounts: new Map(),
        langCounts: new Map(),
        vocalCounts: new Map(),
        recentActivity: 0,
      };
      clusters.push(bestCluster);
    } else if (!bestCluster) {
      // 超过最大簇数时归入最相近的已有方向（若无向量则归入最小簇以保持均衡）
      let fallback = clusters[0]!;
      let bestSim = -2;
      for (const c of clusters) {
        if (emb && c.vecSum && c.vecCount > 0) {
          const sim = cosineSim(emb, c.vecSum);
          if (sim > bestSim) {
            bestSim = sim;
            fallback = c;
          }
        } else if (c.seeds.length < fallback.seeds.length) {
          fallback = c;
        }
      }
      bestCluster = fallback;
    }

    bestCluster.seeds.push(seed);
    bestCluster.recentActivity += activity;
    if (genre) bestCluster.genreCounts.set(genre, (bestCluster.genreCounts.get(genre) ?? 0) + 1);
    if (lang) bestCluster.langCounts.set(lang, (bestCluster.langCounts.get(lang) ?? 0) + 1);
    if (vocal) bestCluster.vocalCounts.set(vocal, (bestCluster.vocalCounts.get(vocal) ?? 0) + 1);
    if (emb) {
      if (!bestCluster.vecSum) {
        bestCluster.vecSum = new Float32Array(emb);
      } else {
        for (let i = 0; i < emb.length && i < bestCluster.vecSum.length; i += 1) {
          bestCluster.vecSum[i] = bestCluster.vecSum[i]! + emb[i]!;
        }
      }
      bestCluster.vecCount += 1;
    }
  }

  return clusters
    .map((c): PersonalInterestCluster => {
      const topGenre = [...c.genreCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const topLang = [...c.langCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const topVocal = [...c.vocalCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      const vocalText =
        topVocal === 'female_vocal' ? '女声'
          : topVocal === 'male_vocal' ? '男声'
            : topVocal === 'instrumental' ? '纯器乐'
              : undefined;
      const repArtist = c.seeds[0]?.recording.artists[0];
      const parts = [
        topGenre ? genreDisplayLabel(topGenre) : undefined,
        vocalText,
      ].filter(Boolean);
      const label = parts.length > 0 ? parts.join(' · ') : (repArtist ? `${repArtist} 脉络` : '个人兴趣方向');
      return {
        id: c.id,
        label,
        seeds: c.seeds,
        ...(topGenre ? { genreHint: topGenre } : {}),
        ...(topLang ? { languageHint: topLang } : {}),
        ...(topVocal ? { vocalHint: topVocal } : {}),
        recentActivity: Number(c.recentActivity.toFixed(1)),
        seedCount: c.seeds.length,
      };
    })
    .sort((a, b) => b.seedCount - a.seedCount || b.recentActivity - a.recentActivity);
}

/**
 * 借鉴 NaviBeat 的个人共同收听关系：
 * - 严格仅使用当前成员的主动听歌行为（排除日推队列自动连播 `daily35` 防止自我强化）；
 * - 30 分钟无活动自动切分新会话；
 * - 同一会话内相邻 5 首有意义选择构成关系对，每会话每对最多计 1 次；
 * - 至少在 2 个独立会话出现后才赋予稳定关系分。
 */
export function buildPersonalCoListenGraph(
  events: readonly PersonalBehaviorEvent[],
): { neighbors: Map<string, PersonalCoListenEdge[]>; pairCount: number } {
  const activeEvents = events
    .filter(ev =>
      (ev.eventType === 'effective_listen' || ev.eventType === 'replay' || ev.eventType === 'heart')
      && ev.selectionMode !== 'automatic'
      && (ev.playbackOrigin !== 'daily35' || ev.selectionMode === 'direct'),
    )
    .sort((a, b) => a.occurredAt - b.occurredAt);

  if (activeEvents.length < 2) {
    return { neighbors: new Map(), pairCount: 0 };
  }

  // 按显式 sessionId 或 30 分钟间隔切分独立会话
  const sessions: Array<Array<{ recordingId: string; occurredAt: number }>> = [];
  let current: Array<{ recordingId: string; occurredAt: number }> = [];
  let lastSessionId: string | null = null;
  let lastTime = 0;

  for (const ev of activeEvents) {
    const newById = ev.sessionId && lastSessionId && ev.sessionId !== lastSessionId;
    const newByGap = current.length > 0 && ev.occurredAt - lastTime > SESSION_GAP_MS;
    if (newById || newByGap) {
      if (current.length >= 2) sessions.push(current);
      current = [];
    }
    if (current.length === 0 || current[current.length - 1]!.recordingId !== ev.recordingId) {
      current.push({ recordingId: ev.recordingId, occurredAt: ev.occurredAt });
    }
    lastTime = ev.occurredAt;
    lastSessionId = ev.sessionId ?? lastSessionId;
  }
  if (current.length >= 2) sessions.push(current);

  const pairStats = new Map<string, { a: string; b: string; sessions: number; lastAt: number }>();
  for (const session of sessions) {
    const seenInSession = new Set<string>();
    for (let i = 0; i < session.length; i += 1) {
      const left = session[i]!;
      const maxJ = Math.min(session.length, i + 1 + CO_LISTEN_WINDOW_SIZE);
      for (let j = i + 1; j < maxJ; j += 1) {
        const right = session[j]!;
        if (left.recordingId === right.recordingId) continue;
        const [a, b] = left.recordingId < right.recordingId
          ? [left.recordingId, right.recordingId]
          : [right.recordingId, left.recordingId];
        const key = `${a}\0${b}`;
        if (seenInSession.has(key)) continue;
        seenInSession.add(key);
        const existing = pairStats.get(key);
        if (existing) {
          existing.sessions += 1;
          existing.lastAt = Math.max(existing.lastAt, right.occurredAt);
        } else {
          pairStats.set(key, { a, b, sessions: 1, lastAt: right.occurredAt });
        }
      }
    }
  }

  const neighbors = new Map<string, PersonalCoListenEdge[]>();
  let pairCount = 0;
  for (const stat of pairStats.values()) {
    if (stat.sessions < MIN_CO_LISTEN_SESSIONS) continue;
    pairCount += 1;
    const strength = clamp(0.4 + Math.log2(stat.sessions) * 0.35, 0.4, 1.0);
    const listA = neighbors.get(stat.a) ?? [];
    listA.push({ partnerRecordingId: stat.b, sessionCount: stat.sessions, lastOccurredAt: stat.lastAt, strength });
    neighbors.set(stat.a, listA);

    const listB = neighbors.get(stat.b) ?? [];
    listB.push({ partnerRecordingId: stat.a, sessionCount: stat.sessions, lastOccurredAt: stat.lastAt, strength });
    neighbors.set(stat.b, listB);
  }
  for (const list of neighbors.values()) {
    list.sort((a, b) => b.sessionCount - a.sessionCount || b.lastOccurredAt - a.lastOccurredAt);
  }
  return { neighbors, pairCount };
}

/**
 * 有证据、带平滑收缩的个人声音属性偏好（低频区间、人声比例、动态范围、人声类型）：
 * - 仅从当前成员真实红心与有效收听且具备声学分析的曲目中学习；
 * - 稀疏样本明确标为 low / insufficient 并向中性值收缩；
 * - 不默认“低频越多越好”，而是估计个人偏好中心与宽度区间。
 */
export function buildPersonalAttributePreferences(input: {
  seeds: readonly StoredHeartSeed[];
  recentEvents: readonly PersonalBehaviorEvent[];
  lookupProfile?: (recordingId: string, seed?: StoredHeartSeed) => AcousticTrackRecord | null;
}): PersonalAttributePreference[] {
  const bassVals: number[] = [];
  const vocalVals: number[] = [];
  const drVals: number[] = [];
  const vocalTypeCounts = new Map<string, number>();
  const distinctDays = new Set<string>();
  const seenRecs = new Set<string>();

  const ingest = (profile: AcousticTrackRecord | null, occurredAt: number, weight: number) => {
    if (!profile) return;
    if (seenRecs.has(profile.recordingId)) return;
    seenRecs.add(profile.recordingId);
    const dayKey = new Date(occurredAt).toISOString().slice(0, 10);
    distinctDays.add(dayKey);
    const reps = Math.max(1, Math.round(weight));
    const bassEnergy = profile.dsp.subBass30_60 + profile.dsp.bass60_120;
    for (let i = 0; i < reps; i += 1) {
      bassVals.push(bassEnergy);
      vocalVals.push(profile.dsp.vocalRatio);
      drVals.push(profile.dsp.dynamicRangeDb);
    }
    if (profile.vocalType && profile.vocalType !== 'unknown') {
      vocalTypeCounts.set(profile.vocalType, (vocalTypeCounts.get(profile.vocalType) ?? 0) + reps);
    }
  };

  for (const seed of input.seeds.slice(0, 120)) {
    const profile = input.lookupProfile?.(seed.recording.recordingId, seed) ?? null;
    ingest(profile, seed.sourceLikedAt ?? seed.firstObservedAt, 2);
  }
  for (const ev of input.recentEvents) {
    if (ev.eventType !== 'effective_listen' && ev.eventType !== 'replay') continue;
    const profile = input.lookupProfile?.(ev.recordingId) ?? null;
    const weight = ev.selectionMode === 'automatic' ? 0.3 : ev.selectionMode === 'direct' ? 1.4 : 1;
    ingest(profile, ev.occurredAt, (ev.eventType === 'replay' ? 2 : 1) * weight);
  }

  const sampleCount = seenRecs.size;
  const conf = confidenceFromSamples(sampleCount, distinctDays.size);
  if (sampleCount < 3) return [];

  const summarize = (arr: number[]) => {
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    const variance = arr.reduce((s, v) => s + (v - mean) ** 2, 0) / arr.length;
    return { mean, std: Math.max(0.04, Math.sqrt(variance)) };
  };

  const prefs: PersonalAttributePreference[] = [];

  const bassStat = summarize(bassVals);
  const bassDir =
    bassStat.mean >= 0.34 ? '偏爱饱满下潜低频'
      : bassStat.mean <= 0.16 ? '偏好清透轻盈低频'
        : '偏好均衡自然低频';
  prefs.push({
    attribute: 'bass_weight',
    label: '低频听感',
    targetCenter: Number(bassStat.mean.toFixed(3)),
    targetSpread: Number(clamp(bassStat.std * 1.4, 0.08, 0.25).toFixed(3)),
    direction: conf === 'low' ? `${bassDir}（证据较少）` : bassDir,
    confidence: conf,
    sampleCount,
  });

  const vocalStat = summarize(vocalVals);
  const vocalDir =
    vocalStat.mean >= 0.36 ? '偏爱突出人声结像'
      : vocalStat.mean <= 0.18 ? '偏爱器乐/氛围空间感'
        : '偏好人声与伴奏均衡';
  prefs.push({
    attribute: 'vocal_prominence',
    label: '人声比例',
    targetCenter: Number(vocalStat.mean.toFixed(3)),
    targetSpread: Number(clamp(vocalStat.std * 1.4, 0.08, 0.25).toFixed(3)),
    direction: conf === 'low' ? `${vocalDir}（证据较少）` : vocalDir,
    confidence: conf,
    sampleCount,
  });

  const drStat = summarize(drVals);
  const drDir =
    drStat.mean >= 13.5 ? '偏爱宽动态发烧录音'
      : drStat.mean <= 8.5 ? '偏好紧凑饱满现代混音'
        : '偏好适中自然动态';
  prefs.push({
    attribute: 'dynamic_range',
    label: '动态范围',
    targetCenter: Number(drStat.mean.toFixed(2)),
    targetSpread: Number(clamp(drStat.std * 1.4, 2.0, 6.0).toFixed(2)),
    direction: conf === 'low' ? `${drDir}（证据较少）` : drDir,
    confidence: conf,
    sampleCount,
  });

  const totalVocals = [...vocalTypeCounts.values()].reduce((s, v) => s + v, 0);
  const topVocal = [...vocalTypeCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (topVocal && totalVocals >= 4 && topVocal[1] / totalVocals >= 0.55) {
    const labelMap: Record<string, string> = {
      female_vocal: '偏爱女声演绎',
      male_vocal: '偏爱男声演绎',
      instrumental: '偏爱纯器乐演奏',
    };
    const text = labelMap[topVocal[0]];
    if (text) {
      prefs.push({
        attribute: 'vocal_type',
        label: '人声倾向',
        targetCenter: Number((topVocal[1] / totalVocals).toFixed(2)),
        targetSpread: 0.25,
        preferredCategory: topVocal[0],
        direction: conf === 'low' ? `${text}（证据较少）` : text,
        confidence: conf,
        sampleCount,
      });
    }
  }

  return prefs;
}

/**
 * 依据个人属性偏好区间计算候选曲目的温和乘子，严格限制在 [0.85, 1.15]：
 * - 无已验证声学 DSP 特征时返回中性值 1.0 且不编造声音匹配标签；
 * - 低置信偏好自动收缩，避免稀疏数据垄断排序。
 */
export function scoreCandidateAttributeFit(
  dsp: AcousticDspFeatures | undefined,
  vocalType: string | undefined,
  prefs: readonly PersonalAttributePreference[],
  bounds: { min: number; max: number } = { min: 0.85, max: 1.15 },
): { multiplier: number; matchedLabels: string[] } {
  if (!dsp || prefs.length === 0) {
    return { multiplier: 1.0, matchedLabels: [] };
  }
  let delta = 0;
  const matchedLabels: string[] = [];

  for (const pref of prefs) {
    if (pref.confidence === 'insufficient') continue;
    const shrinkage = pref.confidence === 'high' ? 1.0 : pref.confidence === 'medium' ? 0.65 : 0.3;

    if (pref.attribute === 'bass_weight') {
      const value = dsp.subBass30_60 + dsp.bass60_120;
      const dist = Math.abs(value - pref.targetCenter) / Math.max(0.05, pref.targetSpread);
      if (dist <= 0.85) {
        delta += 0.055 * shrinkage;
        if (pref.confidence !== 'low') matchedLabels.push('低频区间契合');
      } else if (dist >= 2.2) {
        delta -= 0.045 * shrinkage;
      }
    } else if (pref.attribute === 'vocal_prominence') {
      const dist = Math.abs(dsp.vocalRatio - pref.targetCenter) / Math.max(0.05, pref.targetSpread);
      if (dist <= 0.85) {
        delta += 0.045 * shrinkage;
        if (pref.confidence !== 'low') matchedLabels.push('人声位置契合');
      } else if (dist >= 2.2) {
        delta -= 0.035 * shrinkage;
      }
    } else if (pref.attribute === 'dynamic_range') {
      const dist = Math.abs(dsp.dynamicRangeDb - pref.targetCenter) / Math.max(1.5, pref.targetSpread);
      if (dist <= 0.85) {
        delta += 0.035 * shrinkage;
      } else if (dist >= 2.3) {
        delta -= 0.03 * shrinkage;
      }
    } else if (pref.attribute === 'vocal_type' && pref.preferredCategory && vocalType) {
      if (vocalType === pref.preferredCategory) {
        delta += 0.04 * shrinkage;
      }
    }
  }

  return {
    multiplier: clamp(1.0 + delta, bounds.min, bounds.max),
    matchedLabels,
  };
}

export function buildPersonalTasteModel(input: {
  seeds: readonly StoredHeartSeed[];
  recentEvents: readonly PersonalBehaviorEvent[];
  lookupProfile?: (recordingId: string, seed?: StoredHeartSeed) => AcousticTrackRecord | null;
  embeddings?: ReadonlyMap<string, Float32Array>;
  nowMs: number;
}): PersonalTasteModel {
  const clusters = buildPersonalInterestClusters({
    seeds: input.seeds,
    recentEvents: input.recentEvents,
    ...(input.lookupProfile ? { lookupProfile: (s) => input.lookupProfile!(s.recording.recordingId, s) } : {}),
    ...(input.embeddings ? { embeddings: input.embeddings } : {}),
    nowMs: input.nowMs,
  });
  const attributePreferences = buildPersonalAttributePreferences({
    seeds: input.seeds,
    recentEvents: input.recentEvents,
    ...(input.lookupProfile ? { lookupProfile: input.lookupProfile } : {}),
  });
  const { neighbors, pairCount } = buildPersonalCoListenGraph(input.recentEvents);
  const recentCutoff = input.nowMs - RECENT_WINDOW_MS;
  const recentPositiveIds = new Set<string>();
  for (const ev of input.recentEvents) {
    if (ev.occurredAt >= recentCutoff && (ev.eventType === 'heart' ||
      (ev.selectionMode !== 'automatic' && (ev.eventType === 'effective_listen' || ev.eventType === 'replay')))) {
      recentPositiveIds.add(ev.recordingId);
    }
  }
  return {
    clusters,
    attributePreferences,
    coListenNeighbors: neighbors,
    coListenPairCount: pairCount,
    recentPositiveIds,
  };
}
