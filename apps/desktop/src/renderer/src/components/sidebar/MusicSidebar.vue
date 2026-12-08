<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  MOUSA_LOCAL_CHANNELS,
  type MousaLocalChannelId,
  type PlaylistSummary,
} from '@music-bridge/contracts'
import type { SidebarSource } from '../navigation.js'
import SidebarHeader from './SidebarHeader.vue'
import SidebarSettingsFooter from './SidebarSettingsFooter.vue'
import SidebarNavRow from './SidebarNavRow.vue'
import SidebarPlaylistRow from './SidebarPlaylistRow.vue'
import SidebarSearch from './SidebarSearch.vue'
import SidebarIcon from './SidebarIcon.vue'
import type { SidebarSearchSuggestion } from './sidebar-search-model.js'

type SidebarModuleId = 'local' | 'roon' | 'netease' | 'collection'

const props = defineProps<{
  expanded: boolean
  version?: string
  activeSource: SidebarSource
  searchQuery: string
  searchLabel?: string
  searchSuggestions?: readonly SidebarSearchSuggestion[]
  searchPending?: boolean
  searchMessage?: string
  playlists: readonly PlaylistSummary[]
  playlistState: 'loading' | 'ready' | 'error'
  sourceScrollTop: number
  settingsActive: boolean
  collectionView?: 'tapes' | 'music'
}>()

const emit = defineEmits<{
  toggle: []
  navigate: [source: SidebarSource]
  'navigate-collection': [view: 'tapes' | 'music']
  'update:searchQuery': [value: string]
  'clear-search': []
  'suggest-query': [query: string]
  'submit-query': [query: string]
  'select-suggestion': [item: SidebarSearchSuggestion]
  'retry-playlists': []
  'scroll-source': [scrollTop: number]
  settings: []
}>()

const asideRef = ref<HTMLElement | null>(null)
const sourceScroll = ref<HTMLElement | null>(null)
const liquidDrop = ref<HTMLElement | null>(null)
const flyoutRef = ref<HTMLElement | null>(null)

const collectionViews = [
  { id: 'tapes', label: '磁带收藏', subtitle: '内置 692 型号图鉴 · 已购磁带', icon: 'cassette' },
  { id: 'music', label: '实体音乐库', subtitle: 'CD / 黑胶 / 实体发行管理', icon: 'vinyl' },
] as const

const roonViews = [
  { type: 'roon-albums', label: '专辑', subtitle: 'Roon 全部专辑浏览', icon: 'vinyl' },
  { type: 'roon-artists', label: '艺术家', subtitle: '按表演者与创作者浏览', icon: 'people' },
  { type: 'roon-genres', label: '流派', subtitle: '按曲风分类探索', icon: 'collection' },
  { type: 'roon-favorites', label: 'Roon 收藏', subtitle: '你收藏的歌曲、专辑与艺人', icon: 'bookmark' },
] as const

// ── 丝滑悬停二级面板（Safe Triangle + 意图延迟 + 连续切换零卡顿）──
const openModule = ref<SidebarModuleId | null>(null)
const flyoutVisible = ref(false)
const flyoutTop = ref(120)
const flyoutLeft = ref(236)
const flyoutMaxHeight = ref(520)
const flyoutInstant = ref(false)
const hoveredTriggerEl = ref<HTMLElement | null>(null)

let openTimer: ReturnType<typeof setTimeout> | null = null
let closeTimer: ReturnType<typeof setTimeout> | null = null
let triangleTimer: ReturnType<typeof setTimeout> | null = null
let lastPointerX = 0
let lastPointerY = 0
let prevPointerX = 0
let prevPointerY = 0

function clearFlyoutTimers(): void {
  if (openTimer) { clearTimeout(openTimer); openTimer = null }
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  if (triangleTimer) { clearTimeout(triangleTimer); triangleTimer = null }
}

function estimateFlyoutHeight(mod: SidebarModuleId): number {
  if (mod === 'local') return 420
  if (mod === 'netease') return Math.min(460, Math.max(180, 74 + props.playlists.length * 44))
  if (mod === 'roon') return 256
  return 168
}

function positionFlyout(triggerEl: HTMLElement | null, mod: SidebarModuleId): void {
  if (typeof window === 'undefined') return
  const asideRect = asideRef.value?.getBoundingClientRect()
  const triggerRect = triggerEl?.getBoundingClientRect()
  const viewportH = window.innerHeight || 720
  const viewportW = window.innerWidth || 1280
  const estimatedH = Math.min(estimateFlyoutHeight(mod), viewportH - 32)
  const panelW = mod === 'local' ? 324 : mod === 'netease' ? 284 : 252

  const rawLeft = (asideRect?.right ?? triggerRect?.right ?? 224) + 10
  const clampedLeft = Math.max(12, Math.min(rawLeft, viewportW - panelW - 14))
  const anchorTop = (triggerRect?.top ?? 120) - 10
  const clampedTop = Math.max(16, Math.min(anchorTop, viewportH - estimatedH - 16))

  flyoutLeft.value = Math.round(clampedLeft)
  flyoutTop.value = Math.round(clampedTop)
  flyoutMaxHeight.value = Math.max(200, viewportH - 32)
}

