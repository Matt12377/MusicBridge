import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { MousaHeartPlaylistEntry } from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import { createMobileOneBackend } from '../src/main/mobile-one-backend.js';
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

function makeSyntheticFlac(
  targetBytes: number,
  seedByte: number,
  spec: { sampleRateHz: number; bitsPerSample: number; channels: number; totalFrames: number },
): Buffer {
  const buf = Buffer.alloc(targetBytes, seedByte);
  Buffer.from('fLaC', 'ascii').copy(buf, 0);
  buf.writeUInt32BE(0x80000022, 4);
  buf.writeUInt16BE(4096, 8);
  buf.writeUInt16BE(4096, 10);
  buf.fill(0, 12, 18);
  const sr = spec.sampleRateHz & 0xfffff;
  const ch = (spec.channels - 1) & 0x07;
  const bps = (spec.bitsPerSample - 1) & 0x1f;
  const high4 = Math.floor(spec.totalFrames / 4_294_967_296) & 0x0f;
  const low32 = spec.totalFrames >>> 0;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = ((bps & 0x0f) << 4) | high4;
  buf.writeUInt32BE(low32, 22);
  buf.fill(seedByte, 26, 42);
  return buf;
}

/** Creates a real `collection.v1.sqlite` using the exact official DDL from Mousa Mac. */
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

