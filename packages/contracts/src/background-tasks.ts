/**
 * Mousa 7.1 Unified Background Engines & Native Acoustic Model Runtime Contracts.
 *
 * Exposes live observability & user controls across:
 *   - Native CoreML/ONNX CLAP acoustic engine (audio + text towers, ~388 MB FP16)
 *   - Local library scanner (musicbridge-media-worker)
 *   - Album artwork queue
 *   - Exact duration scanner
 *   - Loudness (EBU R128) analyzer
 *   - Governance batch jobs (lyrics, CUE split, online genre enrichment, SACD ISO extraction)
 */

export const BACKGROUND_TASK_IDS = [
  'acoustic-index',
  'library-scan',
  'artwork-queue',
  'duration-scan',
  'release-recognition',
  'loudness-scan',
  'lyrics-batch',
  'cue-split-batch',
  'genre-enrichment',
  'sacd-extract',
] as const;

export type BackgroundTaskId = (typeof BACKGROUND_TASK_IDS)[number];

export const BACKGROUND_TASK_STATES = [
  'idle',
  'running',
  'paused',
  'yielding',
  'completed',
  'error',
  'unavailable',
] as const;

export type BackgroundTaskState = (typeof BACKGROUND_TASK_STATES)[number];

export interface BackgroundTaskSnapshot {
  id: BackgroundTaskId;
  label: string;
  description: string;
  state: BackgroundTaskState;
  current: number;
  total: number;
  progressPct: number;
  ratePerSec?: number;
  etaSeconds?: number;
  detail?: string;
  error?: string;
  startedAt?: number;
  updatedAt: number;
  canPause: boolean;
  canResume: boolean;
  canStart: boolean;
  canStop: boolean;
}

export const ACOUSTIC_MODEL_STATES = [
  'not_installed',
  'downloading',
  'lan_syncing',
  'importing',
  'verifying',
  'ready',
  'error',
] as const;

export type AcousticModelState = (typeof ACOUSTIC_MODEL_STATES)[number];

export const ACOUSTIC_WORKER_MODES = ['idle_only', 'balanced', 'turbo'] as const;
export type AcousticWorkerMode = (typeof ACOUSTIC_WORKER_MODES)[number];

export interface AcousticWorkerPolicy {
  mode: AcousticWorkerMode;
  maxWorkers: number;
  yieldOnHiResPlayback: boolean;
  pauseOnAcousticsMeasurement: boolean;
  autoIndexNewTracks: boolean;
}

export function buildHostWorkerPresets(cpuCores: number): {
  hostCpuCores: number;
  maxAllowed: number;
  presets: readonly number[];
  recommended: number;
} {
  const cores = Math.max(1, Math.min(128, Math.floor(cpuCores) || 4));
  const maxAllowed = cores <= 4 ? cores : Math.max(2, cores - 2);
  let raw: number[];
  if (cores <= 4) {
    raw = [1, 2, 4];
  } else if (cores <= 8) {
    raw = [1, 2, 4, maxAllowed];
  } else if (cores <= 14) {
    raw = [1, 2, 4, 6, 8, Math.min(12, maxAllowed)];
  } else if (cores <= 20) {
    raw = [1, 2, 4, 8, 12, Math.min(16, maxAllowed)];
  } else if (cores <= 32) {
    raw = [1, 2, 4, 8, 12, 16, 24];
  } else {
    raw = [1, 2, 4, 8, 16, 24, 32, Math.min(48, cores - 4)];
  }
  const presets = [...new Set(raw.filter(n => n >= 1 && n <= maxAllowed))].sort((a, b) => a - b);
  const targetRec = cores <= 6 ? Math.min(4, maxAllowed) : Math.max(4, Math.min(12, Math.floor(cores / 2.5)));
  const recommended = presets.reduce((best, n) => (Math.abs(n - targetRec) < Math.abs(best - targetRec) ? n : best), presets[0] ?? 2);
  return { hostCpuCores: cores, maxAllowed, presets, recommended };
}

export interface AcousticModelRuntimeSnapshot {
  modelId: string;
  displayName: string;
  precision: 'fp16' | 'int8';
  format: 'coreml-fp16' | 'onnx-fp16' | 'python-legacy';
  hasAudioTower: boolean;
  hasTextTower: boolean;
  audioTowerBytes: number;
  textTowerBytes: number;
  totalSizeBytes: number;
  installDir: string;
  state: AcousticModelState;
  transferProgressPct?: number;
  transferDetail?: string;
  error?: string;
  workerBinaryPresent: boolean;
  workerBackend: 'coreml-ane' | 'onnx-coreml' | 'dsp-fallback';
  indexVersion?: string;
  indexSchemaVersion?: number;
  indexedTrackCount: number;
  indexedCueCount: number;
  totalCatalogTracks: number;
  pendingTrackCount: number;
  lastIndexedAt?: number;
  policy: AcousticWorkerPolicy;
}

