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

const collectionViews = [
  { id: 'tapes', label: '磁带收藏', badge: '692 图鉴', icon: 'cassette' },
  { id: 'music', label: '实体音乐库', badge: 'CD·黑胶', icon: 'vinyl' },
] as const

const roonViews = [
  { type: 'roon-albums', label: '专辑', icon: 'vinyl' },
  { type: 'roon-artists', label: '艺术家', icon: 'people' },
  { type: 'roon-genres', label: '流派', icon: 'collection' },
  { type: 'roon-favorites', label: 'Roon 收藏', icon: 'bookmark' },
] as const

// ── 侧栏内嵌悬停展开手风琴（单展开互斥 + 防位移误触锁 + 收窄悬停临时展开）──
const hoveredModule = ref<SidebarModuleId | null>(null)
const hoverPeekExpanded = ref(false)
const effectiveExpanded = computed(() => props.expanded || hoverPeekExpanded.value)

let openTimer: ReturnType<typeof setTimeout> | null = null
let closeTimer: ReturnType<typeof setTimeout> | null = null
let peekTimer: ReturnType<typeof setTimeout> | null = null
let switchLockUntil = 0
let lockPointerX = 0
let lockPointerY = 0
let pointerX = 0
let pointerY = 0

function clearHoverTimers(): void {
  if (openTimer) { clearTimeout(openTimer); openTimer = null }
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  if (peekTimer) { clearTimeout(peekTimer); peekTimer = null }
}

function isModuleOpen(mod: SidebarModuleId): boolean {
  return effectiveExpanded.value && hoveredModule.value === mod
}

function commitOpenModule(mod: SidebarModuleId): void {
  if (openTimer) { clearTimeout(openTimer); openTimer = null }
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  const switching = hoveredModule.value !== null && hoveredModule.value !== mod
  if (!props.expanded) hoverPeekExpanded.value = true
  hoveredModule.value = mod
  if (switching) {
    // 上方模块收起会让下方菜单项上移，锁住 260ms 防静止鼠标二次误触发
    switchLockUntil = Date.now() + 260
    lockPointerX = pointerX
    lockPointerY = pointerY
  }
}

function onAsidePointerEnter(): void {
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  if (!props.expanded && !hoverPeekExpanded.value) {
    if (peekTimer) clearTimeout(peekTimer)
    peekTimer = setTimeout(() => {
      peekTimer = null
      if (!props.expanded) hoverPeekExpanded.value = true
    }, 80)
  }
}

function onAsidePointerMove(event: PointerEvent): void {
  pointerX = event.clientX
  pointerY = event.clientY
}

function onAsidePointerLeave(): void {
  stopLiquidDrop()
  if (openTimer) { clearTimeout(openTimer); openTimer = null }
  if (peekTimer) { clearTimeout(peekTimer); peekTimer = null }
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = setTimeout(() => {
    closeTimer = null
    hoveredModule.value = null
    hoverPeekExpanded.value = false
  }, 210)
}

function onModuleGroupEnter(mod: SidebarModuleId, event?: PointerEvent | MouseEvent): void {
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null }
  if (event && typeof event.clientX === 'number' && typeof event.clientY === 'number') {
    pointerX = event.clientX
    pointerY = event.clientY
  }
  if (hoveredModule.value === mod) {
    if (!props.expanded) hoverPeekExpanded.value = true
    return
  }

  // 防 DOM 收起位移导致的“伪悬停”：若动画未结束且鼠标几乎未主动移动，则忽略本次进入
  if (Date.now() < switchLockUntil) {
    const moved = Math.hypot(pointerX - lockPointerX, pointerY - lockPointerY)
    if (moved < 14) return
  }

  if (openTimer) clearTimeout(openTimer)
  const delayMs = hoveredModule.value === null ? 85 : 105
  openTimer = setTimeout(() => {
    openTimer = null
    commitOpenModule(mod)
  }, delayMs)
}

function onModuleFocus(mod: SidebarModuleId): void {
  commitOpenModule(mod)
}

function onDirectRowEnter(): void {
  if (openTimer) { clearTimeout(openTimer); openTimer = null }
  if (!hoveredModule.value) return
  if (Date.now() < switchLockUntil) {
    const moved = Math.hypot(pointerX - lockPointerX, pointerY - lockPointerY)
    if (moved < 14) return
  }
  if (closeTimer) clearTimeout(closeTimer)
  closeTimer = setTimeout(() => {
    closeTimer = null
    hoveredModule.value = null
  }, 130)
}

