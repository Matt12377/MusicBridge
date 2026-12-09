import { computed, ref } from 'vue'
import type { SmartPlaylistDraftResult, SmartPlaylistDraftTrack } from '@music-bridge/contracts'

const SMART_QUERY_HINT_RE =
  /金曲|代表作|经典|經典|精选|精選|热歌|熱歌|热门|熱門|歌单|歌單|试音|試音|发烧|發燒|合集|必听|必聽|深夜|微醺|慵懒|慵懶|雨夜|放松|放鬆|解压|解壓|睡眠|运动|運動|跑步|开车|開車|咖啡|学习|學習|年代|\b(?:dsd|hi-?res|24bit|flac|live|unplugged|top\s*\d+|best\s*of|hits|playlist)\b|(?:19\d{2}|20\d{2}|\d{2})年|国语|國語|粤语|粵語|港乐|港樂|日语|日語|韩语|韓語|欧美|歐美|纯音乐|純音樂|古典|爵士|摇滚|搖滾|民谣|民謠|蓝调|藍調|电子|電子|新世纪|交响|钢琴|小提琴|原声|配乐|嘻哈|说唱/iu

export function looksLikeSmartPlaylistQuery(query: string): boolean {
  const q = query.trim()
  if (q.length < 2 || q.length > 240) return false
  return SMART_QUERY_HINT_RE.test(q)
}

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
    const q = query.trim()
    if (!window.musicBridgeEngines || !looksLikeSmartPlaylistQuery(q)) {
      draft.value = null
      error.value = ''
      savedNotice.value = ''
      lastQuery.value = q
      return
    }
    const seq = ++requestSeq
    lastQuery.value = q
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
      if (seq !== requestSeq) return
      if (!res.intent.isSmartPlaylistIntent && res.tracks.length === 0) {
        draft.value = null
        return
      }
      draft.value = res
      playlistTitle.value = res.intent.suggestedTitle || q
      selectedIds.value = new Set(res.tracks.map(t => t.trackId))
    } catch (err) {
      if (seq !== requestSeq) return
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
      savedNotice.value = `已保存歌单「${res.name}」（${res.savedCount} 首）`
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
