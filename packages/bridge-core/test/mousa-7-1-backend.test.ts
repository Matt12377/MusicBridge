import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  inferEditionAndClassification,
  LibraryGovernanceStore,
  probeSacdIsoFile,
} from '../src/governance/index.js';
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
} from '../src/collection/dataset-owner-protocol.js';
import { buildHostWorkerPresets } from '@music-bridge/contracts';
import { AudioLoudnessStore, LoudnessBackgroundScanner } from '../src/audio-engine/loudness-store.js';
import type { AudioEngineProcess } from '../src/audio-engine/engine-process.js';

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
    assert.equal(initial.tasks.length, 9);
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

    const syncedLrc = '[00:05.00]愁绪挥不去苦闷散不去\n[00:10.50]为何我心一片空虚\n';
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
      assert.equal(snap!.lines.length, 2);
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
    assert.ok(snap.hostCpuCores >= 1);
    assert.ok(snap.hostMemoryGb >= 1);
    assert.ok(snap.availableWorkerPresets.length >= 2);
    assert.equal(snap.effectiveWorkers, mgr.getEffectiveWorkerCount());

    // Switching to turbo without explicit maxWorkers boosts to top preset
    const topPreset = snap.availableWorkerPresets[snap.availableWorkerPresets.length - 1]!;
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
