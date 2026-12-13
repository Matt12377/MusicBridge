import assert from 'node:assert/strict'
import test from 'node:test'
import type { LocalAlbumSummary } from '@music-bridge/contracts'
import {
  isLocalAlbumMaster,
  isLocalAlbumSplit,
  isLocalAlbumWholeDisc,
  localAlbumDetailBadges,
  localAlbumIdentity,
  localAlbumPrimaryBadge,
} from '../src/renderer/src/components/library/local-browser/presentation.js'

function makeAlbum(patch: Partial<LocalAlbumSummary> = {}): LocalAlbumSummary {
  return {
    id: 'directory-abc',
    kind: 'source-directory',
    rootId: '11111111-1111-4111-8111-111111111111',
    editionId: null,
    title: '江南 [内地版]',
    artists: ['林俊杰'],
    year: '2004',
    versionLabel: '内地版',
    sourceLabel: '华语',
    trackCount: 14,
    representativeTrackId: '22222222-2222-4222-8222-222222222222',
    revision: 'rev-1',
    artworkAvailable: true,
    artworkState: 'available',
    audioFormats: ['wav'],
    statuses: ['has-artwork'],
    ...patch,
  }
}

test('Item 8: 本地曲库母带与已分轨标识区分准确', () => {
  const split = makeAlbum()
  assert.equal(isLocalAlbumSplit(split), true)
  assert.equal(isLocalAlbumWholeDisc(split), false)
  assert.equal(isLocalAlbumMaster(split), false)
  assert.equal(localAlbumPrimaryBadge(split), null)
  assert.match(localAlbumIdentity(split), /已分轨 · 14 首/u)
  assert.deepEqual(localAlbumDetailBadges(split).map(b => b.label), ['已分轨'])

  const wholeSplit = makeAlbum({ title: '2004-江南[内地版][WAV]', trackCount: 1, masterKind: 'whole-disc-split', versionLabel: null })
  assert.equal(isLocalAlbumSplit(wholeSplit), false)
  assert.equal(isLocalAlbumWholeDisc(wholeSplit), true)
  assert.equal(isLocalAlbumMaster(wholeSplit), true)
  assert.deepEqual(localAlbumPrimaryBadge(wholeSplit), { label: '整轨备份 · 另有分轨', tone: 'whole-disc-split' })
  assert.match(localAlbumIdentity(wholeSplit), /整轨备份 · 1 轨（另有分轨）/u)
  assert.deepEqual(localAlbumDetailBadges(wholeSplit).map(b => b.label), ['整轨备份 · 另有分轨版'])

  const wholeUnsplit = makeAlbum({ title: '1994-真的爱你[引进版][WAV]', trackCount: 1, masterKind: 'whole-disc-unsplit', statuses: ['has-artwork', 'cue-unsplit'] })
  assert.equal(isLocalAlbumSplit(wholeUnsplit), false)
  assert.equal(isLocalAlbumWholeDisc(wholeUnsplit), true)
  assert.deepEqual(localAlbumPrimaryBadge(wholeUnsplit), { label: '整轨母带 · 未分轨', tone: 'whole-disc-unsplit' })

  const studioMaster = makeAlbum({ title: 'JJ陆 [MASTER]', masterKind: 'studio-master', versionLabel: null })
  assert.equal(isLocalAlbumSplit(studioMaster), true)
  assert.equal(isLocalAlbumMaster(studioMaster), true)
  assert.deepEqual(localAlbumPrimaryBadge(studioMaster), { label: '母带', tone: 'master' })
  assert.deepEqual(localAlbumDetailBadges(studioMaster).map(b => b.label), ['母带版', '已分轨'])

  const dsd = makeAlbum({ title: 'DSD精选', audioFormats: ['dsd'] })
  assert.equal(isLocalAlbumMaster(dsd), true)
  assert.deepEqual(localAlbumPrimaryBadge(dsd), { label: 'DSD 母盘', tone: 'dsd' })
  assert.deepEqual(localAlbumDetailBadges(dsd).map(b => b.label), ['DSD 母盘', '已分轨'])

  const hires = makeAlbum({ title: 'Live Session', audioFormats: ['hires', 'flac'] })
  assert.equal(isLocalAlbumSplit(hires), true)
  assert.deepEqual(localAlbumPrimaryBadge(hires), { label: 'Hi-Res', tone: 'hires' })
  assert.deepEqual(localAlbumDetailBadges(hires).map(b => b.label), ['Hi-Res', '已分轨'])
})
