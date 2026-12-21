import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { MobilePairingClaim, MobileRefreshRequest, MousaHeartPlaylistEntry } from '@music-bridge/contracts';
import {
  captureLocalLibraryManagementRecord,
  createLocalLibraryManagementBatchEvents,
  localLibraryManagementDigest,
  localLibraryManagementLedgerRow,
  type LocalLibraryManagementBindingRecord,
  type LocalLibraryManagementOperationRecord,
} from '../../../packages/bridge-core/src/collection/local-library-workbench/owner-journal.js';
import { createMobileAuthCrypto } from '../../../packages/bridge-core/src/mobile/auth-crypto.js';
import { createMobileAuthService } from '../../../packages/bridge-core/src/mobile/auth-service.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import type { Mobile001Backend, MobileAuthPersistence } from '../../../packages/bridge-core/src/mobile/types.js';
import { computeRecordingIdentity } from '../../../packages/bridge-core/src/recommendations/recording-identity.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend, type MobileOnePort } from '../src/main/mobile-one-backend.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';
import { loadOrCreateMobileIdentity } from '../src/main/mobile-tls-identity.js';

import os from 'node:os';
const APPROVED_TMP_ROOT = process.env.TMPDIR || os.tmpdir();
const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');

const WAV_SUBFORMAT_PCM = Buffer.from([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);
const WAV_SUBFORMAT_IEEE_FLOAT = Buffer.from([
  0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);
const WAV_SUBFORMAT_UNKNOWN = Buffer.from([
  0x99, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

function makeTempDir(prefix: string): string {
  mkdirSync(APPROVED_TMP_ROOT, { recursive: true });
  const dir = path.join(APPROVED_TMP_ROOT, `${prefix}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function buildWavFixture(opts: {
  audioFormat?: number;
  subFormat?: Buffer;
  sampleRateHz?: number;
  containerBits?: number;
  validBits?: number;
  channels?: number;
  totalFrames?: number;
  leadingJunkBytes?: number;
  seed?: number;
}): Buffer {
  const audioFormat = opts.audioFormat ?? 1;
  const sampleRateHz = opts.sampleRateHz ?? 44100;
  const containerBits = opts.containerBits ?? 16;
  const channels = opts.channels ?? 2;
  const totalFrames = opts.totalFrames ?? 44100;
  const bytesPerSample = Math.max(1, Math.ceil(containerBits / 8));
  const blockAlign = audioFormat === 2 || audioFormat === 0x11 ? 256 : channels * bytesPerSample;
  const dataSize = audioFormat === 2 || audioFormat === 0x11 ? 512 : totalFrames * blockAlign;
  const data = Buffer.alloc(dataSize);
  const seed = opts.seed ?? 0x25;
  for (let i = 0; i < dataSize; i++) data[i] = (i * 17 + seed) & 0xff;

  let fmt: Buffer;
  if (audioFormat === 0xfffe) {
    fmt = Buffer.alloc(40);
    fmt.writeUInt16LE(0xfffe, 0);
    fmt.writeUInt16LE(channels, 2);
    fmt.writeUInt32LE(sampleRateHz, 4);
    fmt.writeUInt32LE(sampleRateHz * blockAlign, 8);
    fmt.writeUInt16LE(blockAlign, 12);
    fmt.writeUInt16LE(containerBits, 14);
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(opts.validBits ?? containerBits, 18);
    fmt.writeUInt32LE(channels === 2 ? 0x3 : 0x4, 20);
    (opts.subFormat ?? WAV_SUBFORMAT_PCM).copy(fmt, 24);
  } else {
    fmt = Buffer.alloc(16);
    fmt.writeUInt16LE(audioFormat, 0);
    fmt.writeUInt16LE(channels, 2);
    fmt.writeUInt32LE(sampleRateHz, 4);
    fmt.writeUInt32LE(sampleRateHz * blockAlign, 8);
    fmt.writeUInt16LE(blockAlign, 12);
    fmt.writeUInt16LE(containerBits, 14);
  }

  const chunks: Buffer[] = [Buffer.from('WAVE', 'ascii')];
  if (opts.leadingJunkBytes && opts.leadingJunkBytes > 0) {
    const junk = Buffer.alloc(opts.leadingJunkBytes, 0x4a);
    chunks.push(Buffer.from('id3 ', 'ascii'), u32le(junk.length), junk);
    if (junk.length & 1) chunks.push(Buffer.alloc(1));
  }
  chunks.push(Buffer.from('fmt ', 'ascii'), u32le(fmt.length), fmt);
  chunks.push(Buffer.from('data', 'ascii'), u32le(data.length), data);
  const body = Buffer.concat(chunks);
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), u32le(body.length), body]);
}

function httpsRequest(
  baseUrl: string,
  method: string,
  reqPath: string,
  opts: { token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const bodyBuf = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), 'utf8') : undefined;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (bodyBuf) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(bodyBuf.byteLength);
    }
    const req = https.request(
      url,
      { method, headers, rejectUnauthorized: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let json: any = null;
          if (String(res.headers['content-type'] ?? '').includes('json')) {
            try {
              json = JSON.parse(raw.toString('utf8'));
            } catch {
              json = null;
            }
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, json });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function startIsolatedOneServer(input: {
  rootDir: string;
  datasetId: string;
  port: MobileOnePort;
  displayName: string;
}) {
  const tlsKey = randomBytes(32);
  const identity = await loadOrCreateMobileIdentity({
    directory: path.join(input.rootDir, 'tls'),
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
  const family = new FamilyDirectory(input.rootDir);
  family.inventory([]);
  let sealed: { datasetId: string; revision: number; commitId: string; sealed: Uint8Array } | null = null;
  const persistence: MobileAuthPersistence = {
    async load(ds) {
      if (!sealed || sealed.datasetId !== ds) return { kind: 'missing', datasetId: ds, revision: 0 };
      return {
        kind: 'sealed',
        datasetId: sealed.datasetId,
        revision: sealed.revision,
        commitId: sealed.commitId,
        sealed: new Uint8Array(sealed.sealed),
      };
    },
    async save(req) {
      const cur = sealed?.revision ?? 0;
      if (req.expectedRevision !== cur) return { kind: 'conflict', datasetId: req.datasetId, currentRevision: cur };
      sealed = { datasetId: req.datasetId, revision: cur + 1, commitId: req.commitId, sealed: new Uint8Array(req.sealed) };
      return { kind: 'saved', datasetId: req.datasetId, revision: sealed.revision, commitId: req.commitId };
    },
  };
  const auth = createMobileAuthService({
    persistence,
    crypto: createMobileAuthCrypto(randomBytes(32)),
    serverId: identity.serverId,
    datasetId: input.datasetId,
    displayName: input.displayName,
    environment: 'development',
    onPairedDevices: (d) => family.inventory(d),
  });
  const store = new OneSyncStore(path.join(input.rootDir, 'one-sync.sqlite'));
  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port: input.port,
    enabled: () => true,
    assertCurrent: () => undefined,
  });

  const jsonReply = (status: number, payload: unknown) => ({
    status,
    headers: [['content-type', 'application/json; charset=utf-8']] as [string, string][],
    body: new Uint8Array(Buffer.from(JSON.stringify(payload), 'utf8')),
  });
  const legacyBackend: Mobile001Backend = {
    async dispatch(req) {
      if (req.operation === 'getServer') return jsonReply(200, await auth.serverInfo());
      if (req.operation === 'claimPairing') {
        return jsonReply(201, await auth.claim(req.request.body as MobilePairingClaim, req.request.idempotencyKey!));
      }
      if (req.operation === 'refreshToken') {
        return jsonReply(200, await auth.refresh(req.request.body as MobileRefreshRequest, req.request.idempotencyKey!));
      }
      if (req.operation === 'getCapabilities') {
        return jsonReply(200, { datasetId: input.datasetId, revision: 'rev-legacy-1', legacyPhoneContract: 'v1' });
      }
      return jsonReply(404, { code: 'NOT_FOUND', message: 'not found', retryable: false });
    },
  };

  const server = createMobileHttpsServer({
    tls: { key: identity.privateKeyPEM, cert: identity.certificatePEM },
    host: '127.0.0.1',
    port: 0,
    backend: legacyBackend,
    mousaOne: oneBackend,
  });
  const started = await server.start();
  const permit = await auth.issuePairing();
  const pair = await auth.claim(
    { pairingSecret: permit.pairingSecret, installationId: `inst:${randomUUID()}`, deviceName: 'ZX706-C26' },
    randomUUID(),
  );
  family.bind(pair.deviceId, 1, owner);

  return {
    baseUrl: started.baseUrl,
    token: pair.accessToken,
    close: async () => {
      try { await server.close(); } catch { /* ignore */ }
      try { await auth.close(); } catch { /* ignore */ }
      try { store.close(); } catch { /* ignore */ }
    },
  };
}

function initCatalogAndGovernanceDbs(dataDir: string): { db: DatabaseSync; gov: DatabaseSync } {
  const db = new DatabaseSync(path.join(dataDir, 'collection.v1.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE source_roots(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots(id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX local_scan_catalog_locator ON local_catalog_assets(root_id, relative);
    CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX local_catalog_tracks_asset ON local_catalog_tracks(asset_id);
    CREATE TABLE local_catalog_editions(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_edition_tracks(id TEXT PRIMARY KEY, edition_id TEXT NOT NULL, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations(id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX local_catalog_obs_track ON local_catalog_observations(track_id);
    CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_ledger(command_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, operation TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE local_scan_file_state(root_id TEXT NOT NULL, relative TEXT NOT NULL, job_id TEXT NOT NULL, batch_id TEXT NOT NULL, asset_id TEXT, track_id TEXT, data TEXT NOT NULL, PRIMARY KEY(root_id, relative));
    CREATE INDEX local_scan_file_state_asset ON local_scan_file_state(asset_id);
    CREATE TABLE local_artwork_selections(edition_id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);

  const gov = new DatabaseSync(path.join(dataDir, 'library-governance.v1.sqlite'));
  gov.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE track_governance_overlay(
      track_id TEXT PRIMARY KEY,
      role TEXT,
      title TEXT,
      artist TEXT,
      canonical_artist TEXT,
      album TEXT,
      year INTEGER,
      rule_source TEXT,
      updated_at INTEGER
    );
    CREATE TABLE governance_track_source_bindings(
      track_id TEXT PRIMARY KEY,
      asset_id TEXT,
      root_id TEXT,
      dir TEXT,
      relative TEXT,
      source_role TEXT,
      rule_source TEXT,
      updated_at INTEGER
    );
    CREATE TABLE duration_cache(
      asset_id TEXT PRIMARY KEY,
      duration_ms INTEGER,
      sample_rate INTEGER,
      bit_depth INTEGER,
      channels INTEGER,
      scanned_at INTEGER
    );
  `);
  return { db, gov };
}

function commitManagementBinding(
  db: DatabaseSync,
  input: {
    datasetId: string;
    libraryId: string;
    sourceRootId: string;
    rootRevision: string;
    name: string;
    active: boolean;
    previousBinding: LocalLibraryManagementBindingRecord | null;
  },
): LocalLibraryManagementBindingRecord {
  const commandId = randomUUID();
  const original = input.active
    ? { command: 'library.import.confirm' as const, request: { commandId, choiceId: randomUUID(), role: 'catalog' as const } }
    : { command: 'library.remove' as const, request: { commandId, libraryIds: [input.libraryId] } };
  const op = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'operation',
    datasetId: input.datasetId,
    key: commandId,
    revision: 1,
    original,
    originalSha256: localLibraryManagementDigest(original),
    receipt: {
      commandId,
      kind: input.active ? 'library.import.confirm' : 'library.remove',
      state: 'succeeded',
      libraryIds: [input.libraryId],
      message: null,
    },
  }) as LocalLibraryManagementOperationRecord;
  const binding = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'binding',
    datasetId: input.datasetId,
    key: input.libraryId,
    revision: (input.previousBinding?.revision ?? 0) + 1,
    libraryId: input.libraryId,
    sourceRootId: input.sourceRootId,
    rootRevision: input.rootRevision,
    role: 'catalog',
    name: input.name,
    active: input.active,
    watchEnabled: false,
    operationId: commandId,
  }) as LocalLibraryManagementBindingRecord;
  const events = createLocalLibraryManagementBatchEvents([
    { record: op, previous: null },
    { record: binding, previous: input.previousBinding },
  ]);
  const stmt = db.prepare(
    'INSERT INTO local_catalog_ledger(command_id, fingerprint, operation, request, result, created_at) VALUES(?,?,?,?,?,?)',
  );
  for (const ev of events) {
    const row = localLibraryManagementLedgerRow(ev) as any;
    stmt.run(row.command_id, row.fingerprint, row.operation, row.request, row.result, row.created_at);
  }
  return binding;
}

