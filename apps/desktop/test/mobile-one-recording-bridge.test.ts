import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { createMousaOneDesktopService, installMousaOneDesktopHandlers } from '../src/main/mousa-one-desktop-ipc.js';
import {
  createReadonlyPhysicalTapeArchiveBridge,
  importOneDraftIntoCollectionDb,
} from '../src/main/mobile-one-recording-bridge.js';
import { createMousaOneClient } from '../src/preload/mousa-one-client.js';
import { renderOneDeterministicPng } from '../../../packages/bridge-core/src/mobile/one-batch4-assets.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { createMasterDraftsRepository, masterDraftsMigration } from '../../../packages/bridge-core/src/recording/drafts.js';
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

test('MO-11/12 桌面收尾：送录草稿人工确认导入真实 Mac master_drafts 工作台（禁自动起录）+ 真实实体带架与多版 J-Card 只读桥接（禁自动打印）', async (t) => {
  const workDir = createTempDir('mb-one-rec-bridge-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });

  // 1. Initialize real Mac Recording Workbench `master_drafts` SQLite schema in isolated temp dir
  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');
  {
    const initDb = new DatabaseSync(collectionDbPath);
    initDb.exec(masterDraftsMigration);
    initDb.close();
  }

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

  const principals = new Map<string, MobilePrincipal>([
    ['tok-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok) { const p = principals.get(tok); if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED'); return p; },
    async assertCurrent() {},
  };

  const track1Sha = 'a'.repeat(64);
  const track2Sha = 'b'.repeat(64);
  const planContentHash = 'c'.repeat(64);
  const catalog = new Map<string, MobileOneCatalogTrackRecord>([
    ['tr-real-1', {
      datasetId, source: 'local', trackId: 'tr-real-1', localTrackUuid: 'tr-real-1', sourceItemId: 'tr-real-1',
      assetId: 'a1', recordingId: 'r1', versionId: `lv:${track1Sha}`, contentRevision: `lc:${planContentHash}`, fileRevision: '1',
      title: '实录第一曲', artists: ['歌手甲'], album: '实录专辑', albumArtist: '歌手甲', editionLabel: 'FLAC',
      durationMs: 240_000, audio: { container: 'flac', codec: 'flac', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 900, lossless: true, totalFrames: 10_584_000 },
      isCueSegment: false, cueRange: null, sourceRootPath: null, relativePath: null, available: true,
    }],
    ['tr-real-2', {
      datasetId, source: 'local', trackId: 'tr-real-2', localTrackUuid: 'tr-real-2', sourceItemId: 'tr-real-2',
      assetId: 'a2', recordingId: 'r2', versionId: 'lv:MUTATED-NEW-VER', contentRevision: 'lc:MUTATED', fileRevision: '2',
      title: '实录第二曲（已换版）', artists: ['歌手乙'], album: '实录专辑', albumArtist: '歌手乙', editionLabel: 'FLAC',
      durationMs: 260_000, audio: { container: 'flac', codec: 'flac', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 900, lossless: true, totalFrames: 11_466_000 },
      isCueSegment: false, cueRange: null, sourceRootPath: null, relativePath: null, available: true,
    }],
  ]);

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:1'; },
    async findTracksByIds(_ds, ids) { return ids.map((id) => catalog.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x)); },
    async findTracksByTitle() { return [...catalog.values()]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() { return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] }; },
  };

  // 2. Real Mac Recording Archive + Multi-Version Stored J-Card Read-Only Bridge (ZERO print/export mutations)
  const storedPngRev1 = renderOneDeterministicPng({ width: 96, height: 96, paletteHex: ['#1A2B3C', '#556677'], variant: 'front', seed: 'real-jcard-rev1' });
  const storedPngRev2 = renderOneDeterministicPng({ width: 96, height: 96, paletteHex: ['#D96B27', '#1B7F79'], variant: 'front', seed: 'real-jcard-rev2' });
  const recId = randomUUID();
  const artId1 = randomUUID();
  const artId2 = randomUUID();
  const physId = 'MB-C-2026-REAL-01';

  const realArchiveBridge = createReadonlyPhysicalTapeArchiveBridge({
    async listRecordingRecords() {
      return {
        offset: 0,
        limit: 25,
        total: 1,
        hasMore: false,
        items: [{
          id: recId, physicalId: physId, attemptId: randomUUID(), planVersionId: randomUUID(),
          completedAt: '2026-12-19T10:00:00.000Z', title: '冬夜真实实录', format: 'cassette',
          modelId: 'm1', mediaBrand: 'TDK', mediaSeries: 'SA-X 90',
        }],
      };
    },
    async getRecordingRecord(id) {
      if (id !== recId) return { record: null };
      return {
        record: {
          record: {
            schemaVersion: 2,
            id: recId,
            createdAt: '2026-12-19T10:00:00.000Z',
            contentHash: 'f'.repeat(64),
            printRequestId: null,
            completion: {
              id: randomUUID(), status: 'completed', phase: 'finished', softwarePlaybackComplete: true,
              endedAt: '2026-12-19T10:00:00.000Z', physicalRecordingConfirmedAt: '2026-12-19T10:01:00.000Z',
              finalVerificationCompleteAt: '2026-12-19T10:02:00.000Z',
            } as any,
            media: {
              modelId: 'm1', lotId: 'l1', skuId: 's1', lengthMinutes: 90, origin: 'blank-pool',
              snapshotSource: 'completion',
              descriptor: { brand: 'TDK', name: 'SA-X 90', edition: '1990', year: 1990, tapeType: 'II', format: 'cassette', identification: 'verified' },
            },
            visuals: {} as any,
          },
          plan: {
            id: randomUUID(),
            draftId: randomUUID(),
            sequence: 1,
            createdAt: '2026-12-19T09:00:00.000Z',
            contentHash: planContentHash,
            status: 'frozen',
            physicalCopy: { physicalId: physId } as any,
            master: {
              title: '冬夜真实实录',
              contentHash: 'e'.repeat(64),
              content: {
                programType: 'playlist',
                tracks: [
                  { trackId: 'tr-real-1', source: { sha256: track1Sha, size: 1024, technical: { sampleFrames: 44100 * 240, frameEvidence: 'container-declared' } }, metadata: { title: '实录第一曲', artist: '歌手甲', album: '实录专辑' } },
                  { trackId: 'tr-real-2', source: { sha256: track2Sha, size: 1024, technical: { sampleFrames: 44100 * 260, frameEvidence: 'container-declared' } }, metadata: { title: '实录第二曲', artist: '歌手乙', album: '实录专辑' } },
                  { trackId: 'tr-deleted-3', source: { sha256: '9'.repeat(64), size: 1024, technical: { sampleFrames: 44100 * 200, frameEvidence: 'container-declared' } }, metadata: { title: '已删原件曲', artist: '歌手丙', album: '实录专辑' } },
                ],
              },
            } as any,
            layout: {
              timeline: {
                timebase: 'sample-frames',
                sampleRate: 44100,
                rounding: 'nearest-half-up-v1',
                sides: [
                  {
                    name: 'A',
                    capacityFrames: 44100 * 2700,
                    leadInFrames: 0,
                    tailFrames: 0,
                    totalFrames: 44100 * 700,
                    tracks: [
                      { trackId: 'tr-real-1', sourceBindingId: 'b1', sourceSampleRate: 44100, sourceFrames: 44100 * 240, startFrame: 0, endFrame: 44100 * 240, gapAfterFrames: 0 },
                      { trackId: 'tr-real-2', sourceBindingId: 'b2', sourceSampleRate: 44100, sourceFrames: 44100 * 260, startFrame: 44100 * 240, endFrame: 44100 * 500, gapAfterFrames: 0 },
                      { trackId: 'tr-deleted-3', sourceBindingId: 'b3', sourceSampleRate: 44100, sourceFrames: 44100 * 200, startFrame: 44100 * 500, endFrame: 44100 * 700, gapAfterFrames: 0 },
                    ],
                  },
                ],
              },
            } as any,
          } as any,
          current: { physicalId: physId, revision: 1, physicalRevision: 1, knowledge: { state: 'confirmed-recording', recordingId: recId, confirmedAt: '2026-12-19T10:01:00.000Z', evidence: { kind: 'completed-attempt', attemptId: randomUUID(), revision: 1 } }, latestAttempt: null, activeRerecordPermit: null },
        },
      };
    },
    async listRecordingPrints(rId) {
      if (rId !== recId) return { offset: 0, limit: 25, total: 0, hasMore: false, items: [] };
      return {
        offset: 0,
        limit: 25,
        total: 2,
        hasMore: false,
        items: [
          {
            id: randomUUID(), state: 'ready', revision: 1, artifactId: artId1, errorCode: null,
            createdAt: '2026-12-19T10:10:00.000Z', updatedAt: '2026-12-19T10:11:00.000Z',
            request: { id: randomUUID(), recordingId: recId, recordingContentHash: 'f'.repeat(64), planVersionId: randomUUID(), planContentHash, origin: 'completion', templateId: 'jp0-basic-v1', templateHash: '1'.repeat(64), factsHash: '2'.repeat(64), inputHash: '3'.repeat(64), createdAt: '2026-12-19T10:10:00.000Z' },
          },
          {
            id: randomUUID(), state: 'ready', revision: 1, artifactId: artId2, errorCode: null,
            createdAt: '2026-12-19T11:10:00.000Z', updatedAt: '2026-12-19T11:11:00.000Z',
            request: { id: randomUUID(), recordingId: recId, recordingContentHash: 'f'.repeat(64), planVersionId: randomUUID(), planContentHash, origin: 'manual-version', templateId: 'jc-design-v1', templateHash: '4'.repeat(64), factsHash: '5'.repeat(64), inputHash: '6'.repeat(64), designHash: '7'.repeat(64), createdAt: '2026-12-19T11:10:00.000Z' },
          },
        ],
      };
    },
    async getRecordingPrint(_rId, artifactId) {
      const png = artifactId === artId1 ? storedPngRev1 : storedPngRev2;
      return {
        artifact: { id: artifactId } as any,
        facts: {} as any,
        preview: {
          dataUrl: `data:image/png;base64,${Buffer.from(png.bytes).toString('base64')}`,
          width: 96,
          height: 96,
        },
      };
    },
  });

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    physicalArchiveBridge: realArchiveBridge,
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

  // Verify read-only real physical tape bridge & stored multi-version J-Card PNG bytes over live TLS HTTPS
  const listA = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes', { headers: { Authorization: 'Bearer tok-a' } })).json();
  assert.equal(listA.total, 1);
  assert.equal(listA.items[0].physicalId, physId);
  assert.equal(listA.items[0].tapeModel.brand, 'TDK');
  assert.equal(listA.items[0].currentPrint.templateId, 'jc-design-v1');
  assert.equal(listA.items[0].currentPrint.printRevision, 2);
  assert.equal(listA.items[0].printRevisions.length, 2);

  // Live provenance check on archived real tape
  const detailA = (await httpsRequest(baseUrl, `/mobile/v1/one/physical/tapes/${encodeURIComponent(physId)}`, { headers: { Authorization: 'Bearer tok-a' } })).json();
  const sideATracks = detailA.tape.sides[0].tracks;
  assert.equal(sideATracks[0].sourceStatus, 'available_exact');
  assert.equal(sideATracks[1].sourceStatus, 'version_changed');
  assert.equal(sideATracks[2].sourceStatus, 'source_missing');

  // Exact stored J-Card PNG bytes for rev 1 (jp0-basic-v1) AND rev 2 (jc-design-v1)
  const jc1 = await httpsRequest(baseUrl, `/mobile/v1/one/physical/tapes/${encodeURIComponent(physId)}/jcard?variant=thumbnail&printRevision=1`, { headers: { Authorization: 'Bearer tok-a' } });
  const jc2 = await httpsRequest(baseUrl, `/mobile/v1/one/physical/tapes/${encodeURIComponent(physId)}/jcard?variant=thumbnail&printRevision=2`, { headers: { Authorization: 'Bearer tok-a' } });
  assert.equal(jc1.status, 200);
  assert.equal(jc2.status, 200);
  assert.equal(jc1.headers['x-mousa-archive-source'], 'real-readonly');
  assert.equal(jc2.headers['x-mousa-archive-source'], 'real-readonly');
  assert.equal(jc1.headers['x-mousa-template-id'], 'jp0-basic-v1');
  assert.equal(jc2.headers['x-mousa-template-id'], 'jc-design-v1');
  assert.equal(createHash('sha256').update(jc1.raw).digest('hex'), storedPngRev1.sha256);
  assert.equal(createHash('sha256').update(jc2.raw).digest('hex'), storedPngRev2.sha256);

  // Member B strictly isolated from owner's real recording archives!
  const listB = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes', { headers: { Authorization: 'Bearer tok-b' } })).json();
  assert.equal(listB.total, 0);
  const jcB = await httpsRequest(baseUrl, `/mobile/v1/one/physical/tapes/${encodeURIComponent(physId)}/jcard`, { headers: { Authorization: 'Bearer tok-b' } });
  assert.equal(jcB.status, 404);

  // 3. Human-confirmed Recording Draft handoff from Mousa One -> real Mac `master_drafts` workbench!
  const subRes = await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `dr-wb-${randomUUID()}` },
    body: {
      mode: 'submit_for_recording',
      title: '工作台待确认磁带',
      format: 'cassette',
      tapeLengthMinutes: 60,
      defaultGapMs: 2000,
      tracks: [{ trackId: 'tr-real-1', versionId: `lv:${track1Sha}`, contentRevision: `lc:${planContentHash}` }],
    },
  });
  assert.equal(subRes.status, 200);
  const oneDraftId: string = subRes.json().draft.draftId;

  // Also create an overflowing draft (save_draft) to ensure Mac refuses importing overflow without replanning!
  const ovDraftRes = await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `dr-ov-${randomUUID()}` },
    body: {
      mode: 'save_draft',
      title: '溢出禁止导入',
      format: 'cassette',
      tapeLengthMinutes: 46,
      tracks: [
        { trackId: 'local:x1', versionId: 'v1', contentRevision: 'c1', title: '长轨1', durationMs: 1_500_000 },
        { trackId: 'local:x2', versionId: 'v2', contentRevision: 'c2', title: '长轨2', durationMs: 1_500_000 },
      ],
    },
  });
  assert.equal(ovDraftRes.status, 200);
  const overflowDraftId: string = ovDraftRes.json().draft.draftId;

  // Mount Mac desktop IPC + Preload client
  let activeMember = owner;
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const service = createMousaOneDesktopService({
    family,
    store,
    port,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => activeMember,
    enabled: () => true,
    importWorkbenchDraft: async (req) => importOneDraftIntoCollectionDb({ collectionDbPath, ...req }),
  });
  installMousaOneDesktopHandlers({
    handle: (ch, fn) => { handlers.set(ch, fn); },
    requireTrusted: () => {},
    service,
  });
  const preloadClient = createMousaOneClient((ch, ...args) => handlers.get(ch)!({}, ...args));

  // Unconfirmed request rejected at IPC boundary!
  await assert.rejects(
    () => handlers.get('mousaOne:confirm-draft-to-workbench')!({}, { draftId: oneDraftId, userConfirmed: false }),
    /无效/,
  );

  // Overflowing draft rejected cleanly!
  await assert.rejects(
    () => preloadClient.confirmDraftToWorkbench({ draftId: overflowDraftId, userConfirmed: true }),
    /超出目标带长/,
  );

  // Owner lists pending drafts and explicitly confirms import -> real Mac `master_drafts` row created!
  const beforeList = await preloadClient.listRecordingDrafts();
  assert.equal(beforeList.items.length, 2);
  assert.equal(beforeList.items.find((d) => d.draftId === oneDraftId)?.macMasterDraftId, null);

  const imported1 = await preloadClient.confirmDraftToWorkbench({ draftId: oneDraftId, userConfirmed: true });
  assert.equal(imported1.alreadyImported, false);
  assert.equal(imported1.executionStarted, false);
  assert.equal(imported1.trackCount, 1);

  // Confirming again is idempotent (no duplicate Mac workbench draft!)
  const imported2 = await preloadClient.confirmDraftToWorkbench({ draftId: oneDraftId, userConfirmed: true });
  assert.equal(imported2.alreadyImported, true);
  assert.equal(imported2.macMasterDraftId, imported1.macMasterDraftId);

  // Verify real Mac Recording Workbench `MasterDraftsRepository` reads back exact draft (`status: 'draft'`, `sourceLockEligible: false`)!
  const verifyDb = new DatabaseSync(collectionDbPath, { readOnly: true });
  t.after(() => verifyDb.close());
  const masterRepo = createMasterDraftsRepository({
    read: (fn) => fn(verifyDb),
    conflict: (m) => { throw new Error(m); },
    unavailable: () => { throw new Error('unavailable'); },
  });
  const realMacDrafts = masterRepo.list({ offset: 0, limit: 10 });
  assert.equal(realMacDrafts.total, 1);
  const realDetail = masterRepo.detail(imported1.macMasterDraftId);
  assert.equal(realDetail.title, '工作台待确认磁带');
  assert.equal(realDetail.status, 'draft');
  assert.equal(realDetail.sourceLockEligible, false);
  assert.equal(realDetail.tracks.length, 1);
  assert.equal(realDetail.tracks[0]!.metadata.title, '实录第一曲');
  assert.equal(realDetail.tracks[0]!.metadata.durationMs, 240_000);

  // Member B cannot see or confirm Member A's drafts!
  activeMember = memberB.id;
  const bList = await preloadClient.listRecordingDrafts();
  assert.equal(bList.items.length, 0);
  await assert.rejects(
    () => preloadClient.confirmDraftToWorkbench({ draftId: oneDraftId, userConfirmed: true }),
    /未找到/,
  );
});
