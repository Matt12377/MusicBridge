import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUDIO_ENGINE_COMMANDS,
  AUDIO_ENGINE_INTERNAL_COMMANDS,
  IPC_COMMANDS,
  IPC_EVENTS,
  IPC_VERSION,
  createBuiltInAudioPresets,
  createDefaultAudioDspConfig,
  createEmptyAudioEngineTelemetry,
  createEmptyLoudnessStatus,
  isAudioDspConfig,
  isAudioEngineCommand,
  isAudioEngineInternalCommand,
  validateIpcEvent,
  validateIpcInternalRequest,
  validateIpcRequest,
  validateIpcResponseForCommand,
  type AudioEngineSnapshot,
} from '../src/index.js';

function makeSnapshot(): AudioEngineSnapshot {
  const presets = createBuiltInAudioPresets();
  return {
    engineAvailable: true,
    engineVersion: '1.0.0',
    activePresetId: presets[0]!.id,
    config: createDefaultAudioDspConfig(),
    presets,
    devicePresetBindings: {},
    coreAudioDevices: [],
    upnpDevices: [],
    telemetry: createEmptyAudioEngineTelemetry(),
    loudnessStatus: createEmptyLoudnessStatus(),
  };
}

test('audio-engine commands and events are registered cleanly in IPC whitelist', () => {
  for (const command of AUDIO_ENGINE_COMMANDS) {
    assert.ok((IPC_COMMANDS as readonly string[]).includes(command), `missing ${command}`);
    assert.equal(isAudioEngineCommand(command), true);
  }
  assert.ok((IPC_EVENTS as readonly string[]).includes('audioEngine.changed'));
  assert.equal(isAudioEngineInternalCommand('audioEngine.setConvolutionIr'), true);
  assert.equal(isAudioEngineInternalCommand('audioEngine.updateConfig'), false);
});

test('default DSP config and built-in presets pass strict validation', () => {
  assert.equal(isAudioDspConfig(createDefaultAudioDspConfig()), true);
  const presets = createBuiltInAudioPresets();
  assert.ok(presets.length >= 4);
  for (const preset of presets) {
    assert.equal(isAudioDspConfig(preset.config), true, preset.id);
  }
});

test('public IPC blocks internal setConvolutionIr and validates updateConfig bounds', () => {
  const blocked = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-ir-1',
    command: 'audioEngine.setConvolutionIr',
    payload: {
      irFileId: 'room-spendor.wav',
      irDisplayName: 'Spendor Room.wav',
      irSampleRateHz: 48000,
      irChannels: 2,
      irFrames: 65536,
    },
  });
  assert.equal(blocked.ok, false);

  const allowedInternal = validateIpcInternalRequest({
    version: IPC_VERSION,
    id: 'req-ir-2',
    command: 'audioEngine.setConvolutionIr',
    payload: {
      irFileId: 'room-spendor.wav',
      irDisplayName: 'Spendor Room.wav',
      irSampleRateHz: 48000,
      irChannels: 2,
      irFrames: 65536,
    },
  });
  assert.equal(allowedInternal.ok, true);

  const traversalRejected = validateIpcInternalRequest({
    version: IPC_VERSION,
    id: 'req-ir-3',
    command: 'audioEngine.setConvolutionIr',
    payload: {
      irFileId: '../etc/passwd',
      irDisplayName: 'bad',
      irSampleRateHz: 48000,
      irChannels: 2,
      irFrames: 1024,
    },
  });
  assert.equal(traversalRejected.ok, false);

  const validUpdate = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-dsp-1',
    command: 'audioEngine.updateConfig',
    payload: { config: createDefaultAudioDspConfig() },
  });
  assert.equal(validUpdate.ok, true);

  const badGainConfig = createDefaultAudioDspConfig();
  badGainConfig.peq.bands = [{ ...badGainConfig.peq.bands[0]!, gainDb: 99 }];
  const invalidUpdate = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-dsp-2',
    command: 'audioEngine.updateConfig',
    payload: { config: badGainConfig },
  });
  assert.equal(invalidUpdate.ok, false);
});

