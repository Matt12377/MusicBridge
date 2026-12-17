import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  createDefaultAudioDspConfig,
  createDefaultAudioStudioToneConfig,
  isLibraryReadCommand,
  type AudioDspConfig,
  type AudioEngineSnapshot,
  type MBListeningQueueRequest,
  type MobileHeaderPairs,
  type PlaybackSnapshot,
} from '@music-bridge/contracts';
import { createMobileRoonRemoteBackend, isMobileRoonRemoteRequest, type MobileRoonRemotePort } from '../src/main/mobile-roon-remote-backend.js';
import { createMobileDaily35Backend, type MobileDaily35Port } from '../src/main/mobile-daily35-backend.js';
import { browseListening, createBrowseIpcReader } from '../src/main/mobile-listening-browser.js';
import type { MobileAuthService } from '../../../packages/bridge-core/src/mobile/types.js';

const auth = {
  async authenticate(deviceId: string) { return { deviceId, datasetId: '合成工作库', deviceEpoch: 1, accountDomain: '合成账号' }; },
  async assertCurrent() {},
} as unknown as MobileAuthService;
function input(path: string, body: unknown, key: string, deviceId = '合成手机甲') {
  return { method: 'POST', path, query: [], headers: [['idempotency-key', key]] as MobileHeaderPairs,
    body: new TextEncoder().encode(JSON.stringify(body)), accessToken: deviceId, signal: new AbortController().signal };
}

test('家庭队列分页完整才会播放，断线重发不重复，其他设备不能接管', async () => {
  const committed: MBListeningQueueRequest[] = [];
  const snapshot: PlaybackSnapshot = { state:'idle', queue:{items:[], index:-1, hasNext:false, hasPrevious:false},
    positionMs:0, canNext:false, canPrevious:false, canStop:false, canPause:false, canResume:false };
  const unexpected = async () => { throw new Error('队列测试意外调用了其他遥控操作'); };
  const port: MobileRoonRemotePort = { getPlaybackState:async () => snapshot, getVolume:async () => null, listZones:async () => ({ zones: [] }),
    setVolume: unexpected, selectZone: unexpected, pause: unexpected, resume: unexpected, next: unexpected, previous: unexpected,
    stop: unexpected, playNeteaseTrack: unexpected, playLocalTrack: unexpected,
    async applyQueue(req: MBListeningQueueRequest) { committed.push(req); return snapshot; } };
  const backend = createMobileRoonRemoteBackend({ auth, assertCurrent() {}, port,
    qualify: async (_principal, items) => items.map(row => ({ source: 'netease' as const, trackId:row.trackId })) });
  const send = (body: unknown, key = randomUUID(), device?: string) => backend.dispatch(input('/mobile/v1/roon/control', body, key, device));
  const transfer = randomUUID(), key = randomUUID();
  const rows = Array.from({length:65}, (_,i) => ({ source:'netease', trackId:String(i+1), versionId:'合成版', contentRevision:'合成修订' }));
  const chunk = (offset: number) => ({ action:'stageQueue', transfer, offset, total:rows.length, items:rows.slice(offset,offset+32) });
  const command = { action:'applyQueue', mode:'replace', zoneId:'测试区域', transfer, index:34 };
  await send(chunk(0)); await send(chunk(0));
  await assert.rejects(send(command, key)); assert.equal(committed.length, 0);
  await send(chunk(32)); await send(chunk(64));
  await assert.rejects(send(command, key, '合成手机乙'));
  await Promise.all([send(command,key),send(command,key)]);
  assert.equal(committed.length, 1);
  assert.deepEqual(committed[0]?.items.map(row => row.trackId), rows.map(r => r.trackId));
  assert.equal(committed[0]?.index, 34);
  await assert.rejects(send({...command,index:35},key));
});

