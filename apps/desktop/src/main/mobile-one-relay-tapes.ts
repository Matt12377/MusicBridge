import { createHash, randomUUID } from 'node:crypto';
import {
  MOBILE_CODEC_LIMITS,
  MOBILE_ONE_BATCH3_CONTRACT_VERSION,
  MOBILE_ONE_HEADERS,
  MOBILE_ONE_LIMITS,
  MOBILE_ONE_PATH_PREFIX,
  isMobileOneRelayControlRequest,
  isMobileOneRelayTempUploadRequest,
  isMobileOneRelayTempUploadSessionCreateRequest,
  isMobileOneRelayVolumeAttempt,
  isMobileOneSavedPlaylistCreateRequest,
  isMobileOneSavedPlaylistUpdateRequest,
  isMobileOneSha256,
  isMobileOneTapeSessionUpsertRequest,
  parseMobileJson,
  type AudioEngineSnapshot,
  type LyricsSnapshot,
  type MobileHeaderPairs,
  type MobileOneEnvelopeFrame,
  type MobileOneEnvelopeResponse,
  type MobileOneErrorCode,
  type MobileOneRelayControlAction,
  type MobileOneRelayControlResponse,
  type MobileOneRelayLyricLine,
  type MobileOneRelayLyricsResponse,
  type MobileOneRelayOutputBindingStatus,
  type MobileOneRelayOutputKind,
  type MobileOneRelayPickupIneligibleReason,
  type MobileOneRelayPlaybackState,
  type MobileOneRelayPositionSource,
  type MobileOneRelayStateResponse,
  type MobileOneRelayTempUploadChunkResponse,
  type MobileOneRelayTempUploadDeleteResponse,
  type MobileOneRelayTempUploadResponse,
  type MobileOneRelayTempUploadSessionAbortResponse,
  type MobileOneRelayTempUploadSessionCreateResponse,
  type MobileOneRelayTrackSnapshot,
  type MobileOneSavedPlaylistDetailResponse,
  type MobileOneSavedPlaylistUpsertResponse,
  type MobileOneSavedPlaylistsResponse,
  type MobileOneTapeSessionDeleteResponse,
  type MobileOneTapeSessionKind,
  type MobileOneTapeSessionUpsertResponse,
  type MobileOneTapeSessionsPageResponse,
  type PlaybackSnapshot,
} from '@music-bridge/contracts';
import { OneOriginalError } from '../../../../packages/bridge-core/src/mobile/one-original-service.js';
import {
  onePayloadHash,
  type OneDeviceScope,
  type OneSyncStore,
  type OneTempUploadRecord,
} from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';
import type {
  OneEnvelopeCacheService,
  OneEnvelopeTrackDescriptor,
} from '../../../../packages/bridge-core/src/mobile/one-envelope-service.js';
import type { OneTempRelaySourceServer } from './mobile-one-temp-source.js';
import type { OneQueuePlaybackBridge } from './mobile-one-queue-bridge.js';
import type { MobileOneBackendReply, MobileOneCatalogTrackRecord, MobileOnePort } from './mobile-one-backend.js';

export const RELAY_STATE_PATH = `${MOBILE_ONE_PATH_PREFIX}/relay/state`;
export const RELAY_CONTROL_PATH = `${MOBILE_ONE_PATH_PREFIX}/relay/control`;
export const RELAY_TEMP_UPLOAD_PATH = `${MOBILE_ONE_PATH_PREFIX}/relay/temp-upload`;
export const RELAY_TEMP_UPLOAD_ID_RE = /^\/mobile\/v1\/one\/relay\/temp-upload\/([^/]+)$/u;
export const RELAY_TEMP_UPLOAD_SESSIONS_PATH = `${MOBILE_ONE_PATH_PREFIX}/relay/temp-upload/sessions`;
export const RELAY_TEMP_UPLOAD_SESSION_CHUNK_RE = /^\/mobile\/v1\/one\/relay\/temp-upload\/sessions\/([^/]+)\/chunk$/u;
export const RELAY_TEMP_UPLOAD_SESSION_COMMIT_RE = /^\/mobile\/v1\/one\/relay\/temp-upload\/sessions\/([^/]+)\/commit$/u;
export const RELAY_TEMP_UPLOAD_SESSION_ID_RE = /^\/mobile\/v1\/one\/relay\/temp-upload\/sessions\/([^/]+)$/u;
export const RELAY_LYRICS_PATH = `${MOBILE_ONE_PATH_PREFIX}/relay/lyrics`;
export const RELAY_ENVELOPE_PATH = `${MOBILE_ONE_PATH_PREFIX}/relay/envelope`;
export const TRACK_ENVELOPE_RE = /^\/mobile\/v1\/one\/tracks\/([^/]+)\/envelope$/u;
export const TAPE_SESSIONS_PATH = `${MOBILE_ONE_PATH_PREFIX}/tapes/sessions`;
export const TAPE_SESSION_ID_RE = /^\/mobile\/v1\/one\/tapes\/sessions\/([^/]+)$/u;
export const TAPE_PLAYLISTS_PATH = `${MOBILE_ONE_PATH_PREFIX}/tapes/playlists`;
export const TAPE_PLAYLIST_ID_RE = /^\/mobile\/v1\/one\/tapes\/playlists\/([^/]+)$/u;

export const MOBILE_ONE_TEMP_UPLOAD_JSON_MAX_BYTES = 6 * 1024 * 1024;

export interface MobileOneRelayPortState {
  readonly available: boolean;
  readonly unavailableReason: 'no_home_output' | 'output_offline' | null;
  readonly outputKind: MobileOneRelayOutputKind;
  readonly outputTargetId: string | null;
  readonly outputBindingStatus: MobileOneRelayOutputBindingStatus;
  readonly zoneId: string | null;
  readonly zoneName: string | null;
  readonly playbackState: MobileOneRelayPlaybackState;
  readonly relayInstanceId: string;
  readonly controlRevision: string;
  readonly trackGeneration: string | null;
  readonly trackIdentityVerified: boolean;
  readonly pickupEligible: boolean;
  readonly pickupIneligibleReason: MobileOneRelayPickupIneligibleReason | null;
  readonly activeControllerDeviceId: string | null;
  readonly activeControllerKind: 'mousa_one' | 'ios' | 'mac' | null;
  readonly track: MobileOneRelayTrackSnapshot | null;
  readonly positionMs: number;
  readonly durationMs: number | null;
  readonly positionSource: MobileOneRelayPositionSource;
  readonly positionVerified: boolean;
  readonly positionObservedAtMs: number | null;
  readonly observedAtMs: number;
  readonly queueRevision: string | null;
  readonly entriesRevision: string | null;
  readonly queueEntryId: string | null;
  readonly hasLyrics: boolean;
  readonly envelopeAvailable: boolean;
  readonly envelopeId: string | null;
}

export interface MobileOneRelayPortControlResult {
  readonly n200Interrupted: boolean;
  readonly pauseHeadphonesRecommended: boolean;
  readonly relayPickup: {
    readonly track: MobileOneRelayTrackSnapshot | null;
    readonly positionMs: number;
    readonly positionSource: MobileOneRelayPositionSource;
    readonly positionVerified?: boolean;
    readonly pausedConfirmed: boolean;
    readonly pickupVerified?: boolean;
    readonly relayInstanceId?: string;
    readonly outputTargetId?: string | null;
    readonly zoneId?: string | null;
    readonly trackGeneration?: string | null;
    readonly queueEntryId?: string | null;
    readonly entriesRevision?: string | null;
  } | null;
  readonly state: MobileOneRelayPortState;
}

export interface MobileOneRelayResolvedPlaybackTrack {
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly assetId?: string | null;
  readonly fileRevision?: string | null;
  readonly localTrackUuid?: string | null;
  readonly sourceItemId?: string | null;
  readonly recordingId?: string | null;
  readonly title?: string;
  readonly artists?: readonly string[];
  readonly album?: string;
  readonly durationMs?: number | null;
  readonly source: 'local' | 'netease';
}

export type InFlightRelayControlOpsMap = Map<
  string,
  {
    readonly reqHash: string;
    readonly promise: Promise<{ statusCode: number; response: MobileOneRelayControlResponse }>;
  }
>;

/**
 * Strict Zero-Volume Home Relay Port for Mousa One.
 * By design, this interface exposes NO volume, mute, gain, or LS28 preamp controls.
 */
export interface MobileOneRelayPort {
  getState(
    context: { datasetId: string; memberId: string; deviceId: string },
    signal: AbortSignal,
  ): Promise<MobileOneRelayPortState>;
  executeControl(
    input: {
      datasetId: string;
      memberId: string;
      deviceId: string;
      deviceEpoch?: number;
      clientKind: 'mousa_one' | 'ios' | 'mac';
      action: MobileOneRelayControlAction;
      expectedControlRevision?: string;
      expectedRelayInstanceId?: string;
      expectedOutputTargetId?: string | null;
      expectedZoneId?: string | null;
      expectedTrackId?: string | null;
      expectedVersionId?: string | null;
      expectedContentRevision?: string | null;
      expectedTempUploadId?: string | null;
      expectedQueueEntryId?: string | null;
      expectedQueueRevision?: string | null;
      expectedEntriesRevision?: string | null;
      expectedTrackGeneration?: string | null;
      strictControl?: boolean;
      positionMs?: number;
      followSharedQueue?: boolean;
      queueEntryId?: string;
      targetTrackId?: string;
      targetVersionId?: string;
      targetContentRevision?: string;
      resolvedTrack?: MobileOneCatalogTrackRecord | null;
      tempUpload?: OneTempUploadRecord | null;
    },
    signal: AbortSignal,
  ): Promise<MobileOneRelayPortControlResult>;
  getLyrics(
    input: { datasetId: string; trackId: string | null; versionId: string | null },
    signal: AbortSignal,
  ): Promise<{
    readonly trackId: string | null;
    readonly versionId: string | null;
    readonly available: boolean;
    readonly synced: boolean;
    readonly lines: readonly MobileOneRelayLyricLine[];
    readonly plainText: string | null;
  }>;
  getEnvelope(
    input: {
      datasetId: string;
      trackId: string | null;
      versionId: string | null;
      contentRevision?: string | null;
      fromMs: number;
      limit: number;
    },
    signal: AbortSignal,
  ): Promise<{
    readonly trackId: string | null;
    readonly versionId: string | null;
    readonly available: boolean;
    readonly unavailableReason: 'not_computed' | 'relay_idle' | 'source_unavailable' | null;
    readonly revision: string | null;
    readonly stepMs: number;
    readonly durationMs: number | null;
    readonly fromMs: number;
    readonly nextFromMs: number | null;
    readonly outputPoint: 'pre_dac_pcm' | 'unknown';
    readonly frames: readonly MobileOneEnvelopeFrame[];
  }>;
  onDeviceRevoked?(datasetId: string, deviceId: string, revokedEpoch: number): void;
  onTempUploadDeleted?(uploadId: string): void;
}

export interface SyntheticRelayTrackLyrics {
  readonly synced: boolean;
  readonly lines: readonly MobileOneRelayLyricLine[];
  readonly plainText: string | null;
}

export interface SyntheticRelayTrackEnvelope {
  readonly revision: string;
  readonly stepMs: number;
  readonly durationMs: number;
  readonly outputPoint: 'pre_dac_pcm' | 'unknown';
  readonly frames: readonly MobileOneEnvelopeFrame[];
}

export interface SyntheticMobileOneRelayController extends MobileOneRelayPort {
  injectState(patch: {
    available?: boolean;
    unavailableReason?: 'no_home_output' | 'output_offline' | null;
    outputKind?: MobileOneRelayOutputKind;
    outputTargetId?: string | null;
    outputBindingStatus?: MobileOneRelayOutputBindingStatus;
    zoneId?: string | null;
    zoneName?: string | null;
    playbackState?: MobileOneRelayPlaybackState;
    track?: MobileOneRelayTrackSnapshot | null;
    trackIdentityVerified?: boolean;
    queue?: readonly MobileOneRelayTrackSnapshot[];
    queueIndex?: number;
    positionMs?: number;
    positionSource?: MobileOneRelayPositionSource;
    positionVerified?: boolean;
    positionObservedAtMs?: number | null;
    activeControllerDeviceId?: string | null;
    activeControllerKind?: 'mousa_one' | 'ios' | 'mac' | null;
    queueRevision?: string | null;
    entriesRevision?: string | null;
    queueEntryId?: string | null;
    rotateRelayInstance?: boolean;
  }): MobileOneRelayPortState;
  setTrackLyrics(trackId: string, lyrics: SyntheticRelayTrackLyrics | null): void;
  setTrackEnvelope(trackId: string, envelope: SyntheticRelayTrackEnvelope | null): void;
  snapshot(): MobileOneRelayPortState;
}

function defaultBindingStatusForKind(outputKind: MobileOneRelayOutputKind): MobileOneRelayOutputBindingStatus {
  if (outputKind === 'upnp_n200') return 'bound_n200';
  if (outputKind === 'upnp_other') return 'selected_unverified_upnp';
  if (outputKind === 'roon') return 'roon';
  if (outputKind === 'local_dac') return 'local_dac';
  return 'none';
}

function evaluatePickupEligibility(
  available: boolean,
  track: MobileOneRelayTrackSnapshot | null,
  verified: boolean,
): { pickupEligible: boolean; pickupIneligibleReason: MobileOneRelayPickupIneligibleReason | null } {
  if (!available) return { pickupEligible: false, pickupIneligibleReason: 'output_unavailable' };
  if (!track) return { pickupEligible: false, pickupIneligibleReason: 'no_active_track' };
  if (track.source === 'temp_one_upload' && track.tempUploadId) {
    if (!verified) {
      return { pickupEligible: false, pickupIneligibleReason: 'unverified_track_identity' };
    }
    return { pickupEligible: true, pickupIneligibleReason: null };
  }
  if (!verified || !track.trackId || !track.versionId || !track.contentRevision) {
    return { pickupEligible: false, pickupIneligibleReason: 'unverified_track_identity' };
  }
  if (track.source !== 'local' && track.source !== 'netease') {
    return { pickupEligible: false, pickupIneligibleReason: 'external_source_unsupported' };
  }
  return { pickupEligible: true, pickupIneligibleReason: null };
}

function assertRelayControlPreconditions(
  before: MobileOneRelayPortState,
  input: Parameters<MobileOneRelayPort['executeControl']>[0],
  activeControllerDeviceId: string | null,
): void {
  const conflictDetail = (reason: string): Record<string, string | number | boolean | null> => ({
    reason,
    currentControlRevision: before.controlRevision,
    currentRelayInstanceId: before.relayInstanceId,
    currentOutputTargetId: before.outputTargetId,
    currentZoneId: before.zoneId,
    currentTrackId: before.track?.trackId ?? null,
    currentVersionId: before.track?.versionId ?? null,
    currentContentRevision: before.track?.contentRevision ?? null,
    currentTempUploadId: before.track?.tempUploadId ?? null,
    currentQueueEntryId: before.queueEntryId,
    currentQueueRevision: before.queueRevision,
    currentEntriesRevision: before.entriesRevision,
    currentTrackGeneration: before.trackGeneration,
    activeControllerDeviceId,
  });

  if (input.expectedRelayInstanceId !== undefined && input.expectedRelayInstanceId !== before.relayInstanceId) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用接力服务实例已重启或更换，请刷新状态后重试。', true, undefined, conflictDetail('relay_instance_changed'));
  }
  if (input.expectedControlRevision !== undefined && input.expectedControlRevision !== before.controlRevision) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用播放控制修订已变化，请刷新状态后重试。', true, undefined, conflictDetail('control_revision_mismatch'));
  }
  if (input.expectedOutputTargetId !== undefined && before.outputTargetId !== input.expectedOutputTargetId) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用播放输出目标已变化，请刷新状态后重试。', true, undefined, conflictDetail('output_target_mismatch'));
  }
  if (input.expectedZoneId !== undefined && before.zoneId !== input.expectedZoneId) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用播放输出区域已变化，请刷新状态后重试。', true, undefined, conflictDetail('zone_mismatch'));
  }
  if (input.expectedTrackId !== undefined && (before.track?.trackId ?? null) !== input.expectedTrackId) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用当前曲目已变化，请刷新状态后重试。', true, undefined, conflictDetail('track_mismatch'));
  }
  if (input.expectedVersionId !== undefined && (before.track?.versionId ?? null) !== input.expectedVersionId) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用当前曲目版本已变化，请刷新状态后重试。', true, undefined, conflictDetail('version_mismatch'));
  }
  if (input.expectedContentRevision !== undefined && (before.track?.contentRevision ?? null) !== input.expectedContentRevision) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用当前曲目内容修订已变化，请刷新状态后重试。', true, undefined, conflictDetail('content_revision_mismatch'));
  }
  if (input.expectedTempUploadId !== undefined && (before.track?.tempUploadId ?? null) !== input.expectedTempUploadId) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用临时接力音源已变化，请刷新状态后重试。', true, undefined, conflictDetail('temp_upload_mismatch'));
  }
  if (input.expectedQueueEntryId !== undefined && before.queueEntryId !== input.expectedQueueEntryId) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用当前队列曲位已变化，请刷新状态后重试。', true, undefined, conflictDetail('queue_entry_mismatch'));
  }
  const isSharedQueueHandoff =
    input.action === 'handoff_to_home' && (input.followSharedQueue === true || input.queueEntryId !== undefined);
  if (!isSharedQueueHandoff && input.expectedQueueRevision !== undefined && before.queueRevision !== input.expectedQueueRevision) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用共享队列修订已变化，请刷新状态后重试。', true, undefined, conflictDetail('queue_revision_mismatch'));
  }
  if (!isSharedQueueHandoff && input.expectedEntriesRevision !== undefined && before.entriesRevision !== input.expectedEntriesRevision) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用共享队列条目修订已变化，请刷新状态后重试。', true, undefined, conflictDetail('entries_revision_mismatch'));
  }
  if (input.expectedTrackGeneration !== undefined && before.trackGeneration !== input.expectedTrackGeneration) {
    throw new OneOriginalError(409, 'RELAY_REVISION_CONFLICT', '家用播放轨道实例代次已变化，请刷新状态后重试。', true, undefined, conflictDetail('track_generation_mismatch'));
  }

  // Ownership guard: once another live device owns remote control, transport/pickup commands from other devices
  // MUST be rejected (even with a fresh state snapshot!) until that device explicitly runs `takeover_remote`.
  if (activeControllerDeviceId !== null && activeControllerDeviceId !== input.deviceId) {
    const ownedBlocked =
      input.action !== 'takeover_remote' &&
      (input.action !== 'handoff_to_home' || input.strictControl === true);
    if (ownedBlocked) {
      throw new OneOriginalError(
        409,
        'RELAY_CONTROL_OWNED_BY_OTHER',
        '当前家用输出已由另一台设备接管，请先显式接管遥控权后再操作。',
        true,
        undefined,
        conflictDetail('controller_owned_by_other'),
      );
    }
  }

  if (input.action === 'return_to_headphones' && input.strictControl === true && !before.pickupEligible) {
    throw new OneOriginalError(
      409,
      'RELAY_PICKUP_UNVERIFIED',
      '当前家用播放曲目的个人曲库三元身份尚未核实，拒绝暂停家用输出以免误接。',
      false,
      undefined,
      {
        ...conflictDetail('pickup_unverified'),
        pickupIneligibleReason: before.pickupIneligibleReason,
      },
    );
  }
}

