import { assertLibraryReadCurrent, currentLibraryRead, libraryReadCancelled, remainingLibraryReadMs, waitLibraryRead } from '../shared/library-read-lifetime.js';
import { createHash, randomUUID } from 'node:crypto';
import { types as nodeTypes } from 'node:util';
import { SnapshotReadFlights } from './read-snapshot-cache.js';
import { projectMobileReadResponse } from './mobile-read-response.js';
import { assertNeteaseRequestCurrent, MAX_NETEASE_REQUEST_TIMEOUT_MS, NeteaseRequestScheduler, waitNeteaseRequest } from './request-scheduler.js';
import { traceProviderApi } from '../diagnostics/performance-instrumentation.js';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { createRequire } from 'node:module';
import { BridgeError } from '../shared/errors.js';
import {
  enforceNeteaseSafetyEnvironment,
  normalizePageRequest,
  normalizeSearchQuery,
  normalizeTrackId,
  MAX_LIBRARY_PAGE_LIMIT,
} from './policy.js';
import {
  parseAccountId,
  parseDailyRecommendations,
  parseLikedPlaylistId,
  parseLikedTrackIds,
  assertTrackLikeMutationSucceeded,
  parsePlaylistDetailHeader,
  parsePlaylistTrackIds,
  parsePlaylistSummaries,
  parseUserPlaylistPage,
  parsePlaylistTrackPage,
  parseSearchPage,
  parseArtistSearchPage,
  parseAlbumSearchPage,
  parseArtistDetail,
  parseAlbumDetail,
  albumReleaseYear,
  parseResolvedAudioStream,
  parseTrackMetadata,
  parseTrackSummaries,
  orderTrackSummariesByIds,
  parsePublicAccountProfile,
  parseLoginStatusOutcome,
} from './parse.js';
import type {
  Page,
  PageRequest,
  DailyRecommendationsSnapshot,
  PlaylistDetail,
  PlaylistSummary,
  NeteasePort,
  QualityLevel,
  ResolvedAudioStream,
  TrackSummary,
  ArtistSummary,
  AlbumSummary,
  TrackMetadata,
  PublicAccountProfile,
  CredentialVerificationStatus,
  NeteaseRequestOptions,
  NeteaseMobileReadRequest, NeteaseMobileAccountSnapshot, NeteaseMobileRawSnapshot, NeteaseMobileAccountInvalidation,
} from './types.js';
import { mobileCanonicalJson, mobileDataSnapshot } from '@music-bridge/contracts';
import {
  parseLoginStatusResponse,
  parseQrCheckResponse,
  parseQrImageResponse,
  parseQrKeyResponse,
} from './parse.js';
import { parseLyricsResponse } from './lyrics.js';
import type { QrLoginCheckResult, QrLoginProvider } from './qr-login.js';
import { ensureNeteaseApiRuntime } from './api-runtime.js';

type ApiResponse = Promise<unknown>;

const MOBILE_ACCOUNT_ABSENT = Symbol('mobile-account-absent');
const mobileAccountShapeErrors = new WeakSet<object>();
/** 只读私有旁注，不改变原异常或把正文/原消息带入移动诊断。 */
export const mobileAccountShapeFailure = (error: unknown): boolean => error !== null && typeof error === 'object'
  && !nodeTypes.isProxy(error) && mobileAccountShapeErrors.has(error);
const invalidMobileAccountResponse = () => {
  const error = new BridgeError('NETEASE_REQUEST_FAILED', '网易云账户身份响应无效', { httpStatus: 502 });
  mobileAccountShapeErrors.add(error); return error;
};
function mobileAccountRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !nodeTypes.isProxy(value) && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function mobileAccountOwn(value: Record<string, unknown>, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key);
  if (!field) return MOBILE_ACCOUNT_ABSENT;
  if (!field.enumerable || !Object.hasOwn(field, 'value')) throw invalidMobileAccountResponse();
  return field.value;
}
/** 账户身份只读取旧parser所需字段；头像等无关SDK资料不进入手机身份合同或触发getter。 */
function mobileAccountProjection(response: unknown): Record<string, unknown> {
  if (!mobileAccountRecord(response)) throw invalidMobileAccountResponse();
  const body = mobileAccountOwn(response, 'body'), payload = body === MOBILE_ACCOUNT_ABSENT ? response : body;
  const pick = (value: unknown, kind: 'body' | 'data' | 'result' | 'identity'): Record<string, unknown> => {
    if (!mobileAccountRecord(value)) throw invalidMobileAccountResponse();
    const out: Record<string, unknown> = {};
    for (const key of kind === 'identity' ? ['id', 'userId'] : ['code']) {
      const field = mobileAccountOwn(value, key);
      if (field === MOBILE_ACCOUNT_ABSENT) continue;
      if (field !== null && typeof field === 'object') throw invalidMobileAccountResponse();
      out[key] = field;
    }
    if (kind === 'body' || kind === 'data') for (const key of ['account', 'profile']) {
      const field = mobileAccountOwn(value, key);
      if (field !== MOBILE_ACCOUNT_ABSENT) out[key] = field === null ? null : pick(field, 'identity');
    }
    if (kind === 'body') for (const key of ['data', 'result'] as const) {
      const field = mobileAccountOwn(value, key);
      if (field !== MOBILE_ACCOUNT_ABSENT) out[key] = field === null ? null : pick(field, key);
    }
    return out;
  };
  return pick(payload, 'body');
}
/** SDK明确拒绝包与正常响应使用同一认证分类；未知拒绝仍保留原异常。 */
function mobileAccountExpiredPacket(error: unknown): boolean {
  try {
    if (error === null || typeof error !== 'object' || nodeTypes.isProxy(error)) return false;
    let packet: unknown = error;
    // 原scheduler仅把SDK拒绝包放在这一层cause；不遍历任意异常链或读取正文。
    if (Object.getPrototypeOf(error) === BridgeError.prototype) {
      const code = Object.getOwnPropertyDescriptor(error, 'code'), cause = Object.getOwnPropertyDescriptor(error, 'cause');
      if (!code || !Object.hasOwn(code, 'value') || code.value !== 'NETEASE_REQUEST_FAILED'
        || !cause || !Object.hasOwn(cause, 'value')) return false;
      packet = cause.value;
    }
    if (!mobileAccountRecord(packet)) return false;
    const status = mobileAccountOwn(packet, 'status'), body = mobileAccountOwn(packet, 'body');
    return (status === 301 || status === 302) && mobileAccountRecord(body) && mobileAccountOwn(body, 'code') === status;
  } catch { return false; }
}

const DEFAULT_METADATA_CACHE_MAX_ENTRIES = 256;
const MAX_METADATA_CACHE_MAX_ENTRIES = 512;
const DEFAULT_METADATA_CACHE_TTL_MS = 5 * 60 * 1_000;
const LIKED_TRACK_IDS_CACHE_TTL_MS = 30 * 1_000;
const PLAYLIST_CACHE_MAX_ENTRIES = 32;
const PLAYLIST_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const PLAYLIST_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const SNAPSHOT_CACHE_TTL_MS = 30_000;

type PlaylistHeader = Omit<PlaylistDetail, 'tracks' | 'snapshotVersion'>;
interface PlaylistBase {
  header: PlaylistHeader;
  trackIds?: readonly string[];
  snapshotVersion?: string;
  pageScope: string;
  bornAt: number;
  expiresAt: number;
  bytes: number;
}

interface PlaylistReadGroup {
  count: number;
  acceptedPageScope: string | undefined;
}

interface CachedTrackMetadata {
  metadata: TrackMetadata;
  expiresAt: number;
}

interface CachedLikedTrackIds {
  ids: readonly string[];
  idSet: ReadonlySet<string>;
  expiresAt: number;
}

interface NeteaseClientOptions {
  metadataCacheMaxEntries?: number;
  metadataCacheTtlMs?: number;
  now?: () => number;
  playlistCacheMaxEntries?: number;
  playlistCacheMaxBytes?: number;
  playlistCacheMaxEntryBytes?: number;
  snapshotCacheTtlMs?: number;
  snapshotReadMaximumFlights?: number;
  snapshotReadMaximumSubscribers?: number;
  snapshotReadTimeoutMs?: number;
  requestMaximumQueued?: number;
  requestTimeoutMs?: number;
  requestMaximumActive?: number;
  requestMaximumInteractive?: number;
  /** 生产自动开启移动端只读响应短缓存与单飞去重；测试注入合成 api 时默认关闭。 */
  mobileReadCache?: boolean;
}

function boundedCacheOption(value: number | undefined, maximum: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : maximum;
}

function samePlaylistBase(a: PlaylistBase, header: PlaylistHeader, ids: readonly string[]): boolean {
  return a.trackIds !== undefined && a.header.id === header.id && a.header.name === header.name &&
    a.header.trackCount === header.trackCount && a.header.description === header.description && a.header.artworkUrl === header.artworkUrl &&
    a.trackIds.length === ids.length && ids.every((id, index) => a.trackIds![index] === id);
}

