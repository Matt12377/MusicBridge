import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import {
  MOBILE_ONE_BATCH3_CONTRACT_VERSION,
  MOBILE_ONE_CONTRACT_VERSION,
  type AudioEngineSnapshot,
  type AudioUpnpPositionSource,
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
import { OneTempRelaySourceServer } from '../src/main/mobile-one-temp-source.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../packages/bridge-core/src/mobile/types.js';

function createTempDir(prefix: string): string {
  const storage = buildStoragePolicy();
  const tempRoot = storage.check(process.env.TMPDIR!, { mustExist: true });
  return mkdtempSync(path.join(tempRoot, prefix));
}

function generateSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'c16.key');
  const certPath = path.join(dir, 'c16.crt');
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
        agent: false,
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
  durationOverrideMs?: number,
): MobileOneCatalogTrackRecord {
  const isA = edition === 'A';
  return {
    datasetId,
    source: 'local',
    trackId: `mt:${datasetId}:${uuid}:${isA ? 'g-a' : 'g-d'}`,
    localTrackUuid: uuid,
    sourceItemId: `ls:${datasetId}:asset-${uuid}`,
    assetId: `asset-${uuid}-${contentRevSuffix}`,
    recordingId: 'rec:chuguang',
    versionId: isA ? `lv:chuguang-a-${contentRevSuffix}` : `lv:chuguang-d-${contentRevSuffix}`,
    contentRevision: isA ? `lc:chuguang-a-${contentRevSuffix}` : `lc:chuguang-d-${contentRevSuffix}`,
    fileRevision: `fr-${edition}-${contentRevSuffix}`,
    title: '初光',
    artists: ['Mousa One'],
    album: isA ? '初光（96kHz/24-bit）' : '初光（44.1kHz/16-bit）',
    albumArtist: 'Mousa One',
    editionLabel: isA ? '96kHz · 24-bit · FLAC' : '44.1kHz · 16-bit · FLAC',
    durationMs: durationOverrideMs ?? (isA ? 96_000 : 30_000),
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
  provenance?: {
    upnpPositionSource?: AudioUpnpPositionSource;
    upnpPositionObservedAtMs?: number | null;
  },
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
      peakDbLeft: -18,
      peakDbRight: -18,
      clippedSamples: 0,
      stages: [],
      ...(provenance?.upnpPositionSource !== undefined ? { upnpPositionSource: provenance.upnpPositionSource } : {}),
      ...(provenance?.upnpPositionObservedAtMs !== undefined
        ? { upnpPositionObservedAtMs: provenance.upnpPositionObservedAtMs }
        : {}),
    },
    loudnessStatus: {
      totalTracks: 2,
      analyzedTracks: 0,
      pendingTracks: 0,
      albumCount: 1,
      scanning: false,
      currentTrackTitle: null,
    },
  };
}

function buildStrictControlBody(state: any, action: string, extra: Record<string, unknown> = {}) {
  return {
    action,
    strictControl: true,
    expectedControlRevision: state.controlRevision,
    expectedRelayInstanceId: state.relayInstanceId,
    expectedOutputTargetId: state.outputTargetId,
    expectedZoneId: state.zoneId,
    expectedTrackId: state.track?.trackId ?? null,
    expectedVersionId: state.track?.versionId ?? null,
    expectedContentRevision: state.track?.contentRevision ?? null,
    expectedTempUploadId: state.track?.tempUploadId ?? null,
    expectedQueueEntryId: state.queueEntryId ?? null,
    expectedEntriesRevision: state.entriesRevision ?? null,
    expectedTrackGeneration: state.trackGeneration ?? null,
    ...extra,
  };
}

