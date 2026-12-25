import type { MousaDaily35RecallChannel, MousaRecordingSummary, TrackSummary } from '@music-bridge/contracts';
import type { NeteasePort, NeteaseRequestOptions } from '../netease/types.js';
import { computeRecordingIdentity, primaryArtistKey } from './recording-identity.js';
import type { RecommendationsStore, StoredHeartSeed } from './store.js';

/**
 * 只读云端协同口味召回器（严格零回写 + 本地 SQLite TTL 缓存 + 严格家庭成员隔离）：
 *
 * 1. 机主账号（`mousa:owner` 或单机主历史 `netease:` 域）可使用：
 *    - 网易云每日推荐（`recommend_songs`）
 *    - 网易云原生心动列表（`playmode_intelligence_list`）
 *    - 本人自建主题歌单共现图谱（`user_playlist` + `playlist_track_all`）
 *    - 物品协同过滤（`simi_song`、`simi_artist`、`artist_top_song`）
 * 2. 其他家庭成员（`member:<uuid>`）严格隔离：
 *    - 绝不读取机主个人日推、机主心动歌单或机主自建歌单；
 *    - 仅允许以**该成员自己的红心曲目/艺人**为种子查询客观物品协同（`simi_song` / `simi_artist` / `artist_top_song`）。
 * 3. 所有外网调用均有严格单次超时（3.5s）和总预算（7.5s / 3.2s），离线或限流时静默返回已缓存或空结果，绝不阻塞出单。
 */

export interface CloudTasteTrackCandidate {
  readonly track: TrackSummary;
  readonly channel: MousaDaily35RecallChannel;
  readonly rank: number;
  readonly seedRecordingId?: string;
  readonly seedTitle?: string;
  readonly reasonDetail?: string;
  readonly evidenceTag?: string;
  readonly playlistCoCount?: number;
}

export interface Daily35CloudTasteBundle {
  readonly candidates: readonly CloudTasteTrackCandidate[];
  /** 已知高口碑/代表作规范化 workKey 集合（用于给本地 14.5 万整张专辑库里的主打神曲加权，压制专辑过场曲）。 */
  readonly representativeWorkKeys: ReadonlySet<string>;
  /** 个人自建歌单共现邻居表（recordingId -> 同歌单共现曲目列表）。 */
  readonly playlistCoWorkKeys: ReadonlySet<string>;
  readonly cloudUsed: boolean;
}

export interface HeartbeatCloudTasteBundle {
  readonly intelligenceTracks: readonly TrackSummary[];
  readonly similarTracks: readonly TrackSummary[];
  readonly playlistCoTracks: readonly TrackSummary[];
  readonly artistTopTracks: readonly TrackSummary[];
  readonly representativeWorkKeys: ReadonlySet<string>;
  readonly cloudUsed: boolean;
}

const TTL_DAILY_MS = 12 * 3_600_000;
const TTL_SIMI_SONG_MS = 24 * 3_600_000;
const TTL_ARTIST_META_MS = 7 * 24 * 3_600_000;
const TTL_USER_PLAYLIST_CO_MS = 24 * 3_600_000;
const TTL_HEARTBEAT_LIST_MS = 6 * 3_600_000;

export function isOwnerAccountDomain(accountDomain: string): boolean {
  const clean = accountDomain.trim();
  if (!clean) return false;
  if (clean.startsWith('member:')) return false;
  return clean === 'mousa:owner' || clean === 'local-default' || clean.startsWith('netease:');
}

function workKeyOfTrack(track: { title: string; artists: readonly string[] }): string {
  return computeRecordingIdentity({ title: track.title, artists: track.artists }).workKey;
}

const CLOUD_TASTE_PRUNE_INTERVAL_MS = 60 * 60_000;
let lastCloudTastePruneAtMs = 0;

