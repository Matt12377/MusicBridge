import { randomUUID } from 'node:crypto'
import { createMobileDaily35Backend, type MobileDaily35Port } from '../src/main/mobile-daily35-backend.js'
import { listener, type FamilyDirectory } from '../src/main/family-directory.js'
import type { MobileAuthService } from '../../../packages/bridge-core/src/mobile/types.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { isMousaHeartToggleRequest, type MousaDaily35Issue, type MousaFeedbackEventInput, type MousaHeartToggleRequest } from '@music-bridge/contracts'
import type { MousaDaily35PublicApi } from '../src/preload/api.js'
import { useMousaDaily35 } from '../src/renderer/src/composables/application/useMousaDaily35.js'

function issue(domain: string, revision = 1): MousaDaily35Issue {
  return {
    issueId: 'issue-' + domain, accountDomain: domain, recommendationDate: '2026-12-17',
    timeZone: 'Asia/Shanghai', revision, status: 'ready', seedCount: 1,
    targetCount: 35, generatedAt: 1, tierCounts: { core: 1, adjacent: 0, explore: 0 },
    items: [{
      slotIndex: 14, slotTier: 'core', recallChannels: ['personal-return'], radarKind: 'heart_return',
      aggregatedLiked: true, activeHeartSources: ['local'], replacedCount: 1, reasonText: '红心重温',
      isBackupReplacement: true, canonicalRecordingId: 'original',
      recording: {
        recordingId: 'rec:' + domain, workKey: 'song', title: '同名歌', artists: ['同一艺人'], language: 'zh',
        versionMarkers: ['首版'], sources: [
          { sourceKind: 'local', sourceEntityId: 'segment-' + domain, isCueSegment: true, playable: true },
        ],
      },
    }],
  }
}

