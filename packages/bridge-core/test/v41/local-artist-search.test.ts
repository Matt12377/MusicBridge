import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldForeground } from 'node:timers/promises';
import type { ArtistQuery, LocalAlbumSummary, LocalLibraryTrackSummary, LocalMetadata, LocalPlayRequest } from '@music-bridge/contracts';
import { createLocalArtistSearchService, localArtistId, LocalArtistSearchError, type LocalArtistSearchService } from '../../src/collection/local-artist-search.js';
import { albumCreditInput, albumCreditKey, artistDigest } from '../../src/collection/album-artist-credits.js';
import { GovernanceOverlayProjector } from '../../src/governance/overlay-projector.js';
import { LibraryGovernanceStore } from '../../src/governance/store.js';
import { materializeLocalSearchQueue } from '../../src/collection/mb-queue-materializer.js';
import { LocalAlbumReadError } from '../../src/collection/local-album-browser/grouping.js';
import type { CollectionRepository } from '../../src/collection/repository.js';
import type { LocalAlbumOwnerService } from '../../src/collection/local-album-browser/owner-port.js';
import type { LocalAlbumSqlMobileQuery, LocalAlbumSqlMobileRow } from '../../src/collection/local-album-browser/sql-types.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function temporaryDirectory(): string {
  const root = process.env.TMPDIR ?? path.join(process.env.DEV_BUILD_ROOT ?? '/Volumes/LifeWeave/Developer/CommandLine', 'tmp');
  assert.ok(isFixturePath(path.resolve(root), '/Volumes/LifeWeave/Developer/CommandLine/'));
  mkdirSync(root, { recursive: true }); return mkdtempSync(path.join(root, 'mousa41-artist-index-'));
}
function fixture(directory: string | null = null) {
  let revision = 'revision-1', highWater = 1, changed: string[] = [], scans = 0;
  const metadata = new Map<number, LocalMetadata>([
    [1, { title: '七里香', album: '七里香', artist: '周杰伦', artists: ['周杰伦'], albumArtist: '周杰伦', albumArtists: ['周杰伦'] }],
    [2, { title: '合唱曲', album: '合辑', artist: '周杰伦', artists: ['周杰伦', '王菲'], albumArtist: 'Various Artists', albumArtists: ['Various Artists'] }],
    [3, { title: 'Back in Black', album: '摇滚现场', artist: 'AC/DC', artists: ['AC/DC'], albumArtist: 'AC/DC', albumArtists: ['AC/DC'] }],
    [4, { title: 'September', album: '现场', artist: 'Earth, Wind & Fire', artists: ['Earth, Wind & Fire'], albumArtists: [] }],
  ]);
  const facts = (n: number): LocalLibraryTrackSummary => ({
    track: { id: id(n), assetId: id(100 + n), selectionRevision: '1', segment: null },
    asset: { id: id(100 + n), libraryRootId: id(1000), sourceRootId: id(1001), rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: null, timebaseHz: null },
    metadata: structuredClone(metadata.get(n)!), versionTokens: [],
  });
  const album = (n: number): LocalAlbumSummary => ({ id: `album-${n}`, kind: 'source-directory', rootId: id(1000), editionId: null,
    title: metadata.get(n)!.album!, artists: [metadata.get(n)!.artist!], year: null, versionLabel: null, trackCount: 1,
    representativeTrackId: id(n), revision: `album-${n}-${revision}`, artworkAvailable: false, artworkState: 'missing', statuses: ['missing-artwork'] });
  const rows = (): LocalAlbumSqlMobileRow[] => [...metadata.keys()].map(n => ({ album: album(n), groupHash: hash(n), artworkSourceRevision: hash(['art', n]),
    member: { fact: { relative: `album-${n}/track.flac`, summary: facts(n), rawMetadata: structuredClone(metadata.get(n)!), hasArtwork: false, artworkRevision: null },
      sequence: 1, disc: null, trackNumber: null, editionLink: null, statuses: [] } }));
  const current = (query: LocalAlbumSqlMobileQuery) => {
    if (query.kind === 'members' && query.trackId === null) scans++;
    const selected = rows().filter(row => (!query.rootId || row.album.rootId === query.rootId) && (!query.albumKey || row.album.id === query.albumKey)
      && (!query.trackId || row.member!.fact.summary.track.id === query.trackId));
    const items = selected.slice(query.offset, query.offset + query.limit).map(row => query.kind === 'groups' ? { ...row, member: null } : row);
    return { revision, total: selected.length, items };
  };
  const collection = { localCatalog: { privateArtistSearchChanges: (after: number) => ({ highWater, rebuild: after === 0, trackIds: after < highWater ? changed : [] }) } } as unknown as CollectionRepository;
  const localAlbums = { privateMobile: { refresh: async () => {}, revision: () => revision, current } } as unknown as LocalAlbumOwnerService;
  const options = { directory, collection, localAlbums, assertCurrent() {} };
  return { options, service: createLocalArtistSearchService(options), reopen: () => createLocalArtistSearchService(options), facts,
    scans: () => scans, refreshGroups() { revision += '-artwork'; },
    change(n: number, fields: LocalMetadata) { metadata.set(n, fields); highWater++; revision = `revision-${highWater}`; changed = [id(n)]; } };
}

test('首次写入、仅摘要刷新和曲目增量均以可见成员校准计数、代表轨和歌词上限', async t => {
  const f = fixture();
  const port = f.options.localAlbums.privateMobile, original = port.current;
  port.current = query => {
    const page = original(query);
    return {
      ...page, items: page.items.map(row => row.album.id === 'album-1' ? {
        ...row, album: { ...row.album, trackCount: 3, representativeTrackId: id(301),
          lyricsStats: { missing: 1, unchecked: 2, online: true, checkedAt: null } },
      } : row),
    };
  };
  t.after(() => f.service.close());
  const verify = async () => {
    const search = await f.service.search({ query: '七里香', offset: 0, limit: 10 });
    const artist = await f.service.queryArtistAlbums({ artistId: localArtistId('周杰伦'), relation: 'albums', offset: 0, limit: 10 });
    for (const album of [search.albums.items[0]!, artist.items[0]!]) {
      assert.equal(album.trackCount, 1);
      assert.equal(album.representativeTrackId, id(1));
      assert.equal(album.lyricsStats!.missing + album.lyricsStats!.unchecked, 1);
    }
  };
  await verify();
  f.refreshGroups(); await verify();
  f.change(1, { ...f.facts(1).metadata, title: '七里香新版' }); await verify();
  assert.equal(f.scans(), 1);
  assert.deepEqual(await f.service.privateIngestState(), { ownerHighWater: 2, indexHighWater: 2, albumCountMismatches: 0 });
});

