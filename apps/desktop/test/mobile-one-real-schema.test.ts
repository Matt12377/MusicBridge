import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MOBILE_ONE_HEART_ABSENT_REVISION } from '@music-bridge/contracts';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { MobileServiceError, type MobileAuthService, type MobilePrincipal } from '../../../packages/bridge-core/src/mobile/types.js';
import { RecommendationsStore } from '../../../packages/bridge-core/src/recommendations/store.js';
import { FamilyDirectory } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend } from '../src/main/mobile-one-backend.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

function makeSyntheticFlac(
  totalBytes: number,
  fillByte: number,
  spec: { sampleRateHz: number; bitsPerSample: number; channels: number; totalFrames: number },
): Buffer {
  const buf = Buffer.alloc(totalBytes, fillByte);
  buf.write('fLaC', 0, 'ascii');
  buf[4] = 0x80; // last metadata block, type 0 = STREAMINFO
  buf[5] = 0x00;
  buf[6] = 0x00;
  buf[7] = 34;
  buf.writeUInt16BE(4096, 8);
  buf.writeUInt16BE(4096, 10);
  const sr = spec.sampleRateHz;
  const chBits = (spec.channels - 1) & 0x07;
  const bpsBits = (spec.bitsPerSample - 1) & 0x1f;
  const totalHigh4 = Math.floor(spec.totalFrames / 4_294_967_296) & 0x0f;
  const totalLow32 = spec.totalFrames >>> 0;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (chBits << 1) | ((bpsBits >>> 4) & 0x01);
  buf[21] = ((bpsBits & 0x0f) << 4) | totalHigh4;
  buf.writeUInt32BE(totalLow32, 22);
  return buf;
}

function generateSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'tls.key');
  const certPath = path.join(dir, 'tls.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
}

