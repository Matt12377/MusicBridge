import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  applyAlbumMajorityConsistency,
  classifyTrackDualAxis,
  countSiblingDsfTracks,
  GovernanceOverlayProjector,
  inferEditionAndClassification,
  LibraryGovernanceStore,
  probeSacdIsoFile,
} from '../src/governance/index.js';
import { isSafeAutoFrontCoverCandidate } from '../src/governance/local-cover-extractor.js';
import { MultiSourceLyricsResolver } from '../src/governance/multi-source-lyrics.js';
import { LibraryGovernanceService } from '../src/governance/service.js';
import { isLocalSourceLyricsSnapshot } from '../src/collection/local-source-ticket-types.js';
import { BackgroundEngineManager, ensureLanModelPackZip } from '../src/background-engines/manager.js';
import { FileAudioIndexPort } from '../src/recommendations/audio-index.js';
import {
  buildSmartPlaylistDraft,
  foldTraditionalChinese,
  parseSmartPlaylistIntent,
  type SmartCatalogTrackCandidate,
} from '../src/smart-playlist/engine.js';
import {
  DATASET_WORKBENCH_BOUNDS,
  datasetWorkbenchRequestMs,
  type DatasetOwnerProjectionHandler,
} from '../src/collection/dataset-owner-protocol.js';
import { buildHostWorkerPresets, GENRE_TAXONOMY, isLocalCatalogText } from '@music-bridge/contracts';
import { AudioLoudnessStore, LoudnessBackgroundScanner } from '../src/audio-engine/loudness-store.js';
import type { AudioEngineProcess } from '../src/audio-engine/engine-process.js';
import { inferMissingTrackMetadata } from '../src/governance/path-metadata-parser.js';
import { sanitizeCatalogTagText, sanitizeTrackFileName } from '../src/governance/cue-splitter.js';
import { EventEmitter } from 'node:events';
import { MessageChannel, type Worker } from 'node:worker_threads';
import { createLocalAlbumArtworkQueue } from '../src/collection/local-album-browser/artwork-background-queue.js';
import { createLocalAlbumArtworkBackground } from '../src/collection/local-album-browser/artwork-background.js';
import { createDatasetOwnerClient } from '../src/collection/dataset-owner-client.js';
import { attachDatasetOwnerWorkerPort } from '../src/collection/dataset-owner-worker.js';
import { createScanReadAdmission } from '../src/library/scan-read-admission.js';
import { RecommendationsStore } from '../src/recommendations/store.js';
import { MousaDaily35Service } from '../src/recommendations/service.js';

function float32ToFloat16Bits(val: number): number {
  const f32 = new Float32Array([val]);
  const u32 = new Uint32Array(f32.buffer)[0]!;
  const sign = (u32 >> 16) & 0x8000;
  let exp = ((u32 >> 23) & 0xff) - 127 + 15;
  const frac = (u32 >> 13) & 0x03ff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | frac;
}

function buildSyntheticSacdIso(filePath: string): void {
  const sectorSize = 2048;
  const totalSectors = 546;
  const buf = Buffer.alloc(totalSectors * sectorSize, 0);
  // Sector 510: SACDMTOC
  const mtoc = 510 * sectorSize;
  buf.write('SACDMTOC', mtoc, 'ascii');
  buf.write('SACD-71001      ', mtoc + 24, 'ascii'); // catalogNumber [24..40)
  buf.writeUInt32BE(544, mtoc + 64); // 2-channel area start sector
  buf.writeUInt16BE(2004, mtoc + 120); // releaseYear
  // Sector 511: Master Text
  const mtext = 511 * sectorSize;
  buf.write('SACDText', mtext, 'ascii');
  buf.writeUInt16BE(0x0040, mtext + 16); // album title offset
  buf.writeUInt16BE(0x0080, mtext + 18); // album artist offset
  buf.write('Test SACD Album\0', mtext + 0x0040, 'utf8');
  buf.write('Kenny Bee\0', mtext + 0x0080, 'utf8');
  // Sector 544: TWOCHTOC
  const twoCh = 544 * sectorSize;
  buf.write('TWOCHTOC', twoCh, 'ascii');
  buf[twoCh + 69] = 11; // 11 stereo tracks
  fs.writeFileSync(filePath, buf);
}

