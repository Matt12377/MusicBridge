import type {
  AudioBindDevicePresetRequest,
  AudioDspConfig,
  AudioEngineSnapshot,
  AudioEngineTelemetry,
  AudioLoudnessStatus,
  AudioSavePresetRequest,
  AudioUpnpAddManualRequest,
} from '@music-bridge/contracts';
import { createEmptyAudioEngineTelemetry } from '@music-bridge/contracts';
import type { RoonAudioInputAdapter } from '../roon/adapter.js';
import type { RoonPlayRequest } from '../roon/types.js';
import type { Logger } from '../shared/logger.js';
import { CompositeOutputPort } from './composite-output-port.js';
import { AudioDspStore } from './dsp-store.js';
import { AudioEngineProcess } from './engine-process.js';
import {
  AudioLoudnessStore,
  LoudnessBackgroundScanner,
  buildLoudnessAlbumKey,
  computeEffectiveLevelingDb,
  type LoudnessScanCandidate,
} from './loudness-store.js';
import { NativeCoreAudioAdapter, type LevelingGainResolver } from './native-output-adapter.js';
import { UpnpOutputAdapter } from '../upnp/upnp-output-adapter.js';

export interface AudioEngineCoordinatorOptions {
  binaryPath: string | null;
  ffmpegPath?: string | null;
  dataDirectory: string;
  roon: RoonAudioInputAdapter;
  logger: Logger;
  listLoudnessCandidates?: (signal?: AbortSignal) => Promise<readonly LoudnessScanCandidate[]>;
  shouldYieldLoudnessScan?: () => boolean;
  onSnapshotChanged?: (snapshot: AudioEngineSnapshot) => void;
}

export class AudioEngineCoordinator implements LevelingGainResolver {
  readonly store: AudioDspStore;
  readonly engine: AudioEngineProcess;
  readonly loudnessStore: AudioLoudnessStore;
  readonly loudnessScanner: LoudnessBackgroundScanner;
  readonly nativeAdapter: NativeCoreAudioAdapter;
  readonly upnpAdapter: UpnpOutputAdapter;
  readonly outputPort: CompositeOutputPort;

