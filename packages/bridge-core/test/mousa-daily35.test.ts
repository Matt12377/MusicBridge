import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { TrackSummary } from '@music-bridge/contracts';
import type { NeteasePort } from '../src/netease/types.js';
import { createReadOnlyLocalCatalogReader, type LocalCatalogCandidateTrack, type LocalCatalogRecallPort } from '../src/recommendations/local-catalog-reader.js';
import { computeRecordingIdentity } from '../src/recommendations/recording-identity.js';
import { MousaDaily35Service } from '../src/recommendations/service.js';
import { RecommendationsStore } from '../src/recommendations/store.js';

function makeTrack(id: string, title: string, artist: string, album = 'Album', durationMs = 240_000): TrackSummary {
  return {
    id,
    title,
    artists: [artist],
    album,
    durationMs,
    artworkUrl: `https://example.com/art/${id}.jpg`,
  };
}

function createFakeNetease(options: {
  likedTracks?: TrackSummary[];
  simiSongs?: Record<string, TrackSummary[]>;
  simiArtists?: Record<string, Array<{ id: string; name: string }>>;
  artistTopTracks?: Record<string, TrackSummary[]>;
  simiPlaylists?: Record<string, Array<{ id: string; name: string; trackCount: number }>>;
  playlistTracks?: Record<string, TrackSummary[]>;
  failGraph?: boolean;
  delaySimiMs?: number;
} = {}): {
  port: NeteasePort;
  dailyRecCalls: number;
  simiSongCalls: number;
} {
  let dailyRecCalls = 0;
  let simiSongCalls = 0;

  const port = {
    configured: true,
    async getAuthState() {
      return { status: 'authenticated', userId: 'u-1001' };
    },
    async getDailyRecommendations() {
      dailyRecCalls += 1;
      throw new Error('Mousa Daily 35 MUST NEVER call NetEase personalized getDailyRecommendations!');
    },
    async getLikedTracks() {
      const items = options.likedTracks ?? [];
      return { items, total: items.length, offset: 0, limit: 100, hasMore: false };
    },
    async getPlaylists() {
      return Object.entries(options.playlistTracks ?? {}).map(([id, tracks]) => ({
        id,
        name: `Playlist ${id}`,
        trackCount: tracks.length,
        creatorName: 'Tester',
      }));
    },
    async getPlaylist(id: string) {
      const items = options.playlistTracks?.[id] ?? [];
      return {
        id,
        name: `Playlist ${id}`,
        trackCount: items.length,
        tracks: { items, total: items.length, offset: 0, limit: 200, hasMore: false },
      };
    },
    async getSimilarTracks(trackId: string) {
      simiSongCalls += 1;
      if (options.delaySimiMs) {
        await new Promise(resolve => setTimeout(resolve, options.delaySimiMs));
      }
      if (options.failGraph) throw new Error('network offline');
      return options.simiSongs?.[trackId] ?? [];
    },
    async getSimilarArtists(artistId: string) {
      if (options.failGraph) throw new Error('network offline');
      return options.simiArtists?.[artistId] ?? [];
    },
    async getArtistTopTracks(artistId: string) {
      if (options.failGraph) throw new Error('network offline');
      return options.artistTopTracks?.[artistId] ?? [];
    },
    async getSimilarPlaylists(trackId: string) {
      if (options.failGraph) throw new Error('network offline');
      return options.simiPlaylists?.[trackId] ?? [];
    },
  } as unknown as NeteasePort;

  return {
    port,
    get dailyRecCalls() {
      return dailyRecCalls;
    },
    get simiSongCalls() {
      return simiSongCalls;
    },
  };
}

function createFakeLocalCatalog(tracks: readonly LocalCatalogCandidateTrack[]): LocalCatalogRecallPort {
  return {
    findByArtists(artistNames: readonly string[], limit: number) {
      const lower = new Set(artistNames.map(a => a.toLowerCase()));
      return tracks.filter(t => t.artists.some(a => lower.has(a.toLowerCase()))).slice(0, limit);
    },
    findByDecade(years: readonly number[], excludeArtists: ReadonlySet<string>, limit: number) {
      const decades = new Set(years.map(y => Math.floor(y / 10) * 10));
      return tracks
        .filter(t => t.year && decades.has(Math.floor(t.year / 10) * 10))
        .filter(t => !t.artists.some(a => excludeArtists.has(a.toLowerCase())))
        .slice(0, limit);
    },
    sampleDeepCuts(limit: number) {
      return tracks.slice(0, limit);
    },
    listAllPlayableTracks() {
      return tracks.filter(t => t.playableDirect && !t.isCueSegment);
    },
  };
}

