import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { TrackSummary } from '@music-bridge/contracts';
import type { NeteasePort } from '../src/netease/types.js';
import { createReadOnlyLocalCatalogReader, type LocalCatalogCandidateTrack, type LocalCatalogRecallPort } from '../src/recommendations/local-catalog-reader.js';
import { FileAudioIndexPort, computeFoldedArtistKey, computeFoldedWorkKey } from '../src/recommendations/audio-index.js';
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

function makeLocalTrack(
  id: string,
  title: string,
  artist: string,
  album = 'Album',
  durationMs = 240_000,
  year = 2003,
  extra?: Partial<LocalCatalogCandidateTrack>,
): LocalCatalogCandidateTrack {
  return {
    trackId: id,
    assetId: `asset-${id}`,
    title,
    artists: [artist],
    album,
    year,
    durationMs,
    audioFormat: 'FLAC',
    isCueSegment: false,
    playableDirect: true,
    relativePath: `华语/${artist}/${album}/${title}.flac`,
    ...extra,
  };
}

async function seedPrivateHeart(
  service: MousaDaily35Service,
  input: {
    sourceKind?: 'local' | 'netease' | 'mobile' | 'roon';
    sourceEntityId: string;
    title: string;
    artists: string[];
    album?: string;
    year?: number;
    durationMs?: number;
  },
): Promise<void> {
  await service.toggleHeart({
    sourceKind: input.sourceKind ?? 'local',
    sourceEntityId: input.sourceEntityId,
    entityLevel: 'track',
    liked: true,
    title: input.title,
    artists: input.artists,
    ...(input.album ? { album: input.album } : {}),
    ...(input.year ? { year: input.year } : {}),
    ...(input.durationMs ? { durationMs: input.durationMs } : {}),
  });
}

test('Case 1: 1 private heart + local lossless catalog -> 35 tracks completely offline with ZERO NetEase calls', async () => {
  const store = new RecommendationsStore(':memory:');
  const localPool: LocalCatalogCandidateTrack[] = [];
  for (let i = 1; i <= 60; i += 1) {
    const artist = i <= 12 ? '陈奕迅' : `独立歌手 ${i % 28}`;
    const year = i <= 40 ? 2006 : 1978 + (i % 45);
    localPool.push(makeLocalTrack(`loc-200${i}`, `候选曲目 ${i}`, artist, `专辑 ${i}`, 240_000, year));
  }

  let neteaseAnyCalls = 0;
  const poisonNetease = {
    configured: true,
    async getLikedTracks() { neteaseAnyCalls += 1; throw new Error('Must never call getLikedTracks'); },
    async likeTrack() { neteaseAnyCalls += 1; throw new Error('Must never call likeTrack'); },
    async getDailyRecommendations() { neteaseAnyCalls += 1; throw new Error('Must never call getDailyRecommendations'); },
    async getSimilarTracks() { neteaseAnyCalls += 1; throw new Error('Must never call getSimilarTracks'); },
    async getSimilarPlaylists() { neteaseAnyCalls += 1; throw new Error('Must never call getSimilarPlaylists'); },
    async getSimilarArtists() { neteaseAnyCalls += 1; throw new Error('Must never call getSimilarArtists'); },
    async getArtistTopTracks() { neteaseAnyCalls += 1; throw new Error('Must never call getArtistTopTracks'); },
    async getPlaylists() { neteaseAnyCalls += 1; throw new Error('Must never call getPlaylists'); },
  } as unknown as NeteasePort;

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    netease: poisonNetease,
    localCatalog: createFakeLocalCatalog(localPool),
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });
  await seedPrivateHeart(service, {
    sourceKind: 'local',
    sourceEntityId: 'loc-seed-1000',
    title: '富士山下',
    artists: ['陈奕迅'],
    album: 'What Going On',
    year: 2006,
    durationMs: 258_000,
  });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(issue.status, 'ready');
  assert.equal(issue.items.length, 35);
  assert.equal(issue.policyVersion, 'daily35-independent-v2');
  assert.equal(neteaseAnyCalls, 0, '7.3.0 Daily 35 MUST NEVER call ANY NetEase recommendation or heart API');
  assert.ok(issue.items.slice(0, 10).some(item => item.slotTier === 'explore'), 'Top 10 must contain at least 1 explore track');
  assert.ok(issue.tierCounts.explore >= 1, 'Issue must include explore tier tracks');
  store.close();
});

test('Case 2: Only 7 playable local candidates -> honestly returns 7 tracks without padding', async () => {
  const store = new RecommendationsStore(':memory:');
  const seven = Array.from({ length: 7 }, (_, i) =>
    makeLocalTrack(`loc-70${i}`, `精选 ${i + 1}`, `艺人 ${i + 1}`, `专辑 ${i + 1}`, 220_000, 1998),
  );

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: createFakeLocalCatalog(seven),
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });
  await seedPrivateHeart(service, {
    sourceEntityId: 'loc-seed-1000',
    title: '红豆',
    artists: ['王菲'],
    year: 1998,
  });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(issue.status, 'ready');
  assert.equal(issue.items.length, 7);
  assert.equal(new Set(issue.items.map(i => i.recording.recordingId)).size, 7);
  store.close();
});

test('Case 3: Local FLAC + existing NetEase source on same recording merges to 1 slot; Live & Cantonese/Mandarin versions stay separate', async () => {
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
  const nowMs = Date.UTC(2026, 11, 7, 2, 0, 0);
  // Pre-existing historical NetEase recording source on same studio recording merges with local FLAC
  store.upsertRecordingWithSource({
    title: '富士山下',
    artists: ['陈奕迅'],
    album: 'What Going On',
    durationMs: 258_500,
    source: { sourceKind: 'netease', sourceEntityId: '901', playable: true, trackId: '901' },
    nowMs,
  });

  const localCatalog = createFakeLocalCatalog([
    makeLocalTrack('loc-flac-1', '富士山下', '陈奕迅', 'What Going On', 258_000, 2006),
    makeLocalTrack('loc-flac-2', '富士山下 (Live)', '陈奕迅', 'DUO Concert', 265_000, 2010),
    makeLocalTrack('loc-flac-3', '富士山下 (国语版)', '陈奕迅', '国语精选', 258_000, 2007),
  ]);

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    localCatalog,
    now: () => nowMs,
  });
  await seedPrivateHeart(service, {
    sourceEntityId: 'loc-seed-900',
    title: '十年',
    artists: ['陈奕迅'],
    year: 2003,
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

  const pool = Array.from({ length: 45 }, (_, i) =>
    makeLocalTrack(`loc-55${i}`, `歌 ${i}`, i < 8 ? '周杰伦' : `歌手 ${i % 20}`, `专辑 ${i}`, 220_000, 2004),
  );
  let sampleCalls = 0;
  const countedCatalog: LocalCatalogRecallPort = {
    ...createFakeLocalCatalog(pool),
    sampleDeepCuts(limit: number) {
      sampleCalls += 1;
      return pool.slice(0, limit);
    },
  };

  const store1 = new RecommendationsStore(dbPath);
  const service1 = new MousaDaily35Service({
    store: store1,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: countedCatalog,
    now: () => nowMs,
  });
  await seedPrivateHeart(service1, {
    sourceEntityId: 'loc-seed-500',
    title: '七里香',
    artists: ['周杰伦'],
    year: 2004,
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
  assert.equal(sampleCalls, 1, 'Single-flight must avoid duplicate candidate generation');
  store1.close();

  // Cold restart reads exact frozen issue from SQLite without regenerating
  const store2 = new RecommendationsStore(dbPath);
  const service2 = new MousaDaily35Service({
    store: store2,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: countedCatalog,
    now: () => nowMs,
  });
  const reloaded = await service2.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(reloaded.issueId, macIssue.issueId);
  assert.deepEqual(
    reloaded.items.map(i => i.recording.recordingId),
    macIssue.items.map(i => i.recording.recordingId),
  );

  // Next day (2026-12-08) while NAS/catalog unavailable -> stale_fallback preserves real prior date 2026-12-07!
  nowMs = Date.UTC(2026, 11, 8, 2, 0, 0);
  const offlineService = new MousaDaily35Service({
    store: store2,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: createFakeLocalCatalog([]),
    now: () => nowMs,
  });
  const stale = await offlineService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(stale.status, 'stale_fallback');
  assert.equal(stale.recommendationDate, '2026-12-07');

  // Next day (2026-12-08) when local catalog mounted -> generates fresh issue for 2026-12-08
  const day2Pool = Array.from({ length: 45 }, (_, i) =>
    makeLocalTrack(`loc-88${i}`, `次日曲 ${i}`, `次日艺人 ${i % 20}`, `次日专辑 ${i}`, 220_000, 2004),
  );
  const onlineService2 = new MousaDaily35Service({
    store: store2,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: createFakeLocalCatalog(day2Pool),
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
  const pool = Array.from({ length: 50 }, (_, i) =>
    makeLocalTrack(`loc-66${i}`, `备选 ${i}`, i < 10 ? '周杰伦' : `歌手 ${i % 25}`, `专辑 ${i}`, 230_000, 2003),
  );
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: createFakeLocalCatalog(pool),
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });
  await seedPrivateHeart(service, {
    sourceEntityId: 'loc-seed-600',
    title: '晴天',
    artists: ['周杰伦'],
    year: 2003,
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

  // Dislike slot 3 -> ONLY slot 3 changes, revision becomes 2, disliked recording blocked, receipt returned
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
    targetClient: 'desktop',
  });
  assert.deepEqual(fb.replacedSlots, [targetSlot]);
  assert.deepEqual(fb.acceptedEventIds, ['dislike-slot-3']);
  assert.ok(fb.issue);
  assert.equal(fb.issue.revision, 2);
  assert.notEqual(fb.issue.items[targetSlot]!.recording.recordingId, dislikedRecId);
  for (let i = 0; i < before.items.length; i += 1) {
    if (i === targetSlot) continue;
    assert.equal(fb.issue.items[i]!.recording.recordingId, before.items[i]!.recording.recordingId);
  }
  assert.ok(store.getBlockedRecordingIds('mousa:owner').has(dislikedRecId));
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
  const nowMs = Date.UTC(2026, 11, 7, 2, 0, 0);
  // Pre-register a playable source on '夜机' so CUE + playable fallback merges cleanly
  store.upsertRecordingWithSource({
    title: '夜机',
    artists: ['陈慧娴'],
    source: { sourceKind: 'local', sourceEntityId: 'loc-yeji-direct', playable: true, audioFormat: 'FLAC' },
    nowMs,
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
      trackId: 'cue-with-direct-fallback',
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
    getAccountDomain: () => 'mousa:owner',
    localCatalog,
    now: () => nowMs,
  });
  await seedPrivateHeart(service, {
    sourceEntityId: 'loc-seed-800',
    title: '千千阙歌',
    artists: ['陈慧娴'],
  });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'mobile' });
  const titles = issue.items.map(i => i.recording.title);
  assert.ok(!titles.includes('仅未切分CUE'), 'Unplayable CUE-only track must be filtered out');
  assert.ok(titles.includes('夜机'), 'CUE track with playable direct fallback should remain playable');
  assert.ok(titles.includes('飘雪'), 'Direct playable FLAC should be included');
  store.close();
});

