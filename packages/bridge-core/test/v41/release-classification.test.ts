import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createLocalAlbumOwnerService } from '../../src/collection/local-album-browser/owner-port.js';
import { authorizeSourceDirectory } from '../../src/recording/source-files.js';
import { readLibraryOperationLine, type LibraryOperationEvent } from '../../src/shared/library-operation-log.js';
import { missingArtistLink, classifiedAlbumKey, inferDirectoryRelease, inferMultiDiscRelease, recoverAdvertisedArtist, releaseTrackMetadata, type MultiDiscInput, type ReleaseEvidence } from '../../src/collection/local-album-browser/release-classification.js';

const directory = '艺人/演唱会 Live 2020';
const tracks = (): ReleaseEvidence[] => Array.from({ length: 12 }, (_, i) => [
  directory + '/' + String(i + 1).padStart(2, '0') + ' 曲名.flac',
  i % 3 ? '误写的专辑 ' + i : '演唱会 Live 2020', i % 3 ? '其他人 ' + i : '歌手', '歌手', i + 1, 1, '曲名', '[]',
]);
test('专辑名被分散写入时，以目录、曲序及一致专辑艺人交叉核实，扫描缺一首也不补造曲目', () => {
  const rows = tracks();
  rows.splice(4, 1);
  const plan = inferDirectoryRelease(directory, rows);
  assert.equal(plan?.title, '演唱会 Live 2020');
  assert.equal(plan?.owner, '歌手');
  assert.deepEqual(inferDirectoryRelease(directory, rows.reverse()), plan);
  rows[1]![4] = 2;
  assert.equal(inferDirectoryRelease(directory, rows), null);
});
test('同名发行按各自目录保留，混合版次、音频类型、盘号和冲突曲序不自动归并', () => {
  const title = '演唱会 Live 2020';
  assert.notEqual(classifiedAlbumKey('r','日版',title), classifiedAlbumKey('r','美版',title));
  assert.notEqual(classifiedAlbumKey('r','原版',title), classifiedAlbumKey('r','母带重制',title));
  for (const suffix of [' (Deluxe Edition)', ' [2019 Remaster]', ' Mono', ' 豪华版', ' SACD']) {
    const rows = tracks();
    rows[1]![1] = title + suffix;
    assert.equal(inferDirectoryRelease(directory, rows), null, suffix);
  }
  for (const mutation of [
    (r: ReleaseEvidence) => { r[5] = 2; }, (r: ReleaseEvidence) => { r[3] = '另一名艺人'; },
    (r: ReleaseEvidence) => { r[4] = 1; }, (r: ReleaseEvidence) => { r[0] = '02.wav'; },
  ]) {
    const rows = tracks(); mutation(rows[1]!); assert.equal(inferDirectoryRelease(directory, rows), null);
  }
  assert.equal(inferDirectoryRelease('群星/单曲合集', tracks()), null);
  assert.equal(inferDirectoryRelease('群星/Various Artists', tracks()), null);
});
test('只改派生字段，客串、多人标签、人工发行与原标签均保留', () => {
  const title = '演唱会 Live 2020';
  const album = { rootId:'r', id:classifiedAlbumKey('r',directory,title), title, artists:['歌手'], editionId:null };
  const original = { title:'歌名', album:'另一首歌', artist:'误标艺人', albumArtist:'歌手' };
  const value = releaseTrackMetadata(original, directory+'/01.flac', album);
  assert.deepEqual([value.artist,value.album], [original.artist,title]);
  assert.equal(original.artist, '误标艺人');
  assert.equal(original.album, '另一首歌');
  for (const extra of [{artist:'歌手 feat. 嘉宾'}, {artist:'嘉宾', artists:['嘉宾','歌手']}, {artist:'嘉宾',title:'合唱 (Live)'}]) {
    const input = { ...original,...extra };
    assert.equal(releaseTrackMetadata(input, directory+'/02.flac',album).artist, input.artist);
  }
  assert.deepEqual(releaseTrackMetadata(original, directory+'/01.flac',{...album,editionId:'手动指定'}),original);
});
test('广告占用艺人时只接受有文件名佐证的艺人或原专辑艺人', () => {
  assert.equal(recoverAdvertisedArtist('乐队/录音/乐队 - 曲名.mp3','[example.com分享]'),'乐队');
  assert.equal(recoverAdvertisedArtist('乐队 + 歌手/录音/乐队 - 曲名.mp3','[example.com]分享'),'乐队 + 歌手');
  assert.equal(recoverAdvertisedArtist('合辑/03.mp3','[example.com分享]'),'');
  assert.equal(recoverAdvertisedArtist('乐队/03.mp3','AC/DC'),'AC/DC');
});