export const MEDIA_AUTO_PIPELINE_STAGE_IDS = [
  'rules-normalize',
  'duration-scan',
  'release-recognition',
  'loudness-scan',
  'acoustic-index',
  'artwork-batch',
  'lyrics-batch',
  'semantic-tagging',
] as const;

export type MediaAutoPipelineStageId = (typeof MEDIA_AUTO_PIPELINE_STAGE_IDS)[number];

export type MediaAutoPipelineStageState = 'pending' | 'running' | 'completed' | 'skipped' | 'stopped' | 'error';

export interface MediaAutoPipelineStageSnapshot {
  id: MediaAutoPipelineStageId;
  label: string;
  description: string;
  state: MediaAutoPipelineStageState;
  detail?: string;
}

export type MediaAutoPipelineState = 'idle' | 'armed_after_scan' | 'running' | 'completed' | 'stopped' | 'error';

export type MediaAutoPipelineAction = 'start' | 'stop' | 'arm-after-scan';

export interface MediaAutoPipelineSnapshot {
  state: MediaAutoPipelineState;
  trigger: 'manual' | 'post-scan' | null;
  currentStageId: MediaAutoPipelineStageId | null;
  completedStages: number;
  totalStages: number;
  stages: readonly MediaAutoPipelineStageSnapshot[];
  summary: string;
  userPaused?: boolean;
  backfillRemaining?: number;
  retryPendingCount?: number;
  startedAt?: number;
  finishedAt?: number;
  updatedAt: number;
}

export interface BackgroundEngineSnapshot {
  activeCount: number;
  hasError: boolean;
  yieldingReason: 'hires_playback' | 'acoustics_measurement' | null;
  tasks: readonly BackgroundTaskSnapshot[];
  acousticModel: AcousticModelRuntimeSnapshot;
  autoPipeline?: MediaAutoPipelineSnapshot;
  hostCpuCores?: number;
  hostMemoryGb?: number;
  availableWorkerPresets?: readonly number[];
  recommendedWorkers?: number;
  effectiveWorkers?: number;
  updatedAt: number;
}

export type BackgroundTaskControlAction = 'start' | 'pause' | 'resume' | 'stop';

export interface BackgroundEngineCommandPayloads {
  'backgroundEngines.getSnapshot': Record<string, never>;
  'backgroundEngines.controlTask': {
    taskId: BackgroundTaskId;
    action: BackgroundTaskControlAction;
  };
  'backgroundEngines.updateAcousticPolicy': {
    policy: Partial<AcousticWorkerPolicy>;
  };
  'backgroundEngines.startModelDownload': {
    mirrorUrl?: string;
    includeTextTower?: boolean;
  };
  'backgroundEngines.importLocalModelPack': {
    packFilePath: string;
  };
  'backgroundEngines.syncModelFromLanPeer': {
    peerBaseUrl: string;
    includeAcousticIndex?: boolean;
  };
  'backgroundEngines.removeModelPack': Record<string, never>;
  'backgroundEngines.triggerIncrementalIndex': {
    maxTracks?: number;
    remapLegacyGenresOnly?: boolean;
  };
  'backgroundEngines.controlAutoPipeline': {
    action: MediaAutoPipelineAction;
  };
}

export interface BackgroundEngineCommandResults {
  'backgroundEngines.getSnapshot': BackgroundEngineSnapshot;
  'backgroundEngines.controlTask': {
    ok: boolean;
    taskId: BackgroundTaskId;
    action: BackgroundTaskControlAction;
    message?: string;
    snapshot: BackgroundEngineSnapshot;
  };
  'backgroundEngines.updateAcousticPolicy': {
    policy: AcousticWorkerPolicy;
    snapshot: BackgroundEngineSnapshot;
  };
  'backgroundEngines.startModelDownload': {
    started: boolean;
    message: string;
    snapshot: BackgroundEngineSnapshot;
  };
  'backgroundEngines.importLocalModelPack': {
    imported: boolean;
    message: string;
    snapshot: BackgroundEngineSnapshot;
  };
  'backgroundEngines.syncModelFromLanPeer': {
    started: boolean;
    message: string;
    snapshot: BackgroundEngineSnapshot;
  };
  'backgroundEngines.removeModelPack': {
    removed: boolean;
    snapshot: BackgroundEngineSnapshot;
  };
  'backgroundEngines.triggerIncrementalIndex': {
    started: boolean;
    pendingCount: number;
    message: string;
    snapshot: BackgroundEngineSnapshot;
  };
  'backgroundEngines.controlAutoPipeline': {
    ok: boolean;
    action: MediaAutoPipelineAction;
    message: string;
    snapshot: BackgroundEngineSnapshot;
  };
}

export type BackgroundEngineCommand = keyof BackgroundEngineCommandPayloads;

