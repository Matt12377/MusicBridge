<script setup lang="ts">
import { useCorrections } from '../manual-corrections.js'
const corrections = useCorrections()
import { computed, inject, onMounted, onUnmounted, ref, watch } from 'vue'
import type { LocalLyricsMatchSnapshot, LyricsSnapshot, PlaybackIssue, PlaybackSnapshot, TrackSummary } from '@music-bridge/contracts'
import SidebarIcon from './sidebar/SidebarIcon.vue'
import TrackArtwork from './TrackArtwork.vue'
import LyricsLines from './LyricsLines.vue'
import LocalLyricsMatchDrawer from './LocalLyricsMatchDrawer.vue'
import WaveformScrubber from './player/WaveformScrubber.vue'
import { appearanceKey } from '../appearance.js'
import { createPlaybackClock } from './player/playbackClock.js'
import { audioQualityDetails, playbackSourceLabel } from './player/details.js'
import { roonQueueContextStatus } from '../roon-queue-context-status.js'
import { mousaHeartKey, trackSummaryToHeartInput } from '../mousa-heart-context.js'
import { useAudioEngine } from '../composables/useAudioEngine.js'
import {
  buildLyricsOffsetKey,
  findActiveLyricsLineIndex,
  formatLyricsOffsetLabel,
  isSynchronizedLyricsSnapshot,
  LYRICS_OFFSET_STEP_MS,
  readTrackLyricsOffsetMs,
  writeTrackLyricsOffsetMs,
} from '../lyrics-offset.js'

const props = defineProps<{
  currentTrack?: TrackSummary
  playbackState: PlaybackSnapshot | null
  clockIdentity?: string
  lyricsSnapshot: LyricsSnapshot
  qualityLabel: (quality: string | undefined) => string
  qualityNotice?: PlaybackIssue
  playbackIssueMessage: (issue: PlaybackIssue) => string
  trackLikeState: 'idle' | 'loading' | 'liked' | 'not-liked' | 'error'
  trackLikeAvailable: boolean
  playbackSource: 'roon' | 'netease' | 'local_file'
  seekAllowed: boolean
  localLyricsMatchState: LocalLyricsMatchSnapshot
  localLyricsMatchBusy?: boolean
  localLyricsMatchError?: boolean
  canOpenAlbum?: boolean
}>()

const emit = defineEmits<{
  back: []
  previous: []
  'toggle-playback': []
  next: []
  'toggle-shuffle': []
  'cycle-repeat': []
  'toggle-like': []
  'open-album': []
  seek: [positionMs: number, settle: (positionMs?: number) => void]
  'open-audio-dsp': []
  'select-lyrics-match': [matchSessionId: string, candidateId: string]
  'revoke-lyrics-match': []
}>()

const appearance = inject(appearanceKey, undefined)
const audioEngine = useAudioEngine()
const isSunoStyle = computed(() => appearance?.style.value === 'suno')
const isCodaStyle = computed(() => appearance?.style.value === 'coda')
const isStyledMode = computed(() => appearance?.style.value === 'suno' || appearance?.style.value === 'apple' || appearance?.style.value === 'coda')
const isPlaying = computed(() => props.playbackState?.state === 'playing')
const mousaHeart = inject(mousaHeartKey, undefined)
const currentHeartInput = computed(() => (
  props.currentTrack ? (mousaHeart?.currentHeartInput?.(props.currentTrack, props.playbackSource)
    ?? trackSummaryToHeartInput(props.currentTrack, props.playbackSource)) : null
))
const effectiveLiked = computed(() => {
  if (mousaHeart && currentHeartInput.value) return mousaHeart.isHearted(currentHeartInput.value)
  return props.trackLikeState === 'liked'
})
const effectiveLikePending = computed(() => (
  props.trackLikeState === 'loading' || Boolean(mousaHeart && currentHeartInput.value && mousaHeart.isPending(currentHeartInput.value))
))
const effectiveLikeAvailable = computed(() => Boolean(props.currentTrack && (mousaHeart || props.trackLikeAvailable)))
function onNowPlayingHeartClick(): void {
  if (mousaHeart && currentHeartInput.value) {
    void mousaHeart.toggleHeart(currentHeartInput.value)
    return
  }
  emit('toggle-like')
}
const artStageEl = ref<HTMLElement | null>(null)

