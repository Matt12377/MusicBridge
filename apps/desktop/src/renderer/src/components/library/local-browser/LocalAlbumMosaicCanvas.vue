<script setup lang="ts">
import { desktopArtworkKey } from '../../../../../../../../packages/bridge-core/src/shared/desktop-artwork-trace.js'
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { LocalAlbumArtworkInvalidation, LocalAlbumArtworkState, LocalAlbumArtworkWindow, LocalAlbumSummary } from '../../../composables/application/local-library-browser/types.js'
import { createGridArtworkCache, GRID_ARTWORK_DECODED_BYTES, type GridArtworkSource } from '../../../composables/application/local-library-browser/grid-artwork-cache.js'
import LocalAlbumArtwork from './LocalAlbumArtwork.vue'
import { albumArtworkDrop, localAlbumIdentity, localAlbumWorkbenchRequest, type LocalAlbumWorkbenchRequest } from './presentation.js'
import { IncrementalMosaicPacker, queryMosaicViewport, type MosaicLayoutResult, type MosaicTile } from './mosaicLayout.js'

const props = withDefaults(defineProps<{
  albums: readonly LocalAlbumSummary[]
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
  managementAvailable?: boolean
  showManagementActions?: boolean
  emptyTitle?: string
  emptyCopy?: string
  scopeKey?: string
}>(), {
  active: true, loaded: false, initialLoading: false, refreshing: false, reconciling: false, loadingMore: false, hasMore: false,
  total: 0, error: '', loadMoreError: '', searching: false, filtering: false,
  readAvailable: true, managementAvailable: true, showManagementActions: false, scopeKey: '',
})

const emit = defineEmits<{
  select: [album: LocalAlbumSummary, event: MouseEvent]
  retry: []
  'load-more': []
  'ensure-artwork': [album: LocalAlbumSummary]
  'artwork-window': [window: LocalAlbumArtworkWindow]
  'retry-artwork': [album: LocalAlbumSummary]
  workbench: [request: LocalAlbumWorkbenchRequest]
  'switch-grid': []
}>()

const MIN_SCALE = 0.24
const MAX_SCALE = 2.4
const DEFAULT_SCALE = 0.92
const DRAG_THRESHOLD = 5

const stageEl = ref<HTMLElement | null>(null)
const worldEl = ref<HTMLElement | null>(null)
const isDragging = ref(false)
const hasInteracted = ref(false)
const zoomPercent = ref(Math.round(DEFAULT_SCALE * 100))

// 增量画廊排布器（同前缀追加分页时已有坐标零跳动）
const packer = new IncrementalMosaicPacker()
const layout = shallowRef<MosaicLayoutResult>({ tiles: [], bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 } })
const albumById = computed(() => new Map(props.albums.map(album => [album.id, album])))

function artworkCoverage(album: LocalAlbumSummary): NonNullable<LocalAlbumSummary['artworkState']> {
  return album.artworkState ?? (album.artworkAvailable ? 'available' : 'missing')
}

watch(
  () => props.albums,
  albums => {
    layout.value = packer.sync(albums.map(album => ({
      id: album.id,
      hasArtwork: artworkCoverage(album) !== 'missing',
    })))
    syncViewportSnapshot(true)
    void nextTick(maybeRequestMore)
  },
  { immediate: true },
)

// 相机物理状态（GPU transform 直出，零整树重排）
let camX = 0
let camY = -18
let camScale = DEFAULT_SCALE
let targetX = camX
let targetY = camY
let targetScale = camScale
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

// 视口虚拟裁剪快照（在拖动/缩放时节流同步，停稳立即刷满）
const viewportSnapshot = ref({ x: camX, y: camY, scale: camScale, width: 1100, height: 720 })
let snapshotTimer: ReturnType<typeof setTimeout> | undefined
let lastSnapshotAt = 0
let resizeObserver: ResizeObserver | undefined

function stageSize(): { width: number; height: number } {
  const el = stageEl.value
  if (!el || typeof el.getBoundingClientRect !== 'function') return { width: 1100, height: 720 }
  const rect = el.getBoundingClientRect()
  return {
    width: rect.width > 0 ? rect.width : 1100,
    height: rect.height > 0 ? rect.height : 720,
  }
}

function applyWorldTransform(): void {
  const el = worldEl.value
  if (!el) return
  el.style.transform = `translate3d(calc(50% + ${camX.toFixed(1)}px), calc(50% + ${camY.toFixed(1)}px), 0) scale(${camScale.toFixed(4)})`
  const pct = Math.round(camScale * 100)
  if (zoomPercent.value !== pct) zoomPercent.value = pct
}

