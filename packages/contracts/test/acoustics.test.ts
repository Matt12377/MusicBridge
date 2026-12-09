import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACOUSTICS_COMMANDS,
  ACOUSTICS_CONTRACT_VERSION,
  ACOUSTICS_INTERNAL_COMMANDS,
  ACOUSTICS_LEVEL_STEPS_DBFS,
  IPC_COMMANDS,
  IPC_EVENTS,
  IPC_VERSION,
  createDefaultAudioDspConfig,
  createEmptyAcousticsSnapshot,
  isAcousticsCommand,
  isAcousticsInternalCommand,
  isAudioDspConfig,
  isAudioPeqBand,
  validateIpcEvent,
  validateIpcInternalRequest,
  validateIpcRequest,
  validateIpcResponseForCommand,
} from '../src/index.js';

const APC460L_SAMPLE_CAL = [
  '频率(Hz)\t自由场曲线（dB）',
  '25.1188643\t0.00 ',
  '1000.0000000\t0.00 ',
  '10000.0000000\t0.25 ',
  '19952.6231500\t-2.15 ',
].join('\r\n');

test('acoustics commands and events are registered cleanly in IPC whitelist', () => {
  for (const command of ACOUSTICS_COMMANDS) {
    assert.ok((IPC_COMMANDS as readonly string[]).includes(command), `missing ${command}`);
    assert.equal(isAcousticsCommand(command), true);
  }
  assert.ok((IPC_EVENTS as readonly string[]).includes('acoustics.changed'));
  assert.equal(isAcousticsInternalCommand('acoustics.importCalibrationFromMain'), true);
  assert.equal(isAcousticsInternalCommand('acoustics.exportArtifactFromMain'), true);
  assert.equal(isAcousticsInternalCommand('acoustics.getSnapshot'), false);
});

test('L/R independent PEQ bands and roomCorrection runtime overlay preserve backward compatibility', () => {
  const legacyBand = {
    id: 'legacy-1',
    enabled: true,
    type: 'peaking' as const,
    frequencyHz: 52,
    gainDb: -3.5,
    q: 4.0,
  };
  assert.equal(isAudioPeqBand(legacyBand), true);

  const leftBand = { ...legacyBand, id: 'room-L-1', channel: 'left' as const, sharedGroupId: 'shared-low-52' };
  const rightBand = { ...legacyBand, id: 'room-R-1', channel: 'right' as const, sharedGroupId: 'shared-low-52' };
  assert.equal(isAudioPeqBand(leftBand), true);
  assert.equal(isAudioPeqBand(rightBand), true);
  assert.equal(isAudioPeqBand({ ...legacyBand, channel: 'center' }), false);

  const cfg = createDefaultAudioDspConfig();
  cfg.roomCorrection = {
    enabled: true,
    bypassed: false,
    bypassReason: null,
    mode: 'bound_daily',
    bindingId: 'bind-1',
    candidateId: 'cand-1',
    designDigest: 'deadbeef12345678',
    executionDigestsByRate: {
      '44100': 'exec44100abcdef',
      '48000': 'exec48000abcdef',
      '96000': 'exec96000abcdef',
      '192000': 'exec192000abcdef',
    },
    fixedHeadroomDb: -1.5,
    leftBands: [leftBand],
    rightBands: [rightBand],
    verificationScope: 'sweet_spot',
  };
  assert.equal(isAudioDspConfig(cfg), true);

  const badRateCfg = {
    ...cfg,
    roomCorrection: {
      ...cfg.roomCorrection,
      executionDigestsByRate: { invalid: 'exec12345678' },
    },
  };
  assert.equal(isAudioDspConfig(badRateCfg), false);
});

test('public IPC blocks acoustics internal commands while internal channel permits them', () => {
  const payload = {
    displayName: 'APC460L_0deg.cal',
    rawText: APC460L_SAMPLE_CAL,
  };
  const publicReq = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-ac-int-1',
    command: 'acoustics.importCalibrationFromMain',
    payload,
  });
  assert.equal(publicReq.ok, false);

  const internalReq = validateIpcInternalRequest({
    version: IPC_VERSION,
    id: 'req-ac-int-2',
    command: 'acoustics.importCalibrationFromMain',
    payload,
  });
  assert.equal(internalReq.ok, true);
});

