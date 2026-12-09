import type {
  AudioEngineTelemetry,
  LocalPlayTarget,
  PublicRoonZone,
  VolumeRequest,
  VolumeSnapshot,
} from '@music-bridge/contracts';
import { createEmptyAudioEngineTelemetry } from '@music-bridge/contracts';
import type { RoonAudioInputAdapter } from '../roon/adapter.js';
import type {
  RoonGaplessAdvanceEvent,
  RoonNativePlaybackState,
  RoonOperationOptions,
  RoonPlayRequest,
  RoonPlaybackConfirmationRequest,
  RoonPlaybackObservation,
  RoonPort,
  RoonState,
  RoonTerminalReason,
  RoonTimeEvent,
} from '../roon/types.js';
import type { NativeCoreAudioAdapter } from './native-output-adapter.js';
import type { UpnpOutputAdapter } from '../upnp/upnp-output-adapter.js';

export type ActiveOutputKind = 'roon' | 'coreaudio' | 'upnp';

/**
 * 统一多后端播放路由：
 * - 既有 Roon Zone → 原样透传 RoonAudioInputAdapter（零回归）
 * - mousa-dac:*   → 本机 CoreAudio HAL 独占 + 64-bit DSP 直出
 * - mousa-upnp:*  → 局域网 UPnP Renderer 直推（如 Aurender N200）
 */
export class CompositeOutputPort implements RoonPort {
  private activeKind: ActiveOutputKind = 'roon';
  private terminalHandler: ((reason: RoonTerminalReason) => void) | undefined;
  private timeHandler: ((event: RoonTimeEvent) => void) | undefined;
  private gaplessAdvanceHandler: ((event: RoonGaplessAdvanceEvent) => void) | undefined;
  private onBackendSelected: ((kind: ActiveOutputKind, zoneId: string) => void) | undefined;
  private onTelemetryChange: ((telemetry: AudioEngineTelemetry) => void) | undefined;

  constructor(
    private readonly roon: RoonAudioInputAdapter,
    private readonly nativeAdapter: NativeCoreAudioAdapter,
    private readonly upnpAdapter: UpnpOutputAdapter,
  ) {
    this.roon.setTerminalHandler((reason) => {
      if (this.activeKind === 'roon') this.terminalHandler?.(reason);
    });
    this.roon.setTimeHandler((event) => {
      if (this.activeKind === 'roon') this.timeHandler?.(event);
    });
    this.nativeAdapter.setTerminalHandler((reason) => {
      if (this.activeKind === 'coreaudio') this.terminalHandler?.(reason);
    });
    this.nativeAdapter.setTimeHandler((event) => {
      if (this.activeKind === 'coreaudio') this.timeHandler?.(event);
    });
    this.nativeAdapter.setGaplessAdvanceHandler((event) => {
      if (this.activeKind === 'coreaudio') this.gaplessAdvanceHandler?.(event);
    });
    this.upnpAdapter.setTerminalHandler((reason) => {
      if (this.activeKind === 'upnp') this.terminalHandler?.(reason);
    });
    this.upnpAdapter.setTimeHandler((event) => {
      if (this.activeKind === 'upnp') this.timeHandler?.(event);
    });
    this.upnpAdapter.setGaplessAdvanceHandler((event) => {
      if (this.activeKind === 'upnp') this.gaplessAdvanceHandler?.(event);
    });
  }

  getActiveKind(): ActiveOutputKind {
    return this.activeKind;
  }

  prefersLoopbackMedia(): boolean {
    return this.activeKind !== 'roon';
  }

  setOnBackendSelected(handler: (kind: ActiveOutputKind, zoneId: string) => void): void {
    this.onBackendSelected = handler;
  }

  setOnTelemetryChange(handler: (telemetry: AudioEngineTelemetry) => void): void {
    this.onTelemetryChange = handler;
  }

  private activePort(): RoonPort {
    if (this.activeKind === 'coreaudio') return this.nativeAdapter;
    if (this.activeKind === 'upnp') return this.upnpAdapter;
    return this.roon;
  }

  listAllZones(): PublicRoonZone[] {
    const roonZones: PublicRoonZone[] = this.roon.listZones().map((z) => ({
      zoneId: z.zone_id,
      displayName: z.display_name ?? z.zone_id,
      selected: this.activeKind === 'roon' && z.zone_id === this.roon.getState().selectedZoneId,
      ...(z.is_seek_allowed !== undefined ? { seekAllowed: z.is_seek_allowed === true } : {}),
    }));
    const localZones = this.nativeAdapter.listZones().map((z) => ({
      ...z,
      selected: this.activeKind === 'coreaudio' && z.selected,
    }));
    const upnpZones = this.upnpAdapter.listZones().map((z) => ({
      ...z,
      selected: this.activeKind === 'upnp' && z.selected,
    }));
    return [...roonZones, ...localZones, ...upnpZones];
  }

  /** Validate target backend FIRST before deselecting old backend (zero half-broken state on invalid zoneId!). */
  selectZone(zoneId: string): void {
    if (zoneId.startsWith('mousa-dac:')) {
      this.nativeAdapter.selectZone(zoneId);
      this.upnpAdapter.deselectZone();
      this.activeKind = 'coreaudio';
      this.onBackendSelected?.('coreaudio', zoneId);
      return;
    }
    if (zoneId.startsWith('mousa-upnp:')) {
      this.upnpAdapter.selectZone(zoneId);
      this.nativeAdapter.deselectZone();
      this.activeKind = 'upnp';
      this.onBackendSelected?.('upnp', zoneId);
      return;
    }
    this.roon.selectZone(zoneId);
    this.nativeAdapter.deselectZone();
    this.upnpAdapter.deselectZone();
    this.activeKind = 'roon';
    const roonState = this.roon.getState();
    this.onTelemetryChange?.({
      ...createEmptyAudioEngineTelemetry(),
      backend: 'roon',
      zoneId,
      deviceName: roonState.selectedZoneName ?? null,
      state: 'idle',
      bitPerfect: true,
    });
    this.onBackendSelected?.('roon', zoneId);
  }

