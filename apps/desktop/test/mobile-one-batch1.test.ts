import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import {
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_LOUDNESS_REFERENCE,
  type MousaHeartPlaylistEntry,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOneLoudnessLookupRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { createMobileDaily35Backend } from '../src/main/mobile-daily35-backend.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { RecommendationsStore } from '../../../packages/bridge-core/src/recommendations/store.js';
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

function makeSyntheticFlac(
  targetBytes: number,
  seedByte: number,
  spec: { sampleRateHz: number; bitsPerSample: number; channels: number; totalFrames: number },
): { bytes: Buffer; sha256: string } {
  const buf = Buffer.alloc(targetBytes, seedByte);
  Buffer.from('fLaC', 'ascii').copy(buf, 0);
  // Last metadata block (0x80) | blockType=0 (STREAMINFO), length = 34 (0x000022)
  buf.writeUInt32BE(0x80000022, 4);
  // STREAMINFO body (bytes 8..41): min/max block size (4096)
  buf.writeUInt16BE(4096, 8);
  buf.writeUInt16BE(4096, 10);
  // min/max frame size (bytes 12..17) = 0
  buf.fill(0, 12, 18);
  // Pack 20-bit sampleRate | 3-bit (channels-1) | 5-bit (bps-1) | 36-bit totalSamples into bytes 18..25
  const sr = spec.sampleRateHz & 0xfffff;
  const ch = (spec.channels - 1) & 0x07;
  const bps = (spec.bitsPerSample - 1) & 0x1f;
  const high4 = Math.floor(spec.totalFrames / 4_294_967_296) & 0x0f;
  const low32 = spec.totalFrames >>> 0;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = ((bps & 0x0f) << 4) | high4;
  buf.writeUInt32BE(low32, 22);
  // MD5 signature placeholder (bytes 26..41)
  buf.fill(seedByte, 26, 42);
  for (let i = 42; i < targetBytes; i += 4096) {
    buf[i] = (seedByte + (i & 0xff)) & 0xff;
  }
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return { bytes: buf, sha256 };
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

test('MO-01..04 首轮全链路：双版《初光》、131072+2360200 断点续传、换版拦截、歧义选版、跨成员隔离、撤权与总开关', async (t) => {
  const workDir = createTempDir('mb-one-batch1-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const libraryRoot = path.join(workDir, 'library');
  const dataDir = path.join(workDir, 'data');
  mkdirSync(libraryRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // 构造与《初光》A（2,491,272 B / 4,233,600 帧）和 D（2,035,230 B / 2,880,000 帧）严格等长且含规范 FLAC STREAMINFO 的合成文件
  const flacA = makeSyntheticFlac(2_491_272, 0x41, { sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 4_233_600 });
  const flacD = makeSyntheticFlac(2_035_230, 0x44, { sampleRateHz: 96000, bitsPerSample: 24, channels: 2, totalFrames: 2_880_000 });
  const relA = 'Mousa One/原厂播放验证/01 初光.flac';
  const relD = 'Mousa One/室内乐选段/01 初光.flac';
  mkdirSync(path.dirname(path.join(libraryRoot, relA)), { recursive: true });
  mkdirSync(path.dirname(path.join(libraryRoot, relD)), { recursive: true });
  writeFileSync(path.join(libraryRoot, relA), flacA.bytes);
  writeFileSync(path.join(libraryRoot, relD), flacD.bytes);

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const devicePhoneA = randomUUID();
  const deviceOneB = randomUUID();

  // 配置家庭成员甲（owner）与成员乙（memberB）
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');
  const pairedDevices = [
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-甲', revoked: false },
    { deviceId: devicePhoneA, deviceEpoch: 1, deviceName: 'iPhone-甲', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-乙', revoked: false },
  ];
  family.inventory(pairedDevices);
  // 首轮 migrated 后把 deviceOneB 换绑给 memberB
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  const statusB = family.status(deviceOneB, 1)!;
  family.confirm(deviceOneB, 1, statusB.handoff!);

  const principals = new Map<string, MobilePrincipal>([
    [
      'token-one-a',
      {
        serverId,
        datasetId,
        accountDomain: 'mousa:owner',
        deviceId: deviceOneA,
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: 'hash-one-a',
        accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ],
    [
      'token-phone-a',
      {
        serverId,
        datasetId,
        accountDomain: 'mousa:owner',
        deviceId: devicePhoneA,
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: 'hash-phone-a',
        accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ],
    [
      'token-one-b',
      {
        serverId,
        datasetId,
        accountDomain: 'mousa:owner',
        deviceId: deviceOneB,
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: 'hash-one-b',
        accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ],
  ]);
  const revokedDevices = new Set<string>();

  const mockAuth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string): Promise<MobilePrincipal> {
      const p = principals.get(token);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      if (revokedDevices.has(p.deviceId)) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
      return p;
    },
    async assertCurrent(p: MobilePrincipal): Promise<void> {
      if (revokedDevices.has(p.deviceId)) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
    },
  };

  // 构建曲目集合（A, D, CUE 分轨, DSD, 在线网易云）
  const uuidA = randomUUID();
  const uuidD = randomUUID();
  const uuidCue = randomUUID();
  const uuidDsd = randomUUID();
  const recChuguang = 'rec:chuguang:v1';
  const recAmbiguous = 'rec:ambiguous:v1';
  const recOnlineOnly = 'rec:online:v1';

  let trackARev = 'lc:rev-a-1';
  let trackAFileRev = '1';
  let trackALoudness: MobileOneLoudnessLookupRecord = {
    found: true,
    integratedLufs: -10.0,
    truePeakDbtp: -1.0,
    albumIntegratedLufs: -10.0,
    albumTruePeakDbtp: -1.0,
    fileSignature: 'sig-a-1',
    analyzedAt: 1_797_724_800_000,
  };

  const makeTrackA = (): MobileOneCatalogTrackRecord => ({
    datasetId,
    source: 'local',
    trackId: `mt:${datasetId}:${uuidA}:aaaa0001`,
    localTrackUuid: uuidA,
    sourceItemId: `ls:${datasetId}:asset-a`,
    assetId: 'asset-a',
    recordingId: recChuguang,
    versionId: 'lv:1111111111111111111111111111111111111111111111111111111111111111',
    contentRevision: trackARev,
    fileRevision: trackAFileRev,
    title: '初光',
    artists: ['Mousa One'],
    album: 'Mousa One · 原厂播放验证',
    albumArtist: 'Mousa One',
    editionLabel: '96秒 · 44.1kHz/16-bit FLAC',
    durationMs: 96_000,
    audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 208, totalFrames: null, lossless: true },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: libraryRoot,
    relativePath: relA,
    available: true,
  });

  const trackD: MobileOneCatalogTrackRecord = {
    datasetId,
    source: 'local',
    trackId: `mt:${datasetId}:${uuidD}:dddd0001`,
    localTrackUuid: uuidD,
    sourceItemId: `ls:${datasetId}:asset-d`,
    assetId: 'asset-d',
    recordingId: recChuguang,
    versionId: 'lv:2222222222222222222222222222222222222222222222222222222222222222',
    contentRevision: 'lc:rev-d-1',
    fileRevision: '1',
    title: '初光',
    artists: ['Mousa One'],
    album: 'Mousa One · 室内乐选段',
    albumArtist: 'Mousa One',
    editionLabel: '30秒 · 96kHz/24-bit FLAC',
    durationMs: 30_000,
    audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 96000, bitsPerSample: 24, channels: 2, bitrateKbps: 543, totalFrames: null, lossless: true },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: libraryRoot,
    relativePath: relD,
    available: true,
  };

  const trackCue: MobileOneCatalogTrackRecord = {
    ...makeTrackA(),
    trackId: `mt:${datasetId}:${uuidCue}:cccc0001`,
    localTrackUuid: uuidCue,
    assetId: 'asset-cue',
    versionId: 'lv:3333333333333333333333333333333333333333333333333333333333333333',
    contentRevision: 'lc:rev-cue-1',
    isCueSegment: true,
    cueRange: { startFrame: 0, endFrame: 7200, timebaseHz: 75 },
    title: '整轨分轨样本',
  };

  const trackDsd: MobileOneCatalogTrackRecord = {
    ...makeTrackA(),
    trackId: `mt:${datasetId}:${uuidDsd}:dddd0002`,
    localTrackUuid: uuidDsd,
    assetId: 'asset-dsd',
    versionId: 'lv:4444444444444444444444444444444444444444444444444444444444444444',
    contentRevision: 'lc:rev-dsd-1',
    audio: { container: 'DSF', codec: 'DSD', sampleRateHz: 2822400, bitsPerSample: 1, channels: 2, bitrateKbps: 5644, totalFrames: null, lossless: true },
    title: 'DSD64 样本',
  };

  const trackOnline: MobileOneCatalogTrackRecord = {
    datasetId,
    source: 'netease',
    trackId: 'nt:999001',
    localTrackUuid: null,
    sourceItemId: '999001',
    assetId: null,
    recordingId: recOnlineOnly,
    versionId: 'nv:999001',
    contentRevision: 'nc:999001',
    fileRevision: null,
    title: '仅在线曲目',
    artists: ['云端艺人'],
    album: '云端专辑',
    albumArtist: '云端艺人',
    editionLabel: '网易云在线',
    durationMs: 210_000,
    audio: { container: 'STREAM', codec: 'FLAC', sampleRateHz: null, bitsPerSample: null, channels: 2, bitrateKbps: null, totalFrames: null, lossless: false },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: null,
    relativePath: null,
    available: true,
  };

  const memberHearts = new Map<string, Map<string, { entry: MousaHeartPlaylistEntry; updatedAt: number }>>([
    [owner, new Map()],
    [memberB.id, new Map()],
  ]);

  const allTracks = (): MobileOneCatalogTrackRecord[] => [makeTrackA(), trackD, trackCue, trackDsd, trackOnline];
  let oneEnabled = true;
  let loudnessLookups = 0;

  const port: MobileOnePort = {
    async getLibraryRevision() { return '630665'; },
    async findTracksByIds(_ds, ids) {
      const set = new Set(ids);
      return allTracks().filter((tr) => set.has(tr.trackId));
    },
    async findTracksByTitle(_ds, q) {
      return allTracks().filter((tr) => tr.title.includes(q));
    },
    async findTracksByRecordingIds(_ds, recIds) {
      const map = new Map<string, MobileOneCatalogTrackRecord[]>();
      for (const recId of recIds) {
        if (recId === recChuguang) map.set(recId, [makeTrackA(), trackD]);
        else if (recId === recAmbiguous) map.set(recId, [makeTrackA(), trackD, trackOnline]);
        else if (recId === recOnlineOnly) map.set(recId, [trackOnline]);
      }
      return map;
    },
    async getLoudness(track) {
      loudnessLookups += 1;
      if (track.localTrackUuid === uuidA) return trackALoudness;
      return { found: false };
    },
    async listMemberHearts(memberId) {
      return [...(memberHearts.get(memberId)?.values() ?? [])].map((v) => v.entry);
    },
    async setMemberHeart(input) {
      const m = memberHearts.get(input.memberId)!;
      const recId = input.recordingId ?? input.track?.recordingId ?? `rec:${input.track?.trackId}`;
      const existing = m.get(recId);
      if (existing && typeof input.clientTimestampMs === 'number' && input.clientTimestampMs < existing.updatedAt) {
        return {
          recordingId: recId,
          liked: true,
          replayed: false,
          applied: false,
          supersededByNewer: true,
          candidates: recId === recChuguang ? [makeTrackA(), trackD] : input.track ? [input.track] : [],
        };
      }
      const now = Math.max(Date.now(), input.clientTimestampMs ?? 0);
      if (input.liked) {
        m.set(recId, {
          updatedAt: now,
          entry: {
            recording: {
              recordingId: recId,
              workKey: recId,
              title: input.track?.title ?? '初光',
              artists: [...(input.track?.artists ?? ['Mousa One'])],
              album: input.track?.album ?? 'Mousa One',
              versionMarkers: [],
              language: 'zh',
              sources: [],
            },
            sources: [{ sourceKind: input.track?.source === 'netease' ? 'netease' : 'local', sourceEntityId: input.track?.trackId ?? recId, firstObservedAt: now }],
            firstObservedAt: existing?.entry.firstObservedAt ?? now,
            updatedAt: now,
          },
        });
      } else {
        m.delete(recId);
      }
      return {
        recordingId: recId,
        liked: input.liked,
        replayed: false,
        applied: true,
        supersededByNewer: false,
        candidates: recId === recChuguang ? [makeTrackA(), trackD] : recId === recAmbiguous ? [makeTrackA(), trackD, trackOnline] : input.track ? [input.track] : [],
      };
    },
  };

  const syncDbPath = path.join(dataDir, 'mousa-one-sync.v1.sqlite');
  let store = new OneSyncStore(syncDbPath);
  const tls = generateSelfSignedCert(workDir);

  const startServer = async () => {
    const oneBackend = createMobileOneBackend({
      auth: mockAuth,
      family,
      store,
      port,
      enabled: () => oneEnabled,
      assertCurrent() {},
    });
    const daily35Backend = createMobileDaily35Backend({
      auth: mockAuth,
      family,
      port: {
        listHearts: async () => ({
          accountDomain: 'mousa:owner',
          items: [],
          total: 0,
          offset: 0,
          limit: 50,
          hasMore: false,
          sourceCounts: { local: 0, netease: 0, mobile: 0, roon: 0 },
        }),
        toggleHeart: async () => ({ recordingId: 'rec:0', aggregatedLiked: false, activeSources: [] }),
        getIssue: async () => ({} as any),
        submitFeedback: async () => ({ accepted: 0, deduplicated: 0 }),
        getProfileSummary: async () => ({} as any),
      },
      assertCurrent() {},
    });
    const stubLegacyBackend = {
      async dispatch() {
        const body = Buffer.from(JSON.stringify({ contractVersion: '0.1.0', serverId, displayName: 'Mousa Test', environment: 'development' }));
        return { status: 200, headers: [['Content-Type', 'application/json'], ['Content-Length', String(body.byteLength)]] as [string, string][], body };
      },
    };
    const server = createMobileHttpsServer({
      tls,
      host: '127.0.0.1',
      port: 0,
      backend: stubLegacyBackend,
      daily35: daily35Backend,
      mousaOne: oneBackend,
    });
    const listening = await server.start();
    return { server, oneBackend, baseUrl: listening.baseUrl };
  };

  let running = await startServer();
  t.after(async () => {
    await running.server.close().catch(() => {});
    store.close();
  });

  // 1. MO-01: Mac 切到前台成员乙，甲的 706 依然只看到成员甲 + 识别 NW-ZX706 机型
  family.select(memberB.id);
  const capRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities?model=Sony/NW-ZX706&version=0.8.8&build=880', {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(capRes.status, 200);
  const cap = capRes.json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(cap.deviceType, 'mousa_one');
  assert.equal(cap.datasetId, datasetId);
  assert.equal(cap.member.bound, true);
  assert.equal(cap.member.memberId, owner);
  assert.equal(cap.member.personalDomain, 'mousa:owner');
  assert.deepEqual(cap.loudnessReference, MOBILE_ONE_LOUDNESS_REFERENCE);

  // 同时验证旧 iOS GET /mobile/v1/mousa/member 响应结构零变化（无多余字段破坏）
  const legacyMemberRes = await httpsRequest(running.baseUrl, '/mobile/v1/mousa/member?model=iPhone18,4&version=7.10.2&build=221', {
    headers: { Authorization: 'Bearer token-phone-a' },
  });
  assert.equal(legacyMemberRes.status, 200);
  const legacyMember = legacyMemberRes.json();
  assert.equal(legacyMember.bound, true);
  assert.equal(legacyMember.primary, true);
  assert.match(legacyMember.scope, /^[0-9a-f]{64}$/u);

  // 2. MO-02: 查询《初光》双版，返回独立身份与精确原件长度/SHA-256
  const edRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/tracks/editions', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a' },
    body: { titleQuery: '初光', includeUnavailable: true },
  });
  assert.equal(edRes.status, 200);
  const edBody = edRes.json();
  assert.equal(edBody.items.length, 2);
  const edA = edBody.items.find((i: any) => i.localTrackUuid === uuidA);
  const edD = edBody.items.find((i: any) => i.localTrackUuid === uuidD);
  assert.equal(edA.original.byteSize, 2_491_272);
  assert.equal(edA.original.sha256, flacA.sha256);
  assert.equal(edA.audio.totalFrames, 4_233_600);
  assert.equal(edA.heartRevision, 'hr:absent');
  assert.equal(edD.original.byteSize, 2_035_230);
  assert.equal(edD.original.sha256, flacD.sha256);
  assert.equal(edD.audio.totalFrames, 2_880_000);

  // 2.5 MO706-C2 绑定前提头拦截（错 datasetId / 错 memberScope / 错 deviceEpoch）
  const wrongDatasetRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=50', {
    headers: { Authorization: 'Bearer token-one-a', 'X-Mousa-Expected-Dataset-Id': randomUUID() },
  });
  assert.equal(wrongDatasetRes.status, 409);
  assert.equal(wrongDatasetRes.json().code, 'SOURCE_CHANGED');

  const wrongMemberScopeRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-one-a',
      'Idempotency-Key': randomUUID(),
      'X-Mousa-Expected-Member-Scope': '0'.repeat(64),
    },
    body: { recordingId: recChuguang, liked: true },
  });
  assert.equal(wrongMemberScopeRes.status, 409);
  assert.equal(wrongMemberScopeRes.json().code, 'MEMBER_BINDING_CHANGED');

  const wrongEpochRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-one-a',
      'Idempotency-Key': randomUUID(),
      'X-Mousa-Expected-Device-Epoch': '99',
    },
    body: { recordingId: recChuguang, liked: true },
  });
  assert.equal(wrongEpochRes.status, 403);
  assert.equal(wrongEpochRes.json().code, 'DEVICE_REVOKED');

  // 3. MO-04: 只给 A 点红心（携带 expectedHeartRevision="hr:absent" 与绑定前提头）-> 收件箱只有 A，绝不误下 D
  const opHeartA = randomUUID();
  const heartRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer token-one-a',
      'Idempotency-Key': opHeartA,
      'X-Mousa-Expected-Dataset-Id': datasetId,
      'X-Mousa-Expected-Member-Scope': cap.member.memberScope,
      'X-Mousa-Expected-Device-Epoch': String(cap.deviceEpoch),
    },
    body: {
      recordingId: recChuguang,
      trackId: edA.trackId,
      versionId: edA.versionId,
      contentRevision: edA.contentRevision,
      liked: true,
      expectedHeartRevision: 'hr:absent',
      clientTimestampMs: 2_000_000,
    },
  });
  assert.equal(heartRes.status, 200);
  const heartABody = heartRes.json();
  assert.equal(heartABody.resolutionState, 'resolved_original');
  assert.equal(heartABody.preferredEdition.trackId, edA.trackId);
  assert.match(heartABody.heartRevision, /^hr:[0-9a-f]{32}$/u);

  // 模拟时钟偏差场景：706 离线拿旧基线 "hr:absent" 且时钟快 1 小时发来晚到红心写回 -> 必须 409 HEART_REVISION_CONFLICT，绝不凭时钟覆写！
  const clockSkewConflict = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: {
      recordingId: recChuguang,
      liked: false,
      expectedHeartRevision: 'hr:absent',
      clientTimestampMs: 9_999_999_999_999,
    },
  });
  assert.equal(clockSkewConflict.status, 409);
  assert.equal(clockSkewConflict.json().code, 'HEART_REVISION_CONFLICT');
  assert.equal(clockSkewConflict.json().detail.currentHeartRevision, heartABody.heartRevision);
  assert.equal(clockSkewConflict.json().detail.currentLiked, true);

  // 同一 Idempotency-Key 重放 -> replayed: true；不同载荷 -> 409 IDEMPOTENCY_CONFLICT
  const replayRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': opHeartA },
    body: {
      recordingId: recChuguang,
      trackId: edA.trackId,
      versionId: edA.versionId,
      contentRevision: edA.contentRevision,
      liked: true,
      expectedHeartRevision: 'hr:absent',
      clientTimestampMs: 2_000_000,
    },
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.json().replayed, true);

  const conflictRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': opHeartA },
    body: { recordingId: recChuguang, liked: false },
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.json().code, 'IDEMPOTENCY_CONFLICT');

  // 更旧时间戳的取消请求不能覆盖更新的红心状态
  const staleUnheartRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: { recordingId: recChuguang, liked: false, clientTimestampMs: 1_000_000 },
  });
  assert.equal(staleUnheartRes.status, 200);
  assert.equal(staleUnheartRes.json().supersededByNewer, true);
  assert.equal(staleUnheartRes.json().applied, false);

  // 查成员甲收件箱：仅含 A，不含 D；成员乙收件箱必须完全为空（跨成员隔离）
  const inboxARes = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=50', {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(inboxARes.status, 200);
  const inboxA = inboxARes.json();
  assert.equal(inboxA.totalItems, 1);
  assert.equal(inboxA.items[0].trackId, edA.trackId);
  assert.equal(inboxA.items[0].resolutionState, 'resolved_original');

  const inboxBRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=50', {
    headers: { Authorization: 'Bearer token-one-b' },
  });
  assert.equal(inboxBRes.status, 200);
  assert.equal(inboxBRes.json().emptyConfirmed, true);
  assert.equal(inboxBRes.json().totalItems, 0);

  // 成员乙尝试向成员甲的 706 发送曲目 -> 403 MEMBER_MISMATCH
  const crossSendRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox/send', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-b', 'Idempotency-Key': randomUUID() },
    body: {
      targetDeviceId: deviceOneA,
      items: [{ trackId: edD.trackId, versionId: edD.versionId, contentRevision: edD.contentRevision }],
    },
  });
  assert.equal(crossSendRes.status, 403);
  assert.equal(crossSendRes.json().code, 'MEMBER_MISMATCH');

  // 4. MO-03: A 断点续传 131,072 + 2,360,200 = 2,491,272 字节，逐字节匹配 SHA-256
  const encodedTrackA = encodeURIComponent(edA.trackId);
  const part1 = await httpsRequest(running.baseUrl, `/mobile/v1/one/originals/${encodedTrackA}/file`, {
    headers: {
      Authorization: 'Bearer token-one-a',
      Range: 'bytes=0-131071',
      'X-Mousa-Expected-Content-Revision': edA.contentRevision,
      'X-Mousa-Expected-Sha256': flacA.sha256,
    },
  });
  assert.equal(part1.status, 206);
  assert.equal(part1.raw.byteLength, 131_072);
  assert.equal(part1.headers['content-range'], 'bytes 0-131071/2491272');
  assert.equal(part1.headers['x-mousa-processing-mode'], 'direct_original');
  assert.equal(part1.headers['x-mousa-total-frames'], '4233600');

  const part2 = await httpsRequest(running.baseUrl, `/mobile/v1/one/originals/${encodedTrackA}/file`, {
    headers: {
      Authorization: 'Bearer token-one-a',
      Range: 'bytes=131072-',
      'X-Mousa-Expected-Content-Revision': edA.contentRevision,
      'X-Mousa-Expected-Sha256': flacA.sha256,
    },
  });
  assert.equal(part2.status, 206);
  assert.equal(part2.raw.byteLength, 2_360_200);
  assert.equal(part2.headers['content-range'], 'bytes 131072-2491271/2491272');
  const combined = Buffer.concat([part1.raw, part2.raw]);
  assert.equal(combined.byteLength, 2_491_272);
  assert.equal(createHash('sha256').update(combined).digest('hex'), flacA.sha256);

  // 越界 Range -> 416 RANGE_NOT_SATISFIABLE
  const badRange = await httpsRequest(running.baseUrl, `/mobile/v1/one/originals/${encodedTrackA}/file`, {
    headers: { Authorization: 'Bearer token-one-a', Range: 'bytes=2491272-' },
  });
  assert.equal(badRange.status, 416);
  assert.equal(badRange.json().code, 'RANGE_NOT_SATISFIABLE');
  assert.equal(badRange.headers['content-range'], 'bytes */2491272');

  // 不可离线原件拦截：CUE、DSD、在线曲目
  for (const [id, expectedReason] of [
    [trackCue.trackId, 'cue_segment_not_yet_supported'],
    [trackDsd.trackId, 'dsd_raw_not_yet_supported'],
    [trackOnline.trackId, 'online_only'],
  ] as const) {
    const res = await httpsRequest(running.baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(id)}/meta`, {
      headers: { Authorization: 'Bearer token-one-a' },
    });
    assert.equal(res.status, 409);
    assert.equal(res.json().code, 'ORIGINAL_NOT_ELIGIBLE');
    assert.equal(res.json().detail.reason, expectedReason);
  }

  // 5. MO-04: 回执严审（错摘要 / 错帧数拒收；进度回执不改 inboxRevision；正确摘要+帧数+可播通过）
  const revBeforeReceipt = inboxA.inboxRevision;
  const badReceipt = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox/receipts', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: {
      itemId: inboxA.items[0].itemId,
      trackId: edA.trackId,
      versionId: edA.versionId,
      contentRevision: edA.contentRevision,
      state: 'verified_playable',
      receivedBytes: 2_491_272,
      verifiedSha256: flacD.sha256, // 拿 D 的摘要冒充 A！
      devicePlayable: true,
    },
  });
  assert.equal(badReceipt.status, 400);
  assert.equal(badReceipt.json().code, 'RECEIPT_VERIFICATION_FAILED');

  const badFramesReceipt = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox/receipts', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: {
      itemId: inboxA.items[0].itemId,
      trackId: edA.trackId,
      versionId: edA.versionId,
      contentRevision: edA.contentRevision,
      state: 'verified_playable',
      receivedBytes: 2_491_272,
      verifiedSha256: flacA.sha256,
      verifiedTotalFrames: 4_233_599, // 少 1 帧必须被服务端拦截！
      devicePlayable: true,
    },
  });
  assert.equal(badFramesReceipt.status, 400);
  assert.equal(badFramesReceipt.json().code, 'RECEIPT_VERIFICATION_FAILED');
  assert.equal(badFramesReceipt.json().detail.reason, 'total_frames_mismatch');

  const okReceipt = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox/receipts', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: {
      itemId: inboxA.items[0].itemId,
      trackId: edA.trackId,
      versionId: edA.versionId,
      contentRevision: edA.contentRevision,
      state: 'verified_playable',
      receivedBytes: 2_491_272,
      verifiedSha256: flacA.sha256,
      verifiedTotalFrames: 4_233_600,
      verifiedSampleRateHz: 44100,
      verifiedBitsPerSample: 16,
      verifiedChannels: 2,
      devicePlayable: true,
    },
  });
  assert.equal(okReceipt.status, 200);
  assert.equal(okReceipt.json().receipt.state, 'verified_playable');
  assert.equal(okReceipt.json().inboxRevision, revBeforeReceipt, '进度/可播回执绝不改变 inboxRevision');

  // 6. 同成员 iPhone 手动发送 D 给 706 + 快照游标分页稳定性 & 失效检测 + 暂不支持规格回执 + 批量响度补测 + 服务重启持久化验证
  const sendD = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox/send', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-phone-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetDeviceId: deviceOneA,
      reasonKind: 'manual_send',
      reasonRefId: 'send-d-1',
      items: [{ trackId: edD.trackId, versionId: edD.versionId, contentRevision: edD.contentRevision }],
    },
  });
  assert.equal(sendD.status, 200);
  assert.equal(sendD.json().accepted.length, 1);

  // 分页 limit=1：仅对当前页做响度/摘要物化（每页最多 1 次）；翻页间隙上报回执不改 inboxRevision；游标严格绑定成员与设备代次！
  const lookupsBeforePage1 = loudnessLookups;
  const page1Res = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=1', {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(page1Res.status, 200);
  const page1 = page1Res.json();
  assert.equal(page1.totalItems, 2);
  assert.equal(page1.items.length, 1);
  assert.equal(loudnessLookups - lookupsBeforePage1, 1, '第 1 页 limit=1 只能查询 1 次响度');
  assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.startsWith('v1:'));

  // 跨成员移植游标 -> 409 MEMBER_BINDING_CHANGED；同成员跨设备移植游标 -> 403 DEVICE_REVOKED
  const crossMemberCursor = await httpsRequest(running.baseUrl, `/mobile/v1/one/inbox?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-one-b' },
  });
  assert.equal(crossMemberCursor.status, 409);
  assert.equal(crossMemberCursor.json().code, 'MEMBER_BINDING_CHANGED');

  const crossDeviceCursor = await httpsRequest(running.baseUrl, `/mobile/v1/one/inbox?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-phone-a' },
  });
  assert.equal(crossDeviceCursor.status, 403);
  assert.equal(crossDeviceCursor.json().code, 'DEVICE_REVOKED');

  const unsupportedSpecReceipt = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox/receipts', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: {
      itemId: sendD.json().accepted[0].itemId,
      trackId: edD.trackId,
      versionId: edD.versionId,
      contentRevision: edD.contentRevision,
      state: 'transferred_unverified',
      receivedBytes: 2_035_230,
      verifiedSha256: flacD.sha256,
      devicePlayable: false,
      errorCode: 'UNSUPPORTED_DEVICE_SPEC',
    },
  });
  assert.equal(unsupportedSpecReceipt.status, 200);
  assert.equal(unsupportedSpecReceipt.json().inboxRevision, page1.inboxRevision);
  assert.equal(unsupportedSpecReceipt.json().receipt.errorCode, 'UNSUPPORTED_DEVICE_SPEC');

  const lookupsBeforePage2 = loudnessLookups;
  const page2Res = await httpsRequest(running.baseUrl, `/mobile/v1/one/inbox?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(page2Res.status, 200);
  assert.equal(page2Res.json().items.length, 1);
  assert.equal(loudnessLookups - lookupsBeforePage2, 1, '第 2 页 limit=1 只能查询 1 次响度');
  assert.equal(page2Res.json().nextCursor, null);
  assert.notEqual(page2Res.json().items[0].itemId, page1.items[0].itemId);

  // 目录成员发生变化（新增另一个手动保留）后，再用旧游标翻页 -> 409 INBOX_CURSOR_EXPIRED
  const extraSend = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox/send', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-phone-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetDeviceId: deviceOneA,
      reasonKind: 'manual_send',
      reasonRefId: 'send-d-extra',
      items: [{ trackId: edD.trackId, versionId: edD.versionId, contentRevision: edD.contentRevision }],
    },
  });
  assert.equal(extraSend.status, 200);
  const expiredCursorRes = await httpsRequest(running.baseUrl, `/mobile/v1/one/inbox?limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`, {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(expiredCursorRes.status, 409);
  assert.equal(expiredCursorRes.json().code, 'INBOX_CURSOR_EXPIRED');

  // 模拟 Mac 重启：关闭服务和 SQLite 后重新打开，A（含 verified_playable 回执）和 D 都保留！
  await running.server.close();
  store.close();
  store = new OneSyncStore(syncDbPath);
  running = await startServer();

  const afterRestartInbox = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=50', {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(afterRestartInbox.status, 200);
  assert.equal(afterRestartInbox.json().totalItems, 2);
  const itemAAfter = afterRestartInbox.json().items.find((i: any) => i.trackId === edA.trackId);
  assert.equal(itemAAfter.receipt.state, 'verified_playable');

  // 批量响度：补测仅推进 measurementRevision，不改 contentRevision
  const loud1 = (await httpsRequest(running.baseUrl, '/mobile/v1/one/loudness/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a' },
    body: { items: [{ trackId: edA.trackId, expectedContentRevision: edA.contentRevision }, { trackId: edD.trackId }] },
  })).json();
  assert.equal(loud1.results[0].reading.status, 'measured');
  assert.equal(loud1.results[1].reading.status, 'unmeasured');
  const rev1 = loud1.results[0].reading.measurementRevision;
  trackALoudness = { ...trackALoudness, integratedLufs: -11.5, analyzedAt: 1_797_729_999_000 };
  const loud2 = (await httpsRequest(running.baseUrl, '/mobile/v1/one/loudness/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a' },
    body: { items: [{ trackId: edA.trackId, expectedContentRevision: edA.contentRevision }] },
  })).json();
  assert.notEqual(loud2.results[0].reading.measurementRevision, rev1);
  assert.equal(loud2.results[0].contentRevision, edA.contentRevision);

  // 7. 源文件换版后再续传 -> 409 CONTENT_REVISION_MISMATCH
  trackARev = 'lc:rev-a-2';
  trackAFileRev = '2';
  const staleResume = await httpsRequest(running.baseUrl, `/mobile/v1/one/originals/${encodedTrackA}/file`, {
    headers: {
      Authorization: 'Bearer token-one-a',
      Range: 'bytes=131072-',
      'X-Mousa-Expected-Content-Revision': edA.contentRevision,
    },
  });
  assert.equal(staleResume.status, 409);
  assert.equal(staleResume.json().code, 'CONTENT_REVISION_MISMATCH');

  // 8. 多版歧义红心 -> 返回 edition_selection_required 及候选列表，不猜版
  const ambigRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { Authorization: 'Bearer token-one-a', 'Idempotency-Key': randomUUID() },
    body: { recordingId: recAmbiguous, liked: true },
  });
  assert.equal(ambigRes.status, 200);
  assert.equal(ambigRes.json().resolutionState, 'edition_selection_required');

  // 9. 独立关闭 One 扩展 -> /mobile/v1/one/* 返 503 ONE_FEATURE_DISABLED，旧 iOS 端点仍 200 OK
  oneEnabled = false;
  const disabledRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(disabledRes.status, 503);
  assert.equal(disabledRes.json().code, 'ONE_FEATURE_DISABLED');
  const legacyStillOk = await httpsRequest(running.baseUrl, '/mobile/v1/mousa/member', {
    headers: { Authorization: 'Bearer token-phone-a' },
  });
  assert.equal(legacyStillOk.status, 200);
  oneEnabled = true;

  // 10. 撤销 706 授权 -> 旧 Token 立刻 403 DEVICE_REVOKED 且旧代次收件箱清零隔离
  revokedDevices.add(deviceOneA);
  running.oneBackend.onDeviceRevoked(datasetId, deviceOneA, 1);
  const revokedRes = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox', {
    headers: { Authorization: 'Bearer token-one-a' },
  });
  assert.equal(revokedRes.status, 403);
  assert.equal(revokedRes.json().code, 'DEVICE_REVOKED');
  assert.equal(store.listStoredInboxItems({ datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 }).length, 0);
});

