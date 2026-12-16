import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { logLibraryOperation } from '../../../../../packages/bridge-core/src/shared/library-operation-log.js'

import App from './App.vue'
import './style.css'
import './assets/bootstrap-icons/icons.css'
import './sakura-theme.css'
import './appearance-theme.css'
import './open-library.css'
import './interaction-motion.css'
import './settings-design.css'
import './tri-style-themes.css'
import './coda-polish.css'
import { APPEARANCE_STORAGE_KEY, appearanceKey, createAppearancePreference, type UiStyle } from './appearance.js'

async function mountPreparedApp(): Promise<void> {
  // 先显示原界面；业务首读由App内的同次启动回执放行。
  // 键盘操作即时响应；只有指针操作触发装饰性的进入和按压动效。
  const motionRoot = document.documentElement
  const pointerMotion = () => { motionRoot.dataset.motionInput = 'pointer' }
  const keyboardMotion = () => { motionRoot.dataset.motionInput = 'keyboard' }
  const updateMotionVisibility = () => { motionRoot.dataset.motionPaused = String(document.hidden) }
  document.addEventListener('pointerdown', pointerMotion, { capture: true, passive: true })
  document.addEventListener('keydown', keyboardMotion, true)
  document.addEventListener('visibilitychange', updateMotionVisibility)
  updateMotionVisibility()

  // 仅在 Apple / Suno 风格下启用指针光晕与轻 3D 视差追踪，只更新当前悬停元素自身，避免整树重算。
  let activeSpotEl: HTMLElement | null = null
  let spotFrame = 0
  let pendingSpotX = 0
  let pendingSpotY = 0
  const tiltCardSelector = '.home-cover-card, .daily-recommendation-tile, .roon-album-card, .catalog-album-card, .catalog-artist-card, .favorite-entity-card, .playlist-card, .catalog-card, .inventory-tile, .music-card'
  const spotlightSelector = `${tiltCardSelector}, .sidebar-settings-button, .home-recent-row, .track-row, .roon-track-row, .global-player.is-reference-player, .home-browse-header, .gallery-heading`
  const clearSpot = (el: HTMLElement | null) => {
    if (!el) return
    el.style.removeProperty('--spot-x')
    el.style.removeProperty('--spot-y')
    el.style.removeProperty('--card-rx')
    el.style.removeProperty('--card-ry')
  }
  const flushSpotlight = () => {
    spotFrame = 0
    if (!activeSpotEl) return
    const rect = activeSpotEl.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const localX = pendingSpotX - rect.left
    const localY = pendingSpotY - rect.top
    activeSpotEl.style.setProperty('--spot-x', `${localX.toFixed(1)}px`)
    activeSpotEl.style.setProperty('--spot-y', `${localY.toFixed(1)}px`)
    if (activeSpotEl.matches(tiltCardSelector)) {
      const nx = Math.max(-1, Math.min(1, (localX / rect.width) * 2 - 1))
      const ny = Math.max(-1, Math.min(1, (localY / rect.height) * 2 - 1))
      activeSpotEl.style.setProperty('--card-rx', `${(-ny * 3.2).toFixed(2)}deg`)
      activeSpotEl.style.setProperty('--card-ry', `${(nx * 3.6).toFixed(2)}deg`)
    }
  }
  const onSpotlightMove = (event: PointerEvent) => {
    const uiStyle = motionRoot.dataset.uiStyle
    if (uiStyle !== 'suno') {
      if (activeSpotEl) {
        clearSpot(activeSpotEl)
        activeSpotEl = null
      }
      return
    }
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(spotlightSelector) : null
    if (!target) {
      if (activeSpotEl) {
        clearSpot(activeSpotEl)
        activeSpotEl = null
      }
      return
    }
    if (activeSpotEl && activeSpotEl !== target) {
      clearSpot(activeSpotEl)
    }
    activeSpotEl = target
    pendingSpotX = event.clientX
    pendingSpotY = event.clientY
    if (!spotFrame) spotFrame = requestAnimationFrame(flushSpotlight)
  }
  const onSpotlightLeave = () => {
    if (spotFrame) {
      cancelAnimationFrame(spotFrame)
      spotFrame = 0
    }
    clearSpot(activeSpotEl)
    activeSpotEl = null
  }
  document.addEventListener('pointermove', onSpotlightMove, { passive: true })
  document.addEventListener('pointerleave', onSpotlightLeave, { passive: true })

  const CODA_REFRESH_FLAG = 'musicbridge.codaVisualRefreshV1'
  try {
    if (!window.localStorage.getItem(CODA_REFRESH_FLAG)) {
      window.localStorage.setItem('musicbridge.uiStyle', 'coda')
      window.localStorage.setItem(APPEARANCE_STORAGE_KEY, 'light')
      window.localStorage.setItem(CODA_REFRESH_FLAG, '1')
    }
  } catch { /* 忽略受限存储环境 */ }

  let currentUiStyle: UiStyle = 'classic'
  const syncNativeTitlebar = (theme: 'light' | 'dark', uiStyle: UiStyle) => {
    const nativeTheme = uiStyle === 'suno' || uiStyle === 'apple' ? 'dark' : theme
    void window.musicBridge.setAppearanceTheme(nativeTheme).catch(() => { /* 原生标题栏不可用不阻断内容主题。 */ })
  }
  const appearance = createAppearancePreference({
    read: () => window.localStorage.getItem(APPEARANCE_STORAGE_KEY),
    write: theme => window.localStorage.setItem(APPEARANCE_STORAGE_KEY, theme),
    apply: theme => {
      const root = document.documentElement
      root.classList.add('appearance-changing')
      root.dataset.theme = theme
      requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('appearance-changing')))
      syncNativeTitlebar(theme, currentUiStyle)
    },
    readStyle: () => window.localStorage.getItem('musicbridge.uiStyle'),
    writeStyle: style => window.localStorage.setItem('musicbridge.uiStyle', style),
    applyStyle: (style, theme) => {
      currentUiStyle = style
      const root = document.documentElement
      root.classList.add('appearance-changing')
      if (style === 'classic') delete root.dataset.uiStyle
      else root.dataset.uiStyle = style
      requestAnimationFrame(() => requestAnimationFrame(() => {
        root.classList.remove('appearance-changing')
        if (typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
          window.dispatchEvent(new Event('resize'))
        }
      }))
      syncNativeTitlebar(theme, style)
    },
  })
  const app = createApp(App).use(createPinia()).provide(appearanceKey, appearance)
  app.onUnmount(() => {
    document.removeEventListener('pointerdown', pointerMotion, true)
    document.removeEventListener('keydown', keyboardMotion, true)
    document.removeEventListener('visibilitychange', updateMotionVisibility)
    document.removeEventListener('pointermove', onSpotlightMove)
    document.removeEventListener('pointerleave', onSpotlightLeave)
    if (spotFrame) cancelAnimationFrame(spotFrame)
  })
  app.mount('#app')
  requestAnimationFrame(() => logLibraryOperation('ui', 'startup.interface', 'complete', { elapsedMs: performance.now() }))
}

void mountPreparedApp().catch(() => {
  const message = document.querySelector('[data-startup-message]')
  if (message) message.textContent = '音乐库暂时无法打开，请退出后重试。'
})
