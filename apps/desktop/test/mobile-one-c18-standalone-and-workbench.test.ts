import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import type { MobileOneCatalogTrackRecord, MobileOnePort } from '../src/main/mobile-one-backend.js';
import { importOneDraftIntoCollectionDb } from '../src/main/mobile-one-recording-bridge.js';
import {
  createMousaOneDesktopService,
  installMousaOneDesktopHandlers,
} from '../src/main/mousa-one-desktop-ipc.js';
import { createMousaOneClient } from '../src/preload/mousa-one-client.js';
import { createCollectionRepository } from '../../../packages/bridge-core/src/collection/repository.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { createReadonlySqliteCollectionTapeProvider } from '../../../packages/bridge-core/src/mobile/one-tape-collection-service.js';
import { createMasterDraftsRepository } from '../../../packages/bridge-core/src/recording/drafts.js';

function openDraftRepo(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  const repo = createMasterDraftsRepository({
    read: (fn) => fn(db),
    conflict: (message) => {
      throw new Error(message);
    },
    unavailable: () => {
      throw new Error('unavailable');
    },
  });
  return {
    repo,
    close: () => db.close(),
  };
}

function createTempDir(prefix: string): string {
  const storage = buildStoragePolicy();
  const tempRoot = storage.check(process.env.TMPDIR!, { mustExist: true });
  return mkdtempSync(path.join(tempRoot, prefix));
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

function createFakeIpcHarness(service: ReturnType<typeof createMousaOneDesktopService>) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  installMousaOneDesktopHandlers({
    handle(channel, listener) {
      handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown);
    },
    requireTrusted: () => {},
    service,
  });
  return createMousaOneClient((channel: string, ...args: unknown[]) => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`Missing handler ${channel}`);
    return Promise.resolve(fn({} as any, ...args));
  });
}

function createStubPort(tracks: MobileOneCatalogTrackRecord[]): MobileOnePort {
  const byId = new Map(tracks.map((tr) => [tr.trackId, tr]));
  return {
    async getLibraryRevision() {
      return 'lib:c18';
    },
    async findTracksByIds(_ds, ids) {
      return ids.map((id) => byId.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x));
    },
    async findTracksByTitle() {
      return tracks;
    },
    async findTracksByRecordingIds() {
      return new Map();
    },
    async getLoudness() {
      return { found: false };
    },
    async listMemberHearts() {
      return [];
    },
    async setMemberHeart() {
      return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };
}

