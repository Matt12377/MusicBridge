import {
  ACOUSTICS_EXPORT_FORMATS,
  isAcousticsCommandPayload,
  type AcousticsExportResult,
  type AcousticsOfflineDiagnosticsResult,
  type AcousticsPublicApi,
  type AcousticsSnapshot,
} from '@music-bridge/contracts';

export function createAcousticsClient(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
): AcousticsPublicApi {
  return {
    getAcousticsSnapshot: () => invoke('acoustics:get-state') as Promise<AcousticsSnapshot>,
    refreshAcousticsInputDevices: () => invoke('acoustics:refresh-input-devices') as Promise<AcousticsSnapshot>,
    saveAcousticsRoom: (request) => {
      if (!isAcousticsCommandPayload('acoustics.saveRoom', request)) {
        throw new Error('听音室档案参数无效。');
      }
      return invoke('acoustics:save-room', request) as Promise<AcousticsSnapshot>;
    },
    deleteAcousticsRoom: (roomId) => {
      if (typeof roomId !== 'string' || roomId.length < 1 || roomId.length > 128) {
        throw new Error('听音室编号无效。');
      }
      return invoke('acoustics:delete-room', roomId) as Promise<AcousticsSnapshot>;
    },
    setAcousticsPathConfig: (request) => {
      if (!isAcousticsCommandPayload('acoustics.setPathConfig', request)) {
        throw new Error('测量链路参数无效。');
      }
      return invoke('acoustics:set-path-config', request) as Promise<AcousticsSnapshot>;
    },
    pickAcousticsCalibrationFile: () =>
      invoke('acoustics:pick-calibration-file') as Promise<{
        imported: boolean;
        cancelled?: boolean;
        snapshot?: AcousticsSnapshot;
        error?: string;
      }>,
    importAcousticsCalibrationText: (request) => {
      if (!isAcousticsCommandPayload('acoustics.importCalibrationText', request)) {
        throw new Error('校准文本格式无效。');
      }
      return invoke('acoustics:import-calibration-text', request) as Promise<AcousticsSnapshot>;
    },
    confirmAcousticsCalibrationDirection: (calId, direction, orientation) => {
      const payload = orientation === undefined ? { calId, direction } : { calId, direction, orientation };
      if (!isAcousticsCommandPayload('acoustics.confirmCalibrationDirection', payload)) {
        throw new Error('校准方向参数无效。');
      }
      return invoke('acoustics:confirm-calibration-direction', payload) as Promise<AcousticsSnapshot>;
    },
    setAcousticsManualSplOffset: (request) => {
      if (!isAcousticsCommandPayload('acoustics.setManualSplOffset', request)) {
        throw new Error('手动 SPL 偏置参数无效。');
      }
      return invoke('acoustics:set-manual-spl', request) as Promise<AcousticsSnapshot>;
    },
    runAcousticsFeedbackGuard: (request) => {
      if (!isAcousticsCommandPayload('acoustics.runFeedbackGuard', request)) {
        throw new Error('防啸叫检查参数无效。');
      }
      return invoke('acoustics:run-feedback-guard', request) as Promise<AcousticsSnapshot>;
    },
    runAcousticsShortLevelTest: (request) => {
      if (!isAcousticsCommandPayload('acoustics.runShortLevelTest', request)) {
        throw new Error('短电平试测参数无效。');
      }
      return invoke('acoustics:run-short-level-test', request) as Promise<AcousticsSnapshot>;
    },
    selectAcousticsLevelStep: (levelDbfs) => {
      if (!isAcousticsCommandPayload('acoustics.selectLevelStep', { levelDbfs })) {
        throw new Error('电平档位无效。');
      }
      return invoke('acoustics:select-level-step', levelDbfs) as Promise<AcousticsSnapshot>;
    },
    createAcousticsPlan: (request) => {
      if (!isAcousticsCommandPayload('acoustics.createPlan', request)) {
        throw new Error('测量计划参数无效。');
      }
      return invoke('acoustics:create-plan', request) as Promise<AcousticsSnapshot>;
    },
    confirmAcousticsPoint: (request) => {
      if (!isAcousticsCommandPayload('acoustics.confirmPoint', request)) {
        throw new Error('测点确认参数无效。');
      }
      return invoke('acoustics:confirm-point', request) as Promise<AcousticsSnapshot>;
    },
    stopAcoustics: (request) => {
      const normalized = request ?? {};
      if (!isAcousticsCommandPayload('acoustics.stop', normalized)) {
        throw new Error('停止测量参数无效。');
      }
      return invoke('acoustics:stop', normalized) as Promise<AcousticsSnapshot>;
    },
    generateAcousticsCandidate: (request) => {
      if (!isAcousticsCommandPayload('acoustics.generateCandidate', request)) {
        throw new Error('校正方案生成参数无效。');
      }
      return invoke('acoustics:generate-candidate', request) as Promise<AcousticsSnapshot>;
    },
    startAcousticsAudition: (request) => {
      if (!isAcousticsCommandPayload('acoustics.startAudition', request)) {
        throw new Error('A/B 试听参数无效。');
      }
      return invoke('acoustics:start-audition', request) as Promise<AcousticsSnapshot>;
    },
    switchAcousticsAuditionArm: (arm) => {
      if (!isAcousticsCommandPayload('acoustics.switchAuditionArm', { arm })) {
        throw new Error('A/B 通道无效。');
      }
      return invoke('acoustics:switch-audition-arm', arm) as Promise<AcousticsSnapshot>;
    },
    recordAcousticsAuditionPreference: (preference, note) => {
      const payload = note === undefined ? { preference } : { preference, note };
      if (!isAcousticsCommandPayload('acoustics.recordAuditionPreference', payload)) {
        throw new Error('偏好记录参数无效。');
      }
      return invoke('acoustics:record-audition-preference', payload) as Promise<AcousticsSnapshot>;
    },
    stopAcousticsAudition: (reason) => invoke('acoustics:stop-audition', reason) as Promise<AcousticsSnapshot>,
    startAcousticsReverification: (request) => {
      if (!isAcousticsCommandPayload('acoustics.startReverification', request)) {
        throw new Error('复测验证参数无效。');
      }
      return invoke('acoustics:start-reverification', request) as Promise<AcousticsSnapshot>;
    },
    adoptAcousticsBinding: (request) => {
      if (!isAcousticsCommandPayload('acoustics.adoptBinding', request)) {
        throw new Error('采用房间校正参数无效。');
      }
      return invoke('acoustics:adopt-binding', request) as Promise<AcousticsSnapshot>;
    },
    bypassAcousticsBinding: (request) => {
      if (!isAcousticsCommandPayload('acoustics.bypassBinding', request)) {
        throw new Error('房间校正旁路参数无效。');
      }
      return invoke('acoustics:bypass-binding', request) as Promise<AcousticsSnapshot>;
    },
    restorePreviousAcousticsBinding: (outputZoneId) => {
      if (typeof outputZoneId !== 'string' || outputZoneId.length < 1 || outputZoneId.length > 256) {
        throw new Error('输出区域标识无效。');
      }
      return invoke('acoustics:restore-previous-binding', outputZoneId) as Promise<AcousticsSnapshot>;
    },
    exportAcousticsArtifact: (measurementId, format) => {
      if (
        typeof measurementId !== 'string' ||
        measurementId.length < 1 ||
        measurementId.length > 128 ||
        !(ACOUSTICS_EXPORT_FORMATS as readonly string[]).includes(format)
      ) {
        throw new Error('声学结果导出参数无效。');
      }
      return invoke('acoustics:export-artifact', measurementId, format) as Promise<AcousticsExportResult>;
    },
    grantAcousticsRemoteControl: (request) => {
      if (!isAcousticsCommandPayload('acoustics.grantRemoteControl', request)) {
        throw new Error('手机遥控授权参数无效。');
      }
      return invoke('acoustics:grant-remote-control', request) as Promise<AcousticsSnapshot>;
    },
    renewAcousticsRemoteControl: (generation, deviceId) => {
      const payload = deviceId === undefined ? { generation } : { generation, deviceId };
      if (!isAcousticsCommandPayload('acoustics.renewRemoteControl', payload)) {
        throw new Error('手机遥控续期参数无效。');
      }
      return invoke('acoustics:renew-remote-control', payload) as Promise<AcousticsSnapshot>;
    },
    revokeAcousticsRemoteControl: (reason) =>
      invoke('acoustics:revoke-remote-control', reason) as Promise<AcousticsSnapshot>,
    runAcousticsOfflineDiagnostics: () =>
      invoke('acoustics:run-offline-diagnostics') as Promise<AcousticsOfflineDiagnosticsResult>,
  };
}
