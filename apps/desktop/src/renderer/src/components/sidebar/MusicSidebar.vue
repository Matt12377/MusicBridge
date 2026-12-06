<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { PlaylistSummary } from '@music-bridge/contracts'
import type { SidebarSource } from '../navigation.js'
import SidebarHeader from './SidebarHeader.vue'
import SidebarSettingsFooter from './SidebarSettingsFooter.vue'
import SidebarNavRow from './SidebarNavRow.vue'
import SidebarPlaylistList from './SidebarPlaylistList.vue'
import SidebarSearch from './SidebarSearch.vue'
import SidebarIcon from './SidebarIcon.vue'
import type { SidebarSearchSuggestion } from './sidebar-search-model.js'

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

const sourceScroll = ref<HTMLElement | null>(null)
const liquidDrop = ref<HTMLElement | null>(null)
const collectionExpanded = ref(false)
const collectionViews = [{ id: 'tapes', label: '磁带收藏', icon: 'cassette' }, { id: 'music', label: '实体音乐库', icon: 'vinyl' }] as const

// 菜单栏透明水滴引擎：仅在 Suno / Apple 风格下以弹簧物理追踪悬停行，默认原版完全旁路。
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
  const nav = sourceScroll.value
  const el = liquidDrop.value
  if (!nav || !el || !el.dataset || !liquidDropEnabled()) {
    if (dropActive && el?.dataset) {
      dropActive = false
      el.dataset.active = 'false'
    }
    return
  }
  const target = event.target instanceof Element
    ? event.target.closest<HTMLElement>('.sidebar-nav-row, .sidebar-playlist-row')
    : null
  if (!target || !nav.contains(target)) {
    onNavPointerLeave()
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

function onNavPointerLeave(): void {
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
function toggleCollection(): void {
  if (!props.expanded) { emit('toggle'); collectionExpanded.value = true }
  else if (isSourceSelected('collection') && !props.settingsActive) { collectionExpanded.value = !collectionExpanded.value; return }
  else collectionExpanded.value = true
  selectSource({ type: 'collection' })
}
watch(() => props.activeSource.type, type => { if (type === 'collection') collectionExpanded.value = true }, { immediate: true })

function restoreSourceScroll(): void {
  void nextTick(() => {
    if (sourceScroll.value) sourceScroll.value.scrollTop = props.sourceScrollTop
  })
}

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

function selectSource(source: SidebarSource): void {
  emit('navigate', source)
}

function requestExpand(): void {
  if (!props.expanded) emit('toggle')
}

function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.metaKey && event.key === '\\') {
    event.preventDefault()
    emit('toggle')
  }
}

onMounted(() => window.addEventListener('keydown', onGlobalKeydown))
onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  onNavPointerLeave()
})
watch(() => props.activeSource, restoreSourceScroll)
watch(() => props.expanded, () => {
  onNavPointerLeave()
  restoreSourceScroll()
})
onMounted(restoreSourceScroll)
</script>