function clampTargetToBounds(): void {
  const b = layout.value.bounds
  if (b.width <= 0 || b.height <= 0) return
  const { width, height } = stageSize()
  // 允许把最边缘专辑轻松拖到视口中心附近，同时留出底部播放器净空，不至于拖丢到虚空
  const padX = Math.max(140, width * 0.22)
  const padTop = Math.max(110, height * 0.18)
  const padBottom = Math.max(170, height * 0.28)
  const minPanX = -b.maxX * targetScale - width / 2 + padX
  const maxPanX = -b.minX * targetScale + width / 2 - padX
  const minPanY = -b.maxY * targetScale - height / 2 + padTop
  const maxPanY = -b.minY * targetScale + height / 2 - padBottom
  if (minPanX <= maxPanX) targetX = Math.min(maxPanX, Math.max(minPanX, targetX))
  else targetX = -(b.minX + b.maxX) * 0.5 * targetScale
  if (minPanY <= maxPanY) targetY = Math.min(maxPanY, Math.max(minPanY, targetY))
  else targetY = -(b.minY + b.maxY) * 0.5 * targetScale - 18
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
    viewportSnapshot.value = { x: camX, y: camY, scale: camScale, width, height }
  }
  if (immediate || now - lastSnapshotAt >= 75) {
    flush()
  } else if (snapshotTimer === undefined) {
    snapshotTimer = setTimeout(flush, 75)
  }
}

function stepCamera(now: number): void {
  animFrame = 0
  if (disposed) return
  const dt = lastFrameTime > 0 ? Math.min(0.04, Math.max(0.004, (now - lastFrameTime) / 1000)) : 0.016
  lastFrameTime = now

  let moving = false
  if (!isDragging.value) {
    // 惯性滑行衰减
    if (Math.hypot(velX, velY) > 12) {
      targetX += velX * dt
      targetY += velY * dt
      const friction = Math.pow(0.915, dt * 60)
      velX *= friction
      velY *= friction
      clampTargetToBounds()
      moving = true
    } else {
      velX = 0
      velY = 0
    }
  }

  // 平滑相机跟随（滚轮缩放 / 复位 / 边界回弹）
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
    maybeRequestMore()
  }
}

function kickCamera(): void {
  if (!animFrame && typeof requestAnimationFrame === 'function') {
    lastFrameTime = typeof performance !== 'undefined' ? performance.now() : 0
    animFrame = requestAnimationFrame(stepCamera)
  }
}

function zoomAroundPoint(nextScale: number, focalX: number, focalY: number): void {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale))
  if (Math.abs(clamped - targetScale) < 0.0005) return
  const ratio = clamped / targetScale
  targetX = focalX - (focalX - targetX) * ratio
  targetY = focalY - (focalY - targetY) * ratio
  targetScale = clamped
  velX = 0
  velY = 0
  clampTargetToBounds()
  hasInteracted.value = true
  kickCamera()
}

function onWheel(event: WheelEvent): void {
  const el = stageEl.value
  if (!el) return
  event.preventDefault()
  const rect = el.getBoundingClientRect()
  const focalX = event.clientX - (rect.left + rect.width / 2)
  const focalY = event.clientY - (rect.top + rect.height / 2)
  const deltaY = event.deltaMode === 1 ? event.deltaY * 18 : event.deltaMode === 2 ? event.deltaY * 240 : event.deltaY
  // 触控板捏合（ctrlKey）与鼠标滚轮均平滑缩放画布
  const sensitivity = event.ctrlKey ? 0.011 : 0.0022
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
    hasInteracted.value = true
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

  // 平滑速度用于释放后的惯性滑行
  const instVx = Math.max(-2400, Math.min(2400, dx / dt))
  const instVy = Math.max(-2400, Math.min(2400, dy / dt))
  velX = velX * 0.55 + instVx * 0.45
  velY = velY * 0.55 + instVy * 0.45

  applyWorldTransform()
  syncViewportSnapshot(false)
}

function endDrag(event: PointerEvent): void {
  if (!pointerDown || event.pointerId !== pointerId) return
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
    kickCamera()
  }
}

function resetCamera(): void {
  velX = 0
  velY = 0
  targetX = 0
  targetY = -18
  targetScale = DEFAULT_SCALE
  clampTargetToBounds()
  kickCamera()
}

function fitAllCamera(): void {
  const b = layout.value.bounds
  if (b.width <= 0 || b.height <= 0) {
    resetCamera()
    return
  }
  const { width, height } = stageSize()
  const usableW = Math.max(240, width - 84)
  const usableH = Math.max(220, height - 150)
  const fitScale = Math.min(1.05, Math.max(MIN_SCALE, Math.min(usableW / b.width, usableH / b.height)))
  velX = 0
  velY = 0
  targetScale = fitScale
  targetX = -(b.minX + b.maxX) * 0.5 * fitScale
  targetY = -(b.minY + b.maxY) * 0.5 * fitScale - 24
  hasInteracted.value = true
  kickCamera()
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
  emit('select', album, event)
}

// 筛选切换时平滑回到中心
watch(() => props.scopeKey, () => {
  resetCamera()
})