function retractHoverImmediate(): void {
  clearHoverTimers()
  hoveredModule.value = null
  hoverPeekExpanded.value = false
  switchLockUntil = 0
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
  pointerX = event.clientX
  pointerY = event.clientY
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

function onNavScroll(event: Event): void {
  const nav = event.target as HTMLElement
  emit('scroll-source', nav.scrollTop)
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

// ── 激活状态与右侧子页小角标 ──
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
    t === 'local-hub'
    || t === 'local-library'
    || t === 'library-governance'
    || t === 'personal-playlists'
    || t === 'mousa-daily35'
    || t === 'mousa-hearts'
    || t === 'mousa-local-channel'
    || t === 'coverdrop'
  ) return 'local'
  if (
    t === 'roon-hub'
    || t === 'roon-albums' || t === 'roon-album'
    || t === 'roon-artists' || t === 'roon-artist'
    || t === 'roon-genres' || t === 'roon-genre'
    || t === 'roon-favorites'
    || t === 'roon-playlists' || t === 'roon-playlist'
  ) return 'roon'
  if (t === 'netease-hub' || t === 'playlist' || t === 'playlists' || t === 'liked') return 'netease'
  if (t === 'collection') return 'collection'
  return null
})

const localSubBadge = computed<string | null>(() => {
  if (activeModule.value !== 'local') return null
  const s = props.activeSource
  if (s.type === 'local-hub') return null
  if (s.type === 'mousa-daily35') return '今日私藏'
  if (s.type === 'mousa-hearts') return '红心歌单'
  if (s.type === 'personal-playlists') return '个人歌单'
  if (s.type === 'library-governance') return '曲库治理'
  if (s.type === 'mousa-local-channel') {
    return MOUSA_LOCAL_CHANNELS.find(c => c.id === s.channelId)?.shortTitle ?? '推荐'
  }
  return '曲库'
})

const roonSubBadge = computed<string | null>(() => {
  if (activeModule.value !== 'roon') return null
  const t = props.activeSource.type
  if (t === 'roon-hub') return null
  if (t === 'roon-albums' || t === 'roon-album') return '专辑'
  if (t === 'roon-artists' || t === 'roon-artist') return '艺术家'
  if (t === 'roon-genres' || t === 'roon-genre') return '流派'
  if (t === 'roon-favorites') return '收藏'
  return '歌单'
})

const neteaseSubBadge = computed<string | null>(() => {
  if (activeModule.value !== 'netease') return null
  if (props.activeSource.type === 'netease-hub') return null
  if (props.activeSource.type === 'liked') return '喜欢'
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
  retractHoverImmediate()
  emit('navigate', source)
}

function selectCollectionView(view: 'tapes' | 'music'): void {
  retractHoverImmediate()
  emit('navigate-collection', view)
}

function onPrimaryModuleClick(mod: SidebarModuleId): void {
  if (mod === 'local') {
    selectSource({ type: 'local-hub' })
    return
  }
  if (mod === 'roon') {
    selectSource({ type: 'roon-hub' })
    return
  }
  if (mod === 'netease') {
    selectSource({ type: 'netease-hub' })
    return
  }
  selectSource({ type: 'collection' })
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
  if (event.key === 'Escape' && (hoveredModule.value || hoverPeekExpanded.value)) {
    event.preventDefault()
    retractHoverImmediate()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
  restoreSourceScroll()
})

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  clearHoverTimers()
  stopLiquidDrop()
})

watch(() => props.activeSource, restoreSourceScroll)
watch(() => props.expanded, () => {
  stopLiquidDrop()
  retractHoverImmediate()
  restoreSourceScroll()
})
</script>

