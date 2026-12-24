<script setup lang="ts">
import { useCorrections } from '../../../manual-corrections.js'
const corrections = useCorrections()
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { LocalRootView } from '@music-bridge/contracts'
import { foldAlbumsIntoWorks, refreshFoldedAlbumsResult, type FoldedAlbumEditionRef } from '../../../../../../../../packages/bridge-core/src/governance/work-folding.js'
import type { LocalAlbumArtworkWindow, LocalAlbumBrowserSnapshot, LocalAlbumFilter, LocalAlbumSummary } from '../../../composables/application/local-library-browser/types.js'
import { LOCAL_ALBUM_STATUSES } from '../../../composables/application/local-library-browser/types.js'
import { appearanceKey } from '../../../appearance.js'
import LocalAlbumGrid from './LocalAlbumGrid.vue'
import LocalAlbumMosaicCanvas from './LocalAlbumMosaicCanvas.vue'
import LocalAlbumDetail from './LocalAlbumDetail.vue'
import {
  isLocalAlbumDsd,
  isLocalAlbumHires,
  isLocalAlbumMaster,
  isLocalAlbumSplit,
  isLocalAlbumWholeDisc,
  LOCAL_ALBUM_FILTER_LABELS,
} from './presentation.js'

const props = withDefaults(defineProps<{
  state: LocalAlbumBrowserSnapshot
  roots?: readonly LocalRootView[]
  playbackPending?: boolean
  readAvailable?: boolean
  /** 嵌在本地音乐页时共用父页标题与内容宽度；读写和选择语义不变。 */
  embedded?: boolean
  showControls?: boolean
  emptyTitle?: string
  emptyCopy?: string
  backLabel?: string
}>(), { roots: () => [], playbackPending: false, readAvailable: true, embedded: false, showControls: true })
const emit = defineEmits<{
  search: [request: { query: string; rootId: string | null; filter: LocalAlbumFilter }]
  select: [album: LocalAlbumSummary, scrollTop: number]
  back: []
  retry: []
  'load-more': []
  'retry-detail': []
  'load-more-tracks': []
  'ensure-artwork': [album: LocalAlbumSummary]
  'artwork-window': [window: LocalAlbumArtworkWindow]
  'retry-artwork': [album: LocalAlbumSummary]
  'update:scrollTop': [scrollTop: number]
  play: [trackId: string]
  queue: [trackId: string]
  'play-next': [trackId: string]
  'open-track': [trackId: string]
}>()
const root = ref<HTMLElement | null>(null), searchInput = ref<HTMLInputElement | null>(null)
const grid = ref<{ focusAlbum(albumId: string): boolean; refresh(): void } | null>(null), detail = ref<InstanceType<typeof LocalAlbumDetail> | null>(null)
const appearance = inject(appearanceKey, undefined)
const isAppleStyle = computed(() => appearance?.style.value === 'apple' || appearance?.style.value === 'coda')
const appleWallMode = ref<'mosaic' | 'grid'>('mosaic')
const foldEditions = ref(true)
const useAppleMosaic = computed(() => isAppleStyle.value && !props.showControls && appleWallMode.value === 'mosaic')
const mosaicScopeKey = computed(() => `${props.state.rootId ?? ''}|${props.state.filter}|${quickFilter.value}|${props.state.query}|${foldEditions.value ? 'folded' : 'all'}`)
const queryDraft = ref(props.state.query), rootDraft = ref(props.state.rootId ?? '')
const filters: readonly LocalAlbumFilter[] = ['all', ...LOCAL_ALBUM_STATUSES.filter(value => value !== 'missing-artwork' && value !== 'missing-lyrics')]
type QuickAlbumViewFilter = 'all' | 'split' | 'whole-disc' | 'master' | 'dsd' | 'hires' | 'flac' | 'wav'
const quickFilter = ref<QuickAlbumViewFilter>('all')
const quickFilterOptions: readonly { value: QuickAlbumViewFilter; label: string }[] = [
  { value: 'all', label: '全部格式' },
  { value: 'split', label: '已分轨' },
  { value: 'whole-disc', label: '整轨母带' },
  { value: 'master', label: '母带 / 发烧版' },
  { value: 'dsd', label: 'DSD / SACD' },
  { value: 'hires', label: 'Hi-Res 高解析' },
  { value: 'flac', label: 'FLAC' },
  { value: 'wav', label: 'WAV' },
]
function matchesQuickFilter(album: LocalAlbumSummary, mode: QuickAlbumViewFilter): boolean {
  if (mode === 'all') return true
  if (mode === 'split') return isLocalAlbumSplit(album)
  if (mode === 'whole-disc') return isLocalAlbumWholeDisc(album)
  if (mode === 'master') return isLocalAlbumMaster(album)
  const formats = album.audioFormats
  const hay = `${album.versionLabel ?? ''} ${album.sourceLabel ?? ''} ${album.title}`.toLowerCase()
  if (mode === 'dsd') return isLocalAlbumDsd(album)
  if (mode === 'hires') return isLocalAlbumHires(album)
  if (mode === 'flac') return formats !== undefined ? formats.includes('flac') : /(?:^|[^a-z0-9])flac(?:$|[^a-z0-9])/u.test(hay)
  if (mode === 'wav') return formats !== undefined ? formats.includes('wav') : /(?:^|[^a-z0-9])wav(?:e)?(?:$|[^a-z0-9])/u.test(hay)
  return true
}
let lastFoldCache: {
  items: readonly LocalAlbumSummary[]
  manualGroups: ReadonlyMap<string, string> | undefined
  result: ReturnType<typeof foldAlbumsIntoWorks<LocalAlbumSummary>>
} | null = null
function sameAlbumFoldStructure(previous: readonly LocalAlbumSummary[], next: readonly LocalAlbumSummary[]): boolean {
  if (previous.length !== next.length) return false
  for (let i = 0; i < previous.length; i += 1) {
    const a = previous[i]!
    const b = next[i]!
    if (a === b) continue
    if (
      a.id !== b.id
      || a.rootId !== b.rootId
      || a.revision !== b.revision
      || a.title !== b.title
      || a.trackCount !== b.trackCount
      || a.masterKind !== b.masterKind
      || a.versionLabel !== b.versionLabel
    ) {
      return false
    }
  }
  return true
}
const foldedLookup = computed(() => {
  const items = props.state.items
  const manualGroups = corrections?.groups.value
  // 封面观察回填（flushArtworkCounts）只更新单张封面的 artworkState/statuses，成员与修订均未变化；
  // 复用既有折叠结构并原位更新对象引用，避免 1.3 万张专辑重复全量多版本折叠阻塞渲染线程。
  if (lastFoldCache && lastFoldCache.manualGroups === manualGroups && sameAlbumFoldStructure(lastFoldCache.items, items)) {
    const result = refreshFoldedAlbumsResult(lastFoldCache.result, items)
    lastFoldCache = { items, manualGroups, result }
    return result
  }
  const result = foldAlbumsIntoWorks(items, {
    ...(manualGroups ? { manualGroups } : {}),
    foldMultiEditions: true,
    includeWholeDiscBackups: false,
    includeEmptyAlbums: false,
  })
  lastFoldCache = { items, manualGroups, result }
  return result
})
const foldingActive = computed(() => foldEditions.value && props.state.filter === 'all' && !props.state.query.trim() && quickFilter.value !== 'whole-disc')
const foldedHiddenCount = computed(() =>
  foldedLookup.value.stats.foldedMultiEditionCards + foldedLookup.value.stats.foldedWholeDiscBackupCount + foldedLookup.value.stats.hiddenEmptyCount,
)
const editionCountByAlbumId = computed<Readonly<Record<string, number>>>(() => {
  if (!foldingActive.value) return {}
  const map: Record<string, number> = {}
  for (const work of foldedLookup.value.works) {
    if (work.editionCount >= 2) map[work.primary.id] = work.editionCount
  }
  return map
})
const selectedWorkEditions = computed<readonly FoldedAlbumEditionRef[]>(() => {
  const album = props.state.selectedAlbum
  if (!album) return []
  return foldedLookup.value.workByAlbumKey.get(`${album.rootId}\0${album.id}`)?.editions ?? []
})
const displayedAlbums = computed(() => {
  const base = foldingActive.value
    ? foldedLookup.value.works.map(work => work.primary)
    : props.state.filter === 'all'
      ? props.state.items.filter(album => album.trackCount > 0)
      : props.state.items
  return quickFilter.value === 'all' ? base : base.filter(album => matchesQuickFilter(album, quickFilter.value))
})
function selectWorkEdition(edition: FoldedAlbumEditionRef): void {
  const target = props.state.items.find(item => item.id === edition.id && item.rootId === edition.rootId)
  if (!target) return
  if (props.state.selectedAlbum?.id === target.id && props.state.selectedAlbum?.rootId === target.rootId) return
  emit('select', target, origin?.scrollTop ?? props.state.scrollTop)
}
function selectQuickFilter(mode: QuickAlbumViewFilter): void {
  quickFilter.value = mode
}
const rootLabels = { ONLINE: '目录可读取', SOURCE_ROOT_OFFLINE: '源目录离线', REVOKED: '目录许可已撤销' }
const selectedRoot = computed(() => props.roots.find(item => item.root.id === props.state.selectedAlbum?.rootId))
const sourceUnavailable = computed(() => !!selectedRoot.value && selectedRoot.value.availability !== 'ONLINE')
const sourceStatus = computed(() => selectedRoot.value ? `${selectedRoot.value.label} · ${rootLabels[selectedRoot.value.availability]}` : '目录状态暂未读取')
let scrollRoot: HTMLElement | null = null, detailTrigger: HTMLElement | null = null, focusGeneration = 0
let origin: { albumId: string; scrollTop: number; query: string; rootId: string | null; filter: LocalAlbumFilter } | null = null

