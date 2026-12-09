import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  queryNeighbors(
    seedRecordingIds: readonly string[],
    limit: number,
    options?: {
      seeds?: readonly AudioSeedRef[];
      allowCueSegments?: boolean;
      excludeRecordingIds?: ReadonlySet<string>;
    },
  ): Promise<readonly AudioNeighborHit[]>;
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
  /** Audit #R08: Resolve Traditional/Simplified same-recording local anchor IDs to exclude from discovery channels. */
  resolveSameRecordingIdsForSeeds?(seeds: readonly AudioSeedRef[]): ReadonlySet<string>;
  computeSeedGenreWeights?(seeds: readonly AudioSeedRef[]): Map<string, number>;
  close?(): void;
}

// Fast IEEE 754 float16 -> float32 lookup table (65536 entries = 256 KiB once per process)
const F16_TO_F32 = new Float32Array(65536);
(() => {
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
        do {
          e += 1;
          f <<= 1;
        } while ((f & 0x0400) === 0);
        f &= 0x03ff;
        u32[0] = sign | ((127 - 15 - e) << 23) | (f << 13);
      }
    } else if (exp === 31) {
      u32[0] = sign | 0x7f800000 | (frac << 13);
    } else {
      u32[0] = sign | ((exp + 112) << 23) | (frac << 13);
    }
    F16_TO_F32[h] = f32[0]!;
  }
})();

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

  if (cand.dsp.dynamicRangeDb >= 13.0 && Math.abs(seed.dsp.dynamicRangeDb - cand.dsp.dynamicRangeDb) <= 4.0) {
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
  const detail = reasons[0] ?? `${cand.primaryGenre}声学质感相近`;
  return { tags: [...new Set(tags)].slice(0, 4), detail };
}

interface LoadedBundle {
  version: string;
  bundleDir: string;
  currentPointerMtimeMs: number;
  dim: number;
  trackCount: number;
  cueTrackCount: number;
  embeddingsU16: Uint16Array;
  db: DatabaseSync;
  // Compact fast-filter flags per rowIndex
  isCueFlags: Uint8Array;
  recordingIds: string[];
}

interface ResolvedSeedAnchor {
  seedRef: AudioSeedRef;
  anchorTrack: AcousticTrackRecord;
  vector: Float32Array;
  confidenceWeight: number;
}

/**
 * Read-only, hot-reloadable FP16 CLAP + Audiophile DSP + 4-Signal Genre index port.
 * Designed for low resident memory on M2 Max (32 GB) and instant atomic pointer swaps from M5 Ultra.
 */
export class FileAudioIndexPort implements AudioIndexPort {
  private readonly indexRootDir: string;
  private bundle: LoadedBundle | null = null;
  private lastPointerCheckMs = 0;

  constructor(indexRootDir: string) {
    this.indexRootDir = indexRootDir;
  }

  private ensureLoaded(): LoadedBundle | null {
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
      };
      const dim = Number(manifest.embeddingDim ?? 512);
      const trackCount = Number(manifest.trackCount ?? 0);
      if (!Number.isSafeInteger(dim) || dim < 16 || dim > 4096 || !Number.isSafeInteger(trackCount) || trackCount <= 0) {
        return this.bundle;
      }

      const rawBin = readFileSync(binPath);
      const expectedBytes = trackCount * dim * 2;
      if (rawBin.byteLength !== expectedBytes) {
        return this.bundle;
      }
      const aligned = new ArrayBuffer(rawBin.byteLength);
      new Uint8Array(aligned).set(rawBin);
      const embeddingsU16 = new Uint16Array(aligned);

      const db = new DatabaseSync(sqlitePath, { readOnly: true });
      const metaRows = db
        .prepare('SELECT row_index, recording_id, is_cue_segment FROM acoustic_tracks ORDER BY row_index ASC')
        .all() as Array<{ row_index: number; recording_id: string; is_cue_segment: number }>;

      const isCueFlags = new Uint8Array(trackCount);
      const recordingIds = new Array<string>(trackCount).fill('');
      let cueTrackCount = 0;
      for (const m of metaRows) {
        if (m.row_index >= 0 && m.row_index < trackCount) {
          const isCue = m.is_cue_segment === 1 ? 1 : 0;
          isCueFlags[m.row_index] = isCue;
          if (isCue === 1) cueTrackCount += 1;
          recordingIds[m.row_index] = m.recording_id;
        }
      }

