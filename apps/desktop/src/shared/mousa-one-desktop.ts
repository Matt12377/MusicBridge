import {
  MOBILE_ONE_LIMITS,
  isMobileOneCollectionTapePreference,
  isValidMobileOneTapeLengthMinutes,
  type MobileOneCollectionTapeCandidate,
  type MobileOneCollectionTapePreference,
  type MobileOneConflictKind,
  type MobileOneConflictResolutionAction,
  type MobileOneRecordingDraftPlan,
  type MobileOneSavedPlaylistRecord,
  type MobileOneSavedPlaylistTrackInput,
} from '@music-bridge/contracts';

export interface MousaOneDesktopInboxSummary {
  total: number;
  verifiedPlayable: number;
  transferredUnverified: number;
  inProgress: number;
  failed: number;
  needEditionChoice: number;
}

export interface MousaOneDesktopDevice {
  deviceId: string;
  deviceName: string;
  model: string | null;
  boundEpoch: number;
  summary: MousaOneDesktopInboxSummary;
}

export interface MousaOneDesktopPlaylistFollow {
  playlistId: string;
  deviceId: string;
  title: string;
  updatedAtMs: number;
}

export interface MousaOneDesktopConflict {
  conflictId: string;
  kind: MobileOneConflictKind;
  entityId: string;
  summary: string;
  detectedAtMs: number;
}

export interface MousaOneDesktopSummary {
  schemaVersion: 1;
  enabled: boolean;
  activeMemberId: string;
  devices: MousaOneDesktopDevice[];
  follows: MousaOneDesktopPlaylistFollow[];
  conflicts: MousaOneDesktopConflict[];
}

export interface MousaOneDesktopSendRequest {
  deviceId: string;
  trackIds: readonly string[];
  label?: string;
}

export interface MousaOneDesktopSendResult {
  schemaVersion: 1;
  deviceId: string;
  sentCount: number;
  alreadyRetainedCount: number;
  failed: { trackId: string; reason: string }[];
}

export interface MousaOneDesktopFollowRequest {
  deviceId: string;
  playlistId: string;
  title?: string;
  trackIds: readonly string[];
}

export interface MousaOneDesktopFollowResult {
  schemaVersion: 1;
  deviceId: string;
  playlistId: string;
  addedCount: number;
  alreadyRetainedCount: number;
  failedCount: number;
}

export interface MousaOneDesktopUnfollowRequest {
  deviceId: string;
  playlistId: string;
}

export interface MousaOneDesktopUnfollowResult {
  schemaVersion: 1;
  deviceId: string;
  playlistId: string;
  unfollowed: boolean;
  removedCount: number;
}

export interface MousaOneDesktopResolveConflictRequest {
  conflictId: string;
  resolution: MobileOneConflictResolutionAction;
  selectedTrackId?: string;
  selectedVersionId?: string;
  selectedContentRevision?: string;
}

export interface MousaOneDesktopResolveConflictResult {
  schemaVersion: 1;
  conflictId: string;
  resolved: boolean;
}

export interface MousaOneDesktopRecordingDraftSummary {
  draftId: string;
  origin?: 'mac_standalone' | 'mousa_one';
  title: string;
  status: 'draft_saved' | 'submitted_pending_mac' | 'needs_replan';
  mode: 'save_draft' | 'submit_for_recording';
  format: 'cassette' | 'dat';
  /** Nominal tape length in integer minutes (1..360), or null when delegated to Mac workbench suggestion. */
  tapeLengthMinutes: number | null;
  effectiveTapeLengthMinutes?: number | null;
  recommendedTapeLengthMinutes?: number | null;
  canRecordWithCurrentStock?: boolean;
  preferredModelLabel?: string | null;
  fit: 'fits' | 'overflow' | 'incomplete_sources';
  trackCount: number;
  totalMusicMs: number;
  issueCount: number;
  macMasterDraftId: string | null;
  confirmedAtMs: number | null;
  updatedAtMs: number;
  executionStarted: false;
}

export interface MousaOneDesktopRecordingDraftsResult {
  schemaVersion: 1;
  enabled: boolean;
  activeMemberId: string;
  items: MousaOneDesktopRecordingDraftSummary[];
}

export interface MousaOneDesktopConfirmDraftRequest {
  draftId: string;
  userConfirmed: true;
}

export interface MousaOneDesktopConfirmDraftResult {
  schemaVersion: 1;
  draftId: string;
  macMasterDraftId: string;
  alreadyImported: boolean;
  trackCount: number;
  executionStarted: false;
}

export interface MousaOneDesktopQueueStatus {
  attached: boolean;
  mode: 'detached' | 'active' | 'exhausted';
  datasetId: string | null;
  memberId: string | null;
  activeEntryId: string | null;
  activeIndex: number | null;
  activeTrackId: string | null;
  activeVersionId?: string | null;
  activeContentRevision?: string | null;
  stagedNextEntryId?: string | null;
  stagedNextTrackId?: string | null;
  queueRevision: string | null;
  entriesRevision: string | null;
  roundId: string | null;
  totalEntries: number;
  repeatMode: 'off' | 'all' | 'one' | null;
  shuffleMode: 'off' | 'round' | null;
  lastSyncedPositionMs: number;
  lastError: string | null;
}

export interface MousaOneDesktopQueueResumeRequest {
  entryId?: string;
  positionMs?: number;
  expectedEntriesRevision?: string;
}

