import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { LocalAlbumSummary, LocalAlbumTrackPage, LocalLibraryTrackDetail } from '@music-bridge/contracts';
import { isLocalAlbumTrackPage } from '@music-bridge/contracts';
import { LibraryGovernanceStore } from '../../src/governance/store.js';
import {
  GovernanceOverlayProjector,
  cleanArtistCreditList,
  isGarbledArtistCredit,
  sanitizeArtistCredit,
} from '../../src/governance/overlay-projector.js';
import { foldAlbumsIntoWorks } from '../../src/governance/work-folding.js';
import { inferDirectoryRelease, type ReleaseEvidence } from '../../src/collection/local-album-browser/release-classification.js';
import { createLocalArtistSearchService, localArtistId } from '../../src/collection/local-artist-search.js';

function tmpDir(prefix: string): string {
  const root = process.env.TMPDIR ?? '/Volumes/LifeWeave/Developer/CommandLine/tmp';
  return mkdtempSync(path.join(root, prefix));
}

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function makeTrackDetail(n: number, rootId: string, title: string, artist?: string, album?: string): LocalLibraryTrackDetail {
  const meta = { title, ...(artist ? { artist } : {}), ...(album ? { album } : {}) };
  return {
    track: { id: uid(n), assetId: uid(1000 + n), selectionRevision: '1', segment: null },
    asset: {
      id: uid(1000 + n), libraryRootId: rootId, sourceRootId: uid(9001),
      rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: '4410000', timebaseHz: 44100,
    },
    metadata: {
      raw: meta,
      override: null,
      effective: meta,
    },
    versionTokens: [],
    editions: [],
    fileParameters: null,
  };
}

function makeAlbum(partial: Partial<LocalAlbumSummary> & { id: string; rootId: string; title: string }): LocalAlbumSummary {
  return {
    kind: 'source-directory',
    editionId: null,
    artists: ['张学友'],
    year: '1992',
    versionLabel: null,
    trackCount: 10,
    representativeTrackId: uid(1),
    revision: 'rev-1',
    artworkAvailable: true,
    artworkState: 'available',
    statuses: ['has-artwork'],
    ...partial,
  };
}

test('Phase 2 标杆闭环 1 & 2：陈明双格式 WAV 优先+APE 标签继承与一键回滚；Taylor Swift 1989 坏轨 WAV 隔离保用 FLAC', t => {
  const dir = tmpDir('mousa-gov-p2-');
  const dbPath = path.join(dir, 'library-governance.v1.sqlite');
  const store = new LibraryGovernanceStore(dbPath);
  const projector = new GovernanceOverlayProjector(store);
  const roProjector = new GovernanceOverlayProjector(dbPath);
  t.after(() => { store.close(); roProjector.invalidate(); rmSync(dir, { recursive: true, force: true }); });

  const rootId = uid(500);
  const chenDir = '陈明/红颜知己';
  // 模拟 3 对 WAV + APE（陈明模式）：WAV 无内嵌标签，APE 有完整标签
  const rawItems = [1, 2, 3].flatMap((i, idx) => [
    { facts: makeTrackDetail(i, rootId, `0${i}`, '', ''), disc: 1, trackNumber: i, sequence: idx * 2 + 1, statuses: ['has-artwork' as const] },
    { facts: makeTrackDetail(10 + i, rootId, `曲目${i}`, '陈明', '红颜知己'), disc: 1, trackNumber: i, sequence: idx * 2 + 2, statuses: ['has-artwork' as const] },
  ]);
  const baseAlbum = makeAlbum({
    id: 'directory-chenming', rootId, title: '红颜知己', artists: ['陈明'], trackCount: 6,
    representativeTrackId: uid(11), // 故意指向即将被隐藏的 APE 曲目
    lyricsStats: { missing: 6, unchecked: 0, online: true, checkedAt: null },
    lyricsPresence: 'false',
    statuses: ['has-artwork', 'missing-lyrics'],
  });
  const basePage: LocalAlbumTrackPage = {
    albumKey: baseAlbum.id, rootId, offset: 0, limit: 100, album: baseAlbum, total: 6, hasMore: false, items: rawItems,
  };

  // 应用批次：WAV 设为主源 + 继承 APE 标签，APE 标为 redundant_format_archived
  const batch = store.applyTrackSourceBindingsBatch({
    action: 'pcm_dedup_wav_primary',
    title: '陈明《红颜知己》PCM 实证 WAV 优先合并',
    bindings: [1, 2, 3].flatMap(i => [
      {
        trackId: uid(i), assetId: uid(1000 + i), rootId, relativeDir: chenDir, relativePath: `${chenDir}/0${i}.wav`,
        sourceRole: 'primary' as const, pcmSha256: `sha-${i}`, format: 'WAV', sampleRate: 44100, bitDepth: 16, updatedAt: Date.now(),
      },
      {
        trackId: uid(10 + i), assetId: uid(1010 + i), rootId, relativeDir: chenDir, relativePath: `${chenDir}/0${i}.ape`,
        sourceRole: 'redundant_format_archived' as const, primaryTrackId: uid(i), pcmSha256: `sha-${i}`, format: 'APE',
        sampleRate: 44100, bitDepth: 16, reason: 'PCM 1:1 全同，已由 WAV 接管主源并继承标签', updatedAt: Date.now(),
      },
    ]),
    overlayUpserts: [1, 2, 3].map(i => ({
      trackId: uid(i), role: 'playable_track' as const, title: `曲目${i}`, artist: '陈明', canonicalArtist: '陈明',
      album: '红颜知己', confidence: 1.0, ruleSource: 'pcm-mirror-inherit', updatedAt: Date.now(),
    })),
  });
  projector.invalidate();
  roProjector.invalidate();

  const resolveDir = () => chenDir;
  const projected = projector.projectLocalAlbumTrackPage(basePage, resolveDir);
  assert.equal(projected.total, 3, '陈明专辑曲目应从 6 首精确收敛为 3 首 WAV');
  assert.equal(projected.album.trackCount, 3);
  assert.equal(projected.album.representativeTrackId, uid(1), '代表曲目应自动切至存活 WAV 主源');
  assert.deepEqual(projected.items.map(i => i.facts.track.id), [uid(1), uid(2), uid(3)]);
  assert.deepEqual(projected.items.map(i => i.displayMetadata?.title), ['曲目1', '曲目2', '曲目3'], 'WAV 应无损继承 APE 曲名');
  assert.ok(isLocalAlbumTrackPage(projected, { albumKey: baseAlbum.id, rootId, offset: 0, limit: 100 }, projected.album), '过滤后必须严格满足 LocalAlbumTrackPage 合约');

  // 跨线程只读 WAL 投影器验证（Mobile / Dataset Owner Worker 同口径）
  assert.equal(roProjector.isSuppressedTrack(uid(11)), true);
  assert.equal(roProjector.isSuppressedTrack(uid(1)), false);
  assert.equal(roProjector.getQuarantineSummaryForDir(rootId, chenDir)?.redundantCount, 3);

  // 一键回滚验证：必须 100% 恢复原 6 首状态且移除继承的覆盖
  const rev = store.revertTrackSourceBindingsBatch(batch.batchId);
  assert.equal(rev.revertedBindings, 6);
  assert.equal(rev.revertedOverlays, 3);
  projector.invalidate();
  const afterRevert = projector.projectLocalAlbumTrackPage(basePage, resolveDir);
  assert.equal(afterRevert.total, 6);
  assert.equal(afterRevert.items[0]!.displayMetadata, undefined);

  // 坏轨 WAV 隔离验证（Taylor Swift 1989 模式）：坏 WAV 标 corrupted_duplicate，完好 FLAC 保留
  const tsDir = 'Taylor Swift/Taylor Swift - 1989 (2014) [Vinyl] [24bit FLAC]';
  store.applyTrackSourceBindingsBatch({
    action: 'pcm_quarantine_corrupt_wav',
    title: 'Taylor Swift 1989 实锤坏轨 WAV 隔离',
    bindings: [
      {
        trackId: uid(201), assetId: uid(1201), rootId, relativeDir: tsDir, relativePath: `${tsDir}/01 Clean.wav`,
        sourceRole: 'corrupted_duplicate', pcmSha256: 'same-clean-sha', format: 'WAV', reason: '13 份 WAV 解码全同为 Clean', updatedAt: Date.now(),
      },
      {
        trackId: uid(202), assetId: uid(1202), rootId, relativeDir: tsDir, relativePath: `${tsDir}/01 Welcome to New York.flac`,
        sourceRole: 'primary', pcmSha256: 'intact-flac-1', format: 'FLAC', sampleRate: 96000, bitDepth: 24, updatedAt: Date.now(),
      },
    ],
  });
  projector.invalidate();
  assert.equal(projector.isSuppressedTrack(uid(201)), true, '实锤坏轨 WAV 必须隐藏且禁播');
  assert.equal(projector.isSuppressedTrack(uid(202)), false, '完好 24/96 FLAC 必须保留为主源');
  assert.equal(projector.getQuarantineSummaryForDir(rootId, tsDir)?.corruptCount, 1);

  // 物理清理后重扫幂等门禁：当 1 首坏轨 WAV 已从磁盘移除、专辑仅剩 1 首主轨（或加新歌变为 2 首但不再满足 prim+sup）时，trackCount 不被误扣为 0
  const postCleanupAlbum = makeAlbum({ id: 'ts-1989', rootId, title: '1989', trackCount: 2, representativeTrackId: uid(202) });
  const preCleanupProjected = projector.projectLocalAlbumSummary(postCleanupAlbum, () => tsDir);
  assert.equal(preCleanupProjected.trackCount, 1, '清理前 2 轨（1 主 + 1 坏轨）准确扣减为 1 轨');
  const alreadyCleanedAlbum = makeAlbum({ id: 'ts-1989', rootId, title: '1989', trackCount: 1, representativeTrackId: uid(202) });
  const postCleanupProjected = projector.projectLocalAlbumSummary(alreadyCleanedAlbum, () => tsDir);
  assert.equal(postCleanupProjected.trackCount, 1, '物理清理重扫后已只剩 1 主轨，绝不重复扣减');

  // 封面按 album_key 优先隔离（解决混放目录串封面）
  store.upsertArtworkOverride({
    albumKey: 'directory-ed-A', rootId, relativeDir: '混放目录', filePath: '/tmp/a.jpg', sourceLabel: 'manual', width: 600, height: 600, updatedAt: Date.now(),
  });
  store.upsertArtworkOverride({
    albumKey: 'directory-ed-B', rootId, relativeDir: '混放目录', filePath: '/tmp/b.jpg', sourceLabel: 'manual', width: 600, height: 600, updatedAt: Date.now(),
  });
  projector.invalidate();
  assert.equal(projector.getArtworkOverride(rootId, '混放目录', 'directory-ed-A')?.filePath, '/tmp/a.jpg');
  assert.equal(projector.getArtworkOverride(rootId, '混放目录', 'directory-ed-B')?.filePath, '/tmp/b.jpg');
});

