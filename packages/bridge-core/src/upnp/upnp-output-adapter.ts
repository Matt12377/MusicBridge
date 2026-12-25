import { randomUUID } from 'node:crypto';
import type {
  AudioDspConfig,
  AudioEngineTelemetry,
  AudioUpnpDevice,
  LocalPlayTarget,
  PublicRoonZone,
  VolumeRequest,
  VolumeSnapshot,
} from '@music-bridge/contracts';
import { createEmptyAudioEngineTelemetry } from '@music-bridge/contracts';
import type { AudioDspStore } from '../audio-engine/dsp-store.js';
import {
  AudioEngineProcess,
  countActivePeqBands,
  rawToPublicTelemetry,
  serializeDspForNative,
  type NativeEngineRawTelemetry,
} from '../audio-engine/engine-process.js';
import type { LevelingGainResolver } from '../audio-engine/native-output-adapter.js';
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
import type { Logger } from '../shared/logger.js';
import {
  discoverLanUpnpRenderers,
  probeManualUpnpRenderer,
  type DiscoveredUpnpRenderer,
} from './ssdp-discovery.js';
import { UpnpRendererClient } from './upnp-client.js';
import { UpnpMediaServer } from './upnp-media-server.js';

function mimeTypeForHint(hint: string): string {
  switch (hint.toLowerCase().replace(/^\./u, '')) {
    case 'flac': return 'audio/flac';
    case 'wav':
    case 'wave': return 'audio/wav';
    case 'aif':
    case 'aiff': return 'audio/aiff';
    case 'm4a':
    case 'alac': return 'audio/mp4';
    case 'mp3': return 'audio/mpeg';
    case 'aac': return 'audio/aac';
    case 'dsf': return 'audio/x-dsf';
    case 'dff': return 'audio/x-dff';
    case 'ogg':
    case 'opus': return 'audio/ogg';
    default: return 'audio/flac';
  }
}

function isLosslessFormatHint(formatHint: string): boolean {
  const lower = formatHint.toLowerCase().replace(/^\./u, '');
  return !['mp3', 'aac', 'ogg', 'opus', 'wma'].includes(lower);
}

function isDspProcessingNeeded(config: AudioDspConfig, levelingDb: number, hasIr: boolean): boolean {
  // Safety invariant (#01): active software attenuation (< -0.05 dB) MUST NOT be bypassed even in Pure Direct!
  const volActive = config.output.softwareVolumeDb < -0.05;
  const levelActive = config.volumeLeveling.enabled && Math.abs(levelingDb) > 0.05;
  const rateCapActive = config.output.maxSampleRateHz > 0;
  if (config.studioTone && !config.roomCorrection?.enabled) {
    // Unified Pro Studio Tone mode:
    // - Whenever Direct Source is OFF, stay on the live 24-bit FLAC DSP stream (ProToneDsp64 performs bit-exact
    //   zero-touch bypass when flat), so dragging any slider from 0 -> +X -> 0 or toggling A/B NEVER re-opens
    //   or interrupts the UPnP stream on Aurender N200!
    // - When Direct Source is ON, only use DSP stream if EBU R128 volume leveling, software volume, or rate cap is active.
    if (!config.studioTone.directSource) return true;
    return levelActive || volActive || rateCapActive;
  }
  if (config.output.pureDirect) return volActive;
  const peqActive = countActivePeqBands(config) > 0;
  const loudActive =
    config.loudness.enabled &&
    (config.loudness.mode === 'volume_dynamic'
      ? config.output.softwareVolumeDb < config.loudness.referenceVolumeDb - 0.1
      : config.loudness.tier !== 'off');
  const convActive = config.convolution.enabled && hasIr;
  const manualHeadroomActive = config.headroom.mode === 'manual' && config.headroom.manualDb < -0.05;
  return peqActive || loudActive || convActive || levelActive || volActive || manualHeadroomActive || rateCapActive;
}

function requiresDecodedStream(
  request: RoonPlayRequest,
  formatHint: string,
  device?: Pick<DiscoveredUpnpRenderer, 'supportsDsd'>,
): boolean {
  // CUE 分段、APE/WV/OGG/OPUS，以及目标网播不支持原生 DSD 时的 DSF/DFF 均必须经无损解码流输出，避免直通失败。
  if ((request.segmentStartMs ?? 0) > 0 || (request.segmentEndMs ?? 0) > 0) return true;
  const lower = formatHint.toLowerCase().replace(/^\./u, '');
  if (lower === 'ape' || lower === 'wv' || lower === 'ogg' || lower === 'opus') return true;
  if ((lower === 'dsf' || lower === 'dff' || lower === 'dsd') && device && !device.supportsDsd) return true;
  return false;
}

function isUpnpTrackUriMatch(observedUri: string | undefined, expectedUrl: string): boolean {
  if (!observedUri || !expectedUrl) return false;
  const a = observedUri.trim();
  const b = expectedUrl.trim();
  if (a === b) return true;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.pathname === ub.pathname && ua.host.toLowerCase() === ub.host.toLowerCase();
  } catch {
    return false;
  }
}

interface StagedNextUpnpTrack {
  sessionId: string;
  request: RoonPlayRequest;
  token: string;
  publicUrl: string;
  useDspStream: boolean;
  levelingDb: number;
  sourceTruePeakDb?: number | undefined;
}

export class UpnpOutputAdapter implements RoonPort {
  private readonly mediaServer: UpnpMediaServer;
  private devices: DiscoveredUpnpRenderer[] = [];
  private selectedZoneId: string | undefined;
  private activeToken: string | undefined;
  private activePublicUrl: string | undefined;
  private lastKnownRendererActive = false;
  private stagedNext: StagedNextUpnpTrack | undefined;
  private nextRequestRevision = 0;
  /** Logical playback session ID confirmed with BridgeController's local file AssetLease (preserved across stream reopens!). */
  private activeTrackSessionId: string | undefined;
  /** Current per-stream session ID used for native engine telemetry & AVTransport polling. */
  private activeSessionId: string | undefined;
  private activeGeneration = 0;
  private activeRequest: RoonPlayRequest | undefined;
  private activeLevelingDb = 0;
  private activeSourceTruePeakDb: number | undefined;
  private activeUseDspStream = false;
  private activeUseFullCache = false;
  private activeDspFingerprint = '';
  private pendingStreamReopenOnResume = false;
  // DSP 暂停时只保留最后的拖动意图。未发往音响的位置不当作音响已确认的进度。
  private pausedSeekTargetMs: number | undefined;
  private transportCommands = 0;
  private transportSequence = 0;
  private activeDspSeekOffsetMs = 0;
  private transportState: RoonNativePlaybackState = 'stopped';
  private revision = 0;
  private positionMs = 0;
  private upnpPositionSource: 'upnp_get_position_info' | 'estimated' | 'stale' | 'unknown' = 'unknown';
  private upnpPositionObservedAtMs: number | null = null;
  private cachedVolumeByUdn = new Map<string, { volume: number; muted: boolean }>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private discoveryTimer: ReturnType<typeof setInterval> | undefined;
  private discoveryInFlight: Promise<AudioUpnpDevice[]> | undefined;
  private reopenInFlight: Promise<void> | undefined;
  private pendingReopenTargetMs: number | undefined;
  private restageTimer: ReturnType<typeof setTimeout> | undefined;
  private fullCacheReopenTimer: ReturnType<typeof setTimeout> | undefined;
  private terminalHandler: ((reason: RoonTerminalReason) => void) | undefined;
  private timeHandler: ((event: RoonTimeEvent) => void) | undefined;
  private gaplessAdvanceHandler: ((event: RoonGaplessAdvanceEvent) => void) | undefined;
  private telemetryChangeHandler: ((telemetry: AudioEngineTelemetry) => void) | undefined;
  private devicesChangeHandler: (() => void) | undefined;
  private detachListener: (() => void) | undefined;

  constructor(
    private readonly engine: AudioEngineProcess,
    private readonly store: AudioDspStore,
    private readonly logger: Logger,
    private readonly levelingResolver?: LevelingGainResolver,
    private readonly getEffectiveConfig?: () => AudioDspConfig,
    private readonly getFfmpegPath?: () => string | null,
  ) {
    this.mediaServer = new UpnpMediaServer(engine, logger);
    this.loadManualDevices();
    this.detachListener = this.engine.addListener({
      onTelemetry: (raw) => this.handleEngineTelemetry(raw),
      onError: (sessionId, message) => this.handleEngineError(sessionId, message),
    });
  }