function makeHeartEntry(opts: {
  title: string;
  artist: string;
  album: string;
  durationMs?: number;
  trackUuid: string;
  trackId: string;
  updatedAt: number;
}): MousaHeartPlaylistEntry {
  const rec = computeRecordingIdentity({
    title: opts.title,
    artists: [opts.artist],
    album: opts.album,
    ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
  });
  return {
    recording: {
      recordingId: rec.recordingId,
      workKey: rec.workKey,
      title: opts.title,
      artists: [opts.artist],
      album: opts.album,
      durationMs: opts.durationMs ?? 1000,
      sources: [{ sourceKind: 'local', sourceEntityId: opts.trackUuid, trackId: opts.trackId, playable: true }],
    },
    sources: [{ sourceKind: 'local', sourceEntityId: opts.trackUuid, likedAt: opts.updatedAt }],
    firstObservedAt: opts.updatedAt,
    updatedAt: opts.updatedAt,
  } as unknown as MousaHeartPlaylistEntry;
}

test('MO706-C26 ① 精确复现 one-wav-dev-harness 7 红心选版：完整页与 detail=light 轻量页 5 份 WAV 全部一致为 PCM', async () => {
  const harnessTmp = makeTempDir('c26-wav-harness');
  const tsxBin = path.join(DESKTOP_DIR, 'node_modules', '.bin', 'tsx');
  const scriptPath = path.join(DESKTOP_DIR, 'scripts', 'one-wav-dev-harness.ts');
  const child = spawn(tsxBin, [scriptPath, '--port', '0', '--data-dir', harnessTmp], {
    cwd: DESKTOP_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });

  const rl = readline.createInterface({ input: child.stdout });
  const lines: string[] = [];
  const waiters: Array<(line: string) => void> = [];
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    const waiter = waiters.shift();
    if (waiter) waiter(trimmed);
    else lines.push(trimmed);
  });
  const nextJsonLine = async (): Promise<any> => {
    if (lines.length > 0) return JSON.parse(lines.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for one-wav-dev-harness output')), 15_000);
      waiters.push((line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      });
    });
  };

  try {
    const ready = await nextJsonLine();
    assert.equal(ready.event, 'ready');
    assert.equal(ready.mode, 'synthetic_wav_c24');

    child.stdin.write(`${JSON.stringify({ cmd: 'issuePreboundTokens' })}\n`);
    const issued = await nextJsonLine();
    assert.equal(issued.ok, true);
    const token: string = issued.oneA.accessToken;
    const baseUrl: string = ready.baseUrl;
    const fx = ready.fixtures;

    // Fetch home hearts so we have authoritative expectedHeartRevision for the two multi-edition groups
    const initialInbox = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
    assert.equal(initialInbox.status, 200);
    const heartRevByRec = new Map<string, string>(
      initialInbox.json.items.map((it: any) => [it.recordingId, it.heartRevision]),
    );

    // Select wavExtensible9624 and wavMultiB9624 for the two multi-edition heart groups
    const edQuery = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/tracks/editions', {
      token,
      body: { recordingIds: [fx.wavExtensible9624.recordingId, fx.wavMultiB9624.recordingId, fx.wavLargeMeta4416.recordingId] },
    });
    assert.equal(edQuery.status, 200);
    const edByTrack = new Map<string, any>(edQuery.json.items.map((e: any) => [e.trackId, e]));
    const pickExt = edByTrack.get(fx.wavExtensible9624.trackId);
    const pickMulti = edByTrack.get(fx.wavMultiB9624.trackId);
    const largeEd = edByTrack.get(fx.wavLargeMeta4416.trackId);
    assert.ok(pickExt && pickMulti && largeEd);
    assert.equal(largeEd.audio.codec, 'PCM');
    assert.equal(largeEd.audio.totalFrames, 66150);

    const pref1 = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/hearts/edition-preference', {
      token,
      headers: { 'idempotency-key': `c26-pref-ext-${randomUUID()}` },
      body: {
        recordingId: fx.wavExtensible9624.recordingId,
        trackId: pickExt.trackId,
        versionId: pickExt.versionId,
        contentRevision: pickExt.contentRevision,
        expectedHeartRevision: heartRevByRec.get(fx.wavExtensible9624.recordingId),
      },
    });
    assert.equal(pref1.status, 200);

    const pref2 = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/hearts/edition-preference', {
      token,
      headers: { 'idempotency-key': `c26-pref-multi-${randomUUID()}` },
      body: {
        recordingId: fx.wavMultiB9624.recordingId,
        trackId: pickMulti.trackId,
        versionId: pickMulti.versionId,
        contentRevision: pickMulti.contentRevision,
        expectedHeartRevision: heartRevByRec.get(fx.wavMultiB9624.recordingId),
      },
    });
    assert.equal(pref2.status, 200);

    // Fetch BOTH full inbox and lightweight (&detail=light) inbox exactly as Codex reproduced!
    const fullRes = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1', { token });
    const lightRes = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
    assert.equal(fullRes.status, 200);
    assert.equal(lightRes.status, 200);

    const fullItems: any[] = fullRes.json.items;
    const lightItems: any[] = lightRes.json.items;
    assert.equal(fullItems.length, 7);
    assert.equal(lightItems.length, 7);

    const fullResolved = fullItems.filter((i) => i.resolutionState === 'resolved_original');
    const lightResolved = lightItems.filter((i) => i.resolutionState === 'resolved_original');
    assert.equal(fullResolved.length, 5);
    assert.equal(lightResolved.length, 5);

    const lightByItemId = new Map(lightItems.map((i) => [i.itemId, i]));
    for (const fullItem of fullResolved) {
      const lightItem = lightByItemId.get(fullItem.itemId);
      assert.ok(lightItem, `light page missing item ${fullItem.itemId}`);
      assert.equal(lightItem.resolutionState, 'resolved_original');
      assert.equal(fullItem.edition.audio.codec, 'PCM');
      assert.equal(lightItem.edition.audio.codec, 'PCM', `light page codec mismatch for ${fullItem.edition.title}`);
      assert.equal(lightItem.edition.audio.sampleRateHz, fullItem.edition.audio.sampleRateHz);
      assert.equal(lightItem.edition.audio.bitsPerSample, fullItem.edition.audio.bitsPerSample);
      assert.equal(lightItem.edition.audio.channels, fullItem.edition.audio.channels);
      assert.equal(lightItem.edition.audio.lossless, true);
      assert.equal(lightItem.edition.original.eligible, true);
      assert.equal(lightItem.edition.original.contentType, 'audio/wav');
      assert.equal(lightItem.edition.original.processingMode, 'direct_original');
      // Light page MUST stay lightweight (zero full-file SHA-256 & zero loudness lookup!)
      assert.equal(lightItem.edition.original.sha256, null);
      assert.equal(lightItem.edition.original.byteSize, null);
      assert.equal(lightItem.edition.loudness.status, 'unmeasured');
      // Full page MUST still carry verified SHA-256 & byteSize
      assert.equal(typeof fullItem.edition.original.sha256, 'string');
      assert.ok(fullItem.edition.original.byteSize > 0);
    }

    // Explicitly verify wavLargeMeta4416 on BOTH full & light inbox, catalog/delta, search, and originals/meta
    const fullLarge = fullItems.find((i) => i.trackId === fx.wavLargeMeta4416.trackId);
    const lightLarge = lightItems.find((i) => i.trackId === fx.wavLargeMeta4416.trackId);
    assert.ok(fullLarge && lightLarge);
    assert.equal(fullLarge.edition.audio.codec, 'PCM');
    assert.equal(lightLarge.edition.audio.codec, 'PCM');
    assert.equal(fullLarge.edition.audio.totalFrames, 66150);
    assert.equal(lightLarge.edition.audio.totalFrames, 66150);
    assert.equal(fullLarge.edition.original.sha256, fx.wavLargeMeta4416.sha256);

    const delta = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/catalog/delta?limit=50', { token });
    assert.equal(delta.status, 200);
    const deltaLarge = delta.json.upserts.find((e: any) => e.trackId === fx.wavLargeMeta4416.trackId);
    assert.ok(deltaLarge);
    assert.equal(deltaLarge.audio.codec, 'PCM');
    assert.equal(deltaLarge.audio.totalFrames, 66150);

    const search = await httpsRequest(
      baseUrl,
      'GET',
      `/mobile/v1/one/search?q=${encodeURIComponent('晚风回响')}&scope=local&types=tracks`,
      { token },
    );
    assert.equal(search.status, 200);
    assert.equal(search.json.tracks.items[0].trackId, fx.wavLargeMeta4416.trackId);
    assert.equal(search.json.tracks.items[0].originalEligible, true);

    const albumId = search.json.tracks.items[0].albumId;
    assert.ok(albumId);
    const albumRes = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/albums/${encodeURIComponent(albumId)}`, { token });
    assert.equal(albumRes.status, 200);
    const albumLarge = albumRes.json.tracks.find((t: any) => t.trackId === fx.wavLargeMeta4416.trackId);
    assert.ok(albumLarge);
    assert.equal(albumLarge.audio.codec, 'PCM');
    assert.equal(albumLarge.audio.totalFrames, 66150);

    const metaRes = await httpsRequest(
      baseUrl,
      'GET',
      `/mobile/v1/one/originals/${encodeURIComponent(fx.wavLargeMeta4416.trackId)}/meta`,
      { token },
    );
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.json.audio.codec, 'PCM');
    assert.equal(metaRes.json.audio.totalFrames, 66150);

    child.stdin.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`);
    const shut = await nextJsonLine();
    assert.equal(shut.ok, true);
  } finally {
    rl.close();
    if (!child.killed) child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    rmSync(harnessTmp, { recursive: true, force: true });
  }
});

