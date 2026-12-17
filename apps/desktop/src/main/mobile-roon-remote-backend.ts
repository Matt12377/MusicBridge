import { createHash, randomUUID } from 'node:crypto';
import {
  isMBListeningQueueRequest, isMBQueueEditRequest, isMBQueuePlayEntryRequest,
  mobileCanonicalJson, parseMobileJson, MOBILE_CODEC_LIMITS,
  createDefaultAudioStudioToneConfig, createDefaultStudioToneBands,
  AUDIO_PEQ_FILTER_TYPES, AUDIO_STUDIO_TONE_LEVEL_MODES, AUDIO_STUDIO_TONE_ANALOG_MODES, AUDIO_UPNP_STREAMING_MODES,
  type MBListeningQueueRequest, type MBQueueEditRequest, type MBQueuePlayEntryRequest, type LyricsSnapshot, type MobileTrackSelection,
  type AudioDspConfig, type AudioEngineSnapshot, type AudioEngineTelemetry,
  type AudioPeqBand, type AudioPeqFilterType, type AudioStudioToneConfig,
  type AudioStudioToneAnalogMode, type AudioStudioToneLevelMode, type AudioUpnpStreamingMode,
  type AudioTrackLoudnessResult,
  type LocalPlayRequest, type PlaybackSnapshot, type VolumeRequest, type VolumeSnapshot,
  type MobileHeaderPairs, type MobileJsonValue,
} from '@music-bridge/contracts';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../../packages/bridge-core/src/mobile/types.js';

export interface MobileRoonRemoteBackend {
  dispatch(input: {
    method: string;
    path: string;
    query: MobileHeaderPairs;
    headers: MobileHeaderPairs;
    body: Uint8Array;
    accessToken: string | null;
    signal: AbortSignal;
  }): Promise<{ status: number; headers: MobileHeaderPairs; body: Uint8Array; beforeSend?: () => Promise<void> }>;
}

export interface MobileRoonZoneSummary {
  zoneId: string;
  displayName: string;
  state?: string;
  selected?: boolean;
  seekAllowed?: boolean;
}

export interface MobileRoonRemotePort {
  listZones(): Promise<{ zones: readonly MobileRoonZoneSummary[] }>;
  selectZone(zoneId: string): Promise<unknown>;
  getVolume(): Promise<VolumeSnapshot | null>;
  setVolume(request: VolumeRequest): Promise<unknown>;
  getPlaybackState(): Promise<PlaybackSnapshot>;
  applyQueue?(request: MBListeningQueueRequest): Promise<PlaybackSnapshot>;
  editQueue?(request: MBQueueEditRequest): Promise<PlaybackSnapshot>;
  selectEntry?(request: MBQueuePlayEntryRequest): Promise<PlaybackSnapshot>;
  seek?(positionMs: number): Promise<unknown>;
  lyrics?(trackId: string): Promise<LyricsSnapshot>;
  pause(): Promise<unknown>;
  resume(): Promise<unknown>;
  next(): Promise<unknown>;
  previous(): Promise<unknown>;
  stop(): Promise<unknown>;
  playNeteaseTrack(trackId: string): Promise<unknown>;
  playLocalTrack(localTrackId: string): Promise<{ ok: boolean; message: string }>;
  getAudioEngineSnapshot?(): Promise<AudioEngineSnapshot | null>;
  applyAudioPreset?(presetId: string): Promise<AudioEngineSnapshot>;
  updateAudioConfig?(config: AudioDspConfig): Promise<AudioEngineSnapshot>;
  resetAudioClips?(): Promise<AudioEngineTelemetry>;
  discoverUpnp?(): Promise<AudioEngineSnapshot>;
  getTrackLoudness?(trackId: string): Promise<AudioTrackLoudnessResult>;
}

const STATE_PATH = '/mobile/v1/roon/state';
const CONTROL_PATH = '/mobile/v1/roon/control';
const AUDIO_ENGINE_STATE_PATH = '/mobile/v1/audio-engine/state';
const AUDIO_ENGINE_TRACK_LOUDNESS_PATH = '/mobile/v1/audio-engine/track-loudness';
const AUDIO_ENGINE_PRESET_PATH = '/mobile/v1/audio-engine/preset';
const AUDIO_ENGINE_LOUDNESS_PATH = '/mobile/v1/audio-engine/loudness';
const AUDIO_ENGINE_PURE_DIRECT_PATH = '/mobile/v1/audio-engine/pure-direct';
const AUDIO_ENGINE_STUDIO_TONE_PATH = '/mobile/v1/audio-engine/studio-tone';
const AUDIO_ENGINE_RESET_CLIPS_PATH = '/mobile/v1/audio-engine/reset-clips';

export function isMobileRoonRemoteRequest(method: string, pathname: string): boolean {
  if (
    method === 'GET' &&
    (pathname === STATE_PATH ||
      pathname === AUDIO_ENGINE_STATE_PATH ||
      pathname === AUDIO_ENGINE_TRACK_LOUDNESS_PATH)
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    (pathname === CONTROL_PATH ||
      pathname === AUDIO_ENGINE_PRESET_PATH ||
      pathname === AUDIO_ENGINE_LOUDNESS_PATH ||
      pathname === AUDIO_ENGINE_PURE_DIRECT_PATH ||
      pathname === AUDIO_ENGINE_STUDIO_TONE_PATH ||
      pathname === AUDIO_ENGINE_RESET_CLIPS_PATH)
  ) {
    return true;
  }
  return false;
}