test('MO-06/C16 ①：共享队列仅更新进度不刷新控制修订/代次，正常接回携带暂停瞬间证据，解除续播中途换曲或撤权拒绝', async (t) => {
  const workDir = createTempDir('mousa-one-c16-p1-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const datasetId = 'ds-c16-p1';
  const serverId = randomUUID();
  const deviceOne = randomUUID();
  const family = new FamilyDirectory(workDir);
  family.inventory([{ deviceId: deviceOne, deviceEpoch: 1, deviceName: 'Sony NW-ZX706', revoked: false }]);
  family.contact(deviceOne, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  const store = new OneSyncStore(path.join(workDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const n200Udn = 'uuid:n200-c16-p1';
  const n200ZoneId = 'upnp:n200-c16-p1';
  store.setRelayOutputBinding(datasetId, {
    targetId: `upnp-udn:${n200Udn}`,
    zoneId: n200ZoneId,
    udn: n200Udn,
    displayName: 'Aurender N200 (C16 Synth)',
  });

  const trackA = makeCatalogTrack(datasetId, 'uuid-a', 'A', '1');
  const trackD = makeCatalogTrack(datasetId, 'uuid-d', 'D', '1');
  const catalog = new Map<string, MobileOneCatalogTrackRecord>([
    [trackA.trackId, trackA],
    [trackD.trackId, trackD],
    [trackA.localTrackUuid!, trackA],
    [trackD.localTrackUuid!, trackD],
  ]);

  let currentPlayback: PlaybackSnapshot = {
    state: 'playing',
    source: 'local_file',
    positionMs: 12_000,
    currentTrack: {
      id: trackA.localTrackUuid!,
      title: trackA.title,
      artists: [...trackA.artists],
      album: trackA.album,
      durationMs: trackA.durationMs ?? undefined,
      version: '显示版标签A',
    },
    queue: { items: [], index: 0, hasNext: true, hasPrevious: false },
    selectedZoneId: n200ZoneId,
    canNext: true,
    canPrevious: false,
    canStop: true,
    canPause: true,
    canResume: true,
  };

  let deviceRevoked = false;
  let mutateDuringDetach: 'none' | 'switch_to_d' | 'revoke_during_detach' = 'none';
  let pauseCalls = 0;

  const queueBridge = new OneQueuePlaybackBridge(store, {
    getPlaybackState: async () => structuredClone(currentPlayback),
    playLocalTrack: async (localUuid) => {
      const tr = catalog.get(localUuid) ?? trackA;
      currentPlayback = {
        ...currentPlayback,
        state: 'playing',
        currentTrack: {
          id: tr.localTrackUuid!,
          title: tr.title,
          artists: [...tr.artists],
          album: tr.album,
          durationMs: tr.durationMs ?? undefined,
          version: '显示版标签',
        },
      };
      return { ok: true };
    },
    playNeteaseTrack: async () => {},
    seek: async (posMs) => {
      currentPlayback = { ...currentPlayback, positionMs: posMs };
    },
    pause: async () => {
      currentPlayback = { ...currentPlayback, state: 'paused' };
    },
    resolveEntryTrack: async (_ds, entry) => {
      const tr = catalog.get(entry.trackId);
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

  // Wrap detach to deterministically inject mid-detach race scenarios on demand
  const origDetach = queueBridge.detach.bind(queueBridge);
  queueBridge.detach = async (input) => {
    const res = await origDetach(input);
    if (mutateDuringDetach === 'switch_to_d') {
      currentPlayback = {
        ...currentPlayback,
        positionMs: 500,
        currentTrack: {
          id: trackD.localTrackUuid!,
          title: trackD.title,
          artists: [...trackD.artists],
          album: trackD.album,
          durationMs: trackD.durationMs ?? undefined,
          version: '显示版标签D',
        },
      };
    } else if (mutateDuringDetach === 'revoke_during_detach') {
      deviceRevoked = true;
    }
    return res;
  };

  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token): Promise<MobilePrincipal> {
      if (token === 'tok-one' && !deviceRevoked) {
        return {
          serverId,
          datasetId,
          accountDomain: `local:${datasetId}`,
          deviceId: deviceOne,
          deviceEpoch: 1,
          generation: 1,
          accessTokenHash: 'h1',
          accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      }
      throw new MobileServiceError(401, 'UNAUTHORIZED');
    },
    async assertCurrent() {
      if (deviceRevoked) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
    },
  };

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'rev-c16-p1'; },
    async listCatalogDelta() {
      return { ledgerWatermark: 1, totalInSnapshot: 2, upserts: [trackA, trackD], tombstones: [], hasMore: false, resetRequired: false };
    },
    async findTracksByIds(_ds, ids) {
      return ids.map((id) => catalog.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x));
    },
    async findTracksByTitle() { return [trackA, trackD]; },
    async findTracksByRecordingIds() { return new Map([[trackA.recordingId!, [trackA, trackD]]]); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] }; },
  };

  const relayPort = createDesktopZeroVolumeRelayPort({
    getPlaybackState: async () => structuredClone(currentPlayback),
    getAudioEngineSnapshot: async () =>
      makeEngineSnapshot(
        n200ZoneId,
        'Aurender N200 (C16 Synth)',
        [{ zoneId: n200ZoneId, udn: n200Udn, friendlyName: 'Aurender N200 (C16 Synth)', host: '127.0.0.1', port: 8080, manufacturer: 'Aurender', modelName: 'N200', supportsGapless: true, supportsDsd: false } as any],
        { upnpPositionSource: 'upnp_get_position_info', upnpPositionObservedAtMs: Date.now() },
      ),
    resolveBoundN200Targets: (ds) => {
      const bound = store.getRelayOutputBinding(ds);
      return bound?.udn ? [bound.targetId, bound.udn, `upnp-udn:${bound.udn}`] : [];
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
        assetId: tr.assetId,
        fileRevision: tr.fileRevision,
        recordingId: tr.recordingId,
        title: tr.title,
        artists: tr.artists,
        album: tr.album,
        durationMs: tr.durationMs,
        source: tr.source,
      };
    },
    assertDeviceStillBound: (scope) => !deviceRevoked && family.hasLiveDevice(scope.deviceId, scope.deviceEpoch) && family.lookup(scope.deviceId, scope.deviceEpoch) === scope.memberId,
    pause: async () => {
      pauseCalls += 1;
      currentPlayback = { ...currentPlayback, state: 'paused', positionMs: 24_680 };
    },
    resume: async () => { currentPlayback = { ...currentPlayback, state: 'playing' }; },
    next: async () => {},
    previous: async () => {},
    seek: async (posMs) => { currentPlayback = { ...currentPlayback, positionMs: posMs }; },
    playLocalTrack: async () => ({ ok: true, message: 'ok' }),
    playNeteaseTrack: async () => {},
    queueBridge,
  });

  const oneBackend = createMobileOneBackend({ auth, family, store, port, relayPort, assertCurrent() {} });
  const server = createMobileHttpsServer({
    tls: generateSelfSignedCert(workDir),
    host: '127.0.0.1',
    port: 0,
    backend: { async dispatch() { return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') }; } },
    mousaOne: oneBackend,
  });
  const listening = await server.start();
  t.after(async () => { await server.close(); });
  const baseUrl = listening.baseUrl;

  // 1. Capabilities advertises C16 strictRelayPickupEvidence while keeping contractVersion one-v1.2.0
  const cap = (await httpsRequest(baseUrl, '/mobile/v1/one/capabilities?model=Sony/NW-ZX706&version=1.1.0&build=1100', {
    headers: { Authorization: 'Bearer tok-one' },
  })).json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(cap.features.strictRelayControl, true);
  assert.equal(cap.features.strictRelayPickupEvidence, true);

  // 2. Seed shared queue with 2 items and attach queueBridge on entry-1 (Track A)
  const queueEntries: MobileOneQueueEntryInput[] = [
    {
      entryId: 'qe-1',
      trackId: trackA.trackId,
      recordingId: trackA.recordingId,
      versionId: trackA.versionId,
      contentRevision: trackA.contentRevision,
      title: trackA.title,
      artist: trackA.artists.join(' / '),
      album: trackA.album,
      durationMs: trackA.durationMs,
      source: 'local',
    },
    {
      entryId: 'qe-2',
      trackId: trackD.trackId,
      recordingId: trackD.recordingId,
      versionId: trackD.versionId,
      contentRevision: trackD.contentRevision,
      title: trackD.title,
      artist: trackD.artists.join(' / '),
      album: trackD.album,
      durationMs: trackD.durationMs,
      source: 'local',
    },
  ];
  const qSeed = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `qseed-${randomUUID()}` },
    body: { action: 'replace_all', entries: queueEntries, currentEntryId: 'qe-1', positionMs: 12_000, shuffleMode: 'off', repeatMode: 'off' },
  });
  assert.equal(qSeed.status, 200);
  const qHead1 = qSeed.json().head;

  const attached = await queueBridge.attachAndPlay({
    datasetId,
    memberId: owner,
    entryId: 'qe-1',
    positionMs: 12_000,
    actorDeviceId: deviceOne,
  });
  assert.equal(attached.ok, true);

  // 3. Takeover remote, then write shared-queue cursor progress via POST /queue/mutate set_cursor
  const st0 = (await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-one' } })).json();
  assert.equal(st0.contractVersion, MOBILE_ONE_BATCH3_CONTRACT_VERSION);
  assert.equal(st0.queueEntryId, 'qe-1');
  assert.equal(st0.entriesRevision, qHead1.entriesRevision);
  assert.equal(st0.positionVerified, true);

  const tk = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `tk-${randomUUID()}` },
    body: buildStrictControlBody(st0, 'takeover_remote'),
  });
  assert.equal(tk.status, 200);
  const taken = tk.json().state;

  const qCursor = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `qcur-${randomUUID()}` },
    body: { action: 'set_cursor', expectedQueueRevision: taken.queueRevision, currentEntryId: 'qe-1', positionMs: 18_500 },
  });
  assert.equal(qCursor.status, 200);
  const qHead2 = qCursor.json().head;
  assert.notEqual(qHead2.queueRevision, taken.queueRevision);
  assert.equal(qHead2.entriesRevision, qHead1.entriesRevision);

  // Strict queue write with stale expectedQueueRevision MUST still be rejected!
  const qStale = await httpsRequest(baseUrl, '/mobile/v1/one/queue/mutate', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `qstale-${randomUUID()}` },
    body: { action: 'set_cursor', expectedQueueRevision: taken.queueRevision, currentEntryId: 'qe-1', positionMs: 19_000 },
  });
  assert.equal(qStale.status, 409);
  assert.equal(qStale.json().code, 'QUEUE_REVISION_CONFLICT');

  // Relay controlRevision & trackGeneration MUST stay identical after cursor-only queueRevision bump!
  currentPlayback = { ...currentPlayback, positionMs: 18_500 };
  const stAfterCursor = (await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-one' } })).json();
  assert.equal(stAfterCursor.queueRevision, qHead2.queueRevision);
  assert.equal(stAfterCursor.controlRevision, taken.controlRevision);
  assert.equal(stAfterCursor.trackGeneration, taken.trackGeneration);

  // 4. Normal return_to_headphones using `taken` preconditions (without re-takeover!):
  //    relayPickup carries pause-moment evidence, while state reflects truthful post-detach state!
  const retOk = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `ret-ok-${randomUUID()}` },
    body: buildStrictControlBody(taken, 'return_to_headphones'),
  });
  assert.equal(retOk.status, 200);
  const retJson = retOk.json();
  assert.equal(pauseCalls, 1);
  assert.equal(retJson.relayPickup.pausedConfirmed, true);
  assert.equal(retJson.relayPickup.positionVerified, true);
  assert.equal(retJson.relayPickup.pickupVerified, true);
  assert.equal(retJson.relayPickup.positionMs, 24_680);
  assert.equal(retJson.relayPickup.positionSource, 'upnp_get_position_info');
  assert.equal(retJson.relayPickup.relayInstanceId, taken.relayInstanceId);
  assert.equal(retJson.relayPickup.outputTargetId, taken.outputTargetId);
  assert.equal(retJson.relayPickup.zoneId, taken.zoneId);
  assert.equal(retJson.relayPickup.trackGeneration, taken.trackGeneration);
  assert.equal(retJson.relayPickup.queueEntryId, 'qe-1');
  assert.equal(retJson.relayPickup.entriesRevision, qHead1.entriesRevision);
  assert.equal(retJson.relayPickup.track.trackId, trackA.trackId);
  assert.equal(retJson.relayPickup.track.versionId, trackA.versionId);
  assert.equal(retJson.state.playbackState, 'paused');
  assert.equal(retJson.state.queueEntryId, null);
  assert.equal(retJson.state.entriesRevision, null);

  // 5. Mid-detach track switch -> MUST reject 409 RELAY_REVISION_CONFLICT (never return mismatched pickupVerified=true)
  await queueBridge.attachAndPlay({ datasetId, memberId: owner, entryId: 'qe-1', positionMs: 12_000, actorDeviceId: deviceOne });
  const stBeforeSwitch = (await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-one' } })).json();
  mutateDuringDetach = 'switch_to_d';
  const retSwitch = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `ret-sw-${randomUUID()}` },
    body: buildStrictControlBody(stBeforeSwitch, 'return_to_headphones'),
  });
  assert.equal(retSwitch.status, 409);
  assert.equal(retSwitch.json().code, 'RELAY_REVISION_CONFLICT');
  assert.equal(retSwitch.json().detail.reason, 'track_changed_during_detach');
  mutateDuringDetach = 'none';

  // 6. Mid-detach device revocation -> MUST reject 403 DEVICE_REVOKED
  await queueBridge.attachAndPlay({ datasetId, memberId: owner, entryId: 'qe-1', positionMs: 12_000, actorDeviceId: deviceOne });
  const stBeforeRevoke = (await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-one' } })).json();
  mutateDuringDetach = 'revoke_during_detach';
  const retRevoked = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `ret-rev-${randomUUID()}` },
    body: buildStrictControlBody(stBeforeRevoke, 'return_to_headphones'),
  });
  assert.equal(retRevoked.status, 403);
  assert.equal(retRevoked.json().code, 'DEVICE_REVOKED');
});