function isMovingTowardFlyout(nextX: number, nextY: number): boolean {
  if (!openModule.value || !flyoutRef.value || typeof flyoutRef.value.getBoundingClientRect !== 'function') {
    return false
  }
  const dx = nextX - prevPointerX
  if (dx <= 1.5) return false
  const rect = flyoutRef.value.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0 || nextX >= rect.left) return false

  // 以“上一帧鼠标点 → 浮层左上角 / 左下角（各扩 18px 容差）”构成安全三角
  const ax = prevPointerX
  const ay = prevPointerY
  const bx = rect.left
  const by = rect.top - 18
  const cx = rect.left
  const cy = rect.bottom + 18

  const sign = (p1x: number, p1y: number, p2x: number, p2y: number, p3x: number, p3y: number) =>
    (p1x - p3x) * (p2y - p3y) - (p2x - p3x) * (p1y - p3y)

  const d1 = sign(nextX, nextY, ax, ay, bx, by)
  const d2 = sign(nextX, nextY, bx, by, cx, cy)
  const d3 = sign(nextX, nextY, cx, cy, ax, ay)
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

function activateFlyout(mod: SidebarModuleId, triggerEl: HTMLElement | null, immediateSwitch: boolean): void {
  clearFlyoutTimers()
  hoveredTriggerEl.value = triggerEl
  flyoutInstant.value = immediateSwitch
  positionFlyout(triggerEl, mod)
  openModule.value = mod
  flyoutVisible.value = true
  void nextTick(() => {
    // 面板首次挂载后按真实渲染高度做一次精细边界对齐，杜绝底部裁切
    if (flyoutRef.value && typeof flyoutRef.value.getBoundingClientRect === 'function' && typeof window !== 'undefined') {
      const actualH = flyoutRef.value.getBoundingClientRect().height
      const viewportH = window.innerHeight || 720
      if (actualH > 0 && flyoutTop.value + actualH > viewportH - 16) {
        flyoutTop.value = Math.max(16, Math.round(viewportH - actualH - 16))
      }
    }
  })
}

function asHtmlElement(value: EventTarget | null): HTMLElement | null {
  if (!value || typeof value !== 'object') return null
  if (typeof HTMLElement !== 'undefined') return value instanceof HTMLElement ? value : null
  return value as HTMLElement
}

function onModulePointerEnter(mod: SidebarModuleId, event: PointerEvent | MouseEvent): void {
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  const triggerEl = asHtmlElement(event.currentTarget)

  if (openModule.value === mod && flyoutVisible.value) {
    hoveredTriggerEl.value = triggerEl
    return
  }

  // 面板已打开且鼠标正在斜向奔赴右侧面板：启动安全三角短保活，避免误切
  if (openModule.value && flyoutVisible.value && isMovingTowardFlyout(event.clientX, event.clientY)) {
    if (triangleTimer) clearTimeout(triangleTimer)
    triangleTimer = setTimeout(() => {
      triangleTimer = null
      activateFlyout(mod, triggerEl, true)
    }, 180)
    return
  }

  // 已打开时垂直滑到相邻模块：0ms 瞬时丝滑切换（复用同一个玻璃面板）
  if (openModule.value && flyoutVisible.value) {
    activateFlyout(mod, triggerEl, true)
    return
  }

  // 首次移入：55ms 轻意图防抖，快速路过不闪烁
  if (openTimer) clearTimeout(openTimer)
  openTimer = setTimeout(() => {
    openTimer = null
    activateFlyout(mod, triggerEl, false)
  }, 55)
}

function onDirectRowPointerEnter(): void {
  // 移入无二级菜单的直达项（首页 / 录音）时，如果并非斜向奔赴面板，平滑收起二级面板
  if (!openModule.value) return
  if (isMovingTowardFlyout(lastPointerX, lastPointerY)) return
  scheduleCloseFlyout(110)
}

function scheduleCloseFlyout(delayMs = 175): void {
  if (openTimer) { clearTimeout(openTimer); openTimer = null }
  if (triangleTimer) { clearTimeout(triangleTimer); triangleTimer = null }
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = setTimeout(() => {
    closeTimer = null
    flyoutVisible.value = false
    openModule.value = null
    hoveredTriggerEl.value = null
  }, delayMs)
}

function closeFlyoutImmediate(): void {
  clearFlyoutTimers()
  flyoutVisible.value = false
  openModule.value = null
  hoveredTriggerEl.value = null
}

