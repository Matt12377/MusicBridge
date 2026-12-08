import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  LibraryGovernanceService,
  LibraryGovernanceStore,
  detectAudioSilenceValleys,
  parseAudioHeaderDuration,
  parseTolerantCueText,
  repairMojibake,
  resolveCueSplitOutputSpec,
} from '../src/governance/index.js';
import { createReadOnlyLocalCatalogReader } from '../src/recommendations/local-catalog-reader.js';

function makeMinimalWavBuffer(durationSec = 2, sampleRate = 8000, channels = 1, bitDepth = 8): Buffer {
  const byteRate = sampleRate * channels * (bitDepth / 8);
  const dataSize = byteRate * durationSec;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(channels * (bitDepth / 8), 32);
  buf.writeUInt16LE(bitDepth, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function makeMinimalFlacHeaderBuffer(sampleRate = 44100, channels = 2, bitDepth = 16, durationSec = 240): Buffer {
  const buf = Buffer.alloc(42);
  buf.write('fLaC', 0, 'ascii');
  buf[4] = 0x80; // last block, type 0 (STREAMINFO)
  buf.writeUIntBE(34, 5, 3);
  const totalSamples = BigInt(sampleRate * durationSec);
  const packed =
    (BigInt(sampleRate) << 44n)
    | (BigInt(channels - 1) << 41n)
    | (BigInt(bitDepth - 1) << 36n)
    | totalSamples;
  buf.writeBigUInt64BE(packed, 18);
  return buf;
}

function makeMinimalPngBuffer(width = 1000, height = 1000): Buffer {
  const buf = Buffer.alloc(32);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('repairMojibake restores GB18030 Latin-1 mojibake losslessly without false positives', () => {
  const r1 = repairMojibake('Âþ²½ÈËÉúÂ·');
  assert.ok(r1, '应识别 漫步人生路 乱码');
  assert.equal(r1.repaired, '漫步人生路');
  assert.equal(r1.encoding, 'gb18030');

  const r2 = repairMojibake('¶«¾©NHKÑÝ³ª»á');
  assert.ok(r2, '应识别 东京NHK演唱会 乱码');
  assert.equal(r2.repaired, '东京NHK演唱会');

  assert.equal(repairMojibake('Café'), null, '不得误改正常法语词');
  assert.equal(repairMojibake('Amélie'), null, '不得误改正常欧洲人名');
  assert.equal(repairMojibake('王菲 - 执迷不悔'), null, '不得改写正常中文');
});

test('parseAudioHeaderDuration parses WAV & FLAC headers read-only without decoding', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-dur-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const wavPath = path.join(dir, 'sample.wav');
  fs.writeFileSync(wavPath, makeMinimalWavBuffer(3, 8000, 1, 8));
  const wavInfo = await parseAudioHeaderDuration(wavPath);
  assert.ok(wavInfo);
  assert.equal(wavInfo.durationMs, 3000);
  assert.equal(wavInfo.sampleRate, 8000);

  const flacPath = path.join(dir, 'sample.flac');
  fs.writeFileSync(flacPath, makeMinimalFlacHeaderBuffer(44100, 2, 16, 240));
  const flacInfo = await parseAudioHeaderDuration(flacPath);
  assert.ok(flacInfo);
  assert.equal(flacInfo.durationMs, 240_000);
  assert.equal(flacInfo.sampleRate, 44100);
  assert.equal(flacInfo.channels, 2);
  assert.equal(flacInfo.bitDepth, 16);
});

test('LibraryGovernanceService end-to-end non-destructive governance, catalog overlay & undo', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, '华语');
  const childRoot = path.join(musicRoot, 'Beyond');
  const albumDanny = path.join(musicRoot, '陈百强', '1983-偏偏喜欢你');
  const albumFaye = path.join(musicRoot, '王菲', '1994-天空');
  const albumWhole = path.join(musicRoot, '张学友', '1993-吻别');
  const albumStandalone = path.join(musicRoot, '邓丽君', '1985-东京NHK演唱会');
  for (const d of [childRoot, albumDanny, albumFaye, albumWhole, albumStandalone]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // 写入真实小 WAV 文件供 64KB 时长扫描验证（绝不转码）
  fs.writeFileSync(path.join(albumDanny, '01 偏偏喜欢你.wav'), makeMinimalWavBuffer(2, 8000, 1, 8));

  const collectionDbPath = path.join(tmp, 'collection.v1.sqlite');
  const artDbPath = `${collectionDbPath}.album-artwork-resources.sqlite`;
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');

  // 构建模拟只读原库（严格还原真实表结构）
  const colDb = new DatabaseSync(collectionDbPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
    CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
  `);

  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-main', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-dup', JSON.stringify({ path: childRoot, label: 'Beyond' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('root-main', 'sr-main', JSON.stringify({ label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('root-dup', 'sr-dup', JSON.stringify({ label: 'Beyond' }));

  const addTrack = (
    id: string,
    assetId: string,
    rootId: string,
    srId: string,
    relative: string,
    fields: Record<string, unknown>,
  ) => {
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(assetId, rootId, srId, relative, '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(id, assetId, '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`obs-${id}`, id, JSON.stringify({ fields }));
  };

  // 1. 重叠子根重复登记
  addTrack('t-dup', 'a-dup', 'root-dup', 'sr-dup', '01 海阔天空.wav', { title: '海阔天空', artist: 'Beyond', album: '乐与怒' });
  // 2. WAV 缺失全部标签
  addTrack('t-danny', 'a-danny', 'root-main', 'sr-main', '陈百强/1983-偏偏喜欢你/01 偏偏喜欢你.wav', {});
  // 3. 艺人别名 王靖雯 + G.E.M. 鄧紫棋
  addTrack('t-faye', 'a-faye', 'root-main', 'sr-main', '王菲/1994-天空/01 天空.flac', { title: '天空', artist: '王靖雯', album: '天空', year: '1994' });
  addTrack('t-gem', 'a-gem', 'root-main', 'sr-main', '邓紫棋/2015-新的心跳/01 泡沫.wav', { title: '泡沫', artist: 'G.E.M. 鄧紫棋', album: '新的心跳', year: '2015' });
  // 4. GBK 乱码 MP3
  addTrack('t-moji', 'a-moji', 'root-main', 'sr-main', '邓丽君/漫步人生路/01.mp3', { title: 'Âþ²½ÈËÉúÂ·', artist: '邓丽君', album: '¶«¾©NHKÑÝ³ª»á', year: '1983' });
  // 5. 已有分轨的整轨 WAV 镜像
  addTrack('t-whole', 'a-whole', 'root-main', 'sr-main', '张学友/1993-吻别/CDImage.wav', { title: 'CDImage', artist: '张学友', album: '吻别', year: '1993' });
  addTrack('t-split1', 'a-split1', 'root-main', 'sr-main', '张学友/1993-吻别/01 吻别.wav', { title: '吻别', artist: '张学友', album: '吻别', year: '1993' });
  addTrack('t-split2', 'a-split2', 'root-main', 'sr-main', '张学友/1993-吻别/02 情网.wav', { title: '情网', artist: '张学友', album: '吻别', year: '1993' });
  for (let i = 0; i < 4; i += 1) {
    colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('cue-whole', i, 'a-whole', '{}');
  }
  // 6. 纯整轨 APE（无分轨）
  addTrack('t-standalone', 'a-standalone', 'root-main', 'sr-main', '邓丽君/1985-东京NHK演唱会/CDImage.ape', { title: 'CDImage', artist: '邓丽君', album: '东京NHK演唱会', year: '1985' });
  for (let i = 0; i < 3; i += 1) {
    colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('cue-stand', i, 'a-standalone', '{}');
  }
  // 7. 扫描被拒文件
  colDb.prepare('INSERT INTO local_scan_file_state VALUES (?, ?, ?)').run(
    'root-main',
    '损坏目录/bad.ape',
    JSON.stringify({ outcome: 'rejected', code: 'PARSE_FAILED', message: 'corrupt header' }),
  );
  colDb.close();

  // 构建只读封面资源库
  const artDb = new DatabaseSync(artDbPath);
  artDb.exec(`
    CREATE TABLE local_album_artwork_resources (content_hash TEXT PRIMARY KEY, metadata TEXT NOT NULL, jpeg BLOB NOT NULL);
    CREATE TABLE local_album_artwork_bindings (dataset_id TEXT NOT NULL, root_id TEXT NOT NULL, album_key TEXT NOT NULL, representative_track_id TEXT, content_hash TEXT, evidence TEXT NOT NULL, PRIMARY KEY(dataset_id, root_id, album_key));
  `);
  const hashLow = 'a'.repeat(64);
  const hashNonSq = 'b'.repeat(64);
  artDb.prepare('INSERT INTO local_album_artwork_resources VALUES (?, ?, ?)').run(hashLow, JSON.stringify({ original: { width: 300, height: 300 } }), Buffer.from([1, 2]));
  artDb.prepare('INSERT INTO local_album_artwork_resources VALUES (?, ?, ?)').run(hashNonSq, JSON.stringify({ original: { width: 800, height: 400 } }), Buffer.from([1, 2]));
  artDb.prepare('INSERT INTO local_album_artwork_bindings VALUES (?, ?, ?, ?, ?, ?)').run('ds', 'root-main', 'alb-danny', 't-danny', null, '{}');
  artDb.prepare('INSERT INTO local_album_artwork_bindings VALUES (?, ?, ?, ?, ?, ?)').run('ds', 'root-main', 'alb-faye', 't-faye', hashLow, '{}');
  artDb.prepare('INSERT INTO local_album_artwork_bindings VALUES (?, ?, ?, ?, ?, ?)').run('ds', 'root-main', 'alb-whole', 't-whole', hashNonSq, '{}');
  artDb.close();

  // 记录 collection.v1.sqlite 治理前 SHA-256（验证全流程绝不写入原库）
  const beforeHash = createHash('sha256').update(fs.readFileSync(collectionDbPath)).digest('hex');

  const store = new LibraryGovernanceStore(govDbPath);
  t.after(() => store.close());

  const reader = createReadOnlyLocalCatalogReader(collectionDbPath, store);
  const pngBytes = makeMinimalPngBuffer(1000, 1000);
  const service = new LibraryGovernanceService({
    collectionDbPath,
    store,
    onGovernanceMutated: () => reader.invalidateCache?.(),
    fetchImpl: (async () => new Response(pngBytes, { status: 200, headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch,
  });

  // 1. 体检报告准确性
  const h1 = service.getHealthReport(true);
  assert.equal(h1.overlappingRootsCount, 1);
  assert.equal(h1.overlappingDuplicateTracks, 1);
  assert.equal(h1.wholeDiscWithSplitsTotal, 1);
  assert.equal(h1.wholeDiscMarkedCount, 0);
  assert.equal(h1.standaloneWholeDiscCount, 1);
  assert.equal(h1.mojibakePendingCount, 1);
  assert.equal(h1.artistAliasPendingCount, 2); // 王靖雯 + G.E.M. 鄧紫棋
  assert.equal(h1.inferableMissingMetadataCount, 1); // t-danny WAV
  assert.equal(h1.artworkMissingCount, 1);
  assert.equal(h1.artworkLowResCount, 1);
  assert.equal(h1.artworkNonSquareCount, 1);
  assert.equal(h1.rejectedFilesCount, 1);

  // 2. 应用整轨母带归类、乱码还原、艺人合并、WAV 缺失标签补全
  const rWhole = service.applyFix({ kind: 'mark-whole-disc-masters' });
  assert.equal(rWhole.affectedCount, 1);
  const rMoji = service.applyFix({ kind: 'repair-mojibake' });
  assert.equal(rMoji.affectedCount, 1);
  const rAlias = service.applyFix({ kind: 'normalize-artists' });
  assert.equal(rAlias.affectedCount, 2);
  const rMeta = service.applyFix({ kind: 'infer-missing-metadata' });
  assert.equal(rMeta.affectedCount, 1);

  // 3. 启动极速扫头时长回填
  service.startDurationScan();
  await new Promise(resolve => setTimeout(resolve, 120));
  const durStatus = service.getDurationScanStatus();
  assert.ok(durStatus.cachedCount >= 1, 'WAV 真实时长应已写入 duration_cache');

  // 4. 验证 local-catalog-reader 已实时生效叠加层（去重子根、隐藏整轨母带、修复乱码、规范艺人、补全 WAV 标签与时长）
  const playable = reader.listAllPlayableTracks!();
  assert.ok(!playable.some(tr => tr.trackId === 't-dup'), '重叠子根曲目不得重复出现在推荐池');
  assert.ok(!playable.some(tr => tr.trackId === 't-whole'), '已归类的整轨母带不得混入日常单曲推荐池');
  const danny = playable.find(tr => tr.trackId === 't-danny');
  assert.ok(danny, 'WAV 单曲应保留在可播曲池');
  assert.equal(danny.audioFormat, 'WAV', '绝不将 WAV 转成 FLAC');
  assert.equal(danny.title, '偏偏喜欢你');
  assert.equal(danny.artists[0], '陈百强');
  assert.equal(danny.album, '偏偏喜欢你');
  assert.equal(danny.year, 1983);
  assert.equal(danny.durationMs, 2000);

  const faye = playable.find(tr => tr.trackId === 't-faye');
  assert.equal(faye?.artists[0], '王菲', '王靖雯应合并至王菲');
  const gem = playable.find(tr => tr.trackId === 't-gem');
  assert.equal(gem?.artists[0], '邓紫棋', 'G.E.M. 鄧紫棋应合并至邓紫棋');
  const moji = playable.find(tr => tr.trackId === 't-moji');
  assert.equal(moji?.title, '漫步人生路');
  assert.equal(moji?.album, '东京NHK演唱会');

  // 5. 验证一键撤回（撤回艺人规范批次，王靖雯恢复原值）
  const undoRes = service.undoBatch(rAlias.batchId);
  assert.equal(undoRes.revertedCount, 2);
  const playableAfterUndo = reader.listAllPlayableTracks!();
  assert.equal(playableAfterUndo.find(tr => tr.trackId === 't-faye')?.artists[0], '王靖雯');

  // 6. 验证封面安全写入 cover.png（缺图可写、默认拒绝覆盖已有封面）
  const coverRes = await service.applyAlbumCover({
    rootId: 'root-main',
    relativeDir: '陈百强/1983-偏偏喜欢你',
    imageUrl: 'https://example.test/cover.png',
    sourceLabel: 'Test',
    overwriteExisting: false,
  });
  assert.equal(coverRes.applied, true);
  assert.equal(coverRes.width, 1000);
  assert.ok(fs.existsSync(coverRes.filePath));
  await assert.rejects(
    () => service.applyAlbumCover({
      rootId: 'root-main',
      relativeDir: '陈百强/1983-偏偏喜欢你',
      imageUrl: 'https://example.test/cover.png',
      overwriteExisting: false,
    }),
    /已存在封面文件/u,
  );

  // 7. 铁律校验：collection.v1.sqlite 字节级零改动，WAV 原文件完好无损
  const afterHash = createHash('sha256').update(fs.readFileSync(collectionDbPath)).digest('hex');
  assert.equal(afterHash, beforeHash, 'collection.v1.sqlite 必须字节级零改动');
  assert.ok(fs.existsSync(path.join(albumDanny, '01 偏偏喜欢你.wav')), 'WAV 原文件必须完好无损');
});

test('previewCueSplit & splitWholeDisc perform bit-exact PCM WAV lossless split and auto-mark master', async t => {
  assert.equal(resolveCueSplitOutputSpec('WAV').outputFormat, 'WAV', 'WAV 必须保持 WAV');
  assert.equal(resolveCueSplitOutputSpec('APE').outputFormat, 'WAV', 'APE 必须无损解包为 WAV 而非 FLAC');
  assert.equal(resolveCueSplitOutputSpec('FLAC').outputFormat, 'FLAC', 'FLAC 保持 FLAC');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-split-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, '华语');
  const albumDir = path.join(musicRoot, '邓紫棋', '2012-Xposed');
  fs.mkdirSync(albumDir, { recursive: true });

  // 合成 3 秒 8000Hz 16-bit 立体声 PCM WAV（每 1 秒填入不同特征字节 0x11 / 0x22 / 0x33 以验证逐字节无损直切）
  const sampleRate = 8000;
  const channels = 2;
  const bitDepth = 16;
  const blockAlign = channels * (bitDepth / 8);
  const bytesPerSec = sampleRate * blockAlign;
  const totalData = bytesPerSec * 3;
  const srcWav = makeMinimalWavBuffer(3, sampleRate, channels, bitDepth);
  srcWav.fill(0x11, 44, 44 + bytesPerSec);
  srcWav.fill(0x22, 44 + bytesPerSec, 44 + bytesPerSec * 2);
  srcWav.fill(0x33, 44 + bytesPerSec * 2, 44 + totalData);
  const srcWavPath = path.join(albumDir, 'CDImage.wav');
  fs.writeFileSync(srcWavPath, srcWav);
  const srcHashBefore = createHash('sha256').update(srcWav).digest('hex');

  const collectionDbPath = path.join(tmp, 'collection.v1.sqlite');
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');

  const colDb = new DatabaseSync(collectionDbPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_sources (id TEXT PRIMARY KEY, sidecar_id TEXT NOT NULL, library_root_id TEXT NOT NULL, relative TEXT NOT NULL, batch_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r1', 'sr1', JSON.stringify({ label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a-xposed', 'r1', 'sr1', '邓紫棋/2012-Xposed/CDImage.wav', '{}');
  colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-xposed', 'a-xposed', '{}');
  colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('o1', 't-xposed', JSON.stringify({ fields: { title: 'CDImage', artist: 'G.E.M. 鄧紫棋', album: 'Xposed', year: '2012' } }));
  colDb.prepare('INSERT INTO local_cue_sources VALUES (?, ?, ?, ?, ?, ?)').run(
    'snap-1', 'sc-1', 'r1', '邓紫棋/2012-Xposed/CDImage.cue', 'b-1',
    JSON.stringify({ item: { result: { albumTitle: 'Xposed', albumPerformer: 'G.E.M. 鄧紫棋' } } }),
  );
  const cueEntries = [
    { trackNumber: 1, index01Frames: 0, title: '泡沫', performer: 'G.E.M. 鄧紫棋' },
    { trackNumber: 2, index01Frames: 75, title: '下一秒', performer: 'G.E.M. 鄧紫棋' },
    { trackNumber: 3, index01Frames: 150, title: '奇迹', performer: 'G.E.M. 鄧紫棋' },
  ];
  cueEntries.forEach((tr, idx) => {
    colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('snap-1', idx, 'a-xposed', JSON.stringify(tr));
  });
  colDb.close();

  const store = new LibraryGovernanceStore(govDbPath);
  t.after(() => store.close());
  const service = new LibraryGovernanceService({ collectionDbPath, store });

  const preview = await service.previewCueSplit('t-xposed');
  assert.equal(preview.outputFormat, 'WAV');
  assert.equal(preview.totalTracks, 3);
  assert.equal(preview.artist, '邓紫棋', '预览自动规范艺人名');
  assert.equal(preview.tracks[0]?.outputFileName, '01 泡沫.wav');
  assert.equal(preview.tracks[1]?.outputFileName, '02 下一秒.wav');
  assert.equal(preview.tracks[2]?.outputFileName, '03 奇迹.wav');

  const receipt = await service.splitWholeDisc({ trackId: 't-xposed', markAsMaster: true });
  assert.equal(receipt.outputFormat, 'WAV');
  assert.equal(receipt.createdFiles.length, 3);
  assert.equal(receipt.markedAsMaster, true);
  assert.ok(receipt.batchId, '自动标为母带应生成可撤回批次');

  // 逐字节核验分轨 PCM 样本与原整轨 100% 一致，且带有 LIST INFO + ID3v2 中文标签与准确时长
  const expectedFill = [0x11, 0x22, 0x33];
  for (let i = 0; i < 3; i += 1) {
    const outPath = path.join(albumDir, preview.tracks[i]!.outputFileName);
    assert.ok(fs.existsSync(outPath), `分轨文件应存在: ${outPath}`);
    const outBuf = fs.readFileSync(outPath);
    assert.equal(outBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(outBuf.subarray(36, 40).toString('ascii'), 'data');
    assert.equal(outBuf.readUInt32LE(40), bytesPerSec);
    const pcmSlice = outBuf.subarray(44, 44 + bytesPerSec);
    assert.ok(pcmSlice.every(b => b === expectedFill[i]!), `第 ${i + 1} 首 PCM 样本必须逐字节无损匹配`);
    assert.ok(outBuf.indexOf(Buffer.from('LIST')) > 44, '应写入 RIFF LIST INFO 标签');
    assert.ok(outBuf.indexOf(Buffer.from('id3 ')) > 44, '应写入 ID3v2.3 UTF-16 标签');
    const dur = await parseAudioHeaderDuration(outPath);
    assert.equal(dur?.durationMs, 1000, '单曲时长应为精确 1000ms');
  }

  // 原整轨文件必须字节级完好保留，且已被标记为整轨母带
  const srcHashAfter = createHash('sha256').update(fs.readFileSync(srcWavPath)).digest('hex');
  assert.equal(srcHashAfter, srcHashBefore, '原整轨 WAV 必须零修改完整保留供录音模块');
  assert.equal(store.getAllOverlays().get('t-xposed')?.role, 'whole_disc_master');

  // 再次执行分轨应跳过已有文件绝不覆盖
  const second = await service.splitWholeDisc({ trackId: 't-xposed', markAsMaster: true });
  assert.equal(second.createdFiles.length, 0);
  assert.equal(second.skippedExisting.length, 3);
});

test('tolerant CUE parser rescues unbound/malformed CUEs, virtual CUE snaps to silence valleys, and folder align fills generic WAVs', async t => {
  // 1. 宽容 CUE 解析：兼容非标指令、错写 FILE 名、缺引号
  const parsedCue = parseTolerantCueText([
    'REM GENRE Pop',
    'REM DATE 2011',
    'CATALOG 1234567890123',
    'PERFORMER "王杰"',
    'TITLE "浪子之声 CD1"',
    'FILE "WrongName.ape" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "一场游戏一场梦"',
    '    INDEX 01 00:00:00',
    '  TRACK 02 AUDIO',
    '    TITLE "安妮',
    '    INDEX 01 04:15:00',
  ].join('\r\n'));
  assert.ok(parsedCue);
  assert.equal(parsedCue.year, 2011);
  assert.equal(parsedCue.albumTitle, '浪子之声 CD1');
  assert.equal(parsedCue.tracks.length, 2);
  assert.equal(parsedCue.tracks[1]?.title, '安妮');
  assert.equal(parsedCue.tracks[1]?.index01Frames, 4 * 60 * 75 + 15 * 75);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-vcue-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, '华语');
  const vcueDir = path.join(musicRoot, '黄贯中', '2002-PLAY IT LOUD');
  const alignDir = path.join(musicRoot, '陈百强', '1983-偏偏喜欢你');
  fs.mkdirSync(vcueDir, { recursive: true });
  fs.mkdirSync(alignDir, { recursive: true });

  // 2. 合成 15 秒 16-bit 立体声 PCM WAV：0–4.5s 有声、4.5–5.5s 静音(中心5.0s)、5.5–9.5s 有声、9.5–10.5s 静音(中心10.0s)、10.5–15s 有声
  const sr = 8000;
  const wav15 = makeMinimalWavBuffer(15, sr, 2, 16);
  const blockAlign = 4;
  for (let f = 0; f < 15 * sr; f += 1) {
    const sec = f / sr;
    const isSilent = (sec >= 4.5 && sec <= 5.5) || (sec >= 9.5 && sec <= 10.5);
    const val = isSilent ? 0 : ((f % 16 < 8) ? 16000 : -16000);
    const pos = 44 + f * blockAlign;
    wav15.writeInt16LE(val, pos);
    wav15.writeInt16LE(val, pos + 2);
  }
  const vcueWavPath = path.join(vcueDir, 'CDImage.wav');
  fs.writeFileSync(vcueWavPath, wav15);

  // 检测静音谷底应精准锁定 5000ms 与 10000ms 两处
  const scan = await detectAudioSilenceValleys(vcueWavPath, 'WAV');
  assert.equal(scan.totalDurationMs, 15_000);
  assert.equal(scan.valleys.length, 2);
  assert.ok(Math.abs(scan.valleys[0]!.centerMs - 5000) <= 200);
  assert.ok(Math.abs(scan.valleys[1]!.centerMs - 10_000) <= 200);

  // 合成两首缺失标题的 01.wav / 02.wav 用于目录对齐测试
  fs.writeFileSync(path.join(alignDir, '01.wav'), makeMinimalWavBuffer(2, 8000, 1, 8));
  fs.writeFileSync(path.join(alignDir, '02.wav'), makeMinimalWavBuffer(3, 8000, 1, 8));

  const collectionDbPath = path.join(tmp, 'collection.v1.sqlite');
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');
  const colDb = new DatabaseSync(collectionDbPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_sources (id TEXT PRIMARY KEY, sidecar_id TEXT NOT NULL, library_root_id TEXT NOT NULL, relative TEXT NOT NULL, batch_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r1', 'sr1', JSON.stringify({ label: '华语' }));

  const add = (id: string, aid: string, rel: string, fields: Record<string, unknown>) => {
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(aid, 'r1', 'sr1', rel, '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(id, aid, '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`o-${id}`, id, JSON.stringify({ fields }));
  };
  add('t-vcue', 'a-vcue', '黄贯中/2002-PLAY IT LOUD/CDImage.wav', {});
  add('t-al1', 'a-al1', '陈百强/1983-偏偏喜欢你/01.wav', {});
  add('t-al2', 'a-al2', '陈百强/1983-偏偏喜欢你/02.wav', {});
  colDb.close();

  const store = new LibraryGovernanceStore(govDbPath);
  t.after(() => store.close());
  const service = new LibraryGovernanceService({ collectionDbPath, store });

  const health = service.getHealthReport(true);
  assert.equal(health.uncuedWholeDiscCount, 1, '无 CUE 的 CDImage.wav 应被识别到无 CUE 整轨桶');

  // 3. 虚拟 CUE 生成 + 静音吸附 + 落盘 .cue + 无损 WAV 分轨 + 自动标为母带
  const officialAlbum = {
    id: 'itunes:999',
    source: 'itunes' as const,
    sourceLabel: 'Apple Music / iTunes',
    albumName: 'PLAY IT LOUD',
    artistName: '黄贯中',
    year: 2002,
    trackCount: 3,
    totalDurationMs: 15_000,
    tracks: [
      { trackNumber: 1, title: '初哥', artist: '黄贯中', durationMs: 4800 },
      { trackNumber: 2, title: 'Lady', artist: '黄贯中', durationMs: 5300 },
      { trackNumber: 3, title: '离开我吧', artist: '黄贯中', durationMs: 4900 },
    ],
  };
  const plan = await service.buildVirtualCue({ trackId: 't-vcue', album: officialAlbum });
  assert.equal(plan.silenceValleyCount, 2);
  assert.equal(plan.gaplessWarningCount, 0);
  assert.equal(plan.tracks[1]?.snapStatus, 'snapped');
  assert.ok(Math.abs(plan.tracks[1]!.startMs - 5000) <= 200, '第 2 首切点应自动吸附到 5.0s 静音谷底');
  assert.ok(Math.abs(plan.tracks[2]!.startMs - 10_000) <= 200, '第 3 首切点应自动吸附到 10.0s 静音谷底');

  const splitRes = await service.applyVirtualCueSplit({
    trackId: 't-vcue',
    album: plan.album,
    artist: plan.artist,
    year: plan.year,
    writeCueFile: true,
    markAsMaster: true,
    tracks: plan.tracks.map(tr => ({
      trackNumber: tr.trackNumber,
      title: tr.title,
      artist: tr.artist,
      startMs: tr.startMs,
      ...(tr.endMs !== undefined ? { endMs: tr.endMs } : {}),
    })),
  });
  assert.equal(splitRes.outputFormat, 'WAV');
  assert.equal(splitRes.createdFiles.length, 3);
  assert.equal(splitRes.markedAsMaster, true);
  assert.ok(splitRes.cueFilePath && fs.existsSync(splitRes.cueFilePath), '应落盘标准 UTF-8 .cue');
  assert.equal(store.getAllOverlays().get('t-vcue')?.role, 'whole_disc_master');

  // 4. 目录曲目表对齐补全（01.wav / 02.wav）+ 一键撤回
  const alignAlbum = {
    id: 'itunes:888',
    source: 'itunes' as const,
    sourceLabel: 'Apple Music / iTunes',
    albumName: '偏偏喜欢你',
    artistName: '陳百強',
    year: 1983,
    trackCount: 2,
    tracks: [
      { trackNumber: 1, title: '偏偏喜欢你', artist: '陳百強', durationMs: 2000 },
      { trackNumber: 2, title: '相思河畔', artist: '陳百強', durationMs: 3000 },
    ],
  };
  const alignPreview = await service.previewFolderAlign({
    rootId: 'r1',
    relativeDir: '陈百强/1983-偏偏喜欢你',
    album: alignAlbum,
  });
  assert.equal(alignPreview.matchedCount, 2);
  assert.equal(alignPreview.items[0]?.proposedTitle, '偏偏喜欢你');
  assert.equal(alignPreview.items[0]?.proposedArtist, '陈百强', '对齐时同步按别名词典规范为简体陈百强');
  assert.equal(alignPreview.items[0]?.durationDeltaMs, 0);

  const alignReceipt = await service.applyFolderAlign({
    rootId: 'r1',
    relativeDir: '陈百强/1983-偏偏喜欢你',
    album: alignAlbum,
  });
  assert.equal(alignReceipt.affectedCount, 2);
  assert.equal(store.getAllOverlays().get('t-al1')?.title, '偏偏喜欢你');
  assert.equal(store.getAllOverlays().get('t-al2')?.title, '相思河畔');
});
