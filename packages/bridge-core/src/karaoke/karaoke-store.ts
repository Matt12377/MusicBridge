import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_KARAOKE_VOCAL_MIX_PARAMS,
  type KaraokeExportFormat,
  type KaraokeRenderRecord,
  type KaraokeSeparationMode,
  type KaraokeStemRecord,
  type KaraokeTakeRecord,
  type KaraokeVocalMixParams,
  type LyricsSnapshot,
} from '@music-bridge/contracts';

export interface KaraokePersistedSettings {
  outputDeviceUid: string;
  inputDeviceUid: string;
  inputChannelIndex: number;
  softwareMonitorEnabled: boolean;
  cacheQuotaBytes: number;
}

const DEFAULT_SETTINGS: KaraokePersistedSettings = {
  outputDeviceUid: '',
  inputDeviceUid: '',
  inputChannelIndex: 0,
  softwareMonitorEnabled: false,
  cacheQuotaBytes: 20 * 1024 * 1024 * 1024, // 20 GB
};

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class KaraokeStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(readonly vaultDir: string) {
    mkdirSync(vaultDir, { recursive: true });
    mkdirSync(path.join(vaultDir, 'stems'), { recursive: true });
    mkdirSync(path.join(vaultDir, 'takes'), { recursive: true });
    mkdirSync(path.join(vaultDir, 'renders'), { recursive: true });
    this.dbPath = path.join(vaultDir, 'karaoke-studio.v1.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS karaoke_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS karaoke_stems (
        id TEXT PRIMARY KEY,
        source_track_id TEXT NOT NULL,
        source_fingerprint TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL,
        model_filename TEXT NOT NULL,
        backing_wav_path TEXT NOT NULL,
        guide_wav_path TEXT NOT NULL,
        sample_rate_hz INTEGER NOT NULL DEFAULT 48000,
        bpm REAL,
        bpm_confidence REAL,
        key_name TEXT,
        camelot_key TEXT,
        key_confidence REAL,
        waveform_json TEXT NOT NULL DEFAULT '[]',
        lyrics_json TEXT,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_karaoke_stems_lookup
        ON karaoke_stems(source_fingerprint, mode);
      CREATE TABLE IF NOT EXISTS karaoke_takes (
        take_id TEXT PRIMARY KEY,
        stem_id TEXT NOT NULL REFERENCES karaoke_stems(id) ON DELETE CASCADE,
        take_number INTEGER NOT NULL,
        label TEXT NOT NULL,
        raw_vocal_wav_path TEXT NOT NULL,
        audition_wet_wav_path TEXT,
        sample_rate_hz INTEGER NOT NULL DEFAULT 48000,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        peak_dbfs REAL NOT NULL DEFAULT -120,
        auto_latency_offset_ms REAL NOT NULL DEFAULT 0,
        clipped_samples INTEGER NOT NULL DEFAULT 0,
        overflow_count INTEGER NOT NULL DEFAULT 0,
        mix_params_json TEXT NOT NULL,
        waveform_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_karaoke_takes_stem ON karaoke_takes(stem_id, take_number DESC);
      CREATE TABLE IF NOT EXISTS karaoke_renders (
        render_id TEXT PRIMARY KEY,
        stem_id TEXT NOT NULL REFERENCES karaoke_stems(id) ON DELETE CASCADE,
        take_id TEXT NOT NULL REFERENCES karaoke_takes(take_id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        output_format TEXT NOT NULL,
        mix_path TEXT NOT NULL,
        stems_dir TEXT,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        sample_rate_hz INTEGER NOT NULL DEFAULT 48000,
        peak_dbfs REAL NOT NULL DEFAULT -120,
        rms_dbfs REAL NOT NULL DEFAULT -120,
        mix_params_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_karaoke_renders_created ON karaoke_renders(created_at DESC);
      CREATE TABLE IF NOT EXISTS karaoke_pitch_cache (
        stem_id TEXT NOT NULL REFERENCES karaoke_stems(id) ON DELETE CASCADE,
        semitones INTEGER NOT NULL,
        backing_wav_path TEXT NOT NULL,
        guide_wav_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (stem_id, semitones)
      );
    `);
  }

  getSettings(): KaraokePersistedSettings {
    const rows = this.db.prepare('SELECT key, value FROM karaoke_settings').all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      outputDeviceUid: map.get('outputDeviceUid') ?? DEFAULT_SETTINGS.outputDeviceUid,
      inputDeviceUid: map.get('inputDeviceUid') ?? DEFAULT_SETTINGS.inputDeviceUid,
      inputChannelIndex: Number(map.get('inputChannelIndex') ?? DEFAULT_SETTINGS.inputChannelIndex),
      softwareMonitorEnabled: map.get('softwareMonitorEnabled') === 'true',
      cacheQuotaBytes: Number(map.get('cacheQuotaBytes') ?? DEFAULT_SETTINGS.cacheQuotaBytes),
    };
  }

  updateSettings(patch: Partial<KaraokePersistedSettings>): KaraokePersistedSettings {
    const next = { ...this.getSettings(), ...patch };
    const upsert = this.db.prepare(
      'INSERT INTO karaoke_settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    upsert.run('outputDeviceUid', next.outputDeviceUid);
    upsert.run('inputDeviceUid', next.inputDeviceUid);
    upsert.run('inputChannelIndex', String(next.inputChannelIndex));
    upsert.run('softwareMonitorEnabled', next.softwareMonitorEnabled ? 'true' : 'false');
    upsert.run('cacheQuotaBytes', String(next.cacheQuotaBytes));
    return next;
  }

  private lockedStemIds(): Set<string> {
    const rows = this.db.prepare(`
      SELECT DISTINCT stem_id FROM karaoke_takes
      UNION
      SELECT DISTINCT stem_id FROM karaoke_renders
    `).all() as Array<{ stem_id: string }>;
    return new Set(rows.map((r) => r.stem_id));
  }

  private rowToStem(row: Record<string, unknown>, lockedSet: Set<string>): KaraokeStemRecord {
    const id = String(row.id);
    return {
      id,
      sourceTrackId: String(row.source_track_id),
      sourceFingerprint: String(row.source_fingerprint),
      title: String(row.title),
      artist: String(row.artist),
      album: String(row.album ?? ''),
      durationMs: Number(row.duration_ms ?? 0),
      mode: (row.mode === 'karaoke' ? 'karaoke' : 'standard') as KaraokeSeparationMode,
      modelFilename: String(row.model_filename),
      backingWavPath: String(row.backing_wav_path),
      guideWavPath: String(row.guide_wav_path),
      sampleRateHz: Number(row.sample_rate_hz ?? 48000),
      bpm: row.bpm === null || row.bpm === undefined ? null : Number(row.bpm),
      bpmConfidence: row.bpm_confidence === null || row.bpm_confidence === undefined ? null : Number(row.bpm_confidence),
      keyName: typeof row.key_name === 'string' && row.key_name.length > 0 ? row.key_name : null,
      camelotKey: typeof row.camelot_key === 'string' && row.camelot_key.length > 0 ? row.camelot_key : null,
      keyConfidence: row.key_confidence === null || row.key_confidence === undefined ? null : Number(row.key_confidence),
      waveformPeaks: safeJson<number[]>(row.waveform_json as string | undefined, []),
      lyrics: safeJson<LyricsSnapshot | null>(row.lyrics_json as string | undefined, null),
      sizeBytes: Number(row.size_bytes ?? 0),
      locked: lockedSet.has(id),
      createdAt: String(row.created_at),
      lastUsedAt: String(row.last_used_at),
    };
  }

  listStems(): KaraokeStemRecord[] {
    const locked = this.lockedStemIds();
    const rows = this.db.prepare('SELECT * FROM karaoke_stems ORDER BY last_used_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToStem(r, locked));
  }

  getStem(stemId: string): KaraokeStemRecord | null {
    const row = this.db.prepare('SELECT * FROM karaoke_stems WHERE id = ?').get(stemId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.rowToStem(row, this.lockedStemIds());
  }

  findCachedStem(sourceFingerprint: string, mode: KaraokeSeparationMode): KaraokeStemRecord | null {
    const row = this.db
      .prepare('SELECT * FROM karaoke_stems WHERE source_fingerprint = ? AND mode = ? ORDER BY created_at DESC LIMIT 1')
      .get(sourceFingerprint, mode) as Record<string, unknown> | undefined;
    if (!row) return null;
    const stem = this.rowToStem(row, this.lockedStemIds());
    if (!existsSync(stem.backingWavPath)) {
      this.deleteStem(stem.id);
      return null;
    }
    return stem;
  }

  saveStem(stem: Omit<KaraokeStemRecord, 'locked'>): KaraokeStemRecord {
    this.db.prepare(`
      INSERT INTO karaoke_stems (
        id, source_track_id, source_fingerprint, title, artist, album, duration_ms, mode, model_filename,
        backing_wav_path, guide_wav_path, sample_rate_hz, bpm, bpm_confidence, key_name, camelot_key,
        key_confidence, waveform_json, lyrics_json, size_bytes, created_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        backing_wav_path = excluded.backing_wav_path,
        guide_wav_path = excluded.guide_wav_path,
        bpm = excluded.bpm,
        bpm_confidence = excluded.bpm_confidence,
        key_name = excluded.key_name,
        camelot_key = excluded.camelot_key,
        key_confidence = excluded.key_confidence,
        waveform_json = excluded.waveform_json,
        lyrics_json = excluded.lyrics_json,
        size_bytes = excluded.size_bytes,
        last_used_at = excluded.last_used_at
    `).run(
      stem.id,
      stem.sourceTrackId,
      stem.sourceFingerprint,
      stem.title,
      stem.artist,
      stem.album,
      Math.round(stem.durationMs),
      stem.mode,
      stem.modelFilename,
      stem.backingWavPath,
      stem.guideWavPath,
      stem.sampleRateHz,
      stem.bpm,
      stem.bpmConfidence,
      stem.keyName,
      stem.camelotKey,
      stem.keyConfidence,
      JSON.stringify(stem.waveformPeaks),
      stem.lyrics ? JSON.stringify(stem.lyrics) : null,
      stem.sizeBytes,
      stem.createdAt,
      stem.lastUsedAt,
    );
    return { ...stem, locked: this.lockedStemIds().has(stem.id) };
  }

  touchStem(stemId: string): void {
    this.db.prepare('UPDATE karaoke_stems SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), stemId);
  }

  updateStemLyrics(stemId: string, lyrics: LyricsSnapshot | null): void {
    this.db
      .prepare('UPDATE karaoke_stems SET lyrics_json = ?, last_used_at = ? WHERE id = ?')
      .run(lyrics ? JSON.stringify(lyrics) : null, new Date().toISOString(), stemId);
  }

  deleteStem(stemId: string): void {
    const stemDir = path.join(this.vaultDir, 'stems', stemId);
    const takes = this.listTakes(stemId);
    const renders = this.listRenders().filter((r) => r.stemId === stemId);
    this.db.prepare('DELETE FROM karaoke_stems WHERE id = ?').run(stemId);
    try { rmSync(stemDir, { recursive: true, force: true }); } catch { /* ignore */ }
    for (const tk of takes) {
      try { rmSync(path.dirname(tk.rawVocalWavPath), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    for (const rd of renders) {
      try { rmSync(rd.mixPath, { force: true }); } catch { /* ignore */ }
      if (rd.stemsDir) {
        try { rmSync(rd.stemsDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  getPitchCache(stemId: string, semitones: number): { backingWavPath: string; guideWavPath: string } | null {
    const row = this.db
      .prepare('SELECT backing_wav_path, guide_wav_path FROM karaoke_pitch_cache WHERE stem_id = ? AND semitones = ?')
      .get(stemId, semitones) as { backing_wav_path: string; guide_wav_path: string } | undefined;
    if (!row || !existsSync(row.backing_wav_path)) return null;
    return { backingWavPath: row.backing_wav_path, guideWavPath: row.guide_wav_path };
  }

  savePitchCache(stemId: string, semitones: number, backingWavPath: string, guideWavPath: string): void {
    this.db.prepare(`
      INSERT INTO karaoke_pitch_cache (stem_id, semitones, backing_wav_path, guide_wav_path, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(stem_id, semitones) DO UPDATE SET
        backing_wav_path = excluded.backing_wav_path,
        guide_wav_path = excluded.guide_wav_path,
        created_at = excluded.created_at
    `).run(stemId, semitones, backingWavPath, guideWavPath, new Date().toISOString());
  }

  private rowToTake(row: Record<string, unknown>): KaraokeTakeRecord {
    return {
      takeId: String(row.take_id),
      stemId: String(row.stem_id),
      takeNumber: Number(row.take_number),
      label: String(row.label),
      rawVocalWavPath: String(row.raw_vocal_wav_path),
      auditionWetWavPath: typeof row.audition_wet_wav_path === 'string' && row.audition_wet_wav_path.length > 0 ? row.audition_wet_wav_path : null,
      sampleRateHz: Number(row.sample_rate_hz ?? 48000),
      durationMs: Number(row.duration_ms ?? 0),
      peakDbfs: Number(row.peak_dbfs ?? -120),
      autoLatencyOffsetMs: Number(row.auto_latency_offset_ms ?? 0),
      clippedSamples: Number(row.clipped_samples ?? 0),
      overflowCount: Number(row.overflow_count ?? 0),
      mixParams: {
        ...DEFAULT_KARAOKE_VOCAL_MIX_PARAMS,
        ...safeJson<Partial<KaraokeVocalMixParams>>(row.mix_params_json as string | undefined, {}),
      },
      waveformPeaks: safeJson<number[]>(row.waveform_json as string | undefined, []),
      createdAt: String(row.created_at),
    };
  }

  listTakes(stemId?: string): KaraokeTakeRecord[] {
    const rows = stemId
      ? (this.db.prepare('SELECT * FROM karaoke_takes WHERE stem_id = ? ORDER BY take_number DESC').all(stemId) as Array<Record<string, unknown>>)
      : (this.db.prepare('SELECT * FROM karaoke_takes ORDER BY created_at DESC').all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToTake(r));
  }

  getTake(takeId: string): KaraokeTakeRecord | null {
    const row = this.db.prepare('SELECT * FROM karaoke_takes WHERE take_id = ?').get(takeId) as Record<string, unknown> | undefined;
    return row ? this.rowToTake(row) : null;
  }

  nextTakeNumber(stemId: string): number {
    const row = this.db.prepare('SELECT MAX(take_number) AS mx FROM karaoke_takes WHERE stem_id = ?').get(stemId) as { mx: number | null } | undefined;
    return Number(row?.mx ?? 0) + 1;
  }

  saveTake(take: KaraokeTakeRecord): KaraokeTakeRecord {
    this.db.prepare(`
      INSERT INTO karaoke_takes (
        take_id, stem_id, take_number, label, raw_vocal_wav_path, audition_wet_wav_path,
        sample_rate_hz, duration_ms, peak_dbfs, auto_latency_offset_ms, clipped_samples,
        overflow_count, mix_params_json, waveform_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(take_id) DO UPDATE SET
        label = excluded.label,
        audition_wet_wav_path = excluded.audition_wet_wav_path,
        mix_params_json = excluded.mix_params_json,
        waveform_json = excluded.waveform_json
    `).run(
      take.takeId,
      take.stemId,
      take.takeNumber,
      take.label,
      take.rawVocalWavPath,
      take.auditionWetWavPath,
      take.sampleRateHz,
      Math.round(take.durationMs),
      take.peakDbfs,
      take.autoLatencyOffsetMs,
      take.clippedSamples,
      take.overflowCount,
      JSON.stringify(take.mixParams),
      JSON.stringify(take.waveformPeaks),
      take.createdAt,
    );
    return take;
  }

  deleteTake(takeId: string): void {
    const existing = this.getTake(takeId);
    this.db.prepare('DELETE FROM karaoke_takes WHERE take_id = ?').run(takeId);
    if (existing) {
      try { rmSync(path.dirname(existing.rawVocalWavPath), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private rowToRender(row: Record<string, unknown>): KaraokeRenderRecord {
    return {
      renderId: String(row.render_id),
      stemId: String(row.stem_id),
      takeId: String(row.take_id),
      title: String(row.title),
      artist: String(row.artist),
      outputFormat: (row.output_format === 'wav' ? 'wav' : 'flac') as KaraokeExportFormat,
      mixPath: String(row.mix_path),
      stemsDir: typeof row.stems_dir === 'string' && row.stems_dir.length > 0 ? row.stems_dir : null,
      durationMs: Number(row.duration_ms ?? 0),
      sampleRateHz: Number(row.sample_rate_hz ?? 48000),
      peakDbfs: Number(row.peak_dbfs ?? -120),
      rmsDbfs: Number(row.rms_dbfs ?? -120),
      mixParams: {
        ...DEFAULT_KARAOKE_VOCAL_MIX_PARAMS,
        ...safeJson<Partial<KaraokeVocalMixParams>>(row.mix_params_json as string | undefined, {}),
      },
      createdAt: String(row.created_at),
    };
  }

  listRenders(): KaraokeRenderRecord[] {
    const rows = this.db.prepare('SELECT * FROM karaoke_renders ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToRender(r));
  }

  getRender(renderId: string): KaraokeRenderRecord | null {
    const row = this.db.prepare('SELECT * FROM karaoke_renders WHERE render_id = ?').get(renderId) as Record<string, unknown> | undefined;
    return row ? this.rowToRender(row) : null;
  }

  saveRender(render: KaraokeRenderRecord): KaraokeRenderRecord {
    this.db.prepare(`
      INSERT INTO karaoke_renders (
        render_id, stem_id, take_id, title, artist, output_format, mix_path, stems_dir,
        duration_ms, sample_rate_hz, peak_dbfs, rms_dbfs, mix_params_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      render.renderId,
      render.stemId,
      render.takeId,
      render.title,
      render.artist,
      render.outputFormat,
      render.mixPath,
      render.stemsDir,
      Math.round(render.durationMs),
      render.sampleRateHz,
      render.peakDbfs,
      render.rmsDbfs,
      JSON.stringify(render.mixParams),
      render.createdAt,
    );
    return render;
  }

  deleteRender(renderId: string): void {
    const existing = this.getRender(renderId);
    this.db.prepare('DELETE FROM karaoke_renders WHERE render_id = ?').run(renderId);
    if (existing) {
      try { rmSync(existing.mixPath, { force: true }); } catch { /* ignore */ }
      if (existing.stemsDir) {
        try { rmSync(existing.stemsDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  getTotalCacheBytes(): number {
    const row = this.db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM karaoke_stems').get() as { total: number } | undefined;
    return Number(row?.total ?? 0);
  }

  clearUnlockedCache(): { freedBytes: number; deletedStems: number } {
    const stems = this.listStems().filter((s) => !s.locked);
    let freedBytes = 0;
    for (const s of stems) {
      freedBytes += s.sizeBytes;
      this.deleteStem(s.id);
    }
    return { freedBytes, deletedStems: stems.length };
  }

  enforceCacheQuota(): void {
    const quota = this.getSettings().cacheQuotaBytes;
    if (quota <= 0) return;
    let total = this.getTotalCacheBytes();
    if (total <= quota) return;
    const unlockedOldestFirst = this.listStems()
      .filter((s) => !s.locked)
      .sort((a, b) => a.lastUsedAt.localeCompare(b.lastUsedAt));
    for (const stem of unlockedOldestFirst) {
      if (total <= quota) break;
      this.deleteStem(stem.id);
      total -= stem.sizeBytes;
    }
  }

  static fileSizeSafe(filePath: string): number {
    try {
      return statSync(filePath).size;
    } catch {
      return 0;
    }
  }

  close(): void {
    try { this.db.close(); } catch { /* ignore */ }
  }
}
