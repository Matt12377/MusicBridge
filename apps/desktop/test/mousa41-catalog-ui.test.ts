import assert from 'node:assert/strict'
import test from 'node:test'
import type { LocalAlbumSummary, LocalArtistSummary, Page, TrackSummary } from '@music-bridge/contracts'
import { groupCatalogArtists, localArtistItem, neteaseArtistItem, roonCatalogItem, type CatalogItem, type CatalogPage } from '../src/renderer/src/composables/catalog/catalog-presentation.js'
import { createCatalogLocalAlbumArtworkLoader } from '../src/renderer/src/composables/catalog/local-album-artwork.js'
import {
  createLocalArtistArtworkLoader,
  extractArtistLookupCandidates,
  isUsablePortraitUrl,
  pickRepresentativeLocalAlbums,
} from '../src/renderer/src/composables/catalog/local-artist-artwork.js'
import { useCatalogExperience, type CatalogDataPort } from '../src/renderer/src/composables/catalog/useCatalogExperience.js'
import { readCatalogPlaybackPrefix, readCatalogRoonPlaybackPrefix } from '../src/renderer/src/composables/catalog/catalog-playback-selection.js'
import { sidebarSearchKeyAction } from '../src/renderer/src/components/sidebar/sidebar-search-model.js'

const local = (linkedNeteaseId?: string): LocalArtistSummary => ({ id: `local-artist:${'a'.repeat(64)}`, name: '同名艺人', source: 'local', albumCount: 2, trackCount: 7, ...(linkedNeteaseId ? { linkedNeteaseId } : {}) })
const empty = (): CatalogPage => ({ items: [], offset: 0, limit: 24, total: 0, hasMore: false, revision: 'r1' })
const page = (item: CatalogItem): CatalogPage => ({ ...empty(), items: [item], total: 1 })
function gate<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes }); return { promise, resolve } }
const turn = () => new Promise<void>(yes => setImmediate(yes))
function port(overrides: Partial<CatalogDataPort> = {}): CatalogDataPort {
  return { search: async () => empty(), suggest: async () => [], artists: async () => empty(), artist: async () => ({ artist: local() }),
    artistAlbums: async () => empty(), artistTracks: async () => empty(), remoteDetail: async () => empty(), artistMatches: async () => [], bindArtist: async () => ({ artist: local() }), ...overrides }
}

test('4.1 同名未绑定不合卡，明确人物ID关联才共卡并保留两个来源及本地计数', () => {
  const remote = neteaseArtistItem({ id: '12', name: '同名艺人' })
  assert.equal(groupCatalogArtists([localArtistItem(local()), remote]).length, 2)
  const groups = groupCatalogArtists([localArtistItem(local('12')), remote])
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0]!.entries.map(item => item.source), ['local', 'netease'])
  assert.equal(groups[0]!.localAlbumCount, 2); assert.equal(groups[0]!.localTrackCount, 7)
  assert.equal(groupCatalogArtists([localArtistItem(local('13')), remote]).length, 2)
})

test('4.1 统一搜索的单来源人物卡只保留该来源入口，资料头像不扩大范围', async t => {
  const portrait = 'https://example.invalid/netease-portrait.jpg'
  const items = {
    local: localArtistItem(local('12'), portrait),
    netease: neteaseArtistItem({ id: '12', name: '同名艺人' }),
    roon: roonCatalogItem({ reference: 'roon-artist-1', kind: 'artist', title: '同名艺人' }),
  }
  const model = useCatalogExperience(port({ search: async (source, kind) => kind === 'artists' ? page(items[source]) : empty() }))
  t.after(() => model.dispose())
  await model.search('同名艺人')
  assert.deepEqual(model.artistCards.value.map(card => card.entries.map(item => item.source)), [['local', 'netease'], ['roon']])
  for (const source of ['local', 'netease', 'roon'] as const) {
    model.selectSource(source)
    assert.equal(model.artistCards.value.length, 1)
    assert.deepEqual(model.artistCards.value[0]!.entries.map(item => item.key), [items[source].key])
    if (source === 'local') assert.equal(model.artistCards.value[0]!.artworkUrl, portrait)
  }
  model.selectSource('all')
  assert.deepEqual(model.artistCards.value.map(card => card.entries.map(item => item.source)), [['local', 'netease'], ['roon']])
})