test('Case 1: 1 NetEase heart + zero local audio + sufficient graph candidates -> 35 tracks without calling NetEase dailyRec', async () => {
  const store = new RecommendationsStore(':memory:');
  const seed = makeTrack('1000', '富士山下', '陈奕迅', 'What Going On');
  const candidates: TrackSummary[] = [];
  for (let i = 1; i <= 60; i += 1) {
    candidates.push(makeTrack(`200${i}`, `候选曲目 ${i}`, `独立歌手 ${i % 25}`, `专辑 ${i}`));
  }

  const fake = createFakeNetease({
    likedTracks: [seed],
    simiSongs: { '1000': candidates.slice(0, 30) },
    simiPlaylists: { '1000': [{ id: 'pl-1', name: 'Simi PL', trackCount: 30 }] },
    playlistTracks: { 'pl-1': candidates.slice(30, 60) },
  });

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1001',
    netease: fake.port,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(issue.status, 'ready');
  assert.equal(issue.items.length, 35);
  assert.equal(fake.dailyRecCalls, 0, 'Must never call NetEase personalized getDailyRecommendations');
  assert.ok(issue.items.slice(0, 10).some(item => item.slotTier === 'explore'), 'Top 10 must contain at least 1 explore track');
  assert.ok(issue.tierCounts.explore >= 1, 'Issue must include explore tier tracks');
  store.close();
});

test('Case 2: Only 7 playable candidates -> honestly returns 7 tracks without padding', async () => {
  const store = new RecommendationsStore(':memory:');
  const seed = makeTrack('1000', '红豆', '王菲');
  const seven = Array.from({ length: 7 }, (_, i) => makeTrack(`70${i}`, `精选 ${i + 1}`, `艺人 ${i + 1}`));

  const fake = createFakeNetease({
    likedTracks: [seed],
    simiSongs: { '1000': seven },
  });

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1002',
    netease: fake.port,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(issue.status, 'ready');
  assert.equal(issue.items.length, 7);
  assert.equal(new Set(issue.items.map(i => i.recording.recordingId)).size, 7);
  store.close();
});

test('Case 3: Local FLAC + NetEase same recording merges to 1 slot; Live & Cantonese/Mandarin versions stay separate', async () => {
  const studioLocal = computeRecordingIdentity({ title: '富士山下', artists: ['陈奕迅'], durationMs: 258_000 });
  const studioNetease = computeRecordingIdentity({ title: '富士山下', artists: ['陈奕迅'], durationMs: 259_000 });
  const liveVersion = computeRecordingIdentity({ title: '富士山下 (Live)', artists: ['陈奕迅'], durationMs: 265_000 });
  const mandarinVersion = computeRecordingIdentity({ title: '富士山下 (国语版)', artists: ['陈奕迅'], durationMs: 258_000 });
  const cantoneseVersion = computeRecordingIdentity({ title: '富士山下 (粤语版)', artists: ['陈奕迅'], durationMs: 258_000 });

  assert.equal(studioLocal.recordingId, studioNetease.recordingId, 'Same recording across sources must merge');
  assert.notEqual(studioLocal.recordingId, liveVersion.recordingId, 'Live version must keep separate recordingId');
  assert.notEqual(mandarinVersion.recordingId, cantoneseVersion.recordingId, 'Mandarin vs Cantonese version must keep separate recordingId');
  // Conservative language check: never guess Cantonese solely from artist or Traditional Chinese
  const ambiguousTrad = computeRecordingIdentity({ title: '紅豆', artists: ['陳奕迅'] });
  assert.equal(ambiguousTrad.language, 'unknown');

  const store = new RecommendationsStore(':memory:');
  const seed = makeTrack('900', '十年', '陈奕迅');
  const fake = createFakeNetease({
    likedTracks: [seed],
    simiSongs: {
      '900': [
        makeTrack('901', '富士山下', '陈奕迅', 'What Going On', 258_500),
        makeTrack('902', '富士山下 (Live)', '陈奕迅', 'DUO Concert', 265_000),
        makeTrack('903', '富士山下 (国语版)', '陈奕迅', '国语精选', 258_000),
      ],
    },
  });
  const localCatalog = createFakeLocalCatalog([
    {
      trackId: 'loc-flac-1',
      assetId: 'asset-flac-1',
      title: '富士山下',
      artists: ['陈奕迅'],
      album: 'What Going On',
      durationMs: 258_000,
      audioFormat: 'FLAC',
      isCueSegment: false,
      playableDirect: true,
    },
  ]);

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1003',
    netease: fake.port,
    localCatalog,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  const studioSlots = issue.items.filter(i => i.recording.recordingId === studioLocal.recordingId);
  assert.equal(studioSlots.length, 1, 'Merged local + NetEase recording must occupy only 1 slot');
  assert.ok(studioSlots[0]!.recording.sources.some(s => s.sourceKind === 'netease'));
  assert.ok(studioSlots[0]!.recording.sources.some(s => s.sourceKind === 'local'));
  assert.ok(issue.items.some(i => i.recording.recordingId === liveVersion.recordingId));
  assert.ok(issue.items.some(i => i.recording.recordingId === mandarinVersion.recordingId));
  store.close();
});