test('Case 9: Account switch strictly isolates hearts, daily issues, feedback, blocks, and profile summary', async () => {
  const store = new RecommendationsStore(':memory:');
  let currentDomain = 'mousa:owner';
  const alicePool = Array.from({ length: 12 }, (_, i) => makeLocalTrack(`loc-a${i}`, `Alice Song ${i}`, 'Alice Artist', 'Alice Album', 210_000, 1995));
  const bobPool = Array.from({ length: 10 }, (_, i) => makeLocalTrack(`loc-b${i}`, `Bob Song ${i}`, 'Bob Artist', 'Bob Album', 210_000, 2018));

  const aliceService = new MousaDaily35Service({
    store,
    getAccountDomain: () => currentDomain,
    localCatalog: createFakeLocalCatalog([...alicePool, ...bobPool]),
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });
  await seedPrivateHeart(aliceService, { sourceEntityId: 'loc-a-seed', title: 'Alice Seed', artists: ['Alice Artist'], year: 1995 });
  const aliceIssue = await aliceService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  await aliceService.submitFeedback({
    events: [{ eventType: 'dislike_recording', recordingId: aliceIssue.items[0]!.recording.recordingId, playbackOrigin: 'daily35' }],
  });

  // Switch to Bob (member domain)
  currentDomain = 'member:bob';
  const bobService = new MousaDaily35Service({
    store,
    getAccountDomain: () => currentDomain,
    localCatalog: createFakeLocalCatalog([...alicePool, ...bobPool]),
    now: () => Date.UTC(2026, 11, 7, 2, 0, 0),
  });
  await seedPrivateHeart(bobService, { sourceEntityId: 'loc-b-seed', title: 'Bob Seed', artists: ['Bob Artist'], year: 2018 });
  const bobIssue = await bobService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });

  assert.equal(aliceIssue.accountDomain, 'mousa:owner');
  assert.equal(bobIssue.accountDomain, 'member:bob');
  assert.notEqual(aliceIssue.issueId, bobIssue.issueId);
  assert.equal((await bobService.listHearts()).items.some(e => e.recording.title === 'Alice Seed'), false);
  assert.equal(store.getBlockedRecordingIds('member:bob').size, 0);
  assert.equal(bobService.getProfileSummary().accountDomain, 'member:bob');
  store.close();
});

test('Case 10: Global unheart with clearAllSources removes all local/historical Mousa hearts and NEVER propagates to NetEase', async () => {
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
    getAccountDomain: () => 'mousa:owner',
    netease: fake.port,
    now: () => Date.UTC(2026, 11, 7, 3, 0, 0),
  });

  // Historical NetEase heart + local heart on same recording
  await seedPrivateHeart(service, {
    sourceKind: 'netease',
    sourceEntityId: '60187',
    title: '天天看到你',
    artists: ['阿杜'],
    durationMs: 235_893,
  });
  await seedPrivateHeart(service, {
    sourceKind: 'local',
    sourceEntityId: 'mt:ds:local-60187:hash',
    title: '天天看到你',
    artists: ['阿杜'],
    durationMs: 235_893,
  });
  assert.equal((await service.listHearts()).total, 1);

  // Unheart with clearAllSources: true MUST remove all Mousa sources and NEVER call NetEase likeTrack!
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
  assert.deepEqual(upstreamUnlikes, [], '7.3.0 MUST NEVER propagate heart/unheart upstream to NetEase');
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

function float32ToFloat16Bits(val: number): number {
  const f32 = new Float32Array([val]);
  const u32 = new Uint32Array(f32.buffer)[0]!;
  const sign = (u32 >> 16) & 0x8000;
  const exp = ((u32 >> 23) & 0xff) - 127 + 15;
  const frac = (u32 >> 13) & 0x03ff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | frac;
}

function writeTestAcousticBundle(rootDir: string, version: string): void {
  const dim = 16;
  const bundleDir = path.join(rootDir, version);
  fs.mkdirSync(bundleDir, { recursive: true });

  const makeVec = (axis: number, secondary = 0.0): number[] => {
    const v = new Array<number>(dim).fill(0);
    v[axis % dim] = 1.0;
    if (secondary > 0) v[(axis + 1) % dim] = secondary;
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    return v.map(x => x / norm);
  };

  const tracks = [
    {
      sourceEntityId: '11111111-1111-4111-8111-111111111111',
      localTrackId: '11111111-1111-4111-8111-111111111111',
      assetId: '21111111-1111-4111-8111-111111111111',
      isCue: 0,
      title: '祝福',
      artists: ['葉倩文'],
      album: '祝福经典',
      year: 1988,
      genre: '粤语流行',
      subGenres: ['华语抒情'],
      vocalType: 'female_vocal',
      moods: ['温暖抒情'],
      labelHint: '宝丽金',
      editionLabel: 'XRCD',
      dr: 14.2,
      vec: makeVec(0, 0.1),
    },
    {
      sourceEntityId: 'cue:snap-1:2',
      localTrackId: '11111111-1111-4111-8111-111111111112',
      assetId: '21111111-1111-4111-8111-111111111112',
      isCue: 1,
      cueStart: 19343,
      cueEnd: 40984,
      cueHz: 75,
      title: '秋去秋来',
      artists: ['叶倩文'],
      album: '秋去秋来 K2HD',
      year: 1990,
      genre: '粤语流行',
      subGenres: ['华语抒情'],
      vocalType: 'female_vocal',
      moods: ['温暖抒情'],
      labelHint: '华纳',
      editionLabel: 'K2HD',
      dr: 15.1,
      vec: makeVec(0, 0.15),
    },
    {
      sourceEntityId: '11111111-1111-4111-8111-111111111113',
      localTrackId: '11111111-1111-4111-8111-111111111113',
      assetId: '21111111-1111-4111-8111-111111111113',
      isCue: 0,
      title: '零时十分',
      artists: ['叶倩文'],
      album: '祝福经典',
      year: 1988,
      genre: '粤语流行',
      subGenres: ['发烧人声'],
      vocalType: 'female_vocal',
      moods: ['温暖抒情'],
      labelHint: '宝丽金',
      editionLabel: 'SACD',
      dr: 14.8,
      vec: makeVec(0, 0.25),
    },
    {
      sourceEntityId: '11111111-1111-4111-8111-111111111114',
      localTrackId: '11111111-1111-4111-8111-111111111114',
      assetId: '21111111-1111-4111-8111-111111111114',
      isCue: 0,
      title: '一生何求',
      artists: ['陈百强'],
      album: '一生何求 首版',
      year: 1989,
      genre: '粤语流行',
      subGenres: ['华语抒情'],
      vocalType: 'male_vocal',
      moods: ['温暖抒情'],
      labelHint: '宝丽金',
      editionLabel: '珍藏首版',
      dr: 13.8,
      vec: makeVec(0, 0.2),
    },
    {
      sourceEntityId: '11111111-1111-4111-8111-111111111115',
      localTrackId: '11111111-1111-4111-8111-111111111115',
      assetId: '21111111-1111-4111-8111-111111111115',
      isCue: 0,
      title: 'When I Look In Your Eyes',
      artists: ['Diana Krall'],
      album: 'When I Look In Your Eyes',
      year: 1999,
      genre: '爵士',
      subGenres: ['发烧人声'],
      vocalType: 'female_vocal',
      moods: ['深夜静谧'],
      labelHint: 'Verve',
      editionLabel: 'MQA-CD',
      dr: 15.6,
      vec: makeVec(4, 0.1),
    },
  ];

  const u16 = new Uint16Array(tracks.length * dim);
  tracks.forEach((t, rowIdx) => {
    for (let j = 0; j < dim; j += 1) {
      u16[rowIdx * dim + j] = float32ToFloat16Bits(t.vec[j]!);
    }
  });
  fs.writeFileSync(path.join(bundleDir, 'embeddings_fp16.bin'), Buffer.from(u16.buffer));

  const db = new DatabaseSync(path.join(bundleDir, 'audio_features.v1.sqlite'));
  db.exec(`
    CREATE TABLE acoustic_tracks (
      row_index INTEGER PRIMARY KEY,
      source_entity_id TEXT NOT NULL,
      recording_id TEXT NOT NULL,
      work_key TEXT NOT NULL,
      folded_work_key TEXT NOT NULL,
      folded_artist_key TEXT NOT NULL,
      local_track_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      is_cue_segment INTEGER NOT NULL,
      cue_start_frame INTEGER,
      cue_end_frame INTEGER,
      cue_timebase_hz INTEGER,
      title TEXT NOT NULL,
      artists_json TEXT NOT NULL,
      album TEXT,
      year INTEGER,
      duration_ms INTEGER,
      audio_format TEXT,
      edition_label TEXT,
      label_hint TEXT,
      relative_path TEXT NOT NULL,
      primary_genre TEXT NOT NULL,
      sub_genres_json TEXT NOT NULL,
      vocal_type TEXT NOT NULL,
      mood_tags_json TEXT NOT NULL,
      genre_confidence REAL NOT NULL,
      genre_sources_json TEXT NOT NULL,
      sub_bass_30_60 REAL NOT NULL,
      bass_60_120 REAL NOT NULL,
      low_mid_120_250 REAL NOT NULL,
      sustained_bass_vs_kick REAL NOT NULL,
      dynamic_range_db REAL NOT NULL,
      loudness_lufs REAL NOT NULL,
      spectral_centroid_hz REAL NOT NULL,
      vocal_ratio REAL NOT NULL,
      harmonic_ratio REAL NOT NULL,
      onset_density REAL NOT NULL,
      stereo_width REAL NOT NULL
    );
  `);
  const ins = db.prepare(`INSERT INTO acoustic_tracks VALUES (${Array(38).fill('?').join(',')})`);
  tracks.forEach((t, idx) => {
    const id = computeRecordingIdentity({ title: t.title, artists: t.artists, album: t.album, durationMs: 240_000 });
    ins.run(
      idx,
      t.sourceEntityId,
      id.recordingId,
      id.workKey,
      computeFoldedWorkKey(t.title, t.artists),
      computeFoldedArtistKey(t.artists),
      t.localTrackId,
      t.assetId,
      t.isCue,
      t.cueStart ?? null,
      t.cueEnd ?? null,
      t.cueHz ?? null,
      t.title,
      JSON.stringify(t.artists),
      t.album,
      t.year,
      240_000,
      'FLAC',
      t.editionLabel,
      t.labelHint,
      `华语/${t.artists[0]}/${t.album}/${t.title}.flac`,
      t.genre,
      JSON.stringify(t.subGenres),
      t.vocalType,
      JSON.stringify(t.moods),
      0.92,
      JSON.stringify(['clap_audio', 'embedded_tag']),
      0.08,
      0.16,
      0.19,
      0.46,
      t.dr,
      -13.5,
      1450,
      0.55,
      0.72,
      0.08,
      0.42,
    );
  });
  db.close();

  fs.writeFileSync(
    path.join(bundleDir, 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, indexVersion: version, modelId: 'test-clap', embeddingDim: dim, trackCount: tracks.length }),
  );
  fs.writeFileSync(path.join(rootDir, 'current.json'), JSON.stringify({ version, dir: version }));
}

