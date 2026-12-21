import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import {
  MOBILE_ONE_CONTRACT_VERSION,
  type AudioEngineSnapshot,
  type MobileOneQueueEntryInput,
  type PlaybackSnapshot,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { OneQueuePlaybackBridge } from '../src/main/mobile-one-queue-bridge.js';
import { createDesktopZeroVolumeRelayPort } from '../src/main/mobile-one-relay-tapes.js';
import { createMousaOneDesktopService, installMousaOneDesktopHandlers } from '../src/main/mousa-one-desktop-ipc.js';
import { createMousaOneClient } from '../src/preload/mousa-one-client.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { OneEnvelopeCacheService } from '../../../packages/bridge-core/src/mobile/one-envelope-service.js';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../packages/bridge-core/src/mobile/types.js';

function createTempDir(prefix: string): string {
  const storage = buildStoragePolicy();
  const tempRoot = storage.check(process.env.TMPDIR!, { mustExist: true });
  return mkdtempSync(path.join(tempRoot, prefix));
}

function generateSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'c15.key');
  const certPath = path.join(dir, 'c15.crt');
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
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            raw,
            json() {
              return JSON.parse(raw.toString('utf8'));
            },
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeCatalogTrack(
  datasetId: string,
  uuid: string,
  edition: 'A' | 'D',
  contentRevSuffix = '1',
): MobileOneCatalogTrackRecord {
  const isA = edition === 'A';
  return {
    datasetId,
    source: 'local',
    trackId: `mt:${datasetId}:${uuid}:${isA ? 'g-a' : 'g-d'}`,
    localTrackUuid: uuid,
    sourceItemId: `ls:${datasetId}:asset-${uuid}`,
    assetId: `asset-${uuid}`,
    recordingId: 'rec:chuguang',
    versionId: isA ? `lv:chuguang-a-${contentRevSuffix}` : `lv:chuguang-d-${contentRevSuffix}`,
    contentRevision: isA ? `lc:chuguang-a-${contentRevSuffix}` : `lc:chuguang-d-${contentRevSuffix}`,
    fileRevision: `fr-${edition}-${contentRevSuffix}`,
    title: '初光',
    artists: ['Mousa One'],
    album: isA ? '初光（24/96 母带版）' : '初光（CD 原盘版）',
    albumArtist: 'Mousa One',
    editionLabel: isA ? '96kHz · 24-bit · FLAC' : '44.1kHz · 16-bit · FLAC',
    durationMs: isA ? 96_000 : 30_000,
    audio: {
      container: 'FLAC',
      codec: 'FLAC',
      sampleRateHz: isA ? 96_000 : 44_100,
      bitsPerSample: isA ? 24 : 16,
      channels: 2,
      bitrateKbps: null,
      totalFrames: isA ? 9_216_000 : 1_323_000,
      lossless: true,
    },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: null,
    relativePath: `MousaOne/${edition}.flac`,
    available: true,
  };
}

function makeEngineSnapshot(
  selectedZoneId: string,
  selectedDeviceName: string,
  upnpDevices: AudioEngineSnapshot['upnpDevices'],
): AudioEngineSnapshot {
  return {
    engineAvailable: true,
    engineVersion: 'dev',
    activePresetId: null,
    config: {} as any,
    presets: [],
    devicePresetBindings: {},
    coreAudioDevices: [],
    upnpDevices,
    telemetry: {
      backend: 'upnp',
      zoneId: selectedZoneId,
      deviceName: selectedDeviceName,
      state: 'playing',
      inputFormat: null,
      outputFormat: null,
      inputSampleRateHz: null,
      outputSampleRateHz: null,
      bitPerfect: true,
      exclusiveActive: false,
      integerModeActive: false,
      dopActive: false,
      appliedLevelingDb: 0,
      appliedHeadroomDb: 0,
      peakDbLeft: -96,
      peakDbRight: -96,
      clippedSamples: 0,
      stages: [],
    },
    loudnessStatus: {
      totalTracks: 0,
      analyzedTracks: 0,
      pendingTracks: 0,
      albumCount: 0,
      scanning: false,
      currentTrackTitle: null,
    },
  };
}