test('applyQueue 在音区切换或队列修订号过期时返回 409 SOURCE_CHANGED 且不执行播放', async () => {
  const committed: MBListeningQueueRequest[] = [];
  const queueId = randomUUID();
  let selectedZoneId = 'zone-A';
  let revision = '2';
  const snapshot = (): PlaybackSnapshot => ({
    state: 'playing',
    shuffle: true,
    selectedZoneId,
    queue: { queueId, revision, items: [], index: 0, hasNext: false, hasPrevious: false },
    positionMs: 0,
    canNext: false,
    canPrevious: false,
    canStop: true,
    canPause: true,
    canResume: false,
  });
  const unexpected = async () => { throw new Error('unexpected remote call'); };
  const port: MobileRoonRemotePort = {
    getPlaybackState: async () => snapshot(),
    getVolume: async () => null,
    listZones: async () => ({
      zones: [
        { zoneId: 'zone-A', displayName: '客厅', state: 'playing', selected: selectedZoneId === 'zone-A' },
        { zoneId: 'zone-B', displayName: '书房', state: 'stopped', selected: selectedZoneId === 'zone-B' },
      ],
    }),
    setVolume: unexpected,
    selectZone: unexpected,
    pause: unexpected,
    resume: unexpected,
    next: unexpected,
    previous: unexpected,
    stop: unexpected,
    playNeteaseTrack: unexpected,
    playLocalTrack: unexpected,
    async applyQueue(req: MBListeningQueueRequest) {
      committed.push(req);
      return snapshot();
    },
  };
  const backend = createMobileRoonRemoteBackend({
    auth,
    assertCurrent() {},
    port,
    qualify: async (_principal, items) => items.map(row => ({ source: 'netease' as const, trackId: row.trackId })),
  });
  const send = (body: unknown) => backend.dispatch(input('/mobile/v1/roon/control', body, randomUUID()));
  const sampleItem = [{ source: 'netease', trackId: '101', versionId: 'v1', contentRevision: 'r1' }];

  const current = await backend.dispatch({
    ...input('/mobile/v1/roon/state', {}, randomUUID()), method: 'GET', body: new Uint8Array(),
  });
  assert.equal(JSON.parse(new TextDecoder().decode(current.body)).playback.shuffle, true);

  // 1. 队列修订号过期 -> 409 SOURCE_CHANGED，不触达 applyQueue
  await assert.rejects(
    send({ action: 'applyQueue', mode: 'replace', zoneId: 'zone-A', items: sampleItem, index: 0, queueId, revision: '1' }),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { status?: number }).status === 409 && (err as { code?: string }).code === 'SOURCE_CHANGED',
  );
  assert.equal(committed.length, 0);

  // 2. 当前选中房间已切换至 zone-B，旧请求目标仍是 zone-A -> 409 SOURCE_CHANGED
  selectedZoneId = 'zone-B';
  await assert.rejects(
    send({ action: 'applyQueue', mode: 'replace', zoneId: 'zone-A', items: sampleItem, index: 0, queueId, revision: '2' }),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { status?: number }).status === 409 && (err as { code?: string }).code === 'SOURCE_CHANGED',
  );
  assert.equal(committed.length, 0);

  // 3. 房间与修订号完全一致 -> 正常执行一次
  selectedZoneId = 'zone-A';
  const ok = await send({ action: 'applyQueue', mode: 'replace', zoneId: 'zone-A', items: sampleItem, index: 0, queueId, revision: '2' });
  assert.equal(ok.status, 200);
  assert.equal(committed.length, 1);
});

test('阅读本期不换歌，只有明确换一批才重新编排，同一次重试只编排一次', async () => {
  let generation = 0;
  const port = { getIssue: async ({refresh}: {refresh?: boolean}) => ({ issueId:'测试期-' + (refresh ? ++generation : generation) }) } as unknown as MobileDaily35Port;
  const backend = createMobileDaily35Backend({auth, assertCurrent() {}, port});
  const key = randomUUID(), read = {...input('/mobile/v1/mousa/daily-35', {}, key), method:'GET'};
  const renew = input('/mobile/v1/mousa/daily-35/renew',{timeZone:'Asia/Shanghai'},key);
  const first = await backend.dispatch(read);
  assert.deepEqual((await backend.dispatch(read)).body, first.body);
  const [one, two] = await Promise.all([backend.dispatch(renew),backend.dispatch(renew)]);
  assert.equal(generation, 1); assert.deepEqual(one.body,two.body);
  assert.deepEqual((await backend.dispatch(read)).body,one.body);
});

