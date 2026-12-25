import assert from 'node:assert/strict';
import test from 'node:test';
import type { TrackSummary } from '@music-bridge/contracts';
import type { NeteasePort } from '../src/netease/types.js';
import type { AcousticTrackRecord, AudioIndexPort } from '../src/recommendations/audio-index.js';
import {
  collectDaily35CloudTasteSignals,
  collectHeartbeatCloudSignals,
} from '../src/recommendations/cloud-taste.js';
import {
  buildLocalTrackMatchIndex,
  matchTrackInLocalIndex,
  type LocalCatalogCandidateTrack,
  type LocalCatalogRecallPort,
} from '../src/recommendations/local-catalog-reader.js';
import { buildPersonalTasteModel } from '../src/recommendations/personal-taste.js';
import { scoreTrackQualityPrior } from '../src/recommendations/recommender.js';
import { computeRecordingIdentity } from '../src/recommendations/recording-identity.js';
import { MousaDaily35Service } from '../src/recommendations/service.js';
import { RecommendationsStore, type StoredHeartSeed } from '../src/recommendations/store.js';

function makeVec(dim: number, hotIdx: number, hotVal = 1): Float32Array {
  const v = new Float32Array(dim);
  v[hotIdx % dim] = hotVal;
  return v;
}

function makeLocalCatalogPort(tracks: readonly LocalCatalogCandidateTrack[]): LocalCatalogRecallPort {
  const index = buildLocalTrackMatchIndex(tracks);
  const byId = new Map(tracks.map(t => [t.trackId, t]));
  return {
    listAllPlayableTracks: () => tracks,
    trackById: id => byId.get(id),
    hasTrackId: id => byId.has(id),
    matchTrackToLocal: query => matchTrackInLocalIndex(index, query),
    findByArtists: (artists, limit) => {
      const lowered = new Set(artists.map(a => a.toLowerCase()));
      return tracks.filter(t => t.artists.some(a => lowered.has(a.toLowerCase()))).slice(0, limit);
    },
    findByDecade: (_years, _exclude, limit) => tracks.slice(0, limit),
    sampleDeepCuts: limit => tracks.slice(0, limit),
  };
}

function makeAcousticTrack(tr: LocalCatalogCandidateTrack, rowIndex: number, primaryGenre = 'pop', vocalType = 'female_vocal'): AcousticTrackRecord {
  const ident = computeRecordingIdentity({
    title: tr.title,
    artists: tr.artists,
    ...(tr.durationMs !== undefined ? { durationMs: tr.durationMs } : {}),
  });
  return {
    rowIndex,
    sourceEntityId: tr.trackId,
    recordingId: ident.recordingId,
    workKey: ident.workKey,
    foldedWorkKey: ident.workKey,
    foldedArtistKey: (tr.artists[0] ?? 'unknown').toLowerCase(),
    localTrackId: tr.trackId,
    assetId: tr.assetId,
    isCueSegment: false,
    title: tr.title,
    artists: [...tr.artists],
    ...(tr.album ? { album: tr.album } : {}),
    ...(tr.durationMs ? { durationMs: tr.durationMs } : {}),
    ...(tr.audioFormat ? { audioFormat: tr.audioFormat } : {}),
    relativePath: tr.relativePath ?? `/music/${tr.trackId}.flac`,
    primaryGenre,
    subGenres: [],
    vocalType,
    moodTags: ['深夜治愈'],
    genreConfidence: 0.9,
    genreSources: ['clap'],
    dsp: {
      subBass30_60: 0.25,
      bass60_120: 0.35,
      lowMid120_250: 0.30,
      sustainedBassVsKick: 0.2,
      dynamicRangeDb: 11,
      loudnessLufs: -12,
      spectralCentroidHz: 1800,
      vocalRatio: 0.65,
      harmonicRatio: 0.72,
      onsetDensity: 2.1,
      stereoWidth: 0.6,
    },
  };
}