test('C18-1 & C18-4：关闭 One 同步、0 设备时 Mac 独立配带完整闭环 + 工作台真实 master_drafts 估算/来源/意图完整恢复', async (t) => {
  const workDir = createTempDir('mb-one-c18-standalone-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');
  const datasetId = 'ds-c18-1';
  let activeMemberId: string = owner;
  let oneSyncEnabled = false;

  // Seed real collection DB with C60, C74, C90 models (including protected sealed reserve!)
  const colRepo = createCollectionRepository({ filePath: collectionDbPath });
  const c74Res = colRepo.receive({
    commandId: randomUUID(),
    model: {
      format: 'cassette',
      brand: 'TDK',
      name: 'SA-X 74',
      edition: '1990',
      year: 1990,
      tapeType: 'II',
      identification: 'verified',
    },
    lengthMinutes: 74,
    quantities: { sealedBlank: 2, openedBlank: 1, legacyUsed: 0, unclassified: 0 },
  });
  const c74Detail = colRepo.detail(c74Res.modelId, { offset: 0, limit: 1 });
  colRepo.setPolicy({
    commandId: randomUUID(),
    modelId: c74Res.modelId,
    expectedRevision: c74Detail.model.revision,
    collectorPolicy: 'preserve-sealed',
    minimumSealedReserve: 1,
  });
  colRepo.close();

  const inventoryBefore = snapshotCollectionInventoryTables(collectionDbPath);

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');

  const tracks = [
    makeTrack(datasetId, 'local:t1', '二十一分钟序曲', 20 * 60 * 1000),
    makeTrack(datasetId, 'local:t2', '十二分钟间奏', 12 * 60 * 1000),
    makeTrack(datasetId, 'local:t3', '二十分钟终章', 20 * 60 * 1000),
    makeTrack(datasetId, 'netease:9901', '在线独有曲目', 20 * 60 * 1000, {
      source: 'netease',
      localTrackUuid: null,
      editionLabel: '在线流媒体',
      available: false,
    }),
  ];
  const port = createStubPort(tracks);
  const collectionTapeProvider = createReadonlySqliteCollectionTapeProvider({
    resolveCollectionDbPath: () => collectionDbPath,
    isAuthorizedMember: (_ds, memberId) => memberId === owner,
  });

  // Also plant a Mousa One-origin draft for owner to confirm sync-OFF hides mousa_one drafts!
  const nowMs = Date.now();
  const oneOriginDraft = store.saveRecordingDraft(datasetId, owner, {
    draftId: 'dr_one_706_synthetic',
    origin: 'mousa_one',
    status: 'submitted_pending_mac',
    mode: 'submit_for_recording',
    executionStarted: false,
    title: '来自706的草稿',
    sourcePlaylistId: null,
    sourcePlaylistRevision: null,
    sourceTapeSessionId: null,
    coverDesignId: null,
    format: 'cassette',
    tapeLengthMinutes: 74,
    lengthSelectionMode: 'explicit',
    preferredCollection: null,
    defaultGapMs: 2000,
    leadInMs: 0,
    tailMs: 0,
    tracks: [
      {
        position: 1,
        trackId: 'local:t1',
        versionId: 'lv:local:t1',
        contentRevision: 'lc:local:t1',
        title: '二十一分钟序曲',
        artists: ['夜航乐队'],
        durationMs: 20 * 60 * 1000,
        sourceStatus: 'verified_local',
      },
    ],
    plan: {
      fit: 'fits',
      splitMode: 'explicit',
      splitAfter: 1,
      totalMusicMs: 20 * 60 * 1000,
      requestedTapeLengthMinutes: 74,
      effectiveTapeLengthMinutes: 74,
      recommendedTapeLengthMinutes: 74,
      sides: [
        { side: 'A', trackPositions: [1], musicMs: 20 * 60 * 1000, gapMs: 0, leadInMs: 0, tailMs: 0, totalDurationMs: 20 * 60 * 1000, capacityMs: 37 * 60 * 1000, remainingMs: 17 * 60 * 1000, overflowMs: 0 },
        { side: 'B', trackPositions: [], musicMs: 0, gapMs: 0, leadInMs: 0, tailMs: 0, totalDurationMs: 0, capacityMs: 37 * 60 * 1000, remainingMs: 37 * 60 * 1000, overflowMs: 0 },
      ],
      issues: [],
    },
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });

  const service = createMousaOneDesktopService({
    enabled: () => oneSyncEnabled,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => activeMemberId,
    family,
    store,
    port,
    collectionStockProvider: collectionTapeProvider,
    importWorkbenchDraft: async ({ datasetId: dsId, draft, memberId }) => {
      const res = importOneDraftIntoCollectionDb({
        collectionDbPath,
        datasetId: dsId,
        draft,
        memberId,
      });
      return {
        macMasterDraftId: res.macMasterDraftId,
        trackIds: res.trackIds,
        provenance: res.provenance,
      };
    },
  });
  const client = createFakeIpcHarness(service);

  const colPage = await client.listCollectionTapes({ lengthMinutes: 74, limit: 10 });
  const c74Candidate = colPage.items.find((c) => c.modelId === c74Res.modelId);
  assert.ok(c74Candidate, 'C74 candidate must be readable from real collection DB');
  const c74SkuId = c74Candidate.skuId;

  // 1. One sync is OFF & 0 devices — create Mac standalone explicit C74 draft (20+12+20, splitAfter=1, gap=2000ms)
  const opKey = 'c18-op-explicit-c74';
  const created1 = await client.createTapeDraft({
    clientOperationId: opKey,
    mode: 'submit_for_recording',
    title: 'C74 指定带长精选',
    format: 'cassette',
    tapeLengthMinutes: 74,
    explicitSplitAfter: 1,
    defaultGapMs: 2000,
    leadInMs: 0,
    tailMs: 0,
    preferredCollection: {
      modelId: c74Res.modelId,
      skuId: c74SkuId,
      packaging: 'opened',
      lengthMinutes: 74,
    },
    tracks: [
      { trackId: 'local:t1', versionId: 'lv:local:t1', contentRevision: 'lc:local:t1', title: '二十一分钟序曲', durationMs: 20 * 60 * 1000 },
      { trackId: 'local:t2', versionId: 'lv:local:t2', contentRevision: 'lc:local:t2', title: '十二分钟间奏', durationMs: 12 * 60 * 1000 },
      { trackId: 'local:t3', versionId: 'lv:local:t3', contentRevision: 'lc:local:t3', title: '二十分钟终章', durationMs: 20 * 60 * 1000 },
    ],
  });
  assert.equal(created1.draft.origin, 'mac_standalone');
  assert.equal(
    created1.plan.sides.reduce((sum, side) => sum + side.totalDurationMs, 0),
    3_122_000,
  );

  // Dedupe: repeated click with same clientOperationId returns exact same draftId!
  const created1Dup = await client.createTapeDraft({
    clientOperationId: opKey,
    mode: 'submit_for_recording',
    title: 'C74 指定带长精选',
    format: 'cassette',
    tapeLengthMinutes: 74,
    explicitSplitAfter: 1,
    defaultGapMs: 2000,
    tracks: [
      { trackId: 'local:t1', versionId: 'lv:local:t1', contentRevision: 'lc:local:t1', title: '二十一分钟序曲', durationMs: 20 * 60 * 1000 },
      { trackId: 'local:t2', versionId: 'lv:local:t2', contentRevision: 'lc:local:t2', title: '十二分钟间奏', durationMs: 12 * 60 * 1000 },
      { trackId: 'local:t3', versionId: 'lv:local:t3', contentRevision: 'lc:local:t3', title: '二十分钟终章', durationMs: 20 * 60 * 1000 },
    ],
  });
  assert.equal(created1Dup.draft.draftId, created1.draft.draftId);

  // 2. listRecordingDrafts while One sync is OFF: returns Mac standalone draft, HIDES mousa_one draft!
  const listedOff = await client.listRecordingDrafts();
  assert.equal(listedOff.enabled, false);
  assert.equal(listedOff.items.length, 1);
  assert.equal(listedOff.items[0]!.draftId, created1.draft.draftId);
  assert.equal(listedOff.items[0]!.origin, 'mac_standalone');

  // Trying to confirm the mousa_one draft while sync is OFF must fail!
  await assert.rejects(
    () => client.confirmDraftToWorkbench({ draftId: oneOriginDraft.draftId, userConfirmed: true }),
    /已关闭|未启用|开启/,
  );

  // Trying to confirm without explicit userConfirmed: true must fail!
  await assert.rejects(
    () => client.confirmDraftToWorkbench({ draftId: created1.draft.draftId, userConfirmed: false as any }),
    /人工.*确认/,
  );

  // Member isolation: memberB cannot see or confirm owner's standalone draft!
  activeMemberId = memberB.id;
  const listedMemberB = await client.listRecordingDrafts();
  assert.equal(listedMemberB.items.length, 0);
  await assert.rejects(
    () => client.confirmDraftToWorkbench({ draftId: created1.draft.draftId, userConfirmed: true }),
    /未找到|不存在|无权/,
  );
  activeMemberId = owner;

  // 3. Confirm Mac standalone explicit C74 draft into REAL master_drafts while One sync is STILL OFF!
  const imported1 = await client.confirmDraftToWorkbench({
    draftId: created1.draft.draftId,
    userConfirmed: true,
  });
  assert.equal(imported1.alreadyImported, false);
  assert.equal(imported1.trackCount, 3);
  assert.ok(imported1.macMasterDraftId);

  // Re-confirm returns alreadyImported: true without duplicating!
  const imported1Again = await client.confirmDraftToWorkbench({
    draftId: created1.draft.draftId,
    userConfirmed: true,
  });
  assert.equal(imported1Again.alreadyImported, true);
  assert.equal(imported1Again.macMasterDraftId, imported1.macMasterDraftId);

  // Read back REAL MasterDraftsRepository detail & verify every field!
  const { repo: draftRepo, close: closeDraftRepo } = openDraftRepo(collectionDbPath);
  t.after(() => closeDraftRepo());
  const wb1 = draftRepo.detail(imported1.macMasterDraftId);
  assert.equal(wb1.estimatedDurationMs, 3_122_000, 'Exact 3122s (NOT 3130s!)');
  assert.equal(wb1.sourceLockEligible, false, 'Imported draft must remain unverified until workbench Source Lock');
  assert.deepEqual(
    wb1.tracks.map((tr) => tr.source),
    ['local', 'local', 'local'],
    'Must preserve real local source, NEVER fake roon!',
  );
  assert.deepEqual(
    wb1.tracks.map((tr) => tr.sourceIdentity),
    [
      { trackId: 'local:t1', versionId: 'lv:local:t1', contentRevision: 'lc:local:t1', sourceStatus: 'verified_local' },
      { trackId: 'local:t2', versionId: 'lv:local:t2', contentRevision: 'lc:local:t2', sourceStatus: 'verified_local' },
      { trackId: 'local:t3', versionId: 'lv:local:t3', contentRevision: 'lc:local:t3', sourceStatus: 'verified_local' },
    ],
  );
  assert.ok(wb1.tapeIntent);
  assert.equal(wb1.tapeIntent.effectiveTapeLengthMinutes, 74);
  assert.equal(wb1.tapeIntent.requestedTapeLengthMinutes, 74);
  assert.equal(wb1.tapeIntent.lengthSelectionMode, 'explicit');
  assert.equal(wb1.tapeIntent.splitMode, 'explicit');
  assert.equal(wb1.tapeIntent.splitAfter, 1);
  assert.equal(wb1.tapeIntent.defaultGapMs, 2000);
  assert.equal(wb1.tapeIntent.leadInMs, 0);
  assert.equal(wb1.tapeIntent.tailMs, 0);
  assert.equal(wb1.tapeIntent.origin, 'mac_standalone');
  assert.equal(wb1.tapeIntent.estimatedBasis, 'tape_plan_estimate');
  assert.equal(wb1.tapeIntent.sourceVerificationRequired, true);
  assert.equal(wb1.tapeIntent.preferredCollection?.modelId, c74Res.modelId);
  assert.equal(wb1.tapeIntent.recommendedModel?.modelId, c74Res.modelId);

  // Verify workbenchLink provenance on OneSyncStore also preserves effective length, splitAfter & defaultGapMs!
  const link1 = store.getRecordingDraftWorkbenchLink(datasetId, owner, created1.draft.draftId);
  assert.equal(link1?.provenance?.tapeLengthMinutes, 74);
  assert.equal(link1?.provenance?.effectiveTapeLengthMinutes, 74);
  assert.equal(link1?.provenance?.splitAfter, 1);
  assert.equal(link1?.provenance?.defaultGapMs, 2000);

  // 4. Auto-suggest C74 (tapeLengthMinutes: null) + mixed local & netease online-only track!
  const createdAuto = await client.createTapeDraft({
    mode: 'submit_for_recording',
    title: '自动建议 C74 含在线曲',
    format: 'cassette',
    tapeLengthMinutes: null,
    explicitSplitAfter: 1,
    defaultGapMs: 2000,
    tracks: [
      { trackId: 'local:t1', versionId: 'lv:local:t1', contentRevision: 'lc:local:t1', title: '二十一分钟序曲', durationMs: 20 * 60 * 1000 },
      { trackId: 'local:t2', versionId: 'lv:local:t2', contentRevision: 'lc:local:t2', title: '十二分钟间奏', durationMs: 12 * 60 * 1000 },
      { trackId: 'netease:9901', versionId: 'lv:netease:9901', contentRevision: 'lc:netease:9901', title: '在线独有曲目', durationMs: 20 * 60 * 1000 },
    ],
  });
  assert.equal(createdAuto.plan.recommendedTapeLengthMinutes, 74);
  assert.equal(
    createdAuto.plan.sides.reduce((sum, side) => sum + side.totalDurationMs, 0),
    3_122_000,
  );

  const importedAuto = await client.confirmDraftToWorkbench({
    draftId: createdAuto.draft.draftId,
    userConfirmed: true,
  });
  const wbAuto = draftRepo.detail(importedAuto.macMasterDraftId);
  assert.equal(wbAuto.estimatedDurationMs, 3_122_000);
  assert.deepEqual(
    wbAuto.tracks.map((tr) => tr.source),
    ['local', 'local', 'netease'],
  );
  assert.equal(wbAuto.tracks[2]!.sourceIdentity?.sourceStatus, 'online_only');
  assert.equal(wbAuto.tapeIntent?.requestedTapeLengthMinutes, null);
  assert.equal(wbAuto.tapeIntent?.effectiveTapeLengthMinutes, 74);
  assert.equal(wbAuto.tapeIntent?.lengthSelectionMode, 'auto_suggest');
  assert.equal(wbAuto.tapeIntent?.splitAfter, 1);
  assert.equal(wbAuto.tapeIntent?.defaultGapMs, 2000);
  const linkAuto = store.getRecordingDraftWorkbenchLink(datasetId, owner, createdAuto.draft.draftId);
  assert.equal(linkAuto?.provenance?.tapeLengthMinutes, 74);
  assert.equal(linkAuto?.provenance?.requestedTapeLengthMinutes, null);
  assert.equal(linkAuto?.provenance?.splitAfter, 1);
  assert.equal(linkAuto?.provenance?.defaultGapMs, 2000);

  // 5. Editing tracks in MasterDraftsRepository preserves tapeIntent and recalculates side-aware estimate!
  draftRepo.update(
    {
      commandId: randomUUID(),
      draftId: wb1.id,
      expectedRevision: wb1.revision,
      title: 'C74 指定带长精选（删第3首）',
      programType: wb1.programType,
      trackIds: [wb1.tracks[0]!.id, wb1.tracks[1]!.id],
    },
    '1'.repeat(64),
  );
  const wb1AfterUpdate = draftRepo.detail(wb1.id);
  assert.equal(wb1AfterUpdate.tapeIntent?.effectiveTapeLengthMinutes, 74);
  assert.equal(wb1AfterUpdate.tapeIntent?.splitAfter, 1);
  // Side A = 20m (1 track -> 0 gap), Side B = 12m (1 track -> 0 gap) => 32m exact!
  assert.equal(wb1AfterUpdate.estimatedDurationMs, 32 * 60 * 1000);

  // 6. Legacy Roon draft without tapeIntent/trackSources keeps exact legacy behavior (source: 'roon' + 5000ms gap)!
  const legacyRes = draftRepo.append({
    commandId: randomUUID(),
    fingerprint: '2'.repeat(64),
    title: 'Legacy Roon Mix',
    programType: 'compilation',
    metadata: [
      { title: 'R1', durationMs: 20 * 60 * 1000 },
      { title: 'R2', durationMs: 12 * 60 * 1000 },
      { title: 'R3', durationMs: 20 * 60 * 1000 },
    ],
  });
  const legacyDetail = draftRepo.detail(legacyRes.draftId);
  assert.equal(legacyDetail.tapeIntent, undefined);
  assert.deepEqual(
    legacyDetail.tracks.map((tr) => tr.source),
    ['roon', 'roon', 'roon'],
  );
  assert.equal(legacyDetail.estimatedDurationMs, 52 * 60 * 1000 + 2 * 5000);

  // 7. When One sync is enabled, listRecordingDrafts shows BOTH mac_standalone and mousa_one drafts!
  oneSyncEnabled = true;
  const listedOn = await client.listRecordingDrafts();
  assert.equal(listedOn.enabled, true);
  assert.equal(listedOn.items.length, 3);

  // Inventory tables MUST remain 100% untouched!
  const inventoryAfter = snapshotCollectionInventoryTables(collectionDbPath);
  assert.equal(inventoryAfter, inventoryBefore, 'Zero physical tape inventory mutation allowed!');
});