function boundedMetadataCacheEntries(value: number | undefined): number {
  return Number.isSafeInteger(value) && value !== undefined && value > 0
    ? Math.min(value, MAX_METADATA_CACHE_MAX_ENTRIES)
    : DEFAULT_METADATA_CACHE_MAX_ENTRIES;
}

function boundedMetadataCacheTtlMs(value: number | undefined): number {
  return Number.isSafeInteger(value) && value !== undefined && value > 0
    ? Math.min(value, DEFAULT_METADATA_CACHE_TTL_MS)
    : DEFAULT_METADATA_CACHE_TTL_MS;
}

function cloneTrackMetadata(track: TrackSummary | TrackMetadata): TrackMetadata {
  return {
    id: track.id,
    title: track.title,
    artists: [...track.artists],
    album: track.album,
    ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}),
    ...(track.version !== undefined ? { version: track.version } : {}),
    ...(track.artworkUrl !== undefined ? { artworkUrl: track.artworkUrl } : {}),
  };
}

function localDayKey(now = Date.now()): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

interface NeteaseApiModule {
  song_detail(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  song_url_v1(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  login_qr_key(params: Record<string, unknown>): ApiResponse;
  login_qr_create(params: Record<string, unknown>): ApiResponse;
  login_qr_check(params: Record<string, unknown>): ApiResponse;
  login_status(params: Record<string, unknown>): ApiResponse;
  logout(params: Record<string, unknown>): ApiResponse;
  search?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  artists?(params: Record<string, unknown>): ApiResponse;
  artist_detail?(params: Record<string, unknown>): ApiResponse;
  artist_desc?(params: Record<string, unknown>): ApiResponse;
  artist_album?(params: Record<string, unknown>): ApiResponse;
  search_suggest?(params: Record<string, unknown>): ApiResponse;
  album?(params: Record<string, unknown>): ApiResponse;
  likelist?(params: Record<string, unknown>): ApiResponse;
  song_like?(params: Record<string, unknown>): ApiResponse;
  song_like_check?(params: Record<string, unknown>): ApiResponse;
  user_account?(params: Record<string, unknown>): ApiResponse;
  recommend_songs?(params: Record<string, unknown>): ApiResponse;
  user_playlist?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  playlist_detail?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  playlist_track_all?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  lyric_new?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  personalized?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  album_new?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  toplist?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  personal_fm?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  simi_song?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  simi_artist?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  simi_playlist?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  artist_top_song?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
  playmode_intelligence_list?(params: Record<string, unknown>, options?: NeteaseRequestOptions): ApiResponse;
}

const NETEASE_AXIOS_POOLED = Symbol.for('music-bridge.netease.axios-pooled');
let sharedNeteaseHttpAgent: HttpAgent | undefined;
let sharedNeteaseHttpsAgent: HttpsAgent | undefined;

function sharedNeteaseAgents(): { httpAgent: HttpAgent; httpsAgent: HttpsAgent } {
  sharedNeteaseHttpAgent ??= new HttpAgent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 8, keepAliveMsecs: 30_000 });
  sharedNeteaseHttpsAgent ??= new HttpsAgent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 8, keepAliveMsecs: 30_000 });
  return { httpAgent: sharedNeteaseHttpAgent, httpsAgent: sharedNeteaseHttpsAgent };
}

function installNeteaseAxiosConnectionPool(requireFromClient: NodeRequire): void {
  try {
    const requestModulePath = requireFromClient.resolve('@neteasecloudmusicapienhanced/api/util/request');
    const requireFromSdk = createRequire(requestModulePath);
    const axiosExport = requireFromSdk('axios') as {
      default?: {
        interceptors?: { request?: { use?: (fn: (config: Record<string, unknown>) => Record<string, unknown>) => void } };
        [NETEASE_AXIOS_POOLED]?: boolean;
      };
      interceptors?: { request?: { use?: (fn: (config: Record<string, unknown>) => Record<string, unknown>) => void } };
      [NETEASE_AXIOS_POOLED]?: boolean;
    };
    const axiosInstance = axiosExport?.default ?? axiosExport;
    if (!axiosInstance?.interceptors?.request?.use || axiosInstance[NETEASE_AXIOS_POOLED]) return;
    axiosInstance[NETEASE_AXIOS_POOLED] = true;
    const agents = sharedNeteaseAgents();
    axiosInstance.interceptors.request.use((config) => {
      // 固定SDK的util/request.js每次请求都new独立Agent导致keep-alive失效并重复冷TLS握手；
      // 仅替换默认HttpAgent/HttpsAgent，绝不覆盖自定义代理(PacProxyAgent/tunnel)。
      if (config && typeof config === 'object') {
        if (config.httpAgent instanceof HttpAgent && config.httpAgent.constructor === HttpAgent) {
          config.httpAgent = agents.httpAgent;
        }
        if (config.httpsAgent instanceof HttpsAgent && config.httpsAgent.constructor === HttpsAgent) {
          config.httpsAgent = agents.httpsAgent;
        }
      }
      return config;
    });
  } catch { /* 测试替身或精简环境缺少SDK依赖时不阻断加载。 */ }
}

function loadApi(): NeteaseApiModule {
  enforceNeteaseSafetyEnvironment(process.env);
  const require = createRequire(import.meta.url);
  const provider = require('@neteasecloudmusicapienhanced/api') as NeteaseApiModule;
  installNeteaseAxiosConnectionPool(require);
  const wrapped = new Map<PropertyKey, unknown>();
  // 固定SDK仅支持query.timeout；无signal透传入口，不能把本地取消冒充物理abort。
  return new Proxy(provider, { get(target, property, receiver) {
    const original = Reflect.get(target, property, receiver) as unknown;
    if (typeof original !== 'function') return original;
    if (!wrapped.has(property)) wrapped.set(property, (params: Record<string, unknown>) => original.call(target, { timeout: MAX_NETEASE_REQUEST_TIMEOUT_MS, ...params }));
    return wrapped.get(property);
  } });
}

export class NeteaseClient implements NeteasePort, QrLoginProvider {
  private readonly mobileRuntimeEpoch = randomUUID();
  private readonly mobileInvalidations = new Set<(event: NeteaseMobileAccountInvalidation) => void>();
  private readonly mobileOptions = new WeakSet<object>();
  private readonly mobilePending = new Set<Promise<unknown>>();
  private readonly mobilePendingBySignal = new WeakMap<AbortSignal, Set<Promise<unknown>>>();
  private cookie: string | undefined;
  private accountGeneration = 0;
  private outstandingReads = 0;
  private readonly requestScheduler: NeteaseRequestScheduler;
  private readonly api: NeteaseApiModule;
  private readonly prepareApiRuntime: () => Promise<void>;
  private readonly metadataCache = new Map<string, CachedTrackMetadata>();
  private readonly metadataCacheMaxEntries: number;
  private readonly metadataCacheTtlMs: number;
  private readonly now: () => number;
  private likedTrackIdsCache: CachedLikedTrackIds | undefined;
  private readonly playlistBases = new Map<string, PlaylistBase>();
  private playlistCacheBytes = 0;
  private readonly latestBaseLoads = new Map<string, object>();
  // 仅保留在途调用的最新受理事实；LRU淘汰不能让旧页重新有效。
  private readonly playlistReadGroups = new Map<string, PlaylistReadGroup>();
  private playlistReadCount = 0;
  private readonly maximumPlaylistReadSubscribers: number;
  private readonly snapshotReads: SnapshotReadFlights;
  private readonly playlistCacheMaxEntries: number;
  private readonly playlistCacheMaxBytes: number;
  private readonly playlistCacheMaxEntryBytes: number;
  private readonly snapshotCacheTtlMs: number;
  private accountCache: { id: string; bornAt: number; expiresAt: number } | undefined;
  private latestAccountLoad: object | undefined;
  private readonly mobileReadCacheEnabled: boolean;
  private readonly mobileReadCache = new Map<string, { value: NeteaseMobileRawSnapshot; expiresAt: number }>();
  private readonly mobileReadFlights = new Map<string, Promise<NeteaseMobileRawSnapshot>>();

