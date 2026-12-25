import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { getPrimaryGenreLabel, isPrimaryGenreCode } from '@music-bridge/contracts';
import {
  computeRecordingIdentity,
  normalizeCanonicalText,
  stripVersionParentheticals,
} from './recording-identity.js';

export interface AudiophileDspProfile {
  subBass30_60: number;
  bass60_120: number;
  lowMid120_250: number;
  sustainedBassVsKick: number;
  dynamicRangeDb: number;
  loudnessLufs: number;
  spectralCentroidHz: number;
  vocalRatio: number;
  harmonicRatio: number;
  onsetDensity: number;
  stereoWidth: number;
}

export type AcousticDspFeatures = AudiophileDspProfile;

export interface AcousticTrackRecord {
  rowIndex: number;
  sourceEntityId: string;
  recordingId: string;
  workKey: string;
  foldedWorkKey: string;
  foldedArtistKey: string;
  localTrackId: string;
  assetId: string;
  isCueSegment: boolean;
  cueStartFrame?: number;
  cueEndFrame?: number;
  cueTimebaseHz?: number;
  title: string;
  artists: string[];
  album?: string;
  year?: number;
  durationMs?: number;
  audioFormat?: string;
  editionLabel?: string;
  labelHint?: string;
  relativePath: string;
  primaryGenre: string;
  subGenres: string[];
  vocalType: string;
  moodTags: string[];
  genreConfidence: number;
  genreSources: string[];
  dsp: AudiophileDspProfile;
}

export interface AudioSeedRef {
  recordingId: string;
  title: string;
  artists: readonly string[];
  album?: string;
  versionMarkers?: readonly string[];
  language?: string;
  durationMs?: number;
}

export interface AudioNeighborHit {
  recordingId: string;
  similarity: number;
  seedRecordingId: string;
  seedTitle?: string;
  clusterIndex?: number;
  evidenceTags?: string[];
  reasonDetail?: string;
  track?: AcousticTrackRecord;
}

export interface AlbumLabelSiblingHit {
  track: AcousticTrackRecord;
  reasonKind: 'same_album' | 'same_label';
  anchorRecordingId?: string;
  anchorTitle?: string;
  labelHint?: string;
}

export interface AudioIndexStats {
  indexVersion: string;
  trackCount: number;
  cueTrackCount: number;
}

export interface AudioIndexPort {
  readonly indexVersion?: string | undefined;
  getIndexStats?(): AudioIndexStats | null;
  countUnindexedTracks?(collectionDbPath: string): number;
  queryNeighbors(
    seedRecordingIds: readonly string[],
    limit: number,
    options?: {
      seeds?: readonly AudioSeedRef[];
      allowCueSegments?: boolean;
      excludeRecordingIds?: ReadonlySet<string>;
      minSimilarity?: number;
    },
  ): Promise<readonly AudioNeighborHit[]>;
  getEmbeddingsByRecordingIds?(recordingIds: readonly string[]): Promise<Map<string, Float32Array>>;
  queryByAttributeInterval?(options: {
    bassMin?: number;
    bassMax?: number;
    vocalMin?: number;
    vocalMax?: number;
    vocalType?: string;
    allowCueSegments: boolean;
    excludeRecordingIds?: ReadonlySet<string>;
    limit: number;
    seedHash: number;
  }): readonly AcousticTrackRecord[];
  queryByGenres?(
    genreWeights: ReadonlyMap<string, number>,
    options: {
      limit: number;
      allowCueSegments: boolean;
      excludeArtists?: ReadonlySet<string>;
      excludeRecordingIds?: ReadonlySet<string>;
      seedHash: number;
    },
  ): readonly AcousticTrackRecord[];
  /** U3: Stratified acoustic sampling across ALL distinct primary genres for cold-start new members (strictly <= maxPerArtist per artist). */
  sampleStratifiedDiverse?(options: {
    limit: number;
    allowCueSegments: boolean;
    excludeRecordingIds?: ReadonlySet<string>;
    seedHash: number;
    maxPerArtist?: number;
  }): readonly AcousticTrackRecord[];
  queryAlbumAndLabelSiblings?(
    seeds: readonly AudioSeedRef[],
    options: {
      limit: number;
      allowCueSegments: boolean;
      excludeRecordingIds?: ReadonlySet<string>;
    },
  ): readonly AlbumLabelSiblingHit[];
  lookupTrackProfile?(ref: AudioSeedRef): AcousticTrackRecord | null;
  lookupBySourceEntityId?(sourceEntityId: string): AcousticTrackRecord | null;
  lookupByRelativePath?(
    relativePath: string,
    cue?: { startFrame?: number | null; endFrame?: number | null; timebaseHz?: number | null },
  ): AcousticTrackRecord | null;
  /** 交叉比对同作品的录音室副本时长，过滤错轨 CUE 导致的曲名与音频不符副本。 */
  isStudioDurationOutlier?(options: {
    title: string;
    artists: readonly string[];
    durationMs?: number | undefined;
    album?: string | undefined;
    versionMarkers?: readonly string[] | undefined;
  }): boolean;
  /** Audit #R08: Resolve Traditional/Simplified same-recording local anchor IDs to exclude from discovery channels. */
  resolveSameRecordingIdsForSeeds?(seeds: readonly AudioSeedRef[]): ReadonlySet<string>;
  computeSeedGenreWeights?(seeds: readonly AudioSeedRef[]): Map<string, number>;
  /** Mousa 7.1: Off-thread CLAP Text Tower cosine scan returning recordingId -> similarity [-1..1]. */
  queryByTextEmbedding?(
    textEmbedding: readonly number[] | Float32Array,
    options?: { limit?: number; allowCueSegments?: boolean },
  ): Promise<Map<string, number>>;
  /** Mousa 7.1: Force pointer re-read & vector worker cache invalidation after incremental indexing. */
  reload?(): void;
  close?(): void;
}

// Note: IEEE 754 float16 -> float32 LUT is instantiated strictly inside VECTOR_SCAN_WORKER_SCRIPT (#R10)
// so Core's main thread never allocates vector tables or loads embeddings_fp16.bin.

const TRAD_TO_SIMP: Record<string, string> = {
  陳: '陈', 張: '张', 學: '学', 國: '国', 榮: '荣', 譚: '谭', 詠: '咏', 劉: '刘',
  華: '华', 鄧: '邓', 麗: '丽', 鳳: '凤', 飛: '飞', 費: '费', 羅: '罗', 齊: '齐',
  趙: '赵', 傳: '传', 龍: '龙', 飄: '飘', 韓: '韩', 寶: '宝', 儀: '仪', 葦: '苇',
  孫: '孙', 倫: '伦', 蕭: '萧', 亞: '亚', 軒: '轩', 靜: '静', 楊: '杨', 冪: '幂',
  兒: '儿', 謝: '谢', 鋒: '锋', 許: '许', 漢: '汉', 關: '关', 蘇: '苏', 鄭: '郑',
  呂: '吕', 黃: '黄', 凱: '凯', 鄺: '邝', 雲: '云', 偉: '伟', 傑: '杰', 強: '强',
  嫻: '娴', 憶: '忆', 蓮: '莲', 艷: '艳', 葉: '叶', 盧: '卢', 區: '区', 達: '达',
  鍾: '钟', 鎮: '镇', 濤: '涛', 溫: '温', 衛: '卫', 蘭: '兰', 麥: '麦', 吳: '吴',
  藍: '蓝', 連: '连', 詩: '诗', 謙: '谦', 粵: '粤', 語: '语', 臺: '台', 灣: '湾',
  樂: '乐', 團: '团', 隊: '队', 廣: '广', 綺: '绮', 貞: '贞', 懸: '悬', 嶽: '岳',
  曉: '晓', 萬: '万', 瑩: '莹', 潔: '洁', 嵐: '岚', 濱: '滨', 倉: '仓', 聖: '圣',
  澤: '泽', 讓: '让', 師: '师', 風: '风', 東: '东', 時: '时', 彈: '弹', 權: '权',
  勳: '勋', 瓔: '璎', 鵬: '鹏', 瑪: '玛', 樹: '树', 鈞: '钧', 竇: '窦', 紅: '红',
  歡: '欢', 鈺: '钰', 靚: '靓', 穎: '颖', 彥: '彦', 瀧: '泷', 蒨: '倩', 傷: '伤',
  淚: '泪', 夢: '梦', 愛: '爱', 戀: '恋', 歲: '岁', 獨: '独', 聽: '听', 聲: '声',
  響: '响', 雙: '双', 勁: '劲', 館: '馆', 巡: '巡', 迴: '回', 單: '单', 親: '亲',
  緣: '缘', 離: '离', 淺: '浅', 駒: '驹', 演: '演', 唱: '唱', 會: '会', 實: '实',
  況: '况', 發: '发', 燒: '烧', 試: '试', 碟: '碟', 膠: '胶', 錄: '录', 專: '专',
  輯: '辑', 選: '选', 經: '经', 舊: '旧',
};

function foldTraditional(input: string): string {
  let out = '';
  for (const ch of input) {
    out += TRAD_TO_SIMP[ch] ?? ch;
  }
  return out;
}

export function computeFoldedArtistKey(artists: readonly string[]): string {
  const first = artists[0] ?? '未知艺人';
  return normalizeCanonicalText(foldTraditional(first)) || 'unknown';
}

export function computeFoldedWorkKey(title: string, artists: readonly string[]): string {
  const foldedTitle = normalizeCanonicalText(foldTraditional(stripVersionParentheticals(title)));
  const foldedLead = computeFoldedArtistKey(artists);
  const payload = JSON.stringify(['work.v1', foldedTitle, foldedLead]);
  return `wk:${createHash('sha256').update(payload).digest('hex').slice(0, 24)}`;
}

