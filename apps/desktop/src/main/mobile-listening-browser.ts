import {
  isLibraryReadCommand, MOUSA_LOCAL_CHANNELS, isMousaLocalChannelId,
  type IpcCommand, type IpcCommandPayloads, type IpcCommandResults, type LocalAlbumSummary,
} from '@music-bridge/contracts';
import { MobileServiceError } from '../../../../packages/bridge-core/src/mobile/types.js';
import { mobileAlbumId, parseMobileAlbumId } from '../../../../packages/bridge-core/src/mobile/local-album-identity.js';
import { extractPureAlbumTitle, foldAlbumsIntoWorks } from '../../../../packages/bridge-core/src/governance/work-folding.js';
import { normalizeArtistAliasKey } from '../../../../packages/bridge-core/src/governance/store.js';

type Read = <C extends IpcCommand>(command: C, payload: IpcCommandPayloads[C]) => Promise<IpcCommandResults[C]>;

/** 仅对受读取取消协议支持的命令透传 `{ signal }`，避免 CoreSupervisor 以 INVALID_IPC_REQUEST 拒绝本地频道/流派/声学只读查询。 */
export function createBrowseIpcReader(
  request: <C extends IpcCommand>(
    command: C,
    payload: IpcCommandPayloads[C],
    expectedDatasetId?: string,
    read?: { signal?: AbortSignal },
  ) => Promise<IpcCommandResults[C]>,
  datasetId: string,
  signal: AbortSignal,
): Read {
  return (command, payload) =>
    isLibraryReadCommand(command)
      ? request(command, payload, datasetId, { signal })
      : request(command, payload, datasetId);
}

interface ListeningRow {
  id: string;
  title: string;
  shortTitle?: string | undefined;
  badge?: string | undefined;
  accent?: string | undefined;
  sampleTrackIds?: string[] | undefined;
  detail?: string | undefined;
  kind?: string | undefined;
  source?: 'local' | 'netease';
  artist?: string | undefined;
  album?: string | undefined;
  version?: string | undefined;
  format?: string | undefined;
  count?: number;
}

export interface ListeningPage {
  title: string;
  rows: ListeningRow[];
  total: number | null;
  next: number | null;
  revision?: string | undefined;
  conditions?: string[];
  languages?: { code: string; label: string; trackCount: number }[];
  genres?: { code: string; label: string; trackCount: number; subGenres: readonly { code: string; label: string; trackCount: number }[] }[];
  semanticTags?: { code: string; label: string; trackCount: number }[];
}

function invalid(): never { throw new MobileServiceError(400, 'INVALID_REQUEST'); }

export interface BrowseListeningOptions {
  canonicalizeArtist?: (name: string) => string;
  isPinnedPrimary?: (album: LocalAlbumSummary) => boolean;
}

