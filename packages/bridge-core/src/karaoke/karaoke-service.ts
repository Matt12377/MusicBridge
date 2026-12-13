import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_KARAOKE_VOCAL_MIX_PARAMS,
  type KaraokeAudioDeviceInfo,
  type KaraokeCommandResults,
  type KaraokeExportMixRequest,
  type KaraokeLoadStemRequest,
  type KaraokeRenderRecord,
  type KaraokeRuntimeStatus,
  type KaraokeSeparationJob,
  type KaraokeSeparationMode,
  type KaraokeSessionTelemetry,
  type KaraokeSetDeviceConfigRequest,
  type KaraokeSetGainsRequest,
  type KaraokeSetPitchRequest,
  type KaraokeSnapshot,
  type KaraokeStartRecordRequest,
  type KaraokeStartSeparationRequest,
  type KaraokeStemRecord,
  type KaraokeStopRecordRequest,
  type KaraokeTakeRecord,
  type KaraokeTransportPlayRequest,
  type KaraokeUpdateTakeMixRequest,
  type KaraokeVocalMixParams,
  type LyricsSnapshot,
} from '@music-bridge/contracts';
import { parseLocalPlaybackLrc, parsePrivateLyrics } from '../library/local-timed-lyrics.js';
import type { Logger } from '../shared/logger.js';
import { KaraokeEngineProcess } from './karaoke-engine-process.js';
import { KaraokeStore } from './karaoke-store.js';

export const KARAOKE_MODELS: Record<KaraokeSeparationMode, { ckpt: string; safetensors: string; label: string }> = {
  standard: {
    ckpt: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt',
    safetensors: 'model_bs_roformer_ep_317_sdr_12.9755.safetensors',
    label: 'BS-RoFormer SDR-12.97 (高保真全去人声)',
  },
  karaoke: {
    ckpt: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt',
    safetensors: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.safetensors',
    label: 'Mel-Band RoFormer Karaoke (去主唱保留原版和声)',
  },
};

export interface KaraokeResolvedSourceTrack {
  sourceTrackId: string;
  absolutePath: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  cueStartSec: number | null;
  cueDurationSec: number | null;
  fingerprint: string;
}

export interface KaraokeServiceOptions {
  vaultDir?: string;
  runtimeDir?: string;
  collectionDbPath?: string | null;
  karaokeEngineBinaryPath?: string | null;
  ffmpegPath?: string | null;
  privateLyricsReader?: ((trackId: string) => LyricsSnapshot | string | null) | undefined;
  onlineLyricsFetcher?: ((meta: { trackId: string; title: string; artist: string; album?: string; durationMs?: number }) => Promise<string | null>) | undefined;
  onBeforeAcquireAudioDevice?: (() => Promise<void> | void) | undefined;
  onTrackAnalyzed?: ((info: {
    sourceEntityId: string;
    title: string;
    artist: string;
    album: string;
    bpm: number | null;
    bpmConfidence: number | null;
    keyName: string | null;
    camelotKey: string | null;
    keyConfidence: number | null;
    dynamicRangeDb: number | null;
  }) => void) | undefined;
  onChanged?: ((snapshot: KaraokeSnapshot) => void) | undefined;
  logger: Logger;
}

function defaultVaultDir(): string {
  return path.join(os.homedir(), 'Music', 'MousaKaraoke');
}

function defaultRuntimeDir(): string {
  return path.join(os.homedir(), 'Library', 'Application Support', 'Mousa', 'karaoke-runtime');
}

function resolveFfmpegExecutable(explicitPath?: string | null): string | null {
  const candidates = [
    explicitPath ?? '',
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    'ffmpeg',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'ffmpeg') return c;
    if (existsSync(c)) return c;
  }
  return null;
}

