import { foldTraditionalChinese } from '../smart-playlist/engine.js';
import { matchingStyle, libraryBindings, openFileEvidencePointReader, type FileEvidencePointReader } from '../governance/catalog-evidence.js';
import { normalizeRawGenreList, isPrimaryGenreCode, type LanguageCode, type MousaRecentLocalAlbum, type MousaRecordingLanguage, type PrimaryGenreCode } from '@music-bridge/contracts';
import type { SemanticInsightLookup, TrackSemanticInsightLite } from '../music-analysis/music-analysis-service.js';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { access, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractAlbumAndEdition } from '../governance/path-metadata-parser.js';
import type {
  ArtworkOverrideRecord,
  LibraryGovernanceStore,
  TrackGovernanceOverlayRecord,
} from '../governance/store.js';
import { audiophileEditionPriority } from './local-channel-recommender.js';
import { computeRecordingIdentity } from './recording-identity.js';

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
  primaryGenre?: PrimaryGenreCode;
  language?: LanguageCode;
  semanticTags?: readonly string[];
  vocalType?: string;
  dynamicRangeDb?: number;
}

export interface LocalCatalogRelativeHint {
  isCueSegment?: boolean | undefined;
  year?: number | undefined;
  title?: string | undefined;
  artists?: readonly string[] | undefined;
  album?: string | undefined;
  durationMs?: number | undefined;
}

export interface LocalTrackMatchQuery {
  title: string;
  artists: readonly string[];
  album?: string;
  durationMs?: number;
  versionMarkers?: readonly string[];
}

export interface LocalTrackMatchIndex {
  readonly byFoldedTitleArtist: ReadonlyMap<string, readonly LocalCatalogCandidateTrack[]>;
}

