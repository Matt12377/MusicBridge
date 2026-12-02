import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createCollectionRepository } from '../../../packages/bridge-core/src/collection/repository.js'
import { MobileServiceError } from '../../../packages/bridge-core/src/mobile/types.js'
import { createMobileCollectionBackend, isMobileCollectionRequest } from '../src/main/mobile-collection-backend.js'

test('已配对手机的封面与发行资料原子入库，重复回执、跨库、损坏图像和冷启', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mousa-photo-test-'))
  const filePath = path.join(dir, 'collection.sqlite')
  let owner = createCollectionRepository({ filePath })
  t.after(async () => { owner.close(); await rm(dir, { recursive: true, force: true }) })
  const datasetId = randomUUID(), commandId = randomUUID()
  const bytes = await readFile(new URL('../../../packages/bridge-core/test/fixtures/mbrs012-source/owned-cover-16.jpg', import.meta.url))
  const photo = { width: 16, height: 16, dataUrl: 'data:image/jpeg;base64,' + bytes.toString('base64') }
  const body = { commandId, release: { title: '封面测试', artist: '合成艺人', format: 'cassette', quantity: 2, tracks: [], completeness: 'basic' }, coverPhoto: photo }
  const principal = { datasetId, serverId: 'test', deviceId: 'test-device', accountDomain: 'offline', deviceEpoch: 1,
    generation: 1, accessTokenHash: 'synthetic', accessExpiresAt: '2099-01-01T00:00:00Z' }
  let authorized = true, currentDataset = datasetId
  const backend = createMobileCollectionBackend({ datasetId,
    assertCurrent() { if (currentDataset !== datasetId) throw new MobileServiceError(409, 'SOURCE_CHANGED') }, auth: {
    async authenticate() { if (!authorized) throw new MobileServiceError(401, 'UNAUTHORIZED'); return principal },
    async assertCurrent() { if (!authorized) throw new MobileServiceError(401, 'UNAUTHORIZED') },
  }, port: {
    async importPhoto(scope, request) { assert.equal(scope, datasetId); return owner.music.saveRelease(request) },
    async listPhysicalMusic(page, filter) { return owner.music.list(page, filter) },
    async listTapes() { throw Error() }, async listWants() { throw Error() }, async listRecordings() { throw Error() }, async getRecording() { throw Error() },
  } })
  const url = '/mobile/v1/collection/music/photo-import'
  assert.equal(isMobileCollectionRequest('POST', url), true)
  assert.equal(isMobileCollectionRequest('GET', url), false)
  const request = (value = body, scope: string = datasetId) => backend.dispatch({ method: 'POST', path: url, query: [['datasetId', scope]],
    headers: [['content-type', 'application/json'], ['Idempotency-Key', value.commandId]], body: Buffer.from(JSON.stringify(value)),
    accessToken: 'synthetic', signal: new AbortController().signal })
  authorized = false
  await assert.rejects(request(), { status: 401 })
  authorized = true
  await assert.rejects(request(body, randomUUID()), { status: 409 })
  await assert.rejects(request({ ...body, coverPhoto: { ...photo, width: 15 } }))
  assert.equal(owner.music.list({ offset: 0, limit: 5 }).total, 0)
  const reply = await request()
  await reply.beforeSend?.()
  const receipt = JSON.parse(Buffer.from(reply.body).toString())
  assert.deepEqual((await request()).body, reply.body)
  await assert.rejects(request({ ...body, release: { ...body.release, title: '另一张' } }))
  owner.close(); owner = createCollectionRepository({ filePath })
  assert.deepEqual(owner.music.photo(receipt.photoId), photo)
  const detail = owner.music.detail(receipt.id)
  assert.equal(detail.photos.length, 1)
  assert.equal(detail.entry.quantity, 2)
  assert.equal(detail.entry.title, body.release.title)
  assert.equal(owner.music.list({ offset: 0, limit: 5 }).total, 1)

  const list = (term: string, offset = 0) => backend.dispatch({ method: 'GET', path: '/mobile/v1/collection/music',
    query: [['q', term], ['kind', 'cassette'], ['offset', String(offset)], ['limit', '1']],
    headers: [], body: new Uint8Array(), accessToken: 'synthetic', signal: new AbortController().signal })
  const page = await list('封面')
  const data = JSON.parse(Buffer.from(page.body).toString())
  assert.equal(data.datasetId, datasetId)
  assert.deepEqual(data.items.map((item: { id: string }) => item.id), [receipt.id])
  assert.equal(data.hasMore, false)
  assert.deepEqual(JSON.parse(Buffer.from((await list('封面', 1)).body).toString()).items, [])
  assert.deepEqual(JSON.parse(Buffer.from((await list('另一张')).body).toString()).items, [])
  assert.deepEqual(JSON.parse(Buffer.from((await list('长标题'.repeat(60))).body).toString()).items, [])
  await assert.rejects(list('长'.repeat(241)), { status: 400 })
  assert.ok(page.beforeSend, '把库存结果交给手机前要复核连接')
  await page.beforeSend()
  authorized = false
  await assert.rejects(page.beforeSend(), { status: 401 })
  authorized = true
  currentDataset = randomUUID()
  await assert.rejects(page.beforeSend(), { status: 409 })
})
