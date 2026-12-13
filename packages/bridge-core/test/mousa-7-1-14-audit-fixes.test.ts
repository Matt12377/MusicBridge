import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDefaultAudioDspConfig, type TrackSummary } from '@music-bridge/contracts';
import type { NeteasePort } from '../src/netease/types.js';
import { MousaDaily35Service } from '../src/recommendations/service.js';
import { RecommendationsStore } from '../src/recommendations/store.js';
import { buildSmartPlaylistDraft } from '../src/smart-playlist/engine.js';
import {
  LibraryGovernanceService,
  LibraryGovernanceStore,
} from '../src/governance/index.js';
import { AudioDspStore } from '../src/audio-engine/dsp-store.js';
import { BackgroundEngineManager } from '../src/background-engines/manager.js';
import { createLocalAlbumArtworkQueue } from '../src/collection/local-album-browser/artwork-background-queue.js';
import { createLocalAlbumArtworkBackground } from '../src/collection/local-album-browser/artwork-background.js';

function makeSineWav(durationSec: number, sampleRate: number, freqHz: number): Buffer {
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const totalSamples = Math.floor(durationSec * sampleRate);
  const dataSize = totalSamples * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < totalSamples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 16000);
    const off = 44 + i * blockAlign;
    buf.writeInt16LE(sample, off);
    buf.writeInt16LE(sample, off + 2);
  }
  return buf;
}

function makeDualToneWholeDiscWav(sampleRate = 44100, seg1Sec = 12, seg2Sec = 12): Buffer {
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const s1 = Math.floor(seg1Sec * sampleRate);
  const s2 = Math.floor(seg2Sec * sampleRate);
  const totalSamples = s1 + s2;
  const dataSize = totalSamples * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < totalSamples; i += 1) {
    const isSeg2 = i >= s1;
    // Distinct acoustic profiles: Segment 1 = low bass 110 Hz sine; Segment 2 = bright chord + impulses
    const t = i / sampleRate;
    const raw = isSeg2
      ? 0.4 * Math.sin(2 * Math.PI * 1760 * t) + 0.3 * Math.sin(2 * Math.PI * 3520 * t) + ((i % 4410) < 200 ? 0.25 : -0.1)
      : 0.7 * Math.sin(2 * Math.PI * 110 * t);
    const clamped = Math.max(-0.95, Math.min(0.95, raw));
    const sample = Math.round(clamped * 24000);
    const off = 44 + i * blockAlign;
    buf.writeInt16LE(sample, off);
    buf.writeInt16LE(sample, off + 2);
  }
  return buf;
}

test('F01: syncHearts paginates past 500 items and NEVER unhearts tail items on truncated pagination', async () => {
  const store = new RecommendationsStore(':memory:');
  const all650: TrackSummary[] = Array.from({ length: 650 }, (_, idx) => ({
    id: `ne-${idx + 1}`,
    title: `Song ${idx + 1}`,
    artists: [`Artist ${idx % 15}`],
    album: `Album ${idx % 20}`,
    durationMs: 210_000,
  }));

  let truncateAfterPage2 = false;
  const fakeNetease = {
    configured: true,
    async getLikedTracks(params?: { offset?: number; limit?: number }) {
      const offset = params?.offset ?? 0;
      const limit = params?.limit ?? 100;
      if (truncateAfterPage2 && offset >= 200) {
        // Provider claims hasMore=true yet yields empty page -> incomplete snapshot!
        return { items: [], total: all650.length, offset, limit, hasMore: true };
      }
      const slice = all650.slice(offset, offset + limit);
      return {
        items: slice,
        total: all650.length,
        offset,
        limit,
        hasMore: offset + slice.length < all650.length,
      };
    },
  } as unknown as NeteasePort;

  const service = new MousaDaily35Service({
    store,
    netease: fakeNetease,
    getAccountDomain: () => 'u-f01',
    now: () => 1_750_000_000_000,
  });

  // 1. Full 650-track sync across 7 pages MUST keep all 650 items active (no 500-item cliff!)
  const first = await service.syncExternalHearts({ accountDomain: 'u-f01', force: true });
  assert.equal(first.totalActive, 650);

  // 2. Subsequent truncated sync MUST NOT mark items #201..#650 as removed!
  truncateAfterPage2 = true;
  const second = await service.syncExternalHearts({ accountDomain: 'u-f01', force: true });
  assert.equal(second.totalActive, 650);

  store.close();
});

