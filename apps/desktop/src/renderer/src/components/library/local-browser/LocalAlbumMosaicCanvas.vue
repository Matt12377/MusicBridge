<script setup lang="ts">
import { logLibraryOperation } from '../../../../../../../../packages/bridge-core/src/shared/library-operation-log.js'
import { desktopArtworkKey } from '../../../../../../../../packages/bridge-core/src/shared/desktop-artwork-trace.js'
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { LocalAlbumArtworkInvalidation, LocalAlbumArtworkState, LocalAlbumArtworkWindow, LocalAlbumSummary } from '../../../composables/application/local-library-browser/types.js'
import LocalAlbumArtwork from './LocalAlbumArtwork.vue'
import { localAlbumIdentity, localAlbumPrimaryBadge, type LocalAlbumBadge } from './presentation.js'
import { IncrementalMosaicPacker, MOSAIC_GAP_PX, MOSAIC_TILE_SIZES, queryMosaicVisible, type MosaicLayoutResult, type MosaicTile } from './mosaicLayout.js'
import { mosaicArtworkStore } from './mosaicArtworkStore.js'

const props = withDefaults(defineProps<{
  albums: readonly LocalAlbumSummary[]
  editionCounts?: Readonly<Record<string, number>>
  artwork: Readonly<Record<string, LocalAlbumArtworkState>>
  artworkInvalidation?: Readonly<LocalAlbumArtworkInvalidation>
  active?: boolean
  loaded?: boolean
  initialLoading?: boolean
  refreshing?: boolean
  reconciling?: boolean
  loadingMore?: boolean
  hasMore?: boolean
  total?: number
  error?: string
  loadMoreError?: string
  searching?: boolean
  filtering?: boolean
  readAvailable?: boolean
  emptyTitle?: string
  emptyCopy?: string
  scopeKey?: string
}>(), {
  active: true, loaded: false, initialLoading: false, refreshing: false, reconciling: false, loadingMore: false, hasMore: false,
  total: 0, error: '', loadMoreError: '', searching: false, filtering: false,
  readAvailable: true, scopeKey: '',
})

const emit = defineEmits<{
  select: [album: LocalAlbumSummary, event: MouseEvent]
  retry: []
  'load-more': []
  'ensure-artwork': [album: LocalAlbumSummary]
  'artwork-window': [window: LocalAlbumArtworkWindow]
  'retry-artwork': [album: LocalAlbumSummary]
  'switch-grid': []
}>()

/** 上限收紧至 1.4x：最大 232px 封面放大到 325px 仍处于 512px 网格图清晰区间，杜绝放大发糊。 */
const MAX_SCALE = 1.4
const DEFAULT_SCALE = 0.9
const DRAG_THRESHOLD = 5
/** 发往 model.ts 的活跃窗口上限（严守 128 项限制）。 */
const ACTIVE_FETCH_WINDOW = 120
/** 每帧最多发起的冷读取数 & 同时保持的在途队列深度：既满载 8 路并发，又彻底消除一帧内同步 120 次 publish 造成的卡顿。 */
const MAX_DISPATCH_PER_FRAME = 8
const MAX_IN_FLIGHT_TARGET = 20
/** 全景最小缩放时允许同屏展示的最大封面数（配合持久化 Blob 缓存可全量秒出不卸载）。 */
const MAX_VISIBLE_PANORAMIC = 360
/** 首次读取偶发失败时的自动退避重试延迟（ms）：3 次自动重试后才需要用户手动重试。 */
const AUTO_RETRY_DELAYS_MS = [450, 1400, 3200] as const

const stageEl = ref<HTMLElement | null>(null)
const worldEl = ref<HTMLElement | null>(null)
const isDragging = ref(false)
const zoomPercent = ref(Math.round(DEFAULT_SCALE * 100))
const hoveredAlbumId = ref<string | null>(null)

// 增量紧凑前沿排布器（支持 9,753+ 专辑，8 档均衡方图 + 10px 舒适间距，已排布坐标永不跳动）
const packer = new IncrementalMosaicPacker()
const layout = shallowRef<MosaicLayoutResult>({
  tiles: [],
  bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0, centerX: 0, centerY: 0, totalTileArea: 0 },
})
const albumById = computed(() => new Map(props.albums.map(album => [album.id, album])))

// 按专辑对象引用缓存 identity 与 traceKey，彻底消除渲染期重复 JSON.stringify 与哈希计算
const identityMemo = new WeakMap<LocalAlbumSummary, { identity: string; traceKey: string | null }>()
function albumMeta(album: LocalAlbumSummary): { identity: string; traceKey: string | null } {
  let cached = identityMemo.get(album)
  if (!cached) {
    const identity = JSON.stringify([album.id, album.rootId, album.editionId, album.representativeTrackId, album.revision])
    cached = { identity, traceKey: desktopArtworkKey(identity) }
    identityMemo.set(album, cached)
  }
  return cached
}

function artworkCoverage(album: LocalAlbumSummary): NonNullable<LocalAlbumSummary['artworkState']> {
  return album.artworkState ?? (album.artworkAvailable ? 'available' : 'missing')
}

// 复用已就绪封面对象引用：单个封面加载完成时，其余 300+ 个已就绪子组件 prop 引用严格不变（===），跳过无效重渲染
const readyArtworkStateByUrl = new Map<string, LocalAlbumArtworkState>()
const idleArtwork: LocalAlbumArtworkState = Object.freeze({ status: 'idle', dataUrl: null, error: '', canRetry: false })
const loadingArtwork: LocalAlbumArtworkState = Object.freeze({ status: 'loading', dataUrl: null, error: '', canRetry: false })
const missingArtwork: LocalAlbumArtworkState = Object.freeze({ status: 'missing', dataUrl: null, error: '', canRetry: false })

function stableReadyArtwork(url: string): LocalAlbumArtworkState {
  let state = readyArtworkStateByUrl.get(url)
  if (!state) {
    state = Object.freeze({ status: 'ready', dataUrl: url, error: '', canRetry: false })
    readyArtworkStateByUrl.set(url, state)
  }
  return state
}

// 持久化封面缓存订阅（跨页面与重开应用均常驻不卸载）
const storeRevision = ref(0)
let readingDisk = false
let firstWallFrame = 0
const loadedTiles = new Set<string>()
const unsubscribeStore = mosaicArtworkStore.subscribe(() => {
  storeRevision.value++
})

// 相机物理状态（世界原点 (0,0) 通过 CSS left:50%; top:50% 精准锚定在视口正中央）
let camX = 0
let camY = 0
let camScale = DEFAULT_SCALE
let targetX = 0
let targetY = 0
let targetScale = DEFAULT_SCALE
let velX = 0
let velY = 0
let animFrame = 0
let lastFrameTime = 0
let disposed = false

// 拖拽状态
let pointerDown = false
let pointerId = -1
let dragCaptured = false
let dragStartX = 0
let dragStartY = 0
let lastPointerX = 0
let lastPointerY = 0
let lastPointerTime = 0
let justDraggedUntil = 0

// 视口可见区域快照（仅用于确定真正落在屏幕内的专辑）
const viewportSnapshot = ref({ x: 0, y: 0, scale: DEFAULT_SCALE, width: 1100, height: 720 })
// 仅在首次挂载测出真实舞台尺寸后放行请求；拖拽/缩放过程中保持 true，实现边拖边实时加载当前可见封面
const stageReady = ref(false)
let snapshotTimer: ReturnType<typeof setTimeout> | undefined
let lastSnapshotAt = 0
let resizeObserver: ResizeObserver | undefined