test('分散标签中存在异名 SACD 时不吞版，独立客席保留，清除占位符不改原标签', () => {
  const rows = tracks();
  rows[1]![1] = '另一张 [SACD]';
  rows[1]![7] = '["SACD"]';
  assert.equal(inferDirectoryRelease(directory, rows), null);
  rows[1]![1] = '另一张';
  assert.equal(inferDirectoryRelease(directory, rows), null);
  const title = '演唱会 Live 2020';
  const album = {rootId:'r', id:classifiedAlbumKey('r',directory,title), title, artists:['原演唱'], editionId:null};
  const original = {title:'曲名', artist:'客席', artists:['客席','???'], album:'曲名'};
  const result = releaseTrackMetadata(original, directory+'/04.flac', album);
  assert.deepEqual(result.artists, ['客席']);
  assert.equal(result.artist, '客席');
  assert.deepEqual(original.artists, ['客席','???']);
});

test('缺少表演署名时需要目录和独立证据，冲突、合辑和无署名的单曲留空', () => {
  assert.equal(missingArtistLink('张学友/遥远的她/张学友.-.[遥远的她].wav', []), '张学友');
  assert.equal(missingArtistLink('黎明/专辑/01 爱不完.wav', ['黎明']), '黎明');
  assert.equal(missingArtistLink('黎明/专辑/01 爱不完.wav', ['嘉宾']), undefined);
  assert.equal(missingArtistLink('黎明/专辑/01 爱不完.wav', []), undefined);
  assert.equal(missingArtistLink('群星/歌单/群星 - 歌曲.wav', []), undefined);
  assert.equal(missingArtistLink('[Hires]AKB48音乐合集/公演音源/Team A/01.wav', []), 'AKB48');
  assert.equal(missingArtistLink('[Hires]AKB48音乐合集/个人单曲/01.wav', []), undefined);
});