export interface MousaOneDesktopQueueEntrySummary {
  entryId: string;
  orderIndex: number;
  roundIndex: number;
  source: 'local' | 'netease';
  trackId: string;
  versionId: string;
  contentRevision: string;
  recordingId: string | null;
  title: string;
  artist: string;
  album: string;
  durationMs: number | null;
}

export interface MousaOneDesktopQueueResumeResult {
  ok: boolean;
  reason?:
    | 'empty_queue'
    | 'entry_not_found'
    | 'track_unplayable'
    | 'output_unavailable'
    | 'queue_revision_conflict'
    | 'entries_revision_conflict'
    | 'entry_version_mismatch';
  message?: string;
  currentQueueRevision?: string;
  currentEntriesRevision?: string;
  currentRoundId?: string;
  entry?: MousaOneDesktopQueueEntrySummary;
  status: MousaOneDesktopQueueStatus;
}

export interface MousaOneDesktopQueueAdvanceResult {
  ok: boolean;
  reachedEnd: boolean;
  skippedCount: number;
  entry?: MousaOneDesktopQueueEntrySummary;
  message?: string;
  status: MousaOneDesktopQueueStatus;
}

export interface MousaOneDesktopRelayBindingRecord {
  targetId: string;
  zoneId: string | null;
  udn: string | null;
  displayName: string | null;
  updatedAtMs: number;
}

export interface MousaOneDesktopRelayCandidate {
  targetId: string;
  zoneId: string;
  udn: string;
  friendlyName: string;
  modelName: string;
  online: boolean;
}

export interface MousaOneDesktopRelayBindingState {
  schemaVersion: 1;
  bound: MousaOneDesktopRelayBindingRecord | null;
  candidates: MousaOneDesktopRelayCandidate[];
}

export type MousaOneDesktopRelayBindingSetRequest =
  | { clear: true }
  | {
      targetId: string;
      zoneId?: string | null;
      udn?: string | null;
      displayName?: string | null;
    };

export interface MousaOneDesktopCollectionTapesFilter {
  lengthMinutes?: number | null;
  modelId?: string;
  brand?: string;
  availableOnly?: boolean;
  cursor?: string | null;
  limit?: number;
}

export interface MousaOneDesktopCollectionTapesResult {
  schemaVersion: 1;
  collectionRevision: string | null;
  collectionAuthorized: boolean;
  stockMutated: false;
  totalModels: number;
  filteredTotal?: number;
  totalAvailableBlankCopies: number;
  items: MobileOneCollectionTapeCandidate[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface MousaOneDesktopTapeTrackInput {
  trackId: string;
  versionId?: string;
  contentRevision?: string;
  title?: string;
  artists?: readonly string[];
  album?: string;
  durationMs?: number | null;
}

export interface MousaOneDesktopTapePlanPreviewRequest {
  format: 'cassette' | 'dat';
  tapeLengthMinutes: number | null;
  explicitSplitAfter?: number | null;
  leadInMs?: number;
  tailMs?: number;
  defaultGapMs?: number;
  preferredCollection?: MobileOneCollectionTapePreference | null;
  tracks: readonly MousaOneDesktopTapeTrackInput[];
}

export interface MousaOneDesktopTapePlanPreviewResult {
  schemaVersion: 1;
  stockMutated: false;
  collectionRevision: string | null;
  collectionAuthorized: boolean;
  plan: MobileOneRecordingDraftPlan;
}

export interface MousaOneDesktopCreateTapeDraftRequest {
  clientOperationId?: string;
  title: string;
  format: 'cassette' | 'dat';
  tapeLengthMinutes: number | null;
  mode?: 'save_draft' | 'submit_for_recording';
  explicitSplitAfter?: number | null;
  leadInMs?: number;
  tailMs?: number;
  defaultGapMs?: number;
  preferredCollection?: MobileOneCollectionTapePreference | null;
  sourcePlaylistId?: string | null;
  sourcePlaylistRevision?: string | null;
  tracks: readonly MousaOneDesktopTapeTrackInput[];
}

export interface MousaOneDesktopCreateTapeDraftResult {
  schemaVersion: 1;
  stockMutated: false;
  executionStarted: false;
  draft: MousaOneDesktopRecordingDraftSummary;
  plan: MobileOneRecordingDraftPlan;
}

export interface MousaOneDesktopSavedPlaylistsResult {
  schemaVersion: 1;
  enabled: boolean;
  activeMemberId: string;
  items: MobileOneSavedPlaylistRecord[];
}

export interface MousaOneDesktopUpdateSavedPlaylistRequest {
  playlistId: string;
  expectedPlaylistRevision: string;
  title?: string;
  description?: string;
  tracks?: readonly MobileOneSavedPlaylistTrackInput[];
}

export interface MousaOneDesktopUpdateSavedPlaylistResult {
  schemaVersion: 1;
  playlist: MobileOneSavedPlaylistRecord;
}

export interface MousaOneDesktopApi {
  getSummary(): Promise<MousaOneDesktopSummary>;
  sendTracks(request: MousaOneDesktopSendRequest): Promise<MousaOneDesktopSendResult>;
  followPlaylist(request: MousaOneDesktopFollowRequest): Promise<MousaOneDesktopFollowResult>;
  unfollowPlaylist(request: MousaOneDesktopUnfollowRequest): Promise<MousaOneDesktopUnfollowResult>;
  resolveConflict(request: MousaOneDesktopResolveConflictRequest): Promise<MousaOneDesktopResolveConflictResult>;
  listRecordingDrafts(): Promise<MousaOneDesktopRecordingDraftsResult>;
  confirmDraftToWorkbench(request: MousaOneDesktopConfirmDraftRequest): Promise<MousaOneDesktopConfirmDraftResult>;
  listCollectionTapes(filter?: MousaOneDesktopCollectionTapesFilter): Promise<MousaOneDesktopCollectionTapesResult>;
  previewTapePlan(request: MousaOneDesktopTapePlanPreviewRequest): Promise<MousaOneDesktopTapePlanPreviewResult>;
  createTapeDraft(request: MousaOneDesktopCreateTapeDraftRequest): Promise<MousaOneDesktopCreateTapeDraftResult>;
  listSavedPlaylists(): Promise<MousaOneDesktopSavedPlaylistsResult>;
  updateSavedPlaylist(request: MousaOneDesktopUpdateSavedPlaylistRequest): Promise<MousaOneDesktopUpdateSavedPlaylistResult>;
  getQueueStatus(): Promise<MousaOneDesktopQueueStatus>;
  resumeQueue(request?: MousaOneDesktopQueueResumeRequest): Promise<MousaOneDesktopQueueResumeResult>;
  advanceQueue(direction: 'next' | 'previous'): Promise<MousaOneDesktopQueueAdvanceResult>;
  detachQueue(): Promise<MousaOneDesktopQueueStatus>;
  getRelayOutputBinding(): Promise<MousaOneDesktopRelayBindingState>;
  setRelayOutputBinding(request: MousaOneDesktopRelayBindingSetRequest): Promise<MousaOneDesktopRelayBindingState>;
}

const ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/u;
const CONFLICT_KINDS = new Set<string>([
  'heart_revision_conflict',
  'edition_selection_required',
  'specified_version_unavailable',
  'queue_revision_conflict',
]);
const CONFLICT_RESOLUTIONS = new Set<string>(['keep_server', 'apply_client', 'select_edition', 'dismiss']);

function isPlain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function closedKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!isPlain(value)) return false;
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  for (const k of keys) {
    if (typeof k !== 'string' || !allowed.has(k)) return false;
    const desc = Object.getOwnPropertyDescriptor(value, k);
    if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) return false;
  }
  return required.every(k => Object.hasOwn(value, k));
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isBoundedString(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max;
}

