import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  createDefaultAudioDspConfig,
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_HEADERS,
  MOBILE_ONE_LIMITS,
  type MobileOneQueueEntryInput,
  type PlaybackSnapshot,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend, type MobileOnePort } from '../src/main/mobile-one-backend.js';
import { OneQueuePlaybackBridge } from '../src/main/mobile-one-queue-bridge.js';
import { createDesktopZeroVolumeRelayPort } from '../src/main/mobile-one-relay-tapes.js';
import { OneTempRelaySourceServer } from '../src/main/mobile-one-temp-source.js';
import { createMousaOneDesktopService } from '../src/main/mousa-one-desktop-ipc.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../packages/bridge-core/src/mobile/types.js';
import type { AudioDspStore } from '../../../packages/bridge-core/src/audio-engine/dsp-store.js';
import { AudioEngineProcess } from '../../../packages/bridge-core/src/audio-engine/engine-process.js';
import { createLogger } from '../../../packages/bridge-core/src/shared/logger.js';
import { UpnpRendererClient } from '../../../packages/bridge-core/src/upnp/upnp-client.js';
import { UpnpMediaServer, type UpnpStreamDescriptor } from '../../../packages/bridge-core/src/upnp/upnp-media-server.js';
import { UpnpOutputAdapter } from '../../../packages/bridge-core/src/upnp/upnp-output-adapter.js';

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
  options: { method?: string; headers?: Record<string, string>; body?: unknown; rawBody?: Buffer } = {},
): Promise<{ status: number; raw: Buffer; json(): any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const payload =
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? Buffer.from(JSON.stringify(options.body), 'utf8')
          : undefined;
    const headers: Record<string, string> = {
      ...(payload
        ? {
            'Content-Type': options.rawBody !== undefined ? 'application/octet-stream' : 'application/json',
            'Content-Length': String(payload.byteLength),
          }
        : {}),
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

function makeQueueEntry(prefix: string, idx: number, overrides?: Partial<MobileOneQueueEntryInput>): MobileOneQueueEntryInput {
  return {
    entryId: `${prefix}-${idx}`,
    source: 'local',
    trackId: `local:${prefix}-${idx}`,
    versionId: `lv:${prefix}:${idx}`,
    contentRevision: `lc:${prefix}:${idx}`,
    recordingId: `rec:${prefix}:${idx}`,
    title: `曲目 ${idx}`,
    artist: '合成艺人',
    album: '合成专辑',
    durationMs: 180_000,
    ...overrides,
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

function makeMinimalFlacBuffer(totalBytes: number): Buffer {
  const buf = Buffer.alloc(totalBytes, 0x5a);
  buf.write('fLaC', 0, 'ascii');
  buf[4] = 0x80; // last metadata block, STREAMINFO
  buf[5] = 0;
  buf[6] = 0;
  buf[7] = 34;
  buf.writeUInt16BE(4096, 8);
  buf.writeUInt16BE(4096, 10);
  buf.fill(0, 12, 18);
  const sr = 44100;
  const ch = 1;
  const bps = 15;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = (bps & 0x0f) << 4;
  buf.writeUInt32BE(44100 * 120, 22);
  // Deterministic non-repeating pattern so partial/corrupted byte verification is strict
  for (let off = 42; off < totalBytes; off += 4096) {
    buf.writeUInt32BE(off >>> 0, off);
  }
  return buf;
}

function makePlaybackSnapshot(patch: Partial<PlaybackSnapshot>): PlaybackSnapshot {
  return {
    state: 'idle',
    selectedZoneId: 'mousa-upnp:mock-n200',
    positionMs: 0,
    durationMs: undefined,
    currentTrack: undefined,
    queue: { items: [], currentIndex: -1, mode: 'sequence' },
    ...patch,
  } as PlaybackSnapshot;
}

test('MO706-C14 ①A entriesRevision 全矩阵、旧库迁移、重启稳定、幂等重放、中断恢复与同成员多端', async (t) => {
  const workDir = createTempDir('mb-one-c14-entries-rev-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const certDir = path.join(workDir, 'certs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(certDir, { recursive: true });
  const tls = generateSelfSignedCert(certDir);

  const datasetId = randomUUID();
  const serverId = `server:${randomUUID()}`;
  const dbPath = path.join(dataDir, 'one-sync.v1.sqlite');

  // 1. 先构造一个无 entries_revision 列的旧版 SQLite 库，验证无缝迁移与重启稳定
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE one_member_queues (
      dataset_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      revision_seq INTEGER NOT NULL DEFAULT 0,
      queue_revision TEXT NOT NULL,
      round_id TEXT NOT NULL,
      shuffle_seed TEXT NOT NULL,
      shuffle_mode TEXT NOT NULL DEFAULT 'off',
      repeat_mode TEXT NOT NULL DEFAULT 'off',
      total_entries INTEGER NOT NULL DEFAULT 0,
      current_entry_id TEXT,
      position_ms INTEGER NOT NULL DEFAULT 0,
      updated_by_device_id TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (dataset_id, member_id)
    ) STRICT;
    INSERT INTO one_member_queues VALUES (
      '${datasetId}', '${owner}', 7, 'q:7:legacyrev0000000', 'rnd:legacy-1', 'deadbeef01234567',
      'off', 'off', 0, NULL, 0, NULL, 1700000000000
    );
  `);
  legacyDb.close();

  const migratedStore1 = new OneSyncStore(dbPath);
  const migratedHead1 = migratedStore1.getQueueHead(datasetId, owner);
  assert.ok(typeof migratedHead1.entriesRevision === 'string' && migratedHead1.entriesRevision.startsWith('qe:7:'));
  migratedStore1.close();

  const migratedStore2 = new OneSyncStore(dbPath);
  const migratedHead2 = migratedStore2.getQueueHead(datasetId, owner);
  assert.equal(migratedHead2.entriesRevision, migratedHead1.entriesRevision, '旧库迁移后的 entriesRevision 重启后必须保持完全一致');
  migratedStore2.close();

  // 2. 启动真实 TLS HTTPS 服务验证全套矩阵
  const family = new FamilyDirectory(dataDir);
  const deviceOneA = randomUUID();
  const devicePhoneA = randomUUID();
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: devicePhoneA, deviceEpoch: 1, deviceName: 'iPhone-A', revoked: false },
  ]);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(devicePhoneA, 1, new Map([['model', 'iPhone18,4'], ['clientKind', 'ios']]));

  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: expIso }],
    ['token-phone-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devicePhoneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'hp', accessExpiresAt: expIso }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  async function boot() {
    const store = new OneSyncStore(dbPath);
    const oneBackend = createMobileOneBackend({
      auth,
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
          return { status: 404, headers: [['Content-Type', 'application/json']], body: new Uint8Array(Buffer.from('{}')) };
        },
      },
      mousaOne: oneBackend,
    });
    const started = await server.start();
    return {
      store,
      oneBackend,
      server,
      baseUrl: started.baseUrl,
      async stop() {
        await server.close();
        oneBackend.close();
        store.close();
      },
    };
  }

  let rt = await boot();
  let rtClosed = false;
  t.after(async () => {
    if (!rtClosed) await rt.stop();
  });

  const authOne = { Authorization: 'Bearer token-one-a' };
  const authPhone = { Authorization: 'Bearer token-phone-a' };
  const getState = async (h = authOne) => (await httpsRequest(rt.baseUrl, '/mobile/v1/one/queue/state?windowRadius=10', { headers: h })).json();
  const mutate = async (body: unknown, h = authOne, key: string = randomUUID()) =>
    httpsRequest(rt.baseUrl, '/mobile/v1/one/queue/mutate', {
      method: 'POST',
      headers: { ...h, 'Idempotency-Key': key },
      body,
    });

  // replace_all -> entriesRevision 推进
  const initState = await getState();
  const r1 = (
    await mutate({
      action: 'replace_all',
      replaceStage: 'single',
      expectedQueueRevision: initState.head.queueRevision,
      entries: [0, 1, 2, 3].map((i) => makeQueueEntry('ord', i)),
      currentEntryId: 'ord-0',
      positionMs: 100,
      shuffleMode: 'off',
      repeatMode: 'off',
    })
  ).json();
  assert.notEqual(r1.head.entriesRevision, initState.head.entriesRevision);
  const stampAfterReplace = r1.head.entriesRevision as string;

  // 抓取旧窗口票据
  const w0 = (await httpsRequest(rt.baseUrl, '/mobile/v1/one/queue/window?offset=0&limit=2', { headers: authOne })).json();
  assert.equal(w0.entriesRevision, stampAfterReplace);
  const oldWindowCursor = w0.window.nextCursor as string;
  assert.ok(oldWindowCursor);

  // 同成员他端（iPhone-A）仅 set_cursor -> queueRevision 变化，entriesRevision 严格不变，旧窗口票据依然 409！
  const curKey = 'c14-cursor-idem';
  const curPayload = {
    action: 'set_cursor',
    expectedQueueRevision: r1.head.queueRevision,
    currentEntryId: 'ord-2',
    positionMs: 8800,
  };
  const rCursor = (await mutate(curPayload, authPhone, curKey)).json();
  assert.notEqual(rCursor.head.queueRevision, r1.head.queueRevision);
  assert.equal(rCursor.head.entriesRevision, stampAfterReplace, 'set_cursor 不得改变 entriesRevision');
  assert.equal(rCursor.head.updatedByDeviceId, devicePhoneA);

  // 同键幂等重放保持一致
  const rCursorReplay = (await mutate(curPayload, authPhone, curKey)).json();
  assert.equal(rCursorReplay.replayed, true);
  assert.equal(rCursorReplay.head.entriesRevision, stampAfterReplace);

  // 旧窗口票据仍然被总修订拒绝，且携带 currentEntriesRevision
  const staleWinRes = await httpsRequest(
    rt.baseUrl,
    `/mobile/v1/one/queue/window?cursor=${encodeURIComponent(oldWindowCursor)}&limit=2`,
    { headers: authOne },
  );
  assert.equal(staleWinRes.status, 409);
  assert.equal(staleWinRes.json().code, 'QUEUE_REVISION_CONFLICT');
  assert.equal(staleWinRes.json().detail.currentEntriesRevision, stampAfterReplace);

  // 仅修改 repeatMode -> queueRevision 变化，entriesRevision 严格不变！
  const rRepeat = (
    await mutate({
      action: 'set_modes',
      expectedQueueRevision: rCursor.head.queueRevision,
      repeatMode: 'all',
    })
  ).json();
  assert.notEqual(rRepeat.head.queueRevision, rCursor.head.queueRevision);
  assert.equal(rRepeat.head.entriesRevision, stampAfterReplace, '仅切换循环模式不得改变 entriesRevision');

  // 中断的分片暂存（未 commit）不得改变 queueRevision 或 entriesRevision
  const rAbortedStage = await mutate({
    action: 'replace_all',
    replaceStage: 'start',
    expectedQueueRevision: rRepeat.head.queueRevision,
    entries: [makeQueueEntry('aborted', 0)],
  });
  assert.equal(rAbortedStage.status, 200);
  const afterAbortState = await getState();
  assert.equal(afterAbortState.head.queueRevision, rRepeat.head.queueRevision);
  assert.equal(afterAbortState.head.entriesRevision, stampAfterReplace);

  // 同轮调序 reorder_entry -> roundId 不变，entriesRevision 必须变化！
  const rReorder = (
    await mutate({
      action: 'reorder_entry',
      expectedQueueRevision: rRepeat.head.queueRevision,
      moveEntryId: 'ord-3',
      targetIndex: 1,
    })
  ).json();
  assert.equal(rReorder.head.roundId, rRepeat.head.roundId);
  assert.notEqual(rReorder.head.entriesRevision, stampAfterReplace, 'reorder_entry 必须更换 entriesRevision');

  // append_entries / insert_next / remove_entries 均更换 entriesRevision
  const rAppend = (
    await mutate({
      action: 'append_entries',
      expectedQueueRevision: rReorder.head.queueRevision,
      entries: [makeQueueEntry('ord', 4)],
    })
  ).json();
  assert.notEqual(rAppend.head.entriesRevision, rReorder.head.entriesRevision);

  const rInsert = (
    await mutate({
      action: 'insert_next',
      expectedQueueRevision: rAppend.head.queueRevision,
      entries: [makeQueueEntry('ord', 5)],
    })
  ).json();
  assert.notEqual(rInsert.head.entriesRevision, rAppend.head.entriesRevision);

  const rRemove = (
    await mutate({
      action: 'remove_entries',
      expectedQueueRevision: rInsert.head.queueRevision,
      removeEntryIds: ['ord-5'],
    })
  ).json();
  assert.notEqual(rRemove.head.entriesRevision, rInsert.head.entriesRevision);

  // 开随机（off -> round）、换轮（newRound: true）、关随机（round -> off）均必须更换 entriesRevision
  const rShuffleOn = (
    await mutate({
      action: 'set_modes',
      expectedQueueRevision: rRemove.head.queueRevision,
      shuffleMode: 'round',
    })
  ).json();
  assert.notEqual(rShuffleOn.head.entriesRevision, rRemove.head.entriesRevision);

  const rNewRound = (
    await mutate({
      action: 'set_modes',
      expectedQueueRevision: rShuffleOn.head.queueRevision,
      shuffleMode: 'round',
      newRound: true,
    })
  ).json();
  assert.notEqual(rNewRound.head.roundId, rShuffleOn.head.roundId);
  assert.notEqual(rNewRound.head.entriesRevision, rShuffleOn.head.entriesRevision);

  const rShuffleOff = (
    await mutate({
      action: 'set_modes',
      expectedQueueRevision: rNewRound.head.queueRevision,
      shuffleMode: 'off',
    })
  ).json();
  assert.notEqual(rShuffleOff.head.entriesRevision, rNewRound.head.entriesRevision, '关闭随机恢复顺序必须更换 entriesRevision');

  // 重启服务后 entriesRevision 与 queueRevision 100% 持久一致
  await rt.stop();
  rtClosed = true;
  rt = await boot();
  rtClosed = false;
  const afterRestart = await getState();
  assert.equal(afterRestart.head.queueRevision, rShuffleOff.head.queueRevision);
  assert.equal(afterRestart.head.entriesRevision, rShuffleOff.head.entriesRevision);
  assert.equal(afterRestart.head.roundId, rShuffleOff.head.roundId);
});

test('MO706-C14 ①B GET /conflicts?conflictId= 单条防泄露查询、超 100 条精准核对与同成员多设备归属区分', async (t) => {
  const workDir = createTempDir('mb-one-c14-conflicts-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const certDir = path.join(workDir, 'certs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(certDir, { recursive: true });
  const tls = generateSelfSignedCert(certDir);

  const datasetId = randomUUID();
  const serverId = `server:${randomUUID()}`;
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');
  const deviceOneA = randomUUID();
  const devicePhoneA = randomUUID();
  const deviceOneB = randomUUID();
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: devicePhoneA, deviceEpoch: 1, deviceName: 'iPhone-A', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-B', revoked: false },
  ]);
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  family.confirm(deviceOneB, 1, family.status(deviceOneB, 1)!.handoff!);

  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: expIso }],
    ['token-phone-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devicePhoneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'hp', accessExpiresAt: expIso }],
    ['token-one-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: expIso }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.v1.sqlite'));
  t.after(() => store.close());
  const oneBackend = createMobileOneBackend({ auth, family, store, port: makeEmptyPort(), assertCurrent: () => {} });
  t.after(() => oneBackend.close());
  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: {
      async dispatch() {
        return { status: 404, headers: [['Content-Type', 'application/json']], body: new Uint8Array(Buffer.from('{}')) };
      },
    },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());

  // 写入 115 条旧冲突（超出列表 limit=100 上限）+ 成员乙 2 条冲突
  let oldestConflictId = '';
  for (let i = 0; i < 115; i++) {
    const rec = store.recordConflict(
      { datasetId, memberId: owner, deviceId: i % 2 === 0 ? deviceOneA : devicePhoneA, deviceEpoch: 1 },
      {
        kind: 'queue_revision_conflict',
        entityId: `queue:${owner}`,
        summary: `历史冲突 #${i}`,
        serverState: { idx: i },
        nowMs: 1_700_000_000_000 + i * 1000,
      },
    );
    if (i === 0) oldestConflictId = rec.conflictId;
  }
  const memberBConflict = store.recordConflict(
    { datasetId, memberId: memberB.id, deviceId: deviceOneB, deviceEpoch: 1 },
    { kind: 'queue_revision_conflict', entityId: `queue:${memberB.id}`, summary: '成员乙私密冲突', serverState: { secret: true } },
  );

  const authOneA = { Authorization: 'Bearer token-one-a' };
  const authPhoneA = { Authorization: 'Bearer token-phone-a' };

  // 先在成员甲下触发 deviceOneA 与 devicePhoneA 各自的 409 detail.conflictId（此时总数达 117 > 100）
  const baseHead = store.mutateQueue(
    { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
    { action: 'replace_all', replaceStage: 'single', entries: [makeQueueEntry('c', 0)], currentEntryId: 'c-0', positionMs: 0 },
  );
  const c409One = await httpsRequest(started.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': randomUUID() },
    body: { action: 'set_cursor', expectedQueueRevision: 'q:0:stale-one', positionMs: 100 },
  });
  assert.equal(c409One.status, 409);
  const cfOneId = c409One.json().detail.conflictId as string;
  assert.ok(cfOneId);
  assert.equal(c409One.json().detail.currentEntriesRevision, baseHead.entriesRevision);

  const c409Phone = await httpsRequest(started.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authPhoneA, 'Idempotency-Key': randomUUID() },
    body: { action: 'set_cursor', expectedQueueRevision: 'q:0:stale-phone', positionMs: 200 },
  });
  assert.equal(c409Phone.status, 409);
  const cfPhoneId = c409Phone.json().detail.conflictId as string;
  assert.ok(cfPhoneId && cfPhoneId !== cfOneId);

  // 常规 limit=100 列表看不到第 1 条最老冲突，但按 conflictId 可精确读到！
  const list100 = (await httpsRequest(started.baseUrl, '/mobile/v1/one/conflicts?limit=100', { headers: authOneA })).json();
  assert.equal(list100.openCount, 117);
  assert.equal(list100.items.length, 100);
  assert.equal(list100.items.some((x: any) => x.conflictId === oldestConflictId), false);

  const exactOldest = (
    await httpsRequest(started.baseUrl, `/mobile/v1/one/conflicts?conflictId=${encodeURIComponent(oldestConflictId)}`, { headers: authOneA })
  ).json();
  assert.equal(exactOldest.items.length, 1);
  assert.equal(exactOldest.items[0].conflictId, oldestConflictId);
  assert.equal(exactOldest.items[0].deviceId, deviceOneA);

  // 精确核对两台同成员设备的 409 detail.conflictId，deviceId 清晰区分且按 deviceId 过滤不会误处理他端
  const exactOne = (
    await httpsRequest(
      started.baseUrl,
      `/mobile/v1/one/conflicts?conflictId=${encodeURIComponent(cfOneId)}&deviceId=${encodeURIComponent(deviceOneA)}`,
      { headers: authOneA },
    )
  ).json();
  assert.equal(exactOne.items.length, 1);
  assert.equal(exactOne.items[0].deviceId, deviceOneA);

  const wrongDeviceFilter = (
    await httpsRequest(
      started.baseUrl,
      `/mobile/v1/one/conflicts?conflictId=${encodeURIComponent(cfPhoneId)}&deviceId=${encodeURIComponent(deviceOneA)}`,
      { headers: authOneA },
    )
  ).json();
  assert.equal(wrongDeviceFilter.items.length, 0, '按本设备过滤不得返回同成员另一设备的冲突');

  const exactPhone = (
    await httpsRequest(started.baseUrl, `/mobile/v1/one/conflicts?conflictId=${encodeURIComponent(cfPhoneId)}`, { headers: authOneA })
  ).json();
  assert.equal(exactPhone.items.length, 1);
  assert.equal(exactPhone.items[0].deviceId, devicePhoneA);

  // 空参数、空白、不存在、跨成员越权均返回完全不可区分的 200 items: []（零泄露）
  for (const qStr of [
    'conflictId=',
    'conflictId=%20%20',
    'conflictId=cf:not-existing',
    `conflictId=${encodeURIComponent(memberBConflict.conflictId)}`,
  ]) {
    const res = await httpsRequest(started.baseUrl, `/mobile/v1/one/conflicts?${qStr}`, { headers: authOneA });
    assert.equal(res.status, 200, `query ${qStr} must return 200 empty`);
    assert.deepEqual(res.json().items, [], `query ${qStr} must not leak any conflict`);
  }

  // 仅结案 cfOneId 后，cfOneId 仍可按默认 ?conflictId= 查得 resolved 状态（&status=open 为空），且 cfPhoneId 保持 open 不受影响
  const resOne = await httpsRequest(started.baseUrl, '/mobile/v1/one/conflicts/resolve', {
    method: 'POST',
    headers: { ...authOneA, 'Idempotency-Key': randomUUID() },
    body: { conflictId: cfOneId, resolution: 'keep_server' },
  });
  assert.equal(resOne.status, 200);
  const afterResolveDefault = (
    await httpsRequest(started.baseUrl, `/mobile/v1/one/conflicts?conflictId=${encodeURIComponent(cfOneId)}`, { headers: authOneA })
  ).json();
  assert.equal(afterResolveDefault.items.length, 1);
  assert.equal(afterResolveDefault.items[0].status, 'resolved');
  const afterResolveOpen = (
    await httpsRequest(started.baseUrl, `/mobile/v1/one/conflicts?conflictId=${encodeURIComponent(cfOneId)}&status=open`, { headers: authOneA })
  ).json();
  assert.equal(afterResolveOpen.items.length, 0);
  const phoneStillOpen = (
    await httpsRequest(started.baseUrl, `/mobile/v1/one/conflicts?conflictId=${encodeURIComponent(cfPhoneId)}&status=open`, { headers: authPhoneA })
  ).json();
  assert.equal(phoneStillOpen.items.length, 1);
  assert.equal(phoneStillOpen.items[0].status, 'open');
});

