import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  GovernanceOverlayProjector,
  LibraryGovernanceService,
  LibraryGovernanceStore,
  detectActualAudioFormat,
  detectAudioSilenceValleys,
  extractAlbumAndEdition,
  inferMissingTrackMetadata,
  parseAudioHeaderDuration,
  parseTolerantCueText,
  repairMojibake,
  resolveCueSplitOutputSpec,
} from '../src/governance/index.js';
import { createReadOnlyLocalCatalogReader } from '../src/recommendations/local-catalog-reader.js';
import {
  audiophileEditionPriority,
  buildLocalChannelPlaylist,
} from '../src/recommendations/local-channel-recommender.js';
import { RecommendationsStore } from '../src/recommendations/store.js';
import {
  AudioLoudnessStore,
  LoudnessBackgroundScanner,
  type PortableLoudnessEntry,
} from '../src/audio-engine/loudness-store.js';
import type { AudioEngineProcess } from '../src/audio-engine/engine-process.js';
import { SOURCE_WRITES_OPERATION } from '../src/collection/local-source-writes-journal.js';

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
    CREATE TABLE local_cue_sources (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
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
    fetchImpl: (async () => new Response(new Uint8Array(pngBytes), { status: 200, headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch,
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

  // 写入私有歌词只调整缺词项，前台与后台统计都不重扫曲库。
  const missing = service.listIssues({ bucket: 'missing-lyrics', limit: 10 }).items;
  const lyricId = missing.find(item => item.trackId)?.trackId;
  assert.ok(lyricId);
  const overlayReads = t.mock.method(store, 'getAllOverlays');
  await service.applyTrackLyrics({ trackId: lyricId, lrcText: '[00:01.00]合成测试', privateOnly: true });
  const revised = service.getHealthReport(false);
  assert.equal(revised.lyricsFilledCount, h1.lyricsFilledCount + 1);
  assert.equal(revised.lyricsPrivateDbCount, (h1.lyricsPrivateDbCount ?? 0) + 1);
  assert.equal(revised.missingLyricsCount, h1.missingLyricsCount - 1);
  assert.ok(!service.listIssues({ bucket: 'missing-lyrics', limit: 10 }).items.some(item => item.trackId === lyricId));
  assert.equal(overlayReads.mock.callCount(), 0);
  overlayReads.mock.restore();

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
  const service = new LibraryGovernanceService({ collectionDbPath, store, isSourceWriteEnabled: () => true });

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
  const service = new LibraryGovernanceService({ collectionDbPath, store, isSourceWriteEnabled: () => true });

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

test('v5.6.0 审计回归：假名乱码与中点误伤、多碟盒装艺人、accepted CUE 误判与 Roon 多版本发烧优选', async t => {
  // 1. 乱码回归：独立中点不吞 ASCII 字母；GB18030 日文假名正确还原不跌入 Big5
  assert.equal(repairMojibake('No More·No War·So Boss'), null, '英文间隔号 · 不得被误判为 GBK 乱码');
  assert.equal(repairMojibake('¤Ä¤°¤Ê¤¤')?.repaired, 'つぐない');
  assert.equal(repairMojibake('¥¢¥«¥·¥¢¤ÎÃÎ')?.repaired, 'アカシアの梦');
  assert.equal(repairMojibake('Ò¹¤Î¥Õ¥¨¥ê©`¥Ü©`¥È')?.repaired, '夜のフエリーボート');

  // 2. 多碟合集子目录推断：艺人取顶层目录 dirs[0]，不取盒装专辑目录名
  const boxInfer = inferMissingTrackMetadata({
    relativePath: '邓紫棋/2015-百变天后3CD[白天鹅音像]/百变天后CD1/01 What have u dorle.wav',
  });
  assert.ok(boxInfer);
  assert.equal(boxInfer.artist, '邓紫棋');
  assert.equal(boxInfer.year, 2015);
  assert.ok(boxInfer.album && !boxInfer.album.includes('CD1'), `专辑不应落入子碟目录: ${boxInfer.album}`);

  // 3. Roon 风格多版本徽章提取：保留单字符专辑名 0 与独立版次徽章
  const edVinyl = extractAlbumAndEdition('2018 林忆莲《0》[香港限量黑胶版] [WAV]', '林忆莲');
  assert.equal(edVinyl.pureAlbum, '0');
  assert.equal(edVinyl.editionLabel, '香港限量黑胶版');
  assert.equal(edVinyl.year, 2018);

  const edHiRes = extractAlbumAndEdition('[Hires]林忆莲 - 0 2024 24-96', '林忆莲');
  assert.equal(edHiRes.pureAlbum, '0');
  assert.equal(edHiRes.editionLabel, 'Hi-Res 24-96');
  assert.equal(edHiRes.year, 2024);

  const edK2hd = extractAlbumAndEdition('1991 林忆莲《野花 K2HD》[日本限量版] [WAV]', '林忆莲');
  assert.equal(edK2hd.pureAlbum, '野花');
  assert.ok(edK2hd.editionLabel?.includes('K2HD'));
  assert.ok(edK2hd.editionLabel?.includes('日本限量版'));

  const edDsd = extractAlbumAndEdition('林忆莲 Wild Flower野花[DSD]', '林忆莲');
  assert.equal(edDsd.editionLabel, 'DSD');

  // 4. 服务层端到端回归：
  //    a) accepted CUE（如单曲版）绝不再落入 standalone-whole-disc
  //    b) 已写入的历史错误 mojibake / box-set artist 覆盖自动重校
  //    c) Roon 多版本林忆莲《0》保留各自专辑目录并提取 edition_label + 发烧版推荐优选
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-v56-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, '华语');
  fs.mkdirSync(path.join(musicRoot, '邓紫棋/2015-百变天后3CD[白天鹅音像]/百变天后CD1'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, '林忆莲/2018 林忆莲《0》[香港限量黑胶版] [WAV]'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, '林忆莲/[Hires]林忆莲 - 0 2024 24-96'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, '林忆莲/2024_0'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, '草蜢/1995-单曲版'), { recursive: true });

  fs.writeFileSync(path.join(musicRoot, '邓紫棋/2015-百变天后3CD[白天鹅音像]/百变天后CD1/01 What have u dorle.wav'), makeMinimalWavBuffer(2));
  fs.writeFileSync(path.join(musicRoot, '林忆莲/2018 林忆莲《0》[香港限量黑胶版] [WAV]/03.纤维.wav'), makeMinimalWavBuffer(2));
  fs.writeFileSync(path.join(musicRoot, '林忆莲/[Hires]林忆莲 - 0 2024 24-96/03 纤维.flac'), makeMinimalFlacHeaderBuffer());
  fs.writeFileSync(path.join(musicRoot, '林忆莲/2024_0/03 纤维.flac'), makeMinimalFlacHeaderBuffer());
  fs.writeFileSync(path.join(musicRoot, '草蜢/1995-单曲版/01 No More.flac'), makeMinimalFlacHeaderBuffer());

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

  // 草蜢正常中点 + 单曲 accepted CUE（不应被视为失败 CUE 纯整轨）
  add('t-dot', 'a-dot', '草蜢/1995-单曲版/01 No More.flac', {
    title: 'No More·No War·So Boss',
    artists: ['草蜢'],
    album: '单曲版',
    year: '1995',
  });
  colDb.prepare('INSERT INTO local_cue_sources VALUES (?, ?, ?, ?, ?, ?)').run(
    'cue-ok',
    'sc-ok',
    'r1',
    '草蜢/1995-单曲版/single.cue',
    'b1',
    JSON.stringify({ outcome: 'accepted' }),
  );
  // 邓丽君日文假名乱码
  add('t-kana', 'a-kana', '邓丽君/1985-演唱会/01.mp3', {
    title: '¤Ä¤°¤Ê¤¤',
    artists: ['邓丽君'],
    album: '演唱会',
    year: '1985',
  });
  // 邓紫棋多碟合集 WAV
  add('t-box', 'a-box', '邓紫棋/2015-百变天后3CD[白天鹅音像]/百变天后CD1/01 What have u dorle.wav', {});
  // 林忆莲《0》3 个独立版本
  add('t-sandy-wav', 'a-sandy-wav', '林忆莲/2018 林忆莲《0》[香港限量黑胶版] [WAV]/03.纤维.wav', {
    title: '纤维',
    artists: ['林忆莲'],
    album: '0 [香港限量黑胶版]',
    year: 2018,
  });
  add('t-sandy-hires', 'a-sandy-hires', '林忆莲/[Hires]林忆莲 - 0 2024 24-96/03 纤维.flac', {
    title: '纤维',
    artists: ['林忆莲'],
    album: '0 (2024版)',
    year: 2024,
  });
  add('t-sandy-flac', 'a-sandy-flac', '林忆莲/2024_0/03 纤维.flac', {
    title: '纤维',
    artists: ['林忆莲'],
    album: '0',
    year: 2024,
  });
  colDb.close();

  const store = new LibraryGovernanceStore(govDbPath);
  t.after(() => store.close());

  // 预置旧版 v5.5 写坏的历史治理覆盖记录
  store.applyOverlayBatch({
    action: 'repair-mojibake',
    title: '旧版乱码批',
    patches: [
      { trackId: 't-dot', title: 'No More種o War稴o Boss', ruleSource: 'mojibake-repair', confidence: 0.99 },
      { trackId: 't-kana', title: '勾什卅中', ruleSource: 'mojibake-repair', confidence: 0.98 },
    ],
  });
  store.applyOverlayBatch({
    action: 'infer-missing-metadata',
    title: '旧版多碟艺人批',
    patches: [
      {
        trackId: 't-box',
        title: 'What have u dorle',
        artist: '2015-百变天后3CD[白天鹅音像]',
        album: '百变天后CD1',
        ruleSource: 'path-sibling-infer',
        confidence: 0.85,
      },
    ],
  });

  const service = new LibraryGovernanceService({ collectionDbPath, store });
  const h1 = service.getHealthReport(true);
  assert.equal(h1.standaloneWholeDiscCount, 0, 'outcome=accepted 的 CUE 目录绝不应误报为纯整轨');
  assert.equal(h1.mojibakePendingCount, 2, '应自动检出 2 条历史错误乱码记录等待重校');
  assert.equal(h1.inferableMissingMetadataCount, 1, '应自动检出多碟合集错误艺人等待重校');
  assert.ok(h1.editionPendingCount >= 2, '林忆莲《0》香港限量黑胶版与 Hi-Res 24-96 应进入版本徽章待提取桶');

  // 执行自动重校 + 提取版本徽章
  service.applyFix({ kind: 'repair-mojibake' });
  service.applyFix({ kind: 'infer-missing-metadata' });
  const edReceipt = service.applyFix({ kind: 'extract-editions' });
  assert.ok(edReceipt.affectedCount >= 2);

  const overlays = store.getAllOverlays();
  assert.equal(overlays.get('t-dot')?.title, 'No More·No War·So Boss', '历史误伤的中点标题应无损还原');
  assert.equal(overlays.get('t-kana')?.title, 'つぐない', '历史误判的 Big5 假名应自动重校为正确日文');
  assert.equal(overlays.get('t-box')?.artist, '邓紫棋', '历史盒装艺人名应重校为邓紫棋');
  assert.equal(overlays.get('t-sandy-wav')?.editionLabel, '香港限量黑胶版');
  assert.equal(overlays.get('t-sandy-hires')?.editionLabel, 'Hi-Res 24-96 · 2024版');
  assert.equal(overlays.get('t-sandy-wav')?.album, undefined, '提取版本徽章绝不覆盖原专辑名');

  // 5. 发烧友多版本优选：香港限量黑胶版 WAV > Hi-Res 24-96 FLAC > 普通 FLAC
  const reader = createReadOnlyLocalCatalogReader(collectionDbPath, store);
  const tracks = reader.listAllPlayableTracks!();
  const sandyTracks = tracks.filter(tr => tr.title === '纤维');
  assert.equal(sandyTracks.length, 3, '曲库读取层保留全部 3 个独立版本曲目');

  const pWav = audiophileEditionPriority(sandyTracks.find(tr => tr.trackId === 't-sandy-wav')!);
  const pHiRes = audiophileEditionPriority(sandyTracks.find(tr => tr.trackId === 't-sandy-hires')!);
  const pFlac = audiophileEditionPriority(sandyTracks.find(tr => tr.trackId === 't-sandy-flac')!);
  assert.ok(pWav > pHiRes && pHiRes > pFlac, `权重应满足 WAV黑胶(${pWav}) > Hi-Res FLAC(${pHiRes}) > 普通FLAC(${pFlac})`);

  // 纯本地频道去重自动选中 香港限量黑胶版 WAV 并展示版本徽章
  const playlist = buildLocalChannelPlaylist({
    channelId: 'hk-tw-pop',
    accountDomain: 'test',
    generatedDate: '2026-12-08',
    seedSalt: 1,
    targetCount: 10,
    nowMs: Date.now(),
    playableTracks: sandyTracks,
    heartedArtistWeights: new Map(),
    blockedRecordingIds: new Set(),
    heartLookup: () => ({ aggregatedLiked: false, activeHeartSources: [] }),
  });
  assert.equal(playlist.items.length, 1, '同曲 3 个版本在推荐频道内应自动去重为 1 首');
  assert.equal(playlist.items[0]?.localTrackId, 't-sandy-wav', '应优选香港限量黑胶版 WAV');
  assert.ok(playlist.items[0]?.reasonText.includes('香港限量黑胶版'), `推荐理由应透出真实版本徽章: ${playlist.items[0]?.reasonText}`);

  // 每日 35 首存储层 recording_sources 排序同样把 WAV 黑胶母带置顶为首选主音源
  const recStore = new RecommendationsStore(path.join(tmp, 'recs.v1.sqlite'));
  t.after(() => recStore.close());
  const now = Date.now();
  // 故意先插入普通 FLAC、再插 WAV 黑胶、再插 Hi-Res FLAC（让 Hi-Res updated_at 最新）
  recStore.upsertRecordingWithSource({
    title: '纤维',
    artists: ['林忆莲'],
    album: '0',
    source: { sourceKind: 'local', sourceEntityId: 't-sandy-flac', playable: true, audioFormat: 'FLAC', trackId: 't-sandy-flac' },
    nowMs: now,
  });
  recStore.upsertRecordingWithSource({
    title: '纤维',
    artists: ['林忆莲'],
    album: '0',
    source: {
      sourceKind: 'local',
      sourceEntityId: 't-sandy-wav',
      playable: true,
      audioFormat: 'WAV',
      editionLabel: '香港限量黑胶版 · WAV',
      trackId: 't-sandy-wav',
    },
    nowMs: now + 1,
  });
  const summary = recStore.upsertRecordingWithSource({
    title: '纤维',
    artists: ['林忆莲'],
    album: '0',
    source: {
      sourceKind: 'local',
      sourceEntityId: 't-sandy-hires',
      playable: true,
      audioFormat: 'FLAC',
      editionLabel: 'Hi-Res 24-96 · FLAC',
      trackId: 't-sandy-hires',
    },
    nowMs: now + 2,
  });
  assert.equal(summary.sources[0]?.sourceEntityId, 't-sandy-wav', '每日35首主音源应自动优选香港限量黑胶版 WAV');
  assert.equal(summary.sources[1]?.sourceEntityId, 't-sandy-hires', '次选应为 Hi-Res 24-96 FLAC');
  assert.equal(summary.sources[2]?.sourceEntityId, 't-sandy-flac', '末选应为普通 FLAC');

  // 一键撤回版本徽章批次
  service.undoBatch(edReceipt.batchId);
  assert.equal(store.getAllOverlays().get('t-sandy-wav')?.editionLabel, undefined, '撤回批次后版本徽章应清空');
});

test('v5.6.1 回归：超 64KB ID3v2 扫头与哨兵完结、HK/TW 多源搜图与曲目表、已分轨纯整轨剔除与 FLAC-in-WAV 魔数识别', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-v561-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. 构造前置 150KB ID3v2 标签的 WAV（模拟阿宝 WAV）与 FLAC（模拟好妹妹 FLAC）+ 错命名成 .wav 的真实 FLAC（模拟齐秦）
  const makeId3v2Prefix = (bodySize: number): Buffer => {
    const hdr = Buffer.alloc(10 + bodySize);
    hdr.write('ID3', 0, 'ascii');
    hdr[3] = 3; // ID3v2.3
    hdr[4] = 0;
    hdr[5] = 0;
    hdr[6] = (bodySize >>> 21) & 0x7f;
    hdr[7] = (bodySize >>> 14) & 0x7f;
    hdr[8] = (bodySize >>> 7) & 0x7f;
    hdr[9] = bodySize & 0x7f;
    return hdr;
  };
  const bigId3 = makeId3v2Prefix(150_000);
  const id3WavPath = path.join(tmp, 'id3-prefixed.wav');
  fs.writeFileSync(id3WavPath, Buffer.concat([bigId3, makeMinimalWavBuffer(5, 44100, 2, 16)]));
  const parsedId3Wav = await parseAudioHeaderDuration(id3WavPath);
  assert.ok(parsedId3Wav && Math.abs(parsedId3Wav.durationMs - 5000) <= 50, `超 64KB ID3v2 前置 WAV 应精准解析时长: ${JSON.stringify(parsedId3Wav)}`);

  const id3FlacPath = path.join(tmp, 'id3-prefixed.flac');
  fs.writeFileSync(id3FlacPath, Buffer.concat([bigId3, makeMinimalFlacHeaderBuffer(44100, 2, 16, 180)]));
  const parsedId3Flac = await parseAudioHeaderDuration(id3FlacPath);
  assert.equal(parsedId3Flac?.durationMs, 180_000, '超 64KB ID3v2 前置 FLAC 应精准解析时长');

  const fakeWavActuallyFlac = path.join(tmp, 'misnamed.wav');
  fs.writeFileSync(fakeWavActuallyFlac, makeMinimalFlacHeaderBuffer(44100, 2, 16, 300));
  assert.equal(await detectActualAudioFormat(fakeWavActuallyFlac, 'WAV'), 'FLAC', '真实内容为 fLaC 的 .wav 应识别为 FLAC');
  const parsedMisnamed = await parseAudioHeaderDuration(fakeWavActuallyFlac);
  assert.equal(parsedMisnamed?.durationMs, 300_000, '错写扩展名的 FLAC-in-WAV 亦应按魔数正确解析时长');

  // 2. 损坏文件头（totalSamples=0）写入哨兵 -1，扫描完后 durationMissingCount 归 0 且不污染 local-catalog-reader
  const musicRoot = path.join(tmp, '华语');
  fs.mkdirSync(path.join(musicRoot, '陈奕迅/Live'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, '邓紫棋/已分轨整轨'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, '许巍/大单曲'), { recursive: true });

  const corruptFlac = path.join(musicRoot, '陈奕迅/Live/01 broken.flac');
  fs.writeFileSync(corruptFlac, makeMinimalFlacHeaderBuffer(44100, 2, 16, 0));
  fs.writeFileSync(path.join(musicRoot, '邓紫棋/已分轨整轨/disc.wav'), makeMinimalWavBuffer(2));
  fs.writeFileSync(path.join(musicRoot, '邓紫棋/已分轨整轨/01 泡沫.wav'), makeMinimalWavBuffer(2));
  fs.writeFileSync(path.join(musicRoot, '邓紫棋/已分轨整轨/02 喜欢你.wav'), makeMinimalWavBuffer(2));
  fs.writeFileSync(path.join(musicRoot, '许巍/大单曲/01 - 一天.flac'), makeMinimalFlacHeaderBuffer(44100, 2, 16, 900)); // 15min numbered single

  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const govPath = path.join(tmp, 'library-governance.v1.sqlite');
  const colDb = new DatabaseSync(colPath);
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
  add('t-corrupt', 'a-corrupt', '陈奕迅/Live/01 broken.flac', { title: 'Broken', artists: ['陈奕迅'], album: 'Live', year: '2008' });
  add('t-split-disc', 'a-split-disc', '邓紫棋/已分轨整轨/disc.wav', { title: 'Disc', artists: ['邓紫棋'], album: 'Xposed', year: '2012' });
  colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('s1', 1, 'a-split-disc', '{}');
  colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('s1', 2, 'a-split-disc', '{}');
  add('t-xuwei', 'a-xuwei', '许巍/大单曲/01 - 一天.flac', { title: '一天', artists: ['许巍'], album: '一时', year: '2011' });
  colDb.close();

  const store = new LibraryGovernanceStore(govPath);
  t.after(() => store.close());

  // 3. 模拟多区 Apple Music (HK) 检索与缩略图 data: URL 化（绝不走已失效的 country=cn）
  const seenFetchUrls: string[] = [];
  const fakePng = makeMinimalPngBuffer(300, 300);
  const fakeFetch: typeof fetch = (async (urlInput: string | URL | Request) => {
    const u = String(urlInput);
    seenFetchUrls.push(u);
    assert.ok(!u.includes('country=cn'), `不得再请求失效的 country=cn 接口: ${u}`);
    if (u.includes('itunes.apple.com/search') && u.includes('country=hk')) {
      return new Response(JSON.stringify({
        results: [{
          collectionId: 74947622,
          collectionName: '鐵幕誘惑',
          artistName: '郭富城',
          artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
        }],
      }), { status: 200 });
    }
    if (u.includes('itunes.apple.com/lookup') && u.includes('country=hk')) {
      return new Response(JSON.stringify({
        results: [
          { wrapperType: 'collection', collectionId: 74947622, collectionName: '鐵幕誘惑', artistName: '郭富城', releaseDate: '1994-01-01T00:00:00Z', artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg' },
          { wrapperType: 'track', trackNumber: 1, discNumber: 1, trackName: '鐵幕誘惑', artistName: '郭富城', trackTimeMillis: 245000 },
          { wrapperType: 'track', trackNumber: 2, discNumber: 1, trackName: '痛哭', artistName: '郭富城', trackTimeMillis: 260000 },
        ],
      }), { status: 200 });
    }
    if (u.includes('mzstatic.com')) {
      return new Response(new Uint8Array(fakePng), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [], data: [] }), { status: 200 });
  }) as typeof fetch;

  const service = new LibraryGovernanceService({ collectionDbPath: colPath, store, fetchImpl: fakeFetch });
  const h1 = service.getHealthReport(true);
  assert.equal(h1.standaloneWholeDiscCount, 0, '磁盘已有分轨的整轨目录不应滞留纯整轨桶');
  assert.equal(h1.wholeDiscWithSplitsTotal, 1, '磁盘已有分轨的整轨应自动归入已有分轨整轨母带桶');
  assert.equal(h1.uncuedWholeDiscCount, 0, '带 01 曲号前缀的 15 分钟大体积单曲不应误入无 CUE 整轨');

  // 扫头跑完后损坏文件头应写哨兵 -1，durationMissingCount 归 0
  service.startDurationScan();
  await new Promise(r => setTimeout(r, 150));
  const h2 = service.getHealthReport(true);
  assert.equal(h2.durationMissingCount, 0, '扫完后损坏文件头已打哨兵，durationMissingCount 必须归 0 不再提示继续扫描');
  const reader = createReadOnlyLocalCatalogReader(colPath, store);
  const brokenTrack = reader.listAllPlayableTracks!().find(tr => tr.trackId === 't-corrupt');
  assert.equal(brokenTrack?.durationMs, undefined, '哨兵值 -1 绝不得泄漏到可播曲目的 durationMs');

  // 清洗带年份/括号/WAV 噪音的查询并命中 HK Apple Music + 缩略图转 data: URL
  const covers = await service.searchAlbumCovers({
    query: '郭富城 1994-铁幕诱惑[华纳香港版][WAV]',
    artist: '郭富城',
    album: '1994-铁幕诱惑[华纳香港版][WAV]',
  });
  assert.ok(covers.length >= 1, '应命中 Apple Music HK 封面');
  assert.ok(covers[0]!.previewUrl.startsWith('data:image/png;base64,'), '封面预览缩略图应内联为 CSP 安全的 data: URL');

  const albums = await service.searchOnlineAlbums({ query: '郭富城 1994-铁幕诱惑[华纳香港版][WAV]' });
  assert.equal(albums.length, 1);
  assert.equal(albums[0]!.trackCount, 2);
  assert.ok(albums[0]!.artworkUrl?.startsWith('data:image/png;base64,'));
  assert.ok(seenFetchUrls.some(u => u.includes('country=hk') && decodeURIComponent(u).includes('郭富城 铁幕诱惑')));
});

test('v5.7.0 全链路治理闭环：全栈投影/手机64KB解锁/Track01桶/真实被拒码/本地封面提取与批处理/纯静音虚拟CUE/多版本首选锁定/LRCLIB歌词/双机NAS快照同步', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-v570-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, '华语');
  const genDir = path.join(musicRoot, '邓紫棋/2009-18[WAV]');
  const ed1Dir = path.join(musicRoot, '林忆莲/0[香港限量黑胶][WAV]');
  const ed2Dir = path.join(musicRoot, '林忆莲/0[FLAC]');
  const silentDiscDir = path.join(musicRoot, '胡德夫/无涯');
  const coverDir = path.join(musicRoot, '陈百强/偏偏喜欢你');
  fs.mkdirSync(genDir, { recursive: true });
  fs.mkdirSync(ed1Dir, { recursive: true });
  fs.mkdirSync(ed2Dir, { recursive: true });
  fs.mkdirSync(silentDiscDir, { recursive: true });
  fs.mkdirSync(path.join(coverDir, 'Scans'), { recursive: true });

  // 构造文件：无名音轨、2 个独立版本专辑、含子目录 Scans/front.png 的封面目录、带静音谷底的 10 秒整轨 WAV
  fs.writeFileSync(path.join(genDir, 'Track 01.wav'), makeMinimalWavBuffer(3, 8000, 1, 16));
  fs.writeFileSync(path.join(genDir, 'Track 02.wav'), makeMinimalWavBuffer(3, 8000, 1, 16));
  fs.writeFileSync(path.join(ed1Dir, '01 纤维.wav'), makeMinimalWavBuffer(4, 8000, 1, 16));
  fs.writeFileSync(path.join(ed2Dir, '01 纤维.flac'), makeMinimalFlacHeaderBuffer(44100, 2, 16, 240));
  fs.writeFileSync(path.join(coverDir, '01 偏偏喜欢你.wav'), makeMinimalWavBuffer(4, 8000, 1, 16));
  fs.writeFileSync(path.join(coverDir, 'Scans', 'front.png'), makeMinimalPngBuffer(800, 800));

  // 构造 9 秒 16-bit PCM WAV：[0-3s 响声] [3-4s 静音] [4-9s 响声] 用于离线纯静音谷底切分
  const sr = 8000;
  const totalSec = 9;
  const pcmData = Buffer.alloc(sr * totalSec * 2);
  for (let i = 0; i < sr * totalSec; i += 1) {
    const sec = i / sr;
    const isSilent = sec >= 3.0 && sec <= 4.0;
    const sample = isSilent ? 0 : Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 18000);
    pcmData.writeInt16LE(sample, i * 2);
  }
  const wavHdr = Buffer.alloc(44);
  wavHdr.write('RIFF', 0, 'ascii');
  wavHdr.writeUInt32LE(36 + pcmData.length, 4);
  wavHdr.write('WAVE', 8, 'ascii');
  wavHdr.write('fmt ', 12, 'ascii');
  wavHdr.writeUInt32LE(16, 16);
  wavHdr.writeUInt16LE(1, 20);
  wavHdr.writeUInt16LE(1, 22);
  wavHdr.writeUInt32LE(sr, 24);
  wavHdr.writeUInt32LE(sr * 2, 28);
  wavHdr.writeUInt16LE(2, 32);
  wavHdr.writeUInt16LE(16, 34);
  wavHdr.write('data', 36, 'ascii');
  wavHdr.writeUInt32LE(pcmData.length, 40);
  fs.writeFileSync(path.join(silentDiscDir, 'CDImage.wav'), Buffer.concat([wavHdr, pcmData]));

  const buildCollectionDb = (dbFile: string, idPrefix: string) => {
    const db = new DatabaseSync(dbFile);
    db.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(`${idPrefix}sr1`, JSON.stringify({ path: musicRoot, label: '华语' }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(`${idPrefix}r1`, `${idPrefix}sr1`, JSON.stringify({ label: '华语' }));
    const add = (id: string, aid: string, rel: string, fields: Record<string, unknown>) => {
      db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(`${idPrefix}${aid}`, `${idPrefix}r1`, `${idPrefix}sr1`, rel, '{}');
      db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(`${idPrefix}${id}`, `${idPrefix}${aid}`, '{}');
      db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`${idPrefix}o-${id}`, `${idPrefix}${id}`, JSON.stringify({ fields }));
    };
    add('t-gen1', 'a-gen1', '邓紫棋/2009-18[WAV]/Track 01.wav', { title: 'Track 01', artists: ['G.E.M.'], album: '18' });
    add('t-gen2', 'a-gen2', '邓紫棋/2009-18[WAV]/Track 02.wav', { title: 'Track 02', artists: ['G.E.M.'], album: '18' });
    add('t-ed1', 'a-ed1', '林忆莲/0[香港限量黑胶][WAV]/01 纤维.wav', { title: '纤维', artists: ['林忆莲'], album: '0', year: '2018' });
    add('t-ed2', 'a-ed2', '林忆莲/0[FLAC]/01 纤维.flac', { title: '纤维', artists: ['林忆莲'], album: '0', year: '2018' });
    add('t-silent', 'a-silent', '胡德夫/无涯/CDImage.wav', { title: 'CDImage', artists: ['胡德夫'], album: '无涯' });
    add('t-cov', 'a-cov', '陈百强/偏偏喜欢你/01 偏偏喜欢你.wav', { title: '偏偏喜欢你', artists: ['陈百强'], album: '偏偏喜欢你', durationMs: 211000 });

    db.prepare('INSERT INTO local_scan_file_state VALUES (?, ?, ?)').run(
      `${idPrefix}r1`,
      '损坏/bad.flac',
      JSON.stringify({ outcome: 'rejected', failureCode: 'PARSE_FAILED' }),
    );
    db.prepare('INSERT INTO local_scan_file_state VALUES (?, ?, ?)').run(
      `${idPrefix}r1`,
      '不支持/track.tak',
      JSON.stringify({ outcome: 'rejected', failureCode: 'UNSUPPORTED' }),
    );
    db.close();
  };

  const colA = path.join(tmp, 'col-a.sqlite');
  const artA = `${colA}.album-artwork-resources.sqlite`;
  const govA = path.join(tmp, 'gov-a.sqlite');
  buildCollectionDb(colA, 'm5-');

  // 创建缺图封面绑定数据库
  const artDb = new DatabaseSync(artA);
  artDb.exec(`
    CREATE TABLE local_album_artwork_resources (content_hash TEXT PRIMARY KEY, metadata TEXT NOT NULL);
    CREATE TABLE local_album_artwork_bindings (root_id TEXT NOT NULL, album_key TEXT NOT NULL, representative_track_id TEXT, content_hash TEXT, evidence TEXT NOT NULL);
  `);
  artDb.prepare('INSERT INTO local_album_artwork_bindings VALUES (?, ?, ?, ?, ?)').run(
    'm5-r1',
    'directory-cov',
    'm5-t-cov',
    null,
    '{}',
  );
  artDb.close();

  const fakeFetch: typeof fetch = (async (urlInput: string | URL | Request) => {
    const u = String(urlInput);
    if (u.includes('lrclib.net/api/search')) {
      return new Response(JSON.stringify([
        {
          id: 9001,
          trackName: '偏偏喜欢你',
          artistName: '陈百强',
          albumName: '偏偏喜欢你',
          duration: 211,
          syncedLyrics: '[00:01.00]愁绪挥不去苦闷散不去\n[00:05.00]为何我心一片空虚\n',
        },
      ]), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [], data: [] }), { status: 200 });
  }) as typeof fetch;

  const storeA = new LibraryGovernanceStore(govA);
  t.after(() => storeA.close());
  const svcA = new LibraryGovernanceService({
    collectionDbPath: colA,
    store: storeA,
    fetchImpl: fakeFetch,
    isSourceWriteEnabled: () => true,
  });

  // 1. 体检：验证 Track 01 桶、真实 failureCode、多版本分组、缺词统计
  const health = svcA.getHealthReport(true);
  assert.equal(health.genericTrackDirsCount, 1, '应识别出 1 个无名音轨目录');
  assert.equal(health.genericTrackCount, 2, '应识别出 2 首 Track 01/02 无名音轨');
  assert.equal(health.rejectedByReason.PARSE_FAILED, 1, '被拒文件应提取真实 failureCode=PARSE_FAILED');
  assert.equal(health.rejectedByReason.UNSUPPORTED, 1, '被拒文件应提取真实 failureCode=UNSUPPORTED');
  assert.equal(health.multiEditionGroupsCount, 1, '应自动聚合林忆莲《0》的 2 个独立版本为 1 组多版本');
  assert.equal(health.multiEditionAlbumsCount, 2);

  // 2. 安全路径解析（供 Finder）与越界拦截
  const resolved = svcA.resolvePath({ rootId: 'm5-r1', relativePath: '陈百强/偏偏喜欢你/01 偏偏喜欢你.wav' });
  assert.equal(resolved.exists, true);
  assert.throws(() => svcA.resolvePath({ rootId: 'm5-r1', relativePath: '../../etc/passwd' }));

  // 3. 单条手工编辑标签 + 一键撤回
  const editReceipt = svcA.updateTrackMetadata({
    trackId: 'm5-t-gen1',
    title: 'All About U',
    artist: 'G.E.M.',
    album: '18',
    year: 2009,
    editionLabel: '蜂鸟首版 · WAV',
  });
  assert.equal(editReceipt.affectedCount, 1);
  assert.equal(storeA.getAllOverlays().get('m5-t-gen1')?.title, 'All About U');
  assert.equal(storeA.getAllOverlays().get('m5-t-gen1')?.canonicalArtist, '邓紫棋', '手工保存 G.E.M. 应自动关联规范艺人名 邓紫棋');
  svcA.undoBatch(editReceipt.batchId);
  assert.equal(storeA.getAllOverlays().get('m5-t-gen1'), undefined, '单条手工编辑应支持一键撤回');

  // 4. 全栈投影器（含只读 WAL 模式、别名双向检索、iPhone 64KB 时长解锁）
  svcA.applyFix({ kind: 'normalize-artists' });
  svcA.applyFix({ kind: 'extract-editions' });
  storeA.upsertDurations([{ assetId: 'm5-a-ed1', relative: '林忆莲/0[香港限量黑胶][WAV]/01 纤维.wav', durationMs: 245000, scannedAt: Date.now() }]);
  const roProjector = new GovernanceOverlayProjector(govA);
  const expanded = roProjector.expandAliasSearchTerms('王菲');
  assert.ok(expanded.includes('王靖雯'), `搜王菲应展开别名王靖雯: ${expanded.join(',')}`);
  const mobileProj = roProjector.projectMobileTrackFields({
    trackId: 'm5-t-ed1',
    assetId: 'm5-a-ed1',
    title: '纤维',
    artists: ['林忆莲'],
    editionLabel: '',
    durationMs: null,
  });
  assert.equal(mobileProj.durationMs, 245000, 'iPhone 手机端应由 64KB 缓存解锁 WAV 真实时长');
  assert.ok(mobileProj.editionLabel.includes('黑胶'), `iPhone 手机端应透出版本徽章: ${mobileProj.editionLabel}`);

  // 5. 本地 Scans/ 封面候选发现 + 批量自动补齐高置信封面（优先本机提取，不依赖网络）
  const localCands = await svcA.listLocalCoverCandidates({ rootId: 'm5-r1', relativeDir: '陈百强/偏偏喜欢你' });
  assert.equal(localCands.length, 1);
  assert.equal(localCands[0]!.source, 'local-folder');
  assert.ok(localCands[0]!.previewUrl.startsWith('data:image/png;base64,'));
  svcA.startArtworkBatch({ bucket: 'missing-artwork' });
  await new Promise(r => setTimeout(r, 150));
  const artJob = svcA.getArtworkBatchStatus();
  assert.equal(artJob.state, 'completed');
  assert.equal(artJob.localExtractedCount, 1, '批量补图应优先无损提取 Scans/front.png 写入 cover.png');
  assert.equal(fs.existsSync(path.join(coverDir, 'cover.png')), true);

  // 6. 离线纯静音谷底虚拟 CUE（无需联网曲目表即可切分）
  const silentPlan = await svcA.buildSilenceOnlyVirtualCue({ trackId: 'm5-t-silent' });
  assert.equal(silentPlan.tracks.length, 2, `9 秒含 1 段静音的 WAV 应检测出 2 段切点，实测: ${silentPlan.tracks.length}`);
  assert.ok(silentPlan.tracks[1]!.startMs >= 2900 && silentPlan.tracks[1]!.startMs <= 4100);

  // 7. 多版本发烧专辑：默认 WAV 黑胶优先，手动锁定 FLAC 首选版后权重 +1000 反超
  const groupsBefore = svcA.listMultiEditionGroups({});
  assert.equal(groupsBefore.total, 1);
  assert.equal(groupsBefore.items[0]!.editions[0]!.primaryFormat, 'WAV');
  const flacEd = groupsBefore.items[0]!.editions.find(e => e.primaryFormat === 'FLAC')!;
  svcA.setPrimaryEdition({
    groupKey: groupsBefore.items[0]!.groupKey,
    rootId: flacEd.rootId,
    relativeDir: flacEd.relativeDir,
  });
  const groupsAfter = svcA.listMultiEditionGroups({});
  assert.equal(groupsAfter.items[0]!.editions[0]!.primaryFormat, 'FLAC', '锁定 FLAC 为首选版后应置顶');
  assert.equal(groupsAfter.items[0]!.editions[0]!.isPinnedPrimary, true);
  const readerA = createReadOnlyLocalCatalogReader(colA, storeA);
  const pinnedTrack = readerA.listAllPlayableTracks!().find(tr => tr.trackId === 'm5-t-ed2')!;
  const wavTrack = readerA.listAllPlayableTracks!().find(tr => tr.trackId === 'm5-t-ed1')!;
  assert.equal(pinnedTrack.isPinnedPrimary, true);
  assert.ok(audiophileEditionPriority(pinnedTrack) > audiophileEditionPriority(wavTrack), '锁定首选版在推荐排序权重应高于未锁定 WAV');

  // 8. 同步歌词（LRCLIB 检索 + 写入 .lrc + 绝不覆盖已有）
  const lrcCands = await svcA.searchTrackLyrics({ trackId: 'm5-t-cov' });
  assert.equal(lrcCands.length, 1);
  assert.equal(lrcCands[0]!.synced, true);
  const lrcRes = await svcA.applyTrackLyrics({ trackId: 'm5-t-cov', lrcText: lrcCands[0]!.lrcText });
  assert.equal(lrcRes.written, true);
  assert.equal(fs.existsSync(path.join(coverDir, '01 偏偏喜欢你.lrc')), true);
  await assert.rejects(() => svcA.applyTrackLyrics({ trackId: 'm5-t-cov', lrcText: 'overwrite' }), /已存在同名歌词/);

  // 9. 双机共享盘治理快照同步（M5 Ultra 导出 -> M2 Max 完全不同的 SQLite ID 按相对路径精准重映射导入）
  const expRes = await svcA.exportSnapshot({});
  assert.equal(fs.existsSync(expRes.filePath), true);
  assert.ok(expRes.overlaysCount >= 2);
  assert.equal(expRes.primaryEditionsCount, 1);

  const colB = path.join(tmp, 'col-b.sqlite');
  const govB = path.join(tmp, 'gov-b.sqlite');
  buildCollectionDb(colB, 'm2-');
  const storeB = new LibraryGovernanceStore(govB);
  t.after(() => storeB.close());
  const svcB = new LibraryGovernanceService({ collectionDbPath: colB, store: storeB, fetchImpl: fakeFetch });
  const impRes = await svcB.importSnapshot({});
  assert.equal(impRes.matchedTracksCount, expRes.overlaysCount, '另一台 Mac 应按相对路径 100% 命中全部治理叠加层');
  assert.equal(storeB.getAllOverlays().get('m2-t-gen1')?.canonicalArtist, '邓紫棋');
  assert.equal(storeB.getAllDurations().get('m2-a-ed1')?.durationMs, 245000);
  assert.equal(storeB.getAllPrimaryEditions().size, 1);
});

