import assert from 'node:assert/strict'
import test from 'node:test'
import type { MousaDaily35Issue, MousaDaily35Item } from '@music-bridge/contracts'
import { daily35Groups, daily35PlayItems, daily35QueuePreview, daily35Stats, radarLabel } from '../src/renderer/src/composables/application/daily35Radar.js'

const sample = (slotIndex: number, radarKind?: MousaDaily35Item['radarKind'], familiarity?: MousaDaily35Item['familiarity']): MousaDaily35Item => ({
  recording: {
    recordingId: 'rec-' + slotIndex,
    title: '一首歌', artists: ['一位歌手'], workKey: '同一作品',
    language: 'zh', versionMarkers: ['发行版' + slotIndex], sources: [],
  },
  slotIndex, slotTier: 'core', radarKind, familiarity, recallChannels: [], replacedCount: 0,
  reasonText: '按原始听歌记录推荐', aggregatedLiked: false, activeHeartSources: [],
})
const makeIssue = (items: readonly MousaDaily35Item[]): MousaDaily35Issue => ({
  issueId: 'issue-1', accountDomain: 'member-A', recommendationDate: '2026-12-17',
  timeZone: 'Asia/Shanghai', revision: 1, status: 'ready', seedCount: 3,
  targetCount: 35, generatedAt: 1, tierCounts: { core: 7, adjacent: 0, explore: 0 }, items,
})

test('今日私藏四个分组只取真实曲目，保留原序、录音与发行版本', () => {
  const issue = makeIssue([
    sample(0, 'heart_return', 'hearted'), sample(1, 'match', 'unheard_in_mousa'),
    sample(2, 'adjacent', 'unheard_in_mousa'), sample(3, 'repeat', 'heard_unhearted'),
    sample(4, 'artist_deep', 'unheard_in_mousa'), sample(5, 'rediscovery', 'long_unheard'),
    sample(6, 'explore', 'unheard_in_mousa'),
  ])
  const groups = daily35Groups(issue.items)
  assert.deepEqual(groups.map(x => [x.label, x.items.map(i => i.slotIndex)]), [
    ['全部', [0, 1, 2, 3, 4, 5, 6]], ['久违的喜欢', [0, 5]], ['最近着迷', [3]], ['遗珠拾光', [1, 4]], ['意外发现', [2, 6]],
  ])
  assert.deepEqual(daily35Stats(issue.items), { returning: 3, discovery: 4, unknown: 0 })
  assert.equal(groups[1]!.items[1], issue.items[5])
  assert.deepEqual(radarLabel(issue.items[4]!), '艺人深挖')
  assert.deepEqual(daily35PlayItems(issue, { issue, group: 'deep', start: issue.items[4], shuffle: false }), [issue.items[4]])
  assert.deepEqual(daily35PlayItems(issue, { issue, group: 'deep', shuffle: true }), [issue.items[1], issue.items[4]])
})

test('旧日榜或信息不完整时不虚构分组或熟悉度，账号和换批次的旧触发作废', () => {
  const issue = makeIssue([sample(2), sample(7, 'repeat'), sample(8, 'match', 'long_unheard')])
  assert.deepEqual(daily35Groups([sample(0)]).map(x => x.label), ['全部'])
  assert.deepEqual(daily35Groups(issue.items).map(x => x.label), ['全部', '最近着迷', '遗珠拾光'])
  assert.deepEqual(daily35Stats(issue.items), { returning: 1, discovery: 0, unknown: 2 })
  assert.equal(radarLabel(issue.items[0]!), '强匹配')
  const request = { issue, group: 'recent' as const, shuffle: false }
  assert.deepEqual(daily35PlayItems(issue, request), [issue.items[1]])
  assert.deepEqual(daily35PlayItems({ ...issue, accountDomain: 'member-B' }, request), [])
  assert.deepEqual(daily35PlayItems({ ...issue, revision: 2 }, request), [])
  assert.deepEqual(daily35PlayItems(issue, { ...request, start: issue.items[2] }), [])
  assert.deepEqual(daily35PlayItems(null, request), [])
})

test('乱序播放预告仅取实际队列，尊重全局随机、单曲循环和成员切换', () => {
  const issue = makeIssue([sample(1, 'match'), sample(5, 'artist_deep')])
  const binding = { queueId: 'Q', issueId: issue.issueId, accountDomain: issue.accountDomain, revision: 1, group: 'deep' as const, shuffled: true }
  const items = ['第五首', '第一首'].map(title => ({
    trackId: title, qualityPreference: 'auto' as const, track: { id: title, title, album: '合成专辑', artists: ['歌手'], durationMs: 123000 },
  }))
  const queue = { queueId: 'Q', index: 0, items, hasNext: true, hasPrevious: false }
  assert.equal(daily35QueuePreview(issue, binding, { queue }), '遗珠拾光 · 已打乱顺序 · 下一首 第一首 — 歌手')
  assert.equal(daily35QueuePreview(issue, binding, { queue, shuffle: true }), '遗珠拾光 · 播放器随机中')
  assert.equal(daily35QueuePreview(issue, binding, { queue, repeatMode: 'one' }), '遗珠拾光 · 已打乱顺序 · 手动切歌 第一首 — 歌手')
  assert.equal(daily35QueuePreview(issue, binding, { queue: { ...queue, queueId: 'Q2' } }), undefined)
  assert.equal(daily35QueuePreview({ ...issue, accountDomain: 'member-B' }, binding, { queue }), undefined)
  assert.equal(daily35QueuePreview({ ...issue, revision: 2 }, binding, { queue }), undefined)
})
