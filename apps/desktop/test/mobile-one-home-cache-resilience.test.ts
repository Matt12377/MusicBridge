import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { LibraryGovernanceStore } from '../../../packages/bridge-core/src/governance/store.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';
import { dispatchC19MobileOneRoute, HOME_PATH } from '../src/main/mobile-one-catalog-home.js';
import { IngestService, type IngestPorts } from '../src/main/ingest/service.js';
import { closeRustMediaWorkerPool } from '../../../packages/bridge-core/src/library/rust-media-worker.js';
import type { LibraryGovernanceIngestRecognitionResult } from '@music-bridge/contracts';

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? process.env.TMPDIR : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function makeMinimalWav(durationSec = 1): Buffer {
  const dataSize = 8000 * durationSec;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataSize, 40);
  return wav;
}

test('Phase 1: mobile-one-port CompactCatalogIndex ignores non-visibility governance WAL writes and invalidates on overlay edits', async (t) => {
  const tmp = makeTempDir('mousa-p1-cache-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, 'music');
  fs.mkdirSync(path.join(musicRoot, '王菲', '天空'), { recursive: true });
  const wavPath = path.join(musicRoot, '王菲', '天空', '01 天空.wav');
  fs.writeFileSync(wavPath, makeMinimalWav(2));

  const collectionDbPath = path.join(tmp, 'collection.v1.sqlite');
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');

  const colDb = new DatabaseSync(collectionDbPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots(id TEXT PRIMARY KEY,source_root_id TEXT NOT NULL REFERENCES source_roots(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY,root_id TEXT NOT NULL REFERENCES local_catalog_roots(id),source_root_id TEXT NOT NULL REFERENCES source_roots(id),relative TEXT NOT NULL,sha256 TEXT,data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY,asset_id TEXT NOT NULL REFERENCES local_catalog_assets(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_editions(id TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_edition_tracks(id TEXT PRIMARY KEY,edition_id TEXT NOT NULL REFERENCES local_catalog_editions(id),track_id TEXT NOT NULL REFERENCES local_catalog_tracks(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_observations(id TEXT PRIMARY KEY,track_id TEXT NOT NULL REFERENCES local_catalog_tracks(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY REFERENCES local_catalog_tracks(id),data TEXT NOT NULL) STRICT;
    CREATE TABLE local_catalog_ledger(command_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,operation TEXT NOT NULL,request TEXT NOT NULL,result TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;
    CREATE TABLE local_artwork_selections(edition_id TEXT PRIMARY KEY REFERENCES local_catalog_editions(id),candidate_id TEXT,data TEXT NOT NULL) STRICT;
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run(
    'sr1',
    JSON.stringify({ id: 'sr1', path: musicRoot, label: '华语', authorized: true }),
  );
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(
    'r1',
    'sr1',
    JSON.stringify({ id: 'r1', sourceRootId: 'sr1', label: '华语', role: 'library', revision: '1' }),
  );
  colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(
    'a1',
    'r1',
    'sr1',
    '王菲/天空/01 天空.wav',
    null,
    JSON.stringify({
      id: 'a1',
      rootId: 'r1',
      sourceRootId: 'sr1',
      relative: '王菲/天空/01 天空.wav',
      fileRevision: 1,
      audioFormat: 'WAV',
      durationMs: 262000,
    }),
  );
  colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(
    't1',
    'a1',
    JSON.stringify({ id: 't1', assetId: 'a1', status: 'available' }),
  );
  colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(
    'o1',
    't1',
    JSON.stringify({
      fields: {
        title: '天空',
        artists: ['王菲'],
        album: '天空',
        albumArtists: ['王菲'],
        durationMs: 262000,
        trackNumber: 1,
      },
    }),
  );
  colDb.close();

  const govStore = new LibraryGovernanceStore(govDbPath);
  t.after(() => govStore.close());

  let compactIndexRebuildCount = 0;
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string) {
    if (sql.includes('ORDER BY t.rowid ASC')) {
      compactIndexRebuildCount += 1;
    }
    return origPrepare.call(this, sql);
  };
  t.after(() => {
    DatabaseSync.prototype.prepare = origPrepare;
  });

  const port = createDesktopMobileOnePort({
    getDataDirectory: () => tmp,
    listHearts: async () => ({
      items: [],
      total: 0,
      offset: 0,
      limit: 100,
      hasMore: false,
      counts: { all: 0, local: 0, netease: 0, mobile: 0 },
    } as any),
    toggleHeart: async () => ({
      recordingId: 'rec-none',
      aggregatedLiked: false,
      activeSources: [],
    }),
    getTrackLoudness: async () => ({ status: 'missing' } as any),
  });
  const ac = new AbortController();

  // 1. 首次查询建立 CompactCatalogIndex 缓存
  const hits1 = await port.findTracksByTitle('ds-test', '天空', true, ac.signal);
  assert.equal(hits1.length, 1);
  assert.equal(compactIndexRebuildCount, 1, '首次查询应构建 1 次 CompactCatalogIndex');

  // 2. 向非可见性治理表（recognition / evidence / suppressions）写入（修改 WAL statKey！）
  govStore.upsertReleaseRecognition({
    releaseUnitKey: 'ru:test1',
    rootId: 'r1',
    relativeDir: '王菲/天空',
    displayTitle: '天空',
    displayArtist: '王菲',
    state: 'exact_edition',
    evidenceFingerprint: 'ev1:0123456789abcdef',
    confidence: 0.99,
    confirmedByUser: false,
    updatedAt: Date.now(),
  });
  govStore.upsertReleaseEvidence({
    releaseUnitKey: 'ru:test1',
    rootId: 'r1',
    relativeDir: '王菲/天空',
    evidenceFingerprint: 'ev1:0123456789abcdef',
    payloadJson: '{}',
    updatedAt: Date.now(),
  });
  govStore.addSuppression({
    suppressionKey: 'release:ru:test1:recognition:mb:old',
    scope: 'release',
    targetId: 'ru:test1',
    kind: 'recognition',
    valueKey: 'mb:old',
    reason: 'test',
    createdAt: Date.now(),
  });

  // 再次查询：CompactCatalogIndex 必须保持热命中，绝不重建！
  const hits2 = await port.findTracksByTitle('ds-test', '天空', true, ac.signal);
  assert.equal(hits2.length, 1);
  assert.equal(
    compactIndexRebuildCount,
    1,
    '后台写入 recognition/evidence/suppression 等非可见性治理表时，绝不能击穿 CompactCatalogIndex 缓存',
  );

  // 3. 写入真实影响可见性的 track_overlays（如隐藏母盘角色）时，gov.fingerprint 变化 → 必须触发重建并立即隐藏
  govStore.applyOverlayBatch({
    action: 'set-track-role',
    title: '标记为母盘隐藏',
    patches: [
      {
        trackId: 't1',
        role: 'sacd_iso_master',
        confidence: 1.0,
        ruleSource: 'manual-role',
      },
    ],
  });

  const hits3 = await port.findTracksByTitle('ds-test', '天空', true, ac.signal);
  assert.equal(compactIndexRebuildCount, 2, '真实修改 track_overlays 时必须正常失效并重建缓存');
  assert.equal(hits3.length, 0, '标记隐藏角色后应立即从可见目录中过滤');
});

test('Phase 1: GET /mobile/v1/one/home normalizes empty/whitespace album on online_only hearts to null', async (t) => {
  const tmp = makeTempDir('mousa-p1-home-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const store = new OneSyncStore(path.join(tmp, 'one-sync.v1.sqlite'));
  t.after(() => store.close());
  const ac = new AbortController();

  let capturedPayload: any = null;
  const reply = await dispatchC19MobileOneRoute({
    method: 'GET',
    path: HOME_PATH,
    query: new Map([['includeDaily35', '0']]),
    headers: [],
    body: new Uint8Array(),
    signal: ac.signal,
    datasetId: 'ds-test',
    memberId: 'm1',
    memberScope: 'm1:1',
    store,
    port: {
      getLibraryRevision: async () => 'rev-1',
      findTracksByIds: async () => [],
      findTracksByTitle: async () => [],
      listMemberHearts: async () => [
        {
          recording: {
            recordingId: 'rec-online-1',
            title: '云端单曲',
            artists: ['某歌手'],
            album: '   ',
            durationMs: 210_000,
          },
          firstObservedAt: 1700000000000,
          lastConfirmedAt: 1700000000000,
          sources: ['netease'],
        },
      ],
      listRecentLocalReleases: async () => ({
        items: [],
        sourceRevision: 'rev-1',
      }),
      findTracksByRecordingIds: async () => new Map(),
      findTrackEditionsByRecordingId: async () => [],
      toggleHeart: async () => ({ liked: false, entry: null }),
      getTrackLoudness: async () => ({ status: 'missing' }),
      resolveOriginalSource: async () => null,
    } as any,
    beforeSend: async () => undefined,
    encodeJson: (status, payload) => {
      capturedPayload = payload;
      return { kind: 'json', status, headers: [], body: Buffer.from(JSON.stringify(payload), 'utf8') };
    },
    encodeError: (status, code, message) => ({
      kind: 'json',
      status,
      headers: [],
      body: Buffer.from(JSON.stringify({ code, message }), 'utf8'),
    }),
  });

  assert.equal(reply?.status, 200);
  assert.equal(capturedPayload?.hearts?.items?.length, 1);
  assert.strictEqual(capturedPayload.hearts.items[0].album, null, '缺失或空白专辑名必须规范为 null 而非空字符串');
});

test('Phase 4: IngestService.recognize extracts CUE and track metadata read-only without mutating files', async (t) => {
  const tmp = makeTempDir('mousa-ingest-rec-');
  t.after(async () => {
    await closeRustMediaWorkerPool();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(tmp, 'RoonMusic'), { recursive: true });
  fs.mkdirSync(path.join(tmp, '_Mousa_Inbox'), { recursive: true });
  const cacheInbox = path.join(tmp, 'Album cache');
  const albumDir = path.join(cacheInbox, '1994-天空[T113-02]');
  fs.mkdirSync(albumDir, { recursive: true });

  fs.writeFileSync(path.join(albumDir, '01.wav'), makeMinimalWav(2));
  fs.writeFileSync(
    path.join(albumDir, 'album.cue'),
    'CATALOG 0731452636324\nFILE "01.wav" WAVE\n  TRACK 01 AUDIO\n    TITLE "天空"\n    INDEX 01 00:00:00\n',
    'utf8',
  );

  let capturedPayload: any = null;
  const mockResult: LibraryGovernanceIngestRecognitionResult = {
    state: 'exact_edition',
    method: 'barcode',
    confidence: 0.98,
    isCompilation: false,
    isClassical: false,
    hardEvidenceSummary: {
      hasDiscId: false,
      barcodes: ['0731452636324'],
      catalogNumbers: ['T113-02'],
      labels: ['Cinepoly'],
      editionHints: ['首版'],
      ripLogCount: 0,
    },
    candidates: [],
    conflictReasons: [],
  };

  const ports: IngestPorts = {
    dataset: async () => 'ds-test',
    assertActive: async () => 'auth-test',
    lookup: async () => ({ editions: [], artists: [] }),
    lyrics: async () => undefined,
    cover: async () => undefined,
    scan: async () => undefined,
    recognize: async (payload) => {
      capturedPayload = payload;
      return mockResult;
    },
  };

  const svc = new IngestService(ports, tmp, { cacheInbox });
  const items = await svc.list('cache');
  assert.equal(items.length, 1);
  const report = await svc.open(items[0]!.id, '华语');
  const rec = await svc.recognize(report.id);

  assert.equal(rec.state, 'exact_edition');
  assert.ok(capturedPayload);
  assert.equal(capturedPayload.albumDirPath, albumDir);
  assert.equal(capturedPayload.cueTexts?.length, 1);
  assert.ok(capturedPayload.cueTexts[0].includes('CATALOG 0731452636324'));
  assert.equal(capturedPayload.tracks.length, 1);
});
