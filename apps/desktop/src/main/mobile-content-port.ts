import { captureMobileDirectoryQuery, type MobileDirectoryQuery } from '../../../../packages/bridge-core/src/mobile/directory-rpc.js';
import { observeMobileOwnerLoadTrace } from '../../../../packages/bridge-core/src/mobile/owner-load-trace.js';
import { mobileRangeWindowRpc } from '../../../../packages/bridge-core/src/mobile/range-window-observer.js';
import { createHmac, hkdfSync, randomUUID } from 'node:crypto';
import { mobileCanonicalJson, mobileCatalogRequestSnapshot, type MobileSearchQuery } from '@music-bridge/contracts';
import { captureMobileCapabilityContext, createMobileCapabilityContext, withMobileCapabilityContext, mobileCapabilityAsync, mobileCapabilitySync, mobileCapabilityReject, mobileCapabilityCache, mobileCapabilityRequestSha, closeMobileCapabilityContext, observeMobileCapabilityTrace, mobileContentDiagnosticSync, type MobileCapabilityContext, type MobileCapabilityStage } from '../../../../packages/bridge-core/src/mobile/capability-trace.js';
import { captureMobileContentReply } from '../../../../packages/bridge-core/src/mobile/content-protocol.js';
import { captureMobileContentScope, type MobileContentOperation, type MobileContentPort, type MobileContentScope } from '../../../../packages/bridge-core/src/mobile/content-types.js';
import { sameMobileContentScope } from '../../../../packages/bridge-core/src/mobile/content-service.js';
import {
  captureMobileContentCoreRequest, captureMobileContentCoreResponse, captureMobileContentMainPrincipal,
  mobileContentPrincipalFields, mobileContentRpcFailure, throwMobileContentRpcFailure, canRetryMobileContentInitialization, MOBILE_CONTENT_RPC_BOUNDS,
  type MobileContentCoreRequest, type MobileContentCoreResponse, type MobileContentCoreFailure, type MobileContentMainPrincipal,
} from '../../../../packages/bridge-core/src/mobile/content-rpc.js';
import type { MobileOwnerSourceRequest, MobileOwnerSourceResult } from '../../../../packages/bridge-core/src/mobile/source-protocol.js';
import { MobileAuthPersistenceError, MobileServiceError, type MobilePrincipal } from '../../../../packages/bridge-core/src/mobile/types.js';

/** 仅可信Main传输使用，不进入Core线协议或公开HTTP。 */
export interface MobileContentCancelRecheck {
  readonly previousCancelId: string;
}
export interface MainMobileContentPortOptions {
  serverId: string;
  datasetId: string;
  /** 由组合根的原 authKey 分域派生；只复制到此 Main 内存。 */
  key: Uint8Array;
  privateProviderDiagnostics?: boolean;
  /** 只补原失败请求的私有关闭旁注，不参与关闭准入。 */
  privateCloseDiagnostics?: boolean;
  requestRpc(request: MobileContentCoreRequest, signal: AbortSignal, recheck?: MobileContentCancelRecheck): Promise<MobileContentCoreResponse>;
  assertCurrent(): void;
  requestMs?: number;
  closeMs?: number;
}
type Success = Exclude<MobileContentCoreResponse, MobileContentCoreFailure>;
type ScopedRequest = Extract<MobileContentCoreRequest, { action: 'dispatch' | 'source' | 'revalidate' }>;
const busy = () => new MobileServiceError(503, 'BUSY');
function success(response: MobileContentCoreResponse): Success {
  if ('kind' in response && response.kind === 'error') throwMobileContentRpcFailure(response);
  return response as Success;
}
function bound(input: number | undefined, maximum: number): number {
  const value = input ?? maximum;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new MobileServiceError(400, 'INVALID_REQUEST');
  return value;
}

