import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeUpnpEffectiveDurationMs } from '../../src/upnp/upnp-media-server.js';
import { readDsdContainerFacts } from '../../src/library/dsd-container-facts.js';
import { SourceWriteFormatError, writeSourceTagRegion } from '../../src/collection/source-write-format.js';
import { parseTolerantCueFile, parseTolerantCueText } from '../../src/governance/tolerant-cue-parser.js';
import { executeLosslessCueSplit } from '../../src/governance/cue-splitter.js';
import { readMobileNeteaseAudioFacts } from '../../src/mobile/netease-audio-facts.js';
import { parseAudioHeaderBuffer } from '../../src/mobile/one-audio-header.js';
import { collectDaily35CloudTasteSignals } from '../../src/recommendations/cloud-taste.js';
import { RecommendationsStore } from '../../src/recommendations/store.js';

function makeSynchsafe(n: number): Buffer {
  return Buffer.from([(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f]);
}

function makeFlacHeader(rate = 96_000, bits = 24, channels = 2, samples = 96_000 * 10): Buffer {
  const b = Buffer.alloc(64);
  b.write('fLaC', 0, 'ascii');
  b[4] = 0x80; // last block, STREAMINFO
  b.writeUIntBE(34, 5, 3);
  b.writeUInt16BE(4096, 8);
  b.writeUInt16BE(4096, 10);
  b.writeBigUInt64BE((BigInt(rate) << 44n) | (BigInt(channels - 1) << 41n) | (BigInt(bits - 1) << 36n) | BigInt(samples), 18);
  return b;
}

function makeDffWithOptionalTrailingId3(trailingId3?: Buffer): Buffer {
  const chunk = (id: string, body: Buffer): Buffer => {
    const hdr = Buffer.alloc(12);
    hdr.write(id, 0, 'ascii');
    hdr.writeBigUInt64BE(BigInt(body.length), 4);
    const pad = body.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
    return Buffer.concat([hdr, body, pad]);
  };
  const fver = chunk('FVER', Buffer.from([1, 5, 0, 0]));
  const fsBody = Buffer.alloc(4);
  fsBody.writeUInt32BE(2_822_400, 0);
  const chnlBody = Buffer.concat([Buffer.from([0, 2]), Buffer.from('SLFTSRGT', 'ascii')]);
  const cmprBody = Buffer.concat([Buffer.from('DSD ', 'ascii'), Buffer.from([14]), Buffer.from('not compressed', 'ascii')]);
  const prop = chunk('PROP', Buffer.concat([Buffer.from('SND ', 'ascii'), chunk('FS  ', fsBody), chunk('CHNL', chnlBody), chunk('CMPR', cmprBody)]));
  const dsd = chunk('DSD ', Buffer.alloc(32, 0x69));
  const inner = Buffer.concat([Buffer.from('DSD ', 'ascii'), fver, prop, dsd]);
  const frm8 = Buffer.alloc(12);
  frm8.write('FRM8', 0, 'ascii');
  frm8.writeBigUInt64BE(BigInt(inner.length), 4);
  return trailingId3 ? Buffer.concat([frm8, inner, trailingId3]) : Buffer.concat([frm8, inner]);
}

test('computeUpnpEffectiveDurationMs preserves CUE tail track duration instead of clamping to 1s', () => {
  // CUE tail track starting 40 minutes into disc with 4-minute segment duration and no endPositionMs
  assert.equal(
    computeUpnpEffectiveDurationMs({
      durationMs: 240_000,
      durationIsSegment: true,
      segmentOriginMs: 2_400_000,
      startPositionMs: 2_400_000,
    }),
    240_000,
  );
  // Seeking 30s into that CUE tail track subtracts only the 30s seek delta
  assert.equal(
    computeUpnpEffectiveDurationMs({
      durationMs: 240_000,
      durationIsSegment: true,
      segmentOriginMs: 2_400_000,
      startPositionMs: 2_430_000,
    }),
    210_000,
  );
  // Explicit endPositionMs takes exact segment bounds
  assert.equal(
    computeUpnpEffectiveDurationMs({
      durationMs: 180_000,
      durationIsSegment: true,
      startPositionMs: 120_000,
      endPositionMs: 300_000,
    }),
    180_000,
  );
  // Normal non-CUE track seek subtracts startPositionMs from total duration
  assert.equal(
    computeUpnpEffectiveDurationMs({
      durationMs: 300_000,
      startPositionMs: 60_000,
    }),
    240_000,
  );
});

test('readDsdContainerFacts accepts valid trailing ID3v2 / ID3 chunks (aligned with Rust formats.rs) and rejects malformed trailing bytes', async () => {
  const id3PayloadEven = Buffer.from('TIT2\x00\x00\x00\x05\x00\x00\x03Test', 'latin1'); // 15 bytes -> total 25 bytes (odd!)
  const id3Odd = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([4, 0, 0]), makeSynchsafe(id3PayloadEven.length), id3PayloadEven]);
  assert.equal(id3Odd.length % 2, 1);

  // 1. Raw trailing ID3v2 without pad
  const validDff = makeDffWithOptionalTrailingId3(id3Odd);
  const facts = await readDsdContainerFacts(validDff.length, async (pos, len) => validDff.subarray(pos, pos + len));
  assert.equal(facts.container, 'DFF');
  assert.equal(facts.sampleRateHz, 2_822_400);
  assert.equal(facts.channels, 2);

  // 2. Raw trailing odd-length ID3v2 with 1-byte 0x00 trailing pad (parity with formats.rs)
  const validDffOddPad = makeDffWithOptionalTrailingId3(Buffer.concat([id3Odd, Buffer.from([0])]));
  const factsOddPad = await readDsdContainerFacts(validDffOddPad.length, async (pos, len) => validDffOddPad.subarray(pos, pos + len));
  assert.equal(factsOddPad.container, 'DFF');

  // 3. Trailing 12-byte 'ID3 ' and 'id3 ' chunks (with odd payload + 0x00 pad)
  for (const tagId of ['ID3 ', 'id3 '] as const) {
    const chunkHdr = Buffer.alloc(12);
    chunkHdr.write(tagId, 0, 'ascii');
    chunkHdr.writeBigUInt64BE(BigInt(id3Odd.length), 4);
    const chunkDff = makeDffWithOptionalTrailingId3(Buffer.concat([chunkHdr, id3Odd, Buffer.from([0])]));
    const chunkFacts = await readDsdContainerFacts(chunkDff.length, async (pos, len) => chunkDff.subarray(pos, pos + len));
    assert.equal(chunkFacts.container, 'DFF');
    assert.equal(chunkFacts.sampleRateHz, 2_822_400);
  }

  // 4. Non-zero trailing pad byte or garbage trailing bytes must still fail closed
  const badPadDff = makeDffWithOptionalTrailingId3(Buffer.concat([id3Odd, Buffer.from([1])]));
  await assert.rejects(readDsdContainerFacts(badPadDff.length, async (pos, len) => badPadDff.subarray(pos, pos + len)));

  const badDff = makeDffWithOptionalTrailingId3(Buffer.from('GARBAGE_BYTES_NOT_ID3'));
  await assert.rejects(readDsdContainerFacts(badDff.length, async (pos, len) => badDff.subarray(pos, pos + len)));
});

