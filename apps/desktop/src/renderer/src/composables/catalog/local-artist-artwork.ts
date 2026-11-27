import type {
  ArtistSearchCatalogPublicApi,
  LocalAlbumArtworkReply,
  LocalAlbumArtworkRequest,
  LocalAlbumSummary,
  LocalArtistAlbumsPage,
  LocalArtistSummary,
} from '@music-bridge/contracts'

export interface LocalArtistArtworkPort {
  listArtistAlbums: ArtistSearchCatalogPublicApi['listArtistAlbums']
  getLocalAlbumArtwork: (request: LocalAlbumArtworkRequest) => Promise<LocalAlbumArtworkReply>
}

export interface LocalArtistArtworkLoaderOptions {
  port: () => LocalArtistArtworkPort | undefined
  maxEntries?: number
  maxConcurrency?: number
}

export interface LocalArtistArtworkLoader {
  peek(artist: LocalArtistSummary): string | null | undefined
  load(artist: LocalArtistSummary, isActive: () => boolean): Promise<string | null | undefined>
  clear(): void
}

const DEFAULT_MAX_ENTRIES = 512
const DEFAULT_MAX_CONCURRENCY = 4
const ALBUM_SCAN_LIMIT = 6
const MAX_CANDIDATE_ATTEMPTS = 2

export function localArtistArtworkCacheKey(artist: Pick<LocalArtistSummary, 'id' | 'albumCount' | 'trackCount'>): string {
  return `${artist.id}:${artist.albumCount}:${artist.trackCount}`
}

/** 优先选择已有可用封面的专辑，过滤已明确缺失封面的专辑，最多尝试前 2 张候选。 */
export function pickRepresentativeLocalAlbums(albums: readonly LocalAlbumSummary[]): LocalAlbumSummary[] {
  const preferred: LocalAlbumSummary[] = []
  const unknown: LocalAlbumSummary[] = []
  for (const album of albums) {
    if (album.artworkState === 'missing') continue
    if (album.artworkAvailable || album.artworkState === 'available') preferred.push(album)
    else unknown.push(album)
  }
  return [...preferred, ...unknown].slice(0, MAX_CANDIDATE_ATTEMPTS)
}

export function createLocalArtistArtworkLoader(options: LocalArtistArtworkLoaderOptions): LocalArtistArtworkLoader {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
  const cache = new Map<string, string | null>()
  const inflight = new Map<string, Promise<string | null | undefined>>()
  const queue: Array<() => void> = []
  let activeCount = 0
  let epoch = 0

  function readCache(key: string): string | null | undefined {
    if (!cache.has(key)) return undefined
    const value = cache.get(key)!
    cache.delete(key)
    cache.set(key, value)
    return value
  }

  function writeCache(key: string, value: string | null, writeEpoch: number): void {
    if (writeEpoch !== epoch) return
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
  }

  function runBounded<T>(isActive: () => boolean, task: () => Promise<T>): Promise<T | undefined> {
    if (!isActive()) return Promise.resolve(undefined)
    return new Promise<T | undefined>((resolve, reject) => {
      const execute = () => {
        if (!isActive()) {
          resolve(undefined)
          return
        }
        activeCount++
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            activeCount--
            const next = queue.shift()
            if (next) next()
          })
      }
      if (activeCount < maxConcurrency) execute()
      else queue.push(execute)
    })
  }

  async function tryRelation(
    port: LocalArtistArtworkPort,
    artistId: string,
    relation: 'albums' | 'appearsOn',
    isActive: () => boolean,
    readEpoch: number,
  ): Promise<{ url?: string; transient: boolean; aborted: boolean }> {
    if (!isActive() || readEpoch !== epoch) return { transient: false, aborted: true }
    let page: LocalArtistAlbumsPage
    try {
      page = await port.listArtistAlbums({ artistId, relation, offset: 0, limit: ALBUM_SCAN_LIMIT })
    } catch {
      return { transient: true, aborted: false }
    }
    if (!isActive() || readEpoch !== epoch) return { transient: false, aborted: true }
    const candidates = pickRepresentativeLocalAlbums(page.items)
    let transient = false
    for (const album of candidates) {
      if (!isActive() || readEpoch !== epoch) return { transient, aborted: true }
      try {
        const reply = await port.getLocalAlbumArtwork({
          albumKey: album.id,
          rootId: album.rootId,
          editionId: album.editionId,
          representativeTrackId: album.representativeTrackId,
          revision: album.revision,
          variant: 'grid',
        })
        if (readEpoch !== epoch) return { transient, aborted: true }
        const dataUrl = reply.grid?.dataUrl ?? reply.image?.display.dataUrl
        if (dataUrl) return { url: dataUrl, transient: false, aborted: false }
        if (reply.status === 'source-unavailable') transient = true
      } catch {
        transient = true
      }
    }
    return { transient, aborted: false }
  }

  return {
    peek(artist) {
      return readCache(localArtistArtworkCacheKey(artist))
    },
    async load(artist, isActive) {
      const key = localArtistArtworkCacheKey(artist)
      const cached = readCache(key)
      if (cached !== undefined) return cached
      const existing = inflight.get(key)
      if (existing) return existing
      const port = options.port()
      if (!port) return undefined
      const readEpoch = epoch
      const task = runBounded(isActive, async () => {
        const cachedAfterWait = readCache(key)
        if (cachedAfterWait !== undefined) return cachedAfterWait
        if (!isActive() || readEpoch !== epoch) return undefined
        let transient = false
        if (artist.albumCount > 0) {
          const own = await tryRelation(port, artist.id, 'albums', isActive, readEpoch)
          if (own.url) {
            writeCache(key, own.url, readEpoch)
            return own.url
          }
          if (own.aborted) return undefined
          transient = transient || own.transient
        }
        if (artist.trackCount > 0) {
          const appears = await tryRelation(port, artist.id, 'appearsOn', isActive, readEpoch)
          if (appears.url) {
            writeCache(key, appears.url, readEpoch)
            return appears.url
          }
          if (appears.aborted) return undefined
          transient = transient || appears.transient
        }
        if (!transient) {
          writeCache(key, null, readEpoch)
          return null
        }
        return undefined
      })
      inflight.set(key, task)
      void task.finally(() => {
        if (inflight.get(key) === task) inflight.delete(key)
      })
      return task
    },
    clear() {
      epoch++
      cache.clear()
      inflight.clear()
    },
  }
}

let sharedLoader: LocalArtistArtworkLoader | undefined

export function getSharedLocalArtistArtworkLoader(): LocalArtistArtworkLoader {
  sharedLoader ??= createLocalArtistArtworkLoader({
    port: () => {
      if (typeof window === 'undefined') return undefined
      const catalog = window.musicBridgeCatalog
      const bridge = window.musicBridge
      if (!catalog?.listArtistAlbums || !bridge?.getLocalAlbumArtwork) return undefined
      return {
        listArtistAlbums: request => catalog.listArtistAlbums(request),
        getLocalAlbumArtwork: request => bridge.getLocalAlbumArtwork(request),
      }
    },
  })
  return sharedLoader
}

export function clearSharedLocalArtistArtworkCache(): void {
  sharedLoader?.clear()
}
