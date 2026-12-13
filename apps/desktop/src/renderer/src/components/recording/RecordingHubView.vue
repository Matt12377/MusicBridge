<script setup lang="ts">
import { ref, watch } from 'vue'
import type { RecordingPhysicalSelection, RecordingReservationNavigation } from '../collection/collection-recording-navigation'
import type { KaraokeTrackLaunchInput } from '../../karaoke-context.js'
import RecordingView from './RecordingView.vue'
import KaraokeStudioView from './KaraokeStudioView.vue'

export type RecordingHubMode = 'cassette' | 'karaoke'

const props = withDefaults(defineProps<{
  reloadRequired?: boolean
  initialPhysical?: RecordingPhysicalSelection
  reservationNavigation?: RecordingReservationNavigation
  mode?: RecordingHubMode
  pendingKaraokeTrack?: KaraokeTrackLaunchInput | null
}>(), {
  reloadRequired: false,
  mode: 'cassette',
  pendingKaraokeTrack: null,
})

const emit = defineEmits<{
  'update:mode': [mode: RecordingHubMode]
  'open-collection': [physicalId?: string]
  'initial-physical-consumed': []
  'reservation-navigation-consumed': []
  'reload-required': []
  'studio-activity': [active: boolean]
  'pending-karaoke-consumed': []
}>()

const activeMode = ref<RecordingHubMode>(props.mode)
const cassetteRef = ref<{ canLeave: () => boolean; navigationContextKey: () => string } | null>(null)
const karaokeRef = ref<{ canLeave: () => boolean; navigationContextKey: () => string } | null>(null)
const switchBlockedNotice = ref('')

watch(() => props.mode, (next) => {
  if (next && next !== activeMode.value) {
    if (canLeave()) {
      activeMode.value = next
      switchBlockedNotice.value = ''
    }
  }
})

watch(() => props.pendingKaraokeTrack, (track) => {
  if (track && activeMode.value !== 'karaoke') {
    if (canLeave()) {
      activeMode.value = 'karaoke'
      emit('update:mode', 'karaoke')
      switchBlockedNotice.value = ''
    }
  }
})

function switchMode(target: RecordingHubMode): void {
  if (target === activeMode.value) return
  if (!canLeave()) {
    switchBlockedNotice.value = activeMode.value === 'karaoke'
      ? '当前正在录歌或倒数，请先停止录音后再切换模式。'
      : '当前磁带录音工作台有未保存或进行中的步骤，请先保存或退出当前步骤再切换。'
    return
  }
  switchBlockedNotice.value = ''
  activeMode.value = target
  emit('update:mode', target)
}

function canLeave(): boolean {
  if (activeMode.value === 'karaoke') {
    return karaokeRef.value?.canLeave() ?? true
  }
  return cassetteRef.value?.canLeave() ?? true
}

function navigationContextKey(): string {
  if (activeMode.value === 'karaoke') {
    return karaokeRef.value?.navigationContextKey() ?? 'karaoke'
  }
  return cassetteRef.value?.navigationContextKey() ?? 'cassette'
}

defineExpose({ canLeave, navigationContextKey })
</script>

<template>
  <div class="recording-hub" data-component="RecordingHubView">
    <div class="recording-hub-bar">
      <div class="recording-hub-tabs" role="tablist" aria-label="录音模式切换">
        <button
          type="button"
          role="tab"
          :aria-selected="activeMode === 'cassette'"
          :class="{ 'is-active': activeMode === 'cassette' }"
          @click="switchMode('cassette')"
        >
          <i class="bi bi-cassette" aria-hidden="true"></i> 磁带录母带
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeMode === 'karaoke'"
          :class="{ 'is-active': activeMode === 'karaoke' }"
          @click="switchMode('karaoke')"
        >
          <i class="bi bi-mic-fill" aria-hidden="true"></i> K 歌翻唱录歌
        </button>
      </div>
      <span v-if="switchBlockedNotice" class="recording-hub-guard" role="status">{{ switchBlockedNotice }}</span>
    </div>

    <RecordingView
      v-if="activeMode === 'cassette'"
      ref="cassetteRef"
      :reload-required="props.reloadRequired"
      :initial-physical="props.initialPhysical"
      :reservation-navigation="props.reservationNavigation"
      @studio-activity="emit('studio-activity', $event)"
      @initial-physical-consumed="emit('initial-physical-consumed')"
      @reservation-navigation-consumed="emit('reservation-navigation-consumed')"
      @reload-required="emit('reload-required')"
      @open-collection="emit('open-collection', $event)"
    />

    <KaraokeStudioView
      v-else
      ref="karaokeRef"
      :pending-track="props.pendingKaraokeTrack"
      @pending-track-consumed="emit('pending-karaoke-consumed')"
      @studio-activity="emit('studio-activity', $event)"
    />
  </div>
</template>

<style scoped>
.recording-hub { display: flex; flex-direction: column; gap: 14px; }
.recording-hub-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.recording-hub-tabs { display: inline-flex; padding: 4px; border-radius: 12px; background: rgba(255,255,255,0.06); border: 1px solid var(--mb-divider); gap: 4px; }
.recording-hub-tabs button { display: inline-flex; align-items: center; gap: 7px; border: 0; background: transparent; color: var(--mb-text-secondary); padding: 7px 16px; border-radius: 9px; font-size: 13px; font-weight: 500; cursor: pointer; transition: all 0.16s ease; }
.recording-hub-tabs button:hover { color: var(--mb-text-primary); }
.recording-hub-tabs button.is-active { background: var(--mb-accent, #fa243c); color: #fff; font-weight: 600; }
.recording-hub-guard { font-size: 12px; color: #fca5a5; }
</style>
