/**
 * Mousa 7.1 Unified Background Engine & Native Acoustic Model Manager.
 *
 * Responsibilities:
 *  1. Manage ~/Library/Application Support/Mousa/models/clap-fp16-v1/ (audio + text FP16 towers, ~388 MB).
 *  2. Provide 3 portable installation channels for new Macs:
 *       - Online HTTP Range resumable download with SHA-256 verification
 *       - Local `.mousa-model` zip import
 *       - LAN peer sync (e.g., M5 Ultra -> M2 Max over existing port 45391, models + optional acoustic index)
 *  3. Spawn & supervise native `mousa-acoustic-worker` (zero Python, CoreML ANE + Accelerate DSP)
 *     with pause/resume/policy controls and automatic yield on Hi-Res playback or 7.0 Room Acoustics measurement.
 *  4. Aggregate live snapshots across ALL Mousa background tasks (acoustic-index, library-scan,
 *     artwork-queue, duration-scan, loudness-scan, lyrics-batch, cue-split-batch, genre-enrichment, sacd-extract).
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildHostWorkerPresets,
  type AcousticModelRuntimeSnapshot,
  type AcousticModelState,
  type AcousticWorkerPolicy,
  type BackgroundEngineSnapshot,
  type BackgroundTaskControlAction,
  type BackgroundTaskId,
  type BackgroundTaskSnapshot,
  type BackgroundTaskState,
} from '@music-bridge/contracts';

const DEFAULT_MODEL_ID = 'clap-music-speech-fp16-v1';
const HOST_HW = buildHostWorkerPresets(os.cpus().length);
const HOST_MEMORY_GB = Math.max(1, Math.round(os.totalmem() / (1024 ** 3)));
const DEFAULT_POLICY: AcousticWorkerPolicy = {
  mode: 'balanced',
  maxWorkers: HOST_HW.recommended,
  yieldOnHiResPlayback: true,
  pauseOnAcousticsMeasurement: true,
  autoIndexNewTracks: true,
};

export type BackgroundTaskControlProbeResult = boolean | { ok: boolean; message?: string };

export interface BackgroundEngineExternalProbes {
  getLibraryScanStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlLibraryScan?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getArtworkQueueStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlArtworkQueue?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getDurationScanStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlDurationScan?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getLoudnessScanStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlLoudnessScan?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getLyricsBatchStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlLyricsBatch?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getCueSplitBatchStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlCueSplitBatch?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getGenreEnrichStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlGenreEnrich?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getSacdExtractStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlSacdExtract?: (action: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>;
  getAudioIndexStats?: () => {
    indexVersion?: string;
    schemaVersion?: number;
    trackCount: number;
    cueTrackCount: number;
    updatedAt?: number;
  } | null;
  getTotalCatalogTracks?: () => number;
  getPendingAcousticTrackCount?: () => number;
  reloadAudioIndex?: () => Promise<void> | void;
  isHiResPlaybackActive?: () => boolean;
  isAcousticsMeasurementActive?: () => boolean;
  onPolicyChanged?: (effectiveWorkers: number, policy: AcousticWorkerPolicy) => void;
  onSnapshotChanged?: (snapshot: BackgroundEngineSnapshot) => void;
}

export interface BackgroundEngineManagerOptions {
  dataDir: string;
  modelsDir?: string;
  workerBinaryPath?: string;
  ffmpegBinaryPath?: string;
  probes?: BackgroundEngineExternalProbes;
}

interface InstalledModelManifest {
  modelId: string;
  displayName?: string;
  precision?: 'fp16' | 'int8';
  format?: 'coreml-fp16' | 'onnx-fp16';
  hasAudioTower: boolean;
  hasTextTower: boolean;
  audioTowerFile?: string;
  textTowerFile?: string;
  prototypesFile?: string;
  melFilterbankFile?: string;
  audioTowerBytes?: number;
  textTowerBytes?: number;
  totalSizeBytes?: number;
  sha256?: Record<string, string>;
}

function dirSizeBytes(targetPath: string): number {
  try {
    const st = fs.statSync(targetPath);
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    let total = 0;
    for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += dirSizeBytes(path.join(targetPath, ent.name));
    }
    return total;
  } catch {
    return 0;
  }
}

export class BackgroundEngineManager {
  private readonly dataDir: string;
  private readonly modelsRoot: string;
  private readonly modelInstallDir: string;
  private readonly policyFile: string;
  private readonly workerBinaryPath: string | undefined;
  private readonly ffmpegBinaryPath: string | undefined;
  private readonly probes: BackgroundEngineExternalProbes;

  private policy: AcousticWorkerPolicy;
  private modelState: AcousticModelState = 'not_installed';
  private modelError: string | undefined;
  private transferProgressPct: number | undefined;
  private transferDetail: string | undefined;
  private installedManifest: InstalledModelManifest | null = null;

  private acousticTaskState: BackgroundTaskState = 'idle';
  private acousticCurrent = 0;
  private acousticTotal = 0;
  private acousticRatePerSec: number | undefined;
  private acousticStartedAt: number | undefined;
  private acousticDetail: string | undefined;
  private acousticError: string | undefined;
  private acousticPausedByUser = false;
  /** BG01: 仅在向子进程下发 SIGSTOP 实际生效后置 true，避免界面虚报“让行”但后台继续推进。 */
  private acousticYieldPaused = false;
  private activeWorker: ChildProcess | null = null;
  private yieldWatchTimer: ReturnType<typeof setInterval> | null = null;
  private transferAbort: AbortController | null = null;
  private lastEmitAt = 0;

  constructor(options: BackgroundEngineManagerOptions) {
    this.dataDir = options.dataDir;
    this.modelsRoot = options.modelsDir ?? path.join(path.dirname(options.dataDir), 'models');
    this.modelInstallDir = path.join(this.modelsRoot, DEFAULT_MODEL_ID);
    this.policyFile = path.join(this.dataDir, 'background-engines.policy.json');
    this.workerBinaryPath = options.workerBinaryPath;
    this.ffmpegBinaryPath = options.ffmpegBinaryPath;
    this.probes = options.probes ?? {};
    this.policy = this.loadPolicy();
    this.refreshInstalledModelState();
  }

  private clampWorkers(n: unknown): number {
    const num = Math.floor(Number(n));
    if (!Number.isFinite(num) || num < 1) return HOST_HW.recommended;
    return Math.min(HOST_HW.maxAllowed, num);
  }

  private loadPolicy(): AcousticWorkerPolicy {
    try {
      const raw = JSON.parse(fs.readFileSync(this.policyFile, 'utf8')) as Partial<AcousticWorkerPolicy>;
      return {
        mode: raw.mode === 'idle_only' || raw.mode === 'balanced' || raw.mode === 'turbo' ? raw.mode : DEFAULT_POLICY.mode,
        maxWorkers: raw.maxWorkers !== undefined ? this.clampWorkers(raw.maxWorkers) : DEFAULT_POLICY.maxWorkers,
        yieldOnHiResPlayback: raw.yieldOnHiResPlayback ?? DEFAULT_POLICY.yieldOnHiResPlayback,
        pauseOnAcousticsMeasurement: raw.pauseOnAcousticsMeasurement ?? DEFAULT_POLICY.pauseOnAcousticsMeasurement,
        autoIndexNewTracks: raw.autoIndexNewTracks ?? DEFAULT_POLICY.autoIndexNewTracks,
      };
    } catch {
      return { ...DEFAULT_POLICY };
    }
  }

  public getEffectiveWorkerCount(): number {
    if (this.policy.mode === 'idle_only') return Math.min(2, this.policy.maxWorkers);
    return this.clampWorkers(this.policy.maxWorkers);
  }

  private savePolicy(): void {
    try {
      fs.mkdirSync(path.dirname(this.policyFile), { recursive: true });
      fs.writeFileSync(this.policyFile, JSON.stringify(this.policy, null, 2) + '\n', 'utf8');
    } catch {
      // ignore non-fatal persistence failure
    }
  }

  public getModelInstallDir(): string {
    return this.modelInstallDir;
  }

  public getWorkerBinaryPath(): string | undefined {
    if (this.workerBinaryPath && fs.existsSync(this.workerBinaryPath)) return this.workerBinaryPath;
    return undefined;
  }

  public refreshInstalledModelState(): void {
    if (this.modelState === 'downloading' || this.modelState === 'lan_syncing' || this.modelState === 'importing' || this.modelState === 'verifying') {
      return;
    }
    const manifestPath = path.join(this.modelInstallDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      this.installedManifest = null;
      this.modelState = 'not_installed';
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as InstalledModelManifest;
      const audioFile = parsed.audioTowerFile ? path.join(this.modelInstallDir, parsed.audioTowerFile) : null;
      const textFile = parsed.textTowerFile ? path.join(this.modelInstallDir, parsed.textTowerFile) : null;
      const hasAudio = Boolean(audioFile && fs.existsSync(audioFile));
      const hasText = Boolean(textFile && fs.existsSync(textFile));
      if (!hasAudio) {
        this.installedManifest = null;
        this.modelState = 'error';
        this.modelError = '模型清单存在但缺少音频编码塔文件';
        return;
      }
      this.installedManifest = {
        ...parsed,
        hasAudioTower: hasAudio,
        hasTextTower: hasText,
        audioTowerBytes: parsed.audioTowerBytes ?? (audioFile ? dirSizeBytes(audioFile) : 0),
        textTowerBytes: parsed.textTowerBytes ?? (textFile && hasText ? dirSizeBytes(textFile) : 0),
        totalSizeBytes: dirSizeBytes(this.modelInstallDir),
      };
      this.modelState = 'ready';
      this.modelError = undefined;
    } catch (err) {
      this.installedManifest = null;
      this.modelState = 'error';
      this.modelError = err instanceof Error ? err.message : '模型清单损坏';
    }
  }

  public isTextTowerReady(): boolean {
    this.refreshInstalledModelState();
    return this.modelState === 'ready'
      && Boolean(this.installedManifest?.hasTextTower)
      && Boolean(this.getWorkerBinaryPath());
  }

  /**
   * Encode an English acoustic/vibe prompt into a normalized 512-dim FP32 embedding using the
   * installed native `mousa-acoustic-worker` + retained FP16 CLAP Text Tower.
   * Returns null gracefully if text tower or worker is not yet installed.
   */
  public async encodeTextPrompt(promptEn: string): Promise<Float32Array | null> {
    if (!this.isTextTowerReady()) return null;
    const bin = this.getWorkerBinaryPath();
    if (!bin) return null;
    const text = promptEn.trim();
    if (!text) return null;

    return new Promise(resolve => {
      const child = spawn(bin, ['--encode-text', '--model-dir', this.modelInstallDir, '--text', text], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        resolve(null);
      }, 8000);
      child.stdout?.on('data', chunk => { stdout += String(chunk); });
      child.on('error', () => { clearTimeout(timer); resolve(null); });
      child.on('close', code => {
        clearTimeout(timer);
        if (code !== 0) { resolve(null); return; }
        try {
          const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; embedding?: number[] };
          if (parsed.ok && Array.isArray(parsed.embedding) && parsed.embedding.length === 512) {
            resolve(new Float32Array(parsed.embedding));
            return;
          }
        } catch {
          // ignore malformed output
        }
        resolve(null);
      });
    });
  }

  private getYieldingReason(): 'hires_playback' | 'acoustics_measurement' | null {
    if (this.policy.pauseOnAcousticsMeasurement && this.probes.isAcousticsMeasurementActive?.()) {
      return 'acoustics_measurement';
    }
    if (this.policy.yieldOnHiResPlayback && this.probes.isHiResPlaybackActive?.()) {
      return 'hires_playback';
    }
    return null;
  }

  /** BG01: 将声学测量让行信号真实下发到原生子进程（SIGSTOP / SIGCONT），尊重人工暂停优先权。 */
  public syncAcousticYieldState(): boolean {
    const shouldYield = Boolean(
      this.policy.pauseOnAcousticsMeasurement && this.probes.isAcousticsMeasurementActive?.(),
    );
    const worker = this.activeWorker;
    if (!worker) {
      this.acousticYieldPaused = false;
      return false;
    }
    if (shouldYield) {
      if (!this.acousticYieldPaused && !this.acousticPausedByUser && this.acousticTaskState === 'running') {
        try {
          if (worker.kill('SIGSTOP')) {
            this.acousticYieldPaused = true;
            this.acousticDetail = '听音室声学测量进行中，已真实暂停声学索引进程让行';
            return true;
          }
        } catch {
          // 进程已退出或信号下发失败，不虚报让行
        }
      }
      return false;
    }
    // 声学测量结束后自动恢复（若期间用户手动按了暂停，则严格保持 paused 不擅自恢复）
    if (this.acousticYieldPaused) {
      this.acousticYieldPaused = false;
      if (!this.acousticPausedByUser && this.acousticTaskState === 'running') {
        try {
          worker.kill('SIGCONT');
          this.acousticDetail = '声学测量已结束，已恢复声学索引任务';
          return true;
        } catch {
          // ignore
        }
      }
    }
    return false;
  }

  public notifyYieldStateChanged(): void {
    const changed = this.syncAcousticYieldState();
    if (changed) this.emitChanged(true);
  }

  private stopYieldWatchTimer(): void {
    if (this.yieldWatchTimer) {
      clearInterval(this.yieldWatchTimer);
      this.yieldWatchTimer = null;
    }
  }

  private startYieldWatchTimer(): void {
    this.stopYieldWatchTimer();
    this.yieldWatchTimer = setInterval(() => {
      if (!this.activeWorker) {
        this.stopYieldWatchTimer();
        return;
      }
      if (this.syncAcousticYieldState()) {
        this.emitChanged(true);
      }
    }, 250);
    this.yieldWatchTimer.unref();
  }

  public getSnapshot(): BackgroundEngineSnapshot {
    this.refreshInstalledModelState();
    this.syncAcousticYieldState();
    const now = Date.now();
    const yieldingReason = this.getYieldingReason();
    const idxStats = this.probes.getAudioIndexStats?.() ?? null;
    const rawCatalog = this.probes.getTotalCatalogTracks?.() ?? 0;
    const indexedCount = idxStats?.trackCount ?? 0;
    const probedPending = this.probes.getPendingAcousticTrackCount?.();
    const pendingCount = probedPending !== undefined
      ? Math.max(0, probedPending)
      : Math.max(0, Math.max(rawCatalog, indexedCount) - indexedCount);
    const totalCatalog = Math.max(rawCatalog, indexedCount + pendingCount);
    const workerPresent = Boolean(this.getWorkerBinaryPath());

    const acousticModel: AcousticModelRuntimeSnapshot = {
      modelId: this.installedManifest?.modelId ?? DEFAULT_MODEL_ID,
      displayName: this.installedManifest?.displayName ?? 'CLAP 音乐声学双塔模型 (FP16 音频 + 文本)',
      precision: this.installedManifest?.precision ?? 'fp16',
      format: this.installedManifest?.format ?? 'coreml-fp16',
      hasAudioTower: this.installedManifest?.hasAudioTower ?? false,
      hasTextTower: this.installedManifest?.hasTextTower ?? false,
      audioTowerBytes: this.installedManifest?.audioTowerBytes ?? 144_200_000,
      textTowerBytes: this.installedManifest?.textTowerBytes ?? 262_800_000,
      totalSizeBytes: this.installedManifest?.totalSizeBytes ?? 0,
      installDir: this.modelInstallDir,
      state: this.modelState,
      ...(this.transferProgressPct !== undefined ? { transferProgressPct: this.transferProgressPct } : {}),
      ...(this.transferDetail ? { transferDetail: this.transferDetail } : {}),
      ...(this.modelError ? { error: this.modelError } : {}),
      workerBinaryPresent: workerPresent,
      workerBackend: workerPresent
        ? (this.installedManifest?.format === 'onnx-fp16' ? 'onnx-coreml' : 'coreml-ane')
        : 'dsp-fallback',
      ...(idxStats?.indexVersion ? { indexVersion: idxStats.indexVersion } : {}),
      ...(idxStats?.schemaVersion !== undefined ? { indexSchemaVersion: idxStats.schemaVersion } : {}),
      indexedTrackCount: indexedCount,
      indexedCueCount: idxStats?.cueTrackCount ?? 0,
      totalCatalogTracks: totalCatalog,
      pendingTrackCount: pendingCount,
      ...(idxStats?.updatedAt ? { lastIndexedAt: idxStats.updatedAt } : {}),
      policy: { ...this.policy },
    };

    // BG01: 仅在实际收到 SIGSTOP 生效回执（acousticYieldPaused=true）时才展示“让行”状态
    const effectiveAcousticState: BackgroundTaskState =
      this.acousticTaskState === 'running' && this.acousticYieldPaused
        ? 'yielding'
        : this.acousticTaskState;

    const isAcousticActive = this.acousticTaskState === 'running' || this.acousticTaskState === 'paused';
    const acousticDisplayCurrent = isAcousticActive ? this.acousticCurrent : indexedCount;
    const acousticDisplayTotal = isAcousticActive ? this.acousticTotal : Math.max(indexedCount, indexedCount + pendingCount);
    const acousticPct = acousticDisplayTotal > 0
      ? Math.min(100, Math.round((acousticDisplayCurrent / acousticDisplayTotal) * 1000) / 10)
      : 0;

    const tasks: BackgroundTaskSnapshot[] = [
      {
        id: 'acoustic-index',
        label: '声学向量与流派引擎',
        description: 'CLAP 原生音频/文本双塔向量提取与发烧 DSP 分析',
        state: effectiveAcousticState,
        current: acousticDisplayCurrent,
        total: acousticDisplayTotal,
        progressPct: acousticPct,
        ...(this.acousticRatePerSec !== undefined ? { ratePerSec: this.acousticRatePerSec } : {}),
        ...(this.acousticRatePerSec && this.acousticRatePerSec > 0 && this.acousticTotal > this.acousticCurrent
          ? { etaSeconds: Math.round((this.acousticTotal - this.acousticCurrent) / this.acousticRatePerSec) }
          : {}),
        detail: this.acousticDetail ?? (
          pendingCount > 0
            ? `已建索引 ${indexedCount.toLocaleString()} 首，待增量补扫 ${pendingCount.toLocaleString()} 首`
            : indexedCount > 0
              ? `全库 ${indexedCount.toLocaleString()} 首已覆盖`
              : '尚未建立声学索引'
        ),
        ...(this.acousticError ? { error: this.acousticError } : {}),
        ...(this.acousticStartedAt ? { startedAt: this.acousticStartedAt } : {}),
        updatedAt: now,
        canPause: this.acousticTaskState === 'running',
        canResume: this.acousticTaskState === 'paused',
        canStart: this.acousticTaskState !== 'running' && this.modelState === 'ready' && workerPresent,
        canStop: this.acousticTaskState === 'running' || this.acousticTaskState === 'paused',
      },
      this.buildTaskRow('library-scan', '本地曲库扫描', 'Rust 媒体 Worker 增量扫描与 FSEvents 监听', this.probes.getLibraryScanStatus?.(), now),
      this.buildTaskRow('artwork-queue', '专辑封面队列', '内嵌与目录封面压缩缓存队列', this.probes.getArtworkQueueStatus?.(), now),
      this.buildTaskRow('duration-scan', '精确时长补扫', '补齐缺失曲目时长与采样率元数据', this.probes.getDurationScanStatus?.(), now),
      this.buildTaskRow('loudness-scan', '响度分析 (EBU R128)', '音量归一化与动态范围分析', this.probes.getLoudnessScanStatus?.(), now),
      this.buildTaskRow('lyrics-batch', '歌词批量补全', '自动匹配同步歌词并存入 Mousa 私有库（开启源写时同步写入 .lrc）', this.probes.getLyricsBatchStatus?.(), now),
      this.buildTaskRow('cue-split-batch', '整轨 CUE 分轨', '整轨音频无损切分任务', this.probes.getCueSplitBatchStatus?.(), now),
      this.buildTaskRow('genre-enrichment', '双轴流派在线补全', 'MusicBrainz 专辑粒度流派回填（可回滚覆盖层）', this.probes.getGenreEnrichStatus?.(), now),
      this.buildTaskRow('sacd-extract', 'SACD 母盘 DSF 提取', '保留 .iso 母盘并提取 2.0 立体声 .dsf', this.probes.getSacdExtractStatus?.(), now),
    ];

    const activeCount = tasks.filter(t => t.state === 'running' || t.state === 'yielding').length
      + (this.modelState === 'downloading' || this.modelState === 'lan_syncing' || this.modelState === 'importing' || this.modelState === 'verifying' ? 1 : 0);
    const hasError = tasks.some(t => t.state === 'error') || this.modelState === 'error';

    return {
      activeCount,
      hasError,
      yieldingReason,
      tasks,
      acousticModel,
      hostCpuCores: HOST_HW.hostCpuCores,
      hostMemoryGb: HOST_MEMORY_GB,
      availableWorkerPresets: HOST_HW.presets,
      recommendedWorkers: HOST_HW.recommended,
      effectiveWorkers: this.getEffectiveWorkerCount(),
      updatedAt: now,
    };
  }

  private buildTaskRow(
    id: BackgroundTaskId,
    label: string,
    description: string,
    probe: Partial<BackgroundTaskSnapshot> | null | undefined,
    now: number,
  ): BackgroundTaskSnapshot {
    const state: BackgroundTaskState = probe?.state ?? 'idle';
    const current = probe?.current ?? 0;
    const total = probe?.total ?? 0;
    const progressPct = probe?.progressPct ?? (total > 0 ? Math.min(100, Math.round((current / total) * 1000) / 10) : 0);
    return {
      id,
      label,
      description,
      state,
      current,
      total,
      progressPct,
      ...(probe?.ratePerSec !== undefined ? { ratePerSec: probe.ratePerSec } : {}),
      ...(probe?.etaSeconds !== undefined ? { etaSeconds: probe.etaSeconds } : {}),
      ...(probe?.detail ? { detail: probe.detail } : {}),
      ...(probe?.error ? { error: probe.error } : {}),
      ...(probe?.startedAt ? { startedAt: probe.startedAt } : {}),
      updatedAt: probe?.updatedAt ?? now,
      canPause: probe?.canPause ?? false,
      canResume: probe?.canResume ?? false,
      canStart: probe?.canStart ?? false,
      canStop: probe?.canStop ?? (state === 'running'),
    };
  }

  private emitChanged(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastEmitAt < 450) return;
    this.lastEmitAt = now;
    this.probes.onSnapshotChanged?.(this.getSnapshot());
  }

  public updatePolicy(patch: Partial<AcousticWorkerPolicy>): AcousticWorkerPolicy {
    const nextMode = patch.mode ?? this.policy.mode;
    let nextWorkers = patch.maxWorkers !== undefined ? this.clampWorkers(patch.maxWorkers) : this.policy.maxWorkers;
    // Switching explicitly to turbo without passing maxWorkers raises to the host's top preset if currently conservative
    if (patch.mode === 'turbo' && patch.maxWorkers === undefined) {
      const topPreset = HOST_HW.presets[HOST_HW.presets.length - 1] ?? HOST_HW.recommended;
      if (nextWorkers < topPreset) nextWorkers = topPreset;
    } else if (patch.mode === 'balanced' && patch.maxWorkers === undefined && nextWorkers <= 2 && HOST_HW.recommended > 2) {
      nextWorkers = HOST_HW.recommended;
    }
    this.policy = {
      ...this.policy,
      mode: nextMode,
      maxWorkers: nextWorkers,
      ...(patch.yieldOnHiResPlayback !== undefined ? { yieldOnHiResPlayback: patch.yieldOnHiResPlayback } : {}),
      ...(patch.pauseOnAcousticsMeasurement !== undefined ? { pauseOnAcousticsMeasurement: patch.pauseOnAcousticsMeasurement } : {}),
      ...(patch.autoIndexNewTracks !== undefined ? { autoIndexNewTracks: patch.autoIndexNewTracks } : {}),
    };
    this.savePolicy();
    this.probes.onPolicyChanged?.(this.getEffectiveWorkerCount(), { ...this.policy });
    this.emitChanged(true);
    return { ...this.policy };
  }

  public async controlTask(taskId: BackgroundTaskId, action: BackgroundTaskControlAction): Promise<{ ok: boolean; message?: string }> {
    if (taskId === 'acoustic-index') {
      if (action === 'start') {
        const res = await this.triggerIncrementalIndex();
        return { ok: res.started, message: res.message };
      }
      if (action === 'pause') {
        this.acousticPausedByUser = true;
        if (this.activeWorker) {
          if (!this.acousticYieldPaused) {
            this.activeWorker.kill('SIGSTOP');
          }
          this.acousticYieldPaused = false;
          this.acousticTaskState = 'paused';
          this.acousticDetail = '已手动暂停声学索引任务';
          this.emitChanged(true);
          return { ok: true, message: '已暂停声学索引' };
        }
        return { ok: false, message: '当前无运行中的声学索引任务' };
      }
      if (action === 'resume') {
        this.acousticPausedByUser = false;
        if (this.activeWorker && this.acousticTaskState === 'paused') {
          this.acousticTaskState = 'running';
          if (this.policy.pauseOnAcousticsMeasurement && this.probes.isAcousticsMeasurementActive?.()) {
            // 测量仍在进行中：保持进程 SIGSTOP 并转入真实让行态，待测量结束后自动恢复
            this.acousticYieldPaused = true;
            this.acousticDetail = '已解除手动暂停，因声学测量进行中继续保持让行';
          } else {
            this.acousticYieldPaused = false;
            this.activeWorker.kill('SIGCONT');
            this.acousticDetail = '已恢复声学索引任务';
          }
          this.emitChanged(true);
          return { ok: true, message: '已恢复声学索引' };
        }
        return { ok: false, message: '当前无暂停中的声学索引任务' };
      }
      if (action === 'stop') {
        this.acousticPausedByUser = false;
        this.stopYieldWatchTimer();
        if (this.activeWorker) {
          if (this.acousticTaskState === 'paused' || this.acousticYieldPaused) {
            this.activeWorker.kill('SIGCONT');
          }
          this.acousticYieldPaused = false;
          this.activeWorker.kill('SIGTERM');
          this.activeWorker = null;
          this.acousticTaskState = 'idle';
          this.acousticDetail = '已停止声学索引任务';
          this.emitChanged(true);
          return { ok: true, message: '已停止声学索引' };
        }
        return { ok: true, message: '声学索引未在运行' };
      }
    }

    const handlerMap: Partial<Record<BackgroundTaskId, ((a: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>) | undefined>> = {
      'library-scan': this.probes.controlLibraryScan,
      'artwork-queue': this.probes.controlArtworkQueue,
      'duration-scan': this.probes.controlDurationScan,
      'loudness-scan': this.probes.controlLoudnessScan,
      'lyrics-batch': this.probes.controlLyricsBatch,
      'cue-split-batch': this.probes.controlCueSplitBatch,
      'genre-enrichment': this.probes.controlGenreEnrich,
      'sacd-extract': this.probes.controlSacdExtract,
    };
    const fn = handlerMap[taskId];
    if (!fn) return { ok: false, message: `任务 ${taskId} 暂不支持该操作` };
    const result = await fn(action);
    this.emitChanged(true);
    if (typeof result === 'boolean') {
      return { ok: result, message: result ? '指令已执行' : '当前状态不支持该操作' };
    }
    return { ok: result.ok, message: result.message ?? (result.ok ? '指令已执行' : '当前状态不支持该操作') };
  }

  /**
   * Import a local `.mousa-model` pack (zip archive or extracted directory containing manifest.json + CoreML/ONNX towers).
   */
  public async importLocalModelPack(packFilePath: string): Promise<{ imported: boolean; message: string }> {
    const resolved = path.resolve(packFilePath);
    if (!fs.existsSync(resolved)) {
      return { imported: false, message: `未找到模型包：${resolved}` };
    }
    this.modelState = 'importing';
    this.transferProgressPct = 10;
    this.transferDetail = '正在校验并解包模型文件…';
    this.modelError = undefined;
    this.emitChanged(true);

    const stagingDir = `${this.modelInstallDir}.staging-${Date.now()}`;
    try {
      await mkdir(stagingDir, { recursive: true });
      const st = await stat(resolved);
      if (st.isDirectory()) {
        fs.cpSync(resolved, stagingDir, { recursive: true });
      } else {
        // Use macOS built-in `ditto -x -k` (safe zip extract without Python/third-party deps)
        await new Promise<void>((res, rej) => {
          const proc = spawn('/usr/bin/ditto', ['-x', '-k', resolved, stagingDir]);
          let errText = '';
          proc.stderr?.on('data', d => { errText += String(d); });
          proc.on('error', rej);
          proc.on('close', code => code === 0 ? res() : rej(new Error(errText.trim() || `ditto failed (${code})`)));
        });
      }

      this.modelState = 'verifying';
      this.transferProgressPct = 75;
      this.transferDetail = '正在核验模型清单与 SHA-256 完整性…';
      this.emitChanged(true);

      const manifestFile = path.join(stagingDir, 'manifest.json');
      if (!fs.existsSync(manifestFile)) {
        throw new Error('模型包缺少 manifest.json');
      }
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as InstalledModelManifest;
      if (!manifest.audioTowerFile || !fs.existsSync(path.join(stagingDir, manifest.audioTowerFile))) {
        throw new Error('模型包缺少音频编码塔文件');
      }
      if (manifest.sha256) {
        for (const [relFile, expectedHash] of Object.entries(manifest.sha256)) {
          const full = path.join(stagingDir, relFile);
          if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
          const actual = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
          if (actual !== expectedHash.toLowerCase()) {
            throw new Error(`模型文件校验失败：${relFile}`);
          }
        }
      }

      // Atomic swap into final install directory
      await mkdir(this.modelsRoot, { recursive: true });
      const oldBackup = `${this.modelInstallDir}.old-${Date.now()}`;
      if (fs.existsSync(this.modelInstallDir)) {
        await rename(this.modelInstallDir, oldBackup);
      }
      await rename(stagingDir, this.modelInstallDir);
      if (fs.existsSync(oldBackup)) {
        fs.rmSync(oldBackup, { recursive: true, force: true });
      }

      this.modelState = 'ready';
      this.transferProgressPct = 100;
      this.transferDetail = undefined;
      this.refreshInstalledModelState();
      this.emitChanged(true);
      return { imported: true, message: `模型包已导入就绪（${Math.round((this.installedManifest?.totalSizeBytes ?? 0) / 1e6)} MB）` };
    } catch (err) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      this.modelState = 'error';
      this.modelError = err instanceof Error ? err.message : String(err);
      this.transferProgressPct = undefined;
      this.transferDetail = undefined;
      this.emitChanged(true);
      return { imported: false, message: this.modelError };
    }
  }

  /**
   * Download model pack over HTTP(S) with resumable byte tracking, OR sync directly from a LAN Mousa host
   * (e.g., M5 Ultra -> M2 Max over local network in ~4 seconds without touching external internet!).
   */
  public async syncModelFromLanPeer(params: {
    peerBaseUrl: string;
    includeAcousticIndex?: boolean;
  }): Promise<{ started: boolean; message: string }> {
    const base = params.peerBaseUrl.replace(/\/+$/u, '');
    if (this.modelState === 'downloading' || this.modelState === 'lan_syncing') {
      return { started: false, message: '已有模型下载或同步任务正在进行' };
    }
    this.transferAbort?.abort();
    const ac = new AbortController();
    this.transferAbort = ac;

    this.modelState = 'lan_syncing';
    this.transferProgressPct = 0;
    this.transferDetail = `正在从局域网主机 ${base} 拉取 FP16 双塔模型包…`;
    this.modelError = undefined;
    this.emitChanged(true);

    void (async () => {
      const tmpPack = path.join(this.modelsRoot, `.lan-sync-${Date.now()}.mousa-model`);
      try {
        await mkdir(this.modelsRoot, { recursive: true });
        const modelUrl = `${base}/api/v1/sync/model-pack/${encodeURIComponent(DEFAULT_MODEL_ID)}`;
        const resp = await fetch(modelUrl, { signal: ac.signal });
        if (!resp.ok || !resp.body) {
          throw new Error(`局域网主机返回 HTTP ${resp.status}`);
        }
        const totalBytes = Number(resp.headers.get('content-length') ?? '0');
        const ws = fs.createWriteStream(tmpPack);
        let received = 0;
        const reader = resp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          ws.write(value);
          received += value.byteLength;
          if (totalBytes > 0) {
            this.transferProgressPct = Math.min(95, Math.round((received / totalBytes) * 95));
            this.transferDetail = `局域网同步模型包 ${(received / 1e6).toFixed(1)} / ${(totalBytes / 1e6).toFixed(1)} MB`;
            this.emitChanged();
          }
        }
        await new Promise<void>((res, rej) => { ws.end(() => res()); ws.on('error', rej); });

        const imported = await this.importLocalModelPack(tmpPack);
        fs.rmSync(tmpPack, { force: true });
        if (!imported.imported) throw new Error(imported.message);

        if (params.includeAcousticIndex) {
          this.transferDetail = '模型就绪，正在同步局域网声学索引包…';
          this.emitChanged(true);
          const idxResp = await fetch(`${base}/api/v1/sync/acoustic-index/latest`, { signal: ac.signal });
          if (idxResp.ok && idxResp.body) {
            const idxZip = path.join(this.dataDir, `.lan-index-${Date.now()}.zip`);
            const iws = fs.createWriteStream(idxZip);
            const ir = idxResp.body.getReader();
            while (true) {
              const { done, value } = await ir.read();
              if (done) break;
              iws.write(value);
            }
            await new Promise<void>((res, rej) => { iws.end(() => res()); iws.on('error', rej); });
            const indexDir = path.join(this.dataDir, 'recommendations-index');
            await mkdir(indexDir, { recursive: true });
            await new Promise<void>((res, rej) => {
              const p = spawn('/usr/bin/ditto', ['-x', '-k', idxZip, indexDir]);
              p.on('error', rej);
              p.on('close', c => c === 0 ? res() : rej(new Error(`index unpack failed (${c})`)));
            });
            fs.rmSync(idxZip, { force: true });
            await this.probes.reloadAudioIndex?.();
          }
        }
        this.transferDetail = undefined;
        this.emitChanged(true);
      } catch (err) {
        fs.rmSync(tmpPack, { force: true });
        this.modelState = 'error';
        this.modelError = err instanceof Error ? err.message : String(err);
        this.transferProgressPct = undefined;
        this.transferDetail = undefined;
        this.emitChanged(true);
      }
    })();

    return { started: true, message: `已开始从 ${base} 局域网同步模型` };
  }

  public async startModelDownload(params: { mirrorUrl?: string; includeTextTower?: boolean }): Promise<{ started: boolean; message: string }> {
    const url = params.mirrorUrl?.trim();
    if (!url) {
      return {
        started: false,
        message: '请配置镜像下载地址、从局域网主机（如 M5 Ultra）一键同步，或拖入本地 .mousa-model 离线包。',
      };
    }
    return this.syncModelFromLanPeer({ peerBaseUrl: url, includeAcousticIndex: false });
  }

  public removeModelPack(): { removed: boolean } {
    if (this.activeWorker) {
      this.activeWorker.kill('SIGTERM');
      this.activeWorker = null;
      this.acousticTaskState = 'idle';
    }
    if (fs.existsSync(this.modelInstallDir)) {
      fs.rmSync(this.modelInstallDir, { recursive: true, force: true });
    }
    this.installedManifest = null;
    this.modelState = 'not_installed';
    this.modelError = undefined;
    this.emitChanged(true);
    return { removed: true };
  }

  /**
   * Launch native `mousa-acoustic-worker` to incrementally index newly imported tracks
   * into `recommendations-index` using CoreML ANE + Accelerate DSP (zero Python!).
   */
  public async triggerIncrementalIndex(params?: { maxTracks?: number; remapLegacyGenresOnly?: boolean }): Promise<{
    started: boolean;
    pendingCount: number;
    message: string;
  }> {
    this.refreshInstalledModelState();
    const snap = this.getSnapshot();
    const pendingCount = snap.acousticModel.pendingTrackCount;
    const bin = this.getWorkerBinaryPath();

    if (this.acousticTaskState === 'running') {
      return { started: false, pendingCount, message: '声学增量索引已在运行中' };
    }
    if (this.policy.pauseOnAcousticsMeasurement && this.probes.isAcousticsMeasurementActive?.()) {
      return { started: false, pendingCount, message: '听音室声学测量进行中，已暂停启动后台声学索引' };
    }
    if (this.modelState !== 'ready' && !params?.remapLegacyGenresOnly) {
      return { started: false, pendingCount, message: '请先安装或从局域网同步 CLAP FP16 模型包' };
    }
    if (!bin) {
      return { started: false, pendingCount, message: '未找到内置原生 mousa-acoustic-worker 二进制' };
    }

    const workers = this.getEffectiveWorkerCount();
    const args = [
      '--index-incremental',
      '--data-dir', this.dataDir,
      '--model-dir', this.modelInstallDir,
      '--workers', String(workers),
      ...(this.ffmpegBinaryPath ? ['--ffmpeg', this.ffmpegBinaryPath] : []),
      ...(params?.maxTracks && params.maxTracks > 0 ? ['--limit', String(params.maxTracks)] : []),
      ...(params?.remapLegacyGenresOnly ? ['--remap-legacy-only'] : []),
    ];

    this.acousticTaskState = 'running';
    this.acousticPausedByUser = false;
    this.acousticCurrent = 0;
    this.acousticTotal = Math.max(1, pendingCount);
    this.acousticStartedAt = Date.now();
    this.acousticError = undefined;
    this.acousticDetail = '原生 CoreML 声学引擎启动中…';
    this.emitChanged(true);

    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.activeWorker = child;
    this.acousticYieldPaused = false;
    this.startYieldWatchTimer();
    this.syncAcousticYieldState();

    let buf = '';
    child.stdout?.on('data', chunk => {
      if (this.syncAcousticYieldState()) this.emitChanged(true);
      buf += String(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const ev = JSON.parse(trimmed) as {
            type?: string;
            current?: number;
            done?: number;
            total?: number;
            indexed?: number;
            rate?: number;
            ratePerSec?: number;
            detail?: string;
            message?: string;
            published?: boolean;
          };
          if (ev.type === 'progress') {
            const cur = typeof ev.current === 'number' ? ev.current : ev.done;
            const rate = typeof ev.rate === 'number' ? ev.rate : ev.ratePerSec;
            if (typeof cur === 'number') this.acousticCurrent = cur;
            if (typeof ev.total === 'number') this.acousticTotal = ev.total;
            if (typeof rate === 'number') this.acousticRatePerSec = Math.round(rate * 10) / 10;
            if (ev.detail) this.acousticDetail = ev.detail;
            if (ev.published) void this.probes.reloadAudioIndex?.();
            this.emitChanged();
          } else if (ev.type === 'done') {
            if (typeof ev.total === 'number') {
              this.acousticCurrent = ev.total;
              this.acousticTotal = ev.total;
            }
            if (typeof ev.indexed === 'number') {
              this.acousticDetail = ev.indexed > 0
                ? `本次增量完成 ${ev.indexed.toLocaleString()} 首并已热重载`
                : '全库本地曲目均已完成声学索引';
            }
            void this.probes.reloadAudioIndex?.();
            this.emitChanged(true);
          } else if (ev.type === 'error' && ev.message) {
            this.acousticError = ev.message;
            this.emitChanged(true);
          }
        } catch {
          // ignore non-JSON diagnostic line
        }
      }
    });

    let errLog = '';
    child.stderr?.on('data', chunk => { errLog += String(chunk).slice(-1000); });
    child.on('error', err => {
      this.activeWorker = null;
      this.acousticYieldPaused = false;
      this.stopYieldWatchTimer();
      this.acousticTaskState = 'error';
      this.acousticError = err.message;
      this.emitChanged(true);
    });
    child.on('close', code => {
      this.activeWorker = null;
      this.acousticYieldPaused = false;
      this.stopYieldWatchTimer();
      if (code === 0) {
        this.acousticTaskState = 'completed';
        this.acousticDetail = '增量声学索引已完成并热重载';
        void this.probes.reloadAudioIndex?.();
      } else if (this.acousticTaskState !== 'idle') {
        this.acousticTaskState = 'error';
        this.acousticError = errLog.trim() || `mousa-acoustic-worker exited with code ${code}`;
      }
      this.emitChanged(true);
    });

    return { started: true, pendingCount, message: `已启动原生声学引擎（${workers} 并发）` };
  }

  public dispose(): void {
    this.transferAbort?.abort();
    this.stopYieldWatchTimer();
    if (this.activeWorker) {
      if (this.acousticTaskState === 'paused' || this.acousticYieldPaused) {
        try { this.activeWorker.kill('SIGCONT'); } catch { /* ignore */ }
      }
      this.acousticYieldPaused = false;
      this.activeWorker.kill('SIGTERM');
      this.activeWorker = null;
    }
  }
}

/**
 * Helper to package an already-installed model directory into a portable `.mousa-model` zip
 * for LAN peer distribution (`GET /api/v1/sync/model-pack/:modelId`).
 */
export async function ensureLanModelPackZip(modelDir: string, cacheZipPath: string): Promise<string | null> {
  if (!fs.existsSync(path.join(modelDir, 'manifest.json'))) return null;
  if (fs.existsSync(cacheZipPath)) {
    const mStat = fs.statSync(path.join(modelDir, 'manifest.json'));
    const zStat = fs.statSync(cacheZipPath);
    if (zStat.mtimeMs >= mStat.mtimeMs && zStat.size > 1024) return cacheZipPath;
  }
  await mkdir(path.dirname(cacheZipPath), { recursive: true });
  const tmpZip = `${cacheZipPath}.tmp-${Date.now()}`;
  await new Promise<void>((res, rej) => {
    const p = spawn('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', modelDir, tmpZip]);
    p.on('error', rej);
    p.on('close', c => c === 0 ? res() : rej(new Error(`ditto zip failed (${c})`)));
  });
  await writeFile(`${cacheZipPath}.ready`, String(Date.now()));
  await rename(tmpZip, cacheZipPath);
  return cacheZipPath;
}
