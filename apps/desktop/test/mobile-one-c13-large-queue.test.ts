import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_LIMITS,
  type MobileOneQueueEntryInput,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend, type MobileOnePort } from '../src/main/mobile-one-backend.js';
import { OneSyncConflictError, OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../packages/bridge-core/src/mobile/types.js';

function createTempDir(prefix: string): string {
  const storage = buildStoragePolicy();
  const tempRoot = storage.check(process.env.TMPDIR!, { mustExist: true });
  return mkdtempSync(path.join(tempRoot, prefix));
}

function generateSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'dev.key');
  const certPath = path.join(dir, 'dev.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
}

function httpsRequest(
  baseUrl: string,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; raw: Buffer; json(): any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : undefined;
    const headers: Record<string, string> = {
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) } : {}),
      ...(options.headers ?? {}),
    };
    const req = https.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, raw, json: () => JSON.parse(raw.toString('utf8')) });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeQueueEntry(prefix: string, idx: number): MobileOneQueueEntryInput {
  return {
    entryId: `${prefix}-${idx}`,
    source: 'local',
    trackId: `mt:${prefix}:${idx}`,
    versionId: `lv:${prefix}:${idx}`,
    contentRevision: `lc:${prefix}:${idx}`,
    recordingId: `rec:${prefix}:${idx}`,
    title: `曲目 ${idx}`,
    artist: '合成艺人',
    album: '全库随机专辑',
    durationMs: 180_000 + (idx % 60_000),
  };
}

