import { reactive, type InjectionKey } from 'vue'
import type { MousaDaily35PublicApi } from '../../preload/api.js'

export interface MousaArtworkTarget {
  artworkUrl?: string | undefined
  localArtworkHash?: string | undefined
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

export function createMousaArtworkResolver(getApi: () => MousaDaily35PublicApi | undefined): MousaArtworkResolver {
  const cache = reactive<Record<string, string>>({})
  const keyOrder: string[] = []
  const missing = new Set<string>()
  const pendingHashes = new Set<string>()
  const pendingTrackIds = new Set<string>()
  const inFlight = new Set<string>()
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let epoch = 0

  function putCache(key: string, dataUrl: string): void {
    if (!Object.hasOwn(cache, key)) {
      keyOrder.push(key)
      while (keyOrder.length > MAX_CACHE_ENTRIES) {
        const evicted = keyOrder.shift()
        if (evicted) delete cache[evicted]
      }
    }
    cache[key] = dataUrl
  }

  function scheduleFlush(): void {
    if (flushTimer !== null) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      void flushPending()
    }, 16)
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
      for (const h of hashes) {
        inFlight.delete(h)
        const url = items[h]
        if (url) putCache(h, url)
        else missing.add(h)
      }
      for (const t of trackIds) {
        const k = `track:${t}`
        inFlight.delete(k)
        const url = items[k]
        if (url) putCache(k, url)
        else missing.add(k)
      }
    } catch {
      for (const h of hashes) inFlight.delete(h)
      for (const t of trackIds) inFlight.delete(`track:${t}`)
    }
  }

  function resolveHash(hash: string | undefined | null): string | undefined {
    if (!hash || !/^[0-9a-f]{64}$/u.test(hash)) return undefined
    const cached = cache[hash]
    if (cached) return cached
    if (!missing.has(hash) && !inFlight.has(hash) && !pendingHashes.has(hash)) {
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
    if (!missing.has(key) && !inFlight.has(key) && !pendingTrackIds.has(trackId)) {
      pendingTrackIds.add(trackId)
      scheduleFlush()
    }
    return undefined
  }

  function resolveRecording(target: MousaArtworkTarget | undefined | null): string | undefined {
    if (!target) return undefined
    if (target.artworkUrl) return target.artworkUrl
    return resolveHash(target.localArtworkHash)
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
    pendingHashes.clear()
    pendingTrackIds.clear()
    inFlight.clear()
    missing.clear()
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
