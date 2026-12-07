<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'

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

const BAR_COUNT = 68
const trackEl = ref<HTMLElement | null>(null)
const hoverRatio = ref<number | null>(null)
const dragging = ref(false)
const beatPhase = ref(0)
let rafId: number | undefined
let lastBeatFrame = 0

function stopBeatLoop(): void {
  if (rafId !== undefined) {
    cancelAnimationFrame(rafId)
    rafId = undefined
  }
}

function tickBeatLoop(now: number): void {
  if (!props.playing) {
    rafId = undefined
    return
  }
  if (now - lastBeatFrame >= 32) {
    lastBeatFrame = now
    beatPhase.value = now / 1000
  }
  rafId = requestAnimationFrame(tickBeatLoop)
}

function syncBeatLoop(): void {
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  if (props.playing && !reduced && typeof requestAnimationFrame === 'function') {
    if (rafId === undefined) {
      lastBeatFrame = 0
      rafId = requestAnimationFrame(tickBeatLoop)
    }
  } else {
    stopBeatLoop()
  }
}

watch(() => props.playing, syncBeatLoop)
onMounted(syncBeatLoop)
onUnmounted(stopBeatLoop)

/** 基于曲目 ID 确定性生成类母带级动态音乐包络，每首歌拥有独特起伏结构。 */
const bars = computed(() => {
  let hash = 2166136261
  const seed = props.trackSeed || 'mousa-suno-default'
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const phaseA = ((hash >>> 0) % 628) / 100
  const phaseB = (((hash >>> 8) & 0xff) / 255) * Math.PI * 2
  const result: number[] = []
  for (let i = 0; i < BAR_COUNT; i++) {
    hash = Math.imul(hash ^ (i * 2654435761), 1597334677)
    const rand = ((hash >>> 0) % 1000) / 1000
    const t = i / (BAR_COUNT - 1)
    // 渐入 → 主歌 → 副歌波峰 → 桥段 → 尾声淡出
    const songArc = Math.sin(Math.pow(t, 0.85) * Math.PI)
    const chorusA = Math.exp(-Math.pow((t - 0.34) / 0.14, 2)) * 0.34
    const chorusB = Math.exp(-Math.pow((t - 0.72) / 0.16, 2)) * 0.42
    const harmonic = 0.5 + 0.28 * Math.sin(t * Math.PI * 5 + phaseA) + 0.14 * Math.cos(t * Math.PI * 11 + phaseB)
    const raw = (0.26 + 0.56 * songArc + chorusA + chorusB) * (0.48 * harmonic + 0.52 * (0.35 + rand * 0.65))
    result.push(Math.round(Math.min(1, Math.max(0.16, raw)) * 100))
  }
  return result
})

const displayRatio = computed(() => {
  if (dragging.value && hoverRatio.value !== null) return hoverRatio.value
  return Math.min(1, Math.max(0, props.progressRatio))
})

const activeBarIndex = computed(() => Math.min(BAR_COUNT - 1, Math.floor(displayRatio.value * BAR_COUNT)))

function hoverMagnify(index: number): number {
  if (hoverRatio.value === null) return 0
  const pos = (index + 0.5) / BAR_COUNT
  const dist = pos - hoverRatio.value
  const sigma = 0.044
  return Math.exp(-(dist * dist) / (2 * sigma * sigma))
}

function liveBounceScale(index: number): number {
  if (!props.playing) return 1
  const t = beatPhase.value
  const head = activeBarIndex.value
  const dist = Math.abs(index - head)
  const played = index / BAR_COUNT <= displayRatio.value
  const kick = Math.pow(Math.max(0, Math.sin(t * 4.2)), 2.2)
  const bandA = Math.sin(t * 7.6 + index * 0.56) * 0.24
  const bandB = Math.cos(t * 11.2 - index * 0.84) * 0.14
  const proximity = Math.exp(-(dist * dist) / 18)
  const energy = played ? (0.72 + 0.52 * proximity) : (0.18 + 0.44 * proximity)
  const lift = (bandA + bandB + kick * (dist <= 6 ? 0.36 : 0.16)) * energy
  return Math.max(0.55, Math.min(1.42, 1 + lift))
}