function encodeJsonReply(status: number, value: MobileJsonValue): { status: number; headers: MobileHeaderPairs; body: Uint8Array } {
  const bytes = new TextEncoder().encode(mobileCanonicalJson(value));
  return {
    status,
    headers: [['Content-Type', 'application/json; charset=utf-8'], ['Content-Length', String(bytes.byteLength)]],
    body: bytes,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function readFiniteNumber(obj: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const v = obj[key];
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new MobileServiceError(400, 'INVALID_REQUEST');
  }
  return clampNumber(v, min, max);
}

interface ParsedStudioToneUpdate {
  studioTone: AudioStudioToneConfig;
  volumeLevelingEnabled?: boolean;
  volumeLevelingTargetLufs?: number;
  volumeLevelingPreventClipping?: boolean;
  upnpStreamingMode?: AudioUpnpStreamingMode;
}

function parseStudioToneUpdate(raw: unknown): ParsedStudioToneUpdate {
  if (!isPlainRecord(raw)) throw new MobileServiceError(400, 'INVALID_REQUEST');
  const defaults = createDefaultAudioStudioToneConfig(false);

  const directSource = typeof raw.directSource === 'boolean' ? raw.directSource : defaults.directSource;
  const comparingOriginal =
    raw.comparingOriginal === undefined
      ? false
      : typeof raw.comparingOriginal === 'boolean'
        ? raw.comparingOriginal
        : (() => { throw new MobileServiceError(400, 'INVALID_REQUEST'); })();

  const levelModeRaw = raw.levelMode ?? defaults.levelMode;
  if (typeof levelModeRaw !== 'string' || !(AUDIO_STUDIO_TONE_LEVEL_MODES as readonly string[]).includes(levelModeRaw)) {
    throw new MobileServiceError(400, 'INVALID_REQUEST');
  }
  const analogModeRaw = raw.analogMode ?? defaults.analogMode;
  if (typeof analogModeRaw !== 'string' || !(AUDIO_STUDIO_TONE_ANALOG_MODES as readonly string[]).includes(analogModeRaw)) {
    throw new MobileServiceError(400, 'INVALID_REQUEST');
  }

  const eqEnabled =
    raw.eqEnabled === undefined
      ? defaults.eqEnabled
      : typeof raw.eqEnabled === 'boolean'
        ? raw.eqEnabled
        : (() => { throw new MobileServiceError(400, 'INVALID_REQUEST'); })();
  const eqProportionalQ =
    raw.eqProportionalQ === undefined
      ? defaults.eqProportionalQ
      : typeof raw.eqProportionalQ === 'boolean'
        ? raw.eqProportionalQ
        : (() => { throw new MobileServiceError(400, 'INVALID_REQUEST'); })();

  let bands: AudioPeqBand[];
  if (raw.bands === undefined) {
    bands = createDefaultStudioToneBands();
  } else {
    if (!Array.isArray(raw.bands) || raw.bands.length !== 10) {
      throw new MobileServiceError(400, 'INVALID_REQUEST');
    }
    bands = raw.bands.map((entry, idx) => {
      if (!isPlainRecord(entry)) throw new MobileServiceError(400, 'INVALID_REQUEST');
      const id =
        typeof entry.id === 'string' && entry.id.trim().length > 0 && entry.id.length <= 64
          ? entry.id.trim()
          : `st-b${idx + 1}`;
      const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;
      const typeRaw = typeof entry.type === 'string' ? entry.type : 'peaking';
      if (!(AUDIO_PEQ_FILTER_TYPES as readonly string[]).includes(typeRaw)) {
        throw new MobileServiceError(400, 'INVALID_REQUEST');
      }
      const freqRaw = entry.frequencyHz ?? entry.freq;
      if (typeof freqRaw !== 'number' || !Number.isFinite(freqRaw)) {
        throw new MobileServiceError(400, 'INVALID_REQUEST');
      }
      const gainRaw = entry.gainDb ?? 0;
      if (typeof gainRaw !== 'number' || !Number.isFinite(gainRaw)) {
        throw new MobileServiceError(400, 'INVALID_REQUEST');
      }
      const qRaw = entry.q ?? 1.414;
      if (typeof qRaw !== 'number' || !Number.isFinite(qRaw)) {
        throw new MobileServiceError(400, 'INVALID_REQUEST');
      }
      return {
        id,
        enabled,
        type: typeRaw as AudioPeqFilterType,
        frequencyHz: clampNumber(freqRaw, 20, 20_000),
        gainDb: clampNumber(gainRaw, -12, 12),
        q: clampNumber(qRaw, 0.2, 12),
        channel: 'stereo' as const,
      };
    });
  }

  const studioTone: AudioStudioToneConfig = {
    directSource,
    comparingOriginal,
    levelMode: levelModeRaw as AudioStudioToneLevelMode,
    preampDb: readFiniteNumber(raw, 'preampDb', defaults.preampDb, -12, 6),
    eqEnabled,
    eqProportionalQ,
    bands,
    clearBass: readFiniteNumber(raw, 'clearBass', defaults.clearBass, 0, 10),
    tiltDb: readFiniteNumber(raw, 'tiltDb', defaults.tiltDb, -6, 6),
    vocalFocus: readFiniteNumber(raw, 'vocalFocus', defaults.vocalFocus, -6, 6),
    spatialStage: readFiniteNumber(raw, 'spatialStage', defaults.spatialStage, -1, 1),
    transientPunch: readFiniteNumber(raw, 'transientPunch', defaults.transientPunch, -1, 1),
    analogMode: analogModeRaw as AudioStudioToneAnalogMode,
    analogDepth: readFiniteNumber(raw, 'analogDepth', defaults.analogDepth, 0, 1),
    airAmount: readFiniteNumber(raw, 'airAmount', defaults.airAmount, 0, 1),
  };

  let volumeLevelingEnabled: boolean | undefined;
  if (raw.volumeLevelingEnabled !== undefined) {
    if (typeof raw.volumeLevelingEnabled !== 'boolean') {
      throw new MobileServiceError(400, 'INVALID_REQUEST');
    }
    volumeLevelingEnabled = raw.volumeLevelingEnabled;
  }
  let volumeLevelingTargetLufs: number | undefined;
  if (raw.volumeLevelingTargetLufs !== undefined) {
    if (typeof raw.volumeLevelingTargetLufs !== 'number' || !Number.isFinite(raw.volumeLevelingTargetLufs)) {
      throw new MobileServiceError(400, 'INVALID_REQUEST');
    }
    volumeLevelingTargetLufs = clampNumber(raw.volumeLevelingTargetLufs, -23, -9);
  }
  let volumeLevelingPreventClipping: boolean | undefined;
  if (raw.volumeLevelingPreventClipping !== undefined) {
    if (typeof raw.volumeLevelingPreventClipping !== 'boolean') {
      throw new MobileServiceError(400, 'INVALID_REQUEST');
    }
    volumeLevelingPreventClipping = raw.volumeLevelingPreventClipping;
  }
  let upnpStreamingMode: AudioUpnpStreamingMode | undefined;
  if (raw.upnpStreamingMode !== undefined) {
    if (
      typeof raw.upnpStreamingMode !== 'string' ||
      !(AUDIO_UPNP_STREAMING_MODES as readonly string[]).includes(raw.upnpStreamingMode)
    ) {
      throw new MobileServiceError(400, 'INVALID_REQUEST');
    }
    upnpStreamingMode = raw.upnpStreamingMode as AudioUpnpStreamingMode;
  }

  return {
    studioTone,
    ...(volumeLevelingEnabled !== undefined ? { volumeLevelingEnabled } : {}),
    ...(volumeLevelingTargetLufs !== undefined ? { volumeLevelingTargetLufs } : {}),
    ...(volumeLevelingPreventClipping !== undefined ? { volumeLevelingPreventClipping } : {}),
    ...(upnpStreamingMode !== undefined ? { upnpStreamingMode } : {}),
  };
}

function summarizeAudioEngine(ae: AudioEngineSnapshot | null | undefined) {
  if (!ae) return null;
  const studioTone = ae.config.studioTone ?? createDefaultAudioStudioToneConfig(ae.config.output.pureDirect);
  return {
    available: ae.engineAvailable,
    pureDirect: ae.config.output.pureDirect,
    recordingPureDirectLocked: ae.recordingPureDirectLocked === true,
    roomCorrectionEnabled: ae.config.roomCorrection?.enabled === true,
    roomCorrectionBypassed: ae.config.roomCorrection?.bypassed === true,
    activePresetId: ae.activePresetId,
    loudnessEnabled: ae.config.loudness.enabled,
    loudnessMode: ae.config.loudness.mode,
    loudnessTier: ae.config.loudness.tier,
    backend: ae.telemetry.backend,
    deviceName: ae.telemetry.deviceName,
    outputFormat: ae.telemetry.outputFormat,
    bitPerfect: ae.telemetry.bitPerfect,
    sampleRateHz: ae.telemetry.outputSampleRateHz ?? ae.telemetry.inputSampleRateHz ?? null,
    peakDbLeft: ae.telemetry.peakDbLeft,
    peakDbRight: ae.telemetry.peakDbRight,
    limiterReductionDb: ae.telemetry.limiterReductionDb ?? 0,
    clippedSamples: ae.telemetry.clippedSamples,
    telemetryState: ae.telemetry.state,
    studioToneActive: ae.telemetry.studioToneActive === true,
    volumeLevelingEnabled: ae.config.volumeLeveling.enabled,
    volumeLevelingTargetLufs: ae.config.volumeLeveling.targetLufs,
    volumeLevelingPreventClipping: ae.config.volumeLeveling.preventClipping,
    appliedLevelingDb: ae.telemetry.appliedLevelingDb,
    upnpStreamingMode: ae.config.output.upnpStreamingMode ?? 'realtime_tune',
    studioTone,
    presets: ae.presets.map((p) => ({ id: p.id, name: p.name, builtIn: p.builtIn })),
  };
}

async function buildRemoteState(port: MobileRoonRemotePort) {
  const [zonesRes, volumeRes, playbackRes, audioEngineRes] = await Promise.allSettled([
    port.listZones(),
    port.getVolume(),
    port.getPlaybackState(),
    port.getAudioEngineSnapshot ? port.getAudioEngineSnapshot() : Promise.resolve(null),
  ]);
  const zones = zonesRes.status === 'fulfilled'
    ? zonesRes.value.zones.map((z) => ({
      zoneId: z.zoneId,
      displayName: z.displayName,
      state: z.state ?? 'unknown',
      selected: !!z.selected, seekAllowed: z.seekAllowed === true,
    }))
    : [];
  const selectedZone = zones.find((z) => z.selected) ?? null;

  const volSnap = volumeRes.status === 'fulfilled' ? volumeRes.value : null;
  const primaryOutput = volSnap?.outputs.find((o) => o.type !== 'incremental' && typeof o.value === 'number')
    ?? volSnap?.outputs[0]
    ?? null;
  const volume = primaryOutput
    ? {
      supported: true,
      outputId: primaryOutput.outputId,
      type: primaryOutput.type,
      value: primaryOutput.value ?? null,
      min: primaryOutput.min ?? 0,
      max: primaryOutput.max ?? 100,
      step: primaryOutput.step ?? 1,
      isMuted: !!primaryOutput.muted,
      label: primaryOutput.name,
    }
    : {
      supported: false,
      outputId: null,
      type: null,
      value: null,
      min: null,
      max: null,
      step: null,
      isMuted: false,
      label: null,
    };

  const snap = playbackRes.status === 'fulfilled' ? playbackRes.value : null;
  const track = snap?.currentTrack;
  const entry = snap?.queue?.items[snap.queue.index];
  const source = entry?.local ? 'local' : snap?.source === 'netease' || entry?.resolvedSource === 'netease' || entry?.preferredSource === 'netease' ? 'netease' : null;
  const playback = {
    state: snap?.state ?? 'idle',
    shuffle: snap?.shuffle ?? false,
    trackId: track?.id ?? null,
    source, sourceTrackId: source ? entry?.trackId ?? null : null, version: track?.version ?? entry?.edition?.edition ?? null,
    seekAllowed: selectedZone?.seekAllowed === true && !!track,
    entryId: snap?.queue?.items[snap.queue.index]?.entryId ?? null,
    trackTitle: track?.title ?? null,
    artist: track?.artists?.join(' / ') ?? null,
    album: track?.album ?? null,
    positionMs: typeof snap?.positionMs === 'number' ? snap.positionMs : null,
    durationMs: typeof track?.durationMs === 'number' ? track.durationMs : null,
  };

  const audioEngine = summarizeAudioEngine(
    audioEngineRes.status === 'fulfilled' ? audioEngineRes.value : null,
  );

  return {
    connected: zones.length > 0,
    selectedZoneId: selectedZone?.zoneId ?? null,
    zones,
    volume,
    playback,
    queue: snap?.queue?.queueId && snap.queue.revision ? {
      id: snap.queue.queueId, revision: snap.queue.revision, index: snap.queue.index,
      items: snap.queue.items.flatMap((item, index) => item.entryId ? [{
        id: item.entryId, index, title: item.track?.title ?? (item.local ? '本地曲目' : '待载入曲目'),
        artist: item.track?.artists?.join(' / ') ?? '', album: item.track?.album ?? '',
      }] : []),
    } : null,
    audioEngine,
  };
}

import { listener, owner, type FamilyDirectory } from './family-directory.js';
export function createMobileRoonRemoteBackend(options: {
  family?: FamilyDirectory;
  prepareMember?(id:string):Promise<void>;
  auth: MobileAuthService;
  qualify?(principal: MobilePrincipal, selections: readonly MobileTrackSelection[], signal: AbortSignal):
    Promise<MBListeningQueueRequest['items']>;
  port: MobileRoonRemotePort;
  assertCurrent(): void;
}): MobileRoonRemoteBackend {
  type Staged = { until: number; total: number; pages: Map<number, { fingerprint: string; items: MBListeningQueueRequest['items'] }> };
  const stages = new Map<string, Staged>();
  const transfers = new Map<string, { digest: string; until: number; result: Promise<string> }>();
  function selectionList(value: unknown): MobileTrackSelection[] {
    if (!Array.isArray(value) || !value.length || value.length > 5000) throw new MobileServiceError(400, 'INVALID_REQUEST');
    return value.map(entry => {
      if (!isPlainRecord(entry) || (entry.source !== 'local' && entry.source !== 'netease')
        || typeof entry.trackId !== 'string' || typeof entry.versionId !== 'string' || typeof entry.contentRevision !== 'string'
        || [entry.trackId, entry.versionId, entry.contentRevision].some(id => !id || id.length > 160)) throw new MobileServiceError(400, 'INVALID_REQUEST');
      return { source: entry.source, trackId: entry.trackId, versionId: entry.versionId, contentRevision: entry.contentRevision };
    });
  }
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      const principal = await options.auth.authenticate(input.accessToken);
      const member = options.family ? options.family.lookup(principal.deviceId, principal.deviceEpoch) : owner;
      if (!member) throw new MobileServiceError(403,'RESOURCE_REVOKED');
      return listener.run(member, async () => {
      await options.prepareMember?.(member);
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');

      if (input.method === 'GET' && input.path === STATE_PATH) {
        const state = await buildRemoteState(options.port);
        return encodeJsonReply(200, state as unknown as MobileJsonValue);
      }

      if (input.method === 'GET' && input.path === AUDIO_ENGINE_STATE_PATH) {
        const ae = options.port.getAudioEngineSnapshot ? await options.port.getAudioEngineSnapshot() : null;
        return encodeJsonReply(200, (summarizeAudioEngine(ae) ?? { available: false }) as unknown as MobileJsonValue);
      }

      if (input.method === 'GET' && input.path === AUDIO_ENGINE_TRACK_LOUDNESS_PATH) {
        const rawTrackId = input.query.find(([key]) => key === 'trackId')?.[1]?.trim() ?? '';
        if (!rawTrackId || rawTrackId.length > 240 || /[\u0000-\u001f\u007f]/u.test(rawTrackId)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const loudness = options.port.getTrackLoudness
          ? await options.port.getTrackLoudness(rawTrackId).catch(() => ({ found: false as const }))
          : { found: false as const };
        return encodeJsonReply(200, loudness as unknown as MobileJsonValue);
      }

      const applyAudioPresetAction = async (presetId: string): Promise<{ ok: boolean; message: string }> => {
        if (!options.port.applyAudioPreset) {
          return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        }
        const snap = await options.port.getAudioEngineSnapshot?.();
        if (!snap) return { ok: false, message: '家庭音响状态暂时不可用。' };
        if (snap.recordingPureDirectLocked) return { ok: false, message: '录音中，已锁定原声直通。' };
        if (snap.config.roomCorrection?.enabled) return { ok: false, message: '请先在听音室关闭房间校正，再切换音色。' };
        if (!snap.presets.some(p => p.id === presetId)) return { ok: false, message: '该预设已不存在，请刷新。' };
        await options.port.applyAudioPreset(presetId);
        return { ok: true, message: '已切换 64-bit 调音预设。' };
      };

      const setLoudnessTierAction = async (tier: 'off' | 'gentle' | 'night'): Promise<{ ok: boolean; message: string }> => {
        if (!options.port.getAudioEngineSnapshot || !options.port.updateAudioConfig) {
          return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        }
        const snap = await options.port.getAudioEngineSnapshot();
        if (!snap) return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        if (snap.recordingPureDirectLocked) {
          return { ok: false, message: '录音母带输出中，已自动锁定 Pure Direct 旁路。' };
        }
        const next: AudioDspConfig = structuredClone(snap.config);
        if (next.roomCorrection?.enabled) return { ok: false, message: '房间校正期间无法调整等响度。' };
        next.loudness.mode = 'scene_tier';
        next.loudness.tier = tier;
        next.loudness.enabled = tier !== 'off';
        if (tier !== 'off') next.output.pureDirect = false;
        await options.port.updateAudioConfig(next);
        const label = tier === 'night' ? '加强' : tier === 'gentle' ? '轻柔' : '关闭';
        return { ok: true, message: `已切换等响度档位：${label}。` };
      };

      const setPureDirectAction = async (enabled: boolean): Promise<{ ok: boolean; message: string }> => {
        if (!options.port.getAudioEngineSnapshot || !options.port.updateAudioConfig) {
          return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        }
        const snap = await options.port.getAudioEngineSnapshot();
        if (!snap) return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        if (snap.recordingPureDirectLocked && !enabled) {
          return { ok: false, message: '录音母带输出中，已自动锁定 Pure Direct 旁路。' };
        }
        const next: AudioDspConfig = structuredClone(snap.config);
        next.output.pureDirect = enabled;
        if (next.studioTone) {
          next.studioTone = { ...next.studioTone, directSource: enabled, comparingOriginal: false };
        }
        await options.port.updateAudioConfig(next);
        return { ok: true, message: enabled ? '已开启 Pure Direct 纯直通。' : '已关闭 Pure Direct，恢复 64-bit DSP 调音。' };
      };

      const updateStudioToneAction = async (
        update: ParsedStudioToneUpdate,
      ): Promise<{ ok: boolean; message: string }> => {
        if (!options.port.getAudioEngineSnapshot || !options.port.updateAudioConfig) {
          return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        }
        const snap = await options.port.getAudioEngineSnapshot();
        if (!snap) return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        if (snap.recordingPureDirectLocked && !update.studioTone.directSource) {
          return { ok: false, message: '录音母带输出中，已自动锁定原声直通。' };
        }
        if (snap.config.roomCorrection?.enabled) {
          return { ok: false, message: '请先在听音室关闭房间校正，再使用家庭音响 DSP 调音室。' };
        }
        const next: AudioDspConfig = structuredClone(snap.config);
        next.studioTone = update.studioTone;
        next.output.pureDirect = update.studioTone.directSource;
        if (update.volumeLevelingEnabled !== undefined) {
          next.volumeLeveling.enabled = update.volumeLevelingEnabled;
        }
        if (update.volumeLevelingTargetLufs !== undefined) {
          next.volumeLeveling.targetLufs = update.volumeLevelingTargetLufs;
        }
        if (update.volumeLevelingPreventClipping !== undefined) {
          next.volumeLeveling.preventClipping = update.volumeLevelingPreventClipping;
        }
        if (update.upnpStreamingMode !== undefined) {
          next.output.upnpStreamingMode = update.upnpStreamingMode;
        }
        await options.port.updateAudioConfig(next);
        return {
          ok: true,
          message: update.studioTone.directSource
            ? '家庭音响已切换为音源直通。'
            : '已同步 64-bit 家庭音响调音参数。',
        };
      };

      const resetAudioClipsAction = async (): Promise<{ ok: boolean; message: string }> => {
        if (!options.port.resetAudioClips) {
          return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        }
        await options.port.resetAudioClips();
        return { ok: true, message: '已清除削波计数器。' };
      };

      if (input.method === 'POST' && input.path === AUDIO_ENGINE_PRESET_PATH) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !isPlainRecord(parsed.value) || typeof parsed.value.presetId !== 'string' || parsed.value.presetId.trim().length === 0 || parsed.value.presetId.length > 128) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const res = await applyAudioPresetAction(parsed.value.presetId.trim());
        const ae = options.port.getAudioEngineSnapshot ? await options.port.getAudioEngineSnapshot() : null;
        return encodeJsonReply(200, { ...res, audioEngine: summarizeAudioEngine(ae) } as unknown as MobileJsonValue);
      }

      if (input.method === 'POST' && input.path === AUDIO_ENGINE_LOUDNESS_PATH) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !isPlainRecord(parsed.value) || !['off', 'gentle', 'night'].includes(String(parsed.value.tier))) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const res = await setLoudnessTierAction(parsed.value.tier as 'off' | 'gentle' | 'night');
        const ae = options.port.getAudioEngineSnapshot ? await options.port.getAudioEngineSnapshot() : null;
        return encodeJsonReply(200, { ...res, audioEngine: summarizeAudioEngine(ae) } as unknown as MobileJsonValue);
      }

      if (input.method === 'POST' && input.path === AUDIO_ENGINE_PURE_DIRECT_PATH) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !isPlainRecord(parsed.value) || typeof parsed.value.enabled !== 'boolean') {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const res = await setPureDirectAction(parsed.value.enabled);
        const ae = options.port.getAudioEngineSnapshot ? await options.port.getAudioEngineSnapshot() : null;
        return encodeJsonReply(200, { ...res, audioEngine: summarizeAudioEngine(ae) } as unknown as MobileJsonValue);
      }

      if (input.method === 'POST' && input.path === AUDIO_ENGINE_STUDIO_TONE_PATH) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !isPlainRecord(parsed.value)) {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const payload = isPlainRecord(parsed.value.studioTone)
          ? {
              ...parsed.value.studioTone,
              ...(parsed.value.volumeLevelingEnabled !== undefined ? { volumeLevelingEnabled: parsed.value.volumeLevelingEnabled } : {}),
              ...(parsed.value.volumeLevelingTargetLufs !== undefined ? { volumeLevelingTargetLufs: parsed.value.volumeLevelingTargetLufs } : {}),
              ...(parsed.value.volumeLevelingPreventClipping !== undefined ? { volumeLevelingPreventClipping: parsed.value.volumeLevelingPreventClipping } : {}),
              ...(parsed.value.upnpStreamingMode !== undefined ? { upnpStreamingMode: parsed.value.upnpStreamingMode } : {}),
            }
          : parsed.value;
        const update = parseStudioToneUpdate(payload);
        const res = await updateStudioToneAction(update);
        const ae = options.port.getAudioEngineSnapshot ? await options.port.getAudioEngineSnapshot() : null;
        return encodeJsonReply(200, { ...res, audioEngine: summarizeAudioEngine(ae) } as unknown as MobileJsonValue);
      }

      if (input.method === 'POST' && input.path === AUDIO_ENGINE_RESET_CLIPS_PATH) {
        const res = await resetAudioClipsAction();
        const ae = options.port.getAudioEngineSnapshot ? await options.port.getAudioEngineSnapshot() : null;
        return encodeJsonReply(200, { ...res, audioEngine: summarizeAudioEngine(ae) } as unknown as MobileJsonValue);
      }

      if (input.method === 'POST' && input.path === CONTROL_PATH) {
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (!parsed.ok || !isPlainRecord(parsed.value) || typeof parsed.value.action !== 'string') {
          throw new MobileServiceError(400, 'INVALID_REQUEST');
        }
        const body = parsed.value;
        const action = body.action;
        let ok = true;
        let message = '已发送指令到家庭音响。';

        switch (action) {
          case 'stageQueue':
          case 'applyQueue': {
            if (!options.qualify || !options.port.applyQueue) throw new MobileServiceError(503, 'BUSY');
            const now = Date.now();
            for (const [id, old] of stages) if (old.until <= now) stages.delete(id);
            const transfer = typeof body.transfer === 'string' && /^[a-f0-9-]{36}$/iu.test(body.transfer) ? body.transfer : null;
            const key = JSON.stringify([principal.datasetId, principal.deviceId, principal.deviceEpoch, principal.accountDomain, transfer]);
            let items: MBListeningQueueRequest['items'];
            if (action === 'stageQueue') {
              const selections = selectionList(body.items);
              if (!transfer || !Number.isSafeInteger(body.offset) || !Number.isSafeInteger(body.total) ||
                  typeof body.offset !== 'number' || typeof body.total !== 'number' || body.offset < 0 || body.total < 1 ||
                  body.total > 5000 || body.offset % 32 !== 0 || selections.length !== Math.min(32, body.total - body.offset)) throw new MobileServiceError(400, 'INVALID_REQUEST');
              let staged = stages.get(key);
              if (!staged) {
                if (stages.size >= 16 || body.offset !== 0) throw new MobileServiceError(409, 'SOURCE_CHANGED');
                staged = { until: now + 120_000, total: body.total, pages: new Map() }; stages.set(key, staged);
              }
              const fingerprint = JSON.stringify(selections), old = staged.pages.get(body.offset);
              if (staged.total !== body.total || (old && old.fingerprint !== fingerprint)) throw new MobileServiceError(409, 'SOURCE_CHANGED');
              if (!old) {
                const verified = await options.qualify(principal, selections, input.signal);
                await options.auth.assertCurrent(principal);
                if (stages.get(key) !== staged) throw new MobileServiceError(409, 'SOURCE_CHANGED');
                const concurrent = staged.pages.get(body.offset);
                if (concurrent && concurrent.fingerprint !== fingerprint) throw new MobileServiceError(409, 'SOURCE_CHANGED');
                if (!concurrent) staged.pages.set(body.offset, { fingerprint, items: verified });
              }
              staged.until = Date.now() + 120_000;
              return encodeJsonReply(200, { accepted: selections.length });
            }
            const operation = input.headers.find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1];
            if (!operation || !/^[a-f0-9-]{36}$/iu.test(operation)) throw new MobileServiceError(400, 'INVALID_REQUEST');
            const receiptKey = JSON.stringify([principal.datasetId, principal.deviceId, principal.deviceEpoch, principal.accountDomain, operation]);
            const digest = createHash('sha256').update(input.body).digest('hex');
            for (const [id, prior] of transfers) if (prior.until <= now) transfers.delete(id);
            const prior = transfers.get(receiptKey);
            if (prior) {
              if (prior.digest !== digest) throw new MobileServiceError(409, 'IDEMPOTENCY_CONFLICT');
              await options.auth.assertCurrent(principal);
              message = await prior.result;
              break;
            }
            if (transfers.size >= 256) throw new MobileServiceError(503, 'BUSY');
            const { qualify } = options;
            const { applyQueue } = options.port;
            const apply = async (): Promise<string> => {
              if (typeof body.zoneId !== 'string' || typeof body.index !== 'number' || (body.mode !== 'replace' && body.mode !== 'append' && body.mode !== 'next')) throw new MobileServiceError(400, 'INVALID_REQUEST');
              if (transfer) {
                const staged = stages.get(key);
                if (!staged || staged.pages.size !== Math.ceil(staged.total / 32)) throw new MobileServiceError(409, 'SOURCE_CHANGED');
                items = Array.from(staged.pages.entries()).sort(([a],[b]) => a-b).flatMap(([,page]) => page.items);
                if (items.length !== staged.total) throw new MobileServiceError(409, 'SOURCE_CHANGED');
              } else { items = await qualify(principal, selectionList(body.items), input.signal); }
              const request = { items, index: body.index, zoneId: body.zoneId, action: body.mode,
                ...(typeof body.queueId === 'string' ? { expectedQueueId: body.queueId, expectedRevision: body.revision } : {}) };
              if (!isMBListeningQueueRequest(request)) throw new MobileServiceError(400, 'INVALID_REQUEST');
              if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
              await options.auth.assertCurrent(principal);
              const zoneList = (await options.port.listZones()).zones;
              const selectedZone = zoneList.find(z => z.selected && z.zoneId === request.zoneId);
              const currentSnap = await options.port.getPlaybackState();
              if (
                (zoneList.length > 0 && !selectedZone)
                || (typeof body.queueId === 'string' && (currentSnap.queue.queueId !== body.queueId || currentSnap.queue.revision !== body.revision))
              ) {
                throw new MobileServiceError(409, 'SOURCE_CHANGED');
              }
              let after: PlaybackSnapshot;
              try {
                after = await applyQueue(request);
              } catch (err) {
                const status = typeof err === 'object' && err !== null && 'httpStatus' in err ? (err as { httpStatus?: unknown }).httpStatus : undefined;
                const msg = err instanceof Error ? err.message : '';
                if (status === 409 || msg === '播放操作已取消') throw new MobileServiceError(409, 'SOURCE_CHANGED');
                throw err;
              }
              if (transfer) stages.delete(key);
              let message = request.action === 'replace' ? '已在家庭音响开始播放这份曲单。' : '已更新家庭音响队列。';
              if (request.action === 'replace' && typeof body.positionMs === 'number' && body.positionMs > 0) {
                const zone = (await options.port.listZones().catch(() => ({ zones: [] }))).zones.find(z => z.selected && z.zoneId === request.zoneId);
                const fresh = await options.port.getPlaybackState().catch(() => null);
                if (zone?.seekAllowed && options.port.seek && fresh && fresh.queue.queueId === after.queue.queueId &&
                    fresh.queue.items[fresh.queue.index]?.entryId === after.queue.items[after.queue.index]?.entryId) {
                  try { await options.port.seek(Math.min(Math.floor(body.positionMs), after.currentTrack?.durationMs ?? body.positionMs)); }
                  catch { message = '已接力曲单，设备未接受进度定位，当前从曲首播放。'; }
                } else { message = '已接力曲单，当前输出从曲首播放。'; }
              }
              return message;
            };
            const result = apply();
            const receipt = { digest, until: Number.POSITIVE_INFINITY, result };
            transfers.set(receiptKey, receipt);
            try { message = await result; receipt.until = Date.now() + 300_000; }
            catch (error) { transfers.delete(receiptKey); throw error; }
            break;
          }
          case 'editQueue':
          case 'playEntry':
          case 'seek':
          case 'playingLyrics': {
            const zone = (await options.port.listZones()).zones.find(z => z.selected && z.zoneId === body.zoneId);
            const snap = await options.port.getPlaybackState();
            if (!zone || snap.queue.queueId !== body.queueId || snap.queue.revision !== body.revision) throw new MobileServiceError(409, 'SOURCE_CHANGED');
            await options.auth.assertCurrent(principal);
            if (action === 'editQueue') {
              const request = { queueId: body.queueId, expectedRevision: body.revision, entryIds: body.entryIds, action: body.mode };
              if (!isMBQueueEditRequest(request) || !options.port.editQueue) throw new MobileServiceError(400, 'INVALID_REQUEST');
              await options.port.editQueue(request);
            } else if (action === 'playEntry') {
              const request = { queueId: body.queueId, expectedRevision: body.revision, entryId: body.entryId };
              if (!isMBQueuePlayEntryRequest(request) || !options.port.selectEntry) throw new MobileServiceError(400, 'INVALID_REQUEST');
              await options.port.selectEntry(request);
            } else {
              if (typeof body.entryId !== 'string' || !snap.currentTrack || snap.queue.items[snap.queue.index]?.entryId !== body.entryId) throw new MobileServiceError(409, 'SOURCE_CHANGED');
              if (action === 'seek') {
                if (!zone.seekAllowed || !options.port.seek || typeof body.positionMs !== 'number' || !Number.isSafeInteger(body.positionMs)
                  || body.positionMs < 0 || body.positionMs > (snap.currentTrack.durationMs ?? 0)) throw new MobileServiceError(400, 'INVALID_REQUEST');
                await options.port.seek(body.positionMs);
              } else {
                if (!options.port.lyrics) throw new MobileServiceError(503, 'BUSY');
                const lyrics = await options.port.lyrics(snap.currentTrack.id);
                const latest = await options.port.getPlaybackState();
                if (latest.queue.items[latest.queue.index]?.entryId !== body.entryId || latest.selectedZoneId !== snap.selectedZoneId) throw new MobileServiceError(409, 'SOURCE_CHANGED');
                const mappedLines = lyrics.lines.slice(0, 2000).map(line => ({ text: line.text, startMs: line.startMs ?? 0 }));
                const lyricsStatus =
                  lyrics.status === 'loading' || lyrics.status === 'idle'
                    ? 'loading'
                    : lyrics.status === 'ready'
                      ? (mappedLines.length > 0 ? 'ready' : 'missing')
                      : lyrics.status === 'instrumental'
                        ? 'missing'
                        : 'unavailable';
                const lyricsRevision = createHash('sha256')
                  .update(JSON.stringify([lyricsStatus, lyrics.source ?? '', snap.currentTrack.id, mappedLines.length, mappedLines[0]?.text ?? '', mappedLines.at(-1)?.text ?? '']))
                  .digest('hex')
                  .slice(0, 16);
                return encodeJsonReply(200, {
                  ok: true,
                  entryId: body.entryId,
                  status: lyricsStatus,
                  revision: lyricsRevision,
                  lines: mappedLines,
                });
              }
            }
            message = '已更新家庭播放状态。';
            break;
          }
          case 'play':
          case 'pause':
          case 'toggle': {
            const current = await options.port.getPlaybackState();
            if ((body.zoneId != null && body.zoneId !== current.selectedZoneId)
              || (body.queueId != null && body.queueId !== current.queue.queueId)
              || (body.revision != null && body.revision !== current.queue.revision)
              || (body.entryId != null && body.entryId !== current.queue.items[current.queue.index]?.entryId)) {
              throw new MobileServiceError(409, 'SOURCE_CHANGED');
            }
            await options.auth.assertCurrent(principal);
            if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
            // 接力、拖动和按钮点击可能相邻到达。显式播放/暂停只达成指定状态，不做二次翻转。
            const pause = action === 'pause' || (action === 'toggle' && current.state === 'playing');
            if (pause) {
              if (current.state !== 'paused') await options.port.pause();
              message = '已暂停播放。';
            } else {
              if (current.state !== 'playing') await options.port.resume();
              message = '已继续播放。';
            }
            break;
          }
          case 'next': {
            const before = await options.port.getPlaybackState().catch(() => null);
            const queueEmptyAndIdle =
              before !== null &&
              !before.canNext &&
              !before.currentTrack &&
              before.state === 'idle' &&
              (before.queue?.items?.length ?? 0) === 0;
            if (queueEmptyAndIdle) {
              ok = false;
              message = '当前播放队列为空，没有可切换的下一首。';
              break;
            }
            await options.port.next();
            const after = await options.port.getPlaybackState().catch(() => null);
            if (after && !after.currentTrack && after.state === 'idle') {
              if (!before?.currentTrack) {
                ok = false;
                message = '当前播放队列为空，没有可切换的下一首。';
              } else {
                ok = true;
                message = '已是队列最后一首，播放已结束。';
              }
            } else if (
              before &&
              after &&
              !before.canNext &&
              before.currentTrack?.id === after.currentTrack?.id &&
              before.queue?.index === after.queue?.index
            ) {
              ok = false;
              message = '已是最后一首，没有下一首。';
            } else {
              message = '已切换下一首。';
            }
            break;
          }
          case 'previous': {
            const before = await options.port.getPlaybackState().catch(() => null);
            const queueEmptyAndIdle =
              before !== null &&
              !before.canPrevious &&
              !before.currentTrack &&
              before.state === 'idle' &&
              (before.queue?.items?.length ?? 0) === 0;
            if (queueEmptyAndIdle) {
              ok = false;
              message = '当前播放队列为空，没有可切换的上一首。';
              break;
            }
            await options.port.previous();
            const after = await options.port.getPlaybackState().catch(() => null);
            if (after && !after.currentTrack && after.state === 'idle' && !before?.currentTrack) {
              ok = false;
              message = '当前播放队列为空，没有可切换的上一首。';
            } else if (
              before &&
              after &&
              !before.canPrevious &&
              before.currentTrack?.id === after.currentTrack?.id &&
              before.queue?.index === after.queue?.index
            ) {
              ok = false;
              message = '已是第一首，没有上一首。';
            } else {
              message = '已切换上一首。';
            }
            break;
          }
          case 'stop':
            await options.port.stop();
            message = '已停止播放。';
            break;
          case 'selectZone': {
            if (typeof body.zoneId !== 'string' || !body.zoneId.trim()) {
              throw new MobileServiceError(400, 'INVALID_REQUEST');
            }
            await options.port.selectZone(body.zoneId.trim());
            message = '已切换目标播放设备。';
            break;
          }
          case 'discoverUpnp': {
            if (!options.port.discoverUpnp) {
              ok = false;
              message = 'Mac 端 64-bit 音频引擎未就绪。';
              break;
            }
            const snap = await options.port.discoverUpnp();
            const count = snap.upnpDevices.filter((d) => d.online).length;
            message = count > 0
              ? `已扫描到 ${count} 台局域网 UPnP 网播设备，可在下方直接切换。`
              : '暂未扫描到 UPnP 网播设备，请确认音响（如 Aurender Conductor）已开启 Network Renderer。';
            break;
          }
          case 'applyPreset': {
            if (typeof body.presetId !== 'string' || !body.presetId.trim() || body.presetId.length > 128) {
              throw new MobileServiceError(400, 'INVALID_REQUEST');
            }
            const res = await applyAudioPresetAction(body.presetId.trim());
            ok = res.ok;
            message = res.message;
            break;
          }
          case 'setLoudnessTier': {
            if (!['off', 'gentle', 'night'].includes(String(body.loudnessTier))) {
              throw new MobileServiceError(400, 'INVALID_REQUEST');
            }
            const res = await setLoudnessTierAction(body.loudnessTier as 'off' | 'gentle' | 'night');
            ok = res.ok;
            message = res.message;
            break;
          }
          case 'setPureDirect': {
            if (typeof body.pureDirect !== 'boolean') {
              throw new MobileServiceError(400, 'INVALID_REQUEST');
            }
            const res = await setPureDirectAction(body.pureDirect);
            ok = res.ok;
            message = res.message;
            break;
          }
          case 'updateStudioTone': {
            const payload = isPlainRecord(body.studioTone)
              ? {
                  ...body.studioTone,
                  ...(body.volumeLevelingEnabled !== undefined ? { volumeLevelingEnabled: body.volumeLevelingEnabled } : {}),
                  ...(body.volumeLevelingTargetLufs !== undefined ? { volumeLevelingTargetLufs: body.volumeLevelingTargetLufs } : {}),
                  ...(body.volumeLevelingPreventClipping !== undefined ? { volumeLevelingPreventClipping: body.volumeLevelingPreventClipping } : {}),
                  ...(body.upnpStreamingMode !== undefined ? { upnpStreamingMode: body.upnpStreamingMode } : {}),
                }
              : body;
            const update = parseStudioToneUpdate(payload);
            const res = await updateStudioToneAction(update);
            ok = res.ok;
            message = res.message;
            break;
          }
          case 'resetClips': {
            const res = await resetAudioClipsAction();
            ok = res.ok;
            message = res.message;
            break;
          }
          case 'setVolume': {
            if (typeof body.value !== 'number' || !Number.isFinite(body.value)) {
              throw new MobileServiceError(400, 'INVALID_REQUEST');
            }
            const currentState = await buildRemoteState(options.port);
            const zoneId = typeof body.zoneId === 'string' && body.zoneId.trim()
              ? body.zoneId.trim()
              : currentState.selectedZoneId;
            const outputId = typeof body.outputId === 'string' && body.outputId.trim()
              ? body.outputId.trim()
              : currentState.volume.outputId;
            if (!zoneId || !outputId) {
              ok = false;
              message = '当前 Roon 区域不支持软件音量控制。';
            } else {
              await options.port.setVolume({ zoneId, outputId, how: 'absolute', value: body.value });
              message = '已调整家庭音响音量。';
            }
            break;
          }
          case 'handoffTrack': {
            if (typeof body.trackId !== 'string' || !body.trackId.trim()) {
              throw new MobileServiceError(400, 'INVALID_REQUEST');
            }
            const rawId = body.trackId.trim();
            const source = body.source === 'netease' || rawId.startsWith('nt:') ? 'netease' : 'local';
            if (source === 'netease') {
              const ntMatch = /^nt:[a-f0-9]{16}:([1-9][0-9]{0,31})$/u.exec(rawId)
                ?? /^(?:nt:)?([1-9][0-9]{0,31})$/u.exec(rawId);
              if (!ntMatch) {
                throw new MobileServiceError(400, 'INVALID_REQUEST');
              }
              await options.port.playNeteaseTrack(ntMatch[1]!);
              message = '已将当前网易云曲目投送到家里音响播放。';
            } else {
              const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
              const localMatch = new RegExp(`^(?:mt|lt):${uuid}:(${uuid}):(?:[a-f0-9]{64}|${uuid})$`, 'u').exec(rawId)
                ?? new RegExp(`^(${uuid})$`, 'u').exec(rawId);
              if (!localMatch) {
                throw new MobileServiceError(400, 'INVALID_REQUEST');
              }
              const res = await options.port.playLocalTrack(localMatch[1]!);
              ok = res.ok;
              message = res.message;
            }
            break;
          }
          default:
            throw new MobileServiceError(400, 'INVALID_REQUEST');
        }

        const state = await buildRemoteState(options.port);
        return encodeJsonReply(200, { ok, message, state } as unknown as MobileJsonValue);
      }

      throw new MobileServiceError(404, 'INVALID_REQUEST');
      });
    },
  };
}

export type { LocalPlayRequest };
export { randomUUID };