test('旧版派生索引在原水位修正摘要，保留搜索文档、成员与旧版四列写法', async t => {
  const dir = temporaryDirectory(), f = fixture(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const request = { query: '七里香', offset: 0, limit: 10 };
  const before = await f.service.search(request); await f.service.close();
  const file = path.join(dir, 'catalog.sqlite');
  const snapshot = (db: DatabaseSync) => ['documents', 'members', 'state'].map(name => db.prepare('SELECT rowid,* FROM ' + name + ' ORDER BY rowid').all());
  const db = new DatabaseSync(file);
  const saved = snapshot(db);
  try {
    if (db.prepare('PRAGMA table_xinfo(albums)').all().some(c => c.name === 'track_count')) db.exec('ALTER TABLE albums DROP COLUMN track_count');
    db.exec("UPDATE albums SET payload=json_set(payload,'$.trackCount',9) WHERE album_key='album-1'");
  } finally { db.close(); }
  const svc = f.reopen();
  try {
    assert.deepEqual(await svc.search(request), before);
    assert.equal(f.scans(), 1, '不得重新枚举原库');
  } finally { await svc.close(); }
  const verified = new DatabaseSync(file);
  try {
    assert.deepEqual(snapshot(verified), saved);
    verified.exec("INSERT INTO albums VALUES('empty','root','key','{\"trackCount\":0}')");
    assert.equal(verified.prepare('SELECT count(*) n FROM albums a WHERE a.track_count IS NOT (SELECT count(*) FROM members m WHERE m.album_id=a.id)').get()?.n, 0);
  } finally { verified.close(); }
});

test('本地艺人区分专辑归属与歌曲参与，保留结构化多人及含标点原名', async t => {
  const f = fixture(); t.after(() => f.service.close());
  const page = await f.service.queryArtists({ query: '', offset: 0, limit: 100 });
  assert.equal(page.items.length, 5);
  const jay = page.items.find(artist => artist.id === localArtistId('周杰伦'))!;
  assert.equal(jay.albumCount, 1); assert.equal(jay.trackCount, 2);
  const owner = await f.service.artist(localArtistId('Various Artists'));
  assert.equal(owner.albumCount, 1); assert.equal(owner.trackCount, 0);
  assert.equal((await f.service.queryArtistAlbums({ artistId: jay.id, relation: 'appearsOn', offset: 0, limit: 20 })).items[0]?.id, 'album-2');
  assert.equal((await f.service.queryArtistTracks({ artistId: localArtistId('王菲'), offset: 0, limit: 20 })).items[0]?.track.id, id(2));
  assert.ok(page.items.some(artist => artist.name === 'AC/DC'));
  assert.ok(page.items.some(artist => artist.name === 'Earth, Wind & Fire'));
  assert.equal(localArtistId('  AC/DC  '), localArtistId('ac/dc'));
});

test('艺术家墙只展示明确专辑署名或唯一推断的艺人，合唱曲保留原始署名、搜索和曲目', async t => {
  const f = fixture(); t.after(() => f.service.close());
  const joint = { title: '合唱版', album: '独立单曲', artist: '主唱甲、客席乙', artists: ['主唱甲、客席乙', '主唱甲/客席乙'] };
  f.change(1, { title: '独唱版', album: '首版', artist: '主唱甲', albumArtist: '主唱甲' });
  f.change(2, joint);
  const query = { query: '', offset: 0, limit: 100, primaryOnly: true };
  const first = await f.service.queryArtists({ ...query, limit: 2 });
  const last = await f.service.queryArtists({ ...query, offset: 2, limit: 2 });
  assert.equal(first.total, 3);
  assert.equal(first.hasMore, true);
  assert.equal(last.hasMore, false);
  assert.deepEqual([...first.items, ...last.items].map(x => x.name).sort(), ['主唱甲', 'AC/DC', 'Earth, Wind & Fire'].sort());
  const lookup = await f.service.queryArtists({ query: '客席乙', offset: 0, limit: 100 });
  assert.deepEqual(lookup.items.map(x => x.name).sort(), ['客席乙', '主唱甲/客席乙'].sort());
  const original = await f.service.queryArtistTracks({ artistId: localArtistId('客席乙'), offset: 0, limit: 20 });
  assert.equal(original.total, 1);
  assert.equal(original.items[0]?.track.id, id(2));
  // 联合发行明确给出两位专辑艺人后，两位都应能进入名录。撤销标签后不能沿用旧结果。
  f.change(2, { ...joint, albumArtists: ['主唱甲', '客席乙'] });
  const credited = await f.service.queryArtists(query);
  assert.equal(credited.total, 4);
  assert.ok(credited.items.some(x => x.name === '客席乙'));
  assert.ok(!credited.items.some(x => x.name === '主唱甲/客席乙'));
  f.change(2, joint);
  assert.equal((await f.service.queryArtists(query)).total, 3);
});

test('搜索在服务端匹配原文多词、全拼及首字母，并保留原albumKey映射', async t => {
  const f = fixture(); t.after(() => f.service.close());
  for (const query of ['周 七里', 'zhou jielun qili', 'zjl qlx']) {
    const result = await f.service.search({ query, offset: 0, limit: 1 });
    assert.equal(result.tracks.total, 1, query); assert.equal(result.tracks.items[0]?.track.id, id(1));
    assert.equal(result.tracks.items[0]?.rootId, id(1000)); assert.equal(result.tracks.items[0]?.albumKey, 'album-1');
  }
  assert.deepEqual(await f.service.trackMemberships(id(1)), [{ rootId: id(1000), albumKey: 'album-1' }]);
  assert.equal((await f.service.search({ query: 'AC/DC', offset: 0, limit: 10 })).tracks.total, 1);
});

test('艺人、专辑和歌曲的原文命中优先于全拼或首字母，分页前完成排序', async t => {
  for (const entry of [
    { label: '全拼', query: 'lin', phonetic: '蔡依林', original: 'Linkin Park' },
    { label: '首字母', query: 'cj', phonetic: '陈佳', original: 'CJ' },
  ]) await t.test(entry.label, async sub => {
    const f = fixture(); sub.after(() => f.service.close());
    for (const [n, title, album, artist] of [
      [1, 'A Song', 'A Live', entry.phonetic], [2, 'Z Song', 'Z Live', entry.original],
    ] as const) f.change(n, { title, album, artist, artists: [artist], albumArtist: artist, albumArtists: [artist] });
    const first = await f.service.search({ query: entry.query, offset: 0, limit: 1 });
    const second = await f.service.search({ query: entry.query, offset: 1, limit: 1 });
    assert.deepEqual({ artist: first.artists.items[0]?.name, album: first.albums.items[0]?.id, track: first.tracks.items[0]?.track.id },
      { artist: entry.original, album: 'album-2', track: id(2) });
    assert.deepEqual({ artist: second.artists.items[0]?.name, album: second.albums.items[0]?.id, track: second.tracks.items[0]?.track.id },
      { artist: entry.phonetic, album: 'album-1', track: id(1) });
    for (const result of [first, second]) {
      assert.deepEqual([result.artists.total, result.albums.total, result.tracks.total], [2, 2, 2]);
    }
    assert.equal((await f.service.queryArtists({ query: entry.query, offset: 0, limit: 1 })).items[0]?.name, entry.original);
    const empty = await f.service.search({ query: '', offset: 0, limit: 20 });
    const spaces = await f.service.search({ query: '   ', offset: 0, limit: 20 });
    assert.deepEqual(empty.tracks.items.map(item => item.track.id), [id(1), id(3), id(4), id(2)]);
    assert.deepEqual(spaces.artists.items, empty.artists.items);
    assert.deepEqual(spaces.albums.items, empty.albums.items);
    assert.deepEqual(spaces.tracks.items, empty.tracks.items);
  });
});

test('艺人原文完整姓名在分页前优先于复合名，保留独立人物、参与计数与多词召回', async t => {
  const f = fixture(); t.after(() => f.service.close());
  const exact = '周杰伦', compound = '周杰伦&洪荣宏';
  f.change(1, { title: '独唱曲', album: '本名专辑', artist: exact, artists: [exact], albumArtist: exact, albumArtists: [exact] });
  f.change(2, { title: '合唱曲', album: '合辑', artist: compound, artists: [compound], albumArtist: 'Various Artists', albumArtists: ['Various Artists'] });
  const first = await f.service.search({ query: exact, offset: 0, limit: 1 });
  const second = await f.service.search({ query: exact, offset: 1, limit: 1 });
  assert.deepEqual(first.artists.items.map(item => item.name), [exact], '原文完整姓名必须先于同样含原文的复合名，不能在 LIMIT 后才调整。');
  assert.deepEqual(second.artists.items.map(item => item.name), [compound]);
  assert.equal(first.artists.total, 2); assert.equal(first.artists.hasMore, true); assert.equal(second.artists.hasMore, false);
  assert.equal((await f.service.queryArtists({ query: exact, offset: 0, limit: 1 })).items[0]?.id, localArtistId(exact));
  assert.notEqual(first.artists.items[0]?.id, second.artists.items[0]?.id, '排序不合并原有独立人物身份。');
  assert.deepEqual(first.artists.items.map(({ albumCount, trackCount }) => [albumCount, trackCount]), [[1, 1]]);
  assert.deepEqual(second.artists.items.map(({ albumCount, trackCount }) => [albumCount, trackCount]), [[0, 1]], '仅参与的复合名仍可查到，不能为排序隐藏。');
  const separated = await f.service.queryArtists({ query: '周杰伦 洪荣宏', offset: 0, limit: 1 });
  assert.deepEqual(separated.items.map(item => item.name), [compound], '完整姓名只影响排序，分词仍可分别命中非连续原文。');
  const empty = await f.service.queryArtists({ query: '', offset: 0, limit: 100 });
  assert.deepEqual(empty.items.filter(item => [exact, compound].includes(item.name)).map(item => item.name), [compound, exact], '空查询保持原全拼字典序。');
});

test('艺人完整原文、全拼与首字母在同层分页前优先于合作名和前缀扩展名', async t => {
  for (const query of ['周杰伦', 'zhoujielun', 'zhou jie lun', 'zjl']) await t.test(query, async sub => {
    const f = fixture(); sub.after(() => f.service.close());
    const exact = '周杰伦', compound = '周杰伦&洪荣宏', extended = '周杰伦经典合唱';
    for (const [n, name] of [[1, exact], [2, compound], [3, extended]] as const) {
      f.change(n, { title: `歌曲${n}`, album: `专辑${n}`, artist: name, artists: [name], albumArtist: name, albumArtists: [name] });
    }
    const pages = [];
    for (let offset = 0; offset < 3; offset++) pages.push(await f.service.search({ query, offset, limit: 1 }));
    assert.deepEqual(pages[0]!.artists.items.map(item => item.name), [exact], '完整姓名的原文、全拼或首字母必须在 LIMIT 前优先');
    assert.deepEqual(new Set(pages.slice(1).map(page => page.artists.items[0]!.name)), new Set([compound, extended]));
    assert.deepEqual(pages.map(page => [page.artists.total, page.artists.hasMore]), [[3, true], [3, true], [3, false]]);
    assert.equal(new Set(pages.map(page => page.artists.items[0]!.id)).size, 3, '合作名与扩展名仍保持原独立人物身份');
    assert.equal((await f.service.queryArtists({ query, offset: 0, limit: 1 })).items[0]!.id, localArtistId(exact));
  });
});

test('完整全拼或首字母全等仍不能越过原文匹配层级', async t => {
  for (const query of ['zhoujielun', 'zjl']) await t.test(query, async sub => {
    const f = fixture(); sub.after(() => f.service.close());
    const exact = '周杰伦', original = `${query.toUpperCase()} Guests`;
    for (const [n, name] of [[1, exact], [2, original]] as const) {
      f.change(n, { title: `歌曲${n}`, album: `专辑${n}`, artist: name, artists: [name], albumArtist: name, albumArtists: [name] });
    }
    const first = await f.service.search({ query, offset: 0, limit: 1 });
    const second = await f.service.search({ query, offset: 1, limit: 1 });
    assert.deepEqual(first.artists.items.map(item => item.name), [original], '原文包含命中也必须优先于完整拼音或首字母命中');
    assert.deepEqual(second.artists.items.map(item => item.name), [exact]);
    assert.equal(first.artists.total, 2); assert.equal(second.artists.total, 2);
  });
});

test('逐词原文优先允许跨元数据字段，中文与拼音混合查询不要求整句连续', async t => {
  for (const entry of [
    { label: '中文原文跨标题和艺人', query: '周 七里', title: 'Z 七里香', artist: '周杰伦', expected: [1, 2] },
    { label: '全拼原文跨标题和艺人', query: 'zhou qili', title: 'Z Qili', artist: 'Zhou', expected: [2, 1] },
    { label: '中文原文与首字母混合', query: '周 qlx', title: 'Z QLX', artist: '周杰伦', expected: [2, 1] },
  ]) await t.test(entry.label, async sub => {
    const f = fixture(); sub.after(() => f.service.close());
    f.change(1, { title: 'A 七里香', album: 'A Album', artist: '周杰伦', artists: ['周杰伦'], albumArtists: ['周杰伦'] });
    f.change(2, { title: entry.title, album: 'Z Album', artist: entry.artist, artists: [entry.artist], albumArtists: [entry.artist] });
    const result = await f.service.search({ query: entry.query, offset: 0, limit: 20 });
    assert.equal(result.tracks.total, 2);
    assert.deepEqual(result.tracks.items.map(item => item.track.id), entry.expected.map(id));
    assert.deepEqual((await f.service.querySearchTracks({ query: entry.query, offset: 0, limit: 20 })).items.map(item => item.track.id), entry.expected.map(id));
  });
});

test('原文优先的搜索分页与完整续播队列保持同序，非首条跨页选择不漂移', async t => {
  const f = fixture(); t.after(() => f.service.close());
  for (let n = 1; n <= 241; n++) {
    const artist = n === 241 ? 'Linkin Park' : '蔡依林';
    f.change(n, { title: `${n === 241 ? 'Z' : 'A'} Song ${String(n).padStart(3, '0')}`, album: `Live ${n}`,
      artist, artists: [artist], albumArtist: artist, albumArtists: [artist] });
  }
  const facts = Array.from({ length: 241 }, (_, n) => f.facts(n + 1));
  const tracks = new Map(facts.map(item => [item.track.id, item.track]));
  const assets = new Map(facts.map(item => [item.asset.id, item.asset]));
  const root = { id: id(1000), sourceRootId: id(1001), role: 'library', revision: '1' };
  Object.assign(f.options.collection.localCatalog, { track: (key: string) => tracks.get(key)!, asset: (key: string) => assets.get(key)!, root: () => root });
  Object.assign(f.options.collection, { sources: { root: () => ({ authorized: true }) } });
  const visible: string[] = [];
  for (let offset = 0; offset < 241; offset += 73) {
    const result = await f.service.search({ query: 'lin', offset, limit: 73 });
    assert.equal(result.tracks.total, 241); visible.push(...result.tracks.items.map(item => item.track.id));
  }
  const selected = f.facts(220), revision = await f.service.revision();
  const selection: LocalPlayRequest = { schema_version: '1.2', request_id: '原搜索排序请求', route: 'roon_audio_input', source_kind: 'local_file',
    local_track_id: selected.track.id, asset_id: selected.asset.id, expected_asset_revision: '1', action: 'PLAY_NOW',
    target: { core_id: 'core', zone_id: 'zone' }, context: { kind: 'search', query: 'lin', revision } };
  const pages: number[] = [];
  const artists = { revision: () => f.service.revision(), queryArtistTracks: f.service.queryArtistTracks,
    querySearchTracks: async (request: ArtistQuery) => { pages.push(request.offset); return f.service.querySearchTracks(request); } };
  const queue = await materializeLocalSearchQueue(f.options.collection, artists, selection, Date.now() + 10_000, () => {});
  assert.deepEqual(pages, [0, 200]);
  assert.deepEqual(queue.sources.map(source => source.snapshot.trackId), visible);
  assert.equal(visible[0], id(241));
  assert.deepEqual(visible.slice(1), Array.from({ length: 240 }, (_, n) => id(n + 1)));
  assert.equal(queue.startIndex, 220); assert.equal(queue.sources[queue.startIndex]?.snapshot.trackId, selected.track.id);
});

test('metadata尾部更新只重读受影响曲目，人物计数与旧拼音命中一起撤回', async t => {
  const f = fixture(); t.after(() => f.service.close()); await f.service.refresh();
  const scans = f.scans();
  f.change(1, { title: '新歌', album: '七里香', artist: '陈奕迅', artists: ['陈奕迅'], albumArtist: '陈奕迅', albumArtists: ['陈奕迅'] });
  const result = await f.service.search({ query: 'chen yixun', offset: 0, limit: 20 });
  assert.equal(result.tracks.total, 1); assert.equal(f.scans(), scans);
  assert.equal((await f.service.artist(localArtistId('周杰伦'))).trackCount, 1);
  assert.equal((await f.service.artist(localArtistId('周杰伦'))).albumCount, 0);
  assert.equal((await f.service.search({ query: 'zjl qlx', offset: 0, limit: 20 })).tracks.total, 0);
});

test('派生SQLite跨重开复用；显式rebuild仍从原Owner重建', async t => {
  const directory = temporaryDirectory(); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = fixture(directory); await f.service.refresh(); const scans = f.scans(); await f.service.close();
  const reopened: LocalArtistSearchService = f.reopen(); t.after(() => reopened.close());
  assert.equal((await reopened.queryArtists({ query: 'zjl', offset: 0, limit: 20 })).total, 1);
  assert.equal(f.scans(), scans, '重开查询不会下载或重扫全部原曲目');
  await reopened.rebuild(); assert.ok(f.scans() > scans);
});

test('交互读取立即报告准备中，两个调用者共享索引，完成后返回真实结果', async t => {
  const f = fixture(); t.after(() => f.service.close());
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.options.localAlbums.privateMobile.refresh = async () => held;
  t.after(release);
  const query = { query: 'zjl', offset: 0, limit: 20 };
  const results = await Promise.allSettled([
    f.service.queryArtists(query, 'interactive'), f.service.search(query, 'interactive'),
  ]);
  assert.ok(results.every(result => result.status === 'rejected' && result.reason.code === 'PREPARING'));
  assert.equal(f.scans(), 0, '准备状态不会伪造已完成页，也不会重复扫描');
  release(); await f.service.refresh();
  const page = await f.service.queryArtists(query, 'interactive');
  assert.equal(page.total, 1); assert.equal(f.scans(), 1);
});

test('交互索引准备失败会结束等待，保留明确失败而非永远准备中', async t => {
  const f = fixture(); t.after(() => f.service.close());
  let attempts = 0;
  f.options.localAlbums.privateMobile.refresh = async () => { attempts++; throw new Error('合成 Owner 读取失败'); };
  await assert.rejects(f.service.queryArtists({ query: '', offset: 0, limit: 20 }, 'interactive'), { code: 'PREPARING' });
  while (f.service.preparing) await new Promise<void>(resolve => setImmediate(resolve));
  for (let caller = 0; caller < 2; caller++) {
    await assert.rejects(f.service.queryArtists({ query: '', offset: 0, limit: 20 }, 'interactive'), { code: 'UNAVAILABLE' });
  }
  assert.equal(attempts, 1, '第二设备轮询不能自动重新启动失败的全量准备');
  f.options.localAlbums.privateMobile.refresh = async () => {};
  await f.service.refresh();
  assert.equal((await f.service.queryArtists({ query: 'zjl', offset: 0, limit: 20 }, 'interactive')).total, 1);
});

test('音乐库变更时交互读取重新准备，旧索引不冒充新修订', async t => {
  const f = fixture(); t.after(() => f.service.close()); await f.service.refresh();
  f.change(1, { title: '新歌', album: '七里香', artist: '陈奕迅', artists: ['陈奕迅'], albumArtists: ['陈奕迅'] });
  await assert.rejects(f.service.search({ query: 'chenyixun', offset: 0, limit: 20 }, 'interactive'), { code: 'PREPARING' });
  await f.service.refresh();
  assert.equal((await f.service.search({ query: 'chenyixun', offset: 0, limit: 20 }, 'interactive')).tracks.total, 1);
});

test('准备期间关闭会停止索引，后续读取不能从旧服务返回页', async () => {
  const f = fixture();
  await assert.rejects(f.service.queryArtists({ query: '', offset: 0, limit: 20 }, 'interactive'), { code: 'PREPARING' });
  await f.service.close();
  assert.equal(f.scans(), 0);
  await assert.rejects(f.service.queryArtists({ query: '', offset: 0, limit: 20 }, 'interactive'), { code: 'CLOSED' });
});

test('可用的异步索引读口覆盖全量与增量读取，不回到 Owner 同步查询', async t => {
  const f = fixture(); t.after(() => f.service.close());
  const current = f.options.localAlbums.privateMobile.current;
  let reads = 0;
  Object.assign(f.options.localAlbums.privateMobile, {
    async indexRead(query: LocalAlbumSqlMobileQuery, signal?: AbortSignal) {
      assert.ok(signal); assert.equal(signal.aborted, false);
      await yieldForeground(); reads++; return current(query);
    },
    current() { throw new Error('异步索引不能退回同步 Owner 查询'); },
  });
  const initial = await f.service.search({ query: 'zjl', offset: 0, limit: 20 });
  assert.equal(initial.tracks.total, 2); assert.ok(reads >= 2);
  const initialReads = reads;
  f.change(1, { title: '新歌', album: '七里香', artist: '陈奕迅', artists: ['陈奕迅'], albumArtists: ['陈奕迅'] });
  const updated = await f.service.search({ query: 'chenyixun', offset: 0, limit: 20 });
  assert.equal(updated.tracks.total, 1); assert.ok(reads > initialReads);
});

test('关闭共享索引会取消其独立读任务，无需先等待专辑服务关闭', { timeout: 3_000 }, async t => {
  const f = fixture(); t.after(() => f.service.close());
  let entered = false, aborted = false;
  Object.assign(f.options.localAlbums.privateMobile, {
    async indexRead(_query: LocalAlbumSqlMobileQuery, signal?: AbortSignal) {
      assert.ok(signal); entered = true;
      await new Promise<void>((_resolve, reject) => {
        const cancel = () => { aborted = true; reject(new Error('合成独立读任务已取消')); };
        if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
      });
      throw new Error('已取消的读任务不能发布结果');
    },
    current() { throw new Error('不能退回同步 Owner 查询'); },
  });
  const refreshing = f.service.refresh(); void refreshing.catch(() => undefined);
  while (!entered && f.service.preparing) await yieldForeground();
  assert.equal(entered, true);
  const closing = f.service.close();
  await assert.rejects(refreshing, { code: 'CLOSED' }); await closing;
  assert.equal(aborted, true);
});

test('已撤销的准备快照不冻结后续交互，两位读者共享下一修订的新任务', async t => {
  for (const reason of ['port', 'revision'] as const) await t.test(reason === 'port' ? '原读口明确撤销快照' : '本地修订检查发现快照变化', { timeout: 3_000 }, async sub => {
    const f = fixture(), port = f.options.localAlbums.privateMobile;
    const current = port.current, revision = port.revision, originalRevision = revision();
    let cachedRevision = originalRevision, refreshes = 0, reads = 0, firstEntered = false, nextEntered = false;
    let releaseFirst!: () => void, releaseNext!: () => void;
    const firstRead = new Promise<void>(resolve => { releaseFirst = resolve; });
    const nextRead = new Promise<void>(resolve => { releaseNext = resolve; });
    sub.after(async () => { releaseFirst(); releaseNext(); await f.service.close(); });
    Object.assign(port, {
      async refresh() { refreshes++; cachedRevision = revision(); },
      // 原 SQL 读口可先发现失效，Owner 的修订缓存在下一轮 refresh 才更新。
      revision: () => reason === 'port' ? cachedRevision : revision(),
      async indexRead(query: LocalAlbumSqlMobileQuery, signal?: AbortSignal) {
        assert.ok(signal); assert.equal(signal.aborted, false);
        const page = current(query); reads++;
        if (reads === 1) {
          firstEntered = true; await firstRead;
          if (reason === 'port') throw new LocalAlbumReadError('SNAPSHOT_CHANGED', '合成原读口已撤销旧快照。');
        } else if (reads === 2) { nextEntered = true; await nextRead; }
        return page;
      },
      current() { throw new Error('失效重试也必须沿原异步读口。'); },
    });
    const first = await Promise.allSettled([
      f.service.queryArtists({ query: 'zjl', offset: 0, limit: 20 }, 'interactive'),
      f.service.search({ query: 'zjl', offset: 0, limit: 20 }, 'interactive'),
    ]);
    assert.ok(first.every(result => result.status === 'rejected' && result.reason.code === 'PREPARING'));
    while (!firstEntered && f.service.preparing) await yieldForeground();
    assert.equal(firstEntered, true);
    const oldFlight = f.service.refresh(); void oldFlight.catch(() => undefined);
    f.change(1, { title: '新歌', album: '七里香', artist: '陈奕迅', artists: ['陈奕迅'], albumArtists: ['陈奕迅'] });
    releaseFirst();
    await assert.rejects(oldFlight, error => {
      assert.ok(error instanceof LocalAlbumReadError || error instanceof LocalArtistSearchError);
      assert.equal(error.code, 'SNAPSHOT_CHANGED');
      assert.ok(reason === 'port' ? error instanceof LocalAlbumReadError : error instanceof LocalArtistSearchError);
      return true;
    });
    while (f.service.preparing) await yieldForeground();
    assert.equal(refreshes, 1); assert.equal(reads, 1, '旧任务失效后不在内部无限重试。');
    const nextQuery = { query: 'chenyixun', offset: 0, limit: 20 };
    const next = await Promise.allSettled([
      f.service.queryArtists(nextQuery, 'interactive'), f.service.search(nextQuery, 'interactive'),
    ]);
    assert.ok(next.every(result => result.status === 'rejected' && result.reason.code === 'PREPARING'), '下一轮交互必须能准备新快照，不能沿用旧快照失败。');
    while (!nextEntered && f.service.preparing) await yieldForeground();
    assert.equal(nextEntered, true); assert.equal(refreshes, 2, '两位读者须共享一个新任务。');
    releaseNext(); while (f.service.preparing) await yieldForeground();
    const [artists, search] = await Promise.all([f.service.queryArtists(nextQuery, 'interactive'), f.service.search(nextQuery, 'interactive')]);
    assert.equal(artists.items[0]?.name, '陈奕迅'); assert.equal(search.tracks.items[0]?.track.id, id(1));
    assert.notEqual(search.revision, originalRevision); assert.equal(search.revision, artists.revision);
  });
});

/** 原目录端口给出一页完整事实；虚拟时钟只模拟每条事实的处理成本，不依赖机器负载。 */
function batchFixture(directory: string, count = 80, groupCount = 4) {
  let revision = 1, highWater = 1, forceRebuild = false, clock = 0;
  let onTrack: ((processed: number) => void) | undefined, onAlbum: ((processed: number) => void) | undefined;
  const admitted = new Set<number>();
  let albumReads = 0;
  const group = (n: number) => (n - 1) % groupCount + 1;
  const summary = (n: number): LocalLibraryTrackSummary => ({
    track: { id: id(n), assetId: id(10_000 + n), selectionRevision: '1', segment: null },
    asset: { id: id(10_000 + n), libraryRootId: id(900_000), sourceRootId: id(900_001), rootRevision: '1',
      fileRevision: '1', locationRevision: '1', sampleFrames: null, timebaseHz: null },
    metadata: { title: `第${revision}版歌曲${n}`, album: `合成专辑${group(n)}`, artist: `合成艺人${n}`,
      artists: [`合成艺人${n}`], albumArtist: '合成专辑艺人', albumArtists: ['合成专辑艺人'] },
    versionTokens: [],
  });
  const album = (n: number): LocalAlbumSummary => ({ id: `batch-album-${n}`, kind: 'source-directory', rootId: id(900_000),
    editionId: null, title: `合成专辑${n}`, artists: ['合成专辑艺人'], year: null, versionLabel: null,
    trackCount: Array.from({ length: count }, (_, i) => i + 1).filter(track => group(track) === n).length,
    representativeTrackId: id(n), revision: `batch-album-${n}-${revision}`, artworkAvailable: false,
    artworkState: 'missing', statuses: ['missing-artwork'] });
  const current = (request: LocalAlbumSqlMobileQuery) => {
    if (request.kind === 'groups') {
      const values = Array.from({ length: groupCount }, (_, i) => i + 1).filter(n => request.albumKey === null || request.albumKey === `batch-album-${n}`);
      if (request.albumKey !== null) { clock += 4; onAlbum?.(++albumReads); }
      return { revision: `batch-${revision}`, total: values.length, items: values.slice(request.offset, request.offset + request.limit)
        .map(n => ({ album: album(n), groupHash: hash(n), artworkSourceRevision: hash(['artwork', n]), member: null })) };
    }
    const values = Array.from({ length: count }, (_, i) => i + 1).filter(n => request.trackId === null || request.trackId === id(n));
    const items: LocalAlbumSqlMobileRow[] = values.slice(request.offset, request.offset + request.limit).map(n => {
      const facts = summary(n);
      const fact = { relative: `album-${group(n)}/track-${n}.flac`, rawMetadata: facts.metadata, hasArtwork: false, artworkRevision: null,
        get summary() {
          if (!admitted.has(n)) { admitted.add(n); clock += 4; onTrack?.(admitted.size); }
          return facts;
        } };
      return { album: album(group(n)), groupHash: hash(group(n)), artworkSourceRevision: hash(['artwork', group(n)]),
        member: { fact, sequence: n, disc: null, trackNumber: null, editionLink: null, statuses: [] } };
    });
    return { revision: `batch-${revision}`, total: values.length, items };
  };
  const localAlbums = { privateMobile: { refresh: async () => {}, revision: () => `batch-${revision}`, current } } as unknown as LocalAlbumOwnerService;
  const collection = { localCatalog: { privateArtistSearchChanges: (after: number) => ({ highWater,
    rebuild: after === 0 || forceRebuild, trackIds: after < highWater ? Array.from({ length: count }, (_, i) => id(i + 1)) : [] }) } } as unknown as CollectionRepository;
  const service = createLocalArtistSearchService({ directory, collection, localAlbums, assertCurrent() {} });
  const persisted = () => {
    const db = new DatabaseSync(path.join(directory, 'catalog.sqlite'), { readOnly: true });
    try {
      return { source: String(db.prepare("SELECT value FROM state WHERE key='source'").get()?.value ?? ''),
        tracks: Number(db.prepare('SELECT count(*) n FROM tracks').get()!.n),
        title: String(db.prepare('SELECT json_extract(payload,\'$.metadata.title\') title FROM tracks ORDER BY id LIMIT 1').get()?.title ?? '') };
    } finally { db.close(); }
  };
  return { service, persisted, now: () => clock, processed: () => admitted.size, albumReads: () => albumReads,
    observeTracks(callback: typeof onTrack) { onTrack = callback; }, observeAlbums(callback: typeof onAlbum) { onAlbum = callback; },
    change(rebuild = false) { revision++; highWater++; forceRebuild = rebuild; admitted.clear(); albumReads = 0; },
    foregroundPage: () => ({ revision: `batch-${revision}`, title: summary(1).metadata.title }) };
}

test('一页大批索引处理中可响应无关原库前台任务，派生结果只在完整提交后可见', async t => {
  const directory = temporaryDirectory(), f = batchFixture(directory);
  t.after(async () => { await f.service.close(); rmSync(directory, { recursive: true, force: true }); });
  t.mock.method(performance, 'now', f.now);
  let observed: { processed: number; preparing: boolean; page: ReturnType<typeof f.foregroundPage>; saved: ReturnType<typeof f.persisted> } | undefined;
  f.observeTracks(processed => { if (processed === 1) setImmediate(() => {
    observed = { processed: f.processed(), preparing: f.service.preparing, page: f.foregroundPage(), saved: f.persisted() };
  }); });
  await f.service.refresh(); await yieldForeground();
  assert.ok(observed);
  assert.ok(observed.processed > 0 && observed.processed < 80, '前台任务须在本页事实尚未处理完时得到执行机会');
  assert.equal(observed.preparing, true); assert.equal(observed.page.title, '第1版歌曲1');
  assert.deepEqual(observed.saved, { source: '', tracks: 0, title: '' });
  assert.equal(f.persisted().tracks, 80);
  assert.equal((await f.service.queryArtists({ query: '', offset: 0, limit: 100 })).total, 81);
});

test('增量专辑摘要更新也让出前台任务，外部读取仍保持上次完整索引', async t => {
  const directory = temporaryDirectory(), f = batchFixture(directory, 60, 60);
  t.after(async () => { await f.service.close(); rmSync(directory, { recursive: true, force: true }); });
  t.mock.method(performance, 'now', f.now);
  await f.service.refresh(); const previous = f.persisted(); f.change();
  let observed: { processed: number; preparing: boolean; saved: ReturnType<typeof f.persisted> } | undefined;
  f.observeAlbums(processed => { if (processed === 1) setImmediate(() => {
    observed = { processed: f.albumReads(), preparing: f.service.preparing, saved: f.persisted() };
  }); });
  await f.service.refresh(); await yieldForeground();
  assert.ok(observed);
  assert.ok(observed.processed > 0 && observed.processed < 60, '增量专辑摘要循环须在批内让出，不能等全部专辑完成');
  assert.equal(observed.preparing, true); assert.deepEqual(observed.saved, previous);
  assert.equal(f.persisted().title, '第2版歌曲1');
});

test('批内前台关闭或修订变化会中止准备，旧成功索引不被部分结果替换', async t => {
  for (const reason of ['close', 'revision'] as const) await t.test(reason === 'close' ? '关闭' : '修订变化', async sub => {
    const directory = temporaryDirectory(), f = batchFixture(directory);
    sub.after(async () => { await f.service.close(); rmSync(directory, { recursive: true, force: true }); });
    sub.mock.method(performance, 'now', f.now);
    await f.service.refresh(); const previous = f.persisted(); f.change(true);
    let closing: Promise<void> | undefined, intervened = false;
    f.observeTracks(processed => { if (processed === 1) setImmediate(() => {
      intervened = true;
      if (reason === 'close') closing = f.service.close(); else f.change(true);
    }); });
    await assert.rejects(f.service.refresh(), { code: reason === 'close' ? 'CLOSED' : 'SNAPSHOT_CHANGED' });
    await closing; await yieldForeground();
    assert.equal(intervened, true); assert.deepEqual(f.persisted(), previous);
    if (reason === 'revision') {
      f.observeTracks(undefined); await f.service.refresh();
      assert.equal(f.persisted().tracks, 80); assert.equal(f.persisted().title, '第3版歌曲1');
    }
  });
});

test('治理补名和别名在分页前建立统一关系，治理调整后撤回旧检索命中', async t => {
  const f = fixture(null);
  f.change(1, { title:'七里香', album:'七里香', artist:'旧署名' });
  f.change(2, { title:'合唱曲', album:'合辑', artist:'正名；嘉宾', albumArtist:'Various Artists' });
  let updated = false;
  const governanceProjector = {
    artistIndexRevision: () => updated ? '更新后' : '更新前',
    canonicalizeArtistName: (v: string) => v === '旧署名' ? '正名' : v,
    expandAliasSearchTerms: (v: string) => v === '正名' ? [v,'旧署名'] : [v],
    projectLocalMetadata: (trackId: string, m: LocalMetadata) => trackId === id(1) && updated ? { ...m, artist:'重新署名' } : m,
  };
  const service = createLocalArtistSearchService({ ...f.options, governanceProjector });
  t.after(async () => { await service.close(); await f.service.close(); });
  const before = await service.queryArtists({ query:'旧署名', offset:0, limit:1 });
  assert.equal(before.total, 1);
  assert.equal(before.items[0]?.name, '正名');
  assert.equal(before.items[0]?.trackCount, 2);
  const artistId = before.items[0]!.id;
  const a = await service.queryArtistTracks({ artistId, offset:0, limit:1 });
  const b = await service.queryArtistTracks({ artistId, offset:1, limit:1 });
  assert.equal(a.total, 2); assert.notEqual(a.items[0]!.track.id, b.items[0]!.track.id);
  assert.equal((await service.queryArtists({ query:'嘉宾',offset:0,limit:10 })).total, 1);
  updated = true;
  assert.equal((await service.queryArtists({ query:'旧署名',offset:0,limit:1 })).items[0]?.trackCount, 1);
  assert.equal((await service.queryArtists({ query:'重新署名',offset:0,limit:1 })).items[0]?.trackCount, 1);
});

test('治理别名扩展不破坏艺人精确置顶，且已分轨专辑在搜索与艺人主页优先于同目录整轨备份', async t => {
  const rootId = id(1000);
  const compounds = ['邓紫棋&林俊杰', '林俊杰&阿信', '林俊杰&蔡卓妍', '林俊杰&邓紫棋', '林俊杰&韩红', '林俊杰&金莎'];
  const albumSpecs: Array<{
    n: number; title: string; artist: string; albumArtist: string; year: string | null;
    versionLabel: string | null; trackCount: number; masterKind?: LocalAlbumSummary['masterKind'];
  }> = [
    { n: 1, title: '2004-第二天堂[台湾版][WAV]', artist: '林俊杰', albumArtist: '林俊杰', year: null, versionLabel: null, trackCount: 1, masterKind: 'whole-disc-split' },
    { n: 2, title: '2004-江南[内地版][WAV]', artist: '林俊杰', albumArtist: '林俊杰', year: null, versionLabel: null, trackCount: 1, masterKind: 'whole-disc-split' },
    { n: 3, title: '第二天堂 [台湾版]', artist: '林俊杰', albumArtist: '林俊杰', year: '2004', versionLabel: '台湾版', trackCount: 15 },
    { n: 4, title: '第二天堂 [MASTER]', artist: '林俊杰', albumArtist: '林俊杰', year: null, versionLabel: null, trackCount: 15, masterKind: 'studio-master' },
    ...compounds.map((name, idx) => ({
      n: 10 + idx, title: `合作单曲${idx + 1}`, artist: name, albumArtist: 'Various Artists', year: '2015', versionLabel: null, trackCount: 1,
    })),
  ];
  const rows: LocalAlbumSqlMobileRow[] = albumSpecs.map(spec => {
    const metadata: LocalMetadata = {
      title: `${spec.title}-曲目`, album: spec.title, artist: spec.artist, artists: [spec.artist],
      albumArtist: spec.albumArtist, albumArtists: [spec.albumArtist],
    };
    const album: LocalAlbumSummary = {
      id: `album-${spec.n}`, kind: 'source-directory', rootId, editionId: null,
      title: spec.title, artists: [spec.artist], year: spec.year, versionLabel: spec.versionLabel,
      trackCount: spec.trackCount, representativeTrackId: id(spec.n), revision: `rev-${spec.n}`,
      artworkAvailable: true, artworkState: 'available', statuses: ['has-artwork'],
      ...(spec.masterKind ? { masterKind: spec.masterKind } : {}),
    };
    const summary: LocalLibraryTrackSummary = {
      track: { id: id(spec.n), assetId: id(100 + spec.n), selectionRevision: '1', segment: null },
      asset: { id: id(100 + spec.n), libraryRootId: rootId, sourceRootId: id(1001), rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: null, timebaseHz: null },
      metadata, versionTokens: [],
    };
    return {
      album, groupHash: hash(spec.n), artworkSourceRevision: hash(['art', spec.n]),
      member: { fact: { relative: `album-${spec.n}/track.wav`, summary, rawMetadata: metadata, hasArtwork: true, artworkRevision: 'a1' }, sequence: 1, disc: null, trackNumber: 1, editionLink: null, statuses: [] },
    };
  });
  const current = (query: LocalAlbumSqlMobileQuery) => {
    const selected = rows.filter(row => (!query.rootId || row.album.rootId === query.rootId) && (!query.albumKey || row.album.id === query.albumKey)
      && (!query.trackId || row.member!.fact.summary.track.id === query.trackId));
    const items = selected.slice(query.offset, query.offset + query.limit).map(row => query.kind === 'groups' ? { ...row, member: null } : row);
    return { revision: 'rev-jj', total: selected.length, items };
  };
  const collection = { localCatalog: { privateArtistSearchChanges: (after: number) => ({ highWater: 1, rebuild: after === 0, trackIds: [] }) } } as unknown as CollectionRepository;
  const localAlbums = { privateMobile: { refresh: async () => {}, revision: () => 'rev-jj', current } } as unknown as LocalAlbumOwnerService;
  const governanceProjector = {
    artistIndexRevision: () => 'gov-jj-1',
    canonicalizeArtistName: (value: string) => value === 'JJ Lin' || value === '林俊傑' ? '林俊杰' : value,
    expandAliasSearchTerms: (value: string) => value === '林俊杰' ? ['林俊杰', '林俊傑', 'JJ Lin'] : [value],
    projectLocalMetadata: (_trackId: string, m: LocalMetadata) => m,
  };
  const service = createLocalArtistSearchService({ directory: null, collection, localAlbums, governanceProjector, assertCurrent() {} });
  t.after(() => service.close());

  for (const query of ['林俊杰', '林俊傑', 'JJ Lin', 'linjunjie', 'lin jun jie', 'ljj', 'jjlin', '林俊']) {
    const res = await service.search({ query, offset: 0, limit: 6 });
    assert.equal(res.artists.items[0]?.name, '林俊杰', `搜索 "${query}" 必须把主艺人林俊杰排在首位，不能被合作名挤出前 6`);
  }

  const byTitle = await service.search({ query: '第二天堂', offset: 0, limit: 10 });
  assert.deepEqual(byTitle.albums.items.map(a => a.title), ['第二天堂 [MASTER]', '第二天堂 [台湾版]', '2004-第二天堂[台湾版][WAV]']);
  assert.equal(byTitle.albums.total, 3, '整轨备份仍保留可见，只降序至分轨与母带专辑之后');

  const byArtist = await service.search({ query: '林俊杰', offset: 0, limit: 20 });
  const jjAlbumTitles = byArtist.albums.items.map(a => a.title);
  assert.ok(jjAlbumTitles.indexOf('第二天堂 [MASTER]') < jjAlbumTitles.indexOf('2004-第二天堂[台湾版][WAV]'), '已分轨母带专辑必须排在 2004- 整轨备份之前');
  assert.ok(jjAlbumTitles.indexOf('第二天堂 [台湾版]') < jjAlbumTitles.indexOf('2004-第二天堂[台湾版][WAV]'), '已分轨专辑必须排在 2004- 整轨备份之前');
  assert.deepEqual(
    jjAlbumTitles.slice(-2),
    ['2004-江南[内地版][WAV]', '2004-第二天堂[台湾版][WAV]'],
    '同目录整轨备份应排在全部可播分轨专辑之后',
  );

  // 7.6.3 起艺人主页自动按作品折叠多版本并收纳同目录整轨备份，母带分轨版优先出列
  const artistAlbums = await service.queryArtistAlbums({ artistId: localArtistId('林俊杰'), relation: 'albums', offset: 0, limit: 10 });
  assert.deepEqual(
    artistAlbums.items.map(a => a.title),
    ['第二天堂 [MASTER]'],
  );
});

test('Phase 1 艺人源头清洗：剥离引号、乱码分隔符与古典角色粘连，过滤纯标点噪声，保留乐队组合', async t => {
  const f = fixture(); t.after(() => f.service.close());
  f.change(1, { title: 'Hero', album: 'Music Box', artist: '"Mariah Carey"', artists: ['"Mariah Carey"'], albumArtist: '"Mariah Carey"', albumArtists: ['"Mariah Carey"'] });
  f.change(2, { title: 'Gloria', album: 'Vivaldi', artist: '& Ann Monoyios [Soprano]Marinella Pennicchi [Soprano] & Claudio Abbado [Conductor]', artists: ['& Ann Monoyios [Soprano]Marinella Pennicchi [Soprano] & Claudio Abbado [Conductor]'], albumArtist: 'Wiener Philharmoniker [Orchestra] & Claudio Abbado [Conductor]', albumArtists: ['Wiener Philharmoniker [Orchestra] & Claudio Abbado [Conductor]'] });
  f.change(3, { title: 'Collab', album: 'Mix', artist: 'Beau Di Angelo¡¢Bowie¡¢Rihanna', artists: ['Beau Di Angelo¡¢Bowie¡¢Rihanna'], albumArtist: '....', albumArtists: ['....'] });
  f.change(4, { title: 'September', album: 'Live', artist: 'Earth, Wind & Fire', artists: ['Earth, Wind & Fire'], albumArtist: 'Earth, Wind & Fire', albumArtists: ['Earth, Wind & Fire'] });

  const page = await f.service.queryArtists({ query: '', offset: 0, limit: 100 });
  const names = new Set(page.items.map(a => a.name));
  assert.ok(names.has('Mariah Carey'), '引号包裹的艺人应归一化为纯姓名');
  assert.ok(!names.has('"Mariah Carey"'));
  assert.ok(names.has('Ann Monoyios') && names.has('Marinella Pennicchi') && names.has('Claudio Abbado') && names.has('Wiener Philharmoniker'), '古典角色粘连应按角色干净拆分为独立演奏家与乐团');
  assert.ok(names.has('Beau Di Angelo') && names.has('Bowie') && names.has('Rihanna'), '乱码分隔符 ¡¢ 应恢复拆分');
  assert.ok(!names.has('....'), '纯标点噪声必须丢弃');
  assert.ok(names.has('Earth, Wind & Fire'), '常规含标点乐队名不可误拆');
});

test('单曲治理覆写、屏蔽隐藏与恢复仅增量更新变更曲目，不触发全库重扫，且别名变更仍触发全量重建', async t => {
  const dir = temporaryDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const govStore = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  const govProjector = new GovernanceOverlayProjector(govStore);
  const f = fixture(path.join(dir, 'artist-search'));
  const service = createLocalArtistSearchService({ ...f.options, governanceProjector: govProjector });
  t.after(async () => { await service.close(); await f.service.close(); govStore.close(); });

  await service.refresh();
  assert.equal(f.scans(), 1, '首次冷建应全量扫描 1 次');
  assert.equal(service.needsRefresh(), false);

  // 1. 单曲治理覆写（模拟夜间自动识别或随手修改标题/艺人/专辑）：只增量更新该曲，scans 保持 1
  const overlayBatch = govStore.applyOverlayBatch({
    action: 'manual-quick-fix',
    title: '单曲标题与艺人随手修',
    patches: [{
      trackId: id(1),
      title: '晴天',
      artist: '林俊杰',
      album: '乐行者',
      year: 2003,
      confidence: 1,
      ruleSource: 'manual-quick-fix',
    }],
  });
  govProjector.invalidate();
  assert.equal(service.needsRefresh(), true);
  const afterOverlay = await service.search({ query: '晴天', offset: 0, limit: 10 });
  assert.equal(f.scans(), 1, '单曲 track_governance_overlay 变更绝不能触发全库重扫');
  assert.equal(afterOverlay.tracks.total, 1);
  assert.equal(afterOverlay.tracks.items[0]?.track.id, id(1));
  const afterAlbumOverlay = await service.search({ query: '乐行者', offset: 0, limit: 10 });
  assert.equal(afterAlbumOverlay.albums.items[0]?.title, '乐行者');
  assert.equal(afterAlbumOverlay.albums.items[0]?.year, '2003');
  assert.equal((await service.queryArtists({ query: '林俊杰', offset: 0, limit: 10 })).total, 1);
  assert.equal((await service.queryArtists({ query: '周杰伦', offset: 0, limit: 10 })).items[0]?.trackCount, 1, '原艺人曲目数应同步递减');
  assert.equal((await service.privateIngestState()).albumCountMismatches, 0);

  // 2. 回滚单曲治理覆写（删除 overlay 行）：同样走增量更新恢复原曲名，scans 仍为 1
  govStore.undoBatch(overlayBatch.batchId);
  govProjector.invalidate();
  const afterRollback = await service.search({ query: '七里香', offset: 0, limit: 10 });
  assert.equal(f.scans(), 1, '撤销单曲覆写也不应触发全库重扫');
  assert.equal(afterRollback.tracks.total, 1);
  assert.equal((await service.search({ query: '晴天', offset: 0, limit: 10 })).tracks.total, 0);
  assert.equal((await service.queryArtists({ query: '林俊杰', offset: 0, limit: 10 })).total, 0);

  // 3. 单曲屏蔽（corrupted_duplicate）与撤销恢复：均走增量更新且保持 albumCountMismatches === 0
  const suppressBatch = govStore.applyTrackSourceBindingsBatch({
    action: 'suppress-corrupt',
    title: '隔离单首坏轨',
    bindings: [{
      trackId: id(3),
      assetId: id(103),
      rootId: id(1000),
      relativeDir: 'album-3',
      relativePath: 'album-3/track.flac',
      sourceRole: 'corrupted_duplicate',
      reason: 'test-corrupt',
      updatedAt: Date.now(),
    }],
  });
  govProjector.invalidate();
  assert.equal((await service.search({ query: 'Back in Black', offset: 0, limit: 10 })).tracks.total, 0);
  assert.equal((await service.queryArtists({ query: 'AC/DC', offset: 0, limit: 10 })).total, 0);
  assert.equal(f.scans(), 1, '单曲屏蔽绝不能触发全库重扫');
  assert.equal((await service.privateIngestState()).albumCountMismatches, 0);

  govStore.revertTrackSourceBindingsBatch(suppressBatch.batchId);
  govProjector.invalidate();
  assert.equal((await service.search({ query: 'Back in Black', offset: 0, limit: 10 })).tracks.total, 1);
  assert.equal((await service.queryArtists({ query: 'AC/DC', offset: 0, limit: 10 })).total, 1);
  assert.equal(f.scans(), 1, '解除单曲屏蔽绝不能触发全库重扫');
  assert.equal((await service.privateIngestState()).albumCountMismatches, 0);

  // 4. 全局艺人别名规则变更（structuralRevision 改变）仍必须触发全量重建
  govStore.upsertArtistAlias('AC/DC', 'ACDC Canonical');
  govProjector.invalidate();
  const afterAlias = await service.queryArtists({ query: 'ACDC Canonical', offset: 0, limit: 10 });
  assert.equal(afterAlias.total, 1);
  assert.equal(afterAlias.items[0]?.name, 'ACDC Canonical');
  assert.equal(f.scans(), 2, '全局艺人别名规则变化应正确触发全量重建');

  // 5. 校验 FTS5 索引完整性
  await service.close();
  const inspectDb = new DatabaseSync(path.join(dir, 'artist-search', 'catalog.sqlite'));
  try {
    inspectDb.exec("INSERT INTO documents_fts(documents_fts) VALUES('integrity-check')");
  } finally { inspectDb.close(); }
});

test('旧版 7.7.0 派生库升级打开时就地种子化逐曲摘要表，零重建并立刻具备增量治理能力', async t => {
  const dir = temporaryDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const govStore = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  govStore.applyOverlayBatch({
    action: 'initial-overlay',
    title: '升级前已有覆写',
    patches: [{ trackId: id(1), title: '七里香（初版）', confidence: 1, ruleSource: 'initial' }],
  });
  const govProjector = new GovernanceOverlayProjector(govStore);
  const searchDir = path.join(dir, 'artist-search');
  const f = fixture(searchDir);
  const initial = createLocalArtistSearchService({ ...f.options, governanceProjector: govProjector });
  t.after(async () => { await f.service.close(); govStore.close(); });

  await initial.refresh();
  assert.equal(f.scans(), 1);
  await initial.close();

  // 模拟 7.7.0 遗留库形态：删除 gov_track_hashes 表并去掉 state.source 中的 govStructural 字段
  const legacyDb = new DatabaseSync(path.join(searchDir, 'catalog.sqlite'));
  try {
    legacyDb.exec('DROP TABLE gov_track_hashes');
    const row = legacyDb.prepare("SELECT value FROM state WHERE key='source'").get() as { value: string };
    const mark = JSON.parse(row.value) as Record<string, unknown>;
    delete mark.govStructural;
    legacyDb.prepare("UPDATE state SET value=? WHERE key='source'").run(JSON.stringify(mark));
  } finally { legacyDb.close(); }

  // 用新版重开：应就地种子化且不触发全量重扫
  const upgraded = createLocalArtistSearchService({ ...f.options, governanceProjector: govProjector });
  t.after(() => upgraded.close());
  assert.equal((await upgraded.search({ query: '七里香', offset: 0, limit: 10 }, 'interactive')).tracks.total, 1);
  assert.equal(f.scans(), 1, '升级自 7.7.0 时 credits 一致应零重建');

  // 升级后立刻修改一条覆写，也应走增量同步（scans 仍为 1）
  govStore.applyOverlayBatch({
    action: 'post-upgrade-fix',
    title: '升级后增量修改',
    patches: [{ trackId: id(1), title: '稻香', confidence: 1, ruleSource: 'post-upgrade' }],
  });
  govProjector.invalidate();
  const afterEdit = await upgraded.search({ query: '稻香', offset: 0, limit: 10 });
  assert.equal(afterEdit.tracks.total, 1);
  assert.equal(afterEdit.tracks.items[0]?.track.id, id(1));
  assert.equal(f.scans(), 1, '升级后的治理修改应走增量更新，不再全库重建');
});

test('分批构建 FTS5 全量重建跨 500 行边界仍保持完整检索与 integrity-check 通过', async t => {
  const dir = temporaryDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = batchFixture(dir, 620, 10);
  t.after(() => f.service.close());

  await f.service.refresh();
  const first = await f.service.search({ query: '第1版歌曲1', offset: 0, limit: 10 });
  const tail = await f.service.search({ query: '第1版歌曲620', offset: 0, limit: 10 });
  assert.ok(first.tracks.items.some(item => item.track.id === id(1)));
  assert.ok(tail.tracks.items.some(item => item.track.id === id(620)));
  await f.service.close();

  const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
  try {
    db.exec("INSERT INTO documents_fts(documents_fts) VALUES('integrity-check')");
  } finally { db.close(); }
});

function oneRelease(directory: string, performers: string[][]) {
  const f = fixture(directory);
  const fields = (i: number): LocalMetadata => ({
    title: '歌曲' + (i + 1), album: '同一作品', artists: performers[i]!, artist: performers[i]!.join('、'),
  });
  performers.forEach((_, i) => f.change(i + 1, fields(i)));
  const port = f.options.localAlbums.privateMobile, current = port.current;
  port.current = request => {
    const source = current({ ...request, kind: 'members', offset: 0, limit: 100, albumKey: null, trackId: null });
    const album = { ...source.items[0]!.album, artists: ['主唱甲', '合作乙'], trackCount: performers.length };
    const grouped = source.items.slice(0, performers.length).map(row => ({ ...row, album }));
    const result = request.kind === 'groups' ? [{ ...grouped[0]!, member: null }]
      : grouped.filter(row => !request.trackId || row.member!.fact.summary.track.id === request.trackId);
    return { revision: source.revision, total: result.length, items: result.slice(request.offset, request.offset + request.limit) };
  };
  const approve = (...people: string[]) => {
    const source = current({ kind: 'members', offset: 0, limit: 100, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null });
    const album = { ...source.items[0]!.album, artists: ['主唱甲', '合作乙'], trackCount: performers.length };
    const input = albumCreditInput(JSON.stringify([album.rootId, album.id]), album, performers.map((names, i) =>
      ({ payload: JSON.stringify(f.facts(i + 1)), performers: JSON.stringify(names), album_artists: '[]' })));
    writeFileSync(path.join(directory, 'album-artist-reviews.v1.json'), JSON.stringify({
      version: 1, entries: [{ key: albumCreditKey(input), artists: people.map(artistDigest) }],
    }));
  };
  return { ...f, fields, approve };
}
test('同一版内补足主艺人，不把合作歌手移出搜索；新增专辑标签后自动以明确标签为准', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['主唱甲'], ['主唱甲'], ['主唱甲', '合作乙']]);
  t.after(async () => { await f.service.close(); rmSync(dir, { recursive: true, force: true }); });
  const query = { query: '', offset: 0, limit: 10, primaryOnly: true };
  f.approve('主唱甲');
  const page = () => f.service.queryArtists(query);
  assert.deepEqual((await page()).items.map(a => [a.name, a.albumCount, a.trackCount]), [['主唱甲', 1, 3]]);
  const guest = await f.service.queryArtists({ query: '合作乙', offset: 0, limit: 10 });
  assert.equal(guest.items[0]?.trackCount, 1);
  assert.equal((await f.service.queryArtistAlbums({ artistId: localArtistId('合作乙'), relation: 'appearsOn', offset: 0, limit: 10 })).total, 1);
  f.refreshGroups();
  assert.equal((await page()).items[0]?.albumCount, 1);
  f.change(1, { ...f.fields(0), albumArtist: '明确艺人', albumArtists: ['明确艺人'] });
  assert.deepEqual((await page()).items.map(a => a.name), ['明确艺人']);
  assert.equal((await f.service.artist(localArtistId('主唱甲'))).albumCount, 0);
  f.change(1, f.fields(0));
  assert.deepEqual((await page()).items.map(a => a.name), ['主唱甲']);
  f.change(2, { ...f.fields(1), artist: '其他人', artists: ['其他人'] });
  assert.equal((await page()).total, 0);
});
test('旧索引同水位核准联名，重开和重建可复现，撤回只恢复补过的关系', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['主唱甲', '合作乙'], ['合作乙', '主唱甲', '客串丙']]);
  const file = path.join(dir, 'catalog.sqlite'), review = path.join(dir, 'album-artist-reviews.v1.json');
  const query = { query: '', offset: 0, limit: 10, primaryOnly: true };
  let s = f.service;
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal((await s.queryArtists(query)).total, 0);
  await s.close();
  const db = new DatabaseSync(file);
  const row = db.prepare('SELECT id,payload FROM albums').get()!;
  const input = albumCreditInput(String(row.id), JSON.parse(String(row.payload)), db.prepare('SELECT * FROM tracks').all());
  const rowsBefore = db.prepare('SELECT * FROM artist_albums ORDER BY artist_id').all();
  db.exec("DROP TABLE album_credit_evidence; UPDATE state SET value=json_remove(value,'$.albumCredits') WHERE key='source'");
  db.close();
  const entries = [{ key: albumCreditKey(input), artists: ['主唱甲', '合作乙'].map(artistDigest) }];
  writeFileSync(review, JSON.stringify({ version: 1, entries }));
  s = f.reopen();
  assert.equal(s.needsRefresh(), true);
  const scans = f.scans();
  const verify = async () => {
    const primary = (await s.queryArtists(query)).items.map(a => a.name).sort();
    assert.deepEqual(primary, ['主唱甲', '合作乙'].sort());
    assert.equal((await s.artist(localArtistId('客串丙'))).albumCount, 0);
  };
  await verify();
  assert.equal(f.scans(), scans);
  await s.close(); s = f.reopen();
  assert.equal(s.needsRefresh(), false);
  await verify();
  assert.equal(f.scans(), scans);
  await s.rebuild(); await verify();
  f.change(1, { ...f.fields(0), title: '曲目已修订' });
  assert.equal((await s.queryArtists(query)).total, 0);
  f.change(1, f.fields(0)); await verify();
  await s.close(); rmSync(review); s = f.reopen();
  assert.equal((await s.queryArtists(query)).total, 0);
  await s.close();
  const after = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(after.prepare('SELECT * FROM artist_albums ORDER BY artist_id').all(), rowsBefore);
  assert.equal(after.prepare('SELECT count(*) n FROM album_credit_evidence').get()?.n, 0);
  after.close();
});

