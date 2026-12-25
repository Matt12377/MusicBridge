import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { prepareOwnedDatasetDomain } from '../../src/collection/dataset-domain.js';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createBackupWorkflowStore } from '../../src/recording/backup-workflow-store.js';
import { createCompletedScanSnapshotView } from '../../src/collection/local-scan-snapshot-view.js';
import {
  captureLocalScanAuditState,
  verifyLocalScanDatabase,
  type ScanPreparedBatch,
  type ScanPreparedItem,
} from '../../src/collection/local-scan-store.js';
import { verifyLocalCatalogDatabase } from '../../src/collection/local-catalog-store.js';
import {
  captureScanOriginIndexState,
  currentScanOriginIndex,
  discardScanOriginIndex,
} from '../../src/collection/local-scan-origin-index.js';
import { mobileSourceLookupId } from '../../src/mobile/local-album-identity.js';
import type { MobileOwnerCatalogRequest } from '../../src/mobile/types.js';
import { seedMobileSqlWaveLibrary } from '../helpers/mobile-sql-owned-wave-library.js';

function externalTmpDir(): string {
  const temporary = process.env.TMPDIR;
  if (typeof temporary !== 'string' || !isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/')) {
    throw new Error('合成测试库只能写外置临时根。');
  }
  return temporary;
}

async function createIsolatedDomain(t: test.TestContext, prefix: string) {
  const dir = await mkdtemp(path.join(externalTmpDir(), prefix));
  const domain = await prepareOwnedDatasetDomain({
    dataDirectory: dir,
    epoch: randomUUID(),
    testMode: true,
    projection: { async call() { throw new Error('单曲/扫描目录回归不应请求音频投影'); } },
    mobileSqlWorkerFactory: options => new Worker(new URL('../../src/collection/local-album-browser/mobile-sql-worker-entry.ts', import.meta.url), {
      ...options,
      execArgv: ['--import', 'tsx'],
    }),
  });
  t.after(async () => {
    await domain.close();
    await rm(dir, { recursive: true, force: true });
  });
  await domain.commitBoot();
  const seeded = await seedMobileSqlWaveLibrary(domain.collection, domain.datasetId, path.join(dir, '合成媒体'));
  return { dir, domain, seeded };
}

test('后台扫描活跃期间：单曲 getTrack(source-track) 不触发重预热、不被 503 ARTIST_INDEX_PREPARING 拦死，且列表浏览仍按契约重预热', { timeout: 25_000 }, async t => {
  const { domain, seeded } = await createIsolatedDomain(t, 'mobile-single-track-scan-');
  const trackId = seeded.trackIds[0]!;
  const lookupId = mobileSourceLookupId(trackId);
  assert.ok(lookupId);

  // 模拟 8.8 万首后台扫描持续运行（isActive=true），目录当前未对最新修订完成全库分组预热
  t.mock.method(domain.localScan, 'isActive', () => true);
  const port = domain.localAlbums!.privateMobile;
  const prepareSpy = t.mock.fn(port.prepare!);
  port.prepare = prepareSpy;

  // 1) 单曲解析（iPhone 今日私藏 /mobile/v1/mousa/resolve-track -> getTrack source-track:<id>）必须直接放行且可用
  const trackReq: MobileOwnerCatalogRequest = {
    operation: 'getTrack',
    serverId: 'server:scan-track.synthetic',
    offset: 0,
    limit: 1,
    q: '',
    albumId: null,
    itemId: lookupId,
    expectedRevision: null,
    catalogPlaybackEnabled: true,
    deadlineAtMs: Date.now() + 10_000,
  };
  const trackReply = await domain.mobileMain!({ kind: 'catalog', datasetId: domain.datasetId, request: trackReq });
  assert.ok(!('kind' in trackReply) && 'items' in trackReply, `单曲 getTrack 不应被 503 拒绝，实际: ${JSON.stringify(trackReply)}`);
  assert.equal(trackReply.items.length, 1);
  assert.equal((trackReply.items[0] as { availability?: string }).availability, 'available');
  assert.equal(prepareSpy.mock.callCount(), 0, '单曲精确解析不得触发整库重预热');

  // 2) 并发存在列表重预热（listAlbums 触发）时，listAlbums 仍返回 503 ARTIST_INDEX_PREPARING，而单曲 getTrack 仍可排在之后返回 200
  const listReq: MobileOwnerCatalogRequest = {
    operation: 'listAlbums',
    serverId: 'server:scan-track.synthetic',
    offset: 0,
    limit: 10,
    q: '',
    albumId: null,
    itemId: null,
    expectedRevision: null,
    catalogPlaybackEnabled: true,
    deadlineAtMs: Date.now() + 10_000,
  };
  const [listReply, concurrentTrackReply] = await Promise.all([
    domain.mobileMain!({ kind: 'catalog', datasetId: domain.datasetId, request: listReq }),
    domain.mobileMain!({ kind: 'catalog', datasetId: domain.datasetId, request: trackReq }),
  ]);
  assert.deepEqual(listReply, {
    kind: 'mobile-error',
    status: 503,
    code: 'ARTIST_INDEX_PREPARING',
    retryable: false,
    outcome: null,
  });
  assert.ok(!('kind' in concurrentTrackReply) && 'items' in concurrentTrackReply, `重预热并发时单曲 getTrack 仍应成功，实际: ${JSON.stringify(concurrentTrackReply)}`);
  assert.equal((concurrentTrackReply.items[0] as { availability?: string }).availability, 'available');
  assert.equal(prepareSpy.mock.callCount(), 1);
});

