import type {
  ArtistSearchCatalogPublicApi,
  ArtistSummary,
  LocalAlbumArtworkReply,
  LocalAlbumArtworkRequest,
  LocalAlbumSummary,
  LocalArtistAlbumsPage,
  LocalArtistSummary,
  Page,
  PageRequest,
  RoonLibraryPage,
} from '@music-bridge/contracts'
import { roonArtworkCache, type RoonArtworkLease } from '../../roon-artwork-cache.js'
import { readPublicIpcErrorCode } from '../../roonLibraryMessages.js'

export type ResolvedLocalArtistArtwork =
  | { kind: 'roon'; reference: string }
  | { kind: 'url'; url: string }
  | { kind: 'none' }

export interface LocalArtistArtworkStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface LocalArtistArtworkPort {
  listArtistAlbums: ArtistSearchCatalogPublicApi['listArtistAlbums']
  getLocalAlbumArtwork: (request: LocalAlbumArtworkRequest) => Promise<LocalAlbumArtworkReply>
  listRoonArtists?: (page: PageRequest) => Promise<RoonLibraryPage>
  searchRoonArtists?: (query: string, page: PageRequest) => Promise<RoonLibraryPage>
  acquireRoonArtwork?: (reference: string, signal: AbortSignal) => Promise<RoonArtworkLease>
  searchNeteaseArtists?: (query: string, page: PageRequest) => Promise<Page<ArtistSummary>>
}

export interface LocalArtistArtworkLoaderOptions {
  port: () => LocalArtistArtworkPort | undefined
  storage?: LocalArtistArtworkStorage | null
  now?: () => number
  maxEntries?: number
  maxConcurrency?: number
}

export interface LocalArtistArtworkLoader {
  peek(artist: LocalArtistSummary): ResolvedLocalArtistArtwork | undefined
  load(artist: LocalArtistSummary, isActive: () => boolean): Promise<ResolvedLocalArtistArtwork | undefined>
  clear(scope?: 'all' | 'local' | 'roon' | 'netease'): void
}

const DEFAULT_MAX_ENTRIES = 512
const DEFAULT_MAX_CONCURRENCY = 3
const ALBUM_SCAN_LIMIT = 6
const MAX_CANDIDATE_ATTEMPTS = 2
const ROON_INDEX_PAGE_SIZE = 100
const ROON_INDEX_MAX_PAGES = 15
const ROON_UNAVAILABLE_COOLDOWN_MS = 30_000
const ROON_PROBE_TIMEOUT_MS = 6_000
const PORTRAIT_STORAGE_KEY = 'musicbridge.localArtistPortraits.v1'
const PORTRAIT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const PORTRAIT_STORAGE_MAX_ENTRIES = 512

const ROON_DISCONNECTED_CODES = new Set([
  'ROON_NOT_PAIRED',
  'ROON_CORE_NOT_CONNECTED',
  'ROON_LIBRARY_UNAVAILABLE',
])
const NETEASE_AUTH_CODES = new Set(['AUTH_REQUIRED', 'AUTH_EXPIRED'])

// 网易云默认无头像灰色剪影占位图，不能当成真实人物肖像。
const NETEASE_PLACEHOLDER_PATTERNS = [
  /\/5639395138885805\.jpg(?:\?|$)/iu,
  /\/109951165647004069\.jpg(?:\?|$)/iu,
  /\/img1v1_0\.jpg(?:\?|$)/iu,
]

export function normalizeArtistPortraitKey(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('und')
}

export function isUsablePortraitUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url || url.length > 4096) return false
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false
  } catch {
    return false
  }
  return !NETEASE_PLACEHOLDER_PATTERNS.some(pattern => pattern.test(url))
}