function onArtStagePointerMove(event: PointerEvent): void {
  const el = artStageEl.value
  if (!el || !isStyledMode.value) return
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  const nx = Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1))
  const ny = Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1))
  el.style.setProperty('--art-rx', `${(-ny * 4.5).toFixed(2)}deg`)
  el.style.setProperty('--art-ry', `${(nx * 5.2).toFixed(2)}deg`)
  el.style.setProperty('--art-gx', `${((nx + 1) * 50).toFixed(1)}%`)
  el.style.setProperty('--art-gy', `${((ny + 1) * 50).toFixed(1)}%`)
  el.dataset.tilting = 'true'
}

function onArtStagePointerLeave(): void {
  const el = artStageEl.value
  if (!el) return
  el.style.removeProperty('--art-rx')
  el.style.removeProperty('--art-ry')
  el.style.removeProperty('--art-gx')
  el.style.removeProperty('--art-gy')
  delete el.dataset.tilting
}
const qualityDetailsOpen = ref(false)
const contextStatus = computed(() => roonQueueContextStatus(props.playbackState?.queue.context))
const lyricsMatchOpen = ref(false)
const currentLyricsOffsetKey = computed(() => (
  buildLyricsOffsetKey(props.currentTrack, props.playbackState?.local?.local_track_id)
))
const lyricsOffsetMs = ref<number>(
  readTrackLyricsOffsetMs(typeof window !== 'undefined' ? window.localStorage : null, currentLyricsOffsetKey.value),
)
const canAdjustLyricsOffset = computed(() => isSynchronizedLyricsSnapshot(props.lyricsSnapshot))
const formattedLyricsOffset = computed(() => formatLyricsOffsetLabel(lyricsOffsetMs.value))
function nudgeLyricsOffset(deltaMs: number): void {
  lyricsOffsetMs.value = writeTrackLyricsOffsetMs(
    typeof window !== 'undefined' ? window.localStorage : null,
    currentLyricsOffsetKey.value,
    lyricsOffsetMs.value + deltaMs,
  )
}
function resetLyricsOffset(): void {
  if (lyricsOffsetMs.value === 0) return
  lyricsOffsetMs.value = writeTrackLyricsOffsetMs(
    typeof window !== 'undefined' ? window.localStorage : null,
    currentLyricsOffsetKey.value,
    0,
  )
}
const effectiveLyricsLineIndex = computed<number>(() => {
  if (lyricsOffsetMs.value === 0 || !canAdjustLyricsOffset.value) {
    return props.lyricsSnapshot.activeLineIndex
  }
  return findActiveLyricsLineIndex(props.lyricsSnapshot.lines, progressMs.value + lyricsOffsetMs.value)
})
const displayedLyricsSnapshot = computed<LyricsSnapshot>(() => {
  if (effectiveLyricsLineIndex.value === props.lyricsSnapshot.activeLineIndex) {
    return props.lyricsSnapshot
  }
  return {
    ...props.lyricsSnapshot,
    activeLineIndex: effectiveLyricsLineIndex.value,
  }
})
const playbackQualityIdentity = computed(() => [
  props.currentTrack?.id ?? '',
  props.playbackState?.actualQuality ?? '',
  props.playbackState?.bitrate ?? '',
  props.playbackState?.format ?? '',
].join('\u0000'))

const durationMs = computed(() => props.currentTrack?.durationMs ?? 0)
const progressMs = ref(0)
const seeking = ref(false)
const progressRatio = computed(() => {
  if (durationMs.value <= 0) return 0
  return Math.min(1, Math.max(0, progressMs.value / durationMs.value))
})
let progressAnimationFrame: number | undefined
const clock = createPlaybackClock()
let disposed = false

