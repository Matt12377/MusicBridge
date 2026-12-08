import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createBuiltInAudioPresets,
  createDefaultAudioDspConfig,
  createEmptyAudioEngineTelemetry,
  createEmptyLoudnessStatus,
  type AudioEngineSnapshot,
} from '@music-bridge/contracts';
import { installAudioEngineHandlers } from '../src/main/audio-engine-ipc.js';
import { shouldRefreshTrayForCoreEvent } from '../src/main/core-supervisor.js';
import { createAudioEngineClient } from '../src/preload/audio-engine-client.js';
import { evaluateBandCurveDb, evaluateLoudnessCurveDb, evaluateTotalCurveDb } from '../src/renderer/src/composables/useAudioEngine.js';
import { isPrivateLanIpv4Host } from '../src/shared/audio-engine.js';
import { resolveZoneLifecycleStatus } from '../src/renderer/src/zone-lifecycle.js';

function fakeSnapshot(): AudioEngineSnapshot {
  return {
    engineAvailable: true,
    engineVersion: '1.0.0',
    activePresetId: 'builtin-pure-direct',
    config: createDefaultAudioDspConfig(),
    presets: createBuiltInAudioPresets(),
    devicePresetBindings: {},
    coreAudioDevices: [],
    upnpDevices: [],
    telemetry: createEmptyAudioEngineTelemetry(),
    loudnessStatus: createEmptyLoudnessStatus(),
  };
}

test('installAudioEngineHandlers registers all 15 channels, validates inputs, and imports WAV IR safely', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'mousa-audio-ipc-'));
  const dataDir = path.join(tempRoot, 'data');
  const sourceWav = path.join(tempRoot, 'living-room-rew.wav');
  const badExt = path.join(tempRoot, 'not-wav.txt');
  await writeFile(sourceWav, Buffer.alloc(128, 0));
  await writeFile(badExt, Buffer.from('hello world'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const coreCalls: Array<[string, unknown, boolean]> = [];
  let pickedFiles: string[] = [sourceWav];
  let canceled = false;

  installAudioEngineHandlers({
    handle: (ch, fn) => { handlers.set(ch, fn); },
    invokeCore: async (_ev, action) => action(),
    requireTrusted: () => ({}),
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); },
    supervisor: {
      request: async (command, payload) => {
        coreCalls.push([command, payload, false]);
        return fakeSnapshot() as never;
      },
      requestInternal: async (command, payload) => {
        coreCalls.push([command, payload, true]);
        return fakeSnapshot() as never;
      },
    },
    getDataDirectory: () => dataDir,
    resolveBinaryPath: () => '/fake/mousa-audio-engine',
    pickIrDialog: async () => ({ canceled, filePaths: pickedFiles }),
    inspectIrFile: async () => ({ sampleRateHz: 48000, channels: 2, frames: 65536 }),
  });

  assert.equal(handlers.size, 15);

  // Valid updateConfig
  const cfg = createDefaultAudioDspConfig();
  await handlers.get('audioEngine:update-config')!({}, cfg);
  assert.equal(coreCalls.at(-1)?.[0], 'audioEngine.updateConfig');

  // Invalid updateConfig rejected
  await assert.rejects(
    async () => handlers.get('audioEngine:update-config')!({}, { invalid: true }),
    /DSP 参数配置无效/,
  );

  // Invalid manual UPnP public IP, loopback, and link-local rejected
  for (const badHost of ['8.8.8.8', '127.0.0.1', '169.254.169.254']) {
    await assert.rejects(
      async () => handlers.get('audioEngine:add-manual-upnp')!({}, { host: badHost }),
      /UPnP/,
    );
  }
  assert.equal(isPrivateLanIpv4Host('192.168.1.88'), true);
  assert.equal(isPrivateLanIpv4Host('10.0.0.12'), true);
  assert.equal(isPrivateLanIpv4Host('172.16.4.5'), true);
  assert.equal(isPrivateLanIpv4Host('127.0.0.1'), false);
  assert.equal(isPrivateLanIpv4Host('169.254.169.254'), false);

  // Valid manual UPnP LAN IP forwarded
  await handlers.get('audioEngine:add-manual-upnp')!({}, { host: '192.168.1.88', displayName: 'Aurender N200' });
  assert.equal(coreCalls.at(-1)?.[0], 'audioEngine.addManualUpnp');

  // Reset clip counter & loudness scan stop
  await handlers.get('audioEngine:reset-clip-counter')!({});
  assert.equal(coreCalls.at(-1)?.[0], 'audioEngine.resetClipCounter');
  await handlers.get('audioEngine:stop-loudness-scan')!({});
  assert.equal(coreCalls.at(-1)?.[0], 'audioEngine.stopLoudnessScan');

  // IR picker rejects non-.wav
  pickedFiles = [badExt];
  await assert.rejects(
    async () => handlers.get('audioEngine:pick-convolution-ir')!({}),
    /\.wav/,
  );

  // IR picker cancel returns { cancelled: true }
  canceled = true;
  const cancelledRes = await handlers.get('audioEngine:pick-convolution-ir')!({});
  assert.deepEqual(cancelledRes, { cancelled: true });

  // IR picker imports valid .wav into private convolution-ir dir and invokes internal command
  canceled = false;
  pickedFiles = [sourceWav];
  const imported = await handlers.get('audioEngine:pick-convolution-ir')!({}) as { cancelled: boolean; snapshot: AudioEngineSnapshot };
  assert.equal(imported.cancelled, false);
  const internalCall = coreCalls.at(-1);
  assert.equal(internalCall?.[0], 'audioEngine.setConvolutionIr');
  assert.equal(internalCall?.[2], true);
  const payload = internalCall?.[1] as { irFileId: string; irDisplayName: string; irSampleRateHz: number; irChannels: number; irFrames: number };
  assert.match(payload.irFileId, /^ir-[0-9a-f-]+\.wav$/);
  assert.equal(payload.irDisplayName, 'living-room-rew.wav');
  assert.equal(payload.irSampleRateHz, 48000);
  assert.equal(payload.irChannels, 2);
  assert.equal(payload.irFrames, 65536);
});