  constructor(
    cookie: string | undefined,
    api?: NeteaseApiModule,
    prepareApiRuntime?: () => Promise<void>,
    options: NeteaseClientOptions = {},
  ) {
    this.cookie = cookie?.trim() || undefined;
    this.requestScheduler = new NeteaseRequestScheduler({
      ...(options.requestMaximumQueued === undefined ? {} : { maximumQueued: options.requestMaximumQueued }),
      ...(options.requestTimeoutMs === undefined ? {} : { timeoutMs: options.requestTimeoutMs }),
      ...(options.requestMaximumActive === undefined ? {} : { maximumActive: options.requestMaximumActive }),
      ...(options.requestMaximumInteractive === undefined ? {} : { maximumInteractive: options.requestMaximumInteractive }),
    });
    const providerApi = api ?? loadApi();
    const traced = process.env.MUSIC_BRIDGE_PERFORMANCE_TRACE === '1' ? traceProviderApi(providerApi) : providerApi;
    const readMethods = new Set(['search', 'search_suggest', 'artists', 'artist_detail', 'artist_desc', 'artist_album', 'album', 'likelist', 'song_like_check', 'user_account', 'recommend_songs', 'user_playlist', 'playlist_detail', 'playlist_track_all', 'song_detail', 'lyric_new', 'song_url_v1', 'personalized', 'album_new', 'toplist', 'personal_fm', 'simi_song', 'simi_artist', 'simi_playlist', 'artist_top_song', 'playmode_intelligence_list']);
    const playbackMethods = new Set(['song_detail', 'lyric_new', 'song_url_v1']);
    const wrapped = new Map<PropertyKey, unknown>();
    this.api = new Proxy(traced, { get: (target, property, receiver) => {
      const original = Reflect.get(target, property, receiver) as unknown;
      if (typeof original !== 'function' || !readMethods.has(String(property))) return original;
      if (wrapped.has(property)) return wrapped.get(property);
      const invoke = (params: Record<string, unknown>, requestOptions?: NeteaseRequestOptions) => {
        assertLibraryReadCurrent();
        if (typeof params.cookie === 'string' && params.cookie !== this.cookie) throw libraryReadCancelled();
        const read = currentLibraryRead();
        const generation = this.accountGeneration;
        const isStaleSocketReset = (error: unknown): boolean => {
          if (!error || typeof error !== 'object') return false;
          const code = 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
          const msg = 'message' in error ? String((error as { message?: unknown }).message ?? '') : '';
          return code === 'ECONNRESET' || code === 'EPIPE' || /socket hang up|ECONNRESET/iu.test(msg);
        };
        const actual = (query: Record<string, unknown>): Promise<unknown> => {
          const invokeOnce = (): Promise<unknown> => Promise.resolve(original.call(target, query) as unknown);
          const work = invokeOnce().catch(error => {
            if (!isStaleSocketReset(error) || generation !== this.accountGeneration
              || requestOptions?.signal?.aborted || (typeof params.cookie === 'string' && params.cookie !== this.cookie)) {
              throw error;
            }
            // Keep-Alive 闲置长连接被对端关闭时仅对只读幂等接口自动重连一次。
            if (read) {
              assertLibraryReadCurrent();
              const remaining = remainingLibraryReadMs(10_000);
              if (remaining < 500) throw error;
              return Promise.resolve(original.call(target, { ...query, timeout: remaining }) as unknown);
            }
            return invokeOnce();
          });
          if (requestOptions && this.mobileOptions.has(requestOptions)) {
            this.mobilePending.add(work);
            const signal = requestOptions.signal;
            const owned = signal ? this.mobilePendingBySignal.get(signal) ?? new Set<Promise<unknown>>() : undefined;
            if (signal && owned) { owned.add(work); this.mobilePendingBySignal.set(signal, owned); }
            void work.finally(() => {
              this.mobilePending.delete(work); owned?.delete(work);
              if (signal && owned?.size === 0 && this.mobilePendingBySignal.get(signal) === owned) this.mobilePendingBySignal.delete(signal);
            }).catch(() => undefined);
          }
          return work;
        };
        if (!read) return this.requestScheduler.run(timeout => {
          assertLibraryReadCurrent();
          if (generation !== this.accountGeneration) throw libraryReadCancelled();
          return actual(playbackMethods.has(String(property)) || requestOptions !== undefined ? { ...params, timeout } : params);
        }, requestOptions ?? { priority: property === 'song_url_v1' ? 'playback' : 'background' }, () => generation === this.accountGeneration && (typeof params.cookie !== 'string' || params.cookie === this.cookie));
        // 媒体库读取不能耗尽播放元数据与账户恢复所需的预留调用预算。
        if (this.outstandingReads >= 32) throw new BridgeError('NETEASE_REQUEST_FAILED', '未返回读取预算已满', { details: { reason: 'request-budget' } });
        this.outstandingReads++;
        const work = Promise.resolve().then(() => {
          assertLibraryReadCurrent();
          if (generation !== this.accountGeneration) throw libraryReadCancelled();
          return actual(read ? { ...params, timeout: remainingLibraryReadMs(10_000) } : params);
        }).then(result => {
          assertLibraryReadCurrent();
          if (generation !== this.accountGeneration) throw libraryReadCancelled();
          return result;
        }).finally(() => { this.outstandingReads--; });
        return waitLibraryRead(work);
      };
      wrapped.set(property, invoke); return invoke;
    } });
    this.prepareApiRuntime =
      prepareApiRuntime ?? (api === undefined ? ensureNeteaseApiRuntime : async () => undefined);
    this.metadataCacheMaxEntries = boundedMetadataCacheEntries(options.metadataCacheMaxEntries);
    this.metadataCacheTtlMs = boundedMetadataCacheTtlMs(options.metadataCacheTtlMs);
    this.now = options.now ?? Date.now;
    this.playlistCacheMaxEntries = boundedCacheOption(options.playlistCacheMaxEntries, PLAYLIST_CACHE_MAX_ENTRIES);
    this.playlistCacheMaxBytes = boundedCacheOption(options.playlistCacheMaxBytes, PLAYLIST_CACHE_MAX_BYTES);
    this.playlistCacheMaxEntryBytes = boundedCacheOption(options.playlistCacheMaxEntryBytes, PLAYLIST_CACHE_MAX_ENTRY_BYTES);
    this.snapshotCacheTtlMs = boundedCacheOption(options.snapshotCacheTtlMs, SNAPSHOT_CACHE_TTL_MS);
    this.maximumPlaylistReadSubscribers = boundedCacheOption(options.snapshotReadMaximumSubscribers, 256);
    this.snapshotReads = new SnapshotReadFlights(boundedCacheOption(options.snapshotReadMaximumFlights, 32), boundedCacheOption(options.snapshotReadMaximumSubscribers, 256), boundedCacheOption(options.snapshotReadTimeoutMs, 10_000));
    this.mobileReadCacheEnabled = options.mobileReadCache ?? (api === undefined);
  }

  get configured(): boolean {
    return this.cookie !== undefined;
  }

  setCredential(credential: string): void {
    const nextCredential = credential.trim() || undefined;
    if (nextCredential !== this.cookie) {
      const previousProviderEpoch = this.mobileProviderEpoch();
      this.accountGeneration++;
      this.requestScheduler.cancelAll();
      this.metadataCache.clear();
      this.likedTrackIdsCache = undefined;
      this.clearSnapshotCaches();
      this.cookie = nextCredential;
      this.notifyMobileInvalidation(previousProviderEpoch);
    }
    this.cookie = nextCredential;
  }

  clearCredential(): void {
    const previousProviderEpoch = this.mobileProviderEpoch();
    this.accountGeneration++;
    this.requestScheduler.cancelAll();
    this.cookie = undefined;
    this.metadataCache.clear();
    this.likedTrackIdsCache = undefined;
    this.clearSnapshotCaches();
    this.notifyMobileInvalidation(previousProviderEpoch);
  }

  private mobileProviderEpoch(): string { return `ne:${this.mobileRuntimeEpoch}:${this.accountGeneration}`; }
  private notifyMobileInvalidation(previousProviderEpoch: string): void {
    const event = Object.freeze({ previousProviderEpoch, nextProviderEpoch: this.mobileProviderEpoch() });
    for (const listener of this.mobileInvalidations) { try { listener(event); } catch { /* 一个观察者不能阻断原凭据撤换。 */ } }
  }
  onMobileAccountInvalidated(listener: (event: NeteaseMobileAccountInvalidation) => void): () => void {
    if (typeof listener !== 'function' || this.mobileInvalidations.size >= 16) throw this.libraryApiUnavailable();
    this.mobileInvalidations.add(listener); return () => { this.mobileInvalidations.delete(listener); };
  }
  async awaitMobileQuiet(signal?: AbortSignal): Promise<void> {
    if (signal) { let owned: Set<Promise<unknown>> | undefined;
      while ((owned = this.mobilePendingBySignal.get(signal))?.size) await Promise.allSettled([...owned]); return;
    }
    while (this.mobilePending.size) await Promise.allSettled([...this.mobilePending]);
  }

