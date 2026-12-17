<script setup lang="ts">
import { computed, inject } from 'vue'
import { type PlaybackQualityPreference, type PlaybackSnapshot, type PublicRoonZone, type TrackSummary } from '@music-bridge/contracts'
import PlayerProgress from './player/PlayerProgress.vue'
import VolumeControl from './player/VolumeControl.vue'
import { qualityDetails, audioQualityDetails, localPlaybackSeekAllowed } from './player/details.js'
import QualityControl from './player/QualityControl.vue'
import ZoneControl from './player/ZoneControl.vue'
import TrackArtwork from './TrackArtwork.vue'
import PlayerReferenceIcon from './player/PlayerReferenceIcon.vue'
import type { ZoneLifecycleStatus } from '../zone-lifecycle.js'
import { mousaHeartKey, trackSummaryToHeartInput } from '../mousa-heart-context.js'
import { useCorrections } from '../manual-corrections.js'
import { useAudioEngine } from '../composables/useAudioEngine.js'
import { useAcoustics } from '../composables/useAcoustics.js'

const props = defineProps<{
  currentTrack?: TrackSummary
  playbackState: PlaybackSnapshot | null
  clockIdentity?: string
  playbackReady?: boolean
  zones: readonly PublicRoonZone[]
  selectedZone?: PublicRoonZone
  roonStatus: string
  zoneStatus: ZoneLifecycleStatus
  selectedQuality: PlaybackQualityPreference
  canOpenAlbum?: boolean
}>()

const emit = defineEmits<{
  seek: [positionMs: number, settle: (positionMs?: number) => void]
  previous: []
  'toggle-playback': []
  next: []
  'toggle-shuffle': []
  'cycle-repeat': []
  'open-now-playing': []
  'open-album': []
  'open-queue': []
  'open-audio-dsp': []
  'select-zone': [zoneId: string]
  'update:selected-quality': [quality: PlaybackQualityPreference]
}>()

const mousaHeart = inject(mousaHeartKey, undefined)
const corrections = useCorrections()
const audioEngine = useAudioEngine()
const acoustics = useAcoustics()
const audioDspStatusClass = computed(() => {
  if (audioEngine.telemetry.value.clippedSamples > 0) return 'is-clip'
  if (audioEngine.config.value.output.pureDirect || audioEngine.recordingPureDirectLocked.value) return 'is-pure'
  if (audioEngine.isDspEngaged.value) return 'is-engaged'
  return ''
})
const audioDspTitle = computed(() => {
  if (audioEngine.telemetry.value.clippedSamples > 0) return '打开 64-bit 音频调音台（检测到数字削波）'
  if (audioEngine.recordingPureDirectLocked.value) return '打开 64-bit 音频调音台（录音锁定 Pure Direct）'
  if (audioEngine.config.value.output.pureDirect) return '打开 64-bit 音频调音台（Pure Direct 纯直通）'
  if (audioEngine.isDspEngaged.value) return '打开 64-bit 音频调音台（DSP 调音运行中）'
  return '打开 64-bit 音频调音台（PEQ · 等响度 · 房间卷积）'
})

const currentHeartInput = computed(() => {
  if (!props.currentTrack) return null
  const hint = props.playbackState?.source === 'local_file'
    ? 'local_file'
    : props.playbackState?.source === 'roon'
      ? 'roon'
      : 'netease'
  return mousaHeart?.currentHeartInput?.(props.currentTrack, hint) ?? trackSummaryToHeartInput(props.currentTrack, hint)
})

const currentTrackHearted = computed(() => {
  if (!mousaHeart || !currentHeartInput.value) return false
  return mousaHeart.isHearted(currentHeartInput.value)
})

const currentTrackHeartPending = computed(() => {
  if (!mousaHeart || !currentHeartInput.value) return false
  return mousaHeart.isPending(currentHeartInput.value)
})

function onToggleCurrentHeart(): void {
  if (!mousaHeart || !currentHeartInput.value) return
  void mousaHeart.toggleHeart(currentHeartInput.value)
}

