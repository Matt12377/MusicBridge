import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMobileAuthCrypto } from '../../../packages/bridge-core/src/mobile/auth-crypto.js';
import { createMobileAuthService } from '../../../packages/bridge-core/src/mobile/auth-service.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  MobileAuthPersistenceError,
  MobileServiceError,
  type Mobile001Backend,
  type MobileAuthPersistence,
  type MobileAuthService,
  type MobilePrincipal,
  type MobileSealedState,
} from '../../../packages/bridge-core/src/mobile/types.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend, type MobileOnePort } from '../src/main/mobile-one-backend.js';

function createSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'tls.key');
  const certPath = path.join(dir, 'tls.crt');
  const cfgPath = path.join(dir, 'tls.cnf');
  writeFileSync(
    cfgPath,
    [
      '[req]',
      'prompt = no',
      'distinguished_name = dn',
      'x509_extensions = ext',
      '[dn]',
      'CN = 127.0.0.1',
      '[ext]',
      'subjectAltName = IP:127.0.0.1,DNS:localhost',
      'basicConstraints = CA:FALSE',
      'keyUsage = digitalSignature,keyEncipherment',
      'extendedKeyUsage = serverAuth',
    ].join('\n'),
    'utf8',
  );
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-sha256',
    '-days',
    '2',
    '-nodes',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-config',
    cfgPath,
  ]);
  return {
    key: readFileSync(keyPath, 'utf8'),
    cert: readFileSync(certPath, 'utf8'),
  };
}

function httpsJsonRequest(
  baseUrl: string,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; json: () => Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: options.headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: () => JSON.parse(text) as Record<string, unknown>,
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function createInMemoryAuthPersistence(datasetId: string): {
  persistence: MobileAuthPersistence;
  setTransientReadFailure(fail: boolean): void;
} {
  let stored: MobileSealedState = { kind: 'missing', datasetId, revision: 0 };
  let failReads = false;
  return {
    setTransientReadFailure(fail: boolean) {
      failReads = fail;
    },
    persistence: {
      async load(requestedDatasetId: string): Promise<MobileSealedState> {
        if (failReads) {
          throw new MobileAuthPersistenceError('not-sent');
        }
        assert.equal(requestedDatasetId, datasetId);
        return stored;
      },
      async save(request) {
        if (request.datasetId !== datasetId) {
          throw new MobileServiceError(409, 'SOURCE_CHANGED');
        }
        const currentRev = stored.kind === 'sealed' ? stored.revision : 0;
        if (request.expectedRevision !== currentRev) {
          return { kind: 'conflict', datasetId, currentRevision: currentRev };
        }
        const nextRev = currentRev + 1;
        stored = {
          kind: 'sealed',
          datasetId,
          revision: nextRev,
          commitId: request.commitId,
          sealed: new Uint8Array(request.sealed),
        };
        return { kind: 'saved', datasetId, revision: nextRev, commitId: request.commitId };
      },
    },
  };
}

function createRealOneAuthFixture(t: test.TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-one-auth-rot-'));
  const serverId = `srv:${randomUUID()}`;
  const datasetId = randomUUID();
  let clockMs = Date.parse('2026-12-21T14:20:00.000Z');

  const family = new FamilyDirectory(dir);
  family.inventory([]);
  const { persistence, setTransientReadFailure } = createInMemoryAuthPersistence(datasetId);
  const auth = createMobileAuthService({
    persistence,
    crypto: createMobileAuthCrypto(randomBytes(32)),
    serverId,
    datasetId,
    displayName: 'Auth Rotation Test Mac',
    environment: 'development',
    now: () => clockMs,
    onPairedDevices: (items) => family.inventory(items),
  });

  const store = new OneSyncStore(path.join(dir, 'one-sync.sqlite'));

  let inFlightHook: (() => Promise<void> | void) | null = null;
  const port: MobileOnePort = {
    async prepareMember() {
      const hook = inFlightHook;
      inFlightHook = null;
      if (hook) await hook();
    },
    async getLibraryRevision() {
      const hook = inFlightHook;
      inFlightHook = null;
      if (hook) await hook();
      return 'rev-auth-rot';
    },
    async findTracksByIds() {
      return [];
    },
    async findTracksByTitle() {
      return [];
    },
    async findTracksByRecordingIds() {
      return new Map();
    },
    async getLoudness() {
      return { found: false };
    },
    async listMemberHearts() {
      return [];
    },
    async setMemberHeart() {
      return {
        recordingId: 'r-1',
        liked: true,
        replayed: false,
        applied: true,
        supersededByNewer: false,
        candidates: [],
      };
    },
  };

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    assertCurrent: () => {},
  });

  const legacyBackend: Mobile001Backend = {
    async dispatch() {
      const body = Buffer.from(
        JSON.stringify({
          contractVersion: '0.1.0',
          serverId,
          displayName: 'Auth Rotation Test Mac',
          environment: 'development',
        }),
      );
      return {
        status: 200,
        headers: [
          ['Content-Type', 'application/json'],
          ['Content-Length', String(body.byteLength)],
        ],
        body,
      };
    },
  };

  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls: createSelfSignedCert(dir),
    backend: legacyBackend,
    mousaOne: oneBackend,
  });

  t.after(async () => {
    await server.close();
    await auth.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    serverId,
    datasetId,
    family,
    auth,
    store,
    server,
    setTransientReadFailure,
    advanceClock(ms: number) {
      clockMs += ms;
    },
    setNextInFlightHook(fn: (() => Promise<void> | void) | null) {
      inFlightHook = fn;
    },
  };
}