test('4.1 已确认关联缺少远端搜索结果时全部来源仍保留入口，本地筛选不改变艺术家列表', async t => {
  const item = localArtistItem(local('12'))
  const model = useCatalogExperience(port({ artists: async () => page(item),
    search: async (source, kind) => source === 'local' && kind === 'artists' ? page(item) : empty() }))
  t.after(() => model.dispose())
  await model.loadArtists(); await model.search('同名艺人')
  assert.deepEqual(model.artistCards.value[0]!.entries.map(entry => entry.source), ['local', 'netease'])
  assert.equal(model.artistCards.value[0]!.entries[0]!.identity.type, 'local-artist')
  assert.deepEqual(model.artistCards.value[0]!.entries[1]!.identity, { type: 'netease-artist', value: { id: '12', name: '同名艺人' } })
  model.selectSource('local')
  assert.deepEqual(model.artistCards.value[0]!.entries.map(entry => entry.source), ['local'])
  assert.deepEqual(model.libraryCards.value[0]!.entries.map(entry => entry.source), ['local', 'netease'])
  model.selectSource('all')
  assert.deepEqual(model.artistCards.value[0]!.entries.map(entry => entry.source), ['local', 'netease'])
})

test('4.1 详情关联资料晚到后继续遵守当前单来源范围，切回全部来源才展示关联入口', async t => {
  const held = gate<{ artist: LocalArtistSummary; artworkUrl: string }>()
  const remote = neteaseArtistItem({ id: '12', name: '同名艺人' })
  const model = useCatalogExperience(port({ artist: async () => held.promise,
    search: async (source, kind) => kind !== 'artists' ? empty() : source === 'local' ? page(localArtistItem(local()))
      : source === 'netease' ? page(remote) : empty() }))
  t.after(() => model.dispose())
  await model.search('同名艺人')
  const detail = model.openDetail(localArtistItem(local()))
  model.selectSource('netease'); model.selectSource('local')
  held.resolve({ artist: local('12'), artworkUrl: 'https://example.invalid/late-portrait.jpg' })
  await detail
  assert.equal(model.sourceFilter.value, 'local')
  assert.equal(model.detail.value?.profile?.artist.linkedNeteaseId, '12')
  assert.equal(model.artistCards.value[0]!.artworkUrl, 'https://example.invalid/late-portrait.jpg')
  assert.deepEqual(model.artistCards.value[0]!.entries.map(item => item.source), ['local'])
  model.selectSource('all')
  assert.deepEqual(model.artistCards.value[0]!.entries.map(item => item.source), ['local', 'netease'])
})

test('4.1 某来源慢或鉴权失败不挡住其它来源，旧查询晚回包不覆盖新查询', async t => {
  const held = gate<CatalogPage>()
  const model = useCatalogExperience(port({ search: async (source, kind, query) => {
    if (query === '旧查询' && source === 'roon') return held.promise
    if (source === 'netease') throw new Error('[AUTH_REQUIRED] 登录')
    return kind === 'artists' ? page(localArtistItem({ ...local(), name: query })) : empty()
  } }))
  t.after(() => model.dispose())
  const first = model.search('旧查询'); await turn()
  assert.equal(model.searchSections.local.artists.items[0]?.title, '旧查询')
  assert.match(model.searchSections.netease.artists.error, /请先登录/u)
  assert.equal(model.searchSections.roon.artists.loading, true)
  await model.search('新查询')
  held.resolve(page(neteaseArtistItem({ id: '99', name: '旧回包' }))); await first
  assert.equal(model.searchSections.local.artists.items[0]?.title, '新查询')
  assert.ok(model.searchSections.roon.artists.items.every(item => item.title !== '旧回包'))
})

