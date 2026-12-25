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
  MEDIA_AUTO_PIPELINE_STAGE_IDS,
  type AcousticModelRuntimeSnapshot,
  type AcousticModelState,
  type AcousticWorkerPolicy,
  type BackgroundEngineSnapshot,
  type BackgroundTaskControlAction,
  type BackgroundTaskId,
  type BackgroundTaskSnapshot,
  type BackgroundTaskState,
  type MediaAutoPipelineAction,
  type MediaAutoPipelineSnapshot,
  type MediaAutoPipelineStageId,
  type MediaAutoPipelineStageSnapshot,
  type MediaAutoPipelineState,
} from '@music-bridge/contracts';

import { ScanFollowup, scanStatus, type ScanEntry, type ScanScope } from './scan-followup.js';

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
  controlDurationScan?: (action: BackgroundTaskControlAction, scope?: ScanScope) => Promise<BackgroundTaskControlProbeResult>;
  getReleaseRecognitionStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlReleaseRecognition?: (
    action: BackgroundTaskControlAction,
    options?: { scope?: ScanScope; maxReleases?: number; onlyPending?: boolean; cursor?: string },
  ) => Promise<BackgroundTaskControlProbeResult>;
  waitForReleaseRecognition?: () => Promise<{
    state: string;
    processedReleases: number;
    remainingReleases?: number;
    nextCursor?: string;
    exactEditionCount?: number;
    conflictCount?: number;
    error?: string;
  } | null>;
  getReleaseRecognitionBackfillState?: () => {
    enabled: boolean;
    cursor: string;
    retryPendingCount: number;
  } | null;
  setReleaseRecognitionBackfillCursor?: (cursor: string) => void;
  getAutoPipelineUserPaused?: () => boolean;
  setAutoPipelineUserPaused?: (paused: boolean) => void;
  getLoudnessScanStatus?: () => Partial<BackgroundTaskSnapshot> | null;
  controlLoudnessScan?: (action: BackgroundTaskControlAction, scope?: ScanScope) => Promise<BackgroundTaskControlProbeResult>;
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
  isMediaBusy?: () => boolean;
  automaticEnabled?: () => boolean;
  onlineAllowed?: () => boolean;
  runSafeAutoRules?: (scope?: ScanScope) => Promise<{ appliedTotal: number; appliedRules: string[]; summary: string }> | { appliedTotal: number; appliedRules: string[]; summary: string };
  startPrivateArtworkBatch?: (scope?: ScanScope, localOnly?: boolean) => Promise<boolean> | boolean;
  startPrivateLyricsBatch?: (scope?: ScanScope) => Promise<boolean> | boolean;
  runSemanticTagging?: () => Promise<{ taggedCount: number; skipped?: boolean; summary: string }>;
  stopSemanticTagging?: () => Promise<unknown> | void;
  getPendingSemanticCount?: () => number;
  getAutoPipelinePendingCounts?: () => {
    rulesPending: number;
    durationMissing: number;
    loudnessPending: number;
    artworkMissing: number;
    lyricsMissing: number;
  } | null;
  onPolicyChanged?: (effectiveWorkers: number, policy: AcousticWorkerPolicy) => void;
  onSnapshotChanged?: (snapshot: BackgroundEngineSnapshot) => void;
}

export interface BackgroundEngineManagerOptions {
  dataDir: string;
  modelsDir?: string;
  workerBinaryPath?: string;
  ffmpegBinaryPath?: string;
  pipelinePollMs?: number;
  onlineGuardPollMs?: number;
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
  /** C8: 停止中过渡态，保持 activeWorker 所有权直至子进程确认落盘并退出，防止双并发与伪报成功。 */
  private acousticStopping = false;
  private acousticStopKillTimer: ReturnType<typeof setTimeout> | null = null;
  private activeWorker: ChildProcess | null = null;
  private lastProbedPendingAcousticCount: number | undefined;
  private yieldWatchTimer: ReturnType<typeof setInterval> | null = null;
  private transferAbort: AbortController | null = null;
  private lastEmitAt = 0;

  private readonly pipelinePollMs: number;
  private autoPipelineState: MediaAutoPipelineState = 'idle';
  private autoPipelineTrigger: 'manual' | 'post-scan' | null = null;
  private autoPipelineCurrentStage: MediaAutoPipelineStageId | null = null;
  private autoPipelineStages: MediaAutoPipelineStageSnapshot[] = BackgroundEngineManager.createInitialPipelineStages();
  private autoPipelineSummary = '扫描发现新曲或变更后，空闲时自动补齐资料';
  private autoPipelineStartedAt: number | undefined;
  private autoPipelineFinishedAt: number | undefined;
  private autoPipelineAbort = false;
  private autoPipelineUserPaused = false;
  private consecutiveHighPriorityRuns = 0;
  private lastIdleBackfillAttemptAt = 0;
  private lastFailedBatchAt = 0;
  private readonly backfillStateFile: string;
  private backfillState: {
    initialBackfillCompleted: boolean;
    pendingOnlineRetry: boolean;
    pendingRecognitionTrackIds?: string[];
    pendingDirectories?: string[];
    pendingAssets?: string[];
    lastBackfillCompletedAt?: number;
  };
  private autoPipelineRunToken = 0;
  private scanCompletionTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onlineGuardPollMs: number;
  private activeOnlineRevokeHandler: (() => void) | null = null;
  private scanCompletionSeenRunning = false;
  private scanCompletionArmedAt = 0;

  private static createInitialPipelineStages(): MediaAutoPipelineStageSnapshot[] {
    return [
      { id: 'rules-normalize', label: '基础标签与流派规整', description: '核对艺人、标签、发行标记和流派，保留不同版本', state: 'pending' },
      { id: 'duration-scan', label: '精确时长与采样率扫头', description: '仅读前 64KB 文件头，补全时长与采样率', state: 'pending' },
      { id: 'release-recognition', label: '整张发行识别', description: '核对 CUE、抓轨日志与多源发行版次，高置信精确版自动写私有库', state: 'pending' },
      { id: 'loudness-scan', label: '响度分析 (EBU R128)', description: '只读计算音量归一化与动态范围', state: 'pending' },
      { id: 'acoustic-index', label: '声学向量与 9×55 流派索引', description: '原生 CoreML ANE 只算新歌，不重算旧库', state: 'pending' },
      { id: 'artwork-batch', label: '高置信封面补齐', description: '五重曲目验真后存入 Mousa 私有库，不改 NAS 原目录', state: 'pending' },
      { id: 'lyrics-batch', label: '高置信同步歌词补齐', description: '五路多源检索存入私有库，不覆盖已有 .lrc', state: 'pending' },
      { id: 'semantic-tagging', label: '声学语义标签同步（CLAP 盘活）', description: '利用已建好的 CLAP 向量零重算同步场景/乐器/氛围标签，反哺分类频道与今日私藏', state: 'pending' },
    ];
  }

  constructor(options: BackgroundEngineManagerOptions) {
    this.dataDir = options.dataDir;
    this.modelsRoot = options.modelsDir ?? path.join(path.dirname(options.dataDir), 'models');
    this.modelInstallDir = path.join(this.modelsRoot, DEFAULT_MODEL_ID);
    this.policyFile = path.join(this.dataDir, 'background-engines.policy.json');
    this.backfillStateFile = path.join(this.dataDir, 'media-backfill-v1.json');
    this.workerBinaryPath = options.workerBinaryPath;
    this.ffmpegBinaryPath = options.ffmpegBinaryPath;
    this.pipelinePollMs = Math.max(15, options.pipelinePollMs ?? 900);
    this.onlineGuardPollMs = options.onlineGuardPollMs !== undefined
      ? Math.max(5, options.onlineGuardPollMs)
      : options.pipelinePollMs !== undefined && options.pipelinePollMs < 100
        ? Math.max(5, options.pipelinePollMs)
        : 1000;
    this.probes = options.probes ?? {};
    this.autoPipelineUserPaused = this.probes.getAutoPipelineUserPaused?.() ?? false;
    this.backfillState = this.loadBackfillState();
    this.policy = this.loadPolicy();
    this.refreshInstalledModelState();
  }

