import { LocalAlbumReadError } from './grouping.js'
import { isIngestCommand } from '../ingest-priority.js'
import { hasLocalScanCueSchema } from '../local-scan-store.js'
import { playbackIdleWindow } from '../../mobile/playback-idle.js'
import type { MobileSqlWorkerOptions } from './mobile-sql-worker.js'
import { createHash, randomUUID } from 'node:crypto'
import { isScanJobRecord, type LocalRootView } from '@music-bridge/contracts'
import type { CollectionRepository } from '../repository.js'
import { isDatasetProjectionResult, type DatasetProjectionPort } from '../dataset-owner-protocol.js'
import { createLocalAlbumArtworkReader } from './artwork-read-port.js'
import { createLocalAlbumOwnerService } from './owner-port.js'
import { createLocalAlbumArtworkBackground, type LocalAlbumArtworkBackground } from './artwork-background.js'
import type { LocalAlbumArtworkReadResult, LocalAlbumNameEnhancementFact } from './types.js'
import type { LocalAlbumLyricsInventory, LocalAlbumLibraryOrganization } from './sql-types.js'
import { MOBILE_PLAYBACK_ACTIVITY_LEASE_MS, MOBILE_PLAYBACK_ACTIVITY_MAX_LEASES } from '../../mobile/types.js'

