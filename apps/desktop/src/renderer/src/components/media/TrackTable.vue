<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { MatchState, TrackSummary } from '@music-bridge/contracts'
import TrackArtwork from '../TrackArtwork.vue'
import { calculateVirtualWindow } from '../../composables/virtualWindow.js'
import { mousaHeartKey, trackSummaryToHeartInput } from '../../mousa-heart-context.js'
import { karaokeLauncherKey } from '../../karaoke-context.js'

const props = withDefaults(defineProps<{
  tracks: readonly TrackSummary[]
  showArtwork?: boolean
  busy?: boolean
  /** 可选的逐曲播放资格；不影响详情、选择和信息整理入口。 */
  playableTrackIds?: ReadonlySet<string>
  canRequestAction?: (track: TrackSummary, action: 'play' | 'queue' | 'play-next') => boolean
  initialLoading?: boolean
  loadingMore?: boolean
  loadMoreError?: string | null
  total?: number
  hasMore?: boolean
  emptyTitle?: string
  emptyCopy?: string
  emptyGlyph?: string
  matchStates?: Readonly<Record<string, MatchState>>
  scrollTop?: number
  rangeWindow?: { total: number; entries: readonly { index: number; track: TrackSummary }[] }
}>(), {
  showArtwork: true,
  busy: false,
  initialLoading: false,
  loadingMore: false,
  loadMoreError: null,
  total: 0,
  hasMore: false,
  emptyTitle: '没有歌曲',
  emptyCopy: '歌曲会在内容可用后显示在这里。',
  emptyGlyph: '♫',
  matchStates: undefined,
  scrollTop: 0,
})

const emit = defineEmits<{
  play: [track: TrackSummary]
  queue: [track: TrackSummary]
  'play-next': [track: TrackSummary]
  'load-more': []
  'update:scrollTop': [scrollTop: number]
  'visible-range': [start: number, end: number]
}>()

const mousaHeart = inject(mousaHeartKey, undefined)
const karaokeLauncher = inject(karaokeLauncherKey, undefined)
const contextTrack = ref<TrackSummary | null>(null)

function isLocalKaraokeEligible(track: TrackSummary): boolean {
  if (!karaokeLauncher || !track.id) return false
  if (props.rangeWindow) return true
  return !/^\d+$/u.test(track.id) && !track.id.startsWith('roon:') && !track.id.startsWith('netease:')
}

function sendContextToKaraoke(): void {
  if (!contextTrack.value || !isLocalKaraokeEligible(contextTrack.value)) return
  const tr = contextTrack.value
  closeContextMenu()
  karaokeLauncher?.openTrackForKaraoke({
    sourceTrackId: tr.id,
    title: tr.title,
    artist: tr.artists.join(' / ') || '未知艺人',
    ...(tr.album ? { album: tr.album } : {}),
  })
}

function heartInputFor(track: TrackSummary) {
  return trackSummaryToHeartInput(track, props.rangeWindow ? 'local' : undefined)
}

function isTrackHearted(track: TrackSummary): boolean {
  return mousaHeart ? mousaHeart.isHearted(heartInputFor(track)) : false
}

function isTrackHeartPending(track: TrackSummary): boolean {
  return mousaHeart ? mousaHeart.isPending(heartInputFor(track)) : false
}

function toggleTrackHeart(track: TrackSummary): void {
  if (!mousaHeart) return
  void mousaHeart.toggleHeart(heartInputFor(track))
}

