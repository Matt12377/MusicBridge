import { computed, ref } from 'vue'
import type {
  MousaOneDesktopDevice,
  MousaOneDesktopQueueResumeRequest,
  MousaOneDesktopQueueStatus,
  MousaOneDesktopRelayBindingSetRequest,
  MousaOneDesktopRelayBindingState,
  MousaOneDesktopSummary,
} from '../../../shared/mousa-one-desktop.js'

const summary = ref<MousaOneDesktopSummary | null>(null)
const queueStatus = ref<MousaOneDesktopQueueStatus | null>(null)
const relayBinding = ref<MousaOneDesktopRelayBindingState | null>(null)
const selectedDeviceId = ref('')
const loading = ref(false)
const busy = ref(false)
const notice = ref('')
const error = ref('')

let loadedOnce = false
let requestGeneration = 0
let noticeTimer: ReturnType<typeof setTimeout> | undefined

function showNotice(message: string): void {
  notice.value = message
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    notice.value = ''
    noticeTimer = undefined
  }, 5000)
}

function getApi() {
  return typeof window !== 'undefined' ? window.mousaOne : undefined
}

const available = computed(() => typeof getApi()?.getSummary === 'function')
const devices = computed<readonly MousaOneDesktopDevice[]>(() => summary.value?.devices ?? [])
const activeDevice = computed<MousaOneDesktopDevice | null>(() => {
  const list = devices.value
  if (list.length === 0) return null
  return list.find(d => d.deviceId === selectedDeviceId.value) ?? list[0] ?? null
})
const hasBoundDevices = computed(() => devices.value.length > 0)

async function refresh(): Promise<MousaOneDesktopSummary | null> {
  const api = getApi()
  if (!api) return null
  const own = ++requestGeneration
  loading.value = true
  error.value = ''
  try {
    const [data, qStatus, binding] = await Promise.all([
      api.getSummary(),
      typeof api.getQueueStatus === 'function' ? api.getQueueStatus().catch(() => null) : Promise.resolve(null),
      typeof api.getRelayOutputBinding === 'function' ? api.getRelayOutputBinding().catch(() => null) : Promise.resolve(null),
    ])
    if (own !== requestGeneration) return null
    summary.value = data
    queueStatus.value = qStatus
    relayBinding.value = binding
    loadedOnce = true
    if (data.devices.length > 0 && !data.devices.some(d => d.deviceId === selectedDeviceId.value)) {
      selectedDeviceId.value = data.devices[0]!.deviceId
    } else if (data.devices.length === 0) {
      selectedDeviceId.value = ''
    }
    return data
  } catch (err) {
    if (own === requestGeneration) {
      error.value = err instanceof Error ? err.message : '无法读取 Mousa One 设备状态。'
    }
    return null
  } finally {
    if (own === requestGeneration) loading.value = false
  }
}

function ensureLoaded(): void {
  if (!loadedOnce && !loading.value && available.value) {
    void refresh()
  }
}

async function sendTracks(
  trackIds: readonly string[],
  label?: string,
  deviceId?: string,
): Promise<{ ok: boolean; message: string }> {
  const api = getApi()
  if (!api) return { ok: false, message: 'Mousa One 同步服务尚未就绪。' }
  if (!loadedOnce) await refresh()
  const targetId = deviceId || activeDevice.value?.deviceId
  const target = devices.value.find(d => d.deviceId === targetId)
  if (!targetId || !target) {
    const msg = '尚未绑定 Mousa One（NW-ZX706）设备，请先在「设置 → 设备与连接」配对。'
    error.value = msg
    return { ok: false, message: msg }
  }
  const cleaned = [...new Set(trackIds.map(id => id.trim()).filter(Boolean))]
  if (cleaned.length === 0) {
    return { ok: false, message: '没有可发送的本地曲目。' }
  }
  busy.value = true
  error.value = ''
  try {
    const res = await api.sendTracks({
      deviceId: targetId,
      trackIds: cleaned,
      ...(label ? { label } : {}),
    })
    const parts: string[] = []
    if (res.sentCount > 0) parts.push(`新增 ${res.sentCount} 首`)
    if (res.alreadyRetainedCount > 0) parts.push(`已在收件箱 ${res.alreadyRetainedCount} 首`)
    if (res.failed.length > 0) parts.push(`跳过 ${res.failed.length} 首`)
    const summaryText = parts.length > 0 ? parts.join('，') : '无需变更'
    const msg = `已发送到 ${target.deviceName}：${summaryText}（联机后自动同步原件）`
    showNotice(msg)
    void refresh()
    return { ok: res.sentCount > 0 || res.alreadyRetainedCount > 0, message: msg }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '发送到 Mousa One 失败。'
    error.value = msg
    return { ok: false, message: msg }
  } finally {
    busy.value = false
  }
}

function isPlaylistFollowed(playlistId: string, deviceId?: string): boolean {
  const targetId = deviceId || activeDevice.value?.deviceId
  if (!targetId) return false
  return Boolean(summary.value?.follows.some(f => f.playlistId === playlistId && f.deviceId === targetId))
}