// ===========================================================================
// Test 1: MO706-C15 ① — 严格接力控制保护、并发去重、所有权、暂停换曲保护、失败不污染断点、撤权释放
// ===========================================================================
test('MO706-C15 ① 严格接力控制：并发同键单次执行、换版/重排/重启/接管归属拒绝、暂停中换曲拒绝、失败不污染耳机断点、撤权释放与禁控音量', async (t) => {
  const dir = createTempDir('mousa-c15-t1-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const tls = generateSelfSignedCert(dir);

  const datasetId = '11111111-1111-4111-8111-111111111111';
  const serverId = 'srv-c15-1';
  const devZx = randomUUID();
  const devOther = randomUUID();

  const family = new FamilyDirectory(dataDir);
  family.inventory([
    { deviceId: devZx, deviceEpoch: 1, deviceName: 'Sony NW-ZX706', revoked: false },
    { deviceId: devOther, deviceEpoch: 1, deviceName: 'Second Controller', revoked: false },
  ]);
  family.contact(devZx, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(devOther, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const revokedDevices = new Set<string>();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const principals = new Map<string, MobilePrincipal>([
    ['tok-zx', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devZx, deviceEpoch: 1, generation: 1, accessTokenHash: 'h1', accessExpiresAt: expIso }],
    ['tok-other', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devOther, deviceEpoch: 1, generation: 1, accessTokenHash: 'h2', accessExpiresAt: expIso }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string) {
      const p = principals.get(token);
      if (!p || revokedDevices.has(p.deviceId)) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent(p: MobilePrincipal) {
      if (revokedDevices.has(p.deviceId)) throw new MobileServiceError(403, 'DEVICE_REVOKED');
    },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const uuidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const uuidB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let liveTrackA = makeCatalogTrack(datasetId, uuidA, 'A', '1');
  const liveTrackB = makeCatalogTrack(datasetId, uuidB, 'D', '1');

  const catalogByAnyId = (): Map<string, MobileOneCatalogTrackRecord> =>
    new Map([
      [liveTrackA.trackId, liveTrackA],
      [uuidA, liveTrackA],
      [liveTrackB.trackId, liveTrackB],
      [uuidB, liveTrackB],
    ]);

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:c15'; },
    async findTracksByIds(_ds, ids) {
      const map = catalogByAnyId();
      return ids.map((id) => map.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x));
    },
    async findTracksByTitle() { return [liveTrackA, liveTrackB]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'rec:chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  // Explicit N200 binding by stable UDN
  store.setRelayOutputBinding(datasetId, {
    targetId: 'upnp-udn:uuid:n200-living',
    zoneId: 'mousa-upnp:n200-living',
    udn: 'uuid:n200-living',
    displayName: 'Aurender N200',
  });

  const upnpList: AudioEngineSnapshot['upnpDevices'] = [
    {
      udn: 'uuid:n200-living',
      zoneId: 'mousa-upnp:n200-living',
      friendlyName: '客厅主机',
      manufacturer: 'Aurender',
      modelName: 'N200',
      host: '192.168.1.50',
      port: 49152,
      manual: false,
      online: true,
      supportsGapless: true,
      supportsDsd: true,
    },
  ];

  let snap: PlaybackSnapshot = {
    state: 'playing',
    source: 'local_file',
    selectedZoneId: 'mousa-upnp:n200-living',
    positionMs: 12_000,
    currentTrack: {
      id: uuidA,
      title: '初光',
      artists: ['Mousa One'],
      album: '初光',
      durationMs: 96_000,
      version: 'A',
    },
    queue: {
      items: [
        { trackId: uuidA, qualityPreference: 'lossless', track: { id: uuidA, title: '初光', artists: ['Mousa One'], album: '初光', durationMs: 96_000 } },
        { trackId: uuidA, qualityPreference: 'lossless', track: { id: uuidA, title: '初光', artists: ['Mousa One'], album: '初光', durationMs: 96_000 } },
      ],
      index: 0,
      hasNext: true,
      hasPrevious: false,
    },
    canNext: true,
    canPrevious: false,
    canPause: true,
    canResume: false,
    canStop: true,
  };

  let pauseCalls = 0;
  let pauseHook: () => Promise<void> | void = () => {};

  const buildRelayPort = () =>
    createDesktopZeroVolumeRelayPort({
      getPlaybackState: async () => structuredClone(snap),
      getAudioEngineSnapshot: async () => makeEngineSnapshot('mousa-upnp:n200-living', '客厅主机', upnpList),
      pause: async () => {
        pauseCalls += 1;
        await pauseHook();
        snap = { ...snap, state: 'paused' };
      },
      resume: async () => {
        snap = { ...snap, state: 'playing' };
      },
      next: async () => {},
      previous: async () => {},
      seek: async (ms) => {
        snap = { ...snap, positionMs: ms };
      },
      playLocalTrack: async () => ({ ok: true, message: 'ok' }),
      playNeteaseTrack: async () => {},
      resolveBoundN200Targets: (ds) => {
        const b = store.getRelayOutputBinding(ds);
        return b ? [b.targetId, ...(b.zoneId ? [b.zoneId] : []), ...(b.udn ? [b.udn, `upnp-udn:${b.udn}`] : [])] : [];
      },
      resolvePlaybackTrack: async ({ rawTrackId }) => {
        const tr = catalogByAnyId().get(rawTrackId);
        if (!tr) return null;
        return {
          trackId: tr.trackId,
          versionId: tr.versionId,
          contentRevision: tr.contentRevision,
          localTrackUuid: tr.localTrackUuid,
          sourceItemId: tr.sourceItemId,
          recordingId: tr.recordingId,
          title: tr.title,
          artists: tr.artists,
          album: tr.album,
          durationMs: tr.durationMs,
          source: tr.source,
        };
      },
      assertDeviceStillBound: (sc) =>
        !revokedDevices.has(sc.deviceId) &&
        family.hasLiveDevice(sc.deviceId, sc.deviceEpoch) &&
        family.lookup(sc.deviceId, sc.deviceEpoch) === sc.memberId,
    });

  let activeRelayPort = buildRelayPort();
  const proxyRelayPort = {
    getState: (...args: Parameters<typeof activeRelayPort.getState>) => activeRelayPort.getState(...args),
    executeControl: (...args: Parameters<typeof activeRelayPort.executeControl>) => activeRelayPort.executeControl(...args),
    getLyrics: (...args: Parameters<typeof activeRelayPort.getLyrics>) => activeRelayPort.getLyrics(...args),
    getEnvelope: (...args: Parameters<typeof activeRelayPort.getEnvelope>) => activeRelayPort.getEnvelope(...args),
    onDeviceRevoked: (ds: string, dev: string, ep: number) => activeRelayPort.onDeviceRevoked?.(ds, dev, ep),
  };

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    relayPort: proxyRelayPort,
    assertCurrent: () => {},
  });
  t.after(() => oneBackend.close());

  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: {
      async dispatch() {
        return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') };
      },
    },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());

  const authZx = { Authorization: 'Bearer tok-zx' };
  const authOther = { Authorization: 'Bearer tok-other' };

  // 1. Capabilities negotiation (backward-compatible one-v1.2.0 + additive C15 strict flags)
  const cap = (await httpsRequest(started.baseUrl, '/mobile/v1/one/capabilities', { headers: authZx })).json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(cap.features.strictRelayControl, true);
  assert.equal(cap.features.relayOutputBinding, true);
  assert.equal(cap.features.queueExpectedEntriesRevision, true);

  // 2. Normal progress advancement keeps controlRevision & trackGeneration identical
  const st0 = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  assert.equal(st0.outputKind, 'upnp_n200');
  assert.equal(st0.outputBindingStatus, 'bound_n200');
  assert.equal(st0.outputTargetId, 'upnp-udn:uuid:n200-living');
  assert.equal(st0.track.trackId, liveTrackA.trackId);
  assert.equal(st0.track.versionId, liveTrackA.versionId);
  assert.equal(st0.track.contentRevision, liveTrackA.contentRevision);
  assert.equal(st0.trackIdentityVerified, true);
  assert.equal(st0.pickupEligible, true);

  snap = { ...snap, positionMs: 14_500 };
  const stProg = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  assert.equal(stProg.controlRevision, st0.controlRevision);
  assert.equal(stProg.trackGeneration, st0.trackGeneration);

  // 3. Volume forbidden even with strictControl: true
  const volReject = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: { action: 'pause', strictControl: true, volumeDb: -6 },
  });
  assert.equal(volReject.status, 403);
  assert.equal(volReject.json().code, 'HOME_VOLUME_FORBIDDEN');

  // 4. Failed control MUST NOT pollute headphone bookmark!
  const staleBookmarkTry = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'takeover_remote',
      strictControl: true,
      expectedControlRevision: 'rc:999:stale',
      headphoneBookmark: {
        trackId: liveTrackB.trackId,
        versionId: liveTrackB.versionId,
        contentRevision: liveTrackB.contentRevision,
        title: '不应污染的断点',
        positionMs: 77_777,
      },
    },
  });
  assert.equal(staleBookmarkTry.status, 409);
  assert.equal(staleBookmarkTry.json().code, 'RELAY_REVISION_CONFLICT');
  const stAfterFail = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  assert.equal(stAfterFail.preservedHeadphoneResume, null, '失败控制绝不能污染耳机断点');

  // 5. Same trackId, version/contentRevision updated -> stale command rejected & 0 pause calls
  liveTrackA = makeCatalogTrack(datasetId, uuidA, 'A', '2');
  const verMismatch = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'return_to_headphones',
      strictControl: true,
      expectedControlRevision: st0.controlRevision,
      expectedVersionId: st0.track.versionId,
      expectedContentRevision: st0.track.contentRevision,
    },
  });
  assert.equal(verMismatch.status, 409);
  assert.equal(verMismatch.json().code, 'RELAY_REVISION_CONFLICT');
  assert.equal(pauseCalls, 0);

  // 6. Same track 2nd queue occurrence (queue.index 0 -> 1) -> stale command rejected & 0 pause calls
  const stV2 = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  snap = { ...snap, queue: { ...snap.queue, index: 1 } };
  const occMismatch = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'return_to_headphones',
      strictControl: true,
      expectedControlRevision: stV2.controlRevision,
      expectedTrackGeneration: stV2.trackGeneration,
    },
  });
  assert.equal(occMismatch.status, 409);
  assert.equal(occMismatch.json().code, 'RELAY_REVISION_CONFLICT');
  assert.equal(pauseCalls, 0);

  // 7. Adapter restart rotates relayInstanceId -> old command rejected & 0 pause calls
  const stBeforeRestart = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  activeRelayPort = buildRelayPort();
  const afterRestartReject = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'pause',
      strictControl: true,
      expectedControlRevision: stBeforeRestart.controlRevision,
      expectedRelayInstanceId: stBeforeRestart.relayInstanceId,
    },
  });
  assert.equal(afterRestartReject.status, 409);
  assert.equal(afterRestartReject.json().code, 'RELAY_REVISION_CONFLICT');
  assert.equal(pauseCalls, 0);

  // 8. Controller ownership: devOther takes over -> devZx with FRESH snapshot cannot pause/return/handoff(strict)!
  const stAfterRestart = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authOther })).json();
  assert.notEqual(stAfterRestart.relayInstanceId, stBeforeRestart.relayInstanceId);
  const takeOther = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOther, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'takeover_remote',
      strictControl: true,
      expectedControlRevision: stAfterRestart.controlRevision,
      expectedRelayInstanceId: stAfterRestart.relayInstanceId,
    },
  });
  assert.equal(takeOther.status, 200);
  assert.equal(takeOther.json().state.activeControllerDeviceId, devOther);

  const freshForZx = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  const zxBlocked = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'pause',
      strictControl: true,
      expectedControlRevision: freshForZx.controlRevision,
      expectedRelayInstanceId: freshForZx.relayInstanceId,
    },
  });
  assert.equal(zxBlocked.status, 409);
  assert.equal(zxBlocked.json().code, 'RELAY_CONTROL_OWNED_BY_OTHER');
  assert.equal(zxBlocked.json().detail.activeControllerDeviceId, devOther);
  assert.equal(pauseCalls, 0);

  // 9. Revoking devOther immediately clears its active controller lease so devZx is NOT blocked by a dead device!
  revokedDevices.add(devOther);
  oneBackend.onDeviceRevoked(datasetId, devOther, 1);
  const stAfterRevoke = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  assert.equal(stAfterRevoke.activeControllerDeviceId, null);

  // Revoked devOther attempting control gets 401 UNAUTHORIZED
  const revokedCall = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authOther, 'Idempotency-Key': randomUUID() },
    body: { action: 'pause' },
  });
  assert.equal(revokedCall.status, 401);

  // 10. Mid-pause track change race during return_to_headphones -> 409 RELAY_REVISION_CONFLICT (never old track + new pos!)
  const stMidRace = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  pauseHook = () => {
    snap = {
      ...snap,
      positionMs: 725,
      currentTrack: { id: uuidB, title: '初光', artists: ['Mousa One'], album: '初光', durationMs: 30_000, version: 'D' },
    };
  };
  const midRaceRes = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'return_to_headphones',
      strictControl: true,
      expectedControlRevision: stMidRace.controlRevision,
      expectedRelayInstanceId: stMidRace.relayInstanceId,
      expectedTrackId: stMidRace.track.trackId,
      expectedVersionId: stMidRace.track.versionId,
      expectedContentRevision: stMidRace.track.contentRevision,
      expectedTrackGeneration: stMidRace.trackGeneration,
    },
  });
  assert.equal(midRaceRes.status, 409);
  assert.equal(midRaceRes.json().code, 'RELAY_REVISION_CONFLICT');
  assert.equal(midRaceRes.json().detail.reason, 'track_changed_during_pause');

  // 11. Concurrent identical Idempotency-Key retries execute deps.pause() EXACTLY ONCE!
  snap = { ...snap, state: 'playing', positionMs: 5_000 };
  pauseCalls = 0;
  let releasePause!: () => void;
  const pauseGate = new Promise<void>((resolve) => {
    releasePause = resolve;
  });
  pauseHook = async () => {
    await pauseGate;
  };
  const stBeforeConcurrent = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  const sharedKey = `concurrent-pause-${randomUUID()}`;
  const pauseBody = {
    action: 'pause',
    strictControl: true,
    expectedControlRevision: stBeforeConcurrent.controlRevision,
    expectedRelayInstanceId: stBeforeConcurrent.relayInstanceId,
    expectedTrackGeneration: stBeforeConcurrent.trackGeneration,
  };
  const req1 = httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': sharedKey },
    body: pauseBody,
  });
  const req2 = httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': sharedKey },
    body: pauseBody,
  });
  // Conflicting payload on the same in-flight Idempotency-Key -> 409 IDEMPOTENCY_CONFLICT
  await new Promise((r) => setTimeout(r, 30));
  const reqConflict = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': sharedKey },
    body: { action: 'play', expectedControlRevision: stBeforeConcurrent.controlRevision },
  });
  assert.equal(reqConflict.status, 409);
  assert.equal(reqConflict.json().code, 'IDEMPOTENCY_CONFLICT');

  releasePause();
  const [res1, res2] = await Promise.all([req1, req2]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.equal(pauseCalls, 1, '同一操作键并发重试必须只执行一次真实 pause');
  const replayFlags = [res1.json().replayed, res2.json().replayed].sort();
  assert.deepEqual(replayFlags, [false, true]);
});