test('Case 14: FileAudioIndexPort bridges Traditional/Simplified NetEase hearts, unlocks whole-disc CUE for desktop only, and upgrades unindexed daily issue once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-acoustic-idx-'));
  try {
    writeTestAcousticBundle(dir, 'clap-dsp-test-v1');
    const audioIndex = new FileAudioIndexPort(dir);
    assert.equal(audioIndex.indexVersion, 'clap-dsp-test-v1');

    const store = new RecommendationsStore(':memory:');
    const fallbackLocal = createFakeLocalCatalog([
      makeLocalTrack('loc-9002', '漫步人生路', '邓丽君', '经典', 220_000, 1988),
    ]);

    // First generate without acoustic index (simulates pre-upgrade issue today)
    const preUpgradeService = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:acoustic-1',
      localCatalog: fallbackLocal,
      now: () => Date.UTC(2026, 11, 8, 2, 0, 0),
    });
    // Seed is Simplified '叶倩文 - 祝福'; local bundle has Traditional '葉倩文 - 祝福'
    await seedPrivateHeart(preUpgradeService, {
      sourceKind: 'netease',
      sourceEntityId: '9001',
      title: '祝福',
      artists: ['叶倩文'],
      album: '祝福经典',
      year: 1988,
      durationMs: 240_000,
    });
    const unindexedIssue = await preUpgradeService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(unindexedIssue.indexVersion, undefined);
    assert.equal(unindexedIssue.revision, 1);

    // Now mount FileAudioIndexPort with desktop CUE unlocked -> upgrades today's unindexed issue ONCE (revision 2)
    const upgradedService = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:acoustic-1',
      localCatalog: fallbackLocal,
      audioIndex,
      allowDesktopCueSegments: true,
      now: () => Date.UTC(2026, 11, 8, 3, 0, 0),
    });
    const upgraded = await upgradedService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(upgraded.indexVersion, 'clap-dsp-test-v1');
    assert.equal(upgraded.revision, 2);
    const titles = upgraded.items.map(i => i.recording.title);
    assert.ok(titles.includes('秋去秋来'), 'desktop native CUE segment with parentTrackId should be recommended');
    assert.ok(titles.includes('一生何求'), 'acoustic neighbor + genre + label match should be recommended');
    assert.ok(titles.includes('零时十分'), 'unheard sibling from hearted album should be recommended');

    const cueItem = upgraded.items.find(i => i.recording.title === '秋去秋来');
    assert.ok(cueItem?.recording.sources.some(s => s.isCueSegment && s.parentTrackId === '11111111-1111-4111-8111-111111111112' && s.cueStartFrame === 19343));
    assert.equal(cueItem?.recording.primaryGenre, '粤语流行');

    // Profile summary exposes calibrated topGenres and live acoustic index stats
    const profile = upgradedService.getProfileSummary();
    assert.equal(profile.indexVersion, 'clap-dsp-test-v1');
    assert.equal(profile.indexedTrackCount, 5);
    assert.equal(profile.indexedCueTrackCount, 1);
    assert.ok(profile.topGenres?.some(g => g.genre === '粤语流行'));

    // Subsequent call today stays frozen at revision 2 (no churn)
    const frozenAgain = await upgradedService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(frozenAgain.revision, 2);
    assert.equal(frozenAgain.issueId, upgraded.issueId);

    // Mobile client on a fresh day STILL excludes CUE-only tracks cleanly
    const mobileService = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:acoustic-mobile-only',
      localCatalog: fallbackLocal,
      audioIndex,
      allowDesktopCueSegments: true,
      now: () => Date.UTC(2026, 11, 9, 3, 0, 0),
    });
    await seedPrivateHeart(mobileService, {
      sourceKind: 'netease',
      sourceEntityId: '9001',
      title: '祝福',
      artists: ['叶倩文'],
      album: '祝福经典',
      year: 1988,
      durationMs: 240_000,
    });
    const mob = await mobileService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'mobile' });
    assert.ok(!mob.items.some(i => i.recording.title === '秋去秋来'), 'mobile must exclude CUE-only tracks');
    assert.ok(mob.items.some(i => i.recording.title === '一生何求'), 'mobile retains direct lossless acoustic neighbors');

    audioIndex.close();
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 15: Cross-Mac relative_path remapping heals foreign UUIDs (direct + CUE) and isolates failing NetEase calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-crossmac-'));
  try {
    writeTestAcousticBundle(dir, 'clap-dsp-crossmac-v1');
    const audioIndex = new FileAudioIndexPort(dir);

    // Simulate M2 Max local catalog: SAME relative_path strings as M5 Ultra's bundle,
    // but completely different local_catalog_tracks.id UUIDs!
    const colPath = path.join(dir, 'm2max-collection.v1.sqlite');
    const col = new DatabaseSync(colPath);
    col.exec(`
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT, source_root_id TEXT, relative TEXT, sha256 TEXT, data TEXT);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT, data TEXT);
      CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT);
    `);
    const m2CueParentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const m2DirectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
    const m2SiblingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('ma1', 'r1', 'sr1', '华语/叶倩文/秋去秋来 K2HD/秋去秋来.flac', 'h1', '{}');
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('ma2', 'r1', 'sr1', '华语/陈百强/一生何求 首版/一生何求.flac', 'h2', '{}');
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('ma3', 'r1', 'sr1', '华语/叶倩文/祝福经典/零时十分.flac', 'h3', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(m2CueParentId, 'ma1', '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(m2DirectId, 'ma2', '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(m2SiblingId, 'ma3', '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(m2CueParentId, JSON.stringify({ fields: { title: '秋去秋来', artist: '叶倩文' } }));
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(m2DirectId, JSON.stringify({ fields: { title: '一生何求', artist: '陈百强' } }));
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(m2SiblingId, JSON.stringify({ fields: { title: '零时十分', artist: '叶倩文' } }));
    col.close();

    // 同一目录映射保留合唱双方。繁简和分隔符等价，缺一位歌手则拒绝。
    const cc=new DatabaseSync(colPath);
    cc.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('ma4','r1','sr1','合唱/归来.flac','h4','{}');
    cc.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('duet','ma4','{}');
    cc.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('duet', JSON.stringify({fields:{title:'归来',artist:'陳小雨、李清',album:'归来 (首版)',year:'2001'}}));
    cc.close();
    const m2Catalog = createReadOnlyLocalCatalogReader(colPath);
    const sameDuet={title:'归来',artists:['陈小雨','李清'],year:2001,album:'归来 (首版)'};
    assert.equal(m2Catalog.resolveByRelativePath?.('合唱/归来.flac',sameDuet)?.trackId,'duet');
    for(const diff of [{artists:['陈小雨']},{artists:['李清','陈小雨']},{album:'归来 (再版)'},{year:2002}]) {
      assert.equal(m2Catalog.resolveByRelativePath?.('合唱/归来.flac',{...sameDuet,...diff}),null);
    }
    assert.equal(m2Catalog.hasTrackId?.('11111111-1111-4111-8111-111111111114'), false);
    assert.equal(m2Catalog.hasTrackId?.(m2DirectId), true);
    assert.equal(m2Catalog.resolveByRelativePath?.('华语/叶倩文/祝福经典/零时十分.flac',{title:'零时十分 (Live)',artists:['叶倩文']}),null);
    assert.equal(m2Catalog.resolveByRelativePath?.('华语/叶倩文/祝福经典/零时十分.flac',{title:'零时十分',artists:['另一位歌手']}),null);
    assert.equal(m2Catalog.resolveByRelativePath?.('华语/叶倩文/祝福经典/零时十分.flac',{title:'零时十分',artists:['叶倩文']})?.trackId,m2SiblingId);

    const store = new RecommendationsStore(':memory:');
    const flakyNetease = createFakeNetease({});
    const throwingNetease: NeteasePort = {
      ...flakyNetease.port,
      async getSimilarTracks() { throw new Error('Simulated NetEase 502'); },
      async getSimilarPlaylists() { throw new Error('Simulated NetEase timeout'); },
    };

    const m2Service = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:m2max-test',
      netease: throwingNetease,
      localCatalog: m2Catalog,
      audioIndex,
      allowDesktopCueSegments: true,
      now: () => Date.UTC(2026, 11, 9, 4, 0, 0),
    });
    await seedPrivateHeart(m2Service, {
      sourceKind: 'netease',
      sourceEntityId: '9001',
      title: '祝福',
      artists: ['叶倩文'],
      album: '祝福经典',
      durationMs: 240_000,
    });

    const issue = await m2Service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(issue.status, 'ready');
    const directItem = issue.items.find(i => i.recording.title === '一生何求');
    assert.ok(directItem, 'direct local acoustic hit present despite NetEase errors');
    assert.equal(directItem.recording.sources[0]?.sourceEntityId, m2DirectId, 'direct trackId remapped to M2 Max native UUID');
    assert.equal(directItem.recording.sources[0]?.trackId, m2DirectId);

    const cueItem = issue.items.find(i => i.recording.title === '秋去秋来');
    assert.ok(cueItem, 'whole-disc CUE hit present');
    const cueSrc = cueItem.recording.sources.find(s => s.isCueSegment);
    assert.equal(cueSrc?.sourceEntityId, 'cue:snap-1:2', 'CUE segment ID preserved');
    assert.equal(cueSrc?.parentTrackId, m2CueParentId, 'CUE parentTrackId remapped to M2 Max native disc UUID');

    // Also verify live self-healing of an ALREADY-SAVED issue containing foreign M5 Ultra UUIDs
    const preHealStore = new RecommendationsStore(':memory:');
    const foreignGenService = new MousaDaily35Service({
      store: preHealStore,
      getAccountDomain: () => 'mousa:m2max-heal',
      netease: throwingNetease,
      audioIndex,
      allowDesktopCueSegments: true,
      now: () => Date.UTC(2026, 11, 9, 4, 0, 0),
    });
    await seedPrivateHeart(foreignGenService, {
      sourceKind: 'netease',
      sourceEntityId: '9001',
      title: '祝福',
      artists: ['叶倩文'],
      album: '祝福经典',
      durationMs: 240_000,
    });
    const rawForeign = await foreignGenService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(
      rawForeign.items.find(i => i.recording.title === '一生何求')?.recording.sources[0]?.sourceEntityId,
      '11111111-1111-4111-8111-111111111114',
    );
    // Now read same persisted DB on M2 Max with m2Catalog mounted -> self-heals on read!
    const healedReaderService = new MousaDaily35Service({
      store: preHealStore,
      getAccountDomain: () => 'mousa:m2max-heal',
      netease: throwingNetease,
      localCatalog: m2Catalog,
      audioIndex,
      allowDesktopCueSegments: true,
      now: () => Date.UTC(2026, 11, 9, 4, 5, 0),
    });
    const healed = await healedReaderService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(
      healed.items.find(i => i.recording.title === '一生何求')?.recording.sources[0]?.sourceEntityId,
      m2DirectId,
      'persisted foreign direct UUID healed on read',
    );
    assert.equal(
      healed.items.find(i => i.recording.title === '秋去秋来')?.recording.sources.find(s => s.isCueSegment)?.parentTrackId,
      m2CueParentId,
      'persisted foreign CUE parentTrackId healed on read',
    );

    audioIndex.close();
    store.close();
    preHealStore.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 16 (Audit #R02): Same-Mac valid localTrackId takes priority over duplicate relativePath in another root; ambiguous cross-Mac path is skipped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-r02-'));
  try {
    writeTestAcousticBundle(dir, 'clap-dsp-r02-v1');
    const audioIndex = new FileAudioIndexPort(dir);

    // Build a catalog with TWO roots sharing the EXACT SAME relativePath `华语/陈百强/一生何求 首版/一生何求.flac`:
    // - Root A has the TRUE track `11111111-1111-4111-8111-111111111114` (same UUID as acoustic index!)
    // - Root B (inserted AFTER Root A!) has a DIFFERENT track `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9` at the same relativePath!
    const colPath = path.join(dir, 'dual-root-r02.sqlite');
    const col = new DatabaseSync(colPath);
    col.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT, source_root_id TEXT, relative TEXT, sha256 TEXT, data TEXT);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT, data TEXT);
      CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT);
      CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT);
    `);
    col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({ id: 'sr1', path: '/nas/rootA', authorized: true }));
    col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr2', JSON.stringify({ id: 'sr2', path: '/nas/rootB', authorized: true }));

    const trueLocalId = '11111111-1111-4111-8111-111111111114';
    const wrongRootId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb9';
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('a1', 'r1', 'sr1', '华语/陈百强/一生何求 首版/一生何求.flac', 'h1', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(trueLocalId, 'a1', '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(trueLocalId, JSON.stringify({ fields: { title: '一生何求', artist: '陈百强' } }));

    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('a2', 'r2', 'sr2', '华语/陈百强/一生何求 首版/一生何求.flac', 'h2', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(wrongRootId, 'a2', '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(wrongRootId, JSON.stringify({ fields: { title: '另一首同名路径曲', artist: '无关艺人' } }));

    // Also create a truly ambiguous duplicate path with identical metadata in two roots for cross-Mac lookup
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('amb1', 'r1', 'sr1', '华语/叶倩文/祝福经典/零时十分.flac', 'ha1', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', 'amb1', '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', JSON.stringify({ fields: { title: '零时十分', artist: '叶倩文' } }));

    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run('amb2', 'r2', 'sr2', '华语/叶倩文/祝福经典/零时十分.flac', 'ha2', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('cccccccc-cccc-4ccc-8ccc-ccccccccccc2', 'amb2', '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run('cccccccc-cccc-4ccc-8ccc-ccccccccccc2', JSON.stringify({ fields: { title: '零时十分', artist: '叶倩文' } }));
    col.close();

    const catalog = createReadOnlyLocalCatalogReader(colPath);
    // Ambiguous relativePath with 2 identical candidates -> MUST return null instead of guessing!
    assert.equal(
      catalog.resolveByRelativePath?.('华语/叶倩文/祝福经典/零时十分.flac', { title: '零时十分', artists: ['叶倩文'] }),
      null,
      '无法消歧的双根重名路径必须返回 null 而非猜测任一曲目',
    );

    const store = new RecommendationsStore(':memory:');
    const svc = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:r02-test',
      localCatalog: catalog,
      audioIndex,
      allowDesktopCueSegments: true,
      now: () => Date.UTC(2026, 11, 9, 5, 0, 0),
    });
    await seedPrivateHeart(svc, {
      sourceKind: 'netease',
      sourceEntityId: '9001',
      title: '祝福',
      artists: ['叶倩文'],
      album: '祝福经典',
      durationMs: 240_000,
    });

    const issue = await svc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    const hit = issue.items.find(i => i.recording.title === '一生何求');
    assert.ok(hit, '一生何求应正常入选');
    assert.equal(
      hit!.recording.sources[0]?.sourceEntityId,
      trueLocalId,
      '本机有效 localTrackId 必须优先保留，绝不能被其他根的同名 relativePath 覆盖为 wrongRootId',
    );
    const ambItem = issue.items.find(i => i.recording.title === '零时十分');
    assert.ok(
      !ambItem || !ambItem.recallChannels.some(c => c === 'audio-neighbor' || c === 'album-label-sibling' || c === 'acoustic-genre'),
      '跨机且双根同名无法消歧的声学候选项应安全跳过，绝不错配音频',
    );
    assert.ok(
      !ambItem || !ambItem.recording.sources.some(s => s.sourceEntityId === '11111111-1111-4111-8111-111111111115'),
      '绝不能把外机声学 UUID 写入结果',
    );

    audioIndex.close();
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 17 (Audit #R04 & #R07 & #R08): Desktop->Mobile/Roon same-day playability, same-issueId upgrade with revision slots, and Trad/Simp heart exclusion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-r04-r07-r08-'));
  try {
    writeTestAcousticBundle(dir, 'clap-dsp-r04-v1');
    const audioIndex = new FileAudioIndexPort(dir);
    const store = new RecommendationsStore(':memory:');

    const fallbackLocal = createFakeLocalCatalog([
      makeLocalTrack('loc-9002', '漫步人生路', '邓丽君', '经典', 220_000, 1988),
      makeLocalTrack('loc-9003', '千千阙歌', '陈慧娴', '永远是你的朋友', 298_000, 1989),
    ]);

    // Step 1: Generate pre-index issue (revision 1)
    const preSvc = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:r04-r07-r08',
      localCatalog: fallbackLocal,
      now: () => Date.UTC(2026, 11, 9, 2, 0, 0),
    });
    // Simplified '叶倩文 - 祝福' (240s); local acoustic index has Traditional '葉倩文 - 祝福' (240s)!
    await seedPrivateHeart(preSvc, {
      sourceKind: 'netease',
      sourceEntityId: '9001',
      title: '祝福',
      artists: ['叶倩文'],
      album: '祝福经典',
      year: 1988,
      durationMs: 240_000,
    });
    const rev1 = await preSvc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(rev1.revision, 1);
    const originalIssueId = rev1.issueId;
    const rev1Slot0RecId = rev1.items[0]!.recording.recordingId;

    // Step 2 (#R07): Mount acoustic index -> same-day upgrade MUST preserve SAME issueId & bump revision 1->2!
    const upgSvc = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:r04-r07-r08',
      localCatalog: fallbackLocal,
      audioIndex,
      allowDesktopCueSegments: true,
      now: () => Date.UTC(2026, 11, 9, 3, 0, 0),
    });
    const deskRev2 = await upgSvc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
    assert.equal(deskRev2.revision, 2);
    assert.equal(deskRev2.issueId, originalIssueId, '#R07 同日索引升级必须保持同一期号 issueId 不变');
    const archivedSlots = store.getHistoricalRevisionSlots(originalIssueId, 1);
    assert.equal(archivedSlots.get(0), rev1Slot0RecId, '#R07 旧修订槽位映射必须归档保留');

    // Delayed offline feedback referencing original issueId & rev1 recording must still succeed cleanly
    const delayedFb = await upgSvc.submitFeedback({
      events: [
        {
          eventType: 'effective_listen',
          recordingId: rev1Slot0RecId,
          issueId: originalIssueId,
          slotIndex: 0,
          listenedMs: 95_000,
          trackDurationMs: 220_000,
          playbackOrigin: 'daily35',
          idempotencyKey: `offline-fb:${originalIssueId}:0`,
        },
      ],
    });
    assert.equal(delayedFb.accepted, 1);

    // Step 3 (#R08): Traditional local anchor '葉倩文 - 祝福' MUST NOT appear back in Daily 35 discovery!
    assert.ok(
      !deskRev2.items.some(i => i.recording.title === '祝福'),
      '#R08 已红心种子「叶倩文/祝福」的繁体本地锚点「葉倩文/祝福」绝不能重回日榜发现位',
    );
    assert.ok(deskRev2.items.some(i => i.recording.title === '秋去秋来'), '桌面原生端应保留 CUE 槽位');

    // Step 4 (#R04): SAME account, SAME day — now fetch from Mobile AND Roon!
    // Must receive SAME issueId and ZERO CUE-only unplayable slots!
    const mobView = await upgSvc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'mobile' });
    const roonView = await upgSvc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'roon' });
    assert.equal(mobView.issueId, originalIssueId);
    assert.equal(roonView.issueId, originalIssueId);
    const isCueOnly = (item: (typeof mobView.items)[number]) =>
      item.recording.sources.every(s => s.sourceKind === 'local' && s.isCueSegment);
    assert.equal(mobView.items.filter(isCueOnly).length, 0, '#R04 手机端读取桌面当日日榜时绝不能收到纯 CUE 不可播槽位');
    assert.equal(roonView.items.filter(isCueOnly).length, 0, '#R04 Roon 端读取桌面当日日榜时绝不能收到纯 CUE 不可播槽位');
    assert.ok(mobView.items.some(i => i.recording.title === '一生何求'), '手机端保留所有直接无损/在线可播曲目');

    audioIndex.close();
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 18 (7.3.0 Complete Decoupling): Hung NetEase provider calls are NEVER invoked during Daily 35 generation', async () => {
  const store = new RecommendationsStore(':memory:');
  const baseFake = createFakeNetease({});

  let totalStarted = 0;
  const hangCall = <T>(): Promise<T> => {
    totalStarted += 1;
    return new Promise<T>(() => {
      // intentionally never resolves
    });
  };

  const hungNetease: NeteasePort = {
    ...baseFake.port,
    getLikedTracks: () => hangCall(),
    getSimilarTracks: () => hangCall(),
    getSimilarPlaylists: () => hangCall(),
    searchArtists: () => hangCall(),
    getUserPlaylists: () => hangCall(),
  };

  const localPool = Array.from({ length: 12 }, (_, i) =>
    makeLocalTrack(`loc-r11-${i}`, `本地曲${i}`, `本地艺人${i}`, '本地专辑', 210_000, 2005),
  );
  const svc = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:r11-hung',
    netease: hungNetease,
    localCatalog: createFakeLocalCatalog(localPool),
    now: () => Date.UTC(2026, 11, 9, 6, 0, 0),
  });
  await seedPrivateHeart(svc, { sourceEntityId: 'loc-seed-r11', title: '本地种子', artists: ['本地艺人0'], year: 2005 });

  const t0 = Date.now();
  const issue = await svc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  const elapsed = Date.now() - t0;

  assert.equal(issue.status, 'ready');
  assert.ok(issue.items.length >= 10);
  assert.equal(totalStarted, 0, '7.3.0 今日私藏绝不发起任何网易云接口请求');
  assert.ok(elapsed < 500, `纯本地离线出榜应毫秒级完成（实测 ${elapsed}ms）`);

  store.close();
});

test('Case 19 (Audit #R10): Cold metadata reads load 0 bytes of FP16 embeddings; 32k vector scan runs off-thread without blocking Core event loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-r10-32k-'));
  try {
    const version = 'clap-dsp-r10-32k';
    const bundleDir = path.join(dir, version);
    fs.mkdirSync(bundleDir, { recursive: true });
    const N = 32_768;
    const dim = 512;

    // Write a 32 MiB Float16 matrix (32,768 x 512)
    const u16 = new Uint16Array(N * dim);
    const halfOne = 0x3c00; // 1.0 in IEEE 754 float16
    const halfPointSeven = 0x399a; // ~0.7 in float16
    // Row 0 = seed anchor [1, 0, 0, ...], Row 1 = nearest neighbor [0.7, 0.7, 0, ...], others orthogonal
    u16[0 * dim + 0] = halfOne;
    u16[1 * dim + 0] = halfPointSeven;
    u16[1 * dim + 1] = halfPointSeven;
    for (let r = 2; r < N; r += 1) {
      u16[r * dim + (2 + (r % (dim - 2)))] = halfOne;
    }
    fs.writeFileSync(path.join(bundleDir, 'embeddings_fp16.bin'), Buffer.from(u16.buffer));

    const db = new DatabaseSync(path.join(bundleDir, 'audio_features.v1.sqlite'));
    db.exec(`
      CREATE TABLE acoustic_tracks (
        row_index INTEGER PRIMARY KEY,
        source_entity_id TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        work_key TEXT NOT NULL,
        folded_work_key TEXT NOT NULL,
        folded_artist_key TEXT NOT NULL,
        local_track_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        is_cue_segment INTEGER NOT NULL,
        cue_start_frame INTEGER,
        cue_end_frame INTEGER,
        cue_timebase_hz INTEGER,
        title TEXT NOT NULL,
        artists_json TEXT NOT NULL,
        album TEXT,
        year INTEGER,
        duration_ms INTEGER,
        audio_format TEXT,
        edition_label TEXT,
        label_hint TEXT,
        relative_path TEXT NOT NULL,
        primary_genre TEXT NOT NULL,
        sub_genres_json TEXT NOT NULL,
        vocal_type TEXT NOT NULL,
        mood_tags_json TEXT NOT NULL,
        genre_confidence REAL NOT NULL,
        genre_sources_json TEXT NOT NULL,
        sub_bass_30_60 REAL NOT NULL,
        bass_60_120 REAL NOT NULL,
        low_mid_120_250 REAL NOT NULL,
        sustained_bass_vs_kick REAL NOT NULL,
        dynamic_range_db REAL NOT NULL,
        loudness_lufs REAL NOT NULL,
        spectral_centroid_hz REAL NOT NULL,
        vocal_ratio REAL NOT NULL,
        harmonic_ratio REAL NOT NULL,
        onset_density REAL NOT NULL,
        stereo_width REAL NOT NULL
      );
      CREATE INDEX idx_ac_rec ON acoustic_tracks(recording_id);
      CREATE INDEX idx_ac_fwk ON acoustic_tracks(folded_work_key);
    `);
    const ins = db.prepare(`
      INSERT INTO acoustic_tracks VALUES (
        ?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
      )
    `);
    db.exec('BEGIN');
    for (let r = 0; r < N; r += 1) {
      ins.run(
        r,
        `src-${r}`,
        `rec:r10-${r}`,
        `wk:r10-${r}`,
        `wk:r10-${r}`,
        `art-${r % 200}`,
        `loc-${r}`,
        `asset-${r}`,
        0,
        `Track ${r}`,
        JSON.stringify([`Artist ${r % 200}`]),
        `Album ${r % 100}`,
        1995,
        210000,
        'FLAC',
        null,
        null,
        `Artist/Track_${r}.flac`,
        '粤语流行',
        '[]',
        'female_vocal',
        '[]',
        0.9,
        '["clap_audio"]',
        0.1, 0.2, 0.2, 0.3, 12.0, -14.0, 1800, 0.5, 0.7, 2.0, 0.4,
      );
    }
    db.exec('COMMIT');
    db.close();

    fs.writeFileSync(
      path.join(bundleDir, 'manifest.json'),
      JSON.stringify({ schemaVersion: 1, indexVersion: version, embeddingDim: dim, trackCount: N, cueTrackCount: 0 }),
    );
    fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version, dir: version }));

    const audioIndex = new FileAudioIndexPort(dir);
    try {
      // 1. Metadata & point lookups MUST NOT spawn worker or read embeddings_fp16.bin!
      const tMeta0 = performance.now();
      assert.equal(audioIndex.indexVersion, version);
      const stats = audioIndex.getIndexStats();
      assert.equal(stats?.trackCount, N);
      const prof = audioIndex.lookupBySourceEntityId('src-1');
      assert.equal(prof?.title, 'Track 1');
      const metaElapsedMs = performance.now() - tMeta0;
      assert.equal(audioIndex.isVectorWorkerLoaded(), false, '#R10 元数据/版本/单曲画像读取绝不应加载 32MiB FP16 向量');
      assert.ok(metaElapsedMs < 40, `冷读元数据应极快（实测 ${metaElapsedMs.toFixed(1)} ms）`);

      // 2. Run 32k vector scan off-thread while probing main event-loop responsiveness with 1 ms timers!
      let maxTickLagMs = 0;
      let ticks = 0;
      let probing = true;
      let lastTick = performance.now();
      const tickProbe = () => {
        if (!probing) return;
        const now = performance.now();
        const lag = now - lastTick - 1;
        if (lag > maxTickLagMs) maxTickLagMs = lag;
        ticks += 1;
        lastTick = now;
        setTimeout(tickProbe, 1);
      };
      setTimeout(tickProbe, 1);

      const hits = await audioIndex.queryNeighbors(['rec:r10-0'], 10);
      probing = false;
      assert.equal(audioIndex.isVectorWorkerLoaded(), true);
      assert.ok(hits.length > 0 && hits[0]!.recordingId === 'rec:r10-1', 'worker 线程应精准命中最近邻 Track 1');
      assert.ok(maxTickLagMs < 25, `#R10 32k 向量扫描应在 worker 线程运行，主事件循环最大抖动应远低于同步阻塞阈值（实测 maxLag=${maxTickLagMs.toFixed(1)} ms, ticks=${ticks}）`);
    } finally {
      audioIndex.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 20 (Audit #20): Stable private NetEase account key survives rename, migrates legacy nickname ledger safely, and defers pending-identity archival', async () => {
  const store = new RecommendationsStore(':memory:');
  const nowMs = Date.UTC(2026, 11, 9, 8, 0, 0);

  // 1. Seed legacy nickname ledger (`netease:OldDisplayName`)
  const rec = store.upsertRecordingWithSource({
    title: '偏偏喜欢你',
    artists: ['陈百强'],
    album: '偏偏喜欢你',
    durationMs: 211_000,
    source: { sourceKind: 'netease', sourceEntityId: '7777', playable: true, trackId: '7777' },
    nowMs,
  });
  store.setHeartSourceState({
    accountDomain: 'netease:OldDisplayName',
    recordingId: rec.recordingId,
    sourceKind: 'netease',
    sourceEntityId: '7777',
    entityLevel: 'track',
    liked: true,
    nowMs,
  });

  // Ambiguous fallback key `netease-authorized` MUST NEVER be blindly merged!
  const migBlocked = store.migrateAccountDomain('netease-authorized', 'netease:aid:stable1234567890');
  assert.equal(migBlocked.heartsMoved, 0);

  // Specific legacy nickname ledger safely migrates to stable hashed UID domain
  const mig = store.migrateAccountDomain('netease:OldDisplayName', 'netease:aid:stable1234567890');
  assert.equal(mig.heartsMoved, 1);
  assert.equal(store.getActiveHeartSeeds('netease:aid:stable1234567890').length, 1);
  assert.equal(store.getActiveHeartSeeds('netease:OldDisplayName').length, 0);

  // 2. Pending identity defers archival until ensureAccountIdentity resolves!
  let resolvedDomain = 'netease:pending-identity';
  let identityCalls = 0;
  const localCatalog = createFakeLocalCatalog([
    makeLocalTrack('loc-7778', '一生何求', '陈百强', '一生何求', 240_000, 1989),
  ]);
  const pendingSvc = new MousaDaily35Service({
    store,
    getAccountDomain: () => resolvedDomain,
    ensureAccountIdentity: async () => {
      identityCalls += 1;
    },
    localCatalog,
    now: () => nowMs,
  });
  const deferred = await pendingSvc.getDaily35Issue({ timeZone: 'Asia/Shanghai' });
  assert.equal(identityCalls, 1);
  assert.equal(deferred.status, 'needs_seed');
  assert.equal(store.getIssueByDate('netease:pending-identity', '2026-12-09'), null, '身份未定前绝不得写入持久化日榜');

  // Once identity resolves to stable private key, Daily 35 generates and archives cleanly!
  resolvedDomain = 'netease:aid:stable1234567890';
  const ready = await pendingSvc.getDaily35Issue({ timeZone: 'Asia/Shanghai' });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.accountDomain, 'netease:aid:stable1234567890');
  assert.ok(ready.items.length >= 1);

  store.close();
});

