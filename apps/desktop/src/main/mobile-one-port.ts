import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AudioTrackLoudnessResult,
  LocalMetadata,
  LocalMetadataObservation,
  LocalMetadataOverride,
  MobileOneAddedAtSource,
  MobileOneArtworkMeta,
  MobileOneLyricsLine,
  MobileOneLyricsMeta,
  MobileOneUnifiedSearchArtist,
  MousaHeartPlaylistEntry,
  MousaHeartPlaylistPage,
  MousaHeartToggleRequest,
  MousaHeartToggleResult,
} from '@music-bridge/contracts';
import { findActiveCollectionDatabaseFile } from '../../../../packages/bridge-core/src/audio-engine/local-loudness-candidates.js';
import {
  LOCAL_LIBRARY_MANAGEMENT_OPERATION,
  assertLocalLibraryManagementComplete,
  copyLocalLibraryManagementProjection,
  emptyLocalLibraryManagementProjection,
  projectLocalLibraryManagementEvent,
  readLocalLibraryManagementEvent,
  type LocalLibraryManagementProjection,
} from '../../../../packages/bridge-core/src/collection/local-library-workbench/owner-journal.js';
import {
  classifyOneOriginalFormat,
  evaluateOneSourceRootOnlineSync,
  isOneSourceFileSignatureCompatibleWithRoot,
  parseOneSourceRootIdentity,
  type OneSourceRootIdentity,
} from '../../../../packages/bridge-core/src/mobile/one-original-service.js';
import {
  probeOriginalAudioHeaderFromAuthorizedPathSync,
  type OneAudioHeaderProbeResult,
} from '../../../../packages/bridge-core/src/mobile/one-audio-header.js';
import {
  computeRecordingIdentity,
  computeWorkKey,
  stripVersionParentheticals,
} from '../../../../packages/bridge-core/src/recommendations/recording-identity.js';
import type {
  MobileOneCatalogTrackRecord,
  MobileOneLocalSearchAlbumHit,
  MobileOneLocalSearchPageResult,
  MobileOneLoudnessLookupRecord,
  MobileOnePort,
  MobileOneRecentReleaseEntry,
  MobileOneResolvedArtworkAsset,
  MobileOneResolvedTrackLyrics,
} from './mobile-one-backend.js';
import {
  createOneMediaMaterialsReader,
  detectStrictImageContentType,
  readEmbeddedLyricsCandidatesFromFileSync,
  truncateUtf16Safe,
  validateOneLyricsContractInvariants,
} from './mobile-one-media-materials.js';

const UNSIGNED_64_MAX = 18_446_744_073_709_551_615n;

function isExactUnsignedIntString(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 20) return false;
  const first = v.charCodeAt(0);
  if (first === 48) return v.length === 1;
  if (first < 49 || first > 57) return false;
  for (let i = 1; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return v.length < 20 || BigInt(v) <= UNSIGNED_64_MAX;
}

/** 与 `@music-bridge/contracts` 的 `mergeLocalMetadata` 同口径，保留纯类型导入以兼容 CJS tsx 加载。 */
function mergeMetadataFields(raw: LocalMetadata, override: LocalMetadata = {}): LocalMetadata {
  const effective: LocalMetadata = { ...raw, ...override };
  if (Object.hasOwn(override, 'artist') && !Object.hasOwn(override, 'artists')) delete effective.artists;
  if (Object.hasOwn(override, 'albumArtist') && !Object.hasOwn(override, 'albumArtists')) delete effective.albumArtists;
  return effective;
}

/** 与 `local-artist-fields.ts` 的 `localMetadataArtists` 同口径。 */
function extractMetadataArtists(metadata: LocalMetadata, role: 'track' | 'album' = 'track'): string[] {
  const explicit = role === 'album' ? metadata.albumArtists : metadata.artists;
  const scalar = role === 'album' ? metadata.albumArtist : metadata.artist;
  const values = explicit ?? (scalar?.trim() ? [scalar] : []);
  const seen = new Set<string>();
  return values
    .map((value) => value.normalize('NFKC').trim().replace(/\s+/gu, ' '))
    .filter((value) => {
      const key = value.toLocaleLowerCase('und');
      if (!value || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export class MobileOneCatalogUnavailableError extends Error {
  readonly status = 503 as const;
  readonly code = 'BUSY' as const;
  readonly retryable = true as const;
  readonly retryAfterMs = 2000 as const;
  readonly detail: Record<string, string | number | boolean | null>;

  constructor(reason: string, message = '本地曲库数据库当前不可用，请保留已同步缓存稍后重试。') {
    super(message);
    this.name = 'MobileOneCatalogUnavailableError';
    this.detail = { reason };
  }
}

const UUID_EXTRACT_RE =
  /^(?:mt|lt):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):[0-9a-f-]+$/iu;
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const REQUIRED_CATALOG_TABLES = [
  'source_roots',
  'local_catalog_roots',
  'local_catalog_assets',
  'local_catalog_tracks',
  'local_catalog_observations',
  'local_catalog_overrides',
  'local_catalog_ledger',
] as const;

const SAFE_NON_CATALOG_LEDGER_OPS = new Set<string>([
  'local-lyrics-v1',
  'local-lyrics-root-v1',
  'local-lyrics-physical-v1',
  'local-scan-settings-v1',
  'local-workbench-v1',
  'local-workbench-mb-only-v1',
  'local-cue-output-v1',
]);

const MAX_SQL_CHUNK = 400;
const MAX_HEADER_CACHE_ENTRIES = 2000;
const MAX_DELTA_HEADER_PEEKS = 32;
const COMPACT_INDEX_TRACK_CHUNK = 800;
const COMPACT_INDEX_LEDGER_CHUNK = 2000;
const MAX_INDEXED_CREATION_ROWS = 600_000;

const ALWAYS_HIDDEN_GOVERNANCE_OVERLAY_ROLES = new Set(['sacd_iso_master']);
const SUPPRESSED_GOVERNANCE_BINDING_ROLES = new Set([
  'redundant_format_archived',
  'corrupted_duplicate',
  'manual_hidden',
  'whole_disc_mirror',
]);
const UNAVAILABLE_ASSET_STATUSES = new Set(['missing', 'removed', 'deleted', 'archived']);
const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();

interface GovernanceMetadataFallback {
  readonly title?: string;
  readonly artist?: string;
  readonly canonicalArtist?: string;
  readonly album?: string;
  readonly year?: number;
}

interface GovernanceDurationFallback {
  readonly durationMs: number;
  readonly sampleRateHz: number | null;
  readonly bitsPerSample: number | null;
  readonly channels: number | null;
}

interface GovernanceVisibilitySnapshot {
  readonly statKey: string;
  readonly fingerprint: string;
  readonly alwaysHiddenTrackIds: ReadonlySet<string>;
  readonly wholeDiscOverlayTrackIds: ReadonlySet<string>;
  readonly metadataFallbackByTrackId: ReadonlyMap<string, GovernanceMetadataFallback>;
  readonly durationByAssetId: ReadonlyMap<string, GovernanceDurationFallback>;
}

const EMPTY_GOVERNANCE_SNAPSHOT: GovernanceVisibilitySnapshot = {
  statKey: 'none',
  fingerprint: 'none',
  alwaysHiddenTrackIds: EMPTY_STRING_SET,
  wholeDiscOverlayTrackIds: EMPTY_STRING_SET,
  metadataFallbackByTrackId: new Map<string, GovernanceMetadataFallback>(),
  durationByAssetId: new Map<string, GovernanceDurationFallback>(),
};

interface LibraryManagementVisibilitySnapshot {
  readonly datasetId: string;
  readonly fingerprint: string;
  readonly disabledRootIds: ReadonlySet<string>;
}

interface LibraryManagementReplayCache {
  readonly dbPath: string;
  readonly dbStatKey: string;
  readonly ledgerMaxRowId: number;
  readonly trackedFingerprints: ReadonlyMap<number, string>;
  readonly projectionsByDataset: ReadonlyMap<string, LocalLibraryManagementProjection>;
}

const EMPTY_MANAGEMENT_SNAPSHOT: LibraryManagementVisibilitySnapshot = {
  datasetId: '',
  fingerprint: 'none',
  disabledRootIds: EMPTY_STRING_SET,
};

function verifyTrackedManagementRowsUnchanged(
  db: DatabaseSync,
  trackedFingerprints: ReadonlyMap<number, string>,
): boolean {
  if (trackedFingerprints.size === 0) return true;
  const rowIds = [...trackedFingerprints.keys()];
  for (let i = 0; i < rowIds.length; i += MAX_SQL_CHUNK) {
    const slice = rowIds.slice(i, i + MAX_SQL_CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT rowid AS _ledger_rowid, operation, fingerprint
         FROM local_catalog_ledger
         WHERE rowid IN (${placeholders})`,
      )
      .all(...slice) as Array<{ _ledger_rowid?: number; operation?: string; fingerprint?: string }>;
    if (rows.length !== slice.length) return false;
    for (const r of rows) {
      const id = Number(r._ledger_rowid);
      if (r.operation !== LOCAL_LIBRARY_MANAGEMENT_OPERATION) return false;
      if (r.fingerprint !== trackedFingerprints.get(id)) return false;
    }
  }
  return true;
}

function replayLibraryManagementInDb(
  db: DatabaseSync,
  dbPath: string,
  dbStatKey: string,
  prevCache: LibraryManagementReplayCache | null,
): { cache: LibraryManagementReplayCache; projectionsByDataset: ReadonlyMap<string, LocalLibraryManagementProjection> } {
  const hwRow = db
    .prepare('SELECT coalesce(max(rowid), 0) AS hw FROM local_catalog_ledger')
    .get() as { hw?: number } | undefined;
  const ledgerMaxRowId = Number(hwRow?.hw ?? 0);
  if (!Number.isSafeInteger(ledgerMaxRowId) || ledgerMaxRowId < 0) {
    throw new MobileOneCatalogUnavailableError(
      'library_management_projection_corrupt',
      '本地曲库管理投影异常或未提交完整，为避免泄露已停用曲库已暂停读取。',
    );
  }

  if (
    prevCache &&
    prevCache.dbPath === dbPath &&
    prevCache.dbStatKey === dbStatKey &&
    prevCache.ledgerMaxRowId === ledgerMaxRowId
  ) {
    return { cache: prevCache, projectionsByDataset: prevCache.projectionsByDataset };
  }

  let canIncremental = false;
  if (
    prevCache &&
    prevCache.dbPath === dbPath &&
    ledgerMaxRowId > prevCache.ledgerMaxRowId
  ) {
    try {
      canIncremental = verifyTrackedManagementRowsUnchanged(db, prevCache.trackedFingerprints);
    } catch {
      canIncremental = false;
    }
  }

  try {
    let rows: Array<Record<string, unknown>>;
    const projectionsByDataset = new Map<string, LocalLibraryManagementProjection>();
    const trackedFingerprints = new Map<number, string>();

    if (canIncremental && prevCache) {
      rows = db
        .prepare(
          `SELECT rowid AS _ledger_rowid, *
           FROM local_catalog_ledger
           WHERE rowid > ? AND rowid <= ? AND operation = ?
           ORDER BY rowid ASC`,
        )
        .all(prevCache.ledgerMaxRowId, ledgerMaxRowId, LOCAL_LIBRARY_MANAGEMENT_OPERATION) as Array<Record<string, unknown>>;
      if (rows.length === 0) {
        const refreshed: LibraryManagementReplayCache = {
          dbPath,
          dbStatKey,
          ledgerMaxRowId,
          trackedFingerprints: prevCache.trackedFingerprints,
          projectionsByDataset: prevCache.projectionsByDataset,
        };
        return { cache: refreshed, projectionsByDataset: refreshed.projectionsByDataset };
      }
      for (const [ds, proj] of prevCache.projectionsByDataset.entries()) {
        projectionsByDataset.set(ds, copyLocalLibraryManagementProjection(proj));
      }
      for (const [rid, fp] of prevCache.trackedFingerprints.entries()) {
        trackedFingerprints.set(rid, fp);
      }
    } else {
      rows = db
        .prepare(
          `SELECT rowid AS _ledger_rowid, *
           FROM local_catalog_ledger
           WHERE operation = ?
           ORDER BY rowid ASC`,
        )
        .all(LOCAL_LIBRARY_MANAGEMENT_OPERATION) as Array<Record<string, unknown>>;
    }

    const relinkCheckStmt = db.prepare(
      'SELECT command_id, operation FROM local_catalog_ledger WHERE rowid = ?',
    );

    for (const row of rows) {
      const ordinal = Number(row._ledger_rowid);
      if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
        throw new Error('invalid management ledger rowid');
      }
      const event = readLocalLibraryManagementEvent(row);
      const proj =
        projectionsByDataset.get(event.datasetId) ??
        emptyLocalLibraryManagementProjection(event.datasetId);
      const stored = projectLocalLibraryManagementEvent(proj, event, ordinal);
      if (stored?.rootRelinkProof) {
        const proofRow = relinkCheckStmt.get(Number(stored.rootRelinkProof.ledgerSequence)) as
          | { command_id?: string; operation?: string }
          | undefined;
        if (
          !proofRow ||
          proofRow.operation !== 'relink-root' ||
          proofRow.command_id !== stored.rootRelinkProof.commandId
        ) {
          throw new Error('invalid management rootRelinkProof reference');
        }
      }
      projectionsByDataset.set(event.datasetId, proj);
      trackedFingerprints.set(ordinal, String(row.fingerprint));
    }

    for (const proj of projectionsByDataset.values()) {
      assertLocalLibraryManagementComplete(proj);
    }

    const cache: LibraryManagementReplayCache = {
      dbPath,
      dbStatKey,
      ledgerMaxRowId,
      trackedFingerprints,
      projectionsByDataset,
    };
    return { cache, projectionsByDataset };
  } catch (err) {
    if (err instanceof MobileOneCatalogUnavailableError) throw err;
    throw new MobileOneCatalogUnavailableError(
      'library_management_projection_corrupt',
      '本地曲库管理投影异常或未提交完整，为避免泄露已停用曲库已暂停读取。',
    );
  }
}

function extractDatasetManagementVisibility(
  projectionsByDataset: ReadonlyMap<string, LocalLibraryManagementProjection>,
  datasetId: string,
): LibraryManagementVisibilitySnapshot {
  const proj = projectionsByDataset.get(datasetId);
  if (!proj) {
    return { datasetId, fingerprint: 'none', disabledRootIds: EMPTY_STRING_SET };
  }
  const disabledRootIds = new Set<string>();
  const bindingSummary: Array<[string, number, number, string, string]> = [];
  for (const stored of proj.records.values()) {
    if (stored.record.kind !== 'binding') continue;
    if (!stored.record.active) {
      disabledRootIds.add(stored.record.libraryId);
    }
    bindingSummary.push([
      stored.record.libraryId,
      stored.record.revision,
      stored.record.active ? 1 : 0,
      stored.recordSha256,
      stored.ledgerSequence,
    ]);
  }
  bindingSummary.sort((a, b) => compareCodepointAsc(a[0], b[0]));
  const fingerprint = sha256Json([datasetId, proj.highWater, bindingSummary]).slice(0, 24);
  return { datasetId, fingerprint, disabledRootIds };
}

function computeSqliteFileStatKey(dbPath: string): string {
  try {
    const main = statSync(dbPath, { bigint: true });
    let walPart = '0:0';
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      try {
        const wal = statSync(walPath, { bigint: true });
        walPart = `${wal.mtimeNs.toString()}:${wal.size.toString()}`;
      } catch {
        walPart = 'err';
      }
    }
    return `${main.mtimeNs.toString()}:${main.size.toString()}|${walPart}`;
  } catch {
    return 'missing';
  }
}

export function loadGovernanceVisibilityReadonly(
  dataDirectory: string | null,
  prevCache: { path: string; statKey: string; snapshot: GovernanceVisibilitySnapshot } | null,
): { cache: { path: string; statKey: string; snapshot: GovernanceVisibilitySnapshot } | null; snapshot: GovernanceVisibilitySnapshot } {
  if (!dataDirectory) {
    return { cache: null, snapshot: EMPTY_GOVERNANCE_SNAPSHOT };
  }
  const govDbPath = path.join(dataDirectory, 'library-governance.v1.sqlite');
  if (!existsSync(govDbPath)) {
    return { cache: null, snapshot: EMPTY_GOVERNANCE_SNAPSHOT };
  }
  const statKey = computeSqliteFileStatKey(govDbPath);
  if (statKey === 'missing') {
    return { cache: null, snapshot: EMPTY_GOVERNANCE_SNAPSHOT };
  }
  if (prevCache && prevCache.path === govDbPath && prevCache.statKey === statKey) {
    return { cache: prevCache, snapshot: prevCache.snapshot };
  }

  const alwaysHiddenTrackIds = new Set<string>();
  const rawWholeDiscTrackIds = new Set<string>();
  const metadataFallbackByTrackId = new Map<string, GovernanceMetadataFallback>();
  const durationByAssetId = new Map<string, GovernanceDurationFallback>();
  let db: DatabaseSync | undefined;
  let overlayMetaMaxUpdated = 0;
  let durationMaxScanned = 0;
  const revisionSeqs: Array<[string, number]> = [];
  try {
    db = new DatabaseSync(govDbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name?: string }>;
    const tables = new Set(tableRows.map((r) => String(r.name ?? '')));

    if (tables.has('track_governance_overlay')) {
      const hiddenRows = db
        .prepare(
          `SELECT track_id, role FROM track_governance_overlay
           WHERE role IN ('whole_disc_master', 'sacd_iso_master')`,
        )
        .all() as Array<{ track_id?: string; role?: string }>;
      for (const r of hiddenRows) {
        if (typeof r.track_id !== 'string' || !r.track_id) continue;
        const normId = extractLocalTrackUuid(r.track_id) ?? r.track_id;
        if (typeof r.role === 'string' && ALWAYS_HIDDEN_GOVERNANCE_OVERLAY_ROLES.has(r.role)) {
          alwaysHiddenTrackIds.add(normId);
        } else if (r.role === 'whole_disc_master') {
          rawWholeDiscTrackIds.add(normId);
        }
      }
      const metaRows = db
        .prepare(
          `SELECT track_id, title, artist, canonical_artist, album, year, updated_at
           FROM track_governance_overlay
           WHERE role != 'sacd_iso_master'
             AND (title IS NOT NULL OR artist IS NOT NULL OR canonical_artist IS NOT NULL OR album IS NOT NULL OR year IS NOT NULL)`,
        )
        .all() as Array<{
        track_id?: string;
        title?: string | null;
        artist?: string | null;
        canonical_artist?: string | null;
        album?: string | null;
        year?: number | null;
        updated_at?: number | null;
      }>;
      for (const r of metaRows) {
        if (typeof r.track_id !== 'string' || !r.track_id) continue;
        const normId = extractLocalTrackUuid(r.track_id) ?? r.track_id;
        const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim() : undefined;
        const artist = typeof r.artist === 'string' && r.artist.trim() ? r.artist.trim() : undefined;
        const canonicalArtist =
          typeof r.canonical_artist === 'string' && r.canonical_artist.trim() ? r.canonical_artist.trim() : undefined;
        const album = typeof r.album === 'string' && r.album.trim() ? r.album.trim() : undefined;
        const year =
          typeof r.year === 'number' && Number.isSafeInteger(r.year) && r.year >= 1000 && r.year <= 2999
            ? r.year
            : undefined;
        if (title || artist || canonicalArtist || album || year !== undefined) {
          metadataFallbackByTrackId.set(normId, {
            ...(title ? { title } : {}),
            ...(artist ? { artist } : {}),
            ...(canonicalArtist ? { canonicalArtist } : {}),
            ...(album ? { album } : {}),
            ...(year !== undefined ? { year } : {}),
          });
          if (typeof r.updated_at === 'number' && r.updated_at > overlayMetaMaxUpdated) {
            overlayMetaMaxUpdated = r.updated_at;
          }
        }
      }
    }

    if (tables.has('governance_track_source_bindings')) {
      const suppressedRows = db
        .prepare(
          `SELECT track_id, source_role FROM governance_track_source_bindings
           WHERE source_role IN ('redundant_format_archived', 'corrupted_duplicate', 'manual_hidden', 'whole_disc_mirror')`,
        )
        .all() as Array<{ track_id?: string; source_role?: string }>;
      for (const r of suppressedRows) {
        if (typeof r.track_id !== 'string' || !r.track_id) continue;
        if (typeof r.source_role === 'string' && SUPPRESSED_GOVERNANCE_BINDING_ROLES.has(r.source_role)) {
          alwaysHiddenTrackIds.add(extractLocalTrackUuid(r.track_id) ?? r.track_id);
        }
      }
    }

    if (tables.has('duration_cache')) {
      const durRows = db
        .prepare(
          `SELECT asset_id, duration_ms, sample_rate, bit_depth, channels, scanned_at
           FROM duration_cache
           WHERE duration_ms > 0`,
        )
        .all() as Array<{
        asset_id?: string;
        duration_ms?: number;
        sample_rate?: number | null;
        bit_depth?: number | null;
        channels?: number | null;
        scanned_at?: number | null;
      }>;
      for (const r of durRows) {
        if (typeof r.asset_id !== 'string' || !r.asset_id) continue;
        if (typeof r.duration_ms !== 'number' || !Number.isFinite(r.duration_ms) || r.duration_ms <= 0) continue;
        durationByAssetId.set(r.asset_id, {
          durationMs: Math.round(r.duration_ms),
          sampleRateHz: typeof r.sample_rate === 'number' && Number.isFinite(r.sample_rate) && r.sample_rate > 0 ? r.sample_rate : null,
          bitsPerSample: typeof r.bit_depth === 'number' && Number.isFinite(r.bit_depth) && r.bit_depth > 0 ? r.bit_depth : null,
          channels: typeof r.channels === 'number' && Number.isFinite(r.channels) && r.channels > 0 ? r.channels : null,
        });
        if (typeof r.scanned_at === 'number' && r.scanned_at > durationMaxScanned) {
          durationMaxScanned = r.scanned_at;
        }
      }
    }

    if (tables.has('governance_revisions')) {
      const revRows = db
        .prepare("SELECT domain, seq FROM governance_revisions WHERE domain IN ('overlay', 'duration', 'bindings') ORDER BY domain ASC")
        .all() as Array<{ domain?: string; seq?: number }>;
      for (const r of revRows) {
        if (typeof r.domain === 'string' && typeof r.seq === 'number' && Number.isSafeInteger(r.seq)) {
          revisionSeqs.push([r.domain, r.seq]);
        }
      }
    }
  } catch {
    return { cache: prevCache, snapshot: prevCache?.snapshot ?? EMPTY_GOVERNANCE_SNAPSHOT };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  const wholeDiscOverlayTrackIds = new Set<string>();
  for (const id of rawWholeDiscTrackIds) {
    if (!alwaysHiddenTrackIds.has(id)) {
      wholeDiscOverlayTrackIds.add(id);
    }
  }

  const sortedAlwaysHidden = [...alwaysHiddenTrackIds].sort();
  const sortedWholeDisc = [...wholeDiscOverlayTrackIds].sort();
  const fingerprint = sha256Json([
    sortedAlwaysHidden,
    sortedWholeDisc,
    metadataFallbackByTrackId.size,
    overlayMetaMaxUpdated,
    durationByAssetId.size,
    durationMaxScanned,
    revisionSeqs,
  ]).slice(0, 24);
  const snapshot: GovernanceVisibilitySnapshot = {
    statKey,
    fingerprint,
    alwaysHiddenTrackIds,
    wholeDiscOverlayTrackIds,
    metadataFallbackByTrackId,
    durationByAssetId,
  };
  const nextCache = { path: govDbPath, statKey, snapshot };
  return { cache: nextCache, snapshot };
}

function yieldEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function compareCodepointAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface LiveSourceRootEntry {
  readonly raw: Record<string, unknown> | null;
  readonly identity: OneSourceRootIdentity | null;
  readonly online: boolean;
  readonly liveStamp: string;
}

function evaluateSourceRootsLiveInDb(db: DatabaseSync): Map<string, LiveSourceRootEntry> {
  const result = new Map<string, LiveSourceRootEntry>();
  const rows = db
    .prepare('SELECT id, data FROM source_roots ORDER BY id ASC')
    .all() as Array<{ id: string; data: string }>;
  for (const r of rows) {
    let raw: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(r.data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      raw = null;
    }
    const identity = parseOneSourceRootIdentity(r.id, raw);
    const status = evaluateOneSourceRootOnlineSync(identity);
    result.set(r.id, {
      raw,
      identity,
      online: status.online,
      liveStamp: status.liveStamp,
    });
  }
  return result;
}

interface TrackVisibilityDecision {
  readonly disabledByManagement: boolean;
  readonly hiddenFromCatalog: boolean;
  readonly rootAuthorized: boolean;
  readonly sourceRootIdentity: OneSourceRootIdentity | null;
  readonly sourceRootPath: string | null;
  readonly available: boolean;
}

function evaluateTrackVisibility(input: {
  trackId: string;
  rootId: string;
  sourceRootId?: string | null;
  assetObj: {
    status?: string;
    rootRevision?: string;
    libraryRootId?: string;
    sourceRootId?: string;
  };
  catalogRootObj: {
    role?: string | undefined;
    revision?: string | undefined;
    sourceRootId?: string | undefined;
  } | null;
  sourceRootObj: Record<string, unknown> | null;
  liveSourceRoot?: LiveSourceRootEntry | null;
  expectedFileSignature?: string | null;
  parsedSeg: ParsedSegmentResult;
  alwaysHiddenTrackIds: ReadonlySet<string>;
  disabledRootIds: ReadonlySet<string>;
}): TrackVisibilityDecision {
  const disabledByManagement = input.disabledRootIds.has(input.rootId);
  const rootRole =
    typeof input.catalogRootObj?.role === 'string' && input.catalogRootObj.role.trim()
      ? input.catalogRootObj.role.trim()
      : 'library';
  const rootRevision =
    typeof input.catalogRootObj?.revision === 'string' && input.catalogRootObj.revision.trim()
      ? input.catalogRootObj.revision.trim()
      : null;
  const assetRootRevision =
    typeof input.assetObj.rootRevision === 'string' && input.assetObj.rootRevision.trim()
      ? input.assetObj.rootRevision.trim()
      : null;
  const assetLibraryRootId =
    typeof input.assetObj.libraryRootId === 'string' && input.assetObj.libraryRootId.trim()
      ? input.assetObj.libraryRootId.trim()
      : null;
  const catalogSourceRootId =
    typeof input.catalogRootObj?.sourceRootId === 'string' && input.catalogRootObj.sourceRootId.trim()
      ? input.catalogRootObj.sourceRootId.trim()
      : null;
  const assetSourceRootId =
    typeof input.assetObj.sourceRootId === 'string' && input.assetObj.sourceRootId.trim()
      ? input.assetObj.sourceRootId.trim()
      : null;

  const hiddenFromCatalog =
    disabledByManagement ||
    input.alwaysHiddenTrackIds.has(input.trackId) ||
    rootRole !== 'library' ||
    (rootRevision !== null && assetRootRevision !== null && rootRevision !== assetRootRevision) ||
    (assetLibraryRootId !== null && assetLibraryRootId !== input.rootId) ||
    (catalogSourceRootId !== null && assetSourceRootId !== null && catalogSourceRootId !== assetSourceRootId);

  const effectiveSourceRootId = input.sourceRootId ?? catalogSourceRootId ?? assetSourceRootId ?? null;
  const sourceRootIdentity =
    input.liveSourceRoot?.identity ?? parseOneSourceRootIdentity(effectiveSourceRootId, input.sourceRootObj);
  const rootAuthorized = !disabledByManagement && sourceRootIdentity?.authorized === true;
  const rootOnline =
    input.liveSourceRoot !== undefined && input.liveSourceRoot !== null
      ? input.liveSourceRoot.online
      : evaluateOneSourceRootOnlineSync(sourceRootIdentity).online;
  const signatureCompatible = isOneSourceFileSignatureCompatibleWithRoot(
    sourceRootIdentity,
    input.expectedFileSignature,
  );
  const rootPhysicallyReady = rootOnline && signatureCompatible;
  const rawRootPath = sourceRootIdentity?.path ?? null;
  const sourceRootPath =
    !hiddenFromCatalog && rootAuthorized && rootPhysicallyReady && typeof rawRootPath === 'string' && rawRootPath.trim().length > 0
      ? rawRootPath
      : null;
  const assetStatus = typeof input.assetObj.status === 'string' ? input.assetObj.status.trim().toLowerCase() : '';
  const available =
    !hiddenFromCatalog &&
    rootAuthorized &&
    rootPhysicallyReady &&
    Boolean(sourceRootPath) &&
    !UNAVAILABLE_ASSET_STATUSES.has(assetStatus) &&
    (!input.parsedSeg.isCueSegment || input.parsedSeg.valid);

  return { disabledByManagement, hiddenFromCatalog, rootAuthorized, sourceRootIdentity, sourceRootPath, available };
}

/**
 * Structural sibling check for `whole_disc_master` rows (ZERO path-name guessing):
 * Returns `true` when at least one live, non-suppressed, non-whole-disc track exists in the same `(rootId, dir)`
 * (or in a direct `CD\d+`/`Disc\d+` child subdirectory when `dir === albumDir`).
 */
function hasNonWholeSiblingInDir(
  db: DatabaseSync,
  input: {
    rootId: string;
    dir: string;
    albumDir: string;
    wholeTrackId: string;
    catalogRootObj: {
      role?: string | undefined;
      revision?: string | undefined;
      sourceRootId?: string | undefined;
    } | null;
    gov: GovernanceVisibilitySnapshot;
    dirCheckCache: Map<string, boolean>;
  },
): boolean {
  const cacheKey = `${input.rootId}\0${input.dir}`;
  const cached = input.dirCheckCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const rootRevision =
    typeof input.catalogRootObj?.revision === 'string' && input.catalogRootObj.revision.trim()
      ? input.catalogRootObj.revision.trim()
      : null;
  const catalogSourceRootId =
    typeof input.catalogRootObj?.sourceRootId === 'string' && input.catalogRootObj.sourceRootId.trim()
      ? input.catalogRootObj.sourceRootId.trim()
      : null;

  const rows = input.dir
    ? (db
        .prepare(
          `SELECT t.id AS track_id, a.relative AS relative, a.data AS asset_data
           FROM local_catalog_assets a
           JOIN local_catalog_tracks t ON t.asset_id = a.id
           WHERE a.root_id = ? AND a.relative >= ? AND a.relative < ?`,
        )
        .all(input.rootId, `${input.dir}/`, `${input.dir}0`) as Array<{
        track_id: string;
        relative: string;
        asset_data: string;
      }>)
    : (db
        .prepare(
          `SELECT t.id AS track_id, a.relative AS relative, a.data AS asset_data
           FROM local_catalog_assets a
           JOIN local_catalog_tracks t ON t.asset_id = a.id
           WHERE a.root_id = ? AND instr(a.relative, '/') = 0`,
        )
        .all(input.rootId) as Array<{
        track_id: string;
        relative: string;
        asset_data: string;
      }>);

  let found = false;
  for (const r of rows) {
    if (r.track_id === input.wholeTrackId) continue;
    if (input.gov.alwaysHiddenTrackIds.has(r.track_id)) continue;
    if (input.gov.wholeDiscOverlayTrackIds.has(r.track_id)) continue;
    const sibDir = parentDirOf(r.relative);
    const inScope =
      sibDir === input.dir ||
      (input.dir !== '' &&
        input.dir === input.albumDir &&
        sibDir !== input.dir &&
        normalizeAlbumDirAndDisc(sibDir).albumDir === input.dir);
    if (!inScope) continue;
    try {
      const sibAsset = JSON.parse(r.asset_data) as {
        status?: string;
        rootRevision?: string;
        libraryRootId?: string;
        sourceRootId?: string;
      };
      const sibStatus = typeof sibAsset.status === 'string' ? sibAsset.status.trim().toLowerCase() : '';
      if (UNAVAILABLE_ASSET_STATUSES.has(sibStatus)) continue;
      const sibRootRev =
        typeof sibAsset.rootRevision === 'string' && sibAsset.rootRevision.trim()
          ? sibAsset.rootRevision.trim()
          : null;
      if (rootRevision !== null && sibRootRev !== null && rootRevision !== sibRootRev) continue;
      const sibLibRootId =
        typeof sibAsset.libraryRootId === 'string' && sibAsset.libraryRootId.trim()
          ? sibAsset.libraryRootId.trim()
          : null;
      if (sibLibRootId !== null && sibLibRootId !== input.rootId) continue;
      const sibSrcRootId =
        typeof sibAsset.sourceRootId === 'string' && sibAsset.sourceRootId.trim()
          ? sibAsset.sourceRootId.trim()
          : null;
      if (catalogSourceRootId !== null && sibSrcRootId !== null && catalogSourceRootId !== sibSrcRootId) continue;
      found = true;
      break;
    } catch {
      // skip malformed sibling asset
    }
  }
  input.dirCheckCache.set(cacheKey, found);
  return found;
}

function extractLocalTrackUuid(trackId: string): string | null {
  const trimmed = trackId.trim();
  const match = UUID_EXTRACT_RE.exec(trimmed);
  if (match) return match[1]!;
  if (trimmed.startsWith('local-track:')) {
    const rest = trimmed.slice('local-track:'.length);
    return BARE_UUID_RE.test(rest) ? rest : null;
  }
  if (trimmed.startsWith('source-track:')) {
    const rest = trimmed.slice('source-track:'.length);
    return BARE_UUID_RE.test(rest) ? rest : null;
  }
  return BARE_UUID_RE.test(trimmed) ? trimmed : null;
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function parentDirOf(relative: string): string {
  return relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
}

function canonicalGroupHash(rootId: string, relative: string, activeEditionId: string | null): string {
  const albumKey = activeEditionId
    ? `edition-${sha256Json([rootId, activeEditionId])}`
    : `directory-${sha256Json([rootId, parentDirOf(relative)])}`;
  return sha256Json([rootId, albumKey]);
}

function buildCanonicalTrackId(datasetId: string, trackUuid: string, rootId: string, relative: string, activeEditionId: string | null): string {
  return `mt:${datasetId}:${trackUuid}:${canonicalGroupHash(rootId, relative, activeEditionId)}`;
}

function parseExactNonNegativeSafeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && isExactUnsignedIntString(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER)) {
      return Number(big);
    }
  }
  return null;
}

function parseExactPositiveSafeInt(value: unknown): number | null {
  const parsed = parseExactNonNegativeSafeInt(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

interface ParsedSegmentResult {
  readonly isCueSegment: boolean;
  readonly valid: boolean;
  readonly cueRange: { startFrame: number; endFrame: number | null; timebaseHz: number } | null;
  readonly durationMs: number | null;
}

function parseRealSegment(rawSegment: unknown): ParsedSegmentResult {
  if (rawSegment === null || rawSegment === undefined) {
    return { isCueSegment: false, valid: true, cueRange: null, durationMs: null };
  }
  // Fail-closed: ANY non-null segment MUST be treated as a segment (never play full master on malformed segment!)
  if (typeof rawSegment !== 'object' || Array.isArray(rawSegment)) {
    return { isCueSegment: true, valid: false, cueRange: null, durationMs: null };
  }
  const seg = rawSegment as Record<string, unknown>;
  const startFrame = parseExactNonNegativeSafeInt(seg.startFrame);
  const endRaw = Object.hasOwn(seg, 'endFrameExclusive') ? seg.endFrameExclusive : seg.endFrame;
  const endFrame = parseExactPositiveSafeInt(endRaw);
  const timebaseHz =
    typeof seg.timebaseHz === 'number' && Number.isSafeInteger(seg.timebaseHz) && seg.timebaseHz > 0
      ? seg.timebaseHz
      : null;

  if (startFrame === null || endFrame === null || timebaseHz === null || endFrame <= startFrame) {
    return { isCueSegment: true, valid: false, cueRange: null, durationMs: null };
  }
  const durationMs = Math.round(((endFrame - startFrame) / timebaseHz) * 1000);
  return {
    isCueSegment: true,
    valid: true,
    cueRange: { startFrame, endFrame, timebaseHz },
    durationMs: durationMs > 0 ? durationMs : null,
  };
}

interface ScanTechnicalRecord {
  container?: string;
  codec?: string;
  lossless?: boolean | null;
  sampleRateHz?: number | null;
  channels?: number | null;
  bitsPerSample?: number | null;
  durationSeconds?: number | null;
}

interface RawCatalogJoinRow {
  track_id: string;
  track_data: string;
  asset_id: string;
  root_id: string;
  relative: string;
  asset_data: string;
  catalog_root_data?: string | null;
  source_root_id: string | null;
  source_root_data: string | null;
  override_data: string | null;
}

interface OpenedCatalogDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  readonly hasEditionsTable: boolean;
  readonly hasEditionTracksTable: boolean;
  readonly hasScanFileStateTable: boolean;
  readonly hasArtworkSelectionsTable: boolean;
}

function throwCatalogUnavailable(reason: string, message = '本地曲库数据库当前不可用，请保留已同步缓存稍后重试。'): never {
  throw new MobileOneCatalogUnavailableError(reason, message);
}

function openReadonlyCatalogDbOrThrow(dataDirectory: string | null): OpenedCatalogDb {
  if (!dataDirectory) {
    throwCatalogUnavailable('catalog_dir_missing');
  }
  const dbPath = findActiveCollectionDatabaseFile(dataDirectory);
  if (!dbPath || !existsSync(dbPath)) {
    throwCatalogUnavailable('catalog_db_missing');
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
  } catch {
    throwCatalogUnavailable('catalog_db_open_failed');
  }
  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name?: string }>;
    const tableSet = new Set(tableRows.map((r) => String(r.name ?? '')));
    for (const required of REQUIRED_CATALOG_TABLES) {
      if (!tableSet.has(required)) {
        try { db.close(); } catch { /* ignore */ }
        throwCatalogUnavailable('catalog_schema_incomplete');
      }
    }
    return {
      db,
      dbPath,
      hasEditionsTable: tableSet.has('local_catalog_editions'),
      hasEditionTracksTable: tableSet.has('local_catalog_edition_tracks'),
      hasScanFileStateTable: tableSet.has('local_scan_file_state'),
      hasArtworkSelectionsTable: tableSet.has('local_artwork_selections'),
    };
  } catch (err) {
    if (err instanceof MobileOneCatalogUnavailableError) throw err;
    try { db.close(); } catch { /* ignore */ }
    throwCatalogUnavailable('catalog_db_unreadable');
  }
}

function computeRootsFingerprint(
  db: DatabaseSync,
  govFingerprint = 'none',
  managementFingerprint = 'none',
  liveRoots?: ReadonlyMap<string, LiveSourceRootEntry>,
): string {
  const sourceRoots = db
    .prepare('SELECT id, data FROM source_roots ORDER BY id ASC')
    .all() as Array<{ id: string; data: string }>;
  const resolvedLive = liveRoots ?? evaluateSourceRootsLiveInDb(db);
  const catalogRoots = db
    .prepare('SELECT id, source_root_id, data FROM local_catalog_roots ORDER BY id ASC')
    .all() as Array<{ id: string; source_root_id: string; data: string }>;
  return sha256Json([
    sourceRoots.map((r) => [r.id, r.data, resolvedLive.get(r.id)?.liveStamp ?? 'off:missing']),
    catalogRoots.map((r) => [r.id, r.source_root_id, r.data]),
    govFingerprint,
    managementFingerprint,
  ]);
}

const SELECT_TRACK_JOIN = `
  SELECT
    t.id AS track_id,
    t.data AS track_data,
    a.id AS asset_id,
    a.root_id AS root_id,
    a.relative AS relative,
    a.data AS asset_data,
    r.data AS catalog_root_data,
    sr.id AS source_root_id,
    sr.data AS source_root_data,
    o.data AS override_data
  FROM local_catalog_tracks t
  JOIN local_catalog_assets a ON a.id = t.asset_id
  LEFT JOIN local_catalog_roots r ON r.id = a.root_id
  LEFT JOIN source_roots sr ON sr.id = COALESCE(r.source_root_id, a.source_root_id)
  LEFT JOIN local_catalog_overrides o ON o.track_id = t.id
`;

function loadObservationsByTrackIds(db: DatabaseSync, trackIds: readonly string[]): Map<string, LocalMetadata> {
  const result = new Map<string, LocalMetadata>();
  for (let i = 0; i < trackIds.length; i += MAX_SQL_CHUNK) {
    const slice = trackIds.slice(i, i + MAX_SQL_CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT track_id, data FROM local_catalog_observations WHERE track_id IN (${placeholders}) ORDER BY rowid ASC`)
      .all(...slice) as Array<{ track_id: string; data: string }>;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.data) as Partial<LocalMetadataObservation>;
        if (!parsed.fields || typeof parsed.fields !== 'object' || Array.isArray(parsed.fields)) continue;
        const current = result.get(row.track_id) ?? {};
        Object.assign(current, parsed.fields);
        result.set(row.track_id, current);
      } catch {
        // ignore malformed observation payload
      }
    }
  }
  return result;
}

