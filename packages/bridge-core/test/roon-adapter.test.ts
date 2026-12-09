import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventListeners } from 'node:events';
import { runConfirmedTrackAction } from '../src/roon/confirmed-track-action.js';
import {
  MOUSA_ROON_EXTENSION_VERSION,
  RoonAudioInputAdapter,
  summarizeRoonTimePayload,
  summarizeRoonResponseBody,
  type RoonAudioInputAdapterOptions,
} from '../src/roon/adapter.js';
import type {
  RoonApiInstance,
  RoonApiOptions,
  RoonAudioInputService,
  RoonAudioInputPlayOptions,
  RoonAudioInputSession,
  RoonCore,
  RoonRequiredServiceConstructor,
  RoonSdk,
  RoonSettingsOptions,
  RoonSettingsService,
  RoonStatusService,
  RoonTransportService,
  RoonZoneChangeCallback,
  RoonWsConnectOptions,
} from '../src/roon/sdk.js';
import type {
  RoonBrowseApi,
  RoonBrowseShapeSummary,
  RoonImageApi,
} from '../src/roon/library.js';
import { BridgeError } from '../src/shared/errors.js';
import { createLogger, type Logger } from '../src/shared/logger.js';

const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

class FakeAudioInput implements RoonAudioInputService {
  beginSessionCalls = 0;
  beginSessionOptions: unknown[] = [];
  beginSessionCallbacks: Array<
    ((message: unknown, body: unknown) => void) | undefined
  > = [];
  beginSessionCallback:
    | ((message: unknown, body: unknown) => void)
    | undefined;
  endSessionCallbacks: Array<
    ((message: unknown, body: unknown) => void) | undefined
  > = [];
  playCalls = 0;
  playOptions: RoonAudioInputPlayOptions[] = [];
  playCallbacks: Array<
    ((message: unknown, body: unknown) => void) | undefined
  > = [];
  playCallback:
    | ((message: unknown, body: unknown) => void)
    | undefined;
  autoPlay = true;
  autoEndSession = true;
  beforeEndSession: (() => void) | undefined;

  begin_session(
    options: unknown,
    callback: (message: unknown, body: unknown) => void,
  ): RoonAudioInputSession {
    const sessionIndex = this.beginSessionCalls;
    this.beginSessionCalls += 1;
    this.beginSessionOptions.push(options);
    this.beginSessionCallbacks.push(callback);
    this.beginSessionCallback = callback;
    return {
      end_session: (callback) => {
        this.beforeEndSession?.();
        this.endSessionCallbacks[sessionIndex] = callback;
        if (this.autoEndSession) callback('SessionEnded', {});
      },
    };
  }

  update_transport_controls(
    _options: unknown,
    callback: (message: unknown, body: unknown) => void,
  ): void {
    callback('Success', {});
  }

  play(
    options: RoonAudioInputPlayOptions,
    callback: (message: unknown, body: unknown) => void,
  ): void {
    this.playCalls += 1;
    this.playOptions.push(options);
    this.playCallbacks.push(callback);
    this.playCallback = callback;
    if (this.autoPlay) callback('Playing', {});
  }

  emitSession(message: unknown, body: unknown = {}): void {
    this.beginSessionCallback?.(message, body);
  }

  emitSessionAt(index: number, message: unknown, body: unknown = {}): void {
    this.beginSessionCallbacks[index]?.(message, body);
  }

  emitPlay(message: unknown, body: unknown = {}): void {
    this.playCallback?.(message, body);
  }

  emitPlayAt(index: number, message: unknown, body: unknown = {}): void {
    this.playCallbacks[index]?.(message, body);
  }

  endSessionAt(index: number): void {
    this.endSessionCallbacks[index]?.('SessionEnded', {});
  }
}

class FakeTransport implements RoonTransportService {
  private zoneCallback: RoonZoneChangeCallback | undefined;
  readonly seekCalls: Array<{ zone: string; how: 'absolute' | 'relative'; seconds: number }> = [];
  readonly controlCalls: Array<
    | { zone: string; control: 'play' | 'pause' | 'playpause' | 'stop' | 'previous' | 'next' }
    | { zoneId: string; control: 'play' | 'pause' }
  > = [];
  controlResult: false | string = false;
  respondToSeek = true;
  respondToControl = true;

  subscribe_zones(callback: RoonZoneChangeCallback): void {
    this.zoneCallback = callback;
  }

  seek(zone: string, how: 'absolute' | 'relative', seconds: number, callback: (error: string | false) => void): void {
    this.seekCalls.push({ zone, how, seconds });
    if (this.respondToSeek) callback(false);
  }

  control(
    zone: string | { zone_id: string },
    control: 'play' | 'pause' | 'playpause' | 'stop' | 'previous' | 'next',
    callback: (error: string | false) => void,
  ): void {
    if (typeof zone === 'string') {
      this.controlCalls.push({ zone, control });
    } else {
      this.controlCalls.push({ zoneId: zone.zone_id, control: control as 'play' | 'pause' });
    }
    if (this.respondToControl) callback(this.controlResult);
  }

  emit(response: string, message: { zones?: readonly unknown[]; zones_added?: readonly unknown[]; zones_changed?: readonly unknown[]; zones_removed?: readonly (string | { zone_id?: unknown })[]; zones_seek_changed?: readonly unknown[] }): void {
    this.zoneCallback?.(response, message);
  }
}

class FakeBrowse implements RoonBrowseApi {
  browse(
    _options: Record<string, unknown>,
    callback: (error: string | false, body: unknown) => void,
  ): void {
    callback(false, { list: { level: 1 } });
  }

  load(
    _options: Record<string, unknown>,
    callback: (error: string | false, body: unknown) => void,
  ): void {
    callback(false, { offset: 0, items: [] });
  }
}

class FakeImage implements RoonImageApi {
  get_image(
    _imageKey: string,
    _options: Record<string, unknown>,
    callback: (error: string | false, contentType?: string, imageBody?: Buffer) => void,
  ): void {
    callback(false, 'image/jpeg', Buffer.from('fake-image'));
  }
}

class FakeCore implements RoonCore {
  readonly display_name = 'Fake Core';
  readonly audioInput = new FakeAudioInput();
  readonly transport = new FakeTransport();
  readonly browse = new FakeBrowse();
  readonly image = new FakeImage();
  readonly services = {
    RoonApiAudioInput: this.audioInput,
    RoonApiTransport: this.transport,
    RoonApiBrowse: this.browse,
    RoonApiImage: this.image,
  };
  readonly moo = { transport: { ws: { _socket: {
    localAddress: '192.168.50.10', remoteAddress: '192.168.50.20', destroyed: false,
  } } } };
}

class FakeSettings implements RoonSettingsService {
  constructor(readonly options: RoonSettingsOptions) {}

  saveOutput(outputId: string): void {
    this.options.save_settings(
      { send_complete: () => undefined },
      false,
      { values: { output: { output_id: outputId } } },
    );
  }

  saveZone(outputId: string, name: string): void {
    this.options.save_settings(
      { send_complete: () => undefined },
      false,
      { values: { zone: { output_id: outputId, name } } },
    );
  }
}

class FakeStatus implements RoonStatusService {
  set_status(_message: string, _isError: boolean): void {}
}

class FakeApi implements RoonApiInstance {
  readonly core = new FakeCore();
  readonly initServiceCalls: Array<{
    provided_services: readonly unknown[];
    required_services: readonly RoonRequiredServiceConstructor[];
    optional_services: readonly RoonRequiredServiceConstructor[];
  }> = [];
  startDiscoveryCalls = 0;
  stopDiscoveryCalls = 0;
  disconnectAllCalls = 0;
  saveConfigCalls = 0;
  readonly wsConnectCalls: Array<{ host: string; port: number }> = [];
  readonly wsConnectCallbacks: RoonWsConnectOptions[] = [];
  readonly wsCloseCalls: number[] = [];

  constructor(
    readonly options: RoonApiOptions,
    private readonly config: Map<string, unknown>,
  ) {}

  load_config(key: string): unknown {
    return this.config.get(key);
  }

  save_config(key: string, value: unknown): void {
    this.saveConfigCalls += 1;
    this.config.set(key, value);
  }

  init_services(options: {
    provided_services?: readonly unknown[];
    required_services?: readonly RoonRequiredServiceConstructor[];
    optional_services?: readonly RoonRequiredServiceConstructor[];
  }): void {
    this.initServiceCalls.push({
      provided_services: options.provided_services ?? [],
      required_services: options.required_services ?? [],
      optional_services: options.optional_services ?? [],
    });
  }

  start_discovery(): void {
    this.startDiscoveryCalls += 1;
  }

  ws_connect(options: RoonWsConnectOptions): unknown {
    this.wsConnectCalls.push({ host: options.host, port: options.port });
    this.wsConnectCallbacks.push(options);
    const index = this.wsCloseCalls.push(0) - 1;
    return { transport: { close: () => { this.wsCloseCalls[index] = this.wsCloseCalls[index]! + 1; } } };
  }

  stop_discovery(): void {
    this.stopDiscoveryCalls += 1;
  }

  disconnect_all(): void {
    this.disconnectAllCalls += 1;
  }

  pair(): void {
    this.options.core_paired(this.core);
  }

  unpair(): void {
    this.options.core_unpaired(this.core);
  }
}

class FakeSdk implements RoonSdk {
  readonly config = new Map<string, unknown>();
  readonly apis: FakeApi[] = [];
  readonly settings: FakeSettings[] = [];
  readonly status: FakeStatus[] = [];

  readonly audioInputService = class FakeAudioInputService {};
  readonly transportService = class FakeTransportService {};
  readonly browseService = class FakeBrowseService {};
  readonly imageService = class FakeImageService {};

  createApi(options: RoonApiOptions): RoonApiInstance {
    const api = new FakeApi(options, this.config);
    this.apis.push(api);
    return api;
  }

  createSettings(
    _roon: RoonApiInstance,
    options: RoonSettingsOptions,
  ): RoonSettingsService {
    const service = new FakeSettings(options);
    this.settings.push(service);
    return service;
  }

  createStatus(_roon: RoonApiInstance): RoonStatusService {
    const service = new FakeStatus();
    this.status.push(service);
    return service;
  }

}

interface AdapterTestOptions extends Pick<RoonAudioInputAdapterOptions, 'onCoreNetworkChanged' | 'isTrustedMediaOrigin' | 'onIntegrationDiagnostic'> {
  sessionBeginTimeoutMs?: number;
  playingTimeoutMs?: number;
  transportTimeoutMs?: number;
  trackIdFactory?: () => string;
  playbackMode?: 'channel' | 'track';
  mode?: 'local-core' | 'remote-core-development';
  iconPort?: number;
  coreHost?: string;
  corePort?: number;
  onTimeShape?: (summary: import('../src/roon/adapter.js').RoonTimeShapeSummary) => void;
  onBrowseShape?: (summary: RoonBrowseShapeSummary) => void;
}

function recordingLogger(): {
  logger: Logger;
  events: Array<{ event: string; fields: Record<string, unknown> }>;
} {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const record = (event: string, fields?: Record<string, unknown>): void => {
    events.push({ event, fields: fields ?? {} });
  };
  return {
    events,
    logger: {
      debug: record,
      info: record,
      warn: record,
      error: record,
    },
  };
}

function makeHarness(
  options: AdapterTestOptions = {},
  logger: Logger = silentLogger,
): { adapter: RoonAudioInputAdapter; sdk: FakeSdk } {
  const sdk = new FakeSdk();
  return {
    adapter: new RoonAudioInputAdapter(logger, sdk, options),
    sdk,
  };
}

test('控制订阅只在当前 Core 的真实 Subscribed 回执后记录，旧回调不冒充重连', async () => {
  const log = recordingLogger(), { adapter, sdk } = makeHarness({}, log.logger);
  await adapter.start(); const api = sdk.apis[0]!; api.pair();
  assert.equal(log.events.some(value => value.event === 'roon_zones_subscribed'), false);
  api.core.transport.emit('Subscribed', { zones: [] });
  assert.equal(log.events.filter(value => value.event === 'roon_zones_subscribed').length, 1);
  api.unpair(); api.core.transport.emit('Subscribed', { zones: [] });
  assert.equal(log.events.filter(value => value.event === 'roon_zones_subscribed').length, 1);
  await adapter.shutdown();
});

test('显式直连合并error和close重拨，退出关闭持有连接并撤销定时器', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { adapter, sdk } = makeHarness({ coreHost: '127.0.0.1', corePort: 19330 });
  await adapter.start();
  const api = sdk.apis[0]!;
  api.wsConnectCallbacks[0]!.onerror?.(undefined);
  api.wsConnectCallbacks[0]!.onclose?.();
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 1);
  t.mock.timers.tick(250);
  assert.equal(api.wsConnectCalls.length, 2);
  assert.deepEqual(api.wsCloseCalls, [1, 0]);
  api.wsConnectCallbacks[1]!.onclose?.();
  await adapter.shutdown();
  assert.deepEqual(api.wsCloseCalls, [1, 1]);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  t.mock.timers.tick(60_000);
  assert.equal(api.wsConnectCalls.length, 2);
});