function makeMockNetease(overrides: Partial<NeteasePort> & { calls?: Record<string, number> } = {}): NeteasePort {
  const { calls = {}, ...rest } = overrides;
  const bump = (name: string) => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  return {
    configured: true,
    async getLikedTracks() {
      bump('getLikedTracks');
      return { items: [], offset: 0, limit: 50, total: 0, hasMore: false };
    },
    async getUserPlaylists() {
      bump('getUserPlaylists');
      return [
        { id: 'pl-liked', name: '我喜欢的音乐', trackCount: 10 },
        { id: 'pl-night', name: '深夜发烧人声', trackCount: 8 },
      ];
    },
    async getPlaylist(id) {
      bump(`getPlaylist:${id}`);
      return {
        id,
        name: '深夜发烧人声',
        trackCount: 2,
        tracks: {
          items: [
            { id: 'ne-co-1', title: '微光夜色', artists: ['陈绮贞'], album: '深夜精选', durationMs: 240_000 },
            { id: 'ne-co-2', title: '海边独白', artists: ['王菲'], album: '深夜精选', durationMs: 255_000 },
          ],
          offset: 0,
          limit: 60,
          total: 2,
          hasMore: false,
        },
      };
    },
    async getDailyRecommendations() {
      bump('getDailyRecommendations');
      return {
        dayKey: '2026-12-24',
        updatedAt: Date.now(),
        tracks: [
          { id: 'ne-daily-1', title: '富士山下', artists: ['陈奕迅'], album: "What's Going On...?", durationMs: 259_000 },
          { id: 'ne-daily-2', title: '云端独有夜曲', artists: ['张学友'], album: '夜色', durationMs: 232_000 },
        ],
      };
    },
    async getSimilarTracks(trackId) {
      bump('getSimilarTracks');
      return [
        { id: `ne-simi-${trackId}-1`, title: '红豆', artists: ['王菲'], album: '唱游', durationMs: 256_000 },
        { id: `ne-simi-${trackId}-2`, title: '在线惊喜单曲', artists: ['林忆莲'], album: '夜太黑', durationMs: 248_000 },
      ];
    },
    async getSimilarArtists() {
      bump('getSimilarArtists');
      return [{ id: 'art-simi-1', name: '林忆莲' }];
    },
    async getSimilarPlaylists() {
      bump('getSimilarPlaylists');
      return [{ id: 'pl-simi-1', name: '深夜发烧', trackCount: 12 }];
    },
    async getArtistTopTracks(artistId) {
      bump('getArtistTopTracks');
      return [
        { id: `ne-top-${artistId}-1`, title: '至少还有你', artists: ['林忆莲'], album: '林忆莲s', durationMs: 274_000 },
      ];
    },
    async getHeartbeatList() {
      bump('getHeartbeatList');
      return [
        { id: 'ne-hb-1', title: '富士山下', artists: ['陈奕迅'], album: "What's Going On...?", durationMs: 259_000 },
        { id: 'ne-hb-2', title: '在线心动彩蛋', artists: ['蔡琴'], album: '机遇', durationMs: 268_000 },
      ];
    },
    async searchTracks() {
      bump('searchTracks');
      return { items: [], offset: 0, limit: 10, total: 0, hasMore: false };
    },
    async searchArtists(q) {
      bump('searchArtists');
      return { items: [{ id: `art:${q}`, name: q }], offset: 0, limit: 3, total: 1, hasMore: false };
    },
    async searchAlbums() {
      return { items: [], offset: 0, limit: 10, total: 0, hasMore: false };
    },
    async getArtist() {
      return { id: '1', name: 'A', tracks: { items: [], offset: 0, limit: 10, total: 0, hasMore: false }, albums: [] } as never;
    },
    async getAlbum() {
      return { id: '1', name: 'A', artistName: 'A', tracks: { items: [], offset: 0, limit: 10, total: 0, hasMore: false } } as never;
    },
    async getTrack(id) {
      return { id, title: `Track ${id}`, artists: ['王菲'], album: 'A', durationMs: 240_000 };
    },
    async getLyrics() {
      return { trackId: '1', status: 'empty', lines: [] } as never;
    },
    async resolveStream() {
      return { url: 'https://example.invalid/a.flac', format: 'flac', bitrateKbps: 900 } as never;
    },
    ...rest,
  } as NeteasePort;
}

