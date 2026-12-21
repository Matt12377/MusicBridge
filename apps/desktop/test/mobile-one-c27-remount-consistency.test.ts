import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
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
import {
  OneOriginalError,
  OneOriginalService,
  parseOneSourceRootIdentity,
  type OneOriginalFileDescriptor,
} from '../../../packages/bridge-core/src/mobile/one-original-service.js';
import { OneSyncStore, oneEditionItemId } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import type { Mobile001Backend, MobileAuthPersistence } from '../../../packages/bridge-core/src/mobile/types.js';
import { computeRecordingIdentity } from '../../../packages/bridge-core/src/recommendations/recording-identity.js';
import {
  authorizeSourceDirectory,
  readonlySourceCatalogFileAvailable,
  readonlySourceCatalogFileAvailableAsync,
  type RootCapability,
} from '../../../packages/bridge-core/src/recording/source-files.js';
import { createSourceRemountProof } from '../../../packages/bridge-core/src/recording/source-remount-proof.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend, type MobileOnePort } from '../src/main/mobile-one-backend.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';
import { loadOrCreateMobileIdentity } from '../src/main/mobile-tls-identity.js';

import os from 'node:os';
const APPROVED_TMP_ROOT = process.env.TMPDIR || os.tmpdir();

function makeTempDir(prefix: string): string {
  mkdirSync(APPROVED_TMP_ROOT, { recursive: true });
  const dir = path.join(APPROVED_TMP_ROOT, `${prefix}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function buildPcmWav(opts: {
  sampleRateHz?: number;
  bitsPerSample?: number;
  channels?: number;
  totalFrames?: number;
  leadingJunkBytes?: number;
  seed?: number;
}): Buffer {
  const sampleRateHz = opts.sampleRateHz ?? 44100;
  const bitsPerSample = opts.bitsPerSample ?? 16;
  const channels = opts.channels ?? 2;
  const totalFrames = opts.totalFrames ?? 44100;
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = totalFrames * blockAlign;
  const data = Buffer.alloc(dataSize);
  const seed = opts.seed ?? 0x41;
  for (let i = 0; i < dataSize; i++) data[i] = (i * 19 + seed) & 0xff;
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRateHz, 4);
  fmt.writeUInt32LE(sampleRateHz * blockAlign, 8);
  fmt.writeUInt16LE(blockAlign, 12);
  fmt.writeUInt16LE(bitsPerSample, 14);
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

function fileSignatureOf(absPath: string, overrideDev?: string): string {
  const st = lstatSync(absPath, { bigint: true });
  return [overrideDev ?? String(st.dev), st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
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
      track_id TEXT PRIMARY KEY, role TEXT, title TEXT, artist TEXT, canonical_artist TEXT,
      album TEXT, year INTEGER, rule_source TEXT, updated_at INTEGER
    );
    CREATE TABLE governance_track_source_bindings(
      track_id TEXT PRIMARY KEY, asset_id TEXT, root_id TEXT, dir TEXT, relative TEXT,
      source_role TEXT, rule_source TEXT, updated_at INTEGER
    );
    CREATE TABLE duration_cache(
      asset_id TEXT PRIMARY KEY, duration_ms INTEGER, sample_rate INTEGER, bit_depth INTEGER,
      channels INTEGER, scanned_at INTEGER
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

async function startIsolatedOneServer(input: {
  rootDir: string;
  datasetId: string;
  port: MobileOnePort;
  displayName: string;
  storeName?: string;
}) {
  const tlsKey = randomBytes(32);
  const identity = await loadOrCreateMobileIdentity({
    directory: path.join(input.rootDir, `tls-${randomUUID().slice(0, 8)}`),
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
  const famDir = path.join(input.rootDir, `fam-${randomUUID().slice(0, 8)}`);
  mkdirSync(famDir, { recursive: true });
  const family = new FamilyDirectory(famDir);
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
  const store = new OneSyncStore(path.join(input.rootDir, input.storeName ?? 'one-sync.sqlite'));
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
        return jsonReply(200, { datasetId: input.datasetId, legacyPhoneContract: 'v1' });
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
    { pairingSecret: permit.pairingSecret, installationId: `inst:${randomUUID()}`, deviceName: 'ZX706-C27' },
    randomUUID(),
  );
  family.bind(pair.deviceId, 1, owner);

  return {
    baseUrl: started.baseUrl,
    token: pair.accessToken,
    store,
    close: async () => {
      try { await server.close(); } catch { /* ignore */ }
      try { await auth.close(); } catch { /* ignore */ }
      try { store.close(); } catch { /* ignore */ }
    },
  };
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

test('MO706-C27 ① NAS 重挂未确认与 Core 一致阻断（已缓存/未缓存）、无证明改 dev 拦截、正常确认后同版无缝恢复与只读保护', async () => {
  const workDir = makeTempDir('c27-remount-core');
  const dataDir = path.join(workDir, 'data');
  const activeLib = path.join(workDir, 'active-wav-lib');
  const disabledLib = path.join(workDir, 'disabled-wav-lib');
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
    const authActive = await authorizeSourceDirectory(activeLib);
    const liveActiveCap: RootCapability = { ...authActive, id: srcActiveId, label: '合成启用WAV库' };
    const oldDev = (BigInt(liveActiveCap.dev) + 9001n).toString();
    const unconfirmedActiveCap: RootCapability = { ...liveActiveCap, dev: oldDev };

    const authDisabled = await authorizeSourceDirectory(disabledLib);
    const liveDisabledCap: RootCapability = { ...authDisabled, id: srcDisabledId, label: '合成停用WAV库' };

    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcActiveId, JSON.stringify(liveActiveCap));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootActiveId,
      srcActiveId,
      JSON.stringify({ id: rootActiveId, sourceRootId: srcActiveId, role: 'library', revision: '1' }),
    );
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcDisabledId, JSON.stringify(liveDisabledCap));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootDisabledId,
      srcDisabledId,
      JSON.stringify({ id: rootDisabledId, sourceRootId: srcDisabledId, role: 'library', revision: '1' }),
    );

    commitManagementBinding(db, {
      datasetId,
      libraryId: rootActiveId,
      sourceRootId: srcActiveId,
      rootRevision: '1',
      name: '合成启用WAV库',
      active: true,
      previousBinding: null,
    });
    const disInit = commitManagementBinding(db, {
      datasetId,
      libraryId: rootDisabledId,
      sourceRootId: srcDisabledId,
      rootRevision: '1',
      name: '合成停用WAV库',
      active: true,
      previousBinding: null,
    });
    commitManagementBinding(db, {
      datasetId,
      libraryId: rootDisabledId,
      sourceRootId: srcDisabledId,
      rootRevision: '1',
      name: '合成停用WAV库',
      active: false,
      previousBinding: disInit,
    });

    const scannedRel = 'wav/01-scanned.wav';
    const largeMetaRel = 'wav/02-large-meta.wav';
    const disabledRel = 'disabled/01-off.wav';
    const scannedAbs = path.join(activeLib, scannedRel);
    const largeMetaAbs = path.join(activeLib, largeMetaRel);
    const disabledAbs = path.join(disabledLib, disabledRel);
    mkdirSync(path.dirname(scannedAbs), { recursive: true });
    mkdirSync(path.dirname(disabledAbs), { recursive: true });

    const scannedBytes = buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100, seed: 0x11 });
    const largeMetaBytes = buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 66150, leadingJunkBytes: 20_480, seed: 0x22 });
    const disabledBytes = buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100, seed: 0x33 });
    writeFileSync(scannedAbs, scannedBytes);
    writeFileSync(largeMetaAbs, largeMetaBytes);
    writeFileSync(disabledAbs, disabledBytes);

    const liveSigScanned = fileSignatureOf(scannedAbs);
    const oldDevSigScanned = fileSignatureOf(scannedAbs, oldDev);

    const assetScanned = randomUUID();
    const trackScanned = randomUUID();
    const assetLarge = randomUUID();
    const trackLarge = randomUUID();
    const assetDisabled = randomUUID();
    const trackDisabled = randomUUID();

    db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
      assetScanned, rootActiveId, srcActiveId, scannedRel,
      JSON.stringify({ id: assetScanned, libraryRootId: rootActiveId, sourceRootId: srcActiveId, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
    );
    db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
      trackScanned, assetScanned, JSON.stringify({ id: trackScanned, assetId: assetScanned, selectionRevision: '1', segment: null }),
    );
    db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
      randomUUID(), trackScanned, JSON.stringify({ fields: { title: '重挂扫描曲', artist: '海风', album: '重挂专辑', track: '1' } }),
    );
    db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
      rootActiveId, scannedRel, 'job1', 'batch1', assetScanned, trackScanned,
      JSON.stringify({
        outcome: 'accepted',
        signature: liveSigScanned,
        readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 } },
      }),
    );

    // Un-scanned large-metadata WAV (duration_cache only, no local_scan_file_state)
    db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
      assetLarge, rootActiveId, srcActiveId, largeMetaRel,
      JSON.stringify({ id: assetLarge, libraryRootId: rootActiveId, sourceRootId: srcActiveId, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
    );
    db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
      trackLarge, assetLarge, JSON.stringify({ id: trackLarge, assetId: assetLarge, selectionRevision: '1', segment: null }),
    );
    db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
      randomUUID(), trackLarge, JSON.stringify({ fields: { title: '重挂大头曲', artist: '海风', album: '重挂专辑', track: '2' } }),
    );
    gov.prepare('INSERT INTO duration_cache VALUES(?,?,?,?,?,?)').run(assetLarge, 1500, 44100, 16, 2, Date.now());

    // Disabled library track (C25 must remain excluded)
    db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
      assetDisabled, rootDisabledId, srcDisabledId, disabledRel,
      JSON.stringify({ id: assetDisabled, libraryRootId: rootDisabledId, sourceRootId: srcDisabledId, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
    );
    db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
      trackDisabled, assetDisabled, JSON.stringify({ id: trackDisabled, assetId: assetDisabled, selectionRevision: '1', segment: null }),
    );
    db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
      randomUUID(), trackDisabled, JSON.stringify({ fields: { title: '停用库曲', artist: '海风', album: '停用辑', track: '1' } }),
    );
    db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
      rootDisabledId, disabledRel, 'job1', 'batch1', assetDisabled, trackDisabled,
      JSON.stringify({
        outcome: 'accepted',
        signature: fileSignatureOf(disabledAbs),
        readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 } },
      }),
    );

    const hScanned = makeHeartEntry({ title: '重挂扫描曲', artist: '海风', album: '重挂专辑', durationMs: 1000, trackUuid: trackScanned, trackId: trackScanned, updatedAt: 1_766_500_001_000 });
    const hLarge = makeHeartEntry({ title: '重挂大头曲', artist: '海风', album: '重挂专辑', durationMs: 1500, trackUuid: trackLarge, trackId: trackLarge, updatedAt: 1_766_500_002_000 });
    const hDisabled = makeHeartEntry({ title: '停用库曲', artist: '海风', album: '停用辑', durationMs: 1000, trackUuid: trackDisabled, trackId: trackDisabled, updatedAt: 1_766_500_003_000 });
    const hearts = [hScanned, hLarge, hDisabled];

    const makePort = () =>
      createDesktopMobileOnePort({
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

    const warmSrv = await startIsolatedOneServer({
      rootDir: workDir,
      datasetId,
      port: makePort(),
      displayName: 'Mousa C27 Warm',
      storeName: 'one-sync-warm.sqlite',
    });

    try {
      const { baseUrl, token } = warmSrv;

      // === Stage A: Consistent registration -> Core === true, One === resolved_original / 200 / 206 ===
      assert.equal(readonlySourceCatalogFileAvailable(liveActiveCap, scannedRel, liveSigScanned, 'WAVE'), true);
      assert.equal(await readonlySourceCatalogFileAvailableAsync(liveActiveCap, scannedRel, liveSigScanned, 'WAVE'), true);

      const fullA = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1', { token });
      const lightA = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
      assert.equal(fullA.status, 200);
      assert.equal(lightA.status, 200);

      const itemScannedA = fullA.json.items.find((i: any) => i.recordingId === hScanned.recording.recordingId);
      const itemLargeA = lightA.json.items.find((i: any) => i.recordingId === hLarge.recording.recordingId);
      assert.equal(itemScannedA.resolutionState, 'resolved_original');
      assert.equal(itemScannedA.edition.audio.codec, 'PCM');
      assert.equal(itemLargeA.resolutionState, 'resolved_original');
      assert.equal(itemLargeA.edition.audio.codec, 'PCM');
      assert.equal(itemLargeA.edition.audio.totalFrames, 66150);

      const baselineScanned = {
        itemId: itemScannedA.itemId as string,
        trackId: itemScannedA.trackId as string,
        versionId: itemScannedA.versionId as string,
        contentRevision: itemScannedA.contentRevision as string,
        sha256: itemScannedA.edition.original.sha256 as string,
      };
      const baselineLarge = {
        itemId: itemLargeA.itemId as string,
        trackId: itemLargeA.trackId as string,
        versionId: itemLargeA.versionId as string,
        contentRevision: itemLargeA.contentRevision as string,
      };

      const metaA = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/meta`, { token });
      assert.equal(metaA.status, 200);
      assert.equal(metaA.json.sha256, baselineScanned.sha256);
      const rangeA = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/file`, {
        token,
        headers: { range: 'bytes=0-1023' },
      });
      assert.equal(rangeA.status, 206);
      assert.deepEqual(rangeA.raw, scannedBytes.subarray(0, 1024));

      // Report verified_playable receipt BEFORE remount to prove same-version receipt preservation across remount!
      const rcptRes = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/inbox/receipts', {
        token,
        headers: { 'idempotency-key': `c27-rcpt-${randomUUID()}` },
        body: {
          itemId: baselineScanned.itemId,
          trackId: baselineScanned.trackId,
          versionId: baselineScanned.versionId,
          contentRevision: baselineScanned.contentRevision,
          state: 'verified_playable',
          receivedBytes: scannedBytes.byteLength,
          verifiedSha256: baselineScanned.sha256,
          devicePlayable: true,
        },
      });
      assert.equal(rcptRes.status, 200);

      const deltaA = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1', { token });
      assert.equal(deltaA.status, 200);
      const cursorA = deltaA.json.nextCursor as string;

      // === Stage B: Unconfirmed remount (dev = oldDev, ino unchanged, historical signature starts with oldDev) ===
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(JSON.stringify(unconfirmedActiveCap), srcActiveId);
      db.prepare('UPDATE local_scan_file_state SET data = ? WHERE root_id = ? AND relative = ?').run(
        JSON.stringify({
          outcome: 'accepted',
          signature: oldDevSigScanned,
          readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 } },
        }),
        rootActiveId,
        scannedRel,
      );
      const sourceRootBeforeChecks = (db.prepare('SELECT data FROM source_roots WHERE id = ?').get(srcActiveId) as { data: string }).data;

      // Core sync & async MUST both report false!
      assert.equal(readonlySourceCatalogFileAvailable(unconfirmedActiveCap, scannedRel, oldDevSigScanned, 'WAVE'), false);
      assert.equal(await readonlySourceCatalogFileAvailableAsync(unconfirmedActiveCap, scannedRel, oldDevSigScanned, 'WAVE'), false);

      // Warm/cached server MUST immediately agree with Core on full inbox, light inbox, home, editions, meta, and Range!
      const fullB = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1', { token });
      const lightB = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
      assert.equal(fullB.status, 200);
      assert.equal(lightB.status, 200);

      for (const page of [fullB.json.items, lightB.json.items]) {
        const sc = page.find((i: any) => i.recordingId === hScanned.recording.recordingId);
        const lg = page.find((i: any) => i.recordingId === hLarge.recording.recordingId);
        assert.equal(sc.resolutionState, 'source_unavailable');
        assert.equal(sc.edition, null);
        // Same-version identity AND prior verified_playable receipt MUST be preserved!
        assert.equal(sc.itemId, baselineScanned.itemId);
        assert.equal(sc.trackId, baselineScanned.trackId);
        assert.equal(sc.versionId, baselineScanned.versionId);
        assert.equal(sc.contentRevision, baselineScanned.contentRevision);
        assert.equal(sc.receipt.state, 'verified_playable');

        assert.equal(lg.resolutionState, 'source_unavailable');
        assert.equal(lg.edition, null);
        assert.equal(lg.itemId, baselineLarge.itemId);
        assert.equal(lg.trackId, baselineLarge.trackId);
        assert.equal(lg.versionId, baselineLarge.versionId);
        assert.equal(lg.contentRevision, baselineLarge.contentRevision);
      }

      const metaB = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/meta`, { token });
      assert.equal(metaB.status, 409);
      assert.equal(metaB.json.code, 'ORIGINAL_NOT_ELIGIBLE');
      assert.equal(metaB.json.detail.reason, 'source_unavailable');

      const rangeB = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/file`, {
        token,
        headers: { range: 'bytes=0-1023' },
      });
      assert.equal(rangeB.status, 409);
      assert.equal(rangeB.json.code, 'ORIGINAL_NOT_ELIGIBLE');
      assert.equal(rangeB.json.detail.reason, 'source_unavailable');

      const metaLargeB = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineLarge.trackId)}/meta`, { token });
      assert.equal(metaLargeB.status, 409);
      assert.equal(metaLargeB.json.detail.reason, 'source_unavailable');

      const edB = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/tracks/editions', {
        token,
        body: { trackIds: [baselineScanned.trackId, baselineLarge.trackId] },
      });
      assert.equal(edB.status, 200);
      assert.equal(edB.json.items.length, 2);
      for (const ed of edB.json.items) {
        assert.equal(ed.original.eligible, false);
        assert.equal(ed.original.ineligibleReason, 'source_unavailable');
      }

      const homeB = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/home', { token });
      assert.equal(homeB.status, 200);
      const homeScB = homeB.json.hearts.items.find((h: any) => h.recordingId === hScanned.recording.recordingId);
      assert.equal(homeScB.resolutionState, 'source_unavailable');

      // Stale delta cursor MUST expire cleanly because live root identity changed!
      const staleDelta = await httpsRequest(
        baseUrl,
        'GET',
        `/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1&sinceCursor=${encodeURIComponent(cursorA)}`,
        { token },
      );
      assert.equal(staleDelta.status, 409);
      assert.equal(staleDelta.json.code, 'CATALOG_CURSOR_EXPIRED');

      // Cold/uncached server MUST ALSO report identical unavailability (no cold-vs-warm drift!)
      const coldSrv = await startIsolatedOneServer({
        rootDir: workDir,
        datasetId,
        port: makePort(),
        displayName: 'Mousa C27 Cold',
        storeName: 'one-sync-cold.sqlite',
      });
      try {
        const coldLight = await httpsRequest(coldSrv.baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token: coldSrv.token });
        const coldFull = await httpsRequest(coldSrv.baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1', { token: coldSrv.token });
        assert.equal(coldLight.json.items.find((i: any) => i.recordingId === hScanned.recording.recordingId).resolutionState, 'source_unavailable');
        assert.equal(coldFull.json.items.find((i: any) => i.recordingId === hScanned.recording.recordingId).resolutionState, 'source_unavailable');
        const coldMeta = await httpsRequest(coldSrv.baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/meta`, { token: coldSrv.token });
        assert.equal(coldMeta.status, 409);
        assert.equal(coldMeta.json.detail.reason, 'source_unavailable');
      } finally {
        await coldSrv.close();
      }

      // One MUST NEVER auto-mutate source_roots or write to the personal library DB!
      const sourceRootAfterChecks = (db.prepare('SELECT data FROM source_roots WHERE id = ?').get(srcActiveId) as { data: string }).data;
      assert.equal(sourceRootAfterChecks, sourceRootBeforeChecks);

      // === Stage C: Unproven dev rewrite WITHOUT readonlyRemountProof (historical signature still starts with oldDev) ===
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(JSON.stringify(liveActiveCap), srcActiveId);
      assert.equal(readonlySourceCatalogFileAvailable(liveActiveCap, scannedRel, oldDevSigScanned, 'WAVE'), false);
      assert.equal(await readonlySourceCatalogFileAvailableAsync(liveActiveCap, scannedRel, oldDevSigScanned, 'WAVE'), false);

      const lightUnproven = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
      const scUnproven = lightUnproven.json.items.find((i: any) => i.recordingId === hScanned.recording.recordingId);
      assert.equal(scUnproven.resolutionState, 'source_unavailable');
      const metaUnproven = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/meta`, { token });
      assert.equal(metaUnproven.status, 409);
      assert.equal(metaUnproven.json.detail.reason, 'source_unavailable');

      // Also reject a tampered readonlyRemountProof (wrong pathSha256)
      const goodEvidence = createHash('sha256').update('c27-smb-evidence-v2').digest('hex');
      const goodMountSource = createHash('sha256').update('c27-smb-share-v2').digest('hex');
      const validProof = createSourceRemountProof(unconfirmedActiveCap, liveActiveCap, goodEvidence, goodMountSource);
      const badProofCap: RootCapability = {
        ...liveActiveCap,
        readonlyRemountProof: { ...validProof, pathSha256: '0'.repeat(64) },
      };
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(JSON.stringify(badProofCap), srcActiveId);
      assert.equal(readonlySourceCatalogFileAvailable(badProofCap, scannedRel, oldDevSigScanned, 'WAVE'), false);
      const metaBadProof = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/meta`, { token });
      assert.equal(metaBadProof.status, 409);
      assert.equal(metaBadProof.json.detail.reason, 'source_unavailable');

      // === Stage D: Normal remount confirmation (Core readonlyRemountProof v2, historical oldDev signature untouched!) ===
      const confirmedCap: RootCapability = { ...liveActiveCap, readonlyRemountProof: validProof };
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(JSON.stringify(confirmedCap), srcActiveId);

      assert.equal(readonlySourceCatalogFileAvailable(confirmedCap, scannedRel, oldDevSigScanned, 'WAVE'), true);
      assert.equal(await readonlySourceCatalogFileAvailableAsync(confirmedCap, scannedRel, oldDevSigScanned, 'WAVE'), true);

      // Warm server MUST immediately recover to resolved_original / 200 / 206 with EXACT SAME version & preserved receipt!
      const fullD = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1', { token });
      const lightD = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
      assert.equal(fullD.status, 200);
      assert.equal(lightD.status, 200);

      for (const page of [fullD.json.items, lightD.json.items]) {
        const sc = page.find((i: any) => i.recordingId === hScanned.recording.recordingId);
        const lg = page.find((i: any) => i.recordingId === hLarge.recording.recordingId);
        assert.equal(sc.resolutionState, 'resolved_original');
        assert.equal(sc.itemId, baselineScanned.itemId);
        assert.equal(sc.trackId, baselineScanned.trackId);
        assert.equal(sc.versionId, baselineScanned.versionId);
        assert.equal(sc.contentRevision, baselineScanned.contentRevision);
        assert.equal(sc.edition.audio.codec, 'PCM');
        assert.equal(sc.receipt.state, 'verified_playable');

        assert.equal(lg.resolutionState, 'resolved_original');
        assert.equal(lg.itemId, baselineLarge.itemId);
        assert.equal(lg.trackId, baselineLarge.trackId);
        assert.equal(lg.versionId, baselineLarge.versionId);
        assert.equal(lg.contentRevision, baselineLarge.contentRevision);
        assert.equal(lg.edition.audio.codec, 'PCM');
        assert.equal(lg.edition.audio.totalFrames, 66150);
      }

      const metaD = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/meta`, { token });
      assert.equal(metaD.status, 200);
      assert.equal(metaD.json.versionId, baselineScanned.versionId);
      assert.equal(metaD.json.contentRevision, baselineScanned.contentRevision);
      assert.equal(metaD.json.sha256, baselineScanned.sha256);

      const rangeD = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(baselineScanned.trackId)}/file`, {
        token,
        headers: { range: 'bytes=0-1023' },
      });
      assert.equal(rangeD.status, 206);
      assert.deepEqual(rangeD.raw, scannedBytes.subarray(0, 1024));

      // Disabled library (C25) stayed excluded & Legacy iPhone stayed 200!
      const disMeta = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(trackDisabled)}/meta`, { token });
      assert.equal(disMeta.status, 404);
      const legacySrv = await httpsRequest(baseUrl, 'GET', '/mobile/v1/server', { token });
      assert.equal(legacySrv.status, 200);
      assert.equal(legacySrv.json.displayName, 'Mousa C27 Warm');
    } finally {
      await warmSrv.close();
    }
  } finally {
    db.close();
    gov.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('MO706-C27 ② 多版本选版隔离（不自动代换在线兄弟版）、已选同版保留恢复与取件前再核（已缓存摘要不放行）', async () => {
  const workDir = makeTempDir('c27-editions-prefetch');
  const dataDir = path.join(workDir, 'data');
  const nasLib = path.join(workDir, 'nas-lib');
  const localLib = path.join(workDir, 'local-lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(nasLib, { recursive: true });
  mkdirSync(localLib, { recursive: true });

  const datasetId = randomUUID();
  const rootNas = randomUUID();
  const srcNas = randomUUID();
  const rootLocal = randomUUID();
  const srcLocal = randomUUID();
  const { db, gov } = initCatalogAndGovernanceDbs(dataDir);

  try {
    const capNasLive: RootCapability = { ...(await authorizeSourceDirectory(nasLib)), id: srcNas, label: 'NAS音乐盘' };
    const capLocalLive: RootCapability = { ...(await authorizeSourceDirectory(localLib)), id: srcLocal, label: '本机音乐盘' };
    const oldNasDev = (BigInt(capNasLive.dev) + 7777n).toString();
    const capNasUnconfirmed: RootCapability = { ...capNasLive, dev: oldNasDev };

    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcNas, JSON.stringify(capNasLive));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootNas, srcNas, JSON.stringify({ id: rootNas, sourceRootId: srcNas, role: 'library', revision: '1' }),
    );
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcLocal, JSON.stringify(capLocalLive));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootLocal, srcLocal, JSON.stringify({ id: rootLocal, sourceRootId: srcLocal, role: 'library', revision: '1' }),
    );

    const seed = (opts: {
      rootId: string;
      srcId: string;
      libDir: string;
      rel: string;
      title: string;
      album: string;
      sr: number;
      bits: number;
      seedByte: number;
    }) => {
      const abs = path.join(opts.libDir, opts.rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      const bytes = buildPcmWav({ sampleRateHz: opts.sr, bitsPerSample: opts.bits, channels: 2, totalFrames: opts.sr, seed: opts.seedByte });
      writeFileSync(abs, bytes);
      const assetId = randomUUID();
      const trackUuid = randomUUID();
      const sig = fileSignatureOf(abs);
      db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
        assetId, opts.rootId, opts.srcId, opts.rel,
        JSON.stringify({ id: assetId, libraryRootId: opts.rootId, sourceRootId: opts.srcId, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
      );
      db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
        trackUuid, assetId, JSON.stringify({ id: trackUuid, assetId, selectionRevision: '1', segment: null }),
      );
      db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
        randomUUID(), trackUuid, JSON.stringify({ fields: { title: opts.title, artist: '双版艺人', album: opts.album, track: '1' } }),
      );
      db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
        opts.rootId, opts.rel, 'job1', 'batch1', assetId, trackUuid,
        JSON.stringify({
          outcome: 'accepted',
          signature: sig,
          readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: opts.sr, channels: 2, bitsPerSample: opts.bits, durationSeconds: 1.0 } },
        }),
      );
      return { assetId, trackUuid, rel: opts.rel, abs, bytes, sig };
    };

    // Recording R1 (will be pinned to NAS Edition A); Recording R2 (unpinned: NAS Edition C + Local Edition D)
    const edA = seed({ rootId: rootNas, srcId: srcNas, libDir: nasLib, rel: 'r1/a.wav', title: '月光码头', album: 'NAS首版', sr: 44100, bits: 16, seedByte: 1 });
    const edB = seed({ rootId: rootLocal, srcId: srcLocal, libDir: localLib, rel: 'r1/b.wav', title: '月光码头', album: '本机再版', sr: 48000, bits: 24, seedByte: 2 });
    const edC = seed({ rootId: rootNas, srcId: srcNas, libDir: nasLib, rel: 'r2/c.wav', title: '星辰回响', album: 'NAS母带', sr: 96000, bits: 24, seedByte: 3 });
    const edD = seed({ rootId: rootLocal, srcId: srcLocal, libDir: localLib, rel: 'r2/d.wav', title: '星辰回响', album: '本机标准', sr: 44100, bits: 16, seedByte: 4 });

    const hR1 = makeHeartEntry({ title: '月光码头', artist: '双版艺人', album: 'NAS首版', durationMs: 1000, trackUuid: edA.trackUuid, trackId: edA.trackUuid, updatedAt: 1_766_600_001_000 });
    const hR2 = makeHeartEntry({ title: '星辰回响', artist: '双版艺人', album: 'NAS母带', durationMs: 1000, trackUuid: edC.trackUuid, trackId: edC.trackUuid, updatedAt: 1_766_600_002_000 });
    const hearts = [hR1, hR2];
    // Note: recordingId ignores album differences when title+artist+duration match!
    assert.equal(computeRecordingIdentity({ title: '月光码头', artists: ['双版艺人'], album: '本机再版', durationMs: 1000 }).recordingId, hR1.recording.recordingId);
    assert.equal(computeRecordingIdentity({ title: '星辰回响', artists: ['双版艺人'], album: '本机标准', durationMs: 1000 }).recordingId, hR2.recording.recordingId);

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

    const srv = await startIsolatedOneServer({ rootDir: workDir, datasetId, port, displayName: 'Mousa C27 Editions' });
    try {
      const { baseUrl, token, store } = srv;

      // Query editions and pin R1 -> NAS Edition A
      const edInit = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/tracks/editions', {
        token,
        body: { recordingIds: [hR1.recording.recordingId, hR2.recording.recordingId] },
      });
      assert.equal(edInit.status, 200);
      const itemA = edInit.json.items.find((e: any) => e.localTrackUuid === edA.trackUuid);
      const itemC = edInit.json.items.find((e: any) => e.localTrackUuid === edC.trackUuid);
      const itemD = edInit.json.items.find((e: any) => e.localTrackUuid === edD.trackUuid);
      assert.ok(itemA && itemC && itemD && edB);

      const pinA = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/hearts/edition-preference', {
        token,
        headers: { 'idempotency-key': `c27-pin-a-${randomUUID()}` },
        body: {
          recordingId: hR1.recording.recordingId,
          trackId: itemA.trackId,
          versionId: itemA.versionId,
          contentRevision: itemA.contentRevision,
        },
      });
      assert.equal(pinA.status, 200);
      assert.equal(pinA.json.resolutionState, 'resolved_original');

      // Warm OneOriginalService digest cache for Edition A BEFORE unconfirmed remount
      const origA = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(itemA.trackId)}/meta`, { token });
      assert.equal(origA.status, 200);

      // Now put NAS Root 1 into unconfirmed remount (oldNasDev) while Local Root 2 stays ONLINE!
      const oldSigA = fileSignatureOf(edA.abs, oldNasDev);
      const oldSigC = fileSignatureOf(edC.abs, oldNasDev);
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(JSON.stringify(capNasUnconfirmed), srcNas);
      db.prepare('UPDATE local_scan_file_state SET data = ? WHERE root_id = ? AND relative = ?').run(
        JSON.stringify({
          outcome: 'accepted',
          signature: oldSigA,
          readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 } },
        }),
        rootNas,
        edA.rel,
      );
      db.prepare('UPDATE local_scan_file_state SET data = ? WHERE root_id = ? AND relative = ?').run(
        JSON.stringify({
          outcome: 'accepted',
          signature: oldSigC,
          readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 96000, channels: 2, bitsPerSample: 24, durationSeconds: 1.0 } },
        }),
        rootNas,
        edC.rel,
      );

      const inboxLight = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
      const inboxFull = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1', { token });
      assert.equal(inboxLight.status, 200);
      assert.equal(inboxFull.status, 200);

      for (const items of [inboxLight.json.items, inboxFull.json.items]) {
        // 1. Pinned R1 -> MUST be source_unavailable with Edition A's EXACT identity (NEVER auto-switch to online Edition B!)
        const r1 = items.find((i: any) => i.recordingId === hR1.recording.recordingId);
        assert.equal(r1.resolutionState, 'source_unavailable');
        assert.equal(r1.edition, null);
        assert.equal(r1.itemId, oneEditionItemId(itemA.versionId));
        assert.equal(r1.trackId, itemA.trackId);
        assert.equal(r1.versionId, itemA.versionId);
        assert.equal(r1.contentRevision, itemA.contentRevision);

        // 2. Unpinned R2 -> MUST stay edition_selection_required (NEVER auto-pick online Edition D!)
        const r2 = items.find((i: any) => i.recordingId === hR2.recording.recordingId);
        assert.equal(r2.resolutionState, 'edition_selection_required');
        assert.equal(r2.edition, null);
        const candC = r2.candidates.find((c: any) => c.trackId === itemC.trackId);
        const candD = r2.candidates.find((c: any) => c.trackId === itemD.trackId);
        assert.ok(candC && candD);
        assert.equal(candC.original.eligible, false);
        assert.equal(candC.original.ineligibleReason, 'source_unavailable');
        assert.equal(candD.original.eligible, true);
      }

      // Trying to select unavailable Edition C while NAS remount is unconfirmed MUST fail 409 source_unavailable!
      const badPickC = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/hearts/edition-preference', {
        token,
        headers: { 'idempotency-key': `c27-pick-c-unavail-${randomUUID()}` },
        body: {
          recordingId: hR2.recording.recordingId,
          trackId: itemC.trackId,
          versionId: itemC.versionId,
          contentRevision: itemC.contentRevision,
        },
      });
      assert.equal(badPickC.status, 409);
      assert.equal(badPickC.json.code, 'ORIGINAL_NOT_ELIGIBLE');
      assert.equal(badPickC.json.detail.reason, 'source_unavailable');

      // 3. Direct pre-fetch re-verification on OneOriginalService even with cached digest + stale descriptor!
      const svc = new OneOriginalService(store);
      const staleDesc: OneOriginalFileDescriptor = {
        datasetId,
        trackId: itemA.trackId,
        localTrackUuid: edA.trackUuid,
        assetId: edA.assetId,
        versionId: itemA.versionId,
        contentRevision: itemA.contentRevision,
        fileRevision: 'f1',
        sourceRootPath: nasLib,
        relativePath: edA.rel,
        isCueSegment: false,
        audio: itemA.audio,
        durationMs: 1000,
        sourceRootIdentity: parseOneSourceRootIdentity(srcNas, capNasUnconfirmed as unknown as Record<string, unknown>),
        expectedFileSignature: oldSigA,
      };
      await assert.rejects(
        () => svc.prepareOriginalMeta(staleDesc),
        (err: unknown) => err instanceof OneOriginalError && err.status === 409 && err.detail?.reason === 'source_unavailable',
      );

      // 4. Live filesystem swap (replacing localLib directory with a different directory -> new ino, ZERO DB change!)
      const localLibBackup = `${localLib}-orig`;
      const localLibSwap = `${localLib}-swap`;
      mkdirSync(path.join(localLibSwap, 'r2'), { recursive: true });
      writeFileSync(path.join(localLibSwap, 'r2/d.wav'), edD.bytes);
      renameSync(localLib, localLibBackup);
      renameSync(localLibSwap, localLib);
      try {
        const metaSwapped = await httpsRequest(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(itemD.trackId)}/meta`, { token });
        assert.equal(metaSwapped.status, 409);
        assert.equal(metaSwapped.json.detail.reason, 'source_unavailable');
      } finally {
        renameSync(localLib, localLibSwap);
        renameSync(localLibBackup, localLib);
        rmSync(localLibSwap, { recursive: true, force: true });
      }

      // 5. Confirm NAS Root 1 remount -> pinned R1 recovers SAME Edition A, unpinned R2 can now pick Edition C!
      const proofNas = createSourceRemountProof(
        capNasUnconfirmed,
        capNasLive,
        createHash('sha256').update('nas-ev').digest('hex'),
        createHash('sha256').update('nas-share').digest('hex'),
      );
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(
        JSON.stringify({ ...capNasLive, readonlyRemountProof: proofNas }),
        srcNas,
      );

      const recoveredLight = await httpsRequest(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=32&includeCompleted=1&detail=light', { token });
      const r1Rec = recoveredLight.json.items.find((i: any) => i.recordingId === hR1.recording.recordingId);
      assert.equal(r1Rec.resolutionState, 'resolved_original');
      assert.equal(r1Rec.trackId, itemA.trackId);
      assert.equal(r1Rec.versionId, itemA.versionId);
      assert.equal(r1Rec.contentRevision, itemA.contentRevision);

      const pickCNow = await httpsRequest(baseUrl, 'POST', '/mobile/v1/one/hearts/edition-preference', {
        token,
        headers: { 'idempotency-key': `c27-pick-c-ok-${randomUUID()}` },
        body: {
          recordingId: hR2.recording.recordingId,
          trackId: itemC.trackId,
          versionId: itemC.versionId,
          contentRevision: itemC.contentRevision,
        },
      });
      assert.equal(pickCNow.status, 200);
      assert.equal(pickCNow.json.resolutionState, 'resolved_original');
    } finally {
      await srv.close();
    }
  } finally {
    db.close();
    gov.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('MO706-C27 ③ 大库轻量分页（120 首：带身份根 + 无身份字段合成根混合）重挂隔离、零响度查询与同版恢复', async () => {
  const workDir = makeTempDir('c27-bulk-compat');
  const dataDir = path.join(workDir, 'data');
  const idLib = path.join(workDir, 'with-identity-lib');
  const legacyLib = path.join(workDir, 'legacy-no-id-lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(idLib, { recursive: true });
  mkdirSync(legacyLib, { recursive: true });

  const datasetId = randomUUID();
  const rootIdA = randomUUID();
  const srcIdA = randomUUID();
  const rootIdB = randomUUID();
  const srcIdB = randomUUID();
  const { db, gov } = initCatalogAndGovernanceDbs(dataDir);

  try {
    const capALive: RootCapability = { ...(await authorizeSourceDirectory(idLib)), id: srcIdA, label: '带身份根A' };
    const oldDevA = (BigInt(capALive.dev) + 5555n).toString();
    const capAUnconfirmed: RootCapability = { ...capALive, dev: oldDevA };

    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcIdA, JSON.stringify(capALive));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootIdA, srcIdA, JSON.stringify({ id: rootIdA, sourceRootId: srcIdA, role: 'library', revision: '1' }),
    );
    // Root B intentionally omits dev/ino/label (legacy synthetic regression compatibility!)
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(srcIdB, JSON.stringify({ id: srcIdB, authorized: true, path: legacyLib }));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(
      rootIdB, srcIdB, JSON.stringify({ id: rootIdB, sourceRootId: srcIdB, role: 'library', revision: '1' }),
    );

    const wavBytes = buildPcmWav({ sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100 });
    const hearts: MousaHeartPlaylistEntry[] = [];
    const recsA = new Set<string>();
    const recsB = new Set<string>();
    const scanUpdatesA: Array<{ rel: string; oldSig: string }> = [];
    let ts = 1_766_700_000_000;

    for (let i = 0; i < 60; i++) {
      const relA = `a/track-${String(i).padStart(3, '0')}.wav`;
      const absA = path.join(idLib, relA);
      mkdirSync(path.dirname(absA), { recursive: true });
      writeFileSync(absA, wavBytes);
      const aidA = randomUUID();
      const tidA = randomUUID();
      const sigLiveA = fileSignatureOf(absA);
      scanUpdatesA.push({ rel: relA, oldSig: fileSignatureOf(absA, oldDevA) });
      db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
        aidA, rootIdA, srcIdA, relA,
        JSON.stringify({ id: aidA, libraryRootId: rootIdA, sourceRootId: srcIdA, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
      );
      db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
        tidA, aidA, JSON.stringify({ id: tidA, assetId: aidA, selectionRevision: '1', segment: null }),
      );
      db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
        randomUUID(), tidA, JSON.stringify({ fields: { title: `根A曲_${i}`, artist: '大库艺人A', album: '专辑A' } }),
      );
      db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
        rootIdA, relA, 'job1', 'batch1', aidA, tidA,
        JSON.stringify({
          outcome: 'accepted',
          signature: sigLiveA,
          readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 } },
        }),
      );
      const hA = makeHeartEntry({ title: `根A曲_${i}`, artist: '大库艺人A', album: '专辑A', durationMs: 1000, trackUuid: tidA, trackId: tidA, updatedAt: (ts += 1000) });
      hearts.push(hA);
      recsA.add(hA.recording.recordingId);

      const relB = `b/track-${String(i).padStart(3, '0')}.wav`;
      const absB = path.join(legacyLib, relB);
      mkdirSync(path.dirname(absB), { recursive: true });
      writeFileSync(absB, wavBytes);
      const aidB = randomUUID();
      const tidB = randomUUID();
      db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run(
        aidB, rootIdB, srcIdB, relB,
        JSON.stringify({ id: aidB, libraryRootId: rootIdB, sourceRootId: srcIdB, rootRevision: '1', fileRevision: 'f1', locationRevision: 'l1' }),
      );
      db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(
        tidB, aidB, JSON.stringify({ id: tidB, assetId: aidB, selectionRevision: '1', segment: null }),
      );
      db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run(
        randomUUID(), tidB, JSON.stringify({ fields: { title: `无身份根B曲_${i}`, artist: '大库艺人B', album: '专辑B' } }),
      );
      db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
        rootIdB, relB, 'job1', 'batch1', aidB, tidB,
        JSON.stringify({
          outcome: 'accepted',
          readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 } },
        }),
      );
      const hB = makeHeartEntry({ title: `无身份根B曲_${i}`, artist: '大库艺人B', album: '专辑B', durationMs: 1000, trackUuid: tidB, trackId: tidB, updatedAt: (ts += 1000) });
      hearts.push(hB);
      recsB.add(hB.recording.recordingId);
    }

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

    const srv = await startIsolatedOneServer({ rootDir: workDir, datasetId, port: spyPort, displayName: 'Mousa C27 Bulk' });
    try {
      const { baseUrl, token } = srv;
      const paginateLight = async () => {
        let cursor: string | null = null;
        const out: any[] = [];
        let pages = 0;
        do {
          const qs = cursor
            ? `/mobile/v1/one/inbox?limit=30&includeCompleted=1&detail=light&cursor=${encodeURIComponent(cursor)}`
            : '/mobile/v1/one/inbox?limit=30&includeCompleted=1&detail=light';
          const res = await httpsRequest(baseUrl, 'GET', qs, { token });
          assert.equal(res.status, 200);
          out.push(...res.json.items);
          cursor = res.json.nextCursor ?? null;
          pages += 1;
        } while (cursor);
        return { out, pages };
      };

      // Phase 1: Both roots online -> 120/120 resolved_original, 0 loudness calls, 1 catalog join across 4 pages!
      const p1 = await paginateLight();
      assert.equal(p1.pages, 4);
      assert.equal(p1.out.length, 120);
      assert.equal(loudnessCalls, 0);
      assert.equal(findByRecCalls, 1);
      assert.equal(p1.out.filter((i) => i.resolutionState === 'resolved_original' && i.edition.audio.codec === 'PCM').length, 120);
      const versionsBefore = new Map(p1.out.map((i) => [i.recordingId, `${i.trackId}|${i.versionId}|${i.contentRevision}`]));

      // Phase 2: Root A unconfirmed remount -> ONLY Root A's 60 tracks flip to source_unavailable; Root B (no identity fields) stays 60/60 resolved_original!
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(JSON.stringify(capAUnconfirmed), srcIdA);
      const updStmt = db.prepare('UPDATE local_scan_file_state SET data = ? WHERE root_id = ? AND relative = ?');
      for (const u of scanUpdatesA) {
        updStmt.run(
          JSON.stringify({
            outcome: 'accepted',
            signature: u.oldSig,
            readFacts: { technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 1.0 } },
          }),
          rootIdA,
          u.rel,
        );
      }

      const p2 = await paginateLight();
      assert.equal(p2.out.length, 120);
      assert.equal(loudnessCalls, 0);
      assert.equal(findByRecCalls, 2); // 1 refresh for the whole 4-page sweep!
      let aUnavail = 0;
      let bResolved = 0;
      for (const item of p2.out) {
        if (recsA.has(item.recordingId)) {
          assert.equal(item.resolutionState, 'source_unavailable');
          assert.equal(item.edition, null);
          assert.equal(`${item.trackId}|${item.versionId}|${item.contentRevision}`, versionsBefore.get(item.recordingId));
          aUnavail += 1;
        } else if (recsB.has(item.recordingId)) {
          assert.equal(item.resolutionState, 'resolved_original');
          assert.equal(item.edition.audio.codec, 'PCM');
          bResolved += 1;
        }
      }
      assert.equal(aUnavail, 60);
      assert.equal(bResolved, 60);

      // Phase 3: Confirm Root A remount -> all 120 recover with identical trackId/versionId/contentRevision!
      const proofA = createSourceRemountProof(
        capAUnconfirmed,
        capALive,
        createHash('sha256').update('evA').digest('hex'),
        createHash('sha256').update('shareA').digest('hex'),
      );
      db.prepare('UPDATE source_roots SET data = ? WHERE id = ?').run(
        JSON.stringify({ ...capALive, readonlyRemountProof: proofA }),
        srcIdA,
      );
      const p3 = await paginateLight();
      assert.equal(p3.out.length, 120);
      assert.equal(loudnessCalls, 0);
      assert.equal(findByRecCalls, 3);
      for (const item of p3.out) {
        assert.equal(item.resolutionState, 'resolved_original');
        assert.equal(item.edition.audio.codec, 'PCM');
        assert.equal(`${item.trackId}|${item.versionId}|${item.contentRevision}`, versionsBefore.get(item.recordingId));
      }
    } finally {
      await srv.close();
    }
  } finally {
    db.close();
    gov.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
