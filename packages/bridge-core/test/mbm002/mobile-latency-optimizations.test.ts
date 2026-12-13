import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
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
import { createLocalArtistSearchService } from '../../src/collection/local-artist-search.js';
import { createActualMobileNeteasePorts } from '../../src/netease/mobile-actual-ports.js';
import { createMobileNeteaseArtwork } from '../../src/netease/mobile-artwork.js';
import { NeteaseClient } from '../../src/netease/client.js';
import { createMobileContentRuntime } from '../../src/mobile/content-runtime.js';
import type { DatasetOwnerEndpoint } from '../../src/collection/dataset-owner-protocol.js';
import { captureMobileContentRequest } from '../../src/mobile/content-protocol.js';
import { projectMobileReadResponse } from '../../src/netease/mobile-read-response.js';
import { NeteaseRequestScheduler } from '../../src/netease/request-scheduler.js';
import { authorizeSourceDirectory, readonlySourceCatalogFileAvailable, readonlySourceCatalogFileAvailableAsync } from '../../src/recording/source-files.js';
import { seedMobileSqlWaveLibrary } from '../helpers/mobile-sql-owned-wave-library.js';
import { MOBILE_OPERATION_TABLE } from '@music-bridge/contracts';
import type { NeteaseMobileReadPort, NeteaseMobileReadRequest } from '../../src/netease/types.js';
import { mobileTrackId } from '../../src/mobile/local-album-identity.js';
import { MobileServiceError } from '../../src/mobile/types.js';

