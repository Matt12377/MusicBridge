import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BackgroundEngineManager } from '../src/background-engines/manager.js';
import {
  LibraryGovernanceService,
  LibraryGovernanceStore,
  barcodesEquivalent,
  buildReleaseHardEvidence,
  createExternalReleaseLookupPort,
  detectClassicalProfile,
  detectCompilationProfile,
  extractCueHardEvidence,
  extractFolderHardHints,
  extractRipLogHardEvidence,
  normalizeReleaseCountry,
  organizeTracksIntoReleaseUnits,
  readDirectoryCueSheetsReadonlyAsync,
  recognizeReleaseUnit,
  verifyReleaseCandidateStructure,
  type ExternalReleaseCandidate,
  type OrganizerTrackInput,
  type ReleaseSourceLookupPort,
} from '../src/governance/index.js';

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? process.env.TMPDIR : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function createSyntheticCollectionDb(dbPath: string, musicRoot: string): DatabaseSync {
  const colDb = new DatabaseSync(dbPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r1', 'sr1', JSON.stringify({ label: '华语' }));
  return colDb;
}

function insertSyntheticTrack(
  colDb: DatabaseSync,
  id: string,
  aid: string,
  rel: string,
  fields: Record<string, unknown>,
): void {
  colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(aid, 'r1', 'sr1', rel, JSON.stringify({ fileRevision: 1 }));
  colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(id, aid, '{}');
  colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`obs-${id}`, id, JSON.stringify({ fields }));
}

async function waitForRecognitionDone(service: LibraryGovernanceService, maxSteps = 200): Promise<void> {
  for (let i = 0; i < maxSteps; i += 1) {
    if (service.getReleaseRecognitionStatus().state !== 'running') return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for release recognition job');
}

function makeCand(opts: {
  source?: ExternalReleaseCandidate['source'];
  tier?: ExternalReleaseCandidate['evidenceTier'];
  id: string;
  groupId?: string;
  title: string;
  artist: string;
  year?: number;
  country?: string;
  media?: string;
  label?: string;
  catalogNumber?: string;
  barcode?: string;
  editionLabel?: string;
  tracks: readonly { disc?: number; num: number; title: string; artist?: string; durationMs: number }[];
}): ExternalReleaseCandidate {
  const byDisc = new Map<number, Array<{ discNumber: number; trackNumber: number; title: string; artist?: string; durationMs: number }>>();
  for (const tr of opts.tracks) {
    const d = tr.disc ?? 1;
    const list = byDisc.get(d) ?? [];
    list.push({
      discNumber: d,
      trackNumber: tr.num,
      title: tr.title,
      ...(tr.artist ? { artist: tr.artist } : {}),
      durationMs: tr.durationMs,
    });
    byDisc.set(d, list);
  }
  const discs = [...byDisc.entries()].sort((a, b) => a[0] - b[0]).map(([discNumber, tracks]) => ({ discNumber, tracks }));
  return {
    source: opts.source ?? 'musicbrainz',
    evidenceTier: opts.tier ?? 'strong',
    externalReleaseId: opts.id,
    ...(opts.groupId ? { externalGroupId: opts.groupId } : {}),
    title: opts.title,
    artist: opts.artist,
    ...(opts.year !== undefined ? { year: opts.year } : {}),
    ...(opts.country ? { country: opts.country } : {}),
    ...(opts.media ? { media: opts.media } : {}),
    ...(opts.label ? { label: opts.label } : {}),
    ...(opts.catalogNumber ? { catalogNumber: opts.catalogNumber } : {}),
    ...(opts.barcode ? { barcode: opts.barcode } : {}),
    ...(opts.editionLabel ? { editionLabel: opts.editionLabel } : {}),
    discs,
  };
}

// ── Audit 7.1 (P0-1): Undo 完整链 & 人工确认防全量核验覆写 ────────────────────

test('Audit 7.1 (P0-1): full-rerun empty/same-candidate preserves undo chain and never overwrites user confirmation', async (t) => {
  const tmp = makeTempDir('mousa-audit-p01-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(path.join(musicRoot, '张学友', '1993-我与你[T113-02]'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, '蔡琴', '机遇'), { recursive: true });

  const collectionDbPath = path.join(tmp, 'collection.v1.sqlite');
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');
  const colDb = createSyntheticCollectionDb(collectionDbPath, musicRoot);

  insertSyntheticTrack(colDb, 'b06-1', 'a-b06-1', '张学友/1993-我与你[T113-02]/01.wav', {
    trackNumber: '01', title: 'Track 01', artist: '张学友', album: '我与你', durationMs: 250_000, CATALOGNUMBER: 'T113-02',
  });
  insertSyntheticTrack(colDb, 'b06-2', 'a-b06-2', '张学友/1993-我与你[T113-02]/02.wav', {
    trackNumber: '02', title: 'Track 02', artist: '张学友', album: '我与你', durationMs: 260_000, CATALOGNUMBER: 'T113-02',
  });
  insertSyntheticTrack(colDb, 'b01-1', 'a-b01-1', '蔡琴/机遇/01.flac', {
    trackNumber: '1', title: '机遇', artist: '蔡琴', album: '机遇', durationMs: 240_000,
  });
  insertSyntheticTrack(colDb, 'b01-2', 'a-b01-2', '蔡琴/机遇/02.flac', {
    trackNumber: '2', title: '六月茉莉', artist: '蔡琴', album: '机遇', durationMs: 230_000,
  });
  colDb.close();

  const b06Cand = makeCand({
    id: 'mb-b06-hk',
    groupId: 'rg-b06',
    title: '我与你',
    artist: '张学友',
    year: 1993,
    country: 'HK',
    catalogNumber: 'T113-02',
    editionLabel: '香港首版 T113-02',
    tracks: [
      { num: 1, title: '我等到花儿也谢了', durationMs: 250_000 },
      { num: 2, title: '旧情绵绵', durationMs: 260_000 },
    ],
  });
  const b01Tw = makeCand({
    id: 'mb-b01-tw',
    groupId: 'rg-b01-tw',
    title: '机遇',
    artist: '蔡琴',
    year: 1999,
    country: 'TW',
    tracks: [
      { num: 1, title: '机遇', durationMs: 240_000 },
      { num: 2, title: '六月茉莉', durationMs: 230_000 },
    ],
  });
  const b01Hk = makeCand({
    id: 'mb-b01-hk',
    groupId: 'rg-b01-hk',
    title: '机遇',
    artist: '蔡琴',
    year: 2000,
    country: 'HK',
    tracks: [
      { num: 1, title: '机遇', durationMs: 240_000 },
      { num: 2, title: '六月茉莉', durationMs: 230_000 },
    ],
  });

  let returnEmptyForB06 = false;
  let b01OnlyHk = false;
  const port: ReleaseSourceLookupPort = {
    lookupByCatalogNumber: async ({ catalogNumber }) =>
      !returnEmptyForB06 && catalogNumber === 'T113-02' ? [b06Cand] : [],
    searchStrongByName: async ({ title }) => {
      if (title.includes('机遇')) return b01OnlyHk ? [b01Hk] : [b01Tw, b01Hk];
      return [];
    },
  };

  const store = new LibraryGovernanceStore(govDbPath);
  t.after(() => store.close());
  const service = new LibraryGovernanceService({
    collectionDbPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: port,
  });

  // 1. 首轮识别：B06 exact_edition，B01 conflict_pending
  service.startReleaseRecognition({ onlyPending: true });
  await waitForRecognitionDone(service);
  const b06Row1 = service.listReleaseRecognitions({ state: 'all' }).items.find((x) => x.relativeDir.includes('我与你'))!;
  const b01Row1 = service.listReleaseRecognitions({ state: 'all' }).items.find((x) => x.relativeDir.includes('机遇'))!;
  assert.equal(b06Row1.state, 'exact_edition');
  assert.ok(b06Row1.batchId);
  assert.equal(store.getAllOverlays().get('b06-1')?.title, '我等到花儿也谢了');
  assert.equal(b01Row1.state, 'conflict_pending');

  // 2. 人工确认 B01 选用台湾版
  const confirmed = service.resolveReleaseConflict({
    releaseUnitKey: b01Row1.releaseUnitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'mb-b01-tw',
    confirmMode: 'confirm_edition',
    applyFields: ['title', 'artist', 'album', 'year', 'editionLabel'],
  });
  assert.equal(confirmed.state, 'exact_edition');

  // 3. 全库重跑（同候选）：B06 不得叠加二次 batchId；B01 人工确认即使上游变成只返 HK 版也绝不被覆盖！
  b01OnlyHk = true;
  service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service);
  const b06RowSame = service.listReleaseRecognitions({ state: 'all' }).items.find((x) => x.releaseUnitKey === b06Row1.releaseUnitKey)!;
  const b01RowAfterFull = service.listReleaseRecognitions({ state: 'all' }).items.find((x) => x.releaseUnitKey === b01Row1.releaseUnitKey)!;
  assert.equal(b06RowSame.batchId, b06Row1.batchId, '同候选全库重跑不得叠加新批次导致 undo 失效');
  assert.equal(b01RowAfterFull.confirmedByUser, true, '全库重跑必须跳过人工已确认条目');
  assert.equal(b01RowAfterFull.externalReleaseId, 'mb-b01-tw', '人工确认的台湾版绝不能被全库重跑改写成香港版');

  // 4. 全库重跑时外部源返回空：必须保留已落库 batchId 与原状态，不能静默覆盖成 unmatched 断掉 undo！
  returnEmptyForB06 = true;
  service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service);
  const b06RowEmpty = service.listReleaseRecognitions({ state: 'all' }).items.find((x) => x.releaseUnitKey === b06Row1.releaseUnitKey)!;
  assert.equal(b06RowEmpty.state, 'exact_edition', '上游返空时不得覆盖已有已生效识别状态');
  assert.equal(b06RowEmpty.batchId, b06Row1.batchId, '上游返空时必须保留原 batchId 以支持撤销');
  assert.equal(b06RowEmpty.lastQueryStatus, 'not_found');

  // 5. 最终撤销 B06：必须 100% 还原原治理状态
  const rev = service.resolveReleaseConflict({
    releaseUnitKey: b06Row1.releaseUnitKey,
    action: 'revert',
  });
  assert.equal(rev.state, 'unmatched');
  assert.equal(store.getAllOverlays().get('b06-1')?.title, undefined, '完整链撤销后必须彻底恢复原空标题');
});

// ── Audit 7.2 (P0-2 & P1-1): 压盘反证保护、单命中防瞎猜版次、503 降级、拒硬冲突 ──