test('RecommendationsStore.setHeartSourceState 持久化幂等重放、冲突拦截与旧时间戳防覆盖', (t) => {
  const workDir = createTempDir('mb-heart-idem-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  const recStore = new RecommendationsStore(path.join(workDir, 'recommendations.v1.sqlite'));
  t.after(() => recStore.close());

  const created = recStore.upsertRecordingWithSource({
    title: '初光',
    artists: ['Mousa One'],
    album: '原厂验证',
    year: 2026,
    durationMs: 96_000,
    explicitLanguage: 'zh',
    source: {
      sourceKind: 'local',
      sourceEntityId: 'track-a',
      playable: true,
      audioFormat: 'FLAC 96kHz/24bit',
    },
    nowMs: 1_000,
  });
  const recId = created.recordingId;

  const op1 = randomUUID();
  const r1 = recStore.setHeartSourceState({
    accountDomain: 'mousa:owner',
    recordingId: recId,
    sourceKind: 'local',
    sourceEntityId: 'track-a',
    entityLevel: 'track',
    liked: true,
    idempotencyKey: op1,
    clientTimestampMs: 2_000,
    nowMs: 2_000,
  });
  assert.equal(r1.aggregatedLiked, true);
  assert.equal(r1.applied, true);

  // 更新的操作把红心取消
  const op2 = randomUUID();
  const r2 = recStore.setHeartSourceState({
    accountDomain: 'mousa:owner',
    recordingId: recId,
    sourceKind: 'local',
    sourceEntityId: 'track-a',
    entityLevel: 'track',
    liked: false,
    idempotencyKey: op2,
    clientTimestampMs: 3_000,
    nowMs: 3_000,
  });
  assert.equal(r2.aggregatedLiked, false);
  assert.equal(r2.applied, true);

  // 延迟重放 op1（liked=true）绝不能覆盖更新的 liked=false！
  const replay1 = recStore.setHeartSourceState({
    accountDomain: 'mousa:owner',
    recordingId: recId,
    sourceKind: 'local',
    sourceEntityId: 'track-a',
    entityLevel: 'track',
    liked: true,
    idempotencyKey: op1,
    clientTimestampMs: 2_000,
    nowMs: 4_000,
  });
  assert.equal(replay1.replayed, true);
  assert.equal(replay1.aggregatedLiked, false);

  // 相同 op1 但载荷改成 liked=false -> 抛出冲突
  assert.throws(() => {
    recStore.setHeartSourceState({
      accountDomain: 'mousa:owner',
      recordingId: recId,
      sourceKind: 'local',
      sourceEntityId: 'track-a',
      entityLevel: 'track',
      liked: false,
      idempotencyKey: op1,
      nowMs: 4_100,
    });
  }, /IDEMPOTENCY_CONFLICT/u);

  // 新操作键但更旧的 clientTimestampMs -> 不覆盖更新状态
  const stale = recStore.setHeartSourceState({
    accountDomain: 'mousa:owner',
    recordingId: recId,
    sourceKind: 'local',
    sourceEntityId: 'track-a',
    entityLevel: 'track',
    liked: true,
    idempotencyKey: randomUUID(),
    clientTimestampMs: 2_500,
    nowMs: 5_000,
  });
  assert.equal(stale.supersededByNewer, true);
  assert.equal(stale.applied, false);
  assert.equal(stale.aggregatedLiked, false);
});

test('MO-01 首次配对未绑定能力返回 200 member.bound=false、业务接口 403 FORBIDDEN_UNBOUND，以及发送前撤权/换绑/解绑竞态', async (t) => {
  const dir = createTempDir('mousa-one-c5-unbound-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const serverId = randomUUID();
  const datasetId = randomUUID();
  const familyDir = path.join(dir, 'family');
  mkdirSync(familyDir, { recursive: true });
  const family = new FamilyDirectory(familyDir);
  const memberB = family.add('成员乙');
  const store = new OneSyncStore(path.join(dir, 'mousa-one-sync.v1.sqlite'));
  t.after(() => store.close());

  const devUnbound = `dev-one-unbound-${randomUUID().slice(0, 8)}`;
  const devBound = `dev-one-bound-${randomUUID().slice(0, 8)}`;
  const liveDevices = new Map<string, { deviceId: string; deviceEpoch: number; deviceName: string; revoked: boolean }>([
    [devUnbound, { deviceId: devUnbound, deviceEpoch: 1, deviceName: 'Sony NW-ZX706 New', revoked: false }],
    [devBound, { deviceId: devBound, deviceEpoch: 1, deviceName: 'Sony NW-ZX706 Bound', revoked: false }],
  ]);
  const syncInventory = () => {
    family.inventory([...liveDevices.values()]);
  };
  family.inventory([]);
  syncInventory();
  family.bind(devBound, 1, owner);

  const principals = new Map<string, MobilePrincipal>([
    [
      'tok-unbound',
      {
        serverId,
        datasetId,
        accountDomain: `local:${datasetId}`,
        deviceId: devUnbound,
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: 'hash-unbound',
        accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ],
    [
      'tok-bound',
      {
        serverId,
        datasetId,
        accountDomain: `local:${datasetId}`,
        deviceId: devBound,
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: 'hash-bound',
        accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ],
  ]);

  let nextAssertHook: ((p: MobilePrincipal) => void) | null = null;
  let prepareMemberHook: (() => Promise<void> | void) | null = null;

  const auth: MobileAuthService = {
    async serverInfo() {
      return { serverId, displayName: 'C5 Test Mac', contractVersion: '0.1.0', environment: 'development' };
    },
    async issuePairing() { throw new Error('unused'); },
    async claim() { throw new Error('unused'); },
    async refresh() { throw new Error('unused'); },
    async authenticate(token: string) {
      const p = principals.get(token);
      const dev = p ? liveDevices.get(p.deviceId) : undefined;
      if (!p || !dev || dev.revoked || dev.deviceEpoch !== p.deviceEpoch) {
        throw new MobileServiceError(401, 'UNAUTHORIZED');
      }
      return p;
    },
    async assertCurrent(p: MobilePrincipal) {
      nextAssertHook?.(p);
      const dev = liveDevices.get(p.deviceId);
      if (!dev || dev.revoked || dev.deviceEpoch !== p.deviceEpoch) {
        throw new MobileServiceError(403, 'DEVICE_REVOKED');
      }
    },
    async assertDeviceCurrent(deviceId: string, deviceEpoch: number) {
      const dev = liveDevices.get(deviceId);
      if (!dev || dev.revoked || dev.deviceEpoch !== deviceEpoch) {
        throw new MobileServiceError(403, 'DEVICE_REVOKED');
      }
    },
    async logout() {},
    async revokeDevice(id: string) {
      const d = liveDevices.get(id);
      if (d) {
        d.revoked = true;
        d.deviceEpoch += 1;
        syncInventory();
      }
    },
    async devices() { return []; },
    async close() {},
  };

  const port: MobileOnePort = {
    async prepareMember() {
      await prepareMemberHook?.();
    },
    async getLibraryRevision() { return 'rev-c5'; },
    async findTracksByIds() { return []; },
    async findTracksByTitle() { return []; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    assertCurrent: () => {},
  });

  const tls = generateSelfSignedCert(dir);
  const stubLegacyBackend = {
    async dispatch() {
      const body = Buffer.from(JSON.stringify({ contractVersion: '0.1.0', serverId, displayName: 'C5 Test Mac', environment: 'development' }));
      return { status: 200, headers: [['Content-Type', 'application/json'], ['Content-Length', String(body.byteLength)]] as [string, string][], body };
    },
  };
  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: stubLegacyBackend,
    mousaOne: oneBackend,
  });
  const running = await server.start();
  t.after(async () => { await server.close(); });

  // 1. 首次配对后尚未指定成员：capabilities 返回 200 且 member.bound=false（绝不是 503）
  const unboundCap = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities?model=Sony/NW-ZX706&version=0.9.5&build=950', {
    headers: { Authorization: 'Bearer tok-unbound' },
  });
  assert.equal(unboundCap.status, 200);
  const capBody = unboundCap.json();
  assert.equal(capBody.serverId, serverId);
  assert.equal(capBody.datasetId, datasetId);
  assert.equal(capBody.deviceId, devUnbound);
  assert.equal(capBody.deviceEpoch, 1);
  assert.equal(capBody.deviceType, 'mousa_one');
  assert.equal(capBody.member.bound, false);
  assert.equal(capBody.member.memberId, null);
  assert.equal(capBody.member.memberScope, null);
  assert.equal(capBody.member.personalDomain, null);
  assert.equal(capBody.member.handoff, null);
  assert.equal(capBody.memberOneDevices, undefined);

  // 2. 尚未指定成员时其他业务接口必须继续返回 403 FORBIDDEN_UNBOUND（含顶层业务码，绝不伪报撤权或 503）
  for (const [method, reqPath, body] of [
    ['GET', '/mobile/v1/one/inbox?limit=10', undefined],
    ['POST', '/mobile/v1/one/tracks/editions', { titleQuery: '初光' }],
    ['POST', '/mobile/v1/one/hearts/set', { recordingId: 'rec:1', liked: true }],
  ] as const) {
    const res = await httpsRequest(running.baseUrl, reqPath, {
      method,
      headers: {
        Authorization: 'Bearer tok-unbound',
        ...(method === 'POST' ? { 'Idempotency-Key': randomUUID() } : {}),
      },
      ...(body ? { body } : {}),
    });
    assert.equal(res.status, 403, `${method} ${reqPath} 应返回 403`);
    assert.equal(res.json().code, 'FORBIDDEN_UNBOUND', `${method} ${reqPath} 应返回 FORBIDDEN_UNBOUND`);
  }

  // 3. 发送前复核竞态 A：未绑定设备在能力响应发出前被绑定 -> 409 MEMBER_BINDING_CHANGED（而非 503）
  nextAssertHook = () => {
    nextAssertHook = null;
    family.bind(devUnbound, 1, owner);
  };
  const raceBindCap = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-unbound' },
  });
  assert.equal(raceBindCap.status, 409);
  assert.equal(raceBindCap.json().code, 'MEMBER_BINDING_CHANGED');

  // 绑定后重读能力 -> 200 且 member.bound=true
  const nowBoundCap = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-unbound' },
  });
  assert.equal(nowBoundCap.status, 200);
  assert.equal(nowBoundCap.json().member.bound, true);
  assert.equal(nowBoundCap.json().member.personalDomain, 'mousa:owner');

  // 4. 发送前复核竞态 B：已绑定设备在响应发出前被转交给成员乙（解绑/换绑）-> capabilities 与 inbox 均返 409 MEMBER_BINDING_CHANGED（非 503）
  prepareMemberHook = () => {
    prepareMemberHook = null;
    family.transfer(devBound, 1, 0, owner, memberB.id);
  };
  const raceTransferInbox = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: 'Bearer tok-bound' },
  });
  assert.equal(raceTransferInbox.status, 409);
  assert.equal(raceTransferInbox.json().code, 'MEMBER_BINDING_CHANGED');

  // 待确认 handoff 阶段：capabilities 返 200 且带 handoff UUID，业务路由返 403 FORBIDDEN_UNBOUND
  const handoffCap = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-bound' },
  });
  assert.equal(handoffCap.status, 200);
  assert.equal(handoffCap.json().member.bound, true);
  assert.ok(typeof handoffCap.json().member.handoff === 'string' && handoffCap.json().member.handoff.length > 0);
  const handoffInbox = await httpsRequest(running.baseUrl, '/mobile/v1/one/inbox?limit=10', {
    headers: { Authorization: 'Bearer tok-bound' },
  });
  assert.equal(handoffInbox.status, 403);
  assert.equal(handoffInbox.json().code, 'FORBIDDEN_UNBOUND');

  // 5. 发送前复核竞态 C：设备在 capabilities 响应发出前被撤权 -> 必须返回 403 DEVICE_REVOKED（含顶层业务码，绝非 503）
  nextAssertHook = () => {
    nextAssertHook = null;
    const d = liveDevices.get(devUnbound)!;
    d.revoked = true;
    d.deviceEpoch += 1;
    syncInventory();
  };
  const raceRevokeCap = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-unbound' },
  });
  assert.equal(raceRevokeCap.status, 403);
  assert.equal(raceRevokeCap.json().code, 'DEVICE_REVOKED');

  // 撤权后后续请求直接被鉴权拦截 401 UNAUTHORIZED
  const afterRevokeCap = await httpsRequest(running.baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-unbound' },
  });
  assert.equal(afterRevokeCap.status, 401);
  assert.equal(afterRevokeCap.json().code, 'UNAUTHORIZED');
});
