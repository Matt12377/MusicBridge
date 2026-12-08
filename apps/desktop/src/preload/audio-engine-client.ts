import {
  isAudioDspConfig,
  isAudioEngineCommandPayload,
  type AudioEngineSnapshot,
  type AudioEngineTelemetry,
  type AudioLoudnessStatus,
  type AudioUpnpAddManualRequest,
} from '@music-bridge/contracts';
import {
  isPrivateLanIpv4Host,
  type AudioEnginePublicApi,
  type AudioPickConvolutionIrResult,
} from '../shared/audio-engine.js';

export function createAudioEngineClient(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
): AudioEnginePublicApi {
  return {
    getState: () => invoke('audioEngine:get-state') as Promise<AudioEngineSnapshot>,
    updateConfig: (config) => {
      if (!isAudioDspConfig(config)) throw new Error('DSP 参数配置无效。');
      return invoke('audioEngine:update-config', config) as Promise<AudioEngineSnapshot>;
    },
    savePreset: (request) => {
      if (!isAudioEngineCommandPayload('audioEngine.savePreset', request)) throw new Error('预设保存参数无效。');
      return invoke('audioEngine:save-preset', request) as Promise<AudioEngineSnapshot>;
    },
    deletePreset: (presetId) => {
      if (typeof presetId !== 'string' || presetId.length < 1 || presetId.length > 128) {
        throw new Error('预设编号无效。');
      }
      return invoke('audioEngine:delete-preset', presetId) as Promise<AudioEngineSnapshot>;
    },
    applyPreset: (presetId) => {
      if (typeof presetId !== 'string' || presetId.length < 1 || presetId.length > 128) {
        throw new Error('预设编号无效。');
      }
      return invoke('audioEngine:apply-preset', presetId) as Promise<AudioEngineSnapshot>;
    },
    bindDevicePreset: (request) => {
      if (!isAudioEngineCommandPayload('audioEngine.bindDevicePreset', request)) throw new Error('设备预设绑定参数无效。');
      return invoke('audioEngine:bind-device-preset', request) as Promise<AudioEngineSnapshot>;
    },
    pickConvolutionIr: () => invoke('audioEngine:pick-convolution-ir') as Promise<AudioPickConvolutionIrResult>,
    clearConvolutionIr: () => invoke('audioEngine:clear-convolution-ir') as Promise<AudioEngineSnapshot>,
    refreshDevices: () => invoke('audioEngine:refresh-devices') as Promise<AudioEngineSnapshot>,
    discoverUpnp: () => invoke('audioEngine:discover-upnp') as Promise<AudioEngineSnapshot>,
    addManualUpnp: (request) => {
      if (
        !isAudioEngineCommandPayload('audioEngine.addManualUpnp', request) ||
        !isPrivateLanIpv4Host((request as AudioUpnpAddManualRequest).host)
      ) {
        throw new Error('UPnP 设备参数无效，请输入局域网私有 IPv4 地址。');
      }
      return invoke('audioEngine:add-manual-upnp', request) as Promise<AudioEngineSnapshot>;
    },
    removeManualUpnp: (udn) => {
      if (typeof udn !== 'string' || udn.length < 1 || udn.length > 256) {
        throw new Error('UPnP 设备标识无效。');
      }
      return invoke('audioEngine:remove-manual-upnp', udn) as Promise<AudioEngineSnapshot>;
    },
    startLoudnessScan: () => invoke('audioEngine:start-loudness-scan') as Promise<AudioLoudnessStatus>,
    stopLoudnessScan: () => invoke('audioEngine:stop-loudness-scan') as Promise<AudioLoudnessStatus>,
    resetClipCounter: () => invoke('audioEngine:reset-clip-counter') as Promise<AudioEngineTelemetry>,
  };
}