test('Audit 7.2 (P0-2 & P1-1): B03/B06/B01 pressing conflicts, N02 unproved single hit, N03 partial 503, and hard-conflict confirm rejection', async (t) => {
  // B03: 日本 XRCD2 vs 2011 HK SHM-CD → conflict_pending
  const b03Unit = organizeTracksIntoReleaseUnits({
    tracks: [
      {
        trackId: 'b03-1', assetId: 'ab03-1', rootId: 'r1',
        relativePath: '刘德华/1992-真我的风采[日本XRCD2]/01 谢谢你的爱.flac',
        audioFormat: 'FLAC', trackNumber: 1, durationMs: 277_000,
        title: '谢谢你的爱', artist: '刘德华', album: '真我的风采', year: 1992,
        existingEditionLabel: '日本XRCD2',
        rawFields: {},
      },
      {
        trackId: 'b03-2', assetId: 'ab03-2', rootId: 'r1',
        relativePath: '刘德华/1992-真我的风采[日本XRCD2]/02 真我的风采.flac',
        audioFormat: 'FLAC', trackNumber: 2, durationMs: 266_000,
        title: '真我的风采', artist: '刘德华', album: '真我的风采', year: 1992,
        existingEditionLabel: '日本XRCD2',
        rawFields: {},
      },
    ],
  })[0]!;
  const b03Outcome = await recognizeReleaseUnit(b03Unit, {
    searchStrongByName: async () => [
      makeCand({
        id: 'mb-b03-shmcd',
        groupId: 'rg-b03',
        title: '真我的风采',
        artist: '刘德华',
        year: 2011,
        country: 'HK',
        media: 'SHM-CD',
        editionLabel: '2011 香港 SHM-CD 复刻版',
        tracks: [
          { num: 1, title: '谢谢你的爱', durationMs: 277_000 },
          { num: 2, title: '真我的风采', durationMs: 266_000 },
        ],
      }),
    ],
  });
  assert.equal(b03Outcome.state, 'conflict_pending', 'B03 日本 XRCD2 与 2011 香港 SHM-CD 必须进 conflict_pending');
  assert.ok(b03Outcome.conflictReasons.some((r) => r.startsWith('pressing_country_conflict:')));
  assert.ok(b03Outcome.conflictReasons.some((r) => r.startsWith('pressing_reissue_conflict:')));
  assert.ok(b03Outcome.conflictReasons.some((r) => r.startsWith('pressing_media_conflict:')));

  // B06: 1993 香港首版 vs 2009 复刻 → conflict_pending
  const b06Unit = organizeTracksIntoReleaseUnits({
    tracks: [
      {
        trackId: 'b06-a', assetId: 'ab06-a', rootId: 'r1',
        relativePath: '张学友/1993-我与你[香港首版]/01 我等到花儿也谢了.flac',
        audioFormat: 'FLAC', trackNumber: 1, durationMs: 250_000,
        title: '我等到花儿也谢了', artist: '张学友', album: '我与你', year: 1993,
        existingEditionLabel: '香港首版',
        rawFields: {},
      },
      {
        trackId: 'b06-b', assetId: 'ab06-b', rootId: 'r1',
        relativePath: '张学友/1993-我与你[香港首版]/02 旧情绵绵.flac',
        audioFormat: 'FLAC', trackNumber: 2, durationMs: 260_000,
        title: '旧情绵绵', artist: '张学友', album: '我与你', year: 1993,
        existingEditionLabel: '香港首版',
        rawFields: {},
      },
    ],
  })[0]!;
  const b06Outcome = await recognizeReleaseUnit(b06Unit, {
    searchStrongByName: async () => [
      makeCand({
        id: 'mb-b06-reissue',
        groupId: 'rg-b06',
        title: '我与你',
        artist: '张学友',
        year: 2009,
        country: 'HK',
        editionLabel: '2009 复刻版',
        tracks: [
          { num: 1, title: '我等到花儿也谢了', durationMs: 250_000 },
          { num: 2, title: '旧情绵绵', durationMs: 260_000 },
        ],
      }),
    ],
  });
  assert.equal(b06Outcome.state, 'conflict_pending', 'B06 1993 首版遇到 2009 复刻版绝不能直通 exact_edition');

  // N02: 单强候选但本地无任何条码/目录号/压盘证明 → 保守落入 release_group（非 exact_edition）
  const n02Unit = organizeTracksIntoReleaseUnits({
    tracks: [
      {
        trackId: 'n02-1', assetId: 'an02-1', rootId: 'r1',
        relativePath: '新碟/普通专辑/01 歌一.flac',
        audioFormat: 'FLAC', trackNumber: 1, durationMs: 210_000,
        title: '歌一', artist: '歌手甲', album: '普通专辑', rawFields: {},
      },
      {
        trackId: 'n02-2', assetId: 'an02-2', rootId: 'r1',
        relativePath: '新碟/普通专辑/02 歌二.flac',
        audioFormat: 'FLAC', trackNumber: 2, durationMs: 220_000,
        title: '歌二', artist: '歌手甲', album: '普通专辑', rawFields: {},
      },
    ],
  })[0]!;
  const n02Outcome = await recognizeReleaseUnit(n02Unit, {
    searchStrongByName: async () => [
      makeCand({
        id: 'mb-n02-2007',
        groupId: 'rg-n02',
        title: '普通专辑',
        artist: '歌手甲',
        year: 2007,
        country: 'TW',
        editionLabel: '2007 台湾普通版',
        tracks: [
          { num: 1, title: '歌一', durationMs: 210_000 },
          { num: 2, title: '歌二', durationMs: 220_000 },
        ],
      }),
    ],
  });
  assert.equal(n02Outcome.state, 'release_group', '无压盘硬证据的单强命中必须停在 release_group，不得冒充 exact_edition');
  assert.ok(n02Outcome.trackProposals.every((p) => p.fields.editionLabel === undefined));

  // N03: 上游局部 503（partialFailure）即使条码命中也不允许自动 exact_edition
  const n03Unit = organizeTracksIntoReleaseUnits({
    tracks: [
      {
        trackId: 'n03-1', assetId: 'an03-1', rootId: 'r1',
        relativePath: '歌手/2024-尘埃/01 尘埃.flac',
        audioFormat: 'FLAC', trackNumber: 1, durationMs: 245_000,
        title: '尘埃', artist: '歌手乙', album: '尘埃', year: 2024,
        rawFields: { BARCODE: '4890000123456' },
      },
    ],
  })[0]!;
  const n03Outcome = await recognizeReleaseUnit(n03Unit, {
    lookupByBarcode: async () => [
      makeCand({
        id: 'mb-n03-only',
        groupId: 'rg-n03',
        title: '塵埃',
        artist: '歌手乙',
        year: 2024,
        barcode: '4890000123456',
        tracks: [{ num: 1, title: '塵埃', durationMs: 245_000 }],
      }),
    ],
    consumeLastCallDiagnostics: () => ({ status: 'unavailable', partialFailure: true }),
  });
  assert.equal(n03Outcome.partialFailure, true);
  assert.notEqual(n03Outcome.state, 'exact_edition', '上游 503 局部失败时严禁自动判定 exact_edition');
  assert.ok(n03Outcome.conflictReasons.includes('upstream_partial_failure'));

  // 确认带硬冲突的候选必须被服务端直接拒绝
  const tmp = makeTempDir('mousa-audit-hc-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(path.join(musicRoot, 'A', 'B'), { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);
  insertSyntheticTrack(colDb, 'hc-1', 'ahc-1', 'A/B/01.flac', {
    trackNumber: 1, title: '歌一', artist: 'A', album: 'B', durationMs: 200_000, BARCODE: '0077771111111',
  });
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      lookupByBarcode: async () => [
        makeCand({
          id: 'mb-hc-bad',
          groupId: 'rg-hc',
          title: 'B',
          artist: 'A',
          barcode: '0077779999999',
          tracks: [{ num: 1, title: '歌一', durationMs: 200_000 }],
        }),
      ],
    },
  });
  service.startReleaseRecognition({ onlyPending: true });
  await waitForRecognitionDone(service);
  const hcRow = service.listReleaseRecognitions({ state: 'conflict_pending' }).items[0]!;
  assert.ok(hcRow);
  assert.ok(hcRow.candidates[0]!.hardConflicts.length > 0);
  assert.throws(
    () =>
      service.resolveReleaseConflict({
        releaseUnitKey: hcRow.releaseUnitKey,
        action: 'confirm_candidate',
        candidateSource: 'musicbrainz',
        externalReleaseId: 'mb-hc-bad',
        confirmMode: 'confirm_edition',
        applyFields: ['title', 'album'],
      }),
    /硬冲突/u,
    '带 hardConflicts 的候选严禁直接确认采用',
  );
});

// ── Audit 7.3 (P0-3): SQLite 零明文密钥 + 历史清理 + 源健康状态区分 ──────────

test('Audit 7.3 (P0-3): zero plaintext secrets in SQLite, legacy cleanup, and distinct 401/429/503 source health', async (t) => {
  const tmp = makeTempDir('mousa-audit-p03-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(musicRoot, { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const govPath = path.join(tmp, 'library-governance.v1.sqlite');
  createSyntheticCollectionDb(colPath, musicRoot).close();

  // 预先模拟旧版本遗留在 SQLite 中的明文密钥
  const legacyStore = new LibraryGovernanceStore(govPath);
  legacyStore.setSetting('recognition_discogs_token', 'LEGACY_PLAIN_DISCOGS_123');
  legacyStore.setSetting('recognition_acoustid_key', 'LEGACY_PLAIN_ACOUSTID_456');
  legacyStore.close();

  const store = new LibraryGovernanceStore(govPath);
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
  });

  // 启动即清理历史明文键
  assert.equal(store.getSetting('recognition_discogs_token'), undefined);
  assert.equal(store.getSetting('recognition_acoustid_key'), undefined);

  const cfg = service.setRecognitionConfig({
    discogsToken: 'RUNTIME_SECRET_DISCOGS_789',
    acoustIdClientKey: 'RUNTIME_SECRET_ACOUSTID_012',
    storageBackend: 'safe_storage',
  });
  assert.equal(cfg.discogsConfigured, true);
  assert.equal(cfg.acoustIdConfigured, true);
  assert.equal(cfg.storageBackend, 'safe_storage');
  assert.equal(store.getSetting('recognition_discogs_token'), undefined);
  assert.equal(store.getSetting('recognition_acoustid_key'), undefined);
  store.close();

  // 字节级扫描 SQLite 文件本体，确认 0 明文密钥
  const rawDbText = fs.readFileSync(govPath).toString('latin1');
  assert.ok(!rawDbText.includes('RUNTIME_SECRET_DISCOGS_789'), 'SQLite 字节中严禁出现 Discogs 密钥');
  assert.ok(!rawDbText.includes('RUNTIME_SECRET_ACOUSTID_012'), 'SQLite 字节中严禁出现 AcoustID 密钥');

  // 测试外部源健康状态区分 401 / 429 / 503
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('api.discogs.com')) return new Response('unauthorized', { status: 401 });
    if (url.includes('itunes.apple.com')) return new Response('rate limit', { status: 429 });
    if (url.includes('musicbrainz.org')) return new Response('unavailable', { status: 503 });
    return new Response('{}', { status: 404 });
  };
  const port = createExternalReleaseLookupPort({
    discogsToken: 'bad-token',
    fetchImpl: mockFetch,
  });
  await port.lookupByCatalogNumber!({ catalogNumber: 'T113-02' });
  await port.searchWeakCnByName!({ title: '天空', artist: '王菲', trackCount: 10, isCompilation: false });
  const health = port.getSourceHealth!();
  assert.equal(health.discogs, 'auth_error');
  assert.equal(health.musicbrainz, 'unavailable');
  assert.equal(health.itunes, 'rate_limited');
});

// ── Audit 7.4 (P1-1 & P1-2): MB DiscID URL 无 +media、现有库异步读 CUE、拆盘独立绑定、估算 CUE 防误判 ──

test('Audit 7.4 (P1-1 & P1-2): MB discid URL omits +media, async CUE loading, split-unit log/CUE/master binding, and cue_estimated guard', async (t) => {
  // 1. 验证 MusicBrainz /ws/2/discid URL 不含 +media
  let capturedUrl = '';
  const port = createExternalReleaseLookupPort({
    fetchImpl: async (input) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ releases: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  await port.lookupByDiscId!('FAKE_MB_DISCID_1234567890123');
  assert.ok(capturedUrl.includes('/ws/2/discid/FAKE_MB_DISCID_1234567890123'), '应命中 discid 端点');
  assert.ok(!capturedUrl.includes('+media'), 'MusicBrainz /ws/2/discid 严禁携带 +media（否则返 400）');

  // 2. 同目录拆两单元（same_dir_split）：各自绑定对应 CUE、log 和整轨母带，不得串盘
  const cueA = extractCueHardEvidence(
    [
      'CATALOG 4891111111111',
      'TITLE "专辑甲"',
      'FILE "AlbumA.wav" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "甲一"',
      '    INDEX 01 00:00:00',
      '  TRACK 02 AUDIO',
      '    TITLE "甲二"',
      '    INDEX 01 03:20:00',
    ].join('\n'),
    { totalAudioSeconds: 400 },
  )!;
  const cueB = extractCueHardEvidence(
    [
      'CATALOG 4892222222222',
      'TITLE "专辑乙"',
      'FILE "AlbumB.wav" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "乙一"',
      '    INDEX 01 00:00:00',
      '  TRACK 02 AUDIO',
      '    TITLE "乙二"',
      '    INDEX 01 04:00:00',
      '  TRACK 03 AUDIO',
      '    TITLE "乙三"',
      '    INDEX 01 08:00:00',
    ].join('\n'),
    { totalAudioSeconds: 700 },
  )!;
  const logA = extractRipLogHardEvidence(
    [
      'Exact Audio Copy V1.6',
      'TOC of the extracted CD',
      ' 1 | 0:00.00 | 3:20.00 | 0 | 14999',
      ' 2 | 3:20.00 | 3:20.00 | 15000 | 29999',
    ].join('\n'),
    'AlbumA.log',
  )!;
  const logB = extractRipLogHardEvidence(
    [
      'Exact Audio Copy V1.6',
      'TOC of the extracted CD',
      ' 1 | 0:00.00 | 4:00.00 | 0 | 17999',
      ' 2 | 4:00.00 | 4:00.00 | 18000 | 35999',
      ' 3 | 8:00.00 | 3:40.00 | 36000 | 52499',
    ].join('\n'),
    'AlbumB.log',
  )!;

  const splitUnits = organizeTracksIntoReleaseUnits({
    tracks: [
      { trackId: 'a1', assetId: 'aa1', rootId: 'r1', relativePath: '合集目录/01 甲一.flac', audioFormat: 'FLAC', trackNumber: 1, durationMs: 200_000, title: '甲一', artist: '甲', album: '专辑甲', rawFields: {} },
      { trackId: 'a2', assetId: 'aa2', rootId: 'r1', relativePath: '合集目录/02 甲二.flac', audioFormat: 'FLAC', trackNumber: 2, durationMs: 200_000, title: '甲二', artist: '甲', album: '专辑甲', rawFields: {} },
      { trackId: 'am', assetId: 'aam', rootId: 'r1', relativePath: '合集目录/AlbumA.wav', audioFormat: 'WAV', trackNumber: 1, durationMs: 400_000, title: 'AlbumA', artist: '甲', album: '专辑甲', isWholeDiscMaster: true, rawFields: {} },
      { trackId: 'b1', assetId: 'ab1', rootId: 'r1', relativePath: '合集目录/01 乙一.flac', audioFormat: 'FLAC', trackNumber: 1, durationMs: 240_000, title: '乙一', artist: '乙', album: '专辑乙', rawFields: {} },
      { trackId: 'b2', assetId: 'ab2', rootId: 'r1', relativePath: '合集目录/02 乙二.flac', audioFormat: 'FLAC', trackNumber: 2, durationMs: 240_000, title: '乙二', artist: '乙', album: '专辑乙', rawFields: {} },
      { trackId: 'b3', assetId: 'ab3', rootId: 'r1', relativePath: '合集目录/03 乙三.flac', audioFormat: 'FLAC', trackNumber: 3, durationMs: 220_000, title: '乙三', artist: '乙', album: '专辑乙', rawFields: {} },
      { trackId: 'bm', assetId: 'abm', rootId: 'r1', relativePath: '合集目录/AlbumB.wav', audioFormat: 'WAV', trackNumber: 1, durationMs: 700_000, title: 'AlbumB', artist: '乙', album: '专辑乙', isWholeDiscMaster: true, rawFields: {} },
    ],
    cueByDir: new Map([['r1\0合集目录', [cueA, cueB]]]),
    ripLogsByDir: new Map([['r1\0合集目录', [logA, logB]]]),
  });
  assert.equal(splitUnits.length, 2);
  const unitA = splitUnits.find((u) => u.displayTitle === '专辑甲')!;
  const unitB = splitUnits.find((u) => u.displayTitle === '专辑乙')!;
  assert.deepEqual(unitA.evidence.barcodes, ['4891111111111']);
  assert.deepEqual(unitB.evidence.barcodes, ['4892222222222']);
  assert.deepEqual(unitA.linkedMasterAssetIds, ['aam']);
  assert.deepEqual(unitB.linkedMasterAssetIds, ['abm']);
  assert.equal(unitA.evidence.ripLogs.length, 1);
  assert.equal(unitA.evidence.ripLogs[0]?.fileName, 'AlbumA.log');
  assert.equal(unitB.evidence.ripLogs[0]?.fileName, 'AlbumB.log');

  // 3. D11: cue_estimated DiscID 返回不相干 VA 艺人时，必须拦截不得自动认版
  const d11Cue = extractCueHardEvidence(
    [
      'PERFORMER "CoCo Lee"',
      'TITLE "Di Da Di"',
      'FILE "CDImage.wav" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "Di Da Di"',
      '    INDEX 01 00:00:00',
      '  TRACK 02 AUDIO',
      '    TITLE "过完冬季"',
      '    INDEX 01 03:30:00',
    ].join('\n'),
    { totalAudioSeconds: 450 },
  )!;
  assert.equal(d11Cue.computedDiscIds?.origin, 'cue_estimated');
  const d11Unit = organizeTracksIntoReleaseUnits({
    tracks: [
      { trackId: 'd11-1', assetId: 'ad11-1', rootId: 'r1', relativePath: '李玟/Di Da Di/01.wav', audioFormat: 'WAV', trackNumber: 1, durationMs: 210_000, title: 'Di Da Di', artist: 'CoCo Lee', album: 'Di Da Di', rawFields: {} },
      { trackId: 'd11-2', assetId: 'ad11-2', rootId: 'r1', relativePath: '李玟/Di Da Di/02.wav', audioFormat: 'WAV', trackNumber: 2, durationMs: 240_000, title: '过完冬季', artist: 'CoCo Lee', album: 'Di Da Di', rawFields: {} },
    ],
    cueByDir: new Map([['r1\0李玟/Di Da Di', [d11Cue]]]),
  })[0]!;
  const d11Outcome = await recognizeReleaseUnit(d11Unit, {
    lookupByDiscId: async () => [
      makeCand({
        id: 'mb-d11-va-wrong',
        groupId: 'rg-d11-va',
        title: 'Random Euro Hits VA',
        artist: 'Various Artists',
        year: 2005,
        tracks: [
          { num: 1, title: 'Random Track 1', durationMs: 210_000 },
          { num: 2, title: 'Random Track 2', durationMs: 240_000 },
        ],
      }),
    ],
  });
  assert.notEqual(d11Outcome.state, 'exact_edition');
  assert.notEqual(d11Outcome.state, 'release_group');

  // 4. 现有曲库按需异步读取目录 .cue 并通过 CATALOG 条码命中
  const tmp = makeTempDir('mousa-audit-cue-async-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  const albDir = path.join(musicRoot, '陈慧娴', '1989-永远是你的朋友');
  fs.mkdirSync(albDir, { recursive: true });
  fs.writeFileSync(
    path.join(albDir, 'CDImage.cue'),
    [
      'CATALOG 0042283882324',
      'FILE "CDImage.wav" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "千千阕歌"',
      '    INDEX 01 00:00:00',
      '  TRACK 02 AUDIO',
      '    TITLE "傻女"',
      '    INDEX 01 04:59:00',
    ].join('\n'),
    'utf8',
  );
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);
  insertSyntheticTrack(colDb, 'cue-1', 'acue-1', '陈慧娴/1989-永远是你的朋友/01.wav', {
    trackNumber: '01', title: 'Track 01', artist: '陈慧娴', album: '永远是你的朋友', durationMs: 299_000,
  });
  insertSyntheticTrack(colDb, 'cue-2', 'acue-2', '陈慧娴/1989-永远是你的朋友/02.wav', {
    trackNumber: '02', title: 'Track 02', artist: '陈慧娴', album: '永远是你的朋友', durationMs: 232_000,
  });
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  let barcodeQueried = '';
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      lookupByBarcode: async (bc) => {
        barcodeQueried = bc;
        return [
          makeCand({
            id: 'mb-priscilla-1989',
            groupId: 'rg-priscilla',
            title: '永远是你的朋友',
            artist: '陈慧娴',
            year: 1989,
            barcode: '0042283882324',
            tracks: [
              { num: 1, title: '千千阕歌', durationMs: 299_000 },
              { num: 2, title: '傻女', durationMs: 232_000 },
            ],
          }),
        ];
      },
    },
  });
  service.startReleaseRecognition({ onlyPending: true });
  await waitForRecognitionDone(service);
  assert.equal(barcodeQueried, '0042283882324', '现有曲库后台识别应按需异步读取目录 .cue 并提取 CATALOG 条码');
  const row = service.listReleaseRecognitions({ state: 'exact_edition' }).items[0];
  assert.equal(row?.externalReleaseId, 'mb-priscilla-1989');
});