export function isMousaOneDesktopId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

export function isMousaOneDesktopSummary(value: unknown): value is MousaOneDesktopSummary {
  if (!closedKeys(value, ['schemaVersion', 'enabled', 'activeMemberId', 'devices', 'follows', 'conflicts'])) return false;
  if (value.schemaVersion !== 1 || typeof value.enabled !== 'boolean' || !isBoundedString(value.activeMemberId, 160)) return false;
  if (!Array.isArray(value.devices) || value.devices.length > 32) return false;
  for (const d of value.devices) {
    if (!closedKeys(d, ['deviceId', 'deviceName', 'model', 'boundEpoch', 'summary'])) return false;
    if (!isMousaOneDesktopId(d.deviceId) || !isBoundedString(d.deviceName, 160)) return false;
    if (d.model !== null && !isBoundedString(d.model, 120)) return false;
    if (!isNonNegInt(d.boundEpoch)) return false;
    if (!closedKeys(d.summary, ['total', 'verifiedPlayable', 'transferredUnverified', 'inProgress', 'failed', 'needEditionChoice'])) return false;
    if (!isNonNegInt(d.summary.total) || !isNonNegInt(d.summary.verifiedPlayable) || !isNonNegInt(d.summary.transferredUnverified)
      || !isNonNegInt(d.summary.inProgress) || !isNonNegInt(d.summary.failed) || !isNonNegInt(d.summary.needEditionChoice)) return false;
  }
  if (!Array.isArray(value.follows) || value.follows.length > 200) return false;
  for (const f of value.follows) {
    if (!closedKeys(f, ['playlistId', 'deviceId', 'title', 'updatedAtMs'])) return false;
    if (!isMousaOneDesktopId(f.playlistId) || !isMousaOneDesktopId(f.deviceId) || !isBoundedString(f.title, 200) || !isNonNegInt(f.updatedAtMs)) return false;
  }
  if (!Array.isArray(value.conflicts) || value.conflicts.length > 200) return false;
  for (const c of value.conflicts) {
    if (!closedKeys(c, ['conflictId', 'kind', 'entityId', 'summary', 'detectedAtMs'])) return false;
    if (!isMousaOneDesktopId(c.conflictId) || typeof c.kind !== 'string' || !CONFLICT_KINDS.has(c.kind)
      || !isBoundedString(c.entityId, 200) || !isBoundedString(c.summary, 400) || !isNonNegInt(c.detectedAtMs)) return false;
  }
  return true;
}

export function isMousaOneDesktopSendRequest(value: unknown): value is MousaOneDesktopSendRequest {
  if (!closedKeys(value, ['deviceId', 'trackIds'], ['label'])) return false;
  if (!isMousaOneDesktopId(value.deviceId)) return false;
  if (value.label !== undefined && !isBoundedString(value.label, 200)) return false;
  if (!Array.isArray(value.trackIds) || value.trackIds.length === 0 || value.trackIds.length > 500) return false;
  return value.trackIds.every(id => typeof id === 'string' && id.trim().length > 0 && id.length <= 200);
}