test('Audit #06: controlled source writes fail closed by default, keep pure-DB cover path, and backup/journal/restore when enabled', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-audit-06-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, 'music');
  const albumDir = path.join(musicRoot, 'Artist', 'Album');
  fs.mkdirSync(albumDir, { recursive: true });
  const wavPath = path.join(albumDir, '01 Song.wav');
  fs.writeFileSync(wavPath, makeMinimalWavBuffer(2));

  const origLrcPath = path.join(albumDir, '01 Song.lrc');
  const origLrcContent = '[00:01.00]Original Verified Lyrics\n';
  fs.writeFileSync(origLrcPath, origLrcContent, 'utf8');

  const origCoverPath = path.join(albumDir, 'cover.png');
  const origCoverBuf = makeMinimalPngBuffer(300, 300);
  fs.writeFileSync(origCoverPath, origCoverBuf);
  const origCoverHash = createHash('sha256').update(origCoverBuf).digest('hex');

  const colDbPath = path.join(tmp, 'collection.v1.sqlite');
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');
  const col = new DatabaseSync(colDbPath);
  col.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_ledger (command_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, operation TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ id: 'sr-1', path: musicRoot, label: 'Main', authorized: true }));
  col.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-1', 'sr-1', JSON.stringify({ label: 'Main' }));
  col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a-1', 'r-1', 'sr-1', 'Artist/Album/01 Song.wav', '{}');
  col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-1', 'a-1', JSON.stringify({ segment: null }));
  col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('o-1', 't-1', JSON.stringify({ fields: { title: 'Song', artist: 'Artist', album: 'Album' } }));
  col.close();

  const govStore = new LibraryGovernanceStore(govDbPath);
  t.after(() => govStore.close());
  const upgradedPng = makeMinimalPngBuffer(1000, 1000);
  const fakeFetch: typeof fetch = (async () =>
    new Response(new Uint8Array(upgradedPng), { status: 200, headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch;

  const svc = new LibraryGovernanceService({ collectionDbPath: colDbPath, store: govStore, fetchImpl: fakeFetch });

  // 1. Default policy is FAIL-CLOSED (source writes disabled)
  assert.equal(svc.isSourceWriteEnabled(), false, '默认必须关闭源目录受控写入');
  await assert.rejects(
    () => svc.applyTrackLyrics({ trackId: 't-1', lrcText: '[00:01.00]Hijacked\n', overwriteExisting: true }),
    /受控源目录写入当前已关闭/,
    '关闭源写开关时即使勾选覆盖也必须拒绝改写源目录 .lrc',
  );
  assert.equal(fs.readFileSync(origLrcPath, 'utf8'), origLrcContent, '原有 .lrc 文件必须逐字节零改动');

  // 原图本身是候选时允许私有收录，冲突图片和随后到来的后台任务均不能覆盖。
  const auto={rootId:'r-1',relativeDir:'Artist/Album',privateOnly:true,overwriteExisting:false};
  const other=path.join(albumDir,'different.png');
  fs.writeFileSync(other,upgradedPng);
  await assert.rejects(()=>svc.applyLocalAlbumCover({...auto,localFilePath:other}),/已存在封面/);
  const imported=await svc.applyLocalAlbumCover({...auto,localFilePath:origCoverPath});
  assert.ok(!imported.filePath.startsWith(musicRoot));
  assert.deepEqual(fs.readFileSync(imported.filePath),origCoverBuf);
  await assert.rejects(()=>svc.applyLocalAlbumCover({...auto,localFilePath:origCoverPath}),/数据库叠加/);
  assert.deepEqual(fs.readFileSync(origCoverPath),origCoverBuf);

  // 2. Artwork with source writes disabled uses PURE-DB path (never mutates music folder!)
  const dbCover = await svc.applyAlbumCover({
    rootId: 'r-1',
    relativeDir: 'Artist/Album',
    imageUrl: 'https://example.test/hq.png',
    overwriteExisting: true,
  });
  assert.equal(dbCover.applied, true);
  assert.ok(!dbCover.filePath.startsWith(musicRoot), `纯数据库封面路径不应落盘到用户音乐目录: ${dbCover.filePath}`);
  assert.equal(createHash('sha256').update(fs.readFileSync(origCoverPath)).digest('hex'), origCoverHash, '源目录 cover.png 必须逐字节零改动');
  assert.equal(govStore.getAllArtworkOverrides().get('r-1\0Artist/Album')?.filePath, dbCover.filePath);

  // 3. Explicitly enable SOURCE_WRITES_V1 policy in collection.v1.sqlite
  const colW = new DatabaseSync(colDbPath);
  colW
    .prepare('INSERT INTO local_catalog_ledger VALUES (?, ?, ?, ?, ?, ?)')
    .run(
      'cmd-enable-1',
      'fp-1',
      SOURCE_WRITES_OPERATION,
      JSON.stringify({
        kind: 'receipt',
        command: 'localSourceWrites.setPolicy',
        policy: { enabled: true, revision: '1', draining: false },
      }),
      '{}',
      new Date().toISOString(),
    );
  colW.close();

  assert.equal(svc.isSourceWriteEnabled(), true, '开启 SOURCE_WRITES_V1 开关后应放行受控写入');

  // 4. Overwrite .lrc via controlled backup + recovery journal + read-back verification
  const newLrc = '[00:02.00]Updated Controlled Lyrics\n';
  const lrcRes = await svc.applyTrackLyrics({ trackId: 't-1', lrcText: newLrc, overwriteExisting: true });
  assert.equal(lrcRes.written, true);
  assert.equal(fs.readFileSync(origLrcPath, 'utf8'), newLrc);

  const journal = svc.listControlledSourceWriteJournal();
  const committedLrc = journal.find(e => e.kind === 'lyrics' && e.phase === 'committed');
  assert.ok(committedLrc, '必须记录 committed 恢复日志');
  assert.ok(committedLrc!.backupPath && fs.existsSync(committedLrc!.backupPath), '覆盖前必须已备份原 .lrc');

  // 5. Restore original .lrc from verified backup
  const restored = await svc.restoreControlledSourceWriteBackup(committedLrc!.id);
  assert.equal(restored.restored, true);
  assert.equal(fs.readFileSync(origLrcPath, 'utf8'), origLrcContent, '从恢复日志还原后原 .lrc 必须逐字节一致');
});

test('Audit #07: dual-Mac snapshot is strictly root-scoped and preserves distinct CUE segment loudness & overlays', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-audit-07-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const rootADir = path.join(tmp, 'rootA');
  const rootBDir = path.join(tmp, 'rootB');
  fs.mkdirSync(path.join(rootADir, 'SameArtist'), { recursive: true });
  fs.mkdirSync(path.join(rootADir, 'CueDisc'), { recursive: true });
  fs.mkdirSync(path.join(rootBDir, 'SameArtist'), { recursive: true });
  fs.writeFileSync(path.join(rootADir, 'SameArtist', '01 Track.wav'), makeMinimalWavBuffer(2));
  fs.writeFileSync(path.join(rootADir, 'CueDisc', 'CDImage.wav'), makeMinimalWavBuffer(4));
  fs.writeFileSync(path.join(rootBDir, 'SameArtist', '01 Track.wav'), makeMinimalWavBuffer(2));

  const buildDualRootDb = (dbPath: string, pfx: string) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(`${pfx}sr-a`, JSON.stringify({ id: `${pfx}sr-a`, path: rootADir, label: 'RootA', authorized: true }));
    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(`${pfx}sr-b`, JSON.stringify({ id: `${pfx}sr-b`, path: rootBDir, label: 'RootB', authorized: true }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(`${pfx}root-a`, `${pfx}sr-a`, JSON.stringify({ label: 'RootA' }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(`${pfx}root-b`, `${pfx}sr-b`, JSON.stringify({ label: 'RootB' }));

    // Identical relative path in BOTH rootA and rootB!
    db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(`${pfx}a-in-a`, `${pfx}root-a`, `${pfx}sr-a`, 'SameArtist/01 Track.wav', '{}');
    db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(`${pfx}t-in-a`, `${pfx}a-in-a`, JSON.stringify({ segment: null }));
    db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`${pfx}o-in-a`, `${pfx}t-in-a`, JSON.stringify({ fields: { title: 'Raw A', artist: 'ArtistA', album: 'AlbumA' } }));

    db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(`${pfx}a-in-b`, `${pfx}root-b`, `${pfx}sr-b`, 'SameArtist/01 Track.wav', '{}');
    db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(`${pfx}t-in-b`, `${pfx}a-in-b`, JSON.stringify({ segment: null }));
    db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`${pfx}o-in-b`, `${pfx}t-in-b`, JSON.stringify({ fields: { title: 'Raw B', artist: 'ArtistB', album: 'AlbumB' } }));

    // Whole-disc CUE with TWO segments in rootA
    db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(`${pfx}a-cue`, `${pfx}root-a`, `${pfx}sr-a`, 'CueDisc/CDImage.wav', '{}');
    db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(`${pfx}t-seg1`, `${pfx}a-cue`, JSON.stringify({ segment: { startMs: 0, endMs: 180000 } }));
    db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`${pfx}o-seg1`, `${pfx}t-seg1`, JSON.stringify({ fields: { title: 'Seg 1', artist: 'CueArt', album: 'CueAlb' } }));
    db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(`${pfx}t-seg2`, `${pfx}a-cue`, JSON.stringify({ segment: { startMs: 180000, endMs: 360000 } }));
    db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`${pfx}o-seg2`, `${pfx}t-seg2`, JSON.stringify({ fields: { title: 'Seg 2', artist: 'CueArt', album: 'CueAlb' } }));
    db.close();
  };

  const colA = path.join(tmp, 'macA-col.sqlite');
  const govA = path.join(tmp, 'macA-gov.sqlite');
  const loudADir = path.join(tmp, 'macA-loud');
  buildDualRootDb(colA, 'm5-');
  const storeA = new LibraryGovernanceStore(govA);
  const loudA = new AudioLoudnessStore(loudADir);
  t.after(() => { storeA.close(); loudA.close(); });

  // Apply distinct overlays to RootA, RootB, and both CUE segments
  storeA.applyOverlayBatch({
    action: 'manual-edit',
    title: 'distinct-roots-and-cue',
    patches: [
      { trackId: 'm5-t-in-a', title: 'Title From Root A', confidence: 1, ruleSource: 'test' },
      { trackId: 'm5-t-in-b', title: 'WRONG TITLE FROM ROOT B', confidence: 1, ruleSource: 'test' },
      { trackId: 'm5-t-seg1', title: 'Governed Seg 1', confidence: 1, ruleSource: 'test' },
      { trackId: 'm5-t-seg2', title: 'Governed Seg 2', confidence: 1, ruleSource: 'test' },
    ],
  });
  loudA.upsertTrack({
    trackKey: 'track:m5-t-seg1',
    albumKey: 'album:cuealb::cueart',
    relativePath: 'CueDisc/CDImage.wav@0-180000',
    fileSignature: 'sig-seg1',
    integratedLufs: -9.5,
    truePeakDbtp: -1.0,
    sampleRateHz: 44100,
    durationMs: 180000,
    analyzedAt: new Date().toISOString(),
  });
  loudA.upsertTrack({
    trackKey: 'track:m5-t-seg2',
    albumKey: 'album:cuealb::cueart',
    relativePath: 'CueDisc/CDImage.wav@180000-360000',
    fileSignature: 'sig-seg2',
    integratedLufs: -17.2,
    truePeakDbtp: -3.4,
    sampleRateHz: 44100,
    durationMs: 180000,
    analyzedAt: new Date().toISOString(),
  });

  const svcA = new LibraryGovernanceService({
    collectionDbPath: colA,
    store: storeA,
    exportAudioSyncData: () => ({ loudnessByRelative: loudA.exportByRelativePath(), portableState: {} }),
  });

  // Explicitly export ONLY RootA!
  const exp = await svcA.exportSnapshot({ rootId: 'm5-root-a' });
  assert.equal(exp.overlaysCount, 3, '仅应导出 RootA 的 3 条曲目（RootA 单曲 + 2 条 CUE 分轨），绝不含 RootB');

  // Import onto Mac B targeting RootA
  const colB = path.join(tmp, 'macB-col.sqlite');
  const govB = path.join(tmp, 'macB-gov.sqlite');
  const loudBDir = path.join(tmp, 'macB-loud');
  buildDualRootDb(colB, 'm2-');
  const storeB = new LibraryGovernanceStore(govB);
  const loudB = new AudioLoudnessStore(loudBDir);
  t.after(() => { storeB.close(); loudB.close(); });

  const svcB = new LibraryGovernanceService({
    collectionDbPath: colB,
    store: storeB,
    importAudioSyncData: (data, resolver) => {
      if (data.loudnessByRelative) {
        loudB.importByRelativePath(data.loudnessByRelative as Record<string, PortableLoudnessEntry>, resolver);
      }
    },
  });
  const imp = await svcB.importSnapshot({ rootId: 'm2-root-a' });
  assert.equal(imp.matchedTracksCount, 3);
  assert.equal(storeB.getAllOverlays().get('m2-t-in-a')?.title, 'Title From Root A', 'RootA 绝不能被 RootB 同名路径串味');
  assert.equal(storeB.getAllOverlays().get('m2-t-in-b'), undefined, '导入 RootA 时绝不能改动 RootB');
  assert.equal(storeB.getAllOverlays().get('m2-t-seg1')?.title, 'Governed Seg 1');
  assert.equal(storeB.getAllOverlays().get('m2-t-seg2')?.title, 'Governed Seg 2');

  // Verify BOTH CUE segments retain distinct loudness rows in Mac B!
  const bSeg1 = loudB.getTrack('track:m2-t-seg1');
  const bSeg2 = loudB.getTrack('track:m2-t-seg2');
  assert.ok(bSeg1 && bSeg2, '同一整轨的两条 CUE 响度记录导入后必须分别保留');
  assert.equal(bSeg1!.integratedLufs, -9.5);
  assert.equal(bSeg2!.integratedLufs, -17.2);
});