test('F03: Smart playlist enforces strict FLAC/lossless format filter and word-boundary live matching', () => {
  const candidates = [
    {
      recordingId: 'r-mp3-alive',
      trackId: 't-mp3-alive',
      workKey: 'wk:stayalive',
      title: 'Stay Alive',
      artist: 'Studio Singer',
      canonicalArtist: 'Studio Singer',
      album: 'Midnight Studio',
      audioFormat: 'MP3',
      bitDepth: 16,
      sampleRate: 44100,
      language: 'en' as const,
      primaryGenre: 'pop' as const,
    },
    {
      recordingId: 'r-wav-studio',
      trackId: 't-wav-studio',
      workKey: 'wk:purewav',
      title: 'Blue Note',
      artist: 'Jazz Quartet',
      canonicalArtist: 'Jazz Quartet',
      album: 'Sessions',
      audioFormat: 'WAV',
      bitDepth: 16,
      sampleRate: 44100,
      language: 'en' as const,
      primaryGenre: 'jazz' as const,
    },
    {
      recordingId: 'r-flac-live',
      trackId: 't-flac-live',
      workKey: 'wk:hotelcal',
      title: 'Hotel California (Live)',
      artist: 'Eagles',
      canonicalArtist: 'Eagles',
      album: 'Hell Freezes Over',
      audioFormat: 'FLAC',
      bitDepth: 24,
      sampleRate: 96000,
      language: 'en' as const,
      primaryGenre: 'rock' as const,
    },
  ];

  // "FLAC 歌单" MUST exclude MP3 and WAV, keep only FLAC
  const flacDraft = buildSmartPlaylistDraft('FLAC 歌单', { candidates });
  assert.deepEqual(
    flacDraft.tracks.map(t => t.trackId),
    ['t-flac-live'],
  );

  // "无损歌单" MUST exclude MP3, keep FLAC + WAV
  const losslessDraft = buildSmartPlaylistDraft('无损歌单', { candidates });
  assert.equal(losslessDraft.tracks.some(t => t.trackId === 't-mp3-alive'), false);
  assert.equal(losslessDraft.tracks.length, 2);

  // "live 歌单" MUST NOT match "Stay Alive" (substring), MUST match "(Live)"
  const liveDraft = buildSmartPlaylistDraft('live 歌单', { candidates });
  assert.deepEqual(
    liveDraft.tracks.map(t => t.trackId),
    ['t-flac-live'],
  );
});

test('GV01: Governance undo performs field-level diff and preserves later manual edits', () => {
  const store = new LibraryGovernanceStore(':memory:');
  try {
    // Batch 1 sets language='ja'
    const b1 = store.applyOverlayBatch({
      action: 'batch-language',
      title: '批量补全语种',
      patches: [{ trackId: 'trk-1', language: 'ja', confidence: 0.9, ruleSource: 'auto-lang' }],
    });
    // Batch 2 (later manual edit) sets artist='中岛美雪' on the SAME track
    store.applyOverlayBatch({
      action: 'manual-edit',
      title: '手工修订艺人',
      patches: [{ trackId: 'trk-1', artist: '中岛美雪', canonicalArtist: '中岛美雪', confidence: 1.0, ruleSource: 'manual-edit' }],
    });

    const preview = store.previewUndoBatch(b1.batchId);
    assert.equal(preview.revertibleCount, 1);
    assert.deepEqual(preview.items[0]?.revertedFields, ['language']);
    assert.deepEqual(preview.items[0]?.preservedConflictFields, []);

    const undone = store.undoBatch(b1.batchId);
    assert.equal(undone.revertedCount, 1);

    const after = store.getAllOverlays().get('trk-1');
    assert.ok(after, 'Overlay row MUST stay because later manual artist edit still lives on it');
    assert.equal(after.language, undefined, 'Batch 1 language MUST be reverted');
    assert.equal(after.artist, '中岛美雪', 'Later manual artist edit MUST be preserved!');

    // Also verify field-level conflict protection when Batch 4 overwrites the SAME field as Batch 3
    const b3 = store.applyOverlayBatch({
      action: 'batch-language',
      title: '旧语种批次',
      patches: [{ trackId: 'trk-2', language: 'ja', confidence: 0.85, ruleSource: 'auto' }],
    });
    store.applyOverlayBatch({
      action: 'manual-edit',
      title: '人工改为国语',
      patches: [{ trackId: 'trk-2', language: 'zh-cmn', confidence: 1.0, ruleSource: 'manual-edit' }],
    });
    const undone3 = store.undoBatch(b3.batchId);
    assert.equal(undone3.preservedConflictCount, 1);
    assert.equal(store.getAllOverlays().get('trk-2')?.language, 'zh-cmn', 'Conflicting later manual edit MUST win');
  } finally {
    store.close();
  }
});

