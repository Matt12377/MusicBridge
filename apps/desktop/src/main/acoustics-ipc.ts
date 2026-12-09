import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  ACOUSTICS_EXPORT_FORMATS,
  isAcousticsCommandPayload,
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
  type IpcCommand,
  type IpcCommandPayloads,
  type IpcCommandResults,
  type IpcInternalCommand,
  type IpcInternalCommandResults,
} from '@music-bridge/contracts';

const MAX_CALIBRATION_BYTES = 512 * 1024; // 512 KiB max for .cal/.txt/.csv calibration files

export interface AcousticsSupervisorPort {
  request<C extends IpcCommand>(command: C, payload: IpcCommandPayloads[C]): Promise<IpcCommandResults[C]>;
  requestInternal<C extends IpcInternalCommand>(
    command: C,
    payload: IpcCommandPayloads[C],
  ): Promise<IpcInternalCommandResults[C]>;
}

export type AcousticsMicPermissionStatus =
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'not-determined'
  | 'unknown';

export interface InstallAcousticsHandlersOptions<TEvent> {
  handle: (channel: string, listener: (event: TEvent, ...args: unknown[]) => unknown) => void;
  invokeCore: <T>(event: TEvent, action: () => Promise<T>) => Promise<T>;
  requireTrusted: (event: TEvent) => unknown;
  fail: (code: 'INVALID_IPC_REQUEST' | 'NOT_READY' | 'INTERNAL_ERROR', message: string) => never;
  supervisor: AcousticsSupervisorPort;
  pickCalibrationDialog: (event: TEvent) => Promise<{ canceled: boolean; filePaths: string[] }>;
  pickExportDirectoryDialog: (event: TEvent) => Promise<{ canceled: boolean; filePaths: string[] }>;
  ensureMicrophoneAccess?: () => Promise<AcousticsMicPermissionStatus>;
}

function isValidShortId(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLen && !value.includes('\0');
}

function decodeCalibrationBytes(bytes: Uint8Array): string {
  // Strip UTF-8 BOM if present, decode strict UTF-8 first, fallback to GB18030 for Chinese vendor .cal files (e.g. APC460L).
  const slice =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(slice);
  } catch {
    try {
      return new TextDecoder('gb18030', { fatal: false }).decode(slice);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(slice);
    }
  }
}

