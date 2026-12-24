import { isMobileArtistSearchRequestTarget, type MobileArtistSearchBackend } from './mobile-artist-search-backend.js';
import { isMobilePlaylistManageRequest, type MobilePlaylistManageBackend } from './mobile-playlist-manage-backend.js';
import { isMobileCollectionRequest, type MobileCollectionBackend } from './mobile-collection-backend.js';
import { isMobileRoonRemoteRequest, type MobileRoonRemoteBackend } from './mobile-roon-remote-backend.js'
import { isMobileAcousticsRequest, type MobileAcousticsBackend } from './mobile-acoustics-backend.js'
import { isMobileDaily35Request, type MobileDaily35Backend } from './mobile-daily35-backend.js';
import { isMobileOneRequest, mobileOneRequestBodyMaxBytes, type MobileOneBackend } from './mobile-one-backend.js';
import type { MobilePairingBootstrapHttpBackend } from './mobile-pairing-bootstrap-http.js';
import { isMobileConnectionHttpPath, type MobileConnectionHttpBackend } from './mobile-connection-http.js';
import { createMobileArtistSearchHttpObservation, describeMobileArtistSearchHttp } from './mobile-artist-search-observation.js';
import { createMobileResourceCapacityProbe, MOBILE_RESOURCE_CAPACITY_FLAG } from '../../../../packages/bridge-core/src/mobile/resource-capacity-trace.js';
import { createMobileHttpSocketGate, MobileHttpSocketGateError, canReuseMobileHttp, mobileHttpConnectionHeaders } from './mobile-http-reuse.js'
import { createCatalogHttpObservation } from '../../../../packages/bridge-core/src/mobile/catalog-http-observation.js'
import { withMobileOwnerLoadTrace, markMobileOwnerLoadTrace, observeMobileOwnerLoadTrace, type MobileOwnerLoadTraceContext, type MobileOwnerLoadTraceHttp, type MobileOwnerLoadTraceProbe } from '../../../../packages/bridge-core/src/mobile/owner-load-trace.js'
import { withMobileRangeWindowContext, type MobileRangeWindowContext, type MobileRangeWindowProbe } from '../../../../packages/bridge-core/src/mobile/range-window-observer.js'
import { createServer, type Server } from 'node:https'
import { createMobileCapabilityContext, withMobileCapabilityContext, mobileCapabilityAsync, mobileCapabilitySync, mobileCapabilityReject, closeMobileCapabilityContext, mobilePreparationAsync, mobilePreparationSync, type MobileCapabilityContext, type MobilePreparationProbe } from '../../../../packages/bridge-core/src/mobile/capability-trace.js'
import { createMobileContentSampleSelector } from '../../../../packages/bridge-core/src/mobile/capability-trace.js'
import { randomUUID, X509Certificate, createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  decodeMobileRequest, decodeMobileResponse, mapMobileSafeError,
  MOBILE_JSON_REQUEST_MAX_BYTES, MOBILE_API_RESPONSE_MAX_BYTES, MOBILE_ONE_LIMITS, resolveMobileOperation,
  type MobileHeaderPairs,
  type MobileResourceSemanticContext,
  type MobileContentReadContext,
  type MobileCatalogFeatures,
  isMobilePairingBootstrapPath, MOBILE_PAIRING_BOOTSTRAP_MAX_BODY_BYTES,
} from '@music-bridge/contracts'
import {
  MOBILE001_OPERATIONS, MobileServiceError,
  type Mobile001Backend, type Mobile001BackendReply, type Mobile001Operation,
} from '../../../../packages/bridge-core/src/mobile/types.js'
import { isMobilePrivateIPv4 } from './mobile-tls-identity.js'
import { MOBILE002_OPERATIONS, safeMobilePlaybackFailure, type Mobile002Backend, type Mobile002Operation, type Mobile002BackendReply } from './mobile-playback-backend.js'
import { sendMobileMediaResponse, getMobileMediaReleaseCompletion, type MobileMediaReply } from './mobile-media-response.js'
import type { Mobile003Backend, Mobile003Operation } from './mobile-backend.js'
import type { MobileContentBackend, MobileContentBackendReply } from './mobile-content-backend.js'
import type { MobileRangeTimingProbe, MobileRangeTimingContext, MobileRangeTimingSpan } from './mobile-range-timing.js'
import { MOBILE_CONTENT_OPERATIONS, type MobileContentOperation } from '../../../../packages/bridge-core/src/mobile/content-types.js'
import { boundedMobileMediaReadRange, withMobileMediaReadBudget, captureMobileMediaReadBudget,
  MOBILE_MEDIA_READ_TOTAL_MS } from '../../../../packages/bridge-core/src/mobile/media-read-budget.js'

/** 新门面自己的有限预算，不改变旧 Control API、Stream Gateway 或任务 Gate。 */
export const MOBILE_HTTPS_LIMITS = Object.freeze({
  headerBytes: 16 * 1024, headers: 64, urlBytes: 4096,
  bodyMs: 5000, headersMs: 10_000, requestMs: 15_000,
  handshakeMs: 10_000, startMs: 5000, closeMs: 1000,
  responseWriteMs: 5000, connections: 40, concurrentRequests: 16, concurrentArtworkRequests: 12, concurrentPlaybackControlRequests: 16,
  concurrentOneControlRequests: 6, concurrentOneOriginalRequests: 4,
})

export interface MobileHttpsServerOptions {
  tls: { key: string | Buffer; cert: string | Buffer }
  host: string
  /** 0 只由可信合成开发配置采用；生产配置由 Main 拒绝 0。 */
  port: number
  backend: Mobile001Backend
  /** 只有可信 Main 显式安装002；旧001组合继续拒绝全部播放操作。 */
  playback?: Mobile002Backend
  /** 003显式安装既有认证能力路由；不开放其他尚未实现的UI操作。 */
  dsd?: Mobile003Backend
  /** 004由原Main认证及原Core/Owner组合根显式装载。 */
  content?: MobileContentBackend
  playlistManage?: MobilePlaylistManageBackend
  collection?: MobileCollectionBackend
  roonRemote?: MobileRoonRemoteBackend
  acoustics?: MobileAcousticsBackend
  daily35?: MobileDaily35Backend
  mousaOne?: MobileOneBackend
  artistSearch?: MobileArtistSearchBackend
  pairing?: MobilePairingBootstrapHttpBackend
  /** Additive read-only identify/authorized path registration, separate from existing operation tables. */
  connection?: MobileConnectionHttpBackend
  allowedHosts?: readonly string[]
  /** 可信Main单次旁注，缺省关闭，不进入HTTP或RPC合同。 */
  rangeTimingProbe?: MobileRangeTimingProbe
  rangeWindowProbe?: MobileRangeWindowProbe
  preparationProbe?: MobilePreparationProbe
  ownerLoadTraceProbe?: MobileOwnerLoadTraceProbe
}
export interface MobileHttpsListening { baseUrl: string; certificateSha256: string }
export interface MobileHttpsServer { start(): Promise<MobileHttpsListening>; close(): Promise<void> }
export class MobileHttpsServerError extends Error {
  constructor(readonly code: 'INVALID_CONFIGURATION' | 'INVALID_TLS_IDENTITY' | 'START_FAILED' | 'CLOSED') {
    super('移动 HTTPS 服务当前不可用。')
    this.name = 'MobileHttpsServerError'
  }
}