test('7.3.3 方案 A+B：孙燕姿 2006 [4CD] 与 2010 [3CD] 各合并为独立多碟专辑，不跨发行目录合并，保留清晰版次标签', () => {
  const dir2006 = '孙燕姿/2006.09.22 - 孙燕姿 - 《My story,your song经典全纪录》[4CD]';
  const dir2010 = '孙燕姿/2010.01.28 - 孙燕姿 - 《My story,your song经典全纪录（2010香港特别版）》[3CD]';
  const mkDisc = (parentDir: string, discNumber: number, tags: string[]): MultiDiscInput => ({
    directory: `${parentDir}/CD${discNumber}`,
    discNumber,
    rows: tags.map((album, idx) => [
      `${parentDir}/CD${discNumber}/${String(idx + 1).padStart(2, '0')}. 歌曲${idx + 1}.wav`,
      album,
      '孙燕姿',
      '孙燕姿',
      idx + 1,
      null,
      `歌曲${idx + 1}`,
      album.includes('主打精华版') ? '["主打精华版"]' : album.includes('黑胶版') ? '["黑胶版"]' : '[]',
    ]),
  });

  const mixedTags = [
    'My Story, Your Song 经典全纪录 (主打精华版)',
    'My Story,Your Song 经典全记录',
    'My Story, Your Song 经典全记录 (双黑胶限量版)（黑胶版）',
    'My Story, Your Song 经典全纪录 (主打精华版)',
    '我要的幸福',
    'My Story,Your Song 经典全记录',
  ];
  const plan2006 = inferMultiDiscRelease(dir2006, [1, 2, 3, 4].map(d => mkDisc(dir2006, d, mixedTags)));
  const plan2010 = inferMultiDiscRelease(dir2010, [1, 2, 3].map(d => mkDisc(dir2010, d, mixedTags)));
  assert.ok(plan2006);
  assert.ok(plan2010);
  assert.equal(plan2006.owner, '孙燕姿');
  assert.equal(plan2010.owner, '孙燕姿');
  assert.deepEqual(JSON.parse(plan2010.versions), ['2010香港特别版']);
  assert.notEqual(
    classifiedAlbumKey('root-1', dir2006, plan2006.title),
    classifiedAlbumKey('root-1', dir2010, plan2010.title),
    '2006 [4CD] 与 2010 [3CD] 必须始终保持为两张独立发行专辑',
  );

  // 混封装格式（WAV + FLAC）与冲突版次（日版 vs 美版）不自动合并
  const mixedFmt = [
    mkDisc(dir2006, 1, ['My Story,Your Song 经典全记录']),
    {
      directory: `${dir2006}/CD2`,
      discNumber: 2,
      rows: [[`${dir2006}/CD2/01. 歌曲.flac`, 'My Story,Your Song 经典全记录', '孙燕姿', '孙燕姿', 1, null, '歌曲', '[]'] as ReleaseEvidence],
    },
  ];
  assert.equal(inferMultiDiscRelease(dir2006, mixedFmt), null, '不同封装格式绝不自动合并');

  const conflictingEditions: MultiDiscInput[] = [
    { directory: '艺人/某专辑/CD1', discNumber: 1, rows: [['艺人/某专辑/CD1/01.wav', '某专辑', '艺人', '艺人', 1, 1, '曲1', '["日版"]']] },
    { directory: '艺人/某专辑/CD2', discNumber: 2, rows: [['艺人/某专辑/CD2/01.wav', '某专辑', '艺人', '艺人', 1, 2, '曲2', '["美版"]']] },
  ];
  assert.equal(inferMultiDiscRelease('艺人/某专辑', conflictingEditions), null, '冲突版次绝不自动合并');

  // 高度碎片化纪念单碟（如 16 首里 12 首孤立原专辑标签，主标签与目录名吻合）可合并为 1 张，但混入 SACD 仍拒绝
  const fragmentedDir = '中岛美嘉/2019 - 15th Anniversary Best Album';
  const fragmentedRows: ReleaseEvidence[] = Array.from({ length: 16 }, (_, i) => [
    `${fragmentedDir}/${String(i + 1).padStart(2, '0')} Song.flac`,
    i < 4 ? '15th Anniversary Best Album' : `原专辑 ${i}`,
    '中岛美嘉',
    '中岛美嘉',
    i + 1,
    1,
    `Song ${i + 1}`,
    '[]',
  ]);
  const fragPlan = inferDirectoryRelease(fragmentedDir, fragmentedRows);
  assert.equal(fragPlan?.title, '15th Anniversary Best Album');
  fragmentedRows[7]![7] = '["SACD"]';
  assert.equal(inferDirectoryRelease(fragmentedDir, fragmentedRows), null, '碎片合集内混入 SACD 版本词时仍拒绝合并');
});