test('executeLosslessCueSplit fails closed when host cueNative anchor is null or manifestSha256 mismatches', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-cue-anchor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flacPath = path.join(dir, 'disc.flac');
  fs.writeFileSync(flacPath, makeFlacHeader());
  const tracks = [{
    trackNumber: 1,
    title: 'Track 1',
    artist: 'Artist',
    album: 'Album',
    startMs: 0,
    endMs: 10_000,
    durationMs: 10_000,
    startCdFrames: 0,
    endCdFrames: 750,
    outputFileName: '01 - Track 1.flac',
    alreadyExists: false,
  }];

  // cueNative: null must fail closed immediately without scanning disk fallback paths
  await assert.rejects(
    executeLosslessCueSplit({
      sourcePath: flacPath,
      targetDir: dir,
      sourceFormat: 'FLAC',
      tracks,
      cueNative: null,
    }),
    /未找到经签名与摘要校验通过的内置 cue-ffmpeg 引擎/u,
  );

  // Wrong manifestSha256 must fail closed even if root exists
  await assert.rejects(
    executeLosslessCueSplit({
      sourcePath: flacPath,
      targetDir: dir,
      sourceFormat: 'FLAC',
      tracks,
      cueNative: { root: dir, manifestSha256: '0'.repeat(64) },
    }),
    /未找到经签名与摘要校验通过的内置 cue-ffmpeg 引擎/u,
  );
});