/** 提取用于匹配 Roon / 网易云真实头像的规范名称候选，过滤纯问号/乱码符号。 */
export function extractArtistLookupCandidates(rawName: string): string[] {
  const trimmed = rawName.trim()
  if (!trimmed) return []
  const meaningful = trimmed.replace(/[\s?&/\\\-_.,·|~!@#$%^*+=()[\]{}【】（）'"`<>:;]/gu, '')
  if (!meaningful) return []

  const rawCandidates: string[] = []
  const strippedPromo = trimmed.replace(/^(?:\[[^\]]{1,80}\]|【[^】]{1,80}】)\s*/u, '').trim()
  if (strippedPromo && strippedPromo !== trimmed) rawCandidates.push(strippedPromo)
  rawCandidates.push(trimmed)

  const base = strippedPromo || trimmed
  const paren = base.match(/^(.+?)\s*[（(]([^()（）]{1,64})[）)]\s*$/u)
  if (paren) {
    const outer = paren[1]?.trim()
    const inner = paren[2]?.trim()
    if (outer) rawCandidates.push(outer)
    if (inner) rawCandidates.push(inner)
  }

  const seen = new Set<string>()
  const result: string[] = []
  for (const candidate of rawCandidates) {
    const key = normalizeArtistPortraitKey(candidate)
    if (!key || seen.has(key)) continue
    seen.add(key)
    result.push(candidate)
    if (result.length >= 3) break
  }
  return result
}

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

interface StoredPortraitEntry { url: string; savedAtMs: number }

function readPersistedPortraits(storage: LocalArtistArtworkStorage | null | undefined, now: () => number): Map<string, StoredPortraitEntry> {
  const map = new Map<string, StoredPortraitEntry>()
  if (!storage) return map
  try {
    const raw = storage.getItem(PORTRAIT_STORAGE_KEY)
    if (!raw) return map
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map
    const cutoff = now() - PORTRAIT_TTL_MS
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const entry = value as Record<string, unknown>
      if (isUsablePortraitUrl(entry.url) && typeof entry.savedAtMs === 'number' && Number.isFinite(entry.savedAtMs) && entry.savedAtMs >= cutoff) {
        map.set(key, { url: entry.url, savedAtMs: entry.savedAtMs })
      }
      if (map.size >= PORTRAIT_STORAGE_MAX_ENTRIES) break
    }
  } catch { /* 损坏缓存直接忽略，回退在线读取。 */ }
  return map
}

function writePersistedPortraits(storage: LocalArtistArtworkStorage | null | undefined, map: Map<string, StoredPortraitEntry>): void {
  if (!storage) return
  try {
    while (map.size > PORTRAIT_STORAGE_MAX_ENTRIES) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
    storage.setItem(PORTRAIT_STORAGE_KEY, JSON.stringify(Object.fromEntries(map)))
  } catch { /* 存储不可用或配额满时不影响展示。 */ }
}

interface RoonIndexEntry { reference: string; hasExplicitArtwork: boolean }
interface RoonArtistIndex { entries: Map<string, RoonIndexEntry>; complete: boolean }