test('Case 4: Dual-client heart sync does not duplicate; removing 1 source recomputes state; album heart never fabricates track hearts', async () => {
  const store = new RecommendationsStore(':memory:');
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1004',
    now: () => Date.UTC(2026, 11, 7, 3, 0, 0),
  });

  const r1 = await service.toggleHeart({
    sourceKind: 'netease',
    sourceEntityId: '65766',
    entityLevel: 'track',
    liked: true,
    title: '富士山下',
    artists: ['陈奕迅'],
    durationMs: 258_000,
  });
  // Duplicate sync from same source + second source from local FLAC
  await service.toggleHeart({
    sourceKind: 'netease',
    sourceEntityId: '65766',
    entityLevel: 'track',
    liked: true,
    title: '富士山下',
    artists: ['陈奕迅'],
    durationMs: 258_000,
  });
  const r2 = await service.toggleHeart({
    sourceKind: 'local',
    sourceEntityId: 'local-65766',
    entityLevel: 'track',
    liked: true,
    title: '富士山下',
    artists: ['陈奕迅'],
    durationMs: 258_500,
    audioFormat: 'FLAC',
  });
  assert.equal(r1.recordingId, r2.recordingId);
  assert.deepEqual([...r2.activeSources].sort(), ['local', 'netease']);

  // Album-level heart must NOT fabricate track-level heart playlist entries
  await service.toggleHeart({
    sourceKind: 'local',
    sourceEntityId: 'album-99',
    entityLevel: 'album',
    liked: true,
    title: 'U87',
    artists: ['陈奕迅'],
  });
  const pageBefore = await service.listHearts();
  assert.equal(pageBefore.total, 1, 'Album heart must not fabricate track hearts');

  // Remove only NetEase heart -> recording stays hearted via local source
  const r3 = await service.toggleHeart({
    sourceKind: 'netease',
    sourceEntityId: '65766',
    entityLevel: 'track',
    liked: false,
    title: '富士山下',
    artists: ['陈奕迅'],
  });
  assert.equal(r3.aggregatedLiked, true);
  assert.deepEqual(r3.activeSources, ['local']);

  // Remove remaining local source -> aggregatedLiked becomes false
  const r4 = await service.toggleHeart({
    sourceKind: 'local',
    sourceEntityId: 'local-65766',
    entityLevel: 'track',
    liked: false,
    title: '富士山下',
    artists: ['陈奕迅'],
  });
  assert.equal(r4.aggregatedLiked, false);
  assert.equal((await service.listHearts()).total, 0);
  store.close();
});

