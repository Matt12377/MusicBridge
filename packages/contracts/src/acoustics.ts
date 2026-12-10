import {
  AUDIO_ROOM_CORRECTION_SCOPES,
  isAudioPeqBand,
  type AudioPeqBand,
  type AudioRoomCorrectionScope,
} from './audio-engine.js';

export const ACOUSTICS_CONTRACT_VERSION = 1 as const;

export const ACOUSTICS_ORIENTATIONS = ['B_preserve', 'C_personal', 'A_reference'] as const;
export type AcousticsOrientation = (typeof ACOUSTICS_ORIENTATIONS)[number];

export const ACOUSTICS_SWEEP_TIERS = ['fast_4s', 'balanced_6s', 'standard_8s'] as const;
export type AcousticsSweepTier = (typeof ACOUSTICS_SWEEP_TIERS)[number];

export const ACOUSTICS_LEVEL_STEPS_DBFS = [-42, -36, -30, -24, -18, -12] as const;
export type AcousticsLevelStepDbfs = (typeof ACOUSTICS_LEVEL_STEPS_DBFS)[number];

export const ACOUSTICS_PLAN_TEMPLATES = ['single_point', 'five_point_default'] as const;
export type AcousticsPlanTemplate = (typeof ACOUSTICS_PLAN_TEMPLATES)[number];

export const ACOUSTICS_SESSION_STATES = [
  'draft',
  'preflight',
  'awaiting_confirm',
  'countdown_sync',
  'capturing',
  'analyzing',
  'candidate_ready',
  'auditioning',
  'reverifying',
  'stopping',
  'ended',
] as const;
export type AcousticsSessionState = (typeof ACOUSTICS_SESSION_STATES)[number];

export const ACOUSTICS_QUALITY_GRADES = ['valid', 'partial', 'invalid', 'aborted'] as const;
export type AcousticsQualityGrade = (typeof ACOUSTICS_QUALITY_GRADES)[number];

export const ACOUSTICS_INPUT_TYPES = [
  'mic',
  'line',
  'instrument',
  'virtual_mix',
  'loopback',
  'usb_mic',
  'unknown',
] as const;
export type AcousticsInputType = (typeof ACOUSTICS_INPUT_TYPES)[number];

export const ACOUSTICS_OUTPUT_PATH_KINDS = ['coreaudio_duplex', 'upnp_n200'] as const;
export type AcousticsOutputPathKind = (typeof ACOUSTICS_OUTPUT_PATH_KINDS)[number];

export const ACOUSTICS_CLOCK_DOMAINS = [
  'same_clock_duplex',
  'independent_clock_network',
  'independent_clock_usb',
] as const;
export type AcousticsClockDomain = (typeof ACOUSTICS_CLOCK_DOMAINS)[number];

export const ACOUSTICS_MEASUREMENT_CHANNELS = ['left', 'right', 'both_mono_sum'] as const;
export type AcousticsMeasurementChannel = (typeof ACOUSTICS_MEASUREMENT_CHANNELS)[number];

export const ACOUSTICS_CAL_DIRECTIONS = ['mic_response', 'correction_offset'] as const;
export type AcousticsCalDirection = (typeof ACOUSTICS_CAL_DIRECTIONS)[number];

export const ACOUSTICS_CAL_ORIENTATIONS = [
  'free_field_0deg',
  'diffuse_field_90deg',
  'unknown',
] as const;
export type AcousticsCalOrientation = (typeof ACOUSTICS_CAL_ORIENTATIONS)[number];

export const ACOUSTICS_CONFIRMATION_SOURCES = [
  'device_reported',
  'user_confirmed',
  'unconfirmed',
] as const;
export type AcousticsConfirmationSource = (typeof ACOUSTICS_CONFIRMATION_SOURCES)[number];

export const ACOUSTICS_REL_STATES = ['on', 'off', 'unknown'] as const;
export type AcousticsRelState = (typeof ACOUSTICS_REL_STATES)[number];

export const ACOUSTICS_POSITION_ROLES = ['sweet_spot', 'fitting', 'holdout'] as const;
export type AcousticsPositionRole = (typeof ACOUSTICS_POSITION_ROLES)[number];

export const ACOUSTICS_ERROR_CODES = [
  'CHANNEL_MISMATCH',
  'DIRECT_MONITOR_UNCONFIRMED',
  'FEEDBACK_RISK',
  'INPUT_CLIPPING',
  'LOW_SNR',
  'REFERENCE_MISSING',
  'FRAME_DISCONTINUITY',
  'PHONE_OFFLINE',
  'NETWORK_STATE_UNKNOWN',
  'CANDIDATE_MISMATCH',
  'KEY_PEAK_FAILED',
  'STORAGE_INCOMPLETE',
  'RECORDING_LOCKED',
  'AUTH_EXPIRED',
  'INVALID_CAL_FILE',
  'UNSUPPORTED_SAMPLE_RATE',
  'STOP_UNCONFIRMED',
] as const;
export type AcousticsErrorCode = (typeof ACOUSTICS_ERROR_CODES)[number];

export const ACOUSTICS_REVERIFY_VERDICTS = [
  'reproducible_improvement',
  'no_clear_difference',
  'insufficient_evidence',
  'local_regression',
  'prediction_mismatch',
  'incomparable_or_unsafe',
] as const;
export type AcousticsReverifyVerdict = (typeof ACOUSTICS_REVERIFY_VERDICTS)[number];

export const ACOUSTICS_AUDITION_ARMS = ['uncorrected', 'candidate'] as const;
export type AcousticsAuditionArm = (typeof ACOUSTICS_AUDITION_ARMS)[number];

export const ACOUSTICS_AUDITION_PREFERENCES = [
  'uncorrected',
  'candidate',
  'no_difference',
  'unsure',
] as const;
export type AcousticsAuditionPreference = (typeof ACOUSTICS_AUDITION_PREFERENCES)[number];

export const ACOUSTICS_AUDITION_SWITCH_STATES = [
  'idle',
  'switching',
  'estimated_active',
  'unconfirmed',
] as const;
export type AcousticsAuditionSwitchState = (typeof ACOUSTICS_AUDITION_SWITCH_STATES)[number];

export const ACOUSTICS_STOP_GRADES = [
  'within_target_2s',
  'bounded_cached_stop',
  'unbounded_disabled',
] as const;
export type AcousticsStopGrade = (typeof ACOUSTICS_STOP_GRADES)[number];

export const ACOUSTICS_EXPORT_FORMATS = ['txt', 'csv', 'wav_ir', 'bundle_manifest'] as const;
export type AcousticsExportFormat = (typeof ACOUSTICS_EXPORT_FORMATS)[number];

export interface AcousticsStructuredError {
  code: AcousticsErrorCode;
  message: string;
  affectedScope: string;
  preservedItemIds: readonly string[];
  requiresOnsiteConfirm: boolean;
  allowedNextActions: readonly string[];
}

export interface AcousticsInputStreamInfo {
  streamIndex: number;
  startingChannel: number;
  channelCount: number;
  isInterleaved: boolean;
  channelLabels: readonly string[];
}

export interface AcousticsInputDeviceInfo {
  uid: string;
  name: string;
  manufacturer: string;
  transportType: 'usb' | 'builtin' | 'thunderbolt' | 'hdmi' | 'virtual' | 'bluetooth' | 'other';
  sampleRates: readonly number[];
  activeSampleRateHz: number;
  totalChannels: number;
  streams: readonly AcousticsInputStreamInfo[];
  mappingVersion: string;
  isLikelyLoopbackOrVirtual: boolean;
}

export interface AcousticsCalibrationPoint {
  freqHz: number;
  db: number;
  phaseDeg?: number;
}

