import assert from 'node:assert/strict'
import test from 'node:test'
import type { CollectionModel } from '@music-bridge/contracts'
import { inventoryCsv } from '../src/renderer/src/components/collection/inventory-csv.js'

function model(index: number): CollectionModel {
  return { id: String(index), revision: 1, brand: '测试品牌', name: index === 6000 ? '型号,"终版"\n第二行' : String(index),
    edition: '', year: null, format: 'cassette', tapeType: 'II', identification: 'partial',
    collectorPolicy: 'normal', minimumSealedReserve: 0, lengths: [60, 90],
    counts: { total: 1, sealedBlank: 1, openedBlank: 0, recorded: 0, reserved: 0, unknown: 0, legacyUsed: 0, unavailable: 0 } }
}
const page = (rows: CollectionModel[], offset: number, limit: number) =>
  ({ items: rows.slice(offset, offset + limit), total: rows.length, limit, offset, hasMore: offset + limit < rows.length })

test('导出 6001 个型号，保留末条的引号与换行', async () => {
  const rows = Array.from({ length: 6001 }, (_, index) => model(index))
  const result = await inventoryCsv(async offset => page(rows, offset, 100))
  assert.equal(result.count, 6001)
  assert.ok(result.csv.includes('"型号,""终版""\n第二行"'))
  assert.equal((await inventoryCsv(async offset => page([], offset, 100))).count, 0)
})

test('导出拒绝重复行、停滞分页和复核时变化的库存统计', async () => {
  await assert.rejects(inventoryCsv(async offset => page([model(0), model(0)], offset, 1)), /重新导出/u)
  await assert.rejects(inventoryCsv(async () => ({ items: [], offset: 0, limit: 100, total: 1, hasMore: true })), /重新导出/u)
  let reads = 0
  await assert.rejects(inventoryCsv(async offset => {
    const item = model(0)
    item.counts.total = ++reads
    return page([item], offset, 1)
  }), /重新导出/u)
})
