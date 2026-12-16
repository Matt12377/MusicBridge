import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  createBuiltInAudioPresets,
  createDefaultAudioDspConfig,
  isAudioDspConfig,
  isStrictPrivateLanIpv4,
  type AudioDspConfig,
  type AudioDspPreset,
  type AudioSavePresetRequest,
} from '@music-bridge/contracts';

export interface StoredManualUpnpDevice {
  udn: string;
  friendlyName: string;
  manufacturer: string;
  modelName: string;
  host: string;
  port: number;
  locationUrl: string;
  avTransportControlUrl: string;
  renderingControlUrl: string | null;
  supportsGapless: boolean;
  supportsDsd: boolean;
}

export interface PortableAudioEngineState {
  customPresets: AudioDspPreset[];
  manualUpnpDevices: StoredManualUpnpDevice[];
}

interface PersistedAudioEngineState {
  schemaVersion: 1;
  activePresetId: string | null;
  lastSelectedZoneId: string | null;
  config: AudioDspConfig;
  /** 试听前落盘备份，防止临时试听期间异常崩溃或重启后试听滤波残留（AC04）。 */
  preAuditionBackup?: AudioDspConfig | null;
  customPresets: AudioDspPreset[];
  devicePresetBindings: Record<string, string>;
  manualUpnpDevices: StoredManualUpnpDevice[];
}

/**
 * Audit #18: Unified strict UPnP control URL validator.
 * Enforces http:, RFC1918 private LAN IPv4 host, AND exact same-host equality with the device host
 * so imported or manually supplied configurations can NEVER redirect SOAP commands to another LAN host.
 */
export function isValidUpnpControlUrlForHost(controlUrl: string, expectedHost: string): boolean {
  if (!isStrictPrivateLanIpv4(expectedHost)) return false;
  try {
    const parsed = new URL(controlUrl);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== expectedHost) return false;
    if (parsed.username || parsed.password) return false;
    const portNum = parsed.port ? Number(parsed.port) : 80;
    return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
  } catch {
    return false;
  }
}

export class AudioDspStore {
  private readonly stateFilePath: string;
  private readonly irDirectory: string;
  private readonly builtInPresets: readonly AudioDspPreset[] = createBuiltInAudioPresets();
  private state: PersistedAudioEngineState;

  constructor(dataDirectory: string) {
    this.stateFilePath = path.join(dataDirectory, 'audio-engine-state.json');
    this.irDirectory = path.join(dataDirectory, 'convolution-ir');
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(this.irDirectory, { recursive: true, mode: 0o700 });
    const loaded = this.load();
    this.state = loaded.state;
    if (loaded.recoveredFromAuditionCrash) {
      this.save();
    }
    this.gcUnusedIrFiles();
  }