function repeatLabel(mode: PlaybackSnapshot['repeatMode'] | undefined): string {
  if (mode === 'all') return '列表循环（点击切换单曲循环）'
  if (mode === 'one') return '单曲循环（点击关闭循环）'
  return '关闭循环（点击开启列表循环）'
}

function transportLabel(state: PlaybackSnapshot['state'] | undefined): string {
  if (state === 'pausing') return '正在暂停'
  if (state === 'resuming') return '正在恢复'
  if (state === 'paused') return '恢复播放'
  if (state === 'playing') return '暂停'
  return '播放当前歌曲'
}

</script>

<template>
  <footer class="global-player is-reference-player" :class="{ 'is-idle': !currentTrack }" aria-label="全局播放器">
    <div v-if="currentTrack" class="player-content">
      <div class="player-content-details">
        <button type="button" class="player-track player-track-button" aria-label="打开正在播放" @click="emit('open-now-playing')">
          <TrackArtwork class="player-art" :track="currentTrack" alt="" :width="96" :height="96" eager />
          <div class="player-track-copy">
            <strong class="player-track-title-row">
              <span class="player-track-title-text">{{ currentTrack.title }}</span>
              <span class="mb-live-eq" :data-playing="playbackState?.state === 'playing'" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
            </strong>
            <small>{{ currentTrack.artists.join('、') }}<template v-if="currentTrack.album"> — {{ currentTrack.album }}</template></small>
            <span class="visually-hidden" aria-label="文件与来源音质参数">{{ playbackState?.source === 'local_file' ? audioQualityDetails(playbackState).file : qualityDetails(playbackState ?? {}) }}</span>
          </div>
        </button>
        <button
          v-if="canOpenAlbum"
          type="button"
          class="player-album-button"
          aria-label="查看整张专辑"
          :title="currentTrack.album ? `查看整张专辑：${currentTrack.album}` : '查看整张专辑'"
          @click.stop="emit('open-album')"
        >
          <i class="bi bi-disc" aria-hidden="true"></i>
        </button>
        <button
          v-if="corrections && playbackState?.source === 'local_file'"
          type="button"
          class="player-album-button"
          aria-label="在访达中打开所在文件夹"
          title="在访达中打开所在文件夹"
          @click.stop="corrections.reveal(playbackState.local?.local_track_id || currentTrack.id)"
        >
          <i class="bi bi-folder2-open" aria-hidden="true"></i>
        </button>
        <button
          v-if="mousaHeart && currentHeartInput"
          type="button"
          class="player-heart-button"
          :class="{ 'is-liked': currentTrackHearted }"
          :disabled="currentTrackHeartPending"
          :aria-pressed="currentTrackHearted"
          :aria-label="currentTrackHearted ? '取消红心' : '加入红心歌单'"
          :title="currentTrackHearted ? '已红心（点击取消 · ⇧⌘H）' : '加入红心歌单（⇧⌘H）'"
          @click.stop="onToggleCurrentHeart"
        >
          <i class="bi" :class="currentTrackHearted ? 'bi-heart-fill' : 'bi-heart'" aria-hidden="true"></i>
        </button>
        <QualityControl :actual-quality="playbackState?.actualQuality ?? 'unknown'" :selected-quality="selectedQuality" @update:selected-quality="emit('update:selected-quality', $event)" />
      </div>
      <PlayerProgress :snapshot="playbackState" :clock-identity="clockIdentity" :allowed="playbackReady !== false && selectedZone?.seekAllowed === true && localPlaybackSeekAllowed(playbackState, selectedZone?.zoneId)" @seek="(position, settle) => emit('seek', position, settle)" />
    </div>
    <span v-else class="player-idle-brand" aria-hidden="true">&#63743;</span>

    <div class="player-controls" aria-label="播放控制">
      <button
        type="button"
        class="player-mode-icon"
        :class="{ 'is-active': playbackState?.shuffle === true }"
        :disabled="playbackReady === false"
        :aria-pressed="playbackState?.shuffle === true"
        :aria-label="playbackState?.shuffle ? '关闭随机播放' : '开启随机播放'"
        :title="playbackState?.shuffle ? '随机播放：已开启' : '随机播放：关闭'"
        @click="emit('toggle-shuffle')"
      ><PlayerReferenceIcon name="shuffle" :size="18" /></button>
      <button type="button" class="player-control-button" :disabled="!playbackState?.canPrevious" aria-label="上一首" @click="emit('previous')"><PlayerReferenceIcon name="previous" :size="26" /></button>
      <button
        type="button"
        class="player-play-button"
        :data-playing="playbackState?.state === 'playing'"
        :disabled="['resolving', 'preparing', 'pausing', 'resuming', 'stopping', 'error'].includes(playbackState?.state ?? '') || (!playbackState?.canPause && !playbackState?.canResume && !currentTrack)"
        :aria-label="transportLabel(playbackState?.state)"
        @click="emit('toggle-playback')"
      ><PlayerReferenceIcon :name="playbackState?.state === 'playing' || playbackState?.state === 'pausing' ? 'pause' : 'play'" :size="32" /></button>
      <button type="button" class="player-control-button" :disabled="!playbackState?.canNext" aria-label="下一首" @click="emit('next')"><PlayerReferenceIcon name="next" :size="26" /></button>
      <button
        type="button"
        class="player-mode-icon"
        :class="{ 'is-active': playbackState?.repeatMode === 'all' || playbackState?.repeatMode === 'one', 'is-repeat-one': playbackState?.repeatMode === 'one' }"
        :disabled="playbackReady === false"
        :aria-pressed="playbackState?.repeatMode === 'all' || playbackState?.repeatMode === 'one'"
        :aria-label="repeatLabel(playbackState?.repeatMode)"
        :title="repeatLabel(playbackState?.repeatMode)"
        @click="emit('cycle-repeat')"
      ><PlayerReferenceIcon name="repeat" :size="18" /><span v-if="playbackState?.repeatMode === 'one'" class="player-repeat-one-badge" aria-hidden="true">1</span></button>
    </div>

    <div class="player-meta">
      <button
        v-if="acoustics.available.value && acoustics.isMeasurementActive.value"
        type="button"
        class="player-acoustics-stop-pill"
        aria-label="听音室测量中，立即急停静音"
        title="听音室声学测量 / 试听进行中，点击立即急停静音"
        @click="acoustics.stop({ reason: 'player_bar_emergency_stop', onsiteConfirmedSilent: true })"
      >
        测量中 · 急停
      </button>
      <button
        v-if="audioEngine.available.value"
        type="button"
        class="player-inspector-button player-dsp-button"
        :class="audioDspStatusClass"
        aria-label="打开 64-bit 音频调音台"
        :title="audioDspTitle"
        @click="emit('open-audio-dsp')"
      >
        <PlayerReferenceIcon name="dsp" :size="24" />
        <i v-if="audioDspStatusClass" class="player-dsp-dot" :class="audioDspStatusClass" aria-hidden="true"></i>
      </button>
      <button type="button" class="player-inspector-button" aria-label="打开播放队列" @click="emit('open-queue')"><PlayerReferenceIcon name="queue" :size="26" /></button>
      <ZoneControl :zones="zones" :selected-zone="selectedZone" :roon-status="roonStatus" :zone-status="zoneStatus" @select="emit('select-zone', $event)" @open-audio-dsp="emit('open-audio-dsp')">
        <template #icon><PlayerReferenceIcon name="airplay" :size="26" /></template>
      </ZoneControl>
      <VolumeControl :zone-id="selectedZone?.zoneId"><template #icon><PlayerReferenceIcon name="volume" :size="26" /></template></VolumeControl>
    </div>
  </footer>
</template>

<style src="./player/reference-player.css"></style>
<style scoped>
.player-dsp-button {
  position: relative;
}
.player-dsp-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  pointer-events: none;
}
.player-dsp-dot.is-pure {
  background: var(--mb-success, #2ab673);
}
.player-dsp-dot.is-engaged {
  background: var(--mb-accent);
}
.player-dsp-dot.is-clip {
  background: var(--mb-danger, #ff453a);
  box-shadow: 0 0 6px var(--mb-danger, #ff453a);
}
.player-acoustics-stop-pill {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid #ef4444;
  background: #dc2626;
  color: #fff;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
}
</style>