export function isMousaOneDesktopSendResult(value: unknown): value is MousaOneDesktopSendResult {
  if (!closedKeys(value, ['schemaVersion', 'deviceId', 'sentCount', 'alreadyRetainedCount', 'failed'])) return false;
  if (value.schemaVersion !== 1 || !isMousaOneDesktopId(value.deviceId) || !isNonNegInt(value.sentCount) || !isNonNegInt(value.alreadyRetainedCount)) return false;
  if (!Array.isArray(value.failed) || value.failed.length > 500) return false;
  return value.failed.every(f => closedKeys(f, ['trackId', 'reason']) && isBoundedString(f.trackId, 200) && isBoundedString(f.reason, 200));
}

export function isMousaOneDesktopFollowRequest(value: unknown): value is MousaOneDesktopFollowRequest {
  if (!closedKeys(value, ['deviceId', 'playlistId', 'trackIds'], ['title'])) return false;
  if (!isMousaOneDesktopId(value.deviceId) || !isMousaOneDesktopId(value.playlistId)) return false;
  if (value.title !== undefined && !isBoundedString(value.title, 200)) return false;
  if (!Array.isArray(value.trackIds) || value.trackIds.length > 500) return false;
  return value.trackIds.every(id => typeof id === 'string' && id.trim().length > 0 && id.length <= 200);
}

export function isMousaOneDesktopFollowResult(value: unknown): value is MousaOneDesktopFollowResult {
  return closedKeys(value, ['schemaVersion', 'deviceId', 'playlistId', 'addedCount', 'alreadyRetainedCount', 'failedCount'])
    && value.schemaVersion === 1
    && isMousaOneDesktopId(value.deviceId)
    && isMousaOneDesktopId(value.playlistId)
    && isNonNegInt(value.addedCount)
    && isNonNegInt(value.alreadyRetainedCount)
    && isNonNegInt(value.failedCount);
}

export function isMousaOneDesktopUnfollowRequest(value: unknown): value is MousaOneDesktopUnfollowRequest {
  return closedKeys(value, ['deviceId', 'playlistId'])
    && isMousaOneDesktopId(value.deviceId)
    && isMousaOneDesktopId(value.playlistId);
}

export function isMousaOneDesktopUnfollowResult(value: unknown): value is MousaOneDesktopUnfollowResult {
  return closedKeys(value, ['schemaVersion', 'deviceId', 'playlistId', 'unfollowed', 'removedCount'])
    && value.schemaVersion === 1
    && isMousaOneDesktopId(value.deviceId)
    && isMousaOneDesktopId(value.playlistId)
    && typeof value.unfollowed === 'boolean'
    && isNonNegInt(value.removedCount);
}

export function isMousaOneDesktopResolveConflictRequest(value: unknown): value is MousaOneDesktopResolveConflictRequest {
  if (!closedKeys(value, ['conflictId', 'resolution'], ['selectedTrackId', 'selectedVersionId', 'selectedContentRevision'])) {
    return false;
  }
  if (!isMousaOneDesktopId(value.conflictId) || typeof value.resolution !== 'string' || !CONFLICT_RESOLUTIONS.has(value.resolution)) {
    return false;
  }
  const hasTrack = value.selectedTrackId !== undefined;
  const hasVersion = value.selectedVersionId !== undefined;
  const hasRev = value.selectedContentRevision !== undefined;
  if (hasTrack && (!isBoundedString(value.selectedTrackId, 200) || (value.selectedTrackId as string).trim().length === 0)) {
    return false;
  }
  if (hasVersion && (!isBoundedString(value.selectedVersionId, 200) || (value.selectedVersionId as string).trim().length === 0)) {
    return false;
  }
  if (hasRev && (!isBoundedString(value.selectedContentRevision, 200) || (value.selectedContentRevision as string).trim().length === 0)) {
    return false;
  }
  if (value.resolution === 'select_edition') {
    return hasTrack;
  }
  return !hasTrack && !hasVersion && !hasRev;
}

export function isMousaOneDesktopResolveConflictResult(value: unknown): value is MousaOneDesktopResolveConflictResult {
  return closedKeys(value, ['schemaVersion', 'conflictId', 'resolved'])
    && value.schemaVersion === 1
    && isMousaOneDesktopId(value.conflictId)
    && typeof value.resolved === 'boolean';
}

const DRAFT_STATUSES = new Set<string>(['draft_saved', 'submitted_pending_mac', 'needs_replan']);
const DRAFT_MODES = new Set<string>(['save_draft', 'submit_for_recording']);
const DRAFT_FITS = new Set<string>(['fits', 'overflow', 'incomplete_sources']);

