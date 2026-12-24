import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createLocalAlbumOwnerService } from '../../src/collection/local-album-browser/owner-port.js';
import { createLocalArtistSearchService } from '../../src/collection/local-artist-search.js';
import { readLibraryOperationLine } from '../../src/shared/library-operation-log.js';
import { seedMobileSqlWaveLibrary } from '../helpers/mobile-sql-owned-wave-library.js';

test('首次艺人索引沿原目录摘要读取成员，不能逐页重复整库SQL', { timeout: 30_000 }, async t => {
  const temporary = process.env.TMPDIR;
  assert.ok(typeof temporary === 'string' && isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  const directory = await mkdtemp(path.join(temporary, 'mousa41-artist-real-owner-'));
  const repository = createCollectionRepository({ filePath: path.join(directory, 'catalog.sqlite') });
  const datasetId = randomUUID();
  const seeded = await seedMobileSqlWaveLibrary(repository, datasetId, path.join(directory, '合成来源'), false,
    ['合成专辑/1.wav', '另一专辑/2.wav']);
  const localAlbums = createLocalAlbumOwnerService({ repository, assertCurrent() {},
    readRootViews: async () => [{ root: repository.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  const service = createLocalArtistSearchService({ collection: repository, localAlbums, directory: null, assertCurrent() {} });
  const records: NonNullable<ReturnType<typeof readLibraryOperationLine>>[] = [];
  const original = console.info;
  console.info = (...values: unknown[]) => {
    if (values.length === 1 && typeof values[0] === 'string') {
      const record = readLibraryOperationLine(values[0]); if (record) records.push(record);
    }
  };
  t.after(async () => { console.info = original; await service.close(); localAlbums.close(); repository.close(); await rm(directory, { recursive: true, force: true }); });
  const page = await service.queryArtists({ query: '合成艺人', offset: 0, limit: 20 });
  assert.equal(page.total, 1); assert.equal(page.items[0]!.trackCount, 2);
  assert.equal((await service.search({ query: 'hechengyiren', offset: 0, limit: 20 })).tracks.total, 2);
  const reads = records.filter(row => row.action === 'albums.mobile-members');
  assert.ok(reads.some(row => row.code === 'DIRECTORY_FAST'));
  assert.equal(reads.filter(row => row.code === 'FULL_FALLBACK').length, 0, '未预热目录摘要会让每一页重复整库物化');
});

test('同名不同发行留在各自目录，桌面详情、移动成员和艺人索引共享归类结果且不改原始事实', { timeout: 30_000 }, async t => {
  const temporary = process.env.TMPDIR!;
  assert.ok(isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  const directory = await mkdtemp(path.join(temporary, 'mousa-release-owner-'));
  const repository = createCollectionRepository({ filePath: path.join(directory, 'catalog.sqlite') });
  const files = ['首发版', '重制版'].flatMap(v => [1,2,3,4].map(i => '艺人/现场专辑 ' + v + '/' + i + '.wav'));
  const seeded = await seedMobileSqlWaveLibrary(repository, randomUUID(), path.join(directory, '合成来源'), false, files);
  const localAlbums = createLocalAlbumOwnerService({ repository, assertCurrent() {},
    readRootViews: async () => [{ root: repository.localCatalog.root(seeded.rootId), label: '合成来源', availability: 'ONLINE' }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  const service = createLocalArtistSearchService({ collection: repository, localAlbums, directory:null, assertCurrent() {} });
  t.after(async () => { await service.close(); localAlbums.close(); repository.close(); await rm(directory, { recursive:true, force:true }); });
  seeded.trackIds.forEach((trackId,i) => repository.localCatalog.observeMetadata({ commandId:randomUUID(), trackId, source:'synthetic',
    parserVersion:'test-1', fields:{title:'歌名',artist:i%4===3?'误标姓名':'发行艺人',albumArtist:'发行艺人',
      album:i%4===3?'标签误写':'现场专辑',track:String(i%4+1),disc:'1'} }));
  const before = seeded.trackIds.map(id => repository.localCatalog.trackDetail(id));
  const page = await localAlbums.queryAlbums({ rootId: seeded.rootId, query:'', filter:'all', offset:0, limit:20 });
  assert.equal(page.total,2);
  assert.equal(new Set(page.items.map(a=>a.id)).size,2);
  for (const album of page.items) {
    assert.equal(album.title,'现场专辑'); assert.equal(album.trackCount,4);
    const detail = await localAlbums.queryAlbumTracks({ rootId:seeded.rootId,albumKey:album.id,offset:0,limit:20 });
    const changed = detail.items.find(i=>i.trackNumber===4)!;
    assert.equal(changed.facts.metadata.raw.album,'标签误写');
    assert.equal(changed.displayMetadata?.album,'现场专辑');
    assert.equal(changed.displayMetadata?.artist,'误标姓名');
    assert.equal(changed.displayMetadata?.albumArtist,'发行艺人');
    const mobile = localAlbums.privateMobile.current({kind:'members',rootId:seeded.rootId,albumKey:album.id,
      offset:0,limit:20,query:'',trackId:null,editionId:null,groupHash:null});
    assert.equal(mobile.total,4);
    for (const item of mobile.items) {
      const trackId = item.member!.fact.summary.track.id;
      const identity = localAlbums.privateMobile.memberIdentity!({trackId, groupHash:item.groupHash, editionId:null});
      assert.deepEqual(identity?.items.map(i => i.albumKey), [album.id], '播放来源也须确认修正后的发行身份');
    }
    assert.deepEqual(mobile.items.map(i=>i.member?.fact.summary.track.id).sort(),detail.items.map(i=>i.facts.track.id).sort());
  }
  const artist = await service.queryArtists({ query:'发行艺人',offset:0,limit:10 });
  assert.equal(artist.items[0]?.albumCount,2); assert.equal(artist.items[0]?.trackCount,8);
  assert.deepEqual(seeded.trackIds.map(id => repository.localCatalog.trackDetail(id)),before);
});

test('单专辑定向入库后，privateArtistSearchChanges 走同目录增量更新而非全库重建，且搜索结果完整', { timeout: 30_000 }, async t => {
  const temporary = process.env.TMPDIR!;
  assert.ok(isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  const directory = await mkdtemp(path.join(temporary, 'mousa-artist-incremental-ingest-'));
  const repository = createCollectionRepository({ filePath: path.join(directory, 'catalog.sqlite') });
  const datasetId = randomUUID();
  const seeded = await seedMobileSqlWaveLibrary(repository, datasetId, path.join(directory, '华语'), false,
    ['张信哲/1997-挚爱[WAV]/01.wav', '张信哲/1997-挚爱[WAV]/02.wav']);
  const localAlbums = createLocalAlbumOwnerService({ repository, assertCurrent() {},
    readRootViews: async () => [{ root: repository.localCatalog.root(seeded.rootId), label: '华语', availability: 'ONLINE' }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  const service = createLocalArtistSearchService({ collection: repository, localAlbums, directory: path.join(directory, 'artist-search'), assertCurrent() {} });
  t.after(async () => { await service.close(); localAlbums.close(); repository.close(); await rm(directory, { recursive: true, force: true }); });
  // 首次建库
  const initialArtists = await service.queryArtists({ query: '', offset: 0, limit: 20 });
  assert.equal(initialArtists.total, 1);
  const beforeWater = repository.localCatalog.privateArtistSearchChanges(Number.MAX_SAFE_INTEGER).highWater;
  // 通过单专辑定向扫描新增一张专辑（2 首）
  const newAlbumDir = path.join(directory, '华语', '王菲', '2026-是名王菲[FLAC]');
  const { mkdir, writeFile: writeFsFile, lstat: lstatFs } = await import('node:fs/promises');
  await mkdir(newAlbumDir, { recursive: true });
  const newFiles = ['王菲/2026-是名王菲[FLAC]/01 尘埃.wav', '王菲/2026-是名王菲[FLAC]/02 嗯.wav'];
  const items = [];
  for (const [idx, rel] of newFiles.entries()) {
    const abs = path.join(directory, '华语', rel);
    await writeFsFile(abs, Buffer.from(`RIFF-sample-${idx}`));
    const st = await lstatFs(abs, { bigint: true });
    items.push({
      relative: rel, signature: [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'),
      parserVersion: 'rust-media-worker-v1', outcome: 'accepted' as const, reused: false,
      fields: { title: idx === 0 ? '尘埃' : '嗯', artist: '王菲', albumArtist: '王菲', album: '是名王菲', year: '2026', track: String(idx + 1), disc: '1' },
      failureCode: null,
      readFacts: { technical: { container: 'WAVE' as const, codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 180, evidence: 'bounded-parser-reported' as const }, coverEvidence: [], readEvidence: { bytesRead: Number(st.size), readCalls: 1, maxReadBytes: Number(st.size), allocationBytes: 0, elapsedMs: 1, wholeAudioHash: false as const, wholeAudioDecode: false as const } },
    });
  }
  const root = repository.localCatalog.root(seeded.rootId);
  const started = repository.localScan.start({ commandId: randomUUID(), datasetId, libraryRootId: root.id, expectedRootRevision: root.revision, parserVersion: 'rust-media-worker-v1' }).job;
  const running = repository.localScan.resume({ commandId: randomUUID(), jobId: started.jobId, expectedRevision: started.jobRevision });
  const batchId = randomUUID();
  repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: running.jobId, batch: { batchId, jobId: running.jobId, expectedJobRevision: running.jobRevision, checkpointBefore: null, items, frontier: [], completed: true } });
  repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: running.jobId, batchId, expectedRevision: running.jobRevision });
  // 验证增量变更检测不回退全库重建，且精确覆盖新专辑全部 2 首歌
  const delta = repository.localCatalog.privateArtistSearchChanges(beforeWater);
  assert.equal(delta.rebuild, false);
  assert.equal(delta.trackIds.length, 2);
  // 验证增量更新后的搜索结果包含新专辑且旧专辑无损
  const search = await service.search({ query: '是名王菲', offset: 0, limit: 20 });
  assert.equal(search.albums.total, 1);
  assert.equal(search.tracks.total, 2);
  const allArtists = await service.queryArtists({ query: '', offset: 0, limit: 20 });
  assert.equal(allArtists.total, 2);
});
