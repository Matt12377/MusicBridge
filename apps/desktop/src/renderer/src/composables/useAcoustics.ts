import { computed, ref, shallowRef } from 'vue';
import {
  ACOUSTICS_CONTRACT_VERSION,
  type AcousticsAdoptBindingRequest,
  type AcousticsAuditionArm,
  type AcousticsAuditionPreference,
  type AcousticsBypassBindingRequest,
  type AcousticsCalDirection,
  type AcousticsCalOrientation,
  type AcousticsConfirmPointRequest,
  type AcousticsCreatePlanRequest,
  type AcousticsExportFormat,
  type AcousticsExportResult,
  type AcousticsGenerateCandidateRequest,
  type AcousticsGrantRemoteRequest,
  type AcousticsImportCalibrationTextRequest,
  type AcousticsLevelStepDbfs,
  type AcousticsOfflineDiagnosticsResult,
  type AcousticsRunFeedbackGuardRequest,
  type AcousticsRunShortLevelTestRequest,
  type AcousticsSaveRoomRequest,
  type AcousticsSetManualSplRequest,
  type AcousticsSetPathConfigRequest,
  type AcousticsSnapshot,
  type AcousticsStartAuditionRequest,
  type AcousticsStartReverificationRequest,
  type AcousticsStopRequest,
} from '@music-bridge/contracts';