test('SACD ISO scanner distinguishes Scarlet Book SACD masters from data ISOs and links sibling DSFs', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa71-sacd-'));
  try {
    const albumDir = path.join(tmp, 'KennyBee_SACD');
    await mkdir(albumDir, { recursive: true });
    const sacdIso = path.join(albumDir, 'Kenny Bee.iso');
    buildSyntheticSacdIso(sacdIso);
    await writeFile(path.join(albumDir, '01 - Track One.dsf'), Buffer.from('DSD '));
    await writeFile(path.join(albumDir, '02 - Track Two.dsf'), Buffer.from('DSD '));

    const dataIso = path.join(tmp, 'CD_EXTRA.iso');
    await writeFile(dataIso, Buffer.alloc(2048 * 520, 0x20));

    const sacdProbe = await probeSacdIsoFile(sacdIso);
    assert.equal(sacdProbe.isSacd, true);
    assert.equal(sacdProbe.catalogNumber, 'SACD-71001');
    assert.equal(sacdProbe.releaseYear, 2004);
    assert.equal(sacdProbe.stereoTrackCount, 11);
    assert.equal(countSiblingDsfTracks(sacdIso), 2);
    // Master .iso MUST remain untouched
    assert.equal(fs.existsSync(sacdIso), true);

    const dataProbe = await probeSacdIsoFile(dataIso);
    assert.equal(dataProbe.isSacd, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Dual-axis 4-layer genre classifier fuses embedded tags, path priors, and album majority consistency', () => {
  const embedded = classifyTrackDualAxis({
    trackId: 't-dk',
    embeddedGenres: ['(8)', 'Vocal Jazz'],
    relativePath: '欧美/Diana Krall/Live in Paris/01.flac',
    artist: 'Diana Krall',
    album: 'Live in Paris',
    title: 'The Look of Love',
  });
  assert.ok(embedded);
  assert.equal(embedded.primaryGenre, 'jazz');
  assert.equal(embedded.language, 'en');
  assert.equal(embedded.source, 'embedded_tag');

  const canto = classifyTrackDualAxis({
    trackId: 't-leslie',
    embeddedGenres: ['粤语流行'],
    relativePath: '港台/张国荣/风继续吹/01.flac',
    artist: '张国荣',
    album: '风继续吹',
    title: '风继续吹',
  });
  assert.ok(canto);
  assert.equal(canto.primaryGenre, 'pop');
  assert.equal(canto.language, 'zh-yue');

  const classicalPath = classifyTrackDualAxis({
    trackId: 't-beet',
    relativePath: '古典/DG/Beethoven Symphony No.9/01.flac',
    artist: 'Herbert von Karajan',
    album: 'Beethoven: Symphony No. 9',
    title: 'I. Allegro ma non troppo',
  });
  assert.ok(classicalPath);
  assert.equal(classicalPath.primaryGenre, 'classical');
  assert.equal(classicalPath.language, 'instrumental');

  // Album majority consistency spreads strong album genre to untagged sibling track
  const albumMap = new Map<string, ReturnType<typeof classifyTrackDualAxis>>([
    ['t1', { primaryGenre: 'jazz', subGenres: ['vocal_jazz'], language: 'en', confidence: 0.9, source: 'embedded_tag' }],
    ['t2', { primaryGenre: 'jazz', subGenres: ['vocal_jazz'], language: 'en', confidence: 0.9, source: 'embedded_tag' }],
    ['t3', null],
  ]);
  applyAlbumMajorityConsistency(albumMap);
  assert.equal(albumMap.get('t3')?.primaryGenre, 'jazz');
});

test('LibraryGovernanceStore migrates legacy SQLite idempotently, stores SACD masters, and rolls back dual-axis batches', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa71-store-'));
  const dbPath = path.join(tmp, 'governance.sqlite');
  try {
    // Seed a legacy pre-7.1 schema without primary_genre/sub_genres_json/linked_master_asset_id
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE track_governance_overlay (
        track_id TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'playable_track',
        title TEXT,
        artist TEXT,
        canonical_artist TEXT,
        album TEXT,
        year INTEGER,
        language TEXT,
        region TEXT,
        edition_label TEXT,
        edition_kind TEXT,
        confidence REAL NOT NULL DEFAULT 1.0,
        rule_source TEXT NOT NULL DEFAULT 'manual',
        batch_id TEXT,
        updated_at INTEGER NOT NULL
      );
    `);
    rawDb.close();

    const store = new LibraryGovernanceStore(dbPath);
    const receipt = store.applyOverlayBatch({
      action: 'classify-genre-language',
      title: 'Test Dual-Axis Batch',
      patches: [
        {
          trackId: 'trk-1',
          primaryGenre: 'jazz',
          subGenres: ['vocal_jazz', 'cool_jazz'],
          language: 'en',
          genreConfidence: 0.95,
          genreSource: 'manual',
          confidence: 1.0,
          ruleSource: 'test',
        },
      ],
    });
    assert.equal(receipt.affectedCount, 1);
    const ov = store.getAllOverlays().get('trk-1');
    assert.equal(ov?.primaryGenre, 'jazz');
    assert.deepEqual(ov?.subGenres, ['vocal_jazz', 'cool_jazz']);

    // Undo batch must restore empty overlay
    const undone = store.undoBatch(receipt.batchId);
    assert.equal(undone.revertedCount, 1);
    assert.equal(store.getAllOverlays().get('trk-1'), undefined);

    // SACD masters CRUD & settings
    store.upsertSacdMaster({
      assetId: 'sacd:1',
      rootId: 'r1',
      relativePath: 'SACD/Album.iso',
      albumDir: 'SACD',
      fileSizeBytes: 3_500_000_000,
      tocTitle: 'Test Master',
      stereoTrackCount: 10,
      extractionStatus: 'master_only',
      linkedDsfCount: 0,
      updatedAt: Date.now(),
    });
    assert.equal(store.getAllSacdMasters().length, 1);
    store.setSetting('sacd_extract_path', '/usr/local/bin/sacd_extract');
    assert.equal(store.getSetting('sacd_extract_path'), '/usr/local/bin/sacd_extract');
    store.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('BackgroundEngineManager supports local .mousa-model zip import, policy persistence, yield reporting, and cleanup', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa71-bg-'));
  try {
    const dataDir = path.join(tmp, 'data');
    const modelsDir = path.join(tmp, 'models');
    const srcPackDir = path.join(tmp, 'pack-src');
    await mkdir(dataDir, { recursive: true });
    await mkdir(srcPackDir, { recursive: true });

    const audioBytes = Buffer.from('FAKE_FP16_AUDIO_TOWER_WEIGHTS_12345');
    const textBytes = Buffer.from('FAKE_FP16_TEXT_TOWER_WEIGHTS_67890');
    const audioSha = createHash('sha256').update(audioBytes).digest('hex');
    const textSha = createHash('sha256').update(textBytes).digest('hex');
    await writeFile(path.join(srcPackDir, 'clap_audio_fp16.mlpackage'), audioBytes);
    await writeFile(path.join(srcPackDir, 'clap_text_fp16.mlpackage'), textBytes);
    await writeFile(
      path.join(srcPackDir, 'manifest.json'),
      JSON.stringify({
        modelId: 'clap-music-speech-fp16-v1',
        displayName: 'CLAP Music+Speech Full FP16 (Audio + Text)',
        precision: 'fp16',
        format: 'coreml-fp16',
        hasAudioTower: true,
        hasTextTower: true,
        audioTowerFile: 'clap_audio_fp16.mlpackage',
        textTowerFile: 'clap_text_fp16.mlpackage',
        audioTowerBytes: audioBytes.byteLength,
        textTowerBytes: textBytes.byteLength,
        totalSizeBytes: audioBytes.byteLength + textBytes.byteLength,
        sha256: {
          'clap_audio_fp16.mlpackage': audioSha,
          'clap_text_fp16.mlpackage': textSha,
        },
      }),
    );

    const zipPath = path.join(tmp, 'clap-music-speech-fp16-v1.mousa-model');
    const zipped = await ensureLanModelPackZip(srcPackDir, zipPath);
    assert.equal(zipped, zipPath);
    assert.equal(fs.existsSync(zipPath), true);

    let acousticsActive = false;
    const mgr = new BackgroundEngineManager({
      dataDir,
      modelsDir,
      probes: {
        isAcousticsMeasurementActive: () => acousticsActive,
        getTotalCatalogTracks: () => 500,
        getAudioIndexStats: () => ({ indexVersion: 'v2-test', trackCount: 450, cueTrackCount: 10 }),
      },
    });

    const initial = mgr.getSnapshot();
    assert.equal(initial.tasks.length, 10);
    assert.equal(initial.acousticModel.state, 'not_installed');
    assert.equal(initial.acousticModel.pendingTrackCount, 50);

    const imported = await mgr.importLocalModelPack(zipPath);
    assert.equal(imported.imported, true);
    const afterImport = mgr.getSnapshot();
    assert.equal(afterImport.acousticModel.state, 'ready');
    assert.equal(afterImport.acousticModel.hasAudioTower, true);
    assert.equal(afterImport.acousticModel.hasTextTower, true);

    const updatedPolicy = mgr.updatePolicy({ mode: 'turbo', maxWorkers: 4 });
    assert.equal(updatedPolicy.mode, 'turbo');
    assert.equal(updatedPolicy.maxWorkers, 4);

    acousticsActive = true;
    assert.equal(mgr.getSnapshot().yieldingReason, 'acoustics_measurement');

    const removed = mgr.removeModelPack();
    assert.equal(removed.removed, true);
    assert.equal(mgr.getSnapshot().acousticModel.state, 'not_installed');
    mgr.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('SmartPlaylistEngine parses real Chinese queries, deduplicates to highest audiophile quality, and ranks hits', () => {
  const knownArtists = new Map<string, string>([
    ['刘德华', '刘德华'],
    ['王菲', '王菲'],
    ['蔡琴', '蔡琴'],
  ]);

  const i1 = parseSmartPlaylistIntent('刘德华的金曲', knownArtists);
  assert.equal(i1.isSmartPlaylistIntent, true);
  assert.equal(i1.canonicalArtist, '刘德华');
  assert.equal(i1.sortStrategy, 'greatest_hits');

  const i2 = parseSmartPlaylistIntent('98年国语金曲', knownArtists);
  assert.equal(i2.isSmartPlaylistIntent, true);
  assert.equal(i2.yearFrom, 1998);
  assert.equal(i2.yearTo, 1998);
  assert.equal(i2.language, 'zh-cmn');

  const i3 = parseSmartPlaylistIntent('王菲 90年代 粤语 DSD', knownArtists);
  assert.equal(i3.isSmartPlaylistIntent, true);
  assert.equal(i3.canonicalArtist, '王菲');
  assert.equal(i3.yearFrom, 1990);
  assert.equal(i3.yearTo, 1999);
  assert.equal(i3.language, 'zh-yue');
  assert.equal(i3.audioFormatFilter, 'dsd');

  const i4 = parseSmartPlaylistIntent('深夜微醺慵懒女声爵士', knownArtists);
  assert.equal(i4.isSmartPlaylistIntent, true);
  assert.equal(i4.primaryGenre, 'jazz');
  assert.equal(i4.sortStrategy, 'acoustic_vibe');
  assert.ok(i4.vibePromptEn && i4.vibePromptEn.includes('female vocal'));

  // Candidates: same song "忘情水" in MP3, FLAC, and DSD + across two Greatest Hits compilations!
  const candidates: SmartCatalogTrackCandidate[] = [
    {
      trackId: 't-mp3',
      recordingId: 'rec:wqs:mp3',
      workKey: 'wk:andy:wqs',
      title: '忘情水',
      artist: '刘德华',
      canonicalArtist: '刘德华',
      album: '忘情水',
      year: 1994,
      language: 'zh-cmn',
      primaryGenre: 'pop',
      audioFormat: 'mp3',
    },
    {
      trackId: 't-dsd',
      recordingId: 'rec:wqs:dsd',
      workKey: 'wk:andy:wqs',
      title: '忘情水',
      artist: '刘德华',
      canonicalArtist: '刘德华',
      album: '刘德华极品金曲精选 SACD',
      year: 1994,
      language: 'zh-cmn',
      primaryGenre: 'pop',
      audioFormat: 'dsf',
      sampleRate: 2822400,
      bitDepth: 1,
    },
    {
      trackId: 't-comp2',
      recordingId: 'rec:wqs:comp2',
      workKey: 'wk:andy:wqs',
      title: '忘情水',
      artist: '刘德华',
      canonicalArtist: '刘德华',
      album: '华语典藏精选辑',
      year: 1994,
      language: 'zh-cmn',
      primaryGenre: 'pop',
      audioFormat: 'flac',
      sampleRate: 44100,
      bitDepth: 16,
    },
    {
      trackId: 't-bside',
      recordingId: 'rec:bside:flac',
      workKey: 'wk:andy:bside',
      title: '冷门插曲',
      artist: '刘德华',
      canonicalArtist: '刘德华',
      album: '某专辑',
      year: 1995,
      language: 'zh-cmn',
      primaryGenre: 'pop',
      audioFormat: 'flac',
    },
  ];

  const draft = buildSmartPlaylistDraft('刘德华的金曲', { candidates, knownArtists });
  assert.equal(draft.tracks.length, 2, 'Should deduplicate 3 copies of 忘情水 into 1 work');
  assert.equal(draft.tracks[0]?.trackId, 't-dsd', 'Should pick DSD edition of top greatest-hit work');
  assert.equal(draft.usedCompilationCooccurrence, true);
});

test('FileAudioIndexPort supports off-thread queryByTextEmbedding and hot reload()', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa71-idx-'));
  try {
    const dim = 16;
    const writeBundle = (ver: string, vecs: number[][]) => {
      const bDir = path.join(tmp, ver);
      fs.mkdirSync(bDir, { recursive: true });
      const u16 = new Uint16Array(vecs.length * dim);
      for (let r = 0; r < vecs.length; r += 1) {
        for (let j = 0; j < dim; j += 1) {
          u16[r * dim + j] = float32ToFloat16Bits(vecs[r]![j]!);
        }
      }
      fs.writeFileSync(path.join(bDir, 'embeddings_fp16.bin'), Buffer.from(u16.buffer));
      fs.writeFileSync(
        path.join(bDir, 'manifest.json'),
        JSON.stringify({ schemaVersion: 2, indexVersion: ver, embeddingDim: dim, trackCount: vecs.length, cueTrackCount: 0 }),
      );
      const db = new DatabaseSync(path.join(bDir, 'audio_features.v1.sqlite'));
      db.exec(`
        CREATE TABLE acoustic_tracks (
          row_index INTEGER PRIMARY KEY,
          source_entity_id TEXT,
          recording_id TEXT,
          work_key TEXT,
          folded_work_key TEXT,
          folded_artist_key TEXT,
          local_track_id TEXT,
          asset_id TEXT,
          is_cue_segment INTEGER,
          cue_start_frame INTEGER,
          cue_end_frame INTEGER,
          cue_timebase_hz INTEGER,
          title TEXT,
          artists_json TEXT,
          album TEXT,
          year INTEGER,
          duration_ms INTEGER,
          audio_format TEXT,
          edition_label TEXT,
          label_hint TEXT,
          relative_path TEXT,
          primary_genre TEXT,
          sub_genres_json TEXT,
          vocal_type TEXT,
          mood_tags_json TEXT,
          genre_confidence REAL,
          genre_sources_json TEXT,
          sub_bass_30_60 REAL,
          bass_60_120 REAL,
          low_mid_120_250 REAL,
          sustained_bass_vs_kick REAL,
          dynamic_range_db REAL,
          loudness_lufs REAL,
          spectral_centroid_hz REAL,
          vocal_ratio REAL,
          harmonic_ratio REAL,
          onset_density REAL,
          stereo_width REAL
        );
      `);
      const ins = db.prepare(`INSERT INTO acoustic_tracks VALUES (?,?,?,?,?,?,?,?,0,NULL,NULL,NULL,?,?,?,2000,200000,'flac',NULL,NULL,'a.flac','jazz','[]','female_vocal','[]',0.9,'[]',0.1,0.1,0.1,0.5,14,-14,1500,0.5,0.6,0.1,0.7)`);
      vecs.forEach((_, idx) => {
        ins.run(idx, `s${idx}`, `rec-${ver}-${idx}`, `wk${idx}`, `fwk${idx}`, 'fak', `lt${idx}`, `as${idx}`, `Track ${idx}`, '["Artist"]', 'Album');
      });
      db.close();
      fs.writeFileSync(path.join(tmp, 'current.json'), JSON.stringify({ version: ver, dir: ver }));
    };

    const v0 = Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0));
    const v1 = Array.from({ length: dim }, (_, i) => (i === 1 ? 1 : 0));
    writeBundle('v1', [v0, v1]);

    const port = new FileAudioIndexPort(tmp);
    const scores = await port.queryByTextEmbedding(v0, { limit: 10 });
    assert.ok((scores.get('rec-v1-0') ?? 0) > 0.99);
    assert.ok(Math.abs(scores.get('rec-v1-1') ?? 1) < 0.01);

    // Hot reload new bundle v2
    await new Promise(r => setTimeout(r, 20));
    writeBundle('v2', [v1, v0]);
    port.reload();
    assert.equal(port.indexVersion, 'v2');
    const scores2 = await port.queryByTextEmbedding(v0, { limit: 10 });
    assert.ok((scores2.get('rec-v2-1') ?? 0) > 0.99);
    port.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.1: SmartPlaylist folds Traditional/Simplified CJK, infers folder year, and watch.set receives 10s SMB budget', () => {
  assert.equal(foldTraditionalChinese('劉德華 謝謝你的愛'), '刘德华 谢谢你的爱');

  const candidates: SmartCatalogTrackCandidate[] = [
    {
      trackId: 't-trad-dsd',
      recordingId: 'rec-1',
      workKey: '劉德華|謝謝你的愛',
      title: '謝謝你的愛',
      artist: '劉德華',
      canonicalArtist: '劉德華',
      album: '劉德華經典精選 SACD',
      audioFormat: 'DSF',
      sampleRate: 2822400,
      language: 'zh-cmn',
      primaryGenre: 'pop',
      relativePath: '刘德华/1998.经典精选/01 謝謝你的愛.dsf',
    },
    {
      trackId: 't-simp-flac',
      recordingId: 'rec-2',
      workKey: '刘德华|谢谢你的爱',
      title: '谢谢你的爱',
      artist: '刘德华',
      canonicalArtist: '刘德华',
      album: '1998 华语金曲合集',
      audioFormat: 'FLAC',
      sampleRate: 44100,
      bitDepth: 16,
      language: 'zh-cmn',
      primaryGenre: 'pop',
      relativePath: '刘德华/1998.合集/01 谢谢你的爱.flac',
    },
  ];

  // Simplified query matches Traditional tags AND deduplicates both versions keeping DSF!
  const draft = buildSmartPlaylistDraft('刘德华的金曲', { candidates });
  assert.equal(draft.tracks.length, 1);
  assert.equal(draft.tracks[0]?.trackId, 't-trad-dsd');

  // Folder year fallback works when numeric year tag is absent ("98年国语金曲")
  const draft98 = buildSmartPlaylistDraft('98年国语金曲', { candidates });
  assert.equal(draft98.tracks.length, 1);
  assert.equal(draft98.tracks[0]?.trackId, 't-trad-dsd');

  // library.watch.set gets 10s SMB startup budget while ordinary commands stay at 2s
  const watchReq = {
    family: 'management',
    command: 'library.watch.set',
    payload: {
      commandId: '11111111-1111-4111-8111-111111111111',
      libraryId: '22222222-2222-4222-8222-222222222222',
      enabled: true,
    },
  };
  assert.equal(datasetWorkbenchRequestMs(watchReq), DATASET_WORKBENCH_BOUNDS.drainMs);
});

test('Mousa 7.1.3 Plan A: lyrics batch saves synced LRC to private DB when source writes are disabled and serves valid playback LyricsSnapshot', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa713-lrc-'));
  try {
    const musicRoot = path.join(tmp, 'music');
    const albumDir = path.join(musicRoot, '陈百强', '偏偏喜欢你');
    await mkdir(albumDir, { recursive: true });
    await writeFile(path.join(albumDir, '01 偏偏喜欢你.flac'), Buffer.alloc(128));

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
    `);
    col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ id: 'sr-1', path: musicRoot, label: '华语', authorized: true }));
    col.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-1', 'sr-1', JSON.stringify({ label: '华语' }));
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a-1', 'r-1', 'sr-1', '陈百强/偏偏喜欢你/01 偏偏喜欢你.flac', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-1', 'a-1', JSON.stringify({ segment: null }));
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('o-1', 't-1', JSON.stringify({ fields: { title: '偏偏喜欢你', artist: '陈百强', album: '偏偏喜欢你', durationMs: 210000 } }));
    col.close();

    const syncedLrc = '[00:01.00]第一句测试文本\n[00:05.00]愁绪挥不去苦闷散不去\n[00:10.50]为何我心一片空虚\n';
    const fakeFetch: typeof fetch = (async () =>
      new Response(JSON.stringify([{
        id: 713,
        trackName: '偏偏喜欢你',
        artistName: '陈百强',
        albumName: '偏偏喜欢你',
        duration: 210,
        syncedLyrics: syncedLrc,
      }]), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

    const store = new LibraryGovernanceStore(govDbPath);
    try {
      const svc = new LibraryGovernanceService({
        collectionDbPath: colDbPath,
        store,
        fetchImpl: fakeFetch,
        isSourceWriteEnabled: () => false,
      });

      assert.equal(svc.isSourceWriteEnabled(), false);
      const started = svc.startLyricsBatch({ maxTracks: 10 });
      assert.equal(started.state, 'running');

      // Wait for async batch completion
      const deadline = Date.now() + 3000;
      while (svc.getLyricsBatchStatus().state === 'running' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 30));
      }
      const done = svc.getLyricsBatchStatus();
      assert.equal(done.state, 'completed');
      assert.equal(done.writtenCount, 1);

      // Must NOT touch user music directory
      assert.equal(fs.existsSync(path.join(albumDir, '01 偏偏喜欢你.lrc')), false, '受控源写关闭时严禁改动音频目录');

      // Must persist in private DB and return a valid local playback LyricsSnapshot
      const rec = store.getLyricsOverride('t-1');
      assert.ok(rec && rec.lrcText.includes('愁绪挥不去'));
      const snap = svc.getCachedLyricsSnapshot('t-1');
      assert.ok(snap, '应从私有库解析出同步歌词快照');
      assert.equal(snap!.status, 'ready');
      assert.equal(snap!.lines.length, 3);
      assert.equal(isLocalSourceLyricsSnapshot(snap), true, '私有库歌词快照必须通过本地播放合约校验');

      // Missing-lyrics count should now be 0 (excluded from future batch runs)
      const health = svc.getHealthReport(true);
      assert.equal(health.missingLyricsCount, 0);

      // BackgroundEngineManager.controlTask must propagate real probe error message
      const mgr = new BackgroundEngineManager({
        dataDir: tmp,
        probes: {
          controlLyricsBatch: async () => ({ ok: false, message: '测试真实错误透出' }),
        },
      });
      const ctrlRes = await mgr.controlTask('lyrics-batch', 'start');
      assert.equal(ctrlRes.ok, false);
      assert.equal(ctrlRes.message, '测试真实错误透出');
      mgr.dispose();
    } finally {
      store.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.6: buildHostWorkerPresets adapts per-Mac CPU core tiers and BackgroundEngineManager triggers live policy hook', async () => {
  const air8 = buildHostWorkerPresets(8);
  assert.deepEqual(air8.presets, [1, 2, 4, 6]);
  assert.equal(air8.maxAllowed, 6);

  const mbp12 = buildHostWorkerPresets(12);
  assert.deepEqual(mbp12.presets, [1, 2, 4, 6, 8, 10]);
  assert.equal(mbp12.maxAllowed, 10);

  const ultra30 = buildHostWorkerPresets(30);
  assert.deepEqual(ultra30.presets, [1, 2, 4, 8, 12, 16, 24]);
  assert.equal(ultra30.recommended, 12);
  assert.equal(ultra30.maxAllowed, 28);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa716-policy-'));
  try {
    const policyEvents: Array<{ effective: number; mode: string }> = [];
    const mgr = new BackgroundEngineManager({
      dataDir: tmp,
      probes: {
        onPolicyChanged: (effective, policy) => {
          policyEvents.push({ effective, mode: policy.mode });
        },
      },
    });
    const snap = mgr.getSnapshot();
    assert.ok((snap.hostCpuCores ?? 0) >= 1);
    assert.ok((snap.hostMemoryGb ?? 0) >= 1);
    const presets = snap.availableWorkerPresets ?? [];
    assert.ok(presets.length >= 2);
    assert.equal(snap.effectiveWorkers, mgr.getEffectiveWorkerCount());

    // Switching to turbo without explicit maxWorkers boosts to top preset
    const topPreset = presets[presets.length - 1]!;
    const turbo = mgr.updatePolicy({ mode: 'turbo' });
    assert.equal(turbo.maxWorkers, topPreset);
    assert.equal(mgr.getEffectiveWorkerCount(), topPreset);

    // Switching to idle_only keeps effective workers <= 2
    mgr.updatePolicy({ mode: 'idle_only' });
    assert.ok(mgr.getEffectiveWorkerCount() <= 2);

    assert.equal(policyEvents.length, 2);
    assert.equal(policyEvents[0]?.effective, topPreset);
    assert.ok((policyEvents[1]?.effective ?? 99) <= 2);
    mgr.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.6: LoudnessBackgroundScanner dynamically scales active workers UP and DOWN mid-scan without restarting', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa716-loudness-scale-'));
  try {
    const store = new AudioLoudnessStore(tmp);
    let desiredWorkers = 1;
    let inFlight = 0;
    let peakInFlight = 0;
    let phase1GateResolve!: () => void;
    const phase1Gate = new Promise<void>((r) => { phase1GateResolve = r; });
    const pendingResolvers: Array<() => void> = [];

    const fakeEngine = {
      isAvailable: () => true,
      analyzeLoudnessFile: async (filePath: string) => {
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        if (filePath.endsWith('track-0.flac')) {
          await phase1Gate;
        } else {
          await new Promise<void>((resolve) => {
            pendingResolvers.push(resolve);
          });
        }
        inFlight -= 1;
        return {
          integratedLufs: -14.2,
          truePeakDbtp: -0.5,
          sampleRateHz: 44100,
          durationMs: 180000,
          blockHistogram: [[-142, 10]] as Array<[number, number]>,
        };
      },
    } as unknown as AudioEngineProcess;

    const candidates = Array.from({ length: 8 }, (_, i) => ({
      trackKey: `tk-${i}`,
      albumKey: 'alb-1',
      relativePath: `alb/track-${i}.flac`,
      filePath: `/mock/track-${i}.flac`,
      fileSignature: `sig-${i}`,
      title: `Track ${i}`,
    }));

    const scanner = new LoudnessBackgroundScanner(
      store,
      fakeEngine,
      async () => candidates,
      undefined,
      () => false,
      () => null,
      () => desiredWorkers,
    );

    await scanner.start();
    // Wait for first worker to start track-0
    const waitUntil = async (pred: () => boolean, ms = 2000) => {
      const deadline = Date.now() + ms;
      while (!pred() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await waitUntil(() => inFlight === 1);
    assert.equal(scanner.getActiveWorkerCount(), 1, 'Should start with 1 active worker');

    // Scale UP live from 1 -> 4 mid-scan!
    desiredWorkers = 4;
    scanner.notifyConcurrencyChanged();
    await waitUntil(() => inFlight === 4);
    assert.equal(scanner.getActiveWorkerCount(), 4, 'Should scale up live to 4 workers without restarting');
    assert.equal(peakInFlight, 4);

    // Scale DOWN live from 4 -> 2, release 2 workers, verify active count shrinks cleanly to 2
    desiredWorkers = 2;
    phase1GateResolve();
    pendingResolvers.shift()?.();
    await waitUntil(() => scanner.getActiveWorkerCount() === 2);
    assert.equal(scanner.getActiveWorkerCount(), 2, 'Should shrink gracefully to 2 workers without overshooting to 0');

    // Drain all remaining tasks
    while (scanner.getStatus().scanning) {
      while (pendingResolvers.length > 0) {
        pendingResolvers.shift()?.();
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(store.getStats().analyzedTracks, 8, 'All 8 tracks must be analyzed across live scale-up & scale-down');
    assert.equal(scanner.getActiveWorkerCount(), 0);
    store.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.7: Chinese albums with Japanese pressings, middle-dot ・, decorative の, glosses, or watermarks are NEVER misclassified as Japanese', () => {
  // 1. Japanese pressing origins (`日本东芝`, `日本母带`, `日本金碟版`, `日本索尼首版`)
  const zhao = classifyTrackDualAxis({
    trackId: 't-zhao',
    rootLabel: '华语',
    relativePath: '赵传/赵传-1990《我是一只小小鸟》[滚石唱片RD-1080日本东芝1A1 TO][WAV]/01 赵传 - 我是一只小小鸟.wav',
    title: '我是一只小小鸟',
    artist: '赵传',
    album: '我是一只小小鸟',
  });
  assert.equal(zhao?.language, 'zh-cmn');
  const zhaoPath = inferEditionAndClassification({
    rootPath: '/Volumes/RoonMusic-4/RoonMusic/华语',
    relativePath: '赵传/赵传-1990《我是一只小小鸟》[滚石唱片RD-1080日本东芝1A1 TO][WAV]/01 赵传 - 我是一只小小鸟.wav',
    title: '我是一只小小鸟',
    artist: '赵传',
    album: '我是一只小小鸟',
  });
  assert.equal(zhaoPath.language, 'zh-cmn');

  const wangjie = classifyTrackDualAxis({
    trackId: 't-wj',
    rootLabel: '华语',
    relativePath: '王杰/2018-模拟之声慢刻CD王杰粤语金曲[香港盛声唱片][WAV]/06 王杰 - 怒海孤鸿.wav',
    title: '怒海孤鸿',
    artist: '王杰',
    album: '模拟之声慢刻CD 王杰粤语金曲[日本母带]',
  });
  assert.equal(wangjie?.language, 'zh-yue');

  // 2. Katakana middle dot `・` (U+30FB) in Chinese titles/albums
  const pushu = classifyTrackDualAxis({
    trackId: 't-ps',
    rootLabel: '华语',
    relativePath: '朴树/好好地II/好好地.flac',
    title: '好好地（live）',
    artist: '朴树',
    album: '乐人・Live：朴树“好好地II”巡回演唱会上海站(Live)',
  });
  assert.equal(pushu?.language, 'zh-cmn');

  const aaron = classifyTrackDualAxis({
    trackId: 't-ak',
    rootLabel: '华语',
    relativePath: '郭富城/愛・情大舞台（国语）/009.不尋常.flac',
    title: '009.不尋常',
    artist: '郭富城',
    album: '愛・情大舞台（国语） Nicam Greatest Hits',
  });
  assert.equal(aaron?.language, 'zh-cmn');

  // 3. Decorative `の` in Chinese album title (`愛の鳥`)
  const andyMando = classifyTrackDualAxis({
    trackId: 't-andy-1',
    rootLabel: '华语',
    relativePath: '刘德华/1996.刘德华.愛の鳥/03 刘德华 - 情未鸟.wav',
    title: '情未鸟',
    artist: '刘德华',
    album: '愛の鳥',
  });
  assert.equal(andyMando?.language, 'zh-cmn');

  // 4. Download-site watermark `ャ鑫达收藏ャ`
  const sunlu = classifyTrackDualAxis({
    trackId: 't-sl',
    rootLabel: '华语',
    relativePath: '孙露/爱的寂寞/01 原来你也在这里.wav',
    title: '原来你也在这里',
    artist: '孙露ャ鑫达收藏ャ',
    album: '爱的寂寞DSDャ鑫达收藏ャ',
  });
  assert.equal(sunlu?.language, 'zh-cmn');

  // 5. Parenthetical Japanese gloss on Chinese song & explicit Cantonese cover of Japanese song
  const jacky = classifyTrackDualAxis({
    trackId: 't-jacky',
    rootLabel: '华语',
    relativePath: '张学友/1998-友情歌岁月精选 K2HD[日本本土限量版][WAV]/01 张学友 - 离开以后(一人になっても).wav',
    title: '离开以后(一人になっても)',
    artist: '张学友',
    album: '友情歌岁月精选 K2HD [日本本土限量版]',
  });
  assert.notEqual(jacky?.language, 'ja');

  const vivianCanto = classifyTrackDualAxis({
    trackId: 't-viv-canto',
    rootLabel: '华语',
    relativePath: '周慧敏/1995-眠れぬ夜EP[日本版][WAV]/04 周慧敏 - 不相信爱情 (「眠れぬ夜」粤语版本).wav',
    title: '不相信爱情 (「眠れぬ夜」粤语版本)',
    artist: '周慧敏',
    album: '眠れぬ夜EP[日本版]',
  });
  assert.equal(vivianCanto?.language, 'zh-yue');

  // 6. Genuine Japanese songs inside 华语 & 日韩 MUST still be classified accurately as `ja`!
  const andyJa = classifyTrackDualAxis({
    trackId: 't-andy-ja',
    rootLabel: '华语',
    relativePath: '刘德华/1996.刘德华.愛の鳥/01 刘德华 - もう一度抱きしめたい.wav',
    title: 'もう一度抱きしめたい',
    artist: '刘德华',
    album: '愛の鳥',
  });
  assert.equal(andyJa?.language, 'ja');

  const teresaJa = classifyTrackDualAxis({
    trackId: 't-teresa-ja',
    rootLabel: '华语',
    relativePath: '邓丽君/东京夜景/001. ふるさとはどこですか.flac',
    title: 'ふるさとはどこですか',
    artist: '邓丽君',
    album: '热伤！テレサテン 东京夜景',
  });
  assert.equal(teresaJa?.language, 'ja');

  const ringoJa = classifyTrackDualAxis({
    trackId: 't-ringo',
    rootLabel: '日韩',
    relativePath: '椎名林檎/2003-加爾基 精液 栗ノ花/01 宗教.flac',
    title: '宗教',
    artist: '椎名林檎',
    album: '加爾基 精液 栗ノ花',
  });
  assert.equal(ringoJa?.language, 'ja');

  const mamamooKo = classifyTrackDualAxis({
    trackId: 't-mmm',
    rootLabel: '日韩',
    relativePath: 'MAMAMOO/2019-reality in BLACK/01 HIP.flac',
    title: 'HIP',
    artist: 'MAMAMOO',
    album: 'reality in BLACK',
  });
  assert.equal(mamamooKo?.language, 'ko');
});

test('Mousa 7.1.8: Cover accuracy gates, artwork-wall projection, 120k acoustic genre bridge, artist merge dedupe, and CoverDrop 5-source lyrics', async () => {
  // 1. Cover local front-cover filter rejects back/booklet/inlay pages
  assert.equal(isSafeAutoFrontCoverCandidate({ source: 'local-folder', sourceLabel: '本机目录图 · Artwork/back.jpg' }), false);
  assert.equal(isSafeAutoFrontCoverCandidate({ source: 'local-folder', sourceLabel: '本机目录图 · Booklet/张信哲-信仰03.jpg' }), false);
  assert.equal(isSafeAutoFrontCoverCandidate({ source: 'local-folder', sourceLabel: '本机目录图 · cover.jpg' }), true);
  assert.equal(isSafeAutoFrontCoverCandidate({ source: 'embedded', sourceLabel: '音轨内嵌封面 (FLAC · 01.flac)' }), true);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa718-all-'));
  try {
    const colDbPath = path.join(tmp, 'collection.v1.sqlite');
    const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');
    const aiDir = path.join(tmp, 'recommendations-index');
    const aiVerDir = path.join(aiDir, 'v2-test');
    fs.mkdirSync(aiVerDir, { recursive: true });
    fs.writeFileSync(path.join(aiDir, 'current.json'), JSON.stringify({ version: 'v2-test', dir: 'v2-test' }));

    // Synthetic acoustic index with 1 track classified as 摇滚
    const adb = new DatabaseSync(path.join(aiVerDir, 'audio_features.v1.sqlite'));
    adb.exec(`
      CREATE TABLE acoustic_tracks (
        row_index INTEGER PRIMARY KEY,
        local_track_id TEXT,
        relative_path TEXT,
        primary_genre TEXT,
        sub_genres_json TEXT,
        genre_confidence REAL
      );
      INSERT INTO acoustic_tracks VALUES (0, 't-rock', '华语/许巍/那一年/01 那一年.flac', '摇滚', '["classic_rock"]', 0.82);
    `);
    adb.close();

    // Synthetic collection DB with that track (no embedded genre, no rock keyword in folder)
    const musicRoot = path.join(tmp, 'music', '华语');
    const albumDir = path.join(musicRoot, '许巍', '那一年');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, '01 那一年.flac'), Buffer.alloc(64));

    const col = new DatabaseSync(colDbPath);
    col.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL) STRICT;
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, sha256 TEXT, data TEXT NOT NULL) STRICT;
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL) STRICT;
      CREATE TABLE local_catalog_observations (track_id TEXT NOT NULL, data TEXT NOT NULL) STRICT;
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    `);
    col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ path: musicRoot, label: '华语' }));
    col.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-1', 'sr-1', JSON.stringify({ label: '华语' }));
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('a-1', 'r-1', 'sr-1', '许巍/那一年/01 那一年.flac', 'sha1', JSON.stringify({ size: 64, mtimeMs: 1 }));
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-rock', 'a-1', JSON.stringify({}));
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t-rock', JSON.stringify({
      fields: { title: '那一年', artist: '陈奕迅', album: '那一年', durationMs: 260000 },
    }));
    col.close();

    const store = new LibraryGovernanceStore(govDbPath);
    try {
      // Seed bad legacy auto-overrides + 1 valid high-res JPEG cover
      const goodCoverPath = path.join(tmp, 'good-cover.jpg');
      // Minimal valid 800x800 SOF0 JPEG buffer
      const fakeJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08,
        0x03, 0x20, 0x03, 0x20, // 800x800
        0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
        0xff, 0xd9, 0x00, 0x00,
      ]);
      fs.writeFileSync(goodCoverPath, fakeJpeg);

      store.upsertArtworkOverride({
        albumKey: 'r-1:bad-back',
        rootId: 'r-1',
        relativeDir: 'bad-back',
        filePath: goodCoverPath,
        sourceLabel: '本机目录图 · Artwork/back.jpg',
        width: 800,
        height: 800,
        updatedAt: Date.now(),
      });
      store.upsertArtworkOverride({
        albumKey: 'r-1:李克勤/1993.李克勤.Album',
        rootId: 'r-1',
        relativeDir: '李克勤/1993.李克勤.Album',
        filePath: goodCoverPath,
        sourceLabel: 'Apple Music (HK) (自动高置信)',
        width: 1000,
        height: 1000,
        updatedAt: Date.now(),
      });
      store.upsertArtworkOverride({
        albumKey: 'r-1:许巍/那一年',
        rootId: 'r-1',
        relativeDir: '许巍/那一年',
        filePath: goodCoverPath,
        sourceLabel: 'Apple Music (HK) (曲目验真高置信)',
        width: 800,
        height: 800,
        updatedAt: Date.now(),
      });

      const svc = new LibraryGovernanceService({
        collectionDbPath: colDbPath,
        acousticIndexDir: aiDir,
        store,
        isSourceWriteEnabled: () => false,
      });

      // Hygiene pass must remove back.jpg and generic Album auto-overrides while keeping valid high-res cover!
      const overridesAfter = store.getAllArtworkOverrides();
      assert.equal(overridesAfter.has('r-1\0bad-back'), false, 'back.jpg must be purged by hygiene');
      assert.equal(overridesAfter.has('r-1\0李克勤/1993.李克勤.Album'), false, 'generic Album auto cover must be purged');
      assert.equal(overridesAfter.has('r-1\0许巍/那一年'), true, 'valid high-res cover must be preserved');

      // 120k acoustic index bridge must classify `t-rock` into `rock` + `zh-cmn`!
      const facets = svc.getGenreFacets();
      const rockNode = facets.genres.find(g => g.code === 'rock');
      assert.equal(rockNode?.trackCount, 1, 'Acoustic index track must flow into dual-axis rock facet');

      // GovernanceOverlayProjector must serve DB cover & merge duplicate artists!
      const projector = new GovernanceOverlayProjector(store);
      const artImg = projector.readGovernanceArtworkImage('r-1', '许巍/那一年');
      assert.ok(artImg && artImg.display.mime === 'image/jpeg' && artImg.display.width === 800, 'DB cover must project to valid LocalArtworkImage');

      const mergedArtists = projector.projectLocalArtistPage({
        query: '',
        offset: 0,
        limit: 50,
        total: 4,
        hasMore: false,
        revision: 'rev1',
        items: [
          { id: 'a1', name: '陳奕迅', source: 'local', albumCount: 12, trackCount: 976 },
          { id: 'a2', name: '陈奕迅', source: 'local', albumCount: 8, trackCount: 400 },
          { id: 'a3', name: '久石譲', source: 'local', albumCount: 20, trackCount: 521 },
          { id: 'a4', name: 'Joe Hisaishi', source: 'local', albumCount: 5, trackCount: 100 },
        ],
      });
      assert.equal(mergedArtists.items.length, 2, 'Duplicate Traditional/English artist rows must merge cleanly');
      assert.equal(mergedArtists.items[0]?.name, '陈奕迅');
      assert.equal(mergedArtists.items[0]?.trackCount, 1376);
      assert.equal(mergedArtists.items[0]?.albumCount, 20);
      assert.equal(mergedArtists.items[1]?.name, '久石让');
      assert.equal(mergedArtists.items[1]?.trackCount, 621);

      // CoverDrop 5-source lyrics resolver: falls back from 429 QQ -> Kugou base64 LRC & rejects Live mismatch
      const lrcGood = '[00:05.00]曾经年少爱追梦\n[00:10.00]一心只想往前飞\n[00:15.00]行遍千山和万水\n';
      const fakeMultiFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('c.y.qq.com')) {
          return new Response('', { status: 429 });
        }
        if (url.includes('lyrics.kugou.com/search')) {
          return new Response(JSON.stringify({
            status: 200,
            candidates: [
              { id: 'live1', accesskey: 'k1', song: '忘情水 (Live)', singer: '刘德华', duration: 270000 },
              { id: 'orig1', accesskey: 'k2', song: '忘情水', singer: '刘德华', duration: 271000 },
            ],
          }), { status: 200 });
        }
        if (url.includes('lyrics.kugou.com/download')) {
          assert.ok(url.includes('id=orig1'), 'Must skip Live candidate and download studio original');
          return new Response(JSON.stringify({ content: Buffer.from(lrcGood).toString('base64') }), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      }) as unknown as typeof fetch;

      const resolver = new MultiSourceLyricsResolver(fakeMultiFetch);
      const hit = await resolver.findBestSyncedLyrics({ title: '忘情水', artist: '刘德华', durationMs: 270000 });
      assert.ok(hit, 'Must resolve synced LRC via Kugou after QQ 429 cooldown');
      assert.equal(hit!.source, 'kugou');
      assert.ok(hit!.lrcText.includes('曾经年少爱追梦'));
    } finally {
      store.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.9: idempotent genre-language classification (no 843-track loop), classical Opera Orchestra fix, and health report job/pinned metrics', async () => {
  // 1. Classical "Vienna State Opera Orchestra" must classify as symphony_orchestral + instrumental (NOT opera with missing language!)
  const mahler = classifyTrackDualAxis({
    trackId: 't-mahler',
    rootLabel: '古典',
    relativePath: '原厂数码母带／古典乐4/古斯塔夫·马勒／Gustav Mahler/Symphony No.2 - Vienna State Opera Orchestra/01.wav',
    title: '01',
    artist: 'Scherchen VSOO',
    album: 'Mahler 2nd Sym',
  });
  assert.equal(mahler?.primaryGenre, 'classical');
  assert.equal(mahler?.language, 'instrumental');
  assert.ok(mahler?.subGenres.includes('symphony_orchestral'));

  // Genuine opera still gets opera_art_song + valid eu-other language fallback
  const tosca = classifyTrackDualAxis({
    trackId: 't-tosca',
    rootLabel: '古典',
    relativePath: 'Puccini/Opera Tosca/01 Act I.flac',
    title: 'Act I',
    artist: 'Maria Callas',
    album: 'Tosca Opera',
  });
  assert.equal(tosca?.primaryGenre, 'classical');
  assert.equal(tosca?.language, 'eu-other');
  assert.ok(tosca?.subGenres.includes('opera_art_song'));

  // 2. Previously unclassified 日韩 & 华语 tracks now get accurate curated priors or low-conf pop baseline
  const hisaishi = classifyTrackDualAxis({
    trackId: 't-hisaishi',
    rootLabel: '日韩',
    relativePath: 'Joe Hisaishi/Spirited Away/01 One Summer Day.flac',
    title: 'One Summer Day',
    artist: 'Joe Hisaishi',
    album: 'Spirited Away',
  });
  assert.equal(hisaishi?.primaryGenre, 'soundtrack_stage');
  assert.equal(hisaishi?.language, 'ja');

  const zard = classifyTrackDualAxis({
    trackId: 't-zard',
    rootLabel: '日韩',
    relativePath: 'ZARD/揺れる想い/01 揺れる想い.flac',
    title: '揺れる想い',
    artist: 'ZARD',
    album: '揺れる想い',
  });
  assert.equal(zard?.primaryGenre, undefined, '能判断语种时也不能凭日韩目录猜为流行');
  assert.equal(zard?.language, 'ja');
  assert.deepEqual(zard?.subGenres, []);

  // 3. Idempotency test: Korean OST inside 华语 root (the real 843-track loop!) must apply ONCE and report 0 pending on pass 2!
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa719-gov-'));
  try {
    const colDbPath = path.join(tmp, 'collection.v1.sqlite');
    const colDb = new DatabaseSync(colDbPath);
    colDb.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    `);
    const rootDir = path.join(tmp, '华语');
    await mkdir(path.join(rootDir, '黎明/2000-无政府主义电影原声大碟[韩国版][WAV]'), { recursive: true });
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-zh', JSON.stringify({ path: rootDir, label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-zh', 'sr-zh', JSON.stringify({ label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run(
      'a-ko-ost',
      'r-zh',
      '黎明/2000-无政府主义电影原声大碟[韩国版][WAV]/12 黎明 - 의열단 Theme.wav',
      JSON.stringify({ size: 20_000_000 }),
    );
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-ko-ost', 'a-ko-ost', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(
      't-ko-ost',
      JSON.stringify({ fields: { title: '의열단 Theme', artist: '黎明', album: '无政府主义电影原声大碟' } }),
    );
    // Rejected SACD .iso + one real PARSE_FAILED file
    colDb.prepare('INSERT INTO local_scan_file_state VALUES (?, ?, ?)').run(
      'r-zh',
      'SACD/Test.iso',
      JSON.stringify({ outcome: 'rejected', failureCode: 'UNSUPPORTED' }),
    );
    colDb.prepare('INSERT INTO local_scan_file_state VALUES (?, ?, ?)').run(
      'r-zh',
      'broken.flac',
      JSON.stringify({ outcome: 'rejected', failureCode: 'PARSE_FAILED' }),
    );
    colDb.close();

    const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
    try {
      store.upsertSacdMaster({
        assetId: 'sacd:test-1',
        rootId: 'r-zh',
        relativePath: 'SACD/Test.iso',
        albumDir: 'SACD',
        fileSizeBytes: 2_000_000_000,
        extractionStatus: 'master_only',
        linkedDsfCount: 0,
        updatedAt: Date.now(),
      });

      const svc = new LibraryGovernanceService({
        collectionDbPath: colDbPath,
        store,
        isSourceWriteEnabled: () => false,
      });

      const h1 = svc.getHealthReport(true);
      assert.equal(h1.unclassifiedGenreCount, 1);
      assert.equal(h1.rejectedFilesCount, 1, 'SACD ISO must be excluded from rejectedFilesCount');
      assert.equal(h1.rejectedByReason.UNSUPPORTED, undefined, 'SACD ISO must also be excluded from rejectedByReason');
      assert.equal(h1.rejectedByReason.PARSE_FAILED, 1);
      assert.ok(h1.genreEnrichJob, 'Health report must include genreEnrichJob');
      assert.ok(h1.sacdExtractJob, 'Health report must include sacdExtractJob');
      assert.equal(h1.multiEditionPinnedCount, 0);

      // Apply pass 1 -> classifies `t-ko-ost` as `ko` + `soundtrack_stage`
      const receipt1 = svc.applyFix({ kind: 'classify-genre-language' });
      assert.equal(receipt1.affectedCount, 1);

      // Pass 2 -> MUST be idempotent: 0 unclassified, 0 preview candidates!
      const h2 = svc.getHealthReport(true);
      assert.equal(h2.unclassifiedGenreCount, 0, 'Korean OST in 华语 root must NOT loop back into unclassifiedGenreCount!');
      assert.equal(h2.classifiedGenreCount, 1);
      const preview2 = svc.previewFix({ kind: 'classify-genre-language' });
      assert.equal(preview2.totalCandidates, 0, 'Second classify pass must have 0 pending candidates');

      // TTL-cached health report must still expose genreEnrichJob and sacdExtractJob
      const hCached = svc.getHealthReport(false);
      assert.ok(hCached.genreEnrichJob && hCached.sacdExtractJob);
    } finally {
      store.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.10: SQLite-persisted dir_lrc_index survives restart/refresh, excludes classical/instrumentals, and starts lyrics batch immediately', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa7110-lrc-'));
  try {
    const colDbPath = path.join(tmp, 'collection.v1.sqlite');
    const colDb = new DatabaseSync(colDbPath);
    colDb.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);

    const zhRoot = path.join(tmp, '华语');
    const clsRoot = path.join(tmp, '古典');
    await mkdir(path.join(zhRoot, '达明一派/我们就是这样长大的'), { recursive: true });
    await mkdir(path.join(clsRoot, 'Mahler/Symphony2'), { recursive: true });
    // Existing sidecar .lrc for track 1, missing .lrc for track 2, classical instrumental track 3
    await writeFile(path.join(zhRoot, '达明一派/我们就是这样长大的/石頭記.wav'), Buffer.alloc(128));
    await writeFile(path.join(zhRoot, '达明一派/我们就是这样长大的/石頭記.lrc'), '[00:01.00]看一遍\n[00:05.00]石頭記\n', 'utf8');
    await writeFile(path.join(zhRoot, '达明一派/我们就是这样长大的/禁色.wav'), Buffer.alloc(128));
    await writeFile(path.join(clsRoot, 'Mahler/Symphony2/01 Allegro.flac'), Buffer.alloc(128));

    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-zh', JSON.stringify({ path: zhRoot, label: '华语' }));
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-cls', JSON.stringify({ path: clsRoot, label: '古典' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-zh', 'sr-zh', JSON.stringify({ label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-cls', 'sr-cls', JSON.stringify({ label: '古典' }));

    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a1', 'r-zh', '达明一派/我们就是这样长大的/石頭記.wav', JSON.stringify({ size: 128 }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a2', 'r-zh', '达明一派/我们就是这样长大的/禁色.wav', JSON.stringify({ size: 128 }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a3', 'r-cls', 'Mahler/Symphony2/01 Allegro.flac', JSON.stringify({ size: 128 }));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t1', 'a1', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t2', 'a2', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t3', 'a3', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t1', JSON.stringify({ fields: { title: '石頭記', artist: '达明一派', album: '我们就是这样长大的' } }));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t2', JSON.stringify({ fields: { title: '禁色', artist: '达明一派', album: '我们就是这样长大的', durationMs: 200000 } }));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t3', JSON.stringify({ fields: { title: 'Allegro Maestoso', artist: 'Mahler', album: 'Symphony No.2' } }));
    colDb.close();

    const govPath = path.join(tmp, 'gov.sqlite');
    const store1 = new LibraryGovernanceStore(govPath);
    try {
      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('lrclib.net')) {
          return new Response(JSON.stringify([
            { id: 1, trackName: '禁色', artistName: '达明一派', duration: 200, syncedLyrics: '[00:01.00]第一句测试文本\n[00:05.00]窗外微风\n[00:10.00]禁色世界\n' },
          ]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      }) as unknown as typeof fetch;

      const svc1 = new LibraryGovernanceService({
        collectionDbPath: colDbPath,
        store: store1,
        fetchImpl: fakeFetch,
        isSourceWriteEnabled: () => false,
      });

      const h1 = svc1.getHealthReport(true);
      assert.equal(h1.lyricsLocalLrcCount, 1, 'Existing NAS sidecar .lrc (石頭記.lrc) must be recognized');
      assert.equal(h1.lyricsPrivateDbCount, 0);
      assert.equal(h1.lyricsFilledCount, 1);
      assert.equal(h1.missingLyricsCount, 1, 'Only 禁色 is missing lyrics (classical track must be excluded)');
      assert.equal(h1.lyricsExcludedInstrumentalCount, 1, 'Classical instrumental must be counted as excluded');

      // Persisted dir_lrc_index in SQLite must have stored 石頭記
      const persisted = store1.getAllDirLrcIndex();
      assert.ok(persisted.get('r-zh\0达明一派/我们就是这样长大的')?.has('石頭記'), 'dir_lrc_index must be persisted in SQLite');

      // Start batch -> immediately fetches 禁色 without overwriting 石頭記.lrc
      const st = svc1.startLyricsBatch({ maxTracks: 100 });
      assert.equal(st.state, 'running');
      assert.equal(st.totalTracks, 1);
      const deadline = Date.now() + 5000;
      while (svc1.getLyricsBatchStatus().state === 'running' && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
      }
      const done = svc1.getLyricsBatchStatus();
      assert.equal(done.state, 'completed');
      assert.equal(done.writtenCount, 1);

      // Re-open brand-new service against same SQLite -> instant hydration, no double-count!
      const h2 = svc1.getHealthReport(true);
      assert.equal(h2.lyricsLocalLrcCount, 1);
      assert.equal(h2.lyricsPrivateDbCount, 1);
      assert.equal(h2.lyricsFilledCount, 2, 'Must NOT double-count lyricsFilledInSession!');
      assert.equal(h2.missingLyricsCount, 0);
    } finally {
      store1.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.11: Artwork queue anti-starvation, parser/taxonomy/splitter hardening, and reversible hygiene-v7111 pass', async () => {
  // 1. Artwork queue claims fresh (attempts=0) job BEFORE repeatedly failing (attempts>0) job
  const q = createLocalAlbumArtworkQueue({ filePath: ':memory:' });
  try {
    const dsId = randomUUID();
    const rZh = randomUUID();
    const rJp = randomUUID();
    const rev1 = createHash('sha256').update('rev-1').digest('hex');
    const keyFail = `directory-${createHash('sha256').update('failing').digest('hex')}`;
    const keyFresh = `directory-${createHash('sha256').update('fresh').digest('hex')}`;
    q.setMode(dsId, 'running');
    q.enqueue(dsId, [
      {
        rootId: rZh,
        albumKey: keyFail,
        editionId: null,
        representativeTrackId: randomUUID(),
        revision: rev1,
      },
      {
        rootId: rJp,
        albumKey: keyFresh,
        editionId: null,
        representativeTrackId: randomUUID(),
        revision: rev1,
      },
    ], 10);
    const first = q.claim(dsId, 1000);
    assert.equal(first?.request.albumKey, keyFail);
    assert.equal(first?.attempts, 1);
    // Re-queue failing job with not_before in the past (would previously starve album:fresh forever!)
    q.retry(first!, 1000);
    const second = q.claim(dsId, 1000);
    assert.equal(second?.request.albumKey, keyFresh, 'Fresh attempts=0 job MUST preempt retrying failing job');
    assert.equal(second?.attempts, 1);
  } finally {
    q.close();
  }

  // 2. Path metadata parser blocks 公演音源 / Track N / 古典 as artists while rescuing real parent artist
  const akb = inferMissingTrackMetadata({
    rootLabel: '日韩',
    rootPath: '/music/日韩',
    relativePath: 'AKB48/公演音源/01 Overture.flac',
    currentTitle: 'Overture',
  });
  assert.equal(akb?.artist, 'AKB48', 'Must skip 公演音源 folder and extract AKB48 as artist');

  const trackPrefix = inferMissingTrackMetadata({
    rootLabel: '华语',
    rootPath: '/music/华语',
    relativePath: 'Track 1 - 未命名歌曲.wav',
  });
  assert.notEqual(trackPrefix?.artist, 'Track 1', 'Must never fill Track N as artist');

  const classicalLeaf = inferMissingTrackMetadata({
    rootLabel: '古典',
    rootPath: '/music/古典',
    relativePath: 'DG111/CD24/01 Prelude.flac',
    currentTitle: 'Prelude',
  });
  assert.notEqual(classicalLeaf?.artist, '古典', 'Must never fill 古典 root label as artist');

  // 3. Word-boundary taxonomy & sub-genre consistency & V1 legacy_remap classical guard
  const posture = classifyTrackDualAxis({
    trackId: 't-posture',
    rootLabel: '古典',
    relativePath: 'Posture Of Light/01 Track.flac',
    title: 'Posture Of Light',
    artist: 'Some Artist',
    album: 'Posture Of Light',
  });
  assert.notEqual(posture?.primaryGenre, 'soundtrack_stage', 'Posture must NOT match ost');

  const alive = classifyTrackDualAxis({
    trackId: 't-alive',
    rootLabel: '欧美',
    relativePath: 'Eagles/Love Will Keep Us Alive/01 Love Will Keep Us Alive.flac',
    title: 'Love Will Keep Us Alive',
    artist: 'Eagles',
    album: 'Love Will Keep Us Alive',
  });
  assert.notEqual(alive?.primaryGenre, 'soundtrack_stage', 'Alive must NOT match live');

  const fayeVocal = classifyTrackDualAxis({
    trackId: 't-faye',
    rootLabel: '华语',
    relativePath: '王菲/1996-浮躁/01 暗涌.flac',
    title: '暗涌',
    artist: '王菲',
    album: '浮躁',
    acousticPrimaryGenre: '古典交响',
    acousticConfidence: 0.80,
  });
  assert.notEqual(fayeVocal?.primaryGenre, 'classical', '华语 vocal track with V1 legacy_remap classical must NOT become classical');

  // Verify every subgenre emitted by classifyTrackDualAxis belongs to GENRE_TAXONOMY for its primaryGenre
  const allowedByPrimary = new Map<string, Set<string>>(
    GENRE_TAXONOMY.map(g => [g.code, new Set(g.subGenres.map(s => s.code))]),
  );
  for (const sample of [
    { rootLabel: '日韩', relativePath: '椎名林檎/加爾基/01.flac', artist: '椎名林檎', album: '加爾基' },
    { rootLabel: '日韩', relativePath: 'DJ OKAWARI/Mirror/01.flac', artist: 'DJ OKAWARI', album: 'Mirror' },
    { rootLabel: '日韩', relativePath: '上原广美/Spark/01.flac', artist: '上原广美', album: 'Spark' },
    { rootLabel: '华语', relativePath: '赵雷/成都/01.flac', artist: '赵雷', album: '成都' },
  ]) {
    const res = classifyTrackDualAxis({ trackId: sample.relativePath, ...sample });
    assert.ok(res?.primaryGenre);
    const allowed = allowedByPrimary.get(res!.primaryGenre!);
    assert.ok(allowed);
    for (const sg of res!.subGenres) {
      assert.ok(allowed!.has(sg), `Sub-genre ${sg} must belong to primary ${res!.primaryGenre}`);
    }
  }

  // 4. CUE splitter tag sanitization & multi-disc filename collision guard
  const dirtyTag = `错爱情歌\r\n\t\x00\x1f\x7f${'A'.repeat(600)}`;
  const cleanTag = sanitizeCatalogTagText(dirtyTag);
  assert.equal(isLocalCatalogText(cleanTag), true, 'Sanitized tag MUST pass scanner isLocalCatalogText gate');
  assert.ok(cleanTag.length <= 480);

  const cd1Name = sanitizeTrackFileName(1, '皈依及发菩提心愿文', '.wav', 'CD1');
  const cd2Name = sanitizeTrackFileName(1, '皈依及发菩提心愿文', '.wav', 'CD2');
  assert.notEqual(cd1Name, cd2Name, 'Multi-disc tracks with identical track 01 title must not collide');
  assert.equal(cd1Name, 'CD1-01 皈依及发菩提心愿文.wav');
  assert.equal(cd2Name, 'CD2-01 皈依及发菩提心愿文.wav');

  // 5. End-to-end reversible hygiene-v7111 pass
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa7111-hygiene-'));
  try {
    const colDbPath = path.join(tmp, 'collection.v1.sqlite');
    const colDb = new DatabaseSync(colDbPath);
    colDb.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);

    const zhRoot = path.join(tmp, '华语');
    const jpRoot = path.join(tmp, '日韩');
    const euRoot = path.join(tmp, '欧美');
    await mkdir(path.join(jpRoot, 'AKB48/公演音源'), { recursive: true });
    await mkdir(path.join(zhRoot, 'Beyond/精选'), { recursive: true });
    await mkdir(path.join(zhRoot, '王菲/浮躁'), { recursive: true });
    await mkdir(path.join(euRoot, 'Eagles/Love Will Keep Us Alive'), { recursive: true });
    await mkdir(path.join(zhRoot, '周杰伦/范特西'), { recursive: true });

    await writeFile(path.join(jpRoot, 'AKB48/公演音源/01 Overture.flac'), Buffer.alloc(64));
    await writeFile(path.join(zhRoot, 'Beyond/精选/01 光辉岁月(国语版).flac'), Buffer.alloc(64));
    await writeFile(path.join(zhRoot, '王菲/浮躁/01 暗涌.flac'), Buffer.alloc(64));
    await writeFile(path.join(euRoot, 'Eagles/Love Will Keep Us Alive/01 Love Will Keep Us Alive.flac'), Buffer.alloc(64));
    await writeFile(path.join(zhRoot, '周杰伦/范特西/01 爱在西元前.flac'), Buffer.alloc(64));

    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-zh', JSON.stringify({ path: zhRoot, label: '华语' }));
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-jp', JSON.stringify({ path: jpRoot, label: '日韩' }));
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-eu', JSON.stringify({ path: euRoot, label: '欧美' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-zh', 'sr-zh', JSON.stringify({ label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-jp', 'sr-jp', JSON.stringify({ label: '日韩' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-eu', 'sr-eu', JSON.stringify({ label: '欧美' }));

    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a1', 'r-jp', 'AKB48/公演音源/01 Overture.flac', JSON.stringify({ size: 64 }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a2', 'r-zh', 'Beyond/精选/01 光辉岁月(国语版).flac', JSON.stringify({ size: 64 }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a3', 'r-zh', '王菲/浮躁/01 暗涌.flac', JSON.stringify({ size: 64 }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a4', 'r-eu', 'Eagles/Love Will Keep Us Alive/01 Love Will Keep Us Alive.flac', JSON.stringify({ size: 64 }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?)').run('a5', 'r-zh', '周杰伦/范特西/01 爱在西元前.flac', JSON.stringify({ size: 64 }));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t1', 'a1', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t2', 'a2', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t3', 'a3', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t4', 'a4', JSON.stringify({}));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t5', 'a5', JSON.stringify({}));

    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t1', JSON.stringify({ fields: { title: 'Overture', album: '公演音源' } }));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t2', JSON.stringify({ fields: { title: '光辉岁月(国语版)', artist: 'Beyond', album: '精选' } }));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t3', JSON.stringify({ fields: { title: '暗涌', artist: '王菲', album: '浮躁' } }));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t4', JSON.stringify({ fields: { title: 'Love Will Keep Us Alive', artist: 'Eagles', album: 'Love Will Keep Us Alive' } }));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t5', JSON.stringify({ fields: { title: '爱在西元前', artist: '周杰伦', album: '范特西' } }));
    colDb.close();

    const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
    try {
      // Seed historical polluted overlays + 1 manual override that must remain untouched
      store.applyOverlayBatch({
        action: 'seed-legacy',
        title: 'Seed Legacy',
        patches: [
          { trackId: 't1', artist: '公演音源', canonicalArtist: '公演音源', primaryGenre: 'rock', subGenres: ['indie_alternative', 'vocal_jazz'], genreSource: 'dir_prior', confidence: 0.8, ruleSource: 'missing-metadata' },
          { trackId: 't2', language: 'zh-yue', primaryGenre: 'rock', subGenres: ['classic_rock'], genreSource: 'dir_prior', confidence: 0.8, ruleSource: 'genre-dual-axis' },
          { trackId: 't3', language: 'zh-cmn', primaryGenre: 'classical', subGenres: ['symphony_orchestral'], genreSource: 'legacy_remap', confidence: 0.8, ruleSource: 'genre-dual-axis' },
          { trackId: 't4', language: 'en', primaryGenre: 'soundtrack_stage', subGenres: ['live_concert'], genreSource: 'dir_prior', confidence: 0.8, ruleSource: 'genre-dual-axis' },
          { trackId: 't5', language: 'zh-cmn', primaryGenre: 'classical', subGenres: ['solo_piano'], genreSource: 'manual', confidence: 1.0, ruleSource: 'manual' },
        ],
      });

      const svc = new LibraryGovernanceService({
        collectionDbPath: colDbPath,
        store,
        isSourceWriteEnabled: () => false,
      });

      // Trigger snapshot -> automatically runs reversible hygiene-v7111 pass once
      svc.getHealthReport(true);
      assert.equal(store.getSetting('metadata_hygiene_v7111_done'), '1');

      const ovs = store.getAllOverlays();
      assert.equal(ovs.get('t1')?.canonicalArtist, 'AKB48', 'Bad artist 公演音源 must heal to AKB48');
      assert.deepEqual(ovs.get('t1')?.subGenres, ['alt_indie_rock'], 'Non-canonical & cross-primary subGenres must be remapped/cleaned');
      assert.equal(ovs.get('t2')?.language, 'zh-cmn', 'Mandarin title in zh-yue must heal to zh-cmn');
      assert.notEqual(ovs.get('t3')?.primaryGenre, 'classical', '华语 vocal track legacy_remap -> classical must heal');
      assert.notEqual(ovs.get('t4')?.primaryGenre, 'soundtrack_stage', 'Alive dir_prior -> soundtrack_stage must heal');
      assert.equal(ovs.get('t5')?.primaryGenre, 'classical', 'Manual override must NEVER be modified');

      // Find the recorded hygiene-v7111 batch and verify one-click undo restores exact prior state!
      const batches = store.listBatches(10);
      const hygieneBatch = batches.find(b => b.action === 'hygiene-v7111');
      assert.ok(hygieneBatch, 'hygiene-v7111 must be recorded as a reversible batch');
      assert.equal(hygieneBatch!.affectedCount, 4);

      const undoRes = store.undoBatch(hygieneBatch!.batchId);
      assert.equal(undoRes.revertedCount, 4);
      const reverted = store.getAllOverlays();
      assert.equal(reverted.get('t1')?.canonicalArtist, '公演音源');
      assert.equal(reverted.get('t2')?.language, 'zh-yue');
      assert.equal(reverted.get('t3')?.primaryGenre, 'classical');
      assert.equal(reverted.get('t4')?.primaryGenre, 'soundtrack_stage');
    } finally {
      store.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Mousa 7.1.12: Artwork background exponentially backs off repeated source-unavailable replies instead of 30s infinite spin', async () => {
  const q = createLocalAlbumArtworkQueue({ filePath: ':memory:' });
  try {
    const dsId = randomUUID();
    const rootId = randomUUID();
    const srcRootId = randomUUID();
    const rev = createHash('sha256').update('rev-7112').digest('hex');
    const albumKey = `directory-${createHash('sha256').update('unavail-album').digest('hex')}`;
    const repId = randomUUID();
    q.setMode(dsId, 'running');
    q.enqueue(dsId, [{
      rootId,
      albumKey,
      editionId: null,
      representativeTrackId: repId,
      revision: rev,
    }], 10);

    // Simulate 5 prior attempts so the next claim is attempt #6 (> 5 threshold)
    for (let i = 0; i < 5; i += 1) {
      const c = q.claim(dsId, 1000);
      assert.ok(c);
      q.retry(c!, 1000);
    }

    const retries: number[] = [];
    const origRetry = q.retry.bind(q);
    q.retry = (claim, notBeforeMs) => {
      retries.push(notBeforeMs);
      return origRetry(claim, notBeforeMs);
    };

    const beforeMs = Date.now();
    const worker = createLocalAlbumArtworkBackground({
      datasetId: dsId,
      queue: q,
      assertCurrent() {},
      readRootViews: async () => [{
        root: { id: rootId, sourceRootId: srcRootId, revision: '1', role: 'library' },
        label: '华语',
        availability: 'ONLINE',
      }],
      readRevision: () => 'catalog-v7112',
      queryCandidates: async (query) => ({
        ...query,
        total: 0,
        hasMore: false,
        items: [],
      }),
      getArtwork: async (req) => ({ ...req, image: null, status: 'source-unavailable' }),
    });
    try {
      worker.start();
      const deadline = Date.now() + 3000;
      while (retries.length === 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(retries.length, 1, 'Attempt #6 must execute and be rescheduled');
      const delayMs = retries[0]! - beforeMs;
      assert.ok(delayMs >= 100_000, `Attempt #6 source-unavailable must exponentially back off (>=120s), got ${delayMs}ms`);
    } finally {
      await worker.close();
    }
  } finally {
    q.close();
  }
});

test('Mousa 7.1.13: fatalDrain must settle scanRead projections so active scans close cleanly instead of zombifying Core', async () => {
  const { port1, port2 } = new MessageChannel();
  const admission = createScanReadAdmission({ isBusy: () => false, concurrency: 2 });
  const datasetId = randomUUID();
  let releaseCalled = false;
  let closeCompleted = false;
  let scanTask: Promise<void> | undefined;

  const fakeWorker = Object.assign(new EventEmitter(), {
    postMessage: (msg: unknown) => port1.postMessage(msg),
    terminate: async () => 0,
  }) as unknown as Worker;
  port1.on('message', msg => fakeWorker.emit('message', msg));
  port1.once('close', () => fakeWorker.emit('exit', 0));
  port2.once('close', () => {
    port1.close();
  });

  attachDatasetOwnerWorkerPort(port2, {
    async prepare(_epoch, projection) {
      return {
        datasetId,
        commitBoot() {
          // Simulate an active scan job holding a scanRead permit and watching revocation
          scanTask = (async () => {
            const acquired = await projection.call('scanReadAcquire', {});
            assert.equal(acquired.status, 'granted');
            const obs = await projection.call('scanReadWatchRevocation', { permitId: acquired.permitId });
            assert.equal(obs.reason, 'admission-closed');
            const rel = await projection.call('scanReadRelease', { permitId: acquired.permitId });
            assert.equal(rel.released, true);
            releaseCalled = true;
          })();
        },
        async dispatch() { return {}; },
        async close(beforeConnectionClose) {
          await scanTask;
          await beforeConnectionClose?.();
          closeCompleted = true;
        },
        failureForError(id) {
          return { version: 1, id, ok: false, error: { code: 'INTERNAL_ERROR', message: 'fail' } };
        },
      };
    },
  });

  let fatalCount = 0;
  let ownerRef!: ReturnType<typeof createDatasetOwnerClient>;
  let drainPromise: Promise<void> | undefined;
  ownerRef = createDatasetOwnerClient({
    worker: fakeWorker,
    projection: (async (command, payload, ctx) => {
      const scope = { epoch: ctx.epoch, datasetId: ctx.datasetId! };
      if (command === 'scanReadAcquire') return admission.acquire(scope);
      if (command === 'scanReadWatchRevocation') return admission.watchRevocation(scope, (payload as { permitId: string }).permitId);
      if (command === 'scanReadRelease') return admission.release(scope, (payload as { permitId: string }).permitId);
      throw new Error(`unexpected projection ${command}`);
    }) as DatasetOwnerProjectionHandler,
    onFatal: () => {
      fatalCount++;
      admission.close();
      drainPromise = ownerRef.fatalDrain();
    },
  });

  await ownerRef.prepare();
  await ownerRef.commitBoot();
  // Wait until simulated scan holds the permit and has entered watchRevocation
  const deadline = Date.now() + 2000;
  while (admission.resourceCounts().watches === 0 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(admission.resourceCounts().permits, 1, 'Simulated scan must hold 1 permit');

  // Trigger client-side fatal('protocol-failure') while scan is mid-watchRevocation
  fakeWorker.emit('message', { version: 1, type: 'malformed-protocol-frame' });
  assert.equal(fatalCount, 1);
  assert.ok(drainPromise, 'onFatal must start fatalDrain');

  try {
    await Promise.race([
      drainPromise!,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('fatalDrain deadlocked!')), 3000)),
    ]);
    assert.equal(releaseCalled, true, 'Active scan must receive admission-closed and complete scanReadRelease');
    assert.equal(closeCompleted, true, 'domain.close() must finish cleanly');
    assert.equal(admission.resourceCounts().permits, 0, 'All scan permits must be released');
  } finally {
    port1.close();
    port2.close();
  }
});

