import { createHash } from 'node:crypto';
import {
  MOBILE_CODEC_LIMITS,
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_HEART_ABSENT_REVISION,
  MOBILE_ONE_LIMITS,
  isMobileOneArtworkBatchRequest,
  isMobileOneLyricsBatchRequest,
  parseMobileJson,
  type MobileHeaderPairs,
  type MobileOneAlbumDetailResponse,
  type MobileOneAlbumTrackItem,
  type MobileOneArtworkBatchItem,
  type MobileOneArtworkBatchResponse,
  type MobileOneArtworkMeta,
  type MobileOneAvailableSourceKind,
  type MobileOneDaily35Response,
  type MobileOneDaily35Slot,
  type MobileOneErrorCode,
  type MobileOneHomeHeartItem,
  type MobileOneHomeRecentRelease,
  type MobileOneHomeResponse,
  type MobileOneLyricsBatchResponse,
  type MobileOneLyricsDetailResponse,
  type MobileOneLyricsMeta,
  type MobileOneOnlineIntegrationStatus,
  type MobileOneResolutionState,
  type MobileOneSiblingEditionRef,
  type MobileOneUnifiedSearchAlbum,
  type MobileOneUnifiedSearchArtist,
  type MobileOneUnifiedSearchResponse,
  type MobileOneUnifiedSearchTrack,
  type MousaHeartPlaylistEntry,
} from '@music-bridge/contracts';
import {
  classifyOneOriginalFormat,
  isOneSourceFileSignatureCompatibleWithRoot,
  OneOriginalError,
} from '../../../../packages/bridge-core/src/mobile/one-original-service.js';
import type { OneSyncStore } from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  findTrialAllowlistEntryByRequestedTrackId,
  matchCatalogTrackToTrialAllowlist,
  type OneTrialAllowlistPolicy,
} from '../../../../packages/bridge-core/src/mobile/one-trial-allowlist.js';
import type {
  MobileOneBackendReply,
  MobileOneCatalogTrackRecord,
  MobileOneDaily35Provider,
  MobileOneLocalSearchAlbumHit,
  MobileOneOnlineSearchProvider,
  MobileOnePort,
  MobileOneRecentReleaseEntry,
  MobileOneResolvedArtworkAsset,
  MobileOneResolvedTrackLyrics,
} from './mobile-one-backend.js';
import { owner } from './family-directory.js';
import type { MobileOneBackendCoverArtworkResolver } from './mobile-one-covers-recording.js';
import {
  groupTracksIntoReleases,
  readAuthorizedFolderArtworkSync,
  readAuthorizedLocalTrackLyricsSync,
  sortAlbumTracksCanonical,
} from './mobile-one-port.js';

export const HOME_PATH = '/mobile/v1/one/home';
export const ALBUM_DETAIL_RE = /^\/mobile\/v1\/one\/albums\/([^/]+)$/u;
export const ARTWORK_ITEM_RE = /^\/mobile\/v1\/one\/artwork\/([^/]+)$/u;
export const ARTWORK_BATCH_PATH = '/mobile/v1/one/artwork/batch';
export const TRACK_LYRICS_RE = /^\/mobile\/v1\/one\/tracks\/([^/]+)\/lyrics$/u;
export const LYRICS_BATCH_PATH = '/mobile/v1/one/lyrics/batch';
export const DAILY35_PATH = '/mobile/v1/one/daily35';
export const SEARCH_PATH = '/mobile/v1/one/search';

export function isC19MobileOneRequest(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return (
      pathname === HOME_PATH ||
      pathname === DAILY35_PATH ||
      pathname === SEARCH_PATH ||
      ALBUM_DETAIL_RE.test(pathname) ||
      ARTWORK_ITEM_RE.test(pathname) ||
      TRACK_LYRICS_RE.test(pathname)
    );
  }
  if (method === 'POST') {
    return pathname === ARTWORK_BATCH_PATH || pathname === LYRICS_BATCH_PATH;
  }
  return false;
}

export interface C19RouteContext {
  readonly method: string;
  readonly path: string;
  readonly query: ReadonlyMap<string, string>;
  readonly headers: MobileHeaderPairs;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
  readonly datasetId: string;
  readonly memberId: string;
  readonly memberScope: string;
  readonly port: MobileOnePort;
  readonly store: OneSyncStore;
  readonly trialAllowlistPolicy?: OneTrialAllowlistPolicy | null;
  readonly coverArtworkResolver?: MobileOneBackendCoverArtworkResolver;
  readonly daily35Provider?: MobileOneDaily35Provider;
  readonly onlineSearchProvider?: MobileOneOnlineSearchProvider;
  readonly beforeSend: () => Promise<void>;
  readonly encodeJson: (
    status: number,
    payload: unknown,
    extraHeaders?: MobileHeaderPairs,
    beforeSend?: () => Promise<void>,
  ) => MobileOneBackendReply;
  readonly encodeError: (
    status: number,
    code: MobileOneErrorCode,
    message: string,
    opts?: {
      retryable?: boolean;
      retryAfterMs?: number;
      detail?: Record<string, string | number | boolean | null>;
    },
  ) => MobileOneBackendReply;
}

const MISSING_ARTWORK_META: MobileOneArtworkMeta = Object.freeze({
  artworkId: null,
  revision: null,
  sha256: null,
  contentType: null,
  byteLength: null,
  ownership: 'none',
  status: 'missing',
  rightsState: 'not_present',
  cacheableOffline: false,
});

const UNAUTHORIZED_ARTWORK_META: MobileOneArtworkMeta = Object.freeze({
  artworkId: null,
  revision: null,
  sha256: null,
  contentType: null,
  byteLength: null,
  ownership: 'none',
  status: 'unauthorized',
  rightsState: 'root_unauthorized',
  cacheableOffline: false,
});

const DEFAULT_ONLINE_DISABLED_STATUS: MobileOneOnlineIntegrationStatus = Object.freeze({
  enabled: false,
  provider: 'none',
  memberLinked: false,
  reason: 'disabled',
  offlineDownloadAllowed: false,
});

function headerValue(headers: MobileHeaderPairs, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of headers) {
    if (k.toLowerCase() === lower) return v.trim() || undefined;
  }
  return undefined;
}