export interface AcousticsSplCalibration {
  offsetDb: number;
  referenceSplDb: number;
  measuredRmsDbfs: number;
  weighting: 'Z' | 'C' | 'A';
  integrationMs: number;
  sourceLabel: string;
  calibratedAt: string;
  verified: boolean;
}

export interface AcousticsCalibrationProfile {
  calId: string;
  displayName: string;
  sha256: string;
  orientation: AcousticsCalOrientation;
  direction: AcousticsCalDirection;
  directionConfirmedByUser: boolean;
  hasPhaseData: boolean;
  minFreqHz: number;
  maxFreqHz: number;
  pointCount: number;
  sensitivityHeaderDb: number | null;
  sourceEncoding: string;
  headerPreview: readonly string[];
  points: readonly AcousticsCalibrationPoint[];
  importedAt: string;
}

export interface AcousticsSystemChain {
  outputDeviceLabel: string;
  outputSource: AcousticsConfirmationSource;
  dacLabel: string;
  dacDspNote: string;
  dacSource: AcousticsConfirmationSource;
  preampLabel: string;
  preampKnobPosition: string | null;
  preampSource: AcousticsConfirmationSource;
  powerAmpLabel: string;
  speakersLabel: string;
  relModel: string;
  relState: AcousticsRelState;
  relSource: AcousticsConfirmationSource;
  externalProcessorNote: string;
}

export interface AcousticsRoomProfile {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  roomId: string;
  roomVersion: number;
  name: string;
  dimensionsMeters: { length: number; width: number; height: number } | null;
  openAreaNote: string;
  chain: AcousticsSystemChain;
  createdAt: string;
  updatedAt: string;
}

/** §7.5 路径快照 (M0) */
export interface AcousticsPathSnapshot {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  snapshotId: string;
  pathDigest: string;
  roomId: string;
  roomVersion: number;
  inputDeviceUid: string;
  inputDeviceName: string;
  inputStreamIndex: number;
  inputPhysicalChannel: number;
  inputMappingVersion: string;
  inputType: AcousticsInputType;
  referenceLoopbackChannel: number | null;
  microphoneModel: string;
  microphoneOrientation: AcousticsCalOrientation;
  calibrationId: string | null;
  calibrationDigest: string | null;
  hardwareGainNote: string;
  phantom48vStatus: 'on' | 'off' | 'not_applicable' | 'unknown';
  phantom48vSource: AcousticsConfirmationSource;
  splCalibration: AcousticsSplCalibration | null;
  outputPathKind: AcousticsOutputPathKind;
  outputZoneId: string;
  outputDeviceName: string;
  outputFirmware: string | null;
  clockDomain: AcousticsClockDomain;
  sampleRateHz: number;
  referenceSpeaker: 'left' | 'right';
  chain: AcousticsSystemChain;
  capturedAt: string;
}

/** §7.5 传输观测 (M0) */
export interface AcousticsTransportRequestObservation {
  method: 'HEAD' | 'GET' | 'OTHER';
  rangeStart: number | null;
  rangeEnd: number | null;
  sentBytes: number;
  statusCode: number;
  timestampMonoMs: number;
}

export interface AcousticsTransportObservation {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  observationId: string;
  resourceId: string;
  declaredFrames: number;
  declaredBytes: number;
  firmware: string | null;
  networkNote: string;
  requests: readonly AcousticsTransportRequestObservation[];
  commandSentMonoMs: number | null;
  deviceAckMonoMs: number | null;
  firstSoundMonoMs: number | null;
  stopCommandMonoMs: number | null;
  stopAckMonoMs: number | null;
  lastSoundMonoMs: number | null;
  replayedAfterStop: boolean;
  stopGrade: AcousticsStopGrade;
}

/** §7.5 预检与电平 (M0–M1) */
export interface AcousticsFeedbackGuardMetrics {
  silentDurationMs: number;
  noiseFloorDbfs: number;
  inputPeakDbfs: number;
  maxNarrowbandRiseDb: number;
  maxNeighborContrastDb: number;
  consecutiveRisingWindows: number;
  overloadSamples: number;
  feedbackRiskDetected: boolean;
}

export interface AcousticsPreflightReport {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  preflightId: string;
  pathDigest: string;
  micPermissionGranted: boolean;
  directMonitorConfirmedOff: boolean;
  directMonitorConfirmSource: AcousticsConfirmationSource;
  phantom48vConfirmed: boolean;
  feedbackGuardPassed: boolean;
  feedbackGuard: AcousticsFeedbackGuardMetrics;
  selectedLevelDbfs: AcousticsLevelStepDbfs;
  shortTestPassed: boolean;
  shortTestInputPeakDbfs: number | null;
  inputHeadroomDb: number | null;
  predictedNextLevelDbfs: AcousticsLevelStepDbfs | null;
  predictedNextInputPeakDbfs: number | null;
  lowFreqSnr30To80Db: number | null;
  passed: boolean;
  failureCodes: readonly AcousticsErrorCode[];
  failureMessages: readonly string[];
  createdAt: string;
}

/** §7.5 计划与测点 (M1) */
export interface AcousticsSweepItemSpec {
  itemId: string;
  sequenceIndex: number;
  positionId: string;
  channel: AcousticsMeasurementChannel;
  referenceSpeaker: 'left' | 'right';
  sweepTier: AcousticsSweepTier;
  levelDbfs: AcousticsLevelStepDbfs;
  isRepeatCheck: boolean;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'aborted';
  captureId: string | null;
  errorCode: AcousticsErrorCode | null;
}

export interface AcousticsPositionSpec {
  positionId: string;
  label: string;
  orderIndex: number;
  role: AcousticsPositionRole;
  /** 以主听位坐姿耳位为原点的三维坐标 (cm): 右(+x)、前(+y)、上(+z)。 */
  xCm: number;
  yCm: number;
  zCm: number;
  coordSource: 'user_confirmed';
  sealed: boolean;
  unsealedAt: string | null;
  repositioned: boolean;
  standMarkerNote: string;
  items: readonly AcousticsSweepItemSpec[];
}

export interface AcousticsMeasurementPlan {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  planId: string;
  planVersion: number;
  roomId: string;
  pathDigest: string;
  template: AcousticsPlanTemplate;
  purpose: 'measure_only' | 'room_correction' | 'reverify';
  sweepTier: AcousticsSweepTier;
  levelDbfs: AcousticsLevelStepDbfs;
  targetCandidateId: string | null;
  reverifyScope: AudioRoomCorrectionScope | null;
  positions: readonly AcousticsPositionSpec[];
  createdAt: string;
}

/** §7.5 测点许可与单条执行 (M1–M2, 仅内存态) */
export interface AcousticsPointPermitSummary {
  permitGeneration: number;
  positionId: string;
  checklistDigest: string;
  preflightDigest: string;
  expiresAtIso: string;
  currentItemId: string | null;
  completedCount: number;
  totalCount: number;
  stopGeneration: number;
}

