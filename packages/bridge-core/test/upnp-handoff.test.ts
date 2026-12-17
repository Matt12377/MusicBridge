import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createDefaultAudioDspConfig } from '@music-bridge/contracts';
import type { AudioDspStore } from '../src/audio-engine/dsp-store.js';
import { AudioEngineProcess } from '../src/audio-engine/engine-process.js';
import type { LocalRoonSessionObservation } from '../src/roon/types.js';
import { createLogger } from '../src/shared/logger.js';
import { UpnpRendererClient, type UpnpTransportInfo } from '../src/upnp/upnp-client.js';
import { UpnpMediaServer, type UpnpStreamDescriptor } from '../src/upnp/upnp-media-server.js';
import { UpnpOutputAdapter } from '../src/upnp/upnp-output-adapter.js';

// 保留正式适配器的轮询、DSP 重开和曲目会话，仅替代设备、网络与本地配置。
async function handoff(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const host = '10.0.0.42';
  const config = createDefaultAudioDspConfig();
  config.output.softwareVolumeDb = -3;
  const store: Pick<AudioDspStore, 'getConfig' | 'resolveSafeIrPath' | 'listManualUpnpDevices'> = {
    getConfig: () => config,
    resolveSafeIrPath: () => null,
    listManualUpnpDevices: () => [{
      udn: 'uuid:n200-test', friendlyName: '模拟 N200', manufacturer: 'Aurender', modelName: 'N200',
      host, port: 8080, locationUrl: `http://${host}:8080/desc.xml`, avTransportControlUrl: `http://${host}:8080/avt`,
      renderingControlUrl: null, supportsGapless: false, supportsDsd: false,
    }],
  };
  const logger = createLogger('error');
  const engine = new AudioEngineProcess(null, logger);
  t.mock.method(engine, 'isAvailable', () => true);
  const starts: number[] = [];
  t.mock.method(UpnpMediaServer.prototype, 'ensureListeningForPeer', async () => ({ lanIp: host, httpPort: 8081, lpcmPort: 8082 }));
  t.mock.method(UpnpMediaServer.prototype, 'registerStream', (stream: Omit<UpnpStreamDescriptor, 'token'>) => {
    assert.equal(stream.mode, 'dsp-flac');
    const token = String(starts.push(stream.startPositionMs ?? 0));
    return { token, publicUrl: `http://${host}:8081/upnp-stream/${token}.flac` };
  });
  const client = UpnpRendererClient.prototype;
  const renderer = { uri: '', time: 0, state: 'PLAYING' as UpnpTransportInfo['state'] };
  t.mock.method(client, 'setAvTransportUri', async (uri: string) => { renderer.uri = uri; renderer.time = 0; });
  const play = t.mock.method(client, 'play', async () => { renderer.state = 'PLAYING'; });
  t.mock.method(client, 'pause', async () => { renderer.state = 'PAUSED_PLAYBACK'; });
  t.mock.method(client, 'stop', async () => { renderer.state = 'STOPPED'; });
  t.mock.method(client, 'seekMs', async () => assert.fail('DSP 定位不应发送设备端 Seek'));
  const transport = t.mock.method(client, 'getTransportInfo', async () => ({ state: renderer.state, status: 'OK' }));
  t.mock.method(client, 'getPositionInfo', async () => ({
    relTimeMs: renderer.time, trackUri: renderer.uri, trackDurationMs: 240_000,
  }));
  const adapter = new UpnpOutputAdapter(engine, store as AudioDspStore, logger);
  t.after(async () => {
    adapter.deselectZone();
    await adapter.shutdown();
  });
  adapter.selectZone(adapter.listZones()[0]!.zoneId);
  const sessions: LocalRoonSessionObservation[] = [];
  const positions: number[] = [];
  adapter.setTimeHandler(event => positions.push(event.positionMs));
  await adapter.play({
    mediaUrl: 'http://127.0.0.1:9999/test.wav', formatHint: 'wav', iconUrl: '',
    metadata: { id: 'test', title: '测试曲目', artists: ['测试歌手'], album: '测试专辑', durationMs: 240_000 },
    onLocalSession: observation => sessions.push(observation),
  });
  const firstUri = renderer.uri;
  await adapter.seek(112_000);
  assert.deepEqual(starts, [0, 112_000]);
  assert.notEqual(renderer.uri, firstUri);
  const poll = async (state: UpnpTransportInfo['state'], time = 0, uri = renderer.uri) => {
    Object.assign(renderer, { state, time, uri });
    t.mock.timers.tick(1_000);
    await turn();
  };
  return { adapter, renderer, sessions, positions, starts, play, transport, firstUri, poll };
}

