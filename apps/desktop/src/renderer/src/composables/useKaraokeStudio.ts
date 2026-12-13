import { computed, onUnmounted, ref, shallowRef } from 'vue'
import type {
  KaraokeExportMixRequest,
  KaraokeLoadStemRequest,
  KaraokeSetDeviceConfigRequest,
  KaraokeSetGainsRequest,
  KaraokeSetPitchRequest,
  KaraokeSnapshot,
  KaraokeStartRecordRequest,
  KaraokeStartSeparationRequest,
  KaraokeStopRecordRequest,
  KaraokeTransportPlayRequest,
  KaraokeUpdateTakeMixRequest,
} from '@music-bridge/contracts'

const snapshot = shallowRef<KaraokeSnapshot | null>(null)
const loading = ref(false)
const busyAction = ref<string | null>(null)
const notice = ref('')
const error = ref('')
let listenerRefCount = 0
let unsubscribeChanged: (() => void) | null = null

function ensureSubscribed(): void {
  if (unsubscribeChanged || typeof window === 'undefined' || !window.musicBridgeKaraoke) return
  unsubscribeChanged = window.musicBridgeKaraoke.onChanged((next) => {
    snapshot.value = next
  })
}

async function runAction<T>(label: string, fn: () => Promise<T>, onSuccess?: (res: T) => void): Promise<T | null> {
  if (typeof window === 'undefined' || !window.musicBridgeKaraoke) {
    error.value = '当前环境未启用 K 歌伴奏录音服务。'
    return null
  }
  busyAction.value = label
  error.value = ''
  try {
    const res = await fn()
    onSuccess?.(res)
    return res
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
    return null
  } finally {
    busyAction.value = null
  }
}