test('One backend: concurrent /auth/refresh rotation and mid-flight expiry return 401 UNAUTHORIZED (not 403 DEVICE_REVOKED)', async (t) => {
  const f = createRealOneAuthFixture(t);
  const running = await f.server.start();

  // Pair a Mousa One device and bind it to owner at epoch 1
  const permit = await f.auth.issuePairing();
  const installationId = `inst-${randomUUID()}`;
  const tokens1 = await f.auth.claim(
    { pairingSecret: permit.pairingSecret, deviceName: 'ZX706-Test', installationId },
    `claim-${randomUUID()}`,
  );
  f.family.bind(tokens1.deviceId, 1, owner);

  // Legacy iOS /mobile/v1/server remains 200 OK
  const legacyServer = await httpsJsonRequest(running.baseUrl, '/mobile/v1/server');
  assert.equal(legacyServer.status, 200);
  assert.equal(legacyServer.json().contractVersion, '0.1.0');

  // 1) Concurrent /auth/refresh while /mobile/v1/one/capabilities is in-flight before beforeSend()
  const rotated: {
    tokens2?: Awaited<ReturnType<MobileAuthService['refresh']>>;
    tokens3?: Awaited<ReturnType<MobileAuthService['refresh']>>;
  } = {};
  f.setNextInFlightHook(async () => {
    f.advanceClock(1000);
    rotated.tokens2 = await f.auth.refresh(
      { refreshToken: tokens1.refreshToken },
      `refresh-cap-${randomUUID()}`,
    );
  });
  const capDuringRefresh = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: `Bearer ${tokens1.accessToken}` },
  });
  assert.equal(capDuringRefresh.status, 401, 'concurrent refresh rotation must return 401, NEVER 403 DEVICE_REVOKED');
  assert.equal(capDuringRefresh.json().code, 'UNAUTHORIZED');
  assert.equal(capDuringRefresh.json().retryable, true);
  assert.ok(rotated.tokens2, 'refresh must have completed cleanly');
  const tokens2 = rotated.tokens2;

  // Retrying /capabilities with the newly rotated token succeeds immediately with 200 OK
  const capRetry = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: `Bearer ${tokens2.accessToken}` },
  });
  assert.equal(capRetry.status, 200);
  assert.equal((capRetry.json().member as { bound?: boolean }).bound, true);

  // 2) Concurrent /auth/refresh while a bound route (/mobile/v1/one/inbox) is in-flight before beforeSend()
  f.setNextInFlightHook(async () => {
    f.advanceClock(1000);
    rotated.tokens3 = await f.auth.refresh(
      { refreshToken: tokens2.refreshToken },
      `refresh-inbox-${randomUUID()}`,
    );
  });
  const inboxDuringRefresh = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: `Bearer ${tokens2.accessToken}` },
  });
  assert.equal(inboxDuringRefresh.status, 401, 'bound route during concurrent refresh must return 401, NEVER 403');
  assert.equal(inboxDuringRefresh.json().code, 'UNAUTHORIZED');
  assert.equal(inboxDuringRefresh.json().retryable, true);
  assert.ok(rotated.tokens3);
  const tokens3 = rotated.tokens3;

  // Retrying /inbox with rotated token succeeds immediately with 200 OK
  const inboxRetry = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: `Bearer ${tokens3.accessToken}` },
  });
  assert.equal(inboxRetry.status, 200);

  // 3) Mid-flight access token expiry (> 15m ACCESS_MS) while device is still live & unrevoked -> 401 UNAUTHORIZED
  f.setNextInFlightHook(() => {
    f.advanceClock(905_000);
  });
  const expiredMidFlight = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: `Bearer ${tokens3.accessToken}` },
  });
  assert.equal(expiredMidFlight.status, 401, 'mid-flight access expiry must return 401, NEVER 403 DEVICE_REVOKED');
  assert.equal(expiredMidFlight.json().code, 'UNAUTHORIZED');
  assert.equal(expiredMidFlight.json().retryable, true);

  // Device can still refresh & continue normally (pairing is untouched at epoch 1)
  const tokens4 = await f.auth.refresh(
    { refreshToken: tokens3.refreshToken },
    `refresh-after-expiry-${randomUUID()}`,
  );
  const inboxAfterRefresh = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: `Bearer ${tokens4.accessToken}` },
  });
  assert.equal(inboxAfterRefresh.status, 200);
});