test('Case 5: Concurrent Mac + iPhone first fetch single-flight, restart persistence, next-day rollover, and offline stale fallback with real date', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-daily35-test-'));
  const dbPath = path.join(tmpDir, 'recommendations.v1.sqlite');
  let nowMs = Date.UTC(2026, 11, 7, 2, 0, 0); // 2026-12-07 10:00 Asia/Shanghai

  const seed = makeTrack('500', '七里香', '周杰伦');
  const pool = Array.from({ length: 45 }, (_, i) => makeTrack(`55${i}`, `歌 ${i}`, `歌手 ${i % 20}`));
  const fake = createFakeNetease({
    likedTracks: [seed],
    simiSongs: { '500': pool },
    delaySimiMs: 40,
  });

  const store1 = new RecommendationsStore(dbPath);
  const service1 = new MousaDaily35Service({
    store: store1,
    getAccountDomain: () => 'netease:1005',
    netease: fake.port,
    now: () => nowMs,
  });

  // Concurrent Mac (desktop) + iPhone (mobile) first fetch
  const [macIssue, iosIssue] = await Promise.all([
    service1.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' }),
    service1.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'mobile' }),
  ]);
  assert.equal(macIssue.issueId, iosIssue.issueId);
  assert.equal(macIssue.recommendationDate, '2026-12-07');
  assert.equal(macIssue.revision, iosIssue.revision);
  assert.deepEqual(
    macIssue.items.map(i => i.recording.recordingId),
    iosIssue.items.map(i => i.recording.recordingId),
  );
  assert.equal(fake.simiSongCalls, 1, 'Single-flight must avoid duplicate candidate generation');
  store1.close();

  // Cold restart reads exact frozen issue from SQLite without regenerating
  const store2 = new RecommendationsStore(dbPath);
  const service2 = new MousaDaily35Service({
    store: store2,
    getAccountDomain: () => 'netease:1005',
    netease: fake.port,
    now: () => nowMs,
  });
  const reloaded = await service2.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(reloaded.issueId, macIssue.issueId);
  assert.deepEqual(
    reloaded.items.map(i => i.recording.recordingId),
    macIssue.items.map(i => i.recording.recordingId),
  );

  // Next day (2026-12-08) while OFFLINE -> stale_fallback preserves real prior date 2026-12-07!
  nowMs = Date.UTC(2026, 11, 8, 2, 0, 0);
  const offlineFake = createFakeNetease({ likedTracks: [seed], failGraph: true });
  const offlineService = new MousaDaily35Service({
    store: store2,
    getAccountDomain: () => 'netease:1005',
    netease: offlineFake.port,
    now: () => nowMs,
  });
  const stale = await offlineService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(stale.status, 'stale_fallback');
  assert.equal(stale.recommendationDate, '2026-12-07');

  // Next day (2026-12-08) when ONLINE -> generates fresh issue for 2026-12-08
  const day2Pool = Array.from({ length: 45 }, (_, i) => makeTrack(`88${i}`, `次日曲 ${i}`, `次日艺人 ${i % 20}`));
  const onlineDay2 = createFakeNetease({ likedTracks: [seed], simiSongs: { '500': day2Pool } });
  const onlineService2 = new MousaDaily35Service({
    store: store2,
    getAccountDomain: () => 'netease:1005',
    netease: onlineDay2.port,
    now: () => nowMs,
  });
  const day2Issue = await onlineService2.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(day2Issue.status, 'ready');
  assert.equal(day2Issue.recommendationDate, '2026-12-08');
  assert.notEqual(day2Issue.issueId, macIssue.issueId);

  store2.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Case 6: New heart later today leaves today frozen; dislike_recording immediately blocks and replaces ONLY that slot with revision++', async () => {
  const store = new RecommendationsStore(':memory:');
  const seed = makeTrack('600', '晴天', '周杰伦');
  const pool = Array.from({ length: 50 }, (_, i) => makeTrack(`66${i}`, `备选 ${i}`, `歌手 ${i % 25}`));
  const fake = createFakeNetease({ likedTracks: [seed], simiSongs: { '600': pool } });
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1006',
    netease: fake.port,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });

  const before = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(before.items.length, 35);
  assert.equal(before.revision, 1);

  // Add a brand new heart later today -> today's issue order & revision must remain unchanged
  await service.toggleHeart({
    sourceKind: 'local',
    sourceEntityId: 'new-heart-today',
    entityLevel: 'track',
    liked: true,
    title: '新红心歌',
    artists: ['新歌手'],
  });
  const afterNewHeart = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(afterNewHeart.revision, 1);
  assert.deepEqual(
    afterNewHeart.items.map(i => i.recording.recordingId),
    before.items.map(i => i.recording.recordingId),
  );

  // Dislike slot 3 -> ONLY slot 3 changes, revision becomes 2, disliked recording blocked
  const targetSlot = 3;
  const dislikedRecId = before.items[targetSlot]!.recording.recordingId;
  const fb = await service.submitFeedback({
    events: [
      {
        eventType: 'dislike_recording',
        recordingId: dislikedRecId,
        issueId: before.issueId,
        slotIndex: targetSlot,
        playbackOrigin: 'daily35',
        idempotencyKey: 'dislike-slot-3',
      },
    ],
    timeZone: 'Asia/Shanghai',
  });
  assert.deepEqual(fb.replacedSlots, [targetSlot]);
  assert.ok(fb.issue);
  assert.equal(fb.issue.revision, 2);
  assert.notEqual(fb.issue.items[targetSlot]!.recording.recordingId, dislikedRecId);
  for (let i = 0; i < before.items.length; i += 1) {
    if (i === targetSlot) continue;
    assert.equal(fb.issue.items[i]!.recording.recordingId, before.items[i]!.recording.recordingId);
  }
  assert.ok(store.getBlockedRecordingIds('netease:1006').has(dislikedRecId));
  store.close();
});

