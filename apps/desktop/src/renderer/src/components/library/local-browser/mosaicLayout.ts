/**
 * Apple Music 主题专属：本地音乐不规则正方形画廊封面墙排布引擎。
 * - 每张专辑严格保持 1:1 正方形（width === height），但边长按确定性艺术权重错落分布。
 * - 使用椭圆黄金角螺旋 + 二维空间哈希做零重叠、带美术馆呼吸留白的有机排布。
 * - 增量稳定：后续分页追加专辑时，已排布专辑的坐标与尺寸保持不变。
 */

export interface MosaicAlbumInput {
  readonly id: string
  readonly hasArtwork: boolean
}

export interface MosaicTile {
  readonly index: number
  readonly id: string
  /** 严格 1:1 正方形边长（世界坐标 px） */
  readonly size: number
  /** 世界坐标左上角 X */
  readonly x: number
  /** 世界坐标左上角 Y */
  readonly y: number
  /** 视觉层级：用于放大/缩小与细节展示权重 */
  readonly tier: 'xl' | 'lg' | 'md' | 'sm'
}

export interface MosaicBounds {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
  readonly width: number
  readonly height: number
}

export interface MosaicLayoutResult {
  readonly tiles: readonly MosaicTile[]
  readonly bounds: MosaicBounds
}

const GOLDEN_ANGLE = 2.399963229728653
const TILE_GAP = 22
const HASH_CELL = 240
const ASPECT_X = 1.48
const ASPECT_Y = 0.92

function fnv1a32(input: string): number {
  let hash = 2166136261
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function deterministicSquareSize(id: string, index: number, hasArtwork: boolean): { size: number; tier: MosaicTile['tier']; jitterX: number; jitterY: number } {
  const h1 = fnv1a32(id)
  const h2 = fnv1a32(`${id}#size`)
  const roll = (h1 % 1000) / 1000
  const nuance = ((h2 % 25) - 12) // ±12px 细微非量化边长差异，打破网格感

  // 首张有封面专辑优先作为画廊视觉锚点，其余按自然艺术比例分布
  let base: number
  let tier: MosaicTile['tier']
  if (index === 0 && hasArtwork) {
    base = 276
    tier = 'xl'
  } else if (!hasArtwork) {
    if (roll < 0.42) {
      base = 122
      tier = 'sm'
    } else {
      base = 158
      tier = 'md'
    }
  } else if (roll < 0.13) {
    base = 272
    tier = 'xl'
  } else if (roll < 0.37) {
    base = 218
    tier = 'lg'
  } else if (roll < 0.72) {
    base = 166
    tier = 'md'
  } else {
    base = 122
    tier = 'sm'
  }

  const size = Math.max(106, Math.min(296, Math.round(base + nuance)))
  const jitterX = (((h1 >>> 10) % 13) - 6)
  const jitterY = (((h2 >>> 10) % 13) - 6)
  return { size, tier, jitterX, jitterY }
}

/** 增量维护的空间哈希，支持在追加分页专辑时复用已有排布。 */
export class IncrementalMosaicPacker {
  private readonly tiles: MosaicTile[] = []
  private readonly cells = new Map<string, number[]>()
  private minX = 0
  private minY = 0
  private maxX = 0
  private maxY = 0
  private frontierRadius = 0

  private cellKey(cx: number, cy: number): string {
    return `${cx},${cy}`
  }

  private insertTile(tile: MosaicTile): void {
    const tileIndex = this.tiles.length
    this.tiles.push(tile)
    const pad = TILE_GAP
    const x0 = Math.floor((tile.x - pad) / HASH_CELL)
    const y0 = Math.floor((tile.y - pad) / HASH_CELL)
    const x1 = Math.floor((tile.x + tile.size + pad) / HASH_CELL)
    const y1 = Math.floor((tile.y + tile.size + pad) / HASH_CELL)
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = this.cellKey(cx, cy)
        let bucket = this.cells.get(key)
        if (!bucket) {
          bucket = []
          this.cells.set(key, bucket)
        }
        bucket.push(tileIndex)
      }
    }
    if (tileIndex === 0) {
      this.minX = tile.x
      this.minY = tile.y
      this.maxX = tile.x + tile.size
      this.maxY = tile.y + tile.size
    } else {
      if (tile.x < this.minX) this.minX = tile.x
      if (tile.y < this.minY) this.minY = tile.y
      if (tile.x + tile.size > this.maxX) this.maxX = tile.x + tile.size
      if (tile.y + tile.size > this.maxY) this.maxY = tile.y + tile.size
    }
  }

  private collides(x: number, y: number, size: number): boolean {
    const gap = TILE_GAP
    const x0 = Math.floor((x - gap) / HASH_CELL)
    const y0 = Math.floor((y - gap) / HASH_CELL)
    const x1 = Math.floor((x + size + gap) / HASH_CELL)
    const y1 = Math.floor((y + size + gap) / HASH_CELL)
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const bucket = this.cells.get(this.cellKey(cx, cy))
        if (!bucket) continue
        for (let k = 0; k < bucket.length; k++) {
          const other = this.tiles[bucket[k]!]!
          if (
            x < other.x + other.size + gap &&
            x + size + gap > other.x &&
            y < other.y + other.size + gap &&
            y + size + gap > other.y
          ) {
            return true
          }
        }
      }
    }
    return false
  }

  private placeNext(input: MosaicAlbumInput, index: number): void {
    const { size, tier, jitterX, jitterY } = deterministicSquareSize(input.id, index, input.hasArtwork)
    if (index === 0) {
      this.insertTile({
        index,
        id: input.id,
        size,
        x: Math.round(-size / 2),
        y: Math.round(-size / 2),
        tier,
      })
      this.frontierRadius = size * 0.45
      return
    }

    // 从最近前沿稍微回退开始沿黄金角椭圆螺旋搜索，兼顾紧致度与 O(1) 速度
    const startAngle = index * GOLDEN_ANGLE
    let radius = Math.max(40, this.frontierRadius - 170)
    let angle = startAngle
    let placedX = 0
    let placedY = 0
    let found = false

    for (let step = 0; step < 3600; step++) {
      const cx = Math.cos(angle) * radius * ASPECT_X
      const cy = Math.sin(angle) * radius * ASPECT_Y
      const x = Math.round(cx - size / 2)
      const y = Math.round(cy - size / 2)
      if (!this.collides(x, y, size)) {
        // 尝试施加极轻量不规则偏置，打破边缘对齐
        if (!this.collides(x + jitterX, y + jitterY, size)) {
          placedX = x + jitterX
          placedY = y + jitterY
        } else {
          placedX = x
          placedY = y
        }
        found = true
        break
      }
      // 随半径增大自动收敛角步长，避免外圈跳过空位
      const dTheta = Math.max(0.11, Math.min(0.42, 72 / Math.max(120, radius)))
      angle += dTheta
      radius += 16 / (2 * Math.PI / dTheta)
    }

    if (!found) {
      placedX = Math.round(this.maxX + TILE_GAP)
      placedY = Math.round(-size / 2)
    }

    // 记录前沿半径（平滑推进）
    const dist = Math.hypot((placedX + size / 2) / ASPECT_X, (placedY + size / 2) / ASPECT_Y)
    if (dist > this.frontierRadius) {
      this.frontierRadius = this.frontierRadius * 0.7 + dist * 0.3
    }

    this.insertTile({ index, id: input.id, size, x: placedX, y: placedY, tier })
  }

  /** 增量同步输入列表：前缀一致则只排布新增项；筛选/排序变化则干净重排。 */
  sync(items: readonly MosaicAlbumInput[]): MosaicLayoutResult {
    let prefixMatches = items.length >= this.tiles.length
    if (prefixMatches) {
      for (let i = 0; i < this.tiles.length; i++) {
        if (this.tiles[i]!.id !== items[i]!.id) {
          prefixMatches = false
          break
        }
      }
    }
    if (!prefixMatches) {
      this.tiles.length = 0
      this.cells.clear()
      this.minX = this.minY = this.maxX = this.maxY = 0
      this.frontierRadius = 0
    }
    for (let i = this.tiles.length; i < items.length; i++) {
      this.placeNext(items[i]!, i)
    }
    const bounds: MosaicBounds = this.tiles.length
      ? {
          minX: this.minX,
          minY: this.minY,
          maxX: this.maxX,
          maxY: this.maxY,
          width: this.maxX - this.minX,
          height: this.maxY - this.minY,
        }
      : { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
    return { tiles: this.tiles.slice(), bounds }
  }
}

