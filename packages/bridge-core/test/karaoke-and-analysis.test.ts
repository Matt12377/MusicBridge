import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DEFAULT_KARAOKE_VOCAL_MIX_PARAMS } from '@music-bridge/contracts';
import { KaraokeEngineProcess } from '../src/karaoke/karaoke-engine-process.js';
import { KaraokeStore } from '../src/karaoke/karaoke-store.js';
import { MusicAnalysisService } from '../src/music-analysis/music-analysis-service.js';
import { classifyTrackForLocalChannel } from '../src/recommendations/local-channel-recommender.js';
import { buildSmartPlaylistDraft } from '../src/smart-playlist/engine.js';
import type { Logger } from '../src/shared/logger.js';

const testLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

function writeSynthStereoWav(filePath: string, sampleRate: number, seconds: number, bpm = 120): void {
  const frames = Math.floor(sampleRate * seconds);
  const channels = 2;
  const bytesPerSample = 2;
  const dataBytes = frames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  const beatSec = 60 / bpm;
  const freqs = [261.6256, 329.6276, 391.9954, 523.2511]; // C Major
  let off = 44;
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate;
    const phase = t % beatSec;
    const env = Math.exp(-phase * 14);
    let s = 0;
    for (const f of freqs) s += 0.16 * Math.sin(2 * Math.PI * f * t);
    const click = phase < 0.014 ? 0.32 * Math.sin(2 * Math.PI * 1600 * phase) * (1 - phase / 0.014) : 0;
    const sample = Math.max(-1, Math.min(1, s * (0.25 + 0.75 * env) + click));
    const q = Math.round(sample * 32767);
    buf.writeInt16LE(q, off);
    buf.writeInt16LE(q, off + 2);
    off += 4;
  }
  fs.writeFileSync(filePath, buf);
}

function float32ToFloat16Bits(val: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = val;
  const x = u32[0]!;
  const sign = (x >> 16) & 0x8000;
  let exp = ((x >> 23) & 0xff) - 127 + 15;
  let frac = (x >> 13) & 0x03ff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | frac;
}

