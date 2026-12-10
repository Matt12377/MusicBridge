import { reactive, ref, type InjectionKey } from 'vue'
import type { MousaDaily35PublicApi } from '../../preload/api.js'

export interface MousaArtworkSourceRef {
  sourceKind?: string | undefined
  sourceEntityId?: string | undefined
  trackId?: string | undefined
  parentTrackId?: string | undefined
  artworkUrl?: string | undefined
}

export interface MousaArtworkTarget {
  artworkUrl?: string | undefined
  localArtworkHash?: string | undefined
  sources?: readonly MousaArtworkSourceRef[] | undefined
}

export interface MousaArtworkResolver {
  resolveHash(hash: string | undefined | null): string | undefined
  resolveTrackId(trackId: string | undefined | null): string | undefined
  resolveRecording(target: MousaArtworkTarget | undefined | null): string | undefined
  resolveHashes(hashes: readonly (string | undefined | null)[], limit?: number): string[]
  resolveRecordings(targets: readonly (MousaArtworkTarget | undefined | null)[], limit?: number): string[]
  reset(): void
}

export const mousaArtworkKey: InjectionKey<MousaArtworkResolver> = Symbol('mousa-artwork')

const MAX_CACHE_ENTRIES = 360
const MISSING_TTL_MS = 60_000
const RETRY_DELAYS_MS = [900, 2400, 5000] as const

