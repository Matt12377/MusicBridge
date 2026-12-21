export const AUDIO_PEQ_FILTER_TYPES = [
  'peaking',
  'low_shelf',
  'high_shelf',
  'low_pass',
  'high_pass',
] as const;

export type AudioPeqFilterType = (typeof AUDIO_PEQ_FILTER_TYPES)[number];

export const AUDIO_PEQ_CHANNELS = ['stereo', 'left', 'right'] as const;
export type AudioPeqChannel = (typeof AUDIO_PEQ_CHANNELS)[number];

export interface AudioPeqBand {
  id: string;
  enabled: boolean;
  type: AudioPeqFilterType;
  frequencyHz: number;
  gainDb: number;
  q: number;
  /** 声道归属；缺省等价于 'stereo'，向后兼容旧版预设。 */
  channel?: AudioPeqChannel;
  /** 房间校正中左右共用保护段的分组标识。 */
  sharedGroupId?: string | null;
}

export interface AudioPeqConfig {
  enabled: boolean;
  bands: readonly AudioPeqBand[];
}

export const AUDIO_ROOM_CORRECTION_MODES = [
  'off',
  'temporary_audition',
  'reverify_measurement',
  'bound_daily',
] as const;
export type AudioRoomCorrectionMode = (typeof AUDIO_ROOM_CORRECTION_MODES)[number];

export const AUDIO_ROOM_CORRECTION_SCOPES = [
  'none',
  'sweet_spot',
  'sweet_spot_plus_holdout',
  'full_5pt',
] as const;
export type AudioRoomCorrectionScope = (typeof AUDIO_ROOM_CORRECTION_SCOPES)[number];

export const AUDIO_ROOM_CORRECTION_TELEMETRY_STATES = [
  'off',
  'saved',
  'bound',
  'loaded',
  'active',
  'bypassed',
] as const;
export type AudioRoomCorrectionTelemetryState =
  (typeof AUDIO_ROOM_CORRECTION_TELEMETRY_STATES)[number];

/** Mousa 7.0 听音室左右独立 64-bit PEQ 运行态配置（与旧音色预设互斥，固定缓冲 0 帧）。 */
export interface AudioRoomCorrectionRuntimeConfig {
  enabled: boolean;
  bypassed: boolean;
  bypassReason: string | null;
  mode: AudioRoomCorrectionMode;
  bindingId: string | null;
  candidateId: string | null;
  designDigest: string | null;
  /** 按采样率（字符串如 "48000"）索引的系数执行摘要。 */
  executionDigestsByRate: Readonly<Record<string, string>>;
  fixedHeadroomDb: number;
  leftBands: readonly AudioPeqBand[];
  rightBands: readonly AudioPeqBand[];
  verificationScope: AudioRoomCorrectionScope;
}

export const AUDIO_LOUDNESS_MODES = ['scene_tier', 'volume_dynamic'] as const;
export type AudioLoudnessMode = (typeof AUDIO_LOUDNESS_MODES)[number];

export const AUDIO_LOUDNESS_TIERS = ['off', 'gentle', 'night'] as const;
export type AudioLoudnessTier = (typeof AUDIO_LOUDNESS_TIERS)[number];

export interface AudioLoudnessCurve {
  bassFreqHz: number;
  bassGainDb: number;
  trebleFreqHz: number;
  trebleGainDb: number;
}

export interface AudioLoudnessConfig {
  enabled: boolean;
  mode: AudioLoudnessMode;
  /** 面向拧前级旋钮（如 ARC LS28）的场景分档模式。 */
  tier: AudioLoudnessTier;
  gentleCurve: AudioLoudnessCurve;
  nightCurve: AudioLoudnessCurve;
  /** 面向软件音量控制时的动态等响度参数。 */
  referenceVolumeDb: number;
  maxAttenuationDb: number;
}

export const AUDIO_HEADROOM_MODES = ['auto', 'manual'] as const;
export type AudioHeadroomMode = (typeof AUDIO_HEADROOM_MODES)[number];

export const AUDIO_DITHER_MODES = ['tpdf', 'rpdf', 'none'] as const;
export type AudioDitherMode = (typeof AUDIO_DITHER_MODES)[number];

export const AUDIO_STUDIO_TONE_LEVEL_MODES = ['smart_limiter', 'manual_linear'] as const;
export type AudioStudioToneLevelMode = (typeof AUDIO_STUDIO_TONE_LEVEL_MODES)[number];

export const AUDIO_STUDIO_TONE_ANALOG_MODES = ['off', 'tube', 'tape', 'vinyl'] as const;
export type AudioStudioToneAnalogMode = (typeof AUDIO_STUDIO_TONE_ANALOG_MODES)[number];

/** 与 iOS 手机端 MBPhoneTone 100% 对齐的 64-bit Pro Studio 调音配置（支持 UPnP / Mac DAC 实时生效）。 */
export interface AudioStudioToneConfig {
  directSource: boolean;
  comparingOriginal?: boolean;
  levelMode: AudioStudioToneLevelMode;
  preampDb: number;
  eqEnabled: boolean;
  eqProportionalQ: boolean;
  bands: readonly AudioPeqBand[];
  clearBass: number;
  tiltDb: number;
  vocalFocus: number;
  spatialStage: number;
  transientPunch: number;
  analogMode: AudioStudioToneAnalogMode;
  analogDepth: number;
  airAmount: number;
}

export interface AudioHeadroomConfig {
  mode: AudioHeadroomMode;
  manualDb: number;
  dither: AudioDitherMode;
}

export const AUDIO_VOLUME_LEVELING_MODES = ['auto', 'album', 'track'] as const;
export type AudioVolumeLevelingMode = (typeof AUDIO_VOLUME_LEVELING_MODES)[number];