function onFlyoutPointerEnter(): void {
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  if (triangleTimer) { clearTimeout(triangleTimer); triangleTimer = null }
}

function onFlyoutPointerLeave(): void {
  scheduleCloseFlyout(175)
}

// ── 菜单栏透明水滴引擎（Suno 风格保留）──
let dropFrame = 0
let dropActive = false
let dropPressed = false
let dropLastTime = 0
let dropHoverRow: HTMLElement | null = null
let dropX = 0, dropY = 0, dropW = 0, dropH = 0
let dropVx = 0, dropVy = 0, dropVw = 0, dropVh = 0
let dropTx = 0, dropTy = 0, dropTw = 0, dropTh = 0
let dropMx = 50, dropMy = 30
let dropTMx = 50, dropTMy = 30

function liquidDropEnabled(): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false
  const root = document.documentElement
  const style = root?.dataset?.uiStyle
  if (style !== 'suno') return false
  if (root?.dataset?.motionInput === 'keyboard') return false
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false
  return true
}

function measureRowInNav(row: HTMLElement, nav: HTMLElement): { x: number; y: number; w: number; h: number } | null {
  if (typeof row.getBoundingClientRect !== 'function' || typeof nav.getBoundingClientRect !== 'function') return null
  const r = row.getBoundingClientRect()
  const n = nav.getBoundingClientRect()
  if (!Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) return null
  return {
    x: r.left - n.left + (nav.scrollLeft || 0),
    y: r.top - n.top + (nav.scrollTop || 0),
    w: r.width,
    h: r.height,
  }
}

function renderDropFrame(now: number): void {
  dropFrame = 0
  const el = liquidDrop.value
  if (!el) return
  const dt = dropLastTime > 0 ? Math.min(0.032, Math.max(0.004, (now - dropLastTime) / 1000)) : 0.016
  dropLastTime = now

  const stiffness = 360
  const damping = 27
  const step = (pos: number, vel: number, target: number): [number, number] => {
    const acc = (target - pos) * stiffness - vel * damping
    const nextVel = vel + acc * dt
    return [pos + nextVel * dt, nextVel]
  }
  ;[dropX, dropVx] = step(dropX, dropVx, dropTx)
  ;[dropY, dropVy] = step(dropY, dropVy, dropTy)
  ;[dropW, dropVw] = step(dropW, dropVw, dropTw)
  ;[dropH, dropVh] = step(dropH, dropVh, dropTh)

  const lerp = Math.min(1, dt * 18)
  dropMx += (dropTMx - dropMx) * lerp
  dropMy += (dropTMy - dropMy) * lerp

  const speedY = Math.min(1600, Math.abs(dropVy))
  const stretchY = 1 + Math.min(0.14, speedY * 0.00011)
  const squashX = 1 - Math.min(0.05, speedY * 0.00004)
  const pressX = dropPressed ? 0.975 : 1
  const pressY = dropPressed ? 0.92 : 1

  el.style.width = `${dropW.toFixed(1)}px`
  el.style.height = `${dropH.toFixed(1)}px`
  el.style.transform = `translate3d(${dropX.toFixed(1)}px, ${dropY.toFixed(1)}px, 0) scale(${(squashX * pressX).toFixed(4)}, ${(stretchY * pressY).toFixed(4)})`
  el.style.setProperty('--drop-mx', `${dropMx.toFixed(1)}%`)
  el.style.setProperty('--drop-my', `${dropMy.toFixed(1)}%`)

  const settled =
    Math.abs(dropX - dropTx) < 0.15 &&
    Math.abs(dropY - dropTy) < 0.15 &&
    Math.abs(dropW - dropTw) < 0.15 &&
    Math.abs(dropH - dropTh) < 0.15 &&
    Math.abs(dropVx) < 0.8 &&
    Math.abs(dropVy) < 0.8 &&
    Math.abs(dropMx - dropTMx) < 0.25 &&
    Math.abs(dropMy - dropTMy) < 0.25

  if (!settled && dropActive && typeof requestAnimationFrame === 'function') {
    dropFrame = requestAnimationFrame(renderDropFrame)
  } else {
    dropLastTime = 0
  }
}

function scheduleDropFrame(): void {
  if (!dropFrame && typeof requestAnimationFrame === 'function') {
    dropLastTime = typeof performance !== 'undefined' ? performance.now() : 0
    dropFrame = requestAnimationFrame(renderDropFrame)
  }
}