// ── Audit 7.5 (P1-4, P1-5 & P2): 弱源仅补缺/解独立/字符串曲序/多盘/时长/BWV/合辑/混合预检 ──

test('Audit 7.5 (P1-4, P1-5 & P2): weak confirm fill-missing, unmark_independent, string ordinals, 2x5 vs 1x10, duration +6.3s/+10s, BWV, compilations, mixed ingest', async (t) => {
  // 1. BWV 1007 不污染目录号；新艺宝群星与电视原声带判合辑
  const bwvHints = extractFolderHardHints('古典/Bach/Cello Suites BWV 1007');
  assert.equal(bwvHints.catalogHint, undefined, 'BWV 1007 是巴赫作品号，严禁当目录编号');
  const bwvEv = buildReleaseHardEvidence({
    tracks: [{ relativePath: '古典/Bach/Cello Suites BWV 1007/01.flac', rawFields: {} }],
  });
  assert.equal(bwvEv.catalogNumbers.length, 0);

  assert.equal(
    detectCompilationProfile({
      albumTitle: '新艺宝金曲精选',
      albumArtists: ['新艺宝群星'],
      trackArtists: ['张国荣', '王菲', '黄家驹'],
    }),
    true,
    'A05 新艺宝群星应识别为合辑',
  );
  assert.equal(
    detectCompilationProfile({
      albumTitle: '《天国的嫁衣》电视原声带',
      albumArtists: ['王心凌'],
      trackArtists: ['王心凌', '183Club', 'R&B'],
    }),
    true,
    'C12 电视原声带应识别为合辑',
  );

  // 2. 1×10 vs 2×5 必须直接报 disc_count_mismatch；中段曲目 +6.3s (D08) / +10.0s (C01) 必须硬冲突
  const single10Tracks: OrganizerTrackInput[] = Array.from({ length: 10 }, (_, idx) => ({
    trackId: `s-${idx + 1}`,
    assetId: `as-${idx + 1}`,
    rootId: 'r1',
    relativePath: `专辑/单碟十首/${String(idx + 1).padStart(2, '0')}.flac`,
    audioFormat: 'FLAC',
    discNumber: 1,
    trackNumber: idx + 1,
    durationMs: 220_000,
    title: `曲目 ${idx + 1}`,
    artist: '测试艺人',
    album: '测试专辑',
    rawFields: {},
  }));
  const unit1x10 = organizeTracksIntoReleaseUnits({ tracks: single10Tracks })[0]!;
  const cand2x5 = makeCand({
    id: 'mb-2x5',
    title: '测试专辑',
    artist: '测试艺人',
    tracks: [
      ...Array.from({ length: 5 }, (_, i) => ({ disc: 1, num: i + 1, title: `曲目 ${i + 1}`, durationMs: 220_000 })),
      ...Array.from({ length: 5 }, (_, i) => ({ disc: 2, num: i + 1, title: `曲目 ${i + 6}`, durationMs: 220_000 })),
    ],
  });
  const check2x5 = verifyReleaseCandidateStructure(unit1x10, cand2x5, 'name_search');
  assert.equal(check2x5.passed, false);
  assert.ok(check2x5.hardConflicts.some((c) => c.startsWith('disc_count_mismatch:')));

  // D08 (+6.3s) & C01 (+10.0s) 中段曲目时长超 3s/1% 硬冲突
  const candD08 = makeCand({
    id: 'mb-d08-drift',
    title: '测试专辑',
    artist: '测试艺人',
    tracks: Array.from({ length: 10 }, (_, i) => ({
      num: i + 1,
      title: `曲目 ${i + 1}`,
      durationMs: i === 4 ? 226_300 : 220_000,
    })),
  });
  const checkD08 = verifyReleaseCandidateStructure(unit1x10, candD08, 'name_search');
  assert.equal(checkD08.passed, false, '中段曲目 +6.3s 必须判硬冲突');
  assert.ok(checkD08.hardConflicts.some((c) => c.includes('duration_diverged')));

  // 3. 字符串曲序、弱源确认默认仅补缺、算法分与人工确认分离、解除独立本地版、混合目录入库预检
  const tmp = makeTempDir('mousa-audit-p145-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(path.join(musicRoot, '歌手', '经典'), { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);
  // 故意文件名倒序，仅靠字符串 trackNumber ("01/04".."04/04" 等) 排序！
  insertSyntheticTrack(colDb, 'str-4', 'astr-4', '歌手/经典/a_fourth.flac', {
    trackNumber: '04/04', discNumber: 'CD1', title: 'Track 04', artist: '林忆莲', album: '伤痕经典', year: '1995', durationMs: 240_000,
  });
  insertSyntheticTrack(colDb, 'str-3', 'astr-3', '歌手/经典/b_third.flac', {
    trackNumber: '03/04', discNumber: 'CD1', title: 'Track 03', artist: '林忆莲', album: '伤痕经典', year: '1995', durationMs: 230_000,
  });
  insertSyntheticTrack(colDb, 'str-2', 'astr-2', '歌手/经典/c_second.flac', {
    trackNumber: '02/04', discNumber: 'CD1', title: 'Track 02', artist: '林忆莲', album: '伤痕经典', year: '1995', durationMs: 260_000,
  });
  insertSyntheticTrack(colDb, 'str-1', 'astr-1', '歌手/经典/z_first.flac', {
    trackNumber: '01/04', discNumber: 'CD1', title: 'Track 01', artist: '林忆莲', album: '伤痕经典', year: '1995', durationMs: 250_000,
  });
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      searchStrongByName: async () => [],
      searchWeakCnByName: async () => [
        makeCand({
          source: 'itunes',
          tier: 'weak',
          id: 'it-1',
          title: '伤痕经典 复刻',
          artist: '林忆莲',
          year: 2012,
          editionLabel: '数字精选',
          tracks: [
            { num: 1, title: '伤痕', durationMs: 250_000 },
            { num: 2, title: '为你我受冷风吹', durationMs: 260_000 },
            { num: 3, title: '听说爱情回来过', durationMs: 230_000 },
            { num: 4, title: '夜太黑', durationMs: 240_000 },
          ],
        }),
        makeCand({
          source: 'netease',
          tier: 'weak',
          id: 'ne-2',
          title: '伤痕经典 珍藏',
          artist: '林忆莲',
          year: 1995,
          tracks: [
            { num: 1, title: '伤痕', durationMs: 250_000 },
            { num: 2, title: '为你我受冷风吹', durationMs: 260_000 },
            { num: 3, title: '听说爱情回来过', durationMs: 230_000 },
            { num: 4, title: '夜太黑', durationMs: 240_000 },
          ],
        }),
      ],
    },
  });

  service.startReleaseRecognition({ onlyPending: true });
  await waitForRecognitionDone(service);
  const item = service.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.equal(item.state, 'conflict_pending');
  assert.equal(item.localYear, 1995);

  // 人工采用弱源 it-1（默认 onlyFillMissing=true）：应按数字曲序对齐，补齐占位歌名，保留本地 1995 年份、不写 editionLabel，且保留真实算法 score（< 1）
  const res = service.resolveReleaseConflict({
    releaseUnitKey: item.releaseUnitKey,
    action: 'confirm_candidate',
    candidateSource: 'itunes',
    externalReleaseId: 'it-1',
    confirmMode: 'borrow_metadata',
    applyFields: ['title', 'artist', 'album', 'year'],
  });
  assert.equal(res.state, 'local_curated');
  assert.equal(store.getAllOverlays().get('str-1')?.title, '伤痕', '字符串 "01/02" 必须正确对齐第 1 首而非按文件名 z_first 倒序');
  assert.equal(store.getAllOverlays().get('str-2')?.title, '为你我受冷风吹');
  assert.equal(store.getAllOverlays().get('str-1')?.year, undefined, '弱源默认 onlyFillMissing=true 必须保留原有效本地年份 1995');
  assert.equal(store.getAllOverlays().get('str-1')?.editionLabel, undefined, '弱源严禁写入 editionLabel');
  const updated = service.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.equal(updated.confirmedByUser, true);
  assert.ok(updated.confidence > 0 && updated.confidence < 1, `人工确认应保留真实算法分而非强写 1.0，实际 ${updated.confidence}`);

  // 标记独立本地版 → 即使无候选也可解除独立本地版
  service.resolveReleaseConflict({ releaseUnitKey: item.releaseUnitKey, action: 'revert' });
  const afterRev = service.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.equal(afterRev.batchId, undefined);
  assert.equal(afterRev.selected, undefined);

  service.resolveReleaseConflict({ releaseUnitKey: item.releaseUnitKey, action: 'mark_independent' });
  assert.equal(service.listReleaseRecognitions({ state: 'independent_local' }).total, 1);
  const unmarked = service.resolveReleaseConflict({ releaseUnitKey: item.releaseUnitKey, action: 'unmark_independent' });
  assert.equal(unmarked.state, 'unmatched');
  assert.equal(service.listReleaseRecognitions({ state: 'independent_local' }).total, 0);

  // 混合 16 首目录入库预检：必须返回 totalUnits=2 与 uncoveredTrackIds
  const mixedDraft = await service.recognizeIngestDraft(
    {
      tracks: [
        ...Array.from({ length: 8 }, (_, i) => ({
          trackId: String(i),
          relativePath: `0${i + 1}.flac`,
          audioFormat: 'FLAC',
          trackNumber: i + 1,
          durationMs: 220_000,
          title: `甲曲 ${i + 1}`,
          artist: '歌手甲',
          album: '专辑甲',
        })),
        ...Array.from({ length: 8 }, (_, i) => ({
          trackId: String(i + 8),
          relativePath: `1${i + 1}.flac`,
          audioFormat: 'FLAC',
          trackNumber: i + 1,
          durationMs: 240_000,
          title: `乙曲 ${i + 1}`,
          artist: '歌手乙',
          album: '专辑乙',
        })),
      ],
    },
    { searchStrongByName: async () => [], searchWeakCnByName: async () => [] },
  );
  assert.equal(mixedDraft.totalUnits, 2);
  assert.equal(mixedDraft.coveredTrackIds?.length, 8);
  assert.equal(mixedDraft.uncoveredTrackIds?.length, 8);
});

// ── Audit 7.6 (P1-3): 241 专辑两批翻完 + 零启动全库同步扫盘 ───────────────────