<template>
  <aside
    ref="asideRef"
    class="music-sidebar"
    :class="{
      'is-collapsed': !effectiveExpanded,
      'is-hover-peek': !expanded && hoverPeekExpanded,
    }"
    data-component="MusicSidebar"
    @pointerenter="onAsidePointerEnter"
    @pointermove="onAsidePointerMove"
    @pointerleave="onAsidePointerLeave"
  >
    <SidebarHeader :expanded="effectiveExpanded" :version="version" @toggle="emit('toggle')" />
    <SidebarSearch
      :model-value="searchQuery"
      :label="searchLabel"
      :expanded="effectiveExpanded"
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
    >
      <span ref="liquidDrop" class="sidebar-liquid-drop" data-active="false" aria-hidden="true">
        <i class="sidebar-liquid-drop-specular"></i>
        <i class="sidebar-liquid-drop-caustic"></i>
      </span>

      <!-- 顶层直达：首页 -->
      <div class="sidebar-direct-zone" @pointerenter="onDirectRowEnter">
        <SidebarNavRow
          source="home"
          label="首页"
          icon="home"
          :expanded="effectiveExpanded"
          :selected="!settingsActive && isSourceSelected('home')"
          @select="selectSource({ type: 'home' })"
        />
      </div>

      <div class="sidebar-module-divider" role="separator" aria-hidden="true"></div>

      <!-- 五大业务模块：侧栏内嵌悬停丝滑展开，移出自动缩回 -->
      <div class="sidebar-primary-navigation sidebar-module-list" aria-label="功能模块">
        <!-- 模块 1：本地音乐 -->
        <div
          class="sidebar-module-group"
          :class="{ 'is-open': isModuleOpen('local') }"
          data-sidebar-group="local"
          @pointerenter="onModuleGroupEnter('local', $event)"
        >
          <button
            type="button"
            class="sidebar-nav-row sidebar-module-trigger"
            :class="{ selected: activeModule === 'local', 'is-accordion-open': isModuleOpen('local') }"
            data-sidebar-module="local"
            data-sidebar-source="local-hub"
            aria-label="本地音乐"
            :aria-expanded="isModuleOpen('local')"
            aria-controls="sidebar-submenu-local"
            :aria-current="activeModule === 'local' ? 'page' : undefined"
            :title="effectiveExpanded ? undefined : '本地音乐'"
            @focus="onModuleFocus('local')"
            @click="onPrimaryModuleClick('local')"
          >
            <SidebarIcon name="hdd" />
            <span v-if="effectiveExpanded" class="sidebar-row-label">本地音乐</span>
            <span v-if="effectiveExpanded && localSubBadge && !isModuleOpen('local')" class="sidebar-module-subpill">{{ localSubBadge }}</span>
            <SidebarIcon v-if="effectiveExpanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
          </button>

          <div
            id="sidebar-submenu-local"
            class="sidebar-inline-submenu"
            :class="{ 'is-open': isModuleOpen('local') }"
            :aria-hidden="!isModuleOpen('local')"
            data-inline-module="local"
          >
            <div class="sidebar-inline-submenu-inner">
              <div class="sidebar-inline-stack">
                <div class="sidebar-inline-grid2">
                  <button
                    type="button"
                    class="sidebar-inline-tile"
                    :class="{ selected: isSourceSelected('local-library') }"
                    data-inline-source="local-library"
                    :tabindex="isModuleOpen('local') ? 0 : -1"
                    @click="selectSource({ type: 'local-library' })"
                  >
                    <SidebarIcon name="folder" :size="13" />
                    <span>本地曲库</span>
                  </button>
                  <button
                    type="button"
                    class="sidebar-inline-tile"
                    :class="{ selected: isSourceSelected('personal-playlists') }"
                    data-inline-source="personal-playlists"
                    :tabindex="isModuleOpen('local') ? 0 : -1"
                    @click="selectSource({ type: 'personal-playlists' })"
                  >
                    <SidebarIcon name="music-list" :size="13" />
                    <span>个人歌单</span>
                  </button>
                </div>

                <button
                  type="button"
                  class="sidebar-inline-tile is-governance"
                  :class="{ selected: isSourceSelected('library-governance') }"
                  data-inline-source="library-governance"
                  :tabindex="isModuleOpen('local') ? 0 : -1"
                  @click="selectSource({ type: 'library-governance' })"
                >
                  <SidebarIcon name="shield" :size="13" />
                  <span>曲库治理中心</span>
                </button>

                <div class="sidebar-inline-grid2">
                  <button
                    type="button"
                    class="sidebar-inline-feature is-daily35"
                    :class="{ selected: isSourceSelected('mousa-daily35') }"
                    data-inline-source="mousa-daily35"
                    :tabindex="isModuleOpen('local') ? 0 : -1"
                    @click="selectSource({ type: 'mousa-daily35' })"
                  >
                    <SidebarIcon name="sparkles" :size="13" />
                    <span>今日私藏</span>
                  </button>
                  <button
                    type="button"
                    class="sidebar-inline-feature is-hearts"
                    :class="{ selected: isSourceSelected('mousa-hearts') }"
                    data-inline-source="mousa-hearts"
                    :tabindex="isModuleOpen('local') ? 0 : -1"
                    @click="selectSource({ type: 'mousa-hearts' })"
                  >
                    <SidebarIcon name="heart" :size="13" />
                    <span>红心歌单</span>
                  </button>
                </div>

                <div class="sidebar-inline-kicker">
                  <span>分类推荐</span>
                  <small>纯本地</small>
                </div>

                <div class="sidebar-inline-channels">
                  <button
                    v-for="ch in MOUSA_LOCAL_CHANNELS"
                    :key="ch.id"
                    type="button"
                    class="sidebar-inline-channel"
                    :class="{ selected: isLocalChannelSelected(ch.id) }"
                    :data-inline-channel="ch.id"
                    :tabindex="isModuleOpen('local') ? 0 : -1"
                    @click="selectSource({ type: 'mousa-local-channel', channelId: ch.id })"
                  >
                    <span class="sidebar-inline-dot" :style="{ background: ch.accent }" aria-hidden="true"></span>
                    <span class="sidebar-inline-channel-label">{{ ch.shortTitle }}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 模块 2：Roon 曲库 -->
        <div
          class="sidebar-module-group"
          :class="{ 'is-open': isModuleOpen('roon') }"
          data-sidebar-group="roon"
          @pointerenter="onModuleGroupEnter('roon', $event)"
        >
          <button
            type="button"
            class="sidebar-nav-row sidebar-module-trigger"
            :class="{ selected: activeModule === 'roon', 'is-accordion-open': isModuleOpen('roon') }"
            data-sidebar-module="roon"
            data-sidebar-source="roon-hub"
            aria-label="Roon 曲库"
            :aria-expanded="isModuleOpen('roon')"
            aria-controls="sidebar-submenu-roon"
            :aria-current="activeModule === 'roon' ? 'page' : undefined"
            :title="effectiveExpanded ? undefined : 'Roon 曲库'"
            @focus="onModuleFocus('roon')"
            @click="onPrimaryModuleClick('roon')"
          >
            <SidebarIcon name="vinyl" />
            <span v-if="effectiveExpanded" class="sidebar-row-label">Roon 曲库</span>
            <span v-if="effectiveExpanded && roonSubBadge && !isModuleOpen('roon')" class="sidebar-module-subpill">{{ roonSubBadge }}</span>
            <SidebarIcon v-if="effectiveExpanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
          </button>

          <div
            id="sidebar-submenu-roon"
            class="sidebar-inline-submenu"
            :class="{ 'is-open': isModuleOpen('roon') }"
            :aria-hidden="!isModuleOpen('roon')"
            data-inline-module="roon"
          >
            <div class="sidebar-inline-submenu-inner">
              <div class="sidebar-inline-grid2 sidebar-inline-pad">
                <button
                  v-for="item in roonViews"
                  :key="item.type"
                  type="button"
                  class="sidebar-inline-tile"
                  :class="{ selected: isSourceSelected(item.type) }"
                  :data-inline-source="item.type"
                  :tabindex="isModuleOpen('roon') ? 0 : -1"
                  @click="selectSource({ type: item.type })"
                >
                  <SidebarIcon :name="item.icon" :size="13" />
                  <span>{{ item.label }}</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 模块 3：网易云音乐 -->
        <div
          class="sidebar-module-group"
          :class="{ 'is-open': isModuleOpen('netease') }"
          data-sidebar-group="netease"
          @pointerenter="onModuleGroupEnter('netease', $event)"
        >
          <button
            type="button"
            class="sidebar-nav-row sidebar-module-trigger"
            :class="{ selected: activeModule === 'netease', 'is-accordion-open': isModuleOpen('netease') }"
            data-sidebar-module="netease"
            data-sidebar-source="netease-hub"
            :data-sidebar-playlist-state="playlistState"
            aria-label="网易云音乐"
            :aria-expanded="isModuleOpen('netease')"
            aria-controls="sidebar-submenu-netease"
            :aria-current="activeModule === 'netease' ? 'page' : undefined"
            :title="effectiveExpanded ? undefined : '网易云音乐'"
            @focus="onModuleFocus('netease')"
            @click="onPrimaryModuleClick('netease')"
          >
            <SidebarIcon name="cloud" />
            <span v-if="effectiveExpanded" class="sidebar-row-label">网易云音乐</span>
            <span v-if="effectiveExpanded && neteaseSubBadge && !isModuleOpen('netease')" class="sidebar-module-subpill">{{ neteaseSubBadge }}</span>
            <span v-else-if="effectiveExpanded && playlists.length > 0 && !isModuleOpen('netease')" class="sidebar-module-count">{{ playlists.length }}</span>
            <SidebarIcon v-if="effectiveExpanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
          </button>

          <div
            id="sidebar-submenu-netease"
            class="sidebar-inline-submenu"
            :class="{ 'is-open': isModuleOpen('netease') }"
            :aria-hidden="!isModuleOpen('netease')"
            data-inline-module="netease"
          >
            <div class="sidebar-inline-submenu-inner">
              <div class="sidebar-inline-netease" :data-sidebar-playlist-state="playlistState">
                <div class="sidebar-inline-grid2 sidebar-inline-netease-shortcuts">
                  <button
                    type="button"
                    class="sidebar-inline-tile"
                    :class="{ selected: isSourceSelected('liked') }"
                    data-inline-source="liked"
                    :tabindex="isModuleOpen('netease') ? 0 : -1"
                    @click="selectSource({ type: 'liked' })"
                  >
                    <SidebarIcon name="heart" :size="13" />
                    <span>我喜欢的音乐</span>
                  </button>
                  <button
                    type="button"
                    class="sidebar-inline-tile"
                    :class="{ selected: isSourceSelected('netease-hub') }"
                    data-inline-source="netease-hub"
                    :tabindex="isModuleOpen('netease') ? 0 : -1"
                    @click="selectSource({ type: 'netease-hub' })"
                  >
                    <SidebarIcon name="cloud" :size="13" />
                    <span>全部总览</span>
                  </button>
                </div>
                <div v-if="playlistState === 'loading'" class="sidebar-inline-playlists-scroll" aria-busy="true">
                  <span v-for="idx in 3" :key="idx" class="sidebar-playlist-skeleton"><i></i><b></b></span>
                </div>
                <div v-else-if="playlistState === 'error'" class="sidebar-inline-empty" role="status">
                  <span>歌单加载失败</span>
                  <button type="button" class="sidebar-retry-button" :tabindex="isModuleOpen('netease') ? 0 : -1" @click="emit('retry-playlists')">重试</button>
                </div>
                <div v-else-if="playlists.length" class="sidebar-inline-playlists-scroll">
                  <SidebarPlaylistRow
                    v-for="playlist in playlists"
                    :key="playlist.id"
                    :playlist="playlist"
                    :expanded="true"
                    :selected="activeSource.type === 'playlist' && activeSource.playlistId === playlist.id"
                    @select="selectSource({ type: 'playlist', playlistId: playlist.id })"
                  />
                </div>
                <p v-else class="sidebar-inline-empty">暂无网易云歌单</p>
              </div>
            </div>
          </div>
        </div>

        <!-- 模块 4：实物收藏 -->
        <div
          class="sidebar-module-group"
          :class="{ 'is-open': isModuleOpen('collection') }"
          data-sidebar-group="collection"
          @pointerenter="onModuleGroupEnter('collection', $event)"
        >
          <button
            type="button"
            class="sidebar-nav-row sidebar-module-trigger sidebar-collection-toggle"
            :class="{ selected: activeModule === 'collection', 'is-accordion-open': isModuleOpen('collection') }"
            data-sidebar-module="collection"
            data-sidebar-source="collection"
            aria-label="实物收藏"
            :aria-expanded="isModuleOpen('collection')"
            aria-controls="sidebar-submenu-collection"
            :aria-current="activeModule === 'collection' ? 'page' : undefined"
            :title="effectiveExpanded ? undefined : '实物收藏'"
            @focus="onModuleFocus('collection')"
            @click="onPrimaryModuleClick('collection')"
          >
            <SidebarIcon name="cassette" />
            <span v-if="effectiveExpanded" class="sidebar-row-label">实物收藏</span>
            <span v-if="effectiveExpanded && collectionSubBadge && !isModuleOpen('collection')" class="sidebar-module-subpill">{{ collectionSubBadge }}</span>
            <SidebarIcon v-if="effectiveExpanded" class="sidebar-module-arrow" name="chevron-right" :size="12" />
          </button>

          <div
            id="sidebar-submenu-collection"
            class="sidebar-inline-submenu"
            :class="{ 'is-open': isModuleOpen('collection') }"
            :aria-hidden="!isModuleOpen('collection')"
            data-inline-module="collection"
          >
            <div class="sidebar-inline-submenu-inner">
              <div class="sidebar-inline-rows sidebar-inline-pad">
                <button
                  v-for="view in collectionViews"
                  :key="view.id"
                  type="button"
                  class="sidebar-inline-row sidebar-collection-child"
                  :class="{ selected: isSourceSelected('collection') && (collectionView ?? 'tapes') === view.id }"
                  :data-collection-view="view.id"
                  :aria-label="view.label"
                  :aria-current="isSourceSelected('collection') && (collectionView ?? 'tapes') === view.id ? 'page' : undefined"
                  :tabindex="isModuleOpen('collection') ? 0 : -1"
                  @click="selectCollectionView(view.id)"
                >
                  <SidebarIcon :name="view.icon" :size="13" />
                  <span class="sidebar-inline-row-label">{{ view.label }}</span>
                  <small class="sidebar-inline-row-badge">{{ view.badge }}</small>
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- 模块 5：录音工作台（直达，无二级） -->
        <div @pointerenter="onDirectRowEnter">
          <SidebarNavRow
            source="recording"
            label="录音"
            icon="record"
            :expanded="effectiveExpanded"
            :selected="!settingsActive && isSourceSelected('recording')"
            @select="selectSource({ type: 'recording' })"
          />
        </div>
      </div>
    </nav>

    <SidebarSettingsFooter :expanded="effectiveExpanded" :active="settingsActive" @open="emit('settings')" />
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