function stageSize(): { width: number; height: number } {
  const el = stageEl.value
  if (!el || typeof el.getBoundingClientRect !== 'function') return { width: 1100, height: 720 }
  const rect = el.getBoundingClientRect()
  if (rect.width < 40 || rect.height < 40) {
    return { width: viewportSnapshot.value.width, height: viewportSnapshot.value.height }
  }
  return { width: rect.width, height: rect.height }
}

/** 动态最小缩放：大曲库可缩至 ~22%–35% 全景（同屏约 320–360 张），小曲库完整居中全览。 */
function effectiveMinScale(): number {
  const { tiles, bounds } = layout.value
  const { width, height } = stageSize()
  if (!tiles.length || bounds.width <= 0 || bounds.height <= 0) return 0.24
  const fitAll = Math.min((width - 48) / bounds.width, (height - 110) / bounds.height)
  if (tiles.length <= MAX_VISIBLE_PANORAMIC) {
    return Math.min(0.9, Math.max(0.2, fitAll))
  }
  const avgPureArea = Math.max(MOSAIC_TILE_SIZES[0] * MOSAIC_TILE_SIZES[0], bounds.totalTileArea / tiles.length)
  const avgSide = Math.sqrt(avgPureArea) + MOSAIC_GAP_PX * 1.15
  const perim = width + height
  const area = Math.max(1, width * height)
  const budget = MAX_VISIBLE_PANORAMIC - 24
  const u = (-perim + Math.sqrt(perim * perim + 4 * area * Math.max(1, budget - 1))) / (2 * area)
  const budgetScale = 1 / (u * avgSide)
  return Math.min(0.62, Math.max(0.2, Math.max(fitAll, budgetScale)))
}

function applyWorldTransform(): void {
  const el = worldEl.value
  if (!el) return
  el.style.transform = `translate3d(${camX.toFixed(1)}px, ${camY.toFixed(1)}px, 0) scale(${camScale.toFixed(4)})`
  const pct = Math.round(camScale * 100)
  if (zoomPercent.value !== pct) zoomPercent.value = pct
}

/** 精确边界约束：画幅小于视口时严格锁定正中央；大于视口时四边紧贴不露半屏黑空。 */
function clampTargetToBounds(): void {
  const b = layout.value.bounds
  if (b.width <= 0 || b.height <= 0) {
    targetX = 0
    targetY = 0
    return
  }
  const { width, height } = stageSize()
  const scaledW = b.width * targetScale
  const scaledH = b.height * targetScale
  const edgePad = 18
  const bottomPlayerClearance = 86

  if (scaledW + edgePad * 2 <= width) {
    targetX = -b.centerX * targetScale
  } else {
    const minPanX = width / 2 - edgePad - b.maxX * targetScale
    const maxPanX = -width / 2 + edgePad - b.minX * targetScale
    targetX = Math.min(maxPanX, Math.max(minPanX, targetX))
  }

  if (scaledH + edgePad + bottomPlayerClearance <= height) {
    targetY = -b.centerY * targetScale - (bottomPlayerClearance - edgePad) * 0.28
  } else {
    const minPanY = height / 2 - bottomPlayerClearance - b.maxY * targetScale
    const maxPanY = -height / 2 + edgePad - b.minY * targetScale
    targetY = Math.min(maxPanY, Math.max(minPanY, targetY))
  }
}

function syncViewportSnapshot(immediate = false): void {
  if (disposed) return
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  const flush = () => {
    if (disposed) return
    if (snapshotTimer !== undefined) {
      clearTimeout(snapshotTimer)
      snapshotTimer = undefined
    }
    lastSnapshotAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
    const { width, height } = stageSize()
    const prev = viewportSnapshot.value
    if (
      Math.abs(camX - prev.x) < 0.5 &&
      Math.abs(camY - prev.y) < 0.5 &&
      Math.abs(camScale - prev.scale) < 0.0005 &&
      Math.abs(width - prev.width) < 1 &&
      Math.abs(height - prev.height) < 1
    ) {
      return
    }
    viewportSnapshot.value = { x: camX, y: camY, scale: camScale, width, height }
  }
  if (immediate || now - lastSnapshotAt >= 65) {
    flush()
  } else if (snapshotTimer === undefined) {
    snapshotTimer = setTimeout(flush, 65)
  }
}

function stepCamera(now: number): void {
  animFrame = 0
  if (disposed) return
  const dt = lastFrameTime > 0 ? Math.min(0.04, Math.max(0.004, (now - lastFrameTime) / 1000)) : 0.016
  lastFrameTime = now

  let moving = false
  if (!isDragging.value) {
    if (Math.hypot(velX, velY) > 12) {
      targetX += velX * dt
      targetY += velY * dt
      const friction = Math.pow(0.91, dt * 60)
      velX *= friction
      velY *= friction
      clampTargetToBounds()
      moving = true
    } else {
      velX = 0
      velY = 0
    }
  }

  const lerp = isDragging.value ? 1 : Math.min(1, 1 - Math.exp(-16 * dt))
  camX += (targetX - camX) * lerp
  camY += (targetY - camY) * lerp
  camScale += (targetScale - camScale) * lerp

  if (
    Math.abs(targetX - camX) > 0.25 ||
    Math.abs(targetY - camY) > 0.25 ||
    Math.abs(targetScale - camScale) > 0.0008
  ) {
    moving = true
  } else if (!isDragging.value) {
    camX = targetX
    camY = targetY
    camScale = targetScale
  }

  applyWorldTransform()
  syncViewportSnapshot(!moving)

  if (moving && typeof requestAnimationFrame === 'function') {
    animFrame = requestAnimationFrame(stepCamera)
  } else {
    lastFrameTime = 0
  }
}

function kickCamera(): void {
  if (!animFrame && typeof requestAnimationFrame === 'function') {
    lastFrameTime = typeof performance !== 'undefined' ? performance.now() : 0
    animFrame = requestAnimationFrame(stepCamera)
  }
}

function zoomAroundPoint(nextScale: number, focalX: number, focalY: number): void {
  const minScale = effectiveMinScale()
  const clamped = Math.min(MAX_SCALE, Math.max(minScale, nextScale))
  if (Math.abs(clamped - targetScale) < 0.0005) {
    const prevX = targetX
    const prevY = targetY
    clampTargetToBounds()
    if (Math.abs(targetX - prevX) > 0.25 || Math.abs(targetY - prevY) > 0.25) {
      kickCamera()
    }
    return
  }
  const ratio = clamped / targetScale
  targetX = focalX - (focalX - targetX) * ratio
  targetY = focalY - (focalY - targetY) * ratio
  targetScale = clamped
  velX = 0
  velY = 0
  clampTargetToBounds()
  kickCamera()
}

