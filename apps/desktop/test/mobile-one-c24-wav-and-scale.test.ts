import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  MOBILE_ONE_CONTRACT_VERSION,
  type AudioTrackLoudnessResult,
  type MobilePairingClaim,
  type MobileRefreshRequest,
  type MousaHeartPlaylistEntry,
} from '@music-bridge/contracts';
import { createMobileAuthCrypto } from '../../../packages/bridge-core/src/mobile/auth-crypto.js';
import { createMobileAuthService } from '../../../packages/bridge-core/src/mobile/auth-service.js';
import {
  parseAudioHeaderBuffer,
  readOriginalAudioHeaderFromAuthorizedPathSync,
} from '../../../packages/bridge-core/src/mobile/one-audio-header.js';
import { classifyOneOriginalFormat } from '../../../packages/bridge-core/src/mobile/one-original-service.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  type Mobile001Backend,
  type MobileAuthPersistence,
} from '../../../packages/bridge-core/src/mobile/types.js';
import { computeRecordingIdentity } from '../../../packages/bridge-core/src/recommendations/recording-identity.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend } from '../src/main/mobile-one-backend.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';
import { loadOrCreateMobileIdentity } from '../src/main/mobile-tls-identity.js';

import os from 'node:os';
const TMP_ROOT = process.env.TMPDIR || os.tmpdir();