function deferred<T>() {
  let resolve!: (x: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

test('换成员时废止旧读取与旧红心，迟到结果、搜索词、试音设置不串入新成员', async () => {
  const a = deferred<MousaDaily35Issue>()
  const profile = deferred<object>()
  const heart = deferred<object>()
  const page = deferred<object>()
  const started = deferred<void>()
  const daily = useMousaDaily35(() => ({
    getIssue() { started.resolve(); return a.promise },
    getProfileSummary() { return profile.promise },
    listHearts() { return page.promise },
    toggleHeart() { return heart.promise },
  }) as unknown as MousaDaily35PublicApi)
  daily.resetOnAccountChange('A')
  daily.setAuditionExcludeMode(true)
  daily.heartsQuery.value = 'A 的查询'
  const old = [daily.loadDaily35(), daily.loadProfileSummary(), daily.preloadHeartIndex(), daily.loadHearts(),
    daily.toggleTrackHeart({ sourceKind: 'local', sourceEntityId: 'segment-A', title: '歌', artists: ['艺人'] })]
  await started.promise
  daily.resetOnAccountChange('B')
  a.resolve(issue('A'))
  profile.resolve({ accountDomain: 'A' })
  heart.resolve({ recordingId: 'rec:A', aggregatedLiked: true, activeSources: ['local'] })
  page.resolve({ accountDomain: 'A', items: [{ recording: issue('A').items[0]!.recording, sources: [] }] })
  await Promise.all(old)
  assert.equal(daily.daily35Issue.value, null)
  assert.equal(daily.profileSummary.value, null)
  assert.equal(daily.heartsPage.value.accountDomain, 'B')
  assert.equal(daily.heartsQuery.value, '')
  assert.equal(daily.auditionExcludeMode.value, false)
  assert.equal(daily.isHearted({ sourceKind: 'local', sourceEntityId: 'segment-A' }), false)
  assert.equal(daily.daily35Loading.value || daily.heartsLoading.value || daily.heartsSyncing.value, false)
  await daily.loadDaily35()
  assert.equal(daily.daily35Issue.value, null, '与当前成员不符的响应必须拒收')
})

test('换批次只接受最新响应，精确红心不跨版本，替补反馈保留期号和原槽位', async () => {
  const first = deferred<MousaDaily35Issue>()
  const started = deferred<void>()
  const events: MousaFeedbackEventInput[] = []
  const hearts: MousaHeartToggleRequest[] = []
  let n = 0
  const daily = useMousaDaily35(() => ({
    getIssue() {
      if (n++ === 0) { started.resolve(); return first.promise }
      return Promise.resolve(issue('B', 2))
    },
    async getProfileSummary() { return { accountDomain: 'B' } },
    async listHearts() { return { accountDomain: 'B', items: [], hasMore: false } },
    async submitFeedback({ events: batch }: { events: MousaFeedbackEventInput[] }) {
      events.push(...batch)
      return { issue: issue('B', 2) }
    },
    async toggleHeart(input: MousaHeartToggleRequest) {
      hearts.push(input)
      return { recordingId: input.recordingId, aggregatedLiked: false, activeSources: [] }
    },
  }) as unknown as MousaDaily35PublicApi)
  const pending = daily.loadDaily35()
  await started.promise
  await daily.loadDaily35(true)
  first.resolve(issue('B', 1))
  await pending
  assert.equal(daily.daily35Issue.value?.revision, 2)
  const item = daily.daily35Issue.value!.items[0]!
  const input = { title: item.recording.title, artists: item.recording.artists, sourceKind: 'local' as const, sourceEntityId: 'segment-B' }
  assert.equal(daily.isHearted(input), true)
  assert.equal(daily.isHearted({ ...input, sourceEntityId: 'other-edition' }), false)
  daily.observeVisibleRecording(item)
  daily.observeVisibleRecording(item)
  await daily.dislikeRecording(item.recording, item.slotIndex)
  assert.deepEqual(events.map(ev => [ev.eventType, ev.issueId, ev.slotIndex, ev.canonicalRecordingId, ev.isBackupReplacement]), [
    ['impression', 'issue-B', 14, 'original', true],
    ['dislike_recording', 'issue-B', 14, 'original', true],
  ])
  await daily.toggleTrackHeart({ ...input, recordingId: item.recording.recordingId, isCueSegment: true })
  assert.ok(isMousaHeartToggleRequest(hearts[0]))
  assert.equal(hearts[0]!.liked, false)
  assert.equal(hearts[0]!.sourceEntityId, 'segment-B')
  assert.equal(hearts[0]!.isCueSegment, true)
  assert.equal(hearts[0]!.recordingId, item.recording.recordingId)
})

test('同一台手机改绑后复用换批操作号仍按当前成员取歌，旧回包失效', async () => {
  let member = '成员甲'
  const seen: string[] = []
  const backend = createMobileDaily35Backend({
    auth: {
      async authenticate() { return { datasetId: '共享库', accountDomain: '设备测试', deviceEpoch: 1, deviceId: '合成终端' } },
      async assertCurrent() {},
    } as unknown as MobileAuthService,
    family: { lookup: () => member, contact() {}, status: () => ({ member }) } as unknown as FamilyDirectory,
    port: {
      async getIssue() {
        const domain = listener.getStore()!
        seen.push(domain)
        return issue(domain)
      },
    } as unknown as MobileDaily35Port,
    assertCurrent() {},
  })
  const input = { method: 'POST', path: '/mobile/v1/mousa/daily-35/renew',
    headers: [['idempotency-key', randomUUID()] as const], query: [],
    body: new TextEncoder().encode(JSON.stringify({ timeZone: 'Asia/Shanghai' })),
    accessToken: '合成', signal: new AbortController().signal }
  const one = await backend.dispatch(input)
  assert.equal(JSON.parse(new TextDecoder().decode(one.body)).accountDomain, member)
  await one.beforeSend!()
  member = '成员乙'
  await assert.rejects(one.beforeSend!(), (e: unknown) => (e as { status: number }).status === 409)
  const two = await backend.dispatch(input)
  await two.beforeSend!()
  assert.equal(JSON.parse(new TextDecoder().decode(two.body)).accountDomain, member)
  await backend.dispatch(input)
  assert.deepEqual(seen, ['成员甲','成员乙'])
})