function makeEmptyPort(): MobileOnePort {
  return {
    async getLibraryRevision() {
      return '1';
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
      return { recordingId: 'rec:noop', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };
}

test('MO706-C13 ① 149,750 全库固定随机轮次：capabilities 公布、分片原子提交、5,000/50,000/末窗、重启持久、不完整禁覆盖、他端与旧 iPhone 不截断及进度更新开销', async (t) => {
  const workDir = createTempDir('mb-one-c13-https-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const certDir = path.join(workDir, 'certs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(certDir, { recursive: true });
  const tls = generateSelfSignedCert(certDir);

  const datasetId = randomUUID();
  const serverId = `server:${randomUUID()}`;
  const dbPath = path.join(dataDir, 'one-sync.v1.sqlite');
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');

  const deviceOneA = randomUUID();
  const devicePhoneA = randomUUID();
  const deviceOneB = randomUUID();
  const deviceLegacyIphone = randomUUID();

  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: devicePhoneA, deviceEpoch: 1, deviceName: 'iPhone-A', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-B', revoked: false },
    { deviceId: deviceLegacyIphone, deviceEpoch: 1, deviceName: 'Legacy-iPhone-721', revoked: false },
  ]);
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  family.confirm(deviceOneB, 1, family.status(deviceOneB, 1)!.handoff!);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(devicePhoneA, 1, new Map([['model', 'iPhone18,4'], ['clientKind', 'ios']]));
  family.contact(deviceOneB, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(deviceLegacyIphone, 1, new Map([['model', 'iPhone15,2'], ['clientKind', 'ios']]));

  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: expIso }],
    ['token-phone-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devicePhoneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'hp', accessExpiresAt: expIso }],
    ['token-one-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: expIso }],
    ['token-legacy-ios', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceLegacyIphone, deviceEpoch: 1, generation: 1, accessTokenHash: 'hl', accessExpiresAt: expIso }],
  ]);
  const authService: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  let legacyRoonQueueCalls = 0;

  async function bootServer() {
    const store = new OneSyncStore(dbPath);
    const oneBackend = createMobileOneBackend({
      auth: authService,
      family,
      store,
      port: makeEmptyPort(),
      assertCurrent: () => {},
    });
    const server = createMobileHttpsServer({
      host: '127.0.0.1',
      port: 0,
      tls,
      backend: {
        async dispatch() {
          return {
            status: 404,
            headers: [['Content-Type', 'application/json; charset=utf-8']],
            body: new Uint8Array(Buffer.from(JSON.stringify({ code: 'NOT_FOUND' }), 'utf8')),
          };
        },
      },
      roonRemote: {
        async dispatch(req) {
          if (req.path === '/mobile/v1/roon/control') {
            legacyRoonQueueCalls += 1;
            const body = new Uint8Array(Buffer.from(JSON.stringify({ ok: true, legacyQueueCount: 20 }), 'utf8'));
            return {
              status: 200,
              headers: [
                ['Content-Type', 'application/json; charset=utf-8'],
                ['Content-Length', String(body.byteLength)],
              ],
              body,
            };
          }
          const body = new Uint8Array(Buffer.from(JSON.stringify({ code: 'NOT_FOUND' }), 'utf8'));
          return {
            status: 404,
            headers: [
              ['Content-Type', 'application/json; charset=utf-8'],
              ['Content-Length', String(body.byteLength)],
            ],
            body,
          };
        },
      },
      mousaOne: oneBackend,
    });
    const listening = await server.start();
    return {
      store,
      oneBackend,
      server,
      baseUrl: listening.baseUrl,
      async stop() {
        await server.close();
        oneBackend.close();
        store.close();
      },
    };
  }

  let runtime = await bootServer();
  let runtimeClosed = false;
  t.after(async () => {
    if (!runtimeClosed) {
      await runtime.stop();
    }
  });

  const authOneA = { Authorization: 'Bearer token-one-a' };
  const authPhoneA = { Authorization: 'Bearer token-phone-a' };
  const authOneB = { Authorization: 'Bearer token-one-b' };
  const authLegacyIos = { Authorization: 'Bearer token-legacy-ios' };

  // 1. capabilities 显式公布 250,000 上限与单片/单窗有界限制，且维持 one-v1.2.0 兼容
  const capRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/capabilities', { headers: authOneA });
  assert.equal(capRes.status, 200);
  const cap = capRes.json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(cap.features.longQueueRounds, true);
  assert.equal(cap.limits.maxQueueEntries, 250_000);
  assert.equal(cap.limits.maxQueueMutateBatch, 1_000);
  assert.equal(cap.limits.maxQueueWindowLimit, 200);
  assert.equal(cap.limits.maxQueuePageBytes, 512 * 1024);

  // 拒绝把上限做成单次大请求或单次大响应
  const overBatchRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-over-batch' },
    body: {
      action: 'replace_all',
      replaceStage: 'start',
      entries: Array.from({ length: 1_001 }, (_, i) => makeQueueEntry('over', i)),
    },
  });
  assert.equal(overBatchRes.status, 400);
  assert.equal(overBatchRes.json().code, 'INVALID_REQUEST');

  const overWinRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=0&limit=201', {
    headers: authOneA,
  });
  assert.equal(overWinRes.status, 400);
  assert.equal(overWinRes.json().code, 'INVALID_REQUEST');

  // 2. 先建立 3 首原队列，验证分片暂存期间原队列绝不被覆盖
  const seedRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-seed-3' },
    body: {
      action: 'replace_all',
      replaceStage: 'single',
      shuffleMode: 'off',
      repeatMode: 'off',
      currentEntryId: 'seed-1',
      positionMs: 4321,
      entries: [makeQueueEntry('seed', 0), makeQueueEntry('seed', 1), makeQueueEntry('seed', 2)],
    },
  });
  assert.equal(seedRes.status, 200);
  const seedHead = seedRes.json().head;
  assert.equal(seedHead.totalEntries, 3);
  assert.equal(seedHead.currentEntryId, 'seed-1');

  // 3. 分片暂存 149,750 首（150 片 x 1,000，末片 750）
  const TOTAL = 149_750;
  const CHUNK = 1_000;
  let stagingSessionId = '';
  const stageStartMs = Date.now();
  for (let offset = 0; offset < TOTAL; offset += CHUNK) {
    const size = Math.min(CHUNK, TOTAL - offset);
    const batch = Array.from({ length: size }, (_, i) => makeQueueEntry('full', offset + i));
    const stageRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
      method: 'POST',
      headers: { ...authOneA, 'Idempotency-Key': `c13-stage-${offset}` },
      body: {
        action: 'replace_all',
        replaceStage: offset === 0 ? 'start' : 'append',
        ...(offset === 0 ? { expectedQueueRevision: seedHead.queueRevision } : { stagingSessionId }),
        entries: batch,
      },
    });
    assert.equal(stageRes.status, 200, `stage chunk offset=${offset} failed: ${stageRes.raw.toString('utf8')}`);
    const body = stageRes.json();
    if (offset === 0) {
      stagingSessionId = body.stagingSessionId;
      assert.ok(stagingSessionId);
    }
    assert.equal(body.stagedCount, offset + size);
    assert.equal(body.head.totalEntries, 3, '提交前原队列必须保持 3 首不动');
  }
  const stageElapsedMs = Date.now() - stageStartMs;
  assert.ok(stageElapsedMs < 30_000, `149,750 暂存耗时过长: ${stageElapsedMs}ms`);

  // 4. 整份原子提交 + 固定随机轮次 + 幂等重放
  const commitKey = 'c13-commit-149750';
  const commitBody = {
    action: 'replace_all',
    replaceStage: 'commit',
    expectedQueueRevision: seedHead.queueRevision,
    stagingSessionId,
    expectedTotalEntries: TOTAL,
    confirmClear: false,
    shuffleMode: 'round',
    repeatMode: 'off',
    currentEntryId: 'full-149745',
    positionMs: 7140,
  };
  const commitRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': commitKey },
    body: commitBody,
  });
  assert.equal(commitRes.status, 200);
  const committed = commitRes.json();
  assert.equal(committed.replayed, false);
  assert.equal(committed.head.totalEntries, TOTAL);
  assert.equal(committed.head.shuffleMode, 'round');
  assert.equal(committed.head.currentEntryId, 'full-149745');
  assert.equal(committed.head.positionMs, 7140);

  const replayRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': commitKey },
    body: commitBody,
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.json().replayed, true);
  assert.equal(replayRes.json().head.queueRevision, committed.head.queueRevision);
  assert.equal(replayRes.json().head.roundId, committed.head.roundId);

  // 5. 核验当前项置顶、5,000 边界、50,000 边界、末窗（149,600..149,749）与越界空窗
  const stateRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/state?windowRadius=10', { headers: authOneA });
  assert.equal(stateRes.status, 200);
  const state = stateRes.json();
  assert.equal(state.head.totalEntries, TOTAL);
  assert.equal(state.window.startIndex, 0);
  assert.equal(state.window.entries[0].entryId, 'full-149745');
  assert.equal(state.window.entries[0].roundIndex, 0);
  assert.ok(state.window.byteLength <= MOBILE_ONE_LIMITS.maxQueuePageBytes);
  assert.ok(state.window.nextCursor);

  const b5kRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=4995&limit=10', { headers: authOneA });
  assert.equal(b5kRes.status, 200);
  const b5k = b5kRes.json();
  assert.equal(b5k.window.startIndex, 4995);
  assert.equal(b5k.window.endIndex, 5004);
  assert.equal(b5k.window.entries.length, 10);
  for (let i = 0; i < 10; i++) {
    assert.equal(b5k.window.entries[i].roundIndex, 4995 + i);
  }
  const entryAt5000 = b5k.window.entries[5];
  assert.equal(entryAt5000.roundIndex, 5000);
  const b5kNextRes = await httpsRequest(
    runtime.baseUrl,
    `/mobile/v1/one/queue/window?cursor=${encodeURIComponent(b5k.window.nextCursor)}&limit=10`,
    { headers: authOneA },
  );
  assert.equal(b5kNextRes.status, 200);
  assert.equal(b5kNextRes.json().window.startIndex, 5005);

  const b50kRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=49995&limit=10', { headers: authOneA });
  assert.equal(b50kRes.status, 200);
  const b50k = b50kRes.json();
  assert.equal(b50k.window.startIndex, 49995);
  assert.equal(b50k.window.endIndex, 50004);
  const entryAt50000 = b50k.window.entries[5];
  assert.equal(entryAt50000.roundIndex, 50000);
  const staleWindowCursor = b50k.window.nextCursor as string;
  assert.ok(staleWindowCursor);

  const tailRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=149600&limit=200', { headers: authOneA });
  assert.equal(tailRes.status, 200);
  const tail = tailRes.json();
  assert.equal(tail.window.startIndex, 149_600);
  assert.equal(tail.window.endIndex, 149_749);
  assert.equal(tail.window.entries.length, 150);
  assert.equal(tail.window.nextCursor, null);
  assert.ok(tail.window.prevCursor);
  assert.ok(tail.window.byteLength <= MOBILE_ONE_LIMITS.maxQueuePageBytes);
  const lastEntry = tail.window.entries[149];
  assert.equal(lastEntry.roundIndex, 149_749);

  const pastEndRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=149750&limit=50', { headers: authOneA });
  assert.equal(pastEndRes.status, 200);
  assert.equal(pastEndRes.json().window.entries.length, 0);
  assert.equal(pastEndRes.json().window.nextCursor, null);

  // 6. 重启服务与重新打开 SQLite：核验队列头、随机种子、5,000 / 50,000 / 末项完全一致
  await runtime.stop();
  runtimeClosed = true;
  runtime = await bootServer();
  runtimeClosed = false;

  const afterRestartStateRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/state?windowRadius=5', { headers: authOneA });
  assert.equal(afterRestartStateRes.status, 200);
  const afterRestartState = afterRestartStateRes.json();
  assert.equal(afterRestartState.head.queueRevision, committed.head.queueRevision);
  assert.equal(afterRestartState.head.roundId, committed.head.roundId);
  assert.equal(afterRestartState.head.shuffleSeed, committed.head.shuffleSeed);
  assert.equal(afterRestartState.head.totalEntries, TOTAL);
  assert.equal(afterRestartState.head.currentEntryId, 'full-149745');
  assert.equal(afterRestartState.head.positionMs, 7140);

  const restart5k = (await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=5000&limit=1', { headers: authOneA })).json();
  assert.equal(restart5k.window.entries[0].entryId, entryAt5000.entryId);
  const restart50k = (await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=50000&limit=1', { headers: authOneA })).json();
  assert.equal(restart50k.window.entries[0].entryId, entryAt50000.entryId);
  const restartLast = (await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/window?offset=149749&limit=1', { headers: authOneA })).json();
  assert.equal(restartLast.window.entries[0].entryId, lastEntry.entryId);

  // 7. 不完整 / 总数不符 / 缺片 / 过期暂存绝不覆盖既有 149,750 队列
  const incompleteStartRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-incomplete-start' },
    body: {
      action: 'replace_all',
      replaceStage: 'start',
      expectedQueueRevision: committed.head.queueRevision,
      entries: Array.from({ length: 500 }, (_, i) => makeQueueEntry('abort', i)),
    },
  });
  assert.equal(incompleteStartRes.status, 200);
  const incompleteSessionId = incompleteStartRes.json().stagingSessionId as string;

  const wrongTotalCommitRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-wrong-total' },
    body: {
      action: 'replace_all',
      replaceStage: 'commit',
      expectedQueueRevision: committed.head.queueRevision,
      stagingSessionId: incompleteSessionId,
      expectedTotalEntries: TOTAL,
      confirmClear: false,
    },
  });
  assert.equal(wrongTotalCommitRes.status, 409);
  assert.equal(wrongTotalCommitRes.json().code, 'QUEUE_STAGING_INVALID');
  assert.equal(wrongTotalCommitRes.json().detail.reason, 'total_entries_mismatch');

  // 删除暂存中间行，提交必须报 incomplete_chunks 并保留 149,750 原队列
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare('DELETE FROM one_queue_staging WHERE session_id = ? AND seq_index = 250').run(incompleteSessionId);
  rawDb.close();
  const holeCommitRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-hole-commit' },
    body: {
      action: 'replace_all',
      replaceStage: 'commit',
      expectedQueueRevision: committed.head.queueRevision,
      stagingSessionId: incompleteSessionId,
      expectedTotalEntries: 500,
      confirmClear: false,
    },
  });
  assert.equal(holeCommitRes.status, 409);
  assert.equal(holeCommitRes.json().code, 'QUEUE_STAGING_INVALID');
  assert.equal(holeCommitRes.json().detail.reason, 'incomplete_chunks');

  // 让暂存会话过期，提交必须报 expired 并保留 149,750 原队列
  const expStartRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-exp-start' },
    body: {
      action: 'replace_all',
      replaceStage: 'start',
      expectedQueueRevision: committed.head.queueRevision,
      entries: [makeQueueEntry('exp', 0)],
    },
  });
  const expSessionId = expStartRes.json().stagingSessionId as string;
  const rawDbExp = new DatabaseSync(dbPath);
  rawDbExp.prepare('UPDATE one_queue_staging_sessions SET expires_at = 1 WHERE session_id = ?').run(expSessionId);
  rawDbExp.close();
  const expCommitRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-exp-commit' },
    body: {
      action: 'replace_all',
      replaceStage: 'commit',
      expectedQueueRevision: committed.head.queueRevision,
      stagingSessionId: expSessionId,
      expectedTotalEntries: 1,
      confirmClear: false,
    },
  });
  assert.equal(expCommitRes.status, 409);
  assert.equal(expCommitRes.json().code, 'QUEUE_STAGING_INVALID');
  assert.equal(expCommitRes.json().detail.reason, 'expired');

  const verifyIntactAfterFailures = (
    await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/state?windowRadius=2', { headers: authOneA })
  ).json();
  assert.equal(verifyIntactAfterFailures.head.totalEntries, TOTAL);
  assert.equal(verifyIntactAfterFailures.head.queueRevision, committed.head.queueRevision);

  // 8. 同一成员其他终端（iPhone-A）读取、仅更新进度（核对 O(log N) 开销）与切换循环模式均不截断 149,750 队列
  const phoneStateRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/state?windowRadius=10', { headers: authPhoneA });
  assert.equal(phoneStateRes.status, 200);
  assert.equal(phoneStateRes.json().head.totalEntries, TOTAL);
  assert.ok(phoneStateRes.json().window.entries.length <= 21);

  const cursorT0 = performance.now();
  const phoneCursorRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authPhoneA, 'Idempotency-Key': 'c13-phone-cursor' },
    body: {
      action: 'set_cursor',
      expectedQueueRevision: committed.head.queueRevision,
      currentEntryId: entryAt50000.entryId,
      positionMs: 12_345,
    },
  });
  const cursorElapsedMs = performance.now() - cursorT0;
  assert.equal(phoneCursorRes.status, 200);
  const phoneCursorBody = phoneCursorRes.json();
  assert.equal(phoneCursorBody.head.totalEntries, TOTAL);
  assert.equal(phoneCursorBody.head.roundId, committed.head.roundId);
  assert.equal(phoneCursorBody.head.currentEntryId, entryAt50000.entryId);
  assert.equal(phoneCursorBody.head.positionMs, 12_345);
  assert.notEqual(phoneCursorBody.head.queueRevision, committed.head.queueRevision);
  assert.ok(cursorElapsedMs < 200, `149,750 队列下仅更新进度耗时偏高: ${cursorElapsedMs.toFixed(1)}ms`);

  // 旧窗口票据与旧修订在进度推进后必须拒绝（409 QUEUE_REVISION_CONFLICT）
  const staleCursorRes = await httpsRequest(
    runtime.baseUrl,
    `/mobile/v1/one/queue/window?cursor=${encodeURIComponent(staleWindowCursor)}&limit=10`,
    { headers: authOneA },
  );
  assert.equal(staleCursorRes.status, 409);
  assert.equal(staleCursorRes.json().code, 'QUEUE_REVISION_CONFLICT');

  const staleExpectedRevRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': 'c13-stale-rev' },
    body: {
      action: 'set_cursor',
      expectedQueueRevision: committed.head.queueRevision,
      positionMs: 99_999,
    },
  });
  assert.equal(staleExpectedRevRes.status, 409);
  assert.equal(staleExpectedRevRes.json().code, 'QUEUE_REVISION_CONFLICT');

  // 同成员他端切换 repeatMode 不改变 roundId 也不截断队列
  const phoneRepeatRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authPhoneA, 'Idempotency-Key': 'c13-phone-repeat' },
    body: {
      action: 'set_modes',
      expectedQueueRevision: phoneCursorBody.head.queueRevision,
      repeatMode: 'all',
    },
  });
  assert.equal(phoneRepeatRes.status, 200);
  assert.equal(phoneRepeatRes.json().head.totalEntries, TOTAL);
  assert.equal(phoneRepeatRes.json().head.roundId, committed.head.roundId);
  assert.equal(phoneRepeatRes.json().head.repeatMode, 'all');

  // 9. 旧 iPhone 走传统 /mobile/v1/roon/control 与另一成员（成员乙）均不截断/污染成员甲的 149,750 队列
  const legacyRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/roon/control', {
    method: 'POST',
    headers: authLegacyIos,
    body: { action: 'replace_queue', tracks: ['legacy-1', 'legacy-2'] },
  });
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyRoonQueueCalls, 1);

  const memberBStateRes = await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/state', { headers: authOneB });
  assert.equal(memberBStateRes.status, 200);
  assert.equal(memberBStateRes.json().head.totalEntries, 0);

  const finalCheckA = (await httpsRequest(runtime.baseUrl, '/mobile/v1/one/queue/state?windowRadius=2', { headers: authOneA })).json();
  assert.equal(finalCheckA.head.totalEntries, TOTAL);
  assert.equal(finalCheckA.head.currentEntryId, entryAt50000.entryId);
  assert.equal(finalCheckA.head.positionMs, 12_345);
});

