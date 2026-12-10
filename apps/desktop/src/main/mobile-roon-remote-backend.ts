import { randomUUID } from 'node:crypto';
import {
  mobileCanonicalJson, parseMobileJson, MOBILE_CODEC_LIMITS,
  type AudioDspConfig, type AudioEngineSnapshot,
  type LocalPlayRequest, type PlaybackSnapshot, type VolumeRequest, type VolumeSnapshot,
  type MobileHeaderPairs, type MobileJsonValue,
} from '@music-bridge/contracts';
import { MobileServiceError, type MobileAuthService } from '../../../../packages/bridge-core/src/mobile/types.js';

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
}

export interface MobileRoonRemotePort {
  listZones(): Promise<{ zones: readonly MobileRoonZoneSummary[] }>;
  selectZone(zoneId: string): Promise<unknown>;
  getVolume(): Promise<VolumeSnapshot | null>;
  setVolume(request: VolumeRequest): Promise<unknown>;
  getPlaybackState(): Promise<PlaybackSnapshot>;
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
}

const STATE_PATH = '/mobile/v1/roon/state';
const CONTROL_PATH = '/mobile/v1/roon/control';
const AUDIO_ENGINE_STATE_PATH = '/mobile/v1/audio-engine/state';
const AUDIO_ENGINE_PRESET_PATH = '/mobile/v1/audio-engine/preset';
const AUDIO_ENGINE_LOUDNESS_PATH = '/mobile/v1/audio-engine/loudness';
const AUDIO_ENGINE_PURE_DIRECT_PATH = '/mobile/v1/audio-engine/pure-direct';

export function isMobileRoonRemoteRequest(method: string, pathname: string): boolean {
  if (method === 'GET' && (pathname === STATE_PATH || pathname === AUDIO_ENGINE_STATE_PATH)) return true;
  if (
    method === 'POST' &&
    (pathname === CONTROL_PATH ||
      pathname === AUDIO_ENGINE_PRESET_PATH ||
      pathname === AUDIO_ENGINE_LOUDNESS_PATH ||
      pathname === AUDIO_ENGINE_PURE_DIRECT_PATH)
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

function summarizeAudioEngine(ae: AudioEngineSnapshot | null | undefined) {
  if (!ae) return null;
  return {
    available: ae.engineAvailable,
    pureDirect: ae.config.output.pureDirect,
    recordingPureDirectLocked: ae.recordingPureDirectLocked === true,
    activePresetId: ae.activePresetId,
    loudnessEnabled: ae.config.loudness.enabled,
    loudnessMode: ae.config.loudness.mode,
    loudnessTier: ae.config.loudness.tier,
    backend: ae.telemetry.backend,
    deviceName: ae.telemetry.deviceName,
    outputFormat: ae.telemetry.outputFormat,
    bitPerfect: ae.telemetry.bitPerfect,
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
      selected: !!z.selected,
    }))
    : [];
  const selectedZone = zones.find((z) => z.selected) ?? zones[0] ?? null;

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
  const playback = {
    state: snap?.state ?? 'idle',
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
    audioEngine,
  };
}

export function createMobileRoonRemoteBackend(options: {
  auth: MobileAuthService;
  port: MobileRoonRemotePort;
  assertCurrent(): void;
}): MobileRoonRemoteBackend {
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      await options.auth.authenticate(input.accessToken);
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

      const applyAudioPresetAction = async (presetId: string): Promise<{ ok: boolean; message: string }> => {
        if (!options.port.applyAudioPreset) {
          return { ok: false, message: 'Mac 端 64-bit 音频引擎未就绪。' };
        }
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
        next.loudness.mode = 'scene_tier';
        next.loudness.tier = tier;
        next.loudness.enabled = tier !== 'off';
        if (tier !== 'off') next.output.pureDirect = false;
        await options.port.updateAudioConfig(next);
        const label = tier === 'night' ? '深夜饱满' : tier === 'gentle' ? '轻声微补' : '关闭';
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
        await options.port.updateAudioConfig(next);
        return { ok: true, message: enabled ? '已开启 Pure Direct 纯直通。' : '已关闭 Pure Direct，恢复 64-bit DSP 调音。' };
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
          case 'play':
            await options.port.resume();
            message = '已继续播放。';
            break;
          case 'pause':
            await options.port.pause();
            message = '已暂停播放。';
            break;
          case 'toggle': {
            const current = await options.port.getPlaybackState();
            if (current.state === 'playing') {
              await options.port.pause();
              message = '已暂停播放。';
            } else {
              await options.port.resume();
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
    },
  };
}

export type { LocalPlayRequest };
export { randomUUID };