test('Mousa 7.1.13: worker abandon() must always close port even when domain.close() rejects', async () => {
  const { port1, port2 } = new MessageChannel();
  const datasetId = randomUUID();
  let workerPortClosed = false;
  port2.once('close', () => { workerPortClosed = true; });

  attachDatasetOwnerWorkerPort(port2, {
    async prepare() {
      return {
        datasetId,
        commitBoot() {},
        async dispatch() { return {}; },
        async close() { throw new Error('simulated close error'); },
        failureForError(id) {
          return { version: 1, id, ok: false, error: { code: 'INTERNAL_ERROR', message: 'fail' } };
        },
      };
    },
  });

  const epoch = randomUUID();
  const prepared = new Promise<void>(resolve => {
    port1.once('message', () => resolve());
  });
  port1.postMessage({ version: 1, type: 'request', epoch, requestId: randomUUID(), sequence: 1, operation: 'prepare' });
  await prepared;

  // Send invalid sequence to trigger worker-side protocolFailure() -> abandon()
  port1.postMessage({ version: 1, type: 'request', epoch, requestId: randomUUID(), sequence: 99, operation: 'commitBoot' });

  const deadline = Date.now() + 2000;
  while (!workerPortClosed && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 15));
  }
  port1.close();
  assert.equal(workerPortClosed, true, 'abandon() must close worker port even if closeDomain() rejects');
});