test('C18-2：77 规格全量游标翻页、真实可预留库存汇总、变更/换成员/换筛选游标严格拒绝', async (t) => {
  const workDir = createTempDir('mb-one-c18-paging-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');
  const datasetId = 'ds-c18-2';
  let activeMemberId: string = owner;

  const colRepo = createCollectionRepository({ filePath: collectionDbPath });
  const lengths = [46, 54, 60, 74, 90, 100, 120];
  let expectedReservableSum = 0;

  for (let i = 1; i <= 77; i++) {
    const len = lengths[(i - 1) % lengths.length]!;
    // Model #1: collector-only (0 reservable even with 2 sealed)
    // Model #2: preserve-sealed with 2 sealed (0 reservable — sealed protected!)
    // Model #3: normal with 2 sealed + minimumSealedReserve 1 (1 reservable!)
    // Others (#4..#77): normal with 1 opened + 1 sealed (2 reservable each!)
    const sealed = i <= 3 ? 2 : 1;
    const opened = i <= 3 ? 0 : 1;
    const rec = colRepo.receive({
      commandId: randomUUID(),
      model: {
        format: 'cassette',
        brand: i % 2 === 0 ? 'Sony' : 'TDK',
        name: `Model-${String(i).padStart(3, '0')}`,
        edition: '1992',
        year: 1992,
        tapeType: 'II',
        identification: 'verified',
      },
      lengthMinutes: len,
      quantities: { sealedBlank: sealed, openedBlank: opened, legacyUsed: 0, unclassified: 0 },
    });
    if (i === 1) {
      const det = colRepo.detail(rec.modelId, { offset: 0, limit: 1 });
      colRepo.setPolicy({
        commandId: randomUUID(),
        modelId: rec.modelId,
        expectedRevision: det.model.revision,
        collectorPolicy: 'collector',
        minimumSealedReserve: 0,
      });
      expectedReservableSum += 0;
    } else if (i === 2) {
      const det = colRepo.detail(rec.modelId, { offset: 0, limit: 1 });
      colRepo.setPolicy({
        commandId: randomUUID(),
        modelId: rec.modelId,
        expectedRevision: det.model.revision,
        collectorPolicy: 'preserve-sealed',
        minimumSealedReserve: 1,
      });
      expectedReservableSum += 0;
    } else if (i === 3) {
      const det = colRepo.detail(rec.modelId, { offset: 0, limit: 1 });
      colRepo.setPolicy({
        commandId: randomUUID(),
        modelId: rec.modelId,
        expectedRevision: det.model.revision,
        collectorPolicy: 'normal',
        minimumSealedReserve: 1,
      });
      expectedReservableSum += 1;
    } else {
      expectedReservableSum += 2;
    }
  }

  t.after(() => colRepo.close());
  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());
  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员丙');

  const service = createMousaOneDesktopService({
    enabled: () => false,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => activeMemberId,
    family,
    store,
    port: createStubPort([]),
    collectionStockProvider: createReadonlySqliteCollectionTapeProvider({
      resolveCollectionDbPath: () => collectionDbPath,
      isAuthorizedMember: () => true,
    }),
  });
  const client = createFakeIpcHarness(service);

  // Walk all pages (77 models -> 151 SKU×packaging candidates across 4 pages: 50+50+50+1)!
  const p1 = await client.listCollectionTapes({ limit: 50 });
  assert.equal(p1.items.length, 50);
  assert.equal(p1.totalModels, 151);
  assert.equal(p1.filteredTotal, 151);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.nextCursor && p1.nextCursor.startsWith('ct1:'));
  assert.equal(
    p1.totalAvailableBlankCopies,
    expectedReservableSum,
    'Must sum reservableCount (respecting collector, preserve-sealed & minimumSealedReserve), NEVER raw sealed count!',
  );

  const collected = [...p1.items];
  let cursor: string | null = p1.nextCursor;
  let pages = 1;
  while (cursor) {
    const nextPage = await client.listCollectionTapes({ limit: 50, cursor });
    collected.push(...nextPage.items);
    cursor = nextPage.nextCursor;
    pages += 1;
    assert.ok(pages <= 10, 'Pagination must terminate cleanly');
  }
  assert.equal(pages, 4);
  assert.equal(collected.length, 151);
  const uniqueKeys = new Set(collected.map((c) => `${c.modelId}:${c.skuId}:${c.packaging}`));
  assert.equal(uniqueKeys.size, 151);
  const uniqueModels = new Set(collected.map((c) => c.modelId));
  assert.equal(uniqueModels.size, 77);

  // Filter mismatch with page 1 cursor must fail!
  await assert.rejects(
    () => client.listCollectionTapes({ limit: 50, availableOnly: true, cursor: p1.nextCursor! }),
    /筛选条件已变更/,
  );

  // Member switch with page 1 cursor must fail!
  activeMemberId = memberB.id;
  await assert.rejects(
    () => client.listCollectionTapes({ limit: 50, cursor: p1.nextCursor! }),
    /当前成员或曲库已切换/,
  );
  activeMemberId = owner;

  // Stock revision mutation invalidates cursor with COLLECTION_CURSOR_EXPIRED!
  colRepo.receive({
    commandId: randomUUID(),
    model: {
      format: 'cassette',
      brand: 'Maxell',
      name: 'XLII-S 74',
      edition: '1994',
      year: 1994,
      tapeType: 'II',
      identification: 'verified',
    },
    lengthMinutes: 74,
    quantities: { sealedBlank: 0, openedBlank: 1, legacyUsed: 0, unclassified: 0 },
  });
  await assert.rejects(
    () => client.listCollectionTapes({ limit: 50, cursor: p1.nextCursor! }),
    /COLLECTION_CURSOR_EXPIRED/,
  );
});