function stopProgressInterpolation(): void {
  if (progressAnimationFrame !== undefined) { cancelAnimationFrame(progressAnimationFrame); progressAnimationFrame = undefined }
}
function tickProgress(): void {
  progressMs.value = clock.read(performance.now())
  if (props.playbackState?.state === 'playing') progressAnimationFrame = requestAnimationFrame(tickProgress)
}
function readSeekValue(event: Event): number {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return progressMs.value
  const value = Number(target.value)
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : progressMs.value
}
function previewSeekValue(value: number): void {
  seeking.value = true
  clock.preview(Math.max(0, Math.round(value)), performance.now()); progressMs.value = clock.read(performance.now())
}
function commitSeekValue(value: number): void {
  if (!props.seekAllowed || durationMs.value <= 0) { cancelSeek(); return }
  seeking.value = false
  const clamped = Math.min(Math.max(0, Math.round(value)), durationMs.value)
  const token = clock.preview(clamped, performance.now())
  progressMs.value = clock.read(performance.now())
  emit('seek', clamped, confirmed => {
    if (disposed) return
    clock.settle(token, confirmed, performance.now()); progressMs.value = clock.read(performance.now())
  })
}
function previewSeek(event: Event): void {
  previewSeekValue(readSeekValue(event))
}
function commitSeek(event: Event): void {
  commitSeekValue(readSeekValue(event))
}
function cancelSeek(): void { seeking.value = false; clock.cancel(performance.now()); progressMs.value = clock.read(performance.now()) }
function startProgressInterpolation(): void {
  stopProgressInterpolation()
  clock.observe({ id: props.clockIdentity ?? `${props.playbackState?.selectedZoneId ?? ''}:${props.currentTrack?.id ?? ''}`,
    state: props.playbackState?.state ?? 'idle', position: props.playbackState?.positionMs ?? 0, duration: durationMs.value }, performance.now())
  tickProgress()
}
watch(() => [props.clockIdentity, props.currentTrack?.id, props.playbackState?.selectedZoneId, props.playbackState?.positionMs, props.playbackState?.state], startProgressInterpolation)
watch(() => props.currentTrack?.id, () => { lyricsMatchOpen.value = false })
watch(currentLyricsOffsetKey, key => {
  lyricsOffsetMs.value = readTrackLyricsOffsetMs(typeof window !== 'undefined' ? window.localStorage : null, key)
})
watch(playbackQualityIdentity, () => {
  qualityDetailsOpen.value = false
})
onMounted(startProgressInterpolation)
onUnmounted(() => {
  disposed = true
  stopProgressInterpolation()
})