interface RawAcousticRow {
  row_index: number;
  source_entity_id: string;
  recording_id: string;
  work_key: string;
  folded_work_key: string;
  folded_artist_key: string;
  local_track_id: string;
  asset_id: string;
  is_cue_segment: number;
  cue_start_frame: number | null;
  cue_end_frame: number | null;
  cue_timebase_hz: number | null;
  title: string;
  artists_json: string;
  album: string | null;
  year: number | null;
  duration_ms: number | null;
  audio_format: string | null;
  edition_label: string | null;
  label_hint: string | null;
  relative_path: string;
  primary_genre: string;
  sub_genres_json: string;
  vocal_type: string;
  mood_tags_json: string;
  genre_confidence: number;
  genre_sources_json: string;
  sub_bass_30_60: number;
  bass_60_120: number;
  low_mid_120_250: number;
  sustained_bass_vs_kick: number;
  dynamic_range_db: number;
  loudness_lufs: number;
  spectral_centroid_hz: number;
  vocal_ratio: number;
  harmonic_ratio: number;
  onset_density: number;
  stereo_width: number;
}

function safeJsonArray(raw: string, fallback: string[] = []): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : fallback;
  } catch {
    return fallback;
  }
}

function hydrateRow(row: RawAcousticRow): AcousticTrackRecord {
  const artists = safeJsonArray(row.artists_json, ['未知艺人']);
  return {
    rowIndex: row.row_index,
    sourceEntityId: row.source_entity_id,
    recordingId: row.recording_id,
    workKey: row.work_key,
    foldedWorkKey: row.folded_work_key,
    foldedArtistKey: row.folded_artist_key,
    localTrackId: row.local_track_id,
    assetId: row.asset_id,
    isCueSegment: row.is_cue_segment === 1,
    ...(row.cue_start_frame !== null ? { cueStartFrame: row.cue_start_frame } : {}),
    ...(row.cue_end_frame !== null ? { cueEndFrame: row.cue_end_frame } : {}),
    ...(row.cue_timebase_hz !== null ? { cueTimebaseHz: row.cue_timebase_hz } : {}),
    title: row.title,
    artists: artists.length ? artists : ['未知艺人'],
    ...(row.album ? { album: row.album } : {}),
    ...(row.year !== null ? { year: row.year } : {}),
    ...(row.duration_ms !== null ? { durationMs: row.duration_ms } : {}),
    ...(row.audio_format ? { audioFormat: row.audio_format } : {}),
    ...(row.edition_label ? { editionLabel: row.edition_label } : {}),
    ...(row.label_hint ? { labelHint: row.label_hint } : {}),
    relativePath: row.relative_path,
    primaryGenre: row.primary_genre,
    subGenres: safeJsonArray(row.sub_genres_json),
    vocalType: row.vocal_type,
    moodTags: safeJsonArray(row.mood_tags_json),
    genreConfidence: row.genre_confidence,
    genreSources: safeJsonArray(row.genre_sources_json),
    dsp: {
      subBass30_60: row.sub_bass_30_60,
      bass60_120: row.bass_60_120,
      lowMid120_250: row.low_mid_120_250,
      sustainedBassVsKick: row.sustained_bass_vs_kick,
      dynamicRangeDb: row.dynamic_range_db,
      loudnessLufs: row.loudness_lufs,
      spectralCentroidHz: row.spectral_centroid_hz,
      vocalRatio: row.vocal_ratio,
      harmonicRatio: row.harmonic_ratio,
      onsetDensity: row.onset_density,
      stereoWidth: row.stereo_width,
    },
  };
}

/**
 * Compute 8-dim audiophile physical similarity [0..1] between a seed DSP profile and candidate DSP profile.
 */
function dspPhysicalSimilarity(a: AudiophileDspProfile, b: AudiophileDspProfile): number {
  const diffs = [
    Math.abs(a.subBass30_60 - b.subBass30_60) / 0.12,
    Math.abs(a.bass60_120 - b.bass60_120) / 0.18,
    Math.abs(a.lowMid120_250 - b.lowMid120_250) / 0.18,
    Math.abs(a.sustainedBassVsKick - b.sustainedBassVsKick) / 0.35,
    Math.abs(a.dynamicRangeDb - b.dynamicRangeDb) / 8.0,
    Math.abs(a.spectralCentroidHz - b.spectralCentroidHz) / 1800.0,
    Math.abs(a.vocalRatio - b.vocalRatio) / 0.30,
    Math.abs(a.onsetDensity - b.onsetDensity) / 0.12,
  ];
  let sumSq = 0;
  for (const d of diffs) {
    const clamped = Math.min(2.0, d);
    sumSq += clamped * clamped;
  }
  const rms = Math.sqrt(sumSq / diffs.length);
  return Math.exp(-0.9 * rms);
}

function describeAcousticMatch(seed: AcousticTrackRecord, cand: AcousticTrackRecord): { tags: string[]; detail: string } {
  const tags: string[] = [cand.primaryGenre];
  const reasons: string[] = [];

  if (cand.dsp.dynamicRangeDb >= 13.0 && cand.dsp.dynamicRangeDb < 35.0 && Math.abs(seed.dsp.dynamicRangeDb - cand.dsp.dynamicRangeDb) <= 4.0) {
    tags.push(`DR ${cand.dsp.dynamicRangeDb.toFixed(0)}dB`);
    reasons.push('高动态层次相近');
  }
  if (
    seed.dsp.sustainedBassVsKick >= 0.35
    && cand.dsp.sustainedBassVsKick >= 0.35
    && Math.abs(seed.dsp.bass60_120 - cand.dsp.bass60_120) <= 0.10
  ) {
    tags.push('持续旋律低音');
    reasons.push('低频厚度与贝斯质感呼应');
  } else if (Math.abs(seed.dsp.lowMid120_250 - cand.dsp.lowMid120_250) <= 0.06 && cand.dsp.lowMid120_250 >= 0.15) {
    tags.push('温暖中低频');
    reasons.push('温暖度与人声厚度接近');
  }
  if (cand.vocalType === 'instrumental' && seed.vocalType === 'instrumental') {
    tags.push('纯器乐');
    reasons.push('器乐音色相近');
  } else if (cand.vocalType === seed.vocalType && (cand.vocalType === 'female_vocal' || cand.vocalType === 'male_vocal')) {
    tags.push(cand.vocalType === 'female_vocal' ? '女声' : '男声');
  }
  if (cand.editionLabel) {
    tags.push(cand.editionLabel);
  }
  if (cand.isCueSegment) {
    tags.push('整轨 CUE');
  }
  if (cand.moodTags[0] && tags.length < 4) {
    tags.push(cand.moodTags[0]);
  }
  const cleanGenreLabel = isPrimaryGenreCode(cand.primaryGenre) ? getPrimaryGenreLabel(cand.primaryGenre) : '';
  const detail = reasons[0] ?? (cleanGenreLabel ? `${cleanGenreLabel}声学质感相近` : '音色与声场轮廓相近');
  return { tags: [...new Set(tags)].slice(0, 4), detail };
}

/** 同一声学索引内的候选共用时长核对语句，索引换代时一起释放。 */
export const STUDIO_DURATION_SQL = `
  SELECT duration_ms, title, album, relative_path
  FROM acoustic_tracks
  -- 同时有作品和 CUE 两个索引时，SQLite 可能优先选择 CUE 标记并扫描十余万行。
  -- 先按作品查找，再在作品内部筛掉 CUE，保留原先的相等判断和上限。
  WHERE folded_work_key = ? AND CASE WHEN is_cue_segment = 0 THEN 1 ELSE 0 END AND duration_ms >= 30000
  LIMIT 32
`;

interface LoadedMetaBundle {
  version: string;
  bundleDir: string;
  binPath: string;
  sqlitePath: string;
  currentPointerMtimeMs: number;
  dim: number;
  trackCount: number;
  cueTrackCount: number;
  /** Lazily opened read-only SQLite handle — NEVER opened just for indexVersion/getIndexStats! */
  db: DatabaseSync | null;
  /** Lazily built O(1) map for unindexed source_entity_id / local_track_id batch lookups. */
  sourceEntityRowMap: Map<string, number> | null;
  sourceEntityDirectLookups: number;
  /** Lazily built O(1) NFC relative_path maps so cross-machine UUID migrations reuse existing CLAP vectors. */
  relativePathRowMap: Map<string, number> | null;
  cueRelativeRowMap: Map<string, number> | null;
  /** Bounded profile & anchor caches to avoid repeated SQLite lookups across heart seeds. */
  profileCache: Map<string, AcousticTrackRecord | null>;
  anchorCache: Map<string, ResolvedSeedMetaAnchor | null>;
  studioDurationsCache: Map<string, readonly number[]>;
  studioDurationQuery?: ReturnType<DatabaseSync['prepare']>;
  cachedGenresNoCue: string[] | null;
  cachedGenresWithCue: string[] | null;
}

interface ResolvedSeedMetaAnchor {
  seedRef: AudioSeedRef;
  anchorTrack: AcousticTrackRecord;
  rowIndices: number[];
  confidenceWeight: number;
}

/**
 * Audit #R10: Dedicated worker script that loads `embeddings_fp16.bin` (up to 117+ MB) and runs
 * multi-cluster FP16 top-K cosine similarity scans completely OFF the Core main event loop!
 */
