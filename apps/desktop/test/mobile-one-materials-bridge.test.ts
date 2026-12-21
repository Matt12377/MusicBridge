import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  captureLocalLibraryManagementRecord,
  createLocalLibraryManagementBatchEvents,
  localLibraryManagementDigest,
  localLibraryManagementLedgerRow,
  type LocalLibraryManagementBindingRecord,
  type LocalLibraryManagementOperationRecord,
} from '../../../packages/bridge-core/src/collection/local-library-workbench/owner-journal.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  MobileServiceError,
  type Mobile001Backend,
  type MobileAuthService,
  type MobilePrincipal,
} from '../../../packages/bridge-core/src/mobile/types.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend } from '../src/main/mobile-one-backend.js';
import {
  readEmbeddedLyricsCandidatesFromFileSync,
  validateOneLyricsContractInvariants,
} from '../src/main/mobile-one-media-materials.js';
import {
  createDesktopMobileOnePort,
  parseOneLocalLyricsBytes,
  readAuthorizedLocalTrackLyricsSync,
} from '../src/main/mobile-one-port.js';

function createSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'tls.key');
  const certPath = path.join(dir, 'tls.crt');
  const cfgPath = path.join(dir, 'tls.cnf');
  writeFileSync(
    cfgPath,
    [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=v3',
      'prompt=no',
      '[dn]',
      'CN=127.0.0.1',
      '[v3]',
      'subjectAltName=IP:127.0.0.1',
    ].join('\n'),
  );
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '2',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-config',
    cfgPath,
  ]);
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
}

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR || os.tmpdir();
  return mkdtempSync(path.join(base, prefix));
}

function makeFakeJpeg(tag: string, totalBytes = 64): Uint8Array {
  const buf = Buffer.alloc(Math.max(16, totalBytes), 0x42);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  Buffer.from(tag, 'utf8').copy(buf, 6, 0, Math.min(tag.length, buf.length - 8));
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return new Uint8Array(buf);
}

function makeFakePng(tag: string, totalBytes = 64): Uint8Array {
  const buf = Buffer.alloc(Math.max(24, totalBytes), 0x33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  Buffer.from(tag, 'utf8').copy(buf, 12, 0, Math.min(tag.length, buf.length - 14));
  return new Uint8Array(buf);
}

function makeSyntheticWav(pcmBytes = 320, extraId3Chunk?: Buffer): Buffer {
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 4, 'latin1');
  dataHeader.writeUInt32LE(pcmBytes, 4);
  const pcm = Buffer.alloc(pcmBytes, 0);

  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 4, 'latin1');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8); // PCM
  fmt.writeUInt16LE(2, 10); // stereo
  fmt.writeUInt32LE(44100, 12);
  fmt.writeUInt32LE(44100 * 4, 16);
  fmt.writeUInt16LE(4, 20);
  fmt.writeUInt16LE(16, 22);

  const chunks: Uint8Array[] = [fmt, dataHeader, pcm];
  if (extraId3Chunk) {
    const ch = Buffer.alloc(8);
    ch.write('ID3 ', 0, 4, 'latin1');
    ch.writeUInt32LE(extraId3Chunk.length, 4);
    chunks.push(ch, extraId3Chunk);
    if (extraId3Chunk.length % 2 === 1) chunks.push(Buffer.from([0]));
  }
  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 4, 'latin1');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 4, 'latin1');
  return Buffer.concat([riff, body]);
}

function makeSyntheticFlacWithVorbisLyrics(comments: readonly string[]): Buffer {
  // Minimal STREAMINFO (34 bytes)
  const si = Buffer.alloc(34, 0);
  si.writeUInt16BE(4096, 0);
  si.writeUInt16BE(4096, 2);
  // 44100 Hz (20 bits) | 2ch-1 (3 bits) | 16bit-1 (5 bits) | totalSamples (36 bits)
  const sr = 44100;
  const ch = 1;
  const bps = 15;
  const totalSamples = 44100n;
  const top32 = ((sr << 12) | (ch << 9) | (bps << 4) | Number((totalSamples >> 32n) & 0xfn)) >>> 0;
  si.writeUInt32BE(top32, 10);
  si.writeUInt32BE(Number(totalSamples & 0xffffffffn) >>> 0, 14);
  const siHdr = Buffer.from([0x00, 0x00, 0x00, 34]);

  // VORBIS_COMMENT block (type 4, last=1 -> 0x84)
  const vendor = Buffer.from('mousa-test', 'utf8');
  const vcParts: Buffer[] = [Buffer.alloc(4), vendor, Buffer.alloc(4)];
  vcParts[0]!.writeUInt32LE(vendor.length, 0);
  vcParts[2]!.writeUInt32LE(comments.length, 0);
  for (const c of comments) {
    const b = Buffer.from(c, 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(b.length, 0);
    vcParts.push(lenBuf, b);
  }
  const vcBody = Buffer.concat(vcParts);
  const vcHdr = Buffer.from([
    0x84,
    (vcBody.length >> 16) & 0xff,
    (vcBody.length >> 8) & 0xff,
    vcBody.length & 0xff,
  ]);
  return Buffer.concat([Buffer.from('fLaC', 'latin1'), siHdr, si, vcHdr, vcBody, Buffer.alloc(32)]);
}

function encodeSynchsafe32(n: number): Buffer {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

function makeId3v23Tag(frames: readonly { id: string; payload: Buffer }[]): Buffer {
  const builtFrames = frames.map((f) => {
    const hdr = Buffer.alloc(10);
    hdr.write(f.id, 0, 4, 'latin1');
    hdr.writeUInt32BE(f.payload.length, 4);
    return Buffer.concat([hdr, f.payload]);
  });
  const body = Buffer.concat(builtFrames);
  const header = Buffer.concat([
    Buffer.from('ID3', 'latin1'),
    Buffer.from([3, 0, 0]),
    encodeSynchsafe32(body.length),
  ]);
  return Buffer.concat([header, body]);
}

function makeUsltFramePayloadUtf8(text: string): Buffer {
  return Buffer.concat([Buffer.from([3]), Buffer.from('zho', 'latin1'), Buffer.from([0]), Buffer.from(text, 'utf8')]);
}

function makeSyltFramePayloadUtf8(lines: readonly { ms: number; text: string }[]): Buffer {
  const parts: Buffer[] = [Buffer.from([3]), Buffer.from('zho', 'latin1'), Buffer.from([2, 1, 0])];
  for (const l of lines) {
    const ts = Buffer.alloc(4);
    ts.writeUInt32BE(l.ms, 0);
    parts.push(Buffer.from(l.text, 'utf8'), Buffer.from([0]), ts);
  }
  return Buffer.concat(parts);
}

function makeMp4Box(type: string, body: Buffer): Buffer {
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + body.length, 0);
  hdr.write(type, 4, 4, 'latin1');
  return Buffer.concat([hdr, body]);
}

function makeSyntheticM4aWithLyrics(lyrics: string): Buffer {
  const ftyp = makeMp4Box('ftyp', Buffer.from('M4A \x00\x00\x00\x00M4A ', 'latin1'));
  const dataPayload = Buffer.concat([Buffer.alloc(8), Buffer.from(lyrics, 'utf8')]);
  const dataBox = makeMp4Box('data', dataPayload);
  const lyrBox = makeMp4Box('\xa9lyr', dataBox);
  const ilst = makeMp4Box('ilst', lyrBox);
  const meta = makeMp4Box('meta', Buffer.concat([Buffer.alloc(4), ilst]));
  const udta = makeMp4Box('udta', meta);
  const moov = makeMp4Box('moov', udta);
  return Buffer.concat([ftyp, moov]);
}

function httpsRequest(
  baseUrl: string,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer; json(): any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const payload = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), 'utf8') : null;
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: opts.method ?? 'GET',
        rejectUnauthorized: false,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            raw,
            json: () => JSON.parse(raw.toString('utf8')),
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function seedCollectionSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_ledger (
      command_id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      operation TEXT NOT NULL,
      request TEXT NOT NULL,
      result TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
}