test('4.1 草稿预览与已提交结果隔离，来源失效时晚回包不复活旧结果', async t => {
  const held = gate<CatalogPage>()
  const model = useCatalogExperience(port({ search: async (source, kind, query) => query === '预览' && source === 'netease' ? held.promise
    : kind === 'artists' ? page(localArtistItem({ ...local(), name: query })) : empty() }))
  t.after(() => model.dispose())
  await model.search('原结果')
  model.invalidatePreview('预览'); const work = model.preview('预览'); await turn()
  assert.equal(model.query.value, '原结果'); assert.equal(model.searchSections.local.artists.items[0]?.title, '原结果')
  model.invalidateSource('netease'); held.resolve(page(neteaseArtistItem({ id: '7', name: '旧账号' }))); await work
  assert.ok(model.suggestions.value.every(item => item.title !== '旧账号'))
  assert.equal(model.searchSections.local.artists.items[0]?.title, '原结果')
})

test('4.1 未知关联写不自动重发，关闭重开仍须先读回再允许新决定', async t => {
  let writes = 0, profileReads = 0
  const model = useCatalogExperience(port({ artist: async () => { profileReads++; return { artist: local(profileReads > 1 ? '12' : undefined) } },
    bindArtist: async () => { writes++; throw new Error('合成未知结果') } }))
  t.after(() => model.dispose())
  await model.openDetail(localArtistItem(local()))
  assert.equal(model.detail.value?.albums.loading, false); assert.equal(model.detail.value?.tracks.loading, false)
  model.openBinding(); await model.bind('12'); await model.bind('12')
  assert.equal(writes, 1); assert.match(model.bindingError.value, /尚未确认/u)
  model.closeBinding(); model.openBinding(); await model.bind('12')
  assert.equal(writes, 1); assert.match(model.bindingError.value, /尚未确认/u)
  await model.refreshProfile()
  assert.equal(model.detail.value?.profile?.artist.linkedNeteaseId, '12'); assert.equal(model.bindingError.value, '')
})

test('4.1 资料鉴权失败保留本地详情各分区并显示真实状态', async t => {
  const model = useCatalogExperience(port({ artist: async () => { throw new Error('[AUTH_REQUIRED] 合成登录状态') } }))
  t.after(() => model.dispose())
  await model.openDetail(localArtistItem(local()))
  assert.match(model.detail.value?.profileError ?? '', /请先登录/u)
  for (const kind of ['albums', 'appearsOn', 'tracks'] as const) { assert.equal(model.detail.value?.[kind].loading, false); assert.equal(model.detail.value?.[kind].error, '') }
})

test('4.1 详情取得明确关联后立即更新原列表和共卡，无需重新搜索', async t => {
  const model = useCatalogExperience(port({ artists: async () => page(localArtistItem(local())), artist: async () => ({ artist: local('12'), artworkUrl: 'https://example.invalid/portrait.jpg' }),
    search: async (source, kind) => kind !== 'artists' ? empty() : source === 'local' ? page(localArtistItem(local())) : source === 'netease' ? page(neteaseArtistItem({ id: '12', name: '同名艺人' })) : empty() }))
  t.after(() => model.dispose())
  await model.loadArtists(); await model.search('同名艺人')
  assert.equal(model.artistCards.value.length, 2)
  await model.openDetail(localArtistItem(local()))
  assert.equal(model.artistCards.value.length, 1); assert.equal(model.libraryCards.value[0]?.entries.length, 2)
  assert.equal(model.libraryCards.value[0]?.artworkUrl, 'https://example.invalid/portrait.jpg')
})

