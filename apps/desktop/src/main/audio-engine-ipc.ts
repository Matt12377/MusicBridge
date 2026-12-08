import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  isAudioDspConfig,
  isAudioEngineCommandPayload,
  type AudioBindDevicePresetRequest,
  type AudioEngineSnapshot,
  type AudioSavePresetRequest,
  type AudioUpnpAddManualRequest,
  type IpcCommand,
  type IpcCommandPayloads,
  type IpcCommandResults,
  type IpcInternalCommand,
  type IpcInternalCommandResults,
} from '@music-bridge/contracts';
import { isPrivateLanIpv4Host, type AudioPickConvolutionIrResult } from '../shared/audio-engine.js';

const execFileAsync = promisify(execFile);
const MAX_IR_BYTES = 64 * 1024 * 1024; // 64 MiB guard matching C++ engine limit

export interface AudioEngineSupervisorPort {
  request<C extends IpcCommand>(command: C, payload: IpcCommandPayloads[C]): Promise<IpcCommandResults[C]>;
  requestInternal<C extends IpcInternalCommand>(
    command: C,
    payload: IpcCommandPayloads[C],
  ): Promise<IpcInternalCommandResults[C]>;
}

export interface InspectedIrMetadata {
  sampleRateHz: number;
  channels: number;
  frames: number;
}

export interface InstallAudioEngineHandlersOptions<TEvent> {
  handle: (channel: string, listener: (event: TEvent, ...args: unknown[]) => unknown) => void;
  invokeCore: <T>(event: TEvent, action: () => Promise<T>) => Promise<T>;
  requireTrusted: (event: TEvent) => unknown;
  fail: (code: 'INVALID_IPC_REQUEST' | 'NOT_READY' | 'INTERNAL_ERROR', message: string) => never;
  supervisor: AudioEngineSupervisorPort;
  getDataDirectory: () => string | null;
  resolveBinaryPath: () => string | null;
  pickIrDialog: (event: TEvent) => Promise<{ canceled: boolean; filePaths: string[] }>;
  inspectIrFile?: (binaryPath: string, filePath: string) => Promise<InspectedIrMetadata>;
}