  private effectiveConfig(): AudioDspConfig {
    return this.getEffectiveConfig ? this.getEffectiveConfig() : this.store.getConfig();
  }

  reloadManualDevicesFromStore(): void {
    this.loadManualDevices();
    this.devicesChangeHandler?.();
  }

  private loadManualDevices(): void {
    // Audit #18: Imported/persisted manual devices start `online: false` until verified by LAN discovery or probe!
    const existingByUdn = new Map(this.devices.map((d) => [d.udn, d]));
    const manual = this.store.listManualUpnpDevices().map((d) => ({
      ...d,
      manual: true,
      online: existingByUdn.get(d.udn)?.online === true,
    }));
    this.mergeDevices(manual);
  }

  private mergeDevices(incoming: readonly DiscoveredUpnpRenderer[]): void {
    const byUdn = new Map<string, DiscoveredUpnpRenderer>();
    for (const d of this.devices) byUdn.set(d.udn, d);
    for (const d of incoming) {
      const prev = byUdn.get(d.udn);
      byUdn.set(d.udn, {
        ...d,
        manual: prev?.manual || d.manual,
        online: d.online,
      });
    }
    this.devices = [...byUdn.values()];
  }

  setTelemetryHandler(handler: (telemetry: AudioEngineTelemetry) => void): void {
    this.telemetryChangeHandler = handler;
  }

  setDevicesChangeHandler(handler: () => void): void {
    this.devicesChangeHandler = handler;
  }

  listUpnpDevices(): AudioUpnpDevice[] {
    return this.devices.map((d) => ({
      udn: d.udn,
      zoneId: this.zoneIdForUdn(d.udn),
      friendlyName: d.friendlyName,
      manufacturer: d.manufacturer,
      modelName: d.modelName,
      host: d.host,
      port: d.port,
      manual: d.manual,
      online: d.online,
      supportsGapless: d.supportsGapless,
      supportsDsd: d.supportsDsd,
    }));
  }

  zoneIdForUdn(udn: string): string {
    const clean = udn.replace(/^uuid:/iu, '').slice(0, 100);
    return `mousa-upnp:${clean}`;
  }

  listZones(): PublicRoonZone[] {
    return this.devices.map((d) => {
      const zoneId = this.zoneIdForUdn(d.udn);
      return {
        zoneId,
        displayName: `[UPnP 网播] ${d.friendlyName}`,
        selected: zoneId === this.selectedZoneId,
        seekAllowed: true, // Passthrough uses UPnP REL_TIME; DSP stream uses server-side stream re-open seek!
      };
    });
  }

  hasZone(zoneId: string): boolean {
    return zoneId.startsWith('mousa-upnp:') && this.devices.some((d) => this.zoneIdForUdn(d.udn) === zoneId);
  }

  getSelectedDevice(): DiscoveredUpnpRenderer | undefined {
    if (!this.selectedZoneId) return undefined;
    return this.devices.find((d) => this.zoneIdForUdn(d.udn) === this.selectedZoneId);
  }

