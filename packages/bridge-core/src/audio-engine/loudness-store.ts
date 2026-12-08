import { mkdirSync } from 'node:fs';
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
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_track_loudness_rel ON track_loudness(relative_path);`);
  }

  private mapRow(row: Record<string, unknown>): TrackLoudnessRecord {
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
    };
  }

  getTrack(trackKey: string): TrackLoudnessRecord | null {
    const row = this.db
      .prepare(
        `SELECT track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at
         FROM track_loudness WHERE track_key = ?`,
      )
      .get(trackKey) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  getTrackByRelativePath(relativePath: string): TrackLoudnessRecord | null {
    const normalized = relativePath.normalize('NFC');
    const row = this.db
      .prepare(
        `SELECT track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at
         FROM track_loudness WHERE relative_path = ? LIMIT 1`,
      )
      .get(normalized) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * Duration-weighted energy average for Album Integrated LUFS (handles exact scoped albumKey
   * and falls back to unscoped `album:<name>` prefix match cleanly).
   */
  getAlbumSummary(albumKey: string, fallbackPrefixKey?: string): AlbumLoudnessSummary | null {
    let rows = this.db
      .prepare(`SELECT integrated_lufs, true_peak_dbtp, duration_ms FROM track_loudness WHERE album_key = ?`)
      .all(albumKey) as Array<{ integrated_lufs: number; true_peak_dbtp: number; duration_ms: number }>;
    if (rows.length === 0 && fallbackPrefixKey && fallbackPrefixKey !== albumKey) {
      rows = this.db
        .prepare(
          `SELECT integrated_lufs, true_peak_dbtp, duration_ms FROM track_loudness
           WHERE album_key = ? OR album_key LIKE ?`,
        )
        .all(fallbackPrefixKey, `${fallbackPrefixKey}::%`) as Array<{
        integrated_lufs: number;
        true_peak_dbtp: number;
        duration_ms: number;
      }>;
    }
    if (rows.length === 0) return null;

    let weightedPowerSum = 0;
    let totalWeightMs = 0;
    let maxPeak = -120;
    for (const r of rows) {
      if (Number.isFinite(r.true_peak_dbtp) && r.true_peak_dbtp > maxPeak) {
        maxPeak = r.true_peak_dbtp;
      }
      if (Number.isFinite(r.integrated_lufs) && r.integrated_lufs > -68) {
        const weight = Number.isFinite(r.duration_ms) && r.duration_ms > 0 ? r.duration_ms : 180_000;
        weightedPowerSum += weight * Math.pow(10, r.integrated_lufs / 10);
        totalWeightMs += weight;
      }
    }
    const integratedLufs = totalWeightMs > 0 ? 10 * Math.log10(weightedPowerSum / totalWeightMs) : -70;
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
    this.db
      .prepare(
        `INSERT INTO track_loudness (
           track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(track_key) DO UPDATE SET
           album_key = excluded.album_key,
           relative_path = COALESCE(excluded.relative_path, track_loudness.relative_path),
           file_signature = excluded.file_signature,
           integrated_lufs = excluded.integrated_lufs,
           true_peak_dbtp = excluded.true_peak_dbtp,
           sample_rate_hz = excluded.sample_rate_hz,
           duration_ms = excluded.duration_ms,
           analyzed_at = excluded.analyzed_at`,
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
      );
  }

  exportByRelativePath(): Record<string, PortableLoudnessEntry> {
    const rows = this.db
      .prepare(
        `SELECT relative_path, album_key, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at
         FROM track_loudness WHERE relative_path IS NOT NULL AND relative_path != ''`,
      )
      .all() as Array<Record<string, unknown>>;
    const out: Record<string, PortableLoudnessEntry> = {};
    for (const r of rows) {
      const rel = String(r.relative_path ?? '').normalize('NFC');
      const lufs = Number(r.integrated_lufs);
      const peak = Number(r.true_peak_dbtp);
      if (!rel || !Number.isFinite(lufs) || !Number.isFinite(peak)) continue;
      out[rel] = {
        albumKey: String(r.album_key ?? ''),
        integratedLufs: lufs,
        truePeakDbtp: peak,
        sampleRateHz: Number(r.sample_rate_hz ?? 44100),
        durationMs: Number(r.duration_ms ?? 0),
        analyzedAt: String(r.analyzed_at ?? ''),
      };
    }
    return out;
  }

  importByRelativePath(
    entries: Record<string, PortableLoudnessEntry>,
    resolveTrackIdByRelative?: (relativeNfc: string) => string | undefined,
  ): number {
    let imported = 0;
    const stmt = this.db.prepare(
      `INSERT INTO track_loudness (
         track_key, album_key, relative_path, file_signature, integrated_lufs, true_peak_dbtp, sample_rate_hz, duration_ms, analyzed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(track_key) DO UPDATE SET
         album_key = excluded.album_key,
         relative_path = excluded.relative_path,
         integrated_lufs = excluded.integrated_lufs,
         true_peak_dbtp = excluded.true_peak_dbtp,
         sample_rate_hz = excluded.sample_rate_hz,
         duration_ms = excluded.duration_ms,
         analyzed_at = excluded.analyzed_at`,
    );
    this.db.exec('BEGIN');
    try {
      for (const [rawRel, entry] of Object.entries(entries)) {
        if (!entry || !Number.isFinite(entry.integratedLufs) || !Number.isFinite(entry.truePeakDbtp)) continue;
        const rel = rawRel.normalize('NFC');
        const trackId = resolveTrackIdByRelative?.(rel);
        const trackKey = trackId ? (trackId.startsWith('track:') ? trackId : `track:${trackId}`) : `rel:${rel}`;
        stmt.run(
          trackKey,
          entry.albumKey || `dir:${path.dirname(rel)}`,
          rel,
          'snapshot-synced',
          entry.integratedLufs,
          entry.truePeakDbtp,
          entry.sampleRateHz || 44100,
          entry.durationMs || 0,
          entry.analyzedAt || new Date().toISOString(),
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

  getStats(): { analyzedTracks: number; albumCount: number } {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS tracks, COUNT(DISTINCT album_key) AS albums FROM track_loudness`)
      .get() as { tracks: number; albums: number } | undefined;
    return {
      analyzedTracks: Number(row?.tracks ?? 0),
      albumCount: Number(row?.albums ?? 0),
    };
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

  constructor(
    private readonly store: AudioLoudnessStore,
    private readonly engine: AudioEngineProcess,
    private readonly listCandidates?: (signal?: AbortSignal) => Promise<readonly LoudnessScanCandidate[]>,
    private readonly onStatusChange?: (status: AudioLoudnessStatus) => void,
    private readonly shouldYield?: () => boolean,
    private readonly getFfmpegPath?: () => string | null,
  ) {}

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

  async start(): Promise<AudioLoudnessStatus> {
    if (this.scanning || !this.engine.isAvailable() || !this.listCandidates) {
      return this.getStatus();
    }
    const gen = ++this.scanGeneration;
    this.scanning = true;
    const ac = new AbortController();
    this.abortController = ac;
    this.onStatusChange?.(this.getStatus());

    void this.runScanLoop(ac.signal).finally(() => {
      // Guard with generation so a late finally() from a stopped run NEVER clobbers a newer start()!
      if (this.scanGeneration !== gen) return;
      this.scanning = false;
      this.currentTrackTitle = null;
      this.pendingTracks = 0;
      this.abortController = null;
      this.onStatusChange?.(this.getStatus());
    });

    return this.getStatus();
  }

  stop(): AudioLoudnessStatus {
    this.scanGeneration++;
    this.abortController?.abort();
    this.abortController = null;
    this.scanning = false;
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

  private async runScanLoop(signal: AbortSignal): Promise<void> {
    if (!this.listCandidates) return;
    let candidates: readonly LoudnessScanCandidate[];
    try {
      candidates = await this.listCandidates(signal);
    } catch {
      return;
    }
    if (signal.aborted) return;
    this.totalTracks = candidates.length;

    const toAnalyze: LoudnessScanCandidate[] = [];
    for (const c of candidates) {
      const existing =
        this.store.getTrack(c.trackKey) ??
        (c.relativePath ? this.store.getTrackByRelativePath(c.relativePath) : null);
      if (!existing || (existing.fileSignature !== 'snapshot-synced' && existing.fileSignature !== c.fileSignature)) {
        toAnalyze.push(c);
      }
    }
    this.pendingTracks = toAnalyze.length;
    this.onStatusChange?.(this.getStatus());

    const ffmpegPath = this.getFfmpegPath?.() ?? undefined;

    for (const item of toAnalyze) {
      if (signal.aborted) break;

      // Strictly obey ADR-054 Rule 4: yield whenever foreground playback or main library scan is busy!
      while (!signal.aborted && this.shouldYield?.()) {
        this.currentTrackTitle = '等待前台播放 / 主库扫描空闲…';
        this.onStatusChange?.(this.getStatus());
        await this.sleepCancellable(800, signal);
      }
      if (signal.aborted) break;

      this.currentTrackTitle = item.title;
      this.onStatusChange?.(this.getStatus());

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
        });
      }
      this.pendingTracks = Math.max(0, this.pendingTracks - 1);
      this.onStatusChange?.(this.getStatus());

      await this.sleepCancellable(150, signal);
    }
  }
}