// 视口裁剪：仅挂载屏幕内及近邻预取专辑
const visibleSlice = computed(() => {
  const snap = viewportSnapshot.value
  const safeScale = Math.max(MIN_SCALE, snap.scale)
  const halfW = snap.width / 2
  const halfH = snap.height / 2
  const rect = {
    minX: (-halfW - snap.x) / safeScale,
    maxX: (halfW - snap.x) / safeScale,
    minY: (-halfH - snap.y) / safeScale,
    maxY: (halfH - snap.y) / safeScale,
  }
  const overscan = Math.min(540, 280 / safeScale)
  return queryMosaicViewport(layout.value.tiles, rect, overscan, 120, 48)
})

const renderedTiles = computed<readonly MosaicTile[]>(() => [
  ...visibleSlice.value.visible,
  ...visibleSlice.value.nearby,
])

const showStaticCaption = computed(() => viewportSnapshot.value.scale >= 1.24)

// 自动分页载入：当画布缩小或拖近已载入边界时自动继续加载后续专辑
let automaticPageRequest: string | null = null
function requestMore(manual = false): void {
  if (
    disposed || !props.active || !props.readAvailable || !props.loaded || !props.hasMore ||
    props.initialLoading || props.refreshing || props.loadingMore || (!manual && !!props.loadMoreError)
  ) return
  const boundary = JSON.stringify([
    props.albums.length,
    props.albums[0] && requestIdentity(props.albums[0]),
    props.albums.at(-1) && requestIdentity(props.albums.at(-1)!),
  ])
  if (!manual && automaticPageRequest === boundary) return
  automaticPageRequest = boundary
  emit('load-more')
}

function maybeRequestMore(): void {
  if (!props.hasMore || !props.albums.length) return
  const snap = viewportSnapshot.value
  const safeScale = Math.max(MIN_SCALE, snap.scale)
  const b = layout.value.bounds
  const viewMinX = (-snap.width / 2 - snap.x) / safeScale
  const viewMaxX = (snap.width / 2 - snap.x) / safeScale
  const viewMinY = (-snap.height / 2 - snap.y) / safeScale
  const viewMaxY = (snap.height / 2 - snap.y) / safeScale
  const margin = 320 / safeScale
  const nearEdge =
    viewMinX <= b.minX + margin ||
    viewMaxX >= b.maxX - margin ||
    viewMinY <= b.minY + margin ||
    viewMaxY >= b.maxY - margin
  if (nearEdge) requestMore()
}

watch(
  () => [props.active, props.readAvailable, props.loaded, props.hasMore, props.initialLoading, props.refreshing, props.loadingMore, props.loadMoreError, props.albums.length, viewportSnapshot.value],
  () => {
    if (!props.active || !props.readAvailable || props.initialLoading || props.refreshing) automaticPageRequest = null
    maybeRequestMore()
  },
)

// 封面加载窗口与内存预算缓存（与 LocalAlbumGrid 共享同一安全合同）
const thumbnailRevision = ref(0)
const thumbnails = createGridArtworkCache({ onChange: () => { thumbnailRevision.value++ } })
type DisplayedImageEvent = Readonly<{ identityKey: string | undefined; src: string }>
const failedImages = ref<Record<string, { identityKey: string; src: string }>>({})
const imageRetries = ref<Record<string, number>>({})
const automaticRequests = ref(new Map<string, { identity: string; observed: boolean; priority: number; failed: boolean }>())
let observedInvalidationEpoch = 0
const idleArtwork: LocalAlbumArtworkState = { status: 'idle', dataUrl: null, error: '', canRetry: false }

function artworkFor(album: LocalAlbumSummary): LocalAlbumArtworkState {
  return props.artwork[album.id] ?? idleArtwork
}
function requestIdentity(album: LocalAlbumSummary): string {
  return JSON.stringify([album.id, album.rootId, album.editionId, album.representativeTrackId, album.revision])
}
function persistentGrid(image: LocalAlbumArtworkState): LocalAlbumArtworkState['grid'] {
  return image.grid && [image.grid.width, image.grid.height].every(value => Number.isSafeInteger(value) && value > 0 && value <= 512) ? image.grid : undefined
}

const artworkWindow = computed<LocalAlbumArtworkWindow>(() => {
  if (!props.active || !props.readAvailable) return { visible: [], nearby: [] }
  const map = albumById.value
  const visible: LocalAlbumSummary[] = []
  for (const tile of visibleSlice.value.visible) {
    const album = map.get(tile.id)
    if (album) visible.push(album)
    if (visible.length >= 120) break
  }
  const nearby: LocalAlbumSummary[] = []
  for (const tile of visibleSlice.value.nearby) {
    const album = map.get(tile.id)
    if (album) nearby.push(album)
    if (visible.length + nearby.length >= 128) break
  }
  return { visible, nearby }
})

