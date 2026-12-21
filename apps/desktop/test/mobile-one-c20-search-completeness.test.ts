import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend, type MobileOnePort } from '../src/main/mobile-one-backend.js';
import {
  createDesktopMobileOnePort,
  createDesktopOneCoverArtworkResolver,
} from '../src/main/mobile-one-port.js';
import { renderOneDeterministicPng } from '../../../packages/bridge-core/src/mobile/one-batch4-assets.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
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
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; raw: Buffer; json: () => any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : undefined;
    const req = https.request(
      url,
      {
        method: options.method ?? 'GET',
        rejectUnauthorized: false,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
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

function createOfficialCatalogSchemaDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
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
  return db;
}

test('MO706-C20：超 600 曲完整翻页、专辑/艺人全量翻页、单曲命中返回完整发行元数据、按页水合与缓存、全类游标保护、本地→在线无缝衔接与今日私藏 offset 对齐', async (t) => {
  const workDir = createTempDir('mb-one-c20-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'authorized-lib');
  const unauthLibDir = path.join(workDir, 'unauthorized-lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(libDir, '星夜双碟/CD1'), { recursive: true });
  mkdirSync(path.join(libDir, '星夜双碟/CD2'), { recursive: true });
  mkdirSync(unauthLibDir, { recursive: true });

  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');
  const db = createOfficialCatalogSchemaDb(collectionDbPath);

  const srAuthId = randomUUID();
  const lrAuthId = randomUUID();
  const srUnauthId = randomUUID();
  const lrUnauthId = randomUUID();

  db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(
    srAuthId,
    JSON.stringify({ id: srAuthId, label: '已授权大库', authorized: true, path: libDir }),
  );
  db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(
    lrAuthId,
    srAuthId,
    JSON.stringify({ id: lrAuthId, sourceRootId: srAuthId, role: 'library', revision: '1' }),
  );
  db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(
    srUnauthId,
    JSON.stringify({ id: srUnauthId, label: '未授权目录', authorized: false, path: unauthLibDir }),
  );
  db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(
    lrUnauthId,
    srUnauthId,
    JSON.stringify({ id: lrUnauthId, sourceRootId: srUnauthId, role: 'library', revision: '1' }),
  );

  const insertAsset = db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)');
  const insertTrack = db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)');
  const insertObs = db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)');
  const insertLedger = db.prepare('INSERT INTO local_catalog_ledger VALUES (?, ?, ?, ?, ?, ?)');

  const seedMetaTrack = (spec: {
    rootId?: string;
    sourceRootId?: string;
    relative: string;
    title: string;
    artists: string[];
    album: string;
    albumArtist: string;
    disc: number;
    track: number;
    year?: number;
    createdAt?: string | null;
  }) => {
    const rootId = spec.rootId ?? lrAuthId;
    const sourceRootId = spec.sourceRootId ?? srAuthId;
    const assetId = randomUUID();
    const trackUuid = randomUUID();
    const totalFrames = 44100 * 180;
    const sha = createHash('sha256').update(`${spec.relative}:${trackUuid}`).digest('hex');
    insertAsset.run(
      assetId,
      rootId,
      sourceRootId,
      spec.relative,
      sha,
      JSON.stringify({
        id: assetId,
        libraryRootId: rootId,
        sourceRootId,
        rootRevision: '1',
        fileRevision: '1',
        locationRevision: '1',
        sampleFrames: String(totalFrames),
        timebaseHz: 44100,
        audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, lossless: true, durationSeconds: 180 },
      }),
    );
    insertTrack.run(trackUuid, assetId, JSON.stringify({ id: trackUuid, assetId, selectionRevision: '1', segment: null }));
    insertObs.run(
      randomUUID(),
      trackUuid,
      JSON.stringify({
        id: randomUUID(),
        trackId: trackUuid,
        revision: '1',
        source: 'scan',
        parserVersion: '1',
        fields: {
          title: spec.title,
          artists: spec.artists,
          album: spec.album,
          albumArtist: spec.albumArtist,
          disc: String(spec.disc),
          track: String(spec.track),
          ...(spec.year !== undefined ? { year: String(spec.year) } : {}),
        },
      }),
    );
    if (spec.createdAt) {
      insertLedger.run(
        randomUUID(),
        createHash('sha256').update(`reg:${assetId}`).digest('hex'),
        'register-asset',
        JSON.stringify({ relative: spec.relative }),
        JSON.stringify({ id: assetId }),
        spec.createdAt,
      );
      insertLedger.run(
        randomUUID(),
        createHash('sha256').update(`trk:${trackUuid}`).digest('hex'),
        'create-track',
        JSON.stringify({ assetId }),
        JSON.stringify({ id: trackUuid, assetId }),
        spec.createdAt,
      );
    }
    return { assetId, trackUuid };
  };

  db.exec('BEGIN');
  // 1. Seed 725 tracks (> 600!) across 61 distinct albums for "海岬大乐团" (60 albums x 12 tracks + 1 album x 5 tracks)
  const BIG_TRACK_COUNT = 725;
  for (let n = 1; n <= BIG_TRACK_COUNT; n++) {
    const albIdx = Math.ceil(n / 12);
    const albName = `远海组曲 · ${String(albIdx).padStart(2, '0')}`;
    seedMetaTrack({
      relative: `${albName}/${String((n - 1) % 12 + 1).padStart(2, '0')}-浪潮${String(n).padStart(3, '0')}.flac`,
      title: `浪潮${String(n).padStart(3, '0')}`,
      artists: ['海岬大乐团'],
      album: albName,
      albumArtist: '海岬大乐团',
      disc: 1,
      track: ((n - 1) % 12) + 1,
      year: 2020 + (albIdx % 6),
      createdAt: null,
    });
  }

  // 2. Seed 65 distinct artists matching "月影" (35 album_artist + 30 track_artist) to test > 50 artist paging & ranking!
  for (let i = 1; i <= 35; i++) {
    const name = `月影主团${String(i).padStart(2, '0')}`;
    seedMetaTrack({
      relative: `月影专集/${name}/01.flac`,
      title: `月色主曲${i}`,
      artists: [name],
      album: `月影专集 · ${i}`,
      albumArtist: name,
      disc: 1,
      track: 1,
      createdAt: null,
    });
  }
  for (let i = 1; i <= 30; i++) {
    const guest = `月影客座${String(i).padStart(2, '0')}`;
    seedMetaTrack({
      relative: `客座合集/${i}/01.flac`,
      title: `客座协奏${i}`,
      artists: ['常驻弦乐团', guest],
      album: `客座合集 · ${i}`,
      albumArtist: '常驻弦乐团',
      disc: 1,
      track: 1,
      createdAt: null,
    });
  }

  // 3. Seed 2-CD 4-track album "星夜双碟" with folder cover.png, distinct creation times, and guest artist on CD1 T2
  const folderPng = renderOneDeterministicPng({
    width: 80,
    height: 80,
    paletteHex: ['#065F46', '#34D399', '#ECFDF5'],
    variant: 'front',
    seed: 'c20:starlight-cover',
  }).bytes;
  writeFileSync(path.join(libDir, '星夜双碟/cover.png'), folderPng);
  const star1 = seedMetaTrack({
    relative: '星夜双碟/CD1/01-星夜序曲.flac',
    title: '星夜序曲',
    artists: ['星夜合奏团'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 1,
    track: 1,
    year: 2025,
    createdAt: '2026-12-15T10:00:01.000Z',
  });
  seedMetaTrack({
    relative: '星夜双碟/CD1/02-星夜第二曲.flac',
    title: '星夜第二曲',
    artists: ['星夜合奏团', '客座提琴手'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 1,
    track: 2,
    year: 2025,
    createdAt: '2026-12-15T10:00:02.000Z',
  });
  seedMetaTrack({
    relative: '星夜双碟/CD2/01-拂晓序章.flac',
    title: '拂晓序章',
    artists: ['星夜合奏团'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 2,
    track: 1,
    year: 2025,
    createdAt: '2026-12-15T10:00:03.000Z',
  });
  seedMetaTrack({
    relative: '星夜双碟/CD2/02-晨光尾声.flac',
    title: '晨光尾声',
    artists: ['星夜合奏团'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 2,
    track: 2,
    year: 2025,
    createdAt: '2026-12-15T10:00:04.000Z',
  });

  // 4. Seed 25 local tracks matching "云海" for local -> online cross-page transition test (+ 1 unauthorized track)
  for (let i = 1; i <= 25; i++) {
    seedMetaTrack({
      relative: `云海本地/${String(i).padStart(2, '0')}.flac`,
      title: `云海本地${String(i).padStart(2, '0')}`,
      artists: ['云海乐队'],
      album: '云海本地专辑',
      albumArtist: '云海乐队',
      disc: 1,
      track: i,
      createdAt: null,
    });
  }
  seedMetaTrack({
    rootId: lrUnauthId,
    sourceRootId: srUnauthId,
    relative: '受限/云海受限.flac',
    title: '云海受限',
    artists: ['云海乐队'],
    album: '受限云海',
    albumArtist: '云海乐队',
    disc: 1,
    track: 1,
    createdAt: null,
  });
  db.exec('COMMIT');
  db.close();

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceOwner = randomUUID();
  const deviceB = randomUUID();
  const deviceUnbound = randomUUID();

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');
  family.inventory([
    { deviceId: deviceOwner, deviceEpoch: 1, deviceName: 'ZX706-Owner', revoked: false },
    { deviceId: deviceB, deviceEpoch: 1, deviceName: 'ZX706-MemberB', revoked: false },
  ]);
  family.transfer(deviceB, 1, 0, owner, memberB.id);
  family.confirm(deviceB, 1, family.status(deviceB, 1)!.handoff!);
  family.inventory([
    { deviceId: deviceOwner, deviceEpoch: 1, deviceName: 'ZX706-Owner', revoked: false },
    { deviceId: deviceB, deviceEpoch: 1, deviceName: 'ZX706-MemberB', revoked: false },
    { deviceId: deviceUnbound, deviceEpoch: 1, deviceName: 'ZX706-Unbound', revoked: false },
  ]);

  const principals = new Map<string, MobilePrincipal>([
    ['tok-owner', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOwner, deviceEpoch: 1, generation: 1, accessTokenHash: 'ho', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-unbound', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceUnbound, deviceEpoch: 1, generation: 1, accessTokenHash: 'hu', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token) {
      const hit = principals.get(token);
      if (!hit) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return hit;
    },
    async assertCurrent() {},
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const basePort = createDesktopMobileOnePort({
    getDataDirectory: () => dataDir,
    listHearts: async ({ offset, limit }) => ({
      accountDomain: 'mousa:owner',
      items: [],
      total: 0,
      offset,
      limit,
      hasMore: false,
      sourceCounts: { local: 0, netease: 0, mobile: 0, roon: 0 },
    }),
    toggleHeart: async () => ({ recordingId: 'rec:none', aggregatedLiked: false, activeSources: [] }),
    getTrackLoudness: async () => ({ found: false }),
  });

  // Spy on searchLocalCatalogPage to verify cache hits & bounded per-page hydration!
  const searchPageTelemetry: Array<{ types: string; trackOffset: number; hydratedTracks: number; hydratedAlbums: number; cacheHit: boolean }> = [];
  const port: MobileOnePort = {
    ...basePort,
    async searchLocalCatalogPage(ds, input, signal) {
      const res = await basePort.searchLocalCatalogPage!(ds, input, signal);
      searchPageTelemetry.push({
        types: input.types,
        trackOffset: input.trackOffset,
        hydratedTracks: res.tracks.length,
        hydratedAlbums: res.albums.length,
        cacheHit: Boolean(res.indexCacheHit),
      });
      return res;
    },
  };

  const onlineCloudTracks = Array.from({ length: 15 }, (_, idx) => ({
    source: 'netease' as const,
    onlineOnly: true,
    offlineDownloadAllowed: false,
    trackId: `netease:cloud-${idx + 1}`,
    albumId: 'na:cloud-1',
    recordingId: null,
    versionId: `nv:cloud-${idx + 1}`,
    contentRevision: `nc:cloud-${idx + 1}`,
    title: `云海在线${String(idx + 1).padStart(2, '0')}`,
    artists: ['云海在线歌手'],
    album: '云海在线精选',
    albumArtist: '云海在线歌手',
    editionLabel: '网易云在线',
    durationMs: 210_000,
    available: true,
    originalEligible: false,
    availableSources: ['netease_online' as const],
    sameRecordingEditionCount: 1,
    hearted: false,
    artwork: {
      artworkId: null,
      revision: null,
      sha256: null,
      contentType: null,
      byteLength: null,
      ownership: 'provider_online' as const,
      status: 'missing' as const,
      rightsState: 'online_restricted' as const,
      cacheableOffline: false,
    },
  }));

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    coverArtworkResolver: createDesktopOneCoverArtworkResolver(() => dataDir),
    daily35Provider: {
      getIssue: async ({ memberId, timeZone }) => ({
        issueId: `d35:${memberId}:2026-12-20`,
        accountDomain: `mousa:${memberId}`,
        recommendationDate: '2026-12-20',
        timeZone: timeZone ?? 'Asia/Shanghai',
        revision: 1,
        status: 'ready',
        seedCount: 2,
        targetCount: 35,
        generatedAt: Date.parse('2026-12-20T00:00:00.000Z'),
        tierCounts: { core: 2, adjacent: 0, explore: 0 },
        items: [
          {
            slotIndex: 0,
            slotTier: 'core',
            recording: { recordingId: 'rec:d35-1', workKey: 'rec:d35-1', title: '私藏第一首', artists: ['星夜合奏团'], album: '星夜双碟', durationMs: 180_000, versionMarkers: [], language: 'zh', sources: [{ sourceKind: 'local', sourceEntityId: star1.trackUuid, playable: true }] },
            recallChannels: ['personal-return'],
            reasonText: '第一首',
            aggregatedLiked: false,
            activeHeartSources: [],
            replacedCount: 0,
          },
          {
            slotIndex: 1,
            slotTier: 'core',
            recording: { recordingId: 'rec:d35-2', workKey: 'rec:d35-2', title: '私藏第二首', artists: ['星夜合奏团'], album: '星夜双碟', durationMs: 180_000, versionMarkers: [], language: 'zh', sources: [] },
            recallChannels: ['personal-return'],
            reasonText: '第二首',
            aggregatedLiked: false,
            activeHeartSources: [],
            replacedCount: 0,
          },
        ],
      }),
    },
    onlineSearchProvider: {
      getStatus: async ({ memberId }) => ({
        enabled: memberId === owner,
        provider: 'netease',
        memberLinked: memberId === owner,
        reason: memberId === owner ? 'ready' : 'not_linked',
        offlineDownloadAllowed: false,
      }),
      search: async ({ memberId, query, offset, limit }) => {
        if (memberId !== owner) {
          return {
            status: { enabled: false, provider: 'netease', memberLinked: false, reason: 'not_linked', offlineDownloadAllowed: false },
            tracks: [],
            totalTracks: 0,
            albums: [],
            totalAlbums: 0,
            artists: [],
            totalArtists: 0,
          };
        }
        const matched = query.includes('云海') ? onlineCloudTracks : [];
        return {
          status: { enabled: true, provider: 'netease', memberLinked: true, reason: 'ready', offlineDownloadAllowed: false },
          tracks: matched.slice(offset, offset + limit),
          totalTracks: matched.length,
          albums: [],
          totalAlbums: 0,
          artists: [],
          totalArtists: 0,
        };
      },
    },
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

  // 0. Capabilities advertises C20 additive flag while keeping contractVersion='one-v1.2.0'
  const cap = (await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', { headers: { Authorization: 'Bearer tok-owner' } })).json();
  assert.equal(cap.contractVersion, 'one-v1.2.0');
  assert.equal(cap.features.searchCompletePaging, true);

  // 1. Complete pagination > 600 tracks (725 tracks across 37 pages @ limit=20) + page-only hydration + LRU cache hits!
  searchPageTelemetry.length = 0;
  let cursor: string | null = null;
  let trackPages = 0;
  const seenTrackIds = new Set<string>();
  const seenTrackTitles = new Set<string>();
  let firstTrackCursor: string | null = null;
  do {
    const qs = new URLSearchParams({ q: '海岬大乐团', scope: 'local', types: 'tracks', limit: '20' });
    if (cursor) qs.set('cursor', cursor);
    const resp = await httpsRequest(baseUrl, `/mobile/v1/one/search?${qs.toString()}`, {
      headers: { Authorization: 'Bearer tok-owner' },
    });
    assert.equal(resp.status, 200);
    const body = resp.json();
    assert.equal(body.tracks.total, BIG_TRACK_COUNT);
    for (const item of body.tracks.items) {
      assert.equal(item.source, 'local');
      assert.equal(item.onlineOnly, false);
      assert.ok(!seenTrackIds.has(item.trackId), `Duplicate trackId ${item.trackId}`);
      seenTrackIds.add(item.trackId);
      seenTrackTitles.add(item.title);
    }
    if (!firstTrackCursor) firstTrackCursor = body.tracks.nextCursor;
    cursor = body.tracks.nextCursor;
    assert.equal(Boolean(cursor), body.tracks.hasMore);
    trackPages += 1;
    assert.ok(trackPages <= 40, 'Pagination must terminate cleanly');
  } while (cursor);
  assert.equal(seenTrackIds.size, BIG_TRACK_COUNT, 'All 725 tracks (> 600!) must be paginated completely');
  assert.equal(trackPages, 37);
  assert.ok(seenTrackTitles.has('浪潮001') && seenTrackTitles.has('浪潮241') && seenTrackTitles.has('浪潮601') && seenTrackTitles.has('浪潮725'));
  // Verify page 1 builds lightweight index and pages 2..37 hit LRU cache, hydrating <= 20 tracks per page!
  assert.equal(searchPageTelemetry.length, 37);
  assert.equal(searchPageTelemetry[0]!.cacheHit, false);
  for (let i = 1; i < searchPageTelemetry.length; i++) {
    assert.equal(searchPageTelemetry[i]!.cacheHit, true, `Page ${i + 1} MUST hit search index LRU cache`);
    assert.ok(searchPageTelemetry[i]!.hydratedTracks <= 20, 'Each page MUST hydrate <= limit tracks');
  }

  // 2. Complete albums pagination across 61 albums (> 50!) with exact complete trackCounts (12 x 60 + 5 x 1)
  searchPageTelemetry.length = 0;
  let albCursor: string | null = null;
  const seenAlbIds = new Set<string>();
  const albTrackCounts = new Map<string, { trackCount: number; matchedTrackCount: number }>();
  let firstAlbumCursor: string | null = null;
  let albPages = 0;
  do {
    const qs = new URLSearchParams({ q: '海岬大乐团', scope: 'local', types: 'albums', limit: '20' });
    if (albCursor) qs.set('cursor', albCursor);
    const resp = await httpsRequest(baseUrl, `/mobile/v1/one/search?${qs.toString()}`, {
      headers: { Authorization: 'Bearer tok-owner' },
    });
    assert.equal(resp.status, 200);
    const body = resp.json();
    assert.equal(body.albums.total, 61);
    for (const alb of body.albums.items) {
      assert.ok(!seenAlbIds.has(alb.albumId));
      seenAlbIds.add(alb.albumId);
      albTrackCounts.set(alb.title, { trackCount: alb.trackCount, matchedTrackCount: alb.matchedTrackCount });
    }
    if (!firstAlbumCursor) firstAlbumCursor = body.albums.nextCursor;
    albCursor = body.albums.nextCursor;
    albPages += 1;
  } while (albCursor);
  assert.equal(seenAlbIds.size, 61);
  assert.equal(albPages, 4);
  assert.deepEqual(albTrackCounts.get('远海组曲 · 01'), { trackCount: 12, matchedTrackCount: 12 });
  assert.deepEqual(albTrackCounts.get('远海组曲 · 61'), { trackCount: 5, matchedTrackCount: 5 });
  // All 4 pages hit the same cached search index built by step 1!
  assert.ok(searchPageTelemetry.every((t) => t.cacheHit === true && t.hydratedAlbums <= 20));

  // 3. Complete artists pagination across 65 artists (> 50!): all 35 album_artist strictly ahead of all 30 track_artist!
  let artCursor: string | null = null;
  const seenArtists: Array<{ name: string; matchRole: string }> = [];
  let artPages = 0;
  do {
    const qs = new URLSearchParams({ q: '月影', scope: 'local', types: 'artists', limit: '20' });
    if (artCursor) qs.set('cursor', artCursor);
    const resp = await httpsRequest(baseUrl, `/mobile/v1/one/search?${qs.toString()}`, {
      headers: { Authorization: 'Bearer tok-owner' },
    });
    assert.equal(resp.status, 200);
    const body = resp.json();
    assert.equal(body.artists.total, 65);
    for (const a of body.artists.items) {
      seenArtists.push({ name: a.name, matchRole: a.matchRole });
    }
    artCursor = body.artists.nextCursor;
    artPages += 1;
  } while (artCursor);
  assert.equal(seenArtists.length, 65);
  assert.equal(artPages, 4);
  assert.ok(seenArtists.slice(0, 35).every((a) => a.matchRole === 'album_artist'));
  assert.ok(seenArtists.slice(35).every((a) => a.matchRole === 'track_artist'));

  // 4. Finding ②: Single-track hit in albums search MUST return COMPLETE release metadata (4 tracks, 2 discs, earliest addedAt, full artists, folder artwork) + matchedTrackCount=1!
  for (const queryTerm of ['星夜序曲', '晨光尾声']) {
    const hitRes = (await httpsRequest(
      baseUrl,
      `/mobile/v1/one/search?q=${encodeURIComponent(queryTerm)}&scope=local&types=albums`,
      { headers: { Authorization: 'Bearer tok-owner' } },
    )).json();
    assert.equal(hitRes.albums.total, 1);
    assert.equal(hitRes.albums.items.length, 1);
    const searchAlb = hitRes.albums.items[0];
    const fullDetail = (await httpsRequest(
      baseUrl,
      `/mobile/v1/one/albums/${encodeURIComponent(searchAlb.albumId)}`,
      { headers: { Authorization: 'Bearer tok-owner' } },
    )).json();

    assert.equal(searchAlb.trackCount, 4, `${queryTerm}: search album MUST report full 4 tracks, NOT 1!`);
    assert.equal(searchAlb.trackCount, fullDetail.album.trackCount);
    assert.equal(searchAlb.discCount, 2);
    assert.equal(searchAlb.discCount, fullDetail.album.discCount);
    assert.equal(searchAlb.matchedTrackCount, 1, `${queryTerm}: matchedTrackCount separately reports 1 hit`);
    assert.equal(searchAlb.addedAt, '2026-12-15T10:00:01.000Z', 'Must use earliest genuine release creation time, not CD2 T2!');
    assert.equal(searchAlb.addedAt, fullDetail.album.addedAt);
    assert.equal(searchAlb.addedAtSource, fullDetail.album.addedAtSource);
    assert.equal(searchAlb.artwork.artworkId, fullDetail.album.artwork.artworkId);
    assert.equal(searchAlb.artwork.sha256, fullDetail.album.artwork.sha256);
    assert.equal(searchAlb.artwork.ownership, 'local_folder');
    assert.ok(searchAlb.artists.includes('客座提琴手'), 'Must include full release artists across both discs');
  }

  // 5. All cursor guards & member isolation: wrong types, wrong query, wrong scope, wrong includeUnavailable, cross-member, unbound
  assert.ok(firstTrackCursor && firstAlbumCursor);
  const wrongType = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=albums&limit=20&cursor=${encodeURIComponent(firstTrackCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(wrongType.status, 409);
  assert.equal(wrongType.json().code, 'CATALOG_CURSOR_EXPIRED');

  const wrongQuery = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('月影')}&scope=local&types=tracks&limit=20&cursor=${encodeURIComponent(firstTrackCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(wrongQuery.status, 409);
  assert.equal(wrongQuery.json().code, 'CATALOG_CURSOR_EXPIRED');

  const wrongScope = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=all&types=tracks&limit=20&cursor=${encodeURIComponent(firstTrackCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(wrongScope.status, 409);
  assert.equal(wrongScope.json().code, 'CATALOG_CURSOR_EXPIRED');

  const wrongIncludeUnavailable = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=tracks&includeUnavailable=0&limit=20&cursor=${encodeURIComponent(firstTrackCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(wrongIncludeUnavailable.status, 409);
  assert.equal(wrongIncludeUnavailable.json().code, 'CATALOG_CURSOR_EXPIRED');

  const crossMember = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=tracks&limit=20&cursor=${encodeURIComponent(firstTrackCursor)}`,
    { headers: { Authorization: 'Bearer tok-b' } },
  );
  assert.equal(crossMember.status, 409);
  assert.equal(crossMember.json().code, 'CATALOG_CURSOR_EXPIRED');

  const unboundRes = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=tracks`,
    { headers: { Authorization: 'Bearer tok-unbound' } },
  );
  assert.equal(unboundRes.status, 403);
  assert.equal(unboundRes.json().code, 'FORBIDDEN_UNBOUND');

  // 5b. types=all multi-section cursor: advances cleanly on types=all AND rejects cross-type reuse on types=tracks!
  const allP1 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=all&limit=20`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(allP1.tracks.total, BIG_TRACK_COUNT);
  assert.equal(allP1.tracks.items.length, 20);
  assert.equal(allP1.albums.total, 61);
  assert.equal(allP1.albums.items.length, 20);
  assert.equal(allP1.artists.total, 1);
  assert.equal(allP1.artists.hasMore, false);
  assert.equal(allP1.artists.nextCursor, null);
  assert.ok(allP1.tracks.nextCursor && allP1.albums.nextCursor);

  const allP2 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=all&limit=20&cursor=${encodeURIComponent(allP1.tracks.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(allP2.tracks.items.length, 20);
  assert.notEqual(allP2.tracks.items[0].trackId, allP1.tracks.items[0].trackId);
  assert.equal(allP2.albums.items.length, 20);
  assert.notEqual(allP2.albums.items[0].albumId, allP1.albums.items[0].albumId);
  assert.equal(allP2.artists.items.length, 0);
  assert.equal(allP2.artists.hasMore, false);

  const allCursorOnTracks = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=tracks&limit=20&cursor=${encodeURIComponent(allP1.tracks.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(allCursorOnTracks.status, 409);
  assert.equal(allCursorOnTracks.json().code, 'CATALOG_CURSOR_EXPIRED');

  // 6. Seamless scope=all local (25 available) -> online (15) transition across pages (ZERO skipped online items!)
  const cloudP1 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('云海')}&scope=all&types=tracks&includeUnavailable=0&limit=20`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(cloudP1.tracks.total, 40);
  assert.equal(cloudP1.tracks.items.length, 20);
  assert.ok(cloudP1.tracks.items.every((tr: any) => tr.source === 'local' && tr.onlineOnly === false));
  assert.equal(cloudP1.tracks.hasMore, true);

  const cloudP2 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('云海')}&scope=all&types=tracks&includeUnavailable=0&limit=20&cursor=${encodeURIComponent(cloudP1.tracks.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(cloudP2.tracks.total, 40);
  assert.equal(cloudP2.tracks.items.length, 20);
  assert.equal(cloudP2.tracks.hasMore, false);
  assert.equal(cloudP2.tracks.nextCursor, null);
  const p2Local = cloudP2.tracks.items.filter((tr: any) => tr.source === 'local');
  const p2Online = cloudP2.tracks.items.filter((tr: any) => tr.source === 'netease');
  assert.equal(p2Local.length, 5);
  assert.equal(p2Online.length, 15, 'Must include ALL 15 online tracks starting at onlineOffset=0 with ZERO skips!');
  assert.equal(p2Online[0].trackId, 'netease:cloud-1');
  assert.equal(p2Online[14].trackId, 'netease:cloud-15');
  assert.ok(p2Online.every((tr: any) => tr.onlineOnly === true && tr.originalEligible === false && tr.offlineDownloadAllowed === false));

  // Unlinked Member B gets all 25 available local tracks cleanly across 2 pages
  const cloudB1 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('云海')}&scope=all&types=tracks&includeUnavailable=0&limit=20`,
    { headers: { Authorization: 'Bearer tok-b' } },
  )).json();
  assert.equal(cloudB1.onlineStatus.enabled, false);
  assert.equal(cloudB1.onlineStatus.reason, 'not_linked');
  assert.equal(cloudB1.tracks.total, 25);
  assert.equal(cloudB1.tracks.items.length, 20);
  const cloudB2 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('云海')}&scope=all&types=tracks&includeUnavailable=0&limit=20&cursor=${encodeURIComponent(cloudB1.tracks.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-b' } },
  )).json();
  assert.equal(cloudB2.tracks.items.length, 5);
  assert.equal(cloudB2.tracks.hasMore, false);

  // 7. Catalog mutation invalidates old search cursor (409) AND evicts stale search index cache so total advances to 726!
  const dbMut = new DatabaseSync(collectionDbPath);
  const newAssetId = randomUUID();
  const newTrackUuid = randomUUID();
  dbMut.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(
    newAssetId,
    lrAuthId,
    srAuthId,
    '远海组曲 · 61/06-浪潮726.flac',
    createHash('sha256').update(newTrackUuid).digest('hex'),
    JSON.stringify({
      id: newAssetId,
      libraryRootId: lrAuthId,
      sourceRootId: srAuthId,
      rootRevision: '1',
      fileRevision: '1',
      locationRevision: '1',
      sampleFrames: String(44100 * 180),
      timebaseHz: 44100,
      audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, lossless: true, durationSeconds: 180 },
    }),
  );
  dbMut.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(
    newTrackUuid,
    newAssetId,
    JSON.stringify({ id: newTrackUuid, assetId: newAssetId, selectionRevision: '1', segment: null }),
  );
  dbMut.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(
    randomUUID(),
    newTrackUuid,
    JSON.stringify({
      id: randomUUID(),
      trackId: newTrackUuid,
      revision: '1',
      source: 'scan',
      parserVersion: '1',
      fields: { title: '浪潮726', artists: ['海岬大乐团'], album: '远海组曲 · 61', albumArtist: '海岬大乐团', disc: '1', track: '6' },
    }),
  );
  dbMut.close();

  const staleAfterMut = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=tracks&limit=20&cursor=${encodeURIComponent(firstTrackCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(staleAfterMut.status, 409);
  assert.equal(staleAfterMut.json().code, 'CATALOG_CURSOR_EXPIRED');

  const refreshed = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('海岬大乐团')}&scope=local&types=tracks&limit=20`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(refreshed.tracks.total, 726);

  // 8. Daily 35 offset & limit alignment check (matches GET /mobile/v1/one/daily35?timeZone=&offset=&limit=)
  const d35P1 = (await httpsRequest(baseUrl, '/mobile/v1/one/daily35?offset=0&limit=1', {
    headers: { Authorization: 'Bearer tok-owner' },
  })).json();
  assert.equal(d35P1.total, 2);
  assert.equal(d35P1.offset, 0);
  assert.equal(d35P1.limit, 1);
  assert.equal(d35P1.hasMore, true);
  assert.equal(d35P1.items[0].title, '私藏第一首');

  const d35P2 = (await httpsRequest(baseUrl, '/mobile/v1/one/daily35?offset=1&limit=1', {
    headers: { Authorization: 'Bearer tok-owner' },
  })).json();
  assert.equal(d35P2.offset, 1);
  assert.equal(d35P2.limit, 1);
  assert.equal(d35P2.hasMore, false);
  assert.equal(d35P2.items[0].title, '私藏第二首');
});
