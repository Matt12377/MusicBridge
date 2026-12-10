import { randomBytes } from 'node:crypto';
import type {
  AcousticsAdoptBindingRequest,
  AcousticsAnalysisResult,
  AcousticsAuditionArm,
  AcousticsAuditionPreference,
  AcousticsAuditionState,
  AcousticsBypassBindingRequest,
  AcousticsCalDirection,
  AcousticsCalOrientation,
  AcousticsCaptureRecord,
  AcousticsConfirmPointRequest,
  AcousticsCreatePlanRequest,
  AcousticsErrorCode,
  AcousticsExportArtifactRequest,
  AcousticsExportResult,
  AcousticsGenerateCandidateRequest,
  AcousticsGrantRemoteRequest,
  AcousticsImportCalibrationTextRequest,
  AcousticsInputDeviceInfo,
  AcousticsLevelStepDbfs,
  AcousticsMeasurementChannel,
  AcousticsMeasurementPlan,
  AcousticsOfflineDiagnosticsResult,
  AcousticsPathSnapshot,
  AcousticsPointPermitSummary,
  AcousticsPositionSpec,
  AcousticsPreflightReport,
  AcousticsRemoteChallengeAckRequest,
  AcousticsRemoteControlState,
  AcousticsRoomBinding,
  AcousticsRoomProfile,
  AcousticsRunFeedbackGuardRequest,
  AcousticsRunShortLevelTestRequest,
  AcousticsSaveRoomRequest,
  AcousticsSessionState,
  AcousticsSetManualSplRequest,
  AcousticsSetPathConfigRequest,
  AcousticsSnapshot,
  AcousticsStartAuditionRequest,
  AcousticsStartReverificationRequest,
  AcousticsStopRequest,
  AcousticsStructuredError,
  AcousticsSweepItemSpec,
  AudioDspConfig,
  AudioRoomCorrectionRuntimeConfig,
} from '@music-bridge/contracts';
import {
  ACOUSTICS_CONTRACT_VERSION,
  ACOUSTICS_LEVEL_STEPS_DBFS,
} from '@music-bridge/contracts';
import type { Logger } from '../shared/logger.js';
import { AcousticsEngineProcess } from './acoustics-engine-process.js';
import {
  buildSyntheticAnalysis,
  computeDownwardLoudnessMatch,
  encodeFloat32MonoWavTs,
  evaluateReverificationTs,
  parseCalibrationTextTs,
  sha256Text,
  solvePreserveOriginalCandidateTs,
} from './acoustics-math.js';
import { AcousticsMeasurementResourceServer } from './acoustics-resource-server.js';
import { AcousticsVault } from './acoustics-vault.js';

export interface AcousticsAudioEngineBridge {
  getConfig(): AudioDspConfig;
  applyRoomCorrectionRuntime(roomCorrection: AudioRoomCorrectionRuntimeConfig | undefined): void;
  restoreDspConfigSnapshot(config: AudioDspConfig): void;
  isRecordingLocked(): boolean;
  pauseOrdinaryPlaybackForAcoustics(): Promise<void>;
  /** 可选：基于真实节目音频测量试听前后积分响度与真峰值（AC05）。 */
  measureProgramLoudnessForAudition?: (params: {
    sourceTrackId: string;
    startSec: number;
    durationSec: number;
    candidateId: string;
    sampleRateHz: number;
  }) => {
    uncorrectedLufs: number;
    candidateLufs: number;
    uncorrectedTruePeakDbtp: number;
    candidateTruePeakDbtp: number;
  } | null;
}

export interface AcousticsCoordinatorOptions {
  binaryPath: string | null;
  dataDirectory: string;
  logger: Logger;
  audioBridge?: AcousticsAudioEngineBridge;
  onSnapshotChanged?: (snapshot: AcousticsSnapshot) => void;
  /** 仅离线单元测试用于验证下游绑定状态机，生产环境严禁开启（AC01）。 */
  allowSyntheticAdoptionForTests?: boolean;
}

const DEFAULT_5PT_COORDS: ReadonlyArray<{
  id: string;
  label: string;
  role: 'fitting' | 'holdout' | 'sweet_spot';
  xCm: number;
  yCm: number;
  zCm: number;
}> = [
  { id: 'pos-fl', label: '左前微高（拟合点 1）', role: 'fitting', xCm: -35, yCm: 30, zCm: 12 },
  { id: 'pos-fr', label: '右前微低（拟合点 2）', role: 'fitting', xCm: 35, yCm: 30, zCm: -10 },
  { id: 'pos-rear', label: '后方微高（拟合点 3）', role: 'fitting', xCm: 0, yCm: -35, zCm: 15 },
  { id: 'pos-holdout', label: '侧后微低（独立验证点）', role: 'holdout', xCm: 30, yCm: -25, zCm: -12 },
  // v0.4 §3.5: Sweet spot LAST so mic stand stays untouched in place for zero-reposition quick reverification!
  { id: 'pos-sweet', label: '皇帝位主听点（压轴原地留架）', role: 'sweet_spot', xCm: 0, yCm: 0, zCm: 0 },
];

export class AcousticsCoordinator {
  readonly vault: AcousticsVault;
  readonly engine: AcousticsEngineProcess;
  readonly resourceServer: AcousticsMeasurementResourceServer;

  private sessionId: string | null = null;
  private sessionRevision = 0;
  private sessionState: AcousticsSessionState = 'draft';
  private inputDevices: AcousticsInputDeviceInfo[] = [];
  private preflight: AcousticsPreflightReport | null = null;
  private activePlanId: string | null = null;
  private activePermit: AcousticsPointPermitSummary | null = null;
  private audition: AcousticsAuditionState | null = null;
  private preAuditionDspBackup: AudioDspConfig | null = null;
  private lastError: AcousticsStructuredError | null = null;
  private stopConfirmationStatus: AcousticsSnapshot['stopConfirmationStatus'] = 'idle';
  private stopGeneration = 0;
  private permitGeneration = 0;
  private readonly executedCommandIds = new Set<string>();

  private remoteControl: AcousticsRemoteControlState = {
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
  };
  private remoteExpiresAtMs = 0;

  constructor(private readonly options: AcousticsCoordinatorOptions) {
    this.vault = new AcousticsVault(options.dataDirectory);
    this.engine = new AcousticsEngineProcess(options.binaryPath, options.logger);
    this.resourceServer = new AcousticsMeasurementResourceServer();

    const state = this.vault.getState();
    if (state.plans.length > 0) {
      this.activePlanId = state.plans[state.plans.length - 1]!.planId;
    }
    // AC04: 启动时如发现上次崩溃残留的临时试听备份，立即安全回滚并清空持久化备份
    if (state.preAuditionDspBackup) {
      if (this.options.audioBridge) {
        this.restoreAuditionDspSafely(state.preAuditionDspBackup);
      }
      state.preAuditionDspBackup = null;
      this.vault.commit();
    }
  }

  /** AC02: 退出试听或急停恢复 DSP 时，绝不允许软件音量或前级增益向上跳升。 */
  private restoreAuditionDspSafely(backup: AudioDspConfig): void {
    if (!this.options.audioBridge) return;
    const current = this.options.audioBridge.getConfig();
    const safeConfig = structuredClone(backup);
    safeConfig.output.softwareVolumeDb = Math.min(
      backup.output.softwareVolumeDb,
      current.output.softwareVolumeDb,
    );
    safeConfig.convolution.preGainDb = Math.min(
      backup.convolution.preGainDb,
      current.convolution.preGainDb,
    );
    if (safeConfig.roomCorrection && current.roomCorrection) {
      safeConfig.roomCorrection = {
        ...safeConfig.roomCorrection,
        fixedHeadroomDb: Math.min(
          safeConfig.roomCorrection.fixedHeadroomDb,
          current.roomCorrection.fixedHeadroomDb,
        ),
      };
    }
    this.options.audioBridge.restoreDspConfigSnapshot(safeConfig);
  }

  private emitChanged(): void {
    this.sessionRevision += 1;
    this.options.onSnapshotChanged?.(this.getSnapshot());
  }

  private fail(
    code: AcousticsErrorCode,
    message: string,
    affectedScope: string,
    requiresOnsiteConfirm = false,
    allowedNextActions: string[] = ['检查现场后重新预检'],
    preservedItemIds: string[] = [],
  ): AcousticsSnapshot {
    this.lastError = {
      code,
      message,
      affectedScope,
      preservedItemIds,
      requiresOnsiteConfirm,
      allowedNextActions,
    };
    this.emitChanged();
    return this.getSnapshot();
  }

  private isPositionSealed(planId: string, positionId: string): boolean {
    const plan = this.vault.getState().plans.find((p) => p.planId === planId);
    const pos = plan?.positions.find((p) => p.positionId === positionId);
    return Boolean(pos && pos.role === 'holdout' && pos.sealed);
  }

  private computeRemoteRemainingSec(): number {
    if (!this.remoteControl.active || this.remoteExpiresAtMs <= 0) return 0;
    const rem = Math.max(0, Math.floor((this.remoteExpiresAtMs - Date.now()) / 1000));
    if (rem === 0) {
      this.remoteControl = {
        ...this.remoteControl,
        active: false,
        remainingSec: 0,
        keepScreenAwake: false,
        challengeNonce: null,
      };
      this.activePermit = null;
    }
    return rem;
  }