function isMousaOneDesktopRecordingDraftSummary(item: unknown): item is MousaOneDesktopRecordingDraftSummary {
  return (
    closedKeys(
      item,
      [
        'draftId', 'title', 'status', 'mode', 'format', 'tapeLengthMinutes',
        'fit', 'trackCount', 'totalMusicMs', 'issueCount', 'macMasterDraftId',
        'confirmedAtMs', 'updatedAtMs', 'executionStarted',
      ],
      ['origin', 'effectiveTapeLengthMinutes', 'recommendedTapeLengthMinutes', 'canRecordWithCurrentStock', 'preferredModelLabel'],
    )
    && isMousaOneDesktopId(item.draftId)
    && (item.origin === undefined || item.origin === 'mac_standalone' || item.origin === 'mousa_one')
    && isBoundedString(item.title, 240)
    && typeof item.status === 'string' && DRAFT_STATUSES.has(item.status)
    && typeof item.mode === 'string' && DRAFT_MODES.has(item.mode)
    && (item.format === 'cassette' || item.format === 'dat')
    && (item.tapeLengthMinutes === null || isValidMobileOneTapeLengthMinutes(item.tapeLengthMinutes))
    && (item.effectiveTapeLengthMinutes === undefined || item.effectiveTapeLengthMinutes === null || isValidMobileOneTapeLengthMinutes(item.effectiveTapeLengthMinutes))
    && (item.recommendedTapeLengthMinutes === undefined || item.recommendedTapeLengthMinutes === null || isValidMobileOneTapeLengthMinutes(item.recommendedTapeLengthMinutes))
    && (item.canRecordWithCurrentStock === undefined || typeof item.canRecordWithCurrentStock === 'boolean')
    && (item.preferredModelLabel === undefined || item.preferredModelLabel === null || isBoundedString(item.preferredModelLabel, 240))
    && typeof item.fit === 'string' && DRAFT_FITS.has(item.fit)
    && isNonNegInt(item.trackCount)
    && isNonNegInt(item.totalMusicMs)
    && isNonNegInt(item.issueCount)
    && (item.macMasterDraftId === null || isMousaOneDesktopId(item.macMasterDraftId))
    && (item.confirmedAtMs === null || isNonNegInt(item.confirmedAtMs))
    && isNonNegInt(item.updatedAtMs)
    && item.executionStarted === false
  );
}

export function isMousaOneDesktopRecordingDraftsResult(value: unknown): value is MousaOneDesktopRecordingDraftsResult {
  if (!closedKeys(value, ['schemaVersion', 'enabled', 'activeMemberId', 'items'])) return false;
  if (value.schemaVersion !== 1 || typeof value.enabled !== 'boolean' || !isBoundedString(value.activeMemberId, 160)) return false;
  if (!Array.isArray(value.items) || value.items.length > 100) return false;
  return value.items.every((item) => isMousaOneDesktopRecordingDraftSummary(item));
}

export function isMousaOneDesktopConfirmDraftRequest(value: unknown): value is MousaOneDesktopConfirmDraftRequest {
  return closedKeys(value, ['draftId', 'userConfirmed'])
    && isMousaOneDesktopId(value.draftId)
    && value.userConfirmed === true;
}

export function isMousaOneDesktopConfirmDraftResult(value: unknown): value is MousaOneDesktopConfirmDraftResult {
  return closedKeys(value, ['schemaVersion', 'draftId', 'macMasterDraftId', 'alreadyImported', 'trackCount', 'executionStarted'])
    && value.schemaVersion === 1
    && isMousaOneDesktopId(value.draftId)
    && isMousaOneDesktopId(value.macMasterDraftId)
    && typeof value.alreadyImported === 'boolean'
    && isNonNegInt(value.trackCount)
    && value.executionStarted === false;
}

const QUEUE_MODES = new Set<string>(['detached', 'active', 'exhausted']);
const QUEUE_REPEAT_MODES = new Set<string>(['off', 'all', 'one']);
const QUEUE_SHUFFLE_MODES = new Set<string>(['off', 'round']);
const QUEUE_ATTACH_REASONS = new Set<string>([
  'empty_queue',
  'entry_not_found',
  'track_unplayable',
  'output_unavailable',
  'queue_revision_conflict',
  'entries_revision_conflict',
  'entry_version_mismatch',
]);

function isNullableBoundedString(v: unknown, max: number): v is string | null {
  return v === null || isBoundedString(v, max);
}

function isQueueEntrySummary(value: unknown): value is MousaOneDesktopQueueEntrySummary {
  return closedKeys(value, [
    'entryId',
    'orderIndex',
    'roundIndex',
    'source',
    'trackId',
    'versionId',
    'contentRevision',
    'recordingId',
    'title',
    'artist',
    'album',
    'durationMs',
  ])
    && isBoundedString(value.entryId, 160)
    && isNonNegInt(value.orderIndex)
    && isNonNegInt(value.roundIndex)
    && (value.source === 'local' || value.source === 'netease')
    && isBoundedString(value.trackId, 256)
    && isBoundedString(value.versionId, 256)
    && isBoundedString(value.contentRevision, 256)
    && isNullableBoundedString(value.recordingId, 256)
    && isBoundedString(value.title, 300)
    && isBoundedString(value.artist, 300)
    && isBoundedString(value.album, 300)
    && (value.durationMs === null || isNonNegInt(value.durationMs));
}

export function isMousaOneDesktopQueueStatus(value: unknown): value is MousaOneDesktopQueueStatus {
  if (
    !closedKeys(
      value,
      [
        'attached',
        'mode',
        'datasetId',
        'memberId',
        'activeEntryId',
        'activeIndex',
        'activeTrackId',
        'queueRevision',
        'entriesRevision',
        'roundId',
        'totalEntries',
        'repeatMode',
        'shuffleMode',
        'lastSyncedPositionMs',
        'lastError',
      ],
      ['activeVersionId', 'activeContentRevision', 'stagedNextEntryId', 'stagedNextTrackId'],
    )
  ) {
    return false;
  }
  return (
    typeof value.attached === 'boolean'
    && typeof value.mode === 'string' && QUEUE_MODES.has(value.mode)
    && isNullableBoundedString(value.datasetId, 160)
    && isNullableBoundedString(value.memberId, 160)
    && isNullableBoundedString(value.activeEntryId, 160)
    && (value.activeIndex === null || isNonNegInt(value.activeIndex))
    && isNullableBoundedString(value.activeTrackId, 256)
    && (value.activeVersionId === undefined || isNullableBoundedString(value.activeVersionId, 256))
    && (value.activeContentRevision === undefined || isNullableBoundedString(value.activeContentRevision, 256))
    && (value.stagedNextEntryId === undefined || isNullableBoundedString(value.stagedNextEntryId, 160))
    && (value.stagedNextTrackId === undefined || isNullableBoundedString(value.stagedNextTrackId, 256))
    && isNullableBoundedString(value.queueRevision, 160)
    && isNullableBoundedString(value.entriesRevision, 160)
    && isNullableBoundedString(value.roundId, 160)
    && isNonNegInt(value.totalEntries)
    && (value.repeatMode === null || (typeof value.repeatMode === 'string' && QUEUE_REPEAT_MODES.has(value.repeatMode)))
    && (value.shuffleMode === null || (typeof value.shuffleMode === 'string' && QUEUE_SHUFFLE_MODES.has(value.shuffleMode)))
    && isNonNegInt(value.lastSyncedPositionMs)
    && isNullableBoundedString(value.lastError, 400)
  );
}