test('writeSourceTagRegion throws aligned INSUFFICIENT_PADDING error issue', () => {
  const streaminfo = Buffer.alloc(34);
  streaminfo.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (15n << 36n) | 44100n, 10);
  const block = (type: number, body: Buffer, last: boolean): Buffer => {
    const h = Buffer.alloc(4);
    h[0] = type | (last ? 0x80 : 0);
    h.writeUIntBE(body.length, 1, 3);
    return Buffer.concat([h, body]);
  };
  // Tiny 4-byte padding block so setting a long title exceeds fixed tag region
  const prefix = Buffer.concat([
    Buffer.from('fLaC', 'ascii'),
    block(0, streaminfo, false),
    block(1, Buffer.alloc(4), true),
    Buffer.from([0xff, 0xf8, 0x00, 0x00]),
  ]);
  assert.throws(
    () => writeSourceTagRegion(prefix, prefix.length + 1024, { fields: { title: { action: 'set', value: 'A'.repeat(200) } } }),
    (err: unknown) => err instanceof SourceWriteFormatError && err.issue === 'INSUFFICIENT_PADDING',
  );
});

test('tolerant-cue-parser decodes UTF-16BE and rejects multi-FILE CUE sheets to prevent misbinding', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-cue-tol-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const singleText = [
    'PERFORMER "陈绮贞"',
    'TITLE "华丽的冒险"',
    'FILE "album.wav" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "旅行的意义"',
    '    INDEX 01 00:00:00',
    '  TRACK 02 AUDIO',
    '    TITLE "腐朽"',
    '    INDEX 01 04:05:00',
  ].join('\r\n');
  const utf16le = Buffer.from(singleText, 'utf16le');
  const utf16be = Buffer.allocUnsafe(2 + utf16le.length);
  utf16be[0] = 0xfe;
  utf16be[1] = 0xff;
  for (let i = 0; i < utf16le.length; i += 2) {
    utf16be[2 + i] = utf16le[i + 1]!;
    utf16be[2 + i + 1] = utf16le[i]!;
  }
  const cuePath = path.join(dir, 'be.cue');
  fs.writeFileSync(cuePath, utf16be);
  const parsed = await parseTolerantCueFile(cuePath);
  assert.ok(parsed);
  assert.equal(parsed.encoding, 'utf16be');
  assert.equal(parsed.albumPerformer, '陈绮贞');
  assert.equal(parsed.tracks.length, 2);

  // Multi-FILE CUE must return null instead of binding track 2 onto track 1's file
  const multiFile = [
    'FILE "01.wav" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "One"',
    '    INDEX 01 00:00:00',
    'FILE "02.wav" WAVE',
    '  TRACK 02 AUDIO',
    '    TITLE "Two"',
    '    INDEX 01 00:00:00',
  ].join('\n');
  assert.equal(parseTolerantCueText(multiFile), null);
});