function matchesExpectedHandoffTrack(
  observed: MobileOneRelayTrackSnapshot | null,
  rawTrackId: string | null,
  expected: MobileOneCatalogTrackRecord,
  verified: boolean,
): { ok: boolean; versionMismatch: boolean } {
  if (!observed && !rawTrackId) return { ok: false, versionMismatch: false };
  const candidates = new Set<string>([expected.trackId, expected.sourceItemId]);
  if (expected.localTrackUuid) {
    candidates.add(expected.localTrackUuid);
    candidates.add(`local:${expected.localTrackUuid}`);
  }
  if (expected.source === 'netease') {
    candidates.add(`netease:${expected.sourceItemId}`);
  }
  const idMatches =
    (observed?.trackId !== null && observed?.trackId !== undefined && candidates.has(observed.trackId)) ||
    (rawTrackId !== null && candidates.has(rawTrackId));
  if (!idMatches) return { ok: false, versionMismatch: false };
  if (verified && observed) {
    if (observed.versionId !== expected.versionId || observed.contentRevision !== expected.contentRevision) {
      return { ok: false, versionMismatch: true };
    }
  }
  return { ok: true, versionMismatch: false };
}

/**
 * Deterministic, pure-memory synthetic N200 relay port for isolated dev harness and automated tests.
 * Never opens audio hardware, UPnP sockets, or real speakers.
 */
export function createSyntheticMobileOneRelayPort(initial?: {
  relayInstanceId?: string;
  available?: boolean;
  outputKind?: MobileOneRelayOutputKind;
  outputTargetId?: string | null;
  outputBindingStatus?: MobileOneRelayOutputBindingStatus;
  zoneId?: string | null;
  zoneName?: string | null;
  playbackState?: MobileOneRelayPlaybackState;
  queue?: readonly MobileOneRelayTrackSnapshot[];
  queueIndex?: number;
  positionMs?: number;
  lyricsByTrackId?: ReadonlyMap<string, SyntheticRelayTrackLyrics>;
  envelopesByTrackId?: ReadonlyMap<string, SyntheticRelayTrackEnvelope>;
  assertDeviceStillBound?: (scope: { datasetId: string; memberId: string; deviceId: string; deviceEpoch: number }) => boolean;
}): SyntheticMobileOneRelayController {
  let relayInstanceId = initial?.relayInstanceId ?? `ri:${randomUUID()}`;
  let available = initial?.available ?? true;
  let unavailableReason: 'no_home_output' | 'output_offline' | null = available ? null : 'no_home_output';
  let outputKind: MobileOneRelayOutputKind = initial?.outputKind ?? (available ? 'upnp_n200' : 'none');
  let zoneId: string | null = initial?.zoneId !== undefined ? initial.zoneId : (available ? 'upnp:n200-synthetic' : null);
  let outputTargetId: string | null = initial?.outputTargetId !== undefined ? initial.outputTargetId : zoneId;
  let outputBindingStatus: MobileOneRelayOutputBindingStatus =
    initial?.outputBindingStatus ?? defaultBindingStatusForKind(available ? outputKind : 'none');
  let zoneName: string | null = initial?.zoneName !== undefined ? initial.zoneName : (available ? 'Aurender N200 (Synthetic Dev)' : null);
  let playbackState: MobileOneRelayPlaybackState = initial?.playbackState ?? 'paused';
  let queue: MobileOneRelayTrackSnapshot[] = initial?.queue ? [...initial.queue] : [];
  let queueIndex = Math.max(0, Math.min(initial?.queueIndex ?? 0, Math.max(0, queue.length - 1)));
  let currentTrack: MobileOneRelayTrackSnapshot | null = queue[queueIndex] ?? null;
  let trackIdentityVerifiedOverride: boolean | null = null;
  let positionMs = Math.max(0, Math.trunc(initial?.positionMs ?? 0));
  let positionSource: MobileOneRelayPositionSource = available ? 'upnp_get_position_info' : 'unknown';
  let positionVerified = available;
  let positionObservedAtMs: number | null = available ? Date.now() : null;
  let activeControllerDeviceId: string | null = null;
  let activeControllerKind: 'mousa_one' | 'ios' | 'mac' | null = 'mac';
  let activeControllerScope: { datasetId: string; memberId: string; deviceId: string; deviceEpoch: number } | null = null;
  let controlLeaseEpoch = 0;
  let queueRevision: string | null = null;
  let entriesRevision: string | null = null;
  let queueEntryId: string | null = null;
  let revSeq = 1;
  let trackGenSeq = 0;
  let lastTrackInstanceKey: string | null = null;
  let controlTail: Promise<void> = Promise.resolve();

  const runControlExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = controlTail.then(fn, fn);
    controlTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const lyricsMap = new Map<string, SyntheticRelayTrackLyrics>(initial?.lyricsByTrackId ?? []);
  const envelopesMap = new Map<string, SyntheticRelayTrackEnvelope>(initial?.envelopesByTrackId ?? []);

  const isTrackVerified = (): boolean => {
    if (!available || !currentTrack) return false;
    if (trackIdentityVerifiedOverride !== null) return trackIdentityVerifiedOverride;
    if (currentTrack.source === 'temp_one_upload') return Boolean(currentTrack.tempUploadId);
    return Boolean(currentTrack.trackId && currentTrack.versionId && currentTrack.contentRevision);
  };

  const computeTrackGeneration = (): string | null => {
    if (!available || !currentTrack) {
      lastTrackInstanceKey = null;
      return null;
    }
    // Exclude cursor-only `queueRevision` and `positionMs` so shared-queue `set_cursor` progress
    // writeback NEVER invalidates `trackGeneration` or `controlRevision`!
    const key = [
      outputKind,
      outputTargetId ?? 'none',
      zoneId ?? 'none',
      currentTrack.trackId ?? 'none',
      currentTrack.versionId ?? 'none',
      currentTrack.contentRevision ?? 'none',
      currentTrack.tempUploadId ?? 'none',
      String(currentTrack.durationMs ?? ''),
      String(queueIndex),
      entriesRevision ?? 'none',
      queueEntryId ?? 'none',
    ].join('|');
    if (key !== lastTrackInstanceKey) {
      trackGenSeq += 1;
      lastTrackInstanceKey = key;
    }
    return `tg:${trackGenSeq}:${createHash('sha256').update(`${relayInstanceId}|${key}`).digest('hex').slice(0, 8)}`;
  };

  const makeRevision = (trackGen: string | null): string => `rc:${revSeq}:${createHash('sha256')
    .update([
      relayInstanceId,
      String(revSeq),
      playbackState,
      outputKind,
      outputTargetId ?? 'none',
      zoneId ?? 'none',
      currentTrack?.trackId ?? 'none',
      currentTrack?.versionId ?? 'none',
      currentTrack?.contentRevision ?? 'none',
      currentTrack?.tempUploadId ?? 'none',
      String(currentTrack?.durationMs ?? ''),
      String(queueIndex),
      entriesRevision ?? 'none',
      queueEntryId ?? 'none',
      trackGen ?? 'none',
      activeControllerDeviceId ?? 'none',
      String(controlLeaseEpoch),
    ].join('|'))
    .digest('hex')
    .slice(0, 12)}`;

  let currentTrackGeneration = computeTrackGeneration();
  let controlRevision = makeRevision(currentTrackGeneration);

  const refreshRevisions = (bumpSeq: boolean): void => {
    if (bumpSeq) revSeq += 1;
    currentTrackGeneration = computeTrackGeneration();
    controlRevision = makeRevision(currentTrackGeneration);
  };

  const buildSnapshot = (): MobileOneRelayPortState => {
    if (activeControllerScope && initial?.assertDeviceStillBound && !initial.assertDeviceStillBound(activeControllerScope)) {
      activeControllerDeviceId = null;
      activeControllerKind = 'mac';
      activeControllerScope = null;
      controlLeaseEpoch += 1;
      refreshRevisions(true);
    }
    const tid = currentTrack?.trackId ?? null;
    const hasLyrics = Boolean(tid && lyricsMap.has(tid));
    const env = tid ? envelopesMap.get(tid) ?? null : null;
    const verified = isTrackVerified();
    const { pickupEligible, pickupIneligibleReason } = evaluatePickupEligibility(available, available ? currentTrack : null, verified);
    return {
      available,
      unavailableReason: available ? null : (unavailableReason ?? 'no_home_output'),
      outputKind: available ? outputKind : 'none',
      outputTargetId: available ? outputTargetId : null,
      outputBindingStatus: available ? outputBindingStatus : 'none',
      zoneId: available ? zoneId : null,
      zoneName: available ? zoneName : null,
      playbackState: available ? playbackState : 'unknown',
      relayInstanceId,
      controlRevision,
      trackGeneration: available ? currentTrackGeneration : null,
      trackIdentityVerified: verified,
      pickupEligible,
      pickupIneligibleReason,
      activeControllerDeviceId,
      activeControllerKind,
      track: available ? currentTrack : null,
      positionMs: available ? positionMs : 0,
      durationMs: available ? (currentTrack?.durationMs ?? null) : null,
      positionSource: available ? positionSource : 'unknown',
      positionVerified: available ? positionVerified : false,
      positionObservedAtMs: available ? positionObservedAtMs : null,
      observedAtMs: Date.now(),
      queueRevision,
      entriesRevision,
      queueEntryId,
      hasLyrics,
      envelopeAvailable: Boolean(env),
      envelopeId: env ? env.revision : null,
    };
  };

  return {
    snapshot(): MobileOneRelayPortState {
      return buildSnapshot();
    },

    injectState(patch): MobileOneRelayPortState {
      const onlyPositionOrCursorChanged =
        Object.keys(patch).length > 0 &&
        Object.keys(patch).every(
          (k) =>
            k === 'positionMs' ||
            k === 'positionSource' ||
            k === 'positionVerified' ||
            k === 'positionObservedAtMs' ||
            k === 'queueRevision',
        );
      if (patch.rotateRelayInstance) {
        relayInstanceId = `ri:${randomUUID()}`;
      }
      if (patch.available !== undefined) {
        available = patch.available;
        if (!available && patch.unavailableReason === undefined) {
          unavailableReason = 'no_home_output';
        } else if (available) {
          unavailableReason = null;
        }
      }
      if (patch.unavailableReason !== undefined) unavailableReason = patch.unavailableReason;
      if (patch.outputKind !== undefined) {
        outputKind = patch.outputKind;
        if (patch.outputBindingStatus === undefined) {
          outputBindingStatus = defaultBindingStatusForKind(outputKind);
        }
      }
      if (patch.outputBindingStatus !== undefined) outputBindingStatus = patch.outputBindingStatus;
      if (patch.zoneId !== undefined) {
        zoneId = patch.zoneId;
        if (patch.outputTargetId === undefined) outputTargetId = patch.zoneId;
      }
      if (patch.outputTargetId !== undefined) outputTargetId = patch.outputTargetId;
      if (patch.zoneName !== undefined) zoneName = patch.zoneName;
      if (patch.playbackState !== undefined) playbackState = patch.playbackState;
      if (patch.queue !== undefined) {
        queue = [...patch.queue];
        queueIndex = Math.max(0, Math.min(patch.queueIndex ?? 0, Math.max(0, queue.length - 1)));
        currentTrack = queue[queueIndex] ?? null;
      } else if (patch.queueIndex !== undefined && queue.length > 0) {
        queueIndex = Math.max(0, Math.min(patch.queueIndex, queue.length - 1));
        currentTrack = queue[queueIndex] ?? null;
      }
      if (patch.track !== undefined) {
        currentTrack = patch.track;
        if (patch.track) {
          const idx = queue.findIndex((item) => item.trackId !== null && item.trackId === patch.track?.trackId);
          if (idx >= 0) queueIndex = idx;
          else if (queue.length === 0) {
            queue = [patch.track];
            queueIndex = 0;
          }
        }
      }
      if (patch.trackIdentityVerified !== undefined) {
        trackIdentityVerifiedOverride = patch.trackIdentityVerified;
      } else if (patch.track !== undefined || patch.queue !== undefined) {
        trackIdentityVerifiedOverride = null;
      }
      if (patch.positionMs !== undefined) positionMs = Math.max(0, Math.trunc(patch.positionMs));
      if (patch.positionSource !== undefined) {
        positionSource = patch.positionSource;
        if (patch.positionVerified === undefined) {
          positionVerified = patch.positionSource === 'upnp_get_position_info' || patch.positionSource === 'roon_zone';
        }
      }
      if (patch.positionVerified !== undefined) positionVerified = patch.positionVerified;
      if (patch.positionObservedAtMs !== undefined) positionObservedAtMs = patch.positionObservedAtMs;
      if (patch.activeControllerDeviceId !== undefined) {
        activeControllerDeviceId = patch.activeControllerDeviceId;
        activeControllerScope = null;
        controlLeaseEpoch += 1;
      }
      if (patch.activeControllerKind !== undefined) activeControllerKind = patch.activeControllerKind;
      if (patch.queueRevision !== undefined) queueRevision = patch.queueRevision;
      if (patch.entriesRevision !== undefined) entriesRevision = patch.entriesRevision;
      if (patch.queueEntryId !== undefined) queueEntryId = patch.queueEntryId;
      if (!onlyPositionOrCursorChanged) {
        refreshRevisions(true);
      }
      return buildSnapshot();
    },

    setTrackLyrics(trackId, lyrics): void {
      if (!lyrics) lyricsMap.delete(trackId);
      else lyricsMap.set(trackId, lyrics);
    },

    setTrackEnvelope(trackId, envelope): void {
      if (!envelope) envelopesMap.delete(trackId);
      else envelopesMap.set(trackId, envelope);
    },

    async getState(): Promise<MobileOneRelayPortState> {
      return buildSnapshot();
    },

    async executeControl(input): Promise<MobileOneRelayPortControlResult> {
      return runControlExclusive(async () => {
        if (
          initial?.assertDeviceStillBound &&
          input.deviceEpoch !== undefined &&
          !initial.assertDeviceStillBound({
            datasetId: input.datasetId,
            memberId: input.memberId,
            deviceId: input.deviceId,
            deviceEpoch: input.deviceEpoch,
          })
        ) {
          throw new OneOriginalError(403, 'DEVICE_REVOKED', '设备授权已撤销、已换绑或代次失效，拒绝执行家用控制。');
        }
        const before = buildSnapshot();
        if (!before.available) {
          throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', '当前没有可用的家用输出设备（N200 未就绪）。', true);
        }
        assertRelayControlPreconditions(before, input, activeControllerDeviceId);

        const claimOwnership = (): void => {
          const changedOwner = activeControllerDeviceId !== input.deviceId;
          activeControllerDeviceId = input.deviceId;
          activeControllerKind = input.clientKind;
          activeControllerScope =
            input.deviceEpoch !== undefined
              ? {
                  datasetId: input.datasetId,
                  memberId: input.memberId,
                  deviceId: input.deviceId,
                  deviceEpoch: input.deviceEpoch,
                }
              : null;
          if (changedOwner) controlLeaseEpoch += 1;
        };

        if (input.action === 'takeover_remote') {
          claimOwnership();
          refreshRevisions(true);
          return {
            n200Interrupted: false,
            pauseHeadphonesRecommended: true,
            relayPickup: null,
            state: buildSnapshot(),
          };
        }

        if (input.action === 'handoff_to_home') {
          if (input.resolvedTrack) {
            const snap: MobileOneRelayTrackSnapshot = {
              trackId: input.resolvedTrack.trackId,
              versionId: input.resolvedTrack.versionId,
              contentRevision: input.resolvedTrack.contentRevision,
              tempUploadId: null,
              title: input.resolvedTrack.title,
              artists: [...input.resolvedTrack.artists],
              album: input.resolvedTrack.album,
              durationMs: input.resolvedTrack.durationMs,
              source: input.resolvedTrack.source,
            };
            currentTrack = snap;
            trackIdentityVerifiedOverride = null;
            const idx = queue.findIndex((t) => t.trackId === snap.trackId);
            if (idx >= 0) {
              queue[idx] = snap;
              queueIndex = idx;
            } else {
              queue.push(snap);
              queueIndex = queue.length - 1;
            }
          } else if (input.tempUpload) {
            const snap: MobileOneRelayTrackSnapshot = {
              trackId: null,
              versionId: null,
              contentRevision: null,
              tempUploadId: input.tempUpload.uploadId,
              title: input.tempUpload.title,
              artists: [...input.tempUpload.artists],
              album: input.tempUpload.album,
              durationMs: input.tempUpload.durationMs,
              source: 'temp_one_upload',
            };
            currentTrack = snap;
            trackIdentityVerifiedOverride = null;
          } else {
            throw new OneOriginalError(400, 'INVALID_REQUEST', 'handoff_to_home 必须指定有效的 target.trackId 或 target.tempUploadId。');
          }
          positionMs = Math.max(0, Math.trunc(input.positionMs ?? 0));
          if (currentTrack.durationMs !== null && positionMs > currentTrack.durationMs) {
            positionMs = currentTrack.durationMs;
          }
          playbackState = 'playing';
          positionSource = 'upnp_get_position_info';
          claimOwnership();
          refreshRevisions(true);
          return {
            n200Interrupted: true,
            pauseHeadphonesRecommended: true,
            relayPickup: null,
            state: buildSnapshot(),
          };
        }

        if (input.action === 'return_to_headphones') {
          playbackState = 'paused';
          if (positionSource === 'unknown') {
            positionSource = 'upnp_get_position_info';
            positionVerified = true;
          }
          positionObservedAtMs = Date.now();
          claimOwnership();
          const pickupTrack = currentTrack;
          const pickupPositionMs = positionMs;
          const pickupPositionSource = positionSource;
          const pickupPositionVerified = positionVerified;
          const pickupTrackGen = before.trackGeneration;
          const pickupQueueEntryId = before.queueEntryId;
          const pickupEntriesRevision = before.entriesRevision;
          refreshRevisions(true);
          return {
            n200Interrupted: true,
            pauseHeadphonesRecommended: false,
            relayPickup: {
              track: pickupTrack,
              positionMs: pickupPositionMs,
              positionSource: pickupPositionSource,
              positionVerified: pickupPositionVerified,
              pausedConfirmed: true,
              pickupVerified: before.pickupEligible && pickupPositionVerified,
              relayInstanceId,
              outputTargetId: before.outputTargetId,
              zoneId: before.zoneId,
              trackGeneration: pickupTrackGen,
              queueEntryId: pickupQueueEntryId,
              entriesRevision: pickupEntriesRevision,
            },
            state: buildSnapshot(),
          };
        }

        if (input.action === 'play') {
          playbackState = 'playing';
          claimOwnership();
          refreshRevisions(true);
          return { n200Interrupted: false, pauseHeadphonesRecommended: true, relayPickup: null, state: buildSnapshot() };
        }

        if (input.action === 'pause') {
          playbackState = 'paused';
          positionSource = 'upnp_get_position_info';
          claimOwnership();
          refreshRevisions(true);
          return { n200Interrupted: true, pauseHeadphonesRecommended: false, relayPickup: null, state: buildSnapshot() };
        }

        if (input.action === 'restart_track') {
          positionMs = 0;
          positionSource = 'upnp_get_position_info';
          claimOwnership();
          refreshRevisions(true);
          return { n200Interrupted: true, pauseHeadphonesRecommended: true, relayPickup: null, state: buildSnapshot() };
        }

        if (input.action === 'next') {
          if (queueIndex + 1 < queue.length) {
            queueIndex += 1;
            currentTrack = queue[queueIndex] ?? null;
            trackIdentityVerifiedOverride = null;
            positionMs = 0;
            playbackState = 'playing';
          } else {
            playbackState = 'stopped';
            positionMs = 0;
          }
          positionSource = 'upnp_get_position_info';
          claimOwnership();
          refreshRevisions(true);
          return { n200Interrupted: true, pauseHeadphonesRecommended: true, relayPickup: null, state: buildSnapshot() };
        }

        if (input.action === 'previous') {
          if (queueIndex > 0) {
            queueIndex -= 1;
            currentTrack = queue[queueIndex] ?? null;
            trackIdentityVerifiedOverride = null;
          }
          positionMs = 0;
          positionSource = 'upnp_get_position_info';
          claimOwnership();
          refreshRevisions(true);
          return { n200Interrupted: true, pauseHeadphonesRecommended: true, relayPickup: null, state: buildSnapshot() };
        }

        if (input.action === 'seek') {
          if (input.positionMs === undefined) {
            throw new OneOriginalError(400, 'INVALID_REQUEST', 'seek 操作必须提供合法的 positionMs。');
          }
          let clamped = Math.max(0, Math.trunc(input.positionMs));
          if (currentTrack?.durationMs !== null && currentTrack?.durationMs !== undefined && clamped > currentTrack.durationMs) {
            clamped = currentTrack.durationMs;
          }
          positionMs = clamped;
          positionSource = 'upnp_get_position_info';
          claimOwnership();
          refreshRevisions(true);
          return { n200Interrupted: false, pauseHeadphonesRecommended: true, relayPickup: null, state: buildSnapshot() };
        }

        throw new OneOriginalError(400, 'INVALID_REQUEST', '不支持的家用接力控制操作。');
      });
    },

    async getLyrics(input) {
      if (!input.trackId) {
        return { trackId: null, versionId: null, available: false, synced: false, lines: [], plainText: null };
      }
      const entry = lyricsMap.get(input.trackId);
      if (!entry) {
        return {
          trackId: input.trackId,
          versionId: input.versionId,
          available: false,
          synced: false,
          lines: [],
          plainText: null,
        };
      }
      return {
        trackId: input.trackId,
        versionId: input.versionId,
        available: true,
        synced: entry.synced,
        lines: [...entry.lines],
        plainText: entry.plainText,
      };
    },

    async getEnvelope(input) {
      if (!input.trackId) {
        return {
          trackId: null,
          versionId: null,
          available: false,
          unavailableReason: 'relay_idle',
          revision: null,
          stepMs: 100,
          durationMs: null,
          fromMs: input.fromMs,
          nextFromMs: null,
          outputPoint: 'unknown',
          frames: [],
        };
      }
      const entry = envelopesMap.get(input.trackId);
      if (!entry) {
        return {
          trackId: input.trackId,
          versionId: input.versionId,
          available: false,
          unavailableReason: 'not_computed',
          revision: null,
          stepMs: 100,
          durationMs: null,
          fromMs: input.fromMs,
          nextFromMs: null,
          outputPoint: 'unknown',
          frames: [],
        };
      }
      const filtered = entry.frames.filter((f) => f.timeMs >= input.fromMs);
      const sliced = filtered.slice(0, input.limit);
      const hasMore = filtered.length > sliced.length;
      const nextFromMs = hasMore ? filtered[sliced.length]!.timeMs : null;
      return {
        trackId: input.trackId,
        versionId: input.versionId,
        available: true,
        unavailableReason: null,
        revision: entry.revision,
        stepMs: entry.stepMs,
        durationMs: entry.durationMs,
        fromMs: input.fromMs,
        nextFromMs,
        outputPoint: entry.outputPoint,
        frames: sliced,
      };
    },

    onDeviceRevoked(_datasetId, deviceId) {
      if (activeControllerDeviceId === deviceId) {
        activeControllerDeviceId = null;
        activeControllerKind = 'mac';
        activeControllerScope = null;
        controlLeaseEpoch += 1;
        refreshRevisions(true);
      }
    },
  };
}