test('MO706-C13 ② 250,000 硬上限精确边界：250,000 可暂存提交，第 250,001 项拒绝且不破坏原队列，仅改进度保持毫秒级', (t) => {
  const workDir = createTempDir('mb-one-c13-cap250k-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const store = new OneSyncStore(path.join(workDir, 'one-sync-cap.v1.sqlite'));
  t.after(() => store.close());

  const scope = {
    datasetId: randomUUID(),
    memberId: owner,
    deviceId: randomUUID(),
    deviceEpoch: 1,
  };

  // 先建立 2 首原队列
  const seed = store.mutateQueue(scope, {
    action: 'replace_all',
    replaceStage: 'single',
    entries: [makeQueueEntry('base', 0), makeQueueEntry('base', 1)],
  });
  assert.equal(seed.totalEntries, 2);

  // 暂存精确 250,000 项（250 片 x 1,000）
  let sessionId = '';
  for (let offset = 0; offset < MOBILE_ONE_LIMITS.maxQueueEntries; offset += 1_000) {
    const chunk = Array.from({ length: 1_000 }, (_, i) => makeQueueEntry('cap', offset + i));
    const res = store.stageQueueReplaceChunk(scope, {
      stage: offset === 0 ? 'start' : 'append',
      ...(offset === 0 ? { expectedQueueRevision: seed.queueRevision } : { sessionId }),
      entries: chunk,
    });
    if (offset === 0) sessionId = res.stagingSessionId;
    assert.equal(res.stagedCount, offset + 1_000);
  }

  // 第 250,001 项被拒绝，且已有暂存会话和原队列均完好
  assert.throws(
    () =>
      store.stageQueueReplaceChunk(scope, {
        stage: 'append',
        sessionId,
        entries: [makeQueueEntry('cap', 250_000)],
      }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'INVALID_REQUEST',
  );
  assert.equal(store.getQueueHead(scope.datasetId, scope.memberId).totalEntries, 2);

  // 精确提交 250,000 项
  const head250k = store.mutateQueue(scope, {
    action: 'replace_all',
    replaceStage: 'commit',
    expectedQueueRevision: seed.queueRevision,
    stagingSessionId: sessionId,
    expectedTotalEntries: 250_000,
    confirmClear: false,
    shuffleMode: 'off',
    currentEntryId: 'cap-249999',
    positionMs: 1_500,
  });
  assert.equal(head250k.totalEntries, 250_000);
  assert.equal(head250k.currentEntryId, 'cap-249999');

  // 末窗校验 + 越界校验
  const tail = store.readQueueWindow(scope.datasetId, scope.memberId, { offset: 249_990, limit: 20 });
  assert.equal(tail.startIndex, 249_990);
  assert.equal(tail.endIndex, 249_999);
  assert.equal(tail.entries.length, 10);
  assert.equal(tail.entries[9]!.entryId, 'cap-249999');
  const pastEnd = store.readQueueWindow(scope.datasetId, scope.memberId, { offset: 250_000, limit: 10 });
  assert.equal(pastEnd.entries.length, 0);

  // 已达 250,000 上限时再 append_entries 1 首必须拒绝并保持 250,000 项完好
  assert.throws(
    () =>
      store.mutateQueue(scope, {
        action: 'append_entries',
        expectedQueueRevision: head250k.queueRevision,
        entries: [makeQueueEntry('extra', 0)],
      }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'INVALID_REQUEST',
  );
  assert.equal(store.getQueueHead(scope.datasetId, scope.memberId).totalEntries, 250_000);

  // 250,000 队列上仅更新进度（O(log N)）
  const t0 = performance.now();
  const moved = store.mutateQueue(scope, {
    action: 'set_cursor',
    expectedQueueRevision: head250k.queueRevision,
    currentEntryId: 'cap-50000',
    positionMs: 32_100,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(moved.totalEntries, 250_000);
  assert.equal(moved.currentEntryId, 'cap-50000');
  assert.equal(moved.positionMs, 32_100);
  assert.ok(elapsedMs < 100, `250,000 队列仅更新进度耗时偏高: ${elapsedMs.toFixed(1)}ms`);
});
