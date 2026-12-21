import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import type { MobileOneQueueEntryInput } from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend, type MobileOnePort } from '../src/main/mobile-one-backend.js';
import { createDesktopPersonalPlaylistProvider } from '../src/main/mobile-one-personal-playlists.js';
import { createMousaOneDesktopService } from '../src/main/mousa-one-desktop-ipc.js';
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
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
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

test('MO706-C10 ① 个人歌单目录页与曲位页防误删守卫：超限/修订漂移/ID不符/未读完保留原清单，仅末页权威确认时才删除', async (t) => {
  const workDir = createTempDir('mb-one-c10-autofollow-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const datasetId = randomUUID();
  const serverId = `server:${randomUUID()}`;
  const memberId = owner;
  const deviceId = randomUUID();
  const scope = { datasetId, memberId, deviceId, deviceEpoch: 1 };
  const store = new OneSyncStore(path.join(workDir, 'one-sync.v1.sqlite'));
  t.after(() => store.close());

  type FaultMode =
    | 'normal'
    | 'dir_page_51'
    | 'dir_revision_drift'
    | 'dir_cursor_loop'
    | 'tracks_page_51'
    | 'tracks_playlist_id_mismatch'
    | 'tracks_revision_drift'
    | 'tracks_count_mismatch'
    | 'authoritative_deleted';

  let faultMode: FaultMode = 'normal';
  let playlistRev = 1;
  const allTracks = Array.from({ length: 12 }, (_, i) => `t${i + 1}`);

  const fakeContext: any = {
    serverId,
    datasetId,
    contentPort: {
      resolveScope: async () => ({ accountDomain: 'local-only' }),
      content: {
        async dispatch({ operation, request }: any) {
          const cursor = Number(request.query.cursor || 0);
          const pl = {
            playlistId: 'weekend',
            title: '周末精选',
            playlistRevision: `rev:${playlistRev}`,
            trackCount: faultMode === 'tracks_page_51' ? 51 : allTracks.length,
          };
          if (operation === 'listPersonalPlaylists') {
            if (faultMode === 'dir_page_51') {
              if (cursor < 50) {
                return {
                  reply: {
                    body: {
                      collectionRevision: 'col:1',
                      items: [{ ...pl, playlistId: `other-${cursor}` }],
                      nextCursor: String(cursor + 1),
                    },
                  },
                  beforeSend: async () => {},
                };
              }
              return { reply: { body: { collectionRevision: 'col:1', items: [pl], nextCursor: null } }, beforeSend: async () => {} };
            }
            if (faultMode === 'dir_revision_drift') {
              return {
                reply: {
                  body: {
                    collectionRevision: cursor === 0 ? 'col:1' : 'col:2',
                    items: [{ ...pl, playlistId: `other-${cursor}` }],
                    nextCursor: cursor === 0 ? '1' : null,
                  },
                },
                beforeSend: async () => {},
              };
            }
            if (faultMode === 'dir_cursor_loop') {
              return {
                reply: {
                  body: {
                    collectionRevision: 'col:1',
                    items: [{ ...pl, playlistId: 'other-loop' }],
                    nextCursor: 'same-cursor',
                  },
                },
                beforeSend: async () => {},
              };
            }
            if (faultMode === 'authoritative_deleted') {
              return {
                reply: {
                  body: {
                    collectionRevision: 'col:9',
                    items: [{ ...pl, playlistId: 'other-only' }],
                    nextCursor: null,
                  },
                },
                beforeSend: async () => {},
              };
            }
            return {
              reply: { body: { collectionRevision: 'col:1', items: [pl], nextCursor: null } },
              beforeSend: async () => {},
            };
          }

          // listPersonalPlaylistTracks
          assert.equal(operation, 'listPersonalPlaylistTracks');
          if (faultMode === 'tracks_page_51') {
            return {
              reply: {
                body: {
                  playlist: pl,
                  items: [{ source: 'local', id: `local:t${(cursor % 12) + 1}`, sourceItemId: `t${(cursor % 12) + 1}`, title: `T${cursor}` }],
                  nextCursor: cursor < 50 ? String(cursor + 1) : null,
                },
              },
              beforeSend: async () => {},
            };
          }
          if (faultMode === 'tracks_playlist_id_mismatch') {
            return {
              reply: {
                body: {
                  playlist: { ...pl, playlistId: 'wrong-playlist' },
                  items: allTracks.map((id) => ({ source: 'local', id: `local:${id}`, sourceItemId: id, title: id })),
                  nextCursor: null,
                },
              },
              beforeSend: async () => {},
            };
          }
          if (faultMode === 'tracks_revision_drift') {
            const pageIds = cursor === 0 ? allTracks.slice(0, 6) : allTracks.slice(6);
            return {
              reply: {
                body: {
                  playlist: cursor === 0 ? pl : { ...pl, playlistRevision: 'rev:drifted' },
                  items: pageIds.map((id) => ({ source: 'local', id: `local:${id}`, sourceItemId: id, title: id })),
                  nextCursor: cursor === 0 ? '6' : null,
                },
              },
              beforeSend: async () => {},
            };
          }
          if (faultMode === 'tracks_count_mismatch') {
            return {
              reply: {
                body: {
                  playlist: pl,
                  items: allTracks.slice(0, 5).map((id) => ({ source: 'local', id: `local:${id}`, sourceItemId: id, title: id })),
                  nextCursor: null,
                },
              },
              beforeSend: async () => {},
            };
          }
          const pageIds = allTracks.slice(cursor, cursor + 5);
          const next = cursor + pageIds.length < allTracks.length ? String(cursor + pageIds.length) : null;
          return {
            reply: {
              body: {
                playlist: pl,
                items: pageIds.map((id) => ({ source: 'local', id: `local:${id}`, sourceItemId: id, title: id })),
                nextCursor: next,
              },
            },
            beforeSend: async () => {},
          };
        },
      },
    },
  };

  const provider = createDesktopPersonalPlaylistProvider({ getContext: () => fakeContext });
  const service = createMousaOneDesktopService({
    personalPlaylistProvider: provider,
    family: {
      devicesForMember: (m: string) => (m === memberId ? [{ deviceId, deviceEpoch: 1, deviceType: 'mousa_one', label: 'ZX706', model: 'NW-ZX706', pendingTransfer: false }] : []),
    } as any,
    store,
    port: {
      findTracksByIds: async (_ds: string, ids: readonly string[]) =>
        allTracks
          .filter((id) => ids.includes(id) || ids.includes(`local:${id}`))
          .map((id) => ({
            datasetId,
            source: 'local' as const,
            trackId: `local:${id}`,
            localTrackUuid: id,
            sourceItemId: id,
            assetId: `asset:${id}`,
            recordingId: `rec:${id}`,
            versionId: `ver:${id}`,
            contentRevision: `crev:${id}`,
            fileRevision: '1',
            title: id,
            artists: ['A'],
            album: 'B',
            albumArtist: 'A',
            editionLabel: 'FLAC',
            durationMs: 120_000,
            audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 800, totalFrames: 44100, lossless: true },
            isCueSegment: false,
            cueRange: null,
            sourceRootPath: null,
            relativePath: null,
            available: true,
          })),
    } as any,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => memberId,
    enabled: () => true,
  });

  // 初始跟进 weekend (12 首) + 保留另一个歌单 other (t1)
  await service.followPlaylist({ deviceId, playlistId: 'weekend', title: '周末精选', trackIds: allTracks });
  await service.followPlaylist({ deviceId, playlistId: 'other', title: '其他歌单', trackIds: ['t1'] });
  await service.refreshFollowedPersonalPlaylists('weekend');
  assert.equal(store.getPlaylistFollow(scope, 'weekend')?.itemCount, 12);
  assert.equal(store.getPlaylistFollow(scope, 'weekend')?.syncState, 'synced');

  const expectedOrder = allTracks.map((id) => `local:${id}`);
  const failClosedCases: Array<{ mode: FaultMode; expectedReason: string }> = [
    { mode: 'dir_page_51', expectedReason: 'playlist_directory_pagination_incomplete' },
    { mode: 'dir_revision_drift', expectedReason: 'playlist_directory_revision_drifted' },
    { mode: 'dir_cursor_loop', expectedReason: 'playlist_directory_cursor_unstable' },
    { mode: 'tracks_page_51', expectedReason: 'playlist_tracks_pagination_incomplete' },
    { mode: 'tracks_playlist_id_mismatch', expectedReason: 'playlist_id_mismatch' },
    { mode: 'tracks_revision_drift', expectedReason: 'playlist_revision_drifted_during_read' },
    { mode: 'tracks_count_mismatch', expectedReason: 'playlist_track_count_mismatch' },
  ];

  for (const tc of failClosedCases) {
    playlistRev += 1;
    faultMode = tc.mode;
    const direct = await provider.readAuthoritativePlaylist(
      { datasetId, memberId, playlistId: 'weekend', knownSourceRevision: 'rev:1' },
      new AbortController().signal,
    );
    assert.equal(direct.status, 'unavailable', `${tc.mode} 绝不能返回 deleted 或截断快照`);
    if (direct.status === 'unavailable') {
      assert.equal(direct.reason, tc.expectedReason);
    }
    await service.refreshFollowedPersonalPlaylists('weekend');
    const follow = store.getPlaylistFollow(scope, 'weekend');
    assert.ok(follow, `${tc.mode} 后已跟进歌单必须保留`);
    assert.equal(follow.syncState, 'source_unavailable');
    const slots = store.listPlaylistFollowSlotsPage(scope, 'weekend', { offset: 0, limit: 100 });
    assert.deepEqual(slots?.items.map((s) => s.trackId), expectedOrder, `${tc.mode} 后完整曲序必须保留`);
  }

  // 恢复正常后，状态切回 synced
  playlistRev += 1;
  faultMode = 'normal';
  await service.refreshFollowedPersonalPlaylists('weekend');
  assert.equal(store.getPlaylistFollow(scope, 'weekend')?.syncState, 'synced');

  // 只有在权威目录末页明确确认不存在时，才执行删除（且保留 other 歌单）
  faultMode = 'authoritative_deleted';
  await service.refreshFollowedPersonalPlaylists('weekend');
  assert.equal(store.getPlaylistFollow(scope, 'weekend'), null);
  assert.equal(store.getPlaylistFollow(scope, 'other')?.itemCount, 1);
});

