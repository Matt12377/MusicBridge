/**
 * Mousa One (Sony NW-ZX706) Batch 1 Formal Wire Contracts (`one-v1.1.0`).
 *
 * Isolation & backward-compatibility invariants:
 * - Lives strictly under `/mobile/v1/one/*`; never mutates `/mobile/v1/connection`,
 *   `/mobile/v1/connection/paths`, SRP pairing bootstrap, legacy `Capabilities` (`0.1.0`),
 *   legacy `MBUIContentCapabilities` (`1.0.0`), or any closed iOS (`b222b95`) enum.
 * - All SHA-256 digests are lowercase 64-char hex (`^[0-9a-f]{64}$`).
 * - Original file downloads use a dedicated transfer lane outside the 8-slot playback
 *   resource pool and 60s playback ticket TTL.
 * - `one-v1.1.0` incorporates MO706-C2 readback:
 *   1. Server-authoritative `heartRevision` + `expectedHeartRevision` precondition
 *      (`409 HEART_REVISION_CONFLICT`) eliminating clock-skew ambiguity.
 *   2. Optional binding precondition headers (`X-Mousa-Expected-Dataset-Id`,
 *      `X-Mousa-Expected-Member-Scope`, `X-Mousa-Expected-Device-Epoch`).
 *   3. Exact FLAC STREAMINFO `totalFrames` on `MobileOneAudioSpec` + `X-Mousa-Total-Frames`.
 *   4. Snapshot-bound inbox pagination cursors (`409 INBOX_CURSOR_EXPIRED`) decoupled
 *      from receipt progress updates.
 *   5. Extended transfer receipt verification (`verifiedTotalFrames`, `verifiedSampleRateHz`,
 *      `verifiedBitsPerSample`, `verifiedChannels`, `verifiedCueRange`, `UNSUPPORTED_DEVICE_SPEC`).
 * - `one-v1.2.0` adds Batch 2 (100% additive & backward-compatible with `one-v1.1.0`):
 *   1. MO-02 Incremental Catalog Delta (`GET /mobile/v1/one/catalog/delta`).
 *   2. MO-04 / MO-07 Playlist Follow / Unfollow (`GET/POST /mobile/v1/one/playlists/*`) &
 *      Cross-Device Conflict Ledger (`GET /mobile/v1/one/conflicts`, `POST /mobile/v1/one/conflicts/resolve`).
 *   3. MO-05 Per-Member Long Shared Queue (>5,000 entries, byte-budgeted window reads <=512 KiB,
 *      chunked atomic replace, fixed shuffle rounds, optimistic concurrency `409 QUEUE_REVISION_CONFLICT`).
 *   4. Additive `memberOneDevices` summary on `GET /mobile/v1/one/capabilities` for lightweight iPhone/Mac send & progress.
 */

export const MOBILE_ONE_CONTRACT_VERSION = 'one-v1.2.0' as const;
export const MOBILE_ONE_BATCH3_CONTRACT_VERSION = 'one-v1.3.0' as const;
export const MOBILE_ONE_BATCH4_CONTRACT_VERSION = 'one-v1.4.0' as const;
export const MOBILE_ONE_SUPPORTED_CONTRACT_VERSIONS = ['one-v1.1.0', 'one-v1.2.0', 'one-v1.3.0', 'one-v1.4.0'] as const;
export const MOBILE_ONE_PATH_PREFIX = '/mobile/v1/one' as const;
export const MOBILE_ONE_HEART_ABSENT_REVISION = 'hr:absent' as const;

export const MOBILE_ONE_HEADERS = Object.freeze({
  expectedDatasetId: 'X-Mousa-Expected-Dataset-Id',
  expectedMemberScope: 'X-Mousa-Expected-Member-Scope',
  expectedDeviceEpoch: 'X-Mousa-Expected-Device-Epoch',
  expectedVersionId: 'X-Mousa-Expected-Version-Id',
  expectedContentRevision: 'X-Mousa-Expected-Content-Revision',
  expectedSha256: 'X-Mousa-Expected-Sha256',
  versionId: 'X-Mousa-Version-Id',
  contentRevision: 'X-Mousa-Content-Revision',
  fileSha256: 'X-Mousa-File-Sha256',
  processingMode: 'X-Mousa-Processing-Mode',
  totalFrames: 'X-Mousa-Total-Frames',
  chunkOffset: 'X-Mousa-Chunk-Offset',
  chunkSha256: 'X-Mousa-Chunk-Sha256',
});

export const MOBILE_ONE_LIMITS = Object.freeze({
  maxConcurrentDownloads: 2,
  maxBatchTrackIds: 100,
  maxBatchRecordingIds: 100,
  maxInboxPageSize: 100,
  maxReceiptBatchSize: 100,
  maxSendItemsPerRequest: 100,
  maxCatalogDeltaPageSize: 200,
  maxPlaylistFollowItems: 500,
  maxPlaylistFollowItemsPageSize: 100,
  maxQueueEntries: 250_000,
  maxQueueWindowLimit: 200,
  maxQueuePageBytes: 512 * 1024,
  maxQueueMutateBatch: 1_000,
  queueStagingTtlMs: 15 * 60 * 1000,
  maxRelayTempUploadBytes: 4 * 1024 * 1024,
  maxRelayTempUploadStreamBytes: 256 * 1024 * 1024,
  maxRelayTempUploadChunkBytes: 1 * 1024 * 1024,
  relayTempUploadTtlMs: 30 * 60 * 1000,
  maxEnvelopeFramesPerPage: 1_200,
  maxTapeSessionTracks: 200,
  maxTapeSessionsPageSize: 100,
  maxCoverAssetBytes: 512 * 1024,
  maxRecordingDraftTracks: 200,
  maxPhysicalTapesPageSize: 50,
  minTapeLengthMinutes: 1,
  maxTapeLengthMinutes: 360,
  commonTapeLengths: Object.freeze([46, 54, 60, 74, 90, 100, 120] as const),
  maxCollectionTapesPageSize: 50,
  maxSavedPlaylistTracks: 500,
  maxHomeRecentReleases: 20,
  defaultHomeRecentReleases: 3,
  maxHomeHeartsPageSize: 100,
  maxAlbumTracksPageSize: 100,
  maxArtworkBatchSize: 100,
  maxArtworkThumbBytes: 512 * 1024,
  allowedArtworkThumbSizes: Object.freeze([96, 160, 256, 512] as const),
  maxLyricsBatchSize: 100,
  maxLyricsSourceBytes: 256 * 1024,
  maxLyricsLines: 2000,
  maxSearchPageSize: 50,
  maxDaily35PageSize: 50,
  downloadChunkBytes: 64 * 1024,
  maxIdLength: 256,
  maxTitleQueryLength: 120,
});

export const MOBILE_ONE_LOUDNESS_REFERENCE = Object.freeze({
  targetLufs: -16.0,
  truePeakCeilingDbtp: -0.5,
  minGainDb: -24.0,
  maxGainDb: 12.0,
  quietFloorLufs: -65.0,
  boostRequiresTruePeak: true,
});

export const MOBILE_ONE_ERROR_CODES = [
  'UNAUTHORIZED',
  'FORBIDDEN_UNBOUND',
  'DEVICE_REVOKED',
  'MEMBER_BINDING_CHANGED',
  'MEMBER_MISMATCH',
  'ONE_FEATURE_DISABLED',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'ORIGINAL_NOT_ELIGIBLE',
  'CONTENT_REVISION_MISMATCH',
  'HEART_REVISION_CONFLICT',
  'INBOX_CURSOR_EXPIRED',
  'CATALOG_CURSOR_EXPIRED',
  'PLAYLIST_CURSOR_EXPIRED',
  'PHYSICAL_SHELF_CURSOR_EXPIRED',
  'COLLECTION_CURSOR_EXPIRED',
  'PLAYLIST_REVISION_CONFLICT',
  'PLAYLIST_TRACK_LIMIT_EXCEEDED',
  'QUEUE_REVISION_CONFLICT',
  'QUEUE_STAGING_INVALID',
  'PLAYLIST_NOT_FOUND',
  'CONFLICT_NOT_FOUND',
  'CONFLICT_ALREADY_RESOLVED',
  'HOME_VOLUME_FORBIDDEN',
  'RELAY_UNAVAILABLE',
  'RELAY_REVISION_CONFLICT',
  'RELAY_CONTROL_OWNED_BY_OTHER',
  'RELAY_PICKUP_UNVERIFIED',
  'RELAY_UPLOAD_TOO_LARGE',
  'RELAY_UPLOAD_NOT_FOUND',
  'RELAY_UPLOAD_SESSION_INVALID',
  'RELAY_UPLOAD_OFFSET_MISMATCH',
  'RELAY_UPLOAD_INCOMPLETE',
  'TAPE_SESSION_NOT_FOUND',
  'TAPE_SESSION_CONFLICT',
  'COVER_DESIGN_NOT_FOUND',
  'DRAFT_NOT_FOUND',
  'DRAFT_OVERFLOW',
  'PHYSICAL_TAPE_NOT_FOUND',
  'JCARD_ASSET_UNAVAILABLE',
  'ALBUM_NOT_FOUND',
  'ARTWORK_NOT_FOUND',
  'ARTWORK_UNAUTHORIZED',
  'IDEMPOTENCY_KEY_REQUIRED',
  'IDEMPOTENCY_CONFLICT',
  'RANGE_NOT_SATISFIABLE',
  'RECEIPT_VERIFICATION_FAILED',
  'ONE_TRANSFER_BUSY',
  'TRIAL_ALLOWLIST_FORBIDDEN',
  'TRIAL_ALLOWLIST_INVALID',
  'SOURCE_CHANGED',
  'BUSY',
] as const;
export type MobileOneErrorCode = (typeof MOBILE_ONE_ERROR_CODES)[number];