test('netease-audio-facts and one-audio-header support ID3-prefixed FLAC and bounded zero-padded MP3', async () => {
  const id3Body = Buffer.alloc(128, 0x20);
  const id3 = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([3, 0, 0]), makeSynchsafe(id3Body.length), id3Body]);
  const id3Flac = Buffer.concat([id3, makeFlacHeader(96_000, 24, 2, 96_000 * 5)]);

  const netFacts = await readMobileNeteaseAudioFacts(
    id3Flac.length,
    async (pos, len) => id3Flac.subarray(pos, pos + len),
    new AbortController().signal,
  );
  assert.equal(netFacts.audio.codec, 'flac');
  assert.equal(netFacts.audio.sampleRateHz, 96_000);
  assert.equal(netFacts.audio.bitsPerSample, 24);

  const oneFlac = parseAudioHeaderBuffer(id3Flac, 'FLAC', id3Flac.length);
  assert.ok(oneFlac);
  assert.equal(oneFlac.codec, 'FLAC');
  assert.equal(oneFlac.sampleRateHz, 96_000);
  assert.equal(oneFlac.bitsPerSample, 24);

  // Bounded zero-padded MP3 (512 zero bytes between ID3 and first MPEG frame)
  const mp3Frames = Buffer.alloc(1200);
  mp3Frames.set([0xff, 0xfb, 0x90, 0x00], 0);
  mp3Frames.set([0xff, 0xfb, 0x90, 0x00], 417);
  const paddedMp3 = Buffer.concat([id3, Buffer.alloc(512, 0), mp3Frames]);
  const mp3Facts = await readMobileNeteaseAudioFacts(
    paddedMp3.length,
    async (pos, len) => paddedMp3.subarray(pos, pos + len),
    new AbortController().signal,
  );
  assert.equal(mp3Facts.audio.codec, 'mp3');
  assert.equal(mp3Facts.audio.sampleRateHz, 44_100);
  assert.equal(mp3Facts.audio.bitrateKbps, 128);
});

test('cloud-taste aborts underlying NetEase request on timeout and prunes expired cache rows', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-cloud-abort-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new RecommendationsStore(path.join(dir, 'rec.sqlite'));
  t.after(() => store.close());

  const nowMs = Date.now() + 10 * 3_600_000;
  // Insert an already-expired cache row (ttlMs=60s written 120s before nowMs)
  store.setCloudTasteCache('expired_key_test', { ok: true }, 60_000, nowMs - 120_000);
  assert.equal(store.getCloudTasteCache('expired_key_test', nowMs), undefined);

  let aborted = false;
  let searchArtistsSignalSeen = false;
  const fakeNetease = {
    configured: true,
    async getDailyRecommendations(opts?: { signal?: AbortSignal }) {
      return await new Promise<never>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        }, { once: true });
      });
    },
    async getUserPlaylists(opts?: { signal?: AbortSignal }) {
      searchArtistsSignalSeen = Boolean(opts?.signal);
      return [];
    },
    async searchArtists(_q: string, _page: { offset: number; limit: number }, opts?: { signal?: AbortSignal }) {
      searchArtistsSignalSeen = Boolean(opts?.signal);
      return { items: [], offset: 0, limit: 3, total: 0, hasMore: false };
    },
  };

  // Keep Node event loop alive for the mock Promise (cloud-taste unrefs its internal timer)
  const keepAlive = setTimeout(() => {}, 500);
  try {
    await collectDaily35CloudTasteSignals({
      store,
      netease: fakeNetease as never,
      accountDomain: 'mousa:owner',
      recommendationDate: '2026-12-25',
      seeds: [],
      nowMs,
      totalBudgetMs: 900,
      perCallTimeoutMs: 40,
    });
  } finally {
    clearTimeout(keepAlive);
  }

  assert.equal(aborted, true, 'timed-out cloud-taste request must abort its AbortController signal');
  assert.equal(searchArtistsSignalSeen, true, 'getUserPlaylists must receive AbortSignal via NeteaseRequestOptions');
});
