<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import type { PlaybackQueueItem, PlaybackSnapshot, TrackSummary } from '@music-bridge/contracts'
import { qualityDetails, audioQualityDetails, mbQueueOwnershipStatus } from '../player/details.js'
import TrackArtwork from '../TrackArtwork.vue'
import { calculateVirtualWindow } from '../../composables/virtualWindow.js'
import { roonQueueContextStatus } from '../../roon-queue-context-status.js'
import { mousaHeartKey, trackSummaryToHeartInput } from '../../mousa-heart-context.js'
import { useCorrections } from '../../manual-corrections.js'

const props = defineProps<{
  currentTrack?: TrackSummary
  playbackState: PlaybackSnapshot | null
  qualityLabel: (quality: string | undefined) => string
}>()

const emit = defineEmits<{
  close: []
  'play-queue-item': [item: PlaybackQueueItem, index: number]
  'edit-queue-entry':[entryId:string,direction:'remove'|'up'|'down']
}>()

const queueViewport = ref<HTMLElement | null>(null)
const queueScrollTop = ref(0)
const queueViewportHeight = ref(420)
const QUEUE_VIRTUALIZATION_THRESHOLD = 200
const QUEUE_ROW_HEIGHT = 80
const contextStatus = computed(() => roonQueueContextStatus(props.playbackState?.queue.context))
const queueOwnership = computed(() => mbQueueOwnershipStatus(props.playbackState))

const evidenceDetails = computed(() => audioQualityDetails(props.playbackState ?? {}))

const currentEntry = computed(() => {
  const state = props.playbackState
  if (!state || queueOwnership.value || state.queue.index < 0 || (!state.currentTrack && !state.canStop)) return undefined
  return state.queue.items[state.queue.index]
})

const upcomingEntries = computed(() => {
  const state = props.playbackState
  if (!state) return []
  const startIndex = queueOwnership.value ? 0 : state.queue.index >= 0 ? state.queue.index + 1 : 0
  return state.queue.items.slice(startIndex).map((item, offset) => ({
    item,
    index: startIndex + offset,
  }))
})
const isQueueVirtualized = computed(() => upcomingEntries.value.length > QUEUE_VIRTUALIZATION_THRESHOLD)
const queueWindow = computed(() => calculateVirtualWindow(
  upcomingEntries.value.length,
  queueScrollTop.value,
  queueViewportHeight.value,
  QUEUE_ROW_HEIGHT,
))
const visibleUpcomingEntries = computed(() => isQueueVirtualized.value
  ? upcomingEntries.value.slice(queueWindow.value.start, queueWindow.value.end)
  : upcomingEntries.value)

function onQueueScroll(event: Event): void {
  const target = event.currentTarget as HTMLElement
  queueScrollTop.value = target.scrollTop
  queueViewportHeight.value = target.clientHeight || queueViewportHeight.value
}

const mousaHeart = inject(mousaHeartKey, undefined)
const corrections = useCorrections()

function queueItemLocalTrackId(item: PlaybackQueueItem): string | undefined {
  if (item.local?.local_track_id) return item.local.local_track_id
  if (item.resolvedSource === 'local_file') return item.trackId
  return undefined
}

function queueHeartInput(track: TrackSummary | undefined, preferredSource?: string) {
  if (!track) return null
  const hint = preferredSource === 'local_file' ? 'local_file' : preferredSource === 'roon' ? 'roon' : undefined
  return trackSummaryToHeartInput(track, hint)
}

function isQueueTrackHearted(track: TrackSummary | undefined, preferredSource?: string): boolean {
  const input = queueHeartInput(track, preferredSource)
  return Boolean(mousaHeart && input && mousaHeart.isHearted(input))
}

function toggleQueueTrackHeart(track: TrackSummary | undefined, preferredSource?: string): void {
  const input = queueHeartInput(track, preferredSource)
  if (!mousaHeart || !input) return
  void mousaHeart.toggleHeart(input)
}