test('Case 7: system_interrupt, recording-workbench, and test-audition auto-set excludeFromLearning and never pollute profile', async () => {
  const store = new RecommendationsStore(':memory:');
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1007',
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });

  // Ensure recordings exist in identity table so JOIN succeeds
  for (const [id, title] of [['rec-a', 'A'], ['rec-b', 'B'], ['rec-c', 'C'], ['rec-d', 'D']] as const) {
    store.upsertRecordingWithSource({
      title,
      artists: ['Tester'],
      source: { sourceKind: 'netease', sourceEntityId: id, playable: true },
      nowMs: Date.UTC(2026, 11, 7, 1, 0, 0),
    });
  }
  const idFor = (title: string) => computeRecordingIdentity({ title, artists: ['Tester'] }).recordingId;
  const recA = idFor('A');
  const recB = idFor('B');
  const recC = idFor('C');
  const recD = idFor('D');

  await service.submitFeedback({
    events: [
      {
        eventType: 'system_interrupt',
        recordingId: recA,
        playbackOrigin: 'daily35',
        interruptReason: 'bluetooth',
        excludeFromLearning: false, // server MUST force true
      },
      {
        eventType: 'manual_skip',
        recordingId: recB,
        playbackOrigin: 'recording-workbench',
        listenedMs: 3000,
      },
      {
        eventType: 'effective_listen',
        recordingId: recC,
        playbackOrigin: 'test-audition',
        listenedMs: 60_000,
      },
      {
        eventType: 'effective_listen',
        recordingId: recD,
        playbackOrigin: 'daily35',
        listenedMs: 60_000,
      },
    ],
  });

  const activeEvents = store.getRecentLearningActivity('netease:1007', 0);
  assert.equal(activeEvents.length, 1, 'Only normal daily35 effective_listen should enter learning');
  assert.equal(activeEvents[0]!.recordingId, recD);
  store.close();
});

test('Case 8: Unplayable unsplit CUE segments are gated out on desktop/mobile unless playable fallback exists', async () => {
  const store = new RecommendationsStore(':memory:');
  const seed = makeTrack('800', '千千阙歌', '陈慧娴');
  const fake = createFakeNetease({
    likedTracks: [seed],
    simiSongs: {
      '800': [
        makeTrack('801', '夜机', '陈慧娴'), // playable NetEase fallback for CUE track!
      ],
    },
  });
  const localCatalog = createFakeLocalCatalog([
    {
      trackId: 'cue-unplayable-only',
      assetId: 'asset-cue-1',
      title: '仅未切分CUE',
      artists: ['陈慧娴'],
      audioFormat: 'FLAC',
      isCueSegment: true,
      playableDirect: false,
    },
    {
      trackId: 'cue-with-netease-fallback',
      assetId: 'asset-cue-2',
      title: '夜机',
      artists: ['陈慧娴'],
      audioFormat: 'FLAC',
      isCueSegment: true,
      playableDirect: false,
    },
    {
      trackId: 'direct-flac-track',
      assetId: 'asset-flac-3',
      title: '飘雪',
      artists: ['陈慧娴'],
      audioFormat: 'FLAC',
      isCueSegment: false,
      playableDirect: true,
    },
  ]);

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1008',
    netease: fake.port,
    localCatalog,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'mobile' });
  const titles = issue.items.map(i => i.recording.title);
  assert.ok(!titles.includes('仅未切分CUE'), 'Unplayable CUE-only track must be filtered out');
  assert.ok(titles.includes('夜机'), 'CUE track with playable NetEase fallback should remain playable');
  assert.ok(titles.includes('飘雪'), 'Direct playable FLAC should be included');
  store.close();
});