function matchesIfNoneMatch(headers: MobileHeaderPairs, etagToken: string | null): boolean {
  if (!etagToken) return false;
  const raw = headerValue(headers, 'if-none-match');
  if (!raw) return false;
  const normalizedTarget = etagToken.replace(/^"|"$/gu, '');
  for (const part of raw.split(',')) {
    const token = part.trim().replace(/^W\//u, '').replace(/^"|"$/gu, '');
    if (token === '*' || token === normalizedTarget) return true;
  }
  return false;
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function classifyTrackAvailableSources(track: MobileOneCatalogTrackRecord): MobileOneAvailableSourceKind[] {
  if (track.source === 'netease') {
    return ['netease_online'];
  }
  if (!track.available) {
    return ['local_unavailable'];
  }
  if (track.isCueSegment) {
    return ['local_cue'];
  }
  const cls = classifyOneOriginalFormat(track.audio, false);
  return cls.eligible ? ['local_original'] : ['local_unavailable'];
}

function collectReleaseAvailableSources(tracks: readonly MobileOneCatalogTrackRecord[]): MobileOneAvailableSourceKind[] {
  const set = new Set<MobileOneAvailableSourceKind>();
  for (const tr of tracks) {
    for (const s of classifyTrackAvailableSources(tr)) set.add(s);
  }
  const order: MobileOneAvailableSourceKind[] = ['local_original', 'local_cue', 'netease_online', 'local_unavailable'];
  return order.filter((k) => set.has(k));
}

function isTrackOriginalEligible(track: MobileOneCatalogTrackRecord): boolean {
  if (track.source !== 'local' || !track.available || track.isCueSegment) return false;
  if (!isOneSourceFileSignatureCompatibleWithRoot(track.sourceRootIdentity, track.expectedFileSignature)) {
    return false;
  }
  return classifyOneOriginalFormat(track.audio, false).eligible;
}

function computeAuthoritativeHeartRevision(
  datasetId: string,
  memberId: string,
  recordingId: string,
  heartEntry: MousaHeartPlaylistEntry | undefined,
  pref: { trackId: string; versionId: string; contentRevision: string } | null,
): string {
  if (!heartEntry && !pref) return MOBILE_ONE_HEART_ABSENT_REVISION;
  const sources = heartEntry
    ? [...heartEntry.sources]
        .map((s) => `${s.sourceKind}:${s.sourceEntityId}:${s.likedAt ?? 0}`)
        .sort()
    : [];
  const personalDomain = memberId === owner ? 'mousa:owner' : `member:${memberId}`;
  return `hr:${sha256Hex([
    datasetId,
    personalDomain,
    recordingId,
    heartEntry ? 1 : 0,
    sources,
    heartEntry?.updatedAt ?? 0,
    pref?.trackId ?? null,
    pref?.versionId ?? null,
    pref?.contentRevision ?? null,
  ]).slice(0, 32)}`;
}

function resolveMemberEditionChoice(
  candidates: readonly MobileOneCatalogTrackRecord[],
  pref: { trackId: string; versionId: string; contentRevision: string } | null,
  heartSources?: readonly { sourceKind: string }[],
): {
  resolutionState: MobileOneResolutionState;
  selected: MobileOneCatalogTrackRecord | null;
} {
  const eligibleLocal = candidates.filter((c) => isTrackOriginalEligible(c));
  const formatEligibleAuthorizedLocals = candidates.filter(
    (c) =>
      c.source === 'local' &&
      c.rootAuthorized &&
      !c.isCueSegment &&
      classifyOneOriginalFormat(c.audio, false).eligible,
  );
  if (pref) {
    // 严禁在用户显式指定版本不可用或已变化时回退或自动代换为其他版本！
    const exactAny = candidates.find(
      (c) => c.trackId === pref.trackId && c.versionId === pref.versionId,
    );
    if (exactAny && isTrackOriginalEligible(exactAny)) {
      return { resolutionState: 'resolved_original', selected: exactAny };
    }
    if (
      exactAny &&
      exactAny.source === 'local' &&
      exactAny.rootAuthorized &&
      !exactAny.isCueSegment &&
      classifyOneOriginalFormat(exactAny.audio, false).eligible
    ) {
      return { resolutionState: 'source_unavailable', selected: exactAny };
    }
    return { resolutionState: 'specified_version_unavailable', selected: null };
  }
  if (eligibleLocal.length === 1 && formatEligibleAuthorizedLocals.length >= 2) {
    // 另一同录已授权本地版本仅因重挂未确认等原因暂缺，严禁越过用户自动选定在线兄弟版！
    return { resolutionState: 'edition_selection_required', selected: null };
  }
  if (eligibleLocal.length === 1) {
    return { resolutionState: 'resolved_original', selected: eligibleLocal[0]! };
  }
  if (eligibleLocal.length > 1) {
    return { resolutionState: 'edition_selection_required', selected: null };
  }
  const online = candidates.find((c) => c.source === 'netease');
  if (online) {
    return { resolutionState: 'online_only', selected: online };
  }
  const formatIneligibleLocal = candidates.find(
    (c) =>
      c.source === 'local' &&
      c.available &&
      !classifyOneOriginalFormat(c.audio, c.isCueSegment).eligible,
  );
  if (formatIneligibleLocal) {
    return { resolutionState: 'unsupported_format', selected: formatIneligibleLocal };
  }
  if (candidates.length === 0 && heartSources?.some((s) => s.sourceKind === 'netease')) {
    return { resolutionState: 'online_only', selected: null };
  }
  const unavailableLocal = candidates.find((c) => c.source === 'local');
  if (unavailableLocal) {
    return { resolutionState: 'source_unavailable', selected: unavailableLocal };
  }
  return { resolutionState: 'source_unavailable', selected: null };
}

async function resolveArtworkWithFallback(
  ctx: C19RouteContext,
  input: {
    artworkId?: string | null;
    albumId?: string | null;
    track?: MobileOneCatalogTrackRecord | null;
    includeBytes: boolean;
    size?: 96 | 160 | 256 | 512;
  },
): Promise<MobileOneResolvedArtworkAsset> {
  const size = input.size ?? 256;
  if (input.track && input.track.source === 'local' && input.track.rootAuthorized === false) {
    return { meta: UNAUTHORIZED_ARTWORK_META, bytes: null };
  }
  if (ctx.port.resolveArtwork) {
    const resolved = await ctx.port.resolveArtwork(
      {
        datasetId: ctx.datasetId,
        memberId: ctx.memberId,
        artworkId: input.artworkId ?? input.track?.artworkId ?? null,
        albumId: input.albumId ?? input.track?.albumId ?? null,
        track: input.track ?? null,
        includeBytes: input.includeBytes,
        size,
      },
      ctx.signal,
    );
    if (resolved.meta.status === 'available' || resolved.meta.status === 'unauthorized') {
      return resolved;
    }
  }
  // Fallback 1: coverArtworkResolver (e.g. dev-harness or synthetic registered artwork pool)
  const artId = input.artworkId ?? input.track?.artworkId ?? null;
  if (artId && ctx.coverArtworkResolver) {
    const hit = await ctx.coverArtworkResolver(
      {
        datasetId: ctx.datasetId,
        memberId: ctx.memberId,
        artworkId: artId,
        albumId: input.albumId ?? input.track?.albumId ?? null,
      },
      ctx.signal,
    );
    if (hit && hit.bytes.byteLength > 0 && hit.bytes.byteLength <= MOBILE_ONE_LIMITS.maxArtworkThumbBytes) {
      const parts = artId.split(':');
      const revision =
        input.track?.artworkRevision ??
        (parts.length >= 4 ? parts[3]! : hit.sha256.slice(0, 16));
      return {
        meta: {
          artworkId: artId,
          revision,
          sha256: hit.sha256,
          contentType: hit.contentType,
          byteLength: hit.bytes.byteLength,
          ownership: artId.startsWith(`aw:${ctx.datasetId}:`) ? 'local_library_selection' : 'synthetic_fixture',
          status: 'available',
          rightsState: 'authorized_local',
          cacheableOffline: true,
        },
        bytes: input.includeBytes ? hit.bytes : null,
      };
    }
  }
  // Fallback 2: authorized local folder cover (when port didn't implement resolveArtwork directly)
  if (input.track && input.track.source === 'local' && input.track.sourceRootPath) {
    const folder = readAuthorizedFolderArtworkSync(ctx.datasetId, input.track, input.includeBytes, undefined, size);
    if (folder && (!input.artworkId || input.artworkId === folder.meta.artworkId)) {
      return folder;
    }
  }
  if (input.track && input.track.source === 'netease') {
    return {
      meta: {
        artworkId: artId,
        revision: null,
        sha256: null,
        contentType: null,
        byteLength: null,
        ownership: 'provider_online',
        status: 'missing',
        rightsState: 'online_restricted',
        cacheableOffline: false,
      },
      bytes: null,
    };
  }
  return {
    meta: { ...MISSING_ARTWORK_META, artworkId: artId },
    bytes: null,
  };
}

async function resolveLyricsWithFallback(
  ctx: C19RouteContext,
  track: MobileOneCatalogTrackRecord,
  includeContent: boolean,
): Promise<MobileOneResolvedTrackLyrics> {
  if (ctx.port.readTrackLyrics) {
    return ctx.port.readTrackLyrics(
      ctx.datasetId,
      track,
      { includeContent, memberId: ctx.memberId },
      ctx.signal,
    );
  }
  return readAuthorizedLocalTrackLyricsSync(track, {
    includeContent,
    memberId: ctx.memberId,
  });
}

async function listReleasesFallback(
  ctx: C19RouteContext,
  limit: number,
): Promise<{ totalDistinctReleases: number; items: readonly MobileOneRecentReleaseEntry[] }> {
  if (ctx.port.listRecentReleases) {
    return ctx.port.listRecentReleases(ctx.datasetId, { limit }, ctx.signal);
  }
  const all = (await ctx.port.findTracksByTitle(ctx.datasetId, '', true, ctx.signal)).filter(
    (t) => t.source === 'local',
  );
  const grouped = groupTracksIntoReleases(all);
  return {
    totalDistinctReleases: grouped.length,
    items: grouped.slice(0, limit),
  };
}

async function getAlbumReleaseFallback(
  ctx: C19RouteContext,
  albumId: string,
  includeUnavailable: boolean,
): Promise<MobileOneRecentReleaseEntry | null> {
  if (ctx.port.getAlbumTracks) {
    return ctx.port.getAlbumTracks(ctx.datasetId, albumId, { includeUnavailable }, ctx.signal);
  }
  const all = (await ctx.port.findTracksByTitle(ctx.datasetId, '', includeUnavailable, ctx.signal)).filter(
    (t) => t.source === 'local',
  );
  const grouped = groupTracksIntoReleases(all);
  return grouped.find((rel) => rel.albumId === albumId) ?? null;
}

async function buildReleaseSummary(
  ctx: C19RouteContext,
  rel: MobileOneRecentReleaseEntry,
  siblingMap: ReadonlyMap<string, readonly MobileOneCatalogTrackRecord[]>,
): Promise<MobileOneHomeRecentRelease> {
  let playableOriginalCount = 0;
  let unavailableCount = 0;
  let hasMultipleEditions = false;
  for (const tr of rel.tracks) {
    if (isTrackOriginalEligible(tr)) playableOriginalCount += 1;
    else if (!tr.available) unavailableCount += 1;
    if (tr.recordingId) {
      const sibs = siblingMap.get(tr.recordingId);
      if (sibs && sibs.length > 1) hasMultipleEditions = true;
    }
  }
  const representative = rel.tracks.find((t) => Boolean(t.artworkId)) ?? rel.tracks[0] ?? null;
  const artResolved = await resolveArtworkWithFallback(ctx, {
    artworkId: representative?.artworkId ?? null,
    albumId: rel.albumId,
    track: representative,
    includeBytes: false,
  });
  return {
    albumId: rel.albumId,
    editionId: rel.editionId,
    title: rel.title,
    releaseEdition: rel.releaseEdition,
    albumArtist: rel.albumArtist,
    artists: [...rel.artists],
    year: rel.year,
    trackCount: rel.trackCount,
    discCount: rel.discCount,
    addedAt: rel.addedAt,
    addedAtMs: rel.addedAtMs,
    addedAtSource: rel.addedAtSource,
    availableSources: collectReleaseAvailableSources(rel.tracks),
    playableOriginalCount,
    unavailableCount,
    hasMultipleEditions,
    artwork: artResolved.meta,
  };
}

export async function dispatchC19MobileOneRoute(ctx: C19RouteContext): Promise<MobileOneBackendReply | null> {
  const { method, path, query, headers, body, signal, datasetId, memberId, memberScope, port, store, beforeSend, encodeJson, encodeError } = ctx;

  if (ctx.trialAllowlistPolicy) {
    if (
      method === 'GET' &&
      (path === HOME_PATH || path === DAILY35_PATH || path === SEARCH_PATH || ALBUM_DETAIL_RE.test(path))
    ) {
      return encodeError(
        403,
        'TRIAL_ALLOWLIST_FORBIDDEN',
        '当前处于 Mousa One 六首首测限定模式，已禁止越界目录、搜索与首页读取。',
        { detail: { mode: 'strict_allowlist_v1' } },
      );
    }
  }

  // -------------------------------------------------------------------------
  // 1. GET /mobile/v1/one/home
  // -------------------------------------------------------------------------
  if (method === 'GET' && path === HOME_PATH) {
    const rawRecent = query.get('recentLimit');
    const recentLimit = rawRecent === undefined ? MOBILE_ONE_LIMITS.defaultHomeRecentReleases : Number(rawRecent);
    if (!Number.isSafeInteger(recentLimit) || recentLimit < 1 || recentLimit > MOBILE_ONE_LIMITS.maxHomeRecentReleases) {
      return encodeError(400, 'INVALID_REQUEST', `recentLimit 必须在 1..${MOBILE_ONE_LIMITS.maxHomeRecentReleases} 之间。`);
    }
    const rawHeartsLimit = query.get('heartsLimit');
    const heartsLimit = rawHeartsLimit === undefined ? 20 : Number(rawHeartsLimit);
    if (!Number.isSafeInteger(heartsLimit) || heartsLimit < 1 || heartsLimit > MOBILE_ONE_LIMITS.maxHomeHeartsPageSize) {
      return encodeError(400, 'INVALID_REQUEST', `heartsLimit 必须在 1..${MOBILE_ONE_LIMITS.maxHomeHeartsPageSize} 之间。`);
    }
    const includeDaily35 = query.get('includeDaily35') !== '0';
    const rawHeartsCursor = query.get('heartsCursor');

    const [libRev, recentData, allHearts, prefByRec, onlineStatus] = await Promise.all([
      port.getLibraryRevision(datasetId),
      listReleasesFallback(ctx, recentLimit),
      port.listMemberHearts(memberId, signal),
      Promise.resolve(store.listHeartEditionPrefs(datasetId, memberId)),
      ctx.onlineSearchProvider
        ? ctx.onlineSearchProvider.getStatus({ datasetId, memberId }, signal).catch(() => DEFAULT_ONLINE_DISABLED_STATUS)
        : Promise.resolve(DEFAULT_ONLINE_DISABLED_STATUS),
    ]);
    const catalogRevision = `cat:${libRev}`;

    const sortedHearts = [...allHearts].sort(
      (a, b) =>
        b.firstObservedAt - a.firstObservedAt ||
        a.recording.recordingId.localeCompare(b.recording.recordingId),
    );
    const heartListRevision = `hl:${sha256Hex(
      sortedHearts.map((h) => [
        h.recording.recordingId,
        h.firstObservedAt,
        prefByRec.get(h.recording.recordingId)?.versionId ?? '',
      ]),
    ).slice(0, 16)}`;

    let heartsOffset = 0;
    if (rawHeartsCursor !== undefined) {
      if (!rawHeartsCursor.startsWith('hh1:') || rawHeartsCursor.length > 512) {
        return encodeError(400, 'INVALID_REQUEST', '红心分页游标格式无效。');
      }
      try {
        const parsed = JSON.parse(Buffer.from(rawHeartsCursor.slice(4), 'base64url').toString('utf8')) as {
          ds?: string;
          m?: string;
          rev?: string;
          o?: number;
        };
        if (parsed.ds !== datasetId || parsed.m !== memberScope || parsed.rev !== heartListRevision) {
          return encodeError(409, 'CATALOG_CURSOR_EXPIRED', '红心列表已变更，请从第一页重新读取。', {
            retryable: true,
            detail: { heartListRevision },
          });
        }
        if (typeof parsed.o !== 'number' || !Number.isSafeInteger(parsed.o) || parsed.o < 0) {
          return encodeError(400, 'INVALID_REQUEST', '红心分页偏移无效。');
        }
        heartsOffset = parsed.o;
      } catch {
        return encodeError(400, 'INVALID_REQUEST', '红心分页游标解码失败。');
      }
    }

    const heartsSlice = sortedHearts.slice(heartsOffset, heartsOffset + heartsLimit);
    const allRecIds = new Set<string>();
    const homeTitleHints = new Map<string, string>();
    for (const rel of recentData.items) {
      for (const tr of rel.tracks) {
        if (tr.recordingId) {
          allRecIds.add(tr.recordingId);
          if (tr.title && !homeTitleHints.has(tr.recordingId)) homeTitleHints.set(tr.recordingId, tr.title);
        }
      }
    }
    for (const h of heartsSlice) {
      allRecIds.add(h.recording.recordingId);
      if (h.recording.title && !homeTitleHints.has(h.recording.recordingId)) {
        homeTitleHints.set(h.recording.recordingId, h.recording.title);
      }
    }

    const candidatesByRec =
      allRecIds.size > 0
        ? await port.findTracksByRecordingIds(datasetId, [...allRecIds], signal, sortedHearts, homeTitleHints)
        : new Map<string, MobileOneCatalogTrackRecord[]>();

    const recentItems: MobileOneHomeRecentRelease[] = [];
    for (const rel of recentData.items) {
      recentItems.push(await buildReleaseSummary(ctx, rel, candidatesByRec));
    }

    const heartItems: MobileOneHomeHeartItem[] = [];
    for (const heart of heartsSlice) {
      const recId = heart.recording.recordingId;
      const pref = prefByRec.get(recId) ?? null;
      const candidates = candidatesByRec.get(recId) ?? [];
      const decision = resolveMemberEditionChoice(candidates, pref, heart.sources);
      const art = decision.selected
        ? (
            await resolveArtworkWithFallback(ctx, {
              artworkId: decision.selected.artworkId ?? null,
              albumId: decision.selected.albumId ?? null,
              track: decision.selected,
              includeBytes: false,
            })
          ).meta
        : MISSING_ARTWORK_META;
      const sources = new Set<MobileOneAvailableSourceKind>();
      for (const c of candidates) {
        for (const s of classifyTrackAvailableSources(c)) sources.add(s);
      }
      if (sources.size === 0 && heart.sources.some((s) => s.sourceKind === 'netease')) {
        sources.add('netease_online');
      }
      heartItems.push({
        recordingId: recId,
        title: heart.recording.title,
        artists: [...heart.recording.artists],
        album: heart.recording.album ?? decision.selected?.album ?? null,
        heartedAtMs: heart.firstObservedAt,
        heartRevision: computeAuthoritativeHeartRevision(datasetId, memberId, recId, heart, pref),
        resolutionState: decision.resolutionState,
        editionCount: candidates.length,
        availableSources: [...sources],
        selectedEdition: decision.selected
          ? {
              trackId: decision.selected.trackId,
              albumId: decision.selected.albumId ?? null,
              versionId: decision.selected.versionId,
              contentRevision: decision.selected.contentRevision,
              editionLabel: decision.selected.editionLabel,
              originalEligible: isTrackOriginalEligible(decision.selected),
              durationMs: decision.selected.durationMs,
              artwork: art,
            }
          : null,
      });
    }

    let daily35Summary: MobileOneHomeResponse['daily35'] = {
      available: false,
      status: 'unavailable',
      issueId: null,
      recommendationDate: null,
      revision: null,
      itemCount: 0,
    };
    if (includeDaily35 && ctx.daily35Provider) {
      try {
        const issue = await ctx.daily35Provider.getIssue({ datasetId, memberId }, signal);
        if (issue) {
          daily35Summary = {
            available: true,
            status: issue.status,
            issueId: issue.issueId,
            recommendationDate: issue.recommendationDate,
            revision: issue.revision,
            itemCount: issue.items.length,
          };
        }
      } catch {
        // Keep honest unavailable summary without breaking Home!
      }
    }

    const heartsHasMore = heartsOffset + heartItems.length < sortedHearts.length;
    const heartsNextCursor = heartsHasMore
      ? `hh1:${Buffer.from(
          JSON.stringify({
            ds: datasetId,
            m: memberScope,
            rev: heartListRevision,
            o: heartsOffset + heartItems.length,
          }),
          'utf8',
        ).toString('base64url')}`
      : null;

    const homeRevision = `hm:${sha256Hex([
      catalogRevision,
      heartListRevision,
      recentItems.map((r) => [r.albumId, r.addedAtMs, r.artwork.revision]),
      daily35Summary.issueId,
      daily35Summary.revision,
    ]).slice(0, 16)}`;

    const response: MobileOneHomeResponse = {
      contractVersion: MOBILE_ONE_CONTRACT_VERSION,
      datasetId,
      memberScope,
      catalogRevision,
      homeRevision,
      recentReleases: {
        requestedLimit: recentLimit,
        totalDistinctReleases: recentData.totalDistinctReleases,
        items: recentItems,
      },
      hearts: {
        total: sortedHearts.length,
        heartListRevision,
        items: heartItems,
        hasMore: heartsHasMore,
        nextCursor: heartsNextCursor,
      },
      daily35: daily35Summary,
      onlineIntegration: onlineStatus,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // -------------------------------------------------------------------------
  // 2. GET /mobile/v1/one/albums/:albumId (disc/track order bounded paging)
  // -------------------------------------------------------------------------
  const albumMatch = method === 'GET' ? ALBUM_DETAIL_RE.exec(path) : null;
  if (albumMatch) {
    let albumId: string;
    try {
      albumId = decodeURIComponent(albumMatch[1]!);
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '专辑编号格式无效。');
    }
    if (!albumId || albumId.length > MOBILE_ONE_LIMITS.maxIdLength) {
      return encodeError(400, 'INVALID_REQUEST', '专辑编号格式无效。');
    }
    const rawLimit = query.get('limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxAlbumTracksPageSize) {
      return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxAlbumTracksPageSize} 之间。`);
    }
    const includeUnavailable = query.get('includeUnavailable') !== '0';
    const rawCursor = query.get('cursor');

    const [libRev, release, allHearts] = await Promise.all([
      port.getLibraryRevision(datasetId),
      getAlbumReleaseFallback(ctx, albumId, includeUnavailable),
      port.listMemberHearts(memberId, signal),
    ]);
    if (!release) {
      return encodeError(404, 'ALBUM_NOT_FOUND', '未找到对应发行专辑。');
    }
    const catalogRevision = `cat:${libRev}`;
    const sortedTracks = sortAlbumTracksCanonical(release.tracks);
    const albumRevision = `ar:${sha256Hex([
      albumId,
      includeUnavailable,
      sortedTracks.map((t) => [t.trackId, t.versionId, t.contentRevision, t.discNumber ?? null, t.trackNumber ?? null, t.available]),
    ]).slice(0, 16)}`;

    let offset = 0;
    if (rawCursor !== undefined) {
      if (!rawCursor.startsWith('al1:') || rawCursor.length > 512) {
        return encodeError(400, 'INVALID_REQUEST', '专辑分页游标格式无效。');
      }
      try {
        const parsed = JSON.parse(Buffer.from(rawCursor.slice(4), 'base64url').toString('utf8')) as {
          ds?: string;
          alb?: string;
          rev?: string;
          inc?: boolean;
          o?: number;
        };
        if (parsed.ds !== datasetId || parsed.alb !== albumId || parsed.rev !== albumRevision || Boolean(parsed.inc) !== includeUnavailable) {
          return encodeError(409, 'CATALOG_CURSOR_EXPIRED', '专辑曲目内容已变更，请从第一页重新读取。', {
            retryable: true,
            detail: { albumRevision },
          });
        }
        if (typeof parsed.o !== 'number' || !Number.isSafeInteger(parsed.o) || parsed.o < 0) {
          return encodeError(400, 'INVALID_REQUEST', '专辑分页偏移无效。');
        }
        offset = parsed.o;
      } catch {
        return encodeError(400, 'INVALID_REQUEST', '专辑分页游标解码失败。');
      }
    }

    const pageSlice = sortedTracks.slice(offset, offset + limit);
    const recIds = [...new Set(pageSlice.map((t) => t.recordingId).filter((r): r is string => Boolean(r)))];
    const albumTitleHints = new Map<string, string>();
    for (const t of pageSlice) {
      if (t.recordingId && t.title && !albumTitleHints.has(t.recordingId)) {
        albumTitleHints.set(t.recordingId, t.title);
      }
    }
    const [siblingsByRec, prefByRec] = await Promise.all([
      recIds.length > 0
        ? port.findTracksByRecordingIds(datasetId, recIds, signal, allHearts, albumTitleHints)
        : Promise.resolve(new Map<string, MobileOneCatalogTrackRecord[]>()),
      Promise.resolve(store.listHeartEditionPrefs(datasetId, memberId)),
    ]);
    const heartByRec = new Map(allHearts.map((h) => [h.recording.recordingId, h]));

    const albumSummary = await buildReleaseSummary(ctx, release, siblingsByRec);
    const items: MobileOneAlbumTrackItem[] = [];
    for (let i = 0; i < pageSlice.length; i++) {
      const tr = pageSlice[i]!;
      const seq = offset + i + 1;
      const cls = classifyOneOriginalFormat(tr.audio, tr.isCueSegment);
      const eligible = tr.source === 'local' && tr.available && cls.eligible;
      const heart = tr.recordingId ? heartByRec.get(tr.recordingId) : undefined;
      const pref = tr.recordingId ? prefByRec.get(tr.recordingId) : undefined;
      const sibs = tr.recordingId ? (siblingsByRec.get(tr.recordingId) ?? [tr]) : [tr];
      const siblingRefs: MobileOneSiblingEditionRef[] = sibs.slice(0, 16).map((s) => ({
        trackId: s.trackId,
        albumId: s.albumId ?? null,
        album: s.album,
        releaseEdition: s.releaseEdition ?? null,
        versionId: s.versionId,
        contentRevision: s.contentRevision,
        editionLabel: s.editionLabel,
        source: s.source,
        available: s.available,
        originalEligible: isTrackOriginalEligible(s),
        availableSources: classifyTrackAvailableSources(s),
      }));

      const trackArt =
        tr.artworkId && tr.artworkId !== albumSummary.artwork.artworkId
          ? (
              await resolveArtworkWithFallback(ctx, {
                artworkId: tr.artworkId,
                albumId,
                track: tr,
                includeBytes: false,
              })
            ).meta
          : albumSummary.artwork;
      const lyricsResolved = await resolveLyricsWithFallback(ctx, tr, false);
      const { trackId: _t, versionId: _v, contentRevision: _c, recordingId: _r, ...lyricsSummary } = lyricsResolved.meta;

      items.push({
        discNumber: tr.discNumber ?? null,
        trackNumber: tr.trackNumber ?? null,
        sequence: seq,
        trackId: tr.trackId,
        localTrackUuid: tr.localTrackUuid,
        albumId,
        recordingId: tr.recordingId,
        versionId: tr.versionId,
        contentRevision: tr.contentRevision,
        fileRevision: tr.fileRevision,
        title: tr.title,
        artists: [...tr.artists],
        album: tr.album,
        albumArtist: tr.albumArtist,
        editionLabel: tr.editionLabel,
        durationMs: tr.durationMs,
        audio: tr.audio,
        isCueSegment: tr.isCueSegment,
        cueRange: tr.cueRange,
        available: tr.available,
        availableSources: classifyTrackAvailableSources(tr),
        original: {
          eligible,
          ineligibleReason: eligible
            ? null
            : tr.source === 'netease'
              ? 'online_only'
              : !tr.available
                ? 'source_unavailable'
                : !cls.eligible
                  ? cls.reason
                  : 'source_unavailable',
          contentType: eligible && cls.eligible ? cls.contentType : null,
          byteSize: null,
          sha256: null,
          processingMode: eligible ? 'direct_original' : 'none',
        },
        hearted: Boolean(heart),
        heartRevision:
          heart && tr.recordingId
            ? computeAuthoritativeHeartRevision(datasetId, memberId, tr.recordingId, heart, pref ?? null)
            : null,
        preferredEditionVersionId: pref?.versionId ?? null,
        sameRecordingEditionCount: sibs.length,
        sameRecordingEditions: siblingRefs,
        artwork: trackArt,
        lyricsSummary,
      });
    }

    const hasMore = offset + items.length < sortedTracks.length;
    const nextCursor = hasMore
      ? `al1:${Buffer.from(
          JSON.stringify({
            ds: datasetId,
            alb: albumId,
            rev: albumRevision,
            inc: includeUnavailable,
            o: offset + items.length,
          }),
          'utf8',
        ).toString('base64url')}`
      : null;

    const response: MobileOneAlbumDetailResponse = {
      contractVersion: MOBILE_ONE_CONTRACT_VERSION,
      datasetId,
      memberScope,
      catalogRevision,
      albumRevision,
      album: albumSummary,
      tracks: items,
      pagination: {
        offset,
        limit,
        total: sortedTracks.length,
        hasMore,
        nextCursor,
      },
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // -------------------------------------------------------------------------
  // 3. GET /mobile/v1/one/artwork/:artworkId (small cover binary + ETag + exact binding)
  // -------------------------------------------------------------------------
  const artMatch = method === 'GET' ? ARTWORK_ITEM_RE.exec(path) : null;
  if (artMatch) {
    let artworkId: string;
    try {
      artworkId = decodeURIComponent(artMatch[1]!);
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '封面编号格式无效。');
    }
    if (!artworkId || artworkId.length > MOBILE_ONE_LIMITS.maxIdLength) {
      return encodeError(400, 'INVALID_REQUEST', '封面编号格式无效。');
    }
    const rawSize = query.get('size');
    const sizeNum = rawSize === undefined ? 256 : Number(rawSize);
    if (![96, 160, 256, 512].includes(sizeNum)) {
      return encodeError(400, 'INVALID_REQUEST', 'size 仅支持 96、160、256 或 512。');
    }
    const size = sizeNum as 96 | 160 | 256 | 512;
    const albumId = query.get('albumId')?.trim() || null;
    const trackId = query.get('trackId')?.trim() || null;
    const expectedVersionId = query.get('versionId')?.trim() || null;
    const expectedContentRev = query.get('contentRevision')?.trim() || null;

    let track: MobileOneCatalogTrackRecord | null = null;
    if (ctx.trialAllowlistPolicy) {
      if (!trackId) {
        return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '六首限定模式下读取封面必须绑定白名单内的准确曲目版本。', {
          detail: { mode: 'strict_allowlist_v1' },
        });
      }
      const allowEntry = findTrialAllowlistEntryByRequestedTrackId(ctx.trialAllowlistPolicy, trackId);
      if (!allowEntry) {
        return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目不在六首首测限定白名单内。', {
          detail: { mode: 'strict_allowlist_v1' },
        });
      }
      const found = await port.findTracksByIds(datasetId, [allowEntry.localTrackUuid], signal);
      track = found[0] ?? null;
      if (
        !track ||
        matchCatalogTrackToTrialAllowlist(ctx.trialAllowlistPolicy, track) !== allowEntry ||
        (trackId !== track.trackId && trackId !== track.localTrackUuid)
      ) {
        return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目版本未通过六首限定身份核对。', {
          detail: { mode: 'strict_allowlist_v1' },
        });
      }
      if (
        (expectedVersionId && track.versionId !== expectedVersionId) ||
        (expectedContentRev && track.contentRevision !== expectedContentRev)
      ) {
        return encodeError(409, 'CONTENT_REVISION_MISMATCH', '所请求的曲目版本已更新，请按最新修订重取封面。', {
          retryable: true,
          detail: {
            currentVersionId: track.versionId,
            currentContentRevision: track.contentRevision,
          },
        });
      }
      if (track.artworkId && track.artworkId !== artworkId) {
        return encodeError(409, 'CONTENT_REVISION_MISMATCH', '封面编号与当前曲目版本绑定的封面不一致。', {
          retryable: true,
          detail: { currentArtworkId: track.artworkId },
        });
      }
    } else if (trackId) {
      const found = await port.findTracksByIds(datasetId, [trackId], signal);
      track = found[0] ?? null;
      if (!track) {
        return encodeError(404, 'NOT_FOUND', '未找到指定曲目。');
      }
      if (
        (expectedVersionId && track.versionId !== expectedVersionId) ||
        (expectedContentRev && track.contentRevision !== expectedContentRev)
      ) {
        return encodeError(409, 'CONTENT_REVISION_MISMATCH', '所请求的曲目版本已更新，请按最新修订重取封面。', {
          retryable: true,
          detail: {
            currentVersionId: track.versionId,
            currentContentRevision: track.contentRevision,
          },
        });
      }
      if (track.artworkId && track.artworkId !== artworkId) {
        return encodeError(409, 'CONTENT_REVISION_MISMATCH', '封面编号与当前曲目版本绑定的封面不一致。', {
          retryable: true,
          detail: { currentArtworkId: track.artworkId },
        });
      }
    } else if (albumId) {
      const rel = await getAlbumReleaseFallback(ctx, albumId, true);
      if (!rel) {
        return encodeError(404, 'ALBUM_NOT_FOUND', '未找到指定发行专辑。');
      }
      track = rel.tracks.find((t) => Boolean(t.artworkId)) ?? rel.tracks[0] ?? null;
      if (track?.artworkId && track.artworkId !== artworkId) {
        return encodeError(409, 'CONTENT_REVISION_MISMATCH', '封面编号与当前发行绑定的封面不一致。', {
          retryable: true,
          detail: { currentArtworkId: track.artworkId },
        });
      }
    }

    const resolved = await resolveArtworkWithFallback(ctx, {
      artworkId,
      albumId,
      track,
      includeBytes: true,
      size,
    });

    if (resolved.meta.status === 'unauthorized') {
      return encodeError(403, 'ARTWORK_UNAUTHORIZED', '当前封面所在目录未授权读取。', {
        detail: { rightsState: resolved.meta.rightsState, status: resolved.meta.status },
      });
    }
    if (resolved.meta.status !== 'available' || !resolved.bytes || !resolved.meta.contentType || !resolved.meta.sha256) {
      return encodeError(404, 'ARTWORK_NOT_FOUND', '当前发行或曲目暂无可用封面。', {
        detail: { rightsState: resolved.meta.rightsState, status: resolved.meta.status },
      });
    }

    const commonHeaders: MobileHeaderPairs = [
      ['ETag', `"${resolved.meta.sha256}"`],
      ['X-Mousa-Artwork-Id', resolved.meta.artworkId ?? artworkId],
      ['X-Mousa-Artwork-Revision', resolved.meta.revision ?? resolved.meta.sha256.slice(0, 16)],
      ['X-Mousa-Artwork-Sha256', resolved.meta.sha256],
      ['X-Mousa-Artwork-Size', String(size)],
      ['X-Mousa-Artwork-Ownership', resolved.meta.ownership],
      ['X-Mousa-Artwork-Rights', resolved.meta.rightsState],
      ['X-Mousa-Artwork-Status', resolved.meta.status],
      ['Cache-Control', 'private, no-store'],
    ];

    if (matchesIfNoneMatch(headers, resolved.meta.sha256)) {
      return {
        kind: 'binary',
        status: 304,
        headers: [['Content-Length', '0'], ...commonHeaders],
        body: new Uint8Array(0),
        beforeSend,
      };
    }

    return {
      kind: 'binary',
      status: 200,
      headers: [
        ['Content-Type', resolved.meta.contentType],
        ['Content-Length', String(resolved.bytes.byteLength)],
        ...commonHeaders,
      ],
      body: resolved.bytes,
      beforeSend,
    };
  }

  // -------------------------------------------------------------------------
  // 4. POST /mobile/v1/one/artwork/batch (avoids N+1 whole-library probing!)
  // -------------------------------------------------------------------------
  if (method === 'POST' && path === ARTWORK_BATCH_PATH) {
    const parsed = parseMobileJson(body, MOBILE_CODEC_LIMITS, 'request');
    if (!parsed.ok || !isMobileOneArtworkBatchRequest(parsed.value)) {
      return encodeError(400, 'INVALID_REQUEST', `批量封面元数据查询参数无效（单批 1..${MOBILE_ONE_LIMITS.maxArtworkBatchSize} 项）。`);
    }
    const req = parsed.value;
    if (ctx.trialAllowlistPolicy) {
      if (req.albumIds && req.albumIds.length > 0) {
        return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '六首限定模式下禁止按专辑批量枚举封面。', {
          detail: { mode: 'strict_allowlist_v1' },
        });
      }
      for (const sel of req.tracks ?? []) {
        if (!findTrialAllowlistEntryByRequestedTrackId(ctx.trialAllowlistPolicy, sel.trackId)) {
          return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '批量封面查询包含六首白名单之外的曲目。', {
            detail: { mode: 'strict_allowlist_v1' },
          });
        }
      }
    }
    const libRev = await port.getLibraryRevision(datasetId);
    const catalogRevision = `cat:${libRev}`;
    const items: MobileOneArtworkBatchItem[] = [];

    if (req.albumIds && req.albumIds.length > 0) {
      for (const albId of req.albumIds) {
        const rel = await getAlbumReleaseFallback(ctx, albId, true);
        if (!rel) {
          items.push({
            targetKind: 'album',
            albumId: albId,
            trackId: null,
            versionId: null,
            contentRevision: null,
            artwork: MISSING_ARTWORK_META,
          });
          continue;
        }
        const rep = rel.tracks.find((t) => Boolean(t.artworkId)) ?? rel.tracks[0] ?? null;
        const resolved = await resolveArtworkWithFallback(ctx, {
          artworkId: rep?.artworkId ?? null,
          albumId: albId,
          track: rep,
          includeBytes: false,
        });
        items.push({
          targetKind: 'album',
          albumId: albId,
          trackId: null,
          versionId: null,
          contentRevision: null,
          artwork: resolved.meta,
        });
      }
    }

    if (req.tracks && req.tracks.length > 0) {
      const lookupTrackIds = ctx.trialAllowlistPolicy
        ? [...new Set(req.tracks.map((t) => findTrialAllowlistEntryByRequestedTrackId(ctx.trialAllowlistPolicy!, t.trackId)!.localTrackUuid))]
        : [...new Set(req.tracks.map((t) => t.trackId))];
      const foundList = await port.findTracksByIds(
        datasetId,
        lookupTrackIds,
        signal,
      );
      const byId = new Map<string, MobileOneCatalogTrackRecord>();
      for (const t of foundList) {
        if (ctx.trialAllowlistPolicy && !matchCatalogTrackToTrialAllowlist(ctx.trialAllowlistPolicy, t)) {
          continue;
        }
        byId.set(t.trackId, t);
        if (t.localTrackUuid) byId.set(t.localTrackUuid, t);
      }
      for (const sel of req.tracks) {
        const tr = byId.get(sel.trackId) ?? null;
        if (!tr) {
          if (ctx.trialAllowlistPolicy) {
            return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目版本未通过六首限定身份核对。', {
              detail: { mode: 'strict_allowlist_v1' },
            });
          }
          items.push({
            targetKind: 'track',
            albumId: null,
            trackId: sel.trackId,
            versionId: null,
            contentRevision: null,
            artwork: MISSING_ARTWORK_META,
          });
          continue;
        }
        if (
          (sel.versionId && tr.versionId !== sel.versionId) ||
          (sel.contentRevision && tr.contentRevision !== sel.contentRevision)
        ) {
          items.push({
            targetKind: 'track',
            albumId: tr.albumId ?? null,
            trackId: tr.trackId,
            versionId: tr.versionId,
            contentRevision: tr.contentRevision,
            artwork: {
              ...MISSING_ARTWORK_META,
              artworkId: tr.artworkId ?? null,
              status: 'edition_mismatch',
            },
          });
          continue;
        }
        const resolved = await resolveArtworkWithFallback(ctx, {
          artworkId: tr.artworkId ?? null,
          albumId: tr.albumId ?? null,
          track: tr,
          includeBytes: false,
        });
        items.push({
          targetKind: 'track',
          albumId: tr.albumId ?? null,
          trackId: tr.trackId,
          versionId: tr.versionId,
          contentRevision: tr.contentRevision,
          artwork: resolved.meta,
        });
      }
    }

    const response: MobileOneArtworkBatchResponse = {
      contractVersion: MOBILE_ONE_CONTRACT_VERSION,
      datasetId,
      memberScope,
      catalogRevision,
      items,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // -------------------------------------------------------------------------
  // 5. GET /mobile/v1/one/tracks/:trackId/lyrics (exact-edition lyrics + ETag)
  // -------------------------------------------------------------------------
  const lyricsMatch = method === 'GET' ? TRACK_LYRICS_RE.exec(path) : null;
  if (lyricsMatch) {
    let trackId: string;
    try {
      trackId = decodeURIComponent(lyricsMatch[1]!);
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '曲目编号格式无效。');
    }
    if (!trackId || trackId.length > MOBILE_ONE_LIMITS.maxIdLength) {
      return encodeError(400, 'INVALID_REQUEST', '曲目编号格式无效。');
    }
    const expectedVersionId = query.get('versionId')?.trim() || null;
    const expectedContentRev = query.get('contentRevision')?.trim() || null;

    let track: MobileOneCatalogTrackRecord | null = null;
    if (ctx.trialAllowlistPolicy) {
      const allowEntry = findTrialAllowlistEntryByRequestedTrackId(ctx.trialAllowlistPolicy, trackId);
      if (!allowEntry) {
        return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目不在六首首测限定白名单内。', {
          detail: { mode: 'strict_allowlist_v1' },
        });
      }
      const found = await port.findTracksByIds(datasetId, [allowEntry.localTrackUuid], signal);
      const cand = found[0] ?? null;
      if (
        !cand ||
        matchCatalogTrackToTrialAllowlist(ctx.trialAllowlistPolicy, cand) !== allowEntry ||
        (trackId !== cand.trackId && trackId !== cand.localTrackUuid)
      ) {
        return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '请求的曲目版本未通过六首限定身份核对。', {
          detail: { mode: 'strict_allowlist_v1' },
        });
      }
      track = cand;
    } else {
      const found = await port.findTracksByIds(datasetId, [trackId], signal);
      track = found[0] ?? null;
    }
    if (!track) {
      return encodeError(404, 'NOT_FOUND', '未找到指定曲目。');
    }
    if (
      (expectedVersionId && track.versionId !== expectedVersionId) ||
      (expectedContentRev && track.contentRevision !== expectedContentRev)
    ) {
      return encodeError(409, 'CONTENT_REVISION_MISMATCH', '所请求的曲目版本已更新，请按最新修订重新读取歌词。', {
        retryable: true,
        detail: {
          currentVersionId: track.versionId,
          currentContentRevision: track.contentRevision,
        },
      });
    }

    const resolved = await resolveLyricsWithFallback(ctx, track, true);
    if (resolved.meta.status === 'available' && resolved.meta.revision && matchesIfNoneMatch(headers, resolved.meta.revision)) {
      return {
        kind: 'binary',
        status: 304,
        headers: [
          ['Content-Length', '0'],
          ['ETag', `"${resolved.meta.revision}"`],
          ['X-Mousa-Lyrics-Revision', resolved.meta.revision],
          ...(resolved.meta.sha256 ? [['X-Mousa-Lyrics-Sha256', resolved.meta.sha256] as [string, string]] : []),
          ['Cache-Control', 'private, no-store'],
        ],
        body: new Uint8Array(0),
        beforeSend,
      };
    }

    const extraHeaders: MobileHeaderPairs = resolved.meta.revision
      ? [
          ['ETag', `"${resolved.meta.revision}"`],
          ['X-Mousa-Lyrics-Revision', resolved.meta.revision],
          ...(resolved.meta.sha256 ? [['X-Mousa-Lyrics-Sha256', resolved.meta.sha256] as [string, string]] : []),
        ]
      : [];

    const response: MobileOneLyricsDetailResponse = {
      contractVersion: MOBILE_ONE_CONTRACT_VERSION,
      datasetId,
      memberScope,
      ...resolved.meta,
      lines: resolved.lines,
      rawText: resolved.rawText,
    };
    return encodeJson(200, response, extraHeaders, beforeSend);
  }

  // -------------------------------------------------------------------------
  // 6. POST /mobile/v1/one/lyrics/batch (lightweight metadata, avoids N+1!)
  // -------------------------------------------------------------------------
  if (method === 'POST' && path === LYRICS_BATCH_PATH) {
    const parsed = parseMobileJson(body, MOBILE_CODEC_LIMITS, 'request');
    if (!parsed.ok || !isMobileOneLyricsBatchRequest(parsed.value)) {
      return encodeError(400, 'INVALID_REQUEST', `批量歌词元数据查询参数无效（单批 1..${MOBILE_ONE_LIMITS.maxLyricsBatchSize} 首）。`);
    }
    const req = parsed.value;
    if (ctx.trialAllowlistPolicy) {
      for (const sel of req.tracks) {
        if (!findTrialAllowlistEntryByRequestedTrackId(ctx.trialAllowlistPolicy, sel.trackId)) {
          return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '批量歌词查询包含六首白名单之外的曲目。', {
            detail: { mode: 'strict_allowlist_v1' },
          });
        }
      }
    }
    const lookupLyricsIds = ctx.trialAllowlistPolicy
      ? [...new Set(req.tracks.map((t) => findTrialAllowlistEntryByRequestedTrackId(ctx.trialAllowlistPolicy!, t.trackId)!.localTrackUuid))]
      : [...new Set(req.tracks.map((t) => t.trackId))];
    const [libRev, foundList] = await Promise.all([
      port.getLibraryRevision(datasetId),
      port.findTracksByIds(
        datasetId,
        lookupLyricsIds,
        signal,
      ),
    ]);
    const catalogRevision = `cat:${libRev}`;
    const byId = new Map<string, MobileOneCatalogTrackRecord>();
    for (const t of foundList) {
      if (ctx.trialAllowlistPolicy && !matchCatalogTrackToTrialAllowlist(ctx.trialAllowlistPolicy, t)) {
        continue;
      }
      byId.set(t.trackId, t);
      if (t.localTrackUuid) byId.set(t.localTrackUuid, t);
    }
    const items: MobileOneLyricsMeta[] = [];

    for (const sel of req.tracks) {
      const tr = byId.get(sel.trackId) ?? null;
      if (!tr) {
        if (ctx.trialAllowlistPolicy) {
          return encodeError(403, 'TRIAL_ALLOWLIST_FORBIDDEN', '批量歌词查询包含未通过六首限定身份核对的曲目。', {
            detail: { mode: 'strict_allowlist_v1' },
          });
        }
        items.push({
          trackId: sel.trackId,
          versionId: null,
          contentRevision: null,
          recordingId: null,
          status: 'missing',
          rightsState: 'not_present',
          ownership: 'none',
          cacheableOffline: false,
          revision: null,
          sha256: null,
          format: 'none',
          synced: false,
          lineCount: 0,
        });
        continue;
      }
      if (
        (sel.versionId && tr.versionId !== sel.versionId) ||
        (sel.contentRevision && tr.contentRevision !== sel.contentRevision)
      ) {
        items.push({
          trackId: tr.trackId,
          versionId: tr.versionId,
          contentRevision: tr.contentRevision,
          recordingId: tr.recordingId,
          status: 'edition_mismatch',
          rightsState: 'not_present',
          ownership: 'none',
          cacheableOffline: false,
          revision: null,
          sha256: null,
          format: 'none',
          synced: false,
          lineCount: 0,
        });
        continue;
      }
      const resolved = await resolveLyricsWithFallback(ctx, tr, false);
      items.push(resolved.meta);
    }

    const response: MobileOneLyricsBatchResponse = {
      contractVersion: MOBILE_ONE_CONTRACT_VERSION,
      datasetId,
      memberScope,
      catalogRevision,
      items,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // -------------------------------------------------------------------------
  // 7. GET /mobile/v1/one/daily35 (read-only member-isolated Daily 35)
  // -------------------------------------------------------------------------
  if (method === 'GET' && path === DAILY35_PATH) {
    const rawOffset = query.get('offset');
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    const rawLimit = query.get('limit');
    const limit = rawLimit === undefined ? 35 : Number(rawLimit);
    const timeZone = query.get('timeZone')?.trim().slice(0, 128) || undefined;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxDaily35PageSize) {
      return encodeError(400, 'INVALID_REQUEST', `offset 须 >= 0 且 limit 须在 1..${MOBILE_ONE_LIMITS.maxDaily35PageSize} 之间。`);
    }
    if (!ctx.daily35Provider) {
      const empty: MobileOneDaily35Response = {
        contractVersion: MOBILE_ONE_CONTRACT_VERSION,
        datasetId,
        memberScope,
        available: false,
        readonly: true,
        status: 'unavailable',
        issueId: null,
        recommendationDate: null,
        timeZone: timeZone ?? null,
        revision: null,
        generatedAt: null,
        total: 0,
        offset,
        limit,
        hasMore: false,
        items: [],
      };
      return encodeJson(200, empty, [], beforeSend);
    }
    const issue = await ctx.daily35Provider.getIssue({ datasetId, memberId, ...(timeZone ? { timeZone } : {}) }, signal);
    if (!issue) {
      const empty: MobileOneDaily35Response = {
        contractVersion: MOBILE_ONE_CONTRACT_VERSION,
        datasetId,
        memberScope,
        available: false,
        readonly: true,
        status: 'unavailable',
        issueId: null,
        recommendationDate: null,
        timeZone: timeZone ?? null,
        revision: null,
        generatedAt: null,
        total: 0,
        offset,
        limit,
        hasMore: false,
        items: [],
      };
      return encodeJson(200, empty, [], beforeSend);
    }
    const slice = issue.items.slice(offset, offset + limit);
    const recIds = [...new Set(slice.map((s) => s.recording.recordingId))];
    const [candidatesByRec, allHearts] = await Promise.all([
      recIds.length > 0
        ? port.findTracksByRecordingIds(datasetId, recIds, signal)
        : Promise.resolve(new Map<string, MobileOneCatalogTrackRecord[]>()),
      port.listMemberHearts(memberId, signal),
    ]);
    const prefs = store.listHeartEditionPrefs(datasetId, memberId);
    const heartRecSet = new Set(allHearts.map((h) => h.recording.recordingId));

    const slots: MobileOneDaily35Slot[] = [];
    for (const item of slice) {
      const recId = item.recording.recordingId;
      const candidates = candidatesByRec.get(recId) ?? [];
      const decision = resolveMemberEditionChoice(candidates, prefs.get(recId) ?? null);
      const art = decision.selected
        ? (
            await resolveArtworkWithFallback(ctx, {
              artworkId: decision.selected.artworkId ?? null,
              albumId: decision.selected.albumId ?? null,
              track: decision.selected,
              includeBytes: false,
            })
          ).meta
        : MISSING_ARTWORK_META;
      const srcSet = new Set<MobileOneAvailableSourceKind>();
      for (const c of candidates) {
        for (const s of classifyTrackAvailableSources(c)) srcSet.add(s);
      }
      if (srcSet.size === 0 && item.recording.sources.some((s) => s.sourceKind === 'netease')) {
        srcSet.add('netease_online');
      }
      slots.push({
        slotIndex: item.slotIndex,
        slotTier: item.slotTier,
        recordingId: recId,
        title: item.recording.title,
        artists: [...item.recording.artists],
        album: item.recording.album ?? decision.selected?.album ?? null,
        durationMs: item.recording.durationMs ?? decision.selected?.durationMs ?? null,
        reasonText: item.reasonText,
        hearted: item.aggregatedLiked || heartRecSet.has(recId),
        resolutionState: decision.resolutionState,
        editionCount: candidates.length,
        availableSources: [...srcSet],
        selectedEdition: decision.selected
          ? {
              trackId: decision.selected.trackId,
              albumId: decision.selected.albumId ?? null,
              versionId: decision.selected.versionId,
              contentRevision: decision.selected.contentRevision,
              editionLabel: decision.selected.editionLabel,
              originalEligible: isTrackOriginalEligible(decision.selected),
              artwork: art,
            }
          : null,
      });
    }

    const response: MobileOneDaily35Response = {
      contractVersion: MOBILE_ONE_CONTRACT_VERSION,
      datasetId,
      memberScope,
      available: true,
      readonly: true,
      status: issue.status,
      issueId: issue.issueId,
      recommendationDate: issue.recommendationDate,
      timeZone: issue.timeZone,
      revision: issue.revision,
      generatedAt: issue.generatedAt,
      total: issue.items.length,
      offset,
      limit,
      hasMore: offset + slots.length < issue.items.length,
      items: slots,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // -------------------------------------------------------------------------
  // 8. GET /mobile/v1/one/search (read-only unified search: local + optional online)
  // -------------------------------------------------------------------------
  if (method === 'GET' && path === SEARCH_PATH) {
    const qText = (query.get('q') ?? '').trim();
    if (!qText || qText.length > 200) {
      return encodeError(400, 'INVALID_REQUEST', '搜索关键词 q 不能为空且不超过 200 字符。');
    }
    const rawScope = query.get('scope') ?? 'all';
    if (rawScope !== 'all' && rawScope !== 'local' && rawScope !== 'online') {
      return encodeError(400, 'INVALID_REQUEST', 'scope 仅支持 all、local 或 online。');
    }
    const rawTypes = query.get('types') ?? 'all';
    if (rawTypes !== 'all' && rawTypes !== 'tracks' && rawTypes !== 'albums' && rawTypes !== 'artists') {
      return encodeError(400, 'INVALID_REQUEST', 'types 仅支持 all、tracks、albums 或 artists。');
    }
    const includeUnavailable = query.get('includeUnavailable') !== '0';
    const rawLimit = query.get('limit');
    const limit = rawLimit === undefined ? 20 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxSearchPageSize) {
      return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxSearchPageSize} 之间。`);
    }
    const rawCursor = query.get('cursor');

    const libRev = await port.getLibraryRevision(datasetId);
    const catalogRevision = `cat:${libRev}`;

    let offset = 0;
    if (rawCursor !== undefined) {
      if (!rawCursor.startsWith('sr1:') || rawCursor.length > 512) {
        return encodeError(400, 'INVALID_REQUEST', '搜索分页游标格式无效。');
      }
      try {
        const parsed = JSON.parse(Buffer.from(rawCursor.slice(4), 'base64url').toString('utf8')) as {
          ds?: string;
          m?: string;
          q?: string;
          sc?: string;
          ty?: string;
          sec?: string;
          inc?: boolean;
          rev?: string;
          o?: number;
        };
        if (
          parsed.sec !== undefined &&
          parsed.sec !== 'tracks' &&
          parsed.sec !== 'albums' &&
          parsed.sec !== 'artists'
        ) {
          return encodeError(400, 'INVALID_REQUEST', '搜索分页游标分区无效。');
        }
        if (
          parsed.ds !== datasetId ||
          parsed.m !== memberScope ||
          parsed.q !== qText ||
          parsed.sc !== rawScope ||
          parsed.ty !== rawTypes ||
          (rawTypes !== 'all' && parsed.sec !== undefined && parsed.sec !== rawTypes) ||
          Boolean(parsed.inc) !== includeUnavailable ||
          parsed.rev !== catalogRevision
        ) {
          return encodeError(409, 'CATALOG_CURSOR_EXPIRED', '搜索条件或曲库已变更，请从第一页重新搜索。', {
            retryable: true,
            detail: { catalogRevision },
          });
        }
        if (typeof parsed.o !== 'number' || !Number.isSafeInteger(parsed.o) || parsed.o < 0) {
          return encodeError(400, 'INVALID_REQUEST', '搜索分页偏移无效。');
        }
        offset = parsed.o;
      } catch {
        return encodeError(400, 'INVALID_REQUEST', '搜索分页游标解码失败。');
      }
    }

    const wantTracks = rawTypes === 'all' || rawTypes === 'tracks';
    const wantAlbums = rawTypes === 'all' || rawTypes === 'albums';
    const wantArtists = rawTypes === 'all' || rawTypes === 'artists';

    let localTotalTracks = 0;
    let localTrackSlice: readonly MobileOneCatalogTrackRecord[] = [];
    let localTotalAlbums = 0;
    let localAlbumSlice: readonly MobileOneLocalSearchAlbumHit[] = [];
    let localTotalArtists = 0;
    let localArtistSlice: readonly MobileOneUnifiedSearchArtist[] = [];

    if (rawScope !== 'online') {
      if (port.searchLocalCatalogPage) {
        const paged = await port.searchLocalCatalogPage(
          datasetId,
          {
            query: qText,
            catalogRevision,
            includeUnavailable,
            types: rawTypes,
            trackOffset: offset,
            trackLimit: wantTracks ? limit : 0,
            albumOffset: offset,
            albumLimit: wantAlbums ? limit : 0,
            artistOffset: offset,
            artistLimit: wantArtists ? limit : 0,
          },
          signal,
        );
        localTotalTracks = paged.totalTracks;
        localTrackSlice = paged.tracks;
        localTotalAlbums = paged.totalAlbums;
        localAlbumSlice = paged.albums;
        localTotalArtists = paged.totalArtists;
        localArtistSlice = paged.artists;
      } else {
        // Fallback path for synthetic / in-memory ports (e.g., dev-harness) without SQLite paged index:
        // Always hydrate matched albums from their COMPLETE releases so trackCount/discCount/addedAt/artwork match GET /albums/:albumId!
        const needle = qText.toLocaleLowerCase();
        const allLocal = (await port.findTracksByTitle(ctx.datasetId, '', includeUnavailable, signal)).filter(
          (t) => t.source === 'local' && (includeUnavailable || t.available),
        );
        const fullReleaseByAlbumId = new Map(groupTracksIntoReleases(allLocal).map((rel) => [rel.albumId, rel]));

        const scoredTracks: Array<{ track: MobileOneCatalogTrackRecord; rank: number }> = [];
        const matchedAlbums = new Map<
          string,
          { albumId: string; albumArtist: string; title: string; bestAlbumRank: number; matchedTrackCount: number }
        >();
        const localArtistMap = new Map<
          string,
          { name: string; isAlbumArtist: boolean; albums: Set<string>; tracks: Set<string> }
        >();

        for (const tr of allLocal) {
          const albumArtistHit = tr.albumArtist.toLocaleLowerCase().includes(needle);
          const titleHit = tr.title.toLocaleLowerCase().includes(needle);
          const albumHit =
            tr.album.toLocaleLowerCase().includes(needle) ||
            (tr.releaseEdition ? tr.releaseEdition.toLocaleLowerCase().includes(needle) : false);
          const trackArtistHit = tr.artists.some((a) => a.toLocaleLowerCase().includes(needle));
          if (!albumArtistHit && !titleHit && !albumHit && !trackArtistHit) continue;

          const trackRank = albumArtistHit ? 0 : titleHit ? 1 : albumHit ? 2 : 3;
          scoredTracks.push({ track: tr, rank: trackRank });

          const albId =
            tr.albumId ?? `alb:${tr.datasetId}:${sha256Hex([tr.album, tr.albumArtist]).slice(0, 16)}`;
          const albumRank = albumArtistHit ? 0 : albumHit ? 1 : titleHit ? 2 : 3;
          const prevAlb = matchedAlbums.get(albId);
          if (prevAlb) {
            prevAlb.matchedTrackCount += 1;
            if (albumRank < prevAlb.bestAlbumRank) prevAlb.bestAlbumRank = albumRank;
          } else {
            matchedAlbums.set(albId, {
              albumId: albId,
              albumArtist: tr.albumArtist,
              title: tr.album,
              bestAlbumRank: albumRank,
              matchedTrackCount: 1,
            });
          }

          if (albumArtistHit) {
            const key = tr.albumArtist.toLocaleLowerCase();
            const cur = localArtistMap.get(key) ?? {
              name: tr.albumArtist,
              isAlbumArtist: true,
              albums: new Set(),
              tracks: new Set(),
            };
            cur.isAlbumArtist = true;
            cur.albums.add(albId);
            cur.tracks.add(tr.trackId);
            localArtistMap.set(key, cur);
          }
          for (const a of tr.artists) {
            if (!a.toLocaleLowerCase().includes(needle)) continue;
            const key = a.toLocaleLowerCase();
            const cur = localArtistMap.get(key) ?? {
              name: a,
              isAlbumArtist: false,
              albums: new Set(),
              tracks: new Set(),
            };
            cur.albums.add(albId);
            cur.tracks.add(tr.trackId);
            localArtistMap.set(key, cur);
          }
        }

        scoredTracks.sort(
          (a, b) =>
            a.rank - b.rank ||
            a.track.albumArtist.localeCompare(b.track.albumArtist) ||
            a.track.album.localeCompare(b.track.album) ||
            (a.track.discNumber ?? 9999) - (b.track.discNumber ?? 9999) ||
            (a.track.trackNumber ?? 9999) - (b.track.trackNumber ?? 9999) ||
            a.track.trackId.localeCompare(b.track.trackId),
        );
        localTotalTracks = scoredTracks.length;
        localTrackSlice = wantTracks ? scoredTracks.slice(offset, offset + limit).map((s) => s.track) : [];

        const sortedAlbumRefs = [...matchedAlbums.values()].sort(
          (a, b) =>
            a.bestAlbumRank - b.bestAlbumRank ||
            a.albumArtist.localeCompare(b.albumArtist) ||
            a.title.localeCompare(b.title) ||
            a.albumId.localeCompare(b.albumId),
        );
        localTotalAlbums = sortedAlbumRefs.length;
        if (wantAlbums) {
          const pageAlbumRefs = sortedAlbumRefs.slice(offset, offset + limit);
          const resolvedHits: MobileOneLocalSearchAlbumHit[] = [];
          for (const ref of pageAlbumRefs) {
            const fullRel =
              fullReleaseByAlbumId.get(ref.albumId) ??
              (await getAlbumReleaseFallback(ctx, ref.albumId, includeUnavailable));
            if (fullRel) {
              resolvedHits.push({ release: fullRel, matchedTrackCount: ref.matchedTrackCount });
            }
          }
          localAlbumSlice = resolvedHits;
        }

        const localArtistsSorted: MobileOneUnifiedSearchArtist[] = [...localArtistMap.values()]
          .sort((a, b) => {
            if (a.isAlbumArtist !== b.isAlbumArtist) return a.isAlbumArtist ? -1 : 1;
            return b.albums.size - a.albums.size || b.tracks.size - a.tracks.size || a.name.localeCompare(b.name);
          })
          .map((a) => ({
            source: 'local',
            artistId: `lart:${sha256Hex([datasetId, a.name.toLocaleLowerCase()]).slice(0, 16)}`,
            name: a.name,
            matchRole: a.isAlbumArtist ? 'album_artist' : 'track_artist',
            albumCount: a.albums.size,
            trackCount: a.tracks.size,
          }));
        localTotalArtists = localArtistsSorted.length;
        localArtistSlice = wantArtists ? localArtistsSorted.slice(offset, offset + limit) : [];
      }
    }

    const allHearts = wantTracks && localTrackSlice.length > 0 ? await port.listMemberHearts(memberId, signal) : [];
    const heartRecSet = new Set(allHearts.map((h) => h.recording.recordingId));

    // Optional read-only integrated online search (NEVER blocks local search on failure/unlinked!)
    // Computes exact per-section onlineOffset = max(0, offset - localSectionTotal) so local->online transitions never skip items!
    let onlineStatus: MobileOneOnlineIntegrationStatus = DEFAULT_ONLINE_DISABLED_STATUS;
    let onlineTracks: readonly MobileOneUnifiedSearchTrack[] = [];
    let onlineTotalTracks = 0;
    let onlineAlbums: readonly MobileOneUnifiedSearchAlbum[] = [];
    let onlineTotalAlbums = 0;
    let onlineArtists: readonly MobileOneUnifiedSearchArtist[] = [];
    let onlineTotalArtists = 0;

    if (ctx.onlineSearchProvider) {
      if (rawScope === 'local') {
        onlineStatus = await ctx.onlineSearchProvider
          .getStatus({ datasetId, memberId }, signal)
          .catch(() => ({ ...DEFAULT_ONLINE_DISABLED_STATUS, reason: 'unavailable' as const }));
      } else {
        const tagOnlineTracks = (list: readonly MobileOneUnifiedSearchTrack[]): MobileOneUnifiedSearchTrack[] =>
          list.map((t) => ({
            ...t,
            source: 'netease',
            onlineOnly: true,
            originalEligible: false,
            offlineDownloadAllowed: false,
            availableSources: ['netease_online'],
          }));
        const tagOnlineAlbums = (list: readonly MobileOneUnifiedSearchAlbum[]): MobileOneUnifiedSearchAlbum[] =>
          list.map((a) => ({
            ...a,
            source: 'netease',
            onlineOnly: true,
            availableSources: ['netease_online'],
          }));
        const tagOnlineArtists = (list: readonly MobileOneUnifiedSearchArtist[]): MobileOneUnifiedSearchArtist[] =>
          list.map((a) => ({
            ...a,
            source: 'netease',
            matchRole: 'online_artist',
          }));

        const onlineTrackOffset = Math.max(0, offset - localTotalTracks);
        const onlineAlbumOffset = Math.max(0, offset - localTotalAlbums);
        const onlineArtistOffset = Math.max(0, offset - localTotalArtists);
        const needOnlineTracks = wantTracks ? Math.max(0, limit - localTrackSlice.length) : 0;
        const needOnlineAlbums = wantAlbums ? Math.max(0, limit - localAlbumSlice.length) : 0;
        const needOnlineArtists = wantArtists ? Math.max(0, limit - localArtistSlice.length) : 0;

        try {
          if (rawTypes !== 'all') {
            const secOffset =
              rawTypes === 'tracks'
                ? onlineTrackOffset
                : rawTypes === 'albums'
                  ? onlineAlbumOffset
                  : onlineArtistOffset;
            const secNeed =
              rawTypes === 'tracks'
                ? needOnlineTracks
                : rawTypes === 'albums'
                  ? needOnlineAlbums
                  : needOnlineArtists;
            const onlineRes = await ctx.onlineSearchProvider.search(
              { datasetId, memberId, query: qText, types: rawTypes, limit: Math.max(1, secNeed), offset: secOffset },
              signal,
            );
            onlineStatus = onlineRes.status;
            if (onlineStatus.enabled) {
              onlineTracks = tagOnlineTracks(onlineRes.tracks);
              onlineTotalTracks = onlineRes.totalTracks;
              onlineAlbums = tagOnlineAlbums(onlineRes.albums);
              onlineTotalAlbums = onlineRes.totalAlbums;
              onlineArtists = tagOnlineArtists(onlineRes.artists);
              onlineTotalArtists = onlineRes.totalArtists;
            }
          } else if (onlineTrackOffset === onlineAlbumOffset && onlineAlbumOffset === onlineArtistOffset) {
            const onlineRes = await ctx.onlineSearchProvider.search(
              { datasetId, memberId, query: qText, types: 'all', limit, offset: onlineTrackOffset },
              signal,
            );
            onlineStatus = onlineRes.status;
            if (onlineStatus.enabled) {
              onlineTracks = tagOnlineTracks(onlineRes.tracks);
              onlineTotalTracks = onlineRes.totalTracks;
              onlineAlbums = tagOnlineAlbums(onlineRes.albums);
              onlineTotalAlbums = onlineRes.totalAlbums;
              onlineArtists = tagOnlineArtists(onlineRes.artists);
              onlineTotalArtists = onlineRes.totalArtists;
            }
          } else {
            const [trRes, alRes, arRes] = await Promise.all([
              ctx.onlineSearchProvider.search(
                { datasetId, memberId, query: qText, types: 'tracks', limit: Math.max(1, needOnlineTracks), offset: onlineTrackOffset },
                signal,
              ),
              ctx.onlineSearchProvider.search(
                { datasetId, memberId, query: qText, types: 'albums', limit: Math.max(1, needOnlineAlbums), offset: onlineAlbumOffset },
                signal,
              ),
              ctx.onlineSearchProvider.search(
                { datasetId, memberId, query: qText, types: 'artists', limit: Math.max(1, needOnlineArtists), offset: onlineArtistOffset },
                signal,
              ),
            ]);
            onlineStatus = trRes.status;
            if (onlineStatus.enabled) {
              onlineTracks = tagOnlineTracks(trRes.tracks);
              onlineTotalTracks = trRes.totalTracks;
              onlineAlbums = tagOnlineAlbums(alRes.albums);
              onlineTotalAlbums = alRes.totalAlbums;
              onlineArtists = tagOnlineArtists(arRes.artists);
              onlineTotalArtists = arRes.totalArtists;
            }
          }
        } catch {
          onlineStatus = {
            enabled: false,
            provider: 'netease',
            memberLinked: false,
            reason: 'unavailable',
            offlineDownloadAllowed: false,
          };
        }
      }
    }

    const makeNextCursor = (section: 'tracks' | 'albums' | 'artists', nextOffset: number): string =>
      `sr1:${Buffer.from(
        JSON.stringify({
          ds: datasetId,
          m: memberScope,
          q: qText,
          sc: rawScope,
          ty: rawTypes,
          sec: section,
          inc: includeUnavailable,
          rev: catalogRevision,
          o: nextOffset,
        }),
        'utf8',
      ).toString('base64url')}`;

    // Paginate tracks (local first, then online)
    let trackItems: MobileOneUnifiedSearchTrack[] = [];
    const totalTracks = wantTracks ? localTotalTracks + onlineTotalTracks : 0;
    if (wantTracks) {
      const recIds = [...new Set(localTrackSlice.map((t) => t.recordingId).filter((r): r is string => Boolean(r)))];
      const searchTitleHints = new Map<string, string>();
      for (const t of localTrackSlice) {
        if (t.recordingId && t.title && !searchTitleHints.has(t.recordingId)) {
          searchTitleHints.set(t.recordingId, t.title);
        }
      }
      const sibsByRec =
        recIds.length > 0
          ? await port.findTracksByRecordingIds(datasetId, recIds, signal, allHearts, searchTitleHints)
          : new Map<string, MobileOneCatalogTrackRecord[]>();
      for (const tr of localTrackSlice) {
        const art = (
          await resolveArtworkWithFallback(ctx, {
            artworkId: tr.artworkId ?? null,
            albumId: tr.albumId ?? null,
            track: tr,
            includeBytes: false,
          })
        ).meta;
        const origElig = isTrackOriginalEligible(tr);
        trackItems.push({
          source: 'local',
          onlineOnly: false,
          offlineDownloadAllowed: origElig,
          trackId: tr.trackId,
          albumId: tr.albumId ?? null,
          recordingId: tr.recordingId,
          versionId: tr.versionId,
          contentRevision: tr.contentRevision,
          title: tr.title,
          artists: [...tr.artists],
          album: tr.album,
          albumArtist: tr.albumArtist,
          editionLabel: tr.editionLabel,
          durationMs: tr.durationMs,
          available: tr.available,
          originalEligible: origElig,
          availableSources: classifyTrackAvailableSources(tr),
          sameRecordingEditionCount: tr.recordingId ? (sibsByRec.get(tr.recordingId)?.length ?? 1) : 1,
          hearted: Boolean(tr.recordingId && heartRecSet.has(tr.recordingId)),
          artwork: art,
        });
      }
      if (trackItems.length < limit && onlineTracks.length > 0) {
        const remaining = limit - trackItems.length;
        trackItems = [...trackItems, ...onlineTracks.slice(0, remaining)];
      }
    }

    // Paginate albums (local COMPLETE releases first, then online)
    let albumItems: MobileOneUnifiedSearchAlbum[] = [];
    const totalAlbums = wantAlbums ? localTotalAlbums + onlineTotalAlbums : 0;
    if (wantAlbums) {
      for (const hit of localAlbumSlice) {
        const rel = hit.release;
        const rep = rel.tracks.find((t) => Boolean(t.artworkId)) ?? rel.tracks[0] ?? null;
        const art = (
          await resolveArtworkWithFallback(ctx, {
            artworkId: rep?.artworkId ?? null,
            albumId: rel.albumId,
            track: rep,
            includeBytes: false,
          })
        ).meta;
        albumItems.push({
          source: 'local',
          onlineOnly: false,
          albumId: rel.albumId,
          title: rel.title,
          releaseEdition: rel.releaseEdition,
          albumArtist: rel.albumArtist,
          artists: [...rel.artists],
          year: rel.year,
          trackCount: rel.trackCount,
          discCount: rel.discCount,
          matchedTrackCount: hit.matchedTrackCount,
          addedAt: rel.addedAt,
          addedAtMs: rel.addedAtMs,
          addedAtSource: rel.addedAtSource,
          availableSources: collectReleaseAvailableSources(rel.tracks),
          artwork: art,
        });
      }
      if (albumItems.length < limit && onlineAlbums.length > 0) {
        const remaining = limit - albumItems.length;
        albumItems = [...albumItems, ...onlineAlbums.slice(0, remaining)];
      }
    }

    // Paginate artists (local albumArtist -> local trackArtist -> onlineArtist)
    let artistItems: MobileOneUnifiedSearchArtist[] = [];
    const totalArtists = wantArtists ? localTotalArtists + onlineTotalArtists : 0;
    if (wantArtists) {
      artistItems = [...localArtistSlice];
      if (artistItems.length < limit && onlineArtists.length > 0) {
        const remaining = limit - artistItems.length;
        artistItems = [...artistItems, ...onlineArtists.slice(0, remaining)];
      }
    }

    const tracksHasMore = trackItems.length > 0 && offset + trackItems.length < totalTracks;
    const albumsHasMore = albumItems.length > 0 && offset + albumItems.length < totalAlbums;
    const artistsHasMore = artistItems.length > 0 && offset + artistItems.length < totalArtists;

    const response: MobileOneUnifiedSearchResponse = {
      contractVersion: MOBILE_ONE_CONTRACT_VERSION,
      datasetId,
      memberScope,
      catalogRevision,
      query: qText,
      scope: rawScope,
      types: rawTypes,
      readonly: true,
      onlineStatus,
      tracks: {
        total: totalTracks,
        items: trackItems,
        hasMore: tracksHasMore,
        nextCursor: tracksHasMore ? makeNextCursor('tracks', offset + trackItems.length) : null,
      },
      albums: {
        total: totalAlbums,
        items: albumItems,
        hasMore: albumsHasMore,
        nextCursor: albumsHasMore ? makeNextCursor('albums', offset + albumItems.length) : null,
      },
      artists: {
        total: totalArtists,
        items: artistItems,
        hasMore: artistsHasMore,
        nextCursor: artistsHasMore ? makeNextCursor('artists', offset + artistItems.length) : null,
      },
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // Should never be reached for matching routes
  if (isC19MobileOneRequest(method, path)) {
    throw new OneOriginalError(404, 'NOT_FOUND', '未找到请求的 Mousa One 目录或资料接口。');
  }
  return null;
}