test('显式直连连续失败仅执行五次有界重拨', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { adapter, sdk } = makeHarness({ coreHost: '127.0.0.1', corePort: 19330 });
  await adapter.start();
  const api = sdk.apis[0]!;
  for (const delay of [250, 1_000, 4_000, 10_000, 30_000]) {
    api.wsConnectCallbacks.at(-1)!.onerror?.(undefined);
    t.mock.timers.tick(delay);
  }
  api.wsConnectCallbacks.at(-1)!.onerror?.(undefined);
  assert.equal(api.wsConnectCalls.length, 6);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  await adapter.shutdown();
});

test('媒体hook完成前不订阅Zone也不允许播放，地址来自实际socket', async () => {
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const changes: Array<{ localAddress: string; remoteAddress: string } | undefined> = [];
  const { adapter, sdk } = makeHarness({ onCoreNetworkChanged: async connection => {
    changes.push(connection);
    if (connection) await gate;
  } });
  await adapter.start();
  sdk.settings[0]!.saveOutput('output-1');
  const api = sdk.apis[0]!;
  api.pair();
  assert.deepEqual(changes, [{ localAddress: '192.168.50.10', remoteAddress: '192.168.50.20' }]);
  api.core.transport.emit('Subscribed', { zones: [{ zone_id: 'zone-1', outputs: [{ output_id: 'output-1' }] }] });
  assert.equal(adapter.getState().status, 'paired');
  assert.deepEqual(adapter.listZones(), []);
  await assert.rejects(adapter.play(playRequest), (error: unknown) => error instanceof BridgeError && error.code === 'ROON_NOT_PAIRED');
  ready();
  await nextTurn();
  api.core.transport.emit('Subscribed', { zones: [{ zone_id: 'zone-1', outputs: [{ output_id: 'output-1' }] }] });
  assert.equal(adapter.getState().status, 'ready');
  await adapter.shutdown();
  assert.equal(changes.at(-1), undefined);
});

test('socket缺失或媒体准备失败均关闭播放准入，不回退到拨号host', async () => {
  for (const missingSocket of [true, false]) {
    const changes: Array<{ localAddress: string; remoteAddress: string } | undefined> = [];
    const { adapter, sdk } = makeHarness({ onCoreNetworkChanged: async connection => {
      changes.push(connection);
      if (connection) throw new Error('合成监听失败');
    } });
    await adapter.start();
    const api = sdk.apis[0]!;
    api.core.moo.transport.ws._socket.destroyed = missingSocket;
    api.pair();
    await nextTurn();
    assert.equal(adapter.getState().status, 'paired');
    assert.equal(adapter.getLibraryService(), undefined);
    assert.equal(changes.at(-1), undefined);
    await assert.rejects(adapter.play(playRequest), (error: unknown) => error instanceof BridgeError && error.code === 'ROON_NOT_PAIRED');
    assert.equal(api.core.audioInput.beginSessionCalls, 0);
    await adapter.shutdown();
  }
});

test('当前Core断开立即撤销媒体，迟到准备失败不能撤销新Core', async () => {
  let rejectOld!: (error: Error) => void;
  const oldPreparation = new Promise<void>((_resolve, reject) => { rejectOld = reject; });
  const changes: Array<{ localAddress: string; remoteAddress: string } | undefined> = [];
  const { adapter, sdk } = makeHarness({ onCoreNetworkChanged: connection => {
    changes.push(connection);
    return connection?.remoteAddress === '192.168.50.20' ? oldPreparation : Promise.resolve();
  } });
  await adapter.start();
  sdk.settings[0]!.saveOutput('output-1');
  const api = sdk.apis[0]!;
  api.pair();
  api.unpair();
  assert.equal(changes.at(-1), undefined);
  const replacement = new FakeCore();
  replacement.moo.transport.ws._socket.remoteAddress = '192.168.50.30';
  api.options.core_paired(replacement);
  await nextTurn();
  replacement.transport.emit('Subscribed', { zones: [{ zone_id: 'replacement-zone', outputs: [{ output_id: 'output-1' }] }] });
  assert.equal(adapter.getState().selectedZoneId, 'replacement-zone');
  const before = changes.length;
  rejectOld(new Error('旧Core迟到失败'));
  await nextTurn();
  api.options.core_unpaired(api.core);
  api.core.transport.emit('Subscribed', { zones: [{ zone_id: 'stale-zone', outputs: [{ output_id: 'output-1' }] }] });
  assert.equal(adapter.getState().selectedZoneId, 'replacement-zone');
  assert.equal(changes.length, before);
  await adapter.shutdown();
});

test('旧Zone订阅、非当前Core断开和旧API回调不能覆盖新状态', async () => {
  const { adapter, api, sdk } = await makeReadyHarness();
  const replacement = new FakeCore();
  api.options.core_paired(replacement);
  replacement.transport.emit('Subscribed', { zones: [{ zone_id: 'replacement-zone', outputs: [{ output_id: 'output-1' }] }] });
  api.unpair();
  api.core.transport.emit('Subscribed', { zones: [{ zone_id: 'old-zone', outputs: [{ output_id: 'output-1' }] }] });
  assert.equal(adapter.getState().selectedZoneId, 'replacement-zone');
  await adapter.shutdown();
  await adapter.start();
  api.options.core_paired(api.core);
  assert.equal(adapter.getState().status, 'discovering');
  sdk.apis[1]!.pair();
  sdk.apis[1]!.core.transport.emit('Subscribed', { zones: [{ zone_id: 'restarted-zone', outputs: [{ output_id: 'output-1' }] }] });
  api.options.core_unpaired(api.core);
  assert.equal(adapter.getState().selectedZoneId, 'restarted-zone');
  await adapter.shutdown();
});

test('媒体准备中的退出等待撤销且迟到准备不能重新开放Core', async () => {
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const changes: Array<{ localAddress: string; remoteAddress: string } | undefined> = [];
  const { adapter, sdk } = makeHarness({ onCoreNetworkChanged: connection => {
    changes.push(connection);
    return connection ? gate : Promise.resolve();
  } });
  await adapter.start();
  const api = sdk.apis[0]!;
  api.pair();
  const exiting = adapter.shutdown();
  await nextTurn();
  assert.equal(changes.at(-1), undefined);
  ready();
  await exiting;
  api.core.transport.emit('Subscribed', { zones: [{ zone_id: 'old-zone', outputs: [{ output_id: 'output-1' }] }] });
  api.pair();
  assert.equal(adapter.getState().status, 'discovering');
  assert.equal(adapter.getLibraryService(), undefined);
});

test('可信媒体origin仅额外允许固定PNG，拒绝query、hash、凭据和其他origin', async () => {
  const origin = 'http://192.168.50.10:45678';
  const { adapter, api } = await makeReadyHarness({ isTrustedMediaOrigin: candidate => candidate === origin });
  for (const iconUrl of [
    `${origin}/assets/icon.png?x=1`, `${origin}/assets/icon.png#x`, `${origin}/assets/icon.svg`,
    'http://user:password@192.168.50.10:45678/assets/icon.png', 'http://192.168.50.11:45678/assets/icon.png',
  ]) {
    await assert.rejects(adapter.play({ ...playRequest, iconUrl }), (error: unknown) => error instanceof BridgeError && error.details?.reason === 'invalid_icon_url');
  }
  assert.equal(api.core.audioInput.beginSessionCalls, 0);
  const playing = adapter.play({ ...playRequest, iconUrl: `${origin}/assets/icon.png` });
  await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-session' });
  await playing;
  assert.equal((api.core.audioInput.beginSessionOptions[0] as { icon_url: string }).icon_url, `${origin}/assets/icon.png`);
  await adapter.shutdown();
});

test('接入诊断仅按真实dispatch与当前会话回执推进，Paused保留独立语义', async () => {
  const stages: string[] = [];
  const observations: Array<{ mediaUrl: string; current: boolean; durationMs: number }> = [];
  const { adapter, api } = await makeReadyHarness({ onIntegrationDiagnostic: (request, event) => {
    observations.push({ mediaUrl: request.mediaUrl, current: event.current, durationMs: event.durationMs });
    stages.push(event.stage);
  } });
  const playing = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.autoPlay = false;
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-session' });
  assert.deepEqual(stages, ['stopping', 'stopped', 'begin_session', 'session_began', 'play_dispatched']);
  api.core.audioInput.emitPlay('Paused');
  await playing;
  assert.equal(adapter.getState().status, 'paused');
  assert.equal(stages.includes('playing'), false);
  api.core.audioInput.emitPlay('Playing');
  assert.equal(stages.at(-1), 'playing');
  await adapter.stop();
  const before = stages.length;
  api.core.audioInput.emitPlay('Playing');
  assert.equal(stages.length, before);
  assert.equal(observations.every(event => event.mediaUrl === playRequest.mediaUrl && event.current && Number.isFinite(event.durationMs) && event.durationMs >= 0), true);
  await adapter.shutdown();
});

test('接入诊断旁观者抛错不改变真实播放，超时只报告相应阶段', async t => {
  const stages: Array<{ stage: string; phase?: string }> = [];
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 50, onIntegrationDiagnostic: (_request, event) => {
    stages.push(event);
    throw new Error('合成旁观者错误');
  } });
  const first = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-session' });
  await first;
  assert.equal(adapter.getState().status, 'playing');
  await adapter.stop();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const second = adapter.play(playRequest);
  const rejected = assert.rejects(second, (error: unknown) => error instanceof BridgeError && error.message === 'ROON_SESSION_BEGIN_TIMEOUT');
  await nextTurn();
  t.mock.timers.tick(50);
  await rejected;
  assert.equal(stages.some(event => event.stage === 'session_timeout' && event.phase === 'awaiting_session'), true);
  await adapter.shutdown();
});

const playRequest = {
  mediaUrl: 'http://test.invalid/stream/fake',
  iconUrl: 'http://127.0.0.1:38502/assets/icon.png',
  metadata: {
    id: 'track-1',
    title: 'Fake Track',
    artists: ['Fake Artist'],
    album: 'Fake Album',
  },
};

test('Roon extension metadata identifies the beta candidate without the POC suffix', async () => {
  const { adapter, sdk } = makeHarness();

  await adapter.start();
  assert.deepEqual(
    {
      extensionId: sdk.apis[0]?.options.extension_id,
      displayName: sdk.apis[0]?.options.display_name,
      displayVersion: sdk.apis[0]?.options.display_version,
    },
    {
      extensionId: 'com.musicbridgeforroon.netease.poc',
      displayName: 'Music Bridge for Roon',
      displayVersion: MOUSA_ROON_EXTENSION_VERSION,
    },
  );
  await adapter.stop();
});

test('paired core exposes the Roon library service while registering Browse/Image as optional capabilities', async () => {
  const { adapter, sdk } = await makeReadyHarness();

  assert.ok(adapter.getLibraryService());
  assert.deepEqual(sdk.apis[0]?.initServiceCalls[0]?.required_services, [
    sdk.audioInputService,
    sdk.transportService,
  ]);
  assert.deepEqual(sdk.apis[0]?.initServiceCalls[0]?.optional_services, [
    sdk.browseService,
    sdk.imageService,
  ]);

  await adapter.shutdown();
});

test('paired Core routes bounded Browse shape diagnostics through the formal Adapter', async () => {
  const summaries: RoonBrowseShapeSummary[] = [];
  const { adapter } = await makeReadyHarness({
    onBrowseShape: (summary) => summaries.push(summary),
  });

  await adapter.getLibraryService()?.browseAlbums({ offset: 0, limit: 20 });

  assert.deepEqual(summaries.map((summary) => summary.operation), ['browse', 'load']);
  assert.doesNotMatch(JSON.stringify(summaries), /item_key|multi_session_key/u);
  await adapter.shutdown();
});

test('remote development uses an isolated Roon extension identity, settings key, and icon port', async () => {
  const { adapter, sdk } = makeHarness({
    mode: 'remote-core-development',
    iconPort: 38513,
  });

  await adapter.start();
  assert.deepEqual(
    {
      extensionId: sdk.apis[0]?.options.extension_id,
      displayName: sdk.apis[0]?.options.display_name,
    },
    {
      extensionId: 'com.musicbridgeforroon.netease.dev',
      displayName: 'Music Bridge for Roon — Dev Mac',
    },
  );

  sdk.settings[0]?.saveOutput('dev-output');
  assert.deepEqual(sdk.config.get('settings.remote-core-development'), {
    output: { output_id: 'dev-output' },
  });
  assert.equal(sdk.config.has('settings'), false);

  await adapter.stop();
});

