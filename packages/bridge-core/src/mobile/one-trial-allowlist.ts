import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const ONE_TRIAL_ALLOWLIST_FILENAME = 'mousa-one-trial-allowlist.v1.json' as const;
export const ONE_TRIAL_ALLOWLIST_STATUS_FILENAME = 'mousa-one-trial-allowlist.status.v1.json' as const;
export const ONE_TRIAL_ALLOWLIST_ENV_VAR = 'MOUSA_ONE_TRIAL_ALLOWLIST_FILE' as const;
export const ONE_TRIAL_ALLOWLIST_MODE = 'strict_allowlist_v1' as const;
export const ONE_TRIAL_ALLOWLIST_MAX_ENTRIES = 6 as const;
export const ONE_TRIAL_ALLOWLIST_MAX_FILE_BYTES = 64 * 1024;
export const ONE_TRIAL_ALLOWLIST_RETENTION_REF_ID = 'trial-allowlist:v1' as const;

const LOWER_SHA256_RE = /^[0-9a-f]{64}$/u;
const TRACK_UUID_EXTRACT_RE =
  /^(?:mt|lt):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[0-9a-f-]+$/iu;

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'mode',
  'enabled',
  'datasetId',
  'maxEntries',
  'allowedMemberIds',
  'blockAutomaticHeartSync',
  'allowOnlyEssentialReceipts',
  'entries',
  'createdAt',
  'note',
]);

const ALLOWED_ENTRY_KEYS = new Set([
  'slot',
  'localTrackUuid',
  'assetId',
  'fileRevision',
  'versionId',
  'contentRevision',
  'trackId',
  'recordingId',
  'expectedSha256',
  'expectedByteSize',
  'expectedTotalFrames',
]);

export interface OneTrialAllowlistEntry {
  readonly slot: number;
  readonly localTrackUuid: string;
  readonly assetId: string;
  readonly fileRevision: string;
  readonly versionId: string | null;
  readonly contentRevision: string | null;
  readonly trackId: string | null;
  readonly recordingId: string | null;
  readonly expectedSha256: string | null;
  readonly expectedByteSize: number | null;
  readonly expectedTotalFrames: number | null;
}

export interface OneTrialAllowlistPolicy {
  readonly schemaVersion: 1;
  readonly mode: typeof ONE_TRIAL_ALLOWLIST_MODE;
  readonly datasetId: string;
  readonly maxEntries: number;
  readonly allowedMemberIds: readonly string[];
  readonly blockAutomaticHeartSync: true;
  readonly allowOnlyEssentialReceipts: true;
  readonly createdAtMs: number;
  readonly entries: readonly OneTrialAllowlistEntry[];
  readonly policySha256: string;
}

export interface OneTrialAllowlistCapabilitySummary {
  readonly active: boolean;
  readonly valid: boolean;
  readonly mode: 'unrestricted' | typeof ONE_TRIAL_ALLOWLIST_MODE;
  readonly maxEntries: number | null;
  readonly entryCount: number | null;
  readonly policySha256: string | null;
  readonly writeProtected: boolean;
  readonly autoHeartSyncBlocked: boolean;
}

export interface OneTrialAllowlistCatalogIdentityCandidate {
  readonly datasetId: string;
  readonly source: 'local' | 'netease';
  readonly isCueSegment: boolean;
  readonly trackId: string;
  readonly localTrackUuid: string | null;
  readonly assetId: string | null;
  readonly fileRevision: string | null;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly recordingId?: string | null;
}

export type OneTrialAllowlistEvaluation =
  | {
      readonly state: 'unrestricted';
      readonly summary: OneTrialAllowlistCapabilitySummary;
    }
  | {
      readonly state: 'active';
      readonly policy: OneTrialAllowlistPolicy;
      readonly summary: OneTrialAllowlistCapabilitySummary;
    }
  | {
      readonly state: 'invalid_fail_closed';
      readonly reason: string;
      readonly summary: OneTrialAllowlistCapabilitySummary;
    };

export interface OneTrialAllowlistController {
  evaluate(datasetId: string | null): OneTrialAllowlistEvaluation;
  getConfiguredFilePath(): string | null;
  getStatusFilePath(): string | null;
}

function isNonEmptyBoundedString(v: unknown, maxLen = 256): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.trim() === v && v.length <= maxLen;
}

function isOptionalBoundedString(v: unknown, maxLen = 256): v is string | null | undefined {
  return v === undefined || v === null || isNonEmptyBoundedString(v, maxLen);
}

