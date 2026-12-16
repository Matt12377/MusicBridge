import type {
  AudioBindDevicePresetRequest,
  AudioDspConfig,
  AudioEngineSnapshot,
  AudioEngineTelemetry,
  AudioLoudnessStatus,
  AudioRoomCorrectionRuntimeConfig,
  AudioSavePresetRequest,
  AudioTrackLoudnessResult,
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
import { lookupLocalTrackRelativePath } from './local-loudness-candidates.js';
import { NativeCoreAudioAdapter, type LevelingGainResolver, type ResolvedLevelingInfo } from './native-output-adapter.js';
import { UpnpOutputAdapter } from '../upnp/upnp-output-adapter.js';

export interface AudioEngineCoordinatorOptions {
  binaryPath: string | null;
  ffmpegPath?: string | null;
  dataDirectory: string;
  roon: RoonAudioInputAdapter;
  logger: Logger;
  listLoudnessCandidates?: (signal?: AbortSignal, tracks?: ReadonlySet<string>) => Promise<readonly LoudnessScanCandidate[]>;
  shouldYieldLoudnessScan?: () => boolean;
  getLoudnessConcurrency?: () => number;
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
  private closed = false;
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
      options.getLoudnessConcurrency,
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
      ...(base.studioTone
        ? {
            studioTone: {
              ...base.studioTone,
              directSource: true,
              comparingOriginal: false,
            },
          }
        : {}),
    };
  }

  /**
   * Blueprint Step 91 + Gate B coexistence:
   * When Tape Recording (Gate B / Nakamichi Dragon / Sony 555ESG) starts, stop any active CoreAudio playback
   * to guarantee Hog Mode is released, AND lock DSP into Pure Direct zero-coloration bypass until recording ends!
   */
  async setRecordingPureDirectLock(locked: boolean): Promise<void> {
    if (this.recordingPureDirectLocked === locked) return;
    if (locked) {
      this.recordingPureDirectLocked = true;
      try {
        await this.nativeAdapter.releaseHardwareForRecording();
      } catch (err) {
        this.recordingPureDirectLocked = false;
        this.nativeAdapter.setRecordingLockHeld(false);
        throw err;
      }
    } else {
      this.recordingPureDirectLocked = false;
      this.nativeAdapter.setRecordingLockHeld(false);
    }
    this.pushConfigToActiveBackend(this.getEffectiveConfig());
    this.emitSnapshotNow();
  }

  isRecordingPureDirectLocked(): boolean {
    return this.recordingPureDirectLocked;
  }

  /** Apply or update Mousa 7.0 room correction overlay (audition / reverification / daily binding) cleanly. */
  applyRoomCorrectionRuntime(roomCorrection: AudioRoomCorrectionRuntimeConfig | undefined): void {
    const cur = this.store.getConfig();
    if (roomCorrection?.mode === 'temporary_audition') {
      // AC04: 落盘保存进入试听前的原始 DSP 配置，崩溃/重启后可自动恢复
      if (!this.store.getPreAuditionBackup() && cur.roomCorrection?.mode !== 'temporary_audition') {
        this.store.setPreAuditionBackup(cur);
      }
    } else if (this.store.getPreAuditionBackup()) {
      this.store.setPreAuditionBackup(null);
    }
    const next: AudioDspConfig = roomCorrection
      ? { ...cur, roomCorrection }
      : (() => {
          const copy = { ...cur };
          delete copy.roomCorrection;
          return copy;
        })();
    this.store.updateConfig(next);
    this.pushConfigToActiveBackend(this.getEffectiveConfig());
    this.emitSnapshotNow();
  }

  /** Atomically restore a saved pre-audition DSP config snapshot. */
  restoreDspConfigSnapshot(config: AudioDspConfig): void {
    this.store.setPreAuditionBackup(null);
    this.store.updateConfig(config);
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

  resolveTrackLevelingInfo(
    request: RoonPlayRequest,
    options?: { isLiveUpdate?: boolean; commitActiveContext?: boolean },
  ): ResolvedLevelingInfo {
    const config = this.getEffectiveConfig();
    const { metadata, mediaUrl } = request;
    const isNetease = mediaUrl.includes('/stream/') && !mediaUrl.includes('/local-stream/');
    const isCueSegment =
      (request.segmentStartMs !== undefined && request.segmentStartMs > 0) ||
      (request.segmentEndMs !== undefined && request.segmentEndMs > 0) ||
      Boolean(request.cueSegmentId);
    const segSuffix = isCueSegment ? `@${request.segmentStartMs ?? 0}-${request.segmentEndMs ?? 0}` : '';
    const baseTrackKey = metadata.id ? `track:${metadata.id}` : `title:${metadata.title}:${metadata.album}`;
    const primaryArtist = metadata.artists[0] ?? '';
    const scopedAlbumKey = metadata.album ? buildLoudnessAlbumKey(metadata.album, primaryArtist) : baseTrackKey;
    const unscopedAlbumKey = metadata.album ? buildLoudnessAlbumKey(metadata.album) : baseTrackKey;

    // Audit D02: Pre-staging next track (`commitActiveContext: false`) MUST compute its own
    // preferAlbumMode locally WITHOUT mutating activeTrackPreferAlbum or lastTrackAlbumKey!
    const shouldCommit = options?.commitActiveContext ?? !options?.isLiveUpdate;
    let preferAlbumMode: boolean;
    if (options?.isLiveUpdate) {
      preferAlbumMode = this.activeTrackPreferAlbum;
    } else {
      preferAlbumMode =
        request.preferAlbumLeveling !== undefined
          ? request.preferAlbumLeveling
          : this.lastTrackAlbumKey !== null && this.lastTrackAlbumKey === scopedAlbumKey;
      if (shouldCommit) {
        this.activeTrackPreferAlbum = preferAlbumMode;
        this.lastTrackAlbumKey = scopedAlbumKey;
      }
    }

    // R01 fix: for whole-disc CUE segments, look up segment-specific loudness keys FIRST
    // and NEVER let a parent whole-disc loudness measurement mask individual CUE segment loudness!
    const trackRecord = isCueSegment
      ? (request.cueSegmentId ? this.loudnessStore.getTrack(`cue:${request.cueSegmentId}`) : null) ??
        (request.cueSegmentId ? this.loudnessStore.getTrack(request.cueSegmentId) : null) ??
        (metadata.id ? this.loudnessStore.getTrack(`track:${metadata.id}${segSuffix}`) : null) ??
        (request.relativePath ? this.loudnessStore.getTrackByRelativePath(request.relativePath) : null)
      : this.loudnessStore.getTrack(baseTrackKey) ??
        (request.relativePath ? this.loudnessStore.getTrackByRelativePath(request.relativePath) : null);

    const albumSummary =
      this.loudnessStore.getAlbumSummary(scopedAlbumKey, unscopedAlbumKey) ??
      (trackRecord ? this.loudnessStore.getAlbumSummary(trackRecord.albumKey) : null);

    const levelingDb = computeEffectiveLevelingDb({
      config,
      track: trackRecord,
      album: albumSummary,
      isNetease,
      preferAlbumMode,
    });
    const sourceTruePeakDb = trackRecord
      ? trackRecord.truePeakDbtp
      : albumSummary
        ? albumSummary.truePeakDbtp
        : undefined;
    return {
      levelingDb,
      ...(typeof sourceTruePeakDb === 'number' && Number.isFinite(sourceTruePeakDb) ? { sourceTruePeakDb } : {}),
    };
  }

  resolveTrackLevelingDb(
    request: RoonPlayRequest,
    options?: { isLiveUpdate?: boolean; commitActiveContext?: boolean },
  ): number {
    return this.resolveTrackLevelingInfo(request, options).levelingDb;
  }

  getTrackLoudness(trackId: string, relativePath?: string): AudioTrackLoudnessResult {
    const trimmed = trackId.trim();
    if (!trimmed) return { found: false };

    let coreId = trimmed;
    let record = null;
    if (trimmed.startsWith('cue:')) {
      coreId = trimmed.slice(4);
      record = this.loudnessStore.getTrack(trimmed) ?? this.loudnessStore.getTrack(coreId);
    } else {
      const mobileMatch =
        /^(?:mt|lt):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[0-9a-f-]+$/iu.exec(
          trimmed,
        );
      coreId = mobileMatch
        ? mobileMatch[1]!
        : trimmed.startsWith('track:')
          ? trimmed.slice('track:'.length)
          : trimmed;

      record =
        this.loudnessStore.getTrack(`track:${coreId}`) ??
        this.loudnessStore.getTrack(trimmed) ??
        (coreId !== trimmed ? this.loudnessStore.getTrack(coreId) : null);
    }

    const resolvedRel =
      relativePath && relativePath.trim().length > 0
        ? relativePath.trim()
        : !record && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(coreId)
          ? lookupLocalTrackRelativePath(this.options.dataDirectory, coreId)
          : null;

    if (!record && resolvedRel) {
      const normRel = resolvedRel.normalize('NFC');
      record =
        this.loudnessStore.getTrackByRelativePath(normRel) ??
        this.loudnessStore.getTrack(`rel:${normRel}`);
    }

    if (!record || !Number.isFinite(record.integratedLufs) || record.integratedLufs <= -65) {
      return { found: false };
    }

    const albumSummary = record.albumKey ? this.loudnessStore.getAlbumSummary(record.albumKey) : null;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    return {
      found: true,
      integratedLufs: round2(record.integratedLufs),
      ...(Number.isFinite(record.truePeakDbtp) ? { truePeakDbtp: round2(record.truePeakDbtp) } : {}),
      ...(albumSummary && Number.isFinite(albumSummary.integratedLufs) && albumSummary.integratedLufs > -65
        ? {
            albumIntegratedLufs: round2(albumSummary.integratedLufs),
            ...(Number.isFinite(albumSummary.truePeakDbtp)
              ? { albumTruePeakDbtp: round2(albumSummary.truePeakDbtp) }
              : {}),
          }
        : {}),
    };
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

  async startLoudnessScan(tracks?: ReadonlySet<string>): Promise<AudioLoudnessStatus> {
    return this.loudnessScanner.start(tracks);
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
    if (!this.closed) {
      this.options.onSnapshotChanged?.(snap);
    }
    return snap;
  }

  private emitSnapshotSoon(): void {
    if (this.closed || this.emitThrottleTimer) return;
    this.emitThrottleTimer = setTimeout(() => {
      this.emitThrottleTimer = undefined;
      if (this.closed) return;
      this.options.onSnapshotChanged?.(this.getSnapshot());
    }, 180);
    this.emitThrottleTimer.unref();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = undefined;
    }
    this.loudnessScanner.stop();
    await this.outputPort.shutdown();
    if (this.emitThrottleTimer) {
      clearTimeout(this.emitThrottleTimer);
      this.emitThrottleTimer = undefined;
    }
    await this.engine.shutdown();
    this.loudnessStore.close();
  }
}
