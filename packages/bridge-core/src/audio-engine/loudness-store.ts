import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AudioDspConfig, AudioLoudnessStatus } from '@music-bridge/contracts';
import type { AudioEngineProcess } from './engine-process.js';

export interface TrackLoudnessRecord {
  trackKey: string;
  albumKey: string;
  relativePath?: string | null;
  fileSignature: string;
  integratedLufs: number;
  truePeakDbtp: number;
  sampleRateHz: number;
  durationMs: number;
  analyzedAt: string;
  /** Compact 0.1 LU sparse histogram of 400 ms EBU R128 blocks above -70 LUFS: [lufsTenths, count]. */
  blockHistogram?: Array<[number, number]> | null;
}

export interface AlbumLoudnessSummary {
  albumKey: string;
  trackCount: number;
  integratedLufs: number;
  truePeakDbtp: number;
}

export interface LoudnessScanCandidate {
  trackKey: string;
  albumKey: string;
  relativePath?: string;
  title: string;
  filePath: string;
  fileSignature: string;
  startMs?: number;
  endMs?: number;
}

export interface PortableLoudnessEntry {
  albumKey: string;
  integratedLufs: number;
  truePeakDbtp: number;
  sampleRateHz: number;
  durationMs: number;
  analyzedAt: string;
  fileSignature?: string;
  blockHistogram?: Array<[number, number]>;
}

export interface LoudnessImportResolution {
  trackKey?: string | undefined;
  albumKey?: string | undefined;
  fileSignature?: string | undefined;
}

function parseBlockHistogram(raw: unknown): Array<[number, number]> | null {
  if (!raw) return null;
  let arr: unknown = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const out: Array<[number, number]> = [];
  for (const item of arr) {
    if (
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'number' &&
      typeof item[1] === 'number' &&
      Number.isFinite(item[0]) &&
      Number.isFinite(item[1]) &&
      item[1] > 0
    ) {
      out.push([Math.round(item[0]), Math.round(item[1])]);
    }
  }
  return out.length > 0 ? out : null;
}

export function buildLoudnessAlbumKey(album: string, artistOrDir?: string): string {
  const cleanAlbum = album.trim().toLowerCase();
  const cleanScope = (artistOrDir ?? '').trim().toLowerCase();
  if (!cleanAlbum) return '';
  return cleanScope ? `album:${cleanAlbum}::${cleanScope}` : `album:${cleanAlbum}`;
}

export function computeEffectiveLevelingDb(params: {
  config: AudioDspConfig;
  track: TrackLoudnessRecord | null;
  album: AlbumLoudnessSummary | null;
  isNetease: boolean;
  preferAlbumMode: boolean;
}): number {
  const { config, track, album, isNetease, preferAlbumMode } = params;
  if (config.output.pureDirect || !config.volumeLeveling.enabled) return 0;

  const { mode, targetLufs, preventClipping, neteaseFallbackGainDb } = config.volumeLeveling;

  let measuredLufs: number | null = null;
  let peakDbtp: number | null = null;

  if (mode === 'album' && album) {
    measuredLufs = album.integratedLufs;
    peakDbtp = album.truePeakDbtp;
  } else if (mode === 'track' && track) {
    measuredLufs = track.integratedLufs;
    peakDbtp = track.truePeakDbtp;
  } else if (mode === 'auto') {
    if (preferAlbumMode && album) {
      measuredLufs = album.integratedLufs;
      peakDbtp = album.truePeakDbtp;
    } else if (track) {
      measuredLufs = track.integratedLufs;
      peakDbtp = track.truePeakDbtp;
    } else if (album) {
      measuredLufs = album.integratedLufs;
      peakDbtp = album.truePeakDbtp;
    }
  }

  if (measuredLufs === null || !Number.isFinite(measuredLufs)) {
    return isNetease ? Math.max(-18, Math.min(0, neteaseFallbackGainDb)) : 0;
  }

  if (measuredLufs <= -65) return 0;

  let gainDb = targetLufs - measuredLufs;
  if (preventClipping && peakDbtp !== null && Number.isFinite(peakDbtp)) {
    const maxSafeGainDb = -peakDbtp - 0.5;
    if (gainDb > maxSafeGainDb) {
      gainDb = maxSafeGainDb;
    }
  }
  return Math.round(Math.max(-24, Math.min(12, gainDb)) * 100) / 100;
}