/** 同一可信 Core 通道；只重建本地 beforeSend，不把回调或认证 token 跨线程复制。 */
export function createMainMobileContentPort(options: MainMobileContentPortOptions) {
  const requestMs = bound(options.requestMs, MOBILE_CONTENT_RPC_BOUNDS.requestMs), closeMs = bound(options.closeMs, MOBILE_CONTENT_RPC_BOUNDS.closeMs);
  const init = captureMobileContentCoreRequest({ type: 'mobile-content-core-request', id: randomUUID(), action: 'initialize',
    serverId: options.serverId, datasetId: options.datasetId, key: options.key,
    ...(options.privateProviderDiagnostics ? { privateProviderDiagnostics: true as const } : {}) });
  if (init.action !== 'initialize') throw new MobileServiceError(400, 'INVALID_REQUEST');
  const key = init.key, privateProviderDiagnostics = init.privateProviderDiagnostics;
  const providerIdentityKey = new Uint8Array(hkdfSync('sha256', key, Buffer.alloc(0), 'MusicBridge:MBM004:PROVIDER_IDENTITY:1', 32));
  const neteaseNamespace = createHmac('sha256', Buffer.from(providerIdentityKey))
    .update('MusicBridge:MBM004:NETEASE_NAMESPACE:1\0')
    .update(mobileCanonicalJson([options.serverId, options.datasetId]))
    .digest('hex')
    .slice(0, 16);
  providerIdentityKey.fill(0);
  const active = new Map<string, { request: MobileContentCoreRequest; controller: AbortController; flight: Promise<Success> }>();
  const MAX_ARTWORK_INFLIGHT = 6, MAX_ARTWORK_QUEUE = 64;
  let artworkInflight = 0;
  const artworkWaiters: { wake(): void; reject(error: Error): void }[] = [];
  function acquireArtworkSlot(signal: AbortSignal): Promise<() => void> {
    if (closing || signal.aborted) return Promise.reject(busy());
    const release = () => {
      artworkInflight = Math.max(0, artworkInflight - 1);
      while (artworkInflight < MAX_ARTWORK_INFLIGHT && artworkWaiters.length > 0) {
        const next = artworkWaiters.shift()!;
        next.wake();
      }
    };
    if (artworkInflight < MAX_ARTWORK_INFLIGHT) {
      artworkInflight++;
      let released = false;
      return Promise.resolve(() => { if (!released) { released = true; release(); } });
    }
    if (artworkWaiters.length >= MAX_ARTWORK_QUEUE) return Promise.reject(busy());
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const cleanupWaiter = () => { signal.removeEventListener('abort', onAbort); };
      const waiter = {
        wake() {
          if (settled) return;
          settled = true; cleanupWaiter();
          if (closing || signal.aborted) { reject(busy()); return; }
          artworkInflight++;
          let released = false;
          resolve(() => { if (!released) { released = true; release(); } });
        },
        reject(error: Error) {
          if (settled) return;
          settled = true; cleanupWaiter();
          reject(error);
        },
      };
      const onAbort = () => {
        const index = artworkWaiters.indexOf(waiter);
        if (index >= 0) artworkWaiters.splice(index, 1);
        waiter.reject(busy());
      };
      artworkWaiters.push(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }
  type CleanupEntry = {
    request: MobileContentCoreRequest;
    snapshotId: string | null;
    cancelId: string;
    task: Promise<void>;
    closeRecheck?: Promise<void>;
  };
  const cleanup = new Map<string, CleanupEntry>(), held = new Map<string, { cancel(): Promise<void>; unlink(): void }>();
  const knownEpochs = new Map<string, Set<number>>();
  const revokedEpochs = new Map<string, number>();
  let closing = false, closeFlight: Promise<void> | undefined, initialization: Promise<void> | undefined;
  let closeDeadlineAt: number | undefined;
  let closeDiagnosticContext: MobileCapabilityContext | undefined;
  let initializationState: 'pending' | 'fulfilled' | 'rejected' = 'pending', initializationSha: string | null = null;
  const current = () => { if (closing) throw busy(); options.assertCurrent(); };
  const assertCloseDeadline = () => {
    if (closeDeadlineAt !== undefined && performance.now() >= closeDeadlineAt) throw new MobileAuthPersistenceError('unknown');
  };
  const base = () => ({ type: 'mobile-content-core-request' as const, id: randomUUID() });
  function remember(principal: Readonly<MobileContentMainPrincipal>): void {
    if (principal.serverId !== options.serverId || principal.datasetId !== options.datasetId) throw new MobileServiceError(409, 'SOURCE_CHANGED');
    if (principal.deviceEpoch <= (revokedEpochs.get(principal.deviceId) ?? 0)) throw new MobileServiceError(401, 'UNAUTHORIZED');
    const epochs = knownEpochs.get(principal.deviceId) ?? new Set<number>();
    if (!knownEpochs.has(principal.deviceId) && knownEpochs.size >= 32 || !epochs.has(principal.deviceEpoch) && epochs.size >= 32) throw busy();
    epochs.add(principal.deviceEpoch); knownEpochs.set(principal.deviceId, epochs);
  }
  function cancellation(request: MobileContentCoreRequest, snapshotId: string | null, recheck?: MobileContentCancelRecheck): { id: string; task: Promise<void> } {
    const scope = 'scope' in request ? request.scope : null;
    const packet: MobileContentCoreRequest = { ...base(), action: 'cancel', requestId: request.id, snapshotId, scope };
    const task = observeMobileOwnerLoadTrace('main', 'cleanup', () => exchange(packet, new AbortController().signal, true, recheck).then(result => {
      mobileCapabilitySync('content.rpc.cancel', () => {
        if (result.action !== 'cancel' || result.kind !== 'cancelled') throw new MobileAuthPersistenceError('unknown');
      }, 'cleanup');
    }), 'cleanup');
    return { id: packet.id, task };
  }
  function cancelOriginal(request: MobileContentCoreRequest, snapshotId: string | null = null): Promise<void> {
    if (request.action === 'initialize' || request.action === 'invalidate-device' || request.action === 'cancel') return Promise.resolve();
    const cleanupId = request.id + ':' + (snapshotId ?? 'pending');
    const previous = cleanup.get(cleanupId); if (previous) return previous.task;
    const { id: cancelId, task } = cancellation(request, snapshotId), entry: CleanupEntry = { request, snapshotId, cancelId, task };
    cleanup.set(cleanupId, entry);
    // 原失败任务保持原拒绝结果，只有同目标的真实 quiet ACK 才能移除条目。
    void task.then(() => { if (cleanup.get(cleanupId) === entry) cleanup.delete(cleanupId); }, () => {});
    return task;
  }
  async function closeCleanup(): Promise<void> {
    const entries = [...cleanup.entries()];
    const outcomes = await Promise.allSettled(entries.map(([, entry]) => entry.task));
    for (let index = 0; index < entries.length; index++) {
      const [id, entry] = entries[index]!;
      if (outcomes[index]!.status === 'fulfilled' || cleanup.get(id) !== entry) continue;
      assertCloseDeadline();
      // 只在唯一 closeFlight 中复核一次原取消目标；不重放 scope、dispatch 或来源业务。
      // Core 的 cancel 会等待原 flight/校验真实静止。未知回应本身不能替代该 ACK。
      entry.closeRecheck ??= cancellation(entry.request, entry.snapshotId, { previousCancelId: entry.cancelId }).task;
      await entry.closeRecheck;
      assertCloseDeadline();
      if (cleanup.get(id) === entry) cleanup.delete(id);
    }
  }
  async function exchange(input: MobileContentCoreRequest, parentSignal: AbortSignal, isCleanup = false, recheck?: MobileContentCancelRecheck): Promise<Success> {
    if (!isCleanup) current();
    const request = captureMobileContentCoreRequest(input);
    const parentContext = captureMobileCapabilityContext();
    const stage: MobileCapabilityStage = request.action === 'initialize' ? 'content.rpc.initialize' : request.action === 'scope' ? 'content.rpc.scope'
      : request.action === 'cancel' ? 'content.rpc.cancel'
        : options.privateProviderDiagnostics === true ? request.action === 'dispatch' ? 'content.rpc.dispatch'
          : request.action === 'revalidate' ? 'content.rpc.revalidate' : request.action === 'artwork' ? 'content.rpc.artwork'
            : request.action === 'source' ? 'content.rpc.source' : request.action === 'track' ? `content.rpc.track.${request.operation}`
              : 'content.rpc.other' : 'content.rpc.other';
    const role = isCleanup ? 'cleanup' : 'business';
    const admission = isCleanup ? MOBILE_CONTENT_RPC_BOUNDS.inflight : MOBILE_CONTENT_RPC_BOUNDS.inflight - 1;
    if (!(parentSignal instanceof AbortSignal) || parentSignal.aborted || active.size >= admission) {
      if (request.action === 'initialize') request.key.fill(0);
      const error = busy();
      const context = parentContext ? createMobileCapabilityContext(request.id, 'main', 'content', parentContext.requestSha256, parentSignal, parentContext.sink) : undefined;
      withMobileCapabilityContext(context, () => mobileCapabilityReject(stage, error, role)); closeMobileCapabilityContext(context);
      throw error;
    }
    const rangeRpc = mobileRangeWindowRpc(request.id, request.action === 'source' ? request.request.operation : request.action, role);
    const controller = new AbortController();
    const context = parentContext ? createMobileCapabilityContext(request.id, 'main', 'content', parentContext.requestSha256, controller.signal, parentContext.sink) : undefined;
    const cancel = () => controller.abort(new MobileAuthPersistenceError('unknown'));
    parentSignal.addEventListener('abort', cancel, { once: true }); if (parentSignal.aborted) cancel();
    const timer = setTimeout(cancel, requestMs);
    let reject!: (error: unknown) => void;
    const aborted = new Promise<never>((_, fail) => { reject = fail; });
    const onAbort = () => {
      const error = new MobileServiceError(503, 'BUSY');
      Object.defineProperty(error, 'outcome', { value: 'unknown', enumerable: true });
      withMobileCapabilityContext(context, () => mobileCapabilityReject(stage, error, role));
      reject(error);
      if (!isCleanup) void withMobileCapabilityContext(parentContext, () => cancelOriginal(request)).catch(() => {});
    };
    controller.signal.addEventListener('abort', onAbort, { once: true }); if (controller.signal.aborted) onAbort();
    const flight = Promise.resolve().then(() => withMobileCapabilityContext(context, () => mobileCapabilityAsync(stage, async () => {
      try {
        const response = captureMobileContentCoreResponse(await options.requestRpc(request, controller.signal, recheck), request);
        if (controller.signal.aborted || closing && !isCleanup) {
          if (response.action === 'dispatch' && 'kind' in response && response.kind === 'snapshot') {
            void withMobileCapabilityContext(parentContext, () => cancelOriginal(request, response.snapshotId)).catch(() => {});
          }
          throw new MobileAuthPersistenceError('unknown');
        }
        return success(response);
      } catch (error) {
        mobileCapabilityReject(stage, error, role);
        const failure = mobileContentRpcFailure(request, error instanceof MobileServiceError || error instanceof MobileAuthPersistenceError
          ? error : new MobileAuthPersistenceError('unknown'));
        if (failure.outcome === 'unknown' && !isCleanup) void withMobileCapabilityContext(parentContext, () => cancelOriginal(request)).catch(() => {});
        throwMobileContentRpcFailure(failure);
      }
    }, role)));
    void flight.then(() => rangeRpc?.settle(request.id), error => rangeRpc?.settle(request.id, true, error));
    active.set(request.id, { request, controller, flight });
    const quiet = () => {
      active.delete(request.id); clearTimeout(timer); parentSignal.removeEventListener('abort', cancel);
      controller.signal.removeEventListener('abort', onAbort); if (request.action === 'initialize') request.key.fill(0);
      closeMobileCapabilityContext(context);
    };
    void flight.then(quiet, quiet);
    return Promise.race([flight, aborted]);
  }
  async function initialize(signal: AbortSignal): Promise<void> {
    current(); signal.throwIfAborted();
    if (!initialization) {
      const request: MobileContentCoreRequest = { ...base(), action: 'initialize', serverId: options.serverId, datasetId: options.datasetId, key,
        ...(privateProviderDiagnostics ? { privateProviderDiagnostics: true as const } : {}) };
      const context = captureMobileCapabilityContext();
      initializationSha = mobileCapabilityRequestSha('content', request.id);
      mobileCapabilityCache('content.initialize.cache', 'new-pending', initializationSha);
      initializationState = 'pending';
      const flight = exchange(request, new AbortController().signal).then(result => {
        if (result.action !== 'initialize' || result.ok !== true) throw new MobileAuthPersistenceError('unknown');
      });
      initialization = flight;
      // 同批等待者共享原结果；暂态失败只允许之后到达的请求重新启动一次初始化。
      void flight.then(() => {
        initializationState = 'fulfilled';
        withMobileCapabilityContext(context, () => mobileCapabilityCache('content.initialize.cache', 'fulfilled', initializationSha));
      }, error => {
        initializationState = 'rejected';
        withMobileCapabilityContext(context, () => mobileCapabilityCache('content.initialize.cache', 'rejected', initializationSha));
        if (initialization === flight && canRetryMobileContentInitialization(error)) initialization = undefined;
      });
    } else mobileCapabilityCache('content.initialize.cache', initializationState === 'pending' ? 'reuse-pending'
      : initializationState === 'fulfilled' ? 'reuse-fulfilled' : 'reuse-rejected', initializationSha);
    const flight = initialization;
    await observeMobileOwnerLoadTrace('main', 'main.content.initialize', () => mobileCapabilityAsync('content.initialize.wait', () => flight)); current(); signal.throwIfAborted();
  }
  async function scopeForIdentity(input: Readonly<MobileContentMainPrincipal>, signal: AbortSignal) {
    const principal = captureMobileContentMainPrincipal(input); remember(principal);
    const diagnostic = options.privateCloseDiagnostics === true ? captureMobileCapabilityContext() : undefined;
    try {
      await initialize(signal);
      const result = await observeMobileOwnerLoadTrace('main', 'main.content.scope', () => exchange({ ...base(), action: 'scope', principal }, signal));
      if (result.action !== 'scope' || result.kind !== 'scope') throw new MobileAuthPersistenceError('unknown');
      return { scope: result.scope, neteasePlayback: result.neteasePlayback };
    } catch (error) {
      // 仅记住原首错的诊断关联；不缓存授权，也不改变原异常或取消。
      closeDiagnosticContext ??= diagnostic; throw error;
    }
  }
  async function albumCatalog(principal: MobilePrincipal, operation: 'getAlbum' | 'listTracks', albumId: string,
    query: Readonly<MobileSearchQuery> | null, signal: AbortSignal) {
    const identity = mobileContentPrincipalFields(principal), selected = await scopeForIdentity(identity, signal), scope = selected.scope;
    if (scope.providerEpoch === null) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
    const result = await exchange({ ...base(), action: 'album-catalog', operation, mode: 'read', scope,
      albumId, query, expectedFingerprint: null, expectedRevision: null }, signal);
    if (result.action !== 'album-catalog' || result.kind !== 'album-catalog' || result.operation !== operation) throw new MobileAuthPersistenceError('unknown');
    const expectedRevision = result.operation === 'listTracks' ? result.body.libraryRevision : null;
    return { result, beforeSend: async () => {
      current(); signal.throwIfAborted();
      const latest = await scopeForIdentity(identity, signal);
      if (!sameMobileContentScope(scope, latest.scope)) throw new MobileServiceError(409, 'SOURCE_CHANGED');
      const checked = await exchange({ ...base(), action: 'album-catalog', operation, mode: 'revalidate', scope,
        albumId, query, expectedFingerprint: result.fingerprint, expectedRevision }, signal);
      if (checked.action !== 'album-catalog' || checked.kind !== 'album-catalog-validated') throw new MobileAuthPersistenceError('unknown');
      current(); signal.throwIfAborted();
    } };
  }
  const content: MobileContentPort = {
    async dispatch<O extends MobileContentOperation>(input: import('../../../../packages/bridge-core/src/mobile/content-types.js').MobileContentServiceInput<O>) {
      const scope = captureMobileContentScope(input.scope); await initialize(input.signal);
      const request: ScopedRequest = { ...base(), action: 'dispatch', operation: input.operation, scope, request: input.request };
      const result = await exchange(request, input.signal);
      if (result.action !== 'dispatch' || result.kind !== 'snapshot' || result.operation !== input.operation) throw new MobileAuthPersistenceError('unknown');
      const captured = captureMobileContentReply(input.operation, input.request, scope, result.reply, result.context);
      let validation: Promise<void> | undefined;
      const dispose = () => { clearTimeout(timer); input.signal.removeEventListener('abort', onAbort); held.delete(result.snapshotId); };
      const cancel = () => {
        dispose(); return cancelOriginal(request, result.snapshotId);
      };
      const onAbort = () => { void cancel().catch(() => {}); };
      const timer = setTimeout(onAbort, requestMs);
      input.signal.addEventListener('abort', onAbort, { once: true });
      held.set(result.snapshotId, { cancel, unlink: dispose });
      if (input.signal.aborted) onAbort();
      return Object.freeze({ operation: input.operation, scope, ...captured,
        beforeSend: () => {
          if (!validation) validation = (async () => {
            current(); input.signal.throwIfAborted();
            const ack = await exchange({ ...base(), action: 'revalidate', snapshotId: result.snapshotId, scope }, input.signal);
            if (ack.action !== 'revalidate' || ack.kind !== 'validated') throw new MobileAuthPersistenceError('unknown');
          })().finally(dispose);
          return validation;
        } });
    },
  };
  return {
    content,
    neteaseTrackId(rawSongId: string): string {
      const trimmed = rawSongId.trim();
      const candidate = trimmed.startsWith('nt:') ? (trimmed.split(':').pop() ?? '') : trimmed;
      if (!/^[1-9][0-9]{0,31}$/u.test(candidate)) throw new MobileServiceError(400, 'INVALID_REQUEST');
      return `nt:${neteaseNamespace}:${candidate}`;
    },
    async directory(principal: MobilePrincipal, query: MobileDirectoryQuery, signal: AbortSignal) {
      const identity = mobileContentPrincipalFields(principal), { scope } = await scopeForIdentity(identity, signal);
      if (scope.providerEpoch === null) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
      const result = await exchange({ ...base(), action: 'directory', scope, query: captureMobileDirectoryQuery(query) }, signal);
      if (result.action !== 'directory' || result.kind !== 'directory') throw new MobileAuthPersistenceError('unknown');
      return { page: result.page, beforeSend: async () => {
        current(); signal.throwIfAborted();
        const latest = await scopeForIdentity(identity, signal);
        if (!sameMobileContentScope(scope, latest.scope)) throw new MobileServiceError(409, 'SOURCE_CHANGED');
      } };
    },
    async album(principal: MobilePrincipal, albumId: string, signal: AbortSignal) {
      const selected = await albumCatalog(principal, 'getAlbum', albumId, null, signal);
      if (selected.result.operation !== 'getAlbum') throw new MobileAuthPersistenceError('unknown');
      return { album: selected.result.body, beforeSend: selected.beforeSend };
    },
    async albumTracks(principal: MobilePrincipal, query: MobileSearchQuery, signal: AbortSignal) {
      const captured = mobileCatalogRequestSnapshot('search', query);
      if (!captured.ok || captured.value.source !== 'netease' || typeof captured.value.albumId !== 'string'
        || !captured.value.albumId.startsWith('na:')) throw new MobileServiceError(400, 'INVALID_REQUEST');
      const selected = await albumCatalog(principal, 'listTracks', captured.value.albumId, captured.value, signal);
      if (selected.result.operation !== 'listTracks') throw new MobileAuthPersistenceError('unknown');
      return { page: selected.result.body, beforeSend: selected.beforeSend };
    },
    async track(principal: MobilePrincipal, trackId: string, signal: AbortSignal) {
      const identity = mobileContentPrincipalFields(principal), selected = await scopeForIdentity(identity, signal), scope = selected.scope;
      if (scope.providerEpoch === null) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
      const result = await exchange({ ...base(), action:'track', operation:'read', scope, trackId, expectedSelection:null, expectedFingerprint:null }, signal);
      if (result.action !== 'track' || result.kind !== 'track') throw new MobileAuthPersistenceError('unknown');
      const expectedSelection = {trackId:result.track.id,source:'netease' as const,versionId:result.track.versionId,contentRevision:result.track.contentRevision};
      return { track:result.track, beforeSend:async()=>{
        current(); signal.throwIfAborted(); const latest = await scopeForIdentity(identity, signal);
        mobileContentDiagnosticSync('main.track.revalidate.scope', () => {
          if (!sameMobileContentScope(scope, latest.scope)) throw new MobileServiceError(409,'SOURCE_CHANGED');
        });
        const checked = await exchange({ ...base(), action:'track', operation:'revalidate', scope, trackId,
          expectedSelection, expectedFingerprint:result.fingerprint }, signal);
        if (checked.action !== 'track' || checked.kind !== 'track-validated') throw new MobileAuthPersistenceError('unknown');
        current(); signal.throwIfAborted();
      } };
    },
    async artwork(principal: MobilePrincipal, artworkId: string, signal: AbortSignal) {
      const releaseSlot = await acquireArtworkSlot(signal);
      let result: Success, scope: Readonly<MobileContentScope>, identity: Readonly<MobileContentMainPrincipal>;
      try {
        identity = mobileContentPrincipalFields(principal);
        const selected = await scopeForIdentity(identity, signal);
        scope = selected.scope;
        if (scope.providerEpoch === null) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
        result = await exchange({ ...base(), action: 'artwork', operation: 'read', scope, artworkId, expectedRevision: null }, signal);
      } finally { releaseSlot(); }
      if (result.action !== 'artwork' || result.kind !== 'artwork') throw new MobileAuthPersistenceError('unknown');
      return { bytes: result.bytes, contentType: result.contentType, revision: result.revision, beforeSend: async () => {
        const releaseValidate = await acquireArtworkSlot(signal);
        try {
          current(); signal.throwIfAborted();
          const latest = await scopeForIdentity(identity, signal);
          if (!sameMobileContentScope(scope, latest.scope)) throw new MobileServiceError(409, 'SOURCE_CHANGED');
          const checked = await exchange({ ...base(), action: 'artwork', operation: 'revalidate', scope,
            artworkId, expectedRevision: result.revision }, signal);
          if (checked.action !== 'artwork' || checked.kind !== 'artwork-validated') throw new MobileAuthPersistenceError('unknown');
          current(); signal.throwIfAborted();
        } finally { releaseValidate(); }
      } };
    },
    async resolveScope(principal: MobilePrincipal, signal: AbortSignal): Promise<Readonly<MobileContentScope>> {
      return (await scopeForIdentity(mobileContentPrincipalFields(principal), signal)).scope;
    },
    async playlistManage(
      principal: MobilePrincipal,
      mutation: import('../../../../packages/bridge-core/src/mobile/content-state.js').MobilePlaylistManageInput,
      signal: AbortSignal,
    ): Promise<import('../../../../packages/bridge-core/src/mobile/content-state.js').MobilePlaylistManageReply> {
      const identity = mobileContentPrincipalFields(principal);
      const selected = await scopeForIdentity(identity, signal);
      const scope = selected.scope;
      const response = await exchange({ ...base(), action: 'playlist-manage', scope, mutation }, signal);
      if (response.action !== 'playlist-manage' || response.kind !== 'playlist-manage') {
        throw new MobileAuthPersistenceError('unknown');
      }
      current(); signal.throwIfAborted();
      return response.reply;
    },
    scopeForIdentity,
    async assertScope(scope: Readonly<MobileContentScope>): Promise<void> {
      const latest = await scopeForIdentity(captureMobileContentMainPrincipal({ serverId: scope.serverId, datasetId: scope.datasetId,
        deviceId: scope.deviceId, deviceEpoch: scope.deviceEpoch, accessGeneration: scope.accessGeneration }), new AbortController().signal);
      if (!sameMobileContentScope(scope, latest.scope)) throw new MobileServiceError(409, 'SOURCE_CHANGED');
    },
    async neteasePlaybackQualified(principal: MobilePrincipal, signal: AbortSignal): Promise<boolean> {
      return (await scopeForIdentity(mobileContentPrincipalFields(principal), signal)).neteasePlayback;
    },
    async source(scope: Readonly<MobileContentScope>, request: MobileOwnerSourceRequest, signal: AbortSignal): Promise<{
      source: 'local' | 'netease'; result: MobileOwnerSourceResult;
    }> {
      const captured = captureMobileContentScope(scope);
      const isCleanup = request.operation === 'release' || request.operation === 'close-read';
      if (!isCleanup) await initialize(signal);
      const result = await exchange({ ...base(), action: 'source', scope: captured, request }, signal, isCleanup);
      if (result.action !== 'source' || result.kind !== 'source') throw new MobileAuthPersistenceError('unknown');
      return { source: result.source, result: result.result };
    },
    async invalidateDevice(deviceId: string): Promise<void> {
      const epochs = knownEpochs.get(deviceId);
      if (!epochs?.size) return;
      revokedEpochs.set(deviceId, Math.max(revokedEpochs.get(deviceId) ?? 0, ...epochs));
      const signal = new AbortController().signal; await initialize(signal);
      for (const deviceEpoch of [...epochs]) {
        const ack = await exchange({ ...base(), action: 'invalidate-device', serverId: options.serverId,
          datasetId: options.datasetId, deviceId, deviceEpoch }, signal, true);
        if (ack.action !== 'invalidate-device' || ack.ok !== true) throw new MobileAuthPersistenceError('unknown');
        epochs.delete(deviceEpoch);
      }
      if (!epochs.size) knownEpochs.delete(deviceId);
    },
    getCloseDiagnosticContext: () => closeDiagnosticContext,
    close(): Promise<void> {
      if (closeFlight) return closeFlight;
      closing = true; closeDeadlineAt = performance.now() + closeMs; key.fill(0);
      for (const waiter of artworkWaiters.splice(0)) waiter.reject(busy());
      for (const snapshot of held.values()) void snapshot.cancel().catch(() => {});
      for (const pending of active.values()) if (pending.request.action !== 'cancel' && pending.request.action !== 'invalidate-device') pending.controller.abort(busy());
      const quiet = (async () => {
        while (active.size) await observeMobileCapabilityTrace('main.close.content.active', () => Promise.allSettled([...active.values()].map(entry => entry.flight)), 'cleanup');
        await observeMobileCapabilityTrace('main.close.content.cleanup', closeCleanup, 'cleanup');
        knownEpochs.clear(); revokedEpochs.clear();
      })();
      closeFlight = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new MobileAuthPersistenceError('unknown');
          // 原期限只报告失败，旁注不结算原工作，也不授 quiet。
          mobileCapabilityReject('main.close.content.deadline', error, 'cleanup'); reject(error);
        }, closeMs);
        void quiet.then(() => {
          clearTimeout(timer);
          try { assertCloseDeadline(); resolve(); }
          catch (error) { mobileCapabilityReject('main.close.content.deadline', error, 'cleanup'); reject(error); }
        }, error => { clearTimeout(timer); reject(error); });
      });
      return closeFlight;
    },
  };
}