export function createMousaArtworkResolver(getApi: () => MousaDaily35PublicApi | undefined): MousaArtworkResolver {
  const cache = reactive<Record<string, string>>({})
  const missingVersion = ref(0)
  const keyOrder: string[] = []
  const missing = new Map<string, number>()
  const retryCounts = new Map<string, number>()
  const pendingHashes = new Set<string>()
  const pendingTrackIds = new Set<string>()
  const inFlight = new Set<string>()
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let epoch = 0

  function isMarkedMissing(key: string): boolean {
    void missingVersion.value
    const at = missing.get(key)
    if (at === undefined) return false
    if (Date.now() - at >= MISSING_TTL_MS) {
      missing.delete(key)
      return false
    }
    return true
  }

  function putCache(key: string, dataUrl: string): void {
    missing.delete(key)
    retryCounts.delete(key)
    if (!Object.hasOwn(cache, key)) {
      keyOrder.push(key)
      while (keyOrder.length > MAX_CACHE_ENTRIES) {
        const evicted = keyOrder.shift()
        if (evicted) delete cache[evicted]
      }
    }
    cache[key] = dataUrl
  }

  function scheduleFlush(delayMs = 16): void {
    if (flushTimer !== null) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      void flushPending()
    }, delayMs)
  }

  function scheduleTransientRetry(hashes: string[], trackIds: string[]): void {
    let maxDelay = 0
    for (const h of hashes) {
      const attempt = retryCounts.get(h) ?? 0
      if (attempt >= RETRY_DELAYS_MS.length) continue
      retryCounts.set(h, attempt + 1)
      pendingHashes.add(h)
      maxDelay = Math.max(maxDelay, RETRY_DELAYS_MS[attempt]!)
    }
    for (const t of trackIds) {
      const k = `track:${t}`
      const attempt = retryCounts.get(k) ?? 0
      if (attempt >= RETRY_DELAYS_MS.length) continue
      retryCounts.set(k, attempt + 1)
      pendingTrackIds.add(t)
      maxDelay = Math.max(maxDelay, RETRY_DELAYS_MS[attempt]!)
    }
    if (maxDelay > 0 && retryTimer === null) {
      retryTimer = setTimeout(() => {
        retryTimer = null
        void flushPending()
      }, maxDelay)
    }
  }

  async function flushPending(): Promise<void> {
    const api = getApi()
    if (!api?.getLocalArtworkBatch) {
      pendingHashes.clear()
      pendingTrackIds.clear()
      return
    }
    const hashes = [...pendingHashes].slice(0, 48)
    const trackIds = [...pendingTrackIds].slice(0, 48)
    for (const h of hashes) {
      pendingHashes.delete(h)
      inFlight.add(h)
    }
    for (const t of trackIds) {
      pendingTrackIds.delete(t)
      inFlight.add(`track:${t}`)
    }
    if (!hashes.length && !trackIds.length) return
    if (pendingHashes.size > 0 || pendingTrackIds.size > 0) {
      scheduleFlush()
    }

    const requestEpoch = epoch
    try {
      const reply = await api.getLocalArtworkBatch({
        ...(hashes.length ? { hashes } : {}),
        ...(trackIds.length ? { trackIds } : {}),
      })
      if (requestEpoch !== epoch) return
      const items = reply?.items ?? {}
      const now = Date.now()
      let markedAnyMissing = false
      for (const h of hashes) {
        inFlight.delete(h)
        const url = items[h]
        if (url) putCache(h, url)
        else {
          missing.set(h, now)
          markedAnyMissing = true
        }
      }
      for (const t of trackIds) {
        const k = `track:${t}`
        inFlight.delete(k)
        const url = items[k]
        if (url) putCache(k, url)
        else {
          missing.set(k, now)
          markedAnyMissing = true
        }
      }
      if (markedAnyMissing) {
        missingVersion.value += 1
      }
    } catch {
      if (requestEpoch !== epoch) return
      for (const h of hashes) inFlight.delete(h)
      for (const t of trackIds) inFlight.delete(`track:${t}`)
      scheduleTransientRetry(hashes, trackIds)
    }
  }

  function resolveHash(hash: string | undefined | null): string | undefined {
    if (!hash || !/^[0-9a-f]{64}$/u.test(hash)) return undefined
    const cached = cache[hash]
    if (cached) return cached
    if (!isMarkedMissing(hash) && !inFlight.has(hash) && !pendingHashes.has(hash)) {
      pendingHashes.add(hash)
      scheduleFlush()
    }
    return undefined
  }

  function resolveTrackId(trackId: string | undefined | null): string | undefined {
    if (!trackId) return undefined
    const key = `track:${trackId}`
    const cached = cache[key]
    if (cached) return cached
    if (!isMarkedMissing(key) && !inFlight.has(key) && !pendingTrackIds.has(trackId)) {
      pendingTrackIds.add(trackId)
      scheduleFlush()
    }
    return undefined
  }

  function extractLocalTrackId(target: MousaArtworkTarget): string | undefined {
    const localSrc = target.sources?.find(s => s.sourceKind === 'local')
    if (!localSrc) return undefined
    return localSrc.parentTrackId || localSrc.trackId || localSrc.sourceEntityId || undefined
  }

  function resolveRecording(target: MousaArtworkTarget | undefined | null): string | undefined {
    if (!target) return undefined
    if (target.artworkUrl) return target.artworkUrl
    const sourceArt = target.sources?.find(s => typeof s.artworkUrl === 'string' && s.artworkUrl.length > 0)?.artworkUrl
    if (sourceArt) return sourceArt
    const hash = target.localArtworkHash
    if (hash && /^[0-9a-f]{64}$/u.test(hash)) {
      const byHash = resolveHash(hash)
      if (byHash) return byHash
      // If hash lookup already came back missing, fall back to trackId (governance overrides & folder covers)
      if (!isMarkedMissing(hash)) return undefined
    }
    const localTrackId = extractLocalTrackId(target)
    if (localTrackId) {
      return resolveTrackId(localTrackId)
    }
    return undefined
  }

  function resolveHashes(hashes: readonly (string | undefined | null)[], limit = 4): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    for (const h of hashes) {
      if (!h || seen.has(h)) continue
      seen.add(h)
      const url = resolveHash(h)
      if (url) {
        out.push(url)
        if (out.length >= limit) break
      }
    }
    return out
  }

  function resolveRecordings(targets: readonly (MousaArtworkTarget | undefined | null)[], limit = 4): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    for (const target of targets) {
      if (!target) continue
      const url = resolveRecording(target)
      if (url && !seen.has(url)) {
        seen.add(url)
        out.push(url)
        if (out.length >= limit) break
      }
    }
    return out
  }

  function reset(): void {
    epoch += 1
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    pendingHashes.clear()
    pendingTrackIds.clear()
    inFlight.clear()
    missing.clear()
    retryCounts.clear()
    missingVersion.value += 1
    for (const k of Object.keys(cache)) delete cache[k]
    keyOrder.length = 0
  }

  return {
    resolveHash,
    resolveTrackId,
    resolveRecording,
    resolveHashes,
    resolveRecordings,
    reset,
  }
}