test('流派、子类、语种及文本同时送到查询，第二页延续同一结果修订', async () => {
  const captured: unknown[] = [];
  const read = (async (command: string, payload: { offset?: number }) => {
    if (command === 'libraryGovernance.getGenreFacets') return {languages:[], genres:[], updatedAt:Date.now()};
    assert.equal(command,'libraryGovernance.listTracksByFacet'); captured.push(payload);
    return {total:61,revision:'genres-稳定',items:Array.from({length:payload.offset ? 1 : 60},(_,i) => ({
      trackId:String(i + (payload.offset ?? 0)), title:'合成曲目', artist:'合成艺人',album:'合成专辑',audioFormat:'FLAC',
    }))};
  }) as Parameters<typeof browseListening>[1];
  const filters = new Map([['kind','genres'],['genre','爵士'],['sub','人声'],['language','粤语'],['q','现场']]);
  const first = await browseListening(filters,read);
  assert.equal(first.next,60); filters.set('offset','60');
  const last = await browseListening(filters,read);
  assert.deepEqual(captured[1],{offset:60,limit:60,language:'粤语',primaryGenre:'爵士',subGenre:'人声',query:'现场'});
  assert.equal(last.next,null); assert.equal(first.revision,last.revision); assert.equal(last.rows[0]?.id,'60');
});

test('createBrowseIpcReader 仅对 LIBRARY_READ_COMMANDS 传递读取取消协议，本地频道/流派/声学不被 CoreSupervisor 拒绝', async () => {
  const signal = new AbortController().signal;
  const observed: Array<{ command: string; hasRead: boolean }> = [];
  const supervisorRequest = (async (command: string, _payload: unknown, _datasetId?: string, read?: { signal?: AbortSignal }) => {
    if (read && !isLibraryReadCommand(command)) {
      throw new Error('写命令不能使用读取取消协议');
    }
    observed.push({ command, hasRead: Boolean(read) });
    if (command === 'mousaDaily35.getLocalChannelPreviews') return { channels: [] };
    if (command === 'mousaDaily35.getLocalChannel') {
      return { channel: { id: 'hk-tw-pop', title: '港台流行' }, generatedDate: '2026-12-14', seedSalt: 0, items: [] };
    }
    if (command === 'libraryGovernance.getGenreFacets') return { languages: [], genres: [], updatedAt: 0 };
    if (command === 'libraryGovernance.listTracksByFacet') return { total: 0, revision: 'r1', items: [] };
    if (command === 'musicAnalysis.getOverview') return { tagBuckets: [] };
    if (command === 'musicAnalysis.queryTracks') return { total: 0, hasMore: false, items: [] };
    if (command === 'library.playlists') return [];
    throw new Error('unexpected command ' + command);
  }) as Parameters<typeof createBrowseIpcReader>[0];

  const reader = createBrowseIpcReader(supervisorRequest, 'dataset-1', signal);
  await browseListening(new Map([['kind', 'channels']]), reader);
  await browseListening(new Map([['kind', 'channel'], ['id', 'hk-tw-pop']]), reader);
  await browseListening(new Map([['kind', 'genres']]), reader);
  await browseListening(new Map([['kind', 'semantic']]), reader);
  await browseListening(new Map([['kind', 'netease']]), reader);

  assert.deepEqual(observed, [
    { command: 'mousaDaily35.getLocalChannelPreviews', hasRead: false },
    { command: 'mousaDaily35.getLocalChannel', hasRead: false },
    { command: 'libraryGovernance.getGenreFacets', hasRead: false },
    { command: 'libraryGovernance.listTracksByFacet', hasRead: false },
    { command: 'musicAnalysis.getOverview', hasRead: false },
    { command: 'musicAnalysis.queryTracks', hasRead: false },
    { command: 'library.playlists', hasRead: true },
  ]);
});

