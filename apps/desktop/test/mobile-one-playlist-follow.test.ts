import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  MOBILE_ONE_CONTRACT_VERSION,
  type MobileOnePlaylistFollowItemInput,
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

test('MO706-C9 歌单实际跟进、30→31→29 原子替换、自动跟进防清空、有序重复曲位分页与成员隔离', async (t) => {
  const workDir = createTempDir('mb-one-c9-follow-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const libraryRoot = path.join(workDir, 'library');
  const dataDir = path.join(workDir, 'data');
  mkdirSync(libraryRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const devicePhoneA = randomUUID();
  const deviceOneB = randomUUID();
  const deviceUnbound = randomUUID();

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-甲', revoked: false },
    { deviceId: devicePhoneA, deviceEpoch: 1, deviceName: 'iPhone-甲', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-乙', revoked: false },
    { deviceId: deviceUnbound, deviceEpoch: 1, deviceName: 'ZX706-未绑定', revoked: false },
  ]);
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  family.confirm(deviceOneB, 1, family.status(deviceOneB, 1)!.handoff!);
  // 使 deviceUnbound 保持已授权但未绑定成员状态（解除默认绑定）
  family.transfer(deviceUnbound, 1, 0, owner, memberB.id);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(devicePhoneA, 1, new Map([['model', 'iPhone18,4'], ['clientKind', 'ios']]));
  family.contact(deviceOneB, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(deviceUnbound, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  let oneAEpochLive = 1;
  const principals = new Map<string, MobilePrincipal>([
    ['token-one-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['token-phone-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devicePhoneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'hp', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['token-one-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['token-unbound', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceUnbound, deviceEpoch: 1, generation: 1, accessTokenHash: 'hu', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);

  const mockAuth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      if (p.deviceId === deviceOneA && p.deviceEpoch !== oneAEpochLive) {
        throw new MobileServiceError(403, 'RESOURCE_REVOKED');
      }
      return p;
    },
    async assertCurrent(principal: MobilePrincipal) {
      if (principal.deviceId === deviceOneA && principal.deviceEpoch !== oneAEpochLive) {
        throw new MobileServiceError(403, 'RESOURCE_REVOKED');
      }
    },
  };

  // 构建 35 首本地 FLAC 原件 + 2 首同名多版（ambiguous）
  const tracks: MobileOneCatalogTrackRecord[] = [];
  const trackById = new Map<string, MobileOneCatalogTrackRecord>();
  const makeTrack = (idx: number, opts?: { recordingId?: string; title?: string }): MobileOneCatalogTrackRecord => {
    const uuid = randomUUID();
    const rel = `track_${String(idx).padStart(2, '0')}.flac`;
    writeFileSync(path.join(libraryRoot, rel), makeMinimalFlac((idx & 0x7f) + 1));
    const rec: MobileOneCatalogTrackRecord = {
      datasetId,
      source: 'local',
      trackId: `local:track${idx}`,
      localTrackUuid: uuid,
      sourceItemId: `track${idx}`,
      assetId: `asset:${uuid}`,
      recordingId: opts?.recordingId ?? `rec:track${idx}`,
      versionId: `lv:track${idx}`,
      contentRevision: `lc:track${idx}`,
      fileRevision: '1',
      title: opts?.title ?? `周末曲目 ${idx}`,
      artists: ['测试艺人'],
      album: '周末专辑',
      albumArtist: '测试艺人',
      editionLabel: '44.1kHz · 16-bit · FLAC',
      durationMs: 180_000 + idx * 1000,
      audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 800, totalFrames: 44100, lossless: true },
      isCueSegment: false,
      cueRange: null,
      sourceRootPath: libraryRoot,
      relativePath: rel,
      available: true,
    };
    tracks.push(rec);
    trackById.set(rec.trackId, rec);
    trackById.set(rec.sourceItemId, rec);
    trackById.set(uuid, rec);
    return rec;
  };

  for (let i = 1; i <= 35; i += 1) makeTrack(i);
  const amb1 = makeTrack(91, { recordingId: 'rec:ambiguous', title: '初光（日版）' });
  const amb2 = makeTrack(92, { recordingId: 'rec:ambiguous', title: '初光（台版）' });

  // 红心：track1（成员甲）
  const t1 = trackById.get('local:track1')!;
  const hearts = new Map<string, MousaHeartPlaylistEntry[]>([
    [
      owner,
      [
        {
          recording: {
            recordingId: t1.recordingId!,
            workKey: 'work:track1',
            title: t1.title,
            artists: [...t1.artists],
            album: t1.album,
            versionMarkers: [],
            language: 'zh',
            durationMs: t1.durationMs ?? undefined,
            sources: [
              {
                sourceKind: 'local',
                sourceEntityId: t1.localTrackUuid!,
                trackId: t1.trackId,
                playable: true,
              },
            ],
          },
          sources: [{ sourceKind: 'local', sourceEntityId: t1.localTrackUuid!, likedAt: 1000, firstObservedAt: 1000 }],
          firstObservedAt: 1000,
          updatedAt: 1000,
        },
      ],
    ],
    [memberB.id, []],
  ]);

  const port: MobileOnePort = {
    async getLibraryRevision() { return '100'; },
    async findTracksByIds(_ds, ids) {
      const seen = new Set<string>();
      const out: MobileOneCatalogTrackRecord[] = [];
      for (const id of ids) {
        const hit = trackById.get(id);
        if (hit && !seen.has(hit.trackId)) {
          seen.add(hit.trackId);
          out.push(hit);
        }
      }
      return out;
    },
    async findTracksByTitle(_ds, q) {
      return tracks.filter((tr) => tr.title.includes(q));
    },
    async findTracksByRecordingIds(_ds, recIds) {
      const map = new Map<string, MobileOneCatalogTrackRecord[]>();
      for (const recId of recIds) {
        map.set(recId, tracks.filter((tr) => tr.recordingId === recId));
      }
      return map;
    },
    async getLoudness() { return { found: false }; },
    async listMemberHearts(memberId) { return hearts.get(memberId) ?? []; },
    async setMemberHeart() {
      return { recordingId: 'rec:noop', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  // 可注入的 Mac 个人歌单权威快照提供器（用于验证回家自动跟进、不可用/陈旧防清空与真正清空）
  let macAutoPlaylistState: MobileOnePersonalPlaylistSnapshotResult = {
    status: 'unavailable',
    reason: 'not_initialized',
  };
  let macAutoReadCalls = 0;
  const personalPlaylistProvider: MobileOnePersonalPlaylistProvider = {
    async readAuthoritativePlaylist(input) {
      if (input.playlistId !== 'pl-mac-auto') {
        return { status: 'unchanged', playlistId: input.playlistId, sourceRevision: input.knownSourceRevision ?? 'rev:1' };
      }
      macAutoReadCalls += 1;
      if (
        macAutoPlaylistState.status === 'ready' &&
        input.knownSourceRevision &&
        input.knownSourceRevision === macAutoPlaylistState.sourceRevision
      ) {
        return {
          status: 'unchanged',
          playlistId: input.playlistId,
          sourceRevision: macAutoPlaylistState.sourceRevision,
        };
      }
      return macAutoPlaylistState;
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
        return {
          status: 404,
          headers: [['Content-Type', 'application/json; charset=utf-8']],
          body: new Uint8Array(Buffer.from('{"error":{"code":"NOT_FOUND"}}')),
        };
      },
    },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());
  const baseUrl = started.baseUrl;
  const oneHeaders = { Authorization: 'Bearer token-one-a' };
  const phoneHeaders = { Authorization: 'Bearer token-phone-a' };
  const memberBHeaders = { Authorization: 'Bearer token-one-b' };

  const scopeA = { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 };
  const rangeIds = (from: number, to: number): string[] =>
    Array.from({ length: to - from + 1 }, (_, idx) => `local:track${from + idx}`);

  // 0. 能力探测确认新特性可发现且旧契约版本不变
  const capRes = await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', { headers: oneHeaders });
  assert.equal(capRes.status, 200);
  const cap = capRes.json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(cap.features.playlistFollowItems, true);

  // 准备其他保留来源
  await desktopService.followPlaylist({ deviceId: deviceOneA, playlistId: 'pl-other', title: '保留歌单', trackIds: ['local:track2'] });
  await desktopService.sendTracks({ deviceId: deviceOneA, trackIds: ['local:track3'] });
  const t4 = trackById.get('local:track4')!;
  const t5 = trackById.get('local:track5')!;

  // 1. 桌面 IPC 路径：30 → 31 (+3, -2) → 29 (-2 纯删除也推修订)，且保留红心/其他歌单/单发/既有回执
  await desktopService.followPlaylist({
    deviceId: deviceOneA,
    playlistId: 'pl-ipc-weekend',
    title: '周末（桌面）',
    trackIds: rangeIds(1, 30),
  });
  // 模拟 706 已将 track4 与 track5 收件并校验可播，后续歌单增删移序不得丢失既有回执
  for (const tr of [t4, t5]) {
    store.updateReceipt(scopeA, {
      itemId: oneEditionItemId(tr.versionId),
      trackId: tr.trackId,
      versionId: tr.versionId,
      contentRevision: tr.contentRevision,
      state: 'verified_playable',
      receivedBytes: 4096,
      verifiedSha256: 'a'.repeat(64),
      devicePlayable: true,
      errorCode: null,
    });
  }
  const revIpc30 = store.getInboxRevision(scopeA);
  const listForPlaylist = (plId: string): string[] =>
    store
      .listStoredInboxItems(scopeA)
      .filter((it) => it.retentions.some((r) => r.kind === 'playlist_follow' && r.refId === plId))
      .map((it) => it.trackId!)
      .sort();
  assert.equal(listForPlaylist('pl-ipc-weekend').length, 30);

  const ipc31Ids = [...rangeIds(1, 30).filter((id) => id !== 'local:track5' && id !== 'local:track6'), 'local:track31', 'local:track32', 'local:track33'];
  await desktopService.followPlaylist({
    deviceId: deviceOneA,
    playlistId: 'pl-ipc-weekend',
    title: '周末（桌面）',
    trackIds: ipc31Ids,
  });
  const revIpc31 = store.getInboxRevision(scopeA);
  assert.notEqual(revIpc31, revIpc30, '30→31 必须推进 inboxRevision');
  const ipcActual31 = listForPlaylist('pl-ipc-weekend');
  assert.equal(ipcActual31.length, 31);
  assert.equal(ipcActual31.includes('local:track5'), false, '移出的 track5 必须移除 playlist_follow 保留');
  assert.equal(ipcActual31.includes('local:track6'), false, '移出的 track6 必须移除 playlist_follow 保留');
  assert.equal(store.getReceipt(scopeA, oneEditionItemId(t5.versionId))?.state, 'verified_playable', '即使曲目从歌单移除，既有收件回执也不得丢失');

  // 再移 2（纯删除）：31 → 29
  const ipc29Ids = ipc31Ids.filter((id) => id !== 'local:track7' && id !== 'local:track8');
  await desktopService.followPlaylist({
    deviceId: deviceOneA,
    playlistId: 'pl-ipc-weekend',
    title: '周末（桌面）',
    trackIds: ipc29Ids,
  });
  const revIpc29 = store.getInboxRevision(scopeA);
  assert.notEqual(revIpc29, revIpc31, '31→29 纯删除必须推进 inboxRevision');
  assert.equal(listForPlaylist('pl-ipc-weekend').length, 29);

  // 确认其他来源完好保留
  const storedAfterIpc = store.listStoredInboxItems(scopeA);
  assert.ok(storedAfterIpc.some((it) => it.trackId === 'local:track2' && it.retentions.some((r) => r.kind === 'playlist_follow' && r.refId === 'pl-other')));
  assert.ok(storedAfterIpc.some((it) => it.trackId === 'local:track3' && it.retentions.some((r) => r.kind === 'manual_send')));
  await desktopService.unfollowPlaylist({ deviceId: deviceOneA, playlistId: 'pl-ipc-weekend' });

  // 2. HTTPS 路径：POST /playlists/follow 同样原子替换 30 → 31 → 29
  const postFollow = async (
    playlistId: string,
    playlistTitle: string,
    items: MobileOnePlaylistFollowItemInput[],
    opts?: { source?: 'personal' | 'local'; sourceRevision?: string; headers?: Record<string, string> },
  ) =>
    httpsRequest(baseUrl, '/mobile/v1/one/playlists/follow', {
      method: 'POST',
      headers: { ...(opts?.headers ?? oneHeaders), 'Idempotency-Key': `idem-${randomUUID()}` },
      body: {
        playlistId,
        playlistTitle,
        source: opts?.source ?? 'local',
        ...(opts?.sourceRevision ? { sourceRevision: opts.sourceRevision } : {}),
        items,
      },
    });

  const f30 = await postFollow('pl-https-weekend', '周末（HTTPS）', rangeIds(1, 30).map((trackId) => ({ trackId })));
  assert.equal(f30.status, 200);
  assert.equal(f30.json().follow.itemCount, 30);
  const httpsRev30 = f30.json().inboxRevision;
  assert.equal(listForPlaylist('pl-https-weekend').length, 30);

  const f31 = await postFollow('pl-https-weekend', '周末（HTTPS）', ipc31Ids.map((trackId) => ({ trackId })));
  assert.equal(f31.status, 200);
  assert.equal(f31.json().follow.itemCount, 31);
  const httpsRev31 = f31.json().inboxRevision;
  assert.notEqual(httpsRev31, httpsRev30);
  assert.equal(listForPlaylist('pl-https-weekend').length, 31);

  const f29 = await postFollow('pl-https-weekend', '周末（HTTPS）', ipc29Ids.map((trackId) => ({ trackId })));
  assert.equal(f29.status, 200);
  assert.equal(f29.json().follow.itemCount, 29);
  const httpsRev29 = f29.json().inboxRevision;
  assert.notEqual(httpsRev29, httpsRev31, 'HTTPS 单删/纯删必须推进 inboxRevision');
  assert.equal(listForPlaylist('pl-https-weekend').length, 29);

  // 3. 有序曲位接口：重复曲、在线缺曲、多版待选、已收件回执关联、有界分页与移序游标失效
  const slotInputs: MobileOnePlaylistFollowItemInput[] = [
    { trackId: 'local:track1' },
    { trackId: 'local:track4' },
    { trackId: 'local:track1' }, // 重复曲
    { trackId: 'nt:998877', title: '网易云独享单曲' }, // 在线不可离线
    { recordingId: 'rec:ambiguous', title: '初光' }, // 多版待选
    { trackId: 'local:missing-999', title: '已删本地文件' }, // 缺曲
  ];
  const fSlots = await postFollow('pl-slots', '精选有序歌单', slotInputs);
  assert.equal(fSlots.status, 200);
  const slotsFollow = fSlots.json().follow;
  assert.equal(slotsFollow.itemCount, 6);
  assert.equal(slotsFollow.resolvedCount, 3);
  assert.equal(slotsFollow.uniqueInboxItemCount, 2, '重复曲在收件箱按唯一版本去重，但曲位总数保留 6');
  assert.equal(slotsFollow.ambiguousCount, 1);
  assert.equal(slotsFollow.unavailableCount, 2);
  assert.equal(slotsFollow.syncState, 'synced');

  // 越界 limit > 100 必须被拒绝
  const overLimit = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-slots/items?limit=101', { headers: oneHeaders });
  assert.equal(overLimit.status, 400);
  assert.equal(overLimit.json().code, 'INVALID_REQUEST');

  // 3 页有界分页（limit=2）
  const p1Res = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-slots/items?limit=2', { headers: oneHeaders });
  assert.equal(p1Res.status, 200);
  const p1 = p1Res.json();
  assert.equal(p1.totalSlots, 6);
  assert.equal(p1.hasMore, true);
  assert.ok(typeof p1.nextCursor === 'string' && p1.nextCursor.startsWith('pfi1:'));
  assert.equal(p1.items[0].position, 0);
  assert.equal(p1.items[0].status, 'resolved');
  assert.equal(p1.items[0].trackId, 'local:track1');
  assert.equal(p1.items[0].inboxItemId, oneEditionItemId('lv:track1'));
  assert.equal(p1.items[1].position, 1);
  assert.equal(p1.items[1].trackId, 'local:track4');
  assert.equal(p1.items[1].receiptState, 'verified_playable', '曲位必须关联实时收件状态');

  const p2Res = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/playlists/follows/pl-slots/items?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`,
    { headers: oneHeaders },
  );
  assert.equal(p2Res.status, 200);
  const p2 = p2Res.json();
  assert.equal(p2.items[0].position, 2);
  assert.equal(p2.items[0].status, 'resolved');
  assert.equal(p2.items[0].trackId, 'local:track1');
  assert.equal(p2.items[0].inboxItemId, p1.items[0].inboxItemId, '重复曲的两个曲位共享同一收件项 ID');
  assert.equal(p2.items[1].position, 3);
  assert.equal(p2.items[1].status, 'unavailable');
  assert.equal(p2.items[1].reason, 'online_only');
  assert.equal(p2.items[1].inboxItemId, null);
  assert.equal(p2.items[1].receiptState, null);

  const p3Res = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/playlists/follows/pl-slots/items?limit=2&cursor=${encodeURIComponent(p2.nextCursor)}`,
    { headers: oneHeaders },
  );
  assert.equal(p3Res.status, 200);
  const p3 = p3Res.json();
  assert.equal(p3.hasMore, false);
  assert.equal(p3.nextCursor, null);
  assert.equal(p3.items[0].position, 4);
  assert.equal(p3.items[0].status, 'ambiguous');
  assert.equal(p3.items[0].recordingId, 'rec:ambiguous');
  assert.equal(p3.items[0].candidateCount, 2);
  assert.deepEqual([...p3.items[0].candidateTrackIds].sort(), [amb1.trackId, amb2.trackId].sort());
  assert.equal(p3.items[1].position, 5);
  assert.equal(p3.items[1].status, 'unavailable');
  assert.equal(p3.items[1].reason, 'NOT_FOUND');

  // 重排顺序（成员集合完全相同，但顺序变化）必须推进 followRevision 并使旧游标返回 409 PLAYLIST_CURSOR_EXPIRED
  const reorderedInputs: MobileOnePlaylistFollowItemInput[] = [
    slotInputs[1]!, // track4 移到首位
    slotInputs[0]!, // track1
    slotInputs[2]!, // track1 重复
    slotInputs[3]!,
    slotInputs[4]!,
    slotInputs[5]!,
  ];
  const fReordered = await postFollow('pl-slots', '精选有序歌单', reorderedInputs);
  assert.equal(fReordered.status, 200);
  assert.notEqual(fReordered.json().follow.followRevision, p1.followRevision, '纯重排顺序必须推进 followRevision');

  const staleCursorRes = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/playlists/follows/pl-slots/items?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`,
    { headers: oneHeaders },
  );
  assert.equal(staleCursorRes.status, 409);
  assert.equal(staleCursorRes.json().code, 'PLAYLIST_CURSOR_EXPIRED');

  const freshSlotsRes = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-slots/items?limit=10', { headers: oneHeaders });
  assert.equal(freshSlotsRes.status, 200);
  assert.equal(freshSlotsRes.json().items[0].trackId, 'local:track4');
  assert.equal(freshSlotsRes.json().items[0].receiptState, 'verified_playable');
  assert.equal(freshSlotsRes.json().items[1].trackId, 'local:track1');
  assert.equal(freshSlotsRes.json().items[2].trackId, 'local:track1');

  // 4. Mac 个人歌单回家自动跟进（无需手动重发）+ 不可用/陈旧防清空 + 真正清空 + 手动退订永不再跟
  macAutoPlaylistState = {
    status: 'ready',
    playlistId: 'pl-mac-auto',
    playlistTitle: 'Mac 个人周末歌单',
    sourceRevision: 'rev:1',
    items: rangeIds(1, 30).map((trackId) => ({ trackId })),
  };
  // 首次由 Mac 跟进（带 rev:1）
  const initMacFollow = await postFollow('pl-mac-auto', 'Mac 个人周末歌单', rangeIds(1, 30).map((trackId) => ({ trackId })), {
    source: 'personal',
    sourceRevision: 'rev:1',
  });
  assert.equal(initMacFollow.status, 200);
  const autoRev1 = initMacFollow.json().inboxRevision;
  assert.equal(listForPlaylist('pl-mac-auto').length, 30);

  // Mac 端后续在个人歌单中增 3、移 2 并调换前两首顺序（rev:2），用户不手动重发
  const macV2Ids = [
    'local:track2',
    'local:track1',
    ...rangeIds(3, 30).filter((id) => id !== 'local:track10' && id !== 'local:track11'),
    'local:track31',
    'local:track32',
    'local:track33',
  ];
  macAutoPlaylistState = {
    status: 'ready',
    playlistId: 'pl-mac-auto',
    playlistTitle: 'Mac 个人周末歌单（已改序）',
    sourceRevision: 'rev:2',
    items: macV2Ids.map((trackId) => ({ trackId })),
  };

  // 706 回家拉取 /inbox 即自动跟进到 rev:2！
  const homeInboxRes = await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=100&detail=light', { headers: oneHeaders });
  assert.equal(homeInboxRes.status, 200);
  assert.notEqual(homeInboxRes.json().inboxRevision, autoRev1);
  assert.equal(listForPlaylist('pl-mac-auto').length, 31);
  assert.equal(listForPlaylist('pl-mac-auto').includes('local:track10'), false);
  assert.equal(listForPlaylist('pl-mac-auto').includes('local:track33'), true);

  const autoItemsRes = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-mac-auto/items?limit=5', { headers: oneHeaders });
  assert.equal(autoItemsRes.status, 200);
  assert.equal(autoItemsRes.json().follow.playlistTitle, 'Mac 个人周末歌单（已改序）');
  assert.equal(autoItemsRes.json().follow.sourceRevision, 'rev:2');
  assert.equal(autoItemsRes.json().follow.syncState, 'synced');
  assert.equal(autoItemsRes.json().totalSlots, 31);
  assert.equal(autoItemsRes.json().items[0].trackId, 'local:track2');
  assert.equal(autoItemsRes.json().items[1].trackId, 'local:track1');
  const revAfterAutoV2 = store.getInboxRevision(scopeA);

  // 4b. 权威来源暂时不可用：绝对不得清空已跟进歌单与保留！
  macAutoPlaylistState = { status: 'unavailable', reason: 'rpc_timeout' };
  const unavailFollowsRes = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows', { headers: oneHeaders });
  assert.equal(unavailFollowsRes.status, 200);
  const unavailRec = unavailFollowsRes.json().follows.find((f: any) => f.playlistId === 'pl-mac-auto');
  assert.equal(unavailRec.itemCount, 31, '来源不可用时曲目数不得被清空');
  assert.equal(unavailRec.syncState, 'source_unavailable');
  assert.equal(listForPlaylist('pl-mac-auto').length, 31);
  assert.equal(store.getInboxRevision(scopeA), revAfterAutoV2);

  // 4c. 陈旧来源（显式 stale 及倒退版本号 rev:1 < rev:2）：均不得覆盖或清空！
  macAutoPlaylistState = { status: 'stale', reason: 'stale_cache' };
  const staleRes1 = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-mac-auto/items?limit=5', { headers: oneHeaders });
  assert.equal(staleRes1.status, 200);
  assert.equal(staleRes1.json().totalSlots, 31);
  assert.equal(staleRes1.json().follow.syncState, 'source_stale');

  macAutoPlaylistState = {
    status: 'ready',
    playlistId: 'pl-mac-auto',
    playlistTitle: '倒退旧版',
    sourceRevision: 'rev:1',
    items: [{ trackId: 'local:track1' }],
  };
  const staleRes2 = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-mac-auto/items?limit=5', { headers: oneHeaders });
  assert.equal(staleRes2.status, 200);
  assert.equal(staleRes2.json().totalSlots, 31, '旧版本号 rev:1 不得覆盖较新的 rev:2');
  assert.equal(staleRes2.json().follow.sourceRevision, 'rev:2');
  assert.equal(staleRes2.json().follow.syncState, 'source_stale');
  assert.equal(listForPlaylist('pl-mac-auto').length, 31);

  // 4d. 权威来源明确确认已清空（rev:3, items: []）：清理 pl-mac-auto 保留，但红心/其他歌单/单发必须完好
  macAutoPlaylistState = {
    status: 'ready',
    playlistId: 'pl-mac-auto',
    playlistTitle: 'Mac 个人周末歌单（已改序）',
    sourceRevision: 'rev:3',
    items: [],
  };
  const clearedRes = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-mac-auto/items?limit=5', { headers: oneHeaders });
  assert.equal(clearedRes.status, 200);
  assert.equal(clearedRes.json().totalSlots, 0);
  assert.equal(clearedRes.json().follow.syncState, 'synced');
  assert.equal(listForPlaylist('pl-mac-auto').length, 0);
  // 红心 track1 仍在收件箱
  const inboxAfterClear = await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=100&detail=light', { headers: oneHeaders });
  assert.equal(inboxAfterClear.status, 200);
  const inboxItemsAfterClear = inboxAfterClear.json().items as Array<{ trackId: string; retentionReasons: Array<{ kind: string; refId: string }> }>;
  assert.ok(inboxItemsAfterClear.some((it) => it.trackId === 'local:track1' && it.retentionReasons.some((r) => r.kind === 'heart')));
  assert.ok(inboxItemsAfterClear.some((it) => it.trackId === 'local:track2' && it.retentionReasons.some((r) => r.kind === 'playlist_follow' && r.refId === 'pl-other')));
  assert.ok(inboxItemsAfterClear.some((it) => it.trackId === 'local:track3' && it.retentionReasons.some((r) => r.kind === 'manual_send')));

  // 4e. 手动退订后不再自动跟进
  macAutoPlaylistState = {
    status: 'ready',
    playlistId: 'pl-mac-auto',
    playlistTitle: 'Mac 个人周末歌单',
    sourceRevision: 'rev:4',
    items: rangeIds(1, 5).map((trackId) => ({ trackId })),
  };
  await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows', { headers: oneHeaders });
  assert.equal(listForPlaylist('pl-mac-auto').length, 5);

  const unfollowRes = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/unfollow', {
    method: 'POST',
    headers: { ...oneHeaders, 'Idempotency-Key': `idem-${randomUUID()}` },
    body: { playlistId: 'pl-mac-auto' },
  });
  assert.equal(unfollowRes.status, 200);
  assert.equal(unfollowRes.json().playlistId, 'pl-mac-auto');
  assert.ok(unfollowRes.json().retainedByOtherCount >= 2, 'track2(其他歌单)与 track3(单发)仍由其他来源保留');

  // Mac 端再次修改到 rev:5 后，回家同步不得复活已退订的歌单
  const readsBeforePostUnfollow = macAutoReadCalls;
  macAutoPlaylistState = {
    status: 'ready',
    playlistId: 'pl-mac-auto',
    playlistTitle: 'Mac 个人周末歌单（退订后又修改）',
    sourceRevision: 'rev:5',
    items: rangeIds(1, 10).map((trackId) => ({ trackId })),
  };
  await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=50&detail=light', { headers: oneHeaders });
  await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows', { headers: oneHeaders });
  assert.equal(macAutoReadCalls, readsBeforePostUnfollow, '手动退订后不得再触发自动跟进读取');
  assert.equal(listForPlaylist('pl-mac-auto').length, 0);
  const afterUnfollowItems = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-mac-auto/items', { headers: oneHeaders });
  assert.equal(afterUnfollowItems.status, 404);
  assert.equal(afterUnfollowItems.json().code, 'PLAYLIST_NOT_FOUND');

  // 5. 成员 / 设备 / 代次校验 + 旧端兼容
  // 5a. 同成员 iPhone 轻量读旧接口 /playlists/follows（不带 targetDeviceId）与读指定设备曲位均兼容
  const phoneFollows = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows', { headers: phoneHeaders });
  assert.equal(phoneFollows.status, 200);
  assert.ok(phoneFollows.json().follows.some((f: any) => f.playlistId === 'pl-slots'));
  const phoneSlots = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/playlists/follows/pl-slots/items?targetDeviceId=${encodeURIComponent(deviceOneA)}&limit=10`,
    { headers: phoneHeaders },
  );
  assert.equal(phoneSlots.status, 200);
  assert.equal(phoneSlots.json().totalSlots, 6);

  // 5b. 跨成员访问与跨成员游标必须拒绝
  const memberBDirect = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-slots/items', { headers: memberBHeaders });
  assert.equal(memberBDirect.status, 404);
  const memberBTargetA = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/playlists/follows/pl-slots/items?targetDeviceId=${encodeURIComponent(deviceOneA)}`,
    { headers: memberBHeaders },
  );
  assert.equal(memberBTargetA.status, 403);
  assert.equal(memberBTargetA.json().code, 'MEMBER_MISMATCH');

  // 成员乙携带成员甲游标必须报 409 MEMBER_BINDING_CHANGED
  const memberBCursor = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/playlists/follows/pl-slots/items?cursor=${encodeURIComponent(p1.nextCursor)}`,
    { headers: memberBHeaders },
  );
  assert.equal(memberBCursor.status, 409);
  assert.equal(memberBCursor.json().code, 'MEMBER_BINDING_CHANGED');

  // 5c. 未绑定成员设备必须报 403 FORBIDDEN_UNBOUND
  const unboundRes = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-slots/items', {
    headers: { Authorization: 'Bearer token-unbound' },
  });
  assert.equal(unboundRes.status, 403);
  assert.equal(unboundRes.json().code, 'FORBIDDEN_UNBOUND');

  // 5d. 撤销设备代次后必须报 403 DEVICE_REVOKED
  oneAEpochLive = 2;
  const revokedRes = await httpsRequest(baseUrl, '/mobile/v1/one/playlists/follows/pl-slots/items', { headers: oneHeaders });
  assert.equal(revokedRes.status, 403);
  assert.equal(revokedRes.json().code, 'DEVICE_REVOKED');

  // 5e. 撤权清理必须同时清除旧代次收件回执，防止泄漏给后续代次
  oneBackend.onDeviceRevoked(datasetId, deviceOneA, 1);
  assert.equal(store.getReceipt(scopeA, oneEditionItemId(t5.versionId)), null, '撤权清理必须清除旧代次的收件回执');
});

test('MO706-C9 兼容迁移：历史带 ON DELETE CASCADE 的 one_transfer_receipts 库自动剥离外键并保活回执', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const workDir = createTempDir('mb-one-c9-migrate-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const dbPath = path.join(workDir, 'legacy-one-sync.v1.sqlite');

  // 创建历史版库：one_transfer_receipts 带 ON DELETE CASCADE 外键且已有 1 条已验证回执
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE one_inbox_items (
      dataset_id TEXT NOT NULL, member_id TEXT NOT NULL, device_id TEXT NOT NULL, device_epoch INTEGER NOT NULL,
      item_id TEXT NOT NULL, recording_id TEXT, track_id TEXT, version_id TEXT, content_revision TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, item_id)
    ) STRICT;
    CREATE TABLE one_inbox_retentions (
      dataset_id TEXT NOT NULL, member_id TEXT NOT NULL, device_id TEXT NOT NULL, device_epoch INTEGER NOT NULL,
      item_id TEXT NOT NULL, reason_kind TEXT NOT NULL, reason_ref_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, item_id, reason_kind, reason_ref_id),
      FOREIGN KEY (dataset_id, member_id, device_id, device_epoch, item_id)
        REFERENCES one_inbox_items(dataset_id, member_id, device_id, device_epoch, item_id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE one_transfer_receipts (
      dataset_id TEXT NOT NULL, member_id TEXT NOT NULL, device_id TEXT NOT NULL, device_epoch INTEGER NOT NULL,
      item_id TEXT NOT NULL, track_id TEXT, version_id TEXT, content_revision TEXT,
      state TEXT NOT NULL, received_bytes INTEGER NOT NULL DEFAULT 0, verified_sha256 TEXT,
      device_playable INTEGER NOT NULL DEFAULT 0, error_code TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY (dataset_id, member_id, device_id, device_epoch, item_id),
      FOREIGN KEY (dataset_id, member_id, device_id, device_epoch, item_id)
        REFERENCES one_inbox_items(dataset_id, member_id, device_id, device_epoch, item_id) ON DELETE CASCADE
    ) STRICT;
  `);
  const ds = randomUUID();
  const dev = randomUUID();
  const scope = { datasetId: ds, memberId: owner, deviceId: dev, deviceEpoch: 1 };
  const itemId = oneEditionItemId('lv:legacy-1');
  legacy.prepare('INSERT INTO one_inbox_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    ds, owner, dev, 1, itemId, 'rec:legacy-1', 'local:legacy-1', 'lv:legacy-1', 'lc:legacy-1', 1000,
  );
  legacy.prepare('INSERT INTO one_inbox_retentions VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    ds, owner, dev, 1, itemId, 'playlist_follow', 'pl-legacy', 1000,
  );
  legacy.prepare('INSERT INTO one_transfer_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    ds, owner, dev, 1, itemId, 'local:legacy-1', 'lv:legacy-1', 'lc:legacy-1', 'verified_playable', 4096, 'b'.repeat(64), 1, null, 1000,
  );
  legacy.close();

  // 用新版 OneSyncStore 打开：自动迁移剥离 CASCADE 外键，并保留既有回执
  const migrated = new OneSyncStore(dbPath);
  t.after(() => migrated.close());
  assert.equal(migrated.getReceipt(scope, itemId)?.state, 'verified_playable');

  // 替换为空歌单快照后，item 从 one_inbox_items 移除，但回执仍完好保留
  migrated.replacePlaylistFollowSnapshot(scope, {
    playlistId: 'pl-legacy',
    playlistTitle: '历史歌单',
    source: 'personal',
    slots: [],
  });
  assert.equal(migrated.listStoredInboxItems(scope).length, 0);
  assert.equal(migrated.getReceipt(scope, itemId)?.state, 'verified_playable');
});
