import { existsSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildLoudnessAlbumKey, type LoudnessScanCandidate } from './loudness-store.js';

export const SUPPORTED_EXTENSIONS = new Set([
  '.flac',
  '.wav',
  '.wave',
  '.aif',
  '.aiff',
  '.m4a',
  '.alac',
  '.mp3',
  '.aac',
  '.caf',
  '.dsf',
  '.dff',
  '.ape',
  '.wv',
  '.ogg',
  '.opus',
]);

function safeJsonParse(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Reads metadata string from BOTH nested `data.fields` (the real LocalCatalog SQLite JSON shape!)
 * and top-level keys as fallback.
 */
function readCatalogField(obj: Record<string, unknown> | null, keys: readonly string[]): string {
  if (!obj) return '';
  const fields = obj.fields && typeof obj.fields === 'object' && !Array.isArray(obj.fields)
    ? (obj.fields as Record<string, unknown>)
    : null;
  for (const container of [fields, obj]) {
    if (!container) continue;
    for (const key of keys) {
      const v = container[key];
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
      if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim().length > 0) return v[0].trim();
    }
  }
  return '';
}

export function findActiveCollectionDatabaseFile(dataDirectory: string): string | null {
  // Check restored dataset activation pointer first (matches restore-dataset-runtime.ts)
  const activationFile = path.join(dataDirectory, 'restored-dataset-activation.json');
  if (existsSync(activationFile)) {
    try {
      const act = JSON.parse(readFileSync(activationFile, 'utf8')) as { activeDatasetPath?: string; databasePath?: string };
      const restoredDb = act.databasePath ?? (act.activeDatasetPath ? path.join(act.activeDatasetPath, 'database', 'collection.sqlite') : null);
      if (restoredDb && existsSync(restoredDb)) return restoredDb;
    } catch {
      // fall through
    }
  }
  const primary = path.join(dataDirectory, 'collection.v1.sqlite');
  if (existsSync(primary)) return primary;
  const fallback = path.join(dataDirectory, 'collection.sqlite');
  if (existsSync(fallback)) return fallback;
  return null;
}