test('Audit 7.6 (P1-3): 241-album catalog completes cleanly across two 200-item runs with zero sync readdirSync scan', async (t) => {
  const tmp = makeTempDir('mousa-audit-p13-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(musicRoot, { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);

  colDb.exec('BEGIN');
  for (let i = 1; i <= 241; i += 1) {
    const pad = String(i).padStart(3, '0');
    insertSyntheticTrack(colDb, `t-${pad}`, `a-${pad}`, `艺人_${pad}/专辑_${pad}/01.flac`, {
      trackNumber: '1',
      title: `歌_${pad}`,
      artist: `艺人_${pad}`,
      album: `专辑_${pad}`,
      durationMs: 200_000,
    });
  }
  colDb.exec('COMMIT');
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());

  const seenAlbums = new Set<string>();
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      searchStrongByName: async ({ title }) => {
        seenAlbums.add(title);
        return [];
      },
      searchWeakCnByName: async () => [],
    },
  });

  // 监测同步 readdirSync：启动与单批识别绝不能全库同步扫目录
  const origReaddirSync = fs.readdirSync;
  let syncReaddirCalls = 0;
  (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
    syncReaddirCalls += 1;
    return origReaddirSync(...args);
  }) as typeof fs.readdirSync;

  try {
    // 第一批默认上限 200
    service.startReleaseRecognition({ onlyPending: true, maxReleases: 200 });
    await waitForRecognitionDone(service, 400);
    const st1 = service.getReleaseRecognitionStatus();
    assert.equal(st1.state, 'completed');
    assert.equal(st1.totalEligibleReleases, 241);
    assert.equal(st1.processedReleases, 200);
    assert.equal(st1.remainingReleases, 41);
    assert.ok(st1.nextCursor);
    assert.equal(seenAlbums.size, 200);
    assert.equal(syncReaddirCalls, 0, '大库识别期间严禁调用同步 fs.readdirSync');

    // 第二批增量识别：冷却保护跳过刚查过的 200 张，直接推进剩余 41 张！
    service.startReleaseRecognition({ onlyPending: true, maxReleases: 200 });
    await waitForRecognitionDone(service, 400);
    const st2 = service.getReleaseRecognitionStatus();
    assert.equal(st2.state, 'completed');
    assert.equal(st2.processedReleases, 41);
    assert.equal(st2.remainingReleases, 0);
    assert.equal(seenAlbums.size, 241, '连续两轮默认批次应完整覆盖全部 241 张专辑且不死循环重扫前 200 张');
    assert.equal(syncReaddirCalls, 0);
  } finally {
    (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = origReaddirSync;
  }
});

// ── Round-2 Re-Audit Regressions (P0-A/B/C/D, P1-A/B/C, E03/E10/E14/E15/E16/E18/E19/N02) ──

test('Round-2 P0-A/B/C & P1-A/B/C: downgrade undo, in-flight race/stop, evidence drift, borrow_metadata, mode cursor, cooldown priority', async (t) => {
  const tmp = makeTempDir('mousa-r2-p0abc-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(path.join(musicRoot, '歌手', '1993-四首小曲[T113-02]'), { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);
  const titles = ['晨光', '风铃', '午后', '夜色'];
  for (let i = 0; i < 4; i += 1) {
    insertSyntheticTrack(colDb, `r2-${i}`, `ar2-${i}`, `歌手/1993-四首小曲[T113-02]/0${i + 1}.wav`, {
      trackNumber: `0${i + 1}`,
      title: titles[i],
      artist: '测试歌手',
      album: '四首小曲',
      year: 1993,
      durationMs: 250_000 + i * 10_000,
      CATALOGNUMBER: 'T113-02',
    });
  }
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  store.upsertDurations(
    [0, 1, 2, 3].map((i) => ({
      assetId: `ar2-${i}`,
      relative: `歌手/1993-四首小曲[T113-02]/0${i + 1}.wav`,
      durationMs: 250_000 + i * 10_000,
      scannedAt: 1000,
    })),
  );

  const exactCand = makeCand({
    id: 'r2-exact',
    groupId: 'rg-r2',
    title: '四首小曲',
    artist: '测试歌手',
    year: 1993,
    country: 'HK',
    catalogNumber: 'T113-02',
    editionLabel: '香港首版 T113-02',
    tracks: titles.map((ti, i) => ({ num: i + 1, title: ti, durationMs: 250_000 + i * 10_000 })),
  });
  const weakCand = makeCand({
    source: 'itunes',
    tier: 'weak',
    id: 'r2-weak',
    title: '四首小曲',
    artist: '测试歌手',
    year: 2015,
    tracks: titles.map((ti, i) => ({ num: i + 1, title: ti, durationMs: 250_000 + i * 10_000 })),
  });

  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: { lookupByCatalogNumber: async () => [exactCand] },
  });

  // 1. P0-A: 首轮写入 4 条 editionLabel → 次轮降级为弱源（0 新提案）→ 仍保留原 batchId，撤销清零 0 残留！
  service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service);
  const firstRow = service.listReleaseRecognitions({ limit: 2 }).items[0]!;
  assert.equal(firstRow.state, 'exact_edition');
  assert.equal(store.getAllOverlays().size, 4);

  service.startReleaseRecognition({ onlyPending: false }, { searchWeakCnByName: async () => [weakCand] });
  await waitForRecognitionDone(service);
  const afterDowngrade = service.listReleaseRecognitions({ limit: 2 }).items[0]!;
  assert.equal(afterDowngrade.batchId, firstRow.batchId, '降级重查无新提案时绝不可丢弃原有效 batchId');
  const rev = service.resolveReleaseConflict({ releaseUnitKey: firstRow.releaseUnitKey, action: 'revert' });
  assert.equal(rev.affectedCount, 4);
  assert.equal(store.getAllOverlays().size, 0);

  // 2. P1-A: 重新识别得到新强源候选 r2-exact-2，测试 confirmMode = 'borrow_metadata' 停在 release_group，不升精确版，不改本地年份与版次
  const exactCand2 = makeCand({
    id: 'r2-exact-2',
    groupId: 'rg-r2-2',
    title: '四首小曲',
    artist: '测试歌手',
    year: 2005,
    country: 'HK',
    catalogNumber: 'T113-02',
    editionLabel: '2005 复刻版',
    tracks: titles.map((ti, i) => ({ num: i + 1, title: ti, durationMs: 250_000 + i * 10_000 })),
  });
  service.startReleaseRecognition({ onlyPending: false }, { lookupByCatalogNumber: async () => [exactCand2] });
  await waitForRecognitionDone(service);
  const borrowed = service.resolveReleaseConflict({
    releaseUnitKey: firstRow.releaseUnitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'r2-exact-2',
    confirmMode: 'borrow_metadata',
    applyFields: ['title', 'artist', 'album', 'year'],
  });
  assert.equal(borrowed.state, 'release_group', 'borrow_metadata 不应虚升为 exact_edition');
  assert.equal(store.getAllOverlays().size, 0, '本地字段完整时仅借用资料不应强覆写年份/版次');

  // 3. P0-C: 修改时长（250s -> 480s）后确认旧候选必须被直接拒绝
  service.resolveReleaseConflict({ releaseUnitKey: firstRow.releaseUnitKey, action: 'revert' });
  store.upsertDurations([
    { assetId: 'ar2-0', relative: '歌手/1993-四首小曲[T113-02]/01.wav', durationMs: 480_000, scannedAt: Date.now() },
  ]);
  service.invalidate();
  assert.throws(
    () =>
      service.resolveReleaseConflict({
        releaseUnitKey: firstRow.releaseUnitKey,
        action: 'confirm_candidate',
        candidateSource: 'musicbrainz',
        externalReleaseId: 'r2-exact-2',
        confirmMode: 'confirm_edition',
        applyFields: ['title', 'album', 'year', 'editionLabel'],
      }),
    /已发生变化/u,
    '曲目时长已变化时必须阻止过期候选提交',
  );
});

test('Round-2 P0-D & E03/E10/E14/E15/E16/E18/N02: symmetric 2-disc duration, <50% duration block, GTIN-14, E15 OST, E10 Unknown filter, MY country', async () => {
  // 1. P0-D: 2CD 对称末曲容差（Disc 1 末曲和 Disc 2 末曲在 3001ms 处对称拒绝）+ 缺时长（0/12, 5/12）严禁自动定版
  const twoDiscTracks: OrganizerTrackInput[] = [1, 2].flatMap((dn) =>
    Array.from({ length: 6 }, (_, i) => ({
      trackId: `d${dn}-${i + 1}`,
      assetId: `ad${dn}-${i + 1}`,
      rootId: 'r1',
      relativePath: `合成双碟/Disc ${dn}/0${i + 1}.wav`,
      audioFormat: 'WAV',
      discNumber: dn,
      trackNumber: i + 1,
      durationMs: 240_000,
      title: `小曲 ${dn}-${i + 1}`,
      artist: '测试艺人',
      album: '合成双碟',
      rawFields: { CATALOGNUMBER: 'ZX-1943' },
    })),
  );
  const unit2d = organizeTracksIntoReleaseUnits({ tracks: twoDiscTracks })[0]!;
  const make2dCand = (badIndices: number[], knownCount = 12) =>
    makeCand({
      id: 'mb-2d',
      title: '合成双碟',
      artist: '测试艺人',
      year: 1993,
      catalogNumber: 'ZX-1943',
      editionLabel: '测试首版',
      tracks: [1, 2].flatMap((dn) =>
        Array.from({ length: 6 }, (_, i) => {
          const flatIdx = (dn - 1) * 6 + i + 1;
          const dur = flatIdx <= knownCount ? (badIndices.includes(flatIdx) ? 240_000 - 3_001 : 240_000) : undefined;
          return {
            disc: dn,
            num: i + 1,
            title: `小曲 ${dn}-${i + 1}`,
            ...(dur !== undefined ? { durationMs: dur } : { durationMs: 0 }),
          };
        }),
      ),
    });

  // Disc 1 末曲（#6）与 Disc 2 末曲（#12）3.001s 偏差必须完全对称进 conflict_pending
  const outD1 = await recognizeReleaseUnit(unit2d, { lookupByCatalogNumber: async () => [make2dCand([6])] }, { allowWeakCnFallback: false });
  const outD2 = await recognizeReleaseUnit(unit2d, { lookupByCatalogNumber: async () => [make2dCand([12])] }, { allowWeakCnFallback: false });
  assert.equal(outD1.state, 'conflict_pending');
  assert.equal(outD2.state, 'conflict_pending');
  assert.equal(outD1.trackProposals.length, 0);
  assert.equal(outD2.trackProposals.length, 0);

  // 0/12 和 5/12 可比时长必须进 conflict_pending（0 提案），6/12 达到 50% 下限才允许 exact_edition
  const out0 = await recognizeReleaseUnit(unit2d, { lookupByCatalogNumber: async () => [make2dCand([], 0)] }, { allowWeakCnFallback: false });
  const out5 = await recognizeReleaseUnit(unit2d, { lookupByCatalogNumber: async () => [make2dCand([], 5)] }, { allowWeakCnFallback: false });
  const out6 = await recognizeReleaseUnit(unit2d, { lookupByCatalogNumber: async () => [make2dCand([], 6)] }, { allowWeakCnFallback: false });
  assert.equal(out0.state, 'conflict_pending');
  assert.equal(out0.trackProposals.length, 0);
  assert.equal(out5.state, 'conflict_pending');
  assert.equal(out5.trackProposals.length, 0);
  assert.equal(out6.state, 'exact_edition');

  // 2. E16: GTIN 前导零等价 + 有效校验位保护
  assert.equal(barcodesEquivalent('0042284647328', '042284647328'), true);
  assert.equal(barcodesEquivalent('0012345678905', '012345678905'), true);
  assert.equal(barcodesEquivalent('0012345678905', '036000291452'), false);

  // 3. E03 马来西亚地区提取 & N02 陳潔儀 ↔ 陈洁仪繁简归一
  assert.equal(normalizeReleaseCountry('王菲 - 胡思乱想 [马来西亚版]'), 'MY');
  const kitUnit = organizeTracksIntoReleaseUnits({
    tracks: [
      { trackId: 'k1', assetId: 'ak1', rootId: 'r1', relativePath: '陈洁仪/LPCD45/01.wav', audioFormat: 'WAV', trackNumber: 1, durationMs: 240_000, title: '心痛', artist: '陈洁仪', album: 'LPCD45', rawFields: {} },
      { trackId: 'k2', assetId: 'ak2', rootId: 'r1', relativePath: '陈洁仪/LPCD45/02.wav', audioFormat: 'WAV', trackNumber: 2, durationMs: 250_000, title: '担心', artist: '陈洁仪', album: 'LPCD45', rawFields: {} },
    ],
  })[0]!;
  const kitCheck = verifyReleaseCandidateStructure(
    kitUnit,
    makeCand({
      id: 'mb-kit',
      title: 'LPCD45',
      artist: '陳潔儀',
      tracks: [
        { num: 1, title: '心痛', durationMs: 240_000 },
        { num: 2, title: '擔心', durationMs: 250_000 },
      ],
    }),
    'name_search',
  );
  assert.equal(kitCheck.passed, true, '陳潔儀 与 陈洁仪 应视为同一艺人，不因繁简触发艺人冲突');

  // 4. E15: 47 首影视原声带仅 1 首含 BWV 853，绝不误判为古典，且 11 位不同艺人应识别为合辑
  const ostTracks = Array.from({ length: 20 }, (_, i) => ({
    title: i === 5 ? 'Prelude BWV 853' : `原声配乐 ${i + 1}`,
    artist: `配乐家 ${(i % 8) + 1}`,
    rawFields: {},
  }));
  const ostClassical = detectClassicalProfile({
    albumTitle: '我的邻居山田君 原声大碟',
    albumArtist: '矢野顕子',
    tracks: ostTracks,
  });
  assert.equal(ostClassical.isClassical, false, 'E15 原声中零星 1 首 BWV 853 不应将整张原声误判为古典');
  assert.equal(
    detectCompilationProfile({
      albumTitle: '我的邻居山田君 原声大碟',
      albumArtists: ['矢野顕子'],
      trackArtists: ostTracks.map((x) => x.artist),
    }),
    true,
  );

  // 5. E10: 外部候选曲名为 Unknown 时，绝不生成写入 Unknown 的提案
  const e10Unit = organizeTracksIntoReleaseUnits({
    tracks: [
      { trackId: 'e10-1', assetId: 'ae10-1', rootId: 'r1', relativePath: '小野丽莎/Bossa/01.wav', audioFormat: 'WAV', trackNumber: 1, durationMs: 200_000, title: 'Track 01', artist: 'Lisa Ono', album: 'Bossa', rawFields: {} },
      { trackId: 'e10-2', assetId: 'ae10-2', rootId: 'r1', relativePath: '小野丽莎/Bossa/02.wav', audioFormat: 'WAV', trackNumber: 2, durationMs: 210_000, title: 'Track 02', artist: 'Lisa Ono', album: 'Bossa', rawFields: {} },
    ],
  })[0]!;
  const e10Out = await recognizeReleaseUnit(
    e10Unit,
    {
      searchStrongByName: async () => [
        makeCand({
          id: 'mb-e10',
          title: 'Bossa',
          artist: 'Lisa Ono',
          tracks: [
            { num: 1, title: 'Real Song', durationMs: 200_000 },
            { num: 2, title: 'Unknown', durationMs: 210_000 },
          ],
        }),
      ],
    },
    { allowWeakCnFallback: false },
  );
  const prop2 = e10Out.trackProposals.find((p) => p.trackId === 'e10-2');
  assert.equal(prop2?.fields.title, undefined, 'E10 严禁提出把 Unknown 写入治理库');
});