function onWheel(event: WheelEvent): void {
  const el = stageEl.value
  if (!el) return
  event.preventDefault()
  const deltaY = event.deltaMode === 1 ? event.deltaY * 18 : event.deltaMode === 2 ? event.deltaY * 240 : event.deltaY
  if (Math.abs(deltaY) < 0.01) return
  const rect = el.getBoundingClientRect()
  const focalX = event.clientX - (rect.left + rect.width / 2)
  const focalY = event.clientY - (rect.top + rect.height / 2)
  const sensitivity = event.ctrlKey ? 0.011 : 0.0024
  const factor = Math.exp(-Math.max(-260, Math.min(260, deltaY)) * sensitivity)
  zoomAroundPoint(targetScale * factor, focalX, focalY)
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('.mosaic-hud, .local-album-cover-action')) return
  pointerDown = true
  pointerId = event.pointerId
  dragCaptured = false
  dragStartX = event.clientX
  dragStartY = event.clientY
  lastPointerX = event.clientX
  lastPointerY = event.clientY
  lastPointerTime = performance.now()
  velX = 0
  velY = 0
}

function onPointerMove(event: PointerEvent): void {
  if (!pointerDown || event.pointerId !== pointerId) return
  const dxFromStart = event.clientX - dragStartX
  const dyFromStart = event.clientY - dragStartY
  if (!dragCaptured) {
    if (Math.hypot(dxFromStart, dyFromStart) < DRAG_THRESHOLD) return
    dragCaptured = true
    isDragging.value = true
    hoveredAlbumId.value = null
    stageEl.value?.setPointerCapture?.(event.pointerId)
    lastPointerX = event.clientX
    lastPointerY = event.clientY
    lastPointerTime = performance.now()
    return
  }

  const now = performance.now()
  const dt = Math.max(0.004, (now - lastPointerTime) / 1000)
  const dx = event.clientX - lastPointerX
  const dy = event.clientY - lastPointerY
  lastPointerX = event.clientX
  lastPointerY = event.clientY
  lastPointerTime = now

  targetX += dx
  targetY += dy
  clampTargetToBounds()
  camX = targetX
  camY = targetY

  const instVx = Math.max(-2400, Math.min(2400, dx / dt))
  const instVy = Math.max(-2400, Math.min(2400, dy / dt))
  velX = velX * 0.55 + instVx * 0.45
  velY = velY * 0.55 + instVy * 0.45

  applyWorldTransform()
  syncViewportSnapshot(false)
}

function endDrag(event: PointerEvent): void {
  if (!pointerDown || (event.pointerId !== undefined && event.pointerId !== pointerId)) return
  const wasDragged = dragCaptured
  pointerDown = false
  pointerId = -1
  dragCaptured = false
  isDragging.value = false
  if (wasDragged) {
    justDraggedUntil = performance.now() + 140
    if (performance.now() - lastPointerTime > 75) {
      velX = 0
      velY = 0
    }
    syncViewportSnapshot(true)
    if (Math.hypot(velX, velY) > 12) {
      kickCamera()
    }
  }
}

function centerAtScale(scale: number, instant = false): void {
  const b = layout.value.bounds
  const clamped = Math.min(MAX_SCALE, Math.max(effectiveMinScale(), scale))
  velX = 0
  velY = 0
  targetScale = clamped
  targetX = -b.centerX * clamped
  targetY = -b.centerY * clamped
  clampTargetToBounds()
  if (instant) {
    camScale = targetScale
    camX = targetX
    camY = targetY
    applyWorldTransform()
    syncViewportSnapshot(true)
  } else {
    kickCamera()
  }
}

function resetCamera(): void {
  centerAtScale(DEFAULT_SCALE, false)
}

function zoomOutToMinCenter(): void {
  centerAtScale(effectiveMinScale(), false)
}

function stepZoom(multiplier: number): void {
  zoomAroundPoint(targetScale * multiplier, 0, 0)
}

function onStageDoubleClick(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('.mosaic-tile, .mosaic-hud')) return
  resetCamera()
}

function onStageKeydown(event: KeyboardEvent): void {
  if (event.key === '+' || event.key === '=') {
    event.preventDefault()
    stepZoom(1.22)
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault()
    stepZoom(1 / 1.22)
  } else if (event.key === '0') {
    event.preventDefault()
    resetCamera()
  }
}

function onTileClick(album: LocalAlbumSummary, event: MouseEvent): void {
  if (performance.now() < justDraggedUntil) {
    event.preventDefault()
    event.stopPropagation()
    return
  }
  hoveredAlbumId.value = null
  emit('select', album, event)
}

watch(
  () => props.albums,
  (albums, previous) => {
    const wasEmpty = !previous || previous.length === 0
    layout.value = packer.sync(albums.map(album => ({
      id: album.id,
      hasArtwork: artworkCoverage(album) !== 'missing',
    })))
    if (wasEmpty && albums.length > 0) {
      centerAtScale(DEFAULT_SCALE, true)
    } else if (albums.length > 0) {
      const minScale = effectiveMinScale()
      const scaleChanged = targetScale < minScale
      if (scaleChanged) {
        targetScale = minScale
        camScale = Math.max(camScale, minScale)
      }
      const prevX = targetX
      const prevY = targetY
      clampTargetToBounds()
      if (scaleChanged || Math.abs(targetX - prevX) > 0.5 || Math.abs(targetY - prevY) > 0.5) {
        camX = targetX
        camY = targetY
        applyWorldTransform()
        syncViewportSnapshot(true)
      }
    }
  },
  { immediate: true },
)

watch(() => props.scopeKey, () => {
  hoveredAlbumId.value = null
  centerAtScale(DEFAULT_SCALE, true)
})

// 严格视口裁剪：仅返回真正落在屏幕可见矩形内的专辑，并按距视口中心由近及远排序
const visibleTiles = computed<readonly MosaicTile[]>(() => {
  const snap = viewportSnapshot.value
  const safeScale = Math.max(0.18, snap.scale)
  const halfW = snap.width / 2
  const halfH = snap.height / 2
  const rect = {
    minX: (-halfW - snap.x) / safeScale,
    maxX: (halfW - snap.x) / safeScale,
    minY: (-halfH - snap.y) / safeScale,
    maxY: (halfH - snap.y) / safeScale,
  }
  const viewCx = (rect.minX + rect.maxX) / 2
  const viewCy = (rect.minY + rect.maxY) / 2
  const hits = queryMosaicVisible(layout.value.tiles, rect)
  hits.sort((a, b) => {
    const da = (a.x + a.size / 2 - viewCx) ** 2 + (a.y + a.size / 2 - viewCy) ** 2
    const db = (b.x + b.size / 2 - viewCx) ** 2 + (b.y + b.size / 2 - viewCy) ** 2
    return da - db
  })
  return hits
})

const isDenseZoom = computed(() => viewportSnapshot.value.scale < 0.52)
const showStaticCaption = computed(() => viewportSnapshot.value.scale >= 1.15)
const hoveredAlbum = computed(() => (hoveredAlbumId.value ? albumById.value.get(hoveredAlbumId.value) ?? null : null))

// 封面加载失败追踪 + 自动退避重试（消除“首次加载不出需要点重试”）
type DisplayedImageEvent = Readonly<{ identityKey: string | undefined; src: string }>
const failedImages = ref<Record<string, { identityKey: string; src: string }>>({})
const imageRetries = ref<Record<string, number>>({})
const autoRetryAttempts = ref<Record<string, number>>({})
const autoRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const dispatchedThisWindow = new Map<string, number>()
/** 追踪已发起加载的专辑 ID，即使在 IPC 返回前刚拖出屏幕外也能及时存入持久化缓存不丢失。 */
const pendingCaptureIds = new Set<string>()
let observedInvalidationEpoch = 0
let lastEmittedWindowSignature = ''
let pumpFrameId = 0

