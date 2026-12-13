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