export interface MobileOneErrorBody {
  readonly code: MobileOneErrorCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

export type MobileOneDeviceType = 'mousa_one' | 'ios' | 'unknown';

export type MobileOneOriginalFormat = 'flac' | 'wav' | 'alac' | 'aiff' | 'mp3';

export type MobileOneOriginalIneligibleReason =
  | 'online_only'
  | 'cue_segment_not_yet_supported'
  | 'dsd_raw_not_yet_supported'
  | 'unsupported_format'
  | 'source_unavailable';

export type MobileOneResolutionState =
  | 'resolved_original'
  | 'edition_selection_required'
  | 'online_only'
  | 'specified_version_unavailable'
  | 'source_unavailable'
  | 'unsupported_format';

export type MobileOneRetentionKind = 'heart' | 'manual_send' | 'playlist_follow';

export type MobileOneTransferState =
  | 'queued'
  | 'dispatched'
  | 'transferred_unverified'
  | 'verified_playable'
  | 'failed'
  | 'paused_manual';

export type MobileOneLoudnessStatus =
  | 'measured'
  | 'unmeasured'
  | 'version_mismatch'
  | 'not_found';

export interface MobileOneCueRange {
  readonly startFrame: number;
  readonly endFrame: number | null;
  readonly timebaseHz: number;
}

export interface MobileOneAudioSpec {
  readonly container: string;
  readonly codec: string;
  readonly sampleRateHz: number | null;
  readonly bitsPerSample: number | null;
  readonly channels: number | null;
  readonly bitrateKbps: number | null;
  /** Exact total sample frames from container header (e.g., FLAC STREAMINFO 36-bit total samples); null if unknown or non-parsed container. */
  readonly totalFrames: number | null;
  readonly lossless: boolean;
}

export interface MobileOneLoudnessReading {
  readonly status: MobileOneLoudnessStatus;
  readonly integratedLufs: number | null;
  readonly truePeakDbtp: number | null;
  readonly albumIntegratedLufs: number | null;
  readonly albumTruePeakDbtp: number | null;
  readonly measurementRevision: string | null;
  readonly analyzedAt: number | null;
}

export interface MobileOneOriginalInfo {
  readonly eligible: boolean;
  readonly ineligibleReason: MobileOneOriginalIneligibleReason | null;
  readonly byteSize: number | null;
  readonly sha256: string | null;
  readonly contentType: string | null;
  readonly processingMode: 'direct_original' | 'none';
}

export interface MobileOneTrackEdition {
  readonly datasetId: string;
  readonly source: 'local' | 'netease';
  readonly trackId: string;
  readonly localTrackUuid: string | null;
  readonly sourceItemId: string;
  readonly recordingId: string | null;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string | null;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly albumArtist: string;
  readonly albumId?: string | null;
  readonly artworkId?: string | null;
  readonly artworkRevision?: string | null;
  readonly artworkSha256?: string | null;
  readonly discNumber?: number | null;
  readonly trackNumber?: number | null;
  readonly year?: number | null;
  readonly releaseEdition?: string | null;
  readonly addedAt?: string | null;
  readonly addedAtMs?: number | null;
  readonly addedAtSource?: MobileOneAddedAtSource;
  readonly editionLabel: string;
  readonly durationMs: number | null;
  readonly audio: MobileOneAudioSpec;
  readonly isCueSegment: boolean;
  readonly cueRange: MobileOneCueRange | null;
  readonly original: MobileOneOriginalInfo;
  readonly loudness: MobileOneLoudnessReading;
  /** Current server-authoritative heart state revision for this recording under the caller member, or null if recordingId is absent. */
  readonly heartRevision?: string | null;
}

export type MobileOneAddedAtSource =
  | 'ledger_create_edition'
  | 'ledger_create_track'
  | 'ledger_register_asset'
  | 'explicit_fixture'
  | 'unknown';

export type MobileOneAvailableSourceKind =
  | 'local_original'
  | 'local_cue'
  | 'local_unavailable'
  | 'netease_online';

export type MobileOneArtworkStatus = 'available' | 'missing' | 'unauthorized' | 'edition_mismatch';
export type MobileOneArtworkOwnership =
  | 'local_library_selection'
  | 'local_folder'
  | 'local_embedded'
  | 'provider_online'
  | 'synthetic_fixture'
  | 'none';
export type MobileOneArtworkRightsState =
  | 'authorized_local'
  | 'root_unauthorized'
  | 'online_restricted'
  | 'not_present';

export type MobileOneLyricsStatus = 'available' | 'missing' | 'unauthorized' | 'rights_restricted' | 'edition_mismatch';
export type MobileOneLyricsOwnership =
  | 'local_sidecar'
  | 'local_embedded'
  | 'local_private_confirmed'
  | 'provider_online'
  | 'synthetic_fixture'
  | 'none';
export type MobileOneLyricsRightsState =
  | 'authorized_local'
  | 'member_private_confirmed'
  | 'root_unauthorized'
  | 'online_rights_restricted'
  | 'not_present';

export interface MobileOneMemberDeviceSummary {
  readonly deviceId: string;
  readonly deviceEpoch: number;
  readonly label: string;
  readonly model: string | null;
  readonly pendingTransfer: boolean;
  readonly inboxSummary: {
    readonly total: number;
    readonly verifiedPlayable: number;
    readonly transferredUnverified: number;
    readonly inProgress: number;
    readonly failed: number;
    readonly needEditionChoice: number;
  };
}

/** GET /mobile/v1/one/capabilities */
export interface MobileOneTrialAllowlistSummary {
  readonly active: boolean;
  readonly valid: boolean;
  readonly mode: 'unrestricted' | 'strict_allowlist_v1';
  readonly maxEntries: number | null;
  readonly entryCount: number | null;
  readonly policySha256: string | null;
  readonly writeProtected: boolean;
  readonly autoHeartSyncBlocked: boolean;
}

export interface MobileOneCapabilities {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  /** Additive advertisement of all supported protocol versions (incl. Batch 3 one-v1.3.0 & Batch 4 one-v1.4.0) while keeping contractVersion='one-v1.2.0' for One 0.9.5 compatibility. */
  readonly supportedContractVersions?: readonly string[];
  readonly enabled: boolean;
  readonly serverId: string;
  readonly datasetId: string;
  readonly deviceId: string;
  readonly deviceEpoch: number;
  readonly deviceType: MobileOneDeviceType;
  readonly member: {
    readonly bound: boolean;
    readonly memberId: string | null;
    readonly memberScope: string | null;
    readonly memberName: string | null;
    readonly primary: boolean;
    readonly personalDomain: string | null;
    readonly handoff: string | null;
  };
  /** Verifiable status of Mousa One strict trial allowlist mode (contains zero private song/path/ID info). */
  readonly trialAllowlist?: MobileOneTrialAllowlistSummary;
  /** Same-member Mousa One devices visible to both One and iPhone for lightweight send & progress. */
  readonly memberOneDevices?: readonly MobileOneMemberDeviceSummary[];
  readonly features: {
    readonly originalTransfer: boolean;
    readonly originalRangeResume: boolean;
    readonly originalFormats: readonly MobileOneOriginalFormat[];
    readonly cueSegments: boolean;
    readonly rawDsd: boolean;
    readonly explicitHeartEdition: boolean;
    readonly deviceInbox: boolean;
    readonly loudnessBatch: boolean;
    readonly catalogDelta: boolean;
    readonly longQueueRounds: boolean;
    readonly n200Relay: boolean;
    readonly tapeHistory: boolean;
    readonly recordingDrafts: boolean;
    readonly relayEnvelope?: boolean;
    readonly coverDesigns?: boolean;
    readonly physicalTapes?: boolean;
    readonly inboxReceiptsBatch?: boolean;
    readonly inboxLightweightMode?: boolean;
    readonly playlistFollowItems?: boolean;
    readonly relayTempUploadChunked?: boolean;
    readonly sharedQueueAutoContinue?: boolean;
    readonly strictRelayControl?: boolean;
    readonly strictRelayPickupEvidence?: boolean;
    readonly relayOutputBinding?: boolean;
    readonly queueExpectedEntriesRevision?: boolean;
    readonly flexibleTapeLengths?: boolean;
    readonly collectionTapeSelection?: boolean;
    readonly tapeSaveToPersonalPlaylist?: boolean;
    readonly coverArtworkResolution?: boolean;
    readonly physicalShelfCompletePaging?: boolean;
    readonly jcardVerifiedAssets?: boolean;
    readonly homeOverview?: boolean;
    readonly albumTracklistPaging?: boolean;
    readonly releaseArtworkThumbs?: boolean;
    readonly exactEditionLyrics?: boolean;
    readonly daily35Readonly?: boolean;
    readonly unifiedSearchReadonly?: boolean;
    readonly integratedOnlineReadonly?: boolean;
    readonly searchCompletePaging?: boolean;
    readonly wavOriginalComplete?: boolean;
    readonly governanceVisibilitySync?: boolean;
    readonly libraryManagementVisibility?: boolean;
    readonly standaloneWholeDiscProtection?: boolean;
    readonly trialAllowlistMode?: boolean;
  };
  readonly limits: {
    readonly maxConcurrentDownloads: number;
    readonly maxBatchTrackIds: number;
    readonly maxInboxPageSize: number;
    readonly downloadChunkBytes: number;
    readonly maxQueueEntries?: number;
    readonly maxQueueMutateBatch?: number;
    readonly maxQueueWindowLimit?: number;
    readonly maxQueuePageBytes?: number;
    readonly maxRelayTempUploadBytes?: number;
    readonly maxRelayTempUploadStreamBytes?: number;
    readonly maxRelayTempUploadChunkBytes?: number;
    readonly relayTempUploadTtlMs?: number;
    readonly minTapeLengthMinutes?: number;
    readonly maxTapeLengthMinutes?: number;
    readonly commonTapeLengths?: readonly number[];
    readonly maxSavedPlaylistTracks?: number;
    readonly maxCollectionTapesPageSize?: number;
    readonly maxHomeRecentReleases?: number;
    readonly maxAlbumTracksPageSize?: number;
    readonly maxArtworkBatchSize?: number;
    readonly maxArtworkThumbBytes?: number;
    readonly maxLyricsBatchSize?: number;
    readonly maxSearchPageSize?: number;
  };
  readonly loudnessReference: typeof MOBILE_ONE_LOUDNESS_REFERENCE;
}

/** POST /mobile/v1/one/tracks/editions */
export interface MobileOneEditionQueryRequest {
  readonly trackIds?: readonly string[];
  readonly recordingIds?: readonly string[];
  readonly titleQuery?: string;
  readonly includeUnavailable?: boolean;
}

export interface MobileOneEditionQueryResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly libraryRevision: string;
  readonly items: readonly MobileOneTrackEdition[];
  readonly missingTrackIds: readonly string[];
}

/** GET /mobile/v1/one/originals/:trackId/meta */
export interface MobileOneOriginalMeta {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly trackId: string;
  readonly localTrackUuid: string;
  readonly assetId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly audio: MobileOneAudioSpec;
  readonly durationMs: number | null;
  readonly processingMode: 'direct_original';
  readonly supportsRange: true;
  readonly loudness: MobileOneLoudnessReading;
}

/** POST /mobile/v1/one/loudness/batch */
export interface MobileOneLoudnessBatchRequestItem {
  readonly trackId: string;
  readonly expectedVersionId?: string;
  readonly expectedContentRevision?: string;
}

export interface MobileOneLoudnessBatchRequest {
  readonly items: readonly MobileOneLoudnessBatchRequestItem[];
}

export interface MobileOneLoudnessBatchResultItem {
  readonly trackId: string;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly cueRange: MobileOneCueRange | null;
  readonly reading: MobileOneLoudnessReading;
}

export interface MobileOneLoudnessBatchResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly referenceParams: typeof MOBILE_ONE_LOUDNESS_REFERENCE;
  readonly results: readonly MobileOneLoudnessBatchResultItem[];
}

/** POST /mobile/v1/one/hearts/set */
export interface MobileOneHeartSetRequest {
  readonly recordingId?: string;
  readonly trackId?: string;
  readonly versionId?: string;
  readonly contentRevision?: string;
  readonly liked: boolean;
  /**
   * Server-authoritative baseline revision observed before this mutation (e.g. `hr:...` or `hr:absent`).
   * Strongly recommended for offline writes: if the server's live heart state for `(datasetId, personalDomain, recordingId)`
   * no longer matches `expectedHeartRevision`, the server rejects with `409 HEART_REVISION_CONFLICT` instead of relying on device clocks.
   */
  readonly expectedHeartRevision?: string;
  /** Optional diagnostic client timestamp; never overrides `expectedHeartRevision`. */
  readonly clientTimestampMs?: number;
  readonly clearAllSources?: boolean;
}

export interface MobileOneHeartSetResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly applied: boolean;
  readonly supersededByNewer: boolean;
  readonly recordingId: string;
  readonly liked: boolean;
  readonly heartRevision: string;
  readonly resolutionState: MobileOneResolutionState;
  readonly preferredEdition: {
    readonly trackId: string;
    readonly versionId: string;
    readonly contentRevision: string;
  } | null;
  readonly inboxRevision: string;
}

/** POST /mobile/v1/one/hearts/edition-preference */
export interface MobileOneHeartEditionPreferenceRequest {
  readonly recordingId: string;
  readonly trackId: string | null;
  readonly versionId?: string | null;
  readonly contentRevision?: string | null;
  readonly expectedHeartRevision?: string;
}

export interface MobileOneHeartEditionPreferenceResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly recordingId: string;
  readonly heartRevision: string;
  readonly resolutionState: MobileOneResolutionState;
  readonly preferredEdition: {
    readonly trackId: string;
    readonly versionId: string;
    readonly contentRevision: string;
  } | null;
  readonly inboxRevision: string;
}

export interface MobileOneRetentionReason {
  readonly kind: MobileOneRetentionKind;
  readonly refId: string;
  readonly createdAt: number;
}

export interface MobileOneTransferReceipt {
  readonly state: MobileOneTransferState;
  readonly receivedBytes: number;
  readonly verifiedSha256: string | null;
  readonly devicePlayable: boolean;
  readonly errorCode: string | null;
  readonly updatedAt: number;
}

export interface MobileOneInboxItem {
  readonly itemId: string;
  readonly recordingId: string | null;
  readonly heartRevision: string | null;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly resolutionState: MobileOneResolutionState;
  readonly edition: MobileOneTrackEdition | null;
  readonly candidates: readonly MobileOneTrackEdition[];
  readonly retentionReasons: readonly MobileOneRetentionReason[];
  readonly receipt: MobileOneTransferReceipt;
  readonly updatedAt: number;
}

/** GET /mobile/v1/one/inbox */
export interface MobileOneInboxPage {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly deviceId: string;
  readonly deviceEpoch: number;
  readonly inboxRevision: string;
  readonly emptyConfirmed: boolean;
  readonly totalItems: number;
  readonly nextCursor: string | null;
  readonly items: readonly MobileOneInboxItem[];
}

/** POST /mobile/v1/one/inbox/send */
export interface MobileOneInboxSendTarget {
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
}

export interface MobileOneInboxSendRequest {
  readonly targetDeviceId?: string;
  readonly reasonKind?: 'manual_send' | 'playlist_follow';
  readonly reasonRefId?: string;
  readonly items: readonly MobileOneInboxSendTarget[];
}

export interface MobileOneInboxSendResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly targetDeviceId: string;
  readonly targetDeviceEpoch: number;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly inboxRevision: string;
  readonly accepted: readonly {
    readonly itemId: string;
    readonly trackId: string;
    readonly versionId: string;
    readonly contentRevision: string;
    readonly resolutionState: MobileOneResolutionState;
  }[];
  readonly rejected: readonly {
    readonly trackId: string;
    readonly versionId: string;
    readonly reason: string;
  }[];
}

/** POST /mobile/v1/one/inbox/remove */
export interface MobileOneInboxRemoveRequest {
  readonly targetDeviceId?: string;
  readonly trackId: string;
  readonly versionId: string;
  readonly reasonKind: 'manual_send' | 'playlist_follow';
  readonly reasonRefId?: string;
}

export interface MobileOneInboxRemoveResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly targetDeviceId: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly inboxRevision: string;
  readonly itemId: string | null;
  readonly remainingRetentions: readonly MobileOneRetentionReason[];
  readonly releasable: boolean;
}

/** POST /mobile/v1/one/inbox/receipts */
export interface MobileOneInboxReceiptRequest {
  readonly itemId: string;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly state: MobileOneTransferState;
  readonly receivedBytes?: number;
  readonly verifiedSha256?: string | null;
  /** Optional container-verified exact total sample frames (checked against server FLAC STREAMINFO when both non-null). */
  readonly verifiedTotalFrames?: number | null;
  readonly verifiedSampleRateHz?: number | null;
  readonly verifiedBitsPerSample?: number | null;
  readonly verifiedChannels?: number | null;
  /** Optional CUE range verification (required if track is a CUE segment in future batches). */
  readonly verifiedCueRange?: MobileOneCueRange | null;
  readonly devicePlayable?: boolean;
  readonly errorCode?: string | null;
}

export interface MobileOneInboxReceiptResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly deviceId: string;
  readonly deviceEpoch: number;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly itemId: string;
  readonly inboxRevision: string;
  readonly receipt: MobileOneTransferReceipt;
}

/** POST /mobile/v1/one/inbox/receipts/batch (backward-compatible batch receipt reporting, <= 100 items) */
export interface MobileOneInboxReceiptBatchRequest {
  readonly items: readonly MobileOneInboxReceiptRequest[];
}

export interface MobileOneInboxReceiptBatchItemResult {
  readonly itemId: string;
  readonly ok: boolean;
  readonly receipt?: MobileOneTransferReceipt;
  readonly errorCode?: MobileOneErrorCode;
  readonly message?: string;
}

export interface MobileOneInboxReceiptBatchResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly deviceId: string;
  readonly deviceEpoch: number;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly inboxRevision: string;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly results: readonly MobileOneInboxReceiptBatchItemResult[];
}

// ---------------------------------------------------------------------------
// Batch 2 Contracts (`one-v1.2.0`): Incremental Catalog Delta, Playlist Follow,
// Cross-Device Conflicts, and Per-Member Long Shared Queue (>5,000 + Shuffle Rounds)
// ---------------------------------------------------------------------------

/** GET /mobile/v1/one/catalog/delta (MO-02) */
export interface MobileOneCatalogDeltaEntry {
  readonly trackId: string;
  readonly localTrackUuid: string;
  readonly assetId: string;
  readonly recordingId: string | null;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly albumArtist: string;
  readonly albumId?: string | null;
  readonly artworkId?: string | null;
  readonly artworkRevision?: string | null;
  readonly artworkSha256?: string | null;
  readonly discNumber?: number | null;
  readonly trackNumber?: number | null;
  readonly year?: number | null;
  readonly releaseEdition?: string | null;
  /** Genuine ingestion/addition timestamp from creation ledger ONLY (null when absent; NEVER fabricated from edits, rescans, or sync time). */
  readonly addedAt?: string | null;
  readonly addedAtMs?: number | null;
  readonly addedAtSource?: MobileOneAddedAtSource;
  readonly editionLabel: string;
  readonly durationMs: number | null;
  readonly audio: MobileOneAudioSpec;
  readonly isCueSegment: boolean;
  readonly cueRange: MobileOneCueRange | null;
  readonly originalEligible: boolean;
  readonly originalIneligibleReason: MobileOneOriginalIneligibleReason | null;
  readonly contentType: string | null;
  readonly available: boolean;
  readonly updatedAt: number;
}

export interface MobileOneCatalogDeltaResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly catalogRevision: string;
  readonly mode: 'snapshot' | 'delta';
  readonly resetRequired: boolean;
  readonly totalInSnapshot: number | null;
  readonly upserts: readonly MobileOneCatalogDeltaEntry[];
  readonly tombstones: readonly string[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

/** MO-04 / MO-07 Playlist Follow & Unfollow */
export type MobileOnePlaylistSource = 'local' | 'personal' | 'netease' | 'daily35';

export interface MobileOnePlaylistFollowItemInput {
  readonly recordingId?: string | null;
  readonly trackId?: string | null;
  readonly versionId?: string | null;
  readonly contentRevision?: string | null;
  readonly title?: string;
}

export interface MobileOnePlaylistFollowRecord {
  readonly followId: string;
  readonly playlistId: string;
  readonly playlistTitle: string;
  readonly source: MobileOnePlaylistSource;
  readonly targetDeviceId: string;
  readonly targetDeviceEpoch: number;
  readonly followRevision: string;
  readonly itemCount: number;
  readonly resolvedCount: number;
  readonly ambiguousCount: number;
  readonly unavailableCount: number;
  readonly uniqueInboxItemCount?: number;
  readonly sourceRevision?: string | null;
  readonly syncState?: 'synced' | 'source_unavailable' | 'source_stale';
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type MobileOnePlaylistSlotStatus = 'resolved' | 'ambiguous' | 'unavailable';

export interface MobileOnePlaylistFollowSlotItem {
  readonly position: number;
  readonly slotId: string;
  readonly status: MobileOnePlaylistSlotStatus;
  readonly inboxItemId: string | null;
  readonly recordingId: string | null;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly title: string | null;
  readonly artists: readonly string[];
  readonly album: string | null;
  readonly durationMs: number | null;
  readonly reason: string | null;
  readonly candidateCount: number;
  readonly candidateTrackIds: readonly string[];
  readonly receiptState: MobileOneTransferState | null;
}

/** GET /mobile/v1/one/playlists/follows/:playlistId/items (C9 bounded ordered & duplicate-preserving slots) */
export interface MobileOnePlaylistFollowItemsResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly targetDeviceId: string;
  readonly targetDeviceEpoch: number;
  readonly playlistId: string;
  readonly follow: MobileOnePlaylistFollowRecord;
  readonly followRevision: string;
  readonly totalSlots: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly items: readonly MobileOnePlaylistFollowSlotItem[];
}

export interface MobileOnePlaylistFollowsResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly follows: readonly MobileOnePlaylistFollowRecord[];
}

export interface MobileOnePlaylistFollowRequest {
  readonly targetDeviceId?: string;
  readonly playlistId: string;
  readonly playlistTitle: string;
  readonly source: MobileOnePlaylistSource;
  readonly sourceRevision?: string | null;
  readonly items: readonly MobileOnePlaylistFollowItemInput[];
}

export interface MobileOnePlaylistFollowResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly targetDeviceId: string;
  readonly targetDeviceEpoch: number;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly follow: MobileOnePlaylistFollowRecord;
  readonly inboxRevision: string;
  readonly accepted: readonly {
    readonly itemId: string;
    readonly trackId: string;
    readonly versionId: string;
    readonly contentRevision: string;
  }[];
  readonly ambiguous: readonly {
    readonly recordingId: string;
    readonly candidateCount: number;
  }[];
  readonly unavailable: readonly {
    readonly trackId: string | null;
    readonly recordingId: string | null;
    readonly reason: string;
  }[];
}

export interface MobileOnePlaylistUnfollowRequest {
  readonly targetDeviceId?: string;
  readonly playlistId: string;
}

export interface MobileOnePlaylistUnfollowResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly targetDeviceId: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly playlistId: string;
  readonly removedCount: number;
  readonly retainedByOtherCount: number;
  readonly inboxRevision: string;
}

/** MO-07 Cross-Device Conflict Ledger */
export type MobileOneConflictKind =
  | 'heart_revision_conflict'
  | 'edition_selection_required'
  | 'specified_version_unavailable'
  | 'queue_revision_conflict';

export type MobileOneConflictStatus = 'open' | 'resolved' | 'dismissed';

export type MobileOneConflictResolutionAction =
  | 'keep_server'
  | 'apply_client'
  | 'select_edition'
  | 'dismiss';

export interface MobileOneConflictRecord {
  readonly conflictId: string;
  readonly kind: MobileOneConflictKind;
  readonly status: MobileOneConflictStatus;
  readonly entityId: string;
  readonly summary: string;
  readonly serverStateJson: string;
  readonly clientStateJson: string | null;
  readonly resolution: MobileOneConflictResolutionAction | null;
  readonly deviceId?: string;
  readonly deviceEpoch?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MobileOneConflictsResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly openCount: number;
  readonly items: readonly MobileOneConflictRecord[];
}

export interface MobileOneConflictResolveRequest {
  readonly conflictId: string;
  readonly resolution: MobileOneConflictResolutionAction;
  readonly selectedTrackId?: string;
  readonly selectedVersionId?: string;
  readonly selectedContentRevision?: string;
}

export type MobileOneConflictAppliedEffect =
  | 'edition_preference_updated'
  | 'ledger_only_keep_server'
  | 'ledger_only_resubmit_required'
  | 'ledger_dismissed';

export interface MobileOneConflictResolveResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly conflict: MobileOneConflictRecord;
  /** Explicit server-side effect: `apply_client` only records the decision and requires resubmitting `/hearts/set` or `/queue/mutate`. */
  readonly appliedEffect?: MobileOneConflictAppliedEffect;
  readonly inboxRevision: string;
}

/** MO-05 Per-Member Long Shared Queue (>5,000 entries + Fixed Shuffle Rounds) */
export type MobileOneQueueShuffleMode = 'off' | 'round';
export type MobileOneQueueRepeatMode = 'off' | 'all' | 'one';

export interface MobileOneQueueEntry {
  readonly entryId: string;
  readonly orderIndex: number;
  readonly roundIndex: number;
  readonly source: 'local' | 'netease';
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly recordingId: string | null;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number | null;
}

export interface MobileOneQueueEntryInput {
  readonly entryId?: string;
  readonly source: 'local' | 'netease';
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly recordingId?: string | null;
  readonly title: string;
  readonly artist: string;
  readonly album?: string;
  readonly durationMs?: number | null;
}

export interface MobileOneQueueHead {
  readonly queueRevision: string;
  /** Persistent revision of queue entries/versions/metadata/order/shuffle-round. Unchanged by `set_cursor` or repeat-only `set_modes`. */
  readonly entriesRevision?: string;
  readonly roundId: string;
  readonly shuffleSeed: string;
  readonly shuffleMode: MobileOneQueueShuffleMode;
  readonly repeatMode: MobileOneQueueRepeatMode;
  readonly totalEntries: number;
  readonly currentEntryId: string | null;
  readonly currentIndex: number | null;
  readonly positionMs: number;
  readonly updatedByDeviceId: string | null;
  readonly updatedAt: number;
}

export interface MobileOneQueueWindowSlice {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly totalEntries: number;
  readonly byteLength: number;
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly entries: readonly MobileOneQueueEntry[];
}

export interface MobileOneQueueStateResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly head: MobileOneQueueHead;
  readonly window: MobileOneQueueWindowSlice;
}

export interface MobileOneQueueWindowResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly queueRevision: string;
  readonly entriesRevision?: string;
  readonly roundId: string;
  readonly shuffleMode: MobileOneQueueShuffleMode;
  readonly window: MobileOneQueueWindowSlice;
}

export type MobileOneQueueMutateAction =
  | 'replace_all'
  | 'append_entries'
  | 'insert_next'
  | 'remove_entries'
  | 'reorder_entry'
  | 'set_cursor'
  | 'set_modes';

export interface MobileOneQueueMutateRequest {
  readonly action: MobileOneQueueMutateAction;
  readonly expectedQueueRevision?: string;
  /** Optional strict entry-list/order precondition: rejects with `409 QUEUE_REVISION_CONFLICT` if entries/order changed, even if cursor-only changes occurred. */
  readonly expectedEntriesRevision?: string;
  /** For chunked `replace_all` (>1,000 entries, up to 250,000 entries within 1 MiB HTTP budget per chunk). */
  readonly replaceStage?: 'single' | 'start' | 'append' | 'commit';
  readonly stagingSessionId?: string;
  /** Optional explicit empty-queue clear confirmation (required when clearing via staged commit or omitted `entries`). */
  readonly confirmClear?: boolean;
  /** Optional total entry count assertion for `replace_all` commit to guard against dropped chunks. */
  readonly expectedTotalEntries?: number;
  readonly entries?: readonly MobileOneQueueEntryInput[];
  readonly removeEntryIds?: readonly string[];
  readonly moveEntryId?: string;
  readonly targetIndex?: number;
  readonly currentEntryId?: string | null;
  readonly positionMs?: number;
  readonly shuffleMode?: MobileOneQueueShuffleMode;
  readonly repeatMode?: MobileOneQueueRepeatMode;
  readonly newRound?: boolean;
}

export interface MobileOneQueueMutateResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly stagedOnly: boolean;
  readonly stagingSessionId: string | null;
  readonly stagedCount: number | null;
  readonly head: MobileOneQueueHead;
}

// ---------------------------------------------------------------------------
// Strict Runtime Validators (Closed Request Guards)
// ---------------------------------------------------------------------------

const SHA256_RE = /^[0-9a-f]{64}$/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TRANSFER_STATE_SET = new Set<string>([
  'queued',
  'dispatched',
  'transferred_unverified',
  'verified_playable',
  'failed',
  'paused_manual',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyId(value: unknown, maxLen: number = MOBILE_ONE_LIMITS.maxIdLength): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLen && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function isMobileOneSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

export function isMobileOneIdempotencyKey(value: unknown): value is string {
  return typeof value === 'string' && (UUID_RE.test(value) || (/^[A-Za-z0-9._:-]{8,128}$/u.test(value)));
}

export function isMobileOneEditionQueryRequest(value: unknown): value is MobileOneEditionQueryRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['trackIds', 'recordingIds', 'titleQuery', 'includeUnavailable']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return false;
  }
  const hasTracks = value.trackIds !== undefined;
  const hasRecordings = value.recordingIds !== undefined;
  const hasTitle = value.titleQuery !== undefined;
  if (!hasTracks && !hasRecordings && !hasTitle) return false;
  if (hasTracks) {
    if (!Array.isArray(value.trackIds) || value.trackIds.length > MOBILE_ONE_LIMITS.maxBatchTrackIds) return false;
    if (!value.trackIds.every((id) => isNonEmptyId(id))) return false;
  }
  if (hasRecordings) {
    if (!Array.isArray(value.recordingIds) || value.recordingIds.length > MOBILE_ONE_LIMITS.maxBatchRecordingIds) return false;
    if (!value.recordingIds.every((id) => isNonEmptyId(id))) return false;
  }
  if (hasTitle) {
    if (typeof value.titleQuery !== 'string' || value.titleQuery.trim().length === 0 || value.titleQuery.length > MOBILE_ONE_LIMITS.maxTitleQueryLength) {
      return false;
    }
  }
  if (value.includeUnavailable !== undefined && typeof value.includeUnavailable !== 'boolean') return false;
  return true;
}

export function isMobileOneLoudnessBatchRequest(value: unknown): value is MobileOneLoudnessBatchRequest {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((k) => k !== 'items')) return false;
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > MOBILE_ONE_LIMITS.maxBatchTrackIds) return false;
  return value.items.every((item) => {
    if (!isPlainRecord(item)) return false;
    if (Object.keys(item).some((k) => k !== 'trackId' && k !== 'expectedVersionId' && k !== 'expectedContentRevision')) return false;
    if (!isNonEmptyId(item.trackId)) return false;
    if (item.expectedVersionId !== undefined && !isNonEmptyId(item.expectedVersionId)) return false;
    if (item.expectedContentRevision !== undefined && !isNonEmptyId(item.expectedContentRevision)) return false;
    return true;
  });
}

function isOptionalPositiveInt(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
}

function isCueRange(value: unknown): value is MobileOneCueRange {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((k) => k !== 'startFrame' && k !== 'endFrame' && k !== 'timebaseHz')) return false;
  if (typeof value.startFrame !== 'number' || !Number.isSafeInteger(value.startFrame) || value.startFrame < 0) return false;
  if (value.endFrame !== null && (typeof value.endFrame !== 'number' || !Number.isSafeInteger(value.endFrame) || value.endFrame < value.startFrame)) {
    return false;
  }
  if (typeof value.timebaseHz !== 'number' || !Number.isSafeInteger(value.timebaseHz) || value.timebaseHz <= 0) return false;
  return true;
}

export function isMobileOneHeartSetRequest(value: unknown): value is MobileOneHeartSetRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'recordingId',
    'trackId',
    'versionId',
    'contentRevision',
    'liked',
    'expectedHeartRevision',
    'clientTimestampMs',
    'clearAllSources',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (typeof value.liked !== 'boolean') return false;
  if (value.recordingId === undefined && value.trackId === undefined) return false;
  if (value.recordingId !== undefined && !isNonEmptyId(value.recordingId)) return false;
  if (value.trackId !== undefined && !isNonEmptyId(value.trackId)) return false;
  if (value.versionId !== undefined && !isNonEmptyId(value.versionId)) return false;
  if (value.contentRevision !== undefined && !isNonEmptyId(value.contentRevision)) return false;
  if (value.expectedHeartRevision !== undefined && !isNonEmptyId(value.expectedHeartRevision, 128)) return false;
  if (value.clientTimestampMs !== undefined && (typeof value.clientTimestampMs !== 'number' || !Number.isSafeInteger(value.clientTimestampMs) || value.clientTimestampMs < 0)) {
    return false;
  }
  if (value.clearAllSources !== undefined && typeof value.clearAllSources !== 'boolean') return false;
  return true;
}

export function isMobileOneHeartEditionPreferenceRequest(value: unknown): value is MobileOneHeartEditionPreferenceRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['recordingId', 'trackId', 'versionId', 'contentRevision', 'expectedHeartRevision']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (!isNonEmptyId(value.recordingId)) return false;
  if (value.trackId !== null && !isNonEmptyId(value.trackId)) return false;
  if (value.versionId !== undefined && value.versionId !== null && !isNonEmptyId(value.versionId)) return false;
  if (value.contentRevision !== undefined && value.contentRevision !== null && !isNonEmptyId(value.contentRevision)) return false;
  if (value.expectedHeartRevision !== undefined && !isNonEmptyId(value.expectedHeartRevision, 128)) return false;
  return true;
}

export function isMobileOneInboxSendRequest(value: unknown): value is MobileOneInboxSendRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['targetDeviceId', 'reasonKind', 'reasonRefId', 'items']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.targetDeviceId !== undefined && !isNonEmptyId(value.targetDeviceId)) return false;
  if (value.reasonKind !== undefined && value.reasonKind !== 'manual_send' && value.reasonKind !== 'playlist_follow') return false;
  if (value.reasonRefId !== undefined && !isNonEmptyId(value.reasonRefId)) return false;
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > MOBILE_ONE_LIMITS.maxSendItemsPerRequest) return false;
  return value.items.every((item) => {
    if (!isPlainRecord(item)) return false;
    if (Object.keys(item).some((k) => k !== 'trackId' && k !== 'versionId' && k !== 'contentRevision')) return false;
    return isNonEmptyId(item.trackId) && isNonEmptyId(item.versionId) && isNonEmptyId(item.contentRevision);
  });
}