async function httpsRequest(
  baseUrl: string,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer; json(): any }> {
  const url = new URL(reqPath, baseUrl);
  const payload = opts.body === undefined ? undefined : Buffer.from(JSON.stringify(opts.body), 'utf8');
  return await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: opts.method ?? 'GET',
        rejectUnauthorized: false,
        headers: {
          ...(opts.headers ?? {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) } : {}),
        },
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
            json() { return JSON.parse(raw.toString('utf8')); },
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createRealCatalogSchema(db: DatabaseSync, includeScanTable: boolean): void {
  const catalogSrc = readFileSync(path.join(repoRoot, 'packages/bridge-core/src/collection/local-catalog-store.ts'), 'utf8');
  const sourceSrc = readFileSync(path.join(repoRoot, 'packages/bridge-core/src/recording/source-store.ts'), 'utf8');
  const sourceRootDdl = sourceSrc.match(/CREATE TABLE source_roots [^;]+;/);
  assert.ok(sourceRootDdl?.[0], 'source_roots DDL must exist');
  db.exec(sourceRootDdl[0]);
  const catalogDdls = catalogSrc.match(/CREATE TABLE local_catalog_[a-z_]+\([^'\n]+\) STRICT/g);
  assert.ok(catalogDdls && catalogDdls.length >= 8, 'all 8 local_catalog_* DDLs must exist');
  for (const ddl of catalogDdls) db.exec(ddl);

  if (includeScanTable) {
    const scanSrc = readFileSync(path.join(repoRoot, 'packages/bridge-core/src/collection/local-scan-store.ts'), 'utf8');
    const scanJobDdl = scanSrc.match(/CREATE TABLE local_scan_jobs\([^'\n]+\) STRICT/);
    const scanBatchDdl = scanSrc.match(/CREATE TABLE local_scan_batches\([^"\n]+\) STRICT/);
    const scanStateDdl = scanSrc.match(/CREATE TABLE local_scan_file_state\([^'\n]+\) STRICT/);
    assert.ok(scanJobDdl && scanBatchDdl && scanStateDdl);
    db.exec(scanJobDdl[0]);
    db.exec(scanBatchDdl[0]);
    db.exec(scanStateDdl[0]);
  }
}

function insertRow(db: DatabaseSync, table: string, ...values: unknown[]): void {
  const placeholders = values.map(() => '?').join(',');
  db.prepare(`INSERT INTO ${table} VALUES (${placeholders})`).run(...(values as any[]));
}

test('MO706-C8 真实工程 DDL 全链路回归：观察/覆盖合并、字符串分轨、账本增量/移动/删除、根授权、缺库与空库、权威 recordingId/heartRevision 与双版选版', async (t) => {
  const tmpBase = process.env.TMPDIR || os.tmpdir();
  const workDir = mkdtempSync(path.join(tmpBase, 'mousa-one-c8-real-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'library');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(libDir, 'dirA'), { recursive: true });
  mkdirSync(path.join(libDir, 'dirB'), { recursive: true });
  mkdirSync(path.join(libDir, 'hires'), { recursive: true });

  const serverId = randomUUID();
  const datasetId = randomUUID();
  const deviceId = randomUUID();

  // Real FamilyDirectory + RecommendationsStore backing heartsList & heartsToggle
  const familyDir = path.join(workDir, 'family');
  mkdirSync(familyDir, { recursive: true });
  const family = new FamilyDirectory(familyDir);
  const owner = family.current;
  family.inventory([{ deviceId, deviceEpoch: 1, deviceName: 'ZX706', revoked: false }]);

  const recStore = new RecommendationsStore(path.join(workDir, 'recommendations.sqlite'));
  t.after(() => recStore.close());

  let activeDataDir: string | null = path.join(workDir, 'nonexistent-data-dir');
  const port = createDesktopMobileOnePort({
    getDataDirectory: () => activeDataDir,
    async listHearts(req) {
      return recStore.listAggregatedHearts({
        accountDomain: owner,
        offset: req.offset,
        limit: req.limit,
        source: req.source,
      });
    },
    async toggleHeart(req) {
      const nowMs = Date.now();
      const summary = recStore.upsertRecordingWithSource({
        recordingId: req.recordingId,
        title: req.title ?? 'Unknown',
        artists: req.artists ?? ['未知艺人'],
        album: req.album,
        durationMs: req.durationMs,
        source: {
          sourceKind: req.sourceKind,
          sourceEntityId: req.sourceEntityId,
          playable: true,
        },
        nowMs,
      });
      const state = recStore.setHeartSourceState({
        accountDomain: owner,
        recordingId: summary.recordingId,
        sourceKind: req.sourceKind,
        sourceEntityId: req.sourceEntityId,
        entityLevel: 'track',
        liked: req.liked,
        nowMs,
        idempotencyKey: req.idempotencyKey,
      });
      return {
        recordingId: summary.recordingId,
        liked: req.liked,
        aggregatedLiked: state.aggregatedLiked,
        activeSources: state.activeSources,
        updatedAt: nowMs,
      } as any;
    },
    async getTrackLoudness() {
      return { found: false } as any;
    },
  });

  const store = new OneSyncStore(path.join(workDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const principal: MobilePrincipal = {
    serverId,
    datasetId,
    accountDomain: `local:${datasetId}`,
    deviceId,
    deviceEpoch: 1,
    generation: 1,
    accessTokenHash: 'h1',
    accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok: string) {
      if (tok === 'tok-one') return principal;
      throw new MobileServiceError(401, 'UNAUTHORIZED');
    },
    async assertCurrent() {},
  };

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
  const headers = { Authorization: 'Bearer tok-one' };

  // 1. Missing DB MUST return 503 BUSY (retryable) and MUST NOT masquerade as an empty catalog!
  const missingCatalog = await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta?limit=20', { headers });
  assert.equal(missingCatalog.status, 503);
  assert.equal(missingCatalog.json().code, 'BUSY');
  assert.equal(missingCatalog.json().retryable, true);
  assert.equal(missingCatalog.json().detail.reason, 'catalog_db_missing');

  const missingInbox = await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=20', { headers });
  assert.equal(missingInbox.status, 503);
  assert.equal(missingInbox.json().code, 'BUSY');

  // 2. Explicit empty catalog (real schema, 0 rows) MUST return 200 totalInSnapshot=0 cleanly!
  activeDataDir = dataDir;
  const dbPath = path.join(dataDir, 'collection.v1.sqlite');
  const db = new DatabaseSync(dbPath);
  t.after(() => { try { db.close(); } catch { /* ignore */ } });
  createRealCatalogSchema(db, true);

  const emptyCatalog = await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta?limit=20', { headers });
  assert.equal(emptyCatalog.status, 200);
  assert.equal(emptyCatalog.json().totalInSnapshot, 0);
  assert.deepEqual(emptyCatalog.json().upserts, []);
  assert.equal(emptyCatalog.json().resetRequired, false);

  // 3. Populate real audio files & real DTO rows matching engineering DDL
  const flac44 = makeSyntheticFlac(65_536, 0x41, { sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 4_233_600 });
  const flac96 = makeSyntheticFlac(81_920, 0x44, { sampleRateHz: 96000, bitsPerSample: 24, channels: 2, totalFrames: 9_216_000 });
  const corruptFlac = Buffer.from('NOT-A-FLAC-CORRUPT-HEADER-BYTES-00000000000000000000000000000000', 'utf8');
  writeFileSync(path.join(libDir, 'dirA', '01.flac'), flac44);
  writeFileSync(path.join(libDir, 'hires', '01_hires.flac'), flac96);
  writeFileSync(path.join(libDir, 'dirA', 'corrupt.flac'), corruptFlac);

  const sha44 = createHash('sha256').update(flac44).digest('hex');
  const sha96 = createHash('sha256').update(flac96).digest('hex');
  const shaCorrupt = createHash('sha256').update(corruptFlac).digest('hex');

  const sourceRootId = randomUUID();
  const rootId = randomUUID();
  const asset44Id = randomUUID();
  const asset96Id = randomUUID();
  const assetCorruptId = randomUUID();
  const track44Id = randomUUID();
  const track96Id = randomUUID();
  const trackSegValidId = randomUUID();
  const trackSegBrokenId = randomUUID();
  const trackCorruptId = randomUUID();

  const libRealDir = realpathSync(libDir);
  const libDirStat = lstatSync(libRealDir, { bigint: true });
  insertRow(
    db,
    'source_roots',
    sourceRootId,
    JSON.stringify({
      id: sourceRootId,
      label: '主试验盘',
      authorized: true,
      path: libRealDir,
      dev: String(libDirStat.dev),
      ino: String(libDirStat.ino),
    }),
  );
  insertRow(db, 'local_catalog_roots', rootId, sourceRootId, JSON.stringify({ id: rootId, sourceRootId, role: 'library', revision: '1' }));

  const asset44Obj = { id: asset44Id, libraryRootId: rootId, sourceRootId, rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: '4233600', timebaseHz: 44100 };
  const asset96Obj = { id: asset96Id, libraryRootId: rootId, sourceRootId, rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: '9216000', timebaseHz: 96000 };
  const assetCorruptObj = { id: assetCorruptId, libraryRootId: rootId, sourceRootId, rootRevision: '1', fileRevision: '1', locationRevision: '1', sampleFrames: null, timebaseHz: null };

  insertRow(db, 'local_catalog_assets', asset44Id, rootId, sourceRootId, 'dirA/01.flac', sha44, JSON.stringify(asset44Obj));
  insertRow(db, 'local_catalog_assets', asset96Id, rootId, sourceRootId, 'hires/01_hires.flac', sha96, JSON.stringify(asset96Obj));
  insertRow(db, 'local_catalog_assets', assetCorruptId, rootId, sourceRootId, 'dirA/corrupt.flac', shaCorrupt, JSON.stringify(assetCorruptObj));

  // Register assets & tracks in real local_catalog_ledger (so move & delete reconstruction has full history!)
  const pushLedger = (op: string, req: unknown, res: unknown) => {
    const cmdId = randomUUID();
    insertRow(db, 'local_catalog_ledger', cmdId, '0'.repeat(64), op, JSON.stringify({ commandId: cmdId, ...(req as object) }), JSON.stringify(res), '2026-12-20T05:00:00.000Z');
  };
  pushLedger('register-asset', { libraryRootId: rootId, expectedRootRevision: '1', relative: 'dirA/01.flac', sha256: sha44, sampleFrames: '4233600', timebaseHz: 44100 }, asset44Obj);
  pushLedger('register-asset', { libraryRootId: rootId, expectedRootRevision: '1', relative: 'hires/01_hires.flac', sha256: sha96, sampleFrames: '9216000', timebaseHz: 96000 }, asset96Obj);
  pushLedger('register-asset', { libraryRootId: rootId, expectedRootRevision: '1', relative: 'dirA/corrupt.flac', sha256: shaCorrupt, sampleFrames: null, timebaseHz: null }, assetCorruptObj);

  const track44Obj = { id: track44Id, assetId: asset44Id, selectionRevision: '1', segment: null };
  const track96Obj = { id: track96Id, assetId: asset96Id, selectionRevision: '1', segment: null };
  const trackSegValidObj = {
    id: trackSegValidId,
    assetId: asset44Id,
    selectionRevision: '1',
    segment: { id: randomUUID(), startFrame: '44100', endFrameExclusive: '132300', timebaseHz: 44100 },
  };
  const trackSegBrokenObj = {
    id: trackSegBrokenId,
    assetId: asset44Id,
    selectionRevision: '1',
    segment: { id: randomUUID(), startFrame: '132300', endFrameExclusive: '44100', timebaseHz: 44100 }, // invalid inverted range
  };
  const trackCorruptObj = { id: trackCorruptId, assetId: assetCorruptId, selectionRevision: '1', segment: null };

  for (const tr of [track44Obj, track96Obj, trackSegValidObj, trackSegBrokenObj, trackCorruptObj]) {
    insertRow(db, 'local_catalog_tracks', tr.id, tr.assetId, JSON.stringify(tr));
    pushLedger('create-track', { assetId: tr.assetId, segment: tr.segment }, tr);
  }

  // Observations: two partial observations on track44 (verifying field-level accumulation!)
  const obs44a = { id: randomUUID(), trackId: track44Id, revision: '1', source: 'tag', parserVersion: 'v1', fields: { title: '初光', artist: '测试艺术家', album: '初光 [CD版]' } };
  const obs44b = { id: randomUUID(), trackId: track44Id, revision: '2', source: 'tag', parserVersion: 'v2', fields: { albumArtist: '测试艺术家' } };
  const obs96 = { id: randomUUID(), trackId: track96Id, revision: '1', source: 'tag', parserVersion: 'v1', fields: { title: '初光', artist: '测试艺术家', album: '初光 [Hi-Res 24bit]' } };
  const obsSeg = { id: randomUUID(), trackId: trackSegValidId, revision: '1', source: 'tag', parserVersion: 'v1', fields: { title: '整轨分曲一', artist: '测试艺术家', album: '整轨专辑' } };
  const obsBrokenSeg = { id: randomUUID(), trackId: trackSegBrokenId, revision: '1', source: 'tag', parserVersion: 'v1', fields: { title: '坏分轨曲', artist: '测试艺术家', album: '整轨专辑' } };
  const obsCorrupt = { id: randomUUID(), trackId: trackCorruptId, revision: '1', source: 'tag', parserVersion: 'v1', fields: { title: '损坏音频', artist: '测试艺术家', album: '异常专辑' } };

  for (const obs of [obs44a, obs44b, obs96, obsSeg, obsBrokenSeg, obsCorrupt]) {
    insertRow(db, 'local_catalog_observations', obs.id, obs.trackId, JSON.stringify(obs));
    pushLedger('observe-metadata', { trackId: obs.trackId, source: obs.source, parserVersion: obs.parserVersion, fields: obs.fields }, obs);
  }

  // Seed local_scan_file_state ONLY for asset44 to prove DB-sourced technical specs work alongside header-fallback for asset96!
  const scanJobId = randomUUID();
  const scanBatchId = randomUUID();
  insertRow(db, 'local_scan_jobs', scanJobId, datasetId, rootId, sourceRootId, 'v1', JSON.stringify({ id: scanJobId }));
  insertRow(db, 'local_scan_batches', scanBatchId, scanJobId, '0'.repeat(64), '{}', 'committed', '{}');
  insertRow(
    db,
    'local_scan_file_state',
    rootId,
    'dirA/01.flac',
    scanJobId,
    scanBatchId,
    asset44Id,
    track44Id,
    JSON.stringify({
      outcome: 'accepted',
      readFacts: {
        technical: {
          container: 'FLAC',
          codec: 'FLAC',
          lossless: true,
          sampleRateHz: 44100,
          channels: 2,
          bitsPerSample: 16,
          durationSeconds: 96,
          evidence: 'bounded-parser-reported',
        },
      },
    }),
  );

  // 4. Snapshot pagination (limit=2) & mid-snapshot revision drift check
  const snapP1 = (await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta?limit=2&includeUnavailable=1', { headers })).json();
  assert.equal(snapP1.mode, 'snapshot');
  assert.equal(snapP1.totalInSnapshot, 5);
  assert.equal(snapP1.hasMore, true);
  assert.ok(snapP1.nextCursor);

  // Pull full snapshot in one page (limit=50)
  const fullSnap = (await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1', { headers })).json();
  assert.equal(fullSnap.totalInSnapshot, 5);
  assert.equal(fullSnap.hasMore, false);
  const byUuid = new Map<string, any>(fullSnap.upserts.map((u: any) => [u.localTrackUuid, u]));

  const u44 = byUuid.get(track44Id)!;
  const u96 = byUuid.get(track96Id)!;
  const uSeg = byUuid.get(trackSegValidId)!;
  const uBrokenSeg = byUuid.get(trackSegBrokenId)!;
  const uCorrupt = byUuid.get(trackCorruptId)!;

  // Verify merged observations, audio specs, authoritative recordingId, and fail-closed segments
  assert.equal(u44.title, '初光');
  assert.deepEqual(u44.artists, ['测试艺术家']);
  assert.equal(u44.albumArtist, '测试艺术家');
  assert.deepEqual([u44.audio.sampleRateHz, u44.audio.bitsPerSample, u44.audio.channels, u44.audio.totalFrames], [44100, 16, 2, 4_233_600]);
  assert.equal(u44.durationMs, 96_000);
  assert.ok(u44.recordingId && u44.recordingId.startsWith('rec:'));

  assert.equal(u96.title, '初光');
  assert.deepEqual([u96.audio.sampleRateHz, u96.audio.bitsPerSample, u96.audio.channels, u96.audio.totalFrames], [96000, 24, 2, 9_216_000]);
  assert.equal(u96.recordingId, u44.recordingId, 'same song (44.1/16 and 96/24, 96s) MUST share the exact authoritative recordingId');

  // Valid decimal-string segment
  assert.equal(uSeg.isCueSegment, true);
  assert.deepEqual(uSeg.cueRange, { startFrame: 44100, endFrame: 132300, timebaseHz: 44100 });
  assert.equal(uSeg.durationMs, 2000);
  assert.equal(uSeg.originalEligible, false);
  assert.equal(uSeg.originalIneligibleReason, 'cue_segment_not_yet_supported');

  // Malformed segment MUST fail closed (never play full master!)
  assert.equal(uBrokenSeg.isCueSegment, true);
  assert.equal(uBrokenSeg.cueRange, null);
  assert.equal(uBrokenSeg.available, false);
  assert.equal(uBrokenSeg.originalEligible, false);

  // Corrupt audio file MUST NOT invent fake audio specs and MUST reject original meta!
  assert.equal(uCorrupt.audio.sampleRateHz, null);
  assert.equal(uCorrupt.audio.bitsPerSample, null);
  assert.equal(uCorrupt.audio.channels, null);
  const corruptMeta = await httpsRequest(baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(uCorrupt.trackId)}/meta`, { headers });
  assert.equal(corruptMeta.status, 409);
  assert.equal(corruptMeta.json().code, 'ORIGINAL_NOT_ELIGIBLE');

  // 5. Formal edition selection (`/tracks/editions`) + manual send -> offline heart sync + two-edition disambiguation by recording
  const edByTitle = (await httpsRequest(baseUrl, '/mobile/v1/one/tracks/editions', {
    method: 'POST',
    headers,
    body: { titleQuery: '初光', includeUnavailable: true },
  })).json();
  assert.equal(edByTitle.items.length, 2);
  for (const item of edByTitle.items) {
    assert.equal(item.recordingId, u44.recordingId);
    assert.equal(item.heartRevision, MOBILE_ONE_HEART_ABSENT_REVISION);
    assert.equal(item.original.eligible, true);
    assert.ok(item.audio.sampleRateHz && item.audio.bitsPerSample && item.audio.channels && item.audio.totalFrames);
  }

  // Lookup by recordingId BEFORE any heart exists -> STILL discovers both local editions!
  const edByRec = (await httpsRequest(baseUrl, '/mobile/v1/one/tracks/editions', {
    method: 'POST',
    headers,
    body: { recordingIds: [u44.recordingId], includeUnavailable: true },
  })).json();
  assert.equal(edByRec.items.length, 2);

  // Manual send Edition 2 (96kHz/24-bit) -> inbox carries authoritative recordingId + hr:absent + exact specs
  const sendRes = await httpsRequest(baseUrl, '/mobile/v1/one/inbox/send', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': `send-${randomUUID()}` },
    body: { items: [{ trackId: u96.trackId, versionId: u96.versionId, contentRevision: u96.contentRevision }] },
  });
  assert.equal(sendRes.status, 200);
  assert.equal(sendRes.json().accepted.length, 1);

  const inboxAfterSend = (await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=20', { headers })).json();
  assert.equal(inboxAfterSend.items.length, 1);
  assert.equal(inboxAfterSend.items[0].trackId, u96.trackId);
  assert.equal(inboxAfterSend.items[0].recordingId, u44.recordingId);
  assert.equal(inboxAfterSend.items[0].heartRevision, MOBILE_ONE_HEART_ABSENT_REVISION);
  assert.equal(inboxAfterSend.items[0].edition.audio.sampleRateHz, 96000);
  assert.equal(inboxAfterSend.items[0].edition.audio.bitsPerSample, 24);

  // Offline heart of manually-sent Edition 2 -> syncs cleanly and keeps manual edition selected!
  const heartManual = await httpsRequest(baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': `heart-${randomUUID()}` },
    body: {
      recordingId: u44.recordingId,
      trackId: u96.trackId,
      versionId: u96.versionId,
      contentRevision: u96.contentRevision,
      liked: true,
      expectedHeartRevision: MOBILE_ONE_HEART_ABSENT_REVISION,
    },
  });
  assert.equal(heartManual.status, 200);
  assert.equal(heartManual.json().resolutionState, 'resolved_original');
  assert.equal(heartManual.json().preferredEdition.trackId, u96.trackId);
  const liveHeartRev: string = heartManual.json().heartRevision;
  assert.notEqual(liveHeartRev, MOBILE_ONE_HEART_ABSENT_REVISION);

  const inboxAfterOfflineHeart = (await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=20', { headers })).json();
  assert.equal(inboxAfterOfflineHeart.items.length, 1);
  assert.equal(inboxAfterOfflineHeart.items[0].trackId, u96.trackId);
  const retKinds = inboxAfterOfflineHeart.items[0].retentionReasons.map((r: any) => r.kind).sort();
  assert.deepEqual(retKinds, ['heart', 'manual_send']);

  // Stale offline heart using old hr:absent -> 409 HEART_REVISION_CONFLICT
  const staleHeart = await httpsRequest(baseUrl, '/mobile/v1/one/hearts/set', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': `stale-${randomUUID()}` },
    body: { recordingId: u44.recordingId, liked: false, expectedHeartRevision: MOBILE_ONE_HEART_ABSENT_REVISION },
  });
  assert.equal(staleHeart.status, 409);
  assert.equal(staleHeart.json().code, 'HEART_REVISION_CONFLICT');

  // Clear edition preference -> two editions of same recording MUST require explicit choice (`edition_selection_required`)!
  const clearPref = await httpsRequest(baseUrl, '/mobile/v1/one/hearts/edition-preference', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': `clr-${randomUUID()}` },
    body: { recordingId: u44.recordingId, trackId: null, expectedHeartRevision: liveHeartRev },
  });
  assert.equal(clearPref.status, 200);
  assert.equal(clearPref.json().resolutionState, 'edition_selection_required');

  const inboxAmbiguous = (await httpsRequest(baseUrl, '/mobile/v1/one/inbox?limit=20', { headers })).json();
  const ambigItem = inboxAmbiguous.items.find((i: any) => i.resolutionState === 'edition_selection_required');
  assert.ok(ambigItem, 'heart without edition preference must surface edition_selection_required across both local editions');
  assert.equal(ambigItem.candidates.length, 2);

  // Pick Edition 1 (44.1/16) explicitly by recording -> resolves cleanly to Edition 1!
  const pickEd1 = await httpsRequest(baseUrl, '/mobile/v1/one/hearts/edition-preference', {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': `pick1-${randomUUID()}` },
    body: { recordingId: u44.recordingId, trackId: u44.trackId, expectedHeartRevision: ambigItem.heartRevision },
  });
  assert.equal(pickEd1.status, 200);
  assert.equal(pickEd1.json().resolutionState, 'resolved_original');

  // Verify external NetEase-only heart (ZERO local sources in heart_ledger!) still discovers BOTH local editions by authoritative recordingId!
  const neteaseRecSummary = recStore.upsertRecordingWithSource({
    recordingId: u44.recordingId,
    title: '初光',
    artists: ['测试艺术家'],
    album: '在线专辑',
    durationMs: 96_000,
    source: { sourceKind: 'netease', sourceEntityId: 'ne-chuguang-01', playable: true },
    nowMs: Date.now(),
  });
  assert.equal(neteaseRecSummary.recordingId, u44.recordingId);
  const foundByRec = await port.findTracksByRecordingIds(datasetId, [u44.recordingId], new AbortController().signal);
  const localMatchesForRec = (foundByRec.get(u44.recordingId) ?? []).filter((tr) => tr.source === 'local');
  assert.equal(localMatchesForRec.length, 2, 'findTracksByRecordingIds must discover both local editions even from a NetEase heart');

  // 6. Incremental delta tests:
  // 6a. `override-metadata` keeps `mt` trackId stable, updates title & search consistency, AND expires mid-snapshot cursor!
  const ovObj = { trackId: track96Id, revision: '2', fields: { title: '初光重订版' } };
  insertRow(db, 'local_catalog_overrides', track96Id, JSON.stringify(ovObj));
  pushLedger('override-metadata', { trackId: track96Id, expectedRevision: null, fields: ovObj.fields }, ovObj);

  // Mid-snapshot cursor from snapP1 MUST now return 409 CATALOG_CURSOR_EXPIRED (forcing staged rollback), while existing original remains usable!
  const driftedSnapP2 = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/catalog/delta?limit=2&includeUnavailable=1&sinceCursor=${encodeURIComponent(snapP1.nextCursor)}`,
    { headers },
  );
  assert.equal(driftedSnapP2.status, 409);
  assert.equal(driftedSnapP2.json().code, 'CATALOG_CURSOR_EXPIRED');

  const stillPlayableMeta = await httpsRequest(baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(u44.trackId)}/meta`, { headers });
  assert.equal(stillPlayableMeta.status, 200);
  assert.equal(stillPlayableMeta.json().sha256, sha44);

  // Delta from fullSnap.nextCursor picks up override-metadata WITHOUT reset!
  const deltaOv = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1&sinceCursor=${encodeURIComponent(fullSnap.nextCursor)}`,
    { headers },
  )).json();
  assert.equal(deltaOv.mode, 'delta');
  assert.equal(deltaOv.resetRequired, false);
  assert.equal(deltaOv.upserts.length, 1);
  assert.equal(deltaOv.upserts[0].title, '初光重订版');
  assert.equal(deltaOv.upserts[0].trackId, u96.trackId, 'override-metadata MUST preserve mt trackId');

  // Search consistency: overridden track96 matches "初光重订版" (1 result), NOT stale observation "初光" (only track44 matches "初光")
  const searchRenamed = await port.findTracksByTitle(datasetId, '初光重订版', true, new AbortController().signal);
  assert.equal(searchRenamed.length, 1);
  assert.equal(searchRenamed[0]!.localTrackUuid, track96Id);

  // 6b. `move-asset` (`dirA/01.flac` -> `dirB/01.flac`): MUST emit exact old `mt:` in tombstones AND new `mt:` in upserts with SAME localTrackUuid & versionId!
  writeFileSync(path.join(libDir, 'dirB', '01.flac'), flac44);
  const movedAsset44 = { ...asset44Obj, locationRevision: '2' };
  db.prepare('UPDATE local_catalog_assets SET relative=?, data=? WHERE id=?').run('dirB/01.flac', JSON.stringify(movedAsset44), asset44Id);
  pushLedger('move-asset', { assetId: asset44Id, expectedLocationRevision: '1', expectedRootRevision: '1', relative: 'dirB/01.flac' }, movedAsset44);

  const deltaMove = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1&sinceCursor=${encodeURIComponent(deltaOv.nextCursor)}`,
    { headers },
  )).json();
  assert.equal(deltaMove.mode, 'delta');
  assert.equal(deltaMove.resetRequired, false);
  const movedU44 = deltaMove.upserts.find((u: any) => u.localTrackUuid === track44Id);
  assert.ok(movedU44, 'moved track must appear in upserts');
  assert.notEqual(movedU44.trackId, u44.trackId, 'directory move must produce new groupHash mt key');
  assert.equal(movedU44.versionId, u44.versionId, 'directory move must preserve versionId');
  assert.ok(deltaMove.tombstones.includes(u44.trackId), 'tombstones MUST contain exact old mt key for moved track');

  // 6c. `delete-track`: deleting trackCorrupt MUST emit its exact prior `mt:` key in tombstones (never malformed `lt:`!)
  db.prepare('DELETE FROM local_catalog_observations WHERE track_id=?').run(trackCorruptId);
  db.prepare('DELETE FROM local_catalog_tracks WHERE id=?').run(trackCorruptId);
  pushLedger('delete-track', { trackId: trackCorruptId }, { trackId: trackCorruptId });

  const deltaDelete = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1&sinceCursor=${encodeURIComponent(deltaMove.nextCursor)}`,
    { headers },
  )).json();
  assert.equal(deltaDelete.mode, 'delta');
  assert.equal(deltaDelete.resetRequired, false);
  assert.deepEqual(deltaDelete.tombstones, [uCorrupt.trackId]);

  // 6d. Unknown ledger operation MUST fail closed (`409 CATALOG_CURSOR_EXPIRED`), NEVER silently skip!
  pushLedger('unknown-future-bulk-op', { scope: 'all' }, { ok: true });
  const deltaUnknown = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1&sinceCursor=${encodeURIComponent(deltaDelete.nextCursor)}`,
    { headers },
  );
  assert.equal(deltaUnknown.status, 409);
  assert.equal(deltaUnknown.json().code, 'CATALOG_CURSOR_EXPIRED');

  // Re-align snapshot after unknown op -> clean cursor
  const snapAfterUnknown = (await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1', { headers })).json();
  assert.equal(snapAfterUnknown.resetRequired, false);

  // 6e. Revoking `source_roots.authorized = false` (without touching local_catalog_ledger!) MUST:
  //     (i) immediately invalidate delta cursor via rootsFingerprint -> 409 CATALOG_CURSOR_EXPIRED
  //     (ii) mark tracks `available: false`, `originalEligible: false` and block `/originals/:id/file` with 409!
  db.prepare('UPDATE source_roots SET data=? WHERE id=?').run(
    JSON.stringify({
      id: sourceRootId,
      label: '主试验盘',
      authorized: false,
      path: libRealDir,
      dev: String(libDirStat.dev),
      ino: String(libDirStat.ino),
    }),
    sourceRootId,
  );
  const deltaAfterRevokeRoot = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1&sinceCursor=${encodeURIComponent(snapAfterUnknown.nextCursor)}`,
    { headers },
  );
  assert.equal(deltaAfterRevokeRoot.status, 409);
  assert.equal(deltaAfterRevokeRoot.json().code, 'CATALOG_CURSOR_EXPIRED');

  const snapRevokedRoot = (await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta?limit=50&includeUnavailable=1', { headers })).json();
  for (const item of snapRevokedRoot.upserts) {
    assert.equal(item.available, false);
    assert.equal(item.originalEligible, false);
    if (!item.isCueSegment) {
      assert.equal(item.originalIneligibleReason, 'source_unavailable');
    }
  }
  const blockedOriginal = await httpsRequest(baseUrl, `/mobile/v1/one/originals/${encodeURIComponent(movedU44.trackId)}/file`, { headers });
  assert.equal(blockedOriginal.status, 409);
  assert.equal(blockedOriginal.json().code, 'ORIGINAL_NOT_ELIGIBLE');
});
