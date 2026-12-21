import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MOBILE_ONE_LIMITS,
  type MobileOneCollectionTapePreference,
  type MobileOneConflictKind,
  type MobileOneConflictRecord,
  type MobileOneConflictResolutionAction,
  type MobileOneConflictStatus,
  type MobileOneCoverDesignRecord,
  type MobileOneCoverResolvedStrategy,
  type MobileOneCoverTargetKind,
  type MobileOneEnvelopeFrame,
  type MobileOneHeadphoneBookmark,
  type MobileOneOriginalFormat,
  type MobileOnePhysicalTapePrintVersion,
  type MobileOnePhysicalTapeRecord,
  type MobileOnePhysicalTapeSide,
  type MobileOnePlaylistFollowRecord,
  type MobileOnePlaylistFollowSlotItem,
  type MobileOnePlaylistSlotStatus,
  type MobileOnePlaylistSource,
  type MobileOneQueueEntry,
  type MobileOneQueueEntryInput,
  type MobileOneQueueHead,
  type MobileOneQueueRepeatMode,
  type MobileOneQueueShuffleMode,
  type MobileOneRecordingDraftRecord,
  type MobileOneRecordingLengthSelectionMode,
  type MobileOneRetentionKind,
  type MobileOneRetentionReason,
  type MobileOneSavedPlaylistRecord,
  type MobileOneSavedPlaylistTrack,
  type MobileOneSavedPlaylistTrackInput,
  type MobileOneTapeSessionKind,
  type MobileOneTapeSessionRecord,
  type MobileOneTapeSessionTrack,
  type MobileOneTransferReceipt,
  type MobileOneTransferState,
} from '@music-bridge/contracts';

export interface OnePlaylistFollowSlotInput {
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
  readonly candidateCount?: number;
  readonly candidateTrackIds?: readonly string[];
}

export interface OneReplacePlaylistFollowResult {
  readonly follow: MobileOnePlaylistFollowRecord;
  readonly inboxRevision: string;
  readonly addedRetentions: number;
  readonly alreadyRetainedCount: number;
  readonly removedRetentions: number;
  readonly removedInboxItems: number;
  readonly retainedByOtherCount: number;
  readonly followChanged: boolean;
  readonly inboxChanged: boolean;
  readonly staleIgnored: boolean;
}

function safeJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function computePlaylistFollowContentFingerprint(
  normalizedTitle: string,
  source: MobileOnePlaylistSource,
  slots: ReadonlyArray<{
    status: MobileOnePlaylistSlotStatus;
    inboxItemId: string | null;
    recordingId: string | null;
    trackId: string | null;
    versionId: string | null;
    contentRevision: string | null;
    title: string | null;
    reason: string | null;
    candidateCount?: number;
  }>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        normalizedTitle,
        source,
        slots.map((s) => [
          s.status,
          s.inboxItemId,
          s.recordingId,
          s.trackId,
          s.versionId,
          s.contentRevision,
          s.title,
          s.reason,
          s.candidateCount ?? 0,
        ]),
      ]),
    )
    .digest('hex');
}

function matchesCandidateList(candidateTrackIds: readonly string[], matchIds: readonly string[]): boolean {
  if (candidateTrackIds.length === 0) return true;
  if (matchIds.length === 0) return false;
  const set = new Set(matchIds);
  return candidateTrackIds.some((id) => set.has(id));
}

/**
 * Detects clearly older monotonic numeric revisions (e.g. `"5"` vs `"6"`, `"pl:5"` vs `"pl:6"`, `"v5"` vs `"v6"`).
 * Non-numeric / opaque hash revisions return `false` unless explicitly flagged stale by the authoritative provider.
 */
export function isMonotonicSourceRevisionStale(known: string | null | undefined, incoming: string | null | undefined): boolean {
  if (!known || !incoming || known === incoming) return false;
  const re = /^([a-zA-Z_-]*:?)(\d+)$/u;
  const mKnown = re.exec(known.trim());
  const mIncoming = re.exec(incoming.trim());
  if (!mKnown || !mIncoming) return false;
  if (mKnown[1] !== mIncoming[1]) return false;
  return BigInt(mIncoming[2]!) < BigInt(mKnown[2]!);
}

export interface OneTempUploadRecord {
  readonly uploadId: string;
  readonly datasetId: string;
  readonly memberId: string;
  readonly deviceId: string;
  readonly deviceEpoch: number;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly container: MobileOneOriginalFormat;
  readonly durationMs: number | null;
  readonly sha256: string;
  readonly byteSize: number;
  readonly filePath: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface OneRelayOutputBindingRecord {
  readonly datasetId: string;
  readonly targetId: string;
  readonly zoneId: string | null;
  readonly udn: string | null;
  readonly displayName: string | null;
  readonly updatedAtMs: number;
}

export interface OneTrackEnvelopeCacheRecord {
  readonly datasetId: string;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string;
  readonly fileSize: number;
  readonly fileMtimeMs: number;
  readonly stepMs: number;
  readonly durationMs: number;
  readonly revision: string;
  readonly outputPoint: 'pre_dac_pcm' | 'unknown';
  readonly frames: readonly MobileOneEnvelopeFrame[];
  readonly computedAtMs: number;
}

export interface OneRecordingDraftWorkbenchTrackProvenance {
  readonly macTrackId: string;
  readonly position: number;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album?: string;
  readonly durationMs: number | null;
}

export interface OneRecordingDraftWorkbenchProvenance {
  readonly sourceDraftId: string;
  readonly origin?: 'mac_standalone' | 'mousa_one';
  readonly sourcePlaylistId: string | null;
  readonly sourcePlaylistRevision: string | null;
  readonly sourceTapeSessionId: string | null;
  readonly format?: 'cassette' | 'dat';
  /** Effective tape length in minutes (preserves auto-suggested length when requestedTapeLengthMinutes was null). */
  readonly tapeLengthMinutes: number | null;
  readonly requestedTapeLengthMinutes?: number | null;
  readonly effectiveTapeLengthMinutes?: number | null;
  readonly recommendedTapeLengthMinutes?: number | null;
  readonly lengthSelectionMode?: 'explicit' | 'auto_suggest';
  readonly splitMode?: 'auto' | 'explicit';
  readonly splitAfter?: number | null;
  readonly defaultGapMs?: number;
  readonly leadInMs?: number;
  readonly tailMs?: number;
  readonly preferredCollection: MobileOneCollectionTapePreference | null;
  readonly recommendedCandidate?: {
    readonly modelId: string;
    readonly skuId: string;
    readonly brand: string;
    readonly name: string;
    readonly packaging: 'opened' | 'sealed' | 'unknown';
    readonly lengthMinutes: number | null;
  } | null;
  readonly tracks: readonly OneRecordingDraftWorkbenchTrackProvenance[];
}

export interface OneRecordingDraftWorkbenchLink {
  readonly draftId: string;
  readonly macMasterDraftId: string;
  readonly confirmedAtMs: number;
  readonly provenance?: OneRecordingDraftWorkbenchProvenance | null;
}

export interface OneDeviceScope {
  readonly datasetId: string;
  readonly memberId: string;
  readonly deviceId: string;
  readonly deviceEpoch: number;
}

export interface OneHeartEditionPref {
  readonly recordingId: string;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly updatedAt: number;
}

export interface OneStoredInboxItem {
  readonly itemId: string;
  readonly recordingId: string | null;
  readonly trackId: string | null;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly updatedAt: number;
  readonly retentions: readonly MobileOneRetentionReason[];
  readonly receipt: MobileOneTransferReceipt;
}

export interface OneOperationReceiptRecord {
  readonly payloadHash: string;
  readonly statusCode: number;
  readonly responseJson: string;
  readonly createdAt: number;
}

export class OneSyncConflictError extends Error {
  constructor(
    readonly code:
      | 'IDEMPOTENCY_CONFLICT'
      | 'CONTENT_REVISION_MISMATCH'
      | 'RECEIPT_VERIFICATION_FAILED'
      | 'QUEUE_REVISION_CONFLICT'
      | 'QUEUE_STAGING_INVALID'
      | 'RELAY_UPLOAD_SESSION_INVALID'
      | 'RELAY_UPLOAD_OFFSET_MISMATCH'
      | 'RELAY_UPLOAD_INCOMPLETE'
      | 'RECEIPT_VERIFICATION_FAILED'
      | 'TAPE_SESSION_CONFLICT'
      | 'CONFLICT_NOT_FOUND'
      | 'CONFLICT_ALREADY_RESOLVED'
      | 'PLAYLIST_NOT_FOUND'
      | 'PLAYLIST_REVISION_CONFLICT'
      | 'PLAYLIST_TRACK_LIMIT_EXCEEDED'
      | 'INVALID_REQUEST'
      | 'NOT_FOUND',
    message: string,
    readonly detail?: Record<string, string | number | boolean | null>,
  ) {
    super(message);
    this.name = 'OneSyncConflictError';
  }
}

function deterministicShuffleOrder(count: number, seedHex: string, pinnedIndex: number | null): Int32Array {
  const order = new Int32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  if (count <= 1) return order;
  let state = Number.parseInt(seedHex.slice(0, 8), 16) >>> 0;
  if (state === 0) state = 0x9e3779b9;
  const nextU32 = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0);
  };
  for (let i = count - 1; i > 0; i--) {
    const j = nextU32() % (i + 1);
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  if (pinnedIndex !== null && pinnedIndex >= 0 && pinnedIndex < count) {
    const pos = order.indexOf(pinnedIndex);
    if (pos > 0) {
      const tmp = order[0]!;
      order[0] = order[pos]!;
      order[pos] = tmp;
    }
  }
  return order;
}

export function onePayloadHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function oneEditionItemId(versionId: string): string {
  return `oi:edition:${versionId}`;
}

export function oneUnresolvedHeartItemId(recordingId: string): string {
  return `oi:heart:${recordingId}`;
}

/**
 * Isolated sidecar SQLite store (`mousa-one-sync.v1.sqlite`) for Mousa One Batch 1+.
 *
 * Guarantees:
 * - Zero writes to `collection.v1.sqlite` or `local_catalog_assets.sha256` (scan ledger untouched).
 * - Strict isolation by `(dataset_id, member_id, device_id, device_epoch)`.
 * - Durable `Idempotency-Key` receipts & conflict detection survive server restarts.
 */
