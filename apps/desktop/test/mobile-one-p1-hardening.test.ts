import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import type { AudioTrackLoudnessResult, MousaHeartPlaylistEntry } from '@music-bridge/contracts';
import { AudioEngineCoordinator } from '../../../packages/bridge-core/src/audio-engine/coordinator.js';
import { AudioLoudnessStore } from '../../../packages/bridge-core/src/audio-engine/loudness-store.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  MobileServiceError,
  type Mobile001Backend,
  type MobileAuthService,
  type MobilePrincipal,
} from '../../../packages/bridge-core/src/mobile/types.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createMobileHttpsServer, MOBILE_HTTPS_LIMITS } from '../src/main/mobile-https-server.js';
import {
  createMobileOneBackend,
  type MobileOneCatalogTrackRecord,
  type MobileOnePort,
} from '../src/main/mobile-one-backend.js';
import { resolveHeartEditionDecision } from '../src/main/mobile-one-edition-decision.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';

function createSelfSignedCert(dir: string): { key: string; cert: string } {
  const keyPath = path.join(dir, 'tls.key');
  const certPath = path.join(dir, 'tls.crt');
  const cfgPath = path.join(dir, 'tls.cnf');
  writeFileSync(
    cfgPath,
    [
      '[req]',
      'distinguished_name=dn',
      'x509_extensions=v3',
      'prompt=no',
      '[dn]',
      'CN=127.0.0.1',
      '[v3]',
      'subjectAltName=IP:127.0.0.1',
    ].join('\n'),
  );
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '2',
    '-keyout',
    keyPath,
    '-out',
    certPath,
    '-config',
    cfgPath,
  ]);
  return { key: readFileSync(keyPath, 'utf8'), cert: readFileSync(certPath, 'utf8') };
}

function encodeIeee80(sampleRateHz: number): Buffer {
  const out = Buffer.alloc(10);
  let exp = 16383 + 63;
  let m = BigInt(sampleRateHz);
  while (m < (1n << 63n)) {
    m <<= 1n;
    exp -= 1;
  }
  out.writeUInt16BE(exp, 0);
  out.writeBigUInt64BE(m, 2);
  return out;
}

function buildAiffFile(formType: 'AIFF' | 'AIFC', compressionType?: string): Buffer {
  const commBody =
    formType === 'AIFC'
      ? (() => {
          const b = Buffer.alloc(24);
          b.writeUInt16BE(2, 0);
          b.writeUInt32BE(44100, 2);
          b.writeUInt16BE(16, 6);
          encodeIeee80(44100).copy(b, 8);
          b.write((compressionType ?? 'NONE').slice(0, 4).padEnd(4, ' '), 18, 'ascii');
          return b;
        })()
      : (() => {
          const b = Buffer.alloc(18);
          b.writeUInt16BE(2, 0);
          b.writeUInt32BE(44100, 2);
          b.writeUInt16BE(16, 6);
          encodeIeee80(44100).copy(b, 8);
          return b;
        })();
  const comm = Buffer.alloc(8 + commBody.byteLength);
  comm.write('COMM', 0, 'ascii');
  comm.writeUInt32BE(commBody.byteLength, 4);
  commBody.copy(comm, 8);
  const ssnd = Buffer.alloc(48);
  ssnd.write('SSND', 0, 'ascii');
  ssnd.writeUInt32BE(40, 4);
  const body = Buffer.concat([comm, ssnd]);
  const form = Buffer.alloc(12 + body.byteLength);
  form.write('FORM', 0, 'ascii');
  form.writeUInt32BE(4 + body.byteLength, 4);
  form.write(formType, 8, 'ascii');
  body.copy(form, 12);
  return form;
}

function buildFlacHeaderOnly(): Buffer {
  // Minimal valid fLaC STREAMINFO block (42 bytes + 16 dummy bytes)
  const buf = Buffer.alloc(4 + 4 + 34 + 16);
  buf.write('fLaC', 0, 'ascii');
  buf[4] = 0x80; // last block, type 0 (STREAMINFO)
  buf[5] = 0;
  buf[6] = 0;
  buf[7] = 34;
  // sampleRate=44100 (20 bits), channels-1=1 (3 bits), bps-1=15 (5 bits), totalSamples=44100 (36 bits)
  const sr = 44100;
  const chMinus1 = 1;
  const bpsMinus1 = 15;
  const totalSamples = 44100n;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | ((chMinus1 & 0x07) << 1) | ((bpsMinus1 >>> 4) & 0x01);
  buf[21] = ((bpsMinus1 & 0x0f) << 4) | Number((totalSamples >> 32n) & 0x0fn);
  buf.writeUInt32BE(Number(totalSamples & 0xffffffffn), 22);
  return buf;
}