const thumbnailDimension = computed(() => {
  const maxPx = 280 * Math.max(0.5, viewportSnapshot.value.scale) * (typeof window === 'undefined' ? 2 : Math.max(1, window.devicePixelRatio || 1))
  return [128, 256, 384, 512].find(size => size >= maxPx) ?? 512
})

const displayPlan = ref<{ routes: ReadonlyMap<string, number>; dimension: number }>({ routes: new Map(), dimension: 384 })
watch(
  () => JSON.stringify([thumbnailDimension.value, ...renderedTiles.value.map(tile => tile.id)]),
  () => {
    const map = albumById.value
    const entries = renderedTiles.value.map(tile => map.get(tile.id)).filter((item): item is LocalAlbumSummary => !!item)
    const visibleIds = new Set(visibleSlice.value.visible.map(tile => tile.id))
    const previous = displayPlan.value.routes
    const dimension = [512, 384, 256, 128].find(size => size <= thumbnailDimension.value && size * size * 4 * Math.max(1, entries.length) <= GRID_ARTWORK_DECODED_BYTES) ?? 128
    const fallbackBytes = dimension * dimension * 4
    const routes = new Map<string, number>()
    let remaining = GRID_ARTWORK_DECODED_BYTES - fallbackBytes * entries.length
    const candidates = entries.map(item => {
      const image = artworkFor(item)
      const source = persistentGrid(image)
      const identity = requestIdentity(item)
      const bytes = source ? source.width * source.height * 4 : 512 * 512 * 4
      return { item, identity, bytes, eligible: !!source || image.status === 'idle' || image.status === 'loading' }
    }).sort((left, right) =>
      Number(left.bytes > fallbackBytes) - Number(right.bytes > fallbackBytes) ||
      Number(visibleIds.has(right.item.id)) - Number(visibleIds.has(left.item.id)) ||
      Number((previous.get(right.identity) ?? 0) > 0) - Number((previous.get(left.identity) ?? 0) > 0),
    )
    for (const candidate of candidates) {
      const cost = candidate.bytes - fallbackBytes
      if (candidate.eligible && cost <= remaining) {
        routes.set(candidate.identity, candidate.bytes)
        remaining -= cost
      } else {
        routes.set(candidate.identity, 0)
      }
    }
    displayPlan.value = { routes, dimension }
  },
  { immediate: true },
)

const directGridAlbums = computed<ReadonlySet<string>>(() => {
  const map = albumById.value
  const ids = new Set<string>()
  for (const tile of renderedTiles.value) {
    const item = map.get(tile.id)
    if (!item) continue
    const source = persistentGrid(artworkFor(item))
    const reservation = displayPlan.value.routes.get(requestIdentity(item)) ?? 0
    if (source && source.width * source.height * 4 <= reservation) ids.add(item.id)
  }
  return ids
})

function displayedArtworkFor(album: LocalAlbumSummary): LocalAlbumArtworkState {
  void thumbnailRevision.value
  const original = artworkFor(album)
  if (original.grid && directGridAlbums.value.has(album.id)) return { ...original, dataUrl: original.grid.dataUrl }
  if (original.status !== 'ready' || !(original.grid?.dataUrl ?? original.dataUrl) || !(original.grid ?? original.display)) return original
  const thumbnail = thumbnails.get(requestIdentity(album))
  return thumbnail.status === 'ready'
    ? { ...original, dataUrl: thumbnail.dataUrl }
    : thumbnail.status === 'error'
      ? { status: 'error', dataUrl: null, error: '封面展示暂时失败，可重试。', canRetry: true }
      : { status: 'loading', dataUrl: null, error: '', canRetry: false }
}

function syncThumbnails(): void {
  if (!props.readAvailable) { thumbnails.setWindow([]); return }
  if (!props.active) return
  const map = albumById.value
  const visibleIds = new Set(visibleSlice.value.visible.map(tile => tile.id))
  const sources: GridArtworkSource[] = []
  let reserved = 0
  let fallbackSlots = 0
  for (const tile of renderedTiles.value) {
    const album = map.get(tile.id)
    if (!album) continue
    const image = artworkFor(album)
    const reservation = displayPlan.value.routes.get(requestIdentity(album)) ?? 0
    if (reservation && (directGridAlbums.value.has(album.id) || image.status === 'idle' || image.status === 'loading')) reserved += reservation
    else fallbackSlots++
    if (image.status !== 'ready' || directGridAlbums.value.has(album.id)) continue
    const source = image.grid ?? (image.display && image.dataUrl ? { ...image.display, dataUrl: image.dataUrl } : null)
    if (source) sources.push({ identity: requestIdentity(album), dataUrl: source.dataUrl, display: source, visible: visibleIds.has(album.id) })
  }
  thumbnails.setWindow(sources, displayPlan.value.dimension, fallbackSlots, Math.max(0, GRID_ARTWORK_DECODED_BYTES - reserved))
}

