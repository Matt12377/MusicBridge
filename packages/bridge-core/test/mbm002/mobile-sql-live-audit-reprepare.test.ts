import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createBackupWorkflowStore } from '../../src/recording/backup-workflow-store.js';
import { captureLiveLocalAuditForActor, restoreLiveLocalAuditFromOwner } from '../../src/collection/local-startup-audit-cache.js';
import { createArtistIndexSqlWorker, createMobileSqlWorker } from '../../src/collection/local-album-browser/mobile-sql-worker.js';
import { createLocalAlbumOwnerService } from '../../src/collection/local-album-browser/owner-port.js';
import { authorizeSourceDirectory } from '../../src/recording/source-files.js';
import { prepareOwnedDatasetDomain } from '../../src/collection/dataset-domain.js';
import { readLibraryOperationLine } from '../../src/shared/library-operation-log.js';
import type { LocalAlbumSqlMobileQuery } from '../../src/collection/local-album-browser/sql-types.js';
import type { MobileOwnerCatalogRequest } from '../../src/mobile/types.js';
import { seedMobileSqlWaveLibrary } from '../helpers/mobile-sql-owned-wave-library.js';

const mobileQuery: LocalAlbumSqlMobileQuery = {
  kind: 'groups', offset: 0, limit: 10, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null,
};

function externalTmpDir(): string {
  const temporary = process.env.TMPDIR;
  if (typeof temporary !== 'string' || !isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/')) {
    throw new Error('合成测试库只能写外置临时根。');
  }
  return temporary;
}