  async mobileAccount(options: NeteaseRequestOptions = {}): Promise<NeteaseMobileAccountSnapshot> {
    options = { ...options }; this.mobileOptions.add(options);
    const cookie = this.requireCookie(), generation = this.accountGeneration;
    const current = () => generation === this.accountGeneration && cookie === this.cookie;
    assertNeteaseRequestCurrent(options, current);
    const method = this.api.user_account;
    if (!method) throw this.libraryApiUnavailable();
    let response: unknown;
    try { response = await (method as (p: Record<string, unknown>, o: NeteaseRequestOptions) => ApiResponse)({ cookie }, options); }
    catch (error) {
      assertNeteaseRequestCurrent(options, current);
      if (mobileAccountExpiredPacket(error)) throw new BridgeError('AUTH_EXPIRED', '网易云登录状态已过期', { httpStatus: 401 });
      throw error;
    }
    assertNeteaseRequestCurrent(options, current);
    // SDK 包装层的 Cookie 不跨出原 client；安全整数校验发生在旧 parser 的 String 转换前。
    const captured = mobileDataSnapshot(mobileAccountProjection(response));
    if (!captured.ok) { const error = this.libraryApiUnavailable(); mobileAccountShapeErrors.add(error); throw error; }
    let accountId: string;
    try { accountId = parseAccountId(captured.value); }
    catch (error) {
      // 只有已声明200而缺失身份的解析拒绝标为shape；上游拒绝/未知错误不改分类或异常身份。
      if (error instanceof BridgeError && error.code === 'NETEASE_REQUEST_FAILED'
        && captured.value !== null && typeof captured.value === 'object' && !Array.isArray(captured.value)
        && captured.value.code === 200) mobileAccountShapeErrors.add(error);
      throw error;
    }
    if (!/^[1-9][0-9]{0,31}(?![\s\S])/u.test(accountId)) {
      const error = this.libraryApiUnavailable(); mobileAccountShapeErrors.add(error); throw error;
    }
    return Object.freeze({ accountId, providerEpoch: this.mobileProviderEpoch() });
  }

  async mobileRead(raw: NeteaseMobileReadRequest, options: NeteaseRequestOptions = {}): Promise<NeteaseMobileRawSnapshot> {
    options = { ...options }; this.mobileOptions.add(options);
    const captured = mobileDataSnapshot(raw, { requestBytes: 16_384, responseBytes: 16_384, depth: 16, nodes: 512, extensionBytes: 16_384 }, 'request');
    if (!captured.ok || !captured.value || typeof captured.value !== 'object' || Array.isArray(captured.value)) throw this.libraryApiUnavailable();
    const request = captured.value as unknown as NeteaseMobileReadRequest;
    const keys = Object.keys(request), exact = (expected: readonly string[]) => keys.length === expected.length && expected.every(k => keys.includes(k));
    const numericId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,31}(?![\s\S])/u.test(value);
    const page = (offset: unknown, limit: unknown) => Number.isSafeInteger(offset) && Number(offset) >= 0 && Number(offset) <= 300_000
      && Number.isSafeInteger(limit) && Number(limit) >= 1 && Number(limit) <= 100;
    const cookie = this.requireCookie(), generation = this.accountGeneration;
    const current = () => generation === this.accountGeneration && cookie === this.cookie;
    const params: Record<string, unknown> = { cookie }; let name: keyof NeteaseApiModule;
    switch (request.operation) {
      case 'directory-search':
        if (!exact(['operation','kind','query','offset','limit']) || !['tracks','albums','artists'].includes(request.kind)
          || typeof request.query !== 'string' || !request.query.trim() || request.query.length > 200 || !page(request.offset, request.limit)) throw this.libraryApiUnavailable();
        name = 'search'; Object.assign(params, { keywords: request.query, type: request.kind === 'tracks' ? 1 : request.kind === 'albums' ? 10 : 100, offset: request.offset, limit: request.limit }); break;
      case 'artist-profile': case 'artist-songs':
        if (!exact(['operation','id']) || !numericId(request.id)) throw this.libraryApiUnavailable();
        name = 'artists'; params.id = request.id; break;
      case 'artist-albums':
        if (!exact(['operation','id','offset','limit']) || !numericId(request.id) || !page(request.offset, request.limit)) throw this.libraryApiUnavailable();
        name = 'artist_album'; Object.assign(params, { id: request.id, offset: request.offset, limit: request.limit }); break;
      case 'song-detail':
        if (!exact(['operation','ids']) || !Array.isArray(request.ids) || request.ids.length < 1 || request.ids.length > 100 || !request.ids.every(numericId) || new Set(request.ids).size !== request.ids.length) throw this.libraryApiUnavailable();
        name = 'song_detail'; params.ids = request.ids.join(','); break;
      case 'album': case 'playlist-detail': case 'lyrics':
        if (!exact(['operation','id']) || !numericId(request.id)) throw this.libraryApiUnavailable();
        name = request.operation === 'album' ? 'album' : request.operation === 'lyrics' ? 'lyric_new' : 'playlist_detail'; params.id = request.id; break;
      case 'user-playlists':
        if (!exact(['operation','userId','offset','limit']) || !numericId(request.userId) || !page(request.offset,request.limit)) throw this.libraryApiUnavailable();
        name = 'user_playlist'; Object.assign(params,{ uid:request.userId,offset:request.offset,limit:request.limit }); break;
      case 'daily': case 'charts': case 'personal-fm':
        if (!exact(['operation'])) throw this.libraryApiUnavailable();
        name = request.operation === 'daily' ? 'recommend_songs' : request.operation === 'charts' ? 'toplist' : 'personal_fm';
        if (request.operation === 'daily') params.afresh = false; break;
      case 'recommended-playlists':
        if (!exact(['operation','limit']) || !page(0,request.limit)) throw this.libraryApiUnavailable();
        name = 'personalized'; params.limit=request.limit; break;
      case 'new-albums':
        if (!exact(['operation','offset','limit']) || !page(request.offset,request.limit)) throw this.libraryApiUnavailable();
        name = 'album_new'; Object.assign(params,{offset:request.offset,limit:request.limit,area:'ALL'}); break;
      case 'stream':
        if (!exact(['operation','id','quality']) || !numericId(request.id) || !['standard','exhigh','lossless','hires'].includes(request.quality)) throw this.libraryApiUnavailable();
        name = 'song_url_v1'; Object.assign(params,{id:request.id,level:request.quality});
        await waitNeteaseRequest(this.prepareApiRuntime(),options,current,this.requestScheduler.timeoutMs); break;
      case 'streams':
        if (!exact(['operation','ids','quality']) || !Array.isArray(request.ids) || request.ids.length < 1 || request.ids.length > 100
          || !request.ids.every(numericId) || new Set(request.ids).size !== request.ids.length
          || !['standard','exhigh','lossless','hires'].includes(request.quality)) throw this.libraryApiUnavailable();
        name = 'song_url_v1'; Object.assign(params,{id:request.ids.join(','),level:request.quality});
        await waitNeteaseRequest(this.prepareApiRuntime(),options,current,this.requestScheduler.timeoutMs); break;
      default: throw this.libraryApiUnavailable();
    }
    assertNeteaseRequestCurrent(options,current);
    const cacheTtlMs = this.mobileReadCacheEnabled ? mobileReadCacheTtlMs(request.operation) : 0;
    const cacheKey = cacheTtlMs > 0 ? `${generation}:${mobileCanonicalJson(request as unknown as import('@music-bridge/contracts').MobileJsonValue)}` : null;
    if (cacheKey !== null) {
      const cached = this.mobileReadCache.get(cacheKey);
      if (cached) {
        if (cached.expiresAt > this.now()) {
          this.mobileReadCache.delete(cacheKey);
          this.mobileReadCache.set(cacheKey, cached);
          return cached.value;
        }
        this.mobileReadCache.delete(cacheKey);
      }
      const existingFlight = this.mobileReadFlights.get(cacheKey);
      if (existingFlight) {
        return waitNeteaseRequest(existingFlight, options, current, this.requestScheduler.timeoutMs);
      }
    }
    const method = this.api[name]; if (!method) throw this.libraryApiUnavailable();
    const executeRead = async (execOptions: NeteaseRequestOptions): Promise<NeteaseMobileRawSnapshot> => {
      const response = await (method as (p: Record<string, unknown>, o: NeteaseRequestOptions) => ApiResponse)(params, execOptions);
      assertNeteaseRequestCurrent(execOptions,current);
      let responseBody: unknown;
      try { responseBody = projectMobileReadResponse(response, request.operation); }
      catch { throw this.libraryApiUnavailable(); }
      const snapshot = mobileDataSnapshot(responseBody, { requestBytes: 16_384, responseBytes: 2 * 1024 * 1024, depth: 32, nodes: 65_536, extensionBytes: 2 * 1024 * 1024 });
      if (!snapshot.ok) throw this.libraryApiUnavailable();
      const frozen: NeteaseMobileRawSnapshot = Object.freeze({ providerEpoch: this.mobileProviderEpoch(), response: snapshot.value });
      if (cacheKey !== null && current() && mobileReadResponseCacheable(snapshot.value)) {
        this.mobileReadCache.delete(cacheKey);
        if (this.mobileReadCache.size >= 512) {
          const oldest = this.mobileReadCache.keys().next().value;
          if (oldest !== undefined) this.mobileReadCache.delete(oldest);
        }
        this.mobileReadCache.set(cacheKey, { value: frozen, expiresAt: this.now() + cacheTtlMs });
      }
      return frozen;
    };
    if (cacheKey === null) return executeRead(options);
    // 单飞共享不绑定首个调用方的局部 signal，避免首个请求取消时中断仍在等待的并发页面请求。
    const sharedOptions: NeteaseRequestOptions = {
      ...(options.priority === undefined ? {} : { priority: options.priority }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    };
    this.mobileOptions.add(sharedOptions);
    const flight = executeRead(sharedOptions).finally(() => {
      if (this.mobileReadFlights.get(cacheKey) === flight) this.mobileReadFlights.delete(cacheKey);
    });
    this.mobileReadFlights.set(cacheKey, flight);
    void flight.catch(() => undefined);
    return waitNeteaseRequest(flight, options, current, this.requestScheduler.timeoutMs);
  }