test('Case 9: Account switch strictly isolates hearts, daily issues, feedback, blocks, and profile summary', async () => {
  const store = new RecommendationsStore(':memory:');
  let currentDomain = 'netease:alice';
  const alicePool = Array.from({ length: 12 }, (_, i) => makeTrack(`a${i}`, `Alice Song ${i}`, `Alice Artist ${i}`));
  const bobPool = Array.from({ length: 10 }, (_, i) => makeTrack(`b${i}`, `Bob Song ${i}`, `Bob Artist ${i}`));

  const aliceNetease = createFakeNetease({
    likedTracks: [makeTrack('a-seed', 'Alice Seed', 'Alice Artist')],
    simiSongs: { 'a-seed': alicePool },
  });
  const bobNetease = createFakeNetease({
    likedTracks: [makeTrack('b-seed', 'Bob Seed', 'Bob Artist')],
    simiSongs: { 'b-seed': bobPool },
  });

  const aliceService = new MousaDaily35Service({
    store,
    getAccountDomain: () => currentDomain,
    netease: aliceNetease.port,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });
  const aliceIssue = await aliceService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  await aliceService.submitFeedback({
    events: [{ eventType: 'dislike_recording', recordingId: aliceIssue.items[0]!.recording.recordingId, playbackOrigin: 'daily35' }],
  });

  // Switch to Bob
  currentDomain = 'netease:bob';
  const bobService = new MousaDaily35Service({
    store,
    getAccountDomain: () => currentDomain,
    netease: bobNetease.port,
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });
  const bobIssue = await bobService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });

  assert.equal(aliceIssue.accountDomain, 'netease:alice');
  assert.equal(bobIssue.accountDomain, 'netease:bob');
  assert.notEqual(aliceIssue.issueId, bobIssue.issueId);
  assert.equal((await bobService.listHearts()).items.some(e => e.recording.title === 'Alice Seed'), false);
  assert.equal(store.getBlockedRecordingIds('netease:bob').size, 0);
  assert.equal(bobService.getProfileSummary().accountDomain, 'netease:bob');
  store.close();
});

test('Case 10: Global unheart with clearAllSources removes both local and NetEase hearts and propagates upstream unlike', async () => {
  const store = new RecommendationsStore(':memory:');
  const upstreamUnlikes: Array<{ trackId: string; liked: boolean }> = [];
  const fake = createFakeNetease({
    likedTracks: [makeTrack('60187', '天天看到你', '阿杜')],
  });
  fake.port.likeTrack = async (trackId, liked) => {
    upstreamUnlikes.push({ trackId, liked });
    return { liked };
  };
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'netease:1010',
    netease: fake.port,
    now: () => Date.UTC(2026, 11, 7, 3, 0, 0),
  });

  await service.syncExternalHearts({ force: true });
  const before = await service.listHearts();
  assert.equal(before.total, 1);

  // Unheart from the local copy of the same recording with clearAllSources: true
  const unheartRes = await service.toggleHeart(
    {
      sourceKind: 'local',
      sourceEntityId: 'mt:ds:local-60187:hash',
      entityLevel: 'track',
      liked: false,
      clearAllSources: true,
      title: '天天看到你',
      artists: ['阿杜'],
      durationMs: 235_893,
    },
    { propagateToUpstream: true },
  );
  assert.equal(unheartRes.aggregatedLiked, false);
  assert.deepEqual(unheartRes.activeSources, []);
  assert.equal((await service.listHearts()).total, 0);
  assert.deepEqual(upstreamUnlikes, [{ trackId: '60187', liked: false }]);
  store.close();
});

