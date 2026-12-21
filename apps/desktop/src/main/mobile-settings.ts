import type { createArtistCatalogService } from './artist-catalog-service.js';
import { withMobileCapabilityContext, observeMobileCapabilityTrace } from '../../../../packages/bridge-core/src/mobile/capability-trace.js';
import type { MobileOwnerLoadTraceProbe } from '../../../../packages/bridge-core/src/mobile/owner-load-trace.js';
import type { MobileRangeWindowProbe } from '../../../../packages/bridge-core/src/mobile/range-window-observer.js';
import { networkInterfaces } from 'node:os';
import { hostname } from 'node:os';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isMobileId, mobileConnectionAddressKind, mobileConnectionPathsSnapshot, mobilePublicConnectionSnapshot,
  type MobilePublicConnectionConfiguration } from '@music-bridge/contracts';
import { createMobileBackend } from './mobile-backend.js';
import { createMobileHttpsServer } from './mobile-https-server.js';
import { isMobilePrivateIPv4, loadOrCreateMobileIdentity, type MobileSecretProtector } from './mobile-tls-identity.js';
import { MobileServiceError, type MobileOwnerPrivateRequest, type MobileOwnerPrivateResult } from '../../../../packages/bridge-core/src/mobile/types.js';
import type { MobileConnectionSettings } from '../shared/mobile-settings.js';
import type { MobileContentCoreRequest, MobileContentCoreResponse } from '../../../../packages/bridge-core/src/mobile/content-rpc.js';
import type { MobileRangeTimingProbe } from './mobile-range-timing.js';
import type { MobilePreparationProbe } from '../../../../packages/bridge-core/src/mobile/capability-trace.js';
import type { MobileContentCancelRecheck } from './mobile-content-port.js';
import { createMobilePairingBootstrap } from '../../../../packages/bridge-core/src/mobile/pairing-bootstrap.js';
import { createMobilePairingBootstrapHttp } from './mobile-pairing-bootstrap-http.js';
import { createMobileConnectionHttpBackend } from './mobile-connection-http.js';
import { createMobileAuxiliaryListener } from './mobile-auxiliary-listener.js';
import type { createMobileBonjourPublisher } from './mobile-bonjour.js';
import type { MobileCollectionPort } from './mobile-collection-backend.js';
import type { MobileRoonRemotePort } from './mobile-roon-remote-backend.js';
import type { MobileDaily35Port } from './mobile-daily35-backend.js';

type PairingBootstrap = ReturnType<typeof createMobilePairingBootstrap>;

const defaultPort = 45391;
type Preference = { schemaVersion: 1; enabled: boolean; host: string; port: number };
function closed(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === fields.length && fields.every(name => { const d = Object.getOwnPropertyDescriptor(value, name); return d?.enumerable === true && Object.hasOwn(d, 'value'); });
}
function hosts(): string[] {
  return [...new Set(['127.0.0.1', ...Object.values(networkInterfaces()).flatMap(entries => (entries ?? []).filter(entry => entry.family === 'IPv4' && isMobilePrivateIPv4(entry.address)).map(entry => entry.address))])].slice(0, 64);
}
function preference(value: unknown): value is Preference {
  return closed(value, ['schemaVersion', 'enabled', 'host', 'port']) && value.schemaVersion === 1 && typeof value.enabled === 'boolean'
    && typeof value.host === 'string' && isMobilePrivateIPv4(value.host) && Number.isSafeInteger(value.port) && Number(value.port) >= 1024 && Number(value.port) <= 65535;
}
const busy = (): never => { throw new Error('移动连接当前未就绪，请刷新设置。'); };

