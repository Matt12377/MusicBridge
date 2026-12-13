import type { LyricsSnapshot } from './lyrics.js';

export type KaraokeSeparationMode = 'standard' | 'karaoke';
export type KaraokeCompressorPreset = 'off' | 'gentle' | 'studio' | 'broadcast';
export type KaraokeReverbPreset = 'off' | 'room' | 'plate' | 'hall';
export type KaraokeExportFormat = 'flac' | 'wav';

export interface KaraokeAudioDeviceInfo {
  uid: string;
  name: string;
  manufacturer: string;
  transportType: string;
  activeSampleRateHz: number;
  sampleRates: number[];
  inputChannels: number;
  outputChannels: number;
  inputChannelLabels: string[];
  isDefaultInput: boolean;
  isDefaultOutput: boolean;
  isDuplexCapable: boolean;
  isVirtualOrLoopback: boolean;
  inputLatencyMs: number;
  outputLatencyMs: number;
  estimatedRoundTripLatencyMs: number;
}

export interface KaraokeVocalMixParams {
  vocalOffsetMs: number;
  backingGainDb: number;
  guideGainDb: number;
  vocalGainDb: number;
  hpfHz: number;
  deEsserAmount: number;
  compressorPreset: KaraokeCompressorPreset;
  reverbPreset: KaraokeReverbPreset;
  reverbWet: number;
  masterCeilingDbfs: number;
  pitchSemitones: number;
}

export const DEFAULT_KARAOKE_VOCAL_MIX_PARAMS: KaraokeVocalMixParams = {
  vocalOffsetMs: 0,
  backingGainDb: 0,
  guideGainDb: -120,
  vocalGainDb: 0,
  hpfHz: 80,
  deEsserAmount: 0.35,
  compressorPreset: 'studio',
  reverbPreset: 'plate',
  reverbWet: 0.16,
  masterCeilingDbfs: -1.0,
  pitchSemitones: 0,
};

export interface KaraokeStemRecord {
  id: string;
  sourceTrackId: string;
  sourceFingerprint: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  mode: KaraokeSeparationMode;
  modelFilename: string;
  backingWavPath: string;
  guideWavPath: string;
  sampleRateHz: number;
  bpm: number | null;
  bpmConfidence: number | null;
  keyName: string | null;
  camelotKey: string | null;
  keyConfidence: number | null;
  waveformPeaks: number[];
  lyrics: LyricsSnapshot | null;
  sizeBytes: number;
  locked: boolean;
  createdAt: string;
  lastUsedAt: string;
}

export type KaraokeSeparationJobStatus =
  | 'queued'
  | 'slicing'
  | 'separating'
  | 'analyzing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface KaraokeSeparationJob {
  jobId: string;
  sourceTrackId: string;
  title: string;
  artist: string;
  mode: KaraokeSeparationMode;
  status: KaraokeSeparationJobStatus;
  progress: number;
  stageText: string;
  stemId: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface KaraokeTakeRecord {
  takeId: string;
  stemId: string;
  takeNumber: number;
  label: string;
  rawVocalWavPath: string;
  auditionWetWavPath: string | null;
  sampleRateHz: number;
  durationMs: number;
  peakDbfs: number;
  autoLatencyOffsetMs: number;
  clippedSamples: number;
  overflowCount: number;
  mixParams: KaraokeVocalMixParams;
  waveformPeaks: number[];
  createdAt: string;
}

export interface KaraokeRenderRecord {
  renderId: string;
  stemId: string;
  takeId: string;
  title: string;
  artist: string;
  outputFormat: KaraokeExportFormat;
  mixPath: string;
  stemsDir: string | null;
  durationMs: number;
  sampleRateHz: number;
  peakDbfs: number;
  rmsDbfs: number;
  mixParams: KaraokeVocalMixParams;
  createdAt: string;
}

export type KaraokeTransportState = 'idle' | 'playing' | 'paused' | 'count_in' | 'recording';

export interface KaraokeSessionTelemetry {
  state: KaraokeTransportState;
  activeStemId: string | null;
  activeTakeId: string | null;
  positionMs: number;
  durationMs: number;
  sampleRateHz: number;
  inputPeakDbfs: number;
  outputPeakDbfs: number;
  clippedSamples: number;
  overflowCount: number;
  autoLatencyOffsetMs: number;
  countInRemaining: number;
  duplexSameClock: boolean;
  hasInputActive: boolean;
  backingGain: number;
  guideGain: number;
  vocalGain: number;
  softwareMonitorEnabled: boolean;
  pitchSemitones: number;
  pitchShiftingBusy: boolean;
}