test('联名艺人的别名只在两张核准发行均在场时归一，原曲和另一版始终保留', async t => {
  const dir = temporaryDirectory(), f = fixture(dir);
  t.after(async () => { await f.service.close(); rmSync(dir, { recursive: true, force: true }); });
  const credit = (n: number) => ['甲乐手', n <= 2 ? '乙乐手' : '艺名乙', ...(n % 2 ? [] : ['合作丙'])];
  const fields = (n: number) => ({ album: '同名作品', title: '曲目' + n, artist: credit(n).join('、'), artists: credit(n) });
  for (let i = 1; i <= 4; i++) f.change(i, fields(i));
  const port = f.options.localAlbums.privateMobile, current = port.current;
  const groups = () => {
    const raw = current({ kind: 'members', rootId: null, albumKey: null, trackId: null, editionId: null,
      groupHash: null, offset: 0, limit: 100, query: '' }).items;
    return [0, 2].map(index => {
      const versionLabel = index === 0 ? '首版' : '再版';
      const album = { ...raw[index]!.album, versionLabel, trackCount: 2 };
      const rows = raw.slice(index, index + 2).map(row => ({ ...row, album }));
      const key = albumCreditKey(albumCreditInput(JSON.stringify([album.rootId, album.id]), album, rows.map(row => ({
        payload: JSON.stringify(row.member!.fact.summary), album_artists: '[]',
        performers: JSON.stringify(row.member!.fact.summary.metadata.artists),
      }))));
      return { rows, key };
    });
  };
  const [first, second] = groups();
  writeFileSync(path.join(dir, 'album-artist-reviews.v1.json'), JSON.stringify({ version: 1, entries: [
    { key: first!.key, artists: credit(1).map(artistDigest) },
    { key: second!.key, artists: credit(3).map(artistDigest),
      joint: { reference: first!.key, from: artistDigest('艺名乙'), to: artistDigest('乙乐手') } },
  ] }));
  port.current = q => {
    const all = groups().flatMap(group => q.kind === 'groups' ? [{ ...group.rows[0]!, member: null }] : group.rows);
    const items = all.filter(r => (!q.albumKey || r.album.id === q.albumKey) && (!q.trackId || r.member!.fact.summary.track.id === q.trackId));
    return { revision: port.revision(), total: items.length, items: items.slice(q.offset, q.offset + q.limit) };
  };
  const joint = async () => (await f.service.queryArtistAlbums({ artistId: localArtistId('乙乐手'),
    relation: 'albums', offset: 0, limit: 10 })).items.map(a => a.versionLabel).sort();
  const alias = () => f.service.artist(localArtistId('艺名乙'));
  assert.deepEqual(await joint(), ['首版', '再版'].sort());
  assert.equal((await alias()).trackCount, 2);
  assert.equal((await alias()).albumCount, 0);
  f.change(1, { ...fields(1), title: '有变' });
  assert.deepEqual(await joint(), []);
  assert.equal((await alias()).albumCount, 1);
  f.change(1, fields(1));
  assert.deepEqual(await joint(), ['首版', '再版'].sort());
  assert.equal((await alias()).albumCount, 0);
});