async function followPlaylist(
  playlistId: string,
  title: string,
  trackIds: readonly string[],
  deviceId?: string,
): Promise<{ ok: boolean; message: string }> {
  const api = getApi()
  if (!api) return { ok: false, message: 'Mousa One 同步服务尚未就绪。' }
  if (!loadedOnce) await refresh()
  const targetId = deviceId || activeDevice.value?.deviceId
  const target = devices.value.find(d => d.deviceId === targetId)
  if (!targetId || !target) {
    const msg = '尚未绑定 Mousa One（NW-ZX706）设备。'
    error.value = msg
    return { ok: false, message: msg }
  }
  busy.value = true
  error.value = ''
  try {
    const res = await api.followPlaylist({
      deviceId: targetId,
      playlistId,
      title,
      trackIds: [...trackIds],
    })
    const msg = `已让 ${target.deviceName} 跟进歌单「${title}」（新增 ${res.addedCount} 首${res.failedCount > 0 ? `，跳过 ${res.failedCount} 首` : ''}）`
    showNotice(msg)
    await refresh()
    return { ok: true, message: msg }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '跟进歌单失败。'
    error.value = msg
    return { ok: false, message: msg }
  } finally {
    busy.value = false
  }
}

async function unfollowPlaylist(
  playlistId: string,
  deviceId?: string,
): Promise<{ ok: boolean; message: string }> {
  const api = getApi()
  if (!api) return { ok: false, message: 'Mousa One 同步服务尚未就绪。' }
  const targetId = deviceId || activeDevice.value?.deviceId
  if (!targetId) return { ok: false, message: '目标设备无效。' }
  busy.value = true
  error.value = ''
  try {
    const res = await api.unfollowPlaylist({ deviceId: targetId, playlistId })
    const msg = res.unfollowed
      ? `已取消歌单跟进（移除 ${res.removedCount} 项跟进保留，单独发送与红心不受影响）`
      : '该歌单当前未跟进。'
    showNotice(msg)
    await refresh()
    return { ok: true, message: msg }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '取消跟进失败。'
    error.value = msg
    return { ok: false, message: msg }
  } finally {
    busy.value = false
  }
}

async function resolveConflict(
  conflictId: string,
  resolution: 'keep_server' | 'apply_client' | 'select_edition' | 'dismiss',
): Promise<boolean> {
  const api = getApi()
  if (!api) return false
  busy.value = true
  error.value = ''
  try {
    const res = await api.resolveConflict({ conflictId, resolution })
    if (res.resolved) {
      showNotice('已处理跨端同步冲突。')
      await refresh()
    }
    return res.resolved
  } catch (err) {
    error.value = err instanceof Error ? err.message : '处理冲突失败。'
    return false
  } finally {
    busy.value = false
  }
}

async function resumeSharedQueue(request?: MousaOneDesktopQueueResumeRequest): Promise<boolean> {
  const api = getApi()
  if (!api || typeof api.resumeQueue !== 'function') return false
  busy.value = true
  error.value = ''
  try {
    const res = await api.resumeQueue(request)
    queueStatus.value = res.status
    if (res.ok) {
      showNotice(res.entry ? `已开始续播共享队列：${res.entry.title}` : '已开始续播共享队列。')
    } else {
      error.value = res.message || '暂时无法续播共享队列。'
    }
    return res.ok
  } catch (err) {
    error.value = err instanceof Error ? err.message : '续播共享队列失败。'
    return false
  } finally {
    busy.value = false
  }
}

async function advanceSharedQueue(direction: 'next' | 'previous'): Promise<boolean> {
  const api = getApi()
  if (!api || typeof api.advanceQueue !== 'function') return false
  busy.value = true
  error.value = ''
  try {
    const res = await api.advanceQueue(direction)
    queueStatus.value = res.status
    if (res.ok) {
      if (res.reachedEnd) {
        showNotice('共享队列已播尽并保留全部曲目（非循环模式不自动续播）。')
      } else if (res.entry) {
        showNotice(`已切至共享队列曲目：${res.entry.title}`)
      }
    } else {
      error.value = res.message || '共享队列切曲未完成。'
    }
    return res.ok
  } catch (err) {
    error.value = err instanceof Error ? err.message : '共享队列切曲失败。'
    return false
  } finally {
    busy.value = false
  }
}

async function detachSharedQueue(): Promise<boolean> {
  const api = getApi()
  if (!api || typeof api.detachQueue !== 'function') return false
  busy.value = true
  error.value = ''
  try {
    queueStatus.value = await api.detachQueue()
    showNotice('已脱钩共享队列续播（队列与进度已完整保留）。')
    return true
  } catch (err) {
    error.value = err instanceof Error ? err.message : '脱钩共享队列失败。'
    return false
  } finally {
    busy.value = false
  }
}

async function setRelayOutputBinding(request: MousaOneDesktopRelayBindingSetRequest): Promise<boolean> {
  const api = getApi()
  if (!api || typeof api.setRelayOutputBinding !== 'function') return false
  busy.value = true
  error.value = ''
  try {
    const updated = await api.setRelayOutputBinding(request)
    relayBinding.value = updated
    showNotice(
      updated.bound
        ? `已将家用 N200 输出绑定至 ${updated.bound.displayName || updated.bound.targetId}`
        : '已解除家用 N200 显式输出绑定。',
    )
    return true
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新家用 N200 输出绑定失败。'
    return false
  } finally {
    busy.value = false
  }
}

export function useMousaOne() {
  return {
    available,
    summary,
    queueStatus,
    relayBinding,
    devices,
    activeDevice,
    selectedDeviceId,
    hasBoundDevices,
    follows: computed(() => summary.value?.follows ?? []),
    conflicts: computed(() => summary.value?.conflicts ?? []),
    loading,
    busy,
    notice,
    error,
    refresh,
    ensureLoaded,
    sendTracks,
    isPlaylistFollowed,
    followPlaylist,
    unfollowPlaylist,
    resolveConflict,
    resumeSharedQueue,
    advanceSharedQueue,
    detachSharedQueue,
    setRelayOutputBinding,
  }
}