test('MO-06/C16 ②：严格 UDN 输出绑定不回退 zoneId、实际在播版本与库变动校对、UPnP 位置来源诚实标记', async (t) => {
  const workDir = createTempDir('mousa-one-c16-p2-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const datasetId = 'ds-c16-p2';
  const serverId = randomUUID();
  const deviceOne = randomUUID();
  const family = new FamilyDirectory(workDir);
  family.inventory([{ deviceId: deviceOne, deviceEpoch: 1, deviceName: 'Sony NW-ZX706', revoked: false }]);
  family.contact(deviceOne, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  const store = new OneSyncStore(path.join(workDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const boundUdn = 'uuid:n200-bound-only';
  const roomZone = 'upnp:room-a';
  let liveUpnpDevices: AudioEngineSnapshot['upnpDevices'] = [
    { zoneId: roomZone, udn: boundUdn, friendlyName: 'Aurender N200', host: '127.0.0.1', port: 8080, manufacturer: 'Aurender', modelName: 'N200', supportsGapless: true, supportsDsd: false } as any,
  ];
  let livePositionSource: AudioUpnpPositionSource = 'upnp_get_position_info';
  let livePositionObservedAtMs: number | null = Date.now();

  let catalogTrack = makeCatalogTrack(datasetId, 'file-a', 'A', '1', 96_000);
  let livePlayback: PlaybackSnapshot = {
    state: 'playing',
    source: 'local_file',
    positionMs: 14_000,
    currentTrack: {
      id: 'file-a',
      title: '初光',
      artists: ['Mousa One'],
      album: '样本',
      durationMs: 96_000,
      version: '显示版本字符串（绝非内容版本）',
    },
    local: {
      local_track_id: 'file-a',
      asset_id: catalogTrack.assetId!,
      asset_revision: catalogTrack.fileRevision!,
    } as PlaybackSnapshot['local'],
    queue: { items: [], index: 0, hasNext: false, hasPrevious: false },
    selectedZoneId: roomZone,
    canNext: false,
    canPrevious: false,
    canStop: true,
    canPause: true,
    canResume: true,
  };

  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token): Promise<MobilePrincipal> {
      if (token === 'tok-one') {
        return {
          serverId,
          datasetId,
          accountDomain: `local:${datasetId}`,
          deviceId: deviceOne,
          deviceEpoch: 1,
          generation: 1,
          accessTokenHash: 'h2-1',
          accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      }
      throw new MobileServiceError(401, 'UNAUTHORIZED');
    },
    async assertCurrent() {},
  };

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'rev-p2'; },
    async listCatalogDelta() {
      return { ledgerWatermark: 1, totalInSnapshot: 1, upserts: [catalogTrack], tombstones: [], hasMore: false, resetRequired: false };
    },
    async findTracksByIds(_ds, ids) {
      return ids.includes(catalogTrack.trackId) || ids.includes('file-a') ? [catalogTrack] : [];
    },
    async findTracksByTitle() { return [catalogTrack]; },
    async findTracksByRecordingIds() { return new Map([[catalogTrack.recordingId!, [catalogTrack]]]); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] }; },
  };

  const relayPort = createDesktopZeroVolumeRelayPort({
    getPlaybackState: async () => structuredClone(livePlayback),
    getAudioEngineSnapshot: async () =>
      makeEngineSnapshot(roomZone, 'UPnP Room A', liveUpnpDevices, {
        upnpPositionSource: livePositionSource,
        upnpPositionObservedAtMs: livePositionObservedAtMs,
      }),
    // Even if caller passes both UDN and zoneId, UDN binding MUST NOT fall back to zoneId!
    resolveBoundN200Targets: () => [`upnp-udn:${boundUdn}`, boundUdn, roomZone],
    resolvePlaybackTrack: async ({ rawTrackId }) => {
      if (rawTrackId !== 'file-a') return null;
      return {
        trackId: catalogTrack.trackId,
        versionId: catalogTrack.versionId,
        contentRevision: catalogTrack.contentRevision,
        localTrackUuid: catalogTrack.localTrackUuid,
        sourceItemId: catalogTrack.sourceItemId,
        assetId: catalogTrack.assetId,
        fileRevision: catalogTrack.fileRevision,
        recordingId: catalogTrack.recordingId,
        title: catalogTrack.title,
        artists: catalogTrack.artists,
        album: catalogTrack.album,
        durationMs: catalogTrack.durationMs,
        source: catalogTrack.source,
      };
    },
    assertDeviceStillBound: () => true,
    pause: async () => { livePlayback = { ...livePlayback, state: 'paused' }; },
    resume: async () => { livePlayback = { ...livePlayback, state: 'playing' }; },
    next: async () => {},
    previous: async () => {},
    seek: async () => {},
    playLocalTrack: async () => ({ ok: true, message: 'ok' }),
    playNeteaseTrack: async () => {},
  });

  const oneBackend = createMobileOneBackend({ auth, family, store, port, relayPort, assertCurrent() {} });
  const server = createMobileHttpsServer({
    tls: generateSelfSignedCert(workDir),
    host: '127.0.0.1',
    port: 0,
    backend: { async dispatch() { return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') }; } },
    mousaOne: oneBackend,
  });
  const listening = await server.start();
  t.after(async () => { await server.close(); });
  const baseUrl = listening.baseUrl;

  const getState = async () =>
    (await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-one' } })).json();

  // 1. Exact UDN match -> bound_n200 + verified track + fresh receiver position
  const sBound = await getState();
  assert.equal(sBound.outputKind, 'upnp_n200');
  assert.equal(sBound.outputBindingStatus, 'bound_n200');
  assert.equal(sBound.outputTargetId, `upnp-udn:${boundUdn}`);
  assert.equal(sBound.trackIdentityVerified, true);
  assert.equal(sBound.pickupEligible, true);
  assert.equal(sBound.positionSource, 'upnp_get_position_info');
  assert.equal(sBound.positionVerified, true);

  // 2. Same zoneId with DIFFERENT UDN -> MUST NOT be bound_n200!
  liveUpnpDevices = [
    { zoneId: roomZone, udn: 'uuid:other-device', friendlyName: 'Other UPnP', host: '127.0.0.1', port: 8080, manufacturer: 'Other', modelName: 'X', supportsGapless: false, supportsDsd: false } as any,
  ];
  const sOtherUdn = await getState();
  assert.equal(sOtherUdn.outputKind, 'upnp_other');
  assert.equal(sOtherUdn.outputBindingStatus, 'selected_unverified_upnp');
  assert.equal(sOtherUdn.outputTargetId, 'upnp-udn:uuid:other-device');

  // 3. Same zoneId with MISSING UDN -> MUST NOT be bound_n200!
  liveUpnpDevices = [];
  const sNoUdn = await getState();
  assert.equal(sNoUdn.outputKind, 'upnp_other');
  assert.equal(sNoUdn.outputBindingStatus, 'selected_unverified_upnp');
  assert.equal(sNoUdn.outputTargetId, roomZone);

  // Restore exact UDN
  liveUpnpDevices = [
    { zoneId: roomZone, udn: boundUdn, friendlyName: 'Aurender N200', host: '127.0.0.1', port: 8080, manufacturer: 'Aurender', modelName: 'N200', supportsGapless: true, supportsDsd: false } as any,
  ];

  // 4. Mid-playback library replacement (96s A -> 30s D on same rawTrackId):
  //    MUST reject mapping, preserve real playing 96_000ms, never fabricate versionId from display version!
  catalogTrack = makeCatalogTrack(datasetId, 'file-a', 'D', '2', 30_000);
  const sDurationSwap = await getState();
  assert.equal(sDurationSwap.trackIdentityVerified, false);
  assert.equal(sDurationSwap.pickupEligible, false);
  assert.equal(sDurationSwap.durationMs, 96_000);
  assert.equal(sDurationSwap.track.versionId, null);
  assert.equal(sDurationSwap.track.contentRevision, null);

  // 5. Same 96s duration, but library fileRevision/asset_revision changed vs playing `snap.local` leaf -> MUST stay unverified!
  catalogTrack = makeCatalogTrack(datasetId, 'file-a', 'A', '2', 96_000);
  const sAssetRevSwap = await getState();
  assert.equal(sAssetRevSwap.trackIdentityVerified, false);
  assert.equal(sAssetRevSwap.pickupEligible, false);
  assert.equal(sAssetRevSwap.track.versionId, null);

  // Restore exact matching catalog track
  catalogTrack = makeCatalogTrack(datasetId, 'file-a', 'A', '1', 96_000);
  assert.equal((await getState()).trackIdentityVerified, true);

  // 6. Honest UPnP position provenance: estimated / stale / aged (>15s) MUST NOT claim positionVerified or pickupVerified!
  livePositionSource = 'estimated';
  livePositionObservedAtMs = null;
  const sEstimated = await getState();
  assert.equal(sEstimated.positionSource, 'synthetic_clock');
  assert.equal(sEstimated.positionVerified, false);

  const tkEst = (await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `tk-est-${randomUUID()}` },
    body: buildStrictControlBody(sEstimated, 'takeover_remote'),
  })).json();
  const retEst = (await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `ret-est-${randomUUID()}` },
    body: buildStrictControlBody(tkEst.state, 'return_to_headphones'),
  })).json();
  assert.equal(retEst.relayPickup.pausedConfirmed, true);
  assert.equal(retEst.relayPickup.positionSource, 'synthetic_clock');
  assert.equal(retEst.relayPickup.positionVerified, false);
  assert.equal(retEst.relayPickup.pickupVerified, false);

  // Stale (failed GetPositionInfo during pause)
  livePlayback = { ...livePlayback, state: 'playing' };
  livePositionSource = 'stale';
  livePositionObservedAtMs = Date.now() - 1_000;
  const sStale = await getState();
  assert.equal(sStale.positionSource, 'unknown');
  assert.equal(sStale.positionVerified, false);

  // Aged > 15s receiver reading
  livePositionSource = 'upnp_get_position_info';
  livePositionObservedAtMs = Date.now() - 30_000;
  const sAged = await getState();
  assert.equal(sAged.positionSource, 'unknown');
  assert.equal(sAged.positionVerified, false);

  // Fresh receiver reading
  livePositionObservedAtMs = Date.now();
  const sFresh = await getState();
  assert.equal(sFresh.positionSource, 'upnp_get_position_info');
  assert.equal(sFresh.positionVerified, true);
});