  private loadBackfillState(): {
    initialBackfillCompleted: boolean;
    pendingOnlineRetry: boolean;
    pendingRecognitionTrackIds?: string[];
    pendingDirectories?: string[];
    pendingAssets?: string[];
    lastBackfillCompletedAt?: number;
  } {
    try {
      if (fs.existsSync(this.backfillStateFile)) {
        const raw = JSON.parse(fs.readFileSync(this.backfillStateFile, 'utf8')) as Record<string, unknown>;
        return {
          initialBackfillCompleted: raw.initialBackfillCompleted === true,
          pendingOnlineRetry: raw.pendingOnlineRetry === true,
          ...(Array.isArray(raw.pendingRecognitionTrackIds)
            ? {
                pendingRecognitionTrackIds: raw.pendingRecognitionTrackIds.filter(
                  (x): x is string => typeof x === 'string' && x.length > 0,
                ),
              }
            : {}),
          ...(Array.isArray(raw.pendingDirectories)
            ? {
                pendingDirectories: raw.pendingDirectories.filter(
                  (x): x is string => typeof x === 'string' && x.length > 0,
                ),
              }
            : {}),
          ...(Array.isArray(raw.pendingAssets)
            ? {
                pendingAssets: raw.pendingAssets.filter(
                  (x): x is string => typeof x === 'string' && x.length > 0,
                ),
              }
            : {}),
          ...(typeof raw.lastBackfillCompletedAt === 'number'
            ? { lastBackfillCompletedAt: raw.lastBackfillCompletedAt }
            : {}),
        };
      }
    } catch {
      // ignore corrupted state file and rebuild cleanly
    }
    return { initialBackfillCompleted: false, pendingOnlineRetry: false };
  }

