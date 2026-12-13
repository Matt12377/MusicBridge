import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeMosaicLayout,
  IncrementalMosaicPacker,
  MOSAIC_GAP_PX,
  MOSAIC_TILE_SIZES,
  queryMosaicVisible,
} from '../src/renderer/src/components/library/local-browser/mosaicLayout.js'
import { MosaicArtworkStore } from '../src/renderer/src/components/library/local-browser/mosaicArtworkStore.js'

test('9753 张专辑均衡多尺寸画廊排布：8 档尺寸、10px 呼吸间距、零重叠、居中且高紧致度', () => {
  const albums = Array.from({ length: 9753 }, (_, index) => ({
    id: `local-album-${index + 1}-${(index * 7919) % 997}`,
    hasArtwork: index % 8 !== 0,
  }))
  const started = performance.now()
  const { tiles, bounds } = computeMosaicLayout(albums)
  const elapsedMs = performance.now() - started

  assert.equal(tiles.length, 9753, '9,753 张专辑必须全部完整排布，不得丢弃尾项')
  assert.ok(elapsedMs < 600, `9,753 张排布应流畅完成，实际耗时 ${elapsedMs.toFixed(1)}ms`)
  assert.ok(bounds.width > 0 && bounds.height > 0)

  // 整体质心精准居中于 (0, 0)
  assert.ok(Math.abs(bounds.centerX) <= 180, `水平质心偏离原点过大: ${bounds.centerX}`)
  assert.ok(Math.abs(bounds.centerY) <= 180, `垂直质心偏离原点过大: ${bounds.centerY}`)

  // 8 档克制均衡的正方形边长全部呈现，最大/最小比不超过 2:1
  const allowedSizes = new Set<number>(MOSAIC_TILE_SIZES)
  const sizeCounts = new Map<number, number>()
  let summedArea = 0

  // 空间网格全量核查全部 9,753 张专辑之间必须严格保持 >= 10px 间距且零重叠
  const cellPx = 256
  const buckets = new Map<number, typeof tiles[number][]>()
  const keyOf = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768)

  for (const tile of tiles) {
    assert.ok(allowedSizes.has(tile.size), `出现非预期边长: ${tile.size}`)
    sizeCounts.set(tile.size, (sizeCounts.get(tile.size) ?? 0) + 1)
    summedArea += tile.size * tile.size

    const x0 = Math.floor((tile.x - MOSAIC_GAP_PX) / cellPx)
    const x1 = Math.floor((tile.x + tile.size + MOSAIC_GAP_PX) / cellPx)
    const y0 = Math.floor((tile.y - MOSAIC_GAP_PX) / cellPx)
    const y1 = Math.floor((tile.y + tile.size + MOSAIC_GAP_PX) / cellPx)
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = keyOf(cx, cy)
        const list = buckets.get(key)
        if (list) {
          for (const other of list) {
            const tooCloseX = tile.x < other.x + other.size + MOSAIC_GAP_PX && tile.x + tile.size + MOSAIC_GAP_PX > other.x
            const tooCloseY = tile.y < other.y + other.size + MOSAIC_GAP_PX && tile.y + tile.size + MOSAIC_GAP_PX > other.y
            assert.equal(tooCloseX && tooCloseY, false, `专辑 ${tile.id} 与 ${other.id} 重叠或间距小于 ${MOSAIC_GAP_PX}px`)
          }
          list.push(tile)
        } else {
          buckets.set(key, [tile])
        }
      }
    }
  }

  for (const size of MOSAIC_TILE_SIZES) {
    assert.ok((sizeCounts.get(size) ?? 0) > 400, `档位 ${size}px 数量分布不均衡: ${sizeCounts.get(size) ?? 0}`)
  }
  assert.equal(bounds.totalTileArea, summedArea)

  // 核心 70% 画布区域含呼吸间距紧致度应 >= 84%（既不空旷，也不窒息）
  const ix0 = bounds.minX + bounds.width * 0.15
  const ix1 = bounds.maxX - bounds.width * 0.15
  const iy0 = bounds.minY + bounds.height * 0.15
  const iy1 = bounds.maxY - bounds.height * 0.15
  let innerWithGap = 0
  for (const tile of tiles) {
    if (tile.x >= ix0 && tile.x + tile.size <= ix1 && tile.y >= iy0 && tile.y + tile.size <= iy1) {
      innerWithGap += (tile.size + MOSAIC_GAP_PX) * (tile.size + MOSAIC_GAP_PX)
    }
  }
  const innerDensity = innerWithGap / ((ix1 - ix0) * (iy1 - iy0))
  assert.ok(innerDensity >= 0.84, `核心画布区域紧致度偏低（显得过空）: ${(innerDensity * 100).toFixed(1)}%`)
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
  assert.equal(filtered.tiles[0]!.x, Math.round(-filtered.tiles[0]!.size / 2))
  assert.equal(filtered.tiles[0]!.y, Math.round(-filtered.tiles[0]!.size / 2))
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

test('画廊持久化封面缓存：存后常驻不卸载、按专辑或全量精准失效、无 IndexedDB 时安全水合', async () => {
  const store = new MosaicArtworkStore()
  const hydratedCount = await store.hydrateVisible(new Map([['missing', 'album']]))
  assert.equal(store.needsRead('missing'), false)
  assert.equal(store.needsRead('outside'), true)
  assert.equal(hydratedCount, 0)

  const sampleJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q=='
  const url1 = store.saveFromDataUrl('["alb-1","r1","e1","t1","rev1"]', 'alb-1', sampleJpeg)
  const url2 = store.saveFromDataUrl('["alb-2","r1","e2","t2","rev1"]', 'alb-2', sampleJpeg)
  assert.ok(url1.length > 0 && url2.length > 0)
  assert.equal(store.size, 2)
  // 同一 identity 重复写入必须复用原 URL 引用
  assert.equal(store.saveFromDataUrl('["alb-1","r1","e1","t1","rev1"]', 'alb-1', sampleJpeg), url1)

  // 单专辑失效仅清理目标专辑，不影响其余已存封面
  let notified = 0
  const unsub = store.subscribe(() => { notified++ })
  store.invalidateAlbum('alb-1')
  assert.equal(store.has('["alb-1","r1","e1","t1","rev1"]'), false)
  assert.equal(store.has('["alb-2","r1","e2","t2","rev1"]'), true)
  assert.equal(notified, 1)

  // 全量失效清空所有条目
  store.invalidateAlbum(null)
  assert.equal(store.size, 0)
  assert.equal(notified, 2)
  unsub()
})