export function installAcousticsHandlers<TEvent>(options: InstallAcousticsHandlersOptions<TEvent>): void {
  const {
    handle,
    invokeCore,
    requireTrusted,
    fail,
    supervisor,
    pickCalibrationDialog,
    pickExportDirectoryDialog,
    ensureMicrophoneAccess,
  } = options;

  handle('acoustics:get-state', (event) =>
    invokeCore(event, () => supervisor.request('acoustics.getSnapshot', {})),
  );

  handle('acoustics:refresh-input-devices', (event) =>
    invokeCore(event, async () => {
      // Request macOS microphone permission ONLY when user actively enters mic/input check (§3.2).
      if (ensureMicrophoneAccess) {
        await ensureMicrophoneAccess().catch(() => 'unknown' as const);
      }
      return supervisor.request('acoustics.refreshInputDevices', {});
    }),
  );

  handle('acoustics:save-room', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.saveRoom', request)) {
        return fail('INVALID_IPC_REQUEST', '听音室档案参数无效。');
      }
      return supervisor.request('acoustics.saveRoom', request as AcousticsSaveRoomRequest);
    }),
  );

  handle('acoustics:delete-room', (event, roomId: unknown) =>
    invokeCore(event, () => {
      if (!isValidShortId(roomId, 128)) {
        return fail('INVALID_IPC_REQUEST', '听音室编号无效。');
      }
      return supervisor.request('acoustics.deleteRoom', { roomId });
    }),
  );

  handle('acoustics:set-path-config', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.setPathConfig', request)) {
        return fail('INVALID_IPC_REQUEST', '测量链路参数无效。');
      }
      return supervisor.request('acoustics.setPathConfig', request as AcousticsSetPathConfigRequest);
    }),
  );

  let calPickerBusy = false;
  handle('acoustics:pick-calibration-file', (event) =>
    invokeCore(event, async (): Promise<{ imported: boolean; cancelled?: boolean; snapshot?: AcousticsSnapshot; error?: string }> => {
      requireTrusted(event);
      if (calPickerBusy) {
        return fail('NOT_READY', '校准文件选择器已打开。');
      }
      calPickerBusy = true;
      try {
        const picked = await pickCalibrationDialog(event);
        if (picked.canceled || !picked.filePaths.length) {
          return { imported: false, cancelled: true };
        }
        const selectedPath = picked.filePaths[0]!;
        const ext = path.extname(selectedPath).toLowerCase();
        if (!['.cal', '.txt', '.csv'].includes(ext)) {
          return fail('INVALID_IPC_REQUEST', '仅支持导入标准测量麦校准文件（.cal / .txt / .csv）。');
        }
        const info = await stat(selectedPath).catch(() => null);
        if (!info || !info.isFile() || info.size <= 0 || info.size > MAX_CALIBRATION_BYTES) {
          return fail('INVALID_IPC_REQUEST', '校准文件大小超出允许范围（最大 512 KiB）。');
        }
        const rawBytes = await readFile(selectedPath);
        if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_CALIBRATION_BYTES) {
          return fail('INVALID_IPC_REQUEST', '校准文件大小超出允许范围（最大 512 KiB）。');
        }
        const rawText = decodeCalibrationBytes(rawBytes);
        const displayName = path.basename(selectedPath).slice(0, 160);
        const snapshot = await supervisor.requestInternal('acoustics.importCalibrationFromMain', {
          displayName,
          rawText,
        });
        return { imported: true, cancelled: false, snapshot };
      } finally {
        calPickerBusy = false;
      }
    }),
  );

  handle('acoustics:import-calibration-text', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.importCalibrationText', request)) {
        return fail('INVALID_IPC_REQUEST', '校准文件文本格式无效。');
      }
      return supervisor.request(
        'acoustics.importCalibrationText',
        request as AcousticsImportCalibrationTextRequest,
      );
    }),
  );

  handle('acoustics:confirm-calibration-direction', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.confirmCalibrationDirection', payload)) {
        return fail('INVALID_IPC_REQUEST', '校准方向确认参数无效。');
      }
      return supervisor.request(
        'acoustics.confirmCalibrationDirection',
        payload as { calId: string; direction: AcousticsCalDirection; orientation?: AcousticsCalOrientation },
      );
    }),
  );

  handle('acoustics:set-manual-spl', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.setManualSplOffset', request)) {
        return fail('INVALID_IPC_REQUEST', '手动 SPL 偏置参数无效。');
      }
      return supervisor.request('acoustics.setManualSplOffset', request as AcousticsSetManualSplRequest);
    }),
  );

  handle('acoustics:run-feedback-guard', (event, request: unknown) =>
    invokeCore(event, async () => {
      if (!isAcousticsCommandPayload('acoustics.runFeedbackGuard', request)) {
        return fail('INVALID_IPC_REQUEST', '防啸叫检查参数无效。');
      }
      const typed = request as AcousticsRunFeedbackGuardRequest;
      if (!typed.syntheticMode && ensureMicrophoneAccess) {
        const perm = await ensureMicrophoneAccess().catch(() => 'unknown' as const);
        if (perm === 'denied' || perm === 'restricted') {
          return fail(
            'NOT_READY',
            '未获得 macOS 麦克风权限，请前往「系统设置 → 隐私与安全性 → 麦克风」允许 Mousa 后重试。',
          );
        }
      }
      return supervisor.request('acoustics.runFeedbackGuard', typed);
    }),
  );

  handle('acoustics:run-short-level-test', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.runShortLevelTest', request)) {
        return fail('INVALID_IPC_REQUEST', '短电平试测参数无效。');
      }
      return supervisor.request('acoustics.runShortLevelTest', request as AcousticsRunShortLevelTestRequest);
    }),
  );

  handle('acoustics:select-level-step', (event, levelDbfs: unknown) =>
    invokeCore(event, () => {
      const payload = { levelDbfs };
      if (!isAcousticsCommandPayload('acoustics.selectLevelStep', payload)) {
        return fail('INVALID_IPC_REQUEST', '电平档位无效，仅支持 -42 / -36 / -30 / -24 / -18 / -12 dBFS。');
      }
      return supervisor.request('acoustics.selectLevelStep', { levelDbfs: levelDbfs as AcousticsLevelStepDbfs });
    }),
  );

  handle('acoustics:create-plan', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.createPlan', request)) {
        return fail('INVALID_IPC_REQUEST', '测量计划参数无效。');
      }
      return supervisor.request('acoustics.createPlan', request as AcousticsCreatePlanRequest);
    }),
  );

  handle('acoustics:confirm-point', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.confirmPoint', request)) {
        return fail('INVALID_IPC_REQUEST', '测点确认参数无效。');
      }
      return supervisor.request('acoustics.confirmPoint', request as AcousticsConfirmPointRequest);
    }),
  );

  handle('acoustics:stop', (event, request: unknown) =>
    invokeCore(event, () => {
      const normalized = request === undefined ? {} : request;
      if (!isAcousticsCommandPayload('acoustics.stop', normalized)) {
        return fail('INVALID_IPC_REQUEST', '停止测量参数无效。');
      }
      return supervisor.request('acoustics.stop', normalized as AcousticsStopRequest);
    }),
  );

  handle('acoustics:generate-candidate', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.generateCandidate', request)) {
        return fail('INVALID_IPC_REQUEST', '校正方案生成参数无效。');
      }
      return supervisor.request('acoustics.generateCandidate', request as AcousticsGenerateCandidateRequest);
    }),
  );

  handle('acoustics:start-audition', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.startAudition', request)) {
        return fail('INVALID_IPC_REQUEST', 'A/B 试听参数无效。');
      }
      return supervisor.request('acoustics.startAudition', request as AcousticsStartAuditionRequest);
    }),
  );

  handle('acoustics:switch-audition-arm', (event, arm: unknown) =>
    invokeCore(event, () => {
      const payload = { arm };
      if (!isAcousticsCommandPayload('acoustics.switchAuditionArm', payload)) {
        return fail('INVALID_IPC_REQUEST', 'A/B 通道选择无效。');
      }
      return supervisor.request('acoustics.switchAuditionArm', { arm: arm as AcousticsAuditionArm });
    }),
  );

  handle('acoustics:record-audition-preference', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.recordAuditionPreference', payload)) {
        return fail('INVALID_IPC_REQUEST', '听感偏好参数无效。');
      }
      return supervisor.request(
        'acoustics.recordAuditionPreference',
        payload as { preference: AcousticsAuditionPreference; note?: string },
      );
    }),
  );

  handle('acoustics:stop-audition', (event, reason: unknown) =>
    invokeCore(event, () => {
      const payload = reason === undefined ? {} : { reason };
      if (!isAcousticsCommandPayload('acoustics.stopAudition', payload)) {
        return fail('INVALID_IPC_REQUEST', '退出试听参数无效。');
      }
      return supervisor.request('acoustics.stopAudition', payload as { reason?: string });
    }),
  );

  handle('acoustics:start-reverification', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.startReverification', request)) {
        return fail('INVALID_IPC_REQUEST', '复测验证参数无效。');
      }
      return supervisor.request('acoustics.startReverification', request as AcousticsStartReverificationRequest);
    }),
  );

  handle('acoustics:adopt-binding', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.adoptBinding', request)) {
        return fail('INVALID_IPC_REQUEST', '采用房间校正绑定参数无效。');
      }
      return supervisor.request('acoustics.adoptBinding', request as AcousticsAdoptBindingRequest);
    }),
  );

  handle('acoustics:bypass-binding', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.bypassBinding', request)) {
        return fail('INVALID_IPC_REQUEST', '房间校正旁路参数无效。');
      }
      return supervisor.request('acoustics.bypassBinding', request as AcousticsBypassBindingRequest);
    }),
  );

  handle('acoustics:restore-previous-binding', (event, outputZoneId: unknown) =>
    invokeCore(event, () => {
      if (!isValidShortId(outputZoneId, 256)) {
        return fail('INVALID_IPC_REQUEST', '输出区域标识无效。');
      }
      return supervisor.request('acoustics.restorePreviousBinding', { outputZoneId });
    }),
  );

  let exportPickerBusy = false;
  handle('acoustics:export-artifact', (event, measurementId: unknown, format: unknown) =>
    invokeCore(event, async (): Promise<AcousticsExportResult> => {
      requireTrusted(event);
      if (
        !isValidShortId(measurementId, 128) ||
        typeof format !== 'string' ||
        !(ACOUSTICS_EXPORT_FORMATS as readonly string[]).includes(format)
      ) {
        return fail('INVALID_IPC_REQUEST', '声学结果导出参数无效。');
      }
      if (exportPickerBusy) {
        return fail('NOT_READY', '导出目录选择器已打开。');
      }
      exportPickerBusy = true;
      try {
        const picked = await pickExportDirectoryDialog(event);
        if (picked.canceled || !picked.filePaths.length) {
          return { exported: false, cancelled: true };
        }
        const targetDirectory = picked.filePaths[0]!;
        return supervisor.requestInternal('acoustics.exportArtifactFromMain', {
          measurementId,
          format: format as AcousticsExportFormat,
          targetDirectory,
          includeManifest: true,
        });
      } finally {
        exportPickerBusy = false;
      }
    }),
  );

  handle('acoustics:grant-remote-control', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.grantRemoteControl', request)) {
        return fail('INVALID_IPC_REQUEST', '手机遥控授权参数无效。');
      }
      return supervisor.request('acoustics.grantRemoteControl', request as AcousticsGrantRemoteRequest);
    }),
  );

  handle('acoustics:renew-remote-control', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isAcousticsCommandPayload('acoustics.renewRemoteControl', payload)) {
        return fail('INVALID_IPC_REQUEST', '手机遥控续期参数无效。');
      }
      return supervisor.request(
        'acoustics.renewRemoteControl',
        payload as { deviceId?: string; generation: number },
      );
    }),
  );

  handle('acoustics:revoke-remote-control', (event, reason: unknown) =>
    invokeCore(event, () => {
      const payload = reason === undefined ? {} : { reason };
      if (!isAcousticsCommandPayload('acoustics.revokeRemoteControl', payload)) {
        return fail('INVALID_IPC_REQUEST', '撤销手机遥控参数无效。');
      }
      return supervisor.request('acoustics.revokeRemoteControl', payload as { reason?: string });
    }),
  );

  handle('acoustics:run-offline-diagnostics', (event) =>
    invokeCore(
      event,
      (): Promise<AcousticsOfflineDiagnosticsResult> =>
        supervisor.request('acoustics.runOfflineDiagnostics', {}),
    ),
  );
}
