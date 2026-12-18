import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  isMobileId, mobileCanonicalJson, mobileCatalogResponseSnapshot, mobileContentResponseSnapshot,
  mobileInteger, mobileTrackSelectionEquals,
} from '@music-bridge/contracts';
import type {
  LocalLibraryTrackDetail, MobileAddedAlbumRecord, MobileAlbum, MobileContentReadContext,
  MobileFavoriteAlbumRecord, MobileJsonValue, MobileRequestMap, MobileTrack,
  MobileTrackSelection, MobileUIAlbumRecord,
} from '@music-bridge/contracts';
import type { CollectionRepository } from '../collection/repository.js';
import { captureMobileContentReply } from './content-protocol.js';
import { createMobileContentCursorCodec } from './content-cursor.js';
import {
  applyMobileContentMutation, applyMobilePlaylistManageMutation, lookupMobileContentReceipt, mobileContentDomainSnapshot,
  type MobileContentDomainView, type MobileContentStoredReply,
} from './content-state.js';
import {
  createMobileContentOwnerStore, MobileContentPersistenceError,
  type MobileContentLoadedState, type MobileContentOwnerStore,
} from './content-owner-store.js';
import {
  captureMobileContentScope, isMobileContentMutation, type MobileContentMutationFacts,
  type MobileContentMutationInput, type MobileContentMutationOperation,
  type MobileContentPageScope, type MobileContentScope, type MobileContentStateLimits,
} from './content-types.js';
import {
  captureMobileContentOwnerRequest, isMobileContentOwnerResult,
  type MobileContentOwnerDispatch, type MobileContentOwnerOperation, type MobileContentOwnerReadPlan,
  type MobileContentOwnerRequest, type MobileContentOwnerResult, type MobileContentOwnerSnapshot,
} from './owner-content-protocol.js';
import { createMobileContentLocalLyrics, type MobileLocalLyricsSnapshot } from './content-local-lyrics.js';
import {
  MobileServiceError, type MobileOwnerCatalogRequest, type MobileOwnerCatalogSnapshot,
  type MobileOwnerPrivateRequest, type MobileOwnerPrivateResult,
} from './types.js';
import { mobileCapabilitySync, mobileCapabilityReject } from './capability-trace.js';
import { mobileSourceLookupId, parseMobileTrackId } from './local-album-identity.js';
import type { RecentDirectoryAlbumCandidate } from './local-album-projection.js';

export const MOBILE_CONTENT_OWNER_SNAPSHOT_LIMIT = 16;
export const MOBILE_CONTENT_OWNER_SNAPSHOT_TTL_MS = 15_000;
const registeredScopeLimit = 64;
const deviceLimit = 32;
const providerInvalidationLimit = 128;
const json = (v: unknown): string => mobileCanonicalJson(v as MobileJsonValue);
const hash = (v: unknown): string => createHash('sha256').update(json(v)).digest('hex');
const same = (a: unknown, b: unknown): boolean => json(a) === json(b);
const unavailable = (): never => { throw new MobileServiceError(503, 'BUSY'); };
const changed = (): never => { throw new MobileServiceError(409, 'SOURCE_CHANGED'); };
const denied = (): never => { throw new MobileServiceError(401, 'UNAUTHORIZED'); };
const limited = (): never => { throw new MobileServiceError(503, 'CONTENT_LIMIT_EXCEEDED'); };
const invalid = (): never => { throw new MobileServiceError(400, 'INVALID_REQUEST'); };
const scopeKey = (s: Readonly<MobileContentScope>): string => json([s.deviceId, s.accountDomain]);
const pick = (t: MobileTrack): MobileTrackSelection => ({ trackId: t.id, source: t.source, versionId: t.versionId, contentRevision: t.contentRevision });
function freeze<T>(v: T): T {
  if (v !== null && typeof v === 'object') { for (const child of Object.values(v)) freeze(child); Object.freeze(v); }
  return v;
}
interface PageFields { source?: 'local' | 'netease'; accountDomain?: string; limit?: number; cursor?: string;
  favoritesRevision?: string; playlistRevision?: string }
// 原 HTTP codec 已核全部 query 类型；这里只恢复当前十操作的静态字段视图。
const fields = (request: { query: unknown }): PageFields => request.query as PageFields;
interface ReadFence {
  domainRevision: string | null; libraryRevision: string | null;
  check?: () => Promise<void>;
}
interface HeldSnapshot extends ReadFence {
  expiresAt: number; scope: Readonly<MobileContentScope>; operation: MobileContentOwnerOperation | 'getExactTrackLyrics';
  request: MobileRequestMap[MobileContentOwnerOperation] | MobileRequestMap['getExactTrackLyrics'];
  result: MobileContentOwnerResult;
  mutation: MobileContentMutationInput | null;
}
interface HeldPlan {
  expiresAt: number; scope: Readonly<MobileContentScope>; request: MobileRequestMap['listFavoriteAlbumTracks'];
  requestHash: string; plan: MobileContentOwnerReadPlan; query: MobileContentPageScope;
}
export interface MobileContentOwnerServiceOptions {
  privateLyrics?(trackId: string): string | null;
  collection: CollectionRepository; datasetId: string; ownerEpoch: string; assertCurrent(): void;
  /** 原唯一 Owner 的目录投影；结构读取沿原隔离端口，提交围栏仍同步核同一修订作者。 */
  catalog: {
    dispatch(input: MobileOwnerPrivateRequest): MobileOwnerPrivateResult | Promise<MobileOwnerPrivateResult>;
    catalogRevision(catalogPlaybackEnabled?: boolean): string;
    refresh?(): Promise<void>;
    resolveRecentDirectoryAlbums?(
      entries: readonly RecentDirectoryAlbumCandidate[],
      expectedRevision: string,
      limit: number,
    ): Promise<{ items: Array<{ album: MobileAlbum; addedAt: string }>; libraryRevision: string } | null>;
  };
  limits: MobileContentStateLimits; now?: () => number;
}

