import { computed, onMounted, onUnmounted, ref } from 'vue'
import type {
  AcousticWorkerPolicy,
  BackgroundEngineSnapshot,
  BackgroundTaskControlAction,
  BackgroundTaskId,
  TypedIpcEvent,
} from '@music-bridge/contracts'

export function useBackgroundEngines() {
  const snapshot = ref<BackgroundEngineSnapshot | null>(null)
  const loading = ref(false)
  const busy = ref(false)
  const notice = ref('')
  const error = ref('')

  const available = computed(() => typeof window !== 'undefined' && Boolean(window.musicBridgeEngines))
  const activeCount = computed(() => snapshot.value?.activeCount ?? 0)
  const hasError = computed(() => snapshot.value?.hasError ?? false)
  const acousticModel = computed(() => snapshot.value?.acousticModel ?? null)
  const tasks = computed(() => snapshot.value?.tasks ?? [])
  const activeTasks = computed(() => tasks.value.filter(t => t.state === 'running' || t.state === 'yielding' || t.state === 'paused'))

  let unsubCore: (() => void) | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null

  async function refresh(silent = false): Promise<void> {
    if (!window.musicBridgeEngines) return
    if (!silent) loading.value = true
    try {
      snapshot.value = await window.musicBridgeEngines.getBackgroundEnginesSnapshot()
      error.value = ''
    } catch (err) {
      if (!silent) error.value = err instanceof Error ? err.message : '读取后台引擎状态失败'
    } finally {
      if (!silent) loading.value = false
    }
  }

  async function controlTask(taskId: BackgroundTaskId, action: BackgroundTaskControlAction): Promise<void> {
    if (!window.musicBridgeEngines) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.controlBackgroundTask({ taskId, action })
      snapshot.value = res.snapshot
      if (res.message) notice.value = res.message
    } catch (err) {
      error.value = err instanceof Error ? err.message : '任务控制失败'
    } finally {
      busy.value = false
    }
  }

  async function updatePolicy(patch: Partial<AcousticWorkerPolicy>): Promise<void> {
    if (!window.musicBridgeEngines) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.updateAcousticPolicy({ policy: patch })
      snapshot.value = res.snapshot
      notice.value = '后台算力策略已保存'
    } catch (err) {
      error.value = err instanceof Error ? err.message : '策略保存失败'
    } finally {
      busy.value = false
    }
  }

  async function startModelDownload(mirrorUrl?: string): Promise<void> {
    if (!window.musicBridgeEngines) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.startModelDownload({
        ...(mirrorUrl?.trim() ? { mirrorUrl: mirrorUrl.trim() } : {}),
        includeTextTower: true,
      })
      snapshot.value = res.snapshot
      notice.value = res.message
    } catch (err) {
      error.value = err instanceof Error ? err.message : '启动模型下载失败'
    } finally {
      busy.value = false
    }
  }

  async function pickAndImportModelPack(): Promise<void> {
    if (!window.musicBridgeEngines) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.pickAndImportModelPack()
      if (!res.cancelled) {
        snapshot.value = res.snapshot
        notice.value = res.message
      }
    } catch (err) {
      error.value = err instanceof Error ? err.message : '导入本地模型包失败'
    } finally {
      busy.value = false
    }
  }

  async function syncFromLanPeer(peerBaseUrl: string, includeAcousticIndex: boolean): Promise<void> {
    if (!window.musicBridgeEngines) return
    const trimmed = peerBaseUrl.trim()
    if (!trimmed) {
      error.value = '请输入局域网主机地址（例如 http://192.168.5.88:45391）'
      return
    }
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.syncModelFromLanPeer({
        peerBaseUrl: trimmed,
        includeAcousticIndex,
      })
      snapshot.value = res.snapshot
      notice.value = res.message
    } catch (err) {
      error.value = err instanceof Error ? err.message : '局域网同步失败'
    } finally {
      busy.value = false
    }
  }

  async function removeModelPack(): Promise<void> {
    if (!window.musicBridgeEngines) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.removeModelPack()
      snapshot.value = res.snapshot
      notice.value = '已移除本地 CLAP 模型包（已建好的声学索引保持完好）'
    } catch (err) {
      error.value = err instanceof Error ? err.message : '移除模型包失败'
    } finally {
      busy.value = false
    }
  }

  async function triggerIncrementalIndex(opts?: { maxTracks?: number; remapLegacyGenresOnly?: boolean }): Promise<void> {
    if (!window.musicBridgeEngines) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.triggerIncrementalIndex(opts ?? {})
      snapshot.value = res.snapshot
      notice.value = res.message
    } catch (err) {
      error.value = err instanceof Error ? err.message : '启动增量声学索引失败'
    } finally {
      busy.value = false
    }
  }

  onMounted(() => {
    void refresh(true)
    if (typeof window.musicBridge?.onCoreEvent === 'function') {
      unsubCore = window.musicBridge.onCoreEvent((event: TypedIpcEvent) => {
        if (event.event === 'backgroundEngines.changed') {
          snapshot.value = event.payload.state
        }
      })
    }
    pollTimer = setInterval(() => {
      if (snapshot.value && (snapshot.value.activeCount > 0 || ['downloading', 'lan_syncing', 'importing', 'verifying'].includes(snapshot.value.acousticModel.state))) {
        void refresh(true)
      }
    }, 3000)
  })

  onUnmounted(() => {
    unsubCore?.()
    unsubCore = null
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  })

  return {
    available,
    snapshot,
    loading,
    busy,
    notice,
    error,
    activeCount,
    hasError,
    acousticModel,
    tasks,
    activeTasks,
    refresh,
    controlTask,
    updatePolicy,
    startModelDownload,
    pickAndImportModelPack,
    syncFromLanPeer,
    removeModelPack,
    triggerIncrementalIndex,
  }
}
