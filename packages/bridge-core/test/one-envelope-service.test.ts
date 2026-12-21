import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { OneEnvelopeCacheService } from '../src/mobile/one-envelope-service.js';
import { OneSyncStore } from '../src/mobile/one-sync-store.js';

import os from 'node:os';
const TMP_ROOT = process.env.TMPDIR || os.tmpdir();
const REAL_A = process.env.MOUSA_ONE_SAMPLE_FLAC_A?.trim() || '';

function createTempDir(prefix: string): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TMP_ROOT, prefix));
}

function makeStereoWav(durationSec: number, leftAmp: number, rightAmp: number): Buffer {
  const sampleRate = 44100;
  const numSamples = Math.round(sampleRate * durationSec);
  const dataBytes = numSamples * 4; // 2ch * 16-bit
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(2, 22); // stereo
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const phase = (2 * Math.PI * 1000 * i) / sampleRate;
    const l = Math.round(Math.sin(phase) * leftAmp * 32767);
    const r = Math.round(Math.sin(phase) * rightAmp * 32767);
    buf.writeInt16LE(l, 44 + i * 4);
    buf.writeInt16LE(r, 44 + i * 4 + 2);
  }
  return buf;
}

test('OneEnvelopeCacheService：按版本读取真实左右电平、让位播放、不扫全库、换版失效，并可解码真实《初光》FLAC', async (t) => {
  const workDir = createTempDir('mb-one-env-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const libDir = path.join(workDir, 'lib');
  mkdirSync(libDir, { recursive: true });
  // Stereo WAV: Left = -6 dBFS peak (amp 0.5), Right = -24 dBFS peak (amp 0.063)
  writeFileSync(path.join(libDir, 'stereo.wav'), makeStereoWav(0.6, 0.5, 0.063));
  // Sibling track that MUST NEVER be scanned automatically!
  writeFileSync(path.join(libDir, 'sibling-unrequested.wav'), makeStereoWav(0.5, 0.25, 0.25));

  const store = new OneSyncStore(path.join(workDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  let playbackActive = true;
  const svc = new OneEnvelopeCacheService({
    store,
    isPlaybackBusy: () => playbackActive,
    yieldRetryMs: 30,
  });
  t.after(() => svc.close());

  const wavDesc = {
    datasetId: 'ds-1',
    trackId: 'tr-stereo',
    versionId: 'lv:v1',
    contentRevision: 'lc:v1',
    fileRevision: 'fr:1',
    sourceRootPath: libDir,
    relativePath: 'stereo.wav',
    durationMs: 600,
  };
  const siblingDesc = {
    datasetId: 'ds-1',
    trackId: 'tr-sibling',
    versionId: 'lv:sib',
    contentRevision: 'lc:sib',
    fileRevision: 'fr:1',
    sourceRootPath: libDir,
    relativePath: 'sibling-unrequested.wav',
    durationMs: 500,
  };

  // 1. Uncomputed -> honest null (needles stay still)
  assert.equal(svc.lookupCached(wavDesc), null);

  // 2. Enqueue while playback is busy -> yields without computing!
  svc.enqueue(wavDesc);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(svc.lookupCached(wavDesc), null);
  assert.ok(svc.stats().yieldedCount >= 1);
  assert.equal(svc.stats().computedCount, 0);

  // 3. Playback becomes idle -> computes ONLY requested track with true L/R dBFS separation
  playbackActive = false;
  svc.notifyPlaybackIdle();
  await svc.drainForTest(5_000);

  const cached = svc.lookupCached(wavDesc);
  assert.ok(cached);
  assert.equal(cached.outputPoint, 'pre_dac_pcm');
  assert.equal(cached.stepMs, 100);
  assert.ok(cached.frames.length >= 5);
  // Left peak ~ -6.02 dBFS, RMS ~ -9.03 dBFS; Right peak ~ -24.0 dBFS, RMS ~ -27.0 dBFS
  const mid = cached.frames[2]!;
  assert.ok(mid.leftPeakDbfs > -7.0 && mid.leftPeakDbfs < -5.0, `unexpected leftPeakDbfs=${mid.leftPeakDbfs}`);
  assert.ok(mid.rightPeakDbfs > -25.5 && mid.rightPeakDbfs < -22.5, `unexpected rightPeakDbfs=${mid.rightPeakDbfs}`);
  assert.ok(mid.leftDbfs - mid.rightDbfs > 15, `expected true L/R separation, got L=${mid.leftDbfs}, R=${mid.rightDbfs}`);

  // 4. Sibling track in same directory was NEVER scanned!
  assert.equal(svc.lookupCached(siblingDesc), null);
  assert.equal(svc.stats().computedCount, 1);

  // 5. Version bump or disk file change invalidates cache cleanly (never serves stale version!)
  assert.equal(svc.lookupCached({ ...wavDesc, contentRevision: 'lc:v2' }), null);
  assert.equal(svc.lookupCached({ ...wavDesc, versionId: 'lv:v2' }), null);
  writeFileSync(path.join(libDir, 'stereo.wav'), makeStereoWav(0.8, 0.2, 0.2));
  assert.equal(svc.lookupCached(wavDesc), null);

  // 6. Real 《初光》 FLAC read-only copy verification (if present on volume)
  if (existsSync(REAL_A)) {
    copyFileSync(REAL_A, path.join(libDir, 'A_chuguang.flac'));
    const flacDesc = {
      datasetId: 'ds-1',
      trackId: 'tr-a',
      versionId: 'lv:a',
      contentRevision: 'lc:a',
      fileRevision: 'fr:a1',
      sourceRootPath: libDir,
      relativePath: 'A_chuguang.flac',
      durationMs: 96_000,
    };
    svc.enqueue(flacDesc);
    await svc.drainForTest(10_000);
    const flacEnv = svc.lookupCached(flacDesc);
    assert.ok(flacEnv, 'expected real FLAC envelope to compute via ffmpeg');
    assert.ok(flacEnv.frames.length >= 900 && flacEnv.frames.length <= 980, `unexpected frame count=${flacEnv.frames.length}`);
    assert.ok(flacEnv.frames.some((f) => f.leftPeakDbfs > -40 && f.rightPeakDbfs > -40));
  }
});
