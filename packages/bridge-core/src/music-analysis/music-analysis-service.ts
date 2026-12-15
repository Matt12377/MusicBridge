import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type {
  MusicAnalysisBpmBucket,
  MusicAnalysisJobStatus,
  MusicAnalysisKeyBucket,
  MusicAnalysisOverview,
  MusicAnalysisQueryRequest,
  MusicAnalysisQueryResult,
  MusicAnalysisStartTheoryRequest,
  MusicAnalysisTagBucket,
  MusicAnalysisTagCategory,
  MusicAnalysisTrackInsight,
} from '@music-bridge/contracts';
import type { KaraokeEngineProcess } from '../karaoke/karaoke-engine-process.js';
import type { Logger } from '../shared/logger.js';

interface SemanticPrototype {
  tag: string;
  label: string;
  category: MusicAnalysisTagCategory;
  promptEn: string;
  threshold: number;
}

export const MUSIC_ANALYSIS_PROTOTYPES: readonly SemanticPrototype[] = [
  // Scene / recording character
  { tag: 'live_concert', label: '现场 Live', category: 'scene', promptEn: 'live concert performance with audience applause and stage hall acoustics', threshold: 0.25 },
  { tag: 'studio_hifi', label: '发烧录音室', category: 'scene', promptEn: 'audiophile studio recording with clean intimate soundstage and crisp acoustics', threshold: 0.26 },
  { tag: 'unplugged', label: '不插电', category: 'scene', promptEn: 'unplugged acoustic session with guitar piano and natural room ambience', threshold: 0.25 },
  // Instrumentation
  { tag: 'piano_focus', label: '钢琴主导', category: 'instrument', promptEn: 'solo piano or warm acoustic piano ballad accompaniment', threshold: 0.26 },
  { tag: 'strings_orch', label: '弦乐交响', category: 'instrument', promptEn: 'lush orchestral strings violin cello symphony arrangement', threshold: 0.25 },
  { tag: 'jazz_ensemble', label: '爵士编制', category: 'instrument', promptEn: 'warm jazz quartet saxophone double bass brushed drums lounge', threshold: 0.25 },
  { tag: 'acoustic_guitar', label: '木吉他民谣', category: 'instrument', promptEn: 'fingerstyle acoustic guitar folk singer songwriter', threshold: 0.25 },
  { tag: 'rock_band', label: '摇滚乐队', category: 'instrument', promptEn: 'electric guitar driving drums bass rock band energy', threshold: 0.25 },
  { tag: 'electronic_synth', label: '电子合成器', category: 'instrument', promptEn: 'electronic synthesizer ambient pads drum machine', threshold: 0.25 },
  // Mood / listening vibe
  { tag: 'late_night', label: '深夜静听', category: 'mood', promptEn: 'late night calm mellow intimate relaxing slow song', threshold: 0.25 },
  { tag: 'warm_healing', label: '温暖抒情', category: 'mood', promptEn: 'warm emotional romantic tender nostalgic ballad', threshold: 0.25 },
  { tag: 'upbeat_groove', label: '律动欢快', category: 'mood', promptEn: 'upbeat groovy energetic happy catchy rhythm danceable', threshold: 0.25 },
  { tag: 'audiophile_vocal', label: '人声试音', category: 'mood', promptEn: 'crystal clear expressive audiophile close-mic vocal test track', threshold: 0.26 },
];

const VOCAL_LABELS: Record<string, string> = {
  female_vocal: '女声',
  male_vocal: '男声',
  instrumental: '纯音乐',
  choir_duet: '合唱/对唱',
  duet_choir: '合唱/对唱',
};

export const SEMANTIC_TAG_LABELS: Readonly<Record<string, string>> = Object.fromEntries([
  ...MUSIC_ANALYSIS_PROTOTYPES.map((p) => [p.tag, p.label]),
  ...Object.entries(VOCAL_LABELS),
]);

export interface TrackSemanticInsightLite {
  sourceEntityId: string;
  recordingId: string;
  vocalType: string;
  semanticTags: readonly string[];
  dynamicRangeDb: number | null;
  bpm: number | null;
  keyName: string | null;
}

export interface SemanticInsightLookup {
  bySourceId: ReadonlyMap<string, TrackSemanticInsightLite>;
  byRecordingId: ReadonlyMap<string, TrackSemanticInsightLite>;
}

const TAG_LABEL_MAP = new Map<string, { label: string; category: MusicAnalysisTagCategory }>([
  ...MUSIC_ANALYSIS_PROTOTYPES.map((p): [string, { label: string; category: MusicAnalysisTagCategory }] => [p.tag, { label: p.label, category: p.category }]),
  ...Object.entries(VOCAL_LABELS).map(([k, label]): [string, { label: string; category: MusicAnalysisTagCategory }] => [k, { label, category: 'vocal' }]),
]);

// Off-main-thread IEEE-754 float16 CLAP dot-product worker (keeps utility-main 100% non-blocking!)
const CLAP_TAG_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');