  /** Try restoring a persisted non-Roon zone on startup without throwing if device is currently unplugged. */
  tryRestoreZone(zoneId: string | null): boolean {
    if (!zoneId) return false;
    try {
      if (zoneId.startsWith('mousa-dac:') && this.nativeAdapter.hasZone(zoneId)) {
        this.selectZone(zoneId);
        return true;
      }
      if (zoneId.startsWith('mousa-upnp:') && this.upnpAdapter.hasZone(zoneId)) {
        this.selectZone(zoneId);
        return true;
      }
    } catch {
      // ignore if unavailable
    }
    return false;
  }

  async stopInactiveBackends(targetZoneId: string): Promise<void> {
    if (!targetZoneId.startsWith('mousa-dac:') && this.activeKind === 'coreaudio') {
      await this.nativeAdapter.stop().catch(() => {});
    }
    if (!targetZoneId.startsWith('mousa-upnp:') && this.activeKind === 'upnp') {
      await this.upnpAdapter.stop().catch(() => {});
    }
    if ((targetZoneId.startsWith('mousa-dac:') || targetZoneId.startsWith('mousa-upnp:')) && this.activeKind === 'roon') {
      await this.roon.stop().catch(() => {});
    }
  }

  getVolume(): VolumeSnapshot {
    if (this.activeKind === 'coreaudio') return this.nativeAdapter.getVolume();
    if (this.activeKind === 'upnp') return this.upnpAdapter.getVolume();
    return this.roon.getVolume();
  }

  async setVolume(request: VolumeRequest): Promise<VolumeSnapshot> {
    if (this.activeKind === 'coreaudio') return this.nativeAdapter.setVolume(request);
    if (this.activeKind === 'upnp') return this.upnpAdapter.setVolume(request);
    return this.roon.setVolume(request);
  }

  captureLocalTarget(): { target: LocalPlayTarget; isCurrent(): boolean } | null {
    return this.activePort().captureLocalTarget?.() ?? null;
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
    await Promise.all([
      this.roon.start(),
      this.nativeAdapter.start().catch(() => {}),
      this.upnpAdapter.start().catch(() => {}),
    ]);
  }

  async stop(options?: RoonOperationOptions): Promise<void> {
    await this.activePort().stop(options);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([
      this.nativeAdapter.shutdown(),
      this.upnpAdapter.shutdown(),
      this.roon.shutdown(),
    ]);
  }

  async play(request: RoonPlayRequest): Promise<void> {
    await this.activePort().play(request);
  }

  async queueNext(request: RoonPlayRequest): Promise<boolean> {
    return (await this.activePort().queueNext?.(request)) ?? false;
  }

  async cancelQueuedNext(): Promise<void> {
    await this.activePort().cancelQueuedNext?.();
  }

  async pause(options?: RoonOperationOptions): Promise<void> {
    await this.activePort().pause(options);
  }

  async resume(options?: RoonOperationOptions): Promise<void> {
    await this.activePort().resume(options);
  }

  async seek(positionMs: number, options?: RoonOperationOptions): Promise<void> {
    await this.activePort().seek?.(positionMs, options);
  }

  async control(
    control: 'play' | 'pause' | 'playpause' | 'stop' | 'previous' | 'next',
    options?: RoonOperationOptions,
  ): Promise<void> {
    if (this.activeKind === 'roon') {
      await this.roon.control(control, options);
      return;
    }
    if (control === 'playpause') {
      const state = this.getSelectedZonePlaybackState();
      if (state === 'playing') await this.pause(options);
      else await this.resume(options);
      return;
    }
    if (control === 'pause') await this.pause(options);
    else if (control === 'play') await this.resume(options);
    else if (control === 'stop') await this.stop(options);
  }

  getSelectedZonePlaybackState(): RoonNativePlaybackState | undefined {
    return this.activePort().getSelectedZonePlaybackState?.();
  }

  getSelectedZonePlaybackObservation(): RoonPlaybackObservation | undefined {
    return this.activePort().getSelectedZonePlaybackObservation?.();
  }

  waitForSelectedZonePlayback(
    request: RoonPlaybackConfirmationRequest,
  ): Promise<RoonPlaybackObservation> {
    if (this.activeKind === 'roon') {
      return this.roon.waitForSelectedZonePlayback(request);
    }
    const obs = this.getSelectedZonePlaybackObservation();
    if (obs) return Promise.resolve(obs);
    return Promise.reject(new Error('No playback observation available'));
  }

  getActivePlaybackEpoch(): number | undefined {
    return this.activePort().getActivePlaybackEpoch?.();
  }

  getState(): RoonState {
    if (this.activeKind === 'roon') return this.roon.getState();
    return this.activePort().getState();
  }

  getDiagnosticResourceCounters(): { activeSessionCount: number; listenerCount: number; timerCount: number } {
    const r = this.roon.getDiagnosticResourceCounters();
    const extraSessions =
      (this.nativeAdapter.getActivePlaybackEpoch() !== undefined ? 1 : 0) +
      (this.upnpAdapter.getActivePlaybackEpoch() !== undefined ? 1 : 0);
    return {
      activeSessionCount: r.activeSessionCount + extraSessions,
      listenerCount: r.listenerCount,
      timerCount: r.timerCount,
    };
  }
}