/** 本地明确启停的独立 HTTPS 服务；默认 OFF。原 loopback 服务不变。 */
export function createMobileConnectionSettings(options: {
  directory: string; protector: MobileSecretProtector;
  artistCatalog?: ReturnType<typeof createArtistCatalogService>;
  currentDataset(): Promise<string>;
  requestOwner(request: MobileOwnerPrivateRequest): Promise<MobileOwnerPrivateResult>;
  collectionPort?: MobileCollectionPort;
  roonRemotePort?: MobileRoonRemotePort;
  acousticsPort?: import('./mobile-acoustics-backend.js').MobileAcousticsPort;
  family?: import('./family-directory.js').FamilyDirectory;
  daily35Port?: MobileDaily35Port;
  mousaOne?: {
    store: import('../../../../packages/bridge-core/src/mobile/one-sync-store.js').OneSyncStore;
    port: import('./mobile-one-backend.js').MobileOnePort;
    relayPort?: import('./mobile-one-relay-tapes.js').MobileOneRelayPort;
    physicalArchiveBridge?: import('./mobile-one-recording-bridge.js').MobileOnePhysicalTapeArchiveBridge;
    personalPlaylistProvider?: import('./mobile-one-personal-playlists.js').MobileOnePersonalPlaylistProvider;
    collectionStockProvider?: import('../../../../packages/bridge-core/src/mobile/one-tape-collection-service.js').MobileOneCollectionTapeStockProvider;
    coverArtworkResolver?: import('./mobile-one-covers-recording.js').MobileOneBackendCoverArtworkResolver;
    daily35Provider?: import('./mobile-one-backend.js').MobileOneDaily35Provider;
    onlineSearchProvider?: import('./mobile-one-backend.js').MobileOneOnlineSearchProvider;
    trialAllowlist?: import('../../../../packages/bridge-core/src/mobile/one-trial-allowlist.js').OneTrialAllowlistController;
    enabled?: () => boolean;
    maxConcurrentDownloads?: number;
  };
  requestContentRpc?(request: MobileContentCoreRequest, signal: AbortSignal, recheck?: MobileContentCancelRecheck): Promise<MobileContentCoreResponse>;
  isCoreReady(): boolean;
  resizeArtwork(bytes: Uint8Array, size: 96 | 256 | 512, providerInput?: true): Uint8Array;
  environment: 'development' | 'production';
  /** 只由可信Main诊断构造传入，不写偏好或公开快照。 */
  rangeTimingProbe?: MobileRangeTimingProbe;
  rangeWindowProbe?: MobileRangeWindowProbe;
  preparationProbe?: MobilePreparationProbe;
  ownerLoadTraceProbe?: MobileOwnerLoadTraceProbe;
  /** 可信 Main 提供原生验证码窗口；不经 Renderer 传递短码。 */
  nearbyPairing?: {
    publisher: ReturnType<typeof createMobileBonjourPublisher>;
    show(input: { requestId: string; deviceName: string; code: string; expiresAtMs: number;
      onCancel(requestId: string): void }): Promise<void>;
    dismiss(requestId: string): void;
  };
  /** 测试可控的主接口恢复轮询间隔；生产默认 5000ms（退避至 30000ms）。 */
  recoveryIntervalMs?: number;
  /** 开发隔离试验可选覆盖默认监听端口、显示名称前缀与关闭 mDNS 广播（生产默认保持原行为）。 */
  defaultPort?: number;
  displayNamePrefix?: string;
  disableBonjour?: boolean;
}) {
  if (!path.isAbsolute(options.directory) || options.directory.includes('\0')) throw new Error('移动连接存储位置无效。');
  const initialDefaultPort = options.defaultPort !== undefined
    && Number.isSafeInteger(options.defaultPort) && options.defaultPort >= 1024 && options.defaultPort <= 65535
    ? options.defaultPort
    : defaultPort;
  const displayNamePrefix = options.displayNamePrefix?.trim() || 'Mousa';
  let pref: Preference = { schemaVersion: 1, enabled: false, host: '127.0.0.1', port: initialDefaultPort };
  let state: MobileConnectionSettings['state'] = 'off', epoch = 0, closing = false, queued = 0;
  let serial = Promise.resolve(), closeFlight: Promise<void> | undefined, stopFlight: Promise<void> | undefined;
  let waitingForHost = false, recoveryAttempt = 0;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  const baseRecoveryMs = Math.max(20, options.recoveryIntervalMs ?? 5_000);
  function clearRecovery(): void {
    if (recoveryTimer !== undefined) { clearTimeout(recoveryTimer); recoveryTimer = undefined; }
    recoveryAttempt = 0;
  }
  function scheduleRecovery(): void {
    if (closing || !pref.enabled || active || stopFlight || !waitingForHost || recoveryTimer !== undefined) return;
    const delayMs = Math.min(30_000, baseRecoveryMs * (1 << Math.min(recoveryAttempt, 3)));
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      if (closing || !pref.enabled || active || stopFlight || !waitingForHost) return;
      if (!options.isCoreReady() || !hosts().includes(pref.host)) {
        recoveryAttempt++;
        scheduleRecovery();
        return;
      }
      void exclusive(async () => {
        if (closing || !pref.enabled || active || stopFlight || !waitingForHost) return;
        try { await start(); }
        catch { state = 'failed'; recoveryAttempt++; scheduleRecovery(); }
      }).catch(() => {});
    }, delayMs);
    recoveryTimer.unref();
  }
  let active: { epoch: number; server: ReturnType<typeof createMobileHttpsServer>; service: ReturnType<typeof createMobileBackend>;
    pairing?: PairingBootstrap; connection: NonNullable<MobileConnectionSettings['connection']>;
    connections: Map<string, MobilePublicConnectionConfiguration>; auxiliary: ReturnType<typeof createMobileAuxiliaryListener> } | undefined;
  const file = path.join(options.directory, 'connection.json');
  const paths = (connections: Map<string, MobilePublicConnectionConfiguration>, serverId: string) => mobileConnectionPathsSnapshot({ schemaVersion: 1, serverId,
    paths: [...connections.values()].map(value => ({ kind: mobileConnectionAddressKind(new URL(value.baseURL).hostname), baseURL: value.baseURL,
      certificatePEM: value.certificatePEM, certificateSha256: value.certificateSha256 })) });
  const snapshot = (devices: MobileConnectionSettings['devices'] = []): MobileConnectionSettings => ({ schemaVersion: 1, enabled: pref.enabled, state,
    host: pref.host, port: pref.port, hosts: hosts(), connection: active ? { ...active.connection } : null,
    devices: options.family ? devices.map(d=>d.revoked ? d : {...d,deviceName:options.family!.pairedName(d.deviceId,d.deviceName)}) : devices,
    connectionPaths: active ? paths(active.connections, active.connection.serverId) : null, tailscaleState: active?.auxiliary.state ?? 'off' });
  async function stop(): Promise<void> {
    // 撤销入口后仍保留原关闭任务；失败不能让下一次启停绕过未静止资源。
    if (stopFlight) return stopFlight;
    const old = active; active = undefined; epoch++;
    if (!old) return;
    const context = old.service.getCloseDiagnosticContext();
    const pending = (async () => {
    try {
      try { await options.nearbyPairing?.publisher.stop(); }
      finally { await withMobileCapabilityContext(context, () => observeMobileCapabilityTrace('main.close.https', async () => {
        const results = await Promise.allSettled([old.auxiliary.close(), old.server.close()]);
        const failures = results.filter((value): value is PromiseRejectedResult => value.status === 'rejected').map(value => value.reason as unknown);
        if (failures.length) throw new AggregateError(failures, '移动监听收尾尚未确认。');
      }, 'cleanup')); }
    } finally {
      try {
        try { await old.pairing?.close(); }
        finally { await withMobileCapabilityContext(context, () => observeMobileCapabilityTrace('main.close.service', () => old.service.close(), 'cleanup')); }
      } finally {
        // 只读已存的安全环；不向已退出的 Core 发请求，不改原 finally/拒绝语义。
        try { options.ownerLoadTraceProbe?.publishCapabilities('close'); } catch { /* 诊断不能改变原关闭结果。 */ }
      }
    }
    })();
    stopFlight = pending;
    void pending.finally(() => { if (stopFlight === pending) stopFlight = undefined; }).catch(() => {});
    return pending;
  }
  async function start(): Promise<void> {
    if (closing || !pref.enabled) return busy();
    if (!options.isCoreReady() || !hosts().includes(pref.host)) {
      waitingForHost = true;
      return busy();
    }
    waitingForHost = false;
    clearRecovery();
    const generation = ++epoch; state = 'starting';
    const datasetId = await options.currentDataset();
    if (!isMobileId(datasetId) || generation !== epoch || closing || !options.isCoreReady()) return busy();
    // 证书只需覆盖实际监听地址；其他网卡变化不应使原手机信任失效。证书过期时保留原 serverId/authKey 原子轮换证书。
    const identity = await loadOrCreateMobileIdentity({ directory: path.join(options.directory, 'identity'), secretProtector: options.protector, hosts: [pref.host], rotateOnExpiry: true });
    if (generation !== epoch || closing || !options.isCoreReady()) { identity.authKey.fill(0); return busy(); }
    let starting = true;
    const assertCurrent = () => { if (closing || epoch !== generation || !options.isCoreReady() || !starting && active?.epoch !== generation) throw new MobileServiceError(503, 'BUSY'); };
    const service = createMobileBackend({ serverId: identity.serverId, datasetId, authKey: identity.authKey,
      displayName: `${displayNamePrefix} · ${hostname().replace(/\.local$/iu, '').slice(0, 100)}`, environment: options.environment,
      ...(options.artistCatalog ? { artists: options.artistCatalog.forDataset(datasetId) } : {}),
      requestOwner: options.requestOwner, resizeArtwork: options.resizeArtwork, enablePlayback: true, enableDsd: true,
      privateProviderDiagnostics: options.preparationProbe !== undefined,
      privateCloseDiagnostics: options.ownerLoadTraceProbe !== undefined,
      ...(options.requestContentRpc ? { enableContent: true, requestContentRpc: options.requestContentRpc } : {}),
      ...(options.collectionPort ? { collectionPort: options.collectionPort } : {}),
      ...(options.roonRemotePort ? { roonRemotePort: options.roonRemotePort } : {}),
      ...(options.acousticsPort ? { acousticsPort: options.acousticsPort } : {}),
      ...(options.family ? { family:options.family } : {}),
      ...(options.daily35Port ? { daily35Port: options.daily35Port } : {}),
      ...(options.mousaOne ? { mousaOne: options.mousaOne } : {}),
      assertCurrent });
    const origin = `https://${pref.host}${pref.port === 443 ? '' : `:${pref.port}`}`;
    const pairing: PairingBootstrap | undefined = options.nearbyPairing ? createMobilePairingBootstrap({ auth: service.auth, serverId: identity.serverId,
      origin, certificateSha256: identity.certificateSha256, assertCurrent,
      onRequest: input => options.nearbyPairing!.show({ ...input, onCancel: requestId => pairing!.cancel(requestId) }),
      onEnded: requestId => options.nearbyPairing!.dismiss(requestId) }) : undefined;
    const primary = mobilePublicConnectionSnapshot({ schemaVersion: 1, serverId: identity.serverId, baseURL: origin,
      certificatePEM: identity.certificatePEM, certificateSha256: identity.certificateSha256 });
    const connections = new Map<string, MobilePublicConnectionConfiguration>([[origin, primary]]);
    const connectionHttp = createMobileConnectionHttpBackend({ serverId: identity.serverId, auth: service.auth, assertCurrent,
      publicConnection: value => { const found = connections.get(value); if (!found) throw new MobileServiceError(503, 'BUSY'); return found; },
      connectionPaths: () => paths(connections, identity.serverId) });
    const sharedListenerOptions = {
      ...(options.rangeTimingProbe ? { rangeTimingProbe: options.rangeTimingProbe } : {}),
      ...(options.rangeWindowProbe ? { rangeWindowProbe: options.rangeWindowProbe } : {}),
      ...(options.preparationProbe ? { preparationProbe: options.preparationProbe } : {}),
      ...(options.ownerLoadTraceProbe ? { ownerLoadTraceProbe: options.ownerLoadTraceProbe } : {}),
      ...(service.artistSearchBackend ? { artistSearch: service.artistSearchBackend } : {}),
      ...(pairing ? { pairing: createMobilePairingBootstrapHttp({ coordinator: pairing, serverId: identity.serverId }) } : {}),
      backend: service.backend, ...(service.playbackBackend ? { playback: service.playbackBackend } : {}),
      ...(service.dsdBackend ? { dsd: service.dsdBackend } : {}),
      ...(service.contentBackend ? { content: service.contentBackend } : {}),
      ...(service.playlistManageBackend ? { playlistManage: service.playlistManageBackend } : {}),
      ...(service.collectionBackend ? { collection: service.collectionBackend } : {}),
      ...(service.roonRemoteBackend ? { roonRemote: service.roonRemoteBackend } : {}),
      ...(service.acousticsBackend ? { acoustics: service.acousticsBackend } : {}),
      ...(service.daily35Backend ? { daily35: service.daily35Backend } : {}),
      ...(service.mousaOneBackend ? { mousaOne: service.mousaOneBackend } : {}), connection: connectionHttp };
    const createListener = (input: { host: string; port: number; tls: { key: string; cert: string } }) => createMobileHttpsServer({ ...sharedListenerOptions, ...input });
    const server = createListener({ tls: { key: identity.privateKeyPEM, cert: identity.certificatePEM }, host: pref.host, port: pref.port });
    const auxiliary = createMobileAuxiliaryListener({ primary, directory: path.join(options.directory, 'endpoint-identities'), protector: options.protector,
      addresses: hosts, assertCurrent,
      loadRootIdentity: () => loadOrCreateMobileIdentity({ directory: path.join(options.directory, 'identity'), secretProtector: options.protector, hosts: [pref.host] }),
      createServer: createListener,
      add(connection) {
        assertCurrent(); service.registerPlaybackOrigin(connection.baseURL);
        try { pairing?.addEndpoint({ origin: connection.baseURL, certificateSha256: connection.certificateSha256 }); }
        catch (error) { service.unregisterPlaybackOrigin(connection.baseURL); throw error; }
        connections.set(connection.baseURL, connection);
      },
      remove(connection) {
        connections.delete(connection.baseURL);
        // A complete service stop has already fenced this generation; physical listener cleanup still runs.
        try { assertCurrent(); } catch { return; }
        service.unregisterPlaybackOrigin(connection.baseURL); pairing?.removeEndpoint(connection.baseURL);
      },
    });
    try {
      if (options.family) await service.auth.devices();
      const listening = await server.start();
      if (generation !== epoch || closing || !options.isCoreReady() || listening.baseUrl !== origin || listening.certificateSha256 !== identity.certificateSha256) return busy();
      service.activatePlayback(listening.baseUrl);
      active = { epoch: generation, server, service, ...(pairing ? { pairing } : {}), connection: primary, connections, auxiliary };
      starting = false; state = 'ready';
      await auxiliary.start();
      if (generation !== epoch || closing || !options.isCoreReady()) return busy();
      // 广播失败不关闭原 HTTPS 与既有设备；高级连接入口仍可使用。
      // 当主监听是 Tailscale 而辅助监听已绑定 LAN 地址时，Bonjour mDNS 优先广播局域网地址供同网段手机发现。
      if (options.nearbyPairing && !options.disableBonjour && generation === epoch && !closing) {
        let advertiseHost = pref.host;
        if (mobileConnectionAddressKind(pref.host) === 'tailscale' && auxiliary.connection) {
          try {
            const auxHost = new URL(auxiliary.connection.baseURL).hostname;
            if (mobileConnectionAddressKind(auxHost) === 'lan') advertiseHost = auxHost;
          } catch { /* 沿用主地址 */ }
        }
        try { await options.nearbyPairing.publisher.start({ serverId: identity.serverId, host: advertiseHost, port: pref.port }); }
        catch { /* 发现可单独失败，不改变原鉴权与已有连接。 */ }
      }
    } catch {
      starting = false; if (active?.epoch === generation) active = undefined;
      const cleanup = (async () => {
        const failures: unknown[] = [];
        for (const result of await Promise.allSettled([auxiliary.close(), server.close()])) if (result.status === 'rejected') failures.push(result.reason);
        try { await pairing?.close(); } catch (error) { failures.push(error); }
        try { await service.close(); } catch (error) { failures.push(error); }
        if (failures.length) throw new AggregateError(failures, '移动服务启动收尾尚未确认。');
      })();
      if (!stopFlight) {
        stopFlight = cleanup;
        void cleanup.finally(() => { if (stopFlight === cleanup) stopFlight = undefined; }).catch(() => {});
      }
      await cleanup; if (generation === epoch) state = 'failed'; return busy();
    }
    finally { identity.authKey.fill(0); }
  }
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (queued >= 8) return Promise.reject(new Error('移动连接设置请求过多，请稍后刷新。'));
    queued++;
    const pending = serial.catch(() => {}).then(work);
    serial = pending.then(() => {}, () => {});
    return pending.finally(() => { queued--; });
  }
  async function privateDirectory(create: boolean): Promise<void> {
    if (create) await mkdir(options.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(options.directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) throw new Error('移动连接存储不可用。');
  }
  async function save(value: Preference): Promise<void> {
    await privateDirectory(true);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) throw new Error('移动连接偏好不可用。');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = file + '.' + randomUUID() + '.pending'; let handle: Awaited<ReturnType<typeof open>> | undefined, created = false;
    try {
      handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true; await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); await handle.close(); handle = undefined;
      await rename(temporary, file);
      const directory = await open(options.directory, constants.O_RDONLY | constants.O_NOFOLLOW); try { await directory.sync(); } finally { await directory.close(); }
    } finally { await handle?.close().catch(() => {}); if (created) await unlink(temporary).catch(() => {}); }
  }
  return {
    get: async (): Promise<MobileConnectionSettings> => {
      if (!active && pref.enabled && waitingForHost && !closing && !stopFlight && options.isCoreReady() && hosts().includes(pref.host)) {
        await exclusive(async () => {
          if (closing || !pref.enabled || active || stopFlight || !waitingForHost) return;
          try { await start(); }
          catch { state = 'failed'; scheduleRecovery(); }
        }).catch(() => {});
      }
      const own = active;
      if (!own || state !== 'ready' && state !== 'failed') return snapshot();
      try {
        const devices = await own.service.auth.devices();
        if (active !== own || closing) return snapshot();
        state = 'ready'; return snapshot([...devices]);
      }
      catch { if (active === own) state = 'failed'; return snapshot(); }
    },
    configure(value: unknown): Promise<MobileConnectionSettings> {
      if (!closed(value, ['enabled', 'host', 'port']) || !preference({ schemaVersion: 1, ...value }) || !hosts().includes(String(value.host))) return Promise.reject(new Error('请选择本机私有地址和有效端口。'));
      const intent = { schemaVersion: 1, enabled: value.enabled, host: value.host, port: value.port } as Preference;
      return exclusive(async () => {
        if (closing) return busy(); waitingForHost = false; clearRecovery(); state = 'closing'; await stop();
        try { await save(intent); } catch { state = 'failed'; return busy(); } pref = intent;
        if (!pref.enabled) { state = 'off'; return snapshot(); }
        try { await start(); } catch { state = 'failed'; if (waitingForHost) scheduleRecovery(); }
        const own = active;
        const currentState: string = state;
        if (own && currentState === 'ready' && !closing) {
          try {
            const devices = await own.service.auth.devices();
            if (active === own && !closing) return snapshot([...devices]);
          } catch { if (active === own) state = 'failed'; }
        }
        return snapshot();
      });
    },
    transferDevice(device: unknown, deviceEpoch: unknown, revision: unknown, previous: unknown, member: unknown) {
      return exclusive(async () => {
        const service=active, family=options.family
        if (!family || !service || closing || state!=='ready' || family.current!=='owner') return busy()
        await service.service.auth.devices()
        if (service!==active || closing) return busy()
        const snapshot=family.snapshot()
        const item=snapshot.devices.find(d=>d.id===device && d.epoch===deviceEpoch && d.revision===revision)
        if (!item?.member || item.member!==previous || member===previous || !snapshot.members.some(m=>m.id===member)) return busy()
        // 保持设备配对与音乐库，先等旧的请求和播放资源完全关闭，再更新归属。
        state='closing'
        try {
          await stop()
          if (closing) return busy()
          family.transfer(device,deviceEpoch,revision,previous,member)
        } finally {
          if (!closing && pref.enabled) {
            try { await start() }
            catch { state='failed'; if (waitingForHost) scheduleRecovery(); throw new Error('请刷新设备并核对手机服务状态') }
          } else if (!closing && !pref.enabled) {
            state='off'
          }
        }
      })
    },
    issuePairing: async () => {
      const own = active; if (!own || state !== 'ready' || closing) return busy();
      const permit = await own.service.auth.issuePairing(); if (own !== active || closing) return busy(); return permit;
    },
    revokeDevice: async (deviceId: string): Promise<MobileConnectionSettings> => {
      const own = active; if (!isMobileId(deviceId) || !own || state !== 'ready' || closing) return busy();
      await own.service.auth.revokeDevice(deviceId); if (own !== active || closing) return busy();
      return snapshot([...await own.service.auth.devices()]);
    },
    getDesktopContentContext: () => {
      const own = active;
      if (!own || state !== 'ready' || closing || !own.service.contentPort) return null;
      return { serverId: own.service.serverId, datasetId: own.service.datasetId, contentPort: own.service.contentPort };
    },
    restore(): Promise<void> {
      return exclusive(async () => {
        let handle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          await privateDirectory(false);
          handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
          const info = await handle.stat(); if (!info.isFile() || info.nlink !== 1 || info.size > 4096 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) throw new Error('偏好无效。');
          const bytes = await handle.readFile('utf8'), after = await handle.stat(), named = await lstat(file);
          if (['dev', 'ino', 'size', 'mode', 'nlink', 'mtimeMs', 'ctimeMs'].some(key => info[key as keyof typeof info] !== after[key as keyof typeof after] || info[key as keyof typeof info] !== named[key as keyof typeof named])) throw new Error('偏好读取中变化。');
          const value: unknown = JSON.parse(bytes); if (!preference(value)) throw new Error('偏好无效。'); pref = value;
        } catch { pref = { schemaVersion: 1, enabled: false, host: '127.0.0.1', port: initialDefaultPort }; }
        finally { await handle?.close().catch(() => {}); }
        if (pref.enabled) { try { await start(); } catch { state = 'failed'; if (waitingForHost) scheduleRecovery(); } }
      });
    },
    suspend(): void {
      // 同步封住旧请求；随后关闭自有 listener/Auth。只恢复原明确信任偏好。
      waitingForHost = false; clearRecovery();
      epoch++; state = pref.enabled ? 'failed' : 'off'; void exclusive(stop).catch(() => {});
    },
    resume(): void { if (pref.enabled && !closing) void exclusive(async () => { await stop(); try { await start(); } catch { state = 'failed'; if (waitingForHost) scheduleRecovery(); } }).catch(() => {}); },
    close(): Promise<void> {
      if (closeFlight) return closeFlight;
      closing = true; waitingForHost = false; clearRecovery(); epoch++; state = 'closing';
      // 关闭不占普通请求额度，必须等待已接纳的设置操作并回收同一组资源。
      closeFlight = serial.catch(() => {}).then(async () => { await stop(); state = 'off'; });
      return closeFlight;
    },
  };
}

/** 完整 sender/主框架与闭集参数先于任何许可或网络副作用。配对许可不经诊断包装。 */
export function installMobileConnectionHandlers<Event>(options: {
  handle(channel: string, listener: (event: Event, ...args: unknown[]) => unknown): void;
  requireTrusted(event: Event): void;
  settings: ReturnType<typeof createMobileConnectionSettings>;
}) {
  const reject = (): never => { throw new Error('移动连接请求无效。'); };
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch { throw new Error('移动连接操作未完成，请刷新设置查看状态。'); }
  };
  options.handle('mobile:settings', (event, ...args) => { options.requireTrusted(event); if (args.length) return reject(); return safe(() => options.settings.get()); });
  options.handle('mobile:configure', (event, ...args) => { options.requireTrusted(event); if (args.length !== 1) return reject(); return safe(() => options.settings.configure(args[0])); });
  options.handle('mobile:pairing', (event, ...args) => { options.requireTrusted(event); if (args.length) return reject(); return safe(() => options.settings.issuePairing()); });
  options.handle('mobile:revoke-device', (event, ...args) => { options.requireTrusted(event); if (args.length !== 1 || !isMobileId(args[0])) return reject(); return safe(() => options.settings.revokeDevice(args[0] as string)); });
}