test('Mousa 7.1.13: Daily35 stays frozen by default and rotates fresh tracks when refresh: true is requested', async () => {
  const store = new RecommendationsStore(':memory:');
  try {
    const tracks = Array.from({ length: 120 }, (_, idx) => ({
      trackId: `local-t-${idx + 1}`,
      assetId: `local-a-${idx + 1}`,
      title: `夜曲测试 ${idx + 1}`,
      artists: [`测试歌手 ${idx % 30}`],
      album: `测试专辑 ${Math.floor(idx / 4)}`,
      year: 1995 + (idx % 10),
      durationMs: 220_000 + idx * 500,
      audioFormat: 'FLAC',
      isCueSegment: false,
      playableDirect: true,
    }));
    const svc = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'local:test-7113',
      now: () => Date.parse('2026-12-10T04:00:00Z'),
      localCatalog: {
        findByArtists: (names, limit) => {
          const wanted = new Set(names);
          return tracks.filter(t => t.artists.some(a => wanted.has(a))).slice(0, limit);
        },
        findByDecade: (_years, exclude, limit) => tracks.filter(t => !t.artists.some(a => exclude.has(a))).slice(0, limit),
        sampleDeepCuts: (limit, seedHash) => {
          const out = [];
          const start = Math.abs(seedHash) % tracks.length;
          const stride = 7;
          for (let i = 0; i < Math.min(limit, tracks.length); i += 1) {
            out.push(tracks[(start + i * stride) % tracks.length]!);
          }
          return out;
        },
        listAllPlayableTracks: () => tracks,
      },
    });

    // Seed 1 active heart so Daily35 can generate
    await svc.toggleHeart({
      title: '测试红心曲',
      artists: ['测试歌手 0'],
      album: '红心专辑',
      sourceKind: 'local',
      sourceEntityId: 'seed-heart-1',
      liked: true,
    });

    const rev1a = await svc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop', skipExternalSync: true });
    const rev1b = await svc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop', skipExternalSync: true });
    assert.equal(rev1a.status, 'ready');
    assert.equal(rev1a.revision, 1);
    assert.equal(rev1b.revision, 1);
    assert.equal(rev1a.issueId, rev1b.issueId);
    assert.deepEqual(rev1a.items.map(i => i.recording.recordingId), rev1b.items.map(i => i.recording.recordingId), 'Default Daily35 must stay frozen');

    const rev2 = await svc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop', skipExternalSync: true, refresh: true });
    assert.equal(rev2.status, 'ready');
    assert.equal(rev2.issueId, rev1a.issueId, 'Explicit refresh must preserve issueId in-place');
    assert.equal(rev2.revision, 2, 'Explicit refresh must bump revision');
    const rev1Ids = new Set(rev1a.items.map(i => i.recording.recordingId));
    const freshCount = rev2.items.filter(i => !rev1Ids.has(i.recording.recordingId)).length;
    assert.ok(freshCount >= 20, `Explicit refresh must rotate in fresh tracks, got ${freshCount} new out of ${rev2.items.length}`);
  } finally {
    store.close();
  }
});