/** §7.5 激励与采集 (M1–M2) */
export interface AcousticsCaptureRecord {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  captureId: string;
  measurementId: string;
  planId: string;
  positionId: string;
  positionRole: AcousticsPositionRole;
  itemId: string;
  pathDigest: string;
  purpose: 'baseline' | 'reverify' | 'short_test';
  candidateId: string | null;
  stimulusVersion: string;
  analysisReferenceDigest: string;
  actualSentDigest: string;
  sampleRateHz: number;
  bitDepth: number;
  frameCount: number;
  sweepTier: AcousticsSweepTier;
  levelDbfs: AcousticsLevelStepDbfs;
  channel: AcousticsMeasurementChannel;
  referenceSpeaker: 'left' | 'right';
  commonAttenuationDb: number;
  clockDomain: AcousticsClockDomain;
  clockDriftPpm: number;
  compensationRatio: number;
  headMarkerFrame: number | null;
  tailMarkerFrame: number | null;
  headMarkerCorr: number;
  tailMarkerCorr: number;
  missingFrames: number;
  overflowCount: number;
  clippedSamples: number;
  inputPeakDbfs: number;
  noiseFloorDbfs: number;
  lowFreqSnr30To80Db: number;
  qualityGrade: AcousticsQualityGrade;
  failureCodes: readonly AcousticsErrorCode[];
  irAssetId: string | null;
  irAssetSha256: string | null;
  irZeroFrame: number;
  keepRawCapture: boolean;
  /** 标记该条记录是否为离线合成/演示数据；真实日用采用门禁严禁放行合成记录（AC01）。 */
  isSynthetic?: boolean;
  capturedAt: string;
}

/** §7.5 分析结果 (M3) */
export interface AcousticsWaterfallSlice {
  timeMs: number;
  freqHz: readonly number[];
  magnitudeDb: readonly number[];
}

export interface AcousticsStereoSummary {
  directArrivalDeltaMs: number | null;
  midbandBalanceDeltaDb: number | null;
  coherentSumResidualDb: number | null;
  timeComparable: boolean;
  warnings: readonly string[];
}

export interface AcousticsAnalysisResult {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  analysisId: string;
  measurementId: string;
  captureId: string;
  positionId: string;
  positionRole: AcousticsPositionRole;
  channel: AcousticsMeasurementChannel;
  irAssetDigest: string;
  irZeroFrame: number;
  sampleRateHz: number;
  windowLeftMs: number;
  windowRightMs: number;
  smoothingOctaveFraction: number | null;
  calibrationApplied: boolean;
  calibrationDigest: string | null;
  unit: 'relative_db' | 'db_spl';
  algorithmVersion: string;
  freqGridHz: readonly number[];
  magnitudeDb: readonly number[];
  phaseDeg: readonly number[];
  groupDelayMs: readonly number[];
  magValidMask: readonly boolean[];
  phaseValidMask: readonly boolean[];
  snrDb: readonly number[];
  irPreviewTimeMs: readonly number[];
  irPreviewAmplitude: readonly number[];
  waterfallSlices: readonly AcousticsWaterfallSlice[];
  noiseFloorDb: number;
  validCoverage30To200Pct: number;
  repeatabilityRangeDb: number | null;
  stereoSummary: AcousticsStereoSummary | null;
  computedAt: string;
}

/** §7.5 方案与预测 (M4) */
export interface AcousticsPeakTargetSpec {
  peakId: string;
  channel: 'left' | 'right' | 'shared';
  sharedGroupId: string | null;
  centerHz: number;
  bandwidthHz: number;
  searchLowHz: number;
  searchHighHz: number;
  resolvableMinWidthHz: number;
  baselineExcessDb: number;
  predictedDeltaDb: number;
  minUsefulDeltaDb: number;
  action: 'cut' | 'skipped_dip' | 'skipped_unstable' | 'skipped_narrow' | 'protected_band';
  reason: string;
}

export interface AcousticsCandidateCurvePreview {
  freqGridHz: readonly number[];
  baselineLeftDb: readonly number[];
  baselineRightDb: readonly number[];
  baselineSumDb: readonly number[];
  targetDb: readonly number[];
  predictedLeftDb: readonly number[];
  predictedRightDb: readonly number[];
  predictedSumDb: readonly number[];
  filterLeftDb: readonly number[];
  filterRightDb: readonly number[];
}

export interface AcousticsCorrectionCandidate {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  candidateId: string;
  designDigest: string;
  orientation: AcousticsOrientation;
  roomId: string;
  pathDigest: string;
  planId: string;
  baselineCaptureIds: readonly string[];
  fittingPositionIds: readonly string[];
  fittingWeights: Readonly<Record<string, number>>;
  holdoutPositionIdsExcluded: readonly string[];
  referenceBandHz: readonly [number, number];
  referenceLevelDb: number;
  correctionBandHz: readonly [number, number];
  strengthPercent: number;
  leftBands: readonly AudioPeqBand[];
  rightBands: readonly AudioPeqBand[];
  executionDigestsByRate: Readonly<Record<string, string>>;
  verifiedSampleRatesHz: readonly number[];
  fixedHeadroomDb: number;
  fixedLatencyFrames: 0;
  peakSpecs: readonly AcousticsPeakTargetSpec[];
  preview: AcousticsCandidateCurvePreview;
  recommended: boolean;
  refusedReason: string | null;
  summaryText: string;
  algorithmVersion: string;
  createdAt: string;
}

/** §7.5 试听执行 (M5) */
export interface AcousticsAuditionState {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  auditionId: string;
  active: boolean;
  candidateId: string;
  designDigest: string;
  outputZoneId: string;
  sourceTrackId: string;
  sourceTrackTitle: string;
  startSec: number;
  durationSec: 15 | 30 | 60;
  sampleRateHz: number;
  executionDigest: string;
  activeArm: AcousticsAuditionArm;
  switchState: AcousticsAuditionSwitchState;
  integratedLufsUncorrected: number | null;
  integratedLufsCandidate: number | null;
  matchAttenuationUncorrectedDb: number;
  matchAttenuationCandidateDb: number;
  truePeakUncorrectedDbtp: number;
  truePeakCandidateDbtp: number;
  loudnessMatched: boolean;
  loudnessDifferenceLu: number | null;
  preference: AcousticsAuditionPreference | null;
  note: string;
  exitReason: string | null;
}

/** §7.5 验证与绑定 (M6) */
export interface AcousticsPeakVerificationResult {
  peakId: string;
  centerHz: number;
  channel: 'left' | 'right' | 'shared';
  baselineExcessDb: number;
  predictedDeltaDb: number;
  measuredDeltaDb: number;
  residualDb: number;
  centerShiftHz: number;
  bandwidthErrorPct: number;
  timeRegressed: boolean;
  passed: boolean;
  reason: string;
}

export interface AcousticsReverificationReport {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  reportId: string;
  candidateId: string;
  designDigest: string;
  executionDigest: string;
  sampleRateHz: number;
  scope: AudioRoomCorrectionScope;
  baselineCaptureIds: readonly string[];
  reverifiedCaptureIds: readonly string[];
  unsealedHoldoutIds: readonly string[];
  baselineRmsErrorDb: number;
  reverifiedRmsErrorDb: number;
  rmsImprovementDb: number;
  validCoveragePct: number;
  medianResidualDb: number;
  peakChecks: readonly AcousticsPeakVerificationResult[];
  stereoProtectionPassed: boolean;
  localRegressions: readonly string[];
  failureReasons: readonly string[];
  verdict: AcousticsReverifyVerdict;
  /** 标记该复测报告是否基于离线合成/演示数据生成（AC01）。 */
  isSynthetic?: boolean;
  executionMatched: boolean;
  acousticImproved: boolean;
  userPreference: AcousticsAuditionPreference | null;
  measuredCurveFreqHz: readonly number[];
  measuredLeftDb: readonly number[];
  measuredRightDb: readonly number[];
  measuredSumDb: readonly number[];
  verifiedAt: string;
}

export interface AcousticsRoomBinding {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  bindingId: string;
  roomId: string;
  roomVersion: number;
  outputZoneId: string;
  outputDeviceName: string;
  candidateId: string;
  designDigest: string;
  executionDigestsByRate: Readonly<Record<string, string>>;
  verifiedSampleRatesMeasured: readonly number[];
  verifiedSampleRatesDigital: readonly number[];
  verifiedScope: AudioRoomCorrectionScope;
  reverificationReportId: string;
  previousBindingId: string | null;
  bypassed: boolean;
  bypassReason: string | null;
  preservedCommonAttenuationDb: number;
  invalidatedReason: string | null;
  adoptedAt: string;
}