test('7.3.3 SQL 多碟聚合 + 冷读锚点快路（Item 1 & Item 5）：rememberVisibleAlbums 使艺术家直进多碟专辑命中 DIRECTORY_HINT', async t => {
  const temporary = process.env.TMPDIR!;
  assert.ok(isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  const directory = await mkdtemp(path.join(temporary, 'mousa-multidisc-anchor-'));
  const media = path.join(directory, 'media');
  await mkdir(media, { recursive: true });
  const repo = createCollectionRepository({ filePath: path.join(directory, 'collection.sqlite') });
  const events: LibraryOperationEvent[] = [];
  t.mock.method(console, 'info', (...args: unknown[]) => {
    for (const line of args) {
      const ev = typeof line === 'string' ? readLibraryOperationLine(line) : null;
      if (ev) events.push(ev);
    }
  });
  const owner = createLocalAlbumOwnerService({
    repository: repo,
    assertCurrent() {},
    readRootViews: async () => [{ root: repo.localCatalog.root(root.id), label: '华语', availability: 'ONLINE' }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  t.after(async () => { owner.close(); repo.close(); await rm(directory, { recursive: true, force: true }); });

  const source = repo.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repo.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const dir2010 = '孙燕姿/2010.01.28 - 孙燕姿 - 《My story,your song经典全纪录（2010香港特别版）》[3CD]';
  for (const disc of [1, 2, 3]) {
    for (let trk = 1; trk <= 4; trk += 1) {
      const asset = repo.localCatalog.registerAsset({
        commandId: randomUUID(),
        libraryRootId: root.id,
        expectedRootRevision: root.revision,
        relative: `${dir2010}/CD${disc}/${String(trk).padStart(2, '0')}. 歌曲${disc}_${trk}.wav`,
        sha256: null,
        sampleFrames: null,
        timebaseHz: null,
      });
      const track = repo.localCatalog.createTrack({ commandId: randomUUID(), assetId: asset.id, segment: null });
      repo.localCatalog.observeMetadata({
        commandId: randomUUID(),
        trackId: track.id,
        source: 'synthetic',
        parserVersion: 'verify-733',
        fields: {
          title: `歌曲${disc}_${trk}`,
          artist: '孙燕姿',
          albumArtist: '孙燕姿',
          album: trk === 1 ? 'My Story, Your Song 经典全纪录 (主打精华版)' : 'My Story,Your Song 经典全记录',
          track: String(trk),
          year: '2010',
        },
      });
    }
  }

  const page = await owner.queryAlbums({ rootId: root.id, query: '', filter: 'all', offset: 0, limit: 20 });
  assert.equal(page.total, 1, '3 张子碟目录应聚合为 1 张多碟专辑');
  const album = page.items[0]!;
  assert.equal(album.trackCount, 12);
  assert.equal(album.versionLabel, '2010香港特别版');

  // 模拟冷启动后未打开本地封面墙、直接从艺术家页进入该多碟专辑（仅记住可见专辑摘要，不建全库 Compact）
  const coldOwner = createLocalAlbumOwnerService({
    repository: repo,
    assertCurrent() {},
    readRootViews: async () => [{ root: repo.localCatalog.root(root.id), label: '华语', availability: 'ONLINE' }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  t.after(() => coldOwner.close());
  coldOwner.rememberVisibleAlbums([album]);
  const before = events.length;
  const detail = await coldOwner.queryAlbumTracks({ rootId: root.id, albumKey: album.id, offset: 0, limit: 50 });
  assert.equal(detail.total, 12);
  assert.deepEqual([...new Set(detail.items.map(i => i.disc))], [1, 2, 3]);
  const memberEvent = events.slice(before).find(e => e.action === 'albums.members-page');
  assert.equal(memberEvent?.code, 'DIRECTORY_HINT', '冷读艺术家页进入多碟专辑应命中目录子树锚点而非全库扫描');
});

test('Phase 1 源头治理：同目录多碟(CD1/CD2)+排除整轨备份、错刮外语专辑抢救、书名号精选与具名子碟目录合并', async t => {
  // 1. 同目录 2CD（徐小凤/谭咏麟模式）含 2 个无标签整轨备份镜像：分轨合并为 1 张 2CD 专辑且自动推碟号，整轨镜像不混入曲目表
  const dir2cd = '徐小凤/2000-1双情缘系列 2CD[香港版][WAV]/2000-1双情缘系列 2CD[香港版][WAV]';
  const rows2cd: ReleaseEvidence[] = [
    [`${dir2cd}/徐小凤.-.[1双情缘系列 CD1].wav`, null, null, null, null, null, null, '[]'],
    [`${dir2cd}/徐小凤.-.[1双情缘系列 CD2].wav`, null, null, null, null, null, null, '[]'],
    ...Array.from({ length: 6 }, (_, i): ReleaseEvidence => [
      `${dir2cd}/${String(i + 1).padStart(2, '0')} 曲A${i + 1}.wav`, '1双情缘系列   CD1 [香港版]', '徐小凤', '徐小凤', i + 1, null, `曲A${i + 1}`, '["香港版"]',
    ]),
    ...Array.from({ length: 6 }, (_, i): ReleaseEvidence => [
      `${dir2cd}/${String(i + 1).padStart(2, '0')} 曲B${i + 1}.wav`, '1双情缘系列   CD2 [香港版]', '徐小凤', '徐小凤', i + 1, null, `曲B${i + 1}`, '["香港版"]',
    ]),
  ];
  const plan2cd = inferDirectoryRelease(dir2cd, rows2cd);
  assert.ok(plan2cd, '同目录 CD1/CD2 应合并为单一多碟发行');
  assert.equal(plan2cd.title, '1双情缘系列 [香港版]');
  assert.equal(plan2cd.owner, '徐小凤');
  assert.equal(plan2cd.discFromAlbumTag, true);

  // 同目录 CD1 [香港版] 与 CD2 [日本版] 版本冲突仍拒绝合并
  const conflict2cd: ReleaseEvidence[] = [
    ...Array.from({ length: 4 }, (_, i): ReleaseEvidence => [
      `艺人/专辑/${String(i + 1).padStart(2, '0')} A.wav`, '某专辑 CD1 [香港版]', '艺人', '艺人', i + 1, null, `A${i}`, '["香港版"]',
    ]),
    ...Array.from({ length: 4 }, (_, i): ReleaseEvidence => [
      `艺人/专辑/${String(i + 1).padStart(2, '0')} B.wav`, '某专辑 CD2 [日本版]', '艺人', '艺人', i + 1, null, `B${i}`, '["日本版"]',
    ]),
  ];
  assert.equal(inferDirectoryRelease('艺人/专辑', conflict2cd), null, '不同地区的 CD1/CD2 绝不自动合并');

  // 2. 杨千嬅 Live 2015 模式：36 首全同 albumArtist，但部分单曲被错刮为毫不相干的外语 Deluxe 专辑
  const dirMiriam = "杨千嬅/[Hires]杨千嬅《Miriam Yeung Let's Begin World Tour Live 2015》[MORA 24-48]";
  const miriamRows: ReleaseEvidence[] = Array.from({ length: 16 }, (_, i) => [
    `${dirMiriam}/${String(i + 1).padStart(3, '0')}-Track${i + 1}.flac`,
    i < 5 ? "Miriam Yeung Let's Begin World Tour Live 2015"
      : i === 6 ? 'Frozen 2 (Original Motion Picture Soundtrack/Deluxe Edition)'
      : `Random Album ${i}`,
    i < 5 ? 'Miriam Yeung' : `Wrong Artist ${i}`,
    'Miriam Yeung',
    i + 1,
    1,
    `Track ${i + 1}`,
    i === 6 ? '["Deluxe"]' : '[]',
  ]);
  const miriamPlan = inferDirectoryRelease(dirMiriam, miriamRows);
  assert.equal(miriamPlan?.title, "Miriam Yeung Let's Begin World Tour Live 2015");
  assert.equal(miriamPlan?.owner, 'Miriam Yeung');

  // 3. 陈慧娴/林子祥书名号精选模式：每首歌写了原出处专辑，但目录名有明确《专辑名》且双路 1..N 连续
  const dirPriscilla = '陈慧娴/[Hires]陈慧娴《永远是你的陈慧娴》24-96';
  const priscillaRows: ReleaseEvidence[] = Array.from({ length: 10 }, (_, i) => [
    `${dirPriscilla}/${String(i + 1).padStart(2, '0')} 曲${i + 1}.flac`,
    `原专辑 ${i + 1}`,
    '陈慧娴',
    null,
    i + 1,
    null,
    `曲${i + 1}`,
    '[]',
  ]);
  const priscillaPlan = inferDirectoryRelease(dirPriscilla, priscillaRows);
  assert.equal(priscillaPlan?.title, '永远是你的陈慧娴');
  assert.equal(priscillaPlan?.owner, '陈慧娴');

  // 4. 扁平单目录显式多碟（disc=1, disc=2，每碟均连贯 >=2 首）
  const flatMultiRows: ReleaseEvidence[] = [
    ...Array.from({ length: 4 }, (_, i): ReleaseEvidence => [
      `艺人/双碟专辑/1-${String(i + 1).padStart(2, '0')}.flac`, i === 0 ? '双碟专辑' : `散落${i}`, '艺人', '艺人', i + 1, 1, `D1T${i + 1}`, '[]',
    ]),
    ...Array.from({ length: 4 }, (_, i): ReleaseEvidence => [
      `艺人/双碟专辑/2-${String(i + 1).padStart(2, '0')}.flac`, '双碟专辑', '艺人', '艺人', i + 1, 2, `D2T${i + 1}`, '[]',
    ]),
  ];
  const flatMultiPlan = inferDirectoryRelease('艺人/双碟专辑', flatMultiRows);
  assert.equal(flatMultiPlan?.title, '双碟专辑');

  // 5. SQL 端到端验证：同目录 2CD + 2 个无标签整轨镜像，SQL 与 JS 一致分成 1 张 2CD 分轨专辑（disc=1/2）与独立整轨组
  const temporary = process.env.TMPDIR!;
  assert.ok(isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  const directory = await mkdtemp(path.join(temporary, 'mousa-phase1-same-dir-2cd-'));
  const media = path.join(directory, 'media');
  await mkdir(media, { recursive: true });
  const repo = createCollectionRepository({ filePath: path.join(directory, 'collection.sqlite') });
  const owner = createLocalAlbumOwnerService({
    repository: repo,
    assertCurrent() {},
    readRootViews: async () => [{ root: repo.localCatalog.root(root.id), label: '华语', availability: 'ONLINE' }],
    readArtwork: async () => ({ image: null, status: 'ready' }),
  });
  t.after(async () => { owner.close(); repo.close(); await rm(directory, { recursive: true, force: true }); });
  const source = repo.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repo.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const addTrack = (relative: string, fields: Record<string, string>) => {
    const asset = repo.localCatalog.registerAsset({
      commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision,
      relative, sha256: null, sampleFrames: null, timebaseHz: null,
    });
    const track = repo.localCatalog.createTrack({ commandId: randomUUID(), assetId: asset.id, segment: null });
    if (Object.keys(fields).length > 0) {
      repo.localCatalog.observeMetadata({ commandId: randomUUID(), trackId: track.id, source: 'synthetic', parserVersion: 'p1', fields });
    }
  };
  addTrack(`${dir2cd}/徐小凤.-.[1双情缘系列 CD1].wav`, {});
  addTrack(`${dir2cd}/徐小凤.-.[1双情缘系列 CD2].wav`, {});
  for (const disc of [1, 2]) {
    for (let trk = 1; trk <= 4; trk++) {
      addTrack(`${dir2cd}/${String(trk).padStart(2, '0')} 曲${disc}_${trk}.wav`, {
        title: `曲${disc}_${trk}`, artist: '徐小凤', albumArtist: '徐小凤', album: `1双情缘系列   CD${disc} [香港版]`, track: String(trk),
      });
    }
  }
  const page = await owner.queryAlbums({ rootId: root.id, query: '', filter: 'all', offset: 0, limit: 20 });
  const splitAlbum = page.items.find(a => a.trackCount === 8);
  assert.ok(splitAlbum, '应合并出 1 张包含 8 首分轨的 2CD 专辑');
  assert.equal(splitAlbum.title, '1双情缘系列 [香港版]');
  const detail = await owner.queryAlbumTracks({ rootId: root.id, albumKey: splitAlbum.id, offset: 0, limit: 20 });
  assert.deepEqual(detail.items.map(i => [i.disc, i.trackNumber]), [[1, 1], [1, 2], [1, 3], [1, 4], [2, 1], [2, 2], [2, 3], [2, 4]]);
});