function onNavPointerMove(event: PointerEvent): void {
  prevPointerX = lastPointerX
  prevPointerY = lastPointerY
  lastPointerX = event.clientX
  lastPointerY = event.clientY

  const nav = sourceScroll.value
  const el = liquidDrop.value
  if (!nav || !el || !el.dataset || !liquidDropEnabled()) {
    if (dropActive && el?.dataset) {
      dropActive = false
      el.dataset.active = 'false'
    }
    return
  }
  const target = typeof Element !== 'undefined' && event.target instanceof Element
    ? event.target.closest<HTMLElement>('.sidebar-nav-row, .sidebar-module-trigger')
    : null
  if (!target || !nav.contains(target)) {
    stopLiquidDrop()
    return
  }
  const box = measureRowInNav(target, nav)
  if (!box) return
  const r = target.getBoundingClientRect()
  dropTMx = Math.min(94, Math.max(6, ((event.clientX - r.left) / Math.max(1, r.width)) * 100))
  dropTMy = Math.min(88, Math.max(12, ((event.clientY - r.top) / Math.max(1, r.height)) * 100))
  dropTx = box.x
  dropTy = box.y
  dropTw = box.w
  dropTh = box.h

  if (!dropActive) {
    dropX = box.x
    dropY = box.y
    dropW = box.w
    dropH = box.h
    dropVx = dropVy = dropVw = dropVh = 0
    dropMx = dropTMx
    dropMy = dropTMy
    dropActive = true
    el.dataset.active = 'true'
  }
  dropHoverRow = target
  scheduleDropFrame()
}

function onNavPointerDown(): void {
  const el = liquidDrop.value
  if (!el?.dataset || !dropActive) return
  dropPressed = true
  el.dataset.pressed = 'true'
  scheduleDropFrame()
}

function onNavPointerUp(): void {
  const el = liquidDrop.value
  if (!el?.dataset || !dropPressed) return
  dropPressed = false
  el.dataset.pressed = 'false'
  scheduleDropFrame()
}

function stopLiquidDrop(): void {
  const el = liquidDrop.value
  dropHoverRow = null
  dropPressed = false
  if (dropFrame && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(dropFrame)
    dropFrame = 0
  }
  if (el?.dataset) {
    dropActive = false
    el.dataset.active = 'false'
    el.dataset.pressed = 'false'
  }
}

function onNavPointerLeave(): void {
  stopLiquidDrop()
  scheduleCloseFlyout(180)
}

function onNavScroll(event: Event): void {
  const nav = event.target as HTMLElement
  emit('scroll-source', nav.scrollTop)
  if (openModule.value && hoveredTriggerEl.value) {
    positionFlyout(hoveredTriggerEl.value, openModule.value)
  }
  if (dropActive && dropHoverRow && nav.contains(dropHoverRow)) {
    const box = measureRowInNav(dropHoverRow, nav)
    if (box) {
      dropTx = box.x
      dropTy = box.y
      dropTw = box.w
      dropTh = box.h
      scheduleDropFrame()
    }
  }
}

// ── 激活状态与子页角标计算 ──
function isSourceSelected(type: SidebarSource['type']): boolean {
  if (type === 'roon-albums') {
    return props.activeSource.type === 'roon-albums' || props.activeSource.type === 'roon-album'
  }
  if (type === 'roon-artists') {
    return props.activeSource.type === 'roon-artists' || props.activeSource.type === 'roon-artist'
  }
  if (type === 'roon-genres') {
    return props.activeSource.type === 'roon-genres' || props.activeSource.type === 'roon-genre'
  }
  return props.activeSource.type === type
}

const activeModule = computed<SidebarModuleId | null>(() => {
  if (props.settingsActive) return null
  const t = props.activeSource.type
  if (
    t === 'local-library'
    || t === 'personal-playlists'
    || t === 'mousa-daily35'
    || t === 'mousa-hearts'
    || t === 'mousa-local-channel'
    || t === 'coverdrop'
  ) return 'local'
  if (
    t === 'roon-albums' || t === 'roon-album'
    || t === 'roon-artists' || t === 'roon-artist'
    || t === 'roon-genres' || t === 'roon-genre'
    || t === 'roon-favorites'
    || t === 'roon-playlists' || t === 'roon-playlist'
  ) return 'roon'
  if (t === 'playlist' || t === 'playlists' || t === 'liked') return 'netease'
  if (t === 'collection') return 'collection'
  return null
})

const localSubBadge = computed<string | null>(() => {
  if (activeModule.value !== 'local') return null
  const s = props.activeSource
  if (s.type === 'mousa-daily35') return '今日私藏'
  if (s.type === 'mousa-hearts') return '红心歌单'
  if (s.type === 'personal-playlists') return '个人歌单'
  if (s.type === 'mousa-local-channel') {
    return MOUSA_LOCAL_CHANNELS.find(c => c.id === s.channelId)?.shortTitle ?? '推荐'
  }
  return '曲库'
})

const roonSubBadge = computed<string | null>(() => {
  if (activeModule.value !== 'roon') return null
  const t = props.activeSource.type
  if (t === 'roon-albums' || t === 'roon-album') return '专辑'
  if (t === 'roon-artists' || t === 'roon-artist') return '艺术家'
  if (t === 'roon-genres' || t === 'roon-genre') return '流派'
  if (t === 'roon-favorites') return '收藏'
  return '歌单'
})