export interface AcousticsRemoteControlState {
  active: boolean;
  authorizedDeviceId: string | null;
  authorizedDeviceName: string | null;
  generation: number;
  expiresAtIso: string | null;
  remainingSec: number;
  challengeNonce: string | null;
  keepScreenAwake: boolean;
  lastAckAtIso: string | null;
  shortDisconnectActive: boolean;
}

export interface AcousticsExportResult {
  exported: boolean;
  cancelled?: boolean;
  outputDir?: string;
  files?: readonly string[];
  manifestSha256?: string;
  error?: string;
}

export interface AcousticsOfflineDiagnosticsResult {
  passed: boolean;
  engineVersion: string;
  checks: readonly {
    id: string;
    label: string;
    passed: boolean;
    detail: string;
  }[];
  ranAt: string;
}

export interface AcousticsSnapshot {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  engineAvailable: boolean;
  engineVersion: string | null;
  sessionId: string | null;
  sessionRevision: number;
  sessionState: AcousticsSessionState;
  activeRoomId: string | null;
  rooms: readonly AcousticsRoomProfile[];
  inputDevices: readonly AcousticsInputDeviceInfo[];
  calibrations: readonly AcousticsCalibrationProfile[];
  activePath: AcousticsPathSnapshot | null;
  preflight: AcousticsPreflightReport | null;
  activePlan: AcousticsMeasurementPlan | null;
  activePermit: AcousticsPointPermitSummary | null;
  /** 仅暴露已解封或非独立验证点的采集与分析记录，封存独立点在解封前严禁泄露。 */
  captures: readonly AcousticsCaptureRecord[];
  analyses: readonly AcousticsAnalysisResult[];
  candidates: readonly AcousticsCorrectionCandidate[];
  audition: AcousticsAuditionState | null;
  reverifications: readonly AcousticsReverificationReport[];
  bindings: readonly AcousticsRoomBinding[];
  remoteControl: AcousticsRemoteControlState;
  lastError: AcousticsStructuredError | null;
  stopConfirmationStatus: 'idle' | 'sent_stopped' | 'renderer_reported' | 'onsite_confirmed' | 'unconfirmed';
}

// --- IPC Commands & Payloads ---

export const ACOUSTICS_INTERNAL_COMMANDS = [
  'acoustics.importCalibrationFromMain',
  'acoustics.exportArtifactFromMain',
] as const;

export type AcousticsInternalCommand = (typeof ACOUSTICS_INTERNAL_COMMANDS)[number];

export const ACOUSTICS_COMMANDS = [
  'acoustics.getSnapshot',
  'acoustics.refreshInputDevices',
  'acoustics.saveRoom',
  'acoustics.deleteRoom',
  'acoustics.setPathConfig',
  'acoustics.importCalibrationText',
  'acoustics.confirmCalibrationDirection',
  'acoustics.setManualSplOffset',
  'acoustics.runFeedbackGuard',
  'acoustics.runShortLevelTest',
  'acoustics.selectLevelStep',
  'acoustics.createPlan',
  'acoustics.confirmPoint',
  'acoustics.stop',
  'acoustics.generateCandidate',
  'acoustics.startAudition',
  'acoustics.switchAuditionArm',
  'acoustics.recordAuditionPreference',
  'acoustics.stopAudition',
  'acoustics.startReverification',
  'acoustics.adoptBinding',
  'acoustics.bypassBinding',
  'acoustics.restorePreviousBinding',
  'acoustics.grantRemoteControl',
  'acoustics.renewRemoteControl',
  'acoustics.revokeRemoteControl',
  'acoustics.remoteChallengeAck',
  'acoustics.runOfflineDiagnostics',
  ...ACOUSTICS_INTERNAL_COMMANDS,
] as const;

export type AcousticsCommand = (typeof ACOUSTICS_COMMANDS)[number];

export interface AcousticsSaveRoomRequest {
  roomId?: string;
  name: string;
  dimensionsMeters?: { length: number; width: number; height: number } | null;
  openAreaNote?: string;
  chain: AcousticsSystemChain;
}

export interface AcousticsSetPathConfigRequest {
  roomId: string;
  inputDeviceUid: string;
  inputStreamIndex: number;
  inputPhysicalChannel: number;
  inputType: AcousticsInputType;
  referenceLoopbackChannel?: number | null;
  microphoneModel: string;
  microphoneOrientation: AcousticsCalOrientation;
  calibrationId?: string | null;
  hardwareGainNote?: string;
  phantom48vStatus: 'on' | 'off' | 'not_applicable' | 'unknown';
  phantom48vSource: AcousticsConfirmationSource;
  outputPathKind: AcousticsOutputPathKind;
  outputZoneId: string;
  sampleRateHz: number;
  referenceSpeaker: 'left' | 'right';
}

export interface AcousticsImportCalibrationTextRequest {
  displayName: string;
  rawText: string;
  directionOverride?: AcousticsCalDirection;
  orientationOverride?: AcousticsCalOrientation;
}

export interface AcousticsSetManualSplRequest {
  referenceSplDb: number;
  measuredRmsDbfs: number;
  weighting: 'Z' | 'C' | 'A';
  integrationMs: number;
  sourceLabel: string;
}

export interface AcousticsRunFeedbackGuardRequest {
  directMonitorConfirmedOff: boolean;
  phantom48vConfirmed: boolean;
  /** 仅离线测试与合成验证可用，真实实机必须省略。 */
  syntheticMode?: 'clean' | 'feedback_rising' | 'overload';
}

export interface AcousticsRunShortLevelTestRequest {
  levelDbfs: AcousticsLevelStepDbfs;
  userConfirmedOnsite: boolean;
  syntheticMode?: 'clean' | 'low_snr' | 'clipping';
}

export interface AcousticsCreatePlanRequest {
  template: AcousticsPlanTemplate;
  purpose: 'measure_only' | 'room_correction';
  sweepTier: AcousticsSweepTier;
  levelDbfs: AcousticsLevelStepDbfs;
  sweetSpotLast?: boolean;
}

export interface AcousticsConfirmPointRequest {
  planId: string;
  positionId: string;
  commandId: string;
  repositioned?: boolean;
  standMarkerNote?: string;
  keepRawCapture?: boolean;
  remoteDeviceId?: string;
  challengeNonce?: string;
  /** 仅离线单元测试与合成回归使用。 */
  syntheticProfile?: 'clean_peak_52hz' | 'flat_room' | 'dropped_frame' | 'clipping';
}

export interface AcousticsStopRequest {
  reason?: string;
  onsiteConfirmedSilent?: boolean;
  remoteDeviceId?: string;
}

export interface AcousticsGenerateCandidateRequest {
  planId: string;
  strengthPercent?: number;
  lockedBandsHz?: readonly (readonly [number, number])[];
}

export interface AcousticsStartAuditionRequest {
  candidateId: string;
  sourceTrackId: string;
  sourceTrackTitle: string;
  startSec: number;
  durationSec: 15 | 30 | 60;
  userConfirmedLevel: boolean;
  /** 实测原始节目积分响度 (LUFS) 与真峰值 (dBTP)，缺省时诚实标为未完成实测响度匹配（AC05）。 */
  measuredUncorrectedLufs?: number;
  measuredCandidateLufs?: number;
  measuredUncorrectedTruePeakDbtp?: number;
  measuredCandidateTruePeakDbtp?: number;
}

export interface AcousticsStartReverificationRequest {
  candidateId: string;
  scope: Exclude<AudioRoomCorrectionScope, 'none'>;
  syntheticProfile?: 'matched_improvement' | 'mismatch_52hz' | 'local_regression';
}

