import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractAlbumAndEdition } from '../governance/path-metadata-parser.js';
import type {
  ArtworkOverrideRecord,
  DurationCacheRecord,
  LibraryGovernanceStore,
  TrackGovernanceOverlayRecord,
} from '../governance/store.js';

export interface LocalCatalogCandidateTrack {
  trackId: string;
  assetId: string;
  title: string;
  artists: string[];
  album?: string;
  year?: number;
  durationMs?: number;
  audioFormat?: string;
  isCueSegment: boolean;
  playableDirect: boolean;
  editionLabel?: string;
  isPinnedPrimary?: boolean;
  rootPath?: string;
  relativePath?: string;
  artworkContentHash?: string;
}

export interface LocalCatalogRelativeHint {
  title?: string | undefined;
  artists?: readonly string[] | undefined;
  album?: string | undefined;
  durationMs?: number | undefined;
}

export interface LocalCatalogRecallPort {
  findByArtists(artistNames: readonly string[], limit: number): LocalCatalogCandidateTrack[];
  findByDecade(years: readonly number[], excludeArtists: ReadonlySet<string>, limit: number): LocalCatalogCandidateTrack[];
  sampleDeepCuts(limit: number, seedHash: number): LocalCatalogCandidateTrack[];
  listAllPlayableTracks?(): readonly LocalCatalogCandidateTrack[];
  hasTrackId?(trackId: string): boolean;
  resolveByRelativePath?(relativePath: string, hint?: LocalCatalogRelativeHint): {
    trackId: string;
    assetId: string;
    artworkContentHash?: string;
  } | null;
  resolveTrackArtworkHash?(trackId: string): string | undefined;
  getArtworkBatch?(request: {
    hashes?: readonly string[] | undefined;
    trackIds?: readonly string[] | undefined;
  }): Record<string, string>;
  invalidateCache?(): void;
}

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function inferFormatFromRelative(relative: string | undefined): string | undefined {
  if (!relative) return undefined;
  const ext = path.extname(relative).replace(/^\./u, '').toUpperCase();
  return ext || undefined;
}