test('4.1 键盘IME期间不选择，空Enter不提交，Esc只关，下拉上下键含查看全部', () => {
  const base = { open: true, highlighted: -1, count: 3, query: '艺人', composing: false }
  assert.deepEqual(sidebarSearchKeyAction({ ...base, key: 'Enter', composing: true }), { type: 'none' })
  assert.deepEqual(sidebarSearchKeyAction({ ...base, key: 'Enter', query: '  ' }), { type: 'none' })
  assert.deepEqual(sidebarSearchKeyAction({ ...base, key: 'Escape' }), { type: 'close' })
  assert.deepEqual(sidebarSearchKeyAction({ ...base, key: 'ArrowDown' }), { type: 'highlight', index: 0 })
  assert.deepEqual(sidebarSearchKeyAction({ ...base, key: 'ArrowUp', highlighted: 0 }), { type: 'highlight', index: 3 })
  assert.deepEqual(sidebarSearchKeyAction({ ...base, key: 'Enter', highlighted: 3 }), { type: 'submit' })
})

test('4.1 后页歌曲先定位原选择，前缀留给原渐进队列继续消费，不静默改播首曲', async () => {
  const calls: number[] = []
  const load = async (window: { offset: number; limit: number }): Promise<Page<TrackSummary>> => {
    calls.push(window.offset)
    return { ...window, total: 250, hasMore: window.offset + window.limit < 250,
      items: Array.from({ length: Math.min(window.limit, 250 - window.offset) }, (_, n) => ({ id: String(window.offset + n), title: '合成歌曲', artists: [], album: '' })) }
  }
  const prefix = await readCatalogPlaybackPrefix(load, '137')
  assert.deepEqual(calls, [0, 100]); assert.equal(prefix.items.findIndex(item => item.id === '137'), 137)
  assert.equal(prefix.offset, 0); assert.equal(prefix.limit, 200); assert.equal(prefix.hasMore, true)
  await assert.rejects(readCatalogPlaybackPrefix(load, '不存在'), /所选歌曲已不在/u)
})

test('4.1 Roon搜索后页保持原epoch，换代拒绝组队', async () => {
  const calls: number[] = []
  const load = async (window: { offset: number; limit: number }) => { calls.push(window.offset); return { ...window, sourceEpoch: 'epoch-a', items: [{ reference: window.offset ? 'selected' : 'first', kind: 'track' as const, title: '合成曲目' }], hasMore: window.offset === 0, nextOffset: window.offset + 100, complete: window.offset > 0 } }
  const prefix = await readCatalogRoonPlaybackPrefix(load, 'selected')
  assert.deepEqual(calls, [0, 100]); assert.equal(prefix.items.length, 2); assert.equal(prefix.sourceEpoch, 'epoch-a')
  await assert.rejects(readCatalogRoonPlaybackPrefix(async window => ({ ...await load(window), sourceEpoch: window.offset ? 'epoch-b' : 'epoch-a' }), 'selected'), /上下文已变化/u)
})

