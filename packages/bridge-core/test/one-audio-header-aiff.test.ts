import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  parseAudioHeaderBuffer,
  probeOriginalAudioHeaderFromAuthorizedPathSync,
  readOriginalAudioHeader,
} from '../src/mobile/one-audio-header.js';
import {
  OneOriginalError,
  OneOriginalService,
  classifyOneOriginalFormat,
} from '../src/mobile/one-original-service.js';
import { OneSyncStore } from '../src/mobile/one-sync-store.js';

function encodeIeee80Extended(sampleRateHz: number): Buffer {
  const out = Buffer.alloc(10);
  // Encode positive integer sample rate in 80-bit IEEE 754 extended big-endian
  let exp = 16383 + 63;
  let mantissa = BigInt(sampleRateHz);
  while (mantissa < (1n << 63n)) {
    mantissa <<= 1n;
    exp -= 1;
  }
  out.writeUInt16BE(exp, 0);
  out.writeBigUInt64BE(mantissa, 2);
  return out;
}

function buildAiffOrAifc(options: {
  formType: 'AIFF' | 'AIFC';
  channels: number;
  numFrames: number;
  bitsPerSample: number;
  sampleRateHz: number;
  compressionType?: string;
  truncateCommBytes?: number;
  leadingChunkBytes?: number;
}): Buffer {
  const chunks: Buffer[] = [];
  if (options.leadingChunkBytes && options.leadingChunkBytes > 0) {
    const padSize = options.leadingChunkBytes;
    const anno = Buffer.alloc(8 + padSize + (padSize & 1));
    anno.write('ANNO', 0, 'ascii');
    anno.writeUInt32BE(padSize, 4);
    chunks.push(anno);
  }

  let commBody: Buffer;
  if (options.formType === 'AIFC') {
    const full = Buffer.alloc(24);
    full.writeUInt16BE(options.channels, 0);
    full.writeUInt32BE(options.numFrames, 2);
    full.writeUInt16BE(options.bitsPerSample, 6);
    encodeIeee80Extended(options.sampleRateHz).copy(full, 8);
    full.write((options.compressionType ?? 'NONE').slice(0, 4).padEnd(4, ' '), 18, 'ascii');
    full.writeUInt8(0, 22); // pascal string length 0 + pad
    commBody = options.truncateCommBytes !== undefined ? full.subarray(0, options.truncateCommBytes) : full;
  } else {
    const full = Buffer.alloc(18);
    full.writeUInt16BE(options.channels, 0);
    full.writeUInt32BE(options.numFrames, 2);
    full.writeUInt16BE(options.bitsPerSample, 6);
    encodeIeee80Extended(options.sampleRateHz).copy(full, 8);
    commBody = options.truncateCommBytes !== undefined ? full.subarray(0, options.truncateCommBytes) : full;
  }
  const commChunk = Buffer.alloc(8 + commBody.byteLength + (commBody.byteLength & 1));
  commChunk.write('COMM', 0, 'ascii');
  commChunk.writeUInt32BE(commBody.byteLength, 4);
  commBody.copy(commChunk, 8);
  chunks.push(commChunk);

  const ssnd = Buffer.alloc(16 + 64);
  ssnd.write('SSND', 0, 'ascii');
  ssnd.writeUInt32BE(8 + 64, 4);
  chunks.push(ssnd);

  const payload = Buffer.concat(chunks);
  const form = Buffer.alloc(12 + payload.byteLength);
  form.write('FORM', 0, 'ascii');
  form.writeUInt32BE(4 + payload.byteLength, 4);
  form.write(options.formType, 8, 'ascii');
  payload.copy(form, 12);
  return form;
}