export interface KaraokeRuntimeStatus {
  engineAvailable: boolean;
  engineVersion: string | null;
  mlxRuntimeAvailable: boolean;
  ffmpegAvailable: boolean;
  standardModelReady: boolean;
  karaokeModelReady: boolean;
  vaultDir: string;
  cacheBytes: number;
  cacheQuotaBytes: number;
  activeOutputDeviceUid: string;
  activeInputDeviceUid: string;
  activeInputChannelIndex: number;
  softwareMonitorEnabled: boolean;
}

export interface KaraokeSnapshot {
  runtime: KaraokeRuntimeStatus;
  devices: KaraokeAudioDeviceInfo[];
  activeJob: KaraokeSeparationJob | null;
  recentJobs: KaraokeSeparationJob[];
  stems: KaraokeStemRecord[];
  takes: KaraokeTakeRecord[];
  renders: KaraokeRenderRecord[];
  telemetry: KaraokeSessionTelemetry;
}

export interface KaraokeSetDeviceConfigRequest {
  outputDeviceUid?: string;
  inputDeviceUid?: string;
  inputChannelIndex?: number;
  softwareMonitorEnabled?: boolean;
}

export interface KaraokeStartSeparationRequest {
  sourceTrackId: string;
  mode?: KaraokeSeparationMode;
  title?: string;
  artist?: string;
  album?: string;
  forceReextract?: boolean;
}

export interface KaraokeLoadStemRequest {
  stemId: string;
  pitchSemitones?: number;
}

export interface KaraokeTransportPlayRequest {
  startPositionMs?: number;
  auditionTakeId?: string | null;
}

export interface KaraokeSetGainsRequest {
  backingGain?: number;
  guideGain?: number;
  vocalGain?: number;
  softwareMonitorEnabled?: boolean;
  softwareMonitorGain?: number;
}

export interface KaraokeSetPitchRequest {
  stemId: string;
  semitones: number;
}

export interface KaraokeStartRecordRequest {
  startPositionMs?: number;
  countInBeats?: number;
  bpm?: number;
}

export interface KaraokeStopRecordRequest {
  label?: string;
}

export interface KaraokeUpdateTakeMixRequest {
  takeId: string;
  mixParams: Partial<KaraokeVocalMixParams>;
  renderAudition?: boolean;
}

export interface KaraokeExportMixRequest {
  takeId: string;
  format?: KaraokeExportFormat;
  includeStemsFolder?: boolean;
  customTitle?: string;
}

export interface KaraokeCommandPayloads {
  'karaoke.getSnapshot': Record<string, never>;
  'karaoke.refreshDevices': Record<string, never>;
  'karaoke.setDeviceConfig': KaraokeSetDeviceConfigRequest;
  'karaoke.startSeparation': KaraokeStartSeparationRequest;
  'karaoke.cancelSeparation': { jobId?: string };
  'karaoke.loadStem': KaraokeLoadStemRequest;
  'karaoke.deleteStem': { stemId: string };
  'karaoke.clearUnlockedCache': Record<string, never>;
  'karaoke.transportPlay': KaraokeTransportPlayRequest;
  'karaoke.transportPause': Record<string, never>;
  'karaoke.transportResume': Record<string, never>;
  'karaoke.transportSeek': { positionMs: number };
  'karaoke.transportStop': Record<string, never>;
  'karaoke.setGains': KaraokeSetGainsRequest;
  'karaoke.setPitch': KaraokeSetPitchRequest;
  'karaoke.startRecord': KaraokeStartRecordRequest;
  'karaoke.stopRecord': KaraokeStopRecordRequest;
  'karaoke.updateTakeMix': KaraokeUpdateTakeMixRequest;
  'karaoke.deleteTake': { takeId: string };
  'karaoke.exportMix': KaraokeExportMixRequest;
  'karaoke.deleteRender': { renderId: string };
  'karaoke.fetchLyrics': { stemId: string };
}