export interface AudioVolumeLevelingConfig {
  enabled: boolean;
  mode: AudioVolumeLevelingMode;
  targetLufs: number;
  preventClipping: boolean;
  /** 在线流媒体或尚未完成分析曲目的保守衰减保护，防止突然炸响。 */
  neteaseFallbackGainDb: number;
}

export interface AudioConvolutionConfig {
  enabled: boolean;
  irFileId: string | null;
  irDisplayName: string | null;
  irSampleRateHz: number | null;
  irChannels: number | null;
  irFrames: number | null;
  preGainDb: number;
}

export const AUDIO_UPNP_STREAMING_MODES = ['realtime_tune', 'full_cache'] as const;
export type AudioUpnpStreamingMode = (typeof AUDIO_UPNP_STREAMING_MODES)[number];

export interface AudioOutputConfig {
  /** 开启后 100% 旁路全部 DSP、PEQ、Loudness、卷积与统一响度，原生比特直通。 */
  pureDirect: boolean;
  /** CoreAudio Hog Mode 独占输出。 */
  exclusiveMode: boolean;
  /** CoreAudio Physical Integer Mode 整数直通协商。 */
  integerMode: boolean;
  /** macOS DSD over PCM (DoP) 封装透传。 */
  dopEnabled: boolean;
  /** 切换硬件采样率时的静音保护延迟（ms），防止 DAC 继电器爆音。 */
  resyncDelayMs: number;
  /** 最大输出采样率封顶；0 表示跟随设备原生上限，192000 可兼容 RME 硬件 Loudness。 */
  maxSampleRateHz: 0 | 192000 | 384000 | 768000;
  /** 软件数字音量（dB）；使用 ARC LS28 等硬件前级时默认 0 dB 满幅固定输出。 */
  softwareVolumeDb: number;
  /** UPnP 调音推流模式：realtime_tune（1.0× 实时试调）或 full_cache（整曲全速预缓存，播中网卡静默）。 */
  upnpStreamingMode?: AudioUpnpStreamingMode;
}

export interface AudioDspConfig {
  peq: AudioPeqConfig;
  loudness: AudioLoudnessConfig;
  headroom: AudioHeadroomConfig;
  volumeLeveling: AudioVolumeLevelingConfig;
  convolution: AudioConvolutionConfig;
  output: AudioOutputConfig;
  /** 7.0 听音室左右独立 64-bit 房间校正层（可选，向后兼容 6.x 持久化档案）。 */
  roomCorrection?: AudioRoomCorrectionRuntimeConfig;
  /** 7.8 统一 64-bit Pro Studio 调音层（可选，与 iOS 手机端 100% 同源算法）。 */
  studioTone?: AudioStudioToneConfig;
}

export interface AudioDspPreset {
  id: string;
  name: string;
  description: string;
  builtIn: boolean;
  config: AudioDspConfig;
  updatedAt: string;
}

export interface AudioCoreAudioDevice {
  uid: string;
  zoneId: string;
  name: string;
  manufacturer: string;
  transportType: 'usb' | 'builtin' | 'thunderbolt' | 'hdmi' | 'virtual' | 'bluetooth' | 'other';
  channels: number;
  sampleRates: readonly number[];
  activeSampleRate: number;
  supportsIntegerMode: boolean;
  supportsHogMode: boolean;
  isDefault: boolean;
}

export interface AudioUpnpDevice {
  udn: string;
  zoneId: string;
  friendlyName: string;
  manufacturer: string;
  modelName: string;
  host: string;
  port: number;
  manual: boolean;
  online: boolean;
  supportsGapless: boolean;
  supportsDsd: boolean;
}

export interface AudioSignalPathStage {
  id: string;
  label: string;
  detail: string;
  kind: 'source' | 'decode' | 'dsp' | 'transport' | 'output';
  quality: 'lossless' | 'enhanced' | 'warning';
}

export type AudioUpnpPositionSource = 'upnp_get_position_info' | 'estimated' | 'stale' | 'unknown';

export interface AudioEngineTelemetry {
  backend: 'idle' | 'roon' | 'coreaudio' | 'upnp';
  zoneId: string | null;
  deviceName: string | null;
  state: 'idle' | 'preparing' | 'playing' | 'paused' | 'error';
  inputFormat: string | null;
  outputFormat: string | null;
  inputSampleRateHz: number | null;
  outputSampleRateHz: number | null;
  bitPerfect: boolean;
  exclusiveActive: boolean;
  integerModeActive: boolean;
  dopActive: boolean;
  appliedLevelingDb: number;
  appliedHeadroomDb: number;
  limiterReductionDb?: number;
  studioToneActive?: boolean;
  peakDbLeft: number;
  peakDbRight: number;
  clippedSamples: number;
  stages: readonly AudioSignalPathStage[];
  roomCorrectionState?: AudioRoomCorrectionTelemetryState;
  roomCorrectionDesignDigest?: string | null;
  roomCorrectionExecutionDigest?: string | null;
  roomCorrectionBypassReason?: string | null;
  roomCorrectionFixedLatencyFrames?: number;
  /** C16 Honest UPnP position provenance: whether positionMs was directly confirmed by receiver GetPositionInfo(), estimated locally, or stale. */
  upnpPositionSource?: AudioUpnpPositionSource;
  upnpPositionObservedAtMs?: number | null;
}

export interface AudioLoudnessStatus {
  totalTracks: number;
  analyzedTracks: number;
  pendingTracks: number;
  albumCount: number;
  scanning: boolean;
  currentTrackTitle: string | null;
}

export interface AudioEngineSnapshot {
  engineAvailable: boolean;
  engineVersion: string | null;
  activePresetId: string | null;
  recordingPureDirectLocked?: boolean;
  config: AudioDspConfig;
  presets: readonly AudioDspPreset[];
  devicePresetBindings: Readonly<Record<string, string>>;
  coreAudioDevices: readonly AudioCoreAudioDevice[];
  upnpDevices: readonly AudioUpnpDevice[];
  telemetry: AudioEngineTelemetry;
  loudnessStatus: AudioLoudnessStatus;
}

