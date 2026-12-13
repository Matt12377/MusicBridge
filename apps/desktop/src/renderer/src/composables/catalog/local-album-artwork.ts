import type {
  LocalAlbumArtworkReply,
  LocalAlbumArtworkRequest,
  LocalAlbumSummary,
} from '@music-bridge/contracts'

export type ResolvedCatalogLocalAlbumArtwork =
  | { status: 'ready'; url: string }
  | { status: 'missing' }

export interface CatalogLocalAlbumArtworkPort {
  getLocalAlbumArtwork: (request: LocalAlbumArtworkRequest) => Promise<LocalAlbumArtworkReply>
}

export interface CatalogLocalAlbumArtworkLoaderOptions {
  port: () => CatalogLocalAlbumArtworkPort | undefined
  maxEntries?: number
  maxBytes?: number
  maxConcurrency?: number
  maxSourceConcurrency?: number
  retryDelaysMs?: readonly number[]
}

export interface CatalogLocalAlbumArtworkLoader {
  peek(album: LocalAlbumSummary): ResolvedCatalogLocalAlbumArtwork | undefined
  load(album: LocalAlbumSummary, isActive: () => boolean): Promise<ResolvedCatalogLocalAlbumArtwork | undefined>
  clear(albumKey?: string | null): void
  subscribeInvalidation(listener: (albumKey: string | null) => void): () => void
}

const DEFAULT_MAX_ENTRIES = 320
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024
const DEFAULT_MAX_CONCURRENCY = 6
// 与本地曲库浏览器及 Core 显示读许可上限保持一致，防止搜索专辑墙首屏同时冲刷导致 source-unavailable。
const DEFAULT_MAX_SOURCE_CONCURRENCY = 2
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [250, 600, 1200, 2400]

export function localAlbumArtworkCacheKey(
  album: Pick<LocalAlbumSummary, 'rootId' | 'id' | 'editionId' | 'representativeTrackId' | 'revision'>,
): string {
  return JSON.stringify([album.rootId, album.id, album.editionId, album.representativeTrackId, album.revision])
}

interface CacheEntry {
  readonly albumKey: string
  readonly value: ResolvedCatalogLocalAlbumArtwork
  readonly bytes: number
}

interface InflightEntry {
  readonly albumKey: string
  readonly waiters: Set<() => boolean>
  invalidated: boolean
  promise: Promise<ResolvedCatalogLocalAlbumArtwork | undefined>
}

interface QueueJob {
  readonly prepared: boolean
  readonly hasActiveWaiter: () => boolean
  readonly run: () => void
  readonly cancel: () => void
}

