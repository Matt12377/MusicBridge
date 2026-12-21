import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import {
  MOBILE_ONE_BATCH3_CONTRACT_VERSION,
  MOBILE_ONE_CONTRACT_VERSION,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import {
  buildDeterministicSyntheticEnvelope,
  createSyntheticMobileOneRelayPort,
} from '../src/main/mobile-one-relay-tapes.js';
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

test('MO-06/08/09 Batch 3 全链路：N200 接力与严格禁控音量、临时上传与撤权清理、歌词与诚实 VU 包络、按成员隔离磁带会话', async (t) => {
  const workDir = createTempDir('mb-one-batch3-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const deviceOneB = randomUUID();

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('家人B');
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-B', revoked: false },
  ]);
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  family.confirm(deviceOneB, 1, family.status(deviceOneB, 1)!.handoff!);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(deviceOneB, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const revoked = new Set<string>();
  const tokens = new Map<string, MobilePrincipal>([
    ['tok-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);

  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok) {
      const p = tokens.get(tok);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      if (revoked.has(`${p.deviceId}:${p.deviceEpoch}`)) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
      return p;
    },
    async assertCurrent(p) {
      if (revoked.has(`${p.deviceId}:${p.deviceEpoch}`)) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
    },
  };

  const trackA: MobileOneCatalogTrackRecord = {
    datasetId,
    source: 'local',
    trackId: 'local:tr-a',
    localTrackUuid: 'local:tr-a',
    sourceItemId: 'local:tr-a',
    assetId: 'asset-a',
    recordingId: 'rec:chuguang',
    versionId: 'v-a-2496',
    contentRevision: 'cr-a-1',
    fileRevision: 'fr-a-1',
    title: '初光',
    artists: ['林夏'],
    album: '初光（24-bit 母带版）',
    albumArtist: '林夏',
    editionLabel: '24-bit/96kHz FLAC',
    durationMs: 245_000,
    audio: { container: 'flac', codec: 'flac', sampleRateHz: 96000, bitsPerSample: 24, channels: 2, bitrateKbps: 2800, lossless: true, totalFrames: 23_520_000 },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: null,
    relativePath: null,
    available: true,
  };

  const trackD: MobileOneCatalogTrackRecord = {
    datasetId,
    source: 'local',
    trackId: 'local:tr-d',
    localTrackUuid: 'local:tr-d',
    sourceItemId: 'local:tr-d',
    assetId: 'asset-d',
    recordingId: 'rec:chuguang',
    versionId: 'v-d-cd',
    contentRevision: 'cr-d-1',
    fileRevision: 'fr-d-1',
    title: '初光',
    artists: ['林夏'],
    album: '初光（CD 常规版）',
    albumArtist: '林夏',
    editionLabel: '16-bit/44.1kHz FLAC',
    durationMs: 245_000,
    audio: { container: 'flac', codec: 'flac', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 920, lossless: true, totalFrames: 10_804_500 },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: null,
    relativePath: null,
    available: true,
  };

  const catalog = new Map<string, MobileOneCatalogTrackRecord>([
    [trackA.trackId, trackA],
    [trackD.trackId, trackD],
  ]);

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:1'; },
    async findTracksByIds(_ds, ids) { return ids.map((id) => catalog.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x)); },
    async findTracksByTitle() { return [...catalog.values()]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'rec:chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  const relayPort = createSyntheticMobileOneRelayPort({
    available: true,
    outputKind: 'upnp_n200',
    zoneId: 'upnp:n200-dev',
    zoneName: 'Aurender N200 (Synthetic)',
    playbackState: 'playing',
    positionMs: 83_400,
    queue: [
      {
        trackId: trackA.trackId,
        versionId: trackA.versionId,
        contentRevision: trackA.contentRevision,
        tempUploadId: null,
        title: trackA.title,
        artists: trackA.artists,
        album: trackA.album,
        durationMs: trackA.durationMs,
        source: 'local',
      },
      {
        trackId: trackD.trackId,
        versionId: trackD.versionId,
        contentRevision: trackD.contentRevision,
        tempUploadId: null,
        title: trackD.title,
        artists: trackD.artists,
        album: trackD.album,
        durationMs: trackD.durationMs,
        source: 'local',
      },
    ],
    queueIndex: 0,
  });
  relayPort.setTrackLyrics(trackA.trackId, {
    synced: true,
    lines: [
      { timeMs: 0, text: '初光穿过清晨的窗' },
      { timeMs: 82_000, text: '在空气里轻轻回响' },
    ],
    plainText: '初光穿过清晨的窗\n在空气里轻轻回响',
  });
  relayPort.setTrackEnvelope(
    trackA.trackId,
    buildDeterministicSyntheticEnvelope({ revision: 'env:tr-a:v1', durationMs: 2_000, stepMs: 100 }),
  );
  // Deliberately leave trackD WITHOUT envelope to verify honest unavailability!

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    relayPort,
    assertCurrent() {},
  });

  const tls = generateSelfSignedCert(workDir);
  const server = createMobileHttpsServer({
    tls,
    host: '127.0.0.1',
    port: 0,
    backend: {
      async dispatch() {
        return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') };
      },
    },
    mousaOne: oneBackend,
  });
  const listening = await server.start();
  t.after(async () => { await server.close(); });
  const baseUrl = listening.baseUrl;

  // 1. Capabilities backward compatibility (One 0.9.5 requires contractVersion === 'one-v1.2.0')
  const capRes = await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(capRes.status, 200);
  const cap = capRes.json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.ok(cap.supportedContractVersions.includes(MOBILE_ONE_BATCH3_CONTRACT_VERSION));
  assert.equal(cap.features.n200Relay, true);
  assert.equal(cap.features.tapeHistory, true);
  assert.equal(cap.features.relayEnvelope, true);

  // 2. Relay state enforces zero volume control (LS28 manual only)
  const stRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/state', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(stRes.status, 200);
  const st1 = stRes.json();
  assert.equal(st1.contractVersion, MOBILE_ONE_BATCH3_CONTRACT_VERSION);
  assert.equal(st1.available, true);
  assert.equal(st1.volumeControl, false);
  assert.equal(st1.volumePolicy, 'ls28_manual_only');
  assert.equal(st1.playbackState, 'playing');
  assert.equal(st1.track.trackId, trackA.trackId);
  assert.equal(st1.positionMs, 83_400);
  assert.equal(st1.hasLyrics, true);
  assert.equal(st1.envelopeAvailable, true);

  // 3. Strictly reject ANY home volume attempt (403 HOME_VOLUME_FORBIDDEN)
  for (const badBody of [
    { action: 'volume_up' },
    { action: 'set_volume', volume: 50 },
    { action: 'mute' },
    { action: 'play', volumeDb: -6 },
  ]) {
    const volRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `vol-${randomUUID()}` },
      body: badBody,
    });
    assert.equal(volRes.status, 403);
    assert.equal(volRes.json().code, 'HOME_VOLUME_FORBIDDEN');
    assert.equal(volRes.json().detail.volumePolicy, 'ls28_manual_only');
  }

  // 4. Remote takeover preserves N200 playback & saves 706 local headphone bookmark
  const takeoverKey = `tk-${randomUUID()}`;
  const takeoverRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': takeoverKey },
    body: {
      action: 'takeover_remote',
      expectedControlRevision: st1.controlRevision,
      headphoneBookmark: {
        trackId: trackD.trackId,
        versionId: trackD.versionId,
        contentRevision: trackD.contentRevision,
        title: '耳机原曲',
        positionMs: 41_200,
      },
    },
  });
  assert.equal(takeoverRes.status, 200);
  const takeover = takeoverRes.json();
  assert.equal(takeover.replayed, false);
  assert.equal(takeover.n200Interrupted, false);
  assert.equal(takeover.pauseHeadphonesRecommended, true);
  assert.equal(takeover.state.playbackState, 'playing');
  assert.equal(takeover.state.positionMs, 83_400);
  assert.equal(takeover.preservedHeadphoneResume.trackId, trackD.trackId);
  assert.equal(takeover.preservedHeadphoneResume.positionMs, 41_200);

  // Replay with same Idempotency-Key
  const replayRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': takeoverKey },
    body: {
      action: 'takeover_remote',
      expectedControlRevision: st1.controlRevision,
      headphoneBookmark: {
        trackId: trackD.trackId,
        versionId: trackD.versionId,
        contentRevision: trackD.contentRevision,
        title: '耳机原曲',
        positionMs: 41_200,
      },
    },
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.json().replayed, true);

  // Stale expectedControlRevision -> 409 RELAY_REVISION_CONFLICT
  const staleRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `stale-${randomUUID()}` },
    body: { action: 'pause', expectedControlRevision: st1.controlRevision },
  });
  assert.equal(staleRes.status, 409);
  assert.equal(staleRes.json().code, 'RELAY_REVISION_CONFLICT');

  // 5. restart_track vs next vs endOfQueuePolicy vs previous
  const restartRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `rst-${randomUUID()}` },
    body: { action: 'restart_track', expectedControlRevision: takeover.state.controlRevision },
  });
  assert.equal(restartRes.status, 200);
  assert.equal(restartRes.json().state.track.trackId, trackA.trackId);
  assert.equal(restartRes.json().state.positionMs, 0);

  const nextRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `nxt-${randomUUID()}` },
    body: { action: 'next', expectedControlRevision: restartRes.json().state.controlRevision },
  });
  assert.equal(nextRes.status, 200);
  assert.equal(nextRes.json().state.track.trackId, trackD.trackId);

  // Next at end of queue stops cleanly (endOfQueuePolicy: 'stop_no_autoplay')
  const endRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `end-${randomUUID()}` },
    body: { action: 'next', expectedControlRevision: nextRes.json().state.controlRevision },
  });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.json().state.playbackState, 'stopped');

  const prevRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `prv-${randomUUID()}` },
    body: { action: 'previous', expectedControlRevision: endRes.json().state.controlRevision },
  });
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.json().state.track.trackId, trackA.trackId);

  // 6. One-exclusive temporary upload (>300 KiB to prove >256 KiB cap) + SHA-256 check + handoff_to_home + Member B isolation
  const tempBytes = Buffer.alloc(320 * 1024, 0x5a);
  const tempSha = createHash('sha256').update(tempBytes).digest('hex');

  const badShaRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/temp-upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `bad-up-${randomUUID()}` },
    body: {
      title: '随身试听小样',
      artists: ['独立作者'],
      container: 'flac',
      durationMs: 120_000,
      sha256: '0'.repeat(64),
      byteSize: tempBytes.byteLength,
      dataBase64: tempBytes.toString('base64'),
    },
  });
  assert.equal(badShaRes.status, 400);
  assert.equal(badShaRes.json().code, 'RECEIPT_VERIFICATION_FAILED');

  const upRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/temp-upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `up-${randomUUID()}` },
    body: {
      title: '随身试听小样',
      artists: ['独立作者'],
      album: '706 独占',
      container: 'flac',
      durationMs: 120_000,
      sha256: tempSha,
      byteSize: tempBytes.byteLength,
      dataBase64: tempBytes.toString('base64'),
    },
  });
  assert.equal(upRes.status, 200);
  const uploadId: string = upRes.json().uploadId;
  assert.equal(upRes.json().sha256, tempSha);
  assert.equal(catalog.size, 2); // Never enters formal catalog!

  // Member B cannot handoff or delete Member A's tempUploadId
  const bHandoff = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-b', 'Idempotency-Key': `bh-${randomUUID()}` },
    body: { action: 'handoff_to_home', target: { tempUploadId: uploadId }, positionMs: 5_000 },
  });
  assert.equal(bHandoff.status, 404);
  assert.equal(bHandoff.json().code, 'RELAY_UPLOAD_NOT_FOUND');

  const bDelUp = await httpsRequest(baseUrl, `/mobile/v1/one/relay/temp-upload/${encodeURIComponent(uploadId)}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer tok-b' },
  });
  assert.equal(bDelUp.status, 404);
  assert.equal(bDelUp.json().code, 'RELAY_UPLOAD_NOT_FOUND');

  // Member A hands off temp upload to N200 at 15_500 ms
  const handoffRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ho-${randomUUID()}` },
    body: {
      action: 'handoff_to_home',
      expectedControlRevision: prevRes.json().state.controlRevision,
      target: { tempUploadId: uploadId },
      positionMs: 15_500,
    },
  });
  assert.equal(handoffRes.status, 200);
  assert.equal(handoffRes.json().state.track.source, 'temp_one_upload');
  assert.equal(handoffRes.json().state.track.tempUploadId, uploadId);
  assert.equal(handoffRes.json().state.positionMs, 15_500);
  assert.equal(handoffRes.json().state.playbackState, 'playing');

  // 7. Return to headphones pauses N200, captures GetPositionInfo(), AND preserves original 706 bookmark!
  const retRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ret-${randomUUID()}` },
    body: { action: 'return_to_headphones', expectedControlRevision: handoffRes.json().state.controlRevision },
  });
  assert.equal(retRes.status, 200);
  const ret = retRes.json();
  assert.equal(ret.state.playbackState, 'paused');
  assert.equal(ret.relayPickup.pausedConfirmed, true);
  assert.equal(ret.relayPickup.positionSource, 'upnp_get_position_info');
  assert.equal(ret.relayPickup.positionMs, 15_500);
  assert.equal(ret.relayPickup.track.tempUploadId, uploadId);
  // Original headphone resume (trackD @ 41_200 ms) is preserved intact!
  assert.equal(ret.preservedHeadphoneResume.trackId, trackD.trackId);
  assert.equal(ret.preservedHeadphoneResume.positionMs, 41_200);

  // Member A deletes temp upload cleanly
  const savedTempBefore = store.getTempUpload(
    { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
    uploadId,
  );
  assert.ok(savedTempBefore && existsSync(savedTempBefore.filePath));
  const delUp = await httpsRequest(baseUrl, `/mobile/v1/one/relay/temp-upload/${encodeURIComponent(uploadId)}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(delUp.status, 200);
  assert.equal(delUp.json().deleted, true);
  assert.equal(existsSync(savedTempBefore.filePath), false);

  // 8. MO-08 Home Lyrics & Precomputed VU Envelope (available vs honest unavailable)
  relayPort.injectState({
    track: {
      trackId: trackA.trackId,
      versionId: trackA.versionId,
      contentRevision: trackA.contentRevision,
      tempUploadId: null,
      title: trackA.title,
      artists: trackA.artists,
      album: trackA.album,
      durationMs: trackA.durationMs,
      source: 'local',
    },
    playbackState: 'playing',
    positionMs: 1000,
  });

  const lyrRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/lyrics', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(lyrRes.status, 200);
  assert.equal(lyrRes.json().available, true);
  assert.equal(lyrRes.json().synced, true);
  assert.equal(lyrRes.json().lines.length, 2);

  const envPage1 = await httpsRequest(baseUrl, '/mobile/v1/one/relay/envelope?fromMs=0&limit=5', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(envPage1.status, 200);
  assert.equal(envPage1.json().available, true);
  assert.equal(envPage1.json().timebase, 'track_ms');
  assert.equal(envPage1.json().frames.length, 5);
  assert.equal(envPage1.json().nextFromMs, 500);

  const envPage2 = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(trackA.trackId)}/envelope?fromMs=500&limit=5`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(envPage2.status, 200);
  assert.equal(envPage2.json().frames[0].timeMs, 500);

  // Uncomputed trackD MUST honestly report available: false with empty frames (never fabricate!)
  const envMissing = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(trackD.trackId)}/envelope?fromMs=0&limit=10`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(envMissing.status, 200);
  assert.equal(envMissing.json().available, false);
  assert.equal(envMissing.json().unavailableReason, 'not_computed');
  assert.deepEqual(envMissing.json().frames, []);

  // 9. MO-09 Per-Member Tape Sessions & Daily Box History
  const makeSessionTrack = (pos: number, t: MobileOneCatalogTrackRecord) => ({
    position: pos,
    trackId: t.trackId,
    versionId: t.versionId,
    contentRevision: t.contentRevision,
    title: t.title,
    artists: t.artists,
    album: t.album,
    durationMs: t.durationMs,
    side: 'A' as const,
  });

  const s1Res = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ts1-${randomUUID()}` },
    body: {
      kind: 'cassette_shelf',
      title: '深夜独听',
      listenedAtMs: 1_766_100_000_000,
      tapeLengthMinutes: 60,
      shellStyle: 'smoky-amber',
      tracks: [makeSessionTrack(1, trackA)],
    },
  });
  assert.equal(s1Res.status, 200);
  const s1 = s1Res.json().session;

  // Duplicate title on another listen MUST NOT merge!
  const s2Res = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ts2-${randomUUID()}` },
    body: {
      kind: 'cassette_shelf',
      title: '深夜独听',
      listenedAtMs: 1_766_200_000_000,
      tapeLengthMinutes: 60,
      shellStyle: 'clear-chrome',
      tracks: [makeSessionTrack(1, trackD)],
    },
  });
  assert.equal(s2Res.status, 200);
  const s2 = s2Res.json().session;
  assert.notEqual(s1.sessionId, s2.sessionId);

  const s3Res = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ts3-${randomUUID()}` },
    body: {
      kind: 'daily_box',
      title: '每日一盒 · 12月20日',
      dateKey: '2026-12-20',
      listenedAtMs: 1_766_250_000_000,
      tracks: [makeSessionTrack(1, trackA), makeSessionTrack(2, trackD)],
    },
  });
  assert.equal(s3Res.status, 200);

  // Ordered listenedAtMs DESC & duplicate titles both present
  const listA = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(listA.status, 200);
  assert.equal(listA.json().total, 3);
  assert.equal(listA.json().items[0].kind, 'daily_box');
  assert.equal(listA.json().items[1].sessionId, s2.sessionId);
  assert.equal(listA.json().items[2].sessionId, s1.sessionId);

  // Filter by kind & dateKey
  const dailyFiltered = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions?kind=daily_box&dateKey=2026-12-20', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(dailyFiltered.status, 200);
  assert.equal(dailyFiltered.json().total, 1);

  // Stale expectedRevision -> 409 TAPE_SESSION_CONFLICT
  const conflictSess = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `tsc-${randomUUID()}` },
    body: {
      sessionId: s1.sessionId,
      kind: 'cassette_shelf',
      title: '深夜独听',
      listenedAtMs: 1_766_100_000_000,
      expectedRevision: 'tsr:999:stale',
      tracks: [makeSessionTrack(1, trackA)],
    },
  });
  assert.equal(conflictSess.status, 409);
  assert.equal(conflictSess.json().code, 'TAPE_SESSION_CONFLICT');

  // Member B isolation: sees 0 sessions and cannot delete Member A's session
  const listB = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    headers: { Authorization: 'Bearer tok-b' },
  });
  assert.equal(listB.status, 200);
  assert.equal(listB.json().total, 0);

  const bDelSess = await httpsRequest(baseUrl, `/mobile/v1/one/tapes/sessions/${encodeURIComponent(s1.sessionId)}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer tok-b' },
  });
  assert.equal(bDelSess.status, 404);
  assert.equal(bDelSess.json().code, 'TAPE_SESSION_NOT_FOUND');

  // Member A deletes own session
  const aDelSess = await httpsRequest(baseUrl, `/mobile/v1/one/tapes/sessions/${encodeURIComponent(s1.sessionId)}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(aDelSess.status, 200);
  assert.equal(aDelSess.json().deleted, true);

  // Revoke purges device bookmark & temp uploads cleanly
  oneBackend.onDeviceRevoked(datasetId, deviceOneA, 1);
  assert.equal(
    store.getRelayBookmark({ datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 }),
    null,
  );
});