test('MO706-C10 ② 队列分片暂存防护（丢失/过期/已消费/无起点 append/重放/设备换代/显式清空意图与旧端兼容）', async (t) => {
  const workDir = createTempDir('mb-one-c10-queue-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const devicePhoneA = randomUUID();

  const family = new FamilyDirectory(dataDir);
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-甲', revoked: false },
    { deviceId: devicePhoneA, deviceEpoch: 1, deviceName: 'iPhone-甲', revoked: false },
  ]);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(devicePhoneA, 1, new Map([['model', 'iPhone18,4'], ['clientKind', 'ios']]));

  const principals = new Map<string, MobilePrincipal>([
    ['token-one-e1', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'h1', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['token-phone', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devicePhoneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'hp', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);
  const mockAuth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  const port: MobileOnePort = {
    async getLibraryRevision() { return '1'; },
    async findTracksByIds() { return []; },
    async findTracksByTitle() { return []; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'rec:noop', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  const dbPath = path.join(dataDir, 'one-sync.v1.sqlite');
  const store = new OneSyncStore(dbPath);
  t.after(() => store.close());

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

  const entry = (i: number): MobileOneQueueEntryInput => ({
    entryId: `index-${i}`,
    trackId: `track-${i}`,
    source: 'local',
    versionId: `ver-${i}`,
    contentRevision: `rev-${i}`,
    title: `曲目 ${i}`,
    artist: '测试',
  });

  const scopeE1 = { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 };
  const scopeE2 = { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 2 };
  const assertQueueUnchanged = (expectedRev: string, expectedTracks = 2, expectedPos = 7000, expectedCur = 'index-2') => {
    const h = store.getQueueHead(datasetId, owner);
    assert.equal(h.totalEntries, expectedTracks);
    assert.equal(h.queueRevision, expectedRev);
    assert.equal(h.positionMs, expectedPos);
    assert.equal(h.currentEntryId, expectedCur);
  };

  // 建立已有 2 首、位于第 2 首 7000ms 的当前队列
  const saved = store.mutateQueue(scopeE1, {
    action: 'replace_all',
    entries: [entry(1), entry(2)],
    currentEntryId: 'index-2',
    positionMs: 7000,
  });
  assertQueueUnchanged(saved.queueRevision);

  // 1. append 无起点（不存在的 stagingSessionId）必须拒绝，且不破坏原队列
  assert.throws(
    () => store.stageQueueReplaceChunk(scopeE1, { stage: 'append', sessionId: 'qs:never-started', entries: [entry(3)] }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'not_found_or_epoch_mismatch',
  );
  assertQueueUnchanged(saved.queueRevision);

  // 2. HTTPS append 无起点 & commit 缺 stagingSessionId & 缺 entries 均拒绝并保留原队列
  const httpAppendNoStart = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', replaceStage: 'append', stagingSessionId: 'qs:missing', entries: [entry(3)] },
  });
  assert.equal(httpAppendNoStart.status, 409);
  assert.equal(httpAppendNoStart.json().code, 'QUEUE_STAGING_INVALID');
  assert.equal(httpAppendNoStart.json().retryable, true);

  const httpCommitNoSid = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', replaceStage: 'commit', expectedQueueRevision: saved.queueRevision },
  });
  assert.equal(httpCommitNoSid.status, 400);
  assert.equal(httpCommitNoSid.json().code, 'INVALID_REQUEST');

  const httpOmitEntries = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', expectedQueueRevision: saved.queueRevision },
  });
  assert.equal(httpOmitEntries.status, 400);
  assert.equal(httpOmitEntries.json().code, 'INVALID_REQUEST');

  const httpRejectEmptyWithFlag = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', entries: [], confirmClear: false, expectedQueueRevision: saved.queueRevision },
  });
  assert.equal(httpRejectEmptyWithFlag.status, 409);
  assert.equal(httpRejectEmptyWithFlag.json().code, 'QUEUE_STAGING_INVALID');
  assert.equal(httpRejectEmptyWithFlag.json().detail.reason, 'empty_without_clear_intent');
  assertQueueUnchanged(saved.queueRevision);

  // 3. 设备换代（epoch=2）提交 epoch=1 的暂存、跨设备（iPhone）提交 706 的暂存均被拒绝，且不影响 epoch=1 的有效分片
  const baseNow = Date.now();
  const startedE1 = store.stageQueueReplaceChunk(scopeE1, { stage: 'start', entries: [entry(3)], nowMs: baseNow, ttlMs: 60_000 });
  const sidE1 = startedE1.stagingSessionId;

  assert.throws(
    () => store.mutateQueue(scopeE2, { action: 'replace_all', stagingSessionId: sidE1, expectedQueueRevision: saved.queueRevision, nowMs: baseNow + 100 }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'not_found_or_epoch_mismatch',
  );
  assertQueueUnchanged(saved.queueRevision);

  const phoneStealCommit = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-phone', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', replaceStage: 'commit', stagingSessionId: sidE1, expectedQueueRevision: saved.queueRevision },
  });
  assert.equal(phoneStealCommit.status, 409);
  assert.equal(phoneStealCommit.json().code, 'QUEUE_STAGING_INVALID');
  assertQueueUnchanged(saved.queueRevision);

  // 4. 暂存过期（TTL 到期）拒绝 append 与 commit，且不影响其他代次未过期分片
  const startedExpiring = store.stageQueueReplaceChunk(scopeE2, { stage: 'start', entries: [entry(9)], nowMs: baseNow - 60_000, ttlMs: 5_000 });
  assert.throws(
    () => store.stageQueueReplaceChunk(scopeE2, { stage: 'append', sessionId: startedExpiring.stagingSessionId, entries: [entry(10)], nowMs: baseNow }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'expired',
  );
  assert.throws(
    () => store.mutateQueue(scopeE2, { action: 'replace_all', stagingSessionId: startedExpiring.stagingSessionId, nowMs: baseNow }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'expired',
  );
  assertQueueUnchanged(saved.queueRevision);

  // 5. 暂存行丢失（部分 chunk 行被外部缺失）拒绝 append 与 commit 并保留原队列
  const startedCorrupt = store.stageQueueReplaceChunk(scopeE1, { stage: 'start', entries: [entry(21), entry(22)], nowMs: baseNow, ttlMs: 60_000 });
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare('DELETE FROM one_queue_staging WHERE session_id = ? AND seq_index = 1').run(startedCorrupt.stagingSessionId);
  rawDb.close();
  assert.throws(
    () => store.stageQueueReplaceChunk(scopeE1, { stage: 'append', sessionId: startedCorrupt.stagingSessionId, entries: [entry(23)], nowMs: baseNow + 100 }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'incomplete_chunks',
  );
  assert.throws(
    () => store.mutateQueue(scopeE1, { action: 'replace_all', stagingSessionId: startedCorrupt.stagingSessionId, nowMs: baseNow + 100 }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'incomplete_chunks',
  );
  assertQueueUnchanged(saved.queueRevision);

  // 6. 零条目暂存提交未显式声明 confirmClear=true 拒绝清空；expectedTotalEntries 不符拒绝覆盖
  const startedEmpty = store.stageQueueReplaceChunk(scopeE1, { stage: 'start', entries: [], nowMs: baseNow, ttlMs: 60_000 });
  assert.throws(
    () => store.mutateQueue(scopeE1, { action: 'replace_all', stagingSessionId: startedEmpty.stagingSessionId, expectedQueueRevision: saved.queueRevision, nowMs: baseNow + 100 }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'empty_without_clear_intent',
  );
  assertQueueUnchanged(saved.queueRevision);

  assert.throws(
    () =>
      store.mutateQueue(scopeE1, {
        action: 'replace_all',
        stagingSessionId: sidE1,
        expectedTotalEntries: 5,
        expectedQueueRevision: saved.queueRevision,
        nowMs: baseNow + 100,
      }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'total_entries_mismatch',
  );
  assertQueueUnchanged(saved.queueRevision);

  // 7. 原代次（epoch=1）的有效分片仍可继续 append 并经 HTTPS 完整提交 + 同键幂等重放 + 异键防重复消费
  const appendedE1 = store.stageQueueReplaceChunk(scopeE1, { stage: 'append', sessionId: sidE1, entries: [entry(4)], nowMs: baseNow + 200, ttlMs: 60_000 });
  assert.equal(appendedE1.stagedCount, 2);

  const commitKey = randomUUID();
  const commitBody = {
    action: 'replace_all',
    replaceStage: 'commit',
    stagingSessionId: sidE1,
    entries: [entry(5)],
    expectedTotalEntries: 3,
    expectedQueueRevision: saved.queueRevision,
    currentEntryId: 'index-4',
    positionMs: 12_000,
  };
  const commitOk = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': commitKey },
    body: commitBody,
  });
  assert.equal(commitOk.status, 200);
  assert.equal(commitOk.json().replayed, false);
  assert.equal(commitOk.json().head.totalEntries, 3);
  assert.equal(commitOk.json().head.currentEntryId, 'index-4');
  assert.equal(commitOk.json().head.positionMs, 12_000);
  const committedRev = commitOk.json().head.queueRevision;

  // 7a. 同 Idempotency-Key 重放安全返回原回执（不报已消费、不清空）
  const replaySameKey = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': commitKey },
    body: commitBody,
  });
  assert.equal(replaySameKey.status, 200);
  assert.equal(replaySameKey.json().replayed, true);
  assert.equal(replaySameKey.json().head.totalEntries, 3);

  // 7b. 异 Idempotency-Key 重复提交已消费 session、对已消费 session append 或 start 均被拒绝且保留 3 首队列
  const replayDiffKey = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', replaceStage: 'commit', stagingSessionId: sidE1, expectedQueueRevision: committedRev },
  });
  assert.equal(replayDiffKey.status, 409);
  assert.equal(replayDiffKey.json().code, 'QUEUE_STAGING_INVALID');
  assert.equal(replayDiffKey.json().detail.reason, 'already_consumed');

  assert.throws(
    () => store.stageQueueReplaceChunk(scopeE1, { stage: 'append', sessionId: sidE1, entries: [entry(6)] }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'already_consumed',
  );
  assert.throws(
    () => store.stageQueueReplaceChunk(scopeE1, { stage: 'start', sessionId: sidE1, entries: [entry(6)] }),
    (err: unknown) => err instanceof OneSyncConflictError && err.code === 'QUEUE_STAGING_INVALID' && err.detail?.reason === 'already_consumed',
  );
  assertQueueUnchanged(committedRev, 3, 12_000, 'index-4');

  // 8. 显式清空意图（confirmClear: true）与旧客户端直传 entries: [] 均正常工作
  const explicitClear = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', confirmClear: true, expectedQueueRevision: committedRev },
  });
  assert.equal(explicitClear.status, 200);
  assert.equal(explicitClear.json().head.totalEntries, 0);
  assert.equal(explicitClear.json().head.positionMs, 0);

  // 恢复 1 首再测旧客户端显式传 entries: [] 兼容
  const restored = store.mutateQueue(scopeE1, { action: 'replace_all', entries: [entry(99)], currentEntryId: 'index-99', positionMs: 5000 });
  assert.equal(restored.totalEntries, 1);
  const legacyEmptyClear = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-e1', 'Idempotency-Key': randomUUID() },
    body: { action: 'replace_all', entries: [], expectedQueueRevision: restored.queueRevision },
  });
  assert.equal(legacyEmptyClear.status, 200);
  assert.equal(legacyEmptyClear.json().head.totalEntries, 0);
});