test('P1-1: AIFF reports codec PCM (never FLAC) and AIFC accepts ONLY NONE/sowt/twos while rejecting compressed/float subformats', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-aiff-p1-'));
  const store = new OneSyncStore(path.join(dir, 'one-sync.sqlite'));
  const svc = new OneOriginalService(store);
  try {
    // 1. Standard linear PCM AIFF (44.1kHz / 16-bit / 2ch / 44100 frames)
    const aiffBuf = buildAiffOrAifc({
      formType: 'AIFF',
      channels: 2,
      numFrames: 44100,
      bitsPerSample: 16,
      sampleRateHz: 44100,
    });
    const parsedAiff = parseAudioHeaderBuffer(aiffBuf, 'AIFF', aiffBuf.byteLength);
    assert.ok(parsedAiff, 'AIFF buffer should parse');
    assert.equal(parsedAiff.codec, 'PCM', 'AIFF MUST report PCM and NEVER FLAC');
    assert.equal(parsedAiff.lossless, true);
    assert.equal(parsedAiff.sampleRateHz, 44100);
    assert.equal(parsedAiff.bitsPerSample, 16);
    assert.equal(parsedAiff.channels, 2);
    assert.equal(parsedAiff.totalFrames, 44100);
    assert.equal(parsedAiff.durationMs, 1000);

    // 2. Large preceding ANNO chunk (>12 KiB) AIFF works across sync probe & async FileHandle reader
    const largeMetaAiff = buildAiffOrAifc({
      formType: 'AIFF',
      channels: 2,
      numFrames: 96000,
      bitsPerSample: 24,
      sampleRateHz: 96000,
      leadingChunkBytes: 12_288,
    });
    writeFileSync(path.join(dir, 'large-meta.aiff'), largeMetaAiff);
    const probedLarge = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, 'large-meta.aiff', 'AIFF');
    assert.equal(probedLarge.kind, 'parsed');
    assert.equal(probedLarge.header.codec, 'PCM');
    assert.equal(probedLarge.header.sampleRateHz, 96000);
    assert.equal(probedLarge.header.bitsPerSample, 24);
    assert.equal(probedLarge.header.totalFrames, 96000);
    const fhLarge = await open(path.join(dir, 'large-meta.aiff'), 'r');
    try {
      const asyncLarge = await readOriginalAudioHeader(fhLarge, 'aiff', largeMetaAiff.byteLength);
      assert.ok(asyncLarge);
      assert.equal(asyncLarge.codec, 'PCM');
      assert.equal(asyncLarge.totalFrames, 96000);
    } finally {
      await fhLarge.close();
    }

    // 3. AIFC linear PCM (`NONE`, `sowt`, `twos`) MUST pass with codec === 'PCM'
    for (const cc of ['NONE', 'sowt', 'twos'] as const) {
      const buf = buildAiffOrAifc({
        formType: 'AIFC',
        channels: 2,
        numFrames: 48000,
        bitsPerSample: 24,
        sampleRateHz: 48000,
        compressionType: cc,
      });
      const rel = `linear-${cc}.aifc`;
      writeFileSync(path.join(dir, rel), buf);
      const probed = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, rel, 'AIFC');
      assert.equal(probed.kind, 'parsed', `AIFC ${cc} should be accepted as linear PCM`);
      assert.equal(probed.header.codec, 'PCM');
      assert.equal(probed.header.totalFrames, 48000);

      const meta = await svc.prepareOriginalMeta({
        datasetId: 'ds-p1',
        trackId: `t-${cc}`,
        localTrackUuid: `u-${cc}`,
        assetId: `a-${cc}`,
        versionId: `lv:${cc}`,
        contentRevision: `lc:${cc}`,
        fileRevision: '1',
        sourceRootPath: dir,
        relativePath: rel,
        isCueSegment: false,
        audio: {
          container: 'AIFC',
          codec: 'AIFC',
          sampleRateHz: null,
          bitsPerSample: null,
          channels: null,
          bitrateKbps: null,
          totalFrames: null,
          lossless: true,
        },
        durationMs: null,
      });
      assert.equal(meta.audioHeader?.codec, 'PCM');
      assert.equal(meta.totalFrames, 48000);
    }

    // 4. Compressed / Float / Truncated AIFC MUST fail closed as unsupported_aiff_codec & 409 unsupported_format
    const rejectedCases: Array<{ name: string; cc?: string; truncate?: number; expectedCodec: string }> = [
      { name: 'ulaw', cc: 'ulaw', expectedCodec: 'ULAW' },
      { name: 'alaw', cc: 'alaw', expectedCodec: 'ALAW' },
      { name: 'ima4', cc: 'ima4', expectedCodec: 'ADPCM' },
      { name: 'fl32', cc: 'fl32', expectedCodec: 'PCM_FLOAT' },
      { name: 'fl64', cc: 'fl64', expectedCodec: 'PCM_FLOAT' },
      { name: 'mac3', cc: 'MAC3', expectedCodec: 'COMPRESSED_AIFC' },
      { name: 'trunc', cc: 'NONE', truncate: 18, expectedCodec: 'UNKNOWN_AIFC' },
    ];
    for (const c of rejectedCases) {
      const buf = buildAiffOrAifc({
        formType: 'AIFC',
        channels: 2,
        numFrames: 44100,
        bitsPerSample: 16,
        sampleRateHz: 44100,
        ...(c.cc ? { compressionType: c.cc } : {}),
        ...(c.truncate !== undefined ? { truncateCommBytes: c.truncate } : {}),
      });
      const rel = `bad-${c.name}.aifc`;
      writeFileSync(path.join(dir, rel), buf);

      assert.equal(parseAudioHeaderBuffer(buf, 'AIFC', buf.byteLength), null, `parseAudioHeaderBuffer must reject ${c.name}`);
      const probed = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, rel, 'AIFC');
      assert.equal(probed.kind, 'unsupported_aiff_codec', `sync probe must classify ${c.name} as unsupported_aiff_codec`);
      assert.equal(probed.codec, c.expectedCodec);

      // classifyOneOriginalFormat must reject the classified codec too
      const cls = classifyOneOriginalFormat(
        {
          container: 'AIFC',
          codec: probed.codec,
          sampleRateHz: 44100,
          bitsPerSample: 16,
          channels: 2,
          bitrateKbps: null,
          totalFrames: 44100,
          lossless: true,
        },
        false,
      );
      assert.equal(cls.eligible, false);
      assert.equal(cls.reason, 'unsupported_format');

      // Even if metadata falsely claims generic codec + populated sampleRate/channels, prepareOriginalMeta MUST fail closed with 409 unsupported_format!
      await assert.rejects(
        () =>
          svc.prepareOriginalMeta({
            datasetId: 'ds-p1',
            trackId: `t-bad-${c.name}`,
            localTrackUuid: `u-bad-${c.name}`,
            assetId: `a-bad-${c.name}`,
            versionId: `lv:bad-${c.name}`,
            contentRevision: `lc:bad-${c.name}`,
            fileRevision: '1',
            sourceRootPath: dir,
            relativePath: rel,
            isCueSegment: false,
            audio: {
              container: 'AIFC',
              codec: 'AIFC',
              sampleRateHz: 44100,
              bitsPerSample: 16,
              channels: 2,
              bitrateKbps: 1411,
              totalFrames: 44100,
              lossless: true,
            },
            durationMs: 1000,
          }),
        (err: unknown) =>
          err instanceof OneOriginalError &&
          err.status === 409 &&
          err.code === 'ORIGINAL_NOT_ELIGIBLE' &&
          err.detail?.reason === 'unsupported_format',
      );
    }

    // 5. Missing AIFF preserves missing_or_unreadable & 409 source_unavailable
    const missProbe = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, 'does-not-exist.aiff', 'AIFF');
    assert.equal(missProbe.kind, 'missing_or_unreadable');
    await assert.rejects(
      () =>
        svc.prepareOriginalMeta({
          datasetId: 'ds-p1',
          trackId: 't-miss',
          localTrackUuid: 'u-miss',
          assetId: 'a-miss',
          versionId: 'lv:miss',
          contentRevision: 'lc:miss',
          fileRevision: '1',
          sourceRootPath: dir,
          relativePath: 'does-not-exist.aiff',
          isCueSegment: false,
          audio: {
            container: 'AIFF',
            codec: 'AIFF',
            sampleRateHz: 44100,
            bitsPerSample: 16,
            channels: 2,
            bitrateKbps: null,
            totalFrames: null,
            lossless: true,
          },
          durationMs: 1000,
        }),
      (err: unknown) =>
        err instanceof OneOriginalError &&
        err.status === 409 &&
        err.code === 'ORIGINAL_NOT_ELIGIBLE' &&
        err.detail?.reason === 'source_unavailable',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