<template>
  <aside class="music-sidebar" :class="{ 'is-collapsed': !expanded }" data-component="MusicSidebar">
    <SidebarHeader :expanded="expanded" :version="version" @toggle="emit('toggle')" />
    <SidebarSearch :model-value="searchQuery" :label="searchLabel" :expanded="expanded" :suggestions="searchSuggestions" :pending="searchPending" :message="searchMessage" @update:model-value="emit('update:searchQuery', $event)" @clear-search="emit('clear-search')" @suggest-query="emit('suggest-query', $event)" @submit-query="emit('submit-query', $event)" @select-suggestion="emit('select-suggestion', $event)" @expand="requestExpand" />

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
      <div class="sidebar-primary-navigation">
        <SidebarNavRow source="home" label="主页" icon="home" :expanded="expanded" :selected="isSourceSelected('home')" @select="selectSource({ type: 'home' })" />
        <SidebarNavRow source="roon-albums" label="专辑" icon="vinyl" :expanded="expanded" :selected="isSourceSelected('roon-albums')" @select="selectSource({ type: 'roon-albums' })" />
        <SidebarNavRow source="roon-artists" label="艺术家" icon="people" :expanded="expanded" :selected="isSourceSelected('roon-artists')" @select="selectSource({ type: 'roon-artists' })" />
        <SidebarNavRow source="roon-genres" label="流派" icon="collection" :expanded="expanded" :selected="isSourceSelected('roon-genres')" @select="selectSource({ type: 'roon-genres' })" />
        <SidebarNavRow source="local-library" label="本地音乐" icon="collection" :expanded="expanded" :selected="isSourceSelected('local-library')" @select="selectSource({ type: 'local-library' })" />
        <SidebarNavRow source="roon-favorites" label="收藏" icon="bookmark" :expanded="expanded" :selected="isSourceSelected('roon-favorites')" @select="selectSource({ type: 'roon-favorites' })" />
        <SidebarNavRow source="personal-playlists" label="个人歌单" icon="music-list" :expanded="expanded" :selected="isSourceSelected('personal-playlists')" @select="selectSource({ type: 'personal-playlists' })" />
        <button type="button" class="sidebar-nav-row sidebar-collection-toggle" :class="{ selected: isSourceSelected('collection') }" data-sidebar-source="collection"
          aria-label="实物收藏" :aria-expanded="expanded && collectionExpanded" aria-controls="sidebar-collection-views" :title="expanded ? undefined : '实物收藏'" @click="toggleCollection">
          <SidebarIcon name="cassette" /><span v-if="expanded" class="sidebar-row-label">实物收藏</span>
          <SidebarIcon v-if="expanded" class="collection-chevron" :name="collectionExpanded ? 'chevron-down' : 'chevron-right'" :size="14" />
        </button>
        <div v-show="expanded && collectionExpanded" id="sidebar-collection-views" class="sidebar-collection-views" role="group" aria-label="实物收藏分类">
          <button v-for="view in collectionViews" :key="view.id" type="button" class="sidebar-nav-row sidebar-collection-child"
            :class="{ selected: isSourceSelected('collection') && (collectionView ?? 'tapes') === view.id }"
            :data-collection-view="view.id" :aria-label="view.label" :aria-current="isSourceSelected('collection') && (collectionView ?? 'tapes') === view.id ? 'page' : undefined"
            @click="emit('navigate-collection', view.id)"><SidebarIcon :name="view.icon" /><span class="sidebar-row-label">{{ view.label }}</span></button>
        </div>
        <SidebarNavRow source="recording" label="录音" icon="record" :expanded="expanded" :selected="isSourceSelected('recording')" @select="selectSource({ type: 'recording' })" />
      </div>
      <div class="sidebar-mousa-entries" role="group" aria-label="Mousa 个人推荐">
        <button
          type="button"
          class="sidebar-nav-row sidebar-mousa-entry"
          :class="{ selected: isSourceSelected('mousa-hearts') }"
          data-sidebar-source="mousa-hearts"
          aria-label="红心歌单"
          :aria-current="isSourceSelected('mousa-hearts') ? 'page' : undefined"
          :title="expanded ? undefined : '红心歌单'"
          @click="selectSource({ type: 'mousa-hearts' })"
        >
          <SidebarIcon name="heart" /><span v-if="expanded" class="sidebar-row-label">红心歌单</span>
        </button>
        <button
          type="button"
          class="sidebar-nav-row sidebar-mousa-entry"
          :class="{ selected: isSourceSelected('mousa-daily35') }"
          data-sidebar-source="mousa-daily35"
          aria-label="每日 35 首"
          :aria-current="isSourceSelected('mousa-daily35') ? 'page' : undefined"
          :title="expanded ? undefined : '每日 35 首'"
          @click="selectSource({ type: 'mousa-daily35' })"
        >
          <SidebarIcon name="sparkles" /><span v-if="expanded" class="sidebar-row-label">每日 35 首</span>
        </button>
      </div>
      <SidebarPlaylistList :playlists="playlists" :expanded="expanded" :active-playlist-id="activeSource.type === 'playlist' ? activeSource.playlistId : undefined" :state="playlistState" @select="selectSource({ type: 'playlist', playlistId: $event })" @retry="emit('retry-playlists')" />
    </nav>
    <SidebarSettingsFooter :expanded="expanded" :active="settingsActive" @open="emit('settings')" />
  </aside>
</template>

<style scoped>
.collection-chevron { margin-left: auto; }
.sidebar-collection-child { width: calc(100% - 14px); margin-left: 14px; padding-left: 17px; min-height: 34px; font-size: 12px; }
.sidebar-mousa-entries { display: flex; flex-direction: column; gap: 2px; margin: 6px 0 2px; padding-top: 6px; border-top: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.08)); }
</style>