/** 原 Owner 生命周期内组合；Main 只解码副本，许可与源 FD 始终由原作者收口。 */
export function createLocalAlbumOwnerRuntime(options: {
  firstPageFile?: string
  mobileSqlWorker?: MobileSqlWorkerOptions
  repository: CollectionRepository; projection?: DatasetProjectionPort; datasetId?: string; assertCurrent(): void
  assertReadActive?(): void
  readRootViews(): Promise<readonly LocalRootView[]>
  nameEnhancements?: { revision(): string; read(): readonly LocalAlbumNameEnhancementFact[] }
  privateLyrics?: (trackId: string) => string | null
  lyricsInventory?: LocalAlbumLyricsInventory
  readLibraryOrganizations?(): readonly LocalAlbumLibraryOrganization[]
  isBackfillBusy?(): boolean
}) {
  const artwork = createLocalAlbumArtworkReader(options)
  let background: LocalAlbumArtworkBackground | undefined
  let foregroundReads = 0, foregroundQuietUntilMs = 0
  let playbackReads = 0, playbackQuietUntilMs = 0
  // 前台目录查询只短暂让路，后台补齐在最后一段音频传输结束后再等完整静默期。
  const playbackIdle = playbackIdleWindow()
  let artworkBackgroundQuietUntilMs = 0
  let closed = false
  const controlLeases = new Map<string, { release(): void; timer: ReturnType<typeof setTimeout> }>()
  // 仅同Owner的RAM调度提示，不授予读权限；旧token只能归还自身一次。
  function beginMobileActivity(): () => void {
    if (closed) return () => {}
    foregroundReads++
    let released = false
    return () => {
      if (released) return
      released = true; foregroundReads--; foregroundQuietUntilMs = performance.now() + 100
    }
  }
  // 连接鉴权、能力核对、首屏和封面是连续的短请求。在请求间隙也让后台封面发现让路。
  // 不占用播放通道，也不替代扫描和来源许可。已进入后台读口的任务照常收口。
  function beginMobileRequest(): () => void {
    const release = beginMobileActivity()
    let done = false
    return () => {
      if (done) return
      done = true
      release()
      artworkBackgroundQuietUntilMs = Math.max(artworkBackgroundQuietUntilMs, performance.now() + 2000)
    }
  }
  // 独立于目录自己的foreground标记，避免目录current/revision让本页自锁。
  function beginMobilePlaybackActivity(): () => void {
    if (closed) return () => {}
    const releaseForeground = beginMobileActivity()
    playbackReads++
    playbackIdle.note()
    background?.yieldToPlayback()
    let released = false
    return () => {
      if (released) return
      released = true; playbackReads--; playbackQuietUntilMs = performance.now() + 100
      playbackIdle.note()
      releaseForeground()
    }
  }
  const isPlaybackBusy = (): boolean => playbackReads > 0 || performance.now() < playbackQuietUntilMs
  // 启动首屏准备完后留一次前台使用窗口。静默期只推迟补图与分析，不伪造音频活动，也不改变修订校验。
  let galleryQuietUntil = 0
  const deferGalleryWriters = (ms: number) => { galleryQuietUntil = Math.max(galleryQuietUntil, performance.now() + ms) }
  const deferBackground = (): boolean => playbackReads > 0 || playbackIdle.busy() || performance.now() < galleryQuietUntil
  async function foreground<T>(read: () => Promise<T>): Promise<T> {
    const release = beginMobileActivity()
    try { return await read() }
    finally { release() }
  }
  function foregroundSync<T>(read: () => T): T {
    const release = beginMobileActivity()
    try { return read() }
    finally { release() }
  }
  function endMobileControlActivity(leaseId: string): void {
    const lease = controlLeases.get(leaseId)
    if (!lease) return
    controlLeases.delete(leaseId); clearTimeout(lease.timer); lease.release()
  }
  function beginMobileControlActivity(): string | null {
    if (closed || controlLeases.size >= MOBILE_PLAYBACK_ACTIVITY_MAX_LEASES) return null
    const leaseId = randomUUID(), release = beginMobilePlaybackActivity()
    // Main断开或ACK丢失也只暂缓后台；期限不续租，不建立任何持久回执。
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      timer = setTimeout(() => endMobileControlActivity(leaseId), MOBILE_PLAYBACK_ACTIVITY_LEASE_MS)
      timer.unref(); controlLeases.set(leaseId, { release, timer }); return leaseId
    } catch {
      if (timer) clearTimeout(timer)
      release(); return null
    }
  }
  const acceptedSources = new WeakMap<LocalAlbumArtworkReadResult, Awaited<ReturnType<typeof artwork.readSources>>>()
  const service = createLocalAlbumOwnerService({
    ...(options.mobileSqlWorker ? { mobileSqlWorker: options.mobileSqlWorker } : {}), ...options,
    readCachedArtwork: request => artwork.readCached(request),
    readPreparedArtwork: request => artwork.persistedState(request) === 'available',
    savedArtworkInventory: { revision: () => artwork.cacheRevision(), read: (albumKey, rootId) => artwork.cachedState(albumKey, rootId), readProjected: projection => artwork.cachedStateProjected(projection) },
    withArtworkInventoryRead: read => artwork.withInventoryRead(read),
    async readArtwork(request, context) {
      const sources = await artwork.readSources({ request, context }, randomUUID(), context.readSignal, context.readDeadlineAtMs, context.readPurpose === 'background' ? 'background' : 'display')
      context.readSignal?.throwIfAborted()
      options.assertCurrent()
      if (sources.image) {
        const result = { image: sources.image, status: 'ready' as const, ...(sources.grid ? { grid: sources.grid } : {}) }
        acceptedSources.set(result, sources); return result
      }
      if (sources.copies.status === 'source-unavailable') return { image: null, status: 'source-unavailable' }
      if (!sources.copies.items.length) return { image: null, status: 'ready' }
      if (!options.projection) throw new Error('封面规范化服务尚未就绪。')
      const result = await options.projection.call('normalizeLocalAlbumArtwork', { copies: sources.copies }, {
        ...(context.readDeadlineAtMs === undefined ? {} : { deadlineAtMs: context.readDeadlineAtMs }),
        ...(context.readSignal ? { signal: context.readSignal } : {}),
      })
      context.readSignal?.throwIfAborted()
      options.assertCurrent(); if (result.image) acceptedSources.set(result, sources); return result
    },
    async acceptArtwork(_request, context, result, seal) {
      const sources = acceptedSources.get(result); acceptedSources.delete(result)
      if (sources && result.image) await artwork.retainDisplay(sources, result.image, () => { context.readSignal?.throwIfAborted(); seal() }, result.grid)
    },
  })
  const { privateBackgroundCandidates, isCompactWarm, isDesktopWarming, warmDesktop, stopDesktop, ...publicService } = service
  // 自动目录分页保持只读，不能把每张离屏专辑都写成前台优先任务。
  // Core独立发现并落盘；真实前台getArtwork继续沿原display读取许可。
  const localAlbums = { ...publicService,
    privateMobile: {
      ...(service.privateMobile.cachedArtwork ? { cachedArtwork: (...args: Parameters<NonNullable<typeof service.privateMobile.cachedArtwork>>) =>
        foregroundSync(() => service.privateMobile.cachedArtwork!(...args)) } : {}),
      ...(service.privateMobile.prepare ? { prepare: () => foreground(() => service.privateMobile.prepare!()) } : {}),
      ...(service.privateMobile.isPrepared ? { isPrepared: () => service.privateMobile.isPrepared!() } : {}),
      ...(service.privateMobile.memberIdentity ? { memberIdentity: (...args: Parameters<NonNullable<typeof service.privateMobile.memberIdentity>>) => foregroundSync(() => service.privateMobile.memberIdentity!(...args)) } : {}),
      ...(service.privateMobile.structure ? { structure: (...args: Parameters<NonNullable<typeof service.privateMobile.structure>>) => foreground(() => service.privateMobile.structure!(...args)) } : {}),
      ...(service.privateMobile.indexRead ? { indexRead: (...args: Parameters<NonNullable<typeof service.privateMobile.indexRead>>) => foreground(() => service.privateMobile.indexRead!(...args)) } : {}),
      refresh: () => foreground(() => service.privateMobile.refresh()),
      read: (...args: Parameters<typeof service.privateMobile.read>) => foreground(() => service.privateMobile.read(...args)),
      current: (...args: Parameters<typeof service.privateMobile.current>) => foregroundSync(() => service.privateMobile.current(...args)),
      revision: () => foregroundSync(() => service.privateMobile.revision()),
      ...(service.privateMobile.allGroups ? { allGroups: () => foregroundSync(() => service.privateMobile.allGroups!()) } : {}),
    },
    queryAlbums: (...args: Parameters<typeof service.queryAlbums>) => args[1]?.purpose === 'background'
      ? service.queryAlbums(...args) : foreground(() => service.queryAlbums(...args)),
    queryVersionedAlbums: (...args: Parameters<typeof service.queryVersionedAlbums>) => foreground(async () => {
      const page = await service.queryVersionedAlbums(...args)
      // 一次主动打开给浏览和点歌留时间。自动翻页只覆盖相邻请求的短间隙。
      if (args[1]?.purpose !== 'background') deferGalleryWriters(args[0].offset === 0 ? 30_000 : 1_000)
      return page
    }),
    async queryAlbumTracks(...args: Parameters<typeof service.queryAlbumTracks>) {
      // 进入专辑到首曲点播之间，不要刚返回曲目就让后台分析抢走资料库。
      const release = beginMobilePlaybackActivity()
      try { return await service.queryAlbumTracks(...args) }
      finally { release() }
    },
    async inspectPlaybackAlbum(...args: Parameters<typeof service.inspectPlaybackAlbum>) {
      const release = beginMobilePlaybackActivity()
      try { return await service.inspectPlaybackAlbum(...args) }
      finally { release() }
    },
    inspectAlbum: (...args: Parameters<typeof service.inspectAlbum>) => foreground(() => service.inspectAlbum(...args)),
    getArtwork: (...args: Parameters<typeof service.getArtwork>) => args[1]?.purpose === 'background'
      ? service.getArtwork(...args) : foreground(() => {
        // 仅已证明的旧CD缺图沿原只读refresh路径重探，避免旧missing观察阻止新发现策略。
        const request = artwork.needsDiscParentReprobe(args[0]) ? { ...args[0], refresh: true as const } : args[0]
        return service.getArtwork(request, args[1])
      }),
  }
  const canBackgroundWarm = Boolean(options.mobileSqlWorker && options.firstPageFile && options.datasetId && options.lyricsInventory)
  async function ensureCompactWarm(signal?: AbortSignal): Promise<void> {
    if (!canBackgroundWarm || isCompactWarm()) return
    await warmDesktop()
    signal?.throwIfAborted()
    if (!isCompactWarm()) throw new LocalAlbumReadError('SNAPSHOT_CHANGED', '音乐库目录分组正在更新，请稍后重试。')
  }
  const queue = options.repository.privateLocalAlbumArtworkQueue
  if (options.datasetId && options.projection && queue) background = createLocalAlbumArtworkBackground({
    datasetId: options.datasetId, queue, assertCurrent: options.assertCurrent,
    isForegroundBusy: () => deferBackground() || foregroundReads > 0 || performance.now() < foregroundQuietUntilMs || performance.now() < artworkBackgroundQuietUntilMs || isDesktopWarming(),
    isBackfillBusy: () => Boolean(options.isBackfillBusy?.()) || isDesktopWarming(),
    async readAdmission(signal) {
      const result = await options.projection!.call('scanReadStatus', {}, { signal })
      if (!isDatasetProjectionResult('scanReadStatus', result)) throw new Error('后台来源准入状态无效。')
      return result.status
    },
    async readRootViews() {
      return (await options.readRootViews()).filter(view => options.repository.localCatalog.privateLibraryManagementRootAvailable(view.root.id))
    },
    readRevision: () => `${options.repository.localCatalog.privateAlbumBrowserRevision()}:${options.repository.localScan.privateAlbumBrowserRevision()}`,
    readRootRevision(rootId) {
      return options.repository.localCatalog.privateRead(db => {
        const rootRow = db.prepare('SELECT data FROM local_catalog_roots WHERE id=?').get(rootId)
        const assets = db.prepare('SELECT coalesce(max(rowid),0) m, count(*) c FROM local_catalog_assets WHERE root_id=?').get(rootId)
        const scanFiles = db.prepare('SELECT coalesce(max(rowid),0) m, count(*) c FROM local_scan_file_state WHERE library_root_id=?').get(rootId)
        const cues = hasLocalScanCueSchema(db)
          ? db.prepare('SELECT coalesce(max(rowid),0) m, count(*) c FROM local_cue_sources WHERE library_root_id=?').get(rootId)
          : undefined
        const batches = db.prepare("SELECT coalesce(max(b.rowid),0) m, count(*) c FROM local_scan_batches b JOIN local_scan_jobs j ON j.id=b.job_id WHERE j.library_root_id=? AND b.phase='committed'").get(rootId)
        const artwork = db.prepare('SELECT coalesce(max(rowid),0) m, count(*) c FROM local_artwork_ledger').get()
        return createHash('sha256').update(JSON.stringify([
          'root-rev-v1',
          rootId,
          rootRow?.data ?? null,
          assets?.m ?? 0, assets?.c ?? 0,
          scanFiles?.m ?? 0, scanFiles?.c ?? 0,
          cues?.m ?? 0, cues?.c ?? 0,
          batches?.m ?? 0, batches?.c ?? 0,
          artwork?.m ?? 0, artwork?.c ?? 0,
        ])).digest('hex')
      })
    },
    readPersistedArtwork: request => artwork.persistedState(request),
    readRootSourceRevision(rootId) {
      const row = options.repository.localCatalog.privateRead(db => {
        const rows = db.prepare("SELECT j.id, j.data FROM local_scan_jobs j WHERE j.dataset_id=? AND j.library_root_id=? AND json_extract(j.data,'$.phase')='completed' AND EXISTS(SELECT 1 FROM local_scan_batches b WHERE b.job_id=j.id AND b.phase='committed') ORDER BY j.rowid DESC LIMIT 64").all(options.datasetId!, rootId)
        for (const candidate of rows) {
          const jobId = String(candidate.id)
          const start = db.prepare("SELECT command_id FROM local_scan_receipts WHERE job_id=? AND operation='start' LIMIT 1").get(jobId)
          if (typeof start?.command_id === 'string' && isIngestCommand(start.command_id)) {
            const first = db.prepare("SELECT request FROM local_scan_receipts WHERE job_id=? AND operation='discover' ORDER BY rowid LIMIT 1").get(jobId)
            if (typeof first?.request === 'string') {
              try {
                const discovery = (JSON.parse(first.request) as { discovery?: { entries?: Array<{ frontier?: string[] }>; frontier?: string[] } }).discovery
                const sampleFrontier = discovery?.entries?.[0]?.frontier ?? discovery?.frontier ?? []
                const tail = sampleFrontier.at(-1)
                let walksRoot = tail === ''
                if (!walksRoot && typeof tail === 'string' && tail.startsWith('~scan-v1/')) {
                  const decoded = JSON.parse(Buffer.from(tail.slice('~scan-v1/'.length), 'base64url').toString('utf8')) as { relative?: unknown }
                  walksRoot = decoded?.relative === ''
                }
                if (!walksRoot) continue
              } catch { /* 无法解析 discover 时保守按完整扫描对待 */ }
            }
          }
          return candidate
        }
        return undefined
      })
      if (!row) return null
      const job: unknown = JSON.parse(String(row.data))
      if (!isScanJobRecord(job)) throw new Error('封面补齐的原扫描批次身份无效。')
      return `${job.jobId}:${job.phase === 'completed' ? 'completed' : 'scanning'}`
    },
    async queryCandidates(request, signal) {
      // 始终复用全库（rootId=null）只读线程预建分组；一旦扫描/写入使缓存失效，立即走子线程 warmDesktop 重建，
      // 严禁在 Dataset Owner 主线程回退单根 compactGroups 造成跨根驱逐抖动并冻住手机心跳。
      await ensureCompactWarm(signal)
      signal.throwIfAborted()
      return privateBackgroundCandidates(request, signal)
    },
    async getArtwork(request, read) {
      // 后台封面任务在全库分组缓存未热时先由只读子线程预热，避免 getArtworkContext 回退同步 compactGroups(null) 阻塞 Owner。
      await ensureCompactWarm(read?.signal)
      read?.signal?.throwIfAborted()
      return service.getArtwork(request, read)
    },
  })
  return { localAlbums, artwork, background, isDesktopWarming, warmDesktop, stopDesktop, deferGalleryWriters, beginMobileActivity, beginMobileRequest, beginMobilePlaybackActivity, isPlaybackBusy, deferBackground, beginMobileControlActivity, endMobileControlActivity,
    async close() {
      closed = true
      for (const leaseId of controlLeases.keys()) endMobileControlActivity(leaseId)
      await Promise.all([stopDesktop(), service.privateMobile.closeStructure?.(), service.privateMobile.closeIndex?.()]); await background?.close(); await artwork.close(); localAlbums.close()
    },
  }
}