function isOptionalPositiveSafeInt(v: unknown): v is number | null | undefined {
  return v === undefined || v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v > 0);
}

export function extractRequestedTrackUuid(rawTrackId: string): string {
  const trimmed = rawTrackId.trim();
  const mtMatch = TRACK_UUID_EXTRACT_RE.exec(trimmed);
  if (mtMatch?.[1]) return mtMatch[1];
  if (trimmed.startsWith('local:')) return trimmed.slice('local:'.length).trim();
  if (trimmed.startsWith('local-track:')) return trimmed.slice('local-track:'.length).trim();
  if (trimmed.startsWith('source-track:')) return trimmed.slice('source-track:'.length).trim();
  return trimmed;
}

export function computeOneTrialAllowlistPolicySha256(input: {
  datasetId: string;
  maxEntries: number;
  allowedMemberIds: readonly string[];
  entries: readonly OneTrialAllowlistEntry[];
}): string {
  const canonical = {
    schemaVersion: 1,
    mode: ONE_TRIAL_ALLOWLIST_MODE,
    datasetId: input.datasetId,
    maxEntries: input.maxEntries,
    allowedMemberIds: [...input.allowedMemberIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    entries: [...input.entries]
      .map((e) => ({
        localTrackUuid: e.localTrackUuid,
        assetId: e.assetId,
        fileRevision: e.fileRevision,
        versionId: e.versionId,
        contentRevision: e.contentRevision,
        trackId: e.trackId,
        recordingId: e.recordingId,
        expectedSha256: e.expectedSha256,
        expectedByteSize: e.expectedByteSize,
        expectedTotalFrames: e.expectedTotalFrames,
      }))
      .sort((a, b) => {
        if (a.localTrackUuid !== b.localTrackUuid) return a.localTrackUuid < b.localTrackUuid ? -1 : 1;
        if (a.assetId !== b.assetId) return a.assetId < b.assetId ? -1 : 1;
        return a.fileRevision < b.fileRevision ? -1 : a.fileRevision > b.fileRevision ? 1 : 0;
      }),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function parseAndValidateOneTrialAllowlistJson(
  rawText: string,
  expectedDatasetId: string | null,
): { ok: true; policy: OneTrialAllowlistPolicy } | { ok: false; reason: string } {
  if (Buffer.byteLength(rawText, 'utf8') > ONE_TRIAL_ALLOWLIST_MAX_FILE_BYTES) {
    return { ok: false, reason: 'file_too_large' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'root_not_object' };
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return { ok: false, reason: `unknown_top_level_key:${key}` };
    }
  }
  if (obj.schemaVersion !== 1) {
    return { ok: false, reason: 'unsupported_schema_version' };
  }
  if (obj.mode !== ONE_TRIAL_ALLOWLIST_MODE) {
    return { ok: false, reason: 'invalid_mode' };
  }
  if (obj.enabled !== true) {
    return { ok: false, reason: 'allowlist_not_enabled' };
  }
  if (!isNonEmptyBoundedString(obj.datasetId, 128)) {
    return { ok: false, reason: 'invalid_dataset_id' };
  }
  if (expectedDatasetId !== null && obj.datasetId !== expectedDatasetId) {
    return { ok: false, reason: 'dataset_id_mismatch' };
  }
  const rawMax = obj.maxEntries ?? ONE_TRIAL_ALLOWLIST_MAX_ENTRIES;
  if (
    typeof rawMax !== 'number' ||
    !Number.isSafeInteger(rawMax) ||
    rawMax < 1 ||
    rawMax > ONE_TRIAL_ALLOWLIST_MAX_ENTRIES
  ) {
    return { ok: false, reason: 'invalid_max_entries' };
  }
  if (obj.blockAutomaticHeartSync !== undefined && obj.blockAutomaticHeartSync !== true) {
    return { ok: false, reason: 'automatic_heart_sync_must_be_blocked' };
  }
  if (obj.allowOnlyEssentialReceipts !== undefined && obj.allowOnlyEssentialReceipts !== true) {
    return { ok: false, reason: 'write_protection_must_be_enabled' };
  }

  let allowedMemberIds: string[] = ['owner'];
  if (obj.allowedMemberIds !== undefined) {
    if (
      !Array.isArray(obj.allowedMemberIds) ||
      obj.allowedMemberIds.length === 0 ||
      obj.allowedMemberIds.length > 8
    ) {
      return { ok: false, reason: 'invalid_allowed_member_ids' };
    }
    const memberSet = new Set<string>();
    for (const m of obj.allowedMemberIds) {
      if (!isNonEmptyBoundedString(m, 64) || memberSet.has(m)) {
        return { ok: false, reason: 'invalid_or_duplicate_member_id' };
      }
      memberSet.add(m);
    }
    allowedMemberIds = [...memberSet];
  }

  let createdAtMs = 0;
  if (obj.createdAt !== undefined) {
    if (typeof obj.createdAt === 'number' && Number.isSafeInteger(obj.createdAt) && obj.createdAt >= 0) {
      createdAtMs = obj.createdAt;
    } else if (typeof obj.createdAt === 'string') {
      const ms = Date.parse(obj.createdAt);
      if (!Number.isFinite(ms) || ms < 0) return { ok: false, reason: 'invalid_created_at' };
      createdAtMs = Math.trunc(ms);
    } else {
      return { ok: false, reason: 'invalid_created_at' };
    }
  }
  if (obj.note !== undefined && (typeof obj.note !== 'string' || obj.note.length > 256)) {
    return { ok: false, reason: 'invalid_note' };
  }

  if (!Array.isArray(obj.entries) || obj.entries.length === 0 || obj.entries.length > rawMax) {
    return { ok: false, reason: 'invalid_entries_count' };
  }

  const seenSlots = new Set<number>();
  const seenUuids = new Set<string>();
  const seenAssets = new Set<string>();
  const seenVersionIds = new Set<string>();
  const seenTrackIds = new Set<string>();
  const seenSha256s = new Set<string>();
  const normalizedEntries: OneTrialAllowlistEntry[] = [];

  for (let i = 0; i < obj.entries.length; i += 1) {
    const rawEntry = obj.entries[i];
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      return { ok: false, reason: 'entry_not_object' };
    }
    const e = rawEntry as Record<string, unknown>;
    for (const key of Object.keys(e)) {
      if (!ALLOWED_ENTRY_KEYS.has(key)) {
        return { ok: false, reason: `unknown_entry_key:${key}` };
      }
    }
    const slot = e.slot ?? i + 1;
    if (
      typeof slot !== 'number' ||
      !Number.isSafeInteger(slot) ||
      slot < 1 ||
      slot > rawMax ||
      seenSlots.has(slot)
    ) {
      return { ok: false, reason: 'invalid_or_duplicate_slot' };
    }
    seenSlots.add(slot);

    if (
      !isNonEmptyBoundedString(e.localTrackUuid, 128) ||
      !isNonEmptyBoundedString(e.assetId, 128) ||
      !isNonEmptyBoundedString(e.fileRevision, 128)
    ) {
      return { ok: false, reason: 'entry_missing_core_identity' };
    }
    if (
      !isOptionalBoundedString(e.versionId, 256) ||
      !isOptionalBoundedString(e.contentRevision, 256) ||
      !isOptionalBoundedString(e.trackId, 256) ||
      !isOptionalBoundedString(e.recordingId, 256)
    ) {
      return { ok: false, reason: 'entry_invalid_optional_string' };
    }
    const versionId = e.versionId ?? null;
    const contentRevision = e.contentRevision ?? null;
    const trackId = e.trackId ?? null;
    const recordingId = e.recordingId ?? null;

    if ((versionId === null) !== (contentRevision === null)) {
      return { ok: false, reason: 'entry_partial_version_pin' };
    }

    let expectedSha256: string | null = null;
    if (e.expectedSha256 !== undefined && e.expectedSha256 !== null) {
      if (typeof e.expectedSha256 !== 'string' || !LOWER_SHA256_RE.test(e.expectedSha256)) {
        return { ok: false, reason: 'entry_invalid_sha256' };
      }
      expectedSha256 = e.expectedSha256;
    }
    if (!isOptionalPositiveSafeInt(e.expectedByteSize) || !isOptionalPositiveSafeInt(e.expectedTotalFrames)) {
      return { ok: false, reason: 'entry_invalid_numeric_pin' };
    }
    const expectedByteSize = e.expectedByteSize ?? null;
    const expectedTotalFrames = e.expectedTotalFrames ?? null;

    const hasVersionPin = versionId !== null && contentRevision !== null;
    const hasContentDigestPin = expectedSha256 !== null && expectedByteSize !== null;
    if (!hasVersionPin && !hasContentDigestPin) {
      return { ok: false, reason: 'entry_missing_edition_or_digest_pin' };
    }

    if (seenUuids.has(e.localTrackUuid)) return { ok: false, reason: 'duplicate_local_track_uuid' };
    seenUuids.add(e.localTrackUuid);
    if (seenAssets.has(e.assetId)) return { ok: false, reason: 'duplicate_asset_id' };
    seenAssets.add(e.assetId);
    if (versionId !== null) {
      if (seenVersionIds.has(versionId)) return { ok: false, reason: 'duplicate_version_id' };
      seenVersionIds.add(versionId);
    }
    if (trackId !== null) {
      if (seenTrackIds.has(trackId)) return { ok: false, reason: 'duplicate_track_id' };
      seenTrackIds.add(trackId);
    }
    if (expectedSha256 !== null) {
      if (seenSha256s.has(expectedSha256)) return { ok: false, reason: 'duplicate_expected_sha256' };
      seenSha256s.add(expectedSha256);
    }

    normalizedEntries.push({
      slot,
      localTrackUuid: e.localTrackUuid,
      assetId: e.assetId,
      fileRevision: e.fileRevision,
      versionId,
      contentRevision,
      trackId,
      recordingId,
      expectedSha256,
      expectedByteSize,
      expectedTotalFrames,
    });
  }

  normalizedEntries.sort((a, b) => a.slot - b.slot);
  const policySha256 = computeOneTrialAllowlistPolicySha256({
    datasetId: obj.datasetId,
    maxEntries: rawMax,
    allowedMemberIds,
    entries: normalizedEntries,
  });

  return {
    ok: true,
    policy: {
      schemaVersion: 1,
      mode: ONE_TRIAL_ALLOWLIST_MODE,
      datasetId: obj.datasetId,
      maxEntries: rawMax,
      allowedMemberIds,
      blockAutomaticHeartSync: true,
      allowOnlyEssentialReceipts: true,
      createdAtMs,
      entries: normalizedEntries,
      policySha256,
    },
  };
}

export function isMemberAllowedByTrialPolicy(policy: OneTrialAllowlistPolicy, memberId: string): boolean {
  return policy.allowedMemberIds.includes(memberId);
}

/**
 * Identity-first pre-filter BEFORE querying catalog or touching disk.
 * Returns the candidate allowlist entry if and only if the requested ID can refer to an allowlisted item.
 */
export function findTrialAllowlistEntryByRequestedTrackId(
  policy: OneTrialAllowlistPolicy,
  rawTrackId: string,
): OneTrialAllowlistEntry | null {
  const trimmed = rawTrackId.trim();
  if (!trimmed) return null;
  const extractedUuid = extractRequestedTrackUuid(trimmed);
  for (const entry of policy.entries) {
    if (entry.trackId !== null) {
      if (trimmed === entry.trackId || trimmed === entry.localTrackUuid) {
        return entry;
      }
      continue;
    }
    if (extractedUuid === entry.localTrackUuid) {
      return entry;
    }
  }
  return null;
}

/**
 * Strict exact-identity match against catalog track metadata BEFORE any file open / header probe / loudness read.
 */
export function matchCatalogTrackToTrialAllowlist(
  policy: OneTrialAllowlistPolicy,
  track: OneTrialAllowlistCatalogIdentityCandidate,
): OneTrialAllowlistEntry | null {
  if (track.datasetId !== policy.datasetId || track.source !== 'local' || track.isCueSegment) {
    return null;
  }
  if (!track.localTrackUuid || !track.assetId || !track.fileRevision) {
    return null;
  }
  for (const entry of policy.entries) {
    if (entry.localTrackUuid !== track.localTrackUuid) continue;
    if (entry.assetId !== track.assetId) return null;
    if (entry.fileRevision !== track.fileRevision) return null;
    if (entry.versionId !== null && track.versionId !== entry.versionId) return null;
    if (entry.contentRevision !== null && track.contentRevision !== entry.contentRevision) return null;
    if (entry.trackId !== null && track.trackId !== entry.trackId) return null;
    if (entry.recordingId !== null && (track.recordingId ?? null) !== entry.recordingId) return null;
    return entry;
  }
  return null;
}

/**
 * Verifies post-stat / post-digest original evidence against any pinned digest/size/frames in the allowlist entry.
 */
export function verifyOriginalEvidenceAgainstAllowlistEntry(
  entry: OneTrialAllowlistEntry,
  evidence: {
    sha256?: string | null;
    byteSize?: number | null;
    totalFrames?: number | null;
  },
): { ok: true } | { ok: false; reason: string } {
  if (entry.expectedSha256 !== null && evidence.sha256 !== undefined) {
    if (evidence.sha256 !== entry.expectedSha256) {
      return { ok: false, reason: 'trial_allowlist_sha256_mismatch' };
    }
  }
  if (entry.expectedByteSize !== null && evidence.byteSize !== undefined) {
    if (evidence.byteSize !== entry.expectedByteSize) {
      return { ok: false, reason: 'trial_allowlist_byte_size_mismatch' };
    }
  }
  if (
    entry.expectedTotalFrames !== null &&
    evidence.totalFrames !== undefined &&
    evidence.totalFrames !== null &&
    evidence.totalFrames !== entry.expectedTotalFrames
  ) {
    return { ok: false, reason: 'trial_allowlist_total_frames_mismatch' };
  }
  return { ok: true };
}

const UNRESTRICTED_SUMMARY: OneTrialAllowlistCapabilitySummary = Object.freeze({
  active: false,
  valid: true,
  mode: 'unrestricted',
  maxEntries: null,
  entryCount: null,
  policySha256: null,
  writeProtected: false,
  autoHeartSyncBlocked: false,
});

function invalidSummary(): OneTrialAllowlistCapabilitySummary {
  return {
    active: true,
    valid: false,
    mode: ONE_TRIAL_ALLOWLIST_MODE,
    maxEntries: ONE_TRIAL_ALLOWLIST_MAX_ENTRIES,
    entryCount: 0,
    policySha256: null,
    writeProtected: true,
    autoHeartSyncBlocked: true,
  };
}

function writeAnonymousStatusFile(
  statusFilePath: string,
  payload: Record<string, string | number | boolean | null>,
): void {
  const dir = path.dirname(statusFilePath);
  const tmpPath = path.join(dir, `.mousa-one-allowlist-status.${randomUUID()}.tmp`);
  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    created = true;
    writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, statusFilePath);
    created = false;
  } catch {
    // Non-fatal: fail-closed enforcement is in-memory and never depends on status file writeability.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (created) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}

export function createOneTrialAllowlistController(options: {
  readonly dataDirectory?: string | null;
  readonly explicitFilePath?: string | null;
  readonly writeStatusSnapshot?: boolean;
  readonly appVersion?: string | null;
  readonly buildVersion?: string | null;
}): OneTrialAllowlistController {
  const envOverride = process.env[ONE_TRIAL_ALLOWLIST_ENV_VAR]?.trim() || null;
  const resolvedExplicit = options.explicitFilePath?.trim() || envOverride;
  const requireFilePresence = Boolean(resolvedExplicit);
  const targetFilePath =
    resolvedExplicit ??
    (options.dataDirectory ? path.join(options.dataDirectory, ONE_TRIAL_ALLOWLIST_FILENAME) : null);
  const statusFilePath =
    options.writeStatusSnapshot !== false && options.dataDirectory
      ? path.join(options.dataDirectory, ONE_TRIAL_ALLOWLIST_STATUS_FILENAME)
      : null;

  let cachedStatKey: string | null = null;
  let cachedDatasetId: string | null = null;
  let cachedEval: OneTrialAllowlistEvaluation | null = null;
  let lastWrittenStatusKey: string | null = null;
  const startedAtIso = new Date().toISOString();

  function maybePersistStatus(datasetId: string | null, evaluation: OneTrialAllowlistEvaluation): void {
    if (!statusFilePath) return;
    const statusKey = JSON.stringify([
      datasetId,
      evaluation.state,
      evaluation.state === 'invalid_fail_closed' ? evaluation.reason : null,
      evaluation.summary.policySha256,
      evaluation.summary.entryCount,
    ]);
    if (statusKey === lastWrittenStatusKey) return;
    lastWrittenStatusKey = statusKey;
    writeAnonymousStatusFile(statusFilePath, {
      schemaVersion: 1,
      pid: process.pid,
      appVersion: options.appVersion ?? null,
      buildVersion: options.buildVersion ?? null,
      startedAt: startedAtIso,
      evaluatedAt: new Date().toISOString(),
      datasetId,
      state: evaluation.state,
      active: evaluation.summary.active,
      valid: evaluation.summary.valid,
      failClosed: evaluation.state === 'invalid_fail_closed',
      mode: evaluation.summary.mode,
      maxEntries: evaluation.summary.maxEntries,
      entryCount: evaluation.summary.entryCount,
      policySha256: evaluation.summary.policySha256,
      writeProtected: evaluation.summary.writeProtected,
      autoHeartSyncBlocked: evaluation.summary.autoHeartSyncBlocked,
      errorReason: evaluation.state === 'invalid_fail_closed' ? evaluation.reason : null,
    });
  }

  function evaluate(datasetId: string | null): OneTrialAllowlistEvaluation {
    if (!targetFilePath) {
      const result: OneTrialAllowlistEvaluation = { state: 'unrestricted', summary: UNRESTRICTED_SUMMARY };
      maybePersistStatus(datasetId, result);
      return result;
    }

    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(targetFilePath, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' && !requireFilePresence) {
        cachedStatKey = null;
        cachedDatasetId = datasetId;
        cachedEval = { state: 'unrestricted', summary: UNRESTRICTED_SUMMARY };
        maybePersistStatus(datasetId, cachedEval);
        return cachedEval;
      }
      const fail: OneTrialAllowlistEvaluation = {
        state: 'invalid_fail_closed',
        reason: code === 'ENOENT' ? 'required_allowlist_file_missing' : 'allowlist_stat_failed',
        summary: invalidSummary(),
      };
      cachedStatKey = null;
      cachedDatasetId = datasetId;
      cachedEval = fail;
      maybePersistStatus(datasetId, fail);
      return fail;
    }

    const statKey = `${lst.dev}:${lst.ino}:${lst.size}:${lst.mtimeNs}:${lst.ctimeNs}:${lst.mode}:${lst.nlink}:${lst.uid}`;
    if (cachedEval && cachedStatKey === statKey && cachedDatasetId === datasetId) {
      return cachedEval;
    }

    const failWith = (reason: string): OneTrialAllowlistEvaluation => {
      const fail: OneTrialAllowlistEvaluation = {
        state: 'invalid_fail_closed',
        reason,
        summary: invalidSummary(),
      };
      cachedStatKey = statKey;
      cachedDatasetId = datasetId;
      cachedEval = fail;
      maybePersistStatus(datasetId, fail);
      return fail;
    };

    if (lst.isSymbolicLink() || !lst.isFile()) {
      return failWith('allowlist_must_be_regular_file');
    }
    if (lst.nlink !== 1n) {
      return failWith('allowlist_hardlink_forbidden');
    }
    if (typeof process.getuid === 'function' && Number(lst.uid) !== process.getuid()) {
      return failWith('allowlist_owner_mismatch');
    }
    if ((Number(lst.mode) & 0o077) !== 0) {
      return failWith('allowlist_permissions_too_open');
    }
    if (lst.size <= 0n || lst.size > BigInt(ONE_TRIAL_ALLOWLIST_MAX_FILE_BYTES)) {
      return failWith('allowlist_size_out_of_bounds');
    }

    let rawText: string;
    let fd: number | null = null;
    try {
      fd = openSync(targetFilePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const fst = fstatSync(fd, { bigint: true });
      if (
        !fst.isFile() ||
        fst.dev !== lst.dev ||
        fst.ino !== lst.ino ||
        fst.size !== lst.size ||
        fst.mtimeNs !== lst.mtimeNs ||
        fst.uid !== lst.uid ||
        (Number(fst.mode) & 0o077) !== 0
      ) {
        return failWith('allowlist_changed_during_open');
      }
      rawText = readFileSync(fd, 'utf8');
    } catch {
      return failWith('allowlist_read_failed');
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }

    const parsed = parseAndValidateOneTrialAllowlistJson(rawText, datasetId);
    if (!parsed.ok) {
      return failWith(parsed.reason);
    }

    const activeEval: OneTrialAllowlistEvaluation = {
      state: 'active',
      policy: parsed.policy,
      summary: {
        active: true,
        valid: true,
        mode: ONE_TRIAL_ALLOWLIST_MODE,
        maxEntries: parsed.policy.maxEntries,
        entryCount: parsed.policy.entries.length,
        policySha256: parsed.policy.policySha256,
        writeProtected: true,
        autoHeartSyncBlocked: true,
      },
    };
    cachedStatKey = statKey;
    cachedDatasetId = datasetId;
    cachedEval = activeEval;
    maybePersistStatus(datasetId, activeEval);
    return activeEval;
  }

  return {
    evaluate,
    getConfiguredFilePath: () => targetFilePath,
    getStatusFilePath: () => statusFilePath,
  };
}