test('Audit #15 & #16: EBU R128 relative-gated album loudness and local fileSignature invalidation after master replacement', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-audit-15-16-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = new AudioLoudnessStore(tmp);
  t.after(() => store.close());

  // #15: Loud track (-6.1 LUFS) + Quiet track (-22.1 LUFS, 16 dB quieter)
  // Naive ungated average = -8.95 LUFS (-2.85 LU error); true EBU R128 relative-gated = -6.10 LUFS!
  store.upsertTrack({
    trackKey: 'track:t1',
    albumKey: 'album:dyn::artist',
    relativePath: 'Artist/Dyn/01.wav',
    fileSignature: 'v1-t1',
    integratedLufs: -6.1,
    truePeakDbtp: -0.8,
    sampleRateHz: 48000,
    durationMs: 180000,
    analyzedAt: new Date().toISOString(),
    blockHistogram: [[-61, 1800]],
  });
  store.upsertTrack({
    trackKey: 'track:t2',
    albumKey: 'album:dyn::artist',
    relativePath: 'Artist/Dyn/02.wav',
    fileSignature: 'v1-t2',
    integratedLufs: -22.1,
    truePeakDbtp: -16.8,
    sampleRateHz: 48000,
    durationMs: 180000,
    analyzedAt: new Date().toISOString(),
    blockHistogram: [[-221, 1800]],
  });
  const summaryHist = store.getAlbumSummary('album:dyn::artist');
  assert.ok(summaryHist);
  assert.ok(Math.abs(summaryHist!.integratedLufs - (-6.1)) < 0.05, `EBU R128 门限专辑响度应接近 -6.1 LUFS，实测 ${summaryHist!.integratedLufs}`);
  assert.equal(summaryHist!.truePeakDbtp, -0.8);

  // Also verify track-level 2-pass relative gating fallback when legacy rows lack blockHistogram
  store.upsertTrack({
    trackKey: 'track:leg1',
    albumKey: 'album:legacy::artist',
    relativePath: 'Artist/Legacy/01.wav',
    fileSignature: 'v1-l1',
    integratedLufs: -10.0,
    truePeakDbtp: -1.2,
    sampleRateHz: 44100,
    durationMs: 180000,
    analyzedAt: new Date().toISOString(),
  });
  store.upsertTrack({
    trackKey: 'track:leg2',
    albumKey: 'album:legacy::artist',
    relativePath: 'Artist/Legacy/02.wav',
    fileSignature: 'v1-l2',
    integratedLufs: -25.0,
    truePeakDbtp: -14.0,
    sampleRateHz: 44100,
    durationMs: 180000,
    analyzedAt: new Date().toISOString(),
  });
  const summaryLegacy = store.getAlbumSummary('album:legacy::artist');
  assert.ok(summaryLegacy);
  assert.equal(summaryLegacy!.integratedLufs, -10.0, '无直方图旧行同样应按 EBU R128 -10 LU 相对门限排除极安静曲目');

  // #16: Imported legacy `snapshot-synced` record binds local signature on first scan,
  // then re-analyzes when the file at the exact same relativePath is replaced with a louder/quieter master!
  store.importByRelativePath(
    {
      'Artist/Master/01.wav': {
        albumKey: 'album:master::artist',
        integratedLufs: -14.0,
        truePeakDbtp: -1.5,
        sampleRateHz: 44100,
        durationMs: 180000,
        analyzedAt: new Date().toISOString(),
      },
    },
    () => 'track:m-swap',
  );
  assert.equal(store.getTrack('track:m-swap')?.fileSignature, 'snapshot-synced');

  let analyzeCalls = 0;
  let currentFileSig = '100000:1700000000';
  let currentMeasuredLufs = -8.2;
  const fakeEngine = {
    isAvailable: () => true,
    analyzeLoudnessFile: async () => {
      analyzeCalls += 1;
      return {
        integratedLufs: currentMeasuredLufs,
        truePeakDbtp: -0.3,
        sampleRateHz: 44100,
        channels: 2,
        durationMs: 180000,
        blockHistogram: [[-82, 1800]] as Array<[number, number]>,
      };
    },
  } as unknown as AudioEngineProcess;

  const scanner = new LoudnessBackgroundScanner(
    store,
    fakeEngine,
    async () => [
      {
        trackKey: 'track:m-swap',
        albumKey: 'album:master::artist',
        relativePath: 'Artist/Master/01.wav',
        title: 'Master Swap Test',
        filePath: '/tmp/fake.wav',
        fileSignature: currentFileSig,
      },
    ],
  );

  // First local verification binds currentFileSig without needless re-scan
  await scanner.start();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(analyzeCalls, 0, '首次本地核实时不应无故重扫未变更曲目');
  assert.equal(store.getTrack('track:m-swap')?.fileSignature, currentFileSig, '首次本地核实必须将 snapshot-synced 绑定为本机文件签名');

  // Now replace the file at the exact same path with a new master (new size/mtime signature!)
  currentFileSig = '250000:1700099999';
  await scanner.start();
  await new Promise(r => setTimeout(r, 250));
  assert.equal(analyzeCalls, 1, '同路径换母带后文件签名变化必须触发重新分析，绝不能永久豁免');
  assert.equal(store.getTrack('track:m-swap')?.integratedLufs, -8.2);
  assert.equal(store.getTrack('track:m-swap')?.fileSignature, currentFileSig);
});