function submitSearch(filter = props.state.filter): void {
  if (!props.readAvailable) return
  emit('search', { query: queryDraft.value, rootId: rootDraft.value || null, filter })
}
function setFilter(filter: LocalAlbumFilter): void {
  if (!props.readAvailable || props.state.filter === filter) return
  emit('search', { query: props.state.query, rootId: props.state.rootId, filter })
}
function selectAlbum(album: LocalAlbumSummary, event: MouseEvent): void {
  detailTrigger = event.currentTarget as HTMLElement | null
  const scrollTop = scrollRoot?.scrollTop ?? props.state.scrollTop
  origin = { albumId: album.id, scrollTop, query: props.state.query, rootId: props.state.rootId, filter: props.state.filter }
  emit('select', album, scrollTop)
}
function captureScroll(): void { if (!props.state.selectedAlbum && scrollRoot) emit('update:scrollTop', scrollRoot.scrollTop) }
function retryBackgroundPage(): void {
  if (!props.state.active || !props.readAvailable || !props.state.hasMore || props.state.initialLoading || props.state.refreshing || props.state.loadingMore) return
  emit('load-more')
}
function clearSearch(): void { queryDraft.value = ''; submitSearch() }
function focusGallery(): void { (searchInput.value ?? root.value)?.focus({ preventScroll: true }) }
async function restoreGallery(generation: number): Promise<void> {
  await nextTick()
  if (generation !== focusGeneration || props.state.selectedAlbum) return
  const sameScope = origin && origin.query === props.state.query && origin.rootId === props.state.rootId && origin.filter === props.state.filter
  if (scrollRoot) scrollRoot.scrollTop = useAppleMosaic.value ? 0 : (sameScope ? origin!.scrollTop : props.state.scrollTop)
  grid.value?.refresh()
  if (sameScope && detailTrigger?.isConnected) { detailTrigger.focus({ preventScroll: true }); return }
  if (sameScope && grid.value?.focusAlbum(origin!.albumId)) return
  focusGallery()
}
watch(() => props.state.scrollTop, (top, previous) => {
  if (top !== 0 || previous === 0 || props.state.selectedAlbum) return
  origin = null
  if (scrollRoot) scrollRoot.scrollTop = 0
  void nextTick(() => grid.value?.refresh())
})
watch(() => props.state.query, value => { queryDraft.value = value })
watch(() => props.state.rootId, value => { rootDraft.value = value ?? '' })
watch(() => props.state.selectedAlbum?.id, (albumId, previousId) => {
  const generation = ++focusGeneration
  if (albumId) void nextTick(() => {
    if (generation !== focusGeneration || props.state.selectedAlbum?.id !== albumId) return
    if (scrollRoot) scrollRoot.scrollTop = 0
    detail.value?.focusHeading()
  })
  else if (previousId) void restoreGallery(generation)
})
function updateArtworkWindow(window: LocalAlbumArtworkWindow): void {
  const album = props.state.selectedAlbum
  emit('artwork-window', !props.state.active || !props.readAvailable ? { visible: [], nearby: [] } : album ? { visible: [album], nearby: [] } : window)
}
watch([() => props.state.active, () => props.readAvailable, () => props.state.selectedAlbum ? JSON.stringify([props.state.selectedAlbum.id, props.state.selectedAlbum.rootId,
  props.state.selectedAlbum.editionId, props.state.selectedAlbum.representativeTrackId, props.state.selectedAlbum.revision]) : null,
  () => props.state.artworkInvalidation?.albumKey === null || props.state.artworkInvalidation?.albumKey === props.state.selectedAlbum?.id ? props.state.artworkInvalidation?.epoch : 0], () => {
  const album = props.state.selectedAlbum
  if (!props.state.active || !props.readAvailable) { updateArtworkWindow({ visible: [], nearby: [] }); return }
  if (album) {
    updateArtworkWindow({ visible: [album], nearby: [] })
    const status = props.state.artwork[album.id]?.status ?? 'idle'
    if (status === 'idle' || status === 'ready') emit('ensure-artwork', album)
  }
}, { immediate: true })
onMounted(() => {
  scrollRoot = root.value?.closest<HTMLElement>('.content-scroll') ?? null
  scrollRoot?.addEventListener('scroll', captureScroll, { passive: true })
  if (!props.state.selectedAlbum && scrollRoot) scrollRoot.scrollTop = props.state.scrollTop
  else void nextTick(() => detail.value?.focusHeading())
})
onUnmounted(() => { focusGeneration++; scrollRoot?.removeEventListener('scroll', captureScroll); emit('artwork-window', { visible: [], nearby: [] }) })
</script>