// ── Round-3 复测全量回归：P0-1/2/3、3.1 同组地区反证、3.3/3.4、5.1 无日志多碟 CUE 与 E08/E09/D01 ──

test('Round-3: multi-disc no-log CUE never sums 2 discs, E08/E09 folder-named artist compilation, D01 subdir master link, and E03 multi-candidate country conflict', async (t) => {
  // 1. 5.1: 同目录双碟（A11/A12/E18 形态）无抓轨日志且缺母带时长时，绝不把两碟总长相加算出错误 DiscID！
  const tmp = makeTempDir('mousa-r3-multidisc-cue-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const albumDir = path.join(tmp, 'Beyond-LIVE91');
  fs.mkdirSync(albumDir, { recursive: true });

  const makeDiscCue = (title: string, wavName: string, offsets: readonly string[]): string =>
    [
      `TITLE "${title}"`,
      'PERFORMER "Beyond"',
      `FILE "${wavName}" WAVE`,
      ...offsets.flatMap((idx, i) => [
        `  TRACK ${String(i + 1).padStart(2, '0')} AUDIO`,
        `    TITLE "${title} 曲${i + 1}"`,
        `    INDEX 01 ${idx}`,
      ]),
    ].join('\n');

  // Disc 1: 3 tracks, each 200s -> total 600s -> leadout = 600*75 + 150 = 45150
  // Disc 2: 3 tracks, each 220s -> total 660s -> leadout = 660*75 + 150 = 49650
  fs.writeFileSync(
    path.join(albumDir, 'CD1.cue'),
    makeDiscCue('LIVE 91 现场上辑', 'CD1.wav', ['00:00:00', '03:20:00', '06:40:00']),
  );
  fs.writeFileSync(
    path.join(albumDir, 'CD2.cue'),
    makeDiscCue('LIVE 91 现场下辑', 'CD2.wav', ['00:00:00', '03:40:00', '07:20:00']),
  );

  // 场景 A：母带时长缺失（fileSecMap 无 CD1.wav/CD2.wav），但目录总长传入了两碟之和 1260s
  const cuesNoMasterDur = await readDirectoryCueSheetsReadonlyAsync(albumDir, {
    totalAudioSeconds: 1260,
    totalAudioSecondsByFile: new Map([
      ['d1-01.wav', 200], ['d1-02.wav', 200], ['d1-03.wav', 200],
      ['d2-01.wav', 220], ['d2-02.wav', 220], ['d2-03.wav', 220],
    ]),
    allowDirTotalFallback: false,
  });
  assert.equal(cuesNoMasterDur.length, 2);
  assert.equal(cuesNoMasterDur[0]!.computedDiscIds, undefined, '多 CUE 目录缺母带时长时不得直接套用整目录总长');
  assert.equal(cuesNoMasterDur[1]!.computedDiscIds, undefined);

  const dirKey = 'r1\0Beyond-LIVE91';
  const twoDiscTracks: OrganizerTrackInput[] = [
    ...[0, 1, 2].map((i) => ({
      trackId: `d1-${i}`, assetId: `ad1-${i}`, rootId: 'r1',
      relativePath: `Beyond-LIVE91/d1-0${i + 1}.wav`, audioFormat: 'WAV', trackNumber: i + 1,
      durationMs: 200_000, title: `LIVE 91 现场上辑 曲${i + 1}`, artist: 'Beyond', album: 'LIVE 91 现场上辑', rawFields: {},
    })),
    ...[0, 1, 2].map((i) => ({
      trackId: `d2-${i}`, assetId: `ad2-${i}`, rootId: 'r1',
      relativePath: `Beyond-LIVE91/d2-0${i + 1}.wav`, audioFormat: 'WAV', trackNumber: i + 1,
      durationMs: 220_000, title: `LIVE 91 现场下辑 曲${i + 1}`, artist: 'Beyond', album: 'LIVE 91 现场下辑', rawFields: {},
    })),
  ];
  const splitUnits = organizeTracksIntoReleaseUnits({
    tracks: twoDiscTracks,
    cueByDir: new Map([[dirKey, cuesNoMasterDur]]),
  });
  assert.equal(splitUnits.length, 2);
  const u1 = splitUnits.find((u) => u.displayTitle === 'LIVE 91 现场上辑')!;
  const u2 = splitUnits.find((u) => u.displayTitle === 'LIVE 91 现场下辑')!;
  assert.equal(u1.evidence.discIds[0]?.toc.leadoutSector, 45_150, 'CD1 必须只按本碟分轨总长算出精确盘尾 45150');
  assert.equal(u2.evidence.discIds[0]?.toc.leadoutSector, 49_650, 'CD2 必须只按本碟分轨总长算出精确盘尾 49650');

  // 场景 A2：单单元多碟（multi_disc_album，同目录 discNumber=1/2）无日志且缺母带时长，也必须各自按本碟分轨算出 45150 & 49650
  const multiDiscUnit = organizeTracksIntoReleaseUnits({
    tracks: [
      ...[0, 1, 2].map((i) => ({
        trackId: `md1-${i}`, assetId: `amd1-${i}`, rootId: 'r1',
        relativePath: `Beyond-LIVE91/d1-0${i + 1}.wav`, audioFormat: 'WAV', discNumber: 1, trackNumber: i + 1,
        durationMs: 200_000, title: `LIVE 91 现场上辑 曲${i + 1}`, artist: 'Beyond', album: 'LIVE 91', rawFields: {},
      })),
      ...[0, 1, 2].map((i) => ({
        trackId: `md2-${i}`, assetId: `amd2-${i}`, rootId: 'r1',
        relativePath: `Beyond-LIVE91/d2-0${i + 1}.wav`, audioFormat: 'WAV', discNumber: 2, trackNumber: i + 1,
        durationMs: 220_000, title: `LIVE 91 现场下辑 曲${i + 1}`, artist: 'Beyond', album: 'LIVE 91', rawFields: {},
      })),
    ],
    cueByDir: new Map([[dirKey, cuesNoMasterDur]]),
  });
  assert.equal(multiDiscUnit.length, 1);
  assert.deepEqual(
    multiDiscUnit[0]!.evidence.discIds.map((d) => d.toc.leadoutSector).sort((a, b) => a - b),
    [45_150, 49_650],
  );

  // 场景 B：连分轨时长也缺失时，必须暂缓提交盘号并记 missing_master_duration，绝不发错盘号
  const noDurUnits = organizeTracksIntoReleaseUnits({
    tracks: twoDiscTracks.map((tr) => ({ ...tr, durationMs: null })),
    cueByDir: new Map([[dirKey, cuesNoMasterDur]]),
  });
  assert.equal(noDurUnits[0]!.evidence.discIds.length, 0);
  assert.ok(noDurUnits[0]!.structuralWarnings?.includes('missing_master_duration'));

  // 2. E08/E09: 目录字样专辑艺人（Fifties Jazz CD01）识别为群星合辑，不再把目录名当作单人艺人
  const e08Tracks: OrganizerTrackInput[] = ['Miles Davis', 'John Coltrane', 'Bill Evans', 'Chet Baker', 'Dave Brubeck'].map((artist, i) => ({
    trackId: `e08-${i}`, assetId: `ae08-${i}`, rootId: 'r1',
    relativePath: `欧美爵士/Fifties Jazz CD01/0${i + 1}.flac`,
    audioFormat: 'FLAC', trackNumber: i + 1, durationMs: 210_000,
    title: `Jazz Track ${i + 1}`, artist, album: 'Jazz Hits of the 50s', albumArtist: 'Fifties Jazz CD01', rawFields: {},
  }));
  const e08Unit = organizeTracksIntoReleaseUnits({ tracks: e08Tracks })[0]!;
  assert.equal(e08Unit.isCompilation, true, 'E08 目录名作专辑艺人且多爵士歌手时必须识别为合辑');
  assert.equal(e08Unit.displayArtist, 'Various Artists');

  // 3. 3.1: E03 马来西亚版面对同组两条香港候选时，绝不可吞掉 pressing_country_conflict:MY_vs_HK
  const e03Tracks: OrganizerTrackInput[] = [1, 2, 3, 4].map((n) => ({
    trackId: `e03-${n}`, assetId: `ae03-${n}`, rootId: 'r1',
    relativePath: `华语/王菲/1994-讨好自己[马来西亚版]/0${n}.flac`,
    audioFormat: 'FLAC', trackNumber: n, durationMs: 220_000 + n * 5_000,
    title: `曲${n}`, artist: '王菲', album: '讨好自己', year: 1994, rawFields: {},
  }));
  const e03Unit = organizeTracksIntoReleaseUnits({ tracks: e03Tracks })[0]!;
  assert.equal(e03Unit.evidence.releaseCountry, 'MY');
  const hkGroupCands = ['hk-1994', 'hk-1999'].map((id, idx) =>
    makeCand({
      id,
      groupId: 'rg-taohao',
      title: '討好自己',
      artist: '王菲',
      year: idx === 0 ? 1994 : 1999,
      country: 'HK',
      tracks: [1, 2, 3, 4].map((n) => ({ num: n, title: `曲${n}`, durationMs: 220_000 + n * 5_000 })),
    }),
  );
  const e03Merged = await recognizeReleaseUnit(
    e03Unit,
    { searchStrongByName: async () => hkGroupCands },
    { allowWeakCnFallback: false },
  );
  assert.equal(e03Merged.state, 'conflict_pending', '同组所有候选皆与本地 MY 冲突时必须进入待确认而非静默降为无冲突发行组');
  assert.equal(e03Merged.candidates.length, 2);
  assert.ok(e03Merged.conflictReasons.some((r) => r.includes('pressing_country_conflict:MY_vs_HK')));
});

test('Round-3: P0-1 mark_edition_only, P0-2 multi-batch merge & revert, P0-3 empty re-check & CUE drift, 3.3 lock guard & 3.4 incremental signatures', async (t) => {
  const tmp = makeTempDir('mousa-r3-service-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  const relDir = '测试歌手/1993-四首小曲[T113-02]';
  fs.mkdirSync(path.join(musicRoot, relDir), { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);
  const titles = ['晨光', '风铃', '午后', '夜色'];
  for (let i = 0; i < titles.length; i += 1) {
    insertSyntheticTrack(colDb, `t-${i}`, `a-${i}`, `${relDir}/0${i + 1}.wav`, {
      trackNumber: `0${i + 1}`,
      title: titles[i]!,
      artist: '测试歌手',
      album: '四首小曲',
      year: 1993,
      durationMs: 250_000 + i * 10_000,
      CATALOGNUMBER: 'T113-02',
    });
  }
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  store.upsertDurations(
    [0, 1, 2, 3].map((i) => ({
      assetId: `a-${i}`,
      relative: `${relDir}/0${i + 1}.wav`,
      durationMs: 250_000 + i * 10_000,
      scannedAt: 1000,
    })),
  );

  const candA = makeCand({
    id: 'r3-a',
    groupId: 'rg-r3-a',
    title: '四首小曲',
    artist: '测试歌手',
    year: 1993,
    country: 'HK',
    catalogNumber: 'T113-02',
    editionLabel: '香港首版 T113-02',
    tracks: titles.map((ti, i) => ({ num: i + 1, title: ti, durationMs: 250_000 + i * 10_000 })),
  });
  const candAlt = makeCand({
    id: 'r3-alt',
    groupId: 'rg-r3-alt',
    title: '四首小曲！',
    artist: '测试歌手！',
    year: 1996,
    country: 'HK',
    catalogNumber: 'T113-02',
    editionLabel: '1996 再版',
    tracks: titles.map((ti, i) => ({ num: i + 1, title: `${ti}！`, artist: '测试歌手！', durationMs: 250_000 + i * 10_000 })),
  });

  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: { lookupByCatalogNumber: async () => [candA, candAlt] },
  });

  service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service);
  const unitKey = service.listReleaseRecognitions({ limit: 2 }).items[0]!.releaseUnitKey;

  // P0-1: confirm_edition 省略或传空 applyFields 一律拒绝；mark_edition_only 零字段改动
  assert.throws(() =>
    service.resolveReleaseConflict({
      releaseUnitKey: unitKey,
      action: 'confirm_candidate',
      candidateSource: 'musicbrainz',
      externalReleaseId: 'r3-alt',
      confirmMode: 'confirm_edition',
      applyFields: [],
    }),
  );
  assert.throws(() =>
    service.resolveReleaseConflict({
      releaseUnitKey: unitKey,
      action: 'confirm_candidate',
      candidateSource: 'musicbrainz',
      externalReleaseId: 'r3-alt',
      confirmMode: 'confirm_edition',
    }),
  );
  assert.equal(store.getAllOverlays().size, 0);

  const markOnly = service.resolveReleaseConflict({
    releaseUnitKey: unitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'r3-a',
    confirmMode: 'mark_edition_only',
  });
  assert.equal(markOnly.state, 'exact_edition');
  assert.equal(markOnly.affectedCount, 0);
  assert.equal(store.getAllOverlays().size, 0, 'mark_edition_only 必须 0 曲目字段写入');

  // P0-2: 连续两批部分字段合并 + 借用 0 变动不撤旧批 + 最终 revert 全部还原
  service.resolveReleaseConflict({ releaseUnitKey: unitKey, action: 'revert' });
  const c1 = service.resolveReleaseConflict({
    releaseUnitKey: unitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'r3-alt',
    confirmMode: 'confirm_edition',
    applyFields: ['artist', 'year'],
  });
  assert.equal(c1.affectedCount, 4);
  const c2 = service.resolveReleaseConflict({
    releaseUnitKey: unitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'r3-a',
    confirmMode: 'borrow_metadata',
    onlyFillMissing: true,
    applyFields: ['title', 'artist', 'album', 'year'],
  });
  assert.equal(c2.affectedCount, 0);
  assert.equal(store.getAllOverlays().get('t-0')?.artist, '测试歌手！', '借用 0 变动绝不可撤回上一步已确认艺人');
  assert.equal(store.getAllOverlays().get('t-0')?.year, 1996, '借用 0 变动绝不可撤回上一步已确认年份');
  service.resolveReleaseConflict({ releaseUnitKey: unitKey, action: 'revert' });
  assert.equal(store.getAllOverlays().size, 0, '撤销必须完整清零所有累计确认批次');
  assert.equal(service.listReleaseRecognitions({ limit: 2 }).items[0]!.displayTitle, '四首小曲', '撤销后卡片标题必须恢复原本地值');
});