.sidebar-module-group {
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  transition: background-color 180ms ease;
}

.sidebar-module-trigger {
  position: relative;
}

.sidebar-module-subpill {
  margin-left: auto;
  max-width: 62px;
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
  opacity: 0.38;
  transition: transform 200ms cubic-bezier(0.23, 1, 0.32, 1), opacity 160ms ease;
}

.sidebar-module-trigger:not(:has(.sidebar-module-subpill)):not(:has(.sidebar-module-count)) .sidebar-module-arrow {
  margin-left: auto;
}

.sidebar-module-trigger.is-accordion-open .sidebar-module-arrow {
  opacity: 0.9;
  transform: rotate(90deg);
}

/* ── 真高度丝滑内嵌展开（grid-template-rows: 0fr → 1fr） ── */
.sidebar-inline-submenu {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  pointer-events: none;
  transition:
    grid-template-rows 190ms cubic-bezier(0.23, 1, 0.32, 1),
    opacity 150ms cubic-bezier(0.23, 1, 0.32, 1);
}

.sidebar-inline-submenu.is-open {
  grid-template-rows: 1fr;
  opacity: 1;
  pointer-events: auto;
  transition:
    grid-template-rows 220ms cubic-bezier(0.23, 1, 0.32, 1),
    opacity 180ms cubic-bezier(0.23, 1, 0.32, 1);
}