export function buildDeterministicSyntheticEnvelope(options: {
  revision: string;
  durationMs: number;
  stepMs?: number;
  seed?: string;
}): SyntheticRelayTrackEnvelope {
  const stepMs = options.stepMs ?? 100;
  const totalFrames = Math.max(1, Math.min(Math.floor(options.durationMs / stepMs), 3_600));
  const digest = createHash('sha256').update(options.seed ?? options.revision).digest();
  const baseOffset = digest[0]! / 255;
  const frames: MobileOneEnvelopeFrame[] = [];
  for (let i = 0; i < totalFrames; i++) {
    const timeMs = i * stepMs;
    const phase = (i / 12) + baseOffset * Math.PI * 2;
    const leftDbfs = Number((-18 + Math.sin(phase) * 7.5).toFixed(2));
    const rightDbfs = Number((-18.4 + Math.cos(phase * 0.93) * 7.2).toFixed(2));
    const leftPeakDbfs = Number(Math.min(-0.5, leftDbfs + 2.4).toFixed(2));
    const rightPeakDbfs = Number(Math.min(-0.5, rightDbfs + 2.4).toFixed(2));
    frames.push({ timeMs, leftDbfs, rightDbfs, leftPeakDbfs, rightPeakDbfs });
  }
  return {
    revision: options.revision,
    stepMs,
    durationMs: options.durationMs,
    outputPoint: 'pre_dac_pcm',
    frames,
  };
}

/**
 * Strictly zero-volume adapter wrapping Mac playback transport for Mousa One.
 * Never accepts or invokes volume/mute/gain APIs (LS28 manual remote only),
 * and honestly returns `available: false, unavailableReason: 'not_computed'` for VU envelopes.
 */