test('Mousa 7.1.15: Media Processing Center 6-stage autoPipeline runs sequentially, uses private-only artwork/lyrics, and arms cleanly after manual scan', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mousa7115-pipe-'));
  try {
    const order: string[] = [];
    let scanState: 'idle' | 'running' | 'completed' = 'running';
    let durationState: 'idle' | 'running' | 'completed' = 'idle';
    let loudnessState: 'idle' | 'running' | 'completed' = 'idle';
    let artworkState: 'idle' | 'running' | 'completed' = 'idle';
    let lyricsState: 'idle' | 'running' | 'completed' = 'idle';

    const mgr = new BackgroundEngineManager({
      dataDir: path.join(tmp, 'data'),
      modelsDir: path.join(tmp, 'models'),
      pipelinePollMs: 20,
      probes: {
        getLibraryScanStatus: () => ({ state: scanState }),
        runSafeAutoRules: async () => {
          order.push('rules-normalize');
          return { appliedTotal: 12, appliedRules: ['艺人合并 12 首'], summary: '已完成基础规则规整：艺人合并 12 首' };
        },
        getAutoPipelinePendingCounts: () => ({
          rulesPending: 12,
          durationMissing: 4,
          loudnessPending: 3,
          artworkMissing: 2,
          lyricsMissing: 5,
        }),
        getDurationScanStatus: () => ({ state: durationState, current: durationState === 'completed' ? 4 : 0, total: 4 }),
        controlDurationScan: async (action) => {
          if (action === 'start') {
            order.push('duration-scan');
            durationState = 'running';
            setTimeout(() => { durationState = 'completed'; }, 25);
            return true;
          }
          durationState = 'idle';
          return true;
        },
        getLoudnessScanStatus: () => ({ state: loudnessState, current: loudnessState === 'completed' ? 3 : 0, total: 3 }),
        controlLoudnessScan: async (action) => {
          if (action === 'start') {
            order.push('loudness-scan');
            loudnessState = 'running';
            setTimeout(() => { loudnessState = 'completed'; }, 25);
            return true;
          }
          loudnessState = 'idle';
          return true;
        },
        getArtworkQueueStatus: () => ({ state: artworkState, current: artworkState === 'completed' ? 2 : 0, total: 2 }),
        startPrivateArtworkBatch: () => {
          order.push('artwork-batch-private');
          artworkState = 'running';
          setTimeout(() => { artworkState = 'completed'; }, 25);
          return true;
        },
        controlArtworkQueue: async () => { artworkState = 'idle'; return true; },
        getLyricsBatchStatus: () => ({ state: lyricsState, current: lyricsState === 'completed' ? 5 : 0, total: 5 }),
        startPrivateLyricsBatch: () => {
          order.push('lyrics-batch-private');
          lyricsState = 'running';
          setTimeout(() => { lyricsState = 'completed'; }, 25);
          return true;
        },
        controlLyricsBatch: async () => { lyricsState = 'idle'; return true; },
      },
    });

    // 1. Arm after manual scan: stays armed while scan is running, then fires automatically once scan completes
    const armed = await mgr.controlAutoPipeline('arm-after-scan');
    assert.equal(armed.ok, true);
    assert.equal(mgr.getSnapshot().autoPipeline?.state, 'armed_after_scan');
    await new Promise(r => setTimeout(r, 70));
    assert.equal(order.length, 0, 'Must NOT start pipeline before manual scan finishes');

    // Finish manual scan -> auto-triggers all 6 stages in order (acoustic-index skipped cleanly because model not installed)
    scanState = 'completed';
    const deadline = Date.now() + 4_000;
    while (mgr.getSnapshot().autoPipeline?.state !== 'completed' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }

    const snap = mgr.getSnapshot();
    assert.equal(snap.autoPipeline?.state, 'completed');
    assert.equal(snap.autoPipeline?.trigger, 'post-scan');
    assert.equal(snap.autoPipeline?.completedStages, 5);
    assert.match(snap.autoPipeline!.summary,/跳过 3 步/u);
    assert.deepEqual(order, [
      'rules-normalize',
      'duration-scan',
      'loudness-scan',
      'artwork-batch-private',
      'lyrics-batch-private',
    ]);
    const acousticStage = snap.autoPipeline?.stages.find(s => s.id === 'acoustic-index');
    assert.equal(acousticStage?.state, 'skipped', 'Missing CLAP model skips cleanly instead of failing pipeline');

    // 2. Verify stop cancels cleanly mid-stage
    durationState = 'idle';
    let stopCalled = false;
    const mgr2 = new BackgroundEngineManager({
      dataDir: path.join(tmp, 'data2'),
      modelsDir: path.join(tmp, 'models2'),
      pipelinePollMs: 20,
      probes: {
        runSafeAutoRules: () => ({ appliedTotal: 0, appliedRules: [], summary: 'ok' }),
        getAutoPipelinePendingCounts: () => ({ rulesPending: 0, durationMissing: 10, loudnessPending: 0, artworkMissing: 0, lyricsMissing: 0 }),
        getDurationScanStatus: () => ({ state: durationState }),
        controlDurationScan: async (action) => {
          if (action === 'start') { durationState = 'running'; return true; }
          if (action === 'stop') { stopCalled = true; durationState = 'idle'; return true; }
          return false;
        },
      },
    });
    await mgr2.controlAutoPipeline('start');
    await new Promise(r => setTimeout(r, 50));
    assert.equal(mgr2.getSnapshot().autoPipeline?.state, 'running');
    const stopped = await mgr2.controlAutoPipeline('stop');
    assert.equal(stopped.ok, true);
    assert.equal(stopCalled, true);
    assert.equal(mgr2.getSnapshot().autoPipeline?.state, 'stopped');

    mgr.dispose();
    mgr2.dispose();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});


