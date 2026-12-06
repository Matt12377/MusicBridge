<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{
  trackSeed: string
  progressRatio: number
  durationMs: number
  playing: boolean
  disabled: boolean
}>()

const emit = defineEmits<{
  preview: [positionMs: number]
  commit: [positionMs: number]
  cancel: []
}>()

const BAR_COUNT = 56
const trackEl = ref<HTMLElement | null>(null)
const hoverRatio = ref<number | null>(null)
const dragging = ref(false)

/** 基于曲目 ID 确定性生成自然音乐包络波形，每首歌都有独特稳定的声波轮廓。 */
const bars = computed(() => {
  let hash = 2166136261
  const seed = props.trackSeed || 'mousa-suno-default'
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const result: number[] = []
  for (let i = 0; i < BAR_COUNT; i++) {
    hash = Math.imul(hash ^ (i * 2654435761), 1597334677)
    const rand = ((hash >>> 0) % 1000) / 1000
    const t = i / (BAR_COUNT - 1)
    const phrase = 0.52 + 0.34 * Math.sin(t * Math.PI * 3.2 + (hash % 7)) * Math.sin(t * Math.PI)
    const energy = 0.24 + 0.76 * (0.45 * phrase + 0.55 * rand)
    result.push(Math.round(Math.min(1, Math.max(0.18, energy)) * 100))
  }
  return result
})

const displayRatio = computed(() => {
  if (dragging.value && hoverRatio.value !== null) return hoverRatio.value
  return Math.min(1, Math.max(0, props.progressRatio))
})

const activeBarIndex = computed(() => Math.min(BAR_COUNT - 1, Math.floor(displayRatio.value * BAR_COUNT)))

function ratioFromPointer(event: PointerEvent): number {
  const el = trackEl.value
  if (!el) return displayRatio.value
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return displayRatio.value
  return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
}