test('matchTrackInLocalIndex: TC/SC folding, strict version isolation, duration tolerance, and lossless priority', () => {
  const localTracks: LocalCatalogCandidateTrack[] = [
    {
      trackId: 'loc-mp3',
      assetId: 'a1',
      title: '富士山下',
      artists: ['陳奕迅'],
      album: "What's Going On...?",
      durationMs: 259_000,
      audioFormat: 'MP3',
      isCueSegment: false,
      playableDirect: true,
    },
    {
      trackId: 'loc-wav-hi',
      assetId: 'a2',
      title: '富士山下',
      artists: ['陳奕迅'],
      album: "What's Going On...?",
      durationMs: 260_000,
      audioFormat: 'WAV',
      editionLabel: '24bit/96kHz 母带',
      isCueSegment: false,
      playableDirect: true,
      isPinnedPrimary: true,
    },
    {
      trackId: 'loc-live',
      assetId: 'a3',
      title: '富士山下 (Live)',
      artists: ['陳奕迅'],
      album: 'DUO Concert',
      durationMs: 262_000,
      audioFormat: 'DSD',
      isCueSegment: false,
      playableDirect: true,
    },
    {
      trackId: 'loc-long-outlier',
      assetId: 'a4',
      title: '红豆',
      artists: ['王菲'],
      album: '唱游',
      durationMs: 320_000,
      audioFormat: 'FLAC',
      isCueSegment: false,
      playableDirect: true,
    },
  ];

  const idx = buildLocalTrackMatchIndex(localTracks);

  // 1. 简体查询命中繁体本地 WAV 母带（优先于 MP3，且绝不串到 DSD Live 版）
  const hit = matchTrackInLocalIndex(idx, {
    title: '富士山下',
    artists: ['陈奕迅'],
    album: "What's Going On...?",
    durationMs: 259_000,
  });
  assert.equal(hit?.trackId, 'loc-wav-hi');

  // 2. Live 查询精确命中 Live 版
  const liveHit = matchTrackInLocalIndex(idx, {
    title: '富士山下 (Live)',
    artists: ['陈奕迅'],
    durationMs: 260_000,
  });
  assert.equal(liveHit?.trackId, 'loc-live');

  // 3. 时长偏差 > 12s 拒绝误配
  const badDur = matchTrackInLocalIndex(idx, {
    title: '红豆',
    artists: ['王菲'],
    durationMs: 256_000,
  });
  assert.equal(badDur, undefined);
});

test('scoreTrackQualityPrior: penalizes fillers, exempts classical, boosts representatives & local lossless', () => {
  const repWorkKey = 'wk:rep-hit';
  const filler = scoreTrackQualityPrior(
    { title: 'Intro - 序曲', workKey: 'wk:intro', durationMs: 42_000, primaryGenre: 'mandopop', vocalType: 'instrumental', versionMarkers: [] },
    { userVocalPreferenceShare: 0.92 },
  );
  assert.ok(filler < 0.3, `expected strong filler penalty, got ${filler}`);

  const classical = scoreTrackQualityPrior(
    { title: 'Overture / 序曲', workKey: 'wk:cls', durationMs: 780_000, primaryGenre: 'classical', vocalType: 'instrumental', versionMarkers: [] },
    { userVocalPreferenceShare: 0.92 },
  );
  assert.equal(classical, 1.0);

  const repLocal = scoreTrackQualityPrior(
    { title: '富士山下', workKey: repWorkKey, durationMs: 259_000, primaryGenre: 'cantopop', vocalType: 'male_vocal', versionMarkers: [] },
    { representativeWorkKeys: new Set([repWorkKey]), hasLocalLosslessMatch: true },
  );
  assert.ok(repLocal > 1.5, `expected representative + local lossless boost, got ${repLocal}`);
});