test('Owner 活审计交接：扫描/元数据写入后移动 SQL Worker 直接复用 Owner 活审计，外部写入自动拒绝并回退全审', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(path.join(externalTmpDir(), 'mobile-sql-live-audit-'));
  const media = path.join(dir, '合成媒体');
  await mkdir(media, { mode: 0o700 });
  const dbFile = path.join(dir, 'collection.v1.sqlite');

  // 先在独立初始化会话建立库根与曲目，再以常规冷开会话重新打开（贴近真实运行态）。
  const seedRepo = createCollectionRepository({ filePath: dbFile });
  const source = seedRepo.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = seedRepo.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const asset = seedRepo.localCatalog.registerAsset({
    commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision,
    relative: '合成专辑/01.flac', sha256: null, sampleFrames: null, timebaseHz: null,
  });
  const track = seedRepo.localCatalog.createTrack({ commandId: randomUUID(), assetId: asset.id, segment: null });
  seedRepo.localCatalog.observeMetadata({
    commandId: randomUUID(), trackId: track.id, source: 'synthetic',
    parserVersion: 'live-audit-v1', fields: { title: '曲目一', artist: '艺人一', album: '初版专辑' },
  });
  seedRepo.close();

  const repo = createCollectionRepository({ filePath: dbFile });
  const liveReuseEvents: string[] = [];
  const stages: string[] = [];
  let handoffCount = 0;

  const worker = createMobileSqlWorker({
    databaseFile: dbFile,
    readAuditStamp: () => repo.readonlySnapshotStamp(),
    captureLiveAudit: () => { handoffCount++; return repo.privateCaptureLiveAudit?.(); },
    workerFactory: options => {
      const child = new Worker(new URL('../../src/collection/local-album-browser/mobile-sql-worker-entry.ts', import.meta.url), {
        ...options,
        execArgv: ['--import', 'tsx'],
        stdout: true,
      });
      let tail = '';
      child.stdout!.on('data', chunk => {
        tail += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        const lines = tail.split('\n'); tail = lines.pop() ?? '';
        for (const line of lines) {
          const rec = readLibraryOperationLine(line);
          if (rec?.action === 'worker.audit-live-reuse' && rec.state === 'complete') liveReuseEvents.push(rec.code ?? 'OK');
        }
      });
      child.on('message', value => {
        if (value && typeof value === 'object' && value.type === 'stage' && typeof value.stage === 'string') stages.push(value.stage);
      });
      return child;
    },
  });

  t.after(async () => {
    await worker.close();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  });

  const rootViews = [{ root, label: source.label, availability: 'ONLINE' as const }];
  const service = createLocalAlbumOwnerService({
    repository: repo,
    assertCurrent: () => {},
    readRootViews: async () => rootViews,
    readArtwork: async () => { throw new Error('目录查询不应读取封面'); },
  });
  t.after(() => service.close());
  await service.privateMobile.refresh();
  const rev1 = service.privateMobile.revision();

  assert.equal(worker.isPrepared(rev1), false);
  await worker.prepare({ revision: rev1, roots: rootViews }, () => {});
  assert.equal(worker.isPrepared(rev1), true);
  assert.equal(liveReuseEvents.length, 0, '首次启动必须走独立核验而非活交接。');
  for (let page = 0; page < 3; page++) {
    await worker.read(mobileQuery, { revision: rev1, roots: rootViews }, () => {});
  }
  assert.equal(handoffCount, 0, '连续读取未变化的曲库不能重复复制整份审计快照。');

  // 模拟扫描/元数据提交推进主库水位
  repo.localCatalog.observeMetadata({
    commandId: randomUUID(), trackId: track.id, source: 'synthetic',
    parserVersion: 'live-audit-v2', fields: { title: '曲目一', artist: '艺人一', album: '扫描后新专辑' },
  });
  const rev2 = service.privateMobile.revision();
  assert.notEqual(rev2, rev1);
  assert.equal(worker.isPrepared(rev2), false);

  const page2 = await worker.read(mobileQuery, { revision: rev2, roots: rootViews }, () => {});
  assert.equal(page2.total, 1);
  assert.equal(page2.items[0]!.album.title, '扫描后新专辑');
  assert.equal(worker.isPrepared(rev2), true);
  // worker stdout 管道异步刷新，给短窗口等待日志到达。
  const logDeadline = Date.now() + 500;
  while (liveReuseEvents.length === 0 && Date.now() < logDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(liveReuseEvents.length, 1, '已首次核验的 Worker 在 Owner 合法写后应复用活审计快照。');
  assert.equal(handoffCount, 1);
  assert.equal(stages.filter(stage => stage === 'audit-begin').length, 2);

  // 外部连接偷偷修改数据库文件时，restoreLiveLocalAuditFromOwner 与 captureLiveLocalAuditForActor 均应拒绝复用
  const staleHandoff = repo.privateCaptureLiveAudit?.();
  assert.ok(staleHandoff);
  const external = new DatabaseSync(dbFile, { allowExtension: false });
  try {
    external.exec("CREATE TABLE external_anchor_probe(value TEXT);INSERT INTO external_anchor_probe VALUES('已变化')");
  } finally {
    external.close();
  }
  const readonlyCheck = new DatabaseSync(dbFile, { readOnly: true, enableForeignKeyConstraints: true, allowExtension: false });
  try {
    readonlyCheck.exec('PRAGMA query_only=ON; BEGIN');
    readonlyCheck.prepare('SELECT count(*) FROM sqlite_master').get();
    assert.equal(restoreLiveLocalAuditFromOwner(readonlyCheck, dbFile, staleHandoff), false, '过期 databaseStamp 的活审计必须被拒绝。');
    readonlyCheck.exec('ROLLBACK');
  } finally {
    readonlyCheck.close();
  }
  assert.equal(repo.privateCaptureLiveAudit?.(), undefined, '外部写导致 data_version 漂移后 Owner 不得交付活审计。');
  assert.equal(captureLiveLocalAuditForActor(new DatabaseSync(':memory:'), ':memory:'), undefined);
});