function clearAutoRetryTimer(identity: string): void {
  const timer = autoRetryTimers.get(identity)
  if (timer !== undefined) {
    clearTimeout(timer)
    autoRetryTimers.delete(identity)
  }
}

function clearAllAutoRetryTimers(): void {
  for (const timer of autoRetryTimers.values()) clearTimeout(timer)
  autoRetryTimers.clear()
}

function scheduleAutoRetry(album: LocalAlbumSummary, identity: string): void {
  if (disposed || !props.active || !props.readAvailable) return
  if (autoRetryTimers.has(identity)) return
  const attempts = autoRetryAttempts.value[identity] ?? 0
  if (attempts >= AUTO_RETRY_DELAYS_MS.length) return
  const delayMs = AUTO_RETRY_DELAYS_MS[attempts]!
  const timer = setTimeout(() => {
    autoRetryTimers.delete(identity)
    if (disposed || !props.active || !props.readAvailable) return
    if (mosaicArtworkStore.has(identity)) return
    const latest = albumById.value.get(album.id)
    if (!latest || albumMeta(latest).identity !== identity) return
    const currentStatus = props.artwork[latest.id]?.status ?? 'idle'
    if (currentStatus === 'ready' || currentStatus === 'loading' || currentStatus === 'missing') return
    autoRetryAttempts.value = { ...autoRetryAttempts.value, [identity]: attempts + 1 }
    if (failedImages.value[latest.id]) {
      const failures = { ...failedImages.value }
      delete failures[latest.id]
      failedImages.value = failures
    }
    emit('retry-artwork', latest)
  }, delayMs)
  autoRetryTimers.set(identity, timer)
}

/** 响应封面更新：同步失效持久化缓存并允许重新读取。 */
watch(
  () => props.artworkInvalidation?.epoch ?? 0,
  epoch => {
    const invalidation = props.artworkInvalidation
    if (!invalidation || epoch === observedInvalidationEpoch) return
    observedInvalidationEpoch = epoch
    mosaicArtworkStore.invalidateAlbum(invalidation.albumKey)
    if (invalidation.albumKey === null) {
      dispatchedThisWindow.clear()
      clearAllAutoRetryTimers()
      autoRetryAttempts.value = {}
      failedImages.value = {}
    } else {
      const album = albumById.value.get(invalidation.albumKey)
      if (album) {
        const { identity } = albumMeta(album)
        dispatchedThisWindow.delete(identity)
        clearAutoRetryTimer(identity)
      }
    }
    scheduleArtworkPump()
  },
)

/** 每当 model.ts 有新封面加载成功，立刻转存至持久化 Blob 缓存（常驻内存 + 批量落盘 IndexedDB，永不卸载）。 */
function ingestReadyArtwork(): boolean {
  let savedAny = false
  const artMap = props.artwork
  const map = albumById.value
  const tryCapture = (albumId: string): void => {
    const album = map.get(albumId)
    if (!album) {
      pendingCaptureIds.delete(albumId)
      return
    }
    const art = artMap[albumId]
    if (!art) return
    if (art.status === 'missing') {
      pendingCaptureIds.delete(albumId)
      return
    }
    if (art.status !== 'ready') return
    const src = art.grid?.dataUrl ?? art.dataUrl
    if (!src) return
    const { identity } = albumMeta(album)
    pendingCaptureIds.delete(albumId)
    if (!mosaicArtworkStore.has(identity)) {
      mosaicArtworkStore.saveFromDataUrl(identity, album.id, src)
      clearAutoRetryTimer(identity)
      dispatchedThisWindow.delete(identity)
      savedAny = true
    }
  }
  for (const tile of visibleTiles.value) tryCapture(tile.id)
  if (pendingCaptureIds.size > 0) {
    for (const albumId of [...pendingCaptureIds]) tryCapture(albumId)
  }
  return savedAny
}

/** 按帧节拍调度当前可见未缓存封面的加载，避免一帧内同步 120 次 publish 阻塞主线程。 */
function pumpVisibleArtwork(): void {
  pumpFrameId = 0
  if (disposed) return

  if (!props.active || !props.readAvailable) {
    if (lastEmittedWindowSignature !== '') {
      lastEmittedWindowSignature = ''
      emit('artwork-window', { visible: [], nearby: [] })
    }
    clearAllAutoRetryTimers()
    return
  }

  // 先吸纳刚完成的封面到持久化缓存
  if (ingestReadyArtwork()) {
    storeRevision.value++
  }

  if (!stageReady.value) return
  const map = albumById.value
  const disk = new Map<string, string>()
  if (!firstWallFrame && visibleTiles.value.length) firstWallFrame = performance.now()
  const artMap = props.artwork
  const loadingVisible: LocalAlbumSummary[] = []
  const idleVisible: LocalAlbumSummary[] = []
  const visibleIdentities = new Set<string>()

  for (const tile of visibleTiles.value) {
    const album = map.get(tile.id)
    if (!album) continue
    const { identity } = albumMeta(album)
    visibleIdentities.add(identity)

    // 已持久缓存（内存/IndexedDB）的封面：0 IPC、不占活跃加载窗口
    if (mosaicArtworkStore.has(identity)) {
      clearAutoRetryTimer(identity)
      continue
    }

    if (mosaicArtworkStore.needsRead(identity) && artMap[album.id]?.status !== 'ready') {
      if (disk.size < 48) disk.set(identity, album.id)
      continue
    }
    const coverage = artworkCoverage(album)
    if (coverage === 'missing' && !album.artworkPrepared) continue

    const status = artMap[album.id]?.status ?? 'idle'
    if (status === 'ready') {
      const src = artMap[album.id]?.grid?.dataUrl ?? artMap[album.id]?.dataUrl
      if (src) {
        mosaicArtworkStore.saveFromDataUrl(identity, album.id, src)
        storeRevision.value++
      }
      clearAutoRetryTimer(identity)
      continue
    }
    if (status === 'missing') {
      clearAutoRetryTimer(identity)
      continue
    }
    if (status === 'error') {
      dispatchedThisWindow.delete(identity)
      scheduleAutoRetry(album, identity)
      continue
    }
    if (status === 'loading') {
      loadingVisible.push(album)
      continue
    }
    // status === 'idle'：哪怕之前在拖拽/滑窗中被 model.ts 取消回退为 idle，也自动重新排队，绝不卡死在“重试封面”
    idleVisible.push(album)
  }

  if (disk.size && !readingDisk) {
    readingDisk = true
    void mosaicArtworkStore.hydrateVisible(disk).finally(() => {
      readingDisk = false
      if (!disposed) scheduleArtworkPump()
    })
  }
  // 热图走已有缩略图通道，避免中央的慢速源文件提图占满整个窗口。
  idleVisible.sort((a, b) => Number(b.artworkPrepared === true) - Number(a.artworkPrepared === true))

  // 清理已经离开屏幕的自动重试与投递记录
  for (const identity of autoRetryTimers.keys()) {
    if (!visibleIdentities.has(identity)) clearAutoRetryTimer(identity)
  }
  for (const identity of dispatchedThisWindow.keys()) {
    if (!visibleIdentities.has(identity)) dispatchedThisWindow.delete(identity)
  }

  // 正在加载中的可见封面始终排在活跃窗口最前，绝不被新进 idle 封面挤掉取消
  const activeWindowAlbums: LocalAlbumSummary[] = []
  for (let i = 0; i < loadingVisible.length && activeWindowAlbums.length < ACTIVE_FETCH_WINDOW; i++) {
    activeWindowAlbums.push(loadingVisible[i]!)
  }
  for (let i = 0; i < idleVisible.length && activeWindowAlbums.length < ACTIVE_FETCH_WINDOW; i++) {
    activeWindowAlbums.push(idleVisible[i]!)
  }

  const windowSignature = activeWindowAlbums.map(a => albumMeta(a).identity).join('|')
  if (windowSignature !== lastEmittedWindowSignature) {
    lastEmittedWindowSignature = windowSignature
    emit('artwork-window', { visible: activeWindowAlbums, nearby: [] })
  }

  // 节拍投递：每帧最多派发 8 个新请求、同时维持 ≤ 20 个在途，兼顾 8 路满速并发与 60fps 零卡顿
  const now = performance.now()
  const room = Math.max(0, MAX_IN_FLIGHT_TARGET - loadingVisible.length)
  const dispatchBudget = Math.min(MAX_DISPATCH_PER_FRAME, room)
  let dispatched = 0
  for (let i = 0; i < idleVisible.length && dispatched < dispatchBudget; i++) {
    const album = idleVisible[i]!
    const { identity } = albumMeta(album)
    // 防止同帧内或 model.ts 尚未同步快照前对同一专辑重复派发
    const lastSent = dispatchedThisWindow.get(identity)
    if (lastSent !== undefined && now - lastSent < 180) continue
    dispatchedThisWindow.set(identity, now)
    pendingCaptureIds.add(album.id)
    emit('ensure-artwork', album)
    dispatched++
  }

  // 若屏幕内还有更多待加载封面且仍有在途余量，平滑延至下一动画帧继续投递
  if (dispatched === dispatchBudget && loadingVisible.length + dispatched < MAX_IN_FLIGHT_TARGET && idleVisible.length > dispatched) {
    scheduleArtworkPump()
  }
}