test('One backend: genuine revokeDevice and re-pair epoch bump strictly fail closed with 403 DEVICE_REVOKED', async (t) => {
  const f = createRealOneAuthFixture(t);
  const running = await f.server.start();

  // Device A: genuinely revoked mid-flight
  const permitA = await f.auth.issuePairing();
  const tokensA = await f.auth.claim(
    { pairingSecret: permitA.pairingSecret, deviceName: 'ZX706-Revoke', installationId: `inst-${randomUUID()}` },
    `claim-a-${randomUUID()}`,
  );
  f.family.bind(tokensA.deviceId, 1, owner);

  f.setNextInFlightHook(async () => {
    f.advanceClock(1000);
    await f.auth.revokeDevice(tokensA.deviceId);
  });
  const revokedMidFlight = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: `Bearer ${tokensA.accessToken}` },
  });
  assert.equal(revokedMidFlight.status, 403);
  assert.equal(revokedMidFlight.json().code, 'DEVICE_REVOKED');
  assert.equal(revokedMidFlight.json().retryable, false);

  // Device B: re-paired (same installationId bumps deviceEpoch 1 -> 2) mid-flight
  const permitB1 = await f.auth.issuePairing();
  const instB = `inst-${randomUUID()}`;
  const tokensB1 = await f.auth.claim(
    { pairingSecret: permitB1.pairingSecret, deviceName: 'ZX706-Repair', installationId: instB },
    `claim-b1-${randomUUID()}`,
  );
  f.family.bind(tokensB1.deviceId, 1, owner);
  const permitB2 = await f.auth.issuePairing();

  f.setNextInFlightHook(async () => {
    f.advanceClock(1000);
    await f.auth.claim(
      { pairingSecret: permitB2.pairingSecret, deviceName: 'ZX706-Repair', installationId: instB },
      `claim-b2-${randomUUID()}`,
    );
  });
  const epochBumpedMidFlight = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: `Bearer ${tokensB1.accessToken}` },
  });
  assert.equal(epochBumpedMidFlight.status, 403);
  assert.equal(epochBumpedMidFlight.json().code, 'DEVICE_REVOKED');
  assert.equal(epochBumpedMidFlight.json().retryable, false);
});

