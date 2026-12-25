import { randomUUID } from 'node:crypto';
import type {
  MousaHeartbeatFeedbackResult,
  MousaHeartbeatFeedbackSignal,
  MousaHeartbeatMode,
  MousaHeartbeatNextResult,
  MousaHeartbeatSessionBatch,
  MousaHeartbeatTrackItem,
  MousaRecordingSourceRef,
  MousaRecordingSummary,
  TrackSummary,
} from '@music-bridge/contracts';
import { SEMANTIC_TAG_LABELS, type SemanticInsightLookup } from '../music-analysis/music-analysis-service.js';
import type { NeteasePort } from '../netease/types.js';
import { BridgeError } from '../shared/errors.js';
import {
  computeFoldedWorkKey,
  type AcousticTrackRecord,
  type AudioIndexPort,
} from './audio-index.js';
import { collectHeartbeatCloudSignals } from './cloud-taste.js';
import type { LocalCatalogCandidateTrack, LocalCatalogRecallPort } from './local-catalog-reader.js';
import { isFillerDiscoveryTrack, isSuspiciousDaily35Candidate, scoreTrackQualityPrior } from './recommender.js';
import { primaryArtistKey } from './recording-identity.js';
import type { RecommendationsStore, StoredHeartSeed } from './store.js';

const MAX_SESSIONS = 32;
const SESSION_TTL_MS = 4 * 3_600_000;
const DEFAULT_BATCH_SIZE = 12;
const DEFAULT_NEXT_COUNT = 8;
const DEFAULT_REPLACEMENT_COUNT = 4;

const MODE_CADENCE: Record<MousaHeartbeatMode, readonly ('heart' | 'discovery')[]> = {
  // ~75% 红心 : 25% 未红心惊喜
  familiar: ['heart', 'heart', 'heart', 'discovery'],
  // ~60% 红心 : 40% 未红心惊喜（默认经典心动节奏）
  balanced: ['heart', 'discovery', 'heart', 'heart', 'discovery'],
  // ~35% 红心 : 65% 未红心惊喜
  discovery: ['heart', 'discovery', 'discovery'],
};

interface HeartbeatPoolCandidate {
  recording: MousaRecordingSummary;
  foldedWorkKey: string;
  primaryArtistKey: string;
  albumKey: string;
  kind: 'heart' | 'discovery';
  sourceMode: 'local_lossless' | 'netease_fallback';
  baseScore: number;
  reasonText: string;
  evidenceTags: string[];
  acousticRecordingId?: string;
  embedding?: Float32Array;
  similarity?: number;
  primaryGenre?: string;
  vocalType?: string;
  language?: string;
  semanticTags: readonly string[];
}

interface HeartbeatSessionState {
  sessionId: string;
  accountDomain: string;
  mode: MousaHeartbeatMode;
  localOnly: boolean;
  targetClient: 'desktop' | 'mobile' | 'roon';
  anchor: MousaHeartbeatTrackItem;
  anchorTitle: string;
  anchorGenre?: string;
  anchorVocalType?: string;
  anchorLanguage?: string;
  anchorTags: Set<string>;
  sessionVector?: Float32Array;
  avoidVectors: Float32Array[];
  avoidArtists: Map<string, number>;
  preferredGenres: Map<string, number>;
  preferredTags: Map<string, number>;
  emittedRecordingIds: Set<string>;
  emittedWorkKeys: Set<string>;
  skippedIds: Set<string>;
  recentArtistKeys: string[];
  recentAlbumKeys: string[];
  recentNeteaseStreak: number;
  heartPool: HeartbeatPoolCandidate[];
  discoveryPool: HeartbeatPoolCandidate[];
  candidateByRecordingId: Map<string, HeartbeatPoolCandidate>;
  representativeWorkKeys: Set<string>;
  heartedWorkKeys: Set<string>;
  userVocalPreferenceShare: number;
  cadenceCursor: number;
  emittedTotal: number;
  emittedLocalCount: number;
  cloudSignalsUsed: boolean;
  createdAt: number;
  lastTouchedAt: number;
}

export interface HeartbeatRadioEngineOptions {
  store: RecommendationsStore;
  localCatalog?: LocalCatalogRecallPort | undefined;
  audioIndex?: AudioIndexPort | undefined;
  getSemanticInsights?: (() => SemanticInsightLookup | null | undefined) | undefined;
  netease?: NeteasePort | undefined;
  enableCloudTaste?: boolean | undefined;
  allowDesktopCueSegments?: boolean | undefined;
  enrichRecording?: ((recording: MousaRecordingSummary) => MousaRecordingSummary) | undefined;
  now?: (() => number) | undefined;
}

function normalizeVector(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!;
    normSq += v * v;
  }
  const norm = Math.sqrt(normSq);
  if (norm <= 1e-8) return new Float32Array(vec);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i]! / norm;
  }
  return out;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  const denom = Math.sqrt(na * nb);
  return denom > 1e-8 ? dot / denom : 0;
}

function blendVectors(base: Float32Array, delta: Float32Array, baseWeight: number, deltaWeight: number): Float32Array {
  const len = Math.min(base.length, delta.length);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = base[i]! * baseWeight + delta[i]! * deltaWeight;
  }
  return normalizeVector(out);
}

function normalizeAlbumKey(album: string | undefined, artistKey: string): string {
  const clean = (album ?? '').trim().toLocaleLowerCase();
  return clean ? `${artistKey}::${clean}` : '';
}

function localTrackToSourceRef(local: LocalCatalogCandidateTrack): MousaRecordingSourceRef {
  return {
    sourceKind: 'local',
    sourceEntityId: local.trackId,
    trackId: local.trackId,
    playable: local.playableDirect,
    isCueSegment: local.isCueSegment,
    ...(local.audioFormat ? { audioFormat: local.audioFormat } : {}),
    ...(local.editionLabel ? { editionLabel: local.editionLabel } : {}),
  };
}

function acousticRecordToSourceRef(tr: AcousticTrackRecord, allowCue: boolean): MousaRecordingSourceRef {
  return {
    sourceKind: 'local',
    sourceEntityId: tr.sourceEntityId,
    trackId: tr.localTrackId,
    playable: tr.isCueSegment ? allowCue : true,
    isCueSegment: tr.isCueSegment,
    ...(tr.isCueSegment ? { parentTrackId: tr.localTrackId } : {}),
    ...(tr.cueStartFrame !== undefined ? { cueStartFrame: tr.cueStartFrame } : {}),
    ...(tr.cueEndFrame !== undefined ? { cueEndFrame: tr.cueEndFrame } : {}),
    ...(tr.cueTimebaseHz !== undefined ? { cueTimebaseHz: tr.cueTimebaseHz } : {}),
    ...(tr.audioFormat ? { audioFormat: tr.audioFormat } : {}),
    ...(tr.editionLabel ? { editionLabel: tr.editionLabel } : {}),
  };
}

function neteaseTrackToSourceRef(track: TrackSummary): MousaRecordingSourceRef {
  return {
    sourceKind: 'netease',
    sourceEntityId: track.id,
    playable: true,
    ...(track.artworkUrl ? { artworkUrl: track.artworkUrl } : {}),
    trackId: track.id,
  };
}

function formatAudioBadge(rec: MousaRecordingSummary): string | undefined {
  const localSrc = rec.sources.find(s => s.sourceKind === 'local' && s.playable);
  const fmt = localSrc?.audioFormat?.trim().toUpperCase();
  if (!fmt) return undefined;
  return fmt;
}

export class HeartbeatRadioEngine {
  private readonly store: RecommendationsStore;
  private readonly localCatalog: LocalCatalogRecallPort | undefined;
  private readonly audioIndex: AudioIndexPort | undefined;
  private readonly getSemanticInsights: (() => SemanticInsightLookup | null | undefined) | undefined;
  private readonly netease: NeteasePort | undefined;
  private readonly enableCloudTaste: boolean;
  private readonly allowDesktopCueSegments: boolean;
  private readonly enrichRecording: ((recording: MousaRecordingSummary) => MousaRecordingSummary) | undefined;
  private readonly now: () => number;
  private readonly sessions = new Map<string, HeartbeatSessionState>();