const replyHeaderNames = new Set(['content-type', 'content-length', 'cache-control', 'retry-after'])
function serviceFailure(status: 400 | 401 | 404 | 413 | 429 | 503, code: ConstructorParameters<typeof MobileServiceError>[1]) {
  return new MobileServiceError(status, code, status === 429 || status === 503, status === 429 ? 1000 : undefined)
}
function headerPairs(request: IncomingMessage): [string, string][] {
  if (request.rawHeaders.length % 2 || request.rawHeaders.length > MOBILE_HTTPS_LIMITS.headers * 2) {
    throw serviceFailure(400, 'INVALID_REQUEST')
  }
  const result: [string, string][] = []
  for (let i = 0; i < request.rawHeaders.length; i += 2) result.push([request.rawHeaders[i]!, request.rawHeaders[i + 1]!])
  return result
}
function requestTarget(raw: string | undefined): { path: string; query: [string, string][] } {
  if (!raw || Buffer.byteLength(raw) > MOBILE_HTTPS_LIMITS.urlBytes || !raw.startsWith('/') || raw.startsWith('//')
    || /[\u0000-\u0020\u007f\\#]/u.test(raw)) throw serviceFailure(400, 'INVALID_REQUEST')
  const question = raw.indexOf('?'), path = question < 0 ? raw : raw.slice(0, question)
  const query: [string, string][] = []
  if (question >= 0 && question < raw.length - 1) {
    for (const part of raw.slice(question + 1).split('&')) {
      if (!part) throw serviceFailure(400, 'INVALID_REQUEST')
      const equals = part.indexOf('=')
      try {
        const decode = (value: string) => decodeURIComponent(value.replace(/\+/gu, ' '))
        query.push([decode(equals < 0 ? part : part.slice(0, equals)), decode(equals < 0 ? '' : part.slice(equals + 1))])
      } catch { throw serviceFailure(400, 'INVALID_REQUEST') }
    }
  }
  return { path, query }
}
function oneHeader(headers: MobileHeaderPairs, name: string): string | undefined {
  const values = headers.filter(([key]) => key.toLowerCase() === name)
  if (values.length > 1) throw serviceFailure(400, 'INVALID_REQUEST')
  return values[0]?.[1]
}
function authority(headers: MobileHeaderPairs, hosts: ReadonlySet<string>, port: number): string {
  const value = oneHeader(headers, 'host'), match = /^([0-9]+(?:\.[0-9]+){3})(?::([1-9]\d{0,4}))?$/u.exec(value ?? '')
  if (!match || !hosts.has(match[1]!) || Number(match[2] ?? 443) !== port
    || headers.some(([name]) => /^(?:forwarded|x-forwarded-)/iu.test(name))) throw serviceFailure(400, 'INVALID_REQUEST')
  return `https://${match[1]}${port === 443 ? '' : `:${port}`}`
}
function accessToken(headers: MobileHeaderPairs): string | null {
  const value = oneHeader(headers, 'authorization')
  if (value === undefined) return null
  const match = /^Bearer ([A-Za-z0-9_.~+\/-]{1,8192}={0,2})$/u.exec(value)
  if (!match) throw serviceFailure(401, 'UNAUTHORIZED')
  return match[1]!
}
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(serviceFailure(503, 'BUSY'))
    if (signal.aborted) { promise.catch(() => {}); stop(); return }
    signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop)).catch(() => {})
  })
}
function readBody(request: IncomingMessage, headers: MobileHeaderPairs, signal: AbortSignal, maxBytes = MOBILE_JSON_REQUEST_MAX_BYTES): Promise<Uint8Array> {
  const rawLength = oneHeader(headers, 'content-length'), encoding = oneHeader(headers, 'content-encoding')
  if (encoding !== undefined && encoding !== 'identity') throw serviceFailure(400, 'INVALID_REQUEST')
  if (rawLength !== undefined && (!/^(0|[1-9]\d*)$/u.test(rawLength) || !Number.isSafeInteger(Number(rawLength)))) {
    throw serviceFailure(400, 'INVALID_REQUEST')
  }
  if (rawLength !== undefined && Number(rawLength) > maxBytes) throw serviceFailure(413, 'CONTENT_LIMIT_EXCEEDED')
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let bytes = 0, done = false
    const finish = (error?: MobileServiceError) => {
      if (done) return
      done = true; clearTimeout(timer)
      request.removeListener('data', data); request.removeListener('end', end)
      request.removeListener('error', failed); request.removeListener('aborted', failed)
      signal.removeEventListener('abort', failed)
      if (error) { request.pause(); reject(error) }
      else resolve(new Uint8Array(Buffer.concat(chunks, bytes)))
    }
    const data = (chunk: Buffer) => {
      bytes += chunk.byteLength
      if (bytes > maxBytes) { finish(serviceFailure(413, 'CONTENT_LIMIT_EXCEEDED')); return }
      chunks.push(Buffer.from(chunk))
    }
    const end = () => finish(rawLength !== undefined && Number(rawLength) !== bytes ? serviceFailure(400, 'INVALID_REQUEST') : undefined)
    const failed = () => finish(serviceFailure(503, 'BUSY'))
    const timer = setTimeout(failed, MOBILE_HTTPS_LIMITS.bodyMs)
    request.on('data', data); request.once('end', end); request.once('error', failed); request.once('aborted', failed)
    signal.addEventListener('abort', failed, { once: true })
    if (signal.aborted) failed()
  })
}
function captureReply(operation: Mobile001Operation | Mobile002Operation | Mobile003Operation | MobileContentOperation, reply: Mobile001BackendReply & { resourceContext?: MobileResourceSemanticContext; contentContext?: MobileContentReadContext }, origin: string, path: string, catalogFeatures?: MobileCatalogFeatures): Mobile001BackendReply {
  if (!(reply.body instanceof Uint8Array) || reply.body.buffer instanceof SharedArrayBuffer
    || reply.body.byteLength > MOBILE_API_RESPONSE_MAX_BYTES || !Array.isArray(reply.headers)
    || reply.headers.length > MOBILE_HTTPS_LIMITS.headers || reply.beforeSend !== undefined && typeof reply.beforeSend !== 'function') {
    throw serviceFailure(503, 'BUSY')
  }
  const headers: [string, string][] = Array.from(reply.headers, pair => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string'
      || !replyHeaderNames.has(pair[0].toLowerCase())) throw serviceFailure(503, 'BUSY')
    return [pair[0], pair[1]]
  })
  const body = new Uint8Array(reply.body)
  const checked = decodeMobileResponse(operation, { status: reply.status, headers, body, finalUrl: `${origin}${path}` }, {
    responseOrigin: origin, requestPath: path, ...(reply.resourceContext ? { resource: reply.resourceContext } : {}),
    ...(reply.contentContext ? { content: reply.contentContext } : {}),
    // 只消费本次已解码请求，后端回包不能自签nullable资格。
    ...(catalogFeatures === 'unknown-duration-v1' ? { catalogFeatures } : {}),
  })
  if (!checked.ok) throw serviceFailure(503, 'BUSY')
  const length = headers.find(([name]) => name.toLowerCase() === 'content-length')
  if (length === undefined) headers.push(['Content-Length', String(body.byteLength)])
  if (operation === 'getArtwork' && reply.status === 200) {
    const type = headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1]
    const png = body.length >= 8 && Buffer.from(body.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const jpeg = body.length >= 4 && body[0] === 255 && body[1] === 216 && body[body.length - 2] === 255 && body[body.length - 1] === 217
    if (type === 'image/png' ? !png : type === 'image/jpeg' ? !jpeg : true) throw serviceFailure(503, 'BUSY')
  }
  return { status: reply.status, headers, body, ...(reply.beforeSend ? { beforeSend: reply.beforeSend } : {}) }
}
function privateStatus(status: number): void {
  const stages = { 200: 'http.status.200', 400: 'http.status.400', 401: 'http.status.401', 403: 'http.status.403', 404: 'http.status.404',
    409: 'http.status.409', 410: 'http.status.410', 413: 'http.status.413', 429: 'http.status.429', 503: 'http.status.503' } as const
  const stage = stages[status as keyof typeof stages]
  if (stage) mobileCapabilitySync(stage, () => undefined)
}
function safeReply(error: unknown, requestId: string): Mobile001BackendReply {
  const safe = safeMobilePlaybackFailure(error)
  const mapped = mapMobileSafeError({ code: safe.code, requestId, retryable: safe.retryable,
    ...(safe.retryAfterMs === undefined ? {} : { retryAfterMs: safe.retryAfterMs }) })
  if (!mapped.ok) throw new MobileHttpsServerError('INVALID_CONFIGURATION')
  const body = new TextEncoder().encode(JSON.stringify(mapped.value))
  return { status: safe.status, headers: [['Content-Type', 'application/json'], ['Content-Length', String(body.byteLength)],
    ...(safe.retryAfterMs === undefined ? [] : [['Retry-After', String(Math.ceil(safe.retryAfterMs / 1000))] as [string, string]])], body }
}
function output(response: ServerResponse, reply: Mobile001BackendReply, reuseVerified = false): Promise<void> {
  return new Promise(resolve => {
    const done = () => { response.removeListener('finish', done); response.removeListener('close', done); response.removeListener('error', done); resolve() }
    response.once('finish', done); response.once('close', done); response.once('error', done)
    response.setTimeout(MOBILE_HTTPS_LIMITS.responseWriteMs, () => response.destroy())
    response.writeHead(reply.status, [...reply.headers.filter(([name]) => name.toLowerCase() !== 'cache-control').flatMap(([name, value]) => [name, value]),
      ...mobileHttpConnectionHeaders(response,reply.status,reuseVerified), 'Cache-Control', 'no-store', 'X-Content-Type-Options', 'nosniff'])
    response.end(reply.body)
  })
}