async function defaultInspectIrFile(binaryPath: string, filePath: string): Promise<InspectedIrMetadata> {
  const { stdout } = await execFileAsync(binaryPath, ['--inspect-ir', filePath], {
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  const parsed = JSON.parse(stdout.trim()) as {
    ok?: boolean;
    error?: string;
    sampleRateHz?: number;
    channels?: number;
    frames?: number;
  };
  if (
    !parsed.ok ||
    typeof parsed.sampleRateHz !== 'number' ||
    typeof parsed.channels !== 'number' ||
    typeof parsed.frames !== 'number' ||
    parsed.sampleRateHz <= 0 ||
    (parsed.channels !== 1 && parsed.channels !== 2 && parsed.channels !== 4) ||
    parsed.frames <= 0
  ) {
    throw new Error(parsed.error || '所选 WAV 脉冲响应文件无效或不支持');
  }
  return {
    sampleRateHz: Math.trunc(parsed.sampleRateHz),
    channels: Math.trunc(parsed.channels),
    frames: Math.trunc(parsed.frames),
  };
}

function isValidShortId(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLen && !value.includes('\0');
}

export function installAudioEngineHandlers<TEvent>(options: InstallAudioEngineHandlersOptions<TEvent>): void {
  const { handle, invokeCore, requireTrusted, fail, supervisor, getDataDirectory, resolveBinaryPath, pickIrDialog } = options;
  const inspectIr = options.inspectIrFile ?? defaultInspectIrFile;

  handle('audioEngine:get-state', (event) =>
    invokeCore(event, () => supervisor.request('audioEngine.getSnapshot', {})),
  );

  handle('audioEngine:update-config', (event, config: unknown) =>
    invokeCore(event, () => {
      if (!isAudioDspConfig(config)) {
        return fail('INVALID_IPC_REQUEST', 'DSP 参数配置无效。');
      }
      return supervisor.request('audioEngine.updateConfig', { config });
    }),
  );

  handle('audioEngine:save-preset', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAudioEngineCommandPayload('audioEngine.savePreset', request)) {
        return fail('INVALID_IPC_REQUEST', '预设保存参数无效。');
      }
      return supervisor.request('audioEngine.savePreset', request as AudioSavePresetRequest);
    }),
  );

  handle('audioEngine:delete-preset', (event, presetId: unknown) =>
    invokeCore(event, () => {
      if (!isValidShortId(presetId, 128)) {
        return fail('INVALID_IPC_REQUEST', '预设编号无效。');
      }
      return supervisor.request('audioEngine.deletePreset', { presetId });
    }),
  );

  handle('audioEngine:apply-preset', (event, presetId: unknown) =>
    invokeCore(event, () => {
      if (!isValidShortId(presetId, 128)) {
        return fail('INVALID_IPC_REQUEST', '预设编号无效。');
      }
      return supervisor.request('audioEngine.applyPreset', { presetId });
    }),
  );

  handle('audioEngine:bind-device-preset', (event, request: unknown) =>
    invokeCore(event, () => {
      if (!isAudioEngineCommandPayload('audioEngine.bindDevicePreset', request)) {
        return fail('INVALID_IPC_REQUEST', '设备预设绑定参数无效。');
      }
      return supervisor.request('audioEngine.bindDevicePreset', request as AudioBindDevicePresetRequest);
    }),
  );

  let irPickerBusy = false;
  handle('audioEngine:pick-convolution-ir', (event) =>
    invokeCore(event, async (): Promise<AudioPickConvolutionIrResult> => {
      requireTrusted(event);
      if (irPickerBusy) {
        return fail('NOT_READY', '卷积脉冲响应文件选择器已打开。');
      }
      const dataDirectory = getDataDirectory();
      const binaryPath = resolveBinaryPath();
      if (!dataDirectory || !binaryPath) {
        return fail('NOT_READY', '音频引擎尚未就绪，暂无法校验并导入脉冲响应文件。');
      }
      irPickerBusy = true;
      try {
        const picked = await pickIrDialog(event);
        if (picked.canceled || !picked.filePaths.length) {
          return { cancelled: true };
        }
        const selectedPath = picked.filePaths[0]!;
        if (path.extname(selectedPath).toLowerCase() !== '.wav') {
          return fail('INVALID_IPC_REQUEST', '仅支持导入标准 .wav 脉冲响应文件（如 REW 导出的 24-bit/32-bit/64-bit WAV，支持单声道/立体声/4声道真立体声）。');
        }
        const info = await stat(selectedPath).catch(() => null);
        if (!info || !info.isFile() || info.size < 44 || info.size > MAX_IR_BYTES) {
          return fail('INVALID_IPC_REQUEST', '脉冲响应文件大小超出允许范围（最大 64 MiB）。');
        }
        // Copy into private 0o700 directory FIRST, then inspect the private copy to eliminate TOCTOU!
        const irDir = path.join(dataDirectory, 'convolution-ir');
        await mkdir(irDir, { recursive: true, mode: 0o700 });
        const tmpFileId = `tmp-${randomUUID()}.wav`;
        const tmpPath = path.join(irDir, tmpFileId);
        const irFileId = `ir-${randomUUID()}.wav`;
        const destination = path.join(irDir, irFileId);
        let movedToDestination = false;
        try {
          await copyFile(selectedPath, tmpPath);
          await chmod(tmpPath, 0o600).catch(() => undefined);
          const copiedInfo = await stat(tmpPath).catch(() => null);
          if (!copiedInfo || !copiedInfo.isFile() || copiedInfo.size < 44 || copiedInfo.size > MAX_IR_BYTES) {
            return fail('INVALID_IPC_REQUEST', '脉冲响应文件副本大小超出允许范围（最大 64 MiB）。');
          }
          let meta: InspectedIrMetadata;
          try {
            meta = await inspectIr(binaryPath, tmpPath);
          } catch (error) {
            return fail('INVALID_IPC_REQUEST', error instanceof Error ? error.message : '无法解析该 WAV 脉冲响应文件。');
          }
          await rename(tmpPath, destination);
          movedToDestination = true;
          const displayName = path.basename(selectedPath).slice(0, 160);
          const snapshot: AudioEngineSnapshot = await supervisor.requestInternal('audioEngine.setConvolutionIr', {
            irFileId,
            irDisplayName: displayName,
            irSampleRateHz: meta.sampleRateHz,
            irChannels: meta.channels,
            irFrames: meta.frames,
          });
          return { cancelled: false, snapshot };
        } catch (error) {
          await unlink(movedToDestination ? destination : tmpPath).catch(() => undefined);
          throw error;
        }
      } finally {
        irPickerBusy = false;
      }
    }),
  );

  handle('audioEngine:clear-convolution-ir', (event) =>
    invokeCore(event, () => supervisor.request('audioEngine.clearConvolutionIr', {})),
  );

  handle('audioEngine:refresh-devices', (event) =>
    invokeCore(event, () => supervisor.request('audioEngine.refreshDevices', {})),
  );

  handle('audioEngine:discover-upnp', (event) =>
    invokeCore(event, () => supervisor.request('audioEngine.discoverUpnp', {})),
  );

  handle('audioEngine:add-manual-upnp', (event, request: unknown) =>
    invokeCore(event, () => {
      if (
        !isAudioEngineCommandPayload('audioEngine.addManualUpnp', request) ||
        !isPrivateLanIpv4Host((request as AudioUpnpAddManualRequest).host)
      ) {
        return fail('INVALID_IPC_REQUEST', 'UPnP 网播设备地址无效，请输入有效的局域网私有 IPv4（如 192.168.x.x）。');
      }
      return supervisor.request('audioEngine.addManualUpnp', request as AudioUpnpAddManualRequest);
    }),
  );

  handle('audioEngine:remove-manual-upnp', (event, udn: unknown) =>
    invokeCore(event, () => {
      if (!isValidShortId(udn, 256)) {
        return fail('INVALID_IPC_REQUEST', 'UPnP 设备标识无效。');
      }
      return supervisor.request('audioEngine.removeManualUpnp', { udn });
    }),
  );

  handle('audioEngine:start-loudness-scan', (event) =>
    invokeCore(event, () => supervisor.request('audioEngine.startLoudnessScan', {})),
  );

  handle('audioEngine:stop-loudness-scan', (event) =>
    invokeCore(event, () => supervisor.request('audioEngine.stopLoudnessScan', {})),
  );

  handle('audioEngine:reset-clip-counter', (event) =>
    invokeCore(event, () => supervisor.request('audioEngine.resetClipCounter', {})),
  );
}