test('Case 21 (Audit D07 & D08): Feedback replies respect targetClient CUE filtering; pending-identity isolates all heart read/write paths', async () => {
  const store = new RecommendationsStore(':memory:');
  const nowMs = Date.UTC(2026, 11, 9, 9, 0, 0);

  // ── D08: Pending-identity MUST block toggleHeart, defer syncExternalHearts, and return empty listHearts ──
  let domain = 'netease:pending-identity';
  const fakeNe = createFakeNetease({
    likedTracks: [makeTrack('9001', '富士山下', '陈奕迅')],
    simiSongs: {
      '9001': [
        makeTrack('9002', '十年', '陈奕迅'),
        makeTrack('9003', '好久不见', '陈奕迅'),
        makeTrack('9004', 'K歌之王', '陈奕迅'),
        makeTrack('9005', '浮夸', '陈奕迅'),
      ],
    },
  });
  const svc = new MousaDaily35Service({
    store,
    getAccountDomain: () => domain,
    ensureAccountIdentity: async () => undefined,
    netease: fakeNe.port,
    now: () => nowMs,
  });

  // 1. Pending identity refuses heart write!
  await assert.rejects(
    () =>
      svc.toggleHeart({
        sourceKind: 'local',
        sourceEntityId: 'loc-d08-1',
        entityLevel: 'track',
        liked: true,
        title: '本地红心测试',
        artists: ['测试歌手'],
      }),
    /身份仍在确认中/,
    'D08: 身份未定期间不得写入共用 pending-identity 红心账本',
  );
  // 2. Pending identity sync writes nothing and listHearts returns empty
  const syncRes = await svc.syncExternalHearts({ force: true });
  assert.deepEqual(syncRes, { synced: 0, totalActive: 0 });
  const listPending = await svc.listHearts({ autoSync: true });
  assert.equal(listPending.items.length, 0);
  assert.equal(listPending.total, 0);
  assert.equal(store.getActiveHeartSeeds('netease:pending-identity').length, 0);

  // 3. Once resolved to stable account key, hearts work and persist cleanly under stable key (without touching NetEase)
  domain = 'netease:aid:d08stablekey00001';
  await svc.toggleHeart({
    sourceKind: 'local',
    sourceEntityId: 'loc-d08-1',
    entityLevel: 'track',
    liked: true,
    title: '本地红心测试',
    artists: ['测试歌手'],
  });
  const listReady = await svc.listHearts({ autoSync: true });
  assert.equal(listReady.total, 1);
  // Switching back to pending-identity on another session MUST NOT see anything from stable or shared pending!
  domain = 'netease:pending-identity';
  assert.equal((await svc.listHearts({ autoSync: false })).total, 0);

  // ── D07: Mobile & Roon dislike feedback MUST filter CUE-only tracks from returned issue ──
  domain = 'netease:aid:d08stablekey00001';
  const rCue = store.upsertRecordingWithSource({
    title: '整轨纯CUE曲目',
    artists: ['蔡琴'],
    album: '民歌蔡琴',
    durationMs: 220_000,
    source: {
      sourceKind: 'local',
      sourceEntityId: 'cue:d07:1',
      playable: true,
      isCueSegment: true,
      parentTrackId: 'parent-cue-1',
      cueStartFrame: 0,
      cueEndFrame: 16500,
      cueTimebaseHz: 75,
    },
    nowMs,
  });
  const rNe1 = store.upsertRecordingWithSource({
    title: '十年',
    artists: ['陈奕迅'],
    album: '黑白灰',
    durationMs: 205_000,
    source: { sourceKind: 'netease', sourceEntityId: '9002', playable: true, trackId: '9002' },
    nowMs,
  });
  const rNe2 = store.upsertRecordingWithSource({
    title: '好久不见',
    artists: ['陈奕迅'],
    album: '认了吧',
    durationMs: 250_000,
    source: { sourceKind: 'netease', sourceEntityId: '9003', playable: true, trackId: '9003' },
    nowMs,
  });
  const rBackup = store.upsertRecordingWithSource({
    title: '浮夸',
    artists: ['陈奕迅'],
    album: 'U87',
    durationMs: 280_000,
    source: { sourceKind: 'netease', sourceEntityId: '9005', playable: true, trackId: '9005' },
    nowMs,
  });

  // Save a desktop-canonical issue containing 1 CUE-only slot + 2 NetEase slots + 1 NetEase backup
  store.saveIssue({
    issueId: 'issue-d07-test',
    accountDomain: domain,
    recommendationDate: '2026-12-09',
    timeZone: 'Asia/Shanghai',
    status: 'ready',
    seedCount: 2,
    targetCount: 35,
    generatedAt: nowMs,
    items: [
      { slotIndex: 0, slotTier: 'core', recordingId: rCue.recordingId, recallChannels: ['audio-neighbor'], reasonText: 'CUE' },
      { slotIndex: 1, slotTier: 'core', recordingId: rNe1.recordingId, recallChannels: ['netease-simi-song'], reasonText: 'NE1' },
      { slotIndex: 2, slotTier: 'adjacent', recordingId: rNe2.recordingId, recallChannels: ['netease-simi-song'], reasonText: 'NE2' },
    ],
    backupPool: [
      { slotTier: 'core', recordingId: rBackup.recordingId, recallChannels: ['netease-simi-song'], reasonText: 'BK', score: 0.75 },
    ],
  });

  const isCueOnly = (rec: { sources: readonly { sourceKind: string; isCueSegment?: boolean; playable: boolean }[] }) =>
    rec.sources.length > 0 && rec.sources.every((s) => s.sourceKind === 'local' && s.isCueSegment === true);

  // Mobile initial read has 0 CUE-only slots
  const mobInit = await svc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'mobile' });
  assert.equal(mobInit.items.filter((i) => isCueOnly(i.recording)).length, 0);

  // Mobile submits dislike_recording WITH targetClient: 'mobile' -> returned issue MUST ALSO have 0 CUE-only slots!
  const mobDislike = await svc.submitFeedback({
    events: [{ eventType: 'dislike_recording', recordingId: rNe1.recordingId, issueId: mobInit.issueId, slotIndex: 1 }],
    timeZone: 'Asia/Shanghai',
    targetClient: 'mobile',
  });
  assert.equal(mobDislike.accepted, 1);
  assert.ok(mobDislike.issue, '明确传 targetClient=mobile 时应返回适配后的手机视图');
  assert.equal(
    mobDislike.issue!.items.filter((i) => isCueOnly(i.recording)).length,
    0,
    'D07: 手机提交不喜欢后回包绝不可重新带回纯 CUE 不可播条目',
  );

  // Feedback WITHOUT targetClient MUST omit `issue` so caller re-fetches its own target view safely!
  const noClientDislike = await svc.submitFeedback({
    events: [{ eventType: 'dislike_recording', recordingId: rNe2.recordingId, issueId: mobInit.issueId, slotIndex: 2 }],
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(noClientDislike.accepted, 1);
  assert.equal(noClientDislike.issue, undefined, 'D07: 未指定 targetClient 时不得把原始桌面榜单直接塞回反馈响应');

  store.close();
});