function insertLedgerRow(
  db: DatabaseSync,
  row: { command_id: string; fingerprint: string; operation: string; request: string; result: string; created_at: string },
): void {
  db.prepare(
    'INSERT INTO local_catalog_ledger(command_id, fingerprint, operation, request, result, created_at) VALUES(?,?,?,?,?,?)',
  ).run(row.command_id, row.fingerprint, row.operation, row.request, row.result, row.created_at);
}

function commitActiveBinding(db: DatabaseSync, datasetId: string, libraryId: string, name: string): LocalLibraryManagementBindingRecord {
  const commandId = randomUUID();
  const choiceId = randomUUID();
  const original = { command: 'library.import.confirm' as const, request: { commandId, choiceId, role: 'catalog' as const } };
  const op = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'operation',
    datasetId,
    key: commandId,
    revision: 1,
    original,
    originalSha256: localLibraryManagementDigest(original),
    receipt: { commandId, kind: 'library.import.confirm', state: 'succeeded', libraryIds: [libraryId], message: null },
  }) as LocalLibraryManagementOperationRecord;
  const binding = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'binding',
    datasetId,
    key: libraryId,
    revision: 1,
    libraryId,
    sourceRootId: libraryId,
    rootRevision: '1',
    role: 'catalog',
    name,
    active: true,
    watchEnabled: false,
    operationId: commandId,
  }) as LocalLibraryManagementBindingRecord;
  for (const ev of createLocalLibraryManagementBatchEvents([{ record: op, previous: null }, { record: binding, previous: null }])) {
    insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
  }
  return binding;
}

function commitDisabledBinding(db: DatabaseSync, datasetId: string, libraryId: string, name: string): void {
  const prev = commitActiveBinding(db, datasetId, libraryId, name);
  const commandId = randomUUID();
  const original = { command: 'library.remove' as const, request: { commandId, libraryIds: [libraryId] } };
  const originalSha256 = localLibraryManagementDigest(original);
  const opRunning = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'operation',
    datasetId,
    key: commandId,
    revision: 1,
    original,
    originalSha256,
    receipt: { commandId, kind: 'library.remove', state: 'running', libraryIds: [libraryId], message: null },
  }) as LocalLibraryManagementOperationRecord;
  for (const ev of createLocalLibraryManagementBatchEvents([{ record: opRunning, previous: null }])) {
    insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
  }
  const opDone = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'operation',
    datasetId,
    key: commandId,
    revision: 2,
    original,
    originalSha256,
    receipt: { commandId, kind: 'library.remove', state: 'succeeded', libraryIds: [libraryId], message: null },
  }) as LocalLibraryManagementOperationRecord;
  const disabled = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'binding',
    datasetId,
    key: libraryId,
    revision: prev.revision + 1,
    libraryId,
    sourceRootId: libraryId,
    rootRevision: '1',
    role: 'catalog',
    name,
    active: false,
    watchEnabled: false,
    operationId: commandId,
  }) as LocalLibraryManagementBindingRecord;
  for (const ev of createLocalLibraryManagementBatchEvents([
    { record: opDone, previous: opRunning },
    { record: disabled, previous: prev },
  ])) {
    insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
  }
}

function insertTrackRow(
  db: DatabaseSync,
  input: {
    rootId: string;
    trackUuid: string;
    assetId: string;
    relative: string;
    title: string;
    artist: string;
    album: string;
    codec: string;
    container: string;
    fileRevision?: string;
    durationMs?: number;
  },
): void {
  const fileRev = input.fileRevision ?? '1';
  db.prepare(
    'INSERT INTO local_catalog_assets (id, root_id, source_root_id, relative, data) VALUES (?, ?, ?, ?, ?)',
  ).run(
    input.assetId,
    input.rootId,
    input.rootId,
    input.relative,
    JSON.stringify({
      id: input.assetId,
      rootId: input.rootId,
      libraryRootId: input.rootId,
      sourceRootId: input.rootId,
      rootRevision: '1',
      relative: input.relative,
      status: 'active',
      fileRevision: fileRev,
      size: 1024,
    }),
  );
  db.prepare('INSERT INTO local_catalog_tracks (id, asset_id, data) VALUES (?, ?, ?)').run(
    input.trackUuid,
    input.assetId,
    JSON.stringify({ id: input.trackUuid, assetId: input.assetId, segment: null }),
  );
  db.prepare('INSERT INTO local_catalog_observations (id, track_id, data) VALUES (?, ?, ?)').run(
    `obs-${input.trackUuid}`,
    input.trackUuid,
    JSON.stringify({
      tags: {
        title: input.title,
        artists: [input.artist],
        album: input.album,
        albumArtist: input.artist,
        track: 1,
        disc: 1,
        year: 2026,
      },
      audio: {
        codec: input.codec,
        container: input.container,
        sampleRateHz: 44100,
        bitDepth: 16,
        channels: 2,
        lossless: true,
        durationMs: input.durationMs ?? 180_000,
      },
    }),
  );
  insertLedgerRow(db, {
    command_id: randomUUID(),
    fingerprint: createHash('sha256').update(`create-track:${input.trackUuid}`).digest('hex'),
    operation: 'create-track',
    request: JSON.stringify({ assetId: input.assetId }),
    result: JSON.stringify({ id: input.trackUuid, createdAt: '2026-12-21T00:00:00.000Z' }),
    created_at: '2026-12-21T00:00:00.000Z',
  });
}