test('MO-06/C16 ③：真实 one-temp:<uploadId> 临时流全生命周期（错歌拒投、外部换歌释放、暂停保活续播、接回留证、暂停换流/清空拒绝、TTL/撤权失效、零音量）', async (t) => {
  const workDir = createTempDir('mousa-one-c16-p3-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const datasetId = 'ds-c16-p3';
  const serverId = randomUUID();
  const deviceOne = randomUUID();
  const deviceTwo = randomUUID();
  const family = new FamilyDirectory(workDir);
  const memberB = family.add('成员B');
  family.inventory([
    { deviceId: deviceOne, deviceEpoch: 1, deviceName: 'Sony NW-ZX706', revoked: false },
    { deviceId: deviceTwo, deviceEpoch: 1, deviceName: 'iPhone Air', revoked: false },
  ]);
  family.contact(deviceOne, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(deviceTwo, 1, new Map([['model', 'iPhone/Air'], ['clientKind', 'mousa_one']]));
  const store = new OneSyncStore(path.join(workDir, 'one-sync.sqlite'));
  t.after(() => store.close());
  const tempSource = new OneTempRelaySourceServer({
    host: '127.0.0.1',
    port: 0,
    onExpired: () => store.purgeExpiredTempUploads(),
  });
  t.after(async () => { await tempSource.close(); });

  const n200Udn = 'uuid:n200-c16-p3';
  const n200ZoneId = 'upnp:n200-c16-p3';
  const trackA = makeCatalogTrack(datasetId, 'file-a', 'A', '1', 96_000);

  let playback: PlaybackSnapshot = {
    state: 'playing',
    source: 'local_file',
    positionMs: 4_000,
    currentTrack: {
      id: 'file-a',
      title: trackA.title,
      artists: [...trackA.artists],
      album: trackA.album,
      durationMs: 96_000,
    },
    queue: { items: [], index: 0, hasNext: false, hasPrevious: false },
    selectedZoneId: n200ZoneId,
    canNext: false,
    canPrevious: false,
    canStop: true,
    canPause: true,
    canResume: true,
  };

  let fakeKeepOldTrackOnTempPlay = false;
  let pauseMutation: 'none' | 'switch_other_temp' | 'clear_track' = 'none';

  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token): Promise<MobilePrincipal> {
      if (token === 'tok-one' || token === 'tok-two') {
        return {
          serverId,
          datasetId,
          accountDomain: `local:${datasetId}`,
          deviceId: token === 'tok-one' ? deviceOne : deviceTwo,
          deviceEpoch: 1,
          generation: 1,
          accessTokenHash: token === 'tok-one' ? 'h3-1' : 'h3-2',
          accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      }
      throw new MobileServiceError(401, 'UNAUTHORIZED');
    },
    async assertCurrent() {},
  };

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'rev-p3'; },
    async listCatalogDelta() {
      return { ledgerWatermark: 1, totalInSnapshot: 1, upserts: [trackA], tombstones: [], hasMore: false, resetRequired: false };
    },
    async findTracksByIds(_ds, ids) {
      return ids.includes(trackA.trackId) || ids.includes('file-a') ? [trackA] : [];
    },
    async findTracksByTitle() { return [trackA]; },
    async findTracksByRecordingIds() { return new Map([[trackA.recordingId!, [trackA]]]); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] }; },
  };

  const relayPort = createDesktopZeroVolumeRelayPort({
    getPlaybackState: async () => structuredClone(playback),
    getAudioEngineSnapshot: async () =>
      makeEngineSnapshot(
        n200ZoneId,
        'Aurender N200',
        [{ zoneId: n200ZoneId, udn: n200Udn, friendlyName: 'Aurender N200', host: '127.0.0.1', port: 8080, manufacturer: 'Aurender', modelName: 'N200', supportsGapless: true, supportsDsd: false } as any],
        { upnpPositionSource: 'upnp_get_position_info', upnpPositionObservedAtMs: Date.now() },
      ),
    resolveBoundN200Targets: () => [`upnp-udn:${n200Udn}`, n200Udn],
    resolvePlaybackTrack: async ({ rawTrackId }) => {
      if (rawTrackId.startsWith('one-temp:')) return null;
      if (rawTrackId !== 'file-a') return null;
      return {
        trackId: trackA.trackId,
        versionId: trackA.versionId,
        contentRevision: trackA.contentRevision,
        localTrackUuid: trackA.localTrackUuid,
        sourceItemId: trackA.sourceItemId,
        assetId: trackA.assetId,
        fileRevision: trackA.fileRevision,
        recordingId: trackA.recordingId,
        title: trackA.title,
        artists: trackA.artists,
        album: trackA.album,
        durationMs: trackA.durationMs,
        source: trackA.source,
      };
    },
    assertDeviceStillBound: (scope) =>
      family.hasLiveDevice(scope.deviceId, scope.deviceEpoch) && family.lookup(scope.deviceId, scope.deviceEpoch) === scope.memberId,
    tempSource,
    playTempRelayUrl: async ({ upload, positionMs }) => {
      if (!fakeKeepOldTrackOnTempPlay) {
        playback = {
          ...playback,
          state: 'playing',
          positionMs,
          currentTrack: {
            id: `one-temp:${upload.uploadId}`,
            title: upload.title,
            artists: [...upload.artists],
            album: upload.album,
            durationMs: upload.durationMs ?? undefined,
          },
        };
      }
      return { ok: true };
    },
    pause: async () => {
      playback = { ...playback, state: 'paused', positionMs: playback.positionMs + 500 };
      if (pauseMutation === 'switch_other_temp' && playback.currentTrack) {
        playback = { ...playback, currentTrack: { ...playback.currentTrack, id: 'one-temp:other-foreign' }, positionMs: 300 };
      } else if (pauseMutation === 'clear_track') {
        playback = { ...playback, currentTrack: undefined };
      }
    },
    resume: async () => { playback = { ...playback, state: 'playing' }; },
    next: async () => {},
    previous: async () => {},
    seek: async (posMs) => { playback = { ...playback, positionMs: posMs }; },
    playLocalTrack: async () => ({ ok: true, message: 'ok' }),
    playNeteaseTrack: async () => {},
  });

  const oneBackend = createMobileOneBackend({ auth, family, store, port, relayPort, assertCurrent() {} });
  const server = createMobileHttpsServer({
    tls: generateSelfSignedCert(workDir),
    host: '127.0.0.1',
    port: 0,
    backend: { async dispatch() { return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') }; } },
    mousaOne: oneBackend,
  });
  const listening = await server.start();
  t.after(async () => { await server.close(); });
  const baseUrl = listening.baseUrl;

  const getState = async () =>
    (await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-one' } })).json();
  const postControl = (body: Record<string, unknown>) =>
    httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `ctrl-${randomUUID()}` },
      body,
    });

  // Zero volume invariant
  const volRes = await postControl({ action: 'volume_up' });
  assert.equal(volRes.status, 403);
  assert.equal(volRes.json().code, 'HOME_VOLUME_FORBIDDEN');

  // Upload synthetic lossless payload
  const payload = Buffer.alloc(64 * 1024, 0x2a);
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const upRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/temp-upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-one', 'Idempotency-Key': `up-${randomUUID()}` },
    body: {
      title: '独有母带临时流',
      artists: ['706'],
      album: '私藏',
      container: 'flac',
      durationMs: 24_000,
      sha256: payloadSha,
      byteSize: payload.byteLength,
      dataBase64: payload.toString('base64'),
    },
  });
  assert.equal(upRes.status, 200);
  const uploadId: string = upRes.json().uploadId;

  const stInit = await getState();
  const taken = (await postControl(buildStrictControlBody(stInit, 'takeover_remote'))).json().state;

  // 1. Handoff returns ok:true while player stays on old file-a -> MUST fail 503 & free grant immediately!
  fakeKeepOldTrackOnTempPlay = true;
  const badHandoff = await postControl(buildStrictControlBody(taken, 'handoff_to_home', { target: { tempUploadId: uploadId }, positionMs: 1_800 }));
  assert.equal(badHandoff.status, 503);
  assert.equal(badHandoff.json().code, 'RELAY_UNAVAILABLE');
  assert.equal(badHandoff.json().detail.reason, 'handoff_temp_track_mismatch');
  assert.equal(tempSource.activeGrantCount(), 0);
  fakeKeepOldTrackOnTempPlay = false;

  // 2. Real handoff to `one-temp:<uploadId>` succeeds & mounts active grant
  const goodHandoff = await postControl(buildStrictControlBody(taken, 'handoff_to_home', { target: { tempUploadId: uploadId }, positionMs: 1_800 }));
  assert.equal(goodHandoff.status, 200);
  const posted = goodHandoff.json().state;
  assert.equal(posted.track.tempUploadId, uploadId);
  assert.equal(posted.trackIdentityVerified, true);
  assert.equal(posted.pickupEligible, true);
  assert.equal(tempSource.activeGrantCount(), 1);

  // 3. Plain pause preserves temp identity & keeps grant alive, and play resumes cleanly
  const pausedRes = await postControl(buildStrictControlBody(posted, 'pause'));
  assert.equal(pausedRes.status, 200);
  const pausedState = pausedRes.json().state;
  assert.equal(pausedState.playbackState, 'paused');
  assert.equal(pausedState.track.tempUploadId, uploadId);
  assert.equal(pausedState.trackIdentityVerified, true);
  assert.equal(tempSource.activeGrantCount(), 1);

  const resumedRes = await postControl(buildStrictControlBody(pausedState, 'play'));
  assert.equal(resumedRes.status, 200);
  assert.equal(resumedRes.json().state.playbackState, 'playing');
  assert.equal(resumedRes.json().state.track.tempUploadId, uploadId);
  assert.equal(tempSource.activeGrantCount(), 1);

  // 4. External track switch clears tempUploadId, releases temp grant, and reflects real track A
  playback = {
    ...playback,
    state: 'playing',
    positionMs: 5_000,
    currentTrack: { id: 'file-a', title: trackA.title, artists: [...trackA.artists], album: trackA.album, durationMs: 96_000 },
  };
  const afterExtSwitch = await getState();
  assert.equal(afterExtSwitch.track.tempUploadId, null);
  assert.equal(afterExtSwitch.track.trackId, trackA.trackId);
  assert.equal(afterExtSwitch.pickupEligible, true);
  assert.equal(tempSource.activeGrantCount(), 0);

  // 5. Re-handoff temp stream -> normal return_to_headphones keeps pause-moment evidence AND releases grant
  const ho2 = (await postControl(buildStrictControlBody(afterExtSwitch, 'handoff_to_home', { target: { tempUploadId: uploadId }, positionMs: 2_200 }))).json().state;
  assert.equal(tempSource.activeGrantCount(), 1);
  const retTemp = await postControl(buildStrictControlBody(ho2, 'return_to_headphones'));
  assert.equal(retTemp.status, 200);
  const retTempJson = retTemp.json();
  assert.equal(retTempJson.relayPickup.pickupVerified, true);
  assert.equal(retTempJson.relayPickup.pausedConfirmed, true);
  assert.equal(retTempJson.relayPickup.positionVerified, true);
  assert.equal(retTempJson.relayPickup.track.tempUploadId, uploadId);
  assert.equal(retTempJson.relayPickup.trackGeneration, ho2.trackGeneration);
  assert.equal(retTempJson.relayPickup.positionMs, 2_700);
  assert.equal(tempSource.activeGrantCount(), 0);
  // Post-release state still exposes raw one-temp ID honestly without claiming pickupEligible
  assert.equal(retTempJson.state.track.tempUploadId, uploadId);
  assert.equal(retTempJson.state.trackIdentityVerified, false);
  assert.equal(retTempJson.state.pickupEligible, false);

  // 6. Mid-pause switch to another temp stream (`one-temp:other-foreign`) -> rejects 409 RELAY_REVISION_CONFLICT
  playback = { ...playback, state: 'playing', currentTrack: { id: 'file-a', title: trackA.title, artists: [...trackA.artists], album: trackA.album, durationMs: 96_000 } };
  const ho3 = (await postControl(buildStrictControlBody(await getState(), 'handoff_to_home', { target: { tempUploadId: uploadId }, positionMs: 1_000 }))).json().state;
  pauseMutation = 'switch_other_temp';
  const retOtherTemp = await postControl(buildStrictControlBody(ho3, 'return_to_headphones'));
  assert.equal(retOtherTemp.status, 409);
  assert.equal(retOtherTemp.json().code, 'RELAY_REVISION_CONFLICT');
  assert.equal(retOtherTemp.json().detail.reason, 'track_changed_during_pause');
  assert.equal(tempSource.activeGrantCount(), 0);
  pauseMutation = 'none';

  // 7. Mid-pause track clear (`currentTrack = null`) -> rejects 409 RELAY_REVISION_CONFLICT
  playback = { ...playback, state: 'playing', currentTrack: { id: 'file-a', title: trackA.title, artists: [...trackA.artists], album: trackA.album, durationMs: 96_000 } };
  const ho4 = (await postControl(buildStrictControlBody(await getState(), 'handoff_to_home', { target: { tempUploadId: uploadId }, positionMs: 1_000 }))).json().state;
  pauseMutation = 'clear_track';
  const retCleared = await postControl(buildStrictControlBody(ho4, 'return_to_headphones'));
  assert.equal(retCleared.status, 409);
  assert.equal(retCleared.json().code, 'RELAY_REVISION_CONFLICT');
  assert.equal(retCleared.json().detail.reason, 'track_cleared_during_pause');
  assert.equal(tempSource.activeGrantCount(), 0);
  pauseMutation = 'none';

  // 8. Short-TTL expiry tears down active temp grant and drops verified identity on next state read
  const shortRec = store.saveTempUpload(
    { datasetId, memberId: owner, deviceId: deviceOne, deviceEpoch: 1 },
    {
      title: '短TTL临时流',
      artists: ['706'],
      album: '',
      container: 'flac',
      durationMs: 10_000,
      sha256: payloadSha,
      bytes: payload,
      ttlMs: 120,
    },
  );
  playback = { ...playback, state: 'playing', currentTrack: { id: 'file-a', title: trackA.title, artists: [...trackA.artists], album: trackA.album, durationMs: 96_000 } };
  const hoShort = await postControl(buildStrictControlBody(await getState(), 'handoff_to_home', { target: { tempUploadId: shortRec.uploadId }, positionMs: 0 }));
  assert.equal(hoShort.status, 200);
  assert.equal(tempSource.activeGrantCount(), 1);
  await new Promise((r) => setTimeout(r, 170));
  const afterExpire = await getState();
  assert.equal(tempSource.activeGrantCount(), 0);
  assert.equal(afterExpire.trackIdentityVerified, false);
  assert.equal(afterExpire.pickupEligible, false);

  // 9. Member transfer blocks transferred device with 403 AND tears down active temp grant on observation!
  playback = { ...playback, state: 'playing', currentTrack: { id: 'file-a', title: trackA.title, artists: [...trackA.artists], album: trackA.album, durationMs: 96_000 } };
  const hoTransfer = await postControl(buildStrictControlBody(await getState(), 'handoff_to_home', { target: { tempUploadId: uploadId }, positionMs: 0 }));
  assert.equal(hoTransfer.status, 200);
  assert.equal(tempSource.activeGrantCount(), 1);
  family.transfer(deviceOne, 1, 0, owner, memberB.id);
  const transferredSelfRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-one' } });
  assert.equal(transferredSelfRes.status, 403);
  const peerAfterTransfer = (await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', { headers: { Authorization: 'Bearer tok-two' } })).json();
  assert.equal(tempSource.activeGrantCount(), 0);
  assert.equal(peerAfterTransfer.trackIdentityVerified, false);
  assert.equal(peerAfterTransfer.pickupEligible, false);
});
