<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  STARTUP_SPLASH_FADE_MS,
  STARTUP_SPLASH_HARD_TIMEOUT_MS,
  STARTUP_SPLASH_VIDEO_SRC,
} from '../startup-splash.js'

const props = withDefaults(
  defineProps<{
    startupFailed?: boolean
    src?: string
    hardTimeoutMs?: number
  }>(),
  {
    startupFailed: false,
    src: STARTUP_SPLASH_VIDEO_SRC,
    hardTimeoutMs: STARTUP_SPLASH_HARD_TIMEOUT_MS,
  },
)

const emit = defineEmits<{
  finish: []
}>()

const videoRef = ref<HTMLVideoElement | null>(null)
const overlayRef = ref<HTMLElement | null>(null)
const exiting = ref(false)
const activeSrc = ref(props.src)

let finished = false
let hardTimer: number | undefined
let fadeTimer: number | undefined
let previousFocus: HTMLElement | null = null

function clearTimers(): void {
  if (hardTimer !== undefined) {
    window.clearTimeout(hardTimer)
    hardTimer = undefined
  }
  if (fadeTimer !== undefined) {
    window.clearTimeout(fadeTimer)
    fadeTimer = undefined
  }
}

function releaseMedia(): void {
  const video = videoRef.value
  if (!video) return
  try {
    video.pause()
    video.removeAttribute('src')
    video.load()
  } catch {
    /* 忽略卸载时媒体元素异常。 */
  }
  activeSrc.value = ''
}

function restoreFocus(): void {
  const target = previousFocus
  previousFocus = null
  if (target && target.isConnected && typeof target.focus === 'function') {
    try { target.focus({ preventScroll: true }) } catch { /* 忽略不可聚焦节点。 */ }
    return
  }
  const main = document.querySelector<HTMLElement>('main.app-shell')
  if (main && typeof main.focus === 'function') {
    try { main.focus({ preventScroll: true }) } catch { /* 忽略不可聚焦节点。 */ }
  }
}

function finalize(): void {
  if (finished) return
  finished = true
  clearTimers()
  window.removeEventListener('keydown', onWindowKeyDown, true)
  releaseMedia()
  restoreFocus()
  emit('finish')
}

function dismiss(immediate = false): void {
  if (finished) return
  if (immediate) {
    finalize()
    return
  }
  if (exiting.value) return
  exiting.value = true
  if (hardTimer !== undefined) {
    window.clearTimeout(hardTimer)
    hardTimer = undefined
  }
  fadeTimer = window.setTimeout(() => {
    fadeTimer = undefined
    finalize()
  }, STARTUP_SPLASH_FADE_MS)
}

function onSkipClick(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  dismiss(false)
}

function onOverlayClick(event: MouseEvent): void {
  event.preventDefault()
  event.stopPropagation()
  dismiss(false)
}

function onWindowKeyDown(event: KeyboardEvent): void {
  if (finished) return
  if (event.key === 'Escape' || event.key === ' ' || event.key === 'Enter') {
    event.preventDefault()
    event.stopPropagation()
    dismiss(false)
  }
}

function onVideoEnded(): void {
  dismiss(false)
}

function onVideoError(): void {
  dismiss(true)
}

watch(
  () => props.startupFailed,
  failed => {
    if (failed) dismiss(true)
  },
)

onMounted(() => {
  if (props.startupFailed) {
    dismiss(true)
    return
  }
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  window.addEventListener('keydown', onWindowKeyDown, true)
  hardTimer = window.setTimeout(() => {
    hardTimer = undefined
    dismiss(false)
  }, props.hardTimeoutMs)

  const video = videoRef.value
  if (!video) {
    dismiss(true)
    return
  }
  video.muted = true
  video.defaultMuted = true
  const playPromise = video.play()
  if (playPromise && typeof playPromise.catch === 'function') {
    void playPromise.catch(() => {
      dismiss(true)
    })
  }
})

onBeforeUnmount(() => {
  clearTimers()
  window.removeEventListener('keydown', onWindowKeyDown, true)
  releaseMedia()
})
</script>

<template>
  <div
    ref="overlayRef"
    class="mousa-startup-splash"
    :class="{ 'is-exiting': exiting }"
    role="dialog"
    aria-modal="true"
    aria-label="Mousa 启动动画"
    data-component="StartupSplashOverlay"
    @click="onOverlayClick"
  >
    <video
      ref="videoRef"
      class="mousa-startup-splash-video"
      :src="activeSrc || undefined"
      muted
      playsinline
      preload="auto"
      disablepictureinpicture
      controlslist="nodownload noplaybackrate noremoteplayback"
      @ended="onVideoEnded"
      @error="onVideoError"
    />
    <button
      type="button"
      class="mousa-startup-splash-skip"
      aria-label="跳过启动动画"
      @click="onSkipClick"
    >
      <span>跳过</span>
      <kbd>Esc</kbd>
    </button>
  </div>
</template>

<style scoped>
.mousa-startup-splash {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  align-items: center;
  justify-content: center;
  background: radial-gradient(circle at 50% 48%, #0c1a36 0%, #071022 66%, #040914 100%);
  overflow: hidden;
  cursor: pointer;
  user-select: none;
  opacity: 1;
  transform: scale(1);
  transition:
    opacity 420ms cubic-bezier(0.23, 1, 0.32, 1),
    transform 420ms cubic-bezier(0.23, 1, 0.32, 1);
}

.mousa-startup-splash.is-exiting {
  opacity: 0;
  transform: scale(1.022);
  pointer-events: none;
}

.mousa-startup-splash-video {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  pointer-events: none;
}

.mousa-startup-splash-skip {
  position: fixed;
  top: 22px;
  right: 24px;
  z-index: 121;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(8, 16, 34, 0.56);
  backdrop-filter: blur(14px) saturate(150%);
  -webkit-backdrop-filter: blur(14px) saturate(150%);
  color: rgba(255, 255, 255, 0.92);
  font-size: 13px;
  font-weight: 500;
  letter-spacing: 0.02em;
  cursor: pointer;
  transition:
    background-color 160ms ease,
    border-color 160ms ease,
    transform 160ms cubic-bezier(0.23, 1, 0.32, 1);
}

.mousa-startup-splash-skip:hover {
  background: rgba(16, 28, 56, 0.78);
  border-color: rgba(255, 224, 150, 0.45);
}

.mousa-startup-splash-skip:active {
  transform: scale(0.96);
}

.mousa-startup-splash-skip kbd {
  font-family: inherit;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.14);
  color: rgba(255, 255, 255, 0.78);
}
</style>
