import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  OneOriginalError,
  OneOriginalService,
  parseAudioHeaderBuffer,
  probeOriginalAudioHeaderFromAuthorizedPathSync,
  readOriginalAudioHeader,
} from '../src/mobile/one-original-service.js';
import { OneSyncStore } from '../src/mobile/one-sync-store.js';

function box(type: string, ...payloads: Buffer[]): Buffer {
  const body = Buffer.concat(payloads);
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + body.byteLength, 0);
  hdr.write(type, 4, 4, 'ascii');
  return Buffer.concat([hdr, body]);
}

function buildFtypBox(): Buffer {
  const body = Buffer.alloc(16);
  body.write('M4A ', 0, 4, 'ascii');
  body.writeUInt32BE(0, 4);
  body.write('M4A ', 8, 4, 'ascii');
  body.write('isom', 12, 4, 'ascii');
  return box('ftyp', body);
}

function buildMdhdBox(timescale: number, duration: number): Buffer {
  const body = Buffer.alloc(24);
  body[0] = 0; // version 0
  body.writeUInt32BE(timescale, 12);
  body.writeUInt32BE(duration, 16);
  return box('mdhd', body);
}

function buildAlacStsdBox(opts: { sampleRateHz: number; bitsPerSample: number; channels: number; avgBitRate?: number }): Buffer {
  // Inner 'alac' FullBox (4 version/flags + 24 ALACSpecificConfig = 28 bytes body)
  const alacCfg = Buffer.alloc(28);
  alacCfg.writeUInt32BE(4096, 4); // frameLength
  alacCfg[8] = 0; // compatibleVersion
  alacCfg[9] = opts.bitsPerSample; // bitDepth
  alacCfg[10] = 40; // pb
  alacCfg[11] = 10; // mb
  alacCfg[12] = 14; // kb
  alacCfg[13] = opts.channels; // numChannels
  alacCfg.writeUInt16BE(255, 14); // maxRun
  alacCfg.writeUInt32BE(16384, 16); // maxFrameBytes
  alacCfg.writeUInt32BE(opts.avgBitRate ?? 1_411_200, 20); // avgBitRate
  alacCfg.writeUInt32BE(opts.sampleRateHz, 24); // sampleRate
  const innerAlac = box('alac', alacCfg);

  // AudioSampleEntry body (28 bytes after 8-byte header) + innerAlac
  const entryBody = Buffer.alloc(28);
  entryBody.writeUInt16BE(1, 6); // data_reference_index
  entryBody.writeUInt16BE(opts.channels, 16);
  entryBody.writeUInt16BE(16, 18); // standard MP4 AudioSampleEntry sampleSize=16 (real depth is in cookie!)
  entryBody.writeUInt32BE(((opts.sampleRateHz & 0xffff) << 16) >>> 0, 24);
  const sampleEntry = box('alac', entryBody, innerAlac);

  const stsdHdr = Buffer.alloc(8);
  stsdHdr.writeUInt32BE(1, 4); // entry_count = 1
  return box('stsd', stsdHdr, sampleEntry);
}

function buildGenericSampleStsdBox(sampleType: string): Buffer {
  const entryBody = Buffer.alloc(28);
  entryBody.writeUInt16BE(1, 6);
  entryBody.writeUInt16BE(2, 16);
  entryBody.writeUInt16BE(16, 18);
  entryBody.writeUInt32BE((44100 << 16) >>> 0, 24);
  const sampleEntry = box(sampleType, entryBody);
  const stsdHdr = Buffer.alloc(8);
  stsdHdr.writeUInt32BE(1, 4);
  return box('stsd', stsdHdr, sampleEntry);
}

function buildSynthM4a(opts: {
  sampleType: 'alac' | 'mp4a' | 'Opus';
  sampleRateHz?: number;
  bitsPerSample?: number;
  channels?: number;
  totalFrames?: number;
  moovAfterLargeMdat?: boolean;
  includeArtworkTrackFirst?: boolean;
}): Buffer {
  const sr = opts.sampleRateHz ?? 96_000;
  const bits = opts.bitsPerSample ?? 24;
  const ch = opts.channels ?? 2;
  const frames = opts.totalFrames ?? 96_000 * 5;
  const stsd =
    opts.sampleType === 'alac'
      ? buildAlacStsdBox({ sampleRateHz: sr, bitsPerSample: bits, channels: ch })
      : buildGenericSampleStsdBox(opts.sampleType);
  const audioTrak = box('trak', box('mdia', buildMdhdBox(sr, frames), box('minf', box('stbl', stsd))));
  const coverTrak = box(
    'trak',
    box('mdia', buildMdhdBox(1000, 5000), box('minf', box('stbl', buildGenericSampleStsdBox('jpeg')))),
  );
  const moov = opts.includeArtworkTrackFirst ? box('moov', coverTrak, audioTrak) : box('moov', audioTrak);
  const mdat = box('mdat', Buffer.alloc(opts.moovAfterLargeMdat ? 32 * 1024 : 256, 0x11));
  return opts.moovAfterLargeMdat
    ? Buffer.concat([buildFtypBox(), mdat, moov])
    : Buffer.concat([buildFtypBox(), moov, mdat]);
}