function sanitizeFileSegment(raw: string): string {
  return raw
    .replace(/[\\/:*?"<>|]+/gu, '_')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 80) || 'untitled';
}

function execAsync(bin: string, args: readonly string[], timeoutMs = 180_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, [...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${path.basename(bin)} 失败: ${stderr?.trim() || err.message}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export class KaraokeService {
  readonly store: KaraokeStore;
  readonly engine: KaraokeEngineProcess;
  readonly runtimeDir: string;
  private readonly ffmpegPath: string | null;
  private readonly collectionDbPath: string | null;
  private readonly privateLyricsReader: KaraokeServiceOptions['privateLyricsReader'];
  private readonly onlineLyricsFetcher: KaraokeServiceOptions['onlineLyricsFetcher'];
  private readonly onBeforeAcquireAudioDevice: KaraokeServiceOptions['onBeforeAcquireAudioDevice'];
  private readonly onTrackAnalyzed: KaraokeServiceOptions['onTrackAnalyzed'];
  private readonly onChanged: KaraokeServiceOptions['onChanged'];
  private readonly logger: Logger;

  private devices: KaraokeAudioDeviceInfo[] = [];
  private activeJob: KaraokeSeparationJob | null = null;
  private activeChild: ChildProcess | null = null;
  private recentJobs: KaraokeSeparationJob[] = [];
  private activeStemId: string | null = null;
  private activeTakeId: string | null = null;
  private pitchSemitones = 0;
  private pitchShiftingBusy = false;
  private backingGain = 1.0;
  private guideGain = 0.0;
  private vocalGain = 1.0;
  private lastTelemetryEmitMs = 0;
  private telemetry: KaraokeSessionTelemetry = {
    state: 'idle',
    activeStemId: null,
    activeTakeId: null,
    positionMs: 0,
    durationMs: 0,
    sampleRateHz: 48000,
    inputPeakDbfs: -120,
    outputPeakDbfs: -120,
    clippedSamples: 0,
    overflowCount: 0,
    autoLatencyOffsetMs: 0,
    countInRemaining: 0,
    duplexSameClock: false,
    hasInputActive: false,
    backingGain: 1.0,
    guideGain: 0.0,
    vocalGain: 1.0,
    softwareMonitorEnabled: false,
    pitchSemitones: 0,
    pitchShiftingBusy: false,
  };

  constructor(options: KaraokeServiceOptions) {
    this.logger = options.logger;
    this.runtimeDir = options.runtimeDir ?? defaultRuntimeDir();
    this.store = new KaraokeStore(options.vaultDir ?? defaultVaultDir());
    this.engine = new KaraokeEngineProcess(options.karaokeEngineBinaryPath, options.logger);
    this.ffmpegPath = resolveFfmpegExecutable(options.ffmpegPath);
    this.collectionDbPath = options.collectionDbPath ?? null;
    this.privateLyricsReader = options.privateLyricsReader;
    this.onlineLyricsFetcher = options.onlineLyricsFetcher;
    this.onBeforeAcquireAudioDevice = options.onBeforeAcquireAudioDevice;
    this.onTrackAnalyzed = options.onTrackAnalyzed;
    this.onChanged = options.onChanged;

    const settings = this.store.getSettings();
    this.telemetry.softwareMonitorEnabled = settings.softwareMonitorEnabled;

    this.engine.setTelemetryListener((ev) => {
      this.telemetry = {
        ...this.telemetry,
        state: ev.state,
        activeStemId: this.activeStemId,
        activeTakeId: this.activeTakeId,
        positionMs: ev.positionMs,
        durationMs: ev.durationMs,
        sampleRateHz: ev.sampleRateHz,
        inputPeakDbfs: ev.inputPeakDbfs,
        outputPeakDbfs: ev.outputPeakDbfs,
        clippedSamples: ev.clippedSamples,
        overflowCount: ev.overflowCount,
        autoLatencyOffsetMs: ev.autoLatencyOffsetMs,
        countInRemaining: ev.countInRemaining,
        duplexSameClock: ev.duplexSameClock,
        hasInputActive: ev.hasInputActive,
        backingGain: this.backingGain,
        guideGain: this.guideGain,
        vocalGain: this.vocalGain,
        pitchSemitones: this.pitchSemitones,
        pitchShiftingBusy: this.pitchShiftingBusy,
      };
      const now = Date.now();
      if (now - this.lastTelemetryEmitMs >= 100) {
        this.lastTelemetryEmitMs = now;
        this.emitChanged();
      }
    });
  }

  private mlxBinPath(): string {
    return path.join(this.runtimeDir, 'venv', 'bin', 'mlx-audio-separator');
  }

  private modelsDirPath(): string {
    return path.join(this.runtimeDir, 'models');
  }

  private modelExists(mode: KaraokeSeparationMode): boolean {
    const m = KARAOKE_MODELS[mode];
    const dir = this.modelsDirPath();
    return existsSync(path.join(dir, m.safetensors)) || existsSync(path.join(dir, m.ckpt));
  }

  getRuntimeStatus(): KaraokeRuntimeStatus {
    const settings = this.store.getSettings();
    return {
      engineAvailable: this.engine.isAvailable(),
      engineVersion: this.engine.getVersion(),
      mlxRuntimeAvailable: existsSync(this.mlxBinPath()),
      ffmpegAvailable: this.ffmpegPath !== null,
      standardModelReady: this.modelExists('standard'),
      karaokeModelReady: this.modelExists('karaoke'),
      vaultDir: this.store.vaultDir,
      cacheBytes: this.store.getTotalCacheBytes(),
      cacheQuotaBytes: settings.cacheQuotaBytes,
      activeOutputDeviceUid: settings.outputDeviceUid,
      activeInputDeviceUid: settings.inputDeviceUid,
      activeInputChannelIndex: settings.inputChannelIndex,
      softwareMonitorEnabled: settings.softwareMonitorEnabled,
    };
  }

  getSnapshot(): KaraokeSnapshot {
    const settings = this.store.getSettings();
    return {
      runtime: this.getRuntimeStatus(),
      devices: [...this.devices],
      activeJob: this.activeJob ? { ...this.activeJob } : null,
      recentJobs: this.recentJobs.map((j) => ({ ...j })),
      stems: this.store.listStems(),
      takes: this.store.listTakes(),
      renders: this.store.listRenders(),
      telemetry: {
        ...this.telemetry,
        activeStemId: this.activeStemId,
        activeTakeId: this.activeTakeId,
        backingGain: this.backingGain,
        guideGain: this.guideGain,
        vocalGain: this.vocalGain,
        softwareMonitorEnabled: settings.softwareMonitorEnabled,
        pitchSemitones: this.pitchSemitones,
        pitchShiftingBusy: this.pitchShiftingBusy,
      },
    };
  }

  private emitChanged(): void {
    try {
      this.onChanged?.(this.getSnapshot());
    } catch { /* ignore */ }
  }

  async refreshDevices(): Promise<KaraokeSnapshot> {
    await this.engine.probeVersion();
    this.devices = await this.engine.listDevices();

    // Auto-prefer Apogee or a full-duplex studio interface if user has not picked one yet
    const settings = this.store.getSettings();
    if (!settings.outputDeviceUid && !settings.inputDeviceUid) {
      const studioDuplex =
        this.devices.find((d) => d.isDuplexCapable && !d.isVirtualOrLoopback && /apogee|symphony|rme|universal audio|focusrite|motu/iu.test(d.name)) ??
        this.devices.find((d) => d.isDuplexCapable && !d.isVirtualOrLoopback);
      if (studioDuplex) {
        this.store.updateSettings({
          outputDeviceUid: studioDuplex.uid,
          inputDeviceUid: studioDuplex.uid,
          inputChannelIndex: 0,
        });
      }
    }
    this.emitChanged();
    return this.getSnapshot();
  }

  async setDeviceConfig(req: KaraokeSetDeviceConfigRequest): Promise<KaraokeSnapshot> {
    const next = this.store.updateSettings({
      ...(req.outputDeviceUid !== undefined ? { outputDeviceUid: req.outputDeviceUid } : {}),
      ...(req.inputDeviceUid !== undefined ? { inputDeviceUid: req.inputDeviceUid } : {}),
      ...(req.inputChannelIndex !== undefined ? { inputChannelIndex: req.inputChannelIndex } : {}),
      ...(req.softwareMonitorEnabled !== undefined ? { softwareMonitorEnabled: req.softwareMonitorEnabled } : {}),
    });
    this.telemetry.softwareMonitorEnabled = next.softwareMonitorEnabled;
    // Reload active stem on new device if idle/paused
    if (this.activeStemId && (this.telemetry.state === 'idle' || this.telemetry.state === 'paused')) {
      try {
        await this.loadStem({ stemId: this.activeStemId, pitchSemitones: this.pitchSemitones });
      } catch (err) {
        this.logger.warn?.('karaoke device switch reload warning', { error: err instanceof Error ? err.message : String(err) });
      }
    }
    this.emitChanged();
    return this.getSnapshot();
  }

  resolveSourceTrackReadOnly(sourceTrackId: string, hints?: { title?: string; artist?: string; album?: string }): KaraokeResolvedSourceTrack {
    // Allow direct absolute file path in tests or explicit imports
    if (path.isAbsolute(sourceTrackId) && existsSync(sourceTrackId)) {
      const st = statSync(sourceTrackId);
      const fp = createHash('sha1').update(`${sourceTrackId}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 16);
      return {
        sourceTrackId,
        absolutePath: sourceTrackId,
        title: hints?.title || path.basename(sourceTrackId, path.extname(sourceTrackId)),
        artist: hints?.artist || '未知艺人',
        album: hints?.album || '',
        durationMs: 0,
        cueStartSec: null,
        cueDurationSec: null,
        fingerprint: fp,
      };
    }

    if (!this.collectionDbPath || !existsSync(this.collectionDbPath)) {
      throw new Error('本地曲库数据库不可用，无法读取原曲路径');
    }

    const db = new DatabaseSync(this.collectionDbPath, { open: true, readOnly: true });
    try {
      const row = db.prepare(`
        SELECT t.id, t.data AS track_data, a.relative, a.data AS asset_data,
               s.data AS source_root_data,
               (SELECT o.data FROM local_catalog_observations o WHERE o.track_id = t.id ORDER BY o.rowid DESC LIMIT 1) AS obs_data
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
        LEFT JOIN local_catalog_roots lcr ON lcr.id = a.root_id
        LEFT JOIN source_roots s ON s.id = COALESCE(lcr.source_root_id, a.source_root_id)
        WHERE t.id = ?
        LIMIT 1
      `).get(sourceTrackId) as {
        id: string;
        track_data: string;
        relative: string;
        asset_data: string | null;
        source_root_data: string | null;
        obs_data: string | null;
      } | undefined;

      if (!row || !row.relative || !row.source_root_data) {
        throw new Error(`在本地曲库中未找到曲目: ${sourceTrackId}`);
      }

      const rootObj = JSON.parse(row.source_root_data) as { absolutePath?: string; path?: string };
      const rootAbs = rootObj.absolutePath ?? rootObj.path ?? '';
      if (!rootAbs) throw new Error('本地曲库根目录路径缺失');

      const absolutePath = path.join(rootAbs, row.relative);
      if (!existsSync(absolutePath)) {
        throw new Error(`原音频文件当前不可访问（请检查 NAS 挂载）: ${absolutePath}`);
      }

      const trackObj = JSON.parse(row.track_data) as {
        title?: string;
        artists?: string[];
        album?: string;
        durationMs?: number;
        segment?: { startFrame?: number; endFrame?: number | null; timebaseHz?: number; startMs?: number; endMs?: number | null } | null;
      };
      const obsObj = row.obs_data ? (JSON.parse(row.obs_data) as { fields?: { title?: string; artists?: string[]; artist?: string; album?: string; durationMs?: number } }) : {};
      const fields = obsObj.fields ?? {};

      let cueStartSec: number | null = null;
      let cueDurationSec: number | null = null;
      if (trackObj.segment) {
        const seg = trackObj.segment;
        if (typeof seg.startFrame === 'number' && typeof seg.timebaseHz === 'number' && seg.timebaseHz > 0) {
          cueStartSec = Math.max(0, seg.startFrame / seg.timebaseHz);
          if (typeof seg.endFrame === 'number' && seg.endFrame > seg.startFrame) {
            cueDurationSec = (seg.endFrame - seg.startFrame) / seg.timebaseHz;
          }
        } else if (typeof seg.startMs === 'number') {
          cueStartSec = Math.max(0, seg.startMs / 1000);
          if (typeof seg.endMs === 'number' && seg.endMs > seg.startMs) {
            cueDurationSec = (seg.endMs - seg.startMs) / 1000;
          }
        }
      }

      const title = hints?.title || trackObj.title || fields.title || path.basename(row.relative, path.extname(row.relative));
      const artist =
        hints?.artist ||
        (Array.isArray(trackObj.artists) && trackObj.artists.length ? trackObj.artists.join(' / ') : '') ||
        (Array.isArray(fields.artists) && fields.artists.length ? fields.artists.join(' / ') : '') ||
        fields.artist ||
        '未知艺人';
      const album = hints?.album || trackObj.album || fields.album || '';
      const durationMs = Number(trackObj.durationMs ?? fields.durationMs ?? (cueDurationSec ? cueDurationSec * 1000 : 0));

      const st = statSync(absolutePath);
      const fp = createHash('sha1')
        .update(`${sourceTrackId}|${absolutePath}|${st.size}|${cueStartSec ?? 'full'}|${cueDurationSec ?? 'end'}`)
        .digest('hex')
        .slice(0, 16);

      return {
        sourceTrackId,
        absolutePath,
        title,
        artist,
        album,
        durationMs,
        cueStartSec,
        cueDurationSec,
        fingerprint: fp,
      };
    } finally {
      db.close();
    }
  }

  private readExistingLyrics(source: KaraokeResolvedSourceTrack): LyricsSnapshot | null {
    // 1. Check Mousa's private lyrics vault first (works for both standalone and CUE tracks!)
    try {
      const priv = this.privateLyricsReader?.(source.sourceTrackId);
      if (priv) {
        if (typeof priv === 'string') {
          const parsed = parsePrivateLyrics(priv);
          if (parsed.status === 'ready') return parsed;
        } else if (priv.status === 'ready' && priv.lines.length > 0) {
          return priv;
        }
      }
    } catch { /* ignore */ }

    // 2. Check local .lrc sidecar (for non-CUE tracks)
    if (source.cueStartSec === null) {
      const dot = source.absolutePath.lastIndexOf('.');
      if (dot > source.absolutePath.lastIndexOf(path.sep)) {
        const sidecar = `${source.absolutePath.slice(0, dot)}.lrc`;
        if (existsSync(sidecar)) {
          try {
            const parsed = parseLocalPlaybackLrc(readFileSync(sidecar));
            if (parsed.status === 'ready') return parsed;
          } catch { /* ignore */ }
        }
      }
    }
    return null;
  }

  async startSeparation(req: KaraokeStartSeparationRequest): Promise<KaraokeCommandResults['karaoke.startSeparation']> {
    const mode: KaraokeSeparationMode = req.mode ?? 'standard';
    const source = this.resolveSourceTrackReadOnly(req.sourceTrackId, {
      ...(req.title ? { title: req.title } : {}),
      ...(req.artist ? { artist: req.artist } : {}),
      ...(req.album ? { album: req.album } : {}),
    });

    // Return instant cache hit unless forceReextract is set
    if (!req.forceReextract) {
      const cached = this.store.findCachedStem(source.fingerprint, mode);
      if (cached) {
        this.store.touchStem(cached.id);
        // Refresh lyrics lazily if missing
        if (!cached.lyrics) {
          const lrc = this.readExistingLyrics(source);
          if (lrc) {
            this.store.updateStemLyrics(cached.id, lrc);
            cached.lyrics = lrc;
          }
        }
        const job: KaraokeSeparationJob = {
          jobId: `cache-${randomUUID().slice(0, 8)}`,
          sourceTrackId: source.sourceTrackId,
          title: cached.title,
          artist: cached.artist,
          mode,
          status: 'completed',
          progress: 1,
          stageText: '已命中高保真伴奏缓存，秒速就绪',
          stemId: cached.id,
          error: null,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        };
        await this.loadStem({ stemId: cached.id, pitchSemitones: 0 });
        return { job, cachedStem: cached, snapshot: this.getSnapshot() };
      }
    }

    if (this.activeJob && ['queued', 'slicing', 'separating', 'analyzing'].includes(this.activeJob.status)) {
      throw new Error(`当前正在分离「${this.activeJob.title}」，请等待完成或先取消后再试`);
    }
    if (!existsSync(this.mlxBinPath())) {
      throw new Error(`未检测到 MLX 伴奏分离环境 (${this.mlxBinPath()})`);
    }
    if (!this.ffmpegPath) {
      throw new Error('未检测到 ffmpeg，无法准备无损 48kHz 音频');
    }

    const job: KaraokeSeparationJob = {
      jobId: randomUUID(),
      sourceTrackId: source.sourceTrackId,
      title: source.title,
      artist: source.artist,
      mode,
      status: 'queued',
      progress: 0.02,
      stageText: '准备无损原曲…',
      stemId: null,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.activeJob = job;
    this.emitChanged();

    // Run asynchronously so IPC returns immediately and never stalls utility-main
    void this.executeSeparationJob(job, source);

    return { job: { ...job }, cachedStem: null, snapshot: this.getSnapshot() };
  }

  private async executeSeparationJob(job: KaraokeSeparationJob, source: KaraokeResolvedSourceTrack): Promise<void> {
    const stemId = `stem_${source.fingerprint}_${job.mode}_${Date.now().toString(36)}`;
    const stemDir = path.join(this.store.vaultDir, 'stems', stemId);
    const workDir = path.join(stemDir, '_work');
    mkdirSync(workDir, { recursive: true });

    const updateJob = (patch: Partial<KaraokeSeparationJob>) => {
      Object.assign(job, patch);
      this.emitChanged();
    };

    try {
      // Stage 1: Slice CUE segment or transcode read-only NAS track to 48kHz 24-bit WAV
      updateJob({
        status: 'slicing',
        progress: 0.08,
        stageText: source.cueStartSec !== null ? '正在从整轨 CUE 无损切片单曲…' : '正在读取无损原曲并对齐 48kHz 时钟…',
      });

      const preparedInputWav = path.join(workDir, 'input_48k.wav');
      const ffArgs: string[] = ['-y', '-nostdin'];
      if (source.cueStartSec !== null) {
        ffArgs.push('-ss', source.cueStartSec.toFixed(4));
      }
      ffArgs.push('-i', source.absolutePath);
      if (source.cueDurationSec !== null && source.cueDurationSec > 0) {
        ffArgs.push('-t', source.cueDurationSec.toFixed(4));
      }
      ffArgs.push('-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s24le', preparedInputWav);
      await execAsync(this.ffmpegPath!, ffArgs, 180_000);

      if (job.status === 'cancelled') throw new Error('任务已取消');

      // Stage 2: Run MLX RoFormer separation in short-lived low-priority GPU subprocess
      const modelMeta = KARAOKE_MODELS[job.mode];
      updateJob({
        status: 'separating',
        progress: 0.16,
        stageText: `正在用 ${modelMeta.label} 分离高保真伴奏…`,
      });

      const sepOutDir = path.join(workDir, 'stems_out');
      mkdirSync(sepOutDir, { recursive: true });

      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          this.mlxBinPath(),
          [
            preparedInputWav,
            '-m',
            modelMeta.ckpt,
            '--model_file_dir',
            this.modelsDirPath(),
            '--output_dir',
            sepOutDir,
            '--output_format',
            'WAV',
            '--sample_rate',
            '48000',
            '--save_converted_safetensors',
          ],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
            },
          },
        );
        this.activeChild = child;

        let stderrTail = '';
        const onText = (buf: Buffer) => {
          const text = buf.toString('utf8');
          stderrTail = (stderrTail + text).slice(-2000);
          // Parse tqdm percentage e.g. "MLX inference:  50%|"
          const match = /MLX inference:\s*(\d{1,3})%/u.exec(text);
          if (match) {
            const pct = Math.min(100, Math.max(0, Number(match[1])));
            updateJob({
              progress: 0.16 + (pct / 100) * 0.72,
              stageText: `${modelMeta.label} 分离进度 ${pct}%`,
            });
          }
        };
        child.stdout.on('data', onText);
        child.stderr.on('data', onText);
        child.on('error', (err) => {
          this.activeChild = null;
          reject(err);
        });
        child.on('exit', (code, signal) => {
          this.activeChild = null;
          if (job.status === 'cancelled' || signal === 'SIGTERM' || signal === 'SIGKILL') {
            reject(new Error('伴奏分离任务已取消'));
            return;
          }
          if (code !== 0) {
            reject(new Error(`MLX 分离进程退出异常 (code=${code}): ${stderrTail.slice(-300)}`));
            return;
          }
          resolve();
        });
      });

      // Locate Instrumental & Vocals output files
      const outFiles = readdirSync(sepOutDir).filter((f) => f.toLowerCase().endsWith('.wav'));
      const instFile = outFiles.find((f) => /instrumental|no_vocals|other/iu.test(f));
      const vocFile = outFiles.find((f) => /vocals/iu.test(f) && f !== instFile);
      if (!instFile) {
        throw new Error(`未找到分离输出的伴奏文件 (目录内容: ${outFiles.join(', ')})`);
      }

      const backingWavPath = path.join(stemDir, 'backing_48k.wav');
      const guideWavPath = path.join(stemDir, 'guide_vocals_48k.wav');
      copyFileSync(path.join(sepOutDir, instFile), backingWavPath);
      if (vocFile) {
        copyFileSync(path.join(sepOutDir, vocFile), guideWavPath);
      } else {
        copyFileSync(preparedInputWav, guideWavPath);
      }

      // Stage 3: Analyze original track for BPM, Musical Key/Scale, and waveform peaks (fast Accelerate vDSP!)
      updateJob({
        status: 'analyzing',
        progress: 0.91,
        stageText: '正在分析原曲调性、BPM 与伴奏波形…',
      });

      const analysis = await this.engine.analyzeWav(preparedInputWav, 240);
      const backingWave = await this.engine.computeWaveform(backingWavPath, 240);
      const lyrics = this.readExistingLyrics(source);

      // Cleanup temporary working files immediately
      try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }

      const sizeBytes = KaraokeStore.fileSizeSafe(backingWavPath) + KaraokeStore.fileSizeSafe(guideWavPath);
      const nowIso = new Date().toISOString();

      const savedStem = this.store.saveStem({
        id: stemId,
        sourceTrackId: source.sourceTrackId,
        sourceFingerprint: source.fingerprint,
        title: source.title,
        artist: source.artist,
        album: source.album,
        durationMs: analysis?.durationMs || backingWave?.durationMs || source.durationMs,
        mode: job.mode,
        modelFilename: modelMeta.ckpt,
        backingWavPath,
        guideWavPath,
        sampleRateHz: analysis?.sampleRateHz || 48000,
        bpm: analysis?.ok && analysis.bpm > 0 ? analysis.bpm : null,
        bpmConfidence: analysis?.ok ? analysis.bpmConfidence : null,
        keyName: analysis?.ok && analysis.keyName ? analysis.keyName : null,
        camelotKey: analysis?.ok && analysis.camelotKey ? analysis.camelotKey : null,
        keyConfidence: analysis?.ok ? analysis.keyConfidence : null,
        waveformPeaks: backingWave?.peaks ?? analysis?.waveformPeaks ?? [],
        lyrics,
        sizeBytes,
        createdAt: nowIso,
        lastUsedAt: nowIso,
      });

      this.store.enforceCacheQuota();

      if (analysis?.ok && (analysis.bpm > 0 || analysis.keyName)) {
        try {
          this.onTrackAnalyzed?.({
            sourceEntityId: source.sourceTrackId,
            title: source.title,
            artist: source.artist,
            album: source.album,
            bpm: analysis.bpm > 0 ? analysis.bpm : null,
            bpmConfidence: analysis.bpmConfidence,
            keyName: analysis.keyName || null,
            camelotKey: analysis.camelotKey || null,
            keyConfidence: analysis.keyConfidence,
            dynamicRangeDb: analysis.dynamicRangeDb,
          });
        } catch { /* non-fatal */ }
      }

      updateJob({
        status: 'completed',
        progress: 1,
        stageText: '高保真伴奏已就绪',
        stemId: savedStem.id,
        finishedAt: new Date().toISOString(),
      });
      this.archiveJob(job);

      // Automatically load into session if idle
      if (this.telemetry.state === 'idle') {
        try {
          await this.loadStem({ stemId: savedStem.id, pitchSemitones: 0 });
        } catch { /* ignore if no audio device connected yet */ }
      }
    } catch (err) {
      try { rmSync(stemDir, { recursive: true, force: true }); } catch { /* ignore */ }
      const message = err instanceof Error ? err.message : String(err);
      updateJob({
        status: job.status === 'cancelled' ? 'cancelled' : 'failed',
        error: message,
        stageText: job.status === 'cancelled' ? '已取消分离' : '伴奏分离失败',
        finishedAt: new Date().toISOString(),
      });
      this.archiveJob(job);
    }
  }

  private archiveJob(job: KaraokeSeparationJob): void {
    this.recentJobs = [{ ...job }, ...this.recentJobs.filter((j) => j.jobId !== job.jobId)].slice(0, 12);
    if (this.activeJob?.jobId === job.jobId) {
      this.activeJob = null;
    }
    this.emitChanged();
  }

  async cancelSeparation(): Promise<KaraokeSnapshot> {
    if (this.activeJob) {
      this.activeJob.status = 'cancelled';
      this.activeJob.stageText = '正在取消分离任务…';
      if (this.activeChild) {
        try { this.activeChild.kill('SIGTERM'); } catch { /* ignore */ }
      }
      this.emitChanged();
    }
    return this.getSnapshot();
  }

  private async resolvePitchedPaths(stem: KaraokeStemRecord, semitones: number): Promise<{ backingWavPath: string; guideWavPath: string }> {
    const clamped = Math.max(-6, Math.min(6, Math.round(semitones)));
    if (clamped === 0) {
      return { backingWavPath: stem.backingWavPath, guideWavPath: stem.guideWavPath };
    }
    const cached = this.store.getPitchCache(stem.id, clamped);
    if (cached) return cached;
    if (!this.ffmpegPath) throw new Error('未检测到 ffmpeg，无法执行升降调');

    const stemDir = path.dirname(stem.backingWavPath);
    const tag = clamped > 0 ? `p${clamped}` : `m${Math.abs(clamped)}`;
    const outBacking = path.join(stemDir, `backing_${tag}.wav`);
    const outGuide = path.join(stemDir, `guide_${tag}.wav`);
    const pitchRatio = Math.pow(2, clamped / 12);
    const tempoRatio = 1 / pitchRatio;

    const shiftOne = async (src: string, dst: string) => {
      // Try studio-grade rubberband filter first; fall back cleanly to phase-vocoder asetrate + atempo chain
      try {
        await execAsync(
          this.ffmpegPath!,
          ['-y', '-nostdin', '-i', src, '-af', `rubberband=pitch=${pitchRatio.toFixed(6)}:formant=preserved`, '-ar', String(stem.sampleRateHz), '-c:a', 'pcm_s24le', dst],
          120_000,
        );
      } catch {
        const shiftedSr = Math.round(stem.sampleRateHz * pitchRatio);
        await execAsync(
          this.ffmpegPath!,
          [
            '-y', '-nostdin', '-i', src,
            '-af', `asetrate=${shiftedSr},aresample=${stem.sampleRateHz},atempo=${tempoRatio.toFixed(6)}`,
            '-ar', String(stem.sampleRateHz), '-c:a', 'pcm_s24le', dst,
          ],
          120_000,
        );
      }
    };

    this.pitchShiftingBusy = true;
    this.emitChanged();
    try {
      await shiftOne(stem.backingWavPath, outBacking);
      if (existsSync(stem.guideWavPath)) {
        await shiftOne(stem.guideWavPath, outGuide);
      }
      this.store.savePitchCache(stem.id, clamped, outBacking, existsSync(outGuide) ? outGuide : '');
      return { backingWavPath: outBacking, guideWavPath: existsSync(outGuide) ? outGuide : stem.guideWavPath };
    } finally {
      this.pitchShiftingBusy = false;
      this.emitChanged();
    }
  }

  async loadStem(req: KaraokeLoadStemRequest): Promise<KaraokeSnapshot> {
    const stem = this.store.getStem(req.stemId);
    if (!stem) throw new Error('伴奏记录不存在');
    if (!existsSync(stem.backingWavPath)) throw new Error('伴奏 WAV 文件已缺失，请重新提取');

    const semitones = req.pitchSemitones ?? 0;
    const paths = await this.resolvePitchedPaths(stem, semitones);
    const settings = this.store.getSettings();

    this.activeStemId = stem.id;
    this.pitchSemitones = semitones;
    this.store.touchStem(stem.id);

    const takes = this.store.listTakes(stem.id);
    const latestTake = takes[0] ?? null;
    this.activeTakeId = latestTake?.takeId ?? null;

    if (this.engine.isAvailable()) {
      const loaded = await this.engine.sessionLoad({
        outputDeviceUid: settings.outputDeviceUid,
        inputDeviceUid: settings.inputDeviceUid,
        inputChannelIndex: settings.inputChannelIndex,
        requestedSampleRateHz: stem.sampleRateHz,
        backingWavPath: paths.backingWavPath,
        ...(existsSync(paths.guideWavPath) ? { guideWavPath: paths.guideWavPath } : {}),
        ...(latestTake?.auditionWetWavPath && existsSync(latestTake.auditionWetWavPath)
          ? { vocalAuditionPath: latestTake.auditionWetWavPath }
          : {}),
        backingGain: this.backingGain,
        guideGain: this.guideGain,
        vocalGain: this.vocalGain,
        softwareMonitorEnabled: settings.softwareMonitorEnabled,
      });
      this.telemetry = {
        ...this.telemetry,
        state: 'idle',
        positionMs: 0,
        durationMs: loaded.durationMs || stem.durationMs,
        sampleRateHz: loaded.sampleRateHz,
        autoLatencyOffsetMs: loaded.autoLatencyOffsetMs,
        duplexSameClock: loaded.duplexSameClock,
      };
    }

    this.emitChanged();
    return this.getSnapshot();
  }

  async setPitch(req: KaraokeSetPitchRequest): Promise<KaraokeSnapshot> {
    if (this.telemetry.state === 'recording' || this.telemetry.state === 'count_in') {
      throw new Error('录音进行中无法升降调，请先停止录音');
    }
    return this.loadStem({ stemId: req.stemId, pitchSemitones: req.semitones });
  }

  async transportPlay(req: KaraokeTransportPlayRequest = {}): Promise<KaraokeSnapshot> {
    if (!this.activeStemId) throw new Error('请先选择或提取一首伴奏');
    await this.onBeforeAcquireAudioDevice?.();

    if (req.auditionTakeId !== undefined) {
      this.activeTakeId = req.auditionTakeId;
      const take = req.auditionTakeId ? this.store.getTake(req.auditionTakeId) : null;
      const wav = take?.auditionWetWavPath && existsSync(take.auditionWetWavPath)
        ? take.auditionWetWavPath
        : take?.rawVocalWavPath ?? '';
      await this.engine.sessionReloadVocalAudition(wav);
    }

    await this.engine.sessionPlay(req.startPositionMs ?? this.telemetry.positionMs);
    this.telemetry.state = 'playing';
    this.emitChanged();
    return this.getSnapshot();
  }

  async transportPause(): Promise<KaraokeSnapshot> {
    await this.engine.sessionPause();
    if (this.telemetry.state === 'playing') this.telemetry.state = 'paused';
    this.emitChanged();
    return this.getSnapshot();
  }

  async transportResume(): Promise<KaraokeSnapshot> {
    await this.onBeforeAcquireAudioDevice?.();
    await this.engine.sessionResume();
    if (this.telemetry.state === 'paused') this.telemetry.state = 'playing';
    this.emitChanged();
    return this.getSnapshot();
  }

  async transportSeek(positionMs: number): Promise<KaraokeSnapshot> {
    await this.engine.sessionSeek(positionMs);
    this.telemetry.positionMs = positionMs;
    this.emitChanged();
    return this.getSnapshot();
  }

  async transportStop(): Promise<KaraokeSnapshot> {
    await this.engine.sessionStop();
    this.telemetry.state = 'idle';
    this.telemetry.positionMs = 0;
    this.emitChanged();
    return this.getSnapshot();
  }

  async setGains(req: KaraokeSetGainsRequest): Promise<KaraokeSnapshot> {
    if (req.backingGain !== undefined) this.backingGain = Math.max(0, Math.min(2, req.backingGain));
    if (req.guideGain !== undefined) this.guideGain = Math.max(0, Math.min(2, req.guideGain));
    if (req.vocalGain !== undefined) this.vocalGain = Math.max(0, Math.min(2, req.vocalGain));
    if (req.softwareMonitorEnabled !== undefined) {
      this.store.updateSettings({ softwareMonitorEnabled: req.softwareMonitorEnabled });
      this.telemetry.softwareMonitorEnabled = req.softwareMonitorEnabled;
    }
    await this.engine.sessionSetGains({
      backingGain: this.backingGain,
      guideGain: this.guideGain,
      vocalGain: this.vocalGain,
      ...(req.softwareMonitorEnabled !== undefined ? { softwareMonitorEnabled: req.softwareMonitorEnabled } : {}),
      ...(req.softwareMonitorGain !== undefined ? { softwareMonitorGain: req.softwareMonitorGain } : {}),
    });
    this.emitChanged();
    return this.getSnapshot();
  }

  async startRecord(req: KaraokeStartRecordRequest = {}): Promise<KaraokeSnapshot> {
    if (!this.activeStemId) throw new Error('请先加载一首高保真伴奏再开始录歌');
    const stem = this.store.getStem(this.activeStemId);
    if (!stem) throw new Error('当前伴奏已失效');

    await this.onBeforeAcquireAudioDevice?.();
    const bpm = req.bpm ?? stem.bpm ?? 100;
    const beats = req.countInBeats ?? 4;
    const startMs = req.startPositionMs ?? 0;

    await this.engine.sessionStartRecord(startMs, beats, bpm);
    this.telemetry.state = beats > 0 ? 'count_in' : 'recording';
    this.telemetry.positionMs = startMs;
    this.emitChanged();
    return this.getSnapshot();
  }

  async stopRecord(req: KaraokeStopRecordRequest = {}): Promise<KaraokeCommandResults['karaoke.stopRecord']> {
    if (!this.activeStemId) {
      await this.engine.sessionStop();
      return { take: null, snapshot: this.getSnapshot() };
    }
    const stem = this.store.getStem(this.activeStemId);
    if (!stem) throw new Error('当前伴奏已失效');

    const takeId = `take_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const takeDir = path.join(this.store.vaultDir, 'takes', takeId);
    mkdirSync(takeDir, { recursive: true });
    const rawVocalWavPath = path.join(takeDir, 'vocal_raw_24bit.wav');

    const stopRes = await this.engine.sessionStopRecord(rawVocalWavPath);
    this.telemetry.state = 'idle';

    if (!stopRes.ok || stopRes.recordedFrames === 0) {
      try { rmSync(takeDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this.emitChanged();
      return { take: null, snapshot: this.getSnapshot() };
    }

    const takeNumber = this.store.nextTakeNumber(stem.id);
    const mixParams: KaraokeVocalMixParams = {
      ...DEFAULT_KARAOKE_VOCAL_MIX_PARAMS,
      pitchSemitones: this.pitchSemitones,
    };

    // Pre-render audition wet vocal immediately so NDH 30 mix review works in 1 click
    const auditionWetWavPath = path.join(takeDir, 'vocal_wet_audition.wav');
    const auditionMixTmp = path.join(takeDir, '_audition_mix_tmp.wav');
    const backingPaths = await this.resolvePitchedPaths(stem, this.pitchSemitones);

    const mixRes = await this.engine.renderMix({
      backingWavPath: backingPaths.backingWavPath,
      vocalWavPath: rawVocalWavPath,
      outputMixWavPath: auditionMixTmp,
      outputVocalWetWavPath: auditionWetWavPath,
      params: mixParams,
    });
    try { rmSync(auditionMixTmp, { force: true }); } catch { /* ignore */ }

    const wave = await this.engine.computeWaveform(rawVocalWavPath, 240);

    const savedTake = this.store.saveTake({
      takeId,
      stemId: stem.id,
      takeNumber,
      label: req.label?.trim() || `Take ${takeNumber}`,
      rawVocalWavPath,
      auditionWetWavPath: mixRes.ok && existsSync(auditionWetWavPath) ? auditionWetWavPath : null,
      sampleRateHz: stopRes.sampleRateHz,
      durationMs: stopRes.durationMs,
      peakDbfs: stopRes.peakDbfs,
      autoLatencyOffsetMs: stopRes.autoLatencyOffsetMs,
      clippedSamples: stopRes.clippedSamples,
      overflowCount: stopRes.overflowCount,
      mixParams,
      waveformPeaks: wave?.peaks ?? [],
      createdAt: new Date().toISOString(),
    });

    this.activeTakeId = savedTake.takeId;
    if (savedTake.auditionWetWavPath) {
      await this.engine.sessionReloadVocalAudition(savedTake.auditionWetWavPath);
    }

    this.emitChanged();
    return { take: savedTake, snapshot: this.getSnapshot() };
  }

  async updateTakeMix(req: KaraokeUpdateTakeMixRequest): Promise<KaraokeCommandResults['karaoke.updateTakeMix']> {
    const take = this.store.getTake(req.takeId);
    if (!take) throw new Error('录音轨不存在');
    const stem = this.store.getStem(take.stemId);
    if (!stem) throw new Error('关联伴奏不存在');

    const nextParams: KaraokeVocalMixParams = {
      ...take.mixParams,
      ...req.mixParams,
    };

    let nextAuditionPath = take.auditionWetWavPath;
    if (req.renderAudition !== false) {
      const takeDir = path.dirname(take.rawVocalWavPath);
      const wetPath = path.join(takeDir, 'vocal_wet_audition.wav');
      const tmpMix = path.join(takeDir, '_audition_mix_tmp.wav');
      const paths = await this.resolvePitchedPaths(stem, nextParams.pitchSemitones);
      const mixRes = await this.engine.renderMix({
        backingWavPath: paths.backingWavPath,
        vocalWavPath: take.rawVocalWavPath,
        outputMixWavPath: tmpMix,
        outputVocalWetWavPath: wetPath,
        params: nextParams,
      });
      try { rmSync(tmpMix, { force: true }); } catch { /* ignore */ }
      if (mixRes.ok && existsSync(wetPath)) {
        nextAuditionPath = wetPath;
      }
    }

    const updated = this.store.saveTake({
      ...take,
      mixParams: nextParams,
      auditionWetWavPath: nextAuditionPath,
    });

    if (this.activeTakeId === updated.takeId && nextAuditionPath && existsSync(nextAuditionPath)) {
      await this.engine.sessionReloadVocalAudition(nextAuditionPath);
    }

    this.emitChanged();
    return { take: updated, snapshot: this.getSnapshot() };
  }

  async deleteTake(takeId: string): Promise<KaraokeSnapshot> {
    if (this.activeTakeId === takeId) {
      this.activeTakeId = null;
      await this.engine.sessionReloadVocalAudition('');
    }
    this.store.deleteTake(takeId);
    this.emitChanged();
    return this.getSnapshot();
  }

  async exportMix(req: KaraokeExportMixRequest): Promise<KaraokeCommandResults['karaoke.exportMix']> {
    const take = this.store.getTake(req.takeId);
    if (!take) throw new Error('录音轨不存在');
    const stem = this.store.getStem(take.stemId);
    if (!stem) throw new Error('关联伴奏不存在');

    const format = req.format ?? 'flac';
    const renderId = `rnd_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const baseName = sanitizeFileSegment(req.customTitle?.trim() || `${stem.title} - ${stem.artist} (${take.label})`);
    const renderDir = path.join(this.store.vaultDir, 'renders');
    mkdirSync(renderDir, { recursive: true });

    const mixWavPath = path.join(renderDir, `${baseName}_${renderId}.wav`);
    const stemsDir = req.includeStemsFolder ? path.join(renderDir, `${baseName}_${renderId}_stems`) : null;
    if (stemsDir) mkdirSync(stemsDir, { recursive: true });
    const wetWavPath = stemsDir ? path.join(stemsDir, 'vocal_wet_24bit.wav') : undefined;

    const paths = await this.resolvePitchedPaths(stem, take.mixParams.pitchSemitones);
    const res = await this.engine.renderMix({
      backingWavPath: paths.backingWavPath,
      ...(take.mixParams.guideGainDb > -59 && existsSync(paths.guideWavPath) ? { guideWavPath: paths.guideWavPath } : {}),
      vocalWavPath: take.rawVocalWavPath,
      outputMixWavPath: mixWavPath,
      ...(wetWavPath ? { outputVocalWetWavPath: wetWavPath } : {}),
      params: take.mixParams,
    });
    if (!res.ok) throw new Error(res.error ?? '无损混音导出失败');

    let finalMixPath = mixWavPath;
    if (format === 'flac' && this.ffmpegPath) {
      const flacPath = path.join(renderDir, `${baseName}_${renderId}.flac`);
      await execAsync(
        this.ffmpegPath,
        [
          '-y', '-nostdin', '-i', mixWavPath,
          '-c:a', 'flac', '-compression_level', '5',
          '-metadata', `title=${req.customTitle?.trim() || `${stem.title} (翻唱)`}`,
          '-metadata', `artist=${stem.artist}`,
          '-metadata', 'album=Mousa 个人翻唱作品',
          flacPath,
        ],
        120_000,
      );
      try { rmSync(mixWavPath, { force: true }); } catch { /* ignore */ }
      finalMixPath = flacPath;
    }

    if (stemsDir) {
      copyFileSync(paths.backingWavPath, path.join(stemsDir, 'backing_24bit.wav'));
      copyFileSync(take.rawVocalWavPath, path.join(stemsDir, 'vocal_raw_24bit.wav'));
      copyFileSync(finalMixPath, path.join(stemsDir, `mixdown.${format}`));
    }

    const saved = this.store.saveRender({
      renderId,
      stemId: stem.id,
      takeId: take.takeId,
      title: req.customTitle?.trim() || `${stem.title} (${take.label})`,
      artist: stem.artist,
      outputFormat: format,
      mixPath: finalMixPath,
      stemsDir,
      durationMs: res.durationMs,
      sampleRateHz: res.sampleRateHz,
      peakDbfs: res.peakDbfs,
      rmsDbfs: res.rmsDbfs,
      mixParams: take.mixParams,
      createdAt: new Date().toISOString(),
    });

    this.emitChanged();
    return { render: saved, snapshot: this.getSnapshot() };
  }

  async deleteRender(renderId: string): Promise<KaraokeSnapshot> {
    this.store.deleteRender(renderId);
    this.emitChanged();
    return this.getSnapshot();
  }

  async deleteStem(stemId: string): Promise<KaraokeSnapshot> {
    if (this.activeStemId === stemId) {
      await this.transportStop();
      this.activeStemId = null;
      this.activeTakeId = null;
    }
    this.store.deleteStem(stemId);
    this.emitChanged();
    return this.getSnapshot();
  }

  async clearUnlockedCache(): Promise<KaraokeCommandResults['karaoke.clearUnlockedCache']> {
    const result = this.store.clearUnlockedCache();
    if (this.activeStemId && !this.store.getStem(this.activeStemId)) {
      await this.transportStop();
      this.activeStemId = null;
      this.activeTakeId = null;
    }
    this.emitChanged();
    return { ...result, snapshot: this.getSnapshot() };
  }

  async fetchLyrics(stemId: string): Promise<KaraokeSnapshot> {
    const stem = this.store.getStem(stemId);
    if (!stem) throw new Error('伴奏记录不存在');

    // First try local private lyrics / sidecar
    try {
      const source = this.resolveSourceTrackReadOnly(stem.sourceTrackId, {
        title: stem.title,
        artist: stem.artist,
        album: stem.album,
      });
      const localLrc = this.readExistingLyrics(source);
      if (localLrc) {
        this.store.updateStemLyrics(stem.id, localLrc);
        this.emitChanged();
        return this.getSnapshot();
      }
    } catch { /* fallback to online */ }

    if (this.onlineLyricsFetcher) {
      const text = await this.onlineLyricsFetcher({
        trackId: stem.sourceTrackId,
        title: stem.title,
        artist: stem.artist,
        album: stem.album,
        durationMs: stem.durationMs,
      });
      if (text) {
        const parsed = parsePrivateLyrics(text);
        if (parsed.status === 'ready') {
          this.store.updateStemLyrics(stem.id, parsed);
          this.emitChanged();
          return this.getSnapshot();
        }
      }
    }
    return this.getSnapshot();
  }

  async close(): Promise<void> {
    if (this.activeChild) {
      try { this.activeChild.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await this.engine.shutdown();
    this.store.close();
  }
}