  async createQr(): Promise<{ key: string; qrImage: string }> {
    const keyResponse = await this.api.login_qr_key({})
    const key = parseQrKeyResponse(keyResponse)
    const imageResponse = await this.api.login_qr_create({ key, qrimg: true })
    return { key, qrImage: parseQrImageResponse(imageResponse) }
  }

  async checkQr(key: string): Promise<QrLoginCheckResult> {
    return parseQrCheckResponse(await this.api.login_qr_check({ key }))
  }

  async verifyCredential(credential: string): Promise<boolean> {
    return (await this.verifyCredentialStatus(credential)) === 'authorized'
  }

  async verifyCredentialStatus(credential: string): Promise<CredentialVerificationStatus> {
    try {
      return parseLoginStatusOutcome(
        await this.api.login_status({ cookie: credential }),
      )
    } catch (error) {
      if (error && typeof error === 'object') {
        const record = error as { status?: unknown; body?: { code?: unknown } }
        const status = Number(record.status)
        const bodyCode = Number(record.body?.code)
        if (status === 301 || status === 302 || bodyCode === 301 || bodyCode === 302) {
          return 'expired'
        }
      }
      return 'unavailable'
    }
  }

  async logout(): Promise<void> {
    const cookie = this.cookie
    try {
      if (cookie) {
        await this.api.logout({ cookie })
      }
    } finally {
      this.clearCredential()
    }
  }

  async searchTracks(queryInput: string, pageInput: PageRequest, options?: NeteaseRequestOptions): Promise<Page<TrackSummary>> {
    const query = normalizeSearchQuery(queryInput);
    const page = normalizePageRequest(pageInput);
    this.requireCookie();
    if (options?.signal?.aborted) throw libraryReadCancelled();
    const search = this.api.search;
    if (!search) throw this.libraryApiUnavailable();
    try {
      const result = parseSearchPage(
        await search({
          keywords: query,
          type: 1,
          offset: page.offset,
          limit: page.limit,
        }, options),
        page,
      );
      if (options?.signal?.aborted) throw libraryReadCancelled();
      // 搜索接口经常省略封面，只为当前页缺图歌曲批量补齐元数据。
      const missing = result.items.filter((track) => !track.artworkUrl);
      if (missing.length > 0) {
        try {
          const details = parseTrackSummaries(await this.api.song_detail({ ids: missing.map((track) => track.id).join(',') }, options));
          const artwork = new Map(details.map((track) => [track.id, track.artworkUrl]));
          result.items = result.items.map((track) => {
            const artworkUrl = track.artworkUrl ?? artwork.get(track.id);
            return artworkUrl ? { ...track, artworkUrl } : track;
          });
        } catch {
          // 封面补齐失败仍保留可用搜索结果。
        }
      }
      this.rememberTracks(result.items);
      return result;
    } catch (error) {
      throw this.libraryError(error, 'search');
    }
  }

  async searchArtists(queryInput: string, pageInput: PageRequest, options?: NeteaseRequestOptions): Promise<Page<ArtistSummary>> {
    const query = normalizeSearchQuery(queryInput)
    const page = normalizePageRequest(pageInput)
    this.requireCookie()
    if (options?.signal?.aborted) throw libraryReadCancelled()
    const search = this.api.search
    if (!search) throw this.libraryApiUnavailable()
    try {
      return parseArtistSearchPage(
        await search({ keywords: query, type: 100, offset: page.offset, limit: page.limit }, options),
        page,
      )
    } catch (error) {
      throw this.libraryError(error, 'artist search')
    }
  }

  async searchAlbums(queryInput: string, pageInput: PageRequest): Promise<Page<AlbumSummary>> {
    const query = normalizeSearchQuery(queryInput)
    const page = normalizePageRequest(pageInput)
    this.requireCookie()
    const search = this.api.search
    if (!search) throw this.libraryApiUnavailable()
    try {
      return parseAlbumSearchPage(
        await search({ keywords: query, type: 10, offset: page.offset, limit: page.limit }),
        page,
      )
    } catch (error) {
      throw this.libraryError(error, 'album search')
    }
  }