export function createLocalArtistArtworkLoader(options: LocalArtistArtworkLoaderOptions): LocalArtistArtworkLoader {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
  const now = options.now ?? Date.now
  const cache = new Map<string, ResolvedLocalArtistArtwork>()
  const inflight = new Map<string, Promise<ResolvedLocalArtistArtwork | undefined>>()
  const persistedPortraits = readPersistedPortraits(options.storage, now)
  const queue: Array<() => void> = []
  let activeCount = 0
  let epoch = 0
  let roonEpoch = 0
  let roonIndex: RoonArtistIndex | undefined
  let roonIndexFlight: Promise<RoonArtistIndex | undefined> | undefined
  let roonUnavailableUntil = 0
  let neteaseAuthBlocked = false

  function readCache(key: string): ResolvedLocalArtistArtwork | undefined {
    if (!cache.has(key)) return undefined
    const value = cache.get(key)!
    cache.delete(key)
    cache.set(key, value)
    return value
  }

  function writeCache(key: string, value: ResolvedLocalArtistArtwork, writeEpoch: number): void {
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

  function noteRoonFailure(error: unknown): boolean {
    const code = readPublicIpcErrorCode(error)
    if (code && ROON_DISCONNECTED_CODES.has(code)) {
      roonUnavailableUntil = now() + ROON_UNAVAILABLE_COOLDOWN_MS
      return true
    }
    return false
  }

  async function ensureRoonIndex(port: LocalArtistArtworkPort): Promise<RoonArtistIndex | undefined> {
    if (!port.listRoonArtists || now() < roonUnavailableUntil) return undefined
    if (roonIndex) return roonIndex
    if (roonIndexFlight) return roonIndexFlight
    const captureRoonEpoch = roonEpoch
    const flight = (async (): Promise<RoonArtistIndex | undefined> => {
      const entries = new Map<string, RoonIndexEntry>()
      let offset = 0
      let complete = false
      for (let pageIndex = 0; pageIndex < ROON_INDEX_MAX_PAGES; pageIndex++) {
        if (captureRoonEpoch !== roonEpoch) return undefined
        const page = await port.listRoonArtists!({ offset, limit: ROON_INDEX_PAGE_SIZE })
        if (captureRoonEpoch !== roonEpoch) return undefined
        for (const item of page.items) {
          if (item.kind !== 'artist') continue
          const key = normalizeArtistPortraitKey(item.title)
          if (!key) continue
          const reference = item.artworkReference ?? item.reference
          if (!reference) continue
          const hasExplicitArtwork = Boolean(item.artworkReference)
          const existing = entries.get(key)
          if (!existing || (!existing.hasExplicitArtwork && hasExplicitArtwork)) {
            entries.set(key, { reference, hasExplicitArtwork })
          }
        }
        if (!page.hasMore || !page.items.length) { complete = true; break }
        const nextOffset = page.nextOffset ?? (page.offset + page.items.length)
        if (nextOffset <= offset) { complete = true; break }
        offset = nextOffset
      }
      const built: RoonArtistIndex = { entries, complete }
      if (captureRoonEpoch === roonEpoch) roonIndex = built
      return built
    })().catch(error => {
      noteRoonFailure(error)
      return undefined
    })
    roonIndexFlight = flight
    void flight.finally(() => {
      if (roonIndexFlight === flight) roonIndexFlight = undefined
    })
    return flight
  }

  async function probeRoonPortrait(
    port: LocalArtistArtworkPort,
    reference: string,
    isActive: () => boolean,
    captureRoonEpoch: number,
  ): Promise<boolean> {
    if (!port.acquireRoonArtwork) return true
    if (!isActive() || captureRoonEpoch !== roonEpoch) return false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ROON_PROBE_TIMEOUT_MS)
    try {
      const lease = await port.acquireRoonArtwork(reference, controller.signal)
      // 保留在 roonArtworkCache 的 LRU 中，立即释放本次探测租约由组件接管。
      lease.release()
      return captureRoonEpoch === roonEpoch
    } catch (error) {
      noteRoonFailure(error)
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async function tryRoonPortrait(
    port: LocalArtistArtworkPort,
    candidates: readonly string[],
    isActive: () => boolean,
  ): Promise<{ result?: ResolvedLocalArtistArtwork; transient: boolean; aborted: boolean }> {
    if ((!port.listRoonArtists && !port.searchRoonArtists) || !candidates.length || now() < roonUnavailableUntil) {
      return { transient: false, aborted: false }
    }
    const captureRoonEpoch = roonEpoch
    const candidateKeys = new Set(candidates.map(normalizeArtistPortraitKey))
    let reference: string | undefined
    const index = await ensureRoonIndex(port)
    if (!isActive() || captureRoonEpoch !== roonEpoch) return { transient: false, aborted: true }
    if (index) {
      for (const candidate of candidates) {
        const hit = index.entries.get(normalizeArtistPortraitKey(candidate))
        if (hit) { reference = hit.reference; break }
      }
    }
    if (!reference && port.searchRoonArtists && now() >= roonUnavailableUntil && (!index || !index.complete)) {
      try {
        const page = await port.searchRoonArtists(candidates[0]!, { offset: 0, limit: 8 })
        if (!isActive() || captureRoonEpoch !== roonEpoch) return { transient: false, aborted: true }
        const matched = page.items.find(item => item.kind === 'artist' && candidateKeys.has(normalizeArtistPortraitKey(item.title)) && item.artworkReference)
          ?? page.items.find(item => item.kind === 'artist' && candidateKeys.has(normalizeArtistPortraitKey(item.title)))
        reference = matched?.artworkReference ?? matched?.reference
      } catch (error) {
        noteRoonFailure(error)
        return { transient: false, aborted: false }
      }
    }
    if (!reference) return { transient: false, aborted: false }
    const available = await probeRoonPortrait(port, reference, isActive, captureRoonEpoch)
    if (!isActive() || captureRoonEpoch !== roonEpoch) return { transient: false, aborted: true }
    if (available) return { result: { kind: 'roon', reference }, transient: false, aborted: false }
    return { transient: false, aborted: false }
  }

  async function tryNeteasePortrait(
    port: LocalArtistArtworkPort,
    candidates: readonly string[],
    isActive: () => boolean,
    readEpoch: number,
  ): Promise<{ result?: ResolvedLocalArtistArtwork; transient: boolean; aborted: boolean }> {
    if (!candidates.length) return { transient: false, aborted: false }
    // 先查跨重启持久化缓存（7天 TTL）。
    const cutoff = now() - PORTRAIT_TTL_MS
    for (const candidate of candidates) {
      const key = normalizeArtistPortraitKey(candidate)
      const stored = persistedPortraits.get(key)
      if (stored && stored.savedAtMs >= cutoff && isUsablePortraitUrl(stored.url)) {
        return { result: { kind: 'url', url: stored.url }, transient: false, aborted: false }
      }
    }
    if (!port.searchNeteaseArtists || neteaseAuthBlocked) return { transient: false, aborted: false }
    const candidateKeys = new Set(candidates.map(normalizeArtistPortraitKey))
    for (const candidate of candidates.slice(0, 2)) {
      if (!isActive() || readEpoch !== epoch) return { transient: false, aborted: true }
      try {
        const page = await port.searchNeteaseArtists(candidate, { offset: 0, limit: 8 })
        if (!isActive() || readEpoch !== epoch) return { transient: false, aborted: true }
        const matched = page.items.find(item => candidateKeys.has(normalizeArtistPortraitKey(item.name)) && isUsablePortraitUrl(item.artworkUrl))
        if (matched && isUsablePortraitUrl(matched.artworkUrl)) {
          const entry: StoredPortraitEntry = { url: matched.artworkUrl, savedAtMs: now() }
          persistedPortraits.set(normalizeArtistPortraitKey(candidate), entry)
          persistedPortraits.set(normalizeArtistPortraitKey(matched.name), entry)
          writePersistedPortraits(options.storage, persistedPortraits)
          return { result: { kind: 'url', url: matched.artworkUrl }, transient: false, aborted: false }
        }
      } catch (error) {
        const code = readPublicIpcErrorCode(error)
        if (code && NETEASE_AUTH_CODES.has(code)) {
          neteaseAuthBlocked = true
          return { transient: true, aborted: false }
        }
        return { transient: true, aborted: false }
      }
    }
    return { transient: false, aborted: false }
  }

  async function tryLocalOwnAlbum(
    port: LocalArtistArtworkPort,
    artist: LocalArtistSummary,
    isActive: () => boolean,
    readEpoch: number,
  ): Promise<{ result?: ResolvedLocalArtistArtwork; transient: boolean; aborted: boolean }> {
    // 仅在 Roon 与网易云均无人物头像时，对自有专辑（albumCount > 0）回退本地专辑封面；
    // 零自有专辑的合辑参与条目不再贴无关合辑封面，避免误导。
    if (artist.albumCount <= 0) return { transient: false, aborted: false }
    if (!isActive() || readEpoch !== epoch) return { transient: false, aborted: true }
    let page: LocalArtistAlbumsPage
    try {
      page = await port.listArtistAlbums({ artistId: artist.id, relation: 'albums', offset: 0, limit: ALBUM_SCAN_LIMIT })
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
        if (dataUrl) return { result: { kind: 'url', url: dataUrl }, transient: false, aborted: false }
        if (reply.status === 'source-unavailable') transient = true
      } catch {
        transient = true
      }
    }
    return { transient, aborted: false }
  }

  return {
    peek(artist) {
      const hit = readCache(localArtistArtworkCacheKey(artist))
      if (hit !== undefined) return hit
      const candidates = extractArtistLookupCandidates(artist.name)
      const cutoff = now() - PORTRAIT_TTL_MS
      for (const candidate of candidates) {
        const stored = persistedPortraits.get(normalizeArtistPortraitKey(candidate))
        if (stored && stored.savedAtMs >= cutoff && isUsablePortraitUrl(stored.url)) {
          return { kind: 'url', url: stored.url }
        }
      }
      return undefined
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
        const candidates = extractArtistLookupCandidates(artist.name)
        let transient = false

        // 1. 优先匹配 Roon 艺术家真实肖像头像
        const roon = await tryRoonPortrait(port, candidates, isActive)
        if (roon.result) {
          writeCache(key, roon.result, readEpoch)
          return roon.result
        }
        if (roon.aborted) return undefined
        transient = transient || roon.transient

        // 2. 其次匹配网易云音乐艺术家真实肖像头像（并持久化缓存）
        const netease = await tryNeteasePortrait(port, candidates, isActive, readEpoch)
        if (netease.result) {
          writeCache(key, netease.result, readEpoch)
          return netease.result
        }
        if (netease.aborted) return undefined
        transient = transient || netease.transient

        // 3. 均无人物肖像时，仅对有自有专辑的艺人回退代表专辑封面
        const album = await tryLocalOwnAlbum(port, artist, isActive, readEpoch)
        if (album.result) {
          writeCache(key, album.result, readEpoch)
          return album.result
        }
        if (album.aborted) return undefined
        transient = transient || album.transient

        if (!transient) {
          const none: ResolvedLocalArtistArtwork = { kind: 'none' }
          writeCache(key, none, readEpoch)
          return none
        }
        return undefined
      })
      inflight.set(key, task)
      void task.finally(() => {
        if (inflight.get(key) === task) inflight.delete(key)
      })
      return task
    },
    clear(scope = 'all') {
      if (scope === 'roon') {
        roonEpoch++
        roonIndex = undefined
        roonIndexFlight = undefined
        roonUnavailableUntil = 0
        for (const [key, value] of [...cache.entries()]) {
          if (value.kind === 'roon' || value.kind === 'none') cache.delete(key)
        }
        inflight.clear()
        return
      }
      if (scope === 'netease') {
        neteaseAuthBlocked = false
        for (const [key, value] of [...cache.entries()]) {
          if (value.kind === 'none') cache.delete(key)
        }
        inflight.clear()
        return
      }
      epoch++
      cache.clear()
      inflight.clear()
      if (scope === 'all') {
        roonEpoch++
        roonIndex = undefined
        roonIndexFlight = undefined
        roonUnavailableUntil = 0
        neteaseAuthBlocked = false
      }
    },
  }
}

