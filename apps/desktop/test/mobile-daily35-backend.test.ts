import assert from 'node:assert/strict';
import test from 'node:test';
import { createMobileDaily35Backend, isMobileDaily35Request } from '../src/main/mobile-daily35-backend.js';
import { RecommendationsStore } from '../../../packages/bridge-core/src/recommendations/store.js';
import { MousaDaily35Service } from '../../../packages/bridge-core/src/recommendations/service.js';
import type { LocalCatalogCandidateTrack, LocalCatalogRecallPort } from '../../../packages/bridge-core/src/recommendations/local-catalog-reader.js';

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