  async searchSuggestions(queryInput: string): Promise<{ keywords: string[] }> {
    const query = normalizeSearchQuery(queryInput), cookie = this.requireCookie();
    if (!this.api.search_suggest) return { keywords: [] };
    const raw = await this.api.search_suggest({ keywords: query, type: 'mobile', cookie });
    const body = providerBody(raw);
    const result = providerRecord(body.result);
    const rows = Array.isArray(result.allMatch) ? result.allMatch : [];
    return { keywords: [...new Set(rows.map(row => providerRecord(row).keyword)
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 200)
      .map(value => value.trim()))].slice(0, 10) };
  }

  async getArtistProfile(artistIdInput: string): Promise<import('@music-bridge/contracts').NeteaseArtistProfile> {
    const artistId = normalizeTrackId(artistIdInput), cookie = this.requireCookie();
    if (!this.api.artists) throw this.libraryApiUnavailable();
    const raw = await this.api.artists({ id: artistId, cookie });
    const artist = parseArtistDetail(raw, { offset: 0, limit: 1 });
    if (artist.id !== artistId) throw this.libraryApiUnavailable();
    let biography = String(providerRecord(providerBody(raw).artist).briefDesc ?? '').slice(0, 20000);
    if (this.api.artist_desc) {
      try {
        const description = providerBody(await this.api.artist_desc({ id: artistId, cookie }));
        if (typeof description.briefDesc === 'string') biography = description.briefDesc.slice(0, 20000);
      } catch { assertLibraryReadCurrent(); }
    }
    return { id: artist.id, name: artist.name, albumCount: artist.albumCount ?? 0, trackCount: artist.trackCount ?? 0,
      ...(artist.artworkUrl ? { artworkUrl: artist.artworkUrl } : {}), biography };
  }

  async getArtistAlbums(artistIdInput: string, pageInput: PageRequest): Promise<Page<AlbumSummary>> {
    const artistId = normalizeTrackId(artistIdInput), page = normalizePageRequest(pageInput), cookie = this.requireCookie();
    if (!this.api.artist_album) throw this.libraryApiUnavailable();
    const body = providerBody(await this.api.artist_album({ id: artistId, offset: page.offset, limit: page.limit, cookie }));
    if (String(providerRecord(body.artist).id) !== artistId || !Array.isArray(body.hotAlbums)) throw this.libraryApiUnavailable();
    const count = providerRecord(body.artist).albumSize;
    const total = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count
      : page.offset + body.hotAlbums.length + (body.more === true ? 1 : 0);
    return parseAlbumSearchPage({ ...body, result: { albums: body.hotAlbums, albumCount: total } }, page);
  }

  async getArtist(artistIdInput: string, pageInput: PageRequest) {
    const artistId = normalizeTrackId(artistIdInput)
    const page = normalizePageRequest(pageInput)
    if (!this.api.artists) throw new BridgeError('NETEASE_REQUEST_FAILED', 'Artist detail is unavailable', { httpStatus: 501 })
    try {
      const result = parseArtistDetail(await this.api.artists({ id: artistId, cookie: this.cookie }), page)
      this.rememberTracks(result.tracks.items)
      return result
    } catch (error) {
      throw this.libraryError(error, 'artist detail')
    }
  }

  async getAlbum(albumIdInput: string, pageInput: PageRequest) {
    return (await this.getAlbumForArtwork(albumIdInput,pageInput)).album
  }

  async getAlbumForArtwork(albumIdInput: string, pageInput: PageRequest) {
    const albumId = normalizeTrackId(albumIdInput)
    const page = normalizePageRequest(pageInput)
    if (!this.api.album) throw new BridgeError('NETEASE_REQUEST_FAILED', 'Album detail is unavailable', { httpStatus: 501 })
    try {
      const response=await this.api.album({ id: albumId, cookie: this.cookie })
      const result = parseAlbumDetail(response, page)
      this.rememberTracks(result.tracks.items)
      return {album:result,year:albumReleaseYear(response)}
    } catch (error) {
      throw this.libraryError(error, 'album detail')
    }
  }

  async getLikedTracks(pageInput: PageRequest): Promise<Page<TrackSummary>> {
    const page = normalizePageRequest(pageInput);
    const cookie = this.requireCookie();
    try {
      const songDetail = this.api.song_detail;
      if (!songDetail) throw this.libraryApiUnavailable();
      const ids = await this.getLikedTrackIds(cookie);
      const selectedIds = ids.slice(page.offset, page.offset + page.limit);
      if (selectedIds.length === 0) return pageOf([], page, ids.length);
      const response = await songDetail({ ids: selectedIds.join(','), cookie });
      const result = pageOf(orderTrackSummariesByIds(parseTrackSummaries(response), selectedIds), page, ids.length);
      this.rememberTracks(result.items);
      return result;
    } catch (error) {
      throw this.libraryError(error, 'liked tracks');
    }
  }

  private async getLikedPlaylistTrackIds(accountId: string, cookie: string): Promise<string[]> {
    const userPlaylist = this.api.user_playlist;
    const playlistDetail = this.api.playlist_detail;
    if (!userPlaylist || !playlistDetail) throw this.libraryApiUnavailable();
    const likedPlaylistId = parseLikedPlaylistId(await userPlaylist({
      uid: accountId,
      limit: MAX_LIBRARY_PAGE_LIMIT,
      offset: 0,
      cookie,
    }));
    const detail = await playlistDetail({ id: likedPlaylistId, cookie });
    return parsePlaylistTrackIds(detail) ?? [];
  }

  async isTrackLiked(trackIdInput: string): Promise<{ liked: boolean }> {
    const trackId = normalizeTrackId(trackIdInput);
    const cookie = this.requireCookie();
    try {
      const ids = await this.getLikedTrackIds(cookie);
      return { liked: ids.includes(trackId) };
    } catch (error) {
      throw this.libraryError(error, 'track like status');
    }
  }

  async likeTrack(trackIdInput: string, liked: boolean): Promise<{ liked: boolean }> {
    const trackId = normalizeTrackId(trackIdInput);
    const cookie = this.requireCookie();
    const songLike = this.api.song_like;
    if (!songLike) throw this.libraryApiUnavailable();
    try {
      const response = await songLike({ id: trackId, like: liked, cookie });
      assertTrackLikeMutationSucceeded(response);
      this.updateLikedTrackIdsCache(trackId, liked);
      return { liked };
    } catch (error) {
      throw this.libraryError(error, 'track like');
    }
  }

  async getUserPlaylists(options?: NeteaseRequestOptions): Promise<readonly PlaylistSummary[]> {
    const cookie = this.requireCookie();
    if (options?.signal?.aborted) throw libraryReadCancelled();
    try {
      const accountId = await this.getAccountId(cookie);
      if (options?.signal?.aborted) throw libraryReadCancelled();
      const userPlaylist = this.api.user_playlist;
      if (!userPlaylist) throw this.libraryApiUnavailable();
      const lists = new Map<string, PlaylistSummary>();
      let offset = 0;
      while (true) {
        if (options?.signal?.aborted) throw libraryReadCancelled();
        const raw = await userPlaylist({ uid: accountId, limit: MAX_LIBRARY_PAGE_LIMIT, offset, cookie }, options);
        if (this.requireCookie() !== cookie) throw this.libraryApiUnavailable();
        if (options?.signal?.aborted) throw libraryReadCancelled();
        const page = parseUserPlaylistPage(raw, MAX_LIBRARY_PAGE_LIMIT, accountId);
        const before = lists.size;
        for (const item of page.items) lists.set(item.id, item);
        if (!page.more) return [...lists.values()];
        if (!page.consumed || lists.size === before) throw this.libraryApiUnavailable();
        offset += page.consumed;
      }
    } catch (error) {
      throw this.libraryError(error, 'user playlists');
    }
  }

  getPrivateAccountKey(): string | undefined {
    const id = this.accountCache?.id;
    if (!id) return undefined;
    const digest = createHash('sha256').update(`mousa-netease-uid-v1:${id}`).digest('hex').slice(0, 20);
    return `netease:aid:${digest}`;
  }

  async getPublicAccountProfile(): Promise<PublicAccountProfile> {
    const cookie = this.requireCookie();
    const userAccount = this.api.user_account;
    if (!userAccount) throw this.libraryApiUnavailable();
    try {
      const raw = await userAccount({ cookie });
      const profile = parsePublicAccountProfile(raw);
      // Audit #20: Cache stable numeric accountId from the exact same user_account response (0 extra requests)
      try {
        const accountId = parseAccountId(raw);
        if (accountId && cookie === this.cookie) {
          const now = this.now();
          this.accountCache = {
            id: accountId,
            bornAt: now,
            expiresAt: now + this.snapshotCacheTtlMs,
          };
        }
      } catch {
        // Ignore if mock response omits numeric account id
      }
      return profile;
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(
        'ACCOUNT_PROFILE_UNAVAILABLE',
        'NetEase account profile request failed',
        { cause: error, httpStatus: 503 },
      );
    }
  }

  async getDailyRecommendations(options?: NeteaseRequestOptions): Promise<DailyRecommendationsSnapshot> {
    const cookie = this.requireCookie();
    const recommendSongs = this.api.recommend_songs;
    if (!recommendSongs) throw this.libraryApiUnavailable();
    const dayKey = localDayKey();
    try {
      const result = parseDailyRecommendations(
        await recommendSongs({ cookie, afresh: false }),
        dayKey,
      );
      this.rememberTracks(result.tracks);
      return result;
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(
        'DAILY_RECOMMENDATIONS_UNAVAILABLE',
        'NetEase daily recommendations request failed',
        { cause: error, httpStatus: 503 },
      );
    }
  }

  async getSimilarTracks(trackIdInput: string, options?: NeteaseRequestOptions): Promise<readonly TrackSummary[]> {
    const trackId = normalizeTrackId(trackIdInput);
    const cookie = this.requireCookie();
    const simiSong = this.api.simi_song;
    if (!simiSong) return [];
    try {
      const response = await simiSong({ id: trackId, cookie }, options);
      const items = parseTrackSummaries(response);
      this.rememberTracks(items);
      return items;
    } catch {
      return [];
    }
  }

  async getSimilarArtists(artistIdInput: string, options?: NeteaseRequestOptions): Promise<readonly ArtistSummary[]> {
    const artistId = normalizeTrackId(artistIdInput);
    const cookie = this.requireCookie();
    const simiArtist = this.api.simi_artist;
    if (!simiArtist) return [];
    try {
      const response = await simiArtist({ id: artistId, cookie }, options) as { body?: { artists?: unknown[] }; artists?: unknown[] };
      const rows = Array.isArray(response?.body?.artists)
        ? response.body.artists
        : Array.isArray(response?.artists)
          ? response.artists
          : [];
      const result: ArtistSummary[] = [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        const id = typeof r.id === 'number' && Number.isSafeInteger(r.id) && r.id > 0
          ? String(r.id)
          : typeof r.id === 'string' && /^\d+$/u.test(r.id) ? r.id : undefined;
        const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : undefined;
        if (!id || !name) continue;
        result.push({
          id,
          name,
          ...(typeof r.picUrl === 'string' && r.picUrl.startsWith('http') ? { artworkUrl: r.picUrl.replace(/^http:/u, 'https:') } : {}),
        });
      }
      return result;
    } catch {
      return [];
    }
  }

  async getSimilarPlaylists(trackIdInput: string, options?: NeteaseRequestOptions): Promise<readonly PlaylistSummary[]> {
    const trackId = normalizeTrackId(trackIdInput);
    const cookie = this.requireCookie();
    const simiPlaylist = this.api.simi_playlist;
    if (!simiPlaylist) return [];
    try {
      const response = await simiPlaylist({ id: trackId, cookie }, options);
      return parsePlaylistSummaries(response);
    } catch {
      return [];
    }
  }

  async getArtistTopTracks(artistIdInput: string, options?: NeteaseRequestOptions): Promise<readonly TrackSummary[]> {
    const artistId = normalizeTrackId(artistIdInput);
    const cookie = this.requireCookie();
    const artistTopSong = this.api.artist_top_song;
    if (!artistTopSong) return [];
    try {
      const response = await artistTopSong({ id: artistId, cookie }, options);
      const items = parseTrackSummaries(response);
      this.rememberTracks(items);
      return items;
    } catch {
      return [];
    }
  }

  async getHeartbeatList(
    songIdInput: string,
    playlistIdInput: string,
    options?: NeteaseRequestOptions,
  ): Promise<readonly TrackSummary[]> {
    const songId = normalizeTrackId(songIdInput);
    const playlistId = normalizeTrackId(playlistIdInput);
    const cookie = this.requireCookie();
    const intelligenceList = this.api.playmode_intelligence_list;
    if (!intelligenceList) return [];
    try {
      const response = await intelligenceList({ id: songId, pid: playlistId, sid: songId, cookie }, options) as {
        body?: { data?: unknown[] };
        data?: unknown[];
      };
      const rawList = Array.isArray(response?.body?.data)
        ? response.body.data
        : Array.isArray(response?.data)
          ? response.data
          : [];
      const songs: unknown[] = [];
      for (const entry of rawList) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        if (rec.songInfo && typeof rec.songInfo === 'object') {
          songs.push(rec.songInfo);
        } else if (rec.id !== undefined) {
          songs.push(rec);
        }
      }
      if (songs.length === 0) return [];
      const items = parseTrackSummaries({ body: { songs } });
      this.rememberTracks(items);
      return items;
    } catch {
      return [];
    }
  }

  async getPlaylist(
    playlistIdInput: string,
    pageInput: PageRequest,
    options?: NeteaseRequestOptions,
  ): Promise<PlaylistDetail> {
    const playlistId = normalizeTrackId(playlistIdInput);
    if (playlistId.length > 128) throw new BridgeError('BAD_REQUEST', '歌单ID无效');
    const page = normalizePageRequest(pageInput);
    const cookie = this.requireCookie();
    if (options?.signal?.aborted) throw libraryReadCancelled();
    const generation = this.accountGeneration;
    const groupKey = `${generation}:${playlistId}`;
    if (this.playlistReadCount >= this.maximumPlaylistReadSubscribers) throw new BridgeError('NETEASE_REQUEST_FAILED', '读取订阅预算已满');
    let group = this.playlistReadGroups.get(groupKey);
    if (!group) {
      group = { count: 0, acceptedPageScope: this.playlistBases.get(playlistId)?.pageScope };
      this.playlistReadGroups.set(groupKey, group);
    }
    group.count++; this.playlistReadCount++;
    try {
      const base = await this.readPlaylistBase(playlistId, cookie, generation);
      assertLibraryReadCurrent();
      if (options?.signal?.aborted) throw libraryReadCancelled();
      if (generation !== this.accountGeneration || group.acceptedPageScope !== base.pageScope) throw libraryReadCancelled();
      const reload = currentLibraryRead()?.cacheMode === 'reload';
      const tracks = await this.snapshotReads.read(`page:${generation}:${playlistId}:${base.pageScope}:${page.offset}:${page.limit}:${reload}`, () => generation === this.accountGeneration, async () => {
        let response: unknown;
        if (base.trackIds !== undefined) {
          const selectedIds = base.trackIds.slice(page.offset, page.offset + page.limit);
          response = selectedIds.length ? await this.api.song_detail({ ids: selectedIds.join(','), cookie }, options) : { body: { code: 200, songs: [] } };
          assertLibraryReadCurrent();
          if (options?.signal?.aborted) throw libraryReadCancelled();
          const items = orderTrackSummariesByIds(parseTrackSummaries(response), selectedIds);
          return { items, offset: page.offset, limit: page.limit, total: base.trackIds.length, hasMore: page.offset + page.limit < base.trackIds.length };
        }
        const playlistTrackAll = this.api.playlist_track_all;
        if (!playlistTrackAll) throw this.libraryApiUnavailable();
        response = await playlistTrackAll({ id: playlistId, limit: page.limit, offset: page.offset, cookie }, options);
        assertLibraryReadCurrent();
        if (options?.signal?.aborted) throw libraryReadCancelled();
        return parsePlaylistTrackPage(response, page, base.header.trackCount);
      });
      assertLibraryReadCurrent();
      if (generation !== this.accountGeneration) throw libraryReadCancelled();
      // 不撤其他订阅者的等待；实际返回后拒绝给已接受的新base写旧页元数据。
      if (group.acceptedPageScope !== base.pageScope) throw libraryReadCancelled();
      this.rememberTracks(tracks.items);
      return { ...base.header, ...(base.snapshotVersion ? { snapshotVersion: base.snapshotVersion } : {}), tracks: { ...tracks, items: tracks.items.map(cloneTrackMetadata) } };
    } catch (error) {
      throw this.libraryError(error, 'playlist detail');
    } finally {
      group.count--; this.playlistReadCount--;
      if (!group.count && this.playlistReadGroups.get(groupKey) === group) this.playlistReadGroups.delete(groupKey);
    }
  }

  async getTrack(trackIdInput: string, options: NeteaseRequestOptions = {}): Promise<TrackMetadata> {
    const trackId = normalizeTrackId(trackIdInput);
    const cookie = this.requireCookie();
    const generation = this.accountGeneration;
    const requestOptions: NeteaseRequestOptions = { ...options, priority: options.priority ?? 'playback' };
    const isCurrent = () => generation === this.accountGeneration;
    assertNeteaseRequestCurrent(requestOptions, isCurrent);
    const cached = this.cachedTrack(trackId);
    if (cached) return cached;
    try {
      const response = await this.api.song_detail({
        ids: trackId,
        cookie,
      }, requestOptions);
      assertNeteaseRequestCurrent(requestOptions, isCurrent);
      const metadata = parseTrackMetadata(response, trackId);
      this.rememberTrack(metadata);
      return cloneTrackMetadata(metadata);
    } catch (error) {
      throw this.playbackError(error, '网易云歌曲元数据请求失败', { trackId });
    }
  }

  async getLyrics(trackIdInput: string, options: NeteaseRequestOptions = {}) {
    const trackId = normalizeTrackId(trackIdInput);
    const cookie = this.requireCookie();
    const generation = this.accountGeneration;
    const isCurrent = () => generation === this.accountGeneration;
    assertNeteaseRequestCurrent(options, isCurrent);
    const lyricNew = this.api.lyric_new;
    if (!lyricNew) throw this.libraryApiUnavailable();
    try {
      const response = await lyricNew({ id: trackId, cookie }, { ...options, priority: options.priority ?? 'background' });
      assertNeteaseRequestCurrent(options, isCurrent);
      return parseLyricsResponse(response);
    } catch (error) {
      throw this.playbackError(error, '网易云歌词请求失败');
    }
  }

  async resolveStream(
    trackIdInput: string,
    quality: QualityLevel,
    options: NeteaseRequestOptions = {},
  ): Promise<ResolvedAudioStream> {
    const trackId = normalizeTrackId(trackIdInput);
    const cookie = this.requireCookie();
    const generation = this.accountGeneration;
    const requestOptions: NeteaseRequestOptions = { ...options, priority: options.priority ?? 'playback' };
    const isCurrent = () => generation === this.accountGeneration;
    assertNeteaseRequestCurrent(requestOptions, isCurrent);
    try {
      try {
        await waitNeteaseRequest(this.prepareApiRuntime(), requestOptions, isCurrent, this.requestScheduler.timeoutMs);
      } catch (error) {
        if (error instanceof BridgeError && (error.code !== 'NETEASE_REQUEST_FAILED' || error.details?.reason === 'request-timeout')) throw error;
        throw new BridgeError('NETEASE_REQUEST_FAILED', '网易云音频服务准备失败', { cause: error, httpStatus: 502, details: { reason: 'runtime-prepare' } });
      }
      assertNeteaseRequestCurrent(requestOptions, isCurrent);
      // 不传unblock、source、代理、随机IP或替代来源参数。
      const response = await this.api.song_url_v1({
        id: trackId,
        level: quality,
        cookie,
      }, requestOptions);
      assertNeteaseRequestCurrent(requestOptions, isCurrent);
      return parseResolvedAudioStream(response, trackId, quality);
    } catch (error) {
      throw this.playbackError(error, '网易云音频URL请求失败', { trackId, quality });
    }
  }

  private requireCookie(): string {
    assertLibraryReadCurrent();
    if (!this.cookie) {
      throw new BridgeError(
        'NETEASE_NOT_CONFIGURED',
        'NETEASE_COOKIE is not configured',
        { httpStatus: 503 },
      );
    }
    return this.cookie;
  }

  private playbackError(error: unknown, message: string, details: Record<string, unknown> = {}): BridgeError {
    if (error instanceof BridgeError && (error.code !== 'NETEASE_REQUEST_FAILED' || error.details?.reason !== undefined)) return error;
    return new BridgeError('NETEASE_REQUEST_FAILED', message, { cause: error, httpStatus: error instanceof BridgeError ? error.httpStatus : 502, details: { ...details, reason: 'upstream-response' } });
  }

  private cachedTrack(trackId: string): TrackMetadata | undefined {
    const cached = this.metadataCache.get(trackId);
    if (!cached) return undefined;
    if (cached.expiresAt <= this.now()) {
      this.metadataCache.delete(trackId);
      return undefined;
    }
    this.metadataCache.delete(trackId);
    this.metadataCache.set(trackId, cached);
    return cloneTrackMetadata(cached.metadata);
  }

  private rememberTracks(tracks: readonly TrackSummary[]): void {
    for (const track of tracks) this.rememberTrack(track);
  }

  private rememberTrack(track: TrackSummary | TrackMetadata): void {
    assertLibraryReadCurrent();
    const metadata = cloneTrackMetadata(track);
    this.metadataCache.delete(metadata.id);
    this.metadataCache.set(metadata.id, {
      metadata,
      expiresAt: this.now() + this.metadataCacheTtlMs,
    });
    while (this.metadataCache.size > this.metadataCacheMaxEntries) {
      const oldest = this.metadataCache.keys().next().value;
      if (oldest === undefined) break;
      this.metadataCache.delete(oldest);
    }
  }

  private async getAccountId(cookie: string): Promise<string> {
    assertLibraryReadCurrent();
    const generation = this.accountGeneration;
    if (cookie !== this.cookie) throw libraryReadCancelled();
    const reload = currentLibraryRead()?.cacheMode === 'reload';
    const now = this.now();
    if (!reload && this.accountCache && this.accountCache.bornAt <= now && now < this.accountCache.expiresAt) return this.accountCache.id;
    return this.snapshotReads.read(`account:${generation}:${reload}`, () => generation === this.accountGeneration, async () => {
      const ticket = {}; this.latestAccountLoad = ticket;
      try {
        const userAccount = this.api.user_account;
        if (!userAccount) throw this.libraryApiUnavailable();
        const id = parseAccountId(await userAccount({ cookie }));
        assertLibraryReadCurrent();
        if (this.latestAccountLoad !== ticket) throw libraryReadCancelled();
        if (id.length > 128) throw new BridgeError('NETEASE_REQUEST_FAILED', '账户ID无效');
        const bornAt = this.now();
        this.accountCache = { id, bornAt, expiresAt: bornAt + this.snapshotCacheTtlMs };
        return id;
      } finally { if (this.latestAccountLoad === ticket) this.latestAccountLoad = undefined; }
    });
  }

  private clearSnapshotCaches(): void {
    this.snapshotReads.clear(); this.playlistBases.clear(); this.latestBaseLoads.clear(); this.playlistCacheBytes = 0; this.accountCache = undefined; this.latestAccountLoad = undefined;
    this.mobileReadCache.clear(); this.mobileReadFlights.clear();
  }

  private async readPlaylistBase(playlistId: string, cookie: string, generation: number): Promise<PlaylistBase> {
    assertLibraryReadCurrent();
    const reload = currentLibraryRead()?.cacheMode === 'reload';
    const cached = this.playlistBases.get(playlistId);
    const now = this.now();
    if (!reload && cached && cached.bornAt <= now && now < cached.expiresAt) {
      this.playlistBases.delete(playlistId); this.playlistBases.set(playlistId, cached); return cached;
    }
    return this.snapshotReads.read(`base:${generation}:${playlistId}:${reload}`, () => generation === this.accountGeneration, async () => {
      const ticket = {};
      this.latestBaseLoads.set(playlistId, ticket);
      try {
        const playlistDetail = this.api.playlist_detail;
        if (!playlistDetail) throw this.libraryApiUnavailable();
        const response = await playlistDetail({ id: playlistId, cookie });
        assertLibraryReadCurrent();
        if (this.latestBaseLoads.get(playlistId) !== ticket) throw libraryReadCancelled();
        const header = parsePlaylistDetailHeader(response, playlistId);
        if (header.id !== playlistId || header.id.length > 128 || header.name.length > 512 || (header.description?.length ?? 0) > 4096 || !Number.isSafeInteger(header.trackCount) || header.trackCount < 0 || header.trackCount > 1_000_000) throw new BridgeError('NETEASE_REQUEST_FAILED', '歌单快照header无效');
        const headerBytes = 256 + 2 * (playlistId.length + header.id.length + header.name.length + (header.description?.length ?? 0) + (header.artworkUrl?.length ?? 0));
        const limit = Math.min(this.playlistCacheMaxEntryBytes, this.playlistCacheMaxBytes);
        if (headerBytes + 32 > limit) throw new BridgeError('NETEASE_REQUEST_FAILED', '歌单快照字节预算已满');
        const ids = parsePlaylistTrackIds(response, limit - headerBytes);
        if (ids !== undefined && ids.length !== header.trackCount) throw new BridgeError('NETEASE_REQUEST_FAILED', '歌单完整曲目ID与总数不一致');
        const previous = this.playlistBases.get(playlistId);
        const snapshotVersion = ids === undefined ? undefined : previous && samePlaylistBase(previous, header, ids) && previous.snapshotVersion ? previous.snapshotVersion : randomUUID();
        const bytes = headerBytes + 32 + (ids?.reduce((sum, id) => sum + 32 + id.length * 2, 0) ?? 0) + 128;
        if (bytes > limit) throw new BridgeError('NETEASE_REQUEST_FAILED', '歌单快照字节预算已满');
        const bornAt = this.now();
        const base: PlaylistBase = Object.freeze({ header: Object.freeze(header), ...(ids === undefined ? {} : { trackIds: Object.freeze(ids) }), ...(snapshotVersion ? { snapshotVersion } : {}), pageScope: snapshotVersion ?? randomUUID(), bornAt, expiresAt: bornAt + this.snapshotCacheTtlMs, bytes });
        assertLibraryReadCurrent();
        if (this.latestBaseLoads.get(playlistId) !== ticket || generation !== this.accountGeneration) throw libraryReadCancelled();
        if (previous) { this.playlistBases.delete(playlistId); this.playlistCacheBytes -= previous.bytes; }
        while (this.playlistBases.size >= this.playlistCacheMaxEntries || this.playlistCacheBytes + bytes > this.playlistCacheMaxBytes) {
          const oldest = this.playlistBases.keys().next().value;
          if (oldest === undefined) break;
          this.playlistCacheBytes -= this.playlistBases.get(oldest)!.bytes; this.playlistBases.delete(oldest);
        }
        this.playlistBases.set(playlistId, base); this.playlistCacheBytes += bytes;
        const group = this.playlistReadGroups.get(`${generation}:${playlistId}`);
        if (group) group.acceptedPageScope = base.pageScope;
        return base;
      } finally { if (this.latestBaseLoads.get(playlistId) === ticket) this.latestBaseLoads.delete(playlistId); }
    });
  }

  private async getLikedTrackIds(cookie: string): Promise<readonly string[]> {
    const cached = this.likedTrackIdsCache;
    if (cached && cached.expiresAt > this.now()) return cached.ids;
    this.likedTrackIdsCache = undefined;
    const accountId = await this.getAccountId(cookie);
    const ids = this.api.likelist
      ? parseLikedTrackIds(await this.api.likelist({ uid: accountId, cookie }))
      : await this.getLikedPlaylistTrackIds(accountId, cookie);
    assertLibraryReadCurrent();
    this.likedTrackIdsCache = {
      ids: [...ids],
      idSet: new Set(ids),
      expiresAt: this.now() + LIKED_TRACK_IDS_CACHE_TTL_MS,
    };
    return this.likedTrackIdsCache.ids;
  }

  private updateLikedTrackIdsCache(trackId: string, liked: boolean): void {
    const cached = this.likedTrackIdsCache;
    if (!cached || cached.expiresAt <= this.now()) {
      this.likedTrackIdsCache = undefined;
      return;
    }
    const idSet = new Set(cached.idSet);
    if (liked) idSet.add(trackId);
    else idSet.delete(trackId);
    const ids = liked
      ? [trackId, ...cached.ids.filter((id) => id !== trackId)]
      : cached.ids.filter((id) => id !== trackId);
    this.likedTrackIdsCache = { ids, idSet, expiresAt: cached.expiresAt };
  }

  private libraryApiUnavailable(): BridgeError {
    return new BridgeError(
      'NETEASE_REQUEST_FAILED',
      'NetEase library operation is unavailable',
      { httpStatus: 502 },
    );
  }

  private libraryError(error: unknown, operation: string): BridgeError {
    if (error instanceof BridgeError) return error;
    return new BridgeError(
      'NETEASE_REQUEST_FAILED',
      `NetEase ${operation} request failed`,
      { cause: error, httpStatus: 502 },
    );
  }
}