export function createDesktopZeroVolumeRelayPort(deps: {
  relayInstanceId?: string;
  getPlaybackState(): Promise<PlaybackSnapshot>;
  getAudioEngineSnapshot?(): Promise<AudioEngineSnapshot | null>;
  pause(): Promise<unknown>;
  resume(): Promise<unknown>;
  next(): Promise<unknown>;
  previous(): Promise<unknown>;
  seek(positionMs: number): Promise<unknown>;
  lyrics?(trackId: string): Promise<LyricsSnapshot>;
  playLocalTrack(localTrackId: string): Promise<{ ok: boolean; message: string }>;
  playNeteaseTrack(trackId: string): Promise<unknown>;
  tempSource?: OneTempRelaySourceServer;
  playTempRelayUrl?(input: {
    url: string;
    token: string;
    upload: OneTempUploadRecord;
    positionMs: number;
  }): Promise<{ ok: boolean; message?: string }>;
  assertDeviceStillBound?(scope: { datasetId: string; memberId: string; deviceId: string; deviceEpoch: number }): boolean;
  resolveBoundN200Targets?(datasetId: string): readonly string[] | null | Promise<readonly string[] | null>;
  resolvePlaybackTrack?(
    input: {
      datasetId: string;
      rawTrackId: string;
      rawSource?: string;
      rawVersion?: string;
      rawDurationMs?: number | null;
      expectedAssetId?: string | null;
      expectedAssetRevision?: string | null;
    },
    signal: AbortSignal,
  ): Promise<MobileOneRelayResolvedPlaybackTrack | null>;
  envelopeService?: OneEnvelopeCacheService;
  resolveEnvelopeTrack?(datasetId: string, trackId: string, signal: AbortSignal): Promise<OneEnvelopeTrackDescriptor | null>;
  queueBridge?: OneQueuePlaybackBridge;
}): MobileOneRelayPort {
  const relayInstanceId = deps.relayInstanceId ?? `ri:${randomUUID()}`;
  const UPNP_POSITION_FRESHNESS_MAX_MS = 15_000;
  const DURATION_MISMATCH_TOLERANCE_MS = 2_000;
  let revSeq = 1;
  let trackGenSeq = 0;
  let lastTrackInstanceKey: string | null = null;
  let controlLeaseEpoch = 0;
  let activeControllerDeviceId: string | null = null;
  let activeControllerKind: 'mousa_one' | 'ios' | 'mac' | null = 'mac';
  let activeControllerScope: { datasetId: string; memberId: string; deviceId: string; deviceEpoch: number } | null = null;
  let activeTemp: {
    token: string;
    track: MobileOneRelayTrackSnapshot;
    scope: { datasetId: string; memberId: string; deviceId: string; deviceEpoch: number };
    expiresAtMs: number;
    expectedRawId: string;
    sawCanonicalRawId: boolean;
  } | null = null;
  let startedTrackBinding: {
    rawTrackIds: Set<string>;
    trackId: string;
    versionId: string;
    contentRevision: string;
    assetId: string | null;
    fileRevision: string | null;
    durationMs: number | null;
    zoneId: string | null;
    snapQueueIndex: number;
    streamGeneration: number | null;
  } | null = null;
  let controlTail: Promise<void> = Promise.resolve();

  const runControlExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = controlTail.then(fn, fn);
    controlTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const releaseActiveTemp = (): void => {
    if (activeTemp && deps.tempSource) {
      deps.tempSource.releaseToken(activeTemp.token);
    }
    activeTemp = null;
  };

  const expireStaleControllerLease = (): void => {
    if (activeControllerScope && deps.assertDeviceStillBound && !deps.assertDeviceStillBound(activeControllerScope)) {
      activeControllerDeviceId = null;
      activeControllerKind = 'mac';
      activeControllerScope = null;
      controlLeaseEpoch += 1;
      revSeq += 1;
    }
  };

  interface MappedDesktopState {
    readonly state: MobileOneRelayPortState;
    readonly rawSnap: PlaybackSnapshot | null;
    readonly rawTrackId: string | null;
    readonly rawVersion: string | null;
    readonly rawDurationMs: number | null;
    readonly snapQueueIndex: number;
    readonly wasTemp: boolean;
  }

  const mapStateWithRaw = async (
    datasetId?: string,
    memberId?: string,
    signal?: AbortSignal,
    opts?: { skipTempAutoRelease?: boolean },
  ): Promise<MappedDesktopState> => {
    expireStaleControllerLease();
    const effectiveSignal = signal ?? new AbortController().signal;
    const [snap, engine, boundTargetsRaw] = await Promise.all([
      deps.getPlaybackState().catch(() => null),
      deps.getAudioEngineSnapshot ? deps.getAudioEngineSnapshot().catch(() => null) : Promise.resolve(null),
      datasetId && deps.resolveBoundN200Targets
        ? Promise.resolve(deps.resolveBoundN200Targets(datasetId)).catch(() => null)
        : Promise.resolve(null),
    ]);

    // Partition explicit N200 targets into stable UDN bindings vs legacy zone-only bindings.
    // Whenever ANY stable UDN binding exists, NEVER fall back to matching zoneId alone!
    const boundUdnTargets = new Set<string>();
    const boundZoneTargets = new Set<string>();
    for (const rawTarget of boundTargetsRaw ?? []) {
      const trimmed = typeof rawTarget === 'string' ? rawTarget.trim() : '';
      if (!trimmed) continue;
      if (trimmed.startsWith('upnp-udn:')) {
        const bare = trimmed.slice('upnp-udn:'.length).trim();
        if (bare) {
          boundUdnTargets.add(bare);
          boundUdnTargets.add(`upnp-udn:${bare}`);
        }
      } else if (trimmed.startsWith('uuid:')) {
        boundUdnTargets.add(trimmed);
        boundUdnTargets.add(`upnp-udn:${trimmed}`);
      } else {
        boundZoneTargets.add(trimmed);
      }
    }

    const isUpnp = engine?.telemetry.backend === 'upnp' && Boolean(engine.telemetry.zoneId);
    const isCoreAudio = engine?.telemetry.backend === 'coreaudio' && Boolean(engine.telemetry.zoneId);
    let zoneId: string | null = null;
    let zoneName: string | null = null;
    let outputTargetId: string | null = null;
    let outputKind: MobileOneRelayOutputKind = 'none';
    let outputBindingStatus: MobileOneRelayOutputBindingStatus = 'none';
    let positionSource: MobileOneRelayPositionSource = 'unknown';
    let positionVerified = false;
    let positionObservedAtMs: number | null = null;

    if (isUpnp) {
      zoneId = engine!.telemetry.zoneId;
      const matchedUpnp = Array.isArray(engine?.upnpDevices)
        ? engine!.upnpDevices.find((d) => d.zoneId === zoneId)
        : undefined;
      const stableUdn = matchedUpnp?.udn?.trim() || null;
      outputTargetId = stableUdn ? `upnp-udn:${stableUdn}` : zoneId;
      const isBoundN200 =
        boundUdnTargets.size > 0
          ? stableUdn !== null && (boundUdnTargets.has(stableUdn) || boundUdnTargets.has(`upnp-udn:${stableUdn}`))
          : boundZoneTargets.size > 0 &&
            ((outputTargetId !== null && boundZoneTargets.has(outputTargetId)) ||
              (zoneId !== null && boundZoneTargets.has(zoneId)));
      outputKind = isBoundN200 ? 'upnp_n200' : 'upnp_other';
      outputBindingStatus = isBoundN200 ? 'bound_n200' : 'selected_unverified_upnp';
      zoneName = matchedUpnp?.friendlyName || engine?.telemetry.deviceName || 'UPnP Output';

      const rawPosSrc = engine?.telemetry.upnpPositionSource;
      const rawPosObs = engine?.telemetry.upnpPositionObservedAtMs;
      if (rawPosSrc === 'estimated') {
        positionSource = 'synthetic_clock';
        positionVerified = false;
        positionObservedAtMs = typeof rawPosObs === 'number' ? rawPosObs : null;
      } else if (rawPosSrc === 'stale' || rawPosSrc === 'unknown') {
        positionSource = 'unknown';
        positionVerified = false;
        positionObservedAtMs = typeof rawPosObs === 'number' ? rawPosObs : null;
      } else if (rawPosSrc === 'upnp_get_position_info') {
        const isStale =
          typeof rawPosObs === 'number' &&
          Number.isFinite(rawPosObs) &&
          Date.now() - rawPosObs > UPNP_POSITION_FRESHNESS_MAX_MS;
        positionSource = isStale ? 'unknown' : 'upnp_get_position_info';
        positionVerified = !isStale;
        positionObservedAtMs = typeof rawPosObs === 'number' ? rawPosObs : Date.now();
      } else {
        // Lightweight synthetic snapshots without provenance fields default to receiver position.
        positionSource = 'upnp_get_position_info';
        positionVerified = true;
        positionObservedAtMs = Date.now();
      }
    } else if (isCoreAudio) {
      zoneId = engine!.telemetry.zoneId;
      outputTargetId = zoneId;
      outputKind = 'local_dac';
      outputBindingStatus = 'local_dac';
      zoneName = engine?.telemetry.deviceName ?? 'Local DAC';
      positionSource = 'unknown';
      positionVerified = false;
    } else if (snap?.selectedZoneId) {
      zoneId = snap.selectedZoneId;
      outputTargetId = snap.selectedZoneId;
      outputKind = 'roon';
      outputBindingStatus = 'roon';
      zoneName = `Roon Zone (${snap.selectedZoneId})`;
      positionSource = 'roon_zone';
      positionVerified = true;
      positionObservedAtMs = Date.now();
    }

    const available = Boolean(snap && outputKind !== 'none');
    const pbState: MobileOneRelayPlaybackState = !available
      ? 'unknown'
      : snap!.state === 'playing'
        ? 'playing'
        : snap!.state === 'paused' || snap!.state === 'pausing'
          ? 'paused'
          : snap!.state === 'preparing' || snap!.state === 'resolving' || snap!.state === 'resuming'
            ? 'loading'
            : snap!.state === 'idle' || snap!.state === 'stopping'
              ? 'stopped'
              : 'unknown';

    const cur = snap?.currentTrack ?? null;
    const rawTrackId = cur?.id ?? null;
    const rawVersion = cur?.version ?? null;
    const rawDurationMs = cur?.durationMs ?? null;
    const snapQueueIndex = typeof snap?.queue?.index === 'number' ? snap.queue.index : -1;

    // Reconcile active temp stream lifecycle: external track switch, stopped playback, TTL expiry,
    // member transfer/revocation, or torn-down grant MUST immediately release the token and never claim verified!
    if (activeTemp && !opts?.skipTempAutoRelease) {
      const nowMs = Date.now();
      const tempExpired = Number.isFinite(activeTemp.expiresAtMs) && nowMs >= activeTemp.expiresAtMs;
      const tempScopeInvalid =
        deps.assertDeviceStillBound !== undefined && !deps.assertDeviceStillBound(activeTemp.scope);
      const tempTokenDead =
        deps.tempSource !== undefined &&
        typeof deps.tempSource.isTokenActive === 'function' &&
        !deps.tempSource.isTokenActive(activeTemp.token, nowMs);
      const tempSwitchedAway =
        (rawTrackId !== null && rawTrackId !== activeTemp.expectedRawId) ||
        (activeTemp.sawCanonicalRawId && rawTrackId === null);
      if (!available || pbState === 'stopped' || tempExpired || tempScopeInvalid || tempTokenDead || tempSwitchedAway) {
        releaseActiveTemp();
      } else if (rawTrackId === activeTemp.expectedRawId) {
        activeTemp.sawCanonicalRawId = true;
      }
    }

    const activeTempMatchesLive =
      Boolean(available && activeTemp) &&
      (rawTrackId === null ? !activeTemp!.sawCanonicalRawId : rawTrackId === activeTemp!.expectedRawId);
    const wasTemp = activeTempMatchesLive;

    // Clear startedTrackBinding if playback moved to another track/zone/queue slot/generation
    if (startedTrackBinding) {
      const streamGen = snap?.stream?.generation ?? null;
      const sameStartedInstance =
        available &&
        !wasTemp &&
        rawTrackId !== null &&
        startedTrackBinding.rawTrackIds.has(rawTrackId) &&
        startedTrackBinding.zoneId === zoneId &&
        startedTrackBinding.snapQueueIndex === snapQueueIndex &&
        (startedTrackBinding.streamGeneration === null ||
          streamGen === null ||
          startedTrackBinding.streamGeneration === streamGen);
      if (!sameStartedInstance) {
        startedTrackBinding = null;
      }
    }

    let track: MobileOneRelayTrackSnapshot | null = null;
    let trackIdentityVerified = false;
    if (available) {
      if (activeTempMatchesLive && activeTemp) {
        track = activeTemp.track;
        trackIdentityVerified = Boolean(activeTemp.track.tempUploadId);
      } else if (cur && cur.id.startsWith('one-temp:')) {
        // Unowned / released / post-restart `one-temp:<uploadId>`: expose tempUploadId honestly without claiming verified!
        const parsedTempId = cur.id.slice('one-temp:'.length).trim() || null;
        trackIdentityVerified = false;
        track = {
          trackId: null,
          versionId: null,
          contentRevision: null,
          tempUploadId: parsedTempId,
          title: cur.title,
          artists: [...cur.artists],
          album: cur.album,
          durationMs: cur.durationMs ?? null,
          source: 'temp_one_upload',
        };
      } else if (cur) {
        const localLeaf = snap?.local;
        const leafMatchesCur = Boolean(localLeaf && localLeaf.local_track_id === cur.id);
        let resolved: MobileOneRelayResolvedPlaybackTrack | null = null;
        if (datasetId && deps.resolvePlaybackTrack) {
          resolved = await deps
            .resolvePlaybackTrack(
              {
                datasetId,
                rawTrackId: cur.id,
                ...(snap?.source !== undefined ? { rawSource: snap.source } : {}),
                ...(cur.version !== undefined ? { rawVersion: cur.version } : {}),
                rawDurationMs: cur.durationMs ?? null,
                expectedAssetId: leafMatchesCur ? localLeaf!.asset_id : null,
                expectedAssetRevision: leafMatchesCur ? localLeaf!.asset_revision : null,
              },
              effectiveSignal,
            )
            .catch(() => null);
        }
        let resolvedConsistent = Boolean(resolved && resolved.trackId && resolved.versionId && resolved.contentRevision);
        if (resolvedConsistent && resolved) {
          // 1. Verify started local asset/revision leaf when available
          if (
            localLeaf &&
            (localLeaf.local_track_id === cur.id || localLeaf.local_track_id === resolved.localTrackUuid)
          ) {
            if (
              (resolved.assetId && resolved.assetId !== localLeaf.asset_id) ||
              (resolved.fileRevision && resolved.fileRevision !== localLeaf.asset_revision)
            ) {
              resolvedConsistent = false;
            }
          }
          // 2. Verify live playing duration matches resolved catalog edition (catches 96s A mapped to 30s D!)
          if (
            resolvedConsistent &&
            typeof cur.durationMs === 'number' &&
            cur.durationMs > 0 &&
            typeof resolved.durationMs === 'number' &&
            resolved.durationMs > 0 &&
            Math.abs(cur.durationMs - resolved.durationMs) > DURATION_MISMATCH_TOLERANCE_MS
          ) {
            resolvedConsistent = false;
          }
          // 3. Verify started playback binding if this adapter started the playback session
          if (resolvedConsistent && startedTrackBinding) {
            if (
              resolved.versionId !== startedTrackBinding.versionId ||
              resolved.contentRevision !== startedTrackBinding.contentRevision ||
              (startedTrackBinding.fileRevision &&
                resolved.fileRevision &&
                resolved.fileRevision !== startedTrackBinding.fileRevision)
            ) {
              resolvedConsistent = false;
            }
          }
        }

        if (resolvedConsistent && resolved) {
          trackIdentityVerified = true;
          track = {
            trackId: resolved.trackId,
            versionId: resolved.versionId,
            contentRevision: resolved.contentRevision,
            tempUploadId: null,
            title: resolved.title ?? cur.title,
            artists: resolved.artists ? [...resolved.artists] : [...cur.artists],
            album: resolved.album ?? cur.album,
            durationMs: cur.durationMs ?? resolved.durationMs ?? null,
            source: resolved.source,
          };
        } else {
          // Conservative unverified fallback: NEVER fabricate contentRevision, NEVER use display `cur.version`
          // as `versionId`, and preserve the real playing `cur.durationMs`!
          trackIdentityVerified = false;
          track = {
            trackId: cur.id,
            versionId: null,
            contentRevision: null,
            tempUploadId: null,
            title: cur.title,
            artists: [...cur.artists],
            album: cur.album,
            durationMs: cur.durationMs ?? null,
            source: cur.id.startsWith('netease:') ? 'netease' : 'local',
          };
        }
      }
    }

    const bridgeStatus =
      datasetId && memberId && deps.queueBridge?.isAttachedFor(datasetId, memberId)
        ? deps.queueBridge.getStatus({ datasetId, memberId })
        : null;

    const queueRevision = bridgeStatus?.queueRevision ?? null;
    const entriesRevision = bridgeStatus?.entriesRevision ?? null;
    const queueEntryId = bridgeStatus?.activeEntryId ?? null;

    // Track-instance fingerprint strictly excludes `positionMs`, `observedAtMs`, AND cursor-only `queueRevision`
    // so normal playback progress & shared-queue `set_cursor` writeback NEVER invalidate `trackGeneration` or
    // `controlRevision`, while any change in track, edition/version, duration, queueEntryId, entriesRevision,
    // queue.index, output target, or stream generation DOES invalidate stale commands!
    let trackGeneration: string | null = null;
    if (available && track) {
      const instanceKey = [
        outputKind,
        outputTargetId ?? 'none',
        zoneId ?? 'none',
        rawTrackId ?? 'none',
        rawVersion ?? '',
        String(rawDurationMs ?? ''),
        track.trackId ?? 'none',
        track.versionId ?? 'none',
        track.contentRevision ?? 'none',
        track.tempUploadId ?? 'none',
        String(track.durationMs ?? ''),
        String(snapQueueIndex),
        snap?.stream?.coreInstanceId ?? '',
        String(snap?.stream?.generation ?? ''),
        String(snap?.stream?.queueRevision ?? ''),
        entriesRevision ?? 'none',
        queueEntryId ?? 'none',
      ].join('|');
      if (instanceKey !== lastTrackInstanceKey) {
        trackGenSeq += 1;
        lastTrackInstanceKey = instanceKey;
      }
      trackGeneration = `tg:${trackGenSeq}:${createHash('sha256')
        .update(`${relayInstanceId}|${instanceKey}`)
        .digest('hex')
        .slice(0, 8)}`;
    } else {
      lastTrackInstanceKey = null;
    }

    const posMs = available ? Math.max(0, Math.trunc(snap?.positionMs ?? 0)) : 0;
    const controlRevision = `rc:${revSeq}:${createHash('sha256')
      .update([
        relayInstanceId,
        String(revSeq),
        pbState,
        outputKind,
        outputTargetId ?? 'none',
        zoneId ?? 'none',
        rawTrackId ?? 'none',
        rawVersion ?? '',
        String(rawDurationMs ?? ''),
        track?.trackId ?? 'none',
        track?.versionId ?? 'none',
        track?.contentRevision ?? 'none',
        track?.tempUploadId ?? 'none',
        String(track?.durationMs ?? ''),
        entriesRevision ?? 'none',
        queueEntryId ?? 'none',
        String(snapQueueIndex),
        trackGeneration ?? 'none',
        activeControllerDeviceId ?? 'none',
        String(controlLeaseEpoch),
      ].join('|'))
      .digest('hex')
      .slice(0, 12)}`;

    // Pure read-only cache check (zero decoding or scanning during state polling)
    let envelopeAvailable = false;
    let envelopeId: string | null = null;
    if (available && track?.trackId && datasetId && deps.envelopeService && deps.resolveEnvelopeTrack) {
      try {
        const desc = await deps.resolveEnvelopeTrack(datasetId, track.trackId, effectiveSignal);
        const versionMatches =
          !desc ||
          ((!track.versionId || desc.versionId === track.versionId) &&
            (!track.contentRevision || desc.contentRevision === track.contentRevision));
        const cached = desc && versionMatches ? deps.envelopeService.lookupCached(desc) : null;
        if (cached) {
          envelopeAvailable = true;
          envelopeId = cached.revision;
        }
      } catch {
        // Honest fallback: unavailable
      }
    }

    const { pickupEligible, pickupIneligibleReason } = evaluatePickupEligibility(
      available,
      track,
      trackIdentityVerified,
    );

    const state: MobileOneRelayPortState = {
      available,
      unavailableReason: available ? null : 'no_home_output',
      outputKind,
      outputTargetId,
      outputBindingStatus,
      zoneId,
      zoneName,
      playbackState: pbState,
      relayInstanceId,
      controlRevision,
      trackGeneration,
      trackIdentityVerified,
      pickupEligible,
      pickupIneligibleReason,
      activeControllerDeviceId,
      activeControllerKind,
      track,
      positionMs: posMs,
      durationMs: track?.durationMs ?? null,
      positionSource: available ? positionSource : 'unknown',
      positionVerified: available ? positionVerified : false,
      positionObservedAtMs: available ? positionObservedAtMs : null,
      observedAtMs: Date.now(),
      queueRevision,
      entriesRevision,
      queueEntryId,
      hasLyrics: false,
      envelopeAvailable,
      envelopeId,
    };

    return {
      state,
      rawSnap: snap,
      rawTrackId,
      rawVersion,
      rawDurationMs,
      snapQueueIndex,
      wasTemp,
    };
  };

  return {
    async getState(context, signal) {
      return (await mapStateWithRaw(context.datasetId, context.memberId, signal)).state;
    },

    async executeControl(input, signal) {
      return runControlExclusive(async () => {
        const assertCallerBound = (): void => {
          if (
            deps.assertDeviceStillBound &&
            input.deviceEpoch !== undefined &&
            !deps.assertDeviceStillBound({
              datasetId: input.datasetId,
              memberId: input.memberId,
              deviceId: input.deviceId,
              deviceEpoch: input.deviceEpoch,
            })
          ) {
            throw new OneOriginalError(403, 'DEVICE_REVOKED', '设备授权已撤销、已换绑或代次失效，拒绝执行家用控制。');
          }
        };
        assertCallerBound();

        const beforeMapped = await mapStateWithRaw(input.datasetId, input.memberId, signal);
        const before = beforeMapped.state;
        if (!before.available) {
          throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', '当前没有已连接的家用输出设备。', true);
        }
        assertRelayControlPreconditions(before, input, activeControllerDeviceId);

        const claimOwnership = (): void => {
          const changedOwner = activeControllerDeviceId !== input.deviceId;
          activeControllerDeviceId = input.deviceId;
          activeControllerKind = input.clientKind;
          activeControllerScope =
            input.deviceEpoch !== undefined
              ? {
                  datasetId: input.datasetId,
                  memberId: input.memberId,
                  deviceId: input.deviceId,
                  deviceEpoch: input.deviceEpoch,
                }
              : null;
          if (changedOwner) controlLeaseEpoch += 1;
        };

        if (input.action === 'takeover_remote') {
          claimOwnership();
          revSeq += 1;
          return {
            n200Interrupted: false,
            pauseHeadphonesRecommended: true,
            relayPickup: null,
            state: (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state,
          };
        }

        if (input.action === 'return_to_headphones') {
          const beforeTempUploadId = before.track?.tempUploadId ?? null;
          const expectedTempRawId = beforeTempUploadId ? `one-temp:${beforeTempUploadId}` : null;

          // Stage 2: pause and immediately inspect post-pause state BEFORE releasing temp or detaching queueBridge
          await deps.pause();
          assertCallerBound();
          const afterPauseMapped = await mapStateWithRaw(input.datasetId, input.memberId, signal, {
            skipTempAutoRelease: true,
          });
          const afterPause = afterPauseMapped.state;

          const outputChanged =
            !afterPause.available ||
            afterPause.outputTargetId !== before.outputTargetId ||
            afterPause.zoneId !== before.zoneId;
          const trackClearedDuringPause =
            before.track !== null &&
            afterPauseMapped.rawTrackId === null &&
            (!beforeMapped.wasTemp || beforeMapped.rawTrackId !== null);
          let trackSwitchedDuringPause = false;
          if (beforeMapped.wasTemp && expectedTempRawId) {
            if (afterPauseMapped.rawTrackId !== null && afterPauseMapped.rawTrackId !== expectedTempRawId) {
              trackSwitchedDuringPause = true;
            }
          } else if (before.track !== null) {
            if (
              afterPause.track === null ||
              afterPauseMapped.rawTrackId !== beforeMapped.rawTrackId ||
              afterPauseMapped.rawVersion !== beforeMapped.rawVersion ||
              afterPauseMapped.rawDurationMs !== beforeMapped.rawDurationMs ||
              afterPause.track.trackId !== before.track.trackId ||
              afterPause.track.versionId !== before.track.versionId ||
              afterPause.track.contentRevision !== before.track.contentRevision ||
              afterPause.track.tempUploadId !== before.track.tempUploadId ||
              afterPause.queueEntryId !== before.queueEntryId ||
              afterPauseMapped.snapQueueIndex !== beforeMapped.snapQueueIndex ||
              afterPause.trackIdentityVerified !== before.trackIdentityVerified
            ) {
              trackSwitchedDuringPause = true;
            }
          }
          if (outputChanged || trackClearedDuringPause || trackSwitchedDuringPause) {
            if (beforeMapped.wasTemp) releaseActiveTemp();
            throw new OneOriginalError(
              409,
              'RELAY_REVISION_CONFLICT',
              trackClearedDuringPause
                ? '暂停家用输出期间当前曲目已清空，已取消接回耳机以防误接。'
                : '暂停家用输出期间曲目、版本或输出目标已切换，已取消接回耳机以防错接。',
              true,
              undefined,
              {
                reason: outputChanged
                  ? 'output_changed_during_pause'
                  : trackClearedDuringPause
                    ? 'track_cleared_during_pause'
                    : 'track_changed_during_pause',
                expectedTrackId: before.track?.trackId ?? null,
                expectedTempUploadId: beforeTempUploadId,
                currentTrackId: afterPause.track?.trackId ?? null,
                currentTempUploadId: afterPause.track?.tempUploadId ?? null,
                currentVersionId: afterPause.track?.versionId ?? null,
                currentContentRevision: afterPause.track?.contentRevision ?? null,
                currentOutputTargetId: afterPause.outputTargetId,
                currentControlRevision: afterPause.controlRevision,
                currentRelayInstanceId: relayInstanceId,
              },
            );
          }

          // Capture authoritative pause-moment pickup evidence BEFORE expected detach / temp release!
          const pausedConfirmed = afterPause.playbackState === 'paused' || afterPause.playbackState === 'stopped';
          const pickupPositionMs = afterPause.positionMs;
          const pickupEvidence = {
            track: afterPause.track ?? before.track,
            positionMs: pickupPositionMs,
            positionSource: afterPause.positionSource,
            positionVerified: afterPause.positionVerified,
            pausedConfirmed,
            pickupVerified: before.pickupEligible && pausedConfirmed && afterPause.positionVerified,
            relayInstanceId: afterPause.relayInstanceId,
            outputTargetId: afterPause.outputTargetId,
            zoneId: afterPause.zoneId,
            trackGeneration: before.trackGeneration,
            queueEntryId: before.queueEntryId,
            entriesRevision: before.entriesRevision,
          };

          // Stage 3: perform expected detach & temp token release, then re-verify nothing unexpected changed!
          if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
            await deps.queueBridge.detach({
              positionMs: pickupPositionMs,
              actorDeviceId: input.deviceId,
            });
          }
          if (beforeMapped.wasTemp) {
            releaseActiveTemp();
          }
          assertCallerBound();
          claimOwnership();
          revSeq += 1;

          const afterFinalMapped = await mapStateWithRaw(input.datasetId, input.memberId, signal);
          const afterFinal = afterFinalMapped.state;

          const postOutputChanged =
            !afterFinal.available ||
            afterFinal.outputTargetId !== before.outputTargetId ||
            afterFinal.zoneId !== before.zoneId;
          const postTrackCleared = beforeMapped.rawTrackId !== null && afterFinalMapped.rawTrackId === null;
          let postTrackSwitched = false;
          if (beforeMapped.wasTemp && expectedTempRawId) {
            if (afterFinalMapped.rawTrackId !== null && afterFinalMapped.rawTrackId !== expectedTempRawId) {
              postTrackSwitched = true;
            }
          } else if (before.track !== null) {
            if (
              afterFinal.track === null ||
              afterFinalMapped.rawTrackId !== beforeMapped.rawTrackId ||
              afterFinalMapped.rawVersion !== beforeMapped.rawVersion ||
              afterFinalMapped.rawDurationMs !== beforeMapped.rawDurationMs ||
              afterFinal.track.trackId !== before.track.trackId ||
              afterFinal.track.versionId !== before.track.versionId ||
              afterFinal.track.contentRevision !== before.track.contentRevision
            ) {
              postTrackSwitched = true;
            }
          }
          const postPlaybackMutated =
            afterFinal.playbackState === 'playing' ||
            (pausedConfirmed && afterFinal.positionMs !== pickupPositionMs);

          if (postOutputChanged || postTrackCleared || postTrackSwitched || postPlaybackMutated) {
            throw new OneOriginalError(
              409,
              'RELAY_REVISION_CONFLICT',
              '解除续播或释放临时音源期间播放曲目、版本或位置发生非预期变更，已拒绝接回以防错接。',
              true,
              undefined,
              {
                reason: postOutputChanged
                  ? 'output_changed_during_detach'
                  : postTrackCleared
                    ? 'track_cleared_during_detach'
                    : postTrackSwitched
                      ? 'track_changed_during_detach'
                      : 'playback_changed_during_detach',
                expectedTrackId: before.track?.trackId ?? null,
                expectedTempUploadId: beforeTempUploadId,
                currentTrackId: afterFinal.track?.trackId ?? null,
                currentTempUploadId: afterFinal.track?.tempUploadId ?? null,
                currentPositionMs: afterFinal.positionMs,
                currentControlRevision: afterFinal.controlRevision,
                currentRelayInstanceId: relayInstanceId,
              },
            );
          }

          return {
            n200Interrupted: true,
            pauseHeadphonesRecommended: false,
            relayPickup: pickupEvidence,
            state: afterFinal,
          };
        }

        if (input.action === 'handoff_to_home') {
          if (input.tempUpload) {
            if (!deps.tempSource || !deps.playTempRelayUrl) {
              throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', '当前输出尚未挂载临时接力音源通道。', false);
            }
            if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
              await deps.queueBridge.detach({ positionMs: before.positionMs, actorDeviceId: input.deviceId });
            }
            releaseActiveTemp();
            startedTrackBinding = null;
            const deviceEpoch = input.deviceEpoch ?? input.tempUpload.deviceEpoch;
            const scope = {
              datasetId: input.datasetId,
              memberId: input.memberId,
              deviceId: input.deviceId,
              deviceEpoch,
            };
            const issued = await deps.tempSource.issueStream({
              scope,
              upload: input.tempUpload,
              ...(deps.assertDeviceStillBound ? { assertValid: () => deps.assertDeviceStillBound!(scope) } : {}),
            });
            const res = await deps.playTempRelayUrl({
              url: issued.url,
              token: issued.token,
              upload: input.tempUpload,
              positionMs: Math.max(0, Math.trunc(input.positionMs ?? 0)),
            });
            if (!res.ok) {
              deps.tempSource.releaseToken(issued.token);
              const readback = (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state;
              throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', res.message ?? '接收端暂时无法读取临时接力音源。', true, undefined, {
                reason: 'temp_relay_dispatch_failed',
                currentPlaybackState: readback.playbackState,
                currentOutputTargetId: readback.outputTargetId,
                currentControlRevision: readback.controlRevision,
              });
            }
            const expectedRawId = `one-temp:${input.tempUpload.uploadId}`;
            const rawExpiresAt =
              typeof input.tempUpload.expiresAtMs === 'number' && Number.isFinite(input.tempUpload.expiresAtMs)
                ? input.tempUpload.expiresAtMs
                : Number.MAX_SAFE_INTEGER;
            activeTemp = {
              token: issued.token,
              track: {
                trackId: null,
                versionId: null,
                contentRevision: null,
                tempUploadId: input.tempUpload.uploadId,
                title: input.tempUpload.title,
                artists: [...input.tempUpload.artists],
                album: input.tempUpload.album,
                durationMs: input.tempUpload.durationMs,
                source: 'temp_one_upload',
              },
              scope,
              expiresAtMs: rawExpiresAt,
              expectedRawId,
              sawCanonicalRawId: false,
            };
            const verifyMapped = await mapStateWithRaw(input.datasetId, input.memberId, signal, {
              skipTempAutoRelease: true,
            });
            const tempRawIdMismatch =
              (verifyMapped.rawTrackId !== null && verifyMapped.rawTrackId !== expectedRawId) ||
              (input.strictControl === true && beforeMapped.rawTrackId !== null && verifyMapped.rawTrackId === null);
            if (!tempRawIdMismatch && verifyMapped.rawTrackId === expectedRawId && activeTemp) {
              activeTemp.sawCanonicalRawId = true;
            }
            const verifyOk =
              !tempRawIdMismatch &&
              verifyMapped.state.available &&
              !verifyMapped.rawSnap?.lastError &&
              verifyMapped.state.playbackState !== 'stopped' &&
              verifyMapped.state.playbackState !== 'unknown' &&
              (input.expectedOutputTargetId === undefined || verifyMapped.state.outputTargetId === input.expectedOutputTargetId) &&
              (input.expectedZoneId === undefined || verifyMapped.state.zoneId === input.expectedZoneId);
            if (!verifyOk) {
              releaseActiveTemp();
              const readback = (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state;
              throw new OneOriginalError(
                503,
                'RELAY_UNAVAILABLE',
                tempRawIdMismatch
                  ? '临时接力投送后播放器未切换到对应临时音源，已回收临时流。'
                  : '投送临时接力音源后接收端状态核验未通过，已回收临时流。',
                true,
                undefined,
                {
                  reason: tempRawIdMismatch ? 'handoff_temp_track_mismatch' : 'handoff_readback_failed',
                  expectedTrackId: expectedRawId,
                  actualTrackId: verifyMapped.rawTrackId,
                  currentPlaybackState: readback.playbackState,
                  currentOutputTargetId: readback.outputTargetId,
                  currentZoneId: readback.zoneId,
                  currentControlRevision: readback.controlRevision,
                  lastError: verifyMapped.rawSnap?.lastError ?? null,
                },
              );
            }
            assertCallerBound();
            claimOwnership();
            revSeq += 1;
            return {
              n200Interrupted: true,
              pauseHeadphonesRecommended: true,
              relayPickup: null,
              state: (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state,
            };
          }

          // Explicit shared-queue handoff (`followSharedQueue: true` or explicit `queueEntryId`)
          if (input.followSharedQueue === true || input.queueEntryId !== undefined) {
            if (!deps.queueBridge) {
              throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', '当前输出尚未挂载共享长队列续播桥接。', false);
            }
            releaseActiveTemp();
            startedTrackBinding = null;
            const attached = await deps.queueBridge.attachAndPlay({
              datasetId: input.datasetId,
              memberId: input.memberId,
              ...(input.queueEntryId !== undefined ? { entryId: input.queueEntryId } : {}),
              ...(input.positionMs !== undefined ? { positionMs: input.positionMs } : {}),
              ...(input.expectedQueueRevision ? { expectedQueueRevision: input.expectedQueueRevision } : {}),
              ...(input.expectedEntriesRevision ? { expectedEntriesRevision: input.expectedEntriesRevision } : {}),
              ...(input.targetTrackId ? { expectedTrackId: input.targetTrackId } : {}),
              ...(input.targetVersionId ? { expectedVersionId: input.targetVersionId } : {}),
              ...(input.targetContentRevision ? { expectedContentRevision: input.targetContentRevision } : {}),
              actorDeviceId: input.deviceId,
            });
            if (!attached.ok) {
              if (attached.reason === 'queue_revision_conflict' || attached.reason === 'entries_revision_conflict') {
                throw new OneOriginalError(409, 'QUEUE_REVISION_CONFLICT', attached.message ?? '共享队列已变更，请刷新后再投送。', true, undefined, {
                  reason: attached.reason,
                  currentQueueRevision: attached.currentQueueRevision ?? null,
                  currentEntriesRevision: attached.currentEntriesRevision ?? null,
                  currentRoundId: attached.currentRoundId ?? null,
                });
              }
              if (attached.reason === 'entry_version_mismatch') {
                throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', attached.message ?? '共享队列曲位版本不一致，已拒绝误投。', false, undefined, {
                  reason: 'queue_entry_version_mismatch',
                  currentEntriesRevision: attached.status.entriesRevision,
                });
              }
              if (attached.reason === 'entry_not_found') {
                throw new OneOriginalError(404, 'NOT_FOUND', attached.message ?? '指定的共享队列曲位不存在。');
              }
              throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', attached.message ?? '无法启动共享长队列续播。', true);
            }
            const verifyMapped = await mapStateWithRaw(input.datasetId, input.memberId, signal);
            if (!verifyMapped.state.available || verifyMapped.rawSnap?.lastError) {
              await deps.queueBridge.detach({ actorDeviceId: input.deviceId }).catch(() => undefined);
              throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', '共享队列投送后接收端状态核验未通过。', true, undefined, {
                reason: 'handoff_readback_failed',
                currentPlaybackState: verifyMapped.state.playbackState,
                currentOutputTargetId: verifyMapped.state.outputTargetId,
                currentControlRevision: verifyMapped.state.controlRevision,
                lastError: verifyMapped.rawSnap?.lastError ?? null,
              });
            }
            if (attached.entry && verifyMapped.rawTrackId) {
              startedTrackBinding = {
                rawTrackIds: new Set([verifyMapped.rawTrackId, attached.entry.trackId]),
                trackId: attached.entry.trackId,
                versionId: attached.entry.versionId,
                contentRevision: attached.entry.contentRevision,
                assetId: null,
                fileRevision: null,
                durationMs: attached.entry.durationMs,
                zoneId: verifyMapped.state.zoneId,
                snapQueueIndex: verifyMapped.snapQueueIndex,
                streamGeneration: verifyMapped.rawSnap?.stream?.generation ?? null,
              };
            }
            assertCallerBound();
            claimOwnership();
            revSeq += 1;
            return {
              n200Interrupted: true,
              pauseHeadphonesRecommended: true,
              relayPickup: null,
              state: (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state,
            };
          }

          if (!input.resolvedTrack) {
            throw new OneOriginalError(400, 'INVALID_REQUEST', 'handoff_to_home 需要有效的目标曲目。');
          }
          if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
            await deps.queueBridge.detach({ positionMs: before.positionMs, actorDeviceId: input.deviceId });
          }
          releaseActiveTemp();
          startedTrackBinding = null;
          if (input.resolvedTrack.source === 'local' && input.resolvedTrack.localTrackUuid) {
            const res = await deps.playLocalTrack(input.resolvedTrack.localTrackUuid);
            if (!res.ok) {
              const readback = (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state;
              throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', res.message, true, undefined, {
                reason: 'handoff_dispatch_failed',
                currentPlaybackState: readback.playbackState,
                currentOutputTargetId: readback.outputTargetId,
                currentControlRevision: readback.controlRevision,
              });
            }
          } else {
            await deps.playNeteaseTrack(input.resolvedTrack.sourceItemId);
          }
          let seekFailed = false;
          if (input.positionMs !== undefined && input.positionMs > 0) {
            try {
              await deps.seek(input.positionMs);
            } catch {
              seekFailed = true;
            }
          }
          const verifyMapped = await mapStateWithRaw(input.datasetId, input.memberId, signal);
          const verifyState = verifyMapped.state;
          const outputMatch =
            (input.expectedOutputTargetId === undefined || verifyState.outputTargetId === input.expectedOutputTargetId) &&
            (input.expectedZoneId === undefined || verifyState.zoneId === input.expectedZoneId);
          const trackMatch = matchesExpectedHandoffTrack(
            verifyState.track,
            verifyMapped.rawTrackId,
            input.resolvedTrack,
            verifyState.trackIdentityVerified,
          );
          if (trackMatch.versionMismatch) {
            throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '投送后回读到的曲目版本与目标不一致。', false, undefined, {
              reason: 'handoff_version_mismatch',
              currentTrackId: verifyState.track?.trackId ?? null,
              currentVersionId: verifyState.track?.versionId ?? null,
              currentContentRevision: verifyState.track?.contentRevision ?? null,
              currentControlRevision: verifyState.controlRevision,
            });
          }
          if (
            !verifyState.available ||
            Boolean(verifyMapped.rawSnap?.lastError) ||
            !outputMatch ||
            verifyState.playbackState === 'stopped' ||
            verifyState.playbackState === 'unknown' ||
            ((verifyState.track !== null || verifyMapped.rawTrackId !== null) && !trackMatch.ok) ||
            (input.strictControl === true && seekFailed)
          ) {
            throw new OneOriginalError(503, 'RELAY_UNAVAILABLE', '投送到家用输出后回读状态核验未通过，请确认目标输出与播放状态。', true, undefined, {
              reason: seekFailed ? 'handoff_seek_failed' : !trackMatch.ok ? 'handoff_track_mismatch' : 'handoff_readback_failed',
              currentPlaybackState: verifyState.playbackState,
              currentOutputTargetId: verifyState.outputTargetId,
              currentZoneId: verifyState.zoneId,
              currentTrackId: verifyState.track?.trackId ?? null,
              currentPositionMs: verifyState.positionMs,
              currentControlRevision: verifyState.controlRevision,
              lastError: verifyMapped.rawSnap?.lastError ?? null,
            });
          }
          const rawIds = new Set<string>([input.resolvedTrack.trackId, input.resolvedTrack.sourceItemId]);
          if (input.resolvedTrack.localTrackUuid) rawIds.add(input.resolvedTrack.localTrackUuid);
          if (verifyMapped.rawTrackId) rawIds.add(verifyMapped.rawTrackId);
          startedTrackBinding = {
            rawTrackIds: rawIds,
            trackId: input.resolvedTrack.trackId,
            versionId: input.resolvedTrack.versionId,
            contentRevision: input.resolvedTrack.contentRevision,
            assetId: input.resolvedTrack.assetId,
            fileRevision: input.resolvedTrack.fileRevision,
            durationMs: input.resolvedTrack.durationMs,
            zoneId: verifyState.zoneId,
            snapQueueIndex: verifyMapped.snapQueueIndex,
            streamGeneration: verifyMapped.rawSnap?.stream?.generation ?? null,
          };
          assertCallerBound();
          claimOwnership();
          revSeq += 1;
          return {
            n200Interrupted: true,
            pauseHeadphonesRecommended: true,
            relayPickup: null,
            state: (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state,
          };
        }

        if (input.action === 'play') await deps.resume();
        else if (input.action === 'pause') {
          // Plain `pause` MUST preserve active temp upload stream & identity so the user can resume cleanly!
          // (If playback externally switched or stopped, `mapStateWithRaw` auto-reconciles and releases.)
          await deps.pause();
          const afterPause = (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state;
          if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
            deps.queueBridge.syncProgressNow(afterPause.positionMs, input.deviceId);
          }
        } else if (input.action === 'next') {
          releaseActiveTemp();
          startedTrackBinding = null;
          if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
            await deps.queueBridge.advance('next', { reason: 'manual', actorDeviceId: input.deviceId });
          } else {
            await deps.next();
          }
        } else if (input.action === 'previous') {
          releaseActiveTemp();
          startedTrackBinding = null;
          if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
            await deps.queueBridge.advance('previous', { reason: 'manual', actorDeviceId: input.deviceId });
          } else {
            await deps.previous();
          }
        } else if (input.action === 'restart_track') {
          await deps.seek(0);
          if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
            deps.queueBridge.syncProgressNow(0, input.deviceId);
          }
        } else if (input.action === 'seek') {
          if (input.positionMs === undefined) throw new OneOriginalError(400, 'INVALID_REQUEST', 'seek 必须提供 positionMs。');
          await deps.seek(input.positionMs);
          if (deps.queueBridge?.isAttachedFor(input.datasetId, input.memberId)) {
            deps.queueBridge.syncProgressNow(input.positionMs, input.deviceId);
          }
        }

        assertCallerBound();
        claimOwnership();
        revSeq += 1;
        const after = (await mapStateWithRaw(input.datasetId, input.memberId, signal)).state;
        return {
          n200Interrupted: input.action !== 'play' && input.action !== 'seek',
          pauseHeadphonesRecommended: input.action !== 'pause',
          relayPickup: null,
          state: after,
        };
      });
    },

    async getLyrics(input, signal) {
      if (!input.trackId || !deps.lyrics) {
        return { trackId: input.trackId, versionId: input.versionId, available: false, synced: false, lines: [], plainText: null };
      }
      let lookupIds: string[] = [input.trackId];
      let resolvedVersionId = input.versionId;
      if (deps.resolvePlaybackTrack) {
        const resolved = await deps
          .resolvePlaybackTrack({ datasetId: input.datasetId, rawTrackId: input.trackId }, signal)
          .catch(() => null);
        if (resolved) {
          if (input.versionId && resolved.versionId !== input.versionId) {
            return { trackId: input.trackId, versionId: input.versionId, available: false, synced: false, lines: [], plainText: null };
          }
          resolvedVersionId = resolved.versionId;
          const primaryLookup = resolved.source === 'local' ? resolved.localTrackUuid : resolved.sourceItemId;
          if (primaryLookup && primaryLookup !== input.trackId) {
            lookupIds = [primaryLookup, input.trackId];
          }
        }
      }
      let snap: LyricsSnapshot | null = null;
      for (const id of lookupIds) {
        const candidate = await deps.lyrics(id).catch(() => null);
        if (candidate && candidate.status === 'ready' && candidate.lines.length > 0) {
          snap = candidate;
          break;
        }
      }
      if (!snap || snap.status !== 'ready' || snap.lines.length === 0) {
        return { trackId: input.trackId, versionId: resolvedVersionId, available: false, synced: false, lines: [], plainText: null };
      }
      const lines = snap.lines.map((l) => ({ timeMs: Math.max(0, Math.trunc(l.startMs)), text: l.text }));
      return {
        trackId: input.trackId,
        versionId: resolvedVersionId,
        available: true,
        synced: snap.timingSource !== 'static',
        lines,
        plainText: lines.map((l) => l.text).join('\n'),
      };
    },

    async getEnvelope(input, signal) {
      if (!input.trackId) {
        return {
          trackId: null,
          versionId: null,
          available: false,
          unavailableReason: 'relay_idle',
          revision: null,
          stepMs: 100,
          durationMs: null,
          fromMs: input.fromMs,
          nextFromMs: null,
          outputPoint: 'unknown',
          frames: [],
        };
      }
      if (deps.envelopeService && deps.resolveEnvelopeTrack) {
        const desc = await deps.resolveEnvelopeTrack(input.datasetId, input.trackId, signal).catch(() => null);
        if (
          desc &&
          (!input.versionId || input.versionId === desc.versionId) &&
          (!input.contentRevision || input.contentRevision === desc.contentRevision)
        ) {
          const cached = deps.envelopeService.lookupCached(desc);
          if (cached) {
            const filtered = cached.frames.filter((f) => f.timeMs >= input.fromMs);
            const sliced = filtered.slice(0, input.limit);
            const nextFromMs = filtered.length > sliced.length ? filtered[sliced.length]!.timeMs : null;
            return {
              trackId: input.trackId,
              versionId: desc.versionId,
              available: true,
              unavailableReason: null,
              revision: cached.revision,
              stepMs: cached.stepMs,
              durationMs: cached.durationMs,
              fromMs: input.fromMs,
              nextFromMs,
              outputPoint: cached.outputPoint,
              frames: sliced,
            };
          }
          // On-demand single-track enqueue (yields to active playback, NEVER scans library).
          // Immediately return honest `available: false` so 706 needles stay still until real data is ready.
          deps.envelopeService.enqueue(desc);
        }
      }
      return {
        trackId: input.trackId,
        versionId: input.versionId,
        available: false,
        unavailableReason: 'not_computed',
        revision: null,
        stepMs: 100,
        durationMs: null,
        fromMs: input.fromMs,
        nextFromMs: null,
        outputPoint: 'unknown',
        frames: [],
      };
    },

    onDeviceRevoked(datasetId, deviceId, revokedEpoch) {
      if (activeControllerDeviceId === deviceId) {
        activeControllerDeviceId = null;
        activeControllerKind = 'mac';
        activeControllerScope = null;
        controlLeaseEpoch += 1;
        revSeq += 1;
      }
      if (deps.tempSource) {
        const dropped = deps.tempSource.invalidateDevice(datasetId, deviceId, revokedEpoch);
        if (dropped > 0) {
          activeTemp = null;
        }
      } else if (activeTemp && activeTemp.scope.datasetId === datasetId && activeTemp.scope.deviceId === deviceId && activeTemp.scope.deviceEpoch <= revokedEpoch) {
        activeTemp = null;
      }
    },

    onTempUploadDeleted(uploadId) {
      if (deps.tempSource) {
        const dropped = deps.tempSource.releaseUpload(uploadId);
        if (dropped > 0) {
          activeTemp = null;
        }
      } else if (activeTemp?.track.tempUploadId === uploadId) {
        activeTemp = null;
      }
    },
  };
}