export interface AcousticsAdoptBindingRequest {
  reportId: string;
  confirmBypassLegacyDsp: boolean;
}

export interface AcousticsBypassBindingRequest {
  bindingId: string;
  bypassed: boolean;
  reason?: string;
  preserveCommonAttenuation?: boolean;
}

export interface AcousticsGrantRemoteRequest {
  deviceId: string;
  deviceName: string;
  durationMinutes?: number;
}

export interface AcousticsRemoteChallengeAckRequest {
  deviceId: string;
  generation: number;
  challengeNonce: string;
  foregroundActive: boolean;
}

export interface AcousticsExportArtifactRequest {
  measurementId: string;
  format: AcousticsExportFormat;
  targetDirectory?: string;
  includeManifest?: boolean;
}

export interface AcousticsCommandPayloads {
  'acoustics.getSnapshot': Record<string, never>;
  'acoustics.refreshInputDevices': Record<string, never>;
  'acoustics.saveRoom': AcousticsSaveRoomRequest;
  'acoustics.deleteRoom': { roomId: string };
  'acoustics.setPathConfig': AcousticsSetPathConfigRequest;
  'acoustics.importCalibrationText': AcousticsImportCalibrationTextRequest;
  'acoustics.confirmCalibrationDirection': {
    calId: string;
    direction: AcousticsCalDirection;
    orientation?: AcousticsCalOrientation;
  };
  'acoustics.setManualSplOffset': AcousticsSetManualSplRequest;
  'acoustics.runFeedbackGuard': AcousticsRunFeedbackGuardRequest;
  'acoustics.runShortLevelTest': AcousticsRunShortLevelTestRequest;
  'acoustics.selectLevelStep': { levelDbfs: AcousticsLevelStepDbfs };
  'acoustics.createPlan': AcousticsCreatePlanRequest;
  'acoustics.confirmPoint': AcousticsConfirmPointRequest;
  'acoustics.stop': AcousticsStopRequest;
  'acoustics.generateCandidate': AcousticsGenerateCandidateRequest;
  'acoustics.startAudition': AcousticsStartAuditionRequest;
  'acoustics.switchAuditionArm': { arm: AcousticsAuditionArm };
  'acoustics.recordAuditionPreference': {
    preference: AcousticsAuditionPreference;
    note?: string;
  };
  'acoustics.stopAudition': { reason?: string };
  'acoustics.startReverification': AcousticsStartReverificationRequest;
  'acoustics.adoptBinding': AcousticsAdoptBindingRequest;
  'acoustics.bypassBinding': AcousticsBypassBindingRequest;
  'acoustics.restorePreviousBinding': { outputZoneId: string };
  'acoustics.grantRemoteControl': AcousticsGrantRemoteRequest;
  'acoustics.renewRemoteControl': { deviceId?: string; generation: number };
  'acoustics.revokeRemoteControl': { reason?: string };
  'acoustics.remoteChallengeAck': AcousticsRemoteChallengeAckRequest;
  'acoustics.runOfflineDiagnostics': Record<string, never>;
  'acoustics.importCalibrationFromMain': AcousticsImportCalibrationTextRequest;
  'acoustics.exportArtifactFromMain': AcousticsExportArtifactRequest;
}

export interface AcousticsCommandResults {
  'acoustics.getSnapshot': AcousticsSnapshot;
  'acoustics.refreshInputDevices': AcousticsSnapshot;
  'acoustics.saveRoom': AcousticsSnapshot;
  'acoustics.deleteRoom': AcousticsSnapshot;
  'acoustics.setPathConfig': AcousticsSnapshot;
  'acoustics.importCalibrationText': AcousticsSnapshot;
  'acoustics.confirmCalibrationDirection': AcousticsSnapshot;
  'acoustics.setManualSplOffset': AcousticsSnapshot;
  'acoustics.runFeedbackGuard': AcousticsSnapshot;
  'acoustics.runShortLevelTest': AcousticsSnapshot;
  'acoustics.selectLevelStep': AcousticsSnapshot;
  'acoustics.createPlan': AcousticsSnapshot;
  'acoustics.confirmPoint': AcousticsSnapshot;
  'acoustics.stop': AcousticsSnapshot;
  'acoustics.generateCandidate': AcousticsSnapshot;
  'acoustics.startAudition': AcousticsSnapshot;
  'acoustics.switchAuditionArm': AcousticsSnapshot;
  'acoustics.recordAuditionPreference': AcousticsSnapshot;
  'acoustics.stopAudition': AcousticsSnapshot;
  'acoustics.startReverification': AcousticsSnapshot;
  'acoustics.adoptBinding': AcousticsSnapshot;
  'acoustics.bypassBinding': AcousticsSnapshot;
  'acoustics.restorePreviousBinding': AcousticsSnapshot;
  'acoustics.grantRemoteControl': AcousticsSnapshot;
  'acoustics.renewRemoteControl': AcousticsSnapshot;
  'acoustics.revokeRemoteControl': AcousticsSnapshot;
  'acoustics.remoteChallengeAck': AcousticsSnapshot;
  'acoustics.runOfflineDiagnostics': AcousticsOfflineDiagnosticsResult;
  'acoustics.importCalibrationFromMain': AcousticsSnapshot;
  'acoustics.exportArtifactFromMain': AcousticsExportResult;
}

export interface AcousticsPublicApi {
  getAcousticsSnapshot: () => Promise<AcousticsSnapshot>;
  refreshAcousticsInputDevices: () => Promise<AcousticsSnapshot>;
  saveAcousticsRoom: (request: AcousticsSaveRoomRequest) => Promise<AcousticsSnapshot>;
  deleteAcousticsRoom: (roomId: string) => Promise<AcousticsSnapshot>;
  setAcousticsPathConfig: (request: AcousticsSetPathConfigRequest) => Promise<AcousticsSnapshot>;
  pickAcousticsCalibrationFile: () => Promise<{ imported: boolean; cancelled?: boolean; snapshot?: AcousticsSnapshot; error?: string }>;
  importAcousticsCalibrationText: (request: AcousticsImportCalibrationTextRequest) => Promise<AcousticsSnapshot>;
  confirmAcousticsCalibrationDirection: (
    calId: string,
    direction: AcousticsCalDirection,
    orientation?: AcousticsCalOrientation,
  ) => Promise<AcousticsSnapshot>;
  setAcousticsManualSplOffset: (request: AcousticsSetManualSplRequest) => Promise<AcousticsSnapshot>;
  runAcousticsFeedbackGuard: (request: AcousticsRunFeedbackGuardRequest) => Promise<AcousticsSnapshot>;
  runAcousticsShortLevelTest: (request: AcousticsRunShortLevelTestRequest) => Promise<AcousticsSnapshot>;
  selectAcousticsLevelStep: (levelDbfs: AcousticsLevelStepDbfs) => Promise<AcousticsSnapshot>;
  createAcousticsPlan: (request: AcousticsCreatePlanRequest) => Promise<AcousticsSnapshot>;
  confirmAcousticsPoint: (request: AcousticsConfirmPointRequest) => Promise<AcousticsSnapshot>;
  stopAcoustics: (request?: AcousticsStopRequest) => Promise<AcousticsSnapshot>;
  generateAcousticsCandidate: (request: AcousticsGenerateCandidateRequest) => Promise<AcousticsSnapshot>;
  startAcousticsAudition: (request: AcousticsStartAuditionRequest) => Promise<AcousticsSnapshot>;
  switchAcousticsAuditionArm: (arm: AcousticsAuditionArm) => Promise<AcousticsSnapshot>;
  recordAcousticsAuditionPreference: (
    preference: AcousticsAuditionPreference,
    note?: string,
  ) => Promise<AcousticsSnapshot>;
  stopAcousticsAudition: (reason?: string) => Promise<AcousticsSnapshot>;
  startAcousticsReverification: (request: AcousticsStartReverificationRequest) => Promise<AcousticsSnapshot>;
  adoptAcousticsBinding: (request: AcousticsAdoptBindingRequest) => Promise<AcousticsSnapshot>;
  bypassAcousticsBinding: (request: AcousticsBypassBindingRequest) => Promise<AcousticsSnapshot>;
  restorePreviousAcousticsBinding: (outputZoneId: string) => Promise<AcousticsSnapshot>;
  exportAcousticsArtifact: (measurementId: string, format: AcousticsExportFormat) => Promise<AcousticsExportResult>;
  grantAcousticsRemoteControl: (request: AcousticsGrantRemoteRequest) => Promise<AcousticsSnapshot>;
  renewAcousticsRemoteControl: (generation: number, deviceId?: string) => Promise<AcousticsSnapshot>;
  revokeAcousticsRemoteControl: (reason?: string) => Promise<AcousticsSnapshot>;
  runAcousticsOfflineDiagnostics: () => Promise<AcousticsOfflineDiagnosticsResult>;
}