test('MO706-C26 ② 非 PCM WAV 防误认矩阵（Float/ADPCM/压缩/未知/损坏）+ 缺失 409 source_unavailable 保留 + 停用库与旧手机契约', async () => {
  const workDir = makeTempDir('c26-matrix');
  const dataDir = path.join(workDir, 'data');
  const activeLib = path.join(workDir, 'active-lib');
  const disabledLib = path.join(workDir, 'disabled-lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(activeLib, { recursive: true });
  mkdirSync(disabledLib, { recursive: true });

  const datasetId = randomUUID();
  const rootActiveId = randomUUID();
  const srcActiveId = randomUUID();
  const rootDisabledId = randomUUID();
  const srcDisabledId = randomUUID();
  const { db, gov } = initCatalogAndGovernanceDbs(dataDir);

  try {
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(
      srcActiveId,
      JSON.stringify({ id: srcActiveId, path: activeLib, authorized: true }),
    );
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootActiveId,
      srcActiveId,
      JSON.stringify({ id: rootActiveId, sourceRootId: srcActiveId, role: 'library', revision: '1' }),
    );
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(
      srcDisabledId,
      JSON.stringify({ id: srcDisabledId, path: disabledLib, authorized: true }),
    );
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootDisabledId,
      srcDisabledId,
      JSON.stringify({ id: rootDisabledId, sourceRootId: srcDisabledId, role: 'library', revision: '1' }),
    );

    const activeBind = commitManagementBinding(db, {
      datasetId,
      libraryId: rootActiveId,
      sourceRootId: srcActiveId,
      rootRevision: '1',
      name: '活跃库',
      active: true,
      previousBinding: null,
    });
    assert.equal(activeBind.active, true);
    const disabledInitial = commitManagementBinding(db, {
      datasetId,
      libraryId: rootDisabledId,
      sourceRootId: srcDisabledId,
      rootRevision: '1',
      name: '停用库',
      active: true,
      previousBinding: null,
    });
    commitManagementBinding(db, {
      datasetId,
      libraryId: rootDisabledId,
      sourceRootId: srcDisabledId,
      rootRevision: '1',
      name: '停用库',
      active: false,
      previousBinding: disabledInitial,
    });

    const hearts: MousaHeartPlaylistEntry[] = [];
    let ts = 1_766_300_000_000;

    const addWavTrack = (opts: {
      rel: string;
      title: string;
      artist?: string;
      album?: string;
      bytes: Buffer | null;
      scanTech?: Record<string, unknown> | null;
      durationMs?: number;
      rootId?: string;
      sourceRootId?: string;
      libDir?: string;
      addHeart?: boolean;
    }): { trackUuid: string; trackId: string; recordingId: string; absPath: string } => {
      const rootId = opts.rootId ?? rootActiveId;
      const sourceRootId = opts.sourceRootId ?? srcActiveId;
      const libDir = opts.libDir ?? activeLib;
      const absPath = path.join(libDir, opts.rel);
      if (opts.bytes !== null) {
        mkdirSync(path.dirname(absPath), { recursive: true });
        writeFileSync(absPath, opts.bytes);
      }
      const assetId = randomUUID();
      const trackUuid = randomUUID();
      const title = opts.title;
      const artist = opts.artist ?? '矩阵艺人';
      const album = opts.album ?? '矩阵专辑';
      const durationMs = opts.durationMs ?? 1000;
      db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
        assetId,
        rootId,
        sourceRootId,
        opts.rel,
        JSON.stringify({ id: assetId, libraryRootId: rootId, sourceRootId, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
      );
      db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
        trackUuid,
        assetId,
        JSON.stringify({
          id: trackUuid,
          assetId,
          selectionRevision: '1',
          segment: null,
        }),
      );
      db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
        randomUUID(),
        trackUuid,
        JSON.stringify({
          fields: { title, artist, album, track: '1' },
        }),
      );
      if (opts.scanTech) {
        db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
          rootId,
          opts.rel,
          'job1',
          'batch1',
          assetId,
          trackUuid,
          JSON.stringify({ readFacts: { technical: opts.scanTech } }),
        );
      } else {
        gov.prepare('INSERT INTO duration_cache VALUES(?,?,?,?,?,?)').run(
          assetId,
          durationMs,
          44100,
          16,
          2,
          Date.now(),
        );
      }
      const identityDigest = createHash('sha256').update(`${rootId}:${opts.rel}`).digest('hex');
      const trackId = `mt:${datasetId}:${trackUuid}:${identityDigest}`;
      const heart = makeHeartEntry({ title, artist, album, durationMs, trackUuid, trackId, updatedAt: (ts += 1000) });
      if (opts.addHeart !== false) hearts.push(heart);
      return { trackUuid, trackId, recordingId: heart.recording.recordingId, absPath };
    };

    const tPcm = addWavTrack({
      rel: 'matrix/01-pcm.wav',
      title: '纯线性PCM',
      bytes: buildWavFixture({ audioFormat: 1, sampleRateHz: 44100, containerBits: 16, totalFrames: 44100, leadingJunkBytes: 20_480 }),
    });
    const tExtPcm = addWavTrack({
      rel: 'matrix/02-ext-pcm.wav',
      title: '扩展PCM96',
      bytes: buildWavFixture({ audioFormat: 0xfffe, subFormat: WAV_SUBFORMAT_PCM, sampleRateHz: 96000, containerBits: 32, validBits: 24, totalFrames: 48000 }),
      durationMs: 500,
    });
    const tFloat = addWavTrack({
      rel: 'matrix/03-float.wav',
      title: '未扫浮点32',
      bytes: buildWavFixture({ audioFormat: 3, sampleRateHz: 48000, containerBits: 32, totalFrames: 24000 }),
      durationMs: 500,
    });
    const tExtFloat = addWavTrack({
      rel: 'matrix/04-ext-float.wav',
      title: '扩展浮点32',
      bytes: buildWavFixture({ audioFormat: 0xfffe, subFormat: WAV_SUBFORMAT_IEEE_FLOAT, sampleRateHz: 48000, containerBits: 32, totalFrames: 24000 }),
      durationMs: 500,
    });
    const tScannedFloat = addWavTrack({
      rel: 'matrix/05-scanned-float.wav',
      title: '已扫浮点32',
      bytes: buildWavFixture({ audioFormat: 3, sampleRateHz: 48000, containerBits: 32, totalFrames: 24000 }),
      scanTech: { container: 'WAVE', codec: 'IEEE_FLOAT', lossless: true, sampleRateHz: 48000, channels: 2, bitsPerSample: 32, durationSeconds: 0.5 },
      durationMs: 500,
    });
    const tMsAdpcm = addWavTrack({
      rel: 'matrix/06-ms-adpcm.wav',
      title: '未扫MS_ADPCM',
      bytes: buildWavFixture({ audioFormat: 2, sampleRateHz: 44100, containerBits: 4 }),
    });
    const tImaAdpcm = addWavTrack({
      rel: 'matrix/07-ima-adpcm.wav',
      title: '未扫IMA_ADPCM',
      bytes: buildWavFixture({ audioFormat: 0x11, sampleRateHz: 44100, containerBits: 4 }),
    });
    const tAlaw = addWavTrack({
      rel: 'matrix/08-alaw.wav',
      title: '未扫ALAW',
      bytes: buildWavFixture({ audioFormat: 6, sampleRateHz: 8000, containerBits: 8, totalFrames: 8000 }),
    });
    const tUlaw = addWavTrack({
      rel: 'matrix/09-ulaw.wav',
      title: '未扫ULAW',
      bytes: buildWavFixture({ audioFormat: 7, sampleRateHz: 8000, containerBits: 8, totalFrames: 8000 }),
    });
    const tMp3Wav = addWavTrack({
      rel: 'matrix/10-mp3-in-wav.wav',
      title: '未扫MP3套壳WAV',
      bytes: buildWavFixture({ audioFormat: 0x55, sampleRateHz: 44100, containerBits: 16, totalFrames: 4000 }),
    });
    const tUnknownTag = addWavTrack({
      rel: 'matrix/11-unknown-tag.wav',
      title: '未知TagWAV',
      bytes: buildWavFixture({ audioFormat: 0x9999, sampleRateHz: 44100, containerBits: 16, totalFrames: 4000 }),
    });
    const tUnknownExt = addWavTrack({
      rel: 'matrix/12-unknown-ext.wav',
      title: '未知扩展GUID',
      bytes: buildWavFixture({ audioFormat: 0xfffe, subFormat: WAV_SUBFORMAT_UNKNOWN, sampleRateHz: 44100, containerBits: 16, totalFrames: 4000 }),
    });
    const tCorrupt = addWavTrack({
      rel: 'matrix/13-corrupt.wav',
      title: '损坏非RIFF',
      bytes: Buffer.from('THIS_IS_NOT_A_VALID_RIFF_WAVE_FILE_PAYLOAD_0123456789', 'ascii'),
    });
    const tMissing = addWavTrack({
      rel: 'matrix/14-missing.wav',
      title: '缺失原件WAV',
      bytes: null, // Intentionally missing on disk!
    });
    const tDisabled = addWavTrack({
      rel: 'disabled/01-off.wav',
      title: '已停用库PCM',
      bytes: buildWavFixture({ audioFormat: 1, sampleRateHz: 44100, containerBits: 16, totalFrames: 44100 }),
      rootId: rootDisabledId,
      sourceRootId: srcDisabledId,
      libDir: disabledLib,
    });

    const port = createDesktopMobileOnePort({
      getDataDirectory: () => dataDir,
      listHearts: async ({ offset, limit }) => ({
        accountDomain: 'local',
        offset,
        limit,
        items: hearts.slice(offset, offset + limit),
        total: hearts.length,
        hasMore: offset + limit < hearts.length,
        sourceCounts: { local: hearts.length, netease: 0, mobile: 0, roon: 0 },
      }),
      toggleHeart: async () => {
        throw new Error('not used');
      },
      getTrackLoudness: async () => ({ found: false }),
    });

    const srv = await startIsolatedOneServer({
      rootDir: workDir,
      datasetId,
      port,
      displayName: 'Mousa C26 Matrix',
    });
    try {
      const { baseUrl, token } = srv;
      const fullRes = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=50&includeCompleted=1', { token });
      const lightRes = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=50&includeCompleted=1&detail=light', { token });
      assert.equal(fullRes.status, 200, `fullRes=${JSON.stringify(fullRes.json)}`);
      assert.equal(lightRes.status, 200, `lightRes=${JSON.stringify(lightRes.json)}`);

      const fullByRec = new Map<string, any>(fullRes.json.items.map((i: any) => [i.recordingId, i]));
      const lightByRec = new Map<string, any>(lightRes.json.items.map((i: any) => [i.recordingId, i]));

      // 1 & 2. Linear PCM & EXTENSIBLE PCM -> resolved_original + codec === 'PCM' on BOTH full & light
      for (const [recId, expBits, expFrames] of [
        [tPcm.recordingId, 16, 44100],
        [tExtPcm.recordingId, 24, 48000],
      ] as const) {
        const f = fullByRec.get(recId);
        const l = lightByRec.get(recId);
        assert.equal(f.resolutionState, 'resolved_original');
        assert.equal(l.resolutionState, 'resolved_original');
        assert.equal(f.edition.audio.codec, 'PCM');
        assert.equal(l.edition.audio.codec, 'PCM');
        assert.equal(l.edition.audio.bitsPerSample, expBits);
        assert.equal(l.edition.audio.totalFrames, expFrames);
        assert.equal(l.edition.original.sha256, null);
      }

      // 3, 4, 5. IEEE Float WAVs -> NEVER coerced to 'PCM' on either light or full!
      for (const [recId, expCodec] of [
        [tFloat.recordingId, 'PCM_FLOAT'],
        [tExtFloat.recordingId, 'PCM_FLOAT'],
        [tScannedFloat.recordingId, 'IEEE_FLOAT'],
      ] as const) {
        const f = fullByRec.get(recId);
        const l = lightByRec.get(recId);
        assert.equal(f.resolutionState, 'resolved_original');
        assert.equal(l.resolutionState, 'resolved_original');
        assert.equal(f.edition.audio.codec, expCodec);
        assert.equal(l.edition.audio.codec, expCodec);
        assert.notEqual(l.edition.audio.codec, 'PCM');
      }

      // 6–13. ADPCM, compressed (ALAW/ULAW/MP3), unknown tags/GUIDs, corrupt non-RIFF -> unsupported_format & NEVER 'PCM'!
      const badCases: Array<[string, string, string]> = [
        [tMsAdpcm.recordingId, tMsAdpcm.trackUuid, 'ADPCM'],
        [tImaAdpcm.recordingId, tImaAdpcm.trackUuid, 'ADPCM'],
        [tAlaw.recordingId, tAlaw.trackUuid, 'ALAW'],
        [tUlaw.recordingId, tUlaw.trackUuid, 'ULAW'],
        [tMp3Wav.recordingId, tMp3Wav.trackUuid, 'MP3'],
        [tUnknownTag.recordingId, tUnknownTag.trackUuid, 'UNKNOWN_WAV'],
        [tUnknownExt.recordingId, tUnknownExt.trackUuid, 'WAVE_EXTENSIBLE_UNKNOWN'],
        [tCorrupt.recordingId, tCorrupt.trackUuid, 'UNKNOWN_WAV'],
      ];
      const deltaRes = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/catalog/delta?limit=100', { token });
      assert.equal(deltaRes.status, 200);
      const deltaByUuid = new Map<string, any>(deltaRes.json.upserts.map((e: any) => [e.localTrackUuid, e]));

      for (const [recId, trackUuid, expCodec] of badCases) {
        const f = fullByRec.get(recId);
        const l = lightByRec.get(recId);
        assert.equal(f.resolutionState, 'unsupported_format', `full should reject ${expCodec}`);
        assert.equal(l.resolutionState, 'unsupported_format', `light should reject ${expCodec}`);
        assert.equal(f.edition, null);
        assert.equal(l.edition, null);
        const de = deltaByUuid.get(trackUuid);
        assert.ok(de, `delta missing ${expCodec}`);
        assert.equal(de.audio.codec, expCodec);
        assert.notEqual(de.audio.codec, 'PCM');
        assert.equal(de.audio.lossless, false);
        assert.equal(de.originalEligible, false);
        const meta = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(de.trackId)}/meta`, { token });
        assert.equal(meta.status, 409);
        assert.equal(meta.json.code, 'ORIGINAL_NOT_ELIGIBLE');
        assert.equal(meta.json.detail.reason, 'unsupported_format');
      }

      // 14. Missing WAV file -> MUST preserve `source_unavailable` on BOTH light & full AND 409 `source_unavailable` on originals!
      const fMiss = fullByRec.get(tMissing.recordingId);
      const lMiss = lightByRec.get(tMissing.recordingId);
      assert.equal(fMiss.resolutionState, 'source_unavailable');
      assert.equal(lMiss.resolutionState, 'source_unavailable');
      assert.equal(fMiss.edition, null);
      assert.equal(lMiss.edition, null);
      const deltaMiss = deltaByUuid.get(tMissing.trackUuid);
      assert.ok(deltaMiss);
      assert.notEqual(deltaMiss.audio.codec, 'PCM');
      const missMeta = await httpsRequest(
        baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(deltaMiss.trackId)}/meta`,
        { token },
      );
      assert.equal(missMeta.status, 409);
      assert.equal(missMeta.json.code, 'ORIGINAL_NOT_ELIGIBLE');
      assert.equal(missMeta.json.detail.reason, 'source_unavailable');
      const missFile = await httpsRequest(
        baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(deltaMiss.trackId)}/file`,
        { token },
      );
      assert.equal(missFile.status, 409);
      assert.equal(missFile.json.detail.reason, 'source_unavailable');

      // Restore the missing PCM WAV file without changing fileRevision -> cache MUST NOT poison recovery!
      mkdirSync(path.dirname(tMissing.absPath), { recursive: true });
      writeFileSync(
        tMissing.absPath,
        buildWavFixture({ audioFormat: 1, sampleRateHz: 44100, containerBits: 16, totalFrames: 44100 }),
      );
      const recoveredLight = await httpsRequest(
        baseUrl,
        'GET',
        '/mobile/v1/one/inbox?limit=50&includeCompleted=1&detail=light',
        { token },
      );
      assert.equal(recoveredLight.status, 200);
      const recMissItem = recoveredLight.json.items.find((i: any) => i.recordingId === tMissing.recordingId);
      assert.equal(recMissItem.resolutionState, 'resolved_original');
      assert.equal(recMissItem.edition.audio.codec, 'PCM');
      assert.equal(recMissItem.edition.audio.totalFrames, 44100);
      const recMissMeta = await httpsRequest(
        baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(deltaMiss.trackId)}/meta`,
        { token },
      );
      assert.equal(recMissMeta.status, 200);
      assert.equal(recMissMeta.json.audio.codec, 'PCM');

      // 15. Disabled library root (C25) MUST remain invisible everywhere!
      assert.equal(deltaByUuid.has(tDisabled.trackUuid), false);
      const disabledInbox = lightByRec.get(tDisabled.recordingId);
      assert.equal(disabledInbox.resolutionState, 'source_unavailable');
      assert.equal(disabledInbox.edition, null);
      const disMeta = await httpsRequest(
        baseUrl,
        'GET',
        `/mobile/v1/one/originals/${encodeURIComponent(tDisabled.trackId)}/meta`,
        { token },
      );
      assert.equal(disMeta.status, 404);

      // 16. Legacy iPhone routes MUST continue working unaffected!
      const legacyServer = await httpsRequest(baseUrl, 'GET', '/mobile/v1/server', { token });
      assert.equal(legacyServer.status, 200);
      assert.equal(legacyServer.json.displayName, 'Mousa C26 Matrix');
      assert.equal(typeof legacyServer.json.serverId, 'string');
    } finally {
      await srv.close();
    }
  } finally {
    db.close();
    gov.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('MO706-C26 ③ 超过 32 首未扫描 WAV 的大库轻量分页：零响度查询、骨架缓存复用、超预算仍正确区分 PCM/Float/ADPCM/缺失', async () => {
  const workDir = makeTempDir('c26-large-light');
  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(libDir, { recursive: true });

  const datasetId = randomUUID();
  const rootId = randomUUID();
  const srcId = randomUUID();
  const { db, gov } = initCatalogAndGovernanceDbs(dataDir);

  try {
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(
      srcId,
      JSON.stringify({ id: srcId, path: libDir, authorized: true }),
    );
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootId,
      srcId,
      JSON.stringify({ id: rootId, sourceRootId: srcId, role: 'library', revision: '1' }),
    );

    const pcmBytes = buildWavFixture({ audioFormat: 1, sampleRateHz: 44100, containerBits: 16, totalFrames: 44100, leadingJunkBytes: 12_288 });
    const floatBytes = buildWavFixture({ audioFormat: 3, sampleRateHz: 48000, containerBits: 32, totalFrames: 24000 });
    const adpcmBytes = buildWavFixture({ audioFormat: 2, sampleRateHz: 44100, containerBits: 4 });

    const hearts: MousaHeartPlaylistEntry[] = [];
    const expectedPcmRecs = new Set<string>();
    const expectedFloatRecs = new Set<string>();
    const expectedAdpcmRecs = new Set<string>();
    const expectedMissingRecs = new Set<string>();
    const missingTrackIds: string[] = [];

    let ts = 1_766_400_000_000;
    const seedRow = (opts: {
      idx: number;
      kind: 'unscanned_pcm' | 'scanned_pcm' | 'unscanned_float' | 'unscanned_adpcm' | 'unscanned_missing';
    }) => {
      const rel = `bulk/track-${String(opts.idx).padStart(3, '0')}.wav`;
      const abs = path.join(libDir, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      if (opts.kind === 'unscanned_pcm' || opts.kind === 'scanned_pcm') writeFileSync(abs, pcmBytes);
      else if (opts.kind === 'unscanned_float') writeFileSync(abs, floatBytes);
      else if (opts.kind === 'unscanned_adpcm') writeFileSync(abs, adpcmBytes);

      const assetId = randomUUID();
      const trackUuid = randomUUID();
      const title = `分页测试曲_${opts.kind}_${opts.idx}`;
      const artist = '大库艺人';
      const album = '大库合辑';
      db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
        assetId,
        rootId,
        srcId,
        rel,
        JSON.stringify({ id: assetId, libraryRootId: rootId, sourceRootId: srcId, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
      );
      db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
        trackUuid,
        assetId,
        JSON.stringify({ id: trackUuid, assetId, selectionRevision: '1', segment: null }),
      );
      db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
        randomUUID(),
        trackUuid,
        JSON.stringify({ fields: { title, artist, album, track: String(opts.idx) } }),
      );
      if (opts.kind === 'scanned_pcm') {
        db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
          rootId,
          rel,
          'job1',
          'batch1',
          assetId,
          trackUuid,
          JSON.stringify({
            readFacts: {
              technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 },
            },
          }),
        );
      } else {
        gov.prepare('INSERT INTO duration_cache VALUES(?,?,?,?,?,?)').run(assetId, 1000, 44100, 16, 2, Date.now());
      }
      const identityDigest = createHash('sha256').update(`${rootId}:${rel}`).digest('hex');
      const trackId = `mt:${datasetId}:${trackUuid}:${identityDigest}`;
      const heart = makeHeartEntry({ title, artist, album, durationMs: 1000, trackUuid, trackId, updatedAt: (ts += 1000) });
      hearts.push(heart);
      if (opts.kind === 'unscanned_pcm' || opts.kind === 'scanned_pcm') expectedPcmRecs.add(heart.recording.recordingId);
      else if (opts.kind === 'unscanned_float') expectedFloatRecs.add(heart.recording.recordingId);
      else if (opts.kind === 'unscanned_adpcm') expectedAdpcmRecs.add(heart.recording.recordingId);
      else {
        expectedMissingRecs.add(heart.recording.recordingId);
        missingTrackIds.push(trackId);
      }
    };

    // 50 un-scanned PCM (exceeds MAX_DELTA_HEADER_PEEKS=32!) + 40 scanned PCM + 2 float + 2 adpcm + 2 missing = 96 hearts
    let idx = 1;
    for (let i = 0; i < 50; i++) seedRow({ idx: idx++, kind: 'unscanned_pcm' });
    for (let i = 0; i < 40; i++) seedRow({ idx: idx++, kind: 'scanned_pcm' });
    for (let i = 0; i < 2; i++) seedRow({ idx: idx++, kind: 'unscanned_float' });
    for (let i = 0; i < 2; i++) seedRow({ idx: idx++, kind: 'unscanned_adpcm' });
    for (let i = 0; i < 2; i++) seedRow({ idx: idx++, kind: 'unscanned_missing' });

    let loudnessCalls = 0;
    let findByRecCalls = 0;

    const basePort = createDesktopMobileOnePort({
      getDataDirectory: () => dataDir,
      listHearts: async ({ offset, limit }) => ({
        accountDomain: 'local',
        offset,
        limit,
        items: hearts.slice(offset, offset + limit),
        total: hearts.length,
        hasMore: offset + limit < hearts.length,
        sourceCounts: { local: hearts.length, netease: 0, mobile: 0, roon: 0 },
      }),
      toggleHeart: async () => {
        throw new Error('not used');
      },
      getTrackLoudness: async () => {
        loudnessCalls += 1;
        return { found: false };
      },
    });

    const spyPort: MobileOnePort = {
      ...basePort,
      findTracksByRecordingIds: async (...args) => {
        findByRecCalls += 1;
        return basePort.findTracksByRecordingIds(...args);
      },
      getLoudness: async (...args) => {
        loudnessCalls += 1;
        return basePort.getLoudness(...args);
      },
    };

    const srv = await startIsolatedOneServer({
      rootDir: workDir,
      datasetId,
      port: spyPort,
      displayName: 'Mousa C26 Bulk',
    });
    try {
      const { baseUrl, token } = srv;
      const paginateLight = async (): Promise<{ items: any[]; pages: number; elapsedMs: number }> => {
        const started = performance.now();
        let cursor: string | null = null;
        let pages = 0;
        const collected: any[] = [];
        do {
          const qs = cursor
            ? `/mobile/v1/one/inbox?limit=25&includeCompleted=1&detail=light&cursor=${encodeURIComponent(cursor)}`
            : '/mobile/v1/one/inbox?limit=25&includeCompleted=1&detail=light';
          const res = await httpsRequest(baseUrl, 'GET', qs, { token });
          assert.equal(res.status, 200, `res=${JSON.stringify(res.json)}`);
          collected.push(...res.json.items);
          cursor = res.json.nextCursor ?? null;
          pages += 1;
        } while (cursor);
        return { items: collected, pages, elapsedMs: Math.round(performance.now() - started) };
      };

      const pass1 = await paginateLight();
      assert.equal(pass1.pages, 4);
      assert.equal(pass1.items.length, 96);
      // Zero loudness lookups on detail=light AND skeleton snapshot reused across pages 2–4!
      assert.equal(loudnessCalls, 0);
      assert.equal(findByRecCalls, 1);

      let seenPcm = 0;
      let seenFloat = 0;
      let seenAdpcm = 0;
      let seenMissing = 0;
      for (const item of pass1.items) {
        if (expectedPcmRecs.has(item.recordingId)) {
          assert.equal(item.resolutionState, 'resolved_original');
          assert.equal(item.edition.audio.codec, 'PCM');
          assert.equal(item.edition.original.sha256, null);
          assert.equal(item.edition.original.byteSize, null);
          seenPcm += 1;
        } else if (expectedFloatRecs.has(item.recordingId)) {
          assert.equal(item.resolutionState, 'resolved_original');
          assert.equal(item.edition.audio.codec, 'PCM_FLOAT');
          seenFloat += 1;
        } else if (expectedAdpcmRecs.has(item.recordingId)) {
          assert.equal(item.resolutionState, 'unsupported_format');
          assert.equal(item.edition, null);
          seenAdpcm += 1;
        } else if (expectedMissingRecs.has(item.recordingId)) {
          assert.equal(item.resolutionState, 'source_unavailable');
          assert.equal(item.edition, null);
          seenMissing += 1;
        }
      }
      assert.equal(seenPcm, 90);
      assert.equal(seenFloat, 2);
      assert.equal(seenAdpcm, 2);
      assert.equal(seenMissing, 2);

      // Missing files beyond headerPeekBudget STILL return 409 ORIGINAL_NOT_ELIGIBLE (source_unavailable)
      for (const tid of missingTrackIds) {
        const meta = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(tid)}/meta`, { token });
        assert.equal(meta.status, 409);
        assert.equal(meta.json.detail.reason, 'source_unavailable');
      }

      // Second pass reuses both skeletonSnapshotCache and lightWavHeaderCache cleanly
      const pass2 = await paginateLight();
      assert.equal(pass2.items.length, 96);
      assert.equal(loudnessCalls, 0);
      assert.equal(findByRecCalls, 1);
      assert.ok(pass2.elapsedMs < 2000, `warm light pagination unexpectedly slow: ${pass2.elapsedMs}ms`);
    } finally {
      await srv.close();
    }
  } finally {
    db.close();
    gov.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