  constructor(options: HeartbeatRadioEngineOptions) {
    this.store = options.store;
    this.localCatalog = options.localCatalog;
    this.audioIndex = options.audioIndex;
    this.getSemanticInsights = options.getSemanticInsights;
    this.netease = options.netease;
    this.enableCloudTaste = options.enableCloudTaste === true;
    this.allowDesktopCueSegments = options.allowDesktopCueSegments === true;
    this.enrichRecording = options.enrichRecording;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneSessions(nowMs: number): void {
    for (const [id, session] of this.sessions) {
      if (nowMs - session.lastTouchedAt > SESSION_TTL_MS) {
        this.sessions.delete(id);
      }
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      let oldestId: string | undefined;
      let oldestTime = Number.POSITIVE_INFINITY;
      for (const [id, session] of this.sessions) {
        if (session.lastTouchedAt < oldestTime) {
          oldestTime = session.lastTouchedAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      this.sessions.delete(oldestId);
    }
  }

  private isLocalSourcePlayable(
    src: MousaRecordingSourceRef,
    targetClient: 'desktop' | 'mobile' | 'roon',
  ): boolean {
    if (src.sourceKind !== 'local' || !src.playable) return false;
    const allowCue = targetClient === 'desktop' && this.allowDesktopCueSegments;
    if (src.isCueSegment && (!allowCue || !src.parentTrackId)) return false;
    const tid = src.isCueSegment ? (src.parentTrackId ?? src.trackId) : (src.trackId ?? src.sourceEntityId);
    if (this.localCatalog?.hasTrackId && tid && !this.localCatalog.hasTrackId(tid)) return false;
    return true;
  }

  private upgradeRecordingLocalFirst(
    rec: MousaRecordingSummary,
    localOnly: boolean,
    targetClient: 'desktop' | 'mobile' | 'roon',
    nowMs: number,
  ): { recording: MousaRecordingSummary; sourceMode: 'local_lossless' | 'netease_fallback'; localTrack?: LocalCatalogCandidateTrack } | null {
    const base = this.enrichRecording ? this.enrichRecording(rec) : rec;
    const playableLocalSources = base.sources.filter(s => this.isLocalSourcePlayable(s, targetClient));
    const neteaseSources = base.sources.filter(s => s.sourceKind === 'netease' && s.playable);

    if (playableLocalSources.length > 0) {
      const orderedSources = localOnly ? playableLocalSources : [...playableLocalSources, ...neteaseSources];
      const next: MousaRecordingSummary = { ...base, sources: orderedSources };
      return { recording: next, sourceMode: 'local_lossless' };
    }

    const localHit = this.localCatalog?.matchTrackToLocal?.({
      title: base.title,
      artists: base.artists,
      ...(base.album ? { album: base.album } : {}),
      ...(base.durationMs ? { durationMs: base.durationMs } : {}),
      versionMarkers: base.versionMarkers,
    });

    if (localHit) {
      const localSrc = localTrackToSourceRef(localHit);
      const existingNetease = base.sources.filter(s => s.sourceKind === 'netease' && s.playable);
      const sources = localOnly ? [localSrc] : [localSrc, ...existingNetease];
      const localArtworkHash = base.localArtworkHash ?? localHit.artworkContentHash;
      return {
        recording: {
          ...base,
          sources,
          ...(localArtworkHash ? { localArtworkHash } : {}),
        },
        sourceMode: 'local_lossless',
        localTrack: localHit,
      };
    }

    if (localOnly) return null;
    if (neteaseSources.length === 0) return null;
    return {
      recording: { ...base, sources: neteaseSources },
      sourceMode: 'netease_fallback',
    };
  }

  private extractSemanticTags(
    rec: MousaRecordingSummary,
    profile?: AcousticTrackRecord | null,
    localTrack?: LocalCatalogCandidateTrack,
  ): string[] {
    const out = new Set<string>();
    for (const tag of rec.moodTags ?? []) out.add(tag);
    for (const tag of profile?.moodTags ?? []) out.add(tag);
    for (const st of localTrack?.semanticTags ?? []) {
      const lbl = SEMANTIC_TAG_LABELS[st as keyof typeof SEMANTIC_TAG_LABELS] ?? st;
      if (lbl) out.add(lbl);
    }
    const sem = this.getSemanticInsights?.();
    if (sem) {
      const localSrc = rec.sources.find(s => s.sourceKind === 'local');
      const insight = (localSrc ? sem.bySourceId.get(localSrc.sourceEntityId) ?? sem.bySourceId.get(localSrc.trackId ?? '') : undefined)
        ?? (profile ? sem.bySourceId.get(profile.sourceEntityId) ?? sem.bySourceId.get(profile.localTrackId) ?? sem.byRecordingId.get(profile.recordingId) : undefined)
        ?? sem.byRecordingId.get(rec.recordingId);
      for (const st of insight?.semanticTags ?? []) {
        const lbl = SEMANTIC_TAG_LABELS[st] ?? st;
        if (lbl) out.add(lbl);
      }
    }
    return [...out].slice(0, 8);
  }

  private lookupProfile(rec: MousaRecordingSummary): AcousticTrackRecord | null {
    if (!this.audioIndex?.lookupTrackProfile) return null;
    const localSrc = rec.sources.find(s => s.sourceKind === 'local');
    if (localSrc && this.audioIndex.lookupBySourceEntityId) {
      const bySrc = this.audioIndex.lookupBySourceEntityId(localSrc.sourceEntityId)
        ?? (localSrc.trackId ? this.audioIndex.lookupBySourceEntityId(localSrc.trackId) : null);
      if (bySrc) return bySrc;
    }
    return this.audioIndex.lookupTrackProfile({
      recordingId: rec.recordingId,
      title: rec.title,
      artists: rec.artists,
      ...(rec.album ? { album: rec.album } : {}),
      ...(rec.durationMs ? { durationMs: rec.durationMs } : {}),
    });
  }

  private async resolveAnchorRecording(options: {
    accountDomain: string;
    seedRecordingId?: string | undefined;
    seedLocalTrackId?: string | undefined;
    seedNeteaseTrackId?: string | undefined;
    localOnly: boolean;
    targetClient: 'desktop' | 'mobile' | 'roon';
    seeds: readonly StoredHeartSeed[];
    nowMs: number;
  }): Promise<{ recording: MousaRecordingSummary; sourceMode: 'local_lossless' | 'netease_fallback'; localTrack?: LocalCatalogCandidateTrack; aggregatedLiked: boolean; activeHeartSources: readonly ('netease' | 'local' | 'mobile' | 'roon')[] }> {
    const { accountDomain, seedRecordingId, seedLocalTrackId, seedNeteaseTrackId, localOnly, targetClient, seeds, nowMs } = options;
    let rawRec: MousaRecordingSummary | undefined;

    if (seedRecordingId) {
      rawRec = this.store.getRecordingSummary(seedRecordingId)
        ?? seeds.find(s => s.recording.recordingId === seedRecordingId)?.recording;
    }
    if (!rawRec && seedLocalTrackId && this.localCatalog?.trackById) {
      const tr = this.localCatalog.trackById(seedLocalTrackId);
      if (tr) {
        rawRec = this.store.upsertRecordingWithSource({
          title: tr.title,
          artists: tr.artists,
          album: tr.album,
          year: tr.year,
          durationMs: tr.durationMs,
          ...this.localCatalog.recordingTags?.(tr.trackId),
          source: localTrackToSourceRef(tr),
          nowMs,
        });
      }
    }
    if (!rawRec && seedNeteaseTrackId) {
      const fromSeed = seeds.find(s => s.recording.sources.some(src => src.sourceKind === 'netease' && src.sourceEntityId === seedNeteaseTrackId));
      if (fromSeed) {
        rawRec = fromSeed.recording;
      } else if (this.enableCloudTaste && this.netease?.configured) {
        try {
          const track = await this.netease.getTrack(seedNeteaseTrackId);
          if (track) {
            rawRec = this.store.upsertRecordingWithSource({
              title: track.title,
              artists: track.artists,
              album: track.album,
              durationMs: track.durationMs,
              artworkUrl: track.artworkUrl,
              source: neteaseTrackToSourceRef(track),
              nowMs,
            });
          }
        } catch {
          // ignore network errors
        }
      }
    }

    // 未显式指定锚点：从当前成员红心中优先挑一首有本地无损匹配或声学档案的近期红心作为情绪锚点
    if (!rawRec && seeds.length > 0) {
      const candidates = seeds.filter(s => s.entityLevel === 'track').slice(0, 60);
      for (const s of candidates) {
        const up = this.upgradeRecordingLocalFirst(s.recording, true, targetClient, nowMs);
        if (up) {
          rawRec = up.recording;
          break;
        }
      }
      if (!rawRec && !localOnly) {
        rawRec = candidates[0]?.recording;
      }
    }

    // 零红心冷启动兜底：取本地库第一首高置信直放曲目
    if (!rawRec && this.localCatalog?.listAllPlayableTracks) {
      const firstLocal = this.localCatalog.listAllPlayableTracks().find(t => t.playableDirect && !t.isCueSegment);
      if (firstLocal) {
        rawRec = this.store.upsertRecordingWithSource({
          title: firstLocal.title,
          artists: firstLocal.artists,
          album: firstLocal.album,
          year: firstLocal.year,
          durationMs: firstLocal.durationMs,
          source: localTrackToSourceRef(firstLocal),
          nowMs,
        });
      }
    }

    if (!rawRec) {
      throw new BridgeError('BAD_REQUEST', '尚未找到可作为心动起点的红心或本地曲目，请先收藏一首歌。', { httpStatus: 400 });
    }

    // 对锚点本身优先升级到本地无损；若用户显式选中纯云端红心且开了 localOnly，仍保留它做氛围种子
    const upgraded = this.upgradeRecordingLocalFirst(rawRec, localOnly, targetClient, nowMs)
      ?? this.upgradeRecordingLocalFirst(rawRec, false, targetClient, nowMs);
    if (!upgraded) {
      throw new BridgeError('TRACK_UNAVAILABLE', '当前锚点曲目暂无可播音源，请换一首红心开启心动模式。', { httpStatus: 404 });
    }

    const heartState = this.store.getAggregatedHeartState(accountDomain, upgraded.recording.recordingId);
    return {
      ...upgraded,
      aggregatedLiked: heartState.aggregatedLiked,
      activeHeartSources: heartState.activeSources,
    };
  }

  private scoreCandidateDynamic(session: HeartbeatSessionState, cand: HeartbeatPoolCandidate): number {
    let score = cand.baseScore;
    if (session.sessionVector && cand.embedding) {
      const sim = cosineSimilarity(session.sessionVector, cand.embedding);
      cand.similarity = Number(sim.toFixed(4));
      // 声学相似度映射到正向权重（0.40..0.95 -> 强相关）
      score += Math.max(-0.25, (sim - 0.32) * 1.15);
    }
    if (cand.primaryGenre) {
      if (cand.primaryGenre === session.anchorGenre) score += 0.14;
      const pref = session.preferredGenres.get(cand.primaryGenre) ?? 0;
      if (pref > 0) score += Math.min(0.18, pref * 0.05);
    }
    if (cand.language && session.anchorLanguage) {
      if (cand.language === session.anchorLanguage) {
        // 欧美/日语等非默认语种锚点给予更强的同语种氛围锁定
        score += (session.anchorLanguage === 'en' || session.anchorLanguage === 'ja') ? 0.34 : 0.14;
      } else if (
        (session.anchorLanguage === 'en' && (cand.language === 'zh' || cand.language === 'yue'))
        || ((session.anchorLanguage === 'zh' || session.anchorLanguage === 'yue') && cand.language === 'ja')
      ) {
        score -= 0.12;
      }
    }
    if (cand.vocalType && session.anchorVocalType && cand.vocalType === session.anchorVocalType) {
      score += 0.08;
    }
    let tagOverlap = 0;
    for (const tag of cand.semanticTags) {
      if (session.anchorTags.has(tag)) tagOverlap += 1;
      const pref = session.preferredTags.get(tag) ?? 0;
      if (pref > 0) score += Math.min(0.10, pref * 0.03);
    }
    if (tagOverlap > 0) score += Math.min(0.22, tagOverlap * 0.08);

    // 负向漂移：回避刚切掉的艺人或声学方向
    const skipArtistCount = session.avoidArtists.get(cand.primaryArtistKey) ?? 0;
    if (skipArtistCount > 0) {
      score -= Math.min(0.95, skipArtistCount * 0.45);
    }
    if (session.avoidVectors.length > 0 && cand.embedding) {
      let maxAvoidSim = 0;
      for (const av of session.avoidVectors) {
        const s = cosineSimilarity(av, cand.embedding);
        if (s > maxAvoidSim) maxAvoidSim = s;
      }
      if (maxAvoidSim > 0.72) {
        score -= (maxAvoidSim - 0.72) * 1.4;
      }
    }

    // 本地无损体验加分
    if (cand.sourceMode === 'local_lossless') score += 0.12;
    return score;
  }

  private pickFromPool(
    session: HeartbeatSessionState,
    pool: HeartbeatPoolCandidate[],
    relaxSpacing: boolean,
  ): HeartbeatPoolCandidate | undefined {
    const recentArtists = session.recentArtistKeys.slice(-3);
    const recentAlbums = session.recentAlbumKeys.slice(-4);

    let best: HeartbeatPoolCandidate | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;

    for (const cand of pool) {
      if (session.emittedRecordingIds.has(cand.recording.recordingId)) continue;
      if (session.emittedWorkKeys.has(cand.foldedWorkKey)) continue;
      if (session.skippedIds.has(cand.recording.recordingId)) continue;
      if (session.localOnly && cand.sourceMode !== 'local_lossless') continue;

      if (!relaxSpacing) {
        if ((session.avoidArtists.get(cand.primaryArtistKey) ?? 0) > 0) continue;
        if (recentArtists.includes(cand.primaryArtistKey)) continue;
        if (cand.albumKey && recentAlbums.includes(cand.albumKey)) continue;
        if (session.recentNeteaseStreak >= 2 && cand.sourceMode === 'netease_fallback') continue;
      } else {
        // 宽松兜底仍尽量避免连续两首同一艺人或刚刚跳过 >=2 次的艺人
        if ((session.avoidArtists.get(cand.primaryArtistKey) ?? 0) >= 2) continue;
        if (session.recentArtistKeys[session.recentArtistKeys.length - 1] === cand.primaryArtistKey) continue;
      }

      const score = this.scoreCandidateDynamic(session, cand);
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }
    return best;
  }

  private materializeItem(session: HeartbeatSessionState, cand: HeartbeatPoolCandidate): MousaHeartbeatTrackItem {
    const heartState = this.store.getAggregatedHeartState(session.accountDomain, cand.recording.recordingId);
    const fmt = formatAudioBadge(cand.recording);
    const tags = [...cand.evidenceTags];
    if (cand.sourceMode === 'local_lossless') {
      const label = fmt ? `本地 ${fmt}` : '本地无损';
      if (!tags.includes(label)) tags.unshift(label);
    } else if (!tags.includes('网易云补全')) {
      tags.push('网易云补全');
    }
    return {
      recording: cand.recording,
      kind: cand.kind,
      reasonText: cand.reasonText,
      evidenceTags: tags.slice(0, 6),
      sourceMode: cand.sourceMode,
      aggregatedLiked: heartState.aggregatedLiked,
      activeHeartSources: heartState.activeSources,
      ...(cand.similarity !== undefined ? { similarity: cand.similarity } : {}),
    };
  }

  private emitBatch(session: HeartbeatSessionState, count: number): MousaHeartbeatTrackItem[] {
    const pattern = MODE_CADENCE[session.mode];
    const items: MousaHeartbeatTrackItem[] = [];

    for (let i = 0; i < count; i += 1) {
      const desired = pattern[session.cadenceCursor % pattern.length]!;
      session.cadenceCursor += 1;

      const primaryPool = desired === 'heart' ? session.heartPool : session.discoveryPool;
      const secondaryPool = desired === 'heart' ? session.discoveryPool : session.heartPool;

      const chosen =
        this.pickFromPool(session, primaryPool, false)
        ?? this.pickFromPool(session, secondaryPool, false)
        ?? this.pickFromPool(session, primaryPool, true)
        ?? this.pickFromPool(session, secondaryPool, true);

      if (!chosen) break;

      session.emittedRecordingIds.add(chosen.recording.recordingId);
      session.emittedWorkKeys.add(chosen.foldedWorkKey);
      session.recentArtistKeys.push(chosen.primaryArtistKey);
      if (session.recentArtistKeys.length > 10) session.recentArtistKeys.shift();
      if (chosen.albumKey) {
        session.recentAlbumKeys.push(chosen.albumKey);
        if (session.recentAlbumKeys.length > 10) session.recentAlbumKeys.shift();
      }
      if (chosen.sourceMode === 'netease_fallback') {
        session.recentNeteaseStreak += 1;
      } else {
        session.recentNeteaseStreak = 0;
        session.emittedLocalCount += 1;
      }
      session.emittedTotal += 1;

      items.push(this.materializeItem(session, chosen));
    }

    return items;
  }

  private addDiscoveryCloudTrack(
    session: HeartbeatSessionState,
    track: TrackSummary,
    opts: {
      baseScore: number;
      reasonText: string;
      evidenceTag: string;
      blockedIds: ReadonlySet<string>;
      nowMs: number;
      seenDiscoveryKeys: Set<string>;
    },
  ): void {
    const fwk = computeFoldedWorkKey(track.title, track.artists);
    if (session.heartedWorkKeys.has(fwk) || session.emittedWorkKeys.has(fwk) || opts.seenDiscoveryKeys.has(fwk)) return;

    const neteaseSrc = neteaseTrackToSourceRef(track);
    const localHit = this.localCatalog?.matchTrackToLocal?.({
      title: track.title,
      artists: track.artists,
      ...(track.album ? { album: track.album } : {}),
      ...(track.durationMs ? { durationMs: track.durationMs } : {}),
    });

    if (!localHit && session.localOnly) return;

    const stored = this.store.upsertRecordingWithSource({
      title: localHit?.title ?? track.title,
      artists: localHit?.artists.length ? localHit.artists : track.artists,
      album: localHit?.album ?? track.album,
      year: localHit?.year,
      durationMs: localHit?.durationMs ?? track.durationMs,
      artworkUrl: track.artworkUrl,
      source: localHit ? localTrackToSourceRef(localHit) : neteaseSrc,
      nowMs: opts.nowMs,
    });
    if (localHit && !session.localOnly) {
      // 保留网易云源作兜底，同时本地源置顶
      this.store.upsertRecordingWithSource({
        recordingId: stored.recordingId,
        title: stored.title,
        artists: stored.artists,
        album: stored.album,
        durationMs: stored.durationMs,
        artworkUrl: track.artworkUrl,
        source: neteaseSrc,
        nowMs: opts.nowMs,
      });
    }
    if (opts.blockedIds.has(stored.recordingId) || isSuspiciousDaily35Candidate(stored) || isFillerDiscoveryTrack(stored)) return;

    const upgraded = this.upgradeRecordingLocalFirst(stored, session.localOnly, session.targetClient, opts.nowMs);
    if (!upgraded) return;

    const profile = this.lookupProfile(upgraded.recording);
    const quality = scoreTrackQualityPrior(upgraded.recording, {
      representativeWorkKeys: session.representativeWorkKeys,
      userVocalPreferenceShare: session.userVocalPreferenceShare,
      hasLocalLosslessMatch: upgraded.sourceMode === 'local_lossless',
    });

    const pArtist = primaryArtistKey(upgraded.recording.artists);
    const semTags = this.extractSemanticTags(upgraded.recording, profile, localHit ?? upgraded.localTrack);
    const cand: HeartbeatPoolCandidate = {
      recording: upgraded.recording,
      foldedWorkKey: fwk,
      primaryArtistKey: pArtist,
      albumKey: normalizeAlbumKey(upgraded.recording.album, pArtist),
      kind: 'discovery',
      sourceMode: upgraded.sourceMode,
      baseScore: opts.baseScore * quality,
      reasonText: upgraded.sourceMode === 'local_lossless'
        ? `${opts.reasonText} · 已匹配本地无损原件`
        : opts.reasonText,
      evidenceTags: [opts.evidenceTag],
      ...(profile ? { acousticRecordingId: profile.recordingId } : {}),
      ...(profile?.primaryGenre ? { primaryGenre: profile.primaryGenre } : upgraded.recording.primaryGenre ? { primaryGenre: upgraded.recording.primaryGenre } : {}),
      ...(profile?.vocalType ? { vocalType: profile.vocalType } : upgraded.recording.vocalType ? { vocalType: upgraded.recording.vocalType } : {}),
      language: upgraded.recording.language,
      semanticTags: semTags,
    };
    opts.seenDiscoveryKeys.add(fwk);
    session.discoveryPool.push(cand);
    session.candidateByRecordingId.set(cand.recording.recordingId, cand);
  }

  private async refillLocalAcousticDiscovery(
    session: HeartbeatSessionState,
    blockedIds: ReadonlySet<string>,
    nowMs: number,
  ): Promise<void> {
    if (!this.audioIndex) return;
    const allowCue = session.targetClient === 'desktop' && this.allowDesktopCueSegments;
    const seenKeys = new Set<string>([
      ...session.heartedWorkKeys,
      ...session.emittedWorkKeys,
      ...session.discoveryPool.map(c => c.foldedWorkKey),
    ]);

    const addAcousticTrack = (tr: AcousticTrackRecord, sim: number, reasonDetail?: string, tags?: readonly string[]) => {
      if (blockedIds.has(tr.recordingId)) return;
      if (seenKeys.has(tr.foldedWorkKey)) return;
      if (tr.isCueSegment && !allowCue) return;
      if (this.localCatalog?.hasTrackId && !this.localCatalog.hasTrackId(tr.localTrackId)) return;
      if (tr.dsp.dynamicRangeDb >= 35) return;

      const src = acousticRecordToSourceRef(tr, allowCue);
      const stored = this.store.upsertRecordingWithSource({
        recordingId: tr.recordingId,
        title: tr.title,
        artists: tr.artists,
        album: tr.album,
        year: tr.year,
        durationMs: tr.durationMs,
        source: src,
        nowMs,
      });
      if (isSuspiciousDaily35Candidate(stored) || isFillerDiscoveryTrack({ ...stored, primaryGenre: tr.primaryGenre })) return;
      const upgraded = this.upgradeRecordingLocalFirst(stored, true, session.targetClient, nowMs);
      if (!upgraded) return;

      const quality = scoreTrackQualityPrior(
        {
          ...upgraded.recording,
          primaryGenre: tr.primaryGenre,
          vocalType: tr.vocalType,
        },
        {
          representativeWorkKeys: session.representativeWorkKeys,
          userVocalPreferenceShare: session.userVocalPreferenceShare,
          hasLocalLosslessMatch: true,
        },
      );
      if (quality < 0.62) return;

      const pArtist = primaryArtistKey(upgraded.recording.artists);
      const semTags = this.extractSemanticTags(upgraded.recording, tr);
      const cand: HeartbeatPoolCandidate = {
        recording: upgraded.recording,
        foldedWorkKey: tr.foldedWorkKey,
        primaryArtistKey: pArtist,
        albumKey: normalizeAlbumKey(upgraded.recording.album, pArtist),
        kind: 'discovery',
        sourceMode: 'local_lossless',
        baseScore: (0.72 + Math.max(0, sim - 0.40) * 0.9) * quality,
        reasonText: reasonDetail
          ? `与《${session.anchorTitle}》${reasonDetail}`
          : `与《${session.anchorTitle}》声学质地与听感高度契合`,
        evidenceTags: tags && tags.length > 0 ? [...tags.slice(0, 2), '声学契合'] : ['声学契合'],
        acousticRecordingId: tr.recordingId,
        similarity: Number(sim.toFixed(4)),
        primaryGenre: tr.primaryGenre,
        vocalType: tr.vocalType,
        language: upgraded.recording.language,
        semanticTags: semTags,
      };
      seenKeys.add(tr.foldedWorkKey);
      session.discoveryPool.push(cand);
      session.candidateByRecordingId.set(cand.recording.recordingId, cand);
    };

    // 优先使用漂移后的实时 sessionVector 做全库 CLAP 余弦扫描
    if (session.sessionVector && this.audioIndex.queryByTextEmbedding && this.audioIndex.lookupTrackProfile) {
      try {
        const simMap = await this.audioIndex.queryByTextEmbedding(session.sessionVector, {
          limit: 64,
          allowCueSegments: allowCue,
        });
        for (const [rid, sim] of simMap) {
          if (sim < 0.42) continue;
          const profile = this.audioIndex.lookupTrackProfile({ recordingId: rid, title: '', artists: [] });
          if (profile) addAcousticTrack(profile, sim);
        }
      } catch {
        // fallback to queryNeighbors below
      }
    }

    // 同时用锚点 queryNeighbors 补充高精度声学近邻
    const anchorRec = session.anchor.recording;
    try {
      const neighbors = await this.audioIndex.queryNeighbors([anchorRec.recordingId], 64, {
        seeds: [{
          recordingId: anchorRec.recordingId,
          title: anchorRec.title,
          artists: anchorRec.artists,
          ...(anchorRec.album ? { album: anchorRec.album } : {}),
          ...(anchorRec.durationMs ? { durationMs: anchorRec.durationMs } : {}),
        }],
        allowCueSegments: allowCue,
        excludeRecordingIds: new Set([...blockedIds, ...session.emittedRecordingIds]),
        minSimilarity: 0.42,
      });
      for (const hit of neighbors) {
        if (hit.track) addAcousticTrack(hit.track, hit.similarity, hit.reasonDetail, hit.evidenceTags);
      }
    } catch {
      // non-fatal
    }
  }

  async startSession(options: {
    accountDomain: string;
    seedRecordingId?: string | undefined;
    seedLocalTrackId?: string | undefined;
    seedNeteaseTrackId?: string | undefined;
    mode?: MousaHeartbeatMode | undefined;
    localOnly?: boolean | undefined;
    batchSize?: number | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
  }): Promise<MousaHeartbeatSessionBatch> {
    const nowMs = this.now();
    this.pruneSessions(nowMs);

    const accountDomain = options.accountDomain;
    const mode: MousaHeartbeatMode = options.mode ?? 'balanced';
    const localOnly = options.localOnly === true;
    const targetClient = options.targetClient ?? 'desktop';
    const batchSize = Math.min(30, Math.max(4, options.batchSize ?? DEFAULT_BATCH_SIZE));

    const seeds = this.store.getActiveHeartSeeds(accountDomain);
    const blockedIds = this.store.getBlockedRecordingIds(accountDomain);

    const anchorResolved = await this.resolveAnchorRecording({
      accountDomain,
      seedRecordingId: options.seedRecordingId,
      seedLocalTrackId: options.seedLocalTrackId,
      seedNeteaseTrackId: options.seedNeteaseTrackId,
      localOnly,
      targetClient,
      seeds,
      nowMs,
    });

    const anchorRec = anchorResolved.recording;
    const anchorProfile = this.lookupProfile(anchorRec);
    const anchorTags = new Set(this.extractSemanticTags(anchorRec, anchorProfile, anchorResolved.localTrack));
    const anchorFmt = formatAudioBadge(anchorRec);
    const anchorItem: MousaHeartbeatTrackItem = {
      recording: anchorRec,
      kind: 'anchor',
      reasonText: anchorResolved.sourceMode === 'local_lossless'
        ? `心动起点 · 本地${anchorFmt ? ` ${anchorFmt} ` : '无损'}原件`
        : '心动起点 · 网易云原声',
      evidenceTags: [
        anchorResolved.sourceMode === 'local_lossless' ? (anchorFmt ? `本地 ${anchorFmt}` : '本地无损') : '网易云原声',
        '心动锚点',
      ],
      sourceMode: anchorResolved.sourceMode,
      aggregatedLiked: anchorResolved.aggregatedLiked,
      activeHeartSources: anchorResolved.activeHeartSources,
      similarity: 1,
    };

    // 统计用户红心人声占比（用于反水歌先验）
    let vocalSample = 0;
    let vocalCount = 0;
    const heartedWorkKeys = new Set<string>();
    const trackHearts = seeds.filter(s => s.entityLevel === 'track' && !blockedIds.has(s.recording.recordingId));
    for (const s of trackHearts) {
      heartedWorkKeys.add(computeFoldedWorkKey(s.recording.title, s.recording.artists));
      const vt = s.recording.vocalType;
      if (vt && vt !== 'unknown') {
        vocalSample += 1;
        if (vt !== 'instrumental') vocalCount += 1;
      }
    }
    const userVocalPreferenceShare = vocalSample >= 6 ? vocalCount / vocalSample : 0;

    // 1. 拉取只读云端协同信号（严格按 accountDomain 隔离，限时 3.2s + 本地缓存）
    const cloudBundle = this.enableCloudTaste && this.netease?.configured
      ? await collectHeartbeatCloudSignals({
          store: this.store,
          netease: this.netease,
          accountDomain,
          anchor: anchorRec,
          nowMs,
        }).catch(() => ({
          intelligenceTracks: [] as readonly TrackSummary[],
          similarTracks: [] as readonly TrackSummary[],
          playlistCoTracks: [] as readonly TrackSummary[],
          artistTopTracks: [] as readonly TrackSummary[],
          representativeWorkKeys: new Set<string>(),
          cloudUsed: false,
        }))
      : {
          intelligenceTracks: [] as readonly TrackSummary[],
          similarTracks: [] as readonly TrackSummary[],
          playlistCoTracks: [] as readonly TrackSummary[],
          artistTopTracks: [] as readonly TrackSummary[],
          representativeWorkKeys: new Set<string>(),
          cloudUsed: false,
        };

    const intelligenceWorkKeys = new Set(
      cloudBundle.intelligenceTracks.map(t => computeFoldedWorkKey(t.title, t.artists)),
    );

    const anchorFwk = computeFoldedWorkKey(anchorRec.title, anchorRec.artists);
    const anchorArtistKey = primaryArtistKey(anchorRec.artists);
    const anchorAlbumKey = normalizeAlbumKey(anchorRec.album, anchorArtistKey);

    const session: HeartbeatSessionState = {
      sessionId: `hb:${randomUUID().slice(0, 12)}`,
      accountDomain,
      mode,
      localOnly,
      targetClient,
      anchor: anchorItem,
      anchorTitle: anchorRec.title,
      ...(anchorProfile?.primaryGenre ? { anchorGenre: anchorProfile.primaryGenre } : anchorRec.primaryGenre ? { anchorGenre: anchorRec.primaryGenre } : {}),
      ...(anchorProfile?.vocalType ? { anchorVocalType: anchorProfile.vocalType } : anchorRec.vocalType ? { anchorVocalType: anchorRec.vocalType } : {}),
      ...(anchorRec.language !== 'unknown' ? { anchorLanguage: anchorRec.language } : {}),
      anchorTags,
      avoidVectors: [],
      avoidArtists: new Map(),
      preferredGenres: new Map(),
      preferredTags: new Map(),
      emittedRecordingIds: new Set([anchorRec.recordingId]),
      emittedWorkKeys: new Set([anchorFwk]),
      skippedIds: new Set(),
      recentArtistKeys: [anchorArtistKey],
      recentAlbumKeys: anchorAlbumKey ? [anchorAlbumKey] : [],
      recentNeteaseStreak: anchorItem.sourceMode === 'netease_fallback' ? 1 : 0,
      heartPool: [],
      discoveryPool: [],
      candidateByRecordingId: new Map(),
      representativeWorkKeys: new Set(cloudBundle.representativeWorkKeys),
      heartedWorkKeys,
      userVocalPreferenceShare,
      cadenceCursor: 0,
      emittedTotal: anchorItem.sourceMode === 'local_lossless' || !localOnly ? 1 : 0,
      emittedLocalCount: anchorItem.sourceMode === 'local_lossless' ? 1 : 0,
      cloudSignalsUsed: cloudBundle.cloudUsed,
      createdAt: nowMs,
      lastTouchedAt: nowMs,
    };

    // 2. 构建「同氛围红心池」：从当前成员全部红心中逐首优先映射本地无损原件
    const embeddingLookupIds = new Set<string>();
    if (anchorProfile) embeddingLookupIds.add(anchorProfile.recordingId);
    embeddingLookupIds.add(anchorRec.recordingId);

    // 优先把与锚点同语种/同流派的红心排在前面，确保批量 CLAP 向量读取覆盖最相关的红心
    const orderedHearts = [...trackHearts].sort((a, b) => {
      const aLang = session.anchorLanguage && a.recording.language === session.anchorLanguage ? 1 : 0;
      const bLang = session.anchorLanguage && b.recording.language === session.anchorLanguage ? 1 : 0;
      return bLang - aLang;
    });

    const seenHeartKeys = new Set<string>([anchorFwk]);
    for (let i = 0; i < orderedHearts.length; i += 1) {
      const seed = orderedHearts[i]!;
      if (seed.recording.recordingId === anchorRec.recordingId) continue;
      const fwk = computeFoldedWorkKey(seed.recording.title, seed.recording.artists);
      if (seenHeartKeys.has(fwk)) continue;
      seenHeartKeys.add(fwk);

      const upgraded = this.upgradeRecordingLocalFirst(seed.recording, localOnly, targetClient, nowMs);
      if (!upgraded) continue;

      const profile = this.lookupProfile(upgraded.recording);
      if (profile && embeddingLookupIds.size < 420) {
        embeddingLookupIds.add(profile.recordingId);
      } else if (embeddingLookupIds.size < 420) {
        embeddingLookupIds.add(upgraded.recording.recordingId);
      }

      const inIntelligence = intelligenceWorkKeys.has(fwk);
      const pArtist = primaryArtistKey(upgraded.recording.artists);
      const semTags = this.extractSemanticTags(upgraded.recording, profile, upgraded.localTrack);
      // 给同氛围红心温和的确定性扰动，避免每次开同首歌都 100% 相同队列
      const jitter = ((i * 2654435761 + nowMs) % 97) / 2000;
      const cand: HeartbeatPoolCandidate = {
        recording: upgraded.recording,
        foldedWorkKey: fwk,
        primaryArtistKey: pArtist,
        albumKey: normalizeAlbumKey(upgraded.recording.album, pArtist),
        kind: 'heart',
        sourceMode: upgraded.sourceMode,
        baseScore: 0.72 + (inIntelligence ? 0.36 : 0) + jitter,
        reasonText: inIntelligence
          ? `你的红心 · 与《${anchorRec.title}》心动共鸣`
          : `你的红心 · 与《${anchorRec.title}》氛围相近`,
        evidenceTags: inIntelligence ? ['红心共鸣', '心动列表'] : ['红心重温'],
        ...(profile ? { acousticRecordingId: profile.recordingId } : {}),
        ...(profile?.primaryGenre ? { primaryGenre: profile.primaryGenre } : upgraded.recording.primaryGenre ? { primaryGenre: upgraded.recording.primaryGenre } : {}),
        ...(profile?.vocalType ? { vocalType: profile.vocalType } : upgraded.recording.vocalType ? { vocalType: upgraded.recording.vocalType } : {}),
        language: upgraded.recording.language,
        semanticTags: semTags,
      };
      session.heartPool.push(cand);
      session.candidateByRecordingId.set(cand.recording.recordingId, cand);
    }

    // 3. 构建「未红心高命中惊喜池」：云端协同候选（本地优先映射）+ 全库 CLAP 声学近邻
    const seenDiscoveryKeys = new Set<string>();
    cloudBundle.intelligenceTracks.forEach((tr, idx) => {
      this.addDiscoveryCloudTrack(session, tr, {
        baseScore: 1.06 - Math.min(0.24, idx * 0.008),
        reasonText: `与《${anchorRec.title}》同频的心动惊喜`,
        evidenceTag: '心动惊喜',
        blockedIds,
        nowMs,
        seenDiscoveryKeys,
      });
    });
    cloudBundle.similarTracks.forEach((tr, idx) => {
      this.addDiscoveryCloudTrack(session, tr, {
        baseScore: 1.02 - Math.min(0.20, idx * 0.015),
        reasonText: `与《${anchorRec.title}》听众高度共现`,
        evidenceTag: '相似单曲',
        blockedIds,
        nowMs,
        seenDiscoveryKeys,
      });
    });
    cloudBundle.playlistCoTracks.forEach((tr, idx) => {
      this.addDiscoveryCloudTrack(session, tr, {
        baseScore: 0.92 - Math.min(0.20, idx * 0.008),
        reasonText: `与《${anchorRec.title}》常被收录于同一精选歌单`,
        evidenceTag: '同歌单共现',
        blockedIds,
        nowMs,
        seenDiscoveryKeys,
      });
    });
    cloudBundle.artistTopTracks.forEach((tr, idx) => {
      this.addDiscoveryCloudTrack(session, tr, {
        baseScore: 0.86 - Math.min(0.18, idx * 0.012),
        reasonText: `${anchorRec.artists[0] ?? '同艺人'}的高口碑代表作`,
        evidenceTag: '同艺人代表作',
        blockedIds,
        nowMs,
        seenDiscoveryKeys,
      });
    });

    // 4. 一次性批量获取锚点 + 候选池 CLAP 512 维向量（单次 Worker 读取）
    for (const c of session.discoveryPool) {
      if (embeddingLookupIds.size >= 600) break;
      embeddingLookupIds.add(c.acousticRecordingId ?? c.recording.recordingId);
    }
    if (this.audioIndex?.getEmbeddingsByRecordingIds && embeddingLookupIds.size > 0) {
      const embMap = await this.audioIndex.getEmbeddingsByRecordingIds([...embeddingLookupIds]).catch(() => new Map<string, Float32Array>());
      const anchorVec = (anchorProfile ? embMap.get(anchorProfile.recordingId) : undefined)
        ?? embMap.get(anchorRec.recordingId);
      if (anchorVec) {
        session.sessionVector = normalizeVector(anchorVec);
      }
      for (const c of [...session.heartPool, ...session.discoveryPool]) {
        const v = (c.acousticRecordingId ? embMap.get(c.acousticRecordingId) : undefined)
          ?? embMap.get(c.recording.recordingId);
        if (v) c.embedding = normalizeVector(v);
      }
      // 若锚点自身尚未入 CLAP 索引（如待增量索引曲目），用同艺人或同语种/同流派红心平均向量建立真实声学锚点
      if (!session.sessionVector) {
        const anchorArtist = primaryArtistKey(anchorRec.artists);
        const sameArtistVecs = session.heartPool
          .filter(c => c.primaryArtistKey === anchorArtist && c.embedding)
          .slice(0, 4)
          .map(c => c.embedding!);
        const sameStyleVecs = sameArtistVecs.length > 0
          ? sameArtistVecs
          : session.heartPool
              .filter(c => c.embedding && (
                (session.anchorLanguage && c.language === session.anchorLanguage)
                || (session.anchorGenre && c.primaryGenre === session.anchorGenre)
              ))
              .slice(0, 6)
              .map(c => c.embedding!);
        if (sameStyleVecs.length > 0) {
          const dim = sameStyleVecs[0]!.length;
          const avg = new Float32Array(dim);
          for (const v of sameStyleVecs) {
            for (let i = 0; i < dim; i += 1) avg[i] = avg[i]! + v[i]!;
          }
          session.sessionVector = normalizeVector(avg);
        }
      }
    }

    // 5. 补充本地 CLAP 声学近邻（本地优先无损）
    await this.refillLocalAcousticDiscovery(session, blockedIds, nowMs);

    // 6. 若发现池依然偏薄，优先按声学流派/同语种分散抽样（严禁从索引 0 连续抽同一艺人，每艺人上限 2 首）
    if (session.discoveryPool.length < 24 && this.audioIndex?.queryByGenres && session.anchorGenre) {
      const genreTracks = this.audioIndex.queryByGenres(new Map([[session.anchorGenre, 1]]), {
        limit: 48,
        allowCueSegments: targetClient === 'desktop' && this.allowDesktopCueSegments,
        excludeRecordingIds: new Set([...blockedIds, ...session.emittedRecordingIds]),
        seedHash: (nowMs >>> 0) ^ session.anchorTitle.length * 131,
      });
      const fbArtistCount = new Map<string, number>();
      for (const tr of genreTracks) {
        if (session.discoveryPool.length >= 44) break;
        if (seenDiscoveryKeys.has(tr.foldedWorkKey) || session.heartedWorkKeys.has(tr.foldedWorkKey) || session.emittedWorkKeys.has(tr.foldedWorkKey)) continue;
        if (this.localCatalog?.hasTrackId && !this.localCatalog.hasTrackId(tr.localTrackId)) continue;
        const pArtist = primaryArtistKey(tr.artists);
        if ((fbArtistCount.get(pArtist) ?? 0) >= 2) continue;
        const stored = this.store.upsertRecordingWithSource({
          recordingId: tr.recordingId,
          title: tr.title,
          artists: tr.artists,
          album: tr.album,
          year: tr.year,
          durationMs: tr.durationMs,
          source: acousticRecordToSourceRef(tr, targetClient === 'desktop' && this.allowDesktopCueSegments),
          nowMs,
        });
        if (blockedIds.has(stored.recordingId) || isSuspiciousDaily35Candidate(stored) || isFillerDiscoveryTrack({ ...stored, primaryGenre: tr.primaryGenre })) continue;
        if (session.anchorLanguage && stored.language !== 'unknown' && stored.language !== session.anchorLanguage) continue;
        const upgraded = this.upgradeRecordingLocalFirst(stored, true, targetClient, nowMs);
        if (!upgraded) continue;
        seenDiscoveryKeys.add(tr.foldedWorkKey);
        fbArtistCount.set(pArtist, (fbArtistCount.get(pArtist) ?? 0) + 1);
        const cand: HeartbeatPoolCandidate = {
          recording: upgraded.recording,
          foldedWorkKey: tr.foldedWorkKey,
          primaryArtistKey: pArtist,
          albumKey: normalizeAlbumKey(upgraded.recording.album, pArtist),
          kind: 'discovery',
          sourceMode: 'local_lossless',
          baseScore: 0.68,
          reasonText: `与《${session.anchorTitle}》同风格本地无损延伸`,
          evidenceTags: ['同风格延伸'],
          acousticRecordingId: tr.recordingId,
          primaryGenre: tr.primaryGenre,
          vocalType: tr.vocalType,
          language: upgraded.recording.language,
          semanticTags: this.extractSemanticTags(upgraded.recording, tr),
        };
        session.discoveryPool.push(cand);
        session.candidateByRecordingId.set(cand.recording.recordingId, cand);
      }
    }

    if (session.discoveryPool.length < 20 && this.localCatalog?.listAllPlayableTracks) {
      const allLocal = this.localCatalog.listAllPlayableTracks();
      const total = allLocal.length;
      if (total > 0) {
        const stride = Math.max(1, Math.floor(total / Math.min(total, 600)));
        const startOffset = Math.abs((nowMs >>> 0) + session.anchorTitle.length * 97) % total;
        const fbArtistCount = new Map<string, number>();
        for (let step = 0; step < Math.min(total, 600) && session.discoveryPool.length < 40; step += 1) {
          const tr = allLocal[(startOffset + step * stride) % total]!;
          if (!tr.playableDirect || tr.isCueSegment) continue;
          const fwk = computeFoldedWorkKey(tr.title, tr.artists);
          if (session.heartedWorkKeys.has(fwk) || session.emittedWorkKeys.has(fwk) || seenDiscoveryKeys.has(fwk)) continue;
          const pArtist = primaryArtistKey(tr.artists);
          if ((fbArtistCount.get(pArtist) ?? 0) >= 2) continue;
          if (session.anchorGenre && tr.primaryGenre && tr.primaryGenre !== session.anchorGenre) continue;
          const stored = this.store.upsertRecordingWithSource({
            title: tr.title,
            artists: tr.artists,
            album: tr.album,
            year: tr.year,
            durationMs: tr.durationMs,
            source: localTrackToSourceRef(tr),
            nowMs,
          });
          if (blockedIds.has(stored.recordingId) || isSuspiciousDaily35Candidate(stored) || isFillerDiscoveryTrack(stored)) continue;
          if (session.anchorLanguage && stored.language !== 'unknown' && stored.language !== session.anchorLanguage) continue;
          const upgraded = this.upgradeRecordingLocalFirst(stored, true, targetClient, nowMs);
          if (!upgraded) continue;
          seenDiscoveryKeys.add(fwk);
          fbArtistCount.set(pArtist, (fbArtistCount.get(pArtist) ?? 0) + 1);
          const cand: HeartbeatPoolCandidate = {
            recording: upgraded.recording,
            foldedWorkKey: fwk,
            primaryArtistKey: pArtist,
            albumKey: normalizeAlbumKey(upgraded.recording.album, pArtist),
            kind: 'discovery',
            sourceMode: 'local_lossless',
            baseScore: 0.62,
            reasonText: `本地曲库同风格无损延伸`,
            evidenceTags: ['本地延伸'],
            ...(tr.primaryGenre ? { primaryGenre: tr.primaryGenre } : {}),
            ...(tr.vocalType ? { vocalType: tr.vocalType } : {}),
            language: upgraded.recording.language,
            semanticTags: this.extractSemanticTags(upgraded.recording, null, tr),
          };
          session.discoveryPool.push(cand);
          session.candidateByRecordingId.set(cand.recording.recordingId, cand);
        }
      }
    }

    // 7. 生成首批队列：除 localOnly 且锚点为纯云端外，锚点居首位，其后按模式穿插红心与未红心惊喜
    const includeAnchorInItems = !localOnly || anchorItem.sourceMode === 'local_lossless';
    const followCount = includeAnchorInItems ? Math.max(0, batchSize - 1) : batchSize;
    const followItems = this.emitBatch(session, followCount);
    const items = includeAnchorInItems ? [anchorItem, ...followItems] : followItems;

    this.sessions.set(session.sessionId, session);
    const localMatchRate = session.emittedTotal > 0
      ? Number((session.emittedLocalCount / session.emittedTotal).toFixed(3))
      : 0;

    return {
      sessionId: session.sessionId,
      accountDomain,
      mode,
      localOnly,
      anchor: anchorItem,
      items,
      localMatchRate,
      cloudSignalsUsed: session.cloudSignalsUsed,
      generatedAt: nowMs,
    };
  }

  private requireSession(sessionId: string, accountDomain: string): HeartbeatSessionState {
    const nowMs = this.now();
    this.pruneSessions(nowMs);
    const session = this.sessions.get(sessionId);
    if (!session || session.accountDomain !== accountDomain) {
      throw new BridgeError('BAD_REQUEST', '心动电台会话不存在或已过期，请重新开启心动模式。', { httpStatus: 404 });
    }
    session.lastTouchedAt = nowMs;
    return session;
  }

  async nextBatch(options: {
    accountDomain: string;
    sessionId: string;
    count?: number | undefined;
    mode?: MousaHeartbeatMode | undefined;
    localOnly?: boolean | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
  }): Promise<MousaHeartbeatNextResult> {
    const session = this.requireSession(options.sessionId, options.accountDomain);
    const nowMs = this.now();
    if (options.mode) session.mode = options.mode;
    if (options.localOnly !== undefined) session.localOnly = options.localOnly;
    if (options.targetClient) session.targetClient = options.targetClient;

    const count = Math.min(20, Math.max(1, options.count ?? DEFAULT_NEXT_COUNT));
    const remainingDiscovery = session.discoveryPool.filter(c =>
      !session.emittedRecordingIds.has(c.recording.recordingId)
      && !session.emittedWorkKeys.has(c.foldedWorkKey)
      && (!session.localOnly || c.sourceMode === 'local_lossless'),
    ).length;

    if (remainingDiscovery < count * 2) {
      const blockedIds = this.store.getBlockedRecordingIds(session.accountDomain);
      await this.refillLocalAcousticDiscovery(session, blockedIds, nowMs);
    }

    const items = this.emitBatch(session, count);
    const localMatchRate = session.emittedTotal > 0
      ? Number((session.emittedLocalCount / session.emittedTotal).toFixed(3))
      : 0;

    return {
      sessionId: session.sessionId,
      mode: session.mode,
      localOnly: session.localOnly,
      items,
      localMatchRate,
    };
  }

  async applyFeedback(options: {
    accountDomain: string;
    sessionId: string;
    recordingId: string;
    signal: MousaHeartbeatFeedbackSignal;
    listenedMs?: number | undefined;
    replacementCount?: number | undefined;
    targetClient?: 'desktop' | 'mobile' | 'roon' | undefined;
  }): Promise<MousaHeartbeatFeedbackResult> {
    const session = this.requireSession(options.sessionId, options.accountDomain);
    const nowMs = this.now();
    if (options.targetClient) session.targetClient = options.targetClient;

    const cand = session.candidateByRecordingId.get(options.recordingId);
    const rec = cand?.recording ?? this.store.getRecordingSummary(options.recordingId) ?? undefined;

    // 解析该曲 CLAP 向量以支持实时氛围漂移
    let trackVec = cand?.embedding;
    if (!trackVec && rec && this.audioIndex?.getEmbeddingsByRecordingIds) {
      const profile = this.lookupProfile(rec);
      const ids = profile ? [profile.recordingId, rec.recordingId] : [rec.recordingId];
      const map = await this.audioIndex.getEmbeddingsByRecordingIds(ids).catch(() => new Map<string, Float32Array>());
      const found = (profile ? map.get(profile.recordingId) : undefined) ?? map.get(rec.recordingId);
      if (found) {
        trackVec = normalizeVector(found);
        if (cand) cand.embedding = trackVec;
      }
    }

    let driftApplied = false;
    const isPositive = options.signal === 'effective_listen' || options.signal === 'replay' || options.signal === 'heart';

    if (isPositive) {
      const pullWeight = options.signal === 'effective_listen' ? 0.25 : 0.30;
      if (trackVec) {
        session.sessionVector = session.sessionVector
          ? blendVectors(session.sessionVector, trackVec, 1 - pullWeight, pullWeight)
          : trackVec;
        driftApplied = true;
      }
      if (cand?.primaryGenre) {
        session.preferredGenres.set(cand.primaryGenre, (session.preferredGenres.get(cand.primaryGenre) ?? 0) + 1);
        driftApplied = true;
      }
      for (const tag of cand?.semanticTags ?? []) {
        session.preferredTags.set(tag, (session.preferredTags.get(tag) ?? 0) + 1);
        driftApplied = true;
      }

      // 若用户听完或点了红心，异步用该曲做一次有缓存的 simi_song 增量补充（严格限时 1.5s）
      if (rec && this.enableCloudTaste && this.netease?.configured && this.netease.getSimilarTracks) {
        const neteaseId = rec.sources.find(s => s.sourceKind === 'netease' && /^\d+$/u.test(s.sourceEntityId))?.sourceEntityId;
        if (neteaseId) {
          const cacheKey = `ne_simi_song:${neteaseId}`;
          const cached = this.store.getCloudTasteCache<readonly TrackSummary[]>(cacheKey, nowMs);
          let simiTracks = cached;
          if (!simiTracks) {
            try {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 1_500);
              timer.unref?.();
              try {
                const fetched = await this.netease.getSimilarTracks(neteaseId, { priority: 'background', timeoutMs: 1_500, signal: controller.signal });
                if (fetched.length > 0) {
                  this.store.setCloudTasteCache(cacheKey, fetched, 24 * 3_600_000, nowMs);
                  simiTracks = fetched;
                }
              } finally {
                clearTimeout(timer);
              }
            } catch {
              // ignore timeout/offline
            }
          }
          if (simiTracks && simiTracks.length > 0) {
            const blockedIds = this.store.getBlockedRecordingIds(session.accountDomain);
            const seenDiscoveryKeys = new Set(session.discoveryPool.map(c => c.foldedWorkKey));
            simiTracks.slice(0, 6).forEach((tr, idx) => {
              this.addDiscoveryCloudTrack(session, tr, {
                baseScore: 1.0 - idx * 0.02,
                reasonText: `顺着你刚听过的《${rec.title}》继续延伸`,
                evidenceTag: '实时延伸',
                blockedIds,
                nowMs,
                seenDiscoveryKeys,
              });
            });
          }
        }
      }

      // 将正向听歌记录写入私人学习账本（origin = 'heartbeat'）
      if (rec) {
        this.store.recordFeedbackEvent({
          eventId: randomUUID(),
          accountDomain: session.accountDomain,
          event: {
            eventType: options.signal === 'heart' ? 'heart' : options.signal === 'replay' ? 'replay' : 'effective_listen',
            recordingId: rec.recordingId,
            playbackOrigin: 'heartbeat',
            sessionId: session.sessionId,
            ...(options.listenedMs !== undefined ? { listenedMs: options.listenedMs } : {}),
          },
          nowMs,
        });
      }

      return {
        sessionId: session.sessionId,
        driftApplied,
      };
    }

    // 负向信号（manual_skip / dislike）：实时反向漂移 + 回避同艺人/相近方向 + 返回下一批替代曲目
    session.skippedIds.add(options.recordingId);
    if (rec) {
      const fwk = computeFoldedWorkKey(rec.title, rec.artists);
      session.emittedWorkKeys.add(fwk);
      const pArtist = primaryArtistKey(rec.artists);
      session.avoidArtists.set(pArtist, (session.avoidArtists.get(pArtist) ?? 0) + (options.signal === 'dislike' ? 3 : 1));
      driftApplied = true;

      if (options.signal === 'dislike') {
        const d = new Date(nowMs);
        const recDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        this.store.recordFeedbackAndApply({
          eventId: randomUUID(),
          accountDomain: session.accountDomain,
          event: {
            eventType: 'dislike_recording',
            recordingId: rec.recordingId,
            playbackOrigin: 'heartbeat',
            sessionId: session.sessionId,
            ...(options.listenedMs !== undefined ? { listenedMs: options.listenedMs } : {}),
          },
          recommendationDate: recDate,
          nowMs,
        });
      } else {
        this.store.recordFeedbackEvent({
          eventId: randomUUID(),
          accountDomain: session.accountDomain,
          event: {
            eventType: 'manual_skip',
            recordingId: rec.recordingId,
            playbackOrigin: 'heartbeat',
            sessionId: session.sessionId,
            ...(options.listenedMs !== undefined ? { listenedMs: options.listenedMs } : {}),
          },
          nowMs,
        });
      }
    }
    if (trackVec) {
      session.avoidVectors.push(trackVec);
      if (session.avoidVectors.length > 12) session.avoidVectors.shift();
      if (session.sessionVector) {
        session.sessionVector = blendVectors(session.sessionVector, trackVec, 1.0, -0.20);
      }
      driftApplied = true;
    }

    const replacementCount = Math.min(12, Math.max(1, options.replacementCount ?? DEFAULT_REPLACEMENT_COUNT));
    const replacementItems = this.emitBatch(session, replacementCount);
    return {
      sessionId: session.sessionId,
      driftApplied,
      ...(replacementItems.length > 0 ? { replacementItems } : {}),
    };
  }
}
