<script setup lang="ts">
import { desktopArtworkKey } from '../../../../../../../../packages/bridge-core/src/shared/desktop-artwork-trace.js'
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { LocalAlbumArtworkInvalidation, LocalAlbumArtworkState, LocalAlbumArtworkWindow, LocalAlbumSummary } from '../../../composables/application/local-library-browser/types.js'
import { createGridArtworkCache, GRID_ARTWORK_DECODED_BYTES, type GridArtworkSource } from '../../../composables/application/local-library-browser/grid-artwork-cache.js'
import LocalAlbumArtwork from './LocalAlbumArtwork.vue'
import { albumArtworkDrop, localAlbumIdentity, localAlbumWorkbenchRequest, type LocalAlbumWorkbenchRequest } from './presentation.js'
import { IncrementalMosaicPacker, MOSAIC_UNIT_PX, queryMosaicVisible, type MosaicLayoutResult, type MosaicTile } from './mosaicLayout.js'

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

const MAX_SCALE = 2.4
const DEFAULT_SCALE = 0.96
const DRAG_THRESHOLD = 5
/** 对齐 model.ts 的 128 项前台封面窗口（计入四边半露方块余量），确保任意分辨率下视口内每一张可见封面都稳定出图。 */
const MAX_VISIBLE_ARTWORK_BUDGET = 96

const stageEl = ref<HTMLElement | null>(null)
const worldEl = ref<HTMLElement | null>(null)
const isDragging = ref(false)
const zoomPercent = ref(Math.round(DEFAULT_SCALE * 100))

// 增量无缝中心扩展拼画排布器（支持 9,753+ 专辑，已排布坐标永不跳动）
const packer = new IncrementalMosaicPacker()
const layout = shallowRef<MosaicLayoutResult>({
  tiles: [],
  bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0, centerX: 0, centerY: 0, totalTileArea: 0 },
})
const albumById = computed(() => new Map(props.albums.map(album => [album.id, album])))

function artworkCoverage(album: LocalAlbumSummary): NonNullable<LocalAlbumSummary['artworkState']> {
  return album.artworkState ?? (album.artworkAvailable ? 'available' : 'missing')
}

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
// 舞台实测居中且相机停稳后才发封面请求：既不按假尺寸预读，拖拽缩放飞过屏幕的图也不浪费加载
const artworkLoadReady = ref(false)
let artworkSettleTimer: ReturnType<typeof setTimeout> | undefined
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

/** 动态最小缩放：按面积+四边周长二次方程精确约束可见封面数 ≤ 124，任何屏幕下 100% 满屏出图；小曲库居中全览。 */
function effectiveMinScale(): number {
  const { tiles, bounds } = layout.value
  const { width, height } = stageSize()
  if (!tiles.length || bounds.width <= 0 || bounds.height <= 0) return 0.42
  if (tiles.length <= MAX_VISIBLE_ARTWORK_BUDGET) {
    const fit = Math.min((width - 48) / bounds.width, (height - 110) / bounds.height)
    return Math.min(0.92, Math.max(0.28, fit))
  }
  const avgArea = Math.max(MOSAIC_UNIT_PX * MOSAIC_UNIT_PX * 1.4, bounds.totalTileArea / tiles.length)
  const avgSide = Math.sqrt(avgArea)
  const perim = width + height
  const area = Math.max(1, width * height)
  const u = (-perim + Math.sqrt(perim * perim + 4 * area * (MAX_VISIBLE_ARTWORK_BUDGET - 1))) / (2 * area)
  const budgetScale = 1 / (u * avgSide)
  return Math.min(1.35, Math.max(0.28, budgetScale))
}

function applyWorldTransform(): void {
  const el = worldEl.value
  if (!el) return
  el.style.transform = `translate3d(${camX.toFixed(1)}px, ${camY.toFixed(1)}px, 0) scale(${camScale.toFixed(4)})`
  const pct = Math.round(camScale * 100)
  if (zoomPercent.value !== pct) zoomPercent.value = pct
}

/** 精确边界约束：画幅小于视口时严格锁定正中央；大于视口时四边贴齐，绝不露半屏黑空。 */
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
  const bottomPlayerClearance = 82

  if (scaledW <= width) {
    targetX = -b.centerX * targetScale
  } else {
    const minPanX = width / 2 - b.maxX * targetScale
    const maxPanX = -width / 2 - b.minX * targetScale
    targetX = Math.min(maxPanX, Math.max(minPanX, targetX))
  }

  if (scaledH <= height - bottomPlayerClearance) {
    targetY = -b.centerY * targetScale - bottomPlayerClearance * 0.25
  } else {
    const minPanY = height / 2 - bottomPlayerClearance - b.maxY * targetScale
    const maxPanY = -height / 2 - b.minY * targetScale
    targetY = Math.min(maxPanY, Math.max(minPanY, targetY))
  }
}