test('createAudioEngineClient validates arguments and maps to IPC channels', async () => {
  const calls: Array<[string, unknown[]]> = [];
  const client = createAudioEngineClient(async (channel, ...args) => {
    calls.push([channel, args]);
    return fakeSnapshot();
  });

  await client.getState();
  await client.applyPreset('builtin-warm-living-room');
  await client.discoverUpnp();
  await client.addManualUpnp({ host: '192.168.1.50', displayName: 'Aurender N200' });
  await client.pickConvolutionIr();
  await client.resetClipCounter();

  assert.deepEqual(
    calls.map(([ch]) => ch),
    [
      'audioEngine:get-state',
      'audioEngine:apply-preset',
      'audioEngine:discover-upnp',
      'audioEngine:add-manual-upnp',
      'audioEngine:pick-convolution-ir',
      'audioEngine:reset-clip-counter',
    ],
  );

  assert.throws(() => client.applyPreset(''), /预设编号无效/);
  assert.throws(() => client.addManualUpnp({ host: 'not-an-ip' } as never), /UPnP/);
  assert.throws(() => client.addManualUpnp({ host: '8.8.8.8' }), /UPnP/);
});

test('shouldRefreshTrayForCoreEvent ignores high-frequency audioEngine.changed telemetry events', () => {
  assert.equal(
    shouldRefreshTrayForCoreEvent({
      version: 1,
      event: 'audioEngine.changed',
      payload: { state: fakeSnapshot() },
    }),
    false,
  );
});

test('Renderer RBJ biquad curve math matches C++20 DSP engine within 0.05 dB and respects Pure Direct', () => {
  const cfg = createDefaultAudioDspConfig();
  cfg.output.pureDirect = false;
  cfg.peq.enabled = true;
  cfg.peq.bands = cfg.peq.bands.map((b, idx) =>
    idx === 1 ? { ...b, enabled: true, type: 'peaking', frequencyHz: 80, gainDb: 6, q: 1.0 } : { ...b, gainDb: 0 },
  );
  cfg.loudness.enabled = true;
  cfg.loudness.mode = 'scene_tier';
  cfg.loudness.tier = 'night';

  const bandCurve = evaluateBandCurveDb(cfg.peq.bands[1]!, [20, 80, 1000, 10000], 96000);
  assert.ok(Math.abs(bandCurve[1]! - 6.0) < 0.05, `expected +6.0 dB at 80Hz, got ${bandCurve[1]}`);
  assert.ok(Math.abs(bandCurve[2]!) < 0.15, `expected ~0 dB at 1kHz, got ${bandCurve[2]}`);

  const combined = evaluateTotalCurveDb(cfg, [40, 80, 1000, 12000], 96000);
  assert.ok(combined.loudnessDb[0]! > 3.0, 'night loudness should boost deep bass at 40Hz');
  assert.ok(combined.loudnessDb[3]! > 1.0, 'night loudness should lift air treble at 12kHz');
  assert.ok(combined.totalDb[1]! > 7.5, 'total curve combines PEQ + Loudness');

  cfg.output.pureDirect = true;
  const bypassed = evaluateTotalCurveDb(cfg, [40, 80, 1000, 12000], 96000);
  assert.deepEqual(bypassed.totalDb, [0, 0, 0, 0]);

  // High-Q Shelf (+12 dB, Q=12) MUST remain finite (zero NaN!) matching C++20 engine
  const shelfBand = {
    id: 'band-shelf',
    enabled: true,
    type: 'low_shelf' as const,
    frequencyHz: 100,
    gainDb: 12,
    q: 12,
  };
  const shelfVals = evaluateBandCurveDb(shelfBand, [20, 100, 1000, 10000], 96000);
  assert.ok(shelfVals.every((v) => Number.isFinite(v)), `expected finite shelf values, got ${JSON.stringify(shelfVals)}`);

  // volume_dynamic negative maxAttenuationDb scale must scale smoothly between ref and maxAtten
  const dynCfg = createDefaultAudioDspConfig();
  dynCfg.output.pureDirect = false;
  dynCfg.loudness.enabled = true;
  dynCfg.loudness.mode = 'volume_dynamic';
  dynCfg.loudness.referenceVolumeDb = -10;
  dynCfg.loudness.maxAttenuationDb = -40;
  dynCfg.output.softwareVolumeDb = -25; // midpoint => scale 0.5
  const dynMid = evaluateLoudnessCurveDb(dynCfg, [40, 1000], 96000);
  dynCfg.output.softwareVolumeDb = -40; // full => scale 1.0
  const dynFull = evaluateLoudnessCurveDb(dynCfg, [40, 1000], 96000);
  assert.ok(dynMid[0]! > 1.0 && dynMid[0]! < dynFull[0]!, `expected smooth dynamic scaling, got mid=${dynMid[0]} full=${dynFull[0]}`);

  // Local DAC / UPnP zones remain selectable when Roon Core is offline
  assert.equal(
    resolveZoneLifecycleStatus({ roonStatus: 'disconnected', loading: false, zoneCount: 2, selected: true }),
    'selected',
  );
  assert.equal(
    resolveZoneLifecycleStatus({ roonStatus: 'discovering', loading: false, zoneCount: 1, selected: false }),
    'unselected',
  );
});