export interface KaraokeCommandResults {
  'karaoke.getSnapshot': KaraokeSnapshot;
  'karaoke.refreshDevices': KaraokeSnapshot;
  'karaoke.setDeviceConfig': KaraokeSnapshot;
  'karaoke.startSeparation': { job: KaraokeSeparationJob; cachedStem: KaraokeStemRecord | null; snapshot: KaraokeSnapshot };
  'karaoke.cancelSeparation': KaraokeSnapshot;
  'karaoke.loadStem': KaraokeSnapshot;
  'karaoke.deleteStem': KaraokeSnapshot;
  'karaoke.clearUnlockedCache': { freedBytes: number; deletedStems: number; snapshot: KaraokeSnapshot };
  'karaoke.transportPlay': KaraokeSnapshot;
  'karaoke.transportPause': KaraokeSnapshot;
  'karaoke.transportResume': KaraokeSnapshot;
  'karaoke.transportSeek': KaraokeSnapshot;
  'karaoke.transportStop': KaraokeSnapshot;
  'karaoke.setGains': KaraokeSnapshot;
  'karaoke.setPitch': KaraokeSnapshot;
  'karaoke.startRecord': KaraokeSnapshot;
  'karaoke.stopRecord': { take: KaraokeTakeRecord | null; snapshot: KaraokeSnapshot };
  'karaoke.updateTakeMix': { take: KaraokeTakeRecord; snapshot: KaraokeSnapshot };
  'karaoke.deleteTake': KaraokeSnapshot;
  'karaoke.exportMix': { render: KaraokeRenderRecord; snapshot: KaraokeSnapshot };
  'karaoke.deleteRender': KaraokeSnapshot;
  'karaoke.fetchLyrics': KaraokeSnapshot;
}

export type KaraokeCommand = keyof KaraokeCommandPayloads;

export interface KaraokePublicApi {
  getSnapshot(): Promise<KaraokeSnapshot>;
  refreshDevices(): Promise<KaraokeSnapshot>;
  setDeviceConfig(request: KaraokeSetDeviceConfigRequest): Promise<KaraokeSnapshot>;
  startSeparation(request: KaraokeStartSeparationRequest): Promise<KaraokeCommandResults['karaoke.startSeparation']>;
  cancelSeparation(jobId?: string): Promise<KaraokeSnapshot>;
  loadStem(request: KaraokeLoadStemRequest): Promise<KaraokeSnapshot>;
  deleteStem(stemId: string): Promise<KaraokeSnapshot>;
  clearUnlockedCache(): Promise<KaraokeCommandResults['karaoke.clearUnlockedCache']>;
  transportPlay(request?: KaraokeTransportPlayRequest): Promise<KaraokeSnapshot>;
  transportPause(): Promise<KaraokeSnapshot>;
  transportResume(): Promise<KaraokeSnapshot>;
  transportSeek(positionMs: number): Promise<KaraokeSnapshot>;
  transportStop(): Promise<KaraokeSnapshot>;
  setGains(request: KaraokeSetGainsRequest): Promise<KaraokeSnapshot>;
  setPitch(request: KaraokeSetPitchRequest): Promise<KaraokeSnapshot>;
  startRecord(request?: KaraokeStartRecordRequest): Promise<KaraokeSnapshot>;
  stopRecord(request?: KaraokeStopRecordRequest): Promise<KaraokeCommandResults['karaoke.stopRecord']>;
  updateTakeMix(request: KaraokeUpdateTakeMixRequest): Promise<KaraokeCommandResults['karaoke.updateTakeMix']>;
  deleteTake(takeId: string): Promise<KaraokeSnapshot>;
  exportMix(request: KaraokeExportMixRequest): Promise<KaraokeCommandResults['karaoke.exportMix']>;
  deleteRender(renderId: string): Promise<KaraokeSnapshot>;
  fetchLyrics(stemId: string): Promise<KaraokeSnapshot>;
  revealInFinder(targetPath: string): Promise<{ ok: boolean }>;
  onChanged(listener: (snapshot: KaraokeSnapshot) => void): () => void;
}

export const KARAOKE_IPC_COMMANDS = [
  'karaoke.getSnapshot',
  'karaoke.refreshDevices',
  'karaoke.setDeviceConfig',
  'karaoke.startSeparation',
  'karaoke.cancelSeparation',
  'karaoke.loadStem',
  'karaoke.deleteStem',
  'karaoke.clearUnlockedCache',
  'karaoke.transportPlay',
  'karaoke.transportPause',
  'karaoke.transportResume',
  'karaoke.transportSeek',
  'karaoke.transportStop',
  'karaoke.setGains',
  'karaoke.setPitch',
  'karaoke.startRecord',
  'karaoke.stopRecord',
  'karaoke.updateTakeMix',
  'karaoke.deleteTake',
  'karaoke.exportMix',
  'karaoke.deleteRender',
  'karaoke.fetchLyrics',
] as const;

export function isKaraokeCommand(command: string): command is KaraokeCommand {
  return (KARAOKE_IPC_COMMANDS as readonly string[]).includes(command);
}

export function isKaraokeSnapshot(value: unknown): value is KaraokeSnapshot {
  return (
    isPlainObject(value) &&
    isPlainObject(value.runtime) &&
    Array.isArray(value.devices) &&
    Array.isArray(value.stems) &&
    Array.isArray(value.takes) &&
    Array.isArray(value.renders) &&
    isPlainObject(value.telemetry)
  );
}