test('4.1 本地艺术家头像：优先Roon真实头像→网易云真实头像→自有专辑封面，零专辑不贴合辑图且过滤占位图与乱码', async () => {
  assert.deepEqual(extractArtistLookupCandidates('???&???'), [])
  assert.deepEqual(extractArtistLookupCandidates('[捌零音乐WWW.PT80.COM]陈绮贞'), ['陈绮贞', '[捌零音乐WWW.PT80.COM]陈绮贞'])
  assert.deepEqual(extractArtistLookupCandidates('A-Lin (黃麗玲)'), ['A-Lin (黃麗玲)', 'A-Lin', '黃麗玲'])
  assert.equal(isUsablePortraitUrl('https://p1.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg'), false)
  assert.equal(isUsablePortraitUrl('https://p2.music.126.net/real-portrait/123456.jpg'), true)

  const rootId = '22222222-2222-4222-8222-222222222222'
  const mkAlbum = (id: string, artworkAvailable: boolean, artworkState: 'available' | 'missing' | 'unknown'): LocalAlbumSummary => ({
    id, kind: 'source-directory', rootId, editionId: null, title: id, artists: ['合成艺人'], year: null, versionLabel: null,
    trackCount: 3, representativeTrackId: '33333333-3333-4333-8333-333333333333', revision: 'r1', artworkAvailable, artworkState, statuses: [],
  })
  const missingAlbum = mkAlbum('alb-missing', false, 'missing')
  const unknownAlbum = mkAlbum('alb-unknown', false, 'unknown')
  const readyAlbum = mkAlbum('alb-ready', true, 'available')
  assert.deepEqual(pickRepresentativeLocalAlbums([missingAlbum, unknownAlbum, readyAlbum]).map(a => a.id), ['alb-ready', 'alb-unknown'])

  const memStore = new Map<string, string>()
  const storage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => { memStore.set(k, v) },
    removeItem: (k: string) => { memStore.delete(k) },
  }
  const roonRef = 'musicbridge-v2-image-11111111-1111-4111-8111-111111111111'
  const roonMissingRef = 'musicbridge-v2-image-22222222-2222-4222-8222-222222222222'
  const neteaseRealUrl = 'https://p2.music.126.net/real-portrait/alin.jpg'
  const neteaseBlankUrl = 'https://p1.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg'

  let roonListCalls = 0, neteaseCalls = 0, albumCalls = 0, releasedProbes = 0, neteaseAuthFail = false
  const hold = gate<void>()
  const artistRoon: LocalArtistSummary = { id: `local-artist:${'1'.repeat(64)}`, name: '张学友', source: 'local', albumCount: 10, trackCount: 50 }
  const artistNetease: LocalArtistSummary = { id: `local-artist:${'2'.repeat(64)}`, name: 'A-Lin (黃麗玲)', source: 'local', albumCount: 5, trackCount: 30 }
  const artistOwnAlbumFallback: LocalArtistSummary = { id: `local-artist:${'3'.repeat(64)}`, name: '冷门自有专辑艺人', source: 'local', albumCount: 1, trackCount: 5 }
  const artistZeroAlbum: LocalArtistSummary = { id: `local-artist:${'4'.repeat(64)}`, name: '合辑路人艺人', source: 'local', albumCount: 0, trackCount: 1 }
  const artistDropped: LocalArtistSummary = { id: `local-artist:${'5'.repeat(64)}`, name: '离屏跳过艺人', source: 'local', albumCount: 1, trackCount: 1 }

  const loader = createLocalArtistArtworkLoader({
    maxConcurrency: 1,
    storage,
    port: () => ({
      async listRoonArtists(p) {
        roonListCalls++
        if (roonListCalls === 1) await hold.promise
        return {
          ...p, total: 2, hasMore: false, sourceEpoch: 'ep1',
          items: [
            { reference: 'musicbridge-v2-entity-11111111-1111-4111-8111-111111111111', kind: 'artist', title: '张学友', artworkReference: roonRef },
            { reference: 'musicbridge-v2-entity-22222222-2222-4222-8222-222222222222', kind: 'artist', title: 'A-Lin', artworkReference: roonMissingRef },
          ],
        }
      },
      async acquireRoonArtwork(reference) {
        if (reference === roonMissingRef) throw new Error('[ROON_IMAGE_UNAVAILABLE] 无图')
        return { url: 'blob:roon-portrait', release() { releasedProbes++ }, invalidate() {} }
      },
      async searchNeteaseArtists(query, p) {
        neteaseCalls++
        if (neteaseAuthFail) throw new Error('[AUTH_REQUIRED] 需要登录')
        if (query === 'A-Lin') {
          return {
            ...p, total: 2, hasMore: false,
            items: [
              { id: '10', name: 'A-Lin', artworkUrl: neteaseBlankUrl },
              { id: '11', name: 'A-Lin', artworkUrl: neteaseRealUrl },
            ],
          }
        }
        return { ...p, total: 0, hasMore: false, items: [] }
      },
      async listArtistAlbums(q) {
        albumCalls++
        if (q.artistId === artistOwnAlbumFallback.id && q.relation === 'albums') {
          return { ...q, revision: 'r1', total: 2, hasMore: false, items: [missingAlbum, readyAlbum] }
        }
        return { ...q, revision: 'r1', total: 0, hasMore: false, items: [] }
      },
      async getLocalAlbumArtwork(req) {
        const grid = { mime: 'image/jpeg' as const, bytes: 12, sha256: 'a'.repeat(64), width: 256, height: 256, dataUrl: `data:image/jpeg;base64,${req.albumKey}` }
        return { ...req, image: { original: { mime: 'image/jpeg', bytes: 12, sha256: 'a'.repeat(64), width: 256, height: 256 }, display: grid }, grid, status: 'ready' }
      },
    }),
  })

  // 1) Roon 命中真实头像 + 离屏取消任务不消费 IPC
  let droppedVisible = true
  const roonFlight = loader.load(artistRoon, () => true)
  const droppedFlight = loader.load(artistDropped, () => droppedVisible)
  droppedVisible = false
  hold.resolve()
  assert.deepEqual(await roonFlight, { kind: 'roon', reference: roonRef })
  assert.equal(await droppedFlight, undefined)
  assert.equal(releasedProbes, 1, '探测租约应立即归还由组件接管')
  assert.equal(albumCalls, 0, 'Roon 命中头像时不应回退读本地专辑')

  // 2) Roon 无图时自动回退网易云，跳过网易云灰色剪影占位图，命中真实头像并持久化
  assert.deepEqual(await loader.load(artistNetease, () => true), { kind: 'url', url: neteaseRealUrl })
  assert.equal(albumCalls, 0)
  // 重建 loader 实例，应直接从 localStorage 同步命中持久化头像（0 网络请求）
  const secondLoader = createLocalArtistArtworkLoader({ storage, port: () => { throw new Error('命中持久化不应调用网络') } })
  assert.deepEqual(secondLoader.peek(artistNetease), { kind: 'url', url: neteaseRealUrl })

  // 3) Roon 与网易云均无头像：有自有专辑则回退自有专辑封面；零自有专辑返回 none（不贴合辑封面）
  assert.deepEqual(await loader.load(artistOwnAlbumFallback, () => true), { kind: 'url', url: 'data:image/jpeg;base64,alb-ready' })
  const albumCallsBeforeZero = albumCalls
  assert.deepEqual(await loader.load(artistZeroAlbum, () => true), { kind: 'none' })
  assert.equal(albumCalls, albumCallsBeforeZero, '零自有专辑艺人不应读取合辑封面冒充头像')

  // 4) 网易云 AUTH_REQUIRED 后暂停调用，clear('netease') 后恢复
  loader.clear('all')
  neteaseAuthFail = true
  const authBefore = neteaseCalls
  await loader.load({ id: `local-artist:${'6'.repeat(64)}`, name: '测试艺人甲', source: 'local', albumCount: 0, trackCount: 1 }, () => true)
  await loader.load({ id: `local-artist:${'7'.repeat(64)}`, name: '测试艺人乙', source: 'local', albumCount: 0, trackCount: 1 }, () => true)
  assert.equal(neteaseCalls, authBefore + 1, 'AUTH_REQUIRED 后应暂停网易云查询避免刷接口')
  neteaseAuthFail = false
  loader.clear('netease')
  await loader.load({ id: `local-artist:${'8'.repeat(64)}`, name: '测试艺人丙', source: 'local', albumCount: 0, trackCount: 1 }, () => true)
  assert.equal(neteaseCalls, authBefore + 2, '登录后 clear(netease) 应恢复网易云头像查询')
})