let sharedLoader: LocalArtistArtworkLoader | undefined

export function getSharedLocalArtistArtworkLoader(): LocalArtistArtworkLoader {
  sharedLoader ??= createLocalArtistArtworkLoader({
    storage: typeof window !== 'undefined' ? window.localStorage : null,
    port: () => {
      if (typeof window === 'undefined') return undefined
      const catalog = window.musicBridgeCatalog
      const bridge = window.musicBridge
      if (!catalog?.listArtistAlbums || !bridge?.getLocalAlbumArtwork) return undefined
      return {
        listArtistAlbums: request => catalog.listArtistAlbums(request),
        getLocalAlbumArtwork: request => bridge.getLocalAlbumArtwork(request),
        ...(typeof bridge.listRoonArtists === 'function' ? { listRoonArtists: page => bridge.listRoonArtists(page) } : {}),
        ...(typeof bridge.searchRoonLibrary === 'function' ? { searchRoonArtists: (query, page) => bridge.searchRoonLibrary(query, page, 'artist') } : {}),
        acquireRoonArtwork: (reference, signal) => roonArtworkCache.acquire(
          { reference, width: 256, height: 256, scale: 'fill', format: 'image/jpeg' },
          { signal, priority: 'visible' },
        ),
        ...(typeof bridge.searchArtists === 'function' ? { searchNeteaseArtists: (query, page) => bridge.searchArtists(query, page) } : {}),
      }
    },
  })
  return sharedLoader
}

export function clearSharedLocalArtistArtworkCache(scope: 'all' | 'local' | 'roon' | 'netease' = 'all'): void {
  sharedLoader?.clear(scope)
}