const WAV_SUBFORMAT_PCM = Buffer.from([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);
const WAV_SUBFORMAT_FLOAT = Buffer.from([
  0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);
const WAV_SUBFORMAT_UNKNOWN = Buffer.from([
  0x99, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

function makeTempDir(prefix: string): string {
  mkdirSync(TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TMP_ROOT, prefix));
}

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildWav(opts: {
  sampleRateHz: number;
  containerBits: 16 | 24 | 32;
  validBits?: number;
  channels: number;
  totalFrames: number;
  audioFormat?: 1 | 2 | 3 | 6 | 7 | 0xfffe;
  subFormat?: Buffer;
  leadingJunkBytes?: number;
  dataBeforeFmt?: boolean;
  rf64?: boolean;
  claimedDataBytes?: number;
}): Buffer {
  const audioFormat = opts.audioFormat ?? 1;
  const blockAlign = opts.channels * (opts.containerBits / 8);
  const actualDataBytes = opts.totalFrames * blockAlign;
  const declaredDataBytes = opts.claimedDataBytes ?? actualDataBytes;
  const byteRate = opts.sampleRateHz * blockAlign;

  const pcm = Buffer.alloc(actualDataBytes);
  for (let i = 0; i < actualDataBytes; i++) {
    pcm[i] = (i * 31 + 17) & 0xff;
  }

  let fmtChunk: Buffer;
  if (audioFormat === 0xfffe) {
    fmtChunk = Buffer.alloc(8 + 40);
    fmtChunk.write('fmt ', 0, 'ascii');
    fmtChunk.writeUInt32LE(40, 4);
    fmtChunk.writeUInt16LE(0xfffe, 8);
    fmtChunk.writeUInt16LE(opts.channels, 10);
    fmtChunk.writeUInt32LE(opts.sampleRateHz, 12);
    fmtChunk.writeUInt32LE(byteRate, 16);
    fmtChunk.writeUInt16LE(blockAlign, 20);
    fmtChunk.writeUInt16LE(opts.containerBits, 22);
    fmtChunk.writeUInt16LE(22, 24);
    fmtChunk.writeUInt16LE(opts.validBits ?? opts.containerBits, 26);
    fmtChunk.writeUInt32LE(0x03, 28);
    (opts.subFormat ?? WAV_SUBFORMAT_PCM).copy(fmtChunk, 32);
  } else {
    fmtChunk = Buffer.alloc(8 + 16);
    fmtChunk.write('fmt ', 0, 'ascii');
    fmtChunk.writeUInt32LE(16, 4);
    fmtChunk.writeUInt16LE(audioFormat, 8);
    fmtChunk.writeUInt16LE(opts.channels, 10);
    fmtChunk.writeUInt32LE(opts.sampleRateHz, 12);
    fmtChunk.writeUInt32LE(byteRate, 16);
    fmtChunk.writeUInt16LE(blockAlign, 20);
    fmtChunk.writeUInt16LE(opts.containerBits, 22);
  }

  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0, 'ascii');
  dataHdr.writeUInt32LE(opts.rf64 ? 0xffffffff : declaredDataBytes, 4);
  const dataChunk = Buffer.concat([dataHdr, pcm, actualDataBytes % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);

  const chunks: Buffer[] = [];
  if (opts.rf64) {
    const ds64 = Buffer.alloc(8 + 28);
    ds64.write('ds64', 0, 'ascii');
    ds64.writeUInt32LE(28, 4);
    ds64.writeBigUInt64LE(BigInt(actualDataBytes + 128), 8);
    ds64.writeBigUInt64LE(BigInt(declaredDataBytes), 16);
    ds64.writeBigUInt64LE(BigInt(opts.totalFrames), 24);
    ds64.writeUInt32LE(0, 32);
    chunks.push(ds64);
  }
  if (opts.leadingJunkBytes && opts.leadingJunkBytes > 0) {
    const pad = opts.leadingJunkBytes % 2 === 0 ? opts.leadingJunkBytes : opts.leadingJunkBytes + 1;
    const junk = Buffer.alloc(8 + pad, 0x58);
    junk.write('id3 ', 0, 'ascii');
    junk.writeUInt32LE(pad, 4);
    chunks.push(junk);
  }
  if (opts.dataBeforeFmt) {
    chunks.push(dataChunk, fmtChunk);
  } else {
    chunks.push(fmtChunk, dataChunk);
  }

  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write(opts.rf64 ? 'RF64' : 'RIFF', 0, 'ascii');
  riff.writeUInt32LE(opts.rf64 ? 0xffffffff : 4 + body.byteLength, 4);
  riff.write('WAVE', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

function buildFlac(
  targetBytes: number,
  seedByte: number,
  spec: { sampleRateHz: number; bitsPerSample: number; channels: number; totalFrames: number },
): Buffer {
  const buf = Buffer.alloc(targetBytes, seedByte);
  Buffer.from('fLaC', 'ascii').copy(buf, 0);
  buf.writeUInt32BE(0x80000022, 4);
  buf.writeUInt16BE(4096, 8);
  buf.writeUInt16BE(4096, 10);
  const sr = spec.sampleRateHz & 0xfffff;
  const ch = (spec.channels - 1) & 0x07;
  const bps = (spec.bitsPerSample - 1) & 0x1f;
  const high4 = Math.floor(spec.totalFrames / 4_294_967_296) & 0x0f;
  const low32 = spec.totalFrames >>> 0;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = ((bps & 0x0f) << 4) | high4;
  buf.writeUInt32BE(low32, 22);
  return buf;
}

function initOfficialSchema(db: DatabaseSync, gov: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots(id TEXT PRIMARY KEY,source_root_id TEXT NOT NULL REFERENCES source_roots(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY,root_id TEXT NOT NULL REFERENCES local_catalog_roots(id),source_root_id TEXT NOT NULL REFERENCES source_roots(id),relative TEXT NOT NULL,sha256 TEXT,data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY,asset_id TEXT NOT NULL REFERENCES local_catalog_assets(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_editions(id TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_edition_tracks(id TEXT PRIMARY KEY,edition_id TEXT NOT NULL REFERENCES local_catalog_editions(id),track_id TEXT NOT NULL REFERENCES local_catalog_tracks(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_observations(id TEXT PRIMARY KEY,track_id TEXT NOT NULL REFERENCES local_catalog_tracks(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY REFERENCES local_catalog_tracks(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_ledger(command_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,operation TEXT NOT NULL,request TEXT NOT NULL,result TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;
    CREATE TABLE local_scan_file_state(library_root_id TEXT NOT NULL,relative TEXT NOT NULL,job_id TEXT NOT NULL,batch_id TEXT NOT NULL,asset_id TEXT,track_id TEXT,data TEXT NOT NULL,PRIMARY KEY(library_root_id,relative)) STRICT;
    CREATE UNIQUE INDEX local_catalog_root_binding ON local_catalog_roots(source_root_id);
    CREATE INDEX local_catalog_tracks_asset ON local_catalog_tracks(asset_id);
    CREATE INDEX local_catalog_observations_track ON local_catalog_observations(track_id);
    CREATE UNIQUE INDEX local_catalog_edition_sequence ON local_catalog_edition_tracks(edition_id,json_extract(data,'$.sequence')) WHERE json_extract(data,'$.active')=1;
    CREATE INDEX local_scan_catalog_locator ON local_catalog_assets(root_id,relative);
    CREATE INDEX local_scan_state_asset ON local_scan_file_state(asset_id);
  `);
  gov.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE track_governance_overlay (
      track_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'playable_track',
      title TEXT, artist TEXT, canonical_artist TEXT, album TEXT, year INTEGER,
      confidence REAL NOT NULL DEFAULT 1.0, rule_source TEXT NOT NULL DEFAULT 'auto',
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_gov_overlay_role ON track_governance_overlay(role);
    CREATE TABLE governance_track_source_bindings (
      track_id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, root_id TEXT NOT NULL,
      relative_dir TEXT NOT NULL, relative_path TEXT NOT NULL, source_role TEXT NOT NULL,
      primary_track_id TEXT, reason TEXT, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX idx_gov_tsb_role ON governance_track_source_bindings(source_role);
    CREATE TABLE duration_cache (
      asset_id TEXT PRIMARY KEY, relative TEXT NOT NULL, duration_ms INTEGER NOT NULL,
      sample_rate INTEGER, bit_depth INTEGER, channels INTEGER, scanned_at INTEGER NOT NULL
    ) STRICT;
  `);
}

async function httpsReq(input: {
  baseUrl: string;
  method: string;
  path: string;
  token?: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: Record<string, string>; raw: Buffer; json: any }> {
  const url = new URL(input.path, input.baseUrl);
  const bodyBuf =
    input.body === undefined
      ? undefined
      : Buffer.isBuffer(input.body)
        ? input.body
        : Buffer.from(JSON.stringify(input.body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: input.method,
        rejectUnauthorized: false,
        headers: {
          ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
          ...(bodyBuf ? { 'content-type': 'application/json', 'content-length': String(bodyBuf.byteLength) } : {}),
          ...(input.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const hdrs: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') hdrs[k.toLowerCase()] = v;
            else if (Array.isArray(v)) hdrs[k.toLowerCase()] = v.join(', ');
          }
          let json: any = null;
          if ((hdrs['content-type'] ?? '').includes('json')) {
            try { json = JSON.parse(raw.toString('utf8')); } catch { json = null; }
          }
          resolve({ status: res.statusCode ?? 0, headers: hdrs, raw, json });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

test('MO706-C24 ① WAV 音频头边界解析：PCM/Float/EXTENSIBLE/大块元数据/逆序/RF64 与非 PCM/截断拒绝', () => {
  const dir = makeTempDir('c24-wav-hdr-');
  try {
    // 1. Standard 44.1k/16-bit PCM
    const wav4416 = buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 44100 });
    const h4416 = parseAudioHeaderBuffer(wav4416, 'WAV', wav4416.byteLength);
    assert.ok(h4416);
    assert.equal(h4416.sampleRateHz, 44100);
    assert.equal(h4416.bitsPerSample, 16);
    assert.equal(h4416.channels, 2);
    assert.equal(h4416.totalFrames, 44100);
    assert.equal(h4416.durationMs, 1000);
    assert.equal(h4416.codec, 'PCM');
    assert.equal(h4416.lossless, true);

    // 2. 48k/32-bit IEEE Float PCM
    const wavFloat = buildWav({ sampleRateHz: 48000, containerBits: 32, channels: 2, totalFrames: 24000, audioFormat: 3 });
    const hFloat = parseAudioHeaderBuffer(wavFloat, 'WAVE', wavFloat.byteLength);
    assert.ok(hFloat);
    assert.equal(hFloat.codec, 'PCM_FLOAT');
    assert.equal(hFloat.bitsPerSample, 32);
    assert.equal(hFloat.totalFrames, 24000);

    // 3. WAVE_FORMAT_EXTENSIBLE (0xfffe) with 24 valid bits inside 32-bit container
    const wavExtPcm = buildWav({
      sampleRateHz: 96000,
      containerBits: 32,
      validBits: 24,
      channels: 2,
      totalFrames: 48000,
      audioFormat: 0xfffe,
      subFormat: WAV_SUBFORMAT_PCM,
    });
    const hExtPcm = parseAudioHeaderBuffer(wavExtPcm, 'WAV', wavExtPcm.byteLength);
    assert.ok(hExtPcm);
    assert.equal(hExtPcm.codec, 'PCM');
    assert.equal(hExtPcm.bitsPerSample, 24);
    assert.equal(hExtPcm.totalFrames, 48000);

    // 4. WAVE_FORMAT_EXTENSIBLE IEEE Float
    const wavExtFloat = buildWav({
      sampleRateHz: 48000,
      containerBits: 32,
      channels: 2,
      totalFrames: 12000,
      audioFormat: 0xfffe,
      subFormat: WAV_SUBFORMAT_FLOAT,
    });
    const hExtFloat = parseAudioHeaderBuffer(wavExtFloat, 'WAV', wavExtFloat.byteLength);
    assert.ok(hExtFloat);
    assert.equal(hExtFloat.codec, 'PCM_FLOAT');

    // 5. Reject EXTENSIBLE unknown SubFormat & compressed ADPCM / A-law / mu-law
    const wavExtBad = buildWav({
      sampleRateHz: 44100,
      containerBits: 16,
      channels: 2,
      totalFrames: 1000,
      audioFormat: 0xfffe,
      subFormat: WAV_SUBFORMAT_UNKNOWN,
    });
    assert.equal(parseAudioHeaderBuffer(wavExtBad, 'WAV', wavExtBad.byteLength), null);
    for (const badFmt of [2, 6, 7] as const) {
      const badBuf = buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 1000, audioFormat: badFmt });
      assert.equal(parseAudioHeaderBuffer(badBuf, 'WAV', badBuf.byteLength), null);
    }

    // 6. Non-PCM WAV codec classification rejects ADPCM/MP3/ALAW/ULAW while accepting PCM/WAV
    assert.equal(
      classifyOneOriginalFormat({ container: 'WAVE', codec: 'ADPCM', sampleRateHz: 44100, bitsPerSample: 4, channels: 2, bitrateKbps: null, totalFrames: null, lossless: false }, false).eligible,
      false,
    );
    assert.equal(
      classifyOneOriginalFormat({ container: 'WAV', codec: 'MP3', sampleRateHz: 44100, bitsPerSample: null, channels: 2, bitrateKbps: 128, totalFrames: null, lossless: false }, false).eligible,
      false,
    );
    assert.equal(
      classifyOneOriginalFormat({ container: 'WAVE', codec: 'PCM', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 1411, totalFrames: 44100, lossless: true }, false).eligible,
      true,
    );

    // 7. Leading > 20 KiB id3 chunk + reverse (data before fmt) + RF64/ds64 via disk chunk-skipper
    const wavBigId3 = buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 22050, leadingJunkBytes: 24_576 });
    writeFileSync(path.join(dir, 'big-id3.wav'), wavBigId3);
    const hBigId3 = readOriginalAudioHeaderFromAuthorizedPathSync(dir, 'big-id3.wav', 'WAV');
    assert.ok(hBigId3);
    assert.equal(hBigId3.sampleRateHz, 44100);
    assert.equal(hBigId3.bitsPerSample, 16);
    assert.equal(hBigId3.totalFrames, 22050);
    assert.equal(hBigId3.codec, 'PCM');

    const wavReverse = buildWav({ sampleRateHz: 96000, containerBits: 24, channels: 2, totalFrames: 16000, dataBeforeFmt: true });
    writeFileSync(path.join(dir, 'reverse.wav'), wavReverse);
    const hReverse = readOriginalAudioHeaderFromAuthorizedPathSync(dir, 'reverse.wav', 'WAV');
    assert.ok(hReverse);
    assert.equal(hReverse.sampleRateHz, 96000);
    assert.equal(hReverse.bitsPerSample, 24);
    assert.equal(hReverse.totalFrames, 16000);

    const wavRf64 = buildWav({ sampleRateHz: 48000, containerBits: 24, channels: 2, totalFrames: 12000, rf64: true });
    writeFileSync(path.join(dir, 'rf64.wav'), wavRf64);
    const hRf64 = readOriginalAudioHeaderFromAuthorizedPathSync(dir, 'rf64.wav', 'WAV');
    assert.ok(hRf64);
    assert.equal(hRf64.sampleRateHz, 48000);
    assert.equal(hRf64.totalFrames, 12000);

    // 8. Corrupt header claiming larger data size than actual file MUST NOT fabricate totalFrames
    const wavTrunc = buildWav({
      sampleRateHz: 44100,
      containerBits: 16,
      channels: 2,
      totalFrames: 1000,
      claimedDataBytes: 9_999_999,
    });
    const hTrunc = parseAudioHeaderBuffer(wavTrunc, 'WAV', wavTrunc.byteLength);
    assert.ok(hTrunc);
    assert.equal(hTrunc.totalFrames, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MO706-C24 ②③ WAV 原件全链路 + 10 类底账隐藏边界 + WAL 实时失效 + 首页/收件箱选版一致与多页红心分页', async () => {
  const workDir = makeTempDir('c24-e2e-');
  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(libDir, { recursive: true });

  const dbPath = path.join(dataDir, 'collection.v1.sqlite');
  const govPath = path.join(dataDir, 'library-governance.v1.sqlite');
  const datasetId = randomUUID();

  let server: ReturnType<typeof createMobileHttpsServer> | null = null;
  let auth: ReturnType<typeof createMobileAuthService> | null = null;
  let store: OneSyncStore | null = null;

  try {
    const db = new DatabaseSync(dbPath);
    const gov = new DatabaseSync(govPath);
    initOfficialSchema(db, gov);

    const srcAuth = randomUUID();
    const srcUnauth = randomUUID();
    const srcRef = randomUUID();
    const rootLib = randomUUID();
    const rootUnauth = randomUUID();
    const rootRef = randomUUID();

    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(srcAuth, JSON.stringify({ id: srcAuth, authorized: true, path: libDir }));
    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(srcUnauth, JSON.stringify({ id: srcUnauth, authorized: false, path: '/denied' }));
    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(srcRef, JSON.stringify({ id: srcRef, authorized: true, path: libDir }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(rootLib, srcAuth, JSON.stringify({ id: rootLib, sourceRootId: srcAuth, role: 'library', revision: 'rev-live' }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(rootUnauth, srcUnauth, JSON.stringify({ id: rootUnauth, sourceRootId: srcUnauth, role: 'library', revision: 'rev-live' }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(rootRef, srcRef, JSON.stringify({ id: rootRef, sourceRootId: srcRef, role: 'recording-reference', revision: 'rev-live' }));

    const writeAudio = (rel: string, buf: Buffer): Buffer => {
      const abs = path.join(libDir, ...rel.split('/'));
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, buf);
      return buf;
    };

    const wavA = writeAudio('歌手甲/专辑甲/01 单曲WAV.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 44100 }));
    const wavLargeId3 = writeAudio('歌手甲/专辑甲/02 大头WAV.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 22050, leadingJunkBytes: 20_480 }));
    const wavMulti1 = writeAudio('歌手乙/双WAV版A/01 同录双版.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 44100 }));
    const wavMulti2 = writeAudio('歌手乙/双WAV版B/01 同录双版.wav', buildWav({ sampleRateHz: 96000, containerBits: 24, channels: 2, totalFrames: 96000, audioFormat: 0xfffe, subFormat: WAV_SUBFORMAT_PCM }));
    const wavWithDup = writeAudio('歌手丙/单版专辑/01 无重复冲突.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 44100 }));
    const wavDupHidden = writeAudio('歌手丙/归档重复/01 无重复冲突.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 44100 }));
    const wavDynA = writeAudio('歌手丁/动态抑制A/01 实时治理曲.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 44100 }));
    const wavDynB = writeAudio('歌手丁/动态抑制B/01 实时治理曲.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 44100 }));
    const wavAdpcm = writeAudio('歌手戊/非标准/01 压缩ADPCM.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 2000, audioFormat: 2 }));
    const flacA = writeAudio('歌手己/FLAC兼容/01 兼容FLAC.flac', buildFlac(65_536, 0x42, { sampleRateHz: 96000, bitsPerSample: 24, channels: 2, totalFrames: 96000 }));
    writeAudio('歌手甲/专辑甲/CDImage.wav', buildWav({ sampleRateHz: 44100, containerBits: 16, channels: 2, totalFrames: 88200 }));

    let lSeq = 1;
    const addTrack = (cfg: {
      rel: string;
      title: string;
      artist: string;
      album: string;
      rootId?: string;
      sourceRootId?: string;
      rootRevision?: string;
      status?: string;
      scan?: Record<string, unknown> | null;
      durCache?: { durationMs: number; sampleRate: number; bitDepth: number; channels: number };
      createdAt?: string;
    }) => {
      const tid = randomUUID();
      const aid = randomUUID();
      const rid = cfg.rootId ?? rootLib;
      const srid = cfg.sourceRootId ?? srcAuth;
      db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, NULL, ?)').run(
        aid,
        rid,
        srid,
        cfg.rel,
        JSON.stringify({
          id: aid,
          libraryRootId: rid,
          sourceRootId: srid,
          rootRevision: cfg.rootRevision ?? 'rev-live',
          fileRevision: 'f1',
          locationRevision: 'l1',
          ...(cfg.status ? { status: cfg.status } : {}),
        }),
      );
      db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: 's1', segment: null }));
      db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(
        randomUUID(),
        tid,
        JSON.stringify({ fields: { title: cfg.title, artist: cfg.artist, album: cfg.album, track: '1', disc: '1' } }),
      );
      if (cfg.scan) {
        db.prepare('INSERT INTO local_scan_file_state VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          rid,
          cfg.rel,
          'j1',
          'b1',
          aid,
          tid,
          JSON.stringify({ readFacts: { technical: cfg.scan, coverEvidence: [], readEvidence: [] } }),
        );
      }
      if (cfg.durCache) {
        gov.prepare('INSERT INTO duration_cache VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          aid,
          cfg.rel,
          cfg.durCache.durationMs,
          cfg.durCache.sampleRate,
          cfg.durCache.bitDepth,
          cfg.durCache.channels,
          Date.now(),
        );
      }
      const seq = lSeq++;
      db.prepare('INSERT INTO local_catalog_ledger VALUES (?, ?, ?, ?, ?, ?)').run(
        `c24-${seq}`,
        `fp-${seq}`,
        'create-track',
        '{}',
        JSON.stringify({ id: tid, assetId: aid }),
        cfg.createdAt ?? `2026-12-18T10:00:${String(seq).padStart(2, '0')}.000Z`,
      );
      return { tid, aid };
    };

    const wavTech44 = { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 };
    const wavTech96 = { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 96000, channels: 2, bitsPerSample: 24, durationSeconds: 1.0 };

    // 8 visible available tracks
    const tWavA = addTrack({ rel: '歌手甲/专辑甲/01 单曲WAV.wav', title: '单曲WAV', artist: '歌手甲', album: '专辑甲', scan: wavTech44 });
    const tWavLarge = addTrack({ rel: '歌手甲/专辑甲/02 大头WAV.wav', title: '大头WAV', artist: '歌手甲', album: '专辑甲', scan: null, durCache: { durationMs: 500, sampleRate: 44100, bitDepth: 16, channels: 2 } });
    const tMulti1 = addTrack({ rel: '歌手乙/双WAV版A/01 同录双版.wav', title: '同录双版', artist: '歌手乙', album: '双WAV版A', scan: wavTech44 });
    const tMulti2 = addTrack({ rel: '歌手乙/双WAV版B/01 同录双版.wav', title: '同录双版', artist: '歌手乙', album: '双WAV版B', scan: wavTech96 });
    const tWithDup = addTrack({ rel: '歌手丙/单版专辑/01 无重复冲突.wav', title: '无重复冲突', artist: '歌手丙', album: '单版专辑', scan: wavTech44 });
    const tDynA = addTrack({ rel: '歌手丁/动态抑制A/01 实时治理曲.wav', title: '实时治理曲', artist: '歌手丁', album: '动态抑制A', scan: wavTech44 });
    const tDynB = addTrack({ rel: '歌手丁/动态抑制B/01 实时治理曲.wav', title: '实时治理曲', artist: '歌手丁', album: '动态抑制B', scan: wavTech44 });
    const tAdpcm = addTrack({ rel: '歌手戊/非标准/01 压缩ADPCM.wav', title: '压缩ADPCM', artist: '歌手戊', album: '非标准', scan: { container: 'WAVE', codec: 'WAVE', lossless: false, sampleRateHz: 44100, channels: 2, bitsPerSample: 4, durationSeconds: 1.0 } });
    const tFlacA = addTrack({ rel: '歌手己/FLAC兼容/01 兼容FLAC.flac', title: '兼容FLAC', artist: '歌手己', album: 'FLAC兼容', scan: { container: 'FLAC', codec: 'FLAC', lossless: true, sampleRateHz: 96000, channels: 2, bitsPerSample: 24, durationSeconds: 1.0 } });

    // 10 hidden / unavailable underlying tracks covering EVERY visibility boundary!
    const tWhole = addTrack({ rel: '歌手甲/专辑甲/CDImage.wav', title: 'CDImage', artist: '歌手甲', album: '专辑甲', scan: wavTech44, createdAt: '2026-12-19T09:00:00.000Z' });
    const tSacd = addTrack({ rel: '隐藏/sacd.iso', title: 'SACD母盘', artist: '隐藏', album: '隐藏', scan: wavTech44 });
    const tSupRedundant = addTrack({ rel: '歌手丙/归档重复/01 无重复冲突.wav', title: '无重复冲突', artist: '歌手丙', album: '归档重复', scan: wavTech44 });
    const tSupCorrupt = addTrack({ rel: '隐藏/corrupt.wav', title: '损坏副本', artist: '隐藏', album: '隐藏', scan: wavTech44 });
    const tSupManual = addTrack({ rel: '隐藏/manual.wav', title: '手动隐藏', artist: '隐藏', album: '隐藏', scan: wavTech44 });
    const tSupMirror = addTrack({ rel: '隐藏/mirror.wav', title: '整轨镜像', artist: '隐藏', album: '隐藏', scan: wavTech44 });
    const tRefRoot = addTrack({ rel: '参考/ref.wav', title: '参考根录音', artist: '歌手甲', album: '参考', rootId: rootRef, sourceRootId: srcRef, scan: wavTech44, createdAt: '2026-12-19T10:00:00.000Z' });
    const tStaleRev = addTrack({ rel: '旧代次/stale.wav', title: '旧根代次', artist: '隐藏', album: '隐藏', rootRevision: 'rev-old', scan: wavTech44 });
    const tUnauth = addTrack({ rel: '未授权/unauth.wav', title: '未授权曲', artist: '未授权', album: '未授权', rootId: rootUnauth, sourceRootId: srcUnauth, scan: wavTech44 });
    const tMissing = addTrack({ rel: '缺失/missing.wav', title: '缺失曲', artist: '缺失', album: '缺失', status: 'missing', scan: wavTech44 });

    const now = Date.now();
    gov.prepare('INSERT INTO track_governance_overlay VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 1.0, ?, ?)').run(tWhole.tid, 'whole_disc_master', 'cue', now);
    gov.prepare('INSERT INTO track_governance_overlay VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 1.0, ?, ?)').run(tSacd.tid, 'sacd_iso_master', 'sacd', now);
    const addBind = (t: { tid: string; aid: string }, rel: string, role: string) =>
      gov.prepare('INSERT INTO governance_track_source_bindings VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)').run(
        t.tid, t.aid, rootLib, path.posix.dirname(rel), rel, role, role, now,
      );
    addBind(tSupRedundant, '歌手丙/归档重复/01 无重复冲突.wav', 'redundant_format_archived');
    addBind(tSupCorrupt, '隐藏/corrupt.wav', 'corrupted_duplicate');
    addBind(tSupManual, '隐藏/manual.wav', 'manual_hidden');
    addBind(tSupMirror, '隐藏/mirror.wav', 'whole_disc_mirror');
    db.close();
    gov.close();

    // Build 22 hearts to test multi-page pagination + every heart edge case
    const hearts: MousaHeartPlaylistEntry[] = [];
    const pushHeart = (spec: {
      title: string;
      artists: string[];
      album: string;
      durationMs: number;
      sourceKind: 'local' | 'netease';
      sourceEntityId: string;
      observedAt: number;
    }) => {
      const id = computeRecordingIdentity({ title: spec.title, artists: spec.artists, album: spec.album, durationMs: spec.durationMs });
      hearts.push({
        recording: {
          recordingId: id.recordingId,
          workKey: id.workKey,
          title: spec.title,
          artists: spec.artists,
          album: spec.album,
          durationMs: spec.durationMs,
          sources: [{ sourceKind: spec.sourceKind, sourceEntityId: spec.sourceEntityId, trackId: spec.sourceEntityId, playable: true }],
        },
        sources: [{ sourceKind: spec.sourceKind, sourceEntityId: spec.sourceEntityId, likedAt: spec.observedAt }],
        firstObservedAt: spec.observedAt,
        updatedAt: spec.observedAt,
      } as unknown as MousaHeartPlaylistEntry);
      return id.recordingId;
    };

    const baseT = Date.parse('2026-12-19T00:00:00.000Z');
    const recWavA = pushHeart({ title: '单曲WAV', artists: ['歌手甲'], album: '专辑甲', durationMs: 1000, sourceKind: 'local', sourceEntityId: tWavA.tid, observedAt: baseT + 30_000 });
    const recWavLarge = pushHeart({ title: '大头WAV', artists: ['歌手甲'], album: '专辑甲', durationMs: 500, sourceKind: 'local', sourceEntityId: tWavLarge.tid, observedAt: baseT + 29_000 });
    const recMulti = pushHeart({ title: '同录双版', artists: ['歌手乙'], album: '双WAV版A', durationMs: 1000, sourceKind: 'local', sourceEntityId: tMulti1.tid, observedAt: baseT + 28_000 });
    const recWithDup = pushHeart({ title: '无重复冲突', artists: ['歌手丙'], album: '单版专辑', durationMs: 1000, sourceKind: 'local', sourceEntityId: tWithDup.tid, observedAt: baseT + 27_000 });
    const recDyn = pushHeart({ title: '实时治理曲', artists: ['歌手丁'], album: '动态抑制A', durationMs: 1000, sourceKind: 'local', sourceEntityId: tDynA.tid, observedAt: baseT + 26_000 });
    const recAdpcm = pushHeart({ title: '压缩ADPCM', artists: ['歌手戊'], album: '非标准', durationMs: 1000, sourceKind: 'local', sourceEntityId: tAdpcm.tid, observedAt: baseT + 25_000 });
    const recSameWorkLive = pushHeart({ title: '单曲WAV (Live)', artists: ['歌手甲'], album: '现场', durationMs: 1000, sourceKind: 'netease', sourceEntityId: 'ne-live', observedAt: baseT + 24_000 });
    const recSameWorkCantonese = pushHeart({ title: '单曲WAV (粤语版)', artists: ['歌手甲'], album: '粤语', durationMs: 1000, sourceKind: 'netease', sourceEntityId: 'ne-yue', observedAt: baseT + 23_000 });
    const recDiffArtist = pushHeart({ title: '单曲WAV', artists: ['不同艺人'], album: '其他', durationMs: 1000, sourceKind: 'netease', sourceEntityId: 'ne-diff-art', observedAt: baseT + 22_000 });
    const recUnauth = pushHeart({ title: '未授权曲', artists: ['未授权'], album: '未授权', durationMs: 1000, sourceKind: 'local', sourceEntityId: tUnauth.tid, observedAt: baseT + 21_000 });
    const recFlac = pushHeart({ title: '兼容FLAC', artists: ['歌手己'], album: 'FLAC兼容', durationMs: 1000, sourceKind: 'local', sourceEntityId: tFlacA.tid, observedAt: baseT + 20_000 });
    // Pad with 11 online-only hearts so total hearts = 22 (forces 5 pages at pageSize=5!)
    for (let k = 0; k < 11; k++) {
      pushHeart({ title: `仅在线分页曲${k}`, artists: [`在线艺人${k}`], album: '在线集', durationMs: 180_000, sourceKind: 'netease', sourceEntityId: `ne-pad-${k}`, observedAt: baseT + k * 1000 });
    }

    const loudMap = new Map<string, AudioTrackLoudnessResult>([
      [tWavA.tid, { found: true, integratedLufs: -13.5, truePeakDbtp: -0.7 }],
      [tMulti2.tid, { found: true, integratedLufs: -15.2, truePeakDbtp: -1.4 }],
      [tFlacA.tid, { found: true, integratedLufs: -14.0, truePeakDbtp: -1.0 }],
    ]);

    const port = createDesktopMobileOnePort({
      getDataDirectory: () => dataDir,
      listHearts: async ({ offset, limit }) => ({ total: hearts.length, items: hearts.slice(offset, offset + limit) } as any),
      toggleHeart: async () => { throw new Error('unused'); },
      getTrackLoudness: async (id) => loudMap.get(id) ?? { found: false },
    });

    const tlsKey = randomBytes(32);
    const identity = await loadOrCreateMobileIdentity({
      directory: path.join(workDir, 'identity'),
      hosts: ['127.0.0.1'],
      secretProtector: {
        encryptString(v) {
          const iv = randomBytes(12);
          const c = createCipheriv('aes-256-gcm', tlsKey, iv);
          const body = Buffer.concat([c.update(v, 'utf8'), c.final()]);
          return Buffer.concat([iv, c.getAuthTag(), body]);
        },
        decryptString(v) {
          const c = createDecipheriv('aes-256-gcm', tlsKey, v.subarray(0, 12));
          c.setAuthTag(v.subarray(12, 28));
          return Buffer.concat([c.update(v.subarray(28)), c.final()]).toString('utf8');
        },
      },
    });
    const family = new FamilyDirectory(workDir);
    family.inventory([]);
    let sealed: { datasetId: string; revision: number; commitId: string; sealed: Uint8Array } | null = null;
    const persistence: MobileAuthPersistence = {
      async load(ds) {
        if (!sealed || sealed.datasetId !== ds) return { kind: 'missing', datasetId: ds, revision: 0 };
        return { kind: 'sealed', datasetId: sealed.datasetId, revision: sealed.revision, commitId: sealed.commitId, sealed: new Uint8Array(sealed.sealed) };
      },
      async save(req) {
        const cur = sealed?.revision ?? 0;
        if (req.expectedRevision !== cur) return { kind: 'conflict', datasetId: req.datasetId, currentRevision: cur };
        sealed = { datasetId: req.datasetId, revision: cur + 1, commitId: req.commitId, sealed: new Uint8Array(req.sealed) };
        return { kind: 'saved', datasetId: req.datasetId, revision: sealed.revision, commitId: req.commitId };
      },
    };
    auth = createMobileAuthService({
      persistence,
      crypto: createMobileAuthCrypto(randomBytes(32)),
      serverId: identity.serverId,
      datasetId,
      displayName: 'C24 Test',
      environment: 'development',
      onPairedDevices: (d) => family.inventory(d),
    });
    store = new OneSyncStore(path.join(workDir, 'one-sync.v1.sqlite'));
    const oneBackend = createMobileOneBackend({ auth, family, store, port, enabled: () => true, assertCurrent: () => {} });
    const jsonReply = (status: number, payload: unknown) => ({
      status,
      headers: [['content-type', 'application/json; charset=utf-8']] as [string, string][],
      body: new Uint8Array(Buffer.from(JSON.stringify(payload), 'utf8')),
    });
    const legacyBackend: Mobile001Backend = {
      async dispatch(input) {
        if (input.operation === 'getServer') return jsonReply(200, await auth!.serverInfo());
        if (input.operation === 'claimPairing') return jsonReply(201, await auth!.claim(input.request.body as MobilePairingClaim, input.request.idempotencyKey!));
        if (input.operation === 'refreshToken') return jsonReply(200, await auth!.refresh(input.request.body as MobileRefreshRequest, input.request.idempotencyKey!));
        return jsonReply(404, { code: 'NOT_FOUND', message: 'not found', retryable: false });
      },
    };
    server = createMobileHttpsServer({
      tls: { key: identity.privateKeyPEM, cert: identity.certificatePEM },
      host: '127.0.0.1',
      port: 0,
      backend: legacyBackend,
      mousaOne: oneBackend,
    });
    const listening = await server.start();
    const permit = await auth.issuePairing();
    const pair = await auth.claim({ pairingSecret: permit.pairingSecret, installationId: `inst:${randomUUID()}`, deviceName: 'ZX706-C24' }, randomUUID());
    family.bind(pair.deviceId, 1, owner);
    const token = pair.accessToken;

    // A. Capabilities advertises wavOriginalComplete + governanceVisibilitySync without breaking contractVersion
    const cap = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: '/mobile/v1/one/capabilities', token });
    assert.equal(cap.status, 200);
    assert.equal(cap.json.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
    assert.equal(cap.json.features.wavOriginalComplete, true);
    assert.equal(cap.json.features.governanceVisibilitySync, true);

    // B. Catalog delta excludes ALL 8 hidden governance/root-role/stale-revision rows even with includeUnavailable=1!
    const dAvail = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: '/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=0', token });
    assert.equal(dAvail.status, 200);
    assert.equal(dAvail.json.totalInSnapshot, 9);
    const dAll = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: '/mobile/v1/one/catalog/delta?limit=50', token });
    assert.equal(dAll.status, 200);
    assert.equal(dAll.json.totalInSnapshot, 11); // 9 available + tUnauth + tMissing; 8 hidden rows strictly excluded!
    const allDeltaUuids = new Set(dAll.json.upserts.map((u: any) => u.localTrackUuid));
    for (const hiddenId of [tWhole.tid, tSacd.tid, tSupRedundant.tid, tSupCorrupt.tid, tSupManual.tid, tSupMirror.tid, tRefRoot.tid, tStaleRev.tid]) {
      assert.equal(allDeltaUuids.has(hiddenId), false, `Hidden track ${hiddenId} MUST NOT leak in catalog/delta`);
    }
    const deltaCursorBeforeGov = dAll.json.nextCursor as string;
    const byUuid = new Map<string, any>(dAvail.json.upserts.map((u: any) => [u.localTrackUuid, u]));
    const trackWavA = byUuid.get(tWavA.tid);
    const trackWavLarge = byUuid.get(tWavLarge.tid);
    const trackMulti2 = byUuid.get(tMulti2.tid);
    const trackAdpcm = byUuid.get(tAdpcm.tid);
    const trackFlacA = byUuid.get(tFlacA.tid);

    // C. Album detail & Search exclude CDImage.wav (`whole_disc_master`) and `recording-reference`
    const albRes = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/albums/${encodeURIComponent(trackWavA.albumId)}`,
      token,
    });
    assert.equal(albRes.status, 200);
    assert.equal(albRes.json.album.trackCount, 2, 'Album trackCount MUST exclude CDImage.wav whole_disc_master!');

    const searchRes = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/search?q=${encodeURIComponent('歌手甲')}&scope=local`,
      token,
    });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.tracks.total, 2, 'Search MUST exclude CDImage.wav & recording-reference!');

    // D. Direct request for a hidden trackId fails closed (409 ORIGINAL_NOT_ELIGIBLE source_unavailable)
    const hiddenRawId = `mt:${datasetId}:${tWhole.tid}:0000000000000000`;
    const hiddenMeta = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/originals/${encodeURIComponent(hiddenRawId)}/meta`,
      token,
    });
    assert.equal(hiddenMeta.status, 409);
    assert.equal(hiddenMeta.json.code, 'ORIGINAL_NOT_ELIGIBLE');
    assert.equal(hiddenMeta.json.detail.reason, 'source_unavailable');

    // E. Paginate ALL 22 hearts across 5 pages of GET /home AND GET /inbox -> zero dupes, zero drops, identical states!
    const homeHearts: any[] = [];
    let homeCursor: string | null = null;
    for (let p = 0; p < 10; p++) {
      const q = `/mobile/v1/one/home?recentLimit=3&heartsLimit=5${homeCursor ? `&heartsCursor=${encodeURIComponent(homeCursor)}` : ''}`;
      const r = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: q, token });
      assert.equal(r.status, 200);
      homeHearts.push(...r.json.hearts.items);
      homeCursor = r.json.hearts.nextCursor;
      if (!r.json.hearts.hasMore) break;
    }
    assert.equal(homeHearts.length, 22);
    assert.equal(new Set(homeHearts.map((h) => h.recordingId)).size, 22);

    const inboxItems: any[] = [];
    let inboxCursor: string | null = null;
    for (let p = 0; p < 10; p++) {
      const q = `/mobile/v1/one/inbox?limit=5&mode=light${inboxCursor ? `&cursor=${encodeURIComponent(inboxCursor)}` : ''}`;
      const r = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: q, token });
      assert.equal(r.status, 200);
      inboxItems.push(...r.json.items);
      inboxCursor = r.json.nextCursor ?? null;
      if (!inboxCursor) break;
    }
    assert.equal(inboxItems.length, 22);
    assert.equal(new Set(inboxItems.map((i) => i.itemId)).size, 22);

    const homeByRec = new Map(homeHearts.map((h) => [h.recordingId, h]));
    const inboxByRec = new Map(inboxItems.map((i) => [i.recordingId, i]));
    for (const [recId, expectedState] of [
      [recWavA, 'resolved_original'],
      [recWavLarge, 'resolved_original'],
      [recMulti, 'edition_selection_required'],
      [recWithDup, 'resolved_original'], // suppressed duplicate MUST NOT trigger multi-edition!
      [recDyn, 'edition_selection_required'],
      [recAdpcm, 'unsupported_format'], // ADPCM WAV!
      [recSameWorkLive, 'online_only'], // same-work Live MUST NOT substitute studio WAV!
      [recSameWorkCantonese, 'online_only'], // same-work Cantonese MUST NOT substitute!
      [recDiffArtist, 'online_only'], // same title, different artist MUST NOT substitute!
      [recUnauth, 'source_unavailable'],
      [recFlac, 'resolved_original'],
    ] as const) {
      assert.equal(homeByRec.get(recId)?.resolutionState, expectedState, `GET /home mismatch for ${recId}`);
      assert.equal(inboxByRec.get(recId)?.resolutionState, expectedState, `GET /inbox mismatch for ${recId}`);
    }
    // Verify home heartRevision is 100% identical to inbox heartRevision!
    assert.equal(homeByRec.get(recMulti).heartRevision, inboxByRec.get(recMulti).heartRevision);

    // F. Select wavMulti2 via /home heartRevision, then mutate wavMulti2 fileRevision -> BOTH /home & /inbox MUST return specified_version_unavailable (NEVER auto-pick wavMulti1!)
    const prefRes = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'POST',
      path: '/mobile/v1/one/hearts/edition-preference',
      token,
      headers: { 'idempotency-key': `pref-m2-${randomUUID()}` },
      body: {
        recordingId: recMulti,
        trackId: trackMulti2.trackId,
        versionId: trackMulti2.versionId,
        contentRevision: trackMulti2.contentRevision,
        expectedHeartRevision: homeByRec.get(recMulti).heartRevision,
      },
    });
    assert.equal(prefRes.status, 200);

    // Mutate wavMulti2 fileRevision in collection.v1.sqlite
    {
      const wdb = new DatabaseSync(dbPath);
      try {
        const cur = wdb.prepare('SELECT data FROM local_catalog_assets WHERE id = ?').get(tMulti2.aid) as { data: string };
        const obj = JSON.parse(cur.data);
        obj.fileRevision = 'f2-mutated';
        wdb.prepare('UPDATE local_catalog_assets SET data = ? WHERE id = ?').run(JSON.stringify(obj), tMulti2.aid);
      } finally {
        wdb.close();
      }
    }

    const homeAfterMut = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: '/mobile/v1/one/home?heartsLimit=25', token });
    const inboxAfterMut = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: '/mobile/v1/one/inbox?limit=25&mode=light', token });
    const homeMultiAfter = homeAfterMut.json.hearts.items.find((h: any) => h.recordingId === recMulti);
    const inboxMultiAfter = inboxAfterMut.json.items.find((i: any) => i.recordingId === recMulti);
    assert.equal(homeMultiAfter.resolutionState, 'specified_version_unavailable', '/home MUST fail closed instead of auto-picking wavMulti1!');
    assert.equal(homeMultiAfter.selectedEdition, null);
    assert.equal(inboxMultiAfter.resolutionState, 'specified_version_unavailable');

    // G. Live governance WAL update: suppress tDynB -> delta cursor MUST resetRequired=true & recDyn collapses to single resolved_original!
    {
      const gdb = new DatabaseSync(govPath);
      try {
        gdb.prepare('INSERT INTO governance_track_source_bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          tDynB.tid,
          tDynB.aid,
          rootLib,
          '歌手丁/动态抑制B',
          '歌手丁/动态抑制B/01 实时治理曲.wav',
          'redundant_format_archived',
          tDynA.tid,
          'live wal suppress',
          Date.now(),
        );
      } finally {
        gdb.close();
      }
    }
    const deltaAfterGov = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/catalog/delta?limit=50&sinceCursor=${encodeURIComponent(deltaCursorBeforeGov)}`,
      token,
    });
    assert.equal(deltaAfterGov.status, 409);
    assert.equal(deltaAfterGov.json.code, 'CATALOG_CURSOR_EXPIRED');
    assert.equal(deltaAfterGov.json.detail.resetRequired, true, 'Governance WAL write MUST invalidate old catalog delta cursor!');

    const homeAfterGov = await httpsReq({ baseUrl: listening.baseUrl, method: 'GET', path: '/mobile/v1/one/home?heartsLimit=25', token });
    const dynHeartAfter = homeAfterGov.json.hearts.items.find((h: any) => h.recordingId === recDyn);
    assert.equal(dynHeartAfter.resolutionState, 'resolved_original', 'Live governance suppression MUST resolve recDyn to single edition!');
    assert.equal(dynHeartAfter.editionCount, 1);

    // H. 3-part 206 Range download of >20KiB-id3 WAV -> exact raw source bytes + receipt batch + loudness
    const metaLarge = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/originals/${encodeURIComponent(trackWavLarge.trackId)}/meta`,
      token,
    });
    assert.equal(metaLarge.status, 200);
    assert.equal(metaLarge.json.contentType, 'audio/wav');
    assert.equal(metaLarge.json.audio.totalFrames, 22050);
    assert.equal(metaLarge.json.audio.codec, 'PCM');
    assert.equal(metaLarge.json.sha256, sha256Of(wavLargeId3));

    const chunk1 = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/originals/${encodeURIComponent(trackWavLarge.trackId)}/file`,
      token,
      headers: { range: 'bytes=0-19999', 'x-mousa-expected-sha256': metaLarge.json.sha256 },
    });
    const chunk2 = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/originals/${encodeURIComponent(trackWavLarge.trackId)}/file`,
      token,
      headers: { range: 'bytes=20000-59999', 'x-mousa-expected-sha256': metaLarge.json.sha256 },
    });
    const chunk3 = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/originals/${encodeURIComponent(trackWavLarge.trackId)}/file`,
      token,
      headers: { range: `bytes=60000-${wavLargeId3.byteLength - 1}`, 'x-mousa-expected-sha256': metaLarge.json.sha256 },
    });
    assert.equal(chunk1.status, 206);
    assert.equal(chunk2.status, 206);
    assert.equal(chunk3.status, 206);
    const fullDownloaded = Buffer.concat([chunk1.raw, chunk2.raw, chunk3.raw]);
    assert.equal(Buffer.compare(fullDownloaded, wavLargeId3), 0, '3-part Range WAV download MUST be verbatim byte-identical!');

    // ADPCM WAV rejected 409 even when scan DB had sampleRateHz/channels
    const adpcmMeta = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'GET',
      path: `/mobile/v1/one/originals/${encodeURIComponent(trackAdpcm.trackId)}/meta`,
      token,
    });
    assert.equal(adpcmMeta.status, 409);
    assert.equal(adpcmMeta.json.code, 'ORIGINAL_NOT_ELIGIBLE');
    assert.equal(adpcmMeta.json.detail.reason, 'unsupported_format');

    // Loudness batch returns measured WAV & FLAC loudness
    const loudRes = await httpsReq({
      baseUrl: listening.baseUrl,
      method: 'POST',
      path: '/mobile/v1/one/loudness/batch',
      token,
      body: { items: [{ trackId: trackWavA.trackId }, { trackId: trackFlacA.trackId }] },
    });
    assert.equal(loudRes.status, 200);
    assert.equal(loudRes.json.results[0].reading.integratedLufs, -13.5);
    assert.equal(loudRes.json.results[1].reading.integratedLufs, -14.0);

    // Silence unused-buffer lint
    assert.ok(wavA.byteLength > 0 && wavMulti1.byteLength > 0 && wavMulti2.byteLength > 0 && wavWithDup.byteLength > 0 && wavDupHidden.byteLength > 0 && wavDynA.byteLength > 0 && wavDynB.byteLength > 0 && wavAdpcm.byteLength > 0 && flacA.byteLength > 0);
  } finally {
    try { await server?.close(); } catch { /* ignore */ }
    try { await auth?.close(); } catch { /* ignore */ }
    try { store?.close(); } catch { /* ignore */ }
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('MO706-C24 ④ 大库形态回归（15,000 可见 / 15,800 底账 / 50% WAV + 40% FLAC / 1,200 红心）：无抑制泄漏且无 5,000 上限截断', async () => {
  const workDir = makeTempDir('c24-scale-reg-');
  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(libDir, { recursive: true });

  try {
    const db = new DatabaseSync(path.join(dataDir, 'collection.v1.sqlite'));
    const gov = new DatabaseSync(path.join(dataDir, 'library-governance.v1.sqlite'));
    db.exec('PRAGMA synchronous = OFF;');
    gov.exec('PRAGMA synchronous = OFF;');
    initOfficialSchema(db, gov);

    const srcAuth = randomUUID();
    const rootLib = randomUUID();
    const srcRef = randomUUID();
    const rootRef = randomUUID();
    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(srcAuth, JSON.stringify({ id: srcAuth, authorized: true, path: libDir }));
    db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(srcRef, JSON.stringify({ id: srcRef, authorized: true, path: libDir }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(rootLib, srcAuth, JSON.stringify({ id: rootLib, sourceRootId: srcAuth, role: 'library', revision: 'r1' }));
    db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(rootRef, srcRef, JSON.stringify({ id: rootRef, sourceRootId: srcRef, role: 'recording-reference', revision: 'r1' }));

    const insAsset = db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, NULL, ?)');
    const insTrack = db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)');
    const insObs = db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)');
    const insScan = db.prepare('INSERT INTO local_scan_file_state VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insGovOv = gov.prepare('INSERT INTO track_governance_overlay VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 1.0, ?, ?)');
    const insGovBind = gov.prepare('INSERT INTO governance_track_source_bindings VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)');

    const wavTech = JSON.stringify({ readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 200 }, coverEvidence: [], readEvidence: [] } });
    const flacTech = JSON.stringify({ readFacts: { technical: { container: 'FLAC', codec: 'FLAC', lossless: true, sampleRateHz: 96000, channels: 2, bitsPerSample: 24, durationSeconds: 200 }, coverEvidence: [], readEvidence: [] } });

    const VISIBLE = 15_000;
    const hearts: MousaHeartPlaylistEntry[] = [];
    const baseTs = Date.parse('2026-10-01T00:00:00.000Z');
    const now = Date.now();

    db.exec('BEGIN');
    gov.exec('BEGIN');
    for (let i = 0; i < VISIBLE; i++) {
      const isWav = i < 7_500;
      const isFlac = !isWav && i < 13_500;
      const ext = isWav ? 'wav' : isFlac ? 'flac' : 'aiff';
      let title = `大库曲目${String(i).padStart(5, '0')}`;
      let artist = `艺人${String(i % 250).padStart(3, '0')}`;
      if (i >= 7_500 && i < 7_620) {
        const twin = i - 7_500 + 1000;
        title = `大库曲目${String(twin).padStart(5, '0')}`;
        artist = `艺人${String(twin % 250).padStart(3, '0')}`;
      }
      const album = `大库专辑${String(Math.floor(i / 10)).padStart(4, '0')}`;
      const rel = `${artist}/${album}/${String((i % 10) + 1).padStart(2, '0')} ${title}.${ext}`;
      const aid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      const tid = `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      insAsset.run(aid, rootLib, srcAuth, rel, JSON.stringify({ id: aid, libraryRootId: rootLib, sourceRootId: srcAuth, rootRevision: 'r1', fileRevision: 'f1', locationRevision: 'l1' }));
      insTrack.run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: 's1', segment: null }));
      insObs.run(`20000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, tid, JSON.stringify({ fields: { title, artist, album } }));
      if (isWav || isFlac) insScan.run(rootLib, rel, 'j', 'b', aid, tid, isWav ? wavTech : flacTech);

      if ((i >= 0 && i < 600) || (i >= 8000 && i < 8300) || (i >= 1000 && i < 1120) || (i >= 2000 && i < 2050)) {
        const rec = computeRecordingIdentity({ title, artists: [artist], album, durationMs: 200_000 });
        hearts.push({
          recording: {
            recordingId: rec.recordingId,
            workKey: rec.workKey,
            title,
            artists: [artist],
            album,
            durationMs: 200_000,
            sources: [{ sourceKind: 'local', sourceEntityId: tid, trackId: tid, playable: true }],
          },
          sources: [{ sourceKind: 'local', sourceEntityId: tid, likedAt: baseTs + i * 1000 }],
          firstObservedAt: baseTs + i * 1000,
          updatedAt: baseTs + i * 1000,
        } as unknown as MousaHeartPlaylistEntry);
      }
    }
    for (let k = 0; k < 130; k++) {
      const isSameWork = k >= 80;
      const title = isSameWork ? `大库曲目${String(k).padStart(5, '0')} (Live)` : `纯在线曲${k}`;
      const artist = isSameWork ? `艺人${String(k % 250).padStart(3, '0')}` : `在线歌手${k}`;
      const rec = computeRecordingIdentity({ title, artists: [artist], durationMs: 200_000 });
      hearts.push({
        recording: {
          recordingId: rec.recordingId,
          workKey: rec.workKey,
          title,
          artists: [artist],
          album: 'Online',
          durationMs: 200_000,
          sources: [{ sourceKind: 'netease', sourceEntityId: `ne-${k}`, playable: true }],
        },
        sources: [{ sourceKind: 'netease', sourceEntityId: `ne-${k}`, likedAt: baseTs + k * 500 }],
        firstObservedAt: baseTs + k * 500,
        updatedAt: baseTs + k * 500,
      } as unknown as MousaHeartPlaylistEntry);
    }

    // 800 hidden rows (300 whole_disc_master + 300 suppressed incl. 50 duplicating hearts 2000..2049 + 200 recording-reference)
    let idx = VISIBLE;
    for (let j = 0; j < 800; j++, idx++) {
      const kind = j < 300 ? 'whole' : j < 600 ? 'suppressed' : 'ref';
      const aid = `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`;
      const tid = `10000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`;
      const rId = kind === 'ref' ? rootRef : rootLib;
      const sId = kind === 'ref' ? srcRef : srcAuth;
      const isDup = kind === 'suppressed' && j - 300 < 50;
      const targetI = 2000 + (j - 300);
      const title = isDup ? `大库曲目${String(targetI).padStart(5, '0')}` : (kind === 'whole' ? 'CDImage' : `隐藏曲${idx}`);
      const artist = isDup
        ? `艺人${String(targetI % 250).padStart(3, '0')}`
        : kind === 'whole'
          ? `艺人${String((j * 10) % 250).padStart(3, '0')}`
          : `隐藏艺人${j % 50}`;
      const rel =
        kind === 'whole'
          ? `${artist}/大库专辑${String(j).padStart(4, '0')}/CDImage.wav`
          : `${artist}/Hidden${j}/${title}.wav`;
      insAsset.run(aid, rId, sId, rel, JSON.stringify({ id: aid, libraryRootId: rId, sourceRootId: sId, rootRevision: 'r1', fileRevision: 'f1', locationRevision: 'l1' }));
      insTrack.run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: 's1', segment: null }));
      insObs.run(`20000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`, tid, JSON.stringify({ fields: { title, artist, album: `HiddenAlb${j}` } }));
      insScan.run(rId, rel, 'j', 'b', aid, tid, wavTech);
      if (kind === 'whole') insGovOv.run(tid, 'whole_disc_master', 'cue', now);
      if (kind === 'suppressed') insGovBind.run(tid, aid, rId, path.posix.dirname(rel), rel, 'redundant_format_archived', 'dedup', now);
    }
    db.exec('COMMIT');
    gov.exec('COMMIT');
    db.close();
    gov.close();

    assert.equal(hearts.length, 1200);
    const datasetId = randomUUID();
    const port = createDesktopMobileOnePort({
      getDataDirectory: () => dataDir,
      listHearts: async ({ offset, limit }) => ({ total: hearts.length, items: hearts.slice(offset, offset + limit) } as any),
      toggleHeart: async () => { throw new Error('unused'); },
      getTrackLoudness: async () => ({ found: false }),
    });
    const ac = new AbortController();

    const d0 = await port.listCatalogDelta!(datasetId, { sinceLedgerRowId: null, offset: 0, limit: 200, includeUnavailable: false }, ac.signal);
    assert.equal(d0.totalInSnapshot, VISIBLE);
    const dEnd = await port.listCatalogDelta!(datasetId, { sinceLedgerRowId: null, offset: VISIBLE, limit: 200, includeUnavailable: false }, ac.signal);
    assert.equal(dEnd.upserts.length, 0);
    assert.equal(dEnd.hasMore, false);

    const recIds = hearts.map((h) => h.recording.recordingId);
    const t0 = performance.now();
    const map = await port.findTracksByRecordingIds(datasetId, recIds, ac.signal, hearts);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1500, `Warm 1,200-heart lookup should be fast, got ${elapsedMs.toFixed(1)}ms`);

    let multiCount = 0;
    let suppressedLeaks = 0;
    let sameWorkLeaks = 0;
    let onlineLeaks = 0;
    for (const h of hearts) {
      const locals = (map.get(h.recording.recordingId) ?? []).filter((c) => c.source === 'local' && c.available);
      if (locals.length >= 2) multiCount++;
      if (h.recording.title.startsWith('大库曲目020') && locals.length >= 2) suppressedLeaks++;
      if (h.recording.title.endsWith('(Live)') && locals.length > 0) sameWorkLeaks++;
      if (h.recording.title.startsWith('纯在线曲') && locals.length > 0) onlineLeaks++;
    }
    assert.equal(multiCount, 120);
    assert.equal(suppressedLeaks, 0);
    assert.equal(sameWorkLeaks, 0);
    assert.equal(onlineLeaks, 0);

    // Unhinted recordingId query MUST succeed above old 5,000 track cap!
    const unhintedRec = hearts[900]!.recording.recordingId;
    const unhinted = await port.findTracksByRecordingIds(datasetId, [unhintedRec], ac.signal, []);
    assert.equal((unhinted.get(unhintedRec) ?? []).length, 1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
