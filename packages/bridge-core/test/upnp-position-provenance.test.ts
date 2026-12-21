import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createDefaultAudioDspConfig, type AudioEngineTelemetry } from '@music-bridge/contracts';
import type { AudioDspStore } from '../src/audio-engine/dsp-store.js';
import { AudioEngineProcess } from '../src/audio-engine/engine-process.js';
import { createLogger } from '../src/shared/logger.js';
import { UpnpRendererClient, type UpnpTransportInfo } from '../src/upnp/upnp-client.js';
import { UpnpMediaServer, type UpnpStreamDescriptor } from '../src/upnp/upnp-media-server.js';
import { UpnpOutputAdapter } from '../src/upnp/upnp-output-adapter.js';

async function createProvenanceHarness(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const host = '10.0.0.48';
  const config = createDefaultAudioDspConfig();
  const store: Pick<AudioDspStore, 'getConfig' | 'resolveSafeIrPath' | 'listManualUpnpDevices'> = {
    getConfig: () => config,
    resolveSafeIrPath: () => null,
    listManualUpnpDevices: () => [{
      udn: 'uuid:n200-provenance',
      friendlyName: '模拟 N200 位置溯源',
      manufacturer: 'Aurender',
      modelName: 'N200',
      host,
      port: 8080,
      locationUrl: `http://${host}:8080/desc.xml`,
      avTransportControlUrl: `http://${host}:8080/avt`,
      renderingControlUrl: null,
      supportsGapless: false,
      supportsDsd: false,
    }],
  };
  const logger = createLogger('error');
  const engine = new AudioEngineProcess(null, logger);
  t.mock.method(engine, 'isAvailable', () => true);
  let seq = 0;
  t.mock.method(UpnpMediaServer.prototype, 'ensureListeningForPeer', async () => ({
    lanIp: host,
    httpPort: 8081,
    lpcmPort: 8082,
  }));
  t.mock.method(UpnpMediaServer.prototype, 'registerStream', (_stream: Omit<UpnpStreamDescriptor, 'token'>) => {
    const token = String(++seq);
    return { token, publicUrl: `http://${host}:8081/upnp-stream/${token}.flac` };
  });

  const renderer = {
    uri: '',
    time: 0,
    state: 'PLAYING' as UpnpTransportInfo['state'],
    failPositionInfo: false,
    overridePositionUri: null as string | null,
  };
  const client = UpnpRendererClient.prototype;
  t.mock.method(client, 'setAvTransportUri', async (uri: string) => {
    renderer.uri = uri;
    renderer.time = 0;
  });
  t.mock.method(client, 'play', async () => {
    renderer.state = 'PLAYING';
  });
  t.mock.method(client, 'pause', async () => {
    renderer.state = 'PAUSED_PLAYBACK';
  });
  t.mock.method(client, 'stop', async () => {
    renderer.state = 'STOPPED';
  });
  t.mock.method(client, 'getTransportInfo', async () => ({
    state: renderer.state,
    status: 'OK',
  }));
  t.mock.method(client, 'getPositionInfo', async () => {
    if (renderer.failPositionInfo) {
      throw new Error('SOAP GetPositionInfo transient failure');
    }
    return {
      relTimeMs: renderer.time,
      trackUri: renderer.overridePositionUri ?? renderer.uri,
      trackDurationMs: 180_000,
    };
  });

  const adapter = new UpnpOutputAdapter(engine, store as AudioDspStore, logger);
  t.after(async () => {
    adapter.deselectZone();
    await adapter.shutdown();
  });

  const telemetryHistory: AudioEngineTelemetry[] = [];
  const positions: number[] = [];
  adapter.setTelemetryHandler((tel) => {
    telemetryHistory.push(tel);
  });
  adapter.setTimeHandler((ev) => {
    positions.push(ev.positionMs);
  });
  adapter.selectZone(adapter.listZones()[0]!.zoneId);

  const poll = async (state: UpnpTransportInfo['state'], timeMs: number) => {
    renderer.state = state;
    renderer.time = timeMs;
    t.mock.timers.tick(1_000);
    await turn();
  };

  return { adapter, engine, renderer, telemetryHistory, positions, poll };
}

test('MO-06/C16 UpnpOutputAdapter 诚实区分估算、接收端实报、失败陈旧与停止后的位置来源', async (t) => {
  const { adapter, engine, renderer, telemetryHistory, positions, poll } = await createProvenanceHarness(t);

  await adapter.play({
    mediaUrl: 'http://127.0.0.1:9999/chuguang.flac',
    formatHint: 'flac',
    iconUrl: '',
    metadata: {
      id: 'chuguang-a',
      title: '初光',
      artists: ['Mousa One'],
      album: '测试专辑',
      durationMs: 96_000,
    },
  });

  // 1. 刚起播尚未收到 GetPositionInfo 实报时，必须诚实标为 estimated（绝不冒称 upnp_get_position_info）
  const afterPlay = engine.getTelemetry();
  assert.equal(afterPlay.backend, 'upnp');
  assert.equal(afterPlay.upnpPositionSource, 'estimated');
  assert.equal(afterPlay.upnpPositionObservedAtMs ?? null, null);

  // 2. 轮询收到接收端匹配当前 URI 的 GetPositionInfo 后，切换为 upnp_get_position_info 且带观察时间戳
  await poll('PLAYING', 12_345);
  const afterPoll = engine.getTelemetry();
  assert.equal(afterPoll.upnpPositionSource, 'upnp_get_position_info');
  assert.equal(typeof afterPoll.upnpPositionObservedAtMs, 'number');
  assert.equal(positions.at(-1), 12_345);

  // 3. 暂停时 GetPositionInfo 成功回读 -> 保持 upnp_get_position_info 并更新精确暂停毫秒位置
  renderer.time = 13_456;
  await adapter.pause();
  const afterConfirmedPause = engine.getTelemetry();
  assert.equal(afterConfirmedPause.upnpPositionSource, 'upnp_get_position_info');
  assert.equal(typeof afterConfirmedPause.upnpPositionObservedAtMs, 'number');
  assert.equal(positions.at(-1), 13_456);

  // 4. 暂停时若 GetPositionInfo 失败，不能阻断暂停，但必须诚实标为 stale（绝不能冒称接收端已核实）
  await adapter.resume();
  await poll('PLAYING', 15_000);
  renderer.failPositionInfo = true;
  await adapter.pause();
  const afterFailedPauseRead = engine.getTelemetry();
  assert.equal(afterFailedPauseRead.upnpPositionSource, 'stale');
  renderer.failPositionInfo = false;

  // 5. 暂停时若接收端返回的 trackUri 与当前播放 URI 不匹配，同样标为 stale
  await adapter.resume();
  await poll('PLAYING', 18_000);
  renderer.overridePositionUri = 'http://10.0.0.48:8081/upnp-stream/foreign-other.flac';
  await adapter.pause();
  const afterUriMismatchPause = engine.getTelemetry();
  assert.equal(afterUriMismatchPause.upnpPositionSource, 'stale');
  renderer.overridePositionUri = null;

  // 6. 停止播放后位置来源归位 unknown 且清空观察时间
  await adapter.stop();
  const afterStop = engine.getTelemetry();
  assert.equal(afterStop.upnpPositionSource, 'unknown');
  assert.equal(afterStop.upnpPositionObservedAtMs ?? null, null);
  assert.ok(telemetryHistory.length >= 5);
});