const VECTOR_SCAN_WORKER_SCRIPT = `
'use strict';
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const F16_TO_F32 = new Float32Array(65536);
(function initLut() {
  const buf = new ArrayBuffer(4);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  for (let h = 0; h < 65536; h += 1) {
    const sign = (h & 0x8000) << 16;
    const exp = (h >> 10) & 0x1f;
    const frac = h & 0x03ff;
    if (exp === 0) {
      if (frac === 0) {
        u32[0] = sign;
      } else {
        let e = -1;
        let f = frac;
        do { e += 1; f <<= 1; } while ((f & 0x0400) === 0);
        f &= 0x03ff;
        u32[0] = sign | ((127 - 15 - e) << 23) | (f << 13);
      }
    } else if (exp === 31) {
      u32[0] = sign | 0x7f800000 | (frac << 13);
    } else {
      u32[0] = sign | ((exp - 15 + 127) << 23) | (frac << 13);
    }
    F16_TO_F32[h] = f32[0];
  }
})();

let cached = null;

function ensureVectors(binPath, sqlitePath, dim, trackCount) {
  if (cached && cached.binPath === binPath && cached.dim === dim && cached.trackCount === trackCount) {
    return cached;
  }
  const rawBin = fs.readFileSync(binPath);
  const expectedBytes = trackCount * dim * 2;
  if (rawBin.byteLength !== expectedBytes) {
    throw new Error('embeddings_fp16.bin size mismatch');
  }
  const aligned = new ArrayBuffer(rawBin.byteLength);
  new Uint8Array(aligned).set(rawBin);
  const embeddingsU16 = new Uint16Array(aligned);

  const isCueFlags = new Uint8Array(trackCount);
  const recordingIds = new Array(trackCount).fill('');
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT row_index, recording_id, is_cue_segment FROM acoustic_tracks ORDER BY row_index ASC').all();
    for (let i = 0; i < rows.length; i += 1) {
      const m = rows[i];
      if (m.row_index >= 0 && m.row_index < trackCount) {
        isCueFlags[m.row_index] = m.is_cue_segment === 1 ? 1 : 0;
        recordingIds[m.row_index] = m.recording_id;
      }
    }
  } finally {
    db.close();
  }
  cached = { binPath, dim, trackCount, embeddingsU16, isCueFlags, recordingIds };
  return cached;
}

function decodeRowsMean(u16, dim, rowIndices) {
  const out = new Float32Array(dim);
  for (let k = 0; k < rowIndices.length; k += 1) {
    const offset = rowIndices[k] * dim;
    for (let j = 0; j < dim; j += 1) {
      out[j] += F16_TO_F32[u16[offset + j]];
    }
  }
  let normSq = 0;
  for (let j = 0; j < dim; j += 1) normSq += out[j] * out[j];
  const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 1;
  for (let j = 0; j < dim; j += 1) out[j] *= invNorm;
  return out;
}

function dotF32(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

function buildClusters(anchors, maxClusters) {
  if (anchors.length <= maxClusters) return anchors.map((a) => [a]);
  const k = Math.min(maxClusters, Math.max(2, Math.round(Math.sqrt(anchors.length))));
  const medoids = [0];
  while (medoids.length < k) {
    let bestIdx = -1;
    let lowestMaxSim = Infinity;
    for (let i = 0; i < anchors.length; i += 1) {
      if (medoids.includes(i)) continue;
      let maxSim = -Infinity;
      for (let m = 0; m < medoids.length; m += 1) {
        const sim = dotF32(anchors[i].vector, anchors[medoids[m]].vector);
        if (sim > maxSim) maxSim = sim;
      }
      if (maxSim < lowestMaxSim) {
        lowestMaxSim = maxSim;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    medoids.push(bestIdx);
  }
  const clusters = medoids.map(() => []);
  for (let i = 0; i < anchors.length; i += 1) {
    let bestC = 0;
    let bestSim = -Infinity;
    for (let c = 0; c < medoids.length; c += 1) {
      const sim = dotF32(anchors[i].vector, anchors[medoids[c]].vector);
      if (sim > bestSim) {
        bestSim = sim;
        bestC = c;
      }
    }
    clusters[bestC].push(anchors[i]);
  }
  return clusters.filter((c) => c.length > 0);
}

parentPort.on('message', (msg) => {
  try {
    if (msg.mode === 'clear_cache') {
      cached = null;
      parentPort.postMessage({ id: msg.id, ok: true });
      return;
    }
    const data = ensureVectors(msg.binPath, msg.sqlitePath, msg.dim, msg.trackCount);
    const dim = data.dim;
    const n = data.trackCount;
    const u16 = data.embeddingsU16;
    const isCueFlags = data.isCueFlags;
    const recIds = data.recordingIds;
    const allowCue = msg.allowCue === true;

    if (msg.mode === 'fetch_embeddings') {
      const pairs = [];
      const rowSpecs = msg.rowSpecs || [];
      for (let i = 0; i < rowSpecs.length; i += 1) {
        const spec = rowSpecs[i];
        const r = spec.rowIndex;
        if (r < 0 || r >= n) continue;
        const vec = new Float32Array(dim);
        const base = r * dim;
        for (let j = 0; j < dim; j += 1) vec[j] = F16_TO_F32[u16[base + j]];
        pairs.push({ recordingId: spec.recordingId, vector: vec });
      }
      parentPort.postMessage({ id: msg.id, ok: true, embeddingResults: pairs });
      return;
    }

    if (msg.mode === 'text_scan') {
      const rawVec = msg.queryVec;
      const qVec = new Float32Array(dim);
      let normSq = 0;
      const copyLen = Math.min(dim, rawVec.length);
      for (let j = 0; j < copyLen; j += 1) {
        qVec[j] = rawVec[j];
        normSq += qVec[j] * qVec[j];
      }
      const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 1;
      for (let j = 0; j < dim; j += 1) qVec[j] *= invNorm;

      const cap = Math.min(n, Math.max(20, msg.limit || 500));
      const topRows = [];
      let minScore = -2;
      for (let r = 0; r < n; r += 1) {
        if (!allowCue && isCueFlags[r] === 1) continue;
        const rid = recIds[r];
        if (!rid) continue;
        const base = r * dim;
        let dot = 0;
        for (let j = 0; j < dim; j += 1) {
          dot += qVec[j] * F16_TO_F32[u16[base + j]];
        }
        if (topRows.length < cap) {
          topRows.push({ recordingId: rid, cos: dot });
          if (topRows.length === cap) {
            topRows.sort((a, b) => b.cos - a.cos);
            minScore = topRows[topRows.length - 1].cos;
          }
        } else if (dot > minScore) {
          topRows[topRows.length - 1] = { recordingId: rid, cos: dot };
          topRows.sort((a, b) => b.cos - a.cos);
          minScore = topRows[topRows.length - 1].cos;
        }
      }
      topRows.sort((a, b) => b.cos - a.cos);
      parentPort.postMessage({ id: msg.id, ok: true, textResults: topRows });
      return;
    }

    const excludeSet = new Set(msg.excludeIds || []);

    const anchors = msg.anchorSpecs.map((spec) => ({
      anchorIdx: spec.anchorIdx,
      weight: spec.weight,
      vector: decodeRowsMean(u16, dim, spec.rowIndices),
    }));
    const clusters = buildClusters(anchors, 5);
    const perClusterLimit = Math.max(12, Math.ceil((msg.limit * 1.4) / clusters.length));
    const scanCap = Math.min(n, perClusterLimit * 3);

    const clusterResults = [];
    for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
      const cluster = clusters[cIdx];
      const qVec = new Float32Array(dim);
      let wSum = 0;
      for (let i = 0; i < cluster.length; i += 1) {
        const a = cluster[i];
        for (let j = 0; j < dim; j += 1) qVec[j] += a.vector[j] * a.weight;
        wSum += a.weight;
      }
      let normSq = 0;
      for (let j = 0; j < dim; j += 1) {
        qVec[j] /= Math.max(wSum, 1e-6);
        normSq += qVec[j] * qVec[j];
      }
      const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 1;
      for (let j = 0; j < dim; j += 1) qVec[j] *= invNorm;

      const topRows = [];
      let minScore = -2;
      for (let r = 0; r < n; r += 1) {
        if (!allowCue && isCueFlags[r] === 1) continue;
        const rid = recIds[r];
        if (!rid || excludeSet.has(rid)) continue;
        const base = r * dim;
        let dot = 0;
        for (let j = 0; j < dim; j += 1) {
          dot += qVec[j] * F16_TO_F32[u16[base + j]];
        }
        if (topRows.length < scanCap) {
          topRows.push({ rowIndex: r, cos: dot });
          if (topRows.length === scanCap) {
            topRows.sort((a, b) => b.cos - a.cos);
            minScore = topRows[topRows.length - 1].cos;
          }
        } else if (dot > minScore) {
          topRows[topRows.length - 1] = { rowIndex: r, cos: dot };
          topRows.sort((a, b) => b.cos - a.cos);
          minScore = topRows[topRows.length - 1].cos;
        }
      }
      topRows.sort((a, b) => b.cos - a.cos);
      clusterResults.push({
        clusterIndex: cIdx,
        anchorIndices: cluster.map((a) => a.anchorIdx),
        perClusterLimit,
        topRows,
      });
    }
    parentPort.postMessage({ id: msg.id, ok: true, clusterResults });
  } catch (err) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String(err && err.message ? err.message : err) });
  }
});
`;

/**
 * Read-only, hot-reloadable FP16 CLAP + Audiophile DSP + 4-Signal Genre index port.
 * Audit #R10:
 * - Metadata (`indexVersion`, `getIndexStats`, SQLite profile/genre/sibling lookups) NEVER loads `embeddings_fp16.bin`.
 * - Full-matrix FP16 nearest-neighbor scans (`queryNeighbors`) run lazily inside a dedicated `worker_threads` Worker,
 *   keeping the Core event loop completely non-blocking during playback control!
 */