      const prev = this.bundle;
      this.bundle = {
        version: typeof manifest.indexVersion === 'string' && manifest.indexVersion.trim() ? manifest.indexVersion.trim() : relDir,
        bundleDir,
        currentPointerMtimeMs: mtimeMs,
        dim,
        trackCount,
        cueTrackCount,
        embeddingsU16,
        db,
        isCueFlags,
        recordingIds,
      };
      if (prev) {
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

  get indexVersion(): string | undefined {
    return this.ensureLoaded()?.version;
  }

  getIndexStats(): AudioIndexStats | null {
    const b = this.ensureLoaded();
    if (!b) return null;
    return {
      indexVersion: b.version,
      trackCount: b.trackCount,
      cueTrackCount: b.cueTrackCount,
    };
  }

  close(): void {
    if (this.bundle) {
      try {
        this.bundle.db.close();
      } catch {
        // ignore
      }
      this.bundle = null;
    }
  }

  private decodeRowVector(bundle: LoadedBundle, rowIndex: number): Float32Array {
    const dim = bundle.dim;
    const out = new Float32Array(dim);
    const offset = rowIndex * dim;
    const src = bundle.embeddingsU16;
    for (let j = 0; j < dim; j += 1) {
      out[j] = F16_TO_F32[src[offset + j]!]!;
    }
    return out;
  }

  private getRowByIndex(bundle: LoadedBundle, rowIndex: number): AcousticTrackRecord | null {
    const row = bundle.db.prepare('SELECT * FROM acoustic_tracks WHERE row_index = ?').get(rowIndex) as RawAcousticRow | undefined;
    return row ? hydrateRow(row) : null;
  }

  /**
   * 3-Tier Identity Bridge: exact recordingId -> Traditional/Simplified folded workKey -> artist anchor.
   */
  private resolveSeedAnchor(bundle: LoadedBundle, ref: AudioSeedRef): ResolvedSeedAnchor | null {
    // Tier 1: exact recording_id
    let row = bundle.db
      .prepare('SELECT * FROM acoustic_tracks WHERE recording_id = ? ORDER BY is_cue_segment ASC LIMIT 1')
      .get(ref.recordingId) as RawAcousticRow | undefined;
    let weight = 1.0;

    // Tier 2: Traditional/Simplified folded work_key
    if (!row && ref.title) {
      const fwk = computeFoldedWorkKey(ref.title, ref.artists);
      row = bundle.db
        .prepare('SELECT * FROM acoustic_tracks WHERE folded_work_key = ? ORDER BY is_cue_segment ASC LIMIT 1')
        .get(fwk) as RawAcousticRow | undefined;
      weight = 0.96;
    }

    // Tier 3: Artist-level acoustic anchor (mean of up to 4 tracks of that artist)
    if (!row && ref.artists.length > 0) {
      const fak = computeFoldedArtistKey(ref.artists);
      if (fak !== 'unknown') {
        const artistRows = bundle.db
          .prepare('SELECT * FROM acoustic_tracks WHERE folded_artist_key = ? ORDER BY genre_confidence DESC, is_cue_segment ASC LIMIT 4')
          .all(fak) as unknown as RawAcousticRow[];
        if (artistRows.length > 0) {
          const dim = bundle.dim;
          const avg = new Float32Array(dim);
          for (const ar of artistRows) {
            const v = this.decodeRowVector(bundle, ar.row_index);
            for (let j = 0; j < dim; j += 1) avg[j]! += v[j]!;
          }
          let normSq = 0;
          for (let j = 0; j < dim; j += 1) normSq += avg[j]! * avg[j]!;
          const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 1;
          for (let j = 0; j < dim; j += 1) avg[j]! *= invNorm;
          return {
            seedRef: ref,
            anchorTrack: hydrateRow(artistRows[0]!),
            vector: avg,
            confidenceWeight: 0.82,
          };
        }
      }
    }

    if (!row) return null;
    return {
      seedRef: ref,
      anchorTrack: hydrateRow(row),
      vector: this.decodeRowVector(bundle, row.row_index),
      confidenceWeight: weight,
    };
  }

  /**
   * Partition resolved seed anchors into K diverse taste clusters (furthest-point medoids + 2 iterations)
   * so completely different musical tastes are NEVER collapsed into a single mushy average vector.
   */
  private buildMultiTasteClusters(anchors: readonly ResolvedSeedAnchor[], maxClusters = 5): ResolvedSeedAnchor[][] {
    if (anchors.length <= maxClusters) {
      return anchors.map(a => [a]);
    }
    const k = Math.min(maxClusters, Math.max(2, Math.round(Math.sqrt(anchors.length))));
    const dot = (a: Float32Array, b: Float32Array): number => {
      let s = 0;
      for (let i = 0; i < a.length; i += 1) s += a[i]! * b[i]!;
      return s;
    };

    // Furthest-point seeding for deterministic diverse medoids
    const medoidIndices: number[] = [0];
    while (medoidIndices.length < k) {
      let bestIdx = -1;
      let lowestMaxSim = Infinity;
      for (let i = 0; i < anchors.length; i += 1) {
        if (medoidIndices.includes(i)) continue;
        let maxSimToChosen = -Infinity;
        for (const m of medoidIndices) {
          const sim = dot(anchors[i]!.vector, anchors[m]!.vector);
          if (sim > maxSimToChosen) maxSimToChosen = sim;
        }
        if (maxSimToChosen < lowestMaxSim) {
          lowestMaxSim = maxSimToChosen;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      medoidIndices.push(bestIdx);
    }

    const clusters: ResolvedSeedAnchor[][] = medoidIndices.map(() => []);
    for (const anchor of anchors) {
      let bestCluster = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < medoidIndices.length; c += 1) {
        const sim = dot(anchor.vector, anchors[medoidIndices[c]!]!.vector);
        if (sim > bestSim) {
          bestSim = sim;
          bestCluster = c;
        }
      }
      clusters[bestCluster]!.push(anchor);
    }
    return clusters.filter(c => c.length > 0);
  }

  lookupTrackProfile(ref: AudioSeedRef): AcousticTrackRecord | null {
    const bundle = this.ensureLoaded();
    if (!bundle) return null;
    const exact = bundle.db
      .prepare('SELECT * FROM acoustic_tracks WHERE recording_id = ? ORDER BY is_cue_segment ASC LIMIT 1')
      .get(ref.recordingId) as RawAcousticRow | undefined;
    if (exact) return hydrateRow(exact);
    if (ref.title) {
      const fwk = computeFoldedWorkKey(ref.title, ref.artists);
      const byWork = bundle.db
        .prepare('SELECT * FROM acoustic_tracks WHERE folded_work_key = ? ORDER BY is_cue_segment ASC LIMIT 1')
        .get(fwk) as RawAcousticRow | undefined;
      if (byWork) return hydrateRow(byWork);
    }
    return null;
  }

  lookupBySourceEntityId(sourceEntityId: string): AcousticTrackRecord | null {
    const bundle = this.ensureLoaded();
    if (!bundle || !sourceEntityId) return null;
    const row = bundle.db
      .prepare('SELECT * FROM acoustic_tracks WHERE source_entity_id = ? LIMIT 1')
      .get(sourceEntityId) as RawAcousticRow | undefined;
    return row ? hydrateRow(row) : null;
  }

  /**
   * Audit #R08: Resolve Traditional/Simplified same-recording local anchor `recordingId`s for hearted seeds
   * so already-hearted tracks NEVER leak back into Daily 35 discovery channels, while strictly keeping
   * distinct versions (Live, Instrumental, Cantonese vs Mandarin, Remix, >15s duration difference) separate.
   */
  resolveSameRecordingIdsForSeeds(seeds: readonly AudioSeedRef[]): ReadonlySet<string> {
    const excluded = new Set<string>();
    const b = this.ensureLoaded();
    if (!b || !seeds.length) return excluded;
    const stmt = b.db.prepare('SELECT * FROM acoustic_tracks WHERE folded_work_key = ?');
    for (const seed of seeds) {
      if (!seed.title) continue;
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
      const fwk = computeFoldedWorkKey(seed.title, seed.artists);
      const rows = stmt.all(fwk) as unknown as RawAcousticRow[];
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
    const bundle = this.ensureLoaded();
    const weights = new Map<string, number>();
    if (!bundle || seeds.length === 0) return weights;
    for (const seed of seeds) {
      const resolved = this.resolveSeedAnchor(bundle, seed);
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
    },
  ): Promise<readonly AudioNeighborHit[]> {
    const bundle = this.ensureLoaded();
    if (!bundle || limit <= 0) return [];

    const allowCue = options?.allowCueSegments === true;
    const excludeIds = new Set<string>(options?.excludeRecordingIds ?? []);
    for (const sid of seedRecordingIds) excludeIds.add(sid);

    const seedRefs: AudioSeedRef[] = options?.seeds?.length
      ? [...options.seeds]
      : seedRecordingIds.map(id => ({ recordingId: id, title: '', artists: [] }));

    const anchors: ResolvedSeedAnchor[] = [];
    const seenAnchorRows = new Set<number>();
    for (const ref of seedRefs) {
      const resolved = this.resolveSeedAnchor(bundle, ref);
      if (!resolved) continue;
      if (seenAnchorRows.has(resolved.anchorTrack.rowIndex) && anchors.length >= 12) continue;
      seenAnchorRows.add(resolved.anchorTrack.rowIndex);
      anchors.push(resolved);
      if (anchors.length >= 24) break;
    }
    if (anchors.length === 0) return [];

    const clusters = this.buildMultiTasteClusters(anchors, 5);
    const perClusterLimit = Math.max(12, Math.ceil((limit * 1.4) / clusters.length));
    const dim = bundle.dim;
    const n = bundle.trackCount;
    const u16 = bundle.embeddingsU16;
    const isCueFlags = bundle.isCueFlags;
    const recIds = bundle.recordingIds;

    const bestHitsByRecId = new Map<string, AudioNeighborHit>();

    for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
      const cluster = clusters[cIdx]!;
      // Use the cluster's representative anchor + tight centroid within that single coherent cluster
      const qVec = new Float32Array(dim);
      let wSum = 0;
      for (const a of cluster) {
        for (let j = 0; j < dim; j += 1) qVec[j]! += a.vector[j]! * a.confidenceWeight;
        wSum += a.confidenceWeight;
      }
      let normSq = 0;
      for (let j = 0; j < dim; j += 1) {
        qVec[j]! /= Math.max(wSum, 1e-6);
        normSq += qVec[j]! * qVec[j]!;
      }
      const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 1;
      for (let j = 0; j < dim; j += 1) qVec[j]! *= invNorm;

      const rep = cluster[0]!;
      // Top-K scan across FP16 matrix via LUT
      const topRows: Array<{ rowIndex: number; cos: number }> = [];
      let minScore = -2;
      const scanCap = Math.min(n, perClusterLimit * 3);

      for (let r = 0; r < n; r += 1) {
        if (!allowCue && isCueFlags[r] === 1) continue;
        const rid = recIds[r]!;
        if (!rid || excludeIds.has(rid)) continue;
        const base = r * dim;
        let dot = 0;
        for (let j = 0; j < dim; j += 1) {
          dot += qVec[j]! * F16_TO_F32[u16[base + j]!]!;
        }
        if (topRows.length < scanCap) {
          topRows.push({ rowIndex: r, cos: dot });
          if (topRows.length === scanCap) {
            topRows.sort((a, b) => b.cos - a.cos);
            minScore = topRows[topRows.length - 1]!.cos;
          }
        } else if (dot > minScore) {
          topRows[topRows.length - 1] = { rowIndex: r, cos: dot };
          topRows.sort((a, b) => b.cos - a.cos);
          minScore = topRows[topRows.length - 1]!.cos;
        }
      }
      topRows.sort((a, b) => b.cos - a.cos);

      // Re-rank cluster top candidates with 85% CLAP semantic cosine + 15% audiophile 8-dim DSP physical match
      const reranked: Array<{ track: AcousticTrackRecord; score: number }> = [];
      for (const cand of topRows) {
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

      for (const item of reranked.slice(0, perClusterLimit)) {
        const { tags, detail } = describeAcousticMatch(rep.anchorTrack, item.track);
        const existing = bestHitsByRecId.get(item.track.recordingId);
        if (!existing || item.score > existing.similarity) {
          bestHitsByRecId.set(item.track.recordingId, {
            recordingId: item.track.recordingId,
            similarity: Number(item.score.toFixed(4)),
            seedRecordingId: rep.seedRef.recordingId,
            seedTitle: rep.seedRef.title || rep.anchorTrack.title,
            clusterIndex: cIdx,
            evidenceTags: tags,
            reasonDetail: detail,
            track: item.track,
          });
        }
      }
    }

    return [...bestHitsByRecId.values()]
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, limit);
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
    const bundle = this.ensureLoaded();
    if (!bundle || options.limit <= 0 || genreWeights.size === 0) return [];

    const rankedGenres = [...genreWeights.entries()]
      .filter(([, w]) => w > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    if (rankedGenres.length === 0) return [];

    const cueClause = options.allowCueSegments ? '' : 'AND is_cue_segment = 0';
    const stmt = bundle.db.prepare(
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

  queryAlbumAndLabelSiblings(
    seeds: readonly AudioSeedRef[],
    options: {
      limit: number;
      allowCueSegments: boolean;
      excludeRecordingIds?: ReadonlySet<string>;
    },
  ): readonly AlbumLabelSiblingHit[] {
    const bundle = this.ensureLoaded();
    if (!bundle || options.limit <= 0 || seeds.length === 0) return [];

    const cueClause = options.allowCueSegments ? '' : 'AND is_cue_segment = 0';
    const byAlbumStmt = bundle.db.prepare(
      `SELECT * FROM acoustic_tracks WHERE album = ? ${cueClause} ORDER BY dynamic_range_db DESC LIMIT 6`,
    );
    const byLabelStmt = bundle.db.prepare(
      `SELECT * FROM acoustic_tracks WHERE label_hint = ? ${cueClause} ORDER BY genre_confidence DESC, dynamic_range_db DESC LIMIT 8`,
    );

    const seenRec = new Set<string>(options.excludeRecordingIds ?? []);
    const hits: AlbumLabelSiblingHit[] = [];
    const seenAlbums = new Set<string>();
    const seenLabels = new Set<string>();

    for (const seed of seeds.slice(0, 12)) {
      const anchor = this.resolveSeedAnchor(bundle, seed);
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
}