const neteaseSubBadge = computed<string | null>(() => {
  if (activeModule.value !== 'netease') return null
  if (props.activeSource.type === 'playlist') {
    const found = props.playlists.find(p => p.id === (props.activeSource as { type: 'playlist'; playlistId: string }).playlistId)
    return found?.name ? found.name.slice(0, 6) : '歌单'
  }
  return '歌单'
})

const collectionSubBadge = computed<string | null>(() => {
  if (activeModule.value !== 'collection') return null
  return (props.collectionView ?? 'tapes') === 'music' ? '实体库' : '磁带'
})

function isLocalChannelSelected(channelId: MousaLocalChannelId): boolean {
  return props.activeSource.type === 'mousa-local-channel' && props.activeSource.channelId === channelId
}

// ── 导航与点击行为 ──
function selectSource(source: SidebarSource): void {
  closeFlyoutImmediate()
  emit('navigate', source)
}

function selectCollectionView(view: 'tapes' | 'music'): void {
  closeFlyoutImmediate()
  emit('navigate-collection', view)
}

function onPrimaryModuleClick(mod: SidebarModuleId, event?: MouseEvent): void {
  const triggerEl = asHtmlElement(event?.currentTarget ?? null)
  if (mod === 'local') {
    selectSource({ type: 'local-library' })
    return
  }
  if (mod === 'roon') {
    selectSource({ type: 'roon-albums' })
    return
  }
  if (mod === 'collection') {
    selectSource({ type: 'collection' })
    return
  }
  // 网易云音乐：若已有歌单则直接展开/保持二级面板（或进入首个歌单）
  if (openModule.value === 'netease' && flyoutVisible.value) {
    if (props.playlists.length > 0) {
      selectSource({ type: 'playlist', playlistId: props.playlists[0]!.id })
    } else {
      closeFlyoutImmediate()
    }
  } else {
    activateFlyout('netease', triggerEl, false)
  }
}

function requestExpand(): void {
  if (!props.expanded) emit('toggle')
}

function restoreSourceScroll(): void {
  void nextTick(() => {
    if (sourceScroll.value) sourceScroll.value.scrollTop = props.sourceScrollTop
  })
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.metaKey && event.key === '\\') {
    event.preventDefault()
    emit('toggle')
    return
  }
  if (event.key === 'Escape' && openModule.value) {
    event.preventDefault()
    closeFlyoutImmediate()
  }
}

function onOutsidePointerDown(event: PointerEvent | MouseEvent): void {
  if (!openModule.value) return
  const target = event.target as Node | null
  if (!target) return
  if (asideRef.value?.contains(target) || flyoutRef.value?.contains(target)) return
  closeFlyoutImmediate()
}

function onWindowResize(): void {
  if (openModule.value) closeFlyoutImmediate()
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
  window.addEventListener('resize', onWindowResize)
  document.addEventListener('pointerdown', onOutsidePointerDown)
  restoreSourceScroll()
})

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  window.removeEventListener('resize', onWindowResize)
  document.removeEventListener('pointerdown', onOutsidePointerDown)
  clearFlyoutTimers()
  stopLiquidDrop()
})

watch(() => props.activeSource, restoreSourceScroll)
watch(() => props.expanded, () => {
  stopLiquidDrop()
  closeFlyoutImmediate()
  restoreSourceScroll()
})
</script>

