import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { MobilePairingClaim, MobileRefreshRequest, MousaHeartPlaylistEntry } from '@music-bridge/contracts';
import {
  LOCAL_LIBRARY_MANAGEMENT_OPERATION,
  captureLocalLibraryManagementRecord,
  createLocalLibraryManagementBatchEvents,
  localLibraryManagementDigest,
  localLibraryManagementLedgerRow,
  type LocalLibraryManagementBindingRecord,
  type LocalLibraryManagementOperationRecord,
} from '../../../packages/bridge-core/src/collection/local-library-workbench/owner-journal.js';
import { createMobileAuthCrypto } from '../../../packages/bridge-core/src/mobile/auth-crypto.js';
import { createMobileAuthService } from '../../../packages/bridge-core/src/mobile/auth-service.js';
import { OneSyncStore, oneEditionItemId } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import type { Mobile001Backend, MobileAuthPersistence } from '../../../packages/bridge-core/src/mobile/types.js';
import { computeRecordingIdentity } from '../../../packages/bridge-core/src/recommendations/recording-identity.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend } from '../src/main/mobile-one-backend.js';
import {
  createDesktopMobileOnePort,
  createDesktopOneCoverArtworkResolver,
} from '../src/main/mobile-one-port.js';
import { loadOrCreateMobileIdentity } from '../src/main/mobile-tls-identity.js';

import os from 'node:os';
const APPROVED_TMP_ROOT = process.env.TMPDIR || os.tmpdir();

