import type { VolumeRequest, VolumeSnapshot } from '@music-bridge/contracts';
import { ROON_DIAGNOSTIC_EVENTS, type LocalRoonStartupDiagnostic } from '@music-bridge/contracts';
import { readVolume, planVolume } from './volume.js';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isProxy } from 'node:util/types';
import type { RemoteCoreMode, RoonImageShapeSummary } from '@music-bridge/contracts';
import { BridgeError } from '../shared/errors.js';
import type { Logger } from '../shared/logger.js';
import type {
  RoonPlayRequest,
  RoonOperationOptions,
  RoonGatewayStage,
  RoonPort,
  RoonState,
  RoonNativePlaybackState,
  RoonPlaybackConfirmationRequest,
  RoonPlaybackObservation,
  RoonTransportState,
  RoonTerminalReason,
  RoonTimeEvent,
} from './types.js';
import {
  createProductionRoonSdk,
  closeRoonConnection,
  readRoonCoreNetworkConnection,
  type RoonApiInstance,
  type RoonAudioInputService,
  type RoonAudioInputPlayOptions,
  type RoonAudioInputSession,
  type RoonCore,
  type RoonCoreNetworkConnection,
  type RoonRequiredServiceConstructor,
  type RoonSdk,
  type RoonSettingsRequest,
  type RoonSettingsService,
  type RoonStatusService,
  type RoonTransportControl,
  type RoonZone,
  type RoonZoneChangeMessage,
} from './sdk.js';
import {
  createRoonLibraryService,
  type RoonBrowseShapeSummary,
  type RoonLibraryService,
} from './library.js';

interface SettingsState {
  output?: {
    output_id?: string;
    display_name?: string;
  };
}

type RoonPlaybackPhase = 'awaiting_session' | 'awaiting_playing';

interface ActiveRoonPlaybackContext {
  generation: number;
  trackId: string;
  zoneId: string;
  dispatched?: boolean;
  session?: RoonAudioInputSession;
  sessionId?: string;
  localRequest?: RoonPlayRequest;
  cancel?: () => void;
  stopping?: boolean;
  stopFailed?: boolean;
  stopPending?: Promise<void>;
  requestStop?: () => void;
  confirmStop?: () => void;
  integrationRequest: RoonPlayRequest;
  integrationStartedAt: number;
}

interface PlaybackConfirmationWaiter {
  request: RoonPlaybackConfirmationRequest;
  resolve: (observation: RoonPlaybackObservation) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  removeAbort?: () => void;
}

function cancelledOperation(signal?: AbortSignal): BridgeError {
  return new BridgeError('BAD_REQUEST', 'Roon操作已取消', {
    httpStatus: 409, details: { reason: 'operation_cancelled' }, cause: signal?.reason,
  });
}

export type SanitizedRoonErrorClass =
  | 'missing_required_field'
  | 'invalid_zone'
  | 'invalid_icon'
  | 'unknown_service'
  | 'unsupported'
  | 'other'
  | 'none';

export interface RoonResponseBodySummary {
  bodyPresent: boolean;
  bodyType: string;
  bodyKeys: string[];
  errorMessagePresent: boolean;
  sanitizedErrorClass: SanitizedRoonErrorClass;
  sanitizedErrorText?: string;
}

export interface RoonAudioInputAdapterOptions {
  sessionBeginTimeoutMs?: number;
  playingTimeoutMs?: number;
  transportTimeoutMs?: number;
  trackIdFactory?: () => string;
  playbackMode?: 'channel' | 'track';
  mode?: RemoteCoreMode;
  iconPort?: number;
  coreHost?: string;
  corePort?: number;
  onCoreNetworkChanged?: (connection: RoonCoreNetworkConnection | undefined) => Promise<void>;
  isTrustedMediaOrigin?: (origin: string) => boolean;
  onIntegrationDiagnostic?: (request: RoonPlayRequest, event: RoonIntegrationDiagnosticEvent) => void;
  onTimeShape?: (summary: RoonTimeShapeSummary) => void;
  onBrowseShape?: (summary: RoonBrowseShapeSummary) => void;
  onImageShape?: (summary: RoonImageShapeSummary) => void;
}

export interface RoonIntegrationDiagnosticEvent {
  stage: 'stopping' | 'stopped' | 'begin_session' | 'session_began' | 'play_dispatched' | 'playing' | 'paused' | 'session_timeout' | 'failed';
  current: boolean;
  durationMs: number;
  phase?: 'awaiting_session' | 'awaiting_playing';
}

const DEFAULT_SESSION_BEGIN_TIMEOUT_MS = 10_000;
const DEFAULT_PLAYING_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSPORT_TIMEOUT_MS = 10_000;
const DIRECT_RECONNECT_DELAYS_MS = [250, 1_000, 4_000, 10_000, 30_000] as const;
const MAX_ROON_TIME_SHAPE_KEYS = 16;
const MAX_ROON_TIME_MS = 24 * 60 * 60 * 1_000;

export interface RoonTimeCandidateSummary {
  path: string;
  type: string;
  finite?: boolean;
  safeInteger?: boolean;
  nonNegative?: boolean;
  durationBounded?: boolean;
}

export interface RoonTimeShapeSummary {
  bodyPresent: boolean;
  bodyType: string;
  topLevelKeys: string[];
  nestedKeys: string[];
  candidates: RoonTimeCandidateSummary[];
}

function messageName(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object' && 'name' in message) {
    const name = (message as { name?: unknown }).name;
    return typeof name === 'string' ? name : 'Unknown';
  }
  return 'Unknown';
}

function readSessionId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('session_id' in value)) {
    return undefined;
  }
  const sessionId = (value as { session_id?: unknown }).session_id;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined;
}

function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isSafeKey(value: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(value);
}

function safeKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value)
    .filter(isSafeKey)
    .sort()
    .slice(0, MAX_ROON_TIME_SHAPE_KEYS);
}

function summarizeCandidate(path: string, value: unknown): RoonTimeCandidateSummary {
  const type = valueType(value);
  if (type !== 'number') return { path, type };
  const numericValue = value as number;
  return {
    path,
    type,
    finite: Number.isFinite(numericValue),
    safeInteger: Number.isSafeInteger(numericValue),
    nonNegative: numericValue >= 0,
    durationBounded: Number.isFinite(numericValue) && numericValue >= 0 && numericValue <= MAX_ROON_TIME_MS,
  };
}

export function summarizeRoonTimePayload(value: unknown): RoonTimeShapeSummary {
  const bodyPresent = value !== undefined && value !== null;
  const bodyType = valueType(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { bodyPresent, bodyType, topLevelKeys: [], nestedKeys: [], candidates: [] };
  }

  const body = value as Record<string, unknown>;
  const topLevelKeys = safeKeys(body);
  const nestedKeys: string[] = [];
  const candidates: RoonTimeCandidateSummary[] = [];
  for (const key of topLevelKeys) {
    const candidate = body[key];
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const nested = candidate as Record<string, unknown>;
      for (const nestedKey of safeKeys(nested)) {
        const path = `${key}.${nestedKey}`;
        nestedKeys.push(path);
        candidates.push(summarizeCandidate(path, nested[nestedKey]));
      }
      continue;
    }
    candidates.push(summarizeCandidate(key, candidate));
  }

  return { bodyPresent, bodyType, topLevelKeys, nestedKeys, candidates };
}

function readRoonTimeMs(
  value: unknown,
  onTimeShape?: (summary: RoonTimeShapeSummary) => void,
): number | undefined {
  try {
    onTimeShape?.(summarizeRoonTimePayload(value));
  } catch {
    // Sampling must never change playback behavior.
  }

  // A redacted real-Core capture verified that Time uses a non-negative,
  // safe-integer millisecond field named seek_position_ms. Keep all other
  // shapes fail-closed so an upstream protocol change cannot skew lyrics.
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const positionMs = (value as { seek_position_ms?: unknown }).seek_position_ms;
  if (
    typeof positionMs !== 'number' ||
    !Number.isSafeInteger(positionMs) ||
    positionMs < 0 ||
    positionMs > MAX_ROON_TIME_MS
  ) {
    return undefined;
  }
  return positionMs;
}

function readErrorMessage(body: unknown): string | undefined {
  if (typeof body === 'string') return body;
  if (!body || typeof body !== 'object') return undefined;

  for (const key of ['error_message', 'errorMessage', 'message', 'error']) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
    if (value && typeof value === 'object') {
      const nestedMessage = (value as Record<string, unknown>).message;
      if (typeof nestedMessage === 'string' && nestedMessage.trim().length > 0) {
        return nestedMessage;
      }
    }
  }
  return undefined;
}

function classifyRoonError(message: string | undefined): SanitizedRoonErrorClass {
  if (!message) return 'none';
  const normalized = message.toLowerCase();
  if (/(?:missing|required|must\s+provide|mandatory)/.test(normalized)) {
    return 'missing_required_field';
  }
  if (/(?:zone|output)/.test(normalized)) return 'invalid_zone';
  if (/(?:icon|png|image)/.test(normalized)) return 'invalid_icon';
  if (/(?:service|method|endpoint)/.test(normalized)) return 'unknown_service';
  if (/(?:unsupported|not\s+supported)/.test(normalized)) return 'unsupported';
  return 'other';
}

function safeErrorText(errorClass: SanitizedRoonErrorClass): string | undefined {
  switch (errorClass) {
    case 'missing_required_field':
      return 'missing required field';
    case 'invalid_zone':
      return 'invalid zone';
    case 'invalid_icon':
      return 'invalid icon';
    case 'unknown_service':
      return 'unknown service';
    case 'unsupported':
      return 'unsupported';
    case 'other':
      return 'roon request error';
    case 'none':
      return undefined;
  }
}

export const FORMAL_ROON_EXTENSION_ID = 'com.musicbridgeforroon.netease.poc';
export const DEVELOPMENT_ROON_EXTENSION_ID = 'com.musicbridgeforroon.netease.dev';
export const FORMAL_ROON_DISPLAY_NAME = 'Music Bridge for Roon';
export const DEVELOPMENT_ROON_DISPLAY_NAME = 'Music Bridge for Roon — Dev Mac';
export const DEVELOPMENT_ROON_SETTINGS_KEY = 'settings.remote-core-development';

function isLocalPngIconUrl(value: string, expectedPort: number, isTrustedMediaOrigin?: (origin: string) => boolean): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'http:' &&
      ((url.hostname === '127.0.0.1' && url.port === String(expectedPort)) || isTrustedMediaOrigin?.(url.origin) === true) &&
      url.pathname === '/assets/icon.png' &&
      url.search === '' &&
      url.hash === '' &&
      url.username === '' &&
      url.password === ''
    );
  } catch {
    return false;
  }
}

