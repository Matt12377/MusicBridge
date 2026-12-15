import assert from 'node:assert/strict'
import test from 'node:test'
import { ref, shallowRef } from 'vue'
import type {
  AlbumDetail,
  AlbumSummary,
  LocalAlbumFilterCounts,
  LocalAlbumPage,
  LocalAlbumSummary,
  LocalAlbumTrackPage,
  LocalLibraryTrackDetail,
  MousaRecordingSummary,
  Page,
} from '@music-bridge/contracts'
import {
  canOpenRecordingAlbum,
  resolveLocalTrackAlbumReference,
  resolveNeteaseAlbumSummary,
  type LocalTrackAlbumResolverApi,
  type NeteaseAlbumResolverApi,
} from '../src/renderer/src/composables/catalog/resolveTrackAlbumTarget.js'
import { useCatalogAlbumNavigation } from '../src/renderer/src/composables/catalog/useCatalogAlbumNavigation.js'

const EMPTY_COUNTS: LocalAlbumFilterCounts = {
  all: 1,
  'missing-artwork': 0,
  'has-artwork': 1,
  'cue-unsplit': 0,
  'metadata-issue': 0,
  'parse-failed': 0,
  'loose-audio': 0,
  'track-named-audio': 0,
  'missing-lyrics': 0,
}

function makeAlbumSummary(overrides: Partial<LocalAlbumSummary> = {}): LocalAlbumSummary {
  return {
    id: 'alb-tw',
    kind: 'source-directory',
    rootId: 'root-1',
    editionId: null,
    title: '#1 to Infinity',
    artists: ['Mariah Carey'],
    year: '2015',
    versionLabel: '台湾版',
    sourceLabel: 'NAS',
    trackCount: 18,
    representativeTrackId: 'track-rep-tw',
    revision: 'rev-tw',
    artworkAvailable: true,
    artworkState: 'available',
    audioFormats: ['flac'],
    statuses: [],
    ...overrides,
  }
}

function makeTrackDetail(trackId: string, album = '#1 to Infinity', artist = 'Mariah Carey'): LocalLibraryTrackDetail {
  return {
    track: { id: trackId, assetId: `asset-${trackId}`, selectionRevision: '1', segment: null },
    asset: {
      id: `asset-${trackId}`,
      libraryRootId: 'root-1',
      sourceRootId: 'root-1',
      rootRevision: '1',
      fileRevision: '1',
      locationRevision: '1',
      sampleFrames: '441000',
      timebaseHz: 44100,
    },
    metadata: {
      raw: { title: 'Hero', artist, album },
      override: null,
      effective: { title: 'Hero', artist, album },
    },
    versionTokens: [],
    editions: [],
    fileParameters: null,
  }
}

test('resolveLocalTrackAlbumReference returns O(1) hit when representativeTrackId matches without loading track pages', async () => {
  let trackPageCalls = 0
  const album = makeAlbumSummary({ id: 'alb-exact', representativeTrackId: 'track-1', revision: 'rev-exact' })
  const api: LocalTrackAlbumResolverApi = {
    async getLocalLibraryTrackDetail(id) { return makeTrackDetail(id) },
    async queryLocalAlbums(req): Promise<LocalAlbumPage> {
      return { query: req.query, rootId: req.rootId, filter: req.filter, offset: 0, limit: req.limit, total: 1, hasMore: false, counts: EMPTY_COUNTS, items: [album] }
    },
    async getLocalAlbumTracks(): Promise<LocalAlbumTrackPage> {
      trackPageCalls++
      throw new Error('should not fetch tracks when representativeTrackId already matches')
    },
  }

  const target = await resolveLocalTrackAlbumReference({ trackId: 'track-1' }, api)
  assert.deepEqual(target, { albumKey: 'alb-exact', rootId: 'root-1', revision: 'rev-exact' })
  assert.equal(trackPageCalls, 0)
})

test('resolveLocalTrackAlbumReference disambiguates multi-edition albums by verifying exact track membership', async () => {
  const tw = makeAlbumSummary({ id: 'alb-tw', revision: 'rev-tw', versionLabel: '台湾版', representativeTrackId: 'track-tw-1' })
  const jp = makeAlbumSummary({ id: 'alb-jp', revision: 'rev-jp', versionLabel: '日版', representativeTrackId: 'track-jp-1' })

  const api: LocalTrackAlbumResolverApi = {
    async getLocalLibraryTrackDetail(id) { return makeTrackDetail(id) },
    async queryLocalAlbums(req): Promise<LocalAlbumPage> {
      return { query: req.query, rootId: req.rootId, filter: req.filter, offset: 0, limit: req.limit, total: 2, hasMore: false, counts: { ...EMPTY_COUNTS, all: 2 }, items: [tw, jp] }
    },
    async getLocalAlbumTracks(req): Promise<LocalAlbumTrackPage> {
      const album = req.albumKey === 'alb-jp' ? jp : tw
      const memberTrackId = req.albumKey === 'alb-jp' ? 'track-jp-7' : 'track-tw-7'
      const memberDetail = makeTrackDetail(memberTrackId)
      return {
        albumKey: req.albumKey,
        rootId: req.rootId,
        offset: 0,
        limit: req.limit,
        total: 1,
        hasMore: false,
        album,
        items: [{
          facts: memberDetail,
          disc: 1,
          trackNumber: 7,
          sequence: 7,
          statuses: [],
        }],
      }
    },
  }

  const target = await resolveLocalTrackAlbumReference({ trackId: 'track-jp-7' }, api)
  assert.deepEqual(target, { albumKey: 'alb-jp', rootId: 'root-1', revision: 'rev-jp' })
})

