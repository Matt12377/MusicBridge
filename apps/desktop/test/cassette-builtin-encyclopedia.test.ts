import assert from 'node:assert/strict'
import test from 'node:test'
import type { CanonicalReference, CollectionDescriptor } from '@music-bridge/contracts'
import { smartMatchCassetteReferences } from '../src/shared/cassette-match.js'
import { createBuiltinCassetteEncyclopedia } from '../src/main/builtin-cassette-encyclopedia.js'

const makeRef = (overrides: Partial<CanonicalReference>): CanonicalReference => ({
  referenceId: `ref-${overrides.brand ?? 'TDK'}-${overrides.model ?? 'SA'}-${overrides.edition ?? '1990'}`,
  bookId: 'cassette-book-cn-complete',
  brand: 'TDK',
  model: 'SA',
  series: '',
  edition: '1990',
  era: '1990',
  iec: 'II',
  lengths: [60],
  pages: ['020'],
  notes: '',
  confidence: 'high',
  image: { kind: 'none' },
  archive: { sha256: 'a'.repeat(64), primaryAssetId: 'sample_asset' },
  ...overrides,
})

const makeModel = (overrides: Partial<CollectionDescriptor>): CollectionDescriptor => ({
  brand: 'TDK',
  name: 'SA',
  edition: '',
  year: null,
  format: 'cassette',
  tapeType: 'II',
  identification: 'partial',
  ...overrides,
})

test('smartMatchCassetteReferences 归一化版次年份、括号颜色后缀、品牌别名、时长后缀与带型容错', () => {
  const entries = [
    makeRef({ brand: 'AXIA', model: 'AU-IV X', edition: '1991', iec: 'IV' }),
    makeRef({ brand: 'AXIA', model: 'Hello Kitty', edition: '1997', iec: 'II' }),
    makeRef({ brand: 'Scotch', model: '996 X-II 90', edition: '1993', iec: 'II' }),
    makeRef({ brand: 'SONY', model: 'HF-PRO', edition: '1986', iec: 'I' }),
    makeRef({ brand: 'AXIA', model: 'A2', edition: '2000', iec: 'II' }),
    makeRef({ brand: 'BASF', model: 'Chromdioxid', edition: '1971', iec: 'II' }),
    makeRef({ brand: 'SONY', model: 'DT-60', edition: '1990', iec: 'dat' }),
  ].map(ref => ({ ref }))

  assert.equal(smartMatchCassetteReferences(makeModel({ brand: 'AXIA', name: 'AU-IV X', edition: '1991 年版', year: 1991, tapeType: 'IV' }), entries).length, 1)
  assert.equal(smartMatchCassetteReferences(makeModel({ brand: 'AXIA', name: 'Hello Kitty(RED)', tapeType: 'II' }), entries).length, 1)
  assert.equal(smartMatchCassetteReferences(makeModel({ brand: '3M-SCOTCH', name: '996 XII', tapeType: 'II' }), entries).length, 1)
  assert.equal(smartMatchCassetteReferences(makeModel({ brand: 'SONY', name: 'HF-PRO46', tapeType: 'I' }), entries).length, 1)
  assert.equal(smartMatchCassetteReferences(makeModel({ brand: 'AXIA', name: 'A2', edition: '实物版次待核（参考图 2000 年）', tapeType: 'I' }), entries).length, 1)
  assert.equal(smartMatchCassetteReferences(makeModel({ brand: 'BASF', name: 'Chrondioxod', edition: '1971 年版', year: 1971, tapeType: 'II' }), entries).length, 1)
  // 绝不跨 DAT 与卡带
  assert.equal(smartMatchCassetteReferences(makeModel({ brand: 'SONY', name: 'DT-60', format: 'cassette', tapeType: 'I' }), entries).length, 0)
  assert.equal(smartMatchCassetteReferences(makeModel({ brand: 'SONY', name: 'DT-60', format: 'dat', tapeType: 'dat' }), entries).length, 1)
})

test('createBuiltinCassetteEncyclopedia 完整读取 692 款全图内置典藏包并阻止路径越界', async () => {
  const pack = createBuiltinCassetteEncyclopedia(() => ['/Volumes/LifeWeave/Developer/CommandLine/assets/cassette-encyclopedia-v1'])
  const catalog = await pack.getCatalog()
  assert.ok(catalog, '内置典藏包应可读')
  assert.equal(catalog.items.length, 692)
  assert.equal(catalog.items.filter(item => Boolean(item.archive?.primaryAssetId)).length, 692)
  assert.ok(catalog.monograph.coverPage)
  assert.ok(Object.keys(catalog.monograph.brandChapters).length >= 5)

  const first = catalog.items[0]!
  const img = await pack.readAsset(catalog.sha256, first.archive!.primaryAssetId!)
  assert.ok(img && img.bytes.length > 1000 && img.contentType === 'image/jpeg')
  assert.equal(img.bytes[0], 0xff)
  assert.equal(img.bytes[1], 0xd8)

  const cover = await pack.readPage(catalog.sha256, catalog.monograph.coverPage!.pageId)
  assert.ok(cover && cover.bytes.length > 5000 && cover.contentType === 'image/jpeg')

  // 非法资产 ID / 越界路径必须返回 null
  assert.equal(await pack.readAsset(catalog.sha256, '../encyclopedia.json'), null)
  assert.equal(await pack.readPage(catalog.sha256, '../../etc/passwd'), null)
})