test('MO706-C14 ②A Mac 桌面与 N200 长队列自动续窗：重连不抢播、706 离线续播、非循环播尽保留队列、回读与旧 iPhone 隔离', async (t) => {
  const workDir = createTempDir('mb-one-c14-queue-bridge-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const certDir = path.join(workDir, 'certs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(certDir, { recursive: true });
  const tls = generateSelfSignedCert(certDir);

  const datasetId = randomUUID();
  const serverId = `server:${randomUUID()}`;
  const family = new FamilyDirectory(dataDir);
  const deviceOneA = randomUUID();
  family.inventory([{ deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false }]);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: expIso }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.v1.sqlite'));
  t.after(() => store.close());

  // 合成 Mac/N200 播放器驱动（零音量方法）
  const playedLocalIds: string[] = [];
  const brokenLocalIds = new Set<string>();
  let currentSnap: PlaybackSnapshot = makePlaybackSnapshot({
    state: 'paused',
    selectedZoneId: 'mousa-upnp:n200-mock',
    positionMs: 5_000,
    currentTrack: { id: 'existing-mac-track', title: 'Mac 原播曲目', artists: ['原艺人'], album: '原专辑', durationMs: 200_000 },
  });

  const driver = {
    async getPlaybackState() {
      return currentSnap;
    },
    async playLocalTrack(localTrackUuid: string) {
      if (brokenLocalIds.has(localTrackUuid)) {
        return { ok: false, message: '模拟离线缺源曲目' };
      }
      playedLocalIds.push(localTrackUuid);
      currentSnap = makePlaybackSnapshot({
        state: 'playing',
        selectedZoneId: 'mousa-upnp:n200-mock',
        positionMs: 0,
        currentTrack: { id: localTrackUuid, title: `曲目 ${localTrackUuid}`, artists: ['合成艺人'], album: '全库随机', durationMs: 180_000 },
      });
      return { ok: true, message: 'ok' };
    },
    async playNeteaseTrack(trackId: string) {
      currentSnap = makePlaybackSnapshot({
        state: 'playing',
        selectedZoneId: 'mousa-upnp:n200-mock',
        positionMs: 0,
        currentTrack: { id: `netease:${trackId}`, title: `在线 ${trackId}`, artists: ['合成艺人'], album: '', durationMs: 180_000 },
      });
    },
    async seek(positionMs: number) {
      currentSnap = { ...currentSnap, positionMs };
    },
    async pause() {
      currentSnap = { ...currentSnap, state: 'paused' };
    },
  };

  const queueBridge = new OneQueuePlaybackBridge(store, driver, { progressSyncDeltaMs: 4_000 });
  const relayPort = createDesktopZeroVolumeRelayPort({
    getPlaybackState: driver.getPlaybackState,
    getAudioEngineSnapshot: async () =>
      ({
        telemetry: { backend: 'upnp', zoneId: 'mousa-upnp:n200-mock', deviceName: 'Aurender N200 (Mock)' },
      }) as any,
    pause: driver.pause,
    resume: async () => {
      currentSnap = { ...currentSnap, state: 'playing' };
    },
    next: async () => {},
    previous: async () => {},
    seek: driver.seek,
    playLocalTrack: async (id) => ({ ...(await driver.playLocalTrack(id)), message: 'ok' }),
    playNeteaseTrack: driver.playNeteaseTrack,
    queueBridge,
  });

  const desktopService = createMousaOneDesktopService({
    family,
    store,
    port: makeEmptyPort(),
    queueBridge,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => owner,
    enabled: () => true,
  });

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port: makeEmptyPort(),
    relayPort,
    assertCurrent: () => {},
  });
  t.after(() => oneBackend.close());
  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: {
      async dispatch() {
        return { status: 404, headers: [['Content-Type', 'application/json']], body: new Uint8Array(Buffer.from('{}')) };
      },
    },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());

  const authOne = { Authorization: 'Bearer token-one-a' };

  // 1. 建立 6,000 首固定随机轮次（非循环 repeatMode=off）
  const TOTAL = 6_000;
  let sid = '';
  for (let off = 0; off < TOTAL; off += 1_000) {
    const res = store.stageQueueReplaceChunk(
      { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
      {
        stage: off === 0 ? 'start' : 'append',
        ...(off > 0 ? { sessionId: sid } : {}),
        entries: Array.from({ length: 1_000 }, (_, i) => makeQueueEntry('q6k', off + i)),
      },
    );
    if (off === 0) sid = res.stagingSessionId;
  }
  const head0 = store.mutateQueue(
    { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
    {
      action: 'replace_all',
      replaceStage: 'commit',
      stagingSessionId: sid,
      expectedTotalEntries: TOTAL,
      confirmClear: false,
      shuffleMode: 'round',
      repeatMode: 'off',
      currentEntryId: 'q6k-42',
      positionMs: 2_500,
    },
  );
  const stableEntriesRev = head0.entriesRevision!;

  // 2. 重连、读状态、读窗口、同步进度及显式 takeover_remote 绝不抢播 Mac 原曲目！
  const cap = (await httpsRequest(started.baseUrl, '/mobile/v1/one/capabilities', { headers: authOne })).json();
  assert.equal(cap.features.sharedQueueAutoContinue, true);
  assert.equal(cap.features.relayTempUploadChunked, true);
  await httpsRequest(started.baseUrl, '/mobile/v1/one/queue/state?windowRadius=5', { headers: authOne });
  const takeover = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'takeover_remote' },
  });
  assert.equal(takeover.status, 200);
  assert.equal(takeover.json().n200Interrupted, false);
  assert.equal(playedLocalIds.length, 0, '重连与遥控接管绝不得抢播共享队列');
  assert.equal(queueBridge.getStatus({ datasetId, memberId: owner }).attached, false);
  assert.equal(currentSnap.currentTrack?.id, 'existing-mac-track');

  // 严禁调节家用音量
  const volAttempt = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'volume_up' },
  });
  assert.equal(volAttempt.status, 403);
  assert.equal(volAttempt.json().code, 'HOME_VOLUME_FORBIDDEN');

  // 3. 706 离线后，Mac 桌面显式恢复续播 6,000 首共享队列，自动续窗、跳过损坏单曲并回写进度（不改 entriesRevision）
  const winFirst4 = store.readQueueWindow(datasetId, owner, { offset: 0, limit: 4 });
  assert.equal(winFirst4.entries[0]!.entryId, 'q6k-42');
  const idx1Id = winFirst4.entries[1]!.entryId;
  const idx2Id = winFirst4.entries[2]!.entryId;
  const idx3Id = winFirst4.entries[3]!.entryId;
  brokenLocalIds.add(idx2Id); // 模拟第 3 曲临时不可播，自动安全跳过

  const resumed = await desktopService.resumeSharedQueue();
  assert.equal(resumed.ok, true);
  assert.equal(resumed.entry?.entryId, 'q6k-42');
  assert.equal(currentSnap.positionMs, 2_500);
  assert.equal(store.getQueueHead(datasetId, owner).entriesRevision, stableEntriesRev);

  // /relay/state 如实返回当前共享队列 queueRevision 与 queueEntryId
  const relayStateAttached = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authOne })).json();
  assert.equal(relayStateAttached.queueEntryId, 'q6k-42');
  assert.ok(relayStateAttached.queueRevision);
  assert.equal(relayStateAttached.volumeControl, false);

  // 播放进度推进观察（>= 4s 节流回写，不改 entriesRevision）
  currentSnap = { ...currentSnap, positionMs: 12_500 };
  queueBridge.observePlaybackSnapshot(currentSnap);
  assert.equal(store.getQueueHead(datasetId, owner).positionMs, 12_500);
  assert.equal(store.getQueueHead(datasetId, owner).entriesRevision, stableEntriesRev);

  // 模拟第 1 曲自然播完（playing -> idle），自动续窗播第 2 曲（idx1Id）
  currentSnap = makePlaybackSnapshot({ state: 'idle', selectedZoneId: 'mousa-upnp:n200-mock', currentTrack: undefined });
  queueBridge.observePlaybackSnapshot(currentSnap);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(queueBridge.getStatus({ datasetId, memberId: owner }).activeEntryId, idx1Id);

  // 再自然播完第 2 曲 -> 自动跳过坏曲 idx2Id -> 续播 idx3Id！
  currentSnap = makePlaybackSnapshot({ state: 'idle', selectedZoneId: 'mousa-upnp:n200-mock', currentTrack: undefined });
  queueBridge.observePlaybackSnapshot(currentSnap);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(queueBridge.getStatus({ datasetId, memberId: owner }).activeEntryId, idx3Id);
  assert.equal(store.getQueueHead(datasetId, owner).entriesRevision, stableEntriesRev);

  // 4. 非循环模式（repeatMode=off）播至末曲（5,999）自然结束：停止无自动推荐，且 6,000 首队列完整保留！
  const tailEntry = store.readQueueWindow(datasetId, owner, { offset: TOTAL - 1, limit: 1 }).entries[0]!;
  const resumeTail = await desktopService.resumeSharedQueue({ entryId: tailEntry.entryId, positionMs: 170_000 });
  assert.equal(resumeTail.ok, true);
  const playsBeforeEnd = playedLocalIds.length;
  currentSnap = makePlaybackSnapshot({ state: 'idle', selectedZoneId: 'mousa-upnp:n200-mock', currentTrack: undefined });
  queueBridge.observePlaybackSnapshot(currentSnap);
  await new Promise((r) => setTimeout(r, 20));
  const exhaustedStatus = queueBridge.getStatus({ datasetId, memberId: owner });
  assert.equal(exhaustedStatus.attached, false);
  assert.equal(exhaustedStatus.mode, 'exhausted');
  assert.equal(playedLocalIds.length, playsBeforeEnd, '非循环播尽不得自动推荐或重播');
  const headAfterExhaust = store.getQueueHead(datasetId, owner);
  assert.equal(headAfterExhaust.totalEntries, TOTAL, '非循环播尽必须完整保留全部 6,000 首队列');
  assert.equal(headAfterExhaust.roundId, head0.roundId);
  assert.equal(headAfterExhaust.entriesRevision, stableEntriesRev);

  // 5. 显式 handoff_to_home(followSharedQueue: true) + 循环模式回绕 + return_to_headphones 回读进度并脱钩
  store.mutateQueue(
    { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
    { action: 'set_modes', repeatMode: 'all' },
  );
  const handoffRes = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'handoff_to_home',
      followSharedQueue: true,
      queueEntryId: tailEntry.entryId,
      positionMs: 3_000,
    },
  });
  assert.equal(handoffRes.status, 200);
  assert.equal(handoffRes.json().state.queueEntryId, tailEntry.entryId);

  // 切下一首：repeatMode=all 从 5,999 回绕到 0（q6k-42）
  const nextRes = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'next' },
  });
  assert.equal(nextRes.status, 200);
  assert.equal(nextRes.json().state.queueEntryId, 'q6k-42');

  // 播放到 19,450 ms 时主动切回耳机（return_to_headphones）-> 暂停、回写 19,450 ms 并脱钩
  currentSnap = { ...currentSnap, positionMs: 19_450 };
  const retRes = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'return_to_headphones' },
  });
  assert.equal(retRes.status, 200);
  assert.equal(retRes.json().relayPickup.positionMs, 19_450);
  assert.equal(retRes.json().relayPickup.pausedConfirmed, true);
  assert.equal(queueBridge.getStatus({ datasetId, memberId: owner }).attached, false);
  assert.equal(store.getQueueHead(datasetId, owner).positionMs, 19_450);
  assert.equal(store.getQueueHead(datasetId, owner).entriesRevision, stableEntriesRev);

  // 6. 外部 Mac / 旧 iPhone 接管播放 -> 桥接立即脱钩，6,000 首队列完整零截断
  await desktopService.resumeSharedQueue({ entryId: 'q6k-42', positionMs: 0 });
  assert.equal(queueBridge.getStatus({ datasetId, memberId: owner }).attached, true);
  queueBridge.observePlaybackSnapshot(
    makePlaybackSnapshot({
      state: 'playing',
      currentTrack: { id: 'netease:legacy-iphone-999', title: '旧 iPhone 点播', artists: ['他端'], album: '', durationMs: 210_000 },
      positionMs: 1_000,
    }),
  );
  assert.equal(queueBridge.getStatus({ datasetId, memberId: owner }).attached, false);
  assert.equal(store.getQueueHead(datasetId, owner).totalEntries, TOTAL);
});