test('Audit D05 & D06: master replacement clears stale album histogram on write/import; restore guards external edits/deletes/duplicates/policy', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-d05-d06-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // ── D05: v1 (-30 LUFS, with 37-block histogram) replaced by v2 (-8 LUFS, NO histogram) ──
  const loudDir = path.join(tmp, 'loud-d05');
  let store = new AudioLoudnessStore(loudDir);
  const v1Hist: Array<[number, number]> = [[-300, 37]];
  store.upsertTrack({
    trackKey: 'track:d05-1',
    albumKey: 'album:d05::art',
    relativePath: 'D05/01.flac',
    fileSignature: 'sig-v1',
    integratedLufs: -30.0,
    truePeakDbtp: -10.0,
    sampleRateHz: 48000,
    durationMs: 15000,
    analyzedAt: '2026-12-09T00:00:00Z',
    blockHistogram: v1Hist,
  });
  assert.equal(store.getAlbumSummary('album:d05::art')?.integratedLufs, -30.0);

  // Same-signature metadata touch (identical sig & LUFS, no histogram) MUST preserve histogram!
  store.upsertTrack({
    trackKey: 'track:d05-1',
    albumKey: 'album:d05::art',
    relativePath: 'D05/01.flac',
    fileSignature: 'sig-v1',
    integratedLufs: -30.0,
    truePeakDbtp: -10.0,
    sampleRateHz: 48000,
    durationMs: 15000,
    analyzedAt: '2026-12-09T00:01:00Z',
  });
  assert.deepEqual(store.getTrack('track:d05-1')?.blockHistogram, v1Hist);

  // Direct upsert of new master v2 (-8 LUFS, no histogram) MUST clear stale v1 histogram!
  store.upsertTrack({
    trackKey: 'track:d05-1',
    albumKey: 'album:d05::art',
    relativePath: 'D05/01.flac',
    fileSignature: 'sig-v2',
    integratedLufs: -8.0,
    truePeakDbtp: -1.0,
    sampleRateHz: 48000,
    durationMs: 15000,
    analyzedAt: '2026-12-09T00:02:00Z',
  });
  assert.equal(store.getTrack('track:d05-1')?.blockHistogram, undefined, 'D05: 换版后旧直方图必须清零');
  assert.equal(store.getAlbumSummary('album:d05::art')?.integratedLufs, -8.0, 'D05: 专辑响度必须采用新母带 -8 LUFS');

  // Re-seed v1 with histogram, then test cross-Mac importByRelativePath of v2 (-8 LUFS, no histogram)
  store.upsertTrack({
    trackKey: 'track:d05-2',
    albumKey: 'album:d05imp::art',
    relativePath: 'D05Imp/01.flac',
    fileSignature: 'sig-imp-v1',
    integratedLufs: -30.0,
    truePeakDbtp: -10.0,
    sampleRateHz: 48000,
    durationMs: 15000,
    analyzedAt: '2026-12-09T00:00:00Z',
    blockHistogram: v1Hist,
  });
  store.importByRelativePath(
    {
      'D05Imp/01.flac': {
        albumKey: 'album:d05imp::art',
        fileSignature: 'sig-imp-v2',
        integratedLufs: -8.0,
        truePeakDbtp: -1.0,
        sampleRateHz: 48000,
        durationMs: 15000,
        analyzedAt: '2026-12-09T00:05:00Z',
      },
    },
    () => ({ trackKey: 'track:d05-2', albumKey: 'album:d05imp::art', fileSignature: 'sig-imp-v2' }),
  );
  // Close and reopen DB to verify durability
  store.close();
  store = new AudioLoudnessStore(loudDir);
  t.after(() => store.close());
  assert.equal(store.getTrack('track:d05-2')?.blockHistogram, undefined);
  assert.equal(store.getAlbumSummary('album:d05imp::art')?.integratedLufs, -8.0, 'D05: 跨库导入换版后关闭重开仍应返回 -8 LUFS');

  // ── D06: Governance restore conflict protection ──
  const musicRoot = path.join(tmp, 'music-d06');
  const albumDir = path.join(musicRoot, 'Artist/Album');
  fs.mkdirSync(albumDir, { recursive: true });
  const wavPath = path.join(albumDir, '01.wav');
  const lrcPath = path.join(albumDir, '01.lrc');
  fs.writeFileSync(wavPath, makeMinimalWavBuffer(1));
  fs.writeFileSync(lrcPath, '[00:00.00]Original User Lyrics\n', 'utf8');

  const colPath = path.join(tmp, 'col-d06.sqlite');
  const govPath = path.join(tmp, 'gov-d06.sqlite');
  const colDb = new DatabaseSync(colPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, operation TEXT NOT NULL, request TEXT NOT NULL);
  `);
  colDb.prepare(`INSERT INTO source_roots VALUES (?, ?)`).run('sr-1', JSON.stringify({ id: 'sr-1', path: musicRoot, label: 'RootD06', authorized: true }));
  colDb.prepare(`INSERT INTO local_catalog_roots VALUES (?, ?, ?)`).run('r-1', 'sr-1', JSON.stringify({ label: 'RootD06' }));
  colDb.prepare(`INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)`).run('a-1', 'r-1', 'sr-1', 'Artist/Album/01.wav', '{}');
  colDb.prepare(`INSERT INTO local_catalog_tracks VALUES (?, ?, ?)`).run('t-1', 'a-1', JSON.stringify({ segment: null }));
  colDb.prepare(`INSERT INTO local_catalog_observations VALUES (?, ?, ?)`).run('o-1', 't-1', JSON.stringify({ fields: { title: 'Song 1', artist: 'Artist', album: 'Album' } }));
  colDb.prepare(`INSERT INTO local_catalog_ledger (operation, request) VALUES (?, ?)`).run(
    SOURCE_WRITES_OPERATION,
    JSON.stringify({ kind: 'receipt', command: 'localSourceWrites.setPolicy', policy: { enabled: true } }),
  );
  colDb.close();

  const govStore = new LibraryGovernanceStore(govPath);
  t.after(() => govStore.close());
  const svc = new LibraryGovernanceService({ collectionDbPath: colPath, store: govStore });

  // Perform controlled overwrite of 01.lrc
  await svc.applyTrackLyrics({
    trackId: 't-1',
    lrcText: '[00:00.00]Mousa Written Lyrics\n',
    overwriteExisting: true,
  });
  const committed = svc.listControlledSourceWriteJournal().find((e) => e.phase === 'committed')!;
  assert.ok(committed);

  // 1. External edit AFTER Mousa's write -> restore MUST report conflict and preserve BOTH edited file & backup!
  fs.writeFileSync(lrcPath, '[00:00.00]User Later External Edit\n', 'utf8');
  const conflictRes = await svc.restoreControlledSourceWriteBackup(committed.id);
  assert.equal(conflictRes.restored, false, 'D06: 检测到后续外部编辑时必须拒绝恢复');
  assert.equal(conflictRes.conflict, true);
  assert.equal(conflictRes.reason, 'EXTERNAL_MODIFICATION');
  assert.equal(fs.readFileSync(lrcPath, 'utf8'), '[00:00.00]User Later External Edit\n', 'D06: 冲突时必须完整保留用户后续编辑');
  assert.equal(svc.listControlledSourceWriteJournal().filter((e) => e.phase === 'restored').length, 0, 'D06: 未执行恢复不得写入 restored 日志');

  // 2. External removal -> TARGET_MISSING conflict, no restored journal entry
  fs.rmSync(lrcPath);
  const missingRes = await svc.restoreControlledSourceWriteBackup(committed.id);
  assert.equal(missingRes.restored, false);
  assert.equal(missingRes.reason, 'TARGET_MISSING');
  assert.equal(svc.listControlledSourceWriteJournal().filter((e) => e.phase === 'restored').length, 0);

  // 3. Policy disabled -> throws error even when file matches afterSha256!
  fs.writeFileSync(lrcPath, '[00:00.00]Mousa Written Lyrics\n', 'utf8');
  const colDbOff = new DatabaseSync(colPath);
  colDbOff.prepare(`INSERT INTO local_catalog_ledger (operation, request) VALUES (?, ?)`).run(
    SOURCE_WRITES_OPERATION,
    JSON.stringify({ kind: 'receipt', command: 'localSourceWrites.setPolicy', policy: { enabled: false } }),
  );
  colDbOff.close();
  await assert.rejects(() => svc.restoreControlledSourceWriteBackup(committed.id), /已关闭/);

  // 4. Re-enable policy -> clean restore succeeds ONCE, then duplicate restore returns ALREADY_RESTORED!
  const colDbOn = new DatabaseSync(colPath);
  colDbOn.prepare(`INSERT INTO local_catalog_ledger (operation, request) VALUES (?, ?)`).run(
    SOURCE_WRITES_OPERATION,
    JSON.stringify({ kind: 'receipt', command: 'localSourceWrites.setPolicy', policy: { enabled: true } }),
  );
  colDbOn.close();
  const okRes = await svc.restoreControlledSourceWriteBackup(committed.id);
  assert.equal(okRes.restored, true);
  assert.equal(fs.readFileSync(lrcPath, 'utf8'), '[00:00.00]Original User Lyrics\n');
  const dupRes = await svc.restoreControlledSourceWriteBackup(committed.id);
  assert.equal(dupRes.restored, false);
  assert.equal(dupRes.reason, 'ALREADY_RESTORED');
});


test('自动补图逐一排除不同年份和其他混音，保留同版歧义，曲名单字也参与比对',async()=>{
  const store=new LibraryGovernanceStore(':memory:');
  let year=2004, third='归途 (Live)', missing=false;
  const service=new LibraryGovernanceService({store,collectionDbPath:':memory:',fetchImpl:async url=>{
    const second=String(url).endsWith('/2');
    if (second && missing) return new Response('',{status:503});
    return Response.json({id:second?2:1,title:'归来',artist:{name:'小雨'},
      release_date:String(second?year:2003)+'-01-01',nb_tracks:3,
      tracks:{data:[{title:'雪'},{title:'海岸'},{title:second?third:'归途 (Live)'}]}});
  }});
  try {
    const candidate=(n:number)=>({id:'deezer:'+n,source:'deezer' as const,sourceLabel:'Deezer',
      albumName:'归来',artistName:'小雨',imageUrl:'https://example.test/'+n,previewUrl:''});
    const q={localArtist:'小雨',localAlbum:'归来',localYear:2003,localTrackTitles:['雪','海岸','归途 (Live)'],
      strictRelease:true,canonicalizeArtist:(value:string)=>value,candidates:[candidate(1),candidate(2)]};
    const pick=()=>service['pickVerifiedOnlineCoverCandidate'](q);
    assert.equal((await pick())?.id,'deezer:1');
    year=2003;
    assert.equal(await pick(),null);
    third='归途 (国语版)';
    assert.equal((await pick())?.id,'deezer:1');
    missing=true;
    assert.equal(await pick(),null);
    q.localTrackTitles=['雪','海岸','归途'];
    missing=false;
    assert.equal(await pick(),null);
  } finally {await service.shutdown();store.close()}
});

test('复查回归 #1 & #4：单曲只改流派不清空版次，且手动换封面拦截混放发行目录', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-review-1-4-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, 'music');
  const twDir = path.join(musicRoot, '蔡琴', '机遇 [台湾首版]');
  const jpDir = path.join(musicRoot, '蔡琴', '机遇 [日本再版]');
  const mixedDir = path.join(musicRoot, '蔡琴', '混放目录');
  for (const d of [twDir, jpDir, mixedDir]) fs.mkdirSync(d, { recursive: true });

  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const govPath = path.join(tmp, 'governance.v1.sqlite');
  const colDb = new DatabaseSync(colPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
    CREATE TABLE local_cue_sources (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
    CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-1', 'sr-1', JSON.stringify({ label: '华语' }));
  const add = (id: string, rel: string, fields: Record<string, unknown>) => {
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(`a-${id}`, 'r-1', 'sr-1', rel, '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(id, `a-${id}`, '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`o-${id}`, id, JSON.stringify({ fields }));
  };
  add('t-tw', '蔡琴/机遇 [台湾首版]/01 机遇.flac', { title: '机遇', artist: '蔡琴', album: '机遇', year: '1999' });
  add('t-jp', '蔡琴/机遇 [日本再版]/01 机遇.flac', { title: '机遇', artist: '蔡琴', album: '机遇', year: '2005' });
  add('t-mix-1', '蔡琴/混放目录/01 机遇.flac', { title: '机遇', artist: '蔡琴', album: '机遇', year: '1999' });
  add('t-mix-2', '蔡琴/混放目录/02 机遇.flac', { title: '机遇', artist: '蔡琴', album: '机遇', year: '1999' });
  colDb.close();

  const store = new LibraryGovernanceStore(govPath);
  t.after(() => store.close());
  store.applyOverlayBatch({
    action: 'manual-edit',
    title: '预置版次',
    patches: [
      { trackId: 't-tw', editionLabel: '台湾首版', primaryGenre: 'pop', language: 'mandarin', confidence: 1, ruleSource: 'manual' },
      { trackId: 't-jp', editionLabel: '日本再版', primaryGenre: 'pop', language: 'mandarin', confidence: 1, ruleSource: 'manual' },
      { trackId: 't-mix-1', editionLabel: '台湾首版', confidence: 1, ruleSource: 'manual' },
      { trackId: 't-mix-2', editionLabel: '日本再版', confidence: 1, ruleSource: 'manual' },
    ],
  });

  let fetchCalls = 0;
  const svc = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    fetchImpl: async () => { fetchCalls++; return new Response('', { status: 500 }); },
  });
  t.after(() => svc.shutdown());

  // 1. listTracksByFacet 必须返回完整 editionLabel 与 role
  const listed = svc.listTracksByFacet({ query: '机遇', limit: 20 });
  const twItem = listed.items.find((x) => x.trackId === 't-tw');
  assert.equal(twItem?.editionLabel, '台湾首版');
  assert.equal(twItem?.role, 'playable_track');

  // 2. 只改流派（不传 editionLabel）绝不得清空台湾首版，且另一版次不受影响
  svc.updateTrackMetadata({ trackId: 't-tw', primaryGenre: 'jazz' });
  const afterGenreOnly = svc.listTracksByFacet({ query: '机遇', limit: 20 });
  assert.equal(afterGenreOnly.items.find((x) => x.trackId === 't-tw')?.editionLabel, '台湾首版');
  assert.equal(afterGenreOnly.items.find((x) => x.trackId === 't-tw')?.primaryGenre, 'jazz');
  assert.equal(afterGenreOnly.items.find((x) => x.trackId === 't-jp')?.editionLabel, '日本再版');

  // 3. 显式传 editionLabel: null 才允许清空版次
  svc.updateTrackMetadata({ trackId: 't-tw', editionLabel: null });
  const afterExplicitClear = svc.listTracksByFacet({ query: '机遇', limit: 20 });
  assert.equal(afterExplicitClear.items.find((x) => x.trackId === 't-tw')?.editionLabel, undefined);
  assert.equal(afterExplicitClear.items.find((x) => x.trackId === 't-jp')?.editionLabel, '日本再版');

  // 4. 混放目录（同目录含「台湾首版」与「日本再版」）手动换图（在线 URL & 本地图片）都必须直接拦截且 0 写入
  const png600 = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
    Buffer.from([0x00, 0x00, 0x02, 0x58, 0x00, 0x00, 0x02, 0x58, 0x08, 0x02, 0x00, 0x00, 0x00]),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
  ]);
  await assert.rejects(
    () => svc.applyAlbumCover({ rootId: 'r-1', relativeDir: '蔡琴/混放目录', imageUrl: 'https://example.test/cover.png' }),
    /混放了多个不同/,
  );
  assert.equal(fetchCalls, 0, '混放目录必须在发起网络下载前即拦截');
  await assert.rejects(
    () => svc.applyLocalAlbumCover({ rootId: 'r-1', relativeDir: '蔡琴/混放目录', bytesBase64: `data:image/png;base64,${png600.toString('base64')}` }),
    /混放了多个不同/,
  );
  assert.equal(store.getAllArtworkOverrides().size, 0, '混放目录拦截后不得写入任何封面覆盖记录');

  // 5. 单一发行目录换图仍正常生效
  const okCover = await svc.applyLocalAlbumCover({
    rootId: 'r-1',
    relativeDir: '蔡琴/机遇 [日本再版]',
    bytesBase64: `data:image/png;base64,${png600.toString('base64')}`,
  });
  assert.equal(okCover.applied, true);
  assert.equal(store.getAllArtworkOverrides().has('r-1\0蔡琴/机遇 [日本再版]'), true);
});

test('Mousa 7.3.6: 大曲库（>64 目录）getHealthReportAsync 零同步盘面 I/O，后台异步预热在播放期间让行并缓存生效', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-736-nonblock-gov-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(musicRoot, { recursive: true });

  // 构造 70 个目录（超过 SYNC_DISK_PROBE_DIR_LIMIT = 64），包含：
  // 1) 目录 0：含 rejected 多轨 .cue 的整轨 WAV（需异步探测 cueFileHasMultipleTracksAsync）
  // 2) 目录 1：已有正常 2 轨 CUE 的整轨目录，盘上另存 2 首已分轨（需异步探测 countDiskAudioFilesInDirAsync）
  // 3) 目录 2..69：每目录 1 首单文件音频（触发 singleFileSizeCache 异步 fsp.stat 预热）
  const cueDir = path.join(musicRoot, 'Artist0/Album0');
  fs.mkdirSync(cueDir, { recursive: true });
  fs.writeFileSync(path.join(cueDir, 'CDImage.wav'), Buffer.alloc(64));
  fs.writeFileSync(
    path.join(cueDir, 'CDImage.cue'),
    'FILE "CDImage.wav" WAVE\n  TRACK 01 AUDIO\n    INDEX 01 00:00:00\n  TRACK 02 AUDIO\n    INDEX 01 03:30:00\n',
    'latin1',
  );

  const splitDir = path.join(musicRoot, 'Artist1/Album1');
  fs.mkdirSync(splitDir, { recursive: true });
  fs.writeFileSync(path.join(splitDir, 'Master.flac'), Buffer.alloc(64));
  fs.writeFileSync(path.join(splitDir, '01 Track1.flac'), Buffer.alloc(32));
  fs.writeFileSync(path.join(splitDir, '02 Track2.flac'), Buffer.alloc(32));

  for (let i = 2; i < 70; i += 1) {
    const dir = path.join(musicRoot, `Artist${i}/Album${i}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `single_${i}.flac`), Buffer.alloc(128));
  }

  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const govPath = path.join(tmp, 'governance.v1.sqlite');
  const colDb = new DatabaseSync(colPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
    CREATE TABLE local_cue_sources (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
    CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-1', 'sr-1', JSON.stringify({ label: '华语' }));

  const addTrack = (id: string, assetId: string, rel: string, fields: Record<string, unknown>) => {
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(assetId, 'r-1', 'sr-1', rel, '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(id, assetId, '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`o-${id}`, id, JSON.stringify({ fields }));
  };

  addTrack('t-cue-0', 'a-cue-0', 'Artist0/Album0/CDImage.wav', { title: 'CDImage', artist: 'Artist0', album: 'Album0' });
  colDb.prepare('INSERT INTO local_cue_sources VALUES (?, ?, ?)').run(
    'r-1',
    'Artist0/Album0/CDImage.cue',
    JSON.stringify({ item: { outcome: 'rejected', failureCode: 'CUE_FAILED' } }),
  );

  addTrack('t-split-1', 'a-split-1', 'Artist1/Album1/Master.flac', { title: 'Master', artist: 'Artist1', album: 'Album1' });
  colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('snap-1', 1, 'a-split-1', JSON.stringify({ title: 'Track 1' }));
  colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('snap-1', 2, 'a-split-1', JSON.stringify({ title: 'Track 2' }));

  for (let i = 2; i < 70; i += 1) {
    addTrack(`t-single-${i}`, `a-single-${i}`, `Artist${i}/Album${i}/single_${i}.flac`, {
      title: `Single ${i}`,
      artist: `Artist${i}`,
      album: `Album${i}`,
    });
  }
  colDb.close();

  const store = new LibraryGovernanceStore(govPath);
  t.after(() => store.close());

  const svc = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
  });
  t.after(() => svc.shutdown());

  // 模拟正在播放中，确保后台盘面预热期间不会抢占播放
  let playing = true;
  (svc as unknown as { playbackBusy: () => boolean }).playbackBusy = () => playing;

  // 冷启动前零阻塞缓存读应返回 null
  assert.equal(svc.getCachedHealthReport(), null);

  // 监测 getHealthReportAsync 期间对音乐库子目录的所有同步 fs 调用
  let syncMusicDiskCalls = 0;
  const origOpenSync = fs.openSync;
  const origReaddirSync = fs.readdirSync;
  const origStatSync = fs.statSync;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]).startsWith(musicRoot + path.sep)) syncMusicDiskCalls += 1;
    return origOpenSync.apply(fs, args);
  });
  t.mock.method(fs, 'readdirSync', (...args: Parameters<typeof fs.readdirSync>) => {
    if (String(args[0]).startsWith(musicRoot + path.sep)) syncMusicDiskCalls += 1;
    return origReaddirSync.apply(fs, args);
  });
  t.mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
    if (String(args[0]).startsWith(musicRoot + path.sep)) syncMusicDiskCalls += 1;
    return origStatSync.apply(fs, args);
  });

  const firstReport = await svc.getHealthReportAsync(true);
  assert.equal(syncMusicDiskCalls, 0, '大曲库（>64 目录）获取健康快照期间严禁发生任何同步音乐库盘面读取');
  assert.equal(firstReport.totalTracks, 70);

  // 缓存命中应零阻塞返回
  const cached = svc.getCachedHealthReport();
  assert.ok(cached !== null);
  assert.equal(cached.totalTracks, 70);

  // 播放结束，放行后台异步预热
  playing = false;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const warmPromise = (svc as unknown as { snapshotDiskWarmPromise: Promise<void> | null }).snapshotDiskWarmPromise;
    if (!warmPromise) break;
    await new Promise((r) => setTimeout(r, 20));
  }

  // 预热完成后，再次调用 getHealthReportAsync 仍应为 0 同步盘面调用，且能准确识别 rejected 多轨 CUE 与盘上已分轨目录
  const secondReport = await svc.getHealthReportAsync(false);
  assert.equal(syncMusicDiskCalls, 0, '后台异步预热完毕后二次读取也严禁触发同步盘面读取');
  assert.equal(secondReport.rescuedCueCount, 1, 'Artist0/Album0 的 rejected 多轨 .cue 应被异步探测识别为可抢救整轨');
  assert.equal(secondReport.standaloneWholeDiscCount, 1, 'Artist0/Album0 应归入 standaloneWholeDiscCount');
  assert.equal(secondReport.wholeDiscWithSplitsTotal, 1, 'Artist1/Album1 盘上另有 2 首分轨应归入 wholeDiscWithSplitsTotal');
  assert.equal(
    (svc as unknown as { diskAudioCountCache: Map<string, number> }).diskAudioCountCache.get(splitDir),
    3,
    'Artist1/Album1 盘上 3 个音频文件应写入 diskAudioCountCache',
  );
});

