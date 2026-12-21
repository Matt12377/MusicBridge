import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import type { MousaHeartPlaylistEntry, MousaHeartPlaylistPage } from '@music-bridge/contracts';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileBackend } from '../src/main/mobile-backend.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';
import { createMousaOneDesktopService } from '../src/main/mousa-one-desktop-ipc.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { OneSyncStore, oneEditionItemId } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  ONE_TRIAL_ALLOWLIST_FILENAME,
  ONE_TRIAL_ALLOWLIST_STATUS_FILENAME,
  computeOneTrialAllowlistPolicySha256,
  createOneTrialAllowlistController,
  matchCatalogTrackToTrialAllowlist,
  parseAndValidateOneTrialAllowlistJson,
} from '../../../packages/bridge-core/src/mobile/one-trial-allowlist.js';
import { computeRecordingIdentity } from '../../../packages/bridge-core/src/recommendations/recording-identity.js';
import { authorizeSourceDirectory } from '../../../packages/bridge-core/src/recording/source-files.js';

import os from 'node:os';
const TEMP_ROOT = process.env.TMPDIR || os.tmpdir();

function generateSelfSignedCert(dir: string): { keyPem: string; certPem: string } {
  const keyPath = path.join(dir, 'c28-dev.key');
  const certPath = path.join(dir, 'c28-dev.crt');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  return { keyPem: readFileSync(keyPath, 'utf8'), certPem: readFileSync(certPath, 'utf8') };
}

function makePcmWav(sampleRate: number, bitsPerSample: number, channels: number, frames: number, seed: number): Buffer {
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < dataSize; i += 1) {
    buf[44 + i] = (seed + i * 31) & 0xff;
  }
  return buf;
}

