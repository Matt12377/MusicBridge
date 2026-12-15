import assert from 'node:assert/strict'
import test from 'node:test'
import { isMousaHeartToggleRequest, type MousaHeartToggleRequest, type TrackSummary } from '@music-bridge/contracts'
import { trackSummaryToHeartInput } from '../src/renderer/src/mousa-heart-context.js'
import { useMousaDaily35 } from '../src/renderer/src/composables/application/useMousaDaily35.js'
import type { MousaDaily35PublicApi } from '../src/preload/api.js'

test('7.3.3 播放栏红心：剔除大体积 data: base64 封面、归一化浮点时长与超长幂等键，严格满足 IPC 契约', async () => {
  const hugeBase64Artwork = `data:image/jpeg;base64,${'A'.repeat(65_536)}`
  const track: TrackSummary = {
    id: 'local:44444444-4444-4444-8444-000000000123',
    title: '  给最伤心的人  ',
    artists: ['郑秀文', '  '],
    album: '心水选择 [香港首版]',
    durationMs: 241_500.7 as unknown as number,
    artworkUrl: hugeBase64Artwork,
  }
  const input = trackSummaryToHeartInput(track, 'local_file')
  assert.equal(input.sourceKind, 'local')
  assert.equal(input.artworkUrl, undefined, 'base64 data: URL 绝不能原样送进 IPC toggleHeart')
  assert.equal(input.durationMs, 241_501)
  assert.deepEqual(input.artists, ['郑秀文'])

  const neteaseTrack: TrackSummary = {
    id: 'nt:186016',
    title: '晴天',
    artists: ['周杰伦'],
    album: '叶惠美',
    artworkUrl: 'https://p2.music.126.net/cover.jpg',
  }
  const neteaseInput = trackSummaryToHeartInput(neteaseTrack, 'netease')
  assert.equal(neteaseInput.sourceKind, 'netease')
  assert.equal(neteaseInput.sourceEntityId, '186016')
  assert.equal(neteaseInput.artworkUrl, 'https://p2.music.126.net/cover.jpg')

  const captured: MousaHeartToggleRequest[] = []
  const fakeApi = {
    async listHearts() {
      return { accountDomain: 'mousa:owner', total: 0, offset: 0, limit: 50, hasMore: false, sourceCounts: { netease: 0, local: 0, mobile: 0, roon: 0 }, items: [] }
    },
    async toggleHeart(req: MousaHeartToggleRequest) {
      captured.push(req)
      assert.equal(isMousaHeartToggleRequest(req), true, '发往 IPC 的红心载荷必须 100% 通过契约校验')
      return {
        recordingId: 'rec:test-1',
        aggregatedLiked: req.liked,
        activeSources: req.liked ? [req.sourceKind] : [],
        sourceLiked: req.liked,
      }
    },
    async getIssue() { return null as never },
    async getProfileSummary() { return null as never },
  } as unknown as MousaDaily35PublicApi

  const daily = useMousaDaily35(() => fakeApi)
  const liked = await daily.toggleTrackHeart({
    sourceKind: 'local',
    sourceEntityId: 'a'.repeat(220),
    title: '长标识曲目',
    artists: ['周慧敏'],
    durationMs: 215_123.4,
    artworkUrl: hugeBase64Artwork,
  })
  assert.equal(liked, true)
  assert.equal(captured.length, 1)
  assert.equal(captured[0]!.artworkUrl, undefined)
  assert.equal(captured[0]!.durationMs, 215_123)
  assert.ok((captured[0]!.idempotencyKey?.length ?? 0) <= 160, '超长实体键的幂等键必须安全截断在 160 字符内')
})