test('Mousa 7.3.7: getHealthReportAsync 协同时间片让出事件循环（保障 Roon 10s 心跳）、单飞合并且播放期间 stale-while-revalidate 零重建', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-737-sliced-gov-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(musicRoot, { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const govPath = path.join(tmp, 'governance.v1.sqlite');

  const colDb = new DatabaseSync(colPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
    CREATE TABLE local_cue_sources (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
    CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-1', 'sr-1', JSON.stringify({ label: '华语' }));

  const insAsset = colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)');
  const insTrack = colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)');
  const insObs = colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)');
  colDb.exec('BEGIN');
  for (let i = 0; i < 2000; i += 1) {
    const dirIdx = Math.floor(i / 10);
    const rel = `Artist${dirIdx % 80}/Album${dirIdx}/Track_${i}.flac`;
    insAsset.run(`a-${i}`, 'r-1', 'sr-1', rel, '{}');
    insTrack.run(`t-${i}`, `a-${i}`, '{}');
    insObs.run(`o-${i}`, `t-${i}`, JSON.stringify({
      fields: { title: `歌曲 ${i}`, artist: `艺人 ${dirIdx % 80}`, album: `专辑 ${dirIdx}`, year: '2005' },
    }));
  }
  colDb.exec('COMMIT');
  colDb.close();

  const store = new LibraryGovernanceStore(govPath);
  t.after(() => store.close());
  const svc = new LibraryGovernanceService({ collectionDbPath: colPath, store });
  t.after(() => svc.shutdown());

  // 1. 监测时间片让行：2000 轨重建期间 5ms 定时器应持续收到事件循环调度，不得出现长阻塞
  let ticks = 0;
  let maxLagMs = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 5;
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
    ticks += 1;
  }, 5);

  try {
    // 同时触发并发冷构建，验证单飞合并与零阻塞让行
    const [r1, r2] = await Promise.all([
      svc.getHealthReportAsync(false),
      svc.getHealthReportAsync(false),
    ]);
    assert.equal(r1.totalTracks, 2000);
    assert.equal(r2.totalTracks, 2000);
    assert.equal(r1.generatedAt, r2.generatedAt, '并发冷构建应通过单飞合并共享同一份快照');
    assert.ok(ticks >= 2, `2000 轨快照构建期间应让出事件循环多次（实测 ticks=${ticks}）`);
    assert.ok(maxLagMs < 200, `事件循环单次最大阻塞不得过大（实测 maxLag=${maxLagMs.toFixed(1)}ms）`);
  } finally {
    clearInterval(timer);
  }

  // 2. 模拟快照已过期但正在播放（playbackBusy=true）：非强刷应立即命中 stale 缓存且不重建
  const internal = svc as unknown as {
    cachedSnapshot: { computedAt: number } | null;
    playbackBusy: () => boolean;
  };
  assert.ok(internal.cachedSnapshot !== null);
  internal.cachedSnapshot.computedAt = 1;
  internal.playbackBusy = () => true;

  const staleHit = await svc.getHealthReportAsync(false);
  assert.equal(staleHit.totalTracks, 2000);
  assert.equal(internal.cachedSnapshot.computedAt, 1, '播放期间即使快照超过 TTL，非强刷也应直接返回 stale 缓存而不触发冷重建');
});

