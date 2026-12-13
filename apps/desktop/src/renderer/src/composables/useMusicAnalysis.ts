import { computed, onUnmounted, ref, shallowRef } from 'vue'
import type {
  MusicAnalysisOverview,
  MusicAnalysisQueryRequest,
  MusicAnalysisQueryResult,
  MusicAnalysisStartTheoryRequest,
} from '@music-bridge/contracts'

const overview = shallowRef<MusicAnalysisOverview | null>(null)
const queryResult = shallowRef<MusicAnalysisQueryResult | null>(null)
const loading = ref(false)
const querying = ref(false)
const error = ref('')
let refCount = 0
let unsub: (() => void) | null = null

export function useMusicAnalysis() {
  const available = computed(() => typeof window !== 'undefined' && Boolean(window.musicBridgeMusicAnalysis))

  refCount += 1
  if (!unsub && typeof window !== 'undefined' && window.musicBridgeMusicAnalysis) {
    unsub = window.musicBridgeMusicAnalysis.onChanged((next) => {
      overview.value = next
    })
  }
  onUnmounted(() => {
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0 && unsub) {
      unsub()
      unsub = null
    }
  })

  async function refreshOverview(): Promise<MusicAnalysisOverview | null> {
    if (!available.value) return null
    loading.value = true
    error.value = ''
    try {
      const next = await window.musicBridgeMusicAnalysis!.getOverview()
      overview.value = next
      return next
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
      return null
    } finally {
      loading.value = false
    }
  }

  async function startSemanticTagging(): Promise<void> {
    if (!available.value) return
    error.value = ''
    try {
      overview.value = await window.musicBridgeMusicAnalysis!.startSemanticTagging()
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    }
  }

  async function startTheoryScan(req?: MusicAnalysisStartTheoryRequest): Promise<void> {
    if (!available.value) return
    error.value = ''
    try {
      overview.value = await window.musicBridgeMusicAnalysis!.startTheoryScan(req)
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    }
  }

  async function stopJob(): Promise<void> {
    if (!available.value) return
    try {
      overview.value = await window.musicBridgeMusicAnalysis!.stopJob()
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
    }
  }

  async function queryTracks(req: MusicAnalysisQueryRequest = {}): Promise<MusicAnalysisQueryResult | null> {
    if (!available.value) return null
    querying.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeMusicAnalysis!.queryTracks(req)
      queryResult.value = res
      return res
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
      return null
    } finally {
      querying.value = false
    }
  }

  return {
    available,
    overview,
    queryResult,
    loading,
    querying,
    error,
    refreshOverview,
    startSemanticTagging,
    startTheoryScan,
    stopJob,
    queryTracks,
  }
}