const MATCH_STRIP_BRACKET_RE = /\s*[\(\[（【][^)\]）】]{1,48}[\)\]）】]\s*/gu;
const MATCH_PUNCT_RE = /[\s\-_.,'"!?·•/\\:：;；~～`]+/gu;
const LOCAL_MATCH_MAX_DURATION_DELTA_MS = 12_000;

function foldMatchToken(raw: string): string {
  return foldTraditionalChinese(raw)
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(MATCH_STRIP_BRACKET_RE, ' ')
    .replace(MATCH_PUNCT_RE, '')
    .trim();
}

function foldedTitleArtistKeys(title: string, artists: readonly string[]): string[] {
  const foldedTitle = foldMatchToken(title);
  if (!foldedTitle) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const a of artists) {
    const foldedArtist = foldMatchToken(a);
    if (!foldedArtist) continue;
    const key = `${foldedTitle}\0${foldedArtist}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function sameVersionMarkers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  const setB = new Set(b);
  return a.every(m => setB.has(m));
}

function rankLocalMatchEdition(
  cand: LocalCatalogCandidateTrack,
  query: LocalTrackMatchQuery,
): number {
  let score = audiophileEditionPriority(cand);
  if (cand.isPinnedPrimary) score += 100;
  if (cand.playableDirect && !cand.isCueSegment) score += 40;
  if (query.album && cand.album) {
    const qa = foldMatchToken(query.album);
    const ca = foldMatchToken(cand.album);
    if (qa && ca && (qa === ca || qa.includes(ca) || ca.includes(qa))) {
      score += 30;
    }
  }
  if (query.durationMs && query.durationMs > 0 && cand.durationMs && cand.durationMs > 0) {
    const delta = Math.abs(query.durationMs - cand.durationMs);
    score += Math.max(0, 18 - Math.floor(delta / 1000));
  }
  return score;
}

/** 构建本地直放曲库 O(1) 轻量匹配索引（零全库 SHA-256 哈希，15 万曲 ~200ms 内完成建表）。 */
export function buildLocalTrackMatchIndex(items: readonly LocalCatalogCandidateTrack[]): LocalTrackMatchIndex {
  const byFoldedTitleArtist = new Map<string, LocalCatalogCandidateTrack[]>();
  for (const item of items) {
    if (!item.playableDirect || item.isCueSegment) continue;
    for (const key of foldedTitleArtistKeys(item.title, item.artists)) {
      const list = byFoldedTitleArtist.get(key);
      if (list) list.push(item);
      else byFoldedTitleArtist.set(key, [item]);
    }
  }
  return { byFoldedTitleArtist };
}

/** 严格按录音版本、繁简归一化与 ±12s 时长容差在本地曲库择优匹配最高规格无损原件。 */
export function matchTrackInLocalIndex(
  index: LocalTrackMatchIndex,
  query: LocalTrackMatchQuery,
): LocalCatalogCandidateTrack | undefined {
  const keys = foldedTitleArtistKeys(query.title, query.artists);
  if (keys.length === 0) return undefined;

  const pool = new Map<string, LocalCatalogCandidateTrack>();
  for (const key of keys) {
    for (const hit of index.byFoldedTitleArtist.get(key) ?? []) {
      pool.set(hit.trackId, hit);
    }
  }
  if (pool.size === 0) return undefined;

  const qIdent = computeRecordingIdentity({
    title: query.title,
    artists: query.artists,
    ...(query.durationMs ? { durationMs: query.durationMs } : {}),
  });
  const expectedMarkers = query.versionMarkers ? [...query.versionMarkers] : qIdent.versionMarkers;

  let best: LocalCatalogCandidateTrack | undefined;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const cand of pool.values()) {
    const cIdent = computeRecordingIdentity({
      title: cand.title,
      artists: cand.artists,
      ...(cand.durationMs ? { durationMs: cand.durationMs } : {}),
    });
    // 严格防串版：录音室原版绝不误配为 Live / Remix / 伴奏 / 不同语种版
    if (!sameVersionMarkers(expectedMarkers, cIdent.versionMarkers)) continue;
    if (query.durationMs && query.durationMs > 0 && cand.durationMs && cand.durationMs > 0) {
      if (Math.abs(query.durationMs - cand.durationMs) > LOCAL_MATCH_MAX_DURATION_DELTA_MS) continue;
    }
    const score = rankLocalMatchEdition(cand, query);
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

interface RecordingTags {
  primaryGenre?:string;
  genreConfidence?:number;
  explicitLanguage?:MousaRecordingLanguage;
}
export interface LocalCatalogRecallPort {
  trackById?(trackId: string): LocalCatalogCandidateTrack | undefined;
  recordingTags?(trackId:string):RecordingTags | undefined;
  findByArtists(artistNames: readonly string[], limit: number): LocalCatalogCandidateTrack[];
  findByDecade(years: readonly number[], excludeArtists: ReadonlySet<string>, limit: number): LocalCatalogCandidateTrack[];
  sampleDeepCuts(limit: number, seedHash: number): LocalCatalogCandidateTrack[];
  listAllPlayableTracks?(): readonly LocalCatalogCandidateTrack[];
  /** 本地优先高精度匹配：将任意歌曲（如网易云协同候选/心动种子）毫秒级映射至本地 NAS 最高规格无损原件。 */
  matchTrackToLocal?(query: LocalTrackMatchQuery): LocalCatalogCandidateTrack | undefined;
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
  getArtworkBatchAsync?(request: {
    hashes?: readonly string[] | undefined;
    trackIds?: readonly string[] | undefined;
  }): Promise<Record<string, string>>;
  listRecentlyAddedAlbums?(limit: number): MousaRecentLocalAlbum[];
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
  duration: { durationMs: number } | undefined,
  pinnedPrimaryDirs?: ReadonlySet<string>,
  semantic?: TrackSemanticInsightLite | undefined,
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
  const primaryGenre = overlay?.primaryGenre && isPrimaryGenreCode(overlay.primaryGenre)
    ? overlay.primaryGenre
    : undefined;
  const language = overlay?.language ? (overlay.language as LanguageCode) : undefined;
  return {
    ...track,
    title,
    artists: artists.length ? artists : ['未知艺人'],
    ...(album ? { album } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(editionLabel ? { editionLabel } : {}),
    ...(isPinnedPrimary ? { isPinnedPrimary: true } : {}),
    ...(primaryGenre ? { primaryGenre } : {}),
    ...(language ? { language } : {}),
    ...(semantic?.semanticTags.length ? { semanticTags: semantic.semanticTags } : {}),
    ...(semantic?.vocalType && semantic.vocalType !== 'unknown' ? { vocalType: semantic.vocalType } : {}),
    ...(semantic?.dynamicRangeDb !== null && semantic?.dynamicRangeDb !== undefined ? { dynamicRangeDb: semantic.dynamicRangeDb } : {}),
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
  getSemanticInsights?: () => SemanticInsightLookup | null | undefined,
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

  const noSuppression = new Set<string>();
  const suppressedIds = () => governanceStore?.getSuppressedTrackIds() ?? noSuppression;
  let cachedPlayable: {
    suppressed: ReadonlySet<string>;
    trackCount: number;
    fetchedAt: number;
    items: readonly LocalCatalogCandidateTrack[];
    trackArtworkById: ReadonlyMap<string, string>;
    trackOverrideCoverPathById: ReadonlyMap<string, string>;
    matchIndex?: LocalTrackMatchIndex;
  } | null = null;
  const PLAYABLE_CACHE_TTL_MS = 30 * 60 * 1000;

  let cachedPinnedPrimaryDirs: { fetchedAt: number; dirs: Set<string> } | null = null;

  function getCachedPinnedPrimaryDirs(): Set<string> {
    if (!governanceStore) return new Set();
    const now = Date.now();
    if (cachedPinnedPrimaryDirs && now - cachedPinnedPrimaryDirs.fetchedAt < PLAYABLE_CACHE_TTL_MS) {
      return cachedPinnedPrimaryDirs.dirs;
    }
    try {
      const dirs = governanceStore.getPinnedPrimaryDirKeys();
      cachedPinnedPrimaryDirs = { fetchedAt: now, dirs };
      return dirs;
    } catch {
      return new Set();
    }
  }

  function loadGovernanceForSubset(
    trackIds: readonly string[],
    assetIds: readonly string[],
  ): {
    overlays: Map<string, TrackGovernanceOverlayRecord>;
    durations: Map<string, { durationMs: number }>;
    pinnedPrimaryDirs: Set<string>;
  } {
    if (!governanceStore || (trackIds.length === 0 && assetIds.length === 0)) {
      return { overlays: new Map(), durations: new Map(), pinnedPrimaryDirs: new Set() };
    }
    try {
      const uniqueTrackIds = new Set(trackIds);
      const uniqueAssetIds = [...new Set(assetIds)];
      const overlays = uniqueTrackIds.size > 0 ? governanceStore.getAllOverlays(uniqueTrackIds) : new Map<string, TrackGovernanceOverlayRecord>();
      const durations = new Map<string, { durationMs: number }>();
      for (let i = 0; i < uniqueAssetIds.length; i += 500) {
        for (const [aid, ms] of governanceStore.pageDurations(uniqueAssetIds.slice(i, i + 500))) {
          durations.set(aid, { durationMs: ms });
        }
      }
      return { overlays, durations, pinnedPrimaryDirs: getCachedPinnedPrimaryDirs() };
    } catch {
      return { overlays: new Map(), durations: new Map(), pinnedPrimaryDirs: new Set() };
    }
  }

  function loadGovernanceState(): {
    overlays: Map<string, TrackGovernanceOverlayRecord>;
    durations: Map<string, { durationMs: number }>;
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
        pinnedPrimaryDirs: getCachedPinnedPrimaryDirs(),
      };
    } catch {
      return { overlays: new Map(), durations: new Map(), artworkOverrides: new Map(), pinnedPrimaryDirs: new Set() };
    }
  }

  async function readOverrideCoverAsDataUrlAsync(filePath: string): Promise<string | undefined> {
    try {
      await access(filePath);
      const buf = await readFile(filePath);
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

  async function findSafeFolderCoverPathAsync(rootPath: string, relative: string): Promise<string | undefined> {
    try {
      if (!rootPath) return undefined;
      const rootReal = await realpath(rootPath);
      const dir = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
      const parentDir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
      const candidateDirs = [dir];
      if (parentDir && /^(?:cd|disc|disk|vol\.?)\s*\d+$/iu.test(path.basename(dir))) {
        candidateDirs.push(parentDir);
      }
      for (const relDir of candidateDirs) {
        const targetDir = relDir ? path.join(rootPath, relDir) : rootPath;
        let targetReal: string;
        try {
          targetReal = await realpath(targetDir);
        } catch {
          continue;
        }
        if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${path.sep}`)) continue;
        const entries = await readdir(targetReal, { withFileTypes: true });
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
        const fileReal = await realpath(fullPath);
        if (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}${path.sep}`)) continue;
        return fileReal;
      }
      return undefined;
    } catch {
      return undefined;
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
    albumNorm:string;
    year?:number;
    durationMs?: number;
  }

  const normalizeDisambigText = (raw: string | undefined): string =>
    (raw ?? '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s._\-'"`·•,，。!！?？:：;；/\\&()（）[\]【】]+/gu, '')
      .trim();

  // 统一简繁和明确的合唱分隔符。逐位比对完整名单，保留顺序及版本字样。
  const artistCredit = (names:readonly string[]) => names
    .flatMap(name=>name.split(/\s*[、，]\s*|\s+&\s+/u))
    .map(name=>normalizeDisambigText(foldTraditionalChinese(name))).filter(Boolean).join('\0');

  interface PointLookupSchema {
    trackCount: number;
    fetchedAt: number;
    unauthorizedSourceRoots: Set<string>;
    activeRoots: Map<string, boolean>;
    authorizedActiveRootIds: string[];
    hasAssetData: boolean;
    hasRootId: boolean;
    hasSourceRootId: boolean;
    hasObservations: boolean;
    hasOverrides: boolean;
  }

  let cachedSchema: PointLookupSchema | null = null;
  const pointHasTrackCache = new Map<string, boolean>();
  const pointTagsCache = new Map<string, RecordingTags | null>();
  const pointByRelativeCache = new Map<string, RelativeIndexCandidate[]>();

  function clearPointCaches(): void {
    cachedSchema = null;
    pointHasTrackCache.clear();
    pointTagsCache.clear();
    pointByRelativeCache.clear();
  }

  // 同一轮微任务内复用单条只读连接与点查证据句柄，绝不为了几百首候选全表扫描 15 万行。
  interface TurnContext {
    db: DatabaseSync | null;
    evReader: FileEvidencePointReader | null;
    schema: PointLookupSchema | null;
    checkedCount: boolean;
  }
  let turnCtx: TurnContext | null = null;

  function ensureTurnContext(): TurnContext {
    if (turnCtx) return turnCtx;
    const ctx: TurnContext = { db: null, evReader: null, schema: null, checkedCount: false };
    turnCtx = ctx;
    queueMicrotask(() => {
      if (turnCtx === ctx) turnCtx = null;
      try { ctx.evReader?.close(); } catch { /* ignore */ }
      try { ctx.db?.close(); } catch { /* ignore */ }
    });
    if (!collectionDbPath || !existsSync(collectionDbPath)) return ctx;
    try {
      const db = new DatabaseSync(collectionDbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      ctx.db = db;
    } catch {
      return ctx;
    }
    return ctx;
  }

  function ensureTurnSchema(ctx: TurnContext): PointLookupSchema | null {
    if (ctx.schema) return ctx.schema;
    const db = ctx.db;
    if (!db) return null;
    const now = Date.now();
    let total = cachedSchema?.trackCount ?? 0;
    if (!ctx.checkedCount) {
      ctx.checkedCount = true;
      try {
        const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM local_catalog_tracks').get() as { cnt: number } | undefined;
        total = countRow?.cnt ?? 0;
      } catch {
        return null;
      }
      if (cachedSchema && (cachedSchema.trackCount !== total || now - cachedSchema.fetchedAt >= PLAYABLE_CACHE_TTL_MS)) {
        clearPointCaches();
      }
    }
    if (cachedSchema) {
      ctx.schema = cachedSchema;
      return cachedSchema;
    }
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
    const activeRoots = libraryBindings(db);
    const assetCols = db.prepare('PRAGMA table_info(local_catalog_assets)').all() as Array<{ name: string }>;
    const hasAssetData = assetCols.some(c => c.name === 'data');
    const hasRootId = assetCols.some(c => c.name === 'root_id');
    const hasSourceRootId = assetCols.some(c => c.name === 'source_root_id');
    const hasObservations = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_catalog_observations'").get(),
    );
    const hasOverrides = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_catalog_overrides'").get(),
    );
    const authorizedActiveRootIds: string[] = [];
    if (hasRootId) {
      try {
        const hasCatalogRoots = Boolean(
          db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_catalog_roots'").get(),
        );
        if (hasCatalogRoots) {
          const rootRows = db.prepare('SELECT id, source_root_id FROM local_catalog_roots').all() as Array<{
            id: string;
            source_root_id: string | null;
          }>;
          for (const rr of rootRows) {
            if (rr.source_root_id && unauthorizedSourceRoots.has(rr.source_root_id)) continue;
            if (activeRoots.get(rr.id) === false) continue;
            authorizedActiveRootIds.push(rr.id);
          }
        }
      } catch {
        // Fallback to un-rooted relative query if table absent
      }
    }
    const schema: PointLookupSchema = {
      trackCount: total,
      fetchedAt: now,
      unauthorizedSourceRoots,
      activeRoots,
      authorizedActiveRootIds,
      hasAssetData,
      hasRootId,
      hasSourceRootId,
      hasObservations,
      hasOverrides,
    };
    cachedSchema = schema;
    ctx.schema = schema;
    return schema;
  }

  function pointHasTrackId(trackId: string): boolean {
    if (!trackId || suppressedIds().has(trackId)) return false;
    const ctx = ensureTurnContext();
    const schema = ensureTurnSchema(ctx);
    if (!ctx.db || !schema || schema.trackCount === 0) return false;
    const cached = pointHasTrackCache.get(trackId);
    if (cached !== undefined) return cached;
    let found = false;
    try {
      const row = ctx.db.prepare(`
        SELECT ${schema.hasRootId ? 'a.root_id' : 'NULL'} AS root_id,
               ${schema.hasSourceRootId ? 'a.source_root_id' : 'NULL'} AS source_root_id
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
        WHERE t.id = ?
      `).get(trackId) as { root_id: string | null; source_root_id: string | null } | undefined;
      if (row) {
        const blockedByAuth = Boolean(row.source_root_id && schema.unauthorizedSourceRoots.has(row.source_root_id));
        const blockedByActive = Boolean(row.root_id && schema.activeRoots.get(row.root_id) === false);
        found = !blockedByAuth && !blockedByActive;
      }
    } catch {
      found = false;
    }
    if (pointHasTrackCache.size >= 16_384) pointHasTrackCache.clear();
    pointHasTrackCache.set(trackId, found);
    return found;
  }

  function pointRecordingTags(trackId: string): RecordingTags | undefined {
    if (!trackId) return undefined;
    const ctx = ensureTurnContext();
    const schema = ensureTurnSchema(ctx);
    if (!ctx.db || !schema || schema.trackCount === 0) return undefined;
    if (pointTagsCache.has(trackId)) {
      return pointTagsCache.get(trackId) ?? undefined;
    }
    let result: RecordingTags | null = null;
    try {
      const row = ctx.db.prepare(`
        SELECT t.id, t.asset_id, t.data AS track_data, a.relative,
               ${schema.hasAssetData ? "json_extract(a.data,'$.fileRevision')" : 'NULL'} AS file_revision,
               ${schema.hasRootId ? 'a.root_id' : 'NULL'} AS root_id,
               ${schema.hasSourceRootId ? 'a.source_root_id' : 'NULL'} AS source_root_id,
               ${schema.hasObservations ? '(SELECT o.data FROM local_catalog_observations o WHERE o.track_id = t.id ORDER BY o.rowid DESC LIMIT 1)' : 'NULL'} AS obs_data,
               ${schema.hasObservations ? '(SELECT MAX(o.rowid) FROM local_catalog_observations o WHERE o.track_id = t.id)' : 'NULL'} AS obs_id
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
        WHERE t.id = ?
      `).get(trackId) as {
        id: string;
        asset_id: string;
        track_data: string;
        relative: string | null;
        file_revision: string | null;
        root_id: string | null;
        source_root_id: string | null;
        obs_data: string | null;
        obs_id: number | null;
      } | undefined;
      if (row && row.relative) {
        const blockedByAuth = Boolean(row.source_root_id && schema.unauthorizedSourceRoots.has(row.source_root_id));
        const blockedByActive = Boolean(row.root_id && schema.activeRoots.get(row.root_id) === false);
        if (!blockedByAuth && !blockedByActive) {
          const isSegment = row.track_data.includes('"segment":{');
          const obs = safeJson<{ fields?: Record<string, unknown> }>(row.obs_data, {});
          const fields = obs.fields ?? {};
          let fileEv: ReturnType<FileEvidencePointReader['get']>;
          if (governanceStore) {
            if (!ctx.evReader) ctx.evReader = openFileEvidencePointReader(governanceStore.dbPath);
            const rawEv = ctx.evReader.get(row.id);
            if (rawEv && rawEv.asset === row.asset_id && rawEv.revision === row.file_revision) {
              fileEv = rawEv;
            }
          }
          const values = Array.isArray(fields.genres)
            ? fields.genres.filter((v): v is string => typeof v === 'string')
            : typeof fields.genre === 'string'
              ? [fields.genre]
              : fileEv?.genres;
          const embedded = values?.length ? normalizeRawGenreList(values) : undefined;
          const ov = governanceStore ? governanceStore.getAllOverlays(new Set([row.id])).get(row.id) : undefined;
          const locked = ov && ov.primaryGenre && (ov.genreSource === 'manual' || ov.genreSource === 'online_db')
            ? {
                primaryGenre: ov.primaryGenre,
                manual: ov.genreSource === 'manual',
                ...(ov.genreSource === 'manual' && ov.language ? { language: ov.language } : {}),
              }
            : undefined;
          let hasOverride = false;
          if (fileEv?.style && !isSegment && schema.hasOverrides) {
            hasOverride = Boolean(
              ctx.db.prepare('SELECT 1 FROM local_catalog_overrides WHERE track_id = ? LIMIT 1').get(row.id),
            );
          }
          const support = fileEv?.style && !isSegment && !hasOverride && fileEv.style.root === row.root_id
            && fileEv.style.relative === row.relative && fileEv.style.observation === row.obs_id
            ? matchingStyle(fileEv.style, ov)
            : undefined;
          const primaryGenre = locked?.manual ? locked.primaryGenre : embedded?.primaryGenre ?? locked?.primaryGenre ?? support?.primaryGenre;
          const language = locked?.language ?? embedded?.language;
          const explicitLanguage = language === 'zh-cmn' ? 'zh' : language === 'zh-yue' ? 'yue'
            : language === 'en' || language === 'ja' || language === 'instrumental' ? language : undefined;
          if (primaryGenre || explicitLanguage) {
            result = {
              ...(isPrimaryGenreCode(primaryGenre)
                ? { primaryGenre, genreConfidence: locked?.manual ? 1 : embedded?.primaryGenre ? embedded.confidence : locked ? 0.88 : support?.confidence ?? 0.88 }
                : {}),
              ...(explicitLanguage ? { explicitLanguage } : {}),
            };
          }
        }
      }
    } catch {
      result = null;
    }
    if (pointTagsCache.size >= 8_192) pointTagsCache.clear();
    pointTagsCache.set(trackId, result);
    return result ?? undefined;
  }

  function pointCandidatesByRelative(relativePath: string): RelativeIndexCandidate[] {
    if (!relativePath) return [];
    const ctx = ensureTurnContext();
    const schema = ensureTurnSchema(ctx);
    if (!ctx.db || !schema || schema.trackCount === 0) return [];
    const nfc = relativePath.normalize('NFC');
    const cached = pointByRelativeCache.get(relativePath) ?? pointByRelativeCache.get(nfc);
    if (cached) return cached;

    const relVariants = [...new Set([relativePath, nfc, relativePath.normalize('NFD')])];
    const relPlaceholders = relVariants.map(() => '?').join(', ');
    let rows: Array<{
      id: string;
      asset_id: string;
      track_data: string;
      relative: string;
      root_id: string | null;
      source_root_id: string | null;
      obs_data: string | null;
    }> = [];
    try {
      const obsSelect = schema.hasObservations
        ? '(SELECT o.data FROM local_catalog_observations o WHERE o.track_id = t.id ORDER BY o.rowid DESC LIMIT 1) AS obs_data'
        : 'NULL AS obs_data';
      const rootSelect = `${schema.hasRootId ? 'a.root_id' : 'NULL'} AS root_id, ${schema.hasSourceRootId ? 'a.source_root_id' : 'NULL'} AS source_root_id`;
      if (schema.hasRootId && schema.authorizedActiveRootIds.length > 0) {
        const rootPlaceholders = schema.authorizedActiveRootIds.map(() => '?').join(', ');
        rows = ctx.db.prepare(`
          SELECT t.id, t.asset_id, t.data AS track_data, a.relative, ${rootSelect}, ${obsSelect}
          FROM local_catalog_assets a
          JOIN local_catalog_tracks t ON t.asset_id = a.id
          WHERE a.root_id IN (${rootPlaceholders}) AND a.relative IN (${relPlaceholders})
        `).all(...schema.authorizedActiveRootIds, ...relVariants) as typeof rows;
      } else {
        rows = ctx.db.prepare(`
          SELECT t.id, t.asset_id, t.data AS track_data, a.relative, ${rootSelect}, ${obsSelect}
          FROM local_catalog_assets a
          JOIN local_catalog_tracks t ON t.asset_id = a.id
          WHERE a.relative IN (${relPlaceholders})
        `).all(...relVariants) as typeof rows;
      }
    } catch {
      rows = [];
    }

    const list: RelativeIndexCandidate[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.source_root_id && schema.unauthorizedSourceRoots.has(row.source_root_id)) continue;
      if (row.root_id && schema.activeRoots.get(row.root_id) === false) continue;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      const isSegment = row.track_data.includes('"segment":{');
      const obs = safeJson<{ fields?: Record<string, unknown> }>(row.obs_data, {});
      const fields = obs.fields ?? {};
      const rawTitle = typeof fields.title === 'string' ? fields.title : '';
      const rawArtists = Array.isArray(fields.artists)
        ? fields.artists.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        : [];
      const rawArtist =
        rawArtists[0] ??
        (typeof fields.artist === 'string' ? fields.artist : '') ??
        (typeof fields.albumArtist === 'string' ? fields.albumArtist : '');
      const durRaw = fields.durationMs ?? fields.duration_ms;
      const durationMs = typeof durRaw === 'number' && Number.isFinite(durRaw) && durRaw > 0 ? Math.round(durRaw) : undefined;
      list.push({
        trackId: row.id,
        assetId: row.asset_id,
        isSegment,
        titleNorm: normalizeDisambigText(foldTraditionalChinese(rawTitle)),
        artistNorm: artistCredit(rawArtists.length ? rawArtists : [rawArtist]),
        albumNorm: normalizeDisambigText(foldTraditionalChinese(typeof fields.album === 'string' ? fields.album : '')),
        ...(/^[12][0-9]{3}$/u.test(String(fields.year)) ? { year: Number(fields.year) } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    }
    if (pointByRelativeCache.size >= 4_096) pointByRelativeCache.clear();
    pointByRelativeCache.set(relativePath, list);
    if (nfc !== relativePath) pointByRelativeCache.set(nfc, list);
    return list;
  }

  return {
    invalidateCache() {
      cachedPlayable = null;
      cachedArtworkBindings = null;
      cachedPinnedPrimaryDirs = null;
      clearPointCaches();
      if (turnCtx) {
        try { turnCtx.evReader?.close(); } catch { /* ignore */ }
        try { turnCtx.db?.close(); } catch { /* ignore */ }
        turnCtx = null;
      }
    },

    // 仅精确读取实际播放的本地曲目。已撤权的根、整轨母带和分轨均不能靠标题猜测。
    trackById(trackId) {
      if (!pointHasTrackId(trackId)) return undefined;
      const ctx = ensureTurnContext();
      const schema = ensureTurnSchema(ctx);
      if (!ctx.db || !schema?.hasObservations) return undefined;
      const row = ctx.db.prepare(`
        SELECT t.id, t.asset_id, t.data AS track_data, a.relative,
               (SELECT o.data FROM local_catalog_observations o WHERE o.track_id = t.id ORDER BY o.rowid DESC LIMIT 1) AS obs_data,
               ${schema.hasOverrides ? '(SELECT v.data FROM local_catalog_overrides v WHERE v.track_id = t.id LIMIT 1)' : 'NULL'} AS override_data
        FROM local_catalog_tracks t JOIN local_catalog_assets a ON a.id = t.asset_id WHERE t.id = ?
      `).get(trackId) as Parameters<typeof parseTrackRow>[0] | undefined;
      if (!row?.relative || !row.obs_data) return undefined;
      const raw = parseTrackRow(row);
      if (!raw || raw.isCueSegment) return undefined;
      const gov = loadGovernanceForSubset([trackId], [raw.assetId]);
      return applyGovernanceOverlay(raw, gov.overlays.get(trackId), gov.durations.get(raw.assetId), gov.pinnedPrimaryDirs) ?? undefined;
    },

    recordingTags(trackId) {
      return suppressedIds().has(trackId) ? undefined : pointRecordingTags(trackId);
    },

    hasTrackId(trackId) {
      return pointHasTrackId(trackId);
    },

    resolveByRelativePath(relativePath, hint) {
      if (!relativePath) return null;
      const suppressed = suppressedIds();
      const rawList = pointCandidatesByRelative(relativePath).filter(row => !suppressed.has(row.trackId));
      if (!rawList || rawList.length === 0) return null;
      // Prefer non-segment full-file candidates (whole-disc parent or standalone single file)
      const nonSegments = rawList.filter(c => !c.isSegment);
      const pool = nonSegments.length > 0 ? nonSegments : rawList;

      // CUE 段的曲名与整轨标题不相同。整轨只允许唯一父文件，时长也不能拿单曲与整碟比较。
      const title=normalizeDisambigText(foldTraditionalChinese(hint?.title ?? ''));
      const artist=artistCredit(hint?.artists??[]);
      const album=normalizeDisambigText(foldTraditionalChinese(hint?.album ?? ''));
      const compatible=pool.filter(c=>{
        if (hint?.year && c.year && c.year!==hint.year) return false;
        if (album && c.albumNorm && c.albumNorm!==album) return false;
        if (hint?.isCueSegment) return !c.isSegment;
        if (title && c.titleNorm && c.titleNorm!==title) return false;
        if (artist && c.artistNorm && c.artistNorm!==artist) return false;
        if (hint?.durationMs && c.durationMs && Math.abs(c.durationMs-hint.durationMs)>2500) return false;
        return true;
      });
      const chosen=compatible.length===1 ? compatible[0] : undefined;
      if (pool.length>1 && (!chosen || !title || !artist || chosen.titleNorm!==title || chosen.artistNorm!==artist || hint?.isCueSegment)) return null;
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

    async getArtworkBatchAsync(request) {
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
      const overrideTasks: Array<{ tid: string; filePath: string }> = [];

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
          overrideTasks.push({ tid, filePath: overridePath });
          continue;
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

      // 异步读取覆盖封面，避免阻塞 Core 事件循环
      for (const { tid, filePath } of overrideTasks) {
        const overrideUrl = await readOverrideCoverAsDataUrlAsync(filePath);
        if (overrideUrl) {
          result[`track:${tid}`] = overrideUrl;
        } else {
          const loc = trackLocations.get(tid);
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

      // 异步磁盘目录封面回退（NAS SMB 不再阻塞 Roon 心跳与音频流）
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
            const coverPath = await findSafeFolderCoverPathAsync(loc.rootPath, loc.relative);
            url = coverPath ? ((await readOverrideCoverAsDataUrlAsync(coverPath)) ?? null) : null;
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
        const suppressed = suppressedIds();
        if (cachedPlayable && cachedPlayable.suppressed === suppressed && cachedPlayable.trackCount === total && now - cachedPlayable.fetchedAt < PLAYABLE_CACHE_TTL_MS) {
          return cachedPlayable.items;
        }
        if (total === 0) {
          cachedPlayable = {
            suppressed,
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
        const semanticLookup = getSemanticInsights?.() ?? null;

        // 读取根目录路径映射（source_roots + local_catalog_roots），并自动跳过被父根覆盖的重叠子根
        const rootPathByCatalogRootId = new Map<string, string>();
        const active=libraryBindings(db);
        const overlappedRootIds = new Set<string>([...active].filter(([,on])=>!on).map(([id])=>id));
        try {
          const rootRows = db.prepare(`
            SELECT lcr.id AS catalog_root_id, sr.data AS sr_data
            FROM local_catalog_roots lcr
            JOIN source_roots sr ON sr.id = lcr.source_root_id
          `).all() as Array<{ catalog_root_id: string; sr_data: string }>;
          for (const rr of rootRows) {
            const parsed = safeJson<{ path?: string; authorized?:boolean }>(rr.sr_data, {});
            if (parsed.authorized === false || active.get(rr.catalog_root_id) === false) {
              overlappedRootIds.add(rr.catalog_root_id);continue;
            }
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
          JOIN local_catalog_observations o ON o.rowid = (SELECT MAX(v.rowid) FROM local_catalog_observations v WHERE v.track_id=t.id)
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
          if (suppressed.has(row.id)) continue;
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
            semanticLookup?.bySourceId.get(row.id),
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
        cachedPlayable = { suppressed, trackCount: total, fetchedAt: now, items, trackArtworkById, trackOverrideCoverPathById };
        return items;
      });
    },

    matchTrackToLocal(query) {
      if (!query.title?.trim() || !query.artists?.length) return undefined;
      const items = this.listAllPlayableTracks?.() ?? [];
      if (items.length === 0) return undefined;
      if (cachedPlayable) {
        if (!cachedPlayable.matchIndex) {
          cachedPlayable.matchIndex = buildLocalTrackMatchIndex(cachedPlayable.items);
        }
        return matchTrackInLocalIndex(cachedPlayable.matchIndex, query);
      }
      return matchTrackInLocalIndex(buildLocalTrackMatchIndex(items), query);
    },

    findByArtists(artistNames, limit) {
      const cleaned = [...new Set(artistNames.map(a => a.trim()).filter(a => a.length >= 2))].slice(0, 8);
      if (!cleaned.length || limit <= 0) return [];
      return withReadOnlyDb([], db => {
        const rawMatches: LocalCatalogCandidateTrack[] = [];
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
            const rawParsed = parseTrackRow(row);
            if (!rawParsed) continue;
            seen.add(row.id);
            rawMatches.push(rawParsed);
            if (rawMatches.length >= limit * 2) break;
          }
          if (rawMatches.length >= limit * 2) break;
        }
        if (rawMatches.length === 0) return [];
        const suppressed = suppressedIds();
        const gov = loadGovernanceForSubset(
          rawMatches.map(t => t.trackId),
          rawMatches.map(t => t.assetId),
        );
        const results: LocalCatalogCandidateTrack[] = [];
        for (const rawParsed of rawMatches) {
          if (suppressed.has(rawParsed.trackId)) continue;
          const parsed = applyGovernanceOverlay(rawParsed, gov.overlays.get(rawParsed.trackId), gov.durations.get(rawParsed.assetId), gov.pinnedPrimaryDirs);
          if (!parsed) continue;
          results.push(parsed);
          if (results.length >= limit) break;
        }
        return results;
      });
    },

    findByDecade(years, excludeArtists, limit) {
      const validYears = years.filter(y => Number.isSafeInteger(y) && y >= 1950 && y <= 2030);
      if (!validYears.length || limit <= 0) return [];
      const decades = [...new Set(validYears.map(y => Math.floor(y / 10) * 10))].slice(0, 3);
      return withReadOnlyDb([], db => {
        const rawMatches: LocalCatalogCandidateTrack[] = [];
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
            const rawParsed = parseTrackRow(row);
            if (!rawParsed) continue;
            seen.add(row.id);
            rawMatches.push(rawParsed);
          }
        }
        if (rawMatches.length === 0) return [];
        const suppressed = suppressedIds();
        const gov = loadGovernanceForSubset(
          rawMatches.map(t => t.trackId),
          rawMatches.map(t => t.assetId),
        );
        const results: LocalCatalogCandidateTrack[] = [];
        for (const rawParsed of rawMatches) {
          if (suppressed.has(rawParsed.trackId)) continue;
          const parsed = applyGovernanceOverlay(rawParsed, gov.overlays.get(rawParsed.trackId), gov.durations.get(rawParsed.assetId), gov.pinnedPrimaryDirs);
          if (!parsed) continue;
          if (parsed.artists.some(a => excludeArtists.has(a.toLocaleLowerCase()))) continue;
          results.push(parsed);
          if (results.length >= limit) break;
        }
        return results;
      });
    },

    sampleDeepCuts(limit, seedHash) {
      if (limit <= 0) return [];
      return withReadOnlyDb([], db => {
        const bounds = db
          .prepare('SELECT COUNT(*) AS cnt, MIN(rowid) AS minId, MAX(rowid) AS maxId FROM local_catalog_tracks')
          .get() as { cnt: number; minId: number | null; maxId: number | null } | undefined;
        const total = bounds?.cnt ?? 0;
        if (!bounds || total === 0 || bounds.minId === null || bounds.maxId === null) return [];

        const minId = bounds.minId;
        const maxId = bounds.maxId;
        const span = Math.max(1, maxId - minId + 1);
        // U3: 跨全库均匀分桶抽样（不再截取连续 90 行单艺人合集），首轮严格限制每艺人至多 1 首
        const probeCount = Math.min(total, Math.max(limit * 4, 160));
        const probeStmt = db.prepare(`
          SELECT t.id, t.asset_id, t.data AS track_data, a.relative,
                 o.data AS obs_data, ov.data AS override_data
          FROM local_catalog_tracks t
          JOIN local_catalog_assets a ON a.id = t.asset_id
          JOIN local_catalog_observations o ON o.rowid = (SELECT MAX(v.rowid) FROM local_catalog_observations v WHERE v.track_id=t.id)
          LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
          WHERE t.rowid >= ?
          ORDER BY t.rowid ASC
          LIMIT 1
        `);

        const seenTrackIds = new Set<string>();
        const sampledRaw: LocalCatalogCandidateTrack[] = [];
        const phase = Math.abs(seedHash) % span;
        for (let i = 0; i < probeCount; i += 1) {
          const offsetInSpan = Math.floor((phase + (i * span) / probeCount) % span);
          const targetRowId = minId + offsetInSpan;
          const row = probeStmt.get(targetRowId) as
            | {
                id: string;
                asset_id: string;
                track_data: string;
                relative: string;
                obs_data: string;
                override_data: string | null;
              }
            | undefined;
          if (!row || seenTrackIds.has(row.id)) continue;
          seenTrackIds.add(row.id);
          const rawParsed = parseTrackRow(row);
          if (!rawParsed) continue;
          sampledRaw.push(rawParsed);
        }

        if (sampledRaw.length === 0) return [];
        const suppressed = suppressedIds();
        const gov = loadGovernanceForSubset(
          sampledRaw.map(t => t.trackId),
          sampledRaw.map(t => t.assetId),
        );
        const artistCounts = new Map<string, number>();
        const albumKeys = new Set<string>();
        const primaryPass: LocalCatalogCandidateTrack[] = [];
        const overflowPass: LocalCatalogCandidateTrack[] = [];

        for (const rawParsed of sampledRaw) {
          if (primaryPass.length >= limit) break;
          if (suppressed.has(rawParsed.trackId)) continue;
          const parsed = applyGovernanceOverlay(rawParsed, gov.overlays.get(rawParsed.trackId), gov.durations.get(rawParsed.assetId), gov.pinnedPrimaryDirs);
          if (!parsed) continue;
          const leadArtist = (parsed.artists[0] ?? 'unknown').trim().toLocaleLowerCase();
          const albKey = parsed.album ? `${leadArtist}::${parsed.album.trim().toLocaleLowerCase()}` : '';
          const cnt = artistCounts.get(leadArtist) ?? 0;
          if (cnt === 0 && (!albKey || !albumKeys.has(albKey))) {
            artistCounts.set(leadArtist, 1);
            if (albKey) albumKeys.add(albKey);
            primaryPass.push(parsed);
          } else if (cnt < 2 && overflowPass.length < limit) {
            overflowPass.push(parsed);
          }
        }

        if (primaryPass.length >= limit) return primaryPass.slice(0, limit);
        const results = [...primaryPass];
        for (const extra of overflowPass) {
          if (results.length >= limit) break;
          const leadArtist = (extra.artists[0] ?? 'unknown').trim().toLocaleLowerCase();
          const cnt = artistCounts.get(leadArtist) ?? 0;
          if (cnt >= 2) continue;
          artistCounts.set(leadArtist, cnt + 1);
          results.push(extra);
        }
        return results;
      });
    },

    listRecentlyAddedAlbums(limit = 20): MousaRecentLocalAlbum[] {
      const safeLimit = Math.max(1, Math.min(60, Math.floor(limit || 20)));
      return withReadOnlyDb<MousaRecentLocalAlbum[]>([], db => {
        // 1. 仅限当前有效且已授权的 library 根
        const rootLabels = new Map<string, string>();
        const activeRootIds = new Set<string>();
        const unauthorizedSourceRoots = new Set<string>();
        try {
          for (const sr of db.prepare('SELECT id, data FROM source_roots').all() as Array<{ id: string; data: string }>) {
            const parsed = safeJson<{ authorizationState?: string; path?: string; rootPath?: string; label?: string }>(sr.data, {});
            if (parsed.authorizationState && parsed.authorizationState !== 'authorized') {
              unauthorizedSourceRoots.add(sr.id);
            }
          }
          for (const r of db.prepare('SELECT r.id, r.source_root_id, r.data, sr.data AS sr_data FROM local_catalog_roots r JOIN source_roots sr ON sr.id = r.source_root_id').all() as Array<{ id: string; source_root_id: string; data: string; sr_data: string }>) {
            if (unauthorizedSourceRoots.has(r.source_root_id)) continue;
            const rd = safeJson<{ role?: string; active?: boolean }>(r.data, {});
            if (rd.role !== 'library' || rd.active === false) continue;
            activeRootIds.add(r.id);
            const srd = safeJson<{ path?: string; rootPath?: string; displayName?: string; label?: string }>(r.sr_data, {});
            const rootPath = srd.rootPath || srd.path || '';
            const label = srd.displayName || srd.label || (rootPath ? path.basename(rootPath) : '');
            if (label) rootLabels.set(r.id, label);
          }
        } catch {
          return [];
        }
        if (activeRootIds.size === 0) return [];

        const suppressed = suppressedIds();
        const scanLimit = Math.min(6000, Math.max(1500, safeLimit * 120));
        const tailRows = db.prepare(`
          SELECT a.rowid, a.id AS asset_id, a.root_id, a.relative, t.id AS track_id, t.data AS track_data
          FROM local_catalog_assets a
          JOIN local_catalog_tracks t ON t.asset_id = a.id
          ORDER BY a.rowid DESC
          LIMIT ?
        `).all(scanLimit) as Array<{
          rowid: number;
          asset_id: string;
          root_id: string;
          relative: string;
          track_id: string;
          track_data: string;
        }>;

        const NUMBERED_FILE_RE = /^\s*(?:track\s*)?\d{1,3}(?:[\s._\-、]|$)/iu;
        const DISC_SUBDIR_RE = /(?:^|\/)(?:cd|disc)[\s_-]*\d+$/iu;
        interface Bucket {
          rootId: string;
          albumDir: string;
          maxRowId: number;
          entries: Array<{ trackId: string; assetId: string; relative: string; trackData: string; isSegment: boolean; isNumbered: boolean; isCdImage: boolean }>;
        }
        const buckets = new Map<string, Bucket>();
        const orderedKeys: string[] = [];

        for (const row of tailRows) {
          if (!activeRootIds.has(row.root_id) || suppressed.has(row.track_id)) continue;
          const rel = row.relative || '';
          const slash = rel.lastIndexOf('/');
          const dir = slash > 0 ? rel.slice(0, slash) : '';
          const fileName = slash >= 0 ? rel.slice(slash + 1) : rel;
          const albumDir = DISC_SUBDIR_RE.test(dir)
            ? dir.slice(0, Math.max(0, dir.lastIndexOf('/')))
            : dir;
          if (!albumDir) continue;
          const key = `${row.root_id}\0${albumDir}`;
          let bucket = buckets.get(key);
          if (!bucket) {
            if (orderedKeys.length >= safeLimit * 2) continue;
            bucket = { rootId: row.root_id, albumDir, maxRowId: row.rowid, entries: [] };
            buckets.set(key, bucket);
            orderedKeys.push(key);
          }
          bucket.entries.push({
            trackId: row.track_id,
            assetId: row.asset_id,
            relative: rel,
            trackData: row.track_data,
            isSegment: row.track_data.includes('"segment":{'),
            isNumbered: NUMBERED_FILE_RE.test(fileName),
            isCdImage: /^cdimage\./iu.test(fileName),
          });
        }

        if (orderedKeys.length === 0) return [];

        const dirQueryStmt = db.prepare(`
          SELECT a.id AS asset_id, a.relative, t.id AS track_id, t.data AS track_data
          FROM local_catalog_assets a
          JOIN local_catalog_tracks t ON t.asset_id = a.id
          WHERE a.root_id = ? AND a.relative >= ? AND a.relative < ?
          ORDER BY a.relative ASC
          LIMIT 250
        `);
        const obsStmt = db.prepare(`
          SELECT (SELECT o.data FROM local_catalog_observations o WHERE o.track_id = ? ORDER BY o.rowid DESC LIMIT 1) AS obs_data,
                 (SELECT ov.data FROM local_catalog_overrides ov WHERE ov.track_id = ? LIMIT 1) AS override_data
        `);

        const selectedReps: Array<{
          bucket: Bucket;
          rep: { trackId: string; assetId: string; relative: string; trackData: string };
          trackCount: number;
          audioFormat?: string | undefined;
        }> = [];

        for (const key of orderedKeys) {
          if (selectedReps.length >= safeLimit) break;
          const bucket = buckets.get(key)!;
          const prefix = `${bucket.albumDir}/`;
          const upper = `${bucket.albumDir}0`;
          const dirRows = dirQueryStmt.all(bucket.rootId, prefix, upper) as Array<{
            asset_id: string;
            relative: string;
            track_id: string;
            track_data: string;
          }>;
          const activeEntries = (dirRows.length > 0 ? dirRows : bucket.entries.map(e => ({
            asset_id: e.assetId, relative: e.relative, track_id: e.trackId, track_data: e.trackData,
          }))).filter(r => !suppressed.has(r.track_id)).map(r => {
            const fileName = r.relative.includes('/') ? r.relative.slice(r.relative.lastIndexOf('/') + 1) : r.relative;
            return {
              trackId: r.track_id,
              assetId: r.asset_id,
              relative: r.relative,
              trackData: r.track_data,
              isSegment: r.track_data.includes('"segment":{'),
              isNumbered: NUMBERED_FILE_RE.test(fileName),
              isCdImage: /^cdimage\./iu.test(fileName),
            };
          });
          if (activeEntries.length === 0) continue;

          const nonSegments = activeEntries.filter(e => !e.isSegment);
          const pool = nonSegments.length > 0 ? nonSegments : activeEntries;
          const numberedPool = pool.filter(e => e.isNumbered && !e.isCdImage);
          const effectivePool = numberedPool.length >= 2
            ? numberedPool
            : pool.filter(e => !e.isCdImage);
          const finalPool = effectivePool.length > 0 ? effectivePool : pool;
          finalPool.sort((a, b) => a.relative.localeCompare(b.relative, undefined, { numeric: true }));

          const rep = finalPool[0]!;
          selectedReps.push({
            bucket,
            rep,
            trackCount: finalPool.length,
            audioFormat: inferFormatFromRelative(rep.relative),
          });
        }

        if (selectedReps.length === 0) return [];
        const gov = loadGovernanceForSubset(
          selectedReps.map(s => s.rep.trackId),
          selectedReps.map(s => s.rep.assetId),
        );
        const bindings = loadArtworkBindings();
        const albums: MousaRecentLocalAlbum[] = [];

        for (const item of selectedReps) {
          const { bucket, rep, trackCount } = item;
          const metaRow = obsStmt.get(rep.trackId, rep.trackId) as { obs_data: string | null; override_data: string | null } | undefined;
          const rawParsed = parseTrackRow({
            id: rep.trackId,
            asset_id: rep.assetId,
            track_data: rep.trackData,
            relative: rep.relative,
            obs_data: metaRow?.obs_data ?? '{}',
            override_data: metaRow?.override_data ?? null,
          });
          const parsed = rawParsed
            ? (applyGovernanceOverlay(rawParsed, gov.overlays.get(rep.trackId), gov.durations.get(rep.assetId), gov.pinnedPrimaryDirs) ?? rawParsed)
            : null;
          const leafDir = path.basename(bucket.albumDir);
          const parentArtist = bucket.albumDir.includes('/') ? bucket.albumDir.split('/')[0]?.trim() : '';
          const folderMeta = extractAlbumAndEdition(leafDir, parentArtist || undefined);
          const title = (parsed?.album || folderMeta.pureAlbum || leafDir).trim();
          if (!title) continue;
          const artists = (parsed?.artists?.filter(a => a.trim().length > 0) ?? []);
          const finalArtists = artists.length > 0 ? artists : (parentArtist ? [parentArtist] : ['未知艺术家']);
          const yearMatch = parsed?.year
            ? String(parsed.year)
            : (folderMeta.year ? String(folderMeta.year) : (/^((?:19|20)\d{2})\b/u.exec(leafDir)?.[1] ?? undefined));
          const rawEditionLabel = (parsed?.editionLabel || folderMeta.editionLabel || '').trim();
          const editionLabel = rawEditionLabel
            .replace(/\s*[·・|\/]\s*(?:wav|flac|ape|dsd\d*|alac|aiff|mp3|m4a|24[-/]\d{2,3})$/iu, '')
            .trim() || undefined;
          const sourceLabel = rootLabels.get(bucket.rootId) || undefined;
          const hiresMatch = /\[(24[-/]\d{2,3}|DSD\d*)\]/iu.exec(leafDir)?.[1]?.toUpperCase();
          const audioFormat = hiresMatch || parsed?.audioFormat || item.audioFormat;
          const artworkContentHash = matchArtworkHash(bindings, rep.trackId, bucket.rootId, rep.relative);

          albums.push({
            id: `${bucket.rootId}::${bucket.albumDir}`,
            rootId: bucket.rootId,
            albumDir: bucket.albumDir,
            title,
            artists: finalArtists,
            ...(yearMatch ? { year: yearMatch } : {}),
            ...(editionLabel ? { editionLabel } : {}),
            ...(sourceLabel ? { sourceLabel } : {}),
            ...(audioFormat ? { audioFormat } : {}),
            trackCount,
            representativeTrackId: rep.trackId,
            ...(artworkContentHash ? { artworkContentHash } : {}),
          });
        }

        return albums;
      });
    },
  };
}