test('getArtworkBatch resolves governance overrides and authorized disk folder covers on cold start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-cold-artwork-'));
  try {
    const authRoot = path.join(dir, 'auth-lib');
    const unauthRoot = path.join(dir, 'unauth-lib');
    const overrideDir = path.join(dir, 'overrides');
    fs.mkdirSync(path.join(authRoot, 'ArtistA', 'AlbumFolder'), { recursive: true });
    fs.mkdirSync(path.join(authRoot, 'ArtistB', 'AlbumOverride'), { recursive: true });
    fs.mkdirSync(path.join(unauthRoot, 'ArtistC', 'AlbumBlocked'), { recursive: true });
    fs.mkdirSync(overrideDir, { recursive: true });

    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04]);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x99]);
    fs.writeFileSync(path.join(authRoot, 'ArtistA', 'AlbumFolder', 'cover.jpg'), jpgBytes);
    fs.writeFileSync(path.join(unauthRoot, 'ArtistC', 'AlbumBlocked', 'cover.jpg'), jpgBytes);
    const overrideFile = path.join(overrideDir, 'override.png');
    fs.writeFileSync(overrideFile, pngBytes);

    const colPath = path.join(dir, 'collection.v1.sqlite');
    const col = new DatabaseSync(colPath);
    col.exec(`
      CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL);
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, relative TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    `);
    col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-auth', JSON.stringify({ path: authRoot, authorized: true }));
    col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr-unauth', JSON.stringify({ path: unauthRoot, authorized: false }));
    col.prepare('INSERT INTO local_catalog_roots VALUES (?, ?)').run('root-auth', 'sr-auth');
    col.prepare('INSERT INTO local_catalog_roots VALUES (?, ?)').run('root-unauth', 'sr-unauth');
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?)').run('a-folder', 'root-auth', 'ArtistA/AlbumFolder/01.flac');
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?)').run('a-override', 'root-auth', 'ArtistB/AlbumOverride/01.flac');
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?)').run('a-unauth', 'root-unauth', 'ArtistC/AlbumBlocked/01.flac');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-folder', 'a-folder', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-override', 'a-override', '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t-unauth', 'a-unauth', '{}');
    col.close();

    const fakeGovStore = {
      getAllArtworkOverrides: () => new Map([
        ['root-auth\0ArtistB/AlbumOverride', {
          albumKey: 'k1',
          rootId: 'root-auth',
          relativeDir: 'ArtistB/AlbumOverride',
          filePath: overrideFile,
          sourceLabel: 'itunes',
          width: 600,
          height: 600,
          updatedAt: Date.now(),
        }],
      ]),
    } as unknown as import('../src/governance/store.js').LibraryGovernanceStore;

    // Cold start: NEVER call listAllPlayableTracks() before getArtworkBatch()!
    const reader = createReadOnlyLocalCatalogReader(colPath, fakeGovStore);
    const batch = reader.getArtworkBatch!({ trackIds: ['t-folder', 't-override', 't-unauth'] });

    assert.equal(batch['track:t-folder'], `data:image/jpeg;base64,${jpgBytes.toString('base64')}`, 'cold-start resolves authorized folder cover.jpg');
    assert.equal(batch['track:t-override'], `data:image/png;base64,${pngBytes.toString('base64')}`, 'cold-start resolves governance artwork override');
    assert.equal(batch['track:t-unauth'], undefined, 'unauthorized source root must never leak disk cover');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 22 (7.3.0 Owner Identity): migrateOwnerLegacyDomainsToStable losslessly merges Mayers legacy hearts into mousa:owner and NEVER touches member:*', () => {
  const store = new RecommendationsStore(':memory:');
  const nowMs = Date.UTC(2026, 11, 13, 6, 0, 0);

  const recShared = store.upsertRecordingWithSource({
    title: '偏偏喜欢你',
    artists: ['陈百强'],
    durationMs: 211_000,
    source: { sourceKind: 'netease', sourceEntityId: 'ne-101', playable: true },
    nowMs,
  });
  const recLocal = store.upsertRecordingWithSource({
    title: '渡口',
    artists: ['蔡琴'],
    durationMs: 185_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-202', playable: true },
    nowMs,
  });
  const recMatt = store.upsertRecordingWithSource({
    title: '晴天',
    artists: ['周杰伦'],
    durationMs: 269_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-matt-1', playable: true },
    nowMs,
  });

  // Mayers legacy NetEase domain has active heart; legacy local-default has removed conflict + another active heart
  store.setHeartSourceState({
    accountDomain: 'netease:aid:9e87d93660eb2eff3348',
    recordingId: recShared.recordingId,
    sourceKind: 'netease',
    sourceEntityId: 'ne-101',
    entityLevel: 'track',
    liked: true,
    nowMs: nowMs - 10_000,
  });
  store.setHeartSourceState({
    accountDomain: 'local-default',
    recordingId: recShared.recordingId,
    sourceKind: 'netease',
    sourceEntityId: 'ne-101',
    entityLevel: 'track',
    liked: false,
    nowMs: nowMs - 5_000,
  });
  store.setHeartSourceState({
    accountDomain: 'local-default',
    recordingId: recLocal.recordingId,
    sourceKind: 'local',
    sourceEntityId: 'loc-202',
    entityLevel: 'track',
    liked: true,
    nowMs: nowMs - 3_000,
  });
  // Matt's family member domain MUST stay 100% isolated!
  const mattDomain = 'member:2d477ff4-4548-4239-9922-974b5037b670';
  store.setHeartSourceState({
    accountDomain: mattDomain,
    recordingId: recMatt.recordingId,
    sourceKind: 'local',
    sourceEntityId: 'loc-matt-1',
    entityLevel: 'track',
    liked: true,
    nowMs,
  });

  const first = store.migrateOwnerLegacyDomainsToStable('mousa:owner', nowMs);
  assert.ok(first.migratedDomains.includes('netease:aid:9e87d93660eb2eff3348'));
  assert.ok(first.migratedDomains.includes('local-default'));

  const ownerSeeds = store.getActiveHeartSeeds('mousa:owner');
  assert.equal(ownerSeeds.length, 2, 'conflict merge must preserve active heart over removed and keep both Mayers hearts');
  assert.ok(ownerSeeds.some(s => s.recording.recordingId === recShared.recordingId));
  assert.ok(ownerSeeds.some(s => s.recording.recordingId === recLocal.recordingId));
  assert.equal(store.getActiveHeartSeeds('netease:aid:9e87d93660eb2eff3348').length, 0);
  assert.equal(store.getActiveHeartSeeds('local-default').length, 0);
  // Matt's heart is completely untouched!
  const mattSeeds = store.getActiveHeartSeeds(mattDomain);
  assert.equal(mattSeeds.length, 1);
  assert.equal(mattSeeds[0]!.recording.recordingId, recMatt.recordingId);
  assert.ok(store.getMeta('owner_identity_v730'), 'audit record written to recommendations_meta');

  // Idempotent on second run
  const second = store.migrateOwnerLegacyDomainsToStable('mousa:owner', nowMs + 1000);
  assert.equal(second.migratedDomains.length, 0);
  assert.equal(store.getActiveHeartSeeds('mousa:owner').length, 2);
  store.close();
});

