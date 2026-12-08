import type {
  AudioBindDevicePresetRequest,
  AudioDspConfig,
  AudioEngineSnapshot,
  AudioEngineTelemetry,
  AudioLoudnessStatus,
  AudioSavePresetRequest,
  AudioUpnpAddManualRequest,
} from '@music-bridge/contracts';

export type AudioPickConvolutionIrResult =
  | { cancelled: true }
  | { cancelled: false; snapshot: AudioEngineSnapshot };

export interface AudioEnginePublicApi {
  getState(): Promise<AudioEngineSnapshot>;
  updateConfig(config: AudioDspConfig): Promise<AudioEngineSnapshot>;
  savePreset(request: AudioSavePresetRequest): Promise<AudioEngineSnapshot>;
  deletePreset(presetId: string): Promise<AudioEngineSnapshot>;
  applyPreset(presetId: string): Promise<AudioEngineSnapshot>;
  bindDevicePreset(request: AudioBindDevicePresetRequest): Promise<AudioEngineSnapshot>;
  pickConvolutionIr(): Promise<AudioPickConvolutionIrResult>;
  clearConvolutionIr(): Promise<AudioEngineSnapshot>;
  refreshDevices(): Promise<AudioEngineSnapshot>;
  discoverUpnp(): Promise<AudioEngineSnapshot>;
  addManualUpnp(request: AudioUpnpAddManualRequest): Promise<AudioEngineSnapshot>;
  removeManualUpnp(udn: string): Promise<AudioEngineSnapshot>;
  startLoudnessScan(): Promise<AudioLoudnessStatus>;
  stopLoudnessScan(): Promise<AudioLoudnessStatus>;
  resetClipCounter(): Promise<AudioEngineTelemetry>;
}

/** Strict RFC1918 private LAN IPv4 check (rejects 127.0.0.0/8 loopback and 169.254.0.0/16 link-local). */
export function isPrivateLanIpv4Host(host: string): boolean {
  const trimmed = host.trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(trimmed);
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}