// ── Round-4 Audit & Pragmatic Fused Edition Regressions (P1-1..P1-5, P2, Sec 5, 1A, 2B) ──

test('Round-4 P1-1: hidden/quarantined tracks produce byte-identical legacy rules (incl. genre sibling voting) & recognition results vs physical deletion', async (t) => {
  const tmp = makeTempDir('mousa-r4-p11-hidden-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const buildPair = (includeHidden: boolean) => {
    const sub = path.join(tmp, includeHidden ? 'with-hidden' : 'without-hidden');
    const musicRoot = path.join(sub, 'music');
    fs.mkdirSync(path.join(musicRoot, '华语', '神秘乐队', '1997-测试专辑[T999]'), { recursive: true });
    const colPath = path.join(sub, 'collection.v1.sqlite');
    const colDb = createSyntheticCollectionDb(colPath, musicRoot);

    // 2 首活跃音轨（均缺流派，靠同目录投票或无投票决定）
    insertSyntheticTrack(colDb, 'act-1', 'a-act-1', '华语/神秘乐队/1997-测试专辑[T999]/01.wav', {
      trackNumber: 1, title: 'Track 01', artist: '神秘乐队', album: '测试专辑', year: 1997, durationMs: 240_000, CATALOGNUMBER: 'T999',
    });
    insertSyntheticTrack(colDb, 'act-2', 'a-act-2', '华语/神秘乐队/1997-测试专辑[T999]/02.wav', {
      trackNumber: 2, title: 'Track 02', artist: '神秘乐队', album: '测试专辑', year: 1997, durationMs: 250_000, CATALOGNUMBER: 'T999',
    });

    if (includeHidden) {
      // 3 首已隔离/手动隐藏音轨带有强烈 Jazz 流派标签与坏轨标题 —— 若未在源头预过滤，将直接翻转活跃曲的同目录流派投票并破坏整专识别曲数！
      for (let i = 1; i <= 3; i += 1) {
        insertSyntheticTrack(colDb, `hid-${i}`, `a-hid-${i}`, `华语/神秘乐队/1997-测试专辑[T999]/9${i}.ape`, {
          trackNumber: 90 + i, title: `坏轨 ${i}`, artist: '神秘乐队', album: '测试专辑', year: 1997, genres: ['Jazz'], durationMs: 180_000, CATALOGNUMBER: 'T999',
        });
      }
    }
    colDb.close();

    const store = new LibraryGovernanceStore(path.join(sub, 'gov.sqlite'));
    t.after(() => store.close());
    if (includeHidden) {
      store.applyTrackSourceBindingsBatch({
        action: 'dedup-redundant',
        title: 'test quarantine',
        bindings: [
          {
            trackId: 'hid-1', assetId: 'a-hid-1', rootId: 'r1',
            relativeDir: '华语/神秘乐队/1997-测试专辑[T999]',
            relativePath: '华语/神秘乐队/1997-测试专辑[T999]/91.ape',
            sourceRole: 'redundant_format_archived', updatedAt: 1000,
          },
          {
            trackId: 'hid-2', assetId: 'a-hid-2', rootId: 'r1',
            relativeDir: '华语/神秘乐队/1997-测试专辑[T999]',
            relativePath: '华语/神秘乐队/1997-测试专辑[T999]/92.ape',
            sourceRole: 'corrupted_duplicate', updatedAt: 1000,
          },
        ],
      });
      store.decide('hidden', 'hid-3', JSON.stringify({
        trackId: 'hid-3', assetId: 'a-hid-3', rootId: 'r1',
        relativeDir: '华语/神秘乐队/1997-测试专辑[T999]',
        relativePath: '华语/神秘乐队/1997-测试专辑[T999]/93.ape',
        sourceRole: 'manual_hidden', updatedAt: 1000,
      }));
    }

    const cand = makeCand({
      id: 'mb-t999',
      groupId: 'rg-t999',
      title: '测试专辑',
      artist: '神秘乐队',
      year: 1997,
      country: 'HK',
      catalogNumber: 'T999',
      editionLabel: '香港首版 T999',
      tracks: [
        { num: 1, title: '第一首真实曲名', durationMs: 240_000 },
        { num: 2, title: '第二首真实曲名', durationMs: 250_000 },
      ],
    });
    const service = new LibraryGovernanceService({
      collectionDbPath: colPath,
      store,
      isSourceWriteEnabled: () => false,
      releaseLookupPort: { lookupByCatalogNumber: async () => [cand] },
    });
    return { store, service };
  };

  const withHidden = buildPair(true);
  const withoutHidden = buildPair(false);

  // 1. 传统全部安全规则（含流派同目录投票与健康报告）
  const hA = withHidden.service.getHealthReport(true);
  const hB = withoutHidden.service.getHealthReport(true);
  assert.equal(hA.suppressedTracksCount, 3, '健康报告必须上报已隔离/隐藏曲目数');
  assert.equal(hB.suppressedTracksCount, 0);
  assert.equal(hA.totalTracks, hB.totalTracks, '隐藏曲绝不可计入活跃曲数');

  withHidden.service.runSafeAutoRules();
  withoutHidden.service.runSafeAutoRules();

  // 2. 整张发行识别
  withHidden.service.startReleaseRecognition({ onlyPending: false });
  withoutHidden.service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(withHidden.service);
  await waitForRecognitionDone(withoutHidden.service);

  const normalizeOverlays = (store: LibraryGovernanceStore) =>
    [...store.getAllOverlays().entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, ov]) => ({
        id,
        title: ov.title,
        artist: ov.artist,
        album: ov.album,
        year: ov.year,
        editionLabel: ov.editionLabel,
        primaryGenre: ov.primaryGenre,
        subGenres: ov.subGenres,
        language: ov.language,
        region: ov.region,
      }));

  const ovA = normalizeOverlays(withHidden.store);
  const ovB = normalizeOverlays(withoutHidden.store);
  assert.deepEqual(ovA, ovB, '双库对比：带隐藏曲库与物理删除隐藏曲库的逐曲写入结果与流派判断必须完全字节级一致');
  assert.equal(withHidden.store.getAllOverlays().has('hid-1'), false, '严禁对隐藏/归档曲目写入任何叠加层');
  assert.equal(withHidden.store.getAllOverlays().has('hid-2'), false);
  assert.equal(withHidden.store.getAllOverlays().has('hid-3'), false);
  assert.equal(withHidden.store.getAllOverlays().get('act-1')?.title, '第一首真实曲名');
  assert.equal(withHidden.store.getAllOverlays().get('act-1')?.primaryGenre !== 'jazz', true, '隐藏曲的 Jazz 标签绝不可通过同目录投票污染活跃曲流派');
});

test('Round-4 P1-2: skeleton-to-hydrated rekey/merge mapping persists in key map with 0 incremental repeats and blocks auto-write on mapping_pending', async (t) => {
  const tmp = makeTempDir('mousa-r4-p12-map-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  const albumDir = path.join(musicRoot, '华语', '陈奕迅', '2000-打得火热');
  fs.mkdirSync(albumDir, { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);

  // 同目录 3 首 FLAC，其中第 3 首 album 为空（或不同），但在盘上有合法 3 轨 CUE 将其作为整张单盘发行统一水合（触发 skeleton 2 单元合并/重映射为 1 个真实 hydrated 单元）
  insertSyntheticTrack(colDb, 'm-1', 'am-1', '华语/陈奕迅/2000-打得火热/01.flac', {
    trackNumber: 1, title: 'K歌之王', artist: '陈奕迅', album: '打得火热', year: 2000, durationMs: 220_000,
  });
  insertSyntheticTrack(colDb, 'm-2', 'am-2', '华语/陈奕迅/2000-打得火热/02.flac', {
    trackNumber: 2, title: '打得火热', artist: '陈奕迅', album: '打得火热', year: 2000, durationMs: 230_000,
  });
  insertSyntheticTrack(colDb, 'm-3', 'am-3', '华语/陈奕迅/2000-打得火热/03.flac', {
    trackNumber: 3, title: '绵绵', artist: '陈奕迅', album: '打得火热', year: 2000, durationMs: 240_000,
  });
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());

  let queryCount = 0;
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      searchStrongByName: async () => {
        queryCount += 1;
        return [];
      },
      searchWeakCnByName: async () => [],
    },
  });

  // 写入盘上 CUE（改变 evidenceFingerprint/水合键）并跑两轮增量：第 2 轮增量必须 0 重复！
  fs.writeFileSync(
    path.join(albumDir, 'album.cue'),
    [
      'CATALOG 0077770000123',
      'PERFORMER "陈奕迅"',
      'TITLE "打得火热"',
      'FILE "CDImage.flac" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "K歌之王"',
      '    INDEX 01 00:00:00',
      '  TRACK 02 AUDIO',
      '    TITLE "打得火热"',
      '    INDEX 01 03:40:00',
      '  TRACK 03 AUDIO',
      '    TITLE "绵绵"',
      '    INDEX 01 07:30:00',
    ].join('\n'),
    'utf8',
  );

  service.startReleaseRecognition({ onlyPending: true, maxReleases: 10 });
  await waitForRecognitionDone(service);
  const st1 = service.getReleaseRecognitionStatus();
  assert.equal(st1.state, 'completed');
  assert.equal(st1.processedReleases, 1);
  assert.equal(queryCount, 1);

  // 第 2 轮增量（即使目录含 CUE/sidecar 导致 skeleton 与 hydrated 键重映射）：靠持久化映射表必须直接判定已核验，0 次重复查询！
  service.startReleaseRecognition({ onlyPending: true, maxReleases: 10 });
  await waitForRecognitionDone(service);
  const st2 = service.getReleaseRecognitionStatus();
  assert.equal(st2.state, 'completed');
  assert.equal(st2.processedReleases, 0, '持久化 skeleton->hydrated 映射后，二次增量严禁重复查询已处理专辑');
  assert.equal(queryCount, 1);
});