test('扫描完成快照写入保留热 scanOriginIndex 与纯审计状态；篡改等量写入仍立即作废索引', { timeout: 25_000 }, async t => {
  const dir = await mkdtemp(path.join(externalTmpDir(), 'scan-snapshot-origin-keep-'));
  const dbFile = path.join(dir, 'collection.sqlite');
  const stateFile = path.join(dir, 'identity.sqlite');
  const repository = createCollectionRepository({ filePath: dbFile });
  const wfState = createBackupWorkflowStore({ filePath: stateFile });
  t.after(async () => {
    repository.close();
    wfState.close();
    await rm(dir, { recursive: true, force: true });
  });
  repository.localCatalog.roots();
  const identity = wfState.datasetIdentities.bind('default', dbFile, false);
  repository.localCatalog.privateBindWorkbenchDataset(identity);
  const settings = repository.localCatalog.privateScanSettingsStore(identity);
  const seeded = await seedMobileSqlWaveLibrary(repository, identity.datasetId, path.join(dir, '合成媒体'));
  const db = repository.localCatalog.privateRead(conn => conn);

  const runCompletedReusedScan = () => {
    const fileState = repository.localScan.privateCurrentFileState(seeded.rootId, '合成专辑/1.wav');
    assert.ok(fileState?.value.trackId && fileState.value.assetId);
    const root = repository.localCatalog.root(seeded.rootId);
    const pending = repository.localScan.start({
      commandId: randomUUID(),
      datasetId: identity.datasetId,
      libraryRootId: root.id,
      expectedRootRevision: root.revision,
      parserVersion: fileState.value.parserVersion,
    }).job;
    const currentSettings = settings.read(identity);
    settings.freeze(identity, {
      schema: 1,
      datasetId: identity.datasetId,
      eventId: randomUUID(),
      commandId: randomUUID(),
      kind: 'launch',
      frozen: {
        jobId: pending.jobId,
        settingsRevision: currentSettings.revision,
        albumConcurrency: currentSettings.albumConcurrency,
        readerConcurrency: 1,
      },
    });
    const running = repository.localScan.resume({
      commandId: randomUUID(),
      jobId: pending.jobId,
      expectedRevision: pending.jobRevision,
    });
    const reusedItem: ScanPreparedItem = {
      relative: '合成专辑/1.wav',
      signature: fileState.value.signature,
      parserVersion: fileState.value.parserVersion,
      outcome: 'accepted',
      fields: {},
      failureCode: null,
      reused: true,
      readFacts: null,
    };
    const batch: ScanPreparedBatch = {
      batchId: randomUUID(),
      jobId: running.jobId,
      expectedJobRevision: running.jobRevision,
      checkpointBefore: running.checkpointRef,
      items: [reusedItem],
      frontier: [],
      completed: true,
    };
    repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: running.jobId, batch });
    const doneJob = repository.localScan.privateCommitBatch({
      commandId: randomUUID(),
      jobId: running.jobId,
      batchId: batch.batchId,
      expectedRevision: running.jobRevision,
    });
    assert.equal(doneJob.phase, 'completed');
    return doneJob;
  };

  // 第一次先预建快照表结构（避免首次 CREATE TABLE 改 schema_version），再冷核建立初始热索引
  const doneJob = runCompletedReusedScan();
  const snapshots = createCompletedScanSnapshotView({ repository, identity });
  t.after(() => snapshots.close());
  snapshots.captureCompleted(doneJob.jobId);

  verifyLocalCatalogDatabase(db);
  verifyLocalScanDatabase(db);
  assert.ok(currentScanOriginIndex(db), '冷核后必须存在热 scanOriginIndex');
  assert.ok(captureScanOriginIndexState(db), '冷核后纯索引状态可导出');

  // 再做一次复扫并写入完成快照：scanOriginIndex 与启动审计快照的 origins 必须保持存活！
  const doneJob2 = runCompletedReusedScan();
  assert.ok(currentScanOriginIndex(db), '复扫提交后热 scanOriginIndex 应保持存活');

  const captured = snapshots.captureCompleted(doneJob2.jobId);
  assert.equal(captured.status, 'ready');
  assert.ok(currentScanOriginIndex(db), '完成扫描快照写入后热 scanOriginIndex 必须继续存活，不能被丢弃');
  const auditState = captureLocalScanAuditState(db);
  assert.ok(auditState?.origins, '完成扫描快照写入后启动审计快照必须保留非空 origins');

  // 确认等量篡改写（非快照表）仍立即废除 scanOriginIndex
  db.exec('BEGIN IMMEDIATE');
  const fakePublish = repository.localScan.privatePrepareSnapshotAudit(randomUUID(), '{}', 0);
  assert.ok(fakePublish);
  db.prepare('UPDATE local_scan_jobs SET data=data WHERE id=?').run(doneJob2.jobId);
  db.exec('COMMIT');
  fakePublish();
  assert.equal(currentScanOriginIndex(db), undefined, '非快照等量写必须立即丢弃 scanOriginIndex');
});