function pageOf<T>(items: readonly T[], page: PageRequest, total: number): Page<T> {
  const boundedTotal = Math.max(total, page.offset + items.length);
  return {
    items,
    offset: page.offset,
    limit: page.limit,
    total: boundedTotal,
    hasMore: page.offset + items.length < boundedTotal,
  };
}

function mobileReadCacheTtlMs(operation: NeteaseMobileReadRequest['operation']): number {
  switch (operation) {
    case 'playlist-detail':
    case 'album':
    case 'artist-profile':
    case 'artist-songs':
    case 'artist-albums':
    case 'song-detail':
    case 'lyrics':
      return 300_000;
    case 'recommended-playlists':
    case 'charts':
    case 'new-albums':
    case 'daily':
    case 'user-playlists':
    case 'directory-search':
      return 180_000;
    case 'streams':
      return 90_000;
    case 'stream':
    case 'personal-fm':
      return 0;
  }
}

function mobileReadResponseCacheable(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const data = record.data && typeof record.data === 'object' && !Array.isArray(record.data) ? record.data as Record<string, unknown> : null;
  const code = record.code ?? data?.code;
  return code === 200;
}

function providerRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function providerBody(value: unknown): Record<string, unknown> {
  const envelope = providerRecord(value), body = envelope.body === undefined ? envelope : providerRecord(envelope.body);
  if (body.code !== 200) throw new BridgeError('NETEASE_REQUEST_FAILED', '网易云资料暂时不可用');
  return body;
}