test('listTracksByFacet matches semanticTag across migrated machines via semanticRelativePaths when UUIDs differ', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-semrel-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const govPath = path.join(tmp, 'library-governance.v1.sqlite');

  const colDb = new DatabaseSync(colPath);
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
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ path: tmp, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-1', 'sr-1', JSON.stringify({ label: '华语' }));
  const add = (id: string, aid: string, rel: string, title: string, artist: string) => {
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(aid, 'r-1', 'sr-1', rel, '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(id, aid, '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`o-${id}`, id, JSON.stringify({
      fields: { title, artist, album: '精选', genre: 'Pop' },
    }));
  };
  add('m2-track-1', 'a-1', '张国荣/2001-FOREVER/01-心跳呼吸正常.flac', '心跳呼吸正常', '张国荣');
  add('m2-track-2', 'a-2', '王菲/1994-天空/01-天空.flac', '天空', '王菲');
  colDb.close();

  const store = new LibraryGovernanceStore(govPath);
  t.after(() => store.close());
  const svc = new LibraryGovernanceService({ collectionDbPath: colPath, store });
  t.after(() => svc.shutdown());
  svc.batchSetGenreLanguage({ trackIds: ['m2-track-1', 'm2-track-2'], language: 'zh-yue', primaryGenre: 'pop' });

  // 模拟从另一台 Mac 迁移的声学索引：UUID 完全不同，仅 relativePath 相同
  const page = svc.listTracksByFacet({
    language: 'zh-yue',
    primaryGenre: 'pop',
    semanticTag: 'late_night',
    semanticTrackIds: new Set(['m5-old-uuid-1']),
    semanticRelativePaths: new Set(['张国荣/2001-FOREVER/01-心跳呼吸正常.flac']),
  });
  assert.equal(page.total, 1);
  assert.equal(page.items[0]?.trackId, 'm2-track-1');

  // 直连同机 UUID 仍可精确命中
  const direct = svc.listTracksByFacet({
    language: 'zh-yue',
    primaryGenre: 'pop',
    semanticTag: 'female_vocal',
    semanticTrackIds: new Set(['m2-track-2']),
    semanticRelativePaths: new Set(),
  });
  assert.equal(direct.total, 1);
  assert.equal(direct.items[0]?.trackId, 'm2-track-2');
});