test('无索引兜底与后台重建均按 request 中的 reused:false 剪枝跳过纯 reused 历史批，且准确命中原资产账本', { timeout: 25_000 }, async t => {
  const { domain, seeded } = await createIsolatedDomain(t, 'scan-origin-prune-reused-');
  const db = domain.collection.localCatalog.privateRead(conn => conn);
  const state = domain.collection.localScan.privateCurrentFileState(seeded.rootId, '合成专辑/1.wav');
  assert.ok(state?.value.trackId && state.value.assetId);
  const root = domain.collection.localCatalog.root(seeded.rootId);

  // 追加 5 轮纯 reused 历史批
  for (let round = 0; round < 5; round++) {
    const pending = domain.collection.localScan.start({
      commandId: randomUUID(),
      datasetId: domain.datasetId,
      libraryRootId: root.id,
      expectedRootRevision: root.revision,
      parserVersion: state.value.parserVersion,
    }).job;
    const running = domain.collection.localScan.resume({
      commandId: randomUUID(),
      jobId: pending.jobId,
      expectedRevision: pending.jobRevision,
    });
    const batch: ScanPreparedBatch = {
      batchId: randomUUID(),
      jobId: running.jobId,
      expectedJobRevision: running.jobRevision,
      checkpointBefore: running.checkpointRef,
      items: [{
        relative: '合成专辑/1.wav',
        signature: state.value.signature,
        parserVersion: state.value.parserVersion,
        outcome: 'accepted',
        fields: {},
        failureCode: null,
        reused: true,
        readFacts: null,
      }],
      frontier: [],
      completed: true,
    };
    domain.collection.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: running.jobId, batch });
    assert.equal(domain.collection.localScan.privateCommitBatch({
      commandId: randomUUID(),
      jobId: running.jobId,
      batchId: batch.batchId,
      expectedRevision: running.jobRevision,
    }).phase, 'completed');
  }

  discardScanOriginIndex(db);
  const observedSql: string[] = [];
  let rebuildRowsFetched = 0;
  const origPrepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
    const stmt = origPrepare.call(this, sql);
    if (this !== db) return stmt;
    if (sql.includes('FROM local_scan_batches')) {
      observedSql.push(sql);
      if (sql.includes("FROM local_scan_batches WHERE rowid>? AND phase='committed'")) {
        const origAll = stmt.all;
        t.mock.method(stmt, 'all', (...args: unknown[]) => {
          const rows = Reflect.apply(origAll, stmt, args) as unknown[];
          rebuildRowsFetched += rows.length;
          return rows;
        });
      }
    }
    return stmt;
  });

  // 1) 无索引兜底读：SQL 必须带 reused:false 剪枝且准确返回技术参数
  const asset = domain.collection.localCatalog.asset(state.value.assetId);
  const params = domain.collection.localScan.privateDisplayFileParameters(state.value.trackId, asset, 'mobile-catalog');
  assert.ok(params);
  assert.equal(params.codec, 'PCM');
  assert.ok(
    observedSql.some(s => s.includes('instr(b.request,\'"reused":false\')>0') && s.includes('instr(b.result,@asset)>0')),
    '无索引兜底历史查询必须先按 request 中的 reused:false 剪枝',
  );

  // 2) 后台重建只拉取包含 reused:false 的 1 个原始批，跳过全部 5 个纯 reused 批
  await domain.collection.localScan.privateWarmDisplayFileParameters();
  assert.equal(rebuildRowsFetched, 1, 'rebuildScanOrigins 应跳过全部 5 个纯 reused 批，只反序列化 1 个非复用批');
  assert.ok(currentScanOriginIndex(db), '重建完成后应发布热 scanOriginIndex');
});