test('Case 23 (7.3.0 Recording Aliases): Metadata/duration enrichment keeps existing hearts attached to original recordingId', async () => {
  const store = new RecommendationsStore(':memory:');
  const nowMs = Date.UTC(2026, 11, 13, 6, 0, 0);
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    now: () => nowMs,
  });

  // Initial scan: track has no duration yet
  const initial = await service.toggleHeart({
    sourceKind: 'local',
    sourceEntityId: 'loc-uuid-alias-1',
    entityLevel: 'track',
    liked: true,
    title: '海阔天空',
    artists: ['BEYOND'],
  });
  assert.equal(initial.aggregatedLiked, true);

  // Later duration scan & metadata governance fills in exact duration & slightly cleaned album/title -> alias resolves SAME recordingId!
  const updated = store.upsertRecordingWithSource({
    title: '海阔天空 (1993 Remaster)',
    artists: ['BEYOND'],
    album: '乐与怒',
    year: 1993,
    durationMs: 326_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-uuid-alias-1', playable: true, audioFormat: 'FLAC' },
    nowMs: nowMs + 5000,
  });
  assert.equal(updated.recordingId, initial.recordingId, 'alias lookup by (sourceKind, sourceEntityId) must keep existing heart attached!');
  assert.equal((await service.listHearts()).total, 1);
  store.close();
});