test('署名仅在提交后用于 Mac 与手机展示，原摘要、目录分组和陈旧版本不受影响', async t => {
  const dir = temporaryDirectory();
  const f = oneRelease(dir, [['主唱甲'], ['主唱甲'], ['主唱甲', '合作乙']]);
  const store = new LibraryGovernanceStore(path.join(dir, 'governance.sqlite'));
  const g = new GovernanceOverlayProjector(store);
  const s = createLocalArtistSearchService({ ...f.options, governanceProjector: g });
  t.after(async () => { await s.close(); await f.service.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const port = f.options.localAlbums.privateMobile;
  const item = port.current({ kind: 'groups', rootId: null, albumKey: null, trackId: null, editionId: null,
    groupHash: null, offset: 0, limit: 10, query: '' }).items[0]!.album;
  f.approve('主唱甲');
  assert.equal(g.presentAlbumCredits(item), item);
  await s.refresh();
  assert.deepEqual(g.presentAlbumCredits(item).artists, ['主唱甲']);
  assert.deepEqual(g.presentAlbumCredits(item, port.revision()).artists, ['主唱甲']);
  assert.equal(g.presentAlbumCredits(item, '过期目录'), item);
  for (const patch of [{ versionLabel: '再版' }, { title: '别的作品' }, { trackCount: 5 }, { revision: '过期' }]) {
    const other = { ...item, ...patch }; assert.equal(g.presentAlbumCredits(other), other);
  }
  assert.deepEqual(item.artists, ['主唱甲', '合作乙']);
  assert.deepEqual(g.projectLocalAlbumSummary(item).artists, item.artists);
  f.change(2, { ...f.fields(1), title: '已编辑' });
  await s.refresh();
  assert.equal(g.presentAlbumCredits(item), item);
});

type TestRole = { kind: 'lead' | 'joint' | 'various' | 'master'; artists: string[]; basis: 'lineup' | 'cue' | 'release' | 'tag' };
function roleFile(directory: string, decision: TestRole): string {
  const db = new DatabaseSync(path.join(directory, 'catalog.sqlite'), { readOnly: true });
  const row = db.prepare('SELECT id,payload FROM albums').get()!;
  const album = JSON.parse(String(row.payload)) as LocalAlbumSummary;
  const input = albumCreditInput(String(row.id), album, db.prepare('SELECT * FROM tracks').all());
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const original = db.prepare("SELECT artist_id FROM artist_albums WHERE relation='albums' ORDER BY artist_id").all();
  const ref = hash(String(row.id));
  const proof = hash(JSON.stringify([1, albumCreditKey(input), album.masterKind ?? null, album.artists,
    original.map(a => String(a.artist_id).slice('local-artist:'.length))]));
  db.close();
  const entries = [{ ref, proof, ...decision, evidence: hash('合成发行凭证') }];
  const file = path.join(directory, 'album-artist-roles.v1.json');
  writeFileSync(file, JSON.stringify({ version: 1, entries, checksum: hash(JSON.stringify(entries)) }));
  return file;
}

test('同水位仅将核对过的客串还给参与页，分轨署名、全文检索和撤回保持完整', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['客串乙', '主唱甲']]);
  let s = f.service;
  const list = { query: '', offset: 0, limit: 10, primaryOnly: true };
  const primary = async () => (await s.queryArtists(list)).items.map(a => a.name).sort();
  const guest = localArtistId('客串乙');
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await primary(), []);
  await s.close();
  const n = f.scans();
  const file = roleFile(dir, { kind: 'lead', artists: ['主唱甲'], basis: 'lineup' });
  s = f.reopen();
  const check = async () => {
    assert.deepEqual(await primary(), ['主唱甲']);
    assert.equal((await s.artist(guest)).albumCount, 0);
    assert.equal((await s.queryArtistAlbums({ artistId: guest, relation: 'appearsOn', offset: 0, limit: 10 })).total, 1);
    assert.equal((await s.queryArtistTracks({ artistId: guest, offset: 0, limit: 10 })).total, 1);
    assert.equal((await s.search({ query: '客串乙', offset: 0, limit: 10 })).albums.total, 1);
  };
  await check(); assert.equal(f.scans(), n);
  await s.close(); s = f.reopen(); await check(); assert.equal(f.scans(), n);
  f.refreshGroups(); await check(); await s.rebuild(); await check();
  await s.close(); rmSync(file); s = f.reopen();
  assert.deepEqual(await primary(), []); assert.equal((await s.artist(guest)).albumCount, 1);
});

