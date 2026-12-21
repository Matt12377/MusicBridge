import { createHash } from 'node:crypto';
import {
  MOBILE_CODEC_LIMITS,
  MOBILE_JSON_REQUEST_MAX_BYTES,
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_HEART_ABSENT_REVISION,
  MOBILE_ONE_LIMITS,
  MOBILE_ONE_LOUDNESS_REFERENCE,
  MOBILE_ONE_PATH_PREFIX,
  MOBILE_ONE_SUPPORTED_CONTRACT_VERSIONS,
  isMobileOneConflictResolveRequest,
  isMobileOneEditionQueryRequest,
  isMobileOneHeartEditionPreferenceRequest,
  isMobileOneHeartSetRequest,
  isMobileOneIdempotencyKey,
  isMobileOneInboxReceiptBatchRequest,
  isMobileOneInboxReceiptRequest,
  isMobileOneInboxRemoveRequest,
  isMobileOneInboxSendRequest,
  isMobileOneLoudnessBatchRequest,
  isMobileOnePlaylistFollowRequest,
  isMobileOnePlaylistUnfollowRequest,
  isMobileOneQueueMutateRequest,
  parseMobileJson,
  type MobileHeaderPairs,
  type MobileOneAddedAtSource,
  type MobileOneArtworkMeta,
  type MobileOneCapabilities,
  type MobileOneCatalogDeltaEntry,
  type MobileOneCatalogDeltaResponse,
  type MobileOneConflictResolveResponse,
  type MobileOneConflictsResponse,
  type MobileOneEditionQueryResponse,
  type MobileOneErrorBody,
  type MobileOneErrorCode,
  type MobileOneHeartEditionPreferenceResponse,
  type MobileOneHeartSetResponse,
  type MobileOneInboxItem,
  type MobileOneInboxPage,
  type MobileOneInboxReceiptBatchItemResult,
  type MobileOneInboxReceiptBatchResponse,
  type MobileOneInboxReceiptRequest,
  type MobileOneInboxReceiptResponse,
  type MobileOneInboxRemoveResponse,
  type MobileOneInboxSendResponse,
  type MobileOneLoudnessBatchResponse,
  type MobileOneLoudnessReading,
  type MobileOneLyricsLine,
  type MobileOneLyricsMeta,
  type MobileOneMemberDeviceSummary,
  type MobileOneOnlineIntegrationStatus,
  type MobileOneOriginalMeta,
  type MobileOnePlaylistFollowItemInput,
  type MobileOnePlaylistFollowItemsResponse,
  type MobileOnePlaylistFollowResponse,
  type MobileOnePlaylistFollowsResponse,
  type MobileOnePlaylistSource,
  type MobileOnePlaylistUnfollowResponse,
  type MobileOneQueueMutateResponse,
  type MobileOneQueueStateResponse,
  type MobileOneQueueWindowResponse,
  type MobileOneResolutionState,
  type MobileOneRetentionReason,
  type MobileOneTrackEdition,
  type MobileOneTransferReceipt,
  type MobileOneUnifiedSearchAlbum,
  type MobileOneUnifiedSearchArtist,
  type MobileOneUnifiedSearchTrack,
  type MousaDaily35Issue,
  type MousaHeartPlaylistEntry,
} from '@music-bridge/contracts';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../../packages/bridge-core/src/mobile/types.js';
import {
  OneOriginalError,
  OneOriginalService,
  classifyOneOriginalFormat,
  isOneSourceFileSignatureCompatibleWithRoot,
  probeOriginalAudioHeaderFromAuthorizedPathSync,
  verifyOneSourceCatalogFileAvailableAsync,
  type OneAudioHeaderProbeResult,
  type OneOriginalFileDescriptor,
  type OneSourceRootIdentity,
} from '../../../../packages/bridge-core/src/mobile/one-original-service.js';
import {
  OneSyncConflictError,
  OneSyncStore,
  oneEditionItemId,
  onePayloadHash,
  oneUnresolvedHeartItemId,
  type OneDeviceScope,
  type OnePlaylistFollowSlotInput,
} from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { listener, owner, type FamilyDirectory } from './family-directory.js';
import {
  MOBILE_ONE_TEMP_UPLOAD_JSON_MAX_BYTES,
  RELAY_TEMP_UPLOAD_PATH,
  RELAY_TEMP_UPLOAD_SESSION_CHUNK_RE,
  TAPE_PLAYLISTS_PATH,
  TAPE_PLAYLIST_ID_RE,
  dispatchBatch3OneRoute,
  isBatch3MobileOneRequest,
  type InFlightRelayControlOpsMap,
  type MobileOneRelayPort,
} from './mobile-one-relay-tapes.js';
import {
  COVER_DESIGNS_PATH,
  MOBILE_ONE_COVER_UPSERT_JSON_MAX_BYTES,
  dispatchBatch4OneRoute,
  isBatch4MobileOneRequest,
  type MobileOneBackendCoverArtworkResolver,
} from './mobile-one-covers-recording.js';
import type { MobileOnePhysicalTapeArchiveBridge } from './mobile-one-recording-bridge.js';
import type { MobileOnePersonalPlaylistProvider } from './mobile-one-personal-playlists.js';
import type { MobileOneCollectionTapeStockProvider } from '../../../../packages/bridge-core/src/mobile/one-tape-collection-service.js';
import {
  dispatchC19MobileOneRoute,
  isC19MobileOneRequest,
  ARTWORK_ITEM_RE,
  ARTWORK_BATCH_PATH,
  TRACK_LYRICS_RE,
  LYRICS_BATCH_PATH,
} from './mobile-one-catalog-home.js';
import {
  ONE_TRIAL_ALLOWLIST_RETENTION_REF_ID,
  findTrialAllowlistEntryByRequestedTrackId,
  isMemberAllowedByTrialPolicy,
  matchCatalogTrackToTrialAllowlist,
  verifyOriginalEvidenceAgainstAllowlistEntry,
  type OneTrialAllowlistController,
  type OneTrialAllowlistEntry,
  type OneTrialAllowlistPolicy,
} from '../../../../packages/bridge-core/src/mobile/one-trial-allowlist.js';

export interface MobileOneCatalogTrackRecord {
  readonly datasetId: string;
  readonly source: 'local' | 'netease';
  readonly trackId: string;
  readonly localTrackUuid: string | null;
  readonly sourceItemId: string;
  readonly assetId: string | null;
  readonly recordingId: string | null;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string | null;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly albumArtist: string;
  readonly albumId?: string | null;
  readonly editionId?: string | null;
  readonly artworkId?: string | null;
  readonly artworkRevision?: string | null;
  readonly artworkSha256?: string | null;
  readonly discNumber?: number | null;
  readonly trackNumber?: number | null;
  readonly editionSequence?: number | null;
  readonly year?: number | null;
  readonly releaseEdition?: string | null;
  /** Genuine creation/ingest timestamp (NEVER fabricated from metadata edits, rescans, or sync time). */
  readonly addedAt?: string | null;
  readonly addedAtMs?: number | null;
  readonly addedAtSource?: MobileOneAddedAtSource;
  readonly firstCreationRowId?: number | null;
  readonly editionLabel: string;
  readonly durationMs: number | null;
  readonly audio: MobileOneTrackEdition['audio'];
  readonly isCueSegment: boolean;
  readonly cueRange: MobileOneTrackEdition['cueRange'];
  readonly sourceRootPath: string | null;
  readonly relativePath: string | null;
  readonly rootAuthorized?: boolean;
  readonly available: boolean;
  /** Optional Core `source_roots` physical identity (`dev`/`ino`/`readonlyRemountProof`) for remount-safe verification. */
  readonly sourceRootIdentity?: OneSourceRootIdentity | null;
  /** Optional historical file signature from `local_scan_file_state` (`dev:ino:size:mtimeNs:ctimeNs`). */
  readonly expectedFileSignature?: string | null;
  /** Internal marker for sole eligible standalone whole-disc masters protected under C25 (never substituted into single-track recordings). */
  readonly isStandaloneWholeDisc?: boolean;
}

export interface MobileOneResolvedArtworkAsset {
  readonly meta: MobileOneArtworkMeta;
  readonly bytes: Uint8Array | null;
}

export interface MobileOneResolvedTrackLyrics {
  readonly meta: MobileOneLyricsMeta;
  readonly lines: readonly MobileOneLyricsLine[];
  readonly rawText: string | null;
}

export interface MobileOneRecentReleaseEntry {
  readonly albumId: string;
  readonly editionId: string | null;
  readonly title: string;
  readonly releaseEdition: string | null;
  readonly albumArtist: string;
  readonly artists: readonly string[];
  readonly year: number | null;
  readonly trackCount: number;
  readonly discCount: number;
  readonly addedAt: string | null;
  readonly addedAtMs: number | null;
  readonly addedAtSource: MobileOneAddedAtSource;
  readonly tracks: readonly MobileOneCatalogTrackRecord[];
}

export interface MobileOneDaily35Provider {
  getIssue(
    input: { datasetId: string; memberId: string; timeZone?: string },
    signal: AbortSignal,
  ): Promise<MousaDaily35Issue | null>;
}

export interface MobileOneOnlineSearchProvider {
  getStatus(input: { datasetId: string; memberId: string }, signal: AbortSignal): Promise<MobileOneOnlineIntegrationStatus>;
  search(
    input: {
      datasetId: string;
      memberId: string;
      query: string;
      types: 'all' | 'tracks' | 'albums' | 'artists';
      limit: number;
      offset: number;
    },
    signal: AbortSignal,
  ): Promise<{
    readonly status: MobileOneOnlineIntegrationStatus;
    readonly tracks: readonly MobileOneUnifiedSearchTrack[];
    readonly totalTracks: number;
    readonly albums: readonly MobileOneUnifiedSearchAlbum[];
    readonly totalAlbums: number;
    readonly artists: readonly MobileOneUnifiedSearchArtist[];
    readonly totalArtists: number;
  }>;
}

export interface MobileOneLoudnessLookupRecord {
  readonly found: boolean;
  readonly integratedLufs?: number;
  readonly truePeakDbtp?: number;
  readonly albumIntegratedLufs?: number;
  readonly albumTruePeakDbtp?: number;
  readonly fileSignature?: string | null;
  readonly analyzedAt?: number | null;
}

export interface MobileOneLocalSearchAlbumHit {
  readonly release: MobileOneRecentReleaseEntry;
  readonly matchedTrackCount: number;
}

export interface MobileOneLocalSearchPageResult {
  readonly totalTracks: number;
  readonly tracks: readonly MobileOneCatalogTrackRecord[];
  readonly totalAlbums: number;
  readonly albums: readonly MobileOneLocalSearchAlbumHit[];
  readonly totalArtists: number;
  readonly artists: readonly MobileOneUnifiedSearchArtist[];
  readonly indexCacheHit?: boolean;
}

export interface MobileOnePort {
  prepareMember?(memberId: string): Promise<void>;
  getLibraryRevision(datasetId: string): Promise<string>;
  listCatalogDelta?(
    datasetId: string,
    input: {
      sinceLedgerRowId: number | null;
      offset: number;
      limit: number;
      includeUnavailable: boolean;
      expectedWatermark?: number | null;
      expectedRootsFingerprint?: string | null;
    },
    signal: AbortSignal,
  ): Promise<{
    ledgerWatermark: number;
    rootsFingerprint?: string | null;
    totalInSnapshot: number | null;
    upserts: MobileOneCatalogTrackRecord[];
    tombstones: string[];
    hasMore: boolean;
    nextOffset?: number;
    resetRequired: boolean;
  }>;
  findTracksByIds(datasetId: string, trackIds: readonly string[], signal: AbortSignal): Promise<MobileOneCatalogTrackRecord[]>;
  findTracksByTitle(datasetId: string, titleQuery: string, includeUnavailable: boolean, signal: AbortSignal): Promise<MobileOneCatalogTrackRecord[]>;
  findTracksByRecordingIds(
    datasetId: string,
    recordingIds: readonly string[],
    signal: AbortSignal,
    prefetchedHearts?: readonly MousaHeartPlaylistEntry[],
    titleHints?: ReadonlyMap<string, string>,
  ): Promise<Map<string, MobileOneCatalogTrackRecord[]>>;
  listRecentReleases?(
    datasetId: string,
    input: { limit: number },
    signal: AbortSignal,
  ): Promise<{
    readonly totalDistinctReleases: number;
    readonly items: readonly MobileOneRecentReleaseEntry[];
  }>;
  getAlbumTracks?(
    datasetId: string,
    albumId: string,
    input: { includeUnavailable: boolean },
    signal: AbortSignal,
  ): Promise<MobileOneRecentReleaseEntry | null>;
  resolveArtwork?(
    input: {
      datasetId: string;
      memberId: string;
      artworkId?: string | null;
      albumId?: string | null;
      track?: MobileOneCatalogTrackRecord | null;
      includeBytes: boolean;
      size?: 96 | 160 | 256 | 512;
    },
    signal: AbortSignal,
  ): Promise<MobileOneResolvedArtworkAsset>;
  readTrackLyrics?(
    datasetId: string,
    track: MobileOneCatalogTrackRecord,
    input: { includeContent: boolean; memberId: string },
    signal: AbortSignal,
  ): Promise<MobileOneResolvedTrackLyrics>;
  searchLocalCatalog?(
    datasetId: string,
    input: { query: string; includeUnavailable: boolean; limit: number },
    signal: AbortSignal,
  ): Promise<MobileOneCatalogTrackRecord[]>;
  searchLocalCatalogPage?(
    datasetId: string,
    input: {
      query: string;
      catalogRevision: string;
      includeUnavailable: boolean;
      types: 'all' | 'tracks' | 'albums' | 'artists';
      trackOffset: number;
      trackLimit: number;
      albumOffset: number;
      albumLimit: number;
      artistOffset: number;
      artistLimit: number;
    },
    signal: AbortSignal,
  ): Promise<MobileOneLocalSearchPageResult>;
  getLoudness(track: MobileOneCatalogTrackRecord, signal: AbortSignal): Promise<MobileOneLoudnessLookupRecord>;
  listMemberHearts(memberId: string, signal: AbortSignal): Promise<MousaHeartPlaylistEntry[]>;
  setMemberHeart(input: {
    datasetId?: string;
    memberId: string;
    recordingId?: string;
    track?: MobileOneCatalogTrackRecord;
    liked: boolean;
    idempotencyKey: string;
    clientTimestampMs?: number;
    clearAllSources?: boolean;
  }, signal: AbortSignal): Promise<{
    recordingId: string;
    liked: boolean;
    replayed: boolean;
    applied: boolean;
    supersededByNewer: boolean;
    candidates: MobileOneCatalogTrackRecord[];
  }>;
}

export type MobileOneBackendReply =
  | {
      readonly kind: 'json';
      readonly status: number;
      readonly headers: MobileHeaderPairs;
      readonly body: Uint8Array;
      readonly beforeSend?: () => Promise<void>;
    }
  | {
      readonly kind: 'binary';
      readonly status: number;
      readonly headers: MobileHeaderPairs;
      readonly body: Uint8Array;
      readonly beforeSend?: () => Promise<void>;
    }
  | {
      readonly kind: 'stream';
      readonly status: 200 | 206;
      readonly headers: MobileHeaderPairs;
      readonly chunks: AsyncIterable<Buffer>;
      readonly release: () => void;
    };

export interface MobileOneBackend {
  dispatch(input: {
    method: string;
    path: string;
    query: MobileHeaderPairs;
    headers: MobileHeaderPairs;
    body: Uint8Array;
    accessToken: string | null;
    signal: AbortSignal;
  }): Promise<MobileOneBackendReply>;
  encodePreSendError?(error: unknown): Extract<MobileOneBackendReply, { kind: 'json' }> | null;
  onDeviceRevoked(datasetId: string, deviceId: string, revokedEpoch: number): void;
  close(): void;
}

const CAPABILITIES_PATH = `${MOBILE_ONE_PATH_PREFIX}/capabilities`;
const EDITIONS_PATH = `${MOBILE_ONE_PATH_PREFIX}/tracks/editions`;
const LOUDNESS_BATCH_PATH = `${MOBILE_ONE_PATH_PREFIX}/loudness/batch`;
const HEARTS_SET_PATH = `${MOBILE_ONE_PATH_PREFIX}/hearts/set`;
const HEARTS_EDITION_PREF_PATH = `${MOBILE_ONE_PATH_PREFIX}/hearts/edition-preference`;
const INBOX_PATH = `${MOBILE_ONE_PATH_PREFIX}/inbox`;
const INBOX_SEND_PATH = `${MOBILE_ONE_PATH_PREFIX}/inbox/send`;
const INBOX_REMOVE_PATH = `${MOBILE_ONE_PATH_PREFIX}/inbox/remove`;
const INBOX_RECEIPTS_PATH = `${MOBILE_ONE_PATH_PREFIX}/inbox/receipts`;
const INBOX_RECEIPTS_BATCH_PATH = `${MOBILE_ONE_PATH_PREFIX}/inbox/receipts/batch`;
const CATALOG_DELTA_PATH = `${MOBILE_ONE_PATH_PREFIX}/catalog/delta`;
const PLAYLISTS_FOLLOWS_PATH = `${MOBILE_ONE_PATH_PREFIX}/playlists/follows`;
const PLAYLIST_FOLLOW_ITEMS_RE = /^\/mobile\/v1\/one\/playlists\/follows\/([^/]+)\/items$/u;
const PLAYLISTS_FOLLOW_PATH = `${MOBILE_ONE_PATH_PREFIX}/playlists/follow`;
const PLAYLISTS_UNFOLLOW_PATH = `${MOBILE_ONE_PATH_PREFIX}/playlists/unfollow`;
const CONFLICTS_PATH = `${MOBILE_ONE_PATH_PREFIX}/conflicts`;
const CONFLICTS_RESOLVE_PATH = `${MOBILE_ONE_PATH_PREFIX}/conflicts/resolve`;
const QUEUE_STATE_PATH = `${MOBILE_ONE_PATH_PREFIX}/queue/state`;
const QUEUE_WINDOW_PATH = `${MOBILE_ONE_PATH_PREFIX}/queue/window`;
const QUEUE_MUTATE_PATH = `${MOBILE_ONE_PATH_PREFIX}/queue/mutate`;
const ORIGINAL_META_RE = /^\/mobile\/v1\/one\/originals\/([^/]+)\/meta$/u;
const ORIGINAL_FILE_RE = /^\/mobile\/v1\/one\/originals\/([^/]+)\/file$/u;
/** Bounded 1 MiB JSON cap for POST /queue/mutate so valid <=1,000-entry staging chunks with full SHA-256 IDs & CJK titles never hit the 256 KiB generic JSON limit, while blocking single-shot full-queue payloads. */
export const MOBILE_ONE_QUEUE_MUTATE_JSON_MAX_BYTES = 1024 * 1024;

export function mobileOneRequestBodyMaxBytes(method: string, pathname: string): number {
  if (method === 'PUT' && RELAY_TEMP_UPLOAD_SESSION_CHUNK_RE.test(pathname)) {
    return MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes;
  }
  if (method === 'PATCH' && TAPE_PLAYLIST_ID_RE.test(pathname)) {
    return MOBILE_ONE_QUEUE_MUTATE_JSON_MAX_BYTES;
  }
  if (method !== 'POST') return 0;
  if (pathname === RELAY_TEMP_UPLOAD_PATH) return MOBILE_ONE_TEMP_UPLOAD_JSON_MAX_BYTES;
  if (pathname === COVER_DESIGNS_PATH) return MOBILE_ONE_COVER_UPSERT_JSON_MAX_BYTES;
  if (pathname === QUEUE_MUTATE_PATH || pathname === TAPE_PLAYLISTS_PATH) return MOBILE_ONE_QUEUE_MUTATE_JSON_MAX_BYTES;
  return MOBILE_JSON_REQUEST_MAX_BYTES;
}

export function isMobileOneRequest(method: string, pathname: string): boolean {
  if (!pathname.startsWith(`${MOBILE_ONE_PATH_PREFIX}/`)) return false;
  if (isBatch3MobileOneRequest(method, pathname)) return true;
  if (isBatch4MobileOneRequest(method, pathname)) return true;
  if (isC19MobileOneRequest(method, pathname)) return true;
  if (method === 'GET') {
    return (
      pathname === CAPABILITIES_PATH ||
      pathname === INBOX_PATH ||
      pathname === CATALOG_DELTA_PATH ||
      pathname === PLAYLISTS_FOLLOWS_PATH ||
      pathname === CONFLICTS_PATH ||
      pathname === QUEUE_STATE_PATH ||
      pathname === QUEUE_WINDOW_PATH ||
      PLAYLIST_FOLLOW_ITEMS_RE.test(pathname) ||
      ORIGINAL_META_RE.test(pathname) ||
      ORIGINAL_FILE_RE.test(pathname)
    );
  }
  if (method === 'POST') {
    return (
      pathname === EDITIONS_PATH ||
      pathname === LOUDNESS_BATCH_PATH ||
      pathname === HEARTS_SET_PATH ||
      pathname === HEARTS_EDITION_PREF_PATH ||
      pathname === INBOX_SEND_PATH ||
      pathname === INBOX_REMOVE_PATH ||
      pathname === INBOX_RECEIPTS_PATH ||
      pathname === INBOX_RECEIPTS_BATCH_PATH ||
      pathname === PLAYLISTS_FOLLOW_PATH ||
      pathname === PLAYLISTS_UNFOLLOW_PATH ||
      pathname === CONFLICTS_RESOLVE_PATH ||
      pathname === QUEUE_MUTATE_PATH
    );
  }
  return false;
}

function queryMap(pairs: MobileHeaderPairs): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of pairs) {
    if (!map.has(k)) map.set(k, v);
  }
  return map;
}

function headerValue(headers: MobileHeaderPairs, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of headers) {
    if (k.toLowerCase() === lower) return v.trim() || undefined;
  }
  return undefined;
}

function memberScopeHash(datasetId: string, memberId: string): string {
  return createHash('sha256').update(`${datasetId}|${memberId}`).digest('hex');
}

function personalDomainForMember(memberId: string): string {
  return memberId === owner ? 'mousa:owner' : `member:${memberId}`;
}

function computeHeartRevision(
  datasetId: string,
  memberId: string,
  recordingId: string,
  heartEntry: MousaHeartPlaylistEntry | undefined,
  pref: { trackId: string; versionId: string; contentRevision: string } | null,
): string {
  if (!heartEntry && !pref) return MOBILE_ONE_HEART_ABSENT_REVISION;
  const sources = heartEntry
    ? [...heartEntry.sources]
        .map((s) => `${s.sourceKind}:${s.sourceEntityId}:${s.likedAt ?? 0}`)
        .sort()
    : [];
  const payload = JSON.stringify([
    datasetId,
    personalDomainForMember(memberId),
    recordingId,
    heartEntry ? 1 : 0,
    sources,
    heartEntry?.updatedAt ?? 0,
    pref?.trackId ?? null,
    pref?.versionId ?? null,
    pref?.contentRevision ?? null,
  ]);
  return `hr:${createHash('sha256').update(payload).digest('hex').slice(0, 32)}`;
}

function assertBindingPreconditions(
  headers: MobileHeaderPairs,
  datasetId: string,
  memberScope: string,
  deviceEpoch: number,
): void {
  const expectedDataset = headerValue(headers, 'x-mousa-expected-dataset-id');
  if (expectedDataset && expectedDataset !== datasetId) {
    throw new OneOriginalError(409, 'SOURCE_CHANGED', '曲库数据集标识与请求预期不一致。', false, undefined, {
      currentDatasetId: datasetId,
    });
  }
  const expectedMemberScope = headerValue(headers, 'x-mousa-expected-member-scope');
  if (expectedMemberScope && expectedMemberScope !== memberScope) {
    throw new OneOriginalError(409, 'MEMBER_BINDING_CHANGED', '成员绑定范围已变更，旧成员请求已被拒绝。', false, undefined, {
      currentMemberScope: memberScope,
    });
  }
  const expectedEpochRaw = headerValue(headers, 'x-mousa-expected-device-epoch');
  if (expectedEpochRaw !== undefined) {
    const parsedEpoch = Number(expectedEpochRaw);
    if (!Number.isSafeInteger(parsedEpoch) || parsedEpoch < 1) {
      throw new OneOriginalError(400, 'INVALID_REQUEST', 'X-Mousa-Expected-Device-Epoch 必须为正整数。');
    }
    if (parsedEpoch !== deviceEpoch) {
      throw new OneOriginalError(403, 'DEVICE_REVOKED', '设备授权代次已失效，旧代次请求已被拒绝。', false, undefined, {
        currentDeviceEpoch: deviceEpoch,
      });
    }
  }
}

interface InboxItemSkeleton {
  readonly itemId: string;
  readonly recordingId: string | null;
  readonly heartRevision: string | null;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly fileRevision: string | null;
  readonly resolutionState: MobileOneResolutionState;
  readonly selectedTrack: MobileOneCatalogTrackRecord | null;
  readonly ambiguousTracks: readonly MobileOneCatalogTrackRecord[];
  readonly candidateFingerprint: string;
  readonly retentionReasons: readonly MobileOneRetentionReason[];
  readonly receipt: MobileOneTransferReceipt;
  readonly updatedAt: number;
}

function computeInboxSnapshotRevision(storeRevision: string, skeletons: readonly InboxItemSkeleton[]): string {
  // Captures membership, ordering, heart revisions, candidate metadata & retention reasons across the
  // entire inbox WITHOUT performing whole-library loudness or file-digest I/O, and deliberately excludes
  // `receipt` so in-flight download progress never invalidates pagination cursors.
  const digest = createHash('sha256')
    .update(
      JSON.stringify(
        skeletons.map((item) => [
          item.itemId,
          item.recordingId,
          item.heartRevision,
          item.trackId,
          item.versionId,
          item.contentRevision,
          item.fileRevision,
          item.resolutionState,
          item.candidateFingerprint,
          item.retentionReasons.map((r) => `${r.kind}:${r.refId}`),
        ]),
      ),
    )
    .digest('hex')
    .slice(0, 16);
  return `ib:${storeRevision}:${digest}`;
}