export function isMobileOneInboxRemoveRequest(value: unknown): value is MobileOneInboxRemoveRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['targetDeviceId', 'trackId', 'versionId', 'reasonKind', 'reasonRefId']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.targetDeviceId !== undefined && !isNonEmptyId(value.targetDeviceId)) return false;
  if (!isNonEmptyId(value.trackId) || !isNonEmptyId(value.versionId)) return false;
  if (value.reasonKind !== 'manual_send' && value.reasonKind !== 'playlist_follow') return false;
  if (value.reasonRefId !== undefined && !isNonEmptyId(value.reasonRefId)) return false;
  return true;
}

export function isMobileOneInboxReceiptRequest(value: unknown): value is MobileOneInboxReceiptRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'itemId',
    'trackId',
    'versionId',
    'contentRevision',
    'state',
    'receivedBytes',
    'verifiedSha256',
    'verifiedTotalFrames',
    'verifiedSampleRateHz',
    'verifiedBitsPerSample',
    'verifiedChannels',
    'verifiedCueRange',
    'devicePlayable',
    'errorCode',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (!isNonEmptyId(value.itemId) || !isNonEmptyId(value.trackId) || !isNonEmptyId(value.versionId) || !isNonEmptyId(value.contentRevision)) {
    return false;
  }
  if (typeof value.state !== 'string' || !TRANSFER_STATE_SET.has(value.state)) return false;
  if (value.receivedBytes !== undefined && (typeof value.receivedBytes !== 'number' || !Number.isSafeInteger(value.receivedBytes) || value.receivedBytes < 0)) {
    return false;
  }
  if (value.verifiedSha256 !== undefined && value.verifiedSha256 !== null && !isMobileOneSha256(value.verifiedSha256)) return false;
  if (!isOptionalPositiveInt(value.verifiedTotalFrames)) return false;
  if (!isOptionalPositiveInt(value.verifiedSampleRateHz)) return false;
  if (!isOptionalPositiveInt(value.verifiedBitsPerSample)) return false;
  if (!isOptionalPositiveInt(value.verifiedChannels)) return false;
  if (value.verifiedCueRange !== undefined && value.verifiedCueRange !== null && !isCueRange(value.verifiedCueRange)) return false;
  if (value.devicePlayable !== undefined && typeof value.devicePlayable !== 'boolean') return false;
  if (value.errorCode !== undefined && value.errorCode !== null && !isNonEmptyId(value.errorCode, 80)) return false;
  return true;
}

export function isMobileOneTransferState(value: unknown): value is MobileOneTransferState {
  return typeof value === 'string' && TRANSFER_STATE_SET.has(value);
}

const PLAYLIST_SOURCE_SET = new Set<string>(['local', 'personal', 'netease', 'daily35']);
const CONFLICT_RESOLUTION_SET = new Set<string>(['keep_server', 'apply_client', 'select_edition', 'dismiss']);
const QUEUE_ACTION_SET = new Set<string>([
  'replace_all',
  'append_entries',
  'insert_next',
  'remove_entries',
  'reorder_entry',
  'set_cursor',
  'set_modes',
]);
const QUEUE_STAGE_SET = new Set<string>(['single', 'start', 'append', 'commit']);

export function isMobileOnePlaylistFollowRequest(value: unknown): value is MobileOnePlaylistFollowRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['targetDeviceId', 'playlistId', 'playlistTitle', 'source', 'sourceRevision', 'items']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.targetDeviceId !== undefined && !isNonEmptyId(value.targetDeviceId)) return false;
  if (!isNonEmptyId(value.playlistId)) return false;
  if (typeof value.playlistTitle !== 'string' || value.playlistTitle.trim().length === 0 || value.playlistTitle.length > 200) return false;
  if (typeof value.source !== 'string' || !PLAYLIST_SOURCE_SET.has(value.source)) return false;
  if (value.sourceRevision !== undefined && value.sourceRevision !== null && !isNonEmptyId(value.sourceRevision)) return false;
  if (!Array.isArray(value.items) || value.items.length > MOBILE_ONE_LIMITS.maxPlaylistFollowItems) return false;
  return value.items.every((item) => {
    if (!isPlainRecord(item)) return false;
    const itemAllowed = new Set(['recordingId', 'trackId', 'versionId', 'contentRevision', 'title']);
    if (Object.keys(item).some((k) => !itemAllowed.has(k))) return false;
    const hasRec = item.recordingId !== undefined && item.recordingId !== null;
    const hasTrack = item.trackId !== undefined && item.trackId !== null;
    if (!hasRec && !hasTrack) return false;
    if (hasRec && !isNonEmptyId(item.recordingId)) return false;
    if (hasTrack && !isNonEmptyId(item.trackId)) return false;
    if (item.versionId !== undefined && item.versionId !== null && !isNonEmptyId(item.versionId)) return false;
    if (item.contentRevision !== undefined && item.contentRevision !== null && !isNonEmptyId(item.contentRevision)) return false;
    if (item.title !== undefined && (typeof item.title !== 'string' || item.title.length > 300)) return false;
    return true;
  });
}

export function isMobileOnePlaylistUnfollowRequest(value: unknown): value is MobileOnePlaylistUnfollowRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['targetDeviceId', 'playlistId']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.targetDeviceId !== undefined && !isNonEmptyId(value.targetDeviceId)) return false;
  return isNonEmptyId(value.playlistId);
}

export function isMobileOneConflictResolveRequest(value: unknown): value is MobileOneConflictResolveRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['conflictId', 'resolution', 'selectedTrackId', 'selectedVersionId', 'selectedContentRevision']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (!isNonEmptyId(value.conflictId)) return false;
  if (typeof value.resolution !== 'string' || !CONFLICT_RESOLUTION_SET.has(value.resolution)) return false;
  if (value.selectedTrackId !== undefined && !isNonEmptyId(value.selectedTrackId)) return false;
  if (value.selectedVersionId !== undefined && !isNonEmptyId(value.selectedVersionId)) return false;
  if (value.selectedContentRevision !== undefined && !isNonEmptyId(value.selectedContentRevision)) return false;
  if (value.resolution === 'select_edition') {
    if (value.selectedTrackId === undefined) return false;
  } else if (
    value.selectedTrackId !== undefined ||
    value.selectedVersionId !== undefined ||
    value.selectedContentRevision !== undefined
  ) {
    return false;
  }
  return true;
}

function isQueueEntryInput(value: unknown): value is MobileOneQueueEntryInput {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['entryId', 'source', 'trackId', 'versionId', 'contentRevision', 'recordingId', 'title', 'artist', 'album', 'durationMs']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.entryId !== undefined && !isNonEmptyId(value.entryId, 128)) return false;
  if (value.source !== 'local' && value.source !== 'netease') return false;
  if (!isNonEmptyId(value.trackId) || !isNonEmptyId(value.versionId) || !isNonEmptyId(value.contentRevision)) return false;
  if (value.recordingId !== undefined && value.recordingId !== null && !isNonEmptyId(value.recordingId)) return false;
  if (typeof value.title !== 'string' || value.title.length > 300) return false;
  if (typeof value.artist !== 'string' || value.artist.length > 300) return false;
  if (value.album !== undefined && (typeof value.album !== 'string' || value.album.length > 300)) return false;
  if (value.durationMs !== undefined && value.durationMs !== null && (typeof value.durationMs !== 'number' || !Number.isSafeInteger(value.durationMs) || value.durationMs < 0)) {
    return false;
  }
  return true;
}

export function isMobileOneQueueMutateRequest(value: unknown): value is MobileOneQueueMutateRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'action',
    'expectedQueueRevision',
    'expectedEntriesRevision',
    'replaceStage',
    'stagingSessionId',
    'confirmClear',
    'expectedTotalEntries',
    'entries',
    'removeEntryIds',
    'moveEntryId',
    'targetIndex',
    'currentEntryId',
    'positionMs',
    'shuffleMode',
    'repeatMode',
    'newRound',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (typeof value.action !== 'string' || !QUEUE_ACTION_SET.has(value.action)) return false;
  if (value.expectedQueueRevision !== undefined && !isNonEmptyId(value.expectedQueueRevision, 128)) return false;
  if (value.expectedEntriesRevision !== undefined && !isNonEmptyId(value.expectedEntriesRevision, 128)) return false;
  if (value.replaceStage !== undefined && (typeof value.replaceStage !== 'string' || !QUEUE_STAGE_SET.has(value.replaceStage))) return false;
  if (value.stagingSessionId !== undefined && !isNonEmptyId(value.stagingSessionId, 128)) return false;
  if (value.confirmClear !== undefined && typeof value.confirmClear !== 'boolean') return false;
  if (
    value.expectedTotalEntries !== undefined &&
    (typeof value.expectedTotalEntries !== 'number' ||
      !Number.isSafeInteger(value.expectedTotalEntries) ||
      value.expectedTotalEntries < 0 ||
      value.expectedTotalEntries > MOBILE_ONE_LIMITS.maxQueueEntries)
  ) {
    return false;
  }
  if (value.entries !== undefined) {
    if (!Array.isArray(value.entries) || value.entries.length > MOBILE_ONE_LIMITS.maxQueueMutateBatch) return false;
    if (!value.entries.every(isQueueEntryInput)) return false;
  }
  if (value.removeEntryIds !== undefined) {
    if (!Array.isArray(value.removeEntryIds) || value.removeEntryIds.length > MOBILE_ONE_LIMITS.maxQueueMutateBatch) return false;
    if (!value.removeEntryIds.every((id) => isNonEmptyId(id, 128))) return false;
  }
  if (value.moveEntryId !== undefined && !isNonEmptyId(value.moveEntryId, 128)) return false;
  if (value.targetIndex !== undefined && (typeof value.targetIndex !== 'number' || !Number.isSafeInteger(value.targetIndex) || value.targetIndex < 0)) return false;
  if (value.currentEntryId !== undefined && value.currentEntryId !== null && !isNonEmptyId(value.currentEntryId, 128)) return false;
  if (value.positionMs !== undefined && (typeof value.positionMs !== 'number' || !Number.isSafeInteger(value.positionMs) || value.positionMs < 0)) return false;
  if (value.shuffleMode !== undefined && value.shuffleMode !== 'off' && value.shuffleMode !== 'round') return false;
  if (value.repeatMode !== undefined && value.repeatMode !== 'off' && value.repeatMode !== 'all' && value.repeatMode !== 'one') return false;
  if (value.newRound !== undefined && typeof value.newRound !== 'boolean') return false;
  return true;
}

// ---------------------------------------------------------------------------
// Batch 3 Contracts (`one-v1.3.0`): MO-06 N200 Relay & Temp Upload,
// MO-08 Home Lyrics & Precomputed VU Envelope, MO-09 Per-Member Tape Sessions
// ---------------------------------------------------------------------------

export type MobileOneRelayOutputKind = 'upnp_n200' | 'upnp_other' | 'roon' | 'local_dac' | 'none';
export type MobileOneRelayOutputBindingStatus = 'bound_n200' | 'selected_unverified_upnp' | 'roon' | 'local_dac' | 'none';
export type MobileOneRelayPickupIneligibleReason =
  | 'output_unavailable'
  | 'no_active_track'
  | 'unverified_track_identity'
  | 'temp_upload_source'
  | 'external_source_unsupported';
export type MobileOneRelayPlaybackState = 'playing' | 'paused' | 'stopped' | 'loading' | 'unknown';
export type MobileOneRelayPositionSource = 'upnp_get_position_info' | 'roon_zone' | 'synthetic_clock' | 'unknown';
export type MobileOneRelayControlAction =
  | 'takeover_remote'
  | 'handoff_to_home'
  | 'return_to_headphones'
  | 'play'
  | 'pause'
  | 'next'
  | 'previous'
  | 'restart_track'
  | 'seek';

export interface MobileOneRelayTrackSnapshot {
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly tempUploadId: string | null;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly durationMs: number | null;
  readonly source: 'local' | 'netease' | 'temp_one_upload' | 'unknown';
}

export interface MobileOneHeadphoneBookmark {
  readonly deviceId: string;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly title?: string | null;
  readonly positionMs: number;
  readonly savedAtMs: number;
}

export interface MobileOneRelayStateResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly available: boolean;
  readonly unavailableReason: 'no_home_output' | 'output_offline' | null;
  readonly outputKind: MobileOneRelayOutputKind;
  readonly outputTargetId?: string | null;
  readonly outputBindingStatus?: MobileOneRelayOutputBindingStatus;
  readonly zoneId: string | null;
  readonly zoneName: string | null;
  readonly playbackState: MobileOneRelayPlaybackState;
  readonly relayInstanceId?: string;
  readonly controlRevision: string;
  readonly trackGeneration?: string | null;
  readonly trackIdentityVerified?: boolean;
  readonly pickupEligible?: boolean;
  readonly pickupIneligibleReason?: MobileOneRelayPickupIneligibleReason | null;
  readonly activeControllerDeviceId: string | null;
  readonly activeControllerKind: 'mousa_one' | 'ios' | 'mac' | null;
  /** Always false: LS28 handles home volume manually. */
  readonly volumeControl: false;
  readonly volumePolicy: 'ls28_manual_only';
  readonly track: MobileOneRelayTrackSnapshot | null;
  readonly positionMs: number;
  readonly durationMs: number | null;
  readonly positionSource: MobileOneRelayPositionSource;
  readonly positionVerified?: boolean;
  readonly positionObservedAtMs?: number | null;
  readonly observedAtMs: number;
  readonly queueRevision: string | null;
  readonly entriesRevision?: string | null;
  readonly queueEntryId: string | null;
  readonly endOfQueuePolicy: 'stop_no_autoplay';
  readonly hasLyrics: boolean;
  readonly envelopeAvailable: boolean;
  readonly envelopeId: string | null;
  readonly preservedHeadphoneResume: MobileOneHeadphoneBookmark | null;
}

export interface MobileOneRelayControlRequest {
  readonly action: MobileOneRelayControlAction;
  readonly expectedControlRevision?: string;
  readonly expectedRelayInstanceId?: string;
  readonly expectedOutputTargetId?: string | null;
  readonly expectedZoneId?: string | null;
  readonly expectedTrackId?: string | null;
  readonly expectedVersionId?: string | null;
  readonly expectedContentRevision?: string | null;
  readonly expectedTempUploadId?: string | null;
  readonly expectedQueueEntryId?: string | null;
  readonly expectedQueueRevision?: string | null;
  readonly expectedEntriesRevision?: string | null;
  readonly expectedTrackGeneration?: string | null;
  /** Opt-in strict control mode negotiated via `capabilities.features.strictRelayControl`. Legacy callers omit it. */
  readonly strictControl?: boolean;
  readonly positionMs?: number;
  /** Optional explicit opt-in during `handoff_to_home`: attach Mac/N200 sliding-window continuation to the member's shared queue starting at `queueEntryId` (or current head). Plain reconnect & `takeover_remote` never auto-attach. */
  readonly followSharedQueue?: boolean;
  readonly queueEntryId?: string;
  readonly target?: {
    readonly trackId?: string;
    readonly versionId?: string;
    readonly contentRevision?: string;
    readonly tempUploadId?: string;
  };
  readonly headphoneBookmark?: {
    readonly trackId: string | null;
    readonly versionId: string | null;
    readonly contentRevision: string | null;
    readonly title?: string | null;
    readonly positionMs: number;
  };
}

