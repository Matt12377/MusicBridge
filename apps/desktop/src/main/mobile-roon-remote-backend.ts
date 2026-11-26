import { randomUUID } from 'node:crypto';
import {
  mobileCanonicalJson, parseMobileJson, MOBILE_CODEC_LIMITS,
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
}

const STATE_PATH = '/mobile/v1/roon/state';
const CONTROL_PATH = '/mobile/v1/roon/control';

export function isMobileRoonRemoteRequest(method: string, pathname: string): boolean {
  if (method === 'GET' && pathname === STATE_PATH) return true;
  if (method === 'POST' && pathname === CONTROL_PATH) return true;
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

async function buildRemoteState(port: MobileRoonRemotePort) {
  const [zonesRes, volumeRes, playbackRes] = await Promise.allSettled([
    port.listZones(),
    port.getVolume(),
    port.getPlaybackState(),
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

  return {
    connected: zones.length > 0,
    selectedZoneId: selectedZone?.zoneId ?? null,
    zones,
    volume,
    playback,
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
          case 'next':
            await options.port.next();
            message = '已切换下一首。';
            break;
          case 'previous':
            await options.port.previous();
            message = '已切换上一首。';
            break;
          case 'stop':
            await options.port.stop();
            message = '已停止播放。';
            break;
          case 'selectZone': {
            if (typeof body.zoneId !== 'string' || !body.zoneId.trim()) {
              throw new MobileServiceError(400, 'INVALID_REQUEST');
            }
            await options.port.selectZone(body.zoneId.trim());
            message = '已切换目标 Roon 播放区域。';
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