function readGatewayStage(value: unknown): RoonGatewayStage {
  switch (value) {
    case 'headers':
    case 'streaming':
    case 'completed':
    case 'aborted':
    case 'error':
      return value;
    default:
      return 'none';
  }
}

export function summarizeRoonResponseBody(body: unknown): RoonResponseBodySummary {
  const bodyPresent = body !== undefined && body !== null;
  const bodyType = body === null ? 'null' : typeof body;
  const bodyKeys =
    body && typeof body === 'object' ? Object.keys(body).slice(0, 16) : [];
  const errorMessage = readErrorMessage(body);
  const sanitizedErrorClass = classifyRoonError(errorMessage);
  const sanitizedErrorText = safeErrorText(sanitizedErrorClass);

  return {
    bodyPresent,
    bodyType,
    bodyKeys,
    errorMessagePresent: Boolean(errorMessage),
    sanitizedErrorClass,
    ...(sanitizedErrorText ? { sanitizedErrorText } : {}),
  };
}

function isConnectionErrorEvent(event: string): boolean {
  return /^(?:MooError|ConnectionError|ConnectionClosed|ConnectionLost|Disconnected|NetworkError)$/i.test(
    event,
  );
}

function timeoutError(phase: RoonPlaybackPhase): BridgeError {
  const timeoutCode =
    phase === 'awaiting_session'
      ? 'ROON_SESSION_BEGIN_TIMEOUT'
      : 'ROON_PLAYING_TIMEOUT';
  return new BridgeError('ROON_TIMEOUT', timeoutCode, {
    httpStatus: 504,
    details: { phase, timeoutCode },
  });
}

function protocolError(
  phase: RoonPlaybackPhase,
  reason: string,
  event?: string,
): BridgeError {
  return new BridgeError('ROON_MEDIA_ERROR', 'Roon Audio Input session protocol error', {
    httpStatus: 502,
    details: {
      phase,
      reason,
      ...(event ? { event } : {}),
    },
  });
}

function readSettings(value: unknown): SettingsState {
  if (!value || typeof value !== 'object') return {};
  const settings = value as { output?: unknown; zone?: unknown };
  const output = settings.output ?? settings.zone;
  if (!output || typeof output !== 'object') return {};

  const outputId = (output as { output_id?: unknown }).output_id;
  const displayName = (output as { display_name?: unknown; name?: unknown }).display_name
    ?? (output as { name?: unknown }).name;
  return {
    output: {
      ...(typeof outputId === 'string' ? { output_id: outputId } : {}),
      ...(typeof displayName === 'string' ? { display_name: displayName } : {}),
    },
  };
}

function readSettingsInput(value: unknown): SettingsState {
  if (!value || typeof value !== 'object') return {};
  return readSettings((value as { values?: unknown }).values);
}

function readZoneId(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || !('zone_id' in value)) {
    return undefined;
  }
  const zoneId = (value as { zone_id?: unknown }).zone_id;
  return typeof zoneId === 'string' ? zoneId : undefined;
}

function isRoonZone(value: unknown): value is RoonZone {
  if (!value || typeof value !== 'object' || !('zone_id' in value)) {
    return false;
  }
  return typeof (value as { zone_id?: unknown }).zone_id === 'string';
}

function readZonePositionMs(zone: RoonZone | undefined): number | undefined {
  const seconds = zone?.now_playing?.seek_position ?? zone?.seek_position;
  if (
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    seconds > MAX_ROON_TIME_MS / 1_000
  ) return undefined;
  const milliseconds = Math.round(seconds * 1_000);
  return Number.isSafeInteger(milliseconds) ? milliseconds : undefined;
}

function readDisplayLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().replace(/\s+/gu, ' ');
  return normalized.length > 0 && normalized.length <= 512 ? normalized : undefined;
}