export function isBatch3MobileOneRequest(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return (
      pathname === RELAY_STATE_PATH ||
      pathname === RELAY_LYRICS_PATH ||
      pathname === RELAY_ENVELOPE_PATH ||
      pathname === TAPE_SESSIONS_PATH ||
      pathname === TAPE_PLAYLISTS_PATH ||
      TAPE_PLAYLIST_ID_RE.test(pathname) ||
      TRACK_ENVELOPE_RE.test(pathname)
    );
  }
  if (method === 'POST') {
    return (
      pathname === RELAY_CONTROL_PATH ||
      pathname === RELAY_TEMP_UPLOAD_PATH ||
      pathname === RELAY_TEMP_UPLOAD_SESSIONS_PATH ||
      RELAY_TEMP_UPLOAD_SESSION_COMMIT_RE.test(pathname) ||
      pathname === TAPE_SESSIONS_PATH ||
      pathname === TAPE_PLAYLISTS_PATH
    );
  }
  if (method === 'PATCH') {
    return TAPE_PLAYLIST_ID_RE.test(pathname);
  }
  if (method === 'PUT') {
    return RELAY_TEMP_UPLOAD_SESSION_CHUNK_RE.test(pathname);
  }
  if (method === 'DELETE') {
    return (
      RELAY_TEMP_UPLOAD_ID_RE.test(pathname) ||
      RELAY_TEMP_UPLOAD_SESSION_ID_RE.test(pathname) ||
      TAPE_SESSION_ID_RE.test(pathname)
    );
  }
  return false;
}