test('Phase 2 标杆闭环 5 & 6：多版本作品折叠（张学友《真情流露》多版 + 整轨备份收纳 + 空占位隐藏 + 锁定首选优先）', () => {
  const rootId = uid(600);
  const albums: LocalAlbumSummary[] = [
    makeAlbum({ id: 'a-t113', rootId, title: '真情流露 [T113-01胶圈版]', versionLabel: 'T113-01胶圈版', audioFormats: ['wav'] }),
    makeAlbum({ id: 'a-dsd', rootId, title: '真情流露 [香港DSD版]', versionLabel: '香港DSD版', audioFormats: ['dsd', 'wav'], masterKind: 'studio-master' }),
    makeAlbum({ id: 'a-flac', rootId, title: '真情流露 [引进版]', versionLabel: '引进版', audioFormats: ['flac'] }),
    makeAlbum({ id: 'a-backup', rootId, title: '1992-真情流露[香港首版][WAV]', trackCount: 1, masterKind: 'whole-disc-split', audioFormats: ['wav'] }),
    makeAlbum({ id: 'a-empty', rootId, title: '2001-坏CUE空壳', trackCount: 0, representativeTrackId: null, artworkAvailable: false, artworkState: 'missing', statuses: ['missing-artwork', 'cue-unsplit'] }),
    // 不同年份演唱会绝不可误折叠
    makeAlbum({ id: 'c-87', rootId, artists: ['谭咏麟'], title: '1987 演唱会 Live', year: '1987', audioFormats: ['wav'] }),
    makeAlbum({ id: 'c-89', rootId, artists: ['谭咏麟'], title: '1989 演唱会 Live', year: '1989', audioFormats: ['wav'] }),
  ];

  // 1. 默认自动选主：DSD/母带胜出，整轨备份收纳，0 曲目空壳隐藏，两场不同年份演唱会独立保留
  const autoRes = foldAlbumsIntoWorks(albums);
  assert.equal(autoRes.stats.hiddenEmptyCount, 1);
  assert.equal(autoRes.stats.foldedWholeDiscBackupCount, 1);
  assert.equal(autoRes.works.length, 3, '张学友 1 主卡 + 谭咏麟 87/89 两场独立演唱会');
  const jacky = autoRes.works.find(w => w.primary.artists[0] === '张学友')!;
  assert.equal(jacky.primary.id, 'a-dsd', '未手工锁定时 DSD/母带优先为主卡');
  assert.equal(jacky.editionCount, 3, '独立可播版本数为 3（不含整轨备份）');
  assert.equal(jacky.wholeDiscBackupCount, 1, '整轨备份收纳进抽屉');
  assert.equal(jacky.editions.length, 4, '抽屉内可切换全部 3 个发行版 + 1 个整轨备份');
  assert.equal(jacky.editions.at(-1)!.isWholeDiscBackup, true);

  // 2. 人工锁定首选（T113-01胶圈版）优先级高于自动选主
  const pinnedRes = foldAlbumsIntoWorks(albums, { isPinnedPrimary: a => a.id === 'a-t113' });
  const pinnedJacky = pinnedRes.works.find(w => w.primary.artists[0] === '张学友')!;
  assert.equal(pinnedJacky.primary.id, 'a-t113', '人工锁定首选版必须永远优先');
});

test('Phase 3 手机端作品折叠与精确分页校验（零 409 + 修订号联动）', async t => {
  const { createMobileLocalAlbumProjection } = await import('../../src/mobile/local-album-projection.js');
  const { mobileGroupHash } = await import('../../src/mobile/local-album-identity.js');
  const dir = tmpDir('mb-gov-p3-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  t.after(() => store.close());
  const projector = new GovernanceOverlayProjector(store);

  const datasetId = uid(700);
  const rootId = uid(701);
  const a1 = makeAlbum({ id: `directory-${'1'.repeat(64)}`, rootId, title: '真情流露 [香港DSD版]', versionLabel: '香港DSD版', audioFormats: ['dsd'], masterKind: 'studio-master' });
  const a2 = makeAlbum({ id: `directory-${'2'.repeat(64)}`, rootId, title: '真情流露 [台湾首版]', versionLabel: '台湾首版', audioFormats: ['wav'] });
  const a3 = makeAlbum({ id: `directory-${'3'.repeat(64)}`, rootId, title: '1992-真情流露[整轨]', trackCount: 1, masterKind: 'whole-disc-split', audioFormats: ['wav'] });
  const a4 = makeAlbum({ id: `directory-${'4'.repeat(64)}`, rootId, title: '0曲目空壳', trackCount: 0, representativeTrackId: null, artworkAvailable: false, artworkState: 'missing' });
  const a5 = makeAlbum({ id: `directory-${'5'.repeat(64)}`, rootId, artists: ['王菲'], title: '浮躁', versionLabel: '香港首版', audioFormats: ['wav'] });
  const allRows = [a1, a2, a3, a4, a5].map(album => ({
    album,
    groupHash: mobileGroupHash(album.rootId, album.id),
    artworkSourceRevision: 'a'.repeat(64),
    member: null,
  }));

  const proj = createMobileLocalAlbumProjection({
    collection: {} as never,
    datasetId,
    ownerEpoch: uid(702),
    assertCurrent() {},
    governanceProjector: projector,
    localAlbums: {
      privateMobile: {
        refresh: async () => {},
        revision: () => 'rev-p3-1',
        read: async () => ({ revision: 'rev-p3-1', total: allRows.length, items: allRows }),
        current: () => ({ revision: 'rev-p3-1', total: allRows.length, items: allRows }),
        allGroups: () => ({ revision: 'rev-p3-1', total: allRows.length, items: allRows }),
      },
      getArtwork: async () => { throw new Error('unused'); },
    },
  });

  // 1. 手机端分页读取：5 张原始专辑 → 折叠为 2 张主卡（张学友《真情流露》+ 王菲《浮躁》），整轨与空壳收拢
  const page1 = proj.catalog({
    operation: 'listAlbums', serverId: uid(703), offset: 0, limit: 1, q: '', albumId: null, itemId: null, expectedRevision: null,
  });
  assert.equal(page1.total, 2, '手机端主专辑墙应折叠为 2 张主卡');
  assert.equal(page1.items.length, 1);
  assert.equal(page1.items[0]!.title, '真情流露 [香港DSD版]');
  assert.equal((page1.items[0] as { editionLabel: string }).editionLabel, '香港DSD版 · 2版');

  const page2 = proj.catalog({
    operation: 'listAlbums', serverId: uid(703), offset: 1, limit: 1, q: '', albumId: null, itemId: null, expectedRevision: page1.libraryRevision,
  });
  assert.equal(page2.total, 2);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0]!.title, '浮躁');
  assert.equal((page2.items[0] as { editionLabel: string }).editionLabel, '香港首版');

  // 2. 治理状态变化时 libraryRevision 必须自动推进，促使 iOS 刷新缓存
  const revBefore = proj.catalogRevision();
  store.applyTrackSourceBindingsBatch({
    action: 'pcm_quarantine_corrupt_wav',
    title: '触发修订推进测试',
    bindings: [{
      trackId: uid(799), assetId: uid(1799), rootId, relativeDir: 'x', relativePath: 'x/01.wav',
      sourceRole: 'corrupted_duplicate', updatedAt: Date.now(),
    }],
  });
  projector.invalidate();
  const revAfter = proj.catalogRevision();
  assert.notEqual(revAfter, revBefore, '治理库屏蔽变更必须推进手机端 libraryRevision');
});