export const BACKGROUND_ENGINE_IPC_COMMANDS: readonly BackgroundEngineCommand[] = [
  'backgroundEngines.getSnapshot',
  'backgroundEngines.controlTask',
  'backgroundEngines.updateAcousticPolicy',
  'backgroundEngines.startModelDownload',
  'backgroundEngines.importLocalModelPack',
  'backgroundEngines.syncModelFromLanPeer',
  'backgroundEngines.removeModelPack',
  'backgroundEngines.triggerIncrementalIndex',
  'backgroundEngines.controlAutoPipeline',
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isBackgroundTaskId(v: unknown): v is BackgroundTaskId {
  return typeof v === 'string' && (BACKGROUND_TASK_IDS as readonly string[]).includes(v);
}

export function isBackgroundEngineCommand(command: string): command is BackgroundEngineCommand {
  return (BACKGROUND_ENGINE_IPC_COMMANDS as readonly string[]).includes(command);
}

export function isBackgroundEngineSnapshot(value: unknown): value is BackgroundEngineSnapshot {
  return isRecord(value)
    && typeof value.activeCount === 'number'
    && typeof value.hasError === 'boolean'
    && Array.isArray(value.tasks)
    && isRecord(value.acousticModel)
    && typeof value.updatedAt === 'number';
}

export function isBackgroundEngineCommandPayload(command: BackgroundEngineCommand, payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  switch (command) {
    case 'backgroundEngines.getSnapshot':
    case 'backgroundEngines.removeModelPack':
      return Object.keys(payload).length === 0;
    case 'backgroundEngines.controlTask':
      return isBackgroundTaskId(payload.taskId)
        && typeof payload.action === 'string'
        && ['start', 'pause', 'resume', 'stop'].includes(payload.action);
    case 'backgroundEngines.updateAcousticPolicy': {
      if (!isRecord(payload.policy)) return false;
      const p = payload.policy;
      if (p.mode !== undefined && !(ACOUSTIC_WORKER_MODES as readonly string[]).includes(String(p.mode))) return false;
      if (p.maxWorkers !== undefined && (!Number.isSafeInteger(Number(p.maxWorkers)) || Number(p.maxWorkers) < 1 || Number(p.maxWorkers) > 64)) return false;
      if (p.yieldOnHiResPlayback !== undefined && typeof p.yieldOnHiResPlayback !== 'boolean') return false;
      if (p.pauseOnAcousticsMeasurement !== undefined && typeof p.pauseOnAcousticsMeasurement !== 'boolean') return false;
      if (p.autoIndexNewTracks !== undefined && typeof p.autoIndexNewTracks !== 'boolean') return false;
      return true;
    }
    case 'backgroundEngines.startModelDownload':
      return (payload.mirrorUrl === undefined || (typeof payload.mirrorUrl === 'string' && payload.mirrorUrl.length <= 1024))
        && (payload.includeTextTower === undefined || typeof payload.includeTextTower === 'boolean');
    case 'backgroundEngines.importLocalModelPack':
      return typeof payload.packFilePath === 'string' && payload.packFilePath.length > 0 && payload.packFilePath.length <= 4096;
    case 'backgroundEngines.syncModelFromLanPeer':
      return typeof payload.peerBaseUrl === 'string' && /^https?:\/\/.{3,256}$/iu.test(payload.peerBaseUrl)
        && (payload.includeAcousticIndex === undefined || typeof payload.includeAcousticIndex === 'boolean');
    case 'backgroundEngines.triggerIncrementalIndex':
      return (payload.maxTracks === undefined || (typeof payload.maxTracks === 'number' && Number.isSafeInteger(payload.maxTracks) && payload.maxTracks >= 0 && payload.maxTracks <= 500_000))
        && (payload.remapLegacyGenresOnly === undefined || typeof payload.remapLegacyGenresOnly === 'boolean');
    case 'backgroundEngines.controlAutoPipeline':
      return typeof payload.action === 'string' && ['start', 'stop', 'arm-after-scan'].includes(payload.action);
  }
}

export function isBackgroundEngineCommandResult(command: BackgroundEngineCommand, value: unknown): boolean {
  if (!isRecord(value)) return false;
  switch (command) {
    case 'backgroundEngines.getSnapshot':
      return typeof value.activeCount === 'number' && Array.isArray(value.tasks) && isRecord(value.acousticModel);
    case 'backgroundEngines.controlTask':
      return typeof value.ok === 'boolean' && isBackgroundTaskId(value.taskId) && isRecord(value.snapshot);
    case 'backgroundEngines.updateAcousticPolicy':
      return isRecord(value.policy) && isRecord(value.snapshot);
    case 'backgroundEngines.startModelDownload':
    case 'backgroundEngines.syncModelFromLanPeer':
    case 'backgroundEngines.triggerIncrementalIndex':
      return typeof value.started === 'boolean' && isRecord(value.snapshot);
    case 'backgroundEngines.importLocalModelPack':
      return typeof value.imported === 'boolean' && isRecord(value.snapshot);
    case 'backgroundEngines.removeModelPack':
      return typeof value.removed === 'boolean' && isRecord(value.snapshot);
    case 'backgroundEngines.controlAutoPipeline':
      return typeof value.ok === 'boolean' && typeof value.action === 'string' && isRecord(value.snapshot);
  }
}