export interface Batch3DispatchContext {
  readonly method: string;
  readonly path: string;
  readonly query: Map<string, string>;
  readonly headers: MobileHeaderPairs;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
  readonly datasetId: string;
  readonly boundMemberId: string;
  readonly memberScope: string;
  readonly callerScope: OneDeviceScope;
  readonly clientKind: 'mousa_one' | 'ios' | 'mac';
  readonly store: OneSyncStore;
  readonly port: MobileOnePort;
  readonly relayPort?: MobileOneRelayPort;
  readonly inFlightRelayControlOps?: InFlightRelayControlOpsMap;
  readonly beforeSend: () => Promise<void>;
  readonly requireIdempotencyKey: (headers: MobileHeaderPairs) => string;
  readonly encodeJson: (
    status: number,
    value: unknown,
    extraHeaders?: MobileHeaderPairs,
    beforeSend?: () => Promise<void>,
  ) => Extract<MobileOneBackendReply, { kind: 'json' }>;
  readonly encodeError: (
    status: number,
    code: MobileOneErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      retryAfterMs?: number;
      detail?: Record<string, string | number | boolean | null>;
      extraHeaders?: MobileHeaderPairs;
    },
  ) => Extract<MobileOneBackendReply, { kind: 'json' }>;
}

function makeUnavailableRelayState(
  datasetId: string,
  memberScope: string,
  preservedHeadphoneResume: MobileOneRelayStateResponse['preservedHeadphoneResume'],
): MobileOneRelayStateResponse {
  return {
    contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
    datasetId,
    memberScope,
    available: false,
    unavailableReason: 'no_home_output',
    outputKind: 'none',
    outputTargetId: null,
    outputBindingStatus: 'none',
    zoneId: null,
    zoneName: null,
    playbackState: 'unknown',
    relayInstanceId: 'ri:none',
    controlRevision: 'rc:0:none',
    trackGeneration: null,
    trackIdentityVerified: false,
    pickupEligible: false,
    pickupIneligibleReason: 'output_unavailable',
    activeControllerDeviceId: null,
    activeControllerKind: null,
    volumeControl: false,
    volumePolicy: 'ls28_manual_only',
    track: null,
    positionMs: 0,
    durationMs: null,
    positionSource: 'unknown',
    positionVerified: false,
    positionObservedAtMs: null,
    observedAtMs: Date.now(),
    queueRevision: null,
    entriesRevision: null,
    queueEntryId: null,
    endOfQueuePolicy: 'stop_no_autoplay',
    hasLyrics: false,
    envelopeAvailable: false,
    envelopeId: null,
    preservedHeadphoneResume,
  };
}

function toRelayStateResponse(
  datasetId: string,
  memberScope: string,
  raw: MobileOneRelayPortState,
  preservedHeadphoneResume: MobileOneRelayStateResponse['preservedHeadphoneResume'],
): MobileOneRelayStateResponse {
  return {
    contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
    datasetId,
    memberScope,
    available: raw.available,
    unavailableReason: raw.unavailableReason,
    outputKind: raw.outputKind,
    outputTargetId: raw.outputTargetId,
    outputBindingStatus: raw.outputBindingStatus,
    zoneId: raw.zoneId,
    zoneName: raw.zoneName,
    playbackState: raw.playbackState,
    relayInstanceId: raw.relayInstanceId,
    controlRevision: raw.controlRevision,
    trackGeneration: raw.trackGeneration,
    trackIdentityVerified: raw.trackIdentityVerified,
    pickupEligible: raw.pickupEligible,
    pickupIneligibleReason: raw.pickupIneligibleReason,
    activeControllerDeviceId: raw.activeControllerDeviceId,
    activeControllerKind: raw.activeControllerKind,
    // Strictly enforced: Mousa One NEVER controls LS28 home volume.
    volumeControl: false,
    volumePolicy: 'ls28_manual_only',
    track: raw.track,
    positionMs: raw.positionMs,
    durationMs: raw.durationMs,
    positionSource: raw.positionSource,
    positionVerified: raw.positionVerified,
    positionObservedAtMs: raw.positionObservedAtMs,
    observedAtMs: raw.observedAtMs,
    queueRevision: raw.queueRevision,
    entriesRevision: raw.entriesRevision,
    queueEntryId: raw.queueEntryId,
    endOfQueuePolicy: 'stop_no_autoplay',
    hasLyrics: raw.hasLyrics,
    envelopeAvailable: raw.envelopeAvailable,
    envelopeId: raw.envelopeId,
    preservedHeadphoneResume,
  };
}

function parseEnvelopeQuery(query: Map<string, string>): { ok: true; fromMs: number; limit: number } | { ok: false; message: string } {
  const rawFrom = query.get('fromMs');
  const fromMs = rawFrom === undefined ? 0 : Number(rawFrom);
  if (!Number.isSafeInteger(fromMs) || fromMs < 0) {
    return { ok: false, message: 'fromMs 必须为非负整数。' };
  }
  const rawLimit = query.get('limit');
  const limit = rawLimit === undefined ? 600 : Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxEnvelopeFramesPerPage) {
    return { ok: false, message: `limit 必须在 1..${MOBILE_ONE_LIMITS.maxEnvelopeFramesPerPage} 之间。` };
  }
  return { ok: true, fromMs, limit };
}

