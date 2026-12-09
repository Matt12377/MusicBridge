import { randomUUID } from 'node:crypto';
import type {
  AudioCoreAudioDevice,
  AudioDspConfig,
  AudioEngineTelemetry,
  LocalPlayTarget,
  PublicRoonZone,
  VolumeRequest,
  VolumeSnapshot,
} from '@music-bridge/contracts';
import { createEmptyAudioEngineTelemetry } from '@music-bridge/contracts';
import type {
  RoonGaplessAdvanceEvent,
  RoonNativePlaybackState,
  RoonOperationOptions,
  RoonPlayRequest,
  RoonPlaybackObservation,
  RoonPort,
  RoonState,
  RoonTerminalReason,
  RoonTimeEvent,
} from '../roon/types.js';
import { BridgeError } from '../shared/errors.js';
import {
  AudioEngineProcess,
  rawToPublicTelemetry,
  type NativeEngineRawTelemetry,
} from './engine-process.js';
import type { AudioDspStore } from './dsp-store.js';

export interface ResolvedLevelingInfo {
  levelingDb: number;
  sourceTruePeakDb?: number | undefined;
}

export interface LevelingGainResolver {
  resolveTrackLevelingDb(
    request: RoonPlayRequest,
    options?: { isLiveUpdate?: boolean; commitActiveContext?: boolean },
  ): number;
  resolveTrackLevelingInfo?(
    request: RoonPlayRequest,
    options?: { isLiveUpdate?: boolean; commitActiveContext?: boolean },
  ): ResolvedLevelingInfo;
}

interface StagedNextCoreAudioTrack {
  sessionId: string;
  request: RoonPlayRequest;
  levelingDb: number;
  sourceTruePeakDb?: number | undefined;
}

export class NativeCoreAudioAdapter implements RoonPort {
  private selectedZoneId: string | undefined;
  private transportState: RoonNativePlaybackState = 'stopped';
  private activeSessionId: string | undefined;
  private activeGeneration = 0;
  private revision = 0;
  private positionMs = 0;
  private activeRequest: RoonPlayRequest | undefined;
  private activeLevelingDb = 0;
  private activeSourceTruePeakDb: number | undefined;
  private stagedNext: StagedNextCoreAudioTrack | undefined;
  /** Defensive fallback if a mock/older engine emits ended(A) right before state(B, playing). */
  private pendingPromotedCandidate: StagedNextCoreAudioTrack | undefined;
  private recordingLockHeld = false;
  private terminalHandler: ((reason: RoonTerminalReason) => void) | undefined;
  private timeHandler: ((event: RoonTimeEvent) => void) | undefined;
  private gaplessAdvanceHandler: ((event: RoonGaplessAdvanceEvent) => void) | undefined;
  private telemetryChangeHandler: ((telemetry: AudioEngineTelemetry) => void) | undefined;
  private configChangeHandler: (() => void) | undefined;
  private detachListener: (() => void) | undefined;

  constructor(
    private readonly engine: AudioEngineProcess,
    private readonly store: AudioDspStore,
    private readonly levelingResolver?: LevelingGainResolver,
    private readonly getEffectiveConfig?: () => AudioDspConfig,
    private readonly getFfmpegPath?: () => string | null,
  ) {
    this.detachListener = this.engine.addListener({
      onState: (sessionId, state) => this.handleEngineState(sessionId, state),
      onTelemetry: (raw) => this.handleEngineTelemetry(raw),
      onTrackPromoted: (fromSessionId, toSessionId) => this.handleEngineTrackPromoted(fromSessionId, toSessionId),
      onEnded: (sessionId) => this.handleEngineEnded(sessionId),
      onError: (sessionId, message) => this.handleEngineError(sessionId, message),
    });
  }

  private effectiveConfig(): AudioDspConfig {
    return this.getEffectiveConfig ? this.getEffectiveConfig() : this.store.getConfig();
  }

  setTelemetryHandler(handler: (telemetry: AudioEngineTelemetry) => void): void {
    this.telemetryChangeHandler = handler;
  }

  setConfigChangeHandler(handler: () => void): void {
    this.configChangeHandler = handler;
  }