// --- Runtime validators ---

function rec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function finiteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function intIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function strIn(value: unknown, min: number, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= min &&
    value.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  );
}

function nullableStr(value: unknown, max: number): value is string | null {
  return value === null || strIn(value, 0, max);
}

function isOneOf<T extends string | number>(value: unknown, list: readonly T[]): value is T {
  return (list as readonly unknown[]).includes(value);
}

export function createEmptyAcousticsSnapshot(): AcousticsSnapshot {
  return {
    contractVersion: ACOUSTICS_CONTRACT_VERSION,
    engineAvailable: false,
    engineVersion: null,
    sessionId: null,
    sessionRevision: 0,
    sessionState: 'draft',
    activeRoomId: null,
    rooms: [],
    inputDevices: [],
    calibrations: [],
    activePath: null,
    preflight: null,
    activePlan: null,
    activePermit: null,
    captures: [],
    analyses: [],
    candidates: [],
    audition: null,
    reverifications: [],
    bindings: [],
    remoteControl: {
      active: false,
      authorizedDeviceId: null,
      authorizedDeviceName: null,
      generation: 0,
      expiresAtIso: null,
      remainingSec: 0,
      challengeNonce: null,
      keepScreenAwake: false,
      lastAckAtIso: null,
      shortDisconnectActive: false,
    },
    lastError: null,
    stopConfirmationStatus: 'idle',
  };
}

export function isAcousticsSystemChain(value: unknown): value is AcousticsSystemChain {
  return (
    rec(value) &&
    hasOnlyKeys(value, [
      'outputDeviceLabel',
      'outputSource',
      'dacLabel',
      'dacDspNote',
      'dacSource',
      'preampLabel',
      'preampKnobPosition',
      'preampSource',
      'powerAmpLabel',
      'speakersLabel',
      'relModel',
      'relState',
      'relSource',
      'externalProcessorNote',
    ]) &&
    strIn(value.outputDeviceLabel, 0, 200) &&
    isOneOf(value.outputSource, ACOUSTICS_CONFIRMATION_SOURCES) &&
    strIn(value.dacLabel, 0, 200) &&
    strIn(value.dacDspNote, 0, 240) &&
    isOneOf(value.dacSource, ACOUSTICS_CONFIRMATION_SOURCES) &&
    strIn(value.preampLabel, 0, 200) &&
    nullableStr(value.preampKnobPosition, 64) &&
    isOneOf(value.preampSource, ACOUSTICS_CONFIRMATION_SOURCES) &&
    strIn(value.powerAmpLabel, 0, 200) &&
    strIn(value.speakersLabel, 0, 200) &&
    strIn(value.relModel, 0, 200) &&
    isOneOf(value.relState, ACOUSTICS_REL_STATES) &&
    isOneOf(value.relSource, ACOUSTICS_CONFIRMATION_SOURCES) &&
    strIn(value.externalProcessorNote, 0, 240)
  );
}

export function isAcousticsCommand(command: unknown): command is AcousticsCommand {
  return typeof command === 'string' && (ACOUSTICS_COMMANDS as readonly string[]).includes(command);
}

export function isAcousticsInternalCommand(command: unknown): command is AcousticsInternalCommand {
  return typeof command === 'string' && (ACOUSTICS_INTERNAL_COMMANDS as readonly string[]).includes(command);
}

