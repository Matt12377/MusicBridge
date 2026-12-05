import assert from 'node:assert/strict'
import test from 'node:test'
import type { CanonicalReference, CollectionModel } from '@music-bridge/contracts'
import { referencesForPurchasedTape } from '../src/main/mobile-cassette-catalog.js'

const model: CollectionModel = {
  id: '11111111-1111-4111-8111-111111111111', brand: '测试品牌', name: 'Sound Pro', edition: '', year: null,
  format: 'cassette', tapeType: 'II', identification: 'partial', revision: 1, lengths: [60],
  minimumSealedReserve: 0, collectorPolicy: 'normal',
  counts: { total: 1, sealedBlank: 1, openedBlank: 0, legacyUsed: 0, recorded: 0, reserved: 0, unavailable: 0, unknown: 0 },
}

function entry(name: string, edition: string, lengths: number[] = [60]) {
  const ref: CanonicalReference = { bookId: 'synthetic', referenceId: 'synthetic-' + edition, brand: model.brand,
    model: name, series: '', edition, era: edition, lengths, iec: 'II', image: { kind: 'none' },
    pages: ['1'], notes: '', confidence: 'high' }
  return { ref, revision: 'revision', matches: [] }
}

const oldEdition = entry('Sound Pro', '1985')
const purchasedEdition = entry('Sound Pro', '1987')

test('型号带颜色、首版备注或购入时长时，按同一品牌、对应年份检索参考图', () => {
  for (const name of ['Sound Pro（白色）', 'Sound Pro(BLACK)', 'Sound Pro(首版)', 'Sound Pro60']) {
    const result = referencesForPurchasedTape({ ...model, name }, [oldEdition, purchasedEdition], ['1987'])
    assert.deepEqual(result.entries, [purchasedEdition])
    assert.equal(result.match, 'model')
  }
})

test('正式型号优先，未知后缀、不同带型和未记载的时长不作为相同型号', () => {
  const exact = entry('Sound Pro(Black)', '1987')
  assert.deepEqual(referencesForPurchasedTape({ ...model, name: exact.ref.model }, [purchasedEdition, exact], ['1987']).entries, [exact])
  for (const name of ['Sound Pro(P)', 'Sound Pro2', 'Sound Pro90']) {
    assert.equal(referencesForPurchasedTape({ ...model, name }, [purchasedEdition], ['1987']).entries.length, 0)
  }
  assert.equal(referencesForPurchasedTape({ ...model, name: 'Sound Pro60' }, [entry('Sound Pro', '1987', [46])], ['1987']).entries.length, 0)
  assert.equal(referencesForPurchasedTape({ ...model, name: 'Sound Pro(white)', tapeType: 'IV' }, [purchasedEdition], ['1987']).entries.length, 0)
})