export function computeMosaicLayout(items: readonly MosaicAlbumInput[]): MosaicLayoutResult {
  return new IncrementalMosaicPacker().sync(items)
}

export interface WorldRect {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

/** 按世界坐标视口筛选可见与近邻预取专辑，确保大规模本地库 60/120fps 顺滑缩放平移。 */
export function queryMosaicViewport(
  tiles: readonly MosaicTile[],
  visibleRect: WorldRect,
  overscanPx: number,
  maxVisible = 120,
  maxNearby = 48,
): { visible: MosaicTile[]; nearby: MosaicTile[] } {
  const nearMinX = visibleRect.minX - overscanPx
  const nearMinY = visibleRect.minY - overscanPx
  const nearMaxX = visibleRect.maxX + overscanPx
  const nearMaxY = visibleRect.maxY + overscanPx
  const centerX = (visibleRect.minX + visibleRect.maxX) / 2
  const centerY = (visibleRect.minY + visibleRect.maxY) / 2

  const visible: MosaicTile[] = []
  const nearby: MosaicTile[] = []

  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i]!
    const tx1 = t.x + t.size
    const ty1 = t.y + t.size
    if (t.x < visibleRect.maxX && tx1 > visibleRect.minX && t.y < visibleRect.maxY && ty1 > visibleRect.minY) {
      visible.push(t)
    } else if (t.x < nearMaxX && tx1 > nearMinX && t.y < nearMaxY && ty1 > nearMinY) {
      nearby.push(t)
    }
  }

  // 极致缩小时按视口中心距离与尺寸权重优先保留，防止同时挂载过多节点
  const score = (t: MosaicTile) => {
    const dx = t.x + t.size / 2 - centerX
    const dy = t.y + t.size / 2 - centerY
    return dx * dx + dy * dy - t.size * t.size * 2
  }
  if (visible.length > maxVisible) {
    visible.sort((a, b) => score(a) - score(b))
    visible.length = maxVisible
  }
  if (nearby.length > maxNearby) {
    nearby.sort((a, b) => score(a) - score(b))
    nearby.length = maxNearby
  }
  return { visible, nearby }
}