export function isAcousticsCommandPayload(command: AcousticsCommand, payload: unknown): boolean {
  if (!rec(payload)) return false;
  switch (command) {
    case 'acoustics.getSnapshot':
    case 'acoustics.refreshInputDevices':
    case 'acoustics.runOfflineDiagnostics':
      return Object.keys(payload).length === 0;
    case 'acoustics.saveRoom':
      return (
        hasOnlyKeys(payload, ['roomId', 'name', 'dimensionsMeters', 'openAreaNote', 'chain']) &&
        (payload.roomId === undefined || strIn(payload.roomId, 1, 128)) &&
        strIn(payload.name, 1, 120) &&
        payload.name.trim().length > 0 &&
        (payload.dimensionsMeters === undefined ||
          payload.dimensionsMeters === null ||
          (rec(payload.dimensionsMeters) &&
            hasOnlyKeys(payload.dimensionsMeters, ['length', 'width', 'height']) &&
            finiteIn(payload.dimensionsMeters.length, 1, 50) &&
            finiteIn(payload.dimensionsMeters.width, 1, 50) &&
            finiteIn(payload.dimensionsMeters.height, 1.5, 20))) &&
        (payload.openAreaNote === undefined || strIn(payload.openAreaNote, 0, 240)) &&
        isAcousticsSystemChain(payload.chain)
      );
    case 'acoustics.deleteRoom':
      return hasOnlyKeys(payload, ['roomId']) && strIn(payload.roomId, 1, 128);
    case 'acoustics.setPathConfig':
      return (
        hasOnlyKeys(payload, [
          'roomId',
          'inputDeviceUid',
          'inputStreamIndex',
          'inputPhysicalChannel',
          'inputType',
          'referenceLoopbackChannel',
          'microphoneModel',
          'microphoneOrientation',
          'calibrationId',
          'hardwareGainNote',
          'phantom48vStatus',
          'phantom48vSource',
          'outputPathKind',
          'outputZoneId',
          'sampleRateHz',
          'referenceSpeaker',
        ]) &&
        strIn(payload.roomId, 1, 128) &&
        strIn(payload.inputDeviceUid, 1, 256) &&
        intIn(payload.inputStreamIndex, 0, 64) &&
        intIn(payload.inputPhysicalChannel, 0, 255) &&
        isOneOf(payload.inputType, ACOUSTICS_INPUT_TYPES) &&
        (payload.referenceLoopbackChannel === undefined ||
          payload.referenceLoopbackChannel === null ||
          intIn(payload.referenceLoopbackChannel, 0, 255)) &&
        strIn(payload.microphoneModel, 1, 160) &&
        isOneOf(payload.microphoneOrientation, ACOUSTICS_CAL_ORIENTATIONS) &&
        (payload.calibrationId === undefined || nullableStr(payload.calibrationId, 128)) &&
        (payload.hardwareGainNote === undefined || strIn(payload.hardwareGainNote, 0, 128)) &&
        isOneOf(payload.phantom48vStatus, ['on', 'off', 'not_applicable', 'unknown'] as const) &&
        isOneOf(payload.phantom48vSource, ACOUSTICS_CONFIRMATION_SOURCES) &&
        isOneOf(payload.outputPathKind, ACOUSTICS_OUTPUT_PATH_KINDS) &&
        strIn(payload.outputZoneId, 1, 256) &&
        intIn(payload.sampleRateHz, 44100, 192000) &&
        isOneOf(payload.referenceSpeaker, ['left', 'right'] as const)
      );
    case 'acoustics.importCalibrationText':
    case 'acoustics.importCalibrationFromMain':
      return (
        hasOnlyKeys(payload, ['displayName', 'rawText', 'directionOverride', 'orientationOverride']) &&
        strIn(payload.displayName, 1, 256) &&
        typeof payload.rawText === 'string' &&
        payload.rawText.length >= 4 &&
        payload.rawText.length <= 512_000 &&
        (payload.directionOverride === undefined || isOneOf(payload.directionOverride, ACOUSTICS_CAL_DIRECTIONS)) &&
        (payload.orientationOverride === undefined || isOneOf(payload.orientationOverride, ACOUSTICS_CAL_ORIENTATIONS))
      );
    case 'acoustics.confirmCalibrationDirection':
      return (
        hasOnlyKeys(payload, ['calId', 'direction', 'orientation']) &&
        strIn(payload.calId, 1, 128) &&
        isOneOf(payload.direction, ACOUSTICS_CAL_DIRECTIONS) &&
        (payload.orientation === undefined || isOneOf(payload.orientation, ACOUSTICS_CAL_ORIENTATIONS))
      );
    case 'acoustics.setManualSplOffset':
      return (
        hasOnlyKeys(payload, ['referenceSplDb', 'measuredRmsDbfs', 'weighting', 'integrationMs', 'sourceLabel']) &&
        finiteIn(payload.referenceSplDb, 30, 130) &&
        finiteIn(payload.measuredRmsDbfs, -120, 0) &&
        isOneOf(payload.weighting, ['Z', 'C', 'A'] as const) &&
        intIn(payload.integrationMs, 100, 60_000) &&
        strIn(payload.sourceLabel, 1, 160)
      );
    case 'acoustics.runFeedbackGuard':
      return (
        hasOnlyKeys(payload, ['directMonitorConfirmedOff', 'phantom48vConfirmed', 'syntheticMode']) &&
        typeof payload.directMonitorConfirmedOff === 'boolean' &&
        typeof payload.phantom48vConfirmed === 'boolean' &&
        (payload.syntheticMode === undefined ||
          isOneOf(payload.syntheticMode, ['clean', 'feedback_rising', 'overload'] as const))
      );
    case 'acoustics.runShortLevelTest':
      return (
        hasOnlyKeys(payload, ['levelDbfs', 'userConfirmedOnsite', 'syntheticMode']) &&
        isOneOf(payload.levelDbfs, ACOUSTICS_LEVEL_STEPS_DBFS) &&
        typeof payload.userConfirmedOnsite === 'boolean' &&
        (payload.syntheticMode === undefined ||
          isOneOf(payload.syntheticMode, ['clean', 'low_snr', 'clipping'] as const))
      );
    case 'acoustics.selectLevelStep':
      return hasOnlyKeys(payload, ['levelDbfs']) && isOneOf(payload.levelDbfs, ACOUSTICS_LEVEL_STEPS_DBFS);
    case 'acoustics.createPlan':
      return (
        hasOnlyKeys(payload, ['template', 'purpose', 'sweepTier', 'levelDbfs', 'sweetSpotLast']) &&
        isOneOf(payload.template, ACOUSTICS_PLAN_TEMPLATES) &&
        isOneOf(payload.purpose, ['measure_only', 'room_correction'] as const) &&
        isOneOf(payload.sweepTier, ACOUSTICS_SWEEP_TIERS) &&
        isOneOf(payload.levelDbfs, ACOUSTICS_LEVEL_STEPS_DBFS) &&
        (payload.sweetSpotLast === undefined || typeof payload.sweetSpotLast === 'boolean')
      );
    case 'acoustics.confirmPoint':
      return (
        hasOnlyKeys(payload, [
          'planId',
          'positionId',
          'commandId',
          'repositioned',
          'standMarkerNote',
          'keepRawCapture',
          'remoteDeviceId',
          'challengeNonce',
          'syntheticProfile',
        ]) &&
        strIn(payload.planId, 1, 128) &&
        strIn(payload.positionId, 1, 128) &&
        strIn(payload.commandId, 1, 128) &&
        (payload.repositioned === undefined || typeof payload.repositioned === 'boolean') &&
        (payload.standMarkerNote === undefined || strIn(payload.standMarkerNote, 0, 200)) &&
        (payload.keepRawCapture === undefined || typeof payload.keepRawCapture === 'boolean') &&
        (payload.remoteDeviceId === undefined || strIn(payload.remoteDeviceId, 1, 128)) &&
        (payload.challengeNonce === undefined || strIn(payload.challengeNonce, 1, 128)) &&
        (payload.syntheticProfile === undefined ||
          isOneOf(payload.syntheticProfile, ['clean_peak_52hz', 'flat_room', 'dropped_frame', 'clipping'] as const))
      );
    case 'acoustics.stop':
      return (
        hasOnlyKeys(payload, ['reason', 'onsiteConfirmedSilent', 'remoteDeviceId']) &&
        (payload.reason === undefined || strIn(payload.reason, 0, 240)) &&
        (payload.onsiteConfirmedSilent === undefined || typeof payload.onsiteConfirmedSilent === 'boolean') &&
        (payload.remoteDeviceId === undefined || strIn(payload.remoteDeviceId, 1, 128))
      );
    case 'acoustics.generateCandidate':
      return (
        hasOnlyKeys(payload, ['planId', 'strengthPercent', 'lockedBandsHz']) &&
        strIn(payload.planId, 1, 128) &&
        (payload.strengthPercent === undefined || finiteIn(payload.strengthPercent, 0, 100)) &&
        (payload.lockedBandsHz === undefined ||
          (Array.isArray(payload.lockedBandsHz) &&
            payload.lockedBandsHz.length <= 16 &&
            payload.lockedBandsHz.every(
              (pair) =>
                Array.isArray(pair) &&
                pair.length === 2 &&
                finiteIn(pair[0], 10, 20000) &&
                finiteIn(pair[1], 10, 20000) &&
                (pair[0] as number) < (pair[1] as number),
            )))
      );
    case 'acoustics.startAudition':
      return (
        hasOnlyKeys(payload, [
          'candidateId',
          'sourceTrackId',
          'sourceTrackTitle',
          'startSec',
          'durationSec',
          'userConfirmedLevel',
          'measuredUncorrectedLufs',
          'measuredCandidateLufs',
          'measuredUncorrectedTruePeakDbtp',
          'measuredCandidateTruePeakDbtp',
        ]) &&
        strIn(payload.candidateId, 1, 128) &&
        strIn(payload.sourceTrackId, 1, 256) &&
        strIn(payload.sourceTrackTitle, 1, 256) &&
        finiteIn(payload.startSec, 0, 36000) &&
        isOneOf(payload.durationSec, [15, 30, 60] as const) &&
        typeof payload.userConfirmedLevel === 'boolean' &&
        (payload.measuredUncorrectedLufs === undefined || finiteIn(payload.measuredUncorrectedLufs, -100, 12)) &&
        (payload.measuredCandidateLufs === undefined || finiteIn(payload.measuredCandidateLufs, -100, 12)) &&
        (payload.measuredUncorrectedTruePeakDbtp === undefined || finiteIn(payload.measuredUncorrectedTruePeakDbtp, -100, 12)) &&
        (payload.measuredCandidateTruePeakDbtp === undefined || finiteIn(payload.measuredCandidateTruePeakDbtp, -100, 12))
      );
    case 'acoustics.switchAuditionArm':
      return hasOnlyKeys(payload, ['arm']) && isOneOf(payload.arm, ACOUSTICS_AUDITION_ARMS);
    case 'acoustics.recordAuditionPreference':
      return (
        hasOnlyKeys(payload, ['preference', 'note']) &&
        isOneOf(payload.preference, ACOUSTICS_AUDITION_PREFERENCES) &&
        (payload.note === undefined || strIn(payload.note, 0, 500))
      );
    case 'acoustics.stopAudition':
      return hasOnlyKeys(payload, ['reason']) && (payload.reason === undefined || strIn(payload.reason, 0, 240));
    case 'acoustics.startReverification':
      return (
        hasOnlyKeys(payload, ['candidateId', 'scope', 'syntheticProfile']) &&
        strIn(payload.candidateId, 1, 128) &&
        isOneOf(payload.scope, ['sweet_spot', 'sweet_spot_plus_holdout', 'full_5pt'] as const) &&
        (payload.syntheticProfile === undefined ||
          isOneOf(payload.syntheticProfile, ['matched_improvement', 'mismatch_52hz', 'local_regression'] as const))
      );
    case 'acoustics.adoptBinding':
      return (
        hasOnlyKeys(payload, ['reportId', 'confirmBypassLegacyDsp']) &&
        strIn(payload.reportId, 1, 128) &&
        typeof payload.confirmBypassLegacyDsp === 'boolean'
      );
    case 'acoustics.bypassBinding':
      return (
        hasOnlyKeys(payload, ['bindingId', 'bypassed', 'reason', 'preserveCommonAttenuation']) &&
        strIn(payload.bindingId, 1, 128) &&
        typeof payload.bypassed === 'boolean' &&
        (payload.reason === undefined || strIn(payload.reason, 0, 240)) &&
        (payload.preserveCommonAttenuation === undefined || typeof payload.preserveCommonAttenuation === 'boolean')
      );
    case 'acoustics.restorePreviousBinding':
      return hasOnlyKeys(payload, ['outputZoneId']) && strIn(payload.outputZoneId, 1, 256);
    case 'acoustics.grantRemoteControl':
      return (
        hasOnlyKeys(payload, ['deviceId', 'deviceName', 'durationMinutes']) &&
        strIn(payload.deviceId, 1, 128) &&
        strIn(payload.deviceName, 1, 128) &&
        (payload.durationMinutes === undefined || intIn(payload.durationMinutes, 5, 60))
      );
    case 'acoustics.renewRemoteControl':
      return (
        hasOnlyKeys(payload, ['deviceId', 'generation']) &&
        (payload.deviceId === undefined || strIn(payload.deviceId, 1, 128)) &&
        intIn(payload.generation, 1, 1_000_000)
      );
    case 'acoustics.revokeRemoteControl':
      return hasOnlyKeys(payload, ['reason']) && (payload.reason === undefined || strIn(payload.reason, 0, 240));
    case 'acoustics.remoteChallengeAck':
      return (
        hasOnlyKeys(payload, ['deviceId', 'generation', 'challengeNonce', 'foregroundActive']) &&
        strIn(payload.deviceId, 1, 128) &&
        intIn(payload.generation, 1, 1_000_000) &&
        strIn(payload.challengeNonce, 1, 128) &&
        typeof payload.foregroundActive === 'boolean'
      );
    case 'acoustics.exportArtifactFromMain':
      return (
        hasOnlyKeys(payload, ['measurementId', 'format', 'targetDirectory', 'includeManifest']) &&
        strIn(payload.measurementId, 1, 128) &&
        isOneOf(payload.format, ACOUSTICS_EXPORT_FORMATS) &&
        (payload.targetDirectory === undefined || strIn(payload.targetDirectory, 1, 1024)) &&
        (payload.includeManifest === undefined || typeof payload.includeManifest === 'boolean')
      );
  }
}

