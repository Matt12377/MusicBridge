import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import type { MobileTrack } from '@music-bridge/contracts';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createLocalAlbumOwnerService } from '../../src/collection/local-album-browser/owner-port.js';
import { currentScanOriginIndex } from '../../src/collection/local-scan-origin-index.js';
import { verifyLocalScanDatabase, type ScanPreparedBatch, type ScanPreparedItem } from '../../src/collection/local-scan-store.js';
import { createMobileOwnerService } from '../../src/mobile/owner-service.js';
import { createMobileLocalAlbumProjection } from '../../src/mobile/local-album-projection.js';
import { NeteaseRequestScheduler } from '../../src/netease/request-scheduler.js';
import { authorizeSourceDirectory, readonlySourceCatalogFileAvailable, readonlySourceCatalogFileAvailableAsync } from '../../src/recording/source-files.js';
import { seedMobileSqlWaveLibrary } from '../helpers/mobile-sql-owned-wave-library.js';

function tmpBase(): string {
  const dir = process.env.TMPDIR;
  assert.ok(dir && path.isAbsolute(dir));
  if (process.platform === 'darwin') assert.ok(path.resolve(dir).startsWith('/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  return dir;
}

function minimalWaveBuffer(): Buffer {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(176400, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(0, 40);
  return buf;
}

test('readonlySourceCatalogFileAvailableAsync 与同步版本语义完全一致', async t => {
  const directory = await mkdtemp(path.join(tmpBase(), 'async-source-avail-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const media = path.join(directory, 'source');
  await mkdir(path.join(media, 'album'), { recursive: true });
  const wavPath = path.join(media, 'album', '01.wav');
  await writeFile(wavPath, minimalWaveBuffer());
  const badPath = path.join(media, 'album', 'bad.wav');
  await writeFile(badPath, Buffer.from('NOT_A_WAVE_HEADER_BYTES'));
  const outsidePath = path.join(directory, 'outside.wav');
  await writeFile(outsidePath, minimalWaveBuffer());
  await symlink(outsidePath, path.join(media, 'album', 'link.wav'));

  const authorized = await authorizeSourceDirectory(media);
  const root = { id: randomUUID(), ...authorized, authorized: true, label: '合成测试' };
  const sig = async (p: string) => {
    const s = await lstat(p, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  };
  const wavSig = await sig(wavPath);
  const badSig = await sig(badPath);

  assert.equal(await readonlySourceCatalogFileAvailableAsync(root, 'album/01.wav', wavSig, 'WAVE'), true);
  assert.equal(readonlySourceCatalogFileAvailable(root, 'album/01.wav', wavSig, 'WAVE'), true);
  assert.equal(await readonlySourceCatalogFileAvailableAsync(root, 'album/01.wav', wavSig, 'AIFF'), false);
  assert.equal(await readonlySourceCatalogFileAvailableAsync(root, 'album/01.wav', wavSig), true);
  assert.equal(await readonlySourceCatalogFileAvailableAsync(root, 'album/bad.wav', badSig, 'WAVE'), false);
  assert.equal(await readonlySourceCatalogFileAvailableAsync(root, 'album/link.wav', wavSig, 'WAVE'), false);
  assert.equal(await readonlySourceCatalogFileAvailableAsync({ ...root, authorized: false }, 'album/01.wav', wavSig, 'WAVE'), false);

  await writeFile(wavPath, Buffer.concat([minimalWaveBuffer(), Buffer.from([1, 2, 3, 4])]));
  assert.equal(await readonlySourceCatalogFileAvailableAsync(root, 'album/01.wav', wavSig, 'WAVE'), false);
});

test('ScanOriginIndex 冷核与后台重建仅保留当前存活键，不积压已替代历史签名', async t => {
  const directory = await mkdtemp(path.join(tmpBase(), 'origin-live-prune-'));
  const media = path.join(directory, 'source'), filePath = path.join(directory, 'collection.sqlite');
  await mkdir(media);
  const repository = createCollectionRepository({ filePath });
  t.after(async () => { repository.close(); await rm(directory, { recursive: true, force: true }); });
  const source = repository.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repository.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const datasetId = randomUUID(), parserVersion = 'music-metadata-11.15.0/mbrs003-v1';
  const makeItem = (relative: string, signature: string, reused = false): ScanPreparedItem => ({
    relative, signature, parserVersion, outcome: 'accepted',
    fields: reused ? {} : { title: relative, artist: '合成艺人', album: '合成专辑' },
    failureCode: null, reused,
    readFacts: reused ? null : {
      technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 48000, channels: 2, bitsPerSample: 16, durationSeconds: 1, evidence: 'bounded-parser-reported' },
      coverEvidence: [], readEvidence: { bytesRead: 44, readCalls: 1, maxReadBytes: 44, allocationBytes: 44, elapsedMs: 1, wholeAudioHash: false, wholeAudioDecode: false },
    },
  });
  function commit(items: ScanPreparedItem[]) {
    const current = repository.localCatalog.root(root.id);
    const pending = repository.localScan.start({ commandId: randomUUID(), datasetId, libraryRootId: current.id, expectedRootRevision: current.revision, parserVersion }).job;
    const job = repository.localScan.resume({ commandId: randomUUID(), jobId: pending.jobId, expectedRevision: pending.jobRevision });
    const batch: ScanPreparedBatch = { batchId: randomUUID(), jobId: job.jobId, expectedJobRevision: job.jobRevision, checkpointBefore: job.checkpointRef, items, frontier: [], completed: true };
    repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
    assert.equal(repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: job.jobId, batchId: batch.batchId, expectedRevision: job.jobRevision }).phase, 'completed');
  }
  // 同一文件经历 4 次签名变更后最终被复用，旧的 3 个历史签名不应继续占用 ScanOriginIndex。
  for (let version = 1; version <= 4; version++) commit([makeItem('a/01.wav', `sig-v${version}`, false)]);
  commit([makeItem('a/01.wav', 'sig-v4', true)]);

  const db = repository.localCatalog.privateRead(value => value);
  verifyLocalScanDatabase(db);
  const coldIndex = currentScanOriginIndex(db);
  assert.ok(coldIndex);
  assert.equal(coldIndex.entries.size, 1, '冷核索引应只保留当前 local_scan_file_state 存活的 1 个签名键');

  const state = repository.localScan.privateCurrentFileState(root.id, 'a/01.wav')!.value;
  assert.ok(state.assetId && state.trackId);
  const asset = repository.localCatalog.asset(state.assetId);
  const params = repository.localScan.privateDisplayFileParameters(state.trackId, asset);
  assert.equal(params?.container, 'WAVE');

  // 触发无关写入使索引失效后，后台重建也应只保留 1 个存活键。
  db.prepare("UPDATE physical_sequences SET next_value=next_value+1 WHERE format='cassette'").run();
  await repository.localScan.privateWarmDisplayFileParameters();
  const rebuilt = currentScanOriginIndex(db);
  assert.ok(rebuilt);
  assert.equal(rebuilt.entries.size, 1, '后台重建索引同样只保留存活签名键');
  assert.equal(repository.localScan.privateDisplayFileParameters(state.trackId, asset)?.container, 'WAVE');
});

test('catalogIsolated 异步文件可用性校验不阻塞事件循环，且修改源文件后精确拒绝', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpBase(), 'isolated-async-tracks-'));
  const dbFile = path.join(directory, 'catalog.sqlite');
  const repository = createCollectionRepository({ filePath: dbFile });
  const datasetId = randomUUID(), ownerEpoch = randomUUID();
  const seeded = await seedMobileSqlWaveLibrary(repository, datasetId, path.join(directory, 'source'), false,
    Array.from({ length: 12 }, (_, i) => `专辑${String(i).padStart(2, '0')}/01.wav`));
  const assertCurrent = () => {};
  const service = createLocalAlbumOwnerService({
    repository, datasetId, assertCurrent,
    mobileSqlWorker: {
      databaseFile: dbFile,
      workerFactory: (options: WorkerOptions) => new Worker(
        new URL('../../src/collection/local-album-browser/mobile-sql-worker-entry.ts', import.meta.url),
        { ...options, execArgv: ['--import', 'tsx'] },
      ),
    },
    readRootViews: async () => [{ root: repository.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' as const }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  const owner = createMobileOwnerService({ collection: repository, localAlbums: service, datasetId, ownerEpoch, assertCurrent });
  t.after(async () => {
    owner.close();
    await Promise.all([service.privateMobile.closeIndex?.(), service.privateMobile.closeStructure?.()]);
    service.close(); repository.close();
    await rm(directory, { recursive: true, force: true });
  });
  await service.privateMobile.prepare!();

  let ticks = 0, running = true;
  const pump = () => { if (running) { ticks++; setImmediate(pump); } };
  setImmediate(pump);
  const page = await owner.dispatch({
    kind: 'catalog', datasetId,
    request: { operation: 'listTracks', serverId: 's1', offset: 0, limit: 12, q: '', albumId: null, itemId: null, expectedRevision: null, catalogPlaybackEnabled: true },
  });
  running = false;
  assert.ok('items' in page);
  assert.equal(page.items.length, 12);
  assert.ok(page.items.every(item => 'availability' in item && item.availability === 'available'));
  assert.ok(ticks >= 1, '异步文件资格校验期间事件循环必须可继续响应');

  // 篡改专辑00/01.wav 对应的磁盘文件后，同一路径必须将其标记为 unavailable。
  const targetTrackId = seeded.trackIds[0]!;
  const firstTrack = page.items.find(item => item.id.includes(targetTrackId)) as MobileTrack | undefined;
  assert.ok(firstTrack);
  const firstFile = path.join(directory, 'source', '专辑00/01.wav');
  await writeFile(firstFile, Buffer.from('CORRUPTED_FILE_BYTES'));
  const after = await owner.dispatch({
    kind: 'catalog', datasetId,
    request: { operation: 'listTracks', serverId: 's1', offset: 0, limit: 12, q: '', albumId: null, itemId: null, expectedRevision: null, catalogPlaybackEnabled: true },
  });
  assert.ok('items' in after);
  const updatedFirst = after.items.find(item => item.id === firstTrack.id) as MobileTrack | undefined;
  assert.equal(updatedFirst?.availability, 'unavailable');
  assert.equal(after.items.filter(item => 'availability' in item && item.availability === 'available').length, 11);
});

test('mobile artwork 使用隔离 indexRead 与 byAlbumKey 索引，不触发主连接 current() 重建', async t => {
  const directory = await mkdtemp(path.join(tmpBase(), 'artwork-isolated-lookup-'));
  const dbFile = path.join(directory, 'catalog.sqlite');
  const repository = createCollectionRepository({ filePath: dbFile });
  const datasetId = randomUUID(), ownerEpoch = randomUUID();
  const seeded = await seedMobileSqlWaveLibrary(repository, datasetId, path.join(directory, 'source'), false,
    ['甲/01.wav', '乙/01.wav', '丙/01.wav']);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const jpegSha = createHash('sha256').update(jpeg).digest('hex');
  const dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  const assertCurrent = () => {};
  const service = createLocalAlbumOwnerService({
    repository, datasetId, assertCurrent,
    readRootViews: async () => [{ root: repository.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' as const }],
    readArtwork: async () => ({
      status: 'ready',
      image: {
        original: { mime: 'image/jpeg', width: 1, height: 1, bytes: jpeg.length, sha256: jpegSha },
        display: { mime: 'image/jpeg', width: 1, height: 1, bytes: jpeg.length, sha256: jpegSha, dataUrl },
      },
    }),
  });
  t.after(async () => { service.close(); repository.close(); await rm(directory, { recursive: true, force: true }); });
  await service.privateMobile.refresh();
  const all = service.privateMobile.current({ kind: 'groups', offset: 0, limit: 10, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null });
  const target = all.items[1]!;

  let currentCalls = 0, indexReadCalls = 0;
  const wrapped = {
    ...service,
    privateMobile: {
      ...service.privateMobile,
      current: (...args: Parameters<typeof service.privateMobile.current>) => { currentCalls++; return service.privateMobile.current(...args); },
      indexRead: async (req: Parameters<typeof service.privateMobile.current>[0]) => { indexReadCalls++; return service.privateMobile.current(req); },
    },
  };
  const projection = createMobileLocalAlbumProjection({ collection: repository, localAlbums: wrapped, datasetId, ownerEpoch, assertCurrent });
  const albumDto = projection.catalog({ operation: 'listAlbums', serverId: 's1', offset: 0, limit: 10, q: '', albumId: null, itemId: null, expectedRevision: null })
    .items.find(item => item.id.includes(target.album.id));
  assert.ok(albumDto && 'artworkId' in albumDto && albumDto.artworkId);
  currentCalls = 0;
  const art = await projection.artwork({ serverId: 's1', artworkId: albumDto.artworkId });
  assert.equal(currentCalls, 0, '存在 indexRead 时 artwork() 不得调用主连接 current()');
  assert.equal(indexReadCalls, 2);
  assert.deepEqual(Buffer.from(art.bytes), jpeg);
});

test('NeteaseRequestScheduler interactive 优先级支持 6 并发并保留 2 个播放专用槽位', async () => {
  const scheduler = new NeteaseRequestScheduler();
  const releases: Array<() => void> = [];
  let active = 0, peakInteractive = 0, playbackStarted = 0;
  const runJob = (priority: 'playback' | 'interactive' | 'background') => scheduler.run(() => new Promise<string>(resolve => {
    active++;
    if (priority === 'interactive') peakInteractive = Math.max(peakInteractive, active);
    if (priority === 'playback') playbackStarted++;
    releases.push(() => { active--; resolve(priority); });
  }), { priority }, () => true);

  const interactiveJobs = Array.from({ length: 8 }, () => runJob('interactive'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(peakInteractive, 6, 'interactive 并发上限应为 6，以加速移动端发现/歌单并行读取');
  assert.equal(active, 6);

  // 即使 6 个 interactive 正在运行且还有 2 个排队，2 个 playback 仍立即获得预留槽位。
  const playbackJobs = [runJob('playback'), runJob('playback')];
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(playbackStarted, 2, 'playback 必须立即获取预留的 2 个专用并发槽');
  assert.equal(active, 8);

  while (releases.length || active > 0) {
    const fn = releases.shift();
    if (fn) fn();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  await Promise.all([...interactiveJobs, ...playbackJobs]);
});
