import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import {
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_LIMITS,
  type MobileOneQueueEntryInput,
  type MousaHeartPlaylistEntry,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../packages/bridge-core/src/mobile/types.js';

function createTempDir(prefix: string): string {
  const storage = buildStoragePolicy();
  const tempRoot = storage.check(process.env.TMPDIR!, { mustExist: true });
  return mkdtempSync(path.join(tempRoot, prefix));
}

function generateSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'dev.key');
  const certPath = path.join(dir, 'dev.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
}

function makeMinimalFlac(seedByte: number): Buffer {
  const buf = Buffer.alloc(4096, seedByte);
  Buffer.from('fLaC', 'ascii').copy(buf, 0);
  buf.writeUInt32BE(0x80000022, 4);
  buf.writeUInt16BE(4096, 8);
  buf.writeUInt16BE(4096, 10);
  buf.fill(0, 12, 18);
  const sr = 44100;
  const ch = 1; // 2ch
  const bps = 15; // 16bit
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = (bps & 0x0f) << 4;
  buf.writeUInt32BE(44100, 22);
  return buf;
}

function httpsRequest(
  baseUrl: string,
  reqPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer; json(): any }> {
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

test('MO-02/04/05/07 Batch 2 全链路：增量目录、歌单跟进部分隔离、跨端冲突、6,000 首共享队列与固定随机轮次、iPhone 轻量探测与成员隔离', async (t) => {
  const workDir = createTempDir('mb-one-batch2-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const libraryRoot = path.join(workDir, 'library');
  const dataDir = path.join(workDir, 'data');
  mkdirSync(libraryRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(libraryRoot, 'a.flac'), makeMinimalFlac(0x41));
  writeFileSync(path.join(libraryRoot, 'd.flac'), makeMinimalFlac(0x44));
  writeFileSync(path.join(libraryRoot, 'c.flac'), makeMinimalFlac(0x43));

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const devicePhoneA = randomUUID();
  const deviceOneB = randomUUID();

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-甲', revoked: false },
    { deviceId: devicePhoneA, deviceEpoch: 1, deviceName: 'iPhone-甲', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-乙', revoked: false },
  ]);
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  family.confirm(deviceOneB, 1, family.status(deviceOneB, 1)!.handoff!);
  // 登记各自机型，验证 iPhone 访问 /one/capabilities 不会误变成 mousa_one
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(devicePhoneA, 1, new Map([['model', 'iPhone18,4'], ['clientKind', 'ios']]));
  family.contact(deviceOneB, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['token-phone-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devicePhoneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'hp', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['token-one-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);

  const mockAuth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  const uuidA = randomUUID();
  const uuidD = randomUUID();
  const uuidC = randomUUID();
  const recAmb = 'rec:ambiguous';
  const recA = 'rec:solo-a';

  const makeTrack = (
    uuid: string,
    rel: string,
    title: string,
    recordingId: string,
    ver: string,
    rev: string,
  ): MobileOneCatalogTrackRecord => ({
    datasetId,
    source: 'local',
    trackId: `mt:${datasetId}:${uuid}:grp`,
    localTrackUuid: uuid,
    sourceItemId: `ls:${datasetId}:${uuid}`,
    assetId: `asset:${uuid}`,
    recordingId,
    versionId: ver,
    contentRevision: rev,
    fileRevision: '1',
    title,
    artists: ['Mousa One'],
    album: 'Batch 2',
    albumArtist: 'Mousa One',
    editionLabel: '44.1kHz · 16-bit · FLAC',
    durationMs: 60_000,
    audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 200, totalFrames: null, lossless: true },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: libraryRoot,
    relativePath: rel,
    available: true,
  });

  const trackA = makeTrack(uuidA, 'a.flac', '初光 A', recA, 'lv:aaa', 'lc:aaa');
  const trackD = makeTrack(uuidD, 'd.flac', '同名多版 1', recAmb, 'lv:ddd', 'lc:ddd');
  const trackC = makeTrack(uuidC, 'c.flac', '同名多版 2', recAmb, 'lv:ccc', 'lc:ccc');
  let catalogTracks = [trackA, trackD];
  let ledgerWatermark = 10;
  let deltaUpserts: MobileOneCatalogTrackRecord[] = [];
  let deltaTombstones: string[] = [];

  const hearts = new Map<string, Map<string, MousaHeartPlaylistEntry>>([
    [owner, new Map()],
    [memberB.id, new Map()],
  ]);

  const port: MobileOnePort = {
    async getLibraryRevision() { return String(ledgerWatermark); },
    async listCatalogDelta(_ds, input) {
      if (input.sinceLedgerRowId !== null) {
        if (input.sinceLedgerRowId > ledgerWatermark) {
          return { ledgerWatermark, totalInSnapshot: null, upserts: [], tombstones: [], hasMore: false, resetRequired: true };
        }
        return {
          ledgerWatermark,
          totalInSnapshot: null,
          upserts: input.sinceLedgerRowId < ledgerWatermark ? deltaUpserts : [],
          tombstones: input.sinceLedgerRowId < ledgerWatermark ? deltaTombstones : [],
          hasMore: false,
          resetRequired: false,
        };
      }
      const slice = catalogTracks.slice(input.offset, input.offset + input.limit);
      return {
        ledgerWatermark,
        totalInSnapshot: catalogTracks.length,
        upserts: slice,
        tombstones: [],
        hasMore: input.offset + slice.length < catalogTracks.length,
        resetRequired: false,
      };
    },
    async findTracksByIds(_ds, ids) {
      const set = new Set(ids);
      return [...catalogTracks, trackC].filter((tr, idx, arr) => set.has(tr.trackId) && arr.findIndex((x) => x.trackId === tr.trackId) === idx);
    },
    async findTracksByTitle(_ds, q) {
      return catalogTracks.filter((tr) => tr.title.includes(q));
    },
    async findTracksByRecordingIds(_ds, recIds) {
      const map = new Map<string, MobileOneCatalogTrackRecord[]>();
      const all = [trackA, trackD, trackC];
      for (const r of recIds) map.set(r, all.filter((tr) => tr.recordingId === r));
      return map;
    },
    async getLoudness() { return { found: false }; },
    async listMemberHearts(memberId) { return [...(hearts.get(memberId)?.values() ?? [])]; },
    async setMemberHeart(input) {
      const bucket = hearts.get(input.memberId)!;
      const recId = input.recordingId ?? input.track?.recordingId ?? recA;
      const now = Date.now();
      if (input.liked) {
        bucket.set(recId, {
          recording: { recordingId: recId, workKey: recId, title: input.track?.title ?? '初光 A', artists: ['Mousa One'], versionMarkers: [], language: 'zh', sources: [] },
          sources: [{ sourceKind: 'local', sourceEntityId: input.track?.localTrackUuid ?? uuidA, likedAt: now, firstObservedAt: now }],
          firstObservedAt: now,
          updatedAt: now,
        });
      } else {
        bucket.delete(recId);
      }
      return { recordingId: recId, liked: input.liked, replayed: false, applied: true, supersededByNewer: false, candidates: [trackA, trackD, trackC].filter((x) => x.recordingId === recId) };
    },
  };

  const store = new OneSyncStore(path.join(dataDir, 'mousa-one-sync.v1.sqlite'));
  t.after(() => store.close());

  const oneBackend = createMobileOneBackend({
    auth: mockAuth,
    family,
    store,
    port,
    assertCurrent() {},
  });
  const server = createMobileHttpsServer({
    tls: generateSelfSignedCert(workDir),
    host: '127.0.0.1',
    port: 0,
    backend: { async dispatch() { return { status: 200, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') }; } },
    mousaOne: oneBackend,
  });
  const listening = await server.start();
  t.after(async () => { await server.close(); });

  // 1. iPhone 轻量探测 capabilities：保持 deviceType='ios'，并列出同成员 Mousa One 设备
  const phoneCap = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/capabilities?clientKind=ios&model=iPhone18,4', {
    headers: { Authorization: 'Bearer token-phone-a' },
  })).json();
  assert.equal(phoneCap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(phoneCap.deviceType, 'ios');
  assert.equal(phoneCap.features.catalogDelta, true);
  assert.equal(phoneCap.features.longQueueRounds, true);
  assert.equal(phoneCap.memberOneDevices.length, 1);
  assert.equal(phoneCap.memberOneDevices[0].deviceId, deviceOneA);

  // 2. MO-02 增量目录同步：先分页快照 -> 再增删增量 -> 过期游标 409
  const snap1 = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/catalog/delta?limit=1', {
    headers: { Authorization: 'Bearer token-one-a' },
  })).json();
  assert.equal(snap1.mode, 'snapshot');
  assert.equal(snap1.totalInSnapshot, 2);
  assert.equal(snap1.upserts.length, 1);
  assert.equal(snap1.hasMore, true);

  const snap2 = (await httpsRequest(listening.baseUrl, `/mobile/v1/one/catalog/delta?limit=1&sinceCursor=${encodeURIComponent(snap1.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-one-a' },
  })).json();
  assert.equal(snap2.mode, 'snapshot');
  assert.equal(snap2.upserts.length, 1);
  assert.equal(snap2.hasMore, false);

  // 新增 trackC 并删除 trackD -> 增量仅返回 1 upsert + 1 tombstone
  catalogTracks = [trackA, trackC];
  ledgerWatermark = 12;
  deltaUpserts = [trackC];
  deltaTombstones = [trackD.trackId];
  const inc1 = (await httpsRequest(listening.baseUrl, `/mobile/v1/one/catalog/delta?limit=100&sinceCursor=${encodeURIComponent(snap2.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-one-a' },
  })).json();
  assert.equal(inc1.mode, 'delta');
  assert.equal(inc1.upserts.length, 1);
  assert.equal(inc1.upserts[0].trackId, trackC.trackId);
  assert.deepEqual(inc1.tombstones, [trackD.trackId]);

  // 3. MO-04 / MO-07 歌单跟进（单项多版/失效隔离，不打垮整单）+ 保留独立（取消跟进不删红心）+ 冲突解决
  await httpsRequest(listening.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: { recordingId: recA, trackId: trackA.trackId, versionId: trackA.versionId, contentRevision: trackA.contentRevision, liked: true },
  });

  const followRes = await httpsRequest(listening.baseUrl, '/mobile/v1/one/playlists/follow', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-phone-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetDeviceId: deviceOneA,
      playlistId: 'pl:roadtrip',
      playlistTitle: '自驾无损',
      source: 'personal',
      items: [
        { trackId: trackA.trackId, versionId: trackA.versionId, contentRevision: trackA.contentRevision },
        { recordingId: recAmb, title: '同名多版' },
        { trackId: 'mt:missing', versionId: 'lv:missing', contentRevision: 'lc:missing' },
      ],
    },
  });
  assert.equal(followRes.status, 200);
  const followBody = followRes.json();
  assert.equal(followBody.accepted.length, 1);
  assert.equal(followBody.ambiguous.length, 1);
  assert.equal(followBody.unavailable.length, 1);
  assert.equal(followBody.follow.resolvedCount, 1);

  const followsList = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/playlists/follows', {
    headers: { Authorization: 'Bearer token-phone-a' },
  })).json();
  assert.equal(followsList.follows.length, 1);

  // 冲突台账自动记录了歧义选版冲突 -> 显式 select_edition 解决
  const conflictsOpen = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/conflicts', {
    headers: { Authorization: 'Bearer token-one-a' },
  })).json();
  assert.equal(conflictsOpen.openCount, 1);
  assert.equal(conflictsOpen.items[0].kind, 'edition_selection_required');

  const resolveConflictRes = await httpsRequest(listening.baseUrl, '/mobile/v1/one/conflicts/resolve', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: {
      conflictId: conflictsOpen.items[0].conflictId,
      resolution: 'select_edition',
      selectedTrackId: trackC.trackId,
      selectedVersionId: trackC.versionId,
      selectedContentRevision: trackC.contentRevision,
    },
  });
  assert.equal(resolveConflictRes.status, 200);
  assert.equal(resolveConflictRes.json().conflict.status, 'resolved');

  // 取消歌单跟进：trackA 因仍有红心，retainedByOtherCount = 1，绝不误释放！
  const unfollowRes = await httpsRequest(listening.baseUrl, '/mobile/v1/one/playlists/unfollow', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-phone-a', 'Idempotency-Key': randomUUID() },
    body: { targetDeviceId: deviceOneA, playlistId: 'pl:roadtrip' },
  });
  assert.equal(unfollowRes.status, 200);
  assert.equal(unfollowRes.json().retainedByOtherCount, 1);

  // 4. MO-05 成员隔离超 5,000 项共享队列（6,000 首分块原子提交 + 固定随机轮次 + 字节预算分页 + 局部编辑不截断 + 冲突拦截 + 跨成员隔离）
  const makeBatch = (start: number, count: number): MobileOneQueueEntryInput[] =>
    Array.from({ length: count }, (_, idx) => {
      const n = start + idx;
      return {
        entryId: `qe:${n}`,
        source: 'local',
        trackId: `mt:${datasetId}:t-${n}:g`,
        versionId: `lv:v-${n}`,
        contentRevision: `lc:c-${n}`,
        title: `Track ${n}`,
        artist: 'Mousa One',
        album: 'Long Queue 6000',
        durationMs: 180_000,
      };
    });

  const stageStart = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', replaceStage: 'start', entries: makeBatch(0, 1000) },
  })).json();
  assert.equal(stageStart.stagedOnly, true);
  assert.equal(stageStart.stagedCount, 1000);
  const sid = stageStart.stagingSessionId;

  for (let chunk = 1; chunk < 5; chunk++) {
    const app = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/queue/mutate', {
      method: 'POST',
      headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
      body: { action: 'replace_all', replaceStage: 'append', stagingSessionId: sid, entries: makeBatch(chunk * 1000, 1000) },
    })).json();
    assert.equal(app.stagedOnly, true);
    assert.equal(app.stagedCount, (chunk + 1) * 1000);
  }

  const commit6000 = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: {
      action: 'replace_all',
      replaceStage: 'commit',
      stagingSessionId: sid,
      entries: makeBatch(5000, 1000),
      currentEntryId: 'qe:3456',
      positionMs: 42_000,
      shuffleMode: 'round',
      repeatMode: 'all',
    },
  })).json();
  assert.equal(commit6000.stagedOnly, false);
  assert.equal(commit6000.head.totalEntries, 6000);
  assert.equal(commit6000.head.currentEntryId, 'qe:3456');
  assert.equal(commit6000.head.currentIndex, 0, '开启固定随机轮次时当前曲目固定在 roundIndex=0');
  assert.equal(commit6000.head.shuffleMode, 'round');
  assert.equal(commit6000.head.repeatMode, 'all');

  // 成员甲手机与 706 读取到完全一致的队列头与以当前曲目为中心的字节受控窗口（<= 512 KiB）
  const qState = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/queue/state?windowRadius=20', {
    headers: { Authorization: 'Bearer token-phone-a' },
  })).json();
  assert.equal(qState.head.totalEntries, 6000);
  assert.equal(qState.head.roundId, commit6000.head.roundId);
  assert.equal(qState.window.entries[0].entryId, 'qe:3456');
  assert.ok(qState.window.byteLength <= MOBILE_ONE_LIMITS.maxQueuePageBytes);
  assert.ok(qState.window.nextCursor !== null);

  // 分页读取窗口：下一页不重不漏
  const qWin2 = (await httpsRequest(listening.baseUrl, `/mobile/v1/one/queue/window?limit=100&cursor=${encodeURIComponent(qState.window.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-one-a' },
  })).json();
  assert.equal(qWin2.window.entries.length, 100);
  assert.equal(qWin2.window.startIndex, qState.window.endIndex + 1);
  assert.ok(qWin2.window.byteLength <= MOBILE_ONE_LIMITS.maxQueuePageBytes);

  // 局部 insert_next 绝不截断其余 6,000 首 -> 变成 6,001 首！
  const insertNext = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-phone-a', 'Idempotency-Key': randomUUID() },
    body: {
      action: 'insert_next',
      expectedQueueRevision: commit6000.head.queueRevision,
      entries: makeBatch(9000, 1),
    },
  })).json();
  assert.equal(insertNext.head.totalEntries, 6001);

  // 拿着旧队列修订发起变更 -> 409 QUEUE_REVISION_CONFLICT 且记录冲突；旧游标分页 -> 409 QUEUE_REVISION_CONFLICT
  const staleMutate = await httpsRequest(listening.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: { action: 'set_cursor', expectedQueueRevision: commit6000.head.queueRevision, positionMs: 50_000 },
  });
  assert.equal(staleMutate.status, 409);
  assert.equal(staleMutate.json().code, 'QUEUE_REVISION_CONFLICT');
  assert.ok(typeof staleMutate.json().detail.conflictId === 'string');

  const staleWindow = await httpsRequest(listening.baseUrl, `/mobile/v1/one/queue/window?limit=50&cursor=${encodeURIComponent(qState.window.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(staleWindow.status, 409);
  assert.equal(staleWindow.json().code, 'QUEUE_REVISION_CONFLICT');

  // 成员乙队列完全独立（0 首，绝不串队列）
  const memberBQueue = (await httpsRequest(listening.baseUrl, '/mobile/v1/one/queue/state', {
    headers: { Authorization: 'Bearer token-one-b' },
  })).json();
  assert.equal(memberBQueue.head.totalEntries, 0);
  assert.equal(memberBQueue.window.entries.length, 0);

  // 静默确认不会影响原 SHA256 计算工具导入
  assert.equal(createHash('sha256').update('ok').digest('hex').length, 64);
});
