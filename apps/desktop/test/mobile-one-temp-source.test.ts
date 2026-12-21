import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { createDesktopZeroVolumeRelayPort } from '../src/main/mobile-one-relay-tapes.js';
import { OneTempRelaySourceServer } from '../src/main/mobile-one-temp-source.js';
import { OneEnvelopeCacheService } from '../../../packages/bridge-core/src/mobile/one-envelope-service.js';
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
      { hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method: options.method ?? 'GET', headers, rejectUnauthorized: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, json: () => JSON.parse(raw.toString('utf8')) });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function httpFetch(
  targetUrl: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer }> {
  return new Promise((resolve, reject) => {
    const url = new URL(targetUrl);
    const req = http.request(
      { hostname: url.hostname, port: url.port, path: url.pathname, method: options.method ?? 'GET', headers: options.headers ?? {}, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function makeStereoWav(durationSec: number, leftAmp: number, rightAmp: number): Buffer {
  const sr = 44100;
  const n = Math.round(sr * durationSec);
  const buf = Buffer.alloc(44 + n * 4);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + n * 4, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    const phase = (2 * Math.PI * 1000 * i) / sr;
    buf.writeInt16LE(Math.round(Math.sin(phase) * leftAmp * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(Math.sin(phase) * rightAmp * 32767), 44 + i * 4 + 2);
  }
  return buf;
}

test('MO-06/08 桌面收尾：tempUploadId 范围读取临时音源（合成接收者、停止/到期/撤权/换成员失效）与桌面零音量真实 VU 包络让位播放', async (t) => {
  const workDir = createTempDir('mb-one-temp-src-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(libDir, { recursive: true });
  writeFileSync(path.join(libDir, 'stereo-vu.wav'), makeStereoWav(0.5, 0.5, 0.08));

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const deviceOneC = randomUUID();
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('家人B');
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: deviceOneC, deviceEpoch: 1, deviceName: 'ZX706-C', revoked: false },
  ]);
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(deviceOneC, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const revoked = new Set<string>();
  const principals = new Map<string, MobilePrincipal>([
    ['tok-a', {
      serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1,
      accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }],
    ['tok-c', {
      serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneC, deviceEpoch: 1, generation: 1,
      accessTokenHash: 'hc', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
    }],
  ]);

  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok) {
      const p = principals.get(tok);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      if (revoked.has(`${p.deviceId}:${p.deviceEpoch}`)) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
      return p;
    },
    async assertCurrent(p) {
      if (revoked.has(`${p.deviceId}:${p.deviceEpoch}`)) throw new MobileServiceError(403, 'RESOURCE_REVOKED');
    },
  };

  const vuTrack: MobileOneCatalogTrackRecord = {
    datasetId,
    source: 'local',
    trackId: 'local:vu-1',
    localTrackUuid: 'local:vu-1',
    sourceItemId: 'local:vu-1',
    assetId: 'asset-vu-1',
    recordingId: 'rec:vu-1',
    versionId: 'lv:vu-1',
    contentRevision: 'lc:vu-1',
    fileRevision: 'fr:vu-1',
    title: '立体声校准音',
    artists: ['测试'],
    album: '校准',
    albumArtist: '测试',
    editionLabel: '16-bit/44.1kHz WAV',
    durationMs: 500,
    audio: { container: 'wav', codec: 'pcm', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 1411, lossless: true, totalFrames: 22050 },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: libDir,
    relativePath: 'stereo-vu.wav',
    available: true,
  };

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:1'; },
    async findTracksByIds(_ds, ids) { return ids.includes(vuTrack.trackId) ? [vuTrack] : []; },
    async findTracksByTitle() { return [vuTrack]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] }; },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const tempSource = new OneTempRelaySourceServer({
    host: '127.0.0.1',
    port: 0,
    onExpired: () => store.purgeExpiredTempUploads(),
  });
  t.after(async () => { await tempSource.close(); });

  let synthPlaying = true;
  let lastReceivedUrl: string | null = null;
  let activeTempTrack: { id: string; title: string; artists: string[]; album: string; durationMs: number | null } | null = null;
  const getLastUrl = (): string | null => lastReceivedUrl;
  const envelopeService = new OneEnvelopeCacheService({
    store,
    isPlaybackBusy: () => synthPlaying,
    yieldRetryMs: 25,
  });
  t.after(() => envelopeService.close());

  const relayPort = createDesktopZeroVolumeRelayPort({
    async getPlaybackState() {
      return {
        state: synthPlaying ? 'playing' : 'paused',
        queue: { items: [], index: 0, hasNext: false, hasPrevious: false },
        currentTrack: activeTempTrack ?? { id: vuTrack.trackId, title: vuTrack.title, artists: vuTrack.artists, album: vuTrack.album, durationMs: 500 },
        positionMs: 120,
        selectedZoneId: 'upnp:synthetic-receiver',
        canNext: false,
        canPrevious: false,
        canStop: true,
        canPause: true,
        canResume: true,
      } as any;
    },
    async getAudioEngineSnapshot() {
      return {
        engineAvailable: true,
        engineVersion: 'dev',
        activePresetId: null,
        config: {} as any,
        presets: [],
        devicePresetBindings: {},
        coreAudioDevices: [],
        upnpDevices: [],
        telemetry: {
          backend: 'upnp',
          zoneId: 'upnp:synthetic-receiver',
          deviceName: 'Synthetic Receiver (Zero Audio)',
          state: synthPlaying ? 'playing' : 'paused',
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
        loudnessStatus: { totalTracks: 1, analyzedTracks: 0, pendingTracks: 0, albumCount: 1, scanning: false, currentTrackTitle: null },
      };
    },
    async pause() { synthPlaying = false; },
    async resume() { synthPlaying = true; },
    async next() {},
    async previous() {},
    async seek() {},
    async playLocalTrack() { activeTempTrack = null; synthPlaying = true; return { ok: true, message: 'ok' }; },
    async playNeteaseTrack() { activeTempTrack = null; synthPlaying = true; },
    tempSource,
    async playTempRelayUrl(input) {
      lastReceivedUrl = input.url;
      activeTempTrack = {
        id: `one-temp:${input.upload.uploadId}`,
        title: input.upload.title,
        artists: [...input.upload.artists],
        album: input.upload.album,
        durationMs: input.upload.durationMs,
      };
      synthPlaying = true;
      return { ok: true };
    },
    assertDeviceStillBound: (scope) =>
      family.hasLiveDevice(scope.deviceId, scope.deviceEpoch) && family.lookup(scope.deviceId, scope.deviceEpoch) === scope.memberId,
    envelopeService,
    async resolveEnvelopeTrack(_ds, tid) {
      if (tid !== vuTrack.trackId) return null;
      return {
        datasetId,
        trackId: vuTrack.trackId,
        versionId: vuTrack.versionId,
        contentRevision: vuTrack.contentRevision,
        fileRevision: vuTrack.fileRevision!,
        sourceRootPath: vuTrack.sourceRootPath!,
        relativePath: vuTrack.relativePath!,
        durationMs: vuTrack.durationMs,
      };
    },
  });

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    relayPort,
    assertCurrent() {},
  });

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

  // 1. Upload 256 KiB payload and handoff to synthetic receiver
  const payloadBytes = Buffer.alloc(256 * 1024);
  for (let i = 0; i < payloadBytes.byteLength; i++) payloadBytes[i] = (i * 31) & 0xff;
  const payloadSha = createHash('sha256').update(payloadBytes).digest('hex');

  const upRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/temp-upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `up-${randomUUID()}` },
    body: {
      title: '独有临时无损',
      artists: ['706'],
      container: 'flac',
      durationMs: 60_000,
      sha256: payloadSha,
      byteSize: payloadBytes.byteLength,
      dataBase64: payloadBytes.toString('base64'),
    },
  });
  assert.equal(upRes.status, 200);
  const uploadId: string = upRes.json().uploadId;

  const ho1 = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ho1-${randomUUID()}` },
    body: { action: 'handoff_to_home', target: { tempUploadId: uploadId }, positionMs: 0 },
  });
  assert.equal(ho1.status, 200);
  const receivedUrl = getLastUrl();
  assert.ok(receivedUrl && receivedUrl.startsWith('http://127.0.0.1:'));
  assert.equal(tempSource.activeGrantCount(), 1);

  // Synthetic receiver verifies HEAD + Range 206 + exact SHA-256 + 416 out-of-bounds
  const headRes = await httpFetch(receivedUrl, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers['accept-ranges'], 'bytes');
  assert.equal(headRes.headers['content-type'], 'audio/flac');
  assert.equal(headRes.headers['content-length'], String(payloadBytes.byteLength));

  const r1 = await httpFetch(receivedUrl, { headers: { Range: 'bytes=0-65535' } });
  const r2 = await httpFetch(receivedUrl, { headers: { Range: 'bytes=65536-' } });
  assert.equal(r1.status, 206);
  assert.equal(r2.status, 206);
  assert.equal(r1.headers['content-range'], `bytes 0-65535/${payloadBytes.byteLength}`);
  assert.equal(r2.headers['content-range'], `bytes 65536-${payloadBytes.byteLength - 1}/${payloadBytes.byteLength}`);
  const assembled = Buffer.concat([r1.raw, r2.raw]);
  assert.equal(assembled.byteLength, payloadBytes.byteLength);
  assert.equal(createHash('sha256').update(assembled).digest('hex'), payloadSha);

  const rBad = await httpFetch(receivedUrl, { headers: { Range: 'bytes=999999-' } });
  assert.equal(rBad.status, 416);
  assert.equal(rBad.headers['content-range'], `bytes */${payloadBytes.byteLength}`);

  // 2. Stop / return_to_headphones releases temporary HTTP grant immediately -> 410 Gone
  const retRes = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ret-${randomUUID()}` },
    body: { action: 'return_to_headphones' },
  });
  assert.equal(retRes.status, 200);
  assert.equal(tempSource.activeGrantCount(), 0);
  const afterStop = await httpFetch(receivedUrl);
  assert.equal(afterStop.status, 410);

  // 3. Desktop Zero-Volume VU Envelope: honest not_computed while playing (yields!), then real L/R dBFS when paused!
  synthPlaying = true;
  const envBusy = (await httpsRequest(baseUrl, `/mobile/v1/one/tracks/${encodeURIComponent(vuTrack.trackId)}/envelope`, {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(envBusy.available, false);
  assert.equal(envBusy.unavailableReason, 'not_computed');
  assert.deepEqual(envBusy.frames, []);

  await new Promise((r) => setTimeout(r, 70));
  assert.ok(envelopeService.stats().yieldedCount >= 1);
  assert.equal(envelopeService.stats().computedCount, 0);

  // Pause playback -> background decoder runs and populates real stereo envelope!
  synthPlaying = false;
  envelopeService.notifyPlaybackIdle();
  await envelopeService.drainForTest(5_000);
  const envReady = (await httpsRequest(baseUrl, `/mobile/v1/one/tracks/${encodeURIComponent(vuTrack.trackId)}/envelope`, {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(envReady.available, true);
  assert.equal(envReady.outputPoint, 'pre_dac_pcm');
  assert.ok(envReady.frames.length >= 4);
  assert.ok(envReady.frames[2].leftDbfs - envReady.frames[2].rightDbfs > 12);

  // 4. Member transfer invalidation: re-handoff then transfer deviceOneA to memberB -> receiver gets 403 & grant torn down!
  const ho2 = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ho2-${randomUUID()}` },
    body: { action: 'handoff_to_home', target: { tempUploadId: uploadId }, positionMs: 0 },
  });
  assert.equal(ho2.status, 200);
  const transferUrl = getLastUrl()!;
  family.transfer(deviceOneA, 1, 0, owner, memberB.id);
  const afterTransfer = await httpFetch(transferUrl);
  assert.equal(afterTransfer.status, 403);
  assert.equal(tempSource.activeGrantCount(), 0);

  // 5. Device revoke invalidation on deviceOneC: tears down active temp stream AND purges file from disk!
  const upC = await httpsRequest(baseUrl, '/mobile/v1/one/relay/temp-upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-c', 'Idempotency-Key': `upc-${randomUUID()}` },
    body: {
      title: '撤权清理测试',
      artists: ['706'],
      container: 'flac',
      durationMs: 60_000,
      sha256: payloadSha,
      byteSize: payloadBytes.byteLength,
      dataBase64: payloadBytes.toString('base64'),
    },
  });
  assert.equal(upC.status, 200);
  const uploadIdC: string = upC.json().uploadId;

  const ho3 = await httpsRequest(baseUrl, '/mobile/v1/one/relay/control', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-c', 'Idempotency-Key': `ho3-${randomUUID()}` },
    body: { action: 'handoff_to_home', target: { tempUploadId: uploadIdC }, positionMs: 0 },
  });
  assert.equal(ho3.status, 200);
  const revokeUrl = lastReceivedUrl!;
  const tempRecBefore = store.getTempUpload({ datasetId, memberId: owner, deviceId: deviceOneC, deviceEpoch: 1 }, uploadIdC);
  assert.ok(tempRecBefore && existsSync(tempRecBefore.filePath));
  revoked.add(`${deviceOneC}:1`);
  oneBackend.onDeviceRevoked(datasetId, deviceOneC, 1);
  assert.equal(tempSource.activeGrantCount(), 0);
  assert.equal(existsSync(tempRecBefore.filePath), false);
  const afterRevoke = await httpFetch(revokeUrl);
  assert.equal(afterRevoke.status, 410);

  // 6. TTL expiry auto-releases stream -> 410 Gone
  const shortUpload = store.saveTempUpload(
    { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 2 },
    {
      title: '短TTL',
      artists: ['706'],
      album: '',
      container: 'flac',
      durationMs: 1000,
      sha256: payloadSha,
      bytes: payloadBytes,
      ttlMs: 80,
    },
  );
  const shortIssued = await tempSource.issueStream({
    scope: { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 2 },
    upload: shortUpload,
  });
  assert.equal((await httpFetch(shortIssued.url, { method: 'HEAD' })).status, 200);
  await new Promise((r) => setTimeout(r, 130));
  assert.equal((await httpFetch(shortIssued.url, { method: 'HEAD' })).status, 410);
});
