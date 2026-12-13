import assert from 'node:assert/strict'
import test from 'node:test'
import { ref } from 'vue'
import type { MusicBridgePublicApi } from '../src/preload/api.js'
import { mountVueSfc } from './support/mbf-vue-host.js'
import { usePageJourney } from '../src/renderer/src/composables/application/usePageJourney.js'
import { useRoonBrowse } from '../src/renderer/src/composables/application/useRoonBrowse.js'
import { useAggregatedSearch } from '../src/renderer/src/composables/application/useAggregatedSearch.js'
import { useLocalLibraryWorkbench } from './compat/renderer/composables/application/local-library-workbench/controller.js'

function journeyFixture(t: import('node:test').TestContext, beforeLeave?: Parameters<typeof usePageJourney>[0]['beforeLeave'], canLeaveRecording = () => true) {
  const api = {} as MusicBridgePublicApi
  let journey!: ReturnType<typeof usePageJourney>
  const browse = useRoonBrowse({ api, formatError: () => '合成读取失败', onError: () => {}, onToast: () => {}, getView: () => journey.currentView.value, onDetailOpening: view => journey.setDetailView(view), onDetailReady: (view, source) => journey.setDetailView(view, source), onNavigateSource: source => journey.navigateSource(source), onPlayTrack: () => {} })
  const search = useAggregatedSearch({ api, getZoneId: () => undefined, getScrollTop: () => 0, scrollTo: () => {}, classifyError: () => 'generic', onResetSearchOrigin: () => {}, onInvalidateRoonDetails: () => {} })
  journey = usePageJourney({ browse, search, beforeLeave, canLeaveRecording, library: { hasLikedItems: () => true, isPlaylistReady: () => true, getPlaylistScrollTop: () => 0, setPlaylistScrollTop: () => {}, loadLiked: async () => {}, loadPlaylists: async () => {}, loadPlaylist: async () => {} }, onPlayRoonTrack: () => {}, onCloseInspector: () => {}, onClearActionError: () => {} })
  t.after(() => { journey.dispose(); browse.dispose(); search.dispose() })
  return { journey, search }
}
test('永久侧栏保留本地音乐与设置，无旧工作台入口', async t => {
  const events: unknown[] = []
  const host = await mountVueSfc(t, new URL('../src/renderer/src/components/sidebar/MusicSidebar.vue', import.meta.url).pathname, { expanded: true, activeSource: { type: 'local-library' }, searchQuery: '', playlists: [], playlistState: 'ready', sourceScrollTop: 0, settingsActive: false, onNavigate: (v: unknown) => events.push(v) })
  const buttons = host.all().filter(v => v.props['data-sidebar-source'] === 'coverdrop')
  assert.equal(buttons.length, 0)
  assert.deepEqual(events, []); assert.match(host.text(), /本地音乐/u); assert.match(host.text(), /设置/u)
})
test('Sidebar Settings Search共用Save门禁，阻断时不改搜索或来源，恢复精确最后意图', async t => {
  const pending = ref(false), model = useLocalLibraryWorkbench({ ports: {}, saveParticipants: [{ pending, locked: ref(false), save: async () => { pending.value = false; return true }, discard: () => { pending.value = false; return true } }] }); t.after(model.dispose)
  const { journey, search } = journeyFixture(t, (_destination, resume) => model.requestLeave(resume))
  journey.navigateSource({ type: 'library-governance' }); pending.value = true
  journey.navigate('settings'); assert.equal(journey.currentView.value, 'library-governance')
  journey.updateSearchQuery('合成新搜索'); assert.equal(search.searchQuery.value, ''); assert.equal(journey.sidebar.activeSource.value.type, 'library-governance')
  model.continueEditing(); assert.equal(journey.currentView.value, 'library-governance')
  journey.navigateSource({ type: 'local-library' }); await model.saveBeforeLeave()
  assert.equal(journey.currentView.value, 'local-library'); assert.equal(journey.sidebar.activeSource.value.type, 'local-library'); assert.equal(search.searchQuery.value, '')
  journey.navigateSource({ type: 'library-governance' }); journey.enterNowPlaying(); journey.exitNowPlaying(); assert.equal(journey.currentView.value, 'library-governance')
})
test('媒体处理中心准入不绕原Recording不能离开的围栏', t => {
  let extraGuard = 0
  const { journey } = journeyFixture(t, () => { extraGuard++; return true }, () => false)
  journey.navigateSource({ type: 'recording' }); const before = extraGuard
  journey.navigateSource({ type: 'library-governance' }); journey.updateSearchQuery('合成查询')
  assert.equal(journey.currentView.value, 'recording'); assert.equal(extraGuard, before)
})


import { isLibraryHistoryCommand, isRetiredProcessingCommand } from '../src/main/local-library-workbench/history-access.js'
import { LOCAL_LIBRARY_MANAGEMENT_COMMANDS, LOCAL_LYRICS_COMMANDS, LOCAL_WORKBENCH_COMMANDS } from '@music-bridge/contracts'
import { artworkIssueAlbumKey, useLibraryGovernance, type UseLibraryGovernanceOptions } from '../src/renderer/src/composables/application/useLibraryGovernance.js'
import type { LibraryGovernanceIssueItem } from '@music-bridge/contracts'