export async function browseListening(
  query: ReadonlyMap<string, string>,
  read: Read,
  datasetId?: string,
  options?: BrowseListeningOptions,
): Promise<ListeningPage> {
  const kind = query.get('kind');
  const id = query.get('id') ?? '';
  const q = query.get('q')?.trim() ?? '';
  const offset = Number(query.get('offset') ?? '0');
  const limit = 60;
  if (q.length > 200 || id.length > 256 || !Number.isSafeInteger(offset) || offset < 0) return invalid();
  const page = { offset, limit };
  const slice = (title: string, rows: ListeningRow[], revision?: string): ListeningPage => ({
    title, rows: rows.slice(offset, offset + limit), total: rows.length,
    next: offset + limit < rows.length ? offset + limit : null, ...(revision ? { revision } : {}),
  });
  if (kind === 'album-editions') {
    if (!id || !datasetId) return slice('发行版本', []);
    const parsed = parseMobileAlbumId(id, datasetId);
    if (!parsed) return slice('发行版本', []);
    const artistHint = query.get('tag')?.trim() || undefined;
    const pureTitle = extractPureAlbumTitle(q, artistHint);
    if (!pureTitle || pureTitle.length < 1) return slice('发行版本', []);
    try {
      // 完整拉取同名候选（分页上限 1000 条），避免热门/通用标题超过 100 条时漏掉目标专辑与同作品其他版本
      const collected: LocalAlbumSummary[] = [];
      const seenKeys = new Set<string>();
      for (let searchOffset = 0; searchOffset < 1000; searchOffset += 100) {
        const searched = await read('localArtist.search', { query: pureTitle, offset: searchOffset, limit: 100 });
        const batch = searched?.albums?.items ?? [];
        for (const alb of batch) {
          const k = `${alb.rootId}\0${alb.id}`;
          if (!seenKeys.has(k)) {
            seenKeys.add(k);
            collected.push(alb);
          }
        }
        const total = typeof searched?.albums?.total === 'number' ? searched.albums.total : collected.length;
        if (batch.length === 0 || searchOffset + batch.length >= total) break;
      }
      let canonicalizeArtist = options?.canonicalizeArtist;
      if (!canonicalizeArtist) {
        try {
          const aliasReply = await read('libraryGovernance.listArtistAliases', {}) as { rules?: readonly { aliasKey: string; canonicalName: string }[] } | undefined;
          if (aliasReply?.rules && Array.isArray(aliasReply.rules) && aliasReply.rules.length > 0) {
            const aliasMap = new Map(aliasReply.rules.map(r => [r.aliasKey, r.canonicalName]));
            canonicalizeArtist = (name: string) => aliasMap.get(normalizeArtistAliasKey(name)) ?? name;
          }
        } catch {
          // 离线/单测桩未实现治理别名查询时安全回退
        }
      }
      const folded = foldAlbumsIntoWorks(collected, {
        foldMultiEditions: true,
        includeWholeDiscBackups: false,
        includeEmptyAlbums: false,
        ...(canonicalizeArtist ? { canonicalizeArtist } : {}),
        ...(options?.isPinnedPrimary ? { isPinnedPrimary: options.isPinnedPrimary } : {}),
      });
      const work = parsed.kind === 'canonical'
        ? folded.workByAlbumKey.get(`${parsed.rootId}\0${parsed.albumKey}`)
        : folded.works.find(w => w.editions.some(ed => ed.id === parsed.editionId));
      if (!work || work.editions.length < 2) return slice(pureTitle, []);
      const rows: ListeningRow[] = work.editions.map(ed => {
        const base = ed.versionLabel?.trim() || (ed.isWholeDiscBackup ? '整轨母带备份' : ed.year ? `${ed.year} 版` : ed.title);
        const fmts = ed.audioFormats.slice(0, 2).map(f => f.toUpperCase()).join('/');
        const versionParts = [ed.year, fmts].filter(Boolean);
        return {
          id: mobileAlbumId(datasetId, ed.rootId, ed.id),
          kind: ed.isWholeDiscBackup ? 'whole-disc-backup' : 'edition',
          title: base,
          ...(versionParts.length ? { version: versionParts.join(' · ') } : {}),
          ...(ed.isWholeDiscBackup ? { badge: '整轨备份' } : ed.isPrimary ? { badge: '首选' } : {}),
          count: ed.trackCount,
          album: ed.title,
        };
      });
      return { title: pureTitle, rows, total: rows.length, next: null };
    } catch {
      return slice(pureTitle, []);
    }
  }
  if (kind === 'channels') {
    const previews = await read('mousaDaily35.getLocalChannelPreviews', {});
    return slice('本地精选频道', MOUSA_LOCAL_CHANNELS.map(channel => {
      const preview = previews.channels.find(item => item.channelId === channel.id);
      return {
        id: channel.id,
        kind: 'channel',
        title: channel.title,
        shortTitle: channel.shortTitle,
        badge: channel.badge,
        accent: channel.accent,
        detail: channel.subtitle,
        count: preview?.totalMatched ?? 0,
        ...(preview?.sampleTrackIds?.length ? { sampleTrackIds: [...preview.sampleTrackIds] } : {}),
      };
    }));
  }
  if (kind === 'channel') {
    if (!isMousaLocalChannelId(id)) return invalid();
    const seed = Number(query.get('seed') ?? '0');
    const result = await read('mousaDaily35.getLocalChannel', { channelId: id, ...(seed > 0 ? { refresh: true } : {}) });
    return slice(result.channel.title, result.items.flatMap(({ recording, localTrackId, audioFormat, reasonText }) => {
      const source = recording.sources.find(s => s.sourceKind === 'local' && (s.sourceEntityId === localTrackId || s.trackId === localTrackId));
      if (source?.isCueSegment) return [];
      return [{ source: 'local', id: localTrackId, title: recording.title, artist: recording.artists.join(' / '),
        album: recording.album, version: source?.editionLabel ?? recording.versionMarkers.join(' · '), format: audioFormat, detail: reasonText }];
    }), [result.generatedDate, result.seedSalt].join('/'));
  }
  if (kind === 'semantic') {
    const tag = query.get('genre') || undefined;
    if (tag && tag.length > 100) return invalid();
    const [overview, result] = await Promise.all([
      read('musicAnalysis.getOverview', {}),
      read('musicAnalysis.queryTracks', { ...(tag ? { tag } : {}), ...(q ? { query: q } : {}), limit, offset }),
    ]);
    return {
      title: '声学语义标签',
      total: result.total,
      next: result.hasMore ? offset + result.items.length : null,
      semanticTags: overview.tagBuckets.map(b => ({ code: b.tag, label: b.label, trackCount: b.count })),
      rows: result.items.flatMap(t => {
        if (t.playable === false || t.resolvedLocalTrackId === null) return [];
        const localId = t.resolvedLocalTrackId ?? (t.isCueSegment ? null : t.sourceEntityId);
        if (!localId) return [];
        const meta: string[] = [];
        if (t.keyName) meta.push(t.keyName);
        if (t.bpm) meta.push(`${Math.round(t.bpm)} BPM`);
        if (t.dynamicRangeDb && t.dynamicRangeDb < 35) meta.push(`DR ${t.dynamicRangeDb.toFixed(1)}`);
        return [{
          source: 'local' as const,
          id: localId,
          title: t.title,
          artist: t.artist,
          album: t.album || undefined,
          detail: meta.length > 0 ? meta.join(' · ') : undefined,
        }];
      }),
    };
  }
  if (kind === 'explore' || kind === 'genres') {
    const language = query.get('language') || undefined;
    const primaryGenre = query.get('genre') || undefined;
    const subGenre = query.get('sub') || undefined;
    const semanticTag = (query.get('tag') || (kind === 'explore' ? query.get('type') : '') || '').trim() || undefined;
    if ([language, primaryGenre, subGenre, semanticTag].some(value => value && value.length > 100)) return invalid();
    const filters = { ...(language ? { language } : {}), ...(primaryGenre ? { primaryGenre } : {}) };
    const [facets, semanticOverview] = await Promise.all([
      read('libraryGovernance.getGenreFacets', filters),
      kind === 'explore'
        ? read('musicAnalysis.getOverview', {}).catch(() => null)
        : Promise.resolve(null),
    ]);
    const semanticTags = semanticOverview
      ? semanticOverview.tagBuckets.filter(b => b.count > 0).map(b => ({ code: b.tag, label: b.label, trackCount: b.count }))
      : undefined;
    try {
      const result = await read('libraryGovernance.listTracksByFacet', {
        ...page,
        ...filters,
        ...(subGenre ? { subGenre } : {}),
        ...(semanticTag ? { semanticTag } : {}),
        ...(q ? { query: q } : {}),
      });
      return {
        title: kind === 'explore' ? '电台与风格' : '流派与语种',
        total: result.total,
        next: offset + result.items.length < result.total ? offset + result.items.length : null,
        languages: [...facets.languages],
        genres: [...facets.genres],
        ...(semanticTags ? { semanticTags } : {}),
        revision: result.revision,
        rows: result.items.map(t => ({
          source: 'local',
          id: t.trackId,
          title: t.title,
          artist: t.artist,
          album: t.album,
          ...(t.editionLabel ? { version: t.editionLabel } : {}),
          format: t.audioFormat,
        })),
      };
    } catch (error) {
      if (offset === 0 && (facets.languages.length > 0 || facets.genres.length > 0 || (semanticTags?.length ?? 0) > 0)) {
        return {
          title: kind === 'explore' ? '电台与风格' : '流派与语种',
          total: 0,
          next: null,
          languages: [...facets.languages],
          genres: [...facets.genres],
          ...(semanticTags ? { semanticTags } : {}),
          conditions: ['曲库索引正在刷新，请稍后重试或点选具体条件。'],
          rows: [],
        };
      }
      throw error;
    }
  }
  if (kind === 'netease') {
    const lists = await read('library.playlists', {});
    return slice('我的网易云歌单', lists.map(p => ({ id: p.id, title: p.name, count: p.trackCount, kind: 'netease-list', detail: p.ownership === 'created' ? '我创建的' : p.ownership === 'collected' ? '我收藏的' : undefined })));
  }
  if (kind === 'netease-list') {
    if (!/^[1-9][0-9]{0,31}$/.test(id)) return invalid();
    const result = await read('library.playlist', { playlistId: id, page });
    return { title: result.name, total: result.tracks.total, next: result.tracks.hasMore ? offset + result.tracks.items.length : null,
      revision: result.snapshotVersion, rows: result.tracks.items.map(t => ({
        source: 'netease', id: t.id, title: t.title, artist: t.artists.join(' / '), album: t.album, version: t.version, format: t.format,
      })) };
  }
  if (kind === 'legacy-smart') {
    const result = await read('smartPlaylist.legacy', {});
    return slice('旧版 Mac 智能歌单', result.items.map(row => ({ ...row, kind: 'legacy-import' })));
  }
  if (kind === 'smart') {
    if (!q) return slice('智能歌单', []);
    const seed = Number(query.get('seed') ?? 0);
    if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0x7fffffff || offset) return invalid();
    const result = await read('smartPlaylist.generateDraft', { query: q, limit: 35, shuffleSeed: seed });
    const intent = result.intent;
    const conditions = [intent.canonicalArtist ?? intent.artist, intent.yearFrom && String(intent.yearFrom),
      intent.yearTo && String(intent.yearTo), intent.language, intent.primaryGenre, intent.subGenre,
      intent.versionFilter, intent.audioFormatFilter, ...intent.vibeKeywords].filter((s): s is string => typeof s === 'string' && !!s);
    return { ...slice(intent.suggestedTitle, result.tracks.map(t => ({
      id: t.localTrackId ?? t.neteaseTrackId ?? t.trackId, source: t.sourceKind, title: t.title, artist: t.artist,
      album: t.album, version: t.editionLabel, format: t.audioFormat, detail: t.matchReasons.join(' · '),
    }))), conditions, revision: result.draftId };
  }
  if (kind === 'roon-favorites') {
    const result = await read('favorites.list', { page });
    return { title: 'Roon 收藏', total: result.total, next: result.hasMore ? offset + result.items.length : null,
      rows: result.items.map(t => ({ id: t.favoriteId, kind: 'favorite-' + t.kind, title: t.title, artist: t.artist, album: t.album, version: t.version })) };
  }
  const root = { 'roon-albums': 'roon.library.albums', 'roon-artists': 'roon.library.artists',
    'roon-genres': 'roon.library.genres', 'roon-playlists': 'roon.library.playlists' } as const;
  const child = { 'roon-album': 'roon.library.album', 'roon-artist': 'roon.library.artist',
    'roon-genre': 'roon.library.genre', 'roon-playlist': 'roon.library.playlist' } as const;
  const roonPage = async () => {
    if (kind && Object.hasOwn(root, kind)) return read(root[kind as keyof typeof root], { page });
    if (kind && Object.hasOwn(child, kind) && /^musicbridge-v2-entity-[a-f0-9-]{36}$/.test(id)) {
      return read(child[kind as keyof typeof child], { reference: id, page });
    }
    if (kind === 'roon-search' && q) {
      const filter = query.get('type');
      return read('roon.library.search', { query: q, page, ...(filter === 'artist' || filter === 'track' || filter === 'album' ? { kind: filter } : {}) });
    }
    return invalid();
  };
  const result = await roonPage();
  return { title: 'Roon 曲库', total: result.total ?? null,
    next: result.hasMore === true || (result.hasMore === undefined && result.total !== undefined && offset + result.items.length < result.total)
      ? result.nextOffset ?? offset + result.items.length : null, revision: result.sourceEpoch,
    rows: result.items.map(t => ({ id: t.reference, kind: 'roon-' + t.kind, title: t.title, detail: t.subtitle,
      artist: t.artist, album: t.album, version: t.version, format: t.format })) };
}