// Precompute float16 -> float32 LUT (65536 entries)
const f16Lut = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  let v;
  if (e === 0) v = (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  else if (e === 31) v = f ? NaN : (s ? -Infinity : Infinity);
  else v = (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
  f16Lut[h] = v;
}

const { binPath, dim, trackCount, protoVectors, protoTags, protoThresholds } = workerData;
const numProtos = protoVectors.length;
const fd = fs.openSync(binPath, 'r');
const CHUNK_ROWS = 4096;
const byteBuf = Buffer.allocUnsafe(CHUNK_ROWS * dim * 2);

try {
  // Pass 0 (for real libraries >= 64 tracks): sample up to 4096 evenly-spaced vectors (~30ms)
  // to compute per-prototype mean & std so generic prompts never over-tag 50% of the library!
  const effectiveThresholds = protoThresholds.slice();
  if (trackCount >= 64 && numProtos > 0) {
    const sampleCount = Math.min(4096, trackCount);
    const step = Math.max(1, Math.floor(trackCount / sampleCount));
    const singleBuf = Buffer.allocUnsafe(dim * 2);
    const sums = new Float64Array(numProtos);
    const sumSqs = new Float64Array(numProtos);
    let n = 0;
    for (let row = 0; row < trackCount && n < sampleCount; row += step) {
      const br = fs.readSync(fd, singleBuf, 0, dim * 2, row * dim * 2);
      if (br < dim * 2) break;
      const u16 = new Uint16Array(singleBuf.buffer, singleBuf.byteOffset, dim);
      for (let p = 0; p < numProtos; p++) {
        const pv = protoVectors[p];
        let dot = 0;
        for (let d = 0; d < dim; d++) dot += f16Lut[u16[d]] * pv[d];
        sums[p] += dot;
        sumSqs[p] += dot * dot;
      }
      n += 1;
    }
    if (n >= 32) {
      for (let p = 0; p < numProtos; p++) {
        const mean = sums[p] / n;
        const variance = Math.max(1e-6, sumSqs[p] / n - mean * mean);
        const std = Math.sqrt(variance);
        // Top ~8-12% most characteristic tracks per semantic concept
        effectiveThresholds[p] = Math.max(protoThresholds[p], mean + 1.38 * std);
      }
    }
  }

  for (let startRow = 0; startRow < trackCount; startRow += CHUNK_ROWS) {
    const rows = Math.min(CHUNK_ROWS, trackCount - startRow);
    const bytesToRead = rows * dim * 2;
    const bytesRead = fs.readSync(fd, byteBuf, 0, bytesToRead, startRow * dim * 2);
    if (bytesRead < bytesToRead) break;
    const u16 = new Uint16Array(byteBuf.buffer, byteBuf.byteOffset, rows * dim);
    const matches = [];
    for (let r = 0; r < rows; r++) {
      const base = r * dim;
      const scored = [];
      for (let p = 0; p < numProtos; p++) {
        const pv = protoVectors[p];
        let dot = 0;
        for (let d = 0; d < dim; d++) {
          dot += f16Lut[u16[base + d]] * pv[d];
        }
        if (dot >= effectiveThresholds[p]) {
          scored.push([p, dot - effectiveThresholds[p]]);
        }
      }
      if (scored.length > 0) {
        scored.sort((a, b) => b[1] - a[1]);
        const topTags = scored.slice(0, 3).map((x) => protoTags[x[0]]);
        matches.push([startRow + r, topTags]);
      }
    }
    parentPort.postMessage({ type: 'chunk', processed: startRow + rows, total: trackCount, matches });
  }
  parentPort.postMessage({ type: 'done' });
} finally {
  fs.closeSync(fd);
}
`;

export interface MusicAnalysisServiceOptions {
  dataDir: string;
  acousticIndexDir: string;
  collectionDbPath?: string | null;
  karaokeEngine?: KaraokeEngineProcess | null;
  ffmpegPath?: string | null;
  encodeTextPrompt?: ((promptEn: string) => Promise<Float32Array | number[] | null>) | undefined;
  getHeartedSourceEntityIds?: (() => Promise<Set<string>>) | undefined;
  onChanged?: ((overview: MusicAnalysisOverview) => void) | undefined;
  onMutated?: (() => void) | undefined;
  logger: Logger;
}

function resolveFfmpeg(explicitPath?: string | null): string | null {
  const candidates = [explicitPath ?? '', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'].filter(Boolean);
  for (const c of candidates) {
    if (c === 'ffmpeg') return c;
    if (existsSync(c)) return c;
  }
  return null;
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function execAsync(bin: string, args: readonly string[], timeoutMs = 45_000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(bin, [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export class MusicAnalysisService {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly acousticIndexDir: string;
  private readonly collectionDbPath: string | null;
  private readonly karaokeEngine: KaraokeEngineProcess | null;
  private readonly ffmpegPath: string | null;
  private readonly encodeTextPrompt: MusicAnalysisServiceOptions['encodeTextPrompt'];
  private readonly getHeartedSourceEntityIds: MusicAnalysisServiceOptions['getHeartedSourceEntityIds'];
  private readonly onChanged: MusicAnalysisServiceOptions['onChanged'];
  private readonly onMutated: MusicAnalysisServiceOptions['onMutated'];
  private readonly logger: Logger;

  private stopRequested = false;
  private activeWorker: Worker | null = null;
  private cachedOverviewBase: MusicAnalysisOverview | null = null;
  private cachedOverviewAtMs = 0;
  private cachedSemanticLookup: SemanticInsightLookup | null = null;
  private cachedAcousticRelPaths: { sqlitePath: string; bySourceId: Map<string, string> } | null = null;
  private cachedAcousticTrackMeta: {
    sqlitePath: string;
    bySourceId: Map<string, {
      localTrackId: string | null;
      relativePath: string | null;
      isCueSegment: boolean;
      cueStartFrame: number | null;
      cueEndFrame: number | null;
      cueTimebaseHz: number | null;
    }>;
  } | null = null;
  private cachedActiveCatalogIndex: {
    dbPath: string;
    mtimeKey: string;
    checkedAtMs: number;
    byTrackId: Map<string, { trackId: string; assetId: string; rootId: string; relative: string; isCueSegment: boolean }>;
    byRelAndSeg: Map<string, Array<{ trackId: string; assetId: string; rootId: string; relative: string; isCueSegment: boolean }>>;
  } | null = null;
  private lastProgressEmitMs = 0;
  private job: MusicAnalysisJobStatus = {
    kind: 'idle',
    status: 'idle',
    processed: 0,
    total: 0,
    succeeded: 0,
    failed: 0,
    stageText: '空闲',
    error: null,
    startedAt: null,
    finishedAt: null,
  };

  constructor(options: MusicAnalysisServiceOptions) {
    mkdirSync(options.dataDir, { recursive: true });
    this.dbPath = path.join(options.dataDir, 'music-analysis.v1.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.initSchema();

    this.acousticIndexDir = options.acousticIndexDir;
    this.collectionDbPath = options.collectionDbPath ?? null;
    this.karaokeEngine = options.karaokeEngine ?? null;
    this.ffmpegPath = resolveFfmpeg(options.ffmpegPath);
    this.encodeTextPrompt = options.encodeTextPrompt;
    this.getHeartedSourceEntityIds = options.getHeartedSourceEntityIds;
    this.onChanged = options.onChanged;
    this.onMutated = options.onMutated;
    this.logger = options.logger;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS track_music_analysis (
        source_entity_id TEXT PRIMARY KEY,
        recording_id TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT NOT NULL DEFAULT '',
        primary_genre TEXT NOT NULL DEFAULT '',
        vocal_type TEXT NOT NULL DEFAULT 'unknown',
        semantic_tags_json TEXT NOT NULL DEFAULT '[]',
        mood_tags_json TEXT NOT NULL DEFAULT '[]',
        bpm REAL,
        bpm_confidence REAL,
        key_name TEXT,
        camelot_key TEXT,
        key_confidence REAL,
        dynamic_range_db REAL,
        loudness_lufs REAL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tma_recording ON track_music_analysis(recording_id);
      CREATE INDEX IF NOT EXISTS idx_tma_vocal ON track_music_analysis(vocal_type);
      CREATE INDEX IF NOT EXISTS idx_tma_bpm ON track_music_analysis(bpm);
      CREATE INDEX IF NOT EXISTS idx_tma_key ON track_music_analysis(key_name);
      CREATE INDEX IF NOT EXISTS idx_tma_dr ON track_music_analysis(dynamic_range_db);

      CREATE TABLE IF NOT EXISTS track_semantic_tag_index (
        source_entity_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (source_entity_id, tag)
      );
      CREATE INDEX IF NOT EXISTS idx_tsti_tag ON track_semantic_tag_index(tag);
    `);
  }

  private resolveAcousticBundle(): { sqlitePath: string; binPath: string; dim: number; trackCount: number } | null {
    const ptrPath = path.join(this.acousticIndexDir, 'current.json');
    if (!existsSync(ptrPath)) return null;
    try {
      const ptr = JSON.parse(readFileSync(ptrPath, 'utf8')) as { currentDir?: string; version?: string; dir?: string };
      const rel = ptr.currentDir ?? ptr.dir ?? ptr.version;
      if (!rel) return null;
      const candidates = [
        path.join(this.acousticIndexDir, rel),
        path.join(this.acousticIndexDir, 'versions', rel),
      ];
      for (const dir of candidates) {
        const sqlitePath = path.join(dir, 'audio_features.v1.sqlite');
        const binPath = path.join(dir, 'embeddings_fp16.bin');
        const manifestPath = path.join(dir, 'manifest.json');
        if (!existsSync(sqlitePath) || !existsSync(manifestPath)) continue;
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { embeddingDim?: number; trackCount?: number };
        const dim = Number(manifest.embeddingDim ?? 512);
        const trackCount = Number(manifest.trackCount ?? 0);
        if (trackCount <= 0) continue;
        return { sqlitePath, binPath: existsSync(binPath) ? binPath : '', dim, trackCount };
      }
    } catch { /* ignore */ }
    return null;
  }

  private emitChanged(forceFullQuery = false): void {
    try {
      if (!forceFullQuery && this.job.status === 'running' && this.cachedOverviewBase) {
        const now = Date.now();
        if (now - this.lastProgressEmitMs < 250) return;
        this.lastProgressEmitMs = now;
        this.onChanged?.({
          ...this.cachedOverviewBase,
          job: { ...this.job },
        });
        return;
      }
      if (forceFullQuery) this.cachedOverviewAtMs = 0;
      const full = this.getOverview(forceFullQuery);
      this.cachedOverviewBase = full;
      this.cachedOverviewAtMs = Date.now();
      this.lastProgressEmitMs = Date.now();
      this.onChanged?.(full);
    } catch { /* ignore */ }
  }

  getOverview(forceRefresh = false): MusicAnalysisOverview {
    if (!forceRefresh && this.cachedOverviewBase && Date.now() - this.cachedOverviewAtMs < 60_000) {
      return { ...this.cachedOverviewBase, job: { ...this.job } };
    }
    const bundle = this.resolveAcousticBundle();
    const counts = this.db.prepare(`
      SELECT
        COUNT(*) AS semantic_count,
        SUM(CASE WHEN bpm IS NOT NULL OR key_name IS NOT NULL THEN 1 ELSE 0 END) AS theory_count,
        MAX(updated_at) AS last_updated
      FROM track_music_analysis
    `).get() as { semantic_count: number; theory_count: number | null; last_updated: string | null } | undefined;

    const tagRows = this.db.prepare(`
      SELECT tag, COUNT(*) AS cnt
      FROM track_semantic_tag_index
      GROUP BY tag
      ORDER BY cnt DESC
      LIMIT 32
    `).all() as Array<{ tag: string; cnt: number }>;

    const tagBuckets: MusicAnalysisTagBucket[] = tagRows.map((r) => {
      const meta = TAG_LABEL_MAP.get(r.tag);
      return {
        tag: r.tag,
        label: meta?.label ?? r.tag,
        category: meta?.category ?? 'mood',
        count: Number(r.cnt),
      };
    });

    const bpmRow = this.db.prepare(`
      SELECT
        SUM(CASE WHEN bpm IS NOT NULL AND bpm < 85 THEN 1 ELSE 0 END) AS slow_c,
        SUM(CASE WHEN bpm >= 85 AND bpm < 112 THEN 1 ELSE 0 END) AS mid_c,
        SUM(CASE WHEN bpm >= 112 AND bpm < 138 THEN 1 ELSE 0 END) AS upbeat_c,
        SUM(CASE WHEN bpm >= 138 THEN 1 ELSE 0 END) AS fast_c
      FROM track_music_analysis
    `).get() as { slow_c: number | null; mid_c: number | null; upbeat_c: number | null; fast_c: number | null } | undefined;

    const bpmBuckets: MusicAnalysisBpmBucket[] = [
      { id: 'slow', label: '慢板舒缓 (<85 BPM)', minBpm: 40, maxBpm: 84.9, count: Number(bpmRow?.slow_c ?? 0) },
      { id: 'mid', label: '中板叙事 (85-111 BPM)', minBpm: 85, maxBpm: 111.9, count: Number(bpmRow?.mid_c ?? 0) },
      { id: 'upbeat', label: '轻快律动 (112-137 BPM)', minBpm: 112, maxBpm: 137.9, count: Number(bpmRow?.upbeat_c ?? 0) },
      { id: 'fast', label: '高能疾走 (≥138 BPM)', minBpm: 138, maxBpm: 240, count: Number(bpmRow?.fast_c ?? 0) },
    ];

    const keyRows = this.db.prepare(`
      SELECT key_name, COALESCE(camelot_key, '') AS camelot_key, COUNT(*) AS cnt
      FROM track_music_analysis
      WHERE key_name IS NOT NULL AND key_name != ''
      GROUP BY key_name, camelot_key
      ORDER BY cnt DESC
      LIMIT 16
    `).all() as Array<{ key_name: string; camelot_key: string; cnt: number }>;

    const keyBuckets: MusicAnalysisKeyBucket[] = keyRows.map((r) => ({
      keyName: r.key_name,
      camelotKey: r.camelot_key,
      count: Number(r.cnt),
    }));

    const overview: MusicAnalysisOverview = {
      indexedAcousticTracks: bundle?.trackCount ?? 0,
      semanticTaggedTracks: Number(counts?.semantic_count ?? 0),
      theoryAnalyzedTracks: Number(counts?.theory_count ?? 0),
      clapTextAvailable: Boolean(this.encodeTextPrompt),
      karaokeAnalyzerAvailable: Boolean(this.karaokeEngine?.isAvailable() && this.ffmpegPath),
      tagBuckets,
      bpmBuckets,
      keyBuckets,
      job: { ...this.job },
      lastUpdatedAt: counts?.last_updated ?? null,
    };
    this.cachedOverviewBase = overview;
    this.cachedOverviewAtMs = Date.now();
    return overview;
  }

  /** Called directly when Karaoke Studio finishes analyzing a track so BPM/Key immediately feed back into Media Center! */
  upsertTheoryInsight(input: {
    sourceEntityId: string;
    recordingId?: string;
    title: string;
    artist: string;
    album?: string;
    bpm: number | null;
    bpmConfidence: number | null;
    keyName: string | null;
    camelotKey: string | null;
    keyConfidence: number | null;
    dynamicRangeDb?: number | null;
    silent?: boolean;
  }): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO track_music_analysis (
        source_entity_id, recording_id, title, artist, album,
        bpm, bpm_confidence, key_name, camelot_key, key_confidence, dynamic_range_db, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_entity_id) DO UPDATE SET
        bpm = COALESCE(excluded.bpm, track_music_analysis.bpm),
        bpm_confidence = COALESCE(excluded.bpm_confidence, track_music_analysis.bpm_confidence),
        key_name = COALESCE(excluded.key_name, track_music_analysis.key_name),
        camelot_key = COALESCE(excluded.camelot_key, track_music_analysis.camelot_key),
        key_confidence = COALESCE(excluded.key_confidence, track_music_analysis.key_confidence),
        dynamic_range_db = COALESCE(excluded.dynamic_range_db, track_music_analysis.dynamic_range_db),
        updated_at = excluded.updated_at
    `).run(
      input.sourceEntityId,
      input.recordingId || input.sourceEntityId,
      input.title,
      input.artist,
      input.album ?? '',
      input.bpm,
      input.bpmConfidence,
      input.keyName,
      input.camelotKey,
      input.keyConfidence,
      input.dynamicRangeDb ?? null,
      now,
    );
    this.cachedSemanticLookup = null;
    this.cachedOverviewAtMs = 0;
    if (!input.silent) {
      this.onMutated?.();
      this.emitChanged(true);
    }
  }

  getPendingSemanticCount(): number {
    const bundle = this.resolveAcousticBundle();
    const indexed = bundle?.trackCount ?? 0;
    if (indexed <= 0) return 0;
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM track_music_analysis WHERE semantic_tags_json != \'[]\'').get() as { c: number } | undefined;
    const tagged = Number(row?.c ?? 0);
    return Math.max(0, indexed - tagged);
  }

  /**
   * 后台自动流水线（第 7 步）专用：若 CLAP 声学向量比已打标曲目多，自动跑完一键盘活并等待结束；
   * 已全部同步时零耗时跳过，不重复计算。
   */
  async runSemanticTaggingForPipeline(): Promise<{ taggedCount: number; skipped: boolean; summary: string }> {
    const pending = this.getPendingSemanticCount();
    if (pending <= 0) {
      return { taggedCount: 0, skipped: true, summary: '声学语义标签已与最新向量同步' };
    }
    if (this.job.status === 'running') {
      return { taggedCount: 0, skipped: true, summary: '已有语义分析任务正在运行' };
    }
    const bundle = this.resolveAcousticBundle();
    if (!bundle || bundle.trackCount === 0) {
      return { taggedCount: 0, skipped: true, summary: '尚未检测到声学索引库' };
    }
    this.stopRequested = false;
    this.cachedOverviewBase = this.getOverview();
    this.job = {
      kind: 'semantic',
      status: 'running',
      processed: 0,
      total: bundle.trackCount,
      succeeded: 0,
      failed: 0,
      stageText: '自动流水线 · 正在为新增声学向量同步语义标签…',
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.emitChanged(true);
    await this.runSemanticTaggingAsync(bundle);
    const ok = this.job.status === 'completed';
    return {
      taggedCount: this.job.succeeded,
      skipped: !ok && this.job.succeeded === 0,
      summary: this.job.stageText,
    };
  }

  /**
   * 高速只读内存视图，供本地分类推荐频道、今日私藏（Daily35）和智能搜索歌单直接消费。
   * 仅缓存轻量标量与标签数组，语义打标或 K 歌回写后自动失效重建。
   */
  getSemanticInsightLookup(): SemanticInsightLookup {
    if (this.cachedSemanticLookup) return this.cachedSemanticLookup;
    const bySourceId = new Map<string, TrackSemanticInsightLite>();
    const byRecordingId = new Map<string, TrackSemanticInsightLite>();
    try {
      const rows = this.db.prepare(`
        SELECT source_entity_id, recording_id, vocal_type, semantic_tags_json, dynamic_range_db, bpm, key_name
        FROM track_music_analysis
      `).all() as Array<{
        source_entity_id: string;
        recording_id: string;
        vocal_type: string | null;
        semantic_tags_json: string | null;
        dynamic_range_db: number | null;
        bpm: number | null;
        key_name: string | null;
      }>;
      for (const r of rows) {
        let semanticTags: string[] = [];
        if (r.semantic_tags_json && r.semantic_tags_json.length > 2) {
          try {
            const parsed = JSON.parse(r.semantic_tags_json);
            if (Array.isArray(parsed)) {
              semanticTags = parsed.filter((x): x is string => typeof x === 'string');
            }
          } catch { /* ignore */ }
        }
        const entry: TrackSemanticInsightLite = {
          sourceEntityId: r.source_entity_id,
          recordingId: r.recording_id,
          vocalType: r.vocal_type || 'unknown',
          semanticTags,
          dynamicRangeDb: r.dynamic_range_db === null || r.dynamic_range_db === undefined ? null : Number(r.dynamic_range_db),
          bpm: r.bpm === null || r.bpm === undefined ? null : Number(r.bpm),
          keyName: typeof r.key_name === 'string' && r.key_name.length > 0 ? r.key_name : null,
        };
        bySourceId.set(entry.sourceEntityId, entry);
        if (entry.recordingId && !byRecordingId.has(entry.recordingId)) {
          byRecordingId.set(entry.recordingId, entry);
        }
      }
    } catch { /* ignore read errors */ }
    this.cachedSemanticLookup = { bySourceId, byRecordingId };
    return this.cachedSemanticLookup;
  }

  async startSemanticTagging(): Promise<MusicAnalysisOverview> {
    if (this.job.status === 'running') return this.getOverview();
    const bundle = this.resolveAcousticBundle();
    if (!bundle) {
      this.job = {
        kind: 'semantic',
        status: 'failed',
        processed: 0,
        total: 0,
        succeeded: 0,
        failed: 0,
        stageText: '未找到已建库的 CLAP 声学索引，请先完成一次声学索引构建',
        error: 'CLAP 声学索引不存在',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      this.emitChanged();
      return this.getOverview();
    }

    this.cachedOverviewBase = this.getOverview();
    this.stopRequested = false;
    this.job = {
      kind: 'semantic',
      status: 'running',
      processed: 0,
      total: bundle.trackCount,
      succeeded: 0,
      failed: 0,
      stageText: '正在编码 CLAP 语义原型向量 (0/13)…',
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.emitChanged(false);

    void this.runSemanticTaggingAsync(bundle);
    return { ...this.cachedOverviewBase, job: { ...this.job } };
  }

  private async runSemanticTaggingAsync(bundle: { sqlitePath: string; binPath: string; dim: number; trackCount: number }): Promise<void> {
    try {
      // Step 1: Encode text prototypes once via CLAP Text Tower (if available)
      const protoVectors: number[][] = [];
      const protoTags: string[] = [];
      const protoThresholds: number[] = [];

      if (this.encodeTextPrompt && bundle.binPath && statSync(bundle.binPath).size === bundle.trackCount * bundle.dim * 2) {
        let encodedIdx = 0;
        for (const p of MUSIC_ANALYSIS_PROTOTYPES) {
          if (this.stopRequested) break;
          encodedIdx += 1;
          this.job.stageText = `正在编码 CLAP 语义原型向量 (${encodedIdx}/${MUSIC_ANALYSIS_PROTOTYPES.length} · ${p.label})…`;
          this.lastProgressEmitMs = 0;
          this.emitChanged(false);
          try {
            const vec = await Promise.race([
              this.encodeTextPrompt(p.promptEn),
              new Promise<null>((r) => setTimeout(() => r(null), 5000)),
            ]);
            if (vec && vec.length === bundle.dim) {
              // L2 normalize text prototype
              const arr = Array.from(vec);
              let norm = 0;
              for (const x of arr) norm += x * x;
              norm = Math.sqrt(norm) || 1;
              protoVectors.push(arr.map((x) => x / norm));
              protoTags.push(p.tag);
              protoThresholds.push(p.threshold);
            }
          } catch { /* skip failed prompt */ }
        }
      }

      // Step 2: Run off-thread Worker dot-product over all FP16 audio embeddings
      const clapTagsByRow = new Map<number, string[]>();
      if (protoVectors.length > 0 && !this.stopRequested) {
        this.job.stageText = `正在零重算扫描 ${bundle.trackCount.toLocaleString()} 首 CLAP 声学向量（${protoVectors.length} 维语义标签）…`;
        this.emitChanged();

        await new Promise<void>((resolve, reject) => {
          const worker = new Worker(CLAP_TAG_WORKER_CODE, {
            eval: true,
            workerData: {
              binPath: bundle.binPath,
              dim: bundle.dim,
              trackCount: bundle.trackCount,
              protoVectors,
              protoTags,
              protoThresholds,
            },
          });
          this.activeWorker = worker;
          worker.on('message', (msg: { type: string; processed?: number; matches?: Array<[number, string[]]> }) => {
            if (msg.type === 'chunk') {
              if (Array.isArray(msg.matches)) {
                for (const [rowIdx, tags] of msg.matches) {
                  clapTagsByRow.set(rowIdx, tags);
                }
              }
              this.job.processed = Math.min(bundle.trackCount, Math.floor((msg.processed ?? 0) * 0.5));
              this.emitChanged();
            } else if (msg.type === 'done') {
              this.activeWorker = null;
              resolve();
            }
          });
          worker.on('error', (err) => {
            this.activeWorker = null;
            reject(err);
          });
          worker.on('exit', (code) => {
            this.activeWorker = null;
            if (code !== 0 && !this.stopRequested) {
              reject(new Error(`CLAP 语义 Worker 异常退出 (${code})`));
            } else {
              resolve();
            }
          });
        });
      }

      if (this.stopRequested) {
        this.job.status = 'stopped';
        this.job.stageText = '已手动停止语义打标';
        this.job.finishedAt = new Date().toISOString();
        this.emitChanged();
        return;
      }

      // Step 3: Cooperative time-sliced projection from acoustic_tracks -> music-analysis.v1.sqlite
      this.job.stageText = '正在写入可检索的声学标签索引…';
      this.emitChanged();

      const srcDb = new DatabaseSync(bundle.sqlitePath, { readOnly: true });
      const upsertRow = this.db.prepare(`
        INSERT INTO track_music_analysis (
          source_entity_id, recording_id, title, artist, album, primary_genre,
          vocal_type, semantic_tags_json, mood_tags_json, dynamic_range_db, loudness_lufs, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_entity_id) DO UPDATE SET
          title = excluded.title,
          artist = excluded.artist,
          album = excluded.album,
          primary_genre = excluded.primary_genre,
          vocal_type = excluded.vocal_type,
          semantic_tags_json = excluded.semantic_tags_json,
          mood_tags_json = excluded.mood_tags_json,
          dynamic_range_db = excluded.dynamic_range_db,
          loudness_lufs = excluded.loudness_lufs,
          updated_at = excluded.updated_at
      `);
      const clearTags = this.db.prepare('DELETE FROM track_semantic_tag_index WHERE source_entity_id = ?');
      const insertTag = this.db.prepare('INSERT OR IGNORE INTO track_semantic_tag_index(source_entity_id, tag) VALUES (?, ?)');

      const nowIso = new Date().toISOString();
      const BATCH = 1500;
      let offset = 0;
      let totalDone = 0;

      try {
        while (!this.stopRequested) {
          const rows = srcDb.prepare(`
            SELECT row_index, source_entity_id, recording_id, title, artists_json, album,
                   primary_genre, vocal_type, mood_tags_json, dynamic_range_db, loudness_lufs,
                   vocal_ratio, onset_density
            FROM acoustic_tracks
            ORDER BY row_index ASC
            LIMIT ? OFFSET ?
          `).all(BATCH, offset) as Array<Record<string, unknown>>;

          if (rows.length === 0) break;

          this.db.exec('BEGIN IMMEDIATE');
          try {
            for (const r of rows) {
              const rowIdx = Number(r.row_index);
              const srcId = String(r.source_entity_id);
              const title = String(r.title ?? '');
              const album = String(r.album ?? '');
              let artist = '未知艺人';
              try {
                const arr = JSON.parse(String(r.artists_json ?? '[]')) as string[];
                if (Array.isArray(arr) && arr.length > 0) artist = arr.join(' / ');
              } catch { /* ignore */ }
              const vocalType = String(r.vocal_type ?? 'unknown');
              let moodTags: string[] = [];
              try {
                const parsed = JSON.parse(String(r.mood_tags_json ?? '[]'));
                if (Array.isArray(parsed)) moodTags = parsed.filter((x): x is string => typeof x === 'string');
              } catch { /* ignore */ }

              const semanticSet = new Set<string>(clapTagsByRow.get(rowIdx) ?? []);
              // Add high-confidence physical/metadata cues calibrated to real audio_features.v1.sqlite scales:
              // onset_density in [0..0.30] (p10=0.072, p50=0.124, p90=0.157); dynamic_range_db (p50=10.7, p90=17.0)
              const dr = Number(r.dynamic_range_db ?? 0);
              const vr = Number(r.vocal_ratio ?? 0);
              const od = Number(r.onset_density ?? 0);
              if (/\b(?:live|concert|unplugged)\b|现场|演唱会|音乐会/iu.test(`${title} ${album}`)) {
                semanticSet.add('live_concert');
              }
              if (dr >= 15.5) {
                semanticSet.add('studio_hifi');
              }
              if (vr >= 0.65 && dr >= 13.5) {
                semanticSet.add('audiophile_vocal');
              }
              if (od >= 0.168) {
                semanticSet.add('upbeat_groove');
              } else if (od > 0 && od <= 0.072 && dr >= 9.0) {
                semanticSet.add('late_night');
              }

              const semanticList = [...semanticSet];
              upsertRow.run(
                srcId,
                String(r.recording_id ?? srcId),
                title,
                artist,
                album,
                String(r.primary_genre ?? ''),
                vocalType,
                JSON.stringify(semanticList),
                JSON.stringify(moodTags),
                r.dynamic_range_db === null ? null : Number(r.dynamic_range_db),
                r.loudness_lufs === null ? null : Number(r.loudness_lufs),
                nowIso,
              );

              clearTags.run(srcId);
              for (const tag of semanticList) insertTag.run(srcId, tag);
              if (VOCAL_LABELS[vocalType]) insertTag.run(srcId, vocalType);
              totalDone += 1;
            }
            this.db.exec('COMMIT');
          } catch (batchErr) {
            try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw batchErr;
          }

          offset += rows.length;
          this.job.processed = Math.min(bundle.trackCount, Math.floor(bundle.trackCount * 0.5) + Math.floor(totalDone * 0.5));
          this.job.succeeded = totalDone;
          this.emitChanged();
          await yieldTick();
        }
      } finally {
        srcDb.close();
      }

      this.cachedSemanticLookup = null;
      this.cachedAcousticRelPaths = null;
      this.onMutated?.();
      this.job.status = this.stopRequested ? 'stopped' : 'completed';
      this.job.processed = this.stopRequested ? this.job.processed : bundle.trackCount;
      this.job.succeeded = totalDone;
      this.job.stageText = this.stopRequested
        ? `已停止（已完成 ${totalDone.toLocaleString()} 首）`
        : `已完成 ${totalDone.toLocaleString()} 首声学语义打标`;
      this.job.finishedAt = new Date().toISOString();
      this.emitChanged(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn?.('music analysis semantic tagging failed', { error: msg });
      this.job.status = 'failed';
      this.job.error = msg;
      this.job.stageText = `语义打标失败: ${msg}`;
      this.job.finishedAt = new Date().toISOString();
      this.emitChanged();
    }
  }

  async startTheoryScan(req: MusicAnalysisStartTheoryRequest = {}): Promise<MusicAnalysisOverview> {
    if (this.job.status === 'running') return this.getOverview();
    if (!this.karaokeEngine?.isAvailable() || !this.ffmpegPath) {
      this.job = {
        kind: 'theory',
        status: 'failed',
        processed: 0,
        total: 0,
        succeeded: 0,
        failed: 0,
        stageText: '缺少原生分析引擎或 ffmpeg，无法扫描 BPM/调性',
        error: '缺少分析依赖',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      this.emitChanged();
      return this.getOverview();
    }
    if (!this.collectionDbPath || !existsSync(this.collectionDbPath)) {
      throw new Error('本地曲库数据库不可用');
    }

    const limit = Math.max(1, Math.min(20000, Math.round(req.limit ?? 300)));
    this.cachedOverviewBase = this.getOverview();
    this.stopRequested = false;
    this.job = {
      kind: 'theory',
      status: 'running',
      processed: 0,
      total: limit,
      succeeded: 0,
      failed: 0,
      stageText: '正在挑选待分析曲目（优先红心珍藏）…',
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.emitChanged();

    void this.runTheoryScanAsync(limit, req.prioritizeHearted !== false);
    return this.getOverview();
  }

  private async runTheoryScanAsync(limit: number, prioritizeHearted: boolean): Promise<void> {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'mousa-theory-'));
    try {
      const heartedIds = prioritizeHearted && this.getHeartedSourceEntityIds
        ? await this.getHeartedSourceEntityIds().catch(() => new Set<string>())
        : new Set<string>();

      const alreadyAnalyzed = new Set<string>(
        (this.db.prepare('SELECT source_entity_id FROM track_music_analysis WHERE bpm IS NOT NULL').all() as Array<{ source_entity_id: string }>).map(
          (r) => r.source_entity_id,
        ),
      );

      const colDb = new DatabaseSync(this.collectionDbPath!, { readOnly: true });
      const candidates: Array<{
        id: string;
        absPath: string;
        title: string;
        artist: string;
        album: string;
        cueStartSec: number | null;
        cueDurSec: number | null;
      }> = [];

      try {
        const rows = colDb.prepare(`
          SELECT t.id, t.data AS track_data, a.relative, s.data AS source_root_data
          FROM local_catalog_tracks t
          JOIN local_catalog_assets a ON a.id = t.asset_id
          LEFT JOIN local_catalog_roots lcr ON lcr.id = a.root_id
          LEFT JOIN source_roots s ON s.id = COALESCE(lcr.source_root_id, a.source_root_id)
          LIMIT ?
        `).all(limit * 4) as Array<{ id: string; track_data: string; relative: string | null; source_root_data: string | null }>;

        const heartedBucket: typeof candidates = [];
        const normalBucket: typeof candidates = [];

        for (const r of rows) {
          if (alreadyAnalyzed.has(r.id) || !r.relative || !r.source_root_data) continue;
          const rootObj = JSON.parse(r.source_root_data) as { absolutePath?: string; path?: string };
          const absPath = path.join(rootObj.absolutePath ?? rootObj.path ?? '', r.relative);
          const trackObj = JSON.parse(r.track_data) as {
            title?: string;
            artists?: string[];
            album?: string;
            segment?: { startFrame?: number; endFrame?: number | null; timebaseHz?: number } | null;
          };
          let cueStartSec: number | null = null;
          let cueDurSec: number | null = null;
          if (trackObj.segment && typeof trackObj.segment.startFrame === 'number' && typeof trackObj.segment.timebaseHz === 'number' && trackObj.segment.timebaseHz > 0) {
            cueStartSec = Math.max(0, trackObj.segment.startFrame / trackObj.segment.timebaseHz);
            if (typeof trackObj.segment.endFrame === 'number' && trackObj.segment.endFrame > trackObj.segment.startFrame) {
              cueDurSec = (trackObj.segment.endFrame - trackObj.segment.startFrame) / trackObj.segment.timebaseHz;
            }
          }
          const item = {
            id: r.id,
            absPath,
            title: trackObj.title || path.basename(r.relative, path.extname(r.relative)),
            artist: Array.isArray(trackObj.artists) && trackObj.artists.length ? trackObj.artists.join(' / ') : '未知艺人',
            album: trackObj.album || '',
            cueStartSec,
            cueDurSec,
          };
          if (heartedIds.has(r.id)) heartedBucket.push(item);
          else normalBucket.push(item);
        }
        candidates.push(...heartedBucket, ...normalBucket);
        candidates.splice(limit);
      } finally {
        colDb.close();
      }

      this.job.total = candidates.length;
      if (candidates.length === 0) {
        this.job.status = 'completed';
        this.job.stageText = '当前曲库均已完成 BPM 与调性分析';
        this.job.finishedAt = new Date().toISOString();
        this.emitChanged();
        return;
      }

      const sliceWav = path.join(tmpDir, 'slice.wav');
      for (const item of candidates) {
        if (this.stopRequested) break;
        this.job.stageText = `分析调性与 BPM：${item.title} (${this.job.processed + 1}/${candidates.length})`;
        this.emitChanged();

        try {
          if (!existsSync(item.absPath)) throw new Error('文件未挂载');
          const startSec = item.cueStartSec !== null ? item.cueStartSec + 10 : 20;
          const durSec = item.cueDurSec !== null ? Math.min(55, Math.max(15, item.cueDurSec - 10)) : 55;
          await execAsync(this.ffmpegPath!, [
            '-y', '-nostdin',
            '-ss', startSec.toFixed(2),
            '-i', item.absPath,
            '-t', durSec.toFixed(2),
            '-vn', '-ac', '1', '-ar', '22050', '-c:a', 'pcm_s16le',
            sliceWav,
          ], 25_000);

          const res = await this.karaokeEngine!.analyzeWav(sliceWav, 64);
          if (res?.ok) {
            this.upsertTheoryInsight({
              sourceEntityId: item.id,
              title: item.title,
              artist: item.artist,
              album: item.album,
              bpm: res.bpm > 0 ? res.bpm : null,
              bpmConfidence: res.bpmConfidence,
              keyName: res.keyName || null,
              camelotKey: res.camelotKey || null,
              keyConfidence: res.keyConfidence,
              dynamicRangeDb: res.dynamicRangeDb,
              silent: true,
            });
            this.job.succeeded += 1;
          } else {
            this.job.failed += 1;
          }
        } catch {
          this.job.failed += 1;
        }

        this.job.processed += 1;
        this.emitChanged();
        await yieldTick();
      }

      this.job.status = this.stopRequested ? 'stopped' : 'completed';
      this.job.stageText = this.stopRequested
        ? `已停止（已完成 ${this.job.succeeded} 首）`
        : `完成 ${this.job.succeeded} 首 BPM/调性分析`;
      this.job.finishedAt = new Date().toISOString();
      this.emitChanged(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.job.status = 'failed';
      this.job.error = msg;
      this.job.stageText = `BPM/调性扫描失败: ${msg}`;
      this.job.finishedAt = new Date().toISOString();
      this.emitChanged(true);
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async stopJob(): Promise<MusicAnalysisOverview> {
    this.stopRequested = true;
    if (this.activeWorker) {
      try { await this.activeWorker.terminate(); } catch { /* ignore */ }
      this.activeWorker = null;
    }
    if (this.job.status === 'running') {
      this.job.stageText = '正在安全停止分析任务…';
      this.emitChanged();
    }
    return this.getOverview();
  }

  queryTracks(req: MusicAnalysisQueryRequest = {}): MusicAnalysisQueryResult {
    const limit = Math.max(1, Math.min(200, Math.round(req.limit ?? 50)));
    const offset = Math.max(0, Math.round(req.offset ?? 0));
    const where: string[] = [];
    const args: Array<string | number> = [];

    let joinSql = '';
    if (req.tag) {
      joinSql = 'JOIN track_semantic_tag_index tsti ON tsti.source_entity_id = t.source_entity_id';
      where.push('tsti.tag = ?');
      args.push(req.tag);
    }
    if (req.vocalType) {
      where.push('t.vocal_type = ?');
      args.push(req.vocalType);
    }
    if (req.bpmMin !== undefined) {
      where.push('t.bpm IS NOT NULL AND t.bpm >= ?');
      args.push(req.bpmMin);
    }
    if (req.bpmMax !== undefined) {
      where.push('t.bpm IS NOT NULL AND t.bpm <= ?');
      args.push(req.bpmMax);
    }
    if (req.keyName) {
      where.push('t.key_name = ?');
      args.push(req.keyName);
    }
    if (req.minDynamicRangeDb !== undefined) {
      where.push('t.dynamic_range_db IS NOT NULL AND t.dynamic_range_db >= ?');
      args.push(req.minDynamicRangeDb);
    }
    if (req.query?.trim()) {
      const q = `%${req.query.trim().toLowerCase()}%`;
      where.push('(LOWER(t.title) LIKE ? OR LOWER(t.artist) LIKE ? OR LOWER(t.album) LIKE ?)');
      args.push(q, q, q);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM track_music_analysis t ${joinSql} ${whereSql}`)
      .get(...args) as { total: number } | undefined;
    const total = Number(countRow?.total ?? 0);

    const orderSql =
      'ORDER BY (t.bpm IS NOT NULL) DESC, CASE WHEN t.dynamic_range_db IS NOT NULL AND t.dynamic_range_db < 35 THEN t.dynamic_range_db ELSE 0 END DESC, t.updated_at DESC';

    const rows = this.db
      .prepare(`
        SELECT t.* FROM track_music_analysis t ${joinSql} ${whereSql}
        ${orderSql}
        LIMIT ? OFFSET ?
      `)
      .all(...args, limit, offset) as Array<Record<string, unknown>>;

    const items: MusicAnalysisTrackInsight[] = rows.map((r) => this.enrichWithActiveCatalog(this.rowToInsight(r)));
    return {
      items,
      total,
      limit,
      offset,
      hasMore: offset + items.length < total,
    };
  }

  private getAcousticTrackMeta(): ReadonlyMap<string, {
    localTrackId: string | null;
    relativePath: string | null;
    isCueSegment: boolean;
    cueStartFrame: number | null;
    cueEndFrame: number | null;
    cueTimebaseHz: number | null;
  }> {
    const bundle = this.resolveAcousticBundle();
    if (!bundle) return new Map();
    if (this.cachedAcousticTrackMeta?.sqlitePath === bundle.sqlitePath) {
      return this.cachedAcousticTrackMeta.bySourceId;
    }
    const bySourceId = new Map<string, {
      localTrackId: string | null;
      relativePath: string | null;
      isCueSegment: boolean;
      cueStartFrame: number | null;
      cueEndFrame: number | null;
      cueTimebaseHz: number | null;
    }>();
    let srcDb: DatabaseSync | undefined;
    try {
      srcDb = new DatabaseSync(bundle.sqlitePath, { readOnly: true });
      const rows = srcDb
        .prepare('SELECT source_entity_id, local_track_id, relative_path, is_cue_segment, cue_start_frame, cue_end_frame, cue_timebase_hz FROM acoustic_tracks')
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const sid = typeof r.source_entity_id === 'string' ? r.source_entity_id : '';
        if (!sid) continue;
        bySourceId.set(sid, {
          localTrackId: typeof r.local_track_id === 'string' && r.local_track_id ? r.local_track_id : null,
          relativePath: typeof r.relative_path === 'string' && r.relative_path ? r.relative_path : null,
          isCueSegment: Number(r.is_cue_segment ?? 0) === 1,
          cueStartFrame: typeof r.cue_start_frame === 'number' ? r.cue_start_frame : null,
          cueEndFrame: typeof r.cue_end_frame === 'number' ? r.cue_end_frame : null,
          cueTimebaseHz: typeof r.cue_timebase_hz === 'number' ? r.cue_timebase_hz : null,
        });
      }
      this.cachedAcousticTrackMeta = { sqlitePath: bundle.sqlitePath, bySourceId };
    } catch {
      return new Map();
    } finally {
      try { srcDb?.close(); } catch { /* ignore */ }
    }
    return bySourceId;
  }

  private getActiveCatalogIndex(): {
    byTrackId: ReadonlyMap<string, { trackId: string; assetId: string; rootId: string; relative: string; isCueSegment: boolean }>;
    byRelAndSeg: ReadonlyMap<string, ReadonlyArray<{ trackId: string; assetId: string; rootId: string; relative: string; isCueSegment: boolean }>>;
  } | null {
    const dbPath = this.collectionDbPath;
    if (!dbPath || !existsSync(dbPath)) return null;
    const now = Date.now();
    if (this.cachedActiveCatalogIndex && this.cachedActiveCatalogIndex.dbPath === dbPath && now - this.cachedActiveCatalogIndex.checkedAtMs < 5_000) {
      return this.cachedActiveCatalogIndex;
    }
    let mtimeKey = '';
    try {
      const st = statSync(dbPath);
      let walMtime = 0;
      try { walMtime = statSync(`${dbPath}-wal`).mtimeMs; } catch { /* no wal */ }
      mtimeKey = `${st.size}:${st.mtimeMs}:${walMtime}`;
    } catch {
      return null;
    }
    if (this.cachedActiveCatalogIndex && this.cachedActiveCatalogIndex.dbPath === dbPath && this.cachedActiveCatalogIndex.mtimeKey === mtimeKey) {
      this.cachedActiveCatalogIndex.checkedAtMs = now;
      return this.cachedActiveCatalogIndex;
    }
    const byTrackId = new Map<string, { trackId: string; assetId: string; rootId: string; relative: string; isCueSegment: boolean }>();
    const byRelAndSeg = new Map<string, Array<{ trackId: string; assetId: string; rootId: string; relative: string; isCueSegment: boolean }>>();
    let colDb: DatabaseSync | undefined;
    try {
      colDb = new DatabaseSync(dbPath, { readOnly: true });
      colDb.exec('PRAGMA busy_timeout = 1000;');
      const rows = colDb.prepare(`
        SELECT t.id AS track_id, t.asset_id AS asset_id, t.data AS track_data, a.root_id AS root_id, a.relative AS relative
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
      `).all() as Array<{ track_id?: string; asset_id?: string; track_data?: string; root_id?: string; relative?: string }>;
      for (const r of rows) {
        const trackId = typeof r.track_id === 'string' ? r.track_id : '';
        const assetId = typeof r.asset_id === 'string' ? r.asset_id : '';
        const rootId = typeof r.root_id === 'string' ? r.root_id : '';
        const relative = typeof r.relative === 'string' ? r.relative : '';
        if (!trackId || !assetId || !rootId || !relative) continue;
        let segKey = 'full';
        let isCueSegment = false;
        if (typeof r.track_data === 'string' && r.track_data.includes('"segment"') && !r.track_data.includes('"segment":null')) {
          try {
            const parsed = JSON.parse(r.track_data) as {
              segment?: { startFrame?: number | string | null; endFrame?: number | string | null; timebaseHz?: number | null } | null;
            };
            if (parsed.segment && parsed.segment.startFrame !== undefined && parsed.segment.startFrame !== null) {
              isCueSegment = true;
              segKey = `seg:${parsed.segment.startFrame}:${parsed.segment.endFrame ?? ''}:${parsed.segment.timebaseHz ?? ''}`;
            }
          } catch { /* ignore malformed segment json */ }
        }
        const entry = { trackId, assetId, rootId, relative, isCueSegment };
        byTrackId.set(trackId, entry);
        const relKey = `${relative.normalize('NFC')}\0${segKey}`;
        let list = byRelAndSeg.get(relKey);
        if (!list) {
          list = [];
          byRelAndSeg.set(relKey, list);
        }
        list.push(entry);
      }
      this.cachedActiveCatalogIndex = { dbPath, mtimeKey, checkedAtMs: now, byTrackId, byRelAndSeg };
      return this.cachedActiveCatalogIndex;
    } catch {
      return null;
    } finally {
      try { colDb?.close(); } catch { /* ignore */ }
    }
  }

  /** 将分析库 sourceEntityId 精准解析为当前现役本地曲目身份；跨库重建按唯一相对路径与分段边界对齐，不唯一时不按歌名猜测。 */
  private enrichWithActiveCatalog(insight: MusicAnalysisTrackInsight): MusicAnalysisTrackInsight {
    const active = this.getActiveCatalogIndex();
    const meta = this.getAcousticTrackMeta().get(insight.sourceEntityId);
    const isCueSegment = meta?.isCueSegment ?? insight.sourceEntityId.startsWith('cue:');
    if (!active) {
      return { ...insight, isCueSegment };
    }
    const direct = active.byTrackId.get(insight.sourceEntityId)
      ?? (!isCueSegment && meta?.localTrackId ? active.byTrackId.get(meta.localTrackId) : undefined);
    if (direct) {
      return {
        ...insight,
        resolvedLocalTrackId: direct.trackId,
        resolvedRootId: direct.rootId,
        resolvedAssetId: direct.assetId,
        resolvedRelativePath: direct.relative,
        isCueSegment: direct.isCueSegment,
        playable: true,
      };
    }
    if (meta?.relativePath) {
      const segKey = isCueSegment
        ? `seg:${meta.cueStartFrame ?? ''}:${meta.cueEndFrame ?? ''}:${meta.cueTimebaseHz ?? ''}`
        : 'full';
      const candidates = active.byRelAndSeg.get(`${meta.relativePath.normalize('NFC')}\0${segKey}`);
      if (candidates && candidates.length === 1) {
        const hit = candidates[0]!;
        return {
          ...insight,
          resolvedLocalTrackId: hit.trackId,
          resolvedRootId: hit.rootId,
          resolvedAssetId: hit.assetId,
          resolvedRelativePath: hit.relative,
          isCueSegment: hit.isCueSegment,
          playable: true,
        };
      }
    }
    return {
      ...insight,
      resolvedLocalTrackId: null,
      resolvedRootId: null,
      resolvedAssetId: null,
      resolvedRelativePath: meta?.relativePath ?? null,
      isCueSegment,
      playable: false,
    };
  }

  private getAcousticRelativePaths(): ReadonlyMap<string, string> {
    const bundle = this.resolveAcousticBundle();
    if (!bundle) return new Map();
    if (this.cachedAcousticRelPaths?.sqlitePath === bundle.sqlitePath) {
      return this.cachedAcousticRelPaths.bySourceId;
    }
    const bySourceId = new Map<string, string>();
    let srcDb: DatabaseSync | undefined;
    try {
      srcDb = new DatabaseSync(bundle.sqlitePath, { readOnly: true });
      const rows = srcDb
        .prepare('SELECT source_entity_id, relative_path FROM acoustic_tracks WHERE relative_path IS NOT NULL AND is_cue_segment = 0')
        .all() as Array<{ source_entity_id?: string; relative_path?: string }>;
      for (const r of rows) {
        if (typeof r.source_entity_id === 'string' && r.source_entity_id && typeof r.relative_path === 'string' && r.relative_path) {
          bySourceId.set(r.source_entity_id, r.relative_path);
        }
      }
      this.cachedAcousticRelPaths = { sqlitePath: bundle.sqlitePath, bySourceId };
    } catch {
      return new Map();
    } finally {
      try { srcDb?.close(); } catch { /* ignore */ }
    }
    return bySourceId;
  }

  getTrackIdsForSemanticTag(tag: string): ReadonlySet<string> {
    const clean = tag.trim();
    if (!clean) return new Set();
    const rows = this.db
      .prepare('SELECT source_entity_id FROM track_semantic_tag_index WHERE tag = ?')
      .all(clean) as Array<{ source_entity_id: string }>;
    return new Set(rows.map((r) => String(r.source_entity_id)));
  }

  /**
   * 返回某声学标签对应的两套精确匹配键：
   * - sourceEntityIds：同机直连 UUID 精确命中；
   * - relativePaths：跨机迁移声学索引（如 M5 Ultra → M2 Max 重建曲库 UUID 后）按原始相对路径 NFC 精确对齐。
   */
  getSemanticTagMatchCriteria(tag: string): {
    sourceEntityIds: ReadonlySet<string>;
    relativePaths: ReadonlySet<string>;
  } {
    const sourceEntityIds = this.getTrackIdsForSemanticTag(tag);
    const relativePaths = new Set<string>();
    if (sourceEntityIds.size > 0) {
      const relMap = this.getAcousticRelativePaths();
      if (relMap.size > 0) {
        for (const sid of sourceEntityIds) {
          const rel = relMap.get(sid);
          if (!rel) continue;
          relativePaths.add(rel);
          const nfc = rel.normalize('NFC');
          if (nfc !== rel) relativePaths.add(nfc);
        }
      }
    }
    return { sourceEntityIds, relativePaths };
  }

  getTrackInsight(req: { sourceEntityId?: string; recordingId?: string }): MusicAnalysisTrackInsight | null {
    const row = req.sourceEntityId
      ? (this.db.prepare('SELECT * FROM track_music_analysis WHERE source_entity_id = ? LIMIT 1').get(req.sourceEntityId) as Record<string, unknown> | undefined)
      : req.recordingId
        ? (this.db.prepare('SELECT * FROM track_music_analysis WHERE recording_id = ? LIMIT 1').get(req.recordingId) as Record<string, unknown> | undefined)
        : undefined;
    return row ? this.enrichWithActiveCatalog(this.rowToInsight(row)) : null;
  }

  private rowToInsight(r: Record<string, unknown>): MusicAnalysisTrackInsight {
    const parseArr = (raw: unknown): string[] => {
      try {
        const v = JSON.parse(String(raw ?? '[]'));
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        return [];
      }
    };
    return {
      sourceEntityId: String(r.source_entity_id),
      recordingId: String(r.recording_id),
      title: String(r.title),
      artist: String(r.artist),
      album: String(r.album ?? ''),
      primaryGenre: String(r.primary_genre ?? ''),
      vocalType: String(r.vocal_type ?? 'unknown'),
      semanticTags: parseArr(r.semantic_tags_json),
      moodTags: parseArr(r.mood_tags_json),
      bpm: r.bpm === null || r.bpm === undefined ? null : Number(r.bpm),
      bpmConfidence: r.bpm_confidence === null || r.bpm_confidence === undefined ? null : Number(r.bpm_confidence),
      keyName: typeof r.key_name === 'string' && r.key_name.length > 0 ? r.key_name : null,
      camelotKey: typeof r.camelot_key === 'string' && r.camelot_key.length > 0 ? r.camelot_key : null,
      keyConfidence: r.key_confidence === null || r.key_confidence === undefined ? null : Number(r.key_confidence),
      dynamicRangeDb: r.dynamic_range_db === null || r.dynamic_range_db === undefined ? null : Number(r.dynamic_range_db),
      loudnessLufs: r.loudness_lufs === null || r.loudness_lufs === undefined ? null : Number(r.loudness_lufs),
      updatedAt: String(r.updated_at),
    };
  }

  async close(): Promise<void> {
    await this.stopJob();
    try { this.db.close(); } catch { /* ignore */ }
  }
}