test('275-1: Embedded audio lyrics extraction covers FLAC Vorbis, ID3v2 SYLT+USLT, WAV ID3 chunk, and MP4 ©lyr + strict FamilyMaterials invariants', () => {
  const dir = makeTempDir('mousa-one-275-emb-');
  try {
    // 1. FLAC Vorbis synced LRC
    const flacPath = path.join(dir, 'track.flac');
    writeFileSync(
      flacPath,
      makeSyntheticFlacWithVorbisLyrics(['TITLE=Test', 'LYRICS=[00:01.00]光落下来\n[00:05.50]夜色很轻']),
    );
    const flacCandidates = readEmbeddedLyricsCandidatesFromFileSync(flacPath);
    assert.equal(flacCandidates.length, 1);
    const flacParsed = parseOneLocalLyricsBytes(Buffer.from(flacCandidates[0]!, 'utf8'));
    assert.ok(flacParsed);
    assert.equal(flacParsed.synced, true);
    assert.equal(flacParsed.format, 'lrc');
    assert.equal(flacParsed.lines.length, 2);
    assert.equal(flacParsed.lines[0]!.startMs, 1000);
    assert.equal(flacParsed.lines[0]!.endMs, 5500);
    assert.equal(flacParsed.lines[1]!.endMs, null);
    assert.equal(validateOneLyricsContractInvariants(flacParsed), true);

    // 2. ID3v2.3 SYLT (synced ms) + USLT (plain) -> SYLT ordered first!
    const mp3Path = path.join(dir, 'track.mp3');
    const id3Tag = makeId3v23Tag([
      { id: 'USLT', payload: makeUsltFramePayloadUtf8('Plain line one\nPlain line two') },
      {
        id: 'SYLT',
        payload: makeSyltFramePayloadUtf8([
          { ms: 2000, text: 'Synced A' },
          { ms: 6500, text: 'Synced B' },
        ]),
      },
    ]);
    writeFileSync(mp3Path, Buffer.concat([id3Tag, Buffer.alloc(64)]));
    const mp3Candidates = readEmbeddedLyricsCandidatesFromFileSync(mp3Path);
    assert.equal(mp3Candidates.length, 2);
    const syltParsed = parseOneLocalLyricsBytes(Buffer.from(mp3Candidates[0]!, 'utf8'));
    assert.ok(syltParsed && syltParsed.synced);
    assert.equal(syltParsed.rawText, '[00:02.000]Synced A\n[00:06.500]Synced B');
    assert.equal(validateOneLyricsContractInvariants(syltParsed), true);

    // 3. WAV with embedded ID3 chunk
    const wavPath = path.join(dir, 'track.wav');
    const wavId3 = makeId3v23Tag([
      { id: 'USLT', payload: makeUsltFramePayloadUtf8('[00:03.25]WAV 内嵌同步词\n[00:08.00]第二句') },
    ]);
    writeFileSync(wavPath, makeSyntheticWav(256, wavId3));
    const wavCandidates = readEmbeddedLyricsCandidatesFromFileSync(wavPath);
    assert.equal(wavCandidates.length, 1);
    const wavParsed = parseOneLocalLyricsBytes(Buffer.from(wavCandidates[0]!, 'utf8'));
    assert.ok(wavParsed && wavParsed.synced && wavParsed.lines.length === 2);

    // 4. M4A/MP4 ©lyr atom
    const m4aPath = path.join(dir, 'track.m4a');
    writeFileSync(m4aPath, makeSyntheticM4aWithLyrics('[00:00.50]MP4 同步歌词\n[00:04.00]尾声'));
    const m4aCandidates = readEmbeddedLyricsCandidatesFromFileSync(m4aPath);
    assert.equal(m4aCandidates.length, 1);
    const m4aParsed = parseOneLocalLyricsBytes(Buffer.from(m4aCandidates[0]!, 'utf8'));
    assert.ok(m4aParsed && m4aParsed.synced && m4aParsed.lines.length === 2);

    // 5. Over-500-char timed line clamped cleanly to <= 500 code units without breaking UTF-16 surrogate pairs
    const longEmojiBody = 'A'.repeat(499) + '🎵' + 'Z'.repeat(50); // 499 + 2 (surrogate pair) + 50
    const longLrc = `[00:01.00]${longEmojiBody}\n[00:02.00]Normal line`;
    const clamped = parseOneLocalLyricsBytes(Buffer.from(longLrc, 'utf8'));
    assert.ok(clamped);
    assert.equal(clamped.lines[0]!.text.length, 499); // did not split surrogate pair!
    assert.equal(validateOneLyricsContractInvariants(clamped), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('275-2: Real HTTPS + real SQLite bridge serves album-artwork-resources (including oversized resized & Track 2 / Disc 2), artwork_overrides, embedded + governance lyrics, and blocks disabled/unauthorized roots', async () => {
  const rootTmp = makeTempDir('mousa-one-275-https-');
  const dataDir = path.join(rootTmp, 'data');
  const activeRootDir = path.join(rootTmp, 'nas-active');
  const disabledRootDir = path.join(rootTmp, 'nas-disabled');
  const unauthRootDir = path.join(rootTmp, 'nas-unauth');
  const overrideImgDir = path.join(rootTmp, 'overrides');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(activeRootDir, 'ArtistOne', 'AlbumRes'), { recursive: true });
  mkdirSync(path.join(activeRootDir, 'ArtistOne', 'AlbumMulti', 'CD1'), { recursive: true });
  mkdirSync(path.join(activeRootDir, 'ArtistOne', 'AlbumMulti', 'CD2'), { recursive: true });
  mkdirSync(path.join(activeRootDir, 'ArtistOne', 'AlbumOverride'), { recursive: true });
  mkdirSync(path.join(activeRootDir, 'ArtistOne', 'AlbumLyricsPrecedence'), { recursive: true });
  mkdirSync(path.join(disabledRootDir, 'DisabledArtist', 'DisabledAlbum'), { recursive: true });
  mkdirSync(path.join(unauthRootDir, 'UnauthArtist', 'UnauthAlbum'), { recursive: true });
  mkdirSync(overrideImgDir, { recursive: true });

  const datasetId = '3ea2c4e3-35a9-4230-9e74-22122455a5b3';
  const activeRootId = '11111111-1111-4111-8111-111111111111';
  const disabledRootId = '22222222-2222-4222-8222-222222222222';
  const unauthRootId = '33333333-3333-4333-8333-333333333333';

  // Write real audio files (no cover.jpg in AlbumRes/AlbumMulti/AlbumOverride!)
  writeFileSync(path.join(activeRootDir, 'ArtistOne', 'AlbumRes', '01.wav'), makeSyntheticWav());
  writeFileSync(path.join(activeRootDir, 'ArtistOne', 'AlbumRes', '02.wav'), makeSyntheticWav());
  writeFileSync(path.join(activeRootDir, 'ArtistOne', 'AlbumMulti', 'CD1', '01.wav'), makeSyntheticWav());
  writeFileSync(path.join(activeRootDir, 'ArtistOne', 'AlbumMulti', 'CD2', '01.wav'), makeSyntheticWav());
  writeFileSync(
    path.join(activeRootDir, 'ArtistOne', 'AlbumOverride', '01.flac'),
    makeSyntheticFlacWithVorbisLyrics(['LYRICS=[00:01.50]内嵌歌词首句\n[00:06.00]内嵌歌词次句']),
  );
  // Precedence album: FLAC with embedded lyrics + sidecar .lrc + governance lyrics_overrides
  writeFileSync(
    path.join(activeRootDir, 'ArtistOne', 'AlbumLyricsPrecedence', '01.flac'),
    makeSyntheticFlacWithVorbisLyrics(['LYRICS=[00:01.00]Embedded Lyric']),
  );
  writeFileSync(
    path.join(activeRootDir, 'ArtistOne', 'AlbumLyricsPrecedence', '01.lrc'),
    '[00:01.00]Sidecar Lyric\n[00:04.00]Line 2\n',
    'utf8',
  );
  writeFileSync(path.join(disabledRootDir, 'DisabledArtist', 'DisabledAlbum', '01.wav'), makeSyntheticWav());
  writeFileSync(path.join(unauthRootDir, 'UnauthArtist', 'UnauthAlbum', '01.wav'), makeSyntheticWav());

  const tRes1 = 'aaaa0001-1111-4111-8111-111111111111';
  const tRes2 = 'aaaa0002-1111-4111-8111-111111111111';
  const tDisc1 = 'aaaa0003-1111-4111-8111-111111111111';
  const tDisc2 = 'aaaa0004-1111-4111-8111-111111111111';
  const tOv = 'aaaa0005-1111-4111-8111-111111111111';
  const tPrec = 'aaaa0006-1111-4111-8111-111111111111';
  const tDisabled = 'bbbb0001-2222-4222-8222-222222222222';
  const tUnauth = 'cccc0001-3333-4333-8333-333333333333';

  // 1. Seed collection.v1.sqlite
  const colDb = new DatabaseSync(path.join(dataDir, 'collection.v1.sqlite'));
  seedCollectionSchema(colDb);
  colDb.prepare('INSERT INTO source_roots (id, data) VALUES (?, ?)').run(
    activeRootId,
    JSON.stringify({ id: activeRootId, path: activeRootDir, authorized: true }),
  );
  colDb.prepare('INSERT INTO source_roots (id, data) VALUES (?, ?)').run(
    disabledRootId,
    JSON.stringify({ id: disabledRootId, path: disabledRootDir, authorized: true }),
  );
  colDb.prepare('INSERT INTO source_roots (id, data) VALUES (?, ?)').run(
    unauthRootId,
    JSON.stringify({ id: unauthRootId, path: unauthRootDir, authorized: false }),
  );
  for (const rid of [activeRootId, disabledRootId, unauthRootId]) {
    colDb.prepare('INSERT INTO local_catalog_roots (id, source_root_id, data) VALUES (?, ?, ?)').run(
      rid,
      rid,
      JSON.stringify({ id: rid, role: 'library', revision: '1', sourceRootId: rid }),
    );
  }
  commitActiveBinding(colDb, datasetId, activeRootId, 'ActiveLib');
  commitDisabledBinding(colDb, datasetId, disabledRootId, 'DisabledLib');
  commitActiveBinding(colDb, datasetId, unauthRootId, 'UnauthLib');

  insertTrackRow(colDb, {
    rootId: activeRootId,
    trackUuid: tRes1,
    assetId: 'asset-res-1',
    relative: 'ArtistOne/AlbumRes/01.wav',
    title: '月光之一',
    artist: '测试歌手',
    album: '资源库专辑',
    codec: 'PCM',
    container: 'WAV',
  });
  insertTrackRow(colDb, {
    rootId: activeRootId,
    trackUuid: tRes2,
    assetId: 'asset-res-2',
    relative: 'ArtistOne/AlbumRes/02.wav',
    title: '月光之二',
    artist: '测试歌手',
    album: '资源库专辑',
    codec: 'PCM',
    container: 'WAV',
  });
  insertTrackRow(colDb, {
    rootId: activeRootId,
    trackUuid: tDisc1,
    assetId: 'asset-disc-1',
    relative: 'ArtistOne/AlbumMulti/CD1/01.wav',
    title: '双碟第一首',
    artist: '测试歌手',
    album: '双碟专辑',
    codec: 'PCM',
    container: 'WAV',
  });
  insertTrackRow(colDb, {
    rootId: activeRootId,
    trackUuid: tDisc2,
    assetId: 'asset-disc-2',
    relative: 'ArtistOne/AlbumMulti/CD2/01.wav',
    title: '双碟第二碟首曲',
    artist: '测试歌手',
    album: '双碟专辑',
    codec: 'PCM',
    container: 'WAV',
  });
  insertTrackRow(colDb, {
    rootId: activeRootId,
    trackUuid: tOv,
    assetId: 'asset-ov-1',
    relative: 'ArtistOne/AlbumOverride/01.flac',
    title: '治理封面曲',
    artist: '测试歌手',
    album: '治理封面专辑',
    codec: 'FLAC',
    container: 'FLAC',
  });
  insertTrackRow(colDb, {
    rootId: activeRootId,
    trackUuid: tPrec,
    assetId: 'asset-prec-1',
    relative: 'ArtistOne/AlbumLyricsPrecedence/01.flac',
    title: '优先级测试曲',
    artist: '测试歌手',
    album: '优先级专辑',
    codec: 'FLAC',
    container: 'FLAC',
  });
  insertTrackRow(colDb, {
    rootId: disabledRootId,
    trackUuid: tDisabled,
    assetId: 'asset-dis-1',
    relative: 'DisabledArtist/DisabledAlbum/01.wav',
    title: '停用库曲目',
    artist: '停用艺人',
    album: '停用专辑',
    codec: 'PCM',
    container: 'WAV',
  });
  insertTrackRow(colDb, {
    rootId: unauthRootId,
    trackUuid: tUnauth,
    assetId: 'asset-unauth-1',
    relative: 'UnauthArtist/UnauthAlbum/01.wav',
    title: '未授权曲目',
    artist: '未授权艺人',
    album: '未授权专辑',
    codec: 'PCM',
    container: 'WAV',
  });
  colDb.close();

  // 2. Seed collection.v1.sqlite.album-artwork-resources.sqlite (including oversized >512KiB JPEG!)
  const resDb = new DatabaseSync(path.join(dataDir, 'collection.v1.sqlite.album-artwork-resources.sqlite'));
  resDb.exec(`
    CREATE TABLE local_album_artwork_resources (
      content_hash TEXT PRIMARY KEY,
      metadata TEXT NOT NULL,
      jpeg BLOB NOT NULL,
      payload_bytes INTEGER NOT NULL
    );
    CREATE TABLE local_album_artwork_bindings (
      dataset_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      album_key TEXT NOT NULL,
      authority TEXT NOT NULL,
      membership TEXT NOT NULL,
      edition_id TEXT,
      representative_track_id TEXT,
      content_hash TEXT,
      evidence TEXT NOT NULL,
      revision INTEGER NOT NULL,
      PRIMARY KEY (dataset_id, root_id, album_key)
    );
  `);
  const oversizedResJpeg = makeFakeJpeg('OVERSIZED_ALBUM_RES', 600 * 1024); // > 512 KiB!
  const oversizedHash = createHash('sha256').update(oversizedResJpeg).digest('hex');
  const multiDiscJpeg = makeFakeJpeg('MULTIDISC_FOLDER', 2048);
  const multiDiscHash = createHash('sha256').update(multiDiscJpeg).digest('hex');
  const disabledJpeg = makeFakeJpeg('DISABLED_SECRET', 1024);
  const disabledHash = createHash('sha256').update(disabledJpeg).digest('hex');
  const unauthJpeg = makeFakeJpeg('UNAUTH_SECRET', 1024);
  const unauthHash = createHash('sha256').update(unauthJpeg).digest('hex');

  for (const [h, b] of [
    [oversizedHash, oversizedResJpeg],
    [multiDiscHash, multiDiscJpeg],
    [disabledHash, disabledJpeg],
    [unauthHash, unauthJpeg],
  ] as const) {
    resDb
      .prepare('INSERT INTO local_album_artwork_resources (content_hash, metadata, jpeg, payload_bytes) VALUES (?, ?, ?, ?)')
      .run(h, '{}', b, b.byteLength);
  }
  const dummy64 = '0'.repeat(64);
  // AlbumRes: ONLY embedded evidence + representative_track_id = tRes1 (tRes2 resolves via directory!)
  resDb
    .prepare('INSERT INTO local_album_artwork_bindings VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(
      datasetId,
      activeRootId,
      'alb-res-key',
      dummy64,
      dummy64,
      null,
      tRes1,
      oversizedHash,
      JSON.stringify({ embedded: { relative: 'ArtistOne/AlbumRes/01.wav' }, independent: [] }),
      7,
    );
  // AlbumMulti: independent folder image in CD1 (CD2 resolves via albumDirOf!)
  resDb
    .prepare('INSERT INTO local_album_artwork_bindings VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(
      datasetId,
      activeRootId,
      'alb-multi-key',
      dummy64,
      dummy64,
      null,
      tDisc1,
      multiDiscHash,
      JSON.stringify({ independent: [{ relative: 'ArtistOne/AlbumMulti/CD1/Front.jpg' }], embedded: null }),
      3,
    );
  // AlbumOverride also has a lower-priority resource binding (override PNG must win!)
  resDb
    .prepare('INSERT INTO local_album_artwork_bindings VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(
      datasetId,
      activeRootId,
      'alb-ov-key',
      dummy64,
      dummy64,
      null,
      tOv,
      multiDiscHash,
      JSON.stringify({ embedded: { relative: 'ArtistOne/AlbumOverride/01.flac' } }),
      2,
    );
  // Disabled & Unauthorized root bindings (MUST be blocked!)
  resDb
    .prepare('INSERT INTO local_album_artwork_bindings VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(
      datasetId,
      disabledRootId,
      'alb-dis-key',
      dummy64,
      dummy64,
      null,
      tDisabled,
      disabledHash,
      JSON.stringify({ embedded: { relative: 'DisabledArtist/DisabledAlbum/01.wav' } }),
      1,
    );
  resDb
    .prepare('INSERT INTO local_album_artwork_bindings VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(
      datasetId,
      unauthRootId,
      'alb-unauth-key',
      dummy64,
      dummy64,
      null,
      tUnauth,
      unauthHash,
      JSON.stringify({ embedded: { relative: 'UnauthArtist/UnauthAlbum/01.wav' } }),
      1,
    );
  resDb.close();

  // 3. Seed library-governance.v1.sqlite (`artwork_overrides` + `lyrics_overrides` + `manual_decisions`)
  const overridePngPath = path.join(overrideImgDir, 'override-cover.png');
  writeFileSync(overridePngPath, makeFakePng('GOV_OVERRIDE_PNG', 3000));
  const disabledOverridePath = path.join(overrideImgDir, 'disabled-override.png');
  writeFileSync(disabledOverridePath, makeFakePng('DISABLED_OV', 1024));
  const symlinkOverridePath = path.join(overrideImgDir, 'symlink-override.png');
  symlinkSync(overridePngPath, symlinkOverridePath);

  const govDb = new DatabaseSync(path.join(dataDir, 'library-governance.v1.sqlite'));
  govDb.exec(`
    CREATE TABLE artwork_overrides (
      album_key TEXT PRIMARY KEY,
      root_id TEXT NOT NULL,
      relative_dir TEXT NOT NULL,
      file_path TEXT NOT NULL,
      source_label TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE lyrics_overrides (
      track_id TEXT PRIMARY KEY,
      lrc_text TEXT NOT NULL,
      source_label TEXT NOT NULL DEFAULT 'LRCLIB',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE manual_decisions (
      kind TEXT NOT NULL,
      target TEXT NOT NULL,
      value TEXT,
      PRIMARY KEY (kind, target)
    );
  `);
  govDb
    .prepare('INSERT INTO artwork_overrides VALUES (?,?,?,?,?,?,?,?)')
    .run('alb-ov-key', activeRootId, 'ArtistOne/AlbumOverride', overridePngPath, '手动替换', 800, 800, 1700000001);
  govDb
    .prepare('INSERT INTO artwork_overrides VALUES (?,?,?,?,?,?,?,?)')
    .run('alb-dis-key', disabledRootId, 'DisabledArtist/DisabledAlbum', disabledOverridePath, '手动替换', 800, 800, 1700000002);

  // Governance lyrics for WAV tRes1 (no .lrc, no embedded -> hits governance fallback!)
  govDb
    .prepare('INSERT INTO lyrics_overrides VALUES (?,?,?,?)')
    .run(tRes1, '[00:02.00]治理库同步词一\n[00:07.50]治理库同步词二\n', 'LRCLIB (时间轴同步)', 1700000010);
  // Governance lyrics for tPrec (confirmed via manual_decisions -> beats .lrc sidecar AND embedded!)
  govDb
    .prepare('INSERT INTO lyrics_overrides VALUES (?,?,?,?)')
    .run(tPrec, '[00:01.00]Confirmed Private Lyric\n[00:05.00]Confirmed Line 2\n', '手动确认', 1700000011);
  govDb.prepare('INSERT INTO manual_decisions VALUES (?,?,?)').run('lyrics', tPrec, 'confirmed');
  // Governance lyrics on disabled/unauth tracks (MUST NOT leak!)
  govDb
    .prepare('INSERT INTO lyrics_overrides VALUES (?,?,?,?)')
    .run(tDisabled, '[00:01.00]Secret Disabled Lyric\n', 'LRCLIB', 1700000012);
  govDb
    .prepare('INSERT INTO lyrics_overrides VALUES (?,?,?,?)')
    .run(tUnauth, '[00:01.00]Secret Unauth Lyric\n', 'LRCLIB', 1700000013);
  govDb.close();

  // Deterministic thumbnail resizer simulating Electron nativeImage.resize(size).toJPEG(82)
  const resizeArtworkThumbnail = (raw: Uint8Array, maxPx: 96 | 160 | 256 | 512) => {
    const digest = createHash('sha256').update(raw).digest('hex').slice(0, 16);
    return {
      contentType: 'image/jpeg' as const,
      bytes: makeFakeJpeg(`RESIZED:${maxPx}:${digest}`, 128),
    };
  };

  const port = createDesktopMobileOnePort({
    getDataDirectory: () => dataDir,
    listHearts: async () => ({
      accountDomain: 'mousa:owner',
      items: [],
      total: 0,
      offset: 0,
      limit: 100,
      hasMore: false,
      sourceCounts: { local: 0, netease: 0, mobile: 0, roon: 0 },
    }),
    toggleHeart: async () => ({
      recordingId: 'rec-stub',
      aggregatedLiked: false,
      activeSources: [],
    }),
    getTrackLoudness: async () => ({ found: false }),
    resizeArtworkThumbnail,
  });

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  const family = new FamilyDirectory(dataDir);
  const ONE_DEV_ID = '99999999-1111-4111-8111-111111111111';
  family.inventory([]);
  family.inventory([{ deviceId: ONE_DEV_ID, deviceEpoch: 1, deviceName: 'ZX706', revoked: false }]);
  family.bind(ONE_DEV_ID, 1, owner);

  const authStub: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string): Promise<MobilePrincipal> {
      if (token !== 'token-one-275') throw new MobileServiceError(401, 'UNAUTHORIZED');
      return {
        serverId: 'server-275',
        deviceId: ONE_DEV_ID,
        datasetId,
        accountDomain: 'mousa:owner',
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: 'hash-one-275',
        accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    },
    async assertCurrent() {},
  };

  const oneBackend = createMobileOneBackend({
    auth: authStub,
    family,
    store,
    port,
    assertCurrent: () => undefined,
  });

  const legacyBackend: Mobile001Backend = {
    async dispatch(input) {
      if (input.operation === 'getServer') {
        const body = new TextEncoder().encode(
          JSON.stringify({
            serverId: 'server-275',
            displayName: 'Mousa 275 Test',
            contractVersion: '0.1.0',
            environment: 'development',
          }),
        );
        return {
          status: 200,
          headers: [['Content-Type', 'application/json']],
          body,
        };
      }
      const body = Buffer.from(JSON.stringify({ code: 'UNAUTHORIZED', message: 'unauth' }), 'utf8');
      return {
        status: 401,
        headers: [
          ['Content-Type', 'application/json; charset=utf-8'],
          ['Content-Length', String(body.byteLength)],
        ],
        body,
      };
    },
  };

  const tls = createSelfSignedCert(rootTmp);
  const server = createMobileHttpsServer({
    tls,
    host: '127.0.0.1',
    port: 0,
    backend: legacyBackend,
    mousaOne: oneBackend,
  });
  const running = await server.start();

  try {
    const authHeaders = { Authorization: 'Bearer token-one-275' };

    // A. Legacy iPhone server-info endpoint remains untouched (200)
    const legacySrv = await httpsRequest(running.baseUrl, '/mobile/v1/server');
    assert.equal(legacySrv.status, 200);

    // Discover canonical trackIds via findTracksByIds
    const liveTracks = await port.findTracksByIds(
      datasetId,
      [tRes1, tRes2, tDisc1, tDisc2, tOv, tPrec],
      new AbortController().signal,
    );
    const byUuid = new Map(liveTracks.map((t) => [t.localTrackUuid!, t]));
    assert.equal(liveTracks.length, 6);

    const trRes1 = byUuid.get(tRes1)!;
    const trRes2 = byUuid.get(tRes2)!;
    const trDisc2 = byUuid.get(tDisc2)!;
    const trOv = byUuid.get(tOv)!;
    const trPrec = byUuid.get(tPrec)!;

    // B. POST /artwork/batch -> oversized resource resized to 256px, Track 2 & Disc 2 match, Override beats resource!
    const batchArtRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/artwork/batch', {
      method: 'POST',
      headers: authHeaders,
      body: {
        tracks: [
          { trackId: trRes1.trackId, versionId: trRes1.versionId, contentRevision: trRes1.contentRevision },
          { trackId: trRes2.trackId, versionId: trRes2.versionId, contentRevision: trRes2.contentRevision },
          { trackId: trDisc2.trackId, versionId: trDisc2.versionId, contentRevision: trDisc2.contentRevision },
          { trackId: trOv.trackId, versionId: trOv.versionId, contentRevision: trOv.contentRevision },
        ],
      },
    });
    assert.equal(batchArtRes.status, 200);
    const artItems = batchArtRes.json().items;
    assert.equal(artItems.length, 4);

    // 1) Track 1 (oversized 600KiB resource -> resized 128B JPEG!)
    const aRes1 = artItems[0].artwork;
    assert.equal(aRes1.status, 'available');
    assert.equal(aRes1.rightsState, 'authorized_local');
    assert.equal(aRes1.cacheableOffline, true);
    assert.equal(aRes1.ownership, 'local_embedded');
    assert.equal(aRes1.contentType, 'image/jpeg');
    assert.equal(aRes1.byteLength, 128);
    assert.equal(aRes1.artworkId, `awr:${datasetId}:${oversizedHash}`);

    // 2) Track 2 in same album shares exact same artworkId, sha256, byteLength!
    const aRes2 = artItems[1].artwork;
    assert.equal(aRes2.artworkId, aRes1.artworkId);
    assert.equal(aRes2.sha256, aRes1.sha256);
    assert.equal(aRes2.byteLength, aRes1.byteLength);

    // 3) Disc 2 track inherits CD1 folder resource via albumDirOf!
    const aDisc2 = artItems[2].artwork;
    assert.equal(aDisc2.status, 'available');
    assert.equal(aDisc2.ownership, 'local_folder');
    assert.equal(aDisc2.artworkId, `awr:${datasetId}:${multiDiscHash}`);

    // 4) Governance artwork_overrides (awg:) takes precedence over album-artwork-resources!
    const aOv = artItems[3].artwork;
    assert.equal(aOv.status, 'available');
    assert.equal(aOv.ownership, 'local_library_selection');
    assert.equal(aOv.rightsState, 'authorized_local');
    assert.equal(aOv.cacheableOffline, true);
    assert.ok(aOv.artworkId.startsWith(`awg:${datasetId}:`));

    // C. Verify byte-for-byte parity between /artwork/batch and GET /artwork/:id?size=256 + headers + 304 ETag
    for (const [meta, tr] of [
      [aRes1, trRes1],
      [aRes2, trRes2],
      [aDisc2, trDisc2],
      [aOv, trOv],
    ] as const) {
      const q = new URLSearchParams({
        size: '256',
        trackId: tr.trackId,
        versionId: tr.versionId,
        contentRevision: tr.contentRevision,
      });
      const getRes = await httpsRequest(
        running.baseUrl,
        `/mobile/v1/one/artwork/${encodeURIComponent(meta.artworkId)}?${q.toString()}`,
        { headers: authHeaders },
      );
      assert.equal(getRes.status, 200);
      assert.equal(getRes.raw.byteLength, meta.byteLength);
      assert.equal(createHash('sha256').update(getRes.raw).digest('hex'), meta.sha256);
      assert.equal(getRes.headers['content-type'], meta.contentType);
      assert.equal(getRes.headers['etag'], `"${meta.sha256}"`);
      assert.equal(getRes.headers['x-mousa-artwork-id'], meta.artworkId);
      assert.equal(getRes.headers['x-mousa-artwork-revision'], meta.revision);
      assert.equal(getRes.headers['x-mousa-artwork-sha256'], meta.sha256);
      assert.equal(getRes.headers['x-mousa-artwork-ownership'], meta.ownership);
      assert.equal(getRes.headers['x-mousa-artwork-rights'], 'authorized_local');
      assert.equal(getRes.headers['x-mousa-artwork-status'], 'available');

      // 304 conditional check
      const notMod = await httpsRequest(
        running.baseUrl,
        `/mobile/v1/one/artwork/${encodeURIComponent(meta.artworkId)}?${q.toString()}`,
        { headers: { ...authHeaders, 'If-None-Match': `"${meta.sha256}"` } },
      );
      assert.equal(notMod.status, 304);
    }

    // D. Cross-album mismatch rejection (requesting Disc2 artworkId with Res1 trackId -> 404!)
    const crossAlb = await httpsRequest(
      running.baseUrl,
      `/mobile/v1/one/artwork/${encodeURIComponent(aDisc2.artworkId)}?size=256&trackId=${encodeURIComponent(trRes1.trackId)}`,
      { headers: authHeaders },
    );
    assert.equal(crossAlb.status, 404);

    // E. Security: disabled root & unauthorized root artwork MUST fail closed (403 ARTWORK_UNAUTHORIZED) even without trackId!
    const disArtRes = await httpsRequest(
      running.baseUrl,
      `/mobile/v1/one/artwork/${encodeURIComponent(`awr:${datasetId}:${disabledHash}`)}?size=256`,
      { headers: authHeaders },
    );
    assert.equal(disArtRes.status, 403);
    assert.equal(disArtRes.json().code, 'ARTWORK_UNAUTHORIZED');

    const unauthArtRes = await httpsRequest(
      running.baseUrl,
      `/mobile/v1/one/artwork/${encodeURIComponent(`awr:${datasetId}:${unauthHash}`)}?size=256`,
      { headers: authHeaders },
    );
    assert.equal(unauthArtRes.status, 403);
    assert.equal(unauthArtRes.json().code, 'ARTWORK_UNAUTHORIZED');

    // Direct governance artwork_overrides for disabled root also 403!
    const disOvId = `awg:${datasetId}:${createHash('sha256').update(JSON.stringify([disabledRootId, 'alb-dis-key', 'DisabledArtist/DisabledAlbum'])).digest('hex').slice(0, 24)}`;
    const disOvRes = await httpsRequest(
      running.baseUrl,
      `/mobile/v1/one/artwork/${encodeURIComponent(disOvId)}?size=256`,
      { headers: authHeaders },
    );
    assert.equal(disOvRes.status, 403);
    assert.equal(disOvRes.json().code, 'ARTWORK_UNAUTHORIZED');

    // F. Lyrics: governance fallback (WAV tRes1), embedded FLAC (tOv), confirmed manual_decisions precedence (tPrec)
    const lyrBatchRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/lyrics/batch', {
      method: 'POST',
      headers: authHeaders,
      body: {
        tracks: [
          { trackId: trRes1.trackId, versionId: trRes1.versionId, contentRevision: trRes1.contentRevision },
          { trackId: trOv.trackId, versionId: trOv.versionId, contentRevision: trOv.contentRevision },
          { trackId: trPrec.trackId, versionId: trPrec.versionId, contentRevision: trPrec.contentRevision },
        ],
      },
    });
    assert.equal(lyrBatchRes.status, 200);
    const lyrItems = lyrBatchRes.json().items;
    assert.equal(lyrItems[0].status, 'available');
    assert.equal(lyrItems[0].ownership, 'local_private_confirmed');
    assert.equal(lyrItems[0].rightsState, 'member_private_confirmed');
    assert.equal(lyrItems[0].cacheableOffline, true);
    assert.equal(lyrItems[0].format, 'lrc');
    assert.equal(lyrItems[0].synced, true);
    assert.equal(lyrItems[0].lineCount, 2);

    assert.equal(lyrItems[1].status, 'available');
    assert.equal(lyrItems[1].ownership, 'local_embedded');
    assert.equal(lyrItems[1].rightsState, 'authorized_local');
    assert.equal(lyrItems[1].cacheableOffline, true);
    assert.equal(lyrItems[1].format, 'lrc');
    assert.equal(lyrItems[1].synced, true);
    assert.equal(lyrItems[1].lineCount, 2);

    assert.equal(lyrItems[2].status, 'available');
    assert.equal(lyrItems[2].ownership, 'local_private_confirmed');
    assert.equal(lyrItems[2].rightsState, 'member_private_confirmed');

    // Full GET /tracks/:id/lyrics matches batch revision + sha256 + FamilyMaterials invariants + 304 ETag!
    for (const [meta, tr, expectedFirstLine] of [
      [lyrItems[0], trRes1, '治理库同步词一'],
      [lyrItems[1], trOv, '内嵌歌词首句'],
      [lyrItems[2], trPrec, 'Confirmed Private Lyric'],
    ] as const) {
      const q = new URLSearchParams({ versionId: tr.versionId, contentRevision: tr.contentRevision });
      const getLyr = await httpsRequest(
        running.baseUrl,
        `/mobile/v1/one/tracks/${encodeURIComponent(tr.trackId)}/lyrics?${q.toString()}`,
        { headers: authHeaders },
      );
      assert.equal(getLyr.status, 200);
      const body = getLyr.json();
      assert.equal(body.revision, meta.revision);
      assert.equal(body.sha256, meta.sha256);
      assert.equal(body.ownership, meta.ownership);
      assert.equal(body.rightsState, meta.rightsState);
      assert.equal(body.cacheableOffline, true);
      assert.equal(body.lines[0].text, expectedFirstLine);
      assert.equal(
        validateOneLyricsContractInvariants({
          format: body.format,
          synced: body.synced,
          lines: body.lines,
          rawText: body.rawText,
        }),
        true,
      );

      const notMod = await httpsRequest(
        running.baseUrl,
        `/mobile/v1/one/tracks/${encodeURIComponent(tr.trackId)}/lyrics?${q.toString()}`,
        { headers: { ...authHeaders, 'If-None-Match': `"${meta.revision}"` } },
      );
      assert.equal(notMod.status, 304);
    }

    // G. Security: disabled / unauthorized track lyrics MUST fail closed (`unauthorized`) and NEVER leak governance lyrics!
    const disTrackDirect = readAuthorizedLocalTrackLyricsSync(
      {
        ...trRes1,
        localTrackUuid: tDisabled,
        sourceRootId: disabledRootId,
        sourceRootPath: null,
        rootAuthorized: false,
        available: false,
      },
      {
        includeContent: true,
        memberId: owner,
        readPrivateLyrics: () => ({ text: '[00:01.00]MUST NOT LEAK', confirmed: true }),
      },
    );
    assert.equal(disTrackDirect.meta.status, 'unauthorized');
    assert.equal(disTrackDirect.meta.rightsState, 'root_unauthorized');
    assert.equal(disTrackDirect.meta.cacheableOffline, false);
    assert.equal(disTrackDirect.rawText, null);

    // Symlink artwork_overrides entry MUST be rejected fail-closed (never follow symlinks!)
    const govDb2 = new DatabaseSync(path.join(dataDir, 'library-governance.v1.sqlite'));
    govDb2
      .prepare('INSERT INTO artwork_overrides VALUES (?,?,?,?,?,?,?,?)')
      .run('alb-sym-key', activeRootId, 'ArtistOne/AlbumLyricsPrecedence', symlinkOverridePath, '符号链接测试', 800, 800, 1700000099);
    // Also remove manual_decisions for tPrec -> sidecar .lrc MUST beat unconfirmed lyrics_overrides AND embedded!
    govDb2.prepare("DELETE FROM manual_decisions WHERE kind = 'lyrics' AND target = ?").run(tPrec);
    govDb2.close();

    const symArtBatch = await httpsRequest(running.baseUrl, '/mobile/v1/one/artwork/batch', {
      method: 'POST',
      headers: authHeaders,
      body: { tracks: [{ trackId: trPrec.trackId, versionId: trPrec.versionId, contentRevision: trPrec.contentRevision }] },
    });
    assert.equal(symArtBatch.status, 200);
    assert.equal(symArtBatch.json().items[0].artwork.status, 'missing');

    const sidecarWins = await httpsRequest(
      running.baseUrl,
      `/mobile/v1/one/tracks/${encodeURIComponent(trPrec.trackId)}/lyrics?versionId=${encodeURIComponent(trPrec.versionId)}&contentRevision=${encodeURIComponent(trPrec.contentRevision)}`,
      { headers: authHeaders },
    );
    assert.equal(sidecarWins.status, 200);
    assert.equal(sidecarWins.json().ownership, 'local_sidecar');
    assert.equal(sidecarWins.json().rightsState, 'authorized_local');
    assert.equal(sidecarWins.json().lines[0].text, 'Sidecar Lyric');

    // Netease track -> rights_restricted
    const neteaseDirect = readAuthorizedLocalTrackLyricsSync(
      { ...trRes1, source: 'netease' },
      { includeContent: true, memberId: owner },
    );
    assert.equal(neteaseDirect.meta.status, 'rights_restricted');
    assert.equal(neteaseDirect.meta.cacheableOffline, false);
  } finally {
    await server.close();
    store.close();
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