test('流派浏览独立预热，增量修订、撤销、重新启动和停用根均不能复用错误统计',async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'mousa-721-genre-'));
  const collectionDbPath=path.join(folder,'collection.sqlite');
  const catalog=new DatabaseSync(collectionDbPath);
  const store=new LibraryGovernanceStore(path.join(folder,'governance.sqlite'));
  const make=()=>new LibraryGovernanceService({collectionDbPath,store,isSourceWriteEnabled:()=>false});
  const svc=make();
  let next:LibraryGovernanceService|undefined;
  try {
    catalog.exec([
      'CREATE TABLE source_roots(id TEXT PRIMARY KEY,data TEXT)',
      'CREATE TABLE local_catalog_roots(id TEXT PRIMARY KEY,source_root_id TEXT,data TEXT)',
      'CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY,root_id TEXT,relative TEXT,data TEXT)',
      'CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY,asset_id TEXT,data TEXT)',
      'CREATE TABLE local_catalog_observations(track_id TEXT,data TEXT)',
      'CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY,data TEXT)',
    ].join(';'));
    catalog.prepare("INSERT INTO source_roots VALUES('s',?)").run(JSON.stringify({path:folder,authorized:true}));
    catalog.prepare("INSERT INTO local_catalog_roots VALUES('r','s',?)").run(JSON.stringify({label:'华语'}));
    const add=(id:string,title:string,genre:string,year:string)=>{
      catalog.prepare("INSERT INTO local_catalog_assets VALUES(?,'r',?,'{}')").run(id,'同目录/'+id+'.flac');
      catalog.prepare("INSERT INTO local_catalog_tracks VALUES(?,?,'{}')").run(id,id);
      catalog.prepare("INSERT INTO local_catalog_observations VALUES(?,?)").run(id,JSON.stringify({fields:{
        title,artist:'远行乐队',album:'春末的下午',year,genres:genre?[genre]:[],
      }}));
    };
    add('1','春风','Jazz','2001');add('2','风景','Jazz','2001');
    add('3','归来','','2001');add('4','再版','','2008');
    const sync=svc as unknown as {getSnapshot:()=>never};
    sync.getSnapshot=()=>{throw Error('不应触发整库治理')};
    const [f,g]=await Promise.all([svc.readGenreFacets(),svc.readGenreFacets()]);
    assert.equal(f.totalClassified,3);
    assert.equal(g.totalUnclassified,1);
    const first=svc.listTracksByFacet({primaryGenre:'jazz',limit:1});
    assert.equal(first.total,3);
    assert.equal(first.items.length,1);
    assert.equal(svc.listTracksByFacet({primaryGenre:'unclassified'}).items[0]?.trackId,'4');
    assert.ok(store.getSetting('genre_summary_v721'));
    store.upsertDurations([{assetId:'1',relative:'同目录/1.flac',durationMs:120000,scannedAt:1}]);
    assert.equal(svc.listTracksByFacet({primaryGenre:'jazz',limit:1}).items[0]?.durationMs,120000);
    const edit=store.applyOverlayBatch({action:'manual',title:'人工确认',patches:[
      {trackId:'1',primaryGenre:'rock',genreSource:'manual',ruleSource:'manual-genre-batch',confidence:1}]});
    const edited=svc.listTracksByFacet({primaryGenre:'jazz'});
    assert.notEqual(edited.revision,first.revision);
    assert.equal(edited.total,1);
    assert.equal((await svc.readGenreFacets()).totalUnclassified,2);
    store.undoBatch(edit.batchId);
    assert.equal((await svc.readGenreFacets()).totalClassified,3);
    next=make();
    const restored=await next.readGenreFacets();
    assert.equal(restored.totalClassified,3);
    await next.prepareGenreBrowser();
    add('5','新曲','Rock','2008');
    assert.equal((await next.readGenreFacets()).totalClassified,4);
    catalog.prepare("UPDATE source_roots SET data=? WHERE id='s'").run(JSON.stringify({path:folder,authorized:false}));
    const removed=await next.readGenreFacets();
    assert.equal(removed.totalClassified+removed.totalUnclassified,0);
    assert.equal(next.listTracksByFacet({}).total,0);
  } finally {
    await next?.shutdown();await svc.shutdown();store.close();catalog.close();
    await rm(folder,{recursive:true,force:true});
  }
});