test('remote development connects through the bounded Core websocket instead of UDP discovery', async () => {
  const { adapter, sdk } = makeHarness({
    mode: 'remote-core-development',
    coreHost: '127.0.0.1',
    corePort: 19330,
  });

  await adapter.start();

  assert.deepEqual(sdk.apis[0]?.wsConnectCalls, [{ host: '127.0.0.1', port: 19330 }]);
  assert.equal(sdk.apis[0]?.startDiscoveryCalls, 0);
  await adapter.stop();
});

async function makeReadyHarness(
  options: AdapterTestOptions = {},
  logger: Logger = silentLogger,
): Promise<{
  adapter: RoonAudioInputAdapter;
  sdk: FakeSdk;
  api: FakeApi;
}> {
  const harness = makeHarness(options, logger);
  await harness.adapter.start();
  harness.sdk.settings[0]?.saveOutput('output-1');
  const api = harness.sdk.apis[0];
  assert.ok(api);
  api.pair();
  api.core.transport.emit('Subscribed', {
    zones: [
      {
        zone_id: 'zone-1',
        display_name: 'Fake Zone',
        outputs: [{ output_id: 'output-1' }],
        is_seek_allowed: true,
        is_pause_allowed: true,
        is_play_allowed: true,
        is_previous_allowed: true,
        is_next_allowed: true,
      },
    ],
  });
  return { ...harness, api };
}

async function nextTurn(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('当前 Zone 观测包含有界封面键及真实导航能力，缺失字段不沿用旧值', async () => {
  const { adapter, api } = await makeReadyHarness();
  const zone = { zone_id: 'zone-1', state: 'playing', outputs: [{ output_id: 'output-1' }],
    is_next_allowed: true, is_previous_allowed: false,
    now_playing: { three_line: { line1: '合成续播歌曲' }, image_key: 'private-transport-image' } };
  api.core.transport.emit('Changed', { zones_changed: [zone] });
  const observed = adapter.getSelectedZonePlaybackObservation();
  assert.equal(observed?.imageKey, 'private-transport-image');
  assert.equal(observed?.canNext, true);
  assert.equal(observed?.canPrevious, false);
  assert.doesNotMatch(JSON.stringify(adapter.getState()), /private-transport-image/);
  await adapter.control('next');
  await assert.rejects(adapter.control('previous'), { code: 'ROON_TRANSPORT_UNAVAILABLE' });
  for (const imageKey of ['', ' ', 'x'.repeat(513), undefined]) {
    api.core.transport.emit('Changed', { zones_changed: [{ ...zone, is_next_allowed: undefined,
      now_playing: { ...zone.now_playing, image_key: imageKey } }] });
    assert.equal(adapter.getSelectedZonePlaybackObservation()?.imageKey, undefined);
    assert.equal(adapter.getSelectedZonePlaybackObservation()?.canNext, false);
  }
  await adapter.shutdown();
});

async function startSecondPlayback(
  adapter: RoonAudioInputAdapter,
  api: FakeApi,
): Promise<{ playback: Promise<void> }> {
  api.core.audioInput.autoEndSession = false;
  const secondPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.endSessionAt(0);
  await nextTurn();
  assert.equal(api.core.audioInput.beginSessionCalls, 2);
  return { playback: secondPlayback };
}

async function completeSecondPlayback(
  api: FakeApi,
  secondPlayback: Promise<void>,
): Promise<void> {
  api.core.audioInput.emitSessionAt(1, 'SessionBegan', {
    session_id: 'opaque-session-2',
  });
  api.core.audioInput.emitPlayAt(1, 'Playing');
  await secondPlayback;
}

test('start begins Roon discovery and reports discovering', async () => {
  const { adapter, sdk } = makeHarness();

  await adapter.start();

  assert.equal(sdk.apis[0]?.startDiscoveryCalls, 1);
  assert.deepEqual(adapter.getState(), { status: 'discovering' });
});

test('Roon Time sampler keeps only bounded shape and validation metadata', () => {
  const summary = summarizeRoonTimePayload({
    time: 12.5,
    data: { position_ms: 1_250, userContent: 'must-not-escape' },
    opaqueToken: 'must-not-escape',
  });

  assert.deepEqual(summary, {
    bodyPresent: true,
    bodyType: 'object',
    topLevelKeys: ['data', 'opaqueToken', 'time'],
    nestedKeys: ['data.position_ms', 'data.userContent'],
    candidates: [
      { path: 'data.position_ms', type: 'number', finite: true, safeInteger: true, nonNegative: true, durationBounded: true },
      { path: 'data.userContent', type: 'string' },
      { path: 'opaqueToken', type: 'string' },
      { path: 'time', type: 'number', finite: true, safeInteger: false, nonNegative: true, durationBounded: true },
    ],
  });
  assert.equal(JSON.stringify(summary).includes('12.5'), false);
  assert.equal(JSON.stringify(summary).includes('must-not-escape'), false);
});

test('unverified Roon Time callback fields are ignored until a real shape is verified', async () => {
  const summaries: unknown[] = [];
  const { adapter, api } = await makeReadyHarness({
    onTimeShape: (summary) => summaries.push(summary),
  });
  const positions: number[] = [];
  adapter.setTimeHandler((event) => positions.push(event.positionMs));
  api.core.audioInput.autoPlay = false;
  const playback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  api.core.audioInput.emitPlay('Time', { time: 12.5 });
  api.core.audioInput.emitPlay('Time', { position_ms: -1 });
  api.core.audioInput.emitPlay('Time', { position_ms: 1_250 });
  api.core.audioInput.emitPlay('Playing');
  await playback;
  api.core.audioInput.emitPlay('Time', { data: { timeMs: 1_250 } });
  assert.deepEqual(positions, []);
  assert.equal(summaries.length, 4);
  assert.doesNotMatch(JSON.stringify(summaries), /1250/);
});

test('verified Roon Time seek_position_ms is consumed as milliseconds', async () => {
  const { adapter, api } = await makeReadyHarness();
  const positions: number[] = [];
  adapter.setTimeHandler((event) => positions.push(event.positionMs));
  api.core.audioInput.autoPlay = false;
  const playback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  api.core.audioInput.emitPlay('Playing');
  await playback;
  api.core.audioInput.emitPlay('Time', { seek_position_ms: 1_250 });
  assert.deepEqual(positions, [1_250]);
});

test('paired Core without a selected Zone reports paired', async () => {
  const { adapter, sdk } = makeHarness();
  await adapter.start();

  sdk.apis[0]?.pair();

  assert.deepEqual(adapter.getState(), {
    status: 'paired',
    coreName: 'Fake Core',
  });
});

test('saved output and subscribed zones produce a ready selected Zone', async () => {
  const { adapter, sdk } = makeHarness();
  await adapter.start();

  sdk.settings[0]?.saveOutput('output-1');
  const api = sdk.apis[0];
  api?.pair();
  api?.core.transport.emit('Subscribed', {
    zones: [
      {
        zone_id: 'zone-1',
        display_name: 'Fake Zone',
        outputs: [{ output_id: 'output-1' }],
      },
    ],
  });

  assert.deepEqual(adapter.getState(), {
    status: 'ready',
    coreName: 'Fake Core',
    selectedZoneId: 'zone-1',
    selectedZoneName: 'Fake Zone',
  });
});

test('Roon Transport seek/control use only the selected zone and official allowlisted calls', async () => {
  const { adapter, api } = await makeReadyHarness();

  let seekSettled = false;
  const seeking = adapter.seek(2_500).then(() => {
    seekSettled = true;
  });
  await nextTurn();
  assert.equal(seekSettled, false);
  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      display_name: 'Fake Zone',
      state: 'playing',
      seek_position: 2.5,
      is_seek_allowed: true,
      is_pause_allowed: true,
      is_play_allowed: false,
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  await seeking;
  await adapter.control('pause');

  assert.deepEqual(api.core.transport.seekCalls, [
    { zone: 'zone-1', how: 'absolute', seconds: 2.5 },
  ]);
  assert.deepEqual(api.core.transport.controlCalls, [
    { zone: 'zone-1', control: 'pause' },
  ]);
  await adapter.shutdown();
});

test('Roon Transport stop does not resolve before the selected Zone confirms inactive', async () => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 5 });

  let settled = false;
  const stopping = adapter.control('stop').then(() => {
    settled = true;
  });
  await nextTurn();
  assert.equal(settled, false);

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      display_name: 'Fake Zone',
      state: 'paused',
      is_seek_allowed: true,
      is_pause_allowed: false,
      is_play_allowed: true,
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  await stopping;

  assert.equal(settled, true);
  assert.deepEqual(api.core.transport.controlCalls, [
    { zone: 'zone-1', control: 'stop' },
  ]);
  await adapter.shutdown();
});

test('Roon Transport fails closed when a zone does not advertise seek capability', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      display_name: 'Fake Zone',
      outputs: [{ output_id: 'output-1' }],
      is_seek_allowed: false,
      is_pause_allowed: false,
      is_play_allowed: true,
      is_previous_allowed: false,
      is_next_allowed: false,
    }],
  });

  await assert.rejects(() => adapter.seek(2_500), (error: unknown) => (
    error instanceof BridgeError && error.code === 'ROON_TRANSPORT_UNAVAILABLE'
  ));
  assert.deepEqual(api.core.transport.seekCalls, []);
  await adapter.shutdown();
});

test('Roon Transport seek and Audio Input pause time out when Core never calls back', async () => {
  const { adapter, api } = await makeReadyHarness({
    playbackMode: 'track',
    transportTimeoutMs: 1,
  });
  api.core.transport.respondToSeek = false;

  const seekResult = await Promise.race([
    adapter.seek(2_500).then(
      () => 'resolved' as const,
      (error: unknown) => error,
    ),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 20)),
  ]);
  assert.notEqual(seekResult, 'pending');
  assert.ok(seekResult instanceof BridgeError);
  assert.equal(seekResult.code, 'ROON_TIMEOUT');

  const playback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await playback;
  api.core.transport.respondToControl = false;
  const pauseResult = await Promise.race([
    adapter.pause().then(
      () => 'resolved' as const,
      (error: unknown) => error,
    ),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 20)),
  ]);
  assert.notEqual(pauseResult, 'pending');
  assert.ok(pauseResult instanceof BridgeError);
  assert.equal(pauseResult.code, 'ROON_TIMEOUT');

  api.core.transport.respondToControl = true;
  const confirmationResult = await Promise.race([
    adapter.pause().then(
      () => 'resolved' as const,
      (error: unknown) => error,
    ),
    new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 20)),
  ]);
  assert.notEqual(confirmationResult, 'pending');
  assert.ok(confirmationResult instanceof BridgeError);
  assert.equal(confirmationResult.code, 'ROON_TIMEOUT');
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  await adapter.shutdown();
});

test('saving Settings output persists it through the Roon config API', async () => {
  const { adapter, sdk } = makeHarness();
  await adapter.start();

  sdk.settings[0]?.saveOutput('output-1');

  assert.equal(sdk.apis[0]?.saveConfigCalls, 1);
  assert.deepEqual(sdk.config.get('settings'), {
    output: { output_id: 'output-1' },
  });
});

test('Roon zone picker round-trips the zone setting and keeps the selected value', async () => {
  const { adapter, sdk } = makeHarness();
  await adapter.start();

  sdk.settings[0]?.saveZone('output-1', 'Display');

  assert.deepEqual(sdk.config.get('settings'), {
    output: { output_id: 'output-1', display_name: 'Display' },
  });

  let layout: unknown;
  sdk.settings[0]?.options.get_settings((value) => {
    layout = value;
  });
  assert.deepEqual(layout, {
    values: { zone: { output_id: 'output-1', name: 'Display' } },
    layout: [{ type: 'zone', title: 'Roon Zone', setting: 'zone' }],
    has_error: false,
  });
});

test('a rebuilt adapter restores the saved Zone from the same Fake config', async () => {
  const { adapter, sdk } = makeHarness();
  await adapter.start();
  sdk.settings[0]?.saveOutput('output-1');
  sdk.apis[0]?.pair();
  sdk.apis[0]?.core.transport.emit('Subscribed', {
    zones: [
      {
        zone_id: 'zone-1',
        display_name: 'Fake Zone',
        outputs: [{ output_id: 'output-1' }],
      },
    ],
  });
  await adapter.shutdown();

  const rebuilt = new RoonAudioInputAdapter(silentLogger, sdk);
  await rebuilt.start();
  sdk.apis[1]?.pair();
  sdk.apis[1]?.core.transport.emit('Subscribed', {
    zones: [
      {
        zone_id: 'zone-1',
        display_name: 'Fake Zone',
        outputs: [{ output_id: 'output-1' }],
      },
    ],
  });

  assert.equal(rebuilt.getState().status, 'ready');
  assert.equal(rebuilt.getState().selectedZoneId, 'zone-1');
  assert.equal(rebuilt.getState().selectedZoneName, 'Fake Zone');
});

