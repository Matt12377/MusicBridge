import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MobileOneArtworkMeta, MobileOneLyricsLine } from '@music-bridge/contracts';
import type { MobileOneCatalogTrackRecord, MobileOneResolvedArtworkAsset } from './mobile-one-backend.js';

export type ArtworkThumbSize = 96 | 160 | 256 | 512;
export type ResizeArtworkThumbnailFn = (
  bytes: Uint8Array,
  maxPx: ArtworkThumbSize,
) => { contentType: 'image/jpeg' | 'image/png'; bytes: Uint8Array } | null;

const MAX_THUMB_BYTES = 512 * 1024; // 524,288 bytes (strict One AlbumImage.kt cap)
const MIN_IMAGE_BYTES = 8; // strict One AlbumImage.kt lower bound
const MAX_OVERRIDE_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_THUMB_CACHE_ENTRIES = 256;
const MAX_LYRICS_CACHE_ENTRIES = 512;
const MAX_EMBEDDED_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_FLAC_BLOCKS = 128;
const MAX_EMBEDDED_TEXT_BYTES = 256 * 1024;
const MAX_SYLT_TIME_MS = 24 * 60 * 60 * 1000;
const MAX_SYLT_LINES = 2000;

export function detectStrictImageContentType(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (bytes.byteLength < MIN_IMAGE_BYTES) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  return null;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256Json(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function computeSqliteStatKey(dbPath: string): string {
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

function parentDirOf(relPath: string | null | undefined): string {
  if (!relPath) return '';
  const norm = relPath.replace(/\\/gu, '/');
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx) : '';
}

function albumDirOf(dir: string): string {
  if (!dir) return '';
  const segs = dir.split('/').filter(Boolean);
  if (segs.length >= 2) {
    const last = segs[segs.length - 1]!;
    if (/^(?:cd|disc|disk|side)\s*\d+$/iu.test(last.trim())) {
      return segs.slice(0, -1).join('/');
    }
  }
  return dir;
}

function candidateDirsForRelativePath(relPath: string | null | undefined): string[] {
  const dir = parentDirOf(relPath);
  if (!dir) return [''];
  const albumDir = albumDirOf(dir);
  const out: string[] = [];
  const pushUnique = (v: string) => {
    if (!out.includes(v)) out.push(v);
    const nfc = v.normalize('NFC');
    if (nfc !== v && !out.includes(nfc)) out.push(nfc);
  };
  pushUnique(dir);
  if (albumDir !== dir) pushUnique(albumDir);
  return out;
}

function finalizeArtworkBytes(
  rawBytes: Uint8Array,
  size: ArtworkThumbSize,
  resizeThumbnail?: ResizeArtworkThumbnailFn,
): { bytes: Uint8Array; contentType: 'image/jpeg' | 'image/png'; sha256: string } | null {
  const rawType = detectStrictImageContentType(rawBytes);
  if (!rawType) return null;

  let finalBytes: Uint8Array = rawBytes;
  let contentType: 'image/jpeg' | 'image/png' = rawType;

  if (resizeThumbnail) {
    try {
      const resized = resizeThumbnail(rawBytes, size);
      if (resized && resized.bytes.byteLength >= MIN_IMAGE_BYTES && resized.bytes.byteLength <= MAX_THUMB_BYTES) {
        const verifiedType = detectStrictImageContentType(resized.bytes);
        if (verifiedType && verifiedType === resized.contentType) {
          finalBytes = resized.bytes;
          contentType = verifiedType;
        }
      }
    } catch {
      // fall back to verified original bytes if within thumbnail size cap
    }
  }

  if (finalBytes.byteLength < MIN_IMAGE_BYTES || finalBytes.byteLength > MAX_THUMB_BYTES) {
    return null;
  }
  const finalType = detectStrictImageContentType(finalBytes);
  if (!finalType) return null;
  contentType = finalType;

  return {
    bytes: finalBytes,
    contentType,
    sha256: sha256Hex(finalBytes),
  };
}

// ============================================================================
// 1. Governance artwork_overrides + album-artwork-resources.sqlite + lyrics_overrides
// ============================================================================

export interface GovernanceArtworkOverrideEntry {
  readonly albumKey: string;
  readonly rootId: string;
  readonly relativeDir: string;
  readonly filePath: string;
  readonly updatedAt: number;
  readonly artworkId: string;
}

interface GovernanceArtworkOverrideIndex {
  readonly dbPath: string;
  readonly statKey: string;
  readonly datasetId: string;
  readonly byRootDir: Map<string, GovernanceArtworkOverrideEntry>;
  readonly byRootAlbumKey: Map<string, GovernanceArtworkOverrideEntry>;
  readonly byArtworkId: Map<string, GovernanceArtworkOverrideEntry>;
}

export interface AlbumArtworkBindingEntry {
  readonly rootId: string;
  readonly albumKey: string;
  readonly editionId: string | null;
  readonly representativeTrackId: string | null;
  readonly contentHash: string;
  readonly revision: number;
  readonly ownership: 'local_embedded' | 'local_folder' | 'local_library_selection';
}

interface AlbumArtworkResourceIndex {
  readonly dbPath: string;
  readonly statKey: string;
  readonly datasetId: string;
  readonly byTrackId: Map<string, AlbumArtworkBindingEntry>;
  readonly byEditionId: Map<string, AlbumArtworkBindingEntry>;
  readonly byRootDir: Map<string, AlbumArtworkBindingEntry>;
  readonly byRootAlbumKey: Map<string, AlbumArtworkBindingEntry>;
  readonly byContentHash: Map<string, AlbumArtworkBindingEntry[]>;
}

interface CachedThumbEntry {
  readonly bytes: Uint8Array;
  readonly contentType: 'image/jpeg' | 'image/png';
  readonly sha256: string;
}

export interface OneMediaMaterialsReader {
  /**
   * Checks whether `library-governance.v1.sqlite` has an `artwork_overrides` entry covering the
   * given local `(rootId, relativePath)` so callers know whether an override supersedes
   * `local_artwork_selections`.
   */
  hasArtworkOverrideForTrack(
    datasetId: string,
    rootId: string | null | undefined,
    relativePath: string | null | undefined,
  ): boolean;

  /**
   * Resolves artwork from `library-governance.v1.sqlite` (`artwork_overrides`).
   * Enforces active authorized root membership (`isRootPermitted`) before reading bytes.
   */
  resolveGovernanceOverrideArtwork(input: {
    datasetId: string;
    artworkId?: string | null;
    track?: MobileOneCatalogTrackRecord | null;
    includeBytes: boolean;
    size: ArtworkThumbSize;
    isRootPermitted: (rootId: string) => boolean;
    resizeThumbnail?: ResizeArtworkThumbnailFn;
  }): MobileOneResolvedArtworkAsset | null;

  /**
   * Resolves artwork from `collection.v1.sqlite.album-artwork-resources.sqlite`
   * (`local_album_artwork_bindings` + `local_album_artwork_resources`).
   * Enforces active authorized root membership (`isRootPermitted`) before reading BLOB bytes.
   */
  resolveAlbumResourceArtwork(input: {
    datasetId: string;
    artworkId?: string | null;
    track?: MobileOneCatalogTrackRecord | null;
    includeBytes: boolean;
    size: ArtworkThumbSize;
    isRootPermitted: (rootId: string) => boolean;
    resizeThumbnail?: ResizeArtworkThumbnailFn;
  }): MobileOneResolvedArtworkAsset | null;

  /**
   * Reads curated local lyrics from `library-governance.v1.sqlite` (`lyrics_overrides` +
   * optional `manual_decisions` confirmed flag) for an authorized local track UUID.
   */
  readGovernancePrivateLyrics(trackUuid: string): { text: string; confirmed: boolean } | null;
}

function classifyBindingOwnership(evidenceRaw: string): {
  ownership: 'local_embedded' | 'local_folder' | 'local_library_selection';
  dirs: string[];
} {
  let hasIndependent = false;
  let hasEmbedded = false;
  const rels: string[] = [];
  try {
    const ev = JSON.parse(evidenceRaw) as {
      independent?: Array<{ relative?: unknown }>;
      embedded?: { relative?: unknown } | null;
    };
    if (Array.isArray(ev.independent) && ev.independent.length > 0) {
      hasIndependent = true;
      for (const item of ev.independent) {
        if (typeof item?.relative === 'string' && item.relative.length > 0) {
          rels.push(item.relative);
        }
      }
    }
    if (ev.embedded && typeof ev.embedded === 'object') {
      hasEmbedded = true;
      if (typeof ev.embedded.relative === 'string' && ev.embedded.relative.length > 0) {
        rels.push(ev.embedded.relative);
      }
    }
  } catch {
    // ignore malformed evidence JSON
  }

  const dirs: string[] = [];
  for (const rel of rels) {
    for (const d of candidateDirsForRelativePath(rel)) {
      if (!dirs.includes(d)) dirs.push(d);
    }
  }

  const ownership: 'local_embedded' | 'local_folder' | 'local_library_selection' =
    hasIndependent && !hasEmbedded
      ? 'local_folder'
      : hasEmbedded && !hasIndependent
        ? 'local_embedded'
        : 'local_library_selection';
  return { ownership, dirs };
}

function resolveCollectionArtworkResourcesDbPath(dataDirectory: string): string | null {
  const canonical = path.join(dataDirectory, 'collection.v1.sqlite.album-artwork-resources.sqlite');
  if (existsSync(canonical)) return canonical;
  const legacy = path.join(dataDirectory, 'collection.sqlite.album-artwork-resources.sqlite');
  if (existsSync(legacy)) return legacy;
  return null;
}

export function createOneMediaMaterialsReader(
  getDataDirectory: () => string | null,
): OneMediaMaterialsReader {
  let overrideIndexCache: GovernanceArtworkOverrideIndex | null = null;
  let resourceIndexCache: AlbumArtworkResourceIndex | null = null;
  const thumbLru = new Map<string, CachedThumbEntry>();

  let lyricsCacheStatKey: string | null = null;
  let lyricsCacheDbPath: string | null = null;
  const lyricsLru = new Map<string, { text: string; confirmed: boolean } | null>();

  function getCachedThumb(key: string): CachedThumbEntry | undefined {
    const hit = thumbLru.get(key);
    if (hit !== undefined) {
      thumbLru.delete(key);
      thumbLru.set(key, hit);
    }
    return hit;
  }

  function putCachedThumb(key: string, entry: CachedThumbEntry): void {
    if (thumbLru.has(key)) thumbLru.delete(key);
    else if (thumbLru.size >= MAX_THUMB_CACHE_ENTRIES) {
      const oldest = thumbLru.keys().next().value;
      if (oldest !== undefined) thumbLru.delete(oldest);
    }
    thumbLru.set(key, entry);
  }

  function loadGovernanceOverrideIndex(datasetId: string): GovernanceArtworkOverrideIndex | null {
    const dataDir = getDataDirectory();
    if (!dataDir) return null;
    const govDbPath = path.join(dataDir, 'library-governance.v1.sqlite');
    const statKey = computeSqliteStatKey(govDbPath);
    if (statKey === 'missing') {
      overrideIndexCache = null;
      return null;
    }
    if (
      overrideIndexCache &&
      overrideIndexCache.dbPath === govDbPath &&
      overrideIndexCache.statKey === statKey &&
      overrideIndexCache.datasetId === datasetId
    ) {
      return overrideIndexCache;
    }

    const byRootDir = new Map<string, GovernanceArtworkOverrideEntry>();
    const byRootAlbumKey = new Map<string, GovernanceArtworkOverrideEntry>();
    const byArtworkId = new Map<string, GovernanceArtworkOverrideEntry>();

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(govDbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
      const hasTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artwork_overrides'")
        .get();
      if (hasTable) {
        const rows = db
          .prepare(
            'SELECT album_key, root_id, relative_dir, file_path, updated_at FROM artwork_overrides',
          )
          .all() as Array<{
          album_key?: unknown;
          root_id?: unknown;
          relative_dir?: unknown;
          file_path?: unknown;
          updated_at?: unknown;
        }>;
        for (const row of rows) {
          if (
            typeof row.album_key !== 'string' ||
            !row.album_key ||
            typeof row.root_id !== 'string' ||
            !row.root_id ||
            typeof row.file_path !== 'string' ||
            !row.file_path
          ) {
            continue;
          }
          const relativeDir = typeof row.relative_dir === 'string' ? row.relative_dir.replace(/\\/gu, '/') : '';
          const updatedAt = typeof row.updated_at === 'number' && Number.isFinite(row.updated_at) ? row.updated_at : 0;
          const artworkId = `awg:${datasetId}:${sha256Json([row.root_id, row.album_key, relativeDir]).slice(0, 24)}`;
          const entry: GovernanceArtworkOverrideEntry = {
            albumKey: row.album_key,
            rootId: row.root_id,
            relativeDir,
            filePath: row.file_path,
            updatedAt,
            artworkId,
          };
          byArtworkId.set(artworkId, entry);
          byRootAlbumKey.set(`${row.root_id}\0${row.album_key}`, entry);
          byRootDir.set(`${row.root_id}\0${relativeDir}`, entry);
          const nfcDir = relativeDir.normalize('NFC');
          if (nfcDir !== relativeDir) {
            byRootDir.set(`${row.root_id}\0${nfcDir}`, entry);
          }
          const albDir = albumDirOf(relativeDir);
          if (albDir !== relativeDir && !byRootDir.has(`${row.root_id}\0${albDir}`)) {
            byRootDir.set(`${row.root_id}\0${albDir}`, entry);
            const nfcAlb = albDir.normalize('NFC');
            if (nfcAlb !== albDir && !byRootDir.has(`${row.root_id}\0${nfcAlb}`)) {
              byRootDir.set(`${row.root_id}\0${nfcAlb}`, entry);
            }
          }
        }
      }
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }

    overrideIndexCache = {
      dbPath: govDbPath,
      statKey,
      datasetId,
      byRootDir,
      byRootAlbumKey,
      byArtworkId,
    };
    return overrideIndexCache;
  }

  function loadAlbumResourceIndex(datasetId: string): AlbumArtworkResourceIndex | null {
    const dataDir = getDataDirectory();
    if (!dataDir) return null;
    const resDbPath = resolveCollectionArtworkResourcesDbPath(dataDir);
    if (!resDbPath) {
      resourceIndexCache = null;
      return null;
    }
    const statKey = computeSqliteStatKey(resDbPath);
    if (statKey === 'missing') {
      resourceIndexCache = null;
      return null;
    }
    if (
      resourceIndexCache &&
      resourceIndexCache.dbPath === resDbPath &&
      resourceIndexCache.statKey === statKey &&
      resourceIndexCache.datasetId === datasetId
    ) {
      return resourceIndexCache;
    }

    const byTrackId = new Map<string, AlbumArtworkBindingEntry>();
    const byEditionId = new Map<string, AlbumArtworkBindingEntry>();
    const byRootDir = new Map<string, AlbumArtworkBindingEntry>();
    const byRootAlbumKey = new Map<string, AlbumArtworkBindingEntry>();
    const byContentHash = new Map<string, AlbumArtworkBindingEntry[]>();

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(resDbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
      const hasTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_album_artwork_bindings'")
        .get();
      if (hasTable) {
        const rows = db
          .prepare(
            `SELECT root_id, album_key, edition_id, representative_track_id, content_hash, evidence, revision
             FROM local_album_artwork_bindings
             WHERE dataset_id = ? AND content_hash IS NOT NULL`,
          )
          .all(datasetId) as Array<{
          root_id?: unknown;
          album_key?: unknown;
          edition_id?: unknown;
          representative_track_id?: unknown;
          content_hash?: unknown;
          evidence?: unknown;
          revision?: unknown;
        }>;
        for (const row of rows) {
          if (
            typeof row.root_id !== 'string' ||
            !row.root_id ||
            typeof row.album_key !== 'string' ||
            !row.album_key ||
            typeof row.content_hash !== 'string' ||
            !/^[0-9a-f]{64}$/iu.test(row.content_hash)
          ) {
            continue;
          }
          const contentHash = row.content_hash.toLowerCase();
          const revision =
            typeof row.revision === 'number' && Number.isSafeInteger(row.revision) && row.revision > 0
              ? row.revision
              : 1;
          const editionId = typeof row.edition_id === 'string' && row.edition_id ? row.edition_id : null;
          const representativeTrackId =
            typeof row.representative_track_id === 'string' && row.representative_track_id
              ? row.representative_track_id
              : null;
          const { ownership, dirs } = classifyBindingOwnership(typeof row.evidence === 'string' ? row.evidence : '{}');

          const entry: AlbumArtworkBindingEntry = {
            rootId: row.root_id,
            albumKey: row.album_key,
            editionId,
            representativeTrackId,
            contentHash,
            revision,
            ownership,
          };

          if (representativeTrackId) {
            byTrackId.set(representativeTrackId, entry);
          }
          if (editionId) {
            byEditionId.set(editionId, entry);
          }
          byRootAlbumKey.set(`${row.root_id}\0${row.album_key}`, entry);
          for (const d of dirs) {
            const key = `${row.root_id}\0${d}`;
            if (!byRootDir.has(key)) {
              byRootDir.set(key, entry);
            }
          }
          const list = byContentHash.get(contentHash);
          if (list) list.push(entry);
          else byContentHash.set(contentHash, [entry]);
        }
      }
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }

    resourceIndexCache = {
      dbPath: resDbPath,
      statKey,
      datasetId,
      byTrackId,
      byEditionId,
      byRootDir,
      byRootAlbumKey,
      byContentHash,
    };
    return resourceIndexCache;
  }

  function readResourceBlobSync(resDbPath: string, contentHash: string): Uint8Array | null {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(resDbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
      const row = db
        .prepare('SELECT jpeg FROM local_album_artwork_resources WHERE content_hash = ?')
        .get(contentHash) as { jpeg?: unknown } | undefined;
      if (!row?.jpeg) return null;
      if (row.jpeg instanceof Uint8Array) {
        return row.jpeg.byteLength >= MIN_IMAGE_BYTES ? row.jpeg : null;
      }
      if (Buffer.isBuffer(row.jpeg)) {
        return row.jpeg.byteLength >= MIN_IMAGE_BYTES ? new Uint8Array(row.jpeg) : null;
      }
      return null;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  function findGovernanceOverrideForTrack(
    index: GovernanceArtworkOverrideIndex,
    rootId: string | null | undefined,
    relativePath: string | null | undefined,
  ): GovernanceArtworkOverrideEntry | null {
    if (!rootId || !relativePath) return null;
    for (const dir of candidateDirsForRelativePath(relativePath)) {
      const hit = index.byRootDir.get(`${rootId}\0${dir}`);
      if (hit) return hit;
    }
    return null;
  }

  return {
    hasArtworkOverrideForTrack(datasetId, rootId, relativePath) {
      const index = loadGovernanceOverrideIndex(datasetId);
      if (!index) return false;
      return findGovernanceOverrideForTrack(index, rootId, relativePath) !== null;
    },

    resolveGovernanceOverrideArtwork(input) {
      const index = loadGovernanceOverrideIndex(input.datasetId);
      if (!index || index.byArtworkId.size === 0) return null;

      let entry: GovernanceArtworkOverrideEntry | null = null;
      if (input.artworkId && input.artworkId.startsWith(`awg:${input.datasetId}:`)) {
        const byId = index.byArtworkId.get(input.artworkId) ?? null;
        if (byId) {
          if (input.track && input.track.source === 'local') {
            const trackMatch = findGovernanceOverrideForTrack(
              index,
              input.track.sourceRootId,
              input.track.relativePath,
            );
            if (!trackMatch || trackMatch.artworkId !== byId.artworkId) {
              return null;
            }
          }
          entry = byId;
        }
      } else if (!input.artworkId && input.track && input.track.source === 'local') {
        entry = findGovernanceOverrideForTrack(index, input.track.sourceRootId, input.track.relativePath);
      }

      if (!entry) return null;
      if (!input.isRootPermitted(entry.rootId)) {
        return {
          meta: {
            artworkId: null,
            revision: null,
            sha256: null,
            contentType: null,
            byteLength: null,
            ownership: 'none',
            status: 'unauthorized',
            rightsState: 'root_unauthorized',
            cacheableOffline: false,
          },
          bytes: null,
        };
      }

      let fileStat: ReturnType<typeof lstatSync>;
      try {
        fileStat = lstatSync(entry.filePath);
      } catch {
        return null;
      }
      if (
        fileStat.isSymbolicLink() ||
        !fileStat.isFile() ||
        fileStat.size < MIN_IMAGE_BYTES ||
        fileStat.size > MAX_OVERRIDE_SOURCE_BYTES
      ) {
        return null;
      }

      const thumbCacheKey = `awg|${entry.artworkId}|${fileStat.mtimeMs}|${fileStat.size}|${input.size}|${input.resizeThumbnail ? 'r' : 'raw'}`;
      let finalized = getCachedThumb(thumbCacheKey);
      if (!finalized) {
        let rawBytes: Uint8Array;
        try {
          rawBytes = new Uint8Array(readFileSync(entry.filePath));
        } catch {
          return null;
        }
        const computed = finalizeArtworkBytes(rawBytes, input.size, input.resizeThumbnail);
        if (!computed) return null;
        putCachedThumb(thumbCacheKey, computed);
        finalized = computed;
      }

      const meta: MobileOneArtworkMeta = {
        artworkId: entry.artworkId,
        revision: `ag:${finalized.sha256.slice(0, 16)}`,
        sha256: finalized.sha256,
        contentType: finalized.contentType,
        byteLength: finalized.bytes.byteLength,
        ownership: 'local_library_selection',
        status: 'available',
        rightsState: 'authorized_local',
        cacheableOffline: true,
      };
      return { meta, bytes: input.includeBytes ? finalized.bytes : null };
    },

    resolveAlbumResourceArtwork(input) {
      const index = loadAlbumResourceIndex(input.datasetId);
      if (!index || index.byContentHash.size === 0) return null;

      let binding: AlbumArtworkBindingEntry | null = null;
      const prefix = `awr:${input.datasetId}:`;
      const findBindingForTrack = (tr: MobileOneCatalogTrackRecord): AlbumArtworkBindingEntry | null => {
        if (tr.localTrackUuid) {
          const hit = index.byTrackId.get(tr.localTrackUuid) ?? null;
          if (hit && (!tr.sourceRootId || hit.rootId === tr.sourceRootId)) {
            return hit;
          }
        }
        if (tr.editionId) {
          const hit = index.byEditionId.get(tr.editionId) ?? null;
          if (hit && (!tr.sourceRootId || hit.rootId === tr.sourceRootId)) {
            return hit;
          }
        }
        if (tr.sourceRootId && tr.relativePath) {
          for (const dir of candidateDirsForRelativePath(tr.relativePath)) {
            const hit = index.byRootDir.get(`${tr.sourceRootId}\0${dir}`) ?? null;
            if (hit) return hit;
          }
        }
        return null;
      };

      if (input.artworkId && input.artworkId.startsWith(prefix)) {
        const reqHash = input.artworkId.slice(prefix.length).toLowerCase();
        if (!/^[0-9a-f]{64}$/u.test(reqHash)) return null;
        const candidates = index.byContentHash.get(reqHash) ?? [];
        if (candidates.length === 0) return null;
        if (input.track && input.track.source === 'local') {
          const trackBinding = findBindingForTrack(input.track);
          if (!trackBinding || trackBinding.contentHash !== reqHash) {
            return null;
          }
          if (!input.isRootPermitted(trackBinding.rootId)) {
            return {
              meta: {
                artworkId: null,
                revision: null,
                sha256: null,
                contentType: null,
                byteLength: null,
                ownership: 'none',
                status: 'unauthorized',
                rightsState: 'root_unauthorized',
                cacheableOffline: false,
              },
              bytes: null,
            };
          }
          binding = trackBinding;
        } else {
          const permitted = candidates.find((c) => input.isRootPermitted(c.rootId)) ?? null;
          if (!permitted) {
            return {
              meta: {
                artworkId: null,
                revision: null,
                sha256: null,
                contentType: null,
                byteLength: null,
                ownership: 'none',
                status: 'unauthorized',
                rightsState: 'root_unauthorized',
                cacheableOffline: false,
              },
              bytes: null,
            };
          }
          binding = permitted;
        }
      } else if (!input.artworkId && input.track && input.track.source === 'local') {
        binding = findBindingForTrack(input.track);
      }

      if (!binding) return null;
      if (!input.isRootPermitted(binding.rootId)) {
        return {
          meta: {
            artworkId: null,
            revision: null,
            sha256: null,
            contentType: null,
            byteLength: null,
            ownership: 'none',
            status: 'unauthorized',
            rightsState: 'root_unauthorized',
            cacheableOffline: false,
          },
          bytes: null,
        };
      }

      const artworkId = `${prefix}${binding.contentHash}`;
      const thumbCacheKey = `awr|${binding.contentHash}|${input.size}|${input.resizeThumbnail ? 'r' : 'raw'}`;
      let finalized = getCachedThumb(thumbCacheKey);
      if (!finalized) {
        const rawBytes = readResourceBlobSync(index.dbPath, binding.contentHash);
        if (!rawBytes) return null;
        const computed = finalizeArtworkBytes(rawBytes, input.size, input.resizeThumbnail);
        if (!computed) return null;
        putCachedThumb(thumbCacheKey, computed);
        finalized = computed;
      }

      const meta: MobileOneArtworkMeta = {
        artworkId,
        revision: `ar:${binding.revision}:${finalized.sha256.slice(0, 16)}`,
        sha256: finalized.sha256,
        contentType: finalized.contentType,
        byteLength: finalized.bytes.byteLength,
        ownership: binding.ownership,
        status: 'available',
        rightsState: 'authorized_local',
        cacheableOffline: true,
      };
      return { meta, bytes: input.includeBytes ? finalized.bytes : null };
    },

    readGovernancePrivateLyrics(trackUuid) {
      if (!trackUuid || typeof trackUuid !== 'string') return null;
      const dataDir = getDataDirectory();
      if (!dataDir) return null;
      const govDbPath = path.join(dataDir, 'library-governance.v1.sqlite');
      const statKey = computeSqliteStatKey(govDbPath);
      if (statKey === 'missing') {
        lyricsCacheStatKey = null;
        lyricsCacheDbPath = null;
        lyricsLru.clear();
        return null;
      }
      if (lyricsCacheDbPath !== govDbPath || lyricsCacheStatKey !== statKey) {
        lyricsCacheDbPath = govDbPath;
        lyricsCacheStatKey = statKey;
        lyricsLru.clear();
      }
      const cached = lyricsLru.get(trackUuid);
      if (cached !== undefined) {
        lyricsLru.delete(trackUuid);
        lyricsLru.set(trackUuid, cached);
        return cached;
      }

      let result: { text: string; confirmed: boolean } | null = null;
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(govDbPath, { readOnly: true });
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
        const hasLyricsTable = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lyrics_overrides'")
          .get();
        if (hasLyricsTable) {
          const row = db
            .prepare('SELECT lrc_text FROM lyrics_overrides WHERE track_id = ?')
            .get(trackUuid) as { lrc_text?: unknown } | undefined;
          if (typeof row?.lrc_text === 'string' && row.lrc_text.trim().length > 0) {
            let confirmed = false;
            const hasManualTable = db
              .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='manual_decisions'")
              .get();
            if (hasManualTable) {
              const dec = db
                .prepare("SELECT 1 FROM manual_decisions WHERE kind = 'lyrics' AND target = ?")
                .get(trackUuid);
              confirmed = Boolean(dec);
            }
            result = { text: row.lrc_text, confirmed };
          }
        }
      } catch {
        return null;
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }

      if (lyricsLru.size >= MAX_LYRICS_CACHE_ENTRIES) {
        const oldest = lyricsLru.keys().next().value;
        if (oldest !== undefined) lyricsLru.delete(oldest);
      }
      lyricsLru.set(trackUuid, result);
      return result;
    },
  };
}

// ============================================================================
// 2. Bounded Read-Only Embedded Audio Lyrics Extraction (FLAC / ID3v2 / WAV / AIFF / MP4)
// ============================================================================

export interface ExtractedEmbeddedLyrics {
  readonly rawText: string;
}

function readSliceSync(fd: number, offset: number, length: number, fileSize: number): Buffer | null {
  if (offset < 0 || length <= 0 || offset >= fileSize) return null;
  const toRead = Math.min(length, fileSize - offset);
  const buf = Buffer.allocUnsafe(toRead);
  let total = 0;
  while (total < toRead) {
    const n = readSync(fd, buf, total, toRead - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === toRead ? buf : buf.subarray(0, total);
}

function decodeId3Text(encoding: number, payload: Buffer): string {
  if (payload.length === 0) return '';
  if (encoding === 0) {
    // ISO-8859-1
    return payload.toString('latin1');
  }
  if (encoding === 3) {
    // UTF-8
    return payload.toString('utf8');
  }
  if (encoding === 1) {
    // UTF-16 with BOM
    if (payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xfe) {
      return payload.subarray(2).toString('utf16le');
    }
    if (payload.length >= 2 && payload[0] === 0xfe && payload[1] === 0xff) {
      return decodeUtf16Be(payload.subarray(2));
    }
    return payload.toString('utf16le');
  }
  if (encoding === 2) {
    // UTF-16BE without BOM
    return decodeUtf16Be(payload);
  }
  return '';
}

function decodeUtf16Be(buf: Buffer): string {
  const len = buf.length - (buf.length % 2);
  if (len <= 0) return '';
  const swapped = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 2) {
    swapped[i] = buf[i + 1]!;
    swapped[i + 1] = buf[i]!;
  }
  return swapped.toString('utf16le');
}

function findNullTerminator(buf: Buffer, start: number, wide: boolean): number {
  if (!wide) {
    const idx = buf.indexOf(0, start);
    return idx === -1 ? buf.length : idx;
  }
  for (let i = start; i + 1 < buf.length; i += 2) {
    if (buf[i] === 0 && buf[i + 1] === 0) return i;
  }
  return buf.length;
}

function removeUnsync(buf: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i]!;
    out.push(b);
    if (b === 0xff && i + 1 < buf.length && buf[i + 1] === 0x00) {
      i += 1;
    }
  }
  return Buffer.from(out);
}

function readSynchsafe32(buf: Buffer, off: number): number {
  return (
    ((buf[off]! & 0x7f) << 21) |
    ((buf[off + 1]! & 0x7f) << 14) |
    ((buf[off + 2]! & 0x7f) << 7) |
    (buf[off + 3]! & 0x7f)
  );
}

function formatLrcTimestamp(ms: number): string {
  const mm = String(Math.floor(ms / 60_000)).padStart(2, '0');
  const ss = String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0');
  const rem = String(ms % 1000).padStart(3, '0');
  return `[${mm}:${ss}.${rem}]`;
}

function parseId3v2LyricsFromBuffer(tagBuf: Buffer): { syncedCandidates: string[]; plainCandidates: string[] } {
  const syncedCandidates: string[] = [];
  const plainCandidates: string[] = [];
  if (tagBuf.length < 10) return { syncedCandidates, plainCandidates };
  if (tagBuf[0] !== 0x49 || tagBuf[1] !== 0x44 || tagBuf[2] !== 0x33) {
    return { syncedCandidates, plainCandidates };
  }
  const major = tagBuf[3]!;
  if (major !== 3 && major !== 4) return { syncedCandidates, plainCandidates };
  const flags = tagBuf[5]!;
  const globalUnsync = (flags & 0x80) !== 0;
  const hasExtHeader = (flags & 0x40) !== 0;
  const declaredSize = readSynchsafe32(tagBuf, 6);
  const tagEnd = Math.min(tagBuf.length, 10 + declaredSize);

  let body = tagBuf.subarray(10, tagEnd);
  if (globalUnsync && major === 3) {
    body = removeUnsync(body);
  }
  let pos = 0;
  if (hasExtHeader && body.length >= 4) {
    const extSize = major === 4 ? readSynchsafe32(body, 0) : body.readUInt32BE(0);
    pos += major === 4 ? extSize : extSize + 4;
  }

  let frameGuard = 0;
  while (pos + 10 <= body.length && frameGuard < 512) {
    frameGuard += 1;
    if (body[pos] === 0) break;
    const frameId = body.subarray(pos, pos + 4).toString('latin1');
    if (!/^[A-Z0-9]{4}$/u.test(frameId)) break;
    const frameSize = major === 4 ? readSynchsafe32(body, pos + 4) : body.readUInt32BE(pos + 4);
    const frameFlags2 = body[pos + 9]!;
    pos += 10;
    if (frameSize <= 0 || pos + frameSize > body.length) break;
    let payload = body.subarray(pos, pos + frameSize);
    pos += frameSize;

    // 跳过加密或压缩的 ID3v2 帧；v2.4 先去 unsync 再剥离 4 字节 Data Length Indicator（frameFlags2 & 0x01）
    if (major === 4 && (frameFlags2 & 0x0c) !== 0) continue;
    if (major === 3 && (frameFlags2 & 0xc0) !== 0) continue;
    if (major === 4 && (frameFlags2 & 0x02) !== 0) {
      payload = removeUnsync(payload);
    }
    if (major === 4 && (frameFlags2 & 0x01) !== 0) {
      if (payload.length < 4) continue;
      payload = payload.subarray(4);
    }
    if (payload.length > MAX_EMBEDDED_TEXT_BYTES) continue;

    if (frameId === 'USLT' && payload.length >= 5) {
      const enc = payload[0]!;
      const wide = enc === 1 || enc === 2;
      const descEnd = findNullTerminator(payload, 4, wide);
      const textStart = Math.min(payload.length, descEnd + (wide ? 2 : 1));
      const text = decodeId3Text(enc, payload.subarray(textStart)).replace(/\0+$/gu, '').trim();
      if (text) {
        plainCandidates.push(text);
      }
    } else if (frameId === 'SYLT' && payload.length >= 7) {
      const enc = payload[0]!;
      const timeStampFormat = payload[4]!; // 2 = milliseconds
      const contentType = payload[5]!; // 1 = lyrics, 2 = text transcription
      if (timeStampFormat !== 2 || (contentType !== 1 && contentType !== 2)) continue;
      const wide = enc === 1 || enc === 2;
      const descEnd = findNullTerminator(payload, 6, wide);
      let cursor = Math.min(payload.length, descEnd + (wide ? 2 : 1));
      const rows: Array<{ ms: number; text: string }> = [];
      while (cursor < payload.length && rows.length < MAX_SYLT_LINES) {
        const textEnd = findNullTerminator(payload, cursor, wide);
        const rawPart = decodeId3Text(enc, payload.subarray(cursor, textEnd));
        const tsStart = textEnd + (wide ? 2 : 1);
        if (tsStart + 4 > payload.length) break;
        const ms = payload.readUInt32BE(tsStart);
        cursor = tsStart + 4;
        const cleaned = rawPart.replace(/\r\n|\r|\n/gu, ' ').trim();
        if (cleaned && ms >= 0 && ms <= MAX_SYLT_TIME_MS) {
          rows.push({ ms, text: cleaned });
        }
      }
      if (rows.length > 0) {
        rows.sort((a, b) => a.ms - b.ms);
        syncedCandidates.push(rows.map((r) => `${formatLrcTimestamp(r.ms)}${r.text}`).join('\n'));
      }
    } else if (frameId === 'TXXX' && payload.length >= 3) {
      const enc = payload[0]!;
      const wide = enc === 1 || enc === 2;
      const descEnd = findNullTerminator(payload, 1, wide);
      const desc = decodeId3Text(enc, payload.subarray(1, descEnd)).trim().toUpperCase();
      if (desc === 'LYRICS' || desc === 'UNSYNCEDLYRICS' || desc === 'SYNCEDLYRICS') {
        const textStart = Math.min(payload.length, descEnd + (wide ? 2 : 1));
        const text = decodeId3Text(enc, payload.subarray(textStart)).replace(/\0+$/gu, '').trim();
        if (text) plainCandidates.push(text);
      }
    }
  }
  return { syncedCandidates, plainCandidates };
}

function extractFlacVorbisLyricsSync(fd: number, fileSize: number, startOffset = 4): string[] {
  const out: string[] = [];
  let offset = startOffset;
  for (let i = 0; i < MAX_FLAC_BLOCKS && offset + 4 <= fileSize; i += 1) {
    const hdr = readSliceSync(fd, offset, 4, fileSize);
    if (!hdr || hdr.length < 4) break;
    const isLast = (hdr[0]! & 0x80) !== 0;
    const blockType = hdr[0]! & 0x7f;
    const blockLen = (hdr[1]! << 16) | (hdr[2]! << 8) | hdr[3]!;
    offset += 4;
    if (offset + blockLen > fileSize) break;
    if (blockType === 4 && blockLen >= 8 && blockLen <= MAX_EMBEDDED_METADATA_BYTES) {
      const block = readSliceSync(fd, offset, blockLen, fileSize);
      if (block && block.length === blockLen) {
        let p = 0;
        if (p + 4 <= block.length) {
          const vendorLen = block.readUInt32LE(p);
          p += 4 + vendorLen;
        }
        if (p + 4 <= block.length) {
          const count = block.readUInt32LE(p);
          p += 4;
          const safeCount = Math.min(count, 1024);
          for (let c = 0; c < safeCount && p + 4 <= block.length; c += 1) {
            const len = block.readUInt32LE(p);
            p += 4;
            if (len > block.length - p) break;
            if (len > 0 && len <= MAX_EMBEDDED_TEXT_BYTES) {
              const entry = block.subarray(p, p + len).toString('utf8');
              const eq = entry.indexOf('=');
              if (eq > 0) {
                const key = entry.slice(0, eq).trim().toUpperCase();
                if (key === 'LYRICS' || key === 'UNSYNCEDLYRICS' || key === 'SYNCEDLYRICS') {
                  const val = entry.slice(eq + 1).trim();
                  if (val) out.push(val);
                }
              }
            }
            p += len;
          }
        }
      }
      break;
    }
    offset += blockLen;
    if (isLast) break;
  }
  return out;
}

function extractRiffOrIffId3LyricsSync(
  fd: number,
  fileSize: number,
  bigEndian: boolean,
  isRf64 = false,
): { syncedCandidates: string[]; plainCandidates: string[] } {
  let offset = 12;
  let rf64DataSize: number | null = null;
  for (let i = 0; i < 256 && offset + 8 <= fileSize; i += 1) {
    const hdr = readSliceSync(fd, offset, 8, fileSize);
    if (!hdr || hdr.length < 8) break;
    const chunkId = hdr.subarray(0, 4).toString('latin1');
    const rawSize = bigEndian ? hdr.readUInt32BE(4) : hdr.readUInt32LE(4);
    const dataOff = offset + 8;
    if (dataOff > fileSize) break;
    if (isRf64 && !bigEndian && chunkId === 'ds64' && rawSize >= 28 && dataOff + 28 <= fileSize) {
      const ds64 = readSliceSync(fd, dataOff, 28, fileSize);
      if (ds64 && ds64.length >= 28) {
        const big = ds64.readBigUInt64LE(8);
        if (big <= BigInt(Number.MAX_SAFE_INTEGER)) rf64DataSize = Number(big);
      }
    }
    const effectiveSize =
      isRf64 && !bigEndian && chunkId === 'data' && rawSize === 0xffffffff && rf64DataSize !== null
        ? rf64DataSize
        : rawSize;
    if (
      (chunkId === 'id3 ' || chunkId === 'ID3 ') &&
      effectiveSize >= 10 &&
      effectiveSize <= MAX_EMBEDDED_METADATA_BYTES
    ) {
      const payload = readSliceSync(fd, dataOff, effectiveSize, fileSize);
      if (payload) return parseId3v2LyricsFromBuffer(payload);
      break;
    }
    const padded = effectiveSize + (effectiveSize % 2);
    if (!Number.isSafeInteger(padded) || padded < 0) break;
    const next = dataOff + padded;
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
  }
  return { syncedCandidates: [], plainCandidates: [] };
}

function extractMp4LyricsFromBuffer(buf: Buffer, start: number, end: number, depth = 0): string[] {
  if (depth > 8) return [];
  const results: string[] = [];
  let pos = start;
  let guard = 0;
  while (pos + 8 <= end && guard < 256) {
    guard += 1;
    let size = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    let headerLen = 8;
    if (size === 1 && pos + 16 <= end) {
      const big = Number(buf.readBigUInt64BE(pos + 8));
      if (!Number.isSafeInteger(big) || big < 16) break;
      size = big;
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerLen || pos + size > end) break;
    const bodyStart = pos + headerLen;
    const bodyEnd = pos + size;
    if (type === 'moov' || type === 'udta' || type === 'ilst') {
      results.push(...extractMp4LyricsFromBuffer(buf, bodyStart, bodyEnd, depth + 1));
    } else if (type === 'meta' && bodyStart + 4 <= bodyEnd) {
      results.push(...extractMp4LyricsFromBuffer(buf, bodyStart + 4, bodyEnd, depth + 1));
    } else if (type === '\xa9lyr') {
      // Child 'data' atom: [size:4]['data':4][typeIndicator:4][locale:4][utf8...]
      let dp = bodyStart;
      while (dp + 16 <= bodyEnd) {
        const dSize = buf.readUInt32BE(dp);
        const dType = buf.subarray(dp + 4, dp + 8).toString('latin1');
        if (dSize < 16 || dp + dSize > bodyEnd) break;
        if (dType === 'data') {
          const textBytes = buf.subarray(dp + 16, dp + dSize);
          if (textBytes.length > 0 && textBytes.length <= MAX_EMBEDDED_TEXT_BYTES) {
            const val = textBytes.toString('utf8').trim();
            if (val) results.push(val);
          }
        }
        dp += dSize;
      }
    }
    pos = bodyEnd;
  }
  return results;
}

function extractMp4LyricsSync(fd: number, fileSize: number): string[] {
  let offset = 0;
  for (let i = 0; i < 64 && offset + 8 <= fileSize; i += 1) {
    const hdr = readSliceSync(fd, offset, 16, fileSize);
    if (!hdr || hdr.length < 8) break;
    let size = hdr.readUInt32BE(0);
    const type = hdr.subarray(4, 8).toString('latin1');
    let headerLen = 8;
    if (size === 1 && hdr.length >= 16) {
      const big = Number(hdr.readBigUInt64BE(8));
      if (!Number.isSafeInteger(big) || big < 16) break;
      size = big;
      headerLen = 16;
    } else if (size === 0) {
      size = fileSize - offset;
    }
    if (size < headerLen || offset + size > fileSize) break;
    if (type === 'moov' && size <= MAX_EMBEDDED_METADATA_BYTES) {
      const moovBuf = readSliceSync(fd, offset, size, fileSize);
      if (moovBuf) return extractMp4LyricsFromBuffer(moovBuf, 0, moovBuf.length, 0);
      break;
    }
    offset += size;
  }
  return [];
}

/**
 * Extracts embedded lyrics text candidates (ordered: synced first, then general embedded tags)
 * from an authorized local audio file without reading bulk audio payloads.
 * Strictly read-only, O_NOFOLLOW, bounded metadata reads <= 4 MiB.
 */
export function readEmbeddedLyricsCandidatesFromFileSync(realFilePath: string): string[] {
  let fd: number | null = null;
  try {
    fd = openSync(realFilePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size < 12) return [];
    const head = readSliceSync(fd, 0, Math.min(16, st.size), st.size);
    if (!head || head.length < 12) return [];

    // 1. FLAC ('fLaC')
    if (head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43) {
      return extractFlacVorbisLyricsSync(fd, st.size);
    }

    // 2. Leading ID3v2 tag (MP3 or ID3-prefixed FLAC)
    if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
      const declaredSize = readSynchsafe32(head, 6);
      const totalTagBytes = Math.min(10 + declaredSize, MAX_EMBEDDED_METADATA_BYTES);
      const tagBuf = readSliceSync(fd, 0, totalTagBytes, st.size);
      const results: string[] = [];
      if (tagBuf) {
        const parsed = parseId3v2LyricsFromBuffer(tagBuf);
        results.push(...parsed.syncedCandidates, ...parsed.plainCandidates);
      }
      // If an ID3v2-prefixed FLAC file has fLaC right after ID3 tag, also check Vorbis comments
      const flacOff = 10 + declaredSize;
      if (flacOff + 4 <= st.size) {
        const maybeFlac = readSliceSync(fd, flacOff, 4, st.size);
        if (maybeFlac && maybeFlac.toString('latin1') === 'fLaC') {
          results.push(...extractFlacVorbisLyricsSync(fd, st.size, flacOff + 4));
        }
      }
      return results;
    }

    // 3. RIFF / RF64 WAVE ('RIFF'/'RF64'...'WAVE') with 'id3 '/'ID3 ' chunk
    const headFour = head.subarray(0, 4).toString('latin1');
    if ((headFour === 'RIFF' || headFour === 'RF64') && head.subarray(8, 12).toString('latin1') === 'WAVE') {
      const parsed = extractRiffOrIffId3LyricsSync(fd, st.size, false, headFour === 'RF64');
      return [...parsed.syncedCandidates, ...parsed.plainCandidates];
    }

    // 4. IFF AIFF / AIFC ('FORM'...'AIFF'/'AIFC') with 'ID3 ' chunk
    if (
      head.subarray(0, 4).toString('latin1') === 'FORM' &&
      (head.subarray(8, 12).toString('latin1') === 'AIFF' || head.subarray(8, 12).toString('latin1') === 'AIFC')
    ) {
      const parsed = extractRiffOrIffId3LyricsSync(fd, st.size, true);
      return [...parsed.syncedCandidates, ...parsed.plainCandidates];
    }

    // 5. MP4 / M4A / ALAC ('....ftyp')
    if (head.subarray(4, 8).toString('latin1') === 'ftyp') {
      return extractMp4LyricsSync(fd, st.size);
    }

    return [];
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  // Avoid splitting a UTF-16 surrogate pair
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Verifies a parsed lyrics payload satisfies One's strict `FamilyMaterials.kt` invariants:
 * - lineCount in 1..2000
 * - synced line text <= 500 code units; plain line text <= 4096 UTF-8 bytes
 * - startMs non-decreasing within 0..599,999,999; endMs null or > startMs
 * - rawText lines match lines.length with zero embedded newlines inside line text
 */
export function validateOneLyricsContractInvariants(parsed: {
  readonly format: 'lrc' | 'plain';
  readonly synced: boolean;
  readonly lines: readonly MobileOneLyricsLine[];
  readonly rawText: string;
}): boolean {
  if (parsed.lines.length < 1 || parsed.lines.length > 2000) return false;
  if (parsed.format !== (parsed.synced ? 'lrc' : 'plain')) return false;
  const splitRaw = parsed.rawText.split('\n');
  if (splitRaw.length !== parsed.lines.length) return false;
  let prevStart = -1;
  for (let i = 0; i < parsed.lines.length; i += 1) {
    const line = parsed.lines[i]!;
    if (line.text.includes('\n') || line.text.includes('\r')) return false;
    if (parsed.synced) {
      if (
        typeof line.startMs !== 'number' ||
        !Number.isSafeInteger(line.startMs) ||
        line.startMs < 0 ||
        line.startMs > 599_999_999 ||
        line.startMs < prevStart
      ) {
        return false;
      }
      if (line.endMs !== null && (!Number.isSafeInteger(line.endMs) || line.endMs <= line.startMs)) {
        return false;
      }
      if (line.text.length > 500) return false;
      if (splitRaw[i] !== `${formatLrcTimestamp(line.startMs)}${line.text}`) return false;
      prevStart = line.startMs;
    } else {
      if (line.startMs !== null || line.endMs !== null) return false;
      if (Buffer.byteLength(line.text, 'utf8') > 4096) return false;
      if (splitRaw[i] !== line.text) return false;
    }
  }
  return true;
}