function formatHoverTime(ratio: number): string {
  const ms = Math.round(ratio * props.durationMs)
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const totalSeconds = Math.floor(ms / 1000)
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`
}

function onPointerDown(event: PointerEvent): void {
  if (props.disabled || props.durationMs <= 0) return
  const target = event.currentTarget as HTMLElement
  target.setPointerCapture?.(event.pointerId)
  dragging.value = true
  const ratio = ratioFromPointer(event)
  hoverRatio.value = ratio
  emit('preview', Math.round(ratio * props.durationMs))
}

function onPointerMove(event: PointerEvent): void {
  const ratio = ratioFromPointer(event)
  hoverRatio.value = ratio
  if (dragging.value && !props.disabled && props.durationMs > 0) {
    emit('preview', Math.round(ratio * props.durationMs))
  }
}

function onPointerUp(event: PointerEvent): void {
  if (!dragging.value) return
  dragging.value = false
  const ratio = ratioFromPointer(event)
  emit('commit', Math.round(ratio * props.durationMs))
}

function onPointerCancel(): void {
  if (!dragging.value) return
  dragging.value = false
  hoverRatio.value = null
  emit('cancel')
}

function onPointerLeave(): void {
  if (!dragging.value) hoverRatio.value = null
}

function onKeydown(event: KeyboardEvent): void {
  if (props.disabled || props.durationMs <= 0) return
  const step = Math.max(5000, Math.round(props.durationMs * 0.05))
  const currentMs = Math.round(displayRatio.value * props.durationMs)
  let nextMs: number | null = null
  if (event.key === 'ArrowRight' || event.key === 'ArrowUp') nextMs = Math.min(props.durationMs, currentMs + step)
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') nextMs = Math.max(0, currentMs - step)
  else if (event.key === 'Home') nextMs = 0
  else if (event.key === 'End') nextMs = props.durationMs
  if (nextMs === null) return
  event.preventDefault()
  emit('commit', nextMs)
}
</script>

<template>
  <div
    ref="trackEl"
    class="suno-waveform-scrubber"
    :class="{ 'is-playing': props.playing, 'is-disabled': props.disabled, 'is-dragging': dragging }"
    role="slider"
    aria-label="拖动播放进度"
    :aria-valuemin="0"
    :aria-valuemax="Math.max(1, props.durationMs)"
    :aria-valuenow="Math.round(displayRatio * props.durationMs)"
    :aria-valuetext="`${formatHoverTime(displayRatio)} / ${formatHoverTime(1)}`"
    :aria-disabled="props.disabled || props.durationMs <= 0"
    :tabindex="props.disabled || props.durationMs <= 0 ? -1 : 0"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @pointerleave="onPointerLeave"
    @keydown="onKeydown"
  >
    <span
      v-if="hoverRatio !== null && props.durationMs > 0"
      class="suno-waveform-tooltip"
      :style="{ left: `${Math.min(92, Math.max(8, hoverRatio * 100))}%` }"
    >{{ formatHoverTime(hoverRatio) }}</span>
    <span
      v-for="(height, index) in bars"
      :key="index"
      class="suno-waveform-bar"
      :class="{
        'is-played': index / BAR_COUNT <= displayRatio,
        'is-head': index === activeBarIndex && props.durationMs > 0,
        'is-hover-near': hoverRatio !== null && Math.abs(index / BAR_COUNT - hoverRatio) < 0.06,
      }"
      :style="{ '--bar-h': `${height}%`, '--bar-delay': `${(index % 7) * 90}ms` }"
    ></span>
  </div>
</template>

<style scoped>
.suno-waveform-scrubber {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2.5px;
  height: 44px;
  width: 100%;
  padding: 6px 2px;
  cursor: pointer;
  touch-action: none;
  user-select: none;
}
.suno-waveform-scrubber.is-disabled {
  cursor: default;
  opacity: 0.55;
}
.suno-waveform-scrubber:focus-visible {
  outline: 2px solid #ffb800;
  outline-offset: 4px;
  border-radius: 10px;
}
.suno-waveform-bar {
  flex: 1 1 0;
  height: var(--bar-h);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.16);
  transform-origin: center;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1), background-color 140ms ease, box-shadow 180ms ease;
}
.suno-waveform-bar.is-played {
  background: linear-gradient(180deg, #ffb800 0%, #ff6b2b 52%, #ff2e93 100%);
  box-shadow: 0 0 10px rgba(255, 107, 43, 0.36);
}
.suno-waveform-bar.is-hover-near {
  transform: scaleY(1.18);
  background: linear-gradient(180deg, #ffe08a 0%, #ff7a3c 55%, #ff4aa2 100%);
}
.suno-waveform-scrubber.is-playing .suno-waveform-bar.is-head {
  transform: scaleY(1.24);
  background: #fff3d1;
  box-shadow: 0 0 14px rgba(255, 184, 0, 0.85), 0 0 24px rgba(255, 46, 147, 0.45);
  animation: suno-head-pulse 1.1s ease-in-out infinite;
}
.suno-waveform-scrubber.is-playing .suno-waveform-bar.is-played:nth-child(3n) {
  animation: suno-bar-dance 1.6s ease-in-out var(--bar-delay) infinite;
}
.suno-waveform-tooltip {
  position: absolute;
  top: -24px;
  transform: translateX(-50%);
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: #0b0b0e;
  background: linear-gradient(90deg, #ffb800, #ff6b2b);
  box-shadow: 0 4px 14px rgba(255, 107, 43, 0.45);
  pointer-events: none;
  white-space: nowrap;
}
@keyframes suno-head-pulse {
  0%, 100% { transform: scaleY(1.12); opacity: 0.92; }
  50% { transform: scaleY(1.3); opacity: 1; }
}
@keyframes suno-bar-dance {
  0%, 100% { transform: scaleY(1); }
  50% { transform: scaleY(0.84); }
}
@media (prefers-reduced-motion: reduce) {
  .suno-waveform-bar { animation: none !important; transition: none !important; }
}
</style>