test('4.1 搜索专辑墙本地封面加载器：限制冷读并发避免许可争抢，自动重试暂不可用，命中缓存并支持精准失效', async () => {
  const rootId = '22222222-2222-4222-8222-222222222222'
  const mkAlbum = (n: number, prepared = false): LocalAlbumSummary => ({
    id: `album-${n}`, kind: 'source-directory', rootId, editionId: null, title: `专辑 ${n}`, artists: ['林俊杰'],
    year: '2004', versionLabel: '台湾版', trackCount: 15, representativeTrackId: `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`,
    revision: 'r1', artworkAvailable: true, artworkState: 'available', artworkPrepared: prepared, statuses: ['has-artwork'],
  })

  let inflightCold = 0, peakCold = 0, totalCalls = 0
  const attempts = new Map<string, number>()
  const loader = createCatalogLocalAlbumArtworkLoader({
    maxConcurrency: 4,
    maxSourceConcurrency: 2,
    retryDelaysMs: [5, 10],
    port: () => ({
      async getLocalAlbumArtwork(req) {
        totalCalls++
        const count = (attempts.get(req.albumKey) ?? 0) + 1
        attempts.set(req.albumKey, count)
        const isCold = req.albumKey !== 'album-prepared'
        if (isCold) {
          inflightCold++
          peakCold = Math.max(peakCold, inflightCold)
        }
        try {
          await new Promise(resolve => setTimeout(resolve, 2))
          // 模拟 Core 读许可短时争抢：超出 2 路或前 4 张首读返回 source-unavailable。
          if (isCold && inflightCold > 2) return { ...req, image: null, status: 'source-unavailable' }
          if (['album-1', 'album-2', 'album-3', 'album-4'].includes(req.albumKey) && count === 1) {
            return { ...req, image: null, status: 'source-unavailable' }
          }
          const grid = { mime: 'image/jpeg' as const, bytes: 16, sha256: 'b'.repeat(64), width: 256, height: 256, dataUrl: `data:image/jpeg;base64,${req.albumKey}-v${count}` }
          return { ...req, image: { original: { mime: 'image/jpeg', bytes: 16, sha256: 'b'.repeat(64), width: 256, height: 256 }, display: grid }, grid, status: 'ready' }
        } finally {
          if (isCold) inflightCold--
        }
      },
    }),
  })

  // 1) 模拟搜索专辑墙首屏同时挂载 24 张冷专辑卡片：冷读并发不得超 2，且 4 张短暂 source-unavailable 自动重试后全部就绪。
  const albums = Array.from({ length: 24 }, (_, idx) => mkAlbum(idx + 1, false))
  const results = await Promise.all(albums.map(album => loader.load(album, () => true)))
  assert.ok(peakCold <= 2, `冷封面并发峰值不应超过 2（实测 ${peakCold}）`)
  for (let i = 0; i < albums.length; i++) {
    assert.deepEqual(results[i], { status: 'ready', url: `data:image/jpeg;base64,${albums[i]!.id}-v${i < 4 ? 2 : 1}` })
  }

  // 2) 再次滑回可视区应直接同步命中内存 LRU，0 次额外 IPC。
  const callsAfterWarm = totalCalls
  assert.deepEqual(loader.peek(albums[0]!), { status: 'ready', url: 'data:image/jpeg;base64,album-1-v2' })
  assert.deepEqual(await loader.load(albums[0]!, () => true), { status: 'ready', url: 'data:image/jpeg;base64,album-1-v2' })
  assert.equal(totalCalls, callsAfterWarm)

  // 3) 已离屏排队项直接跳过，不浪费 IPC。
  const offscreen = mkAlbum(99, false)
  assert.equal(await loader.load(offscreen, () => false), undefined)
  assert.equal(totalCalls, callsAfterWarm)

  // 4) 单专辑失效仅清目标项并触发订阅通知，不影响其他缓存项。
  const notified: Array<string | null> = []
  const unsub = loader.subscribeInvalidation(key => notified.push(key))
  loader.clear('album-1')
  unsub()
  assert.deepEqual(notified, ['album-1'])
  assert.equal(loader.peek(albums[0]!), undefined)
  assert.deepEqual(loader.peek(albums[1]!), { status: 'ready', url: 'data:image/jpeg;base64,album-2-v2' })
})
