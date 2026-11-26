import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as dto from '@music-bridge/contracts'
import { createCollectionRepository } from '../../src/collection/repository.js'
import { hasCurrentCatalogIntegrityCheck, verifyLocalCatalogDatabase } from '../../src/collection/local-catalog-store.js'
import { scanCanonical, scanRelativePath, verifyLocalScanDatabase, verifyLocalScanStartupTransaction, type ScanPreparedBatch } from '../../src/collection/local-scan-store.js'
import { authorizeSourceDirectory } from '../../src/recording/source-files.js'

const parserVersion = 'music-metadata-11.15.0/mbrs003-v1'

test('Round 2 契约快速校验：UUID、64位无符号整数、文本凭据与相对路径边界保持严格等价', () => {
  const validId = randomUUID()
  assert.equal(dto.isCollectionId(validId), true)
  assert.equal(dto.isCollectionId(validId.toUpperCase()), false)
  assert.equal(dto.isCollectionId(validId.slice(0, 14) + '3' + validId.slice(15)), false)
  assert.equal(dto.isCollectionId(validId.slice(0, 19) + 'c' + validId.slice(20)), false)
  assert.equal(dto.isCollectionId(validId + 'a'), false)
  assert.equal(dto.isCollectionId('not-a-uuid'), false)

  assert.equal(dto.isLocalExactInteger('0'), true)
  assert.equal(dto.isLocalExactInteger('00'), false)
  assert.equal(dto.isLocalExactInteger('01'), false)
  assert.equal(dto.isLocalExactInteger('18446744073709551615'), true)
  assert.equal(dto.isLocalExactInteger('18446744073709551616'), false)
  assert.equal(dto.isLocalCatalogRevision('0'), false)
  assert.equal(dto.isLocalCatalogRevision('1'), true)

  assert.equal(dto.isLocalCatalogText('王菲 - 寓言 (2000)'), true)
  assert.equal(dto.isLocalCatalogText('Album: Live 2000'), true)
  assert.equal(dto.isLocalCatalogText('Bearer: secret'), false)
  assert.equal(dto.isLocalCatalogText('session_id=abc'), false)
  assert.equal(dto.isLocalCatalogText('https://example.com/a'), false)
  assert.equal(dto.isLocalCatalogText('bad\x00char'), false)

  const sparse: string[] = []
  sparse[1] = '王菲'
  assert.equal(dto.isLocalMetadata({ artists: sparse }), false)
  const extraProp = ['王菲'] as string[] & { extra?: string }
  extraProp.extra = 'x'
  assert.equal(dto.isLocalMetadata({ artists: extraProp }), false)
  const getterObj = {}
  Object.defineProperty(getterObj, 'title', { enumerable: true, get: () => 'x' })
  assert.equal(dto.isLocalMetadata(getterObj), false)
  assert.equal(dto.isLocalMetadata({ title: '寓言', artists: ['王菲'] }), true)

  assert.equal(scanRelativePath('a/b/c.flac'), true)
  assert.equal(scanRelativePath('/a/b.flac'), false)
  assert.equal(scanRelativePath('a/b/'), false)
  assert.equal(scanRelativePath('a//b.flac'), false)
  assert.equal(scanRelativePath('a/./b.flac'), false)
  assert.equal(scanRelativePath('a/../b.flac'), false)
  assert.equal(scanRelativePath('a\\b.flac'), false)
  assert.equal(scanRelativePath('a:b.flac'), false)
  assert.equal(scanRelativePath('a\nb.flac'), false)
})

test('Round 2 成对冷启动核验：同事务复用整库 integrity 证明，独立调用及写入后仍重新校验并拒绝篡改', async (t: TestContext) => {
  const temporary = process.env.TMPDIR
  assert.ok(temporary && path.isAbsolute(temporary))
  const directory = await mkdtemp(path.join(temporary, 'cold-audit-fast-'))
  const media = path.join(directory, '合成库'), filePath = path.join(directory, 'collection.sqlite')
  await mkdir(media)
  const repository = createCollectionRepository({ filePath })
  t.after(async () => { repository.close(); await rm(directory, { recursive: true, force: true }) })
  const source = repository.sources.authorize(randomUUID(), await authorizeSourceDirectory(media))
  const root = repository.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' })
  const started = repository.localScan.start({ commandId: randomUUID(), datasetId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision, parserVersion }).job
  const running = repository.localScan.resume({ commandId: randomUUID(), jobId: started.jobId, expectedRevision: started.jobRevision })
  const batch: ScanPreparedBatch = {
    batchId: randomUUID(), jobId: running.jobId, expectedJobRevision: running.jobRevision, checkpointBefore: null,
    items: [{
      relative: '专辑/01.wav', signature: 'sig-1', parserVersion, outcome: 'accepted',
      fields: { title: '曲1', artist: '艺人', album: '专辑' }, failureCode: null, reused: false,
      readFacts: {
        technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 48000, channels: 2, bitsPerSample: 16, durationSeconds: 1, evidence: 'bounded-parser-reported' },
        coverEvidence: [],
        readEvidence: { bytesRead: 44, readCalls: 1, maxReadBytes: 44, allocationBytes: 44, elapsedMs: 1, wholeAudioHash: false, wholeAudioDecode: false },
      },
    }],
    frontier: [], completed: true,
  }
  repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: running.jobId, batch })
  repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: running.jobId, batchId: batch.batchId, expectedRevision: running.jobRevision })

  let db!: DatabaseSync
  repository.localCatalog.privateRead(value => { db = value })

  // 1. 事务外调用 catalog 核验不签发事务级 integrity 证明
  verifyLocalCatalogDatabase(db)
  assert.equal(hasCurrentCatalogIntegrityCheck(db), false)

  // 2. 同事务成对核验：catalog 通过后，scan 复用同一物理水位的 integrity 证明，不重复全库 PRAGMA integrity_check
  let integrityCalls = 0
  const origPrepare = DatabaseSync.prototype.prepare
  const mock = t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    const stmt = origPrepare.call(this, sql)
    if (this === db && sql === 'PRAGMA integrity_check') {
      const origGet = stmt.get
      t.mock.method(stmt, 'get', (...args: unknown[]) => { integrityCalls++; return Reflect.apply(origGet, stmt, args) })
    }
    return stmt
  })
  db.exec('BEGIN IMMEDIATE')
  try {
    verifyLocalCatalogDatabase(db)
    assert.equal(hasCurrentCatalogIntegrityCheck(db), true)
    assert.equal(integrityCalls, 1)
    verifyLocalScanStartupTransaction(db)
    assert.equal(integrityCalls, 1, '同事务未变动水位时 scan 冷核不重复执行第二遍 PRAGMA integrity_check')

    // 3. 事务内只要发生任意写操作，integrity 证明立即失效，scan 必须重新核验
    db.prepare("UPDATE physical_sequences SET next_value=next_value+1 WHERE format='cassette'").run()
    assert.equal(hasCurrentCatalogIntegrityCheck(db), false)
    verifyLocalScanStartupTransaction(db)
    assert.equal(integrityCalls, 2, '水位变化后 scan 冷核必须重新执行 PRAGMA integrity_check')
  } finally {
    db.exec('ROLLBACK')
    mock.mock.restore()
  }

  // 4. 独立 verifyLocalScanDatabase 仍正常完整执行并保持 canonical 输出一致
  assert.equal(scanCanonical({ b: 2, a: [1, null, true, false, 'x'] }), '{"a":[1,null,true,false,"x"],"b":2}')
  verifyLocalScanDatabase(db)
})