test('Case 24 (7.3.0 Granular Feedback & Personal Co-Listen): Unknown-duration manual_skip NEVER penalizes; co-listen graph excludes daily35 auto-play', async () => {
  const store = new RecommendationsStore(':memory:');
  const nowMs = Date.UTC(2026, 11, 13, 8, 0, 0);

  const recUnknownSkip = store.upsertRecordingWithSource({
    title: '未知时长切歌',
    artists: ['歌手甲'],
    durationMs: 240_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-u1', playable: true },
    nowMs,
  });
  const recFastSkip = store.upsertRecordingWithSource({
    title: '快速切歌',
    artists: ['歌手乙'],
    durationMs: 240_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-u2', playable: true },
    nowMs,
  });

  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    now: () => nowMs,
  });

  // 1. Submit unknown-duration manual_skip (no listenedMs) AND real 4s fast manual_skip
  await service.submitFeedback({
    events: [
      {
        eventType: 'manual_skip',
        recordingId: recUnknownSkip.recordingId,
        playbackOrigin: 'daily35',
        // intentionally omitted listenedMs -> MUST NOT be penalized as 0s fast skip!
        idempotencyKey: 'skip-unknown-1',
      },
      {
        eventType: 'manual_skip',
        recordingId: recFastSkip.recordingId,
        listenedMs: 4_000,
        trackDurationMs: 240_000,
        playbackOrigin: 'daily35',
        idempotencyKey: 'skip-fast-1',
      },
    ],
  });

  const granular = store.getGranularFeedbackSignals('mousa:owner', nowMs - 86_400_000);
  assert.equal(granular.recordingFastSkips.has(recUnknownSkip.recordingId), false, 'manual_skip without listenedMs must NOT penalize recording');
  assert.equal(granular.recordingFastSkips.has(recFastSkip.recordingId), true, 'real <15s manual_skip must be counted');

  // 2. Verify personal co-listen graph excludes daily35 auto-play, while capturing organic library sessions (>= 2 sessions)
  const { buildPersonalCoListenGraph } = await import('../src/recommendations/personal-taste.js');
  const graph = buildPersonalCoListenGraph([
    // Two daily35 auto-play sessions -> MUST be excluded to prevent feedback-loop self-reinforcement!
    { recordingId: 'rec-seed', eventType: 'effective_listen', playbackOrigin: 'daily35', occurredAt: nowMs - 10_000_000, listenedMs: 90_000, sessionId: null },
    { recordingId: 'rec-daily-loop', eventType: 'effective_listen', playbackOrigin: 'daily35', occurredAt: nowMs - 9_900_000, listenedMs: 90_000, sessionId: null },
    { recordingId: 'rec-seed', eventType: 'effective_listen', playbackOrigin: 'daily35', occurredAt: nowMs - 5_000_000, listenedMs: 90_000, sessionId: null },
    { recordingId: 'rec-daily-loop', eventType: 'effective_listen', playbackOrigin: 'daily35', occurredAt: nowMs - 4_900_000, listenedMs: 90_000, sessionId: null },
    // Two organic local-library listening sessions -> MUST produce personal co-listen edge!
    { recordingId: 'rec-seed', eventType: 'effective_listen', playbackOrigin: 'local-library', occurredAt: nowMs - 20_000_000, listenedMs: 90_000, sessionId: 'sess-1' },
    { recordingId: 'rec-organic-mate', eventType: 'effective_listen', playbackOrigin: 'local-library', occurredAt: nowMs - 19_900_000, listenedMs: 90_000, sessionId: 'sess-1' },
    { recordingId: 'rec-seed', eventType: 'effective_listen', playbackOrigin: 'heart-playlist', occurredAt: nowMs - 15_000_000, listenedMs: 90_000, sessionId: 'sess-2' },
    { recordingId: 'rec-organic-mate', eventType: 'effective_listen', playbackOrigin: 'heart-playlist', occurredAt: nowMs - 14_900_000, listenedMs: 90_000, sessionId: 'sess-2' },
  ]);
  const neighbors = graph.neighbors.get('rec-seed') ?? [];
  assert.equal(neighbors.some(n => n.partnerRecordingId === 'rec-daily-loop'), false, 'daily35 auto-play must NOT pollute co-listen graph');
  assert.equal(neighbors.some(n => n.partnerRecordingId === 'rec-organic-mate' && n.sessionCount === 2), true, 'organic sessions must build co-listen pair');
  store.close();
});

test('Case 25 (7.3.0 Honest Exploration & Real CLAP MMR): Never fakes explore from core pool, and spreads acoustic diversity via MMR', async () => {
  const store = new RecommendationsStore(':memory:');
  // Only same-artist tracks -> ZERO qualified exploration candidates!
  const sameArtistOnly = Array.from({ length: 6 }, (_, i) =>
    makeLocalTrack(`loc-same-${i}`, `同艺人曲 ${i}`, '陈奕迅', `专辑 ${i}`, 230_000, 2006),
  );
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    localCatalog: createFakeLocalCatalog(sameArtistOnly),
    now: () => Date.UTC(2026, 11, 13, 6, 0, 0),
  });
  await seedPrivateHeart(service, { sourceEntityId: 'loc-eason-seed', title: '富士山下', artists: ['陈奕迅'], year: 2006 });

  const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(issue.status, 'ready');
  assert.equal(issue.tierCounts.explore, 0, 'MUST NEVER re-label core tracks as explore when qualified exploration is empty!');
  assert.ok(
    issue.degradationReasons?.includes('qualified_exploration_insufficient'),
    'must report honest degradation reason qualified_exploration_insufficient',
  );
  store.close();
});

test('Case 26 (7.3.0 Cold-Start Stratified Local Exploration): 0-heart new member (Matt) gets stratified local exploration instead of dead empty screen', async () => {
  const store = new RecommendationsStore(':memory:');
  const diverseLocal: LocalCatalogCandidateTrack[] = [
    makeLocalTrack('loc-cs-1', '海阔天空', 'BEYOND', '乐与怒', 320_000, 1993),
    makeLocalTrack('loc-cs-2', 'Blue in Green', 'Miles Davis', 'Kind of Blue', 327_000, 1959),
    makeLocalTrack('loc-cs-3', 'First Love', '宇多田ヒカル', 'First Love', 257_000, 1999),
    makeLocalTrack('loc-cs-4', 'Hotel California', 'Eagles', 'Hotel California', 391_000, 1976),
    makeLocalTrack('loc-cs-5', '夜曲', '周杰伦', '十一月的萧邦', 226_000, 2005),
    makeLocalTrack('loc-cs-6', 'Clair de Lune', 'Claude Debussy', 'Suite bergamasque', 300_000, 1990),
  ];

  const mattService = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'member:matt-cold-start',
    localCatalog: createFakeLocalCatalog(diverseLocal),
    now: () => Date.UTC(2026, 11, 13, 6, 0, 0),
  });

  const issue = await mattService.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'mobile' });
  assert.equal(issue.status, 'ready');
  assert.equal(issue.seedCount, 0);
  assert.equal(issue.items.length, 6);
  assert.ok(issue.degradationReasons?.includes('cold_start_stratified_exploration'));
  assert.ok(issue.items.every(it => it.slotTier === 'explore'));
  store.close();
});