test('kind=explore 同时叠加语种、流派、子流派与声学标签，并返回三轴维度列表', async () => {
  const captured: unknown[] = [];
  const read = (async (command: string, payload: unknown) => {
    if (command === 'libraryGovernance.getGenreFacets') {
      return {
        languages: [{ code: 'zh-yue', label: '粤语', trackCount: 420 }],
        genres: [{ code: 'pop', label: '流行', trackCount: 800, subGenres: [{ code: 'ballad', label: '抒情', trackCount: 300 }] }],
        updatedAt: Date.now(),
      };
    }
    if (command === 'musicAnalysis.getOverview') {
      return { tagBuckets: [{ tag: 'late-night', label: '深夜静听', count: 500 }, { tag: 'empty-tag', label: '空', count: 0 }] };
    }
    if (command === 'libraryGovernance.listTracksByFacet') {
      captured.push(payload);
      return {
        total: 1,
        revision: 'explore-rev-1',
        items: [{
          trackId: 't-100', title: '当年情', artist: '陈洁丽', album: '醉花荫',
          editionLabel: '香港首版', audioFormat: 'FLAC',
        }],
      };
    }
    throw new Error('unexpected command ' + command);
  }) as Parameters<typeof browseListening>[1];

  const page = await browseListening(new Map([
    ['kind', 'explore'],
    ['language', 'zh-yue'],
    ['genre', 'pop'],
    ['sub', 'ballad'],
    ['tag', 'late-night'],
    ['q', '当年'],
  ]), read);

  assert.deepEqual(captured[0], {
    offset: 0,
    limit: 60,
    language: 'zh-yue',
    primaryGenre: 'pop',
    subGenre: 'ballad',
    semanticTag: 'late-night',
    query: '当年',
  });
  assert.equal(page.total, 1);
  assert.equal(page.languages?.length, 1);
  assert.equal(page.genres?.length, 1);
  assert.deepEqual(page.semanticTags, [{ code: 'late-night', label: '深夜静听', trackCount: 500 }]);
  assert.equal(page.rows[0]?.version, '香港首版');
});

test('GET /mobile/v1/audio-engine/track-loudness 鉴权、参数校验与返回曲目响度', async () => {
  assert.equal(isMobileRoonRemoteRequest('GET', '/mobile/v1/audio-engine/track-loudness'), true);
  assert.equal(isMobileRoonRemoteRequest('POST', '/mobile/v1/audio-engine/track-loudness'), false);

  const seen: string[] = [];
  const snapshot: PlaybackSnapshot = { state: 'idle', queue: { items: [], index: -1, hasNext: false, hasPrevious: false },
    positionMs: 0, canNext: false, canPrevious: false, canStop: false, canPause: false, canResume: false };
  const unexpected = async () => { throw new Error('unexpected'); };
  const port: MobileRoonRemotePort = {
    getPlaybackState: async () => snapshot, getVolume: async () => null, listZones: async () => ({ zones: [] }),
    setVolume: unexpected, selectZone: unexpected, pause: unexpected, resume: unexpected, next: unexpected, previous: unexpected,
    stop: unexpected, playNeteaseTrack: unexpected, playLocalTrack: unexpected,
    getTrackLoudness: async (trackId) => {
      seen.push(trackId);
      return { found: true, integratedLufs: -28.11, truePeakDbtp: -13.7 };
    },
  };
  const backend = createMobileRoonRemoteBackend({ auth, assertCurrent() {}, port });

  const reply = await backend.dispatch({
    method: 'GET',
    path: '/mobile/v1/audio-engine/track-loudness',
    query: [['trackId', 'mt:11111111-1111-4111-8111-111111111111:73c90bfa-3be6-4a53-8c66-e3045d25b4e8:deadbeef']],
    headers: [],
    body: new Uint8Array(),
    accessToken: '合成手机甲',
    signal: new AbortController().signal,
  });
  assert.equal(reply.status, 200);
  const parsed = JSON.parse(new TextDecoder().decode(reply.body));
  assert.deepEqual(parsed, { found: true, integratedLufs: -28.11, truePeakDbtp: -13.7 });
  assert.deepEqual(seen, ['mt:11111111-1111-4111-8111-111111111111:73c90bfa-3be6-4a53-8c66-e3045d25b4e8:deadbeef']);

  await assert.rejects(
    backend.dispatch({
      method: 'GET',
      path: '/mobile/v1/audio-engine/track-loudness',
      query: [],
      headers: [],
      body: new Uint8Array(),
      accessToken: '合成手机甲',
      signal: new AbortController().signal,
    }),
  );
  await assert.rejects(
    backend.dispatch({
      method: 'GET',
      path: '/mobile/v1/audio-engine/track-loudness',
      query: [['trackId', 'track:1']],
      headers: [],
      body: new Uint8Array(),
      accessToken: null,
      signal: new AbortController().signal,
    }),
  );
});