test('resolveLocalTrackAlbumReference falls back to title+artist match when track was governance-merged', async () => {
  const primary = makeAlbumSummary({ id: 'alb-primary', revision: 'rev-p', title: 'SHOW YOUR LOVE', artists: ['蔡依林'] })
  const api: LocalTrackAlbumResolverApi = {
    async getLocalLibraryTrackDetail() { throw new Error('suppressed track id') },
    async queryLocalAlbums(req): Promise<LocalAlbumPage> {
      return { query: req.query, rootId: req.rootId, filter: req.filter, offset: 0, limit: req.limit, total: 1, hasMore: false, counts: EMPTY_COUNTS, items: [primary] }
    },
    async getLocalAlbumTracks(req): Promise<LocalAlbumTrackPage> {
      return { albumKey: req.albumKey, rootId: req.rootId, offset: 0, limit: req.limit, total: 0, hasMore: false, album: primary, items: [] }
    },
  }

  const target = await resolveLocalTrackAlbumReference(
    { trackId: 'suppressed-id', albumHint: 'SHOW YOUR LOVE', artists: ['蔡依林'] },
    api,
  )
  assert.deepEqual(target, { albumKey: 'alb-primary', rootId: 'root-1', revision: 'rev-p' })
})

test('resolveNeteaseAlbumSummary uses direct albumId first and falls back to searchAlbums', async () => {
  const api: NeteaseAlbumResolverApi = {
    async getAlbum(id): Promise<AlbumDetail> {
      return {
        id,
        name: '范特西',
        artistName: '周杰伦',
        tracks: { items: [], offset: 0, limit: 1, total: 10, hasMore: true },
      }
    },
    async searchAlbums(): Promise<Page<AlbumSummary>> {
      return {
        items: [{ id: '9988', name: '七里香', artistName: '周杰伦' }],
        offset: 0,
        limit: 10,
        total: 1,
        hasMore: false,
      }
    },
  }

  const direct = await resolveNeteaseAlbumSummary({ albumId: '18918', albumTitle: '范特西', artists: ['周杰伦'] }, api)
  assert.equal(direct?.id, '18918')

  const searched = await resolveNeteaseAlbumSummary({ albumTitle: '七里香', artists: ['周杰伦'] }, api)
  assert.equal(searched?.id, '9988')
})

test('canOpenRecordingAlbum hides button for unresolvable roon-only or non-album tracks', () => {
  const base: MousaRecordingSummary = {
    recordingId: 'rec-1',
    workKey: 'wk-1',
    title: '痴心换情深',
    artists: ['周慧敏'],
    versionMarkers: [],
    language: 'yue',
    sources: [],
  }
  assert.equal(canOpenRecordingAlbum({ ...base, sources: [{ sourceKind: 'roon', sourceEntityId: 'r:1', playable: true }] }), false)
  assert.equal(canOpenRecordingAlbum({ ...base, sources: [{ sourceKind: 'netease', sourceEntityId: '123', playable: true }] }), false)
  assert.equal(canOpenRecordingAlbum({ ...base, album: '成长', sources: [{ sourceKind: 'netease', sourceEntityId: '123', playable: true }] }), true)
  assert.equal(canOpenRecordingAlbum({ ...base, sources: [{ sourceKind: 'local', sourceEntityId: 'track-1', playable: true }] }), true)
})

test('useCatalogAlbumNavigation.openReference opens album with deferGallery and returns cleanly to mousa-daily35', async () => {
  const currentView = ref<'mousa-daily35' | 'local-library' | 'search' | 'roon-artists'>('mousa-daily35')
  const activeSource = shallowRef<{ type: 'mousa-daily35' | 'local-library' }>({ type: 'mousa-daily35' })
  let scrollTop = 340
  const scrollHost = {
    get scrollTop() { return scrollTop },
    scrollTo({ top }: { top: number }) { scrollTop = top },
  }
  const activatedWith: Array<{ deferGallery?: boolean } | undefined> = []
  const openedRefs: Array<{ albumKey: string; rootId: string; revision: string }> = []
  let closedCount = 0

  const nav = useCatalogAlbumNavigation({
    journey: {
      currentView: currentView as never,
      sidebar: {
        activeSource: activeSource as never,
        setActiveSource(next: never) { activeSource.value = next },
      } as never,
      contentScroll: ref(scrollHost) as never,
      navigate(view) { currentView.value = view as typeof currentView.value },
    },
    catalog: {
      captureReturnLocation() { throw new Error('should not call catalog return for mousa-daily35') },
    },
    browser: {
      async activate(opts) { activatedWith.push(opts) },
      async openAlbumReference(refValue) { openedRefs.push(refValue) },
      closeAlbum() { closedCount++; return null },
    },
    selectAlbumView() {},
    afterRender: async () => {},
  })

  await nav.openReference({ albumKey: 'alb-1', rootId: 'root-1', revision: 'rev-1' }, '返回今日私藏')
  assert.equal(currentView.value, 'local-library')
  assert.equal(nav.backLabel.value, '返回今日私藏')
  assert.deepEqual(activatedWith, [{ deferGallery: true }])
  assert.deepEqual(openedRefs, [{ albumKey: 'alb-1', rootId: 'root-1', revision: 'rev-1' }])

  scrollTop = 0
  await nav.back()
  assert.equal(currentView.value, 'mousa-daily35')
  assert.equal(nav.backLabel.value, undefined)
  assert.equal(scrollTop, 340)
  assert.ok(closedCount >= 2)
  nav.dispose()
})
