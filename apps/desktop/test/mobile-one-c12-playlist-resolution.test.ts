import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import type { MobileOnePlaylistFollowItemInput } from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { createMousaOneDesktopService } from '../src/main/mousa-one-desktop-ipc.js';
import type {
  MobileOnePersonalPlaylistProvider,
  MobileOnePersonalPlaylistSnapshotResult,
} from '../src/main/mobile-one-personal-playlists.js';
import { OneSyncStore, oneEditionItemId } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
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
  const ch = 1;
  const bps = 15;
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

test('MO706-C12 选版后本地与权威个人歌单即时生效（D/A/D、显式版本与重复位置保留、重复待办收敛、迟到相反选择拒绝、成员隔离与退订）', async (t) => {
  const workDir = createTempDir('mb-one-c12-resolved-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const libraryRoot = path.join(workDir, 'library');
  const dataDir = path.join(workDir, 'data');
  mkdirSync(libraryRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const deviceOneB = randomUUID();

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-甲', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-乙', revoked: false },
  ]);
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  family.confirm(deviceOneB, 1, family.status(deviceOneB, 1)!.handoff!);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(deviceOneB, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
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

  const makeTrack = (id: string, recordingId: string, title: string): MobileOneCatalogTrackRecord => {
    const uuid = randomUUID();
    const rel = `${id}.flac`;
    writeFileSync(path.join(libraryRoot, rel), makeMinimalFlac(id === 'a' ? 0x41 : 0x44));
    return {
      datasetId,
      source: 'local',
      trackId: `local:${id}`,
      localTrackUuid: uuid,
      sourceItemId: id,
      assetId: `asset:${uuid}`,
      recordingId,
      versionId: `ver:${id}`,
      contentRevision: `rev:${id}`,
      fileRevision: '1',
      title,
      artists: ['测试艺人'],
      album: '测试专辑',
      albumArtist: '测试艺人',
      editionLabel: 'FLAC',
      durationMs: 96_000,
      audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 800, totalFrames: 44100, lossless: true },
      isCueSegment: false,
      cueRange: null,
      sourceRootPath: libraryRoot,
      relativePath: rel,
      available: true,
    };
  };

  const trackA = makeTrack('a', 'rec:chuguang', '初光 A');
  const trackD = makeTrack('d', 'rec:chuguang', '初光 D');
  const allTracks = [trackA, trackD];

  const waitingItem: MobileOnePlaylistFollowItemInput = { recordingId: 'rec:chuguang', title: '初光' };
  const exactAItem: MobileOnePlaylistFollowItemInput = {
    trackId: trackA.trackId,
    versionId: trackA.versionId,
    contentRevision: trackA.contentRevision,
    recordingId: trackA.recordingId,
  };

  let authoritativePersonalState: MobileOnePersonalPlaylistSnapshotResult = {
    status: 'ready',
    playlistId: 'pl-auth',
    playlistTitle: '权威个人周末',
    sourceRevision: 'rev:1',
    items: [waitingItem, exactAItem, waitingItem],
  };

  const personalPlaylistProvider: MobileOnePersonalPlaylistProvider = {
    async readAuthoritativePlaylist(input) {
      if (input.playlistId !== 'pl-auth') {
        return { status: 'unchanged', playlistId: input.playlistId, sourceRevision: input.knownSourceRevision ?? 'rev:1' };
      }
      if (
        authoritativePersonalState.status === 'ready' &&
        input.knownSourceRevision &&
        input.knownSourceRevision === authoritativePersonalState.sourceRevision
      ) {
        return { status: 'unchanged', playlistId: input.playlistId, sourceRevision: authoritativePersonalState.sourceRevision };
      }
      return authoritativePersonalState;
    },
  };

  const port: MobileOnePort = {
    async getLibraryRevision() { return '1'; },
    async findTracksByIds(_ds, ids) {
      return allTracks.filter((tr) => ids.includes(tr.trackId) || ids.includes(tr.sourceItemId) || (tr.localTrackUuid !== null && ids.includes(tr.localTrackUuid)));
    },
    async findTracksByTitle(_ds, q) {
      return allTracks.filter((tr) => tr.title.includes(q));
    },
    async findTracksByRecordingIds(_ds, recIds) {
      const map = new Map<string, MobileOneCatalogTrackRecord[]>();
      for (const recId of recIds) map.set(recId, allTracks.filter((tr) => tr.recordingId === recId));
      return map;
    },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'rec:chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: allTracks };
    },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.v1.sqlite'));
  t.after(() => store.close());

  const desktopService = createMousaOneDesktopService({
    family,
    store,
    port,
    personalPlaylistProvider,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => owner,
    enabled: () => true,
  });

  const oneBackend = createMobileOneBackend({
    auth: mockAuth,
    family,
    store,
    port,
    personalPlaylistProvider,
    assertCurrent: () => {},
  });
  t.after(() => oneBackend.close());

  const tls = generateSelfSignedCert(workDir);
  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: {
      async dispatch() {
        return { status: 404, headers: [['Content-Type', 'application/json; charset=utf-8']], body: new Uint8Array(Buffer.from('{}')) };
      },
    },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());
  const baseUrl = started.baseUrl;

  const callApi = async (
    reqPath: string,
    opts?: { method?: string; token?: string; body?: unknown; key?: string },
  ) =>
    httpsRequest(baseUrl, `/mobile/v1/one/${reqPath}`, {
      method: opts?.method ?? (opts?.body !== undefined ? 'POST' : 'GET'),
      headers: {
        Authorization: `Bearer ${opts?.token ?? 'token-one-a'}`,
        ...(opts?.body !== undefined ? { 'Idempotency-Key': opts?.key ?? randomUUID() } : {}),
      },
      ...(opts?.body !== undefined ? { body: opts.body } : {}),
    });

  // =========================================================================
  // 1. 本地歌单（source: 'local'）：[待选, 显式 A, 待选] + 另一本地歌单 + 成员乙同录音歌单
  // =========================================================================
  const followLocal = await callApi('playlists/follow', {
    body: {
      targetDeviceId: deviceOneA,
      playlistId: 'pl-local',
      playlistTitle: '本地周末',
      source: 'local',
      items: [waitingItem, exactAItem, waitingItem],
    },
  });
  assert.equal(followLocal.status, 200);
  // 再次提交相同歌单也不产生重复待办
  const followLocalAgain = await callApi('playlists/follow', {
    body: {
      targetDeviceId: deviceOneA,
      playlistId: 'pl-local',
      playlistTitle: '本地周末',
      source: 'local',
      items: [waitingItem, exactAItem, waitingItem],
    },
  });
  assert.equal(followLocalAgain.status, 200);

  // 第二个同成员歌单也包含同一录音待选（形成同录音 2 条待办）
  const followSecond = await callApi('playlists/follow', {
    body: {
      targetDeviceId: deviceOneA,
      playlistId: 'pl-second',
      playlistTitle: '第二歌单',
      source: 'local',
      items: [waitingItem],
    },
  });
  assert.equal(followSecond.status, 200);

  // 成员乙也跟进含同一录音待选的歌单（验证严格成员隔离）
  const followMemberB = await callApi('playlists/follow', {
    token: 'token-one-b',
    body: {
      targetDeviceId: deviceOneB,
      playlistId: 'pl-b',
      playlistTitle: '成员乙歌单',
      source: 'local',
      items: [waitingItem],
    },
  });
  assert.equal(followMemberB.status, 200);

  // 模拟 A 已有 verified_playable 回执，确保选版传播不破坏既有收件回执
  const scopeA = { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 };
  store.updateReceipt(scopeA, {
    itemId: oneEditionItemId(trackA.versionId),
    trackId: trackA.trackId,
    versionId: trackA.versionId,
    contentRevision: trackA.contentRevision,
    state: 'verified_playable',
    receivedBytes: 4096,
    verifiedSha256: 'a'.repeat(64),
    devicePlayable: true,
    errorCode: null,
  });

  const oldSlotsRes = await callApi('playlists/follows/pl-local/items?limit=1');
  assert.equal(oldSlotsRes.status, 200);
  const oldCursor = oldSlotsRes.json().nextCursor as string;
  const oldFollowRev = oldSlotsRes.json().followRevision as string;

  const openBefore = (await callApi('conflicts?limit=100')).json();
  assert.equal(openBefore.openCount, 2, 'pl-local 去重为 1 条待办 + pl-second 1 条待办 = 共 2 条');
  const [cfPrimary, cfSibling] = openBefore.items;

  // 在 HTTPS 解决主待办为 D（同时校验同键重试回读）
  const resolveKey = randomUUID();
  const resolveBody = {
    conflictId: cfPrimary.conflictId,
    resolution: 'select_edition',
    selectedTrackId: trackD.trackId,
    selectedVersionId: trackD.versionId,
    selectedContentRevision: trackD.contentRevision,
  };
  const resolvedRes = await callApi('conflicts/resolve', { body: resolveBody, key: resolveKey });
  assert.equal(resolvedRes.status, 200);
  assert.equal(resolvedRes.json().appliedEffect, 'edition_preference_updated');
  const replayRes = await callApi('conflicts/resolve', { body: resolveBody, key: resolveKey });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.json().replayed, true);

  // 立即重读（无手动重发）：pl-local 变为 D/A/D、修订推进、旧分页游标失效、收件箱含 A 与 D、既有 A 回执保留
  const afterSlots = (await callApi('playlists/follows/pl-local/items?limit=20')).json();
  assert.deepEqual(
    afterSlots.items.map((it: any) => it.trackId),
    [trackD.trackId, trackA.trackId, trackD.trackId],
  );
  assert.deepEqual(
    afterSlots.items.map((it: any) => it.status),
    ['resolved', 'resolved', 'resolved'],
  );
  assert.equal(afterSlots.items[1].receiptState, 'verified_playable', '显式 A 的既有收件回执必须完好保留');
  assert.notEqual(afterSlots.followRevision, oldFollowRev, '跟进修订必须推进');
  assert.equal(afterSlots.follow.resolvedCount, 3);
  assert.equal(afterSlots.follow.uniqueInboxItemCount, 2);
  assert.equal(afterSlots.follow.ambiguousCount, 0);

  const expiredCursorRes = await callApi(`playlists/follows/pl-local/items?limit=1&cursor=${encodeURIComponent(oldCursor)}`);
  assert.equal(expiredCursorRes.status, 409);
  assert.equal(expiredCursorRes.json().code, 'PLAYLIST_CURSOR_EXPIRED');

  // pl-second 同步变为 [D]，且成员甲同录音所有待办已清零
  const secondSlots = (await callApi('playlists/follows/pl-second/items?limit=20')).json();
  assert.deepEqual(secondSlots.items.map((it: any) => it.trackId), [trackD.trackId]);
  assert.equal((await callApi('conflicts?limit=100')).json().openCount, 0);

  // 收件箱中 pl-local 同时保留 A 与 D 两版
  const inboxAfter = (await callApi('inbox?limit=50&includeCompleted=1')).json();
  const localLinked = inboxAfter.items.filter((x: any) =>
    x.retentionReasons.some((r: any) => r.kind === 'playlist_follow' && r.refId === 'pl-local'),
  );
  assert.deepEqual(
    localLinked.map((x: any) => x.trackId).sort(),
    [trackA.trackId, trackD.trackId].sort(),
  );

  // 迟到相反选择（选 A）无论打向主待办还是已被收敛关闭的同录音重复待办，均返 409 且不改写 D/A/D
  for (const lateId of [cfPrimary.conflictId, cfSibling.conflictId]) {
    const lateOpposite = await callApi('conflicts/resolve', {
      body: {
        conflictId: lateId,
        resolution: 'select_edition',
        selectedTrackId: trackA.trackId,
        selectedVersionId: trackA.versionId,
        selectedContentRevision: trackA.contentRevision,
      },
    });
    assert.equal(lateOpposite.status, 409);
    assert.equal(lateOpposite.json().code, 'CONFLICT_ALREADY_RESOLVED');
  }
  assert.equal(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang')?.trackId, trackD.trackId);

  // 成员乙严格隔离：pl-b 仍保持 ambiguous，成员乙待办仍为 1
  const bSlotsBefore = (await callApi('playlists/follows/pl-b/items?limit=20', { token: 'token-one-b' })).json();
  assert.equal(bSlotsBefore.items[0].status, 'ambiguous');
  assert.equal((await callApi('conflicts?limit=100', { token: 'token-one-b' })).json().openCount, 1);

  // 退订 pl-local：移除 pl-local 对应的 A 与 D 保留，但 pl-second 的 D 保留仍完好
  const unfollowLocal = await callApi('playlists/unfollow', {
    body: { targetDeviceId: deviceOneA, playlistId: 'pl-local' },
  });
  assert.equal(unfollowLocal.status, 200);
  const inboxAfterUnfollow = (await callApi('inbox?limit=50&includeCompleted=1')).json();
  assert.equal(
    inboxAfterUnfollow.items.some((x: any) =>
      x.retentionReasons.some((r: any) => r.kind === 'playlist_follow' && r.refId === 'pl-local'),
    ),
    false,
  );
  assert.equal(
    inboxAfterUnfollow.items.some((x: any) =>
      x.trackId === trackD.trackId && x.retentionReasons.some((r: any) => r.kind === 'playlist_follow' && r.refId === 'pl-second'),
    ),
    true,
  );

  // =========================================================================
  // 2. 权威个人歌单（source: 'personal'）+ 桌面 IPC resolveConflict：来源修订不变时即时生效！
  // =========================================================================
  store.clearHeartEditionPref(datasetId, owner, 'rec:chuguang');
  const followAuth = await callApi('playlists/follow', {
    body: {
      targetDeviceId: deviceOneA,
      playlistId: 'pl-auth',
      playlistTitle: '权威个人周末',
      source: 'personal',
      sourceRevision: 'rev:1',
      items: [waitingItem, exactAItem, waitingItem],
    },
  });
  assert.equal(followAuth.status, 200);
  const authBefore = (await callApi('playlists/follows/pl-auth/items?limit=20')).json();
  assert.deepEqual(authBefore.items.map((it: any) => it.status), ['ambiguous', 'resolved', 'ambiguous']);
  assert.equal(authBefore.follow.sourceRevision, 'rev:1');

  const authConflict = (await callApi('conflicts?limit=100')).json().items[0];
  assert.ok(authConflict);

  // 通过桌面 IPC 选版 D（此时权威个人歌单仍停留在 rev:1，provider 返回 unchanged！）
  const deskResolved = await desktopService.resolveConflict({
    conflictId: authConflict.conflictId,
    resolution: 'select_edition',
    selectedTrackId: trackD.trackId,
    selectedVersionId: trackD.versionId,
    selectedContentRevision: trackD.contentRevision,
  });
  assert.equal(deskResolved.resolved, true);

  // 立即读权威个人歌单与收件箱（sourceRevision 未变）：已即时变为 D/A/D、sourceRevision 仍为 rev:1、收件含 A 与 D！
  await desktopService.refreshFollowedPersonalPlaylists('pl-auth');
  const authAfter = (await callApi('playlists/follows/pl-auth/items?limit=20')).json();
  assert.deepEqual(authAfter.items.map((it: any) => it.trackId), [trackD.trackId, trackA.trackId, trackD.trackId]);
  assert.equal(authAfter.follow.sourceRevision, 'rev:1');
  assert.equal(authAfter.follow.syncState, 'synced');
  assert.notEqual(authAfter.followRevision, authBefore.followRevision);

  const authInbox = (await callApi('inbox?limit=50&includeCompleted=1')).json();
  const authLinked = authInbox.items.filter((x: any) =>
    x.retentionReasons.some((r: any) => r.kind === 'playlist_follow' && r.refId === 'pl-auth'),
  );
  assert.deepEqual(authLinked.map((x: any) => x.trackId).sort(), [trackA.trackId, trackD.trackId].sort());

  // 后续权威来源真的更新到 rev:2（重排为 [显式 A, 待选, 待选]）-> 自动跟进复用偏好 D 得 A/D/D 且无新冲突
  authoritativePersonalState = {
    status: 'ready',
    playlistId: 'pl-auth',
    playlistTitle: '权威个人周末（改序）',
    sourceRevision: 'rev:2',
    items: [exactAItem, waitingItem, waitingItem],
  };
  const authRev2 = (await callApi('playlists/follows/pl-auth/items?limit=20')).json();
  assert.deepEqual(authRev2.items.map((it: any) => it.trackId), [trackA.trackId, trackD.trackId, trackD.trackId]);
  assert.equal(authRev2.follow.sourceRevision, 'rev:2');
  assert.equal((await callApi('conflicts?limit=100')).json().openCount, 0);

  // 3. 成员乙经 POST /hearts/edition-preference 选 A -> 成员乙的 pl-b 也即时生效为 [A] 且不串成员甲
  const bPrefRes = await callApi('hearts/edition-preference', {
    token: 'token-one-b',
    body: {
      recordingId: 'rec:chuguang',
      trackId: trackA.trackId,
      versionId: trackA.versionId,
      contentRevision: trackA.contentRevision,
    },
  });
  assert.equal(bPrefRes.status, 200);
  const bSlotsAfter = (await callApi('playlists/follows/pl-b/items?limit=20', { token: 'token-one-b' })).json();
  assert.deepEqual(bSlotsAfter.items.map((it: any) => it.trackId), [trackA.trackId]);
  assert.equal((await callApi('conflicts?limit=100', { token: 'token-one-b' })).json().openCount, 0);
  assert.equal(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang')?.trackId, trackD.trackId, '成员乙选版绝不影响成员甲');
});
