import assert from 'node:assert/strict'
import test from 'node:test'
import type { MousaDaily35Item } from '@music-bridge/contracts'
import {
  createMousaQueueCoordinator, playAllMousaRecordingsOrchestrated,
  type MousaPlaybackQueueDeps, type MousaQueueFeedback,
} from '../src/renderer/src/composables/application/mousaPlaybackQueue.js'

function fixture() {
  const issued: MousaQueueFeedback[] = []
  const actions: string[] = []
  const deps: MousaPlaybackQueueDeps = {
    getLocalLibraryPlaybackTarget: async () => ({ core_id: 'mousa-local-audio', zone_id: 'zone' }),
    getLocalLibraryTrackDetail: async id => ({ track: { id, assetId: 'file' }, asset: { fileRevision: '123' } }),
    playLocalLibrarySelection: async req => {
      actions.push(req.action)
      return { status: 'accepted', action: req.action, request_id: req.request_id }
    },
    playNeteaseTrack: async () => ({ status: 'accepted' }),
    appendNeteaseTrackSilent: async () => ({ status: 'accepted' }),
    beginPlaybackSession: entry => { issued.push(entry) },
    rememberAppendedEntry: entry => { issued.push(entry) },
    showToast() {}, recordActionError() {},
  }
  const items: MousaDaily35Item[] = [4, 18, 23].map(i => ({
    recording: {
      recordingId: 'version-' + i, workKey: 'same-work', title: '原版或重制版',
      artists: ['同一歌手'], language: 'zh', versionMarkers: ['版' + i],
      sources: [{ sourceKind: 'local', sourceEntityId: 'file-' + i, playable: true }],
    },
    slotIndex: i, slotTier: 'core', radarKind: 'match', canonicalRecordingId: 'master-' + i,
    isBackupReplacement: i === 18, recallChannels: [], replacedCount: 0,
    reasonText: '这张专辑', aggregatedLiked: false, activeHeartSources: [],
  }))
  const recordings = items.map(item => item.recording)
  return { deps, items, recordings, issued, actions }
}

test('子歌单洗牌时原始槽位跟随录音，替补保留主单映射与发行版', async () => {
  const { deps, items, recordings, issued, actions } = fixture()
  await playAllMousaRecordingsOrchestrated(recordings, 'daily35', true, deps, {
    issueId: 'current', dailyItems: items, rng: () => 0,
  })
  assert.deepEqual(actions, ['PLAY_NOW', 'APPEND_MB_QUEUE', 'APPEND_MB_QUEUE'])
  assert.deepEqual(issued.map(i => i.slotIndex), [18, 23, 4])
  assert.deepEqual(issued.map(i => i.recordingId), ['version-18', 'version-23', 'version-4'])
  assert.deepEqual(issued.map(i => i.canonicalRecordingId), ['master-18', 'master-23', 'master-4'])
  assert.equal(issued[0]?.isBackupReplacement, true)
  assert.ok(issued.every(i => i.issueId === 'current' && i.selectionMode === 'automatic'))
})

test('直接点播只把指定曲算作主动选择，未能播放时不替用户跳到另一首', async () => {
  const { deps, items, recordings, issued } = fixture()
  const options = { issueId: 'current', dailyItems: items, directStart: true }
  await playAllMousaRecordingsOrchestrated(recordings, 'daily35', false, deps, options)
  assert.deepEqual(issued.map(i => i.selectionMode), ['direct', 'automatic', 'automatic'])
  let calls = 0
  deps.playLocalLibrarySelection = async () => { calls++; return { status: 'unsupported', reason: 'LOCAL_SEGMENT_UNSUPPORTED' } }
  const result = await playAllMousaRecordingsOrchestrated(recordings, 'daily35', false, deps, options)
  assert.equal(calls, 1)
  assert.equal(result.startedCount, 0)
})

test('开始播放到本地详情返回之间换了成员或换曲，不下发旧选择', async () => {
  const { deps, items, recordings, issued, actions } = fixture()
  let current = true
  const lookup = deps.getLocalLibraryTrackDetail
  deps.getLocalLibraryTrackDetail = async id => { current = false; return lookup(id) }
  await playAllMousaRecordingsOrchestrated(recordings, 'daily35', false, deps, {
    issueId: 'current', dailyItems: items, isStillCurrent: () => current,
  })
  assert.equal(actions.length, 0)
  assert.equal(issued.length, 0)
})

test('快速点另一组只等待在途命令，不再追加旧组，也不启动被覆盖的点击', async () => {
  const task = createMousaQueueCoordinator()
  const events: string[] = []
  let unlock!: () => void
  const held = new Promise<void>(r => { unlock = r })
  const first = task.replace(async current => {
    events.push('旧组在途')
    await held
    if (current()) events.push('追加旧组')
  })
  const previous = task.replace(async () => { events.push('被覆盖的点击') })
  const last = task.replace(async () => { events.push('新组首曲') })
  assert.deepEqual(events, ['旧组在途'])
  unlock()
  await Promise.all([first, previous, last])
  assert.deepEqual(events, ['旧组在途', '新组首曲'])
})