export interface MobileOneRelayControlResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly action: MobileOneRelayControlAction;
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
  readonly preservedHeadphoneResume: MobileOneHeadphoneBookmark | null;
  readonly state: MobileOneRelayStateResponse;
}

export interface MobileOneRelayTempUploadRequest {
  readonly title: string;
  readonly artists: readonly string[];
  readonly album?: string;
  readonly container: MobileOneOriginalFormat;
  readonly durationMs: number | null;
  readonly sha256: string;
  readonly byteSize: number;
  readonly dataBase64: string;
}

export interface MobileOneRelayTempUploadResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly deviceId: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly uploadId: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly container: MobileOneOriginalFormat;
  readonly expiresAtMs: number;
}

export interface MobileOneRelayTempUploadDeleteResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly uploadId: string;
  readonly deleted: boolean;
}

/** C14 Bounded chunked binary upload for lossless One-exclusive temp relay audio (up to 256 MiB, zero transcode, never enters formal library). */
export interface MobileOneRelayTempUploadSessionCreateRequest {
  readonly title: string;
  readonly artists: readonly string[];
  readonly album?: string;
  readonly container: MobileOneOriginalFormat;
  readonly durationMs: number | null;
  readonly sha256: string;
  readonly byteSize: number;
}

export interface MobileOneRelayTempUploadSessionCreateResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly deviceId: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly sessionId: string;
  readonly container: MobileOneOriginalFormat;
  readonly sha256: string;
  readonly byteSize: number;
  readonly chunkMaxBytes: number;
  readonly receivedBytes: number;
  readonly expiresAtMs: number;
}

export interface MobileOneRelayTempUploadChunkResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly receivedBytes: number;
  readonly byteSize: number;
  readonly remainingBytes: number;
  readonly expiresAtMs: number;
}

export interface MobileOneRelayTempUploadSessionAbortResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly sessionId: string;
  readonly aborted: boolean;
}

export interface MobileOneRelayLyricLine {
  readonly timeMs: number;
  readonly text: string;
}

export interface MobileOneRelayLyricsResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly available: boolean;
  readonly synced: boolean;
  readonly lines: readonly MobileOneRelayLyricLine[];
  readonly plainText: string | null;
}

export interface MobileOneEnvelopeFrame {
  readonly timeMs: number;
  readonly leftDbfs: number;
  readonly rightDbfs: number;
  readonly leftPeakDbfs: number;
  readonly rightPeakDbfs: number;
}

export interface MobileOneEnvelopeResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly available: boolean;
  readonly unavailableReason: 'not_computed' | 'relay_idle' | 'source_unavailable' | null;
  readonly revision: string | null;
  readonly timebase: 'track_ms';
  readonly stepMs: number;
  readonly durationMs: number | null;
  readonly fromMs: number;
  readonly nextFromMs: number | null;
  readonly outputPoint: 'pre_dac_pcm' | 'unknown';
  readonly frames: readonly MobileOneEnvelopeFrame[];
}

export type MobileOneTapeSessionKind = 'cassette_shelf' | 'daily_box' | 'mixtape';

export interface MobileOneTapeSessionTrack {
  readonly position: number;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly durationMs: number | null;
  readonly side?: 'A' | 'B' | null;
}

export interface MobileOneCollectionTapePreference {
  readonly modelId?: string | null;
  readonly skuId?: string | null;
  readonly physicalId?: string | null;
  readonly packaging?: 'opened' | 'sealed' | null;
  readonly lengthMinutes?: number | null;
}

export type MobileOneCollectionTapeProtectionState =
  | 'available'
  | 'collector_protected'
  | 'sealed_protected'
  | 'minimum_reserve_reached'
  | 'length_unknown'
  | 'no_blank_stock';

export interface MobileOneCollectionTapeCandidate {
  readonly candidateId: string;
  readonly modelId: string;
  readonly skuId: string;
  readonly brand: string;
  readonly name: string;
  readonly edition: string;
  readonly year: number | null;
  readonly format: 'cassette' | 'dat';
  readonly tapeType: 'I' | 'II' | 'III' | 'IV' | 'dat' | 'unknown';
  readonly lengthMinutes: number | null;
  readonly lengthUnknown: boolean;
  readonly packaging: 'opened' | 'sealed' | 'unknown';
  readonly collectorPolicy: 'normal' | 'prefer-opened' | 'preserve-sealed' | 'collector';
  readonly protectionState: MobileOneCollectionTapeProtectionState;
  readonly selectableForRecording: boolean;
  readonly counts: {
    readonly ownedTotal: number;
    readonly sealedBlank: number;
    readonly openedBlank: number;
    readonly availableBlankCount: number;
    readonly reservableCount: number;
    readonly reservedCount: number;
    readonly recordedCount: number;
    readonly legacyUsedCount: number;
    readonly unavailableCount: number;
    readonly unknownCount: number;
    readonly minimumSealedReserve: number;
  };
  readonly reasons: readonly string[];
  readonly modelRevision: number;
  readonly fit?: 'fits' | 'too_short' | 'unknown';
  readonly splitAfter?: number | null;
  readonly sideCapacityMs?: number | null;
  readonly sideAOccupiedMs?: number | null;
  readonly sideBOccupiedMs?: number | null;
  readonly sideAMarginMs?: number | null;
  readonly sideBMarginMs?: number | null;
}

export interface MobileOneCollectionTapesResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly collectionAuthorized: boolean;
  readonly collectionAvailable: boolean;
  readonly unavailableReason: 'not_authorized' | 'collection_unavailable' | null;
  readonly collectionRevision: string | null;
  readonly availableLengths: readonly number[];
  readonly ownedLengths: readonly (number | null)[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly items: readonly MobileOneCollectionTapeCandidate[];
}

export interface MobileOneTapeSessionRecord {
  readonly sessionId: string;
  readonly kind: MobileOneTapeSessionKind;
  readonly title: string;
  readonly dateKey: string | null;
  readonly listenedAtMs: number;
  readonly tapeLengthMinutes: number | null;
  readonly preferredCollection?: MobileOneCollectionTapePreference | null;
  readonly shellStyle: string | null;
  readonly coverDesignId: string | null;
  readonly savedPlaylistId: string | null;
  readonly lastPlayedTrackId: string | null;
  readonly lastPositionMs: number;
  readonly revision: string;
  readonly tracks: readonly MobileOneTapeSessionTrack[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface MobileOneTapeSessionUpsertRequest {
  readonly sessionId?: string;
  readonly kind: MobileOneTapeSessionKind;
  readonly title: string;
  readonly dateKey?: string | null;
  readonly listenedAtMs: number;
  readonly tapeLengthMinutes?: number | null;
  readonly preferredCollection?: MobileOneCollectionTapePreference | null;
  readonly shellStyle?: string | null;
  readonly coverDesignId?: string | null;
  readonly savedPlaylistId?: string | null;
  readonly lastPlayedTrackId?: string | null;
  readonly lastPositionMs?: number;
  readonly expectedRevision?: string;
  readonly tracks: readonly MobileOneTapeSessionTrack[];
}

export interface MobileOneSavedPlaylistTrack {
  readonly position: number;
  readonly slotId: string;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly durationMs: number | null;
  readonly side?: 'A' | 'B' | null;
}

export interface MobileOneSavedPlaylistTrackInput {
  readonly position?: number;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly durationMs: number | null;
  readonly side?: 'A' | 'B' | null;
}

export interface MobileOneSavedPlaylistRecord {
  readonly playlistId: string;
  readonly title: string;
  readonly description: string | null;
  readonly playlistRevision: string;
  readonly sourceTapeSessionId: string | null;
  readonly tapeLengthMinutes: number | null;
  readonly preferredCollection: MobileOneCollectionTapePreference | null;
  readonly editableOnMac: true;
  readonly trackCount: number;
  readonly tracks: readonly MobileOneSavedPlaylistTrack[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface MobileOneSavedPlaylistCreateRequest {
  readonly playlistId?: string;
  readonly sourceTapeSessionId?: string | null;
  readonly title: string;
  readonly description?: string | null;
  readonly tapeLengthMinutes?: number | null;
  readonly preferredCollection?: MobileOneCollectionTapePreference | null;
  readonly createNew?: boolean;
  readonly tracks: readonly MobileOneSavedPlaylistTrackInput[];
}

export interface MobileOneSavedPlaylistUpdateRequest {
  readonly expectedPlaylistRevision: string;
  readonly title?: string;
  readonly description?: string | null;
  readonly tapeLengthMinutes?: number | null;
  readonly preferredCollection?: MobileOneCollectionTapePreference | null;
  readonly tracks?: readonly MobileOneSavedPlaylistTrackInput[];
}

export interface MobileOneSavedPlaylistUpsertResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly created: boolean;
  readonly playlist: MobileOneSavedPlaylistRecord;
}

export interface MobileOneSavedPlaylistsResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly total: number;
  readonly items: readonly MobileOneSavedPlaylistRecord[];
}

export interface MobileOneSavedPlaylistDetailResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly playlist: MobileOneSavedPlaylistRecord;
}

export interface MobileOneTapeSessionUpsertResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly session: MobileOneTapeSessionRecord;
}

export interface MobileOneTapeSessionsPageResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly total: number;
  readonly nextCursor: string | null;
  readonly items: readonly MobileOneTapeSessionRecord[];
}

export interface MobileOneTapeSessionDeleteResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH3_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly sessionId: string;
  readonly deleted: boolean;
}

// ---------------------------------------------------------------------------
// Batch 4 Contracts (`one-v1.4.0`): MO-10 Cover Design Versions & Small Assets,
// MO-11 Recording Draft Handoff & Side Planning (media-planner.ts),
// MO-12 Physical Tape Shelf Archive & J-Card Thumbnails (jc-design-v1)
// ---------------------------------------------------------------------------

export type MobileOneCoverTargetKind = 'tape_session' | 'playlist' | 'recording_draft' | 'physical_tape';
export type MobileOneCoverStrategy = 'auto' | 'original_artwork' | 'artist_collection' | 'multi_artist_palette' | 'typography' | 'custom_image';
export type MobileOneCoverResolvedStrategy = Exclude<MobileOneCoverStrategy, 'auto'>;

export interface MobileOneCoverDesignUpsertRequest {
  readonly designId?: string;
  readonly targetKind: MobileOneCoverTargetKind;
  readonly targetId: string;
  readonly strategy: MobileOneCoverStrategy;
  readonly primaryTitle: string;
  readonly subtitle?: string | null;
  readonly spineText: string;
  readonly paletteHex?: readonly string[];
  readonly patternId?: string | null;
  readonly sourceAlbums?: readonly { readonly albumId: string; readonly albumArtist: string; readonly artworkId?: string | null }[];
  readonly customImageBase64?: string | null;
}

export interface MobileOneCoverDesignRecord {
  readonly designId: string;
  readonly designVersion: number;
  readonly targetKind: MobileOneCoverTargetKind;
  readonly targetId: string;
  readonly strategy: MobileOneCoverResolvedStrategy;
  readonly primaryTitle: string;
  readonly subtitle: string | null;
  readonly spineText: string;
  readonly paletteHex: readonly string[];
  readonly patternId: string;
  readonly assetContentType: 'image/png' | 'image/jpeg';
  readonly assetSha256: string;
  readonly assetByteSize: number;
  readonly artworkSource?: 'resolved_original' | 'custom_image' | 'generated_layout' | 'text_label_fallback';
  readonly resolvedArtworkId?: string | null;
  readonly fallbackReason?: string | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface MobileOneCoverDesignUpsertResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly design: MobileOneCoverDesignRecord;
}

export interface MobileOneCoverDesignsResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly items: readonly MobileOneCoverDesignRecord[];
}

export type MobileOneRecordingDraftMode = 'save_draft' | 'submit_for_recording';
export type MobileOneRecordingDraftStatus = 'draft_saved' | 'submitted_pending_mac' | 'needs_replan';
export type MobileOneRecordingDraftFit = 'fits' | 'overflow' | 'incomplete_sources';

export interface MobileOneRecordingDraftTrackInput {
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title?: string;
  readonly artists?: readonly string[];
  readonly durationMs?: number | null;
}

export type MobileOneRecordingLengthSelectionMode = 'explicit' | 'auto_suggest';
export type MobileOneRecordingRecommendationBasis =
  | 'collection_available_stock'
  | 'nominal_only_no_matching_stock'
  | 'explicit_length'
  | 'unknown_duration'
  | 'exceeds_max_length';

export interface MobileOneRecordingDraftRequest {
  readonly draftId?: string;
  readonly mode: MobileOneRecordingDraftMode;
  readonly title: string;
  readonly sourcePlaylistId?: string | null;
  readonly sourcePlaylistRevision?: string | null;
  readonly sourceTapeSessionId?: string | null;
  readonly coverDesignId?: string | null;
  readonly format: 'cassette' | 'dat';
  /** Nominal full-cassette integer minutes (1..360), or null/omitted to delegate length suggestion to Mac workbench. */
  readonly tapeLengthMinutes?: number | null;
  readonly lengthSelectionMode?: MobileOneRecordingLengthSelectionMode;
  /** Read-only collection preference hint; NEVER reserves, opens, or deducts inventory! */
  readonly preferredCollection?: MobileOneCollectionTapePreference | null;
  readonly defaultGapMs?: number;
  readonly leadInMs?: number;
  readonly tailMs?: number;
  readonly explicitSplitAfter?: number | null;
  readonly splitMode?: 'auto' | 'explicit';
  readonly tracks: readonly MobileOneRecordingDraftTrackInput[];
}

export interface MobileOneRecordingPlanPreviewRequest {
  readonly title?: string;
  readonly format: 'cassette' | 'dat';
  readonly tapeLengthMinutes?: number | null;
  readonly lengthSelectionMode?: MobileOneRecordingLengthSelectionMode;
  readonly preferredCollection?: MobileOneCollectionTapePreference | null;
  readonly defaultGapMs?: number;
  readonly leadInMs?: number;
  readonly tailMs?: number;
  readonly explicitSplitAfter?: number | null;
  readonly splitMode?: 'auto' | 'explicit';
  readonly tracks: readonly MobileOneRecordingDraftTrackInput[];
}

export interface MobileOneRecordingDraftIssue {
  readonly position: number;
  readonly trackId: string;
  readonly reason: 'source_unavailable' | 'online_only' | 'version_mismatch' | 'duration_unknown' | 'exceeds_side_capacity';
  readonly message: string;
}