export function isKaraokeCommandResult(command: KaraokeCommand, value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  switch (command) {
    case 'karaoke.startSeparation':
      return isPlainObject(value.job) && isKaraokeSnapshot(value.snapshot);
    case 'karaoke.clearUnlockedCache':
      return typeof value.freedBytes === 'number' && typeof value.deletedStems === 'number' && isKaraokeSnapshot(value.snapshot);
    case 'karaoke.stopRecord':
      return (value.take === null || isPlainObject(value.take)) && isKaraokeSnapshot(value.snapshot);
    case 'karaoke.updateTakeMix':
      return isPlainObject(value.take) && isKaraokeSnapshot(value.snapshot);
    case 'karaoke.exportMix':
      return isPlainObject(value.render) && isKaraokeSnapshot(value.snapshot);
    default:
      return isKaraokeSnapshot(value);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isKaraokeCommandPayload(command: KaraokeCommand, payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  switch (command) {
    case 'karaoke.getSnapshot':
    case 'karaoke.refreshDevices':
    case 'karaoke.clearUnlockedCache':
    case 'karaoke.transportPause':
    case 'karaoke.transportResume':
    case 'karaoke.transportStop':
      return true;
    case 'karaoke.setDeviceConfig':
      return (
        (payload.outputDeviceUid === undefined || typeof payload.outputDeviceUid === 'string') &&
        (payload.inputDeviceUid === undefined || typeof payload.inputDeviceUid === 'string') &&
        (payload.inputChannelIndex === undefined || (typeof payload.inputChannelIndex === 'number' && Number.isInteger(payload.inputChannelIndex) && payload.inputChannelIndex >= 0 && payload.inputChannelIndex <= 64)) &&
        (payload.softwareMonitorEnabled === undefined || typeof payload.softwareMonitorEnabled === 'boolean')
      );
    case 'karaoke.startSeparation':
      return (
        typeof payload.sourceTrackId === 'string' &&
        payload.sourceTrackId.length > 0 &&
        payload.sourceTrackId.length <= 512 &&
        (payload.mode === undefined || payload.mode === 'standard' || payload.mode === 'karaoke') &&
        (payload.forceReextract === undefined || typeof payload.forceReextract === 'boolean')
      );
    case 'karaoke.cancelSeparation':
      return payload.jobId === undefined || typeof payload.jobId === 'string';
    case 'karaoke.loadStem':
      return typeof payload.stemId === 'string' && payload.stemId.length > 0;
    case 'karaoke.deleteStem':
    case 'karaoke.fetchLyrics':
      return typeof payload.stemId === 'string' && payload.stemId.length > 0;
    case 'karaoke.transportPlay':
      return (
        (payload.startPositionMs === undefined || (typeof payload.startPositionMs === 'number' && Number.isFinite(payload.startPositionMs) && payload.startPositionMs >= 0)) &&
        (payload.auditionTakeId === undefined || payload.auditionTakeId === null || typeof payload.auditionTakeId === 'string')
      );
    case 'karaoke.transportSeek':
      return typeof payload.positionMs === 'number' && Number.isFinite(payload.positionMs) && payload.positionMs >= 0;
    case 'karaoke.setGains':
      return true;
    case 'karaoke.setPitch':
      return (
        typeof payload.stemId === 'string' &&
        payload.stemId.length > 0 &&
        typeof payload.semitones === 'number' &&
        Number.isInteger(payload.semitones) &&
        payload.semitones >= -6 &&
        payload.semitones <= 6
      );
    case 'karaoke.startRecord':
      return (
        (payload.startPositionMs === undefined || (typeof payload.startPositionMs === 'number' && payload.startPositionMs >= 0)) &&
        (payload.countInBeats === undefined || (typeof payload.countInBeats === 'number' && payload.countInBeats >= 0 && payload.countInBeats <= 8))
      );
    case 'karaoke.stopRecord':
      return payload.label === undefined || typeof payload.label === 'string';
    case 'karaoke.updateTakeMix':
      return typeof payload.takeId === 'string' && payload.takeId.length > 0 && isPlainObject(payload.mixParams);
    case 'karaoke.deleteTake':
      return typeof payload.takeId === 'string' && payload.takeId.length > 0;
    case 'karaoke.exportMix':
      return (
        typeof payload.takeId === 'string' &&
        payload.takeId.length > 0 &&
        (payload.format === undefined || payload.format === 'flac' || payload.format === 'wav')
      );
    case 'karaoke.deleteRender':
      return typeof payload.renderId === 'string' && payload.renderId.length > 0;
    default:
      return false;
  }
}