test('正式联名同时上墙，后续明确标签与成员变更使本版核准失效', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['甲乐手', '乙乐手', '客座丙']]);
  let s = f.service;
  const primary = async () => (await s.queryArtists({ query: '', offset: 0, limit: 10, primaryOnly: true })).items.map(a => a.name).sort();
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await primary(), []); await s.close();
  roleFile(dir, { kind: 'joint', artists: ['乙乐手', '甲乐手'], basis: 'lineup' }); s = f.reopen();
  assert.deepEqual(await primary(), ['乙乐手', '甲乐手'].sort());
  assert.equal((await s.artist(localArtistId('客座丙'))).albumCount, 0);
  f.change(1, { ...f.fields(0), title: '其他版本' });
  assert.deepEqual(await primary(), []);
  f.change(1, { ...f.fields(0), albumArtist: '明确主艺', albumArtists: ['明确主艺'] });
  assert.deepEqual(await primary(), ['明确主艺']);
});

test('群星不平摊给演出者，检索可命中核准名，损坏清单安全撤回并复原原有 FTS', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['歌手甲'], ['歌手乙']]);
  let s = f.service;
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  const search = () => s.search({ query: '群星', offset: 0, limit: 10 });
  assert.equal((await search()).albums.total, 0); await s.close();
  const file = roleFile(dir, { kind: 'various', artists: ['群星'], basis: 'release' });
  s = f.reopen(); const result = await search();
  assert.equal(result.albums.total, 1); assert.equal(result.artists.total, 1);
  assert.equal((await s.artist(localArtistId('歌手甲'))).albumCount, 0);
  await s.rebuild(); assert.equal((await search()).albums.total, 1);
  await s.close(); writeFileSync(file, '{"version":1,'); s = f.reopen();
  assert.equal((await search()).albums.total, 0); assert.equal((await search()).artists.total, 0);
  await s.close();
  const db = new DatabaseSync(path.join(dir, 'catalog.sqlite'));
  try { db.exec("INSERT INTO documents_fts(documents_fts) VALUES('integrity-check')"); } finally { db.close(); }
});