test('One backend: transient 503 BUSY and graceful auth close return 503 BUSY (never 403 DEVICE_REVOKED)', async (t) => {
  const f = createRealOneAuthFixture(t);
  const running = await f.server.start();

  const permit = await f.auth.issuePairing();
  const tokens = await f.auth.claim(
    { pairingSecret: permit.pairingSecret, deviceName: 'ZX706-Busy', installationId: `inst-${randomUUID()}` },
    `claim-busy-${randomUUID()}`,
  );
  f.family.bind(tokens.deviceId, 1, owner);

  // 1) Transient auth storage 503 during beforeSend() -> 503 BUSY (retryable: true), NOT 403 DEVICE_REVOKED
  f.setNextInFlightHook(() => {
    f.setTransientReadFailure(true);
  });
  const busyBeforeSend = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: `Bearer ${tokens.accessToken}` },
  });
  assert.equal(busyBeforeSend.status, 503);
  assert.equal(busyBeforeSend.json().code, 'BUSY');
  assert.equal(busyBeforeSend.json().retryable, true);

  // 2) Transient auth storage 503 at authenticate entry -> 503 BUSY (retryable: true), NOT 401/403
  const busyAtEntry = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: `Bearer ${tokens.accessToken}` },
  });
  assert.equal(busyAtEntry.status, 503);
  assert.equal(busyAtEntry.json().code, 'BUSY');
  assert.equal(busyAtEntry.json().retryable, true);

  // Storage recovers -> request succeeds cleanly with 200 OK
  f.setTransientReadFailure(false);
  const recovered = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: `Bearer ${tokens.accessToken}` },
  });
  assert.equal(recovered.status, 200);

  // 3) Graceful auth.close() while in-flight before beforeSend() -> 503 BUSY, NOT 403 DEVICE_REVOKED
  f.setNextInFlightHook(async () => {
    await f.auth.close();
  });
  const closingMidFlight = await httpsJsonRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: `Bearer ${tokens.accessToken}` },
  });
  assert.equal(closingMidFlight.status, 503);
  assert.equal(closingMidFlight.json().code, 'BUSY');
  assert.equal(closingMidFlight.json().retryable, true);
});

test('One backend: assertDeviceCurrent transient 503 after 401 assertCurrent returns 503 BUSY (never 403)', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-one-auth-dev503-'));
  const datasetId = randomUUID();
  const serverId = `srv:${randomUUID()}`;
  const deviceId = `dev:${randomUUID()}`;
  const family = new FamilyDirectory(dir);
  family.inventory([]);
  family.inventory([{ deviceId, deviceEpoch: 1, deviceName: 'ZX706', revoked: false }]);
  family.bind(deviceId, 1, owner);
  const store = new OneSyncStore(path.join(dir, 'one-sync.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const principal: MobilePrincipal = {
    serverId,
    datasetId,
    accountDomain: `local:${datasetId}`,
    deviceId,
    deviceEpoch: 1,
    generation: 1,
    accessTokenHash: '0'.repeat(64),
    accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  };

  const backend = createMobileOneBackend({
    auth: {
      async authenticate() {
        return principal;
      },
      async assertCurrent() {
        throw new MobileServiceError(401, 'UNAUTHORIZED');
      },
      async assertDeviceCurrent() {
        throw new MobileServiceError(503, 'BUSY', true, 1500);
      },
    },
    family,
    store,
    port: {
      async getLibraryRevision() { return 'rev-1'; },
      async findTracksByIds() { return []; },
      async findTracksByTitle() { return []; },
      async findTracksByRecordingIds() { return new Map(); },
      async getLoudness() { return { found: false }; },
      async listMemberHearts() { return []; },
      async setMemberHeart() {
        return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
      },
    },
    assertCurrent: () => {},
  });

  const reply = await backend.dispatch({
    method: 'GET',
    path: '/mobile/v1/one/capabilities',
    query: [],
    headers: [],
    body: new Uint8Array(0),
    accessToken: 'tok-live',
    signal: new AbortController().signal,
  });
  assert.equal(reply.kind, 'json');
  assert.ok(reply.beforeSend);
  await assert.rejects(
    () => reply.beforeSend!(),
    (err: unknown) => {
      const encoded = backend.encodePreSendError?.(err);
      assert.ok(encoded);
      assert.equal(encoded.status, 503);
      const parsed = JSON.parse(Buffer.from(encoded.body).toString('utf8')) as Record<string, unknown>;
      assert.equal(parsed.code, 'BUSY');
      assert.equal(parsed.retryable, true);
      return true;
    },
  );
});
