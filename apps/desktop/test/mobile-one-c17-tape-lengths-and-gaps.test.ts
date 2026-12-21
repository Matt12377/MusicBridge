import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  MOBILE_ONE_LIMITS,
  type RecordingRecordsPage,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { createDesktopOneCoverArtworkResolver } from '../src/main/mobile-one-port.js';
import {
  createReadonlyPhysicalTapeArchiveBridge,
  importOneDraftIntoCollectionDb,
} from '../src/main/mobile-one-recording-bridge.js';
import {
  createMousaOneDesktopService,
  installMousaOneDesktopHandlers,
} from '../src/main/mousa-one-desktop-ipc.js';
import { createMousaOneClient } from '../src/preload/mousa-one-client.js';
import { createCollectionRepository } from '../../../packages/bridge-core/src/collection/repository.js';
import { renderOneDeterministicPng } from '../../../packages/bridge-core/src/mobile/one-batch4-assets.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { createReadonlySqliteCollectionTapeProvider } from '../../../packages/bridge-core/src/mobile/one-tape-collection-service.js';
import {
  MobileServiceError,
  type MobileAuthService,
  type MobilePrincipal,
} from '../../../packages/bridge-core/src/mobile/types.js';

function createTempDir(prefix: string): string {
  const storage = buildStoragePolicy();
  const tempRoot = storage.check(process.env.TMPDIR!, { mustExist: true });
  return mkdtempSync(path.join(tempRoot, prefix));
}

function generateSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'dev.key');
  const certPath = path.join(dir, 'dev.crt');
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

function snapshotCollectionInventoryTables(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const models = db.prepare('SELECT id, policy, minimum_sealed, revision FROM collection_models ORDER BY id').all();
    const skus = db.prepare('SELECT id, model_id, minutes FROM collection_skus ORDER BY id').all();
    const lots = db.prepare('SELECT id, sku_id, sealed, opened, legacy, unknown FROM inventory_lots ORDER BY id').all();
    const copies = db
      .prepare('SELECT physical_id, lot_id, packaging, usage, available, revision FROM physical_copies ORDER BY physical_id')
      .all();
    return JSON.stringify({ models, skus, lots, copies });
  } finally {
    db.close();
  }
}

function makeTrack(
  datasetId: string,
  id: string,
  title: string,
  durationMs: number | null,
  extra?: Partial<MobileOneCatalogTrackRecord>,
): MobileOneCatalogTrackRecord {
  return {
    datasetId,
    source: 'local',
    trackId: id,
    localTrackUuid: id,
    sourceItemId: id,
    assetId: `asset:${id}`,
    recordingId: `rec:${id}`,
    versionId: `lv:${id}`,
    contentRevision: `lc:${id}`,
    fileRevision: `fr:${id}`,
    title,
    artists: ['夜航乐队'],
    album: '十二月的夜晚',
    albumArtist: '夜航乐队',
    albumId: 'alb:december',
    artworkId: null,
    editionLabel: '16-bit/44.1kHz FLAC',
    durationMs,
    audio: {
      container: 'flac',
      codec: 'flac',
      sampleRateHz: 44100,
      bitsPerSample: 16,
      channels: 2,
      bitrateKbps: 900,
      lossless: true,
      totalFrames: durationMs !== null ? Math.round(durationMs * 44.1) : null,
    },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: null,
    relativePath: null,
    available: true,
    ...extra,
  };
}