function parseTrackRow(row: {
  id: string;
  asset_id: string;
  track_data: string;
  relative: string;
  root_path?: string | null;
  obs_data: string;
  override_data: string | null;
}): LocalCatalogCandidateTrack | null {
  const trackJson = safeJson<{ segment?: unknown }>(row.track_data, {});
  const obsJson = safeJson<{ fields?: Record<string, unknown> }>(row.obs_data, {});
  const overrideJson = safeJson<{ fields?: Record<string, { action?: string; value?: string }> }>(row.override_data, {});

  const fields = obsJson.fields ?? {};
  const pickField = (key: string): string | undefined => {
    const ov = overrideJson.fields?.[key];
    if (ov?.action === 'set' && typeof ov.value === 'string') return ov.value.trim() || undefined;
    if (ov?.action === 'clear') return undefined;
    const raw = fields[key];
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  };

  const title = pickField('title') ?? path.basename(row.relative, path.extname(row.relative)).trim();
  if (!title) return null;

  const rawArtists = Array.isArray(fields.artists)
    ? fields.artists.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
    : [];
  const artistStr = pickField('artist') ?? pickField('albumArtist');
  const artists = rawArtists.length ? rawArtists : artistStr ? [artistStr] : ['未知艺人'];

  const album = pickField('album');
  const yearRaw = pickField('year');
  const yearParsed = yearRaw ? Number.parseInt(yearRaw.slice(0, 4), 10) : NaN;
  const year = Number.isSafeInteger(yearParsed) && yearParsed >= 1900 && yearParsed <= 2100 ? yearParsed : undefined;

  const durationRaw = fields.durationMs ?? fields.duration_ms;
  const durationMs =
    typeof durationRaw === 'number' && Number.isFinite(durationRaw) && durationRaw > 0
      ? Math.round(durationRaw)
      : undefined;

  const isCueSegment = trackJson.segment !== null && trackJson.segment !== undefined;
  const audioFormat = inferFormatFromRelative(row.relative);

  return {
    trackId: row.id,
    assetId: row.asset_id,
    title,
    artists,
    ...(album ? { album } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(audioFormat ? { audioFormat } : {}),
    isCueSegment,
    // CUE 段落目前在直放链路中不可直接送播，标记为 false 供目标端可播门禁甄别
    playableDirect: !isCueSegment,
    editionLabel: audioFormat ? `本地 ${audioFormat}` : '本地原文件',
    ...(row.root_path ? { rootPath: row.root_path } : {}),
    ...(row.relative ? { relativePath: row.relative } : {}),
  };
}

function applyGovernanceOverlay(
  track: LocalCatalogCandidateTrack,
  overlay: TrackGovernanceOverlayRecord | undefined,
  duration: DurationCacheRecord | undefined,
  pinnedPrimaryDirs?: ReadonlySet<string>,
): LocalCatalogCandidateTrack | null {
  if (overlay?.role === 'whole_disc_master') {
    return null;
  }
  const title = overlay?.title ?? track.title;
  const primaryArtist = overlay?.canonicalArtist ?? overlay?.artist;
  const artists = primaryArtist
    ? [primaryArtist, ...track.artists.filter(a => a !== primaryArtist && a !== '未知艺人')]
    : track.artists;
  const album = overlay?.album ?? track.album;
  const year = overlay?.year ?? track.year;
  const cachedDurationMs = duration && duration.durationMs > 0 ? duration.durationMs : undefined;
  const durationMs = track.durationMs ?? cachedDurationMs;
  const relDirRaw = track.relativePath && track.relativePath.includes('/')
    ? track.relativePath.slice(0, track.relativePath.lastIndexOf('/'))
    : '';
  const parentDirRaw = relDirRaw.includes('/') ? relDirRaw.slice(0, relDirRaw.lastIndexOf('/')) : '';
  const isPinnedPrimary = Boolean(
    pinnedPrimaryDirs
    && ((relDirRaw && pinnedPrimaryDirs.has(relDirRaw)) || (parentDirRaw && pinnedPrimaryDirs.has(parentDirRaw))),
  );
  // 优先使用治理侧库提取的独立版本徽章；若尚未批量提取，实时只读从路径/专辑名提取版本徽章
  let richEdition = overlay?.editionLabel;
  if (!richEdition) {
    const relDir = relDirRaw.replace(/\//gu, ' ');
    richEdition = extractAlbumAndEdition(`${relDir} ${album ?? ''}`, artists[0]).editionLabel;
  }
  const editionLabel = richEdition
    ? (track.audioFormat ? `${richEdition} · ${track.audioFormat}` : richEdition)
    : track.editionLabel;
  return {
    ...track,
    title,
    artists: artists.length ? artists : ['未知艺人'],
    ...(album ? { album } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(editionLabel ? { editionLabel } : {}),
    ...(isPinnedPrimary ? { isPinnedPrimary: true } : {}),
  };
}

/**
 * 严格只读访问 collection.v1.sqlite 的本地元数据召回器。
 * 绝不写入、绝不修改 schema、绝不触碰磁带表；数据库不存在或被锁时静默降级返回空集。
 * 如传入 governanceStore，将叠加非破坏性曲库治理层（整轨过滤、乱码修复、艺人规范、缺失标签与时长回填）。
 */
export function createReadOnlyLocalCatalogReader(
  collectionDbPath: string,
  governanceStore?: LibraryGovernanceStore,
): LocalCatalogRecallPort {
  function withReadOnlyDb<T>(fallback: T, fn: (db: DatabaseSync) => T): T {
    if (!collectionDbPath || !existsSync(collectionDbPath)) return fallback;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(collectionDbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      return fn(db);
    } catch {
      return fallback;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  let cachedPlayable: {
    trackCount: number;
    fetchedAt: number;
    items: readonly LocalCatalogCandidateTrack[];
    trackArtworkById: ReadonlyMap<string, string>;
    trackOverrideCoverPathById: ReadonlyMap<string, string>;
  } | null = null;
  const PLAYABLE_CACHE_TTL_MS = 5 * 60 * 1000;

  function loadGovernanceState(): {
    overlays: Map<string, TrackGovernanceOverlayRecord>;
    durations: Map<string, DurationCacheRecord>;
    artworkOverrides: Map<string, ArtworkOverrideRecord>;
    pinnedPrimaryDirs: Set<string>;
  } {
    if (!governanceStore) {
      return { overlays: new Map(), durations: new Map(), artworkOverrides: new Map(), pinnedPrimaryDirs: new Set() };
    }
    try {
      return {
        overlays: governanceStore.getAllOverlays(),
        durations: governanceStore.getAllDurations(),
        artworkOverrides: governanceStore.getAllArtworkOverrides(),
        pinnedPrimaryDirs: governanceStore.getPinnedPrimaryDirKeys(),
      };
    } catch {
      return { overlays: new Map(), durations: new Map(), artworkOverrides: new Map(), pinnedPrimaryDirs: new Set() };
    }
  }

  function readOverrideCoverAsDataUrl(filePath: string): string | undefined {
    try {
      if (!existsSync(filePath)) return undefined;
      const buf = readFileSync(filePath);
      if (buf.byteLength === 0 || buf.byteLength > 1_500_000) return undefined;
      const isPng = buf.byteLength >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const isWebp =
        buf.byteLength >= 12
        && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
        && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
      const mime = isPng ? 'image/png' : isWebp ? 'image/webp' : 'image/jpeg';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch {
      return undefined;
    }
  }

  const PREFERRED_FOLDER_COVER_NAMES = [
    'cover.jpg',
    'cover.jpeg',
    'folder.jpg',
    'folder.jpeg',
    'front.jpg',
    'front.jpeg',
    'cover.png',
    'folder.png',
    'front.png',
    'album.jpg',
    'album.jpeg',
    'album.png',
    'cover.webp',
    'folder.webp',
  ];
  const NON_FRONT_IMAGE_RE = /^(?:back|disc|cd\d*|tray|inlay|booklet|matrix|spine|obi|内\d*|封底|碟片|光盘)/iu;

  function findSafeFolderCoverPath(rootPath: string, relative: string): string | undefined {
    try {
      if (!rootPath || !existsSync(rootPath)) return undefined;
      const rootReal = realpathSync(rootPath);
      const dir = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
      const parentDir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
      const candidateDirs = [dir];
      if (parentDir && /^(?:cd|disc|disk|vol\.?)\s*\d+$/iu.test(path.basename(dir))) {
        candidateDirs.push(parentDir);
      }
      for (const relDir of candidateDirs) {
        const targetDir = relDir ? path.join(rootPath, relDir) : rootPath;
        if (!existsSync(targetDir)) continue;
        const targetReal = realpathSync(targetDir);
        if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${path.sep}`)) continue;
        const entries = readdirSync(targetReal, { withFileTypes: true });
        const fileMap = new Map<string, string>();
        const otherImages: string[] = [];
        for (const entry of entries) {
          if (!entry.isFile() && !entry.isSymbolicLink()) continue;
          const lower = entry.name.toLowerCase();
          if (!/\.(?:jpe?g|png|webp)$/u.test(lower)) continue;
          if (!fileMap.has(lower)) fileMap.set(lower, entry.name);
          if (!NON_FRONT_IMAGE_RE.test(lower)) otherImages.push(entry.name);
        }
        let chosenName: string | undefined;
        for (const preferred of PREFERRED_FOLDER_COVER_NAMES) {
          const hit = fileMap.get(preferred);
          if (hit) {
            chosenName = hit;
            break;
          }
        }
        if (!chosenName && otherImages.length > 0) {
          otherImages.sort((a, b) => a.localeCompare(b));
          chosenName = otherImages[0];
        }
        if (!chosenName) continue;
        const fullPath = path.join(targetReal, chosenName);
        const fileReal = realpathSync(fullPath);
        if (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}${path.sep}`)) continue;
        return fileReal;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  const artworkResourcesPath = collectionDbPath ? `${collectionDbPath}.album-artwork-resources.sqlite` : '';
  let cachedArtworkBindings: {
    fetchedAt: number;
    trackToHash: Map<string, string>;
    dirToHash: Map<string, string>;
  } | null = null;

  function withReadOnlyArtworkDb<T>(fallback: T, fn: (db: DatabaseSync) => T): T {
    if (!artworkResourcesPath || !existsSync(artworkResourcesPath)) return fallback;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(artworkResourcesPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      return fn(db);
    } catch {
      return fallback;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  function loadArtworkBindings(): { trackToHash: Map<string, string>; dirToHash: Map<string, string> } {
    const now = Date.now();
    if (cachedArtworkBindings && now - cachedArtworkBindings.fetchedAt < PLAYABLE_CACHE_TTL_MS) {
      return cachedArtworkBindings;
    }
    const trackToHash = new Map<string, string>();
    const dirToHash = new Map<string, string>();
    withReadOnlyArtworkDb(undefined, db => {
      const rows = db.prepare(
        'SELECT root_id, representative_track_id, content_hash, evidence FROM local_album_artwork_bindings WHERE content_hash IS NOT NULL',
      ).all() as Array<{
        root_id: string;
        representative_track_id: string | null;
        content_hash: string;
        evidence: string;
      }>;
      for (const row of rows) {
        if (typeof row.content_hash !== 'string' || row.content_hash.length !== 64) continue;
        if (row.representative_track_id) {
          trackToHash.set(row.representative_track_id, row.content_hash);
        }
        const ev = safeJson<{
          independent?: Array<{ relative?: string }>;
          embedded?: { relative?: string } | null;
        }>(row.evidence, {});
        const rels: string[] = [];
        if (Array.isArray(ev.independent)) {
          for (const item of ev.independent) {
            if (typeof item?.relative === 'string' && item.relative.length > 0) rels.push(item.relative);
          }
        }
        if (typeof ev.embedded?.relative === 'string' && ev.embedded.relative.length > 0) {
          rels.push(ev.embedded.relative);
        }
        for (const rel of rels) {
          const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
          dirToHash.set(`${row.root_id}\0${dir}`, row.content_hash);
          const nfcDir = dir.normalize('NFC');
          if (nfcDir !== dir) {
            dirToHash.set(`${row.root_id}\0${nfcDir}`, row.content_hash);
          }
        }
      }
    });
    cachedArtworkBindings = { fetchedAt: now, trackToHash, dirToHash };
    return cachedArtworkBindings;
  }

  function matchArtworkHash(
    bindings: { trackToHash: Map<string, string>; dirToHash: Map<string, string> },
    trackId: string,
    rootId: string | null | undefined,
    relative: string | null | undefined,
  ): string | undefined {
    const direct = bindings.trackToHash.get(trackId);
    if (direct) return direct;
    if (!rootId || !relative) return undefined;
    const dir = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
    const byDir = bindings.dirToHash.get(`${rootId}\0${dir}`)
      ?? bindings.dirToHash.get(`${rootId}\0${dir.normalize('NFC')}`);
    if (byDir) return byDir;
    const parentDir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
    if (parentDir) {
      return bindings.dirToHash.get(`${rootId}\0${parentDir}`)
        ?? bindings.dirToHash.get(`${rootId}\0${parentDir.normalize('NFC')}`);
    }
    return undefined;
  }

  function resolveSingleTrackArtworkHash(trackId: string): string | undefined {
    if (!trackId) return undefined;
    if (cachedPlayable) {
      const fromCached = cachedPlayable.trackArtworkById.get(trackId);
      if (fromCached) return fromCached;
    }
    const bindings = loadArtworkBindings();
    const direct = bindings.trackToHash.get(trackId);
    if (direct) return direct;
    if (bindings.dirToHash.size === 0) return undefined;
    return withReadOnlyDb(undefined, db => {
      const row = db.prepare(`
        SELECT a.root_id AS catalog_root_id, a.relative
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
        WHERE t.id = ?
      `).get(trackId) as { catalog_root_id?: string | null; relative?: string | null } | undefined;
      if (!row) return undefined;
      return matchArtworkHash(bindings, trackId, row.catalog_root_id, row.relative);
    });
  }

  interface RelativeIndexCandidate {
    trackId: string;
    assetId: string;
    isSegment: boolean;
    titleNorm: string;
    artistNorm: string;
    durationMs?: number;
  }

  const normalizeDisambigText = (raw: string | undefined): string =>
    (raw ?? '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s._\-'"`·•,，。!！?？:：;；/\\&()（）[\]【】]+/gu, '')
      .trim();

  let cachedRelativeIndex: {
    trackCount: number;
    fetchedAt: number;
    trackIds: Set<string>;
    byRelative: Map<string, RelativeIndexCandidate[]>;
  } | null = null;

  function loadRelativeIndex(): {
    trackIds: Set<string>;
    byRelative: Map<string, RelativeIndexCandidate[]>;
  } {
    const empty = { trackIds: new Set<string>(), byRelative: new Map<string, RelativeIndexCandidate[]>() };
    return withReadOnlyDb(empty, db => {
      const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM local_catalog_tracks').get() as { cnt: number } | undefined;
      const total = countRow?.cnt ?? 0;
      const now = Date.now();
      if (cachedRelativeIndex && cachedRelativeIndex.trackCount === total && now - cachedRelativeIndex.fetchedAt < PLAYABLE_CACHE_TTL_MS) {
        return cachedRelativeIndex;
      }
      const trackIds = new Set<string>();
      const byRelative = new Map<string, RelativeIndexCandidate[]>();
      if (total > 0) {
        // Respect authorized source roots when source_roots table exists
        const unauthorizedSourceRoots = new Set<string>();
        try {
          const srRows = db.prepare('SELECT id, data FROM source_roots').all() as Array<{ id: string; data: string }>;
          for (const sr of srRows) {
            const parsed = safeJson<{ authorized?: unknown }>(sr.data, {});
            if (parsed.authorized === false) unauthorizedSourceRoots.add(sr.id);
          }
        } catch {
          // Minimal test schemas may omit source_roots
        }

        const assetCols = db.prepare('PRAGMA table_info(local_catalog_assets)').all() as Array<{ name: string }>;
        const hasSourceRootId = assetCols.some(c => c.name === 'source_root_id');
        const hasObservations = Boolean(
          db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_catalog_observations'").get(),
        );
        const rows = db.prepare(`
          SELECT t.id, t.asset_id, t.data AS track_data, a.relative,
                 ${hasSourceRootId ? 'a.source_root_id AS source_root_id,' : 'NULL AS source_root_id,'}
                 ${hasObservations ? '(SELECT o.data FROM local_catalog_observations o WHERE o.track_id = t.id LIMIT 1) AS obs_data' : 'NULL AS obs_data'}
          FROM local_catalog_tracks t
          JOIN local_catalog_assets a ON a.id = t.asset_id
        `).all() as Array<{
          id: string;
          asset_id: string;
          track_data: string;
          relative: string;
          source_root_id: string | null;
          obs_data: string | null;
        }>;
        for (const row of rows) {
          if (row.source_root_id && unauthorizedSourceRoots.has(row.source_root_id)) continue;
          trackIds.add(row.id);
          if (!row.relative) continue;
          const isSegment = row.track_data.includes('"segment":{');
          const obs = safeJson<{ fields?: Record<string, unknown> }>(row.obs_data, {});
          const fields = obs.fields ?? {};
          const rawTitle = typeof fields.title === 'string' ? fields.title : path.basename(row.relative, path.extname(row.relative));
          const rawArtists = Array.isArray(fields.artists)
            ? fields.artists.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
            : [];
          const rawArtist =
            rawArtists[0] ??
            (typeof fields.artist === 'string' ? fields.artist : '') ??
            (typeof fields.albumArtist === 'string' ? fields.albumArtist : '');
          const durRaw = fields.durationMs ?? fields.duration_ms;
          const durationMs = typeof durRaw === 'number' && Number.isFinite(durRaw) && durRaw > 0 ? Math.round(durRaw) : undefined;
          const candidate: RelativeIndexCandidate = {
            trackId: row.id,
            assetId: row.asset_id,
            isSegment,
            titleNorm: normalizeDisambigText(rawTitle),
            artistNorm: normalizeDisambigText(rawArtist),
            ...(durationMs !== undefined ? { durationMs } : {}),
          };
          const keys = new Set<string>([row.relative, row.relative.normalize('NFC')]);
          for (const key of keys) {
            let list = byRelative.get(key);
            if (!list) {
              list = [];
              byRelative.set(key, list);
            }
            if (!list.some(c => c.trackId === candidate.trackId)) {
              list.push(candidate);
            }
          }
        }
      }
      cachedRelativeIndex = { trackCount: total, fetchedAt: now, trackIds, byRelative };
      return cachedRelativeIndex;
    });
  }

  return {
    invalidateCache() {
      cachedPlayable = null;
      cachedArtworkBindings = null;
      cachedRelativeIndex = null;
    },

    hasTrackId(trackId) {
      if (!trackId) return false;
      return loadRelativeIndex().trackIds.has(trackId);
    },

    resolveByRelativePath(relativePath, hint) {
      if (!relativePath) return null;
      const idx = loadRelativeIndex();
      const rawList = idx.byRelative.get(relativePath) ?? idx.byRelative.get(relativePath.normalize('NFC'));
      if (!rawList || rawList.length === 0) return null;
      // Prefer non-segment full-file candidates (whole-disc parent or standalone single file)
      const nonSegments = rawList.filter(c => !c.isSegment);
      const pool = nonSegments.length > 0 ? nonSegments : rawList;

      let chosen: RelativeIndexCandidate | null = null;
      if (pool.length === 1) {
        chosen = pool[0]!;
      } else if (hint) {
        // Audit #R02: Disambiguate multi-root duplicate relative paths strictly by metadata/duration;
        // if still ambiguous (0 or >1 matches), return null instead of risking playing the wrong track!
        const hintTitle = normalizeDisambigText(hint.title);
        const hintArtist = normalizeDisambigText(hint.artists?.[0]);
        let narrowed = pool;
        if (hintTitle) {
          const titleMatches = narrowed.filter(c => c.titleNorm && (c.titleNorm === hintTitle || c.titleNorm.includes(hintTitle) || hintTitle.includes(c.titleNorm)));
          if (titleMatches.length > 0) narrowed = titleMatches;
        }
        if (narrowed.length > 1 && hintArtist) {
          const artistMatches = narrowed.filter(c => c.artistNorm && (c.artistNorm === hintArtist || c.artistNorm.includes(hintArtist) || hintArtist.includes(c.artistNorm)));
          if (artistMatches.length > 0) narrowed = artistMatches;
        }
        if (narrowed.length > 1 && hint.durationMs && hint.durationMs > 0) {
          const durMatches = narrowed.filter(c => c.durationMs !== undefined && Math.abs(c.durationMs - hint.durationMs!) <= 3000);
          if (durMatches.length > 0) narrowed = durMatches;
        }
        if (narrowed.length === 1) {
          chosen = narrowed[0]!;
        }
      }

      if (!chosen) return null;
      const artworkContentHash = resolveSingleTrackArtworkHash(chosen.trackId);
      return {
        trackId: chosen.trackId,
        assetId: chosen.assetId,
        ...(artworkContentHash ? { artworkContentHash } : {}),
      };
    },

    resolveTrackArtworkHash(trackId) {
      return resolveSingleTrackArtworkHash(trackId);
    },

    getArtworkBatch(request) {
      const result: Record<string, string> = {};
      const requestedHashes = new Set<string>();
      for (const h of request.hashes ?? []) {
        if (/^[0-9a-f]{64}$/u.test(h)) requestedHashes.add(h);
      }

      const uniqueTrackIds = [...new Set((request.trackIds ?? []).filter(id => typeof id === 'string' && id.length > 0))].slice(0, 48);
      const trackLocations = new Map<string, {
        catalogRootId: string | null;
        relative: string | null;
        rootPath: string | null;
        authorized: boolean;
      }>();

      if (uniqueTrackIds.length > 0) {
        withReadOnlyDb(undefined, db => {
          const hasRootTables = Boolean(
            db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_catalog_roots'").get()
            && db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='source_roots'").get(),
          );
          const rootMetaById = new Map<string, { path: string | null; authorized: boolean }>();
          if (hasRootTables) {
            try {
              const rootRows = db.prepare(`
                SELECT lcr.id AS catalog_root_id, sr.data AS sr_data
                FROM local_catalog_roots lcr
                JOIN source_roots sr ON sr.id = lcr.source_root_id
              `).all() as Array<{ catalog_root_id: string; sr_data: string }>;
              for (const rr of rootRows) {
                const parsed = safeJson<{ path?: string; authorized?: unknown }>(rr.sr_data, {});
                rootMetaById.set(rr.catalog_root_id, {
                  path: typeof parsed.path === 'string' && parsed.path.trim() ? parsed.path.trim().replace(/\/+$/u, '') : null,
                  authorized: parsed.authorized !== false,
                });
              }
            } catch {
              // minimal test schemas may omit source_roots
            }
          }
          const placeholders = uniqueTrackIds.map(() => '?').join(', ');
          const rows = db.prepare(`
            SELECT t.id, a.root_id AS catalog_root_id, a.relative
            FROM local_catalog_tracks t
            JOIN local_catalog_assets a ON a.id = t.asset_id
            WHERE t.id IN (${placeholders})
          `).all(...uniqueTrackIds) as Array<{
            id: string;
            catalog_root_id?: string | null;
            relative?: string | null;
          }>;
          for (const row of rows) {
            const rootMeta = row.catalog_root_id ? rootMetaById.get(row.catalog_root_id) : undefined;
            trackLocations.set(row.id, {
              catalogRootId: row.catalog_root_id ?? null,
              relative: row.relative ?? null,
              rootPath: rootMeta?.path ?? null,
              authorized: rootMeta ? rootMeta.authorized : true,
            });
          }
        });
      }

      let artworkOverrides: Map<string, ArtworkOverrideRecord> | null = null;
      const getArtworkOverrides = (): Map<string, ArtworkOverrideRecord> => {
        if (artworkOverrides) return artworkOverrides;
        if (!governanceStore) {
          artworkOverrides = new Map();
          return artworkOverrides;
        }
        try {
          artworkOverrides = governanceStore.getAllArtworkOverrides();
        } catch {
          artworkOverrides = new Map();
        }
        return artworkOverrides;
      };

      const bindings = uniqueTrackIds.length > 0 ? loadArtworkBindings() : null;
      const trackToResolvedHash = new Map<string, string>();
      const folderFallbackTrackIds: string[] = [];

      for (const tid of uniqueTrackIds) {
        const loc = trackLocations.get(tid);
        if (loc && !loc.authorized) continue;

        let overridePath = cachedPlayable?.trackOverrideCoverPathById.get(tid);
        if (!overridePath && loc?.catalogRootId && loc.relative && governanceStore) {
          const ovMap = getArtworkOverrides();
          if (ovMap.size > 0) {
            const dir = loc.relative.includes('/') ? loc.relative.slice(0, loc.relative.lastIndexOf('/')) : '';
            const parentDir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
            const hit =
              ovMap.get(`${loc.catalogRootId}\0${dir}`)
              ?? ovMap.get(`${loc.catalogRootId}\0${dir.normalize('NFC')}`)
              ?? (parentDir ? ovMap.get(`${loc.catalogRootId}\0${parentDir}`) : undefined)
              ?? (parentDir ? ovMap.get(`${loc.catalogRootId}\0${parentDir.normalize('NFC')}`) : undefined);
            overridePath = hit?.filePath;
          }
        }
        if (overridePath) {
          const overrideUrl = readOverrideCoverAsDataUrl(overridePath);
          if (overrideUrl) {
            result[`track:${tid}`] = overrideUrl;
            continue;
          }
        }

        const hash =
          cachedPlayable?.trackArtworkById.get(tid)
          ?? (bindings ? matchArtworkHash(bindings, tid, loc?.catalogRootId, loc?.relative) : undefined);
        if (hash) {
          trackToResolvedHash.set(tid, hash);
          requestedHashes.add(hash);
        } else {
          folderFallbackTrackIds.push(tid);
        }
      }

      const uniqueHashes = [...requestedHashes].slice(0, 64);
      const dataUrlByHash = new Map<string, string>();
      if (uniqueHashes.length > 0) {
        withReadOnlyArtworkDb(undefined, db => {
          const stmt = db.prepare('SELECT metadata, jpeg FROM local_album_artwork_resources WHERE content_hash = ?');
          for (const hash of uniqueHashes) {
            const row = stmt.get(hash) as { metadata: string; jpeg: Uint8Array } | undefined;
            if (!row?.jpeg || !(row.jpeg instanceof Uint8Array) || row.jpeg.byteLength === 0) continue;
            const meta = safeJson<{
              display?: { bytes?: number; mime?: string };
              grid?: { bytes?: number; mime?: string } | null;
            }>(row.metadata, {});
            const displayBytes = typeof meta.display?.bytes === 'number' && meta.display.bytes > 0 ? meta.display.bytes : 0;
            const hasGrid = Boolean(meta.grid && displayBytes > 0 && displayBytes < row.jpeg.byteLength);
            const slice = hasGrid ? row.jpeg.subarray(displayBytes) : row.jpeg;
            if (slice.byteLength === 0 || slice.byteLength > 1_500_000) continue;
            const mime = (hasGrid ? meta.grid?.mime : meta.display?.mime) || 'image/jpeg';
            const dataUrl = `data:${mime};base64,${Buffer.from(slice).toString('base64')}`;
            dataUrlByHash.set(hash, dataUrl);
          }
        });
      }

      for (const h of request.hashes ?? []) {
        const url = dataUrlByHash.get(h);
        if (url) result[h] = url;
      }
      for (const [tid, hash] of trackToResolvedHash.entries()) {
        const url = dataUrlByHash.get(hash);
        if (url) {
          result[`track:${tid}`] = url;
        } else {
          folderFallbackTrackIds.push(tid);
        }
      }

      // Read-only disk folder cover fallback for tracks without cached artwork resources
      if (folderFallbackTrackIds.length > 0) {
        const folderUrlCache = new Map<string, string | null>();
        for (const tid of folderFallbackTrackIds) {
          if (result[`track:${tid}`]) continue;
          const loc = trackLocations.get(tid);
          if (!loc?.authorized || !loc.rootPath || !loc.relative) continue;
          const dir = loc.relative.includes('/') ? loc.relative.slice(0, loc.relative.lastIndexOf('/')) : '';
          const cacheKey = `${loc.rootPath}\0${dir}`;
          let url = folderUrlCache.get(cacheKey);
          if (url === undefined) {
            const coverPath = findSafeFolderCoverPath(loc.rootPath, loc.relative);
            url = coverPath ? (readOverrideCoverAsDataUrl(coverPath) ?? null) : null;
            folderUrlCache.set(cacheKey, url);
          }
          if (url) {
            result[`track:${tid}`] = url;
          }
        }
      }

      return result;
    },

    listAllPlayableTracks() {
      return withReadOnlyDb([], db => {
        const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM local_catalog_tracks').get() as { cnt: number } | undefined;
        const total = countRow?.cnt ?? 0;
        const now = Date.now();
        if (cachedPlayable && cachedPlayable.trackCount === total && now - cachedPlayable.fetchedAt < PLAYABLE_CACHE_TTL_MS) {
          return cachedPlayable.items;
        }
        if (total === 0) {
          cachedPlayable = {
            trackCount: 0,
            fetchedAt: now,
            items: [],
            trackArtworkById: new Map(),
            trackOverrideCoverPathById: new Map(),
          };
          return [];
        }

        const bindings = loadArtworkBindings();
        const gov = loadGovernanceState();

        // 读取根目录路径映射（source_roots + local_catalog_roots），并自动跳过被父根覆盖的重叠子根
        const rootPathByCatalogRootId = new Map<string, string>();
        const overlappedRootIds = new Set<string>();
        try {
          const rootRows = db.prepare(`
            SELECT lcr.id AS catalog_root_id, sr.data AS sr_data
            FROM local_catalog_roots lcr
            JOIN source_roots sr ON sr.id = lcr.source_root_id
          `).all() as Array<{ catalog_root_id: string; sr_data: string }>;
          for (const rr of rootRows) {
            const parsed = safeJson<{ path?: string }>(rr.sr_data, {});
            if (typeof parsed.path === 'string' && parsed.path.trim()) {
              rootPathByCatalogRootId.set(rr.catalog_root_id, parsed.path.trim().replace(/\/+$/u, ''));
            }
          }
          for (const [childId, childPath] of rootPathByCatalogRootId.entries()) {
            for (const [parentId, parentPath] of rootPathByCatalogRootId.entries()) {
              if (childId !== parentId && childPath.startsWith(`${parentPath}/`)) {
                overlappedRootIds.add(childId);
                break;
              }
            }
          }
        } catch {
          // 精简测试库无 source_roots 表时跳过
        }

        const rows = db.prepare(`
          SELECT t.id, t.asset_id, t.data AS track_data, a.relative, a.root_id AS catalog_root_id,
                 o.data AS obs_data, ov.data AS override_data
          FROM local_catalog_tracks t
          JOIN local_catalog_assets a ON a.id = t.asset_id
          JOIN local_catalog_observations o ON o.track_id = t.id
          LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
        `).all() as Array<{
          id: string;
          asset_id: string;
          track_data: string;
          relative: string;
          catalog_root_id?: string | null;
          obs_data: string;
          override_data: string | null;
        }>;

        const items: LocalCatalogCandidateTrack[] = [];
        const trackArtworkById = new Map<string, string>();
        const trackOverrideCoverPathById = new Map<string, string>();
        for (const row of rows) {
          if (row.catalog_root_id && overlappedRootIds.has(row.catalog_root_id)) continue;
          const rawParsed = parseTrackRow({
            ...row,
            root_path: row.catalog_root_id ? (rootPathByCatalogRootId.get(row.catalog_root_id) ?? null) : null,
          });
          if (!rawParsed || !rawParsed.playableDirect || rawParsed.isCueSegment) continue;
          const parsed = applyGovernanceOverlay(
            rawParsed,
            gov.overlays.get(row.id),
            gov.durations.get(row.asset_id),
            gov.pinnedPrimaryDirs,
          );
          if (!parsed) continue;
          if (row.catalog_root_id && row.relative && gov.artworkOverrides.size > 0) {
            const dir = row.relative.includes('/') ? row.relative.slice(0, row.relative.lastIndexOf('/')) : '';
            const overrideArt = gov.artworkOverrides.get(`${row.catalog_root_id}\0${dir}`);
            if (overrideArt) {
              trackOverrideCoverPathById.set(row.id, overrideArt.filePath);
            }
          }
          const artHash = matchArtworkHash(bindings, row.id, row.catalog_root_id, row.relative);
          if (artHash) {
            parsed.artworkContentHash = artHash;
            trackArtworkById.set(row.id, artHash);
          }
          items.push(parsed);
        }
        cachedPlayable = { trackCount: total, fetchedAt: now, items, trackArtworkById, trackOverrideCoverPathById };
        return items;
      });
    },

    findByArtists(artistNames, limit) {
      const cleaned = [...new Set(artistNames.map(a => a.trim()).filter(a => a.length >= 2))].slice(0, 8);
      if (!cleaned.length || limit <= 0) return [];
      return withReadOnlyDb([], db => {
        const results: LocalCatalogCandidateTrack[] = [];
        const seen = new Set<string>();
        const perArtist = Math.max(4, Math.ceil(limit / cleaned.length) + 2);
        const stmt = db.prepare(`
          SELECT t.id, t.asset_id, t.data AS track_data, a.relative,
                 o.data AS obs_data, ov.data AS override_data
          FROM local_catalog_observations o
          JOIN local_catalog_tracks t ON t.id = o.track_id
          JOIN local_catalog_assets a ON a.id = t.asset_id
          LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
          WHERE o.data LIKE ?
          LIMIT ?
        `);
        for (const artist of cleaned) {
          const pattern = `%${artist.replace(/[%_]/gu, '')}%`;
          const rows = stmt.all(pattern, perArtist) as Array<{
            id: string;
            asset_id: string;
            track_data: string;
            relative: string;
            obs_data: string;
            override_data: string | null;
          }>;
          const gov = loadGovernanceState();
          for (const row of rows) {
            if (seen.has(row.id)) continue;
            const rawParsed = parseTrackRow(row);
            if (!rawParsed) continue;
            const parsed = applyGovernanceOverlay(rawParsed, gov.overlays.get(row.id), gov.durations.get(row.asset_id), gov.pinnedPrimaryDirs);
            if (!parsed) continue;
            seen.add(row.id);
            results.push(parsed);
            if (results.length >= limit) return results;
          }
        }
        return results;
      });
    },

    findByDecade(years, excludeArtists, limit) {
      const validYears = years.filter(y => Number.isSafeInteger(y) && y >= 1950 && y <= 2030);
      if (!validYears.length || limit <= 0) return [];
      const decades = [...new Set(validYears.map(y => Math.floor(y / 10) * 10))].slice(0, 3);
      return withReadOnlyDb([], db => {
        const results: LocalCatalogCandidateTrack[] = [];
        const seen = new Set<string>();
        const stmt = db.prepare(`
          SELECT t.id, t.asset_id, t.data AS track_data, a.relative,
                 o.data AS obs_data, ov.data AS override_data
          FROM local_catalog_observations o
          JOIN local_catalog_tracks t ON t.id = o.track_id
          JOIN local_catalog_assets a ON a.id = t.asset_id
          LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
          WHERE o.data LIKE ?
          LIMIT ?
        `);
        for (const decade of decades) {
          const prefix = String(decade).slice(0, 3); // e.g. "199" for 1990s
          const rows = stmt.all(`%"year":"${prefix}%`, Math.max(12, limit * 2)) as Array<{
            id: string;
            asset_id: string;
            track_data: string;
            relative: string;
            obs_data: string;
            override_data: string | null;
          }>;
          const gov = loadGovernanceState();
          for (const row of rows) {
            if (seen.has(row.id)) continue;
            const rawParsed = parseTrackRow(row);
            if (!rawParsed) continue;
            const parsed = applyGovernanceOverlay(rawParsed, gov.overlays.get(row.id), gov.durations.get(row.asset_id), gov.pinnedPrimaryDirs);
            if (!parsed) continue;
            if (parsed.artists.some(a => excludeArtists.has(a.toLocaleLowerCase()))) continue;
            seen.add(row.id);
            results.push(parsed);
            if (results.length >= limit) return results;
          }
        }
        return results;
      });
    },

    sampleDeepCuts(limit, seedHash) {
      if (limit <= 0) return [];
      return withReadOnlyDb([], db => {
        const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM local_catalog_tracks').get() as { cnt: number } | undefined;
        const total = countRow?.cnt ?? 0;
        if (total === 0) return [];
        const stride = Math.max(1, Math.floor(total / Math.max(limit * 3, 24)));
        const startOffset = Math.abs(seedHash) % Math.max(1, total - Math.min(total, limit * 2));
        const rows = db
          .prepare(`
            SELECT t.id, t.asset_id, t.data AS track_data, a.relative,
                   o.data AS obs_data, ov.data AS override_data
            FROM local_catalog_tracks t
            JOIN local_catalog_assets a ON a.id = t.asset_id
            JOIN local_catalog_observations o ON o.track_id = t.id
            LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
            LIMIT ? OFFSET ?
          `)
          .all(Math.min(limit * 3, 90), startOffset) as Array<{
            id: string;
            asset_id: string;
            track_data: string;
            relative: string;
            obs_data: string;
            override_data: string | null;
          }>;

        const gov = loadGovernanceState();
        const results: LocalCatalogCandidateTrack[] = [];
        for (let i = 0; i < rows.length && results.length < limit; i += Math.max(1, Math.min(stride, 3))) {
          const row = rows[i]!;
          const rawParsed = parseTrackRow(row);
          if (!rawParsed) continue;
          const parsed = applyGovernanceOverlay(rawParsed, gov.overlays.get(row.id), gov.durations.get(row.asset_id), gov.pinnedPrimaryDirs);
          if (parsed) results.push(parsed);
        }
        return results;
      });
    },
  };
}