export interface AudioUpnpAddManualRequest {
  host: string;
  port?: number;
  descriptionPath?: string;
  displayName?: string;
}

export interface AudioSavePresetRequest {
  id?: string;
  name: string;
  description?: string;
  config: AudioDspConfig;
}

export interface AudioBindDevicePresetRequest {
  zoneId: string;
  presetId: string | null;
}

export interface AudioConvolutionImportResult {
  imported: boolean;
  cancelled?: boolean;
  config?: AudioConvolutionConfig;
  error?: string;
}

export interface AudioTrackLoudnessRequest {
  trackId: string;
  relativePath?: string;
}

export interface AudioTrackLoudnessResult {
  found: boolean;
  integratedLufs?: number;
  truePeakDbtp?: number;
  albumIntegratedLufs?: number;
  albumTruePeakDbtp?: number;
}

export const AUDIO_ENGINE_INTERNAL_COMMANDS = [
  'audioEngine.setConvolutionIr',
] as const;

export type AudioEngineInternalCommand = (typeof AUDIO_ENGINE_INTERNAL_COMMANDS)[number];

export const AUDIO_ENGINE_COMMANDS = [
  'audioEngine.getSnapshot',
  'audioEngine.updateConfig',
  'audioEngine.savePreset',
  'audioEngine.deletePreset',
  'audioEngine.applyPreset',
  'audioEngine.bindDevicePreset',
  'audioEngine.refreshDevices',
  'audioEngine.discoverUpnp',
  'audioEngine.addManualUpnp',
  'audioEngine.removeManualUpnp',
  'audioEngine.startLoudnessScan',
  'audioEngine.stopLoudnessScan',
  'audioEngine.resetClipCounter',
  'audioEngine.clearConvolutionIr',
  'audioEngine.getTrackLoudness',
  ...AUDIO_ENGINE_INTERNAL_COMMANDS,
] as const;

export type AudioEngineCommand = (typeof AUDIO_ENGINE_COMMANDS)[number];

export interface AudioEngineCommandPayloads {
  'audioEngine.getSnapshot': Record<string, never>;
  'audioEngine.updateConfig': { config: AudioDspConfig };
  'audioEngine.savePreset': AudioSavePresetRequest;
  'audioEngine.deletePreset': { presetId: string };
  'audioEngine.applyPreset': { presetId: string };
  'audioEngine.bindDevicePreset': AudioBindDevicePresetRequest;
  'audioEngine.refreshDevices': Record<string, never>;
  'audioEngine.discoverUpnp': Record<string, never>;
  'audioEngine.addManualUpnp': AudioUpnpAddManualRequest;
  'audioEngine.removeManualUpnp': { udn: string };
  'audioEngine.startLoudnessScan': Record<string, never>;
  'audioEngine.stopLoudnessScan': Record<string, never>;
  'audioEngine.resetClipCounter': Record<string, never>;
  'audioEngine.clearConvolutionIr': Record<string, never>;
  'audioEngine.getTrackLoudness': AudioTrackLoudnessRequest;
  'audioEngine.setConvolutionIr': {
    irFileId: string;
    irDisplayName: string;
    irSampleRateHz: number;
    irChannels: number;
    irFrames: number;
  };
}

export interface AudioEngineCommandResults {
  'audioEngine.getSnapshot': AudioEngineSnapshot;
  'audioEngine.updateConfig': AudioEngineSnapshot;
  'audioEngine.savePreset': AudioEngineSnapshot;
  'audioEngine.deletePreset': AudioEngineSnapshot;
  'audioEngine.applyPreset': AudioEngineSnapshot;
  'audioEngine.bindDevicePreset': AudioEngineSnapshot;
  'audioEngine.refreshDevices': AudioEngineSnapshot;
  'audioEngine.discoverUpnp': AudioEngineSnapshot;
  'audioEngine.addManualUpnp': AudioEngineSnapshot;
  'audioEngine.removeManualUpnp': AudioEngineSnapshot;
  'audioEngine.startLoudnessScan': AudioLoudnessStatus;
  'audioEngine.stopLoudnessScan': AudioLoudnessStatus;
  'audioEngine.resetClipCounter': AudioEngineTelemetry;
  'audioEngine.clearConvolutionIr': AudioEngineSnapshot;
  'audioEngine.getTrackLoudness': AudioTrackLoudnessResult;
  'audioEngine.setConvolutionIr': AudioEngineSnapshot;
}

export interface AudioEnginePublicApi {
  getAudioEngineSnapshot: () => Promise<AudioEngineSnapshot>;
  updateAudioDspConfig: (config: AudioDspConfig) => Promise<AudioEngineSnapshot>;
  saveAudioDspPreset: (request: AudioSavePresetRequest) => Promise<AudioEngineSnapshot>;
  deleteAudioDspPreset: (presetId: string) => Promise<AudioEngineSnapshot>;
  applyAudioDspPreset: (presetId: string) => Promise<AudioEngineSnapshot>;
  bindAudioDevicePreset: (request: AudioBindDevicePresetRequest) => Promise<AudioEngineSnapshot>;
  refreshAudioDevices: () => Promise<AudioEngineSnapshot>;
  discoverUpnpRenderers: () => Promise<AudioEngineSnapshot>;
  addManualUpnpRenderer: (request: AudioUpnpAddManualRequest) => Promise<AudioEngineSnapshot>;
  removeManualUpnpRenderer: (udn: string) => Promise<AudioEngineSnapshot>;
  startLoudnessScan: () => Promise<AudioLoudnessStatus>;
  stopLoudnessScan: () => Promise<AudioLoudnessStatus>;
  resetAudioClipCounter: () => Promise<AudioEngineTelemetry>;
  pickConvolutionIrFile: () => Promise<AudioConvolutionImportResult>;
  clearConvolutionIrFile: () => Promise<AudioEngineSnapshot>;
}

