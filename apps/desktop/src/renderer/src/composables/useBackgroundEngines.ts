import { computed, onMounted, onUnmounted, ref } from 'vue'
import type {
  AcousticWorkerPolicy,
  BackgroundEngineSnapshot,
  BackgroundTaskControlAction,
  BackgroundTaskId,
  MediaAutoPipelineAction,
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
  const autoPipeline = computed(() => snapshot.value?.autoPipeline ?? null)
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
      // 本地曲库扫描由桌面库扫描通道直接触发（对全部在线曲库目录执行增量扫描）
      if (taskId === 'library-scan' && action === 'start') {
        const roots = await window.musicBridge.listLocalLibraryRoots()
        const onlineRoots = roots.filter(r => r.root.role === 'library' && r.availability === 'ONLINE')
        if (onlineRoots.length === 0) {
          notice.value = '当前没有在线的本地曲库目录可供扫描'
        } else {
          let started = 0
          for (const entry of onlineRoots) {
            try {
              await window.musicBridge.localLibraryScan('localScan.start', {
                commandId: crypto.randomUUID(),
                libraryRootId: entry.root.id,
                expectedRootRevision: entry.root.revision,
              })
              started += 1
            } catch {
              // 已在扫描中的目录忽略冲突，继续其余目录
            }
          }
          notice.value = started > 0 ? `已启动 ${started} 个在线音乐库的增量扫描，扫描完成后将自动补齐新歌` : '所有在线音乐库均已在扫描队列中'
          if (started > 0) {
            await window.musicBridgeEngines.controlAutoPipeline({ action: 'arm-after-scan' }).catch(() => undefined)
          }
        }
        await refresh(true)
        return
      }
      const res = await window.musicBridgeEngines.controlBackgroundTask({ taskId, action })
      snapshot.value = res.snapshot
      if (res.message) notice.value = res.message
    } catch (err) {
      error.value = err instanceof Error ? err.message : '任务控制失败'
    } finally {
      busy.value = false
    }
  }

  async function pickSacdExtractBinary(): Promise<void> {
    if (!window.musicBridge?.libraryGovernance?.pickSacdExtractBinary) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridge.libraryGovernance.pickSacdExtractBinary()
      if (!res.cancelled) {
        notice.value = res.available
          ? `已配置 sacd_extract：${res.binaryPath}`
          : '所选文件不可执行，请重新选择 sacd_extract 二进制'
        await refresh(true)
      }
    } catch (err) {
      error.value = err instanceof Error ? err.message : '配置 sacd_extract 失败'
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

  async function controlAutoPipeline(action: MediaAutoPipelineAction): Promise<void> {
    if (!window.musicBridgeEngines) return
    busy.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.controlAutoPipeline({ action })
      snapshot.value = res.snapshot
      if (res.message) notice.value = res.message
    } catch (err) {
      error.value = err instanceof Error ? err.message : '自动流水线控制失败'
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
      if (
        snapshot.value && (
          snapshot.value.activeCount > 0
          || snapshot.value.autoPipeline?.state === 'running'
          || snapshot.value.autoPipeline?.state === 'armed_after_scan'
          || ['downloading', 'lan_syncing', 'importing', 'verifying'].includes(snapshot.value.acousticModel.state)
        )
      ) {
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
    autoPipeline,
    tasks,
    activeTasks,
    refresh,
    controlTask,
    controlAutoPipeline,
    pickSacdExtractBinary,
    updatePolicy,
    startModelDownload,
    pickAndImportModelPack,
    syncFromLanPeer,
    removeModelPack,
    triggerIncrementalIndex,
  }
}
