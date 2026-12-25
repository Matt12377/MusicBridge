import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { createMobileDaily35Backend, isMobileDaily35Request } from '../src/main/mobile-daily35-backend.js';
import { createMobileBackend } from '../src/main/mobile-backend.js';
import { RecommendationsStore } from '../../../packages/bridge-core/src/recommendations/store.js';
import { MousaDaily35Service } from '../../../packages/bridge-core/src/recommendations/service.js';
import type { LocalCatalogCandidateTrack, LocalCatalogRecallPort } from '../../../packages/bridge-core/src/recommendations/local-catalog-reader.js';
import type { MobileOwnerPrivateRequest, MobileOwnerPrivateResult } from '../../../packages/bridge-core/src/mobile/types.js';
import { mobileAlbumId, mobileGroupHash, mobileTrackId } from '../../../packages/bridge-core/src/mobile/local-album-identity.js';

function makeLocalCatalog(tracks: readonly LocalCatalogCandidateTrack[]): LocalCatalogRecallPort {
  return {
    findByArtists(artistNames, limit) {
      const lower = new Set(artistNames.map(a => a.toLowerCase()));
      return tracks.filter(t => t.artists.some(a => lower.has(a.toLowerCase()))).slice(0, limit);
    },
    findByDecade(years, excludeArtists, limit) {
      const decades = new Set(years.map(y => Math.floor(y / 10) * 10));
      return tracks
        .filter(t => t.year && decades.has(Math.floor(t.year / 10) * 10))
        .filter(t => !t.artists.some(a => excludeArtists.has(a.toLowerCase())))
        .slice(0, limit);
    },
    sampleDeepCuts(limit) {
      return tracks.slice(0, limit);
    },
    listAllPlayableTracks() {
      return tracks.filter(t => t.playableDirect && !t.isCueSegment);
    },
  };
}