.sidebar-inline-submenu-inner {
  overflow: hidden;
  min-height: 0;
  transform: translate3d(0, -4px, 0);
  transition: transform 220ms cubic-bezier(0.23, 1, 0.32, 1);
}

.sidebar-inline-submenu.is-open > .sidebar-inline-submenu-inner {
  transform: translate3d(0, 0, 0);
}

.sidebar-inline-stack {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 4px 4px 8px 8px;
}

.sidebar-inline-pad {
  padding: 4px 4px 8px 8px;
}

.sidebar-inline-grid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
}

.sidebar-inline-kicker {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 3px 3px 0;
  font-size: 10px;
  font-weight: 600;
  opacity: 0.56;
  letter-spacing: 0.04em;
}

.sidebar-inline-kicker small {
  font-size: 9.5px;
  font-weight: 600;
  opacity: 0.85;
}

.sidebar-inline-channels {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
}

.sidebar-inline-channel:last-child:nth-child(odd) {
  grid-column: 1 / -1;
}

.sidebar-inline-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sidebar-inline-netease {
  padding: 3px 4px 7px 8px;
}

.sidebar-inline-playlists-scroll {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 220px;
  overflow-y: auto;
  padding-right: 2px;
}

.sidebar-inline-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin: 0;
  padding: 6px 6px;
  font-size: 11.5px;
  opacity: 0.65;
}
</style>
