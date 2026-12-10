import { computed, ref } from 'vue'
import type { SmartPlaylistDraftResult, SmartPlaylistDraftTrack } from '@music-bridge/contracts'
import { looksLikeSmartPlaylistQuery } from '../components/sidebar/sidebar-search-model.js'

export { looksLikeSmartPlaylistQuery }

export function useSmartPlaylist() {
  const draft = ref<SmartPlaylistDraftResult | null>(null)
  const loading = ref(false)
  const saving = ref(false)
  const error = ref('')
  const savedNotice = ref('')
  const playlistTitle = ref('')
  const selectedIds = ref<Set<string>>(new Set())
  const shuffleSeed = ref(0)
  const lastQuery = ref('')

  let requestSeq = 0

  const selectedTracks = computed<readonly SmartPlaylistDraftTrack[]>(() =>
    (draft.value?.tracks ?? []).filter(t => selectedIds.value.has(t.trackId)),
  )

  async function generateForQuery(query: string, opts?: { shuffle?: boolean; limit?: number }): Promise<void> {
    // F04: 无论是否命中智能歌单，每次新查询都必须立刻递增值守序号，彻底作废此前在途请求
    const seq = ++requestSeq
    const q = query.trim()
    lastQuery.value = q
    if (!window.musicBridgeEngines || !looksLikeSmartPlaylistQuery(q)) {
      draft.value = null
      loading.value = false
      error.value = ''
      savedNotice.value = ''
      selectedIds.value = new Set()
      return
    }
    if (opts?.shuffle) shuffleSeed.value += 1
    else shuffleSeed.value = 0

    loading.value = true
    error.value = ''
    savedNotice.value = ''
    try {
      const res = await window.musicBridgeEngines.generateSmartPlaylistDraft({
        query: q,
        limit: opts?.limit ?? 30,
        ...(shuffleSeed.value > 0 ? { shuffleSeed: shuffleSeed.value } : {}),
      })
      if (seq !== requestSeq || lastQuery.value !== q) return
      if (!res.intent.isSmartPlaylistIntent && res.tracks.length === 0) {
        draft.value = null
        return
      }
      draft.value = res
      playlistTitle.value = res.intent.suggestedTitle || q
      selectedIds.value = new Set(res.tracks.map(t => t.trackId))
    } catch (err) {
      if (seq !== requestSeq || lastQuery.value !== q) return
      error.value = err instanceof Error ? err.message : '智能歌单生成失败'
    } finally {
      if (seq === requestSeq) loading.value = false
    }
  }

  function toggleTrack(trackId: string): void {
    const next = new Set(selectedIds.value)
    if (next.has(trackId)) next.delete(trackId)
    else next.add(trackId)
    selectedIds.value = next
  }

  function toggleAll(checked: boolean): void {
    if (!draft.value) return
    selectedIds.value = checked ? new Set(draft.value.tracks.map(t => t.trackId)) : new Set()
  }

  async function saveAsPersonalPlaylist(): Promise<{ saved: boolean; name?: string; savedCount?: number }> {
    if (!window.musicBridgeEngines || !draft.value) return { saved: false }
    const ids = selectedTracks.value.map(t => t.trackId)
    if (ids.length === 0) {
      error.value = '请至少勾选一首曲目再保存歌单'
      return { saved: false }
    }
    const name = playlistTitle.value.trim() || draft.value.intent.suggestedTitle || lastQuery.value
    saving.value = true
    error.value = ''
    try {
      const res = await window.musicBridgeEngines.saveSmartPlaylistToPersonal({
        name,
        description: `由 Mousa 7.1 智能搜索「${draft.value.intent.rawQuery}」自动精选（共 ${ids.length} 首无损曲目）`,
        trackIds: ids,
      })
      savedNotice.value = res.playlistId.startsWith('smart-')
        ? `已在 Mac 暂存「${res.name}」。连接后可在 iPhone「选歌」导入。`
        : `已保存到个人歌单「${res.name}」（${res.savedCount} 首）`
      return { saved: true, name: res.name, savedCount: res.savedCount }
    } catch (err) {
      error.value = err instanceof Error ? err.message : '保存自建歌单失败'
      return { saved: false }
    } finally {
      saving.value = false
    }
  }

  function clear(): void {
    requestSeq += 1
    draft.value = null
    loading.value = false
    error.value = ''
    savedNotice.value = ''
    selectedIds.value = new Set()
    lastQuery.value = ''
  }

  return {
    draft,
    loading,
    saving,
    error,
    savedNotice,
    playlistTitle,
    selectedIds,
    selectedTracks,
    lastQuery,
    generateForQuery,
    toggleTrack,
    toggleAll,
    saveAsPersonalPlaylist,
    clear,
  }
}
