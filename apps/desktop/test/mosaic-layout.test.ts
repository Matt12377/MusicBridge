import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeMosaicLayout,
  IncrementalMosaicPacker,
  MOSAIC_UNIT_PX,
  queryMosaicVisible,
} from '../src/renderer/src/components/library/local-browser/mosaicLayout.js'

test('9753 张专辑无缝正方形拼画排布：零间隔、零重叠、居中且全量完整排布', () => {
  const albums = Array.from({ length: 9753 }, (_, index) => ({
    id: `local-album-${index + 1}-${(index * 7919) % 997}`,
    hasArtwork: index % 8 !== 0,
  }))
  const started = performance.now()
  const { tiles, bounds } = computeMosaicLayout(albums)
  const elapsedMs = performance.now() - started

  assert.equal(tiles.length, 9753, '9,753 张专辑必须全部完整排布，不得丢弃尾项')
  assert.ok(elapsedMs < 150, `9,753 张排布应为 O(N) 毫秒级，实际耗时 ${elapsedMs.toFixed(2)}ms`)
  assert.ok(bounds.width > 0 && bounds.height > 0)

  // 整体对称居中于世界原点 (0, 0)
  assert.ok(Math.abs(bounds.centerX) <= 4 * MOSAIC_UNIT_PX, `水平质心偏离原点过大: ${bounds.centerX}`)
  assert.ok(Math.abs(bounds.centerY) <= 4 * MOSAIC_UNIT_PX, `垂直质心偏离原点过大: ${bounds.centerY}`)

  // 4 档整数倍正方形边长全部自然呈现
  const spanCounts = new Map<number, number>()
  const occupiedCells = new Set<string>()
  let summedArea = 0

  for (const tile of tiles) {
    assert.equal(tile.size, tile.span * MOSAIC_UNIT_PX)
    assert.equal(Math.abs(tile.x % MOSAIC_UNIT_PX), 0)
    assert.equal(Math.abs(tile.y % MOSAIC_UNIT_PX), 0)
    spanCounts.set(tile.span, (spanCounts.get(tile.span) ?? 0) + 1)
    summedArea += tile.size * tile.size

    const gx0 = tile.x / MOSAIC_UNIT_PX
    const gy0 = tile.y / MOSAIC_UNIT_PX
    for (let dx = 0; dx < tile.span; dx++) {
      for (let dy = 0; dy < tile.span; dy++) {
        const key = `${gx0 + dx},${gy0 + dy}`
        assert.equal(occupiedCells.has(key), false, `网格单元 ${key} 被专辑 ${tile.id} 发生重叠占用`)
        occupiedCells.add(key)
      }
    }
  }

  for (const span of [1, 2, 3, 4]) {
    assert.ok((spanCounts.get(span) ?? 0) > 100, `档位 ${span}×${span} 数量不足: ${spanCounts.get(span) ?? 0}`)
  }

  assert.equal(bounds.totalTileArea, summedArea)
  // 零间距无缝紧密铺满（仅允许最外圈未封口条带留有极小外轮廓缺口）
  const fillRatio = summedArea / (bounds.width * bounds.height)
  assert.ok(fillRatio > 0.94, `零间距拼画填充率应高于 94%，实际 ${(fillRatio * 100).toFixed(2)}%`)
})

test('增量分页追加时，已排布专辑的坐标与尺寸完全稳定不跳动', () => {
  const packer = new IncrementalMosaicPacker()
  const page1 = Array.from({ length: 60 }, (_, i) => ({ id: `alb-${i}`, hasArtwork: true }))
  const first = packer.sync(page1)

  const page2 = [...page1, ...Array.from({ length: 60 }, (_, i) => ({ id: `alb-${i + 60}`, hasArtwork: i % 3 !== 0 }))]
  const second = packer.sync(page2)

  assert.equal(second.tiles.length, 120)
  for (let i = 0; i < 60; i++) {
    assert.deepEqual(second.tiles[i], first.tiles[i])
  }

  const page3 = [...page2, ...Array.from({ length: 180 }, (_, i) => ({ id: `alb-${i + 120}`, hasArtwork: true }))]
  const third = packer.sync(page3)
  assert.equal(third.tiles.length, 300)
  for (let i = 0; i < 120; i++) {
    assert.deepEqual(third.tiles[i], second.tiles[i])
  }

  // 切换筛选条件后应干净重排，不残留旧坐标
  const filtered = packer.sync([{ id: 'alb-999', hasArtwork: true }])
  assert.equal(filtered.tiles.length, 1)
  assert.equal(filtered.tiles[0]!.id, 'alb-999')
  assert.equal(filtered.bounds.totalTileArea, filtered.tiles[0]!.size * filtered.tiles[0]!.size)
})

test('严格视口裁剪：只返回落在可见屏幕矩形内的专辑，屏幕外零返回且不漏掉任何可见项', () => {
  const albums = Array.from({ length: 600 }, (_, i) => ({ id: `v-${i}`, hasArtwork: true }))
  const { tiles } = computeMosaicLayout(albums)
  const rect = { minX: -520, minY: -340, maxX: 520, maxY: 340 }

  const visible = queryMosaicVisible(tiles, rect)
  assert.ok(visible.length > 0 && visible.length < tiles.length)

  const visibleIds = new Set(visible.map(t => t.id))
  for (const tile of tiles) {
    const intersects =
      tile.x < rect.maxX &&
      tile.x + tile.size > rect.minX &&
      tile.y < rect.maxY &&
      tile.y + tile.size > rect.minY
    assert.equal(visibleIds.has(tile.id), intersects, `专辑 ${tile.id} 可见性判定不准确`)
  }
})