function scheduleArtworkPump(): void {
  if (disposed || pumpFrameId) return
  if (typeof requestAnimationFrame === 'function') {
    pumpFrameId = requestAnimationFrame(pumpVisibleArtwork)
  } else {
    pumpVisibleArtwork()
  }
}

// 在渲染前先把刚完成的封面转入 Blob 缓存，首帧即用 ObjectURL 直出，杜绝 dataUrl -> blob 二次解码闪动
watch(
  () => props.artwork,
  () => {
    if (ingestReadyArtwork()) {
      storeRevision.value++
    }
    scheduleArtworkPump()
  },
)

watch(
  [
    () => props.active,
    () => props.readAvailable,
    stageReady,
    visibleTiles,
    storeRevision,
  ],
  () => {
    scheduleArtworkPump()
  },
  { immediate: true },
)

interface VisibleRenderItem {
  readonly tile: MosaicTile
  readonly album: LocalAlbumSummary
  readonly identity: string
  readonly traceKey: string | null
  readonly sourceState: NonNullable<LocalAlbumSummary['artworkState']>
  readonly artwork: LocalAlbumArtworkState
  readonly showRetry: boolean
  readonly canRetry: boolean
  readonly subtitle: string
  readonly badge: LocalAlbumBadge | null
  readonly editionCount: number
  readonly titleAttr: string
  readonly ariaLabel: string
}

// 单遍预计算全部可见卡片展示数据：消除模板中每格 14 次 Map 查询与重复 JSON.stringify
const visibleRenderItems = computed<readonly VisibleRenderItem[]>(() => {
  void storeRevision.value
  const map = albumById.value
  const artMap = props.artwork
  const failures = failedImages.value
  const retryCounts = autoRetryAttempts.value
  const dense = isDenseZoom.value
  const canRead = props.readAvailable
  const items: VisibleRenderItem[] = []

  for (const tile of visibleTiles.value) {
    const album = map.get(tile.id)
    if (!album) continue
    const { identity, traceKey } = albumMeta(album)
    const sourceState = artworkCoverage(album)

    // 优先命中常驻持久化封面缓存（IndexedDB / 内存 ObjectURL，永不卸载）
    const cachedUrl = mosaicArtworkStore.get(identity)
    let artwork: LocalAlbumArtworkState
    if (cachedUrl) {
      artwork = stableReadyArtwork(cachedUrl)
    } else {
      const raw = artMap[album.id]
      if (raw?.status === 'ready') {
        const directUrl = raw.grid?.dataUrl ?? raw.dataUrl
        artwork = directUrl ? stableReadyArtwork(directUrl) : missingArtwork
      } else if (raw?.status === 'error') {
        const attempts = retryCounts[identity] ?? 0
        // 仍在自动重试轮次内时平滑显示为加载态，避免误弹“重试封面”
        artwork = attempts < AUTO_RETRY_DELAYS_MS.length ? loadingArtwork : raw
      } else if (raw) {
        artwork = raw
      } else {
        artwork = sourceState === 'missing' ? missingArtwork : idleArtwork
      }
    }

    const failed = failures[album.id]
    const decodeFailed = !!failed && failed.identityKey === identity && failed.src === artwork.dataUrl
    const exhaustedError = !cachedUrl && (artwork.status === 'error' || decodeFailed)
    const showRetry = !dense && exhaustedError
    const canRetry = canRead && artwork.status !== 'loading' && (artwork.canRetry || exhaustedError)

    const subtitle = album.artists.join('、') || localAlbumIdentity(album)
    const badge = localAlbumPrimaryBadge(album)
    const editionCount = props.editionCounts?.[album.id] ?? 1
    items.push({
      tile,
      album,
      identity,
      traceKey,
      sourceState,
      artwork,
      showRetry,
      canRetry,
      subtitle,
      badge,
      editionCount,
      titleAttr: badge ? `${album.title} [${badge.label}] · ${subtitle}` : `${album.title} · ${subtitle}`,
      ariaLabel: `查看 ${album.title}，${localAlbumIdentity(album)}`,
    })
  }
  return items
})

function onImageError(item: VisibleRenderItem, image: DisplayedImageEvent): void {
  if (image.identityKey !== item.identity || image.src !== item.artwork.dataUrl) return
  // 若来自持久化缓存的 Blob 意外损坏，自动失效并静默重拉，无需用户干预
  if (mosaicArtworkStore.has(item.identity)) {
    mosaicArtworkStore.invalidateIdentity(item.identity, item.album.id)
    storeRevision.value++
    scheduleArtworkPump()
    return
  }
  failedImages.value = { ...failedImages.value, [item.album.id]: { identityKey: item.identity, src: image.src } }
  scheduleAutoRetry(item.album, item.identity)
}

function onImageLoad(item: VisibleRenderItem, image: DisplayedImageEvent): void {
  if (image.identityKey !== item.identity || image.src !== item.artwork.dataUrl) return
  if (loadedTiles.size < 20 && !loadedTiles.has(item.identity)) {
    loadedTiles.add(item.identity)
    if (loadedTiles.size === 1 || loadedTiles.size === 20) {
      logLibraryOperation('ui', 'artwork.mosaic-visible', 'complete', {
        count: loadedTiles.size, elapsedMs: firstWallFrame ? performance.now() - firstWallFrame : 0,
      })
    }
  }
  if (failedImages.value[item.album.id]?.identityKey !== image.identityKey) return
  const failures = { ...failedImages.value }
  delete failures[item.album.id]
  failedImages.value = failures
}

