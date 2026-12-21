import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import {
  MOBILE_ONE_CONTRACT_VERSION,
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

function makeTinyFlac(seedByte: number): Buffer {
  const buf = Buffer.alloc(1024, seedByte);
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

test('MO-04 大库同步成本（500 首多版收件箱）：轻量分页防反复全量扫描、O(1) 单条回执、批量回执、同名选版与未绑定/撤权/游标过期控制', async (t) => {
  const workDir = createTempDir('mb-one-sync-cost-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(libDir, { recursive: true });

  // Single shared valid FLAC fixture reused by relativePath per track (1 KiB each -> fast disk setup)
  const sharedFlac = makeTinyFlac(0x42);
  const sharedFlacSha = createHash('sha256').update(sharedFlac).digest('hex');
  writeFileSync(path.join(libDir, 'track.flac'), sharedFlac);

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOneA = randomUUID();
  const deviceOneB = randomUUID();
  const deviceUnbound = randomUUID();

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('家人B');
  family.inventory([
    { deviceId: deviceOneA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: deviceOneB, deviceEpoch: 1, deviceName: 'ZX706-B', revoked: false },
    { deviceId: deviceUnbound, deviceEpoch: 1, deviceName: 'ZX706-Unbound', revoked: false },
  ]);
  family.transfer(deviceOneB, 1, 0, owner, memberB.id);
  family.confirm(deviceOneB, 1, family.status(deviceOneB, 1)!.handoff!);
  // Leave deviceUnbound UNBOUND! Wait: inventory defaults new devices to owner unless unbound — check family.status!
  // Actually let's check via family.transfer without confirm so deviceUnbound is pendingTransfer (unbound for business routes!)
  family.transfer(deviceUnbound, 1, 0, owner, memberB.id);

  const revoked = new Set<string>();
  const principals = new Map<string, MobilePrincipal>([
    ['tok-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-unbound', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceUnbound, deviceEpoch: 1, generation: 1, accessTokenHash: 'hu', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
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

  // Build 495 single-edition local hearted tracks + 5 same-title multi-edition ambiguous pairs = 500 inbox entries
  const catalogByTrackId = new Map<string, MobileOneCatalogTrackRecord>();
  const catalogByRecId = new Map<string, MobileOneCatalogTrackRecord[]>();
  const ownerHearts = new Map<string, MousaHeartPlaylistEntry>();
  const baseTime = 1_797_700_000_000;

  const addCatalogTrack = (i: number, recId: string, suffix: string): MobileOneCatalogTrackRecord => {
    const trackId = `local:t-${String(i).padStart(4, '0')}-${suffix}`;
    const ver = `lv:${String(i).padStart(4, '0')}-${suffix}`;
    const rev = `lc:${String(i).padStart(4, '0')}-${suffix}`;
    const rec: MobileOneCatalogTrackRecord = {
      datasetId,
      source: 'local',
      trackId,
      localTrackUuid: trackId,
      sourceItemId: trackId,
      assetId: `asset-${i}-${suffix}`,
      recordingId: recId,
      versionId: ver,
      contentRevision: rev,
      fileRevision: '1',
      title: `合成曲目 ${i}`,
      artists: ['大库测试艺人'],
      album: `大库专辑 ${suffix}`,
      albumArtist: '大库测试艺人',
      editionLabel: suffix === 'a' ? '24-bit/96kHz FLAC' : '16-bit/44.1kHz FLAC',
      durationMs: 180_000,
      audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 900, lossless: true, totalFrames: 44100 },
      isCueSegment: false,
      cueRange: null,
      sourceRootPath: libDir,
      relativePath: 'track.flac',
      available: true,
    };
    catalogByTrackId.set(trackId, rec);
    const list = catalogByRecId.get(recId) ?? [];
    list.push(rec);
    catalogByRecId.set(recId, list);
    return rec;
  };

  const singleTracks: MobileOneCatalogTrackRecord[] = [];
  const ambiguousFirstTracks: MobileOneCatalogTrackRecord[] = [];

  for (let i = 1; i <= 495; i++) {
    const recId = `rec:solo-${String(i).padStart(4, '0')}`;
    const tr = addCatalogTrack(i, recId, 'a');
    singleTracks.push(tr);
    ownerHearts.set(recId, {
      recording: {
        recordingId: recId, workKey: recId, title: tr.title, artists: tr.artists, album: tr.album,
        durationMs: 180_000, versionMarkers: [], language: 'zh',
        sources: [{ sourceKind: 'local', sourceEntityId: tr.trackId, playable: true }],
      },
      sources: [{ sourceKind: 'local', sourceEntityId: tr.trackId, likedAt: baseTime + i, firstObservedAt: baseTime + i }],
      firstObservedAt: baseTime + i,
      updatedAt: baseTime + i,
    });
  }
  for (let j = 1; j <= 5; j++) {
    const recId = `rec:amb-${j}`;
    const trA = addCatalogTrack(500 + j, recId, 'a');
    const trB = addCatalogTrack(500 + j, recId, 'b');
    ambiguousFirstTracks.push(trA);
    ownerHearts.set(recId, {
      recording: {
        recordingId: recId, workKey: recId, title: trA.title, artists: trA.artists, album: trA.album,
        durationMs: 180_000, versionMarkers: [], language: 'zh',
        sources: [
          { sourceKind: 'local', sourceEntityId: trA.trackId, playable: true },
          { sourceKind: 'local', sourceEntityId: trB.trackId, playable: true },
        ],
      },
      sources: [{ sourceKind: 'local', sourceEntityId: trA.trackId, likedAt: baseTime + 500 + j, firstObservedAt: baseTime + 500 + j }],
      firstObservedAt: baseTime + 500 + j,
      updatedAt: baseTime + 500 + j,
    });
  }

  // Exact query instrumentation counters
  const stats = {
    listMemberHearts: 0,
    findTracksByRecordingIds: 0,
    totalRecordingIdsQueried: 0,
    findTracksByIds: 0,
    totalTrackIdsQueried: 0,
    getLoudness: 0,
  };
  const resetStats = () => {
    stats.listMemberHearts = 0;
    stats.findTracksByRecordingIds = 0;
    stats.totalRecordingIdsQueried = 0;
    stats.findTracksByIds = 0;
    stats.totalTrackIdsQueried = 0;
    stats.getLoudness = 0;
  };

  let libRev = '1';
  const port: MobileOnePort = {
    async getLibraryRevision() { return libRev; },
    async findTracksByIds(_ds, ids) {
      stats.findTracksByIds += 1;
      stats.totalTrackIdsQueried += ids.length;
      return ids.map((id) => catalogByTrackId.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x));
    },
    async findTracksByTitle() { return []; },
    async findTracksByRecordingIds(_ds, recIds) {
      stats.findTracksByRecordingIds += 1;
      stats.totalRecordingIdsQueried += recIds.length;
      const map = new Map<string, MobileOneCatalogTrackRecord[]>();
      for (const r of recIds) map.set(r, catalogByRecId.get(r) ?? []);
      return map;
    },
    async getLoudness() {
      stats.getLoudness += 1;
      return { found: true, integratedLufs: -14.0, truePeakDbtp: -1.0 };
    },
    async listMemberHearts(memberId) {
      stats.listMemberHearts += 1;
      return memberId === owner ? [...ownerHearts.values()] : [];
    },
    async setMemberHeart() {
      return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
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

  // 1. Capabilities backward compatibility + discoverable sync-cost feature flags
  const cap = (await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', { headers: { Authorization: 'Bearer tok-a' } })).json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.equal(cap.features.inboxReceiptsBatch, true);
  assert.equal(cap.features.inboxLightweightMode, true);

  // 2. Paginate ALL 500 items across 5 pages (`limit=100&detail=light`) starting from a cold snapshot
  libRev = '2';
  resetStats();
  const tPageStart = performance.now();
  let cursor: string | null = null;
  let pages = 0;
  let ambiguousSeen = 0;
  const seenIds = new Set<string>();
  let page1CursorForExpiry: string | null = null;

  do {
    const qs = cursor ? `?limit=100&detail=light&cursor=${encodeURIComponent(cursor)}` : '?limit=100&detail=light';
    const res = await httpsRequest(baseUrl, `/mobile/v1/one/inbox${qs}`, { headers: { Authorization: 'Bearer tok-a' } });
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body.totalItems, 500);
    for (const item of body.items) {
      seenIds.add(item.itemId);
      if (item.resolutionState === 'edition_selection_required') {
        ambiguousSeen += 1;
        assert.equal(item.candidates.length, 2);
      }
    }
    if (pages === 0) page1CursorForExpiry = body.nextCursor;
    cursor = body.nextCursor;
    pages += 1;
  } while (cursor);
  const lightPagingMs = Math.round(performance.now() - tPageStart);

  assert.equal(pages, 5);
  assert.equal(seenIds.size, 500);
  assert.equal(ambiguousSeen, 5);
  // Fingerprint-validated snapshot cache ensures `findTracksByRecordingIds` ran ONLY ONCE across all 5 pages!
  assert.equal(stats.findTracksByRecordingIds, 1);
  assert.equal(stats.getLoudness, 0);

  // 2b. Legacy default (`detail=full`) remains 100% backward compatible and only loads loudness for the 20 page items!
  resetStats();
  const fullPageRes = await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=20', { headers: { Authorization: 'Bearer tok-a' } });
  assert.equal(fullPageRes.status, 200);
  const fullPageJson = fullPageRes.json();
  assert.equal(fullPageJson.items.length, 20);
  const readyOnPage = fullPageJson.items.filter((i: any) => i.resolutionState === 'resolved_original').length;
  assert.equal(readyOnPage, 15);
  assert.equal(stats.findTracksByRecordingIds, 0, 'warm snapshot cache reuses skeleton across full/light pages');
  assert.equal(stats.getLoudness, readyOnPage, 'loudness queried strictly for resolved_original items on the requested page');

  // 3. External heart mutation between page 1 and page 2 MUST STILL immediately invalidate cursor with 409 INBOX_CURSOR_EXPIRED!
  const removedHeart = ownerHearts.get('rec:solo-0001')!;
  ownerHearts.delete('rec:solo-0001');
  const expiredRes = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/inbox?limit=100&detail=light&cursor=${encodeURIComponent(page1CursorForExpiry!)}`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(expiredRes.status, 409);
  assert.equal(expiredRes.json().code, 'INBOX_CURSOR_EXPIRED');
  ownerHearts.set('rec:solo-0001', removedHeart);

  // 4. Add 100 manual_send items to test O(1) single receipts & 100-item batch receipts with ZERO full-library scans!
  const manualBatch = singleTracks.slice(0, 100);
  for (const tr of manualBatch) {
    store.addRetention(
      { datasetId, memberId: owner, deviceId: deviceOneA, deviceEpoch: 1 },
      {
        itemId: oneEditionItemId(tr.versionId),
        recordingId: tr.recordingId,
        trackId: tr.trackId,
        versionId: tr.versionId,
        contentRevision: tr.contentRevision,
        reasonKind: 'manual_send',
        reasonRefId: 'bench-send-1',
      },
    );
  }

  // 4a. Single receipt via existing `POST /mobile/v1/one/inbox/receipts` -> ZERO full-inbox scans!
  resetStats();
  for (const tr of manualBatch.slice(0, 10)) {
    const r = await httpsRequest(baseUrl, '/mobile/v1/one/inbox/receipts', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `sr-${randomUUID()}` },
      body: {
        itemId: oneEditionItemId(tr.versionId),
        trackId: tr.trackId,
        versionId: tr.versionId,
        contentRevision: tr.contentRevision,
        state: 'verified_playable',
        receivedBytes: sharedFlac.byteLength,
        verifiedSha256: sharedFlacSha,
        verifiedTotalFrames: 44100,
        devicePlayable: true,
      },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json().receipt.state, 'verified_playable');
  }
  assert.equal(stats.findTracksByRecordingIds, 0);
  assert.equal(stats.listMemberHearts, 0);
  assert.equal(stats.findTracksByIds, 10);
  assert.equal(stats.totalTrackIdsQueried, 10);

  // 4b. 100-item batch receipt via `POST /mobile/v1/one/inbox/receipts/batch`:
  // 98 valid + 1 bad SHA-256 + 1 unselected ambiguous edition -> 1 HTTPS call, 1 batched findTracksByIds!
  resetStats();
  const batchKey = `br-${randomUUID()}`;
  const batchItems = [
    ...manualBatch.slice(0, 98).map((tr) => ({
      itemId: oneEditionItemId(tr.versionId),
      trackId: tr.trackId,
      versionId: tr.versionId,
      contentRevision: tr.contentRevision,
      state: 'verified_playable' as const,
      receivedBytes: sharedFlac.byteLength,
      verifiedSha256: sharedFlacSha,
      verifiedTotalFrames: 44100,
      devicePlayable: true,
    })),
    {
      itemId: oneEditionItemId(manualBatch[98]!.versionId),
      trackId: manualBatch[98]!.trackId,
      versionId: manualBatch[98]!.versionId,
      contentRevision: manualBatch[98]!.contentRevision,
      state: 'verified_playable' as const,
      receivedBytes: sharedFlac.byteLength,
      verifiedSha256: '0'.repeat(64), // deliberate SHA mismatch
      devicePlayable: true,
    },
    {
      // Unselected ambiguous edition MUST NOT bypass edition choice!
      itemId: oneEditionItemId(ambiguousFirstTracks[0]!.versionId),
      trackId: ambiguousFirstTracks[0]!.trackId,
      versionId: ambiguousFirstTracks[0]!.versionId,
      contentRevision: ambiguousFirstTracks[0]!.contentRevision,
      state: 'verified_playable' as const,
      receivedBytes: sharedFlac.byteLength,
      verifiedSha256: sharedFlacSha,
      devicePlayable: true,
    },
  ];
  const tBatchStart = performance.now();
  const batchRes = await httpsRequest(baseUrl, '/mobile/v1/one/inbox/receipts/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': batchKey },
    body: { items: batchItems },
  });
  const batchMs = Math.round(performance.now() - tBatchStart);
  assert.equal(batchRes.status, 200);
  const batchJson = batchRes.json();
  assert.equal(batchJson.replayed, false);
  assert.equal(batchJson.succeededCount, 98);
  assert.equal(batchJson.failedCount, 2);
  assert.equal(batchJson.results[98].ok, false);
  assert.equal(batchJson.results[98].errorCode, 'RECEIPT_VERIFICATION_FAILED');
  assert.equal(batchJson.results[99].ok, false);
  assert.equal(batchJson.results[99].errorCode, 'NOT_FOUND');
  assert.equal(stats.findTracksByIds, 1);
  // Only the 1 ambiguous heart triggered a 1-recording candidate check (never 500!)
  assert.equal(stats.totalRecordingIdsQueried, 1);

  // Idempotent replay
  const batchReplay = await httpsRequest(baseUrl, '/mobile/v1/one/inbox/receipts/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': batchKey },
    body: { items: batchItems },
  });
  assert.equal(batchReplay.status, 200);
  assert.equal(batchReplay.json().replayed, true);

  // 5. Security & isolation controls preserved on new endpoints:
  // 5a. Unbound / pendingTransfer device -> 403 FORBIDDEN_UNBOUND
  const unboundLight = await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=10&detail=light', {
    headers: { Authorization: 'Bearer tok-unbound' },
  });
  assert.equal(unboundLight.status, 403);
  assert.equal(unboundLight.json().code, 'FORBIDDEN_UNBOUND');

  const unboundBatch = await httpsRequest(baseUrl, '/mobile/v1/one/inbox/receipts/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-unbound', 'Idempotency-Key': `ub-${randomUUID()}` },
    body: { items: [batchItems[0]] },
  });
  assert.equal(unboundBatch.status, 403);
  assert.equal(unboundBatch.json().code, 'FORBIDDEN_UNBOUND');

  // 5b. Member B cannot submit receipts for Member A's items
  const bBatch = await httpsRequest(baseUrl, '/mobile/v1/one/inbox/receipts/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-b', 'Idempotency-Key': `bb-${randomUUID()}` },
    body: { items: [batchItems[0]] },
  });
  assert.equal(bBatch.status, 200);
  assert.equal(bBatch.json().succeededCount, 0);
  assert.equal(bBatch.json().failedCount, 1);
  assert.equal(bBatch.json().results[0].errorCode, 'NOT_FOUND');

  // 5c. Device revoke immediately blocks batch receipts & evicts skeleton cache
  revoked.add(`${deviceOneA}:1`);
  oneBackend.onDeviceRevoked(datasetId, deviceOneA, 1);
  const revBatch = await httpsRequest(baseUrl, '/mobile/v1/one/inbox/receipts/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `rv-${randomUUID()}` },
    body: { items: [batchItems[0]] },
  });
  assert.equal(revBatch.status, 403);
  assert.equal(revBatch.json().code, 'DEVICE_REVOKED');

  assert.ok(lightPagingMs >= 0 && batchMs >= 0);
  t.diagnostic(`500-item light 5-page sync=${lightPagingMs}ms, 100-item batch receipt=${batchMs}ms`);
});