test('Case 11: Pure-local 7-channel recommender classifies HK-TW/Cantopop/Mandopop/JP-KR/Western/Live/80-90s without online tracks or CUE', () => {
  const store = new RecommendationsStore(':memory:');
  const localTracks: LocalCatalogCandidateTrack[] = [
    { trackId: 'l-1', assetId: 'a-1', title: '海阔天空', artists: ['BEYOND'], album: '乐与怒', year: 1993, audioFormat: 'FLAC', isCueSegment: false, playableDirect: true, relativePath: 'Beyond/1993-乐与怒[香港首版]/01.flac' },
    { trackId: 'l-2', assetId: 'a-2', title: '吻别', artists: ['张学友'], album: '吻别 国语', year: 1993, audioFormat: 'FLAC', isCueSegment: false, playableDirect: true, relativePath: '张学友/1993-吻别[台湾首版]/01.flac' },
    { trackId: 'l-3', assetId: 'a-3', title: '月亮代表我的心', artists: ['邓丽君'], album: '岛国之情歌', year: 1983, audioFormat: 'WAV', isCueSegment: false, playableDirect: true, relativePath: '邓丽君/1983-经典/01.wav' },
    { trackId: 'l-4', assetId: 'a-4', title: '渡口', artists: ['蔡琴'], album: '民歌蔡琴 XRCD', year: 1996, audioFormat: 'FLAC', isCueSegment: false, playableDirect: true, relativePath: '蔡琴/民歌蔡琴 XRCD/01.flac' },
    { trackId: 'l-5', assetId: 'a-5', title: 'First Love', artists: ['宇多田ヒカル'], album: 'First Love', year: 1999, audioFormat: 'FLAC', isCueSegment: false, playableDirect: true, relativePath: '日韩/宇多田光/01.flac' },
    { trackId: 'l-6', assetId: 'a-6', title: 'Hotel California (Live)', artists: ['Eagles'], album: 'Hell Freezes Over Live', year: 1994, audioFormat: 'FLAC', isCueSegment: false, playableDirect: true, relativePath: '欧美/Eagles/01.flac' },
    { trackId: 'l-7', assetId: 'a-7', title: '一生何求', artists: ['陳百強'], album: '一生何求', year: 1989, audioFormat: 'DSF', isCueSegment: false, playableDirect: true, relativePath: '陈百强/1989-SACD/01.dsf' },
    { trackId: 'l-cue', assetId: 'a-cue', title: '不可播CUE曲目', artists: ['BEYOND'], album: 'CUE', year: 1991, audioFormat: 'WAV', isCueSegment: true, playableDirect: false, relativePath: 'Beyond/cue.wav' },
  ];
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'local-default',
    localCatalog: createFakeLocalCatalog(localTracks),
    now: () => Date.UTC(2026, 11, 8, 2, 0, 0),
  });

  const canto = service.getLocalChannelPlaylist({ channelId: 'cantopop' });
  assert.ok(canto.items.some(i => i.localTrackId === 'l-1'));
  assert.ok(canto.items.some(i => i.localTrackId === 'l-7'));
  assert.equal(canto.items.some(i => i.localTrackId === 'l-cue'), false, 'must exclude unsplit CUE');
  assert.equal(canto.items.every(i => i.recording.sources.every(s => s.sourceKind === 'local')), true, 'strictly pure local');

  const hktw = service.getLocalChannelPlaylist({ channelId: 'hk-tw-pop' });
  assert.ok(hktw.items.some(i => i.localTrackId === 'l-2'));
  assert.ok(hktw.items.some(i => i.localTrackId === 'l-3'));

  const mando = service.getLocalChannelPlaylist({ channelId: 'mandopop' });
  assert.ok(mando.items.some(i => i.localTrackId === 'l-2'));
  assert.ok(mando.items.some(i => i.localTrackId === 'l-3'));

  const jpkr = service.getLocalChannelPlaylist({ channelId: 'jp-kr' });
  assert.deepEqual(jpkr.items.map(i => i.localTrackId), ['l-5']);

  const western = service.getLocalChannelPlaylist({ channelId: 'western' });
  assert.deepEqual(western.items.map(i => i.localTrackId), ['l-6']);

  const live = service.getLocalChannelPlaylist({ channelId: 'live-audiophile' });
  assert.ok(live.items.some(i => i.localTrackId === 'l-4'));
  assert.ok(live.items.some(i => i.localTrackId === 'l-6'));

  const era = service.getLocalChannelPlaylist({ channelId: 'golden-8090' });
  assert.equal(era.items.length, 7);

  const refreshed = service.getLocalChannelPlaylist({ channelId: 'golden-8090', refresh: true });
  assert.equal(refreshed.seedSalt, 1);
  store.close();
});