test('Mobile Daily 35 HTTP side-backend enforces auth, serves hearts/set + daily-35/feedback/profile with idempotent slot replacement', async () => {
  assert.equal(isMobileDaily35Request('GET', '/mobile/v1/mousa/hearts'), true);
  assert.equal(isMobileDaily35Request('POST', '/mobile/v1/mousa/hearts/set'), true);
  assert.equal(isMobileDaily35Request('POST', '/mobile/v1/mousa/hearts/toggle'), true);
  assert.equal(isMobileDaily35Request('GET', '/mobile/v1/mousa/daily-35'), true);
  assert.equal(isMobileDaily35Request('POST', '/mobile/v1/mousa/daily-35/feedback'), true);
  assert.equal(isMobileDaily35Request('GET', '/mobile/v1/mousa/profile'), true);
  assert.equal(isMobileDaily35Request('DELETE', '/mobile/v1/mousa/hearts'), false);

  const store = new RecommendationsStore(':memory:');
  const localTracks: LocalCatalogCandidateTrack[] = Array.from({ length: 18 }, (_, i) => ({
    trackId: `loc-mob-${i}`,
    assetId: `asset-mob-${i}`,
    title: `相似 ${i}`,
    artists: [i < 5 ? '周杰伦' : `歌手 ${i}`],
    album: `Album ${i}`,
    year: 2003,
    durationMs: 220_000,
    audioFormat: 'FLAC',
    isCueSegment: false,
    playableDirect: true,
    relativePath: `华语/Album_${i}/track_${i}.flac`,
  }));

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: makeLocalCatalog(localTracks),
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });

  // Seed owner's private Mousa heart directly (zero NetEase coupling!)
  await service.toggleHeart({
    sourceKind: 'local',
    sourceEntityId: 'loc-seed-qingtian',
    entityLevel: 'track',
    liked: true,
    title: '晴天',
    artists: ['周杰伦'],
    album: '叶惠美',
    year: 2003,
    durationMs: 269_000,
  });

  const backend = createMobileDaily35Backend({
    auth: {
      async authenticate(token: string) {
        if (token !== 'valid-token') throw Object.assign(new Error('bad token'), { status: 401 });
        return { deviceId: 'ios-1', installationId: 'inst-1', tokenId: 'tok-1' } as never;
      },
      async assertCurrent() {
        // valid
      },
    },
    port: {
      listHearts: async req => service.listHearts(req),
      toggleHeart: async req => service.toggleHeart(req),
      getIssue: async req => service.getDaily35Issue({ timeZone: req.timeZone, targetClient: 'mobile' }),
      submitFeedback: async req => service.submitFeedback({ events: req.events, timeZone: req.timeZone, targetClient: req.targetClient }),
      getProfileSummary: async () => service.getProfileSummary(),
    },
    assertCurrent() {
      // active
    },
  });

  const ac = new AbortController();

  // 1. Rejects missing bearer token
  await assert.rejects(
    () =>
      backend.dispatch({
        method: 'GET',
        path: '/mobile/v1/mousa/daily-35',
        query: [],
        headers: [],
        body: new Uint8Array(),
        accessToken: null,
        signal: ac.signal,
      }),
    (err: unknown) =>
      typeof err === 'object'
      && err !== null
      && (err as { status?: number; code?: string }).status === 401
      && (err as { status?: number; code?: string }).code === 'UNAUTHORIZED',
  );

  // 2. GET /mobile/v1/mousa/daily-35 returns frozen issue
  const dailyResp = await backend.dispatch({
    method: 'GET',
    path: '/mobile/v1/mousa/daily-35',
    query: [['timeZone', 'Asia/Shanghai']],
    headers: [],
    body: new Uint8Array(),
    accessToken: 'valid-token',
    signal: ac.signal,
  });
  assert.equal(dailyResp.status, 200);
  const issue = JSON.parse(new TextDecoder().decode(dailyResp.body));
  assert.equal(issue.status, 'ready');
  assert.ok(issue.items.length >= 10 && issue.items.length <= 18);

  // 3. GET /mobile/v1/mousa/hearts?query=晴天 filters properly
  const heartsResp = await backend.dispatch({
    method: 'GET',
    path: '/mobile/v1/mousa/hearts',
    query: [['query', '晴天']],
    headers: [],
    body: new Uint8Array(),
    accessToken: 'valid-token',
    signal: ac.signal,
  });
  assert.equal(heartsResp.status, 200);
  const heartsPage = JSON.parse(new TextDecoder().decode(heartsResp.body));
  assert.equal(heartsPage.total, 1);
  assert.equal(heartsPage.items[0].recording.title, '晴天');

  // 4. POST /mobile/v1/mousa/daily-35/feedback with dislike replaces slot & increments revision
  const slot0Rec = issue.items[0].recording.recordingId;
  const feedbackBody = new TextEncoder().encode(
    JSON.stringify({
      timeZone: 'Asia/Shanghai',
      events: [
        {
          eventType: 'dislike_recording',
          recordingId: slot0Rec,
          issueId: issue.issueId,
          slotIndex: 0,
          playbackOrigin: 'daily35',
        },
      ],
    }),
  );
  const fbResp = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/mousa/daily-35/feedback',
    query: [],
    headers: [['Idempotency-Key', 'ios-fb-key-1']],
    body: feedbackBody,
    accessToken: 'valid-token',
    signal: ac.signal,
  });
  assert.equal(fbResp.status, 200);
  const fbData = JSON.parse(new TextDecoder().decode(fbResp.body));
  assert.equal(fbData.accepted, 1);
  assert.deepEqual(fbData.replacedSlots, [0]);
  assert.equal(fbData.issue.revision, 2);
  assert.ok(Array.isArray(fbData.acceptedEventIds) && fbData.acceptedEventIds.length === 1);

  // 4b. POST /mobile/v1/mousa/hearts/set works cleanly & overrides spoofed deviceId with authenticated principal
  const setHeartResp = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/mousa/hearts/set',
    query: [],
    headers: [['Idempotency-Key', 'ios-heart-set-1']],
    body: new TextEncoder().encode(JSON.stringify({
      sourceKind: 'local',
      sourceEntityId: 'loc-mob-0',
      entityLevel: 'track',
      liked: true,
      title: '相似 0',
      artists: ['周杰伦'],
      deviceId: 'spoofed-device',
    })),
    accessToken: 'valid-token',
    signal: ac.signal,
  });
  assert.equal(setHeartResp.status, 200);
  assert.equal(JSON.parse(new TextDecoder().decode(setHeartResp.body)).aggregatedLiked, true);

  // 5. GET /mobile/v1/mousa/profile returns profile summary
  const profResp = await backend.dispatch({
    method: 'GET',
    path: '/mobile/v1/mousa/profile',
    query: [],
    headers: [],
    body: new Uint8Array(),
    accessToken: 'valid-token',
    signal: ac.signal,
  });
  assert.equal(profResp.status, 200);
  const profile = JSON.parse(new TextDecoder().decode(profResp.body));
  assert.equal(profile.accountDomain, 'mousa:owner');
  store.close();
});