watch(
  () => [
    props.active,
    props.readAvailable,
    props.artworkInvalidation?.epoch ?? 0,
    displayPlan.value,
    ...renderedTiles.value.map(tile => {
      const album = albumById.value.get(tile.id)
      if (!album) return tile.id
      const art = artworkFor(album)
      return `${requestIdentity(album)}:${art.status}:${art.display?.sha256 ?? ''}:${art.grid?.sha256 ?? ''}`
    }),
  ],
  syncThumbnails,
  { immediate: true },
)

function hasImageError(album: LocalAlbumSummary): boolean {
  const image = artworkFor(album)
  const displayed = displayedArtworkFor(album)
  const failed = failedImages.value[album.id]
  return displayed.status === 'error' || image.status === 'error' ||
    (!!failed && failed.identityKey === requestIdentity(album) && failed.src === displayed.dataUrl)
}
function needsExplicitRetry(album: LocalAlbumSummary): boolean {
  const request = automaticRequests.value.get(album.id)
  return props.active && artworkCoverage(album) !== 'missing' && artworkFor(album).status === 'idle' &&
    request?.identity === requestIdentity(album) && request?.observed === true
}
function canRetryArtwork(album: LocalAlbumSummary): boolean {
  const image = displayedArtworkFor(album)
  return props.readAvailable && image.status !== 'loading' && (image.canRetry || needsExplicitRetry(album) || hasImageError(album))
}
function currentImageEvent(album: LocalAlbumSummary, image: DisplayedImageEvent): boolean {
  return image.identityKey === requestIdentity(album) && image.src === displayedArtworkFor(album).dataUrl
}
function onImageError(album: LocalAlbumSummary, image: DisplayedImageEvent): void {
  if (!currentImageEvent(album, image)) return
  failedImages.value = { ...failedImages.value, [album.id]: { identityKey: requestIdentity(album), src: image.src } }
}
function onImageLoad(album: LocalAlbumSummary, image: DisplayedImageEvent): void {
  if (!currentImageEvent(album, image) || failedImages.value[album.id]?.identityKey !== image.identityKey) return
  const failures = { ...failedImages.value }
  delete failures[album.id]
  failedImages.value = failures
}
function retryArtwork(album: LocalAlbumSummary): void {
  if (!canRetryArtwork(album)) return
  imageRetries.value = { ...imageRetries.value, [album.id]: (imageRetries.value[album.id] ?? 0) + 1 }
  const failures = { ...failedImages.value }
  delete failures[album.id]
  failedImages.value = failures
  const original = artworkFor(album)
  if (original.status === 'ready' && original.dataUrl && original.display) {
    thumbnails.retry(requestIdentity(album))
    syncThumbnails()
    return
  }
  emit('retry-artwork', album)
}
function requestWorkbench(request: LocalAlbumWorkbenchRequest): void {
  if (!props.managementAvailable || (!props.showManagementActions && request.action !== 'artwork')) return
  emit('workbench', request)
}

watch(
  () => [
    props.active,
    props.readAvailable,
    props.artworkInvalidation?.epoch ?? 0,
    ...artworkWindow.value.visible.map(item => `visible:${requestIdentity(item)}:${props.artwork[item.id]?.status ?? 'idle'}`),
    ...artworkWindow.value.nearby.map(item => `nearby:${requestIdentity(item)}:${props.artwork[item.id]?.status ?? 'idle'}`),
  ],
  () => {
    const win = artworkWindow.value
    const interested = [...win.visible, ...win.nearby]
    const visibleIds = new Set(interested.map(item => item.id))
    const actuallyVisible = new Set(win.visible.map(item => item.id))
    const next = new Map(automaticRequests.value)
    const pending: LocalAlbumSummary[] = []
    let changed = false
    for (const id of next.keys()) if (!visibleIds.has(id)) { next.delete(id); changed = true }
    const invalidation = props.artworkInvalidation
    if (invalidation && invalidation.epoch !== observedInvalidationEpoch) {
      observedInvalidationEpoch = invalidation.epoch
      if (invalidation.albumKey === null) { changed ||= next.size > 0; next.clear() }
      else changed = next.delete(invalidation.albumKey) || changed
    }
    for (const item of interested) {
      const identity = requestIdentity(item)
      const previous = next.get(item.id)
      const status = artworkFor(item).status
      const observed = status !== 'idle'
      const priority = actuallyVisible.has(item.id) ? 0 : 1
      if (previous && previous.identity === identity) {
        const failed = status === 'error' ? true : status === 'ready' || status === 'missing' ? false : previous.failed
        if (previous.priority === 1 && priority === 0 && !failed && !hasImageError(item) && (status === 'idle' || status === 'ready')) pending.push(item)
        if (priority !== previous.priority || failed !== previous.failed || (observed && !previous.observed)) {
          next.set(item.id, { identity, observed: previous.observed || observed, priority, failed })
          changed = true
        }
        continue
      }
      next.set(item.id, { identity, observed, priority, failed: status === 'error' })
      changed = true
      if (status === 'idle' || status === 'ready' || status === 'missing') pending.push(item)
    }
    if (changed) automaticRequests.value = next
    emit('artwork-window', win)
    for (const item of pending) emit('ensure-artwork', item)
  },
  { immediate: true },
)