export function isMousaOneDesktopQueueResumeRequest(value: unknown): value is MousaOneDesktopQueueResumeRequest {
  if (!closedKeys(value, [], ['entryId', 'positionMs', 'expectedEntriesRevision'])) return false;
  if (value.entryId !== undefined && (typeof value.entryId !== 'string' || value.entryId.length === 0 || value.entryId.length > 128)) {
    return false;
  }
  if (value.positionMs !== undefined && !isNonNegInt(value.positionMs)) return false;
  if (
    value.expectedEntriesRevision !== undefined &&
    (typeof value.expectedEntriesRevision !== 'string' || value.expectedEntriesRevision.length === 0 || value.expectedEntriesRevision.length > 128)
  ) {
    return false;
  }
  return true;
}

export function isMousaOneDesktopQueueResumeResult(value: unknown): value is MousaOneDesktopQueueResumeResult {
  if (
    !closedKeys(
      value,
      ['ok', 'status'],
      ['reason', 'message', 'currentQueueRevision', 'currentEntriesRevision', 'currentRoundId', 'entry'],
    )
  ) {
    return false;
  }
  if (typeof value.ok !== 'boolean' || !isMousaOneDesktopQueueStatus(value.status)) return false;
  if (value.reason !== undefined && (typeof value.reason !== 'string' || !QUEUE_ATTACH_REASONS.has(value.reason))) return false;
  if (value.message !== undefined && !isBoundedString(value.message, 400)) return false;
  if (value.currentQueueRevision !== undefined && !isBoundedString(value.currentQueueRevision, 160)) return false;
  if (value.currentEntriesRevision !== undefined && !isBoundedString(value.currentEntriesRevision, 160)) return false;
  if (value.currentRoundId !== undefined && !isBoundedString(value.currentRoundId, 160)) return false;
  if (value.entry !== undefined && !isQueueEntrySummary(value.entry)) return false;
  return true;
}

export function isMousaOneDesktopQueueAdvanceResult(value: unknown): value is MousaOneDesktopQueueAdvanceResult {
  if (!closedKeys(value, ['ok', 'reachedEnd', 'skippedCount', 'status'], ['entry', 'message'])) return false;
  if (
    typeof value.ok !== 'boolean' ||
    typeof value.reachedEnd !== 'boolean' ||
    !isNonNegInt(value.skippedCount) ||
    !isMousaOneDesktopQueueStatus(value.status)
  ) {
    return false;
  }
  if (value.entry !== undefined && !isQueueEntrySummary(value.entry)) return false;
  if (value.message !== undefined && !isBoundedString(value.message, 400)) return false;
  return true;
}

export function isMousaOneDesktopRelayBindingState(value: unknown): value is MousaOneDesktopRelayBindingState {
  if (!closedKeys(value, ['schemaVersion', 'bound', 'candidates'])) return false;
  if (value.schemaVersion !== 1) return false;
  if (value.bound !== null) {
    if (!closedKeys(value.bound, ['targetId', 'zoneId', 'udn', 'displayName', 'updatedAtMs'])) return false;
    if (
      !isBoundedString(value.bound.targetId, 256) ||
      value.bound.targetId.trim().length === 0 ||
      !isNullableBoundedString(value.bound.zoneId, 256) ||
      !isNullableBoundedString(value.bound.udn, 256) ||
      !isNullableBoundedString(value.bound.displayName, 200) ||
      !isNonNegInt(value.bound.updatedAtMs)
    ) {
      return false;
    }
  }
  if (!Array.isArray(value.candidates) || value.candidates.length > 64) return false;
  return value.candidates.every((c) =>
    closedKeys(c, ['targetId', 'zoneId', 'udn', 'friendlyName', 'modelName', 'online'])
    && isBoundedString(c.targetId, 256) && c.targetId.trim().length > 0
    && isBoundedString(c.zoneId, 256)
    && isBoundedString(c.udn, 256)
    && isBoundedString(c.friendlyName, 200)
    && isBoundedString(c.modelName, 200)
    && typeof c.online === 'boolean',
  );
}

export function isMousaOneDesktopRelayBindingSetRequest(value: unknown): value is MousaOneDesktopRelayBindingSetRequest {
  if (!isPlain(value)) return false;
  if (Object.hasOwn(value, 'clear')) {
    return closedKeys(value, ['clear']) && value.clear === true;
  }
  if (!closedKeys(value, ['targetId'], ['zoneId', 'udn', 'displayName'])) return false;
  if (typeof value.targetId !== 'string' || value.targetId.trim().length === 0 || value.targetId.length > 256) return false;
  if (value.zoneId !== undefined && !isNullableBoundedString(value.zoneId, 256)) return false;
  if (value.udn !== undefined && !isNullableBoundedString(value.udn, 256)) return false;
  if (value.displayName !== undefined && !isNullableBoundedString(value.displayName, 200)) return false;
  return true;
}