test('acoustics request validators enforce v0.4 bounds and reject malformed inputs', () => {
  // Valid saveRoom
  const saveRoom = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-room-1',
    command: 'acoustics.saveRoom',
    payload: {
      name: '主视听室',
      dimensionsMeters: { length: 5.8, width: 4.2, height: 2.8 },
      openAreaNote: '全封闭声学装修',
      chain: {
        outputDeviceLabel: 'Aurender N200',
        outputSource: 'device_reported',
        dacLabel: 'RME ADI-2/4 Pro SE',
        dacDspNote: 'PEQ/Loudness 均关闭',
        dacSource: 'user_confirmed',
        preampLabel: 'Audio Research LS28',
        preampKnobPosition: '28 档',
        preampSource: 'user_confirmed',
        powerAmpLabel: 'McIntosh MC312',
        speakersLabel: 'Spendor Classic 100',
        relModel: 'REL T/9x',
        relState: 'on',
        relSource: 'user_confirmed',
        externalProcessorNote: 'APC460L 已移出链路',
      },
    },
  });
  assert.equal(saveRoom.ok, true);

  // Level steps must be strictly from the manual stepped list
  for (const step of ACOUSTICS_LEVEL_STEPS_DBFS) {
    const res = validateIpcRequest({
      version: IPC_VERSION,
      id: `req-lvl-${step}`,
      command: 'acoustics.selectLevelStep',
      payload: { levelDbfs: step },
    });
    assert.equal(res.ok, true, `step ${step} must pass`);
  }
  const badLevel = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-lvl-bad',
    command: 'acoustics.selectLevelStep',
    payload: { levelDbfs: -6 },
  });
  assert.equal(badLevel.ok, false);

  // Valid Chinese APC460L .cal text import
  const calReq = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-cal-1',
    command: 'acoustics.importCalibrationText',
    payload: {
      displayName: 'APC460L-free-field.txt',
      rawText: APC460L_SAMPLE_CAL,
      directionOverride: 'mic_response',
      orientationOverride: 'free_field_0deg',
    },
  });
  assert.equal(calReq.ok, true);

  // Confirm point & stop
  const confirmReq = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-pt-1',
    command: 'acoustics.confirmPoint',
    payload: {
      planId: 'plan-1',
      positionId: 'pos-sweet',
      commandId: 'cmd-unique-1',
      standMarkerNote: '地贴标记 #1',
    },
  });
  assert.equal(confirmReq.ok, true);

  const stopReq = validateIpcRequest({
    version: IPC_VERSION,
    id: 'req-stop-1',
    command: 'acoustics.stop',
    payload: { reason: '用户急停', onsiteConfirmedSilent: true },
  });
  assert.equal(stopReq.ok, true);
});

test('acoustics response and event validators accept valid v1 snapshots and diagnostics', () => {
  const snapshot = createEmptyAcousticsSnapshot();
  assert.equal(snapshot.contractVersion, ACOUSTICS_CONTRACT_VERSION);

  const res = validateIpcResponseForCommand(
    { version: IPC_VERSION, id: 'req-ac-snap', ok: true, result: snapshot },
    'acoustics.getSnapshot',
  );
  assert.equal(res.ok, true);

  const evt = validateIpcEvent({
    version: IPC_VERSION,
    event: 'acoustics.changed',
    payload: { state: snapshot },
  });
  assert.equal(evt.ok, true);

  const diagRes = validateIpcResponseForCommand(
    {
      version: IPC_VERSION,
      id: 'req-ac-diag',
      ok: true,
      result: {
        passed: true,
        engineVersion: '1.0.0',
        checks: [{ id: 'A01', label: 'Transfer Function', passed: true, detail: 'P95=0.01dB' }],
        ranAt: '2026-12-09T16:30:00.000Z',
      },
    },
    'acoustics.runOfflineDiagnostics',
  );
  assert.equal(diagRes.ok, true);
  assert.equal(ACOUSTICS_INTERNAL_COMMANDS.length, 2);
});