function markCameraMoving(): void {
  artworkLoadReady.value = false
  if (artworkSettleTimer !== undefined) {
    clearTimeout(artworkSettleTimer)
    artworkSettleTimer = undefined
  }
}

function scheduleArtworkSettle(delayMs = 90): void {
  if (artworkSettleTimer !== undefined) clearTimeout(artworkSettleTimer)
  artworkSettleTimer = setTimeout(() => {
    artworkSettleTimer = undefined
    if (!disposed && !isDragging.value) {
      artworkLoadReady.value = true
    }
  }, delayMs)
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
  if (immediate || now - lastSnapshotAt >= 64) {
    flush()
  } else if (snapshotTimer === undefined) {
    snapshotTimer = setTimeout(flush, 64)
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
    scheduleArtworkSettle(40)
  }
}

function kickCamera(): void {
  markCameraMoving()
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
  const rect = el.getBoundingClientRect()
  const focalX = event.clientX - (rect.left + rect.width / 2)
  const focalY = event.clientY - (rect.top + rect.height / 2)
  const deltaY = event.deltaMode === 1 ? event.deltaY * 18 : event.deltaMode === 2 ? event.deltaY * 240 : event.deltaY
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
    markCameraMoving()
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
    if (stageEl.value) artworkLoadReady.value = true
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
  centerAtScale(DEFAULT_SCALE, false)
})

// 严格视口裁剪：仅挂载与请求真正落在屏幕可见矩形内的专辑，屏幕外零挂载、零读图
const visibleTiles = computed<readonly MosaicTile[]>(() => {
  const snap = viewportSnapshot.value
  const safeScale = Math.max(0.2, snap.scale)
  const halfW = snap.width / 2
  const halfH = snap.height / 2
  const rect = {
    minX: (-halfW - snap.x) / safeScale,
    maxX: (halfW - snap.x) / safeScale,
    minY: (-halfH - snap.y) / safeScale,
    maxY: (halfH - snap.y) / safeScale,
  }
  return queryMosaicVisible(layout.value.tiles, rect)
})

const showStaticCaption = computed(() => viewportSnapshot.value.scale >= 1.28)

// 封面加载窗口与内存预算缓存（只针对 visibleTiles，nearby 恒为空 []，不预读屏幕外任何图片）
const thumbnailRevision = ref(0)
const thumbnails = createGridArtworkCache({ onChange: () => { thumbnailRevision.value++ } })
type DisplayedImageEvent = Readonly<{ identityKey: string | undefined; src: string }>
const failedImages = ref<Record<string, { identityKey: string; src: string }>>({})
const imageRetries = ref<Record<string, number>>({})
const automaticRequests = ref(new Map<string, { identity: string; observed: boolean; failed: boolean }>())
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
  for (const tile of visibleTiles.value) {
    const album = map.get(tile.id)
    if (album) visible.push(album)
    if (visible.length >= 128) break
  }
  return { visible, nearby: [] }
})

const thumbnailDimension = computed(() => {
  const maxPx = 280 * Math.max(0.5, viewportSnapshot.value.scale) * (typeof window === 'undefined' ? 2 : Math.max(1, window.devicePixelRatio || 1))
  return [128, 256, 384, 512].find(size => size >= maxPx) ?? 512
})