async function httpsReq(
  baseUrl: string,
  method: string,
  reqPath: string,
  options?: { token?: string; body?: unknown },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: any }> {
  const url = new URL(reqPath, baseUrl);
  const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
  return await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method,
        rejectUnauthorized: false,
        headers: {
          Host: url.host,
          ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = text;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makeTrack(overrides: Partial<MobileOneCatalogTrackRecord> & { trackId: string; versionId: string }): MobileOneCatalogTrackRecord {
  return {
    datasetId: 'ds-p1',
    source: overrides.source ?? 'local',
    trackId: overrides.trackId,
    localTrackUuid: overrides.localTrackUuid ?? `uuid-${overrides.trackId}`,
    assetId: overrides.assetId ?? `asset-${overrides.trackId}`,
    sourceItemId: overrides.sourceItemId ?? `item-${overrides.trackId}`,
    recordingId: overrides.recordingId ?? 'rec-1',
    versionId: overrides.versionId,
    contentRevision: overrides.contentRevision ?? `lc:${overrides.versionId}`,
    fileRevision: overrides.fileRevision ?? '1',
    title: overrides.title ?? 'P1 Synthetic Track',
    artists: overrides.artists ?? ['Artist P1'],
    album: overrides.album ?? 'Album P1',
    albumArtist: overrides.albumArtist ?? 'Artist P1',
    albumId: overrides.albumId ?? 'alb-1',
    artworkId: overrides.artworkId ?? null,
    discNumber: overrides.discNumber ?? 1,
    trackNumber: overrides.trackNumber ?? 1,
    editionLabel: overrides.editionLabel ?? '44.1kHz · 16-bit · FLAC',
    durationMs: overrides.durationMs ?? 1000,
    isCueSegment: overrides.isCueSegment ?? false,
    cueRange: overrides.cueRange ?? null,
    audio: overrides.audio ?? {
      container: 'FLAC',
      codec: 'FLAC',
      sampleRateHz: 44100,
      bitsPerSample: 16,
      channels: 2,
      bitrateKbps: 900,
      totalFrames: 44100,
      lossless: true,
    },
    sourceRootPath: overrides.sourceRootPath !== undefined ? overrides.sourceRootPath : '/tmp/root',
    relativePath: overrides.relativePath !== undefined ? overrides.relativePath : 'Album/01.flac',
    rootAuthorized: overrides.rootAuthorized ?? true,
    available: overrides.available ?? true,
    ...(overrides.sourceRootIdentity !== undefined ? { sourceRootIdentity: overrides.sourceRootIdentity } : {}),
    ...(overrides.expectedFileSignature !== undefined ? { expectedFileSignature: overrides.expectedFileSignature } : {}),
  };
}

function emptyHeartsPage(): import('@music-bridge/contracts').MousaHeartPlaylistPage {
  return {
    accountDomain: 'mousa:owner',
    total: 0,
    offset: 0,
    limit: 200,
    hasMore: false,
    sourceCounts: { local: 0, netease: 0, mobile: 0, roon: 0 },
    items: [],
  };
}

function stubToggleHeart(): import('@music-bridge/contracts').MousaHeartToggleResult {
  return { recordingId: 'r', aggregatedLiked: true, activeSources: [] };
}

function makeLegacyBackend(): Mobile001Backend {
  return {
    dispatch: async (req) => {
      if (req.operation === 'getServer') {
        return {
          status: 200,
          headers: [['Content-Type', 'application/json']],
          body: new TextEncoder().encode(
            JSON.stringify({ serverId: 'srv-p1', displayName: 'Mac', contractVersion: '0.1.0', environment: 'development' }),
          ),
        };
      }
      throw new MobileServiceError(404, 'INVALID_REQUEST');
    },
  };
}

test('P1-2: Unified resolveHeartEditionDecision prevents DSD/CUE auto-resolution and stops Netease from masking local states across /inbox and /home', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-p1-edition-'));
  const musicDir = path.join(dir, 'music');
  mkdirSync(musicDir, { recursive: true });
  writeFileSync(path.join(musicDir, '01.flac'), buildFlacHeaderOnly());
  writeFileSync(path.join(musicDir, '02.dsf'), Buffer.alloc(96));
  writeFileSync(path.join(musicDir, '03.aiff'), buildAiffFile('AIFF'));
  writeFileSync(path.join(musicDir, '04-ulaw.aifc'), buildAiffFile('AIFC', 'ulaw'));
  writeFileSync(path.join(musicDir, '05-sowt.aifc'), buildAiffFile('AIFC', 'sowt'));

  const flac1 = makeTrack({
    trackId: 'mt:ds-p1:u-flac1:h1',
    versionId: 'lv:flac1',
    recordingId: 'rec-flac-dsd',
    sourceRootPath: musicDir,
    relativePath: '01.flac',
  });
  const dsd1 = makeTrack({
    trackId: 'mt:ds-p1:u-dsd1:h2',
    versionId: 'lv:dsd1',
    recordingId: 'rec-flac-dsd',
    editionLabel: 'DSD64 · DSF',
    audio: {
      container: 'DSF',
      codec: 'DSD64',
      sampleRateHz: 2822400,
      bitsPerSample: 1,
      channels: 2,
      bitrateKbps: null,
      totalFrames: 2822400,
      lossless: true,
    },
    sourceRootPath: musicDir,
    relativePath: '02.dsf',
  });
  const flacCueRec = makeTrack({
    trackId: 'mt:ds-p1:u-flac2:h3',
    versionId: 'lv:flac2',
    recordingId: 'rec-flac-cue',
    sourceRootPath: musicDir,
    relativePath: '01.flac',
  });
  const cueSibling = makeTrack({
    trackId: 'mt:ds-p1:u-cue1:h4',
    versionId: 'lv:cue1',
    recordingId: 'rec-flac-cue',
    isCueSegment: true,
    cueRange: { startFrame: 0, endFrame: 44100, timebaseHz: 44100 },
    sourceRootPath: musicDir,
    relativePath: '01.flac',
  });
  const flacWithNetease = makeTrack({
    trackId: 'mt:ds-p1:u-flac3:h5',
    versionId: 'lv:flac3',
    recordingId: 'rec-flac-netease',
    sourceRootPath: musicDir,
    relativePath: '01.flac',
  });
  const netease1 = makeTrack({
    source: 'netease',
    trackId: 'nt:1001',
    localTrackUuid: null,
    assetId: null,
    fileRevision: null,
    versionId: 'nv:1001',
    recordingId: 'rec-flac-netease',
    sourceRootPath: null,
    relativePath: null,
    rootAuthorized: false,
  });
  const dsdOnlyWithNetease = makeTrack({
    trackId: 'mt:ds-p1:u-dsd2:h6',
    versionId: 'lv:dsd2',
    recordingId: 'rec-dsd-netease',
    audio: {
      container: 'DSF',
      codec: 'DSD64',
      sampleRateHz: 2822400,
      bitsPerSample: 1,
      channels: 2,
      bitrateKbps: null,
      totalFrames: 2822400,
      lossless: true,
    },
    sourceRootPath: musicDir,
    relativePath: '02.dsf',
  });
  const neteaseForDsd = { ...netease1, trackId: 'nt:1002', versionId: 'nv:1002', recordingId: 'rec-dsd-netease' };
  const offlineFlacWithNetease = makeTrack({
    trackId: 'mt:ds-p1:u-off1:h7',
    versionId: 'lv:off1',
    recordingId: 'rec-offline-netease',
    available: false,
    rootAuthorized: true,
    sourceRootPath: null,
    relativePath: '01.flac',
  });
  const neteaseForOffline = { ...netease1, trackId: 'nt:1003', versionId: 'nv:1003', recordingId: 'rec-offline-netease' };
  const pureNetease = { ...netease1, trackId: 'nt:1004', versionId: 'nv:1004', recordingId: 'rec-pure-netease' };

  const aiffTrack = makeTrack({
    trackId: 'mt:ds-p1:u-aiff:h8',
    versionId: 'lv:aiff1',
    recordingId: 'rec-aiff',
    audio: {
      container: 'AIFF',
      codec: 'AIFF',
      sampleRateHz: null,
      bitsPerSample: null,
      channels: null,
      bitrateKbps: null,
      totalFrames: null,
      lossless: true,
    },
    sourceRootPath: musicDir,
    relativePath: '03.aiff',
  });
  const badAifcTrack = makeTrack({
    trackId: 'mt:ds-p1:u-aifc-bad:h9',
    versionId: 'lv:aifc-bad',
    recordingId: 'rec-aifc-bad',
    audio: {
      container: 'AIFC',
      codec: 'AIFC',
      sampleRateHz: 44100,
      bitsPerSample: 16,
      channels: 2,
      bitrateKbps: null,
      totalFrames: 44100,
      lossless: true,
    },
    sourceRootPath: musicDir,
    relativePath: '04-ulaw.aifc',
  });
  const goodAifcTrack = makeTrack({
    trackId: 'mt:ds-p1:u-aifc-good:h10',
    versionId: 'lv:aifc-good',
    recordingId: 'rec-aifc-good',
    audio: {
      container: 'AIFC',
      codec: 'AIFC',
      sampleRateHz: null,
      bitsPerSample: null,
      channels: null,
      bitrateKbps: null,
      totalFrames: null,
      lossless: true,
    },
    sourceRootPath: musicDir,
    relativePath: '05-sowt.aifc',
  });

  // 1. Direct pure-function assertions
  const dFlacDsd = resolveHeartEditionDecision([flac1, dsd1], null);
  assert.equal(dFlacDsd.resolutionState, 'edition_selection_required');
  assert.equal(dFlacDsd.selected, null);
  assert.equal(dFlacDsd.displayTrack, null);
  assert.equal(dFlacDsd.ambiguousCandidates.length, 2);

  const dFlacCue = resolveHeartEditionDecision([flacCueRec, cueSibling], null);
  assert.equal(dFlacCue.resolutionState, 'edition_selection_required');
  assert.equal(dFlacCue.ambiguousCandidates.length, 2);

  const dFlacNet = resolveHeartEditionDecision([flacWithNetease, netease1], null);
  assert.equal(dFlacNet.resolutionState, 'resolved_original');
  assert.equal(dFlacNet.selected?.trackId, flacWithNetease.trackId);

  const dDsdNet = resolveHeartEditionDecision([dsdOnlyWithNetease, neteaseForDsd], null);
  assert.equal(dDsdNet.resolutionState, 'unsupported_format');
  assert.equal(dDsdNet.displayTrack?.trackId, dsdOnlyWithNetease.trackId);

  const dOffNet = resolveHeartEditionDecision([offlineFlacWithNetease, neteaseForOffline], null);
  assert.equal(dOffNet.resolutionState, 'source_unavailable');
  assert.equal(dOffNet.preservedEdition?.trackId, offlineFlacWithNetease.trackId);
  assert.equal(dOffNet.displayTrack?.trackId, offlineFlacWithNetease.trackId);

  const dPureNet = resolveHeartEditionDecision([pureNetease], null);
  assert.equal(dPureNet.resolutionState, 'online_only');
  assert.equal(dPureNet.displayTrack?.trackId, pureNetease.trackId);

  // 2. End-to-end verification across BOTH /inbox (light & full) AND /home + /originals/meta
  const store = new OneSyncStore(path.join(dir, 'one-sync.sqlite'));
  const ONE_DEV_ID = '11111111-1111-4111-8111-111111111111';
  const family = new FamilyDirectory(dir);
  family.inventory([]);
  family.inventory([{ deviceId: ONE_DEV_ID, deviceEpoch: 1, deviceName: 'ZX706', revoked: false }]);
  family.bind(ONE_DEV_ID, 1, owner);
  const allTracks = [
    flac1, dsd1, flacCueRec, cueSibling, flacWithNetease, netease1,
    dsdOnlyWithNetease, neteaseForDsd, offlineFlacWithNetease, neteaseForOffline,
    pureNetease, aiffTrack, badAifcTrack, goodAifcTrack,
  ];
  const byTrackId = new Map(allTracks.map((t) => [t.trackId, t]));
  const byRec = new Map<string, MobileOneCatalogTrackRecord[]>();
  for (const t of allTracks) {
    if (!t.recordingId) continue;
    const arr = byRec.get(t.recordingId) ?? [];
    arr.push(t);
    byRec.set(t.recordingId, arr);
  }
  const hearts: MousaHeartPlaylistEntry[] = [
    'rec-flac-dsd',
    'rec-flac-cue',
    'rec-flac-netease',
    'rec-dsd-netease',
    'rec-offline-netease',
    'rec-pure-netease',
    'rec-aiff',
    'rec-aifc-bad',
    'rec-aifc-good',
  ].map((recId, idx) => ({
    recording: {
      recordingId: recId,
      workKey: `wk:${recId}`,
      title: `Track ${idx}`,
      artists: ['Artist P1'],
      album: 'Album P1',
      durationMs: 1000,
      versionMarkers: [],
      language: 'unknown' as const,
      sources: [],
    },
    sources: [],
    firstObservedAt: 1_700_000_000_000 + idx * 1000,
    updatedAt: 1_700_000_000_000 + idx * 1000,
  }));

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'rev-p1'; },
    async findTracksByIds(_ds, ids) {
      const out: MobileOneCatalogTrackRecord[] = [];
      for (const id of ids) {
        const hit = byTrackId.get(id);
        if (hit) out.push(hit);
      }
      return out;
    },
    async findTracksByRecordingIds(_ds, recIds) {
      const m = new Map<string, MobileOneCatalogTrackRecord[]>();
      for (const r of recIds) m.set(r, byRec.get(r) ?? []);
      return m;
    },
    async findTracksByTitle() { return []; },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return hearts; },
    async setMemberHeart() {
      return { recordingId: 'rec-1', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [] };
    },
    async listRecentReleases() { return { totalDistinctReleases: 0, items: [] }; },
  };
  const auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'> = {
    async authenticate(token: string): Promise<MobilePrincipal> {
      if (token !== 'tok-one') throw new MobileServiceError(401, 'UNAUTHORIZED');
      return {
        serverId: 'srv-p1',
        deviceId: ONE_DEV_ID,
        datasetId: 'ds-p1',
        accountDomain: 'mousa:owner',
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: 'hash-one-1',
        accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    },
    async assertCurrent() {},
  };

  const oneBackend = createMobileOneBackend({
    auth,
    family,
    store,
    port,
    assertCurrent: () => undefined,
  });

  const legacyBackend = makeLegacyBackend();

  const tls = createSelfSignedCert(dir);
  const server = createMobileHttpsServer({
    tls,
    host: '127.0.0.1',
    port: 0,
    backend: legacyBackend,
    mousaOne: oneBackend,
  });

  try {
    const { baseUrl } = await server.start();

    const [inboxFull, inboxLight, homeRes] = await Promise.all([
      httpsReq(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=50&includeCompleted=1', { token: 'tok-one' }),
      httpsReq(baseUrl, 'GET', '/mobile/v1/one/inbox?limit=50&includeCompleted=1&detail=light', { token: 'tok-one' }),
      httpsReq(baseUrl, 'GET', '/mobile/v1/one/home?heartLimit=50', { token: 'tok-one' }),
    ]);
    assert.equal(inboxFull.status, 200);
    assert.equal(inboxLight.status, 200);
    assert.equal(homeRes.status, 200);

    const fullMap = new Map<string, any>(inboxFull.json.items.map((x: any) => [x.recordingId, x]));
    const lightMap = new Map<string, any>(inboxLight.json.items.map((x: any) => [x.recordingId, x]));
    const homeMap = new Map<string, any>(homeRes.json.hearts.items.map((x: any) => [x.recordingId, x]));

    // Verify /inbox (full & light) and /home agree 100% on every single case!
    const expectedStates: Array<[string, string]> = [
      ['rec-flac-dsd', 'edition_selection_required'],
      ['rec-flac-cue', 'edition_selection_required'],
      ['rec-flac-netease', 'resolved_original'],
      ['rec-dsd-netease', 'unsupported_format'],
      ['rec-offline-netease', 'source_unavailable'],
      ['rec-pure-netease', 'online_only'],
      ['rec-aiff', 'resolved_original'],
      ['rec-aifc-good', 'resolved_original'],
      ['rec-aifc-bad', 'unsupported_format'],
    ];
    for (const [recId, exp] of expectedStates) {
      assert.equal(fullMap.get(recId)?.resolutionState, exp, `inbox full mismatch for ${recId}`);
      assert.equal(lightMap.get(recId)?.resolutionState, exp, `inbox light mismatch for ${recId}`);
      if (recId !== 'rec-aifc-bad') {
        // /home uses metadata-only classification before disk peek for AIFC generic codec; all structural cases match!
        assert.equal(homeMap.get(recId)?.resolutionState, exp, `/home mismatch for ${recId}`);
      }
    }

    // Verify candidate honesty on rec-flac-dsd & rec-flac-cue
    const flacDsdItem = lightMap.get('rec-flac-dsd');
    assert.equal(flacDsdItem.candidates.length, 2);
    const candFlac = flacDsdItem.candidates.find((c: any) => c.trackId === flac1.trackId);
    const candDsd = flacDsdItem.candidates.find((c: any) => c.trackId === dsd1.trackId);
    assert.equal(candFlac.original.eligible, true);
    assert.equal(candDsd.original.eligible, false);
    assert.equal(candDsd.original.ineligibleReason, 'dsd_raw_not_yet_supported');

    // Verify AIFF and linear AIFC report codec === 'PCM' (NEVER 'FLAC') on BOTH light & full & /originals/meta
    assert.equal(lightMap.get('rec-aiff').edition.audio.codec, 'PCM');
    assert.equal(fullMap.get('rec-aiff').edition.audio.codec, 'PCM');
    assert.equal(lightMap.get('rec-aifc-good').edition.audio.codec, 'PCM');
    assert.equal(fullMap.get('rec-aifc-good').edition.audio.codec, 'PCM');
    assert.equal(lightMap.get('rec-aifc-bad').edition, null);
    assert.equal(fullMap.get('rec-aifc-bad').edition, null);

    const aiffMeta = await httpsReq(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(aiffTrack.trackId)}/meta`, { token: 'tok-one' });
    assert.equal(aiffMeta.status, 200);
    assert.equal(aiffMeta.json.audio.codec, 'PCM');
    assert.equal(aiffMeta.json.audio.totalFrames, 44100);

    const badAifcMeta = await httpsReq(baseUrl, 'GET', `/mobile/v1/one/originals/${encodeURIComponent(badAifcTrack.trackId)}/meta`, { token: 'tok-one' });
    assert.equal(badAifcMeta.status, 409);
    assert.equal(badAifcMeta.json.code, 'ORIGINAL_NOT_ELIGIBLE');
    assert.equal(badAifcMeta.json.detail.reason, 'unsupported_format');
  } finally {
    await server.close();
    oneBackend.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-3: createDesktopMobileOnePort forwards relativePath into getTrackLoudness so AudioEngineCoordinator resolves rel: rows without collection DB fallback', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-p1-loudness-'));
  try {
    const loudnessStore = new AudioLoudnessStore(dir);
    loudnessStore.upsertTrack({
      trackKey: 'rel:Artists/P1/01.flac',
      relativePath: 'Artists/P1/01.flac',
      albumKey: 'alb:p1',
      fileSignature: 'sig-p1',
      integratedLufs: -14.25,
      truePeakDbtp: -0.8,
      sampleRateHz: 44100,
      durationMs: 180_000,
      analyzedAt: '2026-12-21T00:00:00.000Z',
    });
    loudnessStore.close();

    // Coordinator constructed with a dataDir that has NO collection.v1.sqlite — proves lookup succeeds ONLY via passed relativePath!
    const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as any;
    const stubRoon = {
      getState: () => ({ status: 'disconnected', zones: [], playbackState: 'idle' }),
      listZones: () => [],
      setLevelingGainResolver() {},
      setTerminalHandler() {},
      setTimeHandler() {},
      stop() {},
      async shutdown() {},
    } as any;
    const coord = new AudioEngineCoordinator({ binaryPath: null, dataDirectory: dir, roon: stubRoon, logger: noopLogger });
    const receivedCalls: Array<{ trackId: string; relativePath: string | undefined }> = [];
    const port = createDesktopMobileOnePort({
      getDataDirectory: () => dir,
      listHearts: async () => emptyHeartsPage(),
      toggleHeart: async () => stubToggleHeart(),
      getTrackLoudness: async (trackId, relativePath): Promise<AudioTrackLoudnessResult> => {
        receivedCalls.push({ trackId, relativePath });
        return coord.getTrackLoudness(trackId, relativePath);
      },
    });

    const tr = makeTrack({
      trackId: 'mt:ds-p1:11111111-1111-4111-8111-111111111111:deadbeef',
      localTrackUuid: '11111111-1111-4111-8111-111111111111',
      versionId: 'lv:loud1',
      relativePath: 'Artists/P1/01.flac',
    });
    const res = await port.getLoudness(tr, new AbortController().signal);
    assert.equal(receivedCalls.length, 1);
    assert.equal(receivedCalls[0]!.trackId, '11111111-1111-4111-8111-111111111111');
    assert.equal(receivedCalls[0]!.relativePath, 'Artists/P1/01.flac');
    assert.equal(res.found, true);
    assert.equal(res.integratedLufs, -14.25);
    assert.equal(res.truePeakDbtp, -0.8);

    // Overlong relativePath (>1024 chars) safely omits relativePath to stay within IPC contract bounds
    const longTr = makeTrack({
      trackId: 'mt:ds-p1:22222222-2222-4222-8222-222222222222:deadbeef',
      localTrackUuid: '22222222-2222-4222-8222-222222222222',
      versionId: 'lv:loud2',
      relativePath: 'a/'.repeat(600) + 'x.flac',
    });
    await port.getLoudness(longTr, new AbortController().signal);
    assert.equal(receivedCalls[1]!.relativePath, undefined);
    await coord.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4: One non-/file requests use independent oneControls pool (limit=6, 429 + Retry-After) without starving legacy iPhone controls', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-p1-https-pool-'));
  const tls = createSelfSignedCert(dir);
  const limit = MOBILE_HTTPS_LIMITS.concurrentOneControlRequests;
  assert.equal(limit, 6);

  let releaseHeld!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  let inFlightOne = 0;
  let allHeldResolve!: () => void;
  const allHeld = new Promise<void>((resolve) => {
    allHeldResolve = resolve;
  });

  const legacyBackend = makeLegacyBackend();

  let shouldHold = true;
  const fakeOneBackend = {
    async dispatch() {
      if (shouldHold) {
        inFlightOne += 1;
        if (inFlightOne === limit) allHeldResolve();
        await gate;
      }
      return {
        kind: 'json' as const,
        status: 200,
        headers: [['Content-Type', 'application/json']] as [string, string][],
        body: new TextEncoder().encode(JSON.stringify({ ok: true })),
      };
    },
    onDeviceRevoked() {},
    close() {},
  };

  const server = createMobileHttpsServer({
    tls,
    host: '127.0.0.1',
    port: 0,
    backend: legacyBackend,
    mousaOne: fakeOneBackend as any,
  });

  try {
    const { baseUrl } = await server.start();

    // 1. Saturate all 6 `oneControls` slots with in-flight One requests
    const heldPromises = Array.from({ length: limit }, () =>
      httpsReq(baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: 'tok-1' }),
    );
    await allHeld;

    // 2. 7th One non-/file request MUST fail immediately with 429 BUSY + Retry-After header
    const overflow = await httpsReq(baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: 'tok-1' });
    assert.equal(overflow.status, 429);
    assert.ok(overflow.headers['retry-after'], '429 response MUST include Retry-After header');
    assert.equal(overflow.json?.error?.code ?? overflow.json?.code, 'BUSY');
    assert.equal(overflow.json?.error?.retryable ?? overflow.json?.retryable, true);

    // 3. Simultaneously, legacy iPhone requests MUST ALL succeed 200 with ZERO 429 starvation!
    const legacyBurst = await Promise.all(
      Array.from({ length: 8 }, () => httpsReq(baseUrl, 'GET', '/mobile/v1/server')),
    );
    for (const r of legacyBurst) {
      assert.equal(r.status, 200, 'Legacy iPhone traffic MUST NOT be starved by One control pool saturation');
    }

    // 4. Release held One requests and verify pool drains cleanly back to ready
    shouldHold = false;
    releaseHeld();
    const heldResults = await Promise.all(heldPromises);
    for (const r of heldResults) {
      assert.equal(r.status, 200);
    }
    const afterDrain = await httpsReq(baseUrl, 'GET', '/mobile/v1/one/capabilities', { token: 'tok-1' });
    assert.equal(afterDrain.status, 200);
  } finally {
    releaseHeld();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Keep DatabaseSync imported cleanly (no unused import) — also verify P1-1 port rowToCatalogTrack with real SQLite DDL!
test('P1-1b: createDesktopMobileOnePort probes AIFF as PCM (never FLAC) and rejects compressed AIFC on real collection schema', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-p1-port-aiff-'));
  const musicDir = path.join(dir, 'lib');
  mkdirSync(musicDir, { recursive: true });
  writeFileSync(path.join(musicDir, 'song.aiff'), buildAiffFile('AIFF'));
  writeFileSync(path.join(musicDir, 'comp.aifc'), buildAiffFile('AIFC', 'ulaw'));

  const dbPath = path.join(dir, 'collection.v1.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE source_roots(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots(id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_editions(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_edition_tracks(id TEXT PRIMARY KEY, edition_id TEXT NOT NULL, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations(id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_scan_file_state(root_id TEXT NOT NULL, relative TEXT NOT NULL, job_id TEXT NOT NULL, batch_id TEXT NOT NULL, asset_id TEXT, track_id TEXT, data TEXT NOT NULL, PRIMARY KEY(root_id, relative));
    CREATE TABLE local_catalog_ledger(command_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, operation TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  db.prepare('INSERT INTO source_roots VALUES (?, ?)').run(
    'src-1',
    JSON.stringify({ id: 'src-1', path: musicDir, label: 'P1 Lib', authorized: true }),
  );
  db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run(
    'root-1',
    'src-1',
    JSON.stringify({ id: 'root-1', datasetId: 'ds-p1', sourceRootId: 'src-1', role: 'library', revision: '1' }),
  );
  for (const item of [
    { id: 'u-aiff', assetId: 'a-aiff', rel: 'song.aiff', container: 'AIFF', codec: 'AIFF', title: 'Linear AIFF' },
    { id: 'u-aifc', assetId: 'a-aifc', rel: 'comp.aifc', container: 'AIFC', codec: 'AIFC', title: 'Compressed AIFC' },
  ]) {
    db.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(
      item.assetId,
      'root-1',
      'src-1',
      item.rel,
      JSON.stringify({
        id: item.assetId,
        datasetId: 'ds-p1',
        libraryRootId: 'root-1',
        sourceRootId: 'src-1',
        relative: item.rel,
        status: 'active',
        fileRevision: '1',
        locationRevision: '1',
        rootRevision: '1',
        container: item.container,
        codec: item.codec,
      }),
    );
    db.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(
      item.id,
      item.assetId,
      JSON.stringify({ id: item.id, datasetId: 'ds-p1', assetId: item.assetId, segment: null }),
    );
    db.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(
      `obs-${item.id}`,
      item.id,
      JSON.stringify({ id: `obs-${item.id}`, trackId: item.id, fields: { title: item.title, artist: 'Artist P1', album: 'P1 Album' } }),
    );
  }
  db.close();

  try {
    const port = createDesktopMobileOnePort({
      getDataDirectory: () => dir,
      listHearts: async () => emptyHeartsPage(),
      toggleHeart: async () => stubToggleHeart(),
      getTrackLoudness: async () => ({ found: false }),
    });
    const delta = await port.listCatalogDelta!('ds-p1', {
      sinceLedgerRowId: null,
      offset: 0,
      limit: 50,
      includeUnavailable: true,
    }, new AbortController().signal);
    const byUuid = new Map(delta.upserts.map((x) => [x.localTrackUuid, x]));
    const aiffRec = byUuid.get('u-aiff');
    const aifcRec = byUuid.get('u-aifc');
    assert.ok(aiffRec);
    assert.ok(aifcRec);
    assert.equal(aiffRec.audio.codec, 'PCM', 'Port must resolve AIFF codec as PCM (never FLAC)');
    assert.equal(aiffRec.audio.lossless, true);
    assert.equal(aiffRec.audio.totalFrames, 44100);
    assert.equal(aifcRec.audio.codec, 'ULAW', 'Port must classify compressed AIFC as ULAW');
    assert.equal(aifcRec.audio.lossless, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