function formatTime(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '0:00'
  const totalSeconds = Math.floor(milliseconds / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = String(totalSeconds % 60).padStart(2, '0')
  return `${minutes}:${seconds}`
}

function formatBitrate(bitrate: number | undefined): string | undefined {
  if (!Number.isFinite(bitrate) || bitrate === undefined || bitrate <= 0) return undefined
  return `${Math.round(bitrate / 1000).toLocaleString('en-US')} kbps`
}

function transportLabel(state: PlaybackSnapshot['state'] | undefined): string {
  if (state === 'pausing') return '正在暂停'
  if (state === 'resuming') return '正在恢复'
  if (state === 'paused') return '恢复播放'
  if (state === 'playing') return '暂停'
  return '播放当前歌曲'
}

const evidenceDetails = computed(() => audioQualityDetails(props.playbackState ?? {}))
const compactQualityPillLabel = computed(() => {
  if (props.playbackSource === 'local_file') {
    const fp = props.playbackState?.local?.file_parameters
    if (fp) {
      const fmt = (fp.container || fp.codec || '无损').toUpperCase()
      const sr = fp.sampleRateHz ? `${Number((fp.sampleRateHz / 1000).toFixed(1))}kHz` : ''
      const bits = fp.bitsPerSample ? `${fp.bitsPerSample}bit` : ''
      const spec = [bits, sr].filter(Boolean).join('/')
      return spec ? `${fmt} · ${spec}` : fmt
    }
    return '本地无损'
  }
  return props.qualityLabel(props.playbackState?.actualQuality)
})
const actualQualityDetail = computed(() => {
  if (props.playbackSource === 'local_file') return evidenceDetails.value.file
  const bitrate = formatBitrate(props.playbackState?.bitrate)
  const format = props.playbackState?.format?.trim()
  if (bitrate && format) return `${bitrate} · ${format.toUpperCase()}`
  if (bitrate) return bitrate
  if (format) return format.toUpperCase()
  return props.playbackSource === 'roon' ? 'Roon API 未提供码率' : '码率未知'
})

</script>

<template>
  <section class="now-playing-fullscreen" :data-playing="isPlaying" aria-labelledby="listening-heading">
    <header class="now-playing-header">
      <button type="button" class="now-playing-back" aria-label="退出全屏播放" @click="emit('back')"><span aria-hidden="true">←</span><span>返回</span></button>
    </header>

    <div class="now-playing-stage now-playing-immersive">
      <div class="now-playing-art-column">
        <div
          ref="artStageEl"
          class="now-playing-art-stage"
          @pointermove="onArtStagePointerMove"
          @pointerleave="onArtStagePointerLeave"
        >
          <span class="now-playing-art-halo" aria-hidden="true"></span>
          <span class="now-playing-art-aura" aria-hidden="true"></span>
          <TrackArtwork class="now-playing-art" :track="props.currentTrack" :alt="`${props.currentTrack?.title ?? ''} 封面`" :width="768" :height="768" eager />
          <span class="now-playing-art-glint" aria-hidden="true"></span>
        </div>
        <div class="now-playing-copy">
          <div class="now-playing-track-heading">
            <p class="section-kicker">正在播放 <span class="mb-live-eq" :data-playing="isPlaying" aria-hidden="true"><i></i><i></i><i></i><i></i></span></p>
            <div class="now-playing-title-row"><h2 id="listening-heading">{{ props.currentTrack?.title ?? '还没有正在播放的歌曲' }}</h2><span v-if="props.currentTrack && !isCodaStyle" class="source-badge">{{ playbackSourceLabel(props.playbackSource) }}</span><div class="now-playing-title-actions"><button v-if="props.canOpenAlbum" type="button" class="now-playing-album" aria-label="查看整张专辑" :title="props.currentTrack?.album ? `查看整张专辑：${props.currentTrack.album}` : '查看整张专辑'" @click="emit('open-album')"><i class="bi bi-disc" aria-hidden="true"></i></button><button v-if="corrections && props.playbackSource === 'local_file' && props.currentTrack" type="button" class="now-playing-album" aria-label="在访达中打开所在文件夹" title="在访达中打开所在文件夹" @click="corrections.reveal(props.playbackState?.local?.local_track_id || props.currentTrack.id)"><i class="bi bi-folder2-open" aria-hidden="true"></i></button><button v-if="effectiveLikeAvailable" type="button" class="now-playing-like" :class="{ 'is-liked': effectiveLiked }" :disabled="effectiveLikePending" :aria-pressed="effectiveLiked" :aria-label="effectiveLiked ? '取消红心' : '喜欢这首歌'" :title="effectiveLiked ? '已红心（⇧⌘H）' : '加入红心歌单（⇧⌘H）'" @click="onNowPlayingHeartClick"><i class="bi" :class="effectiveLiked ? 'bi-heart-fill' : 'bi-heart'" aria-hidden="true"></i></button></div></div>
            <p class="artist-line">{{ props.currentTrack ? `${props.currentTrack.artists.join('、')} · ${props.currentTrack.album}` : '从歌曲列表选择内容开始。' }}</p>
          </div>
          <div class="now-playing-progress" aria-label="播放进度">
            <WaveformScrubber
              v-if="isSunoStyle"
              :track-seed="props.currentTrack?.id ?? 'idle'"
              :progress-ratio="progressRatio"
              :duration-ms="durationMs"
              :playing="isPlaying"
              :disabled="!props.seekAllowed || !props.currentTrack || durationMs <= 0"
              @preview="previewSeekValue"
              @commit="commitSeekValue"
              @cancel="cancelSeek"
            />
            <div v-else class="now-playing-progress-track" :style="{ '--progress-ratio': `${progressRatio * 100}%` }">
              <span class="now-playing-progress-visual" aria-hidden="true"></span>
              <progress aria-label="播放进度" :max="Math.max(durationMs, 1)" :value="progressMs">{{ progressMs }}</progress>
              <input class="now-playing-progress-input" type="range" aria-label="拖动播放进度" :min="0" :max="Math.max(durationMs, 1)" :value="progressMs" :disabled="!props.seekAllowed || !props.currentTrack || durationMs <= 0" @input="previewSeek" @change="commitSeek" @pointercancel="cancelSeek" />
            </div>
            <div class="now-playing-progress-meta"><span>{{ formatTime(progressMs) }}</span><span>{{ formatTime(durationMs) }}</span></div>
          </div>
          <div class="now-playing-quality-row" aria-label="文件与音质证据">
            <button
              type="button"
              class="now-playing-quality-button"
              :aria-expanded="qualityDetailsOpen"
              :aria-label="props.playbackSource === 'local_file' ? evidenceDetails.file : `来源返回音质 ${props.qualityLabel(props.playbackState?.actualQuality)}`"
              @click="qualityDetailsOpen = !qualityDetailsOpen"
            ><span>{{ props.playbackSource === 'local_file' ? '无损' : '来源' }}</span>{{ qualityDetailsOpen ? actualQualityDetail : compactQualityPillLabel }}<SidebarIcon name="chevron-down" :size="12" /></button>
            <button
              v-if="audioEngine.available.value"
              type="button"
              class="now-playing-quality-button"
              aria-label="打开 64-bit 音频调音台"
              @click="emit('open-audio-dsp')"
            ><span>64-bit</span>{{ audioEngine.recordingPureDirectLocked.value ? '录音直通' : audioEngine.config.value.output.pureDirect ? 'Pure Direct' : audioEngine.isDspEngaged.value ? 'DSP 调音' : '调音台' }}</button>
          </div>
          <div v-if="qualityDetailsOpen" class="artist-line now-playing-quality-details" aria-label="音质证据详情"><p>{{ evidenceDetails.file }}</p><p>{{ evidenceDetails.provider }}</p><p>{{ evidenceDetails.output }}</p><p>{{ evidenceDetails.evidence }}</p></div>
          <div class="transport-controls" aria-label="歌曲切换控制">
            <button
              type="button"
              class="transport-button transport-button-secondary transport-mode-button"
              :class="{ 'is-active': props.playbackState?.shuffle === true }"
              :aria-pressed="props.playbackState?.shuffle === true"
              :aria-label="props.playbackState?.shuffle ? '关闭随机播放' : '开启随机播放'"
              @click="emit('toggle-shuffle')"
            ><svg width="18" height="18" viewBox="0 0 44 44" fill="none" aria-hidden="true"><g stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 11h5c9 0 14 22 23 22h6m-6-6 6 6-6 6M5 33h5c3 0 6-4 8-8m8-9c3-4 4-5 7-5h6m-6-6 6 6-6 6" /></g></svg></button>
            <button type="button" class="transport-button transport-button-secondary" :disabled="!props.playbackState?.canPrevious" aria-label="上一首" @click="emit('previous')"><SidebarIcon name="previous" :size="21" /></button>
            <button
              type="button"
              class="transport-button transport-button-primary"
              :data-playing="props.playbackState?.state === 'playing'"
              :disabled="['resolving', 'preparing', 'pausing', 'resuming', 'stopping', 'error'].includes(props.playbackState?.state ?? '') || (!props.playbackState?.canPause && !props.playbackState?.canResume && !props.currentTrack)"
              :aria-label="transportLabel(props.playbackState?.state)"
              @click="emit('toggle-playback')"
            ><SidebarIcon :name="props.playbackState?.state === 'playing' || props.playbackState?.state === 'pausing' ? 'pause' : 'play'" :size="24" /></button>
            <button type="button" class="transport-button transport-button-secondary" :disabled="!props.playbackState?.canNext" aria-label="下一首" @click="emit('next')"><SidebarIcon name="next" :size="21" /></button>
            <button
              type="button"
              class="transport-button transport-button-secondary transport-mode-button"
              :class="{ 'is-active': props.playbackState?.repeatMode === 'all' || props.playbackState?.repeatMode === 'one' }"
              :aria-pressed="props.playbackState?.repeatMode === 'all' || props.playbackState?.repeatMode === 'one'"
              :aria-label="props.playbackState?.repeatMode === 'one' ? '单曲循环' : props.playbackState?.repeatMode === 'all' ? '列表循环' : '关闭循环'"
              @click="emit('cycle-repeat')"
            ><svg width="18" height="18" viewBox="0 0 44 44" fill="none" aria-hidden="true"><g stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M9 27v-9a6 6 0 0 1 6-6h21m-6-6 6 6-6 6M35 17v9a6 6 0 0 1-6 6H8m6-6-6 6 6 6" /></g></svg><span v-if="props.playbackState?.repeatMode === 'one'" class="transport-repeat-one" aria-hidden="true">1</span></button>
          </div>
          <p v-if="contextStatus" class="artist-line" role="status">{{ contextStatus }}</p>
        </div>
      </div>

      <div class="now-playing-lyrics" aria-label="歌词滚动区域">
        <div v-if="canAdjustLyricsOffset || props.playbackSource==='local_file' || props.lyricsSnapshot.source || props.localLyricsMatchState.status !== 'hidden'" class="now-playing-lyrics-toolbar">
          <div v-if="canAdjustLyricsOffset" class="lyrics-offset-group" role="group" aria-label="歌词进度微调">
            <button type="button" class="lyrics-offset-btn" title="歌词延后 0.5 秒" aria-label="歌词延后 0.5 秒" @click="nudgeLyricsOffset(-LYRICS_OFFSET_STEP_MS)">-0.5s</button>
            <button type="button" class="lyrics-offset-reset" :class="{ 'is-active': lyricsOffsetMs !== 0 }" :title="lyricsOffsetMs === 0 ? '按当前歌曲微调歌词进度' : '点击恢复默认同步'" aria-label="重置当前歌曲歌词时间偏移" @click="resetLyricsOffset">{{ formattedLyricsOffset }}</button>
            <button type="button" class="lyrics-offset-btn" title="歌词提前 0.5 秒" aria-label="歌词提前 0.5 秒" @click="nudgeLyricsOffset(LYRICS_OFFSET_STEP_MS)">+0.5s</button>
          </div>
          <button v-if="corrections && props.playbackSource==='local_file' && currentTrack" class="lyrics-match-trigger" type="button" @click="corrections.open('lyrics',playbackState?.local?.local_track_id || currentTrack.id)">匹配/更换歌词</button>
          <button v-if="corrections && props.playbackSource==='local_file' && currentTrack" class="lyrics-match-trigger" type="button" @click="corrections.reveal(playbackState?.local?.local_track_id || currentTrack.id)"><i class="bi bi-folder2-open" aria-hidden="true"></i> 在访达中打开</button>
          <span v-if="props.lyricsSnapshot.source === 'roon-display'" class="lyrics-source-label">歌词来源：Roon Web Display</span>
          <span v-if="props.lyricsSnapshot.source === 'netease'" class="lyrics-source-label">歌词来源：网易云</span>
          <button
            v-if="props.localLyricsMatchState.status !== 'hidden'"
            type="button"
            class="lyrics-match-trigger"
            :aria-expanded="lyricsMatchOpen"
            aria-haspopup="dialog"
            @click="lyricsMatchOpen = true"
          >{{ props.localLyricsMatchState.status === 'needs-choice' ? '选择匹配歌词' : '歌词匹配' }}</button>
        </div>
        <LyricsLines :snapshot="displayedLyricsSnapshot" :track-id="props.currentTrack?.id" class="now-playing-lyrics-lines" />
      </div>
    </div>

    <LocalLyricsMatchDrawer
      v-if="lyricsMatchOpen"
      :state="props.localLyricsMatchState"
      :busy="props.localLyricsMatchBusy"
      :error="props.localLyricsMatchError"
      @close="lyricsMatchOpen = false"
      @select="(sessionId, candidateId) => emit('select-lyrics-match', sessionId, candidateId)"
      @revoke="emit('revoke-lyrics-match')"
    />

    <p v-if="props.qualityNotice" class="persistent-error">{{ props.playbackIssueMessage(props.qualityNotice) }}<span>诊断标识：{{ props.qualityNotice.diagnosticId }}</span></p>
  </section>
</template>

<style scoped>
/* 证据分层紧凑排布，避免段落默认外边距把播放控制挤出窗口。 */
.now-playing-quality-details { display: grid; gap: 4px; margin-bottom: 12px; }
.now-playing-quality-details p { margin: 0; }
.transport-mode-button { position: relative; opacity: .68; }
.transport-mode-button.is-active { opacity: 1; color: var(--mb-accent); }
.transport-repeat-one { position: absolute; top: 6px; right: 6px; font-size: 9px; font-weight: 800; line-height: 1; }
.lyrics-offset-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--mb-surface-strong, rgba(255, 255, 255, 0.12)) 78%, transparent);
  border: 1px solid color-mix(in srgb, var(--mb-border, rgba(255, 255, 255, 0.20)) 90%, transparent);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}