export function lookupLocalTrackRelativePath(dataDirectory: string, trackId: string): string | null {
  const dbPath = findActiveCollectionDatabaseFile(dataDirectory);
  if (!dbPath) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 300;');
    const row = db
      .prepare(
        `SELECT a.relative AS relative, t.data AS track_data
         FROM local_catalog_tracks t
         JOIN local_catalog_assets a ON a.id = t.asset_id
         WHERE t.id = ? LIMIT 1`,
      )
      .get(trackId) as { relative?: unknown; track_data?: unknown } | undefined;
    if (typeof row?.relative !== 'string' || row.relative.trim().length === 0) return null;
    const baseRelative = row.relative.trim();
    if (typeof row.track_data === 'string' && row.track_data.length > 0) {
      try {
        const parsed = JSON.parse(row.track_data) as { segment?: { startFrame?: number; endFrame?: number | null; timebaseHz?: number } | null };
        const seg = parsed?.segment;
        if (seg && typeof seg.startFrame === 'number' && typeof seg.timebaseHz === 'number' && seg.timebaseHz > 0) {
          const startMs = Math.round((seg.startFrame / seg.timebaseHz) * 1000);
          const endMs = typeof seg.endFrame === 'number' ? Math.round((seg.endFrame / seg.timebaseHz) * 1000) : 0;
          return `${baseRelative}@${startMs}-${endMs}`;
        }
      } catch { /* fall back to baseRelative */ }
    }
    return baseRelative;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

interface GovernanceOverlayRow {
  role: string;
  title?: string;
  album?: string;
  artist?: string;
  canonicalArtist?: string;
}

function loadGovernanceOverlaysReadonly(dataDirectory: string, tracks?: ReadonlySet<string>): Map<string, GovernanceOverlayRow> {
  const map = new Map<string, GovernanceOverlayRow>();
  const govDbPath = path.join(dataDirectory, 'library-governance.v1.sqlite');
  if (!existsSync(govDbPath)) return map;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(govDbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='track_governance_overlay'")
      .get();
    if (!exists) return map;
    const rows = db
      .prepare(`SELECT track_id, role, title, album, artist, canonical_artist FROM track_governance_overlay
        ${tracks ? 'WHERE track_id IN (SELECT value FROM json_each(?))' : ''}`)
      .all(...(tracks ? [JSON.stringify([...tracks])] : [])) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const id = String(r.track_id ?? '');
      if (!id) continue;
      map.set(id, {
        role: String(r.role ?? 'normal'),
        ...(typeof r.title === 'string' && r.title.trim() ? { title: r.title.trim() } : {}),
        ...(typeof r.album === 'string' && r.album.trim() ? { album: r.album.trim() } : {}),
        ...(typeof r.artist === 'string' && r.artist.trim() ? { artist: r.artist.trim() } : {}),
        ...(typeof r.canonical_artist === 'string' && r.canonical_artist.trim()
          ? { canonicalArtist: r.canonical_artist.trim() }
          : {}),
      });
    }
  } catch {
    // ignore if governance DB not present or busy
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return map;
}

/**
 * Strictly read-only enumeration of local catalog audio files for EBU R128 loudness scanning.
 * - Integrates v5.7.0 Governance Overlay (skips `whole_disc_master`, uses governed title/album/artist!)
 * - Fixes `data.fields.album` / `data.fields.title` JSON path lookup
 * - Supports CUE segment boundaries (`startMs`/`endMs`) & `.ape`
 * - Uses cancellable bounded-concurrency stat() for 78k+ SMB NAS libraries
 */
export async function listLocalTracksForLoudness(
  dataDirectory: string,
  signal?: AbortSignal,
  tracks?: ReadonlySet<string>,
): Promise<readonly LoudnessScanCandidate[]> {
  if (signal?.aborted) return [];
  const dbPath = findActiveCollectionDatabaseFile(dataDirectory);
  if (!dbPath) return [];

  const overlays = loadGovernanceOverlaysReadonly(dataDirectory, tracks);

  let rows: Array<{
    trackId: string;
    trackData: string;
    relative: string;
    assetSha256: string | null;
    assetSignature: string | null;
    rootData: string;
    editionId: string | null;
    overrideData: string | null;
    obsData: string | null;
  }> = [];

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');

    const tableCheck = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_catalog_tracks'")
      .get();
    if (!tableCheck) return [];

    const rawRows = db
      .prepare(`
        SELECT
          t.id AS trackId,
          t.data AS trackData,
          a.relative AS relative,
          a.sha256 AS assetSha256,
          a.data AS assetData,
          sr.data AS rootData,
          (SELECT et.edition_id FROM local_catalog_edition_tracks et WHERE et.track_id = t.id LIMIT 1) AS editionId,
          (SELECT ov.data FROM local_catalog_overrides ov WHERE ov.track_id = t.id LIMIT 1) AS overrideData,
          (SELECT ob.data FROM local_catalog_observations ob WHERE ob.track_id = t.id ORDER BY ob.rowid DESC LIMIT 1) AS obsData
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
        JOIN source_roots sr ON sr.id = a.source_root_id
        ${tracks ? 'WHERE t.id IN (SELECT value FROM json_each(?))' : ''}
        LIMIT 300000
      `)
      .all(...(tracks ? [JSON.stringify([...tracks])] : [])) as Array<Record<string, unknown>>;

    rows = rawRows.map((r) => {
      const assetObj = safeJsonParse(r.assetData);
      const sizeBytes = assetObj && typeof assetObj.size === 'number' ? assetObj.size : null;
      const mtimeMs = assetObj && typeof assetObj.mtimeMs === 'number' ? Math.trunc(assetObj.mtimeMs) : null;
      const sigFromAsset = sizeBytes !== null && mtimeMs !== null ? `${sizeBytes}:${mtimeMs}` : null;
      return {
        trackId: String(r.trackId ?? ''),
        trackData: String(r.trackData ?? ''),
        relative: String(r.relative ?? ''),
        assetSha256: typeof r.assetSha256 === 'string' && r.assetSha256.length > 0 ? r.assetSha256 : null,
        assetSignature: sigFromAsset,
        rootData: String(r.rootData ?? ''),
        editionId: typeof r.editionId === 'string' ? r.editionId : null,
        overrideData: typeof r.overrideData === 'string' ? r.overrideData : null,
        obsData: typeof r.obsData === 'string' ? r.obsData : null,
      };
    });
  } catch (error) {
    if (tracks) throw error;
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  interface PendingCandidate {
    trackKey: string;
    albumKey: string;
    relativePath: string;
    title: string;
    filePath: string;
    signature: string | null;
    startMs?: number;
    endMs?: number;
  }

  const pending: PendingCandidate[] = [];
  for (const row of rows) {
    if (signal?.aborted) return [];
    if (!row.trackId || !row.relative) continue;

    // Skip whole-disc master archives governed by v5.7.0 (individual split tracks are scanned instead!)
    const gov = overlays.get(row.trackId);
    if (gov?.role === 'whole_disc_master' || gov?.role === 'sacd_iso_master') continue;

    const rootObj = safeJsonParse(row.rootData);
    if (!rootObj || rootObj.authorized !== true || typeof rootObj.path !== 'string') continue;

    const rootPath = path.resolve(rootObj.path);
    const fullPath = path.resolve(rootPath, row.relative);
    if (!fullPath.startsWith(rootPath + path.sep) && fullPath !== rootPath) continue;

    const ext = path.extname(fullPath).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.has(ext)) continue;

    const trackObj = safeJsonParse(row.trackData);
    let startMs: number | undefined;
    let endMs: number | undefined;
    if (trackObj && trackObj.segment && typeof trackObj.segment === 'object') {
      const seg = trackObj.segment as Record<string, unknown>;
      if (
        typeof seg.startFrame === 'string' &&
        typeof seg.endFrameExclusive === 'string' &&
        typeof seg.timebaseHz === 'number' &&
        Number.isFinite(seg.timebaseHz) &&
        seg.timebaseHz > 0
      ) {
        try {
          const rate = BigInt(Math.round(seg.timebaseHz));
          const sf = BigInt(seg.startFrame);
          const ef = BigInt(seg.endFrameExclusive);
          if (ef > sf && rate > 0n) {
            const s = (sf * 1000n + rate / 2n) / rate;
            const e = (ef * 1000n + rate / 2n) / rate;
            if (s <= BigInt(Number.MAX_SAFE_INTEGER) && e <= BigInt(Number.MAX_SAFE_INTEGER)) {
              startMs = Number(s);
              endMs = Number(e);
            }
          }
        } catch {
          // ignore malformed bigint strings
        }
      }
      if (startMs === undefined && typeof seg.startMs === 'number' && Number.isFinite(seg.startMs)) startMs = Math.max(0, Math.round(seg.startMs));
      if (endMs === undefined && typeof seg.endMs === 'number' && Number.isFinite(seg.endMs)) endMs = Math.max(0, Math.round(seg.endMs));
      if (startMs === undefined && typeof seg.startSec === 'number') startMs = Math.max(0, Math.round(seg.startSec * 1000));
      if (endMs === undefined && typeof seg.endSec === 'number') endMs = Math.max(0, Math.round(seg.endSec * 1000));
    }

    const overrideObj = safeJsonParse(row.overrideData);
    const obsObj = safeJsonParse(row.obsData);
    const title =
      gov?.title ||
      readCatalogField(overrideObj, ['title', 'trackTitle']) ||
      readCatalogField(obsObj, ['title', 'trackTitle']) ||
      path.basename(fullPath, ext);
    const albumName =
      gov?.album ||
      readCatalogField(overrideObj, ['album', 'albumTitle']) ||
      readCatalogField(obsObj, ['album', 'albumTitle']);
    const artistName =
      gov?.canonicalArtist ||
      gov?.artist ||
      readCatalogField(overrideObj, ['albumArtist', 'artist', 'artists']) ||
      readCatalogField(obsObj, ['albumArtist', 'artist', 'artists']);

    const dirName = path.basename(path.dirname(fullPath));
    const albumKey = albumName
      ? buildLoudnessAlbumKey(albumName, artistName || dirName)
      : row.editionId
        ? `edition:${row.editionId}`
        : `dir:${path.dirname(fullPath)}`;

    const baseSig = row.assetSha256 ?? row.assetSignature;
    const segSuffix = startMs !== undefined || endMs !== undefined ? `@${startMs ?? 0}-${endMs ?? 0}` : '';

    pending.push({
      trackKey: `track:${row.trackId}`,
      albumKey,
      relativePath: `${row.relative.normalize('NFC')}${segSuffix}`,
      title,
      filePath: fullPath,
      signature: baseSig ? `${baseSig}${segSuffix}` : null,
      ...(startMs !== undefined ? { startMs } : {}),
      ...(endMs !== undefined ? { endMs } : {}),
    });
  }

  // Bounded-concurrency cancellable stat() ONLY for rows missing both sha256 and DB asset signature
  const candidates: LoudnessScanCandidate[] = [];
  const needStat: PendingCandidate[] = [];
  for (const item of pending) {
    if (item.signature) {
      candidates.push({
        trackKey: item.trackKey,
        albumKey: item.albumKey,
        relativePath: item.relativePath,
        title: item.title,
        filePath: item.filePath,
        fileSignature: item.signature,
        ...(item.startMs !== undefined ? { startMs: item.startMs } : {}),
        ...(item.endMs !== undefined ? { endMs: item.endMs } : {}),
      });
    } else {
      needStat.push(item);
    }
  }

  const statCache = new Map<string, string | null>();
  const CONCURRENCY = 16;
  let cursor = 0;
  const worker = async () => {
    while (!signal?.aborted) {
      const idx = cursor++;
      if (idx >= needStat.length) break;
      const item = needStat[idx]!;
      let sig = statCache.get(item.filePath);
      if (sig === undefined) {
        try {
          const info = await stat(item.filePath);
          sig = info.isFile() ? `${info.size}:${Math.trunc(info.mtimeMs)}` : null;
        } catch {
          sig = null;
        }
        statCache.set(item.filePath, sig);
      }
      if (sig) {
        const segSuffix = item.startMs !== undefined || item.endMs !== undefined ? `@${item.startMs ?? 0}-${item.endMs ?? 0}` : '';
        candidates.push({
          trackKey: item.trackKey,
          albumKey: item.albumKey,
          relativePath: item.relativePath,
          title: item.title,
          filePath: item.filePath,
          fileSignature: `${sig}${segSuffix}`,
          ...(item.startMs !== undefined ? { startMs: item.startMs } : {}),
          ...(item.endMs !== undefined ? { endMs: item.endMs } : {}),
        });
      }
    }
  };
  if (needStat.length > 0 && !signal?.aborted) {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, needStat.length) }, () => worker()));
  }

  return candidates;
}