  /** Public projection strictly strips sealed holdout captures & analyses (J02). */
  getSnapshot(): AcousticsSnapshot {
    const st = this.vault.getState();
    const activePlan = this.activePlanId ? st.plans.find((p) => p.planId === this.activePlanId) ?? null : null;
    const remainingSec = this.computeRemoteRemainingSec();

    const visibleCaptures = st.captures.filter((c) => !this.isPositionSealed(c.planId, c.positionId));
    const visibleCaptureIds = new Set(visibleCaptures.map((c) => c.captureId));
    const visibleAnalyses = st.analyses.filter((a) => visibleCaptureIds.has(a.captureId));

    return {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      engineAvailable: this.engine.isAvailable(),
      engineVersion: this.engine.getVersion(),
      sessionId: this.sessionId,
      sessionRevision: this.sessionRevision,
      sessionState: this.sessionState,
      activeRoomId: st.activeRoomId,
      rooms: [...st.rooms],
      inputDevices: [...this.inputDevices],
      calibrations: [...st.calibrations],
      activePath: st.activePath,
      preflight: this.preflight,
      activePlan,
      activePermit: this.activePermit,
      captures: visibleCaptures,
      analyses: visibleAnalyses,
      candidates: [...st.candidates],
      audition: this.audition,
      reverifications: [...st.reverifications],
      bindings: [...st.bindings],
      remoteControl: { ...this.remoteControl, remainingSec },
      lastError: this.lastError,
      stopConfirmationStatus: this.stopConfirmationStatus,
    };
  }

  async refreshInputDevices(): Promise<AcousticsSnapshot> {
    this.inputDevices = await this.engine.listInputDevices();
    this.emitChanged();
    return this.getSnapshot();
  }