test('GV02: CUE split with 3 pre-existing 0-byte targets MUST NOT mark whole disc as master', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gv02-'));
  try {
    const rootDir = path.join(tmp, '华语');
    const albumDir = path.join(rootDir, '测试歌手', '2001-测试专辑');
    fs.mkdirSync(albumDir, { recursive: true });

    const wavName = 'CDImage.wav';
    const cueName = 'CDImage.cue';
    fs.writeFileSync(path.join(albumDir, wavName), makeSineWav(9, 44100, 440));
    fs.writeFileSync(
      path.join(albumDir, cueName),
      [
        'PERFORMER "测试歌手"',
        'TITLE "测试专辑"',
        `FILE "${wavName}" WAVE`,
        '  TRACK 01 AUDIO',
        '    TITLE "曲目一"',
        '    INDEX 01 00:00:00',
        '  TRACK 02 AUDIO',
        '    TITLE "曲目二"',
        '    INDEX 01 00:03:00',
        '  TRACK 03 AUDIO',
        '    TITLE "曲目三"',
        '    INDEX 01 00:06:00',
      ].join('\n'),
      'utf8',
    );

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
      CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
      CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
    `);
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ path: rootDir, authorized: true, label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('root-1', 'sr-1', JSON.stringify({ label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a-1', 'root-1', 'sr-1', '测试歌手/2001-测试专辑/CDImage.wav', '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-whole', 'a-1', '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('obs-1', 't-whole', JSON.stringify({ fields: { title: 'CDImage', artist: '测试歌手', album: '测试专辑', durationMs: 9000 } }));
    for (let i = 0; i < 3; i += 1) {
      colDb.prepare('INSERT INTO local_cue_tracks VALUES (?, ?, ?, ?)').run('cue-1', i, 'a-1', '{}');
    }
    colDb.close();

    const store = new LibraryGovernanceStore(govDbPath);
    const service = new LibraryGovernanceService({
      store,
      collectionDbPath,
      isSourceWriteEnabled: () => true,
    });

    const preview = await service.previewCueSplit('t-whole');
    assert.equal(preview.totalTracks, 3);
    // Pre-create 3 zero-byte stub files matching exact planned split output names
    for (const tr of preview.tracks) {
      fs.writeFileSync(path.join(albumDir, tr.outputFileName), Buffer.alloc(0));
    }

    const receipt = await service.splitWholeDisc({ trackId: 't-whole', markAsMaster: true });
    assert.equal(receipt.createdFiles.length, 0);
    assert.equal(receipt.skippedExisting.length, 0);
    assert.equal(receipt.invalidExisting?.length, 3);
    assert.equal(receipt.markedAsMaster, false, 'Whole disc MUST NOT be marked master when existing split targets are 0-byte invalid files');
    assert.notEqual(store.getAllOverlays().get('t-whole')?.role, 'whole_disc_master');

    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GV03 & GV04: Unreadable dir does not persist empty LRC cache; empty library does not mark hygiene done', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gv0304-'));
  try {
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
      CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
      CREATE TABLE local_scan_file_state (library_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(library_root_id, relative));
    `);

    const store1 = new LibraryGovernanceStore(govDbPath);
    const svc1 = new LibraryGovernanceService({ store: store1, collectionDbPath });
    // GV04: Read health on completely empty library -> hygiene done flag MUST remain unset!
    svc1.getHealthReport(true);
    assert.notEqual(store1.getSetting('metadata_hygiene_v7111_done'), '1');

    // GV03: Add track pointing to a NOT-YET-MOUNTED directory -> scan fails to read dir
    const rootDir = path.join(tmp, 'nas-unmounted');
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-1', JSON.stringify({ path: rootDir, authorized: true, label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('root-1', 'sr-1', JSON.stringify({ label: '华语' }));
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a-1', 'root-1', 'sr-1', '歌手/专辑/01 测试.flac', '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-1', 'a-1', '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('obs-1', 't-1', JSON.stringify({ fields: { title: '测试', artist: '歌手', album: '专辑' } }));
    colDb.close();

    svc1.getHealthReport(true);
    // Persisted dir_lrc_index MUST NOT contain an empty record for the unreadable directory!
    assert.equal(store1.getAllDirLrcIndex().size, 0);
    store1.close();

    // Now mount the directory with a real .lrc file and reopen service cleanly
    const albumDir = path.join(rootDir, '歌手', '专辑');
    fs.mkdirSync(albumDir, { recursive: true });
    fs.writeFileSync(path.join(albumDir, '01 测试.lrc'), '[00:01.00]Hello\n', 'utf8');

    const store2 = new LibraryGovernanceStore(govDbPath);
    const svc2 = new LibraryGovernanceService({ store: store2, collectionDbPath });
    const report2 = svc2.getHealthReport(true);
    assert.equal(report2.lyricsLocalLrcCount, 1, 'Recovered .lrc MUST be detected after mount recovery & restart');
    store2.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AC04: AudioDspStore persists preAuditionBackup and recovers cleanly on restart after simulated crash', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-ac04-'));
  try {
    const store1 = new AudioDspStore(tmp);
    const original = createDefaultAudioDspConfig();
    original.output.softwareVolumeDb = -6;
    store1.updateConfig(original);

    // Simulate entering temporary audition (backup saved + audition overlay written)
    store1.setPreAuditionBackup(store1.getConfig());
    const duringAudition = store1.getConfig();
    duringAudition.output.softwareVolumeDb = -24;
    duringAudition.roomCorrection = {
      enabled: true,
      bypassed: false,
      bypassReason: null,
      mode: 'temporary_audition',
      bindingId: null,
      candidateId: 'cand-1',
      designDigest: 'design-digest-12345678',
      executionDigestsByRate: { '48000': 'exec-digest-12345678' },
      fixedHeadroomDb: -3,
      leftBands: [],
      rightBands: [],
      verificationScope: 'none',
    };
    store1.updateConfig(duringAudition);

    // Simulate process crash & restart by constructing a brand-new AudioDspStore
    const store2 = new AudioDspStore(tmp);
    const recovered = store2.getConfig();
    assert.equal(recovered.roomCorrection, undefined, 'Leaked temporary_audition MUST be stripped on reboot');
    assert.equal(recovered.output.softwareVolumeDb, -24, 'Crash recovery MUST keep lower safer volume (-24 dB <= -6 dB)');
    assert.equal(store2.getPreAuditionBackup(), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BG01: BackgroundEngineManager sends real SIGSTOP on acoustics measurement yield and resumes via SIGCONT', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-bg01-'));
  const modelDir = path.join(tmp, 'models', 'clap-music-speech-fp16-v1');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'audio.bin'), Buffer.alloc(64));
  fs.writeFileSync(
    path.join(modelDir, 'manifest.json'),
    JSON.stringify({
      modelId: 'clap-music-speech-fp16-v1',
      hasAudioTower: true,
      hasTextTower: false,
      audioTowerFile: 'audio.bin',
    }),
  );

  // Synthetic worker script that ticks 1..8 every 120ms and prints JSON progress lines
  const workerScript = path.join(tmp, 'fake-worker.sh');
  fs.writeFileSync(
    workerScript,
    `#!/bin/sh
i=1
while [ "$i" -le 8 ]; do
  echo "{\\"type\\":\\"progress\\",\\"current\\":$i,\\"total\\":8,\\"rate\\":4}"
  i=$((i + 1))
  sleep 0.12
done
echo "{\\"type\\":\\"done\\",\\"indexed\\":8,\\"total\\":8}"
`,
    { mode: 0o755 },
  );

  let acousticsActive = false;
  let playing = false;
  const mgr = new BackgroundEngineManager({
    dataDir: path.join(tmp, 'data'),
    modelsDir: path.join(tmp, 'models'),
    workerBinaryPath: workerScript,
    probes: {
      isAcousticsMeasurementActive: () => acousticsActive,
      isMediaBusy: () => playing,
      getTotalCatalogTracks: () => 8,
      getPendingAcousticTrackCount: () => 8,
    },
  });

  try {
    const startRes = await mgr.triggerIncrementalIndex();
    assert.equal(startRes.started, true);
    await new Promise(r => setTimeout(r, 200));

    // Flip acoustics measurement active -> manager MUST actually SIGSTOP worker so progress freezes!
    acousticsActive = true;
    mgr.notifyYieldStateChanged();
    const snapYielded = mgr.getSnapshot();
    const taskYielded = snapYielded.tasks.find(t => t.id === 'acoustic-index');
    assert.equal(taskYielded?.state, 'yielding');
    const frozenProgress = taskYielded?.current ?? 0;

    // Wait 450ms (~3.5 ticks) while yielded -> frozen process MUST NOT advance past 1 buffered tick!
    await new Promise(r => setTimeout(r, 450));
    const snapStillYielded = mgr.getSnapshot();
    const progressAfterWait = snapStillYielded.tasks.find(t => t.id === 'acoustic-index')?.current ?? 0;
    assert.ok(progressAfterWait <= frozenProgress + 1, `Yielded worker MUST stay paused (was ${frozenProgress}, became ${progressAfterWait})`);

    // End acoustics measurement -> worker resumes via SIGCONT and finishes!
    acousticsActive = false;
    mgr.notifyYieldStateChanged();
    assert.equal(mgr.getSnapshot().tasks.find(t => t.id === 'acoustic-index')?.state, 'running');

    playing = true;
    mgr.notifyYieldStateChanged();
    const state = () => mgr.getSnapshot().tasks.find(t => t.id === 'acoustic-index')?.state;
    assert.equal(state(),'yielding');
    await mgr.controlTask('acoustic-index','pause');
    playing = false;
    mgr.notifyYieldStateChanged();
    assert.equal(state(),'paused');
    await mgr.controlTask('acoustic-index','resume');
    assert.equal(state(),'running');
    await mgr.controlTask('acoustic-index', 'stop');
  } finally {
    mgr.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AR01: User/foreground artwork cancellation does NOT inflate consecutive failure attempts or trigger 120s backoff', async () => {
  const queue = createLocalAlbumArtworkQueue({ filePath: ':memory:' });
  const datasetId = '11111111-1111-4111-8111-111111111111';
  const rootId = '22222222-2222-4222-8222-222222222222';
  const req = {
    albumKey: 'alb-ar01',
    rootId,
    editionId: '33333333-3333-4333-8333-333333333333',
    representativeTrackId: '44444444-4444-4444-8444-444444444444',
    revision: 'rev-1',
  };
  queue.recover(datasetId);
  queue.enqueue(datasetId, [req], 10);

  // Simulate 5 consecutive user pauses / aborts (countFailure: false)
  for (let i = 0; i < 5; i += 1) {
    const c = queue.claim(datasetId, 1000 + i);
    assert.ok(c);
    assert.equal(c.attempts, 1, 'Cancelled attempts MUST NOT accumulate');
    assert.equal(queue.retry(c, 1000 + i, { countFailure: false }), true);
  }

  // Now simulate 1 real source-unavailable failure -> attempts MUST be 1 (NOT 6!), so backoff stays 30s (NOT 120s!)
  const realFailClaim = queue.claim(datasetId, 2000);
  assert.ok(realFailClaim);
  assert.equal(realFailClaim.attempts, 1);
  assert.equal(queue.retry(realFailClaim, 2000 + 30_000), true);

  // Verify background worker instantiates cleanly with updated queue contract
  const bg = createLocalAlbumArtworkBackground({
    datasetId,
    queue,
    assertCurrent: () => undefined,
    readRootViews: async () => [],
    readRevision: () => 'rev-1',
    queryCandidates: async (q) => ({ items: [], total: 0, hasMore: false, rootId: q.rootId, offset: q.offset, limit: q.limit }),
    getArtwork: async (r) => ({
      status: 'ready',
      image: null,
      revision: r.revision,
      albumKey: r.albumKey,
      editionId: r.editionId,
      rootId: r.rootId,
      representativeTrackId: r.representativeTrackId,
    }),
  });
  bg.close();
  queue.close();
});