export class OneSyncStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(readonly filePath: string) {
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    this.initSchema();
    try { chmodSync(filePath, 0o600); } catch { /* ignore on tmpfs/virtual */ }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS one_original_digests (
        dataset_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        file_revision TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        mtime_ms INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        total_frames INTEGER,
        computed_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, asset_id, file_revision, byte_size, mtime_ms)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_heart_edition_prefs (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        track_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        content_revision TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, recording_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_inbox_revisions (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_inbox_items (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        recording_id TEXT,
        track_id TEXT,
        version_id TEXT,
        content_revision TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, item_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_one_inbox_items_order
        ON one_inbox_items(dataset_id, member_id, device_id, device_epoch, updated_at DESC, item_id ASC);

      CREATE TABLE IF NOT EXISTS one_inbox_retentions (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        reason_kind TEXT NOT NULL,
        reason_ref_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, item_id, reason_kind, reason_ref_id),
        FOREIGN KEY (dataset_id, member_id, device_id, device_epoch, item_id)
          REFERENCES one_inbox_items(dataset_id, member_id, device_id, device_epoch, item_id)
          ON DELETE CASCADE
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_transfer_receipts (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        item_id TEXT NOT NULL,
        track_id TEXT,
        version_id TEXT,
        content_revision TEXT,
        state TEXT NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        verified_sha256 TEXT,
        device_playable INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, item_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_operation_receipts (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        operation_key TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, operation_key)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_playlist_follows (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        playlist_id TEXT NOT NULL,
        follow_id TEXT NOT NULL,
        playlist_title TEXT NOT NULL,
        source TEXT NOT NULL,
        follow_revision INTEGER NOT NULL DEFAULT 1,
        item_count INTEGER NOT NULL DEFAULT 0,
        resolved_count INTEGER NOT NULL DEFAULT 0,
        ambiguous_count INTEGER NOT NULL DEFAULT 0,
        unavailable_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, playlist_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_sync_conflicts (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        conflict_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        server_state_json TEXT NOT NULL,
        client_state_json TEXT,
        resolution TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, conflict_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_one_sync_conflicts_status
        ON one_sync_conflicts(dataset_id, member_id, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS one_member_queues (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        revision_seq INTEGER NOT NULL DEFAULT 0,
        queue_revision TEXT NOT NULL,
        entries_revision_seq INTEGER NOT NULL DEFAULT 0,
        entries_revision TEXT NOT NULL DEFAULT '',
        round_id TEXT NOT NULL,
        shuffle_seed TEXT NOT NULL,
        shuffle_mode TEXT NOT NULL DEFAULT 'off',
        repeat_mode TEXT NOT NULL DEFAULT 'off',
        total_entries INTEGER NOT NULL DEFAULT 0,
        current_entry_id TEXT,
        position_ms INTEGER NOT NULL DEFAULT 0,
        updated_by_device_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_member_queue_entries (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        order_index INTEGER NOT NULL,
        round_index INTEGER NOT NULL,
        source TEXT NOT NULL,
        track_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        content_revision TEXT NOT NULL,
        recording_id TEXT,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT NOT NULL,
        duration_ms INTEGER,
        PRIMARY KEY (dataset_id, member_id, entry_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_one_queue_entries_order
        ON one_member_queue_entries(dataset_id, member_id, order_index ASC);

      CREATE INDEX IF NOT EXISTS idx_one_queue_entries_round
        ON one_member_queue_entries(dataset_id, member_id, round_index ASC);

      CREATE TABLE IF NOT EXISTS one_queue_staging_sessions (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 1,
        entry_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, session_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_queue_staging (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        seq_index INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, session_id, seq_index)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_relay_bookmarks (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        track_id TEXT,
        version_id TEXT,
        content_revision TEXT,
        title TEXT,
        position_ms INTEGER NOT NULL,
        saved_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_relay_output_bindings (
        dataset_id TEXT NOT NULL PRIMARY KEY,
        target_id TEXT NOT NULL,
        zone_id TEXT,
        udn TEXT,
        display_name TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_relay_temp_uploads (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        upload_id TEXT NOT NULL,
        title TEXT NOT NULL,
        artists_json TEXT NOT NULL,
        album TEXT NOT NULL,
        container TEXT NOT NULL,
        duration_ms INTEGER,
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, upload_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_relay_temp_upload_sessions (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        artists_json TEXT NOT NULL,
        album TEXT NOT NULL,
        container TEXT NOT NULL,
        duration_ms INTEGER,
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        part_path TEXT NOT NULL,
        state TEXT NOT NULL,
        upload_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, session_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_tape_sessions (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        date_key TEXT,
        listened_at INTEGER NOT NULL,
        tape_length_minutes INTEGER,
        shell_style TEXT,
        cover_design_id TEXT,
        saved_playlist_id TEXT,
        last_played_track_id TEXT,
        last_position_ms INTEGER NOT NULL DEFAULT 0,
        revision_seq INTEGER NOT NULL DEFAULT 1,
        revision TEXT NOT NULL,
        tracks_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, session_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_one_tape_sessions_listened
        ON one_tape_sessions(dataset_id, member_id, listened_at DESC, session_id ASC);

      CREATE TABLE IF NOT EXISTS one_cover_designs (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        design_id TEXT NOT NULL,
        design_version INTEGER NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        strategy TEXT NOT NULL,
        primary_title TEXT NOT NULL,
        subtitle TEXT,
        spine_text TEXT NOT NULL,
        palette_json TEXT NOT NULL,
        pattern_id TEXT NOT NULL,
        asset_content_type TEXT NOT NULL,
        asset_sha256 TEXT NOT NULL,
        asset_bytes BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, design_id, design_version)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_recording_drafts (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'mousa_one',
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        source_playlist_id TEXT,
        source_playlist_revision TEXT,
        source_tape_session_id TEXT,
        cover_design_id TEXT,
        format TEXT NOT NULL,
        tape_length_minutes INTEGER,
        length_selection_mode TEXT,
        preferred_collection_json TEXT,
        default_gap_ms INTEGER NOT NULL,
        lead_in_ms INTEGER NOT NULL,
        tail_ms INTEGER NOT NULL,
        plan_json TEXT NOT NULL,
        tracks_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, draft_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_saved_playlists (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        playlist_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        source_tape_session_id TEXT,
        tape_length_minutes INTEGER,
        preferred_collection_json TEXT,
        revision_seq INTEGER NOT NULL DEFAULT 1,
        playlist_revision TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, member_id, playlist_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_one_saved_playlists_session
        ON one_saved_playlists(dataset_id, member_id, source_tape_session_id);

      CREATE TABLE IF NOT EXISTS one_saved_playlist_slots (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        playlist_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        slot_id TEXT NOT NULL,
        track_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        content_revision TEXT NOT NULL,
        title TEXT NOT NULL,
        artists_json TEXT NOT NULL,
        album TEXT NOT NULL,
        duration_ms INTEGER,
        side TEXT,
        PRIMARY KEY (dataset_id, member_id, playlist_id, position)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_physical_tapes (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        physical_id TEXT NOT NULL,
        recording_archive_id TEXT NOT NULL,
        title TEXT NOT NULL,
        spine_text TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source_playlist_id TEXT,
        source_draft_id TEXT,
        mac_master_draft_id TEXT,
        plan_version_id TEXT,
        plan_content_hash TEXT,
        recording_content_hash TEXT,
        print_status TEXT,
        tape_model_json TEXT NOT NULL,
        current_print_json TEXT,
        print_revisions_json TEXT NOT NULL,
        sides_json TEXT NOT NULL,
        PRIMARY KEY (dataset_id, member_id, physical_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_physical_tape_assets (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        physical_id TEXT NOT NULL,
        print_revision INTEGER NOT NULL,
        variant TEXT NOT NULL,
        content_type TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        bytes BLOB NOT NULL,
        PRIMARY KEY (dataset_id, member_id, physical_id, print_revision, variant)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_track_envelopes (
        dataset_id TEXT NOT NULL,
        track_id TEXT NOT NULL,
        version_id TEXT NOT NULL,
        content_revision TEXT NOT NULL,
        file_revision TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        file_mtime_ms INTEGER NOT NULL,
        step_ms INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        revision TEXT NOT NULL,
        output_point TEXT NOT NULL,
        frames_json TEXT NOT NULL,
        computed_at INTEGER NOT NULL,
        PRIMARY KEY (dataset_id, track_id, version_id, content_revision, file_revision)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_recording_draft_links (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        mac_master_draft_id TEXT NOT NULL,
        confirmed_at INTEGER NOT NULL,
        provenance_json TEXT,
        PRIMARY KEY (dataset_id, member_id, draft_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS one_playlist_follow_slots (
        dataset_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_epoch INTEGER NOT NULL,
        playlist_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        slot_status TEXT NOT NULL,
        item_id TEXT,
        recording_id TEXT,
        track_id TEXT,
        version_id TEXT,
        content_revision TEXT,
        title TEXT,
        artists_json TEXT NOT NULL,
        album TEXT,
        duration_ms INTEGER,
        reason TEXT,
        candidate_count INTEGER NOT NULL DEFAULT 0,
        candidate_track_ids_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, playlist_id, position)
      ) STRICT;
    `);
    try {
      const cols = this.db.prepare('PRAGMA table_info(one_original_digests)').all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === 'total_frames')) {
        this.db.exec('ALTER TABLE one_original_digests ADD COLUMN total_frames INTEGER');
      }
    } catch {
      // ignore if already migrated
    }
    try {
      const pfCols = this.db.prepare('PRAGMA table_info(one_playlist_follows)').all() as Array<{ name: string }>;
      const hasCol = (name: string) => pfCols.some((c) => c.name === name);
      if (!hasCol('unique_inbox_item_count')) {
        this.db.exec('ALTER TABLE one_playlist_follows ADD COLUMN unique_inbox_item_count INTEGER NOT NULL DEFAULT 0');
      }
      if (!hasCol('source_revision')) {
        this.db.exec('ALTER TABLE one_playlist_follows ADD COLUMN source_revision TEXT');
      }
      if (!hasCol('content_fingerprint')) {
        this.db.exec("ALTER TABLE one_playlist_follows ADD COLUMN content_fingerprint TEXT NOT NULL DEFAULT ''");
      }
      if (!hasCol('sync_state')) {
        this.db.exec("ALTER TABLE one_playlist_follows ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'synced'");
      }
    } catch {
      // ignore if already migrated
    }
    try {
      const qCols = this.db.prepare('PRAGMA table_info(one_member_queues)').all() as Array<{ name: string }>;
      const hasQCol = (name: string) => qCols.some((c) => c.name === name);
      if (!hasQCol('entries_revision_seq')) {
        this.db.exec('ALTER TABLE one_member_queues ADD COLUMN entries_revision_seq INTEGER NOT NULL DEFAULT 0');
      }
      if (!hasQCol('entries_revision')) {
        this.db.exec("ALTER TABLE one_member_queues ADD COLUMN entries_revision TEXT NOT NULL DEFAULT ''");
      }
      const missingEntriesRev = this.db
        .prepare(`
          SELECT dataset_id, member_id, revision_seq, round_id, shuffle_seed, shuffle_mode, total_entries
          FROM one_member_queues
          WHERE entries_revision = ''
        `)
        .all() as Array<{
          dataset_id: string;
          member_id: string;
          revision_seq: number;
          round_id: string;
          shuffle_seed: string;
          shuffle_mode: string;
          total_entries: number;
        }>;
      if (missingEntriesRev.length > 0) {
        const backfillStmt = this.db.prepare(`
          UPDATE one_member_queues
          SET entries_revision_seq = ?, entries_revision = ?
          WHERE dataset_id = ? AND member_id = ? AND entries_revision = ''
        `);
        for (const r of missingEntriesRev) {
          const seq = Math.max(0, Number(r.revision_seq ?? 0));
          const rev = `qe:${seq}:${createHash('sha256')
            .update(`${r.dataset_id}|${r.member_id}|${seq}|${r.round_id}|${r.shuffle_seed}|${r.shuffle_mode}|${r.total_entries}`)
            .digest('hex')
            .slice(0, 16)}`;
          backfillStmt.run(seq, rev, r.dataset_id, r.member_id);
        }
      }
    } catch {
      // ignore if already migrated
    }
    try {
      const fks = this.db.prepare('PRAGMA foreign_key_list(one_transfer_receipts)').all() as Array<unknown>;
      if (fks.length > 0) {
        this.db.exec('PRAGMA foreign_keys = OFF;');
        this.db.exec('BEGIN IMMEDIATE;');
        try {
          this.db.exec(`
            CREATE TABLE one_transfer_receipts_v2 (
              dataset_id TEXT NOT NULL,
              member_id TEXT NOT NULL,
              device_id TEXT NOT NULL,
              device_epoch INTEGER NOT NULL,
              item_id TEXT NOT NULL,
              track_id TEXT,
              version_id TEXT,
              content_revision TEXT,
              state TEXT NOT NULL,
              received_bytes INTEGER NOT NULL DEFAULT 0,
              verified_sha256 TEXT,
              device_playable INTEGER NOT NULL DEFAULT 0,
              error_code TEXT,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, item_id)
            ) STRICT;
            INSERT INTO one_transfer_receipts_v2
              SELECT dataset_id, member_id, device_id, device_epoch, item_id,
                     track_id, version_id, content_revision, state, received_bytes,
                     verified_sha256, device_playable, error_code, updated_at
              FROM one_transfer_receipts;
            DROP TABLE one_transfer_receipts;
            ALTER TABLE one_transfer_receipts_v2 RENAME TO one_transfer_receipts;
          `);
          this.db.exec('COMMIT;');
        } catch (err) {
          this.db.exec('ROLLBACK;');
          throw err;
        } finally {
          this.db.exec('PRAGMA foreign_keys = ON;');
        }
      }
    } catch {
      // ignore if already migrated
    }
    // C17 migrations: nullable tape_length_minutes on one_recording_drafts, preferred_collection_json,
    // cover artwork provenance, physical tape provenance & nullable current_print_json, draft link provenance.
    try {
      const tsCols = this.db.prepare('PRAGMA table_info(one_tape_sessions)').all() as Array<{ name: string }>;
      if (!tsCols.some((c) => c.name === 'preferred_collection_json')) {
        this.db.exec('ALTER TABLE one_tape_sessions ADD COLUMN preferred_collection_json TEXT');
      }
    } catch {
      // ignore
    }
    try {
      const cdCols = this.db.prepare('PRAGMA table_info(one_cover_designs)').all() as Array<{ name: string }>;
      if (!cdCols.some((c) => c.name === 'artwork_source')) {
        this.db.exec('ALTER TABLE one_cover_designs ADD COLUMN artwork_source TEXT');
      }
      if (!cdCols.some((c) => c.name === 'resolved_artwork_id')) {
        this.db.exec('ALTER TABLE one_cover_designs ADD COLUMN resolved_artwork_id TEXT');
      }
      if (!cdCols.some((c) => c.name === 'fallback_reason')) {
        this.db.exec('ALTER TABLE one_cover_designs ADD COLUMN fallback_reason TEXT');
      }
    } catch {
      // ignore
    }
    try {
      const dlCols = this.db.prepare('PRAGMA table_info(one_recording_draft_links)').all() as Array<{ name: string }>;
      if (!dlCols.some((c) => c.name === 'provenance_json')) {
        this.db.exec('ALTER TABLE one_recording_draft_links ADD COLUMN provenance_json TEXT');
      }
    } catch {
      // ignore
    }
    try {
      const ptCols = this.db.prepare('PRAGMA table_info(one_physical_tapes)').all() as Array<{ name: string; notnull: number }>;
      const hasPtCol = (n: string) => ptCols.some((c) => c.name === n);
      if (!hasPtCol('source_draft_id')) this.db.exec('ALTER TABLE one_physical_tapes ADD COLUMN source_draft_id TEXT');
      if (!hasPtCol('mac_master_draft_id')) this.db.exec('ALTER TABLE one_physical_tapes ADD COLUMN mac_master_draft_id TEXT');
      if (!hasPtCol('plan_version_id')) this.db.exec('ALTER TABLE one_physical_tapes ADD COLUMN plan_version_id TEXT');
      if (!hasPtCol('plan_content_hash')) this.db.exec('ALTER TABLE one_physical_tapes ADD COLUMN plan_content_hash TEXT');
      if (!hasPtCol('recording_content_hash')) this.db.exec('ALTER TABLE one_physical_tapes ADD COLUMN recording_content_hash TEXT');
      if (!hasPtCol('print_status')) this.db.exec('ALTER TABLE one_physical_tapes ADD COLUMN print_status TEXT');
    } catch {
      // ignore
    }
    try {
      const rdCols = this.db.prepare('PRAGMA table_info(one_recording_drafts)').all() as Array<{ name: string; notnull: number }>;
      const lenCol = rdCols.find((c) => c.name === 'tape_length_minutes');
      if (lenCol && lenCol.notnull === 1) {
        const hasLenMode = rdCols.some((c) => c.name === 'length_selection_mode');
        const hasPrefCol = rdCols.some((c) => c.name === 'preferred_collection_json');
        this.db.exec('BEGIN IMMEDIATE;');
        try {
          this.db.exec(`
            CREATE TABLE one_recording_drafts_v2 (
              dataset_id TEXT NOT NULL,
              member_id TEXT NOT NULL,
              draft_id TEXT NOT NULL,
              status TEXT NOT NULL,
              mode TEXT NOT NULL,
              title TEXT NOT NULL,
              source_playlist_id TEXT,
              source_playlist_revision TEXT,
              source_tape_session_id TEXT,
              cover_design_id TEXT,
              format TEXT NOT NULL,
              tape_length_minutes INTEGER,
              length_selection_mode TEXT,
              preferred_collection_json TEXT,
              default_gap_ms INTEGER NOT NULL,
              lead_in_ms INTEGER NOT NULL,
              tail_ms INTEGER NOT NULL,
              plan_json TEXT NOT NULL,
              tracks_json TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              PRIMARY KEY (dataset_id, member_id, draft_id)
            ) STRICT;
            INSERT INTO one_recording_drafts_v2
              SELECT dataset_id, member_id, draft_id, status, mode, title,
                     source_playlist_id, source_playlist_revision, source_tape_session_id, cover_design_id,
                     format, tape_length_minutes,
                     ${hasLenMode ? 'length_selection_mode' : 'NULL'},
                     ${hasPrefCol ? 'preferred_collection_json' : 'NULL'},
                     default_gap_ms, lead_in_ms, tail_ms, plan_json, tracks_json, created_at, updated_at
              FROM one_recording_drafts;
            DROP TABLE one_recording_drafts;
            ALTER TABLE one_recording_drafts_v2 RENAME TO one_recording_drafts;
          `);
          this.db.exec('COMMIT;');
        } catch (err) {
          this.db.exec('ROLLBACK;');
          throw err;
        }
      } else {
        if (!rdCols.some((c) => c.name === 'length_selection_mode')) {
          this.db.exec('ALTER TABLE one_recording_drafts ADD COLUMN length_selection_mode TEXT');
        }
        if (!rdCols.some((c) => c.name === 'preferred_collection_json')) {
          this.db.exec('ALTER TABLE one_recording_drafts ADD COLUMN preferred_collection_json TEXT');
        }
      }
      const rdColsAfter = this.db.prepare('PRAGMA table_info(one_recording_drafts)').all() as Array<{ name: string }>;
      if (!rdColsAfter.some((c) => c.name === 'origin')) {
        this.db.exec("ALTER TABLE one_recording_drafts ADD COLUMN origin TEXT NOT NULL DEFAULT 'mousa_one'");
        this.db.exec("UPDATE one_recording_drafts SET origin = 'mac_standalone' WHERE draft_id LIKE 'dr_mac_%'");
      }
    } catch {
      // ignore
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // Sidecar Original SHA-256 Cache (Zero mutation of collection.v1.sqlite)
  // -------------------------------------------------------------------------

  getOriginalDigest(input: {
    datasetId: string;
    assetId: string;
    fileRevision: string;
    byteSize: number;
    mtimeMs: number;
  }): { sha256: string; totalFrames: number | null } | null {
    const row = this.db
      .prepare(`
        SELECT sha256, total_frames FROM one_original_digests
        WHERE dataset_id = ? AND asset_id = ? AND file_revision = ? AND byte_size = ? AND mtime_ms = ?
      `)
      .get(input.datasetId, input.assetId, input.fileRevision, input.byteSize, input.mtimeMs) as
      | { sha256: string; total_frames: number | null }
      | undefined;
    if (!row) return null;
    return {
      sha256: row.sha256,
      totalFrames: typeof row.total_frames === 'number' && Number.isSafeInteger(row.total_frames) && row.total_frames > 0 ? row.total_frames : null,
    };
  }

  putOriginalDigest(input: {
    datasetId: string;
    assetId: string;
    fileRevision: string;
    byteSize: number;
    mtimeMs: number;
    sha256: string;
    totalFrames?: number | null;
    nowMs?: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO one_original_digests (
          dataset_id, asset_id, file_revision, byte_size, mtime_ms, sha256, total_frames, computed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, asset_id, file_revision, byte_size, mtime_ms) DO UPDATE SET
          sha256 = excluded.sha256,
          total_frames = COALESCE(excluded.total_frames, one_original_digests.total_frames),
          computed_at = excluded.computed_at
      `)
      .run(
        input.datasetId,
        input.assetId,
        input.fileRevision,
        input.byteSize,
        input.mtimeMs,
        input.sha256.toLowerCase(),
        input.totalFrames ?? null,
        input.nowMs ?? Date.now(),
      );
  }

  // -------------------------------------------------------------------------
  // Explicit Heart Edition Preference (Per Dataset + Member + Recording)
  // -------------------------------------------------------------------------

  getHeartEditionPref(datasetId: string, memberId: string, recordingId: string): OneHeartEditionPref | null {
    const row = this.db
      .prepare(`
        SELECT recording_id, track_id, version_id, content_revision, updated_at
        FROM one_heart_edition_prefs
        WHERE dataset_id = ? AND member_id = ? AND recording_id = ?
      `)
      .get(datasetId, memberId, recordingId) as
      | { recording_id: string; track_id: string; version_id: string; content_revision: string; updated_at: number }
      | undefined;
    if (!row) return null;
    return {
      recordingId: row.recording_id,
      trackId: row.track_id,
      versionId: row.version_id,
      contentRevision: row.content_revision,
      updatedAt: row.updated_at,
    };
  }

  listHeartEditionPrefs(datasetId: string, memberId: string): Map<string, OneHeartEditionPref> {
    const rows = this.db
      .prepare(`
        SELECT recording_id, track_id, version_id, content_revision, updated_at
        FROM one_heart_edition_prefs
        WHERE dataset_id = ? AND member_id = ?
      `)
      .all(datasetId, memberId) as Array<{
        recording_id: string;
        track_id: string;
        version_id: string;
        content_revision: string;
        updated_at: number;
      }>;
    const map = new Map<string, OneHeartEditionPref>();
    for (const row of rows) {
      map.set(row.recording_id, {
        recordingId: row.recording_id,
        trackId: row.track_id,
        versionId: row.version_id,
        contentRevision: row.content_revision,
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  setHeartEditionPref(input: {
    datasetId: string;
    memberId: string;
    recordingId: string;
    trackId: string;
    versionId: string;
    contentRevision: string;
    nowMs?: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO one_heart_edition_prefs (
          dataset_id, member_id, recording_id, track_id, version_id, content_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, member_id, recording_id) DO UPDATE SET
          track_id = excluded.track_id,
          version_id = excluded.version_id,
          content_revision = excluded.content_revision,
          updated_at = excluded.updated_at
      `)
      .run(
        input.datasetId,
        input.memberId,
        input.recordingId,
        input.trackId,
        input.versionId,
        input.contentRevision,
        input.nowMs ?? Date.now(),
      );
  }

  setHeartEditionPrefAndPropagate(input: {
    datasetId: string;
    memberId: string;
    recordingId: string;
    trackId: string;
    versionId: string;
    contentRevision: string;
    title?: string | null;
    artists?: readonly string[];
    album?: string | null;
    durationMs?: number | null;
    matchIds?: readonly string[];
    bumpScopes?: readonly OneDeviceScope[];
    nowMs?: number;
  }): {
    updatedFollowsCount: number;
    updatedSlotsCount: number;
    closedConflictsCount: number;
    inboxRevisionByDeviceKey: Map<string, string>;
  } {
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(`
          INSERT INTO one_heart_edition_prefs (
            dataset_id, member_id, recording_id, track_id, version_id, content_revision, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(dataset_id, member_id, recording_id) DO UPDATE SET
            track_id = excluded.track_id,
            version_id = excluded.version_id,
            content_revision = excluded.content_revision,
            updated_at = excluded.updated_at
        `)
        .run(
          input.datasetId,
          input.memberId,
          input.recordingId,
          input.trackId,
          input.versionId,
          input.contentRevision,
          nowMs,
        );

      const propagated = this.applyRecordingEditionToFollowedPlaylistsInTx({
        datasetId: input.datasetId,
        memberId: input.memberId,
        edition: {
          recordingId: input.recordingId,
          trackId: input.trackId,
          versionId: input.versionId,
          contentRevision: input.contentRevision,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.artists !== undefined ? { artists: input.artists } : {}),
          ...(input.album !== undefined ? { album: input.album } : {}),
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
          ...(input.matchIds !== undefined ? { matchIds: input.matchIds } : {}),
        },
        nowMs,
      });

      const inboxRevisionByDeviceKey = new Map<string, string>(propagated.inboxRevisionByDeviceKey);
      if (input.bumpScopes?.length) {
        for (const sc of input.bumpScopes) {
          const key = `${sc.deviceId}:${sc.deviceEpoch}`;
          if (!inboxRevisionByDeviceKey.has(key)) {
            inboxRevisionByDeviceKey.set(key, this.bumpInboxRevision(sc, nowMs));
          }
        }
      }

      this.db.exec('COMMIT');
      return {
        updatedFollowsCount: propagated.updatedFollowsCount,
        updatedSlotsCount: propagated.updatedSlotsCount,
        closedConflictsCount: propagated.closedConflictsCount,
        inboxRevisionByDeviceKey,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  clearHeartEditionPref(datasetId: string, memberId: string, recordingId: string): void {
    this.db
      .prepare('DELETE FROM one_heart_edition_prefs WHERE dataset_id = ? AND member_id = ? AND recording_id = ?')
      .run(datasetId, memberId, recordingId);
  }

  // -------------------------------------------------------------------------
  // Durable Operation Idempotency Receipts (Per Device Scope)
  // -------------------------------------------------------------------------

  getOperationReceipt(scope: OneDeviceScope, operationKey: string): OneOperationReceiptRecord | null {
    const row = this.db
      .prepare(`
        SELECT payload_hash, status_code, response_json, created_at
        FROM one_operation_receipts
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND operation_key = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, operationKey) as
      | { payload_hash: string; status_code: number; response_json: string; created_at: number }
      | undefined;
    if (!row) return null;
    return {
      payloadHash: row.payload_hash,
      statusCode: row.status_code,
      responseJson: row.response_json,
      createdAt: row.created_at,
    };
  }

  saveOperationReceipt(
    scope: OneDeviceScope,
    operationKey: string,
    payloadHash: string,
    statusCode: number,
    responseValue: unknown,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO one_operation_receipts (
          dataset_id, member_id, device_id, device_epoch, operation_key,
          payload_hash, status_code, response_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        scope.datasetId,
        scope.memberId,
        scope.deviceId,
        scope.deviceEpoch,
        operationKey,
        payloadHash,
        statusCode,
        JSON.stringify(responseValue),
        nowMs,
      );
  }

  // -------------------------------------------------------------------------
  // Device-Scoped Inbox, Retentions & Transfer Receipts
  // -------------------------------------------------------------------------

  getInboxRevision(scope: OneDeviceScope): string {
    const row = this.db
      .prepare(`
        SELECT revision FROM one_inbox_revisions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch) as { revision: number } | undefined;
    return String(row?.revision ?? 0);
  }

  bumpInboxRevision(scope: OneDeviceScope, nowMs = Date.now()): string {
    this.db
      .prepare(`
        INSERT INTO one_inbox_revisions (dataset_id, member_id, device_id, device_epoch, revision, updated_at)
        VALUES (?, ?, ?, ?, 1, ?)
        ON CONFLICT(dataset_id, member_id, device_id, device_epoch) DO UPDATE SET
          revision = one_inbox_revisions.revision + 1,
          updated_at = excluded.updated_at
      `)
      .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, nowMs);
    return this.getInboxRevision(scope);
  }

  addRetention(
    scope: OneDeviceScope,
    input: {
      itemId: string;
      recordingId: string | null;
      trackId: string | null;
      versionId: string | null;
      contentRevision: string | null;
      reasonKind: MobileOneRetentionKind;
      reasonRefId: string;
      bumpRevision?: boolean;
      nowMs?: number;
    },
  ): { inboxRevision: string } {
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(`
          INSERT INTO one_inbox_items (
            dataset_id, member_id, device_id, device_epoch, item_id,
            recording_id, track_id, version_id, content_revision, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(dataset_id, member_id, device_id, device_epoch, item_id) DO UPDATE SET
            recording_id = COALESCE(excluded.recording_id, one_inbox_items.recording_id),
            track_id = COALESCE(excluded.track_id, one_inbox_items.track_id),
            version_id = COALESCE(excluded.version_id, one_inbox_items.version_id),
            content_revision = COALESCE(excluded.content_revision, one_inbox_items.content_revision),
            updated_at = excluded.updated_at
        `)
        .run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          input.itemId,
          input.recordingId,
          input.trackId,
          input.versionId,
          input.contentRevision,
          nowMs,
        );

      this.db
        .prepare(`
          INSERT OR IGNORE INTO one_inbox_retentions (
            dataset_id, member_id, device_id, device_epoch, item_id, reason_kind, reason_ref_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          input.itemId,
          input.reasonKind,
          input.reasonRefId,
          nowMs,
        );

      this.db
        .prepare(`
          INSERT OR IGNORE INTO one_transfer_receipts (
            dataset_id, member_id, device_id, device_epoch, item_id,
            track_id, version_id, content_revision, state, received_bytes,
            verified_sha256, device_playable, error_code, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, 0, NULL, ?)
        `)
        .run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          input.itemId,
          input.trackId,
          input.versionId,
          input.contentRevision,
          nowMs,
        );

      const inboxRevision = input.bumpRevision === false
        ? this.getInboxRevision(scope)
        : this.bumpInboxRevision(scope, nowMs);
      this.db.exec('COMMIT');
      return { inboxRevision };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  removeRetention(
    scope: OneDeviceScope,
    input: {
      itemId: string;
      reasonKind: MobileOneRetentionKind;
      reasonRefId?: string;
      nowMs?: number;
    },
  ): { inboxRevision: string; remainingRetentions: MobileOneRetentionReason[]; releasable: boolean } {
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (input.reasonRefId !== undefined) {
        this.db
          .prepare(`
            DELETE FROM one_inbox_retentions
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
              AND item_id = ? AND reason_kind = ? AND reason_ref_id = ?
          `)
          .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.itemId, input.reasonKind, input.reasonRefId);
      } else {
        this.db
          .prepare(`
            DELETE FROM one_inbox_retentions
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
              AND item_id = ? AND reason_kind = ?
          `)
          .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.itemId, input.reasonKind);
      }

      const remainingRows = this.db
        .prepare(`
          SELECT reason_kind, reason_ref_id, created_at
          FROM one_inbox_retentions
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
          ORDER BY created_at ASC, reason_kind ASC, reason_ref_id ASC
        `)
        .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.itemId) as Array<{
          reason_kind: MobileOneRetentionKind;
          reason_ref_id: string;
          created_at: number;
        }>;

      const remainingRetentions: MobileOneRetentionReason[] = remainingRows.map((r) => ({
        kind: r.reason_kind,
        refId: r.reason_ref_id,
        createdAt: r.created_at,
      }));
      const releasable = remainingRetentions.length === 0;
      if (releasable) {
        this.db
          .prepare(`
            DELETE FROM one_inbox_items
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
          `)
          .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.itemId);
      }
      const inboxRevision = this.bumpInboxRevision(scope, nowMs);
      this.db.exec('COMMIT');
      return { inboxRevision, remainingRetentions, releasable };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateReceipt(
    scope: OneDeviceScope,
    input: {
      itemId: string;
      trackId: string;
      versionId: string;
      contentRevision: string;
      state: MobileOneTransferState;
      receivedBytes: number;
      verifiedSha256: string | null;
      devicePlayable: boolean;
      errorCode: string | null;
      nowMs?: number;
    },
  ): { inboxRevision: string; receipt: MobileOneTransferReceipt } {
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const exists = this.db
        .prepare(`
          SELECT 1 FROM one_inbox_items
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
        `)
        .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.itemId);
      if (!exists) {
        throw new OneSyncConflictError('NOT_FOUND', '目标同步收件项不存在或不属于当前设备授权代次。');
      }

      this.db
        .prepare(`
          INSERT INTO one_transfer_receipts (
            dataset_id, member_id, device_id, device_epoch, item_id,
            track_id, version_id, content_revision, state, received_bytes,
            verified_sha256, device_playable, error_code, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(dataset_id, member_id, device_id, device_epoch, item_id) DO UPDATE SET
            track_id = excluded.track_id,
            version_id = excluded.version_id,
            content_revision = excluded.content_revision,
            state = excluded.state,
            received_bytes = excluded.received_bytes,
            verified_sha256 = excluded.verified_sha256,
            device_playable = excluded.device_playable,
            error_code = excluded.error_code,
            updated_at = excluded.updated_at
        `)
        .run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          input.itemId,
          input.trackId,
          input.versionId,
          input.contentRevision,
          input.state,
          input.receivedBytes,
          input.verifiedSha256,
          input.devicePlayable ? 1 : 0,
          input.errorCode,
          nowMs,
        );

      // Receipt progress updates intentionally do NOT bump `inboxRevision` so active
      // `GET /inbox` pagination cursors are never invalidated by in-flight downloads.
      const inboxRevision = this.getInboxRevision(scope);
      this.db.exec('COMMIT');
      return {
        inboxRevision,
        receipt: {
          state: input.state,
          receivedBytes: input.receivedBytes,
          verifiedSha256: input.verifiedSha256,
          devicePlayable: input.devicePlayable,
          errorCode: input.errorCode,
          updatedAt: nowMs,
        },
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getReceipt(scope: OneDeviceScope, itemId: string): MobileOneTransferReceipt | null {
    const row = this.db
      .prepare(`
        SELECT state, received_bytes, verified_sha256, device_playable, error_code, updated_at
        FROM one_transfer_receipts
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, itemId) as
      | {
          state: MobileOneTransferState;
          received_bytes: number;
          verified_sha256: string | null;
          device_playable: number;
          error_code: string | null;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      state: row.state,
      receivedBytes: row.received_bytes,
      verifiedSha256: row.verified_sha256,
      devicePlayable: row.device_playable === 1,
      errorCode: row.error_code,
      updatedAt: row.updated_at,
    };
  }

  listStoredInboxItems(scope: OneDeviceScope): OneStoredInboxItem[] {
    const itemRows = this.db
      .prepare(`
        SELECT item_id, recording_id, track_id, version_id, content_revision, updated_at
        FROM one_inbox_items
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
        ORDER BY updated_at DESC, item_id ASC
      `)
      .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch) as Array<{
        item_id: string;
        recording_id: string | null;
        track_id: string | null;
        version_id: string | null;
        content_revision: string | null;
        updated_at: number;
      }>;

    const retentionStmt = this.db.prepare(`
      SELECT reason_kind, reason_ref_id, created_at
      FROM one_inbox_retentions
      WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
      ORDER BY created_at ASC, reason_kind ASC, reason_ref_id ASC
    `);
    const receiptStmt = this.db.prepare(`
      SELECT state, received_bytes, verified_sha256, device_playable, error_code, updated_at
      FROM one_transfer_receipts
      WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
    `);

    const results: OneStoredInboxItem[] = [];
    for (const row of itemRows) {
      const rets = retentionStmt.all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, row.item_id) as Array<{
        reason_kind: MobileOneRetentionKind;
        reason_ref_id: string;
        created_at: number;
      }>;
      if (rets.length === 0) continue;
      const rec = receiptStmt.get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, row.item_id) as
        | {
            state: MobileOneTransferState;
            received_bytes: number;
            verified_sha256: string | null;
            device_playable: number;
            error_code: string | null;
            updated_at: number;
          }
        | undefined;
      results.push({
        itemId: row.item_id,
        recordingId: row.recording_id,
        trackId: row.track_id,
        versionId: row.version_id,
        contentRevision: row.content_revision,
        updatedAt: row.updated_at,
        retentions: rets.map((r) => ({ kind: r.reason_kind, refId: r.reason_ref_id, createdAt: r.created_at })),
        receipt: rec
          ? {
              state: rec.state,
              receivedBytes: rec.received_bytes,
              verifiedSha256: rec.verified_sha256,
              devicePlayable: rec.device_playable === 1,
              errorCode: rec.error_code,
              updatedAt: rec.updated_at,
            }
          : {
              state: 'queued',
              receivedBytes: 0,
              verifiedSha256: null,
              devicePlayable: false,
              errorCode: null,
              updatedAt: row.updated_at,
            },
      });
    }
    return results;
  }

  /**
   * Called on device revocation / transfer / epoch bump to fence off all data from obsolete epochs.
   * Deliberately preserves `one_member_queues` (member-scoped across all of the member's devices).
   */
  purgeDeviceEpochsUpTo(datasetId: string, deviceId: string, maxObsoleteEpoch: number): void {
    const tempFiles = this.db
      .prepare('SELECT file_path FROM one_relay_temp_uploads WHERE dataset_id = ? AND device_id = ? AND device_epoch <= ?')
      .all(datasetId, deviceId, maxObsoleteEpoch) as Array<{ file_path: string }>;
    const tempPartFiles = this.db
      .prepare('SELECT part_path FROM one_relay_temp_upload_sessions WHERE dataset_id = ? AND device_id = ? AND device_epoch <= ?')
      .all(datasetId, deviceId, maxObsoleteEpoch) as Array<{ part_path: string }>;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of [
        'one_inbox_items',
        'one_transfer_receipts',
        'one_inbox_revisions',
        'one_operation_receipts',
        'one_playlist_follow_slots',
        'one_playlist_follows',
        'one_sync_conflicts',
        'one_queue_staging_sessions',
        'one_queue_staging',
        'one_relay_bookmarks',
        'one_relay_temp_uploads',
        'one_relay_temp_upload_sessions',
      ]) {
        this.db
          .prepare(`DELETE FROM ${table} WHERE dataset_id = ? AND device_id = ? AND device_epoch <= ?`)
          .run(datasetId, deviceId, maxObsoleteEpoch);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    for (const f of tempFiles) {
      try { rmSync(f.file_path, { force: true }); } catch { /* ignore */ }
    }
    for (const f of tempPartFiles) {
      try { rmSync(f.part_path, { force: true }); } catch { /* ignore */ }
    }
  }

  // -------------------------------------------------------------------------
  // Batch 2 & C9: Playlist Follow / Unfollow (`one_playlist_follows` & `one_playlist_follow_slots`)
  // -------------------------------------------------------------------------

  private mapPlaylistFollowRow(row: {
    follow_id: string;
    playlist_id: string;
    playlist_title: string;
    source: MobileOnePlaylistSource;
    device_id: string;
    device_epoch: number;
    follow_revision: number;
    item_count: number;
    resolved_count: number;
    ambiguous_count: number;
    unavailable_count: number;
    unique_inbox_item_count?: number;
    source_revision?: string | null;
    sync_state?: string;
    created_at: number;
    updated_at: number;
  }): MobileOnePlaylistFollowRecord {
    const syncState =
      row.sync_state === 'source_unavailable' || row.sync_state === 'source_stale'
        ? row.sync_state
        : 'synced';
    return {
      followId: row.follow_id,
      playlistId: row.playlist_id,
      playlistTitle: row.playlist_title,
      source: row.source,
      targetDeviceId: row.device_id,
      targetDeviceEpoch: row.device_epoch,
      followRevision: String(row.follow_revision),
      itemCount: row.item_count,
      resolvedCount: row.resolved_count,
      ambiguousCount: row.ambiguous_count,
      unavailableCount: row.unavailable_count,
      uniqueInboxItemCount: row.unique_inbox_item_count ?? row.resolved_count,
      sourceRevision: row.source_revision ?? null,
      syncState,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getPlaylistFollow(scope: OneDeviceScope, playlistId: string): MobileOnePlaylistFollowRecord | null {
    const row = this.db
      .prepare(`
        SELECT follow_id, playlist_id, playlist_title, source, device_id, device_epoch,
               follow_revision, item_count, resolved_count, ambiguous_count, unavailable_count,
               unique_inbox_item_count, source_revision, sync_state, created_at, updated_at
        FROM one_playlist_follows
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId) as Parameters<OneSyncStore['mapPlaylistFollowRow']>[0] | undefined;
    return row ? this.mapPlaylistFollowRow(row) : null;
  }

  markPlaylistFollowSyncState(
    scope: OneDeviceScope,
    playlistId: string,
    syncState: 'synced' | 'source_unavailable' | 'source_stale',
  ): void {
    this.db
      .prepare(`
        UPDATE one_playlist_follows
        SET sync_state = ?
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
      `)
      .run(syncState, scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId);
  }

  /**
   * Atomically replaces the authoritative snapshot of a followed playlist for `scope`:
   * - Diffs `playlist_follow(playlistId)` retentions: adds new items, removes dropped items (deleting from
   *   `one_inbox_items` ONLY when zero retentions from heart / other playlists / manual_send remain).
   * - Preserves ALL existing `one_transfer_receipts` and all other retention sources.
   * - Atomically replaces `one_playlist_follow_slots` preserving exact 0-based order, duplicates,
   *   missing/unavailable items, ambiguous multi-edition entries, and `inboxItemId` mapping.
   * - Rejects stale monotonic `sourceRevision` without overwriting newer state.
   * - Always bumps `inboxRevision` on ANY retention add OR remove (including single delete), and
   *   always bumps `followRevision` on any title, order, duplicate, or membership change.
   */
  replacePlaylistFollowSnapshot(
    scope: OneDeviceScope,
    input: {
      playlistId: string;
      playlistTitle: string;
      source: MobileOnePlaylistSource;
      sourceRevision?: string | null;
      slots: readonly OnePlaylistFollowSlotInput[];
      nowMs?: number;
    },
  ): OneReplacePlaylistFollowResult {
    const nowMs = input.nowMs ?? Date.now();
    const followId = `fl:${input.playlistId}`;
    const normalizedTitle = input.playlistTitle.trim() || input.playlistId;

    const resolvedTargets = new Map<
      string,
      { itemId: string; recordingId: string | null; trackId: string; versionId: string; contentRevision: string }
    >();
    let resolvedCount = 0;
    let ambiguousCount = 0;
    let unavailableCount = 0;

    for (const slot of input.slots) {
      if (slot.status === 'resolved' && slot.inboxItemId && slot.trackId && slot.versionId && slot.contentRevision) {
        resolvedCount += 1;
        if (!resolvedTargets.has(slot.inboxItemId)) {
          resolvedTargets.set(slot.inboxItemId, {
            itemId: slot.inboxItemId,
            recordingId: slot.recordingId,
            trackId: slot.trackId,
            versionId: slot.versionId,
            contentRevision: slot.contentRevision,
          });
        }
      } else if (slot.status === 'ambiguous') {
        ambiguousCount += 1;
      } else {
        unavailableCount += 1;
      }
    }

    const contentFingerprint = computePlaylistFollowContentFingerprint(normalizedTitle, input.source, input.slots);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existingRow = this.db
        .prepare(`
          SELECT follow_id, playlist_id, playlist_title, source, device_id, device_epoch,
                 follow_revision, item_count, resolved_count, ambiguous_count, unavailable_count,
                 unique_inbox_item_count, source_revision, content_fingerprint, sync_state,
                 created_at, updated_at
          FROM one_playlist_follows
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.playlistId) as
        | (Parameters<OneSyncStore['mapPlaylistFollowRow']>[0] & { content_fingerprint: string })
        | undefined;

      // Guard against stale source overwriting newer authoritative playlist snapshot!
      if (existingRow && isMonotonicSourceRevisionStale(existingRow.source_revision, input.sourceRevision)) {
        this.db
          .prepare(`
            UPDATE one_playlist_follows SET sync_state = 'source_stale'
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
          `)
          .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.playlistId);
        const inboxRevision = this.getInboxRevision(scope);
        this.db.exec('COMMIT');
        return {
          follow: this.mapPlaylistFollowRow({ ...existingRow, sync_state: 'source_stale' }),
          inboxRevision,
          addedRetentions: 0,
          alreadyRetainedCount: existingRow.unique_inbox_item_count ?? existingRow.resolved_count,
          removedRetentions: 0,
          removedInboxItems: 0,
          retainedByOtherCount: 0,
          followChanged: false,
          inboxChanged: false,
          staleIgnored: true,
        };
      }

      const oldRetentionRows = this.db
        .prepare(`
          SELECT DISTINCT item_id FROM one_inbox_retentions
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
            AND reason_kind = 'playlist_follow' AND reason_ref_id = ?
        `)
        .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.playlistId) as Array<{ item_id: string }>;
      const oldItemIds = new Set(oldRetentionRows.map((r) => r.item_id));
      const newItemIds = new Set(resolvedTargets.keys());

      const upsertInboxItemStmt = this.db.prepare(`
        INSERT INTO one_inbox_items (
          dataset_id, member_id, device_id, device_epoch, item_id,
          recording_id, track_id, version_id, content_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, member_id, device_id, device_epoch, item_id) DO UPDATE SET
          recording_id = COALESCE(excluded.recording_id, one_inbox_items.recording_id),
          track_id = COALESCE(excluded.track_id, one_inbox_items.track_id),
          version_id = COALESCE(excluded.version_id, one_inbox_items.version_id),
          content_revision = COALESCE(excluded.content_revision, one_inbox_items.content_revision),
          updated_at = excluded.updated_at
      `);
      const insertRetentionStmt = this.db.prepare(`
        INSERT OR IGNORE INTO one_inbox_retentions (
          dataset_id, member_id, device_id, device_epoch, item_id, reason_kind, reason_ref_id, created_at
        ) VALUES (?, ?, ?, ?, ?, 'playlist_follow', ?, ?)
      `);
      const ensureReceiptStmt = this.db.prepare(`
        INSERT OR IGNORE INTO one_transfer_receipts (
          dataset_id, member_id, device_id, device_epoch, item_id,
          track_id, version_id, content_revision, state, received_bytes,
          verified_sha256, device_playable, error_code, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, 0, NULL, ?)
      `);

      let addedRetentions = 0;
      let alreadyRetainedCount = 0;
      for (const target of resolvedTargets.values()) {
        upsertInboxItemStmt.run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          target.itemId,
          target.recordingId,
          target.trackId,
          target.versionId,
          target.contentRevision,
          nowMs,
        );
        insertRetentionStmt.run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          target.itemId,
          input.playlistId,
          nowMs,
        );
        ensureReceiptStmt.run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          target.itemId,
          target.trackId,
          target.versionId,
          target.contentRevision,
          nowMs,
        );
        if (oldItemIds.has(target.itemId)) alreadyRetainedCount += 1;
        else addedRetentions += 1;
      }

      // Remove stale playlist_follow retentions for items no longer in this playlist snapshot
      const deleteRetentionStmt = this.db.prepare(`
        DELETE FROM one_inbox_retentions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
          AND item_id = ? AND reason_kind = 'playlist_follow' AND reason_ref_id = ?
      `);
      const countRemainingStmt = this.db.prepare(`
        SELECT COUNT(*) AS cnt FROM one_inbox_retentions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
      `);
      const deleteInboxItemStmt = this.db.prepare(`
        DELETE FROM one_inbox_items
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
      `);

      let removedRetentions = 0;
      let removedInboxItems = 0;
      let retainedByOtherCount = 0;
      for (const oldItemId of oldItemIds) {
        if (newItemIds.has(oldItemId)) continue;
        deleteRetentionStmt.run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          oldItemId,
          input.playlistId,
        );
        removedRetentions += 1;
        const cnt = (
          countRemainingStmt.get(
            scope.datasetId,
            scope.memberId,
            scope.deviceId,
            scope.deviceEpoch,
            oldItemId,
          ) as { cnt: number }
        ).cnt;
        if (cnt === 0) {
          deleteInboxItemStmt.run(
            scope.datasetId,
            scope.memberId,
            scope.deviceId,
            scope.deviceEpoch,
            oldItemId,
          );
          removedInboxItems += 1;
        } else {
          retainedByOtherCount += 1;
        }
      }

      // Atomically replace ordered & duplicate-preserving slots
      this.db
        .prepare(`
          DELETE FROM one_playlist_follow_slots
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.playlistId);

      const insertSlotStmt = this.db.prepare(`
        INSERT INTO one_playlist_follow_slots (
          dataset_id, member_id, device_id, device_epoch, playlist_id, position,
          slot_status, item_id, recording_id, track_id, version_id, content_revision,
          title, artists_json, album, duration_ms, reason, candidate_count, candidate_track_ids_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < input.slots.length; i += 1) {
        const slot = input.slots[i]!;
        insertSlotStmt.run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          input.playlistId,
          i,
          slot.status,
          slot.inboxItemId,
          slot.recordingId,
          slot.trackId,
          slot.versionId,
          slot.contentRevision,
          slot.title,
          JSON.stringify(slot.artists ?? []),
          slot.album,
          slot.durationMs,
          slot.reason,
          slot.candidateCount ?? 0,
          JSON.stringify(slot.candidateTrackIds ?? []),
        );
      }

      const isNew = !existingRow;
      const followChanged =
        isNew ||
        existingRow.content_fingerprint !== contentFingerprint ||
        addedRetentions > 0 ||
        removedRetentions > 0;
      const nextFollowRevision = isNew
        ? 1
        : followChanged
          ? existingRow.follow_revision + 1
          : existingRow.follow_revision;
      const effectiveSourceRevision =
        input.sourceRevision !== undefined ? input.sourceRevision : (existingRow?.source_revision ?? null);

      this.db
        .prepare(`
          INSERT INTO one_playlist_follows (
            dataset_id, member_id, device_id, device_epoch, playlist_id, follow_id,
            playlist_title, source, follow_revision, item_count, resolved_count,
            ambiguous_count, unavailable_count, unique_inbox_item_count, source_revision,
            content_fingerprint, sync_state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'synced', ?, ?)
          ON CONFLICT(dataset_id, member_id, device_id, device_epoch, playlist_id) DO UPDATE SET
            playlist_title = excluded.playlist_title,
            source = excluded.source,
            follow_revision = excluded.follow_revision,
            item_count = excluded.item_count,
            resolved_count = excluded.resolved_count,
            ambiguous_count = excluded.ambiguous_count,
            unavailable_count = excluded.unavailable_count,
            unique_inbox_item_count = excluded.unique_inbox_item_count,
            source_revision = excluded.source_revision,
            content_fingerprint = excluded.content_fingerprint,
            sync_state = 'synced',
            updated_at = excluded.updated_at
        `)
        .run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          input.playlistId,
          followId,
          normalizedTitle,
          input.source,
          nextFollowRevision,
          input.slots.length,
          resolvedCount,
          ambiguousCount,
          unavailableCount,
          resolvedTargets.size,
          effectiveSourceRevision,
          contentFingerprint,
          existingRow?.created_at ?? nowMs,
          followChanged ? nowMs : (existingRow?.updated_at ?? nowMs),
        );

      const inboxChanged = addedRetentions > 0 || removedRetentions > 0;
      const inboxRevision = inboxChanged
        ? this.bumpInboxRevision(scope, nowMs)
        : this.getInboxRevision(scope);

      const savedRow = this.db
        .prepare(`
          SELECT follow_id, playlist_id, playlist_title, source, device_id, device_epoch,
                 follow_revision, item_count, resolved_count, ambiguous_count, unavailable_count,
                 unique_inbox_item_count, source_revision, sync_state, created_at, updated_at
          FROM one_playlist_follows
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.playlistId) as Parameters<OneSyncStore['mapPlaylistFollowRow']>[0];

      this.db.exec('COMMIT');
      return {
        follow: this.mapPlaylistFollowRow(savedRow),
        inboxRevision,
        addedRetentions,
        alreadyRetainedCount,
        removedRetentions,
        removedInboxItems,
        retainedByOtherCount,
        followChanged,
        inboxChanged,
        staleIgnored: false,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listPlaylistFollowSlotsPage(
    scope: OneDeviceScope,
    playlistId: string,
    page: { offset: number; limit: number },
  ): { follow: MobileOnePlaylistFollowRecord; totalSlots: number; items: MobileOnePlaylistFollowSlotItem[]; hasMore: boolean } | null {
    const follow = this.getPlaylistFollow(scope, playlistId);
    if (!follow) return null;
    const offset = Math.max(0, page.offset);
    const limit = Math.min(Math.max(1, page.limit), MOBILE_ONE_LIMITS.maxPlaylistFollowItemsPageSize);
    const totalRow = this.db
      .prepare(`
        SELECT COUNT(*) AS cnt FROM one_playlist_follow_slots
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId) as { cnt: number };
    const totalSlots = Number(totalRow?.cnt ?? 0);

    const rows = this.db
      .prepare(`
        SELECT s.position, s.slot_status, s.item_id, s.recording_id, s.track_id, s.version_id,
               s.content_revision, s.title, s.artists_json, s.album, s.duration_ms,
               s.reason, s.candidate_count, s.candidate_track_ids_json,
               r.state AS receipt_state
        FROM one_playlist_follow_slots s
        LEFT JOIN one_transfer_receipts r
          ON r.dataset_id = s.dataset_id
         AND r.member_id = s.member_id
         AND r.device_id = s.device_id
         AND r.device_epoch = s.device_epoch
         AND r.item_id = s.item_id
        WHERE s.dataset_id = ? AND s.member_id = ? AND s.device_id = ? AND s.device_epoch = ? AND s.playlist_id = ?
        ORDER BY s.position ASC
        LIMIT ? OFFSET ?
      `)
      .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId, limit, offset) as Array<{
        position: number;
        slot_status: MobileOnePlaylistSlotStatus;
        item_id: string | null;
        recording_id: string | null;
        track_id: string | null;
        version_id: string | null;
        content_revision: string | null;
        title: string | null;
        artists_json: string;
        album: string | null;
        duration_ms: number | null;
        reason: string | null;
        candidate_count: number;
        candidate_track_ids_json: string;
        receipt_state: MobileOneTransferState | null;
      }>;

    const items: MobileOnePlaylistFollowSlotItem[] = rows.map((row) => ({
      position: row.position,
      slotId: `slot:${playlistId}:${row.position}`,
      status: row.slot_status,
      inboxItemId: row.item_id,
      recordingId: row.recording_id,
      trackId: row.track_id,
      versionId: row.version_id,
      contentRevision: row.content_revision,
      title: row.title,
      artists: safeJsonArray(row.artists_json),
      album: row.album,
      durationMs: row.duration_ms,
      reason: row.reason,
      candidateCount: row.candidate_count,
      candidateTrackIds: safeJsonArray(row.candidate_track_ids_json),
      receiptState: row.item_id ? (row.receipt_state ?? 'queued') : null,
    }));

    return {
      follow,
      totalSlots,
      items,
      hasMore: offset + items.length < totalSlots,
    };
  }

  upsertPlaylistFollow(
    scope: OneDeviceScope,
    input: {
      playlistId: string;
      playlistTitle: string;
      source: MobileOnePlaylistSource;
      itemCount: number;
      resolvedCount: number;
      ambiguousCount: number;
      unavailableCount: number;
      nowMs?: number;
    },
  ): MobileOnePlaylistFollowRecord {
    const nowMs = input.nowMs ?? Date.now();
    const followId = `fl:${input.playlistId}`;
    this.db
      .prepare(`
        INSERT INTO one_playlist_follows (
          dataset_id, member_id, device_id, device_epoch, playlist_id, follow_id,
          playlist_title, source, follow_revision, item_count, resolved_count,
          ambiguous_count, unavailable_count, unique_inbox_item_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, member_id, device_id, device_epoch, playlist_id) DO UPDATE SET
          playlist_title = excluded.playlist_title,
          source = excluded.source,
          follow_revision = one_playlist_follows.follow_revision + 1,
          item_count = excluded.item_count,
          resolved_count = excluded.resolved_count,
          ambiguous_count = excluded.ambiguous_count,
          unavailable_count = excluded.unavailable_count,
          unique_inbox_item_count = excluded.unique_inbox_item_count,
          updated_at = excluded.updated_at
      `)
      .run(
        scope.datasetId,
        scope.memberId,
        scope.deviceId,
        scope.deviceEpoch,
        input.playlistId,
        followId,
        input.playlistTitle,
        input.source,
        input.itemCount,
        input.resolvedCount,
        input.ambiguousCount,
        input.unavailableCount,
        input.resolvedCount,
        nowMs,
        nowMs,
      );
    const row = this.db
      .prepare(`
        SELECT follow_id, playlist_id, playlist_title, source, device_id, device_epoch,
               follow_revision, item_count, resolved_count, ambiguous_count, unavailable_count,
               unique_inbox_item_count, source_revision, sync_state, created_at, updated_at
        FROM one_playlist_follows
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.playlistId) as Parameters<OneSyncStore['mapPlaylistFollowRow']>[0];
    return this.mapPlaylistFollowRow(row);
  }

  listPlaylistFollows(
    datasetId: string,
    memberId: string,
    deviceId?: string,
    deviceEpoch?: number,
  ): MobileOnePlaylistFollowRecord[] {
    const rows = (
      deviceId && deviceEpoch !== undefined
        ? this.db
            .prepare(`
              SELECT follow_id, playlist_id, playlist_title, source, device_id, device_epoch,
                     follow_revision, item_count, resolved_count, ambiguous_count, unavailable_count,
                     unique_inbox_item_count, source_revision, sync_state, created_at, updated_at
              FROM one_playlist_follows
              WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
              ORDER BY updated_at DESC, playlist_id ASC
            `)
            .all(datasetId, memberId, deviceId, deviceEpoch)
        : deviceId
          ? this.db
              .prepare(`
                SELECT follow_id, playlist_id, playlist_title, source, device_id, device_epoch,
                       follow_revision, item_count, resolved_count, ambiguous_count, unavailable_count,
                       unique_inbox_item_count, source_revision, sync_state, created_at, updated_at
                FROM one_playlist_follows
                WHERE dataset_id = ? AND member_id = ? AND device_id = ?
                ORDER BY updated_at DESC, playlist_id ASC
              `)
              .all(datasetId, memberId, deviceId)
          : this.db
              .prepare(`
                SELECT follow_id, playlist_id, playlist_title, source, device_id, device_epoch,
                       follow_revision, item_count, resolved_count, ambiguous_count, unavailable_count,
                       unique_inbox_item_count, source_revision, sync_state, created_at, updated_at
                FROM one_playlist_follows
                WHERE dataset_id = ? AND member_id = ?
                ORDER BY updated_at DESC, playlist_id ASC
              `)
              .all(datasetId, memberId)
    ) as Array<Parameters<OneSyncStore['mapPlaylistFollowRow']>[0]>;
    return rows.map((row) => this.mapPlaylistFollowRow(row));
  }

  removePlaylistFollow(
    scope: OneDeviceScope,
    playlistId: string,
    nowMs = Date.now(),
  ): { found: boolean; removedCount: number; retainedByOtherCount: number; inboxRevision: string } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare(`
          SELECT 1 FROM one_playlist_follows
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId);
      const affectedItems = this.db
        .prepare(`
          SELECT DISTINCT item_id FROM one_inbox_retentions
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
            AND reason_kind = 'playlist_follow' AND reason_ref_id = ?
        `)
        .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId) as Array<{ item_id: string }>;

      this.db
        .prepare(`
          DELETE FROM one_playlist_follow_slots
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId);

      this.db
        .prepare(`
          DELETE FROM one_playlist_follows
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId);

      this.db
        .prepare(`
          DELETE FROM one_inbox_retentions
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
            AND reason_kind = 'playlist_follow' AND reason_ref_id = ?
        `)
        .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, playlistId);

      let removedCount = 0;
      let retainedByOtherCount = 0;
      const countRemainingStmt = this.db.prepare(`
        SELECT COUNT(*) AS cnt FROM one_inbox_retentions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
      `);
      const deleteItemStmt = this.db.prepare(`
        DELETE FROM one_inbox_items
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
      `);
      for (const row of affectedItems) {
        const cnt = (countRemainingStmt.get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, row.item_id) as { cnt: number }).cnt;
        if (cnt === 0) {
          deleteItemStmt.run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, row.item_id);
          removedCount += 1;
        } else {
          retainedByOtherCount += 1;
        }
      }
      const inboxRevision = (existing || affectedItems.length > 0)
        ? this.bumpInboxRevision(scope, nowMs)
        : this.getInboxRevision(scope);
      this.db.exec('COMMIT');
      return { found: Boolean(existing) || affectedItems.length > 0, removedCount, retainedByOtherCount, inboxRevision };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Batch 2: Cross-Device Conflict Ledger (`one_sync_conflicts`)
  // -------------------------------------------------------------------------

  recordConflict(
    scope: OneDeviceScope,
    input: {
      kind: MobileOneConflictKind;
      entityId: string;
      summary: string;
      serverState: unknown;
      clientState?: unknown;
      nowMs?: number;
    },
  ): MobileOneConflictRecord {
    const nowMs = input.nowMs ?? Date.now();
    const conflictId = `cf:${randomUUID()}`;
    const serverStateJson = JSON.stringify(input.serverState);
    const clientStateJson = input.clientState !== undefined ? JSON.stringify(input.clientState) : null;
    this.db
      .prepare(`
        INSERT INTO one_sync_conflicts (
          dataset_id, member_id, device_id, device_epoch, conflict_id, kind, status,
          entity_id, summary, server_state_json, client_state_json, resolution, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, NULL, ?, ?)
      `)
      .run(
        scope.datasetId,
        scope.memberId,
        scope.deviceId,
        scope.deviceEpoch,
        conflictId,
        input.kind,
        input.entityId,
        input.summary,
        serverStateJson,
        clientStateJson,
        nowMs,
        nowMs,
      );
    return {
      conflictId,
      kind: input.kind,
      status: 'open',
      entityId: input.entityId,
      summary: input.summary,
      serverStateJson,
      clientStateJson,
      resolution: null,
      deviceId: scope.deviceId,
      deviceEpoch: scope.deviceEpoch,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
  }

  countOpenConflicts(datasetId: string, memberId: string, deviceId?: string): number {
    if (deviceId) {
      const row = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM one_sync_conflicts WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND status = 'open'")
        .get(datasetId, memberId, deviceId) as { cnt: number };
      return row.cnt;
    }
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM one_sync_conflicts WHERE dataset_id = ? AND member_id = ? AND status = 'open'")
      .get(datasetId, memberId) as { cnt: number };
    return row.cnt;
  }

  listConflicts(
    datasetId: string,
    memberId: string,
    options?: { status?: 'open' | 'all'; limit?: number; deviceId?: string },
  ): { openCount: number; items: MobileOneConflictRecord[] } {
    const limit = Math.min(Math.max(1, options?.limit ?? 50), 100);
    const openCount = this.countOpenConflicts(datasetId, memberId, options?.deviceId);
    const whereDevice = options?.deviceId ? ' AND device_id = ?' : '';
    const whereStatus = options?.status === 'all' ? '' : " AND status = 'open'";
    const sql = `
      SELECT conflict_id, kind, status, entity_id, summary, server_state_json, client_state_json,
             resolution, device_id, device_epoch, created_at, updated_at
      FROM one_sync_conflicts
      WHERE dataset_id = ? AND member_id = ?${whereDevice}${whereStatus}
      ORDER BY updated_at DESC, conflict_id ASC
      LIMIT ?
    `;
    const params = options?.deviceId ? [datasetId, memberId, options.deviceId, limit] : [datasetId, memberId, limit];
    const rows = this.db.prepare(sql).all(...params) as Array<{
      conflict_id: string;
      kind: MobileOneConflictKind;
      status: MobileOneConflictStatus;
      entity_id: string;
      summary: string;
      server_state_json: string;
      client_state_json: string | null;
      resolution: MobileOneConflictResolutionAction | null;
      device_id: string;
      device_epoch: number;
      created_at: number;
      updated_at: number;
    }>;
    return {
      openCount,
      items: rows.map((r) => ({
        conflictId: r.conflict_id,
        kind: r.kind,
        status: r.status,
        entityId: r.entity_id,
        summary: r.summary,
        serverStateJson: r.server_state_json,
        clientStateJson: r.client_state_json,
        resolution: r.resolution,
        deviceId: r.device_id,
        deviceEpoch: r.device_epoch,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    };
  }

  getConflict(datasetId: string, memberId: string, conflictId: string): MobileOneConflictRecord | null {
    const row = this.db
      .prepare(`
        SELECT conflict_id, kind, status, entity_id, summary, server_state_json, client_state_json,
               resolution, device_id, device_epoch, created_at, updated_at
        FROM one_sync_conflicts
        WHERE dataset_id = ? AND member_id = ? AND conflict_id = ?
      `)
      .get(datasetId, memberId, conflictId) as
      | {
          conflict_id: string;
          kind: MobileOneConflictKind;
          status: MobileOneConflictStatus;
          entity_id: string;
          summary: string;
          server_state_json: string;
          client_state_json: string | null;
          resolution: MobileOneConflictResolutionAction | null;
          device_id: string;
          device_epoch: number;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      conflictId: row.conflict_id,
      kind: row.kind,
      status: row.status,
      entityId: row.entity_id,
      summary: row.summary,
      serverStateJson: row.server_state_json,
      clientStateJson: row.client_state_json,
      resolution: row.resolution,
      deviceId: row.device_id,
      deviceEpoch: row.device_epoch,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Deduplicated open `edition_selection_required` conflict upsert per
   * `(datasetId, memberId, deviceId, deviceEpoch, playlistId, recordingId)` so duplicate ambiguous
   * positions within the same playlist (or repeated refreshes) produce one clean actionable conflict.
   */
  upsertOpenEditionConflict(
    scope: OneDeviceScope,
    input: {
      playlistId: string;
      playlistTitle: string;
      recordingId: string;
      candidateTrackIds: readonly string[];
      nowMs?: number;
    },
  ): MobileOneConflictRecord {
    const nowMs = input.nowMs ?? Date.now();
    const serverStateJson = JSON.stringify({
      playlistId: input.playlistId,
      recordingId: input.recordingId,
      candidateTrackIds: [...input.candidateTrackIds],
    });
    const summary = `歌单「${input.playlistTitle}」中的录音存在 ${input.candidateTrackIds.length} 个本地版本，等待显式选版。`;
    const openRows = this.db
      .prepare(`
        SELECT conflict_id, kind, status, entity_id, summary, server_state_json, client_state_json, resolution, created_at, updated_at
        FROM one_sync_conflicts
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
          AND kind = 'edition_selection_required' AND status = 'open' AND entity_id = ?
        ORDER BY created_at ASC, conflict_id ASC
      `)
      .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.recordingId) as Array<{
        conflict_id: string;
        kind: MobileOneConflictKind;
        status: MobileOneConflictStatus;
        entity_id: string;
        summary: string;
        server_state_json: string;
        client_state_json: string | null;
        resolution: MobileOneConflictResolutionAction | null;
        created_at: number;
        updated_at: number;
      }>;
    for (const row of openRows) {
      let parsedPlaylistId: string | null = null;
      try {
        const obj = JSON.parse(row.server_state_json) as { playlistId?: unknown };
        if (typeof obj?.playlistId === 'string') parsedPlaylistId = obj.playlistId;
      } catch {
        parsedPlaylistId = null;
      }
      if (parsedPlaylistId === input.playlistId) {
        this.db
          .prepare(`
            UPDATE one_sync_conflicts
            SET summary = ?, server_state_json = ?, updated_at = ?
            WHERE dataset_id = ? AND member_id = ? AND conflict_id = ? AND status = 'open'
          `)
          .run(summary, serverStateJson, nowMs, scope.datasetId, scope.memberId, row.conflict_id);
        return {
          conflictId: row.conflict_id,
          kind: row.kind,
          status: row.status,
          entityId: row.entity_id,
          summary,
          serverStateJson,
          clientStateJson: row.client_state_json,
          resolution: row.resolution,
          deviceId: scope.deviceId,
          deviceEpoch: scope.deviceEpoch,
          createdAt: row.created_at,
          updatedAt: nowMs,
        };
      }
    }
    return this.recordConflict(scope, {
      kind: 'edition_selection_required',
      entityId: input.recordingId,
      summary,
      serverState: {
        playlistId: input.playlistId,
        recordingId: input.recordingId,
        candidateTrackIds: [...input.candidateTrackIds],
      },
      nowMs,
    });
  }

  /**
   * Must be called INSIDE an active `BEGIN IMMEDIATE` transaction!
   * Propagates a newly confirmed recording edition (`recordingId -> track`) to:
   * 1. All `slot_status = 'ambiguous'` slots for `(datasetId, memberId, recordingId)` across
   *    currently followed playlists whose candidate list permits `track` (NEVER touches explicit
   *    `resolved` slots, `unavailable` slots, other members, or unfollowed playlists!).
   * 2. Adds `playlist_follow(playlistId)` retention + `one_inbox_items` + `INSERT OR IGNORE`
   *    `one_transfer_receipts` for each affected playlist, recomputes counts & `content_fingerprint`,
   *    bumps `follow_revision` (preserving `source_revision` and `sync_state`), and bumps
   *    `inboxRevision` for every affected `(device_id, device_epoch)` scope.
   * 3. Closes any remaining sibling `open` `edition_selection_required` conflicts for the same
   *    `(datasetId, memberId, recordingId)` whose candidate list permits `track`.
   */
  private applyRecordingEditionToFollowedPlaylistsInTx(input: {
    datasetId: string;
    memberId: string;
    edition: {
      recordingId: string;
      trackId: string;
      versionId: string;
      contentRevision: string;
      title?: string | null;
      artists?: readonly string[];
      album?: string | null;
      durationMs?: number | null;
      matchIds?: readonly string[];
    };
    excludeConflictId?: string;
    nowMs: number;
  }): {
    updatedFollowsCount: number;
    updatedSlotsCount: number;
    closedConflictsCount: number;
    inboxRevisionByDeviceKey: Map<string, string>;
  } {
    const { datasetId, memberId, edition, nowMs } = input;
    const matchIds =
      edition.matchIds && edition.matchIds.length > 0 ? [...edition.matchIds] : [edition.trackId];
    const resolvedItemId = oneEditionItemId(edition.versionId);

    // 1. Find all ambiguous slots for (datasetId, memberId, recordingId) belonging to live followed playlists
    const candidateSlotRows = this.db
      .prepare(`
        SELECT s.device_id, s.device_epoch, s.playlist_id, s.position, s.title, s.candidate_track_ids_json
        FROM one_playlist_follow_slots s
        JOIN one_playlist_follows f
          ON f.dataset_id = s.dataset_id
         AND f.member_id = s.member_id
         AND f.device_id = s.device_id
         AND f.device_epoch = s.device_epoch
         AND f.playlist_id = s.playlist_id
        WHERE s.dataset_id = ? AND s.member_id = ? AND s.slot_status = 'ambiguous' AND s.recording_id = ?
        ORDER BY s.device_id ASC, s.device_epoch ASC, s.playlist_id ASC, s.position ASC
      `)
      .all(datasetId, memberId, edition.recordingId) as Array<{
        device_id: string;
        device_epoch: number;
        playlist_id: string;
        position: number;
        title: string | null;
        candidate_track_ids_json: string;
      }>;

    const updateSlotStmt = this.db.prepare(`
      UPDATE one_playlist_follow_slots
      SET slot_status = 'resolved',
          item_id = ?,
          track_id = ?,
          version_id = ?,
          content_revision = ?,
          title = COALESCE(?, title),
          artists_json = ?,
          album = COALESCE(?, album),
          duration_ms = COALESCE(?, duration_ms),
          reason = NULL,
          candidate_count = 0,
          candidate_track_ids_json = '[]'
      WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
        AND playlist_id = ? AND position = ? AND slot_status = 'ambiguous'
    `);

    const affectedFollowKeys = new Map<string, { deviceId: string; deviceEpoch: number; playlistId: string }>();
    let updatedSlotsCount = 0;
    const artistsJson = JSON.stringify(edition.artists ? [...edition.artists] : []);

    for (const slot of candidateSlotRows) {
      const slotCandidates = safeJsonArray(slot.candidate_track_ids_json);
      if (!matchesCandidateList(slotCandidates, matchIds)) continue;
      const upd = updateSlotStmt.run(
        resolvedItemId,
        edition.trackId,
        edition.versionId,
        edition.contentRevision,
        edition.title ?? null,
        artistsJson,
        edition.album ?? null,
        edition.durationMs ?? null,
        datasetId,
        memberId,
        slot.device_id,
        slot.device_epoch,
        slot.playlist_id,
        slot.position,
      );
      if (Number(upd.changes ?? 0) === 1) {
        updatedSlotsCount += 1;
        const fKey = `${slot.device_id}:${slot.device_epoch}:${slot.playlist_id}`;
        if (!affectedFollowKeys.has(fKey)) {
          affectedFollowKeys.set(fKey, {
            deviceId: slot.device_id,
            deviceEpoch: slot.device_epoch,
            playlistId: slot.playlist_id,
          });
        }
      }
    }

    const upsertInboxItemStmt = this.db.prepare(`
      INSERT INTO one_inbox_items (
        dataset_id, member_id, device_id, device_epoch, item_id,
        recording_id, track_id, version_id, content_revision, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dataset_id, member_id, device_id, device_epoch, item_id) DO UPDATE SET
        recording_id = COALESCE(excluded.recording_id, one_inbox_items.recording_id),
        track_id = COALESCE(excluded.track_id, one_inbox_items.track_id),
        version_id = COALESCE(excluded.version_id, one_inbox_items.version_id),
        content_revision = COALESCE(excluded.content_revision, one_inbox_items.content_revision),
        updated_at = excluded.updated_at
    `);
    const insertRetentionStmt = this.db.prepare(`
      INSERT OR IGNORE INTO one_inbox_retentions (
        dataset_id, member_id, device_id, device_epoch, item_id, reason_kind, reason_ref_id, created_at
      ) VALUES (?, ?, ?, ?, ?, 'playlist_follow', ?, ?)
    `);
    const ensureReceiptStmt = this.db.prepare(`
      INSERT OR IGNORE INTO one_transfer_receipts (
        dataset_id, member_id, device_id, device_epoch, item_id,
        track_id, version_id, content_revision, state, received_bytes,
        verified_sha256, device_playable, error_code, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, 0, NULL, ?)
    `);

    const inboxRevisionByDeviceKey = new Map<string, string>();
    const bumpedDeviceKeys = new Set<string>();
    let updatedFollowsCount = 0;

    for (const target of affectedFollowKeys.values()) {
      const followMeta = this.db
        .prepare(`
          SELECT playlist_title, source, follow_revision
          FROM one_playlist_follows
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .get(datasetId, memberId, target.deviceId, target.deviceEpoch, target.playlistId) as
        | { playlist_title: string; source: MobileOnePlaylistSource; follow_revision: number }
        | undefined;
      if (!followMeta) continue;

      upsertInboxItemStmt.run(
        datasetId,
        memberId,
        target.deviceId,
        target.deviceEpoch,
        resolvedItemId,
        edition.recordingId,
        edition.trackId,
        edition.versionId,
        edition.contentRevision,
        nowMs,
      );
      insertRetentionStmt.run(
        datasetId,
        memberId,
        target.deviceId,
        target.deviceEpoch,
        resolvedItemId,
        target.playlistId,
        nowMs,
      );
      ensureReceiptStmt.run(
        datasetId,
        memberId,
        target.deviceId,
        target.deviceEpoch,
        resolvedItemId,
        edition.trackId,
        edition.versionId,
        edition.contentRevision,
        nowMs,
      );

      const allSlotRows = this.db
        .prepare(`
          SELECT slot_status, item_id, recording_id, track_id, version_id, content_revision,
                 title, reason, candidate_count
          FROM one_playlist_follow_slots
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
          ORDER BY position ASC
        `)
        .all(datasetId, memberId, target.deviceId, target.deviceEpoch, target.playlistId) as Array<{
          slot_status: MobileOnePlaylistSlotStatus;
          item_id: string | null;
          recording_id: string | null;
          track_id: string | null;
          version_id: string | null;
          content_revision: string | null;
          title: string | null;
          reason: string | null;
          candidate_count: number;
        }>;

      let resolvedCount = 0;
      let ambiguousCount = 0;
      let unavailableCount = 0;
      const uniqueInboxIds = new Set<string>();
      for (const s of allSlotRows) {
        if (s.slot_status === 'resolved' && s.item_id) {
          resolvedCount += 1;
          uniqueInboxIds.add(s.item_id);
        } else if (s.slot_status === 'ambiguous') {
          ambiguousCount += 1;
        } else {
          unavailableCount += 1;
        }
      }

      const nextFingerprint = computePlaylistFollowContentFingerprint(
        followMeta.playlist_title,
        followMeta.source,
        allSlotRows.map((s) => ({
          status: s.slot_status,
          inboxItemId: s.item_id,
          recordingId: s.recording_id,
          trackId: s.track_id,
          versionId: s.version_id,
          contentRevision: s.content_revision,
          title: s.title,
          reason: s.reason,
          candidateCount: s.candidate_count,
        })),
      );

      this.db
        .prepare(`
          UPDATE one_playlist_follows
          SET follow_revision = follow_revision + 1,
              item_count = ?,
              resolved_count = ?,
              ambiguous_count = ?,
              unavailable_count = ?,
              unique_inbox_item_count = ?,
              content_fingerprint = ?,
              updated_at = ?
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND playlist_id = ?
        `)
        .run(
          allSlotRows.length,
          resolvedCount,
          ambiguousCount,
          unavailableCount,
          uniqueInboxIds.size,
          nextFingerprint,
          nowMs,
          datasetId,
          memberId,
          target.deviceId,
          target.deviceEpoch,
          target.playlistId,
        );
      updatedFollowsCount += 1;

      const dKey = `${target.deviceId}:${target.deviceEpoch}`;
      if (!bumpedDeviceKeys.has(dKey)) {
        bumpedDeviceKeys.add(dKey);
        const rev = this.bumpInboxRevision(
          { datasetId, memberId, deviceId: target.deviceId, deviceEpoch: target.deviceEpoch },
          nowMs,
        );
        inboxRevisionByDeviceKey.set(dKey, rev);
      }
    }

    const siblingOpenConflicts = this.db
      .prepare(`
        SELECT conflict_id, server_state_json
        FROM one_sync_conflicts
        WHERE dataset_id = ? AND member_id = ? AND kind = 'edition_selection_required'
          AND status = 'open' AND entity_id = ?
      `)
      .all(datasetId, memberId, edition.recordingId) as Array<{
        conflict_id: string;
        server_state_json: string;
      }>;
    const closeSiblingStmt = this.db.prepare(`
      UPDATE one_sync_conflicts
      SET status = 'resolved', resolution = 'select_edition', updated_at = ?
      WHERE dataset_id = ? AND member_id = ? AND conflict_id = ? AND status = 'open'
    `);
    let closedConflictsCount = 0;
    for (const sib of siblingOpenConflicts) {
      if (input.excludeConflictId && sib.conflict_id === input.excludeConflictId) continue;
      let sibCandidates: string[] = [];
      try {
        const parsed = JSON.parse(sib.server_state_json) as { candidateTrackIds?: unknown };
        if (Array.isArray(parsed?.candidateTrackIds)) {
          sibCandidates = parsed.candidateTrackIds.filter((v): v is string => typeof v === 'string');
        }
      } catch {
        sibCandidates = [];
      }
      if (!matchesCandidateList(sibCandidates, matchIds)) continue;
      const upd = closeSiblingStmt.run(nowMs, datasetId, memberId, sib.conflict_id);
      if (Number(upd.changes ?? 0) === 1) closedConflictsCount += 1;
    }

    return {
      updatedFollowsCount,
      updatedSlotsCount,
      closedConflictsCount,
      inboxRevisionByDeviceKey,
    };
  }

  /**
   * Atomically resolves an OPEN conflict for `(datasetId, memberId)` inside a single SQLite transaction,
   * optionally persisting the selected `one_heart_edition_prefs`, propagating to all matching ambiguous
   * slots in currently followed playlists (and sibling duplicate open conflicts), and bumping `inboxRevision`.
   * Rejects already-resolved/dismissed conflicts (`CONFLICT_ALREADY_RESOLVED`) with zero partial mutation!
   */
  resolveConflictAtomically(input: {
    datasetId: string;
    memberId: string;
    conflictId: string;
    resolution: MobileOneConflictResolutionAction;
    expectedKind?: MobileOneConflictKind;
    editionPref?: {
      recordingId: string;
      trackId: string;
      versionId: string;
      contentRevision: string;
      title?: string | null;
      artists?: readonly string[];
      album?: string | null;
      durationMs?: number | null;
      matchIds?: readonly string[];
    };
    bumpScopes?: readonly OneDeviceScope[];
    nowMs?: number;
  }): {
    conflict: MobileOneConflictRecord;
    inboxRevisionByDeviceKey: Map<string, string>;
    updatedFollowsCount: number;
    updatedSlotsCount: number;
    closedSiblingConflictsCount: number;
  } {
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getConflict(input.datasetId, input.memberId, input.conflictId);
      if (!existing) {
        throw new OneSyncConflictError('CONFLICT_NOT_FOUND', '指定的跨端冲突记录不存在或不属于当前成员。');
      }
      if (existing.status !== 'open') {
        throw new OneSyncConflictError(
          'CONFLICT_ALREADY_RESOLVED',
          '该跨端冲突已结案，不能覆盖已确认的决策。',
          {
            conflictId: existing.conflictId,
            currentStatus: existing.status,
            currentResolution: existing.resolution ?? null,
          },
        );
      }
      if (input.expectedKind !== undefined && existing.kind !== input.expectedKind) {
        throw new OneSyncConflictError(
          'INVALID_REQUEST',
          `冲突类型 ${existing.kind} 不支持当前解决动作 ${input.resolution}。`,
          { conflictKind: existing.kind, resolution: input.resolution },
        );
      }
      const nextStatus: MobileOneConflictStatus = input.resolution === 'dismiss' ? 'dismissed' : 'resolved';
      const upd = this.db
        .prepare(`
          UPDATE one_sync_conflicts
          SET status = ?, resolution = ?, updated_at = ?
          WHERE dataset_id = ? AND member_id = ? AND conflict_id = ? AND status = 'open'
        `)
        .run(nextStatus, input.resolution, nowMs, input.datasetId, input.memberId, input.conflictId);
      if (Number(upd.changes ?? 0) !== 1) {
        throw new OneSyncConflictError('CONFLICT_ALREADY_RESOLVED', '该跨端冲突已被并发结案，不能重复覆盖。', {
          conflictId: existing.conflictId,
        });
      }

      let updatedFollowsCount = 0;
      let updatedSlotsCount = 0;
      let closedSiblingConflictsCount = 0;
      const inboxRevisionByDeviceKey = new Map<string, string>();

      if (input.editionPref) {
        this.db
          .prepare(`
            INSERT INTO one_heart_edition_prefs (
              dataset_id, member_id, recording_id, track_id, version_id, content_revision, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(dataset_id, member_id, recording_id) DO UPDATE SET
              track_id = excluded.track_id,
              version_id = excluded.version_id,
              content_revision = excluded.content_revision,
              updated_at = excluded.updated_at
          `)
          .run(
            input.datasetId,
            input.memberId,
            input.editionPref.recordingId,
            input.editionPref.trackId,
            input.editionPref.versionId,
            input.editionPref.contentRevision,
            nowMs,
          );

        const propagated = this.applyRecordingEditionToFollowedPlaylistsInTx({
          datasetId: input.datasetId,
          memberId: input.memberId,
          edition: input.editionPref,
          excludeConflictId: input.conflictId,
          nowMs,
        });
        updatedFollowsCount = propagated.updatedFollowsCount;
        updatedSlotsCount = propagated.updatedSlotsCount;
        closedSiblingConflictsCount = propagated.closedConflictsCount;
        for (const [k, v] of propagated.inboxRevisionByDeviceKey.entries()) {
          inboxRevisionByDeviceKey.set(k, v);
        }
      }

      if (input.bumpScopes?.length) {
        for (const sc of input.bumpScopes) {
          const key = `${sc.deviceId}:${sc.deviceEpoch}`;
          if (!inboxRevisionByDeviceKey.has(key)) {
            inboxRevisionByDeviceKey.set(key, this.bumpInboxRevision(sc, nowMs));
          }
        }
      }

      this.db.exec('COMMIT');
      return {
        conflict: {
          ...existing,
          status: nextStatus,
          resolution: input.resolution,
          updatedAt: nowMs,
        },
        inboxRevisionByDeviceKey,
        updatedFollowsCount,
        updatedSlotsCount,
        closedSiblingConflictsCount,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  resolveConflict(
    datasetId: string,
    memberId: string,
    conflictId: string,
    resolution: MobileOneConflictResolutionAction,
    nowMs = Date.now(),
  ): MobileOneConflictRecord {
    return this.resolveConflictAtomically({
      datasetId,
      memberId,
      conflictId,
      resolution,
      nowMs,
    }).conflict;
  }

  // -------------------------------------------------------------------------
  // Batch 2: Per-Member Long Shared Queue (>5,000 entries + Fixed Shuffle Rounds)
  // -------------------------------------------------------------------------

  private ensureQueueHeadRow(datasetId: string, memberId: string, nowMs = Date.now()): {
    revisionSeq: number;
    queueRevision: string;
    entriesRevisionSeq: number;
    entriesRevision: string;
    roundId: string;
    shuffleSeed: string;
    shuffleMode: MobileOneQueueShuffleMode;
    repeatMode: MobileOneQueueRepeatMode;
    totalEntries: number;
    currentEntryId: string | null;
    positionMs: number;
    updatedByDeviceId: string | null;
    updatedAt: number;
  } {
    const existing = this.db
      .prepare(`
        SELECT revision_seq, queue_revision, entries_revision_seq, entries_revision,
               round_id, shuffle_seed, shuffle_mode, repeat_mode,
               total_entries, current_entry_id, position_ms, updated_by_device_id, updated_at
        FROM one_member_queues
        WHERE dataset_id = ? AND member_id = ?
      `)
      .get(datasetId, memberId) as
      | {
          revision_seq: number;
          queue_revision: string;
          entries_revision_seq: number;
          entries_revision: string;
          round_id: string;
          shuffle_seed: string;
          shuffle_mode: MobileOneQueueShuffleMode;
          repeat_mode: MobileOneQueueRepeatMode;
          total_entries: number;
          current_entry_id: string | null;
          position_ms: number;
          updated_by_device_id: string | null;
          updated_at: number;
        }
      | undefined;
    if (existing) {
      let entriesRevisionSeq = existing.entries_revision_seq;
      let entriesRevision = existing.entries_revision;
      if (!entriesRevision) {
        entriesRevisionSeq = Math.max(0, existing.revision_seq);
        entriesRevision = `qe:${entriesRevisionSeq}:${createHash('sha256')
          .update(`${datasetId}|${memberId}|${entriesRevisionSeq}|${existing.round_id}|${existing.shuffle_seed}|${existing.shuffle_mode}|${existing.total_entries}`)
          .digest('hex')
          .slice(0, 16)}`;
        this.db
          .prepare('UPDATE one_member_queues SET entries_revision_seq = ?, entries_revision = ? WHERE dataset_id = ? AND member_id = ?')
          .run(entriesRevisionSeq, entriesRevision, datasetId, memberId);
      }
      return {
        revisionSeq: existing.revision_seq,
        queueRevision: existing.queue_revision,
        entriesRevisionSeq,
        entriesRevision,
        roundId: existing.round_id,
        shuffleSeed: existing.shuffle_seed,
        shuffleMode: existing.shuffle_mode,
        repeatMode: existing.repeat_mode,
        totalEntries: existing.total_entries,
        currentEntryId: existing.current_entry_id,
        positionMs: existing.position_ms,
        updatedByDeviceId: existing.updated_by_device_id,
        updatedAt: existing.updated_at,
      };
    }
    const roundId = `rnd:${randomUUID()}`;
    const shuffleSeed = randomBytes(8).toString('hex');
    const queueRevision = `q:0:${createHash('sha256').update(`${datasetId}|${memberId}|0|${roundId}`).digest('hex').slice(0, 16)}`;
    const entriesRevision = `qe:0:${createHash('sha256').update(`${datasetId}|${memberId}|0|${roundId}|${shuffleSeed}|off|0`).digest('hex').slice(0, 16)}`;
    this.db
      .prepare(`
        INSERT OR IGNORE INTO one_member_queues (
          dataset_id, member_id, revision_seq, queue_revision, entries_revision_seq, entries_revision,
          round_id, shuffle_seed, shuffle_mode, repeat_mode, total_entries, current_entry_id, position_ms,
          updated_by_device_id, updated_at
        ) VALUES (?, ?, 0, ?, 0, ?, ?, ?, 'off', 'off', 0, NULL, 0, NULL, ?)
      `)
      .run(datasetId, memberId, queueRevision, entriesRevision, roundId, shuffleSeed, nowMs);
    return {
      revisionSeq: 0,
      queueRevision,
      entriesRevisionSeq: 0,
      entriesRevision,
      roundId,
      shuffleSeed,
      shuffleMode: 'off',
      repeatMode: 'off',
      totalEntries: 0,
      currentEntryId: null,
      positionMs: 0,
      updatedByDeviceId: null,
      updatedAt: nowMs,
    };
  }

  getQueueHead(datasetId: string, memberId: string): MobileOneQueueHead {
    const row = this.ensureQueueHeadRow(datasetId, memberId);
    let currentIndex: number | null = null;
    if (row.currentEntryId) {
      const idxCol = row.shuffleMode === 'round' ? 'round_index' : 'order_index';
      const found = this.db
        .prepare(`SELECT ${idxCol} AS idx FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? AND entry_id = ?`)
        .get(datasetId, memberId, row.currentEntryId) as { idx: number } | undefined;
      currentIndex = found ? found.idx : null;
    }
    return {
      queueRevision: row.queueRevision,
      entriesRevision: row.entriesRevision,
      roundId: row.roundId,
      shuffleSeed: row.shuffleSeed,
      shuffleMode: row.shuffleMode,
      repeatMode: row.repeatMode,
      totalEntries: row.totalEntries,
      currentEntryId: row.currentEntryId,
      currentIndex,
      positionMs: row.positionMs,
      updatedByDeviceId: row.updatedByDeviceId,
      updatedAt: row.updatedAt,
    };
  }

  readQueueWindow(
    datasetId: string,
    memberId: string,
    options?: {
      offset?: number;
      limit?: number;
      aroundEntryId?: string | null;
      windowRadius?: number;
      maxBytes?: number;
    },
  ): {
    head: MobileOneQueueHead;
    startIndex: number;
    endIndex: number;
    byteLength: number;
    entries: MobileOneQueueEntry[];
  } {
    const head = this.getQueueHead(datasetId, memberId);
    const total = head.totalEntries;
    if (total === 0) {
      return { head, startIndex: 0, endIndex: -1, byteLength: 2, entries: [] };
    }
    const idxCol = head.shuffleMode === 'round' ? 'round_index' : 'order_index';
    const maxBytes = Math.min(options?.maxBytes ?? MOBILE_ONE_LIMITS.maxQueuePageBytes, MOBILE_ONE_LIMITS.maxQueuePageBytes);
    const requestedOffset = Math.max(0, options?.offset ?? 0);
    if (!options?.aroundEntryId && requestedOffset >= total) {
      return { head, startIndex: requestedOffset, endIndex: requestedOffset - 1, byteLength: 2, entries: [] };
    }
    let startIndex = Math.min(requestedOffset, total - 1);
    let limit = Math.min(Math.max(1, options?.limit ?? 100), MOBILE_ONE_LIMITS.maxQueueWindowLimit);

    if (options?.aroundEntryId) {
      const found = this.db
        .prepare(`SELECT ${idxCol} AS idx FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? AND entry_id = ?`)
        .get(datasetId, memberId, options.aroundEntryId) as { idx: number } | undefined;
      if (found) {
        const radius = Math.min(Math.max(0, options.windowRadius ?? 25), 100);
        startIndex = Math.max(0, found.idx - radius);
        limit = Math.min(MOBILE_ONE_LIMITS.maxQueueWindowLimit, radius * 2 + 1);
      }
    }

    const rows = this.db
      .prepare(`
        SELECT entry_id, order_index, round_index, source, track_id, version_id, content_revision,
               recording_id, title, artist, album, duration_ms
        FROM one_member_queue_entries
        WHERE dataset_id = ? AND member_id = ? AND ${idxCol} >= ?
        ORDER BY ${idxCol} ASC
        LIMIT ?
      `)
      .all(datasetId, memberId, startIndex, limit) as Array<{
        entry_id: string;
        order_index: number;
        round_index: number;
        source: 'local' | 'netease';
        track_id: string;
        version_id: string;
        content_revision: string;
        recording_id: string | null;
        title: string;
        artist: string;
        album: string;
        duration_ms: number | null;
      }>;

    // Enforce strict byte budget (<= 512 KiB) so mobile responses never breach 2 MiB JSON cap
    const entries: MobileOneQueueEntry[] = [];
    let byteLength = 2; // "[]"
    for (const r of rows) {
      const entry: MobileOneQueueEntry = {
        entryId: r.entry_id,
        orderIndex: r.order_index,
        roundIndex: r.round_index,
        source: r.source,
        trackId: r.track_id,
        versionId: r.version_id,
        contentRevision: r.content_revision,
        recordingId: r.recording_id,
        title: r.title,
        artist: r.artist,
        album: r.album,
        durationMs: r.duration_ms,
      };
      const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
      if (entries.length > 0 && byteLength + entryBytes > maxBytes) break;
      entries.push(entry);
      byteLength += entryBytes;
    }

    const endIndex = entries.length > 0 ? startIndex + entries.length - 1 : startIndex - 1;
    return { head, startIndex, endIndex, byteLength, entries };
  }

  stageQueueReplaceChunk(
    scope: OneDeviceScope,
    input: {
      stage: 'start' | 'append';
      sessionId?: string;
      expectedQueueRevision?: string;
      expectedEntriesRevision?: string;
      entries: readonly MobileOneQueueEntryInput[];
      ttlMs?: number;
      nowMs?: number;
    },
  ): { stagingSessionId: string; stagedCount: number; expiresAt: number } {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs =
      typeof input.ttlMs === 'number' && Number.isSafeInteger(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : MOBILE_ONE_LIMITS.queueStagingTtlMs;
    const sessionId = input.stage === 'start' ? (input.sessionId ?? `qs:${randomUUID()}`) : input.sessionId;
    if (!sessionId) {
      throw new OneSyncConflictError('INVALID_REQUEST', 'append 阶段必须携带 stagingSessionId。');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (input.expectedQueueRevision !== undefined || input.expectedEntriesRevision !== undefined) {
        const head = this.ensureQueueHeadRow(scope.datasetId, scope.memberId, nowMs);
        if (input.expectedQueueRevision !== undefined && head.queueRevision !== input.expectedQueueRevision) {
          throw new OneSyncConflictError(
            'QUEUE_REVISION_CONFLICT',
            '共享队列已被其他终端更新，请重读队列头与窗口后再决策。',
            {
              currentQueueRevision: head.queueRevision,
              currentEntriesRevision: head.entriesRevision,
              currentRoundId: head.roundId,
            },
          );
        }
        if (input.expectedEntriesRevision !== undefined && head.entriesRevision !== input.expectedEntriesRevision) {
          throw new OneSyncConflictError(
            'QUEUE_REVISION_CONFLICT',
            '共享队列曲目列表或顺序已变化，请重读队列头与窗口后再决策。',
            {
              currentQueueRevision: head.queueRevision,
              currentEntriesRevision: head.entriesRevision,
              currentRoundId: head.roundId,
            },
          );
        }
      }

      // Lazily expire ONLY this exact (dataset, member, device, epoch) scope's overdue open sessions.
      // Never touches any other device epoch's valid staging sessions!
      this.db
        .prepare(`
          DELETE FROM one_queue_staging
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
            AND session_id IN (
              SELECT session_id FROM one_queue_staging_sessions
              WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
                AND state = 'open' AND expires_at <= ?
            )
        `)
        .run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          nowMs,
        );
      this.db
        .prepare(`
          UPDATE one_queue_staging_sessions
          SET state = 'expired', updated_at = ?
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
            AND state = 'open' AND expires_at <= ?
        `)
        .run(nowMs, scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, nowMs);

      const sessionRow = this.db
        .prepare(`
          SELECT state, chunk_count, entry_count, expires_at
          FROM one_queue_staging_sessions
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
        `)
        .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId) as
        | { state: 'open' | 'committed' | 'expired'; chunk_count: number; entry_count: number; expires_at: number }
        | undefined;

      if (input.stage === 'start') {
        if (sessionRow) {
          const reason =
            sessionRow.state === 'committed'
              ? 'already_consumed'
              : sessionRow.state === 'expired' || sessionRow.expires_at <= nowMs
                ? 'expired'
                : 'session_already_started';
          throw new OneSyncConflictError(
            'QUEUE_STAGING_INVALID',
            '该队列分片暂存会话已存在、已过期或已消费，请发起新的暂存会话。',
            { reason, stagingSessionId: sessionId },
          );
        }
        if (input.entries.length > MOBILE_ONE_LIMITS.maxQueueEntries) {
          throw new OneSyncConflictError('INVALID_REQUEST', `共享队列上限为 ${MOBILE_ONE_LIMITS.maxQueueEntries} 首。`);
        }
        const expiresAt = nowMs + ttlMs;
        this.db
          .prepare(`
            DELETE FROM one_queue_staging
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
          `)
          .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId);
        this.db
          .prepare(`
            INSERT INTO one_queue_staging_sessions (
              dataset_id, member_id, device_id, device_epoch, session_id,
              state, chunk_count, entry_count, created_at, updated_at, expires_at, consumed_at
            ) VALUES (?, ?, ?, ?, ?, 'open', 1, ?, ?, ?, ?, NULL)
          `)
          .run(
            scope.datasetId,
            scope.memberId,
            scope.deviceId,
            scope.deviceEpoch,
            sessionId,
            input.entries.length,
            nowMs,
            nowMs,
            expiresAt,
          );
        const insertStmt = this.db.prepare(`
          INSERT INTO one_queue_staging (
            dataset_id, member_id, device_id, device_epoch, session_id, seq_index, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (let i = 0; i < input.entries.length; i++) {
          insertStmt.run(
            scope.datasetId,
            scope.memberId,
            scope.deviceId,
            scope.deviceEpoch,
            sessionId,
            i,
            JSON.stringify(input.entries[i]!),
            nowMs,
          );
        }
        this.db.exec('COMMIT');
        return { stagingSessionId: sessionId, stagedCount: input.entries.length, expiresAt };
      }

      // stage === 'append': MUST match an existing open, non-expired, intact session in this exact scope & epoch
      if (!sessionRow) {
        throw new OneSyncConflictError(
          'QUEUE_STAGING_INVALID',
          '队列分片暂存会话不存在或不属于当前设备代次，请从 start 重新上传。',
          { reason: 'not_found_or_epoch_mismatch', stagingSessionId: sessionId },
        );
      }
      if (sessionRow.state === 'committed') {
        throw new OneSyncConflictError(
          'QUEUE_STAGING_INVALID',
          '队列分片暂存会话已消费，无法继续追加分片。',
          { reason: 'already_consumed', stagingSessionId: sessionId },
        );
      }
      if (sessionRow.state === 'expired' || sessionRow.expires_at <= nowMs) {
        throw new OneSyncConflictError(
          'QUEUE_STAGING_INVALID',
          '队列分片暂存会话已过期，请从 start 重新上传。',
          { reason: 'expired', stagingSessionId: sessionId },
        );
      }

      // For small sessions (<= 2,000), perform an exact COUNT(*) + MAX(seq_index) check on every append.
      // For large sessions (> 2,000, up to 250,000), use two O(log N) PK B-tree boundary seeks (separate MIN & MAX
      // single-aggregate queries so SQLite hits the covering PK index directly without scanning all rows), while
      // commit still performs a full row-by-row 0..N-1 continuity check before touching one_member_queue_entries.
      let actualCount = sessionRow.entry_count;
      if (sessionRow.entry_count <= 2_000) {
        const integrityRow = this.db
          .prepare(`
            SELECT COUNT(*) AS cnt, COALESCE(MAX(seq_index), -1) AS mx
            FROM one_queue_staging
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
          `)
          .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId) as { cnt: number; mx: number };
        actualCount = Number(integrityRow?.cnt ?? 0);
        if (actualCount !== sessionRow.entry_count || (actualCount > 0 && integrityRow.mx !== actualCount - 1)) {
          throw new OneSyncConflictError(
            'QUEUE_STAGING_INVALID',
            '队列分片暂存数据不完整或已丢失，请从 start 重新上传。',
            { reason: 'incomplete_chunks', stagingSessionId: sessionId },
          );
        }
      } else {
        const minRow = this.db
          .prepare(`
            SELECT MIN(seq_index) AS mn
            FROM one_queue_staging
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
          `)
          .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId) as { mn: number | null };
        const maxRow = this.db
          .prepare(`
            SELECT MAX(seq_index) AS mx
            FROM one_queue_staging
            WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
          `)
          .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId) as { mx: number | null };
        if (minRow?.mn !== 0 || maxRow?.mx !== sessionRow.entry_count - 1) {
          throw new OneSyncConflictError(
            'QUEUE_STAGING_INVALID',
            '队列分片暂存数据不完整或已丢失，请从 start 重新上传。',
            { reason: 'incomplete_chunks', stagingSessionId: sessionId },
          );
        }
      }

      const nextCount = actualCount + input.entries.length;
      if (nextCount > MOBILE_ONE_LIMITS.maxQueueEntries) {
        throw new OneSyncConflictError('INVALID_REQUEST', `共享队列上限为 ${MOBILE_ONE_LIMITS.maxQueueEntries} 首。`);
      }
      const insertStmt = this.db.prepare(`
        INSERT INTO one_queue_staging (
          dataset_id, member_id, device_id, device_epoch, session_id, seq_index, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (let i = 0; i < input.entries.length; i++) {
        insertStmt.run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          sessionId,
          actualCount + i,
          JSON.stringify(input.entries[i]!),
          nowMs,
        );
      }
      const expiresAt = nowMs + ttlMs;
      this.db
        .prepare(`
          UPDATE one_queue_staging_sessions
          SET chunk_count = chunk_count + 1, entry_count = ?, updated_at = ?, expires_at = ?
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
        `)
        .run(nextCount, nowMs, expiresAt, scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId);
      this.db.exec('COMMIT');
      return { stagingSessionId: sessionId, stagedCount: nextCount, expiresAt };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  mutateQueue(
    scope: OneDeviceScope,
    input: {
      action:
        | 'replace_all'
        | 'append_entries'
        | 'insert_next'
        | 'remove_entries'
        | 'reorder_entry'
        | 'set_cursor'
        | 'set_modes';
      expectedQueueRevision?: string;
      expectedEntriesRevision?: string;
      replaceStage?: 'single' | 'start' | 'append' | 'commit';
      stagingSessionId?: string;
      confirmClear?: boolean;
      expectedTotalEntries?: number;
      entries?: readonly MobileOneQueueEntryInput[];
      removeEntryIds?: readonly string[];
      moveEntryId?: string;
      targetIndex?: number;
      currentEntryId?: string | null;
      positionMs?: number;
      shuffleMode?: MobileOneQueueShuffleMode;
      repeatMode?: MobileOneQueueRepeatMode;
      newRound?: boolean;
      nowMs?: number;
    },
  ): MobileOneQueueHead {
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const head = this.ensureQueueHeadRow(scope.datasetId, scope.memberId, nowMs);
      const queueRevMismatch = input.expectedQueueRevision !== undefined && head.queueRevision !== input.expectedQueueRevision;
      const entriesRevMismatch = input.expectedEntriesRevision !== undefined && head.entriesRevision !== input.expectedEntriesRevision;
      if (queueRevMismatch || entriesRevMismatch) {
        this.db.exec('ROLLBACK');
        const conflict = this.recordConflict(scope, {
          kind: 'queue_revision_conflict',
          entityId: `queue:${scope.memberId}`,
          summary: entriesRevMismatch && !queueRevMismatch
            ? `队列变更(${input.action})曲目顺序修订落后，已拒绝覆盖服务端当前队列。`
            : `队列变更(${input.action})基准修订落后，已拒绝覆盖服务端当前队列。`,
          serverState: {
            queueRevision: head.queueRevision,
            entriesRevision: head.entriesRevision,
            roundId: head.roundId,
            totalEntries: head.totalEntries,
            currentEntryId: head.currentEntryId,
          },
          clientState: {
            action: input.action,
            ...(input.expectedQueueRevision !== undefined ? { expectedQueueRevision: input.expectedQueueRevision } : {}),
            ...(input.expectedEntriesRevision !== undefined ? { expectedEntriesRevision: input.expectedEntriesRevision } : {}),
          },
          nowMs,
        });
        throw new OneSyncConflictError(
          'QUEUE_REVISION_CONFLICT',
          entriesRevMismatch && !queueRevMismatch
            ? '共享队列曲目列表或顺序已变化，请重读队列头与窗口后再决策。'
            : '共享队列已被其他终端更新，请重读队列头与窗口后再决策。',
          {
            currentQueueRevision: head.queueRevision,
            currentEntriesRevision: head.entriesRevision,
            currentRoundId: head.roundId,
            conflictId: conflict.conflictId,
          },
        );
      }

      let nextRoundId = head.roundId;
      let nextShuffleSeed = head.shuffleSeed;
      let nextShuffleMode = head.shuffleMode;
      let nextRepeatMode = head.repeatMode;
      let nextCurrentEntryId = head.currentEntryId;
      let nextPositionMs = head.positionMs;
      let nextTotalEntries = head.totalEntries;
      let entriesChanged = false;

      const rebuildRoundIndices = (seed: string, pinnedEntryId: string | null) => {
        const allIds = this.db
          .prepare('SELECT entry_id FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? ORDER BY order_index ASC')
          .all(scope.datasetId, scope.memberId) as Array<{ entry_id: string }>;
        const pinnedIdx = pinnedEntryId ? allIds.findIndex((r) => r.entry_id === pinnedEntryId) : -1;
        const perm = deterministicShuffleOrder(allIds.length, seed, pinnedIdx >= 0 ? pinnedIdx : null);
        const upd = this.db.prepare('UPDATE one_member_queue_entries SET round_index = ? WHERE dataset_id = ? AND member_id = ? AND entry_id = ?');
        for (let rIdx = 0; rIdx < perm.length; rIdx++) {
          const origIdx = perm[rIdx]!;
          upd.run(rIdx, scope.datasetId, scope.memberId, allIds[origIdx]!.entry_id);
        }
      };

      const renumberSequential = () => {
        const rows = this.db
          .prepare('SELECT entry_id FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? ORDER BY order_index ASC')
          .all(scope.datasetId, scope.memberId) as Array<{ entry_id: string }>;
        const updOrder = this.db.prepare('UPDATE one_member_queue_entries SET order_index = ? WHERE dataset_id = ? AND member_id = ? AND entry_id = ?');
        for (let i = 0; i < rows.length; i++) {
          updOrder.run(i, scope.datasetId, scope.memberId, rows[i]!.entry_id);
        }
        const byRound = this.db
          .prepare('SELECT entry_id FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? ORDER BY round_index ASC')
          .all(scope.datasetId, scope.memberId) as Array<{ entry_id: string }>;
        const updRound = this.db.prepare('UPDATE one_member_queue_entries SET round_index = ? WHERE dataset_id = ? AND member_id = ? AND entry_id = ?');
        for (let i = 0; i < byRound.length; i++) {
          updRound.run(i, scope.datasetId, scope.memberId, byRound[i]!.entry_id);
        }
        return rows.length;
      };

      if (input.action === 'replace_all') {
        if (input.replaceStage === 'commit' && !input.stagingSessionId) {
          throw new OneSyncConflictError(
            'INVALID_REQUEST',
            'replaceStage=commit 必须携带有效的 stagingSessionId，已保留原队列。',
          );
        }
        let finalInputs: MobileOneQueueEntryInput[] = [];
        let consumeSessionId: string | null = null;
        if (input.stagingSessionId) {
          const sessionRow = this.db
            .prepare(`
              SELECT state, entry_count, expires_at
              FROM one_queue_staging_sessions
              WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
            `)
            .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.stagingSessionId) as
            | { state: 'open' | 'committed' | 'expired'; entry_count: number; expires_at: number }
            | undefined;
          if (!sessionRow) {
            throw new OneSyncConflictError(
              'QUEUE_STAGING_INVALID',
              '队列分片暂存会话不存在或不属于当前设备代次，已保留原队列。',
              { reason: 'not_found_or_epoch_mismatch', stagingSessionId: input.stagingSessionId },
            );
          }
          if (sessionRow.state === 'committed') {
            throw new OneSyncConflictError(
              'QUEUE_STAGING_INVALID',
              '该队列分片暂存会话已提交消费，拒绝重复提交并保留原队列。',
              { reason: 'already_consumed', stagingSessionId: input.stagingSessionId },
            );
          }
          if (sessionRow.state === 'expired' || sessionRow.expires_at <= nowMs) {
            throw new OneSyncConflictError(
              'QUEUE_STAGING_INVALID',
              '该队列分片暂存会话已过期，请重新上传分片，已保留原队列。',
              { reason: 'expired', stagingSessionId: input.stagingSessionId },
            );
          }
          const stagedIter = this.db
            .prepare(`
              SELECT seq_index, payload_json FROM one_queue_staging
              WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
              ORDER BY seq_index ASC
            `)
            .iterate(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.stagingSessionId) as IterableIterator<{
              seq_index: number;
              payload_json: string;
            }>;
          let expectedIdx = 0;
          for (const row of stagedIter) {
            if (row.seq_index !== expectedIdx) {
              throw new OneSyncConflictError(
                'QUEUE_STAGING_INVALID',
                '队列暂存分片缺失或不连续，已拒绝提交并保留原队列。',
                {
                  reason: 'incomplete_chunks',
                  stagingSessionId: input.stagingSessionId,
                  expectedStagedCount: sessionRow.entry_count,
                  actualStagedCount: expectedIdx,
                },
              );
            }
            finalInputs.push(JSON.parse(row.payload_json) as MobileOneQueueEntryInput);
            expectedIdx++;
          }
          if (expectedIdx !== sessionRow.entry_count) {
            throw new OneSyncConflictError(
              'QUEUE_STAGING_INVALID',
              '队列暂存分片缺失或不连续，已拒绝提交并保留原队列。',
              {
                reason: 'incomplete_chunks',
                stagingSessionId: input.stagingSessionId,
                expectedStagedCount: sessionRow.entry_count,
                actualStagedCount: expectedIdx,
              },
            );
          }
          if (input.entries?.length) finalInputs.push(...input.entries);
          if (input.confirmClear === true && finalInputs.length > 0) {
            throw new OneSyncConflictError('INVALID_REQUEST', 'confirmClear=true 不能与非空队列条目同时提交。');
          }
          if (finalInputs.length === 0 && input.confirmClear !== true) {
            throw new OneSyncConflictError(
              'QUEUE_STAGING_INVALID',
              '暂存分片结果为空且未声明 confirmClear=true，已拒绝清空原队列。',
              { reason: 'empty_without_clear_intent', stagingSessionId: input.stagingSessionId },
            );
          }
          consumeSessionId = input.stagingSessionId;
        } else {
          if (input.entries === undefined) {
            if (input.confirmClear === true) {
              finalInputs = [];
            } else {
              throw new OneSyncConflictError(
                'INVALID_REQUEST',
                'replace_all 缺少 entries；若确需清空队列请显式传入 confirmClear: true 或 entries: []。',
              );
            }
          } else {
            if (input.confirmClear === true && input.entries.length > 0) {
              throw new OneSyncConflictError('INVALID_REQUEST', 'confirmClear=true 不能与非空 entries 同时提交。');
            }
            if (input.entries.length === 0 && input.confirmClear === false) {
              throw new OneSyncConflictError(
                'QUEUE_STAGING_INVALID',
                '收到空队列但请求已声明 confirmClear=false，已拒绝清空原队列。',
                { reason: 'empty_without_clear_intent' },
              );
            }
            finalInputs = [...input.entries];
          }
        }

        if (input.expectedTotalEntries !== undefined && finalInputs.length !== input.expectedTotalEntries) {
          throw new OneSyncConflictError(
            'QUEUE_STAGING_INVALID',
            '队列提交总条目数与 expectedTotalEntries 不一致，已拒绝覆盖并保留原队列。',
            {
              reason: 'total_entries_mismatch',
              expectedTotalEntries: input.expectedTotalEntries,
              actualTotalEntries: finalInputs.length,
            },
          );
        }
        if (finalInputs.length > MOBILE_ONE_LIMITS.maxQueueEntries) {
          throw new OneSyncConflictError('INVALID_REQUEST', `共享队列上限为 ${MOBILE_ONE_LIMITS.maxQueueEntries} 首。`);
        }

        if (input.shuffleMode !== undefined) nextShuffleMode = input.shuffleMode;
        if (input.repeatMode !== undefined) nextRepeatMode = input.repeatMode;
        nextRoundId = `rnd:${randomUUID()}`;
        nextShuffleSeed = randomBytes(8).toString('hex');

        const entryCount = finalInputs.length;
        const seenIds = new Set<string>();
        const entryIds = new Array<string>(entryCount);
        const requestedCurrentId = input.currentEntryId ?? null;
        let pinnedIdx = -1;
        for (let i = 0; i < entryCount; i++) {
          const e = finalInputs[i]!;
          let eid = e.entryId && !seenIds.has(e.entryId) ? e.entryId : `qe:${randomUUID()}`;
          while (seenIds.has(eid)) eid = `qe:${randomUUID()}`;
          seenIds.add(eid);
          entryIds[i] = eid;
          if (requestedCurrentId !== null && eid === requestedCurrentId) {
            pinnedIdx = i;
          }
        }

        nextCurrentEntryId =
          input.currentEntryId !== undefined
            ? (input.currentEntryId && pinnedIdx >= 0 ? input.currentEntryId : entryIds[0] ?? null)
            : entryIds[0] ?? null;
        nextPositionMs = entryCount === 0 ? 0 : (input.positionMs ?? 0);
        if (pinnedIdx < 0 && nextCurrentEntryId !== null && entryCount > 0) {
          pinnedIdx = 0;
        }

        let roundIndexByOrig: Int32Array | null = null;
        if (nextShuffleMode === 'round') {
          const perm = deterministicShuffleOrder(entryCount, nextShuffleSeed, pinnedIdx >= 0 ? pinnedIdx : null);
          roundIndexByOrig = new Int32Array(entryCount);
          for (let rIdx = 0; rIdx < perm.length; rIdx++) {
            roundIndexByOrig[perm[rIdx]!] = rIdx;
          }
        }

        this.db.prepare('DELETE FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ?').run(scope.datasetId, scope.memberId);
        const ins = this.db.prepare(`
          INSERT INTO one_member_queue_entries (
            dataset_id, member_id, entry_id, order_index, round_index,
            source, track_id, version_id, content_revision, recording_id,
            title, artist, album, duration_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (let i = 0; i < entryCount; i++) {
          const e = finalInputs[i]!;
          ins.run(
            scope.datasetId,
            scope.memberId,
            entryIds[i]!,
            i,
            roundIndexByOrig ? roundIndexByOrig[i]! : i,
            e.source,
            e.trackId,
            e.versionId,
            e.contentRevision,
            e.recordingId ?? null,
            e.title,
            e.artist,
            e.album ?? '',
            e.durationMs ?? null,
          );
        }
        if (consumeSessionId) {
          this.db
            .prepare(`
              DELETE FROM one_queue_staging
              WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
            `)
            .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, consumeSessionId);
          this.db
            .prepare(`
              UPDATE one_queue_staging_sessions
              SET state = 'committed', consumed_at = ?, updated_at = ?
              WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
            `)
            .run(nowMs, nowMs, scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, consumeSessionId);
        }
        nextTotalEntries = entryCount;
        entriesChanged = true;
      } else if (input.action === 'append_entries' || input.action === 'insert_next') {
        const incoming = input.entries ?? [];
        if (head.totalEntries + incoming.length > MOBILE_ONE_LIMITS.maxQueueEntries) {
          throw new OneSyncConflictError('INVALID_REQUEST', `共享队列上限为 ${MOBILE_ONE_LIMITS.maxQueueEntries} 首。`);
        }
        let insertOrderAt = head.totalEntries;
        let insertRoundAt = head.totalEntries;
        if (input.action === 'insert_next' && head.currentEntryId) {
          const cur = this.db
            .prepare('SELECT order_index, round_index FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? AND entry_id = ?')
            .get(scope.datasetId, scope.memberId, head.currentEntryId) as { order_index: number; round_index: number } | undefined;
          if (cur) {
            insertOrderAt = cur.order_index + 1;
            insertRoundAt = cur.round_index + 1;
            this.db
              .prepare('UPDATE one_member_queue_entries SET order_index = order_index + ? WHERE dataset_id = ? AND member_id = ? AND order_index >= ?')
              .run(incoming.length, scope.datasetId, scope.memberId, insertOrderAt);
            this.db
              .prepare('UPDATE one_member_queue_entries SET round_index = round_index + ? WHERE dataset_id = ? AND member_id = ? AND round_index >= ?')
              .run(incoming.length, scope.datasetId, scope.memberId, insertRoundAt);
          }
        }
        const ins = this.db.prepare(`
          INSERT INTO one_member_queue_entries (
            dataset_id, member_id, entry_id, order_index, round_index,
            source, track_id, version_id, content_revision, recording_id,
            title, artist, album, duration_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        let firstInsertedId: string | null = null;
        for (let i = 0; i < incoming.length; i++) {
          const e = incoming[i]!;
          const eid = e.entryId ?? `qe:${randomUUID()}`;
          if (!firstInsertedId) firstInsertedId = eid;
          ins.run(
            scope.datasetId,
            scope.memberId,
            eid,
            insertOrderAt + i,
            insertRoundAt + i,
            e.source,
            e.trackId,
            e.versionId,
            e.contentRevision,
            e.recordingId ?? null,
            e.title,
            e.artist,
            e.album ?? '',
            e.durationMs ?? null,
          );
        }
        nextTotalEntries = head.totalEntries + incoming.length;
        if (incoming.length > 0) entriesChanged = true;
        if (!nextCurrentEntryId && firstInsertedId) nextCurrentEntryId = firstInsertedId;
      } else if (input.action === 'remove_entries') {
        const ids = input.removeEntryIds ?? [];
        const del = this.db.prepare('DELETE FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? AND entry_id = ?');
        let deletedCount = 0;
        for (const eid of ids) {
          const r = del.run(scope.datasetId, scope.memberId, eid);
          deletedCount += Number(r.changes ?? 0);
        }
        if (deletedCount > 0) entriesChanged = true;
        nextTotalEntries = renumberSequential();
        if (nextCurrentEntryId && ids.includes(nextCurrentEntryId)) {
          const idxCol = nextShuffleMode === 'round' ? 'round_index' : 'order_index';
          const first = this.db
            .prepare(`SELECT entry_id FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? ORDER BY ${idxCol} ASC LIMIT 1`)
            .get(scope.datasetId, scope.memberId) as { entry_id: string } | undefined;
          nextCurrentEntryId = first?.entry_id ?? null;
          nextPositionMs = 0;
        }
      } else if (input.action === 'reorder_entry') {
        if (!input.moveEntryId || input.targetIndex === undefined) {
          throw new OneSyncConflictError('INVALID_REQUEST', 'reorder_entry 需要 moveEntryId 与 targetIndex。');
        }
        const idxCol = nextShuffleMode === 'round' ? 'round_index' : 'order_index';
        const cur = this.db
          .prepare(`SELECT ${idxCol} AS idx FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? AND entry_id = ?`)
          .get(scope.datasetId, scope.memberId, input.moveEntryId) as { idx: number } | undefined;
        if (!cur) {
          throw new OneSyncConflictError('NOT_FOUND', '待移动的队列条目不存在。');
        }
        const boundedTarget = Math.max(0, Math.min(input.targetIndex, Math.max(0, head.totalEntries - 1)));
        if (boundedTarget !== cur.idx) {
          if (boundedTarget < cur.idx) {
            this.db
              .prepare(`UPDATE one_member_queue_entries SET ${idxCol} = ${idxCol} + 1 WHERE dataset_id = ? AND member_id = ? AND ${idxCol} >= ? AND ${idxCol} < ?`)
              .run(scope.datasetId, scope.memberId, boundedTarget, cur.idx);
          } else {
            this.db
              .prepare(`UPDATE one_member_queue_entries SET ${idxCol} = ${idxCol} - 1 WHERE dataset_id = ? AND member_id = ? AND ${idxCol} > ? AND ${idxCol} <= ?`)
              .run(scope.datasetId, scope.memberId, cur.idx, boundedTarget);
          }
          this.db
            .prepare(`UPDATE one_member_queue_entries SET ${idxCol} = ? WHERE dataset_id = ? AND member_id = ? AND entry_id = ?`)
            .run(boundedTarget, scope.datasetId, scope.memberId, input.moveEntryId);
          entriesChanged = true;
        }
      } else if (input.action === 'set_cursor') {
        if (input.currentEntryId !== undefined) {
          if (input.currentEntryId !== null) {
            const exists = this.db
              .prepare('SELECT 1 FROM one_member_queue_entries WHERE dataset_id = ? AND member_id = ? AND entry_id = ?')
              .get(scope.datasetId, scope.memberId, input.currentEntryId);
            if (!exists) throw new OneSyncConflictError('NOT_FOUND', '指定的当前队列条目不存在。');
          }
          nextCurrentEntryId = input.currentEntryId;
        }
        if (input.positionMs !== undefined) nextPositionMs = input.positionMs;
      } else if (input.action === 'set_modes') {
        const modeChanged = input.shuffleMode !== undefined && input.shuffleMode !== head.shuffleMode;
        if (input.shuffleMode !== undefined) nextShuffleMode = input.shuffleMode;
        if (input.repeatMode !== undefined) nextRepeatMode = input.repeatMode;
        const roundRebuilt = nextShuffleMode === 'round' && (input.newRound === true || modeChanged);
        if (roundRebuilt) {
          nextRoundId = `rnd:${randomUUID()}`;
          nextShuffleSeed = randomBytes(8).toString('hex');
          rebuildRoundIndices(nextShuffleSeed, nextCurrentEntryId);
        }
        // Toggling shuffle (off <-> round) or generating a new round changes effective playback order,
        // while repeatMode-only changes leave the entry sequence intact!
        if (modeChanged || roundRebuilt) {
          entriesChanged = true;
        }
      }

      const nextSeq = head.revisionSeq + 1;
      const nextEntriesSeq = entriesChanged ? head.entriesRevisionSeq + 1 : head.entriesRevisionSeq;
      const nextEntriesRevision = entriesChanged
        ? `qe:${nextEntriesSeq}:${createHash('sha256')
            .update(`${scope.datasetId}|${scope.memberId}|${nextEntriesSeq}|${nextRoundId}|${nextShuffleSeed}|${nextShuffleMode}|${nextTotalEntries}|${input.action}|${nextSeq}`)
            .digest('hex')
            .slice(0, 16)}`
        : head.entriesRevision;
      const nextQueueRevision = `q:${nextSeq}:${createHash('sha256')
        .update(`${scope.datasetId}|${scope.memberId}|${nextSeq}|${nextEntriesRevision}|${nextRoundId}|${nextTotalEntries}|${nextCurrentEntryId ?? ''}|${nextShuffleMode}|${nextRepeatMode}|${nextPositionMs}`)
        .digest('hex')
        .slice(0, 16)}`;
      this.db
        .prepare(`
          UPDATE one_member_queues
          SET revision_seq = ?, queue_revision = ?, entries_revision_seq = ?, entries_revision = ?,
              round_id = ?, shuffle_seed = ?,
              shuffle_mode = ?, repeat_mode = ?, total_entries = ?, current_entry_id = ?,
              position_ms = ?, updated_by_device_id = ?, updated_at = ?
          WHERE dataset_id = ? AND member_id = ?
        `)
        .run(
          nextSeq,
          nextQueueRevision,
          nextEntriesSeq,
          nextEntriesRevision,
          nextRoundId,
          nextShuffleSeed,
          nextShuffleMode,
          nextRepeatMode,
          nextTotalEntries,
          nextCurrentEntryId,
          nextPositionMs,
          scope.deviceId,
          nowMs,
          scope.datasetId,
          scope.memberId,
        );

      this.db.exec('COMMIT');
      return this.getQueueHead(scope.datasetId, scope.memberId);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Batch 3: Relay Headphone Bookmarks & Temp One-Exclusive Uploads (MO-06)
  // -------------------------------------------------------------------------

  saveRelayBookmark(
    scope: OneDeviceScope,
    input: {
      trackId: string | null;
      versionId: string | null;
      contentRevision: string | null;
      title?: string | null;
      positionMs: number;
      nowMs?: number;
    },
  ): MobileOneHeadphoneBookmark {
    const nowMs = input.nowMs ?? Date.now();
    this.db
      .prepare(`
        INSERT INTO one_relay_bookmarks (
          dataset_id, member_id, device_id, device_epoch,
          track_id, version_id, content_revision, title, position_ms, saved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, member_id, device_id, device_epoch) DO UPDATE SET
          track_id = excluded.track_id,
          version_id = excluded.version_id,
          content_revision = excluded.content_revision,
          title = excluded.title,
          position_ms = excluded.position_ms,
          saved_at = excluded.saved_at
      `)
      .run(
        scope.datasetId,
        scope.memberId,
        scope.deviceId,
        scope.deviceEpoch,
        input.trackId,
        input.versionId,
        input.contentRevision,
        input.title ?? null,
        input.positionMs,
        nowMs,
      );
    return {
      deviceId: scope.deviceId,
      trackId: input.trackId,
      versionId: input.versionId,
      contentRevision: input.contentRevision,
      title: input.title ?? null,
      positionMs: input.positionMs,
      savedAtMs: nowMs,
    };
  }

  getRelayBookmark(scope: OneDeviceScope): MobileOneHeadphoneBookmark | null {
    const row = this.db
      .prepare(`
        SELECT track_id, version_id, content_revision, title, position_ms, saved_at
        FROM one_relay_bookmarks
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch) as
      | {
          track_id: string | null;
          version_id: string | null;
          content_revision: string | null;
          title: string | null;
          position_ms: number;
          saved_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      deviceId: scope.deviceId,
      trackId: row.track_id,
      versionId: row.version_id,
      contentRevision: row.content_revision,
      title: row.title,
      positionMs: row.position_ms,
      savedAtMs: row.saved_at,
    };
  }

  getRelayOutputBinding(datasetId: string): OneRelayOutputBindingRecord | null {
    const row = this.db
      .prepare(`
        SELECT target_id, zone_id, udn, display_name, updated_at
        FROM one_relay_output_bindings
        WHERE dataset_id = ?
      `)
      .get(datasetId) as
      | {
          target_id: string;
          zone_id: string | null;
          udn: string | null;
          display_name: string | null;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      datasetId,
      targetId: row.target_id,
      zoneId: row.zone_id,
      udn: row.udn,
      displayName: row.display_name,
      updatedAtMs: row.updated_at,
    };
  }

  setRelayOutputBinding(
    datasetId: string,
    binding: {
      targetId: string;
      zoneId?: string | null;
      udn?: string | null;
      displayName?: string | null;
    } | null,
    nowMs = Date.now(),
  ): OneRelayOutputBindingRecord | null {
    if (!binding) {
      this.db.prepare('DELETE FROM one_relay_output_bindings WHERE dataset_id = ?').run(datasetId);
      return null;
    }
    const targetId = binding.targetId.trim();
    if (!targetId) {
      throw new OneSyncConflictError('INVALID_REQUEST', '绑定家用 N200 输出目标必须提供稳定的 targetId。');
    }
    const zoneId = binding.zoneId?.trim() || null;
    const udn = binding.udn?.trim() || null;
    const displayName = binding.displayName?.trim() || null;
    this.db
      .prepare(`
        INSERT INTO one_relay_output_bindings (dataset_id, target_id, zone_id, udn, display_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id) DO UPDATE SET
          target_id = excluded.target_id,
          zone_id = excluded.zone_id,
          udn = excluded.udn,
          display_name = excluded.display_name,
          updated_at = excluded.updated_at
      `)
      .run(datasetId, targetId, zoneId, udn, displayName, nowMs);
    return {
      datasetId,
      targetId,
      zoneId,
      udn,
      displayName,
      updatedAtMs: nowMs,
    };
  }

  saveTempUpload(
    scope: OneDeviceScope,
    input: {
      title: string;
      artists: readonly string[];
      album: string;
      container: MobileOneOriginalFormat;
      durationMs: number | null;
      sha256: string;
      bytes: Buffer;
      ttlMs?: number;
      nowMs?: number;
    },
  ): OneTempUploadRecord {
    const nowMs = input.nowMs ?? Date.now();
    this.purgeExpiredTempUploads(nowMs);
    const uploadId = `tu:${randomUUID()}`;
    const tempDir = path.join(path.dirname(this.filePath), 'one-relay-temp');
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    const safeName = `${uploadId.replace(/[^A-Za-z0-9_-]/gu, '_')}.${input.container}`;
    const absPath = path.join(tempDir, safeName);
    writeFileSync(absPath, input.bytes, { mode: 0o600 });
    const expiresAtMs = nowMs + (input.ttlMs ?? 30 * 60_000);
    this.db
      .prepare(`
        INSERT INTO one_relay_temp_uploads (
          dataset_id, member_id, device_id, device_epoch, upload_id,
          title, artists_json, album, container, duration_ms, sha256, byte_size, file_path, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        scope.datasetId,
        scope.memberId,
        scope.deviceId,
        scope.deviceEpoch,
        uploadId,
        input.title,
        JSON.stringify([...input.artists]),
        input.album,
        input.container,
        input.durationMs,
        input.sha256,
        input.bytes.byteLength,
        absPath,
        nowMs,
        expiresAtMs,
      );
    return {
      uploadId,
      datasetId: scope.datasetId,
      memberId: scope.memberId,
      deviceId: scope.deviceId,
      deviceEpoch: scope.deviceEpoch,
      title: input.title,
      artists: [...input.artists],
      album: input.album,
      container: input.container,
      durationMs: input.durationMs,
      sha256: input.sha256,
      byteSize: input.bytes.byteLength,
      filePath: absPath,
      createdAtMs: nowMs,
      expiresAtMs,
    };
  }

  getTempUpload(scope: OneDeviceScope, uploadId: string, nowMs = Date.now()): OneTempUploadRecord | null {
    this.purgeExpiredTempUploads(nowMs);
    const row = this.db
      .prepare(`
        SELECT upload_id, title, artists_json, album, container, duration_ms, sha256, byte_size, file_path, created_at, expires_at
        FROM one_relay_temp_uploads
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND upload_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, uploadId) as
      | {
          upload_id: string;
          title: string;
          artists_json: string;
          album: string;
          container: MobileOneOriginalFormat;
          duration_ms: number | null;
          sha256: string;
          byte_size: number;
          file_path: string;
          created_at: number;
          expires_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      uploadId: row.upload_id,
      datasetId: scope.datasetId,
      memberId: scope.memberId,
      deviceId: scope.deviceId,
      deviceEpoch: scope.deviceEpoch,
      title: row.title,
      artists: JSON.parse(row.artists_json) as string[],
      album: row.album,
      container: row.container,
      durationMs: row.duration_ms,
      sha256: row.sha256,
      byteSize: row.byte_size,
      filePath: row.file_path,
      createdAtMs: row.created_at,
      expiresAtMs: row.expires_at,
    };
  }

  deleteTempUpload(scope: OneDeviceScope, uploadId: string): boolean {
    const row = this.db
      .prepare(`
        SELECT file_path FROM one_relay_temp_uploads
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND upload_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, uploadId) as { file_path: string } | undefined;
    if (!row) return false;
    this.db
      .prepare(`
        DELETE FROM one_relay_temp_uploads
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND upload_id = ?
      `)
      .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, uploadId);
    try { rmSync(row.file_path, { force: true }); } catch { /* ignore */ }
    return true;
  }

  purgeExpiredTempUploads(nowMs = Date.now()): void {
    const expired = this.db
      .prepare('SELECT file_path FROM one_relay_temp_uploads WHERE expires_at <= ?')
      .all(nowMs) as Array<{ file_path: string }>;
    if (expired.length > 0) {
      this.db.prepare('DELETE FROM one_relay_temp_uploads WHERE expires_at <= ?').run(nowMs);
      for (const f of expired) {
        try { rmSync(f.file_path, { force: true }); } catch { /* ignore */ }
      }
    }
    const expiredSessions = this.db
      .prepare("SELECT part_path FROM one_relay_temp_upload_sessions WHERE expires_at <= ? AND state != 'committed'")
      .all(nowMs) as Array<{ part_path: string }>;
    if (expiredSessions.length > 0) {
      this.db
        .prepare("DELETE FROM one_relay_temp_upload_sessions WHERE expires_at <= ? AND state != 'committed'")
        .run(nowMs);
      for (const s of expiredSessions) {
        try { rmSync(s.part_path, { force: true }); } catch { /* ignore */ }
      }
    }
  }

  createTempUploadSession(
    scope: OneDeviceScope,
    input: {
      title: string;
      artists: readonly string[];
      album: string;
      container: MobileOneOriginalFormat;
      durationMs: number | null;
      sha256: string;
      byteSize: number;
      ttlMs?: number;
      nowMs?: number;
    },
  ): {
    sessionId: string;
    container: MobileOneOriginalFormat;
    sha256: string;
    byteSize: number;
    receivedBytes: number;
    expiresAtMs: number;
  } {
    const nowMs = input.nowMs ?? Date.now();
    this.purgeExpiredTempUploads(nowMs);
    if (input.byteSize <= 0 || input.byteSize > MOBILE_ONE_LIMITS.maxRelayTempUploadStreamBytes) {
      throw new OneSyncConflictError(
        'INVALID_REQUEST',
        `流式分片临时音频上限为 ${MOBILE_ONE_LIMITS.maxRelayTempUploadStreamBytes} 字节。`,
      );
    }
    const sessionId = `tus:${randomUUID()}`;
    const stagingDir = path.join(path.dirname(this.filePath), 'one-relay-temp', 'staging');
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const safeName = `${sessionId.replace(/[^A-Za-z0-9_-]/gu, '_')}.${input.container}.part`;
    const partPath = path.join(stagingDir, safeName);
    writeFileSync(partPath, Buffer.alloc(0), { mode: 0o600 });
    const ttlMs = input.ttlMs ?? MOBILE_ONE_LIMITS.relayTempUploadTtlMs;
    const expiresAtMs = nowMs + ttlMs;
    const normalizedSha = input.sha256.toLowerCase();
    this.db
      .prepare(`
        INSERT INTO one_relay_temp_upload_sessions (
          dataset_id, member_id, device_id, device_epoch, session_id,
          title, artists_json, album, container, duration_ms, sha256, byte_size,
          received_bytes, part_path, state, upload_id, created_at, updated_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'open', NULL, ?, ?, ?)
      `)
      .run(
        scope.datasetId,
        scope.memberId,
        scope.deviceId,
        scope.deviceEpoch,
        sessionId,
        input.title,
        JSON.stringify([...input.artists]),
        input.album,
        input.container,
        input.durationMs,
        normalizedSha,
        input.byteSize,
        partPath,
        nowMs,
        nowMs,
        expiresAtMs,
      );
    return {
      sessionId,
      container: input.container,
      sha256: normalizedSha,
      byteSize: input.byteSize,
      receivedBytes: 0,
      expiresAtMs,
    };
  }

  appendTempUploadChunk(
    scope: OneDeviceScope,
    input: {
      sessionId: string;
      offset: number;
      chunk: Buffer;
      expectedChunkSha256?: string;
      ttlMs?: number;
      nowMs?: number;
    },
  ): {
    sessionId: string;
    receivedBytes: number;
    byteSize: number;
    remainingBytes: number;
    expiresAtMs: number;
  } {
    const nowMs = input.nowMs ?? Date.now();
    this.purgeExpiredTempUploads(nowMs);
    if (input.chunk.byteLength === 0 || input.chunk.byteLength > MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes) {
      throw new OneSyncConflictError(
        'INVALID_REQUEST',
        `单个音频分片必须在 1..${MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes} 字节之间。`,
      );
    }
    if (input.expectedChunkSha256) {
      const actualChunkSha = createHash('sha256').update(input.chunk).digest('hex');
      if (actualChunkSha !== input.expectedChunkSha256.toLowerCase()) {
        throw new OneSyncConflictError('RECEIPT_VERIFICATION_FAILED', '音频分片 SHA-256 校验失败。');
      }
    }

    const row = this.db
      .prepare(`
        SELECT byte_size, received_bytes, part_path, state, expires_at
        FROM one_relay_temp_upload_sessions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, input.sessionId) as
      | {
          byte_size: number;
          received_bytes: number;
          part_path: string;
          state: string;
          expires_at: number;
        }
      | undefined;
    if (!row || row.state !== 'open' || row.expires_at <= nowMs || !existsSync(row.part_path)) {
      throw new OneSyncConflictError(
        'RELAY_UPLOAD_SESSION_INVALID',
        '临时上传会话不存在、已过期、已提交或不属于当前设备代次。',
        { sessionId: input.sessionId },
      );
    }
    if (input.offset !== row.received_bytes) {
      throw new OneSyncConflictError(
        'RELAY_UPLOAD_OFFSET_MISMATCH',
        '音频分片偏移量与服务端已接收进度不一致，请按 expectedOffset 续传。',
        {
          sessionId: input.sessionId,
          expectedOffset: row.received_bytes,
          actualOffset: input.offset,
        },
      );
    }
    const nextReceived = row.received_bytes + input.chunk.byteLength;
    if (nextReceived > row.byte_size) {
      throw new OneSyncConflictError(
        'INVALID_REQUEST',
        '分片累计字节数超出临时上传会话声明的总大小。',
        { expectedByteSize: row.byte_size, attemptedBytes: nextReceived },
      );
    }

    const fd = openSync(row.part_path, 'r+');
    try {
      let written = 0;
      while (written < input.chunk.byteLength) {
        const n = writeSync(fd, input.chunk, written, input.chunk.byteLength - written, input.offset + written);
        if (n <= 0) throw new Error('short write');
        written += n;
      }
    } finally {
      closeSync(fd);
    }

    const nextExpiresAt = nowMs + (input.ttlMs ?? MOBILE_ONE_LIMITS.relayTempUploadTtlMs);
    this.db
      .prepare(`
        UPDATE one_relay_temp_upload_sessions
        SET received_bytes = ?, updated_at = ?, expires_at = ?
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ? AND state = 'open'
      `)
      .run(
        nextReceived,
        nowMs,
        nextExpiresAt,
        scope.datasetId,
        scope.memberId,
        scope.deviceId,
        scope.deviceEpoch,
        input.sessionId,
      );

    return {
      sessionId: input.sessionId,
      receivedBytes: nextReceived,
      byteSize: row.byte_size,
      remainingBytes: row.byte_size - nextReceived,
      expiresAtMs: nextExpiresAt,
    };
  }

  async commitTempUploadSession(
    scope: OneDeviceScope,
    sessionId: string,
    options?: { ttlMs?: number; nowMs?: number },
  ): Promise<OneTempUploadRecord> {
    const nowMs = options?.nowMs ?? Date.now();
    this.purgeExpiredTempUploads(nowMs);
    const row = this.db
      .prepare(`
        SELECT title, artists_json, album, container, duration_ms, sha256, byte_size,
               received_bytes, part_path, state, expires_at
        FROM one_relay_temp_upload_sessions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId) as
      | {
          title: string;
          artists_json: string;
          album: string;
          container: MobileOneOriginalFormat;
          duration_ms: number | null;
          sha256: string;
          byte_size: number;
          received_bytes: number;
          part_path: string;
          state: string;
          expires_at: number;
        }
      | undefined;
    if (!row || row.state !== 'open' || row.expires_at <= nowMs || !existsSync(row.part_path)) {
      throw new OneSyncConflictError(
        'RELAY_UPLOAD_SESSION_INVALID',
        '临时上传会话不存在、已过期、已提交或不属于当前设备代次。',
        { sessionId },
      );
    }
    if (row.received_bytes !== row.byte_size) {
      throw new OneSyncConflictError(
        'RELAY_UPLOAD_INCOMPLETE',
        '临时音频分片尚未传完，无法提交。',
        { sessionId, receivedBytes: row.received_bytes, expectedByteSize: row.byte_size },
      );
    }
    const st = statSync(row.part_path);
    if (!st.isFile() || st.size !== row.byte_size) {
      throw new OneSyncConflictError(
        'RELAY_UPLOAD_INCOMPLETE',
        '磁盘暂存文件长度与声明字节数不一致，已拒绝提交。',
        { sessionId, receivedBytes: st.size, expectedByteSize: row.byte_size },
      );
    }

    // Stream SHA-256 directly from disk (never loads 256 MiB lossless files into JS heap!)
    const actualSha = await new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      const rs = createReadStream(row.part_path);
      rs.on('data', (chunk) => hash.update(chunk));
      rs.on('error', reject);
      rs.on('end', () => resolve(hash.digest('hex')));
    });
    if (actualSha !== row.sha256.toLowerCase()) {
      try { rmSync(row.part_path, { force: true }); } catch { /* ignore */ }
      this.db
        .prepare(`
          UPDATE one_relay_temp_upload_sessions
          SET state = 'aborted', updated_at = ?
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
        `)
        .run(nowMs, scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId);
      throw new OneSyncConflictError('RECEIPT_VERIFICATION_FAILED', '完整临时音频 SHA-256 校验失败，已销毁暂存文件。');
    }

    const uploadId = `tu:${randomUUID()}`;
    const tempDir = path.join(path.dirname(this.filePath), 'one-relay-temp');
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    const finalPath = path.join(tempDir, `${uploadId.replace(/[^A-Za-z0-9_-]/gu, '_')}.${row.container}`);
    const expiresAtMs = nowMs + (options?.ttlMs ?? MOBILE_ONE_LIMITS.relayTempUploadTtlMs);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const recheck = this.db
        .prepare(`
          SELECT state FROM one_relay_temp_upload_sessions
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
        `)
        .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId) as { state: string } | undefined;
      if (!recheck || recheck.state !== 'open') {
        throw new OneSyncConflictError('RELAY_UPLOAD_SESSION_INVALID', '临时上传会话已被并发消费或失效。', { sessionId });
      }
      renameSync(row.part_path, finalPath);
      this.db
        .prepare(`
          INSERT INTO one_relay_temp_uploads (
            dataset_id, member_id, device_id, device_epoch, upload_id,
            title, artists_json, album, container, duration_ms, sha256, byte_size, file_path, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          scope.datasetId,
          scope.memberId,
          scope.deviceId,
          scope.deviceEpoch,
          uploadId,
          row.title,
          row.artists_json,
          row.album,
          row.container,
          row.duration_ms,
          actualSha,
          row.byte_size,
          finalPath,
          nowMs,
          expiresAtMs,
        );
      this.db
        .prepare(`
          UPDATE one_relay_temp_upload_sessions
          SET state = 'committed', upload_id = ?, updated_at = ?
          WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
        `)
        .run(uploadId, nowMs, scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId);
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }

    return {
      uploadId,
      datasetId: scope.datasetId,
      memberId: scope.memberId,
      deviceId: scope.deviceId,
      deviceEpoch: scope.deviceEpoch,
      title: row.title,
      artists: JSON.parse(row.artists_json) as string[],
      album: row.album,
      container: row.container,
      durationMs: row.duration_ms,
      sha256: actualSha,
      byteSize: row.byte_size,
      filePath: finalPath,
      createdAtMs: nowMs,
      expiresAtMs,
    };
  }

  abortTempUploadSession(scope: OneDeviceScope, sessionId: string): boolean {
    const row = this.db
      .prepare(`
        SELECT part_path, state FROM one_relay_temp_upload_sessions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId) as
      | { part_path: string; state: string }
      | undefined;
    if (!row || row.state === 'committed') return false;
    this.db
      .prepare(`
        DELETE FROM one_relay_temp_upload_sessions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND session_id = ?
      `)
      .run(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, sessionId);
    try { rmSync(row.part_path, { force: true }); } catch { /* ignore */ }
    return true;
  }

  // -------------------------------------------------------------------------
  // Batch 3: Per-Member Tape Session & Daily Box History (MO-09)
  // -------------------------------------------------------------------------

  upsertTapeSession(
    datasetId: string,
    memberId: string,
    input: {
      sessionId?: string;
      kind: MobileOneTapeSessionKind;
      title: string;
      dateKey?: string | null;
      listenedAtMs: number;
      tapeLengthMinutes?: number | null;
      preferredCollection?: MobileOneCollectionTapePreference | null;
      shellStyle?: string | null;
      coverDesignId?: string | null;
      savedPlaylistId?: string | null;
      lastPlayedTrackId?: string | null;
      lastPositionMs?: number;
      expectedRevision?: string;
      tracks: readonly MobileOneTapeSessionTrack[];
      nowMs?: number;
    },
  ): MobileOneTapeSessionRecord {
    const nowMs = input.nowMs ?? Date.now();
    const sessionId = input.sessionId ?? `ts:${randomUUID()}`;
    const existing = this.db
      .prepare(`
        SELECT revision_seq, revision, created_at, saved_playlist_id, preferred_collection_json FROM one_tape_sessions
        WHERE dataset_id = ? AND member_id = ? AND session_id = ?
      `)
      .get(datasetId, memberId, sessionId) as
      | {
          revision_seq: number;
          revision: string;
          created_at: number;
          saved_playlist_id: string | null;
          preferred_collection_json: string | null;
        }
      | undefined;

    if (input.expectedRevision !== undefined) {
      if (!existing || existing.revision !== input.expectedRevision) {
        throw new OneSyncConflictError('TAPE_SESSION_CONFLICT', '磁带会话修订已变化，请刷新后再更新。', {
          currentRevision: existing?.revision ?? null,
        });
      }
    }

    const nextSeq = existing ? existing.revision_seq + 1 : 1;
    const tracksJson = JSON.stringify(input.tracks);
    // Preserve linked savedPlaylistId when caller omits it on a history-only refresh!
    const resolvedSavedPlaylistId =
      input.savedPlaylistId !== undefined ? input.savedPlaylistId : (existing?.saved_playlist_id ?? null);
    const resolvedPreferredCollection =
      input.preferredCollection !== undefined
        ? input.preferredCollection
        : existing?.preferred_collection_json
          ? (JSON.parse(existing.preferred_collection_json) as MobileOneCollectionTapePreference)
          : null;
    const nextRev = `tsr:${nextSeq}:${createHash('sha256')
      .update(`${datasetId}|${memberId}|${sessionId}|${nextSeq}|${input.title}|${input.listenedAtMs}|${tracksJson}`)
      .digest('hex')
      .slice(0, 12)}`;
    const createdAt = existing?.created_at ?? nowMs;

    this.db
      .prepare(`
        INSERT INTO one_tape_sessions (
          dataset_id, member_id, session_id, kind, title, date_key, listened_at,
          tape_length_minutes, preferred_collection_json, shell_style, cover_design_id, saved_playlist_id,
          last_played_track_id, last_position_ms, revision_seq, revision, tracks_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, member_id, session_id) DO UPDATE SET
          kind = excluded.kind,
          title = excluded.title,
          date_key = excluded.date_key,
          listened_at = excluded.listened_at,
          tape_length_minutes = excluded.tape_length_minutes,
          preferred_collection_json = excluded.preferred_collection_json,
          shell_style = excluded.shell_style,
          cover_design_id = excluded.cover_design_id,
          saved_playlist_id = excluded.saved_playlist_id,
          last_played_track_id = excluded.last_played_track_id,
          last_position_ms = excluded.last_position_ms,
          revision_seq = excluded.revision_seq,
          revision = excluded.revision,
          tracks_json = excluded.tracks_json,
          updated_at = excluded.updated_at
      `)
      .run(
        datasetId,
        memberId,
        sessionId,
        input.kind,
        input.title,
        input.dateKey ?? null,
        input.listenedAtMs,
        input.tapeLengthMinutes ?? null,
        resolvedPreferredCollection ? JSON.stringify(resolvedPreferredCollection) : null,
        input.shellStyle ?? null,
        input.coverDesignId ?? null,
        resolvedSavedPlaylistId,
        input.lastPlayedTrackId ?? null,
        input.lastPositionMs ?? 0,
        nextSeq,
        nextRev,
        tracksJson,
        createdAt,
        nowMs,
      );

    return {
      sessionId,
      kind: input.kind,
      title: input.title,
      dateKey: input.dateKey ?? null,
      listenedAtMs: input.listenedAtMs,
      tapeLengthMinutes: input.tapeLengthMinutes ?? null,
      ...(resolvedPreferredCollection !== null ? { preferredCollection: resolvedPreferredCollection } : {}),
      shellStyle: input.shellStyle ?? null,
      coverDesignId: input.coverDesignId ?? null,
      savedPlaylistId: resolvedSavedPlaylistId,
      lastPlayedTrackId: input.lastPlayedTrackId ?? null,
      lastPositionMs: input.lastPositionMs ?? 0,
      revision: nextRev,
      tracks: [...input.tracks],
      createdAtMs: createdAt,
      updatedAtMs: nowMs,
    };
  }

  listTapeSessions(
    datasetId: string,
    memberId: string,
    options?: { kind?: MobileOneTapeSessionKind; dateKey?: string; offset?: number; limit?: number },
  ): { total: number; items: MobileOneTapeSessionRecord[]; hasMore: boolean } {
    const clauses = ['dataset_id = ?', 'member_id = ?'];
    const params: Array<string | number> = [datasetId, memberId];
    if (options?.kind) {
      clauses.push('kind = ?');
      params.push(options.kind);
    }
    if (options?.dateKey) {
      clauses.push('date_key = ?');
      params.push(options.dateKey);
    }
    const where = clauses.join(' AND ');
    const total = (this.db.prepare(`SELECT COUNT(*) AS cnt FROM one_tape_sessions WHERE ${where}`).get(...params) as { cnt: number }).cnt;
    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.min(Math.max(1, options?.limit ?? 50), MOBILE_ONE_LIMITS.maxTapeSessionsPageSize);
    const rows = this.db
      .prepare(`
        SELECT session_id, kind, title, date_key, listened_at, tape_length_minutes, preferred_collection_json, shell_style,
               cover_design_id, saved_playlist_id, last_played_track_id, last_position_ms,
               revision, tracks_json, created_at, updated_at
        FROM one_tape_sessions
        WHERE ${where}
        ORDER BY listened_at DESC, session_id ASC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset) as Array<{
        session_id: string;
        kind: MobileOneTapeSessionKind;
        title: string;
        date_key: string | null;
        listened_at: number;
        tape_length_minutes: number | null;
        preferred_collection_json: string | null;
        shell_style: string | null;
        cover_design_id: string | null;
        saved_playlist_id: string | null;
        last_played_track_id: string | null;
        last_position_ms: number;
        revision: string;
        tracks_json: string;
        created_at: number;
        updated_at: number;
      }>;
    const items: MobileOneTapeSessionRecord[] = rows.map((r) => {
      const pref = r.preferred_collection_json
        ? (JSON.parse(r.preferred_collection_json) as MobileOneCollectionTapePreference)
        : null;
      return {
        sessionId: r.session_id,
        kind: r.kind,
        title: r.title,
        dateKey: r.date_key,
        listenedAtMs: r.listened_at,
        tapeLengthMinutes: r.tape_length_minutes,
        ...(pref !== null ? { preferredCollection: pref } : {}),
        shellStyle: r.shell_style,
        coverDesignId: r.cover_design_id,
        savedPlaylistId: r.saved_playlist_id,
        lastPlayedTrackId: r.last_played_track_id,
        lastPositionMs: r.last_position_ms,
        revision: r.revision,
        tracks: JSON.parse(r.tracks_json) as MobileOneTapeSessionTrack[],
        createdAtMs: r.created_at,
        updatedAtMs: r.updated_at,
      };
    });
    return { total, items, hasMore: offset + items.length < total };
  }

  deleteTapeSession(datasetId: string, memberId: string, sessionId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM one_tape_sessions WHERE dataset_id = ? AND member_id = ? AND session_id = ?')
      .run(datasetId, memberId, sessionId);
    return Number(res.changes) > 0;
  }

  // -------------------------------------------------------------------------
  // C17 Gap 1: Explicit Saved Editable Personal Playlists (Separate from History)
  // Preserves exact order, same-title multi-editions, and repeated occurrences!
  // Editing never mutates submitted recording drafts or archived physical tapes.
  // -------------------------------------------------------------------------

  private computeSavedPlaylistRevision(
    datasetId: string,
    memberId: string,
    playlistId: string,
    seq: number,
    title: string,
    description: string | null,
    tapeLengthMinutes: number | null,
    slots: readonly MobileOneSavedPlaylistTrack[],
  ): string {
    const sig = createHash('sha256')
      .update(
        JSON.stringify([
          datasetId,
          memberId,
          playlistId,
          seq,
          title,
          description,
          tapeLengthMinutes,
          slots.map((s) => [s.position, s.slotId, s.trackId, s.versionId, s.contentRevision, s.side ?? null]),
        ]),
      )
      .digest('hex')
      .slice(0, 14);
    return `spl:${seq}:${sig}`;
  }

  private normalizeSavedPlaylistSlots(
    playlistId: string,
    tracks: readonly MobileOneSavedPlaylistTrackInput[],
  ): MobileOneSavedPlaylistTrack[] {
    return tracks.map((t, idx) => ({
      position: idx + 1,
      slotId: `slot:${playlistId}:${idx + 1}:${createHash('sha256')
        .update(`${idx + 1}|${t.trackId}|${t.versionId}|${t.contentRevision}`)
        .digest('hex')
        .slice(0, 8)}`,
      trackId: t.trackId,
      versionId: t.versionId,
      contentRevision: t.contentRevision,
      title: t.title,
      artists: [...t.artists],
      album: t.album,
      durationMs: t.durationMs ?? null,
      ...(t.side !== undefined ? { side: t.side } : {}),
    }));
  }

  saveTapePersonalPlaylist(
    datasetId: string,
    memberId: string,
    input: {
      playlistId?: string;
      sourceTapeSessionId?: string | null;
      title: string;
      description?: string | null;
      tapeLengthMinutes?: number | null;
      preferredCollection?: MobileOneCollectionTapePreference | null;
      createNew?: boolean;
      tracks: readonly MobileOneSavedPlaylistTrackInput[];
      nowMs?: number;
    },
  ): { created: boolean; playlist: MobileOneSavedPlaylistRecord } {
    if (input.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks) {
      throw new OneSyncConflictError(
        'PLAYLIST_TRACK_LIMIT_EXCEEDED',
        `保存的个人歌单曲目数（${input.tracks.length}）超出上限 ${MOBILE_ONE_LIMITS.maxSavedPlaylistTracks}，已中止写入以保护原件。`,
        {
          maxTracks: MOBILE_ONE_LIMITS.maxSavedPlaylistTracks,
          receivedTracks: input.tracks.length,
        },
      );
    }
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Deduplicate by explicit playlistId or existing playlist linked to sourceTapeSessionId (unless createNew===true)
      let existingRow:
        | { playlist_id: string; revision_seq: number; created_at: number }
        | undefined;
      if (input.playlistId) {
        existingRow = this.db
          .prepare(`
            SELECT playlist_id, revision_seq, created_at FROM one_saved_playlists
            WHERE dataset_id = ? AND member_id = ? AND playlist_id = ?
          `)
          .get(datasetId, memberId, input.playlistId) as
          | { playlist_id: string; revision_seq: number; created_at: number }
          | undefined;
      } else if (input.sourceTapeSessionId && !input.createNew) {
        existingRow = this.db
          .prepare(`
            SELECT playlist_id, revision_seq, created_at FROM one_saved_playlists
            WHERE dataset_id = ? AND member_id = ? AND source_tape_session_id = ?
            ORDER BY created_at ASC
            LIMIT 1
          `)
          .get(datasetId, memberId, input.sourceTapeSessionId) as
          | { playlist_id: string; revision_seq: number; created_at: number }
          | undefined;
      }

      if (existingRow && !input.playlistId) {
        const existingFull = this.getSavedPlaylist(datasetId, memberId, existingRow.playlist_id);
        if (existingFull) {
          this.db.exec('COMMIT');
          return { created: false, playlist: existingFull };
        }
      }

      const created = !existingRow;
      const playlistId = existingRow?.playlist_id ?? input.playlistId ?? `spl:${randomUUID()}`;
      const nextSeq = existingRow ? existingRow.revision_seq + 1 : 1;
      const createdAt = existingRow?.created_at ?? nowMs;
      const title = input.title.trim();
      const description = input.description?.trim() || null;
      const tapeLengthMinutes = input.tapeLengthMinutes ?? null;
      const preferredCollection = input.preferredCollection ?? null;
      const slots = this.normalizeSavedPlaylistSlots(playlistId, input.tracks);
      const playlistRevision = this.computeSavedPlaylistRevision(
        datasetId,
        memberId,
        playlistId,
        nextSeq,
        title,
        description,
        tapeLengthMinutes,
        slots,
      );

      this.db
        .prepare(`
          INSERT INTO one_saved_playlists (
            dataset_id, member_id, playlist_id, title, description, source_tape_session_id,
            tape_length_minutes, preferred_collection_json, revision_seq, playlist_revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(dataset_id, member_id, playlist_id) DO UPDATE SET
            title = excluded.title,
            description = excluded.description,
            source_tape_session_id = COALESCE(excluded.source_tape_session_id, one_saved_playlists.source_tape_session_id),
            tape_length_minutes = excluded.tape_length_minutes,
            preferred_collection_json = excluded.preferred_collection_json,
            revision_seq = excluded.revision_seq,
            playlist_revision = excluded.playlist_revision,
            updated_at = excluded.updated_at
        `)
        .run(
          datasetId,
          memberId,
          playlistId,
          title,
          description,
          input.sourceTapeSessionId ?? null,
          tapeLengthMinutes,
          preferredCollection ? JSON.stringify(preferredCollection) : null,
          nextSeq,
          playlistRevision,
          createdAt,
          nowMs,
        );

      this.db
        .prepare('DELETE FROM one_saved_playlist_slots WHERE dataset_id = ? AND member_id = ? AND playlist_id = ?')
        .run(datasetId, memberId, playlistId);
      const insertSlot = this.db.prepare(`
        INSERT INTO one_saved_playlist_slots (
          dataset_id, member_id, playlist_id, position, slot_id, track_id, version_id, content_revision,
          title, artists_json, album, duration_ms, side
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const s of slots) {
        insertSlot.run(
          datasetId,
          memberId,
          playlistId,
          s.position,
          s.slotId,
          s.trackId,
          s.versionId,
          s.contentRevision,
          s.title,
          JSON.stringify(s.artists),
          s.album,
          s.durationMs,
          s.side ?? null,
        );
      }

      if (input.sourceTapeSessionId) {
        this.db
          .prepare(`
            UPDATE one_tape_sessions
            SET saved_playlist_id = ?, updated_at = ?
            WHERE dataset_id = ? AND member_id = ? AND session_id = ?
          `)
          .run(playlistId, nowMs, datasetId, memberId, input.sourceTapeSessionId);
      }

      this.db.exec('COMMIT');
      return {
        created,
        playlist: {
          playlistId,
          title,
          description,
          playlistRevision,
          sourceTapeSessionId: input.sourceTapeSessionId ?? null,
          tapeLengthMinutes,
          preferredCollection,
          editableOnMac: true,
          trackCount: slots.length,
          tracks: slots,
          createdAtMs: createdAt,
          updatedAtMs: nowMs,
        },
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getSavedPlaylist(datasetId: string, memberId: string, playlistId: string): MobileOneSavedPlaylistRecord | null {
    const row = this.db
      .prepare(`
        SELECT playlist_id, title, description, source_tape_session_id, tape_length_minutes,
               preferred_collection_json, playlist_revision, created_at, updated_at
        FROM one_saved_playlists
        WHERE dataset_id = ? AND member_id = ? AND playlist_id = ?
      `)
      .get(datasetId, memberId, playlistId) as
      | {
          playlist_id: string;
          title: string;
          description: string | null;
          source_tape_session_id: string | null;
          tape_length_minutes: number | null;
          preferred_collection_json: string | null;
          playlist_revision: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    const slotRows = this.db
      .prepare(`
        SELECT position, slot_id, track_id, version_id, content_revision, title, artists_json, album, duration_ms, side
        FROM one_saved_playlist_slots
        WHERE dataset_id = ? AND member_id = ? AND playlist_id = ?
        ORDER BY position ASC
      `)
      .all(datasetId, memberId, playlistId) as Array<{
        position: number;
        slot_id: string;
        track_id: string;
        version_id: string;
        content_revision: string;
        title: string;
        artists_json: string;
        album: string;
        duration_ms: number | null;
        side: 'A' | 'B' | null;
      }>;
    const tracks: MobileOneSavedPlaylistTrack[] = slotRows.map((s) => ({
      position: s.position,
      slotId: s.slot_id,
      trackId: s.track_id,
      versionId: s.version_id,
      contentRevision: s.content_revision,
      title: s.title,
      artists: safeJsonArray(s.artists_json),
      album: s.album,
      durationMs: s.duration_ms,
      ...(s.side !== null ? { side: s.side } : {}),
    }));
    return {
      playlistId: row.playlist_id,
      title: row.title,
      description: row.description,
      playlistRevision: row.playlist_revision,
      sourceTapeSessionId: row.source_tape_session_id,
      tapeLengthMinutes: row.tape_length_minutes,
      preferredCollection: row.preferred_collection_json
        ? (JSON.parse(row.preferred_collection_json) as MobileOneCollectionTapePreference)
        : null,
      editableOnMac: true,
      trackCount: tracks.length,
      tracks,
      createdAtMs: row.created_at,
      updatedAtMs: row.updated_at,
    };
  }

  listSavedPlaylists(datasetId: string, memberId: string, limit = 100): MobileOneSavedPlaylistRecord[] {
    const capped = Math.min(Math.max(1, limit), 200);
    const rows = this.db
      .prepare(`
        SELECT playlist_id FROM one_saved_playlists
        WHERE dataset_id = ? AND member_id = ?
        ORDER BY updated_at DESC, playlist_id ASC
        LIMIT ?
      `)
      .all(datasetId, memberId, capped) as Array<{ playlist_id: string }>;
    return rows.map((r) => this.getSavedPlaylist(datasetId, memberId, r.playlist_id)!).filter(Boolean);
  }

  updateSavedPlaylist(
    datasetId: string,
    memberId: string,
    playlistId: string,
    input: {
      expectedPlaylistRevision: string;
      title?: string;
      description?: string | null;
      tapeLengthMinutes?: number | null;
      preferredCollection?: MobileOneCollectionTapePreference | null;
      tracks?: readonly MobileOneSavedPlaylistTrackInput[];
      nowMs?: number;
    },
  ): MobileOneSavedPlaylistRecord {
    if (input.tracks && input.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks) {
      throw new OneSyncConflictError(
        'PLAYLIST_TRACK_LIMIT_EXCEEDED',
        `个人歌单曲目数（${input.tracks.length}）超出上限 ${MOBILE_ONE_LIMITS.maxSavedPlaylistTracks}，已拒绝变更。`,
        {
          maxTracks: MOBILE_ONE_LIMITS.maxSavedPlaylistTracks,
          receivedTracks: input.tracks.length,
        },
      );
    }
    const nowMs = input.nowMs ?? Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getSavedPlaylist(datasetId, memberId, playlistId);
      if (!existing) {
        throw new OneSyncConflictError('PLAYLIST_NOT_FOUND', '未找到对应的已保存个人歌单。');
      }
      if (existing.playlistRevision !== input.expectedPlaylistRevision) {
        throw new OneSyncConflictError('PLAYLIST_REVISION_CONFLICT', '个人歌单修订已变化，请刷新后再编辑。', {
          currentPlaylistRevision: existing.playlistRevision,
        });
      }
      const seqRow = this.db
        .prepare('SELECT revision_seq FROM one_saved_playlists WHERE dataset_id = ? AND member_id = ? AND playlist_id = ?')
        .get(datasetId, memberId, playlistId) as { revision_seq: number };
      const nextSeq = seqRow.revision_seq + 1;
      const nextTitle = input.title !== undefined ? input.title.trim() : existing.title;
      const nextDesc = input.description !== undefined ? (input.description?.trim() || null) : existing.description;
      const nextLen = input.tapeLengthMinutes !== undefined ? input.tapeLengthMinutes : existing.tapeLengthMinutes;
      const nextPref =
        input.preferredCollection !== undefined ? input.preferredCollection : existing.preferredCollection;
      const nextSlots = input.tracks ? this.normalizeSavedPlaylistSlots(playlistId, input.tracks) : existing.tracks;
      const nextRev = this.computeSavedPlaylistRevision(
        datasetId,
        memberId,
        playlistId,
        nextSeq,
        nextTitle,
        nextDesc,
        nextLen,
        nextSlots,
      );

      this.db
        .prepare(`
          UPDATE one_saved_playlists
          SET title = ?, description = ?, tape_length_minutes = ?, preferred_collection_json = ?,
              revision_seq = ?, playlist_revision = ?, updated_at = ?
          WHERE dataset_id = ? AND member_id = ? AND playlist_id = ?
        `)
        .run(
          nextTitle,
          nextDesc,
          nextLen,
          nextPref ? JSON.stringify(nextPref) : null,
          nextSeq,
          nextRev,
          nowMs,
          datasetId,
          memberId,
          playlistId,
        );

      if (input.tracks) {
        this.db
          .prepare('DELETE FROM one_saved_playlist_slots WHERE dataset_id = ? AND member_id = ? AND playlist_id = ?')
          .run(datasetId, memberId, playlistId);
        const insertSlot = this.db.prepare(`
          INSERT INTO one_saved_playlist_slots (
            dataset_id, member_id, playlist_id, position, slot_id, track_id, version_id, content_revision,
            title, artists_json, album, duration_ms, side
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const s of nextSlots) {
          insertSlot.run(
            datasetId,
            memberId,
            playlistId,
            s.position,
            s.slotId,
            s.trackId,
            s.versionId,
            s.contentRevision,
            s.title,
            JSON.stringify(s.artists),
            s.album,
            s.durationMs,
            s.side ?? null,
          );
        }
      }

      this.db.exec('COMMIT');
      return {
        ...existing,
        title: nextTitle,
        description: nextDesc,
        tapeLengthMinutes: nextLen,
        preferredCollection: nextPref,
        playlistRevision: nextRev,
        trackCount: nextSlots.length,
        tracks: nextSlots,
        updatedAtMs: nowMs,
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Batch 4: Versioned Cover Designs & Assets (MO-10)
  // -------------------------------------------------------------------------

  saveCoverDesignVersion(
    datasetId: string,
    memberId: string,
    input: {
      designId?: string;
      targetKind: MobileOneCoverTargetKind;
      targetId: string;
      strategy: MobileOneCoverResolvedStrategy;
      primaryTitle: string;
      subtitle: string | null;
      spineText: string;
      paletteHex: readonly string[];
      patternId: string;
      assetContentType: 'image/png' | 'image/jpeg';
      assetSha256: string;
      assetBytes: Uint8Array;
      artworkSource?: MobileOneCoverDesignRecord['artworkSource'];
      resolvedArtworkId?: string | null;
      fallbackReason?: string | null;
      nowMs?: number;
    },
  ): MobileOneCoverDesignRecord {
    const nowMs = input.nowMs ?? Date.now();
    const designId = input.designId ?? `cv:${randomUUID()}`;
    const latest = this.db
      .prepare(`
        SELECT MAX(design_version) AS max_ver FROM one_cover_designs
        WHERE dataset_id = ? AND member_id = ? AND design_id = ?
      `)
      .get(datasetId, memberId, designId) as { max_ver: number | null };
    const nextVersion = (latest.max_ver ?? 0) + 1;
    this.db
      .prepare(`
        INSERT INTO one_cover_designs (
          dataset_id, member_id, design_id, design_version, target_kind, target_id,
          strategy, primary_title, subtitle, spine_text, palette_json, pattern_id,
          asset_content_type, asset_sha256, asset_bytes,
          artwork_source, resolved_artwork_id, fallback_reason,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        datasetId,
        memberId,
        designId,
        nextVersion,
        input.targetKind,
        input.targetId,
        input.strategy,
        input.primaryTitle,
        input.subtitle,
        input.spineText,
        JSON.stringify([...input.paletteHex]),
        input.patternId,
        input.assetContentType,
        input.assetSha256,
        input.assetBytes,
        input.artworkSource ?? null,
        input.resolvedArtworkId ?? null,
        input.fallbackReason ?? null,
        nowMs,
        nowMs,
      );
    return {
      designId,
      designVersion: nextVersion,
      targetKind: input.targetKind,
      targetId: input.targetId,
      strategy: input.strategy,
      primaryTitle: input.primaryTitle,
      subtitle: input.subtitle,
      spineText: input.spineText,
      paletteHex: [...input.paletteHex],
      patternId: input.patternId,
      assetContentType: input.assetContentType,
      assetSha256: input.assetSha256,
      assetByteSize: input.assetBytes.byteLength,
      ...(input.artworkSource !== undefined ? { artworkSource: input.artworkSource } : {}),
      ...(input.resolvedArtworkId !== undefined ? { resolvedArtworkId: input.resolvedArtworkId } : {}),
      ...(input.fallbackReason !== undefined ? { fallbackReason: input.fallbackReason } : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  }

  listCoverDesigns(
    datasetId: string,
    memberId: string,
    options?: { targetKind?: MobileOneCoverTargetKind; targetId?: string; limit?: number },
  ): MobileOneCoverDesignRecord[] {
    const clauses = ['dataset_id = ?', 'member_id = ?'];
    const params: Array<string | number> = [datasetId, memberId];
    if (options?.targetKind) {
      clauses.push('target_kind = ?');
      params.push(options.targetKind);
    }
    if (options?.targetId) {
      clauses.push('target_id = ?');
      params.push(options.targetId);
    }
    const limit = Math.min(Math.max(1, options?.limit ?? 50), 100);
    const rows = this.db
      .prepare(`
        SELECT design_id, design_version, target_kind, target_id, strategy,
               primary_title, subtitle, spine_text, palette_json, pattern_id,
               asset_content_type, asset_sha256, length(asset_bytes) AS asset_size,
               artwork_source, resolved_artwork_id, fallback_reason,
               created_at, updated_at
        FROM one_cover_designs
        WHERE ${clauses.join(' AND ')}
        ORDER BY updated_at DESC, design_id ASC, design_version DESC
        LIMIT ?
      `)
      .all(...params, limit) as Array<{
        design_id: string;
        design_version: number;
        target_kind: MobileOneCoverTargetKind;
        target_id: string;
        strategy: MobileOneCoverResolvedStrategy;
        primary_title: string;
        subtitle: string | null;
        spine_text: string;
        palette_json: string;
        pattern_id: string;
        asset_content_type: 'image/png' | 'image/jpeg';
        asset_sha256: string;
        asset_size: number;
        artwork_source: MobileOneCoverDesignRecord['artworkSource'] | null;
        resolved_artwork_id: string | null;
        fallback_reason: string | null;
        created_at: number;
        updated_at: number;
      }>;
    return rows.map((r) => ({
      designId: r.design_id,
      designVersion: r.design_version,
      targetKind: r.target_kind,
      targetId: r.target_id,
      strategy: r.strategy,
      primaryTitle: r.primary_title,
      subtitle: r.subtitle,
      spineText: r.spine_text,
      paletteHex: JSON.parse(r.palette_json) as string[],
      patternId: r.pattern_id,
      assetContentType: r.asset_content_type,
      assetSha256: r.asset_sha256,
      assetByteSize: r.asset_size,
      ...(r.artwork_source ? { artworkSource: r.artwork_source } : {}),
      ...(r.resolved_artwork_id !== null ? { resolvedArtworkId: r.resolved_artwork_id } : {}),
      ...(r.fallback_reason !== null ? { fallbackReason: r.fallback_reason } : {}),
      createdAtMs: r.created_at,
      updatedAtMs: r.updated_at,
    }));
  }

  getCoverDesignAsset(
    datasetId: string,
    memberId: string,
    designId: string,
    version?: number,
  ): {
    designVersion: number;
    paletteHex: string[];
    contentType: 'image/png' | 'image/jpeg';
    sha256: string;
    bytes: Uint8Array;
  } | null {
    const row = (
      version !== undefined
        ? this.db
            .prepare(`
              SELECT design_version, palette_json, asset_content_type, asset_sha256, asset_bytes
              FROM one_cover_designs
              WHERE dataset_id = ? AND member_id = ? AND design_id = ? AND design_version = ?
            `)
            .get(datasetId, memberId, designId, version)
        : this.db
            .prepare(`
              SELECT design_version, palette_json, asset_content_type, asset_sha256, asset_bytes
              FROM one_cover_designs
              WHERE dataset_id = ? AND member_id = ? AND design_id = ?
              ORDER BY design_version DESC
              LIMIT 1
            `)
            .get(datasetId, memberId, designId)
    ) as
      | {
          design_version: number;
          palette_json: string;
          asset_content_type: 'image/png' | 'image/jpeg';
          asset_sha256: string;
          asset_bytes: Uint8Array;
        }
      | undefined;
    if (!row) return null;
    return {
      designVersion: row.design_version,
      paletteHex: JSON.parse(row.palette_json) as string[],
      contentType: row.asset_content_type,
      sha256: row.asset_sha256,
      bytes: new Uint8Array(row.asset_bytes),
    };
  }

  // -------------------------------------------------------------------------
  // Batch 4: Recording Drafts (MO-11)
  // -------------------------------------------------------------------------

  saveRecordingDraft(
    datasetId: string,
    memberId: string,
    draft: MobileOneRecordingDraftRecord,
  ): MobileOneRecordingDraftRecord {
    const resolvedOrigin: 'mac_standalone' | 'mousa_one' =
      draft.origin ?? (draft.draftId.startsWith('dr_mac_') ? 'mac_standalone' : 'mousa_one');
    this.db
      .prepare(`
        INSERT INTO one_recording_drafts (
          dataset_id, member_id, draft_id, origin, status, mode, title,
          source_playlist_id, source_playlist_revision, source_tape_session_id, cover_design_id,
          format, tape_length_minutes, length_selection_mode, preferred_collection_json,
          default_gap_ms, lead_in_ms, tail_ms,
          plan_json, tracks_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, member_id, draft_id) DO UPDATE SET
          origin = excluded.origin,
          status = excluded.status,
          mode = excluded.mode,
          title = excluded.title,
          source_playlist_id = excluded.source_playlist_id,
          source_playlist_revision = excluded.source_playlist_revision,
          source_tape_session_id = excluded.source_tape_session_id,
          cover_design_id = excluded.cover_design_id,
          format = excluded.format,
          tape_length_minutes = excluded.tape_length_minutes,
          length_selection_mode = excluded.length_selection_mode,
          preferred_collection_json = excluded.preferred_collection_json,
          default_gap_ms = excluded.default_gap_ms,
          lead_in_ms = excluded.lead_in_ms,
          tail_ms = excluded.tail_ms,
          plan_json = excluded.plan_json,
          tracks_json = excluded.tracks_json,
          updated_at = excluded.updated_at
      `)
      .run(
        datasetId,
        memberId,
        draft.draftId,
        resolvedOrigin,
        draft.status,
        draft.mode,
        draft.title,
        draft.sourcePlaylistId,
        draft.sourcePlaylistRevision,
        draft.sourceTapeSessionId,
        draft.coverDesignId,
        draft.format,
        draft.tapeLengthMinutes,
        draft.lengthSelectionMode ?? (draft.tapeLengthMinutes !== null ? 'explicit' : 'auto_suggest'),
        draft.preferredCollection ? JSON.stringify(draft.preferredCollection) : null,
        draft.defaultGapMs,
        draft.leadInMs,
        draft.tailMs,
        JSON.stringify(draft.plan),
        JSON.stringify(draft.tracks),
        draft.createdAtMs,
        draft.updatedAtMs,
      );
    return { ...draft, origin: resolvedOrigin };
  }

  getRecordingDraft(datasetId: string, memberId: string, draftId: string): MobileOneRecordingDraftRecord | null {
    const row = this.db
      .prepare(`
        SELECT draft_id, origin, status, mode, title, source_playlist_id, source_playlist_revision,
               source_tape_session_id, cover_design_id, format, tape_length_minutes,
               length_selection_mode, preferred_collection_json,
               default_gap_ms, lead_in_ms, tail_ms, plan_json, tracks_json, created_at, updated_at
        FROM one_recording_drafts
        WHERE dataset_id = ? AND member_id = ? AND draft_id = ?
      `)
      .get(datasetId, memberId, draftId) as
      | {
          draft_id: string;
          origin: 'mac_standalone' | 'mousa_one' | null;
          status: MobileOneRecordingDraftRecord['status'];
          mode: MobileOneRecordingDraftRecord['mode'];
          title: string;
          source_playlist_id: string | null;
          source_playlist_revision: string | null;
          source_tape_session_id: string | null;
          cover_design_id: string | null;
          format: 'cassette' | 'dat';
          tape_length_minutes: number | null;
          length_selection_mode: MobileOneRecordingLengthSelectionMode | null;
          preferred_collection_json: string | null;
          default_gap_ms: number;
          lead_in_ms: number;
          tail_ms: number;
          plan_json: string;
          tracks_json: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    const pref = row.preferred_collection_json
      ? (JSON.parse(row.preferred_collection_json) as MobileOneCollectionTapePreference)
      : null;
    const resolvedOrigin: 'mac_standalone' | 'mousa_one' =
      row.origin === 'mac_standalone' || row.origin === 'mousa_one'
        ? row.origin
        : row.draft_id.startsWith('dr_mac_')
          ? 'mac_standalone'
          : 'mousa_one';
    return {
      draftId: row.draft_id,
      origin: resolvedOrigin,
      status: row.status,
      mode: row.mode,
      title: row.title,
      sourcePlaylistId: row.source_playlist_id,
      sourcePlaylistRevision: row.source_playlist_revision,
      sourceTapeSessionId: row.source_tape_session_id,
      coverDesignId: row.cover_design_id,
      format: row.format,
      tapeLengthMinutes: row.tape_length_minutes,
      lengthSelectionMode: row.length_selection_mode ?? (row.tape_length_minutes !== null ? 'explicit' : 'auto_suggest'),
      ...(pref !== null ? { preferredCollection: pref } : {}),
      defaultGapMs: row.default_gap_ms,
      leadInMs: row.lead_in_ms,
      tailMs: row.tail_ms,
      plan: JSON.parse(row.plan_json) as MobileOneRecordingDraftRecord['plan'],
      tracks: JSON.parse(row.tracks_json) as MobileOneRecordingDraftRecord['tracks'],
      executionStarted: false,
      createdAtMs: row.created_at,
      updatedAtMs: row.updated_at,
    };
  }

  listRecordingDrafts(datasetId: string, memberId: string, limit = 50): MobileOneRecordingDraftRecord[] {
    const capped = Math.min(Math.max(1, limit), 100);
    const rows = this.db
      .prepare(`
        SELECT draft_id FROM one_recording_drafts
        WHERE dataset_id = ? AND member_id = ?
        ORDER BY updated_at DESC, draft_id ASC
        LIMIT ?
      `)
      .all(datasetId, memberId, capped) as Array<{ draft_id: string }>;
    return rows.map((r) => this.getRecordingDraft(datasetId, memberId, r.draft_id)!).filter(Boolean);
  }

  // -------------------------------------------------------------------------
  // Batch 4: Archived Physical Tapes & J-Card Assets (MO-12)
  // -------------------------------------------------------------------------

  private mapPhysicalTapeRow(r: {
    physical_id: string;
    recording_archive_id: string;
    title: string;
    spine_text: string;
    recorded_at: number;
    updated_at: number;
    source_playlist_id: string | null;
    source_draft_id: string | null;
    mac_master_draft_id: string | null;
    plan_version_id: string | null;
    plan_content_hash: string | null;
    recording_content_hash: string | null;
    print_status: 'printed' | 'unprinted' | null;
    tape_model_json: string;
    current_print_json: string | null;
    print_revisions_json: string;
    sides_json: string;
  }): MobileOnePhysicalTapeRecord {
    const currentPrint = r.current_print_json
      ? (JSON.parse(r.current_print_json) as MobileOnePhysicalTapePrintVersion | null)
      : null;
    const printStatus: 'printed' | 'unprinted' =
      r.print_status ?? (currentPrint ? 'printed' : 'unprinted');
    return {
      physicalId: r.physical_id,
      recordingArchiveId: r.recording_archive_id,
      title: r.title,
      spineText: r.spine_text,
      recordedAtMs: r.recorded_at,
      updatedAtMs: r.updated_at,
      sourcePlaylistId: r.source_playlist_id,
      ...(r.source_draft_id !== null ? { sourceDraftId: r.source_draft_id } : {}),
      ...(r.mac_master_draft_id !== null ? { macMasterDraftId: r.mac_master_draft_id } : {}),
      ...(r.plan_version_id !== null ? { planVersionId: r.plan_version_id } : {}),
      ...(r.plan_content_hash !== null ? { planContentHash: r.plan_content_hash } : {}),
      ...(r.recording_content_hash !== null ? { recordingContentHash: r.recording_content_hash } : {}),
      immutableArchive: true,
      printStatus,
      tapeModel: JSON.parse(r.tape_model_json) as MobileOnePhysicalTapeRecord['tapeModel'],
      currentPrint,
      printRevisions: JSON.parse(r.print_revisions_json) as MobileOnePhysicalTapePrintVersion[],
      sides: JSON.parse(r.sides_json) as MobileOnePhysicalTapeSide[],
    };
  }

  upsertPhysicalTapeArchive(
    datasetId: string,
    memberId: string,
    tape: MobileOnePhysicalTapeRecord,
    assets?: ReadonlyArray<{
      printRevision: number;
      variant: 'front' | 'spine' | 'inside' | 'thumbnail';
      contentType: 'image/png' | 'image/jpeg';
      sha256: string;
      bytes: Uint8Array;
    }>,
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(`
          INSERT INTO one_physical_tapes (
            dataset_id, member_id, physical_id, recording_archive_id, title, spine_text,
            recorded_at, updated_at, source_playlist_id,
            source_draft_id, mac_master_draft_id, plan_version_id, plan_content_hash, recording_content_hash, print_status,
            tape_model_json, current_print_json, print_revisions_json, sides_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(dataset_id, member_id, physical_id) DO UPDATE SET
            title = excluded.title,
            spine_text = excluded.spine_text,
            updated_at = excluded.updated_at,
            print_status = excluded.print_status,
            current_print_json = excluded.current_print_json,
            print_revisions_json = excluded.print_revisions_json
        `)
        .run(
          datasetId,
          memberId,
          tape.physicalId,
          tape.recordingArchiveId,
          tape.title,
          tape.spineText,
          tape.recordedAtMs,
          tape.updatedAtMs,
          tape.sourcePlaylistId,
          tape.sourceDraftId ?? null,
          tape.macMasterDraftId ?? null,
          tape.planVersionId ?? null,
          tape.planContentHash ?? null,
          tape.recordingContentHash ?? null,
          tape.printStatus ?? (tape.currentPrint ? 'printed' : 'unprinted'),
          JSON.stringify(tape.tapeModel),
          tape.currentPrint ? JSON.stringify(tape.currentPrint) : null,
          JSON.stringify(tape.printRevisions),
          JSON.stringify(tape.sides),
        );
      if (assets) {
        const stmt = this.db.prepare(`
          INSERT OR REPLACE INTO one_physical_tape_assets (
            dataset_id, member_id, physical_id, print_revision, variant, content_type, sha256, bytes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const a of assets) {
          stmt.run(datasetId, memberId, tape.physicalId, a.printRevision, a.variant, a.contentType, a.sha256, a.bytes);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Un-truncated member-scoped read for merging with read-only real Mac recording archives
   * before applying stable sorting, shelfRevision fingerprinting, and bounded HTTP pagination.
   */
  listAllPhysicalTapes(
    datasetId: string,
    memberId: string,
    options?: { sinceUpdatedAt?: number },
  ): MobileOnePhysicalTapeRecord[] {
    const clauses = ['dataset_id = ?', 'member_id = ?'];
    const params: Array<string | number> = [datasetId, memberId];
    if (options?.sinceUpdatedAt !== undefined) {
      clauses.push('updated_at > ?');
      params.push(options.sinceUpdatedAt);
    }
    const where = clauses.join(' AND ');
    const rows = this.db
      .prepare(`
        SELECT physical_id, recording_archive_id, title, spine_text, recorded_at, updated_at,
               source_playlist_id, source_draft_id, mac_master_draft_id, plan_version_id,
               plan_content_hash, recording_content_hash, print_status,
               tape_model_json, current_print_json, print_revisions_json, sides_json
        FROM one_physical_tapes
        WHERE ${where}
        ORDER BY recorded_at DESC, physical_id ASC
      `)
      .all(...params) as Array<Parameters<OneSyncStore['mapPhysicalTapeRow']>[0]>;
    return rows.map((r) => this.mapPhysicalTapeRow(r));
  }

  listPhysicalTapes(
    datasetId: string,
    memberId: string,
    options?: { sinceUpdatedAt?: number; offset?: number; limit?: number },
  ): { total: number; items: MobileOnePhysicalTapeRecord[]; hasMore: boolean } {
    const clauses = ['dataset_id = ?', 'member_id = ?'];
    const params: Array<string | number> = [datasetId, memberId];
    if (options?.sinceUpdatedAt !== undefined) {
      clauses.push('updated_at > ?');
      params.push(options.sinceUpdatedAt);
    }
    const where = clauses.join(' AND ');
    const total = (this.db.prepare(`SELECT COUNT(*) AS cnt FROM one_physical_tapes WHERE ${where}`).get(...params) as { cnt: number }).cnt;
    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.min(Math.max(1, options?.limit ?? 25), MOBILE_ONE_LIMITS.maxPhysicalTapesPageSize);
    const rows = this.db
      .prepare(`
        SELECT physical_id, recording_archive_id, title, spine_text, recorded_at, updated_at,
               source_playlist_id, source_draft_id, mac_master_draft_id, plan_version_id,
               plan_content_hash, recording_content_hash, print_status,
               tape_model_json, current_print_json, print_revisions_json, sides_json
        FROM one_physical_tapes
        WHERE ${where}
        ORDER BY recorded_at DESC, physical_id ASC
        LIMIT ? OFFSET ?
      `)
      .all(...params, limit, offset) as Array<Parameters<OneSyncStore['mapPhysicalTapeRow']>[0]>;
    const items: MobileOnePhysicalTapeRecord[] = rows.map((r) => this.mapPhysicalTapeRow(r));
    return { total, items, hasMore: offset + items.length < total };
  }

  getPhysicalTape(datasetId: string, memberId: string, physicalId: string): MobileOnePhysicalTapeRecord | null {
    const r = this.db
      .prepare(`
        SELECT physical_id, recording_archive_id, title, spine_text, recorded_at, updated_at,
               source_playlist_id, source_draft_id, mac_master_draft_id, plan_version_id,
               plan_content_hash, recording_content_hash, print_status,
               tape_model_json, current_print_json, print_revisions_json, sides_json
        FROM one_physical_tapes
        WHERE dataset_id = ? AND member_id = ? AND physical_id = ?
      `)
      .get(datasetId, memberId, physicalId) as Parameters<OneSyncStore['mapPhysicalTapeRow']>[0] | undefined;
    if (!r) return null;
    return this.mapPhysicalTapeRow(r);
  }

  getPhysicalTapeAsset(
    datasetId: string,
    memberId: string,
    physicalId: string,
    printRevision: number,
    variant: 'front' | 'spine' | 'inside' | 'thumbnail',
  ): { contentType: 'image/png' | 'image/jpeg'; sha256: string; bytes: Uint8Array } | null {
    const row = this.db
      .prepare(`
        SELECT content_type, sha256, bytes FROM one_physical_tape_assets
        WHERE dataset_id = ? AND member_id = ? AND physical_id = ? AND print_revision = ? AND variant = ?
      `)
      .get(datasetId, memberId, physicalId, printRevision, variant) as
      | { content_type: 'image/png' | 'image/jpeg'; sha256: string; bytes: Uint8Array }
      | undefined;
    if (!row) return null;
    return {
      contentType: row.content_type,
      sha256: row.sha256,
      bytes: new Uint8Array(row.bytes),
    };
  }

  // -------------------------------------------------------------------------
  // Per-Version Real Stereo VU Envelope Cache (Playback-Yielding, Sidecar Only)
  // -------------------------------------------------------------------------

  getTrackEnvelope(input: {
    datasetId: string;
    trackId: string;
    versionId: string;
    contentRevision: string;
    fileRevision: string;
    fileSize?: number;
    fileMtimeMs?: number;
  }): OneTrackEnvelopeCacheRecord | null {
    const row = this.db
      .prepare(`
        SELECT file_size, file_mtime_ms, step_ms, duration_ms, revision, output_point, frames_json, computed_at
        FROM one_track_envelopes
        WHERE dataset_id = ? AND track_id = ? AND version_id = ? AND content_revision = ? AND file_revision = ?
      `)
      .get(
        input.datasetId,
        input.trackId,
        input.versionId,
        input.contentRevision,
        input.fileRevision,
      ) as
      | {
          file_size: number;
          file_mtime_ms: number;
          step_ms: number;
          duration_ms: number;
          revision: string;
          output_point: 'pre_dac_pcm' | 'unknown';
          frames_json: string;
          computed_at: number;
        }
      | undefined;
    if (!row) return null;
    if (input.fileSize !== undefined && row.file_size !== input.fileSize) return null;
    if (input.fileMtimeMs !== undefined && row.file_mtime_ms !== input.fileMtimeMs) return null;
    return {
      datasetId: input.datasetId,
      trackId: input.trackId,
      versionId: input.versionId,
      contentRevision: input.contentRevision,
      fileRevision: input.fileRevision,
      fileSize: row.file_size,
      fileMtimeMs: row.file_mtime_ms,
      stepMs: row.step_ms,
      durationMs: row.duration_ms,
      revision: row.revision,
      outputPoint: row.output_point,
      frames: JSON.parse(row.frames_json) as MobileOneEnvelopeFrame[],
      computedAtMs: row.computed_at,
    };
  }

  saveTrackEnvelope(record: OneTrackEnvelopeCacheRecord): void {
    this.db
      .prepare(`
        INSERT INTO one_track_envelopes (
          dataset_id, track_id, version_id, content_revision, file_revision,
          file_size, file_mtime_ms, step_ms, duration_ms, revision, output_point, frames_json, computed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, track_id, version_id, content_revision, file_revision) DO UPDATE SET
          file_size = excluded.file_size,
          file_mtime_ms = excluded.file_mtime_ms,
          step_ms = excluded.step_ms,
          duration_ms = excluded.duration_ms,
          revision = excluded.revision,
          output_point = excluded.output_point,
          frames_json = excluded.frames_json,
          computed_at = excluded.computed_at
      `)
      .run(
        record.datasetId,
        record.trackId,
        record.versionId,
        record.contentRevision,
        record.fileRevision,
        record.fileSize,
        record.fileMtimeMs,
        record.stepMs,
        record.durationMs,
        record.revision,
        record.outputPoint,
        JSON.stringify(record.frames),
        record.computedAtMs,
      );
  }

  // -------------------------------------------------------------------------
  // Recording Draft -> Mac Recording Workbench Confirmation Links (MO-11)
  // -------------------------------------------------------------------------

  linkRecordingDraftToWorkbench(
    datasetId: string,
    memberId: string,
    draftId: string,
    macMasterDraftId: string,
    nowMs = Date.now(),
    provenance?: OneRecordingDraftWorkbenchProvenance | null,
  ): OneRecordingDraftWorkbenchLink {
    this.db
      .prepare(`
        INSERT INTO one_recording_draft_links (
          dataset_id, member_id, draft_id, mac_master_draft_id, confirmed_at, provenance_json
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(dataset_id, member_id, draft_id) DO UPDATE SET
          mac_master_draft_id = excluded.mac_master_draft_id,
          confirmed_at = excluded.confirmed_at,
          provenance_json = COALESCE(excluded.provenance_json, one_recording_draft_links.provenance_json)
      `)
      .run(
        datasetId,
        memberId,
        draftId,
        macMasterDraftId,
        nowMs,
        provenance ? JSON.stringify(provenance) : null,
      );
    return {
      draftId,
      macMasterDraftId,
      confirmedAtMs: nowMs,
      ...(provenance !== undefined ? { provenance } : {}),
    };
  }

  getRecordingDraftWorkbenchLink(
    datasetId: string,
    memberId: string,
    draftId: string,
  ): OneRecordingDraftWorkbenchLink | null {
    const row = this.db
      .prepare(`
        SELECT draft_id, mac_master_draft_id, confirmed_at, provenance_json
        FROM one_recording_draft_links
        WHERE dataset_id = ? AND member_id = ? AND draft_id = ?
      `)
      .get(datasetId, memberId, draftId) as
      | { draft_id: string; mac_master_draft_id: string; confirmed_at: number; provenance_json: string | null }
      | undefined;
    if (!row) return null;
    return {
      draftId: row.draft_id,
      macMasterDraftId: row.mac_master_draft_id,
      confirmedAtMs: row.confirmed_at,
      provenance: row.provenance_json
        ? (JSON.parse(row.provenance_json) as OneRecordingDraftWorkbenchProvenance)
        : null,
    };
  }

  findRecordingDraftLinkByMacDraftId(
    datasetId: string,
    memberId: string,
    macMasterDraftId: string,
  ): OneRecordingDraftWorkbenchLink | null {
    const row = this.db
      .prepare(`
        SELECT draft_id, mac_master_draft_id, confirmed_at, provenance_json
        FROM one_recording_draft_links
        WHERE dataset_id = ? AND member_id = ? AND mac_master_draft_id = ?
        ORDER BY confirmed_at DESC
        LIMIT 1
      `)
      .get(datasetId, memberId, macMasterDraftId) as
      | { draft_id: string; mac_master_draft_id: string; confirmed_at: number; provenance_json: string | null }
      | undefined;
    if (!row) return null;
    return {
      draftId: row.draft_id,
      macMasterDraftId: row.mac_master_draft_id,
      confirmedAtMs: row.confirmed_at,
      provenance: row.provenance_json
        ? (JSON.parse(row.provenance_json) as OneRecordingDraftWorkbenchProvenance)
        : null,
    };
  }

  listRecordingDraftWorkbenchLinks(datasetId: string, memberId: string): Map<string, OneRecordingDraftWorkbenchLink> {
    const rows = this.db
      .prepare(`
        SELECT draft_id, mac_master_draft_id, confirmed_at, provenance_json
        FROM one_recording_draft_links
        WHERE dataset_id = ? AND member_id = ?
      `)
      .all(datasetId, memberId) as Array<{
        draft_id: string;
        mac_master_draft_id: string;
        confirmed_at: number;
        provenance_json: string | null;
      }>;
    return new Map(
      rows.map((r) => [
        r.draft_id,
        {
          draftId: r.draft_id,
          macMasterDraftId: r.mac_master_draft_id,
          confirmedAtMs: r.confirmed_at,
          provenance: r.provenance_json
            ? (JSON.parse(r.provenance_json) as OneRecordingDraftWorkbenchProvenance)
            : null,
        },
      ]),
    );
  }

  // -------------------------------------------------------------------------
  // O(1) Single Stored Inbox Item & Batched Receipts Lookup (avoids full scans)
  // -------------------------------------------------------------------------

  getAllReceiptsMap(scope: OneDeviceScope): Map<string, MobileOneTransferReceipt> {
    const rows = this.db
      .prepare(`
        SELECT item_id, state, received_bytes, verified_sha256, device_playable, error_code, updated_at
        FROM one_transfer_receipts
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ?
      `)
      .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch) as Array<{
        item_id: string;
        state: MobileOneTransferState;
        received_bytes: number;
        verified_sha256: string | null;
        device_playable: number;
        error_code: string | null;
        updated_at: number;
      }>;
    const map = new Map<string, MobileOneTransferReceipt>();
    for (const r of rows) {
      map.set(r.item_id, {
        state: r.state,
        receivedBytes: r.received_bytes,
        verifiedSha256: r.verified_sha256,
        devicePlayable: r.device_playable === 1,
        errorCode: r.error_code,
        updatedAt: r.updated_at,
      });
    }
    return map;
  }

  getStoredInboxItem(scope: OneDeviceScope, itemId: string): OneStoredInboxItem | null {
    const row = this.db
      .prepare(`
        SELECT item_id, recording_id, track_id, version_id, content_revision, updated_at
        FROM one_inbox_items
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
      `)
      .get(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, itemId) as
      | {
          item_id: string;
          recording_id: string | null;
          track_id: string | null;
          version_id: string | null;
          content_revision: string | null;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    const retRows = this.db
      .prepare(`
        SELECT reason_kind, reason_ref_id, created_at
        FROM one_inbox_retentions
        WHERE dataset_id = ? AND member_id = ? AND device_id = ? AND device_epoch = ? AND item_id = ?
        ORDER BY created_at ASC, reason_kind ASC, reason_ref_id ASC
      `)
      .all(scope.datasetId, scope.memberId, scope.deviceId, scope.deviceEpoch, itemId) as Array<{
        reason_kind: MobileOneRetentionKind;
        reason_ref_id: string;
        created_at: number;
      }>;
    const savedReceipt = this.getReceipt(scope, itemId);
    const receipt: MobileOneTransferReceipt = savedReceipt ?? {
      state: 'queued',
      receivedBytes: 0,
      verifiedSha256: null,
      devicePlayable: false,
      errorCode: null,
      updatedAt: row.updated_at,
    };
    return {
      itemId: row.item_id,
      recordingId: row.recording_id,
      trackId: row.track_id,
      versionId: row.version_id,
      contentRevision: row.content_revision,
      updatedAt: row.updated_at,
      retentions: retRows.map((r) => ({ kind: r.reason_kind, refId: r.reason_ref_id, createdAt: r.created_at })),
      receipt,
    };
  }
}