  private load(): { state: PersistedAudioEngineState; recoveredFromAuditionCrash: boolean } {
    const fallback: PersistedAudioEngineState = {
      schemaVersion: 1,
      activePresetId: null,
      lastSelectedZoneId: null,
      config: createDefaultAudioDspConfig(),
      preAuditionBackup: null,
      customPresets: [],
      devicePresetBindings: {},
      manualUpnpDevices: [],
    };
    if (!existsSync(this.stateFilePath)) return { state: fallback, recoveredFromAuditionCrash: false };
    try {
      const raw = JSON.parse(readFileSync(this.stateFilePath, 'utf8')) as Partial<PersistedAudioEngineState>;
      let config = isAudioDspConfig(raw.config) ? structuredClone(raw.config) : createDefaultAudioDspConfig();
      let preAuditionBackup = isAudioDspConfig(raw.preAuditionBackup) ? structuredClone(raw.preAuditionBackup) : null;
      let recoveredFromAuditionCrash = false;

      // AC04: 若上次进程在临时试听期间崩溃/强退，启动时立刻恢复试听前备份（且音量只取更保守低值，绝不跳升）
      if (config.roomCorrection?.mode === 'temporary_audition') {
        recoveredFromAuditionCrash = true;
        if (preAuditionBackup) {
          const restored = structuredClone(preAuditionBackup);
          restored.output.softwareVolumeDb = Math.min(
            restored.output.softwareVolumeDb,
            config.output.softwareVolumeDb,
          );
          restored.convolution.preGainDb = Math.min(
            restored.convolution.preGainDb,
            config.convolution.preGainDb,
          );
          config = restored;
        } else {
          const copy = structuredClone(config);
          delete copy.roomCorrection;
          config = copy;
        }
        preAuditionBackup = null;
      } else if (preAuditionBackup) {
        // 已不处于临时试听态，清理残留备份字段
        preAuditionBackup = null;
        recoveredFromAuditionCrash = true;
      }

      const customPresets: AudioDspPreset[] = Array.isArray(raw.customPresets)
        ? raw.customPresets
            .filter(
              (p): p is AudioDspPreset =>
                !!p &&
                typeof p === 'object' &&
                typeof p.id === 'string' &&
                p.id.length > 0 &&
                !p.id.startsWith('builtin-') &&
                typeof p.name === 'string' &&
                p.name.trim().length > 0 &&
                isAudioDspConfig(p.config),
            )
            .map((p) => ({ ...structuredClone(p), builtIn: false }))
        : [];
      const devicePresetBindings: Record<string, string> = {};
      if (raw.devicePresetBindings && typeof raw.devicePresetBindings === 'object') {
        for (const [k, v] of Object.entries(raw.devicePresetBindings)) {
          if (typeof k === 'string' && k.length > 0 && typeof v === 'string' && v.length > 0) {
            devicePresetBindings[k] = v;
          }
        }
      }
      const manualUpnpDevices: StoredManualUpnpDevice[] = Array.isArray(raw.manualUpnpDevices)
        ? raw.manualUpnpDevices.filter(
            (d): d is StoredManualUpnpDevice =>
              !!d &&
              typeof d === 'object' &&
              typeof d.udn === 'string' &&
              typeof d.host === 'string' &&
              isStrictPrivateLanIpv4(d.host) &&
              typeof d.port === 'number' &&
              typeof d.avTransportControlUrl === 'string',
          )
        : [];
      return {
        state: {
          schemaVersion: 1,
          activePresetId: typeof raw.activePresetId === 'string' ? raw.activePresetId : null,
          lastSelectedZoneId: typeof raw.lastSelectedZoneId === 'string' && raw.lastSelectedZoneId.length > 0
            ? raw.lastSelectedZoneId
            : null,
          config,
          preAuditionBackup,
          customPresets,
          devicePresetBindings,
          manualUpnpDevices,
        },
        recoveredFromAuditionCrash,
      };
    } catch {
      return { state: fallback, recoveredFromAuditionCrash: false };
    }
  }