  listZones(): PublicRoonZone[] {
    return this.engine.getDevices().map((dev) => ({
      zoneId: dev.zoneId,
      displayName: `[本机直出] ${dev.name}`,
      selected: dev.zoneId === this.selectedZoneId,
      seekAllowed: true,
    }));
  }

  hasZone(zoneId: string): boolean {
    return zoneId.startsWith('mousa-dac:') && this.engine.getDevices().some((d) => d.zoneId === zoneId);
  }

  selectZone(zoneId: string): void {
    if (!this.hasZone(zoneId)) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', '找不到指定的本机音频设备', { httpStatus: 404 });
    }
    if (this.selectedZoneId !== zoneId) {
      this.selectedZoneId = zoneId;
      this.revision++;
    }
  }

  deselectZone(): void {
    this.selectedZoneId = undefined;
  }

  getSelectedDevice(): AudioCoreAudioDevice | undefined {
    if (!this.selectedZoneId) return undefined;
    return this.engine.getDevices().find((d) => d.zoneId === this.selectedZoneId);
  }

  pushLiveDspUpdate(config: AudioDspConfig): void {
    if (!this.activeSessionId) return;
    const irPath = this.store.resolveSafeIrPath(config.convolution.irFileId);
    let levelingDb = this.activeLevelingDb;
    let sourceTruePeakDb = this.activeSourceTruePeakDb;
    if (this.activeRequest) {
      if (this.levelingResolver?.resolveTrackLevelingInfo) {
        const info = this.levelingResolver.resolveTrackLevelingInfo(this.activeRequest, { isLiveUpdate: true });
        levelingDb = info.levelingDb;
        sourceTruePeakDb = info.sourceTruePeakDb;
      } else if (this.levelingResolver) {
        levelingDb = this.levelingResolver.resolveTrackLevelingDb(this.activeRequest, { isLiveUpdate: true });
      }
    }
    this.activeLevelingDb = levelingDb;
    this.activeSourceTruePeakDb = sourceTruePeakDb;
    this.engine.updateDsp(config, levelingDb, irPath, sourceTruePeakDb);

    // Audit D01/D02: Keep pre-staged next track's leveling synced with updated config (targetLufs/mode)
    // WITHOUT mutating active track A's leveling context!
    if (this.stagedNext) {
      const stagedLvl = this.levelingResolver?.resolveTrackLevelingInfo
        ? this.levelingResolver.resolveTrackLevelingInfo(this.stagedNext.request, { isLiveUpdate: false, commitActiveContext: false })
        : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(this.stagedNext.request, { isLiveUpdate: false, commitActiveContext: false }) ?? this.stagedNext.levelingDb };
      this.stagedNext.levelingDb = stagedLvl.levelingDb;
      this.stagedNext.sourceTruePeakDb = stagedLvl.sourceTruePeakDb;
      this.engine.updateQueuedLeveling?.(this.stagedNext.sessionId, stagedLvl.levelingDb, stagedLvl.sourceTruePeakDb);
    }
  }

  setRecordingLockHeld(locked: boolean): void {
    this.recordingLockHeld = locked;
  }

  /** Immediately stops playback & awaits CoreAudio Hog Mode release ack so Gate B Tape Recording has clean HAL access. */
  async releaseHardwareForRecording(): Promise<void> {
    this.recordingLockHeld = true;
    if (this.activeSessionId || this.transportState !== 'stopped') {
      await this.stop();
    } else {
      const ack = await this.engine.stopAndWait(2_500);
      if (!ack) {
        throw new BridgeError('ROON_ACTION_BLOCKED', '本机播放引擎未在限定时间内确认释放音频设备，已阻止启动录音。', { httpStatus: 409 });
      }
    }
  }

  captureLocalTarget(): { target: LocalPlayTarget; isCurrent(): boolean } | null {
    if (!this.selectedZoneId) return null;
    const capturedZone = this.selectedZoneId;
    return {
      target: { core_id: 'mousa-local-audio', zone_id: capturedZone },
      isCurrent: () => this.selectedZoneId === capturedZone,
    };
  }

  setTerminalHandler(handler: (reason: RoonTerminalReason) => void): void {
    this.terminalHandler = handler;
  }

  setTimeHandler(handler: (event: RoonTimeEvent) => void): void {
    this.timeHandler = handler;
  }

  setGaplessAdvanceHandler(handler: (event: RoonGaplessAdvanceEvent) => void): void {
    this.gaplessAdvanceHandler = handler;
  }

  async start(): Promise<void> {
    await this.engine.refreshDevices();
  }

  async stop(_options?: RoonOperationOptions): Promise<void> {
    const prev = this.activeRequest;
    const prevGen = this.activeGeneration;
    this.stagedNext = undefined;
    this.pendingPromotedCandidate = undefined;
    this.activeSessionId = undefined;
    this.activeRequest = undefined;
    this.activeSourceTruePeakDb = undefined;
    this.transportState = 'stopped';
    this.positionMs = 0;
    this.revision++;
    const ack = await this.engine.stopAndWait(2_500);
    if (prev?.onLocalSession) {
      prev.onLocalSession({
        event: 'ENDED',
        generation: prevGen,
        isConfirmed: () => true,
        isOwned: () => false,
      });
    }
    const idle = createEmptyAudioEngineTelemetry();
    this.engine.setTelemetry(idle);
    this.telemetryChangeHandler?.(idle);
    if (!ack && this.recordingLockHeld) {
      throw new BridgeError('ROON_ACTION_BLOCKED', '本机播放引擎未能及时确认释放 DAC 独占，已中止设备交接。', { httpStatus: 409 });
    }
  }

  async shutdown(): Promise<void> {
    await this.stop();
    this.detachListener?.();
    this.detachListener = undefined;
  }

  async play(request: RoonPlayRequest): Promise<void> {
    if (this.recordingLockHeld) {
      throw new BridgeError('ROON_ACTION_BLOCKED', '磁带录音正在独占本机 DAC，录音结束后方可恢复本机播放。', { httpStatus: 409 });
    }
    const device = this.getSelectedDevice();
    if (!device) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', '请先选择本机音频输出设备', { httpStatus: 409 });
    }
    if (!this.engine.isAvailable()) {
      throw new BridgeError('INTERNAL_ERROR', '原生音频引擎尚未就绪', { httpStatus: 503 });
    }
    request.assertCurrent?.();

    const sessionId = randomUUID();
    const generation = ++this.activeGeneration;
    this.stagedNext = undefined;
    this.pendingPromotedCandidate = undefined;
    this.activeSessionId = sessionId;
    this.activeRequest = request;
    this.transportState = 'loading';
    this.positionMs = 0;
    this.revision++;

    const config = this.effectiveConfig();
    const irPath = this.store.resolveSafeIrPath(config.convolution.irFileId);
    const resolvedLeveling = this.levelingResolver?.resolveTrackLevelingInfo
      ? this.levelingResolver.resolveTrackLevelingInfo(request, { isLiveUpdate: false, commitActiveContext: true })
      : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(request, { isLiveUpdate: false, commitActiveContext: true }) ?? 0 };
    const levelingDb = resolvedLeveling.levelingDb;
    const sourceTruePeakDb = resolvedLeveling.sourceTruePeakDb;
    this.activeLevelingDb = levelingDb;
    this.activeSourceTruePeakDb = sourceTruePeakDb;

    request.onDispatch?.();
    request.onLocalSession?.({
      event: 'DISPATCHED',
      generation,
      sessionId,
      isConfirmed: () => this.activeSessionId === sessionId,
      isOwned: () => this.activeSessionId === sessionId,
    });

    const extMatch = request.mediaUrl.match(/\.([a-z0-9]+)(?:$|\?)/iu);
    const formatHint = request.formatHint?.trim().replace(/^\./u, '') || extMatch?.[1] || '';
    const ffmpegPath = this.getFfmpegPath?.() ?? undefined;

    // Register wait listener BEFORE sending play command so fast startup/error events are never missed!
    let settled = false;
    let resolveWait!: () => void;
    let rejectWait!: (err: unknown) => void;
    const waitPromise = new Promise<void>((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
    });

    const cleanupWait = () => {
      clearTimeout(timeout);
      detach();
      request.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupWait();
      rejectWait(new BridgeError('BAD_REQUEST', '播放已取消', { httpStatus: 409, details: { reason: 'operation_cancelled' } }));
    };
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupWait();
      rejectWait(new BridgeError('ROON_TIMEOUT', '本机音频引擎启动超时', { httpStatus: 504 }));
    }, 12_000);
    timeout.unref();

    const detach = this.engine.addListener({
      onState: (sid, st) => {
        if (settled || sid !== sessionId) return;
        if (st === 'playing') {
          settled = true;
          cleanupWait();
          resolveWait();
        }
      },
      onError: (sid, msg) => {
        if (settled || (sid !== '*' && sid !== sessionId)) return;
        settled = true;
        cleanupWait();
        rejectWait(new BridgeError('ROON_MEDIA_ERROR', msg, { httpStatus: 502 }));
      },
      onStopped: () => {
        if (settled || this.activeSessionId === sessionId) return;
        settled = true;
        cleanupWait();
        rejectWait(new BridgeError('BAD_REQUEST', '播放已停止', { httpStatus: 409, details: { reason: 'operation_cancelled' } }));
      },
    });
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const started = await this.engine.play({
      sessionId,
      mediaUrl: request.mediaUrl,
      formatHint,
      ...(request.localFilePath ? { localFilePath: request.localFilePath } : {}),
      ...(ffmpegPath ? { ffmpegPath } : {}),
      outputMode: 'coreaudio',
      deviceUid: device.uid,
      ...(request.segmentStartMs !== undefined && request.segmentStartMs > 0 ? { startPositionMs: request.segmentStartMs } : {}),
      ...(request.segmentEndMs !== undefined && request.segmentEndMs > 0 ? { endPositionMs: request.segmentEndMs } : {}),
      dsp: config,
      effectiveLevelingDb: levelingDb,
      ...(sourceTruePeakDb !== undefined ? { sourceTruePeakDb } : {}),
      resolvedIrPath: irPath,
    });
    if (!started) {
      if (!settled) {
        settled = true;
        cleanupWait();
      }
      this.activeSessionId = undefined;
      this.activeRequest = undefined;
      this.transportState = 'stopped';
      throw new BridgeError('ROON_MEDIA_ERROR', '无法启动本机原生音频输出', { httpStatus: 502 });
    }

    request.onStartupStage?.('roon-session-began');
    request.onLocalSession?.({
      event: 'SESSION',
      generation,
      sessionId,
      isConfirmed: () => this.activeSessionId === sessionId,
      isOwned: () => this.activeSessionId === sessionId,
    });

    await waitPromise;

    request.onStartupStage?.('roon-playing');
    request.onLocalSession?.({
      event: 'PLAYING',
      generation,
      sessionId,
      isConfirmed: () => this.activeSessionId === sessionId,
      isOwned: () => this.activeSessionId === sessionId,
    });
  }

  /** Audit #14 / D01 / D02 / D03: Pre-stage the next queue item into native CoreAudio's gapless pipeline. */
  async queueNext(request: RoonPlayRequest): Promise<boolean> {
    if (this.recordingLockHeld || !this.activeSessionId) return false;
    const dev = this.getSelectedDevice();
    if (!dev) return false;
    const config = this.effectiveConfig();
    const irPath = this.store.resolveSafeIrPath(config.convolution.irFileId);
    // Audit D02: Compute next track leveling WITHOUT mutating active track's leveling context!
    const resolvedLeveling = this.levelingResolver?.resolveTrackLevelingInfo
      ? this.levelingResolver.resolveTrackLevelingInfo(request, { isLiveUpdate: false, commitActiveContext: false })
      : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(request, { isLiveUpdate: false, commitActiveContext: false }) ?? 0 };
    const levelingDb = resolvedLeveling.levelingDb;
    const sourceTruePeakDb = resolvedLeveling.sourceTruePeakDb;
    const ffmpegPath = this.getFfmpegPath?.() ?? undefined;
    const nextSessionId = `ca-next-${randomUUID().slice(0, 12)}`;
    const candidate: StagedNextCoreAudioTrack = {
      sessionId: nextSessionId,
      request,
      levelingDb,
      sourceTruePeakDb,
    };
    this.stagedNext = candidate;
    this.pendingPromotedCandidate = undefined;
    const ok = this.engine.queueNext({
      sessionId: nextSessionId,
      mediaUrl: request.mediaUrl,
      ...(request.formatHint ? { formatHint: request.formatHint } : {}),
      ...(request.localFilePath ? { localFilePath: request.localFilePath } : {}),
      ...(ffmpegPath ? { ffmpegPath } : {}),
      outputMode: 'coreaudio',
      deviceUid: dev.uid,
      ...(request.segmentStartMs !== undefined && request.segmentStartMs > 0 ? { startPositionMs: request.segmentStartMs } : {}),
      ...(request.segmentEndMs !== undefined && request.segmentEndMs > 0 ? { endPositionMs: request.segmentEndMs } : {}),
      dsp: config,
      effectiveLevelingDb: levelingDb,
      ...(sourceTruePeakDb !== undefined ? { sourceTruePeakDb } : {}),
      resolvedIrPath: irPath,
    });
    if (!ok && this.stagedNext === candidate) {
      this.stagedNext = undefined;
    }
    return ok;
  }

  async cancelQueuedNext(): Promise<void> {
    this.stagedNext = undefined;
    this.pendingPromotedCandidate = undefined;
    this.engine.cancelNext();
  }

  async pause(_options?: RoonOperationOptions): Promise<void> {
    if (!this.activeSessionId) return;
    this.engine.pause();
    this.transportState = 'paused';
    this.revision++;
    this.activeRequest?.onLocalSession?.({
      event: 'PAUSED',
      generation: this.activeGeneration,
      sessionId: this.activeSessionId,
      isConfirmed: () => true,
      isOwned: () => true,
    });
  }

  async resume(_options?: RoonOperationOptions): Promise<void> {
    if (!this.activeSessionId) return;
    this.engine.resume();
    this.transportState = 'playing';
    this.revision++;
    this.activeRequest?.onLocalSession?.({
      event: 'PLAYING',
      generation: this.activeGeneration,
      sessionId: this.activeSessionId,
      isConfirmed: () => true,
      isOwned: () => true,
    });
  }

  async seek(positionMs: number, _options?: RoonOperationOptions): Promise<void> {
    if (!this.activeSessionId) return;
    this.positionMs = Math.max(0, Math.round(positionMs));
    this.revision++;
    this.engine.seek(this.positionMs);
    if (this.selectedZoneId) {
      this.timeHandler?.({
        positionMs: this.positionMs,
        source: 'audio-input',
        zoneId: this.selectedZoneId,
        revision: this.revision,
        playbackEpoch: this.activeGeneration,
      });
    }
  }

  getVolume(): VolumeSnapshot {
    const dev = this.getSelectedDevice();
    if (!dev) return { zoneId: '', outputs: [] };
    const cfg = this.effectiveConfig();
    if (cfg.output.pureDirect) {
      return {
        zoneId: dev.zoneId,
        outputs: [],
      };
    }
    return {
      zoneId: dev.zoneId,
      outputs: [
        {
          outputId: dev.uid,
          name: `${dev.name}（数字电平 dB）`,
          type: 'db',
          min: -80,
          max: 0,
          step: 0.5,
          value: cfg.output.softwareVolumeDb,
          muted: cfg.output.softwareVolumeDb <= -79.5,
        },
      ],
    };
  }

  async setVolume(request: VolumeRequest): Promise<VolumeSnapshot> {
    const dev = this.getSelectedDevice();
    if (!dev) return { zoneId: '', outputs: [] };
    if (request.zoneId && request.zoneId !== dev.zoneId) return this.getVolume();
    if (request.outputId && request.outputId !== dev.uid) return this.getVolume();

    const cfg = this.effectiveConfig();
    if (cfg.output.pureDirect) return this.getVolume();
    let nextDb = cfg.output.softwareVolumeDb;
    if (request.how === 'absolute') {
      nextDb = Math.max(-80, Math.min(0, request.value));
    } else if (request.how === 'relative') {
      nextDb = Math.max(-80, Math.min(0, nextDb + request.value));
    }
    // Preserve activePresetId when adjusting software volume AND notify coordinator!
    const updated = this.store.updateSoftwareVolume(nextDb);
    this.pushLiveDspUpdate(updated);
    this.configChangeHandler?.();
    return this.getVolume();
  }

  getSelectedZonePlaybackState(): RoonNativePlaybackState | undefined {
    return this.selectedZoneId ? this.transportState : undefined;
  }

  getSelectedZonePlaybackObservation(): RoonPlaybackObservation | undefined {
    if (!this.selectedZoneId) return undefined;
    return {
      revision: this.revision,
      zoneId: this.selectedZoneId,
      state: this.transportState,
      positionMs: this.positionMs,
      ...(this.activeRequest
        ? {
            nowPlaying: {
              title: this.activeRequest.metadata.title,
              artist: this.activeRequest.metadata.artists.join(' / '),
              album: this.activeRequest.metadata.album,
              ...(this.activeRequest.metadata.durationMs !== undefined ? { durationMs: this.activeRequest.metadata.durationMs } : {}),
            },
          }
        : {}),
      canNext: true,
      canPrevious: true,
    };
  }

  getActivePlaybackEpoch(): number | undefined {
    return this.activeSessionId ? this.activeGeneration : undefined;
  }

  getState(): RoonState {
    const dev = this.getSelectedDevice();
    return {
      status: this.transportState === 'playing' ? 'playing' : this.transportState === 'paused' ? 'paused' : 'ready',
      coreName: 'Mousa 本机音频引擎',
      ...(dev ? { selectedZoneId: dev.zoneId, selectedZoneName: `[本机直出] ${dev.name}` } : {}),
      transportState: this.transportState,
      canPause: this.transportState === 'playing',
      canResume: this.transportState === 'paused',
    };
  }

  /** Audit D03: Atomically promote a pre-staged gapless next track to active playback without losing control! */
  private promoteStagedTrack(staged: StagedNextCoreAudioTrack, fromSessionId: string, nextState: RoonNativePlaybackState): void {
    const prevReq = this.activeRequest;
    const prevGen = this.activeGeneration;
    this.stagedNext = undefined;
    this.pendingPromotedCandidate = undefined;
    const generation = ++this.activeGeneration;
    this.activeSessionId = staged.sessionId;
    this.activeRequest = staged.request;
    this.transportState = nextState;
    this.positionMs = 0;
    this.revision++;

    // Audit D02: Commit B's leveling context ONLY now at actual handoff!
    const committed = this.levelingResolver?.resolveTrackLevelingInfo
      ? this.levelingResolver.resolveTrackLevelingInfo(staged.request, { isLiveUpdate: false, commitActiveContext: true })
      : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(staged.request, { isLiveUpdate: false, commitActiveContext: true }) ?? staged.levelingDb };
    this.activeLevelingDb = committed.levelingDb;
    this.activeSourceTruePeakDb = committed.sourceTruePeakDb ?? staged.sourceTruePeakDb;

    if (prevReq && fromSessionId) {
      prevReq.onLocalSession?.({
        event: 'ENDED',
        generation: prevGen,
        sessionId: fromSessionId,
        isConfirmed: () => true,
        isOwned: () => false,
      });
    }
    staged.request.onLocalSession?.({
      event: 'SESSION',
      generation,
      sessionId: staged.sessionId,
      isConfirmed: () => this.activeSessionId === staged.sessionId,
      isOwned: () => this.activeSessionId === staged.sessionId,
    });
    if (nextState === 'playing') {
      staged.request.onLocalSession?.({
        event: 'PLAYING',
        generation,
        sessionId: staged.sessionId,
        isConfirmed: () => this.activeSessionId === staged.sessionId,
        isOwned: () => this.activeSessionId === staged.sessionId,
      });
    }
    this.gaplessAdvanceHandler?.({
      fromSessionId,
      toSessionId: staged.sessionId,
      request: staged.request,
      generation,
    });
  }

  private handleEngineTrackPromoted(fromSessionId: string, toSessionId: string): void {
    if (fromSessionId !== this.activeSessionId) return;
    const staged = this.stagedNext;
    if (!staged || staged.sessionId !== toSessionId) return;
    this.promoteStagedTrack(staged, fromSessionId, 'loading');
  }

  private handleEngineState(sessionId: string, state: 'preparing' | 'playing' | 'paused'): void {
    const mapped: RoonNativePlaybackState = state === 'preparing' ? 'loading' : state;
    if (this.stagedNext && this.stagedNext.sessionId === sessionId) {
      this.promoteStagedTrack(this.stagedNext, this.activeSessionId ?? '', mapped);
      return;
    }
    if (this.pendingPromotedCandidate && this.pendingPromotedCandidate.sessionId === sessionId) {
      this.promoteStagedTrack(this.pendingPromotedCandidate, '', mapped);
      return;
    }
    if (sessionId !== this.activeSessionId) return;
    const prevState = this.transportState;
    this.transportState = mapped;
    this.revision++;
    if (mapped === 'playing' && prevState !== 'playing') {
      this.activeRequest?.onLocalSession?.({
        event: 'PLAYING',
        generation: this.activeGeneration,
        sessionId,
        isConfirmed: () => this.activeSessionId === sessionId,
        isOwned: () => this.activeSessionId === sessionId,
      });
    }
  }

  private handleEngineTelemetry(raw: NativeEngineRawTelemetry): void {
    if (raw.sessionId !== this.activeSessionId || !this.selectedZoneId) return;
    this.positionMs = raw.positionMs;
    const config = this.effectiveConfig();
    const state: AudioEngineTelemetry['state'] =
      this.transportState === 'playing'
        ? 'playing'
        : this.transportState === 'paused'
          ? 'paused'
          : this.transportState === 'loading'
            ? 'preparing'
            : 'idle';
    const pub = rawToPublicTelemetry(raw, this.selectedZoneId, state, config);
    this.engine.setTelemetry(pub);
    this.telemetryChangeHandler?.(pub);

    this.timeHandler?.({
      positionMs: raw.positionMs,
      source: 'audio-input',
      zoneId: this.selectedZoneId,
      revision: this.revision,
      playbackEpoch: this.activeGeneration,
      ...(this.activeRequest
        ? {
            nowPlaying: {
              title: this.activeRequest.metadata.title,
              artist: this.activeRequest.metadata.artists.join(' / '),
              album: this.activeRequest.metadata.album,
              ...((raw.durationMs || this.activeRequest.metadata.durationMs) !== undefined
                ? { durationMs: raw.durationMs || this.activeRequest.metadata.durationMs! }
                : {}),
            },
          }
        : {}),
    });
  }

  private handleEngineEnded(sessionId: string): void {
    if (sessionId !== this.activeSessionId) return;
    const req = this.activeRequest;
    const gen = this.activeGeneration;
    // Preserve candidate briefly in case a legacy/mock engine emits ended(A) right before state(B, playing).
    this.pendingPromotedCandidate = this.stagedNext;
    this.stagedNext = undefined;
    this.activeSessionId = undefined;
    this.activeRequest = undefined;
    this.transportState = 'stopped';
    this.revision++;
    req?.onLocalSession?.({
      event: 'ENDED',
      generation: gen,
      sessionId,
      isConfirmed: () => true,
      isOwned: () => false,
    });
    this.terminalHandler?.('ended');
  }

  private handleEngineError(sessionId: string, _message: string): void {
    if (!this.activeSessionId || (sessionId !== '*' && sessionId !== this.activeSessionId)) return;
    const req = this.activeRequest;
    const gen = this.activeGeneration;
    const prevSid = this.activeSessionId;
    this.stagedNext = undefined;
    this.pendingPromotedCandidate = undefined;
    this.activeSessionId = undefined;
    this.activeRequest = undefined;
    this.transportState = 'stopped';
    this.revision++;
    req?.onLocalSession?.({
      event: 'ENDED',
      generation: gen,
      sessionId: prevSid,
      isConfirmed: () => true,
      isOwned: () => false,
    });
    const errTel: AudioEngineTelemetry = {
      ...this.engine.getTelemetry(),
      state: 'error',
    };
    this.engine.setTelemetry(errTel);
    this.telemetryChangeHandler?.(errTel);
    this.terminalHandler?.('media_error');
  }
}