export const DEFAULT_PEQ_FREQUENCIES = [
  32, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000,
] as const;

export function createDefaultPeqBands(): AudioPeqBand[] {
  return DEFAULT_PEQ_FREQUENCIES.map((freq, index) => ({
    id: `band-${index + 1}`,
    enabled: true,
    type: index === 0 ? 'low_shelf' : index === DEFAULT_PEQ_FREQUENCIES.length - 1 ? 'high_shelf' : 'peaking',
    frequencyHz: freq,
    gainDb: 0,
    q: index === 0 || index === DEFAULT_PEQ_FREQUENCIES.length - 1 ? 0.71 : 1.0,
  }));
}

export function createDefaultAudioDspConfig(): AudioDspConfig {
  return {
    peq: {
      enabled: false,
      bands: createDefaultPeqBands(),
    },
    loudness: {
      enabled: false,
      mode: 'scene_tier',
      tier: 'off',
      gentleCurve: {
        bassFreqHz: 85,
        bassGainDb: 3.0,
        trebleFreqHz: 9500,
        trebleGainDb: 1.5,
      },
      nightCurve: {
        bassFreqHz: 95,
        bassGainDb: 6.0,
        trebleFreqHz: 9000,
        trebleGainDb: 3.0,
      },
      referenceVolumeDb: 0,
      maxAttenuationDb: -40,
    },
    headroom: {
      mode: 'auto',
      manualDb: -3.0,
      dither: 'tpdf',
    },
    volumeLeveling: {
      enabled: false,
      mode: 'auto',
      targetLufs: -18,
      preventClipping: true,
      neteaseFallbackGainDb: -6,
    },
    convolution: {
      enabled: false,
      irFileId: null,
      irDisplayName: null,
      irSampleRateHz: null,
      irChannels: null,
      irFrames: null,
      preGainDb: 0,
    },
    output: {
      pureDirect: false,
      exclusiveMode: true,
      integerMode: true,
      dopEnabled: true,
      resyncDelayMs: 150,
      maxSampleRateHz: 0,
      softwareVolumeDb: 0,
    },
  };
}

export function createBuiltInAudioPresets(): AudioDspPreset[] {
  const now = '2026-12-12T00:00:00.000Z';
  const pureDirect = createDefaultAudioDspConfig();
  pureDirect.output.pureDirect = true;

  // 音色只改变目标频段。避免把低频均衡、深夜补偿和逐曲响度归一叠在一起。
  const warmBass = createDefaultAudioDspConfig();
  warmBass.peq.enabled = true;
  warmBass.peq.bands = createDefaultPeqBands().map((band) => {
    if (band.frequencyHz === 63) return { ...band, frequencyHz: 85, gainDb: 1.6, q: 0.78 };
    if (band.frequencyHz === 16000) return { ...band, frequencyHz: 11000, gainDb: 0.4, q: 0.71 };
    return band;
  });

  const lateNight = createDefaultAudioDspConfig();
  lateNight.loudness.enabled = true;
  lateNight.loudness.mode = 'scene_tier';
  lateNight.loudness.tier = 'gentle';

  const vocalAir = createDefaultAudioDspConfig();
  vocalAir.peq.enabled = true;
  vocalAir.peq.bands = createDefaultPeqBands().map((band) => {
    if (band.frequencyHz === 2000) return { ...band, frequencyHz: 2400, gainDb: 1.1, q: 0.90 };
    if (band.frequencyHz === 16000) return { ...band, frequencyHz: 12000, gainDb: 0.8, q: 0.71 };
    return band;
  });

  return [
    {
      id: 'builtin-pure-direct',
      name: '原声直通',
      description: '绕过调音和响度处理，输出规格由播放设备决定',
      builtIn: true,
      config: pureDirect,
      updatedAt: now,
    },
    {
      id: 'builtin-livingroom-warm',
      name: '温润',
      description: '轻提 85 Hz 低频，不叠加等响度补偿',
      builtIn: true,
      config: warmBass,
      updatedAt: now,
    },
    {
      id: 'builtin-late-night',
      name: '轻听',
      description: '小音量时轻补低音和高音，只用轻柔档等响度',
      builtIn: true,
      config: lateNight,
      updatedAt: now,
    },
    {
      id: 'builtin-vocal-air',
      name: '人声',
      description: '轻提 2.4 kHz 与 12 kHz，保持低频原貌',
      builtIn: true,
      config: vocalAir,
      updatedAt: now,
    },
  ];
}

export function createEmptyAudioEngineTelemetry(): AudioEngineTelemetry {
  return {
    backend: 'idle',
    zoneId: null,
    deviceName: null,
    state: 'idle',
    inputFormat: null,
    outputFormat: null,
    inputSampleRateHz: null,
    outputSampleRateHz: null,
    bitPerfect: false,
    exclusiveActive: false,
    integerModeActive: false,
    dopActive: false,
    appliedLevelingDb: 0,
    appliedHeadroomDb: 0,
    peakDbLeft: -120,
    peakDbRight: -120,
    clippedSamples: 0,
    stages: [],
  };
}

export function createEmptyLoudnessStatus(): AudioLoudnessStatus {
  return {
    totalTracks: 0,
    analyzedTracks: 0,
    pendingTracks: 0,
    albumCount: 0,
    scanning: false,
    currentTrackTitle: null,
  };
}

// --- Runtime validators ---

function rec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function intIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function strIn(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
}