export class FileAudioIndexPort implements AudioIndexPort {
  private readonly indexRootDir: string;
  private bundle: LoadedMetaBundle | null = null;
  private cachedUnindexed: { path: string; version: string; collectionStamp: string; count: number; checkedAt: number } | null = null;
  private lastPointerCheckMs = 0;
  private vectorWorker: Worker | null = null;
  private nextWorkerReqId = 1;
  private readonly pendingWorkerReqs = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
    }
  >();

  constructor(indexRootDir: string) {
    this.indexRootDir = indexRootDir;
  }

  /** Diagnostic helper for tests: true ONLY after a vector scan has spawned the off-thread worker. */
  isVectorWorkerLoaded(): boolean {
    return this.vectorWorker !== null;
  }

  private ensureMetaLoaded(): LoadedMetaBundle | null {
    const now = Date.now();
    if (this.bundle && now - this.lastPointerCheckMs < 5_000) {
      return this.bundle;
    }
    this.lastPointerCheckMs = now;
    const pointerPath = path.join(this.indexRootDir, 'current.json');
    if (!existsSync(pointerPath)) {
      return this.bundle;
    }
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(pointerPath).mtimeMs;
    } catch {
      return this.bundle;
    }
    if (this.bundle && this.bundle.currentPointerMtimeMs === mtimeMs) {
      return this.bundle;
    }

    try {
      const ptr = JSON.parse(readFileSync(pointerPath, 'utf8')) as { version?: string; dir?: string };
      const relDir = typeof ptr.dir === 'string' && ptr.dir.trim() ? ptr.dir.trim() : ptr.version?.trim();
      if (!relDir || relDir.includes('..') || relDir.includes('/') || relDir.includes('\\')) {
        return this.bundle;
      }
      const bundleDir = path.join(this.indexRootDir, relDir);
      const manifestPath = path.join(bundleDir, 'manifest.json');
      const binPath = path.join(bundleDir, 'embeddings_fp16.bin');
      const sqlitePath = path.join(bundleDir, 'audio_features.v1.sqlite');
      if (!existsSync(manifestPath) || !existsSync(binPath) || !existsSync(sqlitePath)) {
        return this.bundle;
      }

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        schemaVersion?: number;
        indexVersion?: string;
        embeddingDim?: number;
        trackCount?: number;
        cueTrackCount?: number;
      };
      const dim = Number(manifest.embeddingDim ?? 512);
      const trackCount = Number(manifest.trackCount ?? 0);
      if (!Number.isSafeInteger(dim) || dim < 16 || dim > 4096 || !Number.isSafeInteger(trackCount) || trackCount <= 0) {
        return this.bundle;
      }
      // Lightweight stat-only size check (0 bytes read from embeddings_fp16.bin!)
      const binSize = statSync(binPath).size;
      if (binSize !== trackCount * dim * 2) {
        return this.bundle;
      }

      const cueTrackCount = typeof manifest.cueTrackCount === 'number' && Number.isFinite(manifest.cueTrackCount)
        ? Math.max(0, Math.round(manifest.cueTrackCount))
        : 0;

      const prev = this.bundle;
      this.bundle = {
        version: typeof manifest.indexVersion === 'string' && manifest.indexVersion.trim() ? manifest.indexVersion.trim() : relDir,
        bundleDir,
        binPath,
        sqlitePath,
        currentPointerMtimeMs: mtimeMs,
        dim,
        trackCount,
        cueTrackCount,
        db: null,
        sourceEntityRowMap: null,
        sourceEntityDirectLookups: 0,
        relativePathRowMap: null,
        cueRelativeRowMap: null,
        profileCache: new Map(),
        anchorCache: new Map(),
        studioDurationsCache: new Map(),
        cachedGenresNoCue: null,
        cachedGenresWithCue: null,
      };
      this.cachedUnindexed = null;
      if (prev?.db) {
        try {
          prev.db.close();
        } catch {
          // ignore close error on rotated previous bundle
        }
      }
      return this.bundle;
    } catch {
      return this.bundle;
    }
  }

  private ensureDb(bundle: LoadedMetaBundle): DatabaseSync {
    if (!bundle.db) {
      bundle.db = new DatabaseSync(bundle.sqlitePath, { readOnly: true });
      if (bundle.cueTrackCount === 0) {
        try {
          const row = bundle.db.prepare('SELECT COUNT(*) AS cnt FROM acoustic_tracks WHERE is_cue_segment = 1').get() as { cnt: number } | undefined;
          bundle.cueTrackCount = Number(row?.cnt ?? 0);
        } catch {
          // ignore
        }
      }
    }
    return bundle.db;
  }

  get indexVersion(): string | undefined {
    return this.ensureMetaLoaded()?.version;
  }

  getIndexStats(): AudioIndexStats | null {
    const b = this.ensureMetaLoaded();
    if (!b) return null;
    // If manifest omitted cueTrackCount (older test bundles), read count once from SQLite without touching vectors
    if (b.cueTrackCount === 0 && !b.db) {
      this.ensureDb(b);
    }
    return {
      indexVersion: b.version,
      trackCount: b.trackCount,
      cueTrackCount: b.cueTrackCount,
    };
  }

  countUnindexedTracks(collectionDbPath: string): number {
    const b = this.ensureMetaLoaded();
    const version = b?.version ?? 'none';
    const now = Date.now();
    let collectionStamp = '';
    try {
      const st = statSync(collectionDbPath);
      let walStamp = '';
      try {
        const wst = statSync(`${collectionDbPath}-wal`);
        walStamp = `${wst.size}:${Math.trunc(wst.mtimeMs)}`;
      } catch {
        walStamp = 'no-wal';
      }
      collectionStamp = `${st.size}:${Math.trunc(st.mtimeMs)}:${walStamp}`;
    } catch {
      return 0;
    }
    if (
      this.cachedUnindexed &&
      this.cachedUnindexed.path === collectionDbPath &&
      this.cachedUnindexed.version === version &&
      (this.cachedUnindexed.collectionStamp === collectionStamp || now - this.cachedUnindexed.checkedAt < 120_000)
    ) {
      return this.cachedUnindexed.count;
    }
    try {
      const nfc = (s: string): string => (/[^\x00-\x7f]/u.test(s) ? s.normalize('NFC') : s);
      const existingSrc = new Set<string>();
      const existingTid = new Set<string>();
      const existingAid = new Set<string>();
      const existingNonCueRel = new Set<string>();
      const existingCueKeys = new Set<string>();
      const makeCueKey = (rel: string, sf: number, ef: number | null | undefined, tb: number) =>
        `${nfc(rel)}\0${sf}\0${ef ?? ''}\0${Math.round(tb)}`;
      if (b) {
        const acDb = this.ensureDb(b);
        const rows = acDb
          .prepare('SELECT source_entity_id, local_track_id, asset_id, is_cue_segment, relative_path, cue_start_frame, cue_end_frame, cue_timebase_hz FROM acoustic_tracks')
          .all() as Array<{
            source_entity_id?: string;
            local_track_id?: string;
            asset_id?: string;
            is_cue_segment?: number;
            relative_path?: string;
            cue_start_frame?: number | null;
            cue_end_frame?: number | null;
            cue_timebase_hz?: number | null;
          }>;
        for (const r of rows) {
          if (r.source_entity_id) existingSrc.add(r.source_entity_id);
          if (r.local_track_id) existingTid.add(r.local_track_id);
          if (r.asset_id && r.is_cue_segment === 0) existingAid.add(r.asset_id);
          if (r.relative_path) {
            if (r.is_cue_segment === 0) {
              existingNonCueRel.add(nfc(r.relative_path));
            } else if (
              r.is_cue_segment === 1
              && typeof r.cue_start_frame === 'number'
              && typeof r.cue_timebase_hz === 'number'
              && r.cue_timebase_hz > 0
            ) {
              existingCueKeys.add(makeCueKey(r.relative_path, r.cue_start_frame, r.cue_end_frame, r.cue_timebase_hz));
            }
          }
        }
      }
      const colDb = new DatabaseSync(collectionDbPath, { readOnly: true });
      let pending = 0;
      try {
        const rows = colDb
          .prepare(`
            SELECT t.id AS tid, t.asset_id AS aid, a.relative AS rel, json_extract(t.data, '$.segment') AS seg
            FROM local_catalog_tracks t
            JOIN local_catalog_assets a ON a.id = t.asset_id
          `)
          .all() as Array<{ tid: string; aid: string; rel: string; seg: unknown }>;
        for (const r of rows) {
          if (existingSrc.has(r.tid) || existingSrc.has(`local:${r.tid}`) || existingTid.has(r.tid)) continue;
          if (r.seg == null) {
            if (existingAid.has(r.aid)) continue;
            if (r.rel && existingNonCueRel.has(nfc(r.rel))) continue;
          } else if (r.rel && existingCueKeys.size > 0 && typeof r.seg === 'string') {
            try {
              const segObj = JSON.parse(r.seg) as { startFrame?: number; endFrameExclusive?: number; endFrame?: number; timebaseHz?: number };
              const sf = Number(segObj.startFrame);
              const efRaw = segObj.endFrameExclusive ?? segObj.endFrame;
              const ef = efRaw != null ? Number(efRaw) : null;
              const tb = Number(segObj.timebaseHz);
              if (Number.isFinite(sf) && Number.isFinite(tb) && tb > 0 && existingCueKeys.has(makeCueKey(r.rel, sf, Number.isFinite(ef as number) ? ef : null, tb))) {
                continue;
              }
            } catch {
              // ignore malformed segment JSON
            }
          }
          const dot = r.rel.lastIndexOf('.');
          const ext = dot >= 0 ? r.rel.slice(dot + 1).toLowerCase() : '';
          if (ext === 'iso' || ext === 'cue' || ext === 'rar' || ext === 'zip') continue;
          pending += 1;
        }
      } finally {
        colDb.close();
      }
      this.cachedUnindexed = { path: collectionDbPath, version, collectionStamp, count: pending, checkedAt: now };
      return pending;
    } catch {
      return 0;
    }
  }

  private ensureVectorWorker(): Worker {
    if (this.vectorWorker) return this.vectorWorker;
    const worker = new Worker(VECTOR_SCAN_WORKER_SCRIPT, { eval: true });
    worker.unref();
    worker.on('message', (msg: {
      id: number;
      ok: boolean;
      clusterResults?: Array<{
        clusterIndex: number;
        anchorIndices: number[];
        perClusterLimit: number;
        topRows: Array<{ rowIndex: number; cos: number }>;
      }>;
      textResults?: Array<{ recordingId: string; cos: number }>;
      embeddingResults?: Array<{ recordingId: string; vector: Float32Array }>;
      error?: string;
    }) => {
      const pending = this.pendingWorkerReqs.get(msg.id);
      if (!pending) return;
      this.pendingWorkerReqs.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.clusterResults ?? msg.textResults ?? msg.embeddingResults ?? true);
      } else {
        pending.reject(new Error(msg.error || 'Vector worker scan failed'));
      }
    });
    worker.on('error', (err) => {
      for (const [, pending] of this.pendingWorkerReqs) {
        pending.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.pendingWorkerReqs.clear();
      this.vectorWorker = null;
    });
    worker.on('exit', () => {
      for (const [, pending] of this.pendingWorkerReqs) {
        pending.reject(new Error('Vector worker exited'));
      }
      this.pendingWorkerReqs.clear();
      if (this.vectorWorker === worker) {
        this.vectorWorker = null;
      }
    });
    this.vectorWorker = worker;
    return worker;
  }

  reload(): void {
    this.lastPointerCheckMs = 0;
    const prevDir = this.bundle?.bundleDir;
    const loaded = this.ensureMetaLoaded();
    if (this.vectorWorker && (!loaded || loaded.bundleDir !== prevDir)) {
      const id = this.nextWorkerReqId++;
      this.vectorWorker.postMessage({ id, mode: 'clear_cache' });
    }
  }

  async queryByTextEmbedding(
    textEmbedding: readonly number[] | Float32Array,
    options?: { limit?: number; allowCueSegments?: boolean },
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const bundle = this.ensureMetaLoaded();
    if (!bundle || textEmbedding.length === 0) return out;

    const worker = this.ensureVectorWorker();
    const reqId = this.nextWorkerReqId++;
    const rows = await new Promise<Array<{ recordingId: string; cos: number }>>((resolve, reject) => {
      this.pendingWorkerReqs.set(reqId, {
        resolve: value => resolve(value as Array<{ recordingId: string; cos: number }>),
        reject,
      });
      worker.postMessage({
        id: reqId,
        mode: 'text_scan',
        binPath: bundle.binPath,
        sqlitePath: bundle.sqlitePath,
        dim: bundle.dim,
        trackCount: bundle.trackCount,
        queryVec: Array.from(textEmbedding),
        allowCue: options?.allowCueSegments === true,
        limit: options?.limit ?? 500,
      });
    });

    for (const row of rows) {
      const prev = out.get(row.recordingId);
      if (prev === undefined || row.cos > prev) {
        out.set(row.recordingId, row.cos);
      }
    }
    return out;
  }

  close(): void {
    if (this.vectorWorker) {
      const w = this.vectorWorker;
      this.vectorWorker = null;
      for (const [, pending] of this.pendingWorkerReqs) {
        pending.reject(new Error('AudioIndex closed'));
      }
      this.pendingWorkerReqs.clear();
      void w.terminate().catch(() => undefined);
    }
    if (this.bundle?.db) {
      try {
        this.bundle.db.close();
      } catch {
        // ignore
      }
    }
    this.bundle = null;
  }

  private getRowByIndex(bundle: LoadedMetaBundle, rowIndex: number): AcousticTrackRecord | null {
    const db = this.ensureDb(bundle);
    const row = db.prepare('SELECT * FROM acoustic_tracks WHERE row_index = ?').get(rowIndex) as RawAcousticRow | undefined;
    return row ? hydrateRow(row) : null;
  }

  /**
   * 3-Tier Identity Bridge (metadata-only, ZERO vector reads on main thread!):
   * exact recordingId -> Traditional/Simplified folded workKey -> artist anchor (up to 4 rows).
   */
  private resolveSeedAnchorMeta(bundle: LoadedMetaBundle, ref: AudioSeedRef): ResolvedSeedMetaAnchor | null {
    const cacheKey = `${ref.recordingId}\0${ref.title}\0${ref.artists[0] ?? ''}`;
    if (bundle.anchorCache.has(cacheKey)) {
      const cached = bundle.anchorCache.get(cacheKey);
      return cached ? { ...cached, seedRef: ref } : null;
    }
    const db = this.ensureDb(bundle);
    // Tier 1: exact recording_id
    let row = db
      .prepare('SELECT * FROM acoustic_tracks WHERE recording_id = ? ORDER BY is_cue_segment ASC LIMIT 1')
      .get(ref.recordingId) as RawAcousticRow | undefined;
    let weight = 1.0;

    // Tier 2: Traditional/Simplified folded work_key
    if (!row && ref.title) {
      const fwk = computeFoldedWorkKey(ref.title, ref.artists);
      row = db
        .prepare('SELECT * FROM acoustic_tracks WHERE folded_work_key = ? ORDER BY is_cue_segment ASC LIMIT 1')
        .get(fwk) as RawAcousticRow | undefined;
      weight = 0.96;
    }

    // Tier 3: Artist-level acoustic anchor (mean of up to 4 tracks computed off-thread in worker!)
    if (!row && ref.artists.length > 0) {
      const fak = computeFoldedArtistKey(ref.artists);
      if (fak !== 'unknown') {
        const artistRows = db
          .prepare('SELECT * FROM acoustic_tracks WHERE folded_artist_key = ? ORDER BY genre_confidence DESC, is_cue_segment ASC LIMIT 4')
          .all(fak) as unknown as RawAcousticRow[];
        if (artistRows.length > 0) {
          const res: ResolvedSeedMetaAnchor = {
            seedRef: ref,
            anchorTrack: hydrateRow(artistRows[0]!),
            rowIndices: artistRows.map(ar => ar.row_index),
            confidenceWeight: 0.35,
          };
          if (bundle.anchorCache.size >= 4096) bundle.anchorCache.clear();
          bundle.anchorCache.set(cacheKey, res);
          return res;
        }
      }
    }

    const result: ResolvedSeedMetaAnchor | null = row
      ? {
          seedRef: ref,
          anchorTrack: hydrateRow(row),
          rowIndices: [row.row_index],
          confidenceWeight: weight,
        }
      : null;
    if (bundle.anchorCache.size >= 4096) bundle.anchorCache.clear();
    bundle.anchorCache.set(cacheKey, result);
    return result;
  }

  lookupTrackProfile(ref: AudioSeedRef): AcousticTrackRecord | null {
    const bundle = this.ensureMetaLoaded();
    if (!bundle) return null;
    const cacheKey = `${ref.recordingId}\0${ref.title}\0${ref.artists[0] ?? ''}`;
    if (bundle.profileCache.has(cacheKey)) {
      return bundle.profileCache.get(cacheKey) ?? null;
    }
    const db = this.ensureDb(bundle);
    let found: AcousticTrackRecord | null = null;
    if (ref.recordingId) {
      const exact = db
        .prepare('SELECT * FROM acoustic_tracks WHERE recording_id = ? ORDER BY is_cue_segment ASC LIMIT 1')
        .get(ref.recordingId) as RawAcousticRow | undefined;
      if (exact) found = hydrateRow(exact);
    }
    if (!found && ref.title) {
      const fwk = computeFoldedWorkKey(ref.title, ref.artists);
      const byWork = db
        .prepare('SELECT * FROM acoustic_tracks WHERE folded_work_key = ? ORDER BY is_cue_segment ASC LIMIT 1')
        .get(fwk) as RawAcousticRow | undefined;
      if (byWork) found = hydrateRow(byWork);
    }
    if (bundle.profileCache.size >= 4096) bundle.profileCache.clear();
    bundle.profileCache.set(cacheKey, found);
    return found;
  }

  private ensureSourceEntityRowMap(bundle: LoadedMetaBundle): Map<string, number> {
    if (bundle.sourceEntityRowMap) return bundle.sourceEntityRowMap;
    const db = this.ensureDb(bundle);
    const map = new Map<string, number>();
    for (const row of db.prepare('SELECT source_entity_id, local_track_id, row_index FROM acoustic_tracks').iterate()) {
      const rIdx = Number(row.row_index);
      if (typeof row.source_entity_id === 'string' && row.source_entity_id && !map.has(row.source_entity_id)) {
        map.set(row.source_entity_id, rIdx);
      }
      if (typeof row.local_track_id === 'string' && row.local_track_id && !map.has(row.local_track_id)) {
        map.set(row.local_track_id, rIdx);
      }
    }
    bundle.sourceEntityRowMap = map;
    return map;
  }

  lookupBySourceEntityId(sourceEntityId: string): AcousticTrackRecord | null {
    const bundle = this.ensureMetaLoaded();
    if (!bundle || !sourceEntityId) return null;
    const cacheKey = `src:${sourceEntityId}`;
    if (bundle.profileCache.has(cacheKey)) {
      return bundle.profileCache.get(cacheKey) ?? null;
    }
    let found: AcousticTrackRecord | null = null;
    // 单次/零星冷读走轻量点查（<2ms）；批量种子查询（>=3 次）构建一次 O(1) 内存映射，避免 120×25ms 重复全表扫描。
    if (!bundle.sourceEntityRowMap && bundle.sourceEntityDirectLookups < 2) {
      bundle.sourceEntityDirectLookups += 1;
      const db = this.ensureDb(bundle);
      const row = db
        .prepare('SELECT * FROM acoustic_tracks WHERE source_entity_id = ? OR local_track_id = ? ORDER BY is_cue_segment ASC LIMIT 1')
        .get(sourceEntityId, sourceEntityId) as RawAcousticRow | undefined;
      found = row ? hydrateRow(row) : null;
    } else {
      const map = this.ensureSourceEntityRowMap(bundle);
      const rowIndex = map.get(sourceEntityId);
      found = rowIndex === undefined ? null : this.getRowByIndex(bundle, rowIndex);
    }
    if (bundle.profileCache.size >= 4096) bundle.profileCache.clear();
    bundle.profileCache.set(cacheKey, found);
    return found;
  }

  private ensureRelativePathRowMaps(bundle: LoadedMetaBundle): { nonCue: Map<string, number>; cue: Map<string, number> } {
    if (bundle.relativePathRowMap && bundle.cueRelativeRowMap) {
      return { nonCue: bundle.relativePathRowMap, cue: bundle.cueRelativeRowMap };
    }
    const db = this.ensureDb(bundle);
    const nonCue = new Map<string, number>();
    const cue = new Map<string, number>();
    for (const row of db.prepare('SELECT relative_path, is_cue_segment, cue_start_frame, cue_end_frame, cue_timebase_hz, row_index FROM acoustic_tracks').iterate()) {
      const rel = typeof row.relative_path === 'string' ? row.relative_path : '';
      if (!rel) continue;
      const nfc = rel.normalize('NFC');
      const rIdx = Number(row.row_index);
      if (Number(row.is_cue_segment) === 0) {
        if (!nonCue.has(nfc)) nonCue.set(nfc, rIdx);
      } else if (typeof row.cue_start_frame === 'number' && typeof row.cue_timebase_hz === 'number' && row.cue_timebase_hz > 0) {
        const key = `${nfc}\0${row.cue_start_frame}\0${row.cue_end_frame ?? ''}\0${Math.round(row.cue_timebase_hz)}`;
        if (!cue.has(key)) cue.set(key, rIdx);
      }
    }
    bundle.relativePathRowMap = nonCue;
    bundle.cueRelativeRowMap = cue;
    return { nonCue, cue };
  }

  lookupByRelativePath(
    relativePath: string,
    cue?: { startFrame?: number | null; endFrame?: number | null; timebaseHz?: number | null },
  ): AcousticTrackRecord | null {
    const bundle = this.ensureMetaLoaded();
    if (!bundle || !relativePath) return null;
    const nfc = relativePath.normalize('NFC');
    const isCue = cue && typeof cue.startFrame === 'number' && typeof cue.timebaseHz === 'number' && cue.timebaseHz > 0;
    const lookupKey = isCue
      ? `${nfc}\0${cue.startFrame}\0${cue.endFrame ?? ''}\0${Math.round(cue.timebaseHz!)}`
      : nfc;
    const cacheKey = isCue ? `relcue:${lookupKey}` : `rel:${lookupKey}`;
    if (bundle.profileCache.has(cacheKey)) {
      return bundle.profileCache.get(cacheKey) ?? null;
    }
    const maps = this.ensureRelativePathRowMaps(bundle);
    const rowIndex = isCue ? maps.cue.get(lookupKey) : maps.nonCue.get(lookupKey);
    const found = rowIndex === undefined ? null : this.getRowByIndex(bundle, rowIndex);
    if (bundle.profileCache.size >= 4096) bundle.profileCache.clear();
    bundle.profileCache.set(cacheKey, found);
    return found;
  }

  /**
   * Audit #R08: Resolve Traditional/Simplified same-recording local anchor `recordingId`s for hearted seeds
   * so already-hearted tracks NEVER leak back into Daily 35 discovery channels, while strictly keeping
   * distinct versions (Live, Instrumental, Cantonese vs Mandarin, Remix, >15s duration difference) separate.
   */
  resolveSameRecordingIdsForSeeds(seeds: readonly AudioSeedRef[]): ReadonlySet<string> {
    const excluded = new Set<string>();
    const b = this.ensureMetaLoaded();
    if (!b || !seeds.length) return excluded;
    const db = this.ensureDb(b);
    const stmt = db.prepare('SELECT * FROM acoustic_tracks WHERE folded_work_key = ?');
    for (const seed of seeds) {
      if (!seed.title) continue;
      const fwk = computeFoldedWorkKey(seed.title, seed.artists);
      const rows = stmt.all(fwk) as unknown as RawAcousticRow[];
      if (rows.length === 0) continue;
      const seedIdent = computeRecordingIdentity({
        title: seed.title,
        artists: seed.artists,
        ...(seed.album ? { album: seed.album } : {}),
        ...(seed.durationMs ? { durationMs: seed.durationMs } : {}),
      });
      const seedMarkers = (seed.versionMarkers ?? seedIdent.versionMarkers).join(',');
      const seedLang = (seed.language && seed.language !== 'unknown')
        ? seed.language
        : (seedIdent.language !== 'unknown' ? seedIdent.language : '');
      for (const row of rows) {
        const rec = hydrateRow(row);
        const recIdent = computeRecordingIdentity({
          title: rec.title,
          artists: rec.artists,
          ...(rec.album ? { album: rec.album } : {}),
          ...(rec.durationMs ? { durationMs: rec.durationMs } : {}),
        });
        const recMarkers = recIdent.versionMarkers.join(',');
        if (recMarkers !== seedMarkers) continue;
        const recLang = recIdent.language !== 'unknown' ? recIdent.language : '';
        if (seedLang && recLang && seedLang !== recLang) continue;
        if (
          seed.durationMs && seed.durationMs > 0 &&
          rec.durationMs && rec.durationMs > 0 &&
          Math.abs(seed.durationMs - rec.durationMs) > 15_000
        ) {
          continue;
        }
        excluded.add(rec.recordingId);
      }
    }
    return excluded;
  }

  computeSeedGenreWeights(seeds: readonly AudioSeedRef[]): Map<string, number> {
    const bundle = this.ensureMetaLoaded();
    const weights = new Map<string, number>();
    if (!bundle || seeds.length === 0) return weights;
    for (const seed of seeds) {
      const resolved = this.resolveSeedAnchorMeta(bundle, seed);
      if (!resolved) continue;
      const g = resolved.anchorTrack.primaryGenre;
      weights.set(g, (weights.get(g) ?? 0) + resolved.confidenceWeight * resolved.anchorTrack.genreConfidence);
      for (const sub of resolved.anchorTrack.subGenres) {
        weights.set(sub, (weights.get(sub) ?? 0) + 0.35 * resolved.confidenceWeight);
      }
    }
    return weights;
  }

  async queryNeighbors(
    seedRecordingIds: readonly string[],
    limit: number,
    options?: {
      seeds?: readonly AudioSeedRef[];
      allowCueSegments?: boolean;
      excludeRecordingIds?: ReadonlySet<string>;
      minSimilarity?: number;
    },
  ): Promise<readonly AudioNeighborHit[]> {
    const bundle = this.ensureMetaLoaded();
    if (!bundle || limit <= 0) return [];

    const allowCue = options?.allowCueSegments === true;
    const excludeIds = new Set<string>(options?.excludeRecordingIds ?? []);
    for (const sid of seedRecordingIds) excludeIds.add(sid);

    const seedRefs: AudioSeedRef[] = options?.seeds?.length
      ? [...options.seeds]
      : seedRecordingIds.map(id => ({ recordingId: id, title: '', artists: [] }));

    const anchors: ResolvedSeedMetaAnchor[] = [];
    const seenAnchorRows = new Set<number>();
    for (const ref of seedRefs) {
      const resolved = this.resolveSeedAnchorMeta(bundle, ref);
      if (!resolved) continue;
      if (seenAnchorRows.has(resolved.anchorTrack.rowIndex) && anchors.length >= 12) continue;
      seenAnchorRows.add(resolved.anchorTrack.rowIndex);
      anchors.push(resolved);
      if (anchors.length >= 24) break;
    }
    if (anchors.length === 0) return [];

    // Offload full FP16 vector loading, clustering, and dot-product scan to dedicated Worker thread (#R10)!
    const worker = this.ensureVectorWorker();
    const reqId = this.nextWorkerReqId++;
    const clusterResults = await new Promise<
      Array<{
        clusterIndex: number;
        anchorIndices: number[];
        perClusterLimit: number;
        topRows: Array<{ rowIndex: number; cos: number }>;
      }>
    >((resolve, reject) => {
      this.pendingWorkerReqs.set(reqId, {
        resolve: value => resolve(value as Array<{
          clusterIndex: number;
          anchorIndices: number[];
          perClusterLimit: number;
          topRows: Array<{ rowIndex: number; cos: number }>;
        }>),
        reject,
      });
      worker.postMessage({
        id: reqId,
        binPath: bundle.binPath,
        sqlitePath: bundle.sqlitePath,
        dim: bundle.dim,
        trackCount: bundle.trackCount,
        anchorSpecs: anchors.map((a, idx) => ({
          anchorIdx: idx,
          weight: a.confidenceWeight,
          rowIndices: a.rowIndices,
        })),
        allowCue,
        excludeIds: [...excludeIds],
        limit,
      });
    });

    const bestHitsByRecId = new Map<string, AudioNeighborHit>();

    for (const res of clusterResults) {
      const cluster = res.anchorIndices.map(idx => anchors[idx]!).filter(Boolean);
      const rep = cluster[0];
      if (!rep) continue;

      // Re-rank cluster top candidates with 85% CLAP semantic cosine + 15% audiophile 8-dim DSP physical match
      const reranked: Array<{ track: AcousticTrackRecord; score: number }> = [];
      for (const cand of res.topRows) {
        const track = this.getRowByIndex(bundle, cand.rowIndex);
        if (!track) continue;
        // Skip same work as any seed in cluster
        if (cluster.some(s => s.anchorTrack.foldedWorkKey === track.foldedWorkKey)) continue;
        const dspSim = dspPhysicalSimilarity(rep.anchorTrack.dsp, track.dsp);
        const vocalMatchBonus = rep.anchorTrack.vocalType === track.vocalType ? 0.03 : 0;
        const genreMatchBonus = rep.anchorTrack.primaryGenre === track.primaryGenre ? 0.04 : 0;
        const combined = 0.85 * cand.cos + 0.15 * dspSim + vocalMatchBonus + genreMatchBonus;
        reranked.push({ track, score: combined });
      }
      reranked.sort((a, b) => b.score - a.score);

      for (const item of reranked.slice(0, res.perClusterLimit)) {
        const { tags, detail } = describeAcousticMatch(rep.anchorTrack, item.track);
        const existing = bestHitsByRecId.get(item.track.recordingId);
        if (!existing || item.score > existing.similarity) {
          bestHitsByRecId.set(item.track.recordingId, {
            recordingId: item.track.recordingId,
            similarity: Number(item.score.toFixed(4)),
            seedRecordingId: rep.seedRef.recordingId,
            seedTitle: rep.seedRef.title || rep.anchorTrack.title,
            clusterIndex: res.clusterIndex,
            evidenceTags: tags,
            reasonDetail: detail,
            track: item.track,
          });
        }
      }
    }

    const minSimilarity = options?.minSimilarity ?? 0;
    return [...bestHitsByRecId.values()]
      .filter(hit => hit.similarity >= minSimilarity)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
  }

  async getEmbeddingsByRecordingIds(recordingIds: readonly string[]): Promise<Map<string, Float32Array>> {
    const result = new Map<string, Float32Array>();
    const bundle = this.ensureMetaLoaded();
    if (!bundle || recordingIds.length === 0) return result;
    const db = this.ensureDb(bundle);
    const stmt = db.prepare('SELECT row_index FROM acoustic_tracks WHERE recording_id = ? ORDER BY is_cue_segment ASC LIMIT 1');
    const rowSpecs: Array<{ recordingId: string; rowIndex: number }> = [];
    const seen = new Set<string>();
    for (const rid of recordingIds) {
      if (!rid || seen.has(rid)) continue;
      seen.add(rid);
      const row = stmt.get(rid) as { row_index?: number } | undefined;
      if (row && typeof row.row_index === 'number') {
        rowSpecs.push({ recordingId: rid, rowIndex: row.row_index });
      }
      if (rowSpecs.length >= 1000) break;
    }
    if (rowSpecs.length === 0) return result;
    const worker = this.ensureVectorWorker();
    const reqId = this.nextWorkerReqId++;
    const pairs = await new Promise<Array<{ recordingId: string; vector: Float32Array }>>((resolve, reject) => {
      this.pendingWorkerReqs.set(reqId, {
        resolve: v => resolve(v as Array<{ recordingId: string; vector: Float32Array }>),
        reject,
      });
      worker.postMessage({
        id: reqId,
        mode: 'fetch_embeddings',
        binPath: bundle.binPath,
        sqlitePath: bundle.sqlitePath,
        dim: bundle.dim,
        trackCount: bundle.trackCount,
        rowSpecs,
      });
    });
    for (const p of pairs) {
      result.set(p.recordingId, p.vector instanceof Float32Array ? p.vector : new Float32Array(p.vector));
    }
    return result;
  }

  queryByAttributeInterval(options: {
    bassMin?: number;
    bassMax?: number;
    vocalMin?: number;
    vocalMax?: number;
    vocalType?: string;
    allowCueSegments: boolean;
    excludeRecordingIds?: ReadonlySet<string>;
    limit: number;
    seedHash: number;
  }): readonly AcousticTrackRecord[] {
    const bundle = this.ensureMetaLoaded();
    if (!bundle || options.limit <= 0) return [];
    const db = this.ensureDb(bundle);
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (!options.allowCueSegments) where.push('is_cue_segment = 0');
    if (options.bassMin !== undefined && options.bassMax !== undefined) {
      where.push('(sub_bass_30_60 + bass_60_120) BETWEEN ? AND ?');
      params.push(options.bassMin, options.bassMax);
    }
    if (options.vocalMin !== undefined && options.vocalMax !== undefined) {
      where.push('vocal_ratio BETWEEN ? AND ?');
      params.push(options.vocalMin, options.vocalMax);
    }
    if (options.vocalType) {
      where.push('vocal_type = ?');
      params.push(options.vocalType);
    }
    if (where.length === 0) return [];
    const sql = `SELECT * FROM acoustic_tracks WHERE ${where.join(' AND ')} ORDER BY genre_confidence DESC LIMIT ?`;
    params.push(Math.min(400, options.limit * 4));
    const rows = db.prepare(sql).all(...params) as unknown as RawAcousticRow[];
    const excluded = options.excludeRecordingIds ?? new Set<string>();
    const hydrated: AcousticTrackRecord[] = [];
    for (const row of rows) {
      if (excluded.has(row.recording_id)) continue;
      hydrated.push(hydrateRow(row));
    }
    if (hydrated.length === 0) return [];
    const offset = Math.abs(options.seedHash) % hydrated.length;
    const rotated = [...hydrated.slice(offset), ...hydrated.slice(0, offset)];
    return rotated.slice(0, options.limit);
  }

  queryByGenres(
    genreWeights: ReadonlyMap<string, number>,
    options: {
      limit: number;
      allowCueSegments: boolean;
      excludeArtists?: ReadonlySet<string>;
      excludeRecordingIds?: ReadonlySet<string>;
      seedHash: number;
    },
  ): readonly AcousticTrackRecord[] {
    const bundle = this.ensureMetaLoaded();
    if (!bundle || options.limit <= 0 || genreWeights.size === 0) return [];
    const db = this.ensureDb(bundle);

    const rankedGenres = [...genreWeights.entries()]
      .filter(([, w]) => w > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    if (rankedGenres.length === 0) return [];

    const cueClause = options.allowCueSegments ? '' : 'AND is_cue_segment = 0';
    const stmt = db.prepare(
      `SELECT * FROM acoustic_tracks WHERE primary_genre = ? ${cueClause} ORDER BY genre_confidence DESC, dynamic_range_db DESC LIMIT ?`,
    );

    const results: AcousticTrackRecord[] = [];
    const seenRec = new Set<string>(options.excludeRecordingIds ?? []);
    const perGenre = Math.max(8, Math.ceil((options.limit * 2) / rankedGenres.length));

    for (let gi = 0; gi < rankedGenres.length; gi += 1) {
      const [genre] = rankedGenres[gi]!;
      const rows = stmt.all(genre, perGenre * 2) as unknown as RawAcousticRow[];
      if (rows.length === 0) continue;
      // Rotate start offset deterministically by date seedHash for daily variety
      const offset = Math.abs(options.seedHash + gi * 17) % rows.length;
      for (let i = 0; i < rows.length && results.length < options.limit; i += 1) {
        const row = rows[(offset + i) % rows.length]!;
        if (seenRec.has(row.recording_id)) continue;
        const hydrated = hydrateRow(row);
        if (
          options.excludeArtists
          && hydrated.artists.some(a => options.excludeArtists!.has(normalizeCanonicalText(a)) || options.excludeArtists!.has(a.toLocaleLowerCase()))
        ) {
          continue;
        }
        seenRec.add(row.recording_id);
        results.push(hydrated);
      }
    }
    return results.slice(0, options.limit);
  }

  sampleStratifiedDiverse(options: {
    limit: number;
    allowCueSegments: boolean;
    excludeRecordingIds?: ReadonlySet<string>;
    seedHash: number;
    maxPerArtist?: number;
  }): readonly AcousticTrackRecord[] {
    const bundle = this.ensureMetaLoaded();
    if (!bundle || options.limit <= 0) return [];
    const db = this.ensureDb(bundle);
    const cueClause = options.allowCueSegments ? '' : 'AND is_cue_segment = 0';
    const maxPerArtist = Math.max(1, options.maxPerArtist ?? 1);

    let genres = options.allowCueSegments ? bundle.cachedGenresWithCue : bundle.cachedGenresNoCue;
    if (!genres) {
      const genreRows = db
        .prepare(`
          SELECT primary_genre, COUNT(*) AS cnt
          FROM acoustic_tracks
          WHERE primary_genre IS NOT NULL AND TRIM(primary_genre) != '' ${cueClause}
          GROUP BY primary_genre
          ORDER BY cnt DESC, primary_genre ASC
        `)
        .all() as Array<{ primary_genre: string; cnt: number }>;
      genres = genreRows.map(g => g.primary_genre);
      if (options.allowCueSegments) bundle.cachedGenresWithCue = genres;
      else bundle.cachedGenresNoCue = genres;
    }

    const excluded = options.excludeRecordingIds ?? new Set<string>();
    const seenRec = new Set<string>(excluded);
    const artistCount = new Map<string, number>();
    const albumSeen = new Set<string>();
    const results: AcousticTrackRecord[] = [];

    const tryTake = (row: RawAcousticRow, relaxAlbum: boolean): boolean => {
      if (seenRec.has(row.recording_id)) return false;
      const tr = hydrateRow(row);
      const artistKey = tr.foldedArtistKey || normalizeCanonicalText(tr.artists[0] ?? 'unknown');
      if ((artistCount.get(artistKey) ?? 0) >= maxPerArtist) return false;
      const albumKey = tr.album ? `${artistKey}::${normalizeCanonicalText(tr.album)}` : '';
      if (!relaxAlbum && albumKey && albumSeen.has(albumKey)) return false;
      seenRec.add(row.recording_id);
      artistCount.set(artistKey, (artistCount.get(artistKey) ?? 0) + 1);
      if (albumKey) albumSeen.add(albumKey);
      results.push(tr);
      return true;
    };

    if (genres.length > 0) {
      const genreOffset = Math.abs(options.seedHash) % genres.length;
      const orderedGenres = [...genres.slice(genreOffset), ...genres.slice(0, genreOffset)];
      const perGenrePool = Math.min(100, Math.max(24, Math.ceil((options.limit * 4) / orderedGenres.length)));
      const stmt = db.prepare(`
        SELECT * FROM acoustic_tracks
        WHERE primary_genre = ? ${cueClause}
        ORDER BY genre_confidence DESC, dynamic_range_db DESC
        LIMIT ?
      `);
      const buckets: RawAcousticRow[][] = [];
      for (let gi = 0; gi < orderedGenres.length; gi += 1) {
        const rows = stmt.all(orderedGenres[gi]!, perGenrePool) as unknown as RawAcousticRow[];
        if (rows.length === 0) continue;
        const rot = Math.abs(options.seedHash + gi * 31) % rows.length;
        const stride = Math.max(1, Math.floor(rows.length / Math.min(rows.length, 40)));
        const spread: RawAcousticRow[] = [];
        const pickedIdx = new Set<number>();
        for (let step = 0; step < rows.length && spread.length < rows.length; step += 1) {
          const idx = (rot + step * stride) % rows.length;
          if (pickedIdx.has(idx)) continue;
          pickedIdx.add(idx);
          spread.push(rows[idx]!);
        }
        for (let idx = 0; idx < rows.length; idx += 1) {
          if (!pickedIdx.has(idx)) spread.push(rows[idx]!);
        }
        buckets.push(spread);
      }

      const cursors = buckets.map(() => 0);
      let progressed = true;
      while (results.length < options.limit && progressed) {
        progressed = false;
        for (let bi = 0; bi < buckets.length && results.length < options.limit; bi += 1) {
          const bucket = buckets[bi]!;
          let c = cursors[bi]!;
          while (c < bucket.length) {
            const row = bucket[c++]!;
            if (tryTake(row, false)) {
              progressed = true;
              break;
            }
          }
          cursors[bi] = c;
        }
      }
    }

    if (results.length < options.limit && bundle.trackCount > 0) {
      const probeCount = Math.min(bundle.trackCount, Math.max(options.limit * 4, 160));
      const stride = Math.max(1, Math.floor(bundle.trackCount / probeCount));
      const phase = Math.abs(options.seedHash * 13 + 7) % bundle.trackCount;
      const byRow = db.prepare(`SELECT * FROM acoustic_tracks WHERE row_index >= ? ${cueClause} ORDER BY row_index ASC LIMIT 1`);
      for (let i = 0; i < probeCount && results.length < options.limit; i += 1) {
        const targetIdx = (phase + i * stride) % bundle.trackCount;
        const row = byRow.get(targetIdx) as unknown as RawAcousticRow | undefined;
        if (row) tryTake(row, true);
      }
    }

    return results;
  }

  queryAlbumAndLabelSiblings(
    seeds: readonly AudioSeedRef[],
    options: {
      limit: number;
      allowCueSegments: boolean;
      excludeRecordingIds?: ReadonlySet<string>;
    },
  ): readonly AlbumLabelSiblingHit[] {
    const bundle = this.ensureMetaLoaded();
    if (!bundle || options.limit <= 0 || seeds.length === 0) return [];
    const db = this.ensureDb(bundle);

    // 专辑和厂牌也应先按名称命中索引，再过滤当前终端无法播放的 CUE。
    const cueClause = options.allowCueSegments ? '' : 'AND CASE WHEN is_cue_segment = 0 THEN 1 ELSE 0 END';
    const byAlbumStmt = db.prepare(
      `SELECT * FROM acoustic_tracks WHERE album = ? ${cueClause} ORDER BY dynamic_range_db DESC LIMIT 6`,
    );
    const byLabelStmt = db.prepare(
      `SELECT * FROM acoustic_tracks WHERE label_hint = ? ${cueClause} ORDER BY genre_confidence DESC, dynamic_range_db DESC LIMIT 8`,
    );

    const seenRec = new Set<string>(options.excludeRecordingIds ?? []);
    const hits: AlbumLabelSiblingHit[] = [];
    const seenAlbums = new Set<string>();
    const seenLabels = new Set<string>();

    for (const seed of seeds.slice(0, 12)) {
      const anchor = this.resolveSeedAnchorMeta(bundle, seed);
      if (!anchor) continue;
      seenRec.add(anchor.anchorTrack.recordingId);

      // 1. Unheard sibling tracks from the same hearted album
      if (anchor.anchorTrack.album && !seenAlbums.has(anchor.anchorTrack.album)) {
        seenAlbums.add(anchor.anchorTrack.album);
        const siblings = byAlbumStmt.all(anchor.anchorTrack.album) as unknown as RawAcousticRow[];
        for (const r of siblings) {
          if (seenRec.has(r.recording_id)) continue;
          seenRec.add(r.recording_id);
          hits.push({
            track: hydrateRow(r),
            reasonKind: 'same_album',
            anchorRecordingId: seed.recordingId,
            anchorTitle: seed.title || anchor.anchorTrack.title,
          });
          if (hits.length >= options.limit) return hits;
        }
      }

      // 2. Same audiophile / classic record label tracks (ECM / 瑞鸣 / 雨林 / 宝丽金 / DG / Telarc...)
      if (anchor.anchorTrack.labelHint && !seenLabels.has(anchor.anchorTrack.labelHint)) {
        seenLabels.add(anchor.anchorTrack.labelHint);
        const labelRows = byLabelStmt.all(anchor.anchorTrack.labelHint) as unknown as RawAcousticRow[];
        for (const r of labelRows) {
          if (seenRec.has(r.recording_id)) continue;
          if (r.folded_artist_key === anchor.anchorTrack.foldedArtistKey) continue;
          seenRec.add(r.recording_id);
          hits.push({
            track: hydrateRow(r),
            reasonKind: 'same_label',
            anchorRecordingId: seed.recordingId,
            anchorTitle: seed.title || anchor.anchorTrack.title,
            labelHint: anchor.anchorTrack.labelHint,
          });
          if (hits.length >= options.limit) return hits;
        }
      }
    }

    return hits.slice(0, options.limit);
  }

  isStudioDurationOutlier(options: {
    title: string;
    artists: readonly string[];
    durationMs?: number | undefined;
    album?: string | undefined;
    versionMarkers?: readonly string[] | undefined;
  }): boolean {
    const candidateMs = options.durationMs;
    if (!candidateMs || !Number.isFinite(candidateMs) || candidateMs < 30_000) return false;
    if (options.versionMarkers && options.versionMarkers.length > 0) return false;
    const nonStudioRe = /(?:^|[^a-z])(?:live|concert|unplugged|acoustic|remix|mix|edit|extended|radio|demo|instrumental|karaoke|medley|bonus|reprise|intro|outro|interlude|dj|club|dub|overture)(?:$|[^a-z])|(?:现场|演唱会|音乐会|演奏|伴奏|纯音乐|卡拉|串烧|组曲|混音|加长|不插电|木吉他|钢琴版|交响|管弦|清唱|独白|剧场版|配乐)/iu;
    if (nonStudioRe.test(`${options.title} ${options.album ?? ''}`)) return false;

    const bundle = this.ensureMetaLoaded();
    if (!bundle) return false;
    const fwk = computeFoldedWorkKey(options.title, options.artists);
    let studioDurs = bundle.studioDurationsCache.get(fwk);
    if (!studioDurs) {
      const db = this.ensureDb(bundle);
      const query = bundle.studioDurationQuery ??= db.prepare(STUDIO_DURATION_SQL);
      const rows = query.all(fwk) as Array<{ duration_ms: number; title: string; album: string | null; relative_path: string }>;
      const list: number[] = [];
      for (const r of rows) {
        if (nonStudioRe.test(`${r.title} ${r.album ?? ''} ${r.relative_path}`)) continue;
        if (typeof r.duration_ms === 'number' && Number.isFinite(r.duration_ms) && r.duration_ms >= 30_000) {
          list.push(r.duration_ms);
        }
      }
      list.sort((a, b) => a - b);
      if (bundle.studioDurationsCache.size >= 4096) bundle.studioDurationsCache.clear();
      bundle.studioDurationsCache.set(fwk, list);
      studioDurs = list;
    }

    if (studioDurs.length < 2) return false;
    // 若库内有另一份录音室副本与当前候选时长一致（<= 8s），则视为可信版本（允许电台版与专辑版并存）。
    let agreeingWithCandidate = 0;
    const others: number[] = [];
    for (const d of studioDurs) {
      if (Math.abs(d - candidateMs) <= 8_000) agreeingWithCandidate += 1;
      else others.push(d);
    }
    if (agreeingWithCandidate >= 2 || others.length < 2) return false;

    // 寻找其它录音室副本中最大的时长一致簇（簇内跨度 <= 12s，至少 2 份副本互相印证）。
    let bestStart = 0;
    let bestLen = 0;
    let left = 0;
    for (let right = 0; right < others.length; right += 1) {
      while (others[right]! - others[left]! > 12_000) left += 1;
      const len = right - left + 1;
      if (len > bestLen) {
        bestLen = len;
        bestStart = left;
      }
    }
    if (bestLen < 2) return false;
    const consensusMs = others[bestStart + Math.floor(bestLen / 2)]!;
    return Math.abs(candidateMs - consensusMs) >= 20_000;
  }
}