test('N200 从暂停恢复时告知控制器一次，DSP 重开仍使用原曲目会话', async t => {
  const { sessions, positions, poll } = await handoff(t);
  const initial = sessions.find(item => item.event === 'PLAYING')!;
  await poll('PAUSED_PLAYBACK');
  assert.equal(sessions.at(-1)?.event, 'PAUSED');
  await poll('PLAYING', 1_000);
  await poll('PLAYING', 2_000);
  assert.equal(sessions.at(-1)?.event, 'PLAYING', '设备已出声，控制器不能停留在暂停');
  assert.equal(sessions.filter(item => item.event === 'PLAYING').length, 2);
  const resumed = sessions.at(-1)!;
  assert.ok(initial.sessionId && resumed.sessionId === initial.sessionId);
  assert.equal(resumed.generation, initial.generation);
  assert.ok(resumed.isOwned() && resumed.isConfirmed());
  assert.equal(positions.at(-1), 114_000);
});

test('暂停时多次拖动不会出声，恢复才从最后选定的零点重新播放', async t => {
  const { adapter, starts, play, poll, positions } = await handoff(t);
  await adapter.pause();
  const before = play.mock.callCount();
  await adapter.seek(38_000);
  await adapter.seek(0);
  await poll('PAUSED_PLAYBACK', 7_000);
  assert.equal(play.mock.callCount(), before, '暂停拖动进度擅自向音响发送了 Play');
  assert.equal(adapter.getSelectedZonePlaybackState(), 'paused');
  await adapter.resume();
  assert.deepEqual(starts, [0, 112_000, 0]);
  assert.equal(play.mock.callCount(), before + 1);
  await poll('PLAYING', 1_000);
  assert.equal(positions.at(-1), 1_000);
});

test('重开 DSP 流后，旧 URI 的暂停和播放回报都不能改变当前会话', async t => {
  const { adapter, sessions, firstUri, renderer, poll } = await handoff(t);
  const currentUri = renderer.uri;
  await poll('PLAYING', 2_000);
  await poll('PAUSED_PLAYBACK', 112_000, firstUri);
  assert.equal(adapter.getSelectedZonePlaybackState(), 'playing');
  assert.equal(sessions.at(-1)?.event, 'PLAYING');
  await poll('PAUSED_PLAYBACK', 2_000, currentUri);
  await poll('PLAYING', 113_000, firstUri);
  assert.equal(adapter.getSelectedZonePlaybackState(), 'paused');
  assert.equal(sessions.at(-1)?.event, 'PAUSED');
});

test('同一 URI 的旧暂停回报晚于恢复指令到达，不得再次暂停', async t => {
  const { adapter, transport, sessions, poll } = await handoff(t);
  await adapter.pause();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  transport.mock.mockImplementationOnce(async (): Promise<UpnpTransportInfo> => {
    await gate;
    return { state: 'PAUSED_PLAYBACK', status: 'OK' };
  });
  await poll('PAUSED_PLAYBACK');
  assert.equal(transport.mock.callCount(), 1);
  try { await adapter.resume(); } finally { release(); }
  await turn();
  assert.equal(adapter.getSelectedZonePlaybackState(), 'playing');
  assert.equal(sessions.at(-1)?.event, 'PLAYING');
});

test('清空下一首后，仍在准备网络的旧预排请求不得迟到覆盖新版本', async t => {
  const { adapter } = await handoff(t);
  const setup = t.mock.method(UpnpRendererClient.prototype, 'setNextAvTransportUri', async () => true);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const media = UpnpMediaServer.prototype;
  let count = 0;
  t.mock.method(media, 'ensureListeningForPeer', async () => {
    if (++count === 1) await hold;
    return { lanIp: '10.0.0.42', httpPort: 8081, lpcmPort: 8082 };
  });
  const prepare = (id: string) => adapter.queueNext({
    mediaUrl: 'http://127.0.0.1:9999/' + id + '.wav', formatHint: 'wav', iconUrl: '',
    metadata: { id, title: id, artists: ['测试歌手'], album: '测试专辑', durationMs: 214_000 },
  });
  const old = prepare('旧预排');
  await turn();
  assert.equal(count, 1);
  await adapter.cancelQueuedNext();
  assert.equal(await prepare('新预排'), true);
  release();
  assert.equal(await old, false);
  assert.deepEqual(setup.mock.calls.filter(c => c.arguments[0]).map(c => c.arguments[1]?.title), ['新预排']);
});
