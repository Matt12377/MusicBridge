import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import test from 'node:test';
import {
  MOBILE_ONE_BATCH4_CONTRACT_VERSION,
  MOBILE_ONE_CONTRACT_VERSION,
  MOBILE_ONE_LIMITS,
} from '@music-bridge/contracts';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { renderOneDeterministicPng } from '../../../packages/bridge-core/src/mobile/one-batch4-assets.js';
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

function assertValidPng(buf: Buffer): void {
  assert.ok(buf.byteLength > 32 && buf.byteLength <= MOBILE_ONE_LIMITS.maxCoverAssetBytes);
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

test('MO-10/11/12 Batch 4 全链路：封面四规则与版本化小图、复用 media-planner 送录草稿（《十二月的夜晚》/20-12-20 溢出/缺源）、实体带架实录不可变与多版 J-Card 缩图', async (t) => {
  const workDir = createTempDir('mb-one-batch4-');
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const dataDir = path.join(workDir, 'data');
  mkdirSync(dataDir, { recursive: true });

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
  family.contact(deviceOneA, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));
  family.contact(deviceOneB, 1, new Map([['model', 'Sony/NW-ZX706'], ['clientKind', 'mousa_one']]));

  const tokens = new Map<string, MobilePrincipal>([
    ['tok-a', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneA, deviceEpoch: 1, generation: 1, accessTokenHash: 'ha', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    ['tok-b', { serverId, datasetId, accountDomain: `local:${datasetId}`, deviceId: deviceOneB, deviceEpoch: 1, generation: 1, accessTokenHash: 'hb', accessExpiresAt: new Date(Date.now() + 3600_000).toISOString() }],
  ]);

  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(tok) {
      const p = tokens.get(tok);
      if (!p) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return p;
    },
    async assertCurrent() {},
  };

  const makeLocalTrack = (id: string, ver: string, rev: string, title: string, durationMs: number): MobileOneCatalogTrackRecord => ({
    datasetId,
    source: 'local',
    trackId: id,
    localTrackUuid: id,
    sourceItemId: id,
    assetId: `asset:${id}`,
    recordingId: `rec:${id}`,
    versionId: ver,
    contentRevision: rev,
    fileRevision: `fr:${rev}`,
    title,
    artists: ['夜航乐队'],
    album: '十二月的夜晚',
    albumArtist: '夜航乐队',
    editionLabel: '16-bit/44.1kHz FLAC',
    durationMs,
    audio: { container: 'flac', codec: 'flac', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 900, lossless: true, totalFrames: Math.round(durationMs * 44.1) },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: null,
    relativePath: null,
    available: true,
  });

  const catalog = new Map<string, MobileOneCatalogTrackRecord>();

  // 12 tracks for 《十二月的夜晚》: 6 * 270,000 ms + 5 * 280,000 ms + 279,000 ms = 3,299,000 ms (54:59)
  const decemberTrackInputs: Array<{ trackId: string; versionId: string; contentRevision: string; title: string; artists: string[]; durationMs: number }> = [];
  for (let i = 1; i <= 12; i++) {
    const id = `local:dec-${String(i).padStart(2, '0')}`;
    const ver = `lv:${String(i).padStart(2, '0')}`;
    const rev = `lc:${String(i).padStart(2, '0')}`;
    const dur = i <= 6 ? 270_000 : i <= 11 ? 280_000 : 279_000;
    const title = `十二月第 ${i} 曲`;
    catalog.set(id, makeLocalTrack(id, ver, rev, title, dur));
    decemberTrackInputs.push({ trackId: id, versionId: ver, contentRevision: rev, title, artists: ['夜航乐队'], durationMs: dur });
  }

  // 3 long tracks for 20m / 12m / 20m C60 overflow test
  catalog.set('local:long-1', makeLocalTrack('local:long-1', 'lv:l1', 'lc:l1', '第一乐章 20m', 1_200_000));
  catalog.set('local:long-2', makeLocalTrack('local:long-2', 'lv:l2', 'lc:l2', '第二乐章 12m', 720_000));
  catalog.set('local:long-3', makeLocalTrack('local:long-3', 'lv:l3', 'lc:l3', '第三乐章 20m', 1_200_000));

  // Online-only Netease track
  catalog.set('netease:ne-1', {
    datasetId,
    source: 'netease',
    trackId: 'netease:ne-1',
    localTrackUuid: null,
    sourceItemId: 'ne-1',
    assetId: null,
    recordingId: 'rec:ne-1',
    versionId: 'nv:1',
    contentRevision: 'nc:1',
    fileRevision: null,
    title: '在线限定曲',
    artists: ['云端歌手'],
    album: '仅在线',
    albumArtist: '云端歌手',
    editionLabel: 'Netease',
    durationMs: 210_000,
    audio: { container: 'mp3', codec: 'mp3', sampleRateHz: 44100, bitsPerSample: 16, channels: 2, bitrateKbps: 320, lossless: false, totalFrames: null },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: null,
    relativePath: null,
    available: true,
  });

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib:4'; },
    async findTracksByIds(_ds, ids) { return ids.map((id) => catalog.get(id)).filter((x): x is MobileOneCatalogTrackRecord => Boolean(x)); },
    async findTracksByTitle() { return [...catalog.values()]; },
    async findTracksByRecordingIds() { return new Map(); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'r', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
  };

  const store = new OneSyncStore(path.join(dataDir, 'one-sync.sqlite'));
  t.after(() => store.close());

  const coverArt1 = renderOneDeterministicPng({
    width: 96,
    height: 96,
    paletteHex: ['#1A365D', '#ED8936', '#FAF089'],
    variant: 'cover',
    seed: 'batch4:art:1',
  });
  const coverArt2 = renderOneDeterministicPng({
    width: 104,
    height: 104,
    paletteHex: ['#22543D', '#38B2AC', '#FBD38D'],
    variant: 'cover',
    seed: 'batch4:art:2',
  });

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    coverArtworkResolver: async ({ artworkId }) => {
      if (artworkId === 'art:1') return { contentType: 'image/png', bytes: coverArt1.bytes, sha256: coverArt1.sha256 };
      if (artworkId === 'art:2') return { contentType: 'image/png', bytes: coverArt2.bytes, sha256: coverArt2.sha256 };
      return null;
    },
    assertCurrent() {},
  });

  const server = createMobileHttpsServer({
    tls: generateSelfSignedCert(workDir),
    host: '127.0.0.1',
    port: 0,
    backend: {
      async dispatch() {
        return { status: 404, headers: [['Content-Type', 'application/json']], body: Buffer.from('{}') };
      },
    },
    mousaOne: oneBackend,
  });
  const listening = await server.start();
  t.after(async () => { await server.close(); });
  const baseUrl = listening.baseUrl;

  // 1. Capabilities stays on 'one-v1.2.0' for One 0.9.5 compatibility while advertising one-v1.4.0 & Batch 4 features
  const cap = (await httpsRequest(baseUrl, '/mobile/v1/one/capabilities', {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(cap.contractVersion, MOBILE_ONE_CONTRACT_VERSION);
  assert.ok(cap.supportedContractVersions.includes(MOBILE_ONE_BATCH4_CONTRACT_VERSION));
  assert.equal(cap.features.recordingDrafts, true);
  assert.equal(cap.features.coverDesigns, true);
  assert.equal(cap.features.physicalTapes, true);

  // 2. MO-10 Cover Designs: 4-rule auto resolution + custom PNG + immutable v1->v2 versioning + binary asset endpoints
  const cSingle = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `cv-1-${randomUUID()}` },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:1',
      strategy: 'auto',
      primaryTitle: '单专原图',
      spineText: 'MIX 01',
      sourceAlbums: [{ albumId: 'alb:1', albumArtist: '合成艺人甲', artworkId: 'art:1' }],
    },
  })).json();
  assert.equal(cSingle.contractVersion, MOBILE_ONE_BATCH4_CONTRACT_VERSION);
  assert.equal(cSingle.design.strategy, 'original_artwork');
  assert.equal(cSingle.design.designVersion, 1);

  const cArtist = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `cv-2-${randomUUID()}` },
    body: {
      targetKind: 'playlist',
      targetId: 'pl:wf',
      strategy: 'auto',
      primaryTitle: '晚风合集',
      spineText: 'MIX 02',
      sourceAlbums: [
        { albumId: 'alb:1', albumArtist: '合成艺人甲', artworkId: 'art:1' },
        { albumId: 'alb:2', albumArtist: '合成艺人甲', artworkId: 'art:2' },
      ],
    },
  })).json();
  assert.equal(cArtist.design.strategy, 'artist_collection');
  assert.ok(cArtist.design.primaryTitle.includes('作品选'));

  const cMulti = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `cv-3-${randomUUID()}` },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:dec',
      strategy: 'auto',
      primaryTitle: '十二月的夜晚',
      spineText: 'MIX 06 · 十二月的夜晚',
      paletteHex: ['#D96B27', '#C23B22', '#1B7F79', '#28587B'],
      sourceAlbums: [
        { albumId: 'alb:1', albumArtist: '艺人甲', artworkId: 'art:1' },
        { albumId: 'alb:2', albumArtist: '艺人乙', artworkId: 'art:2' },
      ],
    },
  })).json();
  assert.equal(cMulti.design.strategy, 'multi_artist_palette');

  const cTypo = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `cv-4-${randomUUID()}` },
    body: {
      targetKind: 'recording_draft',
      targetId: 'dr:no-art',
      strategy: 'auto',
      primaryTitle: '无图排版',
      spineText: 'TYPO 01',
      sourceAlbums: [],
    },
  })).json();
  assert.equal(cTypo.design.strategy, 'typography');

  // Update same designId with custom valid PNG -> designVersion = 2 without overwriting v1!
  const customPng = renderOneDeterministicPng({
    width: 64,
    height: 64,
    paletteHex: ['#112233', '#CC5500'],
    variant: 'cover',
    seed: 'custom-v2',
  });
  const cV2 = (await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `cv-5-${randomUUID()}` },
    body: {
      designId: cMulti.design.designId,
      targetKind: 'tape_session',
      targetId: 'ts:dec',
      strategy: 'custom_image',
      primaryTitle: '十二月的夜晚 v2',
      spineText: 'MIX 06 · v2',
      customImageBase64: Buffer.from(customPng.bytes).toString('base64'),
    },
  })).json();
  assert.equal(cV2.design.designId, cMulti.design.designId);
  assert.equal(cV2.design.designVersion, 2);
  assert.equal(cV2.design.strategy, 'custom_image');

  // Invalid custom image magic -> 400
  const badCustom = await httpsRequest(baseUrl, '/mobile/v1/one/covers/designs', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `cv-bad-${randomUUID()}` },
    body: {
      targetKind: 'tape_session',
      targetId: 'ts:dec',
      strategy: 'custom_image',
      primaryTitle: '坏图',
      spineText: 'BAD',
      customImageBase64: Buffer.from('NOT_A_PNG_OR_JPEG').toString('base64'),
    },
  });
  assert.equal(badCustom.status, 400);

  // Fetch cover v1, cover v2, spine, label as real PNG binary assets
  const assetV1 = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/covers/designs/${encodeURIComponent(cMulti.design.designId)}/asset?variant=cover&version=1`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(assetV1.status, 200);
  assert.equal(assetV1.headers['content-type'], 'image/png');
  assert.equal(assetV1.headers['x-mousa-design-version'], '1');
  assertValidPng(assetV1.raw);

  const assetV2 = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/covers/designs/${encodeURIComponent(cMulti.design.designId)}/asset?variant=cover&version=2`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(assetV2.status, 200);
  assert.equal(assetV2.headers['x-mousa-design-version'], '2');
  assertValidPng(assetV2.raw);
  assert.notEqual(assetV1.headers['etag'], assetV2.headers['etag']);

  const assetSpine = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/covers/designs/${encodeURIComponent(cMulti.design.designId)}/asset?variant=spine`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(assetSpine.status, 200);
  assert.equal(assetSpine.headers['x-mousa-asset-variant'], 'spine');
  assertValidPng(assetSpine.raw);

  const assetLabel = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/covers/designs/${encodeURIComponent(cMulti.design.designId)}/asset?variant=label`,
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(assetLabel.status, 200);
  assert.equal(assetLabel.headers['x-mousa-asset-variant'], 'label');
  assertValidPng(assetLabel.raw);

  // Member B cannot access Member A's cover asset
  const bCover = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/covers/designs/${encodeURIComponent(cMulti.design.designId)}/asset?variant=cover`,
    { headers: { Authorization: 'Bearer tok-b' } },
  );
  assert.equal(bCover.status, 404);
  assert.equal(bCover.json().code, 'COVER_DESIGN_NOT_FOUND');

  // 3. MO-11 Recording Drafts (reusing media-planner.ts): 《十二月的夜晚》 12 tracks -> C60 exact fit, executionStarted: false
  const decKey = `dr-dec-${randomUUID()}`;
  const decBody = {
    mode: 'submit_for_recording',
    title: '十二月的夜晚',
    sourcePlaylistId: 'pl:december-night',
    sourcePlaylistRevision: 'pr:1',
    coverDesignId: cMulti.design.designId,
    format: 'cassette',
    tapeLengthMinutes: 60,
    defaultGapMs: 2_000,
    leadInMs: 0,
    tailMs: 0,
    tracks: decemberTrackInputs,
  };
  const decRes1 = await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': decKey },
    body: decBody,
  });
  assert.equal(decRes1.status, 200);
  const decDraft = decRes1.json().draft;
  assert.equal(decRes1.json().replayed, false);
  assert.equal(decDraft.status, 'submitted_pending_mac');
  assert.equal(decDraft.executionStarted, false);
  assert.equal(decDraft.plan.fit, 'fits');
  assert.equal(decDraft.plan.splitAfter, 6);
  assert.equal(decDraft.plan.sides.length, 2);
  assert.deepEqual(decDraft.plan.sides[0].trackPositions, [1, 2, 3, 4, 5, 6]);
  assert.equal(decDraft.plan.sides[0].totalDurationMs, 1_630_000); // 27:10
  assert.equal(decDraft.plan.sides[0].overflowMs, 0);
  assert.deepEqual(decDraft.plan.sides[1].trackPositions, [7, 8, 9, 10, 11, 12]);
  assert.equal(decDraft.plan.sides[1].totalDurationMs, 1_689_000); // 28:09
  assert.equal(decDraft.plan.sides[1].overflowMs, 0);

  // Idempotent retry creates ONLY ONE draft!
  const decRes2 = await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': decKey },
    body: decBody,
  });
  assert.equal(decRes2.status, 200);
  assert.equal(decRes2.json().replayed, true);
  assert.equal(decRes2.json().draft.draftId, decDraft.draftId);

  const draftsList1 = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(draftsList1.items.length, 1);

  // 20m / 12m / 20m on C60: submit_for_recording -> 409 DRAFT_OVERFLOW (recommends C90), save_draft -> 200 overflow
  const overflowTracks = [
    { trackId: 'local:long-1', versionId: 'lv:l1', contentRevision: 'lc:l1' },
    { trackId: 'local:long-2', versionId: 'lv:l2', contentRevision: 'lc:l2' },
    { trackId: 'local:long-3', versionId: 'lv:l3', contentRevision: 'lc:l3' },
  ];
  const ovSubmit = await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ov-sub-${randomUUID()}` },
    body: {
      mode: 'submit_for_recording',
      title: '长曲溢出提交',
      format: 'cassette',
      tapeLengthMinutes: 60,
      defaultGapMs: 2_000,
      tracks: overflowTracks,
    },
  });
  assert.equal(ovSubmit.status, 409);
  assert.equal(ovSubmit.json().code, 'DRAFT_OVERFLOW');
  assert.equal(ovSubmit.json().detail.recommendedTapeLengthMinutes, 90);

  const ovSave = await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `ov-sav-${randomUUID()}` },
    body: {
      mode: 'save_draft',
      title: '长曲溢出草稿',
      format: 'cassette',
      tapeLengthMinutes: 60,
      defaultGapMs: 2_000,
      tracks: overflowTracks,
    },
  });
  assert.equal(ovSave.status, 200);
  assert.equal(ovSave.json().draft.status, 'draft_saved');
  assert.equal(ovSave.json().draft.plan.fit, 'overflow');
  assert.equal(ovSave.json().draft.plan.recommendedTapeLengthMinutes, 90);
  assert.equal(ovSave.json().draft.executionStarted, false);

  // Missing / online-only / version-mismatch sources -> explicit issues, NEVER silent substitution
  const badSrcRes = await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-a', 'Idempotency-Key': `bad-src-${randomUUID()}` },
    body: {
      mode: 'submit_for_recording',
      title: '缺源校验单',
      format: 'cassette',
      tapeLengthMinutes: 60,
      tracks: [
        { trackId: 'local:dec-01', versionId: 'lv:01', contentRevision: 'lc:01' },
        { trackId: 'netease:ne-1', versionId: 'nv:1', contentRevision: 'nc:1' },
        { trackId: 'local:dec-02', versionId: 'lv:STALE', contentRevision: 'lc:02' },
        { trackId: 'local:deleted-99', versionId: 'lv:99', contentRevision: 'lc:99', title: '已删原件', durationMs: 200_000 },
      ],
    },
  });
  assert.equal(badSrcRes.status, 200);
  const badSrc = badSrcRes.json().draft;
  assert.equal(badSrc.status, 'needs_replan');
  assert.equal(badSrc.plan.fit, 'incomplete_sources');
  assert.equal(badSrc.executionStarted, false);
  const reasons = badSrc.plan.issues.map((x: any) => x.reason);
  assert.ok(reasons.includes('online_only'));
  assert.ok(reasons.includes('version_mismatch'));
  assert.ok(reasons.includes('source_unavailable'));

  // Member B isolation on drafts
  const bDrafts = (await httpsRequest(baseUrl, '/mobile/v1/one/recording/drafts', {
    headers: { Authorization: 'Bearer tok-b' },
  })).json();
  assert.equal(bDrafts.items.length, 0);
  const bDraftDetail = await httpsRequest(
    baseUrl,
    `/mobile/v1/one/recording/drafts/${encodeURIComponent(decDraft.draftId)}`,
    { headers: { Authorization: 'Bearer tok-b' } },
  );
  assert.equal(bDraftDetail.status, 404);
  assert.equal(bDraftDetail.json().code, 'DRAFT_NOT_FOUND');

  // 4. MO-12 Physical Tape Shelf Archive & Versioned J-Card Thumbnails (jc-design-v1 & jp0-basic-v1)
  // Mutate local:dec-02 in live catalog so we can verify version_changed provenance while archive stays immutable!
  catalog.set('local:dec-02', makeLocalTrack('local:dec-02', 'lv:02-remaster', 'lc:02-remaster', '十二月第 2 曲 (重制)', 270_000));

  const jc1Thumb = renderOneDeterministicPng({ width: 96, height: 144, paletteHex: ['#1A2B3C', '#556677'], variant: 'thumbnail', seed: 'b4:jc-1:thumb' });
  const jc2Thumb = renderOneDeterministicPng({ width: 96, height: 144, paletteHex: ['#D96B27', '#1B7F79'], variant: 'thumbnail', seed: 'b4:jc-2:thumb' });
  const jc2Front = renderOneDeterministicPng({ width: 120, height: 180, paletteHex: ['#D96B27', '#1B7F79'], variant: 'front', seed: 'b4:jc-2:front' });
  const jc2Spine = renderOneDeterministicPng({ width: 48, height: 180, paletteHex: ['#D96B27', '#1B7F79'], variant: 'spine', seed: 'b4:jc-2:spine' });
  const jc2Inside = renderOneDeterministicPng({ width: 120, height: 180, paletteHex: ['#1B7F79', '#F4E4C1'], variant: 'inside', seed: 'b4:jc-2:inside' });

  store.upsertPhysicalTapeArchive(
    datasetId,
    owner,
    {
      physicalId: 'MB-C-2026-12',
      recordingArchiveId: 'rec-arch:2026-12-01',
      title: '十二月的夜晚',
      spineText: 'MB-C-2026-12 · 十二月的夜晚',
      recordedAtMs: 1_797_735_000_000,
      updatedAtMs: 1_797_736_000_000,
      sourcePlaylistId: 'pl:december-night',
      printStatus: 'printed',
      immutableArchive: true,
      tapeModel: { brand: 'Maxell', model: 'XLII-S 60', tapeType: 'Type II CrO2', lengthMinutes: 60 },
      currentPrint: {
        artifactId: 'prt:jc-2',
        templateId: 'jc-design-v1',
        printRevision: 2,
        designHash: 'b'.repeat(64),
        pdfSha256: 'c'.repeat(64),
        previewSha256: jc2Thumb.sha256,
        previewAvailable: true,
        createdAtMs: 1_797_736_000_000,
      },
      printRevisions: [
        {
          artifactId: 'prt:jc-1',
          templateId: 'jp0-basic-v1',
          printRevision: 1,
          designHash: '1'.repeat(64),
          pdfSha256: '2'.repeat(64),
          previewSha256: jc1Thumb.sha256,
          previewAvailable: true,
          createdAtMs: 1_797_735_500_000,
        },
      ],
      sides: [
        {
          side: 'A',
          durationMs: 814_000,
          tracks: [
            { position: 1, trackId: 'local:dec-01', versionId: 'lv:01', contentRevision: 'lc:01', title: '十二月第 1 曲', artists: ['夜航乐队'], album: '十二月的夜晚', durationMs: 270_000, sourceStatus: 'available_exact' },
            { position: 2, trackId: 'local:dec-02', versionId: 'lv:02', contentRevision: 'lc:02', title: '十二月第 2 曲', artists: ['夜航乐队'], album: '十二月的夜晚', durationMs: 270_000, sourceStatus: 'available_exact' },
            { position: 3, trackId: 'local:gone-03', versionId: 'lv:03', contentRevision: 'lc:03', title: '十二月第 3 曲（实录已归档）', artists: ['夜航乐队'], album: '十二月的夜晚', durationMs: 270_000, sourceStatus: 'available_exact' },
          ],
        },
      ],
    },
    [
      { printRevision: 1, variant: 'thumbnail', contentType: 'image/png', sha256: jc1Thumb.sha256, bytes: jc1Thumb.bytes },
      { printRevision: 2, variant: 'thumbnail', contentType: 'image/png', sha256: jc2Thumb.sha256, bytes: jc2Thumb.bytes },
      { printRevision: 2, variant: 'front', contentType: 'image/png', sha256: jc2Front.sha256, bytes: jc2Front.bytes },
      { printRevision: 2, variant: 'spine', contentType: 'image/png', sha256: jc2Spine.sha256, bytes: jc2Spine.bytes },
      { printRevision: 2, variant: 'inside', contentType: 'image/png', sha256: jc2Inside.sha256, bytes: jc2Inside.bytes },
    ],
  );

  const ptList = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes', {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(ptList.contractVersion, MOBILE_ONE_BATCH4_CONTRACT_VERSION);
  assert.equal(ptList.total, 1);
  assert.equal(ptList.items[0].physicalId, 'MB-C-2026-12');
  assert.equal(ptList.items[0].immutableArchive, true);

  // sinceUpdatedAt incremental filter
  const ptInc = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes?sinceUpdatedAt=1797736000000', {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  assert.equal(ptInc.total, 0);

  // Detail verifies live provenance statuses while archived track titles & versionIds remain immutable
  const ptDetail = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-C-2026-12', {
    headers: { Authorization: 'Bearer tok-a' },
  })).json();
  const sideATracks = ptDetail.tape.sides[0].tracks;
  assert.equal(sideATracks[0].sourceStatus, 'available_exact');
  assert.equal(sideATracks[1].sourceStatus, 'version_changed');
  assert.equal(sideATracks[1].versionId, 'lv:02'); // Archived version preserved immutably!
  assert.equal(sideATracks[2].sourceStatus, 'source_missing');

  // J-Card rev 1 (jp0-basic-v1) AND rev 2 (jc-design-v1) independently retrievable as valid PNG thumbnails
  const jcRev1 = await httpsRequest(
    baseUrl,
    '/mobile/v1/one/physical/tapes/MB-C-2026-12/jcard?variant=thumbnail&printRevision=1',
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(jcRev1.status, 200);
  assert.equal(jcRev1.headers['x-mousa-print-revision'], '1');
  assert.equal(jcRev1.headers['x-mousa-template-id'], 'jp0-basic-v1');
  assertValidPng(jcRev1.raw);

  const jcRev2 = await httpsRequest(
    baseUrl,
    '/mobile/v1/one/physical/tapes/MB-C-2026-12/jcard?variant=thumbnail&printRevision=2',
    { headers: { Authorization: 'Bearer tok-a' } },
  );
  assert.equal(jcRev2.status, 200);
  assert.equal(jcRev2.headers['x-mousa-print-revision'], '2');
  assert.equal(jcRev2.headers['x-mousa-template-id'], 'jc-design-v1');
  assertValidPng(jcRev2.raw);
  assert.notEqual(jcRev1.headers['etag'], jcRev2.headers['etag']);

  for (const variant of ['front', 'spine', 'inside'] as const) {
    const jcVar = await httpsRequest(
      baseUrl,
      `/mobile/v1/one/physical/tapes/MB-C-2026-12/jcard?variant=${variant}`,
      { headers: { Authorization: 'Bearer tok-a' } },
    );
    assert.equal(jcVar.status, 200);
    assert.equal(jcVar.headers['x-mousa-asset-variant'], variant);
    assertValidPng(jcVar.raw);
  }

  // Member B isolation on physical tapes & J-Card
  const bPtList = (await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes', {
    headers: { Authorization: 'Bearer tok-b' },
  })).json();
  assert.equal(bPtList.total, 0);

  const bPtDetail = await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-C-2026-12', {
    headers: { Authorization: 'Bearer tok-b' },
  });
  assert.equal(bPtDetail.status, 404);
  assert.equal(bPtDetail.json().code, 'PHYSICAL_TAPE_NOT_FOUND');

  const bJcard = await httpsRequest(baseUrl, '/mobile/v1/one/physical/tapes/MB-C-2026-12/jcard', {
    headers: { Authorization: 'Bearer tok-b' },
  });
  assert.equal(bJcard.status, 404);
  assert.equal(bJcard.json().code, 'PHYSICAL_TAPE_NOT_FOUND');
});