function entryTitle(item: PlaybackQueueItem): string {
  return item.track?.title ?? (item.preflight?.reason==='UNSUPPORTED_NATIVE_RESTORE'?'原生来源需重新选择':item.edition?.title ?? '待解析本地曲目')
}

function entryArtists(item: PlaybackQueueItem): string {
  return item.track?.artists.join('、') ?? '—'
}

function entryAlbum(item: PlaybackQueueItem): string {
  return item.track?.album ?? item.edition?.title ?? '—'
}
</script>

<template>
  <aside class="playback-inspector" aria-label="播放队列检查器">
    <div class="inspector-header">
      <div><h2>播放队列</h2></div>
      <button type="button" class="inspector-close" aria-label="关闭播放检查器" @click="emit('close')">×</button>
    </div>
    <div class="queue-panel inspector-queue">
      <div class="panel-heading"><div><p class="section-kicker">{{ queueOwnership ? 'MB 已保存队列' : '接下来' }}</p></div><span>{{ props.playbackState?.queue.context && !props.playbackState.queue.context.afterComplete ? `已加载 ${upcomingEntries.length} 首` : `${upcomingEntries.length} 首` }}</span></div>
      <p v-if="queueOwnership" class="empty-copy" role="status">{{ queueOwnership }}</p>
      <p v-if="contextStatus" class="empty-copy" role="status">{{ contextStatus }}</p>
      <div v-if="!props.playbackState?.queue.items.length" class="empty-copy">队列为空，去歌曲列表添加内容。</div>
      <template v-else>
        <div v-if="currentEntry || props.currentTrack" class="queue-current">
          <TrackArtwork class="queue-current-art" :track="props.currentTrack ?? currentEntry?.track" :alt="`${props.currentTrack?.title ?? currentEntry?.track?.title ?? '当前歌曲'} 封面`" />
          <span>{{ props.playbackState?.state === 'playing' ? '正在播放' : props.playbackState?.state === 'paused' ? '已暂停' : '当前曲目' }}</span>
          <div class="queue-current-title-row">
            <strong>{{ props.currentTrack?.title ?? (currentEntry ? entryTitle(currentEntry) : '当前歌曲') }}</strong>
            <span class="queue-current-actions" style="display:inline-flex;align-items:center;gap:4px">
              <button
                v-if="corrections && props.playbackState?.source === 'local_file'"
                type="button"
                class="row-action row-action-heart is-always-visible"
                aria-label="在访达中打开所在文件夹"
                title="在访达中打开所在文件夹"
                @click.stop="corrections.reveal(props.playbackState.local?.local_track_id || props.currentTrack?.id || currentEntry?.trackId)"
              ><i class="bi bi-folder2-open" aria-hidden="true"></i></button>
              <button
                v-if="mousaHeart && (props.currentTrack ?? currentEntry?.track)"
                type="button"
                class="row-action row-action-heart is-always-visible"
                :class="{ 'is-liked': isQueueTrackHearted(props.currentTrack ?? currentEntry?.track, props.playbackState?.source) }"
                :aria-pressed="isQueueTrackHearted(props.currentTrack ?? currentEntry?.track, props.playbackState?.source)"
                :aria-label="isQueueTrackHearted(props.currentTrack ?? currentEntry?.track, props.playbackState?.source) ? '取消红心' : '加入红心歌单'"
                @click.stop="toggleQueueTrackHeart(props.currentTrack ?? currentEntry?.track, props.playbackState?.source)"
              ><i class="bi" :class="isQueueTrackHearted(props.currentTrack ?? currentEntry?.track, props.playbackState?.source) ? 'bi-heart-fill' : 'bi-heart'" aria-hidden="true"></i></button>
            </span>
          </div>
          <small>{{ props.currentTrack?.artists.join('、') ?? (currentEntry ? entryArtists(currentEntry) : '—') }} · {{ props.currentTrack?.album ?? (currentEntry ? entryAlbum(currentEntry) : '—') }}</small>
          <small v-if="props.playbackState?.requestedQuality && props.playbackState.source !== 'local_file'">本次请求 {{ props.qualityLabel(props.playbackState.requestedQuality) }} · 来源返回 {{ props.qualityLabel(props.playbackState.actualQuality) }}</small>
          <small>{{ evidenceDetails.file }}</small><small>{{ evidenceDetails.output }}</small><small>{{ evidenceDetails.evidence }}</small>
        </div>
        <div v-if="!queueOwnership && !upcomingEntries.length && props.playbackState?.queue.context?.afterComplete !== false" class="empty-copy">队列已播放完</div>
        <div ref="queueViewport" class="queue-upcoming-viewport" :class="{ 'is-virtualized': isQueueVirtualized }" @scroll="onQueueScroll">
          <div v-if="isQueueVirtualized" aria-hidden="true" :style="{ height: `${queueWindow.topSpacer}px` }"></div>
          <div v-for="entry in visibleUpcomingEntries" :key="entry.item.entryId ?? `${entry.item.trackId}-${entry.index}`" role="button" tabindex="0" class="queue-row" @keydown.enter="emit('play-queue-item', entry.item, entry.index)" @click="emit('play-queue-item', entry.item, entry.index)">
            <span>{{ String(entry.index + 1).padStart(2, '0') }}</span><TrackArtwork class="queue-row-art" :track="entry.item.track" :alt="`${entryTitle(entry.item)} 封面`" />
            <span class="queue-row-copy"><strong>{{ entryTitle(entry.item) }}</strong><small>{{ entryArtists(entry.item) }} · {{ entryAlbum(entry.item) }}</small><small v-if="entry.item.track?.artworkReference">{{ qualityDetails(entry.item.track ?? {}) }}</small></span>
            <span v-if="(mousaHeart && entry.item.track) || (corrections && queueItemLocalTrackId(entry.item))" style="display:inline-flex;align-items:center;gap:2px">
              <button
                v-if="corrections && queueItemLocalTrackId(entry.item)"
                type="button"
                class="row-action row-action-heart"
                aria-label="在访达中打开所在文件夹"
                title="在访达中打开所在文件夹"
                @click.stop="corrections.reveal(queueItemLocalTrackId(entry.item))"
              ><i class="bi bi-folder2-open" aria-hidden="true"></i></button>
              <button
                v-if="mousaHeart && entry.item.track"
                type="button"
                class="row-action row-action-heart"
                :class="{ 'is-liked': isQueueTrackHearted(entry.item.track, entry.item.preferredSource) }"
                :aria-pressed="isQueueTrackHearted(entry.item.track, entry.item.preferredSource)"
                :aria-label="`${isQueueTrackHearted(entry.item.track, entry.item.preferredSource) ? '取消红心' : '加入红心歌单'} ${entryTitle(entry.item)}`"
                @click.stop="toggleQueueTrackHeart(entry.item.track, entry.item.preferredSource)"
              ><i class="bi" :class="isQueueTrackHearted(entry.item.track, entry.item.preferredSource) ? 'bi-heart-fill' : 'bi-heart'" aria-hidden="true"></i></button>
            </span>
            <small v-if="entry.item.edition?.edition">{{ entry.item.edition.edition }}</small>
            <small v-if="entry.item.preflight?.state==='FAILED'" role="status">预检未通过，点击后明确重试</small>
            <span v-if="entry.item.entryId && !props.playbackState?.queue.context" class="queue-edit-actions" @click.stop @keydown.stop>
              <button type="button" aria-label="队列上移" @click="emit('edit-queue-entry',entry.item.entryId,'up')">↑</button>
              <button type="button" aria-label="队列下移" @click="emit('edit-queue-entry',entry.item.entryId,'down')">↓</button>
              <button type="button" aria-label="从队列移除" @click="emit('edit-queue-entry',entry.item.entryId,'remove')">×</button>
            </span>
          </div>
          <div v-if="isQueueVirtualized" aria-hidden="true" :style="{ height: `${queueWindow.bottomSpacer}px` }"></div>
        </div>
      </template>
    </div>
  </aside>
</template>