function attachStage(el: HTMLElement | null): void {
  resizeObserver?.disconnect()
  resizeObserver = undefined
  if (!el) return
  clampTargetToBounds()
  applyWorldTransform()
  syncViewportSnapshot(true)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      clampTargetToBounds()
      applyWorldTransform()
      syncViewportSnapshot(true)
    })
    resizeObserver.observe(el)
  }
  maybeRequestMore()
}

watch(stageEl, el => {
  void nextTick(() => attachStage(el))
})

watch(worldEl, el => {
  if (el) applyWorldTransform()
})

onMounted(() => {
  attachStage(stageEl.value)
})

onUnmounted(() => {
  disposed = true
  if (animFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(animFrame)
  if (snapshotTimer !== undefined) clearTimeout(snapshotTimer)
  resizeObserver?.disconnect()
  thumbnails.dispose()
  emit('artwork-window', { visible: [], nearby: [] })
})

function focusAlbum(albumId: string): boolean {
  const button = [...(stageEl.value?.querySelectorAll<HTMLButtonElement>('[data-local-album-id]') ?? [])].find(item => item.dataset.localAlbumId === albumId)
  if (!button) return false
  button.focus({ preventScroll: true })
  return true
}

function refresh(): void {
  applyWorldTransform()
  syncViewportSnapshot(true)
}

defineExpose({ focusAlbum, refresh })
</script>

<template>
  <div v-if="!props.readAvailable" class="empty-state roon-library-state" role="status">
    <i class="bi bi-folder2-open empty-glyph" aria-hidden="true"></i><h3>专辑浏览服务尚未接入</h3><p>可在整理工作台继续查看现有本地音乐功能。</p>
  </div>
  <div v-else-if="props.initialLoading && !props.albums.length" class="empty-state roon-library-state" role="status"><span class="loading-line"></span><p>正在读取本地专辑…</p></div>
  <div v-else-if="props.error && !props.albums.length" class="empty-state roon-library-state" role="alert">
    <i class="bi bi-folder2-open empty-glyph" aria-hidden="true"></i><h3>本地专辑暂时无法读取</h3><p>{{ props.error }}</p><button type="button" class="secondary-button" @click="emit('retry')">重试读取</button>
  </div>
  <div v-else-if="!props.albums.length" class="empty-state roon-library-state" role="status">
    <i class="bi bi-disc empty-glyph" aria-hidden="true"></i><h3>{{ props.searching || props.filtering ? '没有匹配的专辑' : props.emptyTitle || (props.loaded ? '本地音乐库还没有专辑' : '尚未读取本地专辑') }}</h3>
    <p>{{ props.searching || props.filtering ? (props.hasMore ? '当前已载入页面中没有匹配项，可继续加载后续专辑或切换筛选条件。' : '换一个关键词或筛选条件，查看其他专辑。') : props.emptyCopy || (props.loaded ? '在整理工作台加入目录并读取音乐后，专辑会显示在这里。' : '重新读取后可查看已有专辑。') }}</p>
    <button v-if="props.hasMore && (props.searching || props.filtering)" type="button" class="secondary-button" :disabled="!props.active || !props.readAvailable || props.loadingMore || props.initialLoading || props.refreshing" @click="requestMore(true)">{{ props.loadingMore ? '正在加载更多专辑…' : '加载更多专辑' }}</button>
    <button v-else-if="!props.loaded" type="button" class="secondary-button" @click="emit('retry')">重新读取</button>
  </div>
  <div
    v-else
    ref="stageEl"
    class="local-album-mosaic-stage"
    :class="{ 'is-dragging': isDragging, 'is-zoomed-in': showStaticCaption }"
    tabindex="0"
    role="region"
    aria-label="本地专辑可缩放画廊封面墙"
    @wheel="onWheel"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="endDrag"
    @pointercancel="endDrag"
    @dblclick="onStageDoubleClick"
    @keydown="onStageKeydown"
  >
    <div ref="worldEl" class="mosaic-world">
      <div
        v-for="tile in renderedTiles"
        :key="tile.id"
        class="mosaic-tile"
        :class="`is-tier-${tile.tier}`"
        :style="{ left: `${tile.x}px`, top: `${tile.y}px`, width: `${tile.size}px`, height: `${tile.size}px` }"
      >
        <template v-if="albumById.get(tile.id)">
          <button
            type="button"
            class="mosaic-tile-button"
            :data-local-album-id="tile.id"
            :aria-label="`查看 ${albumById.get(tile.id)!.title}，${localAlbumIdentity(albumById.get(tile.id)!)}`"
            @dragover.prevent
            @drop.stop.prevent="props.managementAvailable && requestWorkbench({ ...localAlbumWorkbenchRequest(albumById.get(tile.id)!, 'artwork'), artworkDrop: albumArtworkDrop($event) })"
            @click="onTileClick(albumById.get(tile.id)!, $event)"
          >
            <LocalAlbumArtwork
              :key="`${tile.id}:${imageRetries[tile.id] ?? 0}`"
              class="mosaic-tile-art"
              :artwork="displayedArtworkFor(albumById.get(tile.id)!)"
              :identity-key="requestIdentity(albumById.get(tile.id)!)"
              :trace-key="desktopArtworkKey(requestIdentity(albumById.get(tile.id)!))"
              :source-state="artworkCoverage(albumById.get(tile.id)!)"
              :alt="`${albumById.get(tile.id)!.title} 封面`"
              eager
              @image-error="onImageError(albumById.get(tile.id)!, $event)"
              @image-load="onImageLoad(albumById.get(tile.id)!, $event)"
            />
            <span class="mosaic-tile-caption">
              <strong :title="albumById.get(tile.id)!.title">{{ albumById.get(tile.id)!.title }}</strong>
              <small>{{ albumById.get(tile.id)!.artists.join('、') || localAlbumIdentity(albumById.get(tile.id)!) }}</small>
            </span>
          </button>
          <button
            v-if="hasImageError(albumById.get(tile.id)!) || needsExplicitRetry(albumById.get(tile.id)!)"
            type="button"
            class="secondary-button local-album-cover-action mosaic-cover-action"
            :disabled="!canRetryArtwork(albumById.get(tile.id)!)"
            :aria-label="`重试读取 ${albumById.get(tile.id)!.title} 的封面`"
            @click.stop="retryArtwork(albumById.get(tile.id)!)"
          >重试封面</button>
          <button
            v-else-if="props.managementAvailable && (artworkCoverage(albumById.get(tile.id)!) === 'missing' || artworkCoverage(albumById.get(tile.id)!) === 'unknown' || artworkFor(albumById.get(tile.id)!).status === 'missing')"
            type="button"
            class="secondary-button local-album-cover-action mosaic-cover-action"
            :disabled="!props.managementAvailable"
            :aria-label="`为 ${albumById.get(tile.id)!.title} ${artworkCoverage(albumById.get(tile.id)!) === 'unknown' ? '查找' : '补'}封面`"
            @click.stop="requestWorkbench(localAlbumWorkbenchRequest(albumById.get(tile.id)!, 'artwork'))"
          >{{ artworkCoverage(albumById.get(tile.id)!) === 'unknown' ? '查找封面' : '补封面' }}</button>
        </template>
      </div>
    </div>

    <!-- 右上角极简 Apple Dark 画布控制胶囊 -->
    <div class="mosaic-hud" role="toolbar" aria-label="画廊画布控制">
      <button type="button" class="mosaic-hud-btn" aria-label="缩小封面" title="缩小封面 (-)" @click="stepZoom(1 / 1.24)">−</button>
      <button type="button" class="mosaic-hud-zoom" aria-label="重置缩放到 100%" title="复位居中 (0)" @click="resetCamera">{{ zoomPercent }}%</button>
      <button type="button" class="mosaic-hud-btn" aria-label="放大封面" title="放大封面 (+)" @click="stepZoom(1.24)">＋</button>
      <span class="mosaic-hud-sep" aria-hidden="true"></span>
      <button type="button" class="mosaic-hud-action" title="缩放以全览当前已载入画廊" @click="fitAllCamera">全览</button>
      <button type="button" class="mosaic-hud-action" title="切回常规网格视图" @click="emit('switch-grid')">网格</button>
      <button
        v-if="props.hasMore && !props.loadingMore"
        type="button"
        class="mosaic-hud-action is-accent"
        title="继续载入更多本地专辑到画廊"
        @click="requestMore(true)"
      >+ 更多</button>
      <span v-else-if="props.loadingMore" class="mosaic-hud-status">载入中…</span>
    </div>

    <!-- 左下角轻提示（首次交互后淡化，不打扰欣赏） -->
    <div class="mosaic-hint" :class="{ 'is-quiet': hasInteracted }" aria-hidden="true">
      <span>按住拖拽平移 · 滚轮缩放封面数量与大小 · 双击复位</span>
      <span v-if="props.total > 0" class="mosaic-hint-count">{{ props.albums.length }} / {{ props.total }}</span>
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
/* 四周柔和暗角，让画廊封面漂浮在深邃 Apple 黑空间里 */
.local-album-mosaic-stage::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 4;
  background:
    linear-gradient(180deg, rgba(31, 31, 31, 0.45) 0%, transparent 6%, transparent 86%, rgba(31, 31, 31, 0.72) 100%),
    linear-gradient(90deg, rgba(31, 31, 31, 0.35) 0%, transparent 4%, transparent 96%, rgba(31, 31, 31, 0.35) 100%);
}
.mosaic-world {
  position: absolute;
  inset: 0;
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
  border-radius: 9px;
  overflow: hidden;
  background: #28282b;
  color: #ffffff;
  cursor: inherit;
  text-align: left;
  box-shadow:
    0 12px 32px rgba(0, 0, 0, 0.5),
    0 2px 6px rgba(0, 0, 0, 0.32),
    inset 0 0 0 0.5px rgba(255, 255, 255, 0.14);
  transition: transform 200ms cubic-bezier(0.23, 1, 0.32, 1), box-shadow 220ms ease;
}
.mosaic-tile.is-tier-sm .mosaic-tile-button {
  border-radius: 7px;
}
.mosaic-tile.is-tier-xl .mosaic-tile-button {
  border-radius: 11px;
}
.local-album-mosaic-stage:not(.is-dragging) .mosaic-tile-button:hover {
  transform: scale(1.045);
  box-shadow:
    0 22px 48px rgba(0, 0, 0, 0.68),
    0 0 0 1px rgba(255, 255, 255, 0.28);
}
.mosaic-tile-button:focus-visible {
  outline: 2px solid #fa2d48;
  outline-offset: 4px;
}
.mosaic-tile-art {
  width: 100%;
  height: 100%;
  display: block;
}
.mosaic-tile-art :deep(img) {
  width: 100%;
  height: 100%;
  object-fit: cover;
  -webkit-user-drag: none;
  pointer-events: none;
}
.mosaic-tile-caption {
  position: absolute;
  inset: auto 0 0 0;
  z-index: 3;
  display: grid;
  gap: 2px;
  padding: 28px 10px 9px;
  background: linear-gradient(180deg, rgba(16, 16, 18, 0) 0%, rgba(16, 16, 18, 0.7) 48%, rgba(14, 14, 16, 0.94) 100%);
  opacity: 0;
  transform: translateY(4px);
  pointer-events: none;
  transition: opacity 160ms ease, transform 180ms cubic-bezier(0.23, 1, 0.32, 1);
}
.mosaic-tile-caption strong {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.28;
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
.local-album-mosaic-stage.is-zoomed-in .mosaic-tile-caption {
  opacity: 1;
  transform: translateY(0);
}
.mosaic-cover-action {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 4;
  min-height: 26px !important;
  min-width: 0 !important;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(24, 24, 28, 0.84) !important;
  border: 1px solid rgba(255, 255, 255, 0.18) !important;
  color: #ffffff !important;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  opacity: 0;
  transition: opacity 150ms ease, background-color 140ms ease;
}
.mosaic-tile:hover .mosaic-cover-action,
.mosaic-tile:focus-within .mosaic-cover-action {
  opacity: 1;
}
.mosaic-cover-action:hover {
  background: rgba(46, 46, 52, 0.94) !important;
}

/* 右上角极简控制条 */
.mosaic-hud {
  position: absolute;
  top: 12px;
  right: 18px;
  z-index: 10;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-radius: 999px;
  background: rgba(36, 36, 40, 0.82);
  border: 1px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(22px) saturate(180%);
  -webkit-backdrop-filter: blur(22px) saturate(180%);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.44);
}
.mosaic-hud button {
  min-height: 26px !important;
  min-width: 0 !important;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: rgba(255, 255, 255, 0.86);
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
  color: rgba(235, 235, 245, 0.72) !important;
}
.mosaic-hud-action {
  padding: 0 9px;
}
.mosaic-hud-action.is-accent {
  color: #fa2d48 !important;
  font-weight: 600;
}
.mosaic-hud-sep {
  width: 1px;
  height: 14px;
  margin: 0 3px;
  background: rgba(255, 255, 255, 0.12);
}
.mosaic-hud-status {
  padding: 0 8px;
  font-size: 11px;
  color: rgba(235, 235, 245, 0.56);
}

/* 左下角轻提示（避开底部悬浮播放器） */
.mosaic-hint {
  position: absolute;
  left: 20px;
  bottom: 92px;
  z-index: 6;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 5px 11px;
  border-radius: 999px;
  background: rgba(30, 30, 34, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  color: rgba(235, 235, 245, 0.62);
  font-size: 11px;
  pointer-events: none;
  transition: opacity 420ms ease;
}
.mosaic-hint.is-quiet {
  opacity: 0.34;
}
.mosaic-hint-count {
  color: rgba(255, 255, 255, 0.8);
  font-variant-numeric: tabular-nums;
}

@media (prefers-reduced-motion: reduce) {
  .mosaic-tile-button,
  .mosaic-tile-caption {
    transition: none !important;
  }
}
</style>