function barStyle(height: number, index: number): Record<string, string> {
  const boost = hoverMagnify(index)
  const hoverScale = boost > 0.03 ? 1 + boost * 0.34 : 1
  const liveScale = liveBounceScale(index)
  return {
    '--bar-h': `${height}%`,
    '--bar-hover-scale': (hoverScale * liveScale).toFixed(3),
    '--bar-boost': boost.toFixed(3),
    '--bar-delay': `${(index % 5) * 110}ms`,
  }
}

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
    :class="{ 'is-playing': props.playing, 'is-disabled': props.disabled, 'is-dragging': dragging, 'is-hovering': hoverRatio !== null }"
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
      v-if="props.durationMs > 0"
      class="suno-waveform-playhead"
      :style="{ left: `${(displayRatio * 100).toFixed(3)}%` }"
      aria-hidden="true"
    ></span>
    <span
      v-for="(height, index) in bars"
      :key="index"
      class="suno-waveform-bar"
      :class="{
        'is-played': index / BAR_COUNT <= displayRatio,
        'is-head': index === activeBarIndex && props.durationMs > 0,
        'is-head-trail': props.playing && props.durationMs > 0 && index < activeBarIndex && activeBarIndex - index <= 5,
        'is-hover-zone': hoverRatio !== null && Math.abs((index + 0.5) / BAR_COUNT - hoverRatio) < 0.075,
      }"
      :style="barStyle(height, index)"
    ></span>
  </div>
</template>

<style scoped>
.suno-waveform-scrubber {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 50px;
  width: 100%;
  padding: 8px 2px;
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
  border-radius: 12px;
}
.suno-waveform-playhead {
  position: absolute;
  top: 4px;
  bottom: 4px;
  width: 2px;
  border-radius: 999px;
  background: linear-gradient(180deg, rgba(255, 245, 220, 0.96), #ffb800 50%, rgba(255, 46, 147, 0.9));
  box-shadow: 0 0 12px rgba(255, 184, 0, 0.85), 0 0 22px rgba(255, 107, 43, 0.48);
  transform: translateX(-50%);
  pointer-events: none;
  z-index: 3;
}
.suno-waveform-bar {
  flex: 1 1 0;
  height: var(--bar-h);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.15);
  transform-origin: center;
  transform: scaleY(var(--bar-hover-scale, 1));
  will-change: transform;
  transition: transform 95ms linear, background-color 140ms ease, box-shadow 180ms ease;
}
.suno-waveform-bar.is-played {
  background: linear-gradient(180deg, #ffd15c 0%, #ff7a2e 50%, #ff2e93 100%);
  box-shadow: 0 0 8px rgba(255, 107, 43, 0.3);
}
.suno-waveform-bar.is-hover-zone {
  background: linear-gradient(180deg, #fff1c2 0%, #ff9b4a 52%, #ff58a8 100%);
  box-shadow: 0 0 12px rgba(255, 168, 76, 0.48);
}
.suno-waveform-scrubber.is-playing .suno-waveform-bar.is-head {
  background: #fff6dc;
  box-shadow: 0 0 16px rgba(255, 200, 96, 0.9), 0 0 26px rgba(255, 46, 147, 0.45);
  animation: suno-head-pulse 1.05s ease-in-out infinite;
}
.suno-waveform-scrubber.is-playing .suno-waveform-bar.is-head-trail {
  animation: suno-trail-breathe 1.2s ease-in-out var(--bar-delay) infinite;
}
:global(:root[data-motion-paused='true']) .suno-waveform-bar {
  animation-play-state: paused !important;
}
.suno-waveform-tooltip {
  position: absolute;
  top: -30px;
  transform: translateX(-50%);
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.02em;
  color: #fff4df;
  background: rgba(20, 18, 28, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.28);
  backdrop-filter: blur(16px) saturate(210%);
  -webkit-backdrop-filter: blur(16px) saturate(210%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.48),
    inset 0 -1px 1px rgba(255, 160, 76, 0.34),
    0 8px 20px rgba(0, 0, 0, 0.48);
  pointer-events: none;
  white-space: nowrap;
  z-index: 4;
  transition: opacity 140ms ease, transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}
@starting-style {
  .suno-waveform-tooltip {
    opacity: 0;
    transform: translateX(-50%) translateY(4px) scale(0.94);
  }
}
@keyframes suno-head-pulse {
  0%, 100% { opacity: 0.9; filter: brightness(1); }
  50% { opacity: 1; filter: brightness(1.22); }
}
@keyframes suno-trail-breathe {
  0%, 100% { filter: brightness(1); }
  50% { filter: brightness(1.28); }
}
@media (prefers-reduced-motion: reduce) {
  .suno-waveform-bar { animation: none !important; transition: none !important; }
}
</style>