test('POST /mobile/v1/roon/control action=discoverUpnp 触发 UPnP 扫描并返回最新设备状态', async () => {
  let discovered = false;
  const snapshot: PlaybackSnapshot = { state: 'idle', queue: { items: [], index: -1, hasNext: false, hasPrevious: false },
    positionMs: 0, canNext: false, canPrevious: false, canStop: false, canPause: false, canResume: false };
  const unexpected = async () => { throw new Error('unexpected'); };
  const port: MobileRoonRemotePort = {
    getPlaybackState: async () => snapshot,
    getVolume: async () => null,
    listZones: async () => ({
      zones: discovered ? [{ zoneId: 'mousa-upnp:n200', displayName: 'Aurender N200', state: 'stopped', selected: false }] : [],
    }),
    setVolume: unexpected, selectZone: unexpected, pause: unexpected, resume: unexpected, next: unexpected, previous: unexpected,
    stop: unexpected, playNeteaseTrack: unexpected, playLocalTrack: unexpected,
    discoverUpnp: async () => {
      discovered = true;
      return {
        upnpDevices: [{ udn: 'uuid:n200', friendlyName: 'Aurender N200', host: '192.168.5.46', port: 49152, online: true, supportsDsd: true, supportsGapless: true }],
      } as never;
    },
  };
  const backend = createMobileRoonRemoteBackend({ auth, assertCurrent() {}, port });
  const reply = await backend.dispatch(input('/mobile/v1/roon/control', { action: 'discoverUpnp' }, randomUUID()));
  assert.equal(reply.status, 200);
  const parsed = JSON.parse(new TextDecoder().decode(reply.body));
  assert.equal(parsed.ok, true);
  assert.match(parsed.message, /1 台局域网 UPnP/);
  assert.equal(parsed.state.zones.length, 1);
  assert.equal(parsed.state.zones[0].zoneId, 'mousa-upnp:n200');
});

test('POST /mobile/v1/audio-engine/studio-tone & reset-clips 同步全套手机同款调音参数并遵守安全锁', async () => {
  assert.equal(isMobileRoonRemoteRequest('POST', '/mobile/v1/audio-engine/studio-tone'), true);
  assert.equal(isMobileRoonRemoteRequest('POST', '/mobile/v1/audio-engine/reset-clips'), true);

  let currentCfg: AudioDspConfig = createDefaultAudioDspConfig();
  let recordingLocked = false;
  let clipped = 3;
  const makeSnap = (): AudioEngineSnapshot => ({
    engineAvailable: true,
    engineVersion: '1.0.0',
    activePresetId: null,
    recordingPureDirectLocked: recordingLocked,
    config: structuredClone(currentCfg),
    presets: [],
    devicePresetBindings: {},
    coreAudioDevices: [],
    upnpDevices: [],
    telemetry: {
      state: 'playing',
      backend: 'upnp',
      zoneId: 'mousa-upnp:synthetic-n200',
      deviceName: 'N200-000abb-USB',
      inputFormat: 'DSD64',
      outputFormat: '24-bit FLAC / 88.2 kHz',
      inputSampleRateHz: 88200,
      outputSampleRateHz: 88200,
      bitPerfect: false,
      exclusiveActive: false,
      integerModeActive: false,
      dopActive: false,
      studioToneActive: true,
      appliedHeadroomDb: 0,
      appliedLevelingDb: -2.4,
      peakDbLeft: -3.2,
      peakDbRight: -3.5,
      limiterReductionDb: -0.6,
      clippedSamples: clipped,
      stages: [],
    },
    loudnessStatus: {
      totalTracks: 0,
      analyzedTracks: 0,
      pendingTracks: 0,
      albumCount: 0,
      scanning: false,
      currentTrackTitle: null,
    },
  });

  const snapshot: PlaybackSnapshot = { state: 'playing', queue: { items: [], index: -1, hasNext: false, hasPrevious: false },
    positionMs: 0, canNext: false, canPrevious: false, canStop: false, canPause: false, canResume: false };
  const unexpected = async () => { throw new Error('unexpected'); };
  const port: MobileRoonRemotePort = {
    getPlaybackState: async () => snapshot,
    getVolume: async () => null,
    listZones: async () => ({ zones: [] }),
    setVolume: unexpected, selectZone: unexpected, pause: unexpected, resume: unexpected, next: unexpected, previous: unexpected,
    stop: unexpected, playNeteaseTrack: unexpected, playLocalTrack: unexpected,
    getAudioEngineSnapshot: async () => makeSnap(),
    updateAudioConfig: async (cfg) => { currentCfg = structuredClone(cfg); return makeSnap(); },
    resetAudioClips: async () => { clipped = 0; return makeSnap().telemetry; },
  };
  const backend = createMobileRoonRemoteBackend({ auth, assertCurrent() {}, port });

  const tonePayload = {
    ...createDefaultAudioStudioToneConfig(false),
    clearBass: 4.5,
    tiltDb: -1.5,
    vocalFocus: 2.0,
    spatialStage: 0.4,
    transientPunch: 0.3,
    analogMode: 'tube',
    analogDepth: 0.55,
    airAmount: 0.35,
    volumeLevelingEnabled: true,
    volumeLevelingTargetLufs: -16,
  };
  const res = await backend.dispatch(input('/mobile/v1/audio-engine/studio-tone', tonePayload, randomUUID()));
  assert.equal(res.status, 200);
  const parsed = JSON.parse(new TextDecoder().decode(res.body));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.audioEngine.studioTone.clearBass, 4.5);
  assert.equal(parsed.audioEngine.studioTone.analogMode, 'tube');
  assert.equal(parsed.audioEngine.volumeLevelingEnabled, true);
  assert.equal(parsed.audioEngine.volumeLevelingTargetLufs, -16);
  assert.equal(parsed.audioEngine.limiterReductionDb, -0.6);
  assert.equal(parsed.audioEngine.clippedSamples, 3);
  assert.equal(currentCfg.output.pureDirect, false);

  const resetRes = await backend.dispatch(input('/mobile/v1/audio-engine/reset-clips', {}, randomUUID()));
  assert.equal(resetRes.status, 200);
  const resetParsed = JSON.parse(new TextDecoder().decode(resetRes.body));
  assert.equal(resetParsed.ok, true);
  assert.equal(resetParsed.audioEngine.clippedSamples, 0);

  // Recording Pure Direct lock rejects disabling directSource
  recordingLocked = true;
  const lockedRes = await backend.dispatch(input('/mobile/v1/audio-engine/studio-tone', { ...tonePayload, directSource: false }, randomUUID()));
  const lockedParsed = JSON.parse(new TextDecoder().decode(lockedRes.body));
  assert.equal(lockedParsed.ok, false);
  assert.match(lockedParsed.message, /录音母带输出中/);
});