function maybePruneCloudTasteCache(store: RecommendationsStore, nowMs: number): void {
  if (nowMs - lastCloudTastePruneAtMs < CLOUD_TASTE_PRUNE_INTERVAL_MS) return;
  lastCloudTastePruneAtMs = nowMs;
  try {
    store.pruneExpiredCloudTasteCache(nowMs);
  } catch {
    // 清理失败不影响主召回流程
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T, onTimeout?: () => void): Promise<T> {
  if (ms <= 0) {
    onTimeout?.();
    return fallback;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>(resolve => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve(fallback);
        }, ms);
        timer.unref?.();
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function extractNeteaseTrackId(recording: MousaRecordingSummary): string | undefined {
  const src = recording.sources.find(s => s.sourceKind === 'netease' && /^\d+$/u.test(s.sourceEntityId));
  return src?.sourceEntityId;
}

async function cachedCall<T>(
  store: RecommendationsStore,
  cacheKey: string,
  ttlMs: number,
  nowMs: number,
  budgetEndMs: number,
  perCallTimeoutMs: number,
  fetcher: (reqOpts: NeteaseRequestOptions) => Promise<T>,
  isCacheable: (value: T) => boolean,
  fallback: T,
): Promise<{ value: T; fromCloudOrCache: boolean }> {
  const cached = store.getCloudTasteCache<T>(cacheKey, nowMs);
  if (cached !== undefined) {
    return { value: cached, fromCloudOrCache: true };
  }
  const remain = budgetEndMs - Date.now();
  if (remain < 250) return { value: fallback, fromCloudOrCache: false };
  const timeout = Math.min(perCallTimeoutMs, remain);
  const controller = new AbortController();
  const value = await withTimeout(
    fetcher({ priority: 'background', timeoutMs: timeout, signal: controller.signal }).catch(() => fallback),
    timeout,
    fallback,
    () => controller.abort(),
  );
  if (isCacheable(value)) {
    store.setCloudTasteCache(cacheKey, value, ttlMs, nowMs);
    return { value, fromCloudOrCache: true };
  }
  return { value: fallback, fromCloudOrCache: false };
}

async function resolveArtistIdCached(
  store: RecommendationsStore,
  netease: NeteasePort,
  artistName: string,
  nowMs: number,
  budgetEndMs: number,
  perCallTimeoutMs: number,
): Promise<string | undefined> {
  const clean = artistName.trim();
  if (!clean || clean === '未知艺人') return undefined;
  const key = `artist_id:${clean.toLocaleLowerCase()}`;
  const res = await cachedCall<string | null>(
    store,
    key,
    TTL_ARTIST_META_MS,
    nowMs,
    budgetEndMs,
    perCallTimeoutMs,
    async (reqOpts) => {
      const page = await netease.searchArtists(clean, { offset: 0, limit: 3 }, reqOpts);
      const exact = page.items.find(a => a.name.trim().toLocaleLowerCase() === clean.toLocaleLowerCase())
        ?? page.items[0];
      return exact?.id ?? null;
    },
    v => typeof v === 'string' && v.length > 0,
    null,
  );
  return res.value ?? undefined;
}

async function resolveLikedPlaylistIdCached(
  store: RecommendationsStore,
  netease: NeteasePort,
  accountDomain: string,
  nowMs: number,
  budgetEndMs: number,
  perCallTimeoutMs: number,
): Promise<string | undefined> {
  const key = `liked_pid:${accountDomain}`;
  const res = await cachedCall<string | null>(
    store,
    key,
    TTL_USER_PLAYLIST_CO_MS,
    nowMs,
    budgetEndMs,
    perCallTimeoutMs,
    async (reqOpts) => {
      const playlists = await netease.getUserPlaylists(reqOpts);
      // 网易云用户歌单列表第一项或 specialType=5 / 名称含「喜欢的音乐」即为红心歌单
      const liked = playlists.find(p => /喜欢的音乐/u.test(p.name)) ?? playlists[0];
      return liked?.id ?? null;
    },
    v => typeof v === 'string' && v.length > 0,
    null,
  );
  return res.value ?? undefined;
}

/**
 * 为「每日私藏 v3」采集只读网易云协同过滤与自建歌单共现信号。
 */
export async function collectDaily35CloudTasteSignals(options: {
  store: RecommendationsStore;
  netease: NeteasePort;
  accountDomain: string;
  recommendationDate: string;
  seeds: readonly StoredHeartSeed[];
  nowMs: number;
  totalBudgetMs?: number;
  perCallTimeoutMs?: number;
}): Promise<Daily35CloudTasteBundle> {
  const { store, netease, accountDomain, recommendationDate, seeds, nowMs } = options;
  maybePruneCloudTasteCache(store, nowMs);
  if (!netease.configured) {
    return { candidates: [], representativeWorkKeys: new Set(), playlistCoWorkKeys: new Set(), cloudUsed: false };
  }

  const allowPersonal = isOwnerAccountDomain(accountDomain);
  const totalBudgetMs = options.totalBudgetMs ?? 7_500;
  const perCallTimeoutMs = options.perCallTimeoutMs ?? 3_500;
  const budgetEndMs = Date.now() + totalBudgetMs;

  const candidates: CloudTasteTrackCandidate[] = [];
  const representativeWorkKeys = new Set<string>();
  const playlistCoWorkKeys = new Set<string>();
  let cloudUsed = false;

  // 1. 机主专属：网易云每日推荐（含全站协同过滤与用户十年画像）
  if (allowPersonal) {
    const dailyRes = await cachedCall<readonly TrackSummary[]>(
      store,
      `ne_daily:${accountDomain}:${recommendationDate}`,
      TTL_DAILY_MS,
      nowMs,
      budgetEndMs,
      perCallTimeoutMs,
      async (reqOpts) => {
        const snap = await netease.getDailyRecommendations(reqOpts);
        return snap.tracks.slice(0, 35);
      },
      arr => Array.isArray(arr) && arr.length > 0,
      [],
    );
    if (dailyRes.fromCloudOrCache && dailyRes.value.length > 0) {
      cloudUsed = true;
      dailyRes.value.forEach((track, idx) => {
        representativeWorkKeys.add(workKeyOfTrack(track));
        candidates.push({
          track,
          channel: 'netease-daily',
          rank: idx,
          reasonDetail: '云端十年口味协同命中',
          evidenceTag: '协同推荐',
        });
      });
    }
  }

  // 2. 机主专属：本人自建歌单共现图谱（从你十几年亲手整理的主题歌单里发掘与红心同组的宝藏好歌）
  if (allowPersonal && Date.now() < budgetEndMs - 400) {
    const heartWorkKeys = new Set(seeds.map(s => s.recording.workKey));
    const playlistCoRes = await cachedCall<Array<{ track: TrackSummary; playlistName: string; overlap: number }>>(
      store,
      `ne_user_pl_co:${accountDomain}`,
      TTL_USER_PLAYLIST_CO_MS,
      nowMs,
      budgetEndMs,
      perCallTimeoutMs,
      async (reqOpts) => {
        const playlists = await netease.getUserPlaylists(reqOpts);
        // 跳过第一张“我喜欢的音乐”红心总表，取用户自建/收藏主题歌单前 6 张
        const themed = playlists.filter(p => !/喜欢的音乐/u.test(p.name) && (p.trackCount ?? 1) >= 4).slice(0, 6);
        const scored = new Map<string, { track: TrackSummary; playlistName: string; overlap: number }>();
        for (const pl of themed) {
          if (reqOpts.signal?.aborted || Date.now() >= budgetEndMs - 400) break;
          const subTimeout = Math.min(perCallTimeoutMs, Math.max(300, budgetEndMs - Date.now()));
          const subController = new AbortController();
          const onParentAbort = (): void => subController.abort();
          reqOpts.signal?.addEventListener('abort', onParentAbort, { once: true });
          let detail: Awaited<ReturnType<NeteasePort['getPlaylist']>> | null = null;
          try {
            detail = await withTimeout(
              netease.getPlaylist(pl.id, { offset: 0, limit: 60 }, { priority: 'background', timeoutMs: subTimeout, signal: subController.signal }).catch(() => null),
              subTimeout,
              null,
              () => subController.abort(),
            );
          } finally {
            reqOpts.signal?.removeEventListener('abort', onParentAbort);
          }
          if (!detail || !detail.tracks.items.length) continue;
          let overlapWithHearts = 0;
          for (const tr of detail.tracks.items) {
            if (heartWorkKeys.has(workKeyOfTrack(tr))) overlapWithHearts += 1;
          }
          // 歌单里至少含 1 首本人红心（或为个人精心主题歌单），才视为高相关私人共现
          const weight = overlapWithHearts > 0 ? overlapWithHearts + 1 : 1;
          for (const tr of detail.tracks.items) {
            const wk = workKeyOfTrack(tr);
            if (heartWorkKeys.has(wk)) continue;
            const prev = scored.get(wk);
            if (!prev || weight > prev.overlap) {
              scored.set(wk, { track: tr, playlistName: pl.name, overlap: weight });
            }
          }
        }
        return [...scored.values()].sort((a, b) => b.overlap - a.overlap).slice(0, 48);
      },
      arr => Array.isArray(arr) && arr.length > 0,
      [],
    );
    if (playlistCoRes.fromCloudOrCache && playlistCoRes.value.length > 0) {
      cloudUsed = true;
      playlistCoRes.value.forEach((entry, idx) => {
        const wk = workKeyOfTrack(entry.track);
        playlistCoWorkKeys.add(wk);
        representativeWorkKeys.add(wk);
        candidates.push({
          track: entry.track,
          channel: 'user-playlist-cooccurrence',
          rank: idx,
          reasonDetail: `来自你的主题歌单《${entry.playlistName}》共现`,
          evidenceTag: '自建歌单共现',
          playlistCoCount: entry.overlap,
        });
      });
    }
  }

  // 3. 物品协同过滤 simi_song（对机主及所有家庭成员均安全：严格以当前成员自己的红心曲目为种子）
  if (netease.getSimilarTracks && Date.now() < budgetEndMs - 400) {
    const neteaseSeeds: Array<{ seed: StoredHeartSeed; trackId: string }> = [];
    const seenSeedArtist = new Set<string>();
    for (const s of seeds) {
      const nid = extractNeteaseTrackId(s.recording);
      if (!nid) continue;
      const ak = primaryArtistKey(s.recording.artists);
      if (seenSeedArtist.has(ak) && neteaseSeeds.length < 6) continue;
      seenSeedArtist.add(ak);
      neteaseSeeds.push({ seed: s, trackId: nid });
      if (neteaseSeeds.length >= 6) break;
    }

    const simiResults = await Promise.all(
      neteaseSeeds.map(async ({ seed, trackId }) => {
        const res = await cachedCall<readonly TrackSummary[]>(
          store,
          `ne_simi_song:${trackId}`,
          TTL_SIMI_SONG_MS,
          nowMs,
          budgetEndMs,
          perCallTimeoutMs,
          reqOpts => netease.getSimilarTracks!(trackId, reqOpts),
          arr => Array.isArray(arr) && arr.length > 0,
          [],
        );
        return { seed, tracks: res.value, hit: res.fromCloudOrCache };
      }),
    );

    let simiRank = 0;
    for (const { seed, tracks, hit } of simiResults) {
      if (hit && tracks.length > 0) cloudUsed = true;
      for (const track of tracks) {
        representativeWorkKeys.add(workKeyOfTrack(track));
        candidates.push({
          track,
          channel: 'netease-simi-song',
          rank: simiRank++,
          seedRecordingId: seed.recording.recordingId,
          seedTitle: seed.recording.title,
          reasonDetail: `与你的红心《${seed.recording.title}》在听众歌单中高频共现`,
          evidenceTag: '歌单高共现',
        });
      }
    }
  }

  // 4. 艺人代表作 + 相似艺人 Top 热门曲（解决 14.5 万整张专辑库抽到过场曲、抽不到主打神曲的痛点）
  if (netease.getArtistTopTracks && Date.now() < budgetEndMs - 400) {
    const artistCounts = new Map<string, { name: string; count: number }>();
    for (const s of seeds) {
      const name = s.recording.artists[0]?.trim();
      if (!name || name === '未知艺人') continue;
      const key = primaryArtistKey([name]);
      const prev = artistCounts.get(key);
      if (prev) prev.count += 1;
      else artistCounts.set(key, { name, count: 1 });
    }
    const topArtistNames = [...artistCounts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 4)
      .map(x => x.name);

    let topRank = 0;
    let simiArtistRank = 0;
    for (const artistName of topArtistNames) {
      if (Date.now() >= budgetEndMs - 300) break;
      const artistId = await resolveArtistIdCached(store, netease, artistName, nowMs, budgetEndMs, perCallTimeoutMs);
      if (!artistId) continue;

      const topTracksRes = await cachedCall<readonly TrackSummary[]>(
        store,
        `ne_artist_top:${artistId}`,
        TTL_ARTIST_META_MS,
        nowMs,
        budgetEndMs,
        perCallTimeoutMs,
        reqOpts => netease.getArtistTopTracks!(artistId, reqOpts),
        arr => Array.isArray(arr) && arr.length > 0,
        [],
      );
      if (topTracksRes.fromCloudOrCache && topTracksRes.value.length > 0) {
        cloudUsed = true;
        for (const tr of topTracksRes.value.slice(0, 15)) {
          representativeWorkKeys.add(workKeyOfTrack(tr));
          candidates.push({
            track: tr,
            channel: 'netease-artist-top',
            rank: topRank++,
            reasonDetail: `${artistName} 的高口碑代表作`,
            evidenceTag: '艺人代表作',
          });
        }
      }

      if (netease.getSimilarArtists && Date.now() < budgetEndMs - 400) {
        const simiArtistsRes = await cachedCall<readonly { id: string; name: string }[]>(
          store,
          `ne_simi_artist:${artistId}`,
          TTL_ARTIST_META_MS,
          nowMs,
          budgetEndMs,
          perCallTimeoutMs,
          async reqOpts => (await netease.getSimilarArtists!(artistId, reqOpts)).slice(0, 3).map(a => ({ id: a.id, name: a.name })),
          arr => Array.isArray(arr) && arr.length > 0,
          [],
        );
        for (const sa of simiArtistsRes.value.slice(0, 2)) {
          if (Date.now() >= budgetEndMs - 300) break;
          const saTop = await cachedCall<readonly TrackSummary[]>(
            store,
            `ne_artist_top:${sa.id}`,
            TTL_ARTIST_META_MS,
            nowMs,
            budgetEndMs,
            perCallTimeoutMs,
            reqOpts => netease.getArtistTopTracks!(sa.id, reqOpts),
            arr => Array.isArray(arr) && arr.length > 0,
            [],
          );
          if (saTop.fromCloudOrCache && saTop.value.length > 0) {
            cloudUsed = true;
            for (const tr of saTop.value.slice(0, 6)) {
              representativeWorkKeys.add(workKeyOfTrack(tr));
              candidates.push({
                track: tr,
                channel: 'netease-simi-artist',
                rank: simiArtistRank++,
                reasonDetail: `与 ${artistName} 审美圈层相近的 ${sa.name} 代表作`,
                evidenceTag: '相似艺人代表作',
              });
            }
          }
        }
      }
    }
  }

  return { candidates, representativeWorkKeys, playlistCoWorkKeys, cloudUsed };
}

/**
 * 为「Mousa 心动模式」按单曲锚点采集实时协同候选（快速 3.2s 预算 + 12h 缓存）：
 * - 机主优先调网易云原生 `playmode_intelligence_list` + `simi_song` + `simi_playlist` + 艺人代表作；
 * - 非机主成员严格只走单曲 `simi_song` + `simi_playlist` + 艺人代表作，绝不触碰机主个人红心/歌单。
 */
export async function collectHeartbeatCloudSignals(options: {
  store: RecommendationsStore;
  netease: NeteasePort;
  accountDomain: string;
  anchor: MousaRecordingSummary;
  nowMs: number;
  totalBudgetMs?: number;
  perCallTimeoutMs?: number;
}): Promise<HeartbeatCloudTasteBundle> {
  const { store, netease, accountDomain, anchor, nowMs } = options;
  maybePruneCloudTasteCache(store, nowMs);
  const empty: HeartbeatCloudTasteBundle = {
    intelligenceTracks: [],
    similarTracks: [],
    playlistCoTracks: [],
    artistTopTracks: [],
    representativeWorkKeys: new Set(),
    cloudUsed: false,
  };
  if (!netease.configured) return empty;

  const allowPersonal = isOwnerAccountDomain(accountDomain);
  const totalBudgetMs = options.totalBudgetMs ?? 3_200;
  const perCallTimeoutMs = options.perCallTimeoutMs ?? 2_200;
  const budgetEndMs = Date.now() + totalBudgetMs;

  // 1. 解析锚点曲目在网易云的 songId（优先用已绑定的 netease sourceEntityId，缺失时做一次有缓存的标题+艺人查询）
  let songId = extractNeteaseTrackId(anchor);
  if (!songId && anchor.title.trim()) {
    const q = `${anchor.title} ${anchor.artists[0] ?? ''}`.trim();
    const resolved = await cachedCall<string | null>(
      store,
      `ne_song_id:${anchor.recordingId}`,
      TTL_ARTIST_META_MS,
      nowMs,
      budgetEndMs,
      perCallTimeoutMs,
      async (reqOpts) => {
        const page = await netease.searchTracks(q, { offset: 0, limit: 3 }, reqOpts);
        const anchorWk = anchor.workKey;
        const exact = page.items.find(t => workKeyOfTrack(t) === anchorWk) ?? page.items[0];
        return exact?.id ?? null;
      },
      v => typeof v === 'string' && v.length > 0,
      null,
    );
    songId = resolved.value ?? undefined;
  }

  let cloudUsed = false;
  const representativeWorkKeys = new Set<string>();
  let intelligenceTracks: readonly TrackSummary[] = [];
  let similarTracks: readonly TrackSummary[] = [];
  const playlistCoTracks: TrackSummary[] = [];
  const artistTopTracks: TrackSummary[] = [];

  // 2. 并行拉取：原生心动列表（仅机主）+ simi_song + simi_playlist + 锚点艺人代表作
  const tasks: Array<Promise<void>> = [];

  if (allowPersonal && songId && netease.getHeartbeatList) {
    tasks.push((async () => {
      const pid = await resolveLikedPlaylistIdCached(store, netease, accountDomain, nowMs, budgetEndMs, perCallTimeoutMs);
      if (!pid) return;
      const res = await cachedCall<readonly TrackSummary[]>(
        store,
        `ne_hb_list:${accountDomain}:${songId}`,
        TTL_HEARTBEAT_LIST_MS,
        nowMs,
        budgetEndMs,
        perCallTimeoutMs,
        reqOpts => netease.getHeartbeatList!(songId!, pid, reqOpts),
        arr => Array.isArray(arr) && arr.length > 0,
        [],
      );
      if (res.fromCloudOrCache && res.value.length > 0) {
        cloudUsed = true;
        intelligenceTracks = res.value;
        for (const tr of res.value) representativeWorkKeys.add(workKeyOfTrack(tr));
      }
    })());
  }

  if (songId && netease.getSimilarTracks) {
    tasks.push((async () => {
      const res = await cachedCall<readonly TrackSummary[]>(
        store,
        `ne_simi_song:${songId}`,
        TTL_SIMI_SONG_MS,
        nowMs,
        budgetEndMs,
        perCallTimeoutMs,
        reqOpts => netease.getSimilarTracks!(songId!, reqOpts),
        arr => Array.isArray(arr) && arr.length > 0,
        [],
      );
      if (res.fromCloudOrCache && res.value.length > 0) {
        cloudUsed = true;
        similarTracks = res.value;
        for (const tr of res.value) representativeWorkKeys.add(workKeyOfTrack(tr));
      }
    })());
  }

  if (songId && netease.getSimilarPlaylists) {
    tasks.push((async () => {
      const res = await cachedCall<readonly TrackSummary[]>(
        store,
        `ne_simi_pl_tracks:${songId}`,
        TTL_SIMI_SONG_MS,
        nowMs,
        budgetEndMs,
        perCallTimeoutMs,
        async (reqOpts) => {
          const pls = await netease.getSimilarPlaylists!(songId!, reqOpts);
          const picked = pls.slice(0, 2);
          const out: TrackSummary[] = [];
          const seen = new Set<string>();
          for (const pl of picked) {
            if (reqOpts.signal?.aborted || Date.now() >= budgetEndMs - 300) break;
            const subTimeout = Math.min(perCallTimeoutMs, Math.max(300, budgetEndMs - Date.now()));
            const subController = new AbortController();
            const onParentAbort = (): void => subController.abort();
            reqOpts.signal?.addEventListener('abort', onParentAbort, { once: true });
            let detail: Awaited<ReturnType<NeteasePort['getPlaylist']>> | null = null;
            try {
              detail = await withTimeout(
                netease.getPlaylist(pl.id, { offset: 0, limit: 25 }, { priority: 'background', timeoutMs: subTimeout, signal: subController.signal }).catch(() => null),
                subTimeout,
                null,
                () => subController.abort(),
              );
            } finally {
              reqOpts.signal?.removeEventListener('abort', onParentAbort);
            }
            for (const tr of detail?.tracks.items ?? []) {
              if (!seen.has(tr.id)) {
                seen.add(tr.id);
                out.push(tr);
              }
            }
          }
          return out.slice(0, 36);
        },
        arr => Array.isArray(arr) && arr.length > 0,
        [],
      );
      if (res.fromCloudOrCache && res.value.length > 0) {
        cloudUsed = true;
        playlistCoTracks.push(...res.value);
        for (const tr of res.value) representativeWorkKeys.add(workKeyOfTrack(tr));
      }
    })());
  }

  const primaryArtist = anchor.artists[0]?.trim();
  if (primaryArtist && netease.getArtistTopTracks) {
    tasks.push((async () => {
      const artistId = await resolveArtistIdCached(store, netease, primaryArtist, nowMs, budgetEndMs, perCallTimeoutMs);
      if (!artistId) return;
      const topRes = await cachedCall<readonly TrackSummary[]>(
        store,
        `ne_artist_top:${artistId}`,
        TTL_ARTIST_META_MS,
        nowMs,
        budgetEndMs,
        perCallTimeoutMs,
        reqOpts => netease.getArtistTopTracks!(artistId, reqOpts),
        arr => Array.isArray(arr) && arr.length > 0,
        [],
      );
      if (topRes.fromCloudOrCache && topRes.value.length > 0) {
        cloudUsed = true;
        artistTopTracks.push(...topRes.value.slice(0, 15));
        for (const tr of topRes.value) representativeWorkKeys.add(workKeyOfTrack(tr));
      }
    })());
  }

  await Promise.all(tasks);
  return {
    intelligenceTracks,
    similarTracks,
    playlistCoTracks,
    artistTopTracks,
    representativeWorkKeys,
    cloudUsed,
  };
}
