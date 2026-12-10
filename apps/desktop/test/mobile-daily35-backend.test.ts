import assert from 'node:assert/strict';
import test from 'node:test';
import { createMobileDaily35Backend, isMobileDaily35Request } from '../src/main/mobile-daily35-backend.js';
import { RecommendationsStore } from '../../../packages/bridge-core/src/recommendations/store.js';
import { MousaDaily35Service } from '../../../packages/bridge-core/src/recommendations/service.js';
import type { NeteasePort } from '../../../packages/bridge-core/src/netease/types.js';
import type { TrackSummary } from '@music-bridge/contracts';

function makeTrack(id: string, title: string, artist: string): TrackSummary {
  return { id, title, artists: [artist], album: 'Album', durationMs: 220_000 };
}

test('Mobile Daily 35 HTTP side-backend enforces auth, serves hearts/daily-35/feedback/profile with idempotent slot replacement', async () => {
  assert.equal(isMobileDaily35Request('GET', '/mobile/v1/mousa/hearts'), true);
  assert.equal(isMobileDaily35Request('POST', '/mobile/v1/mousa/hearts/toggle'), true);
  assert.equal(isMobileDaily35Request('GET', '/mobile/v1/mousa/daily-35'), true);
  assert.equal(isMobileDaily35Request('POST', '/mobile/v1/mousa/daily-35/feedback'), true);
  assert.equal(isMobileDaily35Request('GET', '/mobile/v1/mousa/profile'), true);
  assert.equal(isMobileDaily35Request('DELETE', '/mobile/v1/mousa/hearts'), false);

  const store = new RecommendationsStore(':memory:');
  const fakeNetease = {
    configured: true,
    async getLikedTracks() {
      return { items: [makeTrack('10', '晴天', '周杰伦')], total: 1, offset: 0, limit: 100, hasMore: false };
    },
    async getPlaylists() {
      return [];
    },
    async getSimilarTracks() {
      return Array.from({ length: 15 }, (_, i) => makeTrack(`20${i}`, `相似 ${i}`, `歌手 ${i}`));
    },
  } as unknown as NeteasePort;

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:mobile-test',
    netease: fakeNetease,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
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
  assert.equal(issue.items.length, 15);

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
  assert.equal(profile.accountDomain, 'netease:mobile-test');
  store.close();
});