/** 唯一 Owner 内的内容 actor。Provider 异步读取发生在 plan-read 与 dispatch 之间。 */
export function createMobileContentOwnerService(options: MobileContentOwnerServiceOptions) {
  const { collection, datasetId, ownerEpoch, catalog } = options;
  const assertCurrent = options.assertCurrent, now = options.now ?? Date.now;
  const limits = Object.freeze({ ...options.limits });
  if (!isMobileId(datasetId) || !isMobileId(ownerEpoch) || typeof assertCurrent !== 'function') return invalid();
  let closed = false, serverId: string | undefined, key: Buffer | undefined, store: MobileContentOwnerStore | undefined;
  let cursor: ReturnType<typeof createMobileContentCursorCodec> | undefined;
  const scopes = new Map<string, Readonly<MobileContentScope>>();
  const devices = new Map<string, { epoch: number; generation: number; invalidated: boolean }>();
  const invalidProviders = new Set<string>();
  const snapshots = new Map<string, HeldSnapshot>(), plans = new Map<string, HeldPlan>();
  const active = new Set<Promise<MobileContentOwnerResult>>(), controllers = new Set<AbortController>();
  let catalogReads = 0;
  let pending: { commitId: string; input: MobileContentMutationInput } | undefined;
  function clock(): number { const v = now(); if (!mobileInteger(v)) return unavailable(); return v; }
  function current(): void { if (closed) return unavailable(); assertCurrent(); }
  function initialized(): MobileContentOwnerStore { current(); if (!serverId || !key || !store || !cursor) return unavailable(); return store; }
  function checkScope(scope: Readonly<MobileContentScope>): void {
    initialized();
    if (scope.serverId !== serverId || scope.datasetId !== datasetId || scope.ownerEpoch !== ownerEpoch) return changed();
    const registered = scopes.get(scopeKey(scope));
    if (!registered || !same(registered, scope) || scope.providerEpoch !== null && invalidProviders.has(scope.providerEpoch)) return denied();
  }
  function prune(): void {
    const t = clock();
    for (const [id, v] of snapshots) if (v.expiresAt <= t) snapshots.delete(id);
    for (const [id, v] of plans) if (v.expiresAt <= t) plans.delete(id);
  }
  function reserveSlot(): void { prune(); if (snapshots.size + plans.size + controllers.size + catalogReads >= MOBILE_CONTENT_OWNER_SNAPSHOT_LIMIT) return unavailable(); }
  function updateScope(raw: Readonly<MobileContentScope>): Readonly<MobileContentScope> {
    initialized(); const s = captureMobileContentScope(raw);
    if (s.serverId !== serverId || s.datasetId !== datasetId || s.ownerEpoch !== ownerEpoch) return changed();
    if (s.providerEpoch !== null && invalidProviders.has(s.providerEpoch)) return denied();
    const previous = devices.get(s.deviceId);
    if (!previous && devices.size >= deviceLimit) return unavailable();
    if (previous && (s.deviceEpoch < previous.epoch || s.deviceEpoch === previous.epoch
      && (s.accessGeneration < previous.generation || previous.invalidated))) return denied();
    const replaced = [...scopes.values()].filter(old => old.deviceId === s.deviceId && !same(old, s)).length;
    if (!scopes.has(scopeKey(s)) && scopes.size - replaced >= registeredScopeLimit) return unavailable();
    // 每个设备只有最新完整 Scope；账号或 Provider 切换不能留下旧镜像。
    for (const [id, old] of scopes) if (old.deviceId === s.deviceId && !same(old, s)) scopes.delete(id);
    devices.set(s.deviceId, { epoch: s.deviceEpoch, generation: s.accessGeneration, invalidated: false });
    scopes.set(scopeKey(s), s); return s;
  }
  function invalidate(req: Extract<MobileContentOwnerRequest, { action: 'invalidateScope' }>): void {
    initialized();
    if (req.kind === 'device') {
      const previous = devices.get(req.deviceId);
      if (!previous) return invalid();
      devices.set(req.deviceId, { ...previous, invalidated: true });
      for (const [id, scope] of scopes) if (scope.deviceId === req.deviceId) scopes.delete(id);
    } else {
      if (!invalidProviders.has(req.providerEpoch) && invalidProviders.size >= providerInvalidationLimit) return unavailable();
      invalidProviders.add(req.providerEpoch);
      for (const [id, scope] of scopes) if (scope.providerEpoch === req.providerEpoch) scopes.delete(id);
    }
    // 已签快照仍保留身份，发送前 currentness 拒绝；不会删已提交的持久回执。
  }
  function initialize(req: Extract<MobileContentOwnerRequest, { action: 'initialize' }>): MobileContentOwnerResult {
    current();
    try {
      if (req.datasetId !== datasetId) return changed();
      if (key) {
        if (serverId !== req.serverId || !timingSafeEqual(key, Buffer.from(req.key))) throw new MobileContentPersistenceError('unknown');
      } else {
        const directory = collection.privateMobileDataDirectory?.(); if (!directory) return unavailable();
        const nextKey = Buffer.from(req.key), aad = Buffer.from(json(['MusicBridge:MBM004:CONTENT_STATE:1', req.serverId, datasetId]));
        const seal = (plain: Uint8Array): Uint8Array => {
          current(); const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', nextKey, nonce); cipher.setAAD(aad);
          const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
          return new Uint8Array(Buffer.concat([nonce, cipher.getAuthTag(), encrypted]));
        };
        const open = (sealed: Uint8Array): Uint8Array => {
          current(); if (sealed.length < 28) return unavailable();
          const bytes = Buffer.from(sealed), decipher = createDecipheriv('aes-256-gcm', nextKey, bytes.subarray(0, 12));
          decipher.setAAD(aad); decipher.setAuthTag(bytes.subarray(12, 28));
          return new Uint8Array(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
        };
        try {
          const nextStore = mobileCapabilitySync('owner.content.store.create', () => createMobileContentOwnerStore({ directory, serverId: req.serverId, datasetId, limits,
            seal, open, assertCurrent: current }));
          mobileCapabilitySync('owner.content.store.load', () => nextStore.load());
          const cursorKey = createHmac('sha256', nextKey).update('MusicBridge:MBM004:CONTENT_CURSOR_KEY:1\0').digest();
          cursor = createMobileContentCursorCodec({ key: cursorKey, now }); cursorKey.fill(0);
          key = nextKey; serverId = req.serverId; store = nextStore;
        } catch (error) { nextKey.fill(0); throw error; }
      }
      return { kind: 'content-initialized', serverId: req.serverId, datasetId, ownerEpoch };
    } finally { req.key.fill(0); }
  }
  async function catalogRead(request: Omit<MobileOwnerCatalogRequest, 'serverId' | 'catalogPlaybackEnabled'>,
    scope: Readonly<MobileContentScope>): Promise<MobileOwnerCatalogSnapshot> {
    checkScope(scope); reserveSlot(); catalogReads++;
    try {
      const result = await catalog.dispatch({ kind: 'catalog', datasetId,
        request: { ...request, serverId: serverId!, catalogPlaybackEnabled: true } });
      checkScope(scope);
      if ('kind' in result) {
        if (result.kind === 'mobile-error') throw new MobileServiceError(result.status, result.code, result.retryable);
        return unavailable();
      }
      if (!('operation' in result) || result.datasetId !== datasetId || result.ownerEpoch !== ownerEpoch) return unavailable();
      if (libraryRevision() !== result.libraryRevision) return changed();
      return result;
    } finally { catalogReads--; }
  }
  function libraryRevision(): string {
    initialized(); const revision = catalog.catalogRevision(true); current();
    if (!isMobileId(revision)) return unavailable(); return revision;
  }
  async function localAlbum(id: string, scope: Readonly<MobileContentScope>): Promise<{ album: MobileUIAlbumRecord; revision: string }> {
    const result = await catalogRead({ operation: 'getAlbum', offset: 0, limit: 1, q: '', albumId: null, itemId: id, expectedRevision: null }, scope);
    const found = mobileContentResponseSnapshot('uiAlbum', result.items[0]);
    if (!found.ok || found.value.source !== 'local' || found.value.id !== id) return changed();
    return { album: found.value, revision: result.libraryRevision };
  }
  async function localTrack(selected: MobileTrackSelection, scope: Readonly<MobileContentScope>): Promise<{ track: MobileTrack; detail: LocalLibraryTrackDetail; revision: string }> {
    if (selected.source !== 'local') return changed();
    const result = await catalogRead({ operation: 'getTrack', offset: 0, limit: 1, q: '', albumId: null,
      itemId: selected.trackId, expectedRevision: null }, scope);
    const parsed = mobileCatalogResponseSnapshot('track', result.items[0]);
    if (!parsed.ok || !mobileTrackSelectionEquals(pick(parsed.value), selected)) return changed();
    const identity = parseMobileTrackId(selected.trackId, datasetId); if (!identity) return changed();
    // 上述原目录已核组hash、唯一成员及旧发行关系；解析地址本身不授予事实资格。
    const original = collection.localCatalog.trackDetail(identity.trackId);
    const detail = { ...original, fileParameters: collection.localScan.privateDisplayFileParameters(original.track.id, original.asset, 'mobile-catalog') };
    current(); if (libraryRevision() !== result.libraryRevision) return changed();
    return { track: parsed.value, detail, revision: result.libraryRevision };
  }
  function domain(scope: Readonly<MobileContentScope>): { loaded: MobileContentLoadedState; value: MobileContentDomainView } {
    checkScope(scope); const loaded = initialized().load();
    return { loaded, value: mobileContentDomainSnapshot(loaded.state, scope, limits) };
  }
  function baseContext(scope: Readonly<MobileContentScope>): MobileContentReadContext {
    return { serverId: scope.serverId, deviceId: scope.deviceId, accountDomain: scope.accountDomain };
  }
  function pageQuery(operation: MobileContentOwnerOperation, request: MobileRequestMap[MobileContentOwnerOperation],
    scope: Readonly<MobileContentScope>): MobileContentPageScope {
    const withoutCursor = Object.fromEntries(Object.entries(request.query).filter(([name]) => name !== 'cursor'));
    return { scope, operation, source: operation === 'listRecentlyAddedAlbums' ? 'local' : fields(request).source ?? 'all',
      parentId: request.pathParameters.albumId ?? request.pathParameters.playlistId ?? null, kind: null,
      filterHash: hash(withoutCursor), sort: operation === 'listRecentlyAddedAlbums' ? 'registered-desc' : 'stored-order',
      limit: fields(request).limit ?? 50 };
  }
  function pageOffset(query: MobileContentPageScope, token: string | undefined, revision: string): number {
    if (token === undefined) return 0;
    const claim = cursor!.open(token, query); if (claim.revision !== revision) return changed(); return claim.offset;
  }
  function pageContext(scope: Readonly<MobileContentScope>, query: MobileContentPageScope, revision: string,
    offset: number, token?: string): MobileContentReadContext {
    return { ...baseContext(scope), ...(query.source === 'all' ? {} : { source: query.source }),
      ...(query.parentId ? query.operation === 'listFavoriteAlbumTracks' ? { albumId: query.parentId } : { playlistId: query.parentId } : {}),
      revision, limit: query.limit, pageOffset: offset, sort: query.sort,
      previousCursors: token ? [token] : [], cursorFacts: { serverId: scope.serverId, deviceId: scope.deviceId,
        accountDomain: scope.accountDomain, revision, sort: query.sort, parentId: query.parentId, source: query.source } };
  }
  function nextCursor(query: MobileContentPageScope, offset: number, count: number, total: number, revision: string): string | null {
    if (!mobileInteger(total, 0, 300000) || offset > total || count !== Math.min(query.limit, total - offset)) return changed();
    return offset + count < total ? cursor!.issue({ query, revision, offset: offset + count }) : null;
  }
  function snapshot(req: MobileContentOwnerDispatch, rawReply: unknown, context: MobileContentReadContext,
    fence: ReadFence, mutation: MobileContentMutationInput | null = null): MobileContentOwnerSnapshot {
    checkScope(req.scope); reserveSlot();
    const captured = captureMobileContentReply(req.operation, req.request, req.scope, rawReply, context);
    const snapshotId = randomUUID();
    const result: MobileContentOwnerSnapshot = freeze({ kind: 'content-snapshot', datasetId, ownerEpoch, snapshotId,
      operation: req.operation, scope: req.scope, ...captured });
    snapshots.set(snapshotId, { ...fence, expiresAt: clock() + MOBILE_CONTENT_OWNER_SNAPSHOT_TTL_MS,
      scope: req.scope, operation: req.operation, request: req.request, result, mutation });
    return result;
  }
  function favorite(v: MobileContentDomainView, source: string, albumId: string): MobileFavoriteAlbumRecord | null {
    return v.favorites.find(f => f.album.id === albumId && f.album.source === source) ?? null;
  }
  function assertAccount(req: MobileContentOwnerDispatch): void {
    const body = req.request.body as unknown as { accountDomain?: string } | null;
    if (fields(req.request).accountDomain !== undefined && fields(req.request).accountDomain !== req.scope.accountDomain
      || body?.accountDomain !== undefined && body.accountDomain !== req.scope.accountDomain) return changed();
    const source = fields(req.request).source ?? (body as { source?: string } | null)?.source;
    if (source === 'netease' && req.scope.providerEpoch === null) throw new MobileServiceError(401, 'UNAUTHORIZED');
  }
  function requestHash(req: { scope: Readonly<MobileContentScope>; operation: string; request: unknown }): string {
    return hash([req.scope, req.operation, req.request]);
  }
  async function factsFor(req: MobileContentOwnerDispatch): Promise<MobileContentMutationFacts> {
    const body = req.request.body as unknown as { source?: 'local' | 'netease'; albumId?: string;
      versionId?: string; contentRevision?: string; selection?: MobileTrackSelection; initialTrack?: MobileTrackSelection | null };
    let albumId: string | undefined, selection: MobileTrackSelection | undefined;
    if (req.operation === 'setAlbumFavorite') albumId = req.request.pathParameters.albumId;
    if (req.operation === 'setTrackFavorite') {
      albumId = body.albumId;
      selection = { trackId: req.request.pathParameters.trackId!, source: body.source!, versionId: body.versionId!, contentRevision: body.contentRevision! };
    }
    if (req.operation === 'addPersonalPlaylistTrack') selection = body.selection;
    if (req.operation === 'createPersonalPlaylist') selection = body.initialTrack ?? undefined;
    const source = selection?.source ?? body.source;
    if (source === undefined) {
      if (req.providerFacts !== undefined) return invalid(); return {};
    }
    if (source === 'local') {
      if (req.providerFacts !== undefined) return invalid();
      const facts: MobileContentMutationFacts = {};
      if (albumId) facts.album = (await localAlbum(albumId, req.scope)).album;
      if (selection) facts.track = (await localTrack(selection, req.scope)).track;
      return facts;
    }
    if (req.scope.providerEpoch === null || !req.providerFacts) return unavailable();
    const facts = req.providerFacts;
    if (albumId && (!facts.album || facts.album.source !== 'netease' || facts.album.id !== albumId)
      || selection && (!facts.track || !mobileTrackSelectionEquals(pick(facts.track), selection))) return changed();
    return facts;
  }
  function mutationContext(req: MobileContentOwnerDispatch, reply: MobileContentStoredReply): MobileContentReadContext {
    const body = reply.body, context = baseContext(req.scope);
    if ('favoritesRevision' in body) {
      const requestBody = req.request.body as unknown as { source: 'local' | 'netease'; albumId?: string; versionId?: string; contentRevision?: string };
      return { ...context, revision: body.favoritesRevision, source: body.identity.source, albumId: body.identity.albumId,
        ...(req.operation === 'setTrackFavorite' ? { selection: { trackId: req.request.pathParameters.trackId!,
          source: requestBody.source, versionId: requestBody.versionId!, contentRevision: requestBody.contentRevision! } } : {}) };
    }
    const result: MobileContentReadContext = { ...context, revision: body.collectionRevision, playlistId: body.playlist.playlistId };
    if (req.operation === 'addPersonalPlaylistTrack') result.selection = (req.request.body as unknown as { selection: MobileTrackSelection }).selection;
    return result;
  }
  async function mutate(req: MobileContentOwnerDispatch): Promise<MobileContentOwnerSnapshot> {
    if (!isMobileContentMutation(req.operation) || req.providerPage) return invalid();
    reserveSlot();
    const { loaded } = domain(req.scope);
    const input: MobileContentMutationInput = { operation: req.operation,
      request: req.request as MobileRequestMap[MobileContentMutationOperation], scope: req.scope };
    const receipt = lookupMobileContentReceipt(loaded.state, input, limits);
    if (receipt) return snapshot(req, receipt, mutationContext(req, receipt), { domainRevision: null, libraryRevision: null }, input);
    const library = libraryRevision(), facts = await factsFor(req);
    checkScope(req.scope); if (libraryRevision() !== library) return changed();
    const result = applyMobileContentMutation(loaded.state, input, facts, { limits,
      ...(req.operation === 'createPersonalPlaylist' ? { newPlaylistId: randomUUID() } : {}) });
    const commitId = randomUUID();
    try {
      const saved = initialized().save({ expectedRevision: loaded.revision, commitId, state: result.state,
        guard: () => { checkScope(req.scope); if (libraryRevision() !== library) return changed(); } });
      if (saved.kind === 'conflict') throw new MobileServiceError(409, 'REVISION_CONFLICT');
    } catch (error) {
      if (error instanceof MobileContentPersistenceError && error.outcome === 'unknown') pending = { commitId, input };
      throw error;
    }
    return snapshot(req, result.reply, mutationContext(req, result.reply), { domainRevision: null, libraryRevision: null }, input);
  }
  function lookupReceipt(req: Extract<MobileContentOwnerRequest, { action: 'lookup-receipt' }>): MobileContentOwnerResult {
    const dispatch: MobileContentOwnerDispatch = { ...req, action: 'dispatch' }; assertAccount(dispatch);
    const input: MobileContentMutationInput = { operation: req.operation, request: req.request, scope: req.scope };
    const receipt = lookupMobileContentReceipt(domain(req.scope).loaded.state, input, limits);
    if (!receipt) return { kind: 'content-receipt-not-found', datasetId, ownerEpoch };
    // 只读原回执，不读取最新 Provider 元数据、不比较当前 CAS，也不调用 save。
    return snapshot(dispatch, receipt, mutationContext(dispatch, receipt), { domainRevision: null, libraryRevision: null }, input);
  }
  async function recentlyAdded(req: MobileContentOwnerDispatch): Promise<MobileContentOwnerSnapshot> {
    const revision = libraryRevision(), query = pageQuery(req.operation, req.request, req.scope);
    const offset = pageOffset(query, fields(req.request).cursor, revision);
    if (!collection.privateMobileCatalogAccess) return unavailable();
    // 1) 优先兼容旧 create-edition 账本（存在手工发行记录时保持原口径与原测试语义）；
    // 2) 当曲库全为目录扫描专辑（local_catalog_editions 为空）时，按 local_catalog_assets 尾序回溯最新入库目录专辑。
    const plan = collection.privateMobileCatalogAccess(db => {
      const visibleRoots = collection.localCatalog.roots()
        .filter(root => root.role === 'library' && collection.localCatalog.privateLibraryManagementRootVisible(root.id)).map(root => root.id);
      const hasAnyEdition = db.prepare('SELECT 1 FROM local_catalog_editions LIMIT 1').get() !== undefined;
      if (hasAnyEdition) {
        const candidates = db.prepare(`SELECT e.id,EXISTS(SELECT 1 FROM local_catalog_edition_tracks l
          JOIN local_catalog_tracks t ON t.id=l.track_id JOIN local_catalog_assets a ON a.id=t.asset_id
          WHERE l.edition_id=e.id AND json_extract(l.data,'$.active')=1
            AND a.root_id IN(SELECT value FROM json_each(?))) visible FROM local_catalog_editions e ORDER BY e.id`).iterate(JSON.stringify(visibleRoots));
        const rows: { id: string; addedAt: string }[] = [];
        let editionCreatedAt: Map<string, string> | undefined;
        let visited = 0;
        for (const row of candidates) {
          if (++visited > 300000 || typeof row.id !== 'string') return limited();
          if (row.visible === 0) continue;
          if (row.visible !== 1) return unavailable();
          const available = collection.localCatalog.privateMobileCandidates({ kind: 'tracks', offset: 0, limit: 1,
            query: '', editionId: row.id, trackId: null });
          if (!available.total) continue;
          if (!editionCreatedAt) {
            editionCreatedAt = new Map<string, string>();
            for (const entry of db.prepare("SELECT json_extract(result,'$.id') AS id, created_at FROM local_catalog_ledger WHERE operation='create-edition' ORDER BY rowid").iterate()) {
              if (typeof entry.id === 'string' && !editionCreatedAt.has(entry.id) && typeof entry.created_at === 'string') {
                editionCreatedAt.set(entry.id, entry.created_at);
              }
            }
          }
          const createdAt = editionCreatedAt.get(row.id);
          if (!createdAt || !Number.isFinite(Date.parse(createdAt))) return unavailable();
          rows.push({ id: row.id, addedAt: createdAt });
        }
        rows.sort((a, b) => b.addedAt.localeCompare(a.addedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return { kind: 'editions' as const, rows };
      }

      if (visibleRoots.length === 0) return { kind: 'directories' as const, rows: [] as RecentDirectoryAlbumCandidate[] };
      const visibleSet = new Set(visibleRoots);
      const NUMBERED_FILE_RE = /^\s*(?:track\s*)?\d{1,3}(?:[\s._\-、]|$)/iu;
      const DISC_SUBDIR_RE = /(?:^|\/)(?:cd|disc)[\s_-]*\d+$/iu;
      let anchorMs = Math.floor(now() / 3_600_000) * 3_600_000;
      try {
        // 用 local_catalog_ledger 最新写入时间做锚点：同一 libraryRevision 下跨页翻页时间戳完全稳定，避免 iOS 跨分钟校验失败。
        const latestLedger = db.prepare('SELECT created_at FROM local_catalog_ledger ORDER BY rowid DESC LIMIT 1').get() as { created_at?: string | null } | undefined;
        const parsedLedger = Date.parse(latestLedger?.created_at || '');
        if (Number.isFinite(parsedLedger)) {
          anchorMs = parsedLedger;
        } else {
          const latestJob = db.prepare("SELECT json_extract(data,'$.finishedAt') AS finished_at, json_extract(data,'$.updatedAt') AS updated_at FROM local_scan_jobs ORDER BY rowid DESC LIMIT 1").get() as { finished_at?: string | null; updated_at?: string | null } | undefined;
          const parsedJob = Date.parse(latestJob?.finished_at || latestJob?.updated_at || '');
          if (Number.isFinite(parsedJob)) anchorMs = parsedJob;
        }
      } catch { /* fallback to deterministic hour bucket */ }

      const tailRows = db.prepare(`
        SELECT a.rowid, a.root_id, a.relative, t.id AS track_id, t.data AS track_data
        FROM local_catalog_assets a
        JOIN local_catalog_tracks t ON t.asset_id = a.id
        ORDER BY a.rowid DESC
        LIMIT 4000
      `).all() as Array<{ rowid: number; root_id: string; relative: string; track_id: string; track_data: string }>;

      const chosen = new Map<string, { rootId: string; dir: string; albumDir: string; trackId: string; priority: number }>();
      const order: string[] = [];
      for (const row of tailRows) {
        if (!visibleSet.has(row.root_id)) continue;
        const rel = row.relative || '';
        const slash = rel.lastIndexOf('/');
        const dir = slash > 0 ? rel.slice(0, slash) : '';
        const fileName = slash >= 0 ? rel.slice(slash + 1) : rel;
        const albumDir = DISC_SUBDIR_RE.test(dir) ? dir.slice(0, Math.max(0, dir.lastIndexOf('/'))) : dir;
        if (!albumDir) continue;
        const key = `${row.root_id}\0${albumDir}`;
        const isSegment = row.track_data.includes('"segment":{');
        const isCdImage = /^cdimage\./iu.test(fileName);
        const isNumbered = NUMBERED_FILE_RE.test(fileName);
        const priority = !isSegment && !isCdImage && isNumbered ? 3 : !isSegment && !isCdImage ? 2 : !isCdImage ? 1 : 0;
        const existing = chosen.get(key);
        if (!existing) {
          if (order.length >= 160) continue;
          chosen.set(key, { rootId: row.root_id, dir, albumDir, trackId: row.track_id, priority });
          order.push(key);
        } else if (priority > existing.priority) {
          chosen.set(key, { rootId: row.root_id, dir, albumDir, trackId: row.track_id, priority });
        }
      }
      const rows: RecentDirectoryAlbumCandidate[] = order.map((key, idx) => {
        const picked = chosen.get(key)!;
        return {
          rootId: picked.rootId,
          dir: picked.dir,
          albumDir: picked.albumDir,
          trackId: picked.trackId,
          addedAt: new Date(anchorMs - idx * 1000).toISOString(),
        };
      });
      return { kind: 'directories' as const, rows };
    });

    const items: MobileAddedAlbumRecord[] = [];
    let totalCount = 0;
    if (plan.kind === 'editions') {
      totalCount = plan.rows.length;
      for (const row of plan.rows.slice(offset, offset + query.limit)) items.push({
        ...(await localAlbum(`la:${datasetId}:${row.id}`, req.scope)).album, source: 'local', addedAt: row.addedAt,
      });
    } else {
      const targetLen = offset + query.limit + 1;
      const resolvedAll: MobileAddedAlbumRecord[] = [];
      let usedFastPath = false;
      if (plan.rows.length > 0 && catalog.resolveRecentDirectoryAlbums) {
        checkScope(req.scope); reserveSlot(); catalogReads++;
        let fast: { items: Array<{ album: MobileAlbum; addedAt: string }>; libraryRevision: string } | null = null;
        try {
          fast = await catalog.resolveRecentDirectoryAlbums(plan.rows, revision, targetLen);
          checkScope(req.scope);
        } finally { catalogReads--; }
        if (fast !== null) {
          usedFastPath = true;
          if (fast.libraryRevision !== revision || libraryRevision() !== revision) return changed();
          for (const entry of fast.items) {
            const parsed = mobileContentResponseSnapshot('uiAlbum', entry.album);
            if (!parsed.ok || parsed.value.source !== 'local') return changed();
            resolvedAll.push({ ...parsed.value, source: 'local', addedAt: entry.addedAt });
          }
        }
      }
      if (!usedFastPath) {
        const seenAlbumIds = new Set<string>();
        for (const row of plan.rows) {
          if (resolvedAll.length >= targetLen) break;
          const lookupId = mobileSourceLookupId(row.trackId);
          if (!lookupId) continue;
          try {
            const trackSnap = await catalogRead({
              operation: 'getTrack', offset: 0, limit: 1, q: '', albumId: null, itemId: lookupId, expectedRevision: null,
            }, req.scope);
            const firstTrack = trackSnap.items[0] as { albumId?: string } | undefined;
            const albumId = typeof firstTrack?.albumId === 'string' ? firstTrack.albumId : '';
            if (!albumId || seenAlbumIds.has(albumId)) continue;
            const resolved = await localAlbum(albumId, req.scope);
            seenAlbumIds.add(albumId);
            resolvedAll.push({ ...resolved.album, source: 'local', addedAt: row.addedAt });
          } catch (error) {
            // 仅跳过缺失/被治理隐藏的单条 404；绝不吞掉 503 ARTIST_INDEX_PREPARING/BUSY 或 409 SOURCE_CHANGED，以免客户端误判为空列表隐藏栏目。
            if (error instanceof MobileServiceError && error.status === 404) continue;
            throw error;
          }
        }
      }
      const pageItems = resolvedAll.slice(offset, offset + query.limit);
      items.push(...pageItems);
      const hasMore = resolvedAll.length > offset + pageItems.length;
      totalCount = offset + pageItems.length + (hasMore ? 1 : 0);
    }
    if (libraryRevision() !== revision) return changed();
    return snapshot(req, { status: 200, category: 'success', body: { items, libraryRevision: revision,
      nextCursor: nextCursor(query, offset, items.length, totalCount, revision) } },
    pageContext(req.scope, query, revision, offset, fields(req.request).cursor), { domainRevision: null, libraryRevision: revision });
  }
  function planRead(req: Extract<MobileContentOwnerRequest, { action: 'plan-read' }>): MobileContentOwnerReadPlan {
    checkScope(req.scope); reserveSlot();
    const dispatch: MobileContentOwnerDispatch = { ...req, action: 'dispatch' }; assertAccount(dispatch);
    const { value } = domain(req.scope);
    if (fields(req.request).favoritesRevision !== value.favoritesRevision) return changed();
    const query = pageQuery(req.operation, req.request, req.scope), token = fields(req.request).cursor;
    const claim = token ? cursor!.open(token, query) : null;
    const offset = claim?.offset ?? 0;
    const planId = randomUUID();
    const result: MobileContentOwnerReadPlan = freeze({ kind: 'content-read-plan', datasetId, ownerEpoch, planId,
      scope: req.scope, operation: req.operation, requestHash: requestHash(req), albumId: req.request.pathParameters.albumId!,
      offset, limit: query.limit, revision: value.favoritesRevision, expectedRevision: claim?.revision ?? null,
      selections: null, total: null });
    plans.set(planId, { expiresAt: clock() + MOBILE_CONTENT_OWNER_SNAPSHOT_TTL_MS, scope: req.scope,
      request: req.request, requestHash: result.requestHash, plan: result, query });
    return result;
  }
  function providerFavoriteTracks(req: MobileContentOwnerDispatch, value: MobileContentDomainView,
    library: string): MobileContentOwnerSnapshot {
    const page = req.providerPage; prune(); const held = page && plans.get(page.planId);
    if (!held || !page || !same(held.scope, req.scope) || held.requestHash !== requestHash(req)
      || held.plan.revision !== value.favoritesRevision || page.offset !== held.plan.offset || page.limit !== held.plan.limit) return changed();
    checkScope(req.scope);
    const f = favorite(value, 'netease', held.plan.albumId);
    if (page.album.id !== held.plan.albumId || page.album.trackCount !== page.total) return changed();
    const revision = `mp:${hash([value.favoritesRevision, page.sourceRevision])}`;
    if (held.plan.expectedRevision !== null && held.plan.expectedRevision !== revision) return changed();
    const next = nextCursor(held.query, page.offset, page.items.length, page.total, revision);
    plans.delete(page.planId);
    return snapshot(req, { status: 200, category: 'success', body: { accountDomain: req.scope.accountDomain,
      favoritesRevision: value.favoritesRevision, favorite: f, identity: { source: 'netease', albumId: held.plan.albumId },
      items: page.items, nextCursor: next } }, pageContext(req.scope, held.query, value.favoritesRevision,
      page.offset, fields(req.request).cursor), { domainRevision: value.favoritesRevision, libraryRevision: library });
  }
  async function read(req: MobileContentOwnerDispatch): Promise<MobileContentOwnerSnapshot> {
    checkScope(req.scope); assertAccount(req); if (req.providerFacts) return invalid();
    if (req.operation === 'listRecentlyAddedAlbums') { if (req.providerPage) return invalid(); return recentlyAdded(req); }
    const { value } = domain(req.scope), library = libraryRevision();
    const query = pageQuery(req.operation, req.request, req.scope);
    if (req.operation === 'getFavoriteAlbumState') {
      if (req.providerPage) return invalid();
      const source = fields(req.request).source!, albumId = req.request.pathParameters.albumId!;
      const f = favorite(value, source, albumId);
      return snapshot(req, { status: 200, category: 'success', body: { accountDomain: req.scope.accountDomain,
        favoritesRevision: value.favoritesRevision, identity: { albumId, source }, favorite: f } },
      { ...baseContext(req.scope), source, albumId, revision: value.favoritesRevision },
      { domainRevision: value.favoritesRevision, libraryRevision: library });
    }
    if (req.operation === 'listFavoriteAlbumTracks') {
      if (fields(req.request).favoritesRevision !== value.favoritesRevision) return changed();
      if (fields(req.request).source === 'netease') return providerFavoriteTracks(req, value, library);
      if (req.providerPage) return invalid();
      const albumId = req.request.pathParameters.albumId!, f = favorite(value, 'local', albumId);
      const cursorRevision = `mp:${hash([value.favoritesRevision, library])}`;
      const offset = pageOffset(query, fields(req.request).cursor, cursorRevision);
      // 收藏状态只决定星标；未收藏和部分收藏时也须按专辑顺序返回全部曲目。
      const page = await catalogRead({ operation: 'listTracks', offset, limit: query.limit, q: '', albumId,
        itemId: null, expectedRevision: library }, req.scope);
      const items = page.items.map(item => {
        const result = mobileCatalogResponseSnapshot('track', item);
        if (!result.ok) return unavailable();
        return result.value;
      });
      if (libraryRevision() !== library) return changed();
      if (domain(req.scope).value.favoritesRevision !== value.favoritesRevision) return changed();
      return snapshot(req, { status: 200, category: 'success', body: { accountDomain: req.scope.accountDomain,
        favoritesRevision: value.favoritesRevision, identity: { source: 'local', albumId }, favorite: f,
        items, nextCursor: nextCursor(query, offset, items.length, page.total, cursorRevision) } },
      pageContext(req.scope, query, value.favoritesRevision, offset, fields(req.request).cursor),
      { domainRevision: value.favoritesRevision, libraryRevision: library });
    }
    if (req.providerPage) return invalid();
    if (req.operation === 'listFavoriteAlbums') {
      const all = value.favorites.filter(f => query.source === 'all' || f.album.source === query.source);
      const offset = pageOffset(query, fields(req.request).cursor, value.favoritesRevision), items = all.slice(offset, offset + query.limit);
      return snapshot(req, { status: 200, category: 'success', body: { accountDomain: req.scope.accountDomain,
        favoritesRevision: value.favoritesRevision, items, nextCursor: nextCursor(query, offset, items.length, all.length, value.favoritesRevision) } },
      pageContext(req.scope, query, value.favoritesRevision, offset, fields(req.request).cursor),
      { domainRevision: value.favoritesRevision, libraryRevision: library });
    }
    if (req.operation === 'listPersonalPlaylists') {
      const offset = pageOffset(query, fields(req.request).cursor, value.collectionRevision), page = value.playlists.slice(offset, offset + query.limit);
      const first = Object.fromEntries(page.map(p => [p.playlist.playlistId, p.tracks[0] ?? null]));
      return snapshot(req, { status: 200, category: 'success', body: { accountDomain: req.scope.accountDomain,
        collectionRevision: value.collectionRevision, items: page.map(p => p.playlist),
        nextCursor: nextCursor(query, offset, page.length, value.playlists.length, value.collectionRevision) } },
      { ...pageContext(req.scope, query, value.collectionRevision, offset, fields(req.request).cursor), playlistFirstTracks: first },
      { domainRevision: value.collectionRevision, libraryRevision: library });
    }
    if (req.operation === 'listPersonalPlaylistTracks') {
      const p = value.playlists.find(p => p.playlist.playlistId === req.request.pathParameters.playlistId);
      if (!p) throw new MobileServiceError(404, 'SOURCE_CHANGED');
      if (fields(req.request).playlistRevision !== p.playlist.playlistRevision) return changed();
      const cursorRevision = `mp:${hash([p.playlist.playlistRevision, library])}`;
      const offset = pageOffset(query, fields(req.request).cursor, cursorRevision);
      const items: MobileTrack[] = [];
      for (const track of p.tracks.slice(offset, offset + query.limit)) {
        items.push(track.source === 'local' ? (await localTrack(pick(track), req.scope)).track : track);
      }
      if (libraryRevision() !== library) return changed();
      if (domain(req.scope).value.playlists.find(current => current.playlist.playlistId === p.playlist.playlistId)
        ?.playlist.playlistRevision !== p.playlist.playlistRevision) return changed();
      return snapshot(req, { status: 200, category: 'success', body: { accountDomain: req.scope.accountDomain,
        playlist: p.playlist, items, nextCursor: nextCursor(query, offset, items.length, p.tracks.length, cursorRevision) } },
      { ...pageContext(req.scope, query, p.playlist.playlistRevision, offset, fields(req.request).cursor),
        playlistFirstTracks: { [p.playlist.playlistId]: p.tracks[0] ?? null } },
      { domainRevision: p.playlist.playlistRevision, libraryRevision: library });
    }
    return invalid();
  }
  async function revalidate(req: Extract<MobileContentOwnerRequest, { action: 'revalidate' }>): Promise<MobileContentOwnerResult> {
    checkScope(req.scope);
    if ('commitId' in req) {
      const input: MobileContentMutationInput = { operation: req.operation, request: req.request, scope: req.scope };
      const stable = (value: MobileContentMutationInput) => [value.operation, value.request, value.scope.serverId,
        value.scope.datasetId, value.scope.deviceId, value.scope.deviceEpoch, value.scope.accountDomain];
      if (pending && (pending.commitId !== req.commitId || !same(stable(pending.input), stable(input)))) {
        throw new MobileContentPersistenceError('unknown', pending.commitId);
      }
      // 冷 Owner 没有本代 pending 内存；显式查询仍须核磁盘原 commit，不能凭 key 重新保存。
      const loaded = pending ? initialized().resolve(req.commitId) : initialized().load();
      if (loaded.commitId !== req.commitId) throw new MobileContentPersistenceError('unknown', req.commitId);
      const receipt = lookupMobileContentReceipt(loaded.state, input, limits);
      if (!receipt) throw new MobileContentPersistenceError('unknown', req.commitId);
      pending = undefined;
      const dispatch: MobileContentOwnerDispatch = { action: 'dispatch', operation: req.operation, request: req.request, scope: req.scope };
      return snapshot(dispatch, receipt, mutationContext(dispatch, receipt), { domainRevision: null, libraryRevision: null }, input);
    }
    prune(); const held = snapshots.get(req.snapshotId);
    if (!held || !same(held.scope, req.scope)) return changed();
    if (!held.mutation && held.libraryRevision !== null && catalog.refresh) {
      await catalog.refresh(); checkScope(req.scope); prune();
      if (snapshots.get(req.snapshotId) !== held) return changed();
    }
    if (held.mutation) {
      const loaded = initialized().load(), receipt = lookupMobileContentReceipt(loaded.state, held.mutation, limits);
      if (!receipt || !('reply' in held.result) || !same(held.result.reply, receipt)) return changed();
    } else {
      if (held.domainRevision !== null) {
        const value = domain(req.scope).value;
        const revision = held.operation === 'listPersonalPlaylistTracks'
          ? value.playlists.find(p => p.playlist.playlistId === held.request.pathParameters.playlistId)?.playlist.playlistRevision
          : held.operation === 'listPersonalPlaylists' ? value.collectionRevision : value.favoritesRevision;
        if (held.domainRevision !== revision) return changed();
      }
      if (held.libraryRevision !== null && libraryRevision() !== held.libraryRevision) return changed();
      await held.check?.();
    }
    checkScope(req.scope);
    return { kind: 'content-revalidated', datasetId, ownerEpoch, snapshotId: req.snapshotId };
  }
  async function lyrics(req: Extract<MobileContentOwnerRequest, { action: 'local-lyrics' }>): Promise<MobileContentOwnerResult> {
    checkScope(req.scope); reserveSlot();
    const selected = await localTrack(req.selection, req.scope), revision = selected.revision;
    const controller = new AbortController(); controllers.add(controller);
    try {
      const reader = createMobileContentLocalLyrics({ collection, datasetId, assertCurrent: () => checkScope(req.scope),
        ...(options.privateLyrics ? { privateLyrics: options.privateLyrics } : {}) });
      const proof: MobileLocalLyricsSnapshot = await reader.read(req.selection, selected.track, selected.detail, controller.signal);
      checkScope(req.scope); if (libraryRevision() !== revision) return changed();
      controllers.delete(controller); reserveSlot(); const snapshotId = randomUUID();
      const result: MobileContentOwnerResult = freeze({ kind: 'content-lyrics', datasetId, ownerEpoch,
        libraryRevision: revision, lyrics: proof.lyrics, snapshotId });
      const request = { path: `/mobile/v1/ui/tracks/${encodeURIComponent(req.selection.trackId)}/lyrics`, pathParameters: { trackId: req.selection.trackId },
        query: { source: 'local', versionId: req.selection.versionId, contentRevision: req.selection.contentRevision }, body: null } as MobileRequestMap['getExactTrackLyrics'];
      snapshots.set(snapshotId, { domainRevision: null, libraryRevision: revision, check: proof.beforeSend,
        expiresAt: clock() + MOBILE_CONTENT_OWNER_SNAPSHOT_TTL_MS, scope: req.scope,
        operation: 'getExactTrackLyrics', request, result, mutation: null });
      return result;
    } finally { controllers.delete(controller); }
  }
  async function execute(req: MobileContentOwnerRequest): Promise<MobileContentOwnerResult> {
    current();
    if (req.action === 'initialize') return mobileCapabilitySync('owner.content.initialize', () => initialize(req));
    initialized();
    if (req.action === 'context') {
      if (req.serverId !== serverId) return changed();
      return { kind: 'content-context', serverId: serverId!, datasetId, ownerEpoch, libraryRevision: libraryRevision() };
    }
    if (req.action === 'updateScope') return { kind: 'content-scope-updated', datasetId, ownerEpoch, scope: updateScope(req.scope) };
    if (req.action === 'invalidateScope') { invalidate(req); return { kind: 'content-scope-invalidated', datasetId, ownerEpoch, scopeKind: req.kind }; }
    checkScope(req.scope);
    if (req.action === 'lookup-receipt') return lookupReceipt(req);
    if (req.action === 'plan-read') return planRead(req);
    if (req.action === 'local-track') {
      const selected = await localTrack(req.selection, req.scope); checkScope(req.scope);
      return { kind: 'content-track', datasetId, ownerEpoch, libraryRevision: selected.revision, track: selected.track, detail: selected.detail };
    }
    if (req.action === 'local-album') {
      const selected = await localAlbum(req.albumId, req.scope); checkScope(req.scope);
      return { kind: 'content-album', datasetId, ownerEpoch, libraryRevision: selected.revision, album: selected.album };
    }
    if (req.action === 'playlist-manage') {
      const tracks: MobileTrack[] = [];
      if (req.mutation.kind === 'import-smart') {
        const revision = libraryRevision();
        for (const id of req.mutation.trackIds) {
          const itemId = mobileSourceLookupId(id);
          if (!itemId) return invalid();
          const result = await catalogRead({ operation: 'getTrack', offset: 0, limit: 1, q: '', albumId: null, itemId, expectedRevision: revision }, req.scope);
          const track = mobileCatalogResponseSnapshot('track', result.items[0]);
          if (!track.ok || track.value.source !== 'local' || parseMobileTrackId(track.value.id, datasetId)?.trackId !== id
            || collection.localCatalog.trackDetail(id).track.segment || result.libraryRevision !== revision) return changed();
          tracks.push(track.value);
        }
        if (libraryRevision() !== revision) return changed();
      }
      const { loaded } = domain(req.scope);
      const outcome = applyMobilePlaylistManageMutation(loaded.state, req.scope, req.mutation, limits, tracks);
      if (outcome.changed) {
        const commitId = randomUUID();
        const saved = initialized().save({
          expectedRevision: loaded.revision,
          commitId,
          state: outcome.state,
          guard: () => { checkScope(req.scope); },
        });
        if (saved.kind === 'conflict') throw new MobileServiceError(409, 'REVISION_CONFLICT');
      }
      return { kind: 'content-playlist-manage', datasetId, ownerEpoch, scope: req.scope, reply: outcome.reply };
    }
    if (req.action !== 'dispatch') return invalid();
    assertAccount(req); return isMobileContentMutation(req.operation) ? mutate(req) : read(req);
  }
  function failure(error: unknown): MobileContentOwnerResult {
    return { kind: 'content-error', status: error instanceof MobileServiceError ? error.status : 503,
      code: error instanceof MobileServiceError ? error.code : 'BUSY', retryable: false,
      outcome: error instanceof MobileContentPersistenceError ? error.outcome : null,
      commitId: error instanceof MobileContentPersistenceError ? error.commitId : null };
  }
  return {
    dispatch(raw: MobileContentOwnerRequest): Promise<MobileContentOwnerResult> {
      let flight: Promise<MobileContentOwnerResult>;
      const run = async (): Promise<MobileContentOwnerResult> => {
        let req: MobileContentOwnerRequest;
        try {
          req = captureMobileContentOwnerRequest(raw); current();
          let result: MobileContentOwnerResult | undefined;
          if (catalog.refresh && (req.action === 'context' || req.action === 'dispatch' || req.action === 'local-track'
            || req.action === 'local-album' || req.action === 'local-lyrics')) {
            initialized();
            if (req.action === 'context') { if (req.serverId !== serverId) return changed(); }
            else checkScope(req.scope);
            if (req.action === 'dispatch' && isMobileContentMutation(req.operation)) {
              if (req.providerPage) return invalid();
              // 已提交回执优先于新目录/Provider事实；未知提交仍沿原load/resolve确认，不重写。
              const receipt = lookupReceipt({ action: 'lookup-receipt', scope: req.scope, operation: req.operation,
                request: req.request as MobileRequestMap[MobileContentMutationOperation] });
              if (receipt.kind !== 'content-receipt-not-found') result = receipt;
            }
            if (!result) { await catalog.refresh(); current(); if (req.action !== 'context') checkScope(req.scope); }
          }
          result ??= req.action === 'local-lyrics' ? await lyrics(req)
            : req.action === 'revalidate' ? await revalidate(req) : await execute(req);
          if ('scope' in req) checkScope(req.scope);
          current(); if (!isMobileContentOwnerResult(result, req)) return unavailable();
          return result;
        } catch (error) { mobileCapabilityReject('owner.rpc.failure', error); return failure(error); }
      };
      // 目录事实先沿原异步端口取得；apply/save 到 rename/fsync 不 yield，回执重放不读取新目录。
      flight = run(); active.add(flight); void flight.finally(() => active.delete(flight)); return flight;
    },
    async close(): Promise<void> {
      if (closed) { await Promise.all([...active]); return; }
      closed = true; for (const controller of controllers) controller.abort();
      await Promise.all([...active]); scopes.clear(); snapshots.clear(); plans.clear();
      devices.clear(); invalidProviders.clear(); pending = undefined;
      cursor?.close(); key?.fill(0); key = undefined; serverId = undefined; store = undefined; cursor = undefined;
    },
  };
}