function buildSynthMp3WithLargeId3(opts: { id3PaddingBytes: number; xingFrames?: number }): Buffer {
  const tagSize = opts.id3PaddingBytes;
  const id3Hdr = Buffer.alloc(10);
  id3Hdr.write('ID3', 0, 3, 'ascii');
  id3Hdr[3] = 3; // v2.3
  id3Hdr[4] = 0;
  id3Hdr[5] = 0;
  id3Hdr[6] = (tagSize >>> 21) & 0x7f;
  id3Hdr[7] = (tagSize >>> 14) & 0x7f;
  id3Hdr[8] = (tagSize >>> 7) & 0x7f;
  id3Hdr[9] = tagSize & 0x7f;
  const id3Body = Buffer.alloc(tagSize, 0x00);

  // MPEG-1 Layer III, 320 kbps (brIdx=14), 44100 Hz (srIdx=0), stereo (mode=0)
  // Frame size = floor(144 * 320000 / 44100) = 1044 bytes
  const frame = Buffer.alloc(1044, 0x00);
  frame[0] = 0xff;
  frame[1] = 0xfb; // sync + MPEG1 + Layer3 + no CRC
  frame[2] = 0xe0; // 320kbps (0xE << 4) + 44100Hz (0x0 << 2)
  frame[3] = 0x00; // stereo
  if (opts.xingFrames !== undefined) {
    // Side info for MPEG-1 stereo is 32 bytes -> Xing starts at offset 36
    frame.write('Xing', 36, 4, 'ascii');
    frame.writeUInt32BE(0x01, 40); // FRAMES_FLAG
    frame.writeUInt32BE(opts.xingFrames, 44);
  }
  const extraAudio = Buffer.alloc(1044 * 10, 0x22);
  return Buffer.concat([id3Hdr, id3Body, frame, extraAudio]);
}