function retryArtwork(item: VisibleRenderItem): void {
  if (!item.canRetry) return
  clearAutoRetryTimer(item.identity)
  mosaicArtworkStore.invalidateIdentity(item.identity, item.album.id)
  dispatchedThisWindow.delete(item.identity)
  imageRetries.value = { ...imageRetries.value, [item.album.id]: (imageRetries.value[item.album.id] ?? 0) + 1 }
  const failures = { ...failedImages.value }
  delete failures[item.album.id]
  failedImages.value = failures
  emit('retry-artwork', item.album)
}


function attachStage(el: HTMLElement | null): void {
  resizeObserver?.disconnect()
  resizeObserver = undefined
  if (!el) {
    stageReady.value = false
    return
  }
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 1100, height: 720 }
  if (rect.width >= 40 && rect.height >= 40) {
    centerAtScale(targetScale, true)
    stageReady.value = true
  } else if (typeof ResizeObserver === 'undefined') {
    centerAtScale(targetScale, true)
    stageReady.value = true
  }
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      const currentRect = el.getBoundingClientRect()
      // 进入专辑详情时画廊被 v-show 隐藏（尺寸变为 0×0），必须直接忽略，防止破坏返回时的画布坐标与缩放
      if (currentRect.width < 40 || currentRect.height < 40) return
      if (!stageReady.value) {
        centerAtScale(targetScale, true)
        stageReady.value = true
        return
      }
      const minScale = effectiveMinScale()
      if (targetScale < minScale) {
        targetScale = minScale
        camScale = minScale
      }
      clampTargetToBounds()
      camX = targetX
      camY = targetY
      applyWorldTransform()
      syncViewportSnapshot(true)
    })
    resizeObserver.observe(el)
  }
}

watch(stageEl, el => {
  void nextTick(() => attachStage(el))
})

watch(worldEl, el => {
  if (el) applyWorldTransform()
})

onMounted(() => {
  attachStage(stageEl.value)
  scheduleArtworkPump()
})