  private lastTrackAlbumKey: string | null = null;
  private activeTrackPreferAlbum = false;
  private recordingPureDirectLocked = false;
  private telemetry: AudioEngineTelemetry = createEmptyAudioEngineTelemetry();
  private emitThrottleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: AudioEngineCoordinatorOptions) {
    this.store = new AudioDspStore(options.dataDirectory);
    this.engine = new AudioEngineProcess(options.binaryPath, options.logger);
    this.loudnessStore = new AudioLoudnessStore(options.dataDirectory);
    this.loudnessScanner = new LoudnessBackgroundScanner(
      this.loudnessStore,
      this.engine,
      options.listLoudnessCandidates,
      () => this.emitSnapshotSoon(),
      options.shouldYieldLoudnessScan,
      () => options.ffmpegPath ?? null,
    );
    this.nativeAdapter = new NativeCoreAudioAdapter(
      this.engine,
      this.store,
      this,
      () => this.getEffectiveConfig(),
      () => options.ffmpegPath ?? null,
    );
    this.upnpAdapter = new UpnpOutputAdapter(
      this.engine,
      this.store,
      options.logger,
      this,
      () => this.getEffectiveConfig(),
      () => options.ffmpegPath ?? null,
    );
    this.outputPort = new CompositeOutputPort(options.roon, this.nativeAdapter, this.upnpAdapter);

    this.nativeAdapter.setTelemetryHandler((t) => {
      this.telemetry = t;
      this.emitSnapshotSoon();
    });
    this.nativeAdapter.setConfigChangeHandler(() => {
      this.emitSnapshotNow();
    });
    this.upnpAdapter.setTelemetryHandler((t) => {
      this.telemetry = t;
      this.emitSnapshotSoon();
    });
    this.upnpAdapter.setDevicesChangeHandler(() => {
      this.tryRestorePersistedZone();
      this.emitSnapshotNow();
    });
    this.outputPort.setOnTelemetryChange((t) => {
      this.telemetry = t;
      this.emitSnapshotNow();
    });
    this.outputPort.setOnBackendSelected((_kind, zoneId) => {
      this.store.setLastSelectedZoneId(zoneId);
      const autoApplied = this.store.applyPresetForDevice(zoneId);
      if (autoApplied) {
        this.pushConfigToActiveBackend(this.getEffectiveConfig());
      }
      this.emitSnapshotNow();
    });
  }

  /** Returns active DSP config with automatic Pure Direct lock enforced while tape recording is active. */
  getEffectiveConfig(): AudioDspConfig {
    const base = this.store.getConfig();
    if (!this.recordingPureDirectLocked) return base;
    return {
      ...base,
      output: {
        ...base.output,
        pureDirect: true,
      },
    };
  }

  /**
   * Blueprint Step 91 + Gate B coexistence:
   * When Tape Recording (Gate B / Nakamichi Dragon / Sony 555ESG) starts, stop any active CoreAudio playback
   * to guarantee Hog Mode is released, AND lock DSP into Pure Direct zero-coloration bypass until recording ends!
   */
  async setRecordingPureDirectLock(locked: boolean): Promise<void> {
    if (this.recordingPureDirectLocked === locked) return;
    this.recordingPureDirectLocked = locked;
    if (locked) {
      await this.nativeAdapter.releaseHardwareForRecording();
    }
    this.pushConfigToActiveBackend(this.getEffectiveConfig());
    this.emitSnapshotNow();
  }

  tryRestorePersistedZone(): boolean {
    if (this.outputPort.getActiveKind() !== 'roon') return false;
    const saved = this.store.getLastSelectedZoneId();
    if (!saved || (!saved.startsWith('mousa-dac:') && !saved.startsWith('mousa-upnp:'))) return false;
    return this.outputPort.tryRestoreZone(saved);
  }

  private pushConfigToActiveBackend(config: AudioDspConfig): void {
    const kind = this.outputPort.getActiveKind();
    if (kind === 'coreaudio') this.nativeAdapter.pushLiveDspUpdate(config);
    else if (kind === 'upnp') this.upnpAdapter.pushLiveDspUpdate(config);
  }

  resolveTrackLevelingDb(request: RoonPlayRequest, options?: { isLiveUpdate?: boolean }): number {
    const config = this.getEffectiveConfig();
    const { metadata, mediaUrl } = request;
    const isNetease = mediaUrl.includes('/stream/') && !mediaUrl.includes('/local-stream/');
    const trackKey = metadata.id ? `track:${metadata.id}` : `title:${metadata.title}:${metadata.album}`;
    const primaryArtist = metadata.artists[0] ?? '';
    const scopedAlbumKey = metadata.album ? buildLoudnessAlbumKey(metadata.album, primaryArtist) : trackKey;
    const unscopedAlbumKey = metadata.album ? buildLoudnessAlbumKey(metadata.album) : trackKey;

    if (!options?.isLiveUpdate) {
      // Queue-context aware Auto mode: uses explicit queue neighbor hint when available,
      // and NEVER mutates on live EQ slider drags (eliminating mid-song volume jumps!).
      if (request.preferAlbumLeveling !== undefined) {
        this.activeTrackPreferAlbum = request.preferAlbumLeveling;
      } else {
        this.activeTrackPreferAlbum = this.lastTrackAlbumKey !== null && this.lastTrackAlbumKey === scopedAlbumKey;
      }
      this.lastTrackAlbumKey = scopedAlbumKey;
    }

    const trackRecord =
      this.loudnessStore.getTrack(trackKey) ??
      (request.relativePath ? this.loudnessStore.getTrackByRelativePath(request.relativePath) : null);
    const albumSummary =
      this.loudnessStore.getAlbumSummary(scopedAlbumKey, unscopedAlbumKey) ??
      (trackRecord ? this.loudnessStore.getAlbumSummary(trackRecord.albumKey) : null);

    return computeEffectiveLevelingDb({
      config,
      track: trackRecord,
      album: albumSummary,
      isNetease,
      preferAlbumMode: this.activeTrackPreferAlbum,
    });
  }

  getSnapshot(): AudioEngineSnapshot {
    return {
      engineAvailable: this.engine.isAvailable(),
      engineVersion: this.engine.getVersion(),
      activePresetId: this.store.getActivePresetId(),
      recordingPureDirectLocked: this.recordingPureDirectLocked,
      config: this.getEffectiveConfig(),
      presets: this.store.listPresets(),
      devicePresetBindings: this.store.getDevicePresetBindings(),
      coreAudioDevices: this.engine.getDevices(),
      upnpDevices: this.upnpAdapter.listUpnpDevices(),
      telemetry: this.telemetry,
      loudnessStatus: this.loudnessScanner.getStatus(),
    };
  }

  updateConfig(config: AudioDspConfig): AudioEngineSnapshot {
    this.store.updateConfig(config);
    this.pushConfigToActiveBackend(this.getEffectiveConfig());
    return this.emitSnapshotNow();
  }

  savePreset(request: AudioSavePresetRequest): AudioEngineSnapshot {
    this.store.savePreset(request);
    this.pushConfigToActiveBackend(this.getEffectiveConfig());
    return this.emitSnapshotNow();
  }

  deletePreset(presetId: string): AudioEngineSnapshot {
    this.store.deletePreset(presetId);
    return this.emitSnapshotNow();
  }

  applyPreset(presetId: string): AudioEngineSnapshot {
    const applied = this.store.applyPreset(presetId);
    if (applied) this.pushConfigToActiveBackend(this.getEffectiveConfig());
    return this.emitSnapshotNow();
  }

  bindDevicePreset(request: AudioBindDevicePresetRequest): AudioEngineSnapshot {
    this.store.bindDevicePreset(request.zoneId, request.presetId);
    const currentZone = this.outputPort.getState().selectedZoneId;
    if (currentZone && currentZone === request.zoneId && request.presetId) {
      const applied = this.store.applyPreset(request.presetId);
      if (applied) this.pushConfigToActiveBackend(this.getEffectiveConfig());
    }
    return this.emitSnapshotNow();
  }

  setConvolutionIr(meta: {
    irFileId: string;
    irDisplayName: string;
    irSampleRateHz: number;
    irChannels: number;
    irFrames: number;
  }): AudioEngineSnapshot {
    this.store.setConvolutionIr(meta);
    this.pushConfigToActiveBackend(this.getEffectiveConfig());
    return this.emitSnapshotNow();
  }

  clearConvolutionIr(): AudioEngineSnapshot {
    this.store.clearConvolutionIr();
    this.pushConfigToActiveBackend(this.getEffectiveConfig());
    return this.emitSnapshotNow();
  }

  async refreshDevices(): Promise<AudioEngineSnapshot> {
    await this.engine.refreshDevices();
    this.tryRestorePersistedZone();
    return this.emitSnapshotNow();
  }

  async discoverUpnp(): Promise<AudioEngineSnapshot> {
    await this.upnpAdapter.discover();
    this.tryRestorePersistedZone();
    return this.emitSnapshotNow();
  }

  async addManualUpnp(request: AudioUpnpAddManualRequest): Promise<AudioEngineSnapshot> {
    await this.upnpAdapter.addManual(request);
    return this.emitSnapshotNow();
  }

  removeManualUpnp(udn: string): AudioEngineSnapshot {
    this.upnpAdapter.removeManual(udn);
    return this.emitSnapshotNow();
  }

  async startLoudnessScan(): Promise<AudioLoudnessStatus> {
    return this.loudnessScanner.start();
  }

  stopLoudnessScan(): AudioLoudnessStatus {
    return this.loudnessScanner.stop();
  }

  resetClipCounter(): AudioEngineTelemetry {
    this.engine.resetClips();
    this.telemetry = { ...this.telemetry, clippedSamples: 0 };
    this.emitSnapshotNow();
    return this.telemetry;
  }

  emitSnapshotNow(): AudioEngineSnapshot {
    if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = undefined;
    }
    const snap = this.getSnapshot();
    this.options.onSnapshotChanged?.(snap);
    return snap;
  }

  private emitSnapshotSoon(): void {
    if (this.emitThrottleTimer) return;
    this.emitThrottleTimer = setTimeout(() => {
      this.emitThrottleTimer = undefined;
      this.options.onSnapshotChanged?.(this.getSnapshot());
    }, 180);
    this.emitThrottleTimer.unref();
  }

  async shutdown(): Promise<void> {
    if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = undefined;
    }
    this.loudnessScanner.stop();
    await this.outputPort.shutdown();
    await this.engine.shutdown();
    this.loudnessStore.close();
  }
}