function toggleHeartFromContext(): void {
  if (!contextTrack.value || !mousaHeart) return
  void mousaHeart.toggleHeart(heartInputFor(contextTrack.value))
  closeContextMenu()
}
const contextPosition = ref({ x: 0, y: 0 })
const sentinel = ref<HTMLElement | null>(null)
const virtualViewport = ref<HTMLElement | null>(null)
const virtualScrollTop = ref(0)
const virtualViewportHeight = ref(620)
const VIRTUALIZATION_THRESHOLD = 200
const TRACK_ROW_HEIGHT = 84
const APPLE_TRACK_ROW_HEIGHT = 52
const readIsAppleStyle = (): boolean => {
  const s = typeof document !== 'undefined' ? document.documentElement?.dataset?.uiStyle : undefined
  return s === 'apple' || s === 'coda'
}
const isAppleStyle = ref(readIsAppleStyle())
const effectiveRowHeight = computed(() => (isAppleStyle.value && !props.rangeWindow ? APPLE_TRACK_ROW_HEIGHT : TRACK_ROW_HEIGHT))
let styleObserver: MutationObserver | undefined
const rowCount = computed(() => props.rangeWindow?.total ?? props.tracks.length)
const isVirtualized = computed(() => props.rangeWindow !== undefined || props.tracks.length > VIRTUALIZATION_THRESHOLD)
const virtualWindow = computed(() => calculateVirtualWindow(
  rowCount.value,
  virtualScrollTop.value,
  virtualViewportHeight.value,
  effectiveRowHeight.value,
))
const renderedTracks = computed(() => isVirtualized.value
  ? props.tracks.slice(virtualWindow.value.start, virtualWindow.value.end)
  : props.tracks)
const renderedRows = computed(() => {
  if (!props.rangeWindow) return renderedTracks.value.map((track, index) => ({ track, index: trackIndex(index) }))
  const cached = new Map(props.rangeWindow.entries.map(entry => [entry.index, entry.track]))
  return Array.from({ length: virtualWindow.value.end - virtualWindow.value.start }, (_, offset) => {
    const index = virtualWindow.value.start + offset
    return { index, track: cached.get(index) }
  })
})
let observer: IntersectionObserver | undefined

const isInitialLoading = () => (props.initialLoading || props.busy) && props.tracks.length === 0

function formatDuration(durationMs: number | undefined): string {
  if (!durationMs || durationMs < 0) return '—'
  const seconds = Math.floor(durationMs / 1_000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function showContextMenu(event: MouseEvent, track: TrackSummary): void {
  event.preventDefault()
  contextTrack.value = track
  contextPosition.value = {
    x: Math.min(event.clientX, window.innerWidth - 190),
    y: Math.min(event.clientY, Math.max(12, window.innerHeight - 292)),
  }
}

function closeContextMenu(): void {
  contextTrack.value = null
}

function trackIndex(renderedIndex: number): number {
  return isVirtualized.value ? virtualWindow.value.start + renderedIndex : renderedIndex
}

function onVirtualScroll(event: Event): void {
  const target = event.currentTarget as HTMLElement
  virtualScrollTop.value = target.scrollTop
  virtualViewportHeight.value = target.clientHeight || virtualViewportHeight.value
  emit('update:scrollTop', target.scrollTop)
}

function restoreVirtualScroll(): void {
  if (!isVirtualized.value || !virtualViewport.value) return
  const next = Math.max(0, props.scrollTop)
  virtualViewport.value.scrollTop = next
  virtualScrollTop.value = next
}

function playFromContext(): void {
  if (!contextTrack.value || !canRequest(contextTrack.value, 'play')) return
  emit('play', contextTrack.value)
  closeContextMenu()
}

function requestPlay(track: TrackSummary): void {
  if (!canRequest(track, 'play')) return
  emit('play', track)
}

function canRequest(track: TrackSummary, action: 'play' | 'queue' | 'play-next'): boolean {
  if (props.canRequestAction?.(track, action) === false) return false
  if (props.playableTrackIds !== undefined) return !props.busy && props.playableTrackIds.has(track.id)
  return action !== 'play' || !props.busy
}

function queueFromContext(): void {
  if (!contextTrack.value || !canRequest(contextTrack.value, 'queue')) return
  emit('queue', contextTrack.value)
  closeContextMenu()
}

function playNextFromContext(): void {
  if (!contextTrack.value || !canRequest(contextTrack.value, 'play-next')) return
  emit('play-next', contextTrack.value)
  closeContextMenu()
}

function observeSentinel(): void {
  observer?.disconnect()
  observer = undefined
  if (!props.hasMore || props.loadMoreError || typeof IntersectionObserver === 'undefined' || !sentinel.value) return
  observer = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting) && !props.loadingMore && !props.busy) {
      emit('load-more')
    }
  }, { rootMargin: '240px 0px' })
  observer.observe(sentinel.value)
}