function computeInboxViewDigest(filteredSkeletons: readonly InboxItemSkeleton[]): string {
  return createHash('sha256')
    .update(JSON.stringify(filteredSkeletons.map((item) => item.itemId)))
    .digest('hex')
    .slice(0, 16);
}

interface ParsedInboxCursor {
  readonly ds: string;
  readonly ms: string;
  readonly dv: string;
  readonly de: number;
  readonly r: string;
  readonly d: string;
  readonly ic: 0 | 1;
  readonly o: number;
  readonly l: number;
}

function encodeInboxCursor(payload: ParsedInboxCursor): string {
  return `v1:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

function decodeInboxCursor(raw: string): ParsedInboxCursor | null {
  if (!raw.startsWith('v1:') || raw.length > 768) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw.slice(3), 'base64url').toString('utf8')) as Record<string, unknown>;
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    if (
      typeof decoded.ds !== 'string' ||
      typeof decoded.ms !== 'string' ||
      typeof decoded.dv !== 'string' ||
      typeof decoded.de !== 'number' ||
      !Number.isSafeInteger(decoded.de) ||
      decoded.de < 1 ||
      typeof decoded.r !== 'string' ||
      typeof decoded.d !== 'string' ||
      (decoded.ic !== 0 && decoded.ic !== 1) ||
      typeof decoded.o !== 'number' ||
      !Number.isSafeInteger(decoded.o) ||
      decoded.o < 0 ||
      typeof decoded.l !== 'number' ||
      !Number.isSafeInteger(decoded.l) ||
      decoded.l < 1
    ) {
      return null;
    }
    return {
      ds: decoded.ds,
      ms: decoded.ms,
      dv: decoded.dv,
      de: decoded.de,
      r: decoded.r,
      d: decoded.d,
      ic: decoded.ic,
      o: decoded.o,
      l: decoded.l,
    };
  } catch {
    return null;
  }
}

function encodeJson(
  status: number,
  value: unknown,
  extraHeaders: MobileHeaderPairs = [],
  beforeSend?: () => Promise<void>,
): Extract<MobileOneBackendReply, { kind: 'json' }> {
  const body = new TextEncoder().encode(JSON.stringify(value));
  return {
    kind: 'json',
    status,
    headers: [
      ['Content-Type', 'application/json; charset=utf-8'],
      ['Content-Length', String(body.byteLength)],
      ['Cache-Control', 'private, no-store'],
      ...extraHeaders,
    ],
    body,
    ...(beforeSend ? { beforeSend } : {}),
  };
}

function encodeBinary(
  status: number,
  contentType: string,
  body: Uint8Array,
  extraHeaders: MobileHeaderPairs = [],
  beforeSend?: () => Promise<void>,
): Extract<MobileOneBackendReply, { kind: 'binary' }> {
  return {
    kind: 'binary',
    status,
    headers: [
      ['Content-Type', contentType],
      ['Content-Length', String(body.byteLength)],
      ['Cache-Control', 'private, no-store'],
      ...extraHeaders,
    ],
    body,
    ...(beforeSend ? { beforeSend } : {}),
  };
}

function encodeError(
  status: number,
  code: MobileOneErrorCode,
  message: string,
  options?: {
    retryable?: boolean | undefined;
    retryAfterMs?: number | undefined;
    detail?: Record<string, string | number | boolean | null> | undefined;
    extraHeaders?: MobileHeaderPairs | undefined;
  },
): Extract<MobileOneBackendReply, { kind: 'json' }> {
  const body: MobileOneErrorBody = {
    code,
    message,
    retryable: options?.retryable ?? false,
    ...(options?.retryAfterMs !== undefined ? { retryAfterMs: options.retryAfterMs } : {}),
    ...(options?.detail ? { detail: options.detail } : {}),
  };
  const extra: (readonly [string, string])[] = [...(options?.extraHeaders ?? [])];
  if (options?.retryAfterMs !== undefined) {
    extra.push(['Retry-After', String(Math.max(1, Math.ceil(options.retryAfterMs / 1000)))]);
  }
  return encodeJson(status, body, extra);
}

function toLoudnessReading(
  track: MobileOneCatalogTrackRecord,
  lookup: MobileOneLoudnessLookupRecord,
): MobileOneLoudnessReading {
  if (!lookup.found || typeof lookup.integratedLufs !== 'number' || !Number.isFinite(lookup.integratedLufs)) {
    return {
      status: 'unmeasured',
      integratedLufs: null,
      truePeakDbtp: null,
      albumIntegratedLufs: null,
      albumTruePeakDbtp: null,
      measurementRevision: null,
      analyzedAt: null,
    };
  }
  const truePeak = typeof lookup.truePeakDbtp === 'number' && Number.isFinite(lookup.truePeakDbtp) ? lookup.truePeakDbtp : null;
  const albumLufs = typeof lookup.albumIntegratedLufs === 'number' && Number.isFinite(lookup.albumIntegratedLufs) ? lookup.albumIntegratedLufs : null;
  const albumPeak = typeof lookup.albumTruePeakDbtp === 'number' && Number.isFinite(lookup.albumTruePeakDbtp) ? lookup.albumTruePeakDbtp : null;
  const analyzedAt = typeof lookup.analyzedAt === 'number' && Number.isSafeInteger(lookup.analyzedAt) ? lookup.analyzedAt : null;
  const revDigest = createHash('sha256')
    .update(
      JSON.stringify([
        track.trackId,
        track.contentRevision,
        track.cueRange,
        lookup.fileSignature ?? null,
        lookup.integratedLufs,
        truePeak,
        albumLufs,
        albumPeak,
        analyzedAt,
      ]),
    )
    .digest('hex');
  return {
    status: 'measured',
    integratedLufs: lookup.integratedLufs,
    truePeakDbtp: truePeak,
    albumIntegratedLufs: albumLufs,
    albumTruePeakDbtp: albumPeak,
    measurementRevision: `lm:${revDigest}`,
    analyzedAt,
  };
}

function toFileDescriptor(track: MobileOneCatalogTrackRecord): OneOriginalFileDescriptor | null {
  if (
    track.source !== 'local' ||
    !track.available ||
    !track.localTrackUuid ||
    !track.assetId ||
    !track.fileRevision ||
    !track.sourceRootPath ||
    !track.relativePath
  ) {
    return null;
  }
  return {
    datasetId: track.datasetId,
    trackId: track.trackId,
    localTrackUuid: track.localTrackUuid,
    assetId: track.assetId,
    versionId: track.versionId,
    contentRevision: track.contentRevision,
    fileRevision: track.fileRevision,
    sourceRootPath: track.sourceRootPath,
    relativePath: track.relativePath,
    isCueSegment: track.isCueSegment,
    audio: track.audio,
    durationMs: track.durationMs,
    ...(track.sourceRootIdentity !== undefined ? { sourceRootIdentity: track.sourceRootIdentity } : {}),
    ...(track.expectedFileSignature !== undefined ? { expectedFileSignature: track.expectedFileSignature } : {}),
  };
}

export function createMobileOneBackend(options: {
  auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'>;
  family?: FamilyDirectory;
  store: OneSyncStore;
  port: MobileOnePort;
  relayPort?: MobileOneRelayPort;
  physicalArchiveBridge?: MobileOnePhysicalTapeArchiveBridge;
  collectionStockProvider?: MobileOneCollectionTapeStockProvider;
  coverArtworkResolver?: MobileOneBackendCoverArtworkResolver;
  personalPlaylistProvider?: MobileOnePersonalPlaylistProvider;
  daily35Provider?: MobileOneDaily35Provider;
  onlineSearchProvider?: MobileOneOnlineSearchProvider;
  trialAllowlist?: OneTrialAllowlistController;
  enabled?: () => boolean;
  maxConcurrentDownloads?: number;
  assertCurrent(): void;
}): MobileOneBackend {
  const originals = new OneOriginalService(options.store, {
    maxConcurrentDownloads: options.maxConcurrentDownloads ?? MOBILE_ONE_LIMITS.maxConcurrentDownloads,
  });
  const inFlightRelayControlOps: InFlightRelayControlOpsMap = new Map();

  // Fingerprint-validated skeleton snapshot cache: avoids repeating full-library `findTracksByRecordingIds`
  // across multi-page inbox pagination while STILL detecting EVERY external heart/pref/catalog/store change immediately!
  const skeletonSnapshotCache = new Map<
    string,
    {
      readonly fingerprint: string;
      readonly storeRevision: string;
      readonly inboxRevision: string;
      readonly skeletons: readonly InboxItemSkeleton[];
    }
  >();
  const MAX_SKELETON_CACHE_ENTRIES = 16;

  // Bounded LRU header probe cache for page-scoped lightweight WAV codec verification when
  // `rowToCatalogTrack` left a WAV with generic codec (`WAV`/`WAVE`/`UNKNOWN`, e.g., when
  // `headerPeekBudget` was exhausted across >32 un-scanned WAV hearts). Never caches
  // `missing_or_unreadable`, performs ZERO full-file reads, ZERO SHA-256 hashing, and ZERO
  // disk opens for tracks that already carry an explicit codec (`PCM` / `PCM_FLOAT` / `IEEE_FLOAT` / `FLAC`).
  const lightWavHeaderCache = new Map<string, OneAudioHeaderProbeResult>();
  const MAX_LIGHT_WAV_HEADER_CACHE = 2000;

  function probeLightWavHeaderCached(desc: OneOriginalFileDescriptor): OneAudioHeaderProbeResult {
    const cap = desc.sourceRootIdentity?.capability;
    const rootIdentityPart = cap
      ? `${cap.dev}|${cap.ino}|${cap.readonlyRemountProof?.evidenceSha256 ?? ''}|${desc.expectedFileSignature ?? ''}`
      : 'legacy';
    const key = `${desc.datasetId}|${desc.assetId}|${desc.fileRevision}|${desc.sourceRootPath}|${desc.relativePath}|${rootIdentityPart}`;
    const hit = lightWavHeaderCache.get(key);
    if (hit !== undefined) {
      lightWavHeaderCache.delete(key);
      lightWavHeaderCache.set(key, hit);
      return hit;
    }
    const probed = probeOriginalAudioHeaderFromAuthorizedPathSync(
      desc.sourceRootPath,
      desc.relativePath,
      desc.audio.container,
    );
    if (probed.kind !== 'missing_or_unreadable') {
      if (lightWavHeaderCache.size >= MAX_LIGHT_WAV_HEADER_CACHE) {
        const oldest = lightWavHeaderCache.keys().next().value;
        if (oldest !== undefined) lightWavHeaderCache.delete(oldest);
      }
      lightWavHeaderCache.set(key, probed);
    }
    return probed;
  }

  function scopeCacheKey(scope: OneDeviceScope): string {
    return `${scope.datasetId}|${scope.memberId}|${scope.deviceId}|${scope.deviceEpoch}`;
  }

  function evictSkeletonCacheForDevice(datasetId: string, deviceId: string, maxEpoch: number): void {
    for (const k of [...skeletonSnapshotCache.keys()]) {
      const [ds, , dev, ep] = k.split('|');
      if (ds === datasetId && dev === deviceId && Number(ep) <= maxEpoch) {
        skeletonSnapshotCache.delete(k);
      }
    }
  }

  const isEnabled = (): boolean => (options.enabled ? options.enabled() : true);

  function isTrialAllowlistPermittedBusinessRoute(method: string, pathname: string): boolean {
    if (method === 'GET') {
      return (
        pathname === INBOX_PATH ||
        pathname === CATALOG_DELTA_PATH ||
        ORIGINAL_META_RE.test(pathname) ||
        ORIGINAL_FILE_RE.test(pathname) ||
        ARTWORK_ITEM_RE.test(pathname) ||
        TRACK_LYRICS_RE.test(pathname)
      );
    }
    if (method === 'POST') {
      return (
        pathname === INBOX_RECEIPTS_PATH ||
        pathname === INBOX_RECEIPTS_BATCH_PATH ||
        pathname === EDITIONS_PATH ||
        pathname === LOUDNESS_BATCH_PATH ||
        pathname === ARTWORK_BATCH_PATH ||
        pathname === LYRICS_BATCH_PATH
      );
    }
    return false;
  }

  /**
   * Trial-allowlist-only inbox builder:
   * - NEVER queries member hearts (`listMemberHearts`) and NEVER scans the full library!
   * - Looks up ONLY the <= 6 pinned `localTrackUuid`s, then verifies exact catalog identity
   *   (`datasetId`, `localTrackUuid`, `assetId`, `fileRevision`, `versionId`, `contentRevision`, `trackId`, `recordingId`).
   */
  async function buildTrialAllowlistInboxSkeletons(
    scope: OneDeviceScope,
    policy: OneTrialAllowlistPolicy,
    signal: AbortSignal,
  ): Promise<InboxItemSkeleton[]> {
    const lookupIds = policy.entries.map((e) => e.localTrackUuid);
    const [found, receiptsMap] = await Promise.all([
      options.port.findTracksByIds(scope.datasetId, lookupIds, signal),
      Promise.resolve(options.store.getAllReceiptsMap(scope)),
    ]);
    const matchedBySlot = new Map<number, MobileOneCatalogTrackRecord>();
    for (const track of found) {
      const entry = matchCatalogTrackToTrialAllowlist(policy, track);
      if (entry && !matchedBySlot.has(entry.slot)) {
        matchedBySlot.set(entry.slot, track);
      }
    }

    const skeletons: InboxItemSkeleton[] = [];
    for (const entry of policy.entries) {
      const matched = matchedBySlot.get(entry.slot) ?? null;
      const retention: MobileOneRetentionReason = {
        kind: 'manual_send',
        refId: ONE_TRIAL_ALLOWLIST_RETENTION_REF_ID,
        createdAt: policy.createdAtMs,
      };
      if (!matched) {
        const fallbackItemId = entry.versionId
          ? oneEditionItemId(entry.versionId)
          : `trial:${policy.policySha256.slice(0, 12)}:${entry.slot}`;
        const receipt = receiptsMap.get(fallbackItemId) ?? {
          state: 'queued' as const,
          receivedBytes: 0,
          verifiedSha256: null,
          devicePlayable: false,
          errorCode: null,
          updatedAt: policy.createdAtMs,
        };
        skeletons.push({
          itemId: fallbackItemId,
          recordingId: entry.recordingId,
          heartRevision: null,
          trackId: entry.trackId,
          versionId: entry.versionId,
          contentRevision: entry.contentRevision,
          fileRevision: entry.fileRevision,
          resolutionState: 'specified_version_unavailable',
          selectedTrack: null,
          ambiguousTracks: [],
          candidateFingerprint: `trial-missing:${policy.policySha256.slice(0, 12)}:${entry.slot}`,
          retentionReasons: [retention],
          receipt,
          updatedAt: policy.createdAtMs + (policy.maxEntries - entry.slot),
        });
        continue;
      }

      const itemId = oneEditionItemId(matched.versionId);
      const elig = classifyTrackMetadataEligibility(matched);
      let resolutionState: MobileOneResolutionState;
      if (elig.eligible) {
        resolutionState = 'resolved_original';
      } else if (elig.reason === 'unsupported_format') {
        resolutionState = 'unsupported_format';
      } else {
        resolutionState = 'source_unavailable';
      }
      const receipt = receiptsMap.get(itemId) ?? {
        state: 'queued' as const,
        receivedBytes: 0,
        verifiedSha256: null,
        devicePlayable: false,
        errorCode: null,
        updatedAt: policy.createdAtMs,
      };
      skeletons.push({
        itemId,
        recordingId: matched.recordingId,
        heartRevision: null,
        trackId: matched.trackId,
        versionId: matched.versionId,
        contentRevision: matched.contentRevision,
        fileRevision: matched.fileRevision,
        resolutionState,
        selectedTrack: resolutionState === 'resolved_original' ? matched : null,
        ambiguousTracks: [],
        candidateFingerprint: `trial:${policy.policySha256.slice(0, 12)}:${matched.trackId}|${matched.versionId}|${matched.contentRevision}|${matched.fileRevision ?? ''}|${matched.available ? 1 : 0}`,
        retentionReasons: [retention],
        receipt,
        updatedAt: policy.createdAtMs + (policy.maxEntries - entry.slot),
      });
    }
    return skeletons;
  }

  async function buildTrackEdition(
    track: MobileOneCatalogTrackRecord,
    signal: AbortSignal,
    computeDigest: boolean,
    heartRevision?: string | null,
    fetchLoudness = true,
  ): Promise<MobileOneTrackEdition> {
    const loudnessLookup = fetchLoudness
      ? await options.port.getLoudness(track, signal)
      : { found: false };
    const loudness = toLoudnessReading(track, loudnessLookup);
    if (track.source !== 'local') {
      return {
        datasetId: track.datasetId,
        source: track.source,
        trackId: track.trackId,
        localTrackUuid: null,
        sourceItemId: track.sourceItemId,
        recordingId: track.recordingId,
        versionId: track.versionId,
        contentRevision: track.contentRevision,
        fileRevision: null,
        title: track.title,
        artists: [...track.artists],
        album: track.album,
        albumArtist: track.albumArtist,
        ...(track.albumId !== undefined ? { albumId: track.albumId } : {}),
        ...(track.artworkId !== undefined ? { artworkId: track.artworkId } : {}),
        editionLabel: track.editionLabel,
        durationMs: track.durationMs,
        audio: track.audio,
        isCueSegment: false,
        cueRange: null,
        original: {
          eligible: false,
          ineligibleReason: 'online_only',
          byteSize: null,
          sha256: null,
          contentType: null,
          processingMode: 'none',
        },
        loudness,
        ...(heartRevision !== undefined ? { heartRevision } : {}),
      };
    }

    const classified = classifyOneOriginalFormat(track.audio, track.isCueSegment);
    let original: MobileOneTrackEdition['original'];
    let resolvedAudio = track.audio;
    let resolvedDurationMs = track.durationMs;
    let resolvedEditionLabel = track.editionLabel;
    if (!classified.eligible) {
      original = {
        eligible: false,
        ineligibleReason: classified.reason,
        byteSize: null,
        sha256: null,
        contentType: null,
        processingMode: 'none',
      };
    } else {
      const desc = toFileDescriptor(track);
      if (!desc) {
        original = {
          eligible: false,
          ineligibleReason: 'source_unavailable',
          byteSize: null,
          sha256: null,
          contentType: null,
          processingMode: 'none',
        };
      } else if (computeDigest) {
        try {
          const meta = await originals.prepareOriginalMeta(desc, { signal });
          const hdr = meta.audioHeader;
          const nextSampleRate = hdr?.sampleRateHz ?? track.audio.sampleRateHz;
          const nextBits = hdr?.bitsPerSample ?? track.audio.bitsPerSample;
          const nextChannels = hdr?.channels ?? track.audio.channels;
          const nextTotalFrames = meta.totalFrames ?? hdr?.totalFrames ?? track.audio.totalFrames ?? null;
          const nextBitrate = track.audio.bitrateKbps ?? hdr?.bitrateKbps ?? null;
          const curCodecUpper = track.audio.codec.trim().toUpperCase();
          const nextCodec =
            hdr?.codec && (!curCodecUpper || curCodecUpper === 'UNKNOWN' || curCodecUpper === 'WAV' || curCodecUpper === 'WAVE')
              ? hdr.codec
              : track.audio.codec;
          resolvedAudio = {
            ...track.audio,
            codec: nextCodec,
            sampleRateHz: nextSampleRate,
            bitsPerSample: nextBits,
            channels: nextChannels,
            bitrateKbps: nextBitrate,
            totalFrames: nextTotalFrames,
            lossless: hdr ? hdr.lossless : track.audio.lossless,
          };
          resolvedDurationMs = track.durationMs ?? hdr?.durationMs ?? null;
          if ((track.audio.sampleRateHz === null || track.audio.bitsPerSample === null) && (nextSampleRate || nextBits)) {
            const parts: string[] = [];
            if (nextSampleRate) {
              const khz = nextSampleRate / 1000;
              parts.push(`${Number.isInteger(khz) ? khz : Number(khz.toFixed(1))}kHz`);
            }
            if (nextBits) parts.push(`${nextBits}-bit`);
            parts.push(resolvedAudio.container);
            resolvedEditionLabel = parts.join(' · ');
          }
          original = {
            eligible: true,
            ineligibleReason: null,
            byteSize: meta.byteSize,
            sha256: meta.sha256,
            contentType: meta.contentType,
            processingMode: 'direct_original',
          };
        } catch (err) {
          const reason = err instanceof OneOriginalError && typeof err.detail?.reason === 'string'
            ? (err.detail.reason as MobileOneTrackEdition['original']['ineligibleReason'])
            : 'source_unavailable';
          original = {
            eligible: false,
            ineligibleReason: reason,
            byteSize: null,
            sha256: null,
            contentType: null,
            processingMode: 'none',
          };
        }
      } else {
        let lightSourceAvailable = true;
        if (desc.sourceRootIdentity?.hasPhysicalIdentity) {
          lightSourceAvailable = await verifyOneSourceCatalogFileAvailableAsync(
            desc.sourceRootIdentity,
            desc.relativePath,
            desc.expectedFileSignature,
          );
        }
        if (!lightSourceAvailable) {
          original = {
            eligible: false,
            ineligibleReason: 'source_unavailable',
            byteSize: null,
            sha256: null,
            contentType: null,
            processingMode: 'none',
          };
        } else {
          const curCodecUpper = track.audio.codec.trim().toUpperCase();
          const isGenericWavCodec =
            classified.format === 'wav' &&
            (!curCodecUpper || curCodecUpper === 'UNKNOWN' || curCodecUpper === 'WAV' || curCodecUpper === 'WAVE');
          if (isGenericWavCodec) {
            const probed = probeLightWavHeaderCached(desc);
            if (probed.kind === 'parsed') {
              const hdr = probed.header;
              const nextSampleRate = hdr.sampleRateHz ?? track.audio.sampleRateHz;
              const nextBits = hdr.bitsPerSample ?? track.audio.bitsPerSample;
              const nextChannels = hdr.channels ?? track.audio.channels;
              const nextTotalFrames = hdr.totalFrames ?? track.audio.totalFrames ?? null;
              const nextBitrate = track.audio.bitrateKbps ?? hdr.bitrateKbps ?? null;
              const nextCodec = hdr.codec ?? track.audio.codec;
              resolvedAudio = {
                ...track.audio,
                codec: nextCodec,
                sampleRateHz: nextSampleRate,
                bitsPerSample: nextBits,
                channels: nextChannels,
                bitrateKbps: nextBitrate,
                totalFrames: nextTotalFrames,
                lossless: hdr.lossless,
              };
              resolvedDurationMs = track.durationMs ?? hdr.durationMs ?? null;
              if ((track.audio.sampleRateHz === null || track.audio.bitsPerSample === null) && (nextSampleRate || nextBits)) {
                const parts: string[] = [];
                if (nextSampleRate) {
                  const khz = nextSampleRate / 1000;
                  parts.push(`${Number.isInteger(khz) ? khz : Number(khz.toFixed(1))}kHz`);
                }
                if (nextBits) parts.push(`${nextBits}-bit`);
                parts.push(resolvedAudio.container);
                resolvedEditionLabel = parts.join(' · ');
              }
              original = {
                eligible: true,
                ineligibleReason: null,
                byteSize: null,
                sha256: null,
                contentType: classified.contentType,
                processingMode: 'direct_original',
              };
            } else if (probed.kind === 'unsupported_wav_codec') {
              resolvedAudio = { ...track.audio, codec: probed.codec, lossless: false };
              original = {
                eligible: false,
                ineligibleReason: 'unsupported_format',
                byteSize: null,
                sha256: null,
                contentType: null,
                processingMode: 'none',
              };
            } else if (probed.kind === 'unparsed') {
              resolvedAudio = { ...track.audio, codec: 'UNKNOWN_WAV', lossless: false };
              original = {
                eligible: false,
                ineligibleReason: 'unsupported_format',
                byteSize: null,
                sha256: null,
                contentType: null,
                processingMode: 'none',
              };
            } else {
              // `missing_or_unreadable`: NEVER coerce codec to `'PCM'` and preserve `source_unavailable`!
              original = {
                eligible: false,
                ineligibleReason: 'source_unavailable',
                byteSize: null,
                sha256: null,
                contentType: null,
                processingMode: 'none',
              };
            }
          } else {
            original = {
              eligible: true,
              ineligibleReason: null,
              byteSize: null,
              sha256: null,
              contentType: classified.contentType,
              processingMode: 'direct_original',
            };
          }
        }
      }
    }

    return {
      datasetId: track.datasetId,
      source: track.source,
      trackId: track.trackId,
      localTrackUuid: track.localTrackUuid,
      sourceItemId: track.sourceItemId,
      recordingId: track.recordingId,
      versionId: track.versionId,
      contentRevision: track.contentRevision,
      fileRevision: track.fileRevision,
      title: track.title,
      artists: [...track.artists],
      album: track.album,
      albumArtist: track.albumArtist,
      ...(track.albumId !== undefined ? { albumId: track.albumId } : {}),
      ...(track.artworkId !== undefined ? { artworkId: track.artworkId } : {}),
      ...(track.artworkRevision !== undefined ? { artworkRevision: track.artworkRevision } : {}),
      ...(track.artworkSha256 !== undefined ? { artworkSha256: track.artworkSha256 } : {}),
      ...(track.discNumber !== undefined ? { discNumber: track.discNumber } : {}),
      ...(track.trackNumber !== undefined ? { trackNumber: track.trackNumber } : {}),
      ...(track.year !== undefined ? { year: track.year } : {}),
      ...(track.releaseEdition !== undefined ? { releaseEdition: track.releaseEdition } : {}),
      ...(track.addedAt !== undefined ? { addedAt: track.addedAt } : {}),
      ...(track.addedAtMs !== undefined ? { addedAtMs: track.addedAtMs } : {}),
      ...(track.addedAtSource !== undefined ? { addedAtSource: track.addedAtSource } : {}),
      editionLabel: resolvedEditionLabel,
      durationMs: resolvedDurationMs,
      audio: resolvedAudio,
      isCueSegment: track.isCueSegment,
      cueRange: track.cueRange,
      original,
      loudness,
      ...(heartRevision !== undefined ? { heartRevision } : {}),
    };
  }

  function classifyTrackMetadataEligibility(track: MobileOneCatalogTrackRecord): {
    eligible: true;
    contentType: string;
  } | {
    eligible: false;
    reason: NonNullable<MobileOneTrackEdition['original']['ineligibleReason']>;
  } {
    if (track.source !== 'local') {
      return { eligible: false, reason: 'online_only' };
    }
    const classified = classifyOneOriginalFormat(track.audio, track.isCueSegment);
    if (!classified.eligible) {
      return { eligible: false, reason: classified.reason };
    }
    if (!toFileDescriptor(track)) {
      return { eligible: false, reason: 'source_unavailable' };
    }
    if (!isOneSourceFileSignatureCompatibleWithRoot(track.sourceRootIdentity, track.expectedFileSignature)) {
      return { eligible: false, reason: 'source_unavailable' };
    }
    return { eligible: true, contentType: classified.contentType };
  }

  function resolveRawHeartEditionDecision(
    candidates: readonly MobileOneCatalogTrackRecord[],
    explicitPref: { trackId: string; versionId: string; contentRevision: string } | null,
    heartSources?: readonly { sourceKind: string }[],
  ): {
    resolutionState: MobileOneResolutionState;
    selected: MobileOneCatalogTrackRecord | null;
    preservedEdition: MobileOneCatalogTrackRecord | null;
    ambiguousCandidates: MobileOneCatalogTrackRecord[];
    candidateFingerprint: string;
  } {
    const candidateFingerprint = [...candidates]
      .map((c) => `${c.trackId}|${c.versionId}|${c.contentRevision}|${c.fileRevision ?? ''}|${c.available ? 1 : 0}`)
      .sort()
      .join(';');

    const annotated = candidates.map((c) => ({ track: c, elig: classifyTrackMetadataEligibility(c) }));
    const eligibleLocals = annotated.filter((a) => a.track.source === 'local' && a.elig.eligible).map((a) => a.track);
    const formatEligibleAuthorizedLocals = annotated
      .filter(
        (a) =>
          a.track.source === 'local' &&
          a.track.rootAuthorized &&
          !a.track.isCueSegment &&
          classifyOneOriginalFormat(a.track.audio, false).eligible,
      )
      .map((a) => a.track);

    if (explicitPref) {
      const exact = annotated.find(
        (a) => a.track.trackId === explicitPref.trackId && a.track.versionId === explicitPref.versionId,
      );
      if (exact && exact.elig.eligible) {
        return {
          resolutionState: 'resolved_original',
          selected: exact.track,
          preservedEdition: exact.track,
          ambiguousCandidates: [],
          candidateFingerprint,
        };
      }
      if (
        exact &&
        exact.track.source === 'local' &&
        exact.track.rootAuthorized &&
        !exact.elig.eligible &&
        exact.elig.reason === 'source_unavailable'
      ) {
        // 指定同版仍存在于已授权启用库中，仅因重挂未确认/来源暂缺不可取：保留同版身份与可恢复暂缺，绝不代换兄弟版！
        return {
          resolutionState: 'source_unavailable',
          selected: null,
          preservedEdition: exact.track,
          ambiguousCandidates: [],
          candidateFingerprint,
        };
      }
      // 严禁按歌名或其它版本自动代换！
      return {
        resolutionState: 'specified_version_unavailable',
        selected: null,
        preservedEdition: null,
        ambiguousCandidates: [],
        candidateFingerprint,
      };
    }
    if (eligibleLocals.length === 1 && formatEligibleAuthorizedLocals.length >= 2) {
      // 同录另一已授权本地版本仅暂时不可用（如重挂未确认），严禁越过选版自动改用另一兄弟版！
      return {
        resolutionState: 'edition_selection_required',
        selected: null,
        preservedEdition: null,
        ambiguousCandidates: [...formatEligibleAuthorizedLocals],
        candidateFingerprint,
      };
    }
    if (eligibleLocals.length === 1) {
      return {
        resolutionState: 'resolved_original',
        selected: eligibleLocals[0]!,
        preservedEdition: eligibleLocals[0]!,
        ambiguousCandidates: [],
        candidateFingerprint,
      };
    }
    if (eligibleLocals.length >= 2) {
      return {
        resolutionState: 'edition_selection_required',
        selected: null,
        preservedEdition: null,
        ambiguousCandidates: [...eligibleLocals],
        candidateFingerprint,
      };
    }
    if (candidates.some((c) => c.source === 'netease')) {
      return { resolutionState: 'online_only', selected: null, preservedEdition: null, ambiguousCandidates: [], candidateFingerprint };
    }
    if (
      annotated.some(
        (a) =>
          a.track.source === 'local' &&
          a.track.available &&
          !a.elig.eligible &&
          (a.elig.reason === 'unsupported_format' ||
            a.elig.reason === 'cue_segment_not_yet_supported' ||
            a.elig.reason === 'dsd_raw_not_yet_supported'),
      )
    ) {
      return { resolutionState: 'unsupported_format', selected: null, preservedEdition: null, ambiguousCandidates: [], candidateFingerprint };
    }
    if (candidates.length === 0 && heartSources?.some((s) => s.sourceKind === 'netease')) {
      return { resolutionState: 'online_only', selected: null, preservedEdition: null, ambiguousCandidates: [], candidateFingerprint };
    }
    return {
      resolutionState: 'source_unavailable',
      selected: null,
      preservedEdition: formatEligibleAuthorizedLocals.length === 1 ? formatEligibleAuthorizedLocals[0]! : null,
      ambiguousCandidates: [],
      candidateFingerprint,
    };
  }

  function requireIdempotencyKey(headers: MobileHeaderPairs): string {
    const key = headerValue(headers, 'idempotency-key');
    if (!key || !isMobileOneIdempotencyKey(key)) {
      throw new OneOriginalError(400, 'IDEMPOTENCY_KEY_REQUIRED', '写操作必须携带合法的 Idempotency-Key 请求头。');
    }
    return key;
  }

  function resolveTargetDeviceScope(
    callerScope: OneDeviceScope,
    requestedTargetDeviceId: string | undefined,
  ): OneDeviceScope {
    if (!requestedTargetDeviceId || requestedTargetDeviceId === callerScope.deviceId) {
      return callerScope;
    }
    if (!options.family) {
      throw new OneOriginalError(403, 'MEMBER_MISMATCH', '未启用家庭成员目录，无法跨设备指定目标。');
    }
    const memberDevices = options.family.devicesForMember(callerScope.memberId);
    const match = memberDevices.find((d) => d.deviceId === requestedTargetDeviceId && !d.pendingTransfer);
    if (!match) {
      throw new OneOriginalError(403, 'MEMBER_MISMATCH', '目标 Mousa One 设备不存在或未绑定到当前成员。');
    }
    return {
      datasetId: callerScope.datasetId,
      memberId: callerScope.memberId,
      deviceId: match.deviceId,
      deviceEpoch: match.deviceEpoch,
    };
  }

  /**
   * Phase 1 (metadata-only, O(hearts) memory, ZERO loudness lookups & ZERO file/digest I/O):
   * Uses a fingerprint-validated snapshot cache keyed on `(scope, storeRevision, libraryRevision,
   * heartsFingerprint, prefsFingerprint, storedItemsMetaFingerprint)` so multi-page pagination
   * reuses already-resolved catalog skeletons without repeating O(N) catalog joins while STILL
   * immediately detecting ANY external heart, preference, catalog, or retention change!
   */
  async function buildInboxSkeletons(
    scope: OneDeviceScope,
    signal: AbortSignal,
  ): Promise<InboxItemSkeleton[]> {
    const [hearts, libraryRevision, storedItems] = await Promise.all([
      options.port.listMemberHearts(scope.memberId, signal),
      options.port.getLibraryRevision(scope.datasetId),
      Promise.resolve(options.store.listStoredInboxItems(scope)),
    ]);
    const prefs = options.store.listHeartEditionPrefs(scope.datasetId, scope.memberId);
    const receiptsMap = options.store.getAllReceiptsMap(scope);
    const storeRevision = options.store.getInboxRevision(scope);

    // Fingerprint covering every external & local factor that can change inbox membership/editions/order
    const validationFingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          storeRevision,
          libraryRevision,
          hearts.map((h) => [
            h.recording.recordingId,
            h.updatedAt,
            h.sources.map((s) => `${s.sourceKind}:${s.sourceEntityId}:${s.likedAt ?? 0}`).sort(),
          ]),
          [...prefs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, p]) => [k, p.trackId, p.versionId, p.contentRevision]),
          storedItems.map((si) => [
            si.itemId,
            si.trackId,
            si.versionId,
            si.contentRevision,
            si.updatedAt,
            si.retentions.map((r) => `${r.kind}:${r.refId}`),
          ]),
        ]),
      )
      .digest('hex');

    const cacheKey = scopeCacheKey(scope);
    const cached = skeletonSnapshotCache.get(cacheKey);
    if (cached && cached.fingerprint === validationFingerprint) {
      // Cache hit: zero `findTracksByRecordingIds` / `findTracksByIds` calls; only refresh live receipt state!
      return cached.skeletons.map((sk) => {
        const liveReceipt = receiptsMap.get(sk.itemId);
        return liveReceipt ? { ...sk, receipt: liveReceipt } : sk;
      });
    }

    const heartsByRec = new Map(hearts.map((h) => [h.recording.recordingId, h]));
    const heartRecordingIds = hearts.map((h) => h.recording.recordingId);
    const candidatesByRec = heartRecordingIds.length
      ? await options.port.findTracksByRecordingIds(scope.datasetId, heartRecordingIds, signal, hearts)
      : new Map<string, MobileOneCatalogTrackRecord[]>();

    const mergedByItemId = new Map<string, InboxItemSkeleton>();

    // 1. Project member hearts using metadata-only edition resolution (single SQLite query via receiptsMap!)
    for (const heart of hearts) {
      const recId = heart.recording.recordingId;
      const pref = prefs.get(recId) ?? null;
      const heartRev = computeHeartRevision(scope.datasetId, scope.memberId, recId, heart, pref);
      const rawCandidates = candidatesByRec.get(recId) ?? [];
      const decision = resolveRawHeartEditionDecision(rawCandidates, pref, heart.sources);
      const knownEdition = decision.selected ?? decision.preservedEdition;
      const itemId = knownEdition
        ? oneEditionItemId(knownEdition.versionId)
        : oneUnresolvedHeartItemId(recId);
      const heartRetention: MobileOneRetentionReason = {
        kind: 'heart',
        refId: recId,
        createdAt: heart.firstObservedAt,
      };
      const savedReceipt = receiptsMap.get(itemId) ?? null;
      const receipt: MobileOneTransferReceipt = savedReceipt ?? {
        state: 'queued',
        receivedBytes: 0,
        verifiedSha256: null,
        devicePlayable: false,
        errorCode: null,
        updatedAt: heart.updatedAt,
      };

      const existing = mergedByItemId.get(itemId);
      if (existing) {
        mergedByItemId.set(itemId, {
          ...existing,
          retentionReasons: [...existing.retentionReasons, heartRetention],
          updatedAt: Math.max(existing.updatedAt, heart.updatedAt),
        });
      } else {
        mergedByItemId.set(itemId, {
          itemId,
          recordingId: recId,
          heartRevision: heartRev,
          trackId: knownEdition?.trackId ?? pref?.trackId ?? null,
          versionId: knownEdition?.versionId ?? pref?.versionId ?? null,
          contentRevision: knownEdition?.contentRevision ?? pref?.contentRevision ?? null,
          fileRevision: knownEdition?.fileRevision ?? null,
          resolutionState: decision.resolutionState,
          selectedTrack: decision.selected,
          ambiguousTracks: decision.ambiguousCandidates,
          candidateFingerprint: decision.candidateFingerprint,
          retentionReasons: [heartRetention],
          receipt,
          updatedAt: heart.updatedAt,
        });
      }
    }

    // 2. Merge stored manual_send / playlist_follow items (metadata-only)
    const manualTrackIds = [...new Set(storedItems.map((i) => i.trackId).filter((id): id is string => typeof id === 'string'))];
    const manualTrackMap = new Map<string, MobileOneCatalogTrackRecord>();
    if (manualTrackIds.length > 0) {
      const found = await options.port.findTracksByIds(scope.datasetId, manualTrackIds, signal);
      for (const track of found) manualTrackMap.set(track.trackId, track);
    }

    for (const stored of storedItems) {
      const nonHeartRetentions = stored.retentions.filter((r) => r.kind !== 'heart');
      if (nonHeartRetentions.length === 0) continue;
      const existing = mergedByItemId.get(stored.itemId);
      if (existing) {
        mergedByItemId.set(stored.itemId, {
          ...existing,
          retentionReasons: [...existing.retentionReasons, ...nonHeartRetentions],
          receipt: stored.receipt.updatedAt >= existing.receipt.updatedAt ? stored.receipt : existing.receipt,
          updatedAt: Math.max(existing.updatedAt, stored.updatedAt),
        });
        continue;
      }

      const rawTrack = stored.trackId ? manualTrackMap.get(stored.trackId) ?? null : null;
      const elig = rawTrack ? classifyTrackMetadataEligibility(rawTrack) : null;
      let resolutionState: MobileOneResolutionState;
      if (!rawTrack || (stored.versionId && rawTrack.versionId !== stored.versionId)) {
        resolutionState = 'specified_version_unavailable';
      } else if (elig?.eligible) {
        resolutionState = 'resolved_original';
      } else if (elig && !elig.eligible && elig.reason === 'online_only') {
        resolutionState = 'online_only';
      } else if (elig && !elig.eligible && elig.reason === 'unsupported_format') {
        resolutionState = 'unsupported_format';
      } else {
        resolutionState = 'source_unavailable';
      }

      const manualRecId = stored.recordingId ?? rawTrack?.recordingId ?? null;
      const manualHeartRev = manualRecId
        ? computeHeartRevision(
            scope.datasetId,
            scope.memberId,
            manualRecId,
            heartsByRec.get(manualRecId),
            prefs.get(manualRecId) ?? null,
          )
        : null;
      const candidateFingerprint = rawTrack
        ? `${rawTrack.trackId}|${rawTrack.versionId}|${rawTrack.contentRevision}|${rawTrack.fileRevision ?? ''}|${rawTrack.available ? 1 : 0}`
        : `missing:${stored.trackId ?? ''}:${stored.versionId ?? ''}`;
      mergedByItemId.set(stored.itemId, {
        itemId: stored.itemId,
        recordingId: manualRecId,
        heartRevision: manualHeartRev,
        trackId: stored.trackId,
        versionId: stored.versionId,
        contentRevision: rawTrack?.contentRevision ?? stored.contentRevision,
        fileRevision: rawTrack?.fileRevision ?? null,
        resolutionState,
        selectedTrack: resolutionState === 'resolved_original' ? rawTrack : null,
        ambiguousTracks: [],
        candidateFingerprint,
        retentionReasons: nonHeartRetentions,
        receipt: stored.receipt,
        updatedAt: stored.updatedAt,
      });
    }

    const sorted = [...mergedByItemId.values()].sort((a, b) => (b.updatedAt - a.updatedAt) || a.itemId.localeCompare(b.itemId));
    if (skeletonSnapshotCache.size >= MAX_SKELETON_CACHE_ENTRIES) {
      const oldest = skeletonSnapshotCache.keys().next().value;
      if (oldest !== undefined) skeletonSnapshotCache.delete(oldest);
    }
    skeletonSnapshotCache.set(cacheKey, {
      fingerprint: validationFingerprint,
      storeRevision,
      inboxRevision: computeInboxSnapshotRevision(storeRevision, sorted),
      skeletons: sorted,
    });
    return sorted;
  }

  /**
   * Phase 2 (page-scoped ONLY): Enriches only the current page's items.
   * - In default `detail=full` mode, selected `resolved_original` items load loudness & sidecar digest/STREAMINFO.
   * - In `detail=light` mode, skips per-item loudness & disk digest I/O so large-library paging stays purely metadata-bound.
   * - Unselected ambiguous candidates (`edition_selection_required`) always stay lightweight.
   */
  async function materializeInboxItem(
    skeleton: InboxItemSkeleton,
    signal: AbortSignal,
    lightweight = false,
    trialPolicy: OneTrialAllowlistPolicy | null = null,
  ): Promise<MobileOneInboxItem> {
    let edition: MobileOneTrackEdition | null = null;
    let resolutionState = skeleton.resolutionState;
    if (skeleton.resolutionState === 'resolved_original' && skeleton.selectedTrack) {
      const matchedAllowEntry = trialPolicy
        ? matchCatalogTrackToTrialAllowlist(trialPolicy, skeleton.selectedTrack)
        : null;
      if (trialPolicy && !matchedAllowEntry) {
        resolutionState = 'specified_version_unavailable';
      } else {
        const built = await buildTrackEdition(
          skeleton.selectedTrack,
          signal,
          !lightweight,
          skeleton.heartRevision,
          !lightweight,
        );
        if (built.original.eligible) {
          if (matchedAllowEntry && !lightweight) {
            const evCheck = verifyOriginalEvidenceAgainstAllowlistEntry(matchedAllowEntry, {
              sha256: built.original.sha256,
              byteSize: built.original.byteSize,
              totalFrames: built.audio.totalFrames,
            });
            if (!evCheck.ok) {
              resolutionState = 'specified_version_unavailable';
            } else {
              edition = built;
            }
          } else {
            edition = built;
          }
        } else {
          resolutionState = built.original.ineligibleReason === 'unsupported_format'
            ? 'unsupported_format'
            : 'source_unavailable';
        }
      }
    }

    const candidates: MobileOneTrackEdition[] = [];
    if (resolutionState === 'edition_selection_required') {
      for (const candidate of skeleton.ambiguousTracks) {
        candidates.push(await buildTrackEdition(candidate, signal, false, skeleton.heartRevision, false));
      }
    }

    return {
      itemId: skeleton.itemId,
      recordingId: skeleton.recordingId,
      heartRevision: skeleton.heartRevision,
      trackId: skeleton.trackId,
      versionId: skeleton.versionId,
      contentRevision: skeleton.contentRevision,
      resolutionState,
      edition,
      candidates,
      retentionReasons: skeleton.retentionReasons,
      receipt: skeleton.receipt,
      updatedAt: skeleton.updatedAt,
    };
  }

  /**
   * Atomically resolves ordered playlist entries against the local catalog and replaces
   * `playlist_follow(playlistId)` retentions + ordered/duplicate-preserving slots in `OneSyncStore`.
   */
  async function applyAuthoritativePlaylistFollow(
    targetScope: OneDeviceScope,
    req: {
      playlistId: string;
      playlistTitle: string;
      source: MobileOnePlaylistSource;
      sourceRevision?: string | null;
      items: readonly MobileOnePlaylistFollowItemInput[];
    },
    signal: AbortSignal,
  ): Promise<{
    replaced: ReturnType<OneSyncStore['replacePlaylistFollowSnapshot']>;
    accepted: MobileOnePlaylistFollowResponse['accepted'][number][];
    ambiguous: MobileOnePlaylistFollowResponse['ambiguous'][number][];
    unavailable: MobileOnePlaylistFollowResponse['unavailable'][number][];
  }> {
    const explicitTrackIds = [...new Set(req.items.map((i) => i.trackId).filter((id): id is string => typeof id === 'string'))];
    const recIds = [...new Set(req.items.map((i) => i.recordingId).filter((id): id is string => typeof id === 'string'))];
    const [foundByTrack, foundByRec] = await Promise.all([
      explicitTrackIds.length ? options.port.findTracksByIds(targetScope.datasetId, explicitTrackIds, signal) : Promise.resolve([]),
      recIds.length ? options.port.findTracksByRecordingIds(targetScope.datasetId, recIds, signal) : Promise.resolve(new Map<string, MobileOneCatalogTrackRecord[]>()),
    ]);
    const trackById = new Map<string, MobileOneCatalogTrackRecord>();
    for (const tr of foundByTrack) {
      trackById.set(tr.trackId, tr);
      if (tr.localTrackUuid) trackById.set(tr.localTrackUuid, tr);
      trackById.set(tr.sourceItemId, tr);
    }
    const prefs = options.store.listHeartEditionPrefs(targetScope.datasetId, targetScope.memberId);

    const accepted: MobileOnePlaylistFollowResponse['accepted'][number][] = [];
    const ambiguous: MobileOnePlaylistFollowResponse['ambiguous'][number][] = [];
    const unavailable: MobileOnePlaylistFollowResponse['unavailable'][number][] = [];
    const slots: OnePlaylistFollowSlotInput[] = [];

    for (const entry of req.items) {
      if (entry.trackId) {
        const track = trackById.get(entry.trackId);
        if (!track) {
          const reason = entry.trackId.startsWith('nt:') ? 'online_only' : 'NOT_FOUND';
          unavailable.push({ trackId: entry.trackId, recordingId: entry.recordingId ?? null, reason });
          slots.push({
            status: 'unavailable',
            inboxItemId: null,
            recordingId: entry.recordingId ?? null,
            trackId: entry.trackId,
            versionId: entry.versionId ?? null,
            contentRevision: entry.contentRevision ?? null,
            title: entry.title ?? null,
            artists: [],
            album: null,
            durationMs: null,
            reason,
          });
          continue;
        }
        if (
          (entry.versionId && track.versionId !== entry.versionId) ||
          (entry.contentRevision && track.contentRevision !== entry.contentRevision)
        ) {
          unavailable.push({ trackId: entry.trackId, recordingId: track.recordingId, reason: 'CONTENT_REVISION_MISMATCH' });
          slots.push({
            status: 'unavailable',
            inboxItemId: null,
            recordingId: track.recordingId,
            trackId: track.trackId,
            versionId: entry.versionId ?? track.versionId,
            contentRevision: entry.contentRevision ?? track.contentRevision,
            title: track.title ?? entry.title ?? null,
            artists: Array.isArray(track.artists) ? [...track.artists] : [],
            album: track.album ?? null,
            durationMs: track.durationMs ?? null,
            reason: 'CONTENT_REVISION_MISMATCH',
          });
          continue;
        }
        const elig = classifyTrackMetadataEligibility(track);
        if (!elig.eligible) {
          unavailable.push({ trackId: entry.trackId, recordingId: track.recordingId, reason: elig.reason });
          slots.push({
            status: 'unavailable',
            inboxItemId: null,
            recordingId: track.recordingId,
            trackId: track.trackId,
            versionId: track.versionId,
            contentRevision: track.contentRevision,
            title: track.title ?? entry.title ?? null,
            artists: Array.isArray(track.artists) ? [...track.artists] : [],
            album: track.album ?? null,
            durationMs: track.durationMs ?? null,
            reason: elig.reason,
          });
          continue;
        }
        const itemId = oneEditionItemId(track.versionId);
        accepted.push({
          itemId,
          trackId: track.trackId,
          versionId: track.versionId,
          contentRevision: track.contentRevision,
        });
        slots.push({
          status: 'resolved',
          inboxItemId: itemId,
          recordingId: track.recordingId,
          trackId: track.trackId,
          versionId: track.versionId,
          contentRevision: track.contentRevision,
          title: track.title ?? entry.title ?? null,
          artists: Array.isArray(track.artists) ? [...track.artists] : [],
          album: track.album ?? null,
          durationMs: track.durationMs ?? null,
          reason: null,
        });
      } else if (entry.recordingId) {
        const candidates = foundByRec.get(entry.recordingId) ?? [];
        const decision = resolveRawHeartEditionDecision(candidates, prefs.get(entry.recordingId) ?? null);
        if (decision.resolutionState === 'resolved_original' && decision.selected) {
          const sel = decision.selected;
          const itemId = oneEditionItemId(sel.versionId);
          accepted.push({
            itemId,
            trackId: sel.trackId,
            versionId: sel.versionId,
            contentRevision: sel.contentRevision,
          });
          slots.push({
            status: 'resolved',
            inboxItemId: itemId,
            recordingId: entry.recordingId,
            trackId: sel.trackId,
            versionId: sel.versionId,
            contentRevision: sel.contentRevision,
            title: sel.title ?? entry.title ?? null,
            artists: Array.isArray(sel.artists) ? [...sel.artists] : [],
            album: sel.album ?? null,
            durationMs: sel.durationMs ?? null,
            reason: null,
          });
        } else if (decision.resolutionState === 'edition_selection_required') {
          const candidateTrackIds = decision.ambiguousCandidates.map((c) => c.trackId);
          const first = decision.ambiguousCandidates[0];
          ambiguous.push({ recordingId: entry.recordingId, candidateCount: decision.ambiguousCandidates.length });
          slots.push({
            status: 'ambiguous',
            inboxItemId: null,
            recordingId: entry.recordingId,
            trackId: null,
            versionId: null,
            contentRevision: null,
            title: entry.title ?? first?.title ?? null,
            artists: Array.isArray(first?.artists) ? [...first.artists] : [],
            album: first?.album ?? null,
            durationMs: first?.durationMs ?? null,
            reason: 'edition_selection_required',
            candidateCount: decision.ambiguousCandidates.length,
            candidateTrackIds,
          });
          options.store.upsertOpenEditionConflict(targetScope, {
            playlistId: req.playlistId,
            playlistTitle: req.playlistTitle,
            recordingId: entry.recordingId,
            candidateTrackIds,
          });
        } else {
          unavailable.push({ trackId: null, recordingId: entry.recordingId, reason: decision.resolutionState });
          slots.push({
            status: 'unavailable',
            inboxItemId: null,
            recordingId: entry.recordingId,
            trackId: null,
            versionId: null,
            contentRevision: null,
            title: entry.title ?? null,
            artists: [],
            album: null,
            durationMs: null,
            reason: decision.resolutionState,
          });
        }
      }
    }

    const replaced = options.store.replacePlaylistFollowSnapshot(targetScope, {
      playlistId: req.playlistId,
      playlistTitle: req.playlistTitle,
      source: req.source,
      ...(req.sourceRevision !== undefined ? { sourceRevision: req.sourceRevision } : {}),
      slots,
    });
    return { replaced, accepted, ambiguous, unavailable };
  }

  /**
   * Automatically refreshes followed `source === 'personal'` playlists on home sync.
   * Never resurrects manually unfollowed playlists and NEVER clears on unavailable/stale sources!
   */
  async function refreshFollowedPersonalPlaylists(
    targetScope: OneDeviceScope,
    signal: AbortSignal,
    onlyPlaylistId?: string,
  ): Promise<void> {
    if (!options.personalPlaylistProvider) return;
    const follows = options.store
      .listPlaylistFollows(
        targetScope.datasetId,
        targetScope.memberId,
        targetScope.deviceId,
        targetScope.deviceEpoch,
      )
      .filter((f) => f.source === 'personal' && (!onlyPlaylistId || f.playlistId === onlyPlaylistId));
    for (const follow of follows) {
      const res = await options.personalPlaylistProvider
        .readAuthoritativePlaylist(
          {
            datasetId: targetScope.datasetId,
            memberId: targetScope.memberId,
            playlistId: follow.playlistId,
            knownSourceRevision: follow.sourceRevision ?? null,
          },
          signal,
        )
        .catch(() => ({ status: 'unavailable' as const, reason: 'provider_error' }));
      if (res.status === 'unchanged') {
        if (follow.syncState !== 'synced') {
          options.store.markPlaylistFollowSyncState(targetScope, follow.playlistId, 'synced');
        }
        continue;
      }
      if (res.status === 'unavailable') {
        options.store.markPlaylistFollowSyncState(targetScope, follow.playlistId, 'source_unavailable');
        continue;
      }
      if (res.status === 'stale') {
        options.store.markPlaylistFollowSyncState(targetScope, follow.playlistId, 'source_stale');
        continue;
      }
      if (res.status === 'deleted') {
        options.store.removePlaylistFollow(targetScope, follow.playlistId);
        continue;
      }
      await applyAuthoritativePlaylistFollow(
        targetScope,
        {
          playlistId: follow.playlistId,
          playlistTitle: res.playlistTitle,
          source: 'personal',
          sourceRevision: res.sourceRevision,
          items: res.items,
        },
        signal,
      );
    }
  }

  function encodeCaughtError(err: unknown): Extract<MobileOneBackendReply, { kind: 'json' }> {
    if (err instanceof OneOriginalError) {
      const extraHeaders: [string, string][] = [];
      if (err.status === 416 && typeof err.detail?.byteSize === 'number') {
        extraHeaders.push(['Content-Range', `bytes */${err.detail.byteSize}`]);
      }
      return encodeError(err.status, err.code, err.message, {
        retryable: err.retryable,
        retryAfterMs: err.retryAfterMs,
        detail: err.detail,
        extraHeaders,
      });
    }
    if (err instanceof Error && err.name === 'MobileOneCatalogUnavailableError') {
      const typed = err as { status?: number; code?: MobileOneErrorCode; retryable?: boolean; retryAfterMs?: number; detail?: Record<string, string | number | boolean | null> };
      return encodeError(typed.status ?? 503, typed.code ?? 'BUSY', err.message, {
        retryable: typed.retryable ?? true,
        retryAfterMs: typed.retryAfterMs ?? 2000,
        detail: typed.detail,
      });
    }
    if (err instanceof OneSyncConflictError) {
      const status =
        err.code === 'NOT_FOUND' || err.code === 'CONFLICT_NOT_FOUND' || err.code === 'PLAYLIST_NOT_FOUND'
          ? 404
          : err.code === 'RECEIPT_VERIFICATION_FAILED' ||
              err.code === 'INVALID_REQUEST' ||
              err.code === 'PLAYLIST_TRACK_LIMIT_EXCEEDED'
            ? 400
            : 409;
      const retryableCodes = new Set([
        'QUEUE_STAGING_INVALID',
        'PLAYLIST_REVISION_CONFLICT',
        'RELAY_UPLOAD_SESSION_INVALID',
        'RELAY_UPLOAD_OFFSET_MISMATCH',
        'RELAY_UPLOAD_INCOMPLETE',
      ]);
      return encodeError(status, err.code, err.message, {
        ...(retryableCodes.has(err.code) ? { retryable: true } : {}),
        detail: err.detail,
      });
    }
    if (err instanceof Error && err.name === 'MousaHeartIdempotencyConflictError') {
      return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的红心请求载荷。');
    }
    if (err instanceof MobileServiceError) {
      const code: MobileOneErrorCode =
        err.status === 401
          ? 'UNAUTHORIZED'
          : err.status === 403
            ? 'DEVICE_REVOKED'
            : err.status === 409
              ? 'SOURCE_CHANGED'
              : err.status === 429
                ? 'ONE_TRANSFER_BUSY'
                : 'BUSY';
      return encodeError(err.status, code, '请求处理失败。', { retryable: err.retryable, retryAfterMs: err.retryAfterMs });
    }
    return encodeError(503, 'BUSY', 'Mousa One 同步服务暂时繁忙，请稍后重试。', { retryable: true });
  }

  return {
    encodePreSendError(err: unknown): Extract<MobileOneBackendReply, { kind: 'json' }> | null {
      if (
        err instanceof OneOriginalError
        || err instanceof OneSyncConflictError
        || err instanceof MobileServiceError
        || (err instanceof Error && err.name === 'MousaHeartIdempotencyConflictError')
      ) {
        return encodeCaughtError(err);
      }
      return null;
    },

    onDeviceRevoked(datasetId: string, deviceId: string, revokedEpoch: number): void {
      evictSkeletonCacheForDevice(datasetId, deviceId, revokedEpoch);
      options.relayPort?.onDeviceRevoked?.(datasetId, deviceId, revokedEpoch);
      options.store.purgeDeviceEpochsUpTo(datasetId, deviceId, revokedEpoch);
    },

    close(): void {
      // `options.store` 生命周期归宿主统一管理，避免移动服务重启或换绑排空时误关共享存储句柄。
    },

    async dispatch(input): Promise<MobileOneBackendReply> {
      try {
        options.assertCurrent();
        if (!isEnabled()) {
          return encodeError(503, 'ONE_FEATURE_DISABLED', 'Mousa One 同步扩展当前已关闭。');
        }
        if (!input.accessToken) {
          return encodeError(401, 'UNAUTHORIZED', '缺少有效访问令牌。');
        }
        let principal: MobilePrincipal;
        try {
          principal = await options.auth.authenticate(input.accessToken);
        } catch (err) {
          if (err instanceof MobileServiceError && err.status === 403) {
            return encodeError(403, 'DEVICE_REVOKED', '设备授权已撤销或代次失效，请重新绑定。');
          }
          return encodeError(401, 'UNAUTHORIZED', '访问令牌无效或已过期。');
        }
        options.assertCurrent();

        const family = options.family;
        const { deviceId, deviceEpoch, datasetId, serverId } = principal;
        const q = queryMap(input.query);

        const trialEval = options.trialAllowlist ? options.trialAllowlist.evaluate(datasetId) : null;
        if (trialEval?.state === 'invalid_fail_closed') {
          return encodeError(
            503,
            'TRIAL_ALLOWLIST_INVALID',
            'Mousa One 六首限定配置无效或未通过完整性核验，服务已故障关闭。',
            {
              retryable: false,
              detail: { failClosed: true, reason: trialEval.reason },
            },
          );
        }
        const activeTrialPolicy = trialEval?.state === 'active' ? trialEval.policy : null;
        const trialAllowlistSummary = trialEval
          ? trialEval.summary
          : {
              active: false,
              valid: true,
              mode: 'unrestricted' as const,
              maxEntries: null,
              entryCount: null,
              policySha256: null,
              writeProtected: false,
              autoHeartSyncBlocked: false,
            };

        let requestedClientKind: 'mousa_one' | 'ios' | undefined;
        if (family) {
          const meta = new Map<string, string>();
          for (const key of ['model', 'version', 'build', 'clientKind']) {
            const val = q.get(key) ?? headerValue(input.headers, `x-mousa-${key.toLowerCase()}`);
            if (val) meta.set(key, val);
          }
          const rawKind = meta.get('clientKind');
          const rawModel = meta.get('model') ?? '';
          const looksApple = /^(?:iPhone|iPad|iPod)\d{1,3},\d{1,3}$/u.test(rawModel);
          if (rawKind === 'ios' || rawKind === 'mousa_one') {
            requestedClientKind = rawKind;
          } else if (looksApple) {
            requestedClientKind = 'ios';
          }
          if (meta.size > 0 || input.path === CAPABILITIES_PATH) {
            const existingType = family.deviceType(deviceId, deviceEpoch);
            if (!meta.has('clientKind') && input.path === CAPABILITIES_PATH && existingType === 'unknown' && !looksApple) {
              meta.set('clientKind', 'mousa_one');
              requestedClientKind = 'mousa_one';
            }
            if (meta.size > 0) {
              family.contact(deviceId, deviceEpoch, meta);
            }
          }
        }

        const isLiveDevice = family ? family.hasLiveDevice(deviceId, deviceEpoch) : true;
        const statusInfo = family?.status(deviceId, deviceEpoch);
        const boundMemberId = family ? family.lookup(deviceId, deviceEpoch) : owner;

        const assertDeviceAndMemberCurrent = async (
          expected:
            | { mode: 'capabilities'; boundMemberId: string | undefined; handoff: string | null }
            | { mode: 'bound'; boundMemberId: string },
        ): Promise<void> => {
          options.assertCurrent();
          try {
            await options.auth.assertCurrent(principal);
          } catch {
            throw new OneOriginalError(403, 'DEVICE_REVOKED', '设备授权已撤销或代次失效。');
          }
          options.assertCurrent();
          if (family) {
            if (!family.hasLiveDevice(deviceId, deviceEpoch)) {
              throw new OneOriginalError(403, 'DEVICE_REVOKED', '设备授权已撤销。');
            }
            const freshStatus = family.status(deviceId, deviceEpoch);
            const freshBound = family.lookup(deviceId, deviceEpoch);
            if (expected.mode === 'bound') {
              if (freshBound !== expected.boundMemberId) {
                throw new OneOriginalError(409, 'MEMBER_BINDING_CHANGED', '成员绑定已变更，请重新同步身份。');
              }
            } else {
              if (expected.boundMemberId !== undefined) {
                if (freshBound !== expected.boundMemberId) {
                  throw new OneOriginalError(409, 'MEMBER_BINDING_CHANGED', '成员绑定已变更，请重新同步身份。');
                }
              } else if (expected.handoff !== null) {
                if (freshBound !== undefined || (freshStatus?.handoff ?? null) !== expected.handoff) {
                  throw new OneOriginalError(409, 'MEMBER_BINDING_CHANGED', '成员转交状态已变更，请重新读取能力。');
                }
              } else {
                if (freshBound !== undefined || freshStatus?.handoff !== undefined) {
                  throw new OneOriginalError(409, 'MEMBER_BINDING_CHANGED', '成员绑定已变更，请重新读取能力。');
                }
              }
            }
          }
        };

        // 1. GET /mobile/v1/one/capabilities (available for authorized live unbound devices so 706 can inspect binding state)
        if (input.method === 'GET' && input.path === CAPABILITIES_PATH) {
          if (!isLiveDevice) {
            return encodeError(403, 'DEVICE_REVOKED', '设备未授权或已被撤销。');
          }
          if (activeTrialPolicy && boundMemberId && !isMemberAllowedByTrialPolicy(activeTrialPolicy, boundMemberId)) {
            return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '当前成员不在 Mousa One 六首首测限定白名单内。', {
              detail: { mode: 'strict_allowlist_v1' },
            });
          }
          const expectedHandoff = statusInfo?.handoff ?? null;
          const memberRecord = boundMemberId && family ? family.member(boundMemberId) : null;
          const handoffMember = expectedHandoff && statusInfo && family ? family.member(statusInfo.member) : null;
          const effectiveMemberId = boundMemberId ?? (expectedHandoff && statusInfo ? statusInfo.member : null);
          const effectiveMemberScope = effectiveMemberId ? memberScopeHash(datasetId, effectiveMemberId) : null;
          const checkCapabilitiesPreconditions = (): void => {
            const expectedDs = headerValue(input.headers, 'x-mousa-expected-dataset-id');
            if (expectedDs && expectedDs !== datasetId) {
              throw new OneOriginalError(409, 'SOURCE_CHANGED', '曲库数据集已变化，请重新同步能力与身份。', false, undefined, {
                currentDatasetId: datasetId,
              });
            }
            const expectedEpoch = headerValue(input.headers, 'x-mousa-expected-device-epoch');
            if (expectedEpoch && expectedEpoch !== String(deviceEpoch)) {
              throw new OneOriginalError(403, 'DEVICE_REVOKED', '设备绑定代次已失效，请重新绑定。', false, undefined, {
                currentDeviceEpoch: deviceEpoch,
              });
            }
            const expectedMs = headerValue(input.headers, 'x-mousa-expected-member-scope');
            if (expectedMs && expectedMs !== effectiveMemberScope) {
              throw new OneOriginalError(409, 'MEMBER_BINDING_CHANGED', '成员绑定域已变化，请先刷新身份。', false, undefined, {
                currentMemberScope: effectiveMemberScope,
              });
            }
          };
          checkCapabilitiesPreconditions();
          const memberOneDevices: MobileOneMemberDeviceSummary[] = [];
          if (boundMemberId && family) {
            await listener.run(boundMemberId, async () => {
              await options.port.prepareMember?.(boundMemberId);
              const memberDevices = family.devicesForMember(boundMemberId).filter((d) => d.deviceType === 'mousa_one');
              for (const dev of memberDevices) {
                const devScope: OneDeviceScope = {
                  datasetId,
                  memberId: boundMemberId,
                  deviceId: dev.deviceId,
                  deviceEpoch: dev.deviceEpoch,
                };
                if (!activeTrialPolicy) {
                  await refreshFollowedPersonalPlaylists(devScope, input.signal);
                }
                const skeletons = activeTrialPolicy
                  ? await buildTrialAllowlistInboxSkeletons(devScope, activeTrialPolicy, input.signal)
                  : await buildInboxSkeletons(devScope, input.signal);
                let verifiedPlayable = 0;
                let transferredUnverified = 0;
                let inProgress = 0;
                let failed = 0;
                let needEditionChoice = 0;
                for (const s of skeletons) {
                  if (s.resolutionState === 'edition_selection_required') needEditionChoice += 1;
                  if (s.receipt.state === 'verified_playable') verifiedPlayable += 1;
                  else if (s.receipt.state === 'transferred_unverified') transferredUnverified += 1;
                  else if (s.receipt.state === 'failed') failed += 1;
                  else if (s.receipt.state === 'queued' || s.receipt.state === 'dispatched') inProgress += 1;
                }
                memberOneDevices.push({
                  deviceId: dev.deviceId,
                  deviceEpoch: dev.deviceEpoch,
                  label: dev.label,
                  model: dev.model ?? null,
                  pendingTransfer: dev.pendingTransfer,
                  inboxSummary: {
                    total: skeletons.length,
                    verifiedPlayable,
                    transferredUnverified,
                    inProgress,
                    failed,
                    needEditionChoice,
                  },
                });
              }
            });
          }
          const storedType = family ? family.deviceType(deviceId, deviceEpoch) : 'mousa_one';
          const effectiveDeviceType = storedType !== 'unknown' ? storedType : (requestedClientKind ?? 'mousa_one');
          const payload: MobileOneCapabilities = {
            contractVersion: MOBILE_ONE_CONTRACT_VERSION,
            supportedContractVersions: [...MOBILE_ONE_SUPPORTED_CONTRACT_VERSIONS],
            enabled: true,
            serverId,
            datasetId,
            deviceId,
            deviceEpoch,
            deviceType: effectiveDeviceType,
            member: {
              bound: Boolean(boundMemberId) || Boolean(expectedHandoff),
              memberId: effectiveMemberId,
              memberScope: effectiveMemberScope,
              memberName: memberRecord?.name ?? handoffMember?.name ?? (boundMemberId === owner ? '主账号' : null),
              primary: effectiveMemberId === owner,
              personalDomain: effectiveMemberId ? personalDomainForMember(effectiveMemberId) : null,
              handoff: expectedHandoff,
            },
            trialAllowlist: trialAllowlistSummary,
            ...(boundMemberId ? { memberOneDevices } : {}),
            features: {
              originalTransfer: true,
              originalRangeResume: true,
              originalFormats: ['flac', 'wav', 'alac', 'aiff', 'mp3'],
              cueSegments: false,
              rawDsd: false,
              explicitHeartEdition: !activeTrialPolicy,
              deviceInbox: true,
              loudnessBatch: true,
              catalogDelta: true,
              longQueueRounds: !activeTrialPolicy,
              n200Relay: !activeTrialPolicy && Boolean(options.relayPort),
              tapeHistory: !activeTrialPolicy,
              recordingDrafts: !activeTrialPolicy,
              relayEnvelope: !activeTrialPolicy && Boolean(options.relayPort),
              coverDesigns: !activeTrialPolicy,
              physicalTapes: !activeTrialPolicy,
              inboxReceiptsBatch: true,
              inboxLightweightMode: true,
              playlistFollowItems: !activeTrialPolicy,
              relayTempUploadChunked: !activeTrialPolicy,
              sharedQueueAutoContinue: !activeTrialPolicy && Boolean(options.relayPort),
              strictRelayControl: !activeTrialPolicy && Boolean(options.relayPort),
              strictRelayPickupEvidence: !activeTrialPolicy && Boolean(options.relayPort),
              relayOutputBinding: !activeTrialPolicy && Boolean(options.relayPort),
              queueExpectedEntriesRevision: !activeTrialPolicy,
              flexibleTapeLengths: !activeTrialPolicy,
              collectionTapeSelection: !activeTrialPolicy,
              tapeSaveToPersonalPlaylist: !activeTrialPolicy,
              coverArtworkResolution: !activeTrialPolicy,
              physicalShelfCompletePaging: !activeTrialPolicy,
              jcardVerifiedAssets: !activeTrialPolicy,
              homeOverview: !activeTrialPolicy,
              albumTracklistPaging: !activeTrialPolicy,
              releaseArtworkThumbs: true,
              exactEditionLyrics: true,
              daily35Readonly: !activeTrialPolicy && Boolean(options.daily35Provider),
              unifiedSearchReadonly: !activeTrialPolicy,
              integratedOnlineReadonly: !activeTrialPolicy && Boolean(options.onlineSearchProvider),
              searchCompletePaging: !activeTrialPolicy,
              wavOriginalComplete: true,
              governanceVisibilitySync: true,
              libraryManagementVisibility: true,
              standaloneWholeDiscProtection: true,
              trialAllowlistMode: Boolean(activeTrialPolicy),
            },
            limits: {
              maxConcurrentDownloads: MOBILE_ONE_LIMITS.maxConcurrentDownloads,
              maxBatchTrackIds: MOBILE_ONE_LIMITS.maxBatchTrackIds,
              maxInboxPageSize: MOBILE_ONE_LIMITS.maxInboxPageSize,
              downloadChunkBytes: MOBILE_ONE_LIMITS.downloadChunkBytes,
              maxQueueEntries: MOBILE_ONE_LIMITS.maxQueueEntries,
              maxQueueMutateBatch: MOBILE_ONE_LIMITS.maxQueueMutateBatch,
              maxQueueWindowLimit: MOBILE_ONE_LIMITS.maxQueueWindowLimit,
              maxQueuePageBytes: MOBILE_ONE_LIMITS.maxQueuePageBytes,
              maxRelayTempUploadBytes: MOBILE_ONE_LIMITS.maxRelayTempUploadBytes,
              maxRelayTempUploadStreamBytes: MOBILE_ONE_LIMITS.maxRelayTempUploadStreamBytes,
              maxRelayTempUploadChunkBytes: MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes,
              relayTempUploadTtlMs: MOBILE_ONE_LIMITS.relayTempUploadTtlMs,
              minTapeLengthMinutes: MOBILE_ONE_LIMITS.minTapeLengthMinutes,
              maxTapeLengthMinutes: MOBILE_ONE_LIMITS.maxTapeLengthMinutes,
              commonTapeLengths: [...MOBILE_ONE_LIMITS.commonTapeLengths],
              maxSavedPlaylistTracks: MOBILE_ONE_LIMITS.maxSavedPlaylistTracks,
              maxCollectionTapesPageSize: MOBILE_ONE_LIMITS.maxCollectionTapesPageSize,
              maxHomeRecentReleases: MOBILE_ONE_LIMITS.maxHomeRecentReleases,
              maxAlbumTracksPageSize: MOBILE_ONE_LIMITS.maxAlbumTracksPageSize,
              maxArtworkBatchSize: MOBILE_ONE_LIMITS.maxArtworkBatchSize,
              maxArtworkThumbBytes: MOBILE_ONE_LIMITS.maxArtworkThumbBytes,
              maxLyricsBatchSize: MOBILE_ONE_LIMITS.maxLyricsBatchSize,
              maxSearchPageSize: MOBILE_ONE_LIMITS.maxSearchPageSize,
            },
            loudnessReference: MOBILE_ONE_LOUDNESS_REFERENCE,
          };
          return encodeJson(200, payload, [], async () => {
            await assertDeviceAndMemberCurrent({ mode: 'capabilities', boundMemberId, handoff: expectedHandoff });
            checkCapabilitiesPreconditions();
          });
        }

        // All remaining routes strictly require an actively bound device (no pending handoff)
        if (!boundMemberId) {
          if (!isLiveDevice) {
            return encodeError(403, 'DEVICE_REVOKED', '设备未授权或已被撤销。');
          }
          return encodeError(403, 'FORBIDDEN_UNBOUND', '设备尚未绑定成员或等待确认换绑。');
        }

        const callerScope: OneDeviceScope = { datasetId, memberId: boundMemberId, deviceId, deviceEpoch };
        const memberScope = memberScopeHash(datasetId, boundMemberId);
        assertBindingPreconditions(input.headers, datasetId, memberScope, deviceEpoch);
        if (activeTrialPolicy) {
          if (!isMemberAllowedByTrialPolicy(activeTrialPolicy, boundMemberId)) {
            return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '当前成员不在 Mousa One 六首首测限定白名单内。', {
              detail: { mode: 'strict_allowlist_v1' },
            });
          }
          if (!isTrialAllowlistPermittedBusinessRoute(input.method, input.path)) {
            return encodeError(
              403,
              'TRIAL_ALLOWLIST_FORBIDDEN',
              '当前处于 Mousa One 六首首测限定模式，已禁止越界读写、红心、歌单、队列与家庭音响操作。',
              { detail: { mode: 'strict_allowlist_v1', policySha256: activeTrialPolicy.policySha256 } },
            );
          }
        }
        const beforeSend = async () => {
          await assertDeviceAndMemberCurrent({ mode: 'bound', boundMemberId });
          assertBindingPreconditions(input.headers, datasetId, memberScope, deviceEpoch);
          if (options.trialAllowlist) {
            const liveEval = options.trialAllowlist.evaluate(datasetId);
            if (liveEval.state === 'invalid_fail_closed') {
              throw new OneOriginalError(
                503,
                'TRIAL_ALLOWLIST_INVALID',
                'Mousa One 六首限定配置在发送前失效，已中止传输。',
                false,
                undefined,
                { failClosed: true, reason: liveEval.reason },
              );
            }
            if (activeTrialPolicy) {
              if (
                liveEval.state !== 'active' ||
                liveEval.policy.policySha256 !== activeTrialPolicy.policySha256 ||
                !isMemberAllowedByTrialPolicy(liveEval.policy, boundMemberId)
              ) {
                throw new OneOriginalError(
                  403,
                  'TRIAL_ALLOWLIST_FORBIDDEN',
                  'Mousa One 六首限定白名单已变化，请重新同步。',
                  false,
                  undefined,
                  { mode: 'strict_allowlist_v1' },
                );
              }
            } else if (liveEval.state === 'active') {
              throw new OneOriginalError(
                403,
                'TRIAL_ALLOWLIST_FORBIDDEN',
                'Mousa One 六首限定模式已激活，请重新拉取能力与清单。',
                false,
                undefined,
                { mode: 'strict_allowlist_v1' },
              );
            }
          }
        };

        return await listener.run(boundMemberId, async () => {
          await options.port.prepareMember?.(boundMemberId);

          // 2. POST /mobile/v1/one/tracks/editions (MO-02 minimal edition query)
          if (input.method === 'POST' && input.path === EDITIONS_PATH) {
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneEditionQueryRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '选版查询请求参数无效。');
            }
            const req = parsed.value;
            const byTrackId = new Map<string, MobileOneCatalogTrackRecord>();
            const missingTrackIds: string[] = [];

            if (activeTrialPolicy) {
              if (req.trackIds?.length) {
                for (const id of req.trackIds) {
                  if (!findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, id)) {
                    return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '选版查询包含六首白名单之外的曲目。', {
                      detail: { mode: 'strict_allowlist_v1' },
                    });
                  }
                }
              }
              const foundAllowlisted = await options.port.findTracksByIds(
                datasetId,
                activeTrialPolicy.entries.map((e) => e.localTrackUuid),
                input.signal,
              );
              const matchedAll: MobileOneCatalogTrackRecord[] = [];
              for (const t of foundAllowlisted) {
                if (matchCatalogTrackToTrialAllowlist(activeTrialPolicy, t)) {
                  matchedAll.push(t);
                }
              }
              if (req.trackIds?.length) {
                for (const id of req.trackIds) {
                  const hit = matchedAll.find((t) => t.trackId === id || t.localTrackUuid === id);
                  if (hit) byTrackId.set(hit.trackId, hit);
                  else missingTrackIds.push(id);
                }
              }
              if (req.recordingIds?.length) {
                const recSet = new Set(req.recordingIds);
                for (const t of matchedAll) {
                  if (t.recordingId && recSet.has(t.recordingId)) {
                    byTrackId.set(t.trackId, t);
                  }
                }
              }
              if (req.titleQuery) {
                const needle = req.titleQuery.trim().toLocaleLowerCase();
                for (const t of matchedAll) {
                  if ((req.includeUnavailable ?? true) || t.available) {
                    if (!needle || t.title.toLocaleLowerCase().includes(needle)) {
                      byTrackId.set(t.trackId, t);
                    }
                  }
                }
              }
            } else {
              if (req.trackIds?.length) {
                const found = await options.port.findTracksByIds(datasetId, req.trackIds, input.signal);
                const foundSet = new Set(found.map((t) => t.trackId));
                for (const t of found) byTrackId.set(t.trackId, t);
                for (const id of req.trackIds) {
                  if (!foundSet.has(id)) missingTrackIds.push(id);
                }
              }
              if (req.recordingIds?.length) {
                const foundMap = await options.port.findTracksByRecordingIds(datasetId, req.recordingIds, input.signal);
                for (const list of foundMap.values()) {
                  for (const t of list) byTrackId.set(t.trackId, t);
                }
              }
              if (req.titleQuery) {
                const found = await options.port.findTracksByTitle(
                  datasetId,
                  req.titleQuery.trim(),
                  req.includeUnavailable ?? true,
                  input.signal,
                );
                for (const t of found) byTrackId.set(t.trackId, t);
              }
            }

            const [memberHearts, heartPrefs] = activeTrialPolicy
              ? [[], new Map()]
              : await Promise.all([
                  options.port.listMemberHearts(boundMemberId, input.signal),
                  Promise.resolve(options.store.listHeartEditionPrefs(datasetId, boundMemberId)),
                ]);
            const heartsByRec = new Map(memberHearts.map((h) => [h.recording.recordingId, h]));

            const items: MobileOneTrackEdition[] = [];
            for (const track of byTrackId.values()) {
              const hr =
                !activeTrialPolicy && track.recordingId
                  ? computeHeartRevision(
                      datasetId,
                      boundMemberId,
                      track.recordingId,
                      heartsByRec.get(track.recordingId),
                      heartPrefs.get(track.recordingId) ?? null,
                    )
                  : null;
              const built = await buildTrackEdition(track, input.signal, true, hr);
              if (activeTrialPolicy) {
                const allowEntry = matchCatalogTrackToTrialAllowlist(activeTrialPolicy, track);
                if (!allowEntry) continue;
                if (built.original.eligible) {
                  const evCheck = verifyOriginalEvidenceAgainstAllowlistEntry(allowEntry, {
                    sha256: built.original.sha256,
                    byteSize: built.original.byteSize,
                    totalFrames: built.audio.totalFrames,
                  });
                  if (!evCheck.ok) {
                    continue;
                  }
                }
              }
              items.push(built);
            }
            items.sort((a, b) => a.title.localeCompare(b.title) || a.trackId.localeCompare(b.trackId));

            const payload: MobileOneEditionQueryResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              libraryRevision: await options.port.getLibraryRevision(datasetId),
              items,
              missingTrackIds,
            };
            return encodeJson(200, payload, [], beforeSend);
          }

          // 3. GET /mobile/v1/one/originals/:trackId/meta (MO-03)
          const metaMatch = ORIGINAL_META_RE.exec(input.path);
          if (input.method === 'GET' && metaMatch) {
            let trackId: string;
            try {
              trackId = decodeURIComponent(metaMatch[1]!);
            } catch {
              return encodeError(400, 'INVALID_REQUEST', '无效的 trackId 编码。');
            }
            let allowEntry: OneTrialAllowlistEntry | null = null;
            if (activeTrialPolicy) {
              allowEntry = findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, trackId);
              if (!allowEntry) {
                return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目不在六首首测限定白名单内，已拒绝访问原件。', {
                  detail: { mode: 'strict_allowlist_v1' },
                });
              }
            }
            const found = await options.port.findTracksByIds(
              datasetId,
              [allowEntry ? allowEntry.localTrackUuid : trackId],
              input.signal,
            );
            const track = found[0];
            if (!track) {
              if (activeTrialPolicy) {
                return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目未在限定白名单身份中匹配。', {
                  detail: { mode: 'strict_allowlist_v1' },
                });
              }
              return encodeError(404, 'NOT_FOUND', '未找到指定曲目版本。');
            }
            if (activeTrialPolicy) {
              if (
                matchCatalogTrackToTrialAllowlist(activeTrialPolicy, track) !== allowEntry ||
                (trackId !== track.trackId && trackId !== track.localTrackUuid)
              ) {
                return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '曲目版本或原件身份与六首限定白名单不符，已拒绝查文件。', {
                  detail: { mode: 'strict_allowlist_v1' },
                });
              }
            }
            if (track.source !== 'local') {
              return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '在线曲目不可作为本地离线原件下发。', {
                detail: { reason: 'online_only' },
              });
            }
            const desc = toFileDescriptor(track);
            if (!desc) {
              return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '本地原文件当前不可访问。', {
                detail: { reason: 'source_unavailable' },
              });
            }
            const expectedVersionIdQ = q.get('expectedVersionId');
            const expectedContentRevQ = q.get('expectedContentRevision');
            const expectedSha256Q = q.get('expectedSha256');
            if (allowEntry) {
              if (expectedVersionIdQ && expectedVersionIdQ !== desc.versionId) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '请求的版本与六首限定版本不一致。', {
                  detail: { currentVersionId: desc.versionId, currentContentRevision: desc.contentRevision },
                });
              }
              if (expectedContentRevQ && expectedContentRevQ !== desc.contentRevision) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '请求的内容修订与六首限定版本不一致。', {
                  detail: { currentVersionId: desc.versionId, currentContentRevision: desc.contentRevision },
                });
              }
              if (expectedSha256Q && allowEntry.expectedSha256 && expectedSha256Q !== allowEntry.expectedSha256) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '请求的摘要与六首限定原件不一致。');
              }
            }
            const prepared = await originals.prepareOriginalMeta(desc, {
              expectedVersionId: expectedVersionIdQ,
              expectedContentRevision: expectedContentRevQ,
              expectedSha256: expectedSha256Q,
              signal: input.signal,
            });
            if (allowEntry) {
              const evCheck = verifyOriginalEvidenceAgainstAllowlistEntry(allowEntry, {
                sha256: prepared.sha256,
                byteSize: prepared.byteSize,
                totalFrames: prepared.totalFrames,
              });
              if (!evCheck.ok) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '磁盘原件内容与六首限定白名单摘要/长度不符，已拦截交付。', {
                  detail: { reason: evCheck.reason },
                });
              }
            }
            const loudness = toLoudnessReading(track, await options.port.getLoudness(track, input.signal));
            const hdr = prepared.audioHeader;
            const curCodecUpper = desc.audio.codec.trim().toUpperCase();
            const resolvedCodec =
              hdr?.codec && (!curCodecUpper || curCodecUpper === 'UNKNOWN' || curCodecUpper === 'WAV' || curCodecUpper === 'WAVE')
                ? hdr.codec
                : desc.audio.codec;
            const payload: MobileOneOriginalMeta = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              trackId: track.trackId,
              localTrackUuid: desc.localTrackUuid,
              assetId: desc.assetId,
              versionId: desc.versionId,
              contentRevision: desc.contentRevision,
              fileRevision: desc.fileRevision,
              byteSize: prepared.byteSize,
              sha256: prepared.sha256,
              contentType: prepared.contentType,
              audio: {
                ...desc.audio,
                codec: resolvedCodec,
                sampleRateHz: hdr?.sampleRateHz ?? desc.audio.sampleRateHz,
                bitsPerSample: hdr?.bitsPerSample ?? desc.audio.bitsPerSample,
                channels: hdr?.channels ?? desc.audio.channels,
                bitrateKbps: desc.audio.bitrateKbps ?? hdr?.bitrateKbps ?? null,
                totalFrames: prepared.totalFrames ?? hdr?.totalFrames ?? desc.audio.totalFrames ?? null,
                lossless: hdr ? hdr.lossless : desc.audio.lossless,
              },
              durationMs: desc.durationMs ?? hdr?.durationMs ?? null,
              processingMode: 'direct_original',
              supportsRange: true,
              loudness,
            };
            return encodeJson(200, payload, [], beforeSend);
          }

          // 4. GET /mobile/v1/one/originals/:trackId/file (MO-03 isolated raw-byte Range stream)
          const fileMatch = ORIGINAL_FILE_RE.exec(input.path);
          if (input.method === 'GET' && fileMatch) {
            let trackId: string;
            try {
              trackId = decodeURIComponent(fileMatch[1]!);
            } catch {
              return encodeError(400, 'INVALID_REQUEST', '无效的 trackId 编码。');
            }
            let allowEntry: OneTrialAllowlistEntry | null = null;
            if (activeTrialPolicy) {
              allowEntry = findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, trackId);
              if (!allowEntry) {
                return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目不在六首首测限定白名单内，已拒绝访问原件。', {
                  detail: { mode: 'strict_allowlist_v1' },
                });
              }
            }
            const found = await options.port.findTracksByIds(
              datasetId,
              [allowEntry ? allowEntry.localTrackUuid : trackId],
              input.signal,
            );
            const track = found[0];
            if (!track) {
              if (activeTrialPolicy) {
                return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目未在限定白名单身份中匹配。', {
                  detail: { mode: 'strict_allowlist_v1' },
                });
              }
              return encodeError(404, 'NOT_FOUND', '未找到指定曲目版本。');
            }
            if (activeTrialPolicy) {
              if (
                matchCatalogTrackToTrialAllowlist(activeTrialPolicy, track) !== allowEntry ||
                (trackId !== track.trackId && trackId !== track.localTrackUuid)
              ) {
                return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '曲目版本或原件身份与六首限定白名单不符，已拒绝查文件。', {
                  detail: { mode: 'strict_allowlist_v1' },
                });
              }
            }
            if (track.source !== 'local') {
              return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '在线曲目不可作为本地离线原件下发。', {
                detail: { reason: 'online_only' },
              });
            }
            const desc = toFileDescriptor(track);
            if (!desc) {
              return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '本地原文件当前不可访问。', {
                detail: { reason: 'source_unavailable' },
              });
            }
            const expectedVersionId = headerValue(input.headers, 'x-mousa-expected-version-id') ?? q.get('expectedVersionId');
            const expectedContentRevision = headerValue(input.headers, 'x-mousa-expected-content-revision') ?? q.get('expectedContentRevision');
            const rawIfMatch = headerValue(input.headers, 'if-match')?.replace(/^"|"$/gu, '');
            const expectedSha256 = headerValue(input.headers, 'x-mousa-expected-sha256') ?? rawIfMatch ?? q.get('expectedSha256');
            if (allowEntry) {
              if (expectedVersionId && expectedVersionId !== desc.versionId) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '请求的版本与六首限定版本不一致。', {
                  detail: { currentVersionId: desc.versionId, currentContentRevision: desc.contentRevision },
                });
              }
              if (expectedContentRevision && expectedContentRevision !== desc.contentRevision) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '请求的内容修订与六首限定版本不一致。', {
                  detail: { currentVersionId: desc.versionId, currentContentRevision: desc.contentRevision },
                });
              }
              if (expectedSha256 && allowEntry.expectedSha256 && expectedSha256 !== allowEntry.expectedSha256) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '请求的摘要与六首限定原件不一致。');
              }
            }
            const rangeHeader = headerValue(input.headers, 'range');

            const opened = await originals.openOriginalRangeStream(desc, {
              rangeHeader,
              expectedVersionId,
              expectedContentRevision,
              expectedSha256,
              signal: input.signal,
              assertActive: beforeSend,
            });
            if (allowEntry) {
              const evCheck = verifyOriginalEvidenceAgainstAllowlistEntry(allowEntry, {
                sha256: opened.meta.sha256,
                byteSize: opened.meta.byteSize,
                totalFrames: opened.meta.totalFrames,
              });
              if (!evCheck.ok) {
                opened.release();
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '磁盘原件内容与六首限定白名单摘要/长度不符，已拦截下载。', {
                  detail: { reason: evCheck.reason },
                });
              }
            }

            const headers: [string, string][] = [
              ['Content-Type', opened.meta.contentType],
              ['Content-Length', String(opened.range.length)],
              ['Accept-Ranges', 'bytes'],
              ['Cache-Control', 'private, no-store'],
              ['ETag', `"${opened.meta.sha256}"`],
              ['X-Mousa-Version-Id', desc.versionId],
              ['X-Mousa-Content-Revision', desc.contentRevision],
              ['X-Mousa-File-Sha256', opened.meta.sha256],
              ['X-Mousa-Processing-Mode', 'direct_original'],
            ];
            if (opened.meta.totalFrames !== null) {
              headers.push(['X-Mousa-Total-Frames', String(opened.meta.totalFrames)]);
            }
            if (opened.range.partial) {
              headers.push(['Content-Range', `bytes ${opened.range.start}-${opened.range.end}/${opened.meta.byteSize}`]);
            }
            return {
              kind: 'stream',
              status: opened.range.partial ? 206 : 200,
              headers,
              chunks: opened.chunks,
              release: opened.release,
            };
          }

          // 5. POST /mobile/v1/one/loudness/batch (MO-03)
          if (input.method === 'POST' && input.path === LOUDNESS_BATCH_PATH) {
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneLoudnessBatchRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '批量响度查询请求无效。');
            }
            if (activeTrialPolicy) {
              for (const reqItem of parsed.value.items) {
                if (!findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, reqItem.trackId)) {
                  return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '批量响度查询包含六首白名单之外的曲目。', {
                    detail: { mode: 'strict_allowlist_v1' },
                  });
                }
              }
            }
            const reqIds = activeTrialPolicy
              ? [...new Set(parsed.value.items.map((item) => findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, item.trackId)!.localTrackUuid))]
              : [...new Set(parsed.value.items.map((item) => item.trackId))];
            const found = await options.port.findTracksByIds(datasetId, reqIds, input.signal);
            const trackMap = new Map<string, MobileOneCatalogTrackRecord>();
            for (const t of found) {
              if (activeTrialPolicy && !matchCatalogTrackToTrialAllowlist(activeTrialPolicy, t)) {
                continue;
              }
              trackMap.set(t.trackId, t);
              if (t.localTrackUuid) trackMap.set(t.localTrackUuid, t);
            }
            const results: MobileOneLoudnessBatchResponse['results'] = [];

            for (const reqItem of parsed.value.items) {
              const track = trackMap.get(reqItem.trackId);
              if (!track) {
                if (activeTrialPolicy) {
                  return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '批量响度查询包含未通过六首限定身份核对的曲目。', {
                    detail: { mode: 'strict_allowlist_v1' },
                  });
                }
                (results as MobileOneLoudnessBatchResponse['results'][number][]).push({
                  trackId: reqItem.trackId,
                  versionId: null,
                  contentRevision: null,
                  cueRange: null,
                  reading: {
                    status: 'not_found',
                    integratedLufs: null,
                    truePeakDbtp: null,
                    albumIntegratedLufs: null,
                    albumTruePeakDbtp: null,
                    measurementRevision: null,
                    analyzedAt: null,
                  },
                });
                continue;
              }
              const mismatch =
                (reqItem.expectedVersionId !== undefined && reqItem.expectedVersionId !== track.versionId) ||
                (reqItem.expectedContentRevision !== undefined && reqItem.expectedContentRevision !== track.contentRevision);
              if (mismatch) {
                (results as MobileOneLoudnessBatchResponse['results'][number][]).push({
                  trackId: track.trackId,
                  versionId: track.versionId,
                  contentRevision: track.contentRevision,
                  cueRange: track.cueRange,
                  reading: {
                    status: 'version_mismatch',
                    integratedLufs: null,
                    truePeakDbtp: null,
                    albumIntegratedLufs: null,
                    albumTruePeakDbtp: null,
                    measurementRevision: null,
                    analyzedAt: null,
                  },
                });
                continue;
              }
              const lookup = await options.port.getLoudness(track, input.signal);
              (results as MobileOneLoudnessBatchResponse['results'][number][]).push({
                trackId: track.trackId,
                versionId: track.versionId,
                contentRevision: track.contentRevision,
                cueRange: track.cueRange,
                reading: toLoudnessReading(track, lookup),
              });
            }

            const payload: MobileOneLoudnessBatchResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              referenceParams: MOBILE_ONE_LOUDNESS_REFERENCE,
              results,
            };
            return encodeJson(200, payload, [], beforeSend);
          }

          // 6. POST /mobile/v1/one/hearts/set (MO-04 explicit edition + idempotency + causal order)
          if (input.method === 'POST' && input.path === HEARTS_SET_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneHeartSetRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '红心设置请求参数无效。');
            }
            const req = parsed.value;
            const reqHash = onePayloadHash(['hearts.set', req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `heart:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的红心请求载荷。');
              }
              const replayedBody = { ...JSON.parse(priorOp.responseJson), replayed: true };
              return encodeJson(priorOp.statusCode, replayedBody, [], beforeSend);
            }

            let explicitTrack: MobileOneCatalogTrackRecord | undefined;
            if (req.trackId) {
              const found = await options.port.findTracksByIds(datasetId, [req.trackId], input.signal);
              explicitTrack = found[0];
              if (!explicitTrack) {
                return encodeError(404, 'NOT_FOUND', '指定的红心曲目版本不存在。');
              }
              if (explicitTrack.isStandaloneWholeDisc) {
                return encodeError(400, 'INVALID_REQUEST', '单独整轨文件不参与单曲录音红心绑定，请使用手动发送或显式曲目歌单同步。', {
                  detail: { reason: 'standalone_whole_disc_cannot_bind_recording' },
                });
              }
              if (
                (req.versionId && explicitTrack.versionId !== req.versionId) ||
                (req.contentRevision && explicitTrack.contentRevision !== req.contentRevision)
              ) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '指定的曲目版本或内容修订已变化。', {
                  detail: {
                    currentVersionId: explicitTrack.versionId,
                    currentContentRevision: explicitTrack.contentRevision,
                  },
                });
              }
            }

            // Server-authoritative heart precondition check (eliminates offline clock-skew ambiguity)
            const preCheckRecId = req.recordingId ?? explicitTrack?.recordingId ?? null;
            if (req.expectedHeartRevision !== undefined) {
              const liveHearts = await options.port.listMemberHearts(boundMemberId, input.signal);
              const liveEntry = preCheckRecId
                ? liveHearts.find((h) => h.recording.recordingId === preCheckRecId)
                : undefined;
              const livePref = preCheckRecId
                ? options.store.getHeartEditionPref(datasetId, boundMemberId, preCheckRecId)
                : null;
              const liveRevision = preCheckRecId
                ? computeHeartRevision(datasetId, boundMemberId, preCheckRecId, liveEntry, livePref)
                : MOBILE_ONE_HEART_ABSENT_REVISION;
              if (liveRevision !== req.expectedHeartRevision) {
                const conflict = options.store.recordConflict(callerScope, {
                  kind: 'heart_revision_conflict',
                  entityId: preCheckRecId ?? req.trackId ?? 'unknown',
                  summary: '离线红心操作基准修订落后于服务端当前状态，已拦截覆盖。',
                  serverState: {
                    recordingId: preCheckRecId,
                    currentHeartRevision: liveRevision,
                    currentLiked: Boolean(liveEntry),
                  },
                  clientState: {
                    expectedHeartRevision: req.expectedHeartRevision,
                    requestedLiked: req.liked,
                    trackId: req.trackId ?? null,
                  },
                });
                return encodeError(
                  409,
                  'HEART_REVISION_CONFLICT',
                  '红心状态已被其他终端更新，请先拉取最新状态再决定是否重试。',
                  {
                    detail: {
                      recordingId: preCheckRecId ?? '',
                      currentHeartRevision: liveRevision,
                      currentLiked: Boolean(liveEntry),
                      conflictId: conflict.conflictId,
                    },
                  },
                );
              }
            }

            const mutation = await options.port.setMemberHeart(
              {
                datasetId,
                memberId: boundMemberId,
                ...(preCheckRecId !== null ? { recordingId: preCheckRecId } : {}),
                ...(explicitTrack !== undefined ? { track: explicitTrack } : {}),
                liked: req.liked,
                idempotencyKey: opKey,
                ...(req.clientTimestampMs !== undefined ? { clientTimestampMs: req.clientTimestampMs } : {}),
                ...(req.clearAllSources !== undefined ? { clearAllSources: req.clearAllSources } : {}),
              },
              input.signal,
            );

            let preferredEdition: MobileOneHeartSetResponse['preferredEdition'] = null;
            if (mutation.applied) {
              if (req.liked && explicitTrack && explicitTrack.source === 'local') {
                options.store.setHeartEditionPref({
                  datasetId,
                  memberId: boundMemberId,
                  recordingId: mutation.recordingId,
                  trackId: explicitTrack.trackId,
                  versionId: explicitTrack.versionId,
                  contentRevision: explicitTrack.contentRevision,
                });
                preferredEdition = {
                  trackId: explicitTrack.trackId,
                  versionId: explicitTrack.versionId,
                  contentRevision: explicitTrack.contentRevision,
                };
              } else if (!req.liked) {
                options.store.clearHeartEditionPref(datasetId, boundMemberId, mutation.recordingId);
              } else {
                const existingPref = options.store.getHeartEditionPref(datasetId, boundMemberId, mutation.recordingId);
                if (existingPref) {
                  preferredEdition = {
                    trackId: existingPref.trackId,
                    versionId: existingPref.versionId,
                    contentRevision: existingPref.contentRevision,
                  };
                }
              }
            } else {
              const existingPref = options.store.getHeartEditionPref(datasetId, boundMemberId, mutation.recordingId);
              if (existingPref) {
                preferredEdition = {
                  trackId: existingPref.trackId,
                  versionId: existingPref.versionId,
                  contentRevision: existingPref.contentRevision,
                };
              }
            }

            const decision = resolveRawHeartEditionDecision(mutation.candidates, preferredEdition);
            const inboxRevision = mutation.applied
              ? options.store.bumpInboxRevision(callerScope)
              : options.store.getInboxRevision(callerScope);

            // Sync heart retention cleanly on the caller device inbox
            if (mutation.applied && req.liked && decision.selected) {
              options.store.addRetention(callerScope, {
                itemId: oneEditionItemId(decision.selected.versionId),
                recordingId: mutation.recordingId,
                trackId: decision.selected.trackId,
                versionId: decision.selected.versionId,
                contentRevision: decision.selected.contentRevision,
                reasonKind: 'heart',
                reasonRefId: mutation.recordingId,
              });
            } else if (mutation.applied && !req.liked) {
              for (const item of options.store.listStoredInboxItems(callerScope)) {
                if (item.retentions.some((r) => r.kind === 'heart' && r.refId === mutation.recordingId)) {
                  options.store.removeRetention(callerScope, {
                    itemId: item.itemId,
                    reasonKind: 'heart',
                    reasonRefId: mutation.recordingId,
                  });
                }
              }
            }

            const afterHearts = await options.port.listMemberHearts(boundMemberId, input.signal);
            const afterEntry = afterHearts.find((h) => h.recording.recordingId === mutation.recordingId);
            const afterHeartRevision = computeHeartRevision(
              datasetId,
              boundMemberId,
              mutation.recordingId,
              afterEntry,
              preferredEdition,
            );
            const skeletonsAfterHeart = await buildInboxSkeletons(callerScope, input.signal);
            const snapshotInboxRevision = computeInboxSnapshotRevision(
              options.store.getInboxRevision(callerScope) || inboxRevision,
              skeletonsAfterHeart,
            );

            const response: MobileOneHeartSetResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              operationId: opKey,
              replayed: mutation.replayed,
              applied: mutation.applied,
              supersededByNewer: mutation.supersededByNewer,
              recordingId: mutation.recordingId,
              liked: mutation.liked,
              heartRevision: afterHeartRevision,
              resolutionState: decision.resolutionState,
              preferredEdition,
              inboxRevision: snapshotInboxRevision,
            };
            options.store.saveOperationReceipt(callerScope, `heart:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 7. POST /mobile/v1/one/hearts/edition-preference (MO-04 disambiguate multi-edition heart)
          if (input.method === 'POST' && input.path === HEARTS_EDITION_PREF_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneHeartEditionPreferenceRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '红心选版请求参数无效。');
            }
            const req = parsed.value;
            const reqHash = onePayloadHash(['hearts.pref', req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `heartpref:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的选版请求。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            if (req.expectedHeartRevision !== undefined) {
              const liveHearts = await options.port.listMemberHearts(boundMemberId, input.signal);
              const liveEntry = liveHearts.find((h) => h.recording.recordingId === req.recordingId);
              const livePref = options.store.getHeartEditionPref(datasetId, boundMemberId, req.recordingId);
              const liveRevision = computeHeartRevision(datasetId, boundMemberId, req.recordingId, liveEntry, livePref);
              if (liveRevision !== req.expectedHeartRevision) {
                return encodeError(
                  409,
                  'HEART_REVISION_CONFLICT',
                  '红心状态或选版偏好已被其他终端更新，请重新同步后再选择版本。',
                  {
                    detail: {
                      recordingId: req.recordingId,
                      currentHeartRevision: liveRevision,
                      currentLiked: Boolean(liveEntry),
                    },
                  },
                );
              }
            }

            let preferredEdition: MobileOneHeartEditionPreferenceResponse['preferredEdition'] = null;
            let storeInboxRev = options.store.getInboxRevision(callerScope);
            if (req.trackId === null) {
              options.store.clearHeartEditionPref(datasetId, boundMemberId, req.recordingId);
              storeInboxRev = options.store.bumpInboxRevision(callerScope);
            } else {
              const found = await options.port.findTracksByIds(datasetId, [req.trackId], input.signal);
              const track =
                found.find(
                  (t) =>
                    t.trackId === req.trackId ||
                    t.localTrackUuid === req.trackId ||
                    t.sourceItemId === req.trackId,
                ) ?? found[0];
              if (!track) {
                return encodeError(404, 'NOT_FOUND', '所选发行版本不存在。');
              }
              if (track.isStandaloneWholeDisc) {
                return encodeError(400, 'INVALID_REQUEST', '单独整轨文件不可代换单曲录音版本，未修改既有偏好。', {
                  detail: {
                    reason: 'standalone_whole_disc_cannot_substitute_recording',
                    expectedRecordingId: req.recordingId,
                  },
                });
              }
              if (track.recordingId && track.recordingId !== req.recordingId) {
                return encodeError(400, 'INVALID_REQUEST', '所选曲目不属于该录音，未修改既有偏好。', {
                  detail: {
                    reason: 'recording_mismatch',
                    expectedRecordingId: req.recordingId,
                    actualRecordingId: track.recordingId,
                  },
                });
              }
              if (
                (req.versionId && track.versionId !== req.versionId) ||
                (req.contentRevision && track.contentRevision !== req.contentRevision)
              ) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '所选发行版本修订已变化。');
              }
              const elig = classifyTrackMetadataEligibility(track);
              if (!elig.eligible) {
                return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '所选发行版本当前不可离线原件交付。', {
                  detail: { reason: elig.reason },
                });
              }
              if (
                track.sourceRootIdentity?.hasPhysicalIdentity &&
                track.relativePath &&
                !(await verifyOneSourceCatalogFileAvailableAsync(
                  track.sourceRootIdentity,
                  track.relativePath,
                  track.expectedFileSignature,
                ))
              ) {
                return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '所选发行版本所属曲库尚未确认重挂或原件不可核验。', {
                  detail: { reason: 'source_unavailable' },
                });
              }
              const propagated = options.store.setHeartEditionPrefAndPropagate({
                datasetId,
                memberId: boundMemberId,
                recordingId: req.recordingId,
                trackId: track.trackId,
                versionId: track.versionId,
                contentRevision: track.contentRevision,
                title: track.title ?? null,
                artists: Array.isArray(track.artists) ? [...track.artists] : [],
                album: track.album ?? null,
                durationMs: track.durationMs ?? null,
                matchIds: [
                  req.trackId,
                  track.trackId,
                  ...(track.localTrackUuid ? [track.localTrackUuid] : []),
                  track.sourceItemId,
                ],
                bumpScopes: [callerScope],
              });
              storeInboxRev =
                propagated.inboxRevisionByDeviceKey.get(`${callerScope.deviceId}:${callerScope.deviceEpoch}`) ??
                options.store.getInboxRevision(callerScope);
              preferredEdition = {
                trackId: track.trackId,
                versionId: track.versionId,
                contentRevision: track.contentRevision,
              };
            }

            const candidatesMap = await options.port.findTracksByRecordingIds(datasetId, [req.recordingId], input.signal);
            const decision = resolveRawHeartEditionDecision(candidatesMap.get(req.recordingId) ?? [], preferredEdition);
            const afterPrefHearts = await options.port.listMemberHearts(boundMemberId, input.signal);
            const afterPrefEntry = afterPrefHearts.find((h) => h.recording.recordingId === req.recordingId);
            const afterPrefHeartRevision = computeHeartRevision(
              datasetId,
              boundMemberId,
              req.recordingId,
              afterPrefEntry,
              preferredEdition,
            );
            const skeletonsAfterPref = await buildInboxSkeletons(callerScope, input.signal);
            const inboxRevision = computeInboxSnapshotRevision(storeInboxRev, skeletonsAfterPref);
            const response: MobileOneHeartEditionPreferenceResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              operationId: opKey,
              replayed: false,
              recordingId: req.recordingId,
              heartRevision: afterPrefHeartRevision,
              resolutionState: decision.resolutionState,
              preferredEdition,
              inboxRevision,
            };
            options.store.saveOperationReceipt(callerScope, `heartpref:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 8. GET /mobile/v1/one/inbox (MO-04 page-scoped lazy enrichment + identity & snapshot-bound cursor + optional ?detail=light)
          if (input.method === 'GET' && input.path === INBOX_PATH) {
            if (!activeTrialPolicy) {
              await refreshFollowedPersonalPlaylists(callerScope, input.signal);
            }
            const rawLimit = q.get('limit');
            const limit = rawLimit === undefined ? 50 : Number(rawLimit);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxInboxPageSize) {
              return encodeError(400, 'INVALID_REQUEST', 'limit 参数必须在 1..100 之间。');
            }
            const rawDetail = q.get('detail') ?? 'full';
            if (rawDetail !== 'full' && rawDetail !== 'light') {
              return encodeError(400, 'INVALID_REQUEST', 'detail 参数必须为 full 或 light。');
            }
            const lightweight = rawDetail === 'light';
            const includeCompleted = q.get('includeCompleted') !== '0';
            const rawCursor = q.get('cursor');

            // Phase 1: Fingerprint-validated skeleton snapshot (0 repeated catalog joins across unchanged pages)
            const allSkeletons = activeTrialPolicy
              ? await buildTrialAllowlistInboxSkeletons(callerScope, activeTrialPolicy, input.signal)
              : await buildInboxSkeletons(callerScope, input.signal);
            const inboxRevision = computeInboxSnapshotRevision(
              activeTrialPolicy
                ? `${options.store.getInboxRevision(callerScope)}:trial:${activeTrialPolicy.policySha256.slice(0, 12)}`
                : options.store.getInboxRevision(callerScope),
              allSkeletons,
            );
            const filteredSkeletons = includeCompleted
              ? allSkeletons
              : allSkeletons.filter((item) => item.receipt.state !== 'verified_playable');
            const viewDigest = computeInboxViewDigest(filteredSkeletons);

            let offset = 0;
            if (rawCursor !== undefined) {
              const parsedCursor = decodeInboxCursor(rawCursor);
              if (!parsedCursor) {
                return encodeError(400, 'INVALID_REQUEST', 'cursor 令牌格式无效。');
              }
              if (parsedCursor.ds !== datasetId) {
                return encodeError(409, 'SOURCE_CHANGED', 'cursor 所属曲库数据集已变更，请重新同步。', {
                  detail: { currentDatasetId: datasetId },
                });
              }
              if (parsedCursor.ms !== memberScope) {
                return encodeError(409, 'MEMBER_BINDING_CHANGED', 'cursor 不属于当前绑定成员，请重新同步。', {
                  detail: { currentMemberScope: memberScope },
                });
              }
              if (parsedCursor.dv !== deviceId || parsedCursor.de !== deviceEpoch) {
                return encodeError(403, 'DEVICE_REVOKED', 'cursor 所属设备或授权代次已失效。', {
                  detail: { currentDeviceEpoch: deviceEpoch },
                });
              }
              if (
                parsedCursor.r !== inboxRevision ||
                parsedCursor.d !== viewDigest ||
                parsedCursor.ic !== (includeCompleted ? 1 : 0)
              ) {
                return encodeError(
                  409,
                  'INBOX_CURSOR_EXPIRED',
                  '分页期间收件箱目录快照已变化，请从首页重新拉取完整清单。',
                  {
                    retryable: true,
                    detail: {
                      currentInboxRevision: inboxRevision,
                      cursorInboxRevision: parsedCursor.r,
                    },
                  },
                );
              }
              offset = parsedCursor.o;
            }

            // Phase 2: Materialize ONLY the items belonging to the current page!
            const pageSkeletons = filteredSkeletons.slice(offset, offset + limit);
            const pageItems: MobileOneInboxItem[] = [];
            for (const skeleton of pageSkeletons) {
              pageItems.push(await materializeInboxItem(skeleton, input.signal, lightweight, activeTrialPolicy));
            }
            const nextOffset = offset + pageItems.length;
            const nextCursor =
              nextOffset < filteredSkeletons.length
                ? encodeInboxCursor({
                    ds: datasetId,
                    ms: memberScope,
                    dv: deviceId,
                    de: deviceEpoch,
                    r: inboxRevision,
                    d: viewDigest,
                    ic: includeCompleted ? 1 : 0,
                    o: nextOffset,
                    l: limit,
                  })
                : null;

            const payload: MobileOneInboxPage = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              deviceId,
              deviceEpoch,
              inboxRevision,
              emptyConfirmed: offset === 0 && filteredSkeletons.length === 0 && nextCursor === null,
              totalItems: filteredSkeletons.length,
              nextCursor,
              items: pageItems,
            };
            return encodeJson(200, payload, [], beforeSend);
          }

          // 9. POST /mobile/v1/one/inbox/send (MO-04 manual send, supports offline target 706)
          if (input.method === 'POST' && input.path === INBOX_SEND_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneInboxSendRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '手动发送请求参数无效。');
            }
            const req = parsed.value;
            const targetScope = resolveTargetDeviceScope(callerScope, req.targetDeviceId);
            const reqHash = onePayloadHash(['inbox.send', targetScope.deviceId, req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `send:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的发送请求。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            const reasonKind = req.reasonKind ?? 'manual_send';
            const reasonRefId = req.reasonRefId ?? `op:${opKey}`;
            const foundTracks = await options.port.findTracksByIds(
              datasetId,
              [...new Set(req.items.map((item) => item.trackId))],
              input.signal,
            );
            const trackMap = new Map(foundTracks.map((t) => [t.trackId, t]));

            const accepted: MobileOneInboxSendResponse['accepted'][number][] = [];
            const rejected: MobileOneInboxSendResponse['rejected'][number][] = [];
            let inboxRevision = options.store.getInboxRevision(targetScope);

            for (const target of req.items) {
              const track = trackMap.get(target.trackId);
              if (!track) {
                rejected.push({ trackId: target.trackId, versionId: target.versionId, reason: 'NOT_FOUND' });
                continue;
              }
              if (track.versionId !== target.versionId || track.contentRevision !== target.contentRevision) {
                rejected.push({ trackId: target.trackId, versionId: target.versionId, reason: 'CONTENT_REVISION_MISMATCH' });
                continue;
              }
              const edition = await buildTrackEdition(track, input.signal, true);
              if (!edition.original.eligible) {
                rejected.push({
                  trackId: target.trackId,
                  versionId: target.versionId,
                  reason: edition.original.ineligibleReason ?? 'ORIGINAL_NOT_ELIGIBLE',
                });
                continue;
              }
              const itemId = oneEditionItemId(edition.versionId);
              const added = options.store.addRetention(targetScope, {
                itemId,
                recordingId: edition.recordingId,
                trackId: edition.trackId,
                versionId: edition.versionId,
                contentRevision: edition.contentRevision,
                reasonKind,
                reasonRefId,
              });
              inboxRevision = added.inboxRevision;
              accepted.push({
                itemId,
                trackId: edition.trackId,
                versionId: edition.versionId,
                contentRevision: edition.contentRevision,
                resolutionState: 'resolved_original',
              });
            }

            const skeletonsAfterSend = await buildInboxSkeletons(targetScope, input.signal);
            const snapshotSendRev = computeInboxSnapshotRevision(inboxRevision, skeletonsAfterSend);
            const response: MobileOneInboxSendResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              targetDeviceId: targetScope.deviceId,
              targetDeviceEpoch: targetScope.deviceEpoch,
              operationId: opKey,
              replayed: false,
              inboxRevision: snapshotSendRev,
              accepted,
              rejected,
            };
            options.store.saveOperationReceipt(callerScope, `send:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 10. POST /mobile/v1/one/inbox/remove (MO-04 release a single retention reason only)
          if (input.method === 'POST' && input.path === INBOX_REMOVE_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneInboxRemoveRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '取消保留请求参数无效。');
            }
            const req = parsed.value;
            const targetScope = resolveTargetDeviceScope(callerScope, req.targetDeviceId);
            const reqHash = onePayloadHash(['inbox.remove', targetScope.deviceId, req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `remove:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的取消保留请求。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            const itemId = oneEditionItemId(req.versionId);
            const removed = options.store.removeRetention(targetScope, {
              itemId,
              reasonKind: req.reasonKind,
              ...(req.reasonRefId !== undefined ? { reasonRefId: req.reasonRefId } : {}),
            });
            // Also check whether an active member heart still retains this edition!
            const skeletonsAfterRemove = await buildInboxSkeletons(targetScope, input.signal);
            const stillPresent = skeletonsAfterRemove.find((i) => i.itemId === itemId);
            const remainingRetentions = stillPresent ? [...stillPresent.retentionReasons] : removed.remainingRetentions;

            const snapshotRemoveRev = computeInboxSnapshotRevision(removed.inboxRevision, skeletonsAfterRemove);
            const response: MobileOneInboxRemoveResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              targetDeviceId: targetScope.deviceId,
              operationId: opKey,
              replayed: false,
              inboxRevision: snapshotRemoveRev,
              itemId,
              remainingRetentions,
              releasable: remainingRetentions.length === 0,
            };
            options.store.saveOperationReceipt(callerScope, `remove:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // Shared O(1)-per-item receipt verification & persistence helper (ZERO full-inbox scans!)
          async function applySingleInboxReceipt(
            req: MobileOneInboxReceiptRequest,
            trackById: ReadonlyMap<string, MobileOneCatalogTrackRecord>,
            lazyHeartsLoader: () => Promise<Map<string, MousaHeartPlaylistEntry>>,
          ): Promise<
            | { ok: true; receipt: MobileOneTransferReceipt; storeInboxRevision: string }
            | {
                ok: false;
                status: number;
                code: MobileOneErrorCode;
                message: string;
                detail?: Record<string, string | number | boolean | null>;
              }
          > {
            const storedItem = options.store.getStoredInboxItem(callerScope, req.itemId);
            const liveTrack = trackById.get(req.trackId) ?? null;
            const hasNonHeartRetention = Boolean(storedItem?.retentions.some((r) => r.kind !== 'heart'));

            let heartRetentionToMaterialize: { recordingId: string } | null = null;
            let trialRetentionToMaterialize = false;
            let matchedTrialEntry: OneTrialAllowlistEntry | null = null;
            let resolvedLiveTrack: MobileOneCatalogTrackRecord | null = liveTrack;

            if (activeTrialPolicy) {
              const candidateEntry = findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, req.trackId);
              if (!candidateEntry) {
                return {
                  ok: false,
                  status: 403,
                  code: 'TRIAL_ALLOWLIST_FORBIDDEN',
                  message: '回执目标曲目不在六首首测限定白名单内。',
                  detail: { mode: 'strict_allowlist_v1' },
                };
              }
              if (
                !liveTrack ||
                matchCatalogTrackToTrialAllowlist(activeTrialPolicy, liveTrack) !== candidateEntry ||
                req.trackId !== liveTrack.trackId ||
                req.versionId !== liveTrack.versionId ||
                req.contentRevision !== liveTrack.contentRevision ||
                req.itemId !== oneEditionItemId(liveTrack.versionId)
              ) {
                return {
                  ok: false,
                  status: 403,
                  code: 'TRIAL_ALLOWLIST_FORBIDDEN',
                  message: '回执版本或原件身份与六首限定白名单不符。',
                  detail: { mode: 'strict_allowlist_v1' },
                };
              }
              matchedTrialEntry = candidateEntry;
              if (!storedItem) {
                trialRetentionToMaterialize = true;
              }
            } else if (!hasNonHeartRetention) {
              // Verify item belongs to an active member heart WITHOUT scanning the whole inbox
              const heartsByRec = await lazyHeartsLoader();
              let matchedRecId: string | null = null;
              if (storedItem?.recordingId && heartsByRec.has(storedItem.recordingId)) {
                matchedRecId = storedItem.recordingId;
              } else if (liveTrack?.recordingId && heartsByRec.has(liveTrack.recordingId)) {
                matchedRecId = liveTrack.recordingId;
              } else if (liveTrack?.localTrackUuid) {
                for (const [recId, heart] of heartsByRec.entries()) {
                  if (heart.recording.sources.some((s) => s.sourceKind === 'local' && (s.trackId === liveTrack.trackId || s.sourceEntityId === liveTrack.localTrackUuid))) {
                    matchedRecId = recId;
                    break;
                  }
                }
              }

              if (!matchedRecId || !boundMemberId) {
                return { ok: false, status: 404, code: 'NOT_FOUND', message: '收件箱中不存在该同步项。' };
              }
              const pref = options.store.getHeartEditionPref(datasetId, boundMemberId, matchedRecId);
              if (pref) {
                if (pref.trackId !== req.trackId || pref.versionId !== req.versionId) {
                  return {
                    ok: false,
                    status: 409,
                    code: 'CONTENT_REVISION_MISMATCH',
                    message: '回执对应的版本或修订与当前清单不一致。',
                    detail: {
                      currentTrackId: pref.trackId,
                      currentVersionId: pref.versionId,
                      currentContentRevision: pref.contentRevision,
                    },
                  };
                }
              } else {
                // Single-recording candidate check (1 recording only, never full library!) to reject unselected ambiguous editions
                const singleCandMap = await options.port.findTracksByRecordingIds(
                  datasetId,
                  [matchedRecId],
                  input.signal,
                  [...heartsByRec.values()],
                );
                const decision = resolveRawHeartEditionDecision(singleCandMap.get(matchedRecId) ?? [], null);
                if (
                  decision.resolutionState !== 'resolved_original' ||
                  !decision.selected ||
                  oneEditionItemId(decision.selected.versionId) !== req.itemId
                ) {
                  return { ok: false, status: 404, code: 'NOT_FOUND', message: '收件箱中不存在该同步项或该同名多版尚未完成选版。' };
                }
              }
              if (!storedItem) {
                heartRetentionToMaterialize = { recordingId: matchedRecId };
              }
            }

            const expectedTrackId = resolvedLiveTrack?.trackId ?? storedItem?.trackId ?? null;
            const expectedVersionId = resolvedLiveTrack?.versionId ?? storedItem?.versionId ?? null;
            const expectedContentRev = resolvedLiveTrack?.contentRevision ?? storedItem?.contentRevision ?? null;
            if (
              expectedTrackId !== req.trackId ||
              expectedVersionId !== req.versionId ||
              expectedContentRev !== req.contentRevision
            ) {
              return {
                ok: false,
                status: 409,
                code: 'CONTENT_REVISION_MISMATCH',
                message: '回执对应的版本或修订与当前清单不一致。',
                detail: {
                  currentTrackId: expectedTrackId,
                  currentVersionId: expectedVersionId,
                  currentContentRevision: expectedContentRev,
                },
              };
            }

            if (
              !resolvedLiveTrack &&
              (req.state === 'dispatched' || req.state === 'transferred_unverified')
            ) {
              return {
                ok: false,
                status: 409,
                code: 'SOURCE_CHANGED',
                message: '该曲目所属曲库已停用或原件已移除，无法继续上报传输进度。',
                detail: { reason: 'track_unavailable_or_disabled' },
              };
            }

            if (req.state === 'verified_playable') {
              if (req.devicePlayable !== true) {
                return {
                  ok: false,
                  status: 400,
                  code: 'RECEIPT_VERIFICATION_FAILED',
                  message: '申报可播状态时 devicePlayable 必须为 true。',
                  detail: { reason: 'device_not_playable' },
                };
              }
              const targetDesc = resolvedLiveTrack ? toFileDescriptor(resolvedLiveTrack) : null;
              let livePrepared: Awaited<ReturnType<OneOriginalService['prepareOriginalMeta']>> | null = null;
              if (targetDesc) {
                try {
                  livePrepared = await originals.prepareOriginalMeta(targetDesc, {
                    expectedVersionId: req.versionId,
                    expectedContentRevision: req.contentRevision,
                    signal: input.signal,
                  });
                } catch (err) {
                  if (err instanceof OneOriginalError && err.code === 'CONTENT_REVISION_MISMATCH') {
                    return {
                      ok: false,
                      status: 409,
                      code: 'CONTENT_REVISION_MISMATCH',
                      message: err.message,
                      ...(err.detail ? { detail: err.detail } : {}),
                    };
                  }
                  livePrepared = null;
                }
              }
              const expectedSha = livePrepared?.sha256 ?? null;
              const expectedSize = livePrepared?.byteSize ?? null;
              const expectedTotalFrames = livePrepared?.totalFrames ?? resolvedLiveTrack?.audio.totalFrames ?? null;
              const expectedCueRange = resolvedLiveTrack?.cueRange ?? null;
              if (!expectedSha || req.verifiedSha256 !== expectedSha) {
                return {
                  ok: false,
                  status: 400,
                  code: 'RECEIPT_VERIFICATION_FAILED',
                  message: '回执 SHA-256 与服务端原件摘要不一致。',
                  detail: { reason: 'sha256_mismatch' },
                };
              }
              if (expectedSize === null || req.receivedBytes !== expectedSize) {
                return {
                  ok: false,
                  status: 400,
                  code: 'RECEIPT_VERIFICATION_FAILED',
                  message: '回执字节长度与服务端原件长度不一致。',
                  detail: { reason: 'byte_size_mismatch', expectedByteSize: expectedSize },
                };
              }
              if (matchedTrialEntry) {
                const evCheck = verifyOriginalEvidenceAgainstAllowlistEntry(matchedTrialEntry, {
                  sha256: expectedSha,
                  byteSize: expectedSize,
                  totalFrames: expectedTotalFrames,
                });
                if (!evCheck.ok) {
                  return {
                    ok: false,
                    status: 400,
                    code: 'RECEIPT_VERIFICATION_FAILED',
                    message: '回执原件校验与六首限定白名单基准不一致。',
                    detail: { reason: evCheck.reason },
                  };
                }
              }
              if (
                req.verifiedTotalFrames !== undefined &&
                req.verifiedTotalFrames !== null &&
                expectedTotalFrames !== null &&
                req.verifiedTotalFrames !== expectedTotalFrames
              ) {
                return {
                  ok: false,
                  status: 400,
                  code: 'RECEIPT_VERIFICATION_FAILED',
                  message: '回执精确总帧数与原件音频头不一致。',
                  detail: { reason: 'total_frames_mismatch', expectedTotalFrames },
                };
              }
              if (req.verifiedCueRange !== undefined && req.verifiedCueRange !== null) {
                if (
                  !expectedCueRange ||
                  req.verifiedCueRange.startFrame !== expectedCueRange.startFrame ||
                  req.verifiedCueRange.endFrame !== expectedCueRange.endFrame ||
                  req.verifiedCueRange.timebaseHz !== expectedCueRange.timebaseHz
                ) {
                  return {
                    ok: false,
                    status: 400,
                    code: 'RECEIPT_VERIFICATION_FAILED',
                    message: '回执 CUE 曲位区间与服务端定义不一致。',
                    detail: { reason: 'cue_range_mismatch' },
                  };
                }
              }
            }

            // Materialize item row if it came purely from an active heart or trial allowlist WITHOUT bumping inboxRevision
            if (trialRetentionToMaterialize) {
              options.store.addRetention(callerScope, {
                itemId: req.itemId,
                recordingId: resolvedLiveTrack?.recordingId ?? null,
                trackId: req.trackId,
                versionId: req.versionId,
                contentRevision: req.contentRevision,
                reasonKind: 'manual_send',
                reasonRefId: ONE_TRIAL_ALLOWLIST_RETENTION_REF_ID,
                bumpRevision: false,
              });
            } else if (heartRetentionToMaterialize) {
              options.store.addRetention(callerScope, {
                itemId: req.itemId,
                recordingId: heartRetentionToMaterialize.recordingId,
                trackId: req.trackId,
                versionId: req.versionId,
                contentRevision: req.contentRevision,
                reasonKind: 'heart',
                reasonRefId: heartRetentionToMaterialize.recordingId,
                bumpRevision: false,
              });
            }

            const updated = options.store.updateReceipt(callerScope, {
              itemId: req.itemId,
              trackId: req.trackId,
              versionId: req.versionId,
              contentRevision: req.contentRevision,
              state: req.state,
              receivedBytes: req.receivedBytes ?? 0,
              verifiedSha256: req.verifiedSha256 ?? null,
              devicePlayable: req.devicePlayable === true,
              errorCode: req.errorCode ?? null,
            });
            return { ok: true, receipt: updated.receipt, storeInboxRevision: updated.inboxRevision };
          }

          // 11. POST /mobile/v1/one/inbox/receipts (MO-04 O(1) single-item receipt reporting — ZERO full-inbox scan!)
          if (input.method === 'POST' && input.path === INBOX_RECEIPTS_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneInboxReceiptRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '同步回执请求参数无效。');
            }
            const req = parsed.value;
            const reqHash = onePayloadHash(['inbox.receipt', req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `receipt:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的回执内容。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            let trackMap: Map<string, MobileOneCatalogTrackRecord>;
            if (activeTrialPolicy) {
              const allowEntry = findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, req.trackId);
              if (!allowEntry) {
                return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '回执目标曲目不在六首首测限定白名单内。', {
                  detail: { mode: 'strict_allowlist_v1' },
                });
              }
              const found = await options.port.findTracksByIds(datasetId, [allowEntry.localTrackUuid], input.signal);
              trackMap = new Map(found.map((t) => [t.trackId, t]));
            } else {
              const found = await options.port.findTracksByIds(datasetId, [req.trackId], input.signal);
              trackMap = new Map(found.map((t) => [t.trackId, t]));
            }
            let cachedHeartsMap: Map<string, MousaHeartPlaylistEntry> | null = null;
            const loadHeartsOnce = async (): Promise<Map<string, MousaHeartPlaylistEntry>> => {
              if (!cachedHeartsMap) {
                const list = await options.port.listMemberHearts(boundMemberId, input.signal);
                cachedHeartsMap = new Map(list.map((h) => [h.recording.recordingId, h]));
              }
              return cachedHeartsMap;
            };

            const outcome = await applySingleInboxReceipt(req, trackMap, loadHeartsOnce);
            if (!outcome.ok) {
              return encodeError(outcome.status, outcome.code, outcome.message, {
                ...(outcome.detail ? { detail: outcome.detail } : {}),
              });
            }

            const cachedSnap = skeletonSnapshotCache.get(scopeCacheKey(callerScope));
            const snapshotReceiptRev =
              cachedSnap && cachedSnap.storeRevision === outcome.storeInboxRevision
                ? cachedSnap.inboxRevision
                : outcome.storeInboxRevision;

            const response: MobileOneInboxReceiptResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              deviceId,
              deviceEpoch,
              operationId: opKey,
              replayed: false,
              itemId: req.itemId,
              inboxRevision: snapshotReceiptRev,
              receipt: outcome.receipt,
            };
            options.store.saveOperationReceipt(callerScope, `receipt:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 11b. POST /mobile/v1/one/inbox/receipts/batch (backward-compatible batch receipt reporting, <= 100 items, single track lookup)
          if (input.method === 'POST' && input.path === INBOX_RECEIPTS_BATCH_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneInboxReceiptBatchRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '批量回执请求参数无效（单批 1..100 项）。');
            }
            const req = parsed.value;
            const reqHash = onePayloadHash(['inbox.receipt.batch', req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `receiptbatch:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的批量回执内容。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            // Single batched catalog lookup across all items in the batch (ZERO full-inbox scan!)
            const lookupIds = activeTrialPolicy
              ? [
                  ...new Set(
                    req.items
                      .map((item) => findTrialAllowlistEntryByRequestedTrackId(activeTrialPolicy, item.trackId)?.localTrackUuid)
                      .filter((id): id is string => typeof id === 'string'),
                  ),
                ]
              : [...new Set(req.items.map((item) => item.trackId))];
            const found = lookupIds.length
              ? await options.port.findTracksByIds(datasetId, lookupIds, input.signal)
              : [];
            const trackMap = new Map(found.map((t) => [t.trackId, t]));
            let cachedHeartsMap: Map<string, MousaHeartPlaylistEntry> | null = null;
            const loadHeartsOnce = async (): Promise<Map<string, MousaHeartPlaylistEntry>> => {
              if (!cachedHeartsMap) {
                const list = await options.port.listMemberHearts(boundMemberId, input.signal);
                cachedHeartsMap = new Map(list.map((h) => [h.recording.recordingId, h]));
              }
              return cachedHeartsMap;
            };

            const results: MobileOneInboxReceiptBatchItemResult[] = [];
            let succeededCount = 0;
            let failedCount = 0;
            let lastStoreRev = options.store.getInboxRevision(callerScope);

            for (const itemReq of req.items) {
              const outcome = await applySingleInboxReceipt(itemReq, trackMap, loadHeartsOnce);
              if (outcome.ok) {
                succeededCount += 1;
                lastStoreRev = outcome.storeInboxRevision;
                results.push({ itemId: itemReq.itemId, ok: true, receipt: outcome.receipt });
              } else {
                failedCount += 1;
                results.push({
                  itemId: itemReq.itemId,
                  ok: false,
                  errorCode: outcome.code,
                  message: outcome.message,
                });
              }
            }

            const cachedSnap = skeletonSnapshotCache.get(scopeCacheKey(callerScope));
            const snapshotReceiptRev =
              cachedSnap && cachedSnap.storeRevision === lastStoreRev
                ? cachedSnap.inboxRevision
                : lastStoreRev;

            const response: MobileOneInboxReceiptBatchResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              deviceId,
              deviceEpoch,
              operationId: opKey,
              replayed: false,
              inboxRevision: snapshotReceiptRev,
              succeededCount,
              failedCount,
              results,
            };
            options.store.saveOperationReceipt(callerScope, `receiptbatch:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 12. GET /mobile/v1/one/catalog/delta (MO-02 Batch 2 incremental catalog delta)
          if (input.method === 'GET' && input.path === CATALOG_DELTA_PATH) {
            const rawLimit = q.get('limit');
            const limit = rawLimit === undefined ? 100 : Number(rawLimit);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxCatalogDeltaPageSize) {
              return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxCatalogDeltaPageSize} 之间。`);
            }
            const includeUnavailable = q.get('includeUnavailable') !== '0';
            const rawSince = q.get('sinceCursor');
            let sinceLedgerRowId: number | null = null;
            let expectedWatermark: number | null = null;
            let expectedRootsFingerprint: string | null = null;
            let snapshotOffset = 0;
            if (rawSince !== undefined) {
              if (!rawSince.startsWith('cd1:') || rawSince.length > 512) {
                return encodeError(400, 'INVALID_REQUEST', '目录同步游标格式无效。');
              }
              try {
                const decoded = JSON.parse(Buffer.from(rawSince.slice(4), 'base64url').toString('utf8')) as {
                  ds?: string;
                  m?: 'snapshot' | 'delta';
                  w?: number;
                  o?: number;
                  rf?: string;
                };
                if (decoded.ds !== datasetId) {
                  return encodeError(409, 'CATALOG_CURSOR_EXPIRED', '目录游标所属数据集已变更，请重新全量同步。', {
                    retryable: true,
                    detail: { currentDatasetId: datasetId, resetRequired: true },
                  });
                }
                if (typeof decoded.rf === 'string' && decoded.rf.length > 0) {
                  expectedRootsFingerprint = decoded.rf;
                }
                if (decoded.m === 'snapshot' && typeof decoded.o === 'number' && Number.isSafeInteger(decoded.o) && decoded.o >= 0) {
                  snapshotOffset = decoded.o;
                  sinceLedgerRowId = null;
                  if (typeof decoded.w === 'number' && Number.isSafeInteger(decoded.w) && decoded.w >= 0) {
                    expectedWatermark = decoded.w;
                  }
                } else if (decoded.m === 'delta' && typeof decoded.w === 'number' && Number.isSafeInteger(decoded.w) && decoded.w >= 0) {
                  sinceLedgerRowId = decoded.w;
                } else {
                  return encodeError(400, 'INVALID_REQUEST', '目录同步游标内容无效。');
                }
              } catch {
                return encodeError(400, 'INVALID_REQUEST', '目录同步游标解码失败。');
              }
            }

            if (activeTrialPolicy) {
              const allowFound = await options.port.findTracksByIds(
                datasetId,
                activeTrialPolicy.entries.map((e) => e.localTrackUuid),
                input.signal,
              );
              const matchedTracks = allowFound
                .filter((t) => matchCatalogTrackToTrialAllowlist(activeTrialPolicy, t) !== null)
                .filter((t) => includeUnavailable || t.available)
                .sort((a, b) => a.trackId.localeCompare(b.trackId));
              const trialFp = `trial:${activeTrialPolicy.policySha256.slice(0, 16)}`;
              if (expectedRootsFingerprint && expectedRootsFingerprint !== trialFp) {
                return encodeError(409, 'CATALOG_CURSOR_EXPIRED', '六首限定目录快照已变更，请重新同步。', {
                  retryable: true,
                  detail: { resetRequired: true },
                });
              }
              const isDelta = sinceLedgerRowId !== null;
              const pageSlice = isDelta ? [] : matchedTracks.slice(snapshotOffset, snapshotOffset + limit);
              const nowMs = Date.now();
              const upserts: MobileOneCatalogDeltaEntry[] = pageSlice
                .filter((t) => t.source === 'local' && t.localTrackUuid && t.assetId && t.fileRevision)
                .map((t) => {
                  const elig = classifyTrackMetadataEligibility(t);
                  return {
                    trackId: t.trackId,
                    localTrackUuid: t.localTrackUuid!,
                    assetId: t.assetId!,
                    recordingId: t.recordingId,
                    versionId: t.versionId,
                    contentRevision: t.contentRevision,
                    fileRevision: t.fileRevision!,
                    title: t.title,
                    artists: [...t.artists],
                    album: t.album,
                    albumArtist: t.albumArtist,
                    ...(t.albumId !== undefined ? { albumId: t.albumId } : {}),
                    ...(t.artworkId !== undefined ? { artworkId: t.artworkId } : {}),
                    ...(t.artworkRevision !== undefined ? { artworkRevision: t.artworkRevision } : {}),
                    ...(t.artworkSha256 !== undefined ? { artworkSha256: t.artworkSha256 } : {}),
                    ...(t.discNumber !== undefined ? { discNumber: t.discNumber } : {}),
                    ...(t.trackNumber !== undefined ? { trackNumber: t.trackNumber } : {}),
                    ...(t.year !== undefined ? { year: t.year } : {}),
                    ...(t.releaseEdition !== undefined ? { releaseEdition: t.releaseEdition } : {}),
                    ...(t.addedAt !== undefined ? { addedAt: t.addedAt } : {}),
                    ...(t.addedAtMs !== undefined ? { addedAtMs: t.addedAtMs } : {}),
                    ...(t.addedAtSource !== undefined ? { addedAtSource: t.addedAtSource } : {}),
                    editionLabel: t.editionLabel,
                    durationMs: t.durationMs,
                    audio: t.audio,
                    isCueSegment: t.isCueSegment,
                    cueRange: t.cueRange,
                    originalEligible: elig.eligible,
                    originalIneligibleReason: elig.eligible ? null : elig.reason,
                    contentType: elig.eligible ? elig.contentType : null,
                    available: t.available,
                    updatedAt: nowMs,
                  };
                });
              const hasMore = !isDelta && snapshotOffset + pageSlice.length < matchedTracks.length;
              const nextCursorPayload = hasMore
                ? { ds: datasetId, m: 'snapshot', o: snapshotOffset + pageSlice.length, w: 1, rf: trialFp }
                : { ds: datasetId, m: 'delta', w: 1, rf: trialFp };
              const nextCursor = `cd1:${Buffer.from(JSON.stringify(nextCursorPayload), 'utf8').toString('base64url')}`;
              const response: MobileOneCatalogDeltaResponse = {
                contractVersion: MOBILE_ONE_CONTRACT_VERSION,
                datasetId,
                catalogRevision: `cat:trial:${activeTrialPolicy.policySha256.slice(0, 16)}`,
                mode: isDelta ? 'delta' : 'snapshot',
                resetRequired: false,
                totalInSnapshot: isDelta ? null : matchedTracks.length,
                upserts,
                tombstones: [],
                hasMore,
                nextCursor,
              };
              return encodeJson(200, response, [], beforeSend);
            }

            let deltaResult: {
              ledgerWatermark: number;
              rootsFingerprint?: string | null;
              totalInSnapshot: number | null;
              upserts: MobileOneCatalogTrackRecord[];
              tombstones: string[];
              hasMore: boolean;
              nextOffset?: number;
              resetRequired: boolean;
            };
            if (options.port.listCatalogDelta) {
              deltaResult = await options.port.listCatalogDelta(
                datasetId,
                {
                  sinceLedgerRowId,
                  offset: snapshotOffset,
                  limit,
                  includeUnavailable,
                  expectedWatermark,
                  expectedRootsFingerprint,
                },
                input.signal,
              );
            } else {
              const libRev = Number(await options.port.getLibraryRevision(datasetId)) || 0;
              if (sinceLedgerRowId !== null) {
                deltaResult = {
                  ledgerWatermark: libRev,
                  totalInSnapshot: null,
                  upserts: [],
                  tombstones: [],
                  hasMore: false,
                  resetRequired: sinceLedgerRowId > libRev,
                };
              } else if (expectedWatermark !== null && expectedWatermark !== libRev) {
                deltaResult = {
                  ledgerWatermark: libRev,
                  totalInSnapshot: null,
                  upserts: [],
                  tombstones: [],
                  hasMore: false,
                  resetRequired: true,
                };
              } else {
                const allLocal = (await options.port.findTracksByTitle(datasetId, '', includeUnavailable, input.signal))
                  .filter((t) => t.source === 'local')
                  .sort((a, b) => a.trackId.localeCompare(b.trackId));
                const slice = allLocal.slice(snapshotOffset, snapshotOffset + limit);
                deltaResult = {
                  ledgerWatermark: libRev,
                  totalInSnapshot: allLocal.length,
                  upserts: slice,
                  tombstones: [],
                  hasMore: snapshotOffset + slice.length < allLocal.length,
                  nextOffset: snapshotOffset + slice.length,
                  resetRequired: false,
                };
              }
            }

            if (deltaResult.resetRequired) {
              return encodeError(409, 'CATALOG_CURSOR_EXPIRED', '增量目录游标已失效，请重新发起全量快照对齐。', {
                retryable: true,
                detail: { currentCatalogRevision: `cat:${deltaResult.ledgerWatermark}`, resetRequired: true },
              });
            }

            const nowMs = Date.now();
            const upserts: MobileOneCatalogDeltaEntry[] = deltaResult.upserts
              .filter((t) => t.source === 'local' && t.localTrackUuid && t.assetId && t.fileRevision)
              .map((t) => {
                const elig = classifyTrackMetadataEligibility(t);
                return {
                  trackId: t.trackId,
                  localTrackUuid: t.localTrackUuid!,
                  assetId: t.assetId!,
                  recordingId: t.recordingId,
                  versionId: t.versionId,
                  contentRevision: t.contentRevision,
                  fileRevision: t.fileRevision!,
                  title: t.title,
                  artists: [...t.artists],
                  album: t.album,
                  albumArtist: t.albumArtist,
                  ...(t.albumId !== undefined ? { albumId: t.albumId } : {}),
                  ...(t.artworkId !== undefined ? { artworkId: t.artworkId } : {}),
                  ...(t.artworkRevision !== undefined ? { artworkRevision: t.artworkRevision } : {}),
                  ...(t.artworkSha256 !== undefined ? { artworkSha256: t.artworkSha256 } : {}),
                  ...(t.discNumber !== undefined ? { discNumber: t.discNumber } : {}),
                  ...(t.trackNumber !== undefined ? { trackNumber: t.trackNumber } : {}),
                  ...(t.year !== undefined ? { year: t.year } : {}),
                  ...(t.releaseEdition !== undefined ? { releaseEdition: t.releaseEdition } : {}),
                  ...(t.addedAt !== undefined ? { addedAt: t.addedAt } : {}),
                  ...(t.addedAtMs !== undefined ? { addedAtMs: t.addedAtMs } : {}),
                  ...(t.addedAtSource !== undefined ? { addedAtSource: t.addedAtSource } : {}),
                  editionLabel: t.editionLabel,
                  durationMs: t.durationMs,
                  audio: t.audio,
                  isCueSegment: t.isCueSegment,
                  cueRange: t.cueRange,
                  originalEligible: elig.eligible,
                  originalIneligibleReason: elig.eligible ? null : elig.reason,
                  contentType: elig.eligible ? elig.contentType : null,
                  available: t.available,
                  updatedAt: nowMs,
                };
              });

            const mode: 'snapshot' | 'delta' = sinceLedgerRowId === null ? 'snapshot' : 'delta';
            const nextSnapOffset = deltaResult.nextOffset ?? (snapshotOffset + deltaResult.upserts.length);
            const rfPart = deltaResult.rootsFingerprint ? { rf: deltaResult.rootsFingerprint } : {};
            const nextCursorPayload =
              mode === 'snapshot' && deltaResult.hasMore
                ? { ds: datasetId, m: 'snapshot', o: nextSnapOffset, w: deltaResult.ledgerWatermark, ...rfPart }
                : { ds: datasetId, m: 'delta', w: deltaResult.ledgerWatermark, ...rfPart };
            const nextCursor = `cd1:${Buffer.from(JSON.stringify(nextCursorPayload), 'utf8').toString('base64url')}`;
            const catalogRevision = `cat:${deltaResult.ledgerWatermark}:${createHash('sha256')
              .update(`${datasetId}|${deltaResult.ledgerWatermark}|${deltaResult.rootsFingerprint ?? ''}|${deltaResult.totalInSnapshot ?? ''}`)
              .digest('hex')
              .slice(0, 16)}`;

            const response: MobileOneCatalogDeltaResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              catalogRevision,
              mode,
              resetRequired: false,
              totalInSnapshot: deltaResult.totalInSnapshot,
              upserts,
              tombstones: deltaResult.tombstones,
              hasMore: deltaResult.hasMore,
              nextCursor,
            };
            return encodeJson(200, response, [], beforeSend);
          }

          // 13. GET /mobile/v1/one/playlists/follows (MO-04 / MO-07 + C9 auto-follow refresh)
          if (input.method === 'GET' && input.path === PLAYLISTS_FOLLOWS_PATH) {
            const rawTargetDeviceId = q.get('targetDeviceId');
            let follows: ReturnType<OneSyncStore['listPlaylistFollows']>;
            if (rawTargetDeviceId) {
              const targetScope = resolveTargetDeviceScope(callerScope, rawTargetDeviceId);
              await refreshFollowedPersonalPlaylists(targetScope, input.signal);
              follows = options.store.listPlaylistFollows(
                datasetId,
                boundMemberId,
                targetScope.deviceId,
                targetScope.deviceEpoch,
              );
            } else {
              const initial = options.store.listPlaylistFollows(datasetId, boundMemberId);
              const distinctScopes = new Map<string, OneDeviceScope>();
              for (const f of initial) {
                if (f.source !== 'personal') continue;
                const key = `${f.targetDeviceId}:${f.targetDeviceEpoch}`;
                if (!distinctScopes.has(key)) {
                  distinctScopes.set(key, {
                    datasetId,
                    memberId: boundMemberId,
                    deviceId: f.targetDeviceId,
                    deviceEpoch: f.targetDeviceEpoch,
                  });
                }
              }
              for (const sc of distinctScopes.values()) {
                await refreshFollowedPersonalPlaylists(sc, input.signal);
              }
              follows = options.store.listPlaylistFollows(datasetId, boundMemberId);
            }
            const response: MobileOnePlaylistFollowsResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              follows,
            };
            return encodeJson(200, response, [], beforeSend);
          }

          // 13b. GET /mobile/v1/one/playlists/follows/:playlistId/items (C9 bounded ordered & duplicate-preserving slots)
          const followItemsMatch = PLAYLIST_FOLLOW_ITEMS_RE.exec(input.path);
          if (input.method === 'GET' && followItemsMatch) {
            let playlistId: string;
            try {
              playlistId = decodeURIComponent(followItemsMatch[1]!);
            } catch {
              return encodeError(400, 'INVALID_REQUEST', '无效的歌单 ID 编码。');
            }
            const rawLimit = q.get('limit');
            const limit = rawLimit === undefined ? 50 : Number(rawLimit);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxPlaylistFollowItemsPageSize) {
              return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxPlaylistFollowItemsPageSize} 之间。`);
            }
            const targetScope = resolveTargetDeviceScope(callerScope, q.get('targetDeviceId'));
            await refreshFollowedPersonalPlaylists(targetScope, input.signal, playlistId);

            let offset = 0;
            let expectedFollowRevision = q.get('expectedFollowRevision') ?? null;
            const rawCursor = q.get('cursor');
            if (rawCursor !== undefined) {
              if (!rawCursor.startsWith('pfi1:') || rawCursor.length > 512) {
                return encodeError(400, 'INVALID_REQUEST', '歌单曲位分页游标格式无效。');
              }
              try {
                const decoded = JSON.parse(Buffer.from(rawCursor.slice(5), 'base64url').toString('utf8')) as {
                  ds?: string;
                  ms?: string;
                  dv?: string;
                  de?: number;
                  pl?: string;
                  fr?: string;
                  o?: number;
                };
                if (decoded.ds !== datasetId) {
                  return encodeError(409, 'SOURCE_CHANGED', '歌单曲位游标所属曲库数据集已变更，请重新分页拉取。', {
                    retryable: true,
                    detail: { currentDatasetId: datasetId },
                  });
                }
                if (decoded.ms !== memberScope) {
                  return encodeError(409, 'MEMBER_BINDING_CHANGED', '歌单曲位游标不属于当前绑定成员，请重新同步。', {
                    retryable: true,
                    detail: { currentMemberScope: memberScope },
                  });
                }
                if (decoded.de !== targetScope.deviceEpoch) {
                  return encodeError(403, 'DEVICE_REVOKED', '歌单曲位游标所属设备代次已失效。', {
                    detail: { currentDeviceEpoch: targetScope.deviceEpoch },
                  });
                }
                if (decoded.dv !== targetScope.deviceId || decoded.pl !== playlistId) {
                  return encodeError(409, 'PLAYLIST_CURSOR_EXPIRED', '歌单曲位游标与当前目标设备或歌单不匹配，请重新分页拉取。', {
                    retryable: true,
                    detail: { playlistId },
                  });
                }
                if (typeof decoded.o !== 'number' || !Number.isSafeInteger(decoded.o) || decoded.o < 0 || typeof decoded.fr !== 'string') {
                  return encodeError(400, 'INVALID_REQUEST', '歌单曲位游标内容无效。');
                }
                offset = decoded.o;
                expectedFollowRevision = decoded.fr;
              } catch {
                return encodeError(400, 'INVALID_REQUEST', '歌单曲位游标解码失败。');
              }
            } else if (q.get('offset') !== undefined) {
              const parsedOff = Number(q.get('offset'));
              if (!Number.isSafeInteger(parsedOff) || parsedOff < 0) {
                return encodeError(400, 'INVALID_REQUEST', 'offset 必须为非负整数。');
              }
              offset = parsedOff;
            }

            const page = options.store.listPlaylistFollowSlotsPage(targetScope, playlistId, { offset, limit });
            if (!page) {
              return encodeError(404, 'PLAYLIST_NOT_FOUND', '未找到对应的已跟进歌单。');
            }
            if (expectedFollowRevision !== null && expectedFollowRevision !== page.follow.followRevision) {
              return encodeError(409, 'PLAYLIST_CURSOR_EXPIRED', '歌单曲目顺序或内容已更新，请从头重新拉取曲位。', {
                retryable: true,
                detail: { playlistId, currentFollowRevision: page.follow.followRevision },
              });
            }

            // Live catalog revalidation for resolved slots on this bounded page (<= 200) so disabled/removed roots never appear playable
            let validatedItems = page.items;
            const resolvedPageTrackIds = [
              ...new Set(
                page.items
                  .filter((slot) => slot.status === 'resolved' && typeof slot.trackId === 'string' && slot.trackId.length > 0)
                  .map((slot) => slot.trackId!),
              ),
            ];
            if (resolvedPageTrackIds.length > 0) {
              const liveTracks = await options.port.findTracksByIds(datasetId, resolvedPageTrackIds, input.signal);
              const liveById = new Map<string, MobileOneCatalogTrackRecord>();
              for (const tr of liveTracks) {
                liveById.set(tr.trackId, tr);
                if (tr.localTrackUuid) liveById.set(tr.localTrackUuid, tr);
                liveById.set(tr.sourceItemId, tr);
              }
              validatedItems = page.items.map((slot) => {
                if (slot.status !== 'resolved' || !slot.trackId) return slot;
                const live = liveById.get(slot.trackId);
                const elig = live ? classifyTrackMetadataEligibility(live) : null;
                if (
                  !live ||
                  !elig?.eligible ||
                  (slot.versionId && live.versionId !== slot.versionId)
                ) {
                  return {
                    ...slot,
                    status: 'unavailable' as const,
                    inboxItemId: null,
                    reason: 'specified_version_unavailable',
                  };
                }
                return slot;
              });
            }

            const nextOffset = offset + page.items.length;
            const nextCursor = page.hasMore
              ? `pfi1:${Buffer.from(
                  JSON.stringify({
                    ds: datasetId,
                    ms: memberScope,
                    dv: targetScope.deviceId,
                    de: targetScope.deviceEpoch,
                    pl: playlistId,
                    fr: page.follow.followRevision,
                    o: nextOffset,
                  }),
                  'utf8',
                ).toString('base64url')}`
              : null;

            const response: MobileOnePlaylistFollowItemsResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              targetDeviceId: targetScope.deviceId,
              targetDeviceEpoch: targetScope.deviceEpoch,
              playlistId,
              follow: page.follow,
              followRevision: page.follow.followRevision,
              totalSlots: page.totalSlots,
              offset,
              limit,
              hasMore: page.hasMore,
              nextCursor,
              items: validatedItems,
            };
            return encodeJson(200, response, [], beforeSend);
          }

          // 14. POST /mobile/v1/one/playlists/follow (MO-04 / MO-07 / C9 atomic snapshot replacement + ordered slots)
          if (input.method === 'POST' && input.path === PLAYLISTS_FOLLOW_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOnePlaylistFollowRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '歌单跟进请求参数无效。');
            }
            const req = parsed.value;
            const targetScope = resolveTargetDeviceScope(callerScope, req.targetDeviceId);
            const reqHash = onePayloadHash(['playlists.follow', targetScope.deviceId, req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `plfollow:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的歌单跟进请求。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            const { replaced, accepted, ambiguous, unavailable } = await applyAuthoritativePlaylistFollow(
              targetScope,
              {
                playlistId: req.playlistId,
                playlistTitle: req.playlistTitle,
                source: req.source,
                ...(req.sourceRevision !== undefined ? { sourceRevision: req.sourceRevision } : {}),
                items: req.items,
              },
              input.signal,
            );
            const skeletonsAfter = await buildInboxSkeletons(targetScope, input.signal);
            const response: MobileOnePlaylistFollowResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              targetDeviceId: targetScope.deviceId,
              targetDeviceEpoch: targetScope.deviceEpoch,
              operationId: opKey,
              replayed: false,
              follow: replaced.follow,
              inboxRevision: computeInboxSnapshotRevision(replaced.inboxRevision, skeletonsAfter),
              accepted,
              ambiguous,
              unavailable,
            };
            options.store.saveOperationReceipt(callerScope, `plfollow:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 15. POST /mobile/v1/one/playlists/unfollow (MO-04 / MO-07)
          if (input.method === 'POST' && input.path === PLAYLISTS_UNFOLLOW_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOnePlaylistUnfollowRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '取消歌单跟进参数无效。');
            }
            const req = parsed.value;
            const targetScope = resolveTargetDeviceScope(callerScope, req.targetDeviceId);
            const reqHash = onePayloadHash(['playlists.unfollow', targetScope.deviceId, req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `plunfollow:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的取消跟进请求。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            const removed = options.store.removePlaylistFollow(targetScope, req.playlistId);
            if (!removed.found) {
              return encodeError(404, 'PLAYLIST_NOT_FOUND', '未找到对应的已跟进歌单记录。');
            }
            const skeletonsAfter = await buildInboxSkeletons(targetScope, input.signal);
            const response: MobileOnePlaylistUnfollowResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              targetDeviceId: targetScope.deviceId,
              operationId: opKey,
              replayed: false,
              playlistId: req.playlistId,
              removedCount: removed.removedCount,
              retainedByOtherCount: removed.retainedByOtherCount,
              inboxRevision: computeInboxSnapshotRevision(removed.inboxRevision, skeletonsAfter),
            };
            options.store.saveOperationReceipt(callerScope, `plunfollow:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 16. GET /mobile/v1/one/conflicts (MO-07 + C14 exact single-record ?conflictId= lookup with zero leakage)
          if (input.method === 'GET' && input.path === CONFLICTS_PATH) {
            const rawDeviceId = q.get('deviceId');
            const filterDeviceId =
              rawDeviceId !== undefined && rawDeviceId.trim().length > 0 && rawDeviceId.length <= MOBILE_ONE_LIMITS.maxIdLength
                ? rawDeviceId.trim()
                : undefined;
            const rawStatus = q.get('status');
            const hasConflictIdParam = q.has('conflictId');
            if (hasConflictIdParam) {
              const rawConflictId = q.get('conflictId') ?? '';
              const trimmedId = rawConflictId.trim();
              const openCount = options.store.countOpenConflicts(datasetId, boundMemberId, filterDeviceId);
              // Empty, over-length, nonexistent, or cross-member conflictId ALL return the exact same empty items: [] (zero oracle/leakage!)
              if (trimmedId.length === 0 || trimmedId.length > MOBILE_ONE_LIMITS.maxIdLength) {
                const emptyRes: MobileOneConflictsResponse = {
                  contractVersion: MOBILE_ONE_CONTRACT_VERSION,
                  datasetId,
                  memberScope,
                  openCount,
                  items: [],
                };
                return encodeJson(200, emptyRes, [], beforeSend);
              }
              const found = options.store.getConflict(datasetId, boundMemberId, trimmedId);
              const matchesStatus = !found || rawStatus !== 'open' || found.status === 'open';
              const matchesDevice = !found || !filterDeviceId || found.deviceId === filterDeviceId;
              const response: MobileOneConflictsResponse = {
                contractVersion: MOBILE_ONE_CONTRACT_VERSION,
                datasetId,
                memberScope,
                openCount,
                items: found && matchesStatus && matchesDevice ? [found] : [],
              };
              return encodeJson(200, response, [], beforeSend);
            }

            const statusParam = rawStatus === 'all' ? 'all' : 'open';
            const rawLimit = q.get('limit');
            const limit = rawLimit === undefined ? 50 : Number(rawLimit);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
              return encodeError(400, 'INVALID_REQUEST', 'limit 必须在 1..100 之间。');
            }
            const listed = options.store.listConflicts(datasetId, boundMemberId, {
              status: statusParam,
              limit,
              ...(filterDeviceId ? { deviceId: filterDeviceId } : {}),
            });
            const response: MobileOneConflictsResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              openCount: listed.openCount,
              items: listed.items,
            };
            return encodeJson(200, response, [], beforeSend);
          }

          // 17. POST /mobile/v1/one/conflicts/resolve (MO-07 / C11 pre-validated & atomic conflict resolution)
          if (input.method === 'POST' && input.path === CONFLICTS_RESOLVE_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
            if (!parsed.ok || !isMobileOneConflictResolveRequest(parsed.value)) {
              return encodeError(400, 'INVALID_REQUEST', '冲突解决请求参数无效。');
            }
            const req = parsed.value;
            const reqHash = onePayloadHash(['conflicts.resolve', req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `conflict:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的冲突解决请求。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            // 1. Pre-check member ownership, open status, and conflict kind BEFORE any mutation!
            const existingConflict = options.store.getConflict(datasetId, boundMemberId, req.conflictId);
            if (!existingConflict) {
              return encodeError(404, 'CONFLICT_NOT_FOUND', '指定的跨端冲突记录不存在或不属于当前成员。');
            }
            if (existingConflict.status !== 'open') {
              return encodeError(409, 'CONFLICT_ALREADY_RESOLVED', '该跨端冲突已结案，不能覆盖已确认的决策。', {
                detail: {
                  conflictId: existingConflict.conflictId,
                  currentStatus: existingConflict.status,
                  currentResolution: existingConflict.resolution ?? null,
                },
              });
            }

            if (req.resolution === 'select_edition') {
              if (existingConflict.kind !== 'edition_selection_required') {
                return encodeError(400, 'INVALID_REQUEST', `冲突类型 ${existingConflict.kind} 不支持 select_edition。`, {
                  detail: { conflictKind: existingConflict.kind, resolution: req.resolution },
                });
              }
              if (!req.selectedTrackId) {
                return encodeError(400, 'INVALID_REQUEST', 'select_edition 必须指定 selectedTrackId。');
              }
            } else if (
              req.resolution === 'apply_client' &&
              existingConflict.kind !== 'heart_revision_conflict' &&
              existingConflict.kind !== 'queue_revision_conflict'
            ) {
              return encodeError(400, 'INVALID_REQUEST', `冲突类型 ${existingConflict.kind} 不支持 apply_client。`, {
                detail: { conflictKind: existingConflict.kind, resolution: req.resolution },
              });
            }

            // 2. For select_edition, fully validate track existence, recording identity, candidate set, version/revision, and eligibility BEFORE mutating!
            let editionPrefToApply:
              | {
                  recordingId: string;
                  trackId: string;
                  versionId: string;
                  contentRevision: string;
                  title?: string | null;
                  artists?: readonly string[];
                  album?: string | null;
                  durationMs?: number | null;
                  matchIds?: readonly string[];
                }
              | undefined;
            if (req.resolution === 'select_edition') {
              let serverState: Record<string, unknown> | null = null;
              try {
                const decoded = JSON.parse(existingConflict.serverStateJson);
                if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
                  serverState = decoded as Record<string, unknown>;
                }
              } catch {
                serverState = null;
              }
              const targetRecordingId =
                typeof serverState?.recordingId === 'string' && serverState.recordingId.trim().length > 0
                  ? serverState.recordingId.trim()
                  : existingConflict.entityId;
              const rawCandidates = Array.isArray(serverState?.candidateTrackIds)
                ? serverState.candidateTrackIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                : [];
              const candidateSet = rawCandidates.length > 0 ? new Set(rawCandidates) : null;

              const found = await options.port.findTracksByIds(datasetId, [req.selectedTrackId!], input.signal);
              const track =
                found.find(
                  (t) =>
                    t.trackId === req.selectedTrackId ||
                    t.localTrackUuid === req.selectedTrackId ||
                    t.sourceItemId === req.selectedTrackId,
                ) ?? found[0];
              if (!track) {
                return encodeError(404, 'NOT_FOUND', '所选发行版本不存在。');
              }
              if (!track.recordingId || track.recordingId !== targetRecordingId) {
                return encodeError(400, 'INVALID_REQUEST', '所选曲目不属于该冲突对应的录音，未修改既有偏好或关闭待办。', {
                  detail: {
                    reason: 'recording_mismatch',
                    expectedRecordingId: targetRecordingId,
                    actualRecordingId: track.recordingId ?? null,
                  },
                });
              }
              if (
                candidateSet &&
                !candidateSet.has(req.selectedTrackId!) &&
                !candidateSet.has(track.trackId) &&
                (!track.localTrackUuid || !candidateSet.has(track.localTrackUuid)) &&
                !candidateSet.has(track.sourceItemId)
              ) {
                return encodeError(400, 'INVALID_REQUEST', '所选曲目不在当前待选版本候选列表内，未修改既有偏好或关闭待办。', {
                  detail: {
                    reason: 'not_in_candidates',
                    conflictId: existingConflict.conflictId,
                    selectedTrackId: req.selectedTrackId!,
                  },
                });
              }
              if (
                (req.selectedVersionId && track.versionId !== req.selectedVersionId) ||
                (req.selectedContentRevision && track.contentRevision !== req.selectedContentRevision)
              ) {
                return encodeError(409, 'CONTENT_REVISION_MISMATCH', '所选发行版本修订已变化，原待办与既有偏好已保留。', {
                  detail: {
                    currentVersionId: track.versionId,
                    currentContentRevision: track.contentRevision,
                  },
                });
              }
              const elig = classifyTrackMetadataEligibility(track);
              if (!elig.eligible) {
                return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '所选发行版本当前不可离线原件交付，原待办与既有偏好已保留。', {
                  detail: { reason: elig.reason },
                });
              }
              if (
                track.sourceRootIdentity?.hasPhysicalIdentity &&
                track.relativePath &&
                !(await verifyOneSourceCatalogFileAvailableAsync(
                  track.sourceRootIdentity,
                  track.relativePath,
                  track.expectedFileSignature,
                ))
              ) {
                return encodeError(409, 'ORIGINAL_NOT_ELIGIBLE', '所选发行版本所属曲库尚未确认重挂或原件不可核验，原待办与既有偏好已保留。', {
                  detail: { reason: 'source_unavailable' },
                });
              }
              editionPrefToApply = {
                recordingId: targetRecordingId,
                trackId: track.trackId,
                versionId: track.versionId,
                contentRevision: track.contentRevision,
                title: track.title ?? null,
                artists: Array.isArray(track.artists) ? [...track.artists] : [],
                album: track.album ?? null,
                durationMs: track.durationMs ?? null,
                matchIds: [
                  req.selectedTrackId!,
                  track.trackId,
                  ...(track.localTrackUuid ? [track.localTrackUuid] : []),
                  track.sourceItemId,
                ],
              };
            }

            // 3. Single atomic SQLite transaction: re-verifies status='open', updates conflict + edition preference + inboxRevision together!
            const { conflict: resolved, inboxRevisionByDeviceKey } = options.store.resolveConflictAtomically({
              datasetId,
              memberId: boundMemberId,
              conflictId: req.conflictId,
              resolution: req.resolution,
              ...(req.resolution === 'select_edition' ? { expectedKind: 'edition_selection_required' as const } : {}),
              ...(editionPrefToApply ? { editionPref: editionPrefToApply, bumpScopes: [callerScope] } : {}),
            });
            const storeRev =
              inboxRevisionByDeviceKey.get(`${callerScope.deviceId}:${callerScope.deviceEpoch}`) ??
              options.store.getInboxRevision(callerScope);
            const appliedEffect =
              req.resolution === 'select_edition'
                ? ('edition_preference_updated' as const)
                : req.resolution === 'keep_server'
                  ? ('ledger_only_keep_server' as const)
                  : req.resolution === 'apply_client'
                    ? ('ledger_only_resubmit_required' as const)
                    : ('ledger_dismissed' as const);

            const skeletonsAfter = await buildInboxSkeletons(callerScope, input.signal);
            const response: MobileOneConflictResolveResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              operationId: opKey,
              replayed: false,
              conflict: resolved,
              appliedEffect,
              inboxRevision: computeInboxSnapshotRevision(storeRev, skeletonsAfter),
            };
            options.store.saveOperationReceipt(callerScope, `conflict:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // 18. GET /mobile/v1/one/queue/state (MO-05 member-isolated long queue >5,000)
          if (input.method === 'GET' && input.path === QUEUE_STATE_PATH) {
            const rawRadius = q.get('windowRadius');
            const windowRadius = rawRadius === undefined ? 25 : Number(rawRadius);
            if (!Number.isSafeInteger(windowRadius) || windowRadius < 0 || windowRadius > 100) {
              return encodeError(400, 'INVALID_REQUEST', 'windowRadius 必须在 0..100 之间。');
            }
            const head = options.store.getQueueHead(datasetId, boundMemberId);
            const win = options.store.readQueueWindow(datasetId, boundMemberId, {
              aroundEntryId: head.currentEntryId,
              windowRadius,
            });
            const makeQCursor = (o: number) =>
              `qv1:${Buffer.from(
                JSON.stringify({ ds: datasetId, ms: memberScope, qr: win.head.queueRevision, rnd: win.head.roundId, o }),
                'utf8',
              ).toString('base64url')}`;
            const response: MobileOneQueueStateResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              head: win.head,
              window: {
                startIndex: win.startIndex,
                endIndex: win.endIndex,
                totalEntries: win.head.totalEntries,
                byteLength: win.byteLength,
                nextCursor:
                  win.entries.length > 0 && win.endIndex >= 0 && win.endIndex + 1 < win.head.totalEntries
                    ? makeQCursor(win.endIndex + 1)
                    : null,
                prevCursor:
                  win.startIndex > 0 && win.head.totalEntries > 0
                    ? makeQCursor(
                        Math.max(
                          0,
                          Math.min(win.startIndex, win.head.totalEntries) - Math.max(1, win.entries.length),
                        ),
                      )
                    : null,
                entries: win.entries,
              },
            };
            return encodeJson(200, response, [], beforeSend);
          }

          // 19. GET /mobile/v1/one/queue/window (MO-05 byte-budgeted snapshot-bound queue paging)
          if (input.method === 'GET' && input.path === QUEUE_WINDOW_PATH) {
            const rawLimit = q.get('limit');
            const limit = rawLimit === undefined ? 100 : Number(rawLimit);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxQueueWindowLimit) {
              return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxQueueWindowLimit} 之间。`);
            }
            const head = options.store.getQueueHead(datasetId, boundMemberId);
            const expectedQueueRev = q.get('expectedQueueRevision');
            if (expectedQueueRev && expectedQueueRev !== head.queueRevision) {
              return encodeError(409, 'QUEUE_REVISION_CONFLICT', '共享队列修订已变化，请重新读取队列头。', {
                detail: {
                  currentQueueRevision: head.queueRevision,
                  ...(head.entriesRevision ? { currentEntriesRevision: head.entriesRevision } : {}),
                  currentRoundId: head.roundId,
                },
              });
            }
            const expectedEntriesRev = q.get('expectedEntriesRevision');
            if (expectedEntriesRev && expectedEntriesRev !== head.entriesRevision) {
              return encodeError(409, 'QUEUE_REVISION_CONFLICT', '共享队列曲目列表或顺序已变化，请重新读取队列头。', {
                detail: {
                  currentQueueRevision: head.queueRevision,
                  ...(head.entriesRevision ? { currentEntriesRevision: head.entriesRevision } : {}),
                  currentRoundId: head.roundId,
                },
              });
            }

            let offset = Number(q.get('offset') ?? 0);
            const aroundEntryId = q.get('aroundEntryId');
            const rawCursor = q.get('cursor');
            if (rawCursor !== undefined) {
              if (!rawCursor.startsWith('qv1:') || rawCursor.length > 512) {
                return encodeError(400, 'INVALID_REQUEST', '队列游标格式无效。');
              }
              try {
                const decoded = JSON.parse(Buffer.from(rawCursor.slice(4), 'base64url').toString('utf8')) as {
                  ds?: string;
                  ms?: string;
                  qr?: string;
                  rnd?: string;
                  o?: number;
                };
                if (decoded.ds !== datasetId) {
                  return encodeError(409, 'SOURCE_CHANGED', '队列游标所属数据集已变更。');
                }
                if (decoded.ms !== memberScope) {
                  return encodeError(409, 'MEMBER_BINDING_CHANGED', '队列游标不属于当前成员。');
                }
                if (decoded.qr !== head.queueRevision || decoded.rnd !== head.roundId) {
                  return encodeError(409, 'QUEUE_REVISION_CONFLICT', '分页期间共享队列或随机轮次已变化，请重读队列头。', {
                    retryable: true,
                    detail: {
                      currentQueueRevision: head.queueRevision,
                      ...(head.entriesRevision ? { currentEntriesRevision: head.entriesRevision } : {}),
                      currentRoundId: head.roundId,
                    },
                  });
                }
                if (typeof decoded.o !== 'number' || !Number.isSafeInteger(decoded.o) || decoded.o < 0) {
                  return encodeError(400, 'INVALID_REQUEST', '队列游标偏移无效。');
                }
                offset = decoded.o;
              } catch {
                return encodeError(400, 'INVALID_REQUEST', '队列游标解码失败。');
              }
            } else if (!Number.isSafeInteger(offset) || offset < 0) {
              return encodeError(400, 'INVALID_REQUEST', 'offset 参数无效。');
            }

            const win = options.store.readQueueWindow(datasetId, boundMemberId, {
              offset,
              limit,
              ...(aroundEntryId ? { aroundEntryId } : {}),
            });
            const makeQCursor = (o: number) =>
              `qv1:${Buffer.from(
                JSON.stringify({ ds: datasetId, ms: memberScope, qr: win.head.queueRevision, rnd: win.head.roundId, o }),
                'utf8',
              ).toString('base64url')}`;
            const response: MobileOneQueueWindowResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              queueRevision: win.head.queueRevision,
              ...(win.head.entriesRevision ? { entriesRevision: win.head.entriesRevision } : {}),
              roundId: win.head.roundId,
              shuffleMode: win.head.shuffleMode,
              window: {
                startIndex: win.startIndex,
                endIndex: win.endIndex,
                totalEntries: win.head.totalEntries,
                byteLength: win.byteLength,
                nextCursor:
                  win.entries.length > 0 && win.endIndex >= 0 && win.endIndex + 1 < win.head.totalEntries
                    ? makeQCursor(win.endIndex + 1)
                    : null,
                prevCursor:
                  win.startIndex > 0 && win.head.totalEntries > 0
                    ? makeQCursor(
                        Math.max(
                          0,
                          Math.min(win.startIndex, win.head.totalEntries) - Math.max(1, win.entries.length),
                        ),
                      )
                    : null,
                entries: win.entries,
              },
            };
            return encodeJson(200, response, [], beforeSend);
          }

          // 20. POST /mobile/v1/one/queue/mutate (MO-05 member-isolated >5,000 queue + chunked replace + rounds)
          if (input.method === 'POST' && input.path === QUEUE_MUTATE_PATH) {
            const opKey = requireIdempotencyKey(input.headers);
            if (input.body.byteLength > MOBILE_ONE_QUEUE_MUTATE_JSON_MAX_BYTES) {
              return encodeError(400, 'INVALID_REQUEST', '队列变更单次请求体超出 1 MiB 上限，请按分片提交。');
            }
            let rawQueueBody: unknown;
            try {
              rawQueueBody = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input.body));
            } catch {
              return encodeError(400, 'INVALID_REQUEST', '队列变更请求不是合法 UTF-8 JSON。');
            }
            if (!isMobileOneQueueMutateRequest(rawQueueBody)) {
              return encodeError(400, 'INVALID_REQUEST', '队列变更请求参数无效。');
            }
            const req = rawQueueBody;
            const reqHash = onePayloadHash(['queue.mutate', req]);
            const priorOp = options.store.getOperationReceipt(callerScope, `queue:${opKey}`);
            if (priorOp) {
              if (priorOp.payloadHash !== reqHash) {
                return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的队列变更请求。');
              }
              return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
            }

            if (req.action === 'replace_all' && (req.replaceStage === 'start' || req.replaceStage === 'append')) {
              const staged = options.store.stageQueueReplaceChunk(callerScope, {
                stage: req.replaceStage,
                ...(req.stagingSessionId !== undefined ? { sessionId: req.stagingSessionId } : {}),
                ...(req.expectedQueueRevision !== undefined ? { expectedQueueRevision: req.expectedQueueRevision } : {}),
                ...(req.expectedEntriesRevision !== undefined ? { expectedEntriesRevision: req.expectedEntriesRevision } : {}),
                entries: req.entries ?? [],
              });
              const head = options.store.getQueueHead(datasetId, boundMemberId);
              const response: MobileOneQueueMutateResponse = {
                contractVersion: MOBILE_ONE_CONTRACT_VERSION,
                datasetId,
                memberScope,
                operationId: opKey,
                replayed: false,
                stagedOnly: true,
                stagingSessionId: staged.stagingSessionId,
                stagedCount: staged.stagedCount,
                head,
              };
              options.store.saveOperationReceipt(callerScope, `queue:${opKey}`, reqHash, 200, response);
              return encodeJson(200, response, [], beforeSend);
            }

            const head = options.store.mutateQueue(callerScope, {
              action: req.action,
              ...(req.expectedQueueRevision !== undefined ? { expectedQueueRevision: req.expectedQueueRevision } : {}),
              ...(req.expectedEntriesRevision !== undefined ? { expectedEntriesRevision: req.expectedEntriesRevision } : {}),
              ...(req.replaceStage !== undefined ? { replaceStage: req.replaceStage } : {}),
              ...(req.stagingSessionId !== undefined ? { stagingSessionId: req.stagingSessionId } : {}),
              ...(req.confirmClear !== undefined ? { confirmClear: req.confirmClear } : {}),
              ...(req.expectedTotalEntries !== undefined ? { expectedTotalEntries: req.expectedTotalEntries } : {}),
              ...(req.entries !== undefined ? { entries: req.entries } : {}),
              ...(req.removeEntryIds !== undefined ? { removeEntryIds: req.removeEntryIds } : {}),
              ...(req.moveEntryId !== undefined ? { moveEntryId: req.moveEntryId } : {}),
              ...(req.targetIndex !== undefined ? { targetIndex: req.targetIndex } : {}),
              ...(req.currentEntryId !== undefined ? { currentEntryId: req.currentEntryId } : {}),
              ...(req.positionMs !== undefined ? { positionMs: req.positionMs } : {}),
              ...(req.shuffleMode !== undefined ? { shuffleMode: req.shuffleMode } : {}),
              ...(req.repeatMode !== undefined ? { repeatMode: req.repeatMode } : {}),
              ...(req.newRound !== undefined ? { newRound: req.newRound } : {}),
            });
            const response: MobileOneQueueMutateResponse = {
              contractVersion: MOBILE_ONE_CONTRACT_VERSION,
              datasetId,
              memberScope,
              operationId: opKey,
              replayed: false,
              stagedOnly: false,
              stagingSessionId: null,
              stagedCount: null,
              head,
            };
            options.store.saveOperationReceipt(callerScope, `queue:${opKey}`, reqHash, 200, response);
            return encodeJson(200, response, [], beforeSend);
          }

          // Batch 3 (`one-v1.3.0`): MO-06 N200 Relay & Temp Upload, MO-08 Lyrics & VU Envelope, MO-09 Tape Sessions
          const callerDeviceType = family ? family.deviceType(deviceId, deviceEpoch) : 'mousa_one';
          const effectiveClientKind: 'mousa_one' | 'ios' | 'mac' =
            callerDeviceType === 'ios' || requestedClientKind === 'ios' ? 'ios' : 'mousa_one';
          const batch3Reply = await dispatchBatch3OneRoute({
            method: input.method,
            path: input.path,
            query: q,
            headers: input.headers,
            body: input.body,
            signal: input.signal,
            datasetId,
            boundMemberId,
            memberScope,
            callerScope,
            clientKind: effectiveClientKind,
            store: options.store,
            port: options.port,
            ...(options.relayPort ? { relayPort: options.relayPort } : {}),
            inFlightRelayControlOps,
            beforeSend,
            requireIdempotencyKey,
            encodeJson,
            encodeError,
          });
          if (batch3Reply) return batch3Reply;

          // Batch 4 (`one-v1.4.0`): MO-10 Cover Designs, MO-11 Recording Drafts (media-planner), MO-12 Physical Tape Shelf & J-Card
          const batch4Reply = await dispatchBatch4OneRoute({
            method: input.method,
            path: input.path,
            query: q,
            headers: input.headers,
            body: input.body,
            signal: input.signal,
            datasetId,
            boundMemberId,
            memberScope,
            callerScope,
            store: options.store,
            port: options.port,
            ...(options.physicalArchiveBridge ? { physicalArchiveBridge: options.physicalArchiveBridge } : {}),
            ...(options.collectionStockProvider ? { collectionStockProvider: options.collectionStockProvider } : {}),
            ...(options.coverArtworkResolver ? { coverArtworkResolver: options.coverArtworkResolver } : {}),
            beforeSend,
            requireIdempotencyKey,
            encodeJson,
            encodeBinary,
            encodeError,
          });
          if (batch4Reply) return batch4Reply;

          // C19 (MO-02): Home recent distinct releases & hearts, album disc/track paging, exact-edition small artwork & lyrics, read-only Daily 35 & unified search
          const c19Reply = await dispatchC19MobileOneRoute({
            method: input.method,
            path: input.path,
            query: q,
            headers: input.headers,
            body: input.body,
            signal: input.signal,
            datasetId,
            memberId: boundMemberId,
            memberScope,
            port: options.port,
            store: options.store,
            trialAllowlistPolicy: activeTrialPolicy,
            ...(options.coverArtworkResolver ? { coverArtworkResolver: options.coverArtworkResolver } : {}),
            ...(options.daily35Provider ? { daily35Provider: options.daily35Provider } : {}),
            ...(options.onlineSearchProvider ? { onlineSearchProvider: options.onlineSearchProvider } : {}),
            beforeSend,
            encodeJson,
            encodeError,
          });
          if (c19Reply) return c19Reply;

          return encodeError(404, 'NOT_FOUND', '未找到对应的 Mousa One 接口。');
        });
      } catch (err) {
        return encodeCaughtError(err);
      }
    },
  };
}