test('buildPersonalTasteModel: stratified 480-heart sampling preserves older historical hearts beyond 160', () => {
  const nowMs = Date.now();
  const seeds: StoredHeartSeed[] = [];
  // 前 220 首是新收藏的 A 艺人流行，后 120 首是早期收藏的 B 艺人爵士
  for (let i = 0; i < 340; i += 1) {
    const isOldJazz = i >= 220;
    const artist = isOldJazz ? `Jazz Master ${i % 6}` : `Recent Pop ${i % 8}`;
    const title = `Song ${i}`;
    const ident = computeRecordingIdentity({ title, artists: [artist] });
    seeds.push({
      recording: {
        recordingId: ident.recordingId,
        workKey: ident.workKey,
        title,
        artists: [artist],
        versionMarkers: [],
        language: isOldJazz ? 'en' : 'zh',
        primaryGenre: isOldJazz ? 'jazz' : 'mandopop',
        vocalType: isOldJazz ? 'instrumental' : 'female_vocal',
        sources: [],
      },
      entityLevel: 'track',
      sources: [],
      firstObservedAt: nowMs - i * 86_400_000,
      updatedAt: nowMs - i * 86_400_000,
    });
  }
  const model = buildPersonalTasteModel({ seeds, recentEvents: [], nowMs });
  assert.ok(model.clusters.some(c => c.genreHint === 'jazz'), 'older jazz hearts beyond index 160 must remain in interest clusters');
});

test('collectDaily35CloudTasteSignals & collectHeartbeatCloudSignals: TTL caching + strict family member isolation', async () => {
  const store = new RecommendationsStore(':memory:');
  const nowMs = Date.UTC(2026, 11, 24, 12, 0, 0);
  const ownerRec = store.upsertRecordingWithSource({
    title: '旅行的意义',
    artists: ['陈绮贞'],
    durationMs: 245_000,
    source: { sourceKind: 'netease', sourceEntityId: '10001', playable: true, trackId: '10001' },
    nowMs,
  });
  store.setHeartSourceState({
    accountDomain: 'mousa:owner',
    recordingId: ownerRec.recordingId,
    sourceKind: 'netease',
    sourceEntityId: '10001',
    entityLevel: 'track',
    liked: true,
    nowMs,
  });

  const ownerCalls: Record<string, number> = {};
  const ownerNetease = makeMockNetease({ calls: ownerCalls });
  const ownerSeeds = store.getActiveHeartSeeds('mousa:owner');

  const first = await collectDaily35CloudTasteSignals({
    store,
    netease: ownerNetease,
    accountDomain: 'mousa:owner',
    recommendationDate: '2026-12-24',
    seeds: ownerSeeds,
    nowMs,
  });
  assert.equal(first.cloudUsed, true);
  assert.ok(first.candidates.some(c => c.channel === 'netease-daily'));
  assert.ok(first.candidates.some(c => c.channel === 'user-playlist-cooccurrence'));
  assert.equal(ownerCalls.getDailyRecommendations, 1);

  // 第二次调用全部命中 SQLite TTL 缓存，不再发起重复外网调用
  const second = await collectDaily35CloudTasteSignals({
    store,
    netease: ownerNetease,
    accountDomain: 'mousa:owner',
    recommendationDate: '2026-12-24',
    seeds: ownerSeeds,
    nowMs: nowMs + 60_000,
  });
  assert.equal(second.cloudUsed, true);
  assert.equal(ownerCalls.getDailyRecommendations, 1, 'cached daily recommendations should not re-fetch');
  assert.equal(ownerCalls.getUserPlaylists, 1, 'cached user playlists should not re-fetch');

  // 家庭成员严格隔离测试：绝不可调用机主个人日推 / 个人歌单 / 原生心动列表！
  const memberDomain = 'member:11111111-1111-1111-1111-111111111111';
  const memberRec = store.upsertRecordingWithSource({
    title: '夜曲',
    artists: ['周杰伦'],
    durationMs: 226_000,
    source: { sourceKind: 'netease', sourceEntityId: '20002', playable: true, trackId: '20002' },
    nowMs,
  });
  store.setHeartSourceState({
    accountDomain: memberDomain,
    recordingId: memberRec.recordingId,
    sourceKind: 'netease',
    sourceEntityId: '20002',
    entityLevel: 'track',
    liked: true,
    nowMs,
  });

  const memberCalls: Record<string, number> = {};
  const memberNetease = makeMockNetease({ calls: memberCalls });
  const memberSeeds = store.getActiveHeartSeeds(memberDomain);

  const memberDaily = await collectDaily35CloudTasteSignals({
    store,
    netease: memberNetease,
    accountDomain: memberDomain,
    recommendationDate: '2026-12-24',
    seeds: memberSeeds,
    nowMs,
  });
  assert.equal(memberCalls.getDailyRecommendations ?? 0, 0, 'family member MUST NOT call owner daily recommendations');
  assert.equal(memberCalls.getUserPlaylists ?? 0, 0, 'family member MUST NOT call owner playlists');
  assert.ok((memberCalls.getSimilarTracks ?? 0) >= 1, 'family member CAN call item-to-item simi_song on own hearts');
  assert.ok(memberDaily.candidates.every(c => c.channel !== 'netease-daily' && c.channel !== 'user-playlist-cooccurrence'));

  const memberHb = await collectHeartbeatCloudSignals({
    store,
    netease: memberNetease,
    accountDomain: memberDomain,
    anchor: memberRec,
    nowMs,
  });
  assert.equal(memberCalls.getHeartbeatList ?? 0, 0, 'family member MUST NOT call owner playmode_intelligence_list');
  assert.equal(memberCalls.getUserPlaylists ?? 0, 0, 'family member MUST NOT inspect owner playlists');
  assert.ok(memberHb.similarTracks.length > 0);
  store.close();
});