<template>
  <section ref="root" class="local-album-browser" :class="{ view: !props.embedded, 'is-embedded': props.embedded, 'is-mosaic-active': useAppleMosaic && !props.state.selectedAlbum }" :aria-labelledby="props.state.selectedAlbum ? 'local-album-detail-heading' : 'local-album-browser-heading'" :tabindex="props.showControls ? undefined : -1" data-testid="local-album-browser">
    <div v-show="!props.state.selectedAlbum && !(props.backLabel && props.state.detailLoading)" class="local-album-gallery">
      <h2 v-if="!props.showControls" id="local-album-browser-heading" class="visually-hidden">本地音乐</h2>
      <header v-if="props.showControls" class="view-heading"><div :class="{ 'visually-hidden': props.embedded }"><p class="section-kicker">本地数字音乐</p><h2 id="local-album-browser-heading">本地音乐</h2><p class="lede">按专辑浏览已加入的音乐，保留版本与来源。</p></div><div class="button-row"><button type="button" class="text-button" :disabled="props.state.initialLoading || props.state.refreshing || !props.readAvailable" @click="emit('retry')"><i class="bi bi-arrow-clockwise" aria-hidden="true"></i> {{ props.state.refreshing ? '正在刷新…' : '刷新' }}</button></div></header>
      <form v-if="props.showControls" class="local-album-search" role="search" aria-label="搜索本地专辑" @submit.prevent="submitSearch()">
        <label for="local-album-search-query" class="visually-hidden">专辑、艺术家或版本</label><div class="local-album-search-field"><i class="bi bi-search" aria-hidden="true"></i><input id="local-album-search-query" ref="searchInput" v-model="queryDraft" type="search" maxlength="256" autocomplete="off" placeholder="搜索本地专辑、艺术家或版本" :disabled="!props.readAvailable"><button v-if="queryDraft" type="button" class="text-button" aria-label="清除本地专辑搜索" @click="clearSearch">清除</button></div>
        <label class="local-album-root-filter"><span class="visually-hidden">专辑来源目录</span><select v-model="rootDraft" :disabled="!props.readAvailable" aria-label="专辑来源目录"><option value="">全部已加入目录</option><option v-for="item in props.roots" :key="item.root.id" :value="item.root.id">{{ item.label }} · {{ rootLabels[item.availability] }}</option></select></label><button type="submit" class="secondary-button" :disabled="!props.readAvailable">搜索</button>
      </form>
      <div v-if="props.showControls" class="local-album-filters" role="group" aria-label="本地专辑筛选"><button v-for="filter in filters" :key="filter" type="button" class="text-button local-album-filter" :class="{ 'is-selected': props.state.filter === filter }" :aria-pressed="props.state.filter === filter" :disabled="!props.readAvailable" @click="setFilter(filter)">{{ LOCAL_ALBUM_FILTER_LABELS[filter] }} <span v-if="props.state.loaded">{{ props.state.counts[filter] }}</span></button></div>
      <div v-if="props.state.loaded && (props.state.items.length || props.state.filter !== 'all' || quickFilter !== 'all')" class="local-album-quick-filters" role="group" aria-label="音乐库快捷筛选">
        <button
          v-for="opt in quickFilterOptions"
          :key="opt.value"
          type="button"
          class="quick-filter-chip"
          :class="{ 'is-active': quickFilter === opt.value }"
          :aria-pressed="quickFilter === opt.value"
          :disabled="!props.readAvailable"
          @click="selectQuickFilter(opt.value)"
        >
          {{ opt.label }}
        </button>
        <button
          v-if="props.state.filter === 'all' && !props.state.query.trim() && quickFilter !== 'whole-disc'"
          type="button"
          class="quick-filter-chip"
          :class="{ 'is-active': foldEditions }"
          :aria-pressed="foldEditions"
          :disabled="!props.readAvailable"
          :title="foldEditions ? '当前按作品折叠多版本与整轨备份，点击展开全部独立发行' : '当前已展开全部独立发行，点击恢复按作品折叠'"
          @click="foldEditions = !foldEditions"
        >
          {{ foldEditions ? (foldedHiddenCount > 0 ? `合并多版本 · 已收拢 ${foldedHiddenCount}` : '合并多版本') : '展开全部发行' }}
        </button>
        <span v-if="quickFilter !== 'all'" class="quick-filter-count">{{ `当前匹配 ${displayedAlbums.length} / ${props.state.items.length} 张` }}</span>
        <button
          v-if="isAppleStyle && !props.showControls && appleWallMode === 'grid'"
          type="button"
          class="quick-filter-chip apple-mosaic-return-chip"
          @click="appleWallMode = 'mosaic'"
        >画廊墙</button>
      </div>
      <div v-if="props.showControls" class="local-album-result-summary" aria-live="polite"><span v-if="props.state.loaded">{{ props.state.total }} 张专辑<span v-if="props.state.query"> · “{{ props.state.query }}”</span></span><span v-if="props.state.initialLoading || props.state.refreshing" role="status">正在读取…</span><span v-if="props.state.stale">正在显示上次成功读取的结果</span></div>
      <p v-if="props.state.refreshError || props.state.error && props.state.items.length" class="persistent-error" role="alert">{{ props.state.refreshError || props.state.error }} <button type="button" class="inline-action" :disabled="props.state.refreshing" @click="emit('retry')">重试读取</button></p>
      <div v-if="props.state.backgroundArtwork && props.state.items.length" class="local-album-background-status" aria-live="polite">
        <span v-if="props.state.reconciling">目录正在更新 · 已显示 {{ props.state.items.length }} 张专辑</span>
        <span v-else>已载入 {{ props.state.items.length }} / {{ props.state.total }} 张专辑</span>
        <span v-if="props.state.loadingMore" role="status">正在继续载入专辑…</span>
        <span v-if="props.state.backgroundArtwork.running" role="status">正在准备封面 {{ props.state.backgroundArtwork.completed }} / {{ props.state.backgroundArtwork.total }}</span>
        <span v-else>封面检查进度 {{ props.state.backgroundArtwork.completed }} / {{ props.state.backgroundArtwork.total }}</span>
        <span v-if="props.state.loadMoreError" class="persistent-error" role="alert">{{ props.state.loadMoreError }} <button type="button" class="inline-action" :disabled="!props.state.active || !props.readAvailable || props.state.initialLoading || props.state.refreshing || props.state.loadingMore" @click="retryBackgroundPage">重试载入专辑</button></span>
      </div>
      <LocalAlbumMosaicCanvas
        v-if="useAppleMosaic"
        ref="grid"
        :albums="displayedAlbums"
        :edition-counts="editionCountByAlbumId"
        :scope-key="mosaicScopeKey"
        :empty-title="props.emptyTitle"
        :empty-copy="props.emptyCopy"
        :artwork="props.state.artwork"
        :artwork-invalidation="props.state.artworkInvalidation"
        :active="props.state.active && !props.state.selectedAlbum"
        :loaded="props.state.loaded"
        :initial-loading="props.state.initialLoading"
        :refreshing="props.state.refreshing"
        :reconciling="props.state.reconciling"
        :loading-more="props.state.loadingMore"
        :has-more="props.state.hasMore"
        :total="props.state.total"
        :error="props.state.error"
        :load-more-error="props.state.loadMoreError"
        :searching="!!props.state.query"
        :filtering="props.state.filter !== 'all' || quickFilter !== 'all'"
        :read-available="props.readAvailable"
        @select="selectAlbum"
        @retry="emit('retry')"
        @load-more="emit('load-more')"
        @artwork-window="updateArtworkWindow"
        @ensure-artwork="emit('ensure-artwork', $event)"
        @retry-artwork="emit('retry-artwork', $event)"
        @switch-grid="appleWallMode = 'grid'"
      />
      <LocalAlbumGrid v-else ref="grid" :albums="displayedAlbums" :edition-counts="editionCountByAlbumId" :empty-title="props.emptyTitle" :empty-copy="props.emptyCopy" :show-page-status="!props.state.backgroundArtwork" :artwork="props.state.artwork" :artwork-invalidation="props.state.artworkInvalidation" :active="props.state.active && !props.state.selectedAlbum" :loaded="props.state.loaded" :initial-loading="props.state.initialLoading" :refreshing="props.state.refreshing" :reconciling="props.state.reconciling" :loading-more="props.state.loadingMore" :has-more="props.state.hasMore" :total="foldingActive ? displayedAlbums.length : props.state.total" :error="props.state.error" :load-more-error="props.state.loadMoreError" :searching="!!props.state.query" :filtering="props.state.filter !== 'all' || quickFilter !== 'all'" :read-available="props.readAvailable" @select="selectAlbum" @retry="emit('retry')" @load-more="emit('load-more')" @artwork-window="updateArtworkWindow" @ensure-artwork="emit('ensure-artwork', $event)" @retry-artwork="emit('retry-artwork', $event)" />
    </div>
    <LocalAlbumDetail v-if="props.state.selectedAlbum" ref="detail" :back-label="props.backLabel" :album="props.state.selectedAlbum" :work-editions="selectedWorkEditions" :tracks="props.state.tracks" :artwork="props.state.artwork[props.state.selectedAlbum.id]" :total="props.state.trackTotal" :has-more="props.state.tracksHasMore" :initial-loading="props.state.detailLoading" :loading-more="props.state.detailLoadingMore" :error="props.state.detailError" :refresh-error="props.state.detailRefreshError" :load-more-error="props.state.detailLoadMoreError" :stale="props.state.detailStale" :playback-pending="props.playbackPending" :read-available="props.readAvailable" :source-unavailable="sourceUnavailable" :source-status="sourceStatus" @back="emit('back')" @select-edition="selectWorkEdition" @play="emit('play', $event)" @queue="emit('queue', $event)" @play-next="emit('play-next', $event)" @open-track="emit('open-track', $event)" @retry="emit('retry-detail')" @load-more="emit('load-more-tracks')" @retry-artwork="emit('retry-artwork', $event)" />
  </section>
