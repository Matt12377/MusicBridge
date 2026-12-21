<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue'
const isRoonAlbumReference = (v: unknown): v is string => typeof v === 'string' && /^musicbridge-v2-entity-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(v)
import type {
  MobileFavoriteAlbumRecord,
  MobilePersonalPlaylistRecord,
  MobileTrack,
  MobileTrackSelection,
} from '@music-bridge/contracts'
import { mousaArtworkKey } from '../mousa-artwork-context.js'
import { useCorrections } from '../manual-corrections.js'
import { useMousaOne } from '../composables/useMousaOne.js'
import SafeArtwork from './SafeArtwork.vue'
import TapeCollectionMatcherPanel, { type MatcherInitialPlaylist } from './recording/TapeCollectionMatcherPanel.vue'

const emit = defineEmits<{
  'open-recording': []
  toast: [message: string]
}>()

const mousaArtwork = inject(mousaArtworkKey, undefined)
const corrections = useCorrections()
const mousaOne = useMousaOne()
mousaOne.ensureLoaded()

function personalTrackArtwork(track: MobileTrack): string | undefined {
  if (!mousaArtwork || track.source !== 'local') return undefined
  return mousaArtwork.resolveTrackId(track.sourceItemId || track.id)
}

const activeTab = ref<'playlists' | 'favorites'>('playlists')
const loading = ref(false)
const busy = ref(false)
const unavailableReason = ref('')
const error = ref('')

const collectionRevision = ref('')
const playlists = ref<readonly MobilePersonalPlaylistRecord[]>([])
const selectedPlaylist = ref<MobilePersonalPlaylistRecord | null>(null)
const playlistTracks = ref<readonly MobileTrack[]>([])
const loadedTracksPlaylistId = ref<string | null>(null)
const loadedTracksRevision = ref<string | null>(null)
const tracksLoadError = ref(false)
const tracksLoading = ref(false)

const tracksMatchSelection = computed(() => {
  const pl = selectedPlaylist.value
  return Boolean(
    pl &&
    !tracksLoading.value &&
    !tracksLoadError.value &&
    loadedTracksPlaylistId.value === pl.playlistId &&
    loadedTracksRevision.value === pl.playlistRevision,
  )
})

const favoritesRevision = ref('')
const favorites = ref<readonly MobileFavoriteAlbumRecord[]>([])

const createOpen = ref(false)
const editOpen = ref(false)
const deleteConfirmOpen = ref(false)
const tapeMatcherOpen = ref(false)
const matcherInitialPlaylist = computed<MatcherInitialPlaylist | null>(() => {
  const pl = selectedPlaylist.value
  if (!pl || !tracksMatchSelection.value || !playlistTracks.value.length) return null
  return {
    sourceKind: 'personal',
    playlistId: pl.playlistId,
    playlistRevision: pl.playlistRevision,
    title: pl.title,
    tracks: playlistTracks.value.map((t) => ({
      trackId: t.source === 'local' ? (t.sourceItemId || t.id) : t.id,
      versionId: t.versionId,
      contentRevision: t.contentRevision,
      title: t.title,
      artists: [...t.artists],
      durationMs: t.durationMs ?? null,
    })),
  }
})
function onMatcherOpenedWorkbench(): void {
  tapeMatcherOpen.value = false
  emit('toast', '已人工确认导入 Mac 录音工作台，未预留库存或启动录音。')
  emit('open-recording')
}
const draftTitle = ref('')
const draftIcon = ref<MobilePersonalPlaylistRecord['icon']>('music.note')
const draftDescription = ref('')

const iconOptions: readonly { value: MobilePersonalPlaylistRecord['icon']; label: string; glyph: string }[] = [
  { value: 'music.note', label: '音符', glyph: '♪' },
  { value: 'heart.fill', label: '爱心', glyph: '♥' },
  { value: 'star.fill', label: '星星', glyph: '★' },
  { value: 'headphones', label: '耳机', glyph: '🎧' },
  { value: 'sparkles', label: '闪光', glyph: '✦' },
  { value: 'waveform', label: '声波', glyph: '∿' },
]