  saveRoom(request: AcousticsSaveRoomRequest): AcousticsSnapshot {
    const st = this.vault.getState();
    const now = new Date().toISOString();
    const existing = request.roomId ? st.rooms.find((r) => r.roomId === request.roomId) : undefined;
    const roomId = existing ? existing.roomId : `room-${sha256Text(`${request.name}:${now}`).slice(0, 10)}`;
    const nextRoom: AcousticsRoomProfile = {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      roomId,
      roomVersion: existing ? existing.roomVersion + 1 : 1,
      name: request.name.trim(),
      dimensionsMeters: request.dimensionsMeters ?? null,
      openAreaNote: request.openAreaNote ?? '',
      chain: request.chain,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    st.rooms = [...st.rooms.filter((r) => r.roomId !== roomId), nextRoom];
    st.activeRoomId = roomId;

    // Mark bindings for this room as needing recheck if chain changed (§6.5)
    if (existing && JSON.stringify(existing.chain) !== JSON.stringify(request.chain)) {
      for (const b of st.bindings) {
        if (b.roomId === roomId) {
          b.invalidatedReason = '房间或器材链路状态已更新，建议复测核验。';
        }
      }
      this.preflight = null;
      this.activePermit = null;
    }

    this.vault.commit();
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  deleteRoom(roomId: string): AcousticsSnapshot {
    const st = this.vault.getState();
    const activeBinding = st.bindings.find((b) => b.roomId === roomId && !b.bypassed);
    if (activeBinding) {
      this.bypassBinding({
        bindingId: activeBinding.bindingId,
        bypassed: true,
        reason: '所属房间已删除，安全解除绑定并保留衰减',
        preserveCommonAttenuation: true,
      });
    }
    st.rooms = st.rooms.filter((r) => r.roomId !== roomId);
    if (st.activeRoomId === roomId) {
      st.activeRoomId = st.rooms[0]?.roomId ?? null;
    }
    this.vault.commit();
    this.emitChanged();
    return this.getSnapshot();
  }

  setPathConfig(request: AcousticsSetPathConfigRequest): AcousticsSnapshot {
    const st = this.vault.getState();
    const room = st.rooms.find((r) => r.roomId === request.roomId);
    if (!room) {
      return this.fail('CHANNEL_MISMATCH', '所选听音室档案不存在。', 'path');
    }
    if (request.referenceLoopbackChannel !== undefined &&
        request.referenceLoopbackChannel !== null &&
        request.referenceLoopbackChannel === request.inputPhysicalChannel) {
      return this.fail('CHANNEL_MISMATCH', '回环参考通道不得与测量话筒通道相同。', 'path');
    }

    const inputDev = this.inputDevices.find((d) => d.uid === request.inputDeviceUid);
    const cal = request.calibrationId ? st.calibrations.find((c) => c.calId === request.calibrationId) ?? null : null;
    const clockDomain =
      request.outputPathKind === 'upnp_n200'
        ? 'independent_clock_network'
        : request.inputType === 'usb_mic'
          ? 'independent_clock_usb'
          : 'same_clock_duplex';

    const digestSrc = JSON.stringify({
      roomId: room.roomId,
      roomVersion: room.roomVersion,
      inputDeviceUid: request.inputDeviceUid,
      inputStreamIndex: request.inputStreamIndex,
      inputPhysicalChannel: request.inputPhysicalChannel,
      mappingVersion: inputDev?.mappingVersion ?? 'manual',
      inputType: request.inputType,
      referenceLoopbackChannel: request.referenceLoopbackChannel ?? null,
      calibrationDigest: cal?.sha256 ?? null,
      hardwareGainNote: request.hardwareGainNote ?? '',
      phantom48vStatus: request.phantom48vStatus,
      outputPathKind: request.outputPathKind,
      outputZoneId: request.outputZoneId,
      sampleRateHz: request.sampleRateHz,
      referenceSpeaker: request.referenceSpeaker,
      relState: room.chain.relState,
    });
    const pathDigest = `path-${sha256Text(digestSrc).slice(0, 16)}`;

    // Preserve SPL calibration ONLY if exact same input/channel/gain! (§8.2)
    const keepSpl =
      st.activePath &&
      st.activePath.inputDeviceUid === request.inputDeviceUid &&
      st.activePath.inputPhysicalChannel === request.inputPhysicalChannel &&
      st.activePath.hardwareGainNote === (request.hardwareGainNote ?? '')
        ? st.activePath.splCalibration
        : null;

    st.activePath = {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      snapshotId: `ps-${Date.now()}`,
      pathDigest,
      roomId: room.roomId,
      roomVersion: room.roomVersion,
      inputDeviceUid: request.inputDeviceUid,
      inputDeviceName: inputDev?.name ?? request.inputDeviceUid,
      inputStreamIndex: request.inputStreamIndex,
      inputPhysicalChannel: request.inputPhysicalChannel,
      inputMappingVersion: inputDev?.mappingVersion ?? 'manual',
      inputType: request.inputType,
      referenceLoopbackChannel: request.referenceLoopbackChannel ?? null,
      microphoneModel: request.microphoneModel,
      microphoneOrientation: request.microphoneOrientation,
      calibrationId: cal?.calId ?? null,
      calibrationDigest: cal?.sha256 ?? null,
      hardwareGainNote: request.hardwareGainNote ?? '',
      phantom48vStatus: request.phantom48vStatus,
      phantom48vSource: request.phantom48vSource,
      splCalibration: keepSpl,
      outputPathKind: request.outputPathKind,
      outputZoneId: request.outputZoneId,
      outputDeviceName: room.chain.outputDeviceLabel || request.outputZoneId,
      outputFirmware: null,
      clockDomain,
      sampleRateHz: request.sampleRateHz,
      referenceSpeaker: request.referenceSpeaker,
      chain: room.chain,
      capturedAt: new Date().toISOString(),
    };

    // AC03: 切换输出设备、采样率或房间档案版本后，任何不再匹配的已绑定日常校正自动旁路（保留安全衰减，绝不跳升音量）
    for (const binding of st.bindings) {
      if (binding.bypassed) continue;
      const mismatchZone = binding.outputZoneId !== st.activePath.outputZoneId;
      const mismatchRate = !binding.verifiedSampleRatesMeasured.includes(st.activePath.sampleRateHz);
      const mismatchRoom = binding.roomId !== st.activePath.roomId || binding.roomVersion !== st.activePath.roomVersion;
      if (mismatchZone || mismatchRate || mismatchRoom) {
        binding.bypassed = true;
        binding.bypassReason = '输出设备、采样率或房间档案已变更，已自动旁路待重新复测';
        binding.invalidatedReason = mismatchZone
          ? 'output_device_changed'
          : mismatchRate
            ? 'sample_rate_changed'
            : 'room_profile_changed';
        const boundCand = st.candidates.find((c) => c.candidateId === binding.candidateId);
        if (boundCand) {
          this.pushBindingToAudioEngine(binding, boundCand);
        }
      }
    }

    // Changing any hardware path condition immediately invalidates old preflight & permit! (§9.1)
    this.preflight = null;
    this.activePermit = null;
    this.sessionState = 'draft';
    this.lastError = null;
    this.vault.commit();
    this.emitChanged();
    return this.getSnapshot();
  }

  async importCalibrationText(request: AcousticsImportCalibrationTextRequest): Promise<AcousticsSnapshot> {
    const st = this.vault.getState();
    const nativeRes = await this.engine.parseCalibrationText(
      request.rawText,
      request.directionOverride,
      request.orientationOverride,
    );

    let profile;
    if (nativeRes) {
      if (!nativeRes.valid) {
        return this.fail('INVALID_CAL_FILE', nativeRes.error ?? '校准文件格式无效。', 'calibration');
      }
      profile = {
        calId: `cal-${nativeRes.sha256.slice(0, 12)}`,
        displayName: request.displayName,
        sha256: nativeRes.sha256,
        orientation: request.orientationOverride ?? nativeRes.orientation,
        direction: request.directionOverride ?? nativeRes.direction,
        directionConfirmedByUser: request.directionOverride !== undefined,
        hasPhaseData: nativeRes.hasPhaseData,
        minFreqHz: nativeRes.minFreqHz,
        maxFreqHz: nativeRes.maxFreqHz,
        pointCount: nativeRes.pointCount,
        sensitivityHeaderDb: nativeRes.sensitivityHeaderDb,
        sourceEncoding: nativeRes.sourceEncoding,
        headerPreview: nativeRes.headerPreview,
        points: nativeRes.points,
        importedAt: new Date().toISOString(),
      };
    } else {
      const parsed = parseCalibrationTextTs(
        request.displayName,
        request.rawText,
        request.directionOverride,
        request.orientationOverride,
      );
      if (!parsed.ok) {
        return this.fail('INVALID_CAL_FILE', parsed.error, 'calibration');
      }
      profile = parsed.profile;
    }

    this.vault.writeCalibrationCopy(profile.calId, request.rawText);
    st.calibrations = [...st.calibrations.filter((c) => c.calId !== profile.calId), profile];
    this.vault.commit();
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  confirmCalibrationDirection(
    calId: string,
    direction: AcousticsCalDirection,
    orientation?: AcousticsCalOrientation,
  ): AcousticsSnapshot {
    const st = this.vault.getState();
    const target = st.calibrations.find((c) => c.calId === calId);
    if (!target) {
      return this.fail('INVALID_CAL_FILE', '找不到指定的校准文件。', 'calibration');
    }
    target.direction = direction;
    if (orientation) target.orientation = orientation;
    target.directionConfirmedByUser = true;
    this.vault.commit();
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  setManualSplOffset(request: AcousticsSetManualSplRequest): AcousticsSnapshot {
    const st = this.vault.getState();
    if (!st.activePath) {
      return this.fail('CHANNEL_MISMATCH', '请先配置输入通道与系统路径再标定 SPL。', 'calibration');
    }
    st.activePath.splCalibration = {
      offsetDb: Number((request.referenceSplDb - request.measuredRmsDbfs).toFixed(2)),
      referenceSplDb: request.referenceSplDb,
      measuredRmsDbfs: request.measuredRmsDbfs,
      weighting: request.weighting,
      integrationMs: request.integrationMs,
      sourceLabel: request.sourceLabel,
      calibratedAt: new Date().toISOString(),
      verified: true,
    };
    this.vault.commit();
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §9.1.1 Feedback Guard & Gate B check (S04). */
  async runFeedbackGuard(request: AcousticsRunFeedbackGuardRequest): Promise<AcousticsSnapshot> {
    if (this.options.audioBridge?.isRecordingLocked()) {
      return this.fail('RECORDING_LOCKED', '磁带录音正在占用音频设备，拒绝启动声学预检。', 'preflight');
    }
    const pathSnap = this.vault.getState().activePath;
    if (!pathSnap) {
      return this.fail('CHANNEL_MISMATCH', '请先在第 1 步选定输入声卡物理通道与输出路径。', 'preflight');
    }

    // Strict Gate: unconfirmed direct monitoring MUST NEVER pass! (S04)
    if (!request.directMonitorConfirmedOff) {
      this.preflight = {
        contractVersion: ACOUSTICS_CONTRACT_VERSION,
        preflightId: `pf-${Date.now()}`,
        pathDigest: pathSnap.pathDigest,
        micPermissionGranted: true,
        directMonitorConfirmedOff: false,
        directMonitorConfirmSource: 'unconfirmed',
        phantom48vConfirmed: request.phantom48vConfirmed,
        feedbackGuardPassed: false,
        feedbackGuard: {
          silentDurationMs: 0,
          noiseFloorDbfs: -120,
          inputPeakDbfs: -120,
          maxNarrowbandRiseDb: 0,
          maxNeighborContrastDb: 0,
          consecutiveRisingWindows: 0,
          overloadSamples: 0,
          feedbackRiskDetected: false,
        },
        selectedLevelDbfs: -42,
        shortTestPassed: false,
        shortTestInputPeakDbfs: null,
        inputHeadroomDb: null,
        predictedNextLevelDbfs: null,
        predictedNextInputPeakDbfs: null,
        lowFreqSnr30To80Db: null,
        passed: false,
        failureCodes: ['DIRECT_MONITOR_UNCONFIRMED'],
        failureMessages: ['尚未确认关闭 TotalMix FX / Apogee Direct Monitor 硬件直通，禁止进入有声步骤。'],
        createdAt: new Date().toISOString(),
      };
      this.sessionState = 'preflight';
      return this.fail(
        'DIRECT_MONITOR_UNCONFIRMED',
        '请先在声卡混音器关闭测量麦直通监听，并勾选确认后再运行静音开麦检查。',
        'preflight',
        true,
      );
    }

    if (pathSnap.inputType === 'mic' && !request.phantom48vConfirmed) {
      return this.fail('CHANNEL_MISMATCH', '请确认 XLR 测量麦的 48V 幻象供电状态。', 'preflight');
    }

    await this.options.audioBridge?.pauseOrdinaryPlaybackForAcoustics();
    this.sessionId ??= `ac-sess-${Date.now()}`;
    this.sessionState = 'preflight';

    // AC01: 正式环境未接入真实麦克风输入采集帧时，禁止静默退回 syntheticMode='clean' 伪造防啸叫预检通过
    const mode = request.syntheticMode;
    if (!mode) {
      return this.fail(
        'REFERENCE_MISSING',
        '未检测到真实麦克风实时输入帧，无法完成静音开麦防啸叫检查；请连接已校准的测量麦克风后再运行预检。',
        'preflight',
        true,
        ['连接测量麦克风并刷新输入设备后重测'],
      );
    }
    const isFeedback = mode === 'feedback_rising';
    const isOverload = mode === 'overload';
    const fgPassed = !isFeedback && !isOverload;
    const failureCodes: AcousticsErrorCode[] = [];
    const failureMessages: string[] = [];
    if (isFeedback) {
      failureCodes.push('FEEDBACK_RISK');
      failureMessages.push('检测到窄带连续 3 个 100 ms 窗口上升 ≥ 9 dB（疑似硬件直通啸叫），已中止放行。');
    }
    if (isOverload) {
      failureCodes.push('INPUT_CLIPPING');
      failureMessages.push('静音开麦阶段检测到输入削波过载，请检查声卡增益与路由。');
    }

    this.preflight = {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      preflightId: `pf-${Date.now()}`,
      pathDigest: pathSnap.pathDigest,
      micPermissionGranted: true,
      directMonitorConfirmedOff: true,
      directMonitorConfirmSource: 'user_confirmed',
      phantom48vConfirmed: request.phantom48vConfirmed,
      feedbackGuardPassed: fgPassed,
      feedbackGuard: {
        silentDurationMs: 3000,
        noiseFloorDbfs: isOverload ? -4.2 : -68.5,
        inputPeakDbfs: isOverload ? -0.1 : isFeedback ? -14.0 : -56.0,
        maxNarrowbandRiseDb: isFeedback ? 18.4 : 1.1,
        maxNeighborContrastDb: isFeedback ? 22.5 : 3.2,
        consecutiveRisingWindows: isFeedback ? 4 : 0,
        overloadSamples: isOverload ? 16 : 0,
        feedbackRiskDetected: isFeedback || isOverload,
      },
      selectedLevelDbfs: -42,
      shortTestPassed: false,
      shortTestInputPeakDbfs: null,
      inputHeadroomDb: null,
      predictedNextLevelDbfs: -36,
      predictedNextInputPeakDbfs: null,
      lowFreqSnr30To80Db: null,
      passed: false, // Still needs manual short level test before full measurement!
      failureCodes,
      failureMessages,
      createdAt: new Date().toISOString(),
    };

    if (!fgPassed) {
      this.activePermit = null;
      return this.fail(
        failureCodes[0]!,
        failureMessages[0]!,
        'preflight',
        true,
        ['立即检查 LS28 静音与 TotalMix/Apogee 监听路由后重测'],
      );
    }

    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §9.1.2 Manual stepped level short test (S05). Never auto-bumps level! */
  runShortLevelTest(request: AcousticsRunShortLevelTestRequest): AcousticsSnapshot {
    if (this.options.audioBridge?.isRecordingLocked()) {
      return this.fail('RECORDING_LOCKED', '磁带录音占用设备中，拒绝发声。', 'preflight');
    }
    const pathSnap = this.vault.getState().activePath;
    if (!pathSnap || !this.preflight || this.preflight.pathDigest !== pathSnap.pathDigest || !this.preflight.feedbackGuardPassed) {
      return this.fail('DIRECT_MONITOR_UNCONFIRMED', '请先通过防啸叫静音开麦预检。', 'preflight', true);
    }
    if (!request.userConfirmedOnsite) {
      return this.fail('DIRECT_MONITOR_UNCONFIRMED', '发声前必须由本人确认 LS28 音量受控且现场有人值守。', 'preflight', true);
    }

    const curIdx = ACOUSTICS_LEVEL_STEPS_DBFS.indexOf(request.levelDbfs);
    const prevIdx = ACOUSTICS_LEVEL_STEPS_DBFS.indexOf(this.preflight.selectedLevelDbfs);
    // Forbid jumping more than 1 step upward without testing the intermediate step (§9.1.2)
    if (curIdx > prevIdx + 1) {
      return this.fail('INPUT_CLIPPING', '禁止跳档升高测试电平，请按阶梯逐档试测。', 'preflight');
    }

    const mode = request.syntheticMode;
    if (!mode) {
      // AC01: 未显式进入离线合成测试且无真实麦克风硬件采集帧时，严禁放行无麦短测
      return this.fail(
        'REFERENCE_MISSING',
        '未检测到真实麦克风输入采样帧，已阻止无麦短测通过；请连接并选定真实测量麦克风后再试测。',
        'preflight',
        true,
        ['连接测量麦克风并刷新输入设备后重试'],
      );
    }
    const simInputPeak =
      mode === 'clipping'
        ? -2.0
        : mode === 'low_snr'
          ? request.levelDbfs - 18
          : request.levelDbfs + 6.0; // Realistic preamp gain margin
    const snr30To80 = mode === 'low_snr' ? 14.5 : Math.max(12, simInputPeak - this.preflight.feedbackGuard.noiseFloorDbfs - 4.0);
    const nextStep = curIdx + 1 < ACOUSTICS_LEVEL_STEPS_DBFS.length ? ACOUSTICS_LEVEL_STEPS_DBFS[curIdx + 1]! : null;
    const predictedNextPeak = nextStep !== null ? simInputPeak + (nextStep - request.levelDbfs) : null;

    if (simInputPeak >= -6.0 || mode === 'clipping') {
      this.preflight = {
        ...this.preflight,
        selectedLevelDbfs: request.levelDbfs,
        shortTestPassed: false,
        shortTestInputPeakDbfs: simInputPeak,
        inputHeadroomDb: Number((-simInputPeak).toFixed(1)),
        predictedNextLevelDbfs: null,
        predictedNextInputPeakDbfs: null,
        lowFreqSnr30To80Db: Number(snr30To80.toFixed(1)),
        passed: false,
        failureCodes: ['INPUT_CLIPPING'],
        failureMessages: ['试测输入峰值触及 -6 dBFS 安全红线，已中止并禁止继续升档。'],
      };
      return this.fail('INPUT_CLIPPING', '试测输入接近满幅（≥ -6 dBFS），请降低声卡话放增益或改用更低测试档位。', 'preflight', true);
    }

    const lowSnr = snr30To80 < 20.0;
    const allowNext = nextStep !== null && predictedNextPeak !== null && predictedNextPeak <= -12.0;

    this.preflight = {
      ...this.preflight,
      selectedLevelDbfs: request.levelDbfs,
      shortTestPassed: true,
      shortTestInputPeakDbfs: Number(simInputPeak.toFixed(1)),
      inputHeadroomDb: Number((-simInputPeak).toFixed(1)),
      predictedNextLevelDbfs: allowNext ? nextStep : null,
      predictedNextInputPeakDbfs: predictedNextPeak !== null ? Number(predictedNextPeak.toFixed(1)) : null,
      lowFreqSnr30To80Db: Number(snr30To80.toFixed(1)),
      passed: !lowSnr,
      failureCodes: lowSnr ? ['LOW_SNR'] : [],
      failureMessages: lowSnr
        ? ['30–80 Hz 低频信噪比低于 20 dB（可手动升一档试测或改用 8 秒标准档，绝不自动加量）。']
        : [],
    };
    this.sessionState = this.preflight.passed ? 'awaiting_confirm' : 'preflight';
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  selectLevelStep(levelDbfs: AcousticsLevelStepDbfs): AcousticsSnapshot {
    if (!this.preflight) {
      return this.fail('DIRECT_MONITOR_UNCONFIRMED', '请先运行防啸叫预检。', 'preflight');
    }
    const curIdx = ACOUSTICS_LEVEL_STEPS_DBFS.indexOf(this.preflight.selectedLevelDbfs);
    const nextIdx = ACOUSTICS_LEVEL_STEPS_DBFS.indexOf(levelDbfs);
    if (nextIdx > curIdx + 1) {
      return this.fail('INPUT_CLIPPING', '禁止跳档升级测试电平。', 'preflight');
    }
    if (nextIdx > curIdx && this.preflight.predictedNextInputPeakDbfs !== null && this.preflight.predictedNextInputPeakDbfs > -12.0) {
      return this.fail('INPUT_CLIPPING', '预测下一档输入峰值将超过 -12 dBFS，已阻止升档。', 'preflight');
    }
    // Changing level step invalidates previous short test qualification until re-tested! (§9.1.2, S05)
    this.preflight = {
      ...this.preflight,
      selectedLevelDbfs: levelDbfs,
      shortTestPassed: false,
      passed: false,
    };
    this.activePermit = null;
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §3.5 Create single-point (5 items) or default 5-point (17 items, sweet spot LAST, 1 sealed holdout) plan. */
  createPlan(request: AcousticsCreatePlanRequest): AcousticsSnapshot {
    const st = this.vault.getState();
    const pathSnap = st.activePath;
    if (!pathSnap) {
      return this.fail('CHANNEL_MISMATCH', '请先配置房间和测量路径。', 'plan');
    }

    const planId = `plan-${Date.now()}`;
    const makeItems = (posId: string, isSweetSpot: boolean): AcousticsSweepItemSpec[] => {
      const seq: Array<{ ch: AcousticsMeasurementChannel; repeat: boolean }> = isSweetSpot
        ? [
            { ch: 'left', repeat: false },
            { ch: 'right', repeat: false },
            { ch: 'both_mono_sum', repeat: false },
            { ch: 'left', repeat: true },
            { ch: 'right', repeat: true },
          ]
        : [
            { ch: 'left', repeat: false },
            { ch: 'right', repeat: false },
            { ch: 'both_mono_sum', repeat: false },
          ];
      return seq.map((entry, idx) => ({
        itemId: `${posId}-item-${idx + 1}`,
        sequenceIndex: idx,
        positionId: posId,
        channel: entry.ch,
        referenceSpeaker: pathSnap.referenceSpeaker,
        sweepTier: request.sweepTier,
        levelDbfs: request.levelDbfs,
        isRepeatCheck: entry.repeat,
        status: 'pending',
        captureId: null,
        errorCode: null,
      }));
    };

    const positions: AcousticsPositionSpec[] =
      request.template === 'single_point'
        ? [
            {
              positionId: 'pos-sweet',
              label: '皇帝位主听点',
              orderIndex: 0,
              role: 'sweet_spot',
              xCm: 0,
              yCm: 0,
              zCm: 0,
              coordSource: 'user_confirmed',
              sealed: false,
              unsealedAt: null,
              repositioned: false,
              standMarkerNote: '',
              items: makeItems('pos-sweet', true),
            },
          ]
        : (request.sweetSpotLast === false
            ? [DEFAULT_5PT_COORDS[4]!, ...DEFAULT_5PT_COORDS.slice(0, 4)]
            : [...DEFAULT_5PT_COORDS]
          ).map((pt, idx) => ({
            positionId: pt.id,
            label: pt.label,
            orderIndex: idx,
            role: pt.role,
            xCm: pt.xCm,
            yCm: pt.yCm,
            zCm: pt.zCm,
            coordSource: 'user_confirmed',
            sealed: pt.role === 'holdout',
            unsealedAt: null,
            repositioned: false,
            standMarkerNote: '',
            items: makeItems(pt.id, pt.role === 'sweet_spot'),
          }));

    const now = new Date().toISOString();
    const plan: AcousticsMeasurementPlan = {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      planId,
      planVersion: 1,
      roomId: pathSnap.roomId,
      pathDigest: pathSnap.pathDigest,
      template: request.template,
      purpose: request.purpose,
      sweepTier: request.sweepTier,
      levelDbfs: request.levelDbfs,
      targetCandidateId: null,
      reverifyScope: null,
      positions,
      createdAt: now,
    };

    for (const pos of positions) {
      if (pos.role === 'holdout') {
        st.holdoutAuditLog.push({ planId, positionId: pos.positionId, event: 'sealed', at: now });
      }
    }

    st.plans.push(plan);
    this.activePlanId = planId;
    this.sessionState = this.preflight?.passed ? 'awaiting_confirm' : 'preflight';
    this.vault.commit();
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §9.1.3 One confirmation per position, atomic per-item execution (S06, R01, J01-J02). */
  async confirmPoint(request: AcousticsConfirmPointRequest): Promise<AcousticsSnapshot> {
    // R01 idempotency: duplicate commandId returns existing snapshot without re-firing!
    if (this.executedCommandIds.has(request.commandId)) {
      return this.getSnapshot();
    }
    if (this.options.audioBridge?.isRecordingLocked()) {
      return this.fail('RECORDING_LOCKED', '磁带录音正在占用硬件设备，拒绝启动测点发声。', 'capture');
    }

    // Remote authorization validation when triggered from iPhone (R01, R03, R04)
    if (request.remoteDeviceId) {
      const remSec = this.computeRemoteRemainingSec();
      if (!this.remoteControl.active || remSec <= 0 || this.remoteControl.authorizedDeviceId !== request.remoteDeviceId) {
        return this.fail('AUTH_EXPIRED', '手机遥控授权无效或已过期，请在 Mac 端重新开启授权。', 'remote');
      }
      if (!request.challengeNonce || request.challengeNonce !== this.remoteControl.challengeNonce) {
        return this.fail('PHONE_OFFLINE', '缺少本条测点的有效前台在线应答，已阻止发声。', 'remote');
      }
    }

    const st = this.vault.getState();
    const pathSnap = st.activePath;
    if (!pathSnap || !this.preflight || !this.preflight.passed || this.preflight.pathDigest !== pathSnap.pathDigest) {
      return this.fail('DIRECT_MONITOR_UNCONFIRMED', '当前路径尚未通过防啸叫与手动试测预检，禁止发声。', 'preflight', true);
    }

    const plan = st.plans.find((p) => p.planId === request.planId);
    const position = plan?.positions.find((p) => p.positionId === request.positionId);
    if (!plan || !position) {
      return this.fail('CHANNEL_MISMATCH', '指定的测量计划或测点不存在。', 'plan');
    }

    const pendingItems = position.items.filter((it) => it.status !== 'completed');
    if (pendingItems.length === 0) {
      return this.getSnapshot();
    }

    this.executedCommandIds.add(request.commandId);
    const myStopGen = this.stopGeneration;
    this.permitGeneration += 1;
    const checklistDigest = sha256Text(pendingItems.map((i) => `${i.itemId}:${i.channel}:${i.levelDbfs}`).join('|')).slice(0, 16);

    const editablePosition = position as {
      repositioned: boolean;
      standMarkerNote: string;
    };
    if (request.repositioned !== undefined) editablePosition.repositioned = request.repositioned;
    if (request.standMarkerNote !== undefined) editablePosition.standMarkerNote = request.standMarkerNote;

    this.activePermit = {
      permitGeneration: this.permitGeneration,
      positionId: position.positionId,
      checklistDigest,
      preflightDigest: this.preflight.preflightId,
      expiresAtIso: new Date(Date.now() + 5 * 60_000).toISOString(),
      currentItemId: pendingItems[0]!.itemId,
      completedCount: position.items.length - pendingItems.length,
      totalCount: position.items.length,
      stopGeneration: myStopGen,
    };
    this.sessionState = 'capturing';
    this.lastError = null;
    this.emitChanged();

    const syntheticProfile = request.syntheticProfile;
    if (!syntheticProfile) {
      // AC01: 正式采集严禁在无真实麦克风硬件输入帧时静默退回合成曲线并产出“有效”测量记录
      this.activePermit = null;
      this.sessionState = 'awaiting_confirm';
      this.executedCommandIds.delete(request.commandId);
      return this.fail(
        'REFERENCE_MISSING',
        '未检测到真实麦克风硬件采集帧，已阻止生成合成测量结果；请连接已校准的测量麦克风（如 APC460L + Apogee/UCX II）后进行实测。',
        'capture',
        true,
        ['连接并核验真实麦克风输入设备', '仅在实测硬件就绪后启动扫频采集'],
      );
    }
    const preservedIds: string[] = [];

    for (const item of pendingItems) {
      // Stop preempts ALL remaining items in the point (S02, S06)
      if (this.stopGeneration !== myStopGen) {
        (item as { status: AcousticsSweepItemSpec['status'] }).status = 'aborted';
        break;
      }

      if (this.activePermit) {
        this.activePermit = { ...this.activePermit, currentItemId: item.itemId };
      }
      (item as { status: AcousticsSweepItemSpec['status'] }).status = 'running';

      const captureId = `cap-${Date.now()}-${randomBytes(3).toString('hex')}`;
      const measurementId = `meas-${captureId.slice(4)}`;
      const irAssetId = `ir-${measurementId}`;

      // Check synthetic fault injection (dropped_frame / clipping)
      if (syntheticProfile === 'dropped_frame' || syntheticProfile === 'clipping') {
        const failCode: AcousticsErrorCode = syntheticProfile === 'clipping' ? 'INPUT_CLIPPING' : 'FRAME_DISCONTINUITY';
        const failedCap: AcousticsCaptureRecord = {
          contractVersion: ACOUSTICS_CONTRACT_VERSION,
          captureId,
          measurementId,
          planId: plan.planId,
          positionId: position.positionId,
          positionRole: position.role,
          itemId: item.itemId,
          pathDigest: pathSnap.pathDigest,
          purpose: 'baseline',
          candidateId: null,
          stimulusVersion: 'ess-v1',
          analysisReferenceDigest: sha256Text(`ref-${item.itemId}`),
          actualSentDigest: sha256Text(`sent-${item.itemId}`),
          sampleRateHz: pathSnap.sampleRateHz,
          bitDepth: 24,
          frameCount: pathSnap.sampleRateHz * (item.sweepTier === 'fast_4s' ? 8 : item.sweepTier === 'balanced_6s' ? 10 : 12),
          sweepTier: item.sweepTier,
          levelDbfs: item.levelDbfs,
          channel: item.channel,
          referenceSpeaker: item.referenceSpeaker,
          commonAttenuationDb: 0,
          clockDomain: pathSnap.clockDomain,
          clockDriftPpm: 0,
          compensationRatio: 1,
          headMarkerFrame: 36000,
          tailMarkerFrame: 360000,
          headMarkerCorr: 0.98,
          tailMarkerCorr: 0.98,
          missingFrames: syntheticProfile === 'dropped_frame' ? 8 : 0,
          overflowCount: 0,
          clippedSamples: syntheticProfile === 'clipping' ? 12 : 0,
          inputPeakDbfs: syntheticProfile === 'clipping' ? 0 : -14,
          noiseFloorDbfs: -68,
          lowFreqSnr30To80Db: 42,
          qualityGrade: 'invalid',
          failureCodes: [failCode],
          irAssetId: null,
          irAssetSha256: null,
          irZeroFrame: 6000,
          keepRawCapture: Boolean(request.keepRawCapture),
          capturedAt: new Date().toISOString(),
        };
        st.captures.push(failedCap);
        (item as { status: AcousticsSweepItemSpec['status']; captureId: string | null; errorCode: AcousticsErrorCode | null }).status = 'failed';
        (item as { captureId: string | null }).captureId = captureId;
        (item as { errorCode: AcousticsErrorCode | null }).errorCode = failCode;
        this.activePermit = null;
        this.sessionState = 'awaiting_confirm';
        this.vault.commit();
        return this.fail(
          failCode,
          failCode === 'INPUT_CLIPPING' ? '采集发生输入削波，该条目已判无效并封锁后续条目。' : '检测到中途丢帧，该条目已判无效并封锁后续条目。',
          item.itemId,
          false,
          ['仅补测该失效条目'],
          preservedIds,
        );
      }

      // Compute slight realistic spatial variation per position (so fitting points differ naturally)
      const jitter = position.role === 'sweet_spot' ? 0 : position.xCm < 0 ? -0.4 : 0.35;
      const { analysis, irSamples } = buildSyntheticAnalysis({
        measurementId,
        captureId,
        positionId: position.positionId,
        positionRole: position.role,
        channel: item.channel,
        sampleRateHz: pathSnap.sampleRateHz,
        irAssetDigest: '',
        profile: syntheticProfile === 'flat_room' ? 'flat_room' : 'clean_peak_52hz',
        calibrationDigest: pathSnap.calibrationDigest,
        splOffsetDb: pathSnap.splCalibration?.offsetDb ?? null,
        posJitterDb: jitter,
      });

      const irWavBytes = encodeFloat32MonoWavTs(irSamples, pathSnap.sampleRateHz);
      const writtenIr = this.vault.writeIrAssetFloat32Wav(irAssetId, irWavBytes);
      analysis.irAssetDigest = writtenIr.sha256;

      const cap: AcousticsCaptureRecord = {
        contractVersion: ACOUSTICS_CONTRACT_VERSION,
        captureId,
        measurementId,
        planId: plan.planId,
        positionId: position.positionId,
        positionRole: position.role,
        itemId: item.itemId,
        pathDigest: pathSnap.pathDigest,
        purpose: 'baseline',
        candidateId: null,
        stimulusVersion: 'ess-v1-synthetic',
        analysisReferenceDigest: sha256Text(`ref-${item.sweepTier}-${item.levelDbfs}`),
        actualSentDigest: sha256Text(`sent-${item.itemId}-${item.channel}`),
        sampleRateHz: pathSnap.sampleRateHz,
        bitDepth: 24,
        frameCount: pathSnap.sampleRateHz * (item.sweepTier === 'fast_4s' ? 8 : item.sweepTier === 'balanced_6s' ? 10 : 12),
        sweepTier: item.sweepTier,
        levelDbfs: item.levelDbfs,
        channel: item.channel,
        referenceSpeaker: item.referenceSpeaker,
        commonAttenuationDb: 0,
        clockDomain: pathSnap.clockDomain,
        clockDriftPpm: pathSnap.clockDomain === 'same_clock_duplex' ? 0.01 : 12.4,
        compensationRatio: pathSnap.clockDomain === 'same_clock_duplex' ? 1.0 : 1.0000124,
        headMarkerFrame: 36000,
        tailMarkerFrame: 360000,
        headMarkerCorr: 0.992,
        tailMarkerCorr: 0.991,
        missingFrames: 0,
        overflowCount: 0,
        clippedSamples: 0,
        inputPeakDbfs: item.levelDbfs + 6.0,
        noiseFloorDbfs: -68.5,
        lowFreqSnr30To80Db: 46.5,
        qualityGrade: 'valid',
        failureCodes: [],
        irAssetId: writtenIr.assetId,
        irAssetSha256: writtenIr.sha256,
        irZeroFrame: analysis.irZeroFrame,
        keepRawCapture: Boolean(request.keepRawCapture),
        isSynthetic: true,
        capturedAt: new Date().toISOString(),
      };

      st.captures.push(cap);
      st.analyses.push(analysis);
      (item as { status: AcousticsSweepItemSpec['status']; captureId: string | null }).status = 'completed';
      (item as { captureId: string | null }).captureId = captureId;
      preservedIds.push(item.itemId);
      if (this.activePermit) {
        this.activePermit = { ...this.activePermit, completedCount: this.activePermit.completedCount + 1 };
      }
    }

    // Rotate challenge nonce after point completion (R04: single-use per step)
    if (this.remoteControl.active) {
      this.remoteControl = {
        ...this.remoteControl,
        challengeNonce: randomBytes(12).toString('hex'),
      };
    }

    this.activePermit = null;
    this.sessionState = 'analyzing';
    this.vault.commit();
    this.emitChanged();
    return this.getSnapshot();
  }

  /** Highest-priority idempotent emergency stop (§9.1.3, S02, R01, AC02). */
  async stop(request: AcousticsStopRequest = {}): Promise<AcousticsSnapshot> {
    this.stopGeneration += 1;
    this.activePermit = null;
    this.resourceServer.revokeAll();
    this.sessionState = 'stopping';

    // AC02: 急停第一优先级必须先向输出端下发静音/暂停并等待停播回执，绝不静默跳过输出停止
    let pauseConfirmed = false;
    if (this.options.audioBridge) {
      try {
        await this.options.audioBridge.pauseOrdinaryPlaybackForAcoustics();
        pauseConfirmed = true;
      } catch {
        pauseConfirmed = false;
      }
    }

    // 停播后再安全退出试听并恢复 DSP（只保留更低/更保守的音量与前级增益，绝不跳升至 0 dB）
    if (this.audition?.active || this.preAuditionDspBackup) {
      this.stopAudition(request.reason ?? '用户触发急停');
    }

    this.sessionState = 'ended';
    if (request.onsiteConfirmedSilent) {
      this.stopConfirmationStatus = 'onsite_confirmed';
    } else if (this.options.audioBridge) {
      this.stopConfirmationStatus = pauseConfirmed ? 'renderer_reported' : 'unconfirmed';
      if (!pauseConfirmed) {
        this.lastError = {
          code: 'STOP_UNCONFIRMED',
          message: '输出端未能确认停播，请立即手动将前级静音或归零。',
          affectedScope: 'stop',
          preservedItemIds: [],
          requiresOnsiteConfirm: true,
          allowedNextActions: ['手动静音前级后确认现场已静音'],
        };
      }
    } else {
      this.stopConfirmationStatus = 'sent_stopped';
    }
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §5.2-5.4 Generate B「原声保护」L/R 64-bit PEQ candidate (strictly fitting points ONLY; J02). */
  generateCandidate(request: AcousticsGenerateCandidateRequest): AcousticsSnapshot {
    const st = this.vault.getState();
    const plan = st.plans.find((p) => p.planId === request.planId);
    if (!plan) {
      return this.fail('CHANNEL_MISMATCH', '找不到指定的测量计划。', 'solver');
    }

    const holdoutIds = plan.positions.filter((p) => p.role === 'holdout').map((p) => p.positionId);
    const planCaptures = st.captures.filter(
      (c) => c.planId === plan.planId && c.purpose === 'baseline' && c.qualityGrade === 'valid' && c.positionRole !== 'holdout',
    );
    const capIds = new Set(planCaptures.map((c) => c.captureId));
    const fittingAnalyses = st.analyses.filter((a) => capIds.has(a.captureId) && a.positionRole !== 'holdout');

    const hasSweetL = fittingAnalyses.some((a) => a.positionRole === 'sweet_spot' && a.channel === 'left');
    const hasSweetR = fittingAnalyses.some((a) => a.positionRole === 'sweet_spot' && a.channel === 'right');
    if (!hasSweetL || !hasSweetR) {
      return this.fail('CHANNEL_MISMATCH', '主听位缺少完整的左、右声道有效基线，请先补齐主听位测量。', 'solver');
    }

    const candidate = solvePreserveOriginalCandidateTs({
      roomId: plan.roomId,
      pathDigest: plan.pathDigest,
      planId: plan.planId,
      fittingAnalyses,
      holdoutPositionIdsExcluded: holdoutIds,
      strengthPercent: request.strengthPercent ?? 60,
      lockedBandsHz: request.lockedBandsHz ?? [],
      sampleRateHz: st.activePath?.sampleRateHz ?? 48000,
    });

    st.candidates = [...st.candidates.filter((c) => c.candidateId !== candidate.candidateId), candidate];
    this.sessionState = 'candidate_ready';
    this.lastError = null;
    this.vault.commit();
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §6.1-6.2 Temporary loudness-matched A/B audition (B01-B03). */
  startAudition(request: AcousticsStartAuditionRequest): AcousticsSnapshot {
    if (this.options.audioBridge?.isRecordingLocked()) {
      return this.fail('RECORDING_LOCKED', '磁带录音进行中，禁止进入声学试听。', 'audition');
    }
    if (!request.userConfirmedLevel) {
      return this.fail('DIRECT_MONITOR_UNCONFIRMED', '进入试听前须确认节目峰值与 LS28 音量安全。', 'audition', true);
    }
    const st = this.vault.getState();
    const cand = st.candidates.find((c) => c.candidateId === request.candidateId);
    if (!cand) {
      return this.fail('CANDIDATE_MISMATCH', '所选候选校正方案不存在。', 'audition');
    }

    // Save pre-audition DSP config BOTH in memory AND on disk (AC04) so crash/restart restores cleanly!
    if (this.options.audioBridge && !this.preAuditionDspBackup) {
      const backup = structuredClone(this.options.audioBridge.getConfig());
      this.preAuditionDspBackup = backup;
      st.preAuditionDspBackup = backup;
      this.vault.commit();
    }

    const sr = st.activePath?.sampleRateHz ?? 48000;
    // AC05: 仅在拿到真实节目实测积分响度与真峰值时才标为 loudnessMatched=true；缺失实测时采用保守安全衰减并诚实标注未实测匹配
    const directMeasured =
      typeof request.measuredUncorrectedLufs === 'number' &&
      typeof request.measuredCandidateLufs === 'number' &&
      typeof request.measuredUncorrectedTruePeakDbtp === 'number' &&
      typeof request.measuredCandidateTruePeakDbtp === 'number'
        ? {
            uncorrectedLufs: request.measuredUncorrectedLufs,
            candidateLufs: request.measuredCandidateLufs,
            uncorrectedTruePeakDbtp: request.measuredUncorrectedTruePeakDbtp,
            candidateTruePeakDbtp: request.measuredCandidateTruePeakDbtp,
          }
        : null;
    const bridgeMeasured =
      directMeasured ??
      this.options.audioBridge?.measureProgramLoudnessForAudition?.({
        sourceTrackId: request.sourceTrackId,
        startSec: request.startSec,
        durationSec: request.durationSec,
        candidateId: cand.candidateId,
        sampleRateHz: sr,
      }) ??
      null;

    const match = bridgeMeasured
      ? computeDownwardLoudnessMatch({
          uncorrectedLufs: bridgeMeasured.uncorrectedLufs,
          candidateLufs: bridgeMeasured.candidateLufs,
          uncorrectedTruePeakDbtp: bridgeMeasured.uncorrectedTruePeakDbtp,
          candidateTruePeakDbtp: bridgeMeasured.candidateTruePeakDbtp,
        })
      : {
          matchAttenuationUncorrectedDb: Math.min(0, cand.fixedHeadroomDb),
          matchAttenuationCandidateDb: 0,
          postTruePeakUncorrectedDbtp: -1.0,
          postTruePeakCandidateDbtp: -1.0,
          loudnessMatched: false,
          loudnessDifferenceLu: null,
        };

    const execDigest = cand.executionDigestsByRate[String(sr)] ?? Object.values(cand.executionDigestsByRate)[0] ?? '';
    this.audition = {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      auditionId: `aud-${Date.now()}`,
      active: true,
      candidateId: cand.candidateId,
      designDigest: cand.designDigest,
      outputZoneId: st.activePath?.outputZoneId ?? '',
      sourceTrackId: request.sourceTrackId,
      sourceTrackTitle: request.sourceTrackTitle,
      startSec: request.startSec,
      durationSec: request.durationSec,
      sampleRateHz: sr,
      executionDigest: execDigest,
      activeArm: 'uncorrected',
      switchState: 'estimated_active',
      integratedLufsUncorrected: bridgeMeasured ? bridgeMeasured.uncorrectedLufs : null,
      integratedLufsCandidate: bridgeMeasured ? bridgeMeasured.candidateLufs : null,
      matchAttenuationUncorrectedDb: match.matchAttenuationUncorrectedDb,
      matchAttenuationCandidateDb: match.matchAttenuationCandidateDb,
      truePeakUncorrectedDbtp: match.postTruePeakUncorrectedDbtp,
      truePeakCandidateDbtp: match.postTruePeakCandidateDbtp,
      loudnessMatched: match.loudnessMatched,
      loudnessDifferenceLu: match.loudnessDifferenceLu,
      preference: null,
      note: '',
      exitReason: null,
    };

    this.applyAuditionArmToEngine('uncorrected', cand);
    this.sessionState = 'auditioning';
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  private applyAuditionArmToEngine(arm: AcousticsAuditionArm, cand: AcousticsSnapshot['candidates'][number]): void {
    if (!this.options.audioBridge || !this.audition) return;
    const atten =
      arm === 'uncorrected'
        ? this.audition.matchAttenuationUncorrectedDb
        : this.audition.matchAttenuationCandidateDb + cand.fixedHeadroomDb;
    const runtimeOverlay: AudioRoomCorrectionRuntimeConfig = {
      enabled: true,
      bypassed: arm === 'uncorrected',
      bypassReason: arm === 'uncorrected' ? '无房间校正 · 已匹配节目响度' : null,
      mode: 'temporary_audition',
      bindingId: null,
      candidateId: cand.candidateId,
      designDigest: cand.designDigest,
      executionDigestsByRate: cand.executionDigestsByRate,
      fixedHeadroomDb: Math.max(-24, Math.min(0, atten)),
      leftBands: arm === 'candidate' ? cand.leftBands : [],
      rightBands: arm === 'candidate' ? cand.rightBands : [],
      verificationScope: 'none',
    };
    this.options.audioBridge.applyRoomCorrectionRuntime(runtimeOverlay);
  }

  switchAuditionArm(arm: AcousticsAuditionArm): AcousticsSnapshot {
    if (!this.audition || !this.audition.active) {
      return this.fail('CANDIDATE_MISMATCH', '当前未处于临时试听会话。', 'audition');
    }
    const cand = this.vault.getState().candidates.find((c) => c.candidateId === this.audition!.candidateId);
    if (!cand) {
      return this.fail('CANDIDATE_MISMATCH', '试听关联的候选方案缺失。', 'audition');
    }
    this.audition = { ...this.audition, activeArm: arm, switchState: 'estimated_active' };
    this.applyAuditionArmToEngine(arm, cand);
    this.emitChanged();
    return this.getSnapshot();
  }

  recordAuditionPreference(preference: AcousticsAuditionPreference, note?: string): AcousticsSnapshot {
    if (!this.audition) {
      return this.fail('CANDIDATE_MISMATCH', '当前无试听记录可保存偏好。', 'audition');
    }
    this.audition = {
      ...this.audition,
      preference,
      note: note ?? this.audition.note,
    };
    this.emitChanged();
    return this.getSnapshot();
  }

  stopAudition(reason = '用户退出临时试听'): AcousticsSnapshot {
    if (this.audition) {
      this.audition = { ...this.audition, active: false, switchState: 'idle', exitReason: reason };
    }
    const st = this.vault.getState();
    const backup = this.preAuditionDspBackup ?? st.preAuditionDspBackup ?? null;
    // AC02 + AC04: 恢复试听前 DSP（保留更低/更保守增益）并清除持久化备份
    if (this.options.audioBridge && backup) {
      this.restoreAuditionDspSafely(backup);
    }
    this.preAuditionDspBackup = null;
    if (st.preAuditionDspBackup) {
      st.preAuditionDspBackup = null;
      this.vault.commit();
    }
    if (this.sessionState === 'auditioning') {
      this.sessionState = 'candidate_ready';
    }
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §6.3-6.4 Stratified reverification (sweet_spot / sweet_spot_plus_holdout / full_5pt) + J02 unsealing! */
  startReverification(request: AcousticsStartReverificationRequest): AcousticsSnapshot {
    if (this.options.audioBridge?.isRecordingLocked()) {
      return this.fail('RECORDING_LOCKED', '磁带录音进行中，禁止启动复测。', 'reverify');
    }
    const st = this.vault.getState();
    const cand = st.candidates.find((c) => c.candidateId === request.candidateId);
    const plan = cand ? st.plans.find((p) => p.planId === cand.planId) : undefined;
    if (!cand || !plan) {
      return this.fail('CANDIDATE_MISMATCH', '待复测的候选方案或测量计划不存在。', 'reverify');
    }

    // Only unseal holdout when scope explicitly includes holdout (sweet_spot_plus_holdout or full_5pt) AFTER candidate is frozen!
    const unsealedHoldoutIds: string[] = [];
    const now = new Date().toISOString();
    if (request.scope === 'sweet_spot_plus_holdout' || request.scope === 'full_5pt') {
      for (const pos of plan.positions) {
        if (pos.role === 'holdout' && pos.sealed) {
          (pos as { sealed: boolean; unsealedAt: string | null }).sealed = false;
          (pos as { unsealedAt: string | null }).unsealedAt = now;
          st.holdoutAuditLog.push({
            planId: plan.planId,
            positionId: pos.positionId,
            event: 'unsealed',
            at: now,
            candidateId: cand.candidateId,
          });
          unsealedHoldoutIds.push(pos.positionId);
        } else if (pos.role === 'holdout') {
          unsealedHoldoutIds.push(pos.positionId);
        }
      }
    }

    const baseSweetL = st.analyses.find((a) => a.positionRole === 'sweet_spot' && a.channel === 'left' && cand.baselineCaptureIds.includes(a.captureId));
    const baseSweetR = st.analyses.find((a) => a.positionRole === 'sweet_spot' && a.channel === 'right' && cand.baselineCaptureIds.includes(a.captureId));
    const baseSweetSum = st.analyses.find((a) => a.positionRole === 'sweet_spot' && a.channel === 'both_mono_sum' && cand.baselineCaptureIds.includes(a.captureId)) ?? null;
    if (!baseSweetL || !baseSweetR) {
      return this.fail('STORAGE_INCOMPLETE', '主听位原始基线分析记录缺失，无法复测对比。', 'reverify');
    }

    const sr = st.activePath?.sampleRateHz ?? 48000;
    const revProfile = request.syntheticProfile;
    if (!revProfile) {
      // AC01: 无真实复测采集音频帧时，严禁静默退回合成改善曲线并生成可绑定报告
      return this.fail(
        'REFERENCE_MISSING',
        '未检测到真实复测采集音频帧，禁止在无麦状态下生成“可复现改善”报告；请连接真实测量麦克风完成现场复测。',
        'reverify',
        true,
        ['连接已校准的测量麦克风后重新执行现场复测'],
      );
    }
    const makeRev = (ch: AcousticsMeasurementChannel, role: 'sweet_spot' | 'holdout', posId: string) => {
      const capId = `revcap-${Date.now()}-${randomBytes(2).toString('hex')}`;
      const measId = `revmeas-${capId.slice(7)}`;
      const { analysis, irSamples } = buildSyntheticAnalysis({
        measurementId: measId,
        captureId: capId,
        positionId: posId,
        positionRole: role,
        channel: ch,
        sampleRateHz: sr,
        irAssetDigest: '',
        profile: revProfile,
        appliedBands: ch === 'right' ? cand.rightBands : cand.leftBands,
        fixedHeadroomDb: cand.fixedHeadroomDb,
        calibrationDigest: st.activePath?.calibrationDigest ?? null,
        splOffsetDb: st.activePath?.splCalibration?.offsetDb ?? null,
      });
      const written = this.vault.writeIrAssetFloat32Wav(`ir-${measId}`, encodeFloat32MonoWavTs(irSamples, sr));
      analysis.irAssetDigest = written.sha256;
      st.analyses.push(analysis);
      return analysis;
    };

    const revL = makeRev('left', 'sweet_spot', 'pos-sweet');
    const revR = makeRev('right', 'sweet_spot', 'pos-sweet');
    const revSum = makeRev('both_mono_sum', 'sweet_spot', 'pos-sweet');

    let holdoutBaseL: AcousticsAnalysisResult | null = null;
    let holdoutRevL: AcousticsAnalysisResult | null = null;
    if (unsealedHoldoutIds.length > 0) {
      const hid = unsealedHoldoutIds[0]!;
      holdoutBaseL = st.analyses.find((a) => a.positionId === hid && a.channel === 'left') ?? null;
      if (holdoutBaseL) {
        holdoutRevL = makeRev('left', 'holdout', hid);
      }
    }

    const report = evaluateReverificationTs({
      candidate: cand,
      scope: request.scope,
      sampleRateHz: sr,
      baselineLeft: baseSweetL,
      baselineRight: baseSweetR,
      baselineSum: baseSweetSum,
      reverifiedLeft: revL,
      reverifiedRight: revR,
      reverifiedSum: revSum,
      holdoutBaselineLeft: holdoutBaseL,
      holdoutReverifiedLeft: holdoutRevL,
      unsealedHoldoutIds,
      userPreference: this.audition?.candidateId === cand.candidateId ? this.audition.preference : null,
    });
    const taggedReport = { ...report, isSynthetic: true };

    st.reverifications.push(taggedReport);
    this.sessionState = 'reverifying';
    this.vault.commit();
    this.lastError =
      report.verdict === 'prediction_mismatch'
        ? {
            code: 'KEY_PEAK_FAILED',
            message: report.failureReasons[0] ?? '目标峰实测与预测不符。',
            affectedScope: request.scope,
            preservedItemIds: [],
            requiresOnsiteConfirm: false,
            allowedNextActions: ['核查执行版本与路径', '减轻校正强度重新求解'],
          }
        : null;
    this.emitChanged();
    return this.getSnapshot();
  }

  /** §6.5 Atomic Mac-only daily adoption binding (V05). Rejects failed or unverified reports! */
  adoptBinding(request: AcousticsAdoptBindingRequest): AcousticsSnapshot {
    if (!request.confirmBypassLegacyDsp) {
      return this.fail('CANDIDATE_MISMATCH', '采用房间校正前须确认旁路旧音色预设/卷积以避免双重滤波。', 'binding');
    }
    const st = this.vault.getState();
    const report = st.reverifications.find((r) => r.reportId === request.reportId);
    const cand = report ? st.candidates.find((c) => c.candidateId === report.candidateId) : undefined;
    const room = cand ? st.rooms.find((r) => r.roomId === cand.roomId) : undefined;
    const pathSnap = st.activePath;
    if (!report || !cand || !room || !pathSnap) {
      return this.fail('STORAGE_INCOMPLETE', '找不到对应的复测报告、方案或路径档案。', 'binding');
    }
    if (report.verdict !== 'reproducible_improvement') {
      return this.fail(
        'KEY_PEAK_FAILED',
        `复测结论为「${report.verdict}」，未达到长期采用门槛，禁止绑定到日常播放。`,
        'binding',
      );
    }

    // AC01: 严禁将离线合成/模拟测量或合成复测报告绑定到正式日常播放
    const baselineHasSynthetic = cand.baselineCaptureIds.some((cid) => {
      const cap = st.captures.find((c) => c.captureId === cid);
      return Boolean(cap?.isSynthetic || cap?.stimulusVersion.includes('synthetic'));
    });
    if ((report.isSynthetic || baselineHasSynthetic) && !this.options.allowSyntheticAdoptionForTests) {
      return this.fail(
        'KEY_PEAK_FAILED',
        '该复测报告包含合成或演示测量数据，严禁绑定到日常播放；请连接真实测量麦克风完成现场采集与复测。',
        'binding',
      );
    }

    // AC03: 强校验输出设备/路径摘要、房间档案版本、采样率与滤波器执行摘要完全一致，禁止跨设备/跨采样率套用旧报告
    if (pathSnap.roomId !== room.roomId || pathSnap.roomVersion !== room.roomVersion) {
      return this.fail(
        'CANDIDATE_MISMATCH',
        '当前听音室档案或版本已变更，与该复测报告不一致，禁止绑定旧报告。',
        'binding',
      );
    }
    if (cand.pathDigest !== pathSnap.pathDigest) {
      return this.fail(
        'CANDIDATE_MISMATCH',
        '当前输出设备或测量路径与候选方案不一致，禁止跨设备/跨链路采用旧报告。',
        'binding',
      );
    }
    if (report.sampleRateHz !== pathSnap.sampleRateHz) {
      return this.fail(
        'UNSUPPORTED_SAMPLE_RATE',
        `复测报告采样率（${report.sampleRateHz} Hz）与当前输出采样率（${pathSnap.sampleRateHz} Hz）不一致，禁止跨采样率绑定。`,
        'binding',
      );
    }
    const expectedExecDigest = cand.executionDigestsByRate[String(pathSnap.sampleRateHz)];
    if (report.designDigest !== cand.designDigest || !expectedExecDigest || report.executionDigest !== expectedExecDigest) {
      return this.fail(
        'CANDIDATE_MISMATCH',
        '复测报告的滤波器执行摘要与当前采样率不匹配，请重新复测后再绑定。',
        'binding',
      );
    }

    // Stop any temporary audition cleanly before committing daily binding
    if (this.audition?.active) {
      this.stopAudition('转为正式日常绑定');
    }

    const prevBinding = st.bindings.find((b) => b.outputZoneId === pathSnap.outputZoneId && !b.bypassed) ?? null;
    const binding: AcousticsRoomBinding = {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      bindingId: `bind-${Date.now()}`,
      roomId: room.roomId,
      roomVersion: room.roomVersion,
      outputZoneId: pathSnap.outputZoneId,
      outputDeviceName: pathSnap.outputDeviceName,
      candidateId: cand.candidateId,
      designDigest: cand.designDigest,
      executionDigestsByRate: cand.executionDigestsByRate,
      verifiedSampleRatesMeasured: [report.sampleRateHz],
      verifiedSampleRatesDigital: [...cand.verifiedSampleRatesHz],
      verifiedScope: report.scope,
      reverificationReportId: report.reportId,
      previousBindingId: prevBinding?.bindingId ?? null,
      bypassed: false,
      bypassReason: null,
      preservedCommonAttenuationDb: cand.fixedHeadroomDb,
      invalidatedReason: null,
      adoptedAt: new Date().toISOString(),
    };

    // Demote old active binding on same zone to bypassed history (preserved for instant rollback!)
    if (prevBinding) {
      prevBinding.bypassed = true;
      prevBinding.bypassReason = `已被新版本 ${binding.bindingId} 替代`;
    }
    st.bindings.push(binding);

    this.pushBindingToAudioEngine(binding, cand);
    this.sessionState = 'ended';
    this.vault.commit();
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  private pushBindingToAudioEngine(binding: AcousticsRoomBinding, cand: AcousticsSnapshot['candidates'][number]): void {
    if (!this.options.audioBridge) return;
    const runtime: AudioRoomCorrectionRuntimeConfig = {
      enabled: true,
      bypassed: binding.bypassed,
      bypassReason: binding.bypassReason,
      mode: 'bound_daily',
      bindingId: binding.bindingId,
      candidateId: cand.candidateId,
      designDigest: binding.designDigest,
      executionDigestsByRate: binding.executionDigestsByRate,
      fixedHeadroomDb: binding.preservedCommonAttenuationDb,
      leftBands: binding.bypassed ? [] : cand.leftBands,
      rightBands: binding.bypassed ? [] : cand.rightBands,
      verificationScope: binding.verifiedScope,
    };
    this.options.audioBridge.applyRoomCorrectionRuntime(runtime);
  }

  /** §6.5 Safe bypass: preserves common attenuation so bypassing NEVER jumps volume upward! */
  bypassBinding(request: AcousticsBypassBindingRequest): AcousticsSnapshot {
    const st = this.vault.getState();
    const binding = st.bindings.find((b) => b.bindingId === request.bindingId);
    const cand = binding ? st.candidates.find((c) => c.candidateId === binding.candidateId) : undefined;
    if (!binding || !cand) {
      return this.fail('STORAGE_INCOMPLETE', '找不到指定的房间校正绑定。', 'binding');
    }
    binding.bypassed = request.bypassed;
    binding.bypassReason = request.bypassed ? (request.reason ?? '用户暂时旁路（保留安全衰减）') : null;
    if (request.preserveCommonAttenuation === false && !request.bypassed) {
      binding.preservedCommonAttenuationDb = cand.fixedHeadroomDb;
    }
    this.pushBindingToAudioEngine(binding, cand);
    this.vault.commit();
    this.emitChanged();
    return this.getSnapshot();
  }

  restorePreviousBinding(outputZoneId: string): AcousticsSnapshot {
    const st = this.vault.getState();
    const current = st.bindings.find((b) => b.outputZoneId === outputZoneId && !b.bypassed);
    if (!current) {
      return this.fail('STORAGE_INCOMPLETE', '该输出端当前没有启用中的房间校正绑定。', 'binding');
    }
    current.bypassed = true;
    current.bypassReason = '已回退至上一版本';

    if (current.previousBindingId) {
      const prev = st.bindings.find((b) => b.bindingId === current.previousBindingId);
      const prevCand = prev ? st.candidates.find((c) => c.candidateId === prev.candidateId) : undefined;
      if (prev && prevCand) {
        prev.bypassed = false;
        prev.bypassReason = null;
        this.pushBindingToAudioEngine(prev, prevCand);
        this.vault.commit();
        this.emitChanged();
        return this.getSnapshot();
      }
    }

    // No previous binding: fall back to safe attenuated bypass (zero sudden volume jump!)
    const curCand = st.candidates.find((c) => c.candidateId === current.candidateId);
    if (curCand) this.pushBindingToAudioEngine(current, curCand);
    this.vault.commit();
    this.emitChanged();
    return this.getSnapshot();
  }

  exportArtifact(request: AcousticsExportArtifactRequest): AcousticsExportResult {
    const st = this.vault.getState();
    const analysis = st.analyses.find((a) => a.measurementId === request.measurementId);
    const capture = analysis ? st.captures.find((c) => c.captureId === analysis.captureId) : undefined;
    if (!analysis || !capture) {
      return { exported: false, error: '找不到指定的测量记录。' };
    }
    // J02 / D02: NEVER export sealed holdout data!
    if (this.isPositionSealed(capture.planId, capture.positionId)) {
      return { exported: false, error: '独立验证点尚未解封，禁止导出受封存数据。' };
    }
    return this.vault.exportMeasurementArtifact({
      analysis,
      capture,
      format: request.format,
      ...(request.targetDirectory !== undefined ? { targetDirectory: request.targetDirectory } : {}),
      ...(request.includeManifest !== undefined ? { includeManifest: request.includeManifest } : {}),
    });
  }

  // --- §9.3 iPhone LAN Remote Control (30 min explicit lease, explicit renew, per-item challenge) ---

  grantRemoteControl(request: AcousticsGrantRemoteRequest): AcousticsSnapshot {
    const minutes = Math.max(5, Math.min(60, request.durationMinutes ?? 30));
    this.remoteExpiresAtMs = Date.now() + minutes * 60_000;
    this.remoteControl = {
      active: true,
      authorizedDeviceId: request.deviceId,
      authorizedDeviceName: request.deviceName,
      generation: this.remoteControl.generation + 1,
      expiresAtIso: new Date(this.remoteExpiresAtMs).toISOString(),
      remainingSec: minutes * 60,
      challengeNonce: randomBytes(12).toString('hex'),
      keepScreenAwake: true,
      lastAckAtIso: new Date().toISOString(),
      shortDisconnectActive: false,
    };
    this.lastError = null;
    this.emitChanged();
    return this.getSnapshot();
  }

  renewRemoteControl(generation: number, deviceId?: string): AcousticsSnapshot {
    const remSec = this.computeRemoteRemainingSec();
    if (!this.remoteControl.active || remSec <= 0 || this.remoteControl.generation !== generation) {
      return this.fail('AUTH_EXPIRED', '控制授权已过期或代次不匹配，请在 Mac 端重新开启。', 'remote');
    }
    if (deviceId && this.remoteControl.authorizedDeviceId !== deviceId) {
      return this.fail('AUTH_EXPIRED', '非本轮授权设备，拒绝续期。', 'remote');
    }
    // Explicit renewal generates a new generation, invalidating old tokens, and NEVER starts playback! (R03)
    this.remoteExpiresAtMs = Date.now() + 30 * 60_000;
    this.remoteControl = {
      ...this.remoteControl,
      generation: this.remoteControl.generation + 1,
      expiresAtIso: new Date(this.remoteExpiresAtMs).toISOString(),
      remainingSec: 30 * 60,
      challengeNonce: randomBytes(12).toString('hex'),
      lastAckAtIso: new Date().toISOString(),
    };
    this.emitChanged();
    return this.getSnapshot();
  }

  async revokeRemoteControl(reason = 'Mac 主动撤销手机控制权'): Promise<AcousticsSnapshot> {
    this.remoteExpiresAtMs = 0;
    this.remoteControl = {
      ...this.remoteControl,
      active: false,
      remainingSec: 0,
      keepScreenAwake: false,
      challengeNonce: null,
    };
    return this.stop({ reason });
  }

  remoteChallengeAck(request: AcousticsRemoteChallengeAckRequest): AcousticsSnapshot {
    const remSec = this.computeRemoteRemainingSec();
    if (
      !this.remoteControl.active ||
      remSec <= 0 ||
      this.remoteControl.authorizedDeviceId !== request.deviceId ||
      this.remoteControl.generation !== request.generation ||
      this.remoteControl.challengeNonce !== request.challengeNonce
    ) {
      return this.fail('AUTH_EXPIRED', '手机在线挑战应答无效或已过期。', 'remote');
    }
    if (!request.foregroundActive) {
      // R02: phone went to background -> block next item while preserving any in-flight bounded sweep; stop audition!
      this.remoteControl = { ...this.remoteControl, shortDisconnectActive: true };
      if (this.audition?.active) {
        this.stopAudition('手机退至后台，试听已安全暂停');
      }
      this.emitChanged();
      return this.getSnapshot();
    }
    this.remoteControl = {
      ...this.remoteControl,
      shortDisconnectActive: false,
      lastAckAtIso: new Date().toISOString(),
    };
    this.emitChanged();
    return this.getSnapshot();
  }

  async runOfflineDiagnostics(): Promise<AcousticsOfflineDiagnosticsResult> {
    const nativeDiag = await this.engine.runSelfTest();
    if (nativeDiag) return nativeDiag;
    return {
      passed: false,
      engineVersion: 'unavailable',
      checks: [
        {
          id: 'ENGINE',
          label: '原生声学测量二进制检测',
          passed: false,
          detail: 'mousa-acoustics-engine 二进制未找到，请先执行 build-acoustics-engine.mjs',
        },
      ],
      ranAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    await this.stop({ reason: '应用退出' });
    await this.resourceServer.stop();
  }
}