const displayPlan = ref<{ routes: ReadonlyMap<string, number>; dimension: number }>({ routes: new Map(), dimension: 384 })
watch(
  () => JSON.stringify([thumbnailDimension.value, ...visibleTiles.value.map(tile => tile.id)]),
  () => {
    const map = albumById.value
    const entries = visibleTiles.value.map(tile => map.get(tile.id)).filter((item): item is LocalAlbumSummary => !!item)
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
  for (const tile of visibleTiles.value) {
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
  const sources: GridArtworkSource[] = []
  let reserved = 0
  let fallbackSlots = 0
  for (const tile of visibleTiles.value) {
    const album = map.get(tile.id)
    if (!album) continue
    const image = artworkFor(album)
    const reservation = displayPlan.value.routes.get(requestIdentity(album)) ?? 0
    if (reservation && (directGridAlbums.value.has(album.id) || image.status === 'idle' || image.status === 'loading')) reserved += reservation
    else fallbackSlots++
    if (image.status !== 'ready' || directGridAlbums.value.has(album.id)) continue
    const source = image.grid ?? (image.display && image.dataUrl ? { ...image.display, dataUrl: image.dataUrl } : null)
    if (source) sources.push({ identity: requestIdentity(album), dataUrl: source.dataUrl, display: source, visible: true })
  }
  thumbnails.setWindow(sources, displayPlan.value.dimension, fallbackSlots, Math.max(0, GRID_ARTWORK_DECODED_BYTES - reserved))
}

watch(
  () => [
    props.active,
    props.readAvailable,
    props.artworkInvalidation?.epoch ?? 0,
    displayPlan.value,
    ...visibleTiles.value.map(tile => {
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

// 仅在画面停稳后，向后端请求当前可见屏幕内的缺失封面；屏幕外零请求
watch(
  () => [
    props.active,
    props.readAvailable,
    artworkLoadReady.value,
    props.artworkInvalidation?.epoch ?? 0,
    ...artworkWindow.value.visible.map(item => `${requestIdentity(item)}:${props.artwork[item.id]?.status ?? 'idle'}`),
  ],
  () => {
    if (!props.active || !props.readAvailable) {
      if (automaticRequests.value.size > 0) automaticRequests.value = new Map()
      emit('artwork-window', { visible: [], nearby: [] })
      return
    }
    if (!artworkLoadReady.value) return
    const win = artworkWindow.value
    const visibleIds = new Set(win.visible.map(item => item.id))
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
    for (const item of win.visible) {
      const identity = requestIdentity(item)
      const previous = next.get(item.id)
      const status = artworkFor(item).status
      const observed = status !== 'idle'
      if (previous && previous.identity === identity) {
        const failed = status === 'error' ? true : status === 'ready' || status === 'missing' ? false : previous.failed
        if (failed !== previous.failed || (observed && !previous.observed)) {
          next.set(item.id, { identity, observed: previous.observed || observed, failed })
          changed = true
        }
        continue
      }
      next.set(item.id, { identity, observed, failed: status === 'error' })
      changed = true
      if (status === 'idle' && artworkCoverage(item) !== 'missing') pending.push(item)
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
  centerAtScale(targetScale, true)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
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
})

onUnmounted(() => {
  disposed = true
  if (animFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(animFrame)
  if (snapshotTimer !== undefined) clearTimeout(snapshotTimer)
  if (artworkSettleTimer !== undefined) clearTimeout(artworkSettleTimer)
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
  clampTargetToBounds()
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
    <button v-if="!props.loaded" type="button" class="secondary-button" @click="emit('retry')">重新读取</button>
  </div>
  <div
    v-else
    ref="stageEl"
    class="local-album-mosaic-stage"
    :class="{ 'is-dragging': isDragging, 'is-zoomed-in': showStaticCaption }"
    tabindex="0"
    role="region"
    aria-label="本地专辑无缝正方形画廊封面墙"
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
        v-for="tile in visibleTiles"
        :key="tile.id"
        class="mosaic-tile"
        :class="`is-tier-${tile.tier}`"
        :style="{ left: `${tile.x}px`, top: `${tile.y}px`, width: `${tile.size + 1}px`, height: `${tile.size + 1}px` }"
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
      <span class="mosaic-hud-count" :title="`当前视口仅加载 ${visibleTiles.length} 张 / 共 ${Math.max(props.albums.length, props.total)} 张专辑`">{{ visibleTiles.length }} / {{ Math.max(props.albums.length, props.total) }}</span>
      <span class="mosaic-hud-sep" aria-hidden="true"></span>
      <button type="button" class="mosaic-hud-btn" aria-label="缩小封面" title="缩小封面 (-)" @click="stepZoom(1 / 1.24)">−</button>
      <button type="button" class="mosaic-hud-zoom" aria-label="复位居中" title="复位居中 (0)" @click="resetCamera">{{ zoomPercent }}%</button>
      <button type="button" class="mosaic-hud-btn" aria-label="放大封面" title="放大封面 (+)" @click="stepZoom(1.24)">＋</button>
      <span class="mosaic-hud-sep" aria-hidden="true"></span>
      <button type="button" class="mosaic-hud-action" title="缩放到最广居中视野" @click="zoomOutToMinCenter">最广</button>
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
  background: #242427;
  color: #ffffff;
  cursor: inherit;
  text-align: left;
  box-shadow: none;
  transition: transform 180ms cubic-bezier(0.23, 1, 0.32, 1), box-shadow 200ms ease;
}
.local-album-mosaic-stage:not(.is-dragging) .mosaic-tile-button:hover {
  transform: scale(1.04);
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.72), 0 0 0 1px rgba(255, 255, 255, 0.28);
}
.mosaic-tile-button:focus-visible {
  outline: 2px solid #fa2d48;
  outline-offset: -2px;
}
.mosaic-tile-art {
  width: 100%;
  height: 100%;
  display: block;
  background: #242427;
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
.mosaic-tile-caption {
  position: absolute;
  inset: auto 0 0 0;
  z-index: 3;
  display: grid;
  gap: 1px;
  padding: 24px 8px 7px;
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
.local-album-mosaic-stage.is-zoomed-in .mosaic-tile-caption {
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
  .mosaic-tile-caption {
    transition: none !important;
  }
}
</style>