test('KaraokeStore isolates vault data and protects locked stems during cache cleanup', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-karaoke-store-'));
  try {
    const store = new KaraokeStore(tmpDir);
    const unlockedBacking = path.join(tmpDir, 'stems', 'stem_u', 'backing.wav');
    const lockedBacking = path.join(tmpDir, 'stems', 'stem_l', 'backing.wav');
    fs.mkdirSync(path.dirname(unlockedBacking), { recursive: true });
    fs.mkdirSync(path.dirname(lockedBacking), { recursive: true });
    fs.writeFileSync(unlockedBacking, Buffer.alloc(1024));
    fs.writeFileSync(lockedBacking, Buffer.alloc(2048));

    const now = new Date().toISOString();
    store.saveStem({
      id: 'stem_u',
      sourceTrackId: 'trk_1',
      sourceFingerprint: 'fp_u',
      title: '测试未锁定',
      artist: '测试艺人',
      album: '测试专辑',
      durationMs: 180000,
      mode: 'standard',
      modelFilename: 'model_bs_roformer_ep_317_sdr_12.9755.ckpt',
      backingWavPath: unlockedBacking,
      guideWavPath: unlockedBacking,
      sampleRateHz: 48000,
      bpm: 96,
      bpmConfidence: 0.85,
      keyName: 'C Major',
      camelotKey: '8B',
      keyConfidence: 0.9,
      waveformPeaks: [0.2, 0.5, 0.8],
      lyrics: null,
      sizeBytes: 1024,
      createdAt: now,
      lastUsedAt: now,
    });
    store.saveStem({
      id: 'stem_l',
      sourceTrackId: 'trk_2',
      sourceFingerprint: 'fp_l',
      title: '测试已录音锁定',
      artist: '测试艺人',
      album: '测试专辑',
      durationMs: 210000,
      mode: 'karaoke',
      modelFilename: 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt',
      backingWavPath: lockedBacking,
      guideWavPath: lockedBacking,
      sampleRateHz: 48000,
      bpm: 78,
      bpmConfidence: 0.8,
      keyName: 'A Minor',
      camelotKey: '8A',
      keyConfidence: 0.88,
      waveformPeaks: [0.1, 0.4, 0.9],
      lyrics: null,
      sizeBytes: 2048,
      createdAt: now,
      lastUsedAt: now,
    });

    const rawVocal = path.join(tmpDir, 'takes', 'take_1', 'vocal_raw.wav');
    fs.mkdirSync(path.dirname(rawVocal), { recursive: true });
    fs.writeFileSync(rawVocal, Buffer.alloc(512));

    store.saveTake({
      takeId: 'take_1',
      stemId: 'stem_l',
      takeNumber: 1,
      label: 'Take 1',
      rawVocalWavPath: rawVocal,
      auditionWetWavPath: null,
      sampleRateHz: 48000,
      durationMs: 10000,
      peakDbfs: -6.2,
      autoLatencyOffsetMs: 12.4,
      clippedSamples: 0,
      overflowCount: 0,
      mixParams: { ...DEFAULT_KARAOKE_VOCAL_MIX_PARAMS },
      waveformPeaks: [0.3, 0.6],
      createdAt: now,
    });

    const stemsBefore = store.listStems();
    assert.equal(stemsBefore.length, 2);
    assert.equal(stemsBefore.find((s) => s.id === 'stem_l')?.locked, true);
    assert.equal(stemsBefore.find((s) => s.id === 'stem_u')?.locked, false);

    const cleaned = store.clearUnlockedCache();
    assert.equal(cleaned.deletedStems, 1);
    assert.equal(cleaned.freedBytes, 1024);

    const stemsAfter = store.listStems();
    assert.equal(stemsAfter.length, 1);
    assert.equal(stemsAfter[0]!.id, 'stem_l');
    assert.equal(fs.existsSync(lockedBacking), true);

    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('KaraokeEngineProcess analyzes WAV BPM/Key and renders lossless studio mixdown', async (t) => {
  const logger = testLogger;
  const engine = new KaraokeEngineProcess(null, logger);
  if (!engine.isAvailable()) {
    t.skip('mousa-karaoke-engine binary not built in current cwd');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-karaoke-engine-test-'));
  try {
    const version = await engine.probeVersion();
    assert.equal(version, '1.0.0');

    const backingPath = path.join(tmpDir, 'backing.wav');
    const vocalPath = path.join(tmpDir, 'vocal.wav');
    const outMixPath = path.join(tmpDir, 'mix_24bit.wav');
    const outWetPath = path.join(tmpDir, 'wet_24bit.wav');
    writeSynthStereoWav(backingPath, 48000, 10, 120);
    writeSynthStereoWav(vocalPath, 48000, 10, 120);

    const analysis = await engine.analyzeWav(backingPath, 80);
    assert.ok(analysis?.ok);
    assert.ok(Math.abs(analysis.bpm - 120) <= 3, `expected ~120 BPM, got ${analysis.bpm}`);
    assert.equal(analysis.keyName, 'C Major');
    assert.equal(analysis.waveformPeaks.length, 80);

    const mix = await engine.renderMix({
      backingWavPath: backingPath,
      vocalWavPath: vocalPath,
      outputMixWavPath: outMixPath,
      outputVocalWetWavPath: outWetPath,
      params: {
        ...DEFAULT_KARAOKE_VOCAL_MIX_PARAMS,
        vocalGainDb: 4,
        hpfHz: 80,
        deEsserAmount: 0.4,
        compressorPreset: 'studio',
        reverbPreset: 'plate',
        reverbWet: 0.2,
        masterCeilingDbfs: -1.0,
      },
    });
    assert.equal(mix.ok, true);
    assert.ok(mix.peakDbfs <= -0.95, `limiter ceiling violated: ${mix.peakDbfs}`);
    assert.equal(fs.existsSync(outMixPath), true);
    assert.equal(fs.existsSync(outWetPath), true);
  } finally {
    await engine.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MusicAnalysisService runs off-thread CLAP FP16 semantic tagging and queries insights', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-music-analysis-'));
  try {
    const acousticDir = path.join(tmpDir, 'recommendations-index');
    const verDir = path.join(acousticDir, 'v2-test');
    fs.mkdirSync(verDir, { recursive: true });

    const dim = 16;
    const trackCount = 3;
    fs.writeFileSync(path.join(acousticDir, 'current.json'), JSON.stringify({ currentDir: 'v2-test' }));
    fs.writeFileSync(
      path.join(verDir, 'manifest.json'),
      JSON.stringify({ schemaVersion: 2, indexVersion: 'v2-test', embeddingDim: dim, trackCount }),
    );

    // Create 3 normalized orthogonal-ish FP16 vectors
    const bin = Buffer.alloc(trackCount * dim * 2);
    const vecs = [
      [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // matches piano prompt
      [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // matches jazz prompt
      [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], // live concert track
    ];
    for (let r = 0; r < trackCount; r++) {
      for (let d = 0; d < dim; d++) {
        bin.writeUInt16LE(float32ToFloat16Bits(vecs[r]![d]!), (r * dim + d) * 2);
      }
    }
    fs.writeFileSync(path.join(verDir, 'embeddings_fp16.bin'), bin);

    const featDb = new DatabaseSync(path.join(verDir, 'audio_features.v1.sqlite'));
    featDb.exec(`
      CREATE TABLE acoustic_tracks (
        row_index INTEGER PRIMARY KEY,
        source_entity_id TEXT,
        recording_id TEXT,
        title TEXT,
        artists_json TEXT,
        album TEXT,
        primary_genre TEXT,
        vocal_type TEXT,
        mood_tags_json TEXT,
        dynamic_range_db REAL,
        loudness_lufs REAL,
        vocal_ratio REAL,
        onset_density REAL
      );
    `);
    const ins = featDb.prepare(
      'INSERT INTO acoustic_tracks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    ins.run(0, 'loc-1', 'rec-1', '夜曲钢琴版', '["周杰伦"]', '十一月的萧邦', '华语流行', 'male_vocal', '["温柔"]', 11.2, -12.5, 0.6, 1.5);
    ins.run(1, 'loc-2', 'rec-2', 'Blue Moon Lounge', '["Norah Jones"]', 'Late Night', '爵士', 'female_vocal', '["慵懒"]', 13.8, -14.1, 0.7, 1.4);
    ins.run(2, 'loc-3', 'rec-3', '痴心换情深 (Live)', '["周慧敏"]', '演唱会实录', '粤语流行', 'female_vocal', '["怀旧"]', 12.9, -13.0, 0.65, 2.2);
    featDb.close();

    const service = new MusicAnalysisService({
      dataDir: tmpDir,
      acousticIndexDir: acousticDir,
      encodeTextPrompt: async (promptEn: string) => {
        if (promptEn.includes('piano')) return vecs[0]!;
        if (promptEn.includes('jazz')) return vecs[1]!;
        if (promptEn.includes('live concert')) return vecs[2]!;
        return new Array<number>(dim).fill(0);
      },
      logger: testLogger,
    });

    await service.startSemanticTagging();
    // Wait for async worker completion
    for (let i = 0; i < 60; i++) {
      const ov = service.getOverview();
      if (ov.job.status === 'completed' || ov.job.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const overview = service.getOverview();
    assert.equal(overview.job.status, 'completed');
    assert.equal(overview.indexedAcousticTracks, 3);
    assert.equal(overview.semanticTaggedTracks, 3);

    const pianoHits = service.queryTracks({ tag: 'piano_focus' });
    assert.equal(pianoHits.total, 1);
    assert.equal(pianoHits.items[0]!.sourceEntityId, 'loc-1');

    const liveHits = service.queryTracks({ tag: 'live_concert' });
    assert.equal(liveHits.total, 1);
    assert.equal(liveHits.items[0]!.sourceEntityId, 'loc-3');

    // Verify BPM/Key theory upsert feedback (e.g. from Karaoke Studio)
    service.upsertTheoryInsight({
      sourceEntityId: 'loc-3',
      title: '痴心换情深 (Live)',
      artist: '周慧敏',
      bpm: 74.5,
      bpmConfidence: 0.86,
      keyName: 'Eb Major',
      camelotKey: '5B',
      keyConfidence: 0.91,
      dynamicRangeDb: 12.9,
    });
    const insight = service.getTrackInsight({ sourceEntityId: 'loc-3' });
    assert.equal(insight?.bpm, 74.5);
    assert.equal(insight?.keyName, 'Eb Major');

    // Verify fast cached semantic lookup & pipeline skip when already synced
    const lookup = service.getSemanticInsightLookup();
    assert.equal(lookup.bySourceId.size, 3);
    assert.ok(lookup.bySourceId.get('loc-1')?.semanticTags.includes('piano_focus'));
    assert.equal(service.getPendingSemanticCount(), 0);
    const pipeRes = await service.runSemanticTaggingForPipeline();
    assert.equal(pipeRes.skipped, true);

    await service.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11 local channels consume governance genres/languages and calibrated CLAP semantic tags while rejecting DR>=35 outliers', () => {
  const classicalTrack = {
    trackId: 't-class',
    assetId: 'a-class',
    title: 'Symphony No. 9 in D Minor, Op. 125',
    artists: ['Herbert von Karajan'],
    album: 'Beethoven Symphonies',
    audioFormat: 'FLAC',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'classical' as const,
    language: 'instrumental' as const,
    vocalType: 'instrumental',
    semanticTags: ['strings_orch', 'instrumental'],
    dynamicRangeDb: 18.2,
  };
  assert.equal(classifyTrackForLocalChannel(classicalTrack, 'classical').matched, true);
  assert.equal(classifyTrackForLocalChannel(classicalTrack, 'western').matched, false);

  const jazzTrack = {
    trackId: 't-jazz',
    assetId: 'a-jazz',
    title: 'Waltz for Debby',
    artists: ['Bill Evans Trio'],
    album: 'Waltz for Debby',
    audioFormat: 'DSF',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'jazz' as const,
    semanticTags: ['jazz_ensemble', 'piano_focus', 'late_night'],
    vocalType: 'instrumental',
    dynamicRangeDb: 15.6,
  };
  assert.equal(classifyTrackForLocalChannel(jazzTrack, 'jazz').matched, true);
  assert.equal(classifyTrackForLocalChannel(jazzTrack, 'late-night').matched, true);

  const vocalBallad = {
    trackId: 't-vocal',
    assetId: 'a-vocal',
    title: '深夜微光',
    artists: ['王菲'],
    album: '国语精选',
    audioFormat: 'WAV',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'pop' as const,
    language: 'zh-cmn' as const,
    vocalType: 'female_vocal',
    semanticTags: ['late_night', 'audiophile_vocal', 'warm_healing'],
    dynamicRangeDb: 14.5,
  };
  assert.equal(classifyTrackForLocalChannel(vocalBallad, 'mandopop').matched, true);
  assert.equal(classifyTrackForLocalChannel(vocalBallad, 'cantopop').matched, false);
  assert.equal(classifyTrackForLocalChannel(vocalBallad, 'late-night').matched, true);
  assert.equal(classifyTrackForLocalChannel(vocalBallad, 'live-audiophile').matched, true);
  assert.equal(classifyTrackForLocalChannel(vocalBallad, 'instrumental').matched, false);

  // Whisper / unsplit outlier (DR 40.0) must be rejected by live-audiophile & late-night
  const drOutlier = { ...vocalBallad, trackId: 't-outlier', dynamicRangeDb: 40.0 };
  assert.equal(classifyTrackForLocalChannel(drOutlier, 'live-audiophile').matched, false);
  assert.equal(classifyTrackForLocalChannel(drOutlier, 'late-night').matched, false);

  // Dirty-ID3 pop/anime tracks in /华语 & /日韩 must NEVER leak into Classical or Jazz channels
  const dirtyCantopopInClassical = {
    trackId: 't-dirty-canto',
    assetId: 'a-dirty-canto',
    title: '你的名字我的姓氏',
    artists: ['张学友'],
    album: '1996-爱与交响曲[香港首版][WAV]',
    rootPath: '/Volumes/RoonMusic-4/RoonMusic/华语',
    relativePath: '张学友/1996-爱与交响曲[香港首版][WAV]/01.wav',
    audioFormat: 'WAV',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'classical' as const,
  };
  assert.equal(classifyTrackForLocalChannel(dirtyCantopopInClassical, 'classical').matched, false);

  const dirtyAnimeOstInClassical = {
    trackId: 't-dirty-ost',
    assetId: 'a-dirty-ost',
    title: 'すずめ',
    artists: ['RADWIMPS'],
    album: 'すずめの戸締まり サウンドトラック',
    rootPath: '/Volumes/RoonMusic-4/RoonMusic/日韩',
    relativePath: 'RADWIMPS/すずめの戸締まり/01.flac',
    audioFormat: 'FLAC',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'classical' as const,
  };
  assert.equal(classifyTrackForLocalChannel(dirtyAnimeOstInClassical, 'classical').matched, false);

  const realClassicalInJpRoot = {
    trackId: 't-kodama',
    assetId: 'a-kodama',
    title: 'Piano Sonata No. 25 in G Major, Op. 79',
    artists: ['Mari Kodama'],
    album: 'Beethoven: Piano Sonatas',
    rootPath: '/Volumes/RoonMusic-4/RoonMusic/日韩',
    relativePath: 'Mari Kodama/Beethoven. Piano Sonatas/01.flac',
    audioFormat: 'FLAC',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'classical' as const,
  };
  assert.equal(classifyTrackForLocalChannel(realClassicalInJpRoot, 'classical').matched, true);

  const dirtyOldieInJazz = {
    trackId: 't-dirty-jazz',
    assetId: 'a-dirty-jazz',
    title: '粉红色的回忆',
    artists: ['韩宝仪'],
    album: '韩宝仪金曲',
    rootPath: '/Volumes/RoonMusic-4/RoonMusic/华语',
    relativePath: '韩宝仪/韩宝仪金曲/01.wav',
    audioFormat: 'WAV',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'jazz' as const,
  };
  assert.equal(classifyTrackForLocalChannel(dirtyOldieInJazz, 'jazz').matched, false);

  const realJazzCrossover = {
    trackId: 't-joanna',
    assetId: 'a-joanna',
    title: 'Let\'s Start From Here',
    artists: ['王若琳'],
    album: 'Start From Here (SACD)',
    rootPath: '/Volumes/RoonMusic-4/RoonMusic/华语',
    relativePath: '王若琳/Start From Here/01.flac',
    audioFormat: 'FLAC',
    isCueSegment: false,
    playableDirect: true,
    primaryGenre: 'jazz' as const,
  };
  assert.equal(classifyTrackForLocalChannel(realJazzCrossover, 'jazz').matched, true);

  // Smart playlist semantic tag boost ranks calibrated late_night female_vocal ahead
  const draft = buildSmartPlaylistDraft(
    '深夜女声爵士',
    {
      candidates: [
        {
          trackId: 'c1',
          recordingId: 'r1',
          workKey: 'w1',
          title: 'Moonlight',
          artist: 'Artist A',
          canonicalArtist: 'Artist A',
          album: 'Jazz Club',
          primaryGenre: 'jazz',
          audioFormat: 'FLAC',
        },
        {
          trackId: 'c2',
          recordingId: 'r2',
          workKey: 'w2',
          title: 'Midnight Velvet',
          artist: 'Artist B',
          canonicalArtist: 'Artist B',
          album: 'Late Night',
          primaryGenre: 'jazz',
          audioFormat: 'FLAC',
        },
      ],
      semanticInsights: {
        bySourceId: new Map([
          ['c2', { sourceEntityId: 'c2', recordingId: 'r2', vocalType: 'female_vocal', semanticTags: ['late_night', 'jazz_ensemble'], dynamicRangeDb: 13.5, bpm: null, keyName: null }],
        ]),
        byRecordingId: new Map(),
      },
    },
    10,
  );
  assert.equal(draft.tracks[0]?.trackId, 'c2');
  assert.ok(draft.tracks[0]?.matchReasons.some((r) => r.includes('语义命中')));
});

test('7.6.4 #03 音乐分析：通过活动曲库相对路径映射历史 track_id，并对无现存分段资产的 CUE 标记不可直播', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-analysis-764-'));
  try {
    const acousticDir = path.join(dir, 'audio-index');
    const verDir = path.join(acousticDir, 'v1');
    fs.mkdirSync(verDir, { recursive: true });
    fs.writeFileSync(path.join(acousticDir, 'current.json'), JSON.stringify({ currentDir: 'v1' }));
    fs.writeFileSync(path.join(verDir, 'manifest.json'), JSON.stringify({
      embeddingDim: 4,
      trackCount: 2,
    }));
    const featDb = new DatabaseSync(path.join(verDir, 'audio_features.v1.sqlite'));
    featDb.exec(`
      CREATE TABLE acoustic_tracks (
        row_index INTEGER PRIMARY KEY,
        source_entity_id TEXT,
        local_track_id TEXT,
        recording_id TEXT,
        root_id TEXT,
        relative_path TEXT,
        is_cue_segment INTEGER NOT NULL DEFAULT 0,
        cue_start_frame INTEGER,
        cue_end_frame INTEGER,
        cue_timebase_hz INTEGER,
        title TEXT,
        artists_json TEXT,
        album TEXT
      );
    `);
    featDb.prepare(`
      INSERT INTO acoustic_tracks VALUES
        (0, 'stale-track-1', 'stale-track-1', 'rec-1', 'old-root', 'Singer/Album/01.flac', 0, NULL, NULL, NULL, 'Song One', '["Singer"]', 'Album'),
        (1, 'stale-cue-2', 'stale-cue-2', 'rec-2', 'old-root', 'Singer/Whole/CD.wav', 1, 0, 18000, 75, 'Cue Track', '["Singer"]', 'Whole')
    `).run();
    featDb.close();

    const collectionDbPath = path.join(dir, 'collection.sqlite');
    const colDb = new DatabaseSync(collectionDbPath);
    colDb.exec(`
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    `);
    colDb.prepare(`INSERT INTO local_catalog_assets VALUES ('active-asset-1', 'active-root', 'Singer/Album/01.flac'), ('active-asset-2', 'active-root', 'Singer/Whole/CD.wav')`).run();
    colDb.prepare(`INSERT INTO local_catalog_tracks VALUES ('active-track-1', 'active-asset-1', '{}'), ('active-whole-2', 'active-asset-2', '{}')`).run();
    colDb.close();

    const svc = new MusicAnalysisService({
      dataDir: dir,
      acousticIndexDir: acousticDir,
      collectionDbPath,
      logger: testLogger,
    });
    svc.upsertTheoryInsight({
      sourceEntityId: 'stale-track-1',
      recordingId: 'rec-1',
      title: 'Song One',
      artist: 'Singer',
      album: 'Album',
      bpm: 120,
      bpmConfidence: 0.9,
      keyName: 'C major',
      camelotKey: '8B',
      keyConfidence: 0.85,
      silent: true,
    });
    svc.upsertTheoryInsight({
      sourceEntityId: 'stale-cue-2',
      recordingId: 'rec-2',
      title: 'Cue Track',
      artist: 'Singer',
      album: 'Whole',
      bpm: 110,
      bpmConfidence: 0.9,
      keyName: 'G major',
      camelotKey: '9B',
      keyConfidence: 0.85,
      silent: true,
    });

    const res = svc.queryTracks({ limit: 20 });
    const song = res.items.find(i => i.sourceEntityId === 'stale-track-1');
    const cue = res.items.find(i => i.sourceEntityId === 'stale-cue-2');
    assert.equal(song?.playable, true);
    assert.equal(song?.resolvedLocalTrackId, 'active-track-1');
    assert.equal(song?.resolvedRootId, 'active-root');
    assert.equal(cue?.isCueSegment, true);
    assert.equal(cue?.playable, false, 'CUE 分段在活动曲库无对应分段曲目时绝不可误映射到整轨文件');
    assert.equal(cue?.resolvedLocalTrackId, null);
    svc.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