.lyrics-offset-btn,
.lyrics-offset-reset {
  border: 0;
  background: transparent;
  color: var(--mb-ink, rgba(255, 255, 255, 0.90));
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  padding: 4px 9px;
  border-radius: 999px;
  cursor: pointer;
  line-height: 1.2;
  transition: background-color 150ms ease, color 150ms ease, transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}
.lyrics-offset-btn:hover,
.lyrics-offset-reset:hover {
  background: color-mix(in srgb, var(--mb-ink, #ffffff) 12%, transparent);
}
.lyrics-offset-btn:active,
.lyrics-offset-reset:active {
  transform: scale(0.95);
}
.lyrics-offset-reset {
  opacity: 0.78;
  padding: 4px 8px;
}
.lyrics-offset-reset.is-active {
  opacity: 1;
  color: #ffffff;
  background: var(--mb-accent, #fa233b);
}
:global(:root[data-ui-style='coda']) .lyrics-offset-group,
:global(:root[data-ui-style='apple']) .lyrics-offset-group,
:global(:root[data-ui-style='suno']) .lyrics-offset-group {
  background: rgba(255, 255, 255, 0.10);
  border-color: rgba(255, 255, 255, 0.18);
}
:global(:root[data-ui-style='coda']) .lyrics-offset-btn,
:global(:root[data-ui-style='coda']) .lyrics-offset-reset,
:global(:root[data-ui-style='apple']) .lyrics-offset-btn,
:global(:root[data-ui-style='apple']) .lyrics-offset-reset,
:global(:root[data-ui-style='suno']) .lyrics-offset-btn,
:global(:root[data-ui-style='suno']) .lyrics-offset-reset {
  color: rgba(255, 255, 255, 0.90);
}
:global(:root[data-ui-style='coda']) .lyrics-offset-btn:hover,
:global(:root[data-ui-style='coda']) .lyrics-offset-reset:hover,
:global(:root[data-ui-style='apple']) .lyrics-offset-btn:hover,
:global(:root[data-ui-style='apple']) .lyrics-offset-reset:hover,
:global(:root[data-ui-style='suno']) .lyrics-offset-btn:hover,
:global(:root[data-ui-style='suno']) .lyrics-offset-reset:hover {
  background: rgba(255, 255, 255, 0.16);
}
</style>