onMounted(() => {
  document.addEventListener('click', closeContextMenu)
  isAppleStyle.value = readIsAppleStyle()
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
    styleObserver = new MutationObserver(() => { isAppleStyle.value = readIsAppleStyle() })
    styleObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ui-style'] })
  }
  void nextTick(() => {
    restoreVirtualScroll()
    observeSentinel()
  })
})
watch(() => props.tracks.length, () => {
  if (!isVirtualized.value) virtualScrollTop.value = 0
  void nextTick(observeSentinel)
})
watch(() => [props.hasMore, props.loadMoreError, props.tracks.length, props.loadingMore], () => {
  void nextTick(observeSentinel)
})
watch(() => props.scrollTop, () => void nextTick(restoreVirtualScroll))
watch(() => [rowCount.value, isVirtualized.value], () => void nextTick(restoreVirtualScroll))
watch(() => [virtualWindow.value.start, virtualWindow.value.end, props.rangeWindow?.total], () => {
  if (props.rangeWindow) emit('visible-range', virtualWindow.value.start, virtualWindow.value.end)
}, { immediate: true })
onUnmounted(() => {
  document.removeEventListener('click', closeContextMenu)
  styleObserver?.disconnect()
  observer?.disconnect()
})
</script>

<template>
  <div class="track-table-wrap">
    <div v-if="isInitialLoading()" class="empty-state track-table-state"><span class="loading-line"></span><p>正在读取歌曲…</p></div>
    <div v-else-if="!rowCount" class="empty-state track-table-state">
      <span class="empty-glyph" aria-hidden="true">{{ props.emptyGlyph }}</span>
      <h3>{{ props.emptyTitle }}</h3>
      <p>{{ props.emptyCopy }}</p>
    </div>
    <div v-else ref="virtualViewport" class="track-table" :class="{ 'is-virtualized': isVirtualized, 'is-range-window': !!props.rangeWindow, 'track-table-no-artwork': !props.showArtwork, 'has-row-leading': !!$slots['row-leading'] }" role="table" aria-label="歌曲列表" :aria-colcount="$slots['row-leading'] ? 4 : 3" :aria-rowcount="props.rangeWindow ? rowCount + 1 : undefined" @scroll="onVirtualScroll">
      <div class="track-table-header" role="row">
        <span v-if="$slots['row-leading']" role="columnheader">选择</span>
        <span class="track-header-song" role="columnheader">歌曲</span>
        <span class="track-header-artist" aria-hidden="true">艺人</span>
        <span class="track-header-album" aria-hidden="true">专辑</span>
        <span class="track-header-duration" role="columnheader">时长</span>
        <span class="track-header-actions" role="columnheader">操作</span>
      </div>
      <div v-if="isVirtualized" aria-hidden="true" :style="{ height: `${virtualWindow.topSpacer}px` }"></div>
      <template v-for="entry in renderedRows" :key="entry.track?.id ?? `loading-${entry.index}`">
      <div v-if="entry.track" :key="entry.track.id"
        class="track-row"
        role="row"
        :aria-rowindex="props.rangeWindow ? entry.index + 2 : undefined"
        :tabindex="props.busy ? -1 : 0"
        :aria-disabled="props.busy ? 'true' : undefined"
        @dblclick="requestPlay(entry.track)"
        @keydown.enter.self.prevent="requestPlay(entry.track)"
        @contextmenu="showContextMenu($event, entry.track)"
      >
        <span v-if="$slots['row-leading']" class="track-leading" role="cell"><slot name="row-leading" :track="entry.track" /></span>
        <span v-else class="track-index" aria-hidden="true"><span class="track-number">{{ entry.index + 1 }}</span><span class="track-play-mark">▶</span></span>
        <TrackArtwork v-if="props.showArtwork" class="track-art" :track="entry.track" alt="" aria-hidden="true" />
        <span class="track-copy" role="cell"><strong>{{ entry.track.title }}</strong><small>{{ entry.track.artists.join('、') }}<span v-if="entry.track.album" class="track-inline-album"> · {{ entry.track.album }}</span></small><span v-if="entry.track.version || props.matchStates?.[entry.track.id] === 'CONFIRMED' || props.matchStates?.[entry.track.id] === 'POSSIBLE'" class="track-quality-details"><span v-if="entry.track.version">{{ entry.track.version }}</span><span v-if="props.matchStates?.[entry.track.id] === 'CONFIRMED'" class="track-source-badge">Roon 已匹配</span><span v-else-if="props.matchStates?.[entry.track.id] === 'POSSIBLE'" class="track-source-badge is-muted" title="存在多个候选，保持 Provider 播放">Smart 匹配不唯一</span></span></span>
        <span class="track-artist-col" aria-hidden="true">{{ entry.track.artists.join('、') }}</span>
        <span class="track-album" aria-hidden="true">{{ entry.track.album }}</span>
        <span class="track-duration" role="cell">{{ formatDuration(entry.track.durationMs) }}</span>
        <span class="row-actions" role="cell">
          <button
            v-if="mousaHeart"
            type="button"
            class="row-action row-action-heart"
            :class="{ 'is-liked': isTrackHearted(entry.track) }"
            :disabled="isTrackHeartPending(entry.track)"
            :aria-pressed="isTrackHearted(entry.track)"
            :aria-label="`${isTrackHearted(entry.track) ? '取消红心' : '加入红心歌单'} ${entry.track.title}`"
            :title="isTrackHearted(entry.track) ? '已红心（点击取消）' : '加入红心歌单'"
            @dblclick.stop
            @click.stop="toggleTrackHeart(entry.track)"
          ><i class="bi" :class="isTrackHearted(entry.track) ? 'bi-heart-fill' : 'bi-heart'" aria-hidden="true"></i></button>
          <button type="button" class="row-action" :disabled="!canRequest(entry.track, 'play')" :aria-label="`播放 ${entry.track.title}`" @click.stop="requestPlay(entry.track)">▶</button>
          <button type="button" class="row-action row-action-more" :aria-label="`打开 ${entry.track.title} 的更多操作`" @click.stop="showContextMenu($event, entry.track)">•••</button>
          <slot name="row-detail" :track="entry.track" />
        </span>
      </div>
      <div v-else class="track-row track-row-placeholder" role="row" :aria-rowindex="entry.index + 2" aria-disabled="true"><span v-if="$slots['row-leading']" class="track-leading" role="cell" aria-label="选择暂不可用"></span><span v-else class="track-index" aria-hidden="true">{{ entry.index + 1 }}</span><span class="track-copy" role="cell">正在读取这一页…</span><span class="placeholder-cell" role="cell">时长暂未读取</span><span class="placeholder-cell" role="cell">操作暂不可用</span></div>
      </template>
      <div v-if="isVirtualized" aria-hidden="true" :style="{ height: `${virtualWindow.bottomSpacer}px` }"></div>
    </div>

    <div v-if="props.hasMore" ref="sentinel" class="track-table-more">
      <span v-if="props.loadingMore" class="loading-more-label" role="status" aria-live="polite">正在加载更多…</span>
      <template v-else-if="props.loadMoreError">
        <span class="load-more-error" role="status">{{ props.loadMoreError }}</span>
        <button type="button" class="text-button" @click="emit('load-more')">重试</button>
      </template>
      <button v-else type="button" class="text-button" :disabled="props.busy" @click="emit('load-more')">加载更多歌曲</button>
      <span v-if="props.total">已显示 {{ props.tracks.length }} / {{ props.total }}</span>
    </div>

    <div
      v-if="contextTrack"
      class="track-context-menu"
      role="menu"
      aria-label="歌曲操作"
      :style="{ left: `${contextPosition.x}px`, top: `${contextPosition.y}px` }"
      @click.stop
    >
      <strong>{{ contextTrack.title }}</strong>
      <slot name="context-extra" :track="contextTrack" :close="closeContextMenu" />
      <button v-if="mousaHeart" type="button" role="menuitem" @click="toggleHeartFromContext">{{ isTrackHearted(contextTrack) ? '取消红心' : '加入红心歌单' }}</button>
      <button type="button" role="menuitem" :disabled="!canRequest(contextTrack, 'play')" @click="playFromContext">播放</button>
      <button type="button" role="menuitem" :disabled="!canRequest(contextTrack, 'play-next')" @click="playNextFromContext">下一首播放</button>
      <button type="button" role="menuitem" :disabled="!canRequest(contextTrack, 'queue')" @click="queueFromContext">加入队列</button>
      <button v-if="isLocalKaraokeEligible(contextTrack)" type="button" role="menuitem" @click="sendContextToKaraoke">提取高保真伴奏 / K 歌</button>
    </div>
  </div>