test('整轨来源只补展示，分轨备份不另建主专辑；版本标记变化立即失效', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['演出甲'], ['演出乙']]);
  const port = f.options.localAlbums.privateMobile, original = port.current;
  let label = '双碟首版';
  port.current = request => {
    const page = original(request);
    return { ...page, items: page.items.map(r => ({ ...r, album: { ...r.album, masterKind: 'whole-disc-split', versionLabel: label } })) };
  };
  let s = f.service;
  const query = { query: '', offset: 0, limit: 10, primaryOnly: true };
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  await s.queryArtists(query); await s.close();
  roleFile(dir, { kind: 'master', artists: ['演出甲'], basis: 'cue' });
  let display = new Map<string, LocalAlbumSummary>();
  s = createLocalArtistSearchService({ ...f.options, governanceProjector: {
    artistIndexRevision: () => '1', projectLocalMetadata: (_id, m) => m, canonicalizeArtistName: n => n,
    expandAliasSearchTerms: n => [n], replaceAlbumCredits: c => { display = new Map(c); },
  } });
  assert.equal((await s.queryArtists(query)).total, 0);
  assert.deepEqual(Array.from(display.values(), a => a.artists), [['演出甲']]);
  f.refreshGroups(); await s.queryArtists(query); assert.equal(display.size, 1);
  label = '再版'; f.refreshGroups(); await s.queryArtists(query); assert.equal(display.size, 0);
});