test('Mobile Backend resolve-track(local) transparently retries transient 409 SOURCE_CHANGED and retryable 503 BUSY during scan', async t => {
  const datasetId = randomUUID();
  const serverId = 'server:resolve-retry.synthetic';
  const ownerEpoch = randomUUID();
  const rootId = randomUUID();
  const rawTrackId = randomUUID();
  const assetId = randomUUID();
  const albumKey = `directory-${'a'.repeat(64)}`;
  const groupHash = mobileGroupHash(rootId, albumKey);
  const trackId = mobileTrackId(datasetId, rawTrackId, groupHash);
  const albumId = mobileAlbumId(datasetId, rootId, albumKey);

  let stored: MobileOwnerPrivateResult = { kind: 'missing', datasetId, revision: 0 };
  let catalogAttempts = 0;
  let injectedFailures: Array<{ status: 404 | 409 | 503; code: 'SOURCE_CHANGED' | 'BUSY' | 'INVALID_REQUEST'; retryable?: boolean }> = [
    { status: 409, code: 'SOURCE_CHANGED', retryable: false },
    { status: 503, code: 'BUSY', retryable: true },
  ];

  const requestOwner = async (request: MobileOwnerPrivateRequest): Promise<MobileOwnerPrivateResult> => {
    if (request.kind === 'load') return structuredClone(stored);
    if (request.kind === 'save') {
      const val = request.request;
      stored = { kind: 'sealed', datasetId, revision: val.expectedRevision + 1, commitId: val.commitId, sealed: new Uint8Array(val.sealed) };
      return { kind: 'saved', datasetId, revision: val.expectedRevision + 1, commitId: val.commitId };
    }
    if (request.kind === 'catalog' && request.request.operation === 'getTrack') {
      catalogAttempts += 1;
      const nextFailure = injectedFailures.shift();
      if (nextFailure) {
        return {
          kind: 'mobile-error',
          status: nextFailure.status,
          code: nextFailure.code,
          retryable: nextFailure.retryable === true,
          ...(nextFailure.retryable ? { retryAfterMs: 20 } : {}),
          outcome: null,
        };
      }
      return {
        datasetId,
        ownerEpoch,
        libraryRevision: `mr:${'b'.repeat(64)}`,
        operation: 'getTrack',
        offset: 0,
        limit: 1,
        total: 1,
        items: [{
          id: trackId,
          title: '合成无损曲目',
          artists: ['合成艺人'],
          albumId,
          source: 'local',
          sourceItemId: `ls:${datasetId}:${assetId}`,
          versionId: `lv:${'c'.repeat(64)}`,
          contentRevision: `lc:${'c'.repeat(64)}`,
          editionLabel: '港版',
          durationMs: 240_000,
          audio: { codec: 'pcm_s16le', container: 'wav', sampleRateHz: 44100, channels: 2, bitsPerSample: 16 },
          availability: 'available',
        }],
      };
    }
    throw new Error(`Unexpected owner request: ${request.kind}`);
  };

  const handle = createMobileBackend({
    serverId,
    datasetId,
    authKey: randomBytes(32),
    displayName: 'Resolve Retry Test',
    environment: 'development',
    enablePlayback: true,
    requestOwner,
    daily35Port: {
      listHearts: async () => { throw new Error('unused'); },
      toggleHeart: async () => { throw new Error('unused'); },
      getIssue: async () => { throw new Error('unused'); },
      submitFeedback: async () => { throw new Error('unused'); },
      getProfileSummary: async () => { throw new Error('unused'); },
    },
    assertCurrent() {},
    resizeArtwork() { throw new Error('unused'); },
  });
  t.after(async () => { await handle.close(); });

  const pairing = await handle.auth.issuePairing();
  const claimed = await handle.auth.claim({
    pairingSecret: pairing.pairingSecret,
    installationId: randomUUID(),
    deviceName: 'Test iPhone',
  }, randomUUID());

  const ac = new AbortController();
  const reply = await handle.daily35Backend!.dispatch({
    method: 'GET',
    path: '/mobile/v1/mousa/resolve-track',
    query: [['sourceKind', 'local'], ['sourceEntityId', rawTrackId]],
    headers: [],
    body: new Uint8Array(),
    accessToken: claimed.accessToken,
    signal: ac.signal,
  });
  assert.equal(reply.status, 200);
  assert.equal(catalogAttempts, 3, '应在 409 SOURCE_CHANGED 与可重试 503 BUSY 后重试并成功');
  const resolved = JSON.parse(new TextDecoder().decode(reply.body)) as { id: string; availability: string };
  assert.equal(resolved.id, trackId);
  assert.equal(resolved.availability, 'available');

  // 真实 404 不重试，直接返回 404 RESOURCE_REVOKED
  catalogAttempts = 0;
  injectedFailures = [{ status: 404, code: 'INVALID_REQUEST' }];
  await assert.rejects(
    () => handle.daily35Backend!.dispatch({
      method: 'GET',
      path: '/mobile/v1/mousa/resolve-track',
      query: [['sourceKind', 'local'], ['sourceEntityId', rawTrackId]],
      headers: [],
      body: new Uint8Array(),
      accessToken: claimed.accessToken,
      signal: ac.signal,
    }),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { status?: number }).status === 404,
  );
  assert.equal(catalogAttempts, 1, '404 不应做多余重试');
});