</template>

<style scoped>
.track-table .track-table-header, .track-table .placeholder-cell { display: flex !important; position: absolute; width: 1px; height: 1px; min-height: 0; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
.track-artist-col { display: none; }
.track-table.is-range-window .track-row { height: 84px; min-height: 84px; grid-template-columns: 24px 64px minmax(0, 1fr) 60px 142px; }
.track-table.is-range-window.track-table-no-artwork .track-row { grid-template-columns: 24px minmax(0, 1fr) 60px 142px; }
.track-table.is-range-window.has-row-leading .track-row { grid-template-columns: 44px 64px minmax(0, 1fr) 60px 142px; }
.track-table.is-range-window.has-row-leading.track-table-no-artwork .track-row { grid-template-columns: 44px minmax(0, 1fr) 60px 142px; }
.track-leading { display:flex; align-items:center; justify-content:center; min-width:44px; min-height:44px; }
.track-table.is-range-window .row-actions { width: 142px; opacity: 1; display: flex; gap: 5px; grid-column: auto; }
.track-table.is-range-window .row-actions button { display: inline-flex; flex: 0 0 44px; width: 44px; min-width: 44px; min-height: 44px; padding-inline: 0; align-items: center; justify-content: center; }
.track-table.is-range-window .track-row-placeholder .track-copy { grid-column: 3; color: var(--mb-text-secondary); }
.track-table.is-range-window.track-table-no-artwork .track-row-placeholder .track-copy { grid-column: 2; }
.track-table.is-range-window button:focus-visible, .track-table.is-range-window .track-row:focus-visible { outline: 2px solid var(--mb-accent); outline-offset: -2px; }
@media (max-width: 800px) {
  .track-table.is-range-window .track-row, .track-table.is-range-window.track-table-no-artwork .track-row { grid-template-columns: minmax(0, 1fr) 142px; gap: 8px; }
  .track-table.is-range-window .track-row .track-index, .track-table.is-range-window .track-row .track-art { display: none; }
  .track-table.is-range-window .track-row .track-duration { display: block; position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .track-table.is-range-window .track-row-placeholder .track-copy, .track-table.is-range-window.track-table-no-artwork .track-row-placeholder .track-copy { grid-column: 1; }
  .track-table.is-range-window.has-row-leading .track-row, .track-table.is-range-window.has-row-leading.track-table-no-artwork .track-row { grid-template-columns:44px minmax(0, 1fr) 142px; }
  .track-table.is-range-window.has-row-leading .track-row-placeholder .track-copy { grid-column:2; }
}
</style>