test('空数组不抹掉已核准且全版一致的专辑艺人文本，冲突时不采纳', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['演出甲'], ['独唱乙']]);
  const fields = (i: number) => ({ ...f.fields(i), albumArtists: [], albumArtist: '演出甲' });
  f.change(1, fields(0)); f.change(2, fields(1));
  let s = f.service;
  const primary = async () => (await s.queryArtists({ query: '', offset: 0, limit: 10, primaryOnly: true })).items.map(a => a.name);
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(await primary(), []); await s.close();
  roleFile(dir, { kind: 'lead', basis: 'tag', artists: ['独唱乙'] });
  s = f.reopen(); assert.deepEqual(await primary(), []); await s.close();
  roleFile(dir, { kind: 'lead', basis: 'tag', artists: ['演出甲'] });
  s = f.reopen(); assert.deepEqual(await primary(), ['演出甲']);
  f.change(2, { ...fields(1), albumArtist: '另一人' });
  assert.deepEqual(await primary(), []);
});

test('错误的人员、发行键或校验和均不能获得正式专辑署名，未核准推定保持原样', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['歌手甲', '客串乙']]);
  let s = f.service;
  const wall = () => s.queryArtists({ query: '', offset: 0, limit: 10, primaryOnly: true });
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal((await wall()).total, 0); await s.close();
  roleFile(dir, { kind: 'lead', artists: ['不存在的主唱'], basis: 'lineup' });
  s = f.reopen(); assert.equal((await wall()).total, 0); await s.close();
  const file = roleFile(dir, { kind: 'lead', artists: ['歌手甲'], basis: 'lineup' });
  const checked = JSON.parse(readFileSync(file, 'utf8'));
  const hash = (obj: unknown) => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
  const a = checked.entries[0];
  for (const entries of [[{ ...a, ref: '0'.repeat(64) }], [{ ...a, kind: 'joint' }], [a, a],
    [a, { ...a, ref: '0'.repeat(64), artists: ['HASH(0x120)'] }], [{ ...a, artists: ['客串乙'] }]]) {
    const checksum = entries[0].artists[0] === '客串乙' ? checked.checksum : hash(entries);
    writeFileSync(file, JSON.stringify({ version: 1, entries, checksum }));
    s = f.reopen(); assert.equal((await wall()).total, 0); await s.close();
  }
});

test('只在专辑层补出的姓名不能作为拆分合作曲目的人名证据，撤回不留关联', async t => {
  const dir = temporaryDirectory(), f = oneRelease(dir, [['甲主唱&乙歌手'], ['乙歌手']]);
  let s = f.service;
  t.after(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });
  const query = { query: '', offset: 0, limit: 10 };
  const initial = (await s.queryArtists(query)).items;
  assert.deepEqual(initial.map(a => a.trackCount), [1, 1]);
  await s.close();
  const file = roleFile(dir, { kind: 'lead', artists: ['甲主唱'], basis: 'release' });
  s = f.reopen();
  assert.equal((await s.artist(localArtistId('甲主唱'))).trackCount, 0);
  assert.equal((await s.artist(localArtistId('乙歌手'))).trackCount, 1);
  await s.close(); rmSync(file);
  s = f.reopen();
  assert.deepEqual((await s.queryArtists(query)).items, initial);
});