function isTapeTrackInput(value: unknown): value is MousaOneDesktopTapeTrackInput {
  if (
    !closedKeys(
      value,
      ['trackId'],
      ['versionId', 'contentRevision', 'title', 'artists', 'album', 'durationMs'],
    )
  ) {
    return false;
  }
  if (typeof value.trackId !== 'string' || value.trackId.trim().length === 0 || value.trackId.length > 200) return false;
  if (value.versionId !== undefined && !isBoundedString(value.versionId, 200)) return false;
  if (value.contentRevision !== undefined && !isBoundedString(value.contentRevision, 200)) return false;
  if (value.title !== undefined && !isBoundedString(value.title, 240)) return false;
  if (value.album !== undefined && !isBoundedString(value.album, 240)) return false;
  if (value.artists !== undefined) {
    if (!Array.isArray(value.artists) || value.artists.length > 32 || !value.artists.every((a) => isBoundedString(a, 160))) {
      return false;
    }
  }
  if (value.durationMs !== undefined && value.durationMs !== null && !isNonNegInt(value.durationMs)) return false;
  return true;
}

export function isMousaOneDesktopCollectionTapesFilter(value: unknown): value is MousaOneDesktopCollectionTapesFilter {
  if (!closedKeys(value, [], ['lengthMinutes', 'modelId', 'brand', 'availableOnly', 'cursor', 'limit'])) return false;
  if (value.lengthMinutes !== undefined && value.lengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.lengthMinutes)) return false;
  if (value.modelId !== undefined && !isBoundedString(value.modelId, 160)) return false;
  if (value.brand !== undefined && !isBoundedString(value.brand, 160)) return false;
  if (value.availableOnly !== undefined && typeof value.availableOnly !== 'boolean') return false;
  if (value.cursor !== undefined && !isNullableBoundedString(value.cursor, 512)) return false;
  if (value.limit !== undefined && (!isNonNegInt(value.limit) || value.limit < 1 || value.limit > MOBILE_ONE_LIMITS.maxCollectionTapesPageSize)) {
    return false;
  }
  return true;
}

export function isMousaOneDesktopCollectionTapesResult(value: unknown): value is MousaOneDesktopCollectionTapesResult {
  if (
    !closedKeys(
      value,
      [
        'schemaVersion',
        'collectionRevision',
        'collectionAuthorized',
        'stockMutated',
        'totalModels',
        'totalAvailableBlankCopies',
        'items',
        'nextCursor',
        'hasMore',
      ],
      ['filteredTotal'],
    )
  ) {
    return false;
  }
  return (
    value.schemaVersion === 1
    && isNullableBoundedString(value.collectionRevision, 160)
    && typeof value.collectionAuthorized === 'boolean'
    && value.stockMutated === false
    && isNonNegInt(value.totalModels)
    && (value.filteredTotal === undefined || isNonNegInt(value.filteredTotal))
    && isNonNegInt(value.totalAvailableBlankCopies)
    && Array.isArray(value.items)
    && value.items.length <= MOBILE_ONE_LIMITS.maxCollectionTapesPageSize
    && isNullableBoundedString(value.nextCursor, 512)
    && typeof value.hasMore === 'boolean'
  );
}

export function isMousaOneDesktopTapePlanPreviewRequest(value: unknown): value is MousaOneDesktopTapePlanPreviewRequest {
  if (
    !closedKeys(
      value,
      ['format', 'tapeLengthMinutes', 'tracks'],
      ['explicitSplitAfter', 'leadInMs', 'tailMs', 'defaultGapMs', 'preferredCollection'],
    )
  ) {
    return false;
  }
  if (value.format !== 'cassette' && value.format !== 'dat') return false;
  if (value.tapeLengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.tapeLengthMinutes)) return false;
  if (value.explicitSplitAfter !== undefined && value.explicitSplitAfter !== null && (!isNonNegInt(value.explicitSplitAfter) || value.explicitSplitAfter < 1)) {
    return false;
  }
  if (value.leadInMs !== undefined && (!isNonNegInt(value.leadInMs) || value.leadInMs > 120_000)) return false;
  if (value.tailMs !== undefined && (!isNonNegInt(value.tailMs) || value.tailMs > 120_000)) return false;
  if (value.defaultGapMs !== undefined && (!isNonNegInt(value.defaultGapMs) || value.defaultGapMs > 60_000)) return false;
  if (value.preferredCollection !== undefined && value.preferredCollection !== null && !isMobileOneCollectionTapePreference(value.preferredCollection)) {
    return false;
  }
  if (!Array.isArray(value.tracks) || value.tracks.length === 0 || value.tracks.length > MOBILE_ONE_LIMITS.maxRecordingDraftTracks) {
    return false;
  }
  if (
    value.explicitSplitAfter !== undefined &&
    value.explicitSplitAfter !== null &&
    value.explicitSplitAfter > value.tracks.length
  ) {
    return false;
  }
  return value.tracks.every((t) => isTapeTrackInput(t));
}