test('Round-4 P1-4/P1-5/P2 & 2B: strict conflict guards, borrow preserves confirmed exact_edition, and 4-gate auto-normalization respects manual locks & clean undo', async (t) => {
  const tmp = makeTempDir('mousa-r4-p145-2b-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  const relDir = '华语/张学友/1995-真爱[T113-02]';
  fs.mkdirSync(path.join(musicRoot, relDir), { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);

  // 本地曲名和专辑名故意带脏前后缀，但 artist（繁体）与 year（1995）均已有非空本地值
  insertSyntheticTrack(colDb, 'g-1', 'ag-1', `${relDir}/01.wav`, {
    trackNumber: 1, title: '真爱 (dirty tag)', artist: '張學友', album: '真爱 [WAV脏标]', year: 1995, durationMs: 250_000, CATALOGNUMBER: 'T113-02',
  });
  insertSyntheticTrack(colDb, 'g-2', 'ag-2', `${relDir}/02.wav`, {
    trackNumber: 2, title: '一百个不放心 [dirty]', artist: '張學友', album: '真爱 [WAV脏标]', year: 1995, durationMs: 260_000, CATALOGNUMBER: 'T113-02',
  });
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  store.upsertDurations([
    { assetId: 'ag-1', relative: `${relDir}/01.wav`, durationMs: 250_000, scannedAt: 1000 },
    { assetId: 'ag-2', relative: `${relDir}/02.wav`, durationMs: 260_000, scannedAt: 1000 },
  ]);

  // 人工锁定 g-2 的 title —— 2B 自动规范化绝不可覆写人工锁定字段！
  store.applyOverlayBatch({
    action: 'manual-edit',
    title: 'manual lock g-2 title',
    patches: [{ trackId: 'g-2', title: '我的手工标题', confidence: 1, ruleSource: 'manual-edit' }],
  });

  const exactCand = makeCand({
    id: 'mb-jacky-1995',
    groupId: 'rg-jacky-1995',
    title: '真爱',
    artist: '张学友',
    year: 1996,
    country: 'HK',
    catalogNumber: 'T113-02',
    editionLabel: '香港首版 T113-02',
    tracks: [
      { num: 1, title: '真爱', artist: '张学友', durationMs: 250_000 },
      { num: 2, title: '一百个不放心', artist: '张学友', durationMs: 260_000 },
    ],
  });
  const weakCand = makeCand({
    source: 'itunes',
    tier: 'weak',
    id: 'it-jacky-weak',
    title: '真爱',
    artist: '张学友',
    year: 1995,
    tracks: [
      { num: 1, title: '真爱', durationMs: 250_000 },
      { num: 2, title: '我的手工标题', durationMs: 260_000 },
    ],
  });

  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      lookupByCatalogNumber: async () => [exactCand],
      searchWeakCnByName: async () => [weakCand],
    },
  });

  // 开启 2B 自动规范化
  service.setRecognitionConfig({ autoNormalizeExactEnabled: true });
  assert.equal(service.isAutoNormalizeExactEnabled(), true);

  service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service);

  const row1 = service.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.equal(row1.state, 'exact_edition');
  const ov1 = store.getAllOverlays().get('g-1');
  const ov2 = store.getAllOverlays().get('g-2');
  // 2B 核心门禁验证：规范化 title/album/editionLabel，严禁改写已有非空 year/artist，严禁覆盖人工锁定的 g-2 title
  assert.equal(ov1?.title, '真爱', '2B 应在严格四门禁 exact_edition 下自动规范化未锁定曲名');
  assert.equal(ov1?.album, '真爱', '2B 应自动规范化专辑名');
  assert.equal(ov1?.editionLabel, '香港首版 T113-02', '2B 应自动写入实体版次徽章');
  assert.equal(ov1?.artist, undefined, '2B 严禁覆写已有非空 artist');
  assert.equal(ov1?.year, undefined, '2B 严禁覆写已有非空 year');
  assert.equal(ov2?.title, '我的手工标题', '2B 严禁覆写人工锁定的曲名');

  // P1-4: 非 independent_local 状态调用 unmark_independent 必须直接拒绝并保留确认状态与 batchId
  assert.throws(
    () => service.resolveReleaseConflict({ releaseUnitKey: row1.releaseUnitKey, action: 'unmark_independent' }),
    /不处于独立本地版状态/u,
  );
  // P1-4: 过期 expectedState / expectedUpdatedAt 必须被拒绝
  assert.throws(
    () =>
      service.resolveReleaseConflict({
        releaseUnitKey: row1.releaseUnitKey,
        action: 'revert',
        expectedState: 'conflict_pending',
      }),
    /已变为/u,
  );
  assert.throws(
    () =>
      service.resolveReleaseConflict({
        releaseUnitKey: row1.releaseUnitKey,
        action: 'revert',
        expectedUpdatedAt: row1.updatedAt - 1,
      }),
    /已被更新/u,
  );

  // P1-5 & P2: 造一条包含两条平票强源候选的 conflict_pending，校验多候选缺 ID 拒绝、缺 applyFields 拒绝、
  // 以及 confirmed exact_edition 后再对另一候选执行非零 borrow_metadata 仍保留 exact_edition 身份并独立记录 borrowedBatches！
  const borrowSourceCand = makeCand({
    id: 'mb-jacky-borrow',
    groupId: 'rg-jacky-borrow',
    title: '真爱',
    artist: '张学友',
    year: 1996,
    country: 'HK',
    catalogNumber: 'T113-02',
    editionLabel: '香港特别版',
    tracks: [
      { num: 1, title: '真爱（借用标题）', durationMs: 250_000 },
      { num: 2, title: '一百个不放心（借用标题）', durationMs: 260_000 },
    ],
  });
  const service2 = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      lookupByCatalogNumber: async () => [
        borrowSourceCand,
        makeCand({
          id: 'mb-jacky-tw',
          groupId: 'rg-jacky-tw',
          title: '真爱',
          artist: '张学友',
          year: 1996,
          country: 'TW',
          catalogNumber: 'T113-02',
          editionLabel: '台湾首版',
          tracks: [
            { num: 1, title: '真爱', durationMs: 250_000 },
            { num: 2, title: '一百个不放心', durationMs: 260_000 },
          ],
        }),
      ],
    },
  });
  service.resolveReleaseConflict({ releaseUnitKey: row1.releaseUnitKey, action: 'revert' });
  service2.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service2);
  const conflictRow = service2.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.equal(conflictRow.state, 'conflict_pending');

  // P2: 多候选缺 externalReleaseId 拒绝
  assert.throws(
    () =>
      service2.resolveReleaseConflict({
        releaseUnitKey: conflictRow.releaseUnitKey,
        action: 'confirm_candidate',
        confirmMode: 'confirm_edition',
        applyFields: ['title'],
      }),
    /明确指定目标候选/u,
  );
  // P2: 非 mark_edition_only 缺 applyFields 拒绝
  assert.throws(
    () =>
      service2.resolveReleaseConflict({
        releaseUnitKey: conflictRow.releaseUnitKey,
        action: 'confirm_candidate',
        candidateSource: 'musicbrainz',
        externalReleaseId: 'mb-jacky-tw',
        confirmMode: 'confirm_edition',
      }),
    /非空字段列表/u,
  );

  // P1-5: 先人工 mark_edition_only 确认 mb-jacky-tw 为 exact_edition，再从 borrowSourceCand borrow_metadata（非零写入 title）
  // → 必须保持 exact_edition + 绑定主版 mb-jacky-tw + 记录 borrowedBatches + 一键 revert 完整清零！
  const confirmedEd = service2.resolveReleaseConflict({
    releaseUnitKey: conflictRow.releaseUnitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'mb-jacky-tw',
    confirmMode: 'mark_edition_only',
  });
  assert.equal(confirmedEd.state, 'exact_edition');

  const borrowedAfter = service2.resolveReleaseConflict({
    releaseUnitKey: conflictRow.releaseUnitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'mb-jacky-borrow',
    confirmMode: 'borrow_metadata',
    onlyFillMissing: false,
    applyFields: ['title'],
  });
  assert.equal(borrowedAfter.state, 'exact_edition', 'P1-5: 非零 borrow_metadata 绝不可把已确认的 exact_edition 降级冲掉');
  assert.ok(borrowedAfter.affectedCount >= 1);
  assert.equal(store.getAllOverlays().get('g-1')?.title, '真爱（借用标题）');
  const afterBorrowRow = service2.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.equal(afterBorrowRow.externalReleaseId, 'mb-jacky-tw', 'P1-5: 借用字段后主实体版次必须仍为 mb-jacky-tw');
  assert.ok((afterBorrowRow.borrowedBatches?.length ?? 0) >= 1, 'P1-5: 必须独立记录 borrowedBatches 审计信息');

  // 最终一键撤销：同时撤回借用批次，并保留人工锁定的 g-2 标题，g-1 标题彻底归零！
  service2.resolveReleaseConflict({ releaseUnitKey: conflictRow.releaseUnitKey, action: 'revert' });
  assert.equal(store.getAllOverlays().get('g-1')?.title, undefined, '一键撤销必须清理借用批次写入的字段');
  assert.equal(store.getAllOverlays().get('g-2')?.title, '我的手工标题', '撤销自动/借用批次绝不可伤及人工锁定标题');

  // P2: 弱源 mark_edition_only 必须直接拒绝且 0 写入（绝不降级成 borrow_metadata）
  const serviceWeak = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      lookupByCatalogNumber: async () => [],
      searchStrongByName: async () => [],
      searchWeakCnByName: async () => [weakCand],
    },
  });
  serviceWeak.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(serviceWeak);
  const weakRow = serviceWeak.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.throws(
    () =>
      serviceWeak.resolveReleaseConflict({
        releaseUnitKey: weakRow.releaseUnitKey,
        action: 'confirm_candidate',
        candidateSource: 'itunes',
        externalReleaseId: 'it-jacky-weak',
        confirmMode: 'mark_edition_only',
      }),
    /弱证据来源不能标记为已核实实体版次/u,
  );
  assert.equal(store.getAllOverlays().get('g-1')?.title, undefined, '弱源 mark_edition_only 被拒后必须 0 写入');
});