export function createCatalogLocalAlbumArtworkLoader(
  options: CatalogLocalAlbumArtworkLoaderOptions,
): CatalogLocalAlbumArtworkLoader {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
  const maxBytes = Math.max(64 * 1024, options.maxBytes ?? DEFAULT_MAX_BYTES)
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
  const maxSourceConcurrency = Math.max(1, Math.min(maxConcurrency, options.maxSourceConcurrency ?? DEFAULT_MAX_SOURCE_CONCURRENCY))
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS

  const cache = new Map<string, CacheEntry>()
  const inflight = new Map<string, InflightEntry>()
  const queue: QueueJob[] = []
  const invalidationListeners = new Set<(albumKey: string | null) => void>()

  let cachedBytes = 0
  let activeCount = 0
  let activeSourceCount = 0
  let epoch = 0

  function readCache(key: string): ResolvedCatalogLocalAlbumArtwork | undefined {
    const entry = cache.get(key)
    if (!entry) return undefined
    cache.delete(key)
    cache.set(key, entry)
    return entry.value
  }

  function writeCache(key: string, albumKey: string, value: ResolvedCatalogLocalAlbumArtwork): void {
    const bytes = value.status === 'ready' ? value.url.length * 2 : 0
    if (bytes > maxBytes) return
    const existing = cache.get(key)
    if (existing) {
      cachedBytes -= existing.bytes
      cache.delete(key)
    }
    cache.set(key, { albumKey, value, bytes })
    cachedBytes += bytes
    while (cache.size > maxEntries || cachedBytes > maxBytes) {
      const oldestKey = cache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = cache.get(oldestKey)
      cache.delete(oldestKey)
      if (oldest) cachedBytes -= oldest.bytes
    }
  }

  function pump(): void {
    // 先清理已离屏的排队任务，避免快速滚动时旧卡片堵住当前视口封面。
    for (let index = queue.length - 1; index >= 0; index--) {
      if (!queue[index]!.hasActiveWaiter()) {
        const [dropped] = queue.splice(index, 1)
        dropped!.cancel()
      }
    }
    while (activeCount < maxConcurrency && queue.length > 0) {
      const nextIndex = queue.findIndex(job => job.prepared || activeSourceCount < maxSourceConcurrency)
      if (nextIndex < 0) break
      const [job] = queue.splice(nextIndex, 1)
      if (!job!.hasActiveWaiter()) {
        job!.cancel()
        continue
      }
      job!.run()
    }
  }

  function runBounded<T>(
    prepared: boolean,
    hasActiveWaiter: () => boolean,
    task: () => Promise<T>,
  ): Promise<T | undefined> {
    if (!hasActiveWaiter()) return Promise.resolve(undefined)
    return new Promise<T | undefined>((resolve, reject) => {
      const execute = () => {
        if (!hasActiveWaiter()) {
          resolve(undefined)
          return
        }
        activeCount++
        if (!prepared) activeSourceCount++
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            activeCount--
            if (!prepared) activeSourceCount--
            pump()
          })
      }
      queue.push({
        prepared,
        hasActiveWaiter,
        run: execute,
        cancel: () => resolve(undefined),
      })
      pump()
    })
  }

  function sleep(delayMs: number): Promise<void> {
    if (delayMs <= 0) return Promise.resolve()
    return new Promise(resolve => { setTimeout(resolve, delayMs) })
  }

  return {
    peek(album) {
      if (album.artworkState === 'missing') return { status: 'missing' }
      return readCache(localAlbumArtworkCacheKey(album))
    },

    async load(album, isActive) {
      if (album.artworkState === 'missing') return { status: 'missing' }
      const key = localAlbumArtworkCacheKey(album)
      const cached = readCache(key)
      if (cached !== undefined) return cached

      const existing = inflight.get(key)
      if (existing && !existing.invalidated) {
        existing.waiters.add(isActive)
        return existing.promise
      }

      const port = options.port()
      if (!port) return undefined

      const readEpoch = epoch
      const prepared = album.artworkPrepared === true
      const entry: InflightEntry = {
        albumKey: album.id,
        waiters: new Set([isActive]),
        invalidated: false,
        promise: Promise.resolve(undefined),
      }
      const hasActiveWaiter = (): boolean => {
        if (entry.invalidated || readEpoch !== epoch) return false
        for (const check of entry.waiters) {
          if (check()) return true
        }
        return false
      }

      const task = (async (): Promise<ResolvedCatalogLocalAlbumArtwork | undefined> => {
        for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
          if (!hasActiveWaiter()) return undefined
          const cachedBeforeAttempt = readCache(key)
          if (cachedBeforeAttempt !== undefined) return cachedBeforeAttempt

          let reply: LocalAlbumArtworkReply | undefined
          let transientFailure = false
          try {
            reply = await runBounded(prepared, hasActiveWaiter, () => port.getLocalAlbumArtwork({
              albumKey: album.id,
              rootId: album.rootId,
              editionId: album.editionId,
              representativeTrackId: album.representativeTrackId,
              revision: album.revision,
              variant: 'grid',
            }))
          } catch {
            transientFailure = true
          }

          if (entry.invalidated || readEpoch !== epoch) return undefined
          if (!transientFailure && reply === undefined) return undefined

          if (!transientFailure && reply) {
            if (reply.status === 'source-unavailable') {
              transientFailure = true
            } else {
              const url = reply.grid?.dataUrl ?? reply.image?.display.dataUrl
              const resolved: ResolvedCatalogLocalAlbumArtwork = url
                ? { status: 'ready', url }
                : { status: 'missing' }
              writeCache(key, album.id, resolved)
              return resolved
            }
          }

          // 仅对许可竞争/短暂不可用做有限退避重试；重试前释放并发槽位，离屏后立即停止。
          if (!transientFailure || attempt >= retryDelaysMs.length || !hasActiveWaiter()) {
            return undefined
          }
          await sleep(retryDelaysMs[attempt]!)
        }
        return undefined
      })()

      entry.promise = task
      inflight.set(key, entry)
      void task.finally(() => {
        if (inflight.get(key) === entry) inflight.delete(key)
      })
      return task
    },

    clear(albumKey = null) {
      const target = typeof albumKey === 'string' && albumKey.trim() ? albumKey : null
      if (target) {
        for (const [key, entry] of [...cache.entries()]) {
          if (entry.albumKey === target) {
            cache.delete(key)
            cachedBytes -= entry.bytes
          }
        }
        for (const [key, entry] of [...inflight.entries()]) {
          if (entry.albumKey === target) {
            entry.invalidated = true
            inflight.delete(key)
          }
        }
      } else {
        epoch++
        cache.clear()
        cachedBytes = 0
        for (const entry of inflight.values()) entry.invalidated = true
        inflight.clear()
      }
      for (const listener of [...invalidationListeners]) {
        try { listener(target) } catch { /* 单组件监听异常不影响其他封面失效通知。 */ }
      }
    },

    subscribeInvalidation(listener) {
      invalidationListeners.add(listener)
      return () => { invalidationListeners.delete(listener) }
    },
  }
}

let sharedAlbumLoader: CatalogLocalAlbumArtworkLoader | undefined

export function getSharedCatalogLocalAlbumArtworkLoader(): CatalogLocalAlbumArtworkLoader {
  sharedAlbumLoader ??= createCatalogLocalAlbumArtworkLoader({
    port: () => {
      if (typeof window === 'undefined') return undefined
      const bridge = window.musicBridge
      if (!bridge?.getLocalAlbumArtwork) return undefined
      return {
        getLocalAlbumArtwork: request => bridge.getLocalAlbumArtwork(request),
      }
    },
  })
  return sharedAlbumLoader
}

export function clearSharedCatalogLocalAlbumArtworkCache(albumKey?: string | null): void {
  sharedAlbumLoader?.clear(albumKey)
}