test('手机接力后重复播放和暂停只确认实际状态，过期房间或曲目不执行控制', async () => {
  let state: 'playing' | 'paused' = 'playing';
  const queueId = randomUUID();
  const actions: string[] = [];
  const unexpected = async () => { throw new Error('不应切换设备、移动队列或重新点歌'); };
  const port: MobileRoonRemotePort = {
    getPlaybackState: async () => ({
      state, selectedZoneId: '客厅', queue: { queueId, revision: '6', items: [], index: -1, hasNext: false, hasPrevious: false },
      positionMs: 9000, canNext: false, canPrevious: false, canStop: true,
      canPause: state === 'playing', canResume: state === 'paused',
    }),
    getVolume: async () => null, listZones: async () => ({ zones: [{ zoneId: '客厅', displayName: '客厅', selected: true }] }),
    setVolume: unexpected, selectZone: unexpected, next: unexpected, previous: unexpected,
    stop: unexpected, playNeteaseTrack: unexpected, playLocalTrack: unexpected,
    resume: async () => { actions.push('播放'); state = 'playing'; },
    pause: async () => { actions.push('暂停'); state = 'paused'; },
  };
  const backend = createMobileRoonRemoteBackend({ auth, assertCurrent() {}, port });
  const send = async (action: string, extra = {}) => {
    const response = await backend.dispatch(input('/mobile/v1/roon/control', { action, zoneId: '客厅', ...extra }, randomUUID()));
    return JSON.parse(new TextDecoder().decode(response.body));
  };
  assert.equal((await send('play')).state.playback.state, 'playing');
  assert.deepEqual(actions, []);
  await assert.rejects(send('pause', { zoneId: '书房' }), { code: 'SOURCE_CHANGED' });
  await assert.rejects(send('pause', { entryId: randomUUID() }), { code: 'SOURCE_CHANGED' });
  await assert.rejects(send('toggle', { queueId, revision: '5' }), { code: 'SOURCE_CHANGED' });
  await send('pause');
  assert.equal((await send('pause')).state.playback.state, 'paused');
  await send('play');
  assert.deepEqual(actions, ['暂停', '播放']);
});