function tmpBase(): string {
  const dir = process.env.TMPDIR;
  assert.ok(dir && path.isAbsolute(dir));
  if (process.platform === 'darwin') assert.ok(isFixturePath(path.resolve(dir), '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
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

  // 有已验证的本地副本时，不应触发完整艺人索引的冷建。原首末核验都必须执行。
  let probes = 0, hit = true, changedAtEnd = false;
  const hot = createMobileLocalAlbumProjection({ collection: repository, datasetId, ownerEpoch, assertCurrent,
    localAlbums: { ...wrapped, privateMobile: { ...wrapped.privateMobile,
      structure: async req => {
        probes++;
        const page = service.privateMobile.current(req);
        return { ...page, items: page.items.map(row => ({ ...row, album: { ...row.album, artworkState: row.album.artworkState }, structureRevision: row.album.revision,
          online: true, sourceHasArtwork: true, artworkSourceRevision: changedAtEnd && probes % 2 === 0 ? 'f'.repeat(64) : row.artworkSourceRevision })) };
      },
      cachedArtwork: row => {
        assert.equal(row.album.id, target.album.id);
        return hit ? { status: 'ready' as const, image: { original: { mime: 'image/jpeg' as const, width: 1, height: 1, bytes: jpeg.length, sha256: jpegSha },
          display: { mime: 'image/jpeg' as const, width: 1, height: 1, bytes: jpeg.length, sha256: jpegSha, dataUrl } } } : null;
      },
    } } });
  const input = { serverId: 's1', artworkId: albumDto.artworkId };
  const cached = await hot.artwork(input);
  assert.deepEqual(cached, art);
  assert.equal(probes, 2);
  assert.equal(indexReadCalls, 2);
  changedAtEnd = true;
  await assert.rejects(hot.artwork(input), { code: 'SOURCE_CHANGED' });
  changedAtEnd = false; hit = false;
  assert.deepEqual(await hot.artwork(input), art);
  assert.equal(indexReadCalls, 4, '未命中时必须回到完整的原索引读取');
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

test('mobile-actual-ports 每日推荐并发拉取 song-detail 与 streams，且榜单详情并发为 5', async t => {
  let detailStarted!: () => void, releaseDetail!: () => void;
  const detailBegan = new Promise<void>(resolve => { detailStarted = resolve; });
  const detailHeld = new Promise<void>(resolve => { releaseDetail = resolve; });
  let streamsCalled = 0, activePlaylistDetails = 0, peakChartDetails = 0;
  const chartRelease: Array<() => void> = [];
  const song = (id: string) => ({ id, name: `合成曲${id}`, ar: [{ id: '17', name: '合成艺人' }], al: { id: '5', name: '合成专辑' }, dt: 120_000, alia: [] });
  const client: NeteaseMobileReadPort = {
    configured: true,
    async mobileAccount() { return { accountId: '700', providerEpoch: 'epoch-1' }; },
    onMobileAccountInvalidated: () => () => {},
    async awaitMobileQuiet() {},
    async mobileRead(req: NeteaseMobileReadRequest) {
      if (req.operation === 'daily') {
        return { providerEpoch: 'epoch-1', response: projectMobileReadResponse({ body: { code: 200, data: { dailySongs: [{ id: '11' }, { id: '12' }] } } }, 'daily') };
      }
      if (req.operation === 'song-detail') {
        detailStarted();
        await detailHeld;
        return { providerEpoch: 'epoch-1', response: projectMobileReadResponse({ body: { code: 200, songs: req.ids.map(song) } }, 'song-detail') };
      }
      if (req.operation === 'streams') {
        streamsCalled++;
        return { providerEpoch: 'epoch-1', response: projectMobileReadResponse({ body: { code: 200, data: req.ids.map(id => ({
          id, code: 200, freeTrialInfo: null, md5: 'a'.repeat(32), size: 123456, expi: 300,
          url: `https://synthetic-audio.invalid/${id}.flac`, level: 'hires', type: 'flac', br: 1_000_000,
        })) } }, 'streams') };
      }
      if (req.operation === 'charts') {
        const list = Array.from({ length: 10 }, (_, idx) => ({ id: String(100 + idx) }));
        return { providerEpoch: 'epoch-1', response: projectMobileReadResponse({ body: { code: 200, list } }, 'charts') };
      }
      if (req.operation === 'playlist-detail') {
        activePlaylistDetails++;
        peakChartDetails = Math.max(peakChartDetails, activePlaylistDetails);
        await new Promise<void>(resolve => { chartRelease.push(resolve); setTimeout(resolve, 10); });
        activePlaylistDetails--;
        return { providerEpoch: 'epoch-1', response: projectMobileReadResponse({ body: { code: 200, playlist: {
          id: req.id, name: `合成榜单${req.id}`, trackCount: 1, trackIds: [{ id: '11' }],
        } } }, 'playlist-detail') };
      }
      throw new Error(`unexpected op ${req.operation}`);
    },
  };
  const actual = createActualMobileNeteasePorts({
    client, serverId: 's1', datasetId: 'd1', ownerEpoch: 'o1',
    identityKey32: new Uint8Array(32).fill(9), now: () => 1_700_000_000_000,
    async assertCurrent() {},
  });
  t.after(async () => { releaseDetail(); for (const fn of chartRelease) fn(); await actual.close(); });
  const account = await actual.account.current(new AbortController().signal);
  assert.ok(account);
  const scope = { serverId: 's1', datasetId: 'd1', ownerEpoch: 'o1', deviceId: 'dev1', deviceEpoch: 1, accessGeneration: 1, ...account };

  const dailyPromise = actual.provider.read({
    operation: 'getNeteaseDailyRecommendations', scope,
    request: captureMobileContentRequest('getNeteaseDailyRecommendations', { path: MOBILE_OPERATION_TABLE.getNeteaseDailyRecommendations.path, pathParameters: {}, query: {}, body: null }),
    offset: 0, limit: 100, expectedRevision: null, signal: new AbortController().signal,
  });
  await detailBegan;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(streamsCalled, 1, 'song-detail 未返回前 streams 必须已并行启动');
  releaseDetail();
  const daily = await dailyPromise;
  assert.equal((daily.body as { items: MobileTrack[] }).items.length, 2);

  const charts = await actual.provider.read({
    operation: 'listNeteaseCharts', scope,
    request: captureMobileContentRequest('listNeteaseCharts', { path: MOBILE_OPERATION_TABLE.listNeteaseCharts.path, pathParameters: {}, query: { limit: 10 }, body: null }),
    offset: 0, limit: 10, expectedRevision: null, signal: new AbortController().signal,
  });
  assert.equal((charts.body as { items: unknown[] }).items.length, 10);
  assert.equal(peakChartDetails, 5, 'listNeteaseCharts 应以并发 5 批量获取榜单详情');
});

test('selected(tracks) 以有界并发执行异步文件可用性校验并保持顺序与变更围栏', async t => {
  const directory = await mkdtemp(path.join(tmpBase(), 'selected-concurrent-avail-'));
  const dbFile = path.join(directory, 'catalog.sqlite');
  const repository = createCollectionRepository({ filePath: dbFile });
  const datasetId = randomUUID(), ownerEpoch = randomUUID();
  const seeded = await seedMobileSqlWaveLibrary(repository, datasetId, path.join(directory, 'source'), false,
    Array.from({ length: 16 }, (_, i) => `合集${String(i).padStart(2, '0')}/01.wav`));
  let current = true;
  const assertCurrent = () => { if (!current) throw new MobileServiceError(409, 'SOURCE_CHANGED'); };
  const service = createLocalAlbumOwnerService({
    repository, datasetId, assertCurrent,
    readRootViews: async () => [{ root: repository.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' as const }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  t.after(async () => { service.close(); repository.close(); await rm(directory, { recursive: true, force: true }); });
  await service.privateMobile.refresh();
  const groups = service.privateMobile.current({ kind: 'groups', offset: 0, limit: 100, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null });
  const trackIds = groups.items.map(row => mobileTrackId(datasetId, row.album.representativeTrackId!, row.groupHash)).reverse();
  const revision = service.privateMobile.revision();

  let activeChecks = 0, peakChecks = 0;
  const projection = createMobileLocalAlbumProjection({
    collection: repository, localAlbums: service, datasetId, ownerEpoch, assertCurrent,
    playbackAvailable: () => true,
    async playbackAvailableAsync() {
      activeChecks++;
      peakChecks = Math.max(peakChecks, activeChecks);
      await new Promise<void>(resolve => setTimeout(resolve, 8));
      activeChecks--;
      return true;
    },
  });

  const result = await projection.selected({ kind: 'tracks', ids: trackIds, sourceRevision: revision, serverId: 's1', catalogPlaybackEnabled: true });
  assert.deepEqual(result.items.map(item => item.id), trackIds, '并发校验后必须严格保持输入顺序');
  assert.ok(result.items.every(item => 'availability' in item && item.availability === 'available'));
  assert.ok(peakChecks >= 4 && peakChecks <= 16, `并发可用性检查峰值应在 4..16 之间，实际为 ${peakChecks}`);
  assert.equal(activeChecks, 0);

  // 并发检查期间如发生状态失效，必须拒绝且不泄漏挂起计数。
  let tripped = false;
  const failingProjection = createMobileLocalAlbumProjection({
    collection: repository, localAlbums: service, datasetId, ownerEpoch, assertCurrent,
    playbackAvailable: () => true,
    async playbackAvailableAsync() {
      activeChecks++;
      await new Promise<void>(resolve => setTimeout(resolve, 5));
      if (!tripped) { tripped = true; current = false; }
      activeChecks--;
      return true;
    },
  });
  await assert.rejects(
    failingProjection.selected({ kind: 'tracks', ids: trackIds, sourceRevision: revision, serverId: 's1', catalogPlaybackEnabled: true }),
    error => error instanceof MobileServiceError && error.code === 'SOURCE_CHANGED',
  );
  assert.equal(activeChecks, 0, '失败路径必须等待全部在途异步文件校验收口');
});

test('local-artist-search 单次窗口计数正确处理越界 offset，且版本化查询缓存隔离修改并在换代后失效', async t => {
  const directory = await mkdtemp(path.join(tmpBase(), 'artist-search-window-cache-'));
  const repository = createCollectionRepository({ filePath: path.join(directory, 'catalog.sqlite') });
  const datasetId = randomUUID();
  const seeded = await seedMobileSqlWaveLibrary(repository, datasetId, path.join(directory, 'source'), false,
    ['甲/01.wav', '乙/02.wav', '丙/03.wav']);
  const service = createLocalAlbumOwnerService({
    repository, datasetId, assertCurrent() {},
    readRootViews: async () => [{ root: repository.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' as const }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  const search = createLocalArtistSearchService({ directory: path.join(directory, 'search'), collection: repository, localAlbums: service, assertCurrent() {} });
  t.after(async () => { await search.close(); service.close(); repository.close(); await rm(directory, { recursive: true, force: true }); });
  await search.refresh();

  const first = await search.search({ query: '', offset: 0, limit: 2 });
  assert.equal(first.tracks.total, 3);
  assert.equal(first.tracks.items.length, 2);
  assert.equal(first.tracks.hasMore, true);

  // 越界 offset 时 rows 为空，回退计数仍须返回真实 total=3。
  const pastEnd = await search.search({ query: '', offset: 10, limit: 2 });
  assert.equal(pastEnd.tracks.total, 3);
  assert.equal(pastEnd.tracks.items.length, 0);
  assert.equal(pastEnd.tracks.hasMore, false);

  // 返回对象为独立克隆，外部修改不得污染同修订缓存。
  const mutatedTitle = first.tracks.items[0]!.metadata.title;
  first.tracks.items[0]!.metadata.title = '被调用方篡改的标题';
  const second = await search.search({ query: '', offset: 0, limit: 2 });
  assert.equal(second.tracks.items[0]!.metadata.title, mutatedTitle);

  // 变更原库元数据触发修订变化后，缓存立即失效并返回最新标题。
  repository.localCatalog.observeMetadata({
    commandId: randomUUID(), trackId: seeded.trackIds[0]!, source: 'synthetic', parserVersion: 'cache-invalidation-v1',
    fields: { title: '修订更新后的真实标题' },
  });
  await service.privateMobile.refresh();
  const updated = await search.search({ query: '修订更新后的真实标题', offset: 0, limit: 10 });
  assert.equal(updated.tracks.total, 1);
  assert.equal(updated.tracks.items[0]!.metadata.title, '修订更新后的真实标题');
});

test('createMobileNeteaseArtwork 生产缓存：复用已签 URL、合并在途下载、排队不丢图且换代即清空', async t => {
  const scope = {
    serverId: 's1', datasetId: 'd1', ownerEpoch: 'o1', deviceId: 'dev1', deviceEpoch: 1,
    accessGeneration: 1, accountDomain: 'nc:700', providerEpoch: 'ne:1',
  };
  const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 4, 0xff, 0xd9]);
  let now = 1_700_000_000_000, fetches = 0, resolves = 0, activeFetches = 0, peakFetches = 0;
  const service = createMobileNeteaseArtwork({
    key: new Uint8Array(32).fill(5), serverId: 's1', datasetId: 'd1', ownerEpoch: 'o1', namespace: 'ns1',
    cache: { maxEntries: 64, maxBytes: 4 * 1024 * 1024, ttlMs: 60_000, maxConcurrent: 4, maxQueue: 32, now: () => now },
    fetch: async () => {
      fetches++; activeFetches++; peakFetches = Math.max(peakFetches, activeFetches);
      await new Promise<void>(resolve => setTimeout(resolve, 10));
      activeFetches--;
      return new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(jpeg.length) } });
    },
  });
  t.after(() => service.close());

  const id1 = service.bind(scope, 'p', '101', 'https://p1.music.126.net/cover-101.jpg')!;
  const resolveUrl = async () => { resolves++; return 'https://p1.music.126.net/cover-101.jpg'; };
  // 8 个并发请求同一张封面合并为 1 次 CDN 下载，且直接复用 bind 阶段已验 URL（0 次 API 解析）。
  const coalesced = await Promise.all(Array.from({ length: 8 }, () => service.read(scope, id1, new AbortController().signal, resolveUrl)));
  assert.equal(fetches, 1);
  assert.equal(resolves, 0);
  assert.ok(coalesced.every(item => item.revision === coalesced[0]!.revision));
  // beforeSend 的 assert 命中缓存，不产生第二次 CDN 下载或 API 调用。
  const rev = await service.assert(scope, id1, new AbortController().signal, resolveUrl);
  assert.equal(rev, coalesced[0]!.revision);
  assert.equal(fetches, 1);
  assert.equal(resolves, 0);

  // 12 张不同封面超出 4 并发时排队等待而非直接 503 BUSY。
  const distinctIds = Array.from({ length: 12 }, (_, idx) => service.bind(scope, 'p', String(200 + idx), `https://p1.music.126.net/cover-${idx}.jpg`)!);
  const batch = await Promise.all(distinctIds.map((id, idx) => service.read(scope, id, new AbortController().signal, async () => `https://p1.music.126.net/cover-${idx}.jpg`)));
  assert.equal(batch.length, 12);
  assert.equal(peakFetches, 4);
  assert.equal(fetches, 13);

  // TTL 过期后重新拉取。
  now += 61_000;
  await service.read(scope, id1, new AbortController().signal, resolveUrl);
  assert.equal(fetches, 14);

  // invalidate 立即清空缓存并拒绝旧代际 artworkId。
  service.invalidate();
  await assert.rejects(service.read(scope, id1, new AbortController().signal, resolveUrl), error => error instanceof MobileServiceError && error.status === 409);
});

test('NeteaseClient mobileReadCache 合并并发与短时缓存只读目录，不缓存播放流并在换代后清空', async () => {
  let now = 1_700_000_000_000, playlistCalls = 0, streamCalls = 0;
  const api = {
    async song_detail() { return { body: { code: 200, songs: [] } }; },
    async song_url_v1() { streamCalls++; return { body: { code: 200, data: [{ id: '1', code: 200, url: 'https://m7.music.126.net/1.flac', md5: 'a'.repeat(32), size: 1000, expi: 300 }] } }; },
    async playlist_detail() {
      playlistCalls++;
      await new Promise<void>(resolve => setTimeout(resolve, 10));
      return { body: { code: 200, playlist: { id: '9', name: '合成歌单', trackCount: 0, trackIds: [] } } };
    },
    async login_qr_key() { return { body: { code: 200 } }; },
    async login_qr_create() { return { body: { code: 200 } }; },
    async login_qr_check() { return { body: { code: 200 } }; },
    async login_status() { return { body: { code: 200 } }; },
    async logout() { return { body: { code: 200 } }; },
  };
  const client = new NeteaseClient('cookie-1', api, async () => {}, { now: () => now, mobileReadCache: true });

  // 并发两次相同的 playlist-detail 合并为 1 次上游调用，随后再次读取直接命中缓存。
  const [a, b] = await Promise.all([
    client.mobileRead({ operation: 'playlist-detail', id: '9' }),
    client.mobileRead({ operation: 'playlist-detail', id: '9' }),
  ]);
  assert.equal(playlistCalls, 1);
  assert.deepEqual(a, b);
  await client.mobileRead({ operation: 'playlist-detail', id: '9' });
  assert.equal(playlistCalls, 1);

  // stream（播放直链）永不缓存。
  await client.mobileRead({ operation: 'stream', id: '1', quality: 'hires' });
  await client.mobileRead({ operation: 'stream', id: '1', quality: 'hires' });
  assert.equal(streamCalls, 2);

  // 切换凭据后立即清空缓存。
  client.setCredential('cookie-2');
  await client.mobileRead({ operation: 'playlist-detail', id: '9' });
  assert.equal(playlistCalls, 2);
});

test('createMobileContentRuntime 相同 scope 重复请求跳过冗余 Owner updateScope，变更或换代后重新同步', async t => {
  const datasetId = randomUUID(), epoch = randomUUID(), serverId = 'scope.dedup.synthetic';
  let ownerUpdates = 0;
  const owner: DatasetOwnerEndpoint = {
    async prepare() { return { datasetId, epoch }; },
    async mobileMain(input) {
      assert.equal(input.kind, 'content');
      if (input.request.action === 'initialize') return { kind: 'content-initialized', datasetId, ownerEpoch: epoch, serverId };
      if (input.request.action === 'invalidateScope') return { kind: 'content-scope-invalidated', datasetId, ownerEpoch: epoch, scopeKind: input.request.kind };
      if (input.request.action === 'updateScope') {
        ownerUpdates++;
        return { kind: 'content-scope-updated', datasetId, ownerEpoch: epoch, scope: input.request.scope };
      }
      throw new Error('unexpected owner action');
    },
    async dispatch() { throw new Error('unexpected'); }, async commitBoot() {}, async close() {},
  };
  const client: NeteaseMobileReadPort = {
    configured: false, async mobileAccount() { throw new Error("未配置的账号不应被读取"); },
    async mobileRead() { throw new Error('unexpected'); }, onMobileAccountInvalidated: () => () => {}, async awaitMobileQuiet() {},
  };
  const runtime = createMobileContentRuntime({ owner, netease: client, assertCurrent() {} });
  t.after(() => runtime.close());
  await runtime.request({ type: 'mobile-content-core-request', id: randomUUID(), action: 'initialize', serverId, datasetId, key: new Uint8Array(32).fill(4) }, new AbortController().signal);
  const principal = { serverId, datasetId, deviceId: 'dev.same', deviceEpoch: 1, accessGeneration: 1 };
  await runtime.request({ type: 'mobile-content-core-request', id: randomUUID(), action: 'scope', principal }, new AbortController().signal);
  await runtime.request({ type: 'mobile-content-core-request', id: randomUUID(), action: 'scope', principal }, new AbortController().signal);
  await runtime.request({ type: 'mobile-content-core-request', id: randomUUID(), action: 'scope', principal }, new AbortController().signal);
  assert.equal(ownerUpdates, 1, '同一设备未变化的 scope 不应重复触发 Owner updateScope IPC');
  await runtime.request({ type: 'mobile-content-core-request', id: randomUUID(), action: 'scope', principal: { ...principal, accessGeneration: 2 } }, new AbortController().signal);
  assert.equal(ownerUpdates, 2, 'accessGeneration 递增后必须立即同步 Owner scope');
});