export function isMousaOneDesktopTapePlanPreviewResult(value: unknown): value is MousaOneDesktopTapePlanPreviewResult {
  if (!closedKeys(value, ['schemaVersion', 'stockMutated', 'collectionRevision', 'collectionAuthorized', 'plan'])) return false;
  return (
    value.schemaVersion === 1
    && value.stockMutated === false
    && isNullableBoundedString(value.collectionRevision, 160)
    && typeof value.collectionAuthorized === 'boolean'
    && isPlain(value.plan)
    && typeof value.plan.fit === 'string' && DRAFT_FITS.has(value.plan.fit)
  );
}

export function isMousaOneDesktopCreateTapeDraftRequest(value: unknown): value is MousaOneDesktopCreateTapeDraftRequest {
  if (
    !closedKeys(
      value,
      ['title', 'format', 'tapeLengthMinutes', 'tracks'],
      ['clientOperationId', 'mode', 'explicitSplitAfter', 'leadInMs', 'tailMs', 'defaultGapMs', 'preferredCollection', 'sourcePlaylistId', 'sourcePlaylistRevision'],
    )
  ) {
    return false;
  }
  if (value.clientOperationId !== undefined && !isMousaOneDesktopId(value.clientOperationId)) return false;
  if (!isBoundedString(value.title, 240) || value.title.trim().length === 0) return false;
  if (value.format !== 'cassette' && value.format !== 'dat') return false;
  if (value.tapeLengthMinutes !== null && !isValidMobileOneTapeLengthMinutes(value.tapeLengthMinutes)) return false;
  if (value.mode !== undefined && value.mode !== 'save_draft' && value.mode !== 'submit_for_recording') return false;
  if (value.explicitSplitAfter !== undefined && value.explicitSplitAfter !== null && (!isNonNegInt(value.explicitSplitAfter) || value.explicitSplitAfter < 1)) {
    return false;
  }
  if (value.leadInMs !== undefined && (!isNonNegInt(value.leadInMs) || value.leadInMs > 120_000)) return false;
  if (value.tailMs !== undefined && (!isNonNegInt(value.tailMs) || value.tailMs > 120_000)) return false;
  if (value.defaultGapMs !== undefined && (!isNonNegInt(value.defaultGapMs) || value.defaultGapMs > 60_000)) return false;
  if (value.preferredCollection !== undefined && value.preferredCollection !== null && !isMobileOneCollectionTapePreference(value.preferredCollection)) {
    return false;
  }
  if (value.sourcePlaylistId !== undefined && !isNullableBoundedString(value.sourcePlaylistId, 160)) return false;
  if (value.sourcePlaylistRevision !== undefined && !isNullableBoundedString(value.sourcePlaylistRevision, 160)) return false;
  if (!Array.isArray(value.tracks) || value.tracks.length === 0 || value.tracks.length > MOBILE_ONE_LIMITS.maxRecordingDraftTracks) {
    return false;
  }
  if (
    value.explicitSplitAfter !== undefined &&
    value.explicitSplitAfter !== null &&
    value.explicitSplitAfter > value.tracks.length
  ) {
    return false;
  }
  return value.tracks.every((t) => isTapeTrackInput(t));
}

export function isMousaOneDesktopCreateTapeDraftResult(value: unknown): value is MousaOneDesktopCreateTapeDraftResult {
  if (!closedKeys(value, ['schemaVersion', 'stockMutated', 'executionStarted', 'draft', 'plan'])) return false;
  return (
    value.schemaVersion === 1
    && value.stockMutated === false
    && value.executionStarted === false
    && isMousaOneDesktopRecordingDraftSummary(value.draft)
    && isPlain(value.plan)
    && typeof value.plan.fit === 'string' && DRAFT_FITS.has(value.plan.fit)
  );
}

export function isMousaOneDesktopSavedPlaylistsResult(value: unknown): value is MousaOneDesktopSavedPlaylistsResult {
  if (!closedKeys(value, ['schemaVersion', 'enabled', 'activeMemberId', 'items'])) return false;
  return (
    value.schemaVersion === 1
    && typeof value.enabled === 'boolean'
    && isBoundedString(value.activeMemberId, 160)
    && Array.isArray(value.items)
    && value.items.length <= 200
  );
}

export function isMousaOneDesktopUpdateSavedPlaylistRequest(value: unknown): value is MousaOneDesktopUpdateSavedPlaylistRequest {
  if (!closedKeys(value, ['playlistId', 'expectedPlaylistRevision'], ['title', 'description', 'tracks'])) return false;
  if (!isMousaOneDesktopId(value.playlistId) || !isBoundedString(value.expectedPlaylistRevision, 160) || value.expectedPlaylistRevision.trim().length === 0) {
    return false;
  }
  if (value.title !== undefined && (!isBoundedString(value.title, 200) || value.title.trim().length === 0)) return false;
  if (value.description !== undefined && !isBoundedString(value.description, 1000)) return false;
  if (value.tracks !== undefined) {
    if (!Array.isArray(value.tracks) || value.tracks.length === 0 || value.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks) {
      return false;
    }
    if (!value.tracks.every((t) => isTapeTrackInput(t))) return false;
  }
  return value.title !== undefined || value.description !== undefined || value.tracks !== undefined;
}

export function isMousaOneDesktopUpdateSavedPlaylistResult(value: unknown): value is MousaOneDesktopUpdateSavedPlaylistResult {
  return (
    closedKeys(value, ['schemaVersion', 'playlist'])
    && value.schemaVersion === 1
    && isPlain(value.playlist)
    && isMousaOneDesktopId(value.playlist.playlistId)
    && isBoundedString(value.playlist.playlistRevision, 160)
  );
}