export interface MobileOneRecordingDraftSidePlan {
  readonly side: 'A' | 'B' | 'Program';
  readonly trackPositions: readonly number[];
  readonly musicMs: number;
  readonly gapMs: number;
  readonly leadInMs: number;
  readonly tailMs: number;
  readonly totalDurationMs: number;
  readonly capacityMs: number | null;
  readonly remainingMs: number | null;
  readonly overflowMs: number;
}

export interface MobileOneRecordingDraftFrozenTrack {
  readonly position: number;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly durationMs: number | null;
  readonly sourceStatus: 'verified_local' | 'version_mismatch' | 'online_only' | 'source_unavailable';
}

export interface MobileOneRecordingDraftPlan {
  readonly fit: MobileOneRecordingDraftFit;
  readonly splitMode?: 'auto' | 'explicit';
  readonly splitAfter: number | null;
  readonly totalMusicMs: number;
  readonly requestedTapeLengthMinutes?: number | null;
  readonly effectiveTapeLengthMinutes?: number | null;
  readonly recommendedTapeLengthMinutes: number | null;
  readonly recommendationBasis?: MobileOneRecordingRecommendationBasis;
  readonly canRecordWithCurrentStock?: boolean;
  readonly collectionRevision?: string | null;
  readonly recommendedCandidates?: readonly MobileOneCollectionTapeCandidate[];
  readonly preferredCandidateEvaluation?: MobileOneCollectionTapeCandidate | null;
  readonly adjustmentSuggestions?: readonly string[];
  readonly sides: readonly MobileOneRecordingDraftSidePlan[];
  readonly issues: readonly MobileOneRecordingDraftIssue[];
}

export interface MobileOneRecordingPlanPreviewResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly format: 'cassette' | 'dat';
  readonly tapeLengthMinutes: number | null;
  readonly lengthSelectionMode: MobileOneRecordingLengthSelectionMode;
  readonly preferredCollection: MobileOneCollectionTapePreference | null;
  readonly defaultGapMs: number;
  readonly leadInMs: number;
  readonly tailMs: number;
  readonly plan: MobileOneRecordingDraftPlan;
  readonly tracks: readonly MobileOneRecordingDraftFrozenTrack[];
  readonly executionStarted: false;
  readonly stockMutated: false;
}

export interface MobileOneRecordingDraftRecord {
  readonly draftId: string;
  /** Origin of this draft: 'mac_standalone' drafts remain accessible on Mac even when Mousa One sync is disabled. */
  readonly origin?: 'mac_standalone' | 'mousa_one';
  readonly status: MobileOneRecordingDraftStatus;
  readonly mode: MobileOneRecordingDraftMode;
  readonly title: string;
  readonly sourcePlaylistId: string | null;
  readonly sourcePlaylistRevision: string | null;
  readonly sourceTapeSessionId: string | null;
  readonly coverDesignId: string | null;
  readonly format: 'cassette' | 'dat';
  readonly tapeLengthMinutes: number | null;
  readonly lengthSelectionMode?: MobileOneRecordingLengthSelectionMode;
  readonly preferredCollection?: MobileOneCollectionTapePreference | null;
  readonly defaultGapMs: number;
  readonly leadInMs: number;
  readonly tailMs: number;
  readonly plan: MobileOneRecordingDraftPlan;
  readonly tracks: readonly MobileOneRecordingDraftFrozenTrack[];
  readonly executionStarted: false;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface MobileOneRecordingDraftResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly operationId: string;
  readonly replayed: boolean;
  readonly draft: MobileOneRecordingDraftRecord;
}

export interface MobileOneRecordingDraftsResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly items: readonly MobileOneRecordingDraftRecord[];
}

export interface MobileOnePhysicalTapeTrackProvenance {
  readonly position: number;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly durationMs: number;
  readonly sourceStatus: 'available_exact' | 'version_changed' | 'source_missing';
}

export interface MobileOnePhysicalTapeSide {
  readonly side: 'A' | 'B';
  readonly durationMs: number;
  readonly tracks: readonly MobileOnePhysicalTapeTrackProvenance[];
}

export interface MobileOnePhysicalTapePrintVersion {
  readonly artifactId: string;
  readonly templateId: 'jc-design-v1' | 'jp0-basic-v1';
  readonly printRevision: number;
  readonly designHash: string;
  readonly pdfSha256: string | null;
  readonly previewSha256: string | null;
  readonly isFormalPrint?: boolean;
  readonly pdfAvailable?: boolean;
  readonly previewAvailable?: boolean;
  readonly previewSource?: 'stored_asset' | 'printed_artifact_preview' | 'unavailable';
  readonly createdAtMs: number;
}

export interface MobileOnePhysicalTapeRecord {
  readonly physicalId: string;
  readonly recordingArchiveId: string;
  readonly title: string;
  readonly spineText: string;
  readonly recordedAtMs: number;
  readonly updatedAtMs: number;
  readonly sourcePlaylistId: string | null;
  readonly sourceDraftId?: string | null;
  readonly macMasterDraftId?: string | null;
  readonly planVersionId?: string | null;
  readonly planContentHash?: string | null;
  readonly recordingContentHash?: string | null;
  readonly immutableArchive: true;
  readonly printStatus?: 'printed' | 'unprinted';
  readonly tapeModel: {
    readonly brand: string;
    readonly model: string;
    readonly tapeType: string;
    readonly lengthMinutes: number | null;
  };
  readonly currentPrint: MobileOnePhysicalTapePrintVersion | null;
  readonly printRevisions: readonly MobileOnePhysicalTapePrintVersion[];
  readonly sides: readonly MobileOnePhysicalTapeSide[];
}

export interface MobileOnePhysicalTapesResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly shelfRevision?: string;
  readonly total: number;
  readonly nextCursor: string | null;
  readonly items: readonly MobileOnePhysicalTapeRecord[];
}

export interface MobileOnePhysicalTapeDetailResponse {
  readonly contractVersion: typeof MOBILE_ONE_BATCH4_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly tape: MobileOnePhysicalTapeRecord;
}

// ---------------------------------------------------------------------------
// Batch 3 & Batch 4 Runtime Request Validators
// ---------------------------------------------------------------------------

const RELAY_CONTROL_ACTION_SET = new Set<string>([
  'takeover_remote',
  'handoff_to_home',
  'return_to_headphones',
  'play',
  'pause',
  'next',
  'previous',
  'restart_track',
  'seek',
]);
const RELAY_FORBIDDEN_VOLUME_ACTIONS = new Set<string>([
  'volume_up',
  'volume_down',
  'set_volume',
  'mute',
  'unmute',
  'volume',
]);
const ORIGINAL_FORMAT_SET = new Set<string>(['flac', 'wav', 'alac', 'aiff', 'mp3']);
const TAPE_SESSION_KIND_SET = new Set<string>(['cassette_shelf', 'daily_box', 'mixtape']);
const COVER_TARGET_KIND_SET = new Set<string>(['tape_session', 'playlist', 'recording_draft', 'physical_tape']);
const COVER_STRATEGY_SET = new Set<string>(['auto', 'original_artwork', 'artist_collection', 'multi_artist_palette', 'typography', 'custom_image']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/u;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/u;

export function isValidMobileOneTapeLengthMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MOBILE_ONE_LIMITS.minTapeLengthMinutes &&
    value <= MOBILE_ONE_LIMITS.maxTapeLengthMinutes
  );
}

export function isMobileOneCollectionTapePreference(value: unknown): value is MobileOneCollectionTapePreference {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['modelId', 'skuId', 'physicalId', 'packaging', 'lengthMinutes']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.modelId !== undefined && value.modelId !== null && !isNonEmptyId(value.modelId, 128)) return false;
  if (value.skuId !== undefined && value.skuId !== null && !isNonEmptyId(value.skuId, 128)) return false;
  if (value.physicalId !== undefined && value.physicalId !== null && !isNonEmptyId(value.physicalId, 128)) return false;
  if (value.packaging !== undefined && value.packaging !== null && value.packaging !== 'opened' && value.packaging !== 'sealed') {
    return false;
  }
  if (value.lengthMinutes !== undefined && value.lengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.lengthMinutes)) {
    return false;
  }
  return true;
}

export function isMobileOneRelayVolumeAttempt(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (typeof value.action === 'string' && RELAY_FORBIDDEN_VOLUME_ACTIONS.has(value.action.toLowerCase())) {
    return true;
  }
  return Object.keys(value).some((k) => k === 'volume' || k === 'volumePercent' || k === 'volumeDb' || k === 'muted');
}

export function isMobileOneRelayControlRequest(value: unknown): value is MobileOneRelayControlRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'action',
    'expectedControlRevision',
    'expectedRelayInstanceId',
    'expectedOutputTargetId',
    'expectedZoneId',
    'expectedTrackId',
    'expectedVersionId',
    'expectedContentRevision',
    'expectedTempUploadId',
    'expectedQueueEntryId',
    'expectedQueueRevision',
    'expectedEntriesRevision',
    'expectedTrackGeneration',
    'strictControl',
    'positionMs',
    'followSharedQueue',
    'queueEntryId',
    'target',
    'headphoneBookmark',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (typeof value.action !== 'string' || !RELAY_CONTROL_ACTION_SET.has(value.action)) return false;
  if (value.expectedControlRevision !== undefined && !isNonEmptyId(value.expectedControlRevision, 128)) return false;
  if (value.expectedRelayInstanceId !== undefined && !isNonEmptyId(value.expectedRelayInstanceId, 128)) return false;
  if (value.expectedOutputTargetId !== undefined && value.expectedOutputTargetId !== null && !isNonEmptyId(value.expectedOutputTargetId)) return false;
  if (value.expectedZoneId !== undefined && value.expectedZoneId !== null && !isNonEmptyId(value.expectedZoneId)) return false;
  if (value.expectedTrackId !== undefined && value.expectedTrackId !== null && !isNonEmptyId(value.expectedTrackId)) return false;
  if (value.expectedVersionId !== undefined && value.expectedVersionId !== null && !isNonEmptyId(value.expectedVersionId)) return false;
  if (value.expectedContentRevision !== undefined && value.expectedContentRevision !== null && !isNonEmptyId(value.expectedContentRevision)) return false;
  if (value.expectedTempUploadId !== undefined && value.expectedTempUploadId !== null && !isNonEmptyId(value.expectedTempUploadId, 128)) return false;
  if (value.expectedQueueEntryId !== undefined && value.expectedQueueEntryId !== null && !isNonEmptyId(value.expectedQueueEntryId, 128)) return false;
  if (value.expectedQueueRevision !== undefined && value.expectedQueueRevision !== null && !isNonEmptyId(value.expectedQueueRevision, 128)) return false;
  if (value.expectedEntriesRevision !== undefined && value.expectedEntriesRevision !== null && !isNonEmptyId(value.expectedEntriesRevision, 128)) return false;
  if (value.expectedTrackGeneration !== undefined && value.expectedTrackGeneration !== null && !isNonEmptyId(value.expectedTrackGeneration, 128)) return false;
  if (value.strictControl !== undefined && typeof value.strictControl !== 'boolean') return false;
  if (value.positionMs !== undefined && (typeof value.positionMs !== 'number' || !Number.isSafeInteger(value.positionMs) || value.positionMs < 0)) {
    return false;
  }
  if (value.followSharedQueue !== undefined && typeof value.followSharedQueue !== 'boolean') return false;
  if (value.queueEntryId !== undefined && !isNonEmptyId(value.queueEntryId, 128)) return false;
  if ((value.followSharedQueue !== undefined || value.queueEntryId !== undefined) && value.action !== 'handoff_to_home') {
    return false;
  }
  if (value.target !== undefined) {
    if (!isPlainRecord(value.target)) return false;
    const targetAllowed = new Set(['trackId', 'versionId', 'contentRevision', 'tempUploadId']);
    if (Object.keys(value.target).some((k) => !targetAllowed.has(k))) return false;
    if (value.target.trackId !== undefined && !isNonEmptyId(value.target.trackId)) return false;
    if (value.target.versionId !== undefined && !isNonEmptyId(value.target.versionId)) return false;
    if (value.target.contentRevision !== undefined && !isNonEmptyId(value.target.contentRevision)) return false;
    if (value.target.tempUploadId !== undefined && !isNonEmptyId(value.target.tempUploadId, 128)) return false;
  }
  if (value.headphoneBookmark !== undefined) {
    if (!isPlainRecord(value.headphoneBookmark)) return false;
    const bmAllowed = new Set(['trackId', 'versionId', 'contentRevision', 'title', 'positionMs']);
    if (Object.keys(value.headphoneBookmark).some((k) => !bmAllowed.has(k))) return false;
    if (value.headphoneBookmark.trackId !== null && !isNonEmptyId(value.headphoneBookmark.trackId)) return false;
    if (value.headphoneBookmark.versionId !== null && !isNonEmptyId(value.headphoneBookmark.versionId)) return false;
    if (value.headphoneBookmark.contentRevision !== null && !isNonEmptyId(value.headphoneBookmark.contentRevision)) return false;
    if (value.headphoneBookmark.title !== undefined && value.headphoneBookmark.title !== null && (typeof value.headphoneBookmark.title !== 'string' || value.headphoneBookmark.title.length > 300)) {
      return false;
    }
    if (typeof value.headphoneBookmark.positionMs !== 'number' || !Number.isSafeInteger(value.headphoneBookmark.positionMs) || value.headphoneBookmark.positionMs < 0) {
      return false;
    }
  }
  return true;
}

export function isMobileOneRelayTempUploadRequest(value: unknown): value is MobileOneRelayTempUploadRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['title', 'artists', 'album', 'container', 'durationMs', 'sha256', 'byteSize', 'dataBase64']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 300) return false;
  if (!Array.isArray(value.artists) || value.artists.length > 20 || !value.artists.every((a) => typeof a === 'string' && a.length <= 200)) return false;
  if (value.album !== undefined && (typeof value.album !== 'string' || value.album.length > 300)) return false;
  if (typeof value.container !== 'string' || !ORIGINAL_FORMAT_SET.has(value.container)) return false;
  if (value.durationMs !== null && (typeof value.durationMs !== 'number' || !Number.isSafeInteger(value.durationMs) || value.durationMs < 0)) return false;
  if (!isMobileOneSha256(value.sha256)) return false;
  if (typeof value.byteSize !== 'number' || !Number.isSafeInteger(value.byteSize) || value.byteSize <= 0) return false;
  if (typeof value.dataBase64 !== 'string' || value.dataBase64.length === 0) return false;
  return true;
}