const DISC_SUBDIR_RE = /^(?:(.*)\/)?(?:cd|disc)[\s_-]*(\d+)$/iu;
const COVER_FILENAMES = [
  'cover.jpg',
  'cover.jpeg',
  'cover.png',
  'folder.jpg',
  'folder.jpeg',
  'folder.png',
  'front.jpg',
  'front.jpeg',
  'front.png',
  'album.jpg',
  'album.jpeg',
  'album.png',
] as const;
const MAX_LOCAL_LYRICS_BYTES = 256 * 1024;
const MAX_LOCAL_LYRICS_LINES = 2000;
const MAX_LOCAL_LYRICS_TIME_MS = 24 * 60 * 60 * 1000;
const MAX_FOLDER_ARTWORK_SOURCE_BYTES = 4 * 1024 * 1024;
const MAX_THUMB_BYTES = 512 * 1024;

function parseOrdinalValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= 9999) {
    return raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const m = /^(\d{1,4})(?:\s*\/\s*\d{1,4})?$/u.exec(trimmed);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n >= 1 && n <= 9999) return n;
    }
  }
  return null;
}

function parseYearValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1000 && raw <= 2999) {
    return raw;
  }
  if (typeof raw === 'string') {
    const m = /^(\d{4})(?:[-/.\s]|$)/u.exec(raw.trim());
    if (m) {
      const y = Number(m[1]);
      if (y >= 1000 && y <= 2999) return y;
    }
  }
  return null;
}

function normalizeAlbumDirAndDisc(dir: string): { albumDir: string; dirDiscNumber: number | null } {
  if (!dir) return { albumDir: '', dirDiscNumber: null };
  const m = DISC_SUBDIR_RE.exec(dir);
  if (m && m[1] && m[1].trim().length > 0) {
    const disc = parseOrdinalValue(m[2]);
    return { albumDir: m[1], dirDiscNumber: disc };
  }
  return { albumDir: dir, dirDiscNumber: null };
}

interface ActiveEditionLinkInfo {
  readonly editionId: string;
  readonly disc: number | null;
  readonly trackNumber: number | null;
  readonly sequence: number | null;
  readonly editionTitle: string | null;
  readonly releaseEdition: string | null;
}

function loadActiveEditionLinksByTrackIds(
  db: DatabaseSync,
  trackIds: readonly string[],
  hasEditionTracksTable: boolean,
  hasEditionsTable: boolean,
): Map<string, ActiveEditionLinkInfo> {
  const result = new Map<string, ActiveEditionLinkInfo>();
  if (!hasEditionTracksTable || trackIds.length === 0) return result;
  const rawLinks: Array<{ track_id: string; edition_id: string; data: string }> = [];
  for (let i = 0; i < trackIds.length; i += MAX_SQL_CHUNK) {
    const slice = trackIds.slice(i, i + MAX_SQL_CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT track_id, edition_id, data
         FROM local_catalog_edition_tracks
         WHERE track_id IN (${placeholders}) AND json_extract(data, '$.active') = 1
         ORDER BY rowid ASC`,
      )
      .all(...slice) as Array<{ track_id: string; edition_id: string; data: string }>;
    rawLinks.push(...rows);
  }
  const editionMeta = new Map<string, { title: string | null; edition: string | null }>();
  if (hasEditionsTable && rawLinks.length > 0) {
    const uniqueEditionIds = [...new Set(rawLinks.map((r) => r.edition_id))];
    for (let i = 0; i < uniqueEditionIds.length; i += MAX_SQL_CHUNK) {
      const slice = uniqueEditionIds.slice(i, i + MAX_SQL_CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const edRows = db
        .prepare(`SELECT id, data FROM local_catalog_editions WHERE id IN (${placeholders})`)
        .all(...slice) as Array<{ id: string; data: string }>;
      for (const er of edRows) {
        try {
          const parsed = JSON.parse(er.data) as { title?: unknown; edition?: unknown };
          editionMeta.set(er.id, {
            title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null,
            edition: typeof parsed.edition === 'string' && parsed.edition.trim() ? parsed.edition.trim() : null,
          });
        } catch {
          // ignore malformed edition row
        }
      }
    }
  }
  for (const row of rawLinks) {
    if (result.has(row.track_id)) continue;
    let disc: number | null = null;
    let trackNumber: number | null = null;
    let sequence: number | null = null;
    try {
      const parsed = JSON.parse(row.data) as { disc?: unknown; trackNumber?: unknown; sequence?: unknown };
      disc = parseOrdinalValue(parsed.disc);
      trackNumber = parseOrdinalValue(parsed.trackNumber);
      sequence = parseOrdinalValue(parsed.sequence);
    } catch {
      // ignore malformed link JSON
    }
    const ed = editionMeta.get(row.edition_id);
    result.set(row.track_id, {
      editionId: row.edition_id,
      disc,
      trackNumber,
      sequence,
      editionTitle: ed?.title ?? null,
      releaseEdition: ed?.edition ?? null,
    });
  }
  return result;
}

interface CreationTimestampEntry {
  readonly iso: string;
  readonly ms: number;
  readonly source: MobileOneAddedAtSource;
  readonly rowid: number;
}

/**
 * Reads ONLY immutable creation operations from `local_catalog_ledger` (`create-edition`, `create-track`, `register-asset`).
 * Strictly ignores `override-metadata`, `observe-metadata`, `replace-asset`, `move-asset`, `link-edition-track`, and wall-clock sync time!
 */
function loadCreationTimestampsForBatch(
  db: DatabaseSync,
  input: {
    editionIds: readonly string[];
    trackIds: readonly string[];
    assetIds: readonly string[];
  },
  cache: Map<string, CreationTimestampEntry | null>,
): {
  byEdition: Map<string, CreationTimestampEntry>;
  byTrack: Map<string, CreationTimestampEntry>;
  byAsset: Map<string, CreationTimestampEntry>;
} {
  const byEdition = new Map<string, CreationTimestampEntry>();
  const byTrack = new Map<string, CreationTimestampEntry>();
  const byAsset = new Map<string, CreationTimestampEntry>();

  const queryKind = (
    op: 'create-edition' | 'create-track' | 'register-asset',
    source: MobileOneAddedAtSource,
    ids: readonly string[],
    out: Map<string, CreationTimestampEntry>,
  ) => {
    const missing: string[] = [];
    for (const id of new Set(ids)) {
      const key = `${op}:${id}`;
      const hit = cache.get(key);
      if (hit !== undefined) {
        if (hit !== null) out.set(id, hit);
      } else {
        missing.push(id);
      }
    }
    if (missing.length === 0) return;
    for (let i = 0; i < missing.length; i += MAX_SQL_CHUNK) {
      const slice = missing.slice(i, i + MAX_SQL_CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const found = new Set<string>();
      const rows = db
        .prepare(
          `SELECT rowid, json_extract(result, '$.id') AS entity_id, created_at
           FROM local_catalog_ledger
           WHERE operation = ? AND json_extract(result, '$.id') IN (${placeholders})
           ORDER BY rowid ASC`,
        )
        .all(op, ...slice) as Array<{ rowid: number; entity_id: string | null; created_at: string | null }>;
      for (const r of rows) {
        if (!r.entity_id || found.has(r.entity_id) || typeof r.created_at !== 'string') continue;
        const parsedMs = Date.parse(r.created_at);
        if (!Number.isFinite(parsedMs)) continue;
        const entry: CreationTimestampEntry = {
          iso: new Date(parsedMs).toISOString(),
          ms: parsedMs,
          source,
          rowid: Number(r.rowid),
        };
        found.add(r.entity_id);
        out.set(r.entity_id, entry);
        if (cache.size >= 50_000) cache.clear();
        cache.set(`${op}:${r.entity_id}`, entry);
      }
      for (const id of slice) {
        if (!found.has(id)) {
          if (cache.size >= 50_000) cache.clear();
          cache.set(`${op}:${id}`, null);
        }
      }
    }
  };

  queryKind('create-edition', 'ledger_create_edition', input.editionIds, byEdition);
  queryKind('create-track', 'ledger_create_track', input.trackIds, byTrack);
  queryKind('register-asset', 'ledger_register_asset', input.assetIds, byAsset);
  return { byEdition, byTrack, byAsset };
}

interface EditionArtworkSelectionMeta {
  readonly artworkId: string;
  readonly revision: string;
  readonly sha256: string | null;
  readonly contentType: 'image/png' | 'image/jpeg' | null;
  readonly byteLength: number | null;
}

function loadArtworkSelectionMetaByEditionIds(
  db: DatabaseSync,
  datasetId: string,
  editionIds: readonly string[],
  hasArtworkSelectionsTable: boolean,
): Map<string, EditionArtworkSelectionMeta> {
  const result = new Map<string, EditionArtworkSelectionMeta>();
  if (!hasArtworkSelectionsTable || editionIds.length === 0) return result;
  const unique = [...new Set(editionIds)];
  for (let i = 0; i < unique.length; i += MAX_SQL_CHUNK) {
    const slice = unique.slice(i, i + MAX_SQL_CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT edition_id, data FROM local_artwork_selections WHERE edition_id IN (${placeholders})`)
      .all(...slice) as Array<{ edition_id: string; data: string }>;
    for (const r of rows) {
      if (!r.edition_id || typeof r.data !== 'string') continue;
      try {
        const parsed = JSON.parse(r.data) as {
          id?: string;
          revision?: string;
          candidate?: { display?: { dataUrl?: string; bytes?: number; sha256?: string } };
        };
        if (parsed.id && parsed.revision && parsed.candidate) {
          const dataUrl = parsed.candidate.display?.dataUrl;
          let contentType: 'image/png' | 'image/jpeg' | null = null;
          let byteLength: number | null =
            typeof parsed.candidate.display?.bytes === 'number' && Number.isSafeInteger(parsed.candidate.display.bytes)
              ? parsed.candidate.display.bytes
              : null;
          let sha256: string | null =
            typeof parsed.candidate.display?.sha256 === 'string' && /^[0-9a-f]{64}$/iu.test(parsed.candidate.display.sha256)
              ? parsed.candidate.display.sha256.toLowerCase()
              : null;
          if (typeof dataUrl === 'string') {
            const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl.trim());
            if (m) {
              contentType = m[1] as 'image/png' | 'image/jpeg';
              if (byteLength === null || sha256 === null) {
                const buf = Buffer.from(m[2]!, 'base64');
                byteLength = byteLength ?? buf.byteLength;
                sha256 = sha256 ?? createHash('sha256').update(buf).digest('hex');
              }
            }
          }
          result.set(r.edition_id, {
            artworkId: `aw:${datasetId}:${parsed.id}:${parsed.revision}`,
            revision: parsed.revision,
            sha256,
            contentType,
            byteLength,
          });
        }
      } catch {
        // ignore malformed artwork selection
      }
    }
  }
  return result;
}

interface ScanFileStateRecord {
  readonly technical: ScanTechnicalRecord | null;
  readonly signature: string | null;
}

