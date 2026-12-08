import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
  rootPath?: string;
  relativePath?: string;
}

export interface LocalCatalogRecallPort {
  findByArtists(artistNames: readonly string[], limit: number): LocalCatalogCandidateTrack[];
  findByDecade(years: readonly number[], excludeArtists: ReadonlySet<string>, limit: number): LocalCatalogCandidateTrack[];
  sampleDeepCuts(limit: number, seedHash: number): LocalCatalogCandidateTrack[];
  listAllPlayableTracks?(): readonly LocalCatalogCandidateTrack[];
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

/**
 * 严格只读访问 collection.v1.sqlite 的本地元数据召回器。
 * 绝不写入、绝不修改 schema、绝不触碰磁带表；数据库不存在或被锁时静默降级返回空集。
 */
export function createReadOnlyLocalCatalogReader(collectionDbPath: string): LocalCatalogRecallPort {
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
  } | null = null;
  const PLAYABLE_CACHE_TTL_MS = 5 * 60 * 1000;

  return {
    listAllPlayableTracks() {
      return withReadOnlyDb([], db => {
        const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM local_catalog_tracks').get() as { cnt: number } | undefined;
        const total = countRow?.cnt ?? 0;
        const now = Date.now();
        if (cachedPlayable && cachedPlayable.trackCount === total && now - cachedPlayable.fetchedAt < PLAYABLE_CACHE_TTL_MS) {
          return cachedPlayable.items;
        }
        if (total === 0) {
          cachedPlayable = { trackCount: 0, fetchedAt: now, items: [] };
          return [];
        }

        // 读取根目录路径映射（source_roots + local_catalog_roots），若表不存在则优雅降级
        const rootPathByCatalogRootId = new Map<string, string>();
        try {
          const rootRows = db.prepare(`
            SELECT lcr.id AS catalog_root_id, sr.data AS sr_data
            FROM local_catalog_roots lcr
            JOIN source_roots sr ON sr.id = lcr.source_root_id
          `).all() as Array<{ catalog_root_id: string; sr_data: string }>;
          for (const rr of rootRows) {
            const parsed = safeJson<{ path?: string }>(rr.sr_data, {});
            if (typeof parsed.path === 'string' && parsed.path.trim()) {
              rootPathByCatalogRootId.set(rr.catalog_root_id, parsed.path.trim());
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
        for (const row of rows) {
          const parsed = parseTrackRow({
            ...row,
            root_path: row.catalog_root_id ? (rootPathByCatalogRootId.get(row.catalog_root_id) ?? null) : null,
          });
          if (!parsed || !parsed.playableDirect || parsed.isCueSegment) continue;
          items.push(parsed);
        }
        cachedPlayable = { trackCount: total, fetchedAt: now, items };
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
          for (const row of rows) {
            if (seen.has(row.id)) continue;
            const parsed = parseTrackRow(row);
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
          for (const row of rows) {
            if (seen.has(row.id)) continue;
            const parsed = parseTrackRow(row);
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

        const results: LocalCatalogCandidateTrack[] = [];
        for (let i = 0; i < rows.length && results.length < limit; i += Math.max(1, Math.min(stride, 3))) {
          const parsed = parseTrackRow(rows[i]!);
          if (parsed) results.push(parsed);
        }
        return results;
      });
    },
  };
}