test('Round 2 精准治理：A03 大小写/缺专辑分轨归并、A05 古典乐章归并、C06 中文合唱个人补链与保护、E02 异常年份清洗、F02 整轨标识同步', async t => {
  const dir = tmpDir('mb-gov-r2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  t.after(() => store.close());
  const projector = new GovernanceOverlayProjector(store);
  const rootId = uid(800);

  // 1. A03 路径 A-0a：大小写/全半角差异 + 跨格式（...3mm vs ...3MM, Coldplay 2首单曲, LoveLive全半角, Grammy VA）
  const easonRows: ReleaseEvidence[] = [
    ['陈奕迅/2012-08-10 ...3mm/01 重口味.flac', '...3mm', '陈奕迅', null, 1, null, '重口味', '[]'],
    ['陈奕迅/2012-08-10 ...3mm/02 非礼.flac', '...3mm', '陈奕迅', null, 2, null, '非礼', '[]'],
    ['陈奕迅/2012-08-10 ...3mm/04 碌卡.m4a', '...3MM', '陈奕迅', null, 4, null, '碌卡', '[]'],
  ];
  assert.equal(inferDirectoryRelease('陈奕迅/2012-08-10 ...3mm', easonRows)?.title, '...3mm');

  const coldplayRows: ReleaseEvidence[] = [
    ['Coldplay/2008-11-04 Lovers in Japan (2首)/01. Coldplay - Lovers In Japan.mp3', 'Lovers In Japan', 'Coldplay', null, null, null, 'Lovers In Japan', '[]'],
    ['Coldplay/2008-11-04 Lovers in Japan (2首)/02. Coldplay - Lovers in Japan.flac', 'Lovers in Japan', 'Coldplay', null, null, null, 'Lovers in Japan', '[]'],
  ];
  assert.ok(inferDirectoryRelease('Coldplay/2008-11-04 Lovers in Japan (2首)', coldplayRows), '2首单曲仅大小写差异应合并');

  const loveliveRows: ReleaseEvidence[] = [
    ['LoveLive/START/01.flac', 'ススメ→トゥモロウ / START:DASH!!', 'μ\'s', null, 1, null, 'A', '[]'],
    ['LoveLive/START/02.flac', 'ススメ→トゥモロウ / START：DASH！！', 'μ\'s', null, 2, null, 'B', '[]'],
  ];
  assert.ok(inferDirectoryRelease('LoveLive/START', loveliveRows), '全半角冒号感叹号差异应合并');

  const grammyRows: ReleaseEvidence[] = [
    ['Various Artists/Grammy Nominees 2015/01.flac', '2015 GRAMMY Nominees', 'Taylor Swift', 'Various Artists', 1, null, 'Shake It Off', '[]'],
    ['Various Artists/Grammy Nominees 2015/02.flac', '2015 GRAMMY Nominees', 'Ed Sheeran', 'Various Artists', 2, null, 'Sing', '[]'],
    ['Various Artists/Grammy Nominees 2015/03.flac', '2015 Grammy Nominees', 'Sia', 'Various Artists', 3, null, 'Chandelier', '[]'],
  ];
  const grammyPlan = inferDirectoryRelease('Various Artists/Grammy Nominees 2015', grammyRows);
  assert.equal(grammyPlan?.title, '2015 GRAMMY Nominees');
  assert.equal(grammyPlan?.owner, null, 'VA 合辑不应被覆写为单一艺人');

  // 2. A03 路径 A-0b：部分带曲序分轨漏写专辑标签（Beyond / Bruno Mars）
  const beyondRows: ReleaseEvidence[] = [
    ['Beyond/1986-永远等待/01 Water Boy.wav', '永远等待 [25周年限量版]', 'BEYOND', null, 1, null, 'Water Boy', '["25周年限量版"]'],
    ['Beyond/1986-永远等待/02 昔日舞曲.wav', '永远等待 [25周年限量版]', 'BEYOND', null, 2, null, '昔日舞曲', '["25周年限量版"]'],
    ['Beyond/1986-永远等待/05 BEYOND - Track 05.wav', null, 'BEYOND', null, null, null, 'Track 05', '[]'],
  ];
  assert.equal(inferDirectoryRelease('Beyond/1986-永远等待', beyondRows)?.title, '永远等待 [25周年限量版]');

  // 3. A05 古典乐章错写入 ALBUM 标签（Richard Strauss 22乐章）
  const straussRows: ReleaseEvidence[] = [
    ['Richard Strauss/Also sprach Zarathustra, Op.30／24bit／96khz／hdtt/1-Intro.flac', 'Introduction', 'Karajan', null, 1, null, 'Intro', '[]'],
    ['Richard Strauss/Also sprach Zarathustra, Op.30／24bit／96khz／hdtt/2-Theme.flac', 'Theme', 'Karajan', null, 2, null, 'Theme', '[]'],
    ['Richard Strauss/Also sprach Zarathustra, Op.30／24bit／96khz／hdtt/3-Var1.flac', 'Variation I', 'Karajan', null, 3, null, 'Var I', '[]'],
    ['Richard Strauss/Also sprach Zarathustra, Op.30／24bit／96khz／hdtt/4-Var2.flac', 'Variation II', 'Karajan', null, 4, null, 'Var II', '[]'],
  ];
  assert.equal(
    inferDirectoryRelease('Richard Strauss/Also sprach Zarathustra, Op.30／24bit／96khz／hdtt', straussRows)?.title,
    'Also sprach Zarathustra, Op.30',
  );

  // 4. E02 异常年份清洗（0 / 2062）与 F02 whole_disc_master 同步 masterKind
  const tBadYear = uid(811);
  const tFixedYear = uid(812);
  const tWholeSplit = uid(813);
  const tWholeUnsplit = uid(814);
  store.applyOverlayBatch({
    action: 'r2-test',
    title: 'Round 2 单元测试',
    patches: [
      { trackId: tFixedYear, role: 'playable_track', year: 2012, confidence: 1, ruleSource: 'r2-year-fix' },
      { trackId: tWholeSplit, role: 'whole_disc_master', confidence: 1, ruleSource: 'failed-cue-coexists-with-splits' },
      { trackId: tWholeUnsplit, role: 'whole_disc_master', confidence: 1, ruleSource: 'verified-cue-and-directory-v1' },
    ],
  });
  projector.invalidate();

  const metaBadYear = projector.projectLocalMetadata(tBadYear, { title: 'Song', year: '2062' });
  assert.equal(metaBadYear.year, undefined, '超出 2026 的异常年份应被自动清洗');
  const metaFixed = projector.projectLocalMetadata(tFixedYear, { title: 'Holy Ground', year: '0' });
  assert.equal(metaFixed.year, '2012', '合法治理年份应覆写异常 0 年');

  const albBadYear = projector.projectLocalAlbumSummary(makeAlbum({ id: 'alb-bad-year', rootId, title: 'LL', year: '2062', representativeTrackId: tBadYear }));
  assert.equal(albBadYear.year, null);
  const albFixedYear = projector.projectLocalAlbumSummary(makeAlbum({ id: 'alb-fixed-year', rootId, title: 'Holy Ground', year: '0', representativeTrackId: tFixedYear }));
  assert.equal(albFixedYear.year, '2012');

  const albWholeSplit = projector.projectLocalAlbumSummary(makeAlbum({ id: 'alb-whole-split', rootId, title: '经典重现 CD2', trackCount: 1, representativeTrackId: tWholeSplit }));
  assert.equal(albWholeSplit.masterKind, 'whole-disc-split', 'F02 failed-cue-coexists-with-splits 应同步标为 whole-disc-split');
  const albWholeUnsplit = projector.projectLocalAlbumSummary(makeAlbum({ id: 'alb-whole-unsplit', rootId, title: '未分轨整轨', trackCount: 1, representativeTrackId: tWholeUnsplit }));
  assert.equal(albWholeUnsplit.masterKind, 'whole-disc-unsplit', '独立整轨母带应同步标为 whole-disc-unsplit');

  // 5. C06 中文合唱个人补链：林俊杰&金莎 自动补联至两人主页，固定组合 小娟&山谷里的居民 绝不拆分
  const mkRow = (idx: number, title: string, artist: string, albumTitle: string) => {
    const tid = uid(900 + idx);
    const aid = `directory-${String(idx).padStart(64, '0')}`;
    const summary: LocalAlbumSummary = makeAlbum({ id: aid, rootId, title: albumTitle, artists: [artist], trackCount: 1, representativeTrackId: tid });
    return {
      album: summary,
      groupHash: 'a'.repeat(64),
      artworkSourceRevision: 'b'.repeat(64),
      member: {
        fact: {
          relative: `${artist}/${albumTitle}/01 ${title}.flac`,
          summary: {
            track: { id: tid, assetId: uid(1900 + idx), selectionRevision: '1', segment: null },
            asset: { id: uid(1900 + idx), libraryRootId: rootId, sourceRootId: uid(9001), rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: null, timebaseHz: null },
            metadata: { title, artist, artists: [artist], album: albumTitle, albumArtist: artist, albumArtists: [artist] },
            versionTokens: [],
          },
          rawMetadata: { title, artist, artists: [artist], album: albumTitle, albumArtist: artist, albumArtists: [artist] },
          hasArtwork: true,
          artworkRevision: '1',
          artworkState: 'available' as const,
        },
        editionLink: null,
        disc: 1,
        trackNumber: 1,
        sequence: 1,
        statuses: ['has-artwork' as const],
      },
    };
  };
  const rows = [
    mkRow(1, '江南', '林俊杰', '第二天堂'),
    mkRow(2, '星月神话', '金莎', '星月神话'),
    mkRow(3, '发现爱', '林俊杰&金莎', '西界'),
    mkRow(4, '我的家', '小娟&山谷里的居民', '细说往事'),
  ];
  const groupRows = rows.map(r => ({ ...r, member: null }));
  const searchSvc = createLocalArtistSearchService({
    directory: null,
    collection: { localCatalog: { privateArtistSearchChanges: () => ({ highWater: 1, rebuild: true, trackIds: [] }) } as never },
    localAlbums: {
      privateMobile: {
        refresh: async () => {},
        revision: () => 'rev-c06',
        read: async q => ({ revision: 'rev-c06', total: (q.kind === 'groups' ? groupRows : rows).length, items: (q.kind === 'groups' ? groupRows : rows).slice(q.offset, q.offset + q.limit) }),
        current: q => ({ revision: 'rev-c06', total: (q.kind === 'groups' ? groupRows : rows).length, items: (q.kind === 'groups' ? groupRows : rows).slice(q.offset, q.offset + q.limit) }),
      },
    },
    governanceProjector: projector,
    assertCurrent() {},
  });
  t.after(() => searchSvc.close());
  const jjTracks = await searchSvc.queryArtistTracks({ artistId: localArtistId('林俊杰'), offset: 0, limit: 20 });
  const ksTracks = await searchSvc.queryArtistTracks({ artistId: localArtistId('金莎'), offset: 0, limit: 20 });
  assert.equal(jjTracks.total, 2, '林俊杰个人主页应自动补联《发现爱》');
  assert.equal(ksTracks.total, 2, '金莎个人主页应自动补联《发现爱》');
  const bandRes = await searchSvc.queryArtists({ query: '小娟', offset: 0, limit: 10 });
  assert.deepEqual(bandRes.items.map(a => a.name), ['小娟&山谷里的居民'], '固定组合 小娟&山谷里的居民 绝不可拆分');
});

test('7.6.2：只读投影器跳过 lyrics_overrides WAL 写入不重载 + 乱码/站点水印艺人清洗不误伤欧洲变音艺名', () => {
  const dir = tmpDir('mb-gov-762-');
  const dbPath = path.join(dir, 'library-governance.v1.sqlite');
  const writer = new LibraryGovernanceStore(dbPath);
  const roProjector = new GovernanceOverlayProjector(dbPath);
  try {
    const tId = uid(701);
    writer.applyOverlayBatch({
      action: 'test-762-1',
      title: '测试7.6.2乱码覆盖',
      patches: [{
        trackId: tId,
        role: 'playable_track',
        artist: '椎名林檎',
        album: '唄ひ手冥利〜其ノ壱〜',
        confidence: 1,
        ruleSource: 'test-mojibake',
      }],
    });
    // 1. 首次读取加载
    const beforeMeta = roProjector.projectLocalMetadata(tId, {
      title: '君を愛す',
      artist: '×µÃûÁÖéÕ',
      artists: ['×µÃûÁÖéÕ'],
      album: '???',
      albumArtist: '×µÃûÁÖéÕ',
      albumArtists: ['×µÃûÁÖéÕ'],
    });
    assert.equal(beforeMeta.artist, '椎名林檎');
    assert.equal(beforeMeta.albumArtist, '椎名林檎', '乱码 albumArtist 应同步被治理艺人覆盖');
    assert.deepEqual(beforeMeta.albumArtists, ['椎名林檎']);

    // 2. 写入 lyrics_overrides 改变 WAL mtime，但只读投影器必须命中表级水位跳过全量重载
    const cachedBefore = (roProjector as unknown as { cached: unknown }).cached;
    writer.upsertLyricsOverride({
      trackId: tId,
      lrcText: '[00:00.00]test lyrics',
      sourceLabel: 'auto-test',
      updatedAt: Date.now(),
    });
    (roProjector as unknown as { lastStatCheckAt: number }).lastStatCheckAt = 0;
    roProjector.getOverlay(tId);
    const cachedAfterLyrics = (roProjector as unknown as { cached: unknown }).cached;
    assert.equal(cachedAfterLyrics, cachedBefore, '仅写 lyrics_overrides 不得触发 32 万行全量重载');

    // 3. 真正更新 track_governance_overlay 时，只读投影器必须检测到水位变更并刷新
    writer.applyOverlayBatch({
      action: 'test-762-2',
      title: '测试7.6.2增量刷新',
      patches: [{
        trackId: uid(702),
        role: 'playable_track',
        artist: '许茹芸',
        confidence: 1,
        ruleSource: 'test-update',
      }],
    });
    (roProjector as unknown as { lastStatCheckAt: number }).lastStatCheckAt = 0;
    const newlyAdded = roProjector.getOverlay(uid(702));
    assert.equal(newlyAdded?.artist, '许茹芸', 'track_governance_overlay 真实变更必须立刻刷新');

    // 4. 乱码与水印清洗 + 合法欧洲艺名/中文间隔点 100% 保护
    assert.equal(sanitizeArtistCredit('??.??(Hans Zimmer)'), 'Hans Zimmer');
    assert.equal(sanitizeArtistCredit('???(S.E.N.S)'), 'S.E.N.S');
    assert.equal(sanitizeArtistCredit('G. E. M.[www.zyt8.com]'), 'G. E. M.');
    assert.equal(sanitizeArtistCredit('[捌零音乐WWW.PT80.COM]陈绮贞'), '陈绮贞');
    assert.equal(sanitizeArtistCredit('Prince(??)'), 'Prince');
    assert.equal(sanitizeArtistCredit('Ayasa??'), 'Ayasa');
    assert.deepEqual(cleanArtistCreditList(['许茹芸', 'ÐíÈãÜ¿'], s => s), ['许茹芸']);
    assert.deepEqual(cleanArtistCreditList(['汉斯·季默(Hans Zimmer)', '??.??(Hans Zimmer)'], s => s), ['汉斯·季默(Hans Zimmer)', 'Hans Zimmer']);
    assert.deepEqual(cleanArtistCreditList(['王菀之', 'ÍõÝÒÖ®'], s => s), ['王菀之']);
    assert.deepEqual(cleanArtistCreditList(['方大同', '·½´óÍ¬'], s => s), ['方大同']);
    for (const safeName of [
      'Carlos Núñez',
      'Maria João Pires',
      'Céline Dion',
      'Hildur Guðnadóttir',
      'Frédéric Chopin',
      '汉斯·季默(Hans Zimmer)',
      '倖田來未 × 湘南乃風',
      "μ's",
    ]) {
      assert.equal(isGarbledArtistCredit(safeName), false, `合法艺名不应误判为乱码: ${safeName}`);
    }
    for (const badName of [
      'ÐíÈãÜ¿',
      '×µÃûÁÖéÕ',
      'ÍõÝÒÖ®',
      '·É¶ùÀÖÍÅ',
      '1⁄4ôμ¶ÊÖ°®1⁄2Ü¿Ë',
      '§ß§à§é§ß§Ñ§ñ §Ó§Ú§Ý§Ü§Ñ',
      '\ufffd\ufffd\ufffdѸ',
      '???2008??????24K????????? ??HIFI??',
      '炫音音乐论坛 正版CD低速原抓',
    ]) {
      assert.equal(isGarbledArtistCredit(badName), true, `明确乱码/论坛垃圾应被识别: ${badName}`);
    }
  } finally {
    roProjector.invalidate();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('7.6.3：Mariah Carey #1\'s / #1 to Infinity / 客串多艺人 / 单字标题 / 别名多版本全链路折叠与版本徽标', async t => {
  const dir = tmpDir('mb-gov-763-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  t.after(() => store.close());
  const projector = new GovernanceOverlayProjector(store);
  const rootId = uid(950);

  // 1. Mariah Carey #1's (3版含客串/复合主艺人) vs Destiny's Child #1's (必须独立)
  const albums: LocalAlbumSummary[] = [
    makeAlbum({ id: 'mc-1s-1', rootId, title: "#1's", artists: ['Mariah Carey'], trackCount: 17, audioFormats: ['flac'], artworkAvailable: true }),
    makeAlbum({ id: 'mc-1s-2', rootId, title: "#1's", artists: ['Jermaine Dupri、Mariah Carey', 'Mariah Carey'], trackCount: 19, audioFormats: ['wav'], artworkAvailable: true }),
    makeAlbum({ id: 'mc-1s-3', rootId, title: "#1's", artists: ['JD', 'Mariah Carey'], trackCount: 19, audioFormats: ['flac'], artworkAvailable: false }),
    makeAlbum({ id: 'dc-1s-1', rootId, title: "#1's", artists: ["Destiny's Child"], trackCount: 16, audioFormats: ['flac'], artworkAvailable: true }),
    // #1 to Infinity (4版含 U.S Version + 中文译名括注 + Explicit + 日版)
    makeAlbum({ id: 'mc-inf-1', rootId, title: '#1 to Infinity', artists: ['Mariah Carey'], trackCount: 18, audioFormats: ['flac'], artworkAvailable: true }),
    makeAlbum({ id: 'mc-inf-2', rootId, title: '#1 to Infinity (U.S Version) (1到无限)', artists: ['Mariah Carey'], trackCount: 18, audioFormats: ['wav'], artworkAvailable: true }),
    makeAlbum({ id: 'mc-inf-3', rootId, title: '#1 to Infinity (Explicit)', artists: ['Mariah Carey'], trackCount: 18, audioFormats: ['flac'], artworkAvailable: true }),
    makeAlbum({ id: 'mc-inf-4', rootId, title: '#1 to Infinity [日本首版]', artists: ['Mariah'], trackCount: 19, audioFormats: ['flac'], artworkAvailable: true }),
    // #Beautiful / Caution / 1-char title Beatles "1" / typo alias Taylo Swift
    makeAlbum({ id: 'mc-beau-1', rootId, title: '#Beautiful', artists: ['Mariah Carey'], trackCount: 2, audioFormats: ['flac'] }),
    makeAlbum({ id: 'mc-beau-2', rootId, title: '#Beautiful (feat. Miguel) - Single', artists: ['Mariah Carey'], trackCount: 1, audioFormats: ['alac'] }),
    makeAlbum({ id: 'mc-caut-1', rootId, title: 'Caution', artists: ['Mariah Carey'], trackCount: 10, audioFormats: ['flac'] }),
    makeAlbum({ id: 'mc-caut-2', rootId, title: 'Caution (Explicit)', artists: ['Mariah Carey'], trackCount: 10, audioFormats: ['wav'] }),
    makeAlbum({ id: 'bt-1-a', rootId, title: '1', artists: ['The Beatles'], trackCount: 27, audioFormats: ['flac'] }),
    makeAlbum({ id: 'bt-1-b', rootId, title: '1 (Remastered)', artists: ['Beatles'], trackCount: 27, audioFormats: ['wav'] }),
    makeAlbum({ id: 'bt-1-c', rootId, title: '1', artists: ['The Beatles(披头士)'], trackCount: 27, audioFormats: ['flac'] }),
    makeAlbum({ id: 'ts-1989-a', rootId, title: '1989', artists: ['Taylor Swift'], trackCount: 13, audioFormats: ['flac'] }),
    makeAlbum({ id: 'ts-1989-b', rootId, title: '1989 (Deluxe)', artists: ['Taylo Swift'], trackCount: 16, audioFormats: ['wav'] }),
  ];

  const folded = foldAlbumsIntoWorks(albums, {
    foldMultiEditions: true,
    includeWholeDiscBackups: false,
    includeEmptyAlbums: false,
    canonicalizeArtist: name => projector.canonicalizeArtistName(name),
  });
  assert.equal(folded.works.length, 7, '17 个原始多版本条目应精准折叠为 7 个独立作品');
  const workMc1s = folded.workByAlbumKey.get(`${rootId}\0mc-1s-1`);
  const workDc1s = folded.workByAlbumKey.get(`${rootId}\0dc-1s-1`);
  const workInf = folded.workByAlbumKey.get(`${rootId}\0mc-inf-1`);
  const workBeau = folded.workByAlbumKey.get(`${rootId}\0mc-beau-1`);
  const workCaut = folded.workByAlbumKey.get(`${rootId}\0mc-caut-1`);
  const workBeatles1 = folded.workByAlbumKey.get(`${rootId}\0bt-1-a`);
  const work1989 = folded.workByAlbumKey.get(`${rootId}\0ts-1989-a`);
  assert.equal(workMc1s?.editionCount, 3, 'Mariah Carey #1\'s 3版（含 JD 与复合主艺人）应折为 1 张');
  assert.equal(workDc1s?.editionCount, 1, 'Destiny\'s Child #1\'s 绝不可与 Mariah Carey 混折');
  assert.notEqual(workMc1s?.workKey, workDc1s?.workKey);
  assert.equal(workInf?.editionCount, 4, '#1 to Infinity 4版（含 U.S Version + 中文译名 + Explicit + Mariah 别名）应折为 1 张');
  assert.equal(workBeau?.editionCount, 2, '#Beautiful (feat. Miguel) - Single 应折入 #Beautiful');
  assert.equal(workCaut?.editionCount, 2, 'Caution (Explicit) 应折入 Caution');
  assert.equal(workBeatles1?.editionCount, 3, 'The Beatles / Beatles / The Beatles(披头士) 单字专辑《1》应折为 1 张');
  assert.equal(work1989?.editionCount, 2, 'Taylo Swift / Taylor Swift 1989 应折为 1 张');

  // 2. local-artist-search.ts：空查询封面墙与艺人主页自动折叠；非空搜索保持原始版本供版本切换器使用
  const mkAlbumRow = (idx: number, id: string, title: string, albumArtists: string[], trackArtist = albumArtists[0]!) => {
    const tid = uid(9500 + idx);
    const summary: LocalAlbumSummary = makeAlbum({
      id, rootId, title, artists: albumArtists, trackCount: 18, representativeTrackId: tid, audioFormats: ['flac'],
    });
    return {
      album: summary,
      groupHash: 'c'.repeat(64),
      artworkSourceRevision: 'd'.repeat(64),
      member: {
        fact: {
          relative: `${albumArtists[0]}/${title}-${idx}/01 Song.flac`,
          summary: {
            track: { id: tid, assetId: uid(19500 + idx), selectionRevision: '1', segment: null },
            asset: { id: uid(19500 + idx), libraryRootId: rootId, sourceRootId: uid(9901), rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: null, timebaseHz: null },
            metadata: { title: `Track ${idx}`, artist: trackArtist, artists: [trackArtist], album: title, albumArtist: albumArtists[0]!, albumArtists },
            versionTokens: [],
          },
          rawMetadata: { title: `Track ${idx}`, artist: trackArtist, artists: [trackArtist], album: title, albumArtist: albumArtists[0]!, albumArtists },
          hasArtwork: true,
          artworkRevision: '1',
          artworkState: 'available' as const,
        },
        editionLink: null,
        disc: 1,
        trackNumber: 1,
        sequence: 1,
        statuses: ['has-artwork' as const],
      },
    };
  };
  const catalogRows = [
    mkAlbumRow(1, `directory-${'1'.padStart(64, '0')}`, "#1's", ['Mariah Carey']),
    mkAlbumRow(2, `directory-${'2'.padStart(64, '0')}`, "#1's", ['JD', 'Mariah Carey']),
    mkAlbumRow(3, `directory-${'3'.padStart(64, '0')}`, "#1's", ["Destiny's Child"]),
    mkAlbumRow(4, `directory-${'4'.padStart(64, '0')}`, '#1 to Infinity', ['Mariah Carey']),
    mkAlbumRow(5, `directory-${'5'.padStart(64, '0')}`, '#1 to Infinity (U.S Version) (1到无限)', ['Mariah Carey']),
  ];
  const groupRows = catalogRows.map(r => ({ ...r, member: null }));
  const searchSvc = createLocalArtistSearchService({
    directory: null,
    collection: { localCatalog: { privateArtistSearchChanges: () => ({ highWater: 1, rebuild: true, trackIds: [] }) } as never },
    localAlbums: {
      privateMobile: {
        refresh: async () => {},
        revision: () => 'rev-763',
        read: async q => ({ revision: 'rev-763', total: (q.kind === 'groups' ? groupRows : catalogRows).length, items: (q.kind === 'groups' ? groupRows : catalogRows).slice(q.offset, q.offset + q.limit) }),
        current: q => ({ revision: 'rev-763', total: (q.kind === 'groups' ? groupRows : catalogRows).length, items: (q.kind === 'groups' ? groupRows : catalogRows).slice(q.offset, q.offset + q.limit) }),
      },
    },
    governanceProjector: projector,
    assertCurrent() {},
  });
  t.after(() => searchSvc.close());

  const wallRes = await searchSvc.search({ query: '', offset: 0, limit: 20 });
  assert.equal(wallRes.albums.total, 3, '空查询专辑墙必须返回折叠后的 3 张作品（Mariah #1\'s + Mariah #1 to Infinity + Destiny\'s Child #1\'s）');

  const mcAlbums = await searchSvc.queryArtistAlbums({ artistId: localArtistId('Mariah Carey'), relation: 'albums', offset: 0, limit: 20 });
  assert.equal(mcAlbums.total, 2, 'Mariah Carey 艺人主页必须折叠为 2 张作品而非 4 张平铺');

  const rawSearch = await searchSvc.search({ query: '#1', offset: 0, limit: 20 });
  assert.equal(rawSearch.albums.total, 5, '带查询词搜索保持原始 5 张发行以便版本切换器检索所有版本');

  // 3. local-album-projection.ts selected() 也要透出「· N版」多版本徽标
  const { createMobileLocalAlbumProjection } = await import('../../src/mobile/local-album-projection.js');
  const { mobileAlbumId, mobileGroupHash } = await import('../../src/mobile/local-album-identity.js');
  const datasetId = uid(951);
  const projGroupRows = groupRows.map(row => ({
    ...row,
    groupHash: mobileGroupHash(row.album.rootId, row.album.id),
  }));
  const proj = createMobileLocalAlbumProjection({
    collection: { readonlySnapshotStamp: () => 'stamp-763', localScan: {} } as never,
    datasetId,
    ownerEpoch: uid(952),
    assertCurrent() {},
    governanceProjector: projector,
    localAlbums: {
      privateMobile: {
        refresh: async () => {},
        revision: () => 'rev-763',
        read: async q => {
          const filtered = projGroupRows.filter(r => (!q.rootId || r.album.rootId === q.rootId) && (!q.albumKey || r.album.id === q.albumKey));
          return { revision: 'rev-763', total: filtered.length, items: filtered.slice(q.offset, q.offset + q.limit) };
        },
        current: q => {
          const filtered = projGroupRows.filter(r => (!q.rootId || r.album.rootId === q.rootId) && (!q.albumKey || r.album.id === q.albumKey));
          return { revision: 'rev-763', total: filtered.length, items: filtered.slice(q.offset, q.offset + q.limit) };
        },
        allGroups: () => ({ revision: 'rev-763', total: projGroupRows.length, items: projGroupRows }),
      },
      getArtwork: async () => { throw new Error('unused'); },
    },
  });
  const selectedPage = await proj.selected({
    kind: 'albums',
    serverId: uid(953),
    sourceRevision: 'rev-763',
    ids: [
      mobileAlbumId(datasetId, rootId, `directory-${'1'.padStart(64, '0')}`),
      mobileAlbumId(datasetId, rootId, `directory-${'4'.padStart(64, '0')}`),
    ],
  });
  assert.equal((selectedPage.items[0] as { editionLabel: string }).editionLabel, '2 个版本', 'selected() 应透出 Mariah #1\'s 的多版本徽标');
  assert.equal((selectedPage.items[1] as { editionLabel: string }).editionLabel, '2 个版本', 'selected() 应透出 #1 to Infinity 的多版本徽标');
});

test('7.6.4 审计闭环：撤回中间批次、折叠修订、同名跨年代客串防误并、只读主绑定对齐', t => {
  const dir = tmpDir('mousa-gov-764-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'governance.sqlite');
  const store = new LibraryGovernanceStore(dbPath);
  const readOnly = new GovernanceOverlayProjector(dbPath);
  const storeProj = new GovernanceOverlayProjector(store);
  t.after(() => { store.close(); });

  const rootId = uid(9601);
  const t1 = uid(9611);
  const t2 = uid(9612);
  const t3 = uid(9613);
  const tDup = uid(9614);

  // #10: 撤回中间批次必须推动事务内单调修订，旧只读投影不复用过期缓存
  const b1 = store.applyOverlayBatch({
    action: 'audit-764-b1',
    title: 'first',
    patches: [{ trackId: t1, title: '第一名', artist: '艺人甲', confidence: 1, ruleSource: 'audit-764-b1' }],
  });
  const b2 = store.applyOverlayBatch({
    action: 'audit-764-b2',
    title: 'second',
    patches: [{ trackId: t1, title: '第二名', artist: '艺人乙', confidence: 1, ruleSource: 'audit-764-b2' }],
  });
  const b3 = store.applyOverlayBatch({
    action: 'audit-764-b3',
    title: 'third',
    patches: [{ trackId: t2, title: '其他曲', artist: '艺人丙', confidence: 1, ruleSource: 'audit-764-b3' }],
  });
  assert.equal(readOnly.projectLocalMetadata(t1, { title: '原名' }).title, '第二名');
  const revBeforeUndo = readOnly.foldingRevision();
  store.undoBatch(b2.batchId);
  (readOnly as unknown as { lastStatCheckAt: number }).lastStatCheckAt = 0;
  assert.equal(readOnly.projectLocalMetadata(t1, { title: '原名' }).title, '第一名', '撤回中间批次后只读投影必须立即可见回退结果');
  assert.notEqual(readOnly.foldingRevision(), revBeforeUndo, '#13: 艺人/标题变更后折叠修订必须变化');
  assert.ok(b1.batchId && b3.batchId);

  // #11: 只读投影与 Store 投影对 primary + redundant_format_archived 绑定目录统计一致
  const now = Date.now();
  store.applyTrackSourceBindingsBatch({
    action: 'audit-764-bindings',
    title: 'bindings',
    bindings: [
      { trackId: t1, assetId: uid(19611), rootId, relativeDir: '艺人甲/专辑A', relativePath: '艺人甲/专辑A/01.wav', sourceRole: 'primary', format: 'WAV', updatedAt: now },
      { trackId: t2, assetId: uid(19612), rootId, relativeDir: '艺人甲/专辑A', relativePath: '艺人甲/专辑A/02.wav', sourceRole: 'primary', format: 'WAV', updatedAt: now },
      { trackId: t3, assetId: uid(19613), rootId, relativeDir: '艺人甲/专辑A', relativePath: '艺人甲/专辑A/03.wav', sourceRole: 'primary', format: 'WAV', updatedAt: now },
      { trackId: tDup, assetId: uid(19614), rootId, relativeDir: '艺人甲/专辑A', relativePath: '艺人甲/专辑A/01.flac', sourceRole: 'redundant_format_archived', primaryTrackId: t1, format: 'FLAC', updatedAt: now },
    ],
  });
  (readOnly as unknown as { lastStatCheckAt: number }).lastStatCheckAt = 0;
  storeProj.invalidate();
  const rawAlbum = makeAlbum({ id: 'alb-764', rootId, title: '专辑A', artists: ['艺人甲'], trackCount: 4, representativeTrackId: t1 });
  assert.equal(readOnly.projectLocalAlbumSummary(rawAlbum).trackCount, 3, '#02/#11: 无需外部 resolver 且只读模式应扣除被抑制曲目');
  assert.equal(storeProj.projectLocalAlbumSummary(rawAlbum).trackCount, 3);
  // 部分曲目未绑定治理记录时，目录推算只适用于原始摘要。检索结果已有可见成员数。
  const indexedPage = { offset: 0, limit: 10, total: 1, hasMore: false, revision: 'r1', items: [rawAlbum] };
  const indexedArtist = storeProj.projectLocalArtistAlbumsPage({ ...indexedPage, artistId: 'artist', relation: 'albums' });
  assert.equal(indexedArtist.items[0]?.trackCount, 4);
  const emptyPage = { ...indexedPage, query: '', total: 0, items: [] };
  const indexedSearch = storeProj.projectLocalArtistSearchResult({
    query: '', revision: 'r1', artists: emptyPage, albums: { ...indexedPage, query: '' }, tracks: emptyPage,
  });
  assert.equal(indexedSearch.albums.items[0]?.trackCount, 4);
  assert.equal(readOnly.hasSuppressedTracksInDirScope(rootId, '艺人甲/专辑A'), true, '#16: 精确目录交集命中');
  assert.equal(readOnly.hasSuppressedTracksInDirScope(rootId, '艺人甲/专辑A/子目录'), false, '#16: 无关子目录不触发全组扫描');

  // #15: 不同主艺人且跨年代无证据的同名专辑不得因客串误并
  const foldedDifferentEra = foldAlbumsIntoWorks([
    makeAlbum({ id: 'coast-1990', rootId, title: '海岸星光', artists: ['甲乐队'], year: '1990', trackCount: 10 }),
    makeAlbum({ id: 'coast-2025', rootId, title: '海岸星光', artists: ['乙乐队', '甲乐队'], year: '2025', trackCount: 12 }),
  ], {
    foldMultiEditions: true,
    includeWholeDiscBackups: false,
    includeEmptyAlbums: false,
  });
  assert.equal(foldedDifferentEra.works.length, 2, '#15: 跨年代不同主艺人的同名专辑应保持 2 张独立作品');
});

test('7.6.5 收尾：最后 3 个 A01 连续曲序分拆目录（古典乐章交换/曹格书名号合作轨/日文主題歌简繁）全部在底层归并且不误并杂锦', () => {
  // 1. 施特劳斯 HDTT：22 乐章错写入 ALBUM，TITLE 仅含 2 个作品名，艺人共享 Karajan 乐团前缀（前半加 Rostropovich 独奏者）
  const straussDir = '原厂数码母带／古典乐7/理查德·施特劳斯／Richard Strauss/Also sprach Zarathustra, Op.30／24bit／96khz／hdtt';
  const karajan = 'Herbert Von Karajan Conducts the Berlin Philharmonic Orchestra';
  const karajanCello = `${karajan} M. Rostropovich (Cello)`;
  const straussRows: ReleaseEvidence[] = [
    ...Array.from({ length: 13 }, (_, i): ReleaseEvidence => [
      `${straussDir}/${i + 1}-HVKDonQuixote${i + 1}.flac`,
      `Don Quixote Movement ${i + 1}`,
      karajanCello,
      null,
      i + 1,
      null,
      'Richard Strauss Don Quixote',
      '[]',
    ]),
    ...Array.from({ length: 9 }, (_, i): ReleaseEvidence => [
      `${straussDir}/${i + 14}-HVKAlsoSprach${i + 1}.flac`,
      `Zarathustra Section ${i + 1}`,
      karajan,
      null,
      i + 14,
      null,
      'Also sprach Zarathustra, Op. 30',
      '[]',
    ]),
  ];
  const straussPlan = inferDirectoryRelease(straussDir, straussRows);
  assert.equal(straussPlan?.title, 'Also sprach Zarathustra, Op.30');
  assert.equal(straussPlan?.owner, karajan);

  // 2. 曹格《曹小格》：11 首 WAV，含 1 首合作轨「曹格, 吕婕菲」、1 首空标签、3 首误识别异艺人标签，文件 01..11 连序
  const garyDir = '曹格/[Hires]曹格.2019 -《曹小格》【滚石】【WAV】（24Bit）';
  const garyRows: ReleaseEvidence[] = [
    [`${garyDir}/01. 慢动作.wav`, '白夜克拉克+', '张栋梁', null, null, null, '慢动作', '[]'],
    [`${garyDir}/02. 寂寞寂寞不好.wav`, '寂寞寂寞不好', '曹格', null, null, null, '寂寞寂寞不好', '[]'],
    [`${garyDir}/03. 文青.wav`, '曹小格 / Super Junior', '曹格', null, null, null, '文青', '[]'],
    [`${garyDir}/04. 你的天堂.wav`, '曹小格SuperJunior', '曹格', null, null, null, '你的天堂', '[]'],
    [`${garyDir}/05. Summer Holiday.wav`, '等你吃饭', '旅行团乐队', null, null, null, 'Summer Holiday', '[]'],
    [`${garyDir}/06. 清醒装醉中.wav`, null, null, null, null, null, '清醒装醉中', '[]'],
    [`${garyDir}/07. 好走不见.wav`, '曹小格SuperJunior', '曹格', null, null, null, '好走不见', '[]'],
    [`${garyDir}/08. Hello.wav`, 'Hello!', '王杰', null, null, null, 'Hello', '[]'],
    [`${garyDir}/09. 非你勿视.wav`, '曹小格SuperJunior', '曹格', null, null, null, '非你勿视', '[]'],
    [`${garyDir}/10.  一路靠北.wav`, '曹小格SuperJunior', '曹格', null, null, null, '一路靠北', '[]'],
    [`${garyDir}/11. 生日快乐2019(+吕程程).wav`, '曹小格SuperJunior', '曹格, 吕婕菲', null, null, null, '生日快乐2019', '[]'],
  ];
  const garyPlan = inferDirectoryRelease(garyDir, garyRows);
  assert.equal(garyPlan?.title, '曹小格');
  assert.equal(garyPlan?.owner, '曹格');

  // 3. 百变小樱主题歌合辑：NFD 日文目录「主題歌コレクション」与曲目标签「主题歌コレクション」繁简差异
  const sakuraDir = '[Hi-Res] カート\u3099キャフ\u309aターさくら 主題歌コレクション';
  const sakuraAA = 'グミ、ANZA、坂本 真綾 他';
  const sakuraRows: ReleaseEvidence[] = [
    [`${sakuraDir}/01. Catch You Catch Me.flac`, 'カードキャプターさくら\u3000ソングコレクション 1998.4～1999.2', 'グミ', sakuraAA, 1, 1, 'Catch You Catch Me', '[]'],
    [`${sakuraDir}/02. 扉をあけて.flac`, 'カードキャプターさくら 主题歌コレクション', 'ANZA', sakuraAA, 2, 1, '扉をあけて', '[]'],
    [`${sakuraDir}/03. プラチナ.flac`, 'カードキャプターさくら 主题歌コレクション', '坂本真綾', sakuraAA, 3, 1, 'プラチナ', '[]'],
    [`${sakuraDir}/04. 遠いこの街で.flac`, 'カードキャプターさくら 主题歌コレクション', '皆谷尚美', sakuraAA, 4, 1, '遠いこの街で', '[]'],
    [`${sakuraDir}/05. 明日へのメロディー.flac`, 'カードキャプターさくら 主題歌コレクション', 'CHAKA', sakuraAA, 5, 1, '明日へのメロディー', '[]'],
    [`${sakuraDir}/06. Groovy!.flac`, 'カードキャプターさくら 主题歌コレクション', '広瀬香美', sakuraAA, 6, 1, 'Groovy!', '[]'],
    [`${sakuraDir}/07. Honey.flac`, 'Honey', 'CHIHIRO', sakuraAA, 7, 1, 'Honey', '[]'],
    [`${sakuraDir}/08. FRUITS CANDY.flac`, 'カードキャプターさくら 主题歌コレクション', 'こじまめぐみ', sakuraAA, 8, 1, 'FRUITS CANDY', '[]'],
    [`${sakuraDir}/09. おかしのうた.flac`, 'カードキャプターさくら 主题歌コレクション', '冬馬由美', sakuraAA, 9, 1, 'おかしのうた', '[]'],
    [`${sakuraDir}/10. ありがとう.flac`, 'カードキャプターさくら\u3000ソングコレクション 1999.4～2001.2', '木之本\u3000桜（丹下\u3000桜）', sakuraAA, 10, 1, 'ありがとう', '[]'],
    [`${sakuraDir}/11. 夜の歌.flac`, 'カードキャプターさくら 主题歌コレクション', '岩男潤子', sakuraAA, 11, 1, '夜の歌', '[]'],
    [`${sakuraDir}/12. GET YOUR LOVE.flac`, 'カードキャプターさくら 主题歌コレクション', '丹下桜', sakuraAA, 12, 1, 'GET YOUR LOVE', '[]'],
  ];
  const sakuraPlan = inferDirectoryRelease(sakuraDir, sakuraRows);
  assert.ok(sakuraPlan, '百变小樱主題歌コレクション应归并为单一发行');
  assert.equal(sakuraPlan.owner, sakuraAA);

  // 负向保护：无共享乐团前缀、不同作品名的混放目录绝不误并
  const mixedDir = 'Classical/Mixed Pieces';
  const mixedRows: ReleaseEvidence[] = [
    [`${mixedDir}/01.flac`, 'Symphony No.1', 'Berlin Philharmonic', null, 1, null, 'Track A', '[]'],
    [`${mixedDir}/02.flac`, 'Symphony No.2', 'Vienna Philharmonic', null, 2, null, 'Track B', '[]'],
    [`${mixedDir}/03.flac`, 'Symphony No.3', 'London Symphony', null, 3, null, 'Track C', '[]'],
    [`${mixedDir}/04.flac`, 'Symphony No.4', 'New York Philharmonic', null, 4, null, 'Track D', '[]'],
  ];
  assert.equal(inferDirectoryRelease(mixedDir, mixedRows), null, '多乐团混放目录绝不可误并');
});

test('7.6.6 手机端折叠性能与零热路径 lstat/trackDetail：直用 row.directory，多版本精确折叠且封面覆写生效', async t => {
  const { createMobileLocalAlbumProjection } = await import('../../src/mobile/local-album-projection.js');
  const { mobileGroupHash } = await import('../../src/mobile/local-album-identity.js');
  const dir = tmpDir('mb-gov-766-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  t.after(() => store.close());
  const rootId = uid(766);

  // 写入 1 条屏蔽曲目 + 1 条与 M2 Max 生产口径一致的 `${rootId}:${relativeDir}` 封面覆写
  store.applyTrackSourceBindingsBatch({
    action: 'pcm_dedup_wav_primary',
    title: '激活 suppressedTracks',
    bindings: [{
      trackId: uid(7669), assetId: uid(8669), rootId, relativeDir: '其他目录/重复盘', relativePath: '其他目录/重复盘/01.ape',
      sourceRole: 'redundant_format_archived', primaryTrackId: uid(7668), updatedAt: Date.now(),
    }],
  });
  const overrideDir = 'Mariah Carey/#1 to Infinity [DSD]';
  store.upsertArtworkOverride({
    albumKey: `${rootId}:${overrideDir}`,
    rootId,
    relativeDir: overrideDir,
    filePath: path.join(dir, 'custom-cover.jpg'),
    sourceLabel: 'musicbrainz',
    width: 600,
    height: 600,
    updatedAt: Date.now(),
  });
  const projector = new GovernanceOverlayProjector(store);

  const mkMob = (hex: string, title: string, versionLabel: string, directory: string, audioFormats: NonNullable<LocalAlbumSummary['audioFormats']>, masterKind?: LocalAlbumSummary['masterKind']) => {
    const id = `directory-${hex.repeat(64)}`;
    const summary = makeAlbum({
      id, rootId, artists: ['Mariah Carey'], title, versionLabel, audioFormats,
      ...(masterKind ? { masterKind } : {}),
      representativeTrackId: uid(7660 + parseInt(hex, 16)),
    });
    return { album: summary, directory, groupHash: mobileGroupHash(rootId, id), artworkSourceRevision: 'c'.repeat(64), member: null };
  };
  const rows = [
    mkMob('1', '#1 to Infinity [DSD]', 'DSD版', overrideDir, ['dsd'], 'studio-master'),
    mkMob('2', '#1 to Infinity [日版]', '日版', 'Mariah Carey/#1 to Infinity [日版]', ['wav']),
    mkMob('3', '#1 to Infinity [美版]', '美版', 'Mariah Carey/#1 to Infinity [美版]', ['flac']),
    mkMob('4', '#1 to Infinity [欧版]', '欧版', 'Mariah Carey/#1 to Infinity [欧版]', ['wav']),
    mkMob('5', "#1's [港版]", '港版', "Mariah Carey/#1's [港版]", ['wav']),
    mkMob('6', "#1's [美版]", '美版', "Mariah Carey/#1's [美版]", ['flac']),
    mkMob('7', "#1's [日版]", '日版', "Mariah Carey/#1's [日版]", ['wav']),
  ];

  let forbiddenCalls = 0;
  const proj = createMobileLocalAlbumProjection({
    collection: {
      localCatalog: {
        trackDetail() { forbiddenCalls++; throw new Error('折叠专辑墙不得逐张触发 trackDetail()'); },
        privateAssetLocator() { forbiddenCalls++; throw new Error('折叠专辑墙不得逐张触发 privateAssetLocator/lstat()'); },
      },
    } as never,
    datasetId: uid(767),
    ownerEpoch: uid(768),
    assertCurrent() {},
    governanceProjector: projector,
    localAlbums: {
      privateMobile: {
        refresh: async () => {},
        revision: () => 'rev-766',
        read: async () => ({ revision: 'rev-766', total: rows.length, items: rows }),
        current: () => ({ revision: 'rev-766', total: rows.length, items: rows }),
        allGroups: () => ({ revision: 'rev-766', total: rows.length, items: rows }),
      },
      getArtwork: async () => { throw new Error('unused'); },
    },
  });

  const page = proj.catalog({
    operation: 'listAlbums', serverId: uid(769), offset: 0, limit: 100, q: '', albumId: null, itemId: null, expectedRevision: null,
  });
  assert.equal(forbiddenCalls, 0, '必须完全零次调用 trackDetail 与 privateAssetLocator');
  assert.equal(page.total, 2, '7 张 Mariah Carey 多版本专辑必须折叠为 2 张作品主卡');
  const inf = page.items.find(i => i.title.includes('#1 to Infinity')) as { editionLabel: string; artworkId?: string };
  const ones = page.items.find(i => i.title.includes("#1's")) as { editionLabel: string; artworkId?: string };
  assert.ok(inf && ones);
  assert.equal(inf.editionLabel, 'DSD版 · 4版');
  assert.equal(ones.editionLabel, '港版 · 3版');
  assert.ok(inf.artworkId && ones.artworkId);
  // 覆写封面应生成与基础 artworkSourceRevision 不同的 artworkId（避免误跳 dir 查表丢失 124 条封面覆写）
  assert.notEqual(inf.artworkId.split(':').at(-1), ones.artworkId.split(':').at(-1), '带治理封面覆写的专辑必须产生独立修订的 artworkId');
});

test('7.6.7 真实 OwnerRuntime -> MobileOwner 端到端折叠：allGroups 必须透传，Mariah Carey #1 多版绝不平铺', async t => {
  const { randomUUID } = await import('node:crypto');
  const { mkdir } = await import('node:fs/promises');
  const { createCollectionRepository } = await import('../../src/collection/repository.js');
  const { createLocalAlbumOwnerRuntime } = await import('../../src/collection/local-album-browser/owner-runtime.js');
  const { createMobileOwnerService } = await import('../../src/mobile/owner-service.js');
  const { authorizeSourceDirectory, sourceRootAvailability } = await import('../../src/recording/source-files.js');

  const dir = tmpDir('mb-gov-767-e2e-');
  const media = path.join(dir, 'music');
  await mkdir(media, { recursive: true });
  const repo = createCollectionRepository({ filePath: path.join(dir, 'collection.sqlite') });
  const govStore = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  const projector = new GovernanceOverlayProjector(govStore);
  let albumRuntime: ReturnType<typeof createLocalAlbumOwnerRuntime> | undefined;
  t.after(async () => {
    await albumRuntime?.close();
    govStore.close();
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const source = repo.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repo.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const datasetId = randomUUID();
  const parserVersion = 'music-metadata-11.15.0/mbrs003-v1';
  const mkItem = (relative: string, albumTitle: string, artist: string, trackNo: number, year: string) => ({
    relative,
    signature: `905969670:${trackNo}:1000:1700000000:1700000000`,
    parserVersion,
    outcome: 'accepted' as const,
    fields: { title: `Track ${trackNo}`, artist, album: albumTitle, year, disc: '1', track: String(trackNo) },
    failureCode: null,
    reused: false,
    readFacts: {
      technical: { container: 'FLAC' as const, codec: 'FLAC', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 200, evidence: 'bounded-parser-reported' as const },
      coverEvidence: [],
      readEvidence: { bytesRead: 64, readCalls: 1, maxReadBytes: 64, allocationBytes: 64, elapsedMs: 1, wholeAudioHash: false as const, wholeAudioDecode: false as const },
    },
  });

  const cur = repo.localCatalog.root(root.id);
  const pending = repo.localScan.start({ commandId: randomUUID(), datasetId, libraryRootId: cur.id, expectedRootRevision: cur.revision, parserVersion }).job;
  const job = repo.localScan.resume({ commandId: randomUUID(), jobId: pending.jobId, expectedRevision: pending.jobRevision });
  const batch = {
    batchId: randomUUID(),
    jobId: job.jobId,
    expectedJobRevision: job.jobRevision,
    checkpointBefore: job.checkpointRef,
    items: [
      mkItem('Mariah Carey/#1 to Infinity [US]/01.flac', '#1 to Infinity', 'Mariah Carey', 1, '2015'),
      mkItem('Mariah Carey/#1 to Infinity [JP]/01.flac', '#1 To Infinity', 'Mariah Carey', 2, '2015'),
      mkItem('Mariah Carey/#1 to Infinity [Deluxe]/01.flac', '#1 to Infinity (U.S Version) (1到无限)', 'Mariah Carey', 3, '2015'),
      mkItem("Mariah Carey/#1's [1998]/01.flac", "#1's", 'Mariah Carey', 4, '1998'),
      mkItem("Mariah Carey/#1's [HiRes]/01.flac", "#1's", 'Mariah Carey', 5, '2022'),
    ],
    frontier: [],
    completed: true,
  };
  repo.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
  repo.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: job.jobId, batchId: batch.batchId, expectedRevision: job.jobRevision });

  albumRuntime = createLocalAlbumOwnerRuntime({
    repository: repo,
    datasetId,
    assertCurrent() {},
    readRootViews: async () => Promise.all(repo.localCatalog.roots().map(async r => ({
      root: r,
      label: 'NAS',
      availability: await sourceRootAvailability(repo.sources.root(r.sourceRootId)),
    }))),
  });
  assert.equal(typeof albumRuntime.localAlbums.privateMobile.allGroups, 'function', 'owner-runtime 必须向 mobileOwner 透传 privateMobile.allGroups');

  const mobileOwner = createMobileOwnerService({
    collection: repo,
    datasetId,
    ownerEpoch: randomUUID(),
    localAlbums: albumRuntime.localAlbums,
    governanceProjector: projector,
    assertCurrent() {},
  });
  const reply = await mobileOwner.dispatch({
    kind: 'catalog',
    datasetId,
    request: {
      operation: 'listAlbums',
      serverId: randomUUID(),
      offset: 0,
      limit: 100,
      q: '',
      albumId: null,
      itemId: null,
      expectedRevision: null,
    },
  });
  assert.ok('items' in reply && 'total' in reply, 'mobileOwner.dispatch 应返回正常目录快照');
  assert.equal(reply.total, 2, '5 张 Mariah Carey #1 原始目录专辑必须经真实 OwnerRuntime 折叠为 2 部作品');
  assert.equal(reply.items.length, 2);
  const labels = reply.items.map(i => (i as { title: string; editionLabel: string }).editionLabel).sort();
  assert.ok(labels.some(l => l.includes('3版') || l.includes('3 个版本')), `应包含 3 版标识，实际: ${JSON.stringify(labels)}`);
  assert.ok(labels.some(l => l.includes('2版') || l.includes('2 个版本')), `应包含 2 版标识，实际: ${JSON.stringify(labels)}`);
});