</template>

<style scoped>
.local-album-browser { min-width: 0; container-type: inline-size; }
.local-album-browser.is-embedded { margin: 0; padding: 0; }
.local-album-browser.is-embedded .view-heading { min-height: 44px; margin-bottom: 8px; justify-content: flex-end; }
.local-album-browser.is-embedded .local-album-filters { gap: 4px 12px; }
.local-album-browser.is-embedded .local-album-result-summary { margin-bottom: 8px; }

.local-album-search { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin: 0 0 12px; }
.local-album-search-field { display: flex; flex: 1 1 280px; min-width: 0; align-items: center; gap: 10px; padding: 0 12px; border: 1px solid var(--mb-glass-border); border-radius: 8px; background: var(--mb-glass-clear); color: var(--mb-text-secondary); }
.local-album-search-field input { width: 100%; min-width: 0; min-height: 44px; border: 0; outline: 0; color: var(--mb-text-primary); background: transparent; }
.local-album-search-field:focus-within { outline: 2px solid var(--mb-accent); outline-offset: 2px; }
.local-album-root-filter { max-width: 100%; }
.local-album-root-filter select { min-width: 0; max-width: 100%; min-height: 44px; padding: 8px 12px; border: 1px solid var(--mb-glass-border); border-radius: 8px; color: var(--mb-text-primary); background: var(--mb-glass-clear); }
.local-album-filters { display: flex; flex-wrap: wrap; gap: 4px 18px; align-items: center; margin-bottom: 4px; }
.local-album-filter { display: inline-flex; gap: 6px; min-height: 44px; align-items: center; padding: 6px 0; border-bottom: 2px solid transparent; }
.local-album-filter.is-selected { border-bottom-color: var(--mb-accent); color: var(--mb-text-primary); }
.local-album-filter span { color: var(--mb-text-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
.local-album-quick-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 4px 0 12px; }
.quick-filter-chip { min-height: 30px; padding: 4px 11px; border-radius: 999px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-clear); color: var(--mb-text-secondary); font-size: 12px; cursor: pointer; }
.quick-filter-chip.is-active { border-color: var(--mb-accent); background: rgba(39, 116, 73, 0.14); color: var(--mb-accent); font-weight: 600; }
.quick-filter-count { font-size: 12px; color: var(--mb-text-secondary); margin-left: 4px; font-variant-numeric: tabular-nums; }
.local-album-result-summary { display: flex; min-height: 36px; flex-wrap: wrap; gap: 16px; align-items: center; margin: 0 0 18px; color: var(--mb-text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.local-album-background-status { display: flex; min-height: 36px; flex-wrap: wrap; gap: 8px 16px; align-items: center; margin: 0 0 12px; color: var(--mb-text-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.local-album-browser button:focus-visible, .local-album-browser select:focus-visible { outline: 2px solid var(--mb-accent); outline-offset: 3px; border-radius: 6px; }
@container (max-width: 620px) { .local-album-search-field { flex-basis: 100%; } .local-album-root-filter { flex: 1 1 160px; } .local-album-root-filter select { width: 100%; } }
@media (prefers-reduced-motion: reduce) { .local-album-browser :deep(*) { scroll-behavior: auto; } }
</style>