test('Case 12: Read-only local artwork resolver maps tracks to album-artwork-resources grid JPEGs and serves previews + batch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-art-test-'));
  try {
    const colPath = path.join(dir, 'collection.v1.sqlite');
    const resPath = `${colPath}.album-artwork-resources.sqlite`;

    const col = new DatabaseSync(colPath);
    col.exec(`
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT, source_root_id TEXT, relative TEXT, sha256 TEXT, data TEXT);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT, data TEXT);
      CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT);
    `);
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('a1', 'root-1', 'sr-1', '王菲/1994-天空/01-天空.flac', 'h1', '{}');
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('a2', 'root-1', 'sr-1', '王菲/1994-天空/02-棋子.flac', 'h2', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t1', 'a1', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t2', 'a2', '{}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t1', JSON.stringify({ fields: { title: '天空', artist: '王菲', album: '天空', year: '1994' } }));
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('t2', JSON.stringify({ fields: { title: '棋子', artist: '王菲', album: '天空', year: '1994' } }));
    col.close();

    const hashA = 'a'.repeat(64);
    const displayBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const gridBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7]);
    const combined = Buffer.concat([displayBytes, gridBytes]);
    const metadata = JSON.stringify({
      display: { mime: 'image/jpeg', bytes: displayBytes.byteLength },
      grid: { mime: 'image/jpeg', bytes: gridBytes.byteLength },
    });

    const res = new DatabaseSync(resPath);
    res.exec(`
      CREATE TABLE local_album_artwork_resources (content_hash TEXT PRIMARY KEY, metadata TEXT NOT NULL, jpeg BLOB NOT NULL, payload_bytes INTEGER NOT NULL);
      CREATE TABLE local_album_artwork_bindings (dataset_id TEXT NOT NULL, root_id TEXT NOT NULL, album_key TEXT NOT NULL, authority TEXT NOT NULL, membership TEXT NOT NULL, edition_id TEXT, representative_track_id TEXT, content_hash TEXT, evidence TEXT NOT NULL, revision INTEGER NOT NULL);
    `);
    res.prepare('INSERT INTO local_album_artwork_resources VALUES (?, ?, ?, ?)').run(hashA, metadata, combined, combined.byteLength);
    res.prepare('INSERT INTO local_album_artwork_bindings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'ds-1', 'root-1', 'directory-test', 'b'.repeat(64), 'c'.repeat(64), null, 't1', hashA,
      JSON.stringify({ independent: [{ relative: '王菲/1994-天空/folder.jpg' }], embedded: null }), 1,
    );
    res.close();

    const reader = createReadOnlyLocalCatalogReader(colPath);
    const tracks = reader.listAllPlayableTracks!();
    assert.equal(tracks.length, 2);
    assert.equal(tracks.find(t => t.trackId === 't1')?.artworkContentHash, hashA);
    assert.equal(tracks.find(t => t.trackId === 't2')?.artworkContentHash, hashA, 'sibling track in same album dir inherits cover hash');

    const store = new RecommendationsStore(':memory:');
    const service = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'local-default',
      localCatalog: reader,
      now: () => Date.UTC(2026, 11, 8, 4, 0, 0),
    });

    const previews = service.getLocalChannelPreviews();
    const hkTw = previews.channels.find(c => c.channelId === 'hk-tw-pop');
    assert.ok(hkTw);
    assert.deepEqual(hkTw.artworkHashes, [hashA]);

    const batch = service.getLocalArtworkBatch({ hashes: [hashA], trackIds: ['t2'] });
    const expectedDataUrl = `data:image/jpeg;base64,${gridBytes.toString('base64')}`;
    assert.equal(batch.items[hashA], expectedDataUrl, 'returns fast grid thumbnail slice');
    assert.equal(batch.items['track:t2'], expectedDataUrl, 'resolves sibling trackId to grid thumbnail');
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