test('MousaDaily35Service v3: local-first matching, localOnly switch, and strict v2 opt-in backward compat', async () => {
  const nowMs = Date.UTC(2026, 11, 24, 14, 0, 0);
  const localTracks: LocalCatalogCandidateTrack[] = [
    {
      trackId: 'loc-eason-1',
      assetId: 'asset-eason-1',
      title: '富士山下',
      artists: ['陳奕迅'],
      album: "What's Going On...?",
      durationMs: 259_000,
      audioFormat: 'WAV',
      isCueSegment: false,
      playableDirect: true,
    },
    {
      trackId: 'loc-faye-1',
      assetId: 'asset-faye-1',
      title: '红豆',
      artists: ['王菲'],
      album: '唱游',
      durationMs: 256_000,
      audioFormat: 'FLAC',
      isCueSegment: false,
      playableDirect: true,
    },
    {
      trackId: 'loc-cheer-1',
      assetId: 'asset-cheer-1',
      title: '微光夜色',
      artists: ['陈绮贞'],
      album: '深夜精选',
      durationMs: 240_000,
      audioFormat: 'FLAC',
      isCueSegment: false,
      playableDirect: true,
    },
    {
      trackId: 'loc-sandy-1',
      assetId: 'asset-sandy-1',
      title: '至少还有你',
      artists: ['林忆莲'],
      album: '林忆莲s',
      durationMs: 274_000,
      audioFormat: 'WAV',
      isCueSegment: false,
      playableDirect: true,
    },
  ];
  // 补充足够多的本地曲目供选单填充
  for (let i = 0; i < 40; i += 1) {
    localTracks.push({
      trackId: `loc-extra-${i}`,
      assetId: `asset-extra-${i}`,
      title: `夜色篇章 ${i}`,
      artists: [`本地歌手 ${i % 15}`],
      album: `本地专辑 ${i % 10}`,
      durationMs: 220_000 + i * 1000,
      audioFormat: i % 2 === 0 ? 'WAV' : 'FLAC',
      isCueSegment: false,
      playableDirect: true,
      primaryGenre: 'pop',
      vocalType: 'female_vocal',
    });
  }

  const localCatalog = makeLocalCatalogPort(localTracks);

  // 1) enableCloudTaste 未开启（兼容默认）：绝对零网易云调用，policyVersion 为 v2.0
  {
    const storeV2 = new RecommendationsStore(':memory:');
    const callsV2: Record<string, number> = {};
    const svcV2 = new MousaDaily35Service({
      store: storeV2,
      getAccountDomain: () => 'mousa:owner',
      netease: makeMockNetease({ calls: callsV2 }),
      localCatalog,
      now: () => nowMs,
    });
    const seedRec = storeV2.upsertRecordingWithSource({
      title: '旅行的意义',
      artists: ['陈绮贞'],
      durationMs: 245_000,
      source: { sourceKind: 'netease', sourceEntityId: '99901', playable: true, trackId: '99901' },
      nowMs,
    });
    storeV2.setHeartSourceState({
      accountDomain: 'mousa:owner',
      recordingId: seedRec.recordingId,
      sourceKind: 'netease',
      sourceEntityId: '99901',
      entityLevel: 'track',
      liked: true,
      nowMs,
    });
    const issueV2 = await svcV2.getDaily35Issue({ targetClient: 'desktop' });
    assert.equal(issueV2.policyVersion, 'daily35-radar-v2.0');
    assert.equal(Object.keys(callsV2).length, 0, 'enableCloudTaste=false MUST make zero NetEase calls');
    storeV2.close();
  }

  // 2) enableCloudTaste: true（v3.0）：云端协同命中的《富士山下》自动升级为本地 WAV 无损原件；localOnly=true 全员本地无损
  {
    const storeV3 = new RecommendationsStore(':memory:');
    const callsV3: Record<string, number> = {};
    const svcV3 = new MousaDaily35Service({
      store: storeV3,
      getAccountDomain: () => 'mousa:owner',
      netease: makeMockNetease({ calls: callsV3 }),
      enableCloudTaste: true,
      localCatalog,
      now: () => nowMs,
    });
    const seedRec = storeV3.upsertRecordingWithSource({
      title: '旅行的意义',
      artists: ['陈绮贞'],
      durationMs: 245_000,
      source: { sourceKind: 'netease', sourceEntityId: '99901', playable: true, trackId: '99901' },
      nowMs,
    });
    storeV3.setHeartSourceState({
      accountDomain: 'mousa:owner',
      recordingId: seedRec.recordingId,
      sourceKind: 'netease',
      sourceEntityId: '99901',
      entityLevel: 'track',
      liked: true,
      nowMs,
    });

    const issueV3 = await svcV3.getDaily35Issue({ targetClient: 'desktop' });
    assert.equal(issueV3.policyVersion, 'daily35-radar-v3.0');
    assert.ok((callsV3.getDailyRecommendations ?? 0) >= 1);

    const easonItem = issueV3.items.find(i => i.recording.title === '富士山下');
    assert.ok(easonItem, 'cloud collaborative hit 《富士山下》 should enter Daily35 v3');
    assert.equal(easonItem!.recording.sources[0]?.sourceKind, 'local', 'cloud hit owned locally MUST put local WAV source first');
    assert.equal(easonItem!.recording.sources[0]?.sourceEntityId, 'loc-eason-1');

    const localOnlyIssue = await svcV3.getDaily35Issue({ targetClient: 'desktop', localOnly: true });
    assert.ok(localOnlyIssue.items.length > 0);
    for (const item of localOnlyIssue.items) {
      assert.ok(
        item.recording.sources.some(s => s.sourceKind === 'local' && s.playable),
        `localOnly Daily35 item ${item.recording.title} MUST have a playable local source`,
      );
    }
    storeV3.close();
  }
});