test('旧入口逐命令核对，只保留读历史与停止任务', () => {
  const allowed = ['localWorkbench.read','localWorkbench.plan.receipt','localWorkbench.plan.cancel','localLyrics.inventory',
    'localLyrics.receipt','localLyrics.session.read','localLyrics.job.read','localLyrics.job.stop','localLyrics.cancel']
  for (const command of [...LOCAL_WORKBENCH_COMMANDS, ...LOCAL_LYRICS_COMMANDS, 'unknown']) {
    assert.equal(isLibraryHistoryCommand(command), allowed.includes(command), command)
  }
})

test('中心换图只失效完整专辑键，库或版本身份不一致时不推断', () => {
  const target = { id: 'art:missing-artwork:rootA:cd:01', bucket: 'missing-artwork', rootId: 'rootA' } as LibraryGovernanceIssueItem
  assert.equal(artworkIssueAlbumKey(target), 'cd:01')
  assert.equal(artworkIssueAlbumKey({ ...target, rootId: 'rootB' }), undefined)
  assert.equal(artworkIssueAlbumKey({ ...target, id: 'art:missing-artwork:rootA:' }), undefined)
})

test('目录管理仍可用，旧 AI 与分轨任务无法启动、恢复或重试，保留任务读取和停止', () => {
  const retired = ['library.ai.start', 'library.cue.start', 'library.job.resume', 'library.job.retry']
  for (const command of LOCAL_LIBRARY_MANAGEMENT_COMMANDS) {
    assert.equal(isRetiredProcessingCommand(command), retired.includes(command), command)
  }
})

function held<T>() {
  let release!: (response: T) => void
  let fail!: (error: Error) => void
  const result = new Promise<T>((resolve, reject) => { release = resolve; fail = reject })
  return { release, fail, result }
}

function source(version: string): LibraryGovernanceIssueItem {
  return { id: version, title:'同名歌', album:'同名唱片', artist:'同名歌手', rootId:'本地', relativePath:version,
    trackId: version, bucket:'missing-lyrics', reason:'测试' } as LibraryGovernanceIssueItem
}

for (const late of ['success','failure'] as const) for (const change of ['close','edition','query'] as const) {
  test('切换目标或关闭后，歌词旧请求无权更新新窗口 ' + change + ' ' + late, async () => {
    const first = held<unknown>(), writes: unknown[] = []
    let n = 0
    const center = useLibraryGovernance({ api: {
      searchTrackLyrics: async () => ++n === 1 ? first.result : { candidates:[{ id:'新',lrcText:'新歌词' }] },
      applyTrackLyrics: async (value: unknown) => { writes.push(value) },
    } as unknown as UseLibraryGovernanceOptions['api'] })
    const a = center.openLyricsModal(source('首版'))
    if (change === 'close') center.closeLyricsModal()
    else if (change === 'edition') await center.openLyricsModal(source('重制'))
    else await center.searchLyrics('更准确的曲名')
    const old = { id:'旧',lrcText:'旧歌词' }
    if (late === 'success') first.release({ candidates:[old] })
    else first.fail(new Error('过期错误'))
    await a
    assert.deepEqual(center.lyricsCandidates.value.map(v=>v.id), change === 'close' ? [] : ['新'])
    assert.equal(center.lyricsSearching.value, false)
    assert.equal(center.actionError.value, '')
    await center.applyLyrics(old as Parameters<typeof center.applyLyrics>[0])
    assert.deepEqual(writes, [])
  })
  test('切换目标或关闭后，旧发行的封面不得混入当前候选 ' + change + ' ' + late, async () => {
    const first = held<unknown>(), disk = held<unknown>(), writes: unknown[] = []
    let n = 0, local = 0
    const center = useLibraryGovernance({ api: {
      searchAlbumCovers: async () => ++n === 1 ? first.result : { candidates:[{ id:'新' }] },
      listLocalCoverCandidates: async () => ++local === 1 ? disk.result : { candidates:[{ id:'新本地' }] },
      applyAlbumCover: async (value: unknown) => { writes.push(value) },
    } as unknown as UseLibraryGovernanceOptions['api'] })
    const a = center.openCoverPicker(source('首版'))
    if (change === 'close') center.closeCoverPicker()
    else if (change === 'edition') await center.openCoverPicker(source('重制'))
    else await center.searchCovers('重制图')
    const old = { id:'旧', imageUrl:'旧图' }
    if (late === 'success') first.release({ candidates:[old] })
    else first.fail(new Error('过期错误'))
    disk.release({ candidates:[{id:'旧本地'}] })
    await a
    assert.deepEqual(center.coverCandidates.value.map(v=>v.id), change === 'close' ? [] : ['新'])
    assert.deepEqual(center.localCoverCandidates.value.map(v=>v.id), change === 'close' ? [] : [change === 'edition' ? '新本地' : '旧本地'])
    assert.equal(center.coverSearching.value, false)
    assert.equal(center.actionError.value, '')
    await center.applyCover(old as Parameters<typeof center.applyCover>[0])
    assert.deepEqual(writes, [])
  })
}