test('a changed Zone updates the selected Zone name', async () => {
  const { adapter, api } = await makeReadyHarness();

  api.core.transport.emit('Changed', {
    zones_changed: [
      {
        zone_id: 'zone-1',
        display_name: 'Renamed Zone',
        outputs: [{ output_id: 'output-1' }],
      },
    ],
  });

  assert.equal(adapter.getState().selectedZoneName, 'Renamed Zone');
});

test('removing the selected Zone returns to paired without a Zone', async () => {
  const { adapter, api } = await makeReadyHarness();

  api.core.transport.emit('Changed', { zones_removed: ['zone-1'] });

  assert.deepEqual(adapter.getState(), {
    status: 'paired',
    coreName: 'Fake Core',
  });
});

test('unpairing clears the Core and selected Zone state', async () => {
  const { adapter, api } = await makeReadyHarness();

  api.unpair();

  assert.deepEqual(adapter.getState(), { status: 'discovering' });
});

test('unpaired play fails with ROON_NOT_PAIRED', async () => {
  const { adapter } = makeHarness();
  await adapter.start();

  await assert.rejects(
    () => adapter.play(playRequest),
    (error: unknown) =>
      error instanceof BridgeError && error.code === 'ROON_NOT_PAIRED',
  );
});

test('paired play without a selected Zone fails with ROON_ZONE_NOT_SELECTED', async () => {
  const { adapter, sdk } = makeHarness();
  await adapter.start();
  sdk.apis[0]?.pair();

  await assert.rejects(
    () => adapter.play(playRequest),
    (error: unknown) =>
      error instanceof BridgeError && error.code === 'ROON_ZONE_NOT_SELECTED',
  );
});

test('play reports awaiting_session when SessionBegan is not received', async () => {
  const { adapter } = await makeReadyHarness({ sessionBeginTimeoutMs: 1 });

  await assert.rejects(
    () => adapter.play(playRequest),
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'ROON_TIMEOUT' &&
      error.message === 'ROON_SESSION_BEGIN_TIMEOUT' &&
      error.details?.phase === 'awaiting_session',
  );
});

test('valid SessionBegan is required before audioInput.play and begin_session uses the official fields', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));

  const audioInput = api.core.audioInput;
  const beginOptions = audioInput.beginSessionOptions[0] as Record<string, unknown>;
  assert.deepEqual(beginOptions, {
    zone_id: 'zone-1',
    display_name: 'Music Bridge for Roon',
    icon_url: 'http://127.0.0.1:38502/assets/icon.png',
  });
  assert.deepEqual(Object.keys(beginOptions).sort(), ['display_name', 'icon_url', 'zone_id']);
  assert.equal(typeof beginOptions.zone_id, 'string');
  assert.notEqual(beginOptions.zone_id, '');
  assert.equal(typeof beginOptions.display_name, 'string');
  assert.notEqual(beginOptions.display_name, '');
  assert.equal(typeof beginOptions.icon_url, 'string');
  assert.notEqual(beginOptions.icon_url, '');
  assert.equal(String(beginOptions.icon_url).endsWith('/assets/icon.png'), true);
  assert.equal(String(beginOptions.icon_url).includes('.svg'), false);
  assert.equal(audioInput.playCalls, 0);

  audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await playback;

  assert.equal(audioInput.playCalls, 1);
  assert.equal(
    audioInput.playOptions[0]?.session_id,
    'opaque-session',
  );
  const playingEvent = events.find(({ event }) => event === 'roon_play_event');
  assert.equal(playingEvent?.fields.phase, 'awaiting_playing');
  assert.equal(playingEvent?.fields.eventName, 'Playing');
  assert.equal(playingEvent?.fields.bodyPresent, true);
  assert.deepEqual(playingEvent?.fields.bodyKeys, []);
  assert.equal(playingEvent?.fields.sanitizedErrorClass, 'none');
  assert.equal(playingEvent?.fields.trackIdPresent, true);
  assert.equal(playingEvent?.fields.gatewayStage, 'none');
  assert.equal(typeof playingEvent?.fields.elapsedMs, 'number');
  assert.equal(JSON.stringify(events).includes('opaque-session'), false);
});

test('channel play payload has one stable non-sensitive track identity', async () => {
  const { adapter, api } = await makeReadyHarness({
    trackIdFactory: () => 'musicbridge-test-track-identity',
    playbackMode: 'channel',
  });
  api.core.audioInput.autoPlay = false;
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  api.core.audioInput.emitPlay('Time', { session_id: 'opaque-session' });
  api.core.audioInput.emitPlay('Playing', { session_id: 'opaque-session' });
  await playback;

  const payload = api.core.audioInput.playOptions[0];
  assert.ok(payload);
  assert.equal(payload.track_id, 'musicbridge-test-track-identity');
  assert.notEqual(payload.track_id, playRequest.metadata.id);
  assert.equal(payload.track_id.includes('fake'), false);
  assert.notEqual(payload.track_id, new URL(playRequest.mediaUrl).pathname.split('/').at(-1));
  assert.equal(payload.type, 'channel');
  assert.equal(payload.seek_position_ms, undefined);
  assert.equal(payload.info.is_seek_allowed, false);
  assert.equal(payload.info.length, undefined);
  assert.equal(api.core.audioInput.playOptions[0]?.track_id, payload.track_id);
});

test('V1 Provider track payload enables Core seek while retaining start position and duration', async () => {
  const { adapter, api } = await makeReadyHarness({ playbackMode: 'track' });
  const playback = adapter.play({
    ...playRequest,
    metadata: { ...playRequest.metadata, durationMs: 120_000 },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await playback;

  const payload = api.core.audioInput.playOptions[0];
  assert.ok(payload);
  assert.equal(payload.type, 'track');
  assert.equal(payload.seek_position_ms, 0);
  assert.equal(payload.info.length, 120);
  assert.equal(payload.info.is_seek_allowed, true);
  assert.equal(payload.info.is_pause_allowed, true);
  assert.equal(payload.track_id.startsWith('musicbridge-'), true);
});

test('pause and resume use the selected Roon Transport control without ending Audio Input', async () => {
  const { adapter, api } = await makeReadyHarness({ playbackMode: 'track' });
  const terminalReasons: string[] = [];
  adapter.setTerminalHandler((reason) => terminalReasons.push(reason));
  const playback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await playback;

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      display_name: 'Fake Zone',
      state: 'playing',
      is_pause_allowed: true,
      is_play_allowed: false,
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  let pauseSettled = false;
  const pausing = adapter.pause().then(() => {
    pauseSettled = true;
  });
  await nextTurn();
  assert.deepEqual(api.core.transport.controlCalls, [{ zoneId: 'zone-1', control: 'pause' }]);
  assert.equal(adapter.getState().transportState, 'playing');
  assert.equal(pauseSettled, false);

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      display_name: 'Fake Zone',
      state: 'paused',
      is_pause_allowed: false,
      is_play_allowed: true,
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  await pausing;
  assert.equal(adapter.getState().transportState, 'paused');

  api.core.audioInput.emitPlay('Paused');
  assert.deepEqual(terminalReasons, []);

  let resumeSettled = false;
  const resuming = adapter.resume().then(() => {
    resumeSettled = true;
  });
  await nextTurn();
  assert.deepEqual(api.core.transport.controlCalls, [
    { zoneId: 'zone-1', control: 'pause' },
    { zoneId: 'zone-1', control: 'play' },
  ]);
  assert.equal(adapter.getState().transportState, 'paused');
  assert.equal(resumeSettled, false);

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      display_name: 'Fake Zone',
      state: 'playing',
      seek_position: 14.25,
      is_pause_allowed: true,
      is_play_allowed: false,
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  await resuming;
  assert.equal(adapter.getState().transportState, 'playing');
  assert.deepEqual(terminalReasons, []);
});

test('selected Zone playback confirmation requires the target identity and a real playing event', async () => {
  const { adapter, api } = await makeReadyHarness();
  const confirmationApi = adapter as unknown as {
    getSelectedZonePlaybackObservation(): {
      revision: number;
      zoneId: string;
      state?: string;
      positionMs?: number;
    } | undefined;
    waitForSelectedZonePlayback(input: {
      zoneId: string;
      state: 'playing';
      afterRevision: number;
      track: {
        title: string;
        artists: readonly string[];
        album: string;
        durationMs?: number;
      };
    }): Promise<unknown>;
  };
  assert.equal(typeof confirmationApi.getSelectedZonePlaybackObservation, 'function');
  assert.equal(typeof confirmationApi.waitForSelectedZonePlayback, 'function');
  const before = confirmationApi.getSelectedZonePlaybackObservation();
  assert.ok(before);

  let settled = false;
  const confirmation = confirmationApi.waitForSelectedZonePlayback({
    zoneId: 'zone-1',
    state: 'playing',
    afterRevision: before.revision,
    track: {
      title: '7. Target Local Song',
      artists: ['Target Artist'],
      album: 'Target Album',
      durationMs: 180_000,
    },
  }).then(() => {
    settled = true;
  });

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      state: 'playing',
      now_playing: {
        three_line: { line1: 'Wrong Song', line2: 'Target Artist', line3: 'Target Album' },
        length: 180,
        seek_position: 3,
      },
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  await nextTurn();
  assert.equal(settled, false);

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      state: 'loading',
      now_playing: {
        three_line: { line1: 'Target Local Song', line2: 'Target Artist', line3: 'Target Album' },
        length: 180,
        seek_position: 0,
      },
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  await nextTurn();
  assert.equal(settled, false);

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      state: 'playing',
      now_playing: {
        three_line: { line1: 'Target Local Song', line2: 'Target Artist', line3: 'Target Album' },
        length: 180,
        seek_position: 0.4,
      },
      outputs: [{ output_id: 'output-1' }],
    }],
  });
  await confirmation;
  assert.equal(settled, true);
});

test('selected Zone playback confirmation accepts a Roon disc-track prefix without waiting for timeout', async () => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 20 });
  const confirmationApi = adapter as unknown as {
    getSelectedZonePlaybackObservation(): { revision: number } | undefined;
    waitForSelectedZonePlayback(input: {
      zoneId: string;
      state: 'playing';
      afterRevision: number;
      track: {
        title: string;
        artists: readonly string[];
        album: string;
        durationMs?: number;
      };
    }): Promise<unknown>;
  };
  const before = confirmationApi.getSelectedZonePlaybackObservation();
  assert.ok(before);

  const confirmation = confirmationApi.waitForSelectedZonePlayback({
    zoneId: 'zone-1',
    state: 'playing',
    afterRevision: before.revision,
    track: {
      title: '1-1 Target Local Song',
      artists: ['Target Artist'],
      album: 'Target Album',
      durationMs: 180_000,
    },
  });

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      state: 'playing',
      now_playing: {
        three_line: { line1: 'Target Local Song', line2: 'Target Artist', line3: 'Target Album' },
        length: 180,
        seek_position: 0.2,
      },
      outputs: [{ output_id: 'output-1' }],
    }],
  });

  await confirmation;
});

test('pause fails closed when the selected Zone does not advertise the capability', async () => {
  const { adapter, api } = await makeReadyHarness();
  const playback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await playback;

  api.core.transport.emit('Changed', {
    zones_changed: [{
      zone_id: 'zone-1',
      display_name: 'Fake Zone',
      state: 'playing',
      is_pause_allowed: false,
      is_play_allowed: true,
      outputs: [{ output_id: 'output-1' }],
    }],
  });

  await assert.rejects(
    () => adapter.pause(),
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'BAD_REQUEST' &&
      error.details?.ownerDecision === 'OWNER_DECISION_REQUIRED',
  );
  assert.deepEqual(api.core.transport.controlCalls, []);
});

test('a new playback receives a new track identity after stop clears the prior one', async () => {
  let nextTrackId = 0;
  const { adapter, api } = await makeReadyHarness({
    trackIdFactory: () => `musicbridge-test-${++nextTrackId}`,
  });

  const firstPlayback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session-1' });
  await firstPlayback;
  assert.equal(api.core.audioInput.playOptions[0]?.track_id, 'musicbridge-test-1');

  await adapter.stop();

  const secondPlayback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session-2' });
  await secondPlayback;
  assert.equal(api.core.audioInput.playOptions[1]?.track_id, 'musicbridge-test-2');
  assert.equal(nextTrackId, 2);
});