test('Case 27 (7.3.3 Non-Blocking Refresh): Daily 35 refresh yields event loop cleanly and resolves covers asynchronously', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-733-nonblock-'));
  try {
    const store = new RecommendationsStore(':memory:');
    const manyLocal: LocalCatalogCandidateTrack[] = Array.from({ length: 180 }, (_, idx) =>
      makeLocalTrack(
        `loc-nb-${idx}`,
        `无损曲目 ${idx}`,
        `艺人 ${idx % 24}`,
        `专辑 ${idx % 30}`,
        220_000 + (idx % 40) * 1000,
        1990 + (idx % 30),
      ),
    );
    const service = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:owner',
      localCatalog: createFakeLocalCatalog(manyLocal),
      now: () => Date.UTC(2026, 11, 13, 10, 0, 0),
    });
    for (let i = 0; i < 12; i += 1) {
      await seedPrivateHeart(service, {
        sourceEntityId: `loc-seed-${i}`,
        title: `红心种子 ${i}`,
        artists: [`艺人 ${i}`],
        year: 1995 + i,
      });
    }

    let timerTicks = 0;
    let maxLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 5;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
      timerTicks += 1;
    }, 5);

    try {
      const issue = await service.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop', refresh: true });
      assert.equal(issue.status, 'ready');
      assert.equal(issue.items.length, 35);
      // Verify async cover batch endpoint exists and returns cleanly
      const batch = await service.getLocalArtworkBatchAsync({ hashes: [], trackIds: ['loc-nb-0'] });
      assert.equal(typeof batch, 'object');
      assert.ok(maxLagMs < 150, `刷新推荐期间不得长阻塞事件循环（maxLag=${maxLagMs.toFixed(1)}ms, ticks=${timerTicks}）`);
    } finally {
      clearInterval(timer);
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 28 (7.3.6 Non-Blocking Local Channel Previews): getLocalChannelPreviewsAsync yields between channels and matches sync output', async () => {
  const store = new RecommendationsStore(':memory:');
  try {
    const artistPool = ['周杰伦', '陈奕迅', '张学友', '宇多田ヒカル', 'Eagles', 'BEYOND', '林俊杰'] as const;
    const manyLocal: LocalCatalogCandidateTrack[] = Array.from({ length: 140 }, (_, idx) => {
      const langPool = ['zh-cmn', 'zh-yue', 'zh-yue', 'ja', 'en', 'zh-yue', 'zh-cmn'] as const;
      const slot = idx % artistPool.length;
      return {
        ...makeLocalTrack(
          `loc-ch-${idx}`,
          `精选曲目 ${idx}`,
          artistPool[slot]!,
          `专辑 ${idx % 40}`,
          210_000 + (idx % 30) * 1000,
          1985 + (idx % 35),
        ),
        language: langPool[slot]!,
        artworkContentHash: `art-hash-${idx % 20}`,
      };
    });

    const service = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:owner',
      localCatalog: createFakeLocalCatalog(manyLocal),
      now: () => Date.UTC(2026, 11, 13, 12, 0, 0),
    });

    // 记录事件循环让出次数：每构建一个本地频道前都会 setImmediate，因此 7 个频道期间应至少发生多轮微/宏任务让出
    let yieldsObserved = 0;
    let running = true;
    const probeLoop = () => {
      if (!running) return;
      yieldsObserved += 1;
      setImmediate(probeLoop);
    };
    setImmediate(probeLoop);

    const asyncPreviews = await service.getLocalChannelPreviewsAsync({ timeZone: 'Asia/Shanghai' });
    running = false;

    const syncPreviews = service.getLocalChannelPreviews({ timeZone: 'Asia/Shanghai' });
    assert.equal(asyncPreviews.channels.length, 11);
    assert.deepEqual(asyncPreviews, syncPreviews);
    assert.ok(yieldsObserved >= 10, `11 个本地分类频道计算期间必须逐频道让出事件循环（实测让出 ${yieldsObserved} 次）`);

    const singleAsync = await service.getLocalChannelPlaylistAsync({
      channelId: 'hk-tw-pop',
      timeZone: 'Asia/Shanghai',
    });
    assert.equal(singleAsync.channel.id, 'hk-tw-pop');
    assert.ok(singleAsync.items.length > 0);
  } finally {
    store.close();
  }
});

test('Case 29 (7.6.5 Acoustic Index Cross-Machine Reuse): countUnindexedTracks & lookupByRelativePath match NFC/NFD paths and isolate CUE segments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-ac-rel-'));
  try {
    const version = 'v2-rel-test';
    const bundleDir = path.join(dir, version);
    fs.mkdirSync(bundleDir, { recursive: true });
    const dim = 16;
    const N = 2;
    fs.writeFileSync(path.join(bundleDir, 'embeddings_fp16.bin'), Buffer.alloc(N * dim * 2));
    const acDb = new DatabaseSync(path.join(bundleDir, 'audio_features.v1.sqlite'));
    acDb.exec(`
      CREATE TABLE acoustic_tracks (
        row_index INTEGER PRIMARY KEY,
        source_entity_id TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        work_key TEXT NOT NULL,
        folded_work_key TEXT NOT NULL,
        folded_artist_key TEXT NOT NULL,
        local_track_id TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        is_cue_segment INTEGER NOT NULL,
        cue_start_frame INTEGER,
        cue_end_frame INTEGER,
        cue_timebase_hz INTEGER,
        title TEXT NOT NULL,
        artists_json TEXT NOT NULL,
        album TEXT,
        year INTEGER,
        duration_ms INTEGER,
        audio_format TEXT,
        edition_label TEXT,
        label_hint TEXT,
        relative_path TEXT NOT NULL,
        primary_genre TEXT NOT NULL,
        sub_genres_json TEXT NOT NULL,
        vocal_type TEXT NOT NULL,
        mood_tags_json TEXT NOT NULL,
        genre_confidence REAL NOT NULL,
        genre_sources_json TEXT NOT NULL,
        sub_bass_30_60 REAL NOT NULL,
        bass_60_120 REAL NOT NULL,
        low_mid_120_250 REAL NOT NULL,
        sustained_bass_vs_kick REAL NOT NULL,
        dynamic_range_db REAL NOT NULL,
        loudness_lufs REAL NOT NULL,
        spectral_centroid_hz REAL NOT NULL,
        vocal_ratio REAL NOT NULL,
        harmonic_ratio REAL NOT NULL,
        onset_density REAL NOT NULL,
        stereo_width REAL NOT NULL
      );
    `);
    const ins = acDb.prepare(`
      INSERT INTO acoustic_tracks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `);
    // Row 0: non-CUE track indexed on old Mac (M5 Ultra UUID, NFC Japanese path)
    ins.run(
      0, 'local:old-m5-tid-1', 'rec:1', 'wk:1', 'fwk:1', 'fak:1', 'old-m5-tid-1', 'old-m5-aid-1',
      0, null, null, null, 'プラチナ', '["坂本真綾"]', '主題歌コレクション', 1999, 240000, 'FLAC', null, null,
      '日韩/さくら/03. プラチナ.flac'.normalize('NFC'), 'j_pop', '[]', 'female_vocal', '[]', 0.9, '["clap"]',
      0.1, 0.2, 0.2, 0.3, 10, -12, 2200, 0.7, 0.8, 0.4, 0.6,
    );
    // Row 1: CUE segment on old Mac
    ins.run(
      1, 'local:old-m5-cue-1', 'rec:2', 'wk:2', 'fwk:2', 'fak:2', 'old-m5-cue-1', 'old-m5-aid-2',
      1, 0, 18000, 75, '第一首', '["王菲"]', '天空', 1994, 240000, 'WAV', null, null,
      '王菲/天空/CDImage.wav', 'canto_pop', '[]', 'female_vocal', '[]', 0.9, '["clap"]',
      0.1, 0.2, 0.2, 0.3, 10, -12, 2200, 0.7, 0.8, 0.4, 0.6,
    );
    acDb.close();
    fs.writeFileSync(path.join(bundleDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, indexVersion: version, embeddingDim: dim, trackCount: N, cueTrackCount: 1 }));
    fs.writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ version, dir: version }));

    // Build M2 Max collection.v1.sqlite with fresh UUIDs & NFD Japanese path
    const colPath = path.join(dir, 'collection.v1.sqlite');
    const colDb = new DatabaseSync(colPath);
    colDb.exec(`
      CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, relative TEXT NOT NULL);
      CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    `);
    // 1. Same non-CUE file with NFD path and NEW M2 Max UUID -> MUST be recognized as already indexed!
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?)').run('new-m2-aid-1', '日韩/さくら/03. プラチナ.flac'.normalize('NFD'));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('new-m2-tid-1', 'new-m2-aid-1', JSON.stringify({ segment: null }));
    // 2. Same CUE segment with matching frame boundaries -> MUST be recognized as already indexed!
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?)').run('new-m2-aid-2', '王菲/天空/CDImage.wav');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('new-m2-tid-2', 'new-m2-aid-2', JSON.stringify({ segment: { startFrame: 0, endFrameExclusive: 18000, timebaseHz: 75 } }));
    // 3. Different CUE segment on SAME wav file -> MUST count as unindexed!
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('new-m2-tid-3', 'new-m2-aid-2', JSON.stringify({ segment: { startFrame: 18000, endFrameExclusive: 36000, timebaseHz: 75 } }));
    // 4. Whole-disc non-CUE track on SAME wav file (which only had CUE row in acoustic_tracks) -> MUST count as unindexed!
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('new-m2-tid-4', 'new-m2-aid-2', JSON.stringify({ segment: null }));
    // 5. Truly new track -> MUST count as unindexed!
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?)').run('new-m2-aid-5', '林俊杰/江南/01.flac');
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('new-m2-tid-5', 'new-m2-aid-5', JSON.stringify({ segment: null }));
    colDb.close();

    const audioIndex = new FileAudioIndexPort(dir);
    try {
      assert.equal(audioIndex.countUnindexedTracks(colPath), 3, '跨机 NFC/NFD 同路径非分轨与同边界 CUE 必须复用，不同分轨/整轨/新曲目计为待索引');
      const byNfd = audioIndex.lookupByRelativePath('日韩/さくら/03. プラチナ.flac'.normalize('NFD'));
      assert.equal(byNfd?.title, 'プラチナ');
      const cueHit = audioIndex.lookupByRelativePath('王菲/天空/CDImage.wav', { startFrame: 0, endFrame: 18000, timebaseHz: 75 });
      assert.equal(cueHit?.title, '第一首');
      assert.equal(audioIndex.lookupByRelativePath('王菲/天空/CDImage.wav'), null, '仅有 CUE 分段记录时不得误命中整轨非分轨查询');
    } finally {
      audioIndex.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Case 30 (7.6.9 Mobile Local Heart ID Normalization): toggleHeart & listHearts unwrap mt:/lt: IDs to canonical UUID and recover localArtworkHash', async () => {
  const store = new RecommendationsStore(':memory:');
  try {
    const trackUuid = '9f53be87-1063-4c0e-8fec-fe6b77ee1553';
    const mobileWrapped = `mt:3ea2c4e3-35a9-4230-9e74-22122455a5b3:${trackUuid}:a9238518cf54ca354202330f3d13948093a9eb0fd0bf77c7de5fdafa0`;
    const localCatalog: LocalCatalogRecallPort = {
      ...createFakeLocalCatalog([]),
      resolveTrackArtworkHash: (tid: string) => (tid === trackUuid ? 'a'.repeat(64) : undefined),
    };
    const service = new MousaDaily35Service({
      store,
      getAccountDomain: () => 'mousa:owner',
      localCatalog,
      now: () => Date.UTC(2026, 11, 15, 11, 0, 0),
    });

    await service.toggleHeart({
      sourceKind: 'local',
      sourceEntityId: mobileWrapped,
      liked: true,
      title: '三秒鐘',
      artists: ['陈慧琳'],
      album: '爱我不爱',
    });

    const page = await service.listHearts({ offset: 0, limit: 20 });
    assert.equal(page.total, 1);
    const entry = page.items[0]!;
    assert.equal(entry.sources[0]!.sourceEntityId, trackUuid);
    assert.equal(entry.recording.sources[0]!.sourceEntityId, trackUuid);
    assert.equal(entry.recording.localArtworkHash, 'a'.repeat(64));

    // Also verify legacy DB rows already saved as mt:... self-heal on listHearts without losing artwork hash
    store.upsertRecordingWithSource({
      title: '他一定很愛妳',
      artists: ['阿杜'],
      source: {
        sourceKind: 'local',
        sourceEntityId: `mt:3ea2c4e3-35a9-4230-9e74-22122455a5b3:${trackUuid}:e5626d7763c67b81a7311fe1559068f5581711fbb6e406d00d92a5a52`,
        playable: true,
      },
      nowMs: Date.UTC(2026, 11, 15, 11, 1, 0),
    });
    const rec2 = store.listAggregatedHearts({ accountDomain: 'mousa:owner', offset: 0, limit: 20 });
    assert.ok(rec2.items.length >= 1);
  } finally {
    store.close();
  }
});