test('audioEngine response and event validators accept valid snapshots', () => {
  const snapshot = makeSnapshot();
  const res = validateIpcResponseForCommand(
    { version: IPC_VERSION, id: 'req-1', ok: true, result: snapshot },
    'audioEngine.getSnapshot',
  );
  assert.equal(res.ok, true);

  const evt = validateIpcEvent({
    version: IPC_VERSION,
    event: 'audioEngine.changed',
    payload: { state: snapshot },
  });
  assert.equal(evt.ok, true);
  assert.equal(AUDIO_ENGINE_INTERNAL_COMMANDS.length, 1);

  const loudnessReq = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-loud-1',
    command: 'audioEngine.getTrackLoudness',
    payload: { trackId: 'mt:11111111-1111-4111-8111-111111111111:73c90bfa-3be6-4a53-8c66-e3045d25b4e8:deadbeef' },
  });
  assert.equal(loudnessReq.ok, true);
  const badLoudnessReq = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-loud-2',
    command: 'audioEngine.getTrackLoudness',
    payload: { trackId: '   ' },
  });
  assert.equal(badLoudnessReq.ok, false);
  const loudnessRes = validateIpcResponseForCommand(
    { version: IPC_VERSION, id: 'req-loud-1', ok: true, result: { found: true, integratedLufs: -28.11, truePeakDbtp: -13.7 } },
    'audioEngine.getTrackLoudness',
  );
  assert.equal(loudnessRes.ok, true);
});

test('audioEngine validators block SSRF hosts, whitespace preset names, unknown keys, and accept DSD512 & 4ch IR', () => {
  for (const badHost of ['127.0.0.1', '169.254.169.254', '8.8.8.8', 'localhost', 'example.com']) {
    const res = validateIpcRequest({
      version: IPC_VERSION,
      id: `req-ssrf-${badHost}`,
      command: 'audioEngine.addManualUpnp',
      payload: { host: badHost },
    });
    assert.equal(res.ok, false, `must reject ${badHost}`);
  }
  const goodLan = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-lan-ok',
    command: 'audioEngine.addManualUpnp',
    payload: { host: '192.168.1.88', port: 49152 },
  });
  assert.equal(goodLan.ok, true);

  const blankName = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-preset-blank',
    command: 'audioEngine.savePreset',
    payload: { name: '   ', config: createDefaultAudioDspConfig() },
  });
  assert.equal(blankName.ok, false);

  const extraKey = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-preset-extra',
    command: 'audioEngine.savePreset',
    payload: { name: 'OK', config: createDefaultAudioDspConfig(), evil: true },
  });
  assert.equal(extraKey.ok, false);

  const trueStereoIr = validateIpcInternalRequest({
    version: IPC_VERSION,
    id: 'req-ir-4ch',
    command: 'audioEngine.setConvolutionIr',
    payload: {
      irFileId: 'room-4ch.wav',
      irDisplayName: 'TrueStereo.wav',
      irSampleRateHz: 96000,
      irChannels: 4,
      irFrames: 65536,
    },
  });
  assert.equal(trueStereoIr.ok, true);

  const dsd512Snap = makeSnapshot();
  dsd512Snap.telemetry = {
    ...dsd512Snap.telemetry,
    inputSampleRateHz: 22_579_200,
    outputSampleRateHz: 705_600,
  };
  const dsdEvt = validateIpcEvent({
    version: IPC_VERSION,
    event: 'audioEngine.changed',
    payload: { state: dsd512Snap },
  });
  assert.equal(dsdEvt.ok, true);
});

test('内置音色不叠加低音提升与等响度，也不主动打开逐曲归一', () => {
  const list = createBuiltInAudioPresets();
  assert.deepEqual(list.map(p => p.config.loudness.tier), ['off', 'off', 'gentle', 'off']);
  for (const { config } of list) {
    assert.equal(config.volumeLeveling.enabled, false);
    assert.equal(config.headroom.mode, 'auto');
    assert.ok(!config.loudness.enabled || !config.peq.enabled);
  }
});