test('playback timer and Roon listener counters are cleared on shutdown', async () => {
  const { adapter, api } = await makeReadyHarness();

  assert.deepEqual(adapter.getDiagnosticResourceCounters(), {
    activeSessionCount: 0,
    listenerCount: 1,
    timerCount: 0,
  });

  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 1);
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await playback;
  assert.deepEqual(adapter.getDiagnosticResourceCounters(), {
    activeSessionCount: 1,
    listenerCount: 1,
    timerCount: 0,
  });

  await adapter.shutdown();
  assert.deepEqual(adapter.getDiagnosticResourceCounters(), {
    activeSessionCount: 0,
    listenerCount: 0,
    timerCount: 0,
  });
});

test('a stale SessionEnded callback does not clear the new playback identity', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  api.core.audioInput.autoEndSession = false;
  const secondPlayback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(api.core.audioInput.beginSessionCalls, 1);

  api.core.audioInput.endSessionAt(0);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(api.core.audioInput.beginSessionCalls, 2);

  api.core.audioInput.emitSessionAt(0, 'SessionEnded');
  api.core.audioInput.emitSessionAt(1, 'SessionBegan', {
    session_id: 'opaque-session-2',
  });
  api.core.audioInput.emitPlayAt(1, 'Playing');
  await secondPlayback;

  const playingEvents = events.filter(
    ({ event, fields }) => event === 'roon_play_event' && fields.eventName === 'Playing',
  );
  assert.equal(playingEvents.at(-1)?.fields.trackIdPresent, true);
  assert.equal(adapter.getState().status, 'playing');
});

for (const event of ['EndedNaturally', 'StoppedUser', 'Paused', 'MediaError'] as const) {
  test(`a stale ${event} callback cannot terminate the new playback`, async () => {
    const { adapter, api } = await makeReadyHarness();
    api.core.audioInput.autoPlay = false;
    const terminalReasons: string[] = [];
    adapter.setTerminalHandler((reason) => terminalReasons.push(reason));

    const firstPlayback = adapter.play(playRequest);
    await nextTurn();
    api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
      session_id: 'opaque-session-1',
    });
    api.core.audioInput.emitPlayAt(0, 'Playing');
    await firstPlayback;

    const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
    api.core.audioInput.emitPlayAt(0, event, {
      session_id: 'opaque-old-session',
      track_id: 'opaque-old-track',
    });
    await completeSecondPlayback(api, secondPlayback);

    assert.deepEqual(terminalReasons, []);
    assert.equal(adapter.getState().status, 'playing');
  });
}

test('a stale play ZoneLost callback does not clear the selected Zone', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  api.core.audioInput.emitPlayAt(0, 'ZoneLost', {
    session_id: 'opaque-old-session',
  });
  await completeSecondPlayback(api, secondPlayback);

  assert.equal(adapter.getState().status, 'playing');
  assert.equal(adapter.getState().selectedZoneId, 'zone-1');
});

test('a stale session ZoneLost callback does not clear the selected Zone', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  api.core.audioInput.emitSessionAt(0, 'ZoneLost', {
    session_id: 'opaque-old-session',
  });
  await completeSecondPlayback(api, secondPlayback);

  assert.equal(adapter.getState().status, 'playing');
  assert.equal(adapter.getState().selectedZoneId, 'zone-1');
});

test('a stale connection callback cannot reject the new playback', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  api.core.audioInput.emitSessionAt(0, 'MooError', {
    session_id: 'opaque-old-session',
    details: 'must-not-log',
  });
  await completeSecondPlayback(api, secondPlayback);

  assert.equal(adapter.getState().status, 'playing');
});

test('a stale SessionBegan callback cannot start a second old play request', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-old-session',
  });
  assert.equal(api.core.audioInput.playCalls, 1);
  await completeSecondPlayback(api, secondPlayback);
});

test('a stale unknown session event cannot reject the new playback', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  api.core.audioInput.emitSessionAt(0, 'UnexpectedOldSessionEvent', {
    session_id: 'opaque-old-session',
  });
  await completeSecondPlayback(api, secondPlayback);
});

test('a stale unknown play event cannot reject the new playback', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  api.core.audioInput.emitPlayAt(0, 'UnexpectedOldPlayEvent', {
    session_id: 'opaque-old-session',
  });
  await completeSecondPlayback(api, secondPlayback);
});

test('a stale Playing callback cannot resolve the new playback', async () => {
  const { adapter, api } = await makeReadyHarness();
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  let secondSettled = false;
  void secondPlayback.then(
    () => {
      secondSettled = true;
    },
    () => {
      secondSettled = true;
    },
  );
  api.core.audioInput.emitPlayAt(0, 'Playing', {
    session_id: 'opaque-old-session',
  });
  await nextTurn();
  assert.equal(secondSettled, false);
  await completeSecondPlayback(api, secondPlayback);
});

test('stale callback telemetry exposes only generation booleans and presence flags', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  api.core.audioInput.autoPlay = false;

  const firstPlayback = adapter.play(playRequest);
  await nextTurn();
  api.core.audioInput.emitSessionAt(0, 'SessionBegan', {
    session_id: 'opaque-session-1',
  });
  api.core.audioInput.emitPlayAt(0, 'Playing');
  await firstPlayback;

  const { playback: secondPlayback } = await startSecondPlayback(adapter, api);
  api.core.audioInput.emitSessionAt(0, 'SessionEnded', {
    session_id: 'opaque-old-session',
    track_id: 'opaque-old-track',
  });
  await completeSecondPlayback(api, secondPlayback);

  const staleSessionEvent = events.find(
    ({ event, fields }) =>
      event === 'roon_session_event' &&
      fields.eventName === 'SessionEnded' &&
      fields.staleCallback === true,
  );
  assert.equal(staleSessionEvent?.fields.generationCurrent, false);
  assert.equal(staleSessionEvent?.fields.trackIdPresent, false);
  assert.equal(JSON.stringify(staleSessionEvent).includes('opaque-old'), false);
});

test('stopping an awaiting session invalidates its timeout before the next generation', async () => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 5 });
  const firstPlayback = adapter.play(playRequest);
  await nextTurn();

  const secondPlayback = adapter.play(playRequest);
  await assert.rejects(
    () => firstPlayback,
    (error: unknown) =>
      error instanceof BridgeError &&
      error.details?.reason === 'stopped_by_new_playback',
  );
  api.core.audioInput.emitSessionAt(1, 'SessionBegan', {
    session_id: 'opaque-session-2',
  });
  await secondPlayback;
  assert.equal(api.core.audioInput.beginSessionCalls, 2);
  assert.equal(adapter.getState().status, 'playing');
});

test('play event telemetry contains only safe body summary and gateway stage', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  api.core.audioInput.autoPlay = false;
  const playback = adapter.play({
    ...playRequest,
    gatewayStage: () => 'completed',
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  api.core.audioInput.emitPlay('EndedNaturally', {
    session_id: 'opaque-session',
    token: 'must-not-log',
    error_message: 'must-not-log',
  });

  await assert.rejects(() => playback);
  const playEvent = events.find(({ event }) => event === 'roon_play_event');
  assert.deepEqual(playEvent?.fields, {
    phase: 'awaiting_playing',
    eventName: 'EndedNaturally',
    elapsedMs: playEvent?.fields.elapsedMs,
    bodyPresent: true,
    bodyKeys: ['session_id', 'token', 'error_message'],
    sanitizedErrorClass: 'other',
    generationCurrent: true,
    staleCallback: false,
    trackIdPresent: true,
    gatewayStage: 'completed',
  });
  assert.equal(JSON.stringify(events).includes('must-not-log'), false);
});

test('Zone loss during stop rejects before beginning a new Audio Input session', async () => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 5 });
  const firstPlayback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await firstPlayback;
  api.core.audioInput.beforeEndSession = () => {
    api.core.transport.emit('Changed', { zones_removed: ['zone-1'] });
  };

  await assert.rejects(
    () => adapter.play(playRequest),
    (error: unknown) =>
      error instanceof BridgeError && error.code === 'ROON_ZONE_NOT_SELECTED',
  );
  assert.equal(api.core.audioInput.beginSessionCalls, 1);
});

test('begin_session never receives an undefined zone_id after stop', async () => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 5 });
  const firstPlayback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await firstPlayback;
  api.core.audioInput.beforeEndSession = () => {
    api.core.transport.emit('Changed', { zones_removed: ['zone-1'] });
  };

  await assert.rejects(() => adapter.play(playRequest));
  assert.equal(
    api.core.audioInput.beginSessionOptions.every(
      (options) => typeof (options as Record<string, unknown>).zone_id === 'string',
    ),
    true,
  );
});

test('formal Roon Adapter reports SessionBegan and Playing startup stages', async () => {
  const { adapter, api } = await makeReadyHarness();
  const stages: string[] = [];
  const playback = adapter.play({
    ...playRequest,
    onStartupStage: (stage) => stages.push(stage),
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  await playback;

  assert.deepEqual(stages, ['roon-session-began', 'roon-playing']);
});

test('InvalidRequest terminates awaiting_session and records only a sanitized error class', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));

  api.core.audioInput.emitSession('InvalidRequest', {
    error_message:
      'missing required field session_id for zone 01234567-89ab-cdef-0123-456789abcdef at https://192.0.2.4:38502/path?token=secret-value',
    session_id: 'opaque-session-id',
  });

  await assert.rejects(
    () => playback,
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'ROON_MEDIA_ERROR' &&
      error.details?.reason === 'invalid_request',
  );
  const sessionEvent = events.find(({ event }) => event === 'roon_session_event');
  assert.equal(sessionEvent?.fields.sanitizedErrorClass, 'missing_required_field');
  const serializedEvents = JSON.stringify(events);
  assert.equal(serializedEvents.includes('opaque-session-id'), false);
  assert.equal(serializedEvents.includes('192.0.2.4'), false);
  assert.equal(serializedEvents.includes('secret-value'), false);
});

test('Roon response body summary bounds keys and redacts identifiers, URLs, IPs, and tokens', () => {
  const summary = summarizeRoonResponseBody({
    error_message:
      'invalid zone 01234567-89ab-cdef-0123-456789abcdef at https://192.0.2.4:38502/path?token=secret-value',
    session_id: 'opaque-session-id',
    output_id: 'opaque-output-id',
    token: 'abcdefghijklmnopqrstuvwxyz0123456789',
    path: '/Users/private/Music/file.flac',
    extra1: true,
    extra2: true,
    extra3: true,
    extra4: true,
    extra5: true,
    extra6: true,
    extra7: true,
    extra8: true,
    extra9: true,
    extra10: true,
    extra11: true,
    extra12: true,
    extra13: true,
  });

  assert.equal(summary.bodyPresent, true);
  assert.equal(summary.bodyType, 'object');
  assert.equal(summary.bodyKeys.length, 16);
  assert.equal(summary.errorMessagePresent, true);
  assert.equal(summary.sanitizedErrorClass, 'invalid_zone');
  assert.ok((summary.sanitizedErrorText?.length ?? 0) <= 160);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('01234567-89ab-cdef-0123-456789abcdef'), false);
  assert.equal(serialized.includes('192.0.2.4'), false);
  assert.equal(serialized.includes('secret-value'), false);
  assert.equal(serialized.includes('opaque-session-id'), false);
  assert.equal(serialized.includes('opaque-output-id'), false);
  assert.equal(serialized.includes('abcdefghijklmnopqrstuvwxyz0123456789'), false);
  assert.equal(serialized.includes('/Users/private/Music/file.flac'), false);
});

test('Roon session logs contain no Zone ID, icon URL, session ID, or callback body', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('InvalidRequest', {
    error_message: 'unsupported request body must-not-log',
    session_id: 'opaque-session-id',
  });

  await assert.rejects(() => playback);
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes('zone-1'), false);
  assert.equal(serialized.includes(playRequest.iconUrl), false);
  assert.equal(serialized.includes('opaque-session-id'), false);
  assert.equal(serialized.includes('unsupported request body must-not-log'), false);
});

test('play reports awaiting_playing after SessionBegan but before Playing', async () => {
  const { adapter, api } = await makeReadyHarness({ playingTimeoutMs: 1 });
  api.core.audioInput.autoPlay = false;
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));

  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });

  await assert.rejects(
    () => playback,
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'ROON_TIMEOUT' &&
      error.message === 'ROON_PLAYING_TIMEOUT' &&
      error.details?.phase === 'awaiting_playing',
  );
  assert.equal(api.core.audioInput.playCalls, 1);
});

test('SessionBegan without a valid session_id fails before audioInput.play', async () => {
  const { adapter, api } = await makeReadyHarness({ playingTimeoutMs: 20 });
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));

  api.core.audioInput.emitSession('SessionBegan', { session_id: '' });

  await assert.rejects(
    () => playback,
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'ROON_MEDIA_ERROR' &&
      error.details?.reason === 'missing_session_id',
  );
  assert.equal(api.core.audioInput.playCalls, 0);
});