function iconGlyph(icon: string): string {
  return iconOptions.find(item => item.value === icon)?.glyph ?? '♪'
}

function formatDuration(ms?: number | null): string {
  if (!ms || ms <= 0) return '—'
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${min}:${sec < 10 ? '0' : ''}${sec}`
}

function toSelection(track: MobileTrack): MobileTrackSelection {
  return {
    trackId: track.id,
    source: track.source,
    versionId: track.versionId,
    contentRevision: track.contentRevision,
  }
}

async function loadPlaylists(): Promise<void> {
  loading.value = true
  error.value = ''
  unavailableReason.value = ''
  try {
    const res = await window.musicBridge.personalContent({ action: 'listPlaylists' })
    if (!res.available) {
      unavailableReason.value = res.reason
      playlists.value = []
      return
    }
    if (res.action === 'listPlaylists') {
      collectionRevision.value = res.collectionRevision
      playlists.value = res.items
      if (selectedPlaylist.value) {
        const refreshed = res.items.find(p => p.playlistId === selectedPlaylist.value!.playlistId) ?? null
        selectedPlaylist.value = refreshed
        if (refreshed) await loadPlaylistTracks(refreshed)
        else {
          playlistTracks.value = []
          loadedTracksPlaylistId.value = null
          loadedTracksRevision.value = null
          tracksLoadError.value = false
        }
      }
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '个人歌单读取失败，请重试。'
  } finally {
    loading.value = false
  }
}

let tracksRequestGeneration = 0

async function loadPlaylistTracks(playlist: MobilePersonalPlaylistRecord): Promise<void> {
  const generation = ++tracksRequestGeneration
  selectedPlaylist.value = playlist
  // 切换歌单时立刻清空旧歌单曲目并解除归属绑定，防止慢加载期间串发上一歌单的曲目（F02）
  playlistTracks.value = []
  loadedTracksPlaylistId.value = null
  loadedTracksRevision.value = null
  tracksLoadError.value = false
  tracksLoading.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'listPlaylistTracks',
      playlistId: playlist.playlistId,
      playlistRevision: playlist.playlistRevision,
    })
    if (generation !== tracksRequestGeneration) return
    if (!res.available) {
      unavailableReason.value = res.reason
      tracksLoadError.value = true
      return
    }
    if (res.action === 'listPlaylistTracks') {
      selectedPlaylist.value = res.playlist
      playlistTracks.value = res.items
      loadedTracksPlaylistId.value = res.playlist.playlistId
      loadedTracksRevision.value = res.playlist.playlistRevision
    }
  } catch (err) {
    if (generation === tracksRequestGeneration) {
      tracksLoadError.value = true
      error.value = err instanceof Error ? err.message : '歌单曲目读取失败。'
    }
  } finally {
    if (generation === tracksRequestGeneration) tracksLoading.value = false
  }
}

async function loadFavorites(): Promise<void> {
  loading.value = true
  error.value = ''
  unavailableReason.value = ''
  try {
    const res = await window.musicBridge.personalContent({ action: 'listFavorites' })
    if (!res.available) {
      unavailableReason.value = res.reason
      favorites.value = []
      return
    }
    if (res.action === 'listFavorites') {
      favoritesRevision.value = res.favoritesRevision
      favorites.value = res.items
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '跨端收藏读取失败，请重试。'
  } finally {
    loading.value = false
  }
}

function openCreate(): void {
  draftTitle.value = ''
  draftIcon.value = 'music.note'
  draftDescription.value = ''
  createOpen.value = true
  editOpen.value = false
}

function openEdit(): void {
  if (!selectedPlaylist.value) return
  draftTitle.value = selectedPlaylist.value.title
  draftIcon.value = selectedPlaylist.value.icon
  draftDescription.value = selectedPlaylist.value.description
  editOpen.value = true
  createOpen.value = false
}

async function submitCreate(): Promise<void> {
  if (!draftTitle.value.trim() || !collectionRevision.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'createPlaylist',
      expectedCollectionRevision: collectionRevision.value,
      draft: {
        title: draftTitle.value.trim(),
        icon: draftIcon.value,
        description: draftDescription.value.trim(),
      },
    })
    if (res.available && res.action === 'receipt') {
      createOpen.value = false
      selectedPlaylist.value = res.receipt.playlist
      emit('toast', `已创建歌单「${res.receipt.playlist.title}」，已同步至 iPhone`)
      await loadPlaylists()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '创建歌单失败。'
  } finally {
    busy.value = false
  }
}

async function submitEdit(): Promise<void> {
  const pl = selectedPlaylist.value
  if (!pl || !draftTitle.value.trim() || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'updatePlaylist',
      playlistId: pl.playlistId,
      expectedRevision: pl.playlistRevision,
      draft: {
        title: draftTitle.value.trim(),
        icon: draftIcon.value,
        description: draftDescription.value.trim(),
      },
    })
    if (res.available && res.action === 'receipt') {
      editOpen.value = false
      selectedPlaylist.value = res.receipt.playlist
      emit('toast', `已更新歌单「${res.receipt.playlist.title}」`)
      await loadPlaylists()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新歌单失败。'
  } finally {
    busy.value = false
  }
}

async function confirmDelete(): Promise<void> {
  const pl = selectedPlaylist.value
  if (!pl || !collectionRevision.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'deletePlaylist',
      playlistId: pl.playlistId,
      expectedCollectionRevision: collectionRevision.value,
    })
    if (res.available && res.action === 'deleted') {
      deleteConfirmOpen.value = false
      selectedPlaylist.value = null
      playlistTracks.value = []
      emit('toast', `已删除歌单「${pl.title}」`)
      await loadPlaylists()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '删除歌单失败。'
  } finally {
    busy.value = false
  }
}

async function removeTrack(track: MobileTrack): Promise<void> {
  const pl = selectedPlaylist.value
  if (!pl || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'removePlaylistTrack',
      playlistId: pl.playlistId,
      expectedRevision: pl.playlistRevision,
      selection: toSelection(track),
    })
    if (res.available && res.action === 'receipt') {
      selectedPlaylist.value = res.receipt.playlist
      emit('toast', `已从歌单移除「${track.title}」`)
      await loadPlaylists()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '移除歌曲失败。'
  } finally {
    busy.value = false
  }
}

async function moveTrack(index: number, delta: -1 | 1): Promise<void> {
  const pl = selectedPlaylist.value
  const target = index + delta
  if (!pl || busy.value || target < 0 || target >= playlistTracks.value.length) return
  const nextOrder = [...playlistTracks.value]
  const [moved] = nextOrder.splice(index, 1)
  nextOrder.splice(target, 0, moved!)
  busy.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'reorderPlaylistTracks',
      playlistId: pl.playlistId,
      expectedRevision: pl.playlistRevision,
      orderedSelections: nextOrder.map(toSelection),
    })
    if (res.available && res.action === 'receipt') {
      selectedPlaylist.value = res.receipt.playlist
      playlistTracks.value = nextOrder
      loadedTracksPlaylistId.value = res.receipt.playlist.playlistId
      loadedTracksRevision.value = res.receipt.playlist.playlistRevision
      await loadPlaylists()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '调整顺序失败。'
  } finally {
    busy.value = false
  }
}

async function exportM3u8(): Promise<void> {
  const pl = selectedPlaylist.value
  if (!pl || !tracksMatchSelection.value || !playlistTracks.value.length || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'exportPlaylistM3u8',
      playlistId: pl.playlistId,
      playlistRevision: pl.playlistRevision,
    })
    if (res.available && res.action === 'exported' && res.exported) {
      emit('toast', `已导出 M3U8（共 ${res.trackCount} 首）`)
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '导出 M3U8 失败。'
  } finally {
    busy.value = false
  }
}

const RECORDING_DRAFT_MAX_TRACKS = 100
const localTracksInPlaylist = computed(() => playlistTracks.value.filter(t => t.source === 'local'))
const selectedPlaylistFollowedOnOne = computed(() =>
  selectedPlaylist.value ? mousaOne.isPlaylistFollowed(selectedPlaylist.value.playlistId) : false,
)

async function toggleFollowOnMousaOne(): Promise<void> {
  const pl = selectedPlaylist.value
  if (!pl || !tracksMatchSelection.value || mousaOne.busy.value) return
  if (selectedPlaylistFollowedOnOne.value) {
    const res = await mousaOne.unfollowPlaylist(pl.playlistId)
    emit('toast', res.message)
    return
  }
  const localIds = localTracksInPlaylist.value.map(t => t.sourceItemId || t.id)
  if (!localIds.length) {
    emit('toast', '该歌单暂无本地原件曲目可跟进到 Mousa One。')
    return
  }
  const orderedIds = playlistTracks.value
    .slice(0, 500)
    .map(t => (t.source === 'local' ? (t.sourceItemId || t.id) : t.id))
  const res = await mousaOne.followPlaylist(pl.playlistId, pl.title, orderedIds)
  emit('toast', res.message)
}

async function sendToRecordingDraft(): Promise<void> {
  const pl = selectedPlaylist.value
  if (!pl || !tracksMatchSelection.value || !playlistTracks.value.length || busy.value) return
  // 原子快照当前已核对归属的歌单身份与曲目，防止异步期间切换导致串歌单（F02）
  const snapshotTitle = pl.title
  const snapshotTracks = [...playlistTracks.value]
  const totalTrackCount = snapshotTracks.length
  const truncatedCount = Math.max(0, totalTrackCount - RECORDING_DRAFT_MAX_TRACKS)
  busy.value = true
  error.value = ''
  try {
    const candidates = snapshotTracks.slice(0, RECORDING_DRAFT_MAX_TRACKS)
    const references: string[] = []
    const seen = new Set<string>()
    for (const track of candidates) {
      const direct = track.source === 'local' ? track.sourceItemId : track.id
      if (isRoonAlbumReference(direct)) {
        if (!seen.has(direct)) { seen.add(direct); references.push(direct) }
        continue
      }
      if (typeof window.musicBridge.matchLibraryTrack !== 'function') continue
      try {
        const matched = await window.musicBridge.matchLibraryTrack({
          id: direct,
          title: track.title,
          artists: [...track.artists],
          album: '',
          ...(typeof track.durationMs === 'number' && track.durationMs > 0 ? { durationMs: track.durationMs } : {}),
        })
        const ref = (matched.state === 'CONFIRMED' || matched.state === 'MANUAL') ? matched.candidate?.reference : undefined
        if (ref && isRoonAlbumReference(ref) && !seen.has(ref)) {
          seen.add(ref)
          references.push(ref)
        }
      } catch {
        // 单曲匹配失败不中断其余曲目核对
      }
    }
    if (!references.length) {
      error.value = '录音草稿目前需要 Roon 曲库引用；未能在当前 Roon 中匹配到该歌单的曲目。请先确认 Roon 已连接，或在「录音」工作台中直接从 Roon 选曲。'
      return
    }
    await window.musicBridge.appendMasterDraft({
      commandId: crypto.randomUUID(),
      title: `${snapshotTitle} · 磁带母带`,
      programType: 'compilation',
      references,
      userConfirmed: true,
    })
    // 明确提示超过单次 100 首上限时的截断范围（F05）
    if (truncatedCount > 0) {
      emit(
        'toast',
        `已将「${snapshotTitle}」前 ${candidates.length} 首中匹配到的 ${references.length} 首 Roon 曲目发送到录音草稿（单次上限 ${RECORDING_DRAFT_MAX_TRACKS} 首，其余 ${truncatedCount} 首未包含）`,
      )
    } else {
      emit('toast', references.length === candidates.length
        ? `已将「${snapshotTitle}」匹配到的 ${references.length} 首 Roon 曲目发送到录音草稿`
        : `已将「${snapshotTitle}」中匹配到的 ${references.length}/${candidates.length} 首 Roon 曲目发送到录音草稿`)
    }
    emit('open-recording')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '发送到录音草稿失败，请检查曲目来源。'
  } finally {
    busy.value = false
  }
}

async function removeFavoriteAlbum(record: MobileFavoriteAlbumRecord): Promise<void> {
  if (!favoritesRevision.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await window.musicBridge.personalContent({
      action: 'setAlbumFavorite',
      albumId: record.album.id,
      source: record.album.source,
      expectedRevision: favoritesRevision.value,
      isFavorite: false,
    })
    if (res.available) {
      emit('toast', `已取消收藏专辑「${record.album.title}」`)
      await loadFavorites()
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '取消收藏失败。'
  } finally {
    busy.value = false
  }
}

function switchTab(tab: 'playlists' | 'favorites'): void {
  activeTab.value = tab
  if (tab === 'playlists') void loadPlaylists()
  else void loadFavorites()
}

onMounted(() => {
  void loadPlaylists()
})
</script>

<template>
  <section class="view personal-content-view" aria-labelledby="personal-playlists-heading">
    <div class="view-heading">
      <div>
        <p class="section-kicker">Mac ↔ iPhone 共享</p>
        <h2 id="personal-playlists-heading">个人歌单与跨端收藏</h2>
        <p class="lede">与 iPhone 上的个人歌单和「我的收藏」共用同一份权威数据，支持排序、导出 M3U8 及一键发送到录音草稿。</p>
      </div>
      <div class="button-row">
        <button type="button" class="secondary-button" :class="{ active: activeTab === 'playlists' }" @click="switchTab('playlists')">
          个人歌单 ({{ playlists.length }})
        </button>
        <button type="button" class="secondary-button" :class="{ active: activeTab === 'favorites' }" @click="switchTab('favorites')">
          跨端收藏 ({{ favorites.length }})
        </button>
        <button v-if="activeTab === 'playlists' && !unavailableReason" type="button" class="primary-button" :disabled="busy || loading" @click="openCreate">
          + 新建歌单
        </button>
        <button type="button" class="secondary-button" :disabled="loading || busy" @click="activeTab === 'playlists' ? loadPlaylists() : loadFavorites()">
          刷新
        </button>
      </div>
    </div>

    <div v-if="unavailableReason" class="empty-state">
      <h3>跨端内容服务未开启</h3>
      <p>{{ unavailableReason }}</p>
    </div>

    <p v-if="error" class="persistent-error" role="alert">{{ error }}</p>

    <template v-if="activeTab === 'playlists' && !unavailableReason">
      <form v-if="createOpen || editOpen" class="playlist-form-card" @submit.prevent="createOpen ? submitCreate() : submitEdit()">
        <h3>{{ createOpen ? '新建个人歌单' : '编辑歌单' }}</h3>
        <div class="form-grid">
          <label>
            <span>歌单名称</span>
            <input v-model="draftTitle" type="text" maxlength="100" placeholder="例如：深夜爵士 / 磁带 A 面精选" required />
          </label>
          <label>
            <span>图标</span>
            <div class="icon-picker">
              <button
                v-for="opt in iconOptions"
                :key="opt.value"
                type="button"
                class="icon-pill"
                :class="{ selected: draftIcon === opt.value }"
                @click="draftIcon = opt.value"
              >
                <span>{{ opt.glyph }}</span>
                <small>{{ opt.label }}</small>
              </button>
            </div>
          </label>
          <label>
            <span>描述（可选）</span>
            <textarea v-model="draftDescription" rows="2" maxlength="500" placeholder="写一段备注…"></textarea>
          </label>
        </div>
        <div class="button-row">
          <button type="submit" class="primary-button" :disabled="busy || !draftTitle.trim()">
            {{ createOpen ? '创建歌单' : '保存修改' }}
          </button>
          <button type="button" class="secondary-button" @click="createOpen = false; editOpen = false">取消</button>
        </div>
      </form>

      <div class="playlists-layout">
        <div class="playlists-list-pane">
          <p v-if="loading && !playlists.length" class="muted">正在读取个人歌单…</p>
          <div v-else-if="!playlists.length" class="empty-state">
            <h3>还没有个人歌单</h3>
            <p>点击右上角「+ 新建歌单」，或在 iPhone 上创建后这里会自动同步显示。</p>
          </div>
          <ul v-else class="playlist-cards">
            <li v-for="pl in playlists" :key="pl.playlistId">
              <button
                type="button"
                class="playlist-card"
                :class="{ active: selectedPlaylist?.playlistId === pl.playlistId }"
                @click="loadPlaylistTracks(pl)"
              >
                <span class="playlist-glyph">{{ iconGlyph(pl.icon) }}</span>
                <span class="playlist-card-copy">
                  <strong>{{ pl.title }}</strong>
                  <small>{{ pl.trackCount }} 首歌曲{{ pl.description ? ` · ${pl.description}` : '' }}</small>
                </span>
              </button>
            </li>
          </ul>
        </div>

        <div class="playlist-detail-pane">
          <div v-if="!selectedPlaylist" class="empty-state">
            <h3>选择左侧歌单查看与管理</h3>
            <p>支持编辑信息、上下调整曲目顺序、移除歌曲、导出 M3U8，或直接发送到磁带录音草稿。</p>
          </div>
          <template v-else>
            <header class="detail-head">
              <div class="detail-title-group">
                <span class="detail-glyph">{{ iconGlyph(selectedPlaylist.icon) }}</span>
                <div>
                  <h3>{{ selectedPlaylist.title }}</h3>
                  <p v-if="selectedPlaylist.description" class="muted">{{ selectedPlaylist.description }}</p>
                  <p class="muted">共 {{ selectedPlaylist.trackCount }} 首 · 本地曲目 {{ localTracksInPlaylist.length }} 首</p>
                </div>
              </div>
              <div class="button-row">
                <button type="button" class="secondary-button" :disabled="busy" @click="openEdit">编辑</button>
                <button type="button" class="secondary-button" :disabled="busy || !tracksMatchSelection || !playlistTracks.length" @click="exportM3u8">导出 M3U8</button>
                <button
                  v-if="mousaOne.hasBoundDevices.value"
                  type="button"
                  class="secondary-button"
                  data-mousa-one-follow-playlist
                  :disabled="busy || mousaOne.busy.value || !tracksMatchSelection || (!selectedPlaylistFollowedOnOne && !localTracksInPlaylist.length)"
                  @click="toggleFollowOnMousaOne"
                >
                  {{ selectedPlaylistFollowedOnOne ? `取消 ${mousaOne.activeDevice.value?.deviceName ?? 'Mousa One'} 跟进` : `跟进到 ${mousaOne.activeDevice.value?.deviceName ?? 'Mousa One'}` }}
                </button>
                <button
                  type="button"
                  class="secondary-button"
                  data-mousa-match-collection-tape
                  :disabled="busy || !tracksMatchSelection || !playlistTracks.length"
                  @click="tapeMatcherOpen = !tapeMatcherOpen"
                >
                  {{ tapeMatcherOpen ? '收起配带面板' : '匹配我的磁带' }}
                </button>
                <button type="button" class="primary-button" :disabled="busy || !tracksMatchSelection || !playlistTracks.length" @click="sendToRecordingDraft">
                  发送到录音草稿
                </button>
                <button type="button" class="text-button danger" :disabled="busy" @click="deleteConfirmOpen = true">删除歌单</button>
              </div>
            </header>

            <div v-if="deleteConfirmOpen" class="confirm-banner">
              <p>确定删除歌单「{{ selectedPlaylist.title }}」吗？仅删除歌单，不会影响音乐库原文件。</p>
              <div class="button-row">
                <button type="button" class="secondary-button danger" :disabled="busy" @click="confirmDelete">确认删除</button>
                <button type="button" class="secondary-button" @click="deleteConfirmOpen = false">取消</button>
              </div>
            </div>

            <TapeCollectionMatcherPanel
              v-if="tapeMatcherOpen && matcherInitialPlaylist"
              :initial-playlist="matcherInitialPlaylist"
              @close="tapeMatcherOpen = false"
              @open-workbench-draft="onMatcherOpenedWorkbench"
            />

            <p v-if="tracksLoading" class="muted">正在读取歌单曲目…</p>
            <div v-else-if="!playlistTracks.length" class="empty-state">
              <p>这个歌单还没有歌曲；可在本地专辑详情页或 iPhone 上向此歌单加歌。</p>
            </div>
            <ol v-else class="track-order-list">
              <li v-for="(track, index) in playlistTracks" :key="`${track.source}:${track.id}:${track.versionId}`" class="track-order-row">
                <span class="row-num">{{ index + 1 }}</span>
                <SafeArtwork class="personal-track-thumb" :src="personalTrackArtwork(track)" :alt="`${track.title} 封面`" />
                <div class="row-main">
                  <strong>{{ track.title }}</strong>
                  <small>{{ track.artists.join(' / ') || '未知艺人' }} · {{ track.editionLabel }}</small>
                </div>
                <span class="source-pill">{{ track.source === 'local' ? '本地' : '网易云' }}</span>
                <span class="row-dur">{{ formatDuration(track.durationMs) }}</span>
                <div class="row-actions">
                  <button
                    v-if="corrections && track.source === 'local'"
                    type="button"
                    class="icon-btn"
                    aria-label="在访达中打开所在文件夹"
                    title="在访达中打开所在文件夹"
                    @click="corrections.reveal(track.sourceItemId || track.id)"
                  ><i class="bi bi-folder2-open" aria-hidden="true"></i></button>
                  <button type="button" class="icon-btn" :disabled="busy || index === 0" title="上移" @click="moveTrack(index, -1)">↑</button>
                  <button type="button" class="icon-btn" :disabled="busy || index === playlistTracks.length - 1" title="下移" @click="moveTrack(index, 1)">↓</button>
                  <button type="button" class="text-button danger" :disabled="busy" @click="removeTrack(track)">移出</button>
                </div>
              </li>
            </ol>
          </template>
        </div>
      </div>
    </template>

    <template v-else-if="activeTab === 'favorites' && !unavailableReason">
      <p v-if="loading && !favorites.length" class="muted">正在读取跨端星标收藏…</p>
      <div v-else-if="!favorites.length" class="empty-state">
        <h3>还没有跨端收藏</h3>
        <p>在本地专辑页或 iPhone 上点击星标收藏的专辑与单曲会实时同步到这里。</p>
      </div>
      <div v-else class="favorites-grid">
        <article v-for="fav in favorites" :key="`${fav.album.source}:${fav.album.id}`" class="favorite-card">
          <div class="favorite-card-head">
            <span class="source-pill">{{ fav.album.source === 'local' ? '本地' : '网易云' }}</span>
            <span v-if="fav.albumFavorite" class="star-tag">★ 整专收藏</span>
            <span v-if="fav.favoriteTracks.length" class="muted">{{ fav.favoriteTracks.length }} 首星标单曲</span>
          </div>
          <h4>{{ fav.album.title }}</h4>
          <p class="muted">{{ fav.album.artists.join(' / ') || '未知艺人' }} · {{ fav.album.editionLabel }}</p>
          <div v-if="fav.albumFavorite" class="button-row">
            <button type="button" class="text-button danger" :disabled="busy" @click="removeFavoriteAlbum(fav)">取消整专收藏</button>
          </div>
        </article>
      </div>
    </template>
  </section>
</template>

<style scoped>
.personal-content-view { display: grid; gap: 20px; }
.playlist-form-card { padding: 18px; border: 1px solid var(--mb-glass-border); border-radius: 14px; background: var(--mb-glass-clear); display: grid; gap: 14px; }
.form-grid { display: grid; gap: 12px; }
.form-grid label { display: grid; gap: 6px; font-size: 13px; color: var(--mb-text-secondary); }
.form-grid input, .form-grid textarea { padding: 9px 12px; border-radius: 8px; border: 1px solid var(--mb-glass-border); background: var(--mb-bg-base); color: var(--mb-text-primary); font: inherit; }
.icon-picker { display: flex; flex-wrap: wrap; gap: 8px; }
.icon-pill { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--mb-glass-border); background: transparent; color: var(--mb-text-primary); cursor: pointer; }
.icon-pill.selected { border-color: var(--mb-accent); background: color-mix(in srgb, var(--mb-accent) 16%, transparent); }
.playlists-layout { display: grid; grid-template-columns: minmax(240px, 320px) minmax(0, 1fr); gap: 20px; align-items: start; }
.playlist-cards { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
.playlist-card { width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px; border-radius: 12px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-clear); color: var(--mb-text-primary); text-align: left; cursor: pointer; }
.playlist-card.active { border-color: var(--mb-accent); background: color-mix(in srgb, var(--mb-accent) 12%, transparent); }
.playlist-glyph, .detail-glyph { width: 40px; height: 40px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; font-size: 20px; background: color-mix(in srgb, var(--mb-accent) 18%, transparent); flex-shrink: 0; }
.detail-glyph { width: 52px; height: 52px; font-size: 26px; }
.playlist-card-copy { display: grid; gap: 3px; min-width: 0; }
.playlist-card-copy strong, .playlist-card-copy small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.playlist-card-copy small, .muted { color: var(--mb-text-secondary); font-size: 12px; }
.playlist-detail-pane { padding: 18px; border: 1px solid var(--mb-glass-border); border-radius: 14px; background: var(--mb-glass-clear); display: grid; gap: 16px; }
.detail-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.detail-title-group { display: flex; align-items: center; gap: 14px; }
.detail-title-group h3 { margin: 0 0 4px; font-size: 20px; }
.detail-title-group p { margin: 0; }
.confirm-banner { padding: 12px 14px; border-radius: 10px; border: 1px solid var(--mb-danger, #e55); background: color-mix(in srgb, #e55 10%, transparent); display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.track-order-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 4px; }
.track-order-row { display: grid; grid-template-columns: 28px 36px minmax(0, 1fr) auto auto auto; align-items: center; gap: 12px; padding: 10px 8px; border-bottom: 1px solid var(--mb-glass-border); }
.personal-track-thumb { width: 36px; height: 36px; border-radius: 6px; overflow: hidden; flex: 0 0 36px; }
.personal-track-thumb :deep(img) { width: 100%; height: 100%; object-fit: cover; display: block; }
.row-num, .row-dur { color: var(--mb-text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.row-main { display: grid; gap: 2px; min-width: 0; }
.row-main strong, .row-main small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-main small { color: var(--mb-text-secondary); font-size: 12px; }
.source-pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--mb-glass-border); color: var(--mb-text-secondary); }
.star-tag { font-size: 11px; color: var(--mb-accent); font-weight: 600; }
.row-actions { display: inline-flex; align-items: center; gap: 6px; }
.icon-btn { width: 28px; height: 28px; border-radius: 6px; border: 1px solid var(--mb-glass-border); background: transparent; color: var(--mb-text-primary); cursor: pointer; }
.icon-btn:disabled { opacity: 0.35; cursor: default; }
.danger { color: var(--mb-danger, #e55); }
.favorites-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px; }
.favorite-card { padding: 14px; border: 1px solid var(--mb-glass-border); border-radius: 12px; background: var(--mb-glass-clear); display: grid; gap: 8px; }
.favorite-card h4 { margin: 0; font-size: 15px; }
.favorite-card p { margin: 0; }
.favorite-card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
@media (max-width: 820px) { .playlists-layout { grid-template-columns: 1fr; } }
</style>