// ===========================================================================
// Test 2: MO706-C15 ②A — 显式 N200 绑定（绝不凭名猜）、三元身份与未核实拒接、歌词/包络按版本对齐、投送回读校验
// ===========================================================================
test('MO706-C15 ②A 显式 N200 绑定不猜名 + 个人库三元核验与未核实拒接 + 投送失败回读拒绝', async (t) => {
  const dir = createTempDir('mousa-c15-t2-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const tls = generateSelfSignedCert(dir);

  const datasetId = '22222222-2222-4222-8222-222222222222';
  const serverId = 'srv-c15-2';
  const devZx = randomUUID();

  const family = new FamilyDirectory(dataDir);
  family.inventory([{ deviceId: devZx, deviceEpoch: 1, deviceName: 'Sony NW-ZX706', revoked: false }]);
  family.contact(devZx, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate() {
      return { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devZx, deviceEpoch: 1, generation: 1, accessTokenHash: 'h', accessExpiresAt: expIso };
    },
    async assertCurrent() {},
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());
  const envelopeService = new OneEnvelopeCacheService({ store, isPlaybackBusy: () => false });
  t.after(() => envelopeService.close());

  const uuidA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const libDir = path.join(dir, 'lib-t2');
  mkdirSync(path.join(libDir, 'MousaOne'), { recursive: true });
  const flacPath = path.join(libDir, 'MousaOne', 'A.flac');
  writeFileSync(flacPath, Buffer.alloc(1024, 0x41));
  const flacStat = statSync(flacPath);
  const trackA: MobileOneCatalogTrackRecord = {
    ...makeCatalogTrack(datasetId, uuidA, 'A', '1'),
    sourceRootPath: libDir,
  };
  store.saveTrackEnvelope({
    datasetId,
    trackId: trackA.trackId,
    versionId: trackA.versionId,
    contentRevision: trackA.contentRevision,
    fileRevision: trackA.fileRevision!,
    fileSize: flacStat.size,
    fileMtimeMs: Math.trunc(flacStat.mtimeMs),
    stepMs: 100,
    durationMs: 96_000,
    revision: 'env:c15:a1',
    outputPoint: 'pre_dac_pcm',
    frames: [
      { timeMs: 0, leftDbfs: -14, rightDbfs: -15, leftPeakDbfs: -10, rightPeakDbfs: -11 },
      { timeMs: 100, leftDbfs: -12, rightDbfs: -13, leftPeakDbfs: -8, rightPeakDbfs: -9 },
    ],
    computedAtMs: Date.now(),
  });
  const catalog = new Map<string, MobileOneCatalogTrackRecord>([
    [trackA.trackId, trackA],
    [uuidA, trackA],
  ]);

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:t2'; },
    async findTracksByIds(_ds, ids) {
      return ids.map((id) => catalog.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x));
    },
    async findTracksByTitle() { return [trackA]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'rec:chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  const upnpDevices: AudioEngineSnapshot['upnpDevices'] = [
    {
      udn: 'uuid:fake-bedroom',
      zoneId: 'mousa-upnp:fake-bedroom',
      friendlyName: 'Aurender N200 卧室假冒名',
      manufacturer: 'Other',
      modelName: 'N200',
      host: '192.168.1.60',
      port: 49152,
      manual: false,
      online: true,
      supportsGapless: true,
      supportsDsd: false,
    },
    {
      udn: 'uuid:real-n200',
      zoneId: 'mousa-upnp:real-n200',
      friendlyName: '客厅无损主机',
      manufacturer: 'Aurender',
      modelName: 'N200',
      host: '192.168.1.50',
      port: 49152,
      manual: false,
      online: true,
      supportsGapless: true,
      supportsDsd: true,
    },
  ];

  let selectedZoneId = 'mousa-upnp:fake-bedroom';
  let selectedDeviceName = 'Aurender N200 卧室假冒名';
  let snap: PlaybackSnapshot = {
    state: 'playing',
    source: 'local_file',
    selectedZoneId,
    positionMs: 1_000,
    currentTrack: {
      id: 'unverified-external-id',
      title: '外部未知曲',
      artists: ['外部'],
      album: '外部',
      version: '显示标签非权威版本',
      durationMs: 120_000,
    },
    queue: { items: [], index: 0, hasNext: false, hasPrevious: false },
    canNext: false,
    canPrevious: false,
    canPause: true,
    canResume: false,
    canStop: true,
  };
  let pauseCount = 0;
  let handoffSimMode: 'ok' | 'fail_stay_old_track' | 'fail_seek' = 'fail_stay_old_track';

  const relayPort = createDesktopZeroVolumeRelayPort({
    getPlaybackState: async () => structuredClone(snap),
    getAudioEngineSnapshot: async () => makeEngineSnapshot(selectedZoneId, selectedDeviceName, upnpDevices),
    pause: async () => {
      pauseCount += 1;
      snap = { ...snap, state: 'paused' };
    },
    resume: async () => { snap = { ...snap, state: 'playing' }; },
    next: async () => {},
    previous: async () => {},
    seek: async (ms) => {
      if (handoffSimMode === 'fail_seek') throw new Error('UPnP Seek rejected');
      snap = { ...snap, positionMs: ms };
    },
    lyrics: async (id) => ({
      trackId: id,
      status: id === uuidA ? 'ready' : 'unavailable',
      timingSource: 'synced',
      lines: id === uuidA ? [{ startMs: 0, text: '初光实测歌词' }] : [],
    }) as any,
    playLocalTrack: async (localUuid) => {
      if (handoffSimMode === 'ok' || handoffSimMode === 'fail_seek') {
        snap = {
          ...snap,
          state: 'playing',
          currentTrack: { id: localUuid, title: trackA.title, artists: [...trackA.artists], album: trackA.album, durationMs: trackA.durationMs ?? undefined },
        };
      }
      // In `fail_stay_old_track`, playback returns ok:true on RPC but fails to switch track!
      return { ok: true, message: 'accepted' };
    },
    playNeteaseTrack: async () => {},
    resolveBoundN200Targets: (ds) => {
      const b = store.getRelayOutputBinding(ds);
      return b ? [b.targetId, ...(b.zoneId ? [b.zoneId] : []), ...(b.udn ? [b.udn, `upnp-udn:${b.udn}`] : [])] : [];
    },
    resolvePlaybackTrack: async ({ rawTrackId }) => {
      const tr = catalog.get(rawTrackId);
      if (!tr) return null;
      return {
        trackId: tr.trackId,
        versionId: tr.versionId,
        contentRevision: tr.contentRevision,
        localTrackUuid: tr.localTrackUuid,
        sourceItemId: tr.sourceItemId,
        recordingId: tr.recordingId,
        title: tr.title,
        artists: tr.artists,
        album: tr.album,
        durationMs: tr.durationMs,
        source: tr.source,
      };
    },
    envelopeService,
    resolveEnvelopeTrack: async (_ds, tid) => {
      const tr = catalog.get(tid);
      if (!tr || !tr.sourceRootPath || !tr.relativePath || !tr.fileRevision) return null;
      return {
        datasetId: tr.datasetId,
        trackId: tr.trackId,
        versionId: tr.versionId,
        contentRevision: tr.contentRevision,
        fileRevision: tr.fileRevision,
        sourceRootPath: tr.sourceRootPath,
        relativePath: tr.relativePath,
        durationMs: tr.durationMs,
        isCueSegment: tr.isCueSegment,
      };
    },
  });

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    relayPort,
    assertCurrent: () => {},
  });
  t.after(() => oneBackend.close());
  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: { async dispatch() { return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') }; } },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());
  const authZx = { Authorization: 'Bearer tok-zx' };

  // 1. Unbound UPnP named "Aurender N200 卧室假冒名" MUST report upnp_other (NEVER guessed as upnp_n200!)
  //    AND unverified external track MUST report versionId=null, contentRevision=null, pickupEligible=false!
  const stUnbound = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  assert.equal(stUnbound.outputKind, 'upnp_other');
  assert.equal(stUnbound.outputBindingStatus, 'selected_unverified_upnp');
  assert.equal(stUnbound.outputTargetId, 'upnp-udn:uuid:fake-bedroom');
  assert.equal(stUnbound.track.versionId, null, '未核实曲目绝不能把显示标签填入 versionId');
  assert.equal(stUnbound.track.contentRevision, null);
  assert.equal(stUnbound.trackIdentityVerified, false);
  assert.equal(stUnbound.pickupEligible, false);
  assert.equal(stUnbound.pickupIneligibleReason, 'unverified_track_identity');

  // Strict return_to_headphones on unverified track MUST reject with 409 RELAY_PICKUP_UNVERIFIED without pausing!
  const unverifiedPickup = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'return_to_headphones',
      strictControl: true,
      expectedControlRevision: stUnbound.controlRevision,
      expectedRelayInstanceId: stUnbound.relayInstanceId,
    },
  });
  assert.equal(unverifiedPickup.status, 409);
  assert.equal(unverifiedPickup.json().code, 'RELAY_PICKUP_UNVERIFIED');
  assert.equal(pauseCount, 0);

  // 2. Explicitly bind real N200 by stable UDN (`uuid:real-n200`) -> fake device STILL reports upnp_other,
  //    while real N200 (named "客厅无损主机" without "N200" in name!) reports upnp_n200 + bound_n200!
  store.setRelayOutputBinding(datasetId, {
    targetId: 'upnp-udn:uuid:real-n200',
    zoneId: 'mousa-upnp:real-n200',
    udn: 'uuid:real-n200',
    displayName: '客厅无损主机',
  });
  const stStillFake = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  assert.equal(stStillFake.outputKind, 'upnp_other');

  selectedZoneId = 'mousa-upnp:real-n200';
  selectedDeviceName = '客厅无损主机';
  snap = { ...snap, selectedZoneId };
  const stRealN200 = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/state', { headers: authZx })).json();
  assert.equal(stRealN200.outputKind, 'upnp_n200');
  assert.equal(stRealN200.outputBindingStatus, 'bound_n200');
  assert.equal(stRealN200.outputTargetId, 'upnp-udn:uuid:real-n200');

  // 3. Verified handoff_to_home readback:
  //    (a) RPC accepts but playback stays on old track -> MUST fail 503 with fresh readback detail!
  handoffSimMode = 'fail_stay_old_track';
  const badHandoff = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'handoff_to_home',
      strictControl: true,
      expectedOutputTargetId: 'upnp-udn:uuid:real-n200',
      target: { trackId: trackA.trackId, versionId: trackA.versionId, contentRevision: trackA.contentRevision },
      positionMs: 12_000,
    },
  });
  assert.equal(badHandoff.status, 503);
  assert.equal(badHandoff.json().code, 'RELAY_UNAVAILABLE');
  assert.equal(badHandoff.json().detail.reason, 'handoff_track_mismatch');

  //    (b) Seek fails under strictControl -> MUST fail 503 with reason handoff_seek_failed!
  handoffSimMode = 'fail_seek';
  const seekFailHandoff = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'handoff_to_home',
      strictControl: true,
      expectedOutputTargetId: 'upnp-udn:uuid:real-n200',
      target: { trackId: trackA.trackId, versionId: trackA.versionId, contentRevision: trackA.contentRevision },
      positionMs: 12_000,
    },
  });
  assert.equal(seekFailHandoff.status, 503);
  assert.equal(seekFailHandoff.json().detail.reason, 'handoff_seek_failed');

  //    (c) Real handoff switches track + seeks cleanly -> 200 with verified 3-tuple & matching lyrics!
  handoffSimMode = 'ok';
  const goodHandoff = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'handoff_to_home',
      strictControl: true,
      expectedOutputTargetId: 'upnp-udn:uuid:real-n200',
      target: { trackId: trackA.trackId, versionId: trackA.versionId, contentRevision: trackA.contentRevision },
      positionMs: 12_000,
    },
  });
  assert.equal(goodHandoff.status, 200);
  const gState = goodHandoff.json().state;
  assert.equal(gState.track.trackId, trackA.trackId);
  assert.equal(gState.track.versionId, trackA.versionId);
  assert.equal(gState.track.contentRevision, trackA.contentRevision);
  assert.equal(gState.trackIdentityVerified, true);
  assert.equal(gState.pickupEligible, true);
  assert.equal(gState.positionMs, 12_000);

  // Lyrics resolved from canonical mt:... trackId -> localTrackUuid
  const lyricsRes = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/lyrics', { headers: authZx })).json();
  assert.equal(lyricsRes.available, true);
  assert.equal(lyricsRes.trackId, trackA.trackId);
  assert.equal(lyricsRes.versionId, trackA.versionId);
  assert.equal(lyricsRes.lines[0].text, '初光实测歌词');

  // Mismatched versionId on lyrics request returns unavailable (never leaks wrong edition!)
  const wrongVerLyrics = (
    await httpsRequest(
      started.baseUrl,
      `/mobile/v1/one/relay/lyrics?trackId=${encodeURIComponent(trackA.trackId)}&versionId=lv:wrong`,
      { headers: authZx },
    )
  ).json();
  assert.equal(wrongVerLyrics.available, false);

  // Envelope resolved by exact canonical 3-tuple (trackId, versionId, contentRevision), and rejects mismatched contentRevision!
  const envOk = (await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/envelope?fromMs=0&limit=10', { headers: authZx })).json();
  assert.equal(envOk.available, true);
  assert.equal(envOk.revision, 'env:c15:a1');
  assert.equal(envOk.frames.length, 2);

  const envWrongRev = (
    await httpsRequest(
      started.baseUrl,
      `/mobile/v1/one/tracks/${encodeURIComponent(trackA.trackId)}/envelope?versionId=${encodeURIComponent(trackA.versionId)}&contentRevision=lc:stale`,
      { headers: authZx },
    )
  ).json();
  assert.equal(envWrongRev.available, false);
});