export function useKaraokeStudio() {
  const available = computed(() => typeof window !== 'undefined' && Boolean(window.musicBridgeKaraoke))

  listenerRefCount += 1
  ensureSubscribed()
  onUnmounted(() => {
    listenerRefCount = Math.max(0, listenerRefCount - 1)
    if (listenerRefCount === 0 && unsubscribeChanged) {
      unsubscribeChanged()
      unsubscribeChanged = null
    }
  })

  async function refresh(withDevices = false): Promise<KaraokeSnapshot | null> {
    if (!available.value) return null
    loading.value = true
    error.value = ''
    try {
      const next = withDevices
        ? await window.musicBridgeKaraoke!.refreshDevices()
        : await window.musicBridgeKaraoke!.getSnapshot()
      snapshot.value = next
      return next
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
      return null
    } finally {
      loading.value = false
    }
  }

  return {
    available,
    snapshot,
    loading,
    busyAction,
    notice,
    error,
    clearMessages: () => {
      notice.value = ''
      error.value = ''
    },
    refresh,
    refreshDevices: () =>
      runAction('refresh-devices', () => window.musicBridgeKaraoke!.refreshDevices(), (s) => {
        snapshot.value = s
      }),
    setDeviceConfig: (req: KaraokeSetDeviceConfigRequest) =>
      runAction('device-config', () => window.musicBridgeKaraoke!.setDeviceConfig(req), (s) => {
        snapshot.value = s
        notice.value = '已更新录音与监听设备配置。'
      }),
    startSeparation: (req: KaraokeStartSeparationRequest) =>
      runAction('separate', () => window.musicBridgeKaraoke!.startSeparation(req), (res) => {
        snapshot.value = res.snapshot
        notice.value = res.cachedStem
          ? `已秒速加载缓存伴奏「${res.cachedStem.title}」`
          : `已启动高保真伴奏分离：「${res.job.title}」`
      }),
    cancelSeparation: (jobId?: string) =>
      runAction('cancel-sep', () => window.musicBridgeKaraoke!.cancelSeparation(jobId), (s) => {
        snapshot.value = s
        notice.value = '已取消当前伴奏分离任务。'
      }),
    loadStem: (req: KaraokeLoadStemRequest) =>
      runAction('load-stem', () => window.musicBridgeKaraoke!.loadStem(req), (s) => {
        snapshot.value = s
      }),
    deleteStem: (stemId: string) =>
      runAction('delete-stem', () => window.musicBridgeKaraoke!.deleteStem(stemId), (s) => {
        snapshot.value = s
        notice.value = '已删除该伴奏缓存。'
      }),
    clearUnlockedCache: () =>
      runAction('clear-cache', () => window.musicBridgeKaraoke!.clearUnlockedCache(), (res) => {
        snapshot.value = res.snapshot
        const mb = (res.freedBytes / (1024 * 1024)).toFixed(1)
        notice.value = `已清理 ${res.deletedStems} 首未锁定伴奏缓存，释放 ${mb} MB（已录音作品均已保护）。`
      }),
    transportPlay: (req?: KaraokeTransportPlayRequest) =>
      runAction('play', () => window.musicBridgeKaraoke!.transportPlay(req), (s) => {
        snapshot.value = s
      }),
    transportPause: () =>
      runAction('pause', () => window.musicBridgeKaraoke!.transportPause(), (s) => {
        snapshot.value = s
      }),
    transportResume: () =>
      runAction('resume', () => window.musicBridgeKaraoke!.transportResume(), (s) => {
        snapshot.value = s
      }),
    transportSeek: (positionMs: number) =>
      runAction('seek', () => window.musicBridgeKaraoke!.transportSeek(positionMs), (s) => {
        snapshot.value = s
      }),
    transportStop: () =>
      runAction('stop', () => window.musicBridgeKaraoke!.transportStop(), (s) => {
        snapshot.value = s
      }),
    setGains: (req: KaraokeSetGainsRequest) =>
      window.musicBridgeKaraoke
        ? window.musicBridgeKaraoke.setGains(req).then((s) => {
            snapshot.value = s
            return s
          }).catch(() => null)
        : Promise.resolve(null),
    setPitch: (req: KaraokeSetPitchRequest) =>
      runAction('pitch', () => window.musicBridgeKaraoke!.setPitch(req), (s) => {
        snapshot.value = s
        notice.value = req.semitones === 0
          ? '已切回原调。'
          : `已完成升降调：${req.semitones > 0 ? `+${req.semitones}` : req.semitones} 半音。`
      }),
    startRecord: (req?: KaraokeStartRecordRequest) =>
      runAction('start-record', () => window.musicBridgeKaraoke!.startRecord(req), (s) => {
        snapshot.value = s
        notice.value = '全双工录音已启动（Apogee 硬件直通零延迟监听）。'
      }),
    stopRecord: (req?: KaraokeStopRecordRequest) =>
      runAction('stop-record', () => window.musicBridgeKaraoke!.stopRecord(req), (res) => {
        snapshot.value = res.snapshot
        notice.value = res.take
          ? `已保存无损人声干声「${res.take.label}」（峰值 ${res.take.peakDbfs.toFixed(1)} dBFS，自动对齐 ${res.take.autoLatencyOffsetMs.toFixed(1)} ms）。`
          : '录音已停止（未录到有效时长）。'
      }),
    updateTakeMix: (req: KaraokeUpdateTakeMixRequest) =>
      runAction('update-mix', () => window.musicBridgeKaraoke!.updateTakeMix(req), (res) => {
        snapshot.value = res.snapshot
        notice.value = '已更新非破坏性人声效果链，可直接戴 NDH 30 试听。'
      }),
    deleteTake: (takeId: string) =>
      runAction('delete-take', () => window.musicBridgeKaraoke!.deleteTake(takeId), (s) => {
        snapshot.value = s
        notice.value = '已删除该条录音 Take。'
      }),
    exportMix: (req: KaraokeExportMixRequest) =>
      runAction('export-mix', () => window.musicBridgeKaraoke!.exportMix(req), (res) => {
        snapshot.value = res.snapshot
        notice.value = `已导出无损成品「${res.render.title}」(${res.render.outputFormat.toUpperCase()}，峰值 ${res.render.peakDbfs.toFixed(1)} dBTP)。`
      }),
    deleteRender: (renderId: string) =>
      runAction('delete-render', () => window.musicBridgeKaraoke!.deleteRender(renderId), (s) => {
        snapshot.value = s
      }),
    fetchLyrics: (stemId: string) =>
      runAction('fetch-lyrics', () => window.musicBridgeKaraoke!.fetchLyrics(stemId), (s) => {
        snapshot.value = s
        notice.value = '已尝试同步该曲目的 LRC 滚动歌词。'
      }),
    revealInFinder: (targetPath: string) =>
      window.musicBridgeKaraoke?.revealInFinder(targetPath) ?? Promise.resolve({ ok: false }),
  }
}