test('unknown Session event fails immediately and logs only its event name', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));

  api.core.audioInput.emitSession('UnexpectedSessionEvent', {
    session_id: 'opaque-session',
    body: 'must-not-log',
  });

  await assert.rejects(
    () => playback,
    (error: unknown) =>
      error instanceof BridgeError &&
      error.code === 'ROON_MEDIA_ERROR' &&
      error.details?.reason === 'unexpected_session_event' &&
      error.details?.event === 'UnexpectedSessionEvent',
  );
  assert.equal(JSON.stringify(events).includes('opaque-session'), false);
  assert.equal(JSON.stringify(events).includes('must-not-log'), false);
  assert.equal(api.core.audioInput.playCalls, 0);
});

test('play events log the event name without callback body content', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({ playingTimeoutMs: 20 }, logger);
  api.core.audioInput.autoPlay = false;
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'opaque-session' });
  api.core.audioInput.emitPlay('UnexpectedPlayEvent', { token: 'must-not-log' });

  await assert.rejects(() => playback);
  const playEvent = events.find(({ event }) => event === 'roon_play_event');
  assert.equal(playEvent?.fields.phase, 'awaiting_playing');
  assert.equal(playEvent?.fields.eventName, 'UnexpectedPlayEvent');
  assert.equal(playEvent?.fields.bodyPresent, true);
  assert.deepEqual(playEvent?.fields.bodyKeys, ['token']);
  assert.equal(playEvent?.fields.sanitizedErrorClass, 'none');
  assert.equal(playEvent?.fields.trackIdPresent, true);
  assert.equal(playEvent?.fields.gatewayStage, 'none');
  assert.equal(typeof playEvent?.fields.elapsedMs, 'number');
  assert.equal(JSON.stringify(events).includes('must-not-log'), false);
});

for (const event of ['ZoneNotFound', 'ZoneLost']) {
  test(`Session ${event} remains mapped to ROON_ZONE_NOT_SELECTED`, async () => {
    const { adapter, api } = await makeReadyHarness();
    const playback = adapter.play(playRequest);
    await new Promise<void>((resolve) => setImmediate(resolve));
    api.core.audioInput.emitSession(event);

    await assert.rejects(
      () => playback,
      (error: unknown) =>
        error instanceof BridgeError && error.code === 'ROON_ZONE_NOT_SELECTED',
    );
    assert.equal(adapter.getState().status, 'paired');
  });
}

test('MooError produces a connection diagnostic without exposing callback data', async () => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({}, logger);
  const playback = adapter.play(playRequest);
  await new Promise<void>((resolve) => setImmediate(resolve));
  api.core.audioInput.emitSession('MooError', {
    session_id: 'opaque-session',
    details: 'must-not-log',
  });

  await assert.rejects(
    () => playback,
    (error: unknown) =>
      error instanceof BridgeError &&
      error.details?.reason === 'connection_error' &&
      error.details?.phase === 'awaiting_session',
  );
  assert.deepEqual(
    events.find(({ event }) => event === 'roon_connection_error')?.fields,
    {
      phase: 'awaiting_session',
      eventName: 'MooError',
      generationCurrent: true,
      staleCallback: false,
      trackIdPresent: true,
    },
  );
  assert.equal(JSON.stringify(events).includes('opaque-session'), false);
  assert.equal(JSON.stringify(events).includes('must-not-log'), false);
});

test('diagnostic callback event names do not overwrite the logger envelope', (t) => {
  let line = '';
  t.mock.method(console, 'log', (value: string) => {
    line = value;
  });

  createLogger('info').info('roon_session_event', {
    phase: 'awaiting_session',
    eventName: 'InvalidRequest',
    hasSessionId: false,
  });

  const record = JSON.parse(line) as Record<string, unknown>;
  assert.equal(record.event, 'roon_session_event');
  assert.equal(record.eventName, 'InvalidRequest');
  assert.equal(record.hasSessionId, false);
});

test('play validation failures never begin an Audio Input session', async () => {
  const unpaired = makeHarness();
  await unpaired.adapter.start();
  await assert.rejects(() => unpaired.adapter.play(playRequest));
  assert.equal(unpaired.sdk.apis[0]?.core.audioInput.beginSessionCalls, 0);

  const noZone = makeHarness();
  await noZone.adapter.start();
  noZone.sdk.apis[0]?.pair();
  await assert.rejects(() => noZone.adapter.play(playRequest));
  assert.equal(noZone.sdk.apis[0]?.core.audioInput.beginSessionCalls, 0);
});

test('shutdown stops discovery, disconnects all and clears adapter state', async () => {
  const { adapter, sdk } = await makeReadyHarness();
  const api = sdk.apis[0];
  assert.ok(api);

  await adapter.shutdown();

  assert.equal(api.stopDiscoveryCalls, 1);
  assert.equal(api.disconnectAllCalls, 1);
  assert.deepEqual(adapter.getState(), { status: 'discovering' });
});

test('音量使用当前 Zone 输出的官方调用，错误和旧 Zone 不会伪报成功', async () => {
  const { adapter, api } = await makeReadyHarness();
  const calls: unknown[] = [];
  let result: string | false = false;
  Object.assign(api.core.transport, { change_volume(output: string, how: string, value: number, callback: (error: string | false) => void) { calls.push({output, how, value}); callback(result); } });
  api.core.transport.emit('Changed', {zones_changed: [{zone_id:'zone-1',outputs:[{output_id:'output-1',volume:{type:'number',min:0,max:100,value:40,step:1}}]}]});
  assert.equal(adapter.getVolume().outputs[0]?.value,40);
  await adapter.setVolume({zoneId:'zone-1',outputId:'output-1',how:'absolute',value:39});
  assert.deepEqual(calls,[{output:'output-1',how:'absolute',value:39}]);
  // 回执并非新的设备读数，不把请求值覆盖成观测值。
  assert.equal(adapter.getVolume().outputs[0]?.value,40);
  await assert.rejects(adapter.setVolume({zoneId:'old',outputId:'output-1',how:'absolute',value:90}));
  assert.equal(calls.length,1);
  result = 'NotAllowed';
  await assert.rejects(adapter.setVolume({zoneId:'zone-1',outputId:'output-1',how:'absolute',value:38}));
  await adapter.stop();
});

test('Transport 新曲事件早于 Browse 回执时立即确认，事件被后续更新覆盖也不丢失', async () => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 100 });
  let release!: () => void;
  let resolved = false;
  const pending = runConfirmedTrackAction({
    dispatch: async onDispatch => {
      onDispatch();
      const emit = (title: string) => api.core.transport.emit('Changed', { zones_changed: [{
        zone_id: 'zone-1', state: 'playing', now_playing: { three_line: { line1: title }, seek_position: 0.2 }, outputs: [{ output_id: 'output-1' }],
      }] });
      emit('新专辑首曲');
      emit('后续曲目');
      await new Promise<void>(resolve => { release = resolve; });
      return 'accepted';
    },
    confirm: () => adapter.waitForSelectedZonePlayback({
      zoneId: 'zone-1', state: 'playing', afterRevision: adapter.getSelectedZonePlaybackObservation()!.revision,
      track: { title: '新专辑首曲', artists: [], album: '' }, allowMetadataAliases: true,
    }),
  }).then(value => { resolved = true; return value; });
  await nextTurn();
  try {
    assert.equal(resolved, true, '回执仍挂起时应已完成');
    assert.equal((await pending).nowPlaying?.title, '新专辑首曲');
  } finally { release(); await adapter.stop(); }
});

for (const allowMetadataAliases of [true, false]) {
  test(`原生动作别名确认 ${allowMetadataAliases}：只接受目标设备的新播放事件和同名歌曲`, async () => {
    const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 100 })
    const before = adapter.getSelectedZonePlaybackObservation()!
    let settled = false
    const pending = adapter.waitForSelectedZonePlayback({
      zoneId: 'zone-1', state: 'playing', afterRevision: before.revision,
      // 别名允许中英文展示差异，但须用相符时长补充身份依据。
      track: { title: '逆光', artists: ['Stefanie Sun'], album: 'Against the Light', durationMs: 240_000 },
      allowMetadataAliases,
    }).then(value => { settled = true; return value }, error => error)
    const emit = (zone: string, state: string, title: string) => api.core.transport.emit('Changed', {
      zones_changed: [{ zone_id: zone, state, now_playing: {
        three_line: { line1: title, line2: '孙燕姿', line3: '逆光' }, length: 240, seek_position: 0.2,
      }, outputs: [{ output_id: 'output-1' }] }],
    })
    await nextTurn()
    assert.equal(settled, false, '旧状态不能确认新动作')
    emit('zone-2', 'playing', '逆光'); await nextTurn()
    assert.equal(settled, false, '其他设备不能确认')
    emit('zone-1', 'paused', '逆光'); await nextTurn()
    assert.equal(settled, false, '暂停不能确认')
    emit('zone-1', 'playing', '我怀念的'); await nextTurn()
    assert.equal(settled, false, '其他歌曲不能确认')
    emit('zone-1', 'playing', '逆光'); await nextTurn()
    assert.equal(settled, allowMetadataAliases, '仅经原生动作定位后的确认允许中英文别名')
    const result = await pending
    assert.equal(allowMetadataAliases ? result.state : result.code, allowMetadataAliases ? 'playing' : 'ROON_TIMEOUT')
    await adapter.stop()
  })
}

test('MBR-001 其他 Zone 更新不能刷新当前设备的旧同名观测', async () => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 });
  const selected = { zone_id: 'zone-1', state: 'playing', outputs: [{ output_id: 'output-1' }],
    now_playing: { three_line: { line1: '同名曲', line2: '错误艺人', line3: '错误专辑' }, length: 180 } };
  api.core.transport.emit('Changed', { zones_changed: [selected] });
  const before = adapter.getSelectedZonePlaybackObservation()!;
  const confirmation = adapter.waitForSelectedZonePlayback({ zoneId: 'zone-1', state: 'playing',
    afterRevision: before.revision, track: { title: '同名曲', artists: ['目标艺人'], album: '目标专辑', durationMs: 180_000 },
    allowMetadataAliases: true }).catch(error => error);
  api.core.transport.emit('Changed', { zones_changed: [{ zone_id: 'zone-2', state: 'playing', outputs: [{ output_id: 'output-2' }] }] });
  assert.equal(adapter.getSelectedZonePlaybackObservation()?.revision, before.revision);
  assert.equal((await confirmation).code, 'ROON_TIMEOUT');
  await adapter.shutdown();
});

for (const aliases of [false, true]) {
  test(`MBR-001 同名曲时长冲突不能被其他匹配字段或别名开关覆盖 ${aliases}`, async () => {
    const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 });
    const before = adapter.getSelectedZonePlaybackObservation()!;
    const confirmation = adapter.waitForSelectedZonePlayback({ zoneId: 'zone-1', state: 'playing', afterRevision: before.revision,
      track: { title: '同名曲', artists: ['目标艺人'], album: '目标专辑', durationMs: 180_000 }, allowMetadataAliases: aliases }).catch(error => error);
    api.core.transport.emit('Changed', { zones_changed: [{ zone_id: 'zone-1', state: 'playing', outputs: [{ output_id: 'output-1' }],
      now_playing: { three_line: { line1: '同名曲', line2: '目标艺人', line3: '目标专辑' }, length: 240 } }] });
    assert.equal((await confirmation).code, 'ROON_TIMEOUT');
    await adapter.shutdown();
  });
}

test('MBR-001 别名开关不能单凭同名曲确认不同艺人与专辑', async () => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 });
  const before = adapter.getSelectedZonePlaybackObservation()!;
  const confirmation = adapter.waitForSelectedZonePlayback({ zoneId: 'zone-1', state: 'playing', afterRevision: before.revision,
    track: { title: '同名曲', artists: ['目标艺人'], album: '目标专辑' }, allowMetadataAliases: true }).catch(error => error);
  api.core.transport.emit('Changed', { zones_changed: [{ zone_id: 'zone-1', state: 'playing', outputs: [{ output_id: 'output-1' }],
    now_playing: { three_line: { line1: '同名曲', line2: '另一艺人', line3: '另一专辑' } } }] });
  assert.equal((await confirmation).code, 'ROON_TIMEOUT');
  await adapter.shutdown();
});

test('MBR-001 Audio Input 停止同步失败保留同一会话且不残留 timer，可重试', async () => {
  const { adapter, api } = await makeReadyHarness();
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-stop-session' }); await playing;
  const injected = new Error('合成停止失败');
  let calls = 0;
  api.core.audioInput.beforeEndSession = () => { calls++; if (calls === 1) throw injected; };
  await assert.rejects(adapter.stop(), error => error === injected);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  await adapter.stop();
  assert.equal(calls, 2);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  await adapter.shutdown();
});