onUnmounted(() => {
  disposed = true
  unsubscribeStore()
  clearAllAutoRetryTimers()
  if (animFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(animFrame)
  if (pumpFrameId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pumpFrameId)
  if (snapshotTimer !== undefined) clearTimeout(snapshotTimer)
  resizeObserver?.disconnect()
  // 注意：绝不清空 mosaicArtworkStore，确保切页返回与下次打开秒载全部已存封面、永不卸载
  emit('artwork-window', { visible: [], nearby: [] })
})

function focusAlbum(albumId: string): boolean {
  const button = [...(stageEl.value?.querySelectorAll<HTMLButtonElement>('[data-local-album-id]') ?? [])].find(item => item.dataset.localAlbumId === albumId)
  if (!button) return false
  button.focus({ preventScroll: true })
  return true
}

function refresh(): void {
  const el = stageEl.value
  if (el && typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect()
    if (rect.width < 40 || rect.height < 40) return
  }
  clampTargetToBounds()
  camX = targetX
  camY = targetY
  applyWorldTransform()
  syncViewportSnapshot(true)
  scheduleArtworkPump()
}

defineExpose({ focusAlbum, refresh })
</script>

<template>
  <div v-if="!props.readAvailable" class="empty-state roon-library-state" role="status">
    <i class="bi bi-folder2-open empty-glyph" aria-hidden="true"></i><h3>专辑浏览服务尚未接入</h3><p>请检查媒体处理中心的连接状态。</p>
  </div>
  <div v-else-if="props.initialLoading && !props.albums.length" class="empty-state roon-library-state" role="status"><span class="loading-line"></span><p>正在读取本地专辑…</p></div>
  <div v-else-if="props.error && !props.albums.length" class="empty-state roon-library-state" role="alert">
    <i class="bi bi-folder2-open empty-glyph" aria-hidden="true"></i><h3>本地专辑暂时无法读取</h3><p>{{ props.error }}</p><button type="button" class="secondary-button" @click="emit('retry')">重试读取</button>
  </div>
  <div v-else-if="!props.albums.length" class="empty-state roon-library-state" role="status">
    <i class="bi bi-disc empty-glyph" aria-hidden="true"></i><h3>{{ props.searching || props.filtering ? '没有匹配的专辑' : props.emptyTitle || (props.loaded ? '本地音乐库还没有专辑' : '尚未读取本地专辑') }}</h3>
    <p>{{ props.searching || props.filtering ? (props.hasMore ? '当前已载入页面中没有匹配项，可继续加载后续专辑或切换筛选条件。' : '换一个关键词或筛选条件，查看其他专辑。') : props.emptyCopy || (props.loaded ? '在设置的音乐库中加入目录并完成扫描后，专辑会显示在这里。' : '重新读取后可查看已有专辑。') }}</p>
    <button v-if="!props.loaded" type="button" class="secondary-button" @click="emit('retry')">重新读取</button>
  </div>
  <div
    v-else
    ref="stageEl"
    class="local-album-mosaic-stage"
    :class="{ 'is-dragging': isDragging, 'is-zoomed-in': showStaticCaption, 'is-dense-zoom': isDenseZoom }"
    tabindex="0"
    role="region"
    aria-label="本地专辑多尺寸正方形画廊封面墙"
    @wheel="onWheel"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="endDrag"
    @pointercancel="endDrag"
    @lostpointercapture="endDrag"
    @pointerleave="hoveredAlbumId = null"
    @dblclick="onStageDoubleClick"
    @keydown="onStageKeydown"
  >
    <div ref="worldEl" class="mosaic-world">
      <div
        v-for="item in visibleRenderItems"
        :key="item.tile.id"
        class="mosaic-tile"
        :class="`is-tier-${item.tile.tier}`"
        :style="{ left: `${item.tile.x}px`, top: `${item.tile.y}px`, width: `${item.tile.size}px`, height: `${item.tile.size}px` }"
        @pointerenter="!isDragging && (hoveredAlbumId = item.tile.id)"
        @pointerleave="hoveredAlbumId === item.tile.id && (hoveredAlbumId = null)"
      >
        <button
          type="button"
          class="mosaic-tile-button"
          :data-local-album-id="item.tile.id"
          :title="item.titleAttr"
          :aria-label="item.ariaLabel"
          @click="onTileClick(item.album, $event)"
        >
          <LocalAlbumArtwork
            :key="`${item.tile.id}:${imageRetries[item.tile.id] ?? 0}`"
            class="mosaic-tile-art"
            :artwork="item.artwork"
            :identity-key="item.identity"
            :trace-key="item.traceKey"
            :source-state="item.sourceState"
            :alt="`${item.album.title} 封面`"
            eager
            @image-error="onImageError(item, $event)"
            @image-load="onImageLoad(item, $event)"
          />
          <span v-if="!isDenseZoom && item.badge" class="mosaic-tile-badge" :class="`is-${item.badge.tone}`">{{ item.badge.label }}</span>
          <span v-if="!isDenseZoom && item.editionCount >= 2" class="mosaic-tile-edition-badge">{{ item.editionCount }} 版本</span>
          <span v-if="!isDenseZoom" class="mosaic-tile-caption">
            <strong :title="item.album.title">{{ item.album.title }}</strong>
            <small>{{ item.subtitle }}</small>
          </span>
        </button>
        <button
          v-if="item.showRetry"
          type="button"
          class="secondary-button local-album-cover-action mosaic-cover-action"
          :disabled="!item.canRetry"
          :aria-label="`重试读取 ${item.album.title} 的封面`"
          @click.stop="retryArtwork(item)"
        >重试封面</button>
      </div>
    </div>

    <!-- 全景小缩放时底部居中清晰展示当前指向的专辑名称，避免缩放过小导致贴字模糊或误触 -->
    <div v-if="isDenseZoom && hoveredAlbum && !isDragging" class="mosaic-hover-pill" aria-hidden="true">
      <strong>{{ hoveredAlbum.title }}</strong>
      <span v-if="localAlbumPrimaryBadge(hoveredAlbum)" class="mosaic-pill-badge" :class="`is-${localAlbumPrimaryBadge(hoveredAlbum)!.tone}`">{{ localAlbumPrimaryBadge(hoveredAlbum)!.label }}</span>
      <span v-if="(props.editionCounts?.[hoveredAlbum.id] ?? 0) >= 2" class="mosaic-pill-badge is-master">{{ props.editionCounts![hoveredAlbum.id] }} 版本</span>
      <span>{{ hoveredAlbum.artists.join('、') || localAlbumIdentity(hoveredAlbum) }}</span>
    </div>

    <!-- 右上角极简 Apple Dark 画布控制胶囊 -->
    <div class="mosaic-hud" role="toolbar" aria-label="画廊画布控制">
      <span class="mosaic-hud-count" :title="`当前视口 ${visibleRenderItems.length} 张 · 已本地缓存 ${mosaicArtworkStore.size} 张 / 共 ${Math.max(props.albums.length, props.total)} 张专辑`">{{ visibleRenderItems.length }} / {{ Math.max(props.albums.length, props.total) }}</span>
      <span class="mosaic-hud-sep" aria-hidden="true"></span>
      <button type="button" class="mosaic-hud-btn" aria-label="缩小封面" title="缩小封面 (-)" @click="stepZoom(1 / 1.24)">−</button>
      <button type="button" class="mosaic-hud-zoom" aria-label="复位居中" title="复位居中 (0)" @click="resetCamera">{{ zoomPercent }}%</button>
      <button type="button" class="mosaic-hud-btn" aria-label="放大封面" title="放大封面 (+)" @click="stepZoom(1.24)">＋</button>
      <span class="mosaic-hud-sep" aria-hidden="true"></span>
      <button type="button" class="mosaic-hud-action" title="缩放到最广居中全景" @click="zoomOutToMinCenter">最广</button>
      <button type="button" class="mosaic-hud-action" title="切回常规网格视图" @click="emit('switch-grid')">网格</button>
    </div>
  </div>
</template>

<style scoped>
.local-album-mosaic-stage {
  position: relative;
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-height: 460px;
  overflow: hidden;
  background: #1f1f1f;
  cursor: grab;
  user-select: none;
  touch-action: none;
  outline: none;
}
.local-album-mosaic-stage.is-dragging {
  cursor: grabbing;
}
.mosaic-world {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 0;
  height: 0;
  transform-origin: 0 0;
  will-change: transform;
}
.mosaic-tile {
  position: absolute;
  contain: layout style;
}
.mosaic-tile:hover,
.mosaic-tile:focus-within {
  z-index: 30;
}
.mosaic-tile-button {
  position: relative;
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  margin: 0;
  border: 0;
  border-radius: 0 !important;
  overflow: hidden;
  background: #252528;
  color: #ffffff;
  cursor: inherit;
  text-align: left;
  box-shadow: inset 0 0 0 0.5px rgba(255, 255, 255, 0.08), 0 4px 14px rgba(0, 0, 0, 0.28);
  transition: transform 180ms cubic-bezier(0.23, 1, 0.32, 1), box-shadow 180ms ease;
}
.local-album-mosaic-stage:not(.is-dragging) .mosaic-tile-button:hover {
  transform: scale(1.035);
  box-shadow: 0 14px 34px rgba(0, 0, 0, 0.68), 0 0 0 1px rgba(255, 255, 255, 0.34);
}
.local-album-mosaic-stage.is-dense-zoom:not(.is-dragging) .mosaic-tile-button:hover {
  transform: scale(1.08);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.72), 0 0 0 2px rgba(250, 45, 72, 0.92);
}
.mosaic-tile-button:focus-visible {
  outline: 2px solid #fa2d48;
  outline-offset: -2px;
}
.mosaic-tile-art {
  width: 100%;
  height: 100%;
  display: block;
  background: #252528;
  border-radius: 0 !important;
}
.mosaic-tile-art :deep(.safe-artwork),
.mosaic-tile-art :deep(.local-album-artwork),
.mosaic-tile-art :deep(.local-album-safe-artwork),
.mosaic-tile-art :deep(img) {
  width: 100%;
  height: 100%;
  border-radius: 0 !important;
  object-fit: cover;
  display: block;
  image-rendering: auto;
  -webkit-user-drag: none;
  pointer-events: none;
}
.mosaic-tile-art.is-loading::after {
  border-radius: 0 !important;
}
.mosaic-tile-art :deep(.local-album-artwork-error) {
  border-radius: 0;
  right: 0;
  bottom: 0;
  left: 0;
  border: 0;
  background: rgba(20, 20, 24, 0.78);
  font-size: 10px;
  padding: 3px 5px;
}
.local-album-mosaic-stage.is-dense-zoom .mosaic-tile-art :deep(.local-album-artwork-error) {
  display: none;
}
.mosaic-tile-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 3;
  max-width: calc(100% - 12px);
  padding: 1.5px 6px;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  pointer-events: none;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.42);
}
.mosaic-tile-badge.is-master, .mosaic-pill-badge.is-master { background: rgba(34, 26, 12, 0.84); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.42); }
.mosaic-tile-badge.is-dsd, .mosaic-pill-badge.is-dsd { background: rgba(28, 22, 48, 0.86); color: #d1c4ff; border: 1px solid rgba(192, 174, 255, 0.42); }
.mosaic-tile-badge.is-hires, .mosaic-pill-badge.is-hires { background: rgba(24, 30, 38, 0.82); color: #9fd8ff; border: 1px solid rgba(140, 206, 255, 0.36); }
.mosaic-tile-badge.is-whole-disc-split, .mosaic-pill-badge.is-whole-disc-split { background: rgba(22, 34, 38, 0.86); color: #a7e4d4; border: 1px solid rgba(130, 222, 198, 0.38); }
.mosaic-tile-badge.is-whole-disc-unsplit, .mosaic-pill-badge.is-whole-disc-unsplit { background: rgba(54, 28, 16, 0.9); color: #ffb98a; border: 1px solid rgba(255, 168, 112, 0.48); }
.mosaic-pill-badge { padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600; flex-shrink: 0; }
.mosaic-tile-edition-badge { position: absolute; top: 6px; right: 6px; z-index: 3; padding: 1.5px 6px; border-radius: 4px; font-size: 9.5px; font-weight: 600; line-height: 1.4; white-space: nowrap; background: rgba(24, 20, 12, 0.86); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.46); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); pointer-events: none; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.42); }
.mosaic-tile-caption {
  position: absolute;
  inset: auto 0 0 0;
  z-index: 3;
  display: grid;
  gap: 1px;
  padding: 22px 8px 7px;
  background: linear-gradient(180deg, rgba(16, 16, 18, 0) 0%, rgba(16, 16, 18, 0.72) 48%, rgba(12, 12, 14, 0.94) 100%);
  opacity: 0;
  transform: translateY(4px);
  pointer-events: none;
  transition: opacity 150ms ease, transform 170ms cubic-bezier(0.23, 1, 0.32, 1);
}
.mosaic-tile-caption strong {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.25;
  color: #ffffff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mosaic-tile-caption small {
  font-size: 10.5px;
  color: rgba(235, 235, 245, 0.74);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.local-album-mosaic-stage:not(.is-dragging) .mosaic-tile:hover .mosaic-tile-caption,
.mosaic-tile:focus-within .mosaic-tile-caption,
.local-album-mosaic-stage.is-zoomed-in .mosaic-tile-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 3;
  max-width: calc(100% - 12px);
  padding: 1.5px 6px;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  pointer-events: none;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.42);
}
.mosaic-tile-badge.is-master, .mosaic-pill-badge.is-master { background: rgba(34, 26, 12, 0.84); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.42); }
.mosaic-tile-badge.is-dsd, .mosaic-pill-badge.is-dsd { background: rgba(28, 22, 48, 0.86); color: #d1c4ff; border: 1px solid rgba(192, 174, 255, 0.42); }
.mosaic-tile-badge.is-hires, .mosaic-pill-badge.is-hires { background: rgba(24, 30, 38, 0.82); color: #9fd8ff; border: 1px solid rgba(140, 206, 255, 0.36); }
.mosaic-tile-badge.is-whole-disc-split, .mosaic-pill-badge.is-whole-disc-split { background: rgba(22, 34, 38, 0.86); color: #a7e4d4; border: 1px solid rgba(130, 222, 198, 0.38); }
.mosaic-tile-badge.is-whole-disc-unsplit, .mosaic-pill-badge.is-whole-disc-unsplit { background: rgba(54, 28, 16, 0.9); color: #ffb98a; border: 1px solid rgba(255, 168, 112, 0.48); }
.mosaic-pill-badge { padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600; flex-shrink: 0; }
.mosaic-tile-edition-badge { position: absolute; top: 6px; right: 6px; z-index: 3; padding: 1.5px 6px; border-radius: 4px; font-size: 9.5px; font-weight: 600; line-height: 1.4; white-space: nowrap; background: rgba(24, 20, 12, 0.86); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.46); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); pointer-events: none; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.42); }
.mosaic-tile-caption {
  opacity: 1;
  transform: translateY(0);
}
.mosaic-cover-action {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 4;
  min-height: 24px !important;
  min-width: 0 !important;
  padding: 2px 8px;
  border-radius: 4px;
  font-size: 10.5px;
  background: rgba(24, 24, 28, 0.86) !important;
  border: 1px solid rgba(255, 255, 255, 0.18) !important;
  color: #ffffff !important;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  opacity: 0;
  transition: opacity 140ms ease, background-color 140ms ease;
}
.mosaic-tile:hover .mosaic-cover-action,
.mosaic-tile:focus-within .mosaic-cover-action {
  opacity: 1;
}
.mosaic-cover-action:hover {
  background: rgba(48, 48, 54, 0.96) !important;
}

/* 全景缩放底部悬浮专辑信息提示胶囊 */
.mosaic-hover-pill {
  position: absolute;
  left: 50%;
  bottom: 92px;
  z-index: 38;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  max-width: min(520px, calc(100% - 48px));
  padding: 6px 14px;
  border-radius: 999px;
  background: rgba(28, 28, 32, 0.88);
  border: 1px solid rgba(255, 255, 255, 0.14);
  backdrop-filter: blur(20px) saturate(180%);
  -webkit-backdrop-filter: blur(20px) saturate(180%);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.52);
  pointer-events: none;
}
.mosaic-hover-pill strong {
  font-size: 12.5px;
  font-weight: 600;
  color: #ffffff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mosaic-hover-pill span {
  font-size: 11.5px;
  color: rgba(235, 235, 245, 0.68);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 右上角极简控制条 */
.mosaic-hud {
  position: absolute;
  top: 12px;
  right: 16px;
  z-index: 40;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px 8px;
  border-radius: 999px;
  background: rgba(30, 30, 34, 0.82);
  border: 1px solid rgba(255, 255, 255, 0.13);
  backdrop-filter: blur(22px) saturate(180%);
  -webkit-backdrop-filter: blur(22px) saturate(180%);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.48);
}
.mosaic-hud-count {
  padding: 0 6px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: rgba(235, 235, 245, 0.64);
}
.mosaic-hud button {
  min-height: 26px !important;
  min-width: 0 !important;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: rgba(255, 255, 255, 0.88);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
.mosaic-hud button:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #ffffff;
}
.mosaic-hud-btn {
  width: 26px;
  height: 26px;
  padding: 0;
  display: grid;
  place-items: center;
  font-size: 14px;
}
.mosaic-hud-zoom {
  min-width: 44px !important;
  padding: 0 6px;
  font-variant-numeric: tabular-nums;
  color: rgba(235, 235, 245, 0.76) !important;
}
.mosaic-hud-action {
  padding: 0 9px;
}
.mosaic-hud-sep {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: rgba(255, 255, 255, 0.12);
}

