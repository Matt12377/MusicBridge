import assert from 'node:assert/strict'
import test from 'node:test'
import { computeMosaicLayout, IncrementalMosaicPacker, queryMosaicViewport } from '../src/renderer/src/components/library/local-browser/mosaicLayout.js'

test('不规则正方形画廊排布：边长多样、零重叠且保持美术馆留白', () => {
  const albums = Array.from({ length: 180 }, (_, index) => ({
    id: `local-album-${index + 1}-${(index * 7919) % 997}`,
    hasArtwork: index % 7 !== 0,
  }))
  const { tiles, bounds } = computeMosaicLayout(albums)
  assert.equal(tiles.length, albums.length)
  assert.ok(bounds.width > 0 && bounds.height > 0)

  const uniqueSizes = new Set(tiles.map(t => t.size))
  assert.ok(uniqueSizes.size >= 8, `应存在丰富差异化的正方形边长，实际仅 ${uniqueSizes.size} 种`)

  // 任意两张专辑之间必须保持零重叠且留有最小间距
  for (let i = 0; i < tiles.length; i++) {
    const a = tiles[i]!
    assert.ok(a.size >= 106 && a.size <= 296)
    for (let j = i + 1; j < tiles.length; j++) {
      const b = tiles[j]!
      const overlapX = a.x < b.x + b.size + 21 && a.x + a.size + 21 > b.x
      const overlapY = a.y < b.y + b.size + 21 && a.y + a.size + 21 > b.y
      assert.equal(overlapX && overlapY, false, `专辑 ${a.id} 与 ${b.id} 发生碰撞或间距不足`)
    }
  }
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

  // 切换筛选条件后应干净重排，不残留旧坐标
  const filtered = packer.sync([{ id: 'alb-999', hasArtwork: true }])
  assert.equal(filtered.tiles.length, 1)
  assert.equal(filtered.tiles[0]!.id, 'alb-999')
  assert.equal(filtered.tiles[0]!.x, Math.round(-filtered.tiles[0]!.size / 2))
})

test('视口裁剪在缩放与平移下正确区分可见与近邻专辑，并限制挂载上限', () => {
  const albums = Array.from({ length: 200 }, (_, i) => ({ id: `v-${i}`, hasArtwork: true }))
  const { tiles } = computeMosaicLayout(albums)

  const slice = queryMosaicViewport(tiles, { minX: -500, minY: -360, maxX: 500, maxY: 360 }, 240, 40, 20)
  assert.ok(slice.visible.length > 0 && slice.visible.length <= 40)
  assert.ok(slice.nearby.length <= 20)
  const visibleIds = new Set(slice.visible.map(t => t.id))
  for (const near of slice.nearby) {
    assert.equal(visibleIds.has(near.id), false)
  }
})