  private saveBackfillState(): void {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.backfillStateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.backfillState), { mode: 0o600 });
      fs.renameSync(tmp, this.backfillStateFile);
    } catch {
      // non-fatal
    }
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
      this.probes.isMediaBusy?.() || (this.policy.pauseOnAcousticsMeasurement && this.probes.isAcousticsMeasurementActive?.()),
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
            this.acousticDetail = this.probes.isAcousticsMeasurementActive?.() ? '测量进行中，已暂停声学索引' : '前台使用中，已暂停声学索引';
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
          this.acousticDetail = '已恢复声学索引任务';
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
    // 声学索引运行中（实时进度由 worker stdout 推进）或媒体前台繁忙时，复用上次探针值，避免每 3s 快照在 Core 主线程触发 33 万行全库扫描。
    const skipHeavyPendingProbe = (this.acousticTaskState === 'running' || Boolean(this.probes.isMediaBusy?.()))
      && this.lastProbedPendingAcousticCount !== undefined;
    const probedPending = skipHeavyPendingProbe
      ? this.lastProbedPendingAcousticCount
      : this.probes.getPendingAcousticTrackCount?.();
    if (probedPending !== undefined) this.lastProbedPendingAcousticCount = probedPending;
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
        canPause: this.acousticTaskState === 'running' && !this.acousticStopping,
        canResume: this.acousticTaskState === 'paused' && !this.acousticStopping,
        canStart: !this.activeWorker && !this.acousticStopping && this.acousticTaskState !== 'running' && this.modelState === 'ready' && workerPresent,
        canStop: (this.acousticTaskState === 'running' || this.acousticTaskState === 'paused') && !this.acousticStopping,
      },
      this.buildTaskRow('library-scan', '本地曲库扫描', 'Rust 媒体 Worker 增量扫描与 FSEvents 监听', this.probes.getLibraryScanStatus?.(), now),
      this.buildTaskRow('artwork-queue', '专辑封面队列', '内嵌与目录封面压缩缓存队列', this.probes.getArtworkQueueStatus?.(), now),
      this.buildTaskRow('duration-scan', '精确时长补扫', '补齐缺失曲目时长与采样率元数据', this.probes.getDurationScanStatus?.(), now),
      this.buildTaskRow('release-recognition', '整张发行识别', 'CUE / 抓轨日志与多源发行版次核验（仅写私有库）', this.probes.getReleaseRecognitionStatus?.(), now),
      this.buildTaskRow('loudness-scan', '响度分析 (EBU R128)', '音量归一化与动态范围分析', this.probes.getLoudnessScanStatus?.(), now),
      this.buildTaskRow('lyrics-batch', '歌词批量补全', '自动匹配同步歌词并存入 Mousa 私有库（原目录保持只读，不覆写已有 .lrc）', this.probes.getLyricsBatchStatus?.(), now),
      this.buildTaskRow('cue-split-batch', '整轨 CUE 分轨', '整轨音频无损切分任务', this.probes.getCueSplitBatchStatus?.(), now),
      this.buildTaskRow('genre-enrichment', '双轴流派在线补全', 'MusicBrainz 专辑粒度流派回填（可回滚覆盖层）', this.probes.getGenreEnrichStatus?.(), now),
      this.buildTaskRow('sacd-extract', 'SACD 母盘 DSF 提取', '保留 .iso 母盘并提取 2.0 立体声 .dsf', this.probes.getSacdExtractStatus?.(), now),
    ];

    const completedStages = this.autoPipelineStages.filter(s => s.state === 'completed').length;
    const backfillState = this.probes.getReleaseRecognitionBackfillState?.();
    const recTaskStatus = this.probes.getReleaseRecognitionStatus?.();
    const backfillRemaining =
      typeof recTaskStatus?.total === 'number' && typeof recTaskStatus?.current === 'number' && recTaskStatus.state === 'running'
        ? Math.max(0, recTaskStatus.total - recTaskStatus.current)
        : undefined;
    const autoPipeline: MediaAutoPipelineSnapshot = {
      state: this.autoPipelineState,
      trigger: this.autoPipelineTrigger,
      currentStageId: this.autoPipelineCurrentStage,
      completedStages,
      totalStages: MEDIA_AUTO_PIPELINE_STAGE_IDS.length,
      stages: this.autoPipelineStages.map(s => ({ ...s })),
      summary: this.autoPipelineSummary,
      ...(this.autoPipelineUserPaused ? { userPaused: true } : {}),
      ...(backfillRemaining !== undefined ? { backfillRemaining } : {}),
      ...(backfillState && backfillState.retryPendingCount > 0 ? { retryPendingCount: backfillState.retryPendingCount } : {}),
      ...(this.autoPipelineStartedAt !== undefined ? { startedAt: this.autoPipelineStartedAt } : {}),
      ...(this.autoPipelineFinishedAt !== undefined ? { finishedAt: this.autoPipelineFinishedAt } : {}),
      updatedAt: now,
    };

    const activeCount = tasks.filter(t => t.state === 'running' || t.state === 'yielding').length
      + (this.modelState === 'downloading' || this.modelState === 'lan_syncing' || this.modelState === 'importing' || this.modelState === 'verifying' ? 1 : 0);
    const hasError = tasks.some(t => t.state === 'error') || this.modelState === 'error' || this.autoPipelineState === 'error';

    return {
      activeCount,
      hasError,
      yieldingReason,
      tasks,
      acousticModel,
      autoPipeline,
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
          if (this.probes.isMediaBusy?.() || (this.policy.pauseOnAcousticsMeasurement && this.probes.isAcousticsMeasurementActive?.())) {
            // 测量仍在进行中：保持进程 SIGSTOP 并转入真实让行态，待测量结束后自动恢复
            this.acousticYieldPaused = true;
            this.acousticDetail = '已解除手动暂停，等待前台空闲';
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
          if (this.acousticStopping) {
            return { ok: true, message: '正在等待声学索引保存进度并退出…' };
          }
          const worker = this.activeWorker;
          this.acousticStopping = true;
          if (this.acousticTaskState === 'paused' || this.acousticYieldPaused) {
            try { worker.kill('SIGCONT'); } catch { /* ignore */ }
          }
          this.acousticYieldPaused = false;
          this.acousticTaskState = 'running';
          this.acousticDetail = '正在停止声学索引并等待已处理曲目安全落盘…';
          // C8: 保持 activeWorker 所有权直至 close 确认退出码与 done 回执，不提前清空或误报已保存
          try { worker.kill('SIGTERM'); } catch { /* ignore */ }
          if (this.acousticStopKillTimer) clearTimeout(this.acousticStopKillTimer);
          this.acousticStopKillTimer = setTimeout(() => {
            if (this.activeWorker === worker && this.acousticStopping) {
              this.acousticError = '声学索引停止超时未确认落盘，已强制结束并保留上次有效索引';
              try { worker.kill('SIGKILL'); } catch { /* ignore */ }
            }
          }, 15_000);
          this.acousticStopKillTimer.unref();
          this.emitChanged(true);
          return { ok: true, message: '已请求停止声学索引，正在等待已处理进度安全保存…' };
        }
        return { ok: true, message: '声学索引未在运行' };
      }
    }

    const handlerMap: Partial<Record<BackgroundTaskId, ((a: BackgroundTaskControlAction) => Promise<BackgroundTaskControlProbeResult>) | undefined>> = {
      'library-scan': this.probes.controlLibraryScan,
      'artwork-queue': this.probes.controlArtworkQueue,
      'duration-scan': this.probes.controlDurationScan,
      'release-recognition': this.probes.controlReleaseRecognition,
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
            this.lastProbedPendingAcousticCount = undefined;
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
  public async triggerIncrementalIndex(params?: { tracks?: ReadonlySet<string>; maxTracks?: number; remapLegacyGenresOnly?: boolean }): Promise<{
    started: boolean;
    pendingCount: number;
    message: string;
  }> {
    this.refreshInstalledModelState();
    const snap = this.getSnapshot();
    const pendingCount = snap.acousticModel.pendingTrackCount;
    const bin = this.getWorkerBinaryPath();

    if (this.activeWorker || this.acousticStopping || this.acousticTaskState === 'running' || this.acousticTaskState === 'paused') {
      return {
        started: false,
        pendingCount,
        message: this.acousticStopping ? '声学索引正在停止并保存进度，请稍候再试' : '声学增量索引已在运行中',
      };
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

    const rawWorkers = this.getEffectiveWorkerCount();
    // 7.3.0: Keep acoustic CoreML decode/inference concurrency gently bounded in balanced/idle_only modes
    // (<= 2 workers on <= 12-core Macs such as M2 Max; turbo mode still honors full user-selected cores).
    const workers = this.policy.mode === 'turbo'
      ? rawWorkers
      : Math.min(rawWorkers, HOST_HW.hostCpuCores <= 12 ? 2 : 4);
    const args = [
      '--index-incremental',
      ...(params?.tracks ? ['--track-ids-stdin'] : []),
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

    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => { /* 提前退出时由 close 汇报，避免 EPIPE 中断主进程 */ });
    child.stdin.end(params?.tracks ? JSON.stringify([...params.tracks]) : undefined);
    this.activeWorker = child;
    this.acousticYieldPaused = false;
    this.startYieldWatchTimer();
    this.syncAcousticYieldState();

    let buf = '';
    let doneReceipt: { indexed?: number; total?: number; partial?: boolean } | null = null;
    child.stdout?.on('data', chunk => {
      if (!this.acousticStopping && this.syncAcousticYieldState()) this.emitChanged(true);
      if (this.activeWorker !== child) return;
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
            partial?: boolean;
          };
          if (ev.type === 'progress') {
            const cur = typeof ev.current === 'number' ? ev.current : ev.done;
            const rate = typeof ev.rate === 'number' ? ev.rate : ev.ratePerSec;
            if (typeof cur === 'number') this.acousticCurrent = cur;
            if (typeof ev.total === 'number') this.acousticTotal = ev.total;
            if (typeof rate === 'number') this.acousticRatePerSec = Math.round(rate * 10) / 10;
            if (ev.detail && !this.acousticStopping) this.acousticDetail = ev.detail;
            if (ev.published && !this.acousticStopping) {
              this.lastProbedPendingAcousticCount = undefined;
              void this.probes.reloadAudioIndex?.();
            }
            this.emitChanged();
          } else if (ev.type === 'done') {
            doneReceipt = {
              ...(typeof ev.indexed === 'number' ? { indexed: ev.indexed } : {}),
              ...(typeof ev.total === 'number' ? { total: ev.total } : {}),
              ...(typeof ev.partial === 'boolean' ? { partial: ev.partial } : {}),
            };
            if (typeof ev.total === 'number') {
              this.acousticCurrent = ev.total;
              this.acousticTotal = ev.total;
            }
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
    const clearStopTimer = () => {
      if (this.acousticStopKillTimer) {
        clearTimeout(this.acousticStopKillTimer);
        this.acousticStopKillTimer = null;
      }
    };
    child.on('error', err => {
      if (this.activeWorker !== child) return;
      clearStopTimer();
      this.activeWorker = null;
      this.acousticStopping = false;
      this.acousticYieldPaused = false;
      this.stopYieldWatchTimer();
      this.acousticTaskState = 'error';
      this.acousticError = err.message;
      this.emitChanged(true);
    });
    child.on('close', code => {
      if (this.activeWorker !== child) return;
      clearStopTimer();
      const wasStopping = this.acousticStopping;
      this.acousticStopping = false;
      this.activeWorker = null;
      this.acousticYieldPaused = false;
      this.stopYieldWatchTimer();
      if (code === 0 && !this.acousticError && doneReceipt !== null) {
        const indexed = doneReceipt.indexed ?? 0;
        if (wasStopping || doneReceipt.partial) {
          this.acousticTaskState = 'idle';
          this.acousticDetail = indexed > 0
            ? `已停止声学索引，已安全保存 ${indexed.toLocaleString()} 首并热重载`
            : '已停止声学索引（本次无新增写入）';
        } else {
          this.acousticTaskState = 'completed';
          this.acousticDetail = indexed > 0
            ? `本次增量完成 ${indexed.toLocaleString()} 首并已热重载`
            : '本批未新增声学索引';
        }
        this.lastProbedPendingAcousticCount = undefined;
        void this.probes.reloadAudioIndex?.();
      } else {
        // C8: 非 0 退出、被强杀或缺少 done 回执时不触发 reloadAudioIndex，保留原有效索引并暴露可重试错误
        this.acousticTaskState = 'error';
        this.acousticError = this.acousticError
          || errLog.trim()
          || (wasStopping
            ? `声学索引停止时未能确认落盘（退出码 ${code ?? 'signal'}），已保留原有效索引，可重试`
            : `mousa-acoustic-worker exited with code ${code ?? 'signal'}`);
        this.acousticDetail = wasStopping
          ? '停止保存未获确认，已保留上次有效索引'
          : '声学索引异常中止，已保留上次有效索引';
      }
      this.emitChanged(true);
    });

    return { started: true, pendingCount, message: `已启动原生声学引擎（${workers} 并发）` };
  }

  private clearScanCompletionWatcher(): void {
    if (this.scanCompletionTimer !== null) {
      clearInterval(this.scanCompletionTimer);
      this.scanCompletionTimer = null;
    }
    this.scanCompletionSeenRunning = false;
  }

  private setPipelineStage(
    id: MediaAutoPipelineStageId,
    state: MediaAutoPipelineStageSnapshot['state'],
    detail?: string,
  ): void {
    const stage = this.autoPipelineStages.find(s => s.id === id);
    if (!stage) return;
    stage.state = state;
    if (detail !== undefined) stage.detail = detail;
    else delete stage.detail;
  }

  private followup?: ScanFollowup;
  private followupInitTimer?: ReturnType<typeof setTimeout> | undefined;
  private followupTimer?: ReturnType<typeof setInterval>;
  private checking = false;
  private pendingScans: ScanEntry[] = [];
  private activeBatch: ScanEntry[] = [];
  private owned: {id: BackgroundTaskId; status: () => Partial<BackgroundTaskSnapshot> | null | undefined; started?: number | undefined} | null = null;
  private stopping = false;

  public watchScans(database: string, dataset: string, interval = 6000, initialDelayMs = 0): void {
    if (this.followup || !dataset) return;
    this.followup = new ScanFollowup(database,dataset);
    const armPeriodic = () => {
      if (!this.followup) return;
      void this.checkScans();
      this.followupTimer = setInterval(() => { void this.checkScans(); },interval);
      this.followupTimer.unref();
    };
    if (initialDelayMs > 0) {
      this.followupInitTimer = setTimeout(() => {
        this.followupInitTimer = undefined;
        armPeriodic();
      }, initialDelayMs);
      this.followupInitTimer.unref();
    } else {
      armPeriodic();
    }
  }

  public hasMediaBatch(): boolean {
    return this.autoPipelineState === 'running' || this.autoPipelineState === 'armed_after_scan';
  }

  public scanActivity(): Partial<BackgroundTaskSnapshot> {
    if (!this.followup) return {state:'idle',canStart:true};
    try { return scanStatus(this.followup.read()); }
    catch { return {state:'unavailable', detail:'暂时无法读取扫描进度'}; }
  }

  private async checkScans(): Promise<void> {
    const monitor = this.followup;
    if (!monitor || this.checking || this.stopping || this.autoPipelineState === 'running') return;
    // 用户主动暂停后，播放结束或周期扫描绝不偷偷自启，必须由用户明确恢复
    if (this.autoPipelineUserPaused) return;
    this.checking = true;
    const token = this.autoPipelineRunToken;
    const cancelled = () => token !== this.autoPipelineRunToken || !this.followup;
    try {
      const {pending, running, ready} = monitor.poll();
      this.pendingScans = pending;
      if (!pending.length) {
        if (this.autoPipelineState === 'armed_after_scan') {
          this.autoPipelineState = 'idle';
          this.autoPipelineSummary = '扫描范围已变更，已取消本批处理';
          this.emitChanged(true);
        }
        // 1A 空闲存量首轮建账、续批巡航、离线恢复补查与 30 分钟重试队列唤醒
        const backfill = this.probes.getReleaseRecognitionBackfillState?.();
        const enabled = this.probes.automaticEnabled?.() !== false;
        const onlineOk = this.probes.onlineAllowed?.() !== false;
        const nowMs = Date.now();
        const failedBackoffOk = this.lastFailedBatchAt === 0 || nowMs - this.lastFailedBatchAt >= 30_000;
        const hasDeferredOnline = this.backfillState.pendingOnlineRetry;
        const needsInitialBackfill = Boolean(backfill?.enabled && !this.backfillState.initialBackfillCompleted);
        const hasCursorBackfill = Boolean(backfill?.enabled && backfill.cursor.length > 0);
        const retryDue = Boolean(
          backfill?.enabled &&
            backfill.retryPendingCount > 0 &&
            (this.lastIdleBackfillAttemptAt === 0 || nowMs - this.lastIdleBackfillAttemptAt >= 30 * 60 * 1000),
        );
        const idleCooldownOk =
          hasDeferredOnline || this.lastIdleBackfillAttemptAt === 0 || nowMs - this.lastIdleBackfillAttemptAt >= 15_000;
        if (
          enabled &&
          onlineOk &&
          failedBackoffOk &&
          idleCooldownOk &&
          !this.probes.isMediaBusy?.() &&
          !this.probes.isAcousticsMeasurementActive?.() &&
          this.probes.controlReleaseRecognition &&
          (hasDeferredOnline || needsInitialBackfill || hasCursorBackfill || retryDue)
        ) {
          this.lastIdleBackfillAttemptAt = nowMs;
          this.consecutiveHighPriorityRuns = 0;
          if (
            hasDeferredOnline &&
            (this.backfillState.pendingRecognitionTrackIds?.length || this.backfillState.pendingDirectories?.length)
          ) {
            const deferredIds = new Set(this.backfillState.pendingRecognitionTrackIds ?? []);
            const deferredDirs = new Set(this.backfillState.pendingDirectories ?? []);
            const deferredAssets = new Set(this.backfillState.pendingAssets ?? []);
            const deferredScope: ScanScope = {
              tracks: deferredIds,
              assets: deferredAssets,
              directories: deferredDirs,
              neighbors: new Set(deferredIds),
              neighborAssets: new Set(deferredAssets),
            };
            this.startRun('post-scan', deferredScope, { isDeferredOnlineRetry: true });
          } else {
            this.startRun('post-scan', undefined, { isDeferredOnlineRetry: hasDeferredOnline });
          }
        }
        return;
      }
      // 1A 公平调度：连续处理 3 批高优新歌扫描后，若存在待续存量断点且空闲，穿插 1 轮存量微批防止存量饥饿
      const backfill = this.probes.getReleaseRecognitionBackfillState?.();
      if (
        this.consecutiveHighPriorityRuns >= 3 &&
        backfill?.enabled &&
        backfill.cursor.length > 0 &&
        this.probes.automaticEnabled?.() !== false &&
        this.probes.onlineAllowed?.() !== false &&
        !this.probes.isMediaBusy?.() &&
        !running
      ) {
        this.consecutiveHighPriorityRuns = 0;
        this.lastIdleBackfillAttemptAt = Date.now();
        this.startRun('post-scan');
        return;
      }
      const enabled = this.probes.automaticEnabled?.() !== false;
      // R5: 自动总开关关闭时保留未消费扫描，绝不提前 commit 吞掉待办，重新打开总开关后即可自动补齐！
      if (!enabled) {
        return;
      }
      if (this.lastFailedBatchAt > 0 && Date.now() - this.lastFailedBatchAt < 30_000) {
        return;
      }
      if (running || !ready || this.probes.isMediaBusy?.()) {
        const title = running ? '等待各音乐目录扫描结束' : this.probes.isMediaBusy?.() ? '等待播放或测量结束' : '正在核对本批扫描结果';
        if (this.autoPipelineState !== 'armed_after_scan' || this.autoPipelineSummary !== title) {
          this.autoPipelineState = 'armed_after_scan';
          this.autoPipelineTrigger = 'post-scan';
          this.autoPipelineStartedAt = this.autoPipelineFinishedAt = undefined;
          this.autoPipelineStages = BackgroundEngineManager.createInitialPipelineStages();
          this.autoPipelineSummary = title;
          this.emitChanged(true);
        }
        return;
      }
      if (!ready) return;
      const scope = await monitor.delta(pending,() => cancelled() || !!this.probes.isMediaBusy?.());
      if (cancelled() || scope === null) return;
      const now = monitor.poll();
      if (!now.ready || now.running || this.probes.isMediaBusy?.()) return;
      if (this.probes.automaticEnabled?.() === false) return;
      const failed = pending.filter(j => j.phase !== 'completed').length;
      if (!scope?.tracks.size) {
        monitor.commit(pending);
        this.pendingScans = [];
        this.autoPipelineTrigger = 'post-scan';
        this.autoPipelineState = failed ? 'error' : 'completed';
        this.autoPipelineStages = BackgroundEngineManager.createInitialPipelineStages();
        this.autoPipelineFinishedAt = Date.now();
        this.autoPipelineSummary = failed ? '有 ' + failed + ' 个扫描未成功，未启动资料补齐'
          : '未发现新增或变更曲目，本次无需处理';
        for (const stage of this.autoPipelineStages) this.setPipelineStage(stage.id,'skipped',this.autoPipelineSummary);
        this.emitChanged(true);
        return;
      }
      this.activeBatch = pending;
      this.pendingScans = [];
      this.consecutiveHighPriorityRuns += 1;
      this.startRun('post-scan',scope);
    } catch {
      if (!cancelled() && this.autoPipelineState !== 'error') {
        this.autoPipelineState = 'error';
        this.autoPipelineSummary = '扫描记录暂时不可用，保留进度并自动重试';
        this.emitChanged(true);
      }
    } finally { this.checking = false; }
  }

  private stageBusy(status?: Partial<BackgroundTaskSnapshot> | null) {
    return status?.state === 'running' || status?.state === 'yielding' || status?.state === 'paused';
  }

  /** 联网识别许可切换时由宿主即时通知，无需等待下一轮定时轮询即可中断在途外源识别。 */
  public notifyOnlinePermissionChanged(allowed: boolean): void {
    if (!allowed) {
      this.activeOnlineRevokeHandler?.();
    }
  }

  public async controlAutoPipeline(
    action: MediaAutoPipelineAction,
    triggerSource: 'manual' | 'post-scan' = 'manual',
  ): Promise<{ ok: boolean; action: MediaAutoPipelineAction; message: string }> {
    if (this.stopping) return {ok:false,action,message:'正在结束上一次处理'};
    if (action === 'stop') {
      this.stopping = true;
      this.autoPipelineAbort = true;
      this.autoPipelineUserPaused = true;
      this.probes.setAutoPipelineUserPaused?.(true);
      this.autoPipelineRunToken++;
      this.clearScanCompletionWatcher();
      const owned = this.owned;
      this.owned = null;
      let ok = true;
      try {
        if (owned) {
          const status = owned.status();
          if (this.stageBusy(status) && status?.startedAt === owned.started) {
            ok = (await this.controlTask(owned.id,'stop')).ok;
          }
        }
        if (this.autoPipelineCurrentStage === 'release-recognition') {
          await this.probes.controlReleaseRecognition?.('stop');
        }
        if (this.autoPipelineCurrentStage === 'semantic-tagging') {
          await this.probes.stopSemanticTagging?.();
        }
        // 用户停止只确认本次已知且已终态的扫描，绝不提前消费仍在运行中的扫描任务。
        const entries = (this.activeBatch.length ? this.activeBatch : this.pendingScans)
          .filter(j => ['completed', 'failed', 'cancelled'].includes(j.phase));
        if (entries.length) this.followup?.commit(entries);
      } catch { ok = false; }
      this.activeBatch = this.pendingScans = [];
      if (this.autoPipelineCurrentStage) this.setPipelineStage(this.autoPipelineCurrentStage, ok ? 'stopped':'error', ok ? '已手动暂停（需点击恢复）':'未能确认停止');
      this.autoPipelineCurrentStage = null;
      this.autoPipelineState = ok ? 'stopped' : 'error';
      this.autoPipelineFinishedAt = Date.now();
      this.autoPipelineSummary = ok ? '已手动暂停，保留当前断点，需点击恢复才继续' : '未能确认停止，请检查单项任务';
      this.stopping = false;
      this.emitChanged(true);
      return {ok, action, message:this.autoPipelineSummary};
    }

    if (action === 'arm-after-scan') {
      if (this.followup) {
        if (this.autoPipelineUserPaused) {
          return { ok: true, action, message: '自动整理已手动暂停，恢复后将继续跟踪目录扫描' };
        }
        void this.checkScans();
        return {ok:true,action,message:'已由媒体处理中心跟踪各目录扫描'};
      }
      if (this.autoPipelineState === 'running') {
        return { ok: true, action, message: '自动流水线已在运行中' };
      }
      this.clearScanCompletionWatcher();
      this.autoPipelineState = 'armed_after_scan';
      this.autoPipelineTrigger = 'post-scan';
      this.autoPipelineStages = BackgroundEngineManager.createInitialPipelineStages();
      this.autoPipelineCurrentStage = null;
      this.autoPipelineSummary = '扫描结束后自动核对变更';
      this.scanCompletionArmedAt = Date.now();
      this.scanCompletionSeenRunning = this.probes.getLibraryScanStatus?.()?.state === 'running';
      this.emitChanged(true);

      this.scanCompletionTimer = setInterval(() => {
        const st = this.probes.getLibraryScanStatus?.();
        const phase = st?.state ?? 'idle';
        if (phase === 'running' || phase === 'paused') {
          this.scanCompletionSeenRunning = true;
          return;
        }
        const elapsed = Date.now() - this.scanCompletionArmedAt;
        if (phase === 'error') {
          this.clearScanCompletionWatcher();
          this.autoPipelineState = 'idle';
          this.autoPipelineSummary = '上次扫描未完成，已取消自动后续处理';
          this.emitChanged(true);
          return;
        }
        if (this.scanCompletionSeenRunning || (phase === 'completed' && elapsed >= 3_500) || elapsed >= 6 * 3_600_000) {
          this.clearScanCompletionWatcher();
          if (phase === 'completed' && elapsed < 6 * 3_600_000) {
            this.startRun('post-scan');
          } else {
            this.autoPipelineState = 'idle';
            this.emitChanged(true);
          }
        }
      }, Math.min(2_500, Math.max(50, this.pipelinePollMs * 2)));
      this.scanCompletionTimer.unref?.();

      return { ok: true, action, message: '已挂接扫描完成自动流水线，扫描结束后将自动补齐新歌' };
    }

    if (this.autoPipelineState === 'running' || this.autoPipelineState === 'armed_after_scan') {
      return {ok:false,action,message:'已有自动处理任务，请先等待本批结束'};
    }
    this.autoPipelineUserPaused = false;
    this.probes.setAutoPipelineUserPaused?.(false);
    this.startRun(triggerSource);
    return {ok:true,action,message:'已启动后台资料补齐，原始音乐保持只读'};
  }

  private startRun(
    trigger: 'manual' | 'post-scan',
    scope?: ScanScope,
    options: { isDeferredOnlineRetry?: boolean } = {},
  ): void {
    this.clearScanCompletionWatcher();
    this.autoPipelineAbort = false;
    const token = ++this.autoPipelineRunToken;
    this.autoPipelineState = 'running';
    this.autoPipelineTrigger = trigger;
    this.autoPipelineStages = BackgroundEngineManager.createInitialPipelineStages();
    this.autoPipelineStartedAt = Date.now();
    this.autoPipelineFinishedAt = undefined;
    this.autoPipelineSummary = scope ? '正在处理本批 ' + scope.tracks.size + ' 首变更曲目' : '正在核对曲库资料';
    this.emitChanged(true);
    void this.runAutoPipelineAsync(token, scope, options);
  }

  private async runAutoPipelineAsync(
    token: number,
    scope?: ScanScope,
    options: { isDeferredOnlineRetry?: boolean } = {},
  ): Promise<void> {
    const stale = () => this.autoPipelineAbort || token !== this.autoPipelineRunToken;
    const sleep = () => new Promise<void>(resolve => setTimeout(resolve, this.pipelinePollMs));
    const p = this.probes;
    const busy = () => p.isMediaBusy?.() || p.isAcousticsMeasurementActive?.();
    const counts = () => scope ? undefined : p.getAutoPipelinePendingCounts?.();
    let deferCommitForRetry = false;
    let deferredRecognitionOffline = false;
    const runTask = async (id:MediaAutoPipelineStageId, task:BackgroundTaskId,
      status:() => Partial<BackgroundTaskSnapshot> | null | undefined, begin:() => Promise<boolean>) => {
      const initial = status();
      if (!initial) { this.setPipelineStage(id,'skipped','模块未就绪'); return; }
      if (this.stageBusy(initial)) { this.setPipelineStage(id,'skipped','已有独立任务，未重复启动'); return; }
      const started = await begin();
      if (stale()) return;
      let current = status();
      if (!started) {
        this.setPipelineStage(id,current?.state === 'error' ? 'error' : 'skipped',current?.error ?? '未启动，暂无符合条件的项目或服务不可用');
        return;
      }
      const startedAt = current?.startedAt;
      this.owned = {id:task,status,started:startedAt};
      const summary = this.autoPipelineSummary;
      while (this.stageBusy(current)) {
        const message = busy() ? '播放或测量优先，等待空闲继续' : current?.state === 'paused' ? '单项任务已暂停，等待恢复' : summary;
        if (this.autoPipelineSummary !== message) { this.autoPipelineSummary = message; this.emitChanged(true); }
        await sleep();
        if (stale()) return;
        current = status();
        if (current?.startedAt !== startedAt) { this.setPipelineStage(id,'stopped','任务已更换'); return; }
      }
      if (current?.state === 'completed') {
        this.setPipelineStage(id,current.total === 0 ? 'skipped' : 'completed',current.detail ?? (current.total === 0 ? '无待处理项目' : '本次任务已结束'));
      } else if (current?.state === 'idle') this.setPipelineStage(id,'stopped', current.detail ?? '单项任务已停止');
      else this.setPipelineStage(id,'error',current?.error ?? current?.detail ?? '未收到任务完成结果');
    };
    for (const [index,stage] of this.autoPipelineStages.entries()) {
      if (stale()) return;
      const id = this.autoPipelineCurrentStage = stage.id;
      try {
        while (busy() || (this.followup && ['running','paused','unavailable'].includes(this.scanActivity().state ?? ''))) {
          const msg = '等待播放、测量或曲库扫描结束';
          if (this.autoPipelineSummary !== msg) { this.autoPipelineSummary = msg; this.emitChanged(true); }
          await sleep();
          if (stale()) return;
        }
        this.setPipelineStage(id,'running','正在处理本批曲目');
        this.autoPipelineSummary = '第 ' + (index+1) + '/' + this.autoPipelineStages.length + ' 步 · ' + stage.label;
        this.emitChanged(true);
        const skip = (why:string) => this.setPipelineStage(id,'skipped',why);
        if (scope && p.automaticEnabled?.() === false) { skip('自动识别已关闭'); continue; }
        switch (id) {
          case 'rules-normalize': {
            if (!p.runSafeAutoRules) { skip('未挂载规则服务'); break; }
            const result = await p.runSafeAutoRules(scope);
            if (stale()) return;
            this.setPipelineStage(id,result.appliedTotal ? 'completed':'skipped',result.summary);
            break;
          }
          case 'duration-scan':
          case 'loudness-scan': {
            const duration = id === 'duration-scan';
            const control = duration ? p.controlDurationScan : p.controlLoudnessScan;
            const status = duration ? p.getDurationScanStatus : p.getLoudnessScanStatus;
            if (!control || !status) { skip('分析模块不可用'); break; }
            if (duration && counts()?.durationMissing === 0) { skip('暂无缺失时长'); break; }
            await runTask(id,id,status,async () => {
              const result = await control('start',scope);
              return typeof result === 'boolean' ? result : result.ok;
            });
            break;
          }
          case 'release-recognition': {
            if (!p.controlReleaseRecognition || !p.waitForReleaseRecognition) {
              skip('发行识别模块未挂载');
              break;
            }
            if (p.onlineAllowed?.() === false) {
              deferredRecognitionOffline = true;
              skip('未启用联网识别，待联网后自动补查');
              break;
            }
            const backfill = p.getReleaseRecognitionBackfillState?.();
            const hasDownstreamPending = (): boolean => {
              const c = counts();
              const pendingLoudness = c?.loudnessPending ?? 0;
              const pendingArtwork = c?.artworkMissing ?? 0;
              const pendingLyrics = p.onlineAllowed?.() !== false ? (c?.lyricsMissing ?? 0) : 0;
              const pendingAcoustic =
                this.policy.autoIndexNewTracks && this.modelState === 'ready' && Boolean(this.getWorkerBinaryPath())
                  ? this.getSnapshot().acousticModel.pendingTrackCount
                  : 0;
              const pendingSemantic = p.getPendingSemanticCount?.() ?? 0;
              return pendingLoudness > 0 || pendingArtwork > 0 || pendingLyrics > 0 || pendingAcoustic > 0 || pendingSemantic > 0;
            };
            // 无范围存量巡航时，若下游声学/响度/封面/歌词/语义步骤仍有待办，先跑 1 个轻量微批（30 张）保存断点并立即轮转下游，
            // 避免慢速联网识别长期阻塞后续本地算力与补齐步骤；下游清零后或增量新歌仍连续推进至 remaining === 0。
            const rotateForDownstream = !scope && Boolean(backfill?.enabled) && hasDownstreamPending();
            const batchMaxReleases = rotateForDownstream ? 30 : 200;
            let totalProcessed = 0;
            let totalExact = 0;
            let totalConflict = 0;
            let yieldedRemaining = 0;
            let cursor = scope ? '' : (backfill?.cursor ?? '');
            // R5: 无论带范围增量（如一次导入 201/401 张）还是无范围存量巡航，均按页连续推进直至 remaining === 0
            const maxMicroBatches = scope ? 128 : (rotateForDownstream ? 1 : (backfill?.enabled ? 128 : 1));
            let stoppedEarly = false;
            let recognitionCompletedCleanly = false;
            let encounteredError: string | undefined;

            for (let pass = 0; pass < maxMicroBatches; pass += 1) {
              if (stale()) { stoppedEarly = true; break; }
              if (p.onlineAllowed?.() === false) {
                stoppedEarly = true;
                deferredRecognitionOffline = true;
                break;
              }
              while (busy()) {
                const msg = '播放或声学测量优先，发行识别已自动让路';
                if (this.autoPipelineSummary !== msg) { this.autoPipelineSummary = msg; this.emitChanged(true); }
                await sleep();
                if (stale()) { stoppedEarly = true; break; }
              }
              if (stoppedEarly) break;

              // R5 并发归属保护：若另一独立识别任务正在运行，明确等待对方结束后再启动本次专属范围，绝不借对方回执结账
              let okStart = false;
              let startRes: BackgroundTaskControlProbeResult = false;
              for (let busyAttempt = 0; busyAttempt < 8; busyAttempt += 1) {
                if (stale()) { stoppedEarly = true; break; }
                if (p.onlineAllowed?.() === false) {
                  stoppedEarly = true;
                  deferredRecognitionOffline = true;
                  break;
                }
                startRes = await p.controlReleaseRecognition('start', {
                  ...(scope ? { scope } : {}),
                  onlyPending: true,
                  maxReleases: batchMaxReleases,
                  ...(cursor ? { cursor } : {}),
                });
                okStart = typeof startRes === 'boolean' ? startRes : startRes.ok;
                if (okStart) break;
                const errMsg = typeof startRes === 'object' ? (startRes.message ?? '') : '';
                const isBusyConflict =
                  typeof startRes === 'boolean' || /^BUSY:/iu.test(errMsg) || /正在运行/u.test(errMsg);
                if (!isBusyConflict) {
                  encounteredError = errMsg || '整张发行识别启动失败';
                  break;
                }
                await p.waitForReleaseRecognition();
                await sleep();
              }
              if (stoppedEarly) break;
              if (!okStart) {
                encounteredError = encounteredError || '已有其他发行识别占用，保留本批稍后重试';
                break;
              }

              // R5 运行中联网许可撤回守护：支持事件即时通知 + 温和轮询（生产默认 1000ms，不再 5ms 空转 stat）
              let revokedMidRun = false;
              const triggerOnlineRevoke = () => {
                if (revokedMidRun) return;
                revokedMidRun = true;
                void p.controlReleaseRecognition?.('stop');
              };
              this.activeOnlineRevokeHandler = triggerOnlineRevoke;
              const onlineGuardTimer = p.onlineAllowed
                ? setInterval(() => {
                    if (p.onlineAllowed?.() === false) {
                      triggerOnlineRevoke();
                    }
                  }, this.onlineGuardPollMs)
                : null;
              onlineGuardTimer?.unref?.();
              // 实时把当前正在核验的专辑名与批内进度透出给桌面界面，避免长批次期间界面长时间静默
              let lastLiveStageText = '';
              const liveProgressTimer = p.getReleaseRecognitionStatus
                ? setInterval(() => {
                    if (stale() || revokedMidRun) return;
                    const live = p.getReleaseRecognitionStatus?.();
                    if (!live || live.state !== 'running') return;
                    const liveDetail = live.detail
                      ? `正在核验：${live.detail}`
                      : typeof live.current === 'number' && typeof live.total === 'number' && live.total > 0
                        ? `正在核验 ${live.current}/${live.total} 张…`
                        : '';
                    if (liveDetail && liveDetail !== lastLiveStageText) {
                      lastLiveStageText = liveDetail;
                      this.setPipelineStage(id, 'running', liveDetail);
                      this.autoPipelineSummary = `第 ${index + 1}/${this.autoPipelineStages.length} 步 · ${stage.label}（${liveDetail}）`;
                      this.emitChanged(true);
                    }
                  }, 1500)
                : null;
              liveProgressTimer?.unref?.();
              let job: Awaited<ReturnType<NonNullable<BackgroundEngineExternalProbes['waitForReleaseRecognition']>>> = null;
              try {
                job = await p.waitForReleaseRecognition();
              } finally {
                if (this.activeOnlineRevokeHandler === triggerOnlineRevoke) {
                  this.activeOnlineRevokeHandler = null;
                }
                if (onlineGuardTimer) clearInterval(onlineGuardTimer);
                if (liveProgressTimer) clearInterval(liveProgressTimer);
              }
              if (stale()) { stoppedEarly = true; break; }
              if (revokedMidRun || p.onlineAllowed?.() === false) {
                if (job) {
                  totalProcessed += job.processedReleases;
                  totalExact += job.exactEditionCount ?? 0;
                  totalConflict += job.conflictCount ?? 0;
                }
                if (!scope && job?.nextCursor) {
                  p.setReleaseRecognitionBackfillCursor?.(job.nextCursor);
                }
                stoppedEarly = true;
                deferredRecognitionOffline = true;
                break;
              }
              if (!job) break;
              if (job.state === 'error') {
                encounteredError = job.error || '发行识别执行异常';
                break;
              }
              totalProcessed += job.processedReleases;
              totalExact += job.exactEditionCount ?? 0;
              totalConflict += job.conflictCount ?? 0;

              if ((job.remainingReleases ?? 0) > 0 && job.nextCursor && job.nextCursor !== cursor) {
                cursor = job.nextCursor;
                if (!scope) p.setReleaseRecognitionBackfillCursor?.(cursor);
                if (rotateForDownstream) {
                  yieldedRemaining = job.remainingReleases ?? 0;
                  break;
                }
                this.setPipelineStage(
                  id,
                  'running',
                  `已核验 ${totalProcessed} 张（精确版 ${totalExact} · 待确认 ${totalConflict}），余 ${job.remainingReleases} 张自动续批…`,
                );
                this.emitChanged(true);
                // 1A 公平让位：仅在无范围存量巡航时，若此时有新扫描到的新歌排队，保存存量断点并让出给高优新歌
                if (!scope && this.followup && this.followup.poll().pending.length > 0) {
                  stoppedEarly = true;
                  break;
                }
                continue;
              }
              if (!scope) {
                p.setReleaseRecognitionBackfillCursor?.('');
              }
              recognitionCompletedCleanly = true;
              break;
            }
            if (stale()) return;
            if (encounteredError) {
              deferCommitForRetry = true;
              this.setPipelineStage(id, 'error', encounteredError);
            } else if (stoppedEarly) {
              if (deferredRecognitionOffline && scope) {
                const mergedTracks = new Set([...(this.backfillState.pendingRecognitionTrackIds ?? []), ...scope.tracks]);
                const mergedDirs = new Set([...(this.backfillState.pendingDirectories ?? []), ...scope.directories]);
                const mergedAssets = new Set([...(this.backfillState.pendingAssets ?? []), ...scope.assets]);
                this.backfillState.pendingOnlineRetry = true;
                if (mergedTracks.size <= 5000) this.backfillState.pendingRecognitionTrackIds = [...mergedTracks];
                else delete this.backfillState.pendingRecognitionTrackIds;
                if (mergedDirs.size > 0 && mergedDirs.size <= 5000) this.backfillState.pendingDirectories = [...mergedDirs];
                else if (mergedDirs.size > 5000) delete this.backfillState.pendingDirectories;
                if (mergedAssets.size > 0 && mergedAssets.size <= 5000) this.backfillState.pendingAssets = [...mergedAssets];
                else if (mergedAssets.size > 5000) delete this.backfillState.pendingAssets;
                this.saveBackfillState();
              }
              this.setPipelineStage(
                id,
                'stopped',
                deferredRecognitionOffline
                  ? `联网许可已关闭，已中止后续请求（本批已完成 ${totalProcessed} 张，断点已保存）`
                  : `已暂停（本批已完成 ${totalProcessed} 张，断点已保存）`,
              );
            } else if (totalProcessed === 0) {
              if (recognitionCompletedCleanly) {
                if (!scope) {
                  this.backfillState.initialBackfillCompleted = true;
                  this.backfillState.pendingOnlineRetry = false;
                  delete this.backfillState.pendingRecognitionTrackIds;
                  delete this.backfillState.pendingDirectories;
                  delete this.backfillState.pendingAssets;
                  this.backfillState.lastBackfillCompletedAt = Date.now();
                  this.saveBackfillState();
                } else if (options.isDeferredOnlineRetry) {
                  this.backfillState.pendingOnlineRetry = false;
                  delete this.backfillState.pendingRecognitionTrackIds;
                  delete this.backfillState.pendingDirectories;
                  delete this.backfillState.pendingAssets;
                  this.saveBackfillState();
                }
              }
              skip('暂无待核验的发行单元');
            } else {
              if (recognitionCompletedCleanly) {
                if (!scope) {
                  this.backfillState.initialBackfillCompleted = true;
                  this.backfillState.pendingOnlineRetry = false;
                  delete this.backfillState.pendingRecognitionTrackIds;
                  delete this.backfillState.pendingDirectories;
                  delete this.backfillState.pendingAssets;
                  this.backfillState.lastBackfillCompletedAt = Date.now();
                  this.saveBackfillState();
                } else if (options.isDeferredOnlineRetry) {
                  this.backfillState.pendingOnlineRetry = false;
                  delete this.backfillState.pendingRecognitionTrackIds;
                  delete this.backfillState.pendingDirectories;
                  delete this.backfillState.pendingAssets;
                  this.saveBackfillState();
                }
              }
              const summaryParts = [`已核验 ${totalProcessed} 张`];
              if (totalExact > 0) summaryParts.push(`精确版 ${totalExact}`);
              if (totalConflict > 0) summaryParts.push(`待确认 ${totalConflict}`);
              if (yieldedRemaining > 0) summaryParts.push(`余 ${yieldedRemaining} 张空闲自动续批`);
              this.setPipelineStage(id, 'completed', summaryParts.join(' · '));
            }
            break;
          }
          case 'acoustic-index': {
            this.refreshInstalledModelState();
            if (!this.policy.autoIndexNewTracks) { skip('已关闭自动声学索引'); break; }
            if (this.modelState !== 'ready' || !this.getWorkerBinaryPath()) { skip('未安装模型或声学引擎'); break; }
            if (!scope && this.getSnapshot().acousticModel.pendingTrackCount <= 0) { skip('暂无待索引曲目'); break; }
            await runTask(id,id,() => ({state:this.acousticTaskState,
              ...(this.acousticStartedAt ? {startedAt:this.acousticStartedAt} : {}),
              ...(this.acousticError ? {error:this.acousticError} : {}),
              ...(this.acousticDetail ? {detail:this.acousticDetail} : {})}),
              async () => (await this.triggerIncrementalIndex(scope ? {tracks:scope.tracks} : undefined)).started);
            break;
          }
          case 'artwork-batch':
          case 'lyrics-batch': {
            const onlineBlocked = p.onlineAllowed?.() === false;
            if (id === 'lyrics-batch' && (onlineBlocked || (scope && p.onlineAllowed?.() !== true))) {
              skip('未启用联网识别，保留本地资料');
              break;
            }
            const art = id === 'artwork-batch';
            const start = art ? p.startPrivateArtworkBatch : p.startPrivateLyricsBatch;
            const status = art ? p.getArtworkQueueStatus : p.getLyricsBatchStatus;
            if (!start || !status) { skip('资料服务未就绪'); break; }
            if (art && counts()?.artworkMissing === 0) { skip('暂无待补封面'); break; }
            const forceLocalOnly = onlineBlocked || (!!scope && p.onlineAllowed?.() !== true);
            await runTask(id, art ? 'artwork-queue' : id, status, async () => start(scope, forceLocalOnly));
            break;
          }
          case 'semantic-tagging': {
            if (!p.runSemanticTagging) { skip('未挂载声学语义分析服务'); break; }
            const pendingSem = p.getPendingSemanticCount?.();
            if (!scope && pendingSem !== undefined && pendingSem <= 0) { skip('声学语义标签已与最新向量同步'); break; }
            const res = await p.runSemanticTagging();
            if (stale()) return;
            this.setPipelineStage(id, res.skipped ? 'skipped' : 'completed', res.summary);
            break;
          }
        }
      } catch {
        if (stale()) return;
        this.setPipelineStage(id,'error','本步骤未完成，可在单项任务中核对');
      } finally { if (!stale()) this.owned = null; }
    }
    if (stale()) return;
    const count = (state:MediaAutoPipelineStageSnapshot['state']) => this.autoPipelineStages.filter(s => s.state === state).length;
    const failed = this.activeBatch.filter(j => j.phase !== 'completed').length;
    let summary = '完成 ' + count('completed') + ' 步 · 跳过 ' + count('skipped') + ' 步 · 异常 ' + count('error') + ' 步';
    if (count('stopped')) summary += ' · 中止 ' + count('stopped') + ' 步';
    if (failed) summary += ' · 另有 ' + failed + ' 个扫描未成功';
    // R5 + R6 #06: 离线扫描完成本地阶段后持久化待补查曲目与目录集合，恢复联网后识别与封面均能自动续办
    if (deferredRecognitionOffline && scope) {
      const mergedTracks = new Set([...(this.backfillState.pendingRecognitionTrackIds ?? []), ...scope.tracks]);
      const mergedDirs = new Set([...(this.backfillState.pendingDirectories ?? []), ...scope.directories]);
      const mergedAssets = new Set([...(this.backfillState.pendingAssets ?? []), ...scope.assets]);
      this.backfillState.pendingOnlineRetry = true;
      if (mergedTracks.size <= 5000) this.backfillState.pendingRecognitionTrackIds = [...mergedTracks];
      else delete this.backfillState.pendingRecognitionTrackIds;
      if (mergedDirs.size > 0 && mergedDirs.size <= 5000) this.backfillState.pendingDirectories = [...mergedDirs];
      else if (mergedDirs.size > 5000) delete this.backfillState.pendingDirectories;
      if (mergedAssets.size > 0 && mergedAssets.size <= 5000) this.backfillState.pendingAssets = [...mergedAssets];
      else if (mergedAssets.size > 5000) delete this.backfillState.pendingAssets;
      this.saveBackfillState();
    }
    this.autoPipelineState = count('error') || failed ? 'error' : count('stopped') ? 'stopped' : 'completed';
    if (deferCommitForRetry) {
      // R5: 识别阶段失败时不提前结清扫描批，保留恢复机会并在冷却后或重启后自动补跑
      this.lastFailedBatchAt = Date.now();
    } else {
      try {
        if (this.activeBatch.length) this.followup?.commit(this.activeBatch);
      } catch { this.autoPipelineState = 'error'; summary += ' · 未保存进度'; }
    }
    this.activeBatch = [];
    this.autoPipelineCurrentStage = null;
    this.autoPipelineFinishedAt = Date.now();
    this.autoPipelineSummary = summary;
    this.emitChanged(true);
  }

  public dispose(): void {
    if (this.followupInitTimer) {
      clearTimeout(this.followupInitTimer);
      this.followupInitTimer = undefined;
    }
    clearInterval(this.followupTimer);
    delete this.followup;
    this.autoPipelineAbort = true;
    this.autoPipelineRunToken += 1;
    this.clearScanCompletionWatcher();
    this.transferAbort?.abort();
    this.stopYieldWatchTimer();
    if (this.acousticStopKillTimer) {
      clearTimeout(this.acousticStopKillTimer);
      this.acousticStopKillTimer = null;
    }
    this.acousticStopping = false;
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