export function createMobileHttpsServer(options: MobileHttpsServerOptions): MobileHttpsServer {
  const host = options.host, port = options.port, requestedHosts = options.allowedHosts ?? [host]
  if (!isMobilePrivateIPv4(host) || !Number.isInteger(port) || port < 0 || port > 65535
    || !Array.isArray(requestedHosts) || !requestedHosts.length || requestedHosts.length > 16
    || Array.from(requestedHosts).some(value => !isMobilePrivateIPv4(value)) || !requestedHosts.includes(host)
    || typeof options.backend?.dispatch !== 'function') throw new MobileHttpsServerError('INVALID_CONFIGURATION')
  const dispatch = options.backend.dispatch.bind(options.backend)
  if (options.pairing && typeof options.pairing.dispatch !== 'function') throw new MobileHttpsServerError('INVALID_CONFIGURATION')
  if (options.connection && typeof options.connection.dispatch !== 'function') throw new MobileHttpsServerError('INVALID_CONFIGURATION')
  const operationSet = new Set<string>(MOBILE001_OPERATIONS)
  if (options.playback) {
    if (typeof options.playback.dispatch !== 'function' || typeof options.playback.resourceCapabilities !== 'function') throw new MobileHttpsServerError('INVALID_CONFIGURATION')
    for (const operation of MOBILE002_OPERATIONS) operationSet.add(operation)
  }
  if (options.dsd) {
    if (!options.playback || typeof options.dsd.dispatch !== 'function') throw new MobileHttpsServerError('INVALID_CONFIGURATION')
    operationSet.add('getUIContentCapabilities')
  }
  if (options.content) {
    if (!options.playback || !options.dsd || typeof options.content.dispatch !== 'function') throw new MobileHttpsServerError('INVALID_CONFIGURATION')
    for (const operation of MOBILE_CONTENT_OPERATIONS) operationSet.add(operation)
  }
  let certificateSha256: string, server: Server
  try {
    const certificate = new X509Certificate(options.tls.cert)
    if (Buffer.byteLength(options.tls.cert) > 65536 || Buffer.byteLength(options.tls.key) > 65536
      || requestedHosts.some(host => !certificate.checkIP(host)) || !Number.isFinite(Date.parse(certificate.validFrom))
      || !Number.isFinite(Date.parse(certificate.validTo)) || Date.parse(certificate.validFrom) > Date.now()
      || Date.parse(certificate.validTo) <= Date.now()) throw new Error('无效证书')
    certificateSha256 = createHash('sha256').update(certificate.raw).digest('hex')
    server = createServer({ key: options.tls.key, cert: options.tls.cert, minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'], handshakeTimeout: MOBILE_HTTPS_LIMITS.handshakeMs,
      maxHeaderSize: MOBILE_HTTPS_LIMITS.headerBytes, headersTimeout: MOBILE_HTTPS_LIMITS.headersMs,
      requestTimeout: MOBILE_HTTPS_LIMITS.requestMs, connectionsCheckingInterval: 1000,
    })
  } catch { throw new MobileHttpsServerError('INVALID_TLS_IDENTITY') }
  const hosts = new Set(requestedHosts), sockets = new Set<Duplex>(), active = new Set<AbortController>()
  const controls = new Set<AbortController>(), playbackControls = new Set<AbortController>(), media = new Set<AbortController>(), artwork = new Set<AbortController>(), oneControls = new Set<AbortController>(), oneOriginals = new Set<AbortController>()
  const handlers = new Set<Promise<void>>(), mediaCleanup = new Set<Promise<void>>()
  const socketGate = createMobileHttpSocketGate()
  let closed = false, listeningPort = 0, startFlight: Promise<MobileHttpsListening> | undefined, closeFlight: Promise<void> | undefined
  const privateSamples = createMobileContentSampleSelector()
  const resourceCapacity = createMobileResourceCapacityProbe({ enabled: process.argv.includes(MOBILE_RESOURCE_CAPACITY_FLAG) })
  const catalogObservation = createCatalogHttpObservation(options.preparationProbe !== undefined)
  const artistSearchObservation = createMobileArtistSearchHttpObservation(options.preparationProbe !== undefined)
  server.maxConnections = MOBILE_HTTPS_LIMITS.connections
  // 不让 Node 先截断重复头；总字节先限，随后完整 rawHeaders 闭集核最多64项。
  server.maxHeadersCount = 0
  server.maxRequestsPerSocket = 16; server.keepAliveTimeout = 1000
  server.on('connection', socket => {
    if (closed || sockets.size >= MOBILE_HTTPS_LIMITS.connections) { socket.destroy(); return }
    sockets.add(socket); socket.once('close', () => sockets.delete(socket))
  })
  server.on('clientError', (_error, socket) => socket.destroy())
  server.on('tlsClientError', () => {})
  server.on('error', () => {
    closed = true
    for (const controller of active) controller.abort()
    for (const socket of sockets) socket.destroy()
  })
  server.on('request', (request, response) => {
    const requestArrivedAtMs = performance.now()
    // 本监听回调的到达时刻；不冒充TCP到包或跨进程时钟。
    const rangeArrival = options.rangeWindowProbe?.markArrival()
    const handler = (async () => {
      const requestId = randomUUID()
      if (closed) { response.destroy(); return }
      const controller = new AbortController(); active.add(controller)
      let ownMediaReply: MobileMediaReply | undefined
      let socketTurn: ReturnType<typeof socketGate.enter> | undefined
      let bodyConsumed = false, successfulResponse = false
      let ownerLoadTrace: MobileOwnerLoadTraceContext | undefined
      let capabilityContext: MobileCapabilityContext | undefined
      let privateSample: ReturnType<typeof privateSamples.claim>
      let privateReplyStatus: number | undefined
      let catalogHttp: ReturnType<typeof catalogObservation.begin>
      let artistSearchHttp: ReturnType<typeof artistSearchObservation.begin>
      let rangeTiming: MobileRangeTimingContext | undefined, rangeOpen: MobileRangeTimingSpan | undefined
      let rangeWindow: MobileRangeWindowContext | undefined
      const windowAbort = () => { if (!response.writableFinished) options.rangeWindowProbe?.abort(rangeWindow) }
      let rangeFailure: unknown, rangeFailed = false
      const cancel = () => { options.rangeWindowProbe?.abort(rangeWindow); controller.abort() }
      const peerClose = () => { if (!response.writableFinished) cancel() }
      request.once('aborted', cancel); response.once('close', peerClose)
      let deadline = setTimeout(() => { cancel(); response.destroy() }, MOBILE_HTTPS_LIMITS.requestMs)
      try {
        const peer = request.socket.remoteAddress?.replace(/^::ffff:/u, '')
        if (!isMobilePrivateIPv4(peer)) throw serviceFailure(400, 'INVALID_REQUEST')
        const headers = headerPairs(request), origin = authority(headers, hosts, listeningPort), target = requestTarget(request.url)
        if (isMobileConnectionHttpPath(target.path)) {
          if (!options.connection) throw serviceFailure(404, 'INVALID_REQUEST')
          if (request.method !== 'GET' || request.url !== target.path) throw serviceFailure(400, 'INVALID_REQUEST')
          if (controls.size >= MOBILE_HTTPS_LIMITS.concurrentRequests) throw serviceFailure(429, 'BUSY')
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal, 0)
          bodyConsumed = true
          const reply = await withAbort(options.connection.dispatch({ method: request.method, path: target.path,
            query: target.query, headers, body, remoteAddress: peer, origin, certificateSha256,
            accessToken: accessToken(headers), signal: controller.signal }), controller.signal)
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobilePairingBootstrapPath(target.path)) {
          if (!options.pairing) throw serviceFailure(404, 'INVALID_REQUEST')
          if (controls.size >= MOBILE_HTTPS_LIMITS.concurrentRequests) throw serviceFailure(429, 'BUSY')
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal, MOBILE_PAIRING_BOOTSTRAP_MAX_BODY_BYTES)
          bodyConsumed = true
          const reply = await withAbort(options.pairing.dispatch({ method: request.method ?? '', path: target.path,
            query: target.query, headers, body, remoteAddress: peer, origin, certificateSha256, signal: controller.signal }), controller.signal)
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobileArtistSearchRequestTarget(request.url ?? '')) {
          artistSearchHttp = artistSearchObservation.begin(describeMobileArtistSearchHttp(target.path, target.query))
          if (!options.artistSearch) throw serviceFailure(404, 'INVALID_REQUEST')
          if (controls.size >= MOBILE_HTTPS_LIMITS.concurrentRequests) throw serviceFailure(429, 'BUSY')
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal)
          bodyConsumed = true
          const reply = await withAbort(options.artistSearch.dispatch({ method: request.method ?? '', requestTarget: request.url!,
            headerPairs: headers, body, signal: controller.signal }), controller.signal)
          artistSearchHttp?.handleComplete()
          if (reply.body.byteLength > MOBILE_API_RESPONSE_MAX_BYTES) throw serviceFailure(503, 'BUSY')
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          artistSearchHttp?.beforeSendComplete()
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobilePlaylistManageRequest(request.method ?? '', target.path)) {
          if (!options.playlistManage) throw serviceFailure(404, 'INVALID_REQUEST')
          if (controls.size >= MOBILE_HTTPS_LIMITS.concurrentRequests) throw serviceFailure(429, 'BUSY')
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal)
          bodyConsumed = true
          const reply = await withAbort(options.playlistManage.dispatch({
            method: request.method ?? '',
            path: target.path,
            query: target.query,
            headers,
            body,
            accessToken: accessToken(headers),
            signal: controller.signal,
          }), controller.signal)
          if (reply.body.byteLength > MOBILE_API_RESPONSE_MAX_BYTES) throw serviceFailure(503, 'BUSY')
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobileCollectionRequest(request.method ?? '', target.path)) {
          if (!options.collection) throw serviceFailure(404, 'INVALID_REQUEST')
          if (controls.size >= MOBILE_HTTPS_LIMITS.concurrentRequests) throw serviceFailure(429, 'BUSY')
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal, request.method === 'POST' ? MOBILE_JSON_REQUEST_MAX_BYTES : 0)
          bodyConsumed = true
          const reply = await withAbort(options.collection.dispatch({
            method: request.method ?? '',
            path: target.path,
            query: target.query,
            headers,
            body,
            accessToken: accessToken(headers),
            signal: controller.signal,
          }), controller.signal)
          if (reply.body.byteLength > MOBILE_API_RESPONSE_MAX_BYTES) throw serviceFailure(503, 'BUSY')
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobileRoonRemoteRequest(request.method ?? '', target.path)) {
          if (!options.roonRemote) throw serviceFailure(404, 'INVALID_REQUEST')
          if (controls.size >= MOBILE_HTTPS_LIMITS.concurrentRequests) throw serviceFailure(429, 'BUSY')
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal)
          bodyConsumed = true
          const reply = await withAbort(options.roonRemote.dispatch({
            method: request.method ?? '',
            path: target.path,
            query: target.query,
            headers,
            body,
            accessToken: accessToken(headers),
            signal: controller.signal,
          }), controller.signal)
          if (reply.body.byteLength > MOBILE_API_RESPONSE_MAX_BYTES) throw serviceFailure(503, 'BUSY')
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobileAcousticsRequest(request.method ?? '', target.path)) {
          if (!options.acoustics) throw serviceFailure(404, 'INVALID_REQUEST')
          if (controls.size >= MOBILE_HTTPS_LIMITS.concurrentRequests) throw serviceFailure(429, 'BUSY')
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal, request.method === 'POST' ? MOBILE_JSON_REQUEST_MAX_BYTES : 0)
          bodyConsumed = true
          const reply = await withAbort(options.acoustics.dispatch({
            method: request.method ?? '',
            path: target.path,
            query: target.query,
            headers,
            body,
            remoteAddress: peer,
            accessToken: accessToken(headers),
            signal: controller.signal,
          }), controller.signal)
          if (reply.body.byteLength > MOBILE_API_RESPONSE_MAX_BYTES) throw serviceFailure(503, 'BUSY')
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobileDaily35Request(request.method ?? '', target.path)) {
          if (!options.daily35) throw serviceFailure(404, 'INVALID_REQUEST')
          const isBrowseOrDaily = target.path === '/mobile/v1/mousa/browse' || target.path === '/mobile/v1/mousa/daily-35' || target.path === '/mobile/v1/mousa/daily-35/renew'
          const dailyLimit = isBrowseOrDaily ? MOBILE_HTTPS_LIMITS.concurrentRequests * 2 : MOBILE_HTTPS_LIMITS.concurrentRequests * 2
          if (controls.size >= dailyLimit) throw serviceFailure(429, 'BUSY')
          if (isBrowseOrDaily) {
            clearTimeout(deadline)
            deadline = setTimeout(() => { cancel(); response.destroy() }, 60_000)
          }
          controls.add(controller)
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const body = await readBody(request, headers, controller.signal, request.method === 'POST' ? MOBILE_JSON_REQUEST_MAX_BYTES : 0)
          bodyConsumed = true
          const reply = await withAbort(options.daily35.dispatch({
            method: request.method ?? '',
            path: target.path,
            query: target.query,
            headers,
            body,
            accessToken: accessToken(headers),
            signal: controller.signal,
          }), controller.signal)
          if (reply.body.byteLength > MOBILE_API_RESPONSE_MAX_BYTES) throw serviceFailure(503, 'BUSY')
          if (reply.beforeSend) await withAbort(reply.beforeSend(), controller.signal)
          if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
          await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
          successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
          return
        }
        if (isMobileOneRequest(request.method ?? '', target.path)) {
          if (!options.mousaOne) throw serviceFailure(404, 'INVALID_REQUEST')
          const isOriginalFile = request.method === 'GET' && target.path.endsWith('/file') && target.path.includes('/originals/')
          if (isOriginalFile) {
            if (oneOriginals.size >= MOBILE_HTTPS_LIMITS.concurrentOneOriginalRequests) throw serviceFailure(429, 'BUSY')
            oneOriginals.add(controller)
            clearTimeout(deadline)
          } else {
            if (oneControls.size >= MOBILE_HTTPS_LIMITS.concurrentOneControlRequests) throw serviceFailure(429, 'BUSY')
            oneControls.add(controller)
            const isHeavyOneRead =
              request.method === 'GET' &&
              (target.path === '/mobile/v1/one/home' ||
                target.path === '/mobile/v1/one/daily35' ||
                target.path === '/mobile/v1/one/search' ||
                target.path.startsWith('/mobile/v1/one/catalog/'))
            if (isHeavyOneRead) {
              clearTimeout(deadline)
              deadline = setTimeout(() => { cancel(); response.destroy() }, 60_000)
            }
          }
          socketTurn = socketGate.enter(request.socket, controller.signal)
          await withAbort(socketTurn.ready, controller.signal)
          const bodyMax = mobileOneRequestBodyMaxBytes(request.method ?? '', target.path)
          const body = await readBody(request, headers, controller.signal, bodyMax)
          bodyConsumed = true
          const reply = await withAbort(options.mousaOne.dispatch({
            method: request.method ?? '',
            path: target.path,
            query: target.query,
            headers,
            body,
            accessToken: accessToken(headers),
            signal: controller.signal,
          }), controller.signal)
          if (reply.kind === 'json' || reply.kind === 'binary') {
            const responseCap = reply.kind === 'binary' ? MOBILE_ONE_LIMITS.maxCoverAssetBytes : MOBILE_API_RESPONSE_MAX_BYTES
            if (reply.body.byteLength > responseCap) throw serviceFailure(503, 'BUSY')
            if (reply.beforeSend) {
              try {
                await withAbort(reply.beforeSend(), controller.signal)
              } catch (err) {
                if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
                const preSendError = options.mousaOne.encodePreSendError?.(err)
                if (preSendError) {
                  await output(response, preSendError, false)
                  return
                }
                throw err
              }
            }
            if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
            await output(response, reply, canReuseMobileHttp(request, bodyConsumed, controller.signal))
            successfulResponse = reply.status >= 200 && reply.status < 300 && response.writableFinished
            return
          }
          // 独立原件流式直传通道：不经 2 MiB JSON 限制、不占 8 槽播放池、不吃 60s 播放票据超时。
          let idleTimer: ReturnType<typeof setTimeout> | undefined
          const resetIdle = () => {
            if (idleTimer) clearTimeout(idleTimer)
            idleTimer = setTimeout(() => { cancel(); response.destroy() }, 60_000)
          }
          try {
            if (closed || controller.signal.aborted || response.destroyed) { reply.release(); return }
            resetIdle()
            response.setTimeout(0)
            response.writeHead(reply.status, [
              ...reply.headers.flatMap(([name, value]) => [name, value]),
              'Connection', 'close',
              'X-Content-Type-Options', 'nosniff',
            ])
            for await (const chunk of reply.chunks) {
              if (closed || controller.signal.aborted || response.destroyed) break
              resetIdle()
              if (!response.write(chunk)) {
                await new Promise<void>((resolve, reject) => {
                  const onDrain = () => { cleanup(); resolve() }
                  const onAbort = () => { cleanup(); reject(serviceFailure(503, 'BUSY')) }
                  const cleanup = () => {
                    response.removeListener('drain', onDrain)
                    response.removeListener('close', onAbort)
                    response.removeListener('error', onAbort)
                    controller.signal.removeEventListener('abort', onAbort)
                  }
                  response.once('drain', onDrain)
                  response.once('close', onAbort)
                  response.once('error', onAbort)
                  controller.signal.addEventListener('abort', onAbort, { once: true })
                })
              }
            }
            if (!closed && !controller.signal.aborted && !response.destroyed) {
              await new Promise<void>((resolve) => {
                const done = () => { response.removeListener('finish', done); response.removeListener('close', done); resolve() }
                response.once('finish', done); response.once('close', done)
                response.end()
              })
              successfulResponse = response.writableFinished
            }
          } catch {
            if (!response.destroyed) response.destroy()
          } finally {
            if (idleTimer) clearTimeout(idleTimer)
            reply.release()
          }
          return
        }
        const resolved = resolveMobileOperation(request.method ?? '', target.path.slice(1).split('/'))
        if (!resolved.ok || !operationSet.has(resolved.value)) throw serviceFailure(404, 'INVALID_REQUEST')
        const operation = resolved.value as Mobile001Operation | Mobile002Operation | Mobile003Operation | MobileContentOperation
        if (operation === 'getCapabilities' || operation === 'getServer') {
          ownerLoadTrace = options.ownerLoadTraceProbe?.claim()
          withMobileOwnerLoadTrace(ownerLoadTrace, () => markMobileOwnerLoadTrace('main', 'http.receive', 'ok'))
        }
        capabilityContext = operation === 'getTrack' ? undefined : options.preparationProbe?.claim(operation, requestId, controller.signal)
        if (capabilityContext) {
          withMobileCapabilityContext(capabilityContext, () => mobileCapabilitySync(operation === 'getServer' ? 'preparation.http.identity'
            : operation === 'createResource' ? 'preparation.http.resource' : 'preparation.http.session', () => undefined))
        } else if (operation === 'getCapabilities') {
          // 关联样本统一由原 owner-load 预算发布，避免同一记录从两个出口重复输出。
          capabilityContext = createMobileCapabilityContext(requestId, 'main', 'http', null, controller.signal, ownerLoadTrace ? () => {} : undefined)
          withMobileCapabilityContext(capabilityContext, () => mobileCapabilitySync('http.receive', () => undefined))
        } else if (options.preparationProbe && operation !== 'listTracks') {
          // 只沿既有私有开关；每类最多八次，成功与首错分槽，不记录路径、图片ID或正文。
          privateSample = privateSamples.claim(operation)
          if (privateSample) {
            capabilityContext = createMobileCapabilityContext(requestId, 'main', 'http', null, controller.signal)
            if (capabilityContext) { capabilityContext.deferredRecords = []; capabilityContext.httpTerminalReserve = true; capabilityContext.privateContentDiagnostic = true }
            withMobileCapabilityContext(capabilityContext, () => mobileCapabilitySync('http.receive', () => undefined))
          }
        }
        if (operation === 'createResource') {
          capabilityContext = resourceCapacity.claim(requestId, 'main', 'http', controller.signal, capabilityContext) ?? capabilityContext
        }
        if (ownerLoadTrace && capabilityContext) {
          try { options.ownerLoadTraceProbe?.bindCapability(ownerLoadTrace.ordinal, capabilityContext.requestSha256) } catch { /* 旁注失败不改变原 HTTP。 */ }
        }
        const isMedia = operation === 'getMediaAsset' || operation === 'headMediaAsset'
        const isArtwork = operation === 'getArtwork'
        const isPlaybackControl = (MOBILE002_OPERATIONS as readonly string[]).includes(operation) && !isMedia
        const ranges = headers.filter(([name]) => name.toLowerCase() === 'range')
        const boundedRead = operation === 'getMediaAsset' && request.method === 'GET' && ranges.length === 1
          && !headers.some(([name]) => name.toLowerCase() === 'if-range') && boundedMobileMediaReadRange(ranges[0]![1])
        const processAcceptedRequest = async () => {
        // 封面与播放控制各自独立占用通道，避免刷封面或目录分页重试挤占切歌/建资源槽位导致 429 BUSY。
        const lane = isMedia ? media : isArtwork ? artwork : isPlaybackControl ? playbackControls : controls
        const laneLimit = isArtwork ? MOBILE_HTTPS_LIMITS.concurrentArtworkRequests
          : isPlaybackControl ? MOBILE_HTTPS_LIMITS.concurrentPlaybackControlRequests
          : MOBILE_HTTPS_LIMITS.concurrentRequests
        if (lane.size >= laneLimit) throw serviceFailure(429, isMedia ? 'RESOURCE_BUSY' : 'BUSY')
        lane.add(controller)
        socketTurn=socketGate.enter(request.socket,controller.signal)
        await withAbort(socketTurn.ready,controller.signal)
        if(operation==='listTracks'&&options.preparationProbe){
          const context=createMobileCapabilityContext(requestId,'main','http',null,controller.signal,()=>{});
          if(context){catalogHttp=catalogObservation.begin(context.requestSha256);if(catalogHttp){context.privateContentDiagnostic=true;capabilityContext=context;}}
        }
        const body = await withMobileCapabilityContext(capabilityContext, () => mobilePreparationAsync('preparation.http.body', () => readBody(request, headers, controller.signal)))
        bodyConsumed=true
        const bearer = accessToken(headers)
        const resourceCapabilities = operation === 'createResource'
          ? await withAbort(withMobileCapabilityContext(capabilityContext, () => mobilePreparationAsync('preparation.http.resource-capabilities',
            () => options.playback!.resourceCapabilities(bearer, target.path.split('/')[4]!, origin, controller.signal))), controller.signal)
          : undefined
        const decoded = withMobileCapabilityContext(capabilityContext, () => mobilePreparationSync('preparation.http.decode', () => decodeMobileRequest(operation, { method: request.method!, path: target.path, headers, query: target.query, body }, {
          responseOrigin: origin, requestPath: target.path, ...(resourceCapabilities ? { resourceCapabilities } : {}),
        })))
        if (!decoded.ok && operation === 'getMediaAsset' && decoded.issue.field === 'range') {
          await output(response, { status: 400, headers: [['Content-Length', '0']], body: new Uint8Array() }); return
        }
        if (!decoded.ok) {
          const failure = serviceFailure(decoded.issue.code === 'LIMIT_EXCEEDED' ? 413 : 400,
            decoded.issue.code === 'LIMIT_EXCEEDED' ? 'CONTENT_LIMIT_EXCEEDED' : 'INVALID_REQUEST')
          withMobileCapabilityContext(capabilityContext, () => mobileCapabilityReject('preparation.http.decode', failure))
          throw failure
        }
        // 详情仅认领原合同已接受的NetEase路径；本地详情、解码拒绝及后续请求不扩大全局采样。
        if (operation === 'getTrack' && decoded.value.pathParameters.trackId?.startsWith('nt:')) {
          capabilityContext = options.preparationProbe?.claim('getTrack', requestId, controller.signal)
          withMobileCapabilityContext(capabilityContext, () => mobilePreparationSync('preparation.http.track', () => undefined))
        }
        if (operation === 'createSession') options.preparationProbe?.associateSession(capabilityContext, decoded.value.idempotencyKey)
        let raw: Mobile001BackendReply | Mobile002BackendReply | MobileContentBackendReply
        if ((MOBILE001_OPERATIONS as readonly string[]).includes(operation)) raw = await withMobileOwnerLoadTrace(ownerLoadTrace, () => observeMobileOwnerLoadTrace('main', 'http.dispatch', () => withAbort(withMobileCapabilityContext(capabilityContext, () => mobilePreparationAsync('preparation.http.dispatch', () => dispatch({ operation: operation as Mobile001Operation,
          request: decoded.value, accessToken: bearer, signal: controller.signal }))), controller.signal)))
        else if (operation === 'getUIContentCapabilities') raw = await withAbort(withMobileCapabilityContext(capabilityContext, () => mobileCapabilityAsync('preparation.http.dispatch', () => options.dsd!.dispatch({ operation,
          request: decoded.value, accessToken: bearer, signal: controller.signal, origin }))), controller.signal)
        else if ((MOBILE_CONTENT_OPERATIONS as readonly string[]).includes(operation)) raw = await withAbort(withMobileCapabilityContext(capabilityContext, () => mobileCapabilityAsync('preparation.http.dispatch', () => options.content!.dispatch({
          operation: operation as MobileContentOperation, request: decoded.value, accessToken: bearer,
          signal: controller.signal, origin }))), controller.signal)
        else {
          rangeTiming = options.rangeTimingProbe?.claim({ requestId, method: request.method ?? '', operation,
            range: headers.find(([name]) => name.toLowerCase() === 'range')?.[1],
            ifRange: headers.find(([name]) => name.toLowerCase() === 'if-range')?.[1] })
          rangeWindow = options.rangeWindowProbe?.claim({ requestId, method: request.method ?? '', operation,
            range: headers.find(([name]) => name.toLowerCase() === 'range')?.[1],
            ifRange: headers.find(([name]) => name.toLowerCase() === 'if-range')?.[1], ...(rangeArrival ? { arrival: rangeArrival } : {}) })
          if (rangeWindow) { controller.signal.addEventListener('abort', windowAbort, { once: true }); if (controller.signal.aborted) windowAbort() }
          rangeOpen = rangeTiming?.start('open')
          const pending = withMobileRangeWindowContext(rangeWindow, () => withMobileCapabilityContext(capabilityContext, () => mobilePreparationAsync('preparation.http.dispatch', () => options.playback!.dispatch({ operation: operation as Mobile002Operation, request: decoded.value,
            accessToken: bearer, signal: controller.signal, origin, headers }))))
          // HTTP已经退场后的迟到媒体reply仍必须关闭原读句柄。
          const late = pending.then(value => withMobileRangeWindowContext(rangeWindow, async () => {
            if (controller.signal.aborted && value.kind === 'media') {
              const closing = rangeTiming?.start('actual-close')
              try { await value.reader.close(); rangeTiming?.end(closing, { quiet: 'confirmed' }) }
              catch (error) { rangeTiming?.reject(closing, error, 'failed'); throw error }
            }
          }), () => undefined)
          mediaCleanup.add(late); void late.then(() => mediaCleanup.delete(late), () => {})
          raw = await withAbort(pending, controller.signal)
          rangeTiming?.end(rangeOpen)
        }
        if ('kind' in raw && raw.kind === 'media') {
          if (!captureMobileMediaReadBudget()) clearTimeout(deadline)
          response.setTimeout(0); ownMediaReply = raw
          rangeTiming?.reply(raw.status, raw.expectedBodyBytes)
          await withMobileRangeWindowContext(rangeWindow, () => sendMobileMediaResponse(request, response, raw, controller.signal, {}, rangeTiming, canReuseMobileHttp(request,bodyConsumed,controller.signal)));
          successfulResponse=raw.status>=200&&raw.status<300&&response.writableFinished; return
        }
        const reply = withMobileOwnerLoadTrace(ownerLoadTrace, () => observeMobileOwnerLoadTrace('main', 'http.capture', () => withMobileCapabilityContext(capabilityContext, () => privateSample
          ? mobileCapabilitySync('preparation.http.capture', () => captureReply(operation, raw, origin, target.path, decoded.value.catalogFeatures))
          : mobilePreparationSync('preparation.http.capture', () => captureReply(operation, raw, origin, target.path, decoded.value.catalogFeatures)))))
        if (reply.beforeSend) await withMobileOwnerLoadTrace(ownerLoadTrace, () => withAbort(withMobileCapabilityContext(capabilityContext, () => privateSample
          ? mobileCapabilityAsync('preparation.http.beforeSend', () => reply.beforeSend!())
          : mobilePreparationAsync('preparation.http.beforeSend', () => reply.beforeSend!())), controller.signal))
        if (closed || controller.signal.aborted || response.destroyed) throw serviceFailure(503, 'BUSY')
        if (privateSample) {
          privateReplyStatus = reply.status
          withMobileCapabilityContext(capabilityContext, () => privateStatus(reply.status))
        }
        await withMobileCapabilityContext(capabilityContext, () => mobileCapabilityAsync('http.send', () => output(response, reply, canReuseMobileHttp(request,bodyConsumed,controller.signal))))
        successfulResponse=reply.status>=200&&reply.status<300&&response.writableFinished
        if (operation === 'getUIContentCapabilities' && reply.status === 200 && response.writableFinished) options.preparationProbe?.arm()
        }
        if (boundedRead) {
          // 唯一截止锚定本HTTP入口；排队/open/每次授权和各包均不另获三十秒。
          const end = requestArrivedAtMs + MOBILE_MEDIA_READ_TOTAL_MS
          clearTimeout(deadline)
          deadline = setTimeout(() => { cancel(); response.destroy() }, Math.max(1, end - performance.now()))
          await withMobileMediaReadBudget(end, controller.signal, processAcceptedRequest)
        } else await processAcceptedRequest()
      } catch (error) {
        artistSearchHttp?.reject(error)
        withMobileOwnerLoadTrace(ownerLoadTrace, () => markMobileOwnerLoadTrace('main', 'http.failure', 'error'))
        rangeFailed = true; rangeFailure = error; rangeTiming?.reject(rangeOpen, error)
        if(error instanceof MobileHttpSocketGateError)response.destroy()
        withMobileCapabilityContext(capabilityContext, () => mobileCapabilityReject('http.failure', error))
        if (!closed && !controller.signal.aborted && !response.destroyed && !request.socket.destroyed && !response.headersSent) {
          const reply = safeReply(error, requestId)
          if (privateSample) {
            privateReplyStatus = reply.status
            withMobileCapabilityContext(capabilityContext, () => privateStatus(reply.status))
          }
          if (request.method === 'HEAD') { reply.body = new Uint8Array(); reply.headers = [...reply.headers.filter(([name]) => name.toLowerCase() !== 'content-length'), ['Content-Length', '0']] }
          await withMobileCapabilityContext(capabilityContext, () => privateSample
            ? mobileCapabilityAsync('http.send', () => output(response, reply)) : mobilePreparationAsync('http.send', () => output(response, reply)))
        }
        else if (!response.writableFinished) response.destroy()
      } finally {
        artistSearchHttp?.finish(response.headersSent ? response.statusCode : null, controller.signal.aborted)
        if (ownerLoadTrace) { try { options.ownerLoadTraceProbe?.publishCapabilities() } catch { /* 只读安全环，不改变原终态。 */ } }
        withMobileOwnerLoadTrace(ownerLoadTrace, () => markMobileOwnerLoadTrace('main', 'http.terminal', rangeFailed || controller.signal.aborted || !response.writableFinished ? 'error' : 'ok', 'business', {
          status: response.headersSent ? response.statusCode as MobileOwnerLoadTraceHttp['status'] : null,
          aborted: controller.signal.aborted, headersSent: response.headersSent, writableFinished: response.writableFinished,
        }))
        clearTimeout(deadline); active.delete(controller)
        controls.delete(controller); playbackControls.delete(controller); media.delete(controller); artwork.delete(controller); oneControls.delete(controller); oneOriginals.delete(controller)
        request.removeListener('aborted', cancel); response.removeListener('close', peerClose)
        options.preparationProbe?.finish(capabilityContext, { failed: rangeFailed, finished: response.writableFinished,
          httpStatus: response.headersSent ? response.statusCode : null })
        controller.signal.removeEventListener('abort', windowAbort)
        controller.abort()
        if (ownMediaReply) {
          const cleanup = getMobileMediaReleaseCompletion(ownMediaReply)
          if (cleanup) { mediaCleanup.add(cleanup); void cleanup.then(() => mediaCleanup.delete(cleanup), () => {}) }
        }
        catalogHttp?.finish(response.headersSent ? response.statusCode : null,rangeFailed||controller.signal.aborted&&!response.writableFinished,response.writableFinished)
        privateSample?.finish(capabilityContext, privateReplyStatus, rangeFailed, response.writableFinished)
        closeMobileCapabilityContext(capabilityContext)
        rangeTiming?.finish(rangeFailed ? 'reject' : 'ok', rangeFailure)
        options.rangeWindowProbe?.finish(rangeWindow, { status: response.headersSent ? response.statusCode : null, finished: response.writableFinished, failed: rangeFailed, error: rangeFailure })
        socketTurn?.finish(successfulResponse&&!rangeFailed&&bodyConsumed&&response.shouldKeepAlive)
      }
    })()
    handlers.add(handler)
    void handler.catch(() => response.destroy()).finally(() => handlers.delete(handler))
  })
  return {
    start() {
      if (closed) return Promise.reject(new MobileHttpsServerError('CLOSED'))
      if (startFlight) return startFlight
      startFlight = new Promise((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); server.removeListener('error', failed); server.removeListener('listening', ready) }
        const failed = () => { cleanup(); reject(new MobileHttpsServerError('START_FAILED')) }
        const ready = () => {
          cleanup()
          const address = server.address()
          if (closed || !address || typeof address === 'string') { reject(new MobileHttpsServerError('CLOSED')); return }
          listeningPort = address.port
          resolve({ baseUrl: `https://${host}${listeningPort === 443 ? '' : `:${listeningPort}`}`, certificateSha256 })
        }
        const timer = setTimeout(() => { failed(); server.close() }, MOBILE_HTTPS_LIMITS.startMs)
        server.once('error', failed); server.once('listening', ready)
        try { server.listen({ host, port, exclusive: true }) } catch { failed() }
      })
      return startFlight
    },
    close() {
      if (closeFlight) return closeFlight
      closed = true
      for (const controller of active) controller.abort()
      closeFlight = (async () => {
        if (startFlight) await startFlight.catch(() => {})
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { for (const socket of sockets) socket.destroy() }, MOBILE_HTTPS_LIMITS.closeMs)
          server.close(() => { clearTimeout(timer); resolve() })
          server.closeIdleConnections()
        })
        const results = await Promise.allSettled([...handlers])
        results.push(...await Promise.allSettled([...mediaCleanup]))
        if (results.some(result => result.status === 'rejected')) throw new MobileHttpsServerError('CLOSED')
      })()
      return closeFlight
    },
  }
}