test('相同资料在流派页与推荐中使用相同优先级，目录提示不能压过已核实的在线记录',()=>{
  const item={trackId:'1',rootLabel:'爵士',relativePath:'Jazz/Album/01.flac',
    existingOverlay:{primaryGenre:'pop',genreSource:'online_db'}};
  assert.equal(classifyTrackDualAxis(item)?.primaryGenre,'pop');
  assert.equal(classifyTrackDualAxis({...item,embeddedGenres:['Jazz']})?.primaryGenre,'jazz');
  assert.equal(classifyTrackDualAxis({...item,embeddedGenres:['Jazz'],existingOverlay:{primaryGenre:'rock',genreSource:'manual'}})?.primaryGenre,'rock');
});

test('多语言标签按词组判别，地区、广告和模糊发行用语不能代替流派',async()=>{
  const {normalizeRawGenreList: tags}=await import('@music-bridge/contracts');
  for (const [text,genre] of [
    ['ポップス','pop'],['ロック','rock'],['D_R&B','rnb_soul_blues'],['アニメ','soundtrack_stage'],
    ['Musique de chambre','classical'],['Klassiek','classical'],['傳統音樂','folk_country_world'],
    ['재즈','jazz'],['힙합','hiphop_rap'],['ニューエイジ','instrumental_newage_electronic'],
    ['Música electrónica','instrumental_newage_electronic'],['джаЗ','jazz'],
  ] as const) {
    assert.equal(tags([text])?.primaryGenre,genre,text);
    assert.equal(tags([text])?.language,undefined,text);
  }
  for (const input of ['English','Asie','Musiques du monde, Asie','Live','Hi-Res','www.pop.example','Jazz交流群','Piano','ポップ制作部']) {
    assert.equal(tags([input])?.primaryGenre,undefined,input);
  }
});