function makeTempDir(prefix: string): string {
  mkdirSync(APPROVED_TMP_ROOT, { recursive: true });
  const dir = path.join(APPROVED_TMP_ROOT, `${prefix}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function buildPcmWav(opts: {
  sampleRateHz: number;
  bitsPerSample: number;
  channels: number;
  totalFrames: number;
  seed?: number;
}): Buffer {
  const bytesPerSample = opts.bitsPerSample / 8;
  const blockAlign = opts.channels * bytesPerSample;
  const dataSize = opts.totalFrames * blockAlign;
  const pcm = Buffer.alloc(dataSize);
  const seed = opts.seed ?? 0x31;
  for (let i = 0; i < dataSize; i++) pcm[i] = (i * 19 + seed) & 0xff;
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(opts.channels, 2);
  fmt.writeUInt32LE(opts.sampleRateHz, 4);
  fmt.writeUInt32LE(opts.sampleRateHz * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(opts.bitsPerSample, 14);
  const body = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    Buffer.from('fmt ', 'ascii'),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(fmt.length, 0);
      return b;
    })(),
    fmt,
    Buffer.from('data', 'ascii'),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(pcm.length, 0);
      return b;
    })(),
    pcm,
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function buildAdpcmWav(): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(2, 0); // MS ADPCM (non-PCM -> ineligible)
  fmt.writeUInt16LE(2, 2);
  fmt.writeUInt32LE(44100, 4);
  fmt.writeUInt32LE(44100, 8);
  fmt.writeUInt16LE(256, 12);
  fmt.writeUInt16LE(4, 14);
  const data = Buffer.alloc(512, 0xaa);
  const body = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    Buffer.from('fmt ', 'ascii'),
    Buffer.from([16, 0, 0, 0]),
    fmt,
    Buffer.from('data', 'ascii'),
    (() => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(data.length, 0);
      return b;
    })(),
    data,
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function buildMinimalFlac(sampleRateHz: number, channels: number, bitsPerSample: number, totalFrames: number, payloadSeed = 7): Buffer {
  const out = Buffer.alloc(4 + 4 + 34 + 64);
  out.write('fLaC', 0, 'ascii');
  out[4] = 0x80; // last metadata block, type 0 = STREAMINFO
  out[5] = 0;
  out[6] = 0;
  out[7] = 34;
  const si = 8;
  out.writeUInt16BE(4096, si);
  out.writeUInt16BE(4096, si + 2);
  const packed =
    (BigInt(sampleRateHz & 0xfffff) << 44n) |
    (BigInt((channels - 1) & 0x7) << 41n) |
    (BigInt((bitsPerSample - 1) & 0x1f) << 36n) |
    (BigInt(totalFrames) & 0xfffffffffn);
  for (let i = 0; i < 8; i++) {
    out[si + 10 + i] = Number((packed >> BigInt(56 - i * 8)) & 0xffn);
  }
  for (let i = 42; i < out.length; i++) out[i] = (i * 13 + payloadSeed) & 0xff;
  return out;
}

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function initCatalogAndGovernanceDbs(dataDir: string): { db: DatabaseSync; gov: DatabaseSync; dbPath: string; govPath: string } {
  const dbPath = path.join(dataDir, 'collection.v1.sqlite');
  const govPath = path.join(dataDir, 'library-governance.v1.sqlite');
  const db = new DatabaseSync(dbPath);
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

  const gov = new DatabaseSync(govPath);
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
  return { db, gov, dbPath, govPath };
}

function insertLedgerRow(
  db: DatabaseSync,
  row: { command_id: string; fingerprint: string; operation: string; request: string; result: string; created_at: string },
): void {
  db.prepare(
    'INSERT INTO local_catalog_ledger(command_id, fingerprint, operation, request, result, created_at) VALUES(?,?,?,?,?,?)',
  ).run(row.command_id, row.fingerprint, row.operation, row.request, row.result, row.created_at);
}

function commitImportConfirmBinding(
  db: DatabaseSync,
  input: {
    datasetId: string;
    libraryId: string;
    sourceRootId: string;
    rootRevision: string;
    name: string;
    previousBinding: LocalLibraryManagementBindingRecord | null;
  },
): LocalLibraryManagementBindingRecord {
  const commandId = randomUUID();
  const choiceId = randomUUID();
  const original = {
    command: 'library.import.confirm' as const,
    request: { commandId, choiceId, role: 'catalog' as const },
  };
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
      kind: 'library.import.confirm',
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
    active: true,
    watchEnabled: false,
    operationId: commandId,
  }) as LocalLibraryManagementBindingRecord;
  const events = createLocalLibraryManagementBatchEvents([
    { record: op, previous: null },
    { record: binding, previous: input.previousBinding },
  ]);
  for (const ev of events) {
    insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
  }
  return binding;
}

function commitRemoveBinding(
  db: DatabaseSync,
  input: {
    datasetId: string;
    libraryId: string;
    sourceRootId: string;
    rootRevision: string;
    name: string;
    previousBinding: LocalLibraryManagementBindingRecord | null;
  },
): LocalLibraryManagementBindingRecord {
  const commandId = randomUUID();
  const original = {
    command: 'library.remove' as const,
    request: { commandId, libraryIds: [input.libraryId] },
  };
  const originalSha256 = localLibraryManagementDigest(original);

  if (!input.previousBinding) {
    // Legacy previously-unbound root removal path (`owner-journal.ts:1310-1315`):
    // Step 1: commit `operation` rev 1 (`running`), Step 2: commit `operation` rev 2 (`succeeded`) + `binding` rev 1 (`active: false`).
    const opRunning = captureLocalLibraryManagementRecord({
      schema: 1,
      kind: 'operation',
      datasetId: input.datasetId,
      key: commandId,
      revision: 1,
      original,
      originalSha256,
      receipt: {
        commandId,
        kind: 'library.remove',
        state: 'running',
        libraryIds: [input.libraryId],
        message: null,
      },
    }) as LocalLibraryManagementOperationRecord;
    for (const ev of createLocalLibraryManagementBatchEvents([{ record: opRunning, previous: null }])) {
      insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
    }
    const opDone = captureLocalLibraryManagementRecord({
      schema: 1,
      kind: 'operation',
      datasetId: input.datasetId,
      key: commandId,
      revision: 2,
      original,
      originalSha256,
      receipt: {
        commandId,
        kind: 'library.remove',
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
      revision: 1,
      libraryId: input.libraryId,
      sourceRootId: input.sourceRootId,
      rootRevision: input.rootRevision,
      role: 'catalog',
      name: input.name,
      active: false,
      watchEnabled: false,
      operationId: commandId,
    }) as LocalLibraryManagementBindingRecord;
    for (
      const ev of createLocalLibraryManagementBatchEvents([
        { record: opDone, previous: opRunning },
        { record: binding, previous: null },
      ])
    ) {
      insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
    }
    return binding;
  }

  const op = captureLocalLibraryManagementRecord({
    schema: 1,
    kind: 'operation',
    datasetId: input.datasetId,
    key: commandId,
    revision: 1,
    original,
    originalSha256,
    receipt: {
      commandId,
      kind: 'library.remove',
      state: 'succeeded',
      libraryIds: [input.libraryId],
      message: null,
    },
  }) as LocalLibraryManagementOperationRecord;
  const binding = captureLocalLibraryManagementRecord({
    ...input.previousBinding,
    revision: input.previousBinding.revision + 1,
    active: false,
    watchEnabled: false,
    operationId: commandId,
  }) as LocalLibraryManagementBindingRecord;
  for (
    const ev of createLocalLibraryManagementBatchEvents([
      { record: op, previous: null },
      { record: binding, previous: input.previousBinding },
    ])
  ) {
    insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
  }
  return binding;
}

function httpsReq(
  baseUrl: string,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Record<string, string>; body: Buffer; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const bodyBuf =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(JSON.stringify(opts.body), 'utf8');
    const req = https.request(
      url,
      {
        method: opts.method ?? 'GET',
        rejectUnauthorized: false,
        agent: false,
        headers: {
          ...(bodyBuf ? { 'content-type': 'application/json', 'content-length': String(bodyBuf.byteLength) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          let json: any = null;
          try {
            json = JSON.parse(buf.toString('utf8'));
          } catch {
            // binary response
          }
          const flatHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') flatHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v)) flatHeaders[k.toLowerCase()] = v.join(', ');
          }
          resolve({ status: res.statusCode ?? 0, headers: flatHeaders, body: buf, json });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function startSyntheticOneServer(input: {
  rootDir: string;
  dataDir: string;
  datasetId: string;
  heartsRef: { items: MousaHeartPlaylistEntry[] };
  loudnessByUuid: Map<string, { integratedLufs: number; truePeakDbtp: number }>;
}) {
  const tlsKey = randomBytes(32);
  const identity = await loadOrCreateMobileIdentity({
    directory: path.join(input.rootDir, 'identity'),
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
      return { kind: 'sealed', datasetId: sealed.datasetId, revision: sealed.revision, commitId: sealed.commitId, sealed: new Uint8Array(sealed.sealed) };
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
    displayName: 'C25 Test',
    environment: 'development',
    onPairedDevices: (d) => family.inventory(d),
  });
  const store = new OneSyncStore(path.join(input.rootDir, 'one-sync.sqlite'));

  const port = createDesktopMobileOnePort({
    getDataDirectory: () => input.dataDir,
    listHearts: async ({ offset, limit }) => ({
      total: input.heartsRef.items.length,
      items: input.heartsRef.items.slice(offset, offset + limit),
    }) as any,
    toggleHeart: async (req) => {
      const recId =
        req.recordingId ??
        computeRecordingIdentity({
          title: req.title,
          artists: [...req.artists],
          ...(req.album ? { album: req.album } : {}),
          ...(req.durationMs !== undefined ? { durationMs: req.durationMs } : {}),
        }).recordingId;
      return {
        recordingId: recId,
        aggregatedLiked: req.liked,
        updatedAt: Date.now(),
      } as any;
    },
    getTrackLoudness: async (id) => {
      const hit = input.loudnessByUuid.get(id);
      if (!hit) return { found: false } as any;
      return { found: true, integratedLufs: hit.integratedLufs, truePeakDbtp: hit.truePeakDbtp } as any;
    },
  });

  const backend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    coverArtworkResolver: createDesktopOneCoverArtworkResolver(() => input.dataDir),
    enabled: () => true,
    assertCurrent: () => {},
  });

  const jsonReply = (status: number, payload: unknown) => ({
    status,
    headers: [['content-type', 'application/json; charset=utf-8']] as [string, string][],
    body: new Uint8Array(Buffer.from(JSON.stringify(payload), 'utf8')),
  });
  const legacyBackend: Mobile001Backend = {
    async dispatch(req) {
      if (req.operation === 'getServer') return jsonReply(200, await auth.serverInfo());
      if (req.operation === 'claimPairing') return jsonReply(201, await auth.claim(req.request.body as MobilePairingClaim, req.request.idempotencyKey!));
      if (req.operation === 'refreshToken') return jsonReply(200, await auth.refresh(req.request.body as MobileRefreshRequest, req.request.idempotencyKey!));
      return jsonReply(404, { code: 'NOT_FOUND', message: 'not found', retryable: false });
    },
  };

  const server = createMobileHttpsServer({
    tls: { key: identity.privateKeyPEM, cert: identity.certificatePEM },
    host: '127.0.0.1',
    port: 0,
    backend: legacyBackend,
    mousaOne: backend,
  });
  const started = await server.start();
  const permit = await auth.issuePairing();
  const pair = await auth.claim({ pairingSecret: permit.pairingSecret, installationId: `inst:${randomUUID()}`, deviceName: 'ZX706-C25' }, randomUUID());
  family.bind(pair.deviceId, 1, owner);
  const authHeaders = { authorization: `Bearer ${pair.accessToken}` };

  return {
    baseUrl: started.baseUrl,
    authHeaders,
    deviceId: pair.deviceId,
    deviceEpoch: 1,
    store,
    port,
    close: async () => {
      try { await server.close(); } catch { /* ignore */ }
      try { await auth.close(); } catch { /* ignore */ }
      try { store.close(); } catch { /* ignore */ }
    },
  };
}

test('MO706-C25 ① local-library-management-v1 停用库全链路阻断、旧票据重校验、跨数据集隔离与停用后再启用', async () => {
  const rootDir = makeTempDir('c25-mgmt');
  const dataDir = path.join(rootDir, 'data');
  const libMainDir = path.join(rootDir, 'lib-main');
  const libDisabledBoundDir = path.join(rootDir, 'lib-disabled-bound');
  const libDisabledLegacyDir = path.join(rootDir, 'lib-disabled-legacy');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(libMainDir, '林川', '主库专辑'), { recursive: true });
  mkdirSync(path.join(libDisabledBoundDir, '林川', '停用专辑A'), { recursive: true });
  mkdirSync(path.join(libDisabledLegacyDir, '苏晚', '停用旧库B'), { recursive: true });

  const wavMain = buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100, seed: 11 });
  const wavDisA = buildPcmWav({ sampleRateHz: 48000, bitsPerSample: 24, channels: 2, totalFrames: 48000, seed: 22 });
  const wavDisB = buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100, seed: 33 });
  writeFileSync(path.join(libMainDir, '林川', '主库专辑', '01 月色.wav'), wavMain);
  writeFileSync(path.join(libDisabledBoundDir, '林川', '停用专辑A', '01 月色.wav'), wavDisA);
  writeFileSync(path.join(libDisabledBoundDir, '林川', '停用专辑A', '01 月色.lrc'), '[00:01.00]停用库歌词不应泄露\n', 'utf8');
  writeFileSync(path.join(libDisabledBoundDir, '林川', '停用专辑A', 'cover.png'), TINY_PNG);
  writeFileSync(path.join(libDisabledLegacyDir, '苏晚', '停用旧库B', '01 旧库曲.wav'), wavDisB);

  const datasetId = randomUUID();
  const otherDatasetId = randomUUID();
  const { db, gov } = initCatalogAndGovernanceDbs(dataDir);

  const srcMain = randomUUID();
  const srcDisA = randomUUID();
  const srcDisB = randomUUID();
  const rootMain = randomUUID();
  const rootDisA = randomUUID();
  const rootDisB = randomUUID();

  // ALL 3 source_roots are authorized=true and ALL 3 catalog_roots have role='library' (exact real-world risk!)
  db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcMain, JSON.stringify({ id: srcMain, authorized: true, path: libMainDir }));
  db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcDisA, JSON.stringify({ id: srcDisA, authorized: true, path: libDisabledBoundDir }));
  db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcDisB, JSON.stringify({ id: srcDisB, authorized: true, path: libDisabledLegacyDir }));
  db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootMain, srcMain, JSON.stringify({ id: rootMain, sourceRootId: srcMain, role: 'library', revision: '1' }));
  db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootDisA, srcDisA, JSON.stringify({ id: rootDisA, sourceRootId: srcDisA, role: 'library', revision: '1' }));
  db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootDisB, srcDisB, JSON.stringify({ id: rootDisB, sourceRootId: srcDisB, role: 'library', revision: '1' }));

  const aMain = randomUUID();
  const tMain = randomUUID();
  const aDisA = randomUUID();
  const tDisA = randomUUID();
  const edDisA = randomUUID();
  const selDisA = randomUUID();
  const aDisB = randomUUID();
  const tDisB = randomUUID();

  const wavTech44 = JSON.stringify({ readFacts: { technical: { container: 'WAV', codec: 'PCM', lossless: true, sampleRateHz: 44100, bitsPerSample: 16, channels: 2, durationSeconds: 200 } } });
  const wavTech48 = JSON.stringify({ readFacts: { technical: { container: 'WAV', codec: 'PCM', lossless: true, sampleRateHz: 48000, bitsPerSample: 24, channels: 2, durationSeconds: 200 } } });

  db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
    aMain, rootMain, srcMain, '林川/主库专辑/01 月色.wav',
    JSON.stringify({ id: aMain, libraryRootId: rootMain, sourceRootId: srcMain, rootRevision: '1', fileRevision: '1', locationRevision: '1' }),
  );
  db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(tMain, aMain, JSON.stringify({ id: tMain, assetId: aMain, selectionRevision: '1', segment: null }));
  db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(randomUUID(), tMain, JSON.stringify({ fields: { title: '月色', artist: '林川', album: '主库专辑' } }));
  db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(rootMain, '林川/主库专辑/01 月色.wav', 'j1', 'b1', aMain, tMain, wavTech44);
  insertLedgerRow(db, {
    command_id: randomUUID(), fingerprint: '0'.repeat(64), operation: 'create-track',
    request: JSON.stringify({ assetId: aMain }), result: JSON.stringify({ id: tMain, assetId: aMain }),
    created_at: '2026-12-01T10:00:00.000Z',
  });

  // Disabled bound root A has an edition + artwork selection AND newer creation timestamp than main!
  db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
    aDisA, rootDisA, srcDisA, '林川/停用专辑A/01 月色.wav',
    JSON.stringify({ id: aDisA, libraryRootId: rootDisA, sourceRootId: srcDisA, rootRevision: '1', fileRevision: '1', locationRevision: '1' }),
  );
  db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(tDisA, aDisA, JSON.stringify({ id: tDisA, assetId: aDisA, selectionRevision: '1', segment: null }));
  db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(randomUUID(), tDisA, JSON.stringify({ fields: { title: '月色', artist: '林川', album: '停用专辑A' } }));
  db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(rootDisA, '林川/停用专辑A/01 月色.wav', 'j1', 'b1', aDisA, tDisA, wavTech48);
  db.prepare('INSERT INTO local_catalog_editions VALUES(?,?)').run(edDisA, JSON.stringify({ id: edDisA, title: '停用专辑A', edition: '48kHz 停用版' }));
  db.prepare('INSERT INTO local_catalog_edition_tracks VALUES(?,?,?,?)').run(randomUUID(), edDisA, tDisA, JSON.stringify({ id: randomUUID(), editionId: edDisA, trackId: tDisA, active: true, disc: 1, trackNumber: 1 }));
  db.prepare('INSERT INTO local_artwork_selections VALUES(?,?)').run(
    edDisA,
    JSON.stringify({
      id: selDisA,
      revision: 'rev1',
      candidate: {
        display: {
          dataUrl: `data:image/png;base64,${TINY_PNG.toString('base64')}`,
          bytes: TINY_PNG.byteLength,
          sha256: createHash('sha256').update(TINY_PNG).digest('hex'),
        },
      },
    }),
  );
  insertLedgerRow(db, {
    command_id: randomUUID(), fingerprint: '1'.repeat(64), operation: 'create-edition',
    request: JSON.stringify({ title: '停用专辑A' }), result: JSON.stringify({ id: edDisA }),
    created_at: '2026-12-10T10:00:00.000Z',
  });

  // Disabled legacy root B (directory-grouped, no prior binding before removal)
  db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
    aDisB, rootDisB, srcDisB, '苏晚/停用旧库B/01 旧库曲.wav',
    JSON.stringify({ id: aDisB, libraryRootId: rootDisB, sourceRootId: srcDisB, rootRevision: '1', fileRevision: '1', locationRevision: '1' }),
  );
  db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(tDisB, aDisB, JSON.stringify({ id: tDisB, assetId: aDisB, selectionRevision: '1', segment: null }));
  db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(randomUUID(), tDisB, JSON.stringify({ fields: { title: '旧库曲', artist: '苏晚', album: '停用旧库B' } }));
  db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(rootDisB, '苏晚/停用旧库B/01 旧库曲.wav', 'j1', 'b1', aDisB, tDisB, wavTech44);
  insertLedgerRow(db, {
    command_id: randomUUID(), fingerprint: '2'.repeat(64), operation: 'create-track',
    request: JSON.stringify({ assetId: aDisB }), result: JSON.stringify({ id: tDisB, assetId: aDisB }),
    created_at: '2026-12-12T10:00:00.000Z',
  });
  gov.close();

  const recMoon = computeRecordingIdentity({ title: '月色', artists: ['林川'], durationMs: 200_000 });
  const heartsRef: { items: MousaHeartPlaylistEntry[] } = {
    items: [
      {
        recording: {
          recordingId: recMoon.recordingId,
          workKey: recMoon.workKey,
          title: '月色',
          artists: ['林川'],
          album: '主库专辑',
          durationMs: 200_000,
          sources: [
            { sourceKind: 'local', sourceEntityId: tMain, trackId: tMain, playable: true },
            { sourceKind: 'local', sourceEntityId: tDisA, trackId: tDisA, playable: true },
          ],
        },
        sources: [{ sourceKind: 'local', sourceEntityId: tMain, likedAt: 1700000000000 }],
        firstObservedAt: 1700000000000,
        updatedAt: 1700000000000,
      } as unknown as MousaHeartPlaylistEntry,
    ],
  };
  const loudnessByUuid = new Map([
    [tMain, { integratedLufs: -14.2, truePeakDbtp: -1.1 }],
    [tDisA, { integratedLufs: -12.8, truePeakDbtp: -0.6 }],
    [tDisB, { integratedLufs: -15.0, truePeakDbtp: -1.3 }],
  ]);

  const srv = await startSyntheticOneServer({ rootDir, dataDir, datasetId, heartsRef, loudnessByUuid });
  try {
    // --- Phase A: Legacy DB (0 local-library-management-v1 rows) -> ALL 3 roots visible ---
    const capsA = await httpsReq(srv.baseUrl, '/mobile/v1/one/capabilities', { headers: srv.authHeaders });
    assert.equal(capsA.status, 200);
    assert.equal(capsA.json.features.libraryManagementVisibility, true);
    assert.equal(capsA.json.features.standaloneWholeDiscProtection, true);

    const deltaA = await httpsReq(srv.baseUrl, '/mobile/v1/one/catalog/delta?limit=50', { headers: srv.authHeaders });
    assert.equal(deltaA.status, 200);
    assert.equal(deltaA.json.totalInSnapshot, 3);
    const oldDeltaCursor = deltaA.json.nextCursor as string;
    const entryMain = deltaA.json.upserts.find((u: any) => u.localTrackUuid === tMain);
    const entryDisA = deltaA.json.upserts.find((u: any) => u.localTrackUuid === tDisA);
    const entryDisB = deltaA.json.upserts.find((u: any) => u.localTrackUuid === tDisB);
    assert.ok(entryMain && entryDisA && entryDisB);
    const awIdDisA = `aw:${datasetId}:${selDisA}:rev1`;
    assert.equal(entryDisA.artworkId, awIdDisA);

    // Fetch original meta & Range file while active (Phase A baseline)
    const metaBefore = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entryDisA.trackId)}/meta`, { headers: srv.authHeaders });
    assert.equal(metaBefore.status, 200);
    const shaDisA = metaBefore.json.sha256 as string;
    const rangeBefore = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entryDisA.trackId)}/file`, {
      headers: { ...srv.authHeaders, range: 'bytes=0-63', 'x-mousa-expected-version-id': entryDisA.versionId },
    });
    assert.equal(rangeBefore.status, 206);
    assert.equal(rangeBefore.body.byteLength, 64);

    // Pin heart preference to rootDisA's edition, send rootDisA manually, and follow a playlist with rootDisA + rootMain
    const pinRes = await httpsReq(srv.baseUrl, '/mobile/v1/one/hearts/edition-preference', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `pin-${randomUUID()}` },
      body: { recordingId: recMoon.recordingId, trackId: entryDisA.trackId, versionId: entryDisA.versionId, contentRevision: entryDisA.contentRevision },
    });
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.json.resolutionState, 'resolved_original');

    const sendRes = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox/send', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `send-${randomUUID()}` },
      body: { items: [{ trackId: entryDisB.trackId, versionId: entryDisB.versionId, contentRevision: entryDisB.contentRevision }] },
    });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.json.accepted.length, 1);
    const manualItemDisB = sendRes.json.accepted[0].itemId as string;

    const plFollow = await httpsReq(srv.baseUrl, '/mobile/v1/one/playlists/follow', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `pl-${randomUUID()}` },
      body: {
        playlistId: 'pl-c25',
        playlistTitle: 'C25 歌单',
        source: 'personal',
        sourceRevision: 'sr-1',
        items: [
          { trackId: entryMain.trackId, versionId: entryMain.versionId, contentRevision: entryMain.contentRevision },
          { trackId: entryDisA.trackId, versionId: entryDisA.versionId, contentRevision: entryDisA.contentRevision },
        ],
      },
    });
    assert.equal(plFollow.status, 200);
    assert.equal(plFollow.json.accepted.length, 2);

    const searchBefore = await httpsReq(srv.baseUrl, '/mobile/v1/one/search?q=%E6%9C%88%E8%89%B2&limit=1', { headers: srv.authHeaders });
    assert.equal(searchBefore.status, 200);
    assert.equal(searchBefore.json.tracks.total, 2);
    const oldSearchCursor = searchBefore.json.tracks.nextCursor as string;
    assert.ok(oldSearchCursor);

    const inboxBefore = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox?limit=1', { headers: srv.authHeaders });
    assert.equal(inboxBefore.status, 200);
    const oldInboxCursor = inboxBefore.json.nextCursor as string;
    assert.ok(oldInboxCursor);

    // --- Phase B: Commit real local-library-management-v1 disabling rootDisA & rootDisB (and otherDatasetId disabling rootMain!) ---
    const importedDisA = commitImportConfirmBinding(db, {
      datasetId,
      libraryId: rootDisA,
      sourceRootId: srcDisA,
      rootRevision: '1',
      name: '停用曲库A',
      previousBinding: null,
    });
    const disabledDisA = commitRemoveBinding(db, {
      datasetId,
      libraryId: rootDisA,
      sourceRootId: srcDisA,
      rootRevision: '1',
      name: '停用曲库A',
      previousBinding: importedDisA,
    });
    commitRemoveBinding(db, {
      datasetId,
      libraryId: rootDisB,
      sourceRootId: srcDisB,
      rootRevision: '1',
      name: '停用旧库B',
      previousBinding: null,
    });
    // Cross-dataset isolation: disabling rootMain in ANOTHER datasetId MUST NOT affect our datasetId!
    const otherImportedMain = commitImportConfirmBinding(db, {
      datasetId: otherDatasetId,
      libraryId: rootMain,
      sourceRootId: srcMain,
      rootRevision: '1',
      name: '他库隔离',
      previousBinding: null,
    });
    commitRemoveBinding(db, {
      datasetId: otherDatasetId,
      libraryId: rootMain,
      sourceRootId: srcMain,
      rootRevision: '1',
      name: '他库隔离',
      previousBinding: otherImportedMain,
    });

    // 1. Old delta cursor MUST expire with resetRequired=true
    const deltaExpired = await httpsReq(srv.baseUrl, `/mobile/v1/one/catalog/delta?sinceCursor=${encodeURIComponent(oldDeltaCursor)}`, { headers: srv.authHeaders });
    assert.equal(deltaExpired.status, 409);
    assert.equal(deltaExpired.json.code, 'CATALOG_CURSOR_EXPIRED');
    assert.equal(deltaExpired.json.detail.resetRequired, true);

    // 2. Fresh delta (both includeUnavailable=0 and 1) returns ONLY rootMain (otherDatasetId did not hide rootMain!)
    const deltaB0 = await httpsReq(srv.baseUrl, '/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=0', { headers: srv.authHeaders });
    assert.equal(deltaB0.status, 200);
    assert.equal(deltaB0.json.totalInSnapshot, 1);
    assert.deepEqual(deltaB0.json.upserts.map((u: any) => u.localTrackUuid), [tMain]);
    const deltaCursorB = deltaB0.json.nextCursor as string;
    const deltaB1 = await httpsReq(srv.baseUrl, '/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1', { headers: srv.authHeaders });
    assert.equal(deltaB1.status, 200);
    assert.equal(deltaB1.json.totalInSnapshot, 1);

    // 3. Home recent releases exclude disabled roots (even though they were newer!) and pinned heart becomes specified_version_unavailable
    const homeB = await httpsReq(srv.baseUrl, '/mobile/v1/one/home?recentLimit=10', { headers: srv.authHeaders });
    assert.equal(homeB.status, 200);
    assert.equal(homeB.json.recentReleases.items.length, 1);
    assert.equal(homeB.json.recentReleases.items[0].albumId, entryMain.albumId);
    const moonHeart = homeB.json.hearts.items.find((h: any) => h.recordingId === recMoon.recordingId);
    assert.equal(moonHeart.resolutionState, 'specified_version_unavailable');
    assert.equal(moonHeart.selectedEdition, null);

    // 4. Albums, Search (old cursor + fresh), Editions (trackIds + recordingIds + titleQuery)
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/albums/${encodeURIComponent(entryDisA.albumId)}`, { headers: srv.authHeaders })).status, 404);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/albums/${encodeURIComponent(entryDisB.albumId)}`, { headers: srv.authHeaders })).status, 404);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/albums/${encodeURIComponent(entryMain.albumId)}`, { headers: srv.authHeaders })).status, 200);

    const searchOld = await httpsReq(srv.baseUrl, `/mobile/v1/one/search?q=%E6%9C%88%E8%89%B2&cursor=${encodeURIComponent(oldSearchCursor)}`, { headers: srv.authHeaders });
    assert.equal(searchOld.status, 409);
    assert.equal(searchOld.json.code, 'CATALOG_CURSOR_EXPIRED');

    const searchB = await httpsReq(srv.baseUrl, '/mobile/v1/one/search?q=%E6%9C%88%E8%89%B2', { headers: srv.authHeaders });
    assert.equal(searchB.status, 200);
    assert.equal(searchB.json.tracks.total, 1);
    assert.equal(searchB.json.tracks.items[0].trackId, entryMain.trackId);
    const searchDisB = await httpsReq(srv.baseUrl, '/mobile/v1/one/search?q=%E6%97%A7%E5%BA%93', { headers: srv.authHeaders });
    assert.equal(searchDisB.status, 200);
    assert.equal(searchDisB.json.tracks.total, 0);

    const edByIds = await httpsReq(srv.baseUrl, '/mobile/v1/one/tracks/editions', {
      method: 'POST',
      headers: srv.authHeaders,
      body: { trackIds: [entryMain.trackId, entryDisA.trackId, entryDisB.trackId] },
    });
    assert.equal(edByIds.status, 200);
    assert.deepEqual(edByIds.json.items.map((e: any) => e.localTrackUuid), [tMain]);
    assert.deepEqual(edByIds.json.missingTrackIds.sort(), [entryDisA.trackId, entryDisB.trackId].sort());

    const edByRec = await httpsReq(srv.baseUrl, '/mobile/v1/one/tracks/editions', {
      method: 'POST',
      headers: srv.authHeaders,
      body: { recordingIds: [recMoon.recordingId] },
    });
    assert.equal(edByRec.status, 200);
    assert.deepEqual(edByRec.json.items.map((e: any) => e.localTrackUuid), [tMain]);

    const edByTitle = await httpsReq(srv.baseUrl, '/mobile/v1/one/tracks/editions', {
      method: 'POST',
      headers: srv.authHeaders,
      body: { titleQuery: '月色' },
    });
    assert.equal(edByTitle.status, 200);
    assert.deepEqual(edByTitle.json.items.map((e: any) => e.localTrackUuid), [tMain]);

    // 5. Originals meta & file (with old Range/versionId/ETag), Loudness, Lyrics, Artwork (incl. direct aw: ID!)
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entryDisA.trackId)}/meta`, { headers: srv.authHeaders })).status, 404);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entryDisA.trackId)}/file`, {
      headers: { ...srv.authHeaders, range: 'bytes=0-63', 'x-mousa-expected-version-id': entryDisA.versionId, 'if-match': `"${shaDisA}"` },
    })).status, 404);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/tracks/${encodeURIComponent(entryDisA.trackId)}/lyrics`, { headers: srv.authHeaders })).status, 404);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/artwork/${encodeURIComponent(awIdDisA)}`, { headers: srv.authHeaders })).status, 404);

    const loudB = await httpsReq(srv.baseUrl, '/mobile/v1/one/loudness/batch', {
      method: 'POST',
      headers: srv.authHeaders,
      body: { items: [{ trackId: entryMain.trackId }, { trackId: entryDisA.trackId }] },
    });
    assert.equal(loudB.status, 200);
    assert.equal(loudB.json.results[0].reading.status, 'measured');
    assert.equal(loudB.json.results[1].reading.status, 'not_found');

    // 6. Old tickets revalidation: inbox old cursor, fresh inbox, playlist follow items, receipts, send, heart/pref
    const inboxOld = await httpsReq(srv.baseUrl, `/mobile/v1/one/inbox?cursor=${encodeURIComponent(oldInboxCursor)}`, { headers: srv.authHeaders });
    assert.equal(inboxOld.status, 409);
    assert.equal(inboxOld.json.code, 'INBOX_CURSOR_EXPIRED');

    const inboxB = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox?limit=50', { headers: srv.authHeaders });
    assert.equal(inboxB.status, 200);
    const heartItemB = inboxB.json.items.find(
      (i: any) => i.recordingId === recMoon.recordingId && i.retentionReasons.some((r: any) => r.kind === 'heart'),
    );
    assert.ok(heartItemB);
    assert.equal(heartItemB.resolutionState, 'specified_version_unavailable');
    const plDisAItemB = inboxB.json.items.find(
      (i: any) => i.trackId === entryDisA.trackId && i.retentionReasons.some((r: any) => r.kind === 'playlist_follow'),
    );
    assert.ok(plDisAItemB);
    assert.equal(plDisAItemB.resolutionState, 'specified_version_unavailable');
    const plMainItemB = inboxB.json.items.find(
      (i: any) => i.trackId === entryMain.trackId && i.retentionReasons.some((r: any) => r.kind === 'playlist_follow'),
    );
    assert.ok(plMainItemB);
    assert.equal(plMainItemB.resolutionState, 'resolved_original');
    const manualItemB = inboxB.json.items.find((i: any) => i.itemId === manualItemDisB);
    assert.equal(manualItemB.resolutionState, 'specified_version_unavailable');
    assert.equal(manualItemB.edition, null);

    const plItemsB = await httpsReq(srv.baseUrl, '/mobile/v1/one/playlists/follows/pl-c25/items', { headers: srv.authHeaders });
    assert.equal(plItemsB.status, 200);
    assert.equal(plItemsB.json.items[0].status, 'resolved');
    assert.equal(plItemsB.json.items[1].status, 'unavailable');
    assert.equal(plItemsB.json.items[1].reason, 'specified_version_unavailable');

    const receiptVerifyDisabled = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox/receipts', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `rcpt-v-${randomUUID()}` },
      body: {
        itemId: manualItemDisB,
        trackId: entryDisB.trackId,
        versionId: entryDisB.versionId,
        contentRevision: entryDisB.contentRevision,
        state: 'verified_playable',
        receivedBytes: wavDisB.byteLength,
        verifiedSha256: createHash('sha256').update(wavDisB).digest('hex'),
        devicePlayable: true,
      },
    });
    assert.equal(receiptVerifyDisabled.status, 400);
    assert.equal(receiptVerifyDisabled.json.code, 'RECEIPT_VERIFICATION_FAILED');

    const receiptProgressDisabled = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox/receipts', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `rcpt-p-${randomUUID()}` },
      body: {
        itemId: manualItemDisB,
        trackId: entryDisB.trackId,
        versionId: entryDisB.versionId,
        contentRevision: entryDisB.contentRevision,
        state: 'transferred_unverified',
        receivedBytes: 1024,
        devicePlayable: false,
      },
    });
    assert.equal(receiptProgressDisabled.status, 409);
    assert.equal(receiptProgressDisabled.json.code, 'SOURCE_CHANGED');

    // Old heart-pinned ticket from disabled root MUST also fail revalidation on receipts, artwork/batch & lyrics/batch!
    const heartItemIdDisA = oneEditionItemId(entryDisA.versionId);
    const heartReceiptDisabled = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox/receipts', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `rcpt-h-${randomUUID()}` },
      body: {
        itemId: heartItemIdDisA,
        trackId: entryDisA.trackId,
        versionId: entryDisA.versionId,
        contentRevision: entryDisA.contentRevision,
        state: 'verified_playable',
        receivedBytes: wavDisA.byteLength,
        verifiedSha256: shaDisA,
        devicePlayable: true,
      },
    });
    assert.equal(heartReceiptDisabled.status, 400);
    assert.equal(heartReceiptDisabled.json.code, 'RECEIPT_VERIFICATION_FAILED');

    const artBatchDisabled = await httpsReq(srv.baseUrl, '/mobile/v1/one/artwork/batch', {
      method: 'POST',
      headers: srv.authHeaders,
      body: { albumIds: [entryDisA.albumId], tracks: [{ trackId: entryDisA.trackId }] },
    });
    assert.equal(artBatchDisabled.status, 200);
    assert.ok(artBatchDisabled.json.items.every((it: any) => it.artwork.status === 'missing'));

    const lyricsBatchDisabled = await httpsReq(srv.baseUrl, '/mobile/v1/one/lyrics/batch', {
      method: 'POST',
      headers: srv.authHeaders,
      body: { tracks: [{ trackId: entryDisA.trackId }] },
    });
    assert.equal(lyricsBatchDisabled.status, 200);
    assert.equal(lyricsBatchDisabled.json.items[0].status, 'missing');

    const sendDisabled = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox/send', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `send-dis-${randomUUID()}` },
      body: { items: [{ trackId: entryDisA.trackId, versionId: entryDisA.versionId, contentRevision: entryDisA.contentRevision }] },
    });
    assert.equal(sendDisabled.status, 200);
    assert.equal(sendDisabled.json.rejected[0].reason, 'NOT_FOUND');

    assert.equal((await httpsReq(srv.baseUrl, '/mobile/v1/one/hearts/edition-preference', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `pref-dis-${randomUUID()}` },
      body: { recordingId: recMoon.recordingId, trackId: entryDisA.trackId },
    })).status, 404);

    // --- Phase C: Re-enable rootDisA via committed library.import.confirm (active: false -> active: true) ---
    commitImportConfirmBinding(db, {
      datasetId,
      libraryId: rootDisA,
      sourceRootId: srcDisA,
      rootRevision: '1',
      name: '停用曲库A',
      previousBinding: disabledDisA,
    });

    // Cursor from Phase B MUST expire with resetRequired=true
    const deltaAfterReenableOld = await httpsReq(srv.baseUrl, `/mobile/v1/one/catalog/delta?sinceCursor=${encodeURIComponent(deltaCursorB)}`, { headers: srv.authHeaders });
    assert.equal(deltaAfterReenableOld.status, 409);
    assert.equal(deltaAfterReenableOld.json.code, 'CATALOG_CURSOR_EXPIRED');
    assert.equal(deltaAfterReenableOld.json.detail.resetRequired, true);

    // Fresh delta now has rootMain + rootDisA (rootDisB still disabled!)
    const deltaC = await httpsReq(srv.baseUrl, '/mobile/v1/one/catalog/delta?limit=50', { headers: srv.authHeaders });
    assert.equal(deltaC.status, 200);
    assert.equal(deltaC.json.totalInSnapshot, 2);
    assert.deepEqual(deltaC.json.upserts.map((u: any) => u.localTrackUuid).sort(), [tMain, tDisA].sort());

    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entryDisA.trackId)}/meta`, { headers: srv.authHeaders })).status, 200);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/artwork/${encodeURIComponent(awIdDisA)}`, { headers: srv.authHeaders })).status, 200);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/tracks/${encodeURIComponent(entryDisA.trackId)}/lyrics`, { headers: srv.authHeaders })).status, 200);
    assert.equal((await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entryDisB.trackId)}/meta`, { headers: srv.authHeaders })).status, 404);

    const plItemsC = await httpsReq(srv.baseUrl, '/mobile/v1/one/playlists/follows/pl-c25/items', { headers: srv.authHeaders });
    assert.equal(plItemsC.status, 200);
    assert.equal(plItemsC.json.items[1].status, 'resolved');

    const inboxC = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox?limit=50', { headers: srv.authHeaders });
    assert.equal(inboxC.status, 200);
    const heartItemC = inboxC.json.items.find(
      (i: any) => i.recordingId === recMoon.recordingId && i.retentionReasons.some((r: any) => r.kind === 'heart'),
    );
    assert.ok(heartItemC);
    assert.equal(heartItemC.resolutionState, 'resolved_original');
    assert.equal(heartItemC.trackId, entryDisA.trackId);
  } finally {
    await srv.close();
    db.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('MO706-C25 ② 管理投影异常（未提交分片/半批次/篡改摘要/断链）必须全部 fail-closed 503，绝不退回放行停用库', async () => {
  const cases: Array<'trailing_chunk' | 'half_batch' | 'tampered_fingerprint' | 'broken_revision'> = [
    'trailing_chunk',
    'half_batch',
    'tampered_fingerprint',
    'broken_revision',
  ];

  for (const mode of cases) {
    const rootDir = makeTempDir(`c25-corrupt-${mode}`);
    const dataDir = path.join(rootDir, 'data');
    const libDir = path.join(rootDir, 'lib');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(path.join(libDir, '艺人', '专辑'), { recursive: true });
    writeFileSync(path.join(libDir, '艺人', '专辑', '01 曲目.wav'), buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100 }));

    const datasetId = randomUUID();
    const { db, gov } = initCatalogAndGovernanceDbs(dataDir);
    const srcId = randomUUID();
    const rootId = randomUUID();
    const aid = randomUUID();
    const tid = randomUUID();
    const edId = randomUUID();
    const selId = randomUUID();
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcId, JSON.stringify({ id: srcId, authorized: true, path: libDir }));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootId, srcId, JSON.stringify({ id: rootId, sourceRootId: srcId, role: 'library', revision: '1' }));
    db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(aid, rootId, srcId, '艺人/专辑/01 曲目.wav', JSON.stringify({ id: aid, libraryRootId: rootId, sourceRootId: srcId, rootRevision: '1', fileRevision: '1', locationRevision: '1' }));
    db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: '1', segment: null }));
    db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(randomUUID(), tid, JSON.stringify({ fields: { title: '曲目', artist: '艺人', album: '专辑' } }));
    db.prepare('INSERT INTO local_catalog_editions VALUES(?,?)').run(edId, JSON.stringify({ id: edId, title: '专辑' }));
    db.prepare('INSERT INTO local_catalog_edition_tracks VALUES(?,?,?,?)').run(randomUUID(), edId, tid, JSON.stringify({ id: randomUUID(), editionId: edId, trackId: tid, active: true }));
    db.prepare('INSERT INTO local_artwork_selections VALUES(?,?)').run(
      edId,
      JSON.stringify({ id: selId, revision: 'r1', candidate: { display: { dataUrl: `data:image/png;base64,${TINY_PNG.toString('base64')}`, bytes: TINY_PNG.byteLength, sha256: createHash('sha256').update(TINY_PNG).digest('hex') } } }),
    );
    gov.close();

    const imported = commitImportConfirmBinding(db, {
      datasetId,
      libraryId: rootId,
      sourceRootId: srcId,
      rootRevision: '1',
      name: '曲库',
      previousBinding: null,
    });

    const srv = await startSyntheticOneServer({
      rootDir,
      dataDir,
      datasetId,
      heartsRef: { items: [] },
      loudnessByUuid: new Map(),
    });
    try {
      // Warm caches cleanly first before injecting corruption!
      const warmDelta = await httpsReq(srv.baseUrl, '/mobile/v1/one/catalog/delta?limit=10', { headers: srv.authHeaders });
      assert.equal(warmDelta.status, 200);
      const trackId = warmDelta.json.upserts[0].trackId as string;

      if (mode === 'trailing_chunk' || mode === 'half_batch') {
        const commandId = randomUUID();
        const original = { command: 'library.remove' as const, request: { commandId, libraryIds: [rootId] } };
        const op = captureLocalLibraryManagementRecord({
          schema: 1, kind: 'operation', datasetId, key: commandId, revision: 1,
          original, originalSha256: localLibraryManagementDigest(original),
          receipt: { commandId, kind: 'library.remove', state: 'succeeded', libraryIds: [rootId], message: null },
        }) as LocalLibraryManagementOperationRecord;
        const binding = captureLocalLibraryManagementRecord({
          ...imported, revision: imported.revision + 1, active: false, watchEnabled: false, operationId: commandId,
        }) as LocalLibraryManagementBindingRecord;
        const events = createLocalLibraryManagementBatchEvents([
          { record: op, previous: null },
          { record: binding, previous: imported },
        ]);
        // trailing_chunk: insert ONLY first chunk (uncommitted frame); half_batch: insert ONLY batchIndex 0 (missing binding!)
        const partial = mode === 'trailing_chunk'
          ? events.slice(0, 1)
          : events.filter((e) => e.batchIndex === 0);
        for (const ev of partial) {
          insertLedgerRow(db, localLibraryManagementLedgerRow(ev) as any);
        }
      } else if (mode === 'tampered_fingerprint') {
        // Tamper fingerprint of an already-cached management row in place!
        db.prepare(`UPDATE local_catalog_ledger SET fingerprint = ? WHERE operation = ?`)
          .run('f'.repeat(64), LOCAL_LIBRARY_MANAGEMENT_OPERATION);
      } else {
        // Broken revision chain: emit a valid-looking standalone import batch whose expectedRevision=null collides with existing rev 1!
        commitImportConfirmBinding(db, {
          datasetId,
          libraryId: rootId,
          sourceRootId: srcId,
          rootRevision: '1',
          name: '重复rev1断链',
          previousBinding: null,
        });
      }

      const deltaFail = await httpsReq(srv.baseUrl, '/mobile/v1/one/catalog/delta?limit=10', { headers: srv.authHeaders });
      assert.equal(deltaFail.status, 503, `${mode}: delta must fail closed 503`);
      assert.equal(deltaFail.json.code, 'BUSY');
      assert.equal(deltaFail.json.detail.reason, 'library_management_projection_corrupt');

      const origFail = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(trackId)}/meta`, { headers: srv.authHeaders });
      assert.equal(origFail.status, 503, `${mode}: originals must fail closed 503`);
      assert.equal(origFail.json.detail.reason, 'library_management_projection_corrupt');

      const homeFail = await httpsReq(srv.baseUrl, '/mobile/v1/one/home', { headers: srv.authHeaders });
      assert.equal(homeFail.status, 503, `${mode}: home must fail closed 503`);

      const artFail = await httpsReq(srv.baseUrl, `/mobile/v1/one/artwork/${encodeURIComponent(`aw:${datasetId}:${selId}:r1`)}`, { headers: srv.authHeaders });
      assert.equal(artFail.status, 503, `${mode}: direct artwork resolver must fail closed 503`);
    } finally {
      await srv.close();
      db.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  }
});

test('MO706-C25 ③ whole_disc_master 真备份隐藏 vs 唯一可用单独整轨保护、无资格拒绝、同录音防误替与增量分轨退位', async () => {
  const rootDir = makeTempDir('c25-whole-disc');
  const dataDir = path.join(rootDir, 'data');
  const libDir = path.join(rootDir, 'lib');
  mkdirSync(dataDir, { recursive: true });

  const dirs = [
    '艺人甲/专辑A',
    '艺人甲/双碟B',
    '艺人甲/双碟B/CD1',
    '艺人甲/半拆双碟C/CD1',
    '艺人甲/半拆双碟C/CD2',
    '艺人乙/独整轨WAV',
    '艺人乙/独整轨FLAC',
    '艺人丙/无资格APE',
    '艺人丙/无资格DSF',
    '艺人丙/无资格ADPCM',
    '艺人丙/无资格ISO',
    '艺人丙/无资格手动隐藏',
    '艺人丙/无资格缺失',
    '艺人丁/单曲原版',
    '艺人丁/撞名独整轨1',
    '艺人丁/撞名独整轨2',
  ];
  for (const d of dirs) mkdirSync(path.join(libDir, d), { recursive: true });

  const pcmWav = buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100, seed: 41 });
  const soloWavBytes = buildPcmWav({ sampleRateHz: 48000, bitsPerSample: 24, channels: 2, totalFrames: 96000, seed: 52 });
  const soloFlacBytes = buildMinimalFlac(96000, 2, 24, 192000, 63);
  const adpcmWavBytes = buildAdpcmWav();

  const filesToWrite: Array<[string, Buffer]> = [
    ['艺人甲/专辑A/01 分轨一.wav', pcmWav],
    ['艺人甲/专辑A/02 分轨二.wav', pcmWav],
    ['艺人甲/专辑A/CDImage.wav', pcmWav],
    ['艺人甲/双碟B/CDImage.wav', pcmWav],
    ['艺人甲/双碟B/CD1/01 碟一首曲.wav', pcmWav],
    ['艺人甲/半拆双碟C/CD1/01 已拆碟一.wav', pcmWav],
    ['艺人甲/半拆双碟C/CD2/Disc2.wav', soloWavBytes],
    ['艺人乙/独整轨WAV/FullDisc.wav', soloWavBytes],
    ['艺人乙/独整轨FLAC/FullDisc.flac', soloFlacBytes],
    ['艺人丙/无资格APE/Whole.ape', Buffer.from('MAC 0000000000000000')],
    ['艺人丙/无资格DSF/Whole.dsf', Buffer.from('DSD 0000000000000000')],
    ['艺人丙/无资格ADPCM/Whole.wav', adpcmWavBytes],
    ['艺人丙/无资格ISO/Whole.iso', Buffer.from('SACD0000000000000000')],
    ['艺人丙/无资格手动隐藏/Whole.wav', soloWavBytes],
    ['艺人丁/单曲原版/01 独唱曲.wav', pcmWav],
    ['艺人丁/撞名独整轨1/在线同名.wav', soloWavBytes],
    ['艺人丁/撞名独整轨2/独唱曲.wav', soloWavBytes],
  ];
  for (const [rel, buf] of filesToWrite) writeFileSync(path.join(libDir, rel), buf);

  const datasetId = randomUUID();
  const { db, gov } = initCatalogAndGovernanceDbs(dataDir);
  const srcId = randomUUID();
  const rootId = randomUUID();
  db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcId, JSON.stringify({ id: srcId, authorized: true, path: libDir }));
  db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootId, srcId, JSON.stringify({ id: rootId, sourceRootId: srcId, role: 'library', revision: '1' }));

  const addTrack = (input: {
    rel: string;
    title?: string;
    artist?: string;
    album?: string;
    status?: string;
    scanTech?: Record<string, unknown> | null;
    govRole?: 'whole_disc_master' | 'sacd_iso_master' | null;
    govMeta?: { title?: string; artist?: string; album?: string; year?: number };
    suppressedRole?: string | null;
  }) => {
    const aid = randomUUID();
    const tid = randomUUID();
    db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
      aid, rootId, srcId, input.rel,
      JSON.stringify({
        id: aid, libraryRootId: rootId, sourceRootId: srcId, rootRevision: '1', fileRevision: '1', locationRevision: '1',
        ...(input.status ? { status: input.status } : {}),
      }),
    );
    db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: '1', segment: null }));
    if (input.title || input.artist || input.album) {
      db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
        randomUUID(), tid,
        JSON.stringify({
          fields: {
            ...(input.title ? { title: input.title } : {}),
            ...(input.artist ? { artist: input.artist } : {}),
            ...(input.album ? { album: input.album } : {}),
          },
        }),
      );
    }
    if (input.scanTech) {
      db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
        rootId, input.rel, 'j', 'b', aid, tid, JSON.stringify({ readFacts: { technical: input.scanTech } }),
      );
    }
    if (input.govRole) {
      gov.prepare(
        'INSERT INTO track_governance_overlay(track_id, role, title, artist, canonical_artist, album, year, rule_source, updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(
        tid, input.govRole,
        input.govMeta?.title ?? null, input.govMeta?.artist ?? null, input.govMeta?.artist ?? null,
        input.govMeta?.album ?? null, input.govMeta?.year ?? null, 'cue', Date.now(),
      );
    }
    if (input.suppressedRole) {
      gov.prepare(
        'INSERT INTO governance_track_source_bindings(track_id, asset_id, root_id, dir, relative, source_role, rule_source, updated_at) VALUES(?,?,?,?,?,?,?,?)',
      ).run(tid, aid, rootId, path.posix.dirname(input.rel), input.rel, input.suppressedRole, 'manual', Date.now());
    }
    return { aid, tid };
  };

  const wavTech = { container: 'WAV', codec: 'PCM', lossless: true, sampleRateHz: 44100, bitsPerSample: 16, channels: 2, durationSeconds: 200 };
  const wav48Tech = { container: 'WAV', codec: 'PCM', lossless: true, sampleRateHz: 48000, bitsPerSample: 24, channels: 2, durationSeconds: 200 };
  const flacTech = { container: 'FLAC', codec: 'FLAC', lossless: true, sampleRateHz: 96000, bitsPerSample: 24, channels: 2, durationSeconds: 200 };

  // 1. True backup in same dir with splits
  const splitA1 = addTrack({ rel: '艺人甲/专辑A/01 分轨一.wav', title: '分轨一', artist: '艺人甲', album: '专辑A', scanTech: wavTech });
  const splitA2 = addTrack({ rel: '艺人甲/专辑A/02 分轨二.wav', title: '分轨二', artist: '艺人甲', album: '专辑A', scanTech: wavTech });
  const backupSameDir = addTrack({ rel: '艺人甲/专辑A/CDImage.wav', title: 'CDImage', artist: '艺人甲', album: '专辑A', scanTech: wavTech, govRole: 'whole_disc_master' });

  // 2. True backup in parent dir with child CD1 splits
  const splitB1 = addTrack({ rel: '艺人甲/双碟B/CD1/01 碟一首曲.wav', title: '碟一首曲', artist: '艺人甲', album: '双碟B', scanTech: wavTech });
  const backupParentDir = addTrack({ rel: '艺人甲/双碟B/CDImage.wav', title: 'CDImage', artist: '艺人甲', album: '双碟B', scanTech: wavTech, govRole: 'whole_disc_master' });

  // 3. Multi-disc partial split: CD1 split + CD2 sole standalone WAV
  const splitC1 = addTrack({ rel: '艺人甲/半拆双碟C/CD1/01 已拆碟一.wav', title: '已拆碟一', artist: '艺人甲', album: '半拆双碟C', scanTech: wavTech });
  const standaloneC2 = addTrack({ rel: '艺人甲/半拆双碟C/CD2/Disc2.wav', title: '未拆碟二', artist: '艺人甲', album: '半拆双碟C', scanTech: wav48Tech, govRole: 'whole_disc_master' });

  // 4 & 5. Sole standalone eligible WAV (with governed overlay metadata!) & FLAC
  const standaloneWav = addTrack({
    rel: '艺人乙/独整轨WAV/FullDisc.wav',
    scanTech: wav48Tech,
    govRole: 'whole_disc_master',
    govMeta: { title: '治理整轨标题', artist: '艺人乙', album: '独整轨治理专辑', year: 1998 },
  });
  const standaloneFlac = addTrack({
    rel: '艺人乙/独整轨FLAC/FullDisc.flac',
    title: '独整轨FLAC曲', artist: '艺人乙', album: '独整轨FLAC辑',
    scanTech: flacTech,
    govRole: 'whole_disc_master',
  });

  // 6. Ineligible standalone whole-disc tracks ("无资格的不取")
  const ineligApe = addTrack({ rel: '艺人丙/无资格APE/Whole.ape', title: '无资格APE', artist: '艺人丙', album: '无资格APE', scanTech: { container: 'APE', codec: 'APE', lossless: true, sampleRateHz: 44100, bitsPerSample: 16, channels: 2, durationSeconds: 200 }, govRole: 'whole_disc_master' });
  const ineligDsf = addTrack({ rel: '艺人丙/无资格DSF/Whole.dsf', title: '无资格DSF', artist: '艺人丙', album: '无资格DSF', scanTech: { container: 'DSF', codec: 'DSD', lossless: true, sampleRateHz: 2822400, bitsPerSample: 1, channels: 2, durationSeconds: 200 }, govRole: 'whole_disc_master' });
  // NOTE: NO scanTech row for ADPCM WAV -> forces bounded WAV header probe to detect wFormatTag=2 & reject!
  const ineligAdpcm = addTrack({ rel: '艺人丙/无资格ADPCM/Whole.wav', title: '无资格ADPCM', artist: '艺人丙', album: '无资格ADPCM', scanTech: null, govRole: 'whole_disc_master' });
  const ineligIso = addTrack({ rel: '艺人丙/无资格ISO/Whole.iso', title: '无资格ISO', artist: '艺人丙', album: '无资格ISO', scanTech: null, govRole: 'sacd_iso_master' });
  const ineligSuppressed = addTrack({ rel: '艺人丙/无资格手动隐藏/Whole.wav', title: '手动隐藏整轨', artist: '艺人丙', album: '手动隐藏', scanTech: wav48Tech, govRole: 'whole_disc_master', suppressedRole: 'manual_hidden' });
  const ineligMissing = addTrack({ rel: '艺人丙/无资格缺失/Whole.wav', title: '缺失整轨', artist: '艺人丙', album: '缺失', status: 'missing', scanTech: wav48Tech, govRole: 'whole_disc_master' });

  // 7. Anti-substitution: standalone WAVs colliding on exact title/artist/duration with an online-only heart AND a local single-track heart!
  const singleLocal = addTrack({ rel: '艺人丁/单曲原版/01 独唱曲.wav', title: '独唱曲', artist: '艺人丁', album: '单曲原版', scanTech: wavTech });
  const collidingOnlineWhole = addTrack({ rel: '艺人丁/撞名独整轨1/在线同名.wav', title: '在线同名', artist: '艺人丁', album: '撞名独整轨1', scanTech: wav48Tech, govRole: 'whole_disc_master' });
  const collidingLocalWhole = addTrack({ rel: '艺人丁/撞名独整轨2/独唱曲.wav', title: '独唱曲', artist: '艺人丁', album: '单曲原版', scanTech: wav48Tech, govRole: 'whole_disc_master' });

  const recOnlineOnly = computeRecordingIdentity({ title: '在线同名', artists: ['艺人丁'], durationMs: 200_000 });
  const recSingleLocal = computeRecordingIdentity({ title: '独唱曲', artists: ['艺人丁'], album: '单曲原版', durationMs: 200_000 });
  const heartsRef: { items: MousaHeartPlaylistEntry[] } = {
    items: [
      {
        recording: {
          recordingId: recOnlineOnly.recordingId,
          workKey: recOnlineOnly.workKey,
          title: '在线同名',
          artists: ['艺人丁'],
          album: '在线辑',
          durationMs: 200_000,
          sources: [{ sourceKind: 'netease', sourceEntityId: 'ne-999', playable: true }],
        },
        sources: [{ sourceKind: 'netease', sourceEntityId: 'ne-999', likedAt: 1700000001000 }],
        firstObservedAt: 1700000001000,
        updatedAt: 1700000001000,
      } as unknown as MousaHeartPlaylistEntry,
      {
        recording: {
          recordingId: recSingleLocal.recordingId,
          workKey: recSingleLocal.workKey,
          title: '独唱曲',
          artists: ['艺人丁'],
          album: '单曲原版',
          durationMs: 200_000,
          sources: [{ sourceKind: 'local', sourceEntityId: singleLocal.tid, trackId: singleLocal.tid, playable: true }],
        },
        sources: [{ sourceKind: 'local', sourceEntityId: singleLocal.tid, likedAt: 1700000002000 }],
        firstObservedAt: 1700000002000,
        updatedAt: 1700000002000,
      } as unknown as MousaHeartPlaylistEntry,
    ],
  };

  const srv = await startSyntheticOneServer({
    rootDir,
    dataDir,
    datasetId,
    heartsRef,
    loudnessByUuid: new Map(),
  });
  try {
    // Cold-path check BEFORE CompactCatalogIndex is built (directly exercises indexed SQL `hasNonWholeSiblingInDir`!)
    const coldBackupMeta = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(backupSameDir.tid)}/meta`, { headers: srv.authHeaders });
    assert.equal(coldBackupMeta.status, 409);
    assert.equal(coldBackupMeta.json.code, 'ORIGINAL_NOT_ELIGIBLE');
    const coldParentBackupMeta = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(backupParentDir.tid)}/meta`, { headers: srv.authHeaders });
    assert.equal(coldParentBackupMeta.status, 409);
    const coldAdpcmMeta = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(ineligAdpcm.tid)}/meta`, { headers: srv.authHeaders });
    assert.equal(coldAdpcmMeta.status, 409);
    const coldSoloMeta = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(standaloneWav.tid)}/meta`, { headers: srv.authHeaders });
    assert.equal(coldSoloMeta.status, 200);
    assert.equal(coldSoloMeta.json.byteSize, soloWavBytes.byteLength);

    const delta = await httpsReq(srv.baseUrl, '/mobile/v1/one/catalog/delta?limit=100', { headers: srv.authHeaders });
    assert.equal(delta.status, 200);
    const visibleUuids = new Set<string>(delta.json.upserts.map((u: any) => u.localTrackUuid));

    // Exact expected visible set = 5 normal splits + 5 eligible standalone whole-disc = 10 tracks!
    const expectedVisible = [
      splitA1.tid, splitA2.tid, splitB1.tid, splitC1.tid, singleLocal.tid,
      standaloneC2.tid, standaloneWav.tid, standaloneFlac.tid, collidingOnlineWhole.tid, collidingLocalWhole.tid,
    ];
    const expectedHidden = [
      backupSameDir.tid, backupParentDir.tid,
      ineligApe.tid, ineligDsf.tid, ineligAdpcm.tid, ineligIso.tid, ineligSuppressed.tid, ineligMissing.tid,
    ];
    assert.equal(delta.json.totalInSnapshot, expectedVisible.length);
    for (const id of expectedVisible) assert.ok(visibleUuids.has(id), `expected visible: ${id}`);
    for (const id of expectedHidden) assert.ok(!visibleUuids.has(id), `must be hidden: ${id}`);

    // Verify true backup in same dir: album has trackCount=2, direct originals/meta fails closed 409 ORIGINAL_NOT_ELIGIBLE
    const entryA1 = delta.json.upserts.find((u: any) => u.localTrackUuid === splitA1.tid);
    const albumA = await httpsReq(srv.baseUrl, `/mobile/v1/one/albums/${encodeURIComponent(entryA1.albumId)}`, { headers: srv.authHeaders });
    assert.equal(albumA.status, 200);
    assert.equal(albumA.json.album.trackCount, 2);

    const backupMeta = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(backupSameDir.tid)}/meta`, { headers: srv.authHeaders });
    assert.equal(backupMeta.status, 409);
    assert.equal(backupMeta.json.code, 'ORIGINAL_NOT_ELIGIBLE');
    assert.equal(backupMeta.json.detail.reason, 'source_unavailable');

    // Ineligible standalone ADPCM WAV / APE / DSF direct meta MUST also fail closed 409
    for (const badId of [ineligApe.tid, ineligDsf.tid, ineligAdpcm.tid, ineligIso.tid, ineligSuppressed.tid, ineligMissing.tid]) {
      const r = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(badId)}/meta`, { headers: srv.authHeaders });
      assert.equal(r.status, 409, `ineligible standalone ${badId} must fail closed 409`);
      assert.equal(r.json.code, 'ORIGINAL_NOT_ELIGIBLE');
    }

    // Protected standalone WAV: governed metadata applied, recordingId === null, bit-for-bit downloadable (200 & 206), sendable via inbox/send & playlists/follow!
    const entrySoloWav = delta.json.upserts.find((u: any) => u.localTrackUuid === standaloneWav.tid);
    assert.equal(entrySoloWav.title, '治理整轨标题');
    assert.deepEqual(entrySoloWav.artists, ['艺人乙']);
    assert.equal(entrySoloWav.album, '独整轨治理专辑');
    assert.equal(entrySoloWav.year, 1998);
    assert.equal(entrySoloWav.recordingId, null);
    assert.equal(entrySoloWav.originalEligible, true);

    const soloMeta = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entrySoloWav.trackId)}/meta`, { headers: srv.authHeaders });
    assert.equal(soloMeta.status, 200);
    assert.equal(soloMeta.json.byteSize, soloWavBytes.byteLength);
    assert.equal(soloMeta.json.sha256, createHash('sha256').update(soloWavBytes).digest('hex'));
    const soloFile = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entrySoloWav.trackId)}/file`, { headers: srv.authHeaders });
    assert.equal(soloFile.status, 200);
    assert.equal(Buffer.compare(soloFile.body, soloWavBytes), 0);
    const soloRange = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entrySoloWav.trackId)}/file`, {
      headers: { ...srv.authHeaders, range: 'bytes=100-199' },
    });
    assert.equal(soloRange.status, 206);
    assert.equal(Buffer.compare(soloRange.body, soloWavBytes.subarray(100, 200)), 0);

    // Protected standalone FLAC also downloads bit-for-bit
    const entrySoloFlac = delta.json.upserts.find((u: any) => u.localTrackUuid === standaloneFlac.tid);
    assert.equal(entrySoloFlac.recordingId, null);
    const flacFile = await httpsReq(srv.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(entrySoloFlac.trackId)}/file`, { headers: srv.authHeaders });
    assert.equal(flacFile.status, 200);
    assert.equal(Buffer.compare(flacFile.body, soloFlacBytes), 0);

    // Search finds protected standalone WAV by governed title, does NOT find true backups or ineligible standalone tracks
    const searchGov = await httpsReq(srv.baseUrl, '/mobile/v1/one/search?q=%E6%B2%BB%E7%90%86%E6%95%B4%E8%BD%A8', { headers: srv.authHeaders });
    assert.equal(searchGov.status, 200);
    assert.equal(searchGov.json.tracks.total, 1);
    assert.equal(searchGov.json.tracks.items[0].trackId, entrySoloWav.trackId);
    const searchBad = await httpsReq(srv.baseUrl, '/mobile/v1/one/search?q=%E6%97%A0%E8%B5%84%E6%A0%BC', { headers: srv.authHeaders });
    assert.equal(searchBad.status, 200);
    assert.equal(searchBad.json.tracks.total, 0);

    // Send standalone WAV manually & follow explicit trackId playlist -> succeeds!
    const sendSolo = await httpsReq(srv.baseUrl, '/mobile/v1/one/inbox/send', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `send-solo-${randomUUID()}` },
      body: { items: [{ trackId: entrySoloWav.trackId, versionId: entrySoloWav.versionId, contentRevision: entrySoloWav.contentRevision }] },
    });
    assert.equal(sendSolo.status, 200);
    assert.equal(sendSolo.json.accepted.length, 1);

    // Anti-substitution ("同录音不得误替"):
    const home = await httpsReq(srv.baseUrl, '/mobile/v1/one/home', { headers: srv.authHeaders });
    assert.equal(home.status, 200);
    const onlineHeart = home.json.hearts.items.find((h: any) => h.recordingId === recOnlineOnly.recordingId);
    assert.equal(onlineHeart.resolutionState, 'online_only');
    assert.equal(onlineHeart.editionCount, 1);
    const localHeart = home.json.hearts.items.find((h: any) => h.recordingId === recSingleLocal.recordingId);
    assert.equal(localHeart.resolutionState, 'resolved_original');
    assert.equal(localHeart.editionCount, 1);
    assert.equal(localHeart.selectedEdition.trackId, delta.json.upserts.find((u: any) => u.localTrackUuid === singleLocal.tid).trackId);

    // Attempting to bind colliding standalone whole-disc track via hearts/edition-preference, hearts/set, or conflicts/resolve MUST reject 400!
    const entryColliding = delta.json.upserts.find((u: any) => u.localTrackUuid === collidingLocalWhole.tid);
    assert.equal(entryColliding.recordingId, null);

    const badPref = await httpsReq(srv.baseUrl, '/mobile/v1/one/hearts/edition-preference', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `bad-pref-${randomUUID()}` },
      body: { recordingId: recSingleLocal.recordingId, trackId: entryColliding.trackId },
    });
    assert.equal(badPref.status, 400);
    assert.equal(badPref.json.detail.reason, 'standalone_whole_disc_cannot_substitute_recording');

    const badHeartSet = await httpsReq(srv.baseUrl, '/mobile/v1/one/hearts/set', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `bad-heart-${randomUUID()}` },
      body: { trackId: entryColliding.trackId, liked: true },
    });
    assert.equal(badHeartSet.status, 400);
    assert.equal(badHeartSet.json.detail.reason, 'standalone_whole_disc_cannot_bind_recording');

    const scope = { datasetId, memberId: owner, deviceId: srv.deviceId, deviceEpoch: srv.deviceEpoch };
    const openConflict = srv.store.upsertOpenEditionConflict(scope, {
      playlistId: 'pl-x',
      playlistTitle: 'Test',
      recordingId: recSingleLocal.recordingId,
      candidateTrackIds: [entryColliding.trackId],
    });
    const badConflictResolve = await httpsReq(srv.baseUrl, '/mobile/v1/one/conflicts/resolve', {
      method: 'POST',
      headers: { ...srv.authHeaders, 'idempotency-key': `bad-conf-${randomUUID()}` },
      body: { conflictId: openConflict.conflictId, resolution: 'select_edition', selectedTrackId: entryColliding.trackId },
    });
    assert.equal(badConflictResolve.status, 400);
    assert.equal(badConflictResolve.json.detail.reason, 'recording_mismatch');
    assert.equal(srv.store.getConflict(datasetId, owner, openConflict.conflictId)?.status, 'open');

    // Incremental delta when a split track arrives inside formerly standalone `艺人乙/独整轨WAV/`:
    // FullDisc.wav MUST automatically be demoted to true backup and emitted as a tombstone!
    const cursorBeforeSplit = delta.json.nextCursor as string;
    writeFileSync(path.join(libDir, '艺人乙/独整轨WAV/01 新拆首曲.wav'), pcmWav);
    const newSplit = addTrack({ rel: '艺人乙/独整轨WAV/01 新拆首曲.wav', title: '新拆首曲', artist: '艺人乙', album: '独整轨治理专辑', scanTech: wavTech });
    insertLedgerRow(db, {
      command_id: randomUUID(), fingerprint: '3'.repeat(64), operation: 'create-track',
      request: JSON.stringify({ assetId: newSplit.aid }), result: JSON.stringify({ id: newSplit.tid, assetId: newSplit.aid }),
      created_at: new Date().toISOString(),
    });
    const incDelta = await httpsReq(srv.baseUrl, `/mobile/v1/one/catalog/delta?sinceCursor=${encodeURIComponent(cursorBeforeSplit)}`, { headers: srv.authHeaders });
    assert.equal(incDelta.status, 200);
    assert.ok(incDelta.json.upserts.some((u: any) => u.localTrackUuid === newSplit.tid));
    assert.ok(incDelta.json.tombstones.includes(entrySoloWav.trackId), 'demoted whole_disc_master must emit exact tombstone');
  } finally {
    await srv.close();
    db.close();
    gov.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('MO706-C25 ④ 规模隔离验证（12,000 活跃 + 4,000 两停用库 + 500 真备份 + 25 合格单独整轨 + 15 无资格单独整轨）', async () => {
  const rootDir = makeTempDir('c25-scale');
  const dataDir = path.join(rootDir, 'data');
  const libActive = path.join(rootDir, 'active');
  const libDis1 = path.join(rootDir, 'dis1');
  const libDis2 = path.join(rootDir, 'dis2');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(libActive, { recursive: true });
  mkdirSync(libDis1, { recursive: true });
  mkdirSync(libDis2, { recursive: true });

  const datasetId = randomUUID();
  const { db, gov } = initCatalogAndGovernanceDbs(dataDir);
  const srcAct = randomUUID();
  const srcD1 = randomUUID();
  const srcD2 = randomUUID();
  const rootAct = randomUUID();
  const rootD1 = randomUUID();
  const rootD2 = randomUUID();

  db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcAct, JSON.stringify({ id: srcAct, authorized: true, path: libActive }));
  db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcD1, JSON.stringify({ id: srcD1, authorized: true, path: libDis1 }));
  db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcD2, JSON.stringify({ id: srcD2, authorized: true, path: libDis2 }));
  db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootAct, srcAct, JSON.stringify({ id: rootAct, sourceRootId: srcAct, role: 'library', revision: '1' }));
  db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootD1, srcD1, JSON.stringify({ id: rootD1, sourceRootId: srcD1, role: 'library', revision: '1' }));
  db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(rootD2, srcD2, JSON.stringify({ id: rootD2, sourceRootId: srcD2, role: 'library', revision: '1' }));

  const wavTech = JSON.stringify({ readFacts: { technical: { container: 'WAV', codec: 'PCM', lossless: true, sampleRateHz: 44100, bitsPerSample: 16, channels: 2, durationSeconds: 200 } } });
  const apeTech = JSON.stringify({ readFacts: { technical: { container: 'APE', codec: 'APE', lossless: true, sampleRateHz: 44100, bitsPerSample: 16, channels: 2, durationSeconds: 200 } } });
  const insAsset = db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)');
  const insTrack = db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)');
  const insObs = db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)');
  const insScan = db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)');
  const insGovOv = gov.prepare('INSERT INTO track_governance_overlay(track_id, role, rule_source, updated_at) VALUES(?,?,?,?)');

  const now = Date.now();
  let seq = 1;
  const nextIds = () => {
    const n = seq++;
    return {
      aid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      tid: `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      oid: `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    };
  };

  db.exec('BEGIN');
  gov.exec('BEGIN');
  // 12,000 active tracks (1,200 albums x 10 tracks)
  for (let i = 0; i < 12_000; i++) {
    const { aid, tid, oid } = nextIds();
    const artist = `活跃艺人${String(i % 200).padStart(3, '0')}`;
    const albIdx = Math.floor(i / 10);
    const rel = `${artist}/活跃专辑${String(albIdx).padStart(4, '0')}/${String((i % 10) + 1).padStart(2, '0')} 曲${i}.wav`;
    insAsset.run(aid, rootAct, srcAct, rel, JSON.stringify({ id: aid, libraryRootId: rootAct, sourceRootId: srcAct, rootRevision: '1', fileRevision: '1', locationRevision: '1' }));
    insTrack.run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: '1', segment: null }));
    insObs.run(oid, tid, JSON.stringify({ fields: { title: `曲${i}`, artist, album: `活跃专辑${String(albIdx).padStart(4, '0')}` } }));
    insScan.run(rootAct, rel, 'j', 'b', aid, tid, wavTech);
  }
  // 4,000 tracks in 2 disabled library roots (2,000 each, STILL authorized=true in source_roots!)
  for (let i = 0; i < 4_000; i++) {
    const { aid, tid, oid } = nextIds();
    const rId = i < 2_000 ? rootD1 : rootD2;
    const sId = i < 2_000 ? srcD1 : srcD2;
    const rel = `停用艺人${i % 50}/停用辑${Math.floor(i / 10)}/${i}.wav`;
    insAsset.run(aid, rId, sId, rel, JSON.stringify({ id: aid, libraryRootId: rId, sourceRootId: sId, rootRevision: '1', fileRevision: '1', locationRevision: '1' }));
    insTrack.run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: '1', segment: null }));
    insObs.run(oid, tid, JSON.stringify({ fields: { title: `停用泄漏探针${i}`, artist: `停用艺人${i % 50}`, album: `停用辑${Math.floor(i / 10)}` } }));
    insScan.run(rId, rel, 'j', 'b', aid, tid, wavTech);
  }
  // 500 true-backup whole_disc_master inside split albums 0000..0499
  for (let j = 0; j < 500; j++) {
    const { aid, tid, oid } = nextIds();
    const artist = `活跃艺人${String((j * 10) % 200).padStart(3, '0')}`;
    const rel = `${artist}/活跃专辑${String(j).padStart(4, '0')}/CDImage.wav`;
    insAsset.run(aid, rootAct, srcAct, rel, JSON.stringify({ id: aid, libraryRootId: rootAct, sourceRootId: srcAct, rootRevision: '1', fileRevision: '1', locationRevision: '1' }));
    insTrack.run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: '1', segment: null }));
    insObs.run(oid, tid, JSON.stringify({ fields: { title: `真备份探针${j}`, artist, album: `活跃专辑${String(j).padStart(4, '0')}` } }));
    insScan.run(rootAct, rel, 'j', 'b', aid, tid, wavTech);
    insGovOv.run(tid, 'whole_disc_master', 'cue', now);
  }
  // 25 eligible standalone whole_disc_master WAVs in 0-split dirs
  for (let j = 0; j < 25; j++) {
    const { aid, tid, oid } = nextIds();
    const rel = `独整轨艺人/独立专辑${j}/WholeDisc.wav`;
    insAsset.run(aid, rootAct, srcAct, rel, JSON.stringify({ id: aid, libraryRootId: rootAct, sourceRootId: srcAct, rootRevision: '1', fileRevision: '1', locationRevision: '1' }));
    insTrack.run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: '1', segment: null }));
    insObs.run(oid, tid, JSON.stringify({ fields: { title: `合格单独整轨${j}`, artist: '独整轨艺人', album: `独立专辑${j}` } }));
    insScan.run(rootAct, rel, 'j', 'b', aid, tid, wavTech);
    insGovOv.run(tid, 'whole_disc_master', 'cue', now);
  }
  // 15 ineligible standalone whole_disc_master APEs in 0-split dirs
  for (let j = 0; j < 15; j++) {
    const { aid, tid, oid } = nextIds();
    const rel = `无资格整轨艺人/无资格辑${j}/WholeDisc.ape`;
    insAsset.run(aid, rootAct, srcAct, rel, JSON.stringify({ id: aid, libraryRootId: rootAct, sourceRootId: srcAct, rootRevision: '1', fileRevision: '1', locationRevision: '1' }));
    insTrack.run(tid, aid, JSON.stringify({ id: tid, assetId: aid, selectionRevision: '1', segment: null }));
    insObs.run(oid, tid, JSON.stringify({ fields: { title: `无资格探针${j}`, artist: '无资格整轨艺人', album: `无资格辑${j}` } }));
    insScan.run(rootAct, rel, 'j', 'b', aid, tid, apeTech);
    insGovOv.run(tid, 'whole_disc_master', 'cue', now);
  }
  db.exec('COMMIT');
  gov.exec('COMMIT');
  gov.close();

  // Disable both rootD1 and rootD2 via real committed local-library-management-v1 batches
  const b1 = commitImportConfirmBinding(db, { datasetId, libraryId: rootD1, sourceRootId: srcD1, rootRevision: '1', name: '停用1', previousBinding: null });
  commitRemoveBinding(db, { datasetId, libraryId: rootD1, sourceRootId: srcD1, rootRevision: '1', name: '停用1', previousBinding: b1 });
  commitRemoveBinding(db, { datasetId, libraryId: rootD2, sourceRootId: srcD2, rootRevision: '1', name: '停用2', previousBinding: null });
  db.close();

  const port = createDesktopMobileOnePort({
    getDataDirectory: () => dataDir,
    listHearts: async () => ({ total: 0, items: [] }) as any,
    toggleHeart: async () => { throw new Error('unused'); },
    getTrackLoudness: async () => ({ found: false }) as any,
  });

  try {
    const ac = new AbortController();
    const t0 = performance.now();
    const delta1 = await port.listCatalogDelta!(datasetId, { sinceLedgerRowId: null, offset: 0, limit: 200, includeUnavailable: false }, ac.signal);
    const coldMs = performance.now() - t0;
    assert.equal(delta1.totalInSnapshot, 12_025);

    const t1 = performance.now();
    const libRev = await port.getLibraryRevision(datasetId);
    const sDisabled = await port.searchLocalCatalogPage!(datasetId, {
      query: '停用泄漏探针', catalogRevision: `cat:${libRev}`, includeUnavailable: true, types: 'all',
      trackOffset: 0, trackLimit: 20, albumOffset: 0, albumLimit: 10, artistOffset: 0, artistLimit: 10,
    }, ac.signal);
    const sBackup = await port.searchLocalCatalogPage!(datasetId, {
      query: '真备份探针', catalogRevision: `cat:${libRev}`, includeUnavailable: true, types: 'all',
      trackOffset: 0, trackLimit: 20, albumOffset: 0, albumLimit: 10, artistOffset: 0, artistLimit: 10,
    }, ac.signal);
    const sInelig = await port.searchLocalCatalogPage!(datasetId, {
      query: '无资格探针', catalogRevision: `cat:${libRev}`, includeUnavailable: true, types: 'all',
      trackOffset: 0, trackLimit: 20, albumOffset: 0, albumLimit: 10, artistOffset: 0, artistLimit: 10,
    }, ac.signal);
    const sStandalone = await port.searchLocalCatalogPage!(datasetId, {
      query: '合格单独整轨', catalogRevision: `cat:${libRev}`, includeUnavailable: false, types: 'all',
      trackOffset: 0, trackLimit: 50, albumOffset: 0, albumLimit: 10, artistOffset: 0, artistLimit: 10,
    }, ac.signal);
    const warmMs = performance.now() - t1;

    assert.equal(sDisabled.totalTracks, 0);
    assert.equal(sBackup.totalTracks, 0);
    assert.equal(sInelig.totalTracks, 0);
    assert.equal(sStandalone.totalTracks, 25);
    assert.ok(sStandalone.tracks.every((t) => t.recordingId === null));
    assert.ok(coldMs < 10_000, `cold index build took too long: ${coldMs.toFixed(1)}ms`);
    assert.ok(warmMs < 2_000, `warm searches took too long: ${warmMs.toFixed(1)}ms`);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