  private save(): void {
    // Never persist transient A/B original comparison flag to disk across restarts.
    const toPersist = structuredClone(this.state);
    if (toPersist.config.studioTone?.comparingOriginal) {
      toPersist.config.studioTone = { ...toPersist.config.studioTone, comparingOriginal: false };
    }
    const tmp = `${this.stateFilePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(toPersist, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.stateFilePath);
  }

  getIrDirectory(): string {
    return this.irDirectory;
  }

  resolveSafeIrPath(irFileId: string | null): string | null {
    if (!irFileId || !/^[a-zA-Z0-9._-]+$/u.test(irFileId)) return null;
    const candidate = path.join(this.irDirectory, irFileId);
    const resolved = path.resolve(candidate);
    if (path.dirname(resolved) !== path.resolve(this.irDirectory)) return null;
    return existsSync(resolved) ? resolved : null;
  }

  /** Garbage-collect unreferenced IR .wav files not used by current config or any saved custom preset. */
  gcUnusedIrFiles(): void {
    try {
      const referenced = new Set<string>();
      if (this.state.config.convolution.irFileId) referenced.add(this.state.config.convolution.irFileId);
      for (const preset of this.state.customPresets) {
        if (preset.config.convolution.irFileId) referenced.add(preset.config.convolution.irFileId);
      }
      for (const name of readdirSync(this.irDirectory)) {
        if (name.startsWith('tmp-')) continue;
        if (!referenced.has(name)) {
          try {
            unlinkSync(path.join(this.irDirectory, name));
          } catch {
            // ignore concurrent delete
          }
        }
      }
    } catch {
      // ignore fs errors
    }
  }

  getLastSelectedZoneId(): string | null {
    return this.state.lastSelectedZoneId;
  }

  setLastSelectedZoneId(zoneId: string | null): void {
    if (this.state.lastSelectedZoneId === zoneId) return;
    this.state.lastSelectedZoneId = zoneId;
    this.save();
  }

  getConfig(): AudioDspConfig {
    return structuredClone(this.state.config);
  }

  getActivePresetId(): string | null {
    const id = this.state.activePresetId;
    const preset = this.builtInPresets.find((p) => p.id === id);
    if (!preset || preset.config.output.pureDirect) return id;
    // 旧版同名预设仍按原参数播放，界面不把旧曲线标成新版。
    const cfg = this.state.config;
    const ref = preset.config;
    if (!isDeepStrictEqual(cfg.peq, ref.peq) || !isDeepStrictEqual(cfg.loudness, ref.loudness)
        || !isDeepStrictEqual(cfg.volumeLeveling, ref.volumeLeveling)) return null;
    return id;
  }

  listPresets(): AudioDspPreset[] {
    return [
      ...this.builtInPresets.map((p) => structuredClone(p)),
      ...this.state.customPresets.map((p) => structuredClone(p)),
    ];
  }

  getDevicePresetBindings(): Record<string, string> {
    return { ...this.state.devicePresetBindings };
  }

  updateConfig(config: AudioDspConfig): AudioDspConfig {
    this.state.config = structuredClone(config);
    this.state.activePresetId = null;
    this.save();
    return this.getConfig();
  }

  getPreAuditionBackup(): AudioDspConfig | null {
    return this.state.preAuditionBackup ? structuredClone(this.state.preAuditionBackup) : null;
  }

  setPreAuditionBackup(config: AudioDspConfig | null): void {
    this.state.preAuditionBackup = config ? structuredClone(config) : null;
    this.save();
  }

  /** Updates only software volume without clearing the active DSP preset. */
  updateSoftwareVolume(softwareVolumeDb: number): AudioDspConfig {
    const clamped = Math.round(Math.max(-80, Math.min(0, softwareVolumeDb)) * 2) / 2;
    this.state.config = {
      ...this.state.config,
      output: {
        ...this.state.config.output,
        softwareVolumeDb: clamped,
      },
    };
    this.save();
    return this.getConfig();
  }

  setConvolutionIr(meta: {
    irFileId: string;
    irDisplayName: string;
    irSampleRateHz: number;
    irChannels: number;
    irFrames: number;
  }): AudioDspConfig {
    this.state.config = {
      ...this.state.config,
      convolution: {
        ...this.state.config.convolution,
        enabled: true,
        irFileId: meta.irFileId,
        irDisplayName: meta.irDisplayName,
        irSampleRateHz: meta.irSampleRateHz,
        irChannels: meta.irChannels,
        irFrames: meta.irFrames,
      },
    };
    this.state.activePresetId = null;
    this.save();
    this.gcUnusedIrFiles();
    return this.getConfig();
  }

  clearConvolutionIr(): AudioDspConfig {
    this.state.config = {
      ...this.state.config,
      convolution: {
        ...this.state.config.convolution,
        enabled: false,
        irFileId: null,
        irDisplayName: null,
        irSampleRateHz: null,
        irChannels: null,
        irFrames: null,
      },
    };
    this.save();
    this.gcUnusedIrFiles();
    return this.getConfig();
  }

  savePreset(request: AudioSavePresetRequest): AudioDspPreset {
    const id = request.id && !request.id.startsWith('builtin-') ? request.id : `preset-${randomUUID()}`;
    const preset: AudioDspPreset = {
      id,
      name: request.name.trim(),
      description: (request.description ?? '').trim(),
      builtIn: false,
      config: structuredClone(request.config),
      updatedAt: new Date().toISOString(),
    };
    const idx = this.state.customPresets.findIndex((p) => p.id === id);
    if (idx >= 0) this.state.customPresets[idx] = preset;
    else this.state.customPresets.push(preset);
    this.state.config = structuredClone(request.config);
    this.state.activePresetId = id;
    this.save();
    return structuredClone(preset);
  }

  deletePreset(presetId: string): boolean {
    if (presetId.startsWith('builtin-')) return false;
    const before = this.state.customPresets.length;
    this.state.customPresets = this.state.customPresets.filter((p) => p.id !== presetId);
    if (this.state.activePresetId === presetId) this.state.activePresetId = null;
    for (const [zoneId, boundId] of Object.entries(this.state.devicePresetBindings)) {
      if (boundId === presetId) delete this.state.devicePresetBindings[zoneId];
    }
    if (this.state.customPresets.length !== before) {
      this.save();
      this.gcUnusedIrFiles();
      return true;
    }
    return false;
  }

  applyPreset(presetId: string): AudioDspConfig | null {
    const preset = this.listPresets().find((p) => p.id === presetId);
    if (!preset) return null;
    // 房间校正是独立信号链，不能让手动选音色或切区自动加载预设将其覆盖。
    if (this.state.config.roomCorrection?.enabled) return null;
    if (preset.id === 'builtin-pure-direct') {
      this.state.config.output.pureDirect = true;
      if (this.state.config.studioTone) {
        this.state.config.studioTone = {
          ...this.state.config.studioTone,
          directSource: true,
          comparingOriginal: false,
        };
      }
      this.state.activePresetId = preset.id;
      this.save();
      return this.getConfig();
    }
    const existingConv = this.state.config.convolution;
    const existingOutput = this.state.config.output;
    const nextConfig = structuredClone(preset.config);
    // Safety invariant (#01): tone presets NEVER overwrite endpoint software volume or hardware output flags!
    nextConfig.output = {
      ...existingOutput,
      pureDirect: preset.config.output.pureDirect,
    };
    if (!nextConfig.convolution.irFileId && existingConv.irFileId) {
      nextConfig.convolution = {
        ...existingConv,
        enabled: preset.config.output.pureDirect ? false : existingConv.enabled,
      };
    }
    this.state.config = nextConfig;
    this.state.activePresetId = preset.id;
    this.save();
    return this.getConfig();
  }

  bindDevicePreset(zoneId: string, presetId: string | null): void {
    if (presetId === null) {
      delete this.state.devicePresetBindings[zoneId];
    } else if (this.listPresets().some((p) => p.id === presetId)) {
      this.state.devicePresetBindings[zoneId] = presetId;
    }
    this.save();
  }

  applyPresetForDevice(zoneId: string): AudioDspConfig | null {
    const presetId = this.state.devicePresetBindings[zoneId];
    if (!presetId) return null;
    return this.applyPreset(presetId);
  }

  listManualUpnpDevices(): StoredManualUpnpDevice[] {
    return this.state.manualUpnpDevices.map((d) => ({ ...d }));
  }

  upsertManualUpnpDevice(device: StoredManualUpnpDevice): void {
    // Audit #18: Reject mismatched or non-RFC1918 control URLs at write boundary too
    if (
      !isValidUpnpControlUrlForHost(device.avTransportControlUrl, device.host) ||
      (device.renderingControlUrl && !isValidUpnpControlUrlForHost(device.renderingControlUrl, device.host))
    ) {
      throw new Error('UPnP 手动设备控制地址必须与设备私网 IPv4 主机完全一致');
    }
    const idx = this.state.manualUpnpDevices.findIndex((d) => d.udn === device.udn || d.host === device.host);
    if (idx >= 0) this.state.manualUpnpDevices[idx] = { ...device };
    else this.state.manualUpnpDevices.push({ ...device });
    this.save();
  }

  removeManualUpnpDevice(udn: string): boolean {
    const before = this.state.manualUpnpDevices.length;
    this.state.manualUpnpDevices = this.state.manualUpnpDevices.filter((d) => d.udn !== udn);
    if (this.state.manualUpnpDevices.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  /** Export host-independent custom presets and manual UPnP devices for dual-Mac NAS snapshot sync. */
  exportPortableState(): PortableAudioEngineState {
    return {
      customPresets: this.state.customPresets.map((p) => structuredClone(p)),
      manualUpnpDevices: this.state.manualUpnpDevices.map((d) => ({ ...d })),
    };
  }

  /** Merge portable custom presets and manual UPnP devices from NAS snapshot without touching local DAC UID bindings. */
  importPortableState(incoming: Partial<PortableAudioEngineState>): { presetsImported: number; upnpImported: number } {
    let presetsImported = 0;
    let upnpImported = 0;

    if (Array.isArray(incoming.customPresets)) {
      for (const p of incoming.customPresets) {
        if (
          !p ||
          typeof p !== 'object' ||
          typeof p.id !== 'string' ||
          p.id.length === 0 ||
          p.id.startsWith('builtin-') ||
          typeof p.name !== 'string' ||
          p.name.trim().length === 0 ||
          !isAudioDspConfig(p.config)
        ) {
          continue;
        }
        const cleaned: AudioDspPreset = {
          ...structuredClone(p),
          builtIn: false,
          // Local IR files live per-Mac; do not point to a missing IR file ID on the target Mac
          config: {
            ...structuredClone(p.config),
            convolution: this.resolveSafeIrPath(p.config.convolution.irFileId)
              ? structuredClone(p.config.convolution)
              : {
                  ...createDefaultAudioDspConfig().convolution,
                  preGainDb: p.config.convolution.preGainDb,
                },
          },
        };
        const idx = this.state.customPresets.findIndex((existing) => existing.id === cleaned.id);
        if (idx >= 0) this.state.customPresets[idx] = cleaned;
        else this.state.customPresets.push(cleaned);
        presetsImported++;
      }
    }

    if (Array.isArray(incoming.manualUpnpDevices)) {
      for (const d of incoming.manualUpnpDevices) {
        if (
          !d ||
          typeof d !== 'object' ||
          typeof d.udn !== 'string' ||
          d.udn.trim().length === 0 ||
          typeof d.host !== 'string' ||
          !isStrictPrivateLanIpv4(d.host) ||
          typeof d.port !== 'number' ||
          !Number.isInteger(d.port) ||
          d.port < 1 ||
          d.port > 65535 ||
          typeof d.avTransportControlUrl !== 'string' ||
          // Audit #18: Enforce exact same-host + http: + RFC1918 validation on BOTH AVTransport and RenderingControl!
          !isValidUpnpControlUrlForHost(d.avTransportControlUrl, d.host) ||
          (d.renderingControlUrl !== null &&
            d.renderingControlUrl !== undefined &&
            (typeof d.renderingControlUrl !== 'string' || !isValidUpnpControlUrlForHost(d.renderingControlUrl, d.host)))
        ) {
          continue;
        }
        const idx = this.state.manualUpnpDevices.findIndex((existing) => existing.udn === d.udn || existing.host === d.host);
        if (idx >= 0) this.state.manualUpnpDevices[idx] = { ...d };
        else this.state.manualUpnpDevices.push({ ...d });
        upnpImported++;
      }
    }

    if (presetsImported > 0 || upnpImported > 0) {
      this.save();
    }
    return { presetsImported, upnpImported };
  }
}