test('同版三首一致才能在少数标签下补主流派，不串再版、混合专辑和同曲重复',async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'mousa-support-'));
  const store=new LibraryGovernanceStore(path.join(folder,'db.sqlite'));
  const svc=new LibraryGovernanceService({collectionDbPath:':memory:',store});
  try {
    const evaluate=(mode:string)=>{
      const tracks=Array.from({length:9},(_,i)=>({
        trackId:String(i),rootId:'one',relative:'CD/'+i+'.flac',dirKey:'one/CD',
        rawTitle:mode==='重复'?'春风':('春风日记'+i),rawArtist:'夏日乐团',rawAlbum:mode==='选集'?'全新精选':'初夏',
        rawYear:mode==='再版' && i>2 ? 2024:2001,
        rawGenres:i<3 ? [(mode==='冲突'&&i===1)?'Rock':'Jazz'] : [],
      }));
      const helper=svc as unknown as {genreDecisions:(t:unknown,o:Map<string,unknown>,r:Map<string,unknown>)=>
        Iterable<{item:{t:{trackId:string}},res?:{primaryGenre?:string,source?:string}}>};
      const entries=[...helper.genreDecisions(tracks,new Map(),new Map())];
      return entries.find(v=>v.item.t.trackId==='8')?.res;
    };
    assert.equal(evaluate('同版')?.primaryGenre,'jazz');
    assert.equal(evaluate('同版')?.source,'album_evidence');
    for (const mode of ['再版','重复','冲突','选集']) assert.equal(evaluate(mode)?.primaryGenre,undefined);
  } finally {await svc.shutdown();store.close();await rm(folder,{recursive:true,force:true});}
});

test('旁证必须对应当前原件修订和资料身份，错误流派及不合格分值不能进入浏览',async()=>{
  const {loadFileEvidence,evidenceFor,matchingStyle}=await import('../src/governance/catalog-evidence.js');
  const root=await mkdtemp(path.join(os.tmpdir(),'mousa-evidence-'));
  try {
    const db=new DatabaseSync(path.join(root,'library-genre-evidence.v2.sqlite'));
    try {
      db.exec("create table genre_evidence(track,asset,revision,genres,has_lyrics,has_art);create table style_support_v1(track,asset,revision,root,relative,observation,identity,genre,source,confidence)");
      for (const [id,genre,score,revision] of [['ok','rock',0.8,'1'],['bad','other',0.8,'1'],['low','pop',0.2,'1'],['old','pop',0.8,'0']] as const) {
        db.prepare("insert into genre_evidence values(?,'a','1','[]',0,1)").run(id);
        db.prepare("insert into style_support_v1 values(?,'a',?,'root','song.flac',1,'[null,null,null,null,null,null]',?,'clap_coreml',?)").run(id,revision,genre,score);
      }
    } finally {db.close();}
    const items=loadFileEvidence(path.join(root,'governance.sqlite'));
    const hit=evidenceFor(items,'ok','a','1');
    assert.equal(matchingStyle(hit?.style)?.primaryGenre,'rock');
    assert.equal(evidenceFor(items,'ok','a','2'),undefined);
    assert.equal(matchingStyle(hit?.style,{editionLabel:'再版'} as never),undefined);
    for (const id of ['bad','low','old']) {assert.equal(items.get(id)?.style,undefined);assert.equal(items.get(id)?.embeddedArt,true);}
  } finally {await rm(root,{recursive:true,force:true});}
});

test('声学判断按类别校准，隔离旧向量、参考曲、低一致率及损坏数据',async()=>{
  const {loadFileEvidence}=await import('../src/governance/catalog-evidence.js');
  const {createHash}=await import('node:crypto');
  const root=await mkdtemp(path.join(os.tmpdir(),'mousa-calibration-'));
  try {
    const db=new DatabaseSync(path.join(root,'library-genre-evidence.v2.sqlite'));
    const vector=Buffer.alloc(1024,1);
    const digest=createHash('sha256').update(vector).digest('hex');
    try {
      db.exec(`
        create table genre_evidence(track,asset,revision,genres,has_lyrics,has_art);
        create table acoustic_decisions_v1(track,asset,revision,root,relative,observation,identity,genre,confidence,generation,digest);
        create table acoustic_vectors_v1(track,asset,revision,generation,purpose,vector);
        create table acoustic_validation_v1(genre,tested,agree,generation);
        insert into acoustic_validation_v1 values ('jazz',50,47,'v'),('rock',50,46,'v'),('pop',100,97,'v'),('classical',49,49,'v');
      `);
      for (const id of ['jazz','rock','pop','classical','损坏','旧版','参考曲','不同批次']) {
        db.prepare("insert into genre_evidence values(?,'a','1','[]',1,1)").run(id);
        db.prepare("insert into acoustic_vectors_v1 values(?,'a',?,?,?,?)")
          .run(id,id==='旧版'?'0':'1',id==='不同批次'?'w':'v',id==='参考曲'?'reference':'target',vector);
        db.prepare("insert into acoustic_decisions_v1 values(?,'a','1','库','歌.flac',1,'[]',?,0.78,'v',?)")
          .run(id,/^[a-z]+$/.test(id)?id:'jazz',id==='损坏'?'invalid':digest);
      }
    } finally {db.close();}
    const rows=loadFileEvidence(path.join(root,'governance.sqlite'));
    assert.equal(rows.size,8);
    for (const [id,file] of rows) {
      assert.equal(file.style?.primaryGenre,id==='jazz'?'jazz':undefined,id);
      assert.equal(file.embeddedLyrics,true);
    }
  } finally {await rm(root,{recursive:true,force:true});}
});