export async function dispatchBatch3OneRoute(ctx: Batch3DispatchContext): Promise<MobileOneBackendReply | null> {
  const {
    method,
    path: pathname,
    query: q,
    headers,
    body,
    signal,
    datasetId,
    boundMemberId,
    memberScope,
    callerScope,
    clientKind,
    store,
    port,
    relayPort,
    inFlightRelayControlOps,
    beforeSend,
    requireIdempotencyKey,
    encodeJson,
    encodeError,
  } = ctx;

  // 21. GET /mobile/v1/one/relay/state (MO-06)
  if (method === 'GET' && pathname === RELAY_STATE_PATH) {
    const bookmark = store.getRelayBookmark(callerScope);
    if (!relayPort) {
      return encodeJson(200, makeUnavailableRelayState(datasetId, memberScope, bookmark), [], beforeSend);
    }
    const raw = await relayPort.getState({ datasetId, memberId: boundMemberId, deviceId: callerScope.deviceId }, signal);
    return encodeJson(200, toRelayStateResponse(datasetId, memberScope, raw, bookmark), [], beforeSend);
  }

  // 22. POST /mobile/v1/one/relay/control (MO-06 — zero home volume!)
  if (method === 'POST' && pathname === RELAY_CONTROL_PATH) {
    const parsed = parseMobileJson(body, MOBILE_CODEC_LIMITS, 'request');
    if (parsed.ok && isMobileOneRelayVolumeAttempt(parsed.value)) {
      return encodeError(403, 'HOME_VOLUME_FORBIDDEN', 'Mousa One 严禁调节家用系统音量，请使用 LS28 独立遥控器控制音量。', {
        detail: { volumePolicy: 'ls28_manual_only' },
      });
    }
    if (!parsed.ok || !isMobileOneRelayControlRequest(parsed.value)) {
      return encodeError(400, 'INVALID_REQUEST', '家用接力控制请求参数无效。');
    }
    const opKey = requireIdempotencyKey(headers);
    const req = parsed.value;
    const reqHash = onePayloadHash(['relay.control', req]);
    const priorOp = store.getOperationReceipt(callerScope, `relay.ctrl:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的家用控制请求。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }

    if (!relayPort) {
      return encodeError(503, 'RELAY_UNAVAILABLE', '家用播放输出当前不可用。', { retryable: true });
    }

    // Coalesce concurrent retries sharing the exact same Idempotency-Key so a single command NEVER executes twice!
    const flightKey = `${datasetId}|${boundMemberId}|${callerScope.deviceId}|${callerScope.deviceEpoch}|${opKey}`;
    const existingFlight = inFlightRelayControlOps?.get(flightKey);
    if (existingFlight) {
      if (existingFlight.reqHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的家用控制请求。');
      }
      const coalesced = await existingFlight.promise;
      return encodeJson(coalesced.statusCode, { ...coalesced.response, replayed: true }, [], beforeSend);
    }

    const workPromise = (async (): Promise<{ statusCode: number; response: MobileOneRelayControlResponse }> => {
      const execSignal = new AbortController().signal;
      await beforeSend();

      let resolvedTrack: MobileOneCatalogTrackRecord | null = null;
      let tempUpload: OneTempUploadRecord | null = null;
      const isSharedQueueHandoff =
        req.action === 'handoff_to_home' && (req.followSharedQueue === true || req.queueEntryId !== undefined);
      if (req.action === 'handoff_to_home') {
        if (req.target?.tempUploadId) {
          tempUpload = store.getTempUpload(callerScope, req.target.tempUploadId);
          if (!tempUpload) {
            throw new OneOriginalError(404, 'RELAY_UPLOAD_NOT_FOUND', '指定的临时接力上传文件不存在、已过期或不属于当前成员设备。');
          }
        } else if (isSharedQueueHandoff) {
          // Explicit shared-queue handoff: `req.target` acts as optional strict identity assertions for the queue entry!
        } else if (req.target?.trackId) {
          const found = await port.findTracksByIds(datasetId, [req.target.trackId], execSignal);
          const track = found[0];
          if (!track) {
            throw new OneOriginalError(404, 'NOT_FOUND', '指定的家用接力曲目不存在。');
          }
          if (req.target.versionId && track.versionId !== req.target.versionId) {
            throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '接力曲目版本与当前曲库不一致。');
          }
          if (req.target.contentRevision && track.contentRevision !== req.target.contentRevision) {
            throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '接力曲目内容修订已变化。');
          }
          resolvedTrack = track;
        } else {
          throw new OneOriginalError(400, 'INVALID_REQUEST', 'handoff_to_home 必须提供 target.trackId、target.tempUploadId 或 followSharedQueue: true。');
        }
      }

      const result = await relayPort.executeControl(
        {
          datasetId,
          memberId: boundMemberId,
          deviceId: callerScope.deviceId,
          deviceEpoch: callerScope.deviceEpoch,
          clientKind,
          action: req.action,
          ...(req.expectedControlRevision !== undefined ? { expectedControlRevision: req.expectedControlRevision } : {}),
          ...(req.expectedRelayInstanceId !== undefined ? { expectedRelayInstanceId: req.expectedRelayInstanceId } : {}),
          ...(req.expectedOutputTargetId !== undefined ? { expectedOutputTargetId: req.expectedOutputTargetId } : {}),
          ...(req.expectedZoneId !== undefined ? { expectedZoneId: req.expectedZoneId } : {}),
          ...(req.expectedTrackId !== undefined ? { expectedTrackId: req.expectedTrackId } : {}),
          ...(req.expectedVersionId !== undefined ? { expectedVersionId: req.expectedVersionId } : {}),
          ...(req.expectedContentRevision !== undefined ? { expectedContentRevision: req.expectedContentRevision } : {}),
          ...(req.expectedTempUploadId !== undefined ? { expectedTempUploadId: req.expectedTempUploadId } : {}),
          ...(req.expectedQueueEntryId !== undefined ? { expectedQueueEntryId: req.expectedQueueEntryId } : {}),
          ...(req.expectedQueueRevision !== undefined ? { expectedQueueRevision: req.expectedQueueRevision } : {}),
          ...(req.expectedEntriesRevision !== undefined ? { expectedEntriesRevision: req.expectedEntriesRevision } : {}),
          ...(req.expectedTrackGeneration !== undefined ? { expectedTrackGeneration: req.expectedTrackGeneration } : {}),
          ...(req.strictControl !== undefined ? { strictControl: req.strictControl } : {}),
          ...(req.positionMs !== undefined ? { positionMs: req.positionMs } : {}),
          ...(req.followSharedQueue !== undefined ? { followSharedQueue: req.followSharedQueue } : {}),
          ...(req.queueEntryId !== undefined ? { queueEntryId: req.queueEntryId } : {}),
          ...(req.target?.trackId !== undefined ? { targetTrackId: req.target.trackId } : {}),
          ...(req.target?.versionId !== undefined ? { targetVersionId: req.target.versionId } : {}),
          ...(req.target?.contentRevision !== undefined ? { targetContentRevision: req.target.contentRevision } : {}),
          resolvedTrack,
          tempUpload,
        },
        execSignal,
      );

      // Save caller headphone breakpoint ONLY AFTER control succeeds — rejected/failed controls NEVER pollute bookmark!
      if (req.headphoneBookmark && (req.action === 'takeover_remote' || req.action === 'handoff_to_home')) {
        store.saveRelayBookmark(callerScope, {
          trackId: req.headphoneBookmark.trackId,
          versionId: req.headphoneBookmark.versionId,
          contentRevision: req.headphoneBookmark.contentRevision,
          title: req.headphoneBookmark.title ?? null,
          positionMs: req.headphoneBookmark.positionMs,
          nowMs: Date.now(),
        });
      }

      const preservedBookmark = store.getRelayBookmark(callerScope);
      const state = toRelayStateResponse(datasetId, memberScope, result.state, preservedBookmark);
      const response: MobileOneRelayControlResponse = {
        contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
        datasetId,
        memberScope,
        operationId: opKey,
        replayed: false,
        action: req.action,
        n200Interrupted: result.n200Interrupted,
        pauseHeadphonesRecommended: result.pauseHeadphonesRecommended,
        relayPickup: result.relayPickup,
        preservedHeadphoneResume: preservedBookmark,
        state,
      };
      store.saveOperationReceipt(callerScope, `relay.ctrl:${opKey}`, reqHash, 200, response);
      return { statusCode: 200, response };
    })();

    inFlightRelayControlOps?.set(flightKey, { reqHash, promise: workPromise });
    try {
      const done = await workPromise;
      return encodeJson(done.statusCode, done.response, [], beforeSend);
    } finally {
      if (inFlightRelayControlOps?.get(flightKey)?.promise === workPromise) {
        inFlightRelayControlOps.delete(flightKey);
      }
    }
  }

  // 23. POST /mobile/v1/one/relay/temp-upload (MO-06 — One-exclusive temporary audio upload, NEVER enters formal library)
  if (method === 'POST' && pathname === RELAY_TEMP_UPLOAD_PATH) {
    const opKey = requireIdempotencyKey(headers);
    if (body.byteLength > MOBILE_ONE_TEMP_UPLOAD_JSON_MAX_BYTES) {
      return encodeError(413, 'RELAY_UPLOAD_TOO_LARGE', '临时接力音频超出 4 MiB 单次上传上限。');
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '临时上传请求不是合法 UTF-8 JSON。');
    }
    if (!isMobileOneRelayTempUploadRequest(rawJson)) {
      return encodeError(400, 'INVALID_REQUEST', '临时接力上传请求参数无效。');
    }
    const req = rawJson;
    if (req.byteSize > MOBILE_ONE_LIMITS.maxRelayTempUploadBytes) {
      return encodeError(413, 'RELAY_UPLOAD_TOO_LARGE', '临时接力音频字节数超出 4 MiB 上限。');
    }

    const reqHash = onePayloadHash([
      'relay.temp_upload',
      req.title,
      req.artists,
      req.album ?? '',
      req.container,
      req.durationMs,
      req.sha256.toLowerCase(),
      req.byteSize,
    ]);
    const priorOp = store.getOperationReceipt(callerScope, `relay.upload:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的临时接力上传内容。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }

    const decoded = Buffer.from(req.dataBase64, 'base64');
    if (decoded.byteLength > MOBILE_ONE_LIMITS.maxRelayTempUploadBytes) {
      return encodeError(413, 'RELAY_UPLOAD_TOO_LARGE', '解码后的临时音频超出 4 MiB 上限。');
    }
    if (decoded.byteLength !== req.byteSize) {
      return encodeError(400, 'RECEIPT_VERIFICATION_FAILED', '临时音频实际字节数与声明的 byteSize 不一致。');
    }
    const actualSha = createHash('sha256').update(decoded).digest('hex');
    if (actualSha !== req.sha256.toLowerCase()) {
      return encodeError(400, 'RECEIPT_VERIFICATION_FAILED', '临时音频 SHA-256 校验失败。');
    }

    const saved = store.saveTempUpload(callerScope, {
      title: req.title.trim(),
      artists: [...req.artists],
      album: req.album?.trim() ?? '',
      container: req.container,
      durationMs: req.durationMs,
      sha256: actualSha,
      bytes: decoded,
    });

    const response: MobileOneRelayTempUploadResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      deviceId: callerScope.deviceId,
      operationId: opKey,
      replayed: false,
      uploadId: saved.uploadId,
      sha256: saved.sha256,
      byteSize: saved.byteSize,
      container: saved.container,
      expiresAtMs: saved.expiresAtMs,
    };
    store.saveOperationReceipt(callerScope, `relay.upload:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  // 23b. POST /mobile/v1/one/relay/temp-upload/sessions (C14 chunked lossless temp upload <= 256 MiB, zero transcode)
  if (method === 'POST' && pathname === RELAY_TEMP_UPLOAD_SESSIONS_PATH) {
    const opKey = requireIdempotencyKey(headers);
    const parsed = parseMobileJson(body, MOBILE_CODEC_LIMITS, 'request');
    if (!parsed.ok || !isMobileOneRelayTempUploadSessionCreateRequest(parsed.value)) {
      return encodeError(400, 'INVALID_REQUEST', '流式分片临时上传会话参数无效或超出 256 MiB 上限。');
    }
    const req = parsed.value;
    const reqHash = onePayloadHash([
      'relay.temp_upload_session.create',
      req.title,
      req.artists,
      req.album ?? '',
      req.container,
      req.durationMs,
      req.sha256.toLowerCase(),
      req.byteSize,
    ]);
    const priorOp = store.getOperationReceipt(callerScope, `relay.upsess:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的临时上传会话请求。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }

    const created = store.createTempUploadSession(callerScope, {
      title: req.title.trim(),
      artists: [...req.artists],
      album: req.album?.trim() ?? '',
      container: req.container,
      durationMs: req.durationMs,
      sha256: req.sha256.toLowerCase(),
      byteSize: req.byteSize,
    });
    const response: MobileOneRelayTempUploadSessionCreateResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      deviceId: callerScope.deviceId,
      operationId: opKey,
      replayed: false,
      sessionId: created.sessionId,
      container: created.container,
      sha256: created.sha256,
      byteSize: created.byteSize,
      chunkMaxBytes: MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes,
      receivedBytes: created.receivedBytes,
      expiresAtMs: created.expiresAtMs,
    };
    store.saveOperationReceipt(callerScope, `relay.upsess:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  // 23c. PUT /mobile/v1/one/relay/temp-upload/sessions/:sessionId/chunk (raw binary <= 1 MiB)
  const tempChunkMatch = method === 'PUT' ? RELAY_TEMP_UPLOAD_SESSION_CHUNK_RE.exec(pathname) : null;
  if (tempChunkMatch) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(tempChunkMatch[1]!);
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '无效的临时上传会话 ID 编码。');
    }
    const headerVal = (name: string): string | undefined => {
      const low = name.toLowerCase();
      for (const [k, v] of headers) {
        if (k.toLowerCase() === low) return v;
      }
      return undefined;
    };
    const rawOffset = headerVal(MOBILE_ONE_HEADERS.chunkOffset) ?? q.get('offset');
    const offset = rawOffset !== undefined ? Number(rawOffset) : Number.NaN;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return encodeError(400, 'INVALID_REQUEST', '必须通过 X-Mousa-Chunk-Offset 或 offset 提供非负整数分片偏移量。');
    }
    const rawChunkSha = headerVal(MOBILE_ONE_HEADERS.chunkSha256);
    if (rawChunkSha !== undefined && !isMobileOneSha256(rawChunkSha.toLowerCase())) {
      return encodeError(400, 'INVALID_REQUEST', 'X-Mousa-Chunk-Sha256 必须为 64 位小写十六进制 SHA-256。');
    }
    if (body.byteLength === 0 || body.byteLength > MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes) {
      return encodeError(400, 'INVALID_REQUEST', `单个分片长度必须在 1..${MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes} 字节之间。`);
    }
    const updated = store.appendTempUploadChunk(callerScope, {
      sessionId,
      offset,
      chunk: Buffer.from(body.buffer, body.byteOffset, body.byteLength),
      ...(rawChunkSha ? { expectedChunkSha256: rawChunkSha.toLowerCase() } : {}),
    });
    const response: MobileOneRelayTempUploadChunkResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      deviceId: callerScope.deviceId,
      sessionId: updated.sessionId,
      receivedBytes: updated.receivedBytes,
      byteSize: updated.byteSize,
      remainingBytes: updated.remainingBytes,
      expiresAtMs: updated.expiresAtMs,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 23d. POST /mobile/v1/one/relay/temp-upload/sessions/:sessionId/commit (streaming disk SHA-256 verify + atomic promote)
  const tempCommitMatch = method === 'POST' ? RELAY_TEMP_UPLOAD_SESSION_COMMIT_RE.exec(pathname) : null;
  if (tempCommitMatch) {
    const opKey = requireIdempotencyKey(headers);
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(tempCommitMatch[1]!);
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '无效的临时上传会话 ID 编码。');
    }
    const reqHash = onePayloadHash(['relay.temp_upload_session.commit', sessionId]);
    const priorOp = store.getOperationReceipt(callerScope, `relay.upcommit:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的临时上传提交请求。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }
    const saved = await store.commitTempUploadSession(callerScope, sessionId);
    const response: MobileOneRelayTempUploadResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      deviceId: callerScope.deviceId,
      operationId: opKey,
      replayed: false,
      uploadId: saved.uploadId,
      sha256: saved.sha256,
      byteSize: saved.byteSize,
      container: saved.container,
      expiresAtMs: saved.expiresAtMs,
    };
    store.saveOperationReceipt(callerScope, `relay.upcommit:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  // 23e. DELETE /mobile/v1/one/relay/temp-upload/sessions/:sessionId (abort staging session & delete .part)
  const tempSessDelMatch = method === 'DELETE' ? RELAY_TEMP_UPLOAD_SESSION_ID_RE.exec(pathname) : null;
  if (tempSessDelMatch) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(tempSessDelMatch[1]!);
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '无效的临时上传会话 ID 编码。');
    }
    const aborted = store.abortTempUploadSession(callerScope, sessionId);
    if (!aborted) {
      return encodeError(404, 'RELAY_UPLOAD_NOT_FOUND', '临时上传会话不存在、已提交或不属于当前成员设备。');
    }
    const response: MobileOneRelayTempUploadSessionAbortResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      sessionId,
      aborted: true,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 24. DELETE /mobile/v1/one/relay/temp-upload/:uploadId
  const tempDelMatch = method === 'DELETE' ? RELAY_TEMP_UPLOAD_ID_RE.exec(pathname) : null;
  if (tempDelMatch) {
    const uploadId = decodeURIComponent(tempDelMatch[1]!);
    const deleted = store.deleteTempUpload(callerScope, uploadId);
    if (!deleted) {
      return encodeError(404, 'RELAY_UPLOAD_NOT_FOUND', '临时接力上传文件不存在或不属于当前成员设备。');
    }
    relayPort?.onTempUploadDeleted?.(uploadId);
    const response: MobileOneRelayTempUploadDeleteResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      uploadId,
      deleted: true,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 25. GET /mobile/v1/one/relay/lyrics (MO-08)
  if (method === 'GET' && pathname === RELAY_LYRICS_PATH) {
    if (!relayPort) {
      const empty: MobileOneRelayLyricsResponse = {
        contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
        datasetId,
        trackId: null,
        versionId: null,
        available: false,
        synced: false,
        lines: [],
        plainText: null,
      };
      return encodeJson(200, empty, [], beforeSend);
    }
    const state = await relayPort.getState({ datasetId, memberId: boundMemberId, deviceId: callerScope.deviceId }, signal);
    const trackId = q.get('trackId') ?? state.track?.trackId ?? null;
    const versionId = q.get('versionId') ?? state.track?.versionId ?? null;
    const lyrics = await relayPort.getLyrics({ datasetId, trackId, versionId }, signal);
    const response: MobileOneRelayLyricsResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      ...lyrics,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 26. GET /mobile/v1/one/relay/envelope (MO-08 — precomputed VU envelope, strictly honest when unavailable)
  if (method === 'GET' && pathname === RELAY_ENVELOPE_PATH) {
    const parsedQ = parseEnvelopeQuery(q);
    if (!parsedQ.ok) {
      return encodeError(400, 'INVALID_REQUEST', parsedQ.message);
    }
    if (!relayPort) {
      const empty: MobileOneEnvelopeResponse = {
        contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
        datasetId,
        trackId: null,
        versionId: null,
        available: false,
        unavailableReason: 'relay_idle',
        revision: null,
        timebase: 'track_ms',
        stepMs: 100,
        durationMs: null,
        fromMs: parsedQ.fromMs,
        nextFromMs: null,
        outputPoint: 'unknown',
        frames: [],
      };
      return encodeJson(200, empty, [], beforeSend);
    }
    const state = await relayPort.getState({ datasetId, memberId: boundMemberId, deviceId: callerScope.deviceId }, signal);
    if (!state.available || !state.track?.trackId) {
      const idle: MobileOneEnvelopeResponse = {
        contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
        datasetId,
        trackId: null,
        versionId: null,
        available: false,
        unavailableReason: 'relay_idle',
        revision: null,
        timebase: 'track_ms',
        stepMs: 100,
        durationMs: null,
        fromMs: parsedQ.fromMs,
        nextFromMs: null,
        outputPoint: 'unknown',
        frames: [],
      };
      return encodeJson(200, idle, [], beforeSend);
    }
    const env = await relayPort.getEnvelope(
      {
        datasetId,
        trackId: state.track.trackId,
        versionId: state.track.versionId,
        contentRevision: state.track.contentRevision,
        fromMs: parsedQ.fromMs,
        limit: parsedQ.limit,
      },
      signal,
    );
    const response: MobileOneEnvelopeResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      ...env,
      timebase: 'track_ms',
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 27. GET /mobile/v1/one/tracks/:trackId/envelope (MO-08)
  const trackEnvMatch = method === 'GET' ? TRACK_ENVELOPE_RE.exec(pathname) : null;
  if (trackEnvMatch) {
    const parsedQ = parseEnvelopeQuery(q);
    if (!parsedQ.ok) {
      return encodeError(400, 'INVALID_REQUEST', parsedQ.message);
    }
    const trackId = decodeURIComponent(trackEnvMatch[1]!);
    const found = await port.findTracksByIds(datasetId, [trackId], signal);
    const track = found[0];
    if (!track) {
      return encodeError(404, 'NOT_FOUND', '指定曲目不存在。');
    }
    const versionId = q.get('versionId') ?? track.versionId;
    const contentRevision = q.get('contentRevision') ?? track.contentRevision;
    if (!relayPort) {
      const honest: MobileOneEnvelopeResponse = {
        contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
        datasetId,
        trackId: track.trackId,
        versionId,
        available: false,
        unavailableReason: 'not_computed',
        revision: null,
        timebase: 'track_ms',
        stepMs: 100,
        durationMs: track.durationMs,
        fromMs: parsedQ.fromMs,
        nextFromMs: null,
        outputPoint: 'unknown',
        frames: [],
      };
      return encodeJson(200, honest, [], beforeSend);
    }
    const env = await relayPort.getEnvelope(
      { datasetId, trackId: track.trackId, versionId, contentRevision, fromMs: parsedQ.fromMs, limit: parsedQ.limit },
      signal,
    );
    const response: MobileOneEnvelopeResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      ...env,
      durationMs: env.durationMs ?? track.durationMs,
      timebase: 'track_ms',
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 28. GET /mobile/v1/one/tapes/sessions (MO-09 — per-member history, ordered listenedAtMs DESC, duplicate titles preserved)
  if (method === 'GET' && pathname === TAPE_SESSIONS_PATH) {
    const rawKind = q.get('kind');
    if (rawKind !== undefined && rawKind !== 'cassette_shelf' && rawKind !== 'daily_box' && rawKind !== 'mixtape') {
      return encodeError(400, 'INVALID_REQUEST', 'kind 必须为 cassette_shelf、daily_box 或 mixtape。');
    }
    const dateKey = q.get('dateKey');
    if (dateKey !== undefined && !/^\d{4}-\d{2}-\d{2}$/u.test(dateKey)) {
      return encodeError(400, 'INVALID_REQUEST', 'dateKey 必须为 YYYY-MM-DD 格式。');
    }
    const rawLimit = q.get('limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxTapeSessionsPageSize) {
      return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxTapeSessionsPageSize} 之间。`);
    }
    let offset = Number(q.get('offset') ?? 0);
    const rawCursor = q.get('cursor');
    if (rawCursor !== undefined) {
      if (!rawCursor.startsWith('ts1:') || rawCursor.length > 512) {
        return encodeError(400, 'INVALID_REQUEST', '磁带会话分页游标格式无效。');
      }
      try {
        const dec = JSON.parse(Buffer.from(rawCursor.slice(4), 'base64url').toString('utf8')) as {
          ds?: string;
          ms?: string;
          o?: number;
        };
        if (dec.ds !== datasetId) return encodeError(409, 'SOURCE_CHANGED', '磁带会话游标数据集已变更。');
        if (dec.ms !== memberScope) return encodeError(409, 'MEMBER_BINDING_CHANGED', '磁带会话游标成员已变更。');
        if (typeof dec.o !== 'number' || !Number.isSafeInteger(dec.o) || dec.o < 0) {
          return encodeError(400, 'INVALID_REQUEST', '磁带会话游标偏移无效。');
        }
        offset = dec.o;
      } catch {
        return encodeError(400, 'INVALID_REQUEST', '磁带会话游标解码失败。');
      }
    } else if (!Number.isSafeInteger(offset) || offset < 0) {
      return encodeError(400, 'INVALID_REQUEST', 'offset 必须为非负整数。');
    }

    const page = store.listTapeSessions(datasetId, boundMemberId, {
      ...(rawKind ? { kind: rawKind as MobileOneTapeSessionKind } : {}),
      ...(dateKey ? { dateKey } : {}),
      offset,
      limit,
    });
    const nextCursor = page.hasMore
      ? `ts1:${Buffer.from(JSON.stringify({ ds: datasetId, ms: memberScope, o: offset + page.items.length }), 'utf8').toString('base64url')}`
      : null;
    const response: MobileOneTapeSessionsPageResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      total: page.total,
      nextCursor,
      items: page.items,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 29. POST /mobile/v1/one/tapes/sessions (MO-09)
  if (method === 'POST' && pathname === TAPE_SESSIONS_PATH) {
    const opKey = requireIdempotencyKey(headers);
    const parsed = parseMobileJson(body, MOBILE_CODEC_LIMITS, 'request');
    if (!parsed.ok || !isMobileOneTapeSessionUpsertRequest(parsed.value)) {
      return encodeError(400, 'INVALID_REQUEST', '磁带会话写入请求参数无效。');
    }
    const req = parsed.value;
    const reqHash = onePayloadHash(['tapes.sessions.upsert', req]);
    const priorOp = store.getOperationReceipt(callerScope, `tape.sess:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的磁带会话请求。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }

    const session = store.upsertTapeSession(datasetId, boundMemberId, {
      ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : { sessionId: `ts:${randomUUID()}` }),
      kind: req.kind,
      title: req.title.trim(),
      ...(req.dateKey !== undefined ? { dateKey: req.dateKey } : {}),
      listenedAtMs: req.listenedAtMs,
      ...(req.tapeLengthMinutes !== undefined ? { tapeLengthMinutes: req.tapeLengthMinutes } : {}),
      ...(req.preferredCollection !== undefined ? { preferredCollection: req.preferredCollection } : {}),
      ...(req.shellStyle !== undefined ? { shellStyle: req.shellStyle } : {}),
      ...(req.coverDesignId !== undefined ? { coverDesignId: req.coverDesignId } : {}),
      ...(req.savedPlaylistId !== undefined ? { savedPlaylistId: req.savedPlaylistId } : {}),
      ...(req.lastPlayedTrackId !== undefined ? { lastPlayedTrackId: req.lastPlayedTrackId } : {}),
      ...(req.lastPositionMs !== undefined ? { lastPositionMs: req.lastPositionMs } : {}),
      ...(req.expectedRevision !== undefined ? { expectedRevision: req.expectedRevision } : {}),
      tracks: req.tracks,
    });

    const response: MobileOneTapeSessionUpsertResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      operationId: opKey,
      replayed: false,
      session,
    };
    store.saveOperationReceipt(callerScope, `tape.sess:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  // 30. DELETE /mobile/v1/one/tapes/sessions/:sessionId (MO-09)
  const sessDelMatch = method === 'DELETE' ? TAPE_SESSION_ID_RE.exec(pathname) : null;
  if (sessDelMatch) {
    const sessionId = decodeURIComponent(sessDelMatch[1]!);
    const deleted = store.deleteTapeSession(datasetId, boundMemberId, sessionId);
    if (!deleted) {
      return encodeError(404, 'TAPE_SESSION_NOT_FOUND', '指定磁带会话不存在或不属于当前成员。');
    }
    const response: MobileOneTapeSessionDeleteResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      sessionId,
      deleted: true,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 43. GET /mobile/v1/one/tapes/playlists (C17 Gap 1 — list saved Mac-editable personal playlists)
  if (method === 'GET' && pathname === TAPE_PLAYLISTS_PATH) {
    const rawLimit = q.get('limit');
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return encodeError(400, 'INVALID_REQUEST', 'limit 必须在 1..200 之间。');
    }
    const items = store.listSavedPlaylists(datasetId, boundMemberId, limit);
    const response: MobileOneSavedPlaylistsResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      total: items.length,
      items,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 44. GET /mobile/v1/one/tapes/playlists/:playlistId (C17 Gap 1 — slot-by-slot verification by ID & revision)
  const savedPlGetMatch = method === 'GET' ? TAPE_PLAYLIST_ID_RE.exec(pathname) : null;
  if (savedPlGetMatch) {
    const playlistId = decodeURIComponent(savedPlGetMatch[1]!);
    const playlist = store.getSavedPlaylist(datasetId, boundMemberId, playlistId);
    if (!playlist) {
      return encodeError(404, 'PLAYLIST_NOT_FOUND', '未找到对应的已保存个人歌单。');
    }
    const response: MobileOneSavedPlaylistDetailResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      playlist,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 45. POST /mobile/v1/one/tapes/playlists (C17 Gap 1 — explicit "save this tape as an editable Mac personal playlist")
  if (method === 'POST' && pathname === TAPE_PLAYLISTS_PATH) {
    const opKey = requireIdempotencyKey(headers);
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '保存个人歌单请求不是合法 UTF-8 JSON。');
    }
    if (!isMobileOneSavedPlaylistCreateRequest(rawJson)) {
      return encodeError(400, 'INVALID_REQUEST', '保存个人歌单请求参数无效。');
    }
    const req = rawJson;
    if (req.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks) {
      return encodeError(
        400,
        'PLAYLIST_TRACK_LIMIT_EXCEEDED',
        `保存的个人歌单曲目数（${req.tracks.length}）超出上限 ${MOBILE_ONE_LIMITS.maxSavedPlaylistTracks}，已保护既有原件与歌单。`,
        { detail: { maxTracks: MOBILE_ONE_LIMITS.maxSavedPlaylistTracks, receivedTracks: req.tracks.length } },
      );
    }
    const reqHash = onePayloadHash(['tapes.playlists.save', req]);
    const priorOp = store.getOperationReceipt(callerScope, `tape.pl.save:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的个人歌单保存请求。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }

    const result = store.saveTapePersonalPlaylist(datasetId, boundMemberId, {
      ...(req.playlistId !== undefined ? { playlistId: req.playlistId } : {}),
      ...(req.sourceTapeSessionId !== undefined ? { sourceTapeSessionId: req.sourceTapeSessionId } : {}),
      title: req.title.trim(),
      ...(req.description !== undefined ? { description: req.description } : {}),
      ...(req.tapeLengthMinutes !== undefined ? { tapeLengthMinutes: req.tapeLengthMinutes } : {}),
      ...(req.preferredCollection !== undefined ? { preferredCollection: req.preferredCollection } : {}),
      ...(req.createNew !== undefined ? { createNew: req.createNew } : {}),
      tracks: req.tracks,
    });

    const response: MobileOneSavedPlaylistUpsertResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      operationId: opKey,
      replayed: false,
      created: result.created,
      playlist: result.playlist,
    };
    store.saveOperationReceipt(callerScope, `tape.pl.save:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  // 46. PATCH /mobile/v1/one/tapes/playlists/:playlistId (C17 Gap 1 — edit saved personal playlist without mutating submitted drafts)
  const savedPlPatchMatch = method === 'PATCH' ? TAPE_PLAYLIST_ID_RE.exec(pathname) : null;
  if (savedPlPatchMatch) {
    const playlistId = decodeURIComponent(savedPlPatchMatch[1]!);
    const opKey = requireIdempotencyKey(headers);
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '编辑个人歌单请求不是合法 UTF-8 JSON。');
    }
    if (!isMobileOneSavedPlaylistUpdateRequest(rawJson)) {
      return encodeError(400, 'INVALID_REQUEST', '编辑个人歌单请求参数无效。');
    }
    const req = rawJson;
    if (req.tracks && req.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks) {
      return encodeError(
        400,
        'PLAYLIST_TRACK_LIMIT_EXCEEDED',
        `个人歌单曲目数（${req.tracks.length}）超出上限 ${MOBILE_ONE_LIMITS.maxSavedPlaylistTracks}，已拒绝修改。`,
        { detail: { maxTracks: MOBILE_ONE_LIMITS.maxSavedPlaylistTracks, receivedTracks: req.tracks.length } },
      );
    }
    const reqHash = onePayloadHash(['tapes.playlists.patch', playlistId, req]);
    const priorOp = store.getOperationReceipt(callerScope, `tape.pl.patch:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的个人歌单编辑请求。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }

    const updated = store.updateSavedPlaylist(datasetId, boundMemberId, playlistId, {
      expectedPlaylistRevision: req.expectedPlaylistRevision,
      ...(req.title !== undefined ? { title: req.title } : {}),
      ...(req.description !== undefined ? { description: req.description } : {}),
      ...(req.tapeLengthMinutes !== undefined ? { tapeLengthMinutes: req.tapeLengthMinutes } : {}),
      ...(req.preferredCollection !== undefined ? { preferredCollection: req.preferredCollection } : {}),
      ...(req.tracks !== undefined ? { tracks: req.tracks } : {}),
    });

    const response: MobileOneSavedPlaylistUpsertResponse = {
      contractVersion: MOBILE_ONE_BATCH3_CONTRACT_VERSION,
      datasetId,
      memberScope,
      operationId: opKey,
      replayed: false,
      created: false,
      playlist: updated,
    };
    store.saveOperationReceipt(callerScope, `tape.pl.patch:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  return null;
}
