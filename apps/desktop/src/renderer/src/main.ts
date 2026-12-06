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
import { APPEARANCE_STORAGE_KEY, appearanceKey, createAppearancePreference } from './appearance.js'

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

  // 仅在 Apple / Suno 风格下启用指针光晕追踪，只更新悬停卡片自身坐标，避免触发根容器整树样式重算。
  let activeSpotCard: HTMLElement | null = null
  let spotFrame = 0
  let pendingSpotX = 0
  let pendingSpotY = 0
  const spotlightSelector = '.home-cover-card, .daily-recommendation-tile, .roon-album-card, .catalog-album-card, .catalog-artist-card, .favorite-entity-card, .playlist-card, .catalog-card, .inventory-tile, .music-card, .home-recent-row'
  const flushSpotlight = () => {
    spotFrame = 0
    if (!activeSpotCard) return
    const rect = activeSpotCard.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    activeSpotCard.style.setProperty('--spot-x', `${pendingSpotX - rect.left}px`)
    activeSpotCard.style.setProperty('--spot-y', `${pendingSpotY - rect.top}px`)
  }
  const onSpotlightMove = (event: PointerEvent) => {
    const uiStyle = motionRoot.dataset.uiStyle
    if (uiStyle !== 'suno' && uiStyle !== 'apple') return
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(spotlightSelector) : null
    if (!target) {
      if (activeSpotCard) {
        activeSpotCard.style.removeProperty('--spot-x')
        activeSpotCard.style.removeProperty('--spot-y')
        activeSpotCard = null
      }
      return
    }
    if (activeSpotCard && activeSpotCard !== target) {
      activeSpotCard.style.removeProperty('--spot-x')
      activeSpotCard.style.removeProperty('--spot-y')
    }
    activeSpotCard = target
    pendingSpotX = event.clientX
    pendingSpotY = event.clientY
    if (!spotFrame) spotFrame = requestAnimationFrame(flushSpotlight)
  }
  document.addEventListener('pointermove', onSpotlightMove, { passive: true })

  let currentUiStyle: 'classic' | 'apple' | 'suno' = 'classic'
  const syncNativeTitlebar = (theme: 'light' | 'dark', uiStyle: 'classic' | 'apple' | 'suno') => {
    const nativeTheme = uiStyle === 'suno' ? 'dark' : theme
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
      requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('appearance-changing')))
      syncNativeTitlebar(theme, style)
    },
  })
  const app = createApp(App).use(createPinia()).provide(appearanceKey, appearance)
  app.onUnmount(() => {
    document.removeEventListener('pointerdown', pointerMotion, true)
    document.removeEventListener('keydown', keyboardMotion, true)
    document.removeEventListener('visibilitychange', updateMotionVisibility)
    document.removeEventListener('pointermove', onSpotlightMove)
    if (spotFrame) cancelAnimationFrame(spotFrame)
  })
  app.mount('#app')
  requestAnimationFrame(() => logLibraryOperation('ui', 'startup.interface', 'complete', { elapsedMs: performance.now() }))
}

void mountPreparedApp().catch(() => {
  const message = document.querySelector('[data-startup-message]')
  if (message) message.textContent = '音乐库暂时无法打开，请退出后重试。'
})