// ===========================================================================
// Test 3: MO706-C15 ②B — 共享队列 expectedEntriesRevision 保护 + 复用 queueEntryId 版本核验 + Preload 真实入口
// ===========================================================================
test('MO706-C15 ②B 共享队列 expectedEntriesRevision 保护、复用 queueEntryId 防错版误投及 Preload 续播控制', async (t) => {
  const dir = createTempDir('mousa-c15-t3-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const tls = generateSelfSignedCert(dir);

  const datasetId = '33333333-3333-4333-8333-333333333333';
  const serverId = 'srv-c15-3';
  const devZx = randomUUID();

  const family = new FamilyDirectory(dataDir);
  family.inventory([{ deviceId: devZx, deviceEpoch: 1, deviceName: 'Sony NW-ZX706', revoked: false }]);
  family.contact(devZx, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate() {
      return { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: devZx, deviceEpoch: 1, generation: 1, accessTokenHash: 'h', accessExpiresAt: expIso };
    },
    async assertCurrent() {},
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const uuid1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const uuid2 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  let liveTrack1 = makeCatalogTrack(datasetId, uuid1, 'A', '1');
  const liveTrack2 = makeCatalogTrack(datasetId, uuid2, 'D', '1');

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:t3'; },
    async findTracksByIds(_ds, ids) {
      const m = new Map([
        [liveTrack1.trackId, liveTrack1],
        [uuid1, liveTrack1],
        [liveTrack2.trackId, liveTrack2],
        [uuid2, liveTrack2],
      ]);
      return ids.map((id) => m.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x));
    },
    async findTracksByTitle() { return [liveTrack1, liveTrack2]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'rec:chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  let dispatchedCount = 0;
  let currentSnap: PlaybackSnapshot = {
    state: 'idle',
    selectedZoneId: 'mousa-upnp:n200-q',
    positionMs: 0,
    queue: { items: [], index: -1, hasNext: false, hasPrevious: false },
    canNext: false,
    canPrevious: false,
    canPause: false,
    canResume: false,
    canStop: false,
  };

  const queueBridge = new OneQueuePlaybackBridge(store, {
    getPlaybackState: async () => structuredClone(currentSnap),
    playLocalTrack: async (localUuid) => {
      dispatchedCount += 1;
      currentSnap = {
        ...currentSnap,
        state: 'playing',
        currentTrack: { id: localUuid, title: '初光', artists: ['Mousa One'], album: '初光', durationMs: 96_000 },
      };
      return { ok: true, message: 'ok' };
    },
    playNeteaseTrack: async () => { dispatchedCount += 1; },
    seek: async (ms) => { currentSnap = { ...currentSnap, positionMs: ms }; },
    pause: async () => { currentSnap = { ...currentSnap, state: 'paused' }; },
    resolveEntryTrack: async (_ds, entry) => {
      const tr = entry.trackId === liveTrack1.trackId ? liveTrack1 : entry.trackId === liveTrack2.trackId ? liveTrack2 : null;
      if (!tr) return null;
      return {
        source: 'local',
        localTrackUuid: tr.localTrackUuid!,
        playbackTrackId: tr.localTrackUuid!,
        resolvedVersionId: tr.versionId,
        resolvedContentRevision: tr.contentRevision,
      };
    },
  });

  const relayPort = createDesktopZeroVolumeRelayPort({
    getPlaybackState: async () => structuredClone(currentSnap),
    getAudioEngineSnapshot: async () =>
      makeEngineSnapshot('mousa-upnp:n200-q', 'N200', [
        {
          udn: 'uuid:n200-q',
          zoneId: 'mousa-upnp:n200-q',
          friendlyName: 'N200',
          manufacturer: 'Aurender',
          modelName: 'N200',
          host: '192.168.1.50',
          port: 49152,
          manual: false,
          online: true,
          supportsGapless: true,
          supportsDsd: true,
        },
      ]),
    pause: async () => { currentSnap = { ...currentSnap, state: 'paused' }; },
    resume: async () => { currentSnap = { ...currentSnap, state: 'playing' }; },
    next: async () => {},
    previous: async () => {},
    seek: async (ms) => { currentSnap = { ...currentSnap, positionMs: ms }; },
    playLocalTrack: async () => ({ ok: true, message: 'ok' }),
    playNeteaseTrack: async () => {},
    queueBridge,
  });

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    relayPort,
    assertCurrent: () => {},
  });
  t.after(() => oneBackend.close());
  const server = createMobileHttpsServer({
    host: '127.0.0.1',
    port: 0,
    tls,
    backend: { async dispatch() { return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') }; } },
    mousaOne: oneBackend,
  });
  const started = await server.start();
  t.after(() => server.close());
  const authZx = { Authorization: 'Bearer tok-zx' };

  const entriesV1: MobileOneQueueEntryInput[] = [
    {
      entryId: 'slot-shared-1',
      source: 'local',
      trackId: liveTrack1.trackId,
      versionId: liveTrack1.versionId,
      contentRevision: liveTrack1.contentRevision,
      title: liveTrack1.title,
      artist: 'Mousa One',
      album: liveTrack1.album,
      durationMs: liveTrack1.durationMs,
    },
    {
      entryId: 'slot-shared-2',
      source: 'local',
      trackId: liveTrack2.trackId,
      versionId: liveTrack2.versionId,
      contentRevision: liveTrack2.contentRevision,
      title: liveTrack2.title,
      artist: 'Mousa One',
      album: liveTrack2.album,
      durationMs: liveTrack2.durationMs,
    },
  ];

  // 1. Seed queue via HTTP mutate
  const seedRes = (
    await httpsRequest(started.baseUrl, '/mobile/v1/one/queue/mutate', {
      method: 'POST',
      headers: { ...authZx, 'Idempotency-Key': randomUUID() },
      body: { action: 'replace_all', entries: entriesV1, currentEntryId: 'slot-shared-1', positionMs: 1_000 },
    })
  ).json();
  const entriesRev1: string = seedRes.head.entriesRevision;

  // Cursor-only change advances queueRevision but keeps entriesRevision unchanged!
  const cursorRes = (
    await httpsRequest(started.baseUrl, '/mobile/v1/one/queue/mutate', {
      method: 'POST',
      headers: { ...authZx, 'Idempotency-Key': randomUUID() },
      body: {
        action: 'set_cursor',
        expectedEntriesRevision: entriesRev1,
        currentEntryId: 'slot-shared-1',
        positionMs: 4_200,
      },
    })
  ).json();
  assert.equal(cursorRes.head.entriesRevision, entriesRev1);

  // GET /queue/window?expectedEntriesRevision=entriesRev1 succeeds!
  const winOk = await httpsRequest(
    started.baseUrl,
    `/mobile/v1/one/queue/window?offset=0&limit=10&expectedEntriesRevision=${encodeURIComponent(entriesRev1)}`,
    { headers: authZx },
  );
  assert.equal(winOk.status, 200);

  // 2. Replace queue REUSING the exact same `slot-shared-1` entryId with Edition D instead of Edition A!
  const entriesV2: MobileOneQueueEntryInput[] = [
    {
      entryId: 'slot-shared-1',
      source: 'local',
      trackId: liveTrack2.trackId,
      versionId: liveTrack2.versionId,
      contentRevision: liveTrack2.contentRevision,
      title: liveTrack2.title,
      artist: 'Mousa One',
      album: liveTrack2.album,
      durationMs: liveTrack2.durationMs,
    },
    {
      entryId: 'slot-shared-2',
      source: 'local',
      trackId: liveTrack1.trackId,
      versionId: liveTrack1.versionId,
      contentRevision: liveTrack1.contentRevision,
      title: liveTrack1.title,
      artist: 'Mousa One',
      album: liveTrack1.album,
      durationMs: liveTrack1.durationMs,
    },
  ];
  const replaceRes = (
    await httpsRequest(started.baseUrl, '/mobile/v1/one/queue/mutate', {
      method: 'POST',
      headers: { ...authZx, 'Idempotency-Key': randomUUID() },
      body: { action: 'replace_all', entries: entriesV2, currentEntryId: 'slot-shared-1', positionMs: 0 },
    })
  ).json();
  const entriesRev2: string = replaceRes.head.entriesRevision;
  assert.notEqual(entriesRev2, entriesRev1);

  // Stale expectedEntriesRevision on GET /queue/window & POST /queue/mutate -> 409 QUEUE_REVISION_CONFLICT
  const winStale = await httpsRequest(
    started.baseUrl,
    `/mobile/v1/one/queue/window?offset=0&limit=10&expectedEntriesRevision=${encodeURIComponent(entriesRev1)}`,
    { headers: authZx },
  );
  assert.equal(winStale.status, 409);
  assert.equal(winStale.json().code, 'QUEUE_REVISION_CONFLICT');

  const mutStale = await httpsRequest(started.baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: { action: 'set_cursor', expectedEntriesRevision: entriesRev1, positionMs: 9_000 },
  });
  assert.equal(mutStale.status, 409);
  assert.equal(mutStale.json().code, 'QUEUE_REVISION_CONFLICT');

  // 3. Handoff to shared queue with stale expectedEntriesRevision -> 409 QUEUE_REVISION_CONFLICT & 0 dispatches!
  const staleHandoff = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'handoff_to_home',
      followSharedQueue: true,
      queueEntryId: 'slot-shared-1',
      expectedEntriesRevision: entriesRev1,
    },
  });
  assert.equal(staleHandoff.status, 409);
  assert.equal(staleHandoff.json().code, 'QUEUE_REVISION_CONFLICT');
  assert.equal(dispatchedCount, 0);

  // 4. Handoff targeting reused `slot-shared-1` while expecting Edition A -> 409 CONTENT_REVISION_MISMATCH & 0 dispatches!
  const reusedSlotMismatch = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'handoff_to_home',
      followSharedQueue: true,
      queueEntryId: 'slot-shared-1',
      expectedEntriesRevision: entriesRev2,
      target: {
        trackId: liveTrack1.trackId,
        versionId: liveTrack1.versionId,
        contentRevision: liveTrack1.contentRevision,
      },
    },
  });
  assert.equal(reusedSlotMismatch.status, 409);
  assert.equal(reusedSlotMismatch.json().code, 'CONTENT_REVISION_MISMATCH');
  assert.equal(dispatchedCount, 0);

  // 5. Live library version mutated after queue was saved -> `slot-shared-2` (holding liveTrack1 v1) MUST be rejected by bridge!
  liveTrack1 = makeCatalogTrack(datasetId, uuid1, 'A', '99');
  const libVersionDrift = await httpsRequest(started.baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { ...authZx, 'Idempotency-Key': randomUUID() },
    body: {
      action: 'handoff_to_home',
      followSharedQueue: true,
      queueEntryId: 'slot-shared-2',
      expectedEntriesRevision: entriesRev2,
    },
  });
  assert.equal(libVersionDrift.status, 409);
  assert.equal(libVersionDrift.json().code, 'CONTENT_REVISION_MISMATCH');
  assert.equal(dispatchedCount, 0);

  // 6. Desktop Preload Client (`createMousaOneClient`) real IPC flow for queue-{status,resume,advance,detach}
  const desktopService = createMousaOneDesktopService({
    family,
    store,
    port,
    queueBridge,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => owner,
    enabled: () => true,
  });
  const handlers = new Map<string, (ev: unknown, ...args: unknown[]) => Promise<unknown>>();
  installMousaOneDesktopHandlers({
    handle: (ch, fn) => { handlers.set(ch, fn); },
    requireTrusted: () => {},
    service: desktopService,
  });
  const preloadClient = createMousaOneClient(async (ch, ...args) => handlers.get(ch)!({}, ...args));

  const qSt0 = await preloadClient.getQueueStatus();
  assert.equal(qSt0.totalEntries, 2);
  assert.equal(qSt0.entriesRevision, entriesRev2);

  // Stale expectedEntriesRevision rejected cleanly via preload IPC!
  const staleResume = await preloadClient.resumeQueue({ expectedEntriesRevision: entriesRev1 });
  assert.equal(staleResume.ok, false);
  assert.equal(staleResume.reason, 'entries_revision_conflict');
  assert.equal(dispatchedCount, 0);

  // Matching expectedEntriesRevision starts slot-shared-1 (liveTrack2, unchanged version!)
  const okResume = await preloadClient.resumeQueue({ entryId: 'slot-shared-1', expectedEntriesRevision: entriesRev2 });
  assert.equal(okResume.ok, true);
  assert.equal(okResume.entry?.entryId, 'slot-shared-1');
  assert.equal(okResume.status.attached, true);
  assert.equal(dispatchedCount, 1);

  // Detach preserves queue completely
  const detached = await preloadClient.detachQueue();
  assert.equal(detached.attached, false);
  assert.equal(detached.totalEntries, 2);
  assert.equal(detached.entriesRevision, entriesRev2);
});