test('C17 Priority 1：多种磁带时长(1..360/奇数/极值/空值自动建议) + 真实只读 collection.v1.sqlite 选带与零库存变更 + Mac 独立入口', async (t) => {
  const workDir = createTempDir('mb-one-c17-lengths-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');

  // 1. Seed REAL collection.v1.sqlite via real createCollectionRepository!
  const repo = createCollectionRepository({ filePath: collectionDbPath });
  const receiveModel = (input: {
    brand: string;
    name: string;
    edition?: string;
    tapeType: 'I' | 'II' | 'III' | 'IV';
    lengthMinutes: number | null;
    sealed?: number;
    opened?: number;
    policy?: 'normal' | 'prefer-opened' | 'preserve-sealed' | 'collector';
    minimumSealedReserve?: number;
  }): { modelId: string; lotId: string } => {
    const res = repo.receive({
      commandId: randomUUID(),
      model: {
        format: 'cassette',
        brand: input.brand,
        name: input.name,
        edition: input.edition ?? '1990',
        year: 1990,
        tapeType: input.tapeType,
        identification: 'verified',
      },
      lengthMinutes: input.lengthMinutes,
      quantities: {
        sealedBlank: input.sealed ?? 0,
        openedBlank: input.opened ?? 0,
        legacyUsed: 0,
        unclassified: 0,
      },
    });
    const modelId = res.modelId;
    if (input.policy || input.minimumSealedReserve) {
      const det = repo.detail(modelId, { offset: 0, limit: 1 });
      repo.setPolicy({
        commandId: randomUUID(),
        modelId,
        expectedRevision: det.model.revision,
        collectorPolicy: input.policy ?? 'normal',
        minimumSealedReserve: input.minimumSealedReserve ?? 0,
      });
    }
    return { modelId, lotId: res.lotId! };
  };

  receiveModel({ brand: 'Maxell', name: 'XLII 46', tapeType: 'II', lengthMinutes: 46, opened: 2 });
  receiveModel({ brand: 'Sony', name: 'UX-Pro 54', tapeType: 'II', lengthMinutes: 54, opened: 1 });
  receiveModel({ brand: 'Maxell', name: 'XLII-S 60', tapeType: 'II', lengthMinutes: 60, opened: 1, sealed: 1 });
  const c74Model = receiveModel({ brand: 'TDK', name: 'SA-X 74', tapeType: 'II', lengthMinutes: 74, opened: 1 });
  const c74Collector = receiveModel({
    brand: 'Sony',
    name: 'Metal-XR 74',
    tapeType: 'IV',
    lengthMinutes: 74,
    sealed: 2,
    policy: 'collector',
  });
  receiveModel({
    brand: 'Sony',
    name: 'Metal Master 60',
    tapeType: 'IV',
    lengthMinutes: 60,
    sealed: 1,
    policy: 'preserve-sealed',
    minimumSealedReserve: 1,
  });
  const c90Unavailable = receiveModel({ brand: 'TDK', name: 'SA 90', tapeType: 'II', lengthMinutes: 90, opened: 1 });
  receiveModel({ brand: 'Sony', name: 'HF 120', tapeType: 'I', lengthMinutes: 120, opened: 1 });
  // Unknown length tape (stored as minutes = 0 in collection_skus!)
  receiveModel({ brand: 'Maxell', name: 'UD Unknown', tapeType: 'I', lengthMinutes: null, opened: 1 });

  // Materialize C90 opened blank and reserve it so C90 has 0 available blank stock!
  const matC90 = repo.materialize({
    commandId: randomUUID(),
    lotId: c90Unavailable.lotId,
    bucket: 'openedBlank',
    action: 'identify',
  });
  const c90Copy = repo.copy(matC90.physicalId!).copy;
  repo.updateCopy({
    commandId: randomUUID(),
    physicalId: c90Copy.physicalId,
    expectedRevision: c90Copy.revision,
    action: 'reserve',
  });
  const c90After = repo.detail(c90Unavailable.modelId, { offset: 0, limit: 10 });
  assert.equal(c90After.model.counts.reserved, 1);
  assert.equal(c90After.model.counts.openedBlank, 0);
  repo.close();

  // Capture exact inventory snapshot BEFORE any Mousa One / Mac matcher operations!
  const inventoryBefore = snapshotCollectionInventoryTables(collectionDbPath);

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('家人B');
  family.inventory([
    { deviceId: deviceA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: deviceB, deviceEpoch: 1, deviceName: 'ZX706-B', revoked: false },
  ]);
  family.transfer(deviceB, 1, 0, owner, memberB.id);
  family.confirm(deviceB, 1, family.status(deviceB, 1)!.handoff!);

  const principals = new Map<string, MobilePrincipal>([
    ['tok-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok) {
      const p = principals.get(tok);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  const catalog = new Map<string, MobileOneCatalogTrackRecord>();
  // 12 tracks net 54:59 (3,299,000 ms)
  const decTracks: Array<{ trackId: string; versionId: string; contentRevision: string }> = [];
  for (let i = 1; i <= 12; i++) {
    const id = `local:dec-${String(i).padStart(2, '0')}`;
    const dur = i <= 6 ? 270_000 : i <= 11 ? 280_000 : 279_000;
    catalog.set(id, makeTrack(datasetId, id, `十二月第 ${i} 曲`, dur));
    decTracks.push({ trackId: id, versionId: `lv:${id}`, contentRevision: `lc:${id}` });
  }
  // 20 + 12 + 20 tracks
  catalog.set('local:m20-1', makeTrack(datasetId, 'local:m20-1', '乐章一 20m', 1_200_000));
  catalog.set('local:m12-2', makeTrack(datasetId, 'local:m12-2', '乐章二 12m', 720_000));
  catalog.set('local:m20-3', makeTrack(datasetId, 'local:m20-3', '乐章三 20m', 1_200_000));
  // Short tracks for C46, C19, C1, and C54
  catalog.set('local:s10', makeTrack(datasetId, 'local:s10', '十分钟曲', 600_000));
  catalog.set('local:s15', makeTrack(datasetId, 'local:s15', '十五分钟曲', 900_000));
  catalog.set('local:s50', makeTrack(datasetId, 'local:s50', '五十分钟长曲', 3_000_000));
  catalog.set('local:s20sec', makeTrack(datasetId, 'local:s20sec', '二十秒短曲', 20_000));
  catalog.set('local:unknown-dur', makeTrack(datasetId, 'local:unknown-dur', '未知时长曲', null));

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:c17'; },
    async findTracksByIds(_ds, ids) { return ids.map((id) => catalog.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x)); },
    async findTracksByTitle() { return [...catalog.values()]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] }; },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const collectionStockProvider = createReadonlySqliteCollectionTapeProvider({
    resolveCollectionDbPath: () => collectionDbPath,
    isAuthorizedMember: (_ds, memberId) => memberId === owner,
  });

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    collectionStockProvider,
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

  // 2. Verify capabilities advertise C17 flags & limits while keeping contractVersion='one-v1.2.0'
  const cap = (await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', { headers: { Authorization: 'Bearer tok-a' } })).json();
  assert.equal(cap.contractVersion, 'one-v1.2.0');
  assert.equal(cap.features.flexibleTapeLengths, true);
  assert.equal(cap.features.collectionTapeSelection, true);
  assert.equal(cap.limits.minTapeLengthMinutes, 1);
  assert.equal(cap.limits.maxTapeLengthMinutes, 360);
  assert.deepEqual(cap.limits.commonTapeLengths, [46, 54, 60, 74, 90, 100, 120]);

  // 3. Verify GET /collection/tapes against real SQLite collection.v1.sqlite
  const colPage1 = (await httpsRequest(baseUrl, '/mobile/v1/one/collection/tapes?limit=3', { headers: { Authorization: 'Bearer tok-a' } })).json();
  assert.equal(colPage1.collectionAuthorized, true);
  assert.equal(colPage1.collectionAvailable, true);
  assert.deepEqual(colPage1.availableLengths, [46, 54, 60, 74, 120]); // C90 recorded -> NOT available! Unknown -> NOT available!
  assert.ok(colPage1.ownedLengths.includes(null));
  assert.ok(colPage1.nextCursor);

  // Read all pages with cursor
  const allCandidates: any[] = [...colPage1.items];
  let cursor: string | null = colPage1.nextCursor;
  while (cursor) {
    const p = (await httpsRequest(baseUrl, `/mobile/v1/one/collection/tapes?limit=3&cursor=${encodeURIComponent(cursor)}`, {
      headers: { Authorization: 'Bearer tok-a' },
    })).json();
    allCandidates.push(...p.items);
    cursor = p.nextCursor;
  }
  assert.equal(allCandidates.length, colPage1.total);
  assert.ok(allCandidates.some((c) => c.modelId === c74Model.modelId && c.selectableForRecording === true && c.lengthMinutes === 74));
  assert.ok(allCandidates.some((c) => c.modelId === c74Collector.modelId && c.protectionState === 'collector_protected' && c.selectableForRecording === false));
  assert.ok(allCandidates.some((c) => c.brand === 'Sony' && c.name === 'Metal Master 60' && c.protectionState === 'sealed_protected' && c.selectableForRecording === false));
  assert.ok(allCandidates.some((c) => c.brand === 'Maxell' && c.name === 'UD Unknown' && c.lengthMinutes === null && c.lengthUnknown === true && c.selectableForRecording === false));
  assert.ok(allCandidates.some((c) => c.brand === 'TDK' && c.name === 'SA 90' && c.counts.reservedCount === 1 && c.selectableForRecording === false));

  // Filter by lengthMinutes=unknown
  const colUnknown = (await httpsRequest(baseUrl, '/mobile/v1/one/collection/tapes?lengthMinutes=unknown', {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(colUnknown.total, 1);
  assert.equal(colUnknown.items[0].lengthMinutes, null);

  // Member B unauthorized for owner's collection -> collectionAuthorized=false, 0 items, yet manual C54/C74 preview STILL works!
  const colB = (await httpsRequest(baseUrl, '/mobile/v1/one/collection/tapes', { headers: { Authorization: 'Bearer tok-b' } })).json();
  assert.equal(colB.collectionAuthorized, false);
  assert.equal(colB.items.length, 0);
  const bPreview = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-b' },
    body: { format: 'cassette', tapeLengthMinutes: 54, tracks: [{ trackId: 'local:s15', versionId: 'lv:local:s15', contentRevision: 'lc:local:s15' }] },
  })).json();
  assert.equal(bPreview.plan.effectiveTapeLengthMinutes, 54);
  assert.equal(bPreview.plan.fit, 'fits');
  assert.equal(bPreview.plan.canRecordWithCurrentStock, false);

  // 4. Multi-length precision tests: C46, C54, C60, C74, odd C75, odd C19, extremes C1 & C360, null auto-suggest, illegal values!
  const tracks201220 = [
    { trackId: 'local:m20-1', versionId: 'lv:local:m20-1', contentRevision: 'lc:local:m20-1' },
    { trackId: 'local:m12-2', versionId: 'lv:local:m12-2', contentRevision: 'lc:local:m12-2' },
    { trackId: 'local:m20-3', versionId: 'lv:local:m20-3', contentRevision: 'lc:local:m20-3' },
  ];

  // Auto-suggest (`tapeLengthMinutes: null`) for 20+12+20 -> picks real owned available C74 (NOT C90 because C74 is available!)
  const auto201220 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { format: 'cassette', tapeLengthMinutes: null, defaultGapMs: 2_000, tracks: tracks201220 },
  })).json();
  assert.equal(auto201220.stockMutated, false);
  assert.equal(auto201220.lengthSelectionMode, 'auto_suggest');
  assert.equal(auto201220.plan.fit, 'fits');
  assert.equal(auto201220.plan.effectiveTapeLengthMinutes, 74);
  assert.equal(auto201220.plan.recommendedTapeLengthMinutes, 74);
  assert.equal(auto201220.plan.recommendationBasis, 'collection_available_stock');
  assert.equal(auto201220.plan.canRecordWithCurrentStock, true);
  assert.equal(auto201220.plan.splitAfter, 1);
  assert.equal(auto201220.plan.sides[0].capacityMs, 2_220_000); // 37:00
  assert.equal(auto201220.plan.sides[0].totalDurationMs, 1_200_000); // Side A: 20m exact (0 gaps for 1 track, NO flip gap!)
  assert.equal(auto201220.plan.sides[0].remainingMs, 1_020_000);
  assert.equal(auto201220.plan.sides[1].totalDurationMs, 1_922_000); // Side B: 12m + 2s + 20m (NO extra flip gap!)
  assert.equal(auto201220.plan.sides[1].remainingMs, 298_000);

  // Explicit C74 draft MUST preserve tapeLengthMinutes=74 (NEVER coerced to C90!)
  const draftC74 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `dr-c74-${randomUUID()}` },
    body: {
      mode: 'submit_for_recording',
      title: '自录 C74 保留带长',
      format: 'cassette',
      tapeLengthMinutes: 74,
      preferredCollection: { modelId: c74Model.modelId, lengthMinutes: 74 },
      defaultGapMs: 2_000,
      tracks: tracks201220,
    },
  })).json();
  assert.equal(draftC74.draft.tapeLengthMinutes, 74);
  assert.equal(draftC74.draft.plan.effectiveTapeLengthMinutes, 74);
  assert.equal(draftC74.draft.plan.fit, 'fits');
  assert.equal(draftC74.draft.plan.preferredCandidateEvaluation.modelId, c74Model.modelId);
  assert.equal(draftC74.draft.plan.preferredCandidateEvaluation.selectableForRecording, true);

  // Collector-protected preferred C74 model is evaluated honestly as NOT selectable (and NEVER reserves/mutates!)
  const prefCollector = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: {
      format: 'cassette',
      tapeLengthMinutes: 74,
      preferredCollection: { modelId: c74Collector.modelId, lengthMinutes: 74 },
      tracks: tracks201220,
    },
  })).json();
  assert.equal(prefCollector.plan.preferredCandidateEvaluation.protectionState, 'collector_protected');
  assert.equal(prefCollector.plan.preferredCandidateEvaluation.selectableForRecording, false);

  // Odd length C75 -> half-minute precision (37:30 = 2,250,000 ms/side); odd C19 -> 9:30 = 570,000 ms/side!
  const odd75 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { format: 'cassette', tapeLengthMinutes: 75, leadInMs: 3_000, tailMs: 2_000, defaultGapMs: 4_000, tracks: tracks201220 },
  })).json();
  assert.equal(odd75.plan.sides[0].capacityMs, 2_250_000);
  // Side A = leadIn(3000) + 1200000 + tail(2000) = 1,205,000 (NO extra flip gap!)
  assert.equal(odd75.plan.sides[0].totalDurationMs, 1_205_000);
  // Side B = leadIn(3000) + 720000 + gap(4000) + 1200000 + tail(2000) = 1,929,000
  assert.equal(odd75.plan.sides[1].totalDurationMs, 1_929_000);

  const odd19 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { format: 'cassette', tapeLengthMinutes: 19, tracks: [{ trackId: 'local:s10', versionId: 'lv:local:s10', contentRevision: 'lc:local:s10' }] },
  })).json();
  assert.equal(odd19.plan.sides[0].capacityMs, 570_000); // 9:30
  assert.equal(odd19.plan.fit, 'overflow'); // 10:00 > 9:30!
  assert.equal(odd19.plan.sides[0].overflowMs, 30_000);

  // Extremes: C1 (30s/side -> fits 20s track) & C360 (180m/side -> fits 2x50m tracks)
  const ext1 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { format: 'cassette', tapeLengthMinutes: 1, tracks: [{ trackId: 'local:s20sec', versionId: 'lv:local:s20sec', contentRevision: 'lc:local:s20sec' }] },
  })).json();
  assert.equal(ext1.plan.fit, 'fits');
  assert.equal(ext1.plan.sides[0].capacityMs, 30_000);

  const ext360 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: {
      format: 'cassette',
      tapeLengthMinutes: 360,
      tracks: [
        { trackId: 'local:s50', versionId: 'lv:local:s50', contentRevision: 'lc:local:s50' },
        { trackId: 'local:s50', versionId: 'lv:local:s50', contentRevision: 'lc:local:s50' },
      ],
    },
  })).json();
  assert.equal(ext360.plan.fit, 'fits');
  assert.equal(ext360.plan.sides[0].capacityMs, 10_800_000);
  // Duplicate track positions preserved!
  assert.equal(ext360.tracks.length, 2);
  assert.equal(ext360.tracks[0].position, 1);
  assert.equal(ext360.tracks[1].position, 2);

  // C46, C54, C60 (12 tracks 54:59), C120 direct cases
  const c46 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: {
      format: 'cassette',
      tapeLengthMinutes: 46,
      tracks: [
        { trackId: 'local:s15', versionId: 'lv:local:s15', contentRevision: 'lc:local:s15' },
        { trackId: 'local:s15', versionId: 'lv:local:s15', contentRevision: 'lc:local:s15' },
      ],
    },
  })).json();
  assert.equal(c46.plan.fit, 'fits');
  assert.equal(c46.plan.sides[0].capacityMs, 1_380_000);

  const c60Dec = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { format: 'cassette', tapeLengthMinutes: 60, defaultGapMs: 2_000, tracks: decTracks },
  })).json();
  assert.equal(c60Dec.plan.fit, 'fits');
  assert.equal(c60Dec.plan.totalMusicMs, 3_299_000);
  assert.equal(c60Dec.plan.splitAfter, 6);
  assert.equal(c60Dec.plan.sides[0].totalDurationMs, 1_630_000);
  assert.equal(c60Dec.plan.sides[1].totalDurationMs, 1_689_000);

  // Explicit flip point vs auto flip point: putting all 3 tracks on Side A of C74 overflows Side A -> rejected honestly!
  const explicitOverflow = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { format: 'cassette', tapeLengthMinutes: 74, explicitSplitAfter: 3, defaultGapMs: 2_000, tracks: tracks201220 },
  })).json();
  assert.equal(explicitOverflow.plan.splitMode, 'explicit');
  assert.equal(explicitOverflow.plan.splitAfter, 3);
  assert.equal(explicitOverflow.plan.fit, 'overflow');
  assert.ok(explicitOverflow.plan.sides[0].overflowMs > 0);
  assert.ok((explicitOverflow.plan.adjustmentSuggestions ?? []).length > 0);

  // Unknown duration track -> incomplete_sources
  const unkDur = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { format: 'cassette', tapeLengthMinutes: 60, tracks: [{ trackId: 'local:unknown-dur', versionId: 'lv:local:unknown-dur', contentRevision: 'lc:local:unknown-dur' }] },
  })).json();
  assert.equal(unkDur.plan.fit, 'incomplete_sources');
  assert.ok(unkDur.plan.issues.some((i: any) => i.reason === 'duration_unknown'));

  // Illegal tape lengths rejected with 400
  for (const badLen of [0, -1, 361, 74.5]) {
    const r = await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a' },
      body: { format: 'cassette', tapeLengthMinutes: badLen, tracks: [{ trackId: 'local:s10', versionId: 'lv:local:s10', contentRevision: 'lc:local:s10' }] },
    });
    assert.equal(r.status, 400, `Expected 400 for tapeLengthMinutes=${badLen}`);
  }

  // Tape session history accepts C54, C74, C360 (previously capped at 240!)
  const sess360 = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      kind: 'mixtape',
      title: '超长 360 历史盒',
      listenedAtMs: Date.now(),
      tapeLengthMinutes: 360,
      preferredCollection: { modelId: c74Model.modelId, lengthMinutes: 74 },
      tracks: [{ position: 1, trackId: 'local:s10', versionId: 'lv:local:s10', contentRevision: 'lc:local:s10', title: '十分钟曲', artists: ['夜航乐队'], album: '十二月的夜晚', durationMs: 600_000 }],
    },
  });
  assert.equal(sess360.status, 200);
  assert.equal(sess360.json().session.tapeLengthMinutes, 360);

  // 5. Mac standalone entry via Desktop IPC + Preload (NO 706 involved!)
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const desktopService = createMousaOneDesktopService({
    family,
    store,
    port,
    collectionStockProvider,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => owner,
    enabled: () => true,
    importWorkbenchDraft: async (req) => importOneDraftIntoCollectionDb({ collectionDbPath, ...req }),
  });
  installMousaOneDesktopHandlers({
    handle: (ch, fn) => { handlers.set(ch, fn); },
    requireTrusted: () => {},
    service: desktopService,
  });
  const preload = createMousaOneClient((ch, ...args) => handlers.get(ch)!({}, ...args));

  const macTapes = await preload.listCollectionTapes({ availableOnly: true });
  assert.equal(macTapes.stockMutated, false);
  assert.equal(macTapes.collectionAuthorized, true);
  assert.ok(macTapes.items.some((i) => i.lengthMinutes === 74 && i.selectableForRecording));

  const macPreview = await preload.previewTapePlan({
    format: 'cassette',
    tapeLengthMinutes: null,
    tracks: tracks201220,
  });
  assert.equal(macPreview.stockMutated, false);
  assert.equal(macPreview.plan.recommendedTapeLengthMinutes, 74);

  const macDraft = await preload.createTapeDraft({
    title: 'Mac 独立选带 C74',
    format: 'cassette',
    tapeLengthMinutes: 74,
    mode: 'submit_for_recording',
    preferredCollection: { modelId: c74Model.modelId, lengthMinutes: 74 },
    tracks: tracks201220,
  });
  assert.equal(macDraft.stockMutated, false);
  assert.equal(macDraft.executionStarted, false);
  assert.equal(macDraft.draft.tapeLengthMinutes, 74);

  const macConfirmed = await preload.confirmDraftToWorkbench({
    draftId: macDraft.draft.draftId,
    userConfirmed: true,
  });
  assert.equal(macConfirmed.executionStarted, false);
  assert.equal(macConfirmed.trackCount, 3);

  // 6. PROVE ZERO MUTATION on collection_models / collection_skus / inventory_lots / physical_copies!
  const inventoryAfter = snapshotCollectionInventoryTables(collectionDbPath);
  assert.equal(inventoryAfter, inventoryBefore, 'Collection inventory MUST remain 100% untouched!');

  // 7. Offline stock change -> re-check detects stale cursor (409 COLLECTION_CURSOR_EXPIRED) & C74 depletion!
  const staleCursorBefore = colPage1.nextCursor as string;
  const repoMut = createCollectionRepository({ filePath: collectionDbPath });
  const mat74 = repoMut.materialize({
    commandId: randomUUID(),
    lotId: c74Model.lotId,
    bucket: 'openedBlank',
    action: 'identify',
  });
  const c74Copy = repoMut.copy(mat74.physicalId!).copy;
  repoMut.updateCopy({
    commandId: randomUUID(),
    physicalId: c74Copy.physicalId,
    expectedRevision: c74Copy.revision,
    action: 'mark-unavailable',
  });
  repoMut.close();

  const expiredCursorRes = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/collection/tapes?limit=3&cursor=${encodeURIComponent(staleCursorBefore)}`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(expiredCursorRes.status, 409);
  assert.equal(expiredCursorRes.json().code, 'COLLECTION_CURSOR_EXPIRED');

  // Re-check 20+12+20 auto-suggest after C74 is gone (and C90 is also recorded -> only C120 fits in stock!)
  const recheck = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/plan/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: {
      format: 'cassette',
      tapeLengthMinutes: null,
      preferredCollection: { modelId: c74Model.modelId, lengthMinutes: 74 },
      tracks: tracks201220,
    },
  })).json();
  assert.equal(recheck.plan.preferredCandidateEvaluation.selectableForRecording, false);
  assert.equal(recheck.plan.recommendedTapeLengthMinutes, 120);
  assert.equal(recheck.plan.canRecordWithCurrentStock, true);
});

test('C17 Gap 1 & Gap 2：显式保存可编辑个人歌单(去重保护/多版重复/500首上限/不改已送录草稿) + 真实原封读图与严格自动策略', async (t) => {
  const workDir = createTempDir('mb-one-c17-gap12-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('家人B');
  family.inventory([
    { deviceId: deviceA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: deviceB, deviceEpoch: 1, deviceName: 'ZX706-B', revoked: false },
  ]);
  family.transfer(deviceB, 1, 0, owner, memberB.id);
  family.confirm(deviceB, 1, family.status(deviceB, 1)!.handoff!);

  const principals = new Map<string, MobilePrincipal>([
    ['tok-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok) {
      const p = principals.get(tok);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  // Seed REAL local_artwork_selections in isolated collection.v1.sqlite with TWO genuinely distinct PNG images!
  const pngA = renderOneDeterministicPng({ width: 88, height: 88, paletteHex: ['#1E3A8A', '#F97316'], variant: 'cover', seed: 'real-sel-a' });
  const pngD = renderOneDeterministicPng({ width: 104, height: 104, paletteHex: ['#14532D', '#EC4899'], variant: 'cover', seed: 'real-sel-d' });
  assert.notEqual(pngA.sha256, pngD.sha256);

  const artIdA = `aw:${datasetId}:sel-a:rev-1`;
  const artIdD = `aw:${datasetId}:sel-d:rev-1`;
  {
    const db = new DatabaseSync(collectionDbPath);
    db.exec('CREATE TABLE local_artwork_selections (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    db.prepare('INSERT INTO local_artwork_selections (id, data) VALUES (?, ?)').run(
      'sel-a',
      JSON.stringify({
        id: 'sel-a',
        revision: 'rev-1',
        candidate: {
          display: {
            dataUrl: `data:image/png;base64,${Buffer.from(pngA.bytes).toString('base64')}`,
            bytes: pngA.bytes.byteLength,
            sha256: pngA.sha256,
          },
        },
      }),
    );
    db.prepare('INSERT INTO local_artwork_selections (id, data) VALUES (?, ?)').run(
      'sel-d',
      JSON.stringify({
        id: 'sel-d',
        revision: 'rev-1',
        candidate: {
          display: {
            dataUrl: `data:image/png;base64,${Buffer.from(pngD.bytes).toString('base64')}`,
            bytes: pngD.bytes.byteLength,
            sha256: pngD.sha256,
          },
        },
      }),
    );
    db.close();
  }

  const trA = makeTrack(datasetId, 'tr:chuguang-a', '初光', 96_000, {
    recordingId: 'rec:chuguang',
    versionId: 'lv:a',
    contentRevision: 'lc:a',
    album: '初光原盘',
    albumArtist: '艺人甲',
    albumId: 'alb:chuguang-a',
    artworkId: artIdA,
  });
  const trD = makeTrack(datasetId, 'tr:chuguang-d', '初光', 30_000, {
    recordingId: 'rec:chuguang',
    versionId: 'lv:d',
    contentRevision: 'lc:d',
    album: '初光室内乐',
    albumArtist: '艺人甲',
    albumId: 'alb:chuguang-d',
    artworkId: artIdD,
  });
  const catalog = new Map<string, MobileOneCatalogTrackRecord>([
    [trA.trackId, trA],
    [trD.trackId, trD],
  ]);

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:gap12'; },
    async listCatalogDelta() {
      return { ledgerWatermark: 1, totalInSnapshot: 2, upserts: [trA, trD], tombstones: [], hasMore: false, resetRequired: false };
    },
    async findTracksByIds(_ds, ids) { return ids.map((id) => catalog.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x)); },
    async findTracksByTitle() { return [trA, trD]; },
    async findTracksByRecordingIds() { return new Map([['rec:chuguang', [trA, trD]]]); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'rec:chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [trA, trD] }; },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    coverArtworkResolver: createDesktopOneCoverArtworkResolver(() => dataDir),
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

  // Verify catalog/delta & tracks/editions expose albumId & artworkId reliably!
  const delta = (await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta', { headers: { Authorization: 'Bearer tok-a' } })).json();
  assert.equal(delta.upserts[0].albumId, 'alb:chuguang-a');
  assert.equal(delta.upserts[0].artworkId, artIdA);
  const eds = (await httpsRequest(baseUrl, '/mobile/v1/one/tracks/editions', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a' },
    body: { titleQuery: '初光' },
  })).json();
  assert.equal(eds.items.find((x: any) => x.trackId === trA.trackId).artworkId, artIdA);
  assert.equal(eds.items.find((x: any) => x.trackId === trD.trackId).artworkId, artIdD);

  // Gap 1: History-only session vs explicit editable personal playlist
  const histSess = (await httpsRequest(baseUrl, '/mobile/v1/one/tapes/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      kind: 'daily_box',
      title: '仅历史盒',
      listenedAtMs: Date.now(),
      tracks: [{ position: 1, trackId: trA.trackId, versionId: trA.versionId, contentRevision: trA.contentRevision, title: trA.title, artists: trA.artists, album: trA.album, durationMs: trA.durationMs }],
    },
  })).json();
  assert.equal(histSess.session.savedPlaylistId, null);
  const listBeforeSave = (await httpsRequest(baseUrl, '/mobile/v1/one/tapes/playlists', { headers: { Authorization: 'Bearer tok-a' } })).json();
  assert.equal(listBeforeSave.items.length, 0);

  // Explicit save with same-title multi-editions AND duplicate occurrence A/D/A!
  const plKey = randomUUID();
  const plTracks = [
    { trackId: trA.trackId, versionId: trA.versionId, contentRevision: trA.contentRevision, title: trA.title, artists: trA.artists, album: trA.album, durationMs: trA.durationMs },
    { trackId: trD.trackId, versionId: trD.versionId, contentRevision: trD.contentRevision, title: trD.title, artists: trD.artists, album: trD.album, durationMs: trD.durationMs },
    { trackId: trA.trackId, versionId: trA.versionId, contentRevision: trA.contentRevision, title: trA.title, artists: trA.artists, album: trA.album, durationMs: trA.durationMs },
  ];
  const saved1 = (await httpsRequest(baseUrl, '/mobile/v1/one/tapes/playlists', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': plKey },
    body: { title: '初光三曲位歌单', sourceTapeSessionId: histSess.session.sessionId, tapeLengthMinutes: 54, tracks: plTracks },
  })).json();
  assert.equal(saved1.created, true);
  assert.equal(saved1.playlist.trackCount, 3);
  assert.equal(saved1.playlist.tracks[0].versionId, 'lv:a');
  assert.equal(saved1.playlist.tracks[1].versionId, 'lv:d');
  assert.equal(saved1.playlist.tracks[2].versionId, 'lv:a');

  // Re-submitting with NEW Idempotency-Key for same sourceTapeSessionId (createNew omitted) does NOT duplicate!
  const savedDedup = (await httpsRequest(baseUrl, '/mobile/v1/one/tapes/playlists', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: { title: '初光三曲位歌单', sourceTapeSessionId: histSess.session.sessionId, tapeLengthMinutes: 54, tracks: plTracks },
  })).json();
  assert.equal(savedDedup.created, false);
  assert.equal(savedDedup.playlist.playlistId, saved1.playlist.playlistId);

  // Submit a recording draft from this playlist, then edit the playlist -> submitted draft MUST stay frozen!
  const draftBeforeEdit = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      mode: 'submit_for_recording',
      title: '已送录草稿',
      sourcePlaylistId: saved1.playlist.playlistId,
      sourcePlaylistRevision: saved1.playlist.playlistRevision,
      format: 'cassette',
      tapeLengthMinutes: 54,
      tracks: plTracks.map((t) => ({ trackId: t.trackId, versionId: t.versionId, contentRevision: t.contentRevision })),
    },
  })).json();
  const draftId = draftBeforeEdit.draft.draftId;

  // Edit personal playlist (remove middle track & rename)
  const patched = (await httpsRequest(baseUrl, `/mobile/v1/one/tapes/playlists/${encodeURIComponent(saved1.playlist.playlistId)}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      expectedPlaylistRevision: saved1.playlist.playlistRevision,
      title: '已编辑歌单',
      tracks: [plTracks[0]!],
    },
  })).json();
  assert.equal(patched.playlist.title, '已编辑歌单');
  assert.equal(patched.playlist.trackCount, 1);

  // Stale expectedPlaylistRevision -> 409 PLAYLIST_REVISION_CONFLICT!
  const stalePatch = await httpsRequest(baseUrl, `/mobile/v1/one/tapes/playlists/${encodeURIComponent(saved1.playlist.playlistId)}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: { expectedPlaylistRevision: saved1.playlist.playlistRevision, title: '旧修订写入' },
  });
  assert.equal(stalePatch.status, 409);
  assert.equal(stalePatch.json().code, 'PLAYLIST_REVISION_CONFLICT');

  // Verify submitted recording draft still has all 3 frozen tracks!
  const draftAfterEdit = (await httpsRequest(baseUrl, `/mobile/v1/one/recording/drafts/${encodeURIComponent(draftId)}`, {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(draftAfterEdit.draft.tracks.length, 3);
  assert.equal(draftAfterEdit.draft.tracks[1].versionId, 'lv:d');

  // Over-limit (> 500 tracks) rejected with 400 PLAYLIST_TRACK_LIMIT_EXCEEDED without modifying existing playlist!
  const overLimitTracks = Array.from({ length: MOBILE_ONE_LIMITS.maxSavedPlaylistTracks + 1 }, () => plTracks[0]!);
  const overRes = await httpsRequest(baseUrl, '/mobile/v1/one/tapes/playlists', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: { title: '超限测试', createNew: true, tracks: overLimitTracks },
  });
  assert.equal(overRes.status, 400);
  assert.equal(overRes.json().code, 'PLAYLIST_TRACK_LIMIT_EXCEEDED');

  // Member B isolation on saved playlists
  const bPl = await httpsRequest(baseUrl, `/mobile/v1/one/tapes/playlists/${encodeURIComponent(saved1.playlist.playlistId)}`, {
    headers: { Authorization: 'Bearer tok-b' },
  });
  assert.equal(bPl.status, 404);

  // Gap 2: Two distinct artworkIds -> genuinely distinct real PNG bytes & SHA-256!
  const covA = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:real-a',
      strategy: 'auto',
      primaryTitle: '初光原盘',
      spineText: 'A',
      sourceAlbums: [{ albumId: 'alb:chuguang-a', albumArtist: '艺人甲', artworkId: artIdA }],
    },
  })).json();
  const covD = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:real-d',
      strategy: 'auto',
      primaryTitle: '初光室内乐',
      spineText: 'D',
      sourceAlbums: [{ albumId: 'alb:chuguang-d', albumArtist: '艺人甲', artworkId: artIdD }],
    },
  })).json();
  assert.equal(covA.design.strategy, 'original_artwork');
  assert.equal(covA.design.artworkSource, 'resolved_original');
  assert.equal(covA.design.assetSha256, pngA.sha256);
  assert.equal(covD.design.strategy, 'original_artwork');
  assert.equal(covD.design.artworkSource, 'resolved_original');
  assert.equal(covD.design.assetSha256, pngD.sha256);
  assert.notEqual(covA.design.assetSha256, covD.design.assetSha256);

  const bytesA = await httpsRequest(baseUrl, `/mobile/v1/one/covers/designs/${encodeURIComponent(covA.design.designId)}/asset?variant=cover`, {
    headers: { Authorization: 'Bearer tok-a' },
  });
  const bytesD = await httpsRequest(baseUrl, `/mobile/v1/one/covers/designs/${encodeURIComponent(covD.design.designId)}/asset?variant=cover`, {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(createHash('sha256').update(bytesA.raw).digest('hex'), pngA.sha256);
  assert.equal(createHash('sha256').update(bytesD.raw).digest('hex'), pngD.sha256);

  // Single-release VA compilation WITH real artwork -> original_artwork!
  const covVaSingle = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:va-single',
      strategy: 'auto',
      primaryTitle: '群星精选 Vol.1',
      spineText: 'VA 01',
      sourceAlbums: [{ albumId: 'alb:va-1', albumArtist: 'Various Artists', artworkId: artIdA }],
    },
  })).json();
  assert.equal(covVaSingle.design.strategy, 'original_artwork');

  // Missing / unreadable artwork on single album -> honest typography fallback (NEVER calls striped pattern original_artwork!)
  const covMissing = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:miss-art',
      strategy: 'auto',
      primaryTitle: '缺失封面专辑',
      spineText: 'NOART',
      sourceAlbums: [{ albumId: 'alb:noart', albumArtist: '某歌手', artworkId: `aw:${datasetId}:nonexistent:rev-1` }],
    },
  })).json();
  assert.equal(covMissing.design.strategy, 'typography');
  assert.equal(covMissing.design.artworkSource, 'text_label_fallback');
  assert.equal(covMissing.design.fallbackReason, 'original_artwork_unavailable');

  // Multi-release with missing artist on one album OR two VA albums -> conservative typography (NEVER guesses!)
  const covIncomplete = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:incomplete',
      strategy: 'auto',
      primaryTitle: '残缺元数据',
      spineText: 'INC',
      sourceAlbums: [
        { albumId: 'alb:1', albumArtist: '合成艺人甲', artworkId: artIdA },
        { albumId: 'alb:2', albumArtist: '   ', artworkId: artIdD },
      ],
    },
  })).json();
  assert.equal(covIncomplete.design.strategy, 'typography');

  const covTwoVa = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': randomUUID() },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:two-va',
      strategy: 'auto',
      primaryTitle: '双合辑',
      spineText: 'VA2',
      sourceAlbums: [
        { albumId: 'alb:va-1', albumArtist: 'Various Artists', artworkId: artIdA },
        { albumId: 'alb:va-2', albumArtist: '群星', artworkId: artIdD },
      ],
    },
  })).json();
  assert.equal(covTwoVa.design.strategy, 'typography');
});

test('C17 Gap 3 & Gap 4：合并实录库(>25页)+103+盒完整分页、失败闭锁503、修订游标过期409、真实J-Card摘要核对与未印拒收、归档溯源与未知带长保空', async (t) => {
  const workDir = createTempDir('mb-one-c17-gap34-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');
  const repoInit = createCollectionRepository({ filePath: collectionDbPath });
  repoInit.list({ offset: 0, limit: 1 });
  repoInit.close();

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('家人B');
  family.inventory([
    { deviceId: deviceA, deviceEpoch: 1, deviceName: 'ZX706-A', revoked: false },
    { deviceId: deviceB, deviceEpoch: 1, deviceName: 'ZX706-B', revoked: false },
  ]);
  family.transfer(deviceB, 1, 0, owner, memberB.id);
  family.confirm(deviceB, 1, family.status(deviceB, 1)!.handoff!);

  const principals = new Map<string, MobilePrincipal>([
    ['tok-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok) {
      const p = principals.get(tok);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  // Import a real draft into collection.v1.sqlite and link provenance!
  const importedDraft = importOneDraftIntoCollectionDb({
    collectionDbPath,
    datasetId,
    memberId: owner,
    draft: {
      draftId: 'dr-origin-1',
      status: 'submitted_pending_mac',
      mode: 'submit_for_recording',
      title: '溯源实录带',
      sourcePlaylistId: 'pl-origin-99',
      sourcePlaylistRevision: 'plr-1',
      sourceTapeSessionId: null,
      coverDesignId: null,
      format: 'cassette',
      tapeLengthMinutes: 74,
      defaultGapMs: 2_000,
      leadInMs: 0,
      tailMs: 0,
      plan: { fit: 'fits', splitAfter: 1, totalMusicMs: 500_000, recommendedTapeLengthMinutes: 74, sides: [], issues: [] },
      tracks: [
        { position: 1, trackId: 'tr:orig-1', versionId: 'lv:orig-1', contentRevision: 'lc:orig-1', title: '原版第一首', artists: ['歌手甲'], durationMs: 240_000, sourceStatus: 'verified_local' },
        { position: 2, trackId: 'tr:orig-2', versionId: 'lv:orig-2', contentRevision: 'lc:orig-2', title: '原版第二首', artists: ['歌手乙'], durationMs: 260_000, sourceStatus: 'verified_local' },
      ],
      executionStarted: false,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    },
  });
  store.linkRecordingDraftToWorkbench(datasetId, owner, 'dr-origin-1', importedDraft.macMasterDraftId, Date.now(), importedDraft.provenance);

  // Build 35 REAL Mac recording archives (exceeds old 25-item page limit!)
  // Index 0: printed with real pdfSha256 != inputHash + real PNG preview + linked provenance + C74
  // Index 1: UNPRINTED + unknown archived length (null — must NEVER become 60!)
  // Index 2: printed WITHOUT preview image -> previewAvailable=false, previewSha256=null, 404 JCARD_ASSET_UNAVAILABLE!
  // Index 3..34: 32 more real archives to exceed 25-item page boundary!
  const realPng = renderOneDeterministicPng({ width: 96, height: 144, paletteHex: ['#0F172A', '#38BDF8'], variant: 'thumbnail', seed: 'real-bridge-thumb-1' });
  const realPdfSha = createHash('sha256').update('real-printed-pdf-bytes-v1').digest('hex');
  const fakeInputHash = '9'.repeat(64);
  const realRecIds = Array.from({ length: 35 }, (_, idx) => `real-rec-${String(idx + 1).padStart(3, '0')}`);
  let simulateArchiveFailure = false;

  const realBridge = createReadonlyPhysicalTapeArchiveBridge({
    lookupDraftLinkByMacDraftId: (ds, mId, macDraftId) => store.findRecordingDraftLinkByMacDraftId(ds, mId, macDraftId),
    async listRecordingRecords(page): Promise<RecordingRecordsPage> {
      if (simulateArchiveFailure) throw new Error('ARCHIVE_SQLITE_BUSY');
      const slice = realRecIds.slice(page.offset, page.offset + page.limit);
      return {
        offset: page.offset,
        limit: page.limit,
        total: realRecIds.length,
        hasMore: page.offset + slice.length < realRecIds.length,
        items: slice.map((id, localIdx) => {
          const idx = page.offset + localIdx;
          return {
            id,
            physicalId: `MB-REAL-${String(idx + 1).padStart(3, '0')}`,
            attemptId: `att-${idx}`,
            planVersionId: `pv-${idx}`,
            completedAt: new Date(1_797_700_000_000 + idx * 60_000).toISOString(),
            title: idx === 0 ? '溯源实录带' : `实录磁带 ${idx + 1}`,
            format: 'cassette',
            modelId: 'm-1',
            mediaBrand: 'TDK',
            mediaSeries: idx === 1 ? 'UD' : 'SA-X 74',
          };
        }),
      };
    },
    async getRecordingRecord(id) {
      const idx = realRecIds.indexOf(id);
      if (idx < 0) return { record: null };
      const physId = `MB-REAL-${String(idx + 1).padStart(3, '0')}`;
      const isLinked = idx === 0;
      return {
        record: {
          record: {
            schemaVersion: 2,
            id,
            createdAt: new Date(1_797_700_000_000 + idx * 60_000).toISOString(),
            contentHash: createHash('sha256').update(`rec-hash:${id}`).digest('hex'),
            printRequestId: null,
            completion: { id: `att-${idx}`, status: 'completed', endedAt: new Date(1_797_700_000_000 + idx * 60_000).toISOString() } as any,
            media: {
              modelId: 'm-1',
              lotId: 'l-1',
              skuId: 's-1',
              // Index 1 intentionally has null lengthMinutes -> MUST remain null (never coerced to 60!)
              lengthMinutes: idx === 1 ? null : 74,
              origin: 'blank-pool',
              snapshotSource: 'completion',
              descriptor: { brand: 'TDK', name: idx === 1 ? 'UD (未知)' : 'SA-X 74', edition: '1990', year: 1990, tapeType: 'II', format: 'cassette', identification: 'verified' },
            },
            visuals: {} as any,
          },
          plan: {
            id: `pv-${idx}`,
            draftId: isLinked ? importedDraft.macMasterDraftId : `other-draft-${idx}`,
            sequence: 1,
            createdAt: new Date(1_797_700_000_000 + idx * 60_000).toISOString(),
            contentHash: createHash('sha256').update(`plan-hash:${id}`).digest('hex'),
            status: 'frozen',
            physicalCopy: { physicalId: physId } as any,
            master: {
              title: isLinked ? '溯源实录带' : `实录磁带 ${idx + 1}`,
              contentHash: 'e'.repeat(64),
              content: {
                programType: 'compilation',
                tracks: isLinked
                  ? [
                      { trackId: importedDraft.trackIds[0]!, source: { sha256: 'a'.repeat(64), size: 100, technical: { sampleFrames: 44100 * 240 } }, metadata: { title: '原版第一首', artist: '歌手甲' } },
                      { trackId: importedDraft.trackIds[1]!, source: { sha256: 'b'.repeat(64), size: 100, technical: { sampleFrames: 44100 * 260 } }, metadata: { title: '原版第二首', artist: '歌手乙' } },
                    ]
                  : [],
              },
            } as any,
            layout: {
              timeline: {
                timebase: 'sample-frames',
                sampleRate: 44100,
                rounding: 'nearest-half-up-v1',
                sides: isLinked
                  ? [
                      {
                        name: 'A',
                        capacityFrames: 44100 * 2220,
                        leadInFrames: 0,
                        tailFrames: 0,
                        totalFrames: 44100 * 240,
                        tracks: [{ trackId: importedDraft.trackIds[0]!, sourceBindingId: 'b1', sourceSampleRate: 44100, sourceFrames: 44100 * 240, startFrame: 0, endFrame: 44100 * 240, gapAfterFrames: 0 }],
                      },
                      {
                        name: 'B',
                        capacityFrames: 44100 * 2220,
                        leadInFrames: 0,
                        tailFrames: 0,
                        totalFrames: 44100 * 260,
                        tracks: [{ trackId: importedDraft.trackIds[1]!, sourceBindingId: 'b2', sourceSampleRate: 44100, sourceFrames: 44100 * 260, startFrame: 0, endFrame: 44100 * 260, gapAfterFrames: 0 }],
                      },
                    ]
                  : [],
              },
            } as any,
          } as any,
          current: { physicalId: physId, revision: 1, physicalRevision: 1, knowledge: { state: 'confirmed-recording', recordingId: id } as any, latestAttempt: null, activeRerecordPermit: null },
        },
      };
    },
    async listRecordingPrints(recId) {
      if (recId === realRecIds[0]) {
        return {
          offset: 0,
          limit: 25,
          total: 1,
          hasMore: false,
          items: [
            {
              id: 'pj-0',
              state: 'ready',
              revision: 1,
              artifactId: 'art-real-0',
              errorCode: null,
              createdAt: '2026-12-20T01:00:00.000Z',
              updatedAt: '2026-12-20T01:00:00.000Z',
              request: {
                id: 'pr-0',
                recordingId: recId,
                recordingContentHash: 'f'.repeat(64),
                planVersionId: 'pv-0',
                planContentHash: 'c'.repeat(64),
                origin: 'completion',
                templateId: 'jc-design-v1',
                templateHash: '1'.repeat(64),
                factsHash: '2'.repeat(64),
                inputHash: fakeInputHash,
                designHash: '7'.repeat(64),
                createdAt: '2026-12-20T01:00:00.000Z',
              },
            },
          ],
        };
      }
      if (recId === realRecIds[2]) {
        return {
          offset: 0,
          limit: 25,
          total: 1,
          hasMore: false,
          items: [
            {
              id: 'pj-2',
              state: 'ready',
              revision: 1,
              artifactId: 'art-real-nopreview',
              errorCode: null,
              createdAt: '2026-12-20T01:00:00.000Z',
              updatedAt: '2026-12-20T01:00:00.000Z',
              request: {
                id: 'pr-2',
                recordingId: recId,
                recordingContentHash: 'f'.repeat(64),
                planVersionId: 'pv-2',
                planContentHash: 'c'.repeat(64),
                origin: 'completion',
                templateId: 'jp0-basic-v1',
                templateHash: '1'.repeat(64),
                factsHash: '2'.repeat(64),
                inputHash: fakeInputHash,
                createdAt: '2026-12-20T01:00:00.000Z',
              },
            },
          ],
        };
      }
      // Index 1 & others: UNPRINTED!
      return { offset: 0, limit: 25, total: 0, hasMore: false, items: [] };
    },
    async getRecordingPrint(_recId, artifactId) {
      if (artifactId === 'art-real-0') {
        return {
          artifact: { id: artifactId, pdfSha256: realPdfSha } as any,
          facts: {} as any,
          preview: { dataUrl: `data:image/png;base64,${Buffer.from(realPng.bytes).toString('base64')}`, width: 96, height: 144 },
        };
      }
      if (artifactId === 'art-real-nopreview') {
        return {
          artifact: { id: artifactId, pdfSha256: realPdfSha } as any,
          facts: {} as any,
          preview: null as any,
        };
      }
      throw new Error('PRINT_NOT_FOUND');
    },
  });

  // Also seed 75 sidecar physical tapes for owner (total = 35 real + 75 sidecar = 110 > 103!) + 2 for memberB
  for (let i = 1; i <= 75; i++) {
    store.upsertPhysicalTapeArchive(datasetId, owner, {
      physicalId: `MB-SIDE-${String(i).padStart(3, '0')}`,
      recordingArchiveId: `arch-side-${i}`,
      title: `边车带 ${i}`,
      spineText: `SIDE ${i}`,
      recordedAtMs: 1_797_600_000_000 + i * 1_000,
      updatedAtMs: 1_797_600_000_000 + i * 1_000,
      sourcePlaylistId: null,
      printStatus: 'unprinted',
      immutableArchive: true,
      tapeModel: { brand: 'Maxell', model: 'XLII 60', tapeType: 'Type II', lengthMinutes: 60 },
      currentPrint: null,
      printRevisions: [],
      sides: [],
    });
  }
  store.upsertPhysicalTapeArchive(datasetId, memberB.id, {
    physicalId: 'MB-B-ONLY-01',
    recordingArchiveId: 'arch-b-1',
    title: '成员B专属磁带',
    spineText: 'B01',
    recordedAtMs: 1_797_700_000_000,
    updatedAtMs: 1_797_700_000_000,
    sourcePlaylistId: null,
    printStatus: 'unprinted',
    immutableArchive: true,
    tapeModel: { brand: 'Sony', model: 'HF 90', tapeType: 'Type I', lengthMinutes: 90 },
    currentPrint: null,
    printRevisions: [],
    sides: [],
  });

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:gap34'; },
    async findTracksByIds() { return []; },
    async findTracksByTitle() { return []; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] }; },
  };

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    physicalArchiveBridge: realBridge,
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

  // 1. Complete pagination across ALL 110 merged physical tapes (35 real + 75 sidecar) with ZERO truncation!
  const seenIds = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  let firstCursor: string | null = null;
  while (true) {
    const qs = cursor ? `?limit=20&cursor=${encodeURIComponent(cursor)}` : '?limit=20';
    const res = await httpsRequest(baseUrl, `/mobile/v1/one/physical/tapes${qs}`, {
      headers: { Authorization: 'Bearer tok-a' },
    });
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body.total, 110);
    assert.ok(typeof body.shelfRevision === 'string' && body.shelfRevision.startsWith('ps:'));
    for (const item of body.items) {
      assert.ok(!item.physicalId.startsWith('MB-B-'), 'Member B tape leaked into owner shelf!');
      seenIds.add(item.physicalId);
    }
    pages += 1;
    if (!firstCursor) firstCursor = body.nextCursor;
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  assert.equal(seenIds.size, 110);
  assert.ok(seenIds.has('MB-REAL-001'));
  assert.ok(seenIds.has('MB-REAL-035'));
  assert.ok(seenIds.has('MB-SIDE-001'));
  assert.ok(seenIds.has('MB-SIDE-075'));
  assert.equal(pages, 6);

  // Member B sees ONLY their own 1 tape (0 owner real/sidecar tapes!)
  const bShelf = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes', { headers: { Authorization: 'Bearer tok-b' } })).json();
  assert.equal(bShelf.total, 1);
  assert.equal(bShelf.items[0].physicalId, 'MB-B-ONLY-01');

  // 2. Verify Gap 4 on MB-REAL-001 (printed + linked provenance), MB-REAL-002 (unprinted + unknown length null), MB-REAL-003 (missing preview)
  const d1 = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-REAL-001', { headers: { Authorization: 'Bearer tok-a' } })).json().tape;
  assert.equal(d1.printStatus, 'printed');
  assert.equal(d1.sourceDraftId, 'dr-origin-1');
  assert.equal(d1.sourcePlaylistId, 'pl-origin-99');
  assert.equal(d1.macMasterDraftId, importedDraft.macMasterDraftId);
  assert.equal(d1.currentPrint.pdfSha256, realPdfSha);
  assert.notEqual(d1.currentPrint.pdfSha256, fakeInputHash); // NEVER misassign inputHash to pdfSha256!
  assert.equal(d1.currentPrint.previewSha256, realPng.sha256);
  assert.equal(d1.currentPrint.previewAvailable, true);
  // Continuous 1-based positions across Side A + Side B & original frozen triples!
  assert.equal(d1.sides[0].tracks[0].position, 1);
  assert.equal(d1.sides[0].tracks[0].trackId, 'tr:orig-1');
  assert.equal(d1.sides[0].tracks[0].versionId, 'lv:orig-1');
  assert.equal(d1.sides[1].tracks[0].position, 2);
  assert.equal(d1.sides[1].tracks[0].trackId, 'tr:orig-2');
  assert.equal(d1.sides[1].tracks[0].versionId, 'lv:orig-2');

  const jc1 = await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-REAL-001/jcard?variant=thumbnail', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(jc1.status, 200);
  assert.equal(createHash('sha256').update(jc1.raw).digest('hex'), d1.currentPrint.previewSha256);
  assert.equal(jc1.headers['x-mousa-pdf-sha256'], realPdfSha);

  // MB-REAL-002: unprinted & unknown length -> lengthMinutes === null (NOT 60!), currentPrint === null, /jcard -> 404 JCARD_ASSET_UNAVAILABLE!
  const d2 = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-REAL-002', { headers: { Authorization: 'Bearer tok-a' } })).json().tape;
  assert.equal(d2.printStatus, 'unprinted');
  assert.equal(d2.currentPrint, null);
  assert.equal(d2.printRevisions.length, 0);
  assert.equal(d2.tapeModel.lengthMinutes, null);
  const jc2 = await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-REAL-002/jcard', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(jc2.status, 404);
  assert.equal(jc2.json().code, 'JCARD_ASSET_UNAVAILABLE');

  // MB-REAL-003: printed WITHOUT preview image -> previewAvailable=false, previewSha256=null, /jcard -> 404 JCARD_ASSET_UNAVAILABLE!
  const d3 = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-REAL-003', { headers: { Authorization: 'Bearer tok-a' } })).json().tape;
  assert.equal(d3.printStatus, 'printed');
  assert.equal(d3.currentPrint.previewAvailable, false);
  assert.equal(d3.currentPrint.previewSha256, null);
  assert.equal(d3.currentPrint.pdfSha256, realPdfSha);
  const jc3 = await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-REAL-003/jcard', {
    headers: { Authorization: 'Bearer tok-a' },
  });
  assert.equal(jc3.status, 404);
  assert.equal(jc3.json().code, 'JCARD_ASSET_UNAVAILABLE');

  // 3. Fail-closed 503 when real archive read fails (NEVER silently returns empty list!)
  simulateArchiveFailure = true;
  const errShelf = await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes', { headers: { Authorization: 'Bearer tok-a' } });
  assert.equal(errShelf.status, 503);
  assert.equal(errShelf.json().retryable, true);
  simulateArchiveFailure = false;

  // 4. Mid-paging shelf change -> 409 PHYSICAL_SHELF_CURSOR_EXPIRED!
  store.upsertPhysicalTapeArchive(datasetId, owner, {
    physicalId: 'MB-SIDE-NEW-999',
    recordingArchiveId: 'arch-side-999',
    title: '新增实录带',
    spineText: 'NEW',
    recordedAtMs: 1_797_999_000_000,
    updatedAtMs: 1_797_999_000_000,
    sourcePlaylistId: null,
    printStatus: 'unprinted',
    immutableArchive: true,
    tapeModel: { brand: 'TDK', model: 'SA 74', tapeType: 'Type II', lengthMinutes: 74 },
    currentPrint: null,
    printRevisions: [],
    sides: [],
  });
  const expiredShelf = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/physical/tapes?limit=20&cursor=${encodeURIComponent(firstCursor!)}`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(expiredShelf.status, 409);
  assert.equal(expiredShelf.json().code, 'PHYSICAL_SHELF_CURSOR_EXPIRED');
});