@media (prefers-reduced-motion: reduce) {
  .mosaic-tile-button,
  .mosaic-tile-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 3;
  max-width: calc(100% - 12px);
  padding: 1.5px 6px;
  border-radius: 4px;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  pointer-events: none;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.42);
}
.mosaic-tile-badge.is-master, .mosaic-pill-badge.is-master { background: rgba(34, 26, 12, 0.84); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.42); }
.mosaic-tile-badge.is-dsd, .mosaic-pill-badge.is-dsd { background: rgba(28, 22, 48, 0.86); color: #d1c4ff; border: 1px solid rgba(192, 174, 255, 0.42); }
.mosaic-tile-badge.is-hires, .mosaic-pill-badge.is-hires { background: rgba(24, 30, 38, 0.82); color: #9fd8ff; border: 1px solid rgba(140, 206, 255, 0.36); }
.mosaic-tile-badge.is-whole-disc-split, .mosaic-pill-badge.is-whole-disc-split { background: rgba(22, 34, 38, 0.86); color: #a7e4d4; border: 1px solid rgba(130, 222, 198, 0.38); }
.mosaic-tile-badge.is-whole-disc-unsplit, .mosaic-pill-badge.is-whole-disc-unsplit { background: rgba(54, 28, 16, 0.9); color: #ffb98a; border: 1px solid rgba(255, 168, 112, 0.48); }
.mosaic-pill-badge { padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600; flex-shrink: 0; }
.mosaic-tile-edition-badge { position: absolute; top: 6px; right: 6px; z-index: 3; padding: 1.5px 6px; border-radius: 4px; font-size: 9.5px; font-weight: 600; line-height: 1.4; white-space: nowrap; background: rgba(24, 20, 12, 0.86); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.46); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); pointer-events: none; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.42); }
.mosaic-tile-caption {
    transition: none !important;
  }
}
</style>