export function isMobileOneRelayTempUploadSessionCreateRequest(
  value: unknown,
): value is MobileOneRelayTempUploadSessionCreateRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['title', 'artists', 'album', 'container', 'durationMs', 'sha256', 'byteSize']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 300) return false;
  if (!Array.isArray(value.artists) || value.artists.length > 20 || !value.artists.every((a) => typeof a === 'string' && a.length <= 200)) return false;
  if (value.album !== undefined && (typeof value.album !== 'string' || value.album.length > 300)) return false;
  if (typeof value.container !== 'string' || !ORIGINAL_FORMAT_SET.has(value.container)) return false;
  if (value.durationMs !== null && (typeof value.durationMs !== 'number' || !Number.isSafeInteger(value.durationMs) || value.durationMs < 0)) return false;
  if (!isMobileOneSha256(value.sha256)) return false;
  if (
    typeof value.byteSize !== 'number' ||
    !Number.isSafeInteger(value.byteSize) ||
    value.byteSize <= 0 ||
    value.byteSize > MOBILE_ONE_LIMITS.maxRelayTempUploadStreamBytes
  ) {
    return false;
  }
  return true;
}

export function isMobileOneTapeSessionUpsertRequest(value: unknown): value is MobileOneTapeSessionUpsertRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'sessionId',
    'kind',
    'title',
    'dateKey',
    'listenedAtMs',
    'tapeLengthMinutes',
    'preferredCollection',
    'shellStyle',
    'coverDesignId',
    'savedPlaylistId',
    'lastPlayedTrackId',
    'lastPositionMs',
    'expectedRevision',
    'tracks',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.sessionId !== undefined && !isNonEmptyId(value.sessionId, 128)) return false;
  if (typeof value.kind !== 'string' || !TAPE_SESSION_KIND_SET.has(value.kind)) return false;
  if (typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 200) return false;
  if (value.dateKey !== undefined && value.dateKey !== null && (typeof value.dateKey !== 'string' || !DATE_KEY_RE.test(value.dateKey))) return false;
  if (typeof value.listenedAtMs !== 'number' || !Number.isSafeInteger(value.listenedAtMs) || value.listenedAtMs < 0) return false;
  if (value.tapeLengthMinutes !== undefined && value.tapeLengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.tapeLengthMinutes)) {
    return false;
  }
  if (value.preferredCollection !== undefined && value.preferredCollection !== null && !isMobileOneCollectionTapePreference(value.preferredCollection)) {
    return false;
  }
  if (value.shellStyle !== undefined && value.shellStyle !== null && (typeof value.shellStyle !== 'string' || value.shellStyle.length > 80)) return false;
  if (value.coverDesignId !== undefined && value.coverDesignId !== null && !isNonEmptyId(value.coverDesignId, 128)) return false;
  if (value.savedPlaylistId !== undefined && value.savedPlaylistId !== null && !isNonEmptyId(value.savedPlaylistId, 128)) return false;
  if (value.lastPlayedTrackId !== undefined && value.lastPlayedTrackId !== null && !isNonEmptyId(value.lastPlayedTrackId)) return false;
  if (value.lastPositionMs !== undefined && (typeof value.lastPositionMs !== 'number' || !Number.isSafeInteger(value.lastPositionMs) || value.lastPositionMs < 0)) return false;
  if (value.expectedRevision !== undefined && !isNonEmptyId(value.expectedRevision, 128)) return false;
  if (!Array.isArray(value.tracks) || value.tracks.length === 0 || value.tracks.length > MOBILE_ONE_LIMITS.maxTapeSessionTracks) return false;
  return value.tracks.every((t) => {
    if (!isPlainRecord(t)) return false;
    const tAllowed = new Set(['position', 'trackId', 'versionId', 'contentRevision', 'title', 'artists', 'album', 'durationMs', 'side']);
    if (Object.keys(t).some((k) => !tAllowed.has(k))) return false;
    if (typeof t.position !== 'number' || !Number.isSafeInteger(t.position) || t.position < 0) return false;
    if (!isNonEmptyId(t.trackId) || !isNonEmptyId(t.versionId) || !isNonEmptyId(t.contentRevision)) return false;
    if (typeof t.title !== 'string' || t.title.length > 300) return false;
    if (!Array.isArray(t.artists) || t.artists.length > 20 || !t.artists.every((a) => typeof a === 'string' && a.length <= 200)) return false;
    if (typeof t.album !== 'string' || t.album.length > 300) return false;
    if (t.durationMs !== null && (typeof t.durationMs !== 'number' || !Number.isSafeInteger(t.durationMs) || t.durationMs < 0)) return false;
    if (t.side !== undefined && t.side !== null && t.side !== 'A' && t.side !== 'B') return false;
    return true;
  });
}

export function isMobileOneCoverDesignUpsertRequest(value: unknown): value is MobileOneCoverDesignUpsertRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'designId',
    'targetKind',
    'targetId',
    'strategy',
    'primaryTitle',
    'subtitle',
    'spineText',
    'paletteHex',
    'patternId',
    'sourceAlbums',
    'customImageBase64',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.designId !== undefined && !isNonEmptyId(value.designId, 128)) return false;
  if (typeof value.targetKind !== 'string' || !COVER_TARGET_KIND_SET.has(value.targetKind)) return false;
  if (!isNonEmptyId(value.targetId, 160)) return false;
  if (typeof value.strategy !== 'string' || !COVER_STRATEGY_SET.has(value.strategy)) return false;
  if (typeof value.primaryTitle !== 'string' || value.primaryTitle.trim().length === 0 || value.primaryTitle.length > 160) return false;
  if (value.subtitle !== undefined && value.subtitle !== null && (typeof value.subtitle !== 'string' || value.subtitle.length > 160)) return false;
  if (typeof value.spineText !== 'string' || value.spineText.trim().length === 0 || value.spineText.length > 80) return false;
  if (value.paletteHex !== undefined) {
    if (!Array.isArray(value.paletteHex) || value.paletteHex.length > 6 || !value.paletteHex.every((c) => typeof c === 'string' && HEX_COLOR_RE.test(c))) {
      return false;
    }
  }
  if (value.patternId !== undefined && value.patternId !== null && (typeof value.patternId !== 'string' || value.patternId.length > 64)) return false;
  if (value.sourceAlbums !== undefined) {
    if (!Array.isArray(value.sourceAlbums) || value.sourceAlbums.length > 64) return false;
    for (const alb of value.sourceAlbums) {
      if (!isPlainRecord(alb)) return false;
      const aAllowed = new Set(['albumId', 'albumArtist', 'artworkId']);
      if (Object.keys(alb).some((k) => !aAllowed.has(k))) return false;
      if (!isNonEmptyId(alb.albumId, 160) || typeof alb.albumArtist !== 'string' || alb.albumArtist.length > 200) return false;
      if (alb.artworkId !== undefined && alb.artworkId !== null && !isNonEmptyId(alb.artworkId, 160)) return false;
    }
  }
  if (value.customImageBase64 !== undefined && value.customImageBase64 !== null) {
    if (typeof value.customImageBase64 !== 'string' || value.customImageBase64.length === 0 || value.customImageBase64.length > 750_000) {
      return false;
    }
  }
  return true;
}

function isMobileOneSavedPlaylistTrackInput(t: unknown): t is MobileOneSavedPlaylistTrackInput {
  if (!isPlainRecord(t)) return false;
  const tAllowed = new Set(['position', 'trackId', 'versionId', 'contentRevision', 'title', 'artists', 'album', 'durationMs', 'side']);
  if (Object.keys(t).some((k) => !tAllowed.has(k))) return false;
  if (t.position !== undefined && (typeof t.position !== 'number' || !Number.isSafeInteger(t.position) || t.position < 0)) return false;
  if (!isNonEmptyId(t.trackId) || !isNonEmptyId(t.versionId) || !isNonEmptyId(t.contentRevision)) return false;
  if (typeof t.title !== 'string' || t.title.length > 300) return false;
  if (!Array.isArray(t.artists) || t.artists.length > 20 || !t.artists.every((a) => typeof a === 'string' && a.length <= 200)) return false;
  if (typeof t.album !== 'string' || t.album.length > 300) return false;
  if (t.durationMs !== null && (typeof t.durationMs !== 'number' || !Number.isSafeInteger(t.durationMs) || t.durationMs < 0)) return false;
  if (t.side !== undefined && t.side !== null && t.side !== 'A' && t.side !== 'B') return false;
  return true;
}

export function isMobileOneSavedPlaylistCreateRequest(value: unknown): value is MobileOneSavedPlaylistCreateRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'playlistId',
    'sourceTapeSessionId',
    'title',
    'description',
    'tapeLengthMinutes',
    'preferredCollection',
    'createNew',
    'tracks',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.playlistId !== undefined && !isNonEmptyId(value.playlistId, 128)) return false;
  if (value.sourceTapeSessionId !== undefined && value.sourceTapeSessionId !== null && !isNonEmptyId(value.sourceTapeSessionId, 128)) return false;
  if (typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 200) return false;
  if (value.description !== undefined && value.description !== null && (typeof value.description !== 'string' || value.description.length > 500)) return false;
  if (value.tapeLengthMinutes !== undefined && value.tapeLengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.tapeLengthMinutes)) return false;
  if (value.preferredCollection !== undefined && value.preferredCollection !== null && !isMobileOneCollectionTapePreference(value.preferredCollection)) return false;
  if (value.createNew !== undefined && typeof value.createNew !== 'boolean') return false;
  if (!Array.isArray(value.tracks) || value.tracks.length === 0) return false;
  // Note: tracks.length > maxSavedPlaylistTracks is validated at route level so we return explicit 400 PLAYLIST_TRACK_LIMIT_EXCEEDED!
  if (value.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks + 1_000) return false;
  return value.tracks.every((t) => isMobileOneSavedPlaylistTrackInput(t));
}

export function isMobileOneSavedPlaylistUpdateRequest(value: unknown): value is MobileOneSavedPlaylistUpdateRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'expectedPlaylistRevision',
    'title',
    'description',
    'tapeLengthMinutes',
    'preferredCollection',
    'tracks',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (!isNonEmptyId(value.expectedPlaylistRevision, 128)) return false;
  if (value.title !== undefined && (typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 200)) return false;
  if (value.description !== undefined && value.description !== null && (typeof value.description !== 'string' || value.description.length > 500)) return false;
  if (value.tapeLengthMinutes !== undefined && value.tapeLengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.tapeLengthMinutes)) return false;
  if (value.preferredCollection !== undefined && value.preferredCollection !== null && !isMobileOneCollectionTapePreference(value.preferredCollection)) return false;
  if (value.tracks !== undefined) {
    if (!Array.isArray(value.tracks) || value.tracks.length === 0) return false;
    if (value.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks + 1_000) return false;
    if (!value.tracks.every((t) => isMobileOneSavedPlaylistTrackInput(t))) return false;
  }
  return true;
}

function isMobileOneRecordingDraftTrackInputValid(t: unknown): t is MobileOneRecordingDraftTrackInput {
  if (!isPlainRecord(t)) return false;
  const tAllowed = new Set(['trackId', 'versionId', 'contentRevision', 'title', 'artists', 'durationMs']);
  if (Object.keys(t).some((k) => !tAllowed.has(k))) return false;
  if (!isNonEmptyId(t.trackId) || !isNonEmptyId(t.versionId) || !isNonEmptyId(t.contentRevision)) return false;
  if (t.title !== undefined && (typeof t.title !== 'string' || t.title.length > 300)) return false;
  if (t.artists !== undefined && (!Array.isArray(t.artists) || t.artists.length > 20 || !t.artists.every((a) => typeof a === 'string' && a.length <= 200))) return false;
  if (t.durationMs !== undefined && t.durationMs !== null && (typeof t.durationMs !== 'number' || !Number.isSafeInteger(t.durationMs) || t.durationMs < 0)) return false;
  return true;
}

export function isMobileOneRecordingDraftRequest(value: unknown): value is MobileOneRecordingDraftRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'draftId',
    'mode',
    'title',
    'sourcePlaylistId',
    'sourcePlaylistRevision',
    'sourceTapeSessionId',
    'coverDesignId',
    'format',
    'tapeLengthMinutes',
    'lengthSelectionMode',
    'preferredCollection',
    'defaultGapMs',
    'leadInMs',
    'tailMs',
    'explicitSplitAfter',
    'splitMode',
    'tracks',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.draftId !== undefined && !isNonEmptyId(value.draftId, 128)) return false;
  if (value.mode !== 'save_draft' && value.mode !== 'submit_for_recording') return false;
  if (typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 200) return false;
  if (value.sourcePlaylistId !== undefined && value.sourcePlaylistId !== null && !isNonEmptyId(value.sourcePlaylistId, 128)) return false;
  if (value.sourcePlaylistRevision !== undefined && value.sourcePlaylistRevision !== null && !isNonEmptyId(value.sourcePlaylistRevision, 128)) return false;
  if (value.sourceTapeSessionId !== undefined && value.sourceTapeSessionId !== null && !isNonEmptyId(value.sourceTapeSessionId, 128)) return false;
  if (value.coverDesignId !== undefined && value.coverDesignId !== null && !isNonEmptyId(value.coverDesignId, 128)) return false;
  if (value.format !== 'cassette' && value.format !== 'dat') return false;
  if (value.tapeLengthMinutes !== undefined && value.tapeLengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.tapeLengthMinutes)) {
    return false;
  }
  if (value.lengthSelectionMode !== undefined && value.lengthSelectionMode !== 'explicit' && value.lengthSelectionMode !== 'auto_suggest') {
    return false;
  }
  if (value.lengthSelectionMode === 'explicit' && (value.tapeLengthMinutes === undefined || value.tapeLengthMinutes === null)) {
    return false;
  }
  if (value.preferredCollection !== undefined && value.preferredCollection !== null && !isMobileOneCollectionTapePreference(value.preferredCollection)) {
    return false;
  }
  if (value.defaultGapMs !== undefined && (typeof value.defaultGapMs !== 'number' || !Number.isSafeInteger(value.defaultGapMs) || value.defaultGapMs < 0 || value.defaultGapMs > 30_000)) return false;
  if (value.leadInMs !== undefined && (typeof value.leadInMs !== 'number' || !Number.isSafeInteger(value.leadInMs) || value.leadInMs < 0 || value.leadInMs > 60_000)) return false;
  if (value.tailMs !== undefined && (typeof value.tailMs !== 'number' || !Number.isSafeInteger(value.tailMs) || value.tailMs < 0 || value.tailMs > 60_000)) return false;
  if (
    value.explicitSplitAfter !== undefined &&
    value.explicitSplitAfter !== null &&
    (typeof value.explicitSplitAfter !== 'number' || !Number.isSafeInteger(value.explicitSplitAfter) || value.explicitSplitAfter < 0 || value.explicitSplitAfter > MOBILE_ONE_LIMITS.maxRecordingDraftTracks)
  ) {
    return false;
  }
  if (value.splitMode !== undefined && value.splitMode !== 'auto' && value.splitMode !== 'explicit') return false;
  if (value.splitMode === 'explicit' && (value.explicitSplitAfter === undefined || value.explicitSplitAfter === null)) return false;
  if (!Array.isArray(value.tracks) || value.tracks.length === 0 || value.tracks.length > MOBILE_ONE_LIMITS.maxRecordingDraftTracks) return false;
  return value.tracks.every((t) => isMobileOneRecordingDraftTrackInputValid(t));
}