function makeMinimalFlac(sampleRate: number, bitsPerSample: number, channels: number, totalSamples: number, seed: number): Buffer {
  // Valid fLaC + STREAMINFO metadata block (last-block=1, type=0, len=34) + deterministic payload bytes
  const header = Buffer.alloc(4 + 4 + 34);
  header.write('fLaC', 0, 'ascii');
  header[4] = 0x80; // last metadata block + STREAMINFO (0)
  header[5] = 0x00;
  header[6] = 0x00;
  header[7] = 34;
  // min/max block size = 4096
  header.writeUInt16BE(4096, 8);
  header.writeUInt16BE(4096, 10);
  // min/max frame size = 0 (bytes 12..17)
  // 20-bit sampleRate | 3-bit (channels-1) | 5-bit (bps-1) | 36-bit totalSamples => 64 bits at bytes 18..25
  const packed =
    (BigInt(sampleRate) << 44n) |
    (BigInt(channels - 1) << 41n) |
    (BigInt(bitsPerSample - 1) << 36n) |
    BigInt(totalSamples);
  header.writeBigUInt64BE(packed, 18);
  // 16-byte MD5 placeholder at bytes 26..41
  for (let i = 0; i < 16; i += 1) header[26 + i] = (seed + i * 7) & 0xff;
  const payload = Buffer.alloc(1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (seed * 13 + i) & 0xff;
  return Buffer.concat([header, payload]);
}

function sha256Buf(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256Json(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

function createCatalogSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_ledger (command_id TEXT, operation TEXT NOT NULL, fingerprint TEXT, request TEXT, result TEXT, created_at TEXT);
    CREATE TABLE local_scan_file_state (asset_id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
}

async function httpsCall(
  baseUrl: string,
  method: string,
  reqPath: string,
  opts?: {
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer; json: () => any }> {
  const url = new URL(reqPath, baseUrl);
  const bodyBuf = opts?.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method,
        rejectUnauthorized: false,
        headers: {
          Host: url.host,
          ...(opts?.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(bodyBuf ? { 'Content-Type': 'application/json', 'Content-Length': String(bodyBuf.byteLength) } : {}),
          ...(opts?.headers ?? {}),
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
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

describe('MO706-C28 strict 6-track trial allowlist mode', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('validates schema strictly and fails closed on >6 entries, unknown keys, symlink, bad mode, or wrong dataset', () => {
    const tmp = mkdtempSync(path.join(TEMP_ROOT, 'c28-allowlist-unit-'));
    cleanupDirs.push(tmp);
    const ds = '11111111-1111-4111-8111-111111111111';

    const makeEntry = (i: number) => ({
      slot: i,
      localTrackUuid: `00000000-0000-4000-8000-00000000000${i}`,
      assetId: `10000000-0000-4000-8000-00000000000${i}`,
      fileRevision: '1',
      versionId: `lv:${String(i).repeat(64)}`,
      contentRevision: `lc:${String(i).repeat(64)}`,
      expectedSha256: `${String(i).repeat(64)}`,
      expectedByteSize: 10000 + i,
      expectedTotalFrames: 44100 + i,
    });

    // Valid 6-entry config -> deterministic policySha256 independent of order
    const cfgA = {
      schemaVersion: 1,
      mode: 'strict_allowlist_v1',
      enabled: true,
      datasetId: ds,
      maxEntries: 6,
      allowedMemberIds: ['owner'],
      blockAutomaticHeartSync: true,
      allowOnlyEssentialReceipts: true,
      entries: [1, 2, 3, 4, 5, 6].map(makeEntry),
    };
    const cfgB = {
      ...cfgA,
      entries: [6, 5, 4, 3, 2, 1].map((n, idx) => ({ ...makeEntry(n), slot: idx + 1 })),
    };
    const pA = parseAndValidateOneTrialAllowlistJson(JSON.stringify(cfgA), ds);
    const pB = parseAndValidateOneTrialAllowlistJson(JSON.stringify(cfgB), ds);
    assert.equal(pA.ok, true);
    assert.equal(pB.ok, true);
    if (pA.ok && pB.ok) {
      assert.equal(pA.policy.policySha256, pB.policy.policySha256);
      assert.equal(
        pA.policy.policySha256,
        computeOneTrialAllowlistPolicySha256({
          datasetId: ds,
          maxEntries: 6,
          allowedMemberIds: ['owner'],
          entries: pA.policy.entries,
        }),
      );
    }

    // Reject 7 entries or maxEntries > 6
    const seven = { ...cfgA, maxEntries: 7, entries: [1, 2, 3, 4, 5, 6, 7].map(makeEntry) };
    assert.equal(parseAndValidateOneTrialAllowlistJson(JSON.stringify(seven), ds).ok, false);
    const sevenInSix = { ...cfgA, entries: [1, 2, 3, 4, 5, 6, 7].map(makeEntry) };
    assert.equal(parseAndValidateOneTrialAllowlistJson(JSON.stringify(sevenInSix), ds).ok, false);

    // Reject wrong datasetId, enabled=false, blockAutomaticHeartSync=false, unknown keys, duplicates
    assert.equal(parseAndValidateOneTrialAllowlistJson(JSON.stringify(cfgA), '22222222-2222-4222-8222-222222222222').ok, false);
    assert.equal(parseAndValidateOneTrialAllowlistJson(JSON.stringify({ ...cfgA, enabled: false }), ds).ok, false);
    assert.equal(parseAndValidateOneTrialAllowlistJson(JSON.stringify({ ...cfgA, blockAutomaticHeartSync: false }), ds).ok, false);
    assert.equal(parseAndValidateOneTrialAllowlistJson(JSON.stringify({ ...cfgA, allowOnlyEssentialReceipts: false }), ds).ok, false);
    assert.equal(parseAndValidateOneTrialAllowlistJson(JSON.stringify({ ...cfgA, extraField: 1 }), ds).ok, false);
    assert.equal(
      parseAndValidateOneTrialAllowlistJson(
        JSON.stringify({ ...cfgA, entries: [makeEntry(1), { ...makeEntry(1), slot: 2 }] }),
        ds,
      ).ok,
      false,
    );

    // File security: reject 0644 permissions and symlinks (fail-closed!)
    const dataDir = path.join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const allowFile = path.join(dataDir, ONE_TRIAL_ALLOWLIST_FILENAME);
    writeFileSync(allowFile, JSON.stringify(cfgA), { mode: 0o600 });
    chmodSync(allowFile, 0o644);
    const ctrl = createOneTrialAllowlistController({ dataDirectory: dataDir, writeStatusSnapshot: true });
    const evOpenMode = ctrl.evaluate(ds);
    assert.equal(evOpenMode.state, 'invalid_fail_closed');
    if (evOpenMode.state === 'invalid_fail_closed') {
      assert.equal(evOpenMode.reason, 'allowlist_permissions_too_open');
    }

    // Fix mode to 0600 -> active + writes anonymous 0600 status snapshot
    chmodSync(allowFile, 0o600);
    const evOk = ctrl.evaluate(ds);
    assert.equal(evOk.state, 'active');
    const statusPath = path.join(dataDir, ONE_TRIAL_ALLOWLIST_STATUS_FILENAME);
    const statusJson = JSON.parse(readFileSync(statusPath, 'utf8'));
    assert.equal(statusJson.active, true);
    assert.equal(statusJson.valid, true);
    assert.equal(statusJson.entryCount, 6);
    assert.equal(statusJson.policySha256, pA.ok ? pA.policy.policySha256 : '');
    assert.equal(statSync(statusPath).mode & 0o077, 0);
    // Ensure status snapshot leaks ZERO private track UUIDs or asset IDs
    const statusRaw = readFileSync(statusPath, 'utf8');
    assert.equal(statusRaw.includes('00000000-0000-4000-8000-000000000001'), false);
    assert.equal(statusRaw.includes('10000000-0000-4000-8000-000000000001'), false);

    // Replace with symlink -> fail-closed!
    const outsideTarget = path.join(tmp, 'outside.json');
    writeFileSync(outsideTarget, JSON.stringify(cfgA), { mode: 0o600 });
    unlinkSync(allowFile);
    symlinkSync(outsideTarget, allowFile);
    const evSym = ctrl.evaluate(ds);
    assert.equal(evSym.state, 'invalid_fail_closed');
    if (evSym.state === 'invalid_fail_closed') {
      assert.equal(evSym.reason, 'allowlist_must_be_regular_file');
    }
  });

  it('enforces 6-track allowlist over real HTTPS + real SQLite, blocks 7th/wrong-edition/writes, survives restart, and keeps legacy iPhone working', async () => {
    const tmp = mkdtempSync(path.join(TEMP_ROOT, 'c28-e2e-'));
    cleanupDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const musicRoot = path.join(tmp, 'music-root');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(path.join(musicRoot, 'AlbumTrial'), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(musicRoot, 'AlbumOther'), { recursive: true, mode: 0o700 });

    const datasetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const serverId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sourceRootId = 'sr-trial-1';
    const catalogRootId = 'cr-trial-1';
    const rootStat = statSync(musicRoot, { bigint: true });

    // Seed 9 local tracks:
    // 1..3 WAV (allowlisted), 4..6 FLAC (allowlisted),
    // 7 WAV (7th track NOT allowlisted),
    // 8 FLAC (same recordingId sibling edition of track #1, NOT allowlisted),
    // 9 WAV (extra non-allowlisted track)
    interface SeedTrack {
      idx: number;
      uuid: string;
      assetId: string;
      rel: string;
      title: string;
      artist: string;
      album: string;
      container: 'WAV' | 'FLAC';
      codec: 'PCM' | 'FLAC';
      sampleRate: number;
      bps: number;
      frames: number;
      bytes: Buffer;
      sha256: string;
      recordingId: string;
      versionId: string;
      contentRevision: string;
      canonicalTrackId: string;
    }

    const specs: Array<{
      idx: number;
      rel: string;
      title: string;
      artist: string;
      album: string;
      container: 'WAV' | 'FLAC';
      sampleRate: number;
      bps: number;
      frames: number;
    }> = [
      { idx: 1, rel: 'AlbumTrial/01.wav', title: 'Alpha Dawn', artist: 'Synth Artist', album: 'Trial Six', container: 'WAV', sampleRate: 44100, bps: 16, frames: 4410 },
      { idx: 2, rel: 'AlbumTrial/02.wav', title: 'Beta Mist', artist: 'Synth Artist', album: 'Trial Six', container: 'WAV', sampleRate: 48000, bps: 24, frames: 4800 },
      { idx: 3, rel: 'AlbumTrial/03.wav', title: 'Gamma Tide', artist: 'Synth Artist', album: 'Trial Six', container: 'WAV', sampleRate: 88200, bps: 24, frames: 8820 },
      { idx: 4, rel: 'AlbumTrial/04.flac', title: 'Delta Wind', artist: 'Synth Artist', album: 'Trial Six', container: 'FLAC', sampleRate: 44100, bps: 16, frames: 44100 },
      { idx: 5, rel: 'AlbumTrial/05.flac', title: 'Epsilon Moon', artist: 'Synth Artist', album: 'Trial Six', container: 'FLAC', sampleRate: 96000, bps: 24, frames: 96000 },
      { idx: 6, rel: 'AlbumTrial/06.flac', title: 'Zeta Horizon', artist: 'Synth Artist', album: 'Trial Six', container: 'FLAC', sampleRate: 192000, bps: 24, frames: 192000 },
      { idx: 7, rel: 'AlbumOther/07.wav', title: 'Seventh Forbidden', artist: 'Other Artist', album: 'Outside Seven', container: 'WAV', sampleRate: 44100, bps: 16, frames: 4410 },
      { idx: 8, rel: 'AlbumOther/08-sibling.flac', title: 'Alpha Dawn', artist: 'Synth Artist', album: 'Trial Six', container: 'FLAC', sampleRate: 96000, bps: 24, frames: 9600 },
      { idx: 9, rel: 'AlbumOther/09.wav', title: 'Ninth Forbidden', artist: 'Other Artist', album: 'Outside Nine', container: 'WAV', sampleRate: 44100, bps: 16, frames: 4410 },
    ];

    const dbPath = path.join(dataDir, 'collection.v1.sqlite');
    const db = new DatabaseSync(dbPath);
    createCatalogSchema(db);
    const authRoot = await authorizeSourceDirectory(musicRoot);
    db.prepare('INSERT INTO source_roots (id, data) VALUES (?, ?)').run(
      sourceRootId,
      JSON.stringify({ ...authRoot, id: sourceRootId, label: 'SyntheticVolume' }),
    );
    db.prepare('INSERT INTO local_catalog_roots (id, source_root_id, data) VALUES (?, ?, ?)').run(
      catalogRootId,
      sourceRootId,
      JSON.stringify({ id: catalogRootId, sourceRootId, role: 'library', revision: '1' }),
    );

    const seeded: SeedTrack[] = [];
    for (const s of specs) {
      const uuid = `10000000-0000-4000-8000-00000000000${s.idx}`;
      const assetId = `20000000-0000-4000-8000-00000000000${s.idx}`;
      const bytes =
        s.container === 'WAV'
          ? makePcmWav(s.sampleRate, s.bps, 2, s.frames, s.idx * 17)
          : makeMinimalFlac(s.sampleRate, s.bps, 2, s.frames, s.idx * 23);
      const absFile = path.join(musicRoot, s.rel);
      writeFileSync(absFile, bytes);
      const fst = statSync(absFile, { bigint: true });
      const fileSig = `${fst.dev}:${fst.ino}:${fst.size}:${fst.mtimeNs}:${fst.ctimeNs}`;
      const durSec = s.frames / s.sampleRate;

      db.prepare('INSERT INTO local_catalog_assets (id, root_id, source_root_id, relative, data) VALUES (?, ?, ?, ?, ?)').run(
        assetId,
        catalogRootId,
        sourceRootId,
        s.rel,
        JSON.stringify({
          id: assetId,
          fileRevision: '1',
          status: 'active',
          libraryRootId: catalogRootId,
          sourceRootId,
          rootRevision: '1',
        }),
      );
      db.prepare('INSERT INTO local_catalog_tracks (id, asset_id, data) VALUES (?, ?, ?)').run(
        uuid,
        assetId,
        JSON.stringify({ id: uuid, selectionRevision: '1', segment: null }),
      );
      db.prepare('INSERT INTO local_catalog_observations (track_id, data) VALUES (?, ?)').run(
        uuid,
        JSON.stringify({
          fields: { title: s.title, artists: [s.artist], album: s.album, albumArtist: s.artist, track: s.idx },
        }),
      );
      db.prepare('INSERT INTO local_scan_file_state (asset_id, data) VALUES (?, ?)').run(
        assetId,
        JSON.stringify({
          signature: fileSig,
          readFacts: {
            technical: {
              container: s.container,
              codec: s.container === 'WAV' ? 'PCM' : 'FLAC',
              lossless: true,
              sampleRateHz: s.sampleRate,
              bitsPerSample: s.bps,
              channels: 2,
              durationSeconds: durSec,
            },
          },
        }),
      );
      db.prepare(
        'INSERT INTO local_catalog_ledger (command_id, operation, fingerprint, request, result, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`cmd-${s.idx}`, 'create-track', `fp-${s.idx}`, '{}', JSON.stringify({ id: uuid }), '2026-12-20T00:00:00.000Z');

      const dir = path.posix.dirname(s.rel);
      const albumKey = `directory-${sha256Json([catalogRootId, dir])}`;
      const groupHash = sha256Json([catalogRootId, albumKey]);
      const canonicalTrackId = `mt:${datasetId}:${uuid}:${groupHash}`;
      const digest = sha256Json([datasetId, assetId, '1', '1', null]);
      const recId = computeRecordingIdentity({
        title: s.title,
        artists: [s.artist],
        album: s.album,
        durationMs: Math.round(durSec * 1000),
      }).recordingId;

      seeded.push({
        idx: s.idx,
        uuid,
        assetId,
        rel: s.rel,
        title: s.title,
        artist: s.artist,
        album: s.album,
        container: s.container,
        codec: s.container === 'WAV' ? 'PCM' : 'FLAC',
        sampleRate: s.sampleRate,
        bps: s.bps,
        frames: s.frames,
        bytes,
        sha256: sha256Buf(bytes),
        recordingId: recId,
        versionId: `lv:${digest}`,
        contentRevision: `lc:${digest}`,
        canonicalTrackId,
      });
    }
    db.close();

    // Seed ALL 9 tracks as member hearts (simulating whole-library hearts that MUST NOT be delivered to 706!)
    const hearts: MousaHeartPlaylistEntry[] = seeded.map((t, i) => ({
      recording: {
        recordingId: t.recordingId,
        workKey: `wk:${t.recordingId}`,
        title: t.title,
        artists: [t.artist],
        album: t.album,
        durationMs: Math.round((t.frames / t.sampleRate) * 1000),
        versionMarkers: [],
        language: 'unknown',
        sources: [
          {
            sourceKind: 'local',
            sourceEntityId: t.uuid,
            trackId: t.canonicalTrackId,
            playable: true,
          },
        ],
      },
      firstObservedAt: 1700000000000 + i * 1000,
      updatedAt: 1700000000000 + i * 1000,
      sources: [{ sourceKind: 'local', sourceEntityId: t.uuid, likedAt: 1700000000000 + i * 1000 }],
    })) as unknown as MousaHeartPlaylistEntry[];

    let heartMutations = 0;
    const loudnessQueriedIds: string[] = [];

    // Write strict 6-track allowlist for tracks #1..#6 (chmod 0600)
    const allowlistConfig = {
      schemaVersion: 1,
      mode: 'strict_allowlist_v1' as const,
      enabled: true,
      datasetId,
      maxEntries: 6,
      allowedMemberIds: [owner],
      blockAutomaticHeartSync: true,
      allowOnlyEssentialReceipts: true,
      createdAt: '2026-12-21T03:00:00.000Z',
      entries: seeded.slice(0, 6).map((t) => ({
        slot: t.idx,
        localTrackUuid: t.uuid,
        assetId: t.assetId,
        fileRevision: '1',
        versionId: t.versionId,
        contentRevision: t.contentRevision,
        trackId: t.canonicalTrackId,
        recordingId: t.recordingId,
        expectedSha256: t.sha256,
        expectedByteSize: t.bytes.byteLength,
        expectedTotalFrames: t.frames,
      })),
    };
    const expectedPolicySha256 = computeOneTrialAllowlistPolicySha256({
      datasetId,
      maxEntries: 6,
      allowedMemberIds: [owner],
      entries: allowlistConfig.entries,
    });
    const allowlistPath = path.join(dataDir, ONE_TRIAL_ALLOWLIST_FILENAME);
    writeFileSync(allowlistPath, JSON.stringify(allowlistConfig, null, 2), { mode: 0o600 });
    chmodSync(allowlistPath, 0o600);

    // Persistent sealed mobile auth store & family directory across simulated server restarts!
    const authKey = Buffer.alloc(32, 0x42);
    const cert = generateSelfSignedCert(tmp);
    let sealedState: { revision: number; commitId: string; sealed: Uint8Array } | null = null;
    const ownerRequest = async (req: any): Promise<any> => {
      if (req.kind === 'load') {
        if (!sealedState) {
          return { kind: 'missing', datasetId, revision: 0 };
        }
        return {
          kind: 'sealed',
          datasetId,
          revision: sealedState.revision,
          commitId: sealedState.commitId,
          sealed: new Uint8Array(sealedState.sealed),
        };
      }
      if (req.kind === 'save') {
        const currentRev = sealedState?.revision ?? 0;
        if (req.request.expectedRevision !== currentRev) {
          return { kind: 'conflict', datasetId, currentRevision: currentRev };
        }
        const nextRev = currentRev + 1;
        sealedState = {
          revision: nextRev,
          commitId: req.request.commitId,
          sealed: new Uint8Array(req.request.sealed),
        };
        return { kind: 'saved', datasetId, revision: nextRev, commitId: req.request.commitId };
      }
      return { kind: 'ok' };
    };

    const startInstance = async () => {
      const family = new FamilyDirectory(dataDir);
      const store = new OneSyncStore(path.join(dataDir, 'mousa-one-sync.v1.sqlite'));
      const trialAllowlist = createOneTrialAllowlistController({
        dataDirectory: dataDir,
        appVersion: '7.10.12',
        buildVersion: '272',
      });
      const port = createDesktopMobileOnePort({
        getDataDirectory: () => dataDir,
        listHearts: async () =>
          ({
            items: hearts,
            total: hearts.length,
            offset: 0,
            limit: hearts.length,
          }) as unknown as MousaHeartPlaylistPage,
        toggleHeart: async () => {
          heartMutations += 1;
          throw new Error('heart toggle must never run during strict trial allowlist mode');
        },
        getTrackLoudness: async (trackId) => {
          loudnessQueriedIds.push(trackId);
          return { found: true, integratedLufs: -14.2, truePeakDbtp: -1.1 };
        },
        canInspectLocalFile: (cand) => {
          const ev = trialAllowlist.evaluate(cand.datasetId);
          if (ev.state === 'unrestricted') return true;
          if (ev.state === 'invalid_fail_closed') return false;
          return matchCatalogTrackToTrialAllowlist(ev.policy, { ...cand, source: 'local', isCueSegment: false }) !== null;
        },
      });
      const desktopService = createMousaOneDesktopService({
        family,
        store,
        port,
        currentDataset: async () => datasetId,
        getActiveMemberId: () => family.current,
        enabled: () => true,
        trialAllowlist,
      });
      const mobileBackend = createMobileBackend({
        serverId,
        datasetId,
        authKey,
        displayName: 'Mousa C28 Test',
        environment: 'development',
        requestOwner: ownerRequest,
        resizeArtwork: (b) => b,
        family,
        mousaOne: {
          store,
          port,
          trialAllowlist,
          enabled: () => true,
        },
        assertCurrent: () => undefined,
      });
      const server = createMobileHttpsServer({
        tls: { key: cert.keyPem, cert: cert.certPem },
        host: '127.0.0.1',
        port: 0,
        backend: mobileBackend.backend,
        mousaOne: mobileBackend.mousaOneBackend,
      });
      const listening = await server.start();
      return {
        family,
        store,
        trialAllowlist,
        desktopService,
        mobileBackend,
        server,
        baseUrl: listening.baseUrl,
        close: async () => {
          await server.close();
          await mobileBackend.close();
          store.close();
        },
      };
    };

    const inst1 = await startInstance();
    let oneToken = '';
    let oneDeviceId = '';
    let iphoneToken = '';
    let member2Token = '';

    try {
      // 1. Pair legacy iPhone (bound to owner), 706 (initially UNBOUND!), and a second member's device
      const pairDevice = async (label: string, bindTo: string | null, deviceType?: 'ios' | 'mousa_one') => {
        const permit = await inst1.mobileBackend.auth.issuePairing();
        const pairClaim = await inst1.mobileBackend.auth.claim(
          { pairingSecret: permit.pairingSecret, deviceName: label, installationId: randomUUID() },
          randomUUID(),
        );
        const principal = await inst1.mobileBackend.auth.authenticate(pairClaim.accessToken);
        if (bindTo) {
          inst1.family.bind(principal.deviceId, principal.deviceEpoch, bindTo);
        }
        if (deviceType) {
          inst1.family.contact(principal.deviceId, principal.deviceEpoch, new Map([['clientKind', deviceType]]));
        }
        return { accessToken: pairClaim.accessToken, deviceId: principal.deviceId, deviceEpoch: principal.deviceEpoch };
      };

      const iphone = await pairDevice('Legacy iPhone', owner, 'ios');
      iphoneToken = iphone.accessToken;

      const one706 = await pairDevice('Sony NW-ZX706', null, 'mousa_one');
      oneToken = one706.accessToken;
      oneDeviceId = one706.deviceId;

      const secondMember = inst1.family.add('Guest Member');
      const otherDev = await pairDevice('Other 706', secondMember.id, 'mousa_one');
      member2Token = otherDev.accessToken;

      // 2. BEFORE binding 706 to a member: capabilities returns 200 with full verifiable trialAllowlist proof, inbox stays 403 FORBIDDEN_UNBOUND!
      const capUnbound = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: oneToken });
      assert.equal(capUnbound.status, 200);
      const capUnboundBody = capUnbound.json();
      assert.equal(capUnboundBody.member.bound, false);
      assert.equal(capUnboundBody.trialAllowlist.active, true);
      assert.equal(capUnboundBody.trialAllowlist.valid, true);
      assert.equal(capUnboundBody.trialAllowlist.mode, 'strict_allowlist_v1');
      assert.equal(capUnboundBody.trialAllowlist.maxEntries, 6);
      assert.equal(capUnboundBody.trialAllowlist.entryCount, 6);
      assert.equal(capUnboundBody.trialAllowlist.policySha256, expectedPolicySha256);
      assert.equal(capUnboundBody.trialAllowlist.writeProtected, true);
      assert.equal(capUnboundBody.trialAllowlist.autoHeartSyncBlocked, true);
      assert.equal(capUnboundBody.features.trialAllowlistMode, true);
      assert.equal(capUnboundBody.features.n200Relay, false);
      assert.equal(capUnboundBody.features.longQueueRounds, false);
      assert.equal(capUnboundBody.features.homeOverview, false);

      const inboxUnbound = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/one/inbox', { token: oneToken });
      assert.equal(inboxUnbound.status, 403);
      assert.equal(inboxUnbound.json().code, 'FORBIDDEN_UNBOUND');

      // 3. Bind 706 to owner -> inbox returns ONLY exact 6 allowlisted tracks (NOT all 9 hearts!)
      inst1.family.bind(one706.deviceId, one706.deviceEpoch, owner);

      const inboxLight = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&detail=light', { token: oneToken });
      assert.equal(inboxLight.status, 200);
      const inboxLightBody = inboxLight.json();
      assert.equal(inboxLightBody.totalItems, 6);
      assert.equal(inboxLightBody.items.length, 6);
      const returnedTrackIds = inboxLightBody.items.map((it: any) => it.trackId);
      for (const t of seeded.slice(0, 6)) {
        assert.equal(returnedTrackIds.includes(t.canonicalTrackId), true);
      }
      assert.equal(returnedTrackIds.includes(seeded[6]!.canonicalTrackId), false);
      assert.equal(returnedTrackIds.includes(seeded[7]!.canonicalTrackId), false);
      assert.equal(returnedTrackIds.includes(seeded[8]!.canonicalTrackId), false);
      assert.equal(
        inboxLightBody.items.every(
          (it: any) => it.resolutionState === 'resolved_original' && it.retentionReasons[0]?.kind === 'manual_send',
        ),
        true,
      );

      const inboxFull = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32', { token: oneToken });
      assert.equal(inboxFull.status, 200);
      assert.equal(inboxFull.json().items.length, 6);
      assert.equal(
        inboxFull.json().items.every((it: any) => it.edition?.original?.eligible === true && it.edition?.original?.sha256),
        true,
      );

      // 4. Download allowlisted track #1 (WAV) and track #4 (FLAC) via meta + 2-part Range resume (206)
      for (const target of [seeded[0]!, seeded[3]!]) {
        const metaRes = await httpsCall(
          inst1.baseUrl,
          'GET',
          `/mobile/v1/one/originals/${encodeURIComponent(target.canonicalTrackId)}/meta?expectedVersionId=${encodeURIComponent(target.versionId)}&expectedContentRevision=${encodeURIComponent(target.contentRevision)}`,
          { token: oneToken },
        );
        assert.equal(metaRes.status, 200);
        const meta = metaRes.json();
        assert.equal(meta.sha256, target.sha256);
        assert.equal(meta.byteSize, target.bytes.byteLength);
        assert.equal(meta.audio.totalFrames, target.frames);

        const part1 = await httpsCall(
          inst1.baseUrl,
          'GET',
          `/mobile/v1/one/originals/${encodeURIComponent(target.canonicalTrackId)}/file`,
          {
            token: oneToken,
            headers: {
              Range: 'bytes=0-255',
              'X-Mousa-Expected-Version-Id': target.versionId,
              'X-Mousa-Expected-Content-Revision': target.contentRevision,
              'X-Mousa-Expected-Sha256': target.sha256,
            },
          },
        );
        assert.equal(part1.status, 206);
        const part2 = await httpsCall(
          inst1.baseUrl,
          'GET',
          `/mobile/v1/one/originals/${encodeURIComponent(target.canonicalTrackId)}/file`,
          {
            token: oneToken,
            headers: {
              Range: 'bytes=256-',
              'X-Mousa-Expected-Version-Id': target.versionId,
              'X-Mousa-Expected-Content-Revision': target.contentRevision,
              'X-Mousa-Expected-Sha256': target.sha256,
            },
          },
        );
        assert.equal(part2.status, 206);
        assert.equal(Buffer.concat([part1.raw, part2.raw]).equals(target.bytes), true);
      }

      // 5. Reject 7th track (#7), sibling edition (#8), and forged trackId BEFORE opening file or reading loudness!
      const loudnessBefore = loudnessQueriedIds.length;
      const track7 = seeded[6]!;
      const track8Sibling = seeded[7]!;
      const forgedTrack1Id = `mt:${datasetId}:${seeded[0]!.uuid}:${'f'.repeat(64)}`;

      for (const badId of [track7.canonicalTrackId, track8Sibling.canonicalTrackId, forgedTrack1Id]) {
        const m = await httpsCall(inst1.baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(badId)}/meta`, {
          token: oneToken,
        });
        assert.equal(m.status, 403);
        assert.equal(m.json().code, 'TRIAL_ALLOWLIST_FORBIDDEN');
        const f = await httpsCall(inst1.baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(badId)}/file`, {
          token: oneToken,
        });
        assert.equal(f.status, 403);
        assert.equal(f.json().code, 'TRIAL_ALLOWLIST_FORBIDDEN');
      }
      // Wrong versionId on track #1 rejected with 409 CONTENT_REVISION_MISMATCH
      const wrongVer = await httpsCall(
        inst1.baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(seeded[0]!.canonicalTrackId)}/meta?expectedVersionId=lv:${'0'.repeat(64)}`,
        { token: oneToken },
      );
      assert.equal(wrongVer.status, 409);
      assert.equal(wrongVer.json().code, 'CONTENT_REVISION_MISMATCH');

      // Loudness batch rejects 7th track before querying loudness
      const loud7 = await httpsCall(inst1.baseUrl, 'POST', '/mobile/v1/one/loudness/batch', {
        token: oneToken,
        body: { items: [{ trackId: track7.canonicalTrackId }] },
      });
      assert.equal(loud7.status, 403);
      assert.equal(loud7.json().code, 'TRIAL_ALLOWLIST_FORBIDDEN');
      assert.equal(loudnessQueriedIds.length, loudnessBefore);

      // 6. Essential receipt succeeds for allowlisted track #1, rejects 7th track!
      const receipt1 = await httpsCall(inst1.baseUrl, 'POST', '/mobile/v1/one/inbox/receipts', {
        token: oneToken,
        headers: { 'Idempotency-Key': 'rcpt-c28-1' },
        body: {
          itemId: oneEditionItemId(seeded[0]!.versionId),
          trackId: seeded[0]!.canonicalTrackId,
          versionId: seeded[0]!.versionId,
          contentRevision: seeded[0]!.contentRevision,
          state: 'verified_playable',
          receivedBytes: seeded[0]!.bytes.byteLength,
          verifiedSha256: seeded[0]!.sha256,
          devicePlayable: true,
          verifiedTotalFrames: seeded[0]!.frames,
        },
      });
      assert.equal(receipt1.status, 200);
      assert.equal(receipt1.json().receipt.state, 'verified_playable');

      const receipt7 = await httpsCall(inst1.baseUrl, 'POST', '/mobile/v1/one/inbox/receipts', {
        token: oneToken,
        headers: { 'Idempotency-Key': 'rcpt-c28-7' },
        body: {
          itemId: oneEditionItemId(track7.versionId),
          trackId: track7.canonicalTrackId,
          versionId: track7.versionId,
          contentRevision: track7.contentRevision,
          state: 'dispatched',
          receivedBytes: 128,
        },
      });
      assert.equal(receipt7.status, 403);
      assert.equal(receipt7.json().code, 'TRIAL_ALLOWLIST_FORBIDDEN');

      // 7. Block ALL out-of-scope reads/writes (hearts, send, remove, playlists, conflicts, queue, home, search, relay, tapes, recording)
      const forbiddenCalls: Array<[string, string, unknown?]> = [
        ['POST', '/mobile/v1/one/hearts/set', { recordingId: seeded[0]!.recordingId, liked: false }],
        ['POST', '/mobile/v1/one/hearts/edition-preference', { recordingId: seeded[0]!.recordingId, trackId: seeded[0]!.canonicalTrackId }],
        ['POST', '/mobile/v1/one/inbox/send', { items: [{ trackId: track7.canonicalTrackId, versionId: track7.versionId, contentRevision: track7.contentRevision }] }],
        ['POST', '/mobile/v1/one/inbox/remove', { versionId: seeded[0]!.versionId, reasonKind: 'manual_send' }],
        ['GET', '/mobile/v1/one/playlists/follows'],
        ['POST', '/mobile/v1/one/playlists/follow', { playlistId: 'pl-1', playlistTitle: 'P', source: 'personal', items: [] }],
        ['GET', '/mobile/v1/one/conflicts'],
        ['GET', '/mobile/v1/one/queue/state'],
        ['POST', '/mobile/v1/one/queue/mutate', { action: 'set_cursor', positionMs: 1000 }],
        ['GET', '/mobile/v1/one/home'],
        ['GET', '/mobile/v1/one/search?q=Alpha'],
        ['GET', '/mobile/v1/one/daily35'],
        ['GET', '/mobile/v1/one/relay/state'],
        ['POST', '/mobile/v1/one/relay/control', { command: 'pause' }],
        ['GET', '/mobile/v1/one/tapes/sessions'],
        ['GET', '/mobile/v1/one/recording/drafts'],
        ['GET', `/mobile/v1/one/tracks/${encodeURIComponent(track7.canonicalTrackId)}/lyrics`],
        ['POST', '/mobile/v1/one/artwork/batch', { albumIds: ['alb:any'] }],
      ];
      for (const [m, p, body] of forbiddenCalls) {
        const res = await httpsCall(inst1.baseUrl, m, p, {
          token: oneToken,
          headers: m === 'POST' ? { 'Idempotency-Key': `forbid-${randomUUID()}` } : undefined,
          body,
        });
        assert.equal(res.status, 403, `Expected 403 for ${m} ${p}, got ${res.status}`);
        assert.equal(res.json().code, 'TRIAL_ALLOWLIST_FORBIDDEN', `Expected TRIAL_ALLOWLIST_FORBIDDEN for ${m} ${p}`);
      }
      assert.equal(heartMutations, 0);

      // Catalog delta stays strictly bounded to the 6 allowlisted tracks
      const deltaRes = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/one/catalog/delta?limit=100', { token: oneToken });
      assert.equal(deltaRes.status, 200);
      assert.equal(deltaRes.json().upserts.length, 6);
      assert.equal(deltaRes.json().totalInSnapshot, 6);

      // Non-allowlisted family member blocked!
      const member2Cap = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: member2Token });
      assert.equal(member2Cap.status, 403);
      assert.equal(member2Cap.json().code, 'TRIAL_ALLOWLIST_FORBIDDEN');

      // Desktop IPC accidental sends / follows / relay binding blocked!
      await assert.rejects(
        () => inst1.desktopService.sendTracks({ deviceId: oneDeviceId, trackIds: [track7.canonicalTrackId] }),
        /六首首测限定模式/,
      );
      await assert.rejects(
        () =>
          inst1.desktopService.followPlaylist({
            deviceId: oneDeviceId,
            playlistId: 'pl-1',
            trackIds: [track7.canonicalTrackId],
          }),
        /六首首测限定模式/,
      );
      await assert.rejects(
        () => inst1.desktopService.setRelayOutputBinding({ clear: true }),
        /六首首测限定模式/,
      );

      // 8. Legacy iPhone routes remain 100% healthy and unaffected!
      const iphoneServer = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/server');
      assert.equal(iphoneServer.status, 200);
      const iphoneCaps = await httpsCall(inst1.baseUrl, 'GET', '/mobile/v1/capabilities', { token: iphoneToken });
      assert.equal(iphoneCaps.status, 200);
      assert.equal(iphoneCaps.json().contractVersion, '0.1.0');
    } finally {
      await inst1.close();
    }

    // 9. SIMULATE FULL RESTART: brand-new server/store/controller against same dataDirectory!
    const inst2 = await startInstance();
    try {
      const capAfterRestart = await httpsCall(inst2.baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: oneToken });
      assert.equal(capAfterRestart.status, 200);
      assert.equal(capAfterRestart.json().trialAllowlist.active, true);
      assert.equal(capAfterRestart.json().trialAllowlist.policySha256, expectedPolicySha256);

      const inboxAfterRestart = await httpsCall(inst2.baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&detail=light', {
        token: oneToken,
      });
      assert.equal(inboxAfterRestart.status, 200);
      assert.equal(inboxAfterRestart.json().totalItems, 6);
      const item1 = inboxAfterRestart.json().items.find((it: any) => it.trackId === seeded[0]!.canonicalTrackId);
      assert.equal(item1.receipt.state, 'verified_playable');

      // 7th track STILL rejected after restart
      const forbidden7 = await httpsCall(
        inst2.baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(seeded[6]!.canonicalTrackId)}/meta`,
        { token: oneToken },
      );
      assert.equal(forbidden7.status, 403);
      assert.equal(forbidden7.json().code, 'TRIAL_ALLOWLIST_FORBIDDEN');

      // 10. Tamper allowlisted track #2's bytes on disk -> rejected with 409 (caught by file signature guard BEFORE streaming!)
      const track2 = seeded[1]!;
      const track2Path = path.join(musicRoot, track2.rel);
      const tamperedBytes = Buffer.from(track2.bytes);
      tamperedBytes[tamperedBytes.length - 1] ^= 0xff;
      writeFileSync(track2Path, tamperedBytes);
      const tamperedMeta = await httpsCall(
        inst2.baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(track2.canonicalTrackId)}/meta`,
        { token: oneToken },
      );
      assert.equal(tamperedMeta.status, 409);
      assert.equal(tamperedMeta.json().code, 'ORIGINAL_NOT_ELIGIBLE');
      const tamperedFile = await httpsCall(
        inst2.baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(track2.canonicalTrackId)}/file`,
        { token: oneToken },
      );
      assert.equal(tamperedFile.status, 409);
      assert.equal(tamperedFile.json().code, 'ORIGINAL_NOT_ELIGIBLE');
      // Restore track #2 bytes
      writeFileSync(track2Path, track2.bytes);

      // 10a. Also verify allowlist SHA-256 pin rejects digest mismatch even when file signature is valid!
      const badPinConfig = {
        ...allowlistConfig,
        entries: allowlistConfig.entries.map((e, idx) =>
          idx === 2 ? { ...e, expectedSha256: 'a'.repeat(64) } : e,
        ),
      };
      writeFileSync(allowlistPath, JSON.stringify(badPinConfig, null, 2), { mode: 0o600 });
      chmodSync(allowlistPath, 0o600);
      const badPinMeta = await httpsCall(
        inst2.baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(seeded[2]!.canonicalTrackId)}/meta`,
        { token: oneToken },
      );
      assert.equal(badPinMeta.status, 409);
      assert.equal(badPinMeta.json().code, 'CONTENT_REVISION_MISMATCH');
      assert.equal(badPinMeta.json().detail?.reason, 'trial_allowlist_sha256_mismatch');
      // Restore original valid 6-track allowlist
      writeFileSync(allowlistPath, JSON.stringify(allowlistConfig, null, 2), { mode: 0o600 });
      chmodSync(allowlistPath, 0o600);

      // 10b. Verify CLI read-only verifier outputs exact policySha256 and ZERO private IDs
      const cliOut = execFileSync(
        process.execPath,
        ['--import', 'tsx', path.resolve('scripts/verify-one-trial-allowlist.ts'), '--file', allowlistPath, '--dataset', datasetId],
        { encoding: 'utf8' },
      );
      const cliParsed = JSON.parse(cliOut);
      assert.equal(cliParsed.ok, true);
      assert.equal(cliParsed.entryCount, 6);
      assert.equal(cliParsed.policySha256, expectedPolicySha256);
      assert.equal(cliOut.includes(seeded[0]!.uuid), false);
      assert.equal(cliOut.includes(seeded[0]!.title), false);

      // 11. Tamper allowlist file -> immediate FAIL-CLOSED (503 TRIAL_ALLOWLIST_INVALID), while legacy iPhone stays 200!
      writeFileSync(allowlistPath, '{ invalid json', { mode: 0o600 });
      chmodSync(allowlistPath, 0o600);
      const failClosedCap = await httpsCall(inst2.baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: oneToken });
      assert.equal(failClosedCap.status, 503);
      assert.equal(failClosedCap.json().code, 'TRIAL_ALLOWLIST_INVALID');
      assert.equal(failClosedCap.json().detail.failClosed, true);

      const failClosedInbox = await httpsCall(inst2.baseUrl, 'GET', '/mobile/v1/one/inbox', { token: oneToken });
      assert.equal(failClosedInbox.status, 503);
      assert.equal(failClosedInbox.json().code, 'TRIAL_ALLOWLIST_INVALID');

      // Legacy iPhone STILL unaffected even when One allowlist fails closed!
      const iphoneCapsDuringFailClosed = await httpsCall(inst2.baseUrl, 'GET', '/mobile/v1/capabilities', {
        token: iphoneToken,
      });
      assert.equal(iphoneCapsDuringFailClosed.status, 200);

      // 11. Remove allowlist file -> returns cleanly to unrestricted mode
      unlinkSync(allowlistPath);
      const capUnrestricted = await httpsCall(inst2.baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: oneToken });
      assert.equal(capUnrestricted.status, 200);
      assert.equal(capUnrestricted.json().trialAllowlist.active, false);
      assert.equal(capUnrestricted.json().trialAllowlist.mode, 'unrestricted');
    } finally {
      await inst2.close();
    }
  });
});