function nullableStr(value: unknown, max: number): value is string | null {
  return value === null || strIn(value, 1, max);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

/** 严格仅放行 RFC1918 私有局域网 IPv4（禁止回环 127.0.0.0/8 与链路本地 169.254.0.0/16）。 */
export function isStrictPrivateLanIpv4(host: string): boolean {
  const trimmed = host.trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(trimmed);
  if (!match) return false;
  const parts = match.slice(1).map((v) => Number(v));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const a = parts[0]!;
  const b = parts[1]!;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isAudioSignalPathStage(value: unknown): value is AudioSignalPathStage {
  return (
    rec(value) &&
    hasOnlyKeys(value, ['id', 'label', 'detail', 'kind', 'quality']) &&
    strIn(value.id, 1, 64) &&
    strIn(value.label, 1, 128) &&
    strIn(value.detail, 0, 256) &&
    ['source', 'decode', 'dsp', 'transport', 'output'].includes(value.kind as string) &&
    ['lossless', 'enhanced', 'warning'].includes(value.quality as string)
  );
}

function isAudioDspPreset(value: unknown): value is AudioDspPreset {
  return (
    rec(value) &&
    hasOnlyKeys(value, ['id', 'name', 'description', 'builtIn', 'config', 'updatedAt']) &&
    strIn(value.id, 1, 128) &&
    strIn(value.name, 1, 80) &&
    typeof value.description === 'string' &&
    value.description.length <= 240 &&
    !/[\u0000-\u001f\u007f]/u.test(value.description) &&
    typeof value.builtIn === 'boolean' &&
    isAudioDspConfig(value.config) &&
    strIn(value.updatedAt, 1, 64)
  );
}

function isAudioCoreAudioDevice(value: unknown): value is AudioCoreAudioDevice {
  return (
    rec(value) &&
    hasOnlyKeys(value, ['uid', 'zoneId', 'name', 'manufacturer', 'transportType', 'channels', 'sampleRates', 'activeSampleRate', 'supportsIntegerMode', 'supportsHogMode', 'isDefault']) &&
    strIn(value.uid, 1, 256) &&
    strIn(value.zoneId, 1, 256) &&
    strIn(value.name, 1, 256) &&
    typeof value.manufacturer === 'string' &&
    value.manufacturer.length <= 256 &&
    ['usb', 'builtin', 'thunderbolt', 'hdmi', 'virtual', 'bluetooth', 'other'].includes(value.transportType as string) &&
    intIn(value.channels, 1, 128) &&
    Array.isArray(value.sampleRates) &&
    value.sampleRates.length <= 64 &&
    value.sampleRates.every((r) => intIn(r, 8000, 1_536_000)) &&
    intIn(value.activeSampleRate, 0, 1_536_000) &&
    typeof value.supportsIntegerMode === 'boolean' &&
    typeof value.supportsHogMode === 'boolean' &&
    typeof value.isDefault === 'boolean'
  );
}

function isAudioUpnpDevice(value: unknown): value is AudioUpnpDevice {
  return (
    rec(value) &&
    hasOnlyKeys(value, ['udn', 'zoneId', 'friendlyName', 'manufacturer', 'modelName', 'host', 'port', 'manual', 'online', 'supportsGapless', 'supportsDsd']) &&
    strIn(value.udn, 1, 256) &&
    strIn(value.zoneId, 1, 256) &&
    strIn(value.friendlyName, 1, 256) &&
    typeof value.manufacturer === 'string' &&
    value.manufacturer.length <= 256 &&
    typeof value.modelName === 'string' &&
    value.modelName.length <= 256 &&
    strIn(value.host, 1, 128) &&
    intIn(value.port, 1, 65535) &&
    typeof value.manual === 'boolean' &&
    typeof value.online === 'boolean' &&
    typeof value.supportsGapless === 'boolean' &&
    typeof value.supportsDsd === 'boolean'
  );
}

function isDevicePresetBindings(value: unknown): value is Record<string, string> {
  if (!rec(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 128) return false;
  return entries.every(([k, v]) => strIn(k, 1, 256) && strIn(v, 1, 128));
}

export function isAudioPeqBand(value: unknown): value is AudioPeqBand {
  return (
    rec(value) &&
    hasOnlyKeys(value, ['id', 'enabled', 'type', 'frequencyHz', 'gainDb', 'q', 'channel', 'sharedGroupId']) &&
    strIn(value.id, 1, 64) &&
    typeof value.enabled === 'boolean' &&
    (AUDIO_PEQ_FILTER_TYPES as readonly unknown[]).includes(value.type) &&
    finiteIn(value.frequencyHz, 10, 24000) &&
    finiteIn(value.gainDb, -18, 18) &&
    finiteIn(value.q, 0.1, 20) &&
    (value.channel === undefined || (AUDIO_PEQ_CHANNELS as readonly unknown[]).includes(value.channel)) &&
    (value.sharedGroupId === undefined || nullableStr(value.sharedGroupId, 64))
  );
}

export function isAudioRoomCorrectionRuntimeConfig(value: unknown): value is AudioRoomCorrectionRuntimeConfig {
  if (!rec(value)) return false;
  if (
    !hasOnlyKeys(value, [
      'enabled',
      'bypassed',
      'bypassReason',
      'mode',
      'bindingId',
      'candidateId',
      'designDigest',
      'executionDigestsByRate',
      'fixedHeadroomDb',
      'leftBands',
      'rightBands',
      'verificationScope',
    ])
  ) {
    return false;
  }
  if (
    typeof value.enabled !== 'boolean' ||
    typeof value.bypassed !== 'boolean' ||
    !nullableStr(value.bypassReason, 256) ||
    !(AUDIO_ROOM_CORRECTION_MODES as readonly unknown[]).includes(value.mode) ||
    !nullableStr(value.bindingId, 128) ||
    !nullableStr(value.candidateId, 128) ||
    !nullableStr(value.designDigest, 128) ||
    !finiteIn(value.fixedHeadroomDb, -24, 0) ||
    !Array.isArray(value.leftBands) ||
    value.leftBands.length > 16 ||
    !value.leftBands.every(isAudioPeqBand) ||
    !Array.isArray(value.rightBands) ||
    value.rightBands.length > 16 ||
    !value.rightBands.every(isAudioPeqBand) ||
    !(AUDIO_ROOM_CORRECTION_SCOPES as readonly unknown[]).includes(value.verificationScope)
  ) {
    return false;
  }
  if (!rec(value.executionDigestsByRate)) return false;
  const entries = Object.entries(value.executionDigestsByRate);
  if (entries.length > 16) return false;
  return entries.every(([rate, digest]) => /^\d{4,7}$/u.test(rate) && strIn(digest, 8, 128));
}

export function isAudioLoudnessCurve(value: unknown): value is AudioLoudnessCurve {
  return (
    rec(value) &&
    finiteIn(value.bassFreqHz, 30, 300) &&
    finiteIn(value.bassGainDb, 0, 12) &&
    finiteIn(value.trebleFreqHz, 2000, 18000) &&
    finiteIn(value.trebleGainDb, 0, 10)
  );
}

export const DEFAULT_STUDIO_TONE_FREQUENCIES = [
  31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000,
] as const;

export function createDefaultStudioToneBands(): AudioPeqBand[] {
  return DEFAULT_STUDIO_TONE_FREQUENCIES.map((freq, index) => ({
    id: `band-${index + 1}`,
    enabled: true,
    type: index === 0 ? 'low_shelf' : index === DEFAULT_STUDIO_TONE_FREQUENCIES.length - 1 ? 'high_shelf' : 'peaking',
    frequencyHz: freq,
    gainDb: 0,
    q: index === 0 || index === DEFAULT_STUDIO_TONE_FREQUENCIES.length - 1 ? 0.71 : 1.414,
  }));
}

export function createDefaultAudioStudioToneConfig(directSource = true): AudioStudioToneConfig {
  return {
    directSource,
    comparingOriginal: false,
    levelMode: 'smart_limiter',
    preampDb: 0,
    eqEnabled: true,
    eqProportionalQ: true,
    bands: createDefaultStudioToneBands(),
    clearBass: 0,
    tiltDb: 0,
    vocalFocus: 0,
    spatialStage: 0,
    transientPunch: 0,
    analogMode: 'off',
    analogDepth: 0.5,
    airAmount: 0,
  };
}

export function isAudioStudioToneConfig(value: unknown): value is AudioStudioToneConfig {
  if (!rec(value)) return false;
  if (
    !hasOnlyKeys(value, [
      'directSource',
      'comparingOriginal',
      'levelMode',
      'preampDb',
      'eqEnabled',
      'eqProportionalQ',
      'bands',
      'clearBass',
      'tiltDb',
      'vocalFocus',
      'spatialStage',
      'transientPunch',
      'analogMode',
      'analogDepth',
      'airAmount',
    ])
  ) {
    return false;
  }
  return (
    typeof value.directSource === 'boolean' &&
    (value.comparingOriginal === undefined || typeof value.comparingOriginal === 'boolean') &&
    (AUDIO_STUDIO_TONE_LEVEL_MODES as readonly unknown[]).includes(value.levelMode) &&
    finiteIn(value.preampDb, -12, 6) &&
    typeof value.eqEnabled === 'boolean' &&
    typeof value.eqProportionalQ === 'boolean' &&
    Array.isArray(value.bands) &&
    value.bands.length === 10 &&
    value.bands.every(isAudioPeqBand) &&
    finiteIn(value.clearBass, 0, 10) &&
    finiteIn(value.tiltDb, -6, 6) &&
    finiteIn(value.vocalFocus, -6, 6) &&
    finiteIn(value.spatialStage, -1, 1) &&
    finiteIn(value.transientPunch, -1, 1) &&
    (AUDIO_STUDIO_TONE_ANALOG_MODES as readonly unknown[]).includes(value.analogMode) &&
    finiteIn(value.analogDepth, 0, 1) &&
    finiteIn(value.airAmount, 0, 1)
  );
}

export function hasActiveAudioStudioToneEffects(tone: AudioStudioToneConfig | undefined): boolean {
  if (!tone) return false;
  if (Math.abs(tone.preampDb) >= 0.05) return true;
  if (tone.eqEnabled) {
    for (const b of tone.bands) {
      if (!b.enabled) continue;
      if (b.type === 'low_pass' || b.type === 'high_pass' || Math.abs(b.gainDb) >= 0.05) return true;
    }
  }
  if (tone.clearBass >= 0.05) return true;
  if (Math.abs(tone.tiltDb) >= 0.05) return true;
  if (Math.abs(tone.vocalFocus) >= 0.05) return true;
  if (Math.abs(tone.spatialStage) >= 0.01) return true;
  if (Math.abs(tone.transientPunch) >= 0.01) return true;
  if (tone.analogMode !== 'off' && tone.analogDepth >= 0.01) return true;
  if (tone.airAmount >= 0.01) return true;
  return false;
}

export function isAudioDspConfig(value: unknown): value is AudioDspConfig {
  if (!rec(value)) return false;
  const { peq, loudness, headroom, volumeLeveling, convolution, output } = value;
  if (
    !rec(peq) ||
    typeof peq.enabled !== 'boolean' ||
    !Array.isArray(peq.bands) ||
    peq.bands.length > 16 ||
    !peq.bands.every(isAudioPeqBand)
  ) {
    return false;
  }
  if (
    !rec(loudness) ||
    typeof loudness.enabled !== 'boolean' ||
    !(AUDIO_LOUDNESS_MODES as readonly unknown[]).includes(loudness.mode) ||
    !(AUDIO_LOUDNESS_TIERS as readonly unknown[]).includes(loudness.tier) ||
    !isAudioLoudnessCurve(loudness.gentleCurve) ||
    !isAudioLoudnessCurve(loudness.nightCurve) ||
    !finiteIn(loudness.referenceVolumeDb, -30, 0) ||
    !finiteIn(loudness.maxAttenuationDb, -80, -6)
  ) {
    return false;
  }
  if (
    !rec(headroom) ||
    !(AUDIO_HEADROOM_MODES as readonly unknown[]).includes(headroom.mode) ||
    !finiteIn(headroom.manualDb, -24, 0) ||
    !(AUDIO_DITHER_MODES as readonly unknown[]).includes(headroom.dither)
  ) {
    return false;
  }
  if (
    !rec(volumeLeveling) ||
    typeof volumeLeveling.enabled !== 'boolean' ||
    !(AUDIO_VOLUME_LEVELING_MODES as readonly unknown[]).includes(volumeLeveling.mode) ||
    !finiteIn(volumeLeveling.targetLufs, -26, -10) ||
    typeof volumeLeveling.preventClipping !== 'boolean' ||
    !finiteIn(volumeLeveling.neteaseFallbackGainDb, -18, 0)
  ) {
    return false;
  }
  if (
    !rec(convolution) ||
    typeof convolution.enabled !== 'boolean' ||
    !nullableStr(convolution.irFileId, 128) ||
    !nullableStr(convolution.irDisplayName, 256) ||
    !(convolution.irSampleRateHz === null || intIn(convolution.irSampleRateHz, 8000, 768000)) ||
    !(convolution.irChannels === null || (intIn(convolution.irChannels, 1, 4) && convolution.irChannels !== 3)) ||
    !(convolution.irFrames === null || intIn(convolution.irFrames, 1, 4_000_000)) ||
    !finiteIn(convolution.preGainDb, -24, 6)
  ) {
    return false;
  }
  if (
    !rec(output) ||
    typeof output.pureDirect !== 'boolean' ||
    typeof output.exclusiveMode !== 'boolean' ||
    typeof output.integerMode !== 'boolean' ||
    typeof output.dopEnabled !== 'boolean' ||
    !intIn(output.resyncDelayMs, 0, 1000) ||
    ![0, 192000, 384000, 768000].includes(output.maxSampleRateHz as number) ||
    !finiteIn(output.softwareVolumeDb, -80, 0) ||
    (output.upnpStreamingMode !== undefined &&
      !(AUDIO_UPNP_STREAMING_MODES as readonly unknown[]).includes(output.upnpStreamingMode))
  ) {
    return false;
  }
  if (value.roomCorrection !== undefined && !isAudioRoomCorrectionRuntimeConfig(value.roomCorrection)) {
    return false;
  }
  if (value.studioTone !== undefined && !isAudioStudioToneConfig(value.studioTone)) {
    return false;
  }
  return true;
}

export function isAudioEngineCommand(command: unknown): command is AudioEngineCommand {
  return typeof command === 'string' && (AUDIO_ENGINE_COMMANDS as readonly string[]).includes(command);
}

export function isAudioEngineInternalCommand(command: unknown): command is AudioEngineInternalCommand {
  return typeof command === 'string' && (AUDIO_ENGINE_INTERNAL_COMMANDS as readonly string[]).includes(command);
}

export function isAudioEngineCommandPayload(command: AudioEngineCommand, payload: unknown): boolean {
  if (!rec(payload)) return false;
  switch (command) {
    case 'audioEngine.getSnapshot':
    case 'audioEngine.refreshDevices':
    case 'audioEngine.discoverUpnp':
    case 'audioEngine.startLoudnessScan':
    case 'audioEngine.stopLoudnessScan':
    case 'audioEngine.resetClipCounter':
    case 'audioEngine.clearConvolutionIr':
      return Object.keys(payload).length === 0;
    case 'audioEngine.setConvolutionIr':
      return (
        Object.keys(payload).length === 5 &&
        strIn(payload.irFileId, 1, 128) &&
        /^[a-zA-Z0-9._-]+$/u.test(payload.irFileId) &&
        strIn(payload.irDisplayName, 1, 256) &&
        intIn(payload.irSampleRateHz, 8000, 768000) &&
        intIn(payload.irChannels, 1, 4) &&
        payload.irChannels !== 3 &&
        intIn(payload.irFrames, 1, 4_000_000)
      );
    case 'audioEngine.updateConfig':
      return Object.keys(payload).length === 1 && isAudioDspConfig(payload.config);
    case 'audioEngine.savePreset':
      return (
        hasOnlyKeys(payload, ['id', 'name', 'description', 'config']) &&
        (payload.id === undefined || strIn(payload.id, 1, 128)) &&
        strIn(payload.name, 1, 80) &&
        payload.name.trim().length > 0 &&
        (payload.description === undefined ||
          (typeof payload.description === 'string' &&
            payload.description.length <= 240 &&
            !/[\u0000-\u001f\u007f]/u.test(payload.description))) &&
        isAudioDspConfig(payload.config)
      );
    case 'audioEngine.deletePreset':
    case 'audioEngine.applyPreset':
      return Object.keys(payload).length === 1 && strIn(payload.presetId, 1, 128);
    case 'audioEngine.bindDevicePreset':
      return (
        Object.keys(payload).length === 2 &&
        strIn(payload.zoneId, 1, 256) &&
        (payload.presetId === null || strIn(payload.presetId, 1, 128))
      );
    case 'audioEngine.addManualUpnp':
      return (
        hasOnlyKeys(payload, ['host', 'port', 'descriptionPath', 'displayName']) &&
        strIn(payload.host, 7, 15) &&
        isStrictPrivateLanIpv4(payload.host) &&
        (payload.port === undefined || intIn(payload.port, 1, 65535)) &&
        (payload.descriptionPath === undefined ||
          (strIn(payload.descriptionPath, 1, 256) && payload.descriptionPath.startsWith('/'))) &&
        (payload.displayName === undefined || strIn(payload.displayName, 1, 128))
      );
    case 'audioEngine.removeManualUpnp':
      return Object.keys(payload).length === 1 && strIn(payload.udn, 1, 256);
    case 'audioEngine.getTrackLoudness':
      return (
        hasOnlyKeys(payload, ['trackId', 'relativePath']) &&
        strIn(payload.trackId, 1, 240) &&
        payload.trackId.trim().length > 0 &&
        (payload.relativePath === undefined || strIn(payload.relativePath, 1, 1024))
      );
  }
}

export function isAudioEngineTelemetry(value: unknown): value is AudioEngineTelemetry {
  return (
    rec(value) &&
    ['idle', 'roon', 'coreaudio', 'upnp'].includes(value.backend as string) &&
    nullableStr(value.zoneId, 256) &&
    nullableStr(value.deviceName, 256) &&
    ['idle', 'preparing', 'playing', 'paused', 'error'].includes(value.state as string) &&
    nullableStr(value.inputFormat, 256) &&
    nullableStr(value.outputFormat, 256) &&
    (value.inputSampleRateHz === null || intIn(value.inputSampleRateHz, 8000, 25_000_000)) &&
    (value.outputSampleRateHz === null || intIn(value.outputSampleRateHz, 8000, 25_000_000)) &&
    typeof value.bitPerfect === 'boolean' &&
    typeof value.exclusiveActive === 'boolean' &&
    typeof value.integerModeActive === 'boolean' &&
    typeof value.dopActive === 'boolean' &&
    finiteIn(value.appliedLevelingDb, -40, 24) &&
    finiteIn(value.appliedHeadroomDb, -320, 0) &&
    (value.limiterReductionDb === undefined || finiteIn(value.limiterReductionDb, -60, 0)) &&
    (value.studioToneActive === undefined || typeof value.studioToneActive === 'boolean') &&
    finiteIn(value.peakDbLeft, -144, 24) &&
    finiteIn(value.peakDbRight, -144, 24) &&
    intIn(value.clippedSamples, 0, Number.MAX_SAFE_INTEGER) &&
    Array.isArray(value.stages) &&
    value.stages.length <= 32 &&
    value.stages.every(isAudioSignalPathStage) &&
    (value.roomCorrectionState === undefined ||
      (AUDIO_ROOM_CORRECTION_TELEMETRY_STATES as readonly unknown[]).includes(value.roomCorrectionState)) &&
    (value.roomCorrectionDesignDigest === undefined || nullableStr(value.roomCorrectionDesignDigest, 128)) &&
    (value.roomCorrectionExecutionDigest === undefined || nullableStr(value.roomCorrectionExecutionDigest, 128)) &&
    (value.roomCorrectionBypassReason === undefined || nullableStr(value.roomCorrectionBypassReason, 256)) &&
    (value.roomCorrectionFixedLatencyFrames === undefined || intIn(value.roomCorrectionFixedLatencyFrames, 0, 65536)) &&
    (value.upnpPositionSource === undefined ||
      ['upnp_get_position_info', 'estimated', 'stale', 'unknown'].includes(value.upnpPositionSource as string)) &&
    (value.upnpPositionObservedAtMs === undefined ||
      value.upnpPositionObservedAtMs === null ||
      intIn(value.upnpPositionObservedAtMs, 0, Number.MAX_SAFE_INTEGER))
  );
}

export function isAudioLoudnessStatus(value: unknown): value is AudioLoudnessStatus {
  return (
    rec(value) &&
    intIn(value.totalTracks, 0, 10_000_000) &&
    intIn(value.analyzedTracks, 0, 10_000_000) &&
    intIn(value.pendingTracks, 0, 10_000_000) &&
    intIn(value.albumCount, 0, 1_000_000) &&
    typeof value.scanning === 'boolean' &&
    nullableStr(value.currentTrackTitle, 256)
  );
}

export function isAudioEngineSnapshot(value: unknown): value is AudioEngineSnapshot {
  return (
    rec(value) &&
    typeof value.engineAvailable === 'boolean' &&
    nullableStr(value.engineVersion, 64) &&
    nullableStr(value.activePresetId, 128) &&
    (value.recordingPureDirectLocked === undefined || typeof value.recordingPureDirectLocked === 'boolean') &&
    isAudioDspConfig(value.config) &&
    Array.isArray(value.presets) &&
    value.presets.length <= 64 &&
    value.presets.every(isAudioDspPreset) &&
    isDevicePresetBindings(value.devicePresetBindings) &&
    Array.isArray(value.coreAudioDevices) &&
    value.coreAudioDevices.length <= 64 &&
    value.coreAudioDevices.every(isAudioCoreAudioDevice) &&
    Array.isArray(value.upnpDevices) &&
    value.upnpDevices.length <= 64 &&
    value.upnpDevices.every(isAudioUpnpDevice) &&
    isAudioEngineTelemetry(value.telemetry) &&
    isAudioLoudnessStatus(value.loudnessStatus)
  );
}

export function isAudioTrackLoudnessResult(value: unknown): value is AudioTrackLoudnessResult {
  if (!rec(value) || !hasOnlyKeys(value, ['found', 'integratedLufs', 'truePeakDbtp', 'albumIntegratedLufs', 'albumTruePeakDbtp'])) {
    return false;
  }
  if (typeof value.found !== 'boolean') return false;
  if (value.integratedLufs !== undefined && !finiteIn(value.integratedLufs, -120, 24)) return false;
  if (value.truePeakDbtp !== undefined && !finiteIn(value.truePeakDbtp, -120, 24)) return false;
  if (value.albumIntegratedLufs !== undefined && !finiteIn(value.albumIntegratedLufs, -120, 24)) return false;
  if (value.albumTruePeakDbtp !== undefined && !finiteIn(value.albumTruePeakDbtp, -120, 24)) return false;
  return true;
}

export function isAudioEngineCommandResult(command: AudioEngineCommand, result: unknown): boolean {
  switch (command) {
    case 'audioEngine.startLoudnessScan':
    case 'audioEngine.stopLoudnessScan':
      return isAudioLoudnessStatus(result);
    case 'audioEngine.resetClipCounter':
      return isAudioEngineTelemetry(result);
    case 'audioEngine.getTrackLoudness':
      return isAudioTrackLoudnessResult(result);
    default:
      return isAudioEngineSnapshot(result);
  }
}