export function isMobileOneRecordingPlanPreviewRequest(value: unknown): value is MobileOneRecordingPlanPreviewRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([
    'title',
    'format',
    'tapeLengthMinutes',
    'lengthSelectionMode',
    'preferredCollection',
    'defaultGapMs',
    'leadInMs',
    'tailMs',
    'explicitSplitAfter',
    'splitMode',
    'tracks',
  ]);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > 200)) return false;
  if (value.format !== 'cassette' && value.format !== 'dat') return false;
  if (value.tapeLengthMinutes !== undefined && value.tapeLengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.tapeLengthMinutes)) {
    return false;
  }
  if (value.lengthSelectionMode !== undefined && value.lengthSelectionMode !== 'explicit' && value.lengthSelectionMode !== 'auto_suggest') {
    return false;
  }
  if (value.lengthSelectionMode === 'explicit' && (value.tapeLengthMinutes === undefined || value.tapeLengthMinutes === null)) {
    return false;
  }
  if (value.preferredCollection !== undefined && value.preferredCollection !== null && !isMobileOneCollectionTapePreference(value.preferredCollection)) {
    return false;
  }
  if (value.defaultGapMs !== undefined && (typeof value.defaultGapMs !== 'number' || !Number.isSafeInteger(value.defaultGapMs) || value.defaultGapMs < 0 || value.defaultGapMs > 30_000)) return false;
  if (value.leadInMs !== undefined && (typeof value.leadInMs !== 'number' || !Number.isSafeInteger(value.leadInMs) || value.leadInMs < 0 || value.leadInMs > 60_000)) return false;
  if (value.tailMs !== undefined && (typeof value.tailMs !== 'number' || !Number.isSafeInteger(value.tailMs) || value.tailMs < 0 || value.tailMs > 60_000)) return false;
  if (
    value.explicitSplitAfter !== undefined &&
    value.explicitSplitAfter !== null &&
    (typeof value.explicitSplitAfter !== 'number' || !Number.isSafeInteger(value.explicitSplitAfter) || value.explicitSplitAfter < 0 || value.explicitSplitAfter > MOBILE_ONE_LIMITS.maxRecordingDraftTracks)
  ) {
    return false;
  }
  if (value.splitMode !== undefined && value.splitMode !== 'auto' && value.splitMode !== 'explicit') return false;
  if (value.splitMode === 'explicit' && (value.explicitSplitAfter === undefined || value.explicitSplitAfter === null)) return false;
  if (!Array.isArray(value.tracks) || value.tracks.length === 0 || value.tracks.length > MOBILE_ONE_LIMITS.maxRecordingDraftTracks) return false;
  return value.tracks.every((t) => isMobileOneRecordingDraftTrackInputValid(t));
}

export function isMobileOneInboxReceiptBatchRequest(value: unknown): value is MobileOneInboxReceiptBatchRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['items']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (!Array.isArray(value.items) || value.items.length === 0 || value.items.length > MOBILE_ONE_LIMITS.maxReceiptBatchSize) {
    return false;
  }
  return value.items.every((item) => isMobileOneInboxReceiptRequest(item));
}

// ---------------------------------------------------------------------------
// MO706-C19 · MO-02 家中首页、专辑原序分页、按版小封面/歌词、今日私藏与统一搜索
// ---------------------------------------------------------------------------

export interface MobileOneArtworkMeta {
  readonly artworkId: string | null;
  readonly revision: string | null;
  readonly sha256: string | null;
  readonly contentType: 'image/jpeg' | 'image/png' | null;
  readonly byteLength: number | null;
  readonly ownership: MobileOneArtworkOwnership;
  readonly status: MobileOneArtworkStatus;
  readonly rightsState: MobileOneArtworkRightsState;
  readonly cacheableOffline: boolean;
}

export interface MobileOneLyricsMeta {
  readonly trackId: string;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly recordingId: string | null;
  readonly status: MobileOneLyricsStatus;
  readonly rightsState: MobileOneLyricsRightsState;
  readonly ownership: MobileOneLyricsOwnership;
  readonly cacheableOffline: boolean;
  readonly revision: string | null;
  readonly sha256: string | null;
  readonly format: 'lrc' | 'plain' | 'none';
  readonly synced: boolean;
  readonly lineCount: number;
}

export interface MobileOneLyricsLine {
  readonly index: number;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly text: string;
}

export interface MobileOneLyricsDetailResponse extends MobileOneLyricsMeta {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly lines: readonly MobileOneLyricsLine[];
  readonly rawText: string | null;
}

export interface MobileOneArtworkBatchRequest {
  readonly albumIds?: readonly string[];
  readonly tracks?: readonly {
    readonly trackId: string;
    readonly versionId?: string;
    readonly contentRevision?: string;
  }[];
}

export interface MobileOneArtworkBatchItem {
  readonly targetKind: 'album' | 'track';
  readonly albumId: string | null;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly artwork: MobileOneArtworkMeta;
}

export interface MobileOneArtworkBatchResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly catalogRevision: string;
  readonly items: readonly MobileOneArtworkBatchItem[];
}

export interface MobileOneLyricsBatchRequest {
  readonly tracks: readonly {
    readonly trackId: string;
    readonly versionId?: string;
    readonly contentRevision?: string;
  }[];
}

export interface MobileOneLyricsBatchResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly catalogRevision: string;
  readonly items: readonly MobileOneLyricsMeta[];
}

export interface MobileOneSiblingEditionRef {
  readonly trackId: string;
  readonly albumId: string | null;
  readonly album: string;
  readonly releaseEdition: string | null;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly editionLabel: string;
  readonly source: 'local' | 'netease';
  readonly available: boolean;
  readonly originalEligible: boolean;
  readonly availableSources: readonly MobileOneAvailableSourceKind[];
}

export interface MobileOneHomeRecentRelease {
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
  readonly availableSources: readonly MobileOneAvailableSourceKind[];
  readonly playableOriginalCount: number;
  readonly unavailableCount: number;
  readonly hasMultipleEditions: boolean;
  readonly artwork: MobileOneArtworkMeta;
}

export interface MobileOneHomeHeartItem {
  readonly recordingId: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string | null;
  readonly heartedAtMs: number;
  readonly heartRevision: string;
  readonly resolutionState: MobileOneResolutionState;
  readonly editionCount: number;
  readonly availableSources: readonly MobileOneAvailableSourceKind[];
  readonly selectedEdition: {
    readonly trackId: string;
    readonly albumId: string | null;
    readonly versionId: string;
    readonly contentRevision: string;
    readonly editionLabel: string;
    readonly originalEligible: boolean;
    readonly durationMs: number | null;
    readonly artwork: MobileOneArtworkMeta;
  } | null;
}

export interface MobileOneOnlineIntegrationStatus {
  readonly enabled: boolean;
  readonly provider: 'netease' | 'none';
  readonly memberLinked: boolean;
  readonly reason: 'ready' | 'not_linked' | 'disabled' | 'unavailable';
  readonly offlineDownloadAllowed: false;
}

export interface MobileOneHomeResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly catalogRevision: string;
  readonly homeRevision: string;
  readonly recentReleases: {
    readonly requestedLimit: number;
    readonly totalDistinctReleases: number;
    readonly items: readonly MobileOneHomeRecentRelease[];
  };
  readonly hearts: {
    readonly total: number;
    readonly heartListRevision: string;
    readonly items: readonly MobileOneHomeHeartItem[];
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
  };
  readonly daily35: {
    readonly available: boolean;
    readonly status: 'ready' | 'needs_seed' | 'stale_fallback' | 'unavailable';
    readonly issueId: string | null;
    readonly recommendationDate: string | null;
    readonly revision: number | null;
    readonly itemCount: number;
  };
  readonly onlineIntegration: MobileOneOnlineIntegrationStatus;
}

export interface MobileOneAlbumTrackItem {
  readonly discNumber: number | null;
  readonly trackNumber: number | null;
  readonly sequence: number;
  readonly trackId: string;
  readonly localTrackUuid: string | null;
  readonly albumId: string;
  readonly recordingId: string | null;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string | null;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly albumArtist: string;
  readonly editionLabel: string;
  readonly durationMs: number | null;
  readonly audio: MobileOneAudioSpec;
  readonly isCueSegment: boolean;
  readonly cueRange: MobileOneCueRange | null;
  readonly available: boolean;
  readonly availableSources: readonly MobileOneAvailableSourceKind[];
  readonly original: MobileOneOriginalInfo;
  readonly hearted: boolean;
  readonly heartRevision: string | null;
  readonly preferredEditionVersionId: string | null;
  readonly sameRecordingEditionCount: number;
  readonly sameRecordingEditions: readonly MobileOneSiblingEditionRef[];
  readonly artwork: MobileOneArtworkMeta;
  readonly lyricsSummary: Omit<MobileOneLyricsMeta, 'trackId' | 'versionId' | 'contentRevision' | 'recordingId'>;
}

export interface MobileOneAlbumDetailResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly catalogRevision: string;
  readonly albumRevision: string;
  readonly album: MobileOneHomeRecentRelease;
  readonly tracks: readonly MobileOneAlbumTrackItem[];
  readonly pagination: {
    readonly offset: number;
    readonly limit: number;
    readonly total: number;
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
  };
}

export interface MobileOneDaily35Slot {
  readonly slotIndex: number;
  readonly slotTier: string;
  readonly recordingId: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string | null;
  readonly durationMs: number | null;
  readonly reasonText: string;
  readonly hearted: boolean;
  readonly resolutionState: MobileOneResolutionState;
  readonly editionCount: number;
  readonly availableSources: readonly MobileOneAvailableSourceKind[];
  readonly selectedEdition: {
    readonly trackId: string;
    readonly albumId: string | null;
    readonly versionId: string;
    readonly contentRevision: string;
    readonly editionLabel: string;
    readonly originalEligible: boolean;
    readonly artwork: MobileOneArtworkMeta;
  } | null;
}

export interface MobileOneDaily35Response {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly available: boolean;
  readonly readonly: true;
  readonly status: 'ready' | 'needs_seed' | 'stale_fallback' | 'unavailable';
  readonly issueId: string | null;
  readonly recommendationDate: string | null;
  readonly timeZone: string | null;
  readonly revision: number | null;
  readonly generatedAt: number | null;
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly items: readonly MobileOneDaily35Slot[];
}

export interface MobileOneUnifiedSearchTrack {
  readonly source: 'local' | 'netease';
  readonly onlineOnly: boolean;
  readonly offlineDownloadAllowed: boolean;
  readonly trackId: string;
  readonly albumId: string | null;
  readonly recordingId: string | null;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly albumArtist: string;
  readonly editionLabel: string;
  readonly durationMs: number | null;
  readonly available: boolean;
  readonly originalEligible: boolean;
  readonly availableSources: readonly MobileOneAvailableSourceKind[];
  readonly sameRecordingEditionCount: number;
  readonly hearted: boolean;
  readonly artwork: MobileOneArtworkMeta;
}

export interface MobileOneUnifiedSearchAlbum {
  readonly source: 'local' | 'netease';
  readonly onlineOnly: boolean;
  readonly albumId: string;
  readonly title: string;
  readonly releaseEdition: string | null;
  readonly albumArtist: string;
  readonly artists: readonly string[];
  readonly year: number | null;
  /** Complete release track count matching GET /mobile/v1/one/albums/:albumId (never truncated to query hit count). */
  readonly trackCount: number;
  /** Complete release disc count matching GET /mobile/v1/one/albums/:albumId. */
  readonly discCount?: number;
  /** Number of tracks within this complete release that matched the search query (optional, separate from trackCount). */
  readonly matchedTrackCount?: number;
  readonly addedAt: string | null;
  readonly addedAtMs: number | null;
  readonly addedAtSource: MobileOneAddedAtSource;
  readonly availableSources: readonly MobileOneAvailableSourceKind[];
  readonly artwork: MobileOneArtworkMeta;
}

export interface MobileOneUnifiedSearchArtist {
  readonly source: 'local' | 'netease';
  readonly artistId: string;
  readonly name: string;
  readonly matchRole: 'album_artist' | 'track_artist' | 'online_artist';
  readonly albumCount: number;
  readonly trackCount: number;
}

export interface MobileOneUnifiedSearchResponse {
  readonly contractVersion: typeof MOBILE_ONE_CONTRACT_VERSION;
  readonly datasetId: string;
  readonly memberScope: string;
  readonly catalogRevision: string;
  readonly query: string;
  readonly scope: 'all' | 'local' | 'online';
  readonly types: 'all' | 'tracks' | 'albums' | 'artists';
  readonly readonly: true;
  readonly onlineStatus: MobileOneOnlineIntegrationStatus;
  readonly tracks: {
    readonly total: number;
    readonly items: readonly MobileOneUnifiedSearchTrack[];
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
  };
  readonly albums: {
    readonly total: number;
    readonly items: readonly MobileOneUnifiedSearchAlbum[];
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
  };
  readonly artists: {
    readonly total: number;
    readonly items: readonly MobileOneUnifiedSearchArtist[];
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
  };
}

function isBoundedNonEmptyId(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isBatchTrackSelector(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['trackId', 'versionId', 'contentRevision']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (!isBoundedNonEmptyId(value.trackId, MOBILE_ONE_LIMITS.maxIdLength)) return false;
  if (value.versionId !== undefined && !isBoundedNonEmptyId(value.versionId, MOBILE_ONE_LIMITS.maxIdLength)) return false;
  if (value.contentRevision !== undefined && !isBoundedNonEmptyId(value.contentRevision, MOBILE_ONE_LIMITS.maxIdLength)) return false;
  return true;
}

export function isMobileOneArtworkBatchRequest(value: unknown): value is MobileOneArtworkBatchRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['albumIds', 'tracks']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  let total = 0;
  if (value.albumIds !== undefined) {
    if (!Array.isArray(value.albumIds) || !value.albumIds.every((id) => isBoundedNonEmptyId(id, MOBILE_ONE_LIMITS.maxIdLength))) {
      return false;
    }
    total += value.albumIds.length;
  }
  if (value.tracks !== undefined) {
    if (!Array.isArray(value.tracks) || !value.tracks.every((item) => isBatchTrackSelector(item))) {
      return false;
    }
    total += value.tracks.length;
  }
  return total >= 1 && total <= MOBILE_ONE_LIMITS.maxArtworkBatchSize;
}

export function isMobileOneLyricsBatchRequest(value: unknown): value is MobileOneLyricsBatchRequest {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set(['tracks']);
  if (Object.keys(value).some((k) => !allowed.has(k))) return false;
  if (!Array.isArray(value.tracks) || value.tracks.length === 0 || value.tracks.length > MOBILE_ONE_LIMITS.maxLyricsBatchSize) {
    return false;
  }
  return value.tracks.every((item) => isBatchTrackSelector(item));
}