test('MBR-001 Audio Input 停止超时不冒充成功，迟到关闭可落定且不能恢复 Playing', async t => {
  const { adapter, api } = await makeReadyHarness();
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-stop-session' }); await playing;
  api.core.audioInput.autoEndSession = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopped = adapter.stop().then(() => 'incorrect-success', error => error);
  t.mock.timers.tick(2_000);
  const result = await stopped;
  assert.equal(result.code, 'ROON_TIMEOUT');
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  api.core.audioInput.emitPlay('Playing');
  assert.notEqual(adapter.getState().status, 'playing');
  api.core.audioInput.endSessionAt(0);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  await adapter.shutdown();
});

test('MBR-001 停止失败时 shutdown 仍关闭发现与连接，并保留失败结果', async () => {
  const { adapter, api } = await makeReadyHarness();
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-stop-session' }); await playing;
  const injected = new Error('合成停止失败');
  api.core.audioInput.beforeEndSession = () => { throw injected; };
  await assert.rejects(adapter.shutdown(), error => error === injected);
  assert.equal(api.stopDiscoveryCalls, 1);
  assert.equal(api.disconnectAllCalls, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('MBR-001 seek tick 更新本 Zone 的位置，但不能确认旧曲目为新播放动作', async () => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 });
  api.core.transport.emit('Changed', { zones_changed: [{ zone_id: 'zone-1', state: 'playing', outputs: [{ output_id: 'output-1' }],
    now_playing: { three_line: { line1: '同名曲', line2: '目标艺人', line3: '目标专辑' }, length: 180, seek_position: 10 } }] });
  const before = adapter.getSelectedZonePlaybackObservation()!;
  const confirmation = adapter.waitForSelectedZonePlayback({ zoneId: 'zone-1', state: 'playing', afterRevision: before.revision,
    track: { title: '同名曲', artists: ['目标艺人'], album: '目标专辑', durationMs: 180_000 } }).catch(error => error);
  api.core.transport.emit('Changed', { zones_seek_changed: [{ zone_id: 'zone-1', seek_position: 11 }] });
  const after = adapter.getSelectedZonePlaybackObservation()!;
  assert.equal(after.positionMs, 11_000);
  assert.ok(after.revision > before.revision);
  api.core.transport.emit('Changed', { zones_seek_changed: [{ zone_id: 'zone-2', seek_position: 12 }] });
  assert.equal(adapter.getSelectedZonePlaybackObservation()?.revision, after.revision);
  assert.equal((await confirmation).code, 'ROON_TIMEOUT');
  await adapter.shutdown();
});

test('MBR-001 SessionBegan 迟于 Stop 时补发关闭，不启动音频', async () => {
  const { adapter, api } = await makeReadyHarness();
  const playing = adapter.play(playRequest).catch(error => error);
  await nextTurn();
  api.core.audioInput.autoEndSession = false;
  let stops = 0;
  api.core.audioInput.beforeEndSession = () => { stops++; };
  const stopping = adapter.stop();
  assert.equal(stops, 1);
  api.core.audioInput.autoEndSession = true;
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-late-session' });
  await stopping;
  assert.ok(await playing instanceof Error);
  assert.equal(stops, 2);
  assert.equal(api.core.audioInput.playCalls, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  await adapter.shutdown();
});

test('MBR-001 并发 Stop 共享请求，超时后旧关闭回执可结束当前重试', async t => {
  const { adapter, api } = await makeReadyHarness();
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-stop-session' }); await playing;
  api.core.audioInput.autoEndSession = false;
  let stops = 0;
  api.core.audioInput.beforeEndSession = () => { stops++; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = adapter.stop().catch(error => error);
  const duplicate = adapter.stop().catch(error => error);
  const oldReceipt = api.core.audioInput.endSessionCallbacks[0]!;
  assert.equal(stops, 1);
  t.mock.timers.tick(2_000);
  assert.equal((await first).code, 'ROON_TIMEOUT');
  assert.equal((await duplicate).code, 'ROON_TIMEOUT');
  const retry = adapter.stop();
  assert.equal(stops, 2);
  oldReceipt('SessionEnded', {});
  await retry;
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  await adapter.shutdown();
});

test('MBR-001 非成功关闭回执不能清除会话，重试确认后才清理', async () => {
  const { adapter, api } = await makeReadyHarness();
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-stop-session' }); await playing;
  api.core.audioInput.autoEndSession = false;
  const stopping = adapter.stop().catch(error => error);
  api.core.audioInput.endSessionCallbacks[0]!('Failure', {});
  assert.equal((await stopping).code, 'ROON_TIMEOUT');
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  api.core.audioInput.autoEndSession = true;
  await adapter.stop();
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  await adapter.shutdown();
});

test('MBP003A：Provider首写前取消或Zone变化不创建Session，登记同步取消也不写', async t => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 30 });
  t.after(() => adapter.shutdown());
  const controller = new AbortController(); controller.abort();
  await assert.rejects(adapter.play({ ...playRequest, signal: controller.signal }), error =>
    error instanceof BridgeError && error.details?.reason === 'operation_cancelled');
  await assert.rejects(adapter.play({ ...playRequest, expectedZoneId: 'zone-other' }), { code: 'ROON_ZONE_NOT_SELECTED' });
  const sync = new AbortController(); let dispatches = 0;
  await assert.rejects(adapter.play({ ...playRequest, signal: sync.signal, expectedZoneId: 'zone-1', onDispatch: () => {
    assert.equal(api.core.audioInput.beginSessionCalls, 0); ++dispatches; sync.abort();
  } }));
  assert.equal(dispatches, 1); assert.equal(api.core.audioInput.beginSessionCalls, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('MBP003A：取消在途Provider确认保留Stop所有权，迟到Session不派发play', async t => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 50 });
  t.after(() => adapter.shutdown());
  const controller = new AbortController(); let dispatches = 0;
  const playing = adapter.play({ ...playRequest, signal: controller.signal, expectedZoneId: 'zone-1', onDispatch: () => {
    assert.equal(api.core.audioInput.beginSessionCalls, 0); ++dispatches;
  } });
  const rejected = assert.rejects(playing, error => error instanceof BridgeError && error.details?.reason === 'operation_cancelled');
  await nextTurn(); controller.abort(); await rejected;
  assert.equal(dispatches, 1); assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-cancelled-session' });
  assert.equal(api.core.audioInput.playCalls, 0);
  api.core.audioInput.autoEndSession = false;
  const stopping = adapter.stop(); let stopped = false;
  const stopResult = stopping.then(() => { stopped = true; }); await nextTurn();
  assert.equal(stopped, false, '取消准备不能冒充远端停止确认');
  api.core.audioInput.endSessionCallbacks[0]!('SessionEnded', {}); await stopResult;
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
});

test('MBP003A：前次停止期间取消新准备，停止回执之后仍不得发起新Session', async t => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 50 });
  t.after(() => adapter.shutdown());
  const first = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-old-session' }); await first;
  api.core.audioInput.autoEndSession = false;
  const controller = new AbortController();
  const next = adapter.play({ ...playRequest, signal: controller.signal, expectedZoneId: 'zone-1' });
  const rejected = assert.rejects(next, error => error instanceof BridgeError && error.details?.reason === 'operation_cancelled');
  await nextTurn(); controller.abort();
  api.core.audioInput.endSessionCallbacks[0]!('SessionEnded', {}); await rejected;
  assert.equal(api.core.audioInput.beginSessionCalls, 1);
  api.core.audioInput.autoEndSession = true;
});

test('MBP003A：取消确认释放timer和listener，迟到观测不能结算后继任务', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 50 });
  t.after(() => adapter.shutdown());
  const controller = new AbortController();
  const request = { zoneId: 'zone-1', state: 'playing' as const, afterRevision: adapter.getSelectedZonePlaybackObservation()!.revision };
  const pending = adapter.waitForSelectedZonePlayback({ ...request, signal: controller.signal });
  const rejected = assert.rejects(pending, error => error instanceof BridgeError && error.details?.reason === 'operation_cancelled');
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 1); controller.abort(); await rejected;
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  let finished = false;
  const fresh = adapter.waitForSelectedZonePlayback({ ...request, track: { title: '后继曲目', artists: [], album: '' } }).then(value => { finished = true; return value; });
  api.core.transport.emit('Changed', { zones_changed: [{ zone_id: 'zone-1', state: 'playing', outputs: [{ output_id: 'output-1' }], now_playing: { three_line: { line1: '旧任务曲目' } } }] });
  await nextTurn(); assert.equal(finished, false);
  api.core.transport.emit('Changed', { zones_changed: [{ zone_id: 'zone-1', state: 'playing', outputs: [{ output_id: 'output-1' }], now_playing: { three_line: { line1: '后继曲目' } } }] });
  await fresh;
  await assert.rejects(adapter.waitForSelectedZonePlayback({ ...request, signal: controller.signal }));
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('MBP003A：所有控制在首写前核取消和预期Zone，不写到新Zone', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 });
  t.after(() => adapter.shutdown());
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-control-session' }); await playing;
  const controller = new AbortController(); controller.abort();
  for (const options of [{ signal: controller.signal }, { expectedZoneId: 'zone-other' }]) {
    for (const invoke of [() => adapter.pause(options), () => adapter.resume(options), () => adapter.seek(2000, options), () => adapter.control('next', options)]) {
      await assert.rejects(invoke);
    }
  }
  assert.deepEqual(api.core.transport.controlCalls, []); assert.deepEqual(api.core.transport.seekCalls, []);
});

test('MBP003A：已派发Pause不因abort冒充RPC完成，实际回执后才取消确认', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 50 });
  t.after(() => adapter.shutdown());
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-pause-session' }); await playing;
  let callback!: (error: string | false) => void;
  t.mock.method(api.core.transport, 'control', (_zone: string | { zone_id: string }, _control: string, reply: (error: string | false) => void) => { callback = reply; });
  const controller = new AbortController(); let finished = false;
  const pending = adapter.pause({ signal: controller.signal, expectedZoneId: 'zone-1' }).then(value => { finished = true; return { value }; }, error => { finished = true; return { error }; });
  controller.abort(); await nextTurn(); assert.equal(finished, false);
  callback(false); const result = await pending;
  assert.equal('error' in result, true);
  assert.equal('error' in result && result.error instanceof BridgeError && result.error.details?.reason, 'operation_cancelled');
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('MBP003A：首写hook同步Stop时零SDK写且不留下无Session的未知停止', async t => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 50 });
  t.after(() => adapter.shutdown()); let stop!: Promise<void>;
  await assert.rejects(adapter.play({ ...playRequest, onDispatch: () => { stop = adapter.stop(); } }));
  await stop;
  assert.equal(api.core.audioInput.beginSessionCalls, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('MBP003A：等待旧Stop时捕获Zone变化不得把新Provider准备派发到新Zone', async t => {
  const { adapter, api } = await makeReadyHarness({ sessionBeginTimeoutMs: 50 });
  t.after(() => adapter.shutdown());
  const first = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-old-zone-session' }); await first;
  api.core.audioInput.autoEndSession = false;
  const next = adapter.play(playRequest); const rejected = assert.rejects(next, { code: 'ROON_ZONE_NOT_SELECTED' });
  api.core.transport.emit('Changed', { zones_added: [{ zone_id: 'zone-2', outputs: [{ output_id: 'output-2' }] }] });
  adapter.selectZone('zone-2');
  api.core.audioInput.endSessionCallbacks[0]!('SessionEnded', {}); await rejected;
  assert.equal(api.core.audioInput.beginSessionCalls, 1);
  api.core.audioInput.autoEndSession = true;
});

test('MBP003A：Pause回执前换Zone，新Zone的paused不能确认旧Zone动作', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 });
  t.after(() => adapter.shutdown());
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-zone-pause-session' }); await playing;
  let callback!: (error: string | false) => void;
  t.mock.method(api.core.transport, 'control', (_zone: string | { zone_id: string }, _control: string, reply: (error: string | false) => void) => { callback = reply; });
  const pausing = adapter.pause({ expectedZoneId: 'zone-1' }); const rejected = assert.rejects(pausing, { code: 'ROON_TIMEOUT' });
  api.core.transport.emit('Changed', { zones_added: [{ zone_id: 'zone-2', state: 'paused', outputs: [{ output_id: 'output-2' }] }] });
  adapter.selectZone('zone-2'); callback(false);
  await rejected; assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('MBP003A Stop Zone：错误expectedZone零关闭，正确Zone才能关闭原Session', async t => {
  const { adapter, api } = await makeReadyHarness(); t.after(() => adapter.shutdown());
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-stop-zone-session' }); await playing;
  await assert.rejects(adapter.stop({ expectedZoneId: 'zone-other' }), { code: 'ROON_ZONE_NOT_SELECTED' });
  assert.equal(api.core.audioInput.endSessionCallbacks.length, 0);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 1);
  await adapter.stop({ expectedZoneId: 'zone-1' });
  assert.equal(api.core.audioInput.endSessionCallbacks.filter(Boolean).length, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
});