test('MO706-C14 ②B >4 MiB 无损本机独占音频流式分片上传 + 真实 OneTempRelaySourceServer/UpnpMediaServer/UpnpOutputAdapter + 模拟 N200 端到端透传、失败、回读与撤权', async (t) => {
  const workDir = createTempDir('mb-one-c14-mock-n200-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const certDir = path.join(workDir, 'certs');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(certDir, { recursive: true });
  const tls = generateSelfSignedCert(certDir);

  // 1. 启动隔离的回环模拟 UPnP MediaRenderer（Mock N200 on 127.0.0.1:0）
  // 保持生产 UpnpRendererClient RFC1918 安全检查 0 改动：仅在测试层把 SOAP 调用与媒体对端地址重定向到 127.0.0.1 回环，
  // 真实运行 UpnpOutputAdapter + UpnpMediaServer(proxyPassthrough) + OneTempRelaySourceServer 全链路 TCP/HTTP 流！
  const mockN200State = {
    uri: '',
    transportState: 'STOPPED' as 'PLAYING' | 'PAUSED_PLAYBACK' | 'STOPPED',
    relTime: '00:00:42',
    failSetUriCount: 0,
    soapActions: [] as string[],
  };
  const mockN200Server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const soapAction = String(req.headers.soapaction ?? '').replace(/"/gu, '');
      const actionName = soapAction.split('#')[1] ?? '';
      mockN200State.soapActions.push(actionName);

      if (actionName === 'SetAVTransportURI') {
        if (mockN200State.failSetUriCount > 0) {
          mockN200State.failSetUriCount -= 1;
          res.writeHead(500, { 'Content-Type': 'text/xml; charset="utf-8"' });
          res.end('<s:Envelope><s:Body><s:Fault><faultstring>Mock N200 busy</faultstring></s:Fault></s:Body></s:Envelope>');
          return;
        }
        const m = /<CurrentURI>([^<]*)<\/CurrentURI>/u.exec(body);
        mockN200State.uri = m ? m[1]!.replace(/&amp;/gu, '&') : '';
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end('<s:Envelope><s:Body><u:SetAVTransportURIResponse/></s:Body></s:Envelope>');
        return;
      }
      if (actionName === 'Play') {
        mockN200State.transportState = 'PLAYING';
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end('<s:Envelope><s:Body><u:PlayResponse/></s:Body></s:Envelope>');
        return;
      }
      if (actionName === 'Pause') {
        mockN200State.transportState = 'PAUSED_PLAYBACK';
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end('<s:Envelope><s:Body><u:PauseResponse/></s:Body></s:Envelope>');
        return;
      }
      if (actionName === 'Stop') {
        mockN200State.transportState = 'STOPPED';
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end('<s:Envelope><s:Body><u:StopResponse/></s:Body></s:Envelope>');
        return;
      }
      if (actionName === 'GetTransportInfo') {
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end(
          `<s:Envelope><s:Body><u:GetTransportInfoResponse><CurrentTransportState>${mockN200State.transportState}</CurrentTransportState><CurrentTransportStatus>OK</CurrentTransportStatus></u:GetTransportInfoResponse></s:Body></s:Envelope>`,
        );
        return;
      }
      if (actionName === 'GetPositionInfo') {
        res.writeHead(200, { 'Content-Type': 'text/xml; charset="utf-8"' });
        res.end(
          `<s:Envelope><s:Body><u:GetPositionInfoResponse><TrackDuration>00:02:00</TrackDuration><TrackURI>${mockN200State.uri}</TrackURI><RelTime>${mockN200State.relTime}</RelTime></u:GetPositionInfoResponse></s:Body></s:Envelope>`,
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => mockN200Server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => mockN200Server.close(() => resolve())));
  const mockPort = (mockN200Server.address() as { port: number }).port;
  const mockSoapEndpoint = `http://127.0.0.1:${mockPort}/avt`;

  const sendSoapToMockN200 = async (action: string, innerXml = ''): Promise<string> => {
    const res = await fetch(mockSoapEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"urn:schemas-upnp-org:service:AVTransport:1#${action}"`,
      },
      body: `<s:Envelope><s:Body><u:${action}>${innerXml}</u:${action}></s:Body></s:Envelope>`,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Mock N200 SOAP ${action} HTTP ${res.status}`);
    return text;
  };

  // 将真实 UpnpMediaServer 绑定到 127.0.0.1 并接受 127.0.0.1 模拟 N200 拉流，不弱化生产 RFC1918 防护
  const origEnsure = UpnpMediaServer.prototype.ensureListeningForPeer;
  t.mock.method(UpnpMediaServer.prototype, 'ensureListeningForPeer', function (this: UpnpMediaServer) {
    return origEnsure.call(this, '127.0.0.1');
  });
  const origRegister = UpnpMediaServer.prototype.registerStream;
  t.mock.method(UpnpMediaServer.prototype, 'registerStream', function (this: UpnpMediaServer, desc: Omit<UpnpStreamDescriptor, 'token'>) {
    assert.equal(desc.mode, 'passthrough', '本机独占临时接力必须强制 passthrough 零转码');
    return origRegister.call(this, { ...desc, peerIp: '127.0.0.1' });
  });
  t.mock.method(UpnpRendererClient.prototype, 'setAvTransportUri', async (uri: string) => {
    await sendSoapToMockN200('SetAVTransportURI', `<CurrentURI>${uri.replace(/&/gu, '&amp;')}</CurrentURI>`);
  });
  t.mock.method(UpnpRendererClient.prototype, 'play', async () => {
    await sendSoapToMockN200('Play');
  });
  t.mock.method(UpnpRendererClient.prototype, 'pause', async () => {
    await sendSoapToMockN200('Pause');
  });
  t.mock.method(UpnpRendererClient.prototype, 'stop', async () => {
    await sendSoapToMockN200('Stop');
  });
  t.mock.method(UpnpRendererClient.prototype, 'getTransportInfo', async () => {
    const xml = await sendSoapToMockN200('GetTransportInfo');
    const st = /<CurrentTransportState>([^<]+)<\/CurrentTransportState>/u.exec(xml)?.[1] ?? 'STOPPED';
    return { state: st as any, status: 'OK' };
  });
  t.mock.method(UpnpRendererClient.prototype, 'getPositionInfo', async () => {
    const xml = await sendSoapToMockN200('GetPositionInfo');
    const uri = /<TrackURI>([^<]*)<\/TrackURI>/u.exec(xml)?.[1] ?? '';
    return { relTimeMs: 42_000, trackUri: uri, trackDurationMs: 120_000 };
  });

  // 2. 启动真实 UpnpOutputAdapter（故意打开 DSP 参数，以验证 forcePassthrough: true 仍强制 0 转码直传！）
  const dspConfig = createDefaultAudioDspConfig();
  dspConfig.output.softwareVolumeDb = -4;
  const dspStore: Pick<AudioDspStore, 'getConfig' | 'resolveSafeIrPath' | 'listManualUpnpDevices'> = {
    getConfig: () => dspConfig,
    resolveSafeIrPath: () => null,
    listManualUpnpDevices: () => [
      {
        udn: 'uuid:mock-n200-c14',
        friendlyName: 'Mock N200 (Loopback)',
        manufacturer: 'Aurender',
        modelName: 'N200',
        host: '10.0.0.42',
        port: mockPort,
        locationUrl: `http://10.0.0.42:${mockPort}/desc.xml`,
        avTransportControlUrl: `http://10.0.0.42:${mockPort}/avt`,
        renderingControlUrl: null,
        supportsGapless: false,
        supportsDsd: false,
      },
    ],
  };
  const logger = createLogger('error');
  const engine = new AudioEngineProcess(null, logger);
  const upnpAdapter = new UpnpOutputAdapter(engine, dspStore as AudioDspStore, logger);
  t.after(async () => {
    upnpAdapter.deselectZone();
    await upnpAdapter.shutdown();
  });
  const zoneId = upnpAdapter.listZones()[0]!.zoneId;
  upnpAdapter.selectZone(zoneId);

  // 3. 组装真实 OneSyncStore + OneTempRelaySourceServer + createDesktopZeroVolumeRelayPort + HTTPS Server
  const datasetId = randomUUID();
  const serverId = `server:${randomUUID()}`;
  const family = new FamilyDirectory(dataDir);
  const deviceOneA = randomUUID();
  let deviceOneActive = true;
  family.inventory([{ deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false }]);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: expIso }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      if (!deviceOneActive) throw new MobileServiceError(401, 'UNAUTHORIZED');
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {
      if (!deviceOneActive) throw new MobileServiceError(401, 'UNAUTHORIZED');
    },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.v1.sqlite'));
  t.after(() => store.close());
  const tempSource = new OneTempRelaySourceServer();
  t.after(() => tempSource.close());

  const relayPort = createDesktopZeroVolumeRelayPort({
    getPlaybackState: async () => {
      const obs = upnpAdapter.getSelectedZonePlaybackObservation();
      return makePlaybackSnapshot({
        state:
          obs?.state === 'playing'
            ? 'playing'
            : obs?.state === 'paused'
              ? 'paused'
              : 'idle',
        selectedZoneId: zoneId,
        positionMs: obs?.positionMs ?? 0,
      });
    },
    getAudioEngineSnapshot: async () =>
      ({
        telemetry: { backend: 'upnp', zoneId, deviceName: 'Mock N200 (Loopback)' },
      }) as any,
    pause: async () => {
      await upnpAdapter.pause();
    },
    resume: async () => {
      await upnpAdapter.resume();
    },
    next: async () => {},
    previous: async () => {},
    seek: async (ms) => {
      await upnpAdapter.seek(ms);
    },
    playLocalTrack: async () => ({ ok: false, message: 'unused' }),
    playNeteaseTrack: async () => {},
    tempSource,
    playTempRelayUrl: async ({ url, upload }) => {
      try {
        await upnpAdapter.play({
          mediaUrl: url,
          iconUrl: '',
          formatHint: upload.container,
          forcePassthrough: true,
          metadata: {
            id: `one-temp:${upload.uploadId}`,
            title: upload.title,
            artists: [...upload.artists],
            album: upload.album,
            ...(upload.durationMs !== null ? { durationMs: upload.durationMs } : {}),
          },
        });
        return { ok: true, message: 'ok' };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : 'mock n200 error' };
      }
    },
    assertDeviceStillBound: () => deviceOneActive,
  });

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port: makeEmptyPort(),
    relayPort,
    assertCurrent: () => {},
  });
  t.after(() => oneBackend.close());

  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: {
      async dispatch() {
        return { status: 404, headers: [['Content-Type', 'application/json']], body: new Uint8Array(Buffer.from('{}')) };
      },
    },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());

  const authOne = { Authorization: 'Bearer token-one-a' };

  // 4. 能力协商核验：保持旧 4 MiB 单次接口并公布 256 MiB / 1 MiB 流式分片能力
  const cap = (await httpsRequest(started.baseUrl, '/mobile/v1/one/capabilities', { headers: authOne })).json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(cap.features.relayTempUploadChunked, true);
  assert.equal(cap.limits.maxRelayTempUploadBytes, 4 * 1024 * 1024);
  assert.equal(cap.limits.maxRelayTempUploadStreamBytes, 256 * 1024 * 1024);
  assert.equal(cap.limits.maxRelayTempUploadChunkBytes, 1 * 1024 * 1024);

  // 旧接口（<= 4 MiB 单次 JSON）保持 100% 兼容
  const smallFlac = makeMinimalFlacBuffer(4096);
  const smallSha = createHash('sha256').update(smallFlac).digest('hex');
  const legacyUpload = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/temp-upload', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: {
      title: '旧单次小样',
      artists: ['Mousa One'],
      container: 'flac',
      durationMs: 10_000,
      sha256: smallSha,
      byteSize: smallFlac.byteLength,
      dataBase64: smallFlac.toString('base64'),
    },
  });
  assert.equal(legacyUpload.status, 200);
  assert.ok(legacyUpload.json().uploadId);

  // 5. 上传 5.25 MiB（> 4 MiB）无损 FLAC 分片（6 片：5 x 1 MiB + 256 KiB）并覆盖错位/未完/坏摘要失败路径
  const losslessBytes = makeMinimalFlacBuffer(5 * 1024 * 1024 + 256 * 1024);
  const losslessSha = createHash('sha256').update(losslessBytes).digest('hex');

  const createSessRes = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/temp-upload/sessions', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': 'c14-create-sess' },
    body: {
      title: '初光（24/96 本机独占母带）',
      artists: ['Mousa One'],
      album: '706 独占',
      container: 'flac',
      durationMs: 120_000,
      sha256: losslessSha,
      byteSize: losslessBytes.byteLength,
    },
  });
  assert.equal(createSessRes.status, 200);
  const sess = createSessRes.json();
  assert.equal(sess.chunkMaxBytes, MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes);
  assert.equal(sess.receivedBytes, 0);

  // 错位偏移量 -> 409 RELAY_UPLOAD_OFFSET_MISMATCH
  const badOffRes = await httpsRequest(
    started.baseUrl,
    `/mobile/v1/one/relay/temp-upload/sessions/${encodeURIComponent(sess.sessionId)}/chunk`,
    {
      method: 'PUT',
      headers: { ...authOne, [MOBILE_ONE_HEADERS.chunkOffset]: '1024' },
      rawBody: losslessBytes.subarray(0, 1024),
    },
  );
  assert.equal(badOffRes.status, 409);
  assert.equal(badOffRes.json().code, 'RELAY_UPLOAD_OFFSET_MISMATCH');
  assert.equal(badOffRes.json().detail.expectedOffset, 0);

  // 分片校验和错误 -> 400 RECEIPT_VERIFICATION_FAILED
  const badChunkShaRes = await httpsRequest(
    started.baseUrl,
    `/mobile/v1/one/relay/temp-upload/sessions/${encodeURIComponent(sess.sessionId)}/chunk`,
    {
      method: 'PUT',
      headers: {
        ...authOne,
        [MOBILE_ONE_HEADERS.chunkOffset]: '0',
        [MOBILE_ONE_HEADERS.chunkSha256]: '0'.repeat(64),
      },
      rawBody: losslessBytes.subarray(0, 1024),
    },
  );
  assert.equal(badChunkShaRes.status, 400);
  assert.equal(badChunkShaRes.json().code, 'RECEIPT_VERIFICATION_FAILED');

  // 未传完直接 commit -> 409 RELAY_UPLOAD_INCOMPLETE
  const prematureCommit = await httpsRequest(
    started.baseUrl,
    `/mobile/v1/one/relay/temp-upload/sessions/${encodeURIComponent(sess.sessionId)}/commit`,
    { method: 'POST', headers: { ...authOne, 'Idempotency-Key': randomUUID() } },
  );
  assert.equal(prematureCommit.status, 409);
  assert.equal(prematureCommit.json().code, 'RELAY_UPLOAD_INCOMPLETE');

  // 按 1 MiB 原始二进制逐片上传全部 5.25 MiB
  const CHUNK_SIZE = MOBILE_ONE_LIMITS.maxRelayTempUploadChunkBytes;
  for (let offset = 0; offset < losslessBytes.byteLength; offset += CHUNK_SIZE) {
    const slice = losslessBytes.subarray(offset, Math.min(offset + CHUNK_SIZE, losslessBytes.byteLength));
    const sliceSha = createHash('sha256').update(slice).digest('hex');
    const putRes = await httpsRequest(
      started.baseUrl,
      `/mobile/v1/one/relay/temp-upload/sessions/${encodeURIComponent(sess.sessionId)}/chunk`,
      {
        method: 'PUT',
        headers: {
          ...authOne,
          [MOBILE_ONE_HEADERS.chunkOffset]: String(offset),
          [MOBILE_ONE_HEADERS.chunkSha256]: sliceSha,
        },
        rawBody: slice,
      },
    );
    assert.equal(putRes.status, 200);
    assert.equal(putRes.json().receivedBytes, offset + slice.byteLength);
  }

  // 提交并做磁盘流式 SHA-256 核验 + 幂等重放
  const commitKey = 'c14-commit-lossless';
  const commitRes = await httpsRequest(
    started.baseUrl,
    `/mobile/v1/one/relay/temp-upload/sessions/${encodeURIComponent(sess.sessionId)}/commit`,
    { method: 'POST', headers: { ...authOne, 'Idempotency-Key': commitKey } },
  );
  assert.equal(commitRes.status, 200);
  const uploaded = commitRes.json();
  assert.equal(uploaded.byteSize, losslessBytes.byteLength);
  assert.equal(uploaded.sha256, losslessSha);
  assert.equal(uploaded.container, 'flac');

  const commitReplay = await httpsRequest(
    started.baseUrl,
    `/mobile/v1/one/relay/temp-upload/sessions/${encodeURIComponent(sess.sessionId)}/commit`,
    { method: 'POST', headers: { ...authOne, 'Idempotency-Key': commitKey } },
  );
  assert.equal(commitReplay.status, 200);
  assert.equal(commitReplay.json().replayed, true);
  assert.equal(commitReplay.json().uploadId, uploaded.uploadId);

  // 确认仅写入私有 one-relay-temp 目录，staging .part 已移走，零正式曲库写入
  const stagingDir = path.join(dataDir, 'one-relay-temp', 'staging');
  assert.equal(existsSync(stagingDir) ? readdirSync(stagingDir).length : 0, 0);

  // 6. 模拟 N200 SetAVTransportURI 失败（含一次 Stop 后重试均失败）-> 503 RELAY_UNAVAILABLE 且立即释放临时授权（零泄漏）
  mockN200State.failSetUriCount = 2;
  const failHandoff = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'handoff_to_home', target: { tempUploadId: uploaded.uploadId } },
  });
  assert.equal(failHandoff.status, 503);
  assert.equal(failHandoff.json().code, 'RELAY_UNAVAILABLE');
  assert.equal(tempSource.activeGrantCount(), 0, '接收端拒绝时必须立即回收临时音频授权');

  // 7. 正常投送到模拟 N200：走真实 UpnpOutputAdapter -> UpnpMediaServer -> OneTempRelaySourceServer 无损透传！
  const okHandoff = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'handoff_to_home', target: { tempUploadId: uploaded.uploadId } },
  });
  assert.equal(okHandoff.status, 200);
  assert.equal(okHandoff.json().state.track.source, 'temp_one_upload');
  assert.equal(okHandoff.json().state.track.tempUploadId, uploaded.uploadId);
  assert.ok(mockN200State.uri.startsWith('http://127.0.0.1:'), `Mock N200 应收到真实 UpnpMediaServer URL: ${mockN200State.uri}`);
  assert.ok(mockN200State.uri.endsWith('.flac'), '必须保持原生 .flac 透传而非转码');
  assert.equal(mockN200State.transportState, 'PLAYING');

  // 模拟 N200 实际通过 HTTP 拉取 Range 206 与完整 5.25 MiB 字节，核验 0 转码与比特一致！
  const rangeResp = await fetch(mockN200State.uri, { headers: { Range: 'bytes=0-65535' } });
  assert.equal(rangeResp.status, 206);
  assert.ok((rangeResp.headers.get('contentfeatures.dlna.org') ?? '').includes('DLNA.ORG_CI=0'), '必须标记 DLNA.ORG_CI=0 原样无转码');
  const rangeBuf = Buffer.from(await rangeResp.arrayBuffer());
  assert.equal(rangeBuf.byteLength, 65_536);
  assert.equal(rangeBuf.subarray(0, 4).toString('ascii'), 'fLaC');

  const fullResp = await fetch(mockN200State.uri);
  assert.equal(fullResp.status, 200);
  const fullBuf = Buffer.from(await fullResp.arrayBuffer());
  assert.equal(fullBuf.byteLength, losslessBytes.byteLength);
  assert.equal(createHash('sha256').update(fullBuf).digest('hex'), losslessSha, '模拟 N200 读回字节必须与 5.25 MiB 原始无损文件 100% 比特一致');

  // 8. 主动切回耳机（return_to_headphones）：同步暂停并回读 Mock N200 GetPositionInfo（42,000 ms），并立即撤销临时流！
  const activeStreamUrl = mockN200State.uri;
  const pickupRes = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'return_to_headphones' },
  });
  assert.equal(pickupRes.status, 200);
  assert.equal(pickupRes.json().relayPickup.positionMs, 42_000);
  assert.equal(pickupRes.json().relayPickup.positionSource, 'upnp_get_position_info');
  assert.equal(pickupRes.json().relayPickup.pausedConfirmed, true);
  assert.equal(mockN200State.transportState, 'PAUSED_PLAYBACK');
  assert.equal(tempSource.activeGrantCount(), 0);
  const afterPickupFetch = await fetch(activeStreamUrl);
  assert.ok(afterPickupFetch.status === 404 || afterPickupFetch.status === 410, `切回耳机后旧流必须不可再读，实际 ${afterPickupFetch.status}`);

  // 9. 设备撤权：活跃临时流立即拆断 + 进行中未提交 .part 与已提交临时文件全部从磁盘销毁
  const badShaSess = store.createTempUploadSession(
    { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
    {
      title: '进行中草稿',
      artists: ['Mousa One'],
      album: '',
      container: 'wav',
      durationMs: 60_000,
      sha256: 'f'.repeat(64),
      byteSize: 8192,
    },
  );
  store.appendTempUploadChunk(
    { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
    { sessionId: badShaSess.sessionId, offset: 0, chunk: Buffer.alloc(4096, 1) },
  );
  // 再次起流后执行撤权
  const okHandoff2 = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOne, 'Idempotency-Key': randomUUID() },
    body: { action: 'handoff_to_home', target: { tempUploadId: uploaded.uploadId } },
  });
  assert.equal(okHandoff2.status, 200);
  assert.equal(tempSource.activeGrantCount(), 1);
  const streamUrlBeforeRevoke = mockN200State.uri;

  deviceOneActive = false;
  relayPort.onDeviceRevoked?.(datasetId, deviceOneA, 1);
  store.purgeDeviceEpochsUpTo(datasetId, deviceOneA, 1);
  assert.equal(tempSource.activeGrantCount(), 0);
  const afterRevokeFetch = await fetch(streamUrlBeforeRevoke);
  assert.ok(afterRevokeFetch.status === 403 || afterRevokeFetch.status === 404 || afterRevokeFetch.status === 410);
  assert.equal(readdirSync(stagingDir).length, 0, '撤权后 staging .part 必须彻底清理');
  const tempRootFiles = readdirSync(path.join(dataDir, 'one-relay-temp')).filter((f) => f !== 'staging');
  assert.equal(tempRootFiles.length, 0, '撤权后已提交临时音频必须彻底清理');
});