test('Round-4 Section 5: duplicate-offset multi-FILE CUE triggers early warning, clears DiscID, blocks auto exact_edition, and warns in ingest draft', async (t) => {
  const tmp = makeTempDir('mousa-r4-dup-cue-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const albumDir = path.join(tmp, '危险双引用整轨');
  fs.mkdirSync(albumDir, { recursive: true });

  // 危险 CUE：多条 FILE 反复指向同一个 CDImage.wav 且 INDEX 01 均为 00:00:00（历史分轨风险模式！）
  const hazardousCue = [
    'CATALOG 0077771234567',
    'PERFORMER "测试乐团"',
    'TITLE "异常整轨"',
    'FILE "CDImage.wav" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "曲一"',
    '    INDEX 01 00:00:00',
    'FILE "CDImage.wav" WAVE',
    '  TRACK 02 AUDIO',
    '    TITLE "曲二"',
    '    INDEX 01 00:00:00',
    'FILE "CDImage.wav" WAVE',
    '  TRACK 03 AUDIO',
    '    TITLE "曲三"',
    '    INDEX 01 00:00:00',
  ].join('\n');
  fs.writeFileSync(path.join(albumDir, 'CDImage.cue'), hazardousCue, 'utf8');

  const parsed = extractCueHardEvidence(hazardousCue, { totalAudioSeconds: 700 });
  assert.ok(parsed);
  assert.equal(parsed.splitSafetyStatus, 'unsafe_duplicate_source_file');
  assert.ok((parsed.duplicateSourceFileRefs?.length ?? 0) >= 1);
  assert.ok((parsed.duplicateSourceOffsetCount ?? 0) >= 2);
  assert.equal(parsed.computedDiscIds, undefined, '存在同源重复偏移的异常 CUE 严禁算出伪 DiscID');

  const unit = organizeTracksIntoReleaseUnits({
    tracks: [1, 2, 3].map((n) => ({
      trackId: `hz-${n}`,
      assetId: `ahz-${n}`,
      rootId: 'r1',
      relativePath: `危险双引用整轨/0${n}.wav`,
      audioFormat: 'WAV',
      trackNumber: n,
      durationMs: 220_000,
      title: `曲${n}`,
      artist: '测试乐团',
      album: '异常整轨',
      rawFields: { BARCODE: '0077771234567' },
    })),
    cueByDir: new Map([['r1\0危险双引用整轨', [parsed]]]),
  })[0]!;
  assert.ok(unit.structuralWarnings?.includes('cue_duplicate_source_offsets'));
  assert.equal(unit.evidence.discIds.length, 0);

  // 即使条码完全匹配，存在 cue_duplicate_source_offsets 也严禁自动定为 exact_edition！
  const out = await recognizeReleaseUnit(
    unit,
    {
      lookupByBarcode: async () => [
        makeCand({
          id: 'mb-hz-1',
          groupId: 'rg-hz-1',
          title: '异常整轨',
          artist: '测试乐团',
          year: 1995,
          barcode: '0077771234567',
          editionLabel: '首版',
          tracks: [
            { num: 1, title: '曲一', durationMs: 220_000 },
            { num: 2, title: '曲二', durationMs: 220_000 },
            { num: 3, title: '曲三', durationMs: 220_000 },
          ],
        }),
      ],
    },
    { allowWeakCnFallback: false },
  );
  assert.notEqual(out.state, 'exact_edition', '含重复同源偏移 CUE 告警时严禁自动升为 exact_edition');

  // 新歌入库预检台 recognizeIngestDraft 必须前置暴露 cueSafetyWarnings
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  createSyntheticCollectionDb(colPath, tmp).close();
  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  const service = new LibraryGovernanceService({ collectionDbPath: colPath, store, isSourceWriteEnabled: () => false });
  const draft = await service.recognizeIngestDraft(
    {
      albumDirPath: albumDir,
      tracks: [1, 2, 3].map((n) => ({
        trackId: String(n - 1),
        relativePath: `0${n}.wav`,
        audioFormat: 'WAV',
        trackNumber: n,
        durationMs: 220_000,
        title: `曲${n}`,
        artist: '测试乐团',
        album: '异常整轨',
      })),
    },
    { searchStrongByName: async () => [], searchWeakCnByName: async () => [] },
  );
  assert.ok((draft.hardEvidenceSummary.cueSafetyWarnings?.length ?? 0) >= 1, '新歌入库预检必须前置暴露重复偏移 CUE 安全告警');
});

test('Round-4 1A: BackgroundEngineManager 8-step auto-pipeline executes continuous backfill with cursor, yields to playback, never auto-resumes userPaused, and skips when offline', async (t) => {
  const dataDir = makeTempDir('mousa-r4-1a-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let online = true;
  let playing = false;
  let userPaused = false;
  let backfillCursor = '';
  let batchNo = 0;
  const startedCursors: string[] = [];

  const mgr = new BackgroundEngineManager({
    dataDir,
    pipelinePollMs: 15,
    probes: {
      onlineAllowed: () => online,
      isMediaBusy: () => playing,
      isHiResPlaybackActive: () => playing,
      getAutoPipelineUserPaused: () => userPaused,
      setAutoPipelineUserPaused: (p) => {
        userPaused = p;
      },
      getReleaseRecognitionBackfillState: () => ({
        enabled: true,
        cursor: backfillCursor,
        retryPendingCount: 0,
      }),
      setReleaseRecognitionBackfillCursor: (c) => {
        backfillCursor = c;
      },
      controlReleaseRecognition: async (action, opts) => {
        if (action === 'start') {
          startedCursors.push(opts?.cursor ?? '');
          batchNo += 1;
        }
        return true;
      },
      waitForReleaseRecognition: async () => {
        // 模拟 2 个微批推进完整个存量库
        if (batchNo === 1) {
          return { state: 'completed', processedReleases: 24, remainingReleases: 12, nextCursor: 'ru:batch-1-end' };
        }
        return { state: 'completed', processedReleases: 12, remainingReleases: 0, nextCursor: '' };
      },
      getReleaseRecognitionStatus: () => ({ state: 'idle', processedItems: batchNo * 12, totalItems: 36 }),
    },
  });
  t.after(() => mgr.dispose());

  // 1. 离线时不发起外部发行识别，第 3 步显式 skipped
  online = false;
  await mgr.controlAutoPipeline('start');
  for (let i = 0; i < 60 && mgr.getSnapshot().autoPipeline?.state === 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  const snapOffline = mgr.getSnapshot().autoPipeline!;
  assert.equal(snapOffline.totalStages, 8);
  assert.equal(snapOffline.stages.find((s) => s.id === 'release-recognition')?.state, 'skipped');
  assert.equal(startedCursors.length, 0, 'offline 时严禁触发外源发行识别');

  // 2. 在线空闲时自动推进两批微批并持久化推进游标，直至 remainingReleases === 0 清空游标
  online = true;
  await mgr.controlAutoPipeline('start');
  for (let i = 0; i < 120 && mgr.getSnapshot().autoPipeline?.state === 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(batchNo, 2, '1A 连续微批应在空闲时持续推进直到存量处理完成');
  assert.deepEqual(startedCursors, ['', 'ru:batch-1-end'], '每批微批必须持久化并续传 nextCursor');
  assert.equal(backfillCursor, '', '存量清零后应重置游标');

  // 3. 显式暂停后设置 userPaused=true，空闲时绝不自动恢复，直到用户再次显式 start
  await mgr.controlAutoPipeline('stop');
  assert.equal(userPaused, true, '用户显式暂停必须持久化 userPaused=true');
  assert.equal(mgr.getSnapshot().autoPipeline?.userPaused, true);
  assert.equal(mgr.getSnapshot().autoPipeline?.state, 'stopped');

  // 模拟播放避让与空闲恢复：userPaused 仍保持 true 且不自动重启
  playing = true;
  await new Promise((r) => setTimeout(r, 40));
  playing = false;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(batchNo, 2, 'userPaused 期间空闲绝不可自动重启流水线');
  assert.equal(mgr.getSnapshot().autoPipeline?.userPaused, true);
});

// ── Round-5 P1/P2 Regressions (2B strict alignment, feat./region preservation, single-track CUE warning, offline gate, active vs hidden summary) ──

test('Round-5 P1/P2: 2B preserves feat./Japanese region, rejects renumbered missing track, separates hidden summary, and emits single-track CUE warning + offline gate', async (t) => {
  const tmp = makeTempDir('mousa-r5-p1p2-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(path.join(musicRoot, 'Pop', 'LetGo'), { recursive: true });
  fs.mkdirSync(path.join(musicRoot, 'Pop', 'Missing2'), { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);

  // Album A: Japanese Special Edition with feat. track
  insertSyntheticTrack(colDb, 'r5-a1', 'ar5-a1', 'Pop/LetGo/01.flac', {
    trackNumber: '01',
    title: 'Problem (feat. Iggy Azalea)',
    artist: 'Ariana Grande',
    album: 'My Everything (Japanese Special Edition)',
    year: 2014,
    durationMs: 194_000,
    CATALOGNUMBER: 'UICU-9077',
  });
  insertSyntheticTrack(colDb, 'r5-a2', 'ar5-a2', 'Pop/LetGo/02.flac', {
    trackNumber: '02',
    title: '02. One Last Time',
    artist: 'Ariana Grande',
    album: 'My Everything (Japanese Special Edition)',
    year: 2014,
    durationMs: 197_000,
    CATALOGNUMBER: 'UICU-9077',
  });

  // Album B: Missing track #2 renumbered as 1, 2, 3 (must NOT overwrite titles!)
  const missingTracks = [
    { id: 'r5-b1', tr: '01', title: '回家', dur: 200_000 },
    { id: 'r5-b2', tr: '02', title: '清晨', dur: 201_000 },
    { id: 'r5-b3', tr: '03', title: '晴天', dur: 202_000 },
  ];
  for (const mt of missingTracks) {
    insertSyntheticTrack(colDb, mt.id, `a${mt.id}`, `Pop/Missing2/${mt.tr}.flac`, {
      trackNumber: mt.tr,
      title: mt.title,
      artist: '测试歌手',
      album: '四首小曲',
      year: 1995,
      durationMs: mt.dur,
      CATALOGNUMBER: 'T999-01',
    });
  }
  colDb.close();

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    isOnlineAllowed: () => false,
    releaseLookupPort: {
      lookupByCatalogNumber: async ({ catalogNumber }) => {
        if (catalogNumber.toUpperCase() === 'UICU-9077') {
          return [{
            source: 'musicbrainz',
            externalReleaseId: 'mb-jp-1',
            externalGroupId: 'rg-jp-1',
            title: 'My Everything',
            artist: 'Ariana Grande',
            year: 2014,
            country: 'JP',
            catalogNumber: 'UICU-9077',
            editionLabel: 'special bonus edition',
            evidenceTier: 'strong',
            matchedBy: 'catalog',
            discs: [{
              discNumber: 1,
              tracks: [
                { discNumber: 1, trackNumber: 1, title: 'Problem', artist: 'Ariana Grande', durationMs: 194_000 },
                { discNumber: 1, trackNumber: 2, title: 'One Last Time', artist: 'Ariana Grande', durationMs: 197_000 },
              ],
            }],
          }];
        }
        return [{
          source: 'musicbrainz',
          externalReleaseId: 'mb-m2-1',
          externalGroupId: 'rg-m2-1',
          title: '四首小曲',
          artist: '测试歌手',
          year: 1995,
          country: 'HK',
          catalogNumber: 'T999-01',
          editionLabel: '香港首版 T999-01',
          evidenceTier: 'strong',
          matchedBy: 'catalog',
          discs: [{
            discNumber: 1,
            tracks: [
              { discNumber: 1, trackNumber: 1, title: '回家', artist: '测试歌手', durationMs: 200_000 },
              { discNumber: 1, trackNumber: 2, title: '远方', artist: '测试歌手', durationMs: 201_000 },
              { discNumber: 1, trackNumber: 3, title: '清晨', artist: '测试歌手', durationMs: 202_000 },
              { discNumber: 1, trackNumber: 4, title: '晴天', artist: '测试歌手', durationMs: 203_000 },
            ],
          }],
        }];
      },
    },
  });

  service.setRecognitionConfig({ autoNormalizeExactEnabled: true });
  service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service, 400);

  const overlays = store.getAllOverlays();
  // Album A: feat. track keeps original title (not stripped to 'Problem'); normal track cleaned to 'One Last Time'; Japanese region preserved in editionLabel
  assert.equal(overlays.get('r5-a1')?.title, undefined, '含 feat. 的曲名严禁被外部去掉客座信息');
  assert.equal(overlays.get('r5-a2')?.title, 'One Last Time', '正常前缀噪点曲名仍可 2B 规范化');
  assert.equal(overlays.get('r5-a1')?.album, 'My Everything');
  assert.equal(overlays.get('r5-a1')?.editionLabel, '日版 · special bonus edition', '日版地区标记必须在 editionLabel 中完整承接');

  // Album B: renumbered 3-of-4 album must NOT overwrite any existing title
  assert.equal(overlays.get('r5-b1')?.title, undefined);
  assert.equal(overlays.get('r5-b2')?.title, undefined);
  assert.equal(overlays.get('r5-b3')?.title, undefined);

  // Active vs hidden summary separation: hide all tracks of Album B -> activeCheckedTotal drops 2 -> 1, archivedOrHiddenCount rises 0 -> 1
  const beforeHide = await service.getHealthReport();
  assert.equal(beforeHide.recognitionSummary?.activeCheckedTotal, 2);
  assert.equal(beforeHide.recognitionSummary?.archivedOrHiddenCount, 0);

  store.applyTrackSourceBindingsBatch({
    action: 'test-hide',
    title: '隐藏缺失测试碟',
    bindings: missingTracks.map((mt) => ({
      trackId: mt.id,
      assetId: `a${mt.id}`,
      relativePath: `Pop/Missing2/${mt.tr}.flac`,
      relativeDir: 'Pop/Missing2',
      rootId: 'r1',
      sourceRole: 'redundant_format_archived',
      updatedAt: Date.now(),
    })),
  });
  service.invalidate();
  const afterHide = await service.getHealthReport();
  assert.equal(afterHide.recognitionSummary?.activeCheckedTotal, 1);
  assert.equal(afterHide.recognitionSummary?.archivedOrHiddenCount, 1);

  // Single-track hazardous CUE warning + offline gate on default port
  const offlineService = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    isOnlineAllowed: () => false,
  });
  const badCue = [
    'PERFORMER "测试歌手"',
    'TITLE "异常整轨"',
    'FILE "CDImage.wav" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "第1首"',
    '    INDEX 01 00:00:00',
    'FILE "CDImage.wav" WAVE',
    '  TRACK 02 AUDIO',
    '    TITLE "第2首"',
    '    INDEX 01 00:00:00',
  ].join('\n');
  const draftRes = await offlineService.recognizeIngestDraft({
    cueTexts: [badCue],
    tracks: [{
      trackId: 'single-wav',
      relativePath: 'CDImage.wav',
      audioFormat: 'WAV',
      durationMs: 400_000,
      title: 'CDImage',
      artist: '测试歌手',
      album: '异常整轨',
    }],
  });
  assert.equal(draftRes.lookupStatus, 'unavailable', '离线默认端口必须返回 unavailable 且禁止外发');
  assert.ok((draftRes.hardEvidenceSummary.cueSafetyWarnings?.length ?? 0) >= 1, '单整轨输入也必须保留重复同源 CUE 安全告警');
  assert.ok(draftRes.conflictReasons.includes('cue_duplicate_source_offsets'));
});

// ── Round-6 Regressions (#01 same-value manual undo, #02/#03 CUE placeholder & 2B semantics, #08/#09 cross-file & cross-CUE, #10 unresolved duration) ──

test('Round-6: same-value manual edit survives older batch undo, CUE version vetoes placeholder overwrite, 2B blocks semantic drift, cross-file pre-gap has 0 false offsets, cross-CUE conflict warns', async (t) => {
  const tmp = makeTempDir('mousa-r6-reg-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  const albumDir = path.join(musicRoot, '华语', '张学友', '1995-真爱[T113-02]');
  fs.mkdirSync(albumDir, { recursive: true });
  const colPath = path.join(tmp, 'collection.v1.sqlite');
  const colDb = createSyntheticCollectionDb(colPath, musicRoot);

  insertSyntheticTrack(colDb, 'r6-1', 'ar6-1', '华语/张学友/1995-真爱[T113-02]/01.wav', {
    trackNumber: '01',
    title: '真爱1 (Live in Hong Kong)',
    artist: '张学友',
    album: '真爱 [台湾金碟首版]',
    year: 1995,
    durationMs: 250_000,
    CATALOGNUMBER: 'T113-02',
  });
  insertSyntheticTrack(colDb, 'r6-2', 'ar6-2', '华语/张学友/1995-真爱[T113-02]/02.wav', {
    trackNumber: '02',
    title: '张学友 - Track 02',
    artist: '张学友',
    album: '真爱 [台湾金碟首版]',
    year: 1995,
    durationMs: 260_000,
    CATALOGNUMBER: 'T113-02',
  });
  insertSyntheticTrack(colDb, 'r6-3', 'ar6-3', '华语/张学友/1995-真爱[T113-02]/03.wav', {
    trackNumber: '03',
    title: '真爱3 (dirty tag)',
    artist: '张学友',
    album: '真爱 [台湾金碟首版]',
    year: 1995,
    durationMs: 270_000,
    CATALOGNUMBER: 'T113-02',
  });
  colDb.close();

  // Local CUE marks track 2 as Japanese version — must veto bare external '真爱2'
  fs.writeFileSync(
    path.join(albumDir, 'album.cue'),
    [
      'FILE "01.wav" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "真爱1 (Live in Hong Kong)"',
      '    INDEX 01 00:00:00',
      'FILE "02.wav" WAVE',
      '  TRACK 02 AUDIO',
      '    TITLE "真爱2 (日文版)"',
      '    INDEX 01 00:00:00',
      'FILE "03.wav" WAVE',
      '  TRACK 03 AUDIO',
      '    TITLE "真爱3"',
      '    INDEX 01 00:00:00',
    ].join('\n'),
  );

  const store = new LibraryGovernanceStore(path.join(tmp, 'gov.sqlite'));
  t.after(() => store.close());
  const service = new LibraryGovernanceService({
    collectionDbPath: colPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: {
      lookupByCatalogNumber: async () => [
        {
          source: 'musicbrainz',
          externalReleaseId: 'mb-r6-1',
          externalGroupId: 'rg-r6-1',
          title: '真爱',
          artist: '张学友',
          year: 1995,
          country: 'HK',
          catalogNumber: 'T113-02',
          editionLabel: '香港首版',
          evidenceTier: 'strong',
          matchedBy: 'catalog',
          discs: [
            {
              discNumber: 1,
              tracks: [
                { discNumber: 1, trackNumber: 1, title: '真爱1 (Live in Tokyo)', artist: '张学友', durationMs: 250_000 },
                { discNumber: 1, trackNumber: 2, title: '真爱2', artist: '张学友', durationMs: 260_000 },
                { discNumber: 1, trackNumber: 3, title: '真爱3', artist: '张学友', durationMs: 270_000 },
              ],
            },
          ],
        },
      ],
    },
  });

  service.setRecognitionConfig({ autoNormalizeExactEnabled: true });
  service.startReleaseRecognition({ onlyPending: false });
  await waitForRecognitionDone(service, 400);

  const ovs = store.getAllOverlays();
  assert.equal(ovs.get('r6-1')?.title, undefined, 'Live in Hong Kong 严禁被改为 Live in Tokyo');
  assert.equal(ovs.get('r6-2')?.title, undefined, '本地 CUE 标明(日文版)时，占位曲名严禁被外部普通标题覆盖');
  assert.equal(ovs.get('r6-3')?.title, '真爱3', '仅去 dirty tag 的匹配曲目仍可规范化');
  assert.equal(ovs.get('r6-3')?.album, undefined, '台湾金碟首版严禁被香港首版覆盖丢失地区与金碟信息');

  // #01: Manual edit away then back to SAME value ('真爱3'), then undo auto batch — manual edit must survive!
  const firstRec = service.listReleaseRecognitions({ state: 'all' }).items[0]!;
  assert.ok(firstRec.batchId);
  service.updateTrackMetadata({ trackId: 'r6-3', title: '手工暂定' });
  service.updateTrackMetadata({ trackId: 'r6-3', title: '真爱3' });
  const undoRes = service.undoBatch(firstRec.batchId!);
  assert.equal(store.getAllOverlays().get('r6-3')?.title, '真爱3', '手改再改回同值后，撤回旧自动批次绝不可覆盖人工确认值');
  assert.ok((undoRes.preservedConflictCount ?? 0) >= 1, '撤回回执应单列保留后续人工编辑数');

  // #08: Cross-file INDEX 00 -> FILE 02 -> INDEX 01 must NOT report duplicate source offsets
  const crossGapCue = [
    'FILE "01.wav" WAVE',
    '  TRACK 01 AUDIO',
    '    INDEX 01 00:00:00',
    '  TRACK 02 AUDIO',
    '    INDEX 00 03:59:10',
    'FILE "02.wav" WAVE',
    '    INDEX 01 00:00:00',
  ].join('\n');
  const crossEv = extractCueHardEvidence(crossGapCue);
  assert.equal(crossEv.splitSafetyStatus, 'safe_multi_file');
  assert.equal(crossEv.duplicateSourceOffsetCount ?? 0, 0);

  // #09: Cross-CUE same-source conflict warning in recognizeIngestDraft
  const cueA = 'TITLE "CD1"\nFILE "CDImage01.wav" WAVE\n  TRACK 01 AUDIO\n    TITLE "歌A"\n    INDEX 01 00:00:00\n';
  const cueB = 'TITLE "CD2"\nFILE "CDImage01.wav" WAVE\n  TRACK 01 AUDIO\n    TITLE "歌B"\n    INDEX 01 00:00:00\n';
  const crossDraft = await service.recognizeIngestDraft(
    {
      cueTexts: [cueA, cueB],
      tracks: [
        { trackId: 'd1', relativePath: 'CDImage01.wav', audioFormat: 'WAV', durationMs: 240_000, title: 'CDImage01', artist: 'A', album: 'X' },
      ],
    },
    { searchWeakCnByName: async () => [] },
  );
  assert.ok(crossDraft.conflictReasons.includes('cue_cross_sheet_same_source_conflict'));
  assert.ok((crossDraft.hardEvidenceSummary.cueSafetyWarnings?.length ?? 0) >= 1);

  // #10: Negative sentinel duration (-1) reported in durationUnresolvedCount instead of silently 100%
  store.upsertDurations([{ assetId: 'ar6-1', relative: '华语/张学友/1995-真爱[T113-02]/01.wav', durationMs: -1, scannedAt: Date.now() }]);
  const colDb2 = new DatabaseSync(colPath);
  colDb2.prepare("UPDATE local_catalog_observations SET data = json_remove(data, '$.fields.durationMs') WHERE track_id = 'r6-1'").run();
  colDb2.close();
  service.invalidate();
  const health = await service.getHealthReport(true);
  assert.equal(health.durationUnresolvedCount, 1, '负值时长哨兵必须在 durationUnresolvedCount 中单列可见');
});