<template>
  <aside ref="asideRef" class="music-sidebar" :class="{ 'is-collapsed': !expanded }" data-component="MusicSidebar">
    <SidebarHeader :expanded="expanded" :version="version" @toggle="emit('toggle')" />
    <SidebarSearch
      :model-value="searchQuery"
      :label="searchLabel"
      :expanded="expanded"
      :suggestions="searchSuggestions"
      :pending="searchPending"
      :message="searchMessage"
      @update:model-value="emit('update:searchQuery', $event)"
      @clear-search="emit('clear-search')"
      @suggest-query="emit('suggest-query', $event)"
      @submit-query="emit('submit-query', $event)"
      @select-suggestion="emit('select-suggestion', $event)"
      @expand="requestExpand"
    />

    <nav
      ref="sourceScroll"
      class="sidebar-source-scroll"
      aria-label="音乐来源"
      @scroll="onNavScroll"
      @pointermove="onNavPointerMove"
      @pointerdown="onNavPointerDown"
      @pointerup="onNavPointerUp"
      @pointercancel="onNavPointerUp"
      @pointerleave="onNavPointerLeave"
    >
      <span ref="liquidDrop" class="sidebar-liquid-drop" data-active="false" aria-hidden="true">
        <i class="sidebar-liquid-drop-specular"></i>
        <i class="sidebar-liquid-drop-caustic"></i>
      </span>

      <!-- 顶层直达：首页（与搜索共同位于模块分组之外） -->
      <div class="sidebar-direct-zone" @pointerenter="onDirectRowPointerEnter">
        <SidebarNavRow
          source="home"
          label="首页"
          icon="home"
          :expanded="expanded"
          :selected="!settingsActive && isSourceSelected('home')"
          @select="selectSource({ type: 'home' })"
        />
      </div>

      <div class="sidebar-module-divider" role="separator" aria-hidden="true"></div>

      <!-- 五大业务模块（悬停丝滑弹出右侧二级面板，无需点击） -->
      <div class="sidebar-primary-navigation sidebar-module-list" role="menubar" aria-orientation="vertical" aria-label="功能模块">
        <!-- 模块 1：本地音乐（含本地曲库 + 个人歌单 + 今日私藏/红心 + 7 大纯本地分类推荐） -->
        <button
          type="button"
          class="sidebar-nav-row sidebar-module-trigger"
          :class="{ selected: activeModule === 'local', 'is-flyout-open': openModule === 'local' }"
          data-sidebar-module="local"
          data-sidebar-source="local-library"
          aria-label="本地音乐"
          aria-haspopup="menu"
          :aria-expanded="openModule === 'local'"
          :aria-current="activeModule === 'local' ? 'page' : undefined"
          :title="expanded ? undefined : '本地音乐'"
          @pointerenter="onModulePointerEnter('local', $event)"
          @focus="onModulePointerEnter('local', $event as unknown as PointerEvent)"
          @click="onPrimaryModuleClick('local', $event)"
        >
          <SidebarIcon name="hdd" />
          <span v-if="expanded" class="sidebar-row-label">本地音乐</span>
          <span v-if="expanded && localSubBadge" class="sidebar-module-subpill">{{ localSubBadge }}</span>
          <SidebarIcon v-if="expanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
        </button>

        <!-- 模块 2：Roon 曲库 -->
        <button
          type="button"
          class="sidebar-nav-row sidebar-module-trigger"
          :class="{ selected: activeModule === 'roon', 'is-flyout-open': openModule === 'roon' }"
          data-sidebar-module="roon"
          data-sidebar-source="roon-albums"
          aria-label="Roon 曲库"
          aria-haspopup="menu"
          :aria-expanded="openModule === 'roon'"
          :aria-current="activeModule === 'roon' ? 'page' : undefined"
          :title="expanded ? undefined : 'Roon 曲库'"
          @pointerenter="onModulePointerEnter('roon', $event)"
          @focus="onModulePointerEnter('roon', $event as unknown as PointerEvent)"
          @click="onPrimaryModuleClick('roon', $event)"
        >
          <SidebarIcon name="vinyl" />
          <span v-if="expanded" class="sidebar-row-label">Roon 曲库</span>
          <span v-if="expanded && roonSubBadge" class="sidebar-module-subpill">{{ roonSubBadge }}</span>
          <SidebarIcon v-if="expanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
        </button>

        <!-- 模块 3：网易云音乐 -->
        <button
          type="button"
          class="sidebar-nav-row sidebar-module-trigger"
          :class="{ selected: activeModule === 'netease', 'is-flyout-open': openModule === 'netease' }"
          data-sidebar-module="netease"
          data-sidebar-source="playlists"
          :data-sidebar-playlist-state="playlistState"
          aria-label="网易云音乐"
          aria-haspopup="menu"
          :aria-expanded="openModule === 'netease'"
          :aria-current="activeModule === 'netease' ? 'page' : undefined"
          :title="expanded ? undefined : '网易云音乐'"
          @pointerenter="onModulePointerEnter('netease', $event)"
          @focus="onModulePointerEnter('netease', $event as unknown as PointerEvent)"
          @click="onPrimaryModuleClick('netease', $event)"
        >
          <SidebarIcon name="cloud" />
          <span v-if="expanded" class="sidebar-row-label">网易云音乐</span>
          <span v-if="expanded && neteaseSubBadge" class="sidebar-module-subpill">{{ neteaseSubBadge }}</span>
          <span v-else-if="expanded && playlists.length > 0" class="sidebar-module-count">{{ playlists.length }}</span>
          <SidebarIcon v-if="expanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
        </button>

        <!-- 模块 4：实物收藏 -->
        <button
          type="button"
          class="sidebar-nav-row sidebar-module-trigger sidebar-collection-toggle"
          :class="{ selected: activeModule === 'collection', 'is-flyout-open': openModule === 'collection' }"
          data-sidebar-module="collection"
          data-sidebar-source="collection"
          aria-label="实物收藏"
          aria-haspopup="menu"
          :aria-expanded="openModule === 'collection'"
          :aria-current="activeModule === 'collection' ? 'page' : undefined"
          :title="expanded ? undefined : '实物收藏'"
          @pointerenter="onModulePointerEnter('collection', $event)"
          @focus="onModulePointerEnter('collection', $event as unknown as PointerEvent)"
          @click="onPrimaryModuleClick('collection', $event)"
        >
          <SidebarIcon name="cassette" />
          <span v-if="expanded" class="sidebar-row-label">实物收藏</span>
          <span v-if="expanded && collectionSubBadge" class="sidebar-module-subpill">{{ collectionSubBadge }}</span>
          <SidebarIcon v-if="expanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
        </button>

        <!-- 模块 5：录音工作台（直达，无二级） -->
        <div @pointerenter="onDirectRowPointerEnter">
          <SidebarNavRow
            source="recording"
            label="录音"
            icon="record"
            :expanded="expanded"
            :selected="!settingsActive && isSourceSelected('recording')"
            @select="selectSource({ type: 'recording' })"
          />
        </div>
      </div>
    </nav>

    <SidebarSettingsFooter :expanded="expanded" :active="settingsActive" @open="emit('settings')" />

    <!-- 单一复用玻璃二级悬浮面板：平滑滑动、斜向安全三角防误关、支持三套主题 -->
    <Teleport to="body">
      <div
        v-if="openModule"
        ref="flyoutRef"
        class="sidebar-flyout"
        :class="{
          'is-visible': flyoutVisible,
          'is-instant': flyoutInstant,
          [`is-module-${openModule}`]: true,
        }"
        :data-flyout-module="openModule"
        role="menu"
        :aria-label="
          openModule === 'local' ? '本地音乐二级菜单'
            : openModule === 'roon' ? 'Roon 曲库二级菜单'
              : openModule === 'netease' ? '网易云音乐歌单'
                : '实物收藏二级菜单'
        "
        :style="{
          top: `${flyoutTop}px`,
          left: `${flyoutLeft}px`,
          maxHeight: `${flyoutMaxHeight}px`,
        }"
        @pointerenter="onFlyoutPointerEnter"
        @pointerleave="onFlyoutPointerLeave"
      >
        <!-- 二级面板 1：本地音乐 -->
        <div v-if="openModule === 'local'" class="sidebar-flyout-body">
          <div class="sidebar-flyout-section">
            <p class="sidebar-flyout-kicker">曲库与歌单</p>
            <div class="sidebar-flyout-dual">
              <button
                type="button"
                class="sidebar-flyout-tile"
                :class="{ selected: isSourceSelected('local-library') }"
                data-flyout-source="local-library"
                role="menuitem"
                @click="selectSource({ type: 'local-library' })"
              >
                <SidebarIcon name="folder" :size="15" />
                <span>全部本地曲库</span>
              </button>
              <button
                type="button"
                class="sidebar-flyout-tile"
                :class="{ selected: isSourceSelected('personal-playlists') }"
                data-flyout-source="personal-playlists"
                role="menuitem"
                @click="selectSource({ type: 'personal-playlists' })"
              >
                <SidebarIcon name="music-list" :size="15" />
                <span>个人歌单</span>
              </button>
            </div>
          </div>

          <div class="sidebar-flyout-divider"></div>

          <div class="sidebar-flyout-section">
            <p class="sidebar-flyout-kicker">私人精选</p>
            <div class="sidebar-flyout-dual">
              <button
                type="button"
                class="sidebar-flyout-feature is-daily35"
                :class="{ selected: isSourceSelected('mousa-daily35') }"
                data-flyout-source="mousa-daily35"
                role="menuitem"
                @click="selectSource({ type: 'mousa-daily35' })"
              >
                <SidebarIcon name="sparkles" :size="15" />
                <span class="sidebar-flyout-feature-copy">
                  <strong>今日私藏</strong>
                  <small>每日 35 首</small>
                </span>
              </button>
              <button
                type="button"
                class="sidebar-flyout-feature is-hearts"
                :class="{ selected: isSourceSelected('mousa-hearts') }"
                data-flyout-source="mousa-hearts"
                role="menuitem"
                @click="selectSource({ type: 'mousa-hearts' })"
              >
                <SidebarIcon name="heart" :size="15" />
                <span class="sidebar-flyout-feature-copy">
                  <strong>红心歌单</strong>
                  <small>全源聚合红心</small>
                </span>
              </button>
            </div>
          </div>

          <div class="sidebar-flyout-divider"></div>

          <div class="sidebar-flyout-section">
            <div class="sidebar-flyout-kicker-row">
              <p class="sidebar-flyout-kicker">分类推荐歌单</p>
              <span class="sidebar-flyout-hint">纯本地无损</span>
            </div>
            <div class="sidebar-flyout-channel-grid">
              <button
                v-for="ch in MOUSA_LOCAL_CHANNELS"
                :key="ch.id"
                type="button"
                class="sidebar-flyout-channel"
                :class="{ selected: isLocalChannelSelected(ch.id) }"
                :data-flyout-channel="ch.id"
                role="menuitem"
                @click="selectSource({ type: 'mousa-local-channel', channelId: ch.id })"
              >
                <span class="sidebar-flyout-channel-dot" :style="{ background: ch.accent }" aria-hidden="true"></span>
                <span class="sidebar-flyout-channel-name">{{ ch.title }}</span>
              </button>
            </div>
          </div>
        </div>

        <!-- 二级面板 2：Roon 曲库 -->
        <div v-else-if="openModule === 'roon'" class="sidebar-flyout-body">
          <p class="sidebar-flyout-kicker">Roon 曲库</p>
          <div class="sidebar-flyout-list">
            <button
              v-for="item in roonViews"
              :key="item.type"
              type="button"
              class="sidebar-flyout-item"
              :class="{ selected: isSourceSelected(item.type) }"
              :data-flyout-source="item.type"
              role="menuitem"
              @click="selectSource({ type: item.type })"
            >
              <SidebarIcon :name="item.icon" :size="15" />
              <span class="sidebar-flyout-item-copy">
                <strong>{{ item.label }}</strong>
                <small>{{ item.subtitle }}</small>
              </span>
            </button>
          </div>
        </div>

        <!-- 二级面板 3：网易云音乐 -->
        <div v-else-if="openModule === 'netease'" class="sidebar-flyout-body sidebar-flyout-netease" :data-sidebar-playlist-state="playlistState">
          <div class="sidebar-flyout-kicker-row">
            <p class="sidebar-flyout-kicker">网易云歌单</p>
            <span v-if="playlists.length" class="sidebar-flyout-hint">{{ playlists.length }} 个歌单</span>
          </div>
          <div v-if="playlistState === 'loading'" class="sidebar-flyout-playlists-scroll" aria-busy="true">
            <span v-for="idx in 4" :key="idx" class="sidebar-playlist-skeleton"><i></i><b></b></span>
          </div>
          <div v-else-if="playlistState === 'error'" class="sidebar-flyout-empty" role="status">
            <span>网易云歌单暂时无法加载</span>
            <button type="button" class="sidebar-retry-button" @click="emit('retry-playlists')">重试</button>
          </div>
          <div v-else-if="playlists.length" class="sidebar-flyout-playlists-scroll">
            <SidebarPlaylistRow
              v-for="playlist in playlists"
              :key="playlist.id"
              :playlist="playlist"
              :expanded="true"
              :selected="activeSource.type === 'playlist' && activeSource.playlistId === playlist.id"
              @select="selectSource({ type: 'playlist', playlistId: playlist.id })"
            />
          </div>
          <p v-else class="sidebar-flyout-empty">暂无网易云歌单</p>
        </div>

        <!-- 二级面板 4：实物收藏 -->
        <div v-else-if="openModule === 'collection'" class="sidebar-flyout-body">
          <p class="sidebar-flyout-kicker">实物收藏与图鉴</p>
          <div class="sidebar-flyout-list">
            <button
              v-for="view in collectionViews"
              :key="view.id"
              type="button"
              class="sidebar-flyout-item sidebar-collection-child"
              :class="{ selected: isSourceSelected('collection') && (collectionView ?? 'tapes') === view.id }"
              :data-collection-view="view.id"
              :aria-label="view.label"
              :aria-current="isSourceSelected('collection') && (collectionView ?? 'tapes') === view.id ? 'page' : undefined"
              role="menuitem"
              @click="selectCollectionView(view.id)"
            >
              <SidebarIcon :name="view.icon" :size="15" />
              <span class="sidebar-flyout-item-copy">
                <strong>{{ view.label }}</strong>
                <small>{{ view.subtitle }}</small>
              </span>
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </aside>
</template>

<style scoped>
.sidebar-direct-zone {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sidebar-module-divider {
  height: 1px;
  margin: 8px 10px 8px;
  background: currentColor;
  opacity: 0.10;
}

.sidebar-module-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.sidebar-module-trigger {
  position: relative;
}

.sidebar-module-subpill {
  margin-left: auto;
  max-width: 66px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  background: rgba(128, 128, 128, 0.16);
  opacity: 0.85;
}

.sidebar-module-count {
  margin-left: auto;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  opacity: 0.45;
}

.sidebar-module-arrow {
  margin-left: 4px;
  opacity: 0.36;
  transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1), opacity 150ms ease;
}

.sidebar-module-trigger:not(:has(.sidebar-module-subpill)):not(:has(.sidebar-module-count)) .sidebar-module-arrow {
  margin-left: auto;
}

.sidebar-module-trigger:hover .sidebar-module-arrow,
.sidebar-module-trigger.is-flyout-open .sidebar-module-arrow {
  opacity: 0.88;
  transform: translateX(2px);
}
</style>