export function isAcousticsSnapshot(value: unknown): value is AcousticsSnapshot {
  if (!rec(value)) return false;
  return (
    value.contractVersion === ACOUSTICS_CONTRACT_VERSION &&
    typeof value.engineAvailable === 'boolean' &&
    nullableStr(value.engineVersion, 64) &&
    nullableStr(value.sessionId, 128) &&
    intIn(value.sessionRevision, 0, Number.MAX_SAFE_INTEGER) &&
    isOneOf(value.sessionState, ACOUSTICS_SESSION_STATES) &&
    nullableStr(value.activeRoomId, 128) &&
    Array.isArray(value.rooms) &&
    Array.isArray(value.inputDevices) &&
    Array.isArray(value.calibrations) &&
    (value.activePath === null || rec(value.activePath)) &&
    (value.preflight === null || rec(value.preflight)) &&
    (value.activePlan === null || rec(value.activePlan)) &&
    (value.activePermit === null || rec(value.activePermit)) &&
    Array.isArray(value.captures) &&
    Array.isArray(value.analyses) &&
    Array.isArray(value.candidates) &&
    value.candidates.every(
      (c) =>
        rec(c) &&
        Array.isArray(c.leftBands) &&
        c.leftBands.every(isAudioPeqBand) &&
        Array.isArray(c.rightBands) &&
        c.rightBands.every(isAudioPeqBand) &&
        c.fixedLatencyFrames === 0,
    ) &&
    (value.audition === null || rec(value.audition)) &&
    Array.isArray(value.reverifications) &&
    Array.isArray(value.bindings) &&
    value.bindings.every((b) => rec(b) && isOneOf(b.verifiedScope, AUDIO_ROOM_CORRECTION_SCOPES)) &&
    rec(value.remoteControl) &&
    typeof value.remoteControl.active === 'boolean' &&
    (value.lastError === null || (rec(value.lastError) && isOneOf(value.lastError.code, ACOUSTICS_ERROR_CODES))) &&
    isOneOf(value.stopConfirmationStatus, [
      'idle',
      'sent_stopped',
      'renderer_reported',
      'onsite_confirmed',
      'unconfirmed',
    ] as const)
  );
}

export function isAcousticsOfflineDiagnosticsResult(value: unknown): value is AcousticsOfflineDiagnosticsResult {
  return (
    rec(value) &&
    typeof value.passed === 'boolean' &&
    strIn(value.engineVersion, 1, 64) &&
    Array.isArray(value.checks) &&
    value.checks.every(
      (c) =>
        rec(c) &&
        strIn(c.id, 1, 64) &&
        strIn(c.label, 1, 200) &&
        typeof c.passed === 'boolean' &&
        strIn(c.detail, 0, 512),
    ) &&
    strIn(value.ranAt, 1, 64)
  );
}

export function isAcousticsExportResult(value: unknown): value is AcousticsExportResult {
  return (
    rec(value) &&
    typeof value.exported === 'boolean' &&
    (value.cancelled === undefined || typeof value.cancelled === 'boolean') &&
    (value.outputDir === undefined || strIn(value.outputDir, 1, 1024)) &&
    (value.files === undefined || (Array.isArray(value.files) && value.files.every((f) => strIn(f, 1, 1024)))) &&
    (value.manifestSha256 === undefined || strIn(value.manifestSha256, 8, 128)) &&
    (value.error === undefined || strIn(value.error, 0, 512))
  );
}

export function isAcousticsCommandResult(command: AcousticsCommand, result: unknown): boolean {
  if (command === 'acoustics.runOfflineDiagnostics') {
    return isAcousticsOfflineDiagnosticsResult(result);
  }
  if (command === 'acoustics.exportArtifactFromMain') {
    return isAcousticsExportResult(result);
  }
  return isAcousticsSnapshot(result);
}