export class AudioLoudnessStore {
  private readonly db: DatabaseSync;

  constructor(dataDirectory: string) {
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dataDirectory, 'audio-loudness.sqlite');
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS track_loudness (
        track_key TEXT PRIMARY KEY,
        album_key TEXT NOT NULL,
        relative_path TEXT,
        file_signature TEXT NOT NULL,
        integrated_lufs REAL NOT NULL,
        true_peak_dbtp REAL NOT NULL,
        sample_rate_hz INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        analyzed_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_track_loudness_album ON track_loudness(album_key);
    `);
    // Safe additive schema upgrade for existing DBs
    const cols = this.db.prepare(`PRAGMA table_info(track_loudness)`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'relative_path')) {
      this.db.exec(`ALTER TABLE track_loudness ADD COLUMN relative_path TEXT;`);
    }
    if (!cols.some((c) => c.name === 'block_histogram_json')) {
      this.db.exec(`ALTER TABLE track_loudness ADD COLUMN block_histogram_json TEXT;`);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_track_loudness_rel ON track_loudness(relative_path);`);
  }

  private mapRow(row: Record<string, unknown>): TrackLoudnessRecord {
    const hist = parseBlockHistogram(row.block_histogram_json);
    return {
      trackKey: String(row.track_key),
      albumKey: String(row.album_key),
      relativePath: typeof row.relative_path === 'string' ? row.relative_path : null,
      fileSignature: String(row.file_signature),
      integratedLufs: Number(row.integrated_lufs),
      truePeakDbtp: Number(row.true_peak_dbtp),
      sampleRateHz: Number(row.sample_rate_hz),
      durationMs: Number(row.duration_ms),
      analyzedAt: String(row.analyzed_at),
      ...(hist ? { blockHistogram: hist } : {}),
    };
  }

  getTrack(trackKey: string): TrackLoudnessRecord | null {
    const row = this.db
      .prepare(
        `SELECT track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at, block_histogram_json
         FROM track_loudness WHERE track_key = ?`,
      )
      .get(trackKey) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  getTrackByRelativePath(relativePath: string): TrackLoudnessRecord | null {
    const normalized = relativePath.normalize('NFC');
    const row = this.db
      .prepare(
        `SELECT track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at, block_histogram_json
         FROM track_loudness WHERE relative_path = ? LIMIT 1`,
      )
      .get(normalized) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * Audit #15: True EBU R128 / ITU-R BS.1770-4 two-pass relative-gated Album Integrated LUFS.
   * Uses pooled 400 ms block histograms when available (exact continuous-program match within ~0.05 LU),
   * and applies identical -70 LUFS absolute + -10 LU relative gating to track-level entries otherwise
   * so quiet movements/interludes never drag down album loudness.
   */
  getAlbumSummary(albumKey: string, fallbackPrefixKey?: string): AlbumLoudnessSummary | null {
    type SummaryRow = {
      integrated_lufs: number;
      true_peak_dbtp: number;
      duration_ms: number;
      block_histogram_json: string | null;
    };
    let rows = this.db
      .prepare(
        `SELECT integrated_lufs, true_peak_dbtp, duration_ms, block_histogram_json
         FROM track_loudness WHERE album_key = ?`,
      )
      .all(albumKey) as SummaryRow[];
    if (rows.length === 0 && fallbackPrefixKey && fallbackPrefixKey !== albumKey) {
      rows = this.db
        .prepare(
          `SELECT integrated_lufs, true_peak_dbtp, duration_ms, block_histogram_json
           FROM track_loudness WHERE album_key = ? OR album_key LIKE ?`,
        )
        .all(fallbackPrefixKey, `${fallbackPrefixKey}::%`) as SummaryRow[];
    }
    if (rows.length === 0) return null;

    // Collect weighted loudness units (either exact 400 ms block bins or track-level synthetic blocks)
    const weightedUnits: Array<{ lufs: number; power: number; weight: number }> = [];
    let maxPeak = -120;
    for (const r of rows) {
      if (Number.isFinite(r.true_peak_dbtp) && r.true_peak_dbtp > maxPeak) {
        maxPeak = r.true_peak_dbtp;
      }
      const hist = parseBlockHistogram(r.block_histogram_json);
      if (hist && hist.length > 0) {
        for (const [tenths, count] of hist) {
          const lufs = tenths / 10;
          if (lufs > -70 && count > 0) {
            weightedUnits.push({ lufs, power: Math.pow(10, (lufs + 0.691) / 10), weight: count });
          }
        }
      } else if (Number.isFinite(r.integrated_lufs) && r.integrated_lufs > -70) {
        // Approximate 100 ms hop block count proportional to track duration so mixed histogram/legacy rows combine cleanly
        const durMs = Number.isFinite(r.duration_ms) && r.duration_ms > 0 ? r.duration_ms : 180_000;
        const blocks = Math.max(1, durMs / 100);
        weightedUnits.push({
          lufs: r.integrated_lufs,
          power: Math.pow(10, (r.integrated_lufs + 0.691) / 10),
          weight: blocks,
        });
      }
    }

    // Pass 1: Absolute gate (-70 LUFS) ungated mean power
    let sumAbsPower = 0;
    let totalAbsWeight = 0;
    for (const u of weightedUnits) {
      sumAbsPower += u.power * u.weight;
      totalAbsWeight += u.weight;
    }

    let integratedLufs = -70;
    if (totalAbsWeight > 0 && sumAbsPower > 0) {
      const ungatedMeanPower = sumAbsPower / totalAbsWeight;
      // Pass 2: EBU R128 Relative gate at Gamma_r = L_ungated - 10.0 LU (power * 0.1)
      const relThresholdPower = ungatedMeanPower * 0.1;
      let sumRelPower = 0;
      let totalRelWeight = 0;
      for (const u of weightedUnits) {
        if (u.power > relThresholdPower) {
          sumRelPower += u.power * u.weight;
          totalRelWeight += u.weight;
        }
      }
      if (totalRelWeight > 0 && sumRelPower > 0) {
        integratedLufs = -0.691 + 10 * Math.log10(sumRelPower / totalRelWeight);
      } else {
        integratedLufs = -0.691 + 10 * Math.log10(ungatedMeanPower);
      }
    }

    return {
      albumKey,
      trackCount: rows.length,
      integratedLufs: Math.round(integratedLufs * 100) / 100,
      truePeakDbtp: Math.round(maxPeak * 100) / 100,
    };
  }

  upsertTrack(record: TrackLoudnessRecord): void {
    if (!Number.isFinite(record.integratedLufs) || !Number.isFinite(record.truePeakDbtp)) return;
    const rel = record.relativePath ? record.relativePath.normalize('NFC') : null;
    const histJson = record.blockHistogram && record.blockHistogram.length > 0
      ? JSON.stringify(record.blockHistogram)
      : null;
    this.db
      .prepare(
        `INSERT INTO track_loudness (
           track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at, block_histogram_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(track_key) DO UPDATE SET
           album_key = excluded.album_key,
           relative_path = COALESCE(excluded.relative_path, track_loudness.relative_path),
           file_signature = excluded.file_signature,
           integrated_lufs = excluded.integrated_lufs,
           true_peak_dbtp = excluded.true_peak_dbtp,
           sample_rate_hz = excluded.sample_rate_hz,
           duration_ms = excluded.duration_ms,
           analyzed_at = excluded.analyzed_at,
           block_histogram_json = CASE
             WHEN excluded.block_histogram_json IS NOT NULL THEN excluded.block_histogram_json
             WHEN track_loudness.file_signature = excluded.file_signature
               AND track_loudness.file_signature != 'snapshot-synced'
               AND ABS(track_loudness.integrated_lufs - excluded.integrated_lufs) < 0.05
             THEN track_loudness.block_histogram_json
             ELSE NULL
           END`,
      )
      .run(
        record.trackKey,
        record.albumKey,
        rel,
        record.fileSignature,
        record.integratedLufs,
        record.truePeakDbtp,
        record.sampleRateHz,
        record.durationMs,
        record.analyzedAt,
        histJson,
      );
  }

  /**
   * Audit #16: Bind a legacy `snapshot-synced` loudness row to the current local file signature
   * during first local verification so subsequent master replacements at the same path invalidate cleanly.
   */
  bindFileSignature(trackKey: string, fileSignature: string): void {
    if (!trackKey || !fileSignature || fileSignature === 'snapshot-synced') return;
    this.db
      .prepare(`UPDATE track_loudness SET file_signature = ? WHERE track_key = ?`)
      .run(fileSignature, trackKey);
  }

  exportByRelativePath(): Record<string, PortableLoudnessEntry> {
    const rows = this.db
      .prepare(
        `SELECT relative_path, album_key, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at, block_histogram_json
         FROM track_loudness WHERE relative_path IS NOT NULL AND relative_path != ''`,
      )
      .all() as Array<Record<string, unknown>>;
    const out: Record<string, PortableLoudnessEntry> = {};
    for (const r of rows) {
      const rel = String(r.relative_path ?? '').normalize('NFC');
      const lufs = Number(r.integrated_lufs);
      const peak = Number(r.true_peak_dbtp);
      if (!rel || !Number.isFinite(lufs) || !Number.isFinite(peak)) continue;
      const sig = typeof r.file_signature === 'string' && r.file_signature && r.file_signature !== 'snapshot-synced'
        ? r.file_signature
        : undefined;
      const hist = parseBlockHistogram(r.block_histogram_json);
      out[rel] = {
        albumKey: String(r.album_key ?? ''),
        integratedLufs: lufs,
        truePeakDbtp: peak,
        sampleRateHz: Number(r.sample_rate_hz ?? 44100),
        durationMs: Number(r.duration_ms ?? 0),
        analyzedAt: String(r.analyzed_at ?? ''),
        ...(sig ? { fileSignature: sig } : {}),
        ...(hist ? { blockHistogram: hist } : {}),
      };
    }
    return out;
  }

  importByRelativePath(
    entries: Record<string, PortableLoudnessEntry>,
    resolveTrackByRelative?: (relativeNfc: string) => string | LoudnessImportResolution | null | undefined,
  ): number {
    let imported = 0;
    const stmt = this.db.prepare(
      `INSERT INTO track_loudness (
         track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at, block_histogram_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(track_key) DO UPDATE SET
         album_key = excluded.album_key,
         relative_path = excluded.relative_path,
         file_signature = excluded.file_signature,
         integrated_lufs = excluded.integrated_lufs,
         true_peak_dbtp = excluded.true_peak_dbtp,
         sample_rate_hz = excluded.sample_rate_hz,
         duration_ms = excluded.duration_ms,
         analyzed_at = excluded.analyzed_at,
         block_histogram_json = CASE
           WHEN excluded.block_histogram_json IS NOT NULL THEN excluded.block_histogram_json
           WHEN track_loudness.file_signature = excluded.file_signature
             AND track_loudness.file_signature != 'snapshot-synced'
             AND ABS(track_loudness.integrated_lufs - excluded.integrated_lufs) < 0.05
           THEN track_loudness.block_histogram_json
           ELSE NULL
         END`,
    );
    this.db.exec('BEGIN');
    try {
      for (const [rawRel, entry] of Object.entries(entries)) {
        if (!entry || !Number.isFinite(entry.integratedLufs) || !Number.isFinite(entry.truePeakDbtp)) continue;
        const rel = rawRel.normalize('NFC');
        const resolved = resolveTrackByRelative?.(rel);
        let trackKey: string;
        let resolvedAlbumKey: string | undefined;
        let localSig: string | undefined;
        if (typeof resolved === 'string') {
          trackKey = resolved.startsWith('track:') ? resolved : `track:${resolved}`;
        } else if (resolved && typeof resolved === 'object') {
          const rawKey = resolved.trackKey;
          trackKey = rawKey
            ? (rawKey.startsWith('track:') ? rawKey : `track:${rawKey}`)
            : `rel:${rel}`;
          resolvedAlbumKey = resolved.albumKey;
          localSig = resolved.fileSignature;
        } else {
          trackKey = `rel:${rel}`;
        }
        // Audit #16: Prefer portable exported signature when present (so a pre-replaced different master
        // immediately fails signature check against the local file on next scan); otherwise bind the
        // current local file signature immediately at import time (never leaving a permanent exemption!).
        const exportedSig = typeof entry.fileSignature === 'string' && entry.fileSignature && entry.fileSignature !== 'snapshot-synced'
          ? entry.fileSignature
          : undefined;
        const fileSignature = exportedSig ?? localSig ?? 'snapshot-synced';
        const hist = parseBlockHistogram(entry.blockHistogram);
        stmt.run(
          trackKey,
          resolvedAlbumKey || entry.albumKey || `dir:${path.dirname(rel)}`,
          rel,
          fileSignature,
          entry.integratedLufs,
          entry.truePeakDbtp,
          entry.sampleRateHz || 44100,
          entry.durationMs || 0,
          entry.analyzedAt || new Date().toISOString(),
          hist ? JSON.stringify(hist) : null,
        );
        imported++;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return imported;
  }

  getAllTrackCheckIndex(tracks?: ReadonlySet<string>): {
    byTrackKey: Map<string, { trackKey: string; fileSignature: string; hasHistogram: boolean }>;
    byRelativePath: Map<string, { trackKey: string; fileSignature: string; hasHistogram: boolean }>;
  } {
    const rows = this.db
      .prepare(
        `SELECT track_key, relative_path, file_signature,
                CASE WHEN block_histogram_json IS NOT NULL AND length(block_histogram_json) > 2 THEN 1 ELSE 0 END AS has_hist
           FROM track_loudness ${tracks ? 'WHERE track_key IN (SELECT value FROM json_each(?))' : ''}`,
      )
      .all(...(tracks ? [JSON.stringify([...tracks].map(id => 'track:'+id))] : [])) as Array<{ track_key: string; relative_path: string | null; file_signature: string; has_hist: number }>;
    const byTrackKey = new Map<string, { trackKey: string; fileSignature: string; hasHistogram: boolean }>();
    const byRelativePath = new Map<string, { trackKey: string; fileSignature: string; hasHistogram: boolean }>();
    for (const r of rows) {
      const entry = {
        trackKey: r.track_key,
        fileSignature: r.file_signature,
        hasHistogram: r.has_hist === 1,
      };
      byTrackKey.set(r.track_key, entry);
      if (r.relative_path) {
        byRelativePath.set(r.relative_path, entry);
      }
    }
    return { byTrackKey, byRelativePath };
  }

  // 空闲扫描只查确定的曲目键，不能借用另一个根或发行版本的同名文件。
  measuredIds(ids: readonly string[]): Set<string> {
    if (!ids.length) return new Set();
    const rows = this.db.prepare("SELECT track_key FROM track_loudness WHERE track_key IN (SELECT 'track:'||value FROM json_each(?))")
      .all(JSON.stringify(ids));
    return new Set(rows.map(row => String(row.track_key).slice(6)));
  }

  private statsCache?: { changes:number; version:number; value:{analyzedTracks:number;albumCount:number} };
  getStats(): { analyzedTracks: number; albumCount: number } {
    // 播放优先判断频繁读取快照。只在本连接提交或外部库版本变化后重算统计。
    const point = this.db.prepare('SELECT total_changes() AS writes, data_version AS version FROM pragma_data_version').get()!;
    const changes=Number(point.writes),version=Number(point.version);
    if (this.statsCache?.changes===changes && this.statsCache.version===version) return {...this.statsCache.value};
    const row = this.db
      .prepare(`SELECT COUNT(*) AS tracks, COUNT(DISTINCT album_key) AS albums FROM track_loudness`)
      .get() as { tracks: number; albums: number } | undefined;
    const value={analyzedTracks:Number(row?.tracks ?? 0),albumCount:Number(row?.albums ?? 0)};
    this.statsCache={changes,version,value};
    return {...value};
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}

export class LoudnessBackgroundScanner {
  private abortController: AbortController | null = null;
  private scanning = false;
  private scanGeneration = 0;
  private totalTracks = 0;
  private pendingTracks = 0;
  private currentTrackTitle: string | null = null;
  private lastStatusEmitAt = 0;
  private activeWorkerCount = 0;
  private onDesiredWorkersBump: (() => void) | null = null;

  constructor(
    private readonly store: AudioLoudnessStore,
    private readonly engine: AudioEngineProcess,
    private readonly listCandidates?: (signal?: AbortSignal, tracks?: ReadonlySet<string>) => Promise<readonly LoudnessScanCandidate[]>,
    private readonly onStatusChange?: (status: AudioLoudnessStatus) => void,
    private readonly shouldYield?: () => boolean,
    private readonly getFfmpegPath?: () => string | null,
    private readonly getConcurrency?: (() => number) | number,
  ) {}

  /** Dynamically adjust active worker count while a scan is already running (zero restart needed). */
  notifyConcurrencyChanged(): void {
    this.onDesiredWorkersBump?.();
  }

  /** Number of currently active loudness worker coroutines. */
  getActiveWorkerCount(): number {
    return this.activeWorkerCount;
  }

  private idleGuard: (()=>boolean) | undefined;
  get allowsBackfill(): boolean {
    return !this.scanning && this.lastRun.state !== 'stopped' && this.engine.isAvailable() && !!this.listCandidates;
  }

  private resolveDesiredWorkers(): number {
    if (this.idleGuard) return 1;
    const raw =
      typeof this.getConcurrency === 'function'
        ? this.getConcurrency()
        : typeof this.getConcurrency === 'number'
          ? this.getConcurrency
          : Math.min(8, Math.max(2, Math.floor(os.cpus().length / 3)));
    const maxCap = Math.max(2, Math.min(32, os.cpus().length));
    return Math.max(1, Math.min(maxCap, Math.floor(raw) || 2));
  }

  private emitStatus(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastStatusEmitAt < 400) return;
    this.lastStatusEmitAt = now;
    this.onStatusChange?.(this.getStatus());
  }

  getStatus(): AudioLoudnessStatus {
    const stats = this.store.getStats();
    const total = Math.max(this.totalTracks, stats.analyzedTracks + this.pendingTracks);
    return {
      totalTracks: total,
      analyzedTracks: stats.analyzedTracks,
      pendingTracks: this.scanning ? this.pendingTracks : Math.max(0, total - stats.analyzedTracks),
      albumCount: stats.albumCount,
      scanning: this.scanning,
      currentTrackTitle: this.currentTrackTitle,
    };
  }

  lastRun: { startedAt:number; state: 'idle'|'completed'|'error'|'stopped'; total:number; analyzed:number; failed:number } =
    { startedAt:0, state:'idle', total:0, analyzed:0, failed:0 };
  private isIdleBackfillRun = false;
  private currentRunPromise: Promise<boolean> | null = null;

  abortIfIdleBackfill(): void {
    if (this.scanning && this.isIdleBackfillRun) {
      this.stop();
    }
  }

  async runIdleBatch(tracks: ReadonlySet<string>, idleGuard: () => boolean): Promise<boolean> {
    if (this.scanning || !this.engine.isAvailable() || !this.listCandidates || idleGuard()) {
      return false;
    }
    await this.start(tracks, idleGuard);
    const pending = this.currentRunPromise;
    return pending ? await pending : false;
  }

  async start(tracks?: ReadonlySet<string>, idleGuard?: ()=>boolean): Promise<AudioLoudnessStatus> {
    if (this.scanning || !this.engine.isAvailable() || !this.listCandidates) {
      return this.getStatus();
    }
    this.idleGuard=idleGuard;
    this.isIdleBackfillRun = Boolean(idleGuard);
    const gen = ++this.scanGeneration;
    this.scanning = true;
    const ac = new AbortController();
    this.abortController = ac;
    this.onStatusChange?.(this.getStatus());

    const run = this.lastRun = {startedAt:Date.now(),state:'idle', total:0, analyzed:0, failed:0} as LoudnessBackgroundScanner['lastRun'];
    const completedPromise = this.runScanLoop(ac.signal,run,tracks).then(
      (finished) => finished,
      () => { run.failed++; return false; },
    ).finally(() => {
      // Guard with generation so a late finally() from a stopped run NEVER clobbers a newer start()!
      if (this.scanGeneration !== gen) return;
      // 15 万首大库中个别损坏/不可读文件跳过属于正常降级，仅整批零成功且有失败时标为 error，避免侧栏长期误报红灯
      run.state = ac.signal.aborted ? 'stopped' : (run.failed > 0 && run.analyzed === 0 ? 'error' : 'completed');
      this.scanning = false;
      this.isIdleBackfillRun = false;
      this.currentRunPromise = null;
      this.currentTrackTitle = null;
      this.pendingTracks = 0;
      this.abortController = null;
      this.onStatusChange?.(this.getStatus());
    });
    this.currentRunPromise = completedPromise;
    void completedPromise;

    return this.getStatus();
  }

  stop(): AudioLoudnessStatus {
    if (this.scanning) this.lastRun.state = 'stopped';
    this.scanGeneration++;
    this.abortController?.abort();
    this.abortController = null;
    this.scanning = false;
    this.isIdleBackfillRun = false;
    this.currentRunPromise = null;
    this.currentTrackTitle = null;
    this.pendingTracks = 0;
    const st = this.getStatus();
    this.onStatusChange?.(st);
    return st;
  }

  private async sleepCancellable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      timer.unref();
    });
  }

  private async runScanLoop(signal: AbortSignal, run: LoudnessBackgroundScanner['lastRun'], tracks?: ReadonlySet<string>): Promise<boolean> {
    if (!this.listCandidates) return false;
    const listed = await this.listCandidates(signal,tracks);
    if (signal.aborted || this.idleGuard?.()) return false;
    const candidates = tracks ? listed.filter(c => c.trackKey.startsWith('track:') && tracks.has(c.trackKey.slice(6))) : listed;
    if (!tracks) this.totalTracks = candidates.length;

    const { byTrackKey, byRelativePath } = this.store.getAllTrackCheckIndex(tracks);
    const toAnalyze: LoudnessScanCandidate[] = [];
    for (const c of candidates) {
      const existing =
        byTrackKey.get(c.trackKey) ??
        (!tracks && c.relativePath ? byRelativePath.get(c.relativePath.normalize('NFC')) ?? byRelativePath.get(c.relativePath) : undefined);
      if (!existing) {
        toAnalyze.push(c);
      } else if (existing.fileSignature === 'snapshot-synced') {
        // Audit #16: First local verification binds the current local file signature onto legacy
        // snapshot-synced rows so any subsequent master replacement at the same path triggers re-analysis.
        if (c.fileSignature && c.fileSignature !== 'snapshot-synced') {
          this.store.bindFileSignature(existing.trackKey, c.fileSignature);
          if (existing.trackKey !== c.trackKey) {
            const fullExisting = this.store.getTrack(existing.trackKey);
            if (fullExisting) {
              this.store.upsertTrack({
                ...fullExisting,
                trackKey: c.trackKey,
                albumKey: c.albumKey || fullExisting.albumKey,
                relativePath: c.relativePath ?? fullExisting.relativePath ?? null,
                fileSignature: c.fileSignature,
              });
            }
          }
        }
      } else if (existing.fileSignature !== c.fileSignature || !existing.hasHistogram) {
        // Audit D05 / #16: Re-analyze when local file signature changes OR when a master replacement
        // cleared stale block histograms and needs fresh BS.1770-4 block energy bins.
        toAnalyze.push(c);
      }
    }
    run.total = toAnalyze.length;
    this.pendingTracks = toAnalyze.length;
    this.emitStatus(true);
    if (toAnalyze.length === 0) return true;

    const ffmpegPath = this.getFfmpegPath?.() ?? undefined;
    let nextIdx = 0;
    const activeWorkers = new Set<Promise<void>>();
    let resolveAllDone!: () => void;
    const allDone = new Promise<void>((resolve) => {
      resolveAllDone = resolve;
    });

    const spawnUpToDesired = (): void => {
      if (signal.aborted) return;
      const desired = Math.min(toAnalyze.length - nextIdx, this.resolveDesiredWorkers());
      while (this.activeWorkerCount < desired && nextIdx < toAnalyze.length && !signal.aborted) {
        this.activeWorkerCount += 1;
        let released = false;
        const releaseSlot = (): void => {
          if (!released) {
            released = true;
            this.activeWorkerCount = Math.max(0, this.activeWorkerCount - 1);
          }
        };
        const workerPromise = (async () => {
          while (!signal.aborted) {
            // Gracefully shrink if user lowered CPU core limit mid-scan (decrement synchronously to avoid overshoot)
            if (this.activeWorkerCount > this.resolveDesiredWorkers()) {
              releaseSlot();
              break;
            }
            // Strictly obey ADR-054 Rule 4: yield whenever foreground playback or main library scan is busy!
            // 自动补旧库可被新扫描、关闭自动处理、播放和库身份变化立即终止，未完成的曲目下轮重查。
            if (this.idleGuard?.()) {
              this.abortController?.abort();
              break;
            }
            if (this.shouldYield?.()) {
              if (this.isIdleBackfillRun) {
                this.abortController?.abort();
                break;
              }
              this.currentTrackTitle = '等待前台播放 / 主库扫描空闲…';
              this.emitStatus();
              await this.sleepCancellable(600, signal);
              continue;
            }
            const idx = nextIdx++;
            if (idx >= toAnalyze.length) break;
            const item = toAnalyze[idx]!;
            this.currentTrackTitle = item.title;
            this.emitStatus();

            const measured = await this.engine.analyzeLoudnessFile(item.filePath, {
              ...(item.startMs !== undefined ? { startMs: item.startMs } : {}),
              ...(item.endMs !== undefined ? { endMs: item.endMs } : {}),
              ...(ffmpegPath ? { ffmpegPath } : {}),
              signal,
            });
            if (signal.aborted) break;
            if (measured) {
              this.store.upsertTrack({
                trackKey: item.trackKey,
                albumKey: item.albumKey,
                relativePath: item.relativePath ?? null,
                fileSignature: item.fileSignature,
                integratedLufs: measured.integratedLufs,
                truePeakDbtp: measured.truePeakDbtp,
                sampleRateHz: measured.sampleRateHz,
                durationMs: measured.durationMs,
                analyzedAt: new Date().toISOString(),
                ...(measured.blockHistogram ? { blockHistogram: measured.blockHistogram } : {}),
              });
            }
            if (measured) run.analyzed++;
            else run.failed++;
            this.pendingTracks = Math.max(0, this.pendingTracks - 1);
            this.emitStatus();
          }
        })().catch(() => {
          if (!signal.aborted) run.failed++;
        }).finally(() => {
          releaseSlot();
          activeWorkers.delete(workerPromise);
          if (nextIdx < toAnalyze.length && !signal.aborted && this.activeWorkerCount === 0 && !this.idleGuard?.()) {
            spawnUpToDesired();
          }
          if (activeWorkers.size === 0) {
            resolveAllDone();
          }
        });
        activeWorkers.add(workerPromise);
      }
      if (activeWorkers.size === 0) {
        resolveAllDone();
      }
    };

    this.onDesiredWorkersBump = spawnUpToDesired;
    try {
      spawnUpToDesired();
      await allDone;
      return !signal.aborted && !this.idleGuard?.();
    } finally {
      this.activeWorkerCount = 0;
      if (this.onDesiredWorkersBump === spawnUpToDesired) {
        this.onDesiredWorkersBump = null;
      }
    }
    this.emitStatus(true);
  }
}