test('HeartbeatRadioEngine: mode ratios, local-first, infinite dedup, live skip drift, and cross-member isolation', async () => {
  const nowMs = Date.UTC(2026, 11, 24, 15, 0, 0);
  const store = new RecommendationsStore(':memory:');

  // 构造 16 首本地无损库曲目（前 8 首红心，后 8 首未红心）
  const localTracks: LocalCatalogCandidateTrack[] = [];
  const acousticMap = new Map<string, AcousticTrackRecord>();
  const embeddings = new Map<string, Float32Array>();

  const seedTitles = ['夜色温柔', '月光独白', '晚风微凉', '初光记忆', '旧城情书', '南山小调', '深巷微雨', '微光之歌'];
  const discTitles = ['富士山下', '红豆', '至少还有你', '暗涌', '约定', '倾城', '暧昧', '容易受伤的女人'];

  seedTitles.forEach((title, i) => {
    const tr: LocalCatalogCandidateTrack = {
      trackId: `loc-heart-${i}`,
      assetId: `asset-h-${i}`,
      title,
      artists: [`红心歌手 ${i}`],
      album: `红心专辑 ${i}`,
      durationMs: 240_000,
      audioFormat: i % 2 === 0 ? 'WAV' : 'FLAC',
      isCueSegment: false,
      playableDirect: true,
      primaryGenre: 'pop',
      vocalType: 'female_vocal',
    };
    localTracks.push(tr);
    const ac = makeAcousticTrack(tr, i);
    acousticMap.set(ac.recordingId, ac);
    embeddings.set(ac.recordingId, makeVec(16, i < 4 ? 0 : 1));
  });

  discTitles.forEach((title, i) => {
    const tr: LocalCatalogCandidateTrack = {
      trackId: `loc-disc-${i}`,
      assetId: `asset-d-${i}`,
      title,
      artists: i === 0 ? ['陳奕迅'] : i === 1 ? ['王菲'] : i === 2 ? ['林忆莲'] : [`发现歌手 ${i}`],
      album: `发现专辑 ${i}`,
      durationMs: i === 0 ? 259_000 : i === 1 ? 256_000 : i === 2 ? 274_000 : 250_000,
      audioFormat: 'WAV',
      isCueSegment: false,
      playableDirect: true,
      primaryGenre: 'pop',
      vocalType: 'female_vocal',
    };
    localTracks.push(tr);
    const ac = makeAcousticTrack(tr, 20 + i);
    acousticMap.set(ac.recordingId, ac);
    // 前半发现与维度 0 高度契合，后半偏向维度 2
    embeddings.set(ac.recordingId, makeVec(16, i < 4 ? 0 : 2));
  });

  const localCatalog = makeLocalCatalogPort(localTracks);
  const audioIndex: AudioIndexPort = {
    indexVersion: 'test-clap-v1',
    async queryNeighbors(_ids, limit) {
      return [...acousticMap.values()].slice(8, 8 + limit).map((track, idx) => ({
        recordingId: track.recordingId,
        similarity: 0.85 - idx * 0.03,
        seedRecordingId: 'seed',
        track,
        evidenceTags: ['人声质地'],
        reasonDetail: '人声与编曲气质接近',
      }));
    },
    async getEmbeddingsByRecordingIds(ids) {
      const m = new Map<string, Float32Array>();
      for (const id of ids) {
        const v = embeddings.get(id);
        if (v) m.set(id, v);
      }
      return m;
    },
    lookupTrackProfile(ref) {
      return acousticMap.get(ref.recordingId)
        ?? [...acousticMap.values()].find(t => t.title === ref.title)
        ?? null;
    },
  };

  // 将前 8 首以网易云红心形式写入机主红心账本（验证心动模式自动优先映射到本机 NAS 无损！）
  const heartRecordingIds: string[] = [];
  seedTitles.forEach((title, i) => {
    const rec = store.upsertRecordingWithSource({
      title,
      artists: [`红心歌手 ${i}`],
      album: `红心专辑 ${i}`,
      durationMs: 240_000,
      source: { sourceKind: 'netease', sourceEntityId: `500${i}`, playable: true, trackId: `500${i}` },
      nowMs: nowMs - i * 1000,
    });
    store.setHeartSourceState({
      accountDomain: 'mousa:owner',
      recordingId: rec.recordingId,
      sourceKind: 'netease',
      sourceEntityId: `500${i}`,
      entityLevel: 'track',
      liked: true,
      nowMs: nowMs - i * 1000,
    });
    heartRecordingIds.push(rec.recordingId);
  });

  let activeDomain = 'mousa:owner';
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => activeDomain,
    netease: makeMockNetease(),
    enableCloudTaste: true,
    localCatalog,
    audioIndex,
    now: () => nowMs,
  });

  // 1. 开启 balanced 心动会话，锚点及红心全部优先升级为本地无损
  const startBalanced = await service.heartbeatStart({
    seedRecordingId: heartRecordingIds[0],
    mode: 'balanced',
    batchSize: 10,
  });
  assert.equal(startBalanced.anchor.recording.recordingId, heartRecordingIds[0]);
  assert.equal(startBalanced.anchor.sourceMode, 'local_lossless', 'NetEase heart anchor owned locally MUST play local lossless first');
  assert.equal(startBalanced.anchor.recording.sources[0]?.sourceKind, 'local');
  assert.equal(startBalanced.items.length, 10);
  const balHearts = startBalanced.items.filter(i => i.kind === 'heart').length;
  const balDisc = startBalanced.items.filter(i => i.kind === 'discovery').length;
  assert.ok(balHearts >= 4 && balDisc >= 2, `balanced mode should interleave hearts (${balHearts}) and discoveries (${balDisc})`);
  assert.ok(startBalanced.localMatchRate >= 0.7, `expected high local match rate, got ${startBalanced.localMatchRate}`);

  // 2. localOnly=true 模式下，绝不出现 netease_fallback
  const startLocalOnly = await service.heartbeatStart({
    seedRecordingId: heartRecordingIds[0],
    mode: 'discovery',
    localOnly: true,
    batchSize: 8,
  });
  assert.ok(startLocalOnly.items.length >= 6);
  assert.ok(startLocalOnly.items.every(i => i.sourceMode === 'local_lossless'), 'localOnly Heartbeat MUST emit only local_lossless tracks');
  assert.equal(startLocalOnly.localMatchRate, 1);

  // 3. 无限续批无重复
  const nextPage = await service.heartbeatNext({ sessionId: startBalanced.sessionId, count: 4 });
  const initialIds = new Set(startBalanced.items.map(i => i.recording.recordingId));
  for (const item of nextPage.items) {
    assert.ok(!initialIds.has(item.recording.recordingId), `heartbeatNext emitted duplicate ${item.recording.title}`);
  }

  // 4. 实时反馈：快速切歌触发负向漂移并返回替代曲目；dislike 永久写入黑名单
  const targetSkip = startBalanced.items.find(i => i.kind === 'discovery')!;
  const skipFb = await service.heartbeatFeedback({
    sessionId: startBalanced.sessionId,
    recordingId: targetSkip.recording.recordingId,
    signal: 'manual_skip',
    listenedMs: 6_500,
    replacementCount: 3,
  });
  assert.equal(skipFb.driftApplied, true);
  assert.ok((skipFb.replacementItems?.length ?? 0) >= 1, 'manual_skip should return replacement tracks');

  const listenTarget = startBalanced.items.find(i => i.kind === 'heart')!;
  const posFb = await service.heartbeatFeedback({
    sessionId: startBalanced.sessionId,
    recordingId: listenTarget.recording.recordingId,
    signal: 'effective_listen',
    listenedMs: 120_000,
  });
  assert.equal(posFb.driftApplied, true);

  const dislikeTarget = nextPage.items[0];
  if (dislikeTarget) {
    await service.heartbeatFeedback({
      sessionId: startBalanced.sessionId,
      recordingId: dislikeTarget.recording.recordingId,
      signal: 'dislike',
      listenedMs: 4_000,
    });
    assert.ok(store.getBlockedRecordingIds('mousa:owner').has(dislikeTarget.recording.recordingId), 'dislike in heartbeat MUST block recording');
  }

  // 5. 跨家庭成员隔离：另一成员不可访问机主 sessionId
  activeDomain = 'member:22222222-2222-2222-2222-222222222222';
  await assert.rejects(
    () => service.heartbeatNext({ sessionId: startBalanced.sessionId, count: 2 }),
    /不存在或已过期/u,
  );
  store.close();
});