function loadScanStateByAssets(
  db: DatabaseSync,
  rows: readonly RawCatalogJoinRow[],
  hasScanFileStateTable: boolean,
): Map<string, ScanFileStateRecord> {
  const result = new Map<string, ScanFileStateRecord>();
  if (!hasScanFileStateTable || rows.length === 0) return result;
  const assetIds = [...new Set(rows.map((r) => r.asset_id))];
  for (let i = 0; i < assetIds.length; i += MAX_SQL_CHUNK) {
    const slice = assetIds.slice(i, i + MAX_SQL_CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const scanRows = db
      .prepare(
        `SELECT asset_id,
                json_extract(data, '$.readFacts.technical') AS tech_json,
                json_extract(data, '$.signature') AS file_signature
         FROM local_scan_file_state
         WHERE asset_id IN (${placeholders})
           AND (json_extract(data, '$.readFacts.technical') IS NOT NULL OR json_extract(data, '$.signature') IS NOT NULL)`,
      )
      .all(...slice) as Array<{ asset_id: string; tech_json: string | null; file_signature: string | null }>;
    for (const sr of scanRows) {
      if (!sr.asset_id) continue;
      let technical: ScanTechnicalRecord | null = null;
      if (sr.tech_json) {
        try {
          const parsed = JSON.parse(sr.tech_json) as ScanTechnicalRecord;
          if (parsed && typeof parsed === 'object') technical = parsed;
        } catch {
          // ignore malformed scan technical
        }
      }
      const signature =
        typeof sr.file_signature === 'string' && sr.file_signature.trim().length > 0
          ? sr.file_signature.trim()
          : null;
      if (technical !== null || signature !== null) {
        result.set(sr.asset_id, { technical, signature });
      }
    }
  }
  return result;
}

function formatEditionLabel(
  sampleRateHz: number | null,
  bitsPerSample: number | null,
  container: string,
): string {
  const parts: string[] = [];
  if (sampleRateHz) {
    const khz = sampleRateHz / 1000;
    parts.push(`${Number.isInteger(khz) ? khz : Number(khz.toFixed(1))}kHz`);
  }
  if (bitsPerSample) {
    parts.push(`${bitsPerSample}-bit`);
  }
  parts.push(container);
  return parts.join(' · ');
}

interface CompactCreationStamp {
  readonly ms: number;
  readonly rowid: number;
}

interface CompactCatalogIndex {
  readonly datasetId: string;
  readonly libraryRevision: string;
  readonly gov: GovernanceVisibilitySnapshot;
  readonly management: LibraryManagementVisibilitySnapshot;
  readonly standaloneWholeDiscUuids: ReadonlySet<string>;
  readonly visibleTrackUuidsSorted: readonly string[];
  readonly nonHiddenTrackUuidsSorted: readonly string[];
  readonly nonHiddenTrackUuids: readonly string[];
  readonly nonHiddenAvailable: Uint8Array;
  readonly nonHiddenSearchBlobs: readonly string[];
  readonly byRecordingId: ReadonlyMap<string, readonly string[]>;
  readonly durationMissingByWorkKey: ReadonlyMap<string, readonly string[]>;
  readonly activeEditionByTrack: ReadonlyMap<string, ActiveEditionLinkInfo>;
  readonly dirAlbumsByHash16: ReadonlyMap<string, { rootId: string; albumDir: string }>;
  readonly creationIndexComplete: boolean;
  readonly creationByEdition: ReadonlyMap<string, CompactCreationStamp>;
  readonly creationByTrack: ReadonlyMap<string, CompactCreationStamp>;
  readonly creationByAsset: ReadonlyMap<string, CompactCreationStamp>;
}

interface HydrateOptions {
  readonly datasetId: string;
  readonly headerCache: Map<string, OneAudioHeaderProbeResult>;
  readonly headerPeekBudget: { remaining: number };
  readonly creationTimeCache?: Map<string, CreationTimestampEntry | null>;
  readonly includeCreationTimestamps?: boolean;
  readonly gov?: GovernanceVisibilitySnapshot | undefined;
  readonly management?: LibraryManagementVisibilitySnapshot | undefined;
  readonly excludeHidden?: boolean | undefined;
  readonly compactIndex?: CompactCatalogIndex | null | undefined;
  readonly requestedByUuid?: ReadonlyMap<string, { requestedId: string; recordingId: string | null }>;
  readonly canInspectLocalFile?: (identity: {
    datasetId: string;
    localTrackUuid: string;
    assetId: string;
    fileRevision: string;
    versionId: string;
    contentRevision: string;
    trackId: string;
  }) => boolean;
}

function stampToCreationEntry(
  stamp: CompactCreationStamp | undefined,
  source: MobileOneAddedAtSource,
): CreationTimestampEntry | null {
  if (!stamp) return null;
  return {
    iso: new Date(stamp.ms).toISOString(),
    ms: stamp.ms,
    source,
    rowid: stamp.rowid,
  };
}

function hydrateCatalogRows(
  opened: OpenedCatalogDb,
  rows: readonly RawCatalogJoinRow[],
  opts: HydrateOptions,
): MobileOneCatalogTrackRecord[] {
  if (rows.length === 0) return [];
  const gov = opts.gov ?? opts.compactIndex?.gov ?? EMPTY_GOVERNANCE_SNAPSHOT;
  const management = opts.management ?? opts.compactIndex?.management ?? EMPTY_MANAGEMENT_SNAPSHOT;
  const excludeHidden = opts.excludeHidden ?? true;
  const dirCheckCache = new Map<string, boolean>();
  const trackIds = rows.map((r) => r.track_id);
  const assetIds = rows.map((r) => r.asset_id);
  const rawObsByTrack = loadObservationsByTrackIds(opened.db, trackIds);
  const activeEditions: ReadonlyMap<string, ActiveEditionLinkInfo> = opts.compactIndex
    ? opts.compactIndex.activeEditionByTrack
    : loadActiveEditionLinksByTrackIds(
        opened.db,
        trackIds,
        opened.hasEditionTracksTable,
        opened.hasEditionsTable,
      );
  const editionIds: string[] = [];
  const seenEdIds = new Set<string>();
  for (const tid of trackIds) {
    const ed = activeEditions.get(tid);
    if (ed && !seenEdIds.has(ed.editionId)) {
      seenEdIds.add(ed.editionId);
      editionIds.push(ed.editionId);
    }
  }
  const liveSourceRoots = evaluateSourceRootsLiveInDb(opened.db);
  const scanStateByAsset = loadScanStateByAssets(opened.db, rows, opened.hasScanFileStateTable);
  const artworkByEdition = loadArtworkSelectionMetaByEditionIds(
    opened.db,
    opts.datasetId,
    editionIds,
    opened.hasArtworkSelectionsTable,
  );
  const useCompactCreation = Boolean(opts.compactIndex?.creationIndexComplete);
  const shouldLoadCreationSql = !useCompactCreation && (opts.includeCreationTimestamps ?? true);
  const creationTimes = shouldLoadCreationSql
    ? loadCreationTimestampsForBatch(
        opened.db,
        { editionIds, trackIds, assetIds },
        opts.creationTimeCache ?? new Map(),
      )
    : null;

  const out: MobileOneCatalogTrackRecord[] = [];
  for (const row of rows) {
    const meta = opts.requestedByUuid?.get(row.track_id);
    const edLink = activeEditions.get(row.track_id) ?? null;
    let creationEntry: CreationTimestampEntry | null = null;
    if (useCompactCreation && opts.compactIndex) {
      creationEntry =
        (edLink ? stampToCreationEntry(opts.compactIndex.creationByEdition.get(edLink.editionId), 'ledger_create_edition') : null) ??
        stampToCreationEntry(opts.compactIndex.creationByTrack.get(row.track_id), 'ledger_create_track') ??
        stampToCreationEntry(opts.compactIndex.creationByAsset.get(row.asset_id), 'ledger_register_asset') ??
        null;
    } else if (creationTimes) {
      creationEntry =
        (edLink ? creationTimes.byEdition.get(edLink.editionId) : undefined) ??
        creationTimes.byTrack.get(row.track_id) ??
        creationTimes.byAsset.get(row.asset_id) ??
        null;
    }
    const scanState = scanStateByAsset.get(row.asset_id) ?? null;
    const converted = rowToCatalogTrack(
      opts.datasetId,
      row,
      rawObsByTrack.get(row.track_id) ?? {},
      edLink,
      scanState?.technical ?? null,
      scanState?.signature ?? null,
      liveSourceRoots,
      opts.headerCache,
      opts.headerPeekBudget,
      meta?.requestedId,
      meta?.recordingId ?? null,
      edLink ? (artworkByEdition.get(edLink.editionId) ?? null) : null,
      creationEntry,
      gov,
      excludeHidden,
      management,
      opened.db,
      opts.compactIndex?.standaloneWholeDiscUuids ?? null,
      dirCheckCache,
      opts.canInspectLocalFile,
    );
    if (converted) out.push(converted);
  }
  return out;
}

function rowToCatalogTrack(
  datasetId: string,
  row: RawCatalogJoinRow,
  rawObsFields: LocalMetadata,
  editionLink: ActiveEditionLinkInfo | null,
  scanTechnical: ScanTechnicalRecord | null,
  scanFileSignature: string | null,
  liveSourceRoots: ReadonlyMap<string, LiveSourceRootEntry> | null,
  headerCache: Map<string, OneAudioHeaderProbeResult>,
  headerPeekBudget: { remaining: number },
  requestedTrackId?: string,
  pinnedRecordingId: string | null = null,
  artworkMeta: EditionArtworkSelectionMeta | null = null,
  creationEntry: CreationTimestampEntry | null = null,
  gov: GovernanceVisibilitySnapshot = EMPTY_GOVERNANCE_SNAPSHOT,
  excludeHidden = true,
  management: LibraryManagementVisibilitySnapshot = EMPTY_MANAGEMENT_SNAPSHOT,
  dbForWholeDiscCheck: DatabaseSync | null = null,
  standaloneWholeDiscUuids: ReadonlySet<string> | null = null,
  dirCheckCache?: Map<string, boolean>,
  canInspectLocalFile?: (identity: {
    datasetId: string;
    localTrackUuid: string;
    assetId: string;
    fileRevision: string;
    versionId: string;
    contentRevision: string;
    trackId: string;
  }) => boolean,
): MobileOneCatalogTrackRecord | null {
  try {
    const activeEditionId = editionLink?.editionId ?? null;
    const trackObj = JSON.parse(row.track_data) as {
      id?: string;
      selectionRevision?: string;
      segment?: unknown;
      metadata?: LocalMetadata;
    };
    const assetObj = JSON.parse(row.asset_data) as {
      id?: string;
      fileRevision?: string;
      status?: string;
      rootRevision?: string;
      libraryRootId?: string;
      sourceRootId?: string;
      sampleFrames?: string | number | null;
      timebaseHz?: number | null;
      audio?: {
        container?: string;
        codec?: string;
        sampleRateHz?: number | null;
        bitsPerSample?: number | null;
        channels?: number | null;
        bitrateKbps?: number | null;
        lossless?: boolean;
        durationSeconds?: number | null;
        totalFrames?: number | null;
      };
    };
    const catalogRootObj = row.catalog_root_data
      ? (JSON.parse(row.catalog_root_data) as {
          role?: string;
          revision?: string;
          sourceRootId?: string;
        })
      : null;
    const sourceRootObj = row.source_root_data
      ? (JSON.parse(row.source_root_data) as Record<string, unknown>)
      : null;

    const effSourceRootId = row.source_root_id ?? catalogRootObj?.sourceRootId ?? assetObj.sourceRootId ?? null;
    const liveSourceRoot = effSourceRootId && liveSourceRoots ? (liveSourceRoots.get(effSourceRootId) ?? null) : null;
    const parsedSeg = parseRealSegment(trackObj.segment ?? null);
    const visibility = evaluateTrackVisibility({
      trackId: row.track_id,
      rootId: row.root_id,
      sourceRootId: effSourceRootId,
      assetObj,
      catalogRootObj,
      sourceRootObj,
      liveSourceRoot,
      expectedFileSignature: scanFileSignature,
      parsedSeg,
      alwaysHiddenTrackIds: gov.alwaysHiddenTrackIds,
      disabledRootIds: management.disabledRootIds,
    });
    // Disabled library roots (`local-library-management-v1` `binding.active === false`) are NEVER returned,
    // even on direct by-ID lookup (`excludeHidden = false`), preventing all metadata/file/ticket leaks!
    if (visibility.disabledByManagement) {
      return null;
    }
    if (excludeHidden && visibility.hiddenFromCatalog) {
      return null;
    }

    let overrideFields: LocalMetadata = {};
    if (row.override_data) {
      try {
        const parsedOverride = JSON.parse(row.override_data) as Partial<LocalMetadataOverride>;
        if (parsedOverride.fields && typeof parsedOverride.fields === 'object' && !Array.isArray(parsedOverride.fields)) {
          overrideFields = parsedOverride.fields;
        }
      } catch {
        // ignore malformed override
      }
    }

    // Legacy fallback if a fixture still embeds trackObj.metadata while observations are absent
    const baseRaw: LocalMetadata =
      Object.keys(rawObsFields).length > 0
        ? rawObsFields
        : (trackObj.metadata && typeof trackObj.metadata === 'object' ? trackObj.metadata : {});
    const effective = mergeMetadataFields(baseRaw, overrideFields);
    const govOverlay = gov.metadataFallbackByTrackId.get(row.track_id);
    const govDuration = gov.durationByAssetId.get(row.asset_id);

    const fileRevision = typeof assetObj.fileRevision === 'string' && assetObj.fileRevision ? assetObj.fileRevision : '1';
    const selectionRevision =
      typeof trackObj.selectionRevision === 'string' && trackObj.selectionRevision ? trackObj.selectionRevision : '1';

    const digest = sha256Json([datasetId, row.asset_id, fileRevision, selectionRevision, trackObj.segment ?? null]);

    const canonicalId = buildCanonicalTrackId(datasetId, row.track_id, row.root_id, row.relative, activeEditionId);
    const trackId = requestedTrackId && UUID_EXTRACT_RE.test(requestedTrackId) ? requestedTrackId : canonicalId;

    const dir = parentDirOf(row.relative);
    const effectiveTitleRaw =
      (typeof effective.title === 'string' && effective.title.trim()) ||
      govOverlay?.title ||
      '';
    const hasEffectiveTitle = effectiveTitleRaw.length > 0;
    const title = hasEffectiveTitle ? effectiveTitleRaw : path.posix.basename(row.relative).trim();

    const parsedArtists = extractMetadataArtists(effective, 'track');
    const govArtistFallback = govOverlay?.canonicalArtist ?? govOverlay?.artist;
    const artists =
      parsedArtists.length > 0
        ? parsedArtists
        : govArtistFallback
          ? [govArtistFallback]
          : ['未知艺人'];
    const parsedAlbumArtists = extractMetadataArtists(effective, 'album');
    const albumArtist = parsedAlbumArtists[0] ?? artists[0]!;
    const album =
      (typeof effective.album === 'string' && effective.album.trim()) ||
      govOverlay?.album ||
      (dir ? path.posix.basename(dir) : '单曲');

    // Root authorization & visibility decision
    let { rootAuthorized, sourceRootPath, available } = visibility;

    const audioLegacy = assetObj.audio ?? {};
    const extContainer = path.posix.extname(row.relative).replace(/^\./u, '').toUpperCase() || 'UNKNOWN';
    let container =
      (typeof scanTechnical?.container === 'string' && scanTechnical.container) ||
      (typeof audioLegacy.container === 'string' && audioLegacy.container) ||
      extContainer;
    let codec =
      (typeof scanTechnical?.codec === 'string' && scanTechnical.codec) ||
      (typeof audioLegacy.codec === 'string' && audioLegacy.codec) ||
      container;

    const assetSampleFrames = parseExactPositiveSafeInt(assetObj.sampleFrames);
    const assetTimebaseHz =
      typeof assetObj.timebaseHz === 'number' && Number.isSafeInteger(assetObj.timebaseHz) && assetObj.timebaseHz > 0
        ? assetObj.timebaseHz
        : null;

    let sampleRateHz: number | null =
      (typeof scanTechnical?.sampleRateHz === 'number' && Number.isFinite(scanTechnical.sampleRateHz) && scanTechnical.sampleRateHz > 0
        ? scanTechnical.sampleRateHz
        : null) ??
      (typeof audioLegacy.sampleRateHz === 'number' && Number.isFinite(audioLegacy.sampleRateHz) && audioLegacy.sampleRateHz > 0
        ? audioLegacy.sampleRateHz
        : null) ??
      govDuration?.sampleRateHz ??
      assetTimebaseHz;

    let bitsPerSample: number | null =
      (typeof scanTechnical?.bitsPerSample === 'number' && Number.isFinite(scanTechnical.bitsPerSample) && scanTechnical.bitsPerSample > 0
        ? scanTechnical.bitsPerSample
        : null) ??
      (typeof audioLegacy.bitsPerSample === 'number' && Number.isFinite(audioLegacy.bitsPerSample) && audioLegacy.bitsPerSample > 0
        ? audioLegacy.bitsPerSample
        : null) ??
      govDuration?.bitsPerSample ??
      null;

    let channels: number | null =
      (typeof scanTechnical?.channels === 'number' && Number.isFinite(scanTechnical.channels) && scanTechnical.channels > 0
        ? scanTechnical.channels
        : null) ??
      (typeof audioLegacy.channels === 'number' && Number.isFinite(audioLegacy.channels) && audioLegacy.channels > 0
        ? audioLegacy.channels
        : null) ??
      govDuration?.channels ??
      null;

    let bitrateKbps: number | null =
      typeof audioLegacy.bitrateKbps === 'number' && Number.isFinite(audioLegacy.bitrateKbps) && audioLegacy.bitrateKbps > 0
        ? audioLegacy.bitrateKbps
        : null;

    let totalFrames: number | null =
      assetSampleFrames ??
      parseExactPositiveSafeInt(audioLegacy.totalFrames);

    let lossless: boolean =
      typeof scanTechnical?.lossless === 'boolean'
        ? scanTechnical.lossless
        : typeof audioLegacy.lossless === 'boolean'
          ? audioLegacy.lossless
          : ['FLAC', 'WAVE', 'WAV', 'AIFF', 'AIF', 'ALAC', 'DSF', 'DFF', 'APE', 'WAVPACK', 'WV'].includes(container.toUpperCase());

    let durationMs: number | null = parsedSeg.isCueSegment
      ? parsedSeg.durationMs
      : (typeof scanTechnical?.durationSeconds === 'number' && Number.isFinite(scanTechnical.durationSeconds) && scanTechnical.durationSeconds > 0
          ? Math.round(scanTechnical.durationSeconds * 1000)
          : null) ??
        (typeof audioLegacy.durationSeconds === 'number' && Number.isFinite(audioLegacy.durationSeconds) && audioLegacy.durationSeconds > 0
          ? Math.round(audioLegacy.durationSeconds * 1000)
          : null) ??
        govDuration?.durationMs ??
        (totalFrames !== null && assetTimebaseHz !== null
          ? Math.round((totalFrames / assetTimebaseHz) * 1000)
          : null);

    // Bounded header-only fallback (`<= 8 KiB` + chunk skips) ONLY when DB technical facts are absent
    // or a lossless WAV still carries only a generic container label (`WAV`/`WAVE`/`UNKNOWN`) on an
    // authorized file. Modern scanned libraries (`PCM` / `IEEE_FLOAT` / `FLAC` / `lossless: false`)
    // do ZERO disk opens during catalog listing!
    // Never fabricates `'PCM'` for Float/ADPCM/compressed/unknown/missing WAV files.
    const isWholeDiscOverlay = gov.wholeDiscOverlayTrackIds.has(row.track_id);
    const containerUpperForHeader = container.trim().toUpperCase();
    const isHeaderVerifiableContainer =
      containerUpperForHeader === 'WAV' ||
      containerUpperForHeader === 'WAVE' ||
      containerUpperForHeader === 'FLAC' ||
      containerUpperForHeader === 'AIFF' ||
      containerUpperForHeader === 'AIF' ||
      containerUpperForHeader === 'AIFC' ||
      containerUpperForHeader === 'M4A' ||
      containerUpperForHeader === 'MP4' ||
      containerUpperForHeader === 'QUICKTIME' ||
      containerUpperForHeader === 'MP3' ||
      containerUpperForHeader === 'MPEG';
    const codecUpperInitial = codec.trim().toUpperCase();
    const isGenericWavCodec =
      (containerUpperForHeader === 'WAV' || containerUpperForHeader === 'WAVE') &&
      (!codecUpperInitial || codecUpperInitial === 'UNKNOWN' || codecUpperInitial === 'WAV' || codecUpperInitial === 'WAVE');
    const isGenericAiffCodec =
      (containerUpperForHeader === 'AIFF' || containerUpperForHeader === 'AIF' || containerUpperForHeader === 'AIFC') &&
      (!codecUpperInitial ||
        codecUpperInitial === 'UNKNOWN' ||
        codecUpperInitial === 'AIFF' ||
        codecUpperInitial === 'AIF' ||
        codecUpperInitial === 'AIFC');
    const isGenericMp4Codec =
      (containerUpperForHeader === 'M4A' ||
        containerUpperForHeader === 'MP4' ||
        containerUpperForHeader === 'QUICKTIME') &&
      (!codecUpperInitial ||
        codecUpperInitial === 'UNKNOWN' ||
        codecUpperInitial === 'M4A' ||
        codecUpperInitial === 'MP4' ||
        codecUpperInitial === 'QUICKTIME');
    const isAlacUnverifiedCodec =
      (containerUpperForHeader === 'M4A' ||
        containerUpperForHeader === 'MP4' ||
        containerUpperForHeader === 'QUICKTIME') &&
      codecUpperInitial.includes('ALAC') &&
      scanTechnical === null;
    const needsHeaderSpecs =
      (scanTechnical === null &&
        (sampleRateHz === null ||
          channels === null ||
          (lossless && bitsPerSample === null) ||
          durationMs === null)) ||
      ((isGenericWavCodec || isGenericAiffCodec) && lossless !== false) ||
      isGenericMp4Codec ||
      isAlacUnverifiedCodec;
    let wholeDiscHeaderRejected = false;
    const computedVersionId = `lv:${digest}`;
    const computedContentRevision = `lc:${digest}`;
    const allowedToInspectLocalFile =
      !canInspectLocalFile ||
      canInspectLocalFile({
        datasetId,
        localTrackUuid: row.track_id,
        assetId: row.asset_id,
        fileRevision,
        versionId: computedVersionId,
        contentRevision: computedContentRevision,
        trackId,
      });
    if (allowedToInspectLocalFile && needsHeaderSpecs && available && sourceRootPath && !parsedSeg.isCueSegment) {
      const cap = visibility.sourceRootIdentity?.capability;
      const rootIdentityKey = cap
        ? `${cap.dev}|${cap.ino}|${cap.readonlyRemountProof?.evidenceSha256 ?? ''}|${scanFileSignature ?? ''}`
        : 'legacy';
      const cacheKey = `${row.asset_id}|${fileRevision}|${sourceRootPath}|${row.relative}|${rootIdentityKey}`;
      let probed: OneAudioHeaderProbeResult | undefined = headerCache.get(cacheKey);
      if (probed === undefined && headerPeekBudget.remaining > 0) {
        headerPeekBudget.remaining -= 1;
        probed = probeOriginalAudioHeaderFromAuthorizedPathSync(sourceRootPath, row.relative, container);
        // Never cache transient `missing_or_unreadable` results permanently (e.g., remounted storage).
        if (probed.kind !== 'missing_or_unreadable') {
          if (headerCache.size >= MAX_HEADER_CACHE_ENTRIES) {
            const oldest = headerCache.keys().next().value;
            if (oldest !== undefined) headerCache.delete(oldest);
          }
          headerCache.set(cacheKey, probed);
        }
      }
      if (probed?.kind === 'parsed') {
        const header = probed.header;
        sampleRateHz = header.sampleRateHz ?? sampleRateHz;
        bitsPerSample = header.bitsPerSample ?? bitsPerSample;
        channels = header.channels ?? channels;
        totalFrames = header.totalFrames ?? totalFrames;
        durationMs = durationMs ?? header.durationMs;
        bitrateKbps = bitrateKbps ?? header.bitrateKbps;
        lossless = header.lossless;
        const codecUpper = codec.trim().toUpperCase();
        if (
          header.codec &&
          (!codecUpper ||
            codecUpper === 'UNKNOWN' ||
            codecUpper === 'WAV' ||
            codecUpper === 'WAVE' ||
            codecUpper === 'AIFF' ||
            codecUpper === 'AIF' ||
            codecUpper === 'AIFC' ||
            codecUpper === 'M4A' ||
            codecUpper === 'MP4' ||
            codecUpper === 'QUICKTIME' ||
            codecUpper === 'MPEG')
        ) {
          codec = header.codec;
        }
      } else if (
        probed?.kind === 'unsupported_wav_codec' ||
        probed?.kind === 'unsupported_aiff_codec' ||
        probed?.kind === 'unsupported_mp4_codec'
      ) {
        codec = probed.codec;
        lossless = false;
        if (isWholeDiscOverlay) wholeDiscHeaderRejected = true;
      } else if (probed?.kind === 'unparsed') {
        if (containerUpperForHeader === 'WAV' || containerUpperForHeader === 'WAVE') {
          codec = 'UNKNOWN_WAV';
          lossless = false;
        } else if (
          containerUpperForHeader === 'AIFF' ||
          containerUpperForHeader === 'AIF' ||
          containerUpperForHeader === 'AIFC'
        ) {
          codec = 'UNKNOWN_AIFC';
          lossless = false;
        } else if (
          containerUpperForHeader === 'M4A' ||
          containerUpperForHeader === 'MP4' ||
          containerUpperForHeader === 'QUICKTIME'
        ) {
          codec = 'UNKNOWN_MP4';
          lossless = false;
        }
        if (isWholeDiscOverlay && isHeaderVerifiableContainer) {
          wholeDiscHeaderRejected = true;
        }
      } else if (probed?.kind === 'missing_or_unreadable') {
        // Leave `codec` & `lossless` untouched (NEVER coerce to `'PCM'` and NEVER flip `lossless` to `false`)
        // so `/originals/:id/meta` preserves `409 ORIGINAL_NOT_ELIGIBLE (detail.reason: 'source_unavailable')`.
        if (isWholeDiscOverlay && isHeaderVerifiableContainer) {
          wholeDiscHeaderRejected = true;
        }
      }
    }

    if (durationMs === null && !parsedSeg.isCueSegment && totalFrames !== null && sampleRateHz !== null && sampleRateHz > 0) {
      durationMs = Math.round((totalFrames / sampleRateHz) * 1000);
    }

    const { albumDir, dirDiscNumber } = normalizeAlbumDirAndDisc(dir);

    const audioSpec = {
      container,
      codec,
      sampleRateHz,
      bitsPerSample,
      channels,
      bitrateKbps,
      totalFrames,
      lossless,
    };

    // C25 `whole_disc_master` protection vs true-backup hiding:
    // - True backup (same directory or child disc subdir has live split/CUE tracks) -> HIDDEN (`available: false`, `sourceRootPath: null`).
    // - Sole standalone whole-disc in 0-split directory -> PROTECTED ONLY IF available, non-CUE, and One-original-eligible!
    //   Ineligible standalone whole-disc (`.ape`, `.dsf`, compressed ADPCM WAV, missing/unauthorized) -> HIDDEN ("无资格的不取").
    //   Protected standalone whole-disc NEVER receives a single-track `recordingId` ("同录音不得误替").
    let isStandaloneWholeDisc = false;
    let hiddenByWholeDiscPolicy = false;
    if (isWholeDiscOverlay) {
      if (standaloneWholeDiscUuids !== null) {
        isStandaloneWholeDisc = standaloneWholeDiscUuids.has(row.track_id);
      } else if (
        !wholeDiscHeaderRejected &&
        available &&
        !parsedSeg.isCueSegment &&
        classifyOneOriginalFormat(audioSpec, false).eligible &&
        dbForWholeDiscCheck !== null
      ) {
        isStandaloneWholeDisc = !hasNonWholeSiblingInDir(dbForWholeDiscCheck, {
          rootId: row.root_id,
          dir,
          albumDir,
          wholeTrackId: row.track_id,
          catalogRootObj,
          gov,
          dirCheckCache: dirCheckCache ?? new Map<string, boolean>(),
        });
      }
      if (!isStandaloneWholeDisc) {
        hiddenByWholeDiscPolicy = true;
        available = false;
        sourceRootPath = null;
        rootAuthorized = false;
        if (excludeHidden) {
          return null;
        }
      }
    }

    const editionLabel = formatEditionLabel(sampleRateHz, bitsPerSample, container);

    // Authoritative recordingId matching RecommendationsStore (`computeRecordingIdentity`).
    // Standalone whole-disc masters and hidden governance backups NEVER bind to a single-track recordingId!
    const recordingId =
      isStandaloneWholeDisc || hiddenByWholeDiscPolicy || visibility.hiddenFromCatalog
        ? null
        : pinnedRecordingId ??
          (hasEffectiveTitle
            ? computeRecordingIdentity({
                title,
                artists,
                album,
                ...(durationMs !== null ? { durationMs } : {}),
              }).recordingId
            : null);

    const effectiveAlbumTitle =
      (editionLink?.editionTitle && editionLink.editionTitle.trim()) ||
      (typeof effective.album === 'string' && effective.album.trim()) ||
      govOverlay?.album ||
      (albumDir ? path.posix.basename(albumDir) : dir ? path.posix.basename(dir) : '单曲');

    const albumId = activeEditionId
      ? `alb:${datasetId}:${activeEditionId}`
      : `alb:${datasetId}:${sha256Json([row.root_id, albumDir]).slice(0, 16)}`;

    const discNumber =
      editionLink?.disc ??
      parseOrdinalValue((effective as Record<string, unknown>).disc) ??
      parseOrdinalValue((effective as Record<string, unknown>).discNumber) ??
      dirDiscNumber ??
      null;
    const trackNumber =
      editionLink?.trackNumber ??
      parseOrdinalValue((effective as Record<string, unknown>).track) ??
      parseOrdinalValue((effective as Record<string, unknown>).trackNumber) ??
      null;
    const year =
      parseYearValue((effective as Record<string, unknown>).year) ??
      parseYearValue((effective as Record<string, unknown>).date) ??
      parseYearValue((effective as Record<string, unknown>).releaseDate) ??
      govOverlay?.year ??
      null;
    const rawVersionField = (effective as Record<string, unknown>).version;
    const releaseEdition =
      editionLink?.releaseEdition ??
      (typeof rawVersionField === 'string' && rawVersionField.trim() ? rawVersionField.trim() : null);

    return {
      datasetId,
      source: 'local',
      trackId,
      localTrackUuid: row.track_id,
      sourceItemId: `ls:${datasetId}:${row.asset_id}`,
      assetId: row.asset_id,
      recordingId,
      versionId: `lv:${digest}`,
      contentRevision: `lc:${digest}`,
      fileRevision,
      title,
      artists,
      album: effectiveAlbumTitle,
      albumArtist,
      albumId,
      editionId: activeEditionId,
      ...(artworkMeta?.artworkId ? { artworkId: artworkMeta.artworkId } : {}),
      ...(artworkMeta?.revision ? { artworkRevision: artworkMeta.revision } : {}),
      ...(artworkMeta?.sha256 ? { artworkSha256: artworkMeta.sha256 } : {}),
      discNumber,
      trackNumber,
      editionSequence: editionLink?.sequence ?? null,
      year,
      releaseEdition,
      addedAt: creationEntry?.iso ?? null,
      addedAtMs: creationEntry?.ms ?? null,
      addedAtSource: creationEntry?.source ?? 'unknown',
      firstCreationRowId: creationEntry?.rowid ?? null,
      editionLabel,
      durationMs,
      audio: audioSpec,
      isCueSegment: parsedSeg.isCueSegment,
      cueRange: parsedSeg.cueRange,
      sourceRootId: row.root_id,
      sourceRootPath,
      relativePath: row.relative,
      rootAuthorized,
      available,
      ...(visibility.sourceRootIdentity ? { sourceRootIdentity: visibility.sourceRootIdentity } : {}),
      ...(scanFileSignature ? { expectedFileSignature: scanFileSignature } : {}),
      ...(isStandaloneWholeDisc ? { isStandaloneWholeDisc: true } : {}),
    };
  } catch {
    return null;
  }
}

interface LedgerRow {
  rowid: number;
  operation: string;
  request: string;
  result: string;
}

function safeParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asUuidString(v: unknown): string | null {
  return typeof v === 'string' && BARE_UUID_RE.test(v) ? v : null;
}

/**
 * Reconstructs the pre-delta canonical `mt:<datasetId>:<trackUuid>:<oldGroupHash>` from ledger history
 * at `rowid <= upToRowId` so moved/deleted/unavailable tracks emit exact matching tombstones.
 */
function reconstructPreDeltaTrackId(
  db: DatabaseSync,
  datasetId: string,
  trackUuid: string,
  upToRowId: number,
  currentTrackRow?: RawCatalogJoinRow,
  currentEditionId?: string | null,
): { kind: 'found'; trackId: string } | { kind: 'created_after_watermark' } | { kind: 'unknown' } {
  // Check if this track was created AFTER upToRowId
  const createdAfter = db
    .prepare(
      `SELECT 1 AS hit FROM local_catalog_ledger
       WHERE rowid > ? AND operation = 'create-track' AND json_extract(result, '$.id') = ?
       LIMIT 1`,
    )
    .get(upToRowId, trackUuid) as { hit?: number } | undefined;
  if (createdAfter?.hit) {
    return { kind: 'created_after_watermark' };
  }

  // 1. Find pre-delta assetId for trackUuid (latest create-track / select-asset at rowid <= upToRowId)
  const trackLedger = db
    .prepare(
      `SELECT operation, request, result FROM local_catalog_ledger
       WHERE rowid <= ? AND operation IN ('create-track', 'select-asset')
         AND (json_extract(result, '$.id') = ? OR json_extract(request, '$.trackId') = ?)
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(upToRowId, trackUuid, trackUuid) as { operation: string; request: string; result: string } | undefined;

  let preAssetId: string | null = null;
  if (trackLedger) {
    const res = safeParseObject(trackLedger.result);
    const req = safeParseObject(trackLedger.request);
    preAssetId = asUuidString(res?.assetId) ?? asUuidString(req?.assetId);
  } else if (currentTrackRow) {
    // Track existed before ledger tracking started (seeded directly into table before first delta)
    preAssetId = currentTrackRow.asset_id;
  }

  if (!preAssetId) {
    return { kind: 'unknown' };
  }

  // 2. Find pre-delta (rootId, relative) for preAssetId at rowid <= upToRowId
  const assetLedger = db
    .prepare(
      `SELECT operation, request, result FROM local_catalog_ledger
       WHERE rowid <= ? AND operation IN ('register-asset', 'move-asset', 'replace-asset')
         AND (json_extract(result, '$.id') = ? OR json_extract(request, '$.assetId') = ?)
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(upToRowId, preAssetId, preAssetId) as { operation: string; request: string; result: string } | undefined;

  let preRootId: string | null = null;
  let preRelative: string | null = null;
  if (assetLedger) {
    const res = safeParseObject(assetLedger.result);
    const req = safeParseObject(assetLedger.request);
    preRootId = asUuidString(res?.libraryRootId) ?? asUuidString(req?.libraryRootId);
    preRelative = typeof req?.relative === 'string' && req.relative.length > 0 ? req.relative : null;
  }

  // Fallback to current asset table ONLY if no asset move/replace occurred after upToRowId
  if ((!preRootId || !preRelative) && currentTrackRow && currentTrackRow.asset_id === preAssetId) {
    const movedAfter = db
      .prepare(
        `SELECT 1 AS hit FROM local_catalog_ledger
         WHERE rowid > ? AND operation IN ('move-asset', 'replace-asset')
           AND (json_extract(result, '$.id') = ? OR json_extract(request, '$.assetId') = ?)
         LIMIT 1`,
      )
      .get(upToRowId, preAssetId, preAssetId) as { hit?: number } | undefined;
    if (!movedAfter?.hit) {
      preRootId = currentTrackRow.root_id;
      preRelative = currentTrackRow.relative;
    }
  }

  if (!preRootId || !preRelative) {
    return { kind: 'unknown' };
  }

  // 3. Reconstruct pre-delta active editionId if any edition link/remove happened
  let preEditionId: string | null = currentEditionId ?? null;
  const editionChangedAfter = db
    .prepare(
      `SELECT 1 AS hit FROM local_catalog_ledger
       WHERE rowid > ? AND operation IN ('link-edition-track', 'remove-edition-track')
         AND (json_extract(result, '$.trackId') = ? OR json_extract(request, '$.trackId') = ?)
       LIMIT 1`,
    )
    .get(upToRowId, trackUuid, trackUuid) as { hit?: number } | undefined;

  if (editionChangedAfter?.hit) {
    const priorEditionRows = db
      .prepare(
        `SELECT result FROM local_catalog_ledger
         WHERE rowid <= ? AND operation IN ('link-edition-track', 'remove-edition-track')
           AND json_extract(result, '$.trackId') = ?
         ORDER BY rowid ASC`,
      )
      .all(upToRowId, trackUuid) as Array<{ result: string }>;
    const activeByLinkId = new Map<string, string>();
    for (const r of priorEditionRows) {
      const obj = safeParseObject(r.result);
      const linkId = asUuidString(obj?.id);
      const edId = asUuidString(obj?.editionId);
      if (!linkId || !edId) continue;
      if (obj?.active === true) activeByLinkId.set(linkId, edId);
      else activeByLinkId.delete(linkId);
    }
    preEditionId = activeByLinkId.values().next().value ?? null;
  }

  return {
    kind: 'found',
    trackId: buildCanonicalTrackId(datasetId, trackUuid, preRootId, preRelative, preEditionId),
  };
}

export function sortAlbumTracksCanonical<T extends MobileOneCatalogTrackRecord>(tracks: readonly T[]): T[] {
  return [...tracks].sort((a, b) => {
    const discA = a.discNumber ?? Number.MAX_SAFE_INTEGER;
    const discB = b.discNumber ?? Number.MAX_SAFE_INTEGER;
    if (discA !== discB) return discA - discB;
    const trkA = a.trackNumber ?? Number.MAX_SAFE_INTEGER;
    const trkB = b.trackNumber ?? Number.MAX_SAFE_INTEGER;
    if (trkA !== trkB) return trkA - trkB;
    const seqA = a.editionSequence ?? Number.MAX_SAFE_INTEGER;
    const seqB = b.editionSequence ?? Number.MAX_SAFE_INTEGER;
    if (seqA !== seqB) return seqA - seqB;
    const relA = a.relativePath ?? a.title;
    const relB = b.relativePath ?? b.title;
    const relCmp = relA.localeCompare(relB, 'en', { numeric: true });
    if (relCmp !== 0) return relCmp;
    return a.trackId.localeCompare(b.trackId);
  });
}

export function groupTracksIntoReleases(tracks: readonly MobileOneCatalogTrackRecord[]): MobileOneRecentReleaseEntry[] {
  const byAlbum = new Map<string, MobileOneCatalogTrackRecord[]>();
  for (const tr of tracks) {
    const albId = tr.albumId ?? `alb:${tr.datasetId}:${sha256Json([tr.album, tr.albumArtist]).slice(0, 16)}`;
    const list = byAlbum.get(albId) ?? [];
    list.push(tr);
    byAlbum.set(albId, list);
  }
  const releases: Array<MobileOneRecentReleaseEntry & { _firstCreationRowId: number }> = [];
  for (const [albumId, members] of byAlbum.entries()) {
    const sorted = sortAlbumTracksCanonical(members);
    const first = sorted[0]!;
    const discs = new Set<number>();
    const artistSet = new Set<string>();
    let editionId: string | null = null;
    let releaseEdition: string | null = null;
    let year: number | null = null;
    // Genuine release addition time:
    // 1. If any track carries `ledger_create_edition`, use that authoritative edition creation timestamp.
    // 2. Otherwise use the EARLIEST genuine creation timestamp among tracks in this release (so a late edit/re-scan/bonus file never jumps an old release ahead).
    // 3. If no genuine creation timestamp exists, remain honestly `null` (`addedAtSource: 'unknown'`).
    let editionCreation: { iso: string; ms: number; source: MobileOneAddedAtSource; rowid: number } | null = null;
    let earliestTrackCreation: { iso: string; ms: number; source: MobileOneAddedAtSource; rowid: number } | null = null;
    for (const tr of sorted) {
      if (tr.discNumber !== null && tr.discNumber !== undefined) discs.add(tr.discNumber);
      for (const a of tr.artists) {
        if (a.trim()) artistSet.add(a.trim());
      }
      if (!editionId && tr.editionId) editionId = tr.editionId;
      if (!releaseEdition && tr.releaseEdition) releaseEdition = tr.releaseEdition;
      if (year === null && tr.year !== null && tr.year !== undefined) year = tr.year;
      if (typeof tr.addedAtMs === 'number' && Number.isFinite(tr.addedAtMs) && tr.addedAt) {
        const src: MobileOneAddedAtSource = tr.addedAtSource ?? 'unknown';
        const rowid = tr.firstCreationRowId ?? 0;
        if (src === 'ledger_create_edition') {
          if (!editionCreation || tr.addedAtMs < editionCreation.ms) {
            editionCreation = { iso: tr.addedAt, ms: tr.addedAtMs, source: src, rowid };
          }
        } else if (src !== 'unknown') {
          if (!earliestTrackCreation || tr.addedAtMs < earliestTrackCreation.ms) {
            earliestTrackCreation = { iso: tr.addedAt, ms: tr.addedAtMs, source: src, rowid };
          }
        }
      }
    }
    const chosenCreation = editionCreation ?? earliestTrackCreation;
    releases.push({
      albumId,
      editionId,
      title: first.album,
      releaseEdition,
      albumArtist: first.albumArtist,
      artists: artistSet.size > 0 ? [...artistSet] : [...first.artists],
      year,
      trackCount: sorted.length,
      discCount: Math.max(1, discs.size),
      addedAt: chosenCreation?.iso ?? null,
      addedAtMs: chosenCreation?.ms ?? null,
      addedAtSource: chosenCreation?.source ?? 'unknown',
      tracks: sorted,
      _firstCreationRowId: chosenCreation?.rowid ?? -1,
    });
  }
  releases.sort((a, b) => {
    const aHas = a.addedAtMs !== null;
    const bHas = b.addedAtMs !== null;
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (a.addedAtMs !== null && b.addedAtMs !== null && a.addedAtMs !== b.addedAtMs) {
      return b.addedAtMs - a.addedAtMs;
    }
    if (a._firstCreationRowId !== b._firstCreationRowId) {
      return b._firstCreationRowId - a._firstCreationRowId;
    }
    return a.albumId.localeCompare(b.albumId);
  });
  return releases.map(({ _firstCreationRowId: _ignored, ...rest }) => rest);
}

function resolveSafeAuthorizedFile(
  sourceRootPath: string,
  relativePath: string,
): { realPath: string; size: number } | null {
  if (!sourceRootPath || !relativePath || path.isAbsolute(relativePath)) return null;
  const segments = relativePath.split(/[\\/]/u);
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;
  try {
    const rootReal = realpathSync(sourceRootPath);
    const rootStat = lstatSync(sourceRootPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    const candidate = path.join(rootReal, ...segments);
    const st = lstatSync(candidate);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const fileReal = realpathSync(candidate);
    const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
    if (!fileReal.startsWith(prefix)) return null;
    return { realPath: fileReal, size: st.size };
  } catch {
    return null;
  }
}

function detectImageContentType(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

export function readAuthorizedFolderArtworkSync(
  datasetId: string,
  track: MobileOneCatalogTrackRecord,
  includeBytes: boolean,
  resizeThumbnail?: (bytes: Uint8Array, maxPx: 96 | 160 | 256 | 512) => { contentType: 'image/jpeg' | 'image/png'; bytes: Uint8Array } | null,
  size: 96 | 160 | 256 | 512 = 256,
): MobileOneResolvedArtworkAsset | null {
  if (!track.sourceRootPath || !track.relativePath || track.rootAuthorized === false) return null;
  const dir = parentDirOf(track.relativePath);
  const { albumDir } = normalizeAlbumDirAndDisc(dir);
  const candidateDirs = albumDir && albumDir !== dir ? [dir, albumDir] : [dir];
  let rootReal: string;
  try {
    const rootStat = lstatSync(track.sourceRootPath);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    rootReal = realpathSync(track.sourceRootPath);
  } catch {
    return null;
  }

  for (const relDir of candidateDirs) {
    const absDir = relDir ? path.join(rootReal, ...relDir.split('/')) : rootReal;
    let names: string[];
    try {
      const dirStat = lstatSync(absDir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      const dirReal = realpathSync(absDir);
      if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}${path.sep}`)) continue;
      names = readdirSync(dirReal);
    } catch {
      continue;
    }
    const lowerMap = new Map<string, string>();
    for (const n of names) {
      lowerMap.set(n.toLowerCase(), n);
    }
    for (const target of COVER_FILENAMES) {
      const actualName = lowerMap.get(target);
      if (!actualName) continue;
      const relFile = relDir ? `${relDir}/${actualName}` : actualName;
      const safe = resolveSafeAuthorizedFile(track.sourceRootPath, relFile);
      if (!safe || safe.size < 16 || safe.size > MAX_FOLDER_ARTWORK_SOURCE_BYTES) continue;
      let rawBytes: Uint8Array;
      try {
        rawBytes = new Uint8Array(readFileSync(safe.realPath));
      } catch {
        continue;
      }
      let contentType = detectStrictImageContentType(rawBytes);
      if (!contentType) continue;
      let finalBytes = rawBytes;
      if (resizeThumbnail) {
        try {
          const resized = resizeThumbnail(rawBytes, size);
          if (resized && resized.bytes.byteLength >= 8 && resized.bytes.byteLength <= MAX_THUMB_BYTES) {
            const verifiedType = detectStrictImageContentType(resized.bytes);
            if (verifiedType && verifiedType === resized.contentType) {
              finalBytes = resized.bytes;
              contentType = verifiedType;
            }
          }
        } catch {
          // keep original if within thumb cap
        }
      }
      if (finalBytes.byteLength < 8 || finalBytes.byteLength > MAX_THUMB_BYTES) continue;
      const verifiedFinalType = detectStrictImageContentType(finalBytes);
      if (!verifiedFinalType) continue;
      contentType = verifiedFinalType;
      const sha256 = createHash('sha256').update(finalBytes).digest('hex');
      const artworkId = `awf:${datasetId}:${sha256Json([track.albumId ?? relDir, relFile]).slice(0, 24)}`;
      const revision = `af:${sha256.slice(0, 16)}`;
      return {
        meta: {
          artworkId,
          revision,
          sha256,
          contentType,
          byteLength: finalBytes.byteLength,
          ownership: 'local_folder',
          status: 'available',
          rightsState: 'authorized_local',
          cacheableOffline: true,
        },
        bytes: includeBytes ? finalBytes : null,
      };
    }
  }
  return null;
}

/** Strict read-only LRC & plain-text lyrics parser (matching Mousa local-timed-lyrics / content-local-lyrics rules; NEVER fabricates timestamps). */
export function parseOneLocalLyricsBytes(raw: Uint8Array): {
  readonly format: 'lrc' | 'plain';
  readonly synced: boolean;
  readonly lines: readonly MobileOneLyricsLine[];
  readonly rawText: string;
  readonly sha256: string;
} | null {
  if (raw.byteLength < 1 || raw.byteLength > MAX_LOCAL_LYRICS_BYTES) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    if (raw.byteLength >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
      try {
        text = new TextDecoder('utf-16le', { fatal: true }).decode(raw.subarray(2));
      } catch {
        return null;
      }
    } else if (raw.byteLength >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
      try {
        text = new TextDecoder('utf-16be', { fatal: true }).decode(raw.subarray(2));
      } catch {
        return null;
      }
    } else {
      try {
        text = new TextDecoder('gb18030', { fatal: true }).decode(raw);
      } catch {
        return null;
      }
    }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) return null;

  const rawLines = text.split(/\r\n|\n|\r/u);
  const tsPattern = /^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/u;
  const timedRows: Array<{ startMs: number; text: string }> = [];
  const plainRows: string[] = [];
  let offsetMs = 0;
  let offsetSeen = false;
  let seenTimed = false;
  let seenPlain = false;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^\[(?:ar|al|ti|au|by|re|ve|id|hash|sign|qq|total|length|language|tool):[^\]\r\n]*\]$/iu.test(line)) {
      continue;
    }
    const shift = /^\[offset:([+-]?\d{1,8})\]$/iu.exec(line);
    if (shift) {
      if (offsetSeen) return null;
      offsetSeen = true;
      offsetMs = Number(shift[1]);
      continue;
    }
    const starts: number[] = [];
    let rest = line;
    for (;;) {
      const m = tsPattern.exec(rest);
      if (!m) break;
      const mins = Number(m[1]);
      const secs = Number(m[2]);
      const frac = Number((m[3] ?? '').padEnd(3, '0'));
      const startMs = mins * 60_000 + secs * 1000 + frac;
      if (secs >= 60 || !Number.isSafeInteger(startMs) || startMs > MAX_LOCAL_LYRICS_TIME_MS) return null;
      starts.push(startMs);
      rest = rest.slice(m[0].length);
    }
    if (starts.length > 0) {
      seenTimed = true;
      const body = rest.trim();
      if (!body) continue; // valid timed interlude line
      if (Buffer.byteLength(body, 'utf8') > 4096) return null;
      const boundedBody = body.length > 500 ? truncateUtf16Safe(body, 500) : body;
      for (const s of starts) {
        timedRows.push({ startMs: s, text: boundedBody });
        if (timedRows.length > MAX_LOCAL_LYRICS_LINES) return null;
      }
    } else {
      if (line.startsWith('[')) return null; // malformed bracket timestamp
      seenPlain = true;
      if (Buffer.byteLength(line, 'utf8') > 4096) return null;
      plainRows.push(line);
      if (plainRows.length > MAX_LOCAL_LYRICS_LINES) return null;
    }
  }

  if (seenTimed && seenPlain) return null; // mixed corrupt file
  if (seenTimed && timedRows.length > 0) {
    const adjusted = timedRows.map((row) => ({
      startMs: row.startMs + offsetMs,
      text: row.text,
    }));
    if (adjusted.some((r) => r.startMs < 0 || r.startMs > MAX_LOCAL_LYRICS_TIME_MS)) return null;
    adjusted.sort((a, b) => a.startMs - b.startMs);
    const lines: MobileOneLyricsLine[] = adjusted.map((row, idx) => {
      const next = adjusted[idx + 1];
      const endMs = next && next.startMs > row.startMs ? next.startMs : null;
      return { index: idx, startMs: row.startMs, endMs, text: row.text };
    });
    const canonical = lines
      .map((l) => {
        const s = l.startMs ?? 0;
        const mm = String(Math.floor(s / 60_000)).padStart(2, '0');
        const ss = String(Math.floor((s % 60_000) / 1000)).padStart(2, '0');
        const ms = String(s % 1000).padStart(3, '0');
        return `[${mm}:${ss}.${ms}]${l.text}`;
      })
      .join('\n');
    const sha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
    const result = { format: 'lrc' as const, synced: true, lines, rawText: canonical, sha256 };
    return validateOneLyricsContractInvariants(result) ? result : null;
  }
  if (seenPlain && plainRows.length > 0) {
    const lines: MobileOneLyricsLine[] = plainRows.map((t, idx) => ({
      index: idx,
      startMs: null,
      endMs: null,
      text: t,
    }));
    const canonical = plainRows.join('\n');
    const sha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
    const result = { format: 'plain' as const, synced: false, lines, rawText: canonical, sha256 };
    return validateOneLyricsContractInvariants(result) ? result : null;
  }
  return null;
}

export function readAuthorizedLocalTrackLyricsSync(
  track: MobileOneCatalogTrackRecord,
  input: {
    includeContent: boolean;
    memberId: string;
    readPrivateLyrics?: (trackUuid: string, memberId: string) => { text: string; confirmed: boolean } | null;
  },
): MobileOneResolvedTrackLyrics {
  const buildEmpty = (
    status: MobileOneLyricsMeta['status'],
    rightsState: MobileOneLyricsMeta['rightsState'],
    ownership: MobileOneLyricsMeta['ownership'],
  ): MobileOneResolvedTrackLyrics => ({
    meta: {
      trackId: track.trackId,
      versionId: track.versionId,
      contentRevision: track.contentRevision,
      recordingId: track.recordingId,
      status,
      rightsState,
      ownership,
      cacheableOffline: false,
      revision: null,
      sha256: null,
      format: 'none',
      synced: false,
      lineCount: 0,
    },
    lines: [],
    rawText: null,
  });

  if (track.source === 'netease') {
    return buildEmpty('rights_restricted', 'online_rights_restricted', 'provider_online');
  }
  if (!track.sourceRootPath || track.rootAuthorized === false) {
    return buildEmpty('unauthorized', 'root_unauthorized', 'none');
  }
  if (track.isCueSegment || !track.relativePath) {
    return buildEmpty('missing', 'not_present', 'none');
  }

  const privateEntry =
    track.localTrackUuid && input.readPrivateLyrics
      ? input.readPrivateLyrics(track.localTrackUuid, input.memberId)
      : null;

  if (privateEntry?.confirmed && privateEntry.text) {
    const parsed = parseOneLocalLyricsBytes(Buffer.from(privateEntry.text, 'utf8'));
    if (parsed) {
      const revision = `ly:${createHash('sha256')
        .update(JSON.stringify([track.trackId, track.versionId, track.contentRevision, 'private_confirmed', parsed.sha256]))
        .digest('hex')
        .slice(0, 24)}`;
      return {
        meta: {
          trackId: track.trackId,
          versionId: track.versionId,
          contentRevision: track.contentRevision,
          recordingId: track.recordingId,
          status: 'available',
          rightsState: 'member_private_confirmed',
          ownership: 'local_private_confirmed',
          cacheableOffline: true,
          revision,
          sha256: parsed.sha256,
          format: parsed.format,
          synced: parsed.synced,
          lineCount: parsed.lines.length,
        },
        lines: input.includeContent ? parsed.lines : [],
        rawText: input.includeContent ? parsed.rawText : null,
      };
    }
  }

  const canReadAuthorizedFiles = isOneSourceFileSignatureCompatibleWithRoot(
    track.sourceRootIdentity,
    track.expectedFileSignature,
  );

  const slash = track.relativePath.lastIndexOf('/');
  const dot = track.relativePath.lastIndexOf('.');
  if (canReadAuthorizedFiles && dot > slash) {
    const lrcRel = `${track.relativePath.slice(0, dot)}.lrc`;
    const safeLrc = resolveSafeAuthorizedFile(track.sourceRootPath, lrcRel);
    if (safeLrc && safeLrc.size > 0 && safeLrc.size <= MAX_LOCAL_LYRICS_BYTES) {
      try {
        const rawBytes = new Uint8Array(readFileSync(safeLrc.realPath));
        const parsed = parseOneLocalLyricsBytes(rawBytes);
        if (parsed) {
          const revision = `ly:${createHash('sha256')
            .update(JSON.stringify([track.trackId, track.versionId, track.contentRevision, 'sidecar', parsed.sha256]))
            .digest('hex')
            .slice(0, 24)}`;
          return {
            meta: {
              trackId: track.trackId,
              versionId: track.versionId,
              contentRevision: track.contentRevision,
              recordingId: track.recordingId,
              status: 'available',
              rightsState: 'authorized_local',
              ownership: 'local_sidecar',
              cacheableOffline: true,
              revision,
              sha256: parsed.sha256,
              format: parsed.format,
              synced: parsed.synced,
              lineCount: parsed.lines.length,
            },
            lines: input.includeContent ? parsed.lines : [],
            rawText: input.includeContent ? parsed.rawText : null,
          };
        }
      } catch {
        // treat unreadable as missing
      }
    }
  }

  // Tier 3: Embedded lyrics tags inside the authorized local audio file (FLAC Vorbis / ID3v2 SYLT+USLT / MP4 ©lyr)
  if (canReadAuthorizedFiles) {
    const safeAudio = resolveSafeAuthorizedFile(track.sourceRootPath, track.relativePath);
    if (safeAudio && safeAudio.size >= 12) {
      const embeddedCandidates = readEmbeddedLyricsCandidatesFromFileSync(safeAudio.realPath);
      let bestParsed: ReturnType<typeof parseOneLocalLyricsBytes> = null;
      for (const candidate of embeddedCandidates) {
        const parsed = parseOneLocalLyricsBytes(Buffer.from(candidate, 'utf8'));
        if (!parsed) continue;
        if (parsed.synced) {
          bestParsed = parsed;
          break;
        }
        if (!bestParsed) {
          bestParsed = parsed;
        }
      }
      if (bestParsed) {
        const revision = `ly:${createHash('sha256')
          .update(
            JSON.stringify([track.trackId, track.versionId, track.contentRevision, 'embedded', bestParsed.sha256]),
          )
          .digest('hex')
          .slice(0, 24)}`;
        return {
          meta: {
            trackId: track.trackId,
            versionId: track.versionId,
            contentRevision: track.contentRevision,
            recordingId: track.recordingId,
            status: 'available',
            rightsState: 'authorized_local',
            ownership: 'local_embedded',
            cacheableOffline: true,
            revision,
            sha256: bestParsed.sha256,
            format: bestParsed.format,
            synced: bestParsed.synced,
            lineCount: bestParsed.lines.length,
          },
          lines: input.includeContent ? bestParsed.lines : [],
          rawText: input.includeContent ? bestParsed.rawText : null,
        };
      }
    }
  }

  if (privateEntry && !privateEntry.confirmed && privateEntry.text) {
    const parsed = parseOneLocalLyricsBytes(Buffer.from(privateEntry.text, 'utf8'));
    if (parsed) {
      const revision = `ly:${createHash('sha256')
        .update(JSON.stringify([track.trackId, track.versionId, track.contentRevision, 'private', parsed.sha256]))
        .digest('hex')
        .slice(0, 24)}`;
      return {
        meta: {
          trackId: track.trackId,
          versionId: track.versionId,
          contentRevision: track.contentRevision,
          recordingId: track.recordingId,
          status: 'available',
          rightsState: 'member_private_confirmed',
          ownership: 'local_private_confirmed',
          cacheableOffline: true,
          revision,
          sha256: parsed.sha256,
          format: parsed.format,
          synced: parsed.synced,
          lineCount: parsed.lines.length,
        },
        lines: input.includeContent ? parsed.lines : [],
        rawText: input.includeContent ? parsed.rawText : null,
      };
    }
  }

  return buildEmpty('missing', 'not_present', 'none');
}

const MAX_SEARCH_INDEX_CACHE_ENTRIES = 24;

function escapeSqlLike(value: string): string {
  return value.replace(/[%_\\]/gu, '\\$&');
}

interface LightweightTrackSearchMeta {
  readonly trackUuid: string;
  readonly trackId: string;
  readonly rootId: string;
  readonly albumDir: string;
  readonly editionId: string | null;
  readonly albumId: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly albumArtist: string;
  readonly releaseEdition: string | null;
  readonly discNumber: number | null;
  readonly trackNumber: number | null;
  readonly editionSequence: number | null;
  readonly relativePath: string;
  readonly available: boolean;
}

interface CachedMatchedAlbumRef {
  readonly albumId: string;
  readonly editionId: string | null;
  readonly rootId: string;
  readonly albumDir: string;
  readonly matchedTrackCount: number;
}

interface CachedLocalSearchIndex {
  readonly trackUuids: readonly string[];
  readonly albums: readonly CachedMatchedAlbumRef[];
  readonly artists: readonly MobileOneUnifiedSearchArtist[];
}

/**
 * Lightweight search-only metadata extraction for candidate rows:
 * ZERO ledger queries, ZERO artwork queries, ZERO scan-state queries, ZERO recordingId hashing, ZERO disk/header I/O!
 * Keeps exact metadata override, edition title, availability, and albumId semantics aligned with `rowToCatalogTrack`.
 */
function extractLightweightTrackSearchMeta(
  datasetId: string,
  row: RawCatalogJoinRow,
  rawObsFields: LocalMetadata,
  editionLink: ActiveEditionLinkInfo | null,
  gov: GovernanceVisibilitySnapshot = EMPTY_GOVERNANCE_SNAPSHOT,
  management: LibraryManagementVisibilitySnapshot = EMPTY_MANAGEMENT_SNAPSHOT,
  standaloneWholeDiscUuids: ReadonlySet<string> = EMPTY_STRING_SET,
  liveSourceRoots: ReadonlyMap<string, LiveSourceRootEntry> | null = null,
): LightweightTrackSearchMeta | null {
  try {
    const activeEditionId = editionLink?.editionId ?? null;
    const trackObj = JSON.parse(row.track_data) as {
      segment?: unknown;
      metadata?: LocalMetadata;
    };
    const assetObj = JSON.parse(row.asset_data) as {
      status?: string;
      rootRevision?: string;
      libraryRootId?: string;
      sourceRootId?: string;
    };
    const catalogRootObj = row.catalog_root_data
      ? (JSON.parse(row.catalog_root_data) as {
          role?: string;
          revision?: string;
          sourceRootId?: string;
        })
      : null;
    const sourceRootObj = row.source_root_data
      ? (JSON.parse(row.source_root_data) as Record<string, unknown>)
      : null;

    const effSourceRootId = row.source_root_id ?? catalogRootObj?.sourceRootId ?? assetObj.sourceRootId ?? null;
    const liveSourceRoot = effSourceRootId && liveSourceRoots ? (liveSourceRoots.get(effSourceRootId) ?? null) : null;
    const parsedSeg = parseRealSegment(trackObj.segment ?? null);
    const visibility = evaluateTrackVisibility({
      trackId: row.track_id,
      rootId: row.root_id,
      sourceRootId: effSourceRootId,
      assetObj,
      catalogRootObj,
      sourceRootObj,
      liveSourceRoot,
      parsedSeg,
      alwaysHiddenTrackIds: gov.alwaysHiddenTrackIds,
      disabledRootIds: management.disabledRootIds,
    });
    if (visibility.hiddenFromCatalog) {
      return null;
    }
    if (gov.wholeDiscOverlayTrackIds.has(row.track_id) && !standaloneWholeDiscUuids.has(row.track_id)) {
      return null;
    }

    let overrideFields: LocalMetadata = {};
    if (row.override_data) {
      try {
        const parsedOverride = JSON.parse(row.override_data) as Partial<LocalMetadataOverride>;
        if (parsedOverride.fields && typeof parsedOverride.fields === 'object' && !Array.isArray(parsedOverride.fields)) {
          overrideFields = parsedOverride.fields;
        }
      } catch {
        // ignore malformed override
      }
    }

    const baseRaw: LocalMetadata =
      Object.keys(rawObsFields).length > 0
        ? rawObsFields
        : (trackObj.metadata && typeof trackObj.metadata === 'object' ? trackObj.metadata : {});
    const effective = mergeMetadataFields(baseRaw, overrideFields);
    const govOverlay = gov.metadataFallbackByTrackId.get(row.track_id);

    const { available } = visibility;

    const dir = parentDirOf(row.relative);
    const { albumDir, dirDiscNumber } = normalizeAlbumDirAndDisc(dir);
    const effectiveTitleRaw =
      (typeof effective.title === 'string' && effective.title.trim()) ||
      govOverlay?.title ||
      '';
    const title = effectiveTitleRaw.length > 0 ? effectiveTitleRaw : path.posix.basename(row.relative).trim();
    const parsedArtists = extractMetadataArtists(effective, 'track');
    const govArtistFallback = govOverlay?.canonicalArtist ?? govOverlay?.artist;
    const artists =
      parsedArtists.length > 0
        ? parsedArtists
        : govArtistFallback
          ? [govArtistFallback]
          : ['未知艺人'];
    const parsedAlbumArtists = extractMetadataArtists(effective, 'album');
    const albumArtist = parsedAlbumArtists[0] ?? artists[0]!;
    const effectiveAlbumTitle =
      (editionLink?.editionTitle && editionLink.editionTitle.trim()) ||
      (typeof effective.album === 'string' && effective.album.trim()) ||
      govOverlay?.album ||
      (albumDir ? path.posix.basename(albumDir) : dir ? path.posix.basename(dir) : '单曲');

    const albumId = activeEditionId
      ? `alb:${datasetId}:${activeEditionId}`
      : `alb:${datasetId}:${sha256Json([row.root_id, albumDir]).slice(0, 16)}`;
    const trackId = buildCanonicalTrackId(datasetId, row.track_id, row.root_id, row.relative, activeEditionId);

    const discNumber =
      editionLink?.disc ??
      parseOrdinalValue((effective as Record<string, unknown>).disc) ??
      parseOrdinalValue((effective as Record<string, unknown>).discNumber) ??
      dirDiscNumber ??
      null;
    const trackNumber =
      editionLink?.trackNumber ??
      parseOrdinalValue((effective as Record<string, unknown>).track) ??
      parseOrdinalValue((effective as Record<string, unknown>).trackNumber) ??
      null;
    const rawVersionField = (effective as Record<string, unknown>).version;
    const releaseEdition =
      editionLink?.releaseEdition ??
      (typeof rawVersionField === 'string' && rawVersionField.trim() ? rawVersionField.trim() : null);

    return {
      trackUuid: row.track_id,
      trackId,
      rootId: row.root_id,
      albumDir,
      editionId: activeEditionId,
      albumId,
      title,
      artists,
      album: effectiveAlbumTitle,
      albumArtist,
      releaseEdition,
      discNumber,
      trackNumber,
      editionSequence: editionLink?.sequence ?? null,
      relativePath: row.relative,
      available,
    };
  } catch {
    return null;
  }
}

export function createDesktopMobileOnePort(options: {
  getDataDirectory(): string | null;
  prepareMember?(memberId: string): Promise<void>;
  listHearts(request: { offset: number; limit: number; source: 'all' }): Promise<MousaHeartPlaylistPage>;
  toggleHeart(request: MousaHeartToggleRequest): Promise<MousaHeartToggleResult>;
  getTrackLoudness(trackId: string, relativePath?: string): Promise<AudioTrackLoudnessResult>;
  resizeArtworkThumbnail?: (
    bytes: Uint8Array,
    maxPx: 96 | 160 | 256 | 512,
  ) => { contentType: 'image/jpeg' | 'image/png'; bytes: Uint8Array } | null;
  readPrivateLyrics?: (trackUuid: string, memberId: string) => { text: string; confirmed: boolean } | null;
  /** Optional identity-first gate evaluated BEFORE any disk header probe (used by strict trial allowlist mode). */
  canInspectLocalFile?: (identity: {
    datasetId: string;
    localTrackUuid: string;
    assetId: string;
    fileRevision: string;
    versionId: string;
    contentRevision: string;
    trackId: string;
  }) => boolean;
}): MobileOnePort {
  const headerCache = new Map<string, OneAudioHeaderProbeResult>();
  const creationTimeCache = new Map<string, CreationTimestampEntry | null>();
  const searchIndexCache = new Map<string, CachedLocalSearchIndex>();
  const mediaMaterials = createOneMediaMaterialsReader(options.getDataDirectory);
  let govCache: { path: string; statKey: string; snapshot: GovernanceVisibilitySnapshot } | null = null;
  let managementCache: LibraryManagementReplayCache | null = null;
  let compactIndexCached: { key: string; value: CompactCatalogIndex } | null = null;
  let compactIndexPromise: { key: string; promise: Promise<CompactCatalogIndex> } | null = null;

  function getGovernanceVisibility(): GovernanceVisibilitySnapshot {
    const res = loadGovernanceVisibilityReadonly(options.getDataDirectory(), govCache);
    govCache = res.cache;
    return res.snapshot;
  }

  function getManagementVisibilityInDb(
    opened: OpenedCatalogDb,
    datasetId: string,
  ): LibraryManagementVisibilitySnapshot {
    const dbStatKey = computeSqliteFileStatKey(opened.dbPath);
    try {
      const replayed = replayLibraryManagementInDb(opened.db, opened.dbPath, dbStatKey, managementCache);
      managementCache = replayed.cache;
      return extractDatasetManagementVisibility(replayed.projectionsByDataset, datasetId);
    } catch (err) {
      managementCache = null;
      throw err;
    }
  }

  function computeCatalogRevisionInDb(
    opened: OpenedCatalogDb,
    gov: GovernanceVisibilitySnapshot,
    management: LibraryManagementVisibilitySnapshot,
  ): {
    ledgerWatermark: number;
    rootsFingerprint: string;
    libraryRevision: string;
    cacheKey: string;
  } {
    const row = opened.db
      .prepare('SELECT coalesce(max(rowid), 0) AS hw FROM local_catalog_ledger')
      .get() as { hw?: number } | undefined;
    const trRow = opened.db
      .prepare('SELECT coalesce(max(rowid), 0) AS mr, count(*) AS cnt FROM local_catalog_tracks')
      .get() as { mr?: number; cnt?: number } | undefined;
    const ovRow = opened.db
      .prepare('SELECT coalesce(max(rowid), 0) AS mr, count(*) AS cnt FROM local_catalog_overrides')
      .get() as { mr?: number; cnt?: number } | undefined;
    const obRow = opened.db
      .prepare('SELECT coalesce(max(rowid), 0) AS mr, count(*) AS cnt FROM local_catalog_observations')
      .get() as { mr?: number; cnt?: number } | undefined;
    const asRow = opened.db
      .prepare('SELECT coalesce(max(rowid), 0) AS mr, count(*) AS cnt FROM local_catalog_assets')
      .get() as { mr?: number; cnt?: number } | undefined;
    const ledgerWatermark = Number(row?.hw ?? 0);
    const rootsFingerprint = computeRootsFingerprint(opened.db, gov.fingerprint, management.fingerprint);
    const rf = rootsFingerprint.slice(0, 16);
    const dbFileStat = computeSqliteFileStatKey(opened.dbPath);
    const statHash = sha256Json(dbFileStat).slice(0, 8);
    const libraryRevision = `${ledgerWatermark}:${rf}:${Number(trRow?.mr ?? 0)}:${Number(trRow?.cnt ?? 0)}:${Number(ovRow?.mr ?? 0)}:${Number(ovRow?.cnt ?? 0)}:${Number(obRow?.mr ?? 0)}:${Number(obRow?.cnt ?? 0)}:${Number(asRow?.mr ?? 0)}:${Number(asRow?.cnt ?? 0)}:${statHash}`;
    const cacheKey = `${opened.dbPath}|${libraryRevision}|${gov.fingerprint}|${management.fingerprint}|${dbFileStat}`;
    return { ledgerWatermark, rootsFingerprint, libraryRevision, cacheKey };
  }

  async function buildCompactCatalogIndexAsync(
    datasetId: string,
    libraryRevision: string,
    gov: GovernanceVisibilitySnapshot,
    management: LibraryManagementVisibilitySnapshot,
  ): Promise<CompactCatalogIndex> {
    const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
    try {
      const liveSourceRoots = evaluateSourceRootsLiveInDb(opened.db);

      const catalogRootMap = new Map<
        string,
        {
          sourceRootId: string | null;
          role?: string | undefined;
          revision?: string | undefined;
          rawSourceRootId?: string | undefined;
        }
      >();
      const catalogRootRows = opened.db
        .prepare('SELECT id, source_root_id, data FROM local_catalog_roots')
        .all() as Array<{ id: string; source_root_id: string | null; data: string }>;
      for (const r of catalogRootRows) {
        try {
          const parsed = JSON.parse(r.data) as { role?: string; revision?: string; sourceRootId?: string };
          catalogRootMap.set(r.id, {
            sourceRootId: r.source_root_id ?? parsed.sourceRootId ?? null,
            role: parsed.role,
            revision: parsed.revision,
            rawSourceRootId: parsed.sourceRootId,
          });
        } catch {
          catalogRootMap.set(r.id, { sourceRootId: r.source_root_id ?? null });
        }
      }

      // Phase 1: chunked load of active edition links (if table exists)
      const activeEditionByTrack = new Map<string, ActiveEditionLinkInfo>();
      if (opened.hasEditionTracksTable) {
        const editionMeta = new Map<string, { title: string | null; edition: string | null }>();
        if (opened.hasEditionsTable) {
          let lastEdRowId = 0;
          for (;;) {
            const edRows = opened.db
              .prepare('SELECT rowid, id, data FROM local_catalog_editions WHERE rowid > ? ORDER BY rowid ASC LIMIT ?')
              .all(lastEdRowId, COMPACT_INDEX_LEDGER_CHUNK) as Array<{ rowid: number; id: string; data: string }>;
            if (edRows.length === 0) break;
            for (const er of edRows) {
              lastEdRowId = er.rowid;
              try {
                const parsed = JSON.parse(er.data) as { title?: unknown; edition?: unknown };
                editionMeta.set(er.id, {
                  title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null,
                  edition: typeof parsed.edition === 'string' && parsed.edition.trim() ? parsed.edition.trim() : null,
                });
              } catch {
                // ignore malformed edition
              }
            }
            if (edRows.length < COMPACT_INDEX_LEDGER_CHUNK) break;
            await yieldEventLoopTurn();
          }
        }
        let lastEtRowId = 0;
        for (;;) {
          const etRows = opened.db
            .prepare(
              `SELECT rowid, track_id, edition_id, data
               FROM local_catalog_edition_tracks
               WHERE rowid > ?
               ORDER BY rowid ASC
               LIMIT ?`,
            )
            .all(lastEtRowId, COMPACT_INDEX_LEDGER_CHUNK) as Array<{
            rowid: number;
            track_id: string;
            edition_id: string;
            data: string;
          }>;
          if (etRows.length === 0) break;
          for (const row of etRows) {
            lastEtRowId = row.rowid;
            if (activeEditionByTrack.has(row.track_id)) continue;
            try {
              const parsed = JSON.parse(row.data) as {
                active?: unknown;
                disc?: unknown;
                trackNumber?: unknown;
                sequence?: unknown;
              };
              if (parsed.active !== true && parsed.active !== 1) continue;
              const ed = editionMeta.get(row.edition_id);
              activeEditionByTrack.set(row.track_id, {
                editionId: row.edition_id,
                disc: parseOrdinalValue(parsed.disc),
                trackNumber: parseOrdinalValue(parsed.trackNumber),
                sequence: parseOrdinalValue(parsed.sequence),
                editionTitle: ed?.title ?? null,
                releaseEdition: ed?.edition ?? null,
              });
            } catch {
              // ignore malformed link
            }
          }
          if (etRows.length < COMPACT_INDEX_LEDGER_CHUNK) break;
          await yieldEventLoopTurn();
        }
      }

      // Phase 2: chunked scan of tracks + assets + overrides + indexed observations/scan-state
      const visibleTrackUuids: string[] = [];
      const nonHiddenTrackUuids: string[] = [];
      const nonHiddenAvailArr: number[] = [];
      const nonHiddenSearchBlobs: string[] = [];
      const byRecordingId = new Map<string, string[]>();
      const durationMissingByWorkKey = new Map<string, string[]>();
      const dirAlbumsByHash16 = new Map<string, { rootId: string; albumDir: string }>();
      const seenDirAlbumKeys = new Set<string>();
      const liveNonWholeDirs = new Set<string>();
      const standaloneWholeDiscUuids = new Set<string>();
      interface DeferredWholeDiscCandidate {
        readonly row: {
          row_id: number;
          track_id: string;
          track_data: string;
          asset_id: string;
          root_id: string;
          asset_source_root_id: string | null;
          relative: string;
          asset_data: string;
          override_data: string | null;
        };
        readonly trackObj: { segment?: unknown; metadata?: LocalMetadata };
        readonly assetObj: {
          status?: string;
          fileRevision?: string;
          rootRevision?: string;
          libraryRootId?: string;
          sourceRootId?: string;
          sampleFrames?: string | number | null;
          timebaseHz?: number | null;
          audio?: {
            container?: string;
            codec?: string;
            sampleRateHz?: number | null;
            bitsPerSample?: number | null;
            channels?: number | null;
            bitrateKbps?: number | null;
            lossless?: boolean;
            durationSeconds?: number | null;
            totalFrames?: number | null;
          };
        };
        readonly sourceRootPath: string | null;
      }
      const deferredWholeDiscRows: DeferredWholeDiscCandidate[] = [];

      let lastTrackRowId = 0;
      const chunkStmt = opened.db.prepare(
        `SELECT
           t.rowid AS row_id,
           t.id AS track_id,
           t.data AS track_data,
           a.id AS asset_id,
           a.root_id AS root_id,
           a.source_root_id AS asset_source_root_id,
           a.relative AS relative,
           a.data AS asset_data,
           o.data AS override_data
         FROM local_catalog_tracks t
         JOIN local_catalog_assets a ON a.id = t.asset_id
         LEFT JOIN local_catalog_overrides o ON o.track_id = t.id
         WHERE t.rowid > ?
         ORDER BY t.rowid ASC
         LIMIT ?`,
      );

      for (;;) {
        const chunk = chunkStmt.all(lastTrackRowId, COMPACT_INDEX_TRACK_CHUNK) as Array<{
          row_id: number;
          track_id: string;
          track_data: string;
          asset_id: string;
          root_id: string;
          asset_source_root_id: string | null;
          relative: string;
          asset_data: string;
          override_data: string | null;
        }>;
        if (chunk.length === 0) break;
        lastTrackRowId = chunk[chunk.length - 1]!.row_id;

        const candidateRows: Array<{
          row: (typeof chunk)[number];
          trackObj: { segment?: unknown; metadata?: LocalMetadata };
          assetObj: {
            status?: string;
            fileRevision?: string;
            rootRevision?: string;
            libraryRootId?: string;
            sourceRootId?: string;
            sampleFrames?: string | number | null;
            timebaseHz?: number | null;
            audio?: {
              container?: string;
              codec?: string;
              sampleRateHz?: number | null;
              bitsPerSample?: number | null;
              channels?: number | null;
              bitrateKbps?: number | null;
              lossless?: boolean;
              durationSeconds?: number | null;
              totalFrames?: number | null;
            };
          };
          parsedSeg: ParsedSegmentResult;
          available: boolean;
        }> = [];

        for (const row of chunk) {
          if (management.disabledRootIds.has(row.root_id) || gov.alwaysHiddenTrackIds.has(row.track_id)) continue;
          try {
            const trackObj = JSON.parse(row.track_data) as { segment?: unknown; metadata?: LocalMetadata };
            const assetObj = JSON.parse(row.asset_data) as {
              status?: string;
              fileRevision?: string;
              rootRevision?: string;
              libraryRootId?: string;
              sourceRootId?: string;
              sampleFrames?: string | number | null;
              timebaseHz?: number | null;
              audio?: {
                container?: string;
                codec?: string;
                sampleRateHz?: number | null;
                bitsPerSample?: number | null;
                channels?: number | null;
                bitrateKbps?: number | null;
                lossless?: boolean;
                durationSeconds?: number | null;
                totalFrames?: number | null;
              };
            };
            const catRoot = catalogRootMap.get(row.root_id);
            const effSourceRootId = catRoot?.sourceRootId ?? row.asset_source_root_id ?? assetObj.sourceRootId ?? null;
            const liveSourceRoot = effSourceRootId ? (liveSourceRoots.get(effSourceRootId) ?? null) : null;
            const parsedSeg = parseRealSegment(trackObj.segment ?? null);
            const visibility = evaluateTrackVisibility({
              trackId: row.track_id,
              rootId: row.root_id,
              sourceRootId: effSourceRootId,
              assetObj,
              catalogRootObj: catRoot
                ? { role: catRoot.role, revision: catRoot.revision, sourceRootId: catRoot.rawSourceRootId }
                : null,
              sourceRootObj: liveSourceRoot?.raw ?? null,
              liveSourceRoot,
              parsedSeg,
              alwaysHiddenTrackIds: gov.alwaysHiddenTrackIds,
              disabledRootIds: management.disabledRootIds,
            });
            if (visibility.hiddenFromCatalog) continue;
            if (gov.wholeDiscOverlayTrackIds.has(row.track_id)) {
              // Defer `whole_disc_master` rows until all non-whole siblings are indexed (O(1) memory dir check!).
              // Unavailable or CUE-segment whole-disc rows can never qualify as standalone playable originals.
              if (visibility.available && !parsedSeg.isCueSegment) {
                deferredWholeDiscRows.push({
                  row,
                  trackObj,
                  assetObj,
                  sourceRootPath: visibility.sourceRootPath,
                });
              }
              continue;
            }
            const assetStatus = typeof assetObj.status === 'string' ? assetObj.status.trim().toLowerCase() : '';
            if (!UNAVAILABLE_ASSET_STATUSES.has(assetStatus)) {
              const dir = parentDirOf(row.relative);
              liveNonWholeDirs.add(`${row.root_id}\0${dir}`);
              const { albumDir } = normalizeAlbumDirAndDisc(dir);
              if (albumDir !== dir) {
                liveNonWholeDirs.add(`${row.root_id}\0${albumDir}`);
              }
            }
            candidateRows.push({ row, trackObj, assetObj, parsedSeg, available: visibility.available });
          } catch {
            // skip malformed row
          }
        }

        if (candidateRows.length > 0) {
          const candTrackIds = candidateRows.map((c) => c.row.track_id);
          const obsByTrack = loadObservationsByTrackIds(opened.db, candTrackIds);
          const scanDurByAsset = new Map<string, number>();
          if (opened.hasScanFileStateTable) {
            const uniqueAssets = [...new Set(candidateRows.map((c) => c.row.asset_id))];
            for (let i = 0; i < uniqueAssets.length; i += MAX_SQL_CHUNK) {
              const slice = uniqueAssets.slice(i, i + MAX_SQL_CHUNK);
              const placeholders = slice.map(() => '?').join(',');
              const sRows = opened.db
                .prepare(
                  `SELECT asset_id, json_extract(data, '$.readFacts.technical.durationSeconds') AS dur_sec
                   FROM local_scan_file_state
                   WHERE asset_id IN (${placeholders})
                     AND json_extract(data, '$.readFacts.technical.durationSeconds') IS NOT NULL`,
                )
                .all(...slice) as Array<{ asset_id: string; dur_sec: number | null }>;
              for (const sr of sRows) {
                if (typeof sr.dur_sec === 'number' && Number.isFinite(sr.dur_sec) && sr.dur_sec > 0) {
                  scanDurByAsset.set(sr.asset_id, Math.round(sr.dur_sec * 1000));
                }
              }
            }
          }

          for (const item of candidateRows) {
            const { row, trackObj, assetObj, parsedSeg, available } = item;
            let overrideFields: LocalMetadata = {};
            if (row.override_data) {
              try {
                const parsedOverride = JSON.parse(row.override_data) as Partial<LocalMetadataOverride>;
                if (parsedOverride.fields && typeof parsedOverride.fields === 'object' && !Array.isArray(parsedOverride.fields)) {
                  overrideFields = parsedOverride.fields;
                }
              } catch {
                // ignore malformed override
              }
            }
            const rawObsFields = obsByTrack.get(row.track_id) ?? {};
            const baseRaw: LocalMetadata =
              Object.keys(rawObsFields).length > 0
                ? rawObsFields
                : (trackObj.metadata && typeof trackObj.metadata === 'object' ? trackObj.metadata : {});
            const effective = mergeMetadataFields(baseRaw, overrideFields);
            const govOverlay = gov.metadataFallbackByTrackId.get(row.track_id);
            const govDuration = gov.durationByAssetId.get(row.asset_id);
            const edLink = activeEditionByTrack.get(row.track_id) ?? null;

            const dir = parentDirOf(row.relative);
            const { albumDir } = normalizeAlbumDirAndDisc(dir);
            if (!edLink) {
              const dirKey = `${row.root_id}\0${albumDir}`;
              if (!seenDirAlbumKeys.has(dirKey)) {
                seenDirAlbumKeys.add(dirKey);
                dirAlbumsByHash16.set(sha256Json([row.root_id, albumDir]).slice(0, 16), {
                  rootId: row.root_id,
                  albumDir,
                });
              }
            }

            const effectiveTitleRaw =
              (typeof effective.title === 'string' && effective.title.trim()) ||
              govOverlay?.title ||
              '';
            const hasEffectiveTitle = effectiveTitleRaw.length > 0;
            const title = hasEffectiveTitle ? effectiveTitleRaw : path.posix.basename(row.relative).trim();
            const parsedArtists = extractMetadataArtists(effective, 'track');
            const govArtistFallback = govOverlay?.canonicalArtist ?? govOverlay?.artist;
            const artists =
              parsedArtists.length > 0
                ? parsedArtists
                : govArtistFallback
                  ? [govArtistFallback]
                  : ['未知艺人'];
            const parsedAlbumArtists = extractMetadataArtists(effective, 'album');
            const albumArtist = parsedAlbumArtists[0] ?? artists[0]!;
            const albumForRec =
              (typeof effective.album === 'string' && effective.album.trim()) ||
              govOverlay?.album ||
              (dir ? path.posix.basename(dir) : '单曲');
            const albumForSearch =
              (edLink?.editionTitle && edLink.editionTitle.trim()) ||
              (typeof effective.album === 'string' && effective.album.trim()) ||
              govOverlay?.album ||
              (albumDir ? path.posix.basename(albumDir) : dir ? path.posix.basename(dir) : '单曲');
            const rawVersionField = (effective as Record<string, unknown>).version;
            const releaseEdition =
              edLink?.releaseEdition ??
              (typeof rawVersionField === 'string' && rawVersionField.trim() ? rawVersionField.trim() : '');

            const assetSampleFrames = parseExactPositiveSafeInt(assetObj.sampleFrames);
            const assetTimebaseHz =
              typeof assetObj.timebaseHz === 'number' && Number.isSafeInteger(assetObj.timebaseHz) && assetObj.timebaseHz > 0
                ? assetObj.timebaseHz
                : null;
            const audioLegacy = assetObj.audio ?? {};
            const totalFrames = assetSampleFrames ?? parseExactPositiveSafeInt(audioLegacy.totalFrames);
            const durationMs: number | null = parsedSeg.isCueSegment
              ? parsedSeg.durationMs
              : scanDurByAsset.get(row.asset_id) ??
                (typeof audioLegacy.durationSeconds === 'number' &&
                Number.isFinite(audioLegacy.durationSeconds) &&
                audioLegacy.durationSeconds > 0
                  ? Math.round(audioLegacy.durationSeconds * 1000)
                  : null) ??
                govDuration?.durationMs ??
                (totalFrames !== null && assetTimebaseHz !== null
                  ? Math.round((totalFrames / assetTimebaseHz) * 1000)
                  : null);

            nonHiddenTrackUuids.push(row.track_id);
            nonHiddenAvailArr.push(available ? 1 : 0);
            nonHiddenSearchBlobs.push(
              `${albumArtist}\0${title}\0${albumForSearch}\0${releaseEdition}\0${artists.join('\0')}`.toLocaleLowerCase(),
            );
            if (available) {
              visibleTrackUuids.push(row.track_id);
            }

            if (hasEffectiveTitle) {
              const recId = computeRecordingIdentity({
                title,
                artists,
                album: albumForRec,
                ...(durationMs !== null ? { durationMs } : {}),
              }).recordingId;
              const recList = byRecordingId.get(recId);
              if (recList) recList.push(row.track_id);
              else byRecordingId.set(recId, [row.track_id]);

              if (durationMs === null && available && !parsedSeg.isCueSegment) {
                const wk = computeWorkKey(title, artists);
                const wkList = durationMissingByWorkKey.get(wk);
                if (wkList) wkList.push(row.track_id);
                else durationMissingByWorkKey.set(wk, [row.track_id]);
              }
            }
          }
        }

        if (chunk.length < COMPACT_INDEX_TRACK_CHUNK) break;
        await yieldEventLoopTurn();
      }

      // Phase 2b: Classify deferred `whole_disc_master` rows (true backup vs sole eligible standalone whole-disc).
      // True backups (`liveNonWholeDirs` hit) are dropped in O(1) with ZERO extra SQL/disk I/O.
      // Sole standalone candidates (0 non-whole siblings) are protected ONLY if original-eligible,
      // and NEVER added to `byRecordingId` or `durationMissingByWorkKey` ("同录音不得误替").
      const standaloneCandidates = deferredWholeDiscRows.filter(
        (c) => !liveNonWholeDirs.has(`${c.row.root_id}\0${parentDirOf(c.row.relative)}`),
      );
      if (standaloneCandidates.length > 0) {
        const scTrackIds = standaloneCandidates.map((c) => c.row.track_id);
        const scObsByTrack = loadObservationsByTrackIds(opened.db, scTrackIds);
        const scScanTechByAsset = new Map<string, ScanTechnicalRecord>();
        if (opened.hasScanFileStateTable) {
          const uniqueAssets = [...new Set(standaloneCandidates.map((c) => c.row.asset_id))];
          for (let i = 0; i < uniqueAssets.length; i += MAX_SQL_CHUNK) {
            const slice = uniqueAssets.slice(i, i + MAX_SQL_CHUNK);
            const placeholders = slice.map(() => '?').join(',');
            const scanRows = opened.db
              .prepare(
                `SELECT asset_id, json_extract(data, '$.readFacts.technical') AS tech_json
                 FROM local_scan_file_state
                 WHERE asset_id IN (${placeholders}) AND json_extract(data, '$.readFacts.technical') IS NOT NULL`,
              )
              .all(...slice) as Array<{ asset_id: string; tech_json: string | null }>;
            for (const sr of scanRows) {
              if (!sr.asset_id || !sr.tech_json) continue;
              try {
                const parsed = JSON.parse(sr.tech_json) as ScanTechnicalRecord;
                if (parsed && typeof parsed === 'object') scScanTechByAsset.set(sr.asset_id, parsed);
              } catch {
                // ignore malformed scan technical
              }
            }
          }
        }

        const standaloneHeaderPeekBudget = { remaining: 64 };
        for (const item of standaloneCandidates) {
          const { row, trackObj, assetObj, sourceRootPath } = item;
          const scanTechnical = scScanTechByAsset.get(row.asset_id) ?? null;
          const govDuration = gov.durationByAssetId.get(row.asset_id);
          const audioLegacy = assetObj.audio ?? {};
          const extContainer = path.posix.extname(row.relative).replace(/^\./u, '').toUpperCase() || 'UNKNOWN';
          const container =
            (typeof scanTechnical?.container === 'string' && scanTechnical.container) ||
            (typeof audioLegacy.container === 'string' && audioLegacy.container) ||
            extContainer;
          let codec =
            (typeof scanTechnical?.codec === 'string' && scanTechnical.codec) ||
            (typeof audioLegacy.codec === 'string' && audioLegacy.codec) ||
            container;
          let sampleRateHz: number | null =
            (typeof scanTechnical?.sampleRateHz === 'number' && Number.isFinite(scanTechnical.sampleRateHz) && scanTechnical.sampleRateHz > 0
              ? scanTechnical.sampleRateHz
              : null) ??
            (typeof audioLegacy.sampleRateHz === 'number' && Number.isFinite(audioLegacy.sampleRateHz) && audioLegacy.sampleRateHz > 0
              ? audioLegacy.sampleRateHz
              : null) ??
            govDuration?.sampleRateHz ??
            (typeof assetObj.timebaseHz === 'number' && Number.isSafeInteger(assetObj.timebaseHz) && assetObj.timebaseHz > 0
              ? assetObj.timebaseHz
              : null);
          let bitsPerSample: number | null =
            (typeof scanTechnical?.bitsPerSample === 'number' && Number.isFinite(scanTechnical.bitsPerSample) && scanTechnical.bitsPerSample > 0
              ? scanTechnical.bitsPerSample
              : null) ??
            (typeof audioLegacy.bitsPerSample === 'number' && Number.isFinite(audioLegacy.bitsPerSample) && audioLegacy.bitsPerSample > 0
              ? audioLegacy.bitsPerSample
              : null) ??
            govDuration?.bitsPerSample ??
            null;
          let channels: number | null =
            (typeof scanTechnical?.channels === 'number' && Number.isFinite(scanTechnical.channels) && scanTechnical.channels > 0
              ? scanTechnical.channels
              : null) ??
            (typeof audioLegacy.channels === 'number' && Number.isFinite(audioLegacy.channels) && audioLegacy.channels > 0
              ? audioLegacy.channels
              : null) ??
            govDuration?.channels ??
            null;
          let lossless: boolean =
            typeof scanTechnical?.lossless === 'boolean'
              ? scanTechnical.lossless
              : typeof audioLegacy.lossless === 'boolean'
                ? audioLegacy.lossless
                : ['FLAC', 'WAVE', 'WAV', 'AIFF', 'AIF', 'ALAC', 'DSF', 'DFF', 'APE', 'WAVPACK', 'WV'].includes(container.toUpperCase());

          const fileRevision = typeof assetObj.fileRevision === 'string' && assetObj.fileRevision ? assetObj.fileRevision : '1';
          const containerUpper = container.trim().toUpperCase();
          const isHeaderVerifiableContainer =
            containerUpper === 'WAV' ||
            containerUpper === 'WAVE' ||
            containerUpper === 'FLAC' ||
            containerUpper === 'AIFF' ||
            containerUpper === 'AIF' ||
            containerUpper === 'AIFC' ||
            containerUpper === 'M4A' ||
            containerUpper === 'MP4' ||
            containerUpper === 'QUICKTIME';
          const codecUpperBeforeHeader = codec.trim().toUpperCase();
          const isGenericWavCodec =
            (containerUpper === 'WAV' || containerUpper === 'WAVE') &&
            (!codecUpperBeforeHeader ||
              codecUpperBeforeHeader === 'UNKNOWN' ||
              codecUpperBeforeHeader === 'WAV' ||
              codecUpperBeforeHeader === 'WAVE');
          const isGenericMp4Codec =
            (containerUpper === 'M4A' || containerUpper === 'MP4' || containerUpper === 'QUICKTIME') &&
            (!codecUpperBeforeHeader ||
              codecUpperBeforeHeader === 'UNKNOWN' ||
              codecUpperBeforeHeader === 'M4A' ||
              codecUpperBeforeHeader === 'MP4' ||
              codecUpperBeforeHeader === 'QUICKTIME');
          const needsHeaderVerify =
            (scanTechnical === null &&
              (sampleRateHz === null ||
                channels === null ||
                (lossless && bitsPerSample === null))) ||
            (isGenericWavCodec && lossless !== false) ||
            isGenericMp4Codec;
          let headerRejected = false;
          if (needsHeaderVerify && sourceRootPath) {
            const cacheKey = `${row.asset_id}|${fileRevision}|${sourceRootPath}|${row.relative}`;
            let probed: OneAudioHeaderProbeResult | undefined = headerCache.get(cacheKey);
            if (probed === undefined && standaloneHeaderPeekBudget.remaining > 0) {
              standaloneHeaderPeekBudget.remaining -= 1;
              probed = probeOriginalAudioHeaderFromAuthorizedPathSync(sourceRootPath, row.relative, container);
              if (probed.kind !== 'missing_or_unreadable') {
                if (headerCache.size >= MAX_HEADER_CACHE_ENTRIES) {
                  const oldest = headerCache.keys().next().value;
                  if (oldest !== undefined) headerCache.delete(oldest);
                }
                headerCache.set(cacheKey, probed);
              }
            }
            if (probed?.kind === 'parsed') {
              const header = probed.header;
              sampleRateHz = header.sampleRateHz ?? sampleRateHz;
              bitsPerSample = header.bitsPerSample ?? bitsPerSample;
              channels = header.channels ?? channels;
              lossless = header.lossless;
              const codecUpper = codec.trim().toUpperCase();
              if (
                header.codec &&
                (!codecUpper ||
                  codecUpper === 'UNKNOWN' ||
                  codecUpper === 'WAV' ||
                  codecUpper === 'WAVE' ||
                  codecUpper === 'AIFF' ||
                  codecUpper === 'AIF' ||
                  codecUpper === 'AIFC' ||
                  codecUpper === 'M4A' ||
                  codecUpper === 'MP4' ||
                  codecUpper === 'QUICKTIME')
              ) {
                codec = header.codec;
              }
            } else if (probed && isHeaderVerifiableContainer) {
              // Unverified / compressed ADPCM / corrupt / missing WAV/FLAC on disk -> ineligible ("无资格的不取")!
              headerRejected = true;
            }
          }
          if (headerRejected) continue;

          const elig = classifyOneOriginalFormat(
            {
              container,
              codec,
              sampleRateHz,
              bitsPerSample,
              channels,
              bitrateKbps: null,
              totalFrames: null,
              lossless,
            },
            false,
          );
          if (!elig.eligible) continue;

          standaloneWholeDiscUuids.add(row.track_id);

          let overrideFields: LocalMetadata = {};
          if (row.override_data) {
            try {
              const parsedOverride = JSON.parse(row.override_data) as Partial<LocalMetadataOverride>;
              if (parsedOverride.fields && typeof parsedOverride.fields === 'object' && !Array.isArray(parsedOverride.fields)) {
                overrideFields = parsedOverride.fields;
              }
            } catch {
              // ignore malformed override
            }
          }
          const rawObsFields = scObsByTrack.get(row.track_id) ?? {};
          const baseRaw: LocalMetadata =
            Object.keys(rawObsFields).length > 0
              ? rawObsFields
              : (trackObj.metadata && typeof trackObj.metadata === 'object' ? trackObj.metadata : {});
          const effective = mergeMetadataFields(baseRaw, overrideFields);
          const govOverlay = gov.metadataFallbackByTrackId.get(row.track_id);
          const edLink = activeEditionByTrack.get(row.track_id) ?? null;

          const dir = parentDirOf(row.relative);
          const { albumDir } = normalizeAlbumDirAndDisc(dir);
          if (!edLink) {
            const dirKey = `${row.root_id}\0${albumDir}`;
            if (!seenDirAlbumKeys.has(dirKey)) {
              seenDirAlbumKeys.add(dirKey);
              dirAlbumsByHash16.set(sha256Json([row.root_id, albumDir]).slice(0, 16), {
                rootId: row.root_id,
                albumDir,
              });
            }
          }
          const effectiveTitleRaw =
            (typeof effective.title === 'string' && effective.title.trim()) ||
            govOverlay?.title ||
            '';
          const title = effectiveTitleRaw.length > 0 ? effectiveTitleRaw : path.posix.basename(row.relative).trim();
          const parsedArtists = extractMetadataArtists(effective, 'track');
          const govArtistFallback = govOverlay?.canonicalArtist ?? govOverlay?.artist;
          const artists =
            parsedArtists.length > 0
              ? parsedArtists
              : govArtistFallback
                ? [govArtistFallback]
                : ['未知艺人'];
          const parsedAlbumArtists = extractMetadataArtists(effective, 'album');
          const albumArtist = parsedAlbumArtists[0] ?? artists[0]!;
          const albumForSearch =
            (edLink?.editionTitle && edLink.editionTitle.trim()) ||
            (typeof effective.album === 'string' && effective.album.trim()) ||
            govOverlay?.album ||
            (albumDir ? path.posix.basename(albumDir) : dir ? path.posix.basename(dir) : '单曲');
          const rawVersionField = (effective as Record<string, unknown>).version;
          const releaseEdition =
            edLink?.releaseEdition ??
            (typeof rawVersionField === 'string' && rawVersionField.trim() ? rawVersionField.trim() : '');

          nonHiddenTrackUuids.push(row.track_id);
          nonHiddenAvailArr.push(1);
          nonHiddenSearchBlobs.push(
            `${albumArtist}\0${title}\0${albumForSearch}\0${releaseEdition}\0${artists.join('\0')}`.toLocaleLowerCase(),
          );
          visibleTrackUuids.push(row.track_id);
        }
      }

      // Phase 3: bounded chunked scan of creation ledger stamps so hits AND misses never trigger full-table SQL scans
      const creationByEdition = new Map<string, CompactCreationStamp>();
      const creationByTrack = new Map<string, CompactCreationStamp>();
      const creationByAsset = new Map<string, CompactCreationStamp>();
      let creationIndexComplete = true;
      const maxLedgerRow = opened.db
        .prepare('SELECT coalesce(max(rowid), 0) AS mr FROM local_catalog_ledger')
        .get() as { mr?: number } | undefined;
      const maxLedgerRowId = Number(maxLedgerRow?.mr ?? 0);
      if (maxLedgerRowId > 0) {
        const ledgerRangeStmt = opened.db.prepare(
          `SELECT rowid, operation, result, created_at
           FROM local_catalog_ledger
           WHERE rowid > ? AND rowid <= ?
             AND operation IN ('create-edition', 'create-track', 'register-asset')
           ORDER BY rowid ASC`,
        );
        let indexedCount = 0;
        for (let cursor = 0; cursor < maxLedgerRowId; cursor += COMPACT_INDEX_LEDGER_CHUNK) {
          const upper = Math.min(maxLedgerRowId, cursor + COMPACT_INDEX_LEDGER_CHUNK);
          const lRows = ledgerRangeStmt.all(cursor, upper) as Array<{
            rowid: number;
            operation: string;
            result: string;
            created_at: string | null;
          }>;
          for (const lr of lRows) {
            if (typeof lr.created_at !== 'string') continue;
            const parsed = safeParseObject(lr.result);
            const id = asUuidString(parsed?.id);
            if (!id) continue;
            const ms = Date.parse(lr.created_at);
            if (!Number.isFinite(ms)) continue;
            const targetMap =
              lr.operation === 'create-edition'
                ? creationByEdition
                : lr.operation === 'create-track'
                  ? creationByTrack
                  : creationByAsset;
            if (!targetMap.has(id)) {
              targetMap.set(id, { ms, rowid: Number(lr.rowid) });
              indexedCount += 1;
              if (indexedCount >= MAX_INDEXED_CREATION_ROWS) {
                creationIndexComplete = false;
                break;
              }
            }
          }
          if (!creationIndexComplete) break;
          if (upper < maxLedgerRowId) {
            await yieldEventLoopTurn();
          }
        }
      }

      const visibleTrackUuidsSorted = [...visibleTrackUuids].sort(compareCodepointAsc);
      const nonHiddenTrackUuidsSorted =
        nonHiddenTrackUuids.length === visibleTrackUuids.length
          ? visibleTrackUuidsSorted
          : [...nonHiddenTrackUuids].sort(compareCodepointAsc);

      return {
        datasetId,
        libraryRevision,
        gov,
        management,
        standaloneWholeDiscUuids,
        visibleTrackUuidsSorted,
        nonHiddenTrackUuidsSorted,
        nonHiddenTrackUuids,
        nonHiddenAvailable: Uint8Array.from(nonHiddenAvailArr),
        nonHiddenSearchBlobs,
        byRecordingId,
        durationMissingByWorkKey,
        activeEditionByTrack,
        dirAlbumsByHash16,
        creationIndexComplete,
        creationByEdition,
        creationByTrack,
        creationByAsset,
      };
    } finally {
      try { opened.db.close(); } catch { /* ignore */ }
    }
  }

  async function getOrBuildCompactCatalogIndex(datasetId: string): Promise<CompactCatalogIndex> {
    const gov = getGovernanceVisibility();
    const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
    let management: LibraryManagementVisibilitySnapshot;
    let revInfo: ReturnType<typeof computeCatalogRevisionInDb>;
    try {
      management = getManagementVisibilityInDb(opened, datasetId);
      revInfo = computeCatalogRevisionInDb(opened, gov, management);
    } finally {
      try { opened.db.close(); } catch { /* ignore */ }
    }
    const fullKey = `${datasetId}|${revInfo.cacheKey}`;
    if (compactIndexCached && compactIndexCached.key === fullKey) {
      return compactIndexCached.value;
    }
    if (compactIndexPromise && compactIndexPromise.key === fullKey) {
      return compactIndexPromise.promise;
    }
    const promise = buildCompactCatalogIndexAsync(datasetId, revInfo.libraryRevision, gov, management)
      .then((value) => {
        compactIndexCached = { key: fullKey, value };
        if (compactIndexPromise?.key === fullKey) compactIndexPromise = null;
        return value;
      })
      .catch((err) => {
        if (compactIndexPromise?.key === fullKey) compactIndexPromise = null;
        throw err;
      });
    compactIndexPromise = { key: fullKey, promise };
    return promise;
  }

  function getCachedSearchIndex(cacheKey: string): CachedLocalSearchIndex | undefined {
    const hit = searchIndexCache.get(cacheKey);
    if (!hit) return undefined;
    // Refresh LRU order
    searchIndexCache.delete(cacheKey);
    searchIndexCache.set(cacheKey, hit);
    return hit;
  }

  function putCachedSearchIndex(datasetId: string, catalogRevision: string, cacheKey: string, value: CachedLocalSearchIndex): void {
    const datasetPrefix = `${datasetId}|`;
    const currentRevPrefix = `${datasetId}|${catalogRevision}|`;
    for (const existingKey of [...searchIndexCache.keys()]) {
      if (existingKey.startsWith(datasetPrefix) && !existingKey.startsWith(currentRevPrefix)) {
        searchIndexCache.delete(existingKey);
      }
    }
    if (searchIndexCache.has(cacheKey)) {
      searchIndexCache.delete(cacheKey);
    }
    while (searchIndexCache.size >= MAX_SEARCH_INDEX_CACHE_ENTRIES) {
      const oldest = searchIndexCache.keys().next().value;
      if (oldest === undefined) break;
      searchIndexCache.delete(oldest);
    }
    searchIndexCache.set(cacheKey, value);
  }

  /**
   * Builds a complete, unbounded local search index (NO 600-candidate cap, NO 200-result cap)
   * using the revision-bound `CompactCatalogIndex` search blobs (ZERO SQLite `LIKE` full-table scans,
   * ZERO hidden/suppressed leaks, ZERO ledger/artwork/scan-tech/header/recordingId I/O).
   */
  function buildLocalSearchIndexInDb(
    opened: OpenedCatalogDb,
    datasetId: string,
    query: string,
    includeUnavailable: boolean,
    compactIndex: CompactCatalogIndex,
  ): CachedLocalSearchIndex {
    const trimmed = query.trim();
    if (!trimmed) {
      return { trackUuids: [], albums: [], artists: [] };
    }
    const needle = trimmed.toLocaleLowerCase();
    const candidateIds: string[] = [];
    const blobs = compactIndex.nonHiddenSearchBlobs;
    const uuids = compactIndex.nonHiddenTrackUuids;
    const avail = compactIndex.nonHiddenAvailable;
    for (let i = 0; i < blobs.length; i++) {
      if (!includeUnavailable && avail[i] === 0) continue;
      if (blobs[i]!.includes(needle)) {
        candidateIds.push(uuids[i]!);
      }
    }
    if (candidateIds.length === 0) {
      return { trackUuids: [], albums: [], artists: [] };
    }

    const rawRows: RawCatalogJoinRow[] = [];
    for (let i = 0; i < candidateIds.length; i += MAX_SQL_CHUNK) {
      const slice = candidateIds.slice(i, i + MAX_SQL_CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const chunk = opened.db
        .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
        .all(...slice) as unknown as RawCatalogJoinRow[];
      rawRows.push(...chunk);
    }
    if (rawRows.length === 0) {
      return { trackUuids: [], albums: [], artists: [] };
    }

    const rowTrackIds = rawRows.map((r) => r.track_id);
    const rawObsByTrack = loadObservationsByTrackIds(opened.db, rowTrackIds);
    const activeEditions = compactIndex.activeEditionByTrack;

    const matchedTracks: Array<{ meta: LightweightTrackSearchMeta; rank: number }> = [];
    const matchedAlbums = new Map<
      string,
      {
        albumId: string;
        editionId: string | null;
        rootId: string;
        albumDir: string;
        albumArtist: string;
        title: string;
        bestAlbumRank: number;
        matchedTrackCount: number;
      }
    >();
    const matchedArtists = new Map<
      string,
      { name: string; isAlbumArtist: boolean; albums: Set<string>; tracks: Set<string> }
    >();

    const liveSourceRoots = evaluateSourceRootsLiveInDb(opened.db);
    for (const row of rawRows) {
      const meta = extractLightweightTrackSearchMeta(
        datasetId,
        row,
        rawObsByTrack.get(row.track_id) ?? {},
        activeEditions.get(row.track_id) ?? null,
        compactIndex.gov,
        compactIndex.management,
        compactIndex.standaloneWholeDiscUuids,
        liveSourceRoots,
      );
      if (!meta) continue;
      if (!includeUnavailable && !meta.available) continue;

      const albumArtistHit = meta.albumArtist.toLocaleLowerCase().includes(needle);
      const titleHit = meta.title.toLocaleLowerCase().includes(needle);
      const albumHit =
        meta.album.toLocaleLowerCase().includes(needle) ||
        (meta.releaseEdition ? meta.releaseEdition.toLocaleLowerCase().includes(needle) : false);
      const trackArtistHit = meta.artists.some((a) => a.toLocaleLowerCase().includes(needle));
      if (!albumArtistHit && !titleHit && !albumHit && !trackArtistHit) continue;

      const trackRank = albumArtistHit ? 0 : titleHit ? 1 : albumHit ? 2 : 3;
      matchedTracks.push({ meta, rank: trackRank });

      const albumRank = albumArtistHit ? 0 : albumHit ? 1 : titleHit ? 2 : 3;
      const existingAlb = matchedAlbums.get(meta.albumId);
      if (existingAlb) {
        existingAlb.matchedTrackCount += 1;
        if (albumRank < existingAlb.bestAlbumRank) existingAlb.bestAlbumRank = albumRank;
      } else {
        matchedAlbums.set(meta.albumId, {
          albumId: meta.albumId,
          editionId: meta.editionId,
          rootId: meta.rootId,
          albumDir: meta.albumDir,
          albumArtist: meta.albumArtist,
          title: meta.album,
          bestAlbumRank: albumRank,
          matchedTrackCount: 1,
        });
      }

      if (albumArtistHit) {
        const key = meta.albumArtist.toLocaleLowerCase();
        const cur = matchedArtists.get(key) ?? {
          name: meta.albumArtist,
          isAlbumArtist: true,
          albums: new Set(),
          tracks: new Set(),
        };
        cur.isAlbumArtist = true;
        cur.albums.add(meta.albumId);
        cur.tracks.add(meta.trackId);
        matchedArtists.set(key, cur);
      }
      for (const a of meta.artists) {
        if (!a.toLocaleLowerCase().includes(needle)) continue;
        const key = a.toLocaleLowerCase();
        const cur = matchedArtists.get(key) ?? {
          name: a,
          isAlbumArtist: false,
          albums: new Set(),
          tracks: new Set(),
        };
        cur.albums.add(meta.albumId);
        cur.tracks.add(meta.trackId);
        matchedArtists.set(key, cur);
      }
    }

    matchedTracks.sort(
      (a, b) =>
        a.rank - b.rank ||
        a.meta.albumArtist.localeCompare(b.meta.albumArtist) ||
        a.meta.album.localeCompare(b.meta.album) ||
        (a.meta.discNumber ?? 9999) - (b.meta.discNumber ?? 9999) ||
        (a.meta.trackNumber ?? 9999) - (b.meta.trackNumber ?? 9999) ||
        (a.meta.editionSequence ?? 9999) - (b.meta.editionSequence ?? 9999) ||
        a.meta.relativePath.localeCompare(b.meta.relativePath, 'en', { numeric: true }) ||
        a.meta.trackId.localeCompare(b.meta.trackId),
    );

    const albumsSorted: CachedMatchedAlbumRef[] = [...matchedAlbums.values()]
      .sort(
        (a, b) =>
          a.bestAlbumRank - b.bestAlbumRank ||
          a.albumArtist.localeCompare(b.albumArtist) ||
          a.title.localeCompare(b.title) ||
          a.albumId.localeCompare(b.albumId),
      )
      .map((a) => ({
        albumId: a.albumId,
        editionId: a.editionId,
        rootId: a.rootId,
        albumDir: a.albumDir,
        matchedTrackCount: a.matchedTrackCount,
      }));

    const artistsSorted: MobileOneUnifiedSearchArtist[] = [...matchedArtists.values()]
      .sort((a, b) => {
        if (a.isAlbumArtist !== b.isAlbumArtist) return a.isAlbumArtist ? -1 : 1;
        return b.albums.size - a.albums.size || b.tracks.size - a.tracks.size || a.name.localeCompare(b.name);
      })
      .map((a) => ({
        source: 'local',
        artistId: `lart:${sha256Json([datasetId, a.name.toLocaleLowerCase()]).slice(0, 16)}`,
        name: a.name,
        matchRole: a.isAlbumArtist ? 'album_artist' : 'track_artist',
        albumCount: a.albums.size,
        trackCount: a.tracks.size,
      }));

    return {
      trackUuids: matchedTracks.map((m) => m.meta.trackUuid),
      albums: albumsSorted,
      artists: artistsSorted,
    };
  }

  /**
   * Loads COMPLETE releases for ONLY the bounded page of `refs` (`<= 50` albums) in a single DB open,
   * using targeted `edition_id IN (...)` and `root_id + relative LIKE '<albumDir>/%'` queries (zero full-library scans!).
   */
  function loadAlbumReleasesByRefsInDb(
    opened: OpenedCatalogDb,
    datasetId: string,
    refs: readonly CachedMatchedAlbumRef[],
    includeUnavailable: boolean,
    gov: GovernanceVisibilitySnapshot,
    management: LibraryManagementVisibilitySnapshot,
    compactIndex?: CompactCatalogIndex | null,
  ): MobileOneLocalSearchAlbumHit[] {
    if (refs.length === 0) return [];
    const requestedAlbumIds = new Set(refs.map((r) => r.albumId));
    const trackUuidSet = new Set<string>();

    const editionIds = [...new Set(refs.map((r) => r.editionId).filter((id): id is string => Boolean(id)))];
    if (editionIds.length > 0 && opened.hasEditionTracksTable) {
      for (let i = 0; i < editionIds.length; i += MAX_SQL_CHUNK) {
        const slice = editionIds.slice(i, i + MAX_SQL_CHUNK);
        const placeholders = slice.map(() => '?').join(',');
        const linkRows = opened.db
          .prepare(
            `SELECT track_id FROM local_catalog_edition_tracks
             WHERE edition_id IN (${placeholders}) AND json_extract(data, '$.active') = 1`,
          )
          .all(...slice) as Array<{ track_id: string }>;
        for (const r of linkRows) trackUuidSet.add(r.track_id);
      }
    }

    const dirKeys = new Map<string, { rootId: string; albumDir: string }>();
    for (const ref of refs) {
      if (!ref.editionId && !management.disabledRootIds.has(ref.rootId)) {
        dirKeys.set(`${ref.rootId}\0${ref.albumDir}`, { rootId: ref.rootId, albumDir: ref.albumDir });
      }
    }
    if (dirKeys.size > 0) {
      const matchedAssetIds = new Set<string>();
      for (const { rootId, albumDir } of dirKeys.values()) {
        const assetRows = albumDir
          ? (opened.db
              .prepare(`SELECT id, root_id, relative FROM local_catalog_assets WHERE root_id = ? AND relative LIKE ? ESCAPE '\\'`)
              .all(rootId, `${escapeSqlLike(albumDir)}/%`) as Array<{ id: string; root_id: string; relative: string }>)
          : (opened.db
              .prepare('SELECT id, root_id, relative FROM local_catalog_assets WHERE root_id = ?')
              .all(rootId) as Array<{ id: string; root_id: string; relative: string }>);
        for (const ar of assetRows) {
          const normalized = normalizeAlbumDirAndDisc(parentDirOf(ar.relative)).albumDir;
          if (normalized === albumDir) {
            matchedAssetIds.add(ar.id);
          }
        }
      }
      if (matchedAssetIds.size > 0) {
        const assetArr = [...matchedAssetIds];
        for (let i = 0; i < assetArr.length; i += MAX_SQL_CHUNK) {
          const slice = assetArr.slice(i, i + MAX_SQL_CHUNK);
          const placeholders = slice.map(() => '?').join(',');
          const rows = opened.db
            .prepare(`SELECT id FROM local_catalog_tracks WHERE asset_id IN (${placeholders})`)
            .all(...slice) as Array<{ id: string }>;
          for (const r of rows) trackUuidSet.add(r.id);
        }
      }
    }

    if (trackUuidSet.size === 0) return [];
    const allUuids = [...trackUuidSet];
    const rawRows: RawCatalogJoinRow[] = [];
    for (let i = 0; i < allUuids.length; i += MAX_SQL_CHUNK) {
      const slice = allUuids.slice(i, i + MAX_SQL_CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const chunk = opened.db
        .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
        .all(...slice) as unknown as RawCatalogJoinRow[];
      rawRows.push(...chunk);
    }

    const hydrated = hydrateCatalogRows(opened, rawRows, {
      datasetId,
      headerCache,
      headerPeekBudget: { remaining: Math.min(rawRows.length, MAX_DELTA_HEADER_PEEKS) },
      creationTimeCache,
      includeCreationTimestamps: true,
      gov,
      management,
      excludeHidden: true,
      compactIndex,
    }).filter((tr) => typeof tr.albumId === 'string' && requestedAlbumIds.has(tr.albumId) && (includeUnavailable || tr.available));

    const releaseByAlbumId = new Map(groupTracksIntoReleases(hydrated).map((rel) => [rel.albumId, rel]));
    const ordered: MobileOneLocalSearchAlbumHit[] = [];
    for (const ref of refs) {
      const fullRelease = releaseByAlbumId.get(ref.albumId);
      if (fullRelease) {
        ordered.push({
          release: fullRelease,
          matchedTrackCount: ref.matchedTrackCount,
        });
      }
    }
    return ordered;
  }

  function loadAlbumReleaseInDb(
    opened: OpenedCatalogDb,
    datasetId: string,
    albumId: string,
    includeUnavailable: boolean,
    gov: GovernanceVisibilitySnapshot,
    management: LibraryManagementVisibilitySnapshot,
    compactIndex?: CompactCatalogIndex | null,
  ): MobileOneRecentReleaseEntry | null {
    const prefix = `alb:${datasetId}:`;
    if (!albumId.startsWith(prefix)) return null;
    const suffix = albumId.slice(prefix.length);
    if (!suffix) return null;

    const rawRows: RawCatalogJoinRow[] = [];
    if (BARE_UUID_RE.test(suffix) && opened.hasEditionTracksTable) {
      const linkRows = opened.db
        .prepare(
          `SELECT track_id FROM local_catalog_edition_tracks
           WHERE edition_id = ? AND json_extract(data, '$.active') = 1
           ORDER BY rowid ASC`,
        )
        .all(suffix) as Array<{ track_id: string }>;
      if (linkRows.length === 0) return null;
      const trackIds = [...new Set(linkRows.map((r) => r.track_id))];
      for (let i = 0; i < trackIds.length; i += MAX_SQL_CHUNK) {
        const slice = trackIds.slice(i, i + MAX_SQL_CHUNK);
        const placeholders = slice.map(() => '?').join(',');
        const chunk = opened.db
          .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
          .all(...slice) as unknown as RawCatalogJoinRow[];
        rawRows.push(...chunk);
      }
    } else {
      // Directory-grouped album: O(1) lookup via CompactCatalogIndex (no 158k SHA-256 scan!)
      const matchingAssetIds: string[] = [];
      const indexedDir = compactIndex?.dirAlbumsByHash16.get(suffix);
      if (indexedDir && !management.disabledRootIds.has(indexedDir.rootId)) {
        const { rootId, albumDir } = indexedDir;
        const assetRows = albumDir
          ? (opened.db
              .prepare(
                `SELECT id, root_id, relative FROM local_catalog_assets WHERE root_id = ? AND relative LIKE ? ESCAPE '\\'`,
              )
              .all(rootId, `${escapeSqlLike(albumDir)}/%`) as Array<{ id: string; root_id: string; relative: string }>)
          : (opened.db
              .prepare('SELECT id, root_id, relative FROM local_catalog_assets WHERE root_id = ?')
              .all(rootId) as Array<{ id: string; root_id: string; relative: string }>);
        for (const ar of assetRows) {
          if (normalizeAlbumDirAndDisc(parentDirOf(ar.relative)).albumDir === albumDir) {
            matchingAssetIds.push(ar.id);
          }
        }
      } else if (!compactIndex) {
        const assetRows = opened.db
          .prepare('SELECT id, root_id, relative FROM local_catalog_assets')
          .all() as Array<{ id: string; root_id: string; relative: string }>;
        for (const ar of assetRows) {
          if (management.disabledRootIds.has(ar.root_id)) continue;
          const { albumDir } = normalizeAlbumDirAndDisc(parentDirOf(ar.relative));
          const hash16 = sha256Json([ar.root_id, albumDir]).slice(0, 16);
          if (hash16 === suffix) matchingAssetIds.push(ar.id);
        }
      }
      if (matchingAssetIds.length === 0) return null;
      for (let i = 0; i < matchingAssetIds.length; i += MAX_SQL_CHUNK) {
        const slice = matchingAssetIds.slice(i, i + MAX_SQL_CHUNK);
        const placeholders = slice.map(() => '?').join(',');
        const chunk = opened.db
          .prepare(`${SELECT_TRACK_JOIN} WHERE t.asset_id IN (${placeholders})`)
          .all(...slice) as unknown as RawCatalogJoinRow[];
        rawRows.push(...chunk);
      }
    }

    if (rawRows.length === 0) return null;
    const hydrated = hydrateCatalogRows(opened, rawRows, {
      datasetId,
      headerCache,
      headerPeekBudget: { remaining: Math.min(rawRows.length, MAX_DELTA_HEADER_PEEKS) },
      creationTimeCache,
      includeCreationTimestamps: true,
      gov,
      management,
      excludeHidden: true,
      compactIndex,
    }).filter((tr) => tr.albumId === albumId && (includeUnavailable || tr.available));
    if (hydrated.length === 0) return null;
    const grouped = groupTracksIntoReleases(hydrated);
    return grouped.find((rel) => rel.albumId === albumId) ?? null;
  }

  function queryTracksByUuids(
    datasetId: string,
    requestedByUuid: Map<string, { requestedId: string; recordingId: string | null }>,
  ): MobileOneCatalogTrackRecord[] {
    if (requestedByUuid.size === 0) return [];
    const gov = getGovernanceVisibility();
    const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
    try {
      const management = getManagementVisibilityInDb(opened, datasetId);
      const revInfo = computeCatalogRevisionInDb(opened, gov, management);
      const uuids = [...requestedByUuid.keys()];
      const rawRows: RawCatalogJoinRow[] = [];
      for (let i = 0; i < uuids.length; i += MAX_SQL_CHUNK) {
        const slice = uuids.slice(i, i + MAX_SQL_CHUNK);
        const placeholders = slice.map(() => '?').join(',');
        const chunk = opened.db
          .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
          .all(...slice) as unknown as RawCatalogJoinRow[];
        rawRows.push(...chunk);
      }
      // Explicit ID lookup keeps `excludeHidden: false` so previously-pinned tracks on ACTIVE roots
      // that later became governance-hidden return `available: false` and fail closed (`409 ORIGINAL_NOT_ELIGIBLE`).
      // Tracks belonging to DISABLED library roots (`binding.active === false`) are ALWAYS dropped (`404 NOT_FOUND`)!
      const currentCompact =
        compactIndexCached?.key === `${datasetId}|${revInfo.cacheKey}` ? compactIndexCached.value : null;
      return hydrateCatalogRows(opened, rawRows, {
        datasetId,
        headerCache,
        headerPeekBudget: { remaining: rawRows.length },
        creationTimeCache,
        includeCreationTimestamps: false,
        gov,
        management,
        excludeHidden: false,
        compactIndex: currentCompact,
        requestedByUuid,
        ...(options.canInspectLocalFile ? { canInspectLocalFile: options.canInspectLocalFile } : {}),
      });
    } finally {
      try { opened.db.close(); } catch { /* ignore */ }
    }
  }

  function queryTitleCandidatesInDb(
    opened: OpenedCatalogDb,
    datasetId: string,
    titleQuery: string,
    includeUnavailable: boolean,
    compactIndex: CompactCatalogIndex,
    limit = 100,
  ): MobileOneCatalogTrackRecord[] {
    const trimmed = titleQuery.trim();
    if (!trimmed) {
      const list = includeUnavailable ? compactIndex.nonHiddenTrackUuidsSorted : compactIndex.visibleTrackUuidsSorted;
      const pageUuids = list.slice(0, limit);
      if (pageUuids.length === 0) return [];
      const rawRows: RawCatalogJoinRow[] = [];
      for (let i = 0; i < pageUuids.length; i += MAX_SQL_CHUNK) {
        const slice = pageUuids.slice(i, i + MAX_SQL_CHUNK);
        const placeholders = slice.map(() => '?').join(',');
        const chunk = opened.db
          .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
          .all(...slice) as unknown as RawCatalogJoinRow[];
        rawRows.push(...chunk);
      }
      const hydrated = hydrateCatalogRows(opened, rawRows, {
        datasetId,
        headerCache,
        headerPeekBudget: { remaining: Math.min(limit, MAX_DELTA_HEADER_PEEKS) },
        gov: compactIndex.gov,
        excludeHidden: true,
        compactIndex,
      });
      const byUuid = new Map(hydrated.map((h) => [h.localTrackUuid!, h]));
      return pageUuids
        .map((u) => byUuid.get(u))
        .filter((tr): tr is MobileOneCatalogTrackRecord => Boolean(tr) && (includeUnavailable || tr!.available));
    }

    const needle = trimmed.toLocaleLowerCase();
    const candidateIds: string[] = [];
    const blobs = compactIndex.nonHiddenSearchBlobs;
    const uuids = compactIndex.nonHiddenTrackUuids;
    const avail = compactIndex.nonHiddenAvailable;
    for (let i = 0; i < blobs.length; i++) {
      if (!includeUnavailable && avail[i] === 0) continue;
      if (blobs[i]!.includes(needle)) {
        candidateIds.push(uuids[i]!);
        if (candidateIds.length >= Math.max(limit * 4, 400)) break;
      }
    }
    if (candidateIds.length === 0) return [];
    const rawRows: RawCatalogJoinRow[] = [];
    for (let i = 0; i < candidateIds.length; i += MAX_SQL_CHUNK) {
      const slice = candidateIds.slice(i, i + MAX_SQL_CHUNK);
      const placeholders = slice.map(() => '?').join(',');
      const chunk = opened.db
        .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
        .all(...slice) as unknown as RawCatalogJoinRow[];
      rawRows.push(...chunk);
    }

    const hydrated = hydrateCatalogRows(opened, rawRows, {
      datasetId,
      headerCache,
      headerPeekBudget: { remaining: rawRows.length },
      gov: compactIndex.gov,
      excludeHidden: true,
      compactIndex,
    });
    const matched: MobileOneCatalogTrackRecord[] = [];
    for (const track of hydrated) {
      // Match strictly against merged effective display title (so overridden old observation titles don't falsely match!)
      if (!track.title.toLocaleLowerCase().includes(needle)) continue;
      if (!includeUnavailable && !track.available) continue;
      matched.push(track);
      if (matched.length >= limit) break;
    }
    return matched;
  }

  async function listAllHearts(): Promise<MousaHeartPlaylistEntry[]> {
    const items: MousaHeartPlaylistEntry[] = [];
    let offset = 0;
    const limit = 200;
    for (let page = 0; page < 50; page++) {
      const res = await options.listHearts({ offset, limit, source: 'all' });
      items.push(...res.items);
      if (items.length >= res.total || res.items.length < limit) break;
      offset += res.items.length;
    }
    return items;
  }

  async function resolveTracksByRecordingIds(
    datasetId: string,
    recordingIds: readonly string[],
    prefetchedHearts?: readonly MousaHeartPlaylistEntry[],
    titleHints?: ReadonlyMap<string, string>,
  ): Promise<Map<string, MobileOneCatalogTrackRecord[]>> {
    const targetSet = new Set(recordingIds);
    const byRec = new Map<string, MobileOneCatalogTrackRecord[]>();
    if (targetSet.size === 0) return byRec;

    const hearts = prefetchedHearts ?? (await listAllHearts());
    const uuidToRec = new Map<string, { requestedId: string; recordingId: string | null }>();
    const onlineByRec = new Map<string, MobileOneCatalogTrackRecord[]>();
    const targetWorkKeys = new Set<string>();

    for (const heart of hearts) {
      const recId = heart.recording.recordingId;
      if (!targetSet.has(recId)) continue;
      if (heart.recording.title) {
        targetWorkKeys.add(computeWorkKey(heart.recording.title, heart.recording.artists));
      }
      for (const src of heart.recording.sources) {
        if (src.sourceKind === 'local') {
          const uuid = extractLocalTrackUuid(src.trackId ?? src.sourceEntityId);
          if (uuid) uuidToRec.set(uuid, { requestedId: src.trackId ?? uuid, recordingId: recId });
        } else if (src.sourceKind === 'netease') {
          const list = onlineByRec.get(recId) ?? [];
          list.push({
            datasetId,
            source: 'netease',
            trackId: src.trackId ?? `nt:${src.sourceEntityId}`,
            localTrackUuid: null,
            sourceItemId: src.sourceEntityId,
            assetId: null,
            recordingId: recId,
            versionId: `nv:${src.sourceEntityId}`,
            contentRevision: `nc:${src.sourceEntityId}`,
            fileRevision: null,
            title: heart.recording.title,
            artists: [...heart.recording.artists],
            album: heart.recording.album ?? '',
            albumArtist: heart.recording.artists[0] ?? '未知艺人',
            editionLabel: src.editionLabel ?? '网易云在线',
            durationMs: heart.recording.durationMs ?? null,
            audio: {
              container: 'STREAM',
              codec: src.audioFormat ?? 'STREAM',
              sampleRateHz: null,
              bitsPerSample: null,
              channels: null,
              bitrateKbps: null,
              totalFrames: null,
              lossless: false,
            },
            isCueSegment: false,
            cueRange: null,
            sourceRootPath: null,
            relativePath: null,
            available: src.playable,
          });
          onlineByRec.set(recId, list);
        }
      }
    }

    const compactIndex = await getOrBuildCompactCatalogIndex(datasetId);
    const gov = compactIndex.gov;

    // Collect ONLY exact non-hidden, non-whole-disc candidates in O(1) per recordingId (ZERO LIKE full-table scans!)
    const directUuidSet = new Set<string>();
    const indexedCandidateUuidSet = new Set<string>();

    for (const uuid of uuidToRec.keys()) {
      if (!gov.alwaysHiddenTrackIds.has(uuid) && !gov.wholeDiscOverlayTrackIds.has(uuid)) {
        directUuidSet.add(uuid);
      }
    }
    for (const recId of targetSet) {
      const hits = compactIndex.byRecordingId.get(recId);
      if (hits) {
        for (const uuid of hits) indexedCandidateUuidSet.add(uuid);
      }
    }
    // Bounded fallback ONLY for tracks lacking DB duration (header-peek resolves exact durationMs & recordingId)
    if (compactIndex.durationMissingByWorkKey.size > 0 && targetWorkKeys.size > 0) {
      for (const wk of targetWorkKeys) {
        const missingDurUuids = compactIndex.durationMissingByWorkKey.get(wk);
        if (missingDurUuids) {
          for (const uuid of missingDurUuids) indexedCandidateUuidSet.add(uuid);
        }
      }
    }
    // If titleHints exist for a non-heart caller and durationMissingByWorkKey is non-empty,
    // scan ONLY the tiny subset of tracks actually lacking DB duration (instead of all 150k blobs!).
    if (compactIndex.durationMissingByWorkKey.size > 0 && titleHints && titleHints.size > 0) {
      const hintBases: string[] = [];
      for (const [recId, rawTitle] of titleHints.entries()) {
        if (!targetSet.has(recId) || byRec.has(recId) || !rawTitle.trim()) continue;
        const base = stripVersionParentheticals(rawTitle).trim().toLocaleLowerCase();
        if (base) hintBases.push(base);
      }
      if (hintBases.length > 0) {
        const missingDurUuidSet = new Set<string>();
        for (const list of compactIndex.durationMissingByWorkKey.values()) {
          for (const u of list) missingDurUuidSet.add(u);
        }
        const blobs = compactIndex.nonHiddenSearchBlobs;
        const uuids = compactIndex.nonHiddenTrackUuids;
        for (let i = 0; i < blobs.length; i++) {
          const candUuid = uuids[i]!;
          if (!missingDurUuidSet.has(candUuid) || gov.wholeDiscOverlayTrackIds.has(candUuid)) continue;
          const blob = blobs[i]!;
          for (const base of hintBases) {
            if (blob.includes(base)) {
              indexedCandidateUuidSet.add(candUuid);
              break;
            }
          }
        }
      }
    }

    const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
    const seenUuidsByRec = new Map<string, Set<string>>();
    const addLocal = (recId: string, tr: MobileOneCatalogTrackRecord): void => {
      if (!tr.localTrackUuid || tr.isStandaloneWholeDisc) return;
      const seen = seenUuidsByRec.get(recId) ?? new Set<string>();
      if (seen.has(tr.localTrackUuid)) return;
      seen.add(tr.localTrackUuid);
      seenUuidsByRec.set(recId, seen);
      const list = byRec.get(recId) ?? [];
      list.push(tr.recordingId === recId ? tr : { ...tr, recordingId: recId });
      byRec.set(recId, list);
    };

    try {
      const allNeedUuids = [...new Set([...directUuidSet, ...indexedCandidateUuidSet])];
      if (allNeedUuids.length > 0) {
        const rawRows: RawCatalogJoinRow[] = [];
        for (let i = 0; i < allNeedUuids.length; i += MAX_SQL_CHUNK) {
          const slice = allNeedUuids.slice(i, i + MAX_SQL_CHUNK);
          const placeholders = slice.map(() => '?').join(',');
          const chunk = opened.db
            .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
            .all(...slice) as unknown as RawCatalogJoinRow[];
          rawRows.push(...chunk);
        }
        const hydrated = hydrateCatalogRows(opened, rawRows, {
          datasetId,
          headerCache,
          headerPeekBudget: { remaining: Math.min(rawRows.length, MAX_DELTA_HEADER_PEEKS) },
          creationTimeCache,
          includeCreationTimestamps: false,
          gov,
          management: compactIndex.management,
          excludeHidden: true,
          compactIndex,
          requestedByUuid: uuidToRec,
        });
        for (const tr of hydrated) {
          if (tr.recordingId && targetSet.has(tr.recordingId)) {
            addLocal(tr.recordingId, tr);
          }
        }
      }
    } finally {
      try { opened.db.close(); } catch { /* ignore */ }
    }

    for (const [recId, onlineList] of onlineByRec.entries()) {
      const list = byRec.get(recId) ?? [];
      list.push(...onlineList);
      byRec.set(recId, list);
    }
    return byRec;
  }

  return {
    ...(options.prepareMember ? { prepareMember: options.prepareMember } : {}),

    async getLibraryRevision(datasetId: string): Promise<string> {
      const gov = getGovernanceVisibility();
      const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
      try {
        const management = getManagementVisibilityInDb(opened, datasetId);
        return computeCatalogRevisionInDb(opened, gov, management).libraryRevision;
      } finally {
        try { opened.db.close(); } catch { /* ignore */ }
      }
    },

    async listCatalogDelta(datasetId, input) {
      const gov = getGovernanceVisibility();
      const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
      let needSnapshotBuild = false;
      let snapshotWatermark = 0;
      let snapshotRootsFp = '';
      const limit = Math.min(Math.max(1, input.limit), 200);
      try {
        const management = getManagementVisibilityInDb(opened, datasetId);
        const hwRow = opened.db
          .prepare('SELECT coalesce(max(rowid), 0) AS hw FROM local_catalog_ledger')
          .get() as { hw?: number } | undefined;
        const ledgerWatermark = Number(hwRow?.hw ?? 0);
        const rootsFingerprint = computeRootsFingerprint(opened.db, gov.fingerprint, management.fingerprint);
        snapshotWatermark = ledgerWatermark;
        snapshotRootsFp = rootsFingerprint;

        // Detect root authorization / remount / governance visibility changes that bypass local_catalog_ledger
        if (
          input.expectedRootsFingerprint !== undefined &&
          input.expectedRootsFingerprint !== null &&
          input.expectedRootsFingerprint !== rootsFingerprint
        ) {
          return {
            ledgerWatermark,
            rootsFingerprint,
            totalInSnapshot: null,
            upserts: [],
            tombstones: [],
            hasMore: false,
            resetRequired: true,
          };
        }

        // Incremental delta mode when caller supplies a valid sinceLedgerRowId
        if (input.sinceLedgerRowId !== null && input.sinceLedgerRowId >= 0) {
          if (input.sinceLedgerRowId > ledgerWatermark) {
            return {
              ledgerWatermark,
              rootsFingerprint,
              totalInSnapshot: null,
              upserts: [],
              tombstones: [],
              hasMore: false,
              resetRequired: true,
            };
          }
          if (input.sinceLedgerRowId === ledgerWatermark) {
            return {
              ledgerWatermark,
              rootsFingerprint,
              totalInSnapshot: null,
              upserts: [],
              tombstones: [],
              hasMore: false,
              resetRequired: false,
            };
          }

          const ledgerRows = opened.db
            .prepare(
              `SELECT rowid, operation, request, result
               FROM local_catalog_ledger
               WHERE rowid > ?
               ORDER BY rowid ASC
               LIMIT ?`,
            )
            .all(input.sinceLedgerRowId, limit + 1) as unknown as LedgerRow[];

          const hasMore = ledgerRows.length > limit;
          const slice = hasMore ? ledgerRows.slice(0, limit) : ledgerRows;
          const lastRowId = slice.length > 0 ? slice[slice.length - 1]!.rowid : ledgerWatermark;

          const directTrackUuids = new Set<string>();
          const groupChangingTrackUuids = new Set<string>();
          const affectedAssetIds = new Set<string>();
          const groupChangingAssetIds = new Set<string>();

          const failReset = () => ({
            ledgerWatermark,
            rootsFingerprint,
            totalInSnapshot: null,
            upserts: [],
            tombstones: [],
            hasMore: false,
            resetRequired: true,
          });

          for (const lr of slice) {
            const op = lr.operation;
            const req = safeParseObject(lr.request);
            const res = safeParseObject(lr.result);
            if (!req || !res) {
              // Unparseable ledger entry -> NEVER silently skip!
              return failReset();
            }

            switch (op) {
              case 'create-track': {
                const tid = asUuidString(res.id);
                if (!tid) return failReset();
                directTrackUuids.add(tid);
                break;
              }
              case 'select-asset': {
                const tid = asUuidString(res.id) ?? asUuidString(req.trackId);
                if (!tid) return failReset();
                directTrackUuids.add(tid);
                groupChangingTrackUuids.add(tid);
                break;
              }
              case 'observe-metadata':
              case 'override-metadata': {
                const tid = asUuidString(res.trackId) ?? asUuidString(req.trackId);
                if (!tid) return failReset();
                directTrackUuids.add(tid);
                break;
              }
              case 'link-edition-track':
              case 'remove-edition-track': {
                const tid = asUuidString(res.trackId) ?? asUuidString(req.trackId);
                if (!tid) return failReset();
                directTrackUuids.add(tid);
                groupChangingTrackUuids.add(tid);
                break;
              }
              case 'register-asset': {
                const aid = asUuidString(res.id);
                if (!aid) return failReset();
                affectedAssetIds.add(aid);
                break;
              }
              case 'move-asset':
              case 'replace-asset': {
                const aid = asUuidString(res.id) ?? asUuidString(req.assetId);
                if (!aid) return failReset();
                affectedAssetIds.add(aid);
                groupChangingAssetIds.add(aid);
                break;
              }
              case 'delete-track':
              case 'remove-track': {
                const tid = asUuidString(res.trackId) ?? asUuidString(res.id) ?? asUuidString(req.trackId);
                if (!tid) return failReset();
                directTrackUuids.add(tid);
                break;
              }
              case 'create-edition':
              case 'register-root': {
                if (!asUuidString(res.id)) return failReset();
                break;
              }
              case 'relink-root': {
                // Root relink can alter availability/paths across an entire root -> explicit resync!
                return failReset();
              }
              default: {
                if (SAFE_NON_CATALOG_LEDGER_OPS.has(op)) {
                  break;
                }
                // Unknown or multi-entity journal op (SOURCE_WRITES_V1, LOCAL_RELOCATION_V1, etc.) -> explicit resync!
                return failReset();
              }
            }
          }

          // Resolve all tracks referencing affected assets (both live and historical if deleted)
          if (affectedAssetIds.size > 0) {
            const aidList = [...affectedAssetIds];
            for (let i = 0; i < aidList.length; i += MAX_SQL_CHUNK) {
              const chunk = aidList.slice(i, i + MAX_SQL_CHUNK);
              const placeholders = chunk.map(() => '?').join(',');
              const trackRows = opened.db
                .prepare(`SELECT id, asset_id FROM local_catalog_tracks WHERE asset_id IN (${placeholders})`)
                .all(...chunk) as Array<{ id: string; asset_id: string }>;
              for (const tr of trackRows) {
                directTrackUuids.add(tr.id);
                if (groupChangingAssetIds.has(tr.asset_id)) {
                  groupChangingTrackUuids.add(tr.id);
                }
              }
            }
          }

          const upserts: MobileOneCatalogTrackRecord[] = [];
          const tombstoneSet = new Set<string>();

          if (directTrackUuids.size > 0) {
            // If splits were added/removed/moved in a directory containing a `whole_disc_master`,
            // include those sibling `whole_disc_master` tracks so delta emits accurate upserts/tombstones!
            if (gov.wholeDiscOverlayTrackIds.size > 0) {
              const touchedDirs = new Map<string, { rootId: string; dir: string }>();
              const initialUuids = [...directTrackUuids];
              for (let i = 0; i < initialUuids.length; i += MAX_SQL_CHUNK) {
                const chunk = initialUuids.slice(i, i + MAX_SQL_CHUNK);
                const placeholders = chunk.map(() => '?').join(',');
                const locRows = opened.db
                  .prepare(
                    `SELECT a.root_id AS root_id, a.relative AS relative
                     FROM local_catalog_tracks t
                     JOIN local_catalog_assets a ON a.id = t.asset_id
                     WHERE t.id IN (${placeholders})`,
                  )
                  .all(...chunk) as Array<{ root_id: string; relative: string }>;
                for (const lr of locRows) {
                  if (management.disabledRootIds.has(lr.root_id)) continue;
                  const dir = parentDirOf(lr.relative);
                  touchedDirs.set(`${lr.root_id}\0${dir}`, { rootId: lr.root_id, dir });
                  const { albumDir } = normalizeAlbumDirAndDisc(dir);
                  if (albumDir !== dir) {
                    touchedDirs.set(`${lr.root_id}\0${albumDir}`, { rootId: lr.root_id, dir: albumDir });
                  }
                }
              }
              for (const { rootId, dir } of touchedDirs.values()) {
                const sibRows = dir
                  ? (opened.db
                      .prepare(
                        `SELECT t.id AS track_id, a.relative AS relative
                         FROM local_catalog_assets a
                         JOIN local_catalog_tracks t ON t.asset_id = a.id
                         WHERE a.root_id = ? AND a.relative >= ? AND a.relative < ?`,
                      )
                      .all(rootId, `${dir}/`, `${dir}0`) as Array<{ track_id: string; relative: string }>)
                  : (opened.db
                      .prepare(
                        `SELECT t.id AS track_id, a.relative AS relative
                         FROM local_catalog_assets a
                         JOIN local_catalog_tracks t ON t.asset_id = a.id
                         WHERE a.root_id = ? AND instr(a.relative, '/') = 0`,
                      )
                      .all(rootId) as Array<{ track_id: string; relative: string }>);
                for (const sr of sibRows) {
                  if (gov.wholeDiscOverlayTrackIds.has(sr.track_id) && parentDirOf(sr.relative) === dir) {
                    directTrackUuids.add(sr.track_id);
                  }
                }
              }
            }

            const uuids = [...directTrackUuids];
            const rawRows: RawCatalogJoinRow[] = [];
            for (let i = 0; i < uuids.length; i += MAX_SQL_CHUNK) {
              const chunk = uuids.slice(i, i + MAX_SQL_CHUNK);
              const placeholders = chunk.map(() => '?').join(',');
              const foundChunk = opened.db
                .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
                .all(...chunk) as unknown as RawCatalogJoinRow[];
              rawRows.push(...foundChunk);
            }

            const rawRowByUuid = new Map(rawRows.map((r) => [r.track_id, r]));
            const activeEditions = loadActiveEditionLinksByTrackIds(
              opened.db,
              uuids,
              opened.hasEditionTracksTable,
              opened.hasEditionsTable,
            );
            const hydrated = hydrateCatalogRows(opened, rawRows, {
              datasetId,
              headerCache,
              headerPeekBudget: { remaining: MAX_DELTA_HEADER_PEEKS },
              creationTimeCache,
              includeCreationTimestamps: true,
              gov,
              management,
              excludeHidden: true,
            });
            const hydratedByUuid = new Map(hydrated.map((h) => [h.localTrackUuid!, h]));

            for (const uuid of uuids) {
              const current = hydratedByUuid.get(uuid);
              const rawRow = rawRowByUuid.get(uuid);

              if (!current) {
                // Track was deleted OR hidden from visible catalog: reconstruct exact old `mt:` tombstone!
                const pre = reconstructPreDeltaTrackId(
                  opened.db,
                  datasetId,
                  uuid,
                  input.sinceLedgerRowId,
                  rawRow,
                  activeEditions.get(uuid)?.editionId ?? null,
                );
                if (pre.kind === 'found') {
                  tombstoneSet.add(pre.trackId);
                } else if (pre.kind === 'unknown' && !rawRow) {
                  return failReset();
                }
                continue;
              }

              const shouldEmitUpsert = input.includeUnavailable || current.available;
              const needsOldKeyCheck = groupChangingTrackUuids.has(uuid) || !shouldEmitUpsert;

              if (needsOldKeyCheck) {
                const pre = reconstructPreDeltaTrackId(
                  opened.db,
                  datasetId,
                  uuid,
                  input.sinceLedgerRowId,
                  rawRow,
                  activeEditions.get(uuid)?.editionId ?? null,
                );
                if (shouldEmitUpsert) {
                  if (pre.kind === 'found' && pre.trackId !== current.trackId) {
                    tombstoneSet.add(pre.trackId);
                  } else if (pre.kind === 'unknown' && groupChangingTrackUuids.has(uuid)) {
                    // Track may have moved groups but pre-delta key is unrecoverable -> force clean resync!
                    return failReset();
                  }
                } else {
                  // Unavailable and caller excluded unavailable tracks -> emit matching `mt:` tombstone(s)
                  if (pre.kind === 'found') {
                    tombstoneSet.add(pre.trackId);
                    if (pre.trackId !== current.trackId) tombstoneSet.add(current.trackId);
                  } else if (pre.kind === 'unknown') {
                    tombstoneSet.add(current.trackId);
                  }
                }
              }

              if (shouldEmitUpsert) {
                upserts.push(current);
              }
            }
          }

          return {
            ledgerWatermark: lastRowId,
            rootsFingerprint,
            totalInSnapshot: null,
            upserts,
            tombstones: [...tombstoneSet],
            hasMore,
            resetRequired: false,
          };
        }

        // Initial snapshot mode (verify watermark did not drift mid-snapshot!)
        if (
          input.expectedWatermark !== undefined &&
          input.expectedWatermark !== null &&
          input.expectedWatermark !== ledgerWatermark
        ) {
          return {
            ledgerWatermark,
            rootsFingerprint,
            totalInSnapshot: null,
            upserts: [],
            tombstones: [],
            hasMore: false,
            resetRequired: true,
          };
        }
        needSnapshotBuild = true;
      } finally {
        try { opened.db.close(); } catch { /* ignore */ }
      }

      if (!needSnapshotBuild) {
        return {
          ledgerWatermark: snapshotWatermark,
          rootsFingerprint: snapshotRootsFp,
          totalInSnapshot: 0,
          upserts: [],
          tombstones: [],
          hasMore: false,
          nextOffset: Math.max(0, input.offset),
          resetRequired: false,
        };
      }

      // Snapshot pagination uses the non-blocking revision-bound CompactCatalogIndex so:
      // 1) totalInSnapshot reflects EXACT visible catalog count (excluding governance/non-library hidden rows),
      // 2) deep offsets (e.g., 149,800) are O(1) slices with ZERO SQLite OFFSET scans or empty-page gaps!
      const compactIndex = await getOrBuildCompactCatalogIndex(datasetId);
      const snapshotList = input.includeUnavailable
        ? compactIndex.nonHiddenTrackUuidsSorted
        : compactIndex.visibleTrackUuidsSorted;
      const offset = Math.max(0, input.offset);
      const pageUuids = snapshotList.slice(offset, offset + limit);
      const hasMore = offset + pageUuids.length < snapshotList.length;

      let upserts: MobileOneCatalogTrackRecord[] = [];
      if (pageUuids.length > 0) {
        const snapDb = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
        try {
          const rawRows: RawCatalogJoinRow[] = [];
          for (let i = 0; i < pageUuids.length; i += MAX_SQL_CHUNK) {
            const slice = pageUuids.slice(i, i + MAX_SQL_CHUNK);
            const placeholders = slice.map(() => '?').join(',');
            const chunk = snapDb.db
              .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
              .all(...slice) as unknown as RawCatalogJoinRow[];
            rawRows.push(...chunk);
          }
          const hydrated = hydrateCatalogRows(snapDb, rawRows, {
            datasetId,
            headerCache,
            headerPeekBudget: { remaining: MAX_DELTA_HEADER_PEEKS },
            creationTimeCache,
            includeCreationTimestamps: true,
            gov: compactIndex.gov,
            management: compactIndex.management,
            excludeHidden: true,
            compactIndex,
          });
          const byUuid = new Map(hydrated.map((tr) => [tr.localTrackUuid!, tr]));
          upserts = pageUuids
            .map((uuid) => byUuid.get(uuid))
            .filter((tr): tr is MobileOneCatalogTrackRecord => Boolean(tr) && (input.includeUnavailable || tr!.available));
        } finally {
          try { snapDb.db.close(); } catch { /* ignore */ }
        }
      }

      return {
        ledgerWatermark: snapshotWatermark,
        rootsFingerprint: snapshotRootsFp,
        totalInSnapshot: snapshotList.length,
        upserts,
        tombstones: [],
        hasMore,
        nextOffset: offset + pageUuids.length,
        resetRequired: false,
      };
    },

    async findTracksByIds(datasetId, trackIds): Promise<MobileOneCatalogTrackRecord[]> {
      const map = new Map<string, { requestedId: string; recordingId: string | null }>();
      for (const id of trackIds) {
        const uuid = extractLocalTrackUuid(id);
        if (uuid) map.set(uuid, { requestedId: id, recordingId: null });
      }
      return queryTracksByUuids(datasetId, map);
    },

    async findTracksByTitle(datasetId, titleQuery, includeUnavailable): Promise<MobileOneCatalogTrackRecord[]> {
      const compactIndex = await getOrBuildCompactCatalogIndex(datasetId);
      const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
      try {
        return queryTitleCandidatesInDb(opened, datasetId, titleQuery, includeUnavailable, compactIndex, 100);
      } finally {
        try { opened.db.close(); } catch { /* ignore */ }
      }
    },

    async findTracksByRecordingIds(datasetId, recordingIds, _signal, prefetchedHearts, titleHints): Promise<Map<string, MobileOneCatalogTrackRecord[]>> {
      return resolveTracksByRecordingIds(datasetId, recordingIds, prefetchedHearts, titleHints);
    },

    async listRecentReleases(datasetId, input) {
      const limit = Math.min(Math.max(1, input.limit), 20);
      const gov = getGovernanceVisibility();
      const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
      try {
        const management = getManagementVisibilityInDb(opened, datasetId);
        const revInfo = computeCatalogRevisionInDb(opened, gov, management);
        const currentCompact =
          compactIndexCached?.key === `${datasetId}|${revInfo.cacheKey}` ? compactIndexCached.value : null;

        // Bounded tail read of ONLY immutable creation operations (`create-edition`, `create-track`, `register-asset`).
        // NEVER uses `override-metadata`, `observe-metadata`, `replace-asset`, `move-asset`, or `Date.now()`!
        const ledgerTail = opened.db
          .prepare(
            `SELECT rowid, operation, result, created_at
             FROM local_catalog_ledger
             WHERE operation IN ('create-edition', 'create-track', 'register-asset')
             ORDER BY rowid DESC
             LIMIT 4000`,
          )
          .all() as Array<{ rowid: number; operation: string; result: string; created_at: string }>;

        const editionIds = new Set<string>();
        const trackIds = new Set<string>();
        const assetIds = new Set<string>();
        // Pre-seed creationTimeCache directly from ledgerTail (earliest rowid wins) so cold hydration avoids full-ledger scans!
        for (let i = ledgerTail.length - 1; i >= 0; i--) {
          const lr = ledgerTail[i]!;
          const parsed = safeParseObject(lr.result);
          const id = asUuidString(parsed?.id);
          if (!id) continue;
          if (lr.operation === 'create-edition') editionIds.add(id);
          else if (lr.operation === 'create-track') trackIds.add(id);
          else if (lr.operation === 'register-asset') assetIds.add(id);
          if (typeof lr.created_at === 'string') {
            const parsedMs = Date.parse(lr.created_at);
            if (Number.isFinite(parsedMs)) {
              const cacheKey = `${lr.operation}:${id}`;
              const existing = creationTimeCache.get(cacheKey);
              if (!existing || lr.rowid < existing.rowid) {
                const source: MobileOneAddedAtSource =
                  lr.operation === 'create-edition'
                    ? 'ledger_create_edition'
                    : lr.operation === 'create-track'
                      ? 'ledger_create_track'
                      : 'ledger_register_asset';
                if (creationTimeCache.size >= 50_000) creationTimeCache.clear();
                creationTimeCache.set(cacheKey, {
                  iso: new Date(parsedMs).toISOString(),
                  ms: parsedMs,
                  source,
                  rowid: Number(lr.rowid),
                });
              }
            }
          }
        }

        const collectedTrackUuids = new Set<string>();
        for (const tid of trackIds) {
          if (!gov.alwaysHiddenTrackIds.has(tid)) collectedTrackUuids.add(tid);
        }
        if (editionIds.size > 0 && opened.hasEditionTracksTable) {
          const edArr = [...editionIds];
          for (let i = 0; i < edArr.length; i += MAX_SQL_CHUNK) {
            const slice = edArr.slice(i, i + MAX_SQL_CHUNK);
            const placeholders = slice.map(() => '?').join(',');
            const rows = opened.db
              .prepare(
                `SELECT track_id FROM local_catalog_edition_tracks
                 WHERE edition_id IN (${placeholders}) AND json_extract(data, '$.active') = 1`,
              )
              .all(...slice) as Array<{ track_id: string }>;
            for (const r of rows) {
              if (!gov.alwaysHiddenTrackIds.has(r.track_id)) collectedTrackUuids.add(r.track_id);
            }
          }
        }
        if (assetIds.size > 0) {
          const assetArr = [...assetIds];
          for (let i = 0; i < assetArr.length; i += MAX_SQL_CHUNK) {
            const slice = assetArr.slice(i, i + MAX_SQL_CHUNK);
            const placeholders = slice.map(() => '?').join(',');
            const rows = opened.db
              .prepare(`SELECT id FROM local_catalog_tracks WHERE asset_id IN (${placeholders})`)
              .all(...slice) as Array<{ id: string }>;
            for (const r of rows) {
              if (!gov.alwaysHiddenTrackIds.has(r.id)) collectedTrackUuids.add(r.id);
            }
          }
        }

        const collectActiveFallbackTracks = (): void => {
          const disabledArr = [...management.disabledRootIds];
          const fallbackRows =
            disabledArr.length > 0
              ? (opened.db
                  .prepare(
                    `SELECT t.id AS id
                     FROM local_catalog_tracks t
                     JOIN local_catalog_assets a ON a.id = t.asset_id
                     WHERE a.root_id NOT IN (${disabledArr.map(() => '?').join(',')})
                     ORDER BY t.rowid DESC
                     LIMIT 1000`,
                  )
                  .all(...disabledArr) as Array<{ id: string }>)
              : (opened.db
                  .prepare('SELECT id FROM local_catalog_tracks ORDER BY rowid DESC LIMIT 1000')
                  .all() as Array<{ id: string }>);
          for (const r of fallbackRows) {
            if (!gov.alwaysHiddenTrackIds.has(r.id)) collectedTrackUuids.add(r.id);
          }
        };

        // Fallback if synthetic DB has tracks without ledger creation entries (keeps `addedAt: null, addedAtSource: 'unknown'`)
        if (collectedTrackUuids.size < limit * 20) {
          collectActiveFallbackTracks();
        }

        const loadAndGroup = (uuidList: readonly string[]) => {
          const rawRows: RawCatalogJoinRow[] = [];
          for (let i = 0; i < uuidList.length; i += MAX_SQL_CHUNK) {
            const slice = uuidList.slice(i, i + MAX_SQL_CHUNK);
            const placeholders = slice.map(() => '?').join(',');
            const chunk = opened.db
              .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
              .all(...slice) as unknown as RawCatalogJoinRow[];
            rawRows.push(...chunk);
          }
          const hydrated = hydrateCatalogRows(opened, rawRows, {
            datasetId,
            headerCache,
            headerPeekBudget: { remaining: Math.min(rawRows.length, MAX_DELTA_HEADER_PEEKS) },
            creationTimeCache,
            includeCreationTimestamps: true,
            gov,
            management,
            excludeHidden: true,
            compactIndex: currentCompact,
          });
          return { rawRows, releases: groupTracksIntoReleases(hydrated) };
        };

        let { rawRows, releases } = loadAndGroup([...collectedTrackUuids].slice(0, 2000));
        // If the most recent 4,000 ledger rows belonged to disabled library roots, supplement from active roots
        // so active libraries' genuine recent releases are never starved on `GET /home`!
        if (releases.length < limit && management.disabledRootIds.size > 0) {
          const prevSize = collectedTrackUuids.size;
          collectActiveFallbackTracks();
          if (collectedTrackUuids.size > prevSize) {
            ({ rawRows, releases } = loadAndGroup([...collectedTrackUuids].slice(0, 2000)));
          }
        }

        const rootIdByTrackUuid = new Map(rawRows.map((r) => [r.track_id, r.root_id]));
        // Expand top `limit` releases using indexed `edition_id` or indexed `(root_id, albumDir)` lookup (ZERO 158k asset scans!)
        const topReleases: MobileOneRecentReleaseEntry[] = [];
        for (const rel of releases.slice(0, limit)) {
          let expanded: MobileOneRecentReleaseEntry | null = null;
          if (rel.editionId) {
            expanded = loadAlbumReleaseInDb(opened, datasetId, rel.albumId, true, gov, management, currentCompact);
          } else {
            const rep = rel.tracks[0];
            const repRootId = rep?.localTrackUuid ? rootIdByTrackUuid.get(rep.localTrackUuid) : undefined;
            if (repRootId && rep?.relativePath) {
              const { albumDir } = normalizeAlbumDirAndDisc(parentDirOf(rep.relativePath));
              const refHit = loadAlbumReleasesByRefsInDb(
                opened,
                datasetId,
                [{ albumId: rel.albumId, editionId: null, rootId: repRootId, albumDir, matchedTrackCount: rel.trackCount }],
                true,
                gov,
                management,
                currentCompact,
              );
              expanded = refHit[0]?.release ?? null;
            } else {
              expanded = loadAlbumReleaseInDb(opened, datasetId, rel.albumId, true, gov, management, currentCompact);
            }
          }
          topReleases.push(expanded ?? rel);
        }
        return {
          totalDistinctReleases: releases.length,
          items: topReleases,
        };
      } finally {
        try { opened.db.close(); } catch { /* ignore */ }
      }
    },

    async getAlbumTracks(datasetId, albumId, input) {
      const prefix = `alb:${datasetId}:`;
      const suffix = albumId.startsWith(prefix) ? albumId.slice(prefix.length) : '';
      const isEditionUuid = BARE_UUID_RE.test(suffix);
      const compactIndex = isEditionUuid ? null : await getOrBuildCompactCatalogIndex(datasetId);
      const gov = compactIndex?.gov ?? getGovernanceVisibility();
      const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
      try {
        const management = compactIndex?.management ?? getManagementVisibilityInDb(opened, datasetId);
        const revInfo = compactIndex ? null : computeCatalogRevisionInDb(opened, gov, management);
        const effectiveCompact =
          compactIndex ??
          (revInfo && compactIndexCached?.key === `${datasetId}|${revInfo.cacheKey}` ? compactIndexCached.value : null);
        return loadAlbumReleaseInDb(opened, datasetId, albumId, input.includeUnavailable, gov, management, effectiveCompact);
      } finally {
        try { opened.db.close(); } catch { /* ignore */ }
      }
    },

    async resolveArtwork(input) {
      const size = input.size ?? 256;
      const missingMeta: MobileOneArtworkMeta = {
        artworkId: input.artworkId ?? null,
        revision: null,
        sha256: null,
        contentType: null,
        byteLength: null,
        ownership: 'none',
        status: 'missing',
        rightsState: 'not_present',
        cacheableOffline: false,
      };
      const unauthorizedMeta: MobileOneArtworkMeta = {
        artworkId: null,
        revision: null,
        sha256: null,
        contentType: null,
        byteLength: null,
        ownership: 'none',
        status: 'unauthorized',
        rightsState: 'root_unauthorized',
        cacheableOffline: false,
      };

      // If caller passed a track whose root is unauthorized, fail closed immediately!
      if (input.track && input.track.source === 'local' && input.track.rootAuthorized === false) {
        return { meta: unauthorizedMeta, bytes: null };
      }

      // 1. Resolve target track when only `albumId` was provided
      let targetArtworkId = input.artworkId ?? input.track?.artworkId ?? null;
      let targetTrack = input.track ?? null;

      if (!targetTrack && input.albumId) {
        const prefix = `alb:${input.datasetId}:`;
        const suffix = input.albumId.startsWith(prefix) ? input.albumId.slice(prefix.length) : '';
        const isEditionUuid = BARE_UUID_RE.test(suffix);
        const compactIndex = isEditionUuid ? null : await getOrBuildCompactCatalogIndex(input.datasetId);
        const gov = compactIndex?.gov ?? getGovernanceVisibility();
        const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
        try {
          const management = compactIndex?.management ?? getManagementVisibilityInDb(opened, input.datasetId);
          const revInfo = compactIndex ? null : computeCatalogRevisionInDb(opened, gov, management);
          const effectiveCompact =
            compactIndex ??
            (revInfo && compactIndexCached?.key === `${input.datasetId}|${revInfo.cacheKey}` ? compactIndexCached.value : null);
          const rel = loadAlbumReleaseInDb(opened, input.datasetId, input.albumId, true, gov, management, effectiveCompact);
          if (rel && rel.tracks.length > 0) {
            targetTrack = rel.tracks[0]!;
            targetArtworkId = targetArtworkId ?? targetTrack.artworkId ?? null;
            if (rel.tracks.every((t) => t.source === 'local' && t.rootAuthorized === false)) {
              return { meta: unauthorizedMeta, bytes: null };
            }
          }
        } finally {
          try { opened.db.close(); } catch { /* ignore */ }
        }
      }

      // Lazy per-request authorized active library-root verifier (reuses C25 management + source_roots rules!)
      let permittedRootCache: Map<string, boolean> | null = null;
      const isLibraryRootPermitted = (rootId: string): boolean => {
        if (targetTrack && targetTrack.source === 'local' && targetTrack.sourceRootId === rootId) {
          if (targetTrack.rootAuthorized === false) return false;
          if (targetTrack.rootAuthorized === true) return true;
        }
        if (permittedRootCache?.has(rootId)) {
          return permittedRootCache.get(rootId)!;
        }
        permittedRootCache = permittedRootCache ?? new Map<string, boolean>();
        let allowed = false;
        let opened: OpenedCatalogDb | null = null;
        try {
          opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
          const management = getManagementVisibilityInDb(opened, input.datasetId);
          if (!management.disabledRootIds.has(rootId)) {
            const rootRow = opened.db
              .prepare('SELECT data FROM local_catalog_roots WHERE id = ?')
              .get(rootId) as { data?: string } | undefined;
            let role = 'library';
            let sourceRootId = rootId;
            if (typeof rootRow?.data === 'string') {
              try {
                const parsed = JSON.parse(rootRow.data) as { role?: unknown; sourceRootId?: unknown };
                if (typeof parsed.role === 'string' && parsed.role.trim()) role = parsed.role.trim();
                if (typeof parsed.sourceRootId === 'string' && parsed.sourceRootId.trim()) {
                  sourceRootId = parsed.sourceRootId.trim();
                }
              } catch {
                role = 'invalid';
              }
            }
            if (role === 'library') {
              const liveRoots = evaluateSourceRootsLiveInDb(opened.db);
              allowed = liveRoots.get(sourceRootId)?.identity?.authorized === true;
            }
          }
        } catch {
          allowed = false;
        } finally {
          try { opened?.db.close(); } catch { /* ignore */ }
        }
        permittedRootCache.set(rootId, allowed);
        return allowed;
      };

      const explicitArtworkId = input.artworkId ?? null;

      // Tier 1: `library-governance.v1.sqlite` -> `artwork_overrides` (`awg:<datasetId>:<hash>`)
      if (
        (!explicitArtworkId && !targetArtworkId?.startsWith(`aw:${input.datasetId}:`)) ||
        explicitArtworkId?.startsWith(`awg:${input.datasetId}:`)
      ) {
        const govOverride = mediaMaterials.resolveGovernanceOverrideArtwork({
          datasetId: input.datasetId,
          artworkId: explicitArtworkId,
          track: targetTrack,
          includeBytes: input.includeBytes,
          size,
          isRootPermitted: isLibraryRootPermitted,
          ...(options.resizeArtworkThumbnail ? { resizeThumbnail: options.resizeArtworkThumbnail } : {}),
        });
        if (govOverride && (govOverride.meta.status === 'available' || govOverride.meta.status === 'unauthorized')) {
          return govOverride;
        }
        if (explicitArtworkId?.startsWith(`awg:${input.datasetId}:`)) {
          return { meta: missingMeta, bytes: null };
        }
      }

      // Tier 2: Direct `aw:<datasetId>:<selectionId>:<revision>` lookup in `local_artwork_selections`
      if (targetArtworkId && targetArtworkId.startsWith(`aw:${input.datasetId}:`)) {
        const resolver = createDesktopOneCoverArtworkResolver(options.getDataDirectory);
        const hit = await resolver({
          datasetId: input.datasetId,
          memberId: input.memberId,
          artworkId: targetArtworkId,
          albumId: input.albumId ?? targetTrack?.albumId ?? null,
        });
        if (hit) {
          let bytes = hit.bytes;
          let contentType = hit.contentType;
          let sha256 = hit.sha256;
          if (options.resizeArtworkThumbnail) {
            try {
              const resized = options.resizeArtworkThumbnail(bytes, size);
              if (resized && resized.bytes.byteLength >= 8 && resized.bytes.byteLength <= MAX_THUMB_BYTES) {
                const verifiedType = detectStrictImageContentType(resized.bytes);
                if (verifiedType && verifiedType === resized.contentType) {
                  bytes = resized.bytes;
                  contentType = verifiedType;
                  sha256 = createHash('sha256').update(bytes).digest('hex');
                }
              }
            } catch {
              // keep verified display copy
            }
          }
          const verifiedFinalType = detectStrictImageContentType(bytes);
          if (verifiedFinalType && bytes.byteLength >= 8 && bytes.byteLength <= MAX_THUMB_BYTES) {
            contentType = verifiedFinalType;
            const parts = targetArtworkId.split(':');
            return {
              meta: {
                artworkId: targetArtworkId,
                revision: parts[3] ?? sha256.slice(0, 16),
                sha256,
                contentType,
                byteLength: bytes.byteLength,
                ownership: 'local_library_selection',
                status: 'available',
                rightsState: 'authorized_local',
                cacheableOffline: true,
              },
              bytes: input.includeBytes ? bytes : null,
            };
          }
        }
      }

      // Tier 3: `collection.v1.sqlite.album-artwork-resources.sqlite` (`awr:<datasetId>:<contentHash>`)
      if (!explicitArtworkId || explicitArtworkId.startsWith(`awr:${input.datasetId}:`)) {
        const resArt = mediaMaterials.resolveAlbumResourceArtwork({
          datasetId: input.datasetId,
          artworkId: explicitArtworkId,
          track: targetTrack,
          includeBytes: input.includeBytes,
          size,
          isRootPermitted: isLibraryRootPermitted,
          ...(options.resizeArtworkThumbnail ? { resizeThumbnail: options.resizeArtworkThumbnail } : {}),
        });
        if (resArt && (resArt.meta.status === 'available' || resArt.meta.status === 'unauthorized')) {
          return resArt;
        }
        if (explicitArtworkId?.startsWith(`awr:${input.datasetId}:`)) {
          return { meta: missingMeta, bytes: null };
        }
      }

      // Tier 4: Folder cover lookup inside authorized source root (`cover.jpg`/`folder.jpg` etc.)
      if (targetTrack && targetTrack.source === 'local') {
        const folderArt = readAuthorizedFolderArtworkSync(
          input.datasetId,
          targetTrack,
          input.includeBytes,
          options.resizeArtworkThumbnail,
          size,
        );
        if (folderArt) {
          if (!input.artworkId || input.artworkId === folderArt.meta.artworkId) {
            return folderArt;
          }
        }
      }

      // Tier 5: Direct `awf:<datasetId>:<hash>` lookup without track/albumId hint (bounded scan of distinct dirs)
      if (targetArtworkId && targetArtworkId.startsWith(`awf:${input.datasetId}:`) && !targetTrack) {
        const gov = getGovernanceVisibility();
        const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
        try {
          const management = getManagementVisibilityInDb(opened, input.datasetId);
          const rows = opened.db
            .prepare(`${SELECT_TRACK_JOIN} GROUP BY a.root_id, a.relative LIMIT 2000`)
            .all() as unknown as RawCatalogJoinRow[];
          const hydrated = hydrateCatalogRows(opened, rows, {
            datasetId: input.datasetId,
            headerCache,
            headerPeekBudget: { remaining: 0 },
            creationTimeCache,
            includeCreationTimestamps: false,
            gov,
            management,
            excludeHidden: true,
          });
          const seenDirs = new Set<string>();
          for (const tr of hydrated) {
            const dk = `${tr.sourceRootPath ?? ''}|${parentDirOf(tr.relativePath ?? '')}`;
            if (seenDirs.has(dk)) continue;
            seenDirs.add(dk);
            const folderArt = readAuthorizedFolderArtworkSync(
              input.datasetId,
              tr,
              input.includeBytes,
              options.resizeArtworkThumbnail,
              size,
            );
            if (folderArt && folderArt.meta.artworkId === targetArtworkId) {
              return folderArt;
            }
          }
        } finally {
          try { opened.db.close(); } catch { /* ignore */ }
        }
      }

      return { meta: missingMeta, bytes: null };
    },

    async readTrackLyrics(_datasetId, track, input) {
      const readPrivateLyrics =
        options.readPrivateLyrics ??
        ((trackUuid: string) => mediaMaterials.readGovernancePrivateLyrics(trackUuid));
      return readAuthorizedLocalTrackLyricsSync(track, {
        includeContent: input.includeContent,
        memberId: input.memberId,
        readPrivateLyrics,
      });
    },

    async searchLocalCatalogPage(datasetId, input): Promise<MobileOneLocalSearchPageResult> {
      const trimmed = input.query.trim();
      if (!trimmed) {
        return {
          totalTracks: 0,
          tracks: [],
          totalAlbums: 0,
          albums: [],
          totalArtists: 0,
          artists: [],
          indexCacheHit: false,
        };
      }
      const needle = trimmed.toLocaleLowerCase();
      const cacheKey = `${datasetId}|${input.catalogRevision}|${input.includeUnavailable ? '1' : '0'}|${needle}`;
      let index = getCachedSearchIndex(cacheKey);
      const indexCacheHit = index !== undefined;

      const needTracks = (input.types === 'all' || input.types === 'tracks') && input.trackLimit > 0;
      const needAlbums = (input.types === 'all' || input.types === 'albums') && input.albumLimit > 0;
      const needArtists = (input.types === 'all' || input.types === 'artists') && input.artistLimit > 0;

      // Fast path: cache hit with only artists requested (or empty track/album page) -> ZERO SQLite open!
      if (index) {
        const pageUuids = needTracks ? index.trackUuids.slice(input.trackOffset, input.trackOffset + input.trackLimit) : [];
        const pageAlbumRefs = needAlbums ? index.albums.slice(input.albumOffset, input.albumOffset + input.albumLimit) : [];
        if (pageUuids.length === 0 && pageAlbumRefs.length === 0) {
          return {
            totalTracks: index.trackUuids.length,
            tracks: [],
            totalAlbums: index.albums.length,
            albums: [],
            totalArtists: index.artists.length,
            artists: needArtists ? index.artists.slice(input.artistOffset, input.artistOffset + input.artistLimit) : [],
            indexCacheHit: true,
          };
        }
      }

      const compactIndex = !index ? await getOrBuildCompactCatalogIndex(datasetId) : null;
      const gov = compactIndex?.gov ?? getGovernanceVisibility();
      const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
      try {
        const management = compactIndex?.management ?? getManagementVisibilityInDb(opened, datasetId);
        const revInfo = compactIndex ? null : computeCatalogRevisionInDb(opened, gov, management);
        const effectiveCompact =
          compactIndex ??
          (revInfo && compactIndexCached?.key === `${datasetId}|${revInfo.cacheKey}` ? compactIndexCached.value : null);
        if (!index) {
          index = buildLocalSearchIndexInDb(opened, datasetId, trimmed, input.includeUnavailable, compactIndex!);
          putCachedSearchIndex(datasetId, input.catalogRevision, cacheKey, index);
        }

        let hydratedTracks: MobileOneCatalogTrackRecord[] = [];
        if (needTracks && input.trackOffset < index.trackUuids.length) {
          const pageUuids = index.trackUuids.slice(input.trackOffset, input.trackOffset + input.trackLimit);
          if (pageUuids.length > 0) {
            const rawRows: RawCatalogJoinRow[] = [];
            for (let i = 0; i < pageUuids.length; i += MAX_SQL_CHUNK) {
              const slice = pageUuids.slice(i, i + MAX_SQL_CHUNK);
              const placeholders = slice.map(() => '?').join(',');
              const chunk = opened.db
                .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
                .all(...slice) as unknown as RawCatalogJoinRow[];
              rawRows.push(...chunk);
            }
            const hydrated = hydrateCatalogRows(opened, rawRows, {
              datasetId,
              headerCache,
              headerPeekBudget: { remaining: Math.min(rawRows.length, MAX_DELTA_HEADER_PEEKS) },
              creationTimeCache,
              includeCreationTimestamps: false,
              gov,
              management,
              excludeHidden: true,
              compactIndex: effectiveCompact,
            });
            const byUuid = new Map(hydrated.map((tr) => [tr.localTrackUuid!, tr]));
            hydratedTracks = pageUuids
              .map((uuid) => byUuid.get(uuid))
              .filter((tr): tr is MobileOneCatalogTrackRecord => Boolean(tr));
          }
        }

        let hydratedAlbums: MobileOneLocalSearchAlbumHit[] = [];
        if (needAlbums && input.albumOffset < index.albums.length) {
          const pageRefs = index.albums.slice(input.albumOffset, input.albumOffset + input.albumLimit);
          if (pageRefs.length > 0) {
            hydratedAlbums = loadAlbumReleasesByRefsInDb(
              opened,
              datasetId,
              pageRefs,
              input.includeUnavailable,
              gov,
              management,
              effectiveCompact,
            );
          }
        }

        const slicedArtists = needArtists
          ? index.artists.slice(input.artistOffset, input.artistOffset + input.artistLimit)
          : [];

        return {
          totalTracks: index.trackUuids.length,
          tracks: hydratedTracks,
          totalAlbums: index.albums.length,
          albums: hydratedAlbums,
          totalArtists: index.artists.length,
          artists: slicedArtists,
          indexCacheHit,
        };
      } finally {
        try { opened.db.close(); } catch { /* ignore */ }
      }
    },

    async searchLocalCatalog(datasetId, input) {
      const trimmed = input.query.trim();
      if (!trimmed) return [];
      const limit = Math.max(1, input.limit);
      const compactIndex = await getOrBuildCompactCatalogIndex(datasetId);
      const opened = openReadonlyCatalogDbOrThrow(options.getDataDirectory());
      try {
        const index = buildLocalSearchIndexInDb(opened, datasetId, trimmed, input.includeUnavailable, compactIndex);
        const pageUuids = index.trackUuids.slice(0, limit);
        if (pageUuids.length === 0) return [];
        const rawRows: RawCatalogJoinRow[] = [];
        for (let i = 0; i < pageUuids.length; i += MAX_SQL_CHUNK) {
          const slice = pageUuids.slice(i, i + MAX_SQL_CHUNK);
          const placeholders = slice.map(() => '?').join(',');
          const chunk = opened.db
            .prepare(`${SELECT_TRACK_JOIN} WHERE t.id IN (${placeholders})`)
            .all(...slice) as unknown as RawCatalogJoinRow[];
          rawRows.push(...chunk);
        }
        const hydrated = hydrateCatalogRows(opened, rawRows, {
          datasetId,
          headerCache,
          headerPeekBudget: { remaining: Math.min(rawRows.length, MAX_DELTA_HEADER_PEEKS) },
          creationTimeCache,
          includeCreationTimestamps: false,
          gov: compactIndex.gov,
          management: compactIndex.management,
          excludeHidden: true,
          compactIndex,
        });
        const byUuid = new Map(hydrated.map((tr) => [tr.localTrackUuid!, tr]));
        return pageUuids
          .map((uuid) => byUuid.get(uuid))
          .filter((tr): tr is MobileOneCatalogTrackRecord => Boolean(tr));
      } finally {
        try { opened.db.close(); } catch { /* ignore */ }
      }
    },

    async getLoudness(track): Promise<MobileOneLoudnessLookupRecord> {
      const lookupId = track.localTrackUuid ?? track.trackId;
      const rawRel = typeof track.relativePath === 'string' ? track.relativePath.trim() : '';
      const relativePath = rawRel.length > 0 && rawRel.length <= 1024 ? rawRel : undefined;
      try {
        const res = await options.getTrackLoudness(lookupId, relativePath);
        if (!res) return { found: false };
        return {
          found: res.found,
          ...(res.integratedLufs !== undefined ? { integratedLufs: res.integratedLufs } : {}),
          ...(res.truePeakDbtp !== undefined ? { truePeakDbtp: res.truePeakDbtp } : {}),
          ...(res.albumIntegratedLufs !== undefined ? { albumIntegratedLufs: res.albumIntegratedLufs } : {}),
          ...(res.albumTruePeakDbtp !== undefined ? { albumTruePeakDbtp: res.albumTruePeakDbtp } : {}),
        };
      } catch {
        return { found: false };
      }
    },

    async listMemberHearts(): Promise<MousaHeartPlaylistEntry[]> {
      return listAllHearts();
    },

    async setMemberHeart(input): Promise<{
      recordingId: string;
      liked: boolean;
      replayed: boolean;
      applied: boolean;
      supersededByNewer: boolean;
      candidates: MobileOneCatalogTrackRecord[];
    }> {
      const effectiveRecId = input.recordingId ?? input.track?.recordingId ?? undefined;
      let existingEntry: MousaHeartPlaylistEntry | undefined;
      if (!input.track && effectiveRecId) {
        const all = await listAllHearts();
        existingEntry = all.find((entry) => entry.recording.recordingId === effectiveRecId);
      }
      const fallbackSource = existingEntry?.sources[0];
      const req: MousaHeartToggleRequest = {
        liked: input.liked,
        idempotencyKey: input.idempotencyKey,
        ...(effectiveRecId ? { recordingId: effectiveRecId } : {}),
        sourceKind: input.track
          ? (input.track.source === 'local' ? 'local' : 'netease')
          : (fallbackSource?.sourceKind ?? 'mobile'),
        sourceEntityId: input.track
          ? (input.track.localTrackUuid ?? input.track.sourceItemId)
          : (fallbackSource?.sourceEntityId ?? effectiveRecId ?? 'unknown'),
        title: input.track?.title ?? existingEntry?.recording.title ?? effectiveRecId ?? 'Unknown',
        artists: input.track ? [...input.track.artists] : [...(existingEntry?.recording.artists ?? [])],
        ...(input.track?.album
          ? { album: input.track.album }
          : existingEntry?.recording.album
            ? { album: existingEntry.recording.album }
            : {}),
        ...(input.track && input.track.durationMs !== null
          ? { durationMs: input.track.durationMs }
          : existingEntry?.recording.durationMs !== undefined
            ? { durationMs: existingEntry.recording.durationMs }
            : {}),
        ...(input.clearAllSources ? { clearAllSources: true } : {}),
      };
      const result = await options.toggleHeart(req);
      const effectiveDatasetId = input.datasetId ?? input.track?.datasetId;
      let candidates: MobileOneCatalogTrackRecord[] = [];
      if (effectiveDatasetId) {
        try {
          const map = await resolveTracksByRecordingIds(effectiveDatasetId, [result.recordingId]);
          candidates = [...(map.get(result.recordingId) ?? [])];
        } catch {
          candidates = [];
        }
      }
      if (input.track) {
        const hasInput = candidates.some(
          (c) =>
            c.trackId === input.track!.trackId ||
            (c.localTrackUuid !== null && c.localTrackUuid === input.track!.localTrackUuid),
        );
        if (!hasInput) {
          candidates.unshift(
            input.track.recordingId === result.recordingId
              ? input.track
              : { ...input.track, recordingId: result.recordingId },
          );
        }
      }
      return {
        recordingId: result.recordingId,
        liked: result.aggregatedLiked,
        replayed: false,
        applied: true,
        supersededByNewer: false,
        candidates,
      };
    },
  };
}

/**
 * Strictly read-only local artwork resolver for Mousa One cover designs (`aw:<datasetId>:<selectionId>:<revision>`).
 * Reads real verified JPEG/PNG bytes from `local_artwork_selections` in `collection.v1.sqlite` (<= 512 KiB).
 */
export function createDesktopOneCoverArtworkResolver(
  getDataDirectory: () => string | null,
): (input: { datasetId: string; memberId: string; artworkId: string; albumId?: string | null }) => Promise<{
  contentType: 'image/png' | 'image/jpeg';
  bytes: Uint8Array;
  sha256: string;
} | null> {
  return async (input) => {
    const parts = input.artworkId.split(':');
    if (parts.length !== 4 || parts[0] !== 'aw' || parts[1] !== input.datasetId) return null;
    const selectionId = parts[2]!;
    const selectionRevision = parts[3]!;
    const dataDir = getDataDirectory();
    if (!dataDir) return null;
    const dbPath = findActiveCollectionDatabaseFile(dataDir);
    if (!dbPath || !existsSync(dbPath)) return null;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 300;');
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name?: string }>;
      const tables = new Set(tableRows.map((r) => String(r.name ?? '')));
      if (!tables.has('local_artwork_selections')) return null;

      // Validate committed `local-library-management-v1` projection (fails closed on corrupt ledger!)
      let disabledRootIds: ReadonlySet<string> = EMPTY_STRING_SET;
      if (tables.has('local_catalog_ledger')) {
        const dbStatKey = computeSqliteFileStatKey(dbPath);
        const replayed = replayLibraryManagementInDb(db, dbPath, dbStatKey, null);
        disabledRootIds = extractDatasetManagementVisibility(replayed.projectionsByDataset, input.datasetId).disabledRootIds;
      }

      const row = db
        .prepare("SELECT * FROM local_artwork_selections WHERE json_extract(data, '$.id') = ?")
        .get(selectionId) as { edition_id?: string | null; data?: string } | undefined;
      if (!row || typeof row.data !== 'string') return null;

      // Reject artwork whose edition is bound exclusively to disabled/non-library/unauthorized roots!
      const parsedPreview = JSON.parse(row.data) as {
        editionId?: string;
        revision?: string;
        candidate?: { display?: { dataUrl?: string; bytes?: number; sha256?: string } };
      };
      const linkedEditionId =
        typeof row.edition_id === 'string' && row.edition_id.trim().length > 0
          ? row.edition_id.trim()
          : typeof parsedPreview.editionId === 'string' && parsedPreview.editionId.trim().length > 0
            ? parsedPreview.editionId.trim()
            : null;
      if (
        linkedEditionId &&
        tables.has('local_catalog_edition_tracks') &&
        tables.has('local_catalog_tracks') &&
        tables.has('local_catalog_assets') &&
        tables.has('local_catalog_roots') &&
        tables.has('source_roots')
      ) {
        const linkedRows = db
          .prepare(
            `SELECT a.root_id AS root_id, a.data AS asset_data, r.data AS catalog_root_data, sr.data AS source_root_data
             FROM local_catalog_edition_tracks et
             JOIN local_catalog_tracks t ON t.id = et.track_id
             JOIN local_catalog_assets a ON a.id = t.asset_id
             LEFT JOIN local_catalog_roots r ON r.id = a.root_id
             LEFT JOIN source_roots sr ON sr.id = COALESCE(r.source_root_id, a.source_root_id)
             WHERE et.edition_id = ? AND json_extract(et.data, '$.active') = 1`,
          )
          .all(linkedEditionId) as Array<{
          root_id: string;
          asset_data: string;
          catalog_root_data: string | null;
          source_root_data: string | null;
        }>;
        if (linkedRows.length > 0) {
          let hasActiveVisibleMember = false;
          for (const lr of linkedRows) {
            if (disabledRootIds.has(lr.root_id)) continue;
            try {
              const assetObj = JSON.parse(lr.asset_data) as {
                status?: string;
                rootRevision?: string;
                libraryRootId?: string;
                sourceRootId?: string;
              };
              const catRootObj = lr.catalog_root_data
                ? (JSON.parse(lr.catalog_root_data) as { role?: string; revision?: string; sourceRootId?: string })
                : null;
              const srcRootObj = lr.source_root_data
                ? (JSON.parse(lr.source_root_data) as { authorized?: boolean; path?: string; rootPath?: string; directory?: string })
                : null;
              const vis = evaluateTrackVisibility({
                trackId: '',
                rootId: lr.root_id,
                assetObj,
                catalogRootObj: catRootObj,
                sourceRootObj: srcRootObj,
                parsedSeg: { isCueSegment: false, valid: true, cueRange: null, durationMs: null },
                alwaysHiddenTrackIds: EMPTY_STRING_SET,
                disabledRootIds,
              });
              if (!vis.hiddenFromCatalog && vis.rootAuthorized) {
                hasActiveVisibleMember = true;
                break;
              }
            } catch {
              // ignore malformed link
            }
          }
          if (!hasActiveVisibleMember) return null;
        }
      }

      const parsed = parsedPreview;
      if (parsed.revision !== selectionRevision) return null;
      const dataUrl = parsed.candidate?.display?.dataUrl;
      if (typeof dataUrl !== 'string') return null;
      const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl.trim());
      if (!m) return null;
      const contentType = m[1] as 'image/png' | 'image/jpeg';
      const bytes = Buffer.from(m[2]!, 'base64');
      if (bytes.byteLength === 0 || bytes.byteLength > 512 * 1024) return null;
      const isPng = bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      const isJpeg = bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      if (contentType === 'image/png' ? !isPng : !isJpeg) return null;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (parsed.candidate?.display?.sha256 && parsed.candidate.display.sha256 !== sha256) return null;
      return { contentType, bytes: new Uint8Array(bytes), sha256 };
    } catch (err) {
      if (err instanceof MobileOneCatalogUnavailableError) throw err;
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  };
}