test('MBP003A Stop Zone：正确Zone在途仍等真实关闭，错误Zone不能共用该Stop请求', async t => {
  const { adapter, api } = await makeReadyHarness();
  t.after(async () => { api.core.audioInput.autoEndSession = true; api.core.audioInput.endSessionCallbacks[0]?.('SessionEnded', {}); await adapter.shutdown(); });
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-stop-pending-zone' }); await playing;
  api.core.audioInput.autoEndSession = false;
  let stopped = false;
  const stopping = adapter.stop({ expectedZoneId: 'zone-1' }).then(() => { stopped = true; });
  const wrong = adapter.stop({ expectedZoneId: 'zone-other' }).then(() => ({ ok: true }), error => ({ error }));
  await nextTurn(); assert.equal(stopped, false);
  api.core.audioInput.endSessionCallbacks[0]!('SessionEnded', {}); await stopping;
  assert.equal('error' in await wrong, true, '错误Zone不能分享正确Zone的成功关闭结果');
  assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
});

test('MBP003A Stop Zone：新selectedZone不能误认旧Session owner，无options仍可收口旧会话', async t => {
  const { adapter, api } = await makeReadyHarness(); t.after(() => adapter.shutdown());
  const playing = adapter.play(playRequest); await nextTurn();
  api.core.audioInput.emitSession('SessionBegan', { session_id: 'synthetic-old-stop-owner' }); await playing;
  api.core.transport.emit('Changed', { zones_added: [{ zone_id: 'zone-2', outputs: [{ output_id: 'output-2' }] }] });
  adapter.selectZone('zone-2');
  await assert.rejects(adapter.stop({ expectedZoneId: 'zone-2' }), { code: 'ROON_ZONE_NOT_SELECTED' });
  assert.equal(api.core.audioInput.endSessionCallbacks.length, 0);
  await adapter.stop(); assert.equal(adapter.getDiagnosticResourceCounters().activeSessionCount, 0);
});

// 跨来源940：只使用原FakeSdk，不连接真实Core、账号或媒体。
function nativeStopZone940(state: 'playing' | 'paused' | 'stopped' | 'loading' | undefined, outputs = ['output-1']) {
  return { zone_id: 'zone-1', ...(state ? { state } : {}), outputs: outputs.map(output_id => ({ output_id })) };
}
function holdNativeStop940(t: import('node:test').TestContext, transport: FakeTransport) {
  const held: { calls: number; reply?: (error: string | false) => void } = { calls: 0 };
  t.mock.method(transport, 'control', (zone: string | { zone_id: string }, control: string, reply: (error: string | false) => void) => {
    assert.equal(zone, 'zone-1'); assert.equal(control, 'stop'); held.calls++; held.reply = reply;
  });
  return held;
}

for (const state of ['paused', 'stopped'] as const) {
  test(`跨来源940：同身份${state}在本次Success后无新Zone事件仍确认停止`, async t => {
    const { logger, events } = recordingLogger();
    const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 }, logger);
    t.after(() => adapter.shutdown());
    api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940(state)] });
    const before = adapter.getSelectedZonePlaybackObservation()!;
    const held = holdNativeStop940(t, api.core.transport);
    let complete = false;
    const pending = adapter.control('stop', { expectedZoneId: 'zone-1' }).then(() => { complete = true; });
    await nextTurn(); assert.equal(complete, false, 'inactive旧状态不能替代本次RPC成功回执');
    held.reply!(false); await pending;
    assert.equal(held.calls, 1); assert.equal(adapter.getSelectedZonePlaybackObservation()!.revision, before.revision);
    assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
    const stages = events.filter(row => row.event === 'roon_transport_stop_stage');
    assert.ok(stages.some(row => row.fields.phase === 'callback' && row.fields.outcome === 'success'));
    const confirmed = stages.find(row => row.fields.outcome === 'idempotent')!;
    assert.ok(confirmed); assert.equal(confirmed.fields.revisionAdvanced, false);
    for (const key of ['coreMatches', 'connectionMatches', 'targetMatches', 'zoneMatches', 'outputsMatch', 'beforeInactive', 'currentInactive']) assert.equal(confirmed.fields[key], true);
    const ids = new Set(stages.map(row => row.fields.diagnosticId)); assert.equal(ids.size, 1);
    assert.match(String(confirmed.fields.diagnosticId), /^roon-stop-[0-9a-f-]{36}$/u);
    for (const row of stages) { assert.ok(Number.isSafeInteger(row.fields.durationMs)); assert.ok((row.fields.durationMs as number) >= 0); }
    const safe = JSON.stringify(stages);
    for (const forbidden of ['zone-1', 'output-1', 'Fake Core', 'Fake Zone', 'session_id', 'http://']) assert.equal(safe.includes(forbidden), false);
  });
}

test('跨来源940：playing必须本次同Zone新inactive，其他Zone或playing更新不能确认', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 100 }); t.after(() => adapter.shutdown());
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('playing')] });
  const before = adapter.getSelectedZonePlaybackObservation()!;
  let complete = false; const pending = adapter.control('stop').then(() => { complete = true; });
  await nextTurn(); assert.equal(complete, false);
  api.core.transport.emit('Changed', { zones_added: [{ zone_id: 'zone-other', state: 'paused', outputs: [{ output_id: 'output-other' }] }] });
  await nextTurn(); assert.equal(complete, false);
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('playing')] });
  await nextTurn(); assert.equal(complete, false);
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] }); await pending;
  assert.ok(adapter.getSelectedZonePlaybackObservation()!.revision > before.revision);
  assert.deepEqual(api.core.transport.controlCalls, [{ zone: 'zone-1', control: 'stop' }]);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

for (const state of ['loading', undefined] as const) {
  test(`跨来源940：${state ?? '缺状态'}不能当作inactive幂等成功`, async t => {
    const { logger, events } = recordingLogger();
    const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 5 }, logger); t.after(() => adapter.shutdown());
    api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940(state)] });
    await assert.rejects(adapter.control('stop'), { code: 'ROON_TIMEOUT' });
    assert.ok(events.some(row => row.event === 'roon_transport_stop_stage' && row.fields.phase === 'zone-confirm' && row.fields.outcome === 'rejected'));
    assert.equal(events.some(row => row.fields.outcome === 'idempotent'), false);
    assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  });
}

test('跨来源940：inactive但回调缺失仍超时，迟到Success不能改写该次结果或补成功阶段', async t => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 5 }, logger); t.after(() => adapter.shutdown());
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
  const held = holdNativeStop940(t, api.core.transport);
  const error = await adapter.control('stop').then(() => null, failure => failure);
  assert.ok(error instanceof BridgeError); assert.equal(error.code, 'ROON_TIMEOUT');
  const timeout = events.find(row => row.event === 'roon_transport_stop_stage' && row.fields.phase === 'callback' && row.fields.outcome === 'timeout');
  assert.ok(timeout); const count = events.length;
  held.reply!(false); await nextTurn();
  assert.equal(events.length, count); assert.equal(held.calls, 1);
  assert.equal(events.some(row => row.fields.outcome === 'idempotent'), false);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('跨来源940：inactive的错误回调仍拒绝且闭集阶段不输出原响应正文', async t => {
  const { logger, events } = recordingLogger();
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 }, logger); t.after(() => adapter.shutdown());
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
  api.core.transport.controlResult = 'PRIVATE_RESPONSE_MUST_NOT_LOG';
  await assert.rejects(adapter.control('stop'), { code: 'ROON_TIMEOUT' });
  assert.ok(events.some(row => row.event === 'roon_transport_stop_stage' && row.fields.phase === 'callback' && row.fields.outcome === 'error'));
  assert.equal(JSON.stringify(events).includes('PRIVATE_RESPONSE_MUST_NOT_LOG'), false);
  assert.equal(api.core.transport.controlCalls.length, 1); assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

for (const mutation of ['new-core', 'core-ABA', 'zone-ABA', 'outputs-changed', 'outputs-ABA'] as const) {
  test(`跨来源940：Success前${mutation}不能以当前inactive释放原停止`, async t => {
    const { logger, events } = recordingLogger();
    const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 }, logger); t.after(() => adapter.shutdown());
    api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
    const held = holdNativeStop940(t, api.core.transport);
    const pending = adapter.control('stop'); const rejected = assert.rejects(pending, { code: 'ROON_ZONE_NOT_SELECTED' });
    if (mutation === 'new-core') {
      const replacement = new FakeCore(); api.options.core_paired(replacement);
      replacement.transport.emit('Subscribed', { zones: [nativeStopZone940('paused')] });
    } else if (mutation === 'core-ABA') {
      api.unpair(); api.pair(); api.core.transport.emit('Subscribed', { zones: [nativeStopZone940('paused')] });
    } else if (mutation === 'zone-ABA') {
      api.core.transport.emit('Changed', { zones_added: [{ zone_id: 'zone-other', state: 'paused', outputs: [{ output_id: 'output-other' }] }] });
      adapter.selectZone('zone-other'); adapter.selectZone('zone-1');
    } else {
      api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused', ['output-1', 'output-other'])] });
      if (mutation === 'outputs-ABA') api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
    }
    held.reply!(false); await rejected;
    assert.equal(held.calls, 1); assert.equal(events.some(row => row.fields.outcome === 'idempotent' || row.fields.outcome === 'fresh'), false);
    assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
  });
}

test('跨来源940：fresh inactive已到但返回前Core换代仍拒绝', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 }); t.after(() => adapter.shutdown());
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('playing')] });
  const pending = adapter.control('stop'); const rejected = assert.rejects(pending, { code: 'ROON_ZONE_NOT_SELECTED' });
  await nextTurn();
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
  api.unpair(); api.pair(); api.core.transport.emit('Subscribed', { zones: [nativeStopZone940('paused')] });
  await rejected; assert.equal(api.core.transport.controlCalls.length, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('跨来源940：停止取消在派发前零RPC，派发后仍等原回调再拒绝', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 }); t.after(() => adapter.shutdown());
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
  const pre = new AbortController(); pre.abort();
  await assert.rejects(adapter.control('stop', { signal: pre.signal }), { code: 'BAD_REQUEST' });
  assert.equal(api.core.transport.controlCalls.length, 0);
  const held = holdNativeStop940(t, api.core.transport), controller = new AbortController(); let complete = false;
  const pending = adapter.control('stop', { signal: controller.signal }).then(() => { complete = true; return null; }, error => { complete = true; return error; });
  controller.abort(); await nextTurn(); assert.equal(complete, false, '取消不能冒充已发RPC的回执');
  held.reply!(false); const error = await pending;
  assert.ok(error instanceof BridgeError); assert.equal(error.details?.reason, 'operation_cancelled');
  assert.equal(held.calls, 1); assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('跨来源940：原作者首拒对象保持且诊断不读取message或stack accessor', async t => {
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 }); t.after(() => adapter.shutdown());
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
  const held = holdNativeStop940(t, api.core.transport); let current = true, privateReads = 0;
  const original = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(original, 'code', { value: 'BAD_REQUEST' });
  for (const field of ['message', 'stack', 'constructor']) Object.defineProperty(original, field, { get() { privateReads++; throw Error('不能读取私有字段'); } });
  const pending = adapter.control('stop', { assertCurrent() { if (!current) throw original; } });
  const result = pending.then(() => null, error => error); current = false; held.reply!(false);
  assert.strictEqual(await result, original); assert.equal(privateReads, 0); assert.equal(held.calls, 1);
  assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});

test('跨来源940：阶段Logger自身异常不能改变原Success或错误回调结算', async t => {
  const logger: Logger = { ...silentLogger, info(event) { if (event === 'roon_transport_stop_stage') throw Error('私有诊断失败'); } };
  const { adapter, api } = await makeReadyHarness({ transportTimeoutMs: 30 }, logger); t.after(() => adapter.shutdown());
  api.core.transport.emit('Changed', { zones_changed: [nativeStopZone940('paused')] });
  await adapter.control('stop');
  api.core.transport.controlResult = 'Error';
  await assert.rejects(adapter.control('stop'), { code: 'ROON_TIMEOUT' });
  assert.equal(api.core.transport.controlCalls.length, 2); assert.equal(adapter.getDiagnosticResourceCounters().timerCount, 0);
});