test('MO706-C19 全链路（真实 SQLite DDL + 真实 TLS）：首页真实入库时间不可被改写/重扫冒充 + 专辑原盘序/音轨序分页 + 按版小封面/歌词/批量防 N+1 + 今日私藏与统一搜索成员隔离', async (t) => {
  const workDir = createTempDir('mb-one-c19-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  const libDir = path.join(workDir, 'authorized-lib');
  const unauthLibDir = path.join(workDir, 'unauthorized-lib');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(path.join(libDir, '初光1996'), { recursive: true });
  mkdirSync(path.join(libDir, '初光2024'), { recursive: true });
  mkdirSync(path.join(libDir, '星夜双碟/CD1'), { recursive: true });
  mkdirSync(path.join(libDir, '星夜双碟/CD2'), { recursive: true });
  mkdirSync(path.join(libDir, '冬日新声'), { recursive: true });
  mkdirSync(path.join(libDir, '无账本旧盘'), { recursive: true });
  mkdirSync(path.join(unauthLibDir, '未授权专辑'), { recursive: true });

  // Outside secret file for symlink-escape security check
  const outsideSecret = path.join(workDir, 'secret-outside.lrc');
  writeFileSync(outsideSecret, '[00:00.00]绝不能越界读出的机密行\n', 'utf8');

  const collectionDbPath = path.join(dataDir, 'collection.v1.sqlite');
  const db = createOfficialCatalogSchemaDb(collectionDbPath);

  const srAuthId = randomUUID();
  const lrAuthId = randomUUID();
  const srUnauthId = randomUUID();
  const lrUnauthId = randomUUID();

  db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(
    srAuthId,
    JSON.stringify({ id: srAuthId, label: '已授权合成曲库', authorized: true, path: libDir }),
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

  const ledgerInsert = (op: string, req: unknown, res: unknown, createdAt: string) => {
    const cmdId = randomUUID();
    const fp = createHash('sha256').update(JSON.stringify([op, req, cmdId])).digest('hex');
    db.prepare('INSERT INTO local_catalog_ledger VALUES (?, ?, ?, ?, ?, ?)').run(
      cmdId,
      fp,
      op,
      JSON.stringify(req),
      JSON.stringify(res),
      createdAt,
    );
  };

  const seedTrack = (spec: {
    rootId: string;
    sourceRootId: string;
    baseDir: string;
    relative: string;
    title: string;
    artists: string[];
    album: string;
    albumArtist: string;
    disc?: number;
    track?: number;
    year?: number;
    version?: string;
    sampleRateHz?: number;
    bitsPerSample?: number;
    durationSec?: number;
    seedByte: number;
    createdAt?: string | null;
    edition?: { editionId: string; disc: number; trackNumber: number; sequence: number };
  }) => {
    const sr = spec.sampleRateHz ?? 44100;
    const bps = spec.bitsPerSample ?? 16;
    const durSec = spec.durationSec ?? 96;
    const totalFrames = sr * durSec;
    const flacBytes = makeSyntheticFlac(65_536, spec.seedByte, { sampleRateHz: sr, bitsPerSample: bps, channels: 2, totalFrames });
    const absPath = path.join(spec.baseDir, spec.relative);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, flacBytes);
    const sha = createHash('sha256').update(flacBytes).digest('hex');
    const assetId = randomUUID();
    const trackUuid = randomUUID();
    const assetData = {
      id: assetId,
      libraryRootId: spec.rootId,
      sourceRootId: spec.sourceRootId,
      rootRevision: '1',
      fileRevision: '1',
      locationRevision: '1',
      sampleFrames: String(totalFrames),
      timebaseHz: sr,
      audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: sr, bitsPerSample: bps, channels: 2, lossless: true, durationSeconds: durSec },
    };
    const trackData = { id: trackUuid, assetId, selectionRevision: '1', segment: null };
    db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(
      assetId,
      spec.rootId,
      spec.sourceRootId,
      spec.relative,
      sha,
      JSON.stringify(assetData),
    );
    db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(trackUuid, assetId, JSON.stringify(trackData));
    db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(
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
          ...(spec.disc !== undefined ? { disc: String(spec.disc) } : {}),
          ...(spec.track !== undefined ? { track: String(spec.track) } : {}),
          ...(spec.year !== undefined ? { year: String(spec.year) } : {}),
          ...(spec.version ? { version: spec.version } : {}),
        },
      }),
    );
    if (spec.createdAt) {
      ledgerInsert('register-asset', { relative: spec.relative }, { id: assetId }, spec.createdAt);
      ledgerInsert('create-track', { assetId }, { id: trackUuid, assetId }, spec.createdAt);
    }
    if (spec.edition) {
      db.prepare('INSERT INTO local_catalog_edition_tracks VALUES (?, ?, ?, ?)').run(
        randomUUID(),
        spec.edition.editionId,
        trackUuid,
        JSON.stringify({
          id: randomUUID(),
          editionId: spec.edition.editionId,
          trackId: trackUuid,
          disc: spec.edition.disc,
          trackNumber: spec.edition.trackNumber,
          sequence: spec.edition.sequence,
          active: true,
        }),
      );
    }
    return { assetId, trackUuid, absPath };
  };

  const seedEdition = (title: string, edition: string, createdAt: string, artworkPalette?: [string, string, string]) => {
    const editionId = randomUUID();
    db.prepare('INSERT INTO local_catalog_editions VALUES (?, ?)').run(
      editionId,
      JSON.stringify({ id: editionId, title, edition }),
    );
    ledgerInsert('create-edition', { title, edition }, { id: editionId, title, edition }, createdAt);
    let artworkSelectionId: string | null = null;
    let artworkRevision: string | null = null;
    let artworkSha: string | null = null;
    if (artworkPalette) {
      const rendered = renderOneDeterministicPng({
        width: 96,
        height: 96,
        paletteHex: artworkPalette,
        variant: 'front',
        seed: `c19:${editionId}`,
      });
      const png = rendered.bytes;
      artworkSha = rendered.sha256;
      artworkSelectionId = randomUUID();
      artworkRevision = 'rev-1';
      db.prepare('INSERT INTO local_artwork_selections VALUES (?, ?, ?)').run(
        editionId,
        null,
        JSON.stringify({
          id: artworkSelectionId,
          editionId,
          revision: artworkRevision,
          mode: 'local-default',
          candidate: {
            id: randomUUID(),
            editionId,
            origin: 'local-independent',
            display: {
              dataUrl: `data:image/png;base64,${Buffer.from(png).toString('base64')}`,
              bytes: png.byteLength,
              sha256: artworkSha,
            },
          },
        }),
      );
    }
    return { editionId, artworkSelectionId, artworkRevision, artworkSha };
  };

  // Release 1 (OLDEST, 2026-12-01): 《初光》 1996 日版 — has timed sidecar .lrc with [offset:500] + selection PNG
  const rel1 = seedEdition('初光', '1996 日版', '2026-12-01T10:00:00.000Z', ['#1D4ED8', '#60A5FA', '#EFF6FF']);
  const tr1 = seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '初光1996/01-初光.flac',
    title: '初光',
    artists: ['夜航主唱'],
    album: '初光',
    albumArtist: '夜航乐队',
    year: 1996,
    sampleRateHz: 44100,
    bitsPerSample: 16,
    durationSec: 96,
    seedByte: 0x11,
    createdAt: '2026-12-01T10:00:01.000Z',
    edition: { editionId: rel1.editionId, disc: 1, trackNumber: 1, sequence: 1 },
  });
  writeFileSync(
    path.join(libDir, '初光1996/01-初光.lrc'),
    '[offset:500]\n[00:01.00]第一行初光\n[00:10.00]第二行微风\n',
    'utf8',
  );

  // Release 2 (2026-12-10): 《初光》 2024 重制版 (same recording "初光", distinct edition & artwork!) — plain-text .lrc (NO fake timestamps!)
  const rel2 = seedEdition('初光', '2024 24bit 重制版', '2026-12-10T10:00:00.000Z', ['#991B1B', '#F87171', '#FEF2F2']);
  const tr2 = seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '初光2024/01-初光.flac',
    title: '初光',
    artists: ['夜航主唱'],
    album: '初光',
    albumArtist: '夜航乐队',
    year: 2024,
    sampleRateHz: 96000,
    bitsPerSample: 24,
    durationSec: 96,
    seedByte: 0x22,
    createdAt: '2026-12-10T10:00:01.000Z',
    edition: { editionId: rel2.editionId, disc: 1, trackNumber: 1, sequence: 1 },
  });
  writeFileSync(path.join(libDir, '初光2024/01-初光.lrc'), '纯文本第一行\n纯文本第二行\n', 'utf8');

  // Release 3 (2026-12-15): Directory-grouped 2-CD multi-disc album "星夜双碟" (CD1 + CD2 out-of-order insertion + folder cover.png + guest artist)
  const folderCoverPng = renderOneDeterministicPng({
    width: 80,
    height: 80,
    paletteHex: ['#065F46', '#34D399', '#ECFDF5'],
    variant: 'front',
    seed: 'c19:folder-cover',
  }).bytes;
  writeFileSync(path.join(libDir, '星夜双碟/cover.png'), folderCoverPng);
  const starD1T2 = seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '星夜双碟/CD1/02-星夜第二曲.flac',
    title: '星夜第二曲',
    artists: ['星夜合奏团', '客座提琴手'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 1,
    track: 2,
    year: 2025,
    seedByte: 0x31,
    createdAt: '2026-12-15T10:00:02.000Z',
  });
  const starD2T1 = seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '星夜双碟/CD2/01-拂晓序章.flac',
    title: '拂晓序章',
    artists: ['星夜合奏团'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 2,
    track: 1,
    year: 2025,
    seedByte: 0x32,
    createdAt: '2026-12-15T10:00:03.000Z',
  });
  const starD1T1 = seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '星夜双碟/CD1/01-星夜序曲.flac',
    title: '星夜序曲',
    artists: ['星夜合奏团'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 1,
    track: 1,
    year: 2025,
    seedByte: 0x33,
    createdAt: '2026-12-15T10:00:01.000Z',
  });
  const starD2T2 = seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '星夜双碟/CD2/02-晨光尾声.flac',
    title: '晨光尾声',
    artists: ['星夜合奏团'],
    album: '星夜双碟',
    albumArtist: '星夜合奏团',
    disc: 2,
    track: 2,
    year: 2025,
    seedByte: 0x34,
    createdAt: '2026-12-15T10:00:04.000Z',
  });
  // Symlink-escape .lrc next to starD1T1 pointing outside authorized root -> MUST BE BLOCKED!
  symlinkSync(outsideSecret, path.join(libDir, '星夜双碟/CD1/01-星夜序曲.lrc'));

  // Release 4 (NEWEST, 2026-12-18): 《冬日新声》 (missing artwork & missing lyrics)
  const rel4 = seedEdition('冬日新声', '2026 首版', '2026-12-18T10:00:00.000Z');
  const tr4 = seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '冬日新声/01-初雪.flac',
    title: '初雪',
    artists: ['冬日二重奏'],
    album: '冬日新声',
    albumArtist: '冬日二重奏',
    year: 2026,
    seedByte: 0x41,
    createdAt: '2026-12-18T10:00:01.000Z',
    edition: { editionId: rel4.editionId, disc: 1, trackNumber: 1, sequence: 1 },
  });

  // Release 5 (NO ledger creation row -> MUST stay addedAt: null, addedAtSource: 'unknown'!)
  seedTrack({
    rootId: lrAuthId,
    sourceRootId: srAuthId,
    baseDir: libDir,
    relative: '无账本旧盘/01-老唱片.flac',
    title: '老唱片',
    artists: ['复古乐手'],
    album: '无账本旧盘',
    albumArtist: '复古乐手',
    disc: 1,
    track: 1,
    seedByte: 0x51,
    createdAt: null,
  });

  // Release 6 (UNAUTHORIZED source root -> artwork & lyrics MUST report unauthorized, ZERO path leak!)
  const trUnauth = seedTrack({
    rootId: lrUnauthId,
    sourceRootId: srUnauthId,
    baseDir: unauthLibDir,
    relative: '未授权专辑/01-受限曲.flac',
    title: '受限曲',
    artists: ['受限艺人'],
    album: '未授权专辑',
    albumArtist: '受限艺人',
    disc: 1,
    track: 1,
    seedByte: 0x61,
    createdAt: '2025-01-01T00:00:00.000Z',
  });
  writeFileSync(path.join(unauthLibDir, '未授权专辑/cover.png'), folderCoverPng);
  writeFileSync(path.join(unauthLibDir, '未授权专辑/01-受限曲.lrc'), '[00:00.00]未授权歌词绝不可外泄\n', 'utf8');

  // NOW mutate OLDEST Release 1 (2026-12-01) with override-metadata, observe-metadata rescan, AND replace-asset at 2026-12-20!
  // Genuine `addedAt` MUST stay 2026-12-01 and Release 1 MUST NOT jump into Recent 3!
  db.prepare('INSERT INTO local_catalog_overrides VALUES (?, ?)').run(
    tr1.trackUuid,
    JSON.stringify({ trackId: tr1.trackUuid, revision: '2', fields: { title: '初光', album: '初光', year: '1996' } }),
  );
  ledgerInsert('override-metadata', { trackId: tr1.trackUuid }, { trackId: tr1.trackUuid }, '2026-12-20T18:00:00.000Z');
  ledgerInsert('observe-metadata', { trackId: tr1.trackUuid }, { id: randomUUID(), trackId: tr1.trackUuid }, '2026-12-20T18:05:00.000Z');
  ledgerInsert('replace-asset', { assetId: tr1.assetId }, { id: tr1.assetId }, '2026-12-20T18:10:00.000Z');

  db.close();

  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  const deviceUnbound = randomUUID();

  const family = new FamilyDirectory(dataDir);
  const memberB = family.add('成员乙');
  family.inventory([
    { deviceId: deviceA, deviceEpoch: 1, deviceName: 'ZX706-Owner', revoked: false },
    { deviceId: deviceB, deviceEpoch: 1, deviceName: 'ZX706-MemberB', revoked: false },
  ]);
  family.transfer(deviceB, 1, 0, owner, memberB.id);
  family.confirm(deviceB, 1, family.status(deviceB, 1)!.handoff!);
  // Newly paired device added after migration stays strictly unbound until explicitly assigned a member
  family.inventory([
    { deviceId: deviceA, deviceEpoch: 1, deviceName: 'ZX706-Owner', revoked: false },
    { deviceId: deviceB, deviceEpoch: 1, deviceName: 'ZX706-MemberB', revoked: false },
    { deviceId: deviceUnbound, deviceEpoch: 1, deviceName: 'ZX706-Unbound', revoked: false },
  ]);

  const principals = new Map<string, MobilePrincipal>([
    ['tok-owner', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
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

  // Member-isolated synthetic hearts store (owner vs memberB)
  let currentPreparedMember: string = owner;
  const heartsByMember = new Map<string, Map<string, MousaHeartPlaylistEntry>>([
    [owner, new Map()],
    [memberB.id, new Map()],
  ]);
  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const port = createDesktopMobileOnePort({
    getDataDirectory: () => dataDir,
    prepareMember: async (mId) => {
      currentPreparedMember = mId;
    },
    listHearts: async ({ offset, limit }) => {
      const bucket = [...(heartsByMember.get(currentPreparedMember)?.values() ?? [])];
      return {
        accountDomain: `mousa:${currentPreparedMember}`,
        items: bucket.slice(offset, offset + limit),
        total: bucket.length,
        offset,
        limit,
        hasMore: offset + limit < bucket.length,
        sourceCounts: { local: bucket.length, netease: 0, mobile: 0, roon: 0 },
      };
    },
    toggleHeart: async (req) => {
      const bucket = heartsByMember.get(currentPreparedMember) ?? new Map();
      heartsByMember.set(currentPreparedMember, bucket);
      const recId = req.recordingId ?? `rec:${req.title}`;
      if (!req.liked) {
        bucket.delete(recId);
        return { recordingId: recId, aggregatedLiked: false, activeSources: [] };
      }
      const now = Date.now();
      bucket.set(recId, {
        recording: {
          recordingId: recId,
          workKey: recId,
          title: req.title,
          artists: [...req.artists],
          album: req.album,
          durationMs: req.durationMs,
          versionMarkers: [],
          language: 'zh',
          sources: [{ sourceKind: req.sourceKind, sourceEntityId: req.sourceEntityId, playable: true }],
        },
        sources: [{ sourceKind: req.sourceKind, sourceEntityId: req.sourceEntityId, likedAt: now, firstObservedAt: now }],
        firstObservedAt: now,
        updatedAt: now,
      });
      return { recordingId: recId, aggregatedLiked: true, activeSources: [req.sourceKind] };
    },
    getTrackLoudness: async () => ({ found: false }),
  });

  // Resolve real canonical track IDs from desktop port
  const foundAll = await port.findTracksByIds(
    datasetId,
    [tr1.trackUuid, tr2.trackUuid, starD1T1.trackUuid, starD1T2.trackUuid, starD2T1.trackUuid, starD2T2.trackUuid, tr4.trackUuid, trUnauth.trackUuid],
    new AbortController().signal,
  );
  const trackByUuid = new Map(foundAll.map((x) => [x.localTrackUuid!, x]));
  const ct1 = trackByUuid.get(tr1.trackUuid)!;
  const ct2 = trackByUuid.get(tr2.trackUuid)!;
  const cStar1 = trackByUuid.get(starD1T1.trackUuid)!;
  const ct4 = trackByUuid.get(tr4.trackUuid)!;
  const ctUnauth = trackByUuid.get(trUnauth.trackUuid)!;
  assert.ok(ct1 && ct2 && cStar1 && ct4 && ctUnauth);
  assert.equal(ct1.recordingId, ct2.recordingId, 'Two editions of 初光 share authoritative recordingId');

  // Seed owner heart on 初光 (memberB has 0 hearts!)
  currentPreparedMember = owner;
  await port.setMemberHeart(
    { datasetId, memberId: owner, track: ct1, liked: true, idempotencyKey: randomUUID() },
    new AbortController().signal,
  );

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    coverArtworkResolver: createDesktopOneCoverArtworkResolver(() => dataDir),
    daily35Provider: {
      getIssue: async ({ memberId, timeZone }) => {
        if (memberId === memberB.id) {
          return {
            issueId: 'd35:memberB:2026-12-20',
            accountDomain: `mousa:${memberId}`,
            recommendationDate: '2026-12-20',
            timeZone: timeZone ?? 'Asia/Shanghai',
            revision: 1,
            status: 'ready',
            seedCount: 1,
            targetCount: 35,
            generatedAt: Date.parse('2026-12-20T00:00:00.000Z'),
            tierCounts: { core: 1, adjacent: 0, explore: 0 },
            items: [
              {
                slotIndex: 0,
                slotTier: 'core',
                recording: {
                  recordingId: ct4.recordingId!,
                  workKey: ct4.recordingId!,
                  title: ct4.title,
                  artists: [...ct4.artists],
                  album: ct4.album,
                  durationMs: ct4.durationMs ?? undefined,
                  versionMarkers: [],
                  language: 'zh',
                  sources: [{ sourceKind: 'local', sourceEntityId: ct4.localTrackUuid!, playable: true }],
                },
                recallChannels: ['personal-return'],
                reasonText: '成员乙专属推荐',
                aggregatedLiked: false,
                activeHeartSources: [],
                replacedCount: 0,
              },
            ],
          };
        }
        return {
          issueId: 'd35:owner:2026-12-20',
          accountDomain: `mousa:${memberId}`,
          recommendationDate: '2026-12-20',
          timeZone: timeZone ?? 'Asia/Shanghai',
          revision: 2,
          status: 'ready',
          seedCount: 3,
          targetCount: 35,
          generatedAt: Date.parse('2026-12-20T00:00:00.000Z'),
          tierCounts: { core: 1, adjacent: 0, explore: 0 },
          items: [
            {
              slotIndex: 0,
              slotTier: 'core',
              recording: {
                recordingId: ct1.recordingId!,
                workKey: ct1.recordingId!,
                title: ct1.title,
                artists: [...ct1.artists],
                album: ct1.album,
                durationMs: ct1.durationMs ?? undefined,
                versionMarkers: [],
                language: 'zh',
                sources: [{ sourceKind: 'local', sourceEntityId: ct1.localTrackUuid!, playable: true }],
              },
              recallChannels: ['personal-return'],
              reasonText: '主账号红心私藏推荐',
              aggregatedLiked: true,
              activeHeartSources: ['local'],
              replacedCount: 0,
            },
          ],
        };
      },
    },
    onlineSearchProvider: {
      getStatus: async ({ memberId }) => ({
        enabled: memberId === owner,
        provider: 'netease',
        memberLinked: memberId === owner,
        reason: memberId === owner ? 'ready' : 'not_linked',
        offlineDownloadAllowed: false,
      }),
      search: async ({ memberId, query }) => {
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
        const hit = '初光 · 云端独享'.includes(query);
        return {
          status: { enabled: true, provider: 'netease', memberLinked: true, reason: 'ready', offlineDownloadAllowed: false },
          tracks: hit
            ? [
                {
                  source: 'netease',
                  onlineOnly: true,
                  offlineDownloadAllowed: false,
                  trackId: 'netease:88801',
                  albumId: 'na:88801',
                  recordingId: null,
                  versionId: 'nv:88801',
                  contentRevision: 'nc:88801',
                  title: '初光 · 云端独享',
                  artists: ['云端合成歌手'],
                  album: '云端发行',
                  albumArtist: '云端合成歌手',
                  editionLabel: '网易云在线',
                  durationMs: 205_000,
                  available: true,
                  originalEligible: false,
                  availableSources: ['netease_online'],
                  sameRecordingEditionCount: 1,
                  hearted: false,
                  artwork: {
                    artworkId: null,
                    revision: null,
                    sha256: null,
                    contentType: null,
                    byteLength: null,
                    ownership: 'provider_online',
                    status: 'missing',
                    rightsState: 'online_restricted',
                    cacheableOffline: false,
                  },
                },
              ]
            : [],
          totalTracks: hit ? 1 : 0,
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

  // =========================================================================
  // 0. Capabilities check (keeps contractVersion='one-v1.2.0' + C19 additive flags)
  // =========================================================================
  const cap = (await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', { headers: { Authorization: 'Bearer tok-owner' } })).json();
  assert.equal(cap.contractVersion, 'one-v1.2.0');
  assert.equal(cap.features.homeOverview, true);
  assert.equal(cap.features.albumTracklistPaging, true);
  assert.equal(cap.features.releaseArtworkThumbs, true);
  assert.equal(cap.features.exactEditionLyrics, true);
  assert.equal(cap.features.daily35Readonly, true);
  assert.equal(cap.features.unifiedSearchReadonly, true);
  assert.equal(cap.features.integratedOnlineReadonly, true);

  // =========================================================================
  // 1. Priority ①: Home recent 3 distinct releases, genuine addedAt immutability & member heart isolation
  // =========================================================================
  const home3 = (await httpsRequest(baseUrl, '/mobile/v1/one/home?recentLimit=3', { headers: { Authorization: 'Bearer tok-owner' } })).json();
  assert.equal(home3.recentReleases.items.length, 3);
  // Release 1 (2026-12-01) was edited/rescanned/replaced at 2026-12-20 -> MUST NOT jump ahead of 12-18, 12-15, 12-10!
  assert.deepEqual(
    home3.recentReleases.items.map((r: any) => r.albumId),
    [ct4.albumId, cStar1.albumId, ct2.albumId],
  );
  assert.equal(home3.recentReleases.items[0].addedAt, '2026-12-18T10:00:00.000Z');
  assert.equal(home3.recentReleases.items[0].addedAtSource, 'ledger_create_edition');
  assert.equal(home3.recentReleases.items[1].addedAt, '2026-12-15T10:00:01.000Z');
  assert.equal(home3.recentReleases.items[1].discCount, 2);
  assert.equal(home3.recentReleases.items[1].trackCount, 4);
  assert.equal(home3.recentReleases.items[1].artwork.ownership, 'local_folder');
  assert.equal(home3.recentReleases.items[2].addedAt, '2026-12-10T10:00:00.000Z');
  assert.equal(home3.recentReleases.items[2].hasMultipleEditions, true);
  assert.equal(home3.recentReleases.items[2].releaseEdition, '2024 24bit 重制版');

  // Inspect all releases: verify Release 1 kept 2026-12-01 and Release 5 (no creation ledger) is honestly `unknown`!
  const homeAll = (await httpsRequest(baseUrl, '/mobile/v1/one/home?recentLimit=10', { headers: { Authorization: 'Bearer tok-owner' } })).json();
  const rel1Item = homeAll.recentReleases.items.find((r: any) => r.albumId === ct1.albumId);
  assert.ok(rel1Item);
  assert.equal(rel1Item.addedAt, '2026-12-01T10:00:00.000Z', 'Edit/rescan/replace MUST NOT overwrite addedAt!');
  assert.equal(rel1Item.addedAtSource, 'ledger_create_edition');
  assert.equal(rel1Item.releaseEdition, '1996 日版');
  const noLedgerItem = homeAll.recentReleases.items.find((r: any) => r.title === '无账本旧盘');
  assert.ok(noLedgerItem);
  assert.equal(noLedgerItem.addedAt, null, 'Release without creation ledger MUST NOT fabricate Date.now()!');
  assert.equal(noLedgerItem.addedAtMs, null);
  assert.equal(noLedgerItem.addedAtSource, 'unknown');

  // Owner hearts vs Member B hearts isolation
  assert.equal(home3.hearts.total, 1);
  assert.equal(home3.hearts.items[0].editionCount, 2);
  assert.equal(home3.hearts.items[0].resolutionState, 'edition_selection_required');
  const homeB = (await httpsRequest(baseUrl, '/mobile/v1/one/home?recentLimit=3', { headers: { Authorization: 'Bearer tok-b' } })).json();
  assert.equal(homeB.hearts.total, 0);
  assert.equal(homeB.onlineIntegration.enabled, false);

  // Set Owner heart edition preference to Edition 2 -> Home now resolves to Edition 2!
  const prefRes = await httpsRequest(baseUrl, '/mobile/v1/one/hearts/edition-preference', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-owner', 'Idempotency-Key': randomUUID() },
    body: { recordingId: ct2.recordingId, trackId: ct2.trackId, versionId: ct2.versionId, contentRevision: ct2.contentRevision },
  });
  assert.equal(prefRes.status, 200);
  const homeAfterPref = (await httpsRequest(baseUrl, '/mobile/v1/one/home?recentLimit=3', { headers: { Authorization: 'Bearer tok-owner' } })).json();
  assert.equal(homeAfterPref.hearts.items[0].resolutionState, 'resolved_original');
  assert.equal(homeAfterPref.hearts.items[0].selectedEdition.trackId, ct2.trackId);

  // Album disc/track order pagination (2 per page across CD1 & CD2 -> exact D1T1, D1T2 then D2T1, D2T2!)
  const albP1Res = await httpsRequest(baseUrl, `/mobile/v1/one/albums/${encodeURIComponent(cStar1.albumId!)}?limit=2`, {
    headers: { Authorization: 'Bearer tok-owner' },
  });
  assert.equal(albP1Res.status, 200);
  const albP1 = albP1Res.json();
  assert.deepEqual(
    albP1.tracks.map((tr: any) => `${tr.discNumber}-${tr.trackNumber}:${tr.title}`),
    ['1-1:星夜序曲', '1-2:星夜第二曲'],
  );
  assert.equal(albP1.pagination.total, 4);
  assert.equal(albP1.pagination.hasMore, true);
  assert.equal(albP1.tracks[0].lyricsSummary.status, 'missing', 'Symlink-escape .lrc MUST be rejected as missing!');

  const albP2 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/albums/${encodeURIComponent(cStar1.albumId!)}?limit=2&cursor=${encodeURIComponent(albP1.pagination.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.deepEqual(
    albP2.tracks.map((tr: any) => `${tr.discNumber}-${tr.trackNumber}:${tr.title}`),
    ['2-1:拂晓序章', '2-2:晨光尾声'],
  );
  assert.equal(albP2.pagination.hasMore, false);

  // Album detail for Release 1 exposes both editions sharing recordingId & availableSources
  const albEd1 = (await httpsRequest(baseUrl, `/mobile/v1/one/albums/${encodeURIComponent(ct1.albumId!)}`, {
    headers: { Authorization: 'Bearer tok-owner' },
  })).json();
  assert.equal(albEd1.tracks.length, 1);
  assert.equal(albEd1.tracks[0].sameRecordingEditionCount, 2);
  assert.deepEqual(albEd1.tracks[0].availableSources, ['local_original']);
  assert.equal(albEd1.tracks[0].lyricsSummary.status, 'available');
  assert.equal(albEd1.tracks[0].lyricsSummary.synced, true);

  // =========================================================================
  // 2. Priority ②: Small cover artwork (binary + ETag 304 + mismatch 409 + unauthorized 403 + batch) & Exact-edition Lyrics
  // =========================================================================
  const art1Res = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/artwork/${encodeURIComponent(ct1.artworkId!)}?size=256&trackId=${encodeURIComponent(ct1.trackId)}&versionId=${encodeURIComponent(ct1.versionId)}&contentRevision=${encodeURIComponent(ct1.contentRevision)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(art1Res.status, 200);
  assert.equal(art1Res.headers['x-mousa-artwork-sha256'], rel1.artworkSha);
  assert.equal(art1Res.headers['x-mousa-artwork-ownership'], 'local_library_selection');

  const art2Res = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/artwork/${encodeURIComponent(ct2.artworkId!)}?size=256`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(art2Res.status, 200);
  assert.notEqual(art1Res.headers['x-mousa-artwork-sha256'], art2Res.headers['x-mousa-artwork-sha256'], 'Two editions MUST return distinct cover bytes!');

  // ETag 304
  const art1304 = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/artwork/${encodeURIComponent(ct1.artworkId!)}?size=256`,
    { headers: { Authorization: 'Bearer tok-owner', 'If-None-Match': String(art1Res.headers['etag']) } },
  );
  assert.equal(art1304.status, 304);
  assert.equal(art1304.raw.byteLength, 0);

  // Version mismatch on artwork -> 409 CONTENT_REVISION_MISMATCH
  const artMismatch = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/artwork/${encodeURIComponent(ct1.artworkId!)}?trackId=${encodeURIComponent(ct1.trackId)}&versionId=lv:stale`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(artMismatch.status, 409);
  assert.equal(artMismatch.json().code, 'CONTENT_REVISION_MISMATCH');

  // Folder cover binary for 星夜双碟
  const folderArtId = albP1.album.artwork.artworkId;
  assert.ok(folderArtId && folderArtId.startsWith(`awf:${datasetId}:`));
  const folderArtRes = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/artwork/${encodeURIComponent(folderArtId)}?size=160&albumId=${encodeURIComponent(cStar1.albumId!)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(folderArtRes.status, 200);
  assert.equal(folderArtRes.headers['x-mousa-artwork-ownership'], 'local_folder');

  // Unauthorized root artwork -> 403 ARTWORK_UNAUTHORIZED, zero path leak!
  const unauthArtRes = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/artwork/awf:fake?trackId=${encodeURIComponent(ctUnauth.trackId)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(unauthArtRes.status, 403);
  assert.equal(unauthArtRes.json().code, 'ARTWORK_UNAUTHORIZED');
  assert.ok(!unauthArtRes.raw.toString('utf8').includes(unauthLibDir), 'Must NEVER leak filesystem paths!');

  // Batch artwork metadata (1 call covers 5 mixed items!)
  const artBatch = (await httpsRequest(baseUrl, '/mobile/v1/one/artwork/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-owner' },
    body: {
      albumIds: [cStar1.albumId!, ct4.albumId!],
      tracks: [
        { trackId: ct1.trackId, versionId: ct1.versionId, contentRevision: ct1.contentRevision },
        { trackId: ct1.trackId, versionId: 'lv:wrong' },
        { trackId: ctUnauth.trackId },
      ],
    },
  })).json();
  assert.equal(artBatch.items.length, 5);
  assert.equal(artBatch.items[0].artwork.status, 'available');
  assert.equal(artBatch.items[0].artwork.ownership, 'local_folder');
  assert.equal(artBatch.items[1].artwork.status, 'missing');
  assert.equal(artBatch.items[2].artwork.status, 'available');
  assert.equal(artBatch.items[2].artwork.ownership, 'local_library_selection');
  assert.equal(artBatch.items[3].artwork.status, 'edition_mismatch');
  assert.equal(artBatch.items[4].artwork.status, 'unauthorized');
  assert.equal(artBatch.items[4].artwork.rightsState, 'root_unauthorized');

  // Exact-edition lyrics: timed LRC (with [offset:500]), plain text (NO fake timestamps), missing, symlink-blocked, unauthorized, ETag 304, mismatch 409
  const lyr1 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(ct1.trackId)}/lyrics?versionId=${encodeURIComponent(ct1.versionId)}&contentRevision=${encodeURIComponent(ct1.contentRevision)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(lyr1.status, 'available');
  assert.equal(lyr1.synced, true);
  assert.equal(lyr1.format, 'lrc');
  assert.equal(lyr1.ownership, 'local_sidecar');
  assert.equal(lyr1.rightsState, 'authorized_local');
  assert.equal(lyr1.cacheableOffline, true);
  assert.equal(lyr1.lines.length, 2);
  assert.equal(lyr1.lines[0].startMs, 1500, '[00:01.00] + [offset:500] = 1500ms');

  const lyr1304 = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(ct1.trackId)}/lyrics?versionId=${encodeURIComponent(ct1.versionId)}`,
    { headers: { Authorization: 'Bearer tok-owner', 'If-None-Match': `"${lyr1.revision}"` } },
  );
  assert.equal(lyr1304.status, 304);

  const lyr1Mismatch = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(ct1.trackId)}/lyrics?contentRevision=lc:wrong`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(lyr1Mismatch.status, 409);
  assert.equal(lyr1Mismatch.json().code, 'CONTENT_REVISION_MISMATCH');

  const lyr2 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(ct2.trackId)}/lyrics`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(lyr2.status, 'available');
  assert.equal(lyr2.synced, false);
  assert.equal(lyr2.format, 'plain');
  assert.equal(lyr2.lines[0].startMs, null, 'Plain lyrics MUST NEVER fabricate timestamps!');
  assert.equal(lyr2.lines[0].text, '纯文本第一行');

  // Symlink escape MUST be blocked!
  const lyrSymlink = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(cStar1.trackId)}/lyrics`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(lyrSymlink.status, 'missing');
  assert.equal(lyrSymlink.lines.length, 0);

  // Unauthorized root lyrics -> honest status: 'unauthorized', cacheableOffline: false!
  const lyrUnauth = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/tracks/${encodeURIComponent(ctUnauth.trackId)}/lyrics`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(lyrUnauth.status, 'unauthorized');
  assert.equal(lyrUnauth.rightsState, 'root_unauthorized');
  assert.equal(lyrUnauth.cacheableOffline, false);
  assert.equal(lyrUnauth.rawText, null);

  // Batch lyrics metadata (lightweight — NO lines / rawText!)
  const lyrBatch = (await httpsRequest(baseUrl, '/mobile/v1/one/lyrics/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-owner' },
    body: {
      tracks: [
        { trackId: ct1.trackId, versionId: ct1.versionId, contentRevision: ct1.contentRevision },
        { trackId: ct2.trackId, versionId: ct2.versionId },
        { trackId: ct4.trackId },
        { trackId: ctUnauth.trackId },
        { trackId: ct1.trackId, versionId: 'lv:stale' },
      ],
    },
  })).json();
  assert.equal(lyrBatch.items.length, 5);
  assert.equal(lyrBatch.items[0].status, 'available');
  assert.equal(lyrBatch.items[0].revision, lyr1.revision);
  assert.equal('lines' in lyrBatch.items[0], false, 'Batch metadata MUST NOT bloat payload with full lines!');
  assert.equal(lyrBatch.items[1].format, 'plain');
  assert.equal(lyrBatch.items[2].status, 'missing');
  assert.equal(lyrBatch.items[3].status, 'unauthorized');
  assert.equal(lyrBatch.items[4].status, 'edition_mismatch');

  // =========================================================================
  // 3. Priority ③: Read-Only Member-Isolated Daily 35 & Unified Search + Catalog Delta addedAt
  // =========================================================================
  const d35Owner = (await httpsRequest(baseUrl, '/mobile/v1/one/daily35', { headers: { Authorization: 'Bearer tok-owner' } })).json();
  assert.equal(d35Owner.available, true);
  assert.equal(d35Owner.readonly, true);
  assert.equal(d35Owner.issueId, 'd35:owner:2026-12-20');
  assert.equal(d35Owner.items[0].selectedEdition.trackId, ct2.trackId, 'Daily 35 honors member heart edition preference!');

  const d35B = (await httpsRequest(baseUrl, '/mobile/v1/one/daily35', { headers: { Authorization: 'Bearer tok-b' } })).json();
  assert.equal(d35B.available, true);
  assert.equal(d35B.issueId, 'd35:memberB:2026-12-20', 'Member B sees strictly B-scoped Daily 35!');
  assert.equal(d35B.items[0].title, '初雪');

  // Unified search: albumArtist priority + guest trackArtist searchable + online-only tagged + unlinked member graceful fallback
  const searchOwner = (await httpsRequest(baseUrl, `/mobile/v1/one/search?q=${encodeURIComponent('初光')}`, {
    headers: { Authorization: 'Bearer tok-owner' },
  })).json();
  assert.equal(searchOwner.readonly, true);
  assert.equal(searchOwner.onlineStatus.enabled, true);
  assert.equal(searchOwner.tracks.items.filter((t: any) => t.source === 'local').length, 2);
  const onlineTrack = searchOwner.tracks.items.find((t: any) => t.source === 'netease');
  assert.ok(onlineTrack);
  assert.equal(onlineTrack.onlineOnly, true);
  assert.equal(onlineTrack.originalEligible, false);
  assert.equal(onlineTrack.offlineDownloadAllowed, false);
  assert.deepEqual(onlineTrack.availableSources, ['netease_online']);

  // Member B (unlinked online) still gets local results with honest onlineStatus.enabled=false!
  const searchB = (await httpsRequest(baseUrl, `/mobile/v1/one/search?q=${encodeURIComponent('初光')}`, {
    headers: { Authorization: 'Bearer tok-b' },
  })).json();
  assert.equal(searchB.onlineStatus.enabled, false);
  assert.equal(searchB.onlineStatus.reason, 'not_linked');
  assert.equal(searchB.tracks.items.length, 2);

  // Guest track artist searchable AND album_artist ranked ahead of track_artist
  const searchGuest = (await httpsRequest(baseUrl, `/mobile/v1/one/search?q=${encodeURIComponent('提琴')}&scope=local`, {
    headers: { Authorization: 'Bearer tok-owner' },
  })).json();
  assert.equal(searchGuest.artists.items.length, 1);
  assert.equal(searchGuest.artists[0]?.matchRole ?? searchGuest.artists.items[0].matchRole, 'track_artist');
  const searchBand = (await httpsRequest(baseUrl, `/mobile/v1/one/search?q=${encodeURIComponent('夜航')}&scope=local`, {
    headers: { Authorization: 'Bearer tok-owner' },
  })).json();
  assert.equal(searchBand.artists.items[0].name, '夜航乐队');
  assert.equal(searchBand.artists.items[0].matchRole, 'album_artist');
  assert.equal(searchBand.artists.items[1].name, '夜航主唱');
  assert.equal(searchBand.artists.items[1].matchRole, 'track_artist');

  // Verify catalog/delta also surfaces genuine addedAt + discNumber/trackNumber/releaseEdition
  const deltaRes = (await httpsRequest(baseUrl, '/mobile/v1/one/catalog/delta?limit=50', {
    headers: { Authorization: 'Bearer tok-owner' },
  })).json();
  const deltaTr1 = deltaRes.upserts.find((u: any) => u.trackId === ct1.trackId);
  assert.ok(deltaTr1);
  assert.equal(deltaTr1.addedAt, '2026-12-01T10:00:00.000Z');
  assert.equal(deltaTr1.addedAtSource, 'ledger_create_edition');
  assert.equal(deltaTr1.discNumber, 1);
  assert.equal(deltaTr1.trackNumber, 1);
  assert.equal(deltaTr1.releaseEdition, '1996 日版');

  // =========================================================================
  // 4. Boundary checks: Search cursor pagination, Album 404, Artwork 404, Batch > 100 -> 400, Mid-page Album mutation -> 409
  // =========================================================================
  // 4a. Search bounded pagination (limit=1 across 2 local matches of 初光) + stale cursor -> 409
  const sP1 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('初光')}&scope=local&types=tracks&limit=1`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(sP1.tracks.items.length, 1);
  assert.equal(sP1.tracks.total, 2);
  assert.equal(sP1.tracks.hasMore, true);
  assert.ok(sP1.tracks.nextCursor);

  const sP2 = (await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('初光')}&scope=local&types=tracks&limit=1&cursor=${encodeURIComponent(sP1.tracks.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  )).json();
  assert.equal(sP2.tracks.items.length, 1);
  assert.notEqual(sP2.tracks.items[0].trackId, sP1.tracks.items[0].trackId);
  assert.equal(sP2.tracks.hasMore, false);

  // Tampered / mismatched query search cursor -> 409 CATALOG_CURSOR_EXPIRED
  const sStale = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/search?q=${encodeURIComponent('星夜')}&scope=local&types=tracks&limit=1&cursor=${encodeURIComponent(sP1.tracks.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(sStale.status, 409);
  assert.equal(sStale.json().code, 'CATALOG_CURSOR_EXPIRED');

  // 4b. Non-existent album -> 404 ALBUM_NOT_FOUND; non-existent artwork -> 404 ARTWORK_NOT_FOUND
  const alb404 = await httpsRequest(baseUrl, '/mobile/v1/one/albums/alb:does-not-exist', {
    headers: { Authorization: 'Bearer tok-owner' },
  });
  assert.equal(alb404.status, 404);
  assert.equal(alb404.json().code, 'ALBUM_NOT_FOUND');

  const art404 = await httpsRequest(baseUrl, '/mobile/v1/one/artwork/aws:missing-id', {
    headers: { Authorization: 'Bearer tok-owner' },
  });
  assert.equal(art404.status, 404);
  assert.equal(art404.json().code, 'ARTWORK_NOT_FOUND');

  // 4c. Batch > 100 rejected with 400 INVALID_REQUEST
  const tooManyLyrics = await httpsRequest(baseUrl, '/mobile/v1/one/lyrics/batch', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-owner' },
    body: { tracks: Array.from({ length: 101 }, (_, i) => ({ trackId: `lt:${i}` })) },
  });
  assert.equal(tooManyLyrics.status, 400);
  assert.equal(tooManyLyrics.json().code, 'INVALID_REQUEST');

  // 4d. Mid-page album catalog mutation invalidates album page cursor -> 409 CATALOG_CURSOR_EXPIRED
  const dbMut = new DatabaseSync(collectionDbPath);
  const extraAssetId = randomUUID();
  const extraTrackUuid = randomUUID();
  const extraRel = '星夜双碟/CD2/03-加演曲.flac';
  const extraAbs = path.join(libDir, extraRel);
  const extraBytes = makeSyntheticFlac(65_536, 0x35, { sampleRateHz: 44100, bitsPerSample: 16, channels: 2, totalFrames: 44100 * 60 });
  writeFileSync(extraAbs, extraBytes);
  const extraSha = createHash('sha256').update(extraBytes).digest('hex');
  dbMut.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(
    extraAssetId,
    lrAuthId,
    srAuthId,
    extraRel,
    extraSha,
    JSON.stringify({
      id: extraAssetId,
      libraryRootId: lrAuthId,
      sourceRootId: srAuthId,
      rootRevision: '1',
      fileRevision: '1',
      locationRevision: '1',
      sampleFrames: String(44100 * 60),
      timebaseHz: 44100,
      audio: { container: 'FLAC', codec: 'FLAC', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, lossless: true, durationSeconds: 60 },
    }),
  );
  dbMut.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(
    extraTrackUuid,
    extraAssetId,
    JSON.stringify({ id: extraTrackUuid, assetId: extraAssetId, selectionRevision: '1', segment: null }),
  );
  dbMut.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(
    randomUUID(),
    extraTrackUuid,
    JSON.stringify({
      id: randomUUID(),
      trackId: extraTrackUuid,
      revision: '1',
      source: 'scan',
      parserVersion: '1',
      fields: {
        title: '加演曲',
        artists: ['星夜合奏团'],
        album: '星夜双碟',
        albumArtist: '星夜合奏团',
        disc: '2',
        track: '3',
        year: '2025',
      },
    }),
  );
  dbMut.prepare('INSERT INTO local_catalog_ledger VALUES (?, ?, ?, ?, ?, ?)').run(
    randomUUID(),
    createHash('sha256').update(`mut:${extraTrackUuid}`).digest('hex'),
    'create-track',
    JSON.stringify({ assetId: extraAssetId }),
    JSON.stringify({ id: extraTrackUuid, assetId: extraAssetId }),
    '2026-12-20T19:00:00.000Z',
  );
  dbMut.close();

  const albStaleRes = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/albums/${encodeURIComponent(cStar1.albumId!)}?limit=2&cursor=${encodeURIComponent(albP1.pagination.nextCursor)}`,
    { headers: { Authorization: 'Bearer tok-owner' } },
  );
  assert.equal(albStaleRes.status, 409);
  assert.equal(albStaleRes.json().code, 'CATALOG_CURSOR_EXPIRED');

  // 4e. Unbound device stays 200 member.bound=false on /capabilities and 403 FORBIDDEN_UNBOUND on all C19 data endpoints
  const capUnbound = await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-unbound' },
  });
  assert.equal(capUnbound.status, 200);
  assert.equal(capUnbound.json().member.bound, false);
  for (const route of [
    '/mobile/v1/one/home',
    `/mobile/v1/one/albums/${encodeURIComponent(ct1.albumId!)}`,
    `/mobile/v1/one/artwork/${encodeURIComponent(ct1.artworkId!)}`,
    `/mobile/v1/one/tracks/${encodeURIComponent(ct1.trackId)}/lyrics`,
    '/mobile/v1/one/daily35',
    '/mobile/v1/one/search?q=初光',
  ]) {
    const res = await httpsRequest(baseUrl, route, { headers: { Authorization: 'Bearer tok-unbound' } });
    assert.equal(res.status, 403, `${route} MUST reject unbound device with 403`);
    assert.equal(res.json().code, 'FORBIDDEN_UNBOUND');
  }
});