test('ISO-BMFF ALAC vs AAC/Opus bounded header probe & OneOriginalService fail-closed verification', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-one-alac-mp3-'));
  const store = new OneSyncStore(path.join(dir, 'one.sqlite'));
  try {
    const alacFastStart = buildSynthM4a({
      sampleType: 'alac',
      sampleRateHz: 96_000,
      bitsPerSample: 24,
      channels: 2,
      totalFrames: 480_000,
      moovAfterLargeMdat: false,
    });
    const alacLateMoov = buildSynthM4a({
      sampleType: 'alac',
      sampleRateHz: 192_000,
      bitsPerSample: 24,
      channels: 2,
      totalFrames: 960_000,
      moovAfterLargeMdat: true,
      includeArtworkTrackFirst: true,
    });
    const aacFile = buildSynthM4a({ sampleType: 'mp4a', moovAfterLargeMdat: true });
    const opusFile = buildSynthM4a({ sampleType: 'Opus', moovAfterLargeMdat: false });

    writeFileSync(path.join(dir, 'fast-alac.m4a'), alacFastStart);
    writeFileSync(path.join(dir, 'late-moov-alac.m4a'), alacLateMoov);
    writeFileSync(path.join(dir, 'lossy-aac.m4a'), aacFile);
    writeFileSync(path.join(dir, 'lossy-opus.m4a'), opusFile);

    // 1. In-memory prefix parse works for fast-start ALAC and returns null for AAC
    const bufParsed = parseAudioHeaderBuffer(alacFastStart, 'M4A', alacFastStart.byteLength);
    assert.ok(bufParsed);
    assert.equal(bufParsed.codec, 'ALAC');
    assert.equal(bufParsed.sampleRateHz, 96_000);
    assert.equal(bufParsed.bitsPerSample, 24);
    assert.equal(bufParsed.channels, 2);
    assert.equal(bufParsed.totalFrames, 480_000);
    assert.equal(bufParsed.durationMs, 5000);
    assert.equal(bufParsed.lossless, true);
    assert.equal(parseAudioHeaderBuffer(opusFile, 'M4A', opusFile.byteLength), null);

    // 2. Late moov (> 32 KiB after mdat) + artwork track first -> sync & async both parse exact 192/24 ALAC
    const syncLate = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, 'late-moov-alac.m4a', 'M4A');
    assert.equal(syncLate.kind, 'parsed');
    assert.equal(syncLate.header.codec, 'ALAC');
    assert.equal(syncLate.header.sampleRateHz, 192_000);
    assert.equal(syncLate.header.bitsPerSample, 24);
    assert.equal(syncLate.header.channels, 2);
    assert.equal(syncLate.header.totalFrames, 960_000);
    assert.equal(syncLate.header.durationMs, 5000);
    assert.equal(syncLate.header.lossless, true);

    const fhLate = await open(path.join(dir, 'late-moov-alac.m4a'), 'r');
    try {
      const asyncLate = await readOriginalAudioHeader(fhLate, 'alac', alacLateMoov.byteLength);
      assert.ok(asyncLate);
      assert.equal(asyncLate.codec, 'ALAC');
      assert.equal(asyncLate.sampleRateHz, 192_000);
      assert.equal(asyncLate.bitsPerSample, 24);
      assert.equal(asyncLate.totalFrames, 960_000);
    } finally {
      await fhLate.close();
    }

    // 3. AAC & Opus inside .m4a MUST classify as unsupported_mp4_codec (NEVER ALAC!)
    const syncAac = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, 'lossy-aac.m4a', 'M4A');
    assert.equal(syncAac.kind, 'unsupported_mp4_codec');
    assert.equal(syncAac.codec, 'AAC');
    assert.equal(syncAac.sampleEntryType, 'mp4a');

    const syncOpus = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, 'lossy-opus.m4a', 'M4A');
    assert.equal(syncOpus.kind, 'unsupported_mp4_codec');
    assert.equal(syncOpus.codec, 'OPUS');

    // 4. OneOriginalService accepts verified ALAC and fails closed (409 unsupported_format) on AAC mislabeled as ALAC
    const origSvc = new OneOriginalService(store);
    const metaAlac = await origSvc.prepareOriginalMeta({
      datasetId: 'ds-alac',
      trackId: 'tr-alac-ok',
      localTrackUuid: 'uuid-alac-ok',
      assetId: 'asset-alac-ok',
      versionId: 'lv:alac-ok',
      contentRevision: 'lc:alac-ok',
      fileRevision: '1',
      sourceRootPath: dir,
      relativePath: 'late-moov-alac.m4a',
      isCueSegment: false,
      audio: {
        container: 'M4A',
        codec: 'ALAC',
        sampleRateHz: null,
        bitsPerSample: null,
        channels: null,
        bitrateKbps: null,
        totalFrames: null,
        lossless: true,
      },
      durationMs: null,
    });
    assert.equal(metaAlac.format, 'alac');
    assert.equal(metaAlac.contentType, 'audio/mp4');
    assert.equal(metaAlac.totalFrames, 960_000);
    assert.equal(metaAlac.audioHeader?.sampleRateHz, 192_000);

    await assert.rejects(
      () =>
        origSvc.prepareOriginalMeta({
          datasetId: 'ds-alac',
          trackId: 'tr-fake-alac',
          localTrackUuid: 'uuid-fake-alac',
          assetId: 'asset-fake-alac',
          versionId: 'lv:fake-alac',
          contentRevision: 'lc:fake-alac',
          fileRevision: '1',
          sourceRootPath: dir,
          relativePath: 'lossy-aac.m4a',
          isCueSegment: false,
          audio: {
            container: 'M4A',
            codec: 'ALAC',
            sampleRateHz: 44100,
            bitsPerSample: 16,
            channels: 2,
            bitrateKbps: null,
            totalFrames: null,
            lossless: true,
          },
          durationMs: 5000,
        }),
      (err: unknown) =>
        err instanceof OneOriginalError &&
        err.status === 409 &&
        err.code === 'ORIGINAL_NOT_ELIGIBLE' &&
        err.detail?.reason === 'unsupported_format',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MP3 bounded header probe skips > 8 KiB embedded-artwork ID3v2 and parses Xing VBR frames', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-one-mp3-id3-'));
  try {
    // 64 KiB ID3v2 (well beyond the 8 KiB prefix peek) + Xing header (1000 frames * 1152 = 1,152,000 samples)
    const bigArtMp3 = buildSynthMp3WithLargeId3({ id3PaddingBytes: 64 * 1024, xingFrames: 1000 });
    writeFileSync(path.join(dir, 'big-cover.mp3'), bigArtMp3);

    const syncProbed = probeOriginalAudioHeaderFromAuthorizedPathSync(dir, 'big-cover.mp3', 'MP3');
    assert.equal(syncProbed.kind, 'parsed');
    assert.equal(syncProbed.header.codec, 'MP3');
    assert.equal(syncProbed.header.sampleRateHz, 44_100);
    assert.equal(syncProbed.header.channels, 2);
    assert.equal(syncProbed.header.lossless, false);
    assert.equal(syncProbed.header.totalFrames, 1_152_000);
    assert.equal(syncProbed.header.durationMs, Math.round((1_152_000 / 44_100) * 1000));

    const fh = await open(path.join(dir, 'big-cover.mp3'), 'r');
    try {
      const asyncProbed = await readOriginalAudioHeader(fh, 'mp3', bigArtMp3.byteLength);
      assert.ok(asyncProbed);
      assert.equal(asyncProbed.codec, 'MP3');
      assert.equal(asyncProbed.sampleRateHz, 44_100);
      assert.equal(asyncProbed.channels, 2);
      assert.equal(asyncProbed.totalFrames, 1_152_000);
      assert.equal(asyncProbed.lossless, false);
    } finally {
      await fh.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
