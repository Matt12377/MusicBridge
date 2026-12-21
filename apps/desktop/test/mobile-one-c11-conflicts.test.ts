import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import type { MousaHeartPlaylistEntry } from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { createMousaOneDesktopService } from '../src/main/mousa-one-desktop-ipc.js';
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

test('MO706-C11 HTTPS 与桌面 IPC 冲突结案：原子前置校验、防迟到覆盖、候选与录音核对及 keep_server/apply_client 语义验证', async (t) => {
  const workDir = createTempDir('mb-one-c11-conflicts-');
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

  const makeTrack = (
    id: string,
    recordingId: string,
    title: string,
    opts?: { isCueSegment?: boolean; available?: boolean },
  ): MobileOneCatalogTrackRecord => {
    const uuid = randomUUID();
    const rel = `${id}.flac`;
    writeFileSync(path.join(libraryRoot, rel), makeMinimalFlac(0x41));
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
      isCueSegment: opts?.isCueSegment ?? false,
      cueRange: opts?.isCueSegment ? { startFrame: 0, endFrame: 44100, timebaseHz: 44100 } : null,
      sourceRootPath: libraryRoot,
      relativePath: rel,
      available: opts?.available ?? true,
    };
  };

  const trackA = makeTrack('a', 'rec:chuguang', '初光 A');
  const trackD = makeTrack('d', 'rec:chuguang', '初光 D');
  const trackExtraSameRec = makeTrack('e-noncand', 'rec:chuguang', '初光（非候选）');
  const trackCueSameRec = makeTrack('cue-bad', 'rec:chuguang', '初光（分轨）', { isCueSegment: true });
  const trackOtherRec = makeTrack('alt', 'rec:independent', '完全不相干的歌');
  const allTracks = [trackA, trackD, trackExtraSameRec, trackCueSameRec, trackOtherRec];

  let heartSetCalls = 0;
  const memberHearts = new Map<string, MousaHeartPlaylistEntry[]>([
    [
      owner,
      [
        {
          recording: {
            recordingId: 'rec:chuguang',
            workKey: 'work:chuguang',
            title: '初光',
            artists: ['测试艺人'],
            album: '测试专辑',
            versionMarkers: [],
            language: 'zh',
            durationMs: 96_000,
            sources: [{ sourceKind: 'local', sourceEntityId: trackA.localTrackUuid!, trackId: trackA.trackId, playable: true }],
          },
          sources: [{ sourceKind: 'local', sourceEntityId: trackA.localTrackUuid!, likedAt: 1000, firstObservedAt: 1000 }],
          firstObservedAt: 1000,
          updatedAt: 1000,
        },
      ],
    ],
    [memberB.id, []],
  ]);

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
    async listMemberHearts(memberId) { return memberHearts.get(memberId) ?? []; },
    async setMemberHeart() {
      heartSetCalls += 1;
      return { recordingId: 'rec:chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [trackA, trackD] };
    },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.v1.sqlite'));
  t.after(() => store.close());

  let activeDesktopMember = owner;
  const desktopService = createMousaOneDesktopService({
    family,
    store,
    port,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => activeDesktopMember,
    enabled: () => true,
  });

  const oneBackend = createMobileOneBackend({
    auth: mockAuth,
    family,
    store,
    port,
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

  const scopeA = { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 };
  const newEditionConflict = (candidates = [trackA.trackId, trackD.trackId]) =>
    store.recordConflict(scopeA, {
      kind: 'edition_selection_required',
      entityId: 'rec:chuguang',
      summary: '同名多版待选',
      serverState: { recordingId: 'rec:chuguang', playlistId: 'pl:1', candidateTrackIds: candidates },
    }).conflictId;

  const resolveHttp = (body: unknown, opts?: { token?: string; key?: string }) =>
    httpsRequest(baseUrl, '/mobile/v1/one/conflicts/resolve', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opts?.token ?? 'token-one-a'}`,
        'Idempotency-Key': opts?.key ?? randomUUID(),
      },
      body,
    });

  // 1. HTTPS 合规选版 + 同操作键幂等重放 + 同键异载荷 409
  const cfOk = newEditionConflict();
  const okKey = randomUUID();
  const okReq = {
    conflictId: cfOk,
    resolution: 'select_edition',
    selectedTrackId: trackA.trackId,
    selectedVersionId: trackA.versionId,
    selectedContentRevision: trackA.contentRevision,
  };
  const rOk = await resolveHttp(okReq, { key: okKey });
  assert.equal(rOk.status, 200);
  assert.equal(rOk.json().replayed, false);
  assert.equal(rOk.json().conflict.status, 'resolved');
  assert.equal(rOk.json().appliedEffect, 'edition_preference_updated');
  assert.equal(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang')?.trackId, trackA.trackId);

  const rReplay = await resolveHttp(okReq, { key: okKey });
  assert.equal(rReplay.status, 200);
  assert.equal(rReplay.json().replayed, true);

  const rIdemConflict = await resolveHttp({ ...okReq, selectedTrackId: trackD.trackId }, { key: okKey });
  assert.equal(rIdemConflict.status, 409);
  assert.equal(rIdemConflict.json().code, 'IDEMPOTENCY_CONFLICT');

  // 2. HTTPS 迟到相反选择（异操作键）必须返回 409 CONFLICT_ALREADY_RESOLVED，且保留已确认偏好 A
  const rLate = await resolveHttp({
    conflictId: cfOk,
    resolution: 'select_edition',
    selectedTrackId: trackD.trackId,
    selectedVersionId: trackD.versionId,
    selectedContentRevision: trackD.contentRevision,
  });
  assert.equal(rLate.status, 409);
  assert.equal(rLate.json().code, 'CONFLICT_ALREADY_RESOLVED');
  assert.equal(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang')?.trackId, trackA.trackId);

  // 3. HTTPS 全部非法/过时 select_edition 场景：返回 4xx、冲突保持 open、既有偏好 A 毫发无损
  const invalidCases: Array<{
    name: string;
    candidates?: string[];
    expectedStatus: number;
    expectedCode: string;
    build: (conflictId: string) => Record<string, unknown>;
  }> = [
    {
      name: '版本/内容修订已变化',
      expectedStatus: 409,
      expectedCode: 'CONTENT_REVISION_MISMATCH',
      build: (conflictId) => ({
        conflictId,
        resolution: 'select_edition',
        selectedTrackId: trackD.trackId,
        selectedVersionId: trackD.versionId,
        selectedContentRevision: 'old-rev',
      }),
    },
    {
      name: '所选曲目不存在',
      expectedStatus: 404,
      expectedCode: 'NOT_FOUND',
      build: (conflictId) => ({
        conflictId,
        resolution: 'select_edition',
        selectedTrackId: 'local:missing',
        selectedVersionId: 'ver:missing',
        selectedContentRevision: 'rev:missing',
      }),
    },
    {
      name: '未提供所选曲目',
      expectedStatus: 400,
      expectedCode: 'INVALID_REQUEST',
      build: (conflictId) => ({ conflictId, resolution: 'select_edition' }),
    },
    {
      name: '不相干录音',
      expectedStatus: 400,
      expectedCode: 'INVALID_REQUEST',
      build: (conflictId) => ({
        conflictId,
        resolution: 'select_edition',
        selectedTrackId: trackOtherRec.trackId,
        selectedVersionId: trackOtherRec.versionId,
        selectedContentRevision: trackOtherRec.contentRevision,
      }),
    },
    {
      name: '同录音但不在候选列表',
      expectedStatus: 400,
      expectedCode: 'INVALID_REQUEST',
      build: (conflictId) => ({
        conflictId,
        resolution: 'select_edition',
        selectedTrackId: trackExtraSameRec.trackId,
        selectedVersionId: trackExtraSameRec.versionId,
        selectedContentRevision: trackExtraSameRec.contentRevision,
      }),
    },
    {
      name: '不可离线原件交付（CUE 分轨）',
      candidates: [trackA.trackId, trackCueSameRec.trackId],
      expectedStatus: 409,
      expectedCode: 'ORIGINAL_NOT_ELIGIBLE',
      build: (conflictId) => ({
        conflictId,
        resolution: 'select_edition',
        selectedTrackId: trackCueSameRec.trackId,
        selectedVersionId: trackCueSameRec.versionId,
        selectedContentRevision: trackCueSameRec.contentRevision,
      }),
    },
    {
      name: '选版冲突不支持 apply_client',
      expectedStatus: 400,
      expectedCode: 'INVALID_REQUEST',
      build: (conflictId) => ({ conflictId, resolution: 'apply_client' }),
    },
  ];

  for (const tc of invalidCases) {
    const cfId = newEditionConflict(tc.candidates);
    const beforePref = store.getHeartEditionPref(datasetId, owner, 'rec:chuguang');
    const res = await resolveHttp(tc.build(cfId));
    assert.equal(res.status, tc.expectedStatus, `${tc.name} 应返回 ${tc.expectedStatus}`);
    assert.equal(res.json().code, tc.expectedCode, `${tc.name} 应返回错误码 ${tc.expectedCode}`);
    assert.equal(store.getConflict(datasetId, owner, cfId)?.status, 'open', `${tc.name} 失败必须保留待办 open`);
    assert.deepEqual(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang'), beforePref, `${tc.name} 失败必须保留既有偏好`);
    // 清理测试待办，保持后续断言清晰
    const dismissRes = await resolveHttp({ conflictId: cfId, resolution: 'dismiss' });
    assert.equal(dismissRes.status, 200);
    assert.equal(dismissRes.json().appliedEffect, 'ledger_dismissed');
  }

  // 4. 跨成员越权隔离：成员乙无法关闭或污染成员甲的待办
  const cfMemberA = newEditionConflict();
  const rCrossMember = await resolveHttp(
    { conflictId: cfMemberA, resolution: 'dismiss' },
    { token: 'token-one-b' },
  );
  assert.equal(rCrossMember.status, 404);
  assert.equal(rCrossMember.json().code, 'CONFLICT_NOT_FOUND');
  assert.equal(store.getConflict(datasetId, owner, cfMemberA)?.status, 'open');

  // 5. 验证 keep_server / apply_client 对队列与红心的明确边界（仅登记决策，apply_client 需由 One 按最新修订重发）
  const qSaved = store.mutateQueue(scopeA, {
    action: 'replace_all',
    entries: [
      { entryId: 'q1', trackId: trackA.trackId, source: 'local', versionId: trackA.versionId, contentRevision: trackA.contentRevision, title: trackA.title, artist: 'A' },
      { entryId: 'q2', trackId: trackD.trackId, source: 'local', versionId: trackD.versionId, contentRevision: trackD.contentRevision, title: trackD.title, artist: 'A' },
    ],
    currentEntryId: 'q2',
    positionMs: 7000,
  });
  const cfQueueApply = store.recordConflict(scopeA, {
    kind: 'queue_revision_conflict',
    entityId: `queue:${owner}`,
    summary: '队列修订冲突',
    serverState: { queueRevision: qSaved.queueRevision, totalEntries: 2 },
    clientState: { action: 'replace_all', expectedQueueRevision: 'stale-q-rev' },
  }).conflictId;

  // 非选版冲突调用 select_edition 必须被拒绝（保留 open）
  const rWrongKind = await resolveHttp({
    conflictId: cfQueueApply,
    resolution: 'select_edition',
    selectedTrackId: trackA.trackId,
  });
  assert.equal(rWrongKind.status, 400);
  assert.equal(store.getConflict(datasetId, owner, cfQueueApply)?.status, 'open');

  const rQueueApply = await resolveHttp({ conflictId: cfQueueApply, resolution: 'apply_client' });
  assert.equal(rQueueApply.status, 200);
  assert.equal(rQueueApply.json().conflict.status, 'resolved');
  assert.equal(rQueueApply.json().appliedEffect, 'ledger_only_resubmit_required');
  // 队列本身未被 /conflicts/resolve 直接篡改（仍为 2 首 7000ms），需由 One 携带最新 queueRevision 重发 /queue/mutate
  assert.equal(store.getQueueHead(datasetId, owner).totalEntries, 2);
  assert.equal(store.getQueueHead(datasetId, owner).positionMs, 7000);
  assert.equal(store.getQueueHead(datasetId, owner).queueRevision, qSaved.queueRevision);

  const cfHeartKeep = store.recordConflict(scopeA, {
    kind: 'heart_revision_conflict',
    entityId: 'rec:chuguang',
    summary: '红心修订冲突',
    serverState: { recordingId: 'rec:chuguang', currentLiked: true },
    clientState: { liked: false, expectedHeartRevision: 'hr:stale' },
  }).conflictId;
  const rHeartKeep = await resolveHttp({ conflictId: cfHeartKeep, resolution: 'keep_server' });
  assert.equal(rHeartKeep.status, 200);
  assert.equal(rHeartKeep.json().appliedEffect, 'ledger_only_keep_server');
  assert.equal(heartSetCalls, 0, 'keep_server 不得改写服务端红心');

  const cfHeartApply = store.recordConflict(scopeA, {
    kind: 'heart_revision_conflict',
    entityId: 'rec:chuguang',
    summary: '红心修订冲突（拟应用端侧）',
    serverState: { recordingId: 'rec:chuguang', currentLiked: true },
    clientState: { liked: false, expectedHeartRevision: 'hr:stale' },
  }).conflictId;
  const rHeartApply = await resolveHttp({ conflictId: cfHeartApply, resolution: 'apply_client' });
  assert.equal(rHeartApply.status, 200);
  assert.equal(rHeartApply.json().appliedEffect, 'ledger_only_resubmit_required');
  assert.equal(heartSetCalls, 0, 'apply_client 仅登记结案，须由 One 携带最新 heartRevision 重发 /hearts/set');

  // 6. 桌面 IPC 同口径复核：校验失败保留 open 与偏好，合规选版原子落库，迟到/跨成员拒绝
  const cfDesk = cfMemberA;
  // 缺曲目 -> false，保持 open
  assert.equal((await desktopService.resolveConflict({ conflictId: cfDesk, resolution: 'select_edition' })).resolved, false);
  assert.equal(store.getConflict(datasetId, owner, cfDesk)?.status, 'open');
  // 不相干录音 -> false，保持 open 且偏好仍是 A
  assert.equal(
    (await desktopService.resolveConflict({
      conflictId: cfDesk,
      resolution: 'select_edition',
      selectedTrackId: trackOtherRec.trackId,
      selectedVersionId: trackOtherRec.versionId,
      selectedContentRevision: trackOtherRec.contentRevision,
    })).resolved,
    false,
  );
  assert.equal(store.getConflict(datasetId, owner, cfDesk)?.status, 'open');
  assert.equal(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang')?.trackId, trackA.trackId);
  // 跨成员 -> false
  activeDesktopMember = memberB.id;
  assert.equal(
    (await desktopService.resolveConflict({
      conflictId: cfDesk,
      resolution: 'select_edition',
      selectedTrackId: trackD.trackId,
      selectedVersionId: trackD.versionId,
      selectedContentRevision: trackD.contentRevision,
    })).resolved,
    false,
  );
  assert.equal(store.getConflict(datasetId, owner, cfDesk)?.status, 'open');
  // 本成员合规选版 D -> true，原子结案并更新偏好为 D
  activeDesktopMember = owner;
  const deskOk = await desktopService.resolveConflict({
    conflictId: cfDesk,
    resolution: 'select_edition',
    selectedTrackId: trackD.trackId,
    selectedVersionId: trackD.versionId,
    selectedContentRevision: trackD.contentRevision,
  });
  assert.equal(deskOk.resolved, true);
  assert.equal(store.getConflict(datasetId, owner, cfDesk)?.status, 'resolved');
  assert.equal(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang')?.trackId, trackD.trackId);
  // 迟到的相反选择 A -> false，保留已确认偏好 D
  const deskLate = await desktopService.resolveConflict({
    conflictId: cfDesk,
    resolution: 'select_edition',
    selectedTrackId: trackA.trackId,
    selectedVersionId: trackA.versionId,
    selectedContentRevision: trackA.contentRevision,
  });
  assert.equal(deskLate.resolved, false);
  assert.equal(store.getHeartEditionPref(datasetId, owner, 'rec:chuguang')?.trackId, trackD.trackId);
});