test('C18-3：超 100 首单次工作台导入上限严格拒绝且零部分写入 + 带长/翻面输入边界校验', async (t) => {
  const workDir = createTempDir('mb-one-c18-limits-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');
  const datasetId = 'ds-c18-3';

  // Ensure collection DB tables exist
  const colInit = createCollectionRepository({ filePath: collectionDbPath });
  colInit.close();
  const { repo: draftRepo, close: closeDraftRepo } = openDraftRepo(collectionDbPath);
  t.after(() => closeDraftRepo());

  const tracks101 = Array.from({ length: 101 }, (_, idx) =>
    makeTrack(datasetId, `local:short:${idx + 1}`, `短曲 ${idx + 1}`, 30_000),
  );
  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());
  const family = new FamilyDirectory(dataDir);

  const service = createMousaOneDesktopService({
    enabled: () => false,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => owner,
    family,
    store,
    port: createStubPort(tracks101),
    collectionStockProvider: createReadonlySqliteCollectionTapeProvider({
      resolveCollectionDbPath: () => collectionDbPath,
      isAuthorizedMember: () => true,
    }),
    importWorkbenchDraft: async ({ datasetId: dsId, draft, memberId }) => {
      const res = importOneDraftIntoCollectionDb({
        collectionDbPath,
        datasetId: dsId,
        draft,
        memberId,
      });
      return {
        macMasterDraftId: res.macMasterDraftId,
        trackIds: res.trackIds,
        provenance: res.provenance,
      };
    },
  });
  const client = createFakeIpcHarness(service);

  const trackInputs = tracks101.map((tr) => ({
    trackId: tr.trackId,
    versionId: tr.versionId,
    contentRevision: tr.contentRevision,
    title: tr.title,
    durationMs: tr.durationMs,
  }));

  // Out-of-bounds tape length rejected cleanly at BOTH preload AND main-process boundaries!
  await assert.rejects(
    () =>
      client.previewTapePlan({
        format: 'cassette',
        tapeLengthMinutes: 0,
        tracks: trackInputs.slice(0, 2),
      }),
    /无效|1\.\.360/,
  );
  await assert.rejects(
    () =>
      service.previewTapePlan({
        format: 'cassette',
        tapeLengthMinutes: 0,
        tracks: trackInputs.slice(0, 2),
      }),
    /1\.\.360|无效/,
  );
  await assert.rejects(
    () =>
      client.previewTapePlan({
        format: 'cassette',
        tapeLengthMinutes: 361,
        tracks: trackInputs.slice(0, 2),
      }),
    /无效|1\.\.360/,
  );
  await assert.rejects(
    () =>
      client.previewTapePlan({
        format: 'cassette',
        tapeLengthMinutes: 74.5,
        tracks: trackInputs.slice(0, 2),
      }),
    /无效|1\.\.360/,
  );
  // Out-of-bounds explicitSplitAfter rejected cleanly at BOTH preload & main service!
  await assert.rejects(
    () =>
      client.previewTapePlan({
        format: 'cassette',
        tapeLengthMinutes: 60,
        explicitSplitAfter: 5,
        tracks: trackInputs.slice(0, 2),
      }),
    /分面|翻面|无效/,
  );
  await assert.rejects(
    () =>
      service.previewTapePlan({
        format: 'cassette',
        tapeLengthMinutes: 60,
        explicitSplitAfter: 5,
        tracks: trackInputs.slice(0, 2),
      }),
    /分面|翻面|无效/,
  );

  // 101-track draft can be previewed & saved as draft, but confirming into workbench MUST reject cleanly with 0 partial writes!
  const draft101 = await client.createTapeDraft({
    mode: 'save_draft',
    title: '101首超上限草稿',
    format: 'cassette',
    tapeLengthMinutes: 60,
    tracks: trackInputs,
  });
  assert.equal(draft101.draft.trackCount, 101);

  await assert.rejects(
    () =>
      client.confirmDraftToWorkbench({
        draftId: draft101.draft.draftId,
        userConfirmed: true,
      }),
    /100/,
  );
  // Verify ZERO rows written into master_drafts (table not even created or 0 rows)!
  const checkDb = new DatabaseSync(collectionDbPath, { readOnly: true });
  try {
    const hasTable = checkDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'master_drafts'")
      .get();
    if (hasTable) {
      const cnt = checkDb.prepare('SELECT COUNT(*) AS c FROM master_drafts').get() as { c: number };
      assert.equal(cnt.c, 0, 'Must NEVER partially import > 100 tracks into master_drafts!');
    }
  } finally {
    checkDb.close();
  }
});