function readZoneNowPlaying(zone: RoonZone | undefined): RoonPlaybackObservation['nowPlaying'] {
  const nowPlaying = zone?.now_playing;
  if (!nowPlaying) return undefined;
  const title = readDisplayLine(
    nowPlaying.three_line?.line1
      ?? nowPlaying.two_line?.line1
      ?? nowPlaying.one_line?.line1,
  );
  const artist = readDisplayLine(
    nowPlaying.three_line?.line2
      ?? nowPlaying.two_line?.line2,
  );
  const album = readDisplayLine(nowPlaying.three_line?.line3);
  const durationMs = typeof nowPlaying.length === 'number'
    && Number.isFinite(nowPlaying.length)
    && nowPlaying.length >= 0
    && nowPlaying.length <= MAX_ROON_TIME_MS / 1_000
    ? Math.round(nowPlaying.length * 1_000)
    : undefined;
  if (!title && !artist && !album && durationMs === undefined) return undefined;
  return {
    ...(title ? { title } : {}),
    ...(artist ? { artist } : {}),
    ...(album ? { album } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function normalizedIdentity(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US');
}

function normalizedTrackIdentity(value: string): string {
  return normalizedIdentity(value).replace(
    /^(?:\d{1,3}\s*[-–—]\s*\d{1,3}|\d{1,3}\s*(?:[.．、:：)]|[-–—]))\s+/u,
    '',
  );
}

function relatedIdentity(left: string, right: string): boolean {
  const normalizedLeft = normalizedIdentity(left);
  const normalizedRight = normalizedIdentity(right);
  return normalizedLeft === normalizedRight
    || normalizedLeft.includes(normalizedRight)
    || normalizedRight.includes(normalizedLeft);
}

function observationMatchesTrack(
  observation: RoonPlaybackObservation,
  track: NonNullable<RoonPlaybackConfirmationRequest['track']>,
  allowMetadataAliases = false,
): boolean {
  const nowPlaying = observation.nowPlaying;
  if (
    !nowPlaying?.title
    || normalizedTrackIdentity(nowPlaying.title) !== normalizedTrackIdentity(track.title)
  ) {
    return false;
  }
  const corroborations: boolean[] = [];
  if (nowPlaying.artist) {
    corroborations.push(track.artists.some((artist) => relatedIdentity(nowPlaying.artist!, artist)));
  }
  if (nowPlaying.album) corroborations.push(relatedIdentity(nowPlaying.album, track.album));
  const durationPresent = nowPlaying.durationMs !== undefined && track.durationMs !== undefined;
  const durationMatches = durationPresent && Math.abs(nowPlaying.durationMs! - track.durationMs!) <= 2_000;
  // 可核对的时长冲突具有否决权；别名不能把明显不同版本当作确认。
  if (durationPresent && !durationMatches) return false;
  if (allowMetadataAliases && durationMatches) return true;
  if (corroborations.some(value => !value)) return false;
  if (corroborations.length > 0) return true;
  return durationMatches || (track.artists.length === 0 && track.album.trim().length === 0 && track.durationMs === undefined);
}

function observationMatchesRequest(
  observation: RoonPlaybackObservation | undefined,
  request: RoonPlaybackConfirmationRequest,
): observation is RoonPlaybackObservation {
  const stateMatches = request.state === 'inactive'
    ? observation?.state === 'paused' || observation?.state === 'stopped'
    : observation?.state === request.state;
  return Boolean(
    observation
    && observation.revision > request.afterRevision
    && observation.zoneId === request.zoneId
    && stateMatches
    && (!request.requirePosition || observation.positionMs !== undefined)
    && (request.positionMs === undefined
      || (observation.positionMs !== undefined
        && Math.abs(observation.positionMs - request.positionMs) <= 1_500))
    && (!request.track || observationMatchesTrack(observation, request.track, request.allowMetadataAliases)),
  );
}

export const MOUSA_ROON_EXTENSION_VERSION = '7.0.0';

export class RoonAudioInputAdapter implements RoonPort {
  private connectionEpoch = 0;
  private localTargetEpoch = 0;
  private roon: RoonApiInstance | undefined;
  private core: RoonCore | undefined;
  private pairedCandidate: RoonCore | undefined;
  private startEpoch = 0;
  private shuttingDown = false;
  private coreNetworkWork: Promise<void> = Promise.resolve();
  private directConnection: unknown;
  private directConnectionEpoch = 0;
  private directReconnectCount = 0;
  private directReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private statusService: RoonStatusService | undefined;
  private audioInput: RoonAudioInputService | undefined;
  private libraryService: RoonLibraryService | undefined;
  private settings: SettingsState = {};
  private readonly zones = new Map<string, RoonZone>();
  private selectedZone: RoonZone | undefined;
  private zoneRevision = 0;
  private readonly zoneRevisions = new Map<string, number>();
  private readonly zonePlaybackRevisions = new Map<string, number>();
  private playbackGeneration = 0;
  private activePlaybackContext: ActiveRoonPlaybackContext | undefined;
  private state: RoonState = { status: 'discovering' };
  private terminalHandler: (reason: RoonTerminalReason) => void = () => undefined;
  private readonly sessionBeginTimeoutMs: number;
  private readonly playingTimeoutMs: number;
  private readonly transportTimeoutMs: number;
  private readonly trackIdFactory: () => string;
  private readonly playbackMode: 'channel' | 'track';
  private readonly mode: RemoteCoreMode;
  private readonly iconPort: number;
  private readonly coreHost: string | undefined;
  private readonly corePort: number | undefined;
  private readonly settingsKey: string;
  private readonly extensionId: string;
  private readonly displayName: string;
  private readonly onTimeShape: ((summary: RoonTimeShapeSummary) => void) | undefined;
  private readonly onBrowseShape: ((summary: RoonBrowseShapeSummary) => void) | undefined;
  private readonly onImageShape: ((summary: RoonImageShapeSummary) => void) | undefined;
  private readonly onCoreNetworkChanged: RoonAudioInputAdapterOptions['onCoreNetworkChanged'];
  private readonly isTrustedMediaOrigin: RoonAudioInputAdapterOptions['isTrustedMediaOrigin'];
  private readonly onIntegrationDiagnostic: RoonAudioInputAdapterOptions['onIntegrationDiagnostic'];
  private activeTimerCount = 0;
  private stateHandler: () => void = () => undefined;
  private timeHandler: (event: RoonTimeEvent) => void = () => undefined;
  private readonly playbackConfirmationWaiters = new Set<PlaybackConfirmationWaiter>();

  constructor(
    private readonly logger: Logger,
    private readonly sdk: RoonSdk = createProductionRoonSdk(),
    options: RoonAudioInputAdapterOptions = {},
  ) {
    this.sessionBeginTimeoutMs = options.sessionBeginTimeoutMs ?? DEFAULT_SESSION_BEGIN_TIMEOUT_MS;
    this.playingTimeoutMs = options.playingTimeoutMs ?? DEFAULT_PLAYING_TIMEOUT_MS;
    this.transportTimeoutMs = options.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
    this.trackIdFactory = options.trackIdFactory ?? (() => `musicbridge-${randomUUID()}`);
    this.playbackMode = options.playbackMode ?? 'track';
    this.mode = options.mode ?? 'local-core';
    this.iconPort = options.iconPort ?? 38502;
    this.coreHost = options.coreHost;
    this.corePort = options.corePort;
    this.settingsKey =
      this.mode === 'remote-core-development' ? DEVELOPMENT_ROON_SETTINGS_KEY : 'settings';
    this.extensionId =
      this.mode === 'remote-core-development'
        ? DEVELOPMENT_ROON_EXTENSION_ID
        : FORMAL_ROON_EXTENSION_ID;
    this.displayName =
      this.mode === 'remote-core-development'
        ? DEVELOPMENT_ROON_DISPLAY_NAME
        : FORMAL_ROON_DISPLAY_NAME;
    this.onTimeShape = options.onTimeShape;
    this.onBrowseShape = options.onBrowseShape;
    this.onImageShape = options.onImageShape;
    this.onCoreNetworkChanged = options.onCoreNetworkChanged;
    this.isTrustedMediaOrigin = options.isTrustedMediaOrigin;
    this.onIntegrationDiagnostic = options.onIntegrationDiagnostic;
  }

  setTerminalHandler(handler: (reason: RoonTerminalReason) => void): void {
    this.terminalHandler = handler;
  }

  setStateHandler(handler: () => void): void {
    this.stateHandler = handler;
  }

  setTimeHandler(handler: (event: RoonTimeEvent) => void): void {
    this.timeHandler = handler;
  }

  listZones(): readonly RoonZone[] {
    return [...this.zones.values()].map((zone) => ({
      ...zone,
      ...(zone.outputs ? { outputs: zone.outputs.map((output) => ({ ...output })) } : {}),
    }));
  }

  getLibraryService(): RoonLibraryService | undefined {
    return this.libraryService;
  }

  selectZone(zoneId: string): void {
    const zone = this.zones.get(zoneId);
    if (!zone) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Requested Roon Zone is unavailable', {
        httpStatus: 409,
      });
    }
    const output = zone.outputs?.find(
      (candidate) => typeof candidate.output_id === 'string' && candidate.output_id.length > 0,
    );
    if (!output?.output_id) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Requested Roon Zone has no output', {
        httpStatus: 409,
      });
    }
    this.settings = {
      output: {
        output_id: output.output_id,
        ...(output.display_name ? { display_name: output.display_name } : {}),
      },
    };
    this.roon?.save_config(this.settingsKey, this.settings);
    this.updateSelectedZone();
  }

  async start(): Promise<void> {
    if (this.roon) return;
    this.shuttingDown = false;
    const startEpoch = ++this.startEpoch;

    this.roon = this.sdk.createApi({
      extension_id: this.extensionId,
      display_name: this.displayName,
      display_version: MOUSA_ROON_EXTENSION_VERSION,
      publisher: this.displayName,
      email: 'local-only@example.invalid',
      website: 'https://github.com/RoonLabs/roon-connect-stream-example',
      log_level: 'none',
      force_server: true,
      core_paired: (core) => {
        if (this.startEpoch === startEpoch && !this.shuttingDown) this.onCorePaired(core);
      },
      core_unpaired: (core) => {
        if (this.startEpoch === startEpoch && !this.shuttingDown) this.onCoreUnpaired(core);
      },
    });

    this.settings = readSettings(this.roon.load_config(this.settingsKey));

    const settingsService: RoonSettingsService = this.sdk.createSettings(this.roon, {
      get_settings: (callback: (layout: unknown) => void) => {
        callback(this.makeSettingsLayout(this.settings));
      },
      save_settings: (
        request: RoonSettingsRequest,
        _isDryRun: boolean,
        incoming: unknown,
      ) => {
        const next = readSettingsInput(incoming);
        const layout = this.makeSettingsLayout(next);
        request.send_complete('Success', { settings: layout });
        this.settings = next;
        this.roon?.save_config(this.settingsKey, this.settings);
        this.updateSelectedZone();
      },
    });

    this.statusService = this.sdk.createStatus(this.roon);
    const requiredServices: RoonRequiredServiceConstructor[] = [
      this.sdk.audioInputService,
      this.sdk.transportService,
    ];
    // Browse/Image are capability additions. They must not prevent the
    // transport extension from pairing when a Core does not authorize them.
    const optionalServices = [this.sdk.browseService, this.sdk.imageService]
      .filter((service): service is RoonRequiredServiceConstructor => service !== undefined);
    this.roon.init_services({
      provided_services: [settingsService, this.statusService],
      required_services: requiredServices,
      optional_services: optionalServices,
    });
    this.setStatus('discovering', 'Ready to pair', true);
    if (this.coreHost && this.corePort && this.roon.ws_connect) {
      this.directReconnectCount = 0;
      this.connectDirectCore(this.roon);
    } else {
      this.roon.start_discovery();
    }
  }

  private clearDirectReconnectTimer(): void {
    if (!this.directReconnectTimer) return;
    clearTimeout(this.directReconnectTimer);
    this.directReconnectTimer = undefined;
    this.activeTimerCount = Math.max(0, this.activeTimerCount - 1);
  }

  private connectDirectCore(api: RoonApiInstance): void {
    if (this.roon !== api || this.shuttingDown || !api.ws_connect || !this.coreHost || !this.corePort) return;
    const epoch = ++this.directConnectionEpoch;
    const retry = (): void => {
      if (this.roon !== api || this.shuttingDown || epoch !== this.directConnectionEpoch || this.directReconnectTimer) return;
      const delay = DIRECT_RECONNECT_DELAYS_MS[this.directReconnectCount];
      if (delay === undefined) {
        this.logger.warn('roon_connection_error', { phase: 'direct_connect', reason: 'retry_limit' });
        return;
      }
      this.directReconnectCount += 1;
      this.activeTimerCount += 1;
      this.directReconnectTimer = setTimeout(() => {
        this.directReconnectTimer = undefined;
        this.activeTimerCount = Math.max(0, this.activeTimerCount - 1);
        if (this.roon !== api || this.shuttingDown || epoch !== this.directConnectionEpoch) return;
        // 先使旧连接回调失效，再关闭它，避免close/error同时派生重拨。
        this.directConnectionEpoch += 1;
        closeRoonConnection(this.directConnection);
        this.directConnection = undefined;
        this.connectDirectCore(api);
      }, delay);
    };
    try {
      this.directConnection = api.ws_connect({
        host: this.coreHost,
        port: this.corePort,
        onclose: retry,
        onerror: () => {
          if (this.roon !== api || this.shuttingDown || epoch !== this.directConnectionEpoch) return;
          this.logger.warn('roon_connection_error', { phase: 'direct_connect' });
          retry();
        },
      });
    } catch {
      this.logger.warn('roon_connection_error', { phase: 'direct_connect' });
      retry();
    }
  }

  private integrationDiagnostic(request: RoonPlayRequest, startedAt: number, stage: RoonIntegrationDiagnosticEvent['stage'], current: boolean, phase?: RoonPlaybackPhase): void {
    try {
      this.onIntegrationDiagnostic?.(request, {
        stage, current, durationMs: Math.min(86_400_000, Math.max(0, Math.floor(performance.now() - startedAt))),
        ...(phase ? { phase } : {}),
      });
    } catch { /* 旁观诊断不得改变SDK派发或真实回执。 */ }
  }

  captureLocalTarget(): {target: import('@music-bridge/contracts').LocalPlayTarget; isCurrent(): boolean} | null {
    const core=this.core,zone=this.selectedZone,epoch=this.connectionEpoch,targetEpoch=this.localTargetEpoch;
    if(!core || typeof core.core_id!=='string' || !core.core_id || !zone) return null;
    const group=(value: RoonZone | undefined) => JSON.stringify([value?.zone_id,...(value?.outputs ?? []).map(o=>o.output_id).sort()]);
    const identity=group(zone);
    return {target:{core_id:core.core_id,zone_id:zone.zone_id},isCurrent:()=>this.core===core && epoch===this.connectionEpoch && targetEpoch===this.localTargetEpoch && group(this.selectedZone)===identity};
  }
  private sdkDispatch<T>(options:RoonOperationOptions,send:()=>T):T { options.assertCurrent?.(); return options.withDispatch ? options.withDispatch(send) : send(); }
  private localObservation(context:ActiveRoonPlaybackContext,event:import('./types.js').LocalRoonSessionObservation['event']):void {
    const request=context.localRequest; if(!request?.onLocalSession) return;
    request.onLocalSession({event,generation:context.generation,...(context.sessionId?{sessionId:context.sessionId}:{}),isConfirmed:()=>{
      try {request.assertCurrent?.();return this.activePlaybackContext===context && !context.stopping && !!context.sessionId;} catch{return false;}
    },isOwned:()=>this.activePlaybackContext===context});
  }
  async play(request: RoonPlayRequest): Promise<void> {
    const integrationStartedAt = performance.now();
    const requestCore = this.core;
    const requestConnectionEpoch = this.connectionEpoch;
    const connectionCurrent = (): boolean => Boolean(requestCore && this.core === requestCore && this.connectionEpoch === requestConnectionEpoch && !this.shuttingDown);
    if (!this.core || !this.audioInput) {
      throw new BridgeError('ROON_NOT_PAIRED', 'Roon is not paired with the extension', {
        httpStatus: 503,
      });
    }
    if (!this.selectedZone) {
      throw new BridgeError(
        'ROON_ZONE_NOT_SELECTED',
        'Select a Roon Zone in Settings → Extensions → Music Bridge',
        { httpStatus: 409 },
      );
    }

    const capturedZone = this.operationZone(request).zone_id;
    this.integrationDiagnostic(request, integrationStartedAt, 'stopping', connectionCurrent());
    try { await this.stop(); }
    catch (error) {
      this.integrationDiagnostic(request, integrationStartedAt, 'failed', connectionCurrent());
      throw error;
    }
    this.integrationDiagnostic(request, integrationStartedAt, 'stopped', connectionCurrent());
    if (!connectionCurrent()) throw new BridgeError('ROON_NOT_PAIRED', 'Roon控制连接在准备播放期间已变化', { httpStatus: 409 });
    this.operationZone(request, capturedZone);
    const selectedZone = this.selectedZone;
    if (
      !selectedZone ||
      typeof selectedZone.zone_id !== 'string' ||
      selectedZone.zone_id.length === 0
    ) {
      this.setStatus('paired', 'Please configure Zone', true);
      throw new BridgeError(
        'ROON_ZONE_NOT_SELECTED',
        'Selected Roon Zone is no longer available',
        { httpStatus: 409 },
      );
    }
    const selectedZoneSnapshot = Object.freeze({ zone_id: selectedZone.zone_id });
    const iconUrlPresent =
      typeof request.iconUrl === 'string' && request.iconUrl.length > 0;
    if (!iconUrlPresent || !isLocalPngIconUrl(request.iconUrl, this.iconPort, this.isTrustedMediaOrigin)) {
      throw new BridgeError(
        'ROON_MEDIA_ERROR',
        'Roon Audio Input requires a local PNG icon URL',
        { httpStatus: 502, details: { reason: 'invalid_icon_url' } },
      );
    }
    this.setStatus('ready', 'Preparing stream…', false);
    const audioInput = this.audioInput;
    if (!audioInput) {
      throw new BridgeError('ROON_NOT_PAIRED', 'Roon is not paired with the extension', {
        httpStatus: 503,
      });
    }

    const trackId = this.trackIdFactory();
    if (typeof trackId !== 'string' || trackId.length === 0) {
      throw new BridgeError('ROON_MEDIA_ERROR', 'Roon track identity could not be generated', {
        httpStatus: 502,
        details: { reason: 'invalid_track_identity' },
      });
    }
    const generation = ++this.playbackGeneration;
    const playbackContext: ActiveRoonPlaybackContext = { generation, trackId, zoneId: capturedZone, integrationRequest: request, integrationStartedAt, ...(request.onLocalSession ? {localRequest:request} : {}) };
    this.activePlaybackContext = playbackContext;
    const playbackCurrent = (): boolean => connectionCurrent() && this.isCurrentPlaybackGeneration(generation);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let phase: RoonPlaybackPhase = 'awaiting_session';
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const startedAt = Date.now();
      const localDiagnostic = (event:LocalRoonStartupDiagnostic['event'], stagePhase:RoonPlaybackPhase, eventName?:string, errorClass:SanitizedRoonErrorClass='none', callbackWasStale = !this.isCurrentPlaybackGeneration(generation)):void => {
        if(!request.onLocalSession || !request.onLocalDiagnostic || eventName==='Time')return;
        let gatewayStage:RoonGatewayStage='none';
        try{gatewayStage=readGatewayStage(request.gatewayStage?.());}catch{/* 诊断读取不影响播放。 */}
        try{
          request.onLocalDiagnostic({event,stage:{phase:stagePhase,elapsedMs:Math.min(86400000,Math.max(0,Date.now()-startedAt)),gatewayStage,errorClass,
            staleCallback:callbackWasStale,
            ...(eventName===undefined?{}:{eventName:(ROON_DIAGNOSTIC_EVENTS as readonly string[]).includes(eventName)?eventName as NonNullable<LocalRoonStartupDiagnostic['stage']['eventName']>:'Unknown'})}});
        }catch{/* 脱敏诊断绝不能改变原会话或回执。 */}
      };

      const releaseTimeout = (): void => {
        if (!timeout) return;
        clearTimeout(timeout);
        timeout = undefined;
        this.activeTimerCount = Math.max(0, this.activeTimerCount - 1);
      };

      const finish = (error?: Error, callbackWasStale = !playbackCurrent()): void => {
        if (settled) {if(!error)releaseTimeout();return;}
        settled = true;
        request.signal?.removeEventListener('abort', onAbort);
        releaseTimeout();
        if (error) this.integrationDiagnostic(request, integrationStartedAt, 'failed', !callbackWasStale, phase);
        if (error && !playbackContext.stopping) { if (request.onLocalSession && playbackContext.dispatched) this.localObservation(playbackContext,'UNKNOWN'); else this.clearPlaybackContext(generation); }
        if (error) { localDiagnostic('roon_startup_failed',phase,undefined,'other',callbackWasStale); reject(error); }
        else resolve();
      };

      const onAbort = (): void => {
        // 取消的是启动确认，已发送的Session仍由原所有者Stop并等待真实关闭。
        if (playbackContext.dispatched) playbackContext.stopping = true;
        finish(cancelledOperation(request.signal));
      };

      playbackContext.cancel = () => {
        finish(protocolError(phase, 'stopped_by_new_playback'));
      };

      const armTimeout = (nextPhase: RoonPlaybackPhase, durationMs: number): void => {
        phase = nextPhase;
        releaseTimeout();
        this.activeTimerCount += 1;
        timeout = setTimeout(() => {
          timeout = undefined;
          this.activeTimerCount = Math.max(0, this.activeTimerCount - 1);
          const generationCurrent = playbackCurrent();
          this.integrationDiagnostic(request, integrationStartedAt, 'session_timeout', generationCurrent, nextPhase);
          localDiagnostic('roon_session_timeout',nextPhase);
          this.logger.warn('roon_session_timeout', {
            phase: nextPhase,
            elapsedMs: Date.now() - startedAt,
            generationCurrent,
            staleCallback: !generationCurrent,
          });
          if (!generationCurrent) return;
          finish(timeoutError(nextPhase));
        }, durationMs);
      };

      const finishZoneLoss = (): void => {
        const callbackWasStale = !this.isCurrentPlaybackGeneration(generation);
        this.selectedZone = undefined;
        this.setStatus('paired', 'Please configure Zone', true);
        this.clearPlaybackContext(generation);
        this.terminalHandler('zone_lost');
        finish(
          new BridgeError(
            'ROON_ZONE_NOT_SELECTED',
            'Selected Roon Zone was lost',
            { httpStatus: 409, details: { phase } },
          ),
          callbackWasStale,
        );
      };

      const handlePlayEvent = (playMessage: unknown, playBody: unknown): void => {
        const event = messageName(playMessage);
        const generationCurrent = playbackCurrent();
        const staleCallback = !generationCurrent;
        const responseSummary = summarizeRoonResponseBody(playBody);
        localDiagnostic('roon_play_event','awaiting_playing',event,responseSummary.sanitizedErrorClass,staleCallback);
        const trackIdPresent =
          generationCurrent && this.activePlaybackContext?.trackId === trackId;
        let gatewayStage: RoonGatewayStage = 'none';
        try {
          gatewayStage = readGatewayStage(request.gatewayStage?.());
        } catch {
          gatewayStage = 'none';
        }
        this.logger.info('roon_play_event', {
          phase: 'awaiting_playing',
          eventName: event,
          elapsedMs: Date.now() - startedAt,
          bodyPresent: responseSummary.bodyPresent,
          bodyKeys: responseSummary.bodyKeys,
          sanitizedErrorClass: responseSummary.sanitizedErrorClass,
          generationCurrent,
          staleCallback,
          trackIdPresent,
          gatewayStage,
        });
        if (staleCallback) return;
        if (playbackContext.stopping) {
          if (event === 'StoppedUser' || event === 'EndedNaturally') playbackContext.confirmStop?.();
          return;
        }
        switch (event) {
          case 'Playing':
            if (!playbackContext.sessionId) return;
            try {request.assertCurrent?.();this.localObservation(playbackContext,'PLAYING');} catch {this.localObservation(playbackContext,'OWNERSHIP_LOST');return;}
            this.integrationDiagnostic(request, integrationStartedAt, 'playing', true, 'awaiting_playing');
            this.setStatus('playing', 'Playing', false);
            this.setTransportState('playing');
            try {
              request.onStartupStage?.('roon-playing');
            } catch {
              // 受控诊断绝不能改变播放结果。
            }
            finish();
            break;
          case 'Time':
            {
              const positionMs = readRoonTimeMs(playBody, this.onTimeShape);
              const observation = this.getSelectedZonePlaybackObservation();
              if (positionMs !== undefined && observation) {
                this.timeHandler({
                  positionMs,
                  source: 'audio-input',
                  zoneId: observation.zoneId,
                  revision: observation.revision,
                  playbackEpoch: generation,
                  ...(observation.nowPlaying ? { nowPlaying: observation.nowPlaying } : {}),
                });
              }
            }
            break;
          case 'EndedNaturally':
            this.integrationDiagnostic(request, integrationStartedAt, 'stopped', true, 'awaiting_playing');
            this.localObservation(playbackContext,'ENDED');
            this.setStatus('ready', 'Ready', false);
            this.setTransportState('stopped');
            this.terminalHandler('ended');
            this.clearPlaybackContext(generation);
            if (!settled) finish(protocolError('awaiting_playing', 'ended_before_playing', event),staleCallback);
            break;
          case 'StoppedUser':
            this.integrationDiagnostic(request, integrationStartedAt, 'stopped', true, 'awaiting_playing');
            this.setStatus('ready', 'Ready', false);
            this.setTransportState('stopped');
            this.terminalHandler('stopped');
            this.clearPlaybackContext(generation);
            if (!settled) finish(protocolError('awaiting_playing', 'stopped_before_playing', event),staleCallback);
            break;
          case 'Paused':
            try {request.assertCurrent?.();this.localObservation(playbackContext,'PAUSED');} catch {this.localObservation(playbackContext,'OWNERSHIP_LOST');return;}
            this.integrationDiagnostic(request, integrationStartedAt, 'paused', true, 'awaiting_playing');
            // Audio Input reports an external Roon pause through this callback.
            // It is a live session state, not a terminal stop.
            this.setStatus('paused', 'Paused', false);
            this.setTransportState('paused');
            if (!settled) finish();
            break;
          case 'MediaError':
            if (settled) this.integrationDiagnostic(request, integrationStartedAt, 'failed', true, 'awaiting_playing');
            this.setStatus('error', 'Media error', true, 'Roon MediaError');
            this.terminalHandler('media_error');
            this.clearPlaybackContext(generation);
            finish(
              new BridgeError('ROON_MEDIA_ERROR', 'Roon reported a media error', {
                httpStatus: 502,
                details: { phase: 'awaiting_playing', event },
              }),
              staleCallback,
            );
            break;
          case 'ZoneNotFound':
          case 'ZoneLost':
            finishZoneLoss();
            break;
          default:
            if (!settled) finish(protocolError('awaiting_playing', 'unexpected_play_event', event));
            break;
        }
      };

      const handleSessionEvent = (sessionMessage: unknown, body: unknown): void => {
        const sessionEvent = messageName(sessionMessage);
        const generationCurrent = playbackCurrent();
        const staleCallback = !generationCurrent;
        const sessionId = readSessionId(body);
        const responseSummary = summarizeRoonResponseBody(body);
        this.logger.info('roon_session_event', {
          phase,
          eventName: sessionEvent,
          generationCurrent,
          staleCallback,
          trackIdPresent: generationCurrent && this.activePlaybackContext?.trackId === trackId,
          hasSessionId: Boolean(sessionId),
          sanitizedErrorClass: responseSummary.sanitizedErrorClass,
        });
        localDiagnostic('roon_session_event',phase,sessionEvent,responseSummary.sanitizedErrorClass,staleCallback);
        if (staleCallback) return;
        if (playbackContext.stopping) {
          if (sessionEvent === 'SessionEnded') playbackContext.confirmStop?.();
          else if (sessionEvent === 'SessionBegan' && sessionId) playbackContext.requestStop?.();
          return;
        }

        if (sessionEvent === 'SessionBegan') {
          if (settled && !request.onLocalSession) return;
          if (playbackContext.sessionId) return;
          if (!sessionId) {
            localDiagnostic('roon_session_began',phase,'SessionBegan','missing_required_field');
            this.logger.warn('roon_session_began', {
              phase,
              hasSessionId: false,
            });
            finish(protocolError(phase, 'missing_session_id', sessionEvent));
            return;
          }

          armTimeout('awaiting_playing', this.playingTimeoutMs);
          this.logger.info('roon_session_began', {
            phase: 'awaiting_playing',
            hasSessionId: true,
          });
          localDiagnostic('roon_session_began','awaiting_playing','SessionBegan');
          try {
            request.onStartupStage?.('roon-session-began');
          } catch {
            // 受控诊断绝不能改变播放结果。
          }

          try {
            this.operationZone(request, capturedZone);
            playbackContext.sessionId=sessionId;this.localObservation(playbackContext,'SESSION');
            this.integrationDiagnostic(request, integrationStartedAt, 'session_began', playbackCurrent(), 'awaiting_playing');
            this.sdkDispatch(request,()=>audioInput.update_transport_controls(
              {
                session_id: sessionId,
                controls: {
                  is_previous_allowed: false,
                  is_next_allowed: false,
                },
              },
              () => undefined,
            ));
            this.logger.info('roon_play_requested', { phase: 'awaiting_playing' });
            localDiagnostic('roon_play_requested','awaiting_playing');
            const playOptions: RoonAudioInputPlayOptions = {
              session_id: sessionId,
              track_id: trackId,
              type: this.playbackMode,
              slot: 'play',
              media_url: request.mediaUrl,
              ...(this.playbackMode === 'track' ? { seek_position_ms: 0 } : {}),
              info: {
                // track 模式有稳定时长且 Gateway 支持 Range，允许 Core 通过
                // 当前 Zone Transport 发起真实 seek；连续 channel 仍保持不可拖动。
                is_seek_allowed: this.playbackMode === 'track',
                is_pause_allowed: true,
                ...(this.playbackMode === 'track' && request.metadata.durationMs !== undefined
                  ? { length: request.metadata.durationMs / 1000 }
                  : {}),
                one_line: { line1: request.metadata.title },
                two_line: {
                  line1: request.metadata.title,
                  line2: request.metadata.artists.join(' / '),
                },
                three_line: {
                  line1: request.metadata.title,
                  line2: request.metadata.artists.join(' / '),
                  line3: request.metadata.album,
                },
              },
            };
            this.operationZone(request, capturedZone);
            if (playbackContext.stopping) return;
            this.sdkDispatch(request, () => {
              this.integrationDiagnostic(request, integrationStartedAt, 'play_dispatched', playbackCurrent(), 'awaiting_playing');
              return audioInput.play(playOptions, handlePlayEvent);
            });
          } catch (error) {
            this.logger.warn('roon_connection_error', {
              phase: 'awaiting_playing',
              reason: 'play_request_failed',
              generationCurrent: true,
              staleCallback: false,
              trackIdPresent: true,
            });
            if (error instanceof BridgeError && (error.details?.reason === 'operation_cancelled' || error.code === 'ROON_ZONE_NOT_SELECTED')) {
              playbackContext.stopping = true;
              finish(error);
            } else finish(protocolError('awaiting_playing', 'play_request_failed'));
          }
          return;
        }

        if (sessionEvent === 'ZoneNotFound' || sessionEvent === 'ZoneLost') {
          finishZoneLoss();
          return;
        }

        if (sessionEvent === 'InvalidRequest') {
          if (!settled) finish(protocolError(phase, 'invalid_request', sessionEvent));
          return;
        }

        if (sessionEvent === 'SessionEnded') {
          this.integrationDiagnostic(request, integrationStartedAt, 'stopped', true, phase);
          this.localObservation(playbackContext,'ENDED');
          this.terminalHandler(request.onLocalSession ? 'stopped' : 'ended');
          this.setStatus('ready', 'Ready', false);
          this.clearPlaybackContext(generation);
          if (!settled) finish(protocolError(phase, 'session_ended', sessionEvent),staleCallback);
          return;
        }

        if (isConnectionErrorEvent(sessionEvent)) {
          this.logger.warn('roon_connection_error', {
            phase,
            eventName: sessionEvent,
            generationCurrent,
            staleCallback,
            trackIdPresent: generationCurrent && this.activePlaybackContext?.trackId === trackId,
          });
          if (!settled) finish(protocolError(phase, 'connection_error', sessionEvent));
          return;
        }

        if (!settled) {
          finish(protocolError(phase, 'unexpected_session_event', sessionEvent));
        }
      };

      armTimeout('awaiting_session', this.sessionBeginTimeoutMs);
      localDiagnostic('roon_begin_session_requested','awaiting_session');
      this.logger.info('roon_begin_session_requested', {
        phase: 'awaiting_session',
        zoneIdPresent: true,
        iconUrlPresent: true,
        iconKind: 'local-png',
      });

      try {
        request.signal?.addEventListener('abort', onAbort, { once: true });
        this.operationZone(request, capturedZone);
        request.onDispatch?.();
        this.operationZone(request, capturedZone);
        if (settled || playbackContext.stopping) throw cancelledOperation(request.signal);
        const session = this.sdkDispatch(request, () => {
          this.integrationDiagnostic(request, integrationStartedAt, 'begin_session', playbackCurrent(), 'awaiting_session');
          return audioInput.begin_session(
          {
            zone_id: selectedZoneSnapshot.zone_id,
            display_name: this.displayName,
            icon_url: request.iconUrl,
          },
          handleSessionEvent,
          );
        });
        playbackContext.dispatched = true;
        if (this.isCurrentPlaybackGeneration(generation)) {
          playbackContext.session = session;this.localObservation(playbackContext,'DISPATCHED');
        } else {
          session.end_session(() => undefined);
        }
      } catch (error) {
        this.logger.warn('roon_connection_error', {
          phase: 'awaiting_session',
          reason: 'begin_session_failed',
          generationCurrent: this.isCurrentPlaybackGeneration(generation),
          staleCallback: false,
          trackIdPresent: this.isCurrentPlaybackGeneration(generation),
        });
        finish(error instanceof BridgeError ? error : protocolError('awaiting_session', 'begin_session_failed'));
      }
    });
  }

  getVolume(): VolumeSnapshot { return readVolume(this.selectedZone); }

  async setVolume(request: VolumeRequest): Promise<VolumeSnapshot> {
    const transport = this.core?.services.RoonApiTransport;
    if (!transport?.change_volume) throw new BridgeError('ROON_TRANSPORT_UNAVAILABLE', '设备不支持音量调节', {httpStatus:409});
    let plan: VolumeRequest;
    try { plan = planVolume(this.selectedZone, request); }
    catch { throw new BridgeError('BAD_REQUEST', '音量请求无效或设备已变化', {httpStatus:400}); }
    await this.runTransportRequest('volume', callback => transport.change_volume!(plan.outputId, plan.how, plan.value, callback), () => new BridgeError('ROON_TIMEOUT', '设备未确认音量请求', {httpStatus:502}));
    return this.getVolume();
  }

  async seek(positionMs: number, options: RoonOperationOptions = {}): Promise<void> {
    if (
      !Number.isSafeInteger(positionMs) ||
      positionMs < 0 ||
      positionMs > MAX_ROON_TIME_MS
    ) {
      throw new BridgeError('BAD_REQUEST', 'Roon seek position is invalid', { httpStatus: 400 });
    }
    const zone = this.operationZone(options);
    const transport = this.core?.services.RoonApiTransport;
    if (!zone || !transport) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Roon Zone is not selected', { httpStatus: 409 });
    }
    if (zone.is_seek_allowed !== true) {
      throw new BridgeError('ROON_TRANSPORT_UNAVAILABLE', 'Roon seek is not available for this Zone', {
        httpStatus: 409,
      });
    }
    const observation = this.getSelectedZonePlaybackObservation();
    if (!observation) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Roon Zone is not selected', {
        httpStatus: 409,
      });
    }
    await this.runTransportRequest(
      'seek',
      (callback) => this.sdkDispatch(options,()=>transport.seek(zone.zone_id, 'absolute', positionMs / 1_000, callback)),
      () => new BridgeError('ROON_TIMEOUT', 'Roon seek request failed', { httpStatus: 502 }),
    );
    await this.waitForSelectedZonePlayback({
      zoneId: observation.zoneId,
      state: observation.state === 'paused' ? 'paused' : 'playing',
      afterRevision: observation.revision,
      requirePosition: true,
      positionMs,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async control(
    control: 'play' | 'pause' | 'playpause' | 'stop' | 'previous' | 'next',
    options: RoonOperationOptions = {},
  ): Promise<void> {
    if (control === 'stop') return this.controlNativeStop(options);
    const zone = this.operationZone(options);
    const transport = this.core?.services.RoonApiTransport;
    if (!zone || !transport) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Roon Zone is not selected', { httpStatus: 409 });
    }
    const allowed = control === 'pause'
      ? zone.is_pause_allowed
      : control === 'play'
        ? zone.is_play_allowed
        : control === 'previous'
          ? zone.is_previous_allowed
          : control === 'next'
            ? zone.is_next_allowed
            : true;
    if (allowed !== true) {
      throw new BridgeError('ROON_TRANSPORT_UNAVAILABLE', 'Roon transport control is not available', {
        httpStatus: 409,
      });
    }
    await this.runTransportRequest(
      control,
      (callback) => this.sdkDispatch(options,()=>transport.control(zone.zone_id, control, callback)),
      () => new BridgeError('ROON_TIMEOUT', 'Roon transport request failed', { httpStatus: 502 }),
    );
  }

  private async controlNativeStop(options: RoonOperationOptions): Promise<void> {
    const startedAt = performance.now();
    let diagnosticId: string | undefined;
    try { diagnosticId = `roon-stop-${randomUUID()}`; } catch { /* 诊断失效不改变停止请求。 */ }
    let phase: 'dispatch' | 'callback' | 'zone-confirm' = 'dispatch';
    let core: RoonCore | undefined;
    let connectionEpoch: number | undefined;
    let targetEpoch: number | undefined;
    let zoneId: string | undefined;
    let outputIdentity: string | undefined;
    let before: RoonPlaybackObservation | undefined;
    const inactive = (value: RoonPlaybackObservation | undefined): boolean =>
      value?.state === 'paused' || value?.state === 'stopped';
    const matches = () => {
      const current = this.getSelectedZonePlaybackObservation();
      return {
        coreMatches: core === undefined ? null : this.core === core,
        connectionMatches: connectionEpoch === undefined ? null : this.connectionEpoch === connectionEpoch,
        targetMatches: targetEpoch === undefined ? null : this.localTargetEpoch === targetEpoch,
        zoneMatches: zoneId === undefined ? null : this.selectedZone?.zone_id === zoneId,
        outputsMatch: outputIdentity === undefined ? null : JSON.stringify((this.selectedZone?.outputs ?? []).map(output => output.output_id).sort()) === outputIdentity,
        beforeInactive: before ? inactive(before) : null,
        currentInactive: current ? inactive(current) : null,
        revisionAdvanced: before && current ? current.revision > before.revision : null,
      };
    };
    const trace = (outcome: 'begin' | 'success' | 'error' | 'timeout' | 'rejected' | 'idempotent' | 'fresh', code = 'NONE'): void => {
      try {
        this.logger.info('roon_transport_stop_stage', {
          ...(diagnosticId ? { diagnosticId } : {}), phase, outcome, code,
          durationMs: Math.min(86_400_000, Math.max(0, Math.floor(performance.now() - startedAt))),
          ...matches(),
        });
      } catch { /* 阶段旁注不得改变原回调、异常或停止结果。 */ }
    };
    const failureCode = (error: unknown): string => {
      try {
        if (!error || typeof error !== 'object' || isProxy(error)) return 'UNKNOWN';
        const code = Object.getOwnPropertyDescriptor(error, 'code');
        return code && Object.hasOwn(code, 'value')
          && ['ROON_TIMEOUT', 'ROON_ZONE_NOT_SELECTED', 'ROON_TRANSPORT_UNAVAILABLE', 'BAD_REQUEST', 'INTERNAL_ERROR'].includes(code.value)
          ? code.value as string : 'UNKNOWN';
      } catch { return 'UNKNOWN'; }
    };
    try {
      trace('begin');
      const zone = this.operationZone(options);
      core = this.core;
      const transport = core?.services.RoonApiTransport;
      if (!core || !transport) throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Roon Zone is not selected', { httpStatus: 409 });
      connectionEpoch = this.connectionEpoch;
      targetEpoch = this.localTargetEpoch;
      zoneId = zone.zone_id;
      outputIdentity = JSON.stringify((zone.outputs ?? []).map(output => output.output_id).sort());
      before = this.getSelectedZonePlaybackObservation();
      if (!before) throw new BridgeError('ROON_ZONE_NOT_SELECTED', '播放设备在操作期间已变化', { httpStatus: 409 });
      const assertCurrent = (): void => {
        this.operationZone(options, zone.zone_id);
        const current = matches();
        if (current.coreMatches !== true || current.connectionMatches !== true || current.targetMatches !== true
          || current.zoneMatches !== true || current.outputsMatch !== true || this.core?.services.RoonApiTransport !== transport) {
          throw new BridgeError('ROON_ZONE_NOT_SELECTED', '播放设备在操作期间已变化', { httpStatus: 409 });
        }
      };
      await this.runTransportRequest(
        'stop',
        callback => this.sdkDispatch(options, () => transport.control(zone.zone_id, 'stop', callback)),
        () => new BridgeError('ROON_TIMEOUT', 'Roon transport request failed', { httpStatus: 502 }),
        event => {
          if (event === 'dispatch-error') { phase = 'dispatch'; trace('error', 'ROON_TIMEOUT'); }
          else if (event === 'callback-timeout') { phase = 'callback'; trace('timeout', 'ROON_TIMEOUT'); }
          else {
            phase = 'callback';
            trace(event === 'callback-success' ? 'success' : 'error', event === 'callback-success' ? 'NONE' : 'ROON_TIMEOUT');
          }
        },
      );
      // 原请求成功后仍须回核原作者、取消与设备身份；不同身份不能进入另一轮确认。
      assertCurrent();
      phase = 'zone-confirm';
      const current = this.getSelectedZonePlaybackObservation();
      if (inactive(before) && inactive(current) && current!.revision >= before.revision) {
        trace('idempotent');
        return;
      }
      trace('begin');
      const confirmed = await this.waitForSelectedZonePlayback({
        zoneId: before.zoneId,
        state: 'inactive',
        afterRevision: before.revision,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      assertCurrent();
      const after = this.getSelectedZonePlaybackObservation();
      if (!inactive(after) || after!.revision < confirmed.revision) {
        throw new BridgeError('ROON_TRANSPORT_UNAVAILABLE', '停止尚未确认，请重试停止', { httpStatus: 409 });
      }
      trace('fresh');
    } catch (error) {
      trace('rejected', failureCode(error));
      throw error;
    }
  }

  async stop(options: RoonOperationOptions = {}): Promise<void> {
    const playbackContext = this.activePlaybackContext;
    if (options.expectedZoneId !== undefined) {
      this.operationZone(options);
      if (playbackContext && playbackContext.zoneId !== options.expectedZoneId) {
        throw new BridgeError('ROON_ZONE_NOT_SELECTED', '待停止会话不属于预期播放设备', { httpStatus: 409 });
      }
    }
    if (!playbackContext) return;
    if (playbackContext.stopPending) return playbackContext.stopPending;
    playbackContext.stopping = true;
    playbackContext.cancel?.();
    const session = playbackContext.session;
    if (!session && !playbackContext.dispatched) {
      // 首写hook内的同步Stop：尚无任何远端动作，不能制造永远等不到的Session关闭。
      this.clearPlaybackContext(playbackContext.generation);
      return;
    }
    if (!session) throw new BridgeError('ROON_TIMEOUT', '停止尚未确认，请重试停止', { httpStatus: 504, details: { operation: 'stop' } });

    const work = new Promise<void>((resolve, reject) => {
      let done = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const releaseTimeout = (): void => {
        if (!timeout) return;
        clearTimeout(timeout);
        timeout = undefined;
        this.activeTimerCount = Math.max(0, this.activeTimerCount - 1);
      };
      const finish = (error?: unknown): void => {
        if (done) return;
        done = true;
        releaseTimeout();
        if (error) {
          playbackContext.stopFailed = true;
          const current = this.activePlaybackContext === playbackContext;
          this.integrationDiagnostic(playbackContext.integrationRequest, playbackContext.integrationStartedAt, 'failed', current);
          if (current) this.setStatus('error', '停止尚未确认', true);
          reject(error);
        } else resolve();
      };
      playbackContext.confirmStop = () => {
        if (this.activePlaybackContext !== playbackContext) return;
        this.integrationDiagnostic(playbackContext.integrationRequest, playbackContext.integrationStartedAt, 'stopped', true);
        this.activePlaybackContext = undefined;
        this.playbackGeneration += 1;
        delete playbackContext.requestStop;
        delete playbackContext.confirmStop;
        if (this.core && this.selectedZone) {
          this.setStatus('ready', 'Ready', false);
          this.setTransportState('stopped');
        }
        const notifyLateClosure = playbackContext.stopFailed === true;
        finish();
        // 正常主动停止由请求方落定；未知结果后的迟到关闭补发终止证据。
        if (notifyLateClosure) this.terminalHandler('stopped');
      };
      playbackContext.requestStop = () => {
        try {
          this.integrationDiagnostic(playbackContext.integrationRequest, playbackContext.integrationStartedAt, 'stopping', this.activePlaybackContext === playbackContext);
          session.end_session(message => {
            const event = messageName(message);
            if (event === 'SessionEnded' || event === 'Success') playbackContext.confirmStop?.();
            else finish(new BridgeError('ROON_TIMEOUT', '停止尚未确认，请重试停止', { httpStatus: 504, details: { operation: 'stop' } }));
          });
        } catch (error) { finish(error); }
      };
      this.activeTimerCount += 1;
      timeout = setTimeout(() => finish(new BridgeError('ROON_TIMEOUT', '停止尚未确认，请重试停止', { httpStatus: 504, details: { operation: 'stop' } })), 2_000);
      playbackContext.requestStop();
    });
    playbackContext.stopPending = work;
    try { await work; }
    finally { if (playbackContext.stopPending === work) delete playbackContext.stopPending; }
  }

  async pause(options: RoonOperationOptions = {}): Promise<void> {
    this.operationZone(options);
    const observation = this.getSelectedZonePlaybackObservation();
    if (!observation) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Roon Zone is not selected', {
        httpStatus: 409,
      });
    }
    await this.controlTransport('pause', 'is_pause_allowed', { ...options, expectedZoneId: observation.zoneId });
    await this.waitForSelectedZonePlayback({
      zoneId: observation.zoneId,
      state: 'paused',
      afterRevision: observation.revision,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async resume(options: RoonOperationOptions = {}): Promise<void> {
    this.operationZone(options);
    const observation = this.getSelectedZonePlaybackObservation();
    if (!observation) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', 'Roon Zone is not selected', {
        httpStatus: 409,
      });
    }
    await this.controlTransport('play', 'is_play_allowed', { ...options, expectedZoneId: observation.zoneId });
    await this.waitForSelectedZonePlayback({
      zoneId: observation.zoneId,
      state: 'playing',
      afterRevision: observation.revision,
      requirePosition: true,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.startEpoch += 1;
    this.directConnectionEpoch += 1;
    this.clearDirectReconnectTimer();
    try { await this.stop(); }
    finally {
      this.connectionEpoch += 1;
      this.pairedCandidate = undefined;
      this.rejectPlaybackConfirmations(new BridgeError(
        'ROON_ZONE_NOT_SELECTED',
        'Roon adapter stopped before playback confirmation',
        { httpStatus: 409 },
      ));
      try {
        this.roon?.stop_discovery?.();
        this.roon?.disconnect_all?.();
      } finally {
        closeRoonConnection(this.directConnection);
        this.directConnection = undefined;
        this.roon = undefined;
        this.core = undefined;
        this.audioInput = undefined;
        this.libraryService = undefined;
        this.terminalHandler = () => undefined;
        this.stateHandler = () => undefined;
        this.timeHandler = () => undefined;
        this.activeTimerCount = 0;
        this.activePlaybackContext = undefined;
        this.zones.clear();
        this.zoneRevisions.clear();
        this.zonePlaybackRevisions.clear();
        this.selectedZone = undefined;
        this.zoneRevision += 1;
        this.state = { status: 'discovering' };
        if (this.onCoreNetworkChanged) {
          await this.changeCoreNetwork(undefined).catch(() => {
            this.logger.warn('roon_connection_error', { phase: 'media_network_revoke' });
          });
          await this.coreNetworkWork;
        }
      }
    }
  }

  getState(): RoonState {
    return { ...this.state };
  }

  getSelectedZonePlaybackState(): RoonNativePlaybackState | undefined {
    return this.selectedZone?.state;
  }

  getSelectedZonePlaybackObservation(): RoonPlaybackObservation | undefined {
    const zone = this.selectedZone;
    if (!zone) return undefined;
    const positionMs = readZonePositionMs(zone);
    const nowPlaying = readZoneNowPlaying(zone);
    const imageKey = zone.now_playing?.image_key;
    return {
      revision: this.zoneRevisions.get(zone.zone_id) ?? 0,
      zoneId: zone.zone_id,
      ...(zone.state ? { state: zone.state } : {}),
      ...(positionMs !== undefined ? { positionMs } : {}),
      ...(nowPlaying ? { nowPlaying } : {}),
      ...(typeof imageKey === 'string' && imageKey.trim().length > 0 && imageKey.length <= 512
        ? { imageKey } : {}),
      canNext: zone.is_next_allowed === true,
      canPrevious: zone.is_previous_allowed === true,
    };
  }

  waitForSelectedZonePlayback(
    request: RoonPlaybackConfirmationRequest,
  ): Promise<RoonPlaybackObservation> {
    if (request.signal?.aborted) return Promise.reject(cancelledOperation(request.signal));
    if (
      request.zoneId.trim().length === 0
      || request.zoneId.length > 128
      || !Number.isSafeInteger(request.afterRevision)
      || request.afterRevision < 0
      || (request.positionMs !== undefined
        && (!Number.isSafeInteger(request.positionMs)
          || request.positionMs < 0
          || request.positionMs > MAX_ROON_TIME_MS))
    ) {
      return Promise.reject(new BridgeError(
        'BAD_REQUEST',
        'Roon playback confirmation request is invalid',
        { httpStatus: 400 },
      ));
    }
    const current = this.getSelectedZonePlaybackObservation();
    if (this.matchesPlaybackConfirmation(current, request)) return Promise.resolve(current);
    return new Promise<RoonPlaybackObservation>((resolve, reject) => {
      const finish = (
        waiter: PlaybackConfirmationWaiter,
        observation?: RoonPlaybackObservation,
        error?: Error,
      ): void => {
        if (!this.playbackConfirmationWaiters.delete(waiter)) return;
        clearTimeout(waiter.timeout);
        waiter.removeAbort?.();
        this.activeTimerCount = Math.max(0, this.activeTimerCount - 1);
        if (error) reject(error);
        else if (observation) resolve(observation);
      };
      const waiter = {} as PlaybackConfirmationWaiter;
      this.activeTimerCount += 1;
      waiter.request = request;
      waiter.resolve = (observation) => finish(waiter, observation);
      waiter.reject = (error) => finish(waiter, undefined, error);
      waiter.timeout = setTimeout(() => {
        waiter.reject(new BridgeError(
          'ROON_TIMEOUT',
          `Roon did not confirm transport state ${request.state}`,
          {
            httpStatus: 504,
            details: {
              operation: request.state === 'paused'
                ? 'pause'
                : request.state === 'stopped' || request.state === 'inactive'
                  ? 'stop'
                  : 'play',
            },
          },
        ));
      }, this.transportTimeoutMs);
      this.playbackConfirmationWaiters.add(waiter);
      const onAbort = (): void => waiter.reject(cancelledOperation(request.signal));
      waiter.removeAbort = () => request.signal?.removeEventListener('abort', onAbort);
      request.signal?.addEventListener('abort', onAbort, { once: true });
      if (request.signal?.aborted) { onAbort(); return; }
      this.flushPlaybackConfirmations();
    });
  }

  getActivePlaybackEpoch(): number | undefined {
    return this.activePlaybackContext?.generation;
  }

  getDiagnosticResourceCounters(): {
    activeSessionCount: number;
    listenerCount: number;
    timerCount: number;
  } {
    return {
      activeSessionCount: this.activePlaybackContext ? 1 : 0,
      listenerCount: this.roon ? 1 : 0,
      timerCount: this.activeTimerCount,
    };
  }

  private flushPlaybackConfirmations(): void {
    const observation = this.getSelectedZonePlaybackObservation();
    if (!observation) return;
    for (const waiter of [...this.playbackConfirmationWaiters]) {
      if (this.matchesPlaybackConfirmation(observation, waiter.request)) waiter.resolve(observation);
    }
  }

  private matchesPlaybackConfirmation(observation: RoonPlaybackObservation | undefined, request: RoonPlaybackConfirmationRequest): observation is RoonPlaybackObservation {
    // seek tick 是位置证据，不能把旧 playing 曲目刷新成新播放动作的确认。
    return observationMatchesRequest(observation, request)
      && (!request.track || (this.zonePlaybackRevisions.get(observation.zoneId) ?? 0) > request.afterRevision);
  }

  private rejectPlaybackConfirmations(error: Error): void {
    for (const waiter of [...this.playbackConfirmationWaiters]) waiter.reject(error);
  }

  private isCurrentPlaybackGeneration(generation: number): boolean {
    return this.activePlaybackContext?.generation === generation;
  }

  private clearPlaybackContext(generation: number): void {
    if (!this.isCurrentPlaybackGeneration(generation)) return;
    this.activePlaybackContext = undefined;
  }

  private onCorePaired(core: RoonCore): void {
    if (this.pairedCandidate === core) return;
    this.pairedCandidate = core;
    const epoch = ++this.connectionEpoch;
    this.clearDirectReconnectTimer();
    this.directReconnectCount = 0;
    this.clearCoreSelection();
    this.state = { status: 'paired', ...(typeof core.display_name === 'string' ? { coreName: core.display_name } : {}) };
    this.setStatus('paired', 'Initializing…', false);
    const hook = this.onCoreNetworkChanged;
    if (!hook) {
      this.attachCore(core, epoch);
      return;
    }
    const isCurrent = (): boolean => this.pairedCandidate === core && this.connectionEpoch === epoch && !this.shuttingDown;
    const connection = readRoonCoreNetworkConnection(core);
    // 无实际socket不能给远端Core发布回环URL，也不能提前开放播放。
    const work = this.changeCoreNetwork(connection);
    void work.then(() => {
      if (!isCurrent()) return;
      if (connection) {
        const current = readRoonCoreNetworkConnection(core);
        if (!current || current.localAddress !== connection.localAddress || current.remoteAddress !== connection.remoteAddress) throw new Error('Roon控制连接已变化');
        this.attachCore(core, epoch);
      }
      else this.setStatus('paired', '媒体网络尚未就绪', true);
    }).catch(async () => {
      // 新Core已经拥有媒体监听时，旧准备操作的失败不得再撤销它。
      if (!isCurrent()) return;
      this.clearCoreSelection();
      try { await this.changeCoreNetwork(undefined); } catch { /* 就绪失败继续关闭播放准入。 */ }
      if (!isCurrent()) return;
      this.state = { status: 'paired', ...(typeof core.display_name === 'string' ? { coreName: core.display_name } : {}) };
      this.setStatus('paired', '媒体网络尚未就绪', true);
      this.logger.warn('roon_connection_error', { phase: 'media_network' });
    });
  }

  private changeCoreNetwork(connection: RoonCoreNetworkConnection | undefined): Promise<void> {
    let work: Promise<void>;
    try { work = this.onCoreNetworkChanged?.(connection) ?? Promise.resolve(); }
    catch { work = Promise.reject(new Error('Roon媒体网络配置失败')); }
    // hook立即调用以同步撤销旧公告；监听本身由Gateway按其actor串行处理。
    this.coreNetworkWork = Promise.all([this.coreNetworkWork, work.catch(() => undefined)]).then(() => undefined);
    return work;
  }

  private attachCore(core: RoonCore, epoch: number): void {
    if (this.pairedCandidate !== core || this.connectionEpoch !== epoch || this.shuttingDown) return;
    this.core = core;
    this.audioInput = core.services.RoonApiAudioInput;
    this.libraryService =
      core.services.RoonApiBrowse && core.services.RoonApiImage
        ? createRoonLibraryService({
            browse: core.services.RoonApiBrowse,
            image: core.services.RoonApiImage,
            // 开发回滚在新服务实例生效，两套遍历缓存不会共用游标。
            incrementalDetails: process.env.MUSIC_BRIDGE_INCREMENTAL_ROON_DETAILS !== '0',
            ...(this.onBrowseShape ? { onBrowseShape: this.onBrowseShape } : {}),
            ...(this.onImageShape ? { onImageShape: this.onImageShape } : {}),
            zoneOrOutputId: () => this.selectedZone?.zone_id,
          })
        : undefined;
    this.state = {
      status: 'paired',
      ...(typeof core.display_name === 'string' ? { coreName: core.display_name } : {}),
    };
    this.setStatus('paired', 'Initializing…', false);

    core.services.RoonApiTransport.subscribe_zones(
      (response: string, message: RoonZoneChangeMessage) => {
        if (this.core !== core || this.pairedCandidate !== core || this.connectionEpoch !== epoch) return;
        if (response === 'Subscribed') {
          this.zoneRevision += 1;
          this.zones.clear();
          this.zoneRevisions.clear();
          this.zonePlaybackRevisions.clear();
          for (const zone of message.zones ?? []) this.storeZone(zone);
          try { this.logger.info('roon_zones_subscribed'); } catch { /* 诊断不改变设备订阅。 */ }
        } else if (response === 'Changed') {
          this.zoneRevision += 1;
          for (const zone of message.zones_added ?? []) this.storeZone(zone);
          for (const zone of message.zones_changed ?? []) this.storeZone(zone);
          for (const zone of message.zones_removed ?? []) {
            const zoneId = readZoneId(zone);
            if (zoneId) { if(this.selectedZone?.zone_id===zoneId)this.localTargetEpoch++; this.zones.delete(zoneId); this.zoneRevisions.delete(zoneId); this.zonePlaybackRevisions.delete(zoneId); }
          }
          for (const value of message.zones_seek_changed ?? []) {
            const zoneId = readZoneId(value);
            const zone = zoneId ? this.zones.get(zoneId) : undefined;
            const seconds = value && typeof value === 'object' ? (value as { seek_position?: unknown }).seek_position : undefined;
            if (!zone || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > MAX_ROON_TIME_MS / 1_000) continue;
            this.zones.set(zone.zone_id, { ...zone, seek_position: seconds,
              ...(zone.now_playing ? { now_playing: { ...zone.now_playing, seek_position: seconds } } : {}) });
            this.zoneRevisions.set(zone.zone_id, ++this.zoneRevision);
          }
        }
        this.updateSelectedZone();
        this.flushPlaybackConfirmations();
        const positionMs = readZonePositionMs(this.selectedZone);
        const observation = this.getSelectedZonePlaybackObservation();
        if (positionMs !== undefined && observation) {
          this.timeHandler({
            positionMs,
            source: 'zone',
            zoneId: observation.zoneId,
            revision: observation.revision,
            ...(this.activePlaybackContext
              ? { playbackEpoch: this.activePlaybackContext.generation }
              : {}),
            ...(observation.nowPlaying ? { nowPlaying: observation.nowPlaying } : {}),
          });
        }
      },
    );

    this.logger.info('roon_core_paired');
  }

  private clearCoreSelection(): void {
    const context = this.activePlaybackContext;
    if (context) {
      this.localObservation(context, 'OWNERSHIP_LOST');
      context.stopping = true;
      context.cancel?.();
      this.clearPlaybackContext(context.generation);
    }
    this.rejectPlaybackConfirmations(new BridgeError(
      'ROON_ZONE_NOT_SELECTED',
      'Roon Core disconnected before playback confirmation',
      { httpStatus: 409 },
    ));
    this.core = undefined;
    this.audioInput = undefined;
    this.libraryService = undefined;
    this.zones.clear();
    this.zoneRevisions.clear();
    this.zonePlaybackRevisions.clear();
    this.selectedZone = undefined;
    this.zoneRevision += 1;
  }

  private onCoreUnpaired(core?: RoonCore): void {
    if (!core || core !== this.pairedCandidate) return;
    this.connectionEpoch++;
    this.pairedCandidate = undefined;
    this.clearCoreSelection();
    this.state = { status: 'discovering' };
    this.setStatus('discovering', 'Ready to pair', true);
    this.logger.warn('roon_core_unpaired');
    if (this.onCoreNetworkChanged) void this.changeCoreNetwork(undefined).catch(() => {
      this.logger.warn('roon_connection_error', { phase: 'media_network_revoke' });
    });
  }

  private storeZone(value: unknown): void {
    if (isRoonZone(value)) {
      const previous=this.zones.get(value.zone_id),outputId=this.settings.output?.output_id;
      const selected=previous?.zone_id===this.selectedZone?.zone_id || value.zone_id===this.selectedZone?.zone_id
        || !!outputId && (previous?.outputs?.some(o=>o.output_id===outputId) || value.outputs?.some(o=>o.output_id===outputId));
      if(selected && this.localTargetIdentity(previous)!==this.localTargetIdentity(value))this.localTargetEpoch++;
      this.zones.set(value.zone_id, value);
      this.zoneRevisions.set(value.zone_id, ++this.zoneRevision);
      this.zonePlaybackRevisions.set(value.zone_id, this.zoneRevision);
    }
  }

  private localTargetIdentity(zone: RoonZone | undefined): string {
    return JSON.stringify([zone?.zone_id,...(zone?.outputs ?? []).map(o=>o.output_id).sort()]);
  }
  private updateSelectedZone(): void {
    const previousIdentity=this.localTargetIdentity(this.selectedZone);
    const outputId = this.settings.output?.output_id;
    this.selectedZone = undefined;

    if (outputId) {
      for (const zone of this.zones.values()) {
        if (zone.outputs?.some((output) => output.output_id === outputId)) {
          this.selectedZone = zone;
          break;
        }
      }
    }

    if(previousIdentity!==this.localTargetIdentity(this.selectedZone))this.localTargetEpoch++;
    if (!this.core) {
      this.state = { status: 'discovering' };
      this.setStatus('discovering', 'Ready to pair', true);
      return;
    }

    const coreName =
      typeof this.core.display_name === 'string' ? this.core.display_name : undefined;
    if (!this.selectedZone) {
      this.state = {
        status: 'paired',
        ...(coreName ? { coreName } : {}),
      };
      this.setStatus('paired', 'Please configure Zone', true);
      return;
    }

    const transportState = this.selectedZone.state ?? this.state.transportState;
    const status: RoonState['status'] =
      transportState === 'paused'
        ? 'paused'
        : transportState === 'playing' || transportState === 'loading'
          ? 'playing'
          : transportState === 'stopped'
            ? 'ready'
            : this.state.status === 'playing' || this.state.status === 'paused'
              ? this.state.status
              : 'ready';
    this.state = {
      status,
      ...(coreName ? { coreName } : {}),
      selectedZoneId: this.selectedZone.zone_id,
      selectedZoneName: this.selectedZone.display_name ?? this.selectedZone.zone_id,
      ...(transportState ? { transportState } : {}),
      ...(typeof this.selectedZone.is_pause_allowed === 'boolean'
        ? { canPause: this.selectedZone.is_pause_allowed }
        : this.state.canPause !== undefined
          ? { canPause: this.state.canPause }
          : {}),
      ...(typeof this.selectedZone.is_play_allowed === 'boolean'
        ? { canResume: this.selectedZone.is_play_allowed }
        : this.state.canResume !== undefined
          ? { canResume: this.state.canResume }
          : {}),
    };
    this.statusService?.set_status(
      status === 'paused' ? 'Paused' : status === 'playing' ? 'Playing' : 'Ready',
      false,
    );
    this.stateHandler();
  }

  private setTransportState(transportState: RoonTransportState): void {
    const status: RoonState['status'] =
      transportState === 'paused'
        ? 'paused'
        : transportState === 'playing' || transportState === 'loading'
          ? 'playing'
          : this.core && this.selectedZone
            ? 'ready'
            : this.state.status;
    this.state = {
      ...this.state,
      status,
      transportState,
      ...(transportState === 'paused' && this.state.canPause !== undefined
        ? { canPause: false, canResume: this.selectedZone?.is_play_allowed === true }
        : transportState === 'playing' && this.state.canResume !== undefined
          ? { canPause: this.selectedZone?.is_pause_allowed === true, canResume: false }
          : {}),
    };
    this.stateHandler();
  }

  private operationZone(options: RoonOperationOptions, capturedZoneId?: string): RoonZone {
    options.assertCurrent?.();
    if (options.signal?.aborted) throw cancelledOperation(options.signal);
    const zone = this.selectedZone;
    if (!zone || (options.expectedZoneId !== undefined && zone.zone_id !== options.expectedZoneId)
      || (capturedZoneId !== undefined && zone.zone_id !== capturedZoneId)) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', '播放设备在操作期间已变化', { httpStatus: 409 });
    }
    return zone;
  }

  private async controlTransport(
    control: RoonTransportControl,
    capability: 'is_pause_allowed' | 'is_play_allowed',
    options: RoonOperationOptions = {},
  ): Promise<void> {
    if (!this.core || !this.selectedZone || !this.activePlaybackContext) {
      throw new BridgeError('BAD_REQUEST', `Roon transport ${control} is unavailable`, {
        httpStatus: 409,
        details: { reason: 'pause_unsupported', ownerDecision: 'OWNER_DECISION_REQUIRED' },
      });
    }
    if (this.selectedZone[capability] !== true) {
      throw new BridgeError('BAD_REQUEST', `Roon transport ${control} is unavailable`, {
        httpStatus: 409,
        details: { reason: 'pause_unsupported', ownerDecision: 'OWNER_DECISION_REQUIRED' },
      });
    }
    const zone = Object.freeze({ zone_id: this.operationZone(options).zone_id });
    const transport = this.core.services.RoonApiTransport;
    await this.runTransportRequest(
      control,
      (callback) => this.sdkDispatch(options,()=>transport.control(zone, control, callback)),
      (cause) => new BridgeError('ROON_MEDIA_ERROR', `Roon transport ${control} failed`, {
        httpStatus: 502,
        ...(cause !== undefined ? { cause } : {}),
        details: { control, reason: 'transport_control_failed' },
      }),
    );
  }

  private runTransportRequest(
    operation: RoonTransportControl | 'seek' | 'volume',
    request: (callback: (error: string | false) => void) => void,
    requestError: (cause?: unknown) => BridgeError,
    onEvent?: (event: 'callback-success' | 'callback-error' | 'callback-timeout' | 'dispatch-error') => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const observe = (event: 'callback-success' | 'callback-error' | 'callback-timeout' | 'dispatch-error'): void => {
        try { onEvent?.(event); } catch { /* 诊断不参与原Promise结算。 */ }
      };
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.activeTimerCount = Math.max(0, this.activeTimerCount - 1);
        if (error) reject(error);
        else resolve();
      };
      this.activeTimerCount += 1;
      const timeout = setTimeout(() => {
        observe('callback-timeout');
        finish(new BridgeError('ROON_TIMEOUT', `Roon transport ${operation} timed out`, {
          httpStatus: 504,
          details: { operation },
        }));
      }, this.transportTimeoutMs);
      try {
        request((error) => {
          if (!settled) observe(error === false ? 'callback-success' : 'callback-error');
          if (error === false) finish();
          else finish(requestError());
        });
      } catch (error) {
        if (!settled) observe('dispatch-error');
        finish(requestError(error));
      }
    });
  }

  private setStatus(
    status: RoonState['status'],
    display: string,
    isError: boolean,
    lastError?: string,
  ): void {
    this.state = {
      ...this.state,
      status,
      ...(lastError ? { lastError } : {}),
    };
    this.statusService?.set_status(display, isError);
    this.stateHandler();
  }

  private makeSettingsLayout(settings: SettingsState): Record<string, unknown> {
    const zone = settings.output?.output_id
      ? {
          output_id: settings.output.output_id,
          ...(settings.output.display_name ? { name: settings.output.display_name } : {}),
        }
      : undefined;
    return {
      values: zone ? { zone } : {},
      layout: [
        {
          type: 'zone',
          title: 'Roon Zone',
          setting: 'zone',
        },
      ],
      has_error: false,
    };
  }
}