  selectZone(zoneId: string): void {
    if (!this.hasZone(zoneId)) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', '找不到指定的 UPnP 网播设备', { httpStatus: 404 });
    }
    if (this.selectedZoneId !== zoneId) {
      this.selectedZoneId = zoneId;
      this.revision++;
      const dev = this.getSelectedDevice();
      if (dev?.renderingControlUrl) {
        void this.refreshDeviceVolume(dev);
      }
    }
  }

  deselectZone(): void {
    this.selectedZoneId = undefined;
  }

  private async refreshDeviceVolume(device: DiscoveredUpnpRenderer): Promise<void> {
    if (!device.renderingControlUrl) return;
    const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
    const vol = await client.getVolume();
    if (vol) {
      this.cachedVolumeByUdn.set(device.udn, vol);
    }
  }

  async discover(): Promise<AudioUpnpDevice[]> {
    if (this.discoveryInFlight) return this.discoveryInFlight;
    const work = (async () => {
      const found = await discoverLanUpnpRenderers();
      this.mergeDevices(found);
      this.devicesChangeHandler?.();
      return this.listUpnpDevices();
    })();
    this.discoveryInFlight = work;
    try {
      return await work;
    } finally {
      if (this.discoveryInFlight === work) {
        this.discoveryInFlight = undefined;
      }
    }
  }

  async addManual(request: {
    host: string;
    port?: number;
    descriptionPath?: string;
    displayName?: string;
  }): Promise<AudioUpnpDevice[]> {
    const probed = await probeManualUpnpRenderer(request);
    if (!probed) {
      throw new BridgeError(
        'BAD_REQUEST',
        '无法在该局域网 IP 探测到 UPnP MediaRenderer（请确认 Aurender Conductor 已开启 Network Renderer）',
        { httpStatus: 404 },
      );
    }
    this.store.upsertManualUpnpDevice(probed);
    this.mergeDevices([probed]);
    this.devicesChangeHandler?.();
    return this.listUpnpDevices();
  }

  removeManual(udn: string): AudioUpnpDevice[] {
    this.store.removeManualUpnpDevice(udn);
    const removedZoneId = this.zoneIdForUdn(udn);
    this.devices = this.devices.filter((d) => d.udn !== udn);
    if (this.selectedZoneId === removedZoneId) {
      this.selectedZoneId = undefined;
    }
    this.devicesChangeHandler?.();
    return this.listUpnpDevices();
  }

  pushLiveDspUpdate(config: AudioDspConfig): void {
    if (!this.activeSessionId || !this.activeRequest) return;
    const irPath = this.store.resolveSafeIrPath(config.convolution.irFileId);
    const resolvedLeveling = this.levelingResolver?.resolveTrackLevelingInfo
      ? this.levelingResolver.resolveTrackLevelingInfo(this.activeRequest, { isLiveUpdate: true })
      : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(this.activeRequest, { isLiveUpdate: true }) ?? this.activeLevelingDb };
    const levelingDb = resolvedLeveling.levelingDb;
    const sourceTruePeakDb = resolvedLeveling.sourceTruePeakDb ?? this.activeSourceTruePeakDb;
    this.activeLevelingDb = levelingDb;
    this.activeSourceTruePeakDb = sourceTruePeakDb;

    const formatHint = this.resolveFormatHint(this.activeRequest);
    const activeDevice = this.selectedZoneId ? this.devices.find((d) => this.zoneIdForUdn(d.udn) === this.selectedZoneId) : undefined;
    const wantDspStream =
      !this.activeRequest.forcePassthrough &&
      this.engine.isAvailable() &&
      (requiresDecodedStream(this.activeRequest, formatHint, activeDevice) ||
        isDspProcessingNeeded(config, levelingDb, irPath !== null));
    const wantFullCache = config.output.upnpStreamingMode === 'full_cache';
    const nextDspFingerprint = JSON.stringify(
      serializeDspForNative(config, levelingDb, irPath, sourceTruePeakDb),
    );

    // If user toggled Pure Direct <-> DSP (or manual headroom) mid-track:
    // - while playing: cleanly switch passthrough <-> dsp-flac at current position
    // - while paused (#13): mark pendingStreamReopenOnResume so resume() rebuilds the new URI at current position!
    if (wantDspStream !== this.activeUseDspStream) {
      if (this.fullCacheReopenTimer) {
        clearTimeout(this.fullCacheReopenTimer);
        this.fullCacheReopenTimer = undefined;
      }
      if (this.transportState === 'playing') {
        this.pendingStreamReopenOnResume = false;
        void this.reopenActiveStreamAt(this.positionMs).catch((err) => {
          this.logger.warn('upnp_mode_switch_reopen_failed', {
            message: err instanceof Error ? err.message : 'unknown',
          });
        });
        return;
      }
      if (this.transportState === 'paused') {
        this.pendingStreamReopenOnResume = true;
        return;
      }
    } else if (this.transportState === 'paused') {
      if (
        this.activeUseDspStream &&
        (wantFullCache !== this.activeUseFullCache || nextDspFingerprint !== this.activeDspFingerprint) &&
        !this.mediaServer.hasActiveDspStream(this.activeSessionId)
      ) {
        this.pendingStreamReopenOnResume = true;
      } else {
        this.pendingStreamReopenOnResume = false;
      }
    }
    if (this.activeUseDspStream) {
      // Always push live DSP + lpcmPacingMode to the native engine first:
      // Switching realtime_tune -> full_cache while the HTTP stream is still open immediately un-paces the engine
      // and burst-flushes the rest of the song straight into Aurender N200's cache with ZERO gap!
      this.engine.updateDsp(config, levelingDb, irPath, sourceTruePeakDb);
      const streamStillOpen = this.mediaServer.hasActiveDspStream(this.activeSessionId);
      if (streamStillOpen) {
        if (this.fullCacheReopenTimer) {
          clearTimeout(this.fullCacheReopenTimer);
          this.fullCacheReopenTimer = undefined;
        }
        this.activeUseFullCache = wantFullCache;
        this.activeDspFingerprint = nextDspFingerprint;
      } else if (this.transportState === 'playing') {
        // Stream already finished burst-caching into the renderer (NIC idle):
        // - If switching full_cache -> realtime_tune: immediately reopen at current position so sliders respond live!
        // - If staying in full_cache and audible DSP actually changed: debounce 650 ms then cleanly re-burst once!
        if (this.activeUseFullCache && !wantFullCache) {
          if (this.fullCacheReopenTimer) {
            clearTimeout(this.fullCacheReopenTimer);
            this.fullCacheReopenTimer = undefined;
          }
          void this.reopenActiveStreamAt(this.positionMs).catch((err) => {
            this.logger.warn('upnp_cache_to_realtime_reopen_failed', {
              message: err instanceof Error ? err.message : 'unknown',
            });
          });
        } else if (wantFullCache && nextDspFingerprint !== this.activeDspFingerprint) {
          if (this.fullCacheReopenTimer) clearTimeout(this.fullCacheReopenTimer);
          this.fullCacheReopenTimer = setTimeout(() => {
            this.fullCacheReopenTimer = undefined;
            if (this.transportState === 'playing' && this.activeSessionId && this.activeUseDspStream) {
              void this.reopenActiveStreamAt(this.positionMs).catch((err) => {
                this.logger.warn('upnp_full_cache_reburst_failed', {
                  message: err instanceof Error ? err.message : 'unknown',
                });
              });
            }
          }, 650);
          this.fullCacheReopenTimer.unref?.();
        }
      }
    }
    // Audit D01: Keep pre-staged next track DSP & cache mode fresh WITHOUT spamming SetNextAVTransportURI on every slider tick!
    if (this.stagedNext) {
      const staged = this.stagedNext;
      const nextHint = this.resolveFormatHint(staged.request);
      const nextLevelingInfo = this.levelingResolver?.resolveTrackLevelingInfo
        ? this.levelingResolver.resolveTrackLevelingInfo(staged.request, { isLiveUpdate: false, commitActiveContext: false })
        : {
            levelingDb:
              this.levelingResolver?.resolveTrackLevelingDb(staged.request, { isLiveUpdate: false, commitActiveContext: false }) ??
              staged.levelingDb,
          };
      const nextLevelingDb = nextLevelingInfo.levelingDb;
      const nextTruePeakDb = nextLevelingInfo.sourceTruePeakDb ?? staged.sourceTruePeakDb;
      const nextWantDsp =
        this.engine.isAvailable() &&
        (requiresDecodedStream(staged.request, nextHint, activeDevice) ||
          isDspProcessingNeeded(config, nextLevelingDb, irPath !== null));
      if (nextWantDsp === staged.useDspStream) {
        if (nextWantDsp) {
          this.mediaServer.updateStreamDsp(staged.token, config, nextLevelingDb, irPath, nextTruePeakDb);
        }
      } else {
        if (this.restageTimer) clearTimeout(this.restageTimer);
        const stagedReq = staged.request;
        this.restageTimer = setTimeout(() => {
          this.restageTimer = undefined;
          if (this.stagedNext?.request === stagedReq) {
            void this.queueNext(stagedReq).catch(() => undefined);
          }
        }, 400);
        this.restageTimer.unref?.();
      }
    }
  }

  private resolveFormatHint(request: RoonPlayRequest): string {
    if (request.formatHint && request.formatHint.trim().length > 0) {
      return request.formatHint.trim().replace(/^\./u, '').toLowerCase();
    }
    const extMatch = request.mediaUrl.match(/\.([a-z0-9]+)(?:$|\?)/iu);
    return extMatch?.[1]?.toLowerCase() ?? 'flac';
  }

  captureLocalTarget(): { target: LocalPlayTarget; isCurrent(): boolean } | null {
    if (!this.selectedZoneId) return null;
    const capturedZone = this.selectedZoneId;
    return {
      target: { core_id: 'mousa-upnp', zone_id: capturedZone },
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
    void this.discover().catch(() => {});
    if (!this.discoveryTimer) {
      this.discoveryTimer = setInterval(() => {
        if (this.transportState === 'playing' || this.discoveryInFlight) return;
        void this.discover().catch(() => {});
      }, 45_000);
      this.discoveryTimer.unref?.();
    }
  }

  async stop(_options?: RoonOperationOptions): Promise<void> {
    this.stopPolling();
    if (this.restageTimer) {
      clearTimeout(this.restageTimer);
      this.restageTimer = undefined;
    }
    if (this.fullCacheReopenTimer) {
      clearTimeout(this.fullCacheReopenTimer);
      this.fullCacheReopenTimer = undefined;
    }
    this.pendingReopenTargetMs = undefined;
    this.pausedSeekTargetMs = undefined;
    const device = this.getSelectedDevice();
    const prev = this.activeRequest;
    const prevGen = this.activeGeneration;
    const prevStagedToken = this.stagedNext?.token;
    const hadStagedNext = Boolean(this.stagedNext);
    this.stagedNext = undefined;
    const prevToken = this.activeToken;
    this.activeToken = undefined;
    this.activePublicUrl = undefined;
    const wasUsingDspStream = this.activeUseDspStream;
    this.activeTrackSessionId = undefined;
    this.activeSessionId = undefined;
    this.activeRequest = undefined;
    this.activeUseDspStream = false;
    this.activeUseFullCache = false;
    this.activeDspFingerprint = '';
    this.activeDspSeekOffsetMs = 0;
    this.transportState = 'stopped';
    this.positionMs = 0;
    this.upnpPositionSource = 'unknown';
    this.upnpPositionObservedAtMs = null;
    this.revision++;

    // Clear NextURI and send UPnP Stop FIRST before cutting HTTP streams so Aurender N200
    // never treats an abrupt HTTP EOF as natural end and auto-jumps into a stale NextURI!
    if (device) {
      const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
      if (hadStagedNext) {
        await client
          .setNextAvTransportUri('', { title: '', artist: '', album: '', mimeType: 'audio/flac', channels: 2 })
          .catch(() => false);
      }
      await client.stop().catch(() => {});
    }
    this.lastKnownRendererActive = false;
    if (wasUsingDspStream) {
      await this.engine.stopAndWait(1_500).catch(() => false);
    } else {
      this.engine.stop();
    }
    if (prevStagedToken) {
      this.mediaServer.revokeStream(prevStagedToken);
    }
    if (prevToken) {
      this.mediaServer.revokeStream(prevToken);
    }
    if (prev?.onLocalSession) {
      prev.onLocalSession({
        event: 'ENDED',
        generation: prevGen,
        isConfirmed: () => true,
        isOwned: () => false,
      });
    }
    const idle: AudioEngineTelemetry = {
      ...createEmptyAudioEngineTelemetry(),
      upnpPositionSource: 'unknown',
      upnpPositionObservedAtMs: null,
    };
    this.engine.setTelemetry(idle);
    this.telemetryChangeHandler?.(idle);
  }

  async shutdown(): Promise<void> {
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer);
      this.discoveryTimer = undefined;
    }
    await this.stop();
    this.detachListener?.();
    this.detachListener = undefined;
    await this.mediaServer.shutdown();
  }

  private async reopenActiveStreamAt(relativePositionMs: number): Promise<void> {
    // Serialize concurrent reopens (latest-wins) so rapid Pure Direct toggling never revokes an in-flight stream!
    if (this.reopenInFlight) {
      this.pendingReopenTargetMs = relativePositionMs;
      await this.reopenInFlight;
      return;
    }
    const run = async (initialMs: number): Promise<void> => {
      let targetMs: number | undefined = initialMs;
      while (targetMs !== undefined) {
        const curMs = targetMs;
        this.pendingReopenTargetMs = undefined;
        await this.performReopenActiveStreamAt(curMs);
        targetMs = this.pendingReopenTargetMs;
      }
    };
    const task = run(relativePositionMs);
    this.reopenInFlight = task;
    try {
      await task;
    } finally {
      if (this.reopenInFlight === task) {
        this.reopenInFlight = undefined;
      }
    }
  }

  private buildDirectPassthroughTelemetry(
    device: DiscoveredUpnpRenderer,
    formatHint: string,
  ): AudioEngineTelemetry {
    const losslessSource = isLosslessFormatHint(formatHint);
    const srcQuality = losslessSource ? 'lossless' : 'warning';
    return {
      backend: 'upnp',
      zoneId: this.selectedZoneId ?? null,
      deviceName: device.friendlyName,
      state: 'playing',
      inputFormat: `${formatHint.toUpperCase()} ${losslessSource ? '原生无损源' : '原样有损源'}`,
      outputFormat: `UPnP ${losslessSource ? '原样无损直传' : '原样直传'} → ${device.friendlyName}`,
      inputSampleRateHz: null,
      outputSampleRateHz: null,
      bitPerfect: losslessSource,
      exclusiveActive: false,
      integerModeActive: false,
      dopActive: false,
      appliedLevelingDb: 0,
      appliedHeadroomDb: 0,
      peakDbLeft: -120,
      peakDbRight: -120,
      clippedSamples: 0,
      stages: [
        {
          id: 'source',
          label: '音源输入',
          detail: `${formatHint.toUpperCase()} ${losslessSource ? '无损文件/流' : '有损流（未二次转码）'}`,
          kind: 'source',
          quality: srcQuality,
        },
        { id: 'pure', label: 'Pure Direct 零染色透传', detail: '未解码、未重采样、零 DSP 干预', kind: 'transport', quality: srcQuality },
        { id: 'upnp', label: 'UPnP LAN 隔离推流', detail: `受控对端白名单 → ${device.friendlyName}`, kind: 'output', quality: srcQuality },
      ],
      upnpPositionSource: this.upnpPositionSource,
      upnpPositionObservedAtMs: this.upnpPositionObservedAtMs,
    };
  }

  private publishPositionProvenanceTelemetry(): void {
    const current = this.engine.getTelemetry();
    if (current.backend !== 'upnp') return;
    const next: AudioEngineTelemetry = {
      ...current,
      state: this.transportState === 'playing' ? 'playing' : this.transportState === 'paused' ? 'paused' : current.state,
      upnpPositionSource: this.upnpPositionSource,
      upnpPositionObservedAtMs: this.upnpPositionObservedAtMs,
    };
    this.engine.setTelemetry(next);
    this.telemetryChangeHandler?.(next);
  }

  private async waitForRendererPlaying(
    client: UpnpRendererClient,
    expectedSessionId: string,
    maxWaitMs = 2_500,
  ): Promise<boolean> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline && this.activeSessionId === expectedSessionId) {
      try {
        const info = await client.getTransportInfo();
        if (info.state === 'PLAYING') return true;
      } catch {
        // transient poll error during transition
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  private async performReopenActiveStreamAt(relativePositionMs: number): Promise<void> {
    const device = this.getSelectedDevice();
    const request = this.activeRequest;
    if (!device || !request || !this.activeSessionId) return;

    this.stopPolling();
    if (this.fullCacheReopenTimer) {
      clearTimeout(this.fullCacheReopenTimer);
      this.fullCacheReopenTimer = undefined;
    }
    const prevToken = this.activeToken;
    const prevPublicUrl = this.activePublicUrl;
    const prevSessionId = this.activeSessionId;
    const prevUseDspStream = this.activeUseDspStream;
    const prevUseFullCache = this.activeUseFullCache;
    const prevDspFingerprint = this.activeDspFingerprint;
    const prevSeekOffsetMs = this.activeDspSeekOffsetMs;

    // Keep activeTrackSessionId intact so BridgeController's local file AssetLease remains confirmed across reopens!
    const sessionId = randomUUID();
    this.activeSessionId = sessionId;
    const generation = this.activeGeneration;
    const config = this.effectiveConfig();
    const irPath = this.store.resolveSafeIrPath(config.convolution.irFileId);
    const resolvedLeveling = this.levelingResolver?.resolveTrackLevelingInfo
      ? this.levelingResolver.resolveTrackLevelingInfo(request, { isLiveUpdate: true })
      : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(request, { isLiveUpdate: true }) ?? this.activeLevelingDb };
    const levelingDb = resolvedLeveling.levelingDb;
    const sourceTruePeakDb = resolvedLeveling.sourceTruePeakDb ?? this.activeSourceTruePeakDb;
    this.activeLevelingDb = levelingDb;
    this.activeSourceTruePeakDb = sourceTruePeakDb;

    const formatHint = this.resolveFormatHint(request);
    const useDspStream =
      !request.forcePassthrough &&
      this.engine.isAvailable() &&
      (requiresDecodedStream(request, formatHint, device) || isDspProcessingNeeded(config, levelingDb, irPath !== null));
    const useFullCache = config.output.upnpStreamingMode === 'full_cache';
    const nextDspFingerprint = JSON.stringify(
      serializeDspForNative(config, levelingDb, irPath, sourceTruePeakDb),
    );
    this.activeUseDspStream = useDspStream;
    this.activeUseFullCache = useFullCache;
    this.activeDspFingerprint = nextDspFingerprint;
    this.pendingStreamReopenOnResume = false;
    this.activeDspSeekOffsetMs = useDspStream ? Math.max(0, Math.round(relativePositionMs)) : 0;

    const baseStartMs = (request.segmentStartMs ?? 0) + (useDspStream ? this.activeDspSeekOffsetMs : 0);
    const ffmpegPath = this.getFfmpegPath?.() ?? undefined;
    const totalDur = request.metadata.durationMs;
    const advertisedDur =
      totalDur !== undefined && useDspStream && this.activeDspSeekOffsetMs > 0
        ? Math.max(1_000, totalDur - this.activeDspSeekOffsetMs)
        : totalDur;

    await this.mediaServer.ensureListeningForPeer(device.host);
    const { token, publicUrl } = this.mediaServer.registerStream({
      peerIp: device.host,
      mode: useDspStream ? 'dsp-flac' : 'passthrough',
      sourceLoopbackUrl: request.mediaUrl,
      formatHint,
      mimeType: useDspStream ? 'audio/flac' : mimeTypeForHint(formatHint),
      ...(totalDur !== undefined ? { durationMs: totalDur } : {}),
      ...((request.segmentStartMs ?? 0) > 0 || (request.segmentEndMs ?? 0) > 0
        ? { durationIsSegment: true, ...(request.segmentStartMs !== undefined ? { segmentOriginMs: request.segmentStartMs } : {}) }
        : {}),
      ...(request.localFilePath ? { localFilePath: request.localFilePath } : {}),
      ...(ffmpegPath ? { ffmpegPath } : {}),
      ...(baseStartMs > 0 ? { startPositionMs: baseStartMs } : {}),
      ...(request.segmentEndMs !== undefined && request.segmentEndMs > 0 ? { endPositionMs: request.segmentEndMs } : {}),
      ...(useDspStream ? { dspConfig: config } : {}),
      effectiveLevelingDb: levelingDb,
      ...(sourceTruePeakDb !== undefined ? { sourceTruePeakDb } : {}),
      resolvedIrPath: irPath,
      sessionId,
    });
    this.activeToken = token;
    this.activePublicUrl = publicUrl;

    const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
    try {
      // Standard clean UPnP Stop -> SetAVTransportURI -> Play avoids upmpdcli/MPD mid-playback URI transition race!
      await client.stop().catch(() => {});
      if (prevUseDspStream && !useDspStream) {
        this.engine.stop();
      }
      await client.setAvTransportUri(publicUrl, {
        title: request.metadata.title,
        artist: request.metadata.artists.join(' / '),
        album: request.metadata.album,
        ...(advertisedDur !== undefined ? { durationMs: advertisedDur } : {}),
        mimeType: useDspStream ? 'audio/flac' : mimeTypeForHint(formatHint),
        seekable: !useDspStream,
        ...(useDspStream ? { bitsPerSample: 24 } : {}),
        channels: 2,
      });
      await client.play();
      if (prevToken && prevToken !== token) {
        this.mediaServer.revokeStream(prevToken);
      }
      if (!useDspStream && relativePositionMs > 1_000) {
        // Wait until renderer finishes opening the raw file header and reports PLAYING before sending Seek!
        const readyForSeek = await this.waitForRendererPlaying(client, sessionId, 2_500);
        if (readyForSeek && this.activeSessionId === sessionId) {
          await client.seekMs(relativePositionMs).catch(() => {});
        }
      }
    } catch (error) {
      // Roll back cleanly on SOAP failure instead of revoking prevToken and leaving polling dead!
      this.mediaServer.revokeStream(token);
      if (this.activeSessionId === sessionId) {
        this.activeToken = prevToken;
        this.activePublicUrl = prevPublicUrl;
        this.activeSessionId = prevSessionId;
        this.activeUseDspStream = prevUseDspStream;
        this.activeUseFullCache = prevUseFullCache;
        this.activeDspFingerprint = prevDspFingerprint;
        this.activeDspSeekOffsetMs = prevSeekOffsetMs;
        this.startPolling(device, prevSessionId, generation, prevPublicUrl);
      }
      throw error;
    }

    this.lastKnownRendererActive = true;
    this.positionMs = Math.max(0, Math.round(relativePositionMs));
    this.upnpPositionSource = 'estimated';
    this.upnpPositionObservedAtMs = null;
    this.revision++;
    if (!useDspStream) {
      const directTelemetry = this.buildDirectPassthroughTelemetry(device, formatHint);
      this.engine.setTelemetry(directTelemetry);
      this.telemetryChangeHandler?.(directTelemetry);
    } else {
      this.publishPositionProvenanceTelemetry();
    }
    this.startPolling(device, sessionId, generation, publicUrl);
  }

  async play(request: RoonPlayRequest): Promise<void> {
    const device = this.getSelectedDevice();
    if (!device) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', '请先选择 UPnP 网播设备', { httpStatus: 409 });
    }
    request.assertCurrent?.();

    this.stopPolling();
    if (this.restageTimer) {
      clearTimeout(this.restageTimer);
      this.restageTimer = undefined;
    }
    if (this.fullCacheReopenTimer) {
      clearTimeout(this.fullCacheReopenTimer);
      this.fullCacheReopenTimer = undefined;
    }
    const prevStagedToken = this.stagedNext?.token;
    const hadStagedNext = Boolean(this.stagedNext);
    this.stagedNext = undefined;
    const prevActiveToken = this.activeToken;
    this.activeToken = undefined;
    this.activePublicUrl = undefined;
    const wasUsingDspStream = this.activeUseDspStream;
    const rendererWasActive =
      this.lastKnownRendererActive || this.transportState !== 'stopped' || Boolean(prevActiveToken);

    const sessionId = randomUUID();
    const generation = ++this.activeGeneration;
    this.activeTrackSessionId = sessionId;
    this.activeSessionId = sessionId;
    this.activeRequest = request;
    this.pausedSeekTargetMs = undefined;
    this.transportState = 'loading';
    this.positionMs = 0;
    this.upnpPositionSource = 'estimated';
    this.upnpPositionObservedAtMs = null;
    this.activeDspSeekOffsetMs = 0;
    this.revision++;

    const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
    // Guarantee clean UPnP Stop before SetAVTransportURI if previous playback is still active on the renderer
    // (prevents Aurender N200 / upmpdcli from rejecting or ignoring mid-PLAYING SetAVTransportURI!).
    if (hadStagedNext) {
      await client
        .setNextAvTransportUri('', { title: '', artist: '', album: '', mimeType: 'audio/flac', channels: 2 })
        .catch(() => false);
    }
    if (rendererWasActive) {
      await client.stop().catch(() => {});
      this.lastKnownRendererActive = false;
      if (wasUsingDspStream) {
        await this.engine.stopAndWait(1_500).catch(() => false);
      } else {
        this.engine.stop();
      }
    }
    if (prevStagedToken) {
      this.mediaServer.revokeStream(prevStagedToken);
    }
    if (prevActiveToken) {
      this.mediaServer.revokeStream(prevActiveToken);
    }

    const config = this.effectiveConfig();
    const irPath = this.store.resolveSafeIrPath(config.convolution.irFileId);
    const resolvedLeveling = this.levelingResolver?.resolveTrackLevelingInfo
      ? this.levelingResolver.resolveTrackLevelingInfo(request, { isLiveUpdate: false })
      : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(request, { isLiveUpdate: false }) ?? 0 };
    const levelingDb = resolvedLeveling.levelingDb;
    const sourceTruePeakDb = resolvedLeveling.sourceTruePeakDb;
    this.activeLevelingDb = levelingDb;
    this.activeSourceTruePeakDb = sourceTruePeakDb;

    const formatHint = this.resolveFormatHint(request);
    const useDspStream =
      !request.forcePassthrough &&
      this.engine.isAvailable() &&
      (requiresDecodedStream(request, formatHint, device) || isDspProcessingNeeded(config, levelingDb, irPath !== null));
    this.activeUseDspStream = useDspStream;
    this.activeUseFullCache = config.output.upnpStreamingMode === 'full_cache';
    this.activeDspFingerprint = JSON.stringify(
      serializeDspForNative(config, levelingDb, irPath, sourceTruePeakDb),
    );
    this.pendingStreamReopenOnResume = false;
    const ffmpegPath = this.getFfmpegPath?.() ?? undefined;

    await this.mediaServer.ensureListeningForPeer(device.host);
    const { token, publicUrl } = this.mediaServer.registerStream({
      peerIp: device.host,
      mode: useDspStream ? 'dsp-flac' : 'passthrough',
      sourceLoopbackUrl: request.mediaUrl,
      formatHint,
      mimeType: useDspStream ? 'audio/flac' : mimeTypeForHint(formatHint),
      ...(request.metadata.durationMs !== undefined ? { durationMs: request.metadata.durationMs } : {}),
      ...((request.segmentStartMs ?? 0) > 0 || (request.segmentEndMs ?? 0) > 0
        ? { durationIsSegment: true, ...(request.segmentStartMs !== undefined ? { segmentOriginMs: request.segmentStartMs } : {}) }
        : {}),
      ...(request.localFilePath ? { localFilePath: request.localFilePath } : {}),
      ...(ffmpegPath ? { ffmpegPath } : {}),
      ...(request.segmentStartMs !== undefined && request.segmentStartMs > 0 ? { startPositionMs: request.segmentStartMs } : {}),
      ...(request.segmentEndMs !== undefined && request.segmentEndMs > 0 ? { endPositionMs: request.segmentEndMs } : {}),
      ...(useDspStream ? { dspConfig: config } : {}),
      effectiveLevelingDb: levelingDb,
      ...(sourceTruePeakDb !== undefined ? { sourceTruePeakDb } : {}),
      resolvedIrPath: irPath,
      sessionId,
    });
    this.activeToken = token;
    this.activePublicUrl = publicUrl;

    request.onDispatch?.();
    request.onLocalSession?.({
      event: 'DISPATCHED',
      generation,
      sessionId,
      isConfirmed: () => this.activeTrackSessionId === sessionId,
      isOwned: () => this.activeTrackSessionId === sessionId,
    });

    const didlMeta = {
      title: request.metadata.title,
      artist: request.metadata.artists.join(' / '),
      album: request.metadata.album,
      ...(request.metadata.durationMs !== undefined ? { durationMs: request.metadata.durationMs } : {}),
      mimeType: useDspStream ? 'audio/flac' : mimeTypeForHint(formatHint),
      seekable: !useDspStream,
      ...(useDspStream ? { bitsPerSample: 24 } : {}),
      channels: 2,
    };
    try {
      const dispatchToRenderer = async (): Promise<void> => {
        await client.setAvTransportUri(publicUrl, didlMeta);
        request.onStartupStage?.('roon-session-began');
        request.onLocalSession?.({
          event: 'SESSION',
          generation,
          sessionId,
          isConfirmed: () => this.activeTrackSessionId === sessionId,
          isOwned: () => this.activeTrackSessionId === sessionId,
        });
        await client.play();
      };
      try {
        await dispatchToRenderer();
      } catch (firstErr) {
        // If renderer was externally PLAYING (e.g. via Aurender Conductor), send Stop once and retry!
        if (rendererWasActive || this.activeSessionId !== sessionId) throw firstErr;
        await client.stop().catch(() => {});
        await new Promise((r) => setTimeout(r, 150));
        if (this.activeSessionId !== sessionId) throw firstErr;
        await dispatchToRenderer();
      }
    } catch (error) {
      this.mediaServer.revokeStream(token);
      this.activeToken = undefined;
      this.activePublicUrl = undefined;
      this.activeTrackSessionId = undefined;
      this.activeSessionId = undefined;
      this.activeRequest = undefined;
      this.transportState = 'stopped';
      throw new BridgeError(
        'ROON_MEDIA_ERROR',
        error instanceof Error ? error.message : 'UPnP 网播设备启动播放失败',
        { httpStatus: 502 },
      );
    }

    this.lastKnownRendererActive = true;
    this.transportState = 'playing';
    this.revision++;
    request.onStartupStage?.('roon-playing');
    request.onLocalSession?.({
      event: 'PLAYING',
      generation,
      sessionId,
      isConfirmed: () => this.activeTrackSessionId === sessionId,
      isOwned: () => this.activeTrackSessionId === sessionId,
    });

    if (device.renderingControlUrl) {
      void this.refreshDeviceVolume(device);
    }

    if (!useDspStream) {
      const directTelemetry = this.buildDirectPassthroughTelemetry(device, formatHint);
      this.engine.setTelemetry(directTelemetry);
      this.telemetryChangeHandler?.(directTelemetry);
    }

    this.startPolling(device, sessionId, generation, publicUrl);
  }

  /** Audit #14 / D01 / D02 / D03: Pre-stage next track via UPnP SetNextAVTransportURI for gapless LAN playback. */
  async queueNext(request: RoonPlayRequest): Promise<boolean> {
    const device = this.getSelectedDevice();
    const originSessionId = this.activeSessionId;
    if (!device || !originSessionId) return false;
    const version = ++this.nextRequestRevision;
    const current = () => version === this.nextRequestRevision && this.activeSessionId === originSessionId
      && this.getSelectedDevice()?.udn === device.udn;
    await this.clearQueuedNext();
    if (!current()) return false;
    const config = this.effectiveConfig();
    // Audit D02: Compute next track leveling WITHOUT mutating active track's leveling context!
    const resolvedLeveling = this.levelingResolver?.resolveTrackLevelingInfo
      ? this.levelingResolver.resolveTrackLevelingInfo(request, { isLiveUpdate: false, commitActiveContext: false })
      : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(request, { isLiveUpdate: false, commitActiveContext: false }) ?? 0 };
    const levelingDb = resolvedLeveling.levelingDb;
    const sourceTruePeakDb = resolvedLeveling.sourceTruePeakDb;
    const irPath = this.store.resolveSafeIrPath(config.convolution.irFileId);
    const formatHint = this.resolveFormatHint(request);
    const useDspStream =
      !request.forcePassthrough &&
      this.engine.isAvailable() &&
      (requiresDecodedStream(request, formatHint, device) || isDspProcessingNeeded(config, levelingDb, irPath !== null));

    // Prevent single-daemon DSP stream collision:
    // - In realtime_tune mode, Track A holds mousa-audio-engine open for the whole song; if Aurender N200
    //   prefetches a DSP NextURI mid-track, it would kill Track A's stream. Defer to normal end-of-track advance.
    // - In full_cache mode, wait briefly for Track A's ~1-2s burst stream to finish draining first!
    if (useDspStream && this.activeUseDspStream) {
      if (!this.activeUseFullCache) {
        if (this.mediaServer.hasActiveDspStream(originSessionId)) return false;
      } else {
        const deadline = Date.now() + 8_000;
        while (
          Date.now() < deadline &&
          current() &&
          this.mediaServer.hasActiveDspStream(originSessionId)
        ) {
          await new Promise((r) => setTimeout(r, 300));
        }
        if (!current() || this.mediaServer.hasActiveDspStream(originSessionId)) {
          return false;
        }
      }
    }
    const ffmpegPath = this.getFfmpegPath?.() ?? undefined;
    const nextSessionId = `upnp-next-${randomUUID().slice(0, 12)}`;

    await this.mediaServer.ensureListeningForPeer(device.host);
    // 拖动、暂停和重新排歌均可在等待网络期间撤回预排。
    if (!current()) return false;
    const { token, publicUrl } = this.mediaServer.registerStream({
      peerIp: device.host,
      mode: useDspStream ? 'dsp-flac' : 'passthrough',
      sourceLoopbackUrl: request.mediaUrl,
      formatHint,
      mimeType: useDspStream ? 'audio/flac' : mimeTypeForHint(formatHint),
      ...(request.metadata.durationMs !== undefined ? { durationMs: request.metadata.durationMs } : {}),
      ...((request.segmentStartMs ?? 0) > 0 || (request.segmentEndMs ?? 0) > 0
        ? { durationIsSegment: true, ...(request.segmentStartMs !== undefined ? { segmentOriginMs: request.segmentStartMs } : {}) }
        : {}),
      ...(request.localFilePath ? { localFilePath: request.localFilePath } : {}),
      ...(ffmpegPath ? { ffmpegPath } : {}),
      ...(request.segmentStartMs !== undefined && request.segmentStartMs > 0 ? { startPositionMs: request.segmentStartMs } : {}),
      ...(request.segmentEndMs !== undefined && request.segmentEndMs > 0 ? { endPositionMs: request.segmentEndMs } : {}),
      ...(useDspStream ? { dspConfig: config } : {}),
      effectiveLevelingDb: levelingDb,
      ...(sourceTruePeakDb !== undefined ? { sourceTruePeakDb } : {}),
      resolvedIrPath: irPath,
      sessionId: nextSessionId,
    });
    const candidate: StagedNextUpnpTrack = {
      sessionId: nextSessionId,
      request,
      token,
      publicUrl,
      useDspStream,
      levelingDb,
      sourceTruePeakDb,
    };
    this.stagedNext = candidate;

    const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
    const ok = await client.setNextAvTransportUri(publicUrl, {
      title: request.metadata.title,
      artist: request.metadata.artists.join(' / '),
      album: request.metadata.album,
      ...(request.metadata.durationMs !== undefined ? { durationMs: request.metadata.durationMs } : {}),
      mimeType: useDspStream ? 'audio/flac' : mimeTypeForHint(formatHint),
      seekable: !useDspStream,
      ...(useDspStream ? { bitsPerSample: 24 } : {}),
      channels: 2,
    });
    if (!ok && this.stagedNext === candidate) {
      this.mediaServer.revokeStream(token);
      this.stagedNext = undefined;
    }
    return ok && current() && this.stagedNext === candidate;
  }

  async cancelQueuedNext(): Promise<void> {
    this.nextRequestRevision++;
    await this.clearQueuedNext();
  }

  private async clearQueuedNext(): Promise<void> {
    if (this.stagedNext) {
      this.mediaServer.revokeStream(this.stagedNext.token);
      this.stagedNext = undefined;
    }
    const device = this.getSelectedDevice();
    if (device) {
      const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
      await client
        .setNextAvTransportUri('', { title: '', artist: '', album: '', mimeType: 'audio/wav', channels: 2 })
        .catch(() => false);
    }
  }

  /** 本地文件只认已确认的曲目会话。重开 DSP 流时不能用流标识替代曲目标识。 */
  private publishTransport(state: 'playing' | 'paused'): void {
    const track = this.activeTrackSessionId;
    const generation = this.activeGeneration;
    const changed = state !== this.transportState;
    this.transportState = state;
    if (!changed || !track) return;
    this.revision++;
    const current = () => this.activeTrackSessionId === track && this.activeGeneration === generation;
    this.activeRequest?.onLocalSession?.({
      event: state === 'playing' ? 'PLAYING' : 'PAUSED',
      generation, sessionId: track, isConfirmed: current, isOwned: current,
    });
  }

  /** 忽略跨越控制指令的轮询结果，尤其是同一地址上的旧暂停回报。 */
  private async changeTransport(options: RoonOperationOptions | undefined,
    action: (device: DiscoveredUpnpRenderer, current: () => boolean) => Promise<void>): Promise<void> {
    const device = this.getSelectedDevice();
    const track = this.activeTrackSessionId;
    if (!device || !track || !this.activeSessionId) return;
    options?.assertCurrent?.();
    const zone = this.selectedZoneId;
    const sequence = ++this.transportSequence;
    const current = () => sequence === this.transportSequence && this.selectedZoneId === zone
      && this.activeTrackSessionId === track && !options?.signal?.aborted;
    this.transportCommands++;
    try { await action(device, current); }
    finally { this.transportCommands--; }
  }

  async pause(options?: RoonOperationOptions): Promise<void> {
    await this.changeTransport(options, async (device, current) => {
      const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
      if (this.activeUseDspStream) this.engine.pause();
      try { await client.pause(); }
      catch (error) {
        if (current() && this.activeUseDspStream) this.engine.resume();
        throw error;
      }
      if (current()) {
        // MO-06 / C16: 暂停后同步回读实际 getPositionInfo，仅当接收端实报且地址匹配时标为 upnp_get_position_info，否则诚实标为 stale！
        let confirmedFromReceiver = false;
        try {
          const pInfo = await client.getPositionInfo();
          if (current() && Number.isFinite(pInfo.relTimeMs) && pInfo.relTimeMs >= 0
            && (!this.activePublicUrl || !pInfo.trackUri || isUpnpTrackUriMatch(pInfo.trackUri, this.activePublicUrl))) {
            this.positionMs = this.activeUseDspStream
              ? this.activeDspSeekOffsetMs + pInfo.relTimeMs
              : pInfo.relTimeMs;
            this.upnpPositionSource = 'upnp_get_position_info';
            this.upnpPositionObservedAtMs = Date.now();
            confirmedFromReceiver = true;
            this.publishPosition();
          }
        } catch {
          // 瞬态回读失败不阻断暂停，但绝不冒称已由接收端核实！
        }
        if (current() && !confirmedFromReceiver) {
          this.upnpPositionSource = 'stale';
        }
        if (current()) {
          this.publishTransport('paused');
          this.publishPositionProvenanceTelemetry();
        }
      }
    });
  }

  async resume(options?: RoonOperationOptions): Promise<void> {
    await this.changeTransport(options, async (device, current) => {
      const deferred = this.pausedSeekTargetMs;
      if ((deferred !== undefined || this.pendingStreamReopenOnResume) && this.activeRequest) {
        try { await this.reopenActiveStreamAt(deferred ?? this.positionMs); }
        catch (error) {
          if (current()) this.pendingStreamReopenOnResume = true;
          throw error;
        }
      } else {
        const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
        if (this.activeUseDspStream) this.engine.resume();
        try { await client.play(); }
        catch (error) {
          if (current() && this.activeUseDspStream) this.engine.pause();
          throw error;
        }
      }
      if (!current()) return;
      this.pausedSeekTargetMs = undefined;
      this.publishTransport('playing');
      if (deferred !== undefined) this.publishPosition();
    });
  }

  async seek(positionMs: number, options?: RoonOperationOptions): Promise<void> {
    await this.changeTransport(options, async (device, current) => {
      const clamped = Math.max(0, Math.round(positionMs));
      if (this.activeUseDspStream) {
        if (this.transportState === 'paused') {
          this.pausedSeekTargetMs = clamped;
          return;
        }
        await this.reopenActiveStreamAt(clamped);
      } else {
        const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
        await client.seekMs(clamped);
        if (!current()) return;
        this.positionMs = clamped;
        this.upnpPositionSource = 'estimated';
        this.upnpPositionObservedAtMs = null;
        this.revision++;
        this.publishPositionProvenanceTelemetry();
      }
      if (current()) this.publishPosition();
    });
  }

  private publishPosition(): void {
    if (!this.selectedZoneId) return;
    this.timeHandler?.({
      positionMs: this.positionMs, source: 'audio-input', zoneId: this.selectedZoneId,
      revision: this.revision, playbackEpoch: this.activeGeneration,
    });
  }

  getVolume(): VolumeSnapshot {
    const device = this.getSelectedDevice();
    if (!device) return { zoneId: '', outputs: [] };
    if (!device.renderingControlUrl) {
      return { zoneId: this.zoneIdForUdn(device.udn), outputs: [] };
    }
    const cached = this.cachedVolumeByUdn.get(device.udn) ?? { volume: 100, muted: false };
    return {
      zoneId: this.zoneIdForUdn(device.udn),
      outputs: [
        {
          outputId: device.udn,
          name: `${device.friendlyName}（UPnP 音量）`,
          type: 'number',
          min: 0,
          max: 100,
          step: 1,
          value: cached.volume,
          muted: cached.muted,
        },
      ],
    };
  }

  async setVolume(request: VolumeRequest): Promise<VolumeSnapshot> {
    const device = this.getSelectedDevice();
    if (!device || !this.selectedZoneId) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', '当前未选中有效的 UPnP 网播设备', { httpStatus: 409 });
    }
    // Audit #08: verify target zoneId & outputId match current selected device before sending SOAP control!
    if (
      (request.zoneId && request.zoneId !== this.selectedZoneId) ||
      (request.outputId && request.outputId !== device.udn)
    ) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'UPnP 输出区域已切换，已拒绝过期音量控制请求', { httpStatus: 409 });
    }
    if (!device.renderingControlUrl) {
      throw new BridgeError('ROON_MEDIA_ERROR', '该 UPnP 网播设备不支持远程音量控制（请使用前级旋钮调节）', { httpStatus: 400 });
    }
    const prev = this.cachedVolumeByUdn.get(device.udn) ?? { volume: 100, muted: false };
    let nextVol = prev.volume;
    if (request.how === 'absolute') {
      nextVol = Math.max(0, Math.min(100, Math.round(request.value)));
    } else if (request.how === 'relative') {
      nextVol = Math.max(0, Math.min(100, Math.round(prev.volume + request.value)));
    }
    const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
    try {
      await client.setVolume(nextVol);
      const muted = nextVol === 0;
      if (muted !== prev.muted) {
        await client.setMute(muted);
      }
      // Update cached volume ONLY after renderer explicitly confirmed SetVolume/SetMute!
      this.cachedVolumeByUdn.set(device.udn, { volume: nextVol, muted });
    } catch (error) {
      throw new BridgeError(
        'ROON_MEDIA_ERROR',
        error instanceof Error ? `UPnP 网播拒绝调整音量：${error.message}` : 'UPnP 网播拒绝调整音量',
        { httpStatus: 502 },
      );
    }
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
    const device = this.getSelectedDevice();
    return {
      status: this.transportState === 'playing' ? 'playing' : this.transportState === 'paused' ? 'paused' : 'ready',
      coreName: 'Mousa UPnP 局域网直推',
      ...(device ? { selectedZoneId: this.zoneIdForUdn(device.udn), selectedZoneName: `[UPnP 网播] ${device.friendlyName}` } : {}),
      transportState: this.transportState,
      canPause: this.transportState === 'playing',
      canResume: this.transportState === 'paused',
    };
  }

  private startPolling(
    device: DiscoveredUpnpRenderer,
    initialSessionId: string,
    initialGeneration: number,
    initialPublicUrl?: string,
  ): void {
    this.stopPolling();
    const client = new UpnpRendererClient(device.avTransportControlUrl, device.renderingControlUrl, device.host);
    let sessionId = initialSessionId;
    let generation = initialGeneration;
    let expectedPublicUrl = initialPublicUrl;
    let sawPlaying = false;
    let consecutiveStopped = 0;

    let reading = false;
    const timer = setInterval(() => {
      if (this.pollTimer !== timer) return;
      if (this.activeSessionId !== sessionId || this.selectedZoneId !== this.zoneIdForUdn(device.udn)) {
        this.stopPolling();
        return;
      }
      if (reading || this.transportCommands) return;
      reading = true;
      const sequence = this.transportSequence;
      void (async () => {
        try {
          const [tInfo, pInfo] = await Promise.all([client.getTransportInfo(), client.getPositionInfo()]);
          if (this.pollTimer !== timer || this.activeSessionId !== sessionId || this.activeGeneration !== generation
            || this.selectedZoneId !== this.zoneIdForUdn(device.udn) || this.transportSequence !== sequence) return;
          // 切流时部分网播设备会短暂回报上一个地址的暂停或结束状态。
          if (tInfo.state !== 'PLAYING' && pInfo.trackUri && expectedPublicUrl
            && !isUpnpTrackUriMatch(pInfo.trackUri, expectedPublicUrl)) return;

          if (tInfo.state === 'PLAYING') {
            const matchedStaged = Boolean(this.stagedNext && isUpnpTrackUriMatch(pInfo.trackUri, this.stagedNext.publicUrl));
            if (
              !matchedStaged &&
              expectedPublicUrl &&
              pInfo.trackUri &&
              !isUpnpTrackUriMatch(pInfo.trackUri, expectedPublicUrl)
            ) {
              // Renderer is still finishing a previous track's URI transition; don't mistake it for the new track!
              return;
            }
            sawPlaying = true;
            consecutiveStopped = 0;
            // Audit D03: Detect seamless UPnP SetNextAVTransportURI handover via actual TrackURI!
            if (matchedStaged && this.stagedNext) {
              const promoted = this.stagedNext;
              this.stagedNext = undefined;
              const prevToken = this.activeToken;
              const prevSid = sessionId;
              const prevTrackSid = this.activeTrackSessionId ?? prevSid;
              const prevReq = this.activeRequest;
              const prevGen = generation;

              this.activeToken = promoted.token;
              this.activePublicUrl = promoted.publicUrl;
              expectedPublicUrl = promoted.publicUrl;
              this.activeTrackSessionId = promoted.sessionId;
              this.activeSessionId = promoted.sessionId;
              sessionId = promoted.sessionId;
              this.activeGeneration += 1;
              generation = this.activeGeneration;
              this.activeRequest = promoted.request;
              this.activeUseDspStream = promoted.useDspStream;
              const promotedCfg = this.effectiveConfig();
              this.activeUseFullCache = promotedCfg.output.upnpStreamingMode === 'full_cache';
              this.activeDspSeekOffsetMs = 0;

              // Audit D02: Commit next track's leveling context ONLY at confirmed handover!
              const committed = this.levelingResolver?.resolveTrackLevelingInfo
                ? this.levelingResolver.resolveTrackLevelingInfo(promoted.request, { isLiveUpdate: false, commitActiveContext: true })
                : { levelingDb: this.levelingResolver?.resolveTrackLevelingDb(promoted.request, { isLiveUpdate: false, commitActiveContext: true }) ?? promoted.levelingDb };
              this.activeLevelingDb = committed.levelingDb;
              this.activeSourceTruePeakDb = committed.sourceTruePeakDb ?? promoted.sourceTruePeakDb;
              this.activeDspFingerprint = JSON.stringify(
                serializeDspForNative(
                  promotedCfg,
                  this.activeLevelingDb,
                  this.store.resolveSafeIrPath(promotedCfg.convolution.irFileId),
                  this.activeSourceTruePeakDb,
                ),
              );

              if (prevToken && prevToken !== promoted.token) {
                this.mediaServer.revokeStream(prevToken);
              }
              prevReq?.onLocalSession?.({
                event: 'ENDED',
                generation: prevGen,
                sessionId: prevTrackSid,
                isConfirmed: () => true,
                isOwned: () => false,
              });
              promoted.request.onLocalSession?.({
                event: 'SESSION',
                generation,
                sessionId,
                isConfirmed: () => this.activeTrackSessionId === sessionId,
                isOwned: () => this.activeTrackSessionId === sessionId,
              });
              promoted.request.onLocalSession?.({
                event: 'PLAYING',
                generation,
                sessionId,
                isConfirmed: () => this.activeTrackSessionId === sessionId,
                isOwned: () => this.activeTrackSessionId === sessionId,
              });
              this.gaplessAdvanceHandler?.({
                fromSessionId: prevTrackSid,
                toSessionId: sessionId,
                request: promoted.request,
                generation,
              });
            }

            // 先通知控制器恢复本地会话，再提交同一帧时间。否则暂停分支会丢弃之后的所有进度。
            if (this.transportState === 'paused' && this.activeUseDspStream) this.engine.resume();
            this.pausedSeekTargetMs = undefined;
            this.publishTransport('playing');
            this.positionMs = this.activeUseDspStream
              ? this.activeDspSeekOffsetMs + pInfo.relTimeMs
              : pInfo.relTimeMs;
            this.upnpPositionSource = 'upnp_get_position_info';
            this.upnpPositionObservedAtMs = Date.now();
            this.publishPositionProvenanceTelemetry();
            this.timeHandler?.({
              positionMs: this.positionMs,
              source: 'audio-input',
              zoneId: this.zoneIdForUdn(device.udn),
              revision: ++this.revision,
              playbackEpoch: generation,
              ...(this.activeRequest
                ? {
                    nowPlaying: {
                      title: this.activeRequest.metadata.title,
                      artist: this.activeRequest.metadata.artists.join(' / '),
                      album: this.activeRequest.metadata.album,
                      ...((pInfo.trackDurationMs || this.activeRequest.metadata.durationMs) !== undefined
                        ? { durationMs: this.activeRequest.metadata.durationMs ?? pInfo.trackDurationMs }
                        : {}),
                    },
                  }
                : {}),
            });
          } else if (tInfo.state === 'PAUSED_PLAYBACK') {
            if (!pInfo.trackUri && !sawPlaying && expectedPublicUrl) return;
            consecutiveStopped = 0;
            if (
              this.pausedSeekTargetMs === undefined &&
              Number.isFinite(pInfo.relTimeMs) &&
              pInfo.relTimeMs >= 0 &&
              (!expectedPublicUrl || !pInfo.trackUri || isUpnpTrackUriMatch(pInfo.trackUri, expectedPublicUrl))
            ) {
              this.positionMs = this.activeUseDspStream
                ? this.activeDspSeekOffsetMs + pInfo.relTimeMs
                : pInfo.relTimeMs;
              this.upnpPositionSource = 'upnp_get_position_info';
              this.upnpPositionObservedAtMs = Date.now();
              this.publishPositionProvenanceTelemetry();
            }
            this.publishTransport('paused');
          } else if (tInfo.state === 'STOPPED' || tInfo.state === 'NO_MEDIA_PRESENT') {
            consecutiveStopped++;
            if (sawPlaying || consecutiveStopped >= 10) {
              this.stopPolling();
              const req = this.activeRequest;
              const expectedDur = req?.metadata.durationMs ?? pInfo.trackDurationMs ?? 0;
              // Distinguish natural end (near track end) vs external user Stop on Aurender Conductor!
              const reachedNaturalEnd =
                sawPlaying && (expectedDur <= 0 || this.positionMs + 4_500 >= expectedDur);
              const reason: RoonTerminalReason = !sawPlaying
                ? 'media_error'
                : reachedNaturalEnd
                  ? 'ended'
                  : 'stopped';
              const trackSid = this.activeTrackSessionId ?? sessionId;
              if (this.activeToken) {
                this.mediaServer.revokeStream(this.activeToken);
                this.activeToken = undefined;
              }
              this.activePublicUrl = undefined;
              this.lastKnownRendererActive = false;
              this.activeTrackSessionId = undefined;
              this.activeSessionId = undefined;
              this.activeRequest = undefined;
              this.transportState = 'stopped';
              this.upnpPositionSource = 'unknown';
              this.upnpPositionObservedAtMs = null;
              this.revision++;
              this.publishPositionProvenanceTelemetry();
              req?.onLocalSession?.({
                event: 'ENDED',
                generation,
                sessionId: trackSid,
                isConfirmed: () => true,
                isOwned: () => false,
              });
              this.terminalHandler?.(reason);
            }
          }
        } catch (err) {
          this.logger.debug('upnp_poll_transient_error', {
            message: err instanceof Error ? err.message : 'unknown',
          });
        } finally {
          reading = false;
        }
      })();
    }, 1_000);
    this.pollTimer = timer;
    timer.unref();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private handleEngineTelemetry(raw: NativeEngineRawTelemetry): void {
    if (raw.sessionId !== this.activeSessionId || !this.selectedZoneId) return;
    const device = this.getSelectedDevice();
    const config = this.effectiveConfig();
    const patched: NativeEngineRawTelemetry = {
      ...raw,
      backend: 'upnp',
      deviceName: device?.friendlyName ?? 'UPnP Renderer',
    };
    const pub: AudioEngineTelemetry = {
      ...rawToPublicTelemetry(
        patched,
        this.selectedZoneId,
        this.transportState === 'playing' ? 'playing' : 'paused',
        config,
      ),
      upnpPositionSource: this.upnpPositionSource,
      upnpPositionObservedAtMs: this.upnpPositionObservedAtMs,
    };
    this.engine.setTelemetry(pub);
    this.telemetryChangeHandler?.(pub);
  }

  private handleEngineError(sessionId: string, message: string): void {
    if (!this.activeSessionId || (sessionId !== '*' && sessionId !== this.activeSessionId)) return;
    // Downstream HTTP socket close (e.g. renderer probe GET, reconnect, or hardware Stop on Aurender Conductor)
    // must NOT immediately revoke the active stream or misclassify as fatal media_error;
    // AVTransport polling accurately tracks STOPPED / ended / media_error from the renderer itself.
    if (message.includes('下游已断开')) {
      this.logger.debug('upnp_lpcm_downstream_closed', { sessionId });
      return;
    }
    this.logger.warn('upnp_engine_error', { sessionId, message });
    this.stopPolling();
    const req = this.activeRequest;
    const gen = this.activeGeneration;
    const prevSid = this.activeTrackSessionId ?? this.activeSessionId;
    if (this.activeToken) {
      this.mediaServer.revokeStream(this.activeToken);
      this.activeToken = undefined;
    }
    this.activePublicUrl = undefined;
    this.lastKnownRendererActive = false;
    this.activeTrackSessionId = undefined;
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