test('IX01 & IX02: Native mousa-acoustic-worker skips unauthorized roots and extracts distinct CUE segment vectors with segment metadata', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const workerBin = path.join(repoRoot, 'apps/desktop/native/acoustic-worker/darwin-arm64/bin/mousa-acoustic-worker');
  const modelDir = path.join(os.homedir(), 'Library/Application Support/Mousa/models/clap-music-speech-fp16-v1');
  if (!fs.existsSync(workerBin) || !fs.existsSync(path.join(modelDir, 'clap_audio_fp16.mlpackage'))) {
    // Skip gracefully only if native worker or bundled CoreML model is absent on a bare CI host
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-ix0102-'));
  try {
    const unauthRoot = path.join(tmp, 'revoked-root');
    const authRoot = path.join(tmp, 'authorized-root');
    fs.mkdirSync(unauthRoot, { recursive: true });
    fs.mkdirSync(authRoot, { recursive: true });

    fs.writeFileSync(path.join(unauthRoot, 'secret.wav'), makeSineWav(5, 44100, 440));
    fs.writeFileSync(path.join(authRoot, 'whole_disc.wav'), makeDualToneWholeDiscWav(44100, 12, 12));

    const colDb = new DatabaseSync(path.join(tmp, 'collection.v1.sqlite'));
    colDb.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);

    // IX01: Unauthorized root (authorized: false)
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-revoked', JSON.stringify({ path: unauthRoot, authorized: false }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-revoked', 'sr-revoked', '{}');
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a-revoked', 'r-revoked', 'sr-revoked', 'secret.wav', '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-revoked', 'a-revoked', '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('o-revoked', 't-revoked', JSON.stringify({ fields: { title: 'Revoked', artist: 'A', album: 'B', durationMs: 5000 } }));

    // IX02: Authorized root with 2 CUE segments on the SAME whole-disc WAV (0..12s = 110Hz, 12..24s = 1760Hz+3520Hz)
    colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-auth', JSON.stringify({ path: authRoot, authorized: true }));
    colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r-auth', 'sr-auth', '{}');
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a-whole', 'r-auth', 'sr-auth', 'whole_disc.wav', '{}');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(
      't-cue-1',
      'a-whole',
      JSON.stringify({ segment: { startFrame: '0', endFrameExclusive: String(12 * 44100), timebaseHz: 44100 } }),
    );
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(
      't-cue-2',
      'a-whole',
      JSON.stringify({ segment: { startFrame: String(12 * 44100), endFrameExclusive: String(24 * 44100), timebaseHz: 44100 } }),
    );
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('o-c1', 't-cue-1', JSON.stringify({ fields: { title: 'Low Bass Seg', artist: 'Test', album: 'Whole', durationMs: 12000 } }));
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('o-c2', 't-cue-2', JSON.stringify({ fields: { title: 'High Bright Seg', artist: 'Test', album: 'Whole', durationMs: 12000 } }));
    colDb.close();

    execFileSync(
      workerBin,
      ['--index-incremental', '--data-dir', tmp, '--model-dir', modelDir, '--workers', '2'],
      { encoding: 'utf8', timeout: 60_000 },
    );

    const pointer = JSON.parse(fs.readFileSync(path.join(tmp, 'recommendations-index', 'current.json'), 'utf8')) as { dir: string };
    const bundleDir = path.join(tmp, 'recommendations-index', pointer.dir);
    const outDb = new DatabaseSync(path.join(bundleDir, 'audio_features.v1.sqlite'), { readOnly: true });
    const rows = outDb.prepare(
      'SELECT row_index, local_track_id, is_cue_segment, cue_start_frame, cue_end_frame, cue_timebase_hz FROM acoustic_tracks ORDER BY row_index ASC',
    ).all() as Array<{
      row_index: number;
      local_track_id: string;
      is_cue_segment: number;
      cue_start_frame: number | null;
      cue_end_frame: number | null;
      cue_timebase_hz: number | null;
    }>;
    outDb.close();

    // IX01: Revoked root MUST NOT appear!
    assert.equal(rows.some(r => r.local_track_id === 't-revoked'), false, 'Unauthorized root MUST be excluded (IX01)');
    assert.equal(rows.length, 2);

    // IX02: Both CUE segments MUST carry is_cue_segment=1, exact start/end frames & timebase, and DIFFERENT 1024-byte vectors!
    const c1 = rows.find(r => r.local_track_id === 't-cue-1')!;
    const c2 = rows.find(r => r.local_track_id === 't-cue-2')!;
    assert.equal(c1.is_cue_segment, 1);
    assert.equal(c1.cue_start_frame, 0);
    assert.equal(c1.cue_end_frame, 12 * 44100);
    assert.equal(c1.cue_timebase_hz, 44100);
    assert.equal(c2.is_cue_segment, 1);
    assert.equal(c2.cue_start_frame, 12 * 44100);
    assert.equal(c2.cue_end_frame, 24 * 44100);
    assert.equal(c2.cue_timebase_hz, 44100);

    const bin = fs.readFileSync(path.join(bundleDir, 'embeddings_fp16.bin'));
    assert.equal(bin.length, 2 * 1024);
    const v1 = bin.subarray(c1.row_index * 1024, (c1.row_index + 1) * 1024);
    const v2 = bin.subarray(c2.row_index * 1024, (c2.row_index + 1) * 1024);
    assert.equal(v1.equals(v2), false, 'Two distinct CUE segments on the same master MUST NOT produce identical 1,024-byte embeddings (IX02)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