test('大库变更后目录读 10 秒超时且未预热时转入后台无超时重预热并返回 ARTIST_INDEX_PREPARING，完成后立即可读', { timeout: 25_000 }, async t => {
  const dir = await mkdtemp(path.join(externalTmpDir(), 'mobile-sql-reprepare-'));
  const media = path.join(dir, '合成媒体');
  await mkdir(media, { mode: 0o700 });
  const events: string[] = [];
  const originalWrite = process.stdout.write;
  let logTail = '';
  process.stdout.write = ((chunk: unknown, ...args: unknown[]) => {
    logTail += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
    const lines = logTail.split('\n'); logTail = lines.pop() ?? '';
    for (const line of lines) {
      const rec = readLibraryOperationLine(line);
      if (rec?.action === 'mobile.reprepare') events.push(`reprepare.${rec.state}`);
    }
    return Reflect.apply(originalWrite, process.stdout, [chunk, ...args]);
  }) as typeof process.stdout.write;
  t.after(() => { process.stdout.write = originalWrite; });

  const domain = await prepareOwnedDatasetDomain({
    dataDirectory: dir,
    projection: { async call() { throw new Error('读取移动目录不应请求音频投影'); } },
    epoch: randomUUID(),
    testMode: true,
    mobileSqlWorkerFactory: options => new Worker(new URL('../../src/collection/local-album-browser/mobile-sql-worker-entry.ts', import.meta.url), {
      ...options,
      execArgv: ['--import', 'tsx'],
    }),
  });
  t.after(async () => {
    await domain.close();
    await rm(dir, { recursive: true, force: true });
  });

  const source = domain.collection.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = domain.collection.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const asset = domain.collection.localCatalog.registerAsset({
    commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision,
    relative: '合成专辑/01.flac', sha256: null, sampleFrames: null, timebaseHz: null,
  });
  const track = domain.collection.localCatalog.createTrack({ commandId: randomUUID(), assetId: asset.id, segment: null });
  domain.collection.localCatalog.observeMetadata({
    commandId: randomUUID(), trackId: track.id, source: 'synthetic',
    parserVersion: 'reprepare-v1', fields: { title: '曲目一', artist: '艺人一', album: '初版专辑' },
  });
  await domain.commitBoot();

  const request: MobileOwnerCatalogRequest = {
    operation: 'listAlbums', serverId: 'server:reprepare.synthetic',
    offset: 0, limit: 10, q: '', albumId: null, itemId: null, expectedRevision: null, catalogPlaybackEnabled: true,
  };
  const first = await domain.mobileMain!({ kind: 'catalog', datasetId: domain.datasetId, request });
  assert.ok(!('kind' in first) && 'items' in first && first.total === 1);

  // 模拟扫描提交改变了库修订，导致当前修订尚未在 Worker 预热
  domain.collection.localCatalog.observeMetadata({
    commandId: randomUUID(), trackId: track.id, source: 'synthetic',
    parserVersion: 'reprepare-v2', fields: { title: '曲目一', artist: '艺人一', album: '扫描完成新专辑' },
  });

  // 模拟大库内联读触及 10 秒 deadlineAtMs 超时（传入已过期的 deadlineAtMs）
  const timedOut = await domain.mobileMain!({
    kind: 'catalog',
    datasetId: domain.datasetId,
    request: { ...request, deadlineAtMs: Date.now() - 1 },
  });
  assert.deepEqual(timedOut, {
    kind: 'mobile-error',
    status: 503,
    code: 'ARTIST_INDEX_PREPARING',
    retryable: false,
    outcome: null,
  });

  // 等待后台无超时重预热完成
  const deadline = Date.now() + 10_000;
  while (!events.includes('reprepare.complete') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(events.includes('reprepare.complete'), '超时后应完成后台无超时重预热。');

  // 重预热完成后立即返回最新专辑
  const recovered = await domain.mobileMain!({ kind: 'catalog', datasetId: domain.datasetId, request });
  assert.ok(!('kind' in recovered) && 'items' in recovered);
  assert.equal(recovered.total, 1);
  assert.equal(recovered.items[0]!.title, '扫描完成新专辑');
});

async function scannedLibrary(t: test.TestContext) {
  const dir = await mkdtemp(path.join(externalTmpDir(), 'mobile-sql-scan-read-'));
  const domain = await prepareOwnedDatasetDomain({
    dataDirectory: dir, epoch: randomUUID(), testMode: true,
    projection: { async call() { throw new Error('目录读取不应请求音频投影'); } },
    mobileSqlWorkerFactory: options => new Worker(new URL('../../src/collection/local-album-browser/mobile-sql-worker-entry.ts', import.meta.url), {
      ...options, execArgv: ['--import', 'tsx'],
    }),
  });
  t.after(async () => { await domain.close(); await rm(dir, { recursive: true, force: true }); });
  await domain.commitBoot();
  await seedMobileSqlWaveLibrary(domain.collection, domain.datasetId, path.join(dir, '合成媒体'));
  return domain;
}

test('扫描刚提交新批次，手机首屏立即报告准备中，并发轮询只重建一次，随后读到新专辑', { timeout: 20_000 }, async t => {
  const domain = await scannedLibrary(t);
  t.mock.method(domain.localScan, 'isActive', () => true);
  const port = domain.localAlbums!.privateMobile;
  const prepare = t.mock.fn(port.prepare!);
  port.prepare = prepare;
  const request: MobileOwnerCatalogRequest = {
    operation: 'listAlbums', serverId: 'server:scan.synthetic', offset: 0, limit: 10,
    q: '', albumId: null, itemId: null, expectedRevision: null, catalogPlaybackEnabled: true,
  };
  const read = () => domain.mobileMain!({ kind: 'catalog', datasetId: domain.datasetId,
    request: { ...request, deadlineAtMs: Date.now() + 10_000 } });
  const results = await Promise.all([read(), read()]);
  for (const result of results) {
    assert.deepEqual(result, { kind: 'mobile-error', status: 503, code: 'ARTIST_INDEX_PREPARING', retryable: false, outcome: null });
  }
  const deadline = Date.now() + 10_000;
  while (!port.isPrepared!() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(prepare.mock.callCount(), 1);
  const page = await read();
  assert.ok(!('kind' in page) && 'items' in page);
  assert.equal(page.items[0]!.title, '合成专辑');
});

test('艺术家页已返回准备中时，后台索引仍持有前台读取权，直至索引提交后才归还', { timeout: 20_000 }, async t => {
  const domain = await scannedLibrary(t);
  const artists = domain.localArtists!, port = domain.localAlbums!.privateMobile;
  const query = { query: '', offset: 0, limit: 20 };
  const refresh = port.refresh;
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  t.mock.method(port, 'refresh', async () => { entered(); await gate; await refresh(); });
  let resumed = false;
  try {
    await assert.rejects(artists.queryArtists(query, 'interactive'), { code: 'PREPARING' });
    await started;
    const waiting = domain.localScan.privateAfterForeground(() => { resumed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(resumed, false, '手机收到准备中后，扫描不能抢在索引之前推进修订');
    release();
    await artists.refresh();
    await waiting;
    assert.equal(resumed, true);
    const page = await artists.queryArtists(query, 'interactive');
    assert.equal(page.items[0]!.name, '合成艺人');
  } finally { release(); }
});

test('734 艺人索引 Worker 首作业在播放队列推进且启动锚点缺席时直接复用 Owner 活审计，避免重跑冷全审', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(path.join(externalTmpDir(), 'artist-index-live-audit-'));
  const media = path.join(dir, '合成媒体');
  await mkdir(media, { mode: 0o700 });
  const dbFile = path.join(dir, 'collection.v1.sqlite');
  const maintenanceFile = path.join(dir, 'maintenance.sqlite');
  // 贴近真实运行态：先在初始化会话建库与扫描，再冷开正式会话并写入一条播放队列推进 WAL。
  const seedRepo = createCollectionRepository({ filePath: dbFile });
  seedRepo.localCatalog.roots();
  const seedMaint = createBackupWorkflowStore({ filePath: maintenanceFile });
  const seedIdentity = seedMaint.datasetIdentities.bind('default', dbFile, false), datasetId = seedIdentity.datasetId;
  seedRepo.localCatalog.privateBindWorkbenchDataset(seedIdentity);
  const seeded = await seedMobileSqlWaveLibrary(seedRepo, datasetId, media, false, ['艺人专辑/01.flac']);
  seedRepo.close();
  seedMaint.close();

  const repo = createCollectionRepository({ filePath: dbFile });
  const maintenance = createBackupWorkflowStore({ filePath: maintenanceFile });
  const identity = maintenance.datasetIdentities.bind('default', dbFile, false);
  repo.localCatalog.privateBindWorkbenchDataset(identity);
  // 模拟开播后写入播放队列，令启动静态锚点不再匹配，但 Owner 活审计仍有效
  repo.mbQueue.save({
    expectedRevision: '0',
    queue: {
      schemaVersion: '1.2', datasetId, queueId: randomUUID(), revision: '1',
      currentEntryId: null, restartPolicy: { reResolve: true, autoplay: false }, entries: [],
    },
  });
  const rootViews = [{ root: repo.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' as const }];
  const liveReuseEvents: string[] = [];
  let handoffCount = 0;
  const worker = createArtistIndexSqlWorker({
    databaseFile: dbFile,
    readAuditStamp: () => repo.readonlySnapshotStamp(),
    // 模拟播放队列已推进导致启动锚点缺席，仅提供 Owner 活审计
    captureStartupAudit: () => undefined,
    captureLiveAudit: () => { handoffCount++; return repo.privateCaptureLiveAudit?.(); },
    workerFactory: options => {
      const child = new Worker(new URL('../../src/collection/local-album-browser/mobile-sql-worker-entry.ts', import.meta.url), {
        ...options,
        execArgv: ['--import', 'tsx'],
        stdout: true,
      });
      let tail = '';
      child.stdout!.on('data', chunk => {
        tail += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        const lines = tail.split('\n'); tail = lines.pop() ?? '';
        for (const line of lines) {
          const rec = readLibraryOperationLine(line);
          if (rec?.action === 'worker.audit-live-reuse' && rec.state === 'complete') liveReuseEvents.push(rec.code ?? 'OK');
        }
      });
      return child;
    },
  }, datasetId);
  const lyricsInventory = {
    revision: () => repo.localCatalog.privateLyricsInventoryRevision(datasetId),
    read: (trackId: string, rootId: string, fileRevision: string) => repo.localCatalog.privateLyricsInventoryRead(datasetId, trackId, rootId, fileRevision),
  };
  const service = createLocalAlbumOwnerService({
    repository: repo,
    datasetId,
    lyricsInventory,
    assertCurrent: () => {},
    readRootViews: async () => rootViews,
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  t.after(async () => {
    await worker.close();
    service.close();
    repo.close();
    maintenance.close();
    await rm(dir, { recursive: true, force: true });
  });
  await service.privateMobile.refresh();
  const rev = service.privateMobile.revision();
  const page = await worker.read(mobileQuery, { revision: rev, roots: rootViews, lyricsInventory }, () => {});
  assert.equal(page.total, 1);
  assert.equal(handoffCount, 1, '首作业在 startupAudit 缺席时应捕获一次 Owner 活审计');
  const deadline = Date.now() + 500;
  while (liveReuseEvents.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(liveReuseEvents.length, 1, '艺人索引 Worker 首作业应命中 OWNER_LIVE_MATCH 跳过全库冷审');
  // 后续同水位分页不得重复序列化整份活审计
  const members = await worker.read({ ...mobileQuery, kind: 'members' }, { revision: rev, roots: rootViews, lyricsInventory }, () => {});
  assert.equal(members.total, 1);
  assert.equal(handoffCount, 1);
});

test('734 艺人索引 Worker 跨播放队列写入延续 Compact 与 CUE 缓存（COMPACT_SCAN_UNCHANGED），不触发全库重算', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(path.join(externalTmpDir(), 'artist-index-queue-compact-'));
  const media = path.join(dir, '合成媒体');
  await mkdir(media, { mode: 0o700 });
  const dbFile = path.join(dir, 'collection.v1.sqlite');
  const maintenanceFile = path.join(dir, 'maintenance.sqlite');

  const seedRepo = createCollectionRepository({ filePath: dbFile });
  seedRepo.localCatalog.roots();
  const seedMaint = createBackupWorkflowStore({ filePath: maintenanceFile });
  const seedIdentity = seedMaint.datasetIdentities.bind('default', dbFile, false), datasetId = seedIdentity.datasetId;
  seedRepo.localCatalog.privateBindWorkbenchDataset(seedIdentity);
  const seeded = await seedMobileSqlWaveLibrary(seedRepo, datasetId, media, false, ['专辑甲/01.flac', '专辑乙/01.flac']);
  seedRepo.close();
  seedMaint.close();

  const repo = createCollectionRepository({ filePath: dbFile });
  const maintenance = createBackupWorkflowStore({ filePath: maintenanceFile });
  const identity = maintenance.datasetIdentities.bind('default', dbFile, false);
  repo.localCatalog.privateBindWorkbenchDataset(identity);
  const rootViews = [{ root: repo.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' as const }];
  const lyricsInventory = {
    revision: () => repo.localCatalog.privateLyricsInventoryRevision(datasetId),
    read: (trackId: string, rootId: string, fileRevision: string) => repo.localCatalog.privateLyricsInventoryRead(datasetId, trackId, rootId, fileRevision),
  };
  let auditBegins = 0, compactBuilds = 0, compactScanUnchanged = 0, compactFullRebuilds = 0, cueBuilds = 0;
  const service = createLocalAlbumOwnerService({
    repository: repo,
    datasetId,
    lyricsInventory,
    assertCurrent: () => {},
    readRootViews: async () => rootViews,
    readArtwork: async () => ({ image: null, status: 'ready' }),
    mobileSqlWorker: {
      databaseFile: dbFile,
      readAuditStamp: () => repo.readonlySnapshotStamp(),
      captureStartupAudit: () => undefined,
      captureLiveAudit: () => repo.privateCaptureLiveAudit?.(),
      workerFactory: options => {
        const child = new Worker(new URL('../../src/collection/local-album-browser/mobile-sql-worker-entry.ts', import.meta.url), {
          ...options,
          execArgv: ['--import', 'tsx'],
          stdout: true,
        });
        let tail = '';
        child.stdout!.on('data', chunk => {
          tail += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          const lines = tail.split('\n'); tail = lines.pop() ?? '';
          for (const line of lines) {
            const rec = readLibraryOperationLine(line);
            if (!rec) continue;
            if (rec.action === 'albums.compact-groups' && rec.code === 'COMPACT_BUILT') compactBuilds++;
            if (rec.action === 'albums.compact-groups' && rec.code === 'COMPACT_SCAN_UNCHANGED') compactScanUnchanged++;
            if (rec.action === 'albums.compact-invalidate' && rec.code === 'FULL_REBUILD_REQUIRED') compactFullRebuilds++;
            if (rec.action === 'albums.cue-projection' && rec.code === 'CUE_BUILT') cueBuilds++;
          }
        });
        child.on('message', value => {
          if (value?.type === 'stage' && value.stage === 'audit-begin') auditBegins++;
        });
        return child;
      },
    },
  });
  t.after(async () => {
    await Promise.allSettled([service.privateMobile.closeStructure?.(), service.privateMobile.closeIndex?.()]);
    service.close();
    repo.close();
    maintenance.close();
    await rm(dir, { recursive: true, force: true });
  });
  await service.privateMobile.refresh();
  const page1 = await service.privateMobile.indexRead!({ ...mobileQuery, kind: 'members', offset: 0, limit: 1 });
  assert.equal(page1.total, 2);
  // 模拟播放期间切歌写入 mb_playback_queue（推进主库 data_version，但不改动曲库目录）
  repo.mbQueue.save({
    expectedRevision: '0',
    queue: {
      schemaVersion: '1.2', datasetId, queueId: randomUUID(), revision: '1',
      currentEntryId: null, restartPolicy: { reResolve: true, autoplay: false }, entries: [],
    },
  });
  const page2 = await service.privateMobile.indexRead!({ ...mobileQuery, kind: 'members', offset: 1, limit: 1 });
  assert.equal(page2.total, 2);
  assert.equal(page2.revision, page1.revision);
  await service.privateMobile.closeIndex?.();
  assert.equal(auditBegins, 1, '队列写入后艺人索引 Worker 不得重跑全库冷审');
  assert.equal(compactFullRebuilds, 0, 'indexScope 保留 scan 绑定后，队列写入不得驱逐 Compact 缓存');
  assert.ok(compactScanUnchanged >= 1, `队列写入后应命中 COMPACT_SCAN_UNCHANGED（实际=${compactScanUnchanged}）`);
  assert.ok(compactBuilds <= 1, `不应重复 COMPACT_BUILT（实际=${compactBuilds}）`);
  assert.ok(cueBuilds <= 1, `不应重复 CUE_BUILT（实际=${cueBuilds}）`);
});