function emptyAcousticsSnapshot(): AcousticsSnapshot {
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

const snapshot = shallowRef<AcousticsSnapshot>(emptyAcousticsSnapshot());
const loaded = ref(false);
const loading = ref(false);
const busyAction = ref<string | null>(null);
const errorMessage = ref('');
const statusMessage = ref('');
const diagnosticsResult = shallowRef<AcousticsOfflineDiagnosticsResult | null>(null);
const lastExportResult = shallowRef<AcousticsExportResult | null>(null);
let unsubscribeCoreEvents: (() => void) | null = null;

function ensureSubscribed(): void {
  if (unsubscribeCoreEvents !== null) return;
  if (typeof window === 'undefined' || typeof window.musicBridge?.onCoreEvent !== 'function') return;
  unsubscribeCoreEvents = window.musicBridge.onCoreEvent((event) => {
    if (event.event === 'core.ready') {
      if (window.musicBridgeAcoustics) {
        void loadState(true);
      }
      return;
    }
    if (event.event === 'acoustics.changed') {
      snapshot.value = event.payload.state;
      loaded.value = true;
    }
  });
}

async function loadState(force = false): Promise<void> {
  ensureSubscribed();
  if (typeof window === 'undefined' || !window.musicBridgeAcoustics) return;
  if (loaded.value && !force) return;
  loading.value = true;
  errorMessage.value = '';
  try {
    snapshot.value = await window.musicBridgeAcoustics.getAcousticsSnapshot();
    loaded.value = true;
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '读取听音室声学状态失败';
  } finally {
    loading.value = false;
  }
}

async function runAction<T>(
  actionName: string,
  fn: () => Promise<T>,
  onSuccess?: (result: T) => void,
): Promise<T | null> {
  if (typeof window === 'undefined' || !window.musicBridgeAcoustics) return null;
  busyAction.value = actionName;
  errorMessage.value = '';
  statusMessage.value = '';
  try {
    const res = await fn();
    onSuccess?.(res);
    return res;
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '声学操作失败';
    return null;
  } finally {
    if (busyAction.value === actionName) busyAction.value = null;
  }
}

export function useAcoustics() {
  ensureSubscribed();

  const available = computed(() => typeof window !== 'undefined' && Boolean(window.musicBridgeAcoustics));
  const activeRoom = computed(
    () => snapshot.value.rooms.find((r) => r.roomId === snapshot.value.activeRoomId) ?? snapshot.value.rooms[0] ?? null,
  );
  const latestAnalysis = computed(() =>
    snapshot.value.analyses.length > 0 ? snapshot.value.analyses[snapshot.value.analyses.length - 1]! : null,
  );
  const latestCandidate = computed(() =>
    snapshot.value.candidates.length > 0 ? snapshot.value.candidates[snapshot.value.candidates.length - 1]! : null,
  );
  const latestReverification = computed(() =>
    snapshot.value.reverifications.length > 0
      ? snapshot.value.reverifications[snapshot.value.reverifications.length - 1]!
      : null,
  );
  const activeBinding = computed(() => {
    const zoneId = snapshot.value.activePath?.outputZoneId;
    if (zoneId) {
      return snapshot.value.bindings.find((b) => b.outputZoneId === zoneId) ?? null;
    }
    return snapshot.value.bindings[snapshot.value.bindings.length - 1] ?? null;
  });
  const isMeasurementActive = computed(() =>
    [
      'preflight',
      'awaiting_confirm',
      'countdown_sync',
      'capturing',
      'analyzing',
      'auditioning',
      'reverifying',
      'stopping',
    ].includes(snapshot.value.sessionState),
  );

  return {
    available,
    snapshot,
    loaded,
    loading,
    busyAction,
    errorMessage,
    statusMessage,
    diagnosticsResult,
    lastExportResult,
    activeRoom,
    latestAnalysis,
    latestCandidate,
    latestReverification,
    activeBinding,
    isMeasurementActive,
    loadState,
    refreshInputDevices: () =>
      runAction('refresh-inputs', () => window.musicBridgeAcoustics!.refreshAcousticsInputDevices(), (s) => {
        snapshot.value = s;
        statusMessage.value = `已刷新声卡输入通道（发现 ${s.inputDevices.length} 台输入设备）。`;
      }),
    saveRoom: (request: AcousticsSaveRoomRequest) =>
      runAction('save-room', () => window.musicBridgeAcoustics!.saveAcousticsRoom(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已保存听音室与系统链路档案。';
      }),
    deleteRoom: (roomId: string) =>
      runAction('delete-room', () => window.musicBridgeAcoustics!.deleteAcousticsRoom(roomId), (s) => {
        snapshot.value = s;
      }),
    setPathConfig: (request: AcousticsSetPathConfigRequest) =>
      runAction('set-path', () => window.musicBridgeAcoustics!.setAcousticsPathConfig(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已锁定本次测量链路与麦克风配置。';
      }),
    pickCalibrationFile: () =>
      runAction('pick-cal', () => window.musicBridgeAcoustics!.pickAcousticsCalibrationFile(), (res) => {
        if (res.snapshot) {
          snapshot.value = res.snapshot;
          statusMessage.value = '已导入麦克风校准文件，请确认校准曲线方向（0°/90° 与测得响应/修正值）。';
        }
      }),
    importCalibrationText: (request: AcousticsImportCalibrationTextRequest) =>
      runAction('import-cal', () => window.musicBridgeAcoustics!.importAcousticsCalibrationText(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已导入校准文本。';
      }),
    confirmCalibrationDirection: (
      calId: string,
      direction: AcousticsCalDirection,
      orientation?: AcousticsCalOrientation,
    ) =>
      runAction(
        'confirm-cal',
        () => window.musicBridgeAcoustics!.confirmAcousticsCalibrationDirection(calId, direction, orientation),
        (s) => {
          snapshot.value = s;
          statusMessage.value = '已确认麦克风校准方向与指向角。';
        },
      ),
    setManualSplOffset: (request: AcousticsSetManualSplRequest) =>
      runAction('set-spl', () => window.musicBridgeAcoustics!.setAcousticsManualSplOffset(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已保存手动声压计 SPL 偏置参考。';
      }),
    runFeedbackGuard: (request: AcousticsRunFeedbackGuardRequest) =>
      runAction('feedback-guard', () => window.musicBridgeAcoustics!.runAcousticsFeedbackGuard(request), (s) => {
        snapshot.value = s;
        statusMessage.value = s.preflight?.feedbackGuardPassed
          ? '静音防啸叫自检通过：无直接监听环路或窄带自激。'
          : '防啸叫自检未通过，请关闭声卡直接监听后重试。';
      }),
    runShortLevelTest: (request: AcousticsRunShortLevelTestRequest) =>
      runAction('level-test', () => window.musicBridgeAcoustics!.runAcousticsShortLevelTest(request), (s) => {
        snapshot.value = s;
        statusMessage.value = `已完成 ${request.levelDbfs} dBFS 短电平试测。`;
      }),
    selectLevelStep: (levelDbfs: AcousticsLevelStepDbfs) =>
      runAction('select-level', () => window.musicBridgeAcoustics!.selectAcousticsLevelStep(levelDbfs), (s) => {
        snapshot.value = s;
      }),
    createPlan: (request: AcousticsCreatePlanRequest) =>
      runAction('create-plan', () => window.musicBridgeAcoustics!.createAcousticsPlan(request), (s) => {
        snapshot.value = s;
        statusMessage.value =
          request.template === 'five_point_default'
            ? '已创建 5 点单座深度测量计划（主听音位压轴留架，含 1 个封存独立验证点）。'
            : '已创建单点快速排查计划。';
      }),
    confirmPoint: (request: AcousticsConfirmPointRequest) =>
      runAction('confirm-point', () => window.musicBridgeAcoustics!.confirmAcousticsPoint(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已完成当前测点扫频采集与分析。';
      }),
    stop: (request?: AcousticsStopRequest) =>
      runAction('stop', () => window.musicBridgeAcoustics!.stopAcoustics(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已立即停止发声并释放测量会话。';
      }),
    generateCandidate: (request: AcousticsGenerateCandidateRequest) =>
      runAction('generate-candidate', () => window.musicBridgeAcoustics!.generateAcousticsCandidate(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已生成 B「原声保护」左右独立 64-bit PEQ 校正候选。';
      }),
    startAudition: (request: AcousticsStartAuditionRequest) =>
      runAction('start-audition', () => window.musicBridgeAcoustics!.startAcousticsAudition(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已进入同路径响度对齐 A/B 试听。';
      }),
    switchAuditionArm: (arm: AcousticsAuditionArm) =>
      runAction('switch-audition', () => window.musicBridgeAcoustics!.switchAcousticsAuditionArm(arm), (s) => {
        snapshot.value = s;
      }),
    recordAuditionPreference: (preference: AcousticsAuditionPreference, note?: string) =>
      runAction(
        'record-pref',
        () => window.musicBridgeAcoustics!.recordAcousticsAuditionPreference(preference, note),
        (s) => {
          snapshot.value = s;
          statusMessage.value = '已记录你的听感偏好。';
        },
      ),
    stopAudition: (reason?: string) =>
      runAction('stop-audition', () => window.musicBridgeAcoustics!.stopAcousticsAudition(reason), (s) => {
        snapshot.value = s;
        statusMessage.value = '已退出 A/B 试听并完整恢复原 DSP 配置。';
      }),
    startReverification: (request: AcousticsStartReverificationRequest) =>
      runAction(
        'reverify',
        () => window.musicBridgeAcoustics!.startAcousticsReverification(request),
        (s) => {
          snapshot.value = s;
          statusMessage.value = '已完成分层复测验证，请核对三曲线与逐峰残差表。';
        },
      ),
    adoptBinding: (request: AcousticsAdoptBindingRequest) =>
      runAction('adopt', () => window.musicBridgeAcoustics!.adoptAcousticsBinding(request), (s) => {
        snapshot.value = s;
        statusMessage.value = '已采用并绑定当前听音链的 64-bit 房间校正方案。';
      }),
    bypassBinding: (request: AcousticsBypassBindingRequest) =>
      runAction('bypass', () => window.musicBridgeAcoustics!.bypassAcousticsBinding(request), (s) => {
        snapshot.value = s;
        statusMessage.value = request.bypassed
          ? '已安全旁路房间校正（保持同等余量衰减，无音量突跳）。'
          : '已恢复启用已绑定的房间校正。';
      }),
    restorePreviousBinding: (outputZoneId: string) =>
      runAction(
        'restore-prev',
        () => window.musicBridgeAcoustics!.restorePreviousAcousticsBinding(outputZoneId),
        (s) => {
          snapshot.value = s;
          statusMessage.value = '已回退至上一版房间校正绑定。';
        },
      ),
    exportArtifact: (measurementId: string, format: AcousticsExportFormat) =>
      runAction(
        'export',
        () => window.musicBridgeAcoustics!.exportAcousticsArtifact(measurementId, format),
        (res) => {
          lastExportResult.value = res;
          if (res.exported) {
            statusMessage.value = `已导出声学数据至所选目录（含 SHA-256 校验清单）。`;
          }
        },
      ),
    grantRemoteControl: (request: AcousticsGrantRemoteRequest) =>
      runAction('grant-remote', () => window.musicBridgeAcoustics!.grantAcousticsRemoteControl(request), (s) => {
        snapshot.value = s;
        statusMessage.value = `已授权「${request.deviceName}」局域网遥控 30 分钟。`;
      }),
    renewRemoteControl: (generation: number, deviceId?: string) =>
      runAction(
        'renew-remote',
        () => window.musicBridgeAcoustics!.renewAcousticsRemoteControl(generation, deviceId),
        (s) => {
          snapshot.value = s;
          statusMessage.value = '已续期局域网遥控 30 分钟。';
        },
      ),
    revokeRemoteControl: (reason?: string) =>
      runAction('revoke-remote', () => window.musicBridgeAcoustics!.revokeAcousticsRemoteControl(reason), (s) => {
        snapshot.value = s;
        statusMessage.value = '已立即收回手机遥控授权。';
      }),
    runOfflineDiagnostics: () =>
      runAction(
        'diagnostics',
        () => window.musicBridgeAcoustics!.runAcousticsOfflineDiagnostics(),
        (res) => {
          diagnosticsResult.value = res;
          statusMessage.value = res.passed
            ? `离线 DSP 与声学自检全部通过（${res.checks.length}/${res.checks.length}，零发声）。`
            : '离线自检发现异常项，请查看下方明细。';
        },
      ),
  };
}
