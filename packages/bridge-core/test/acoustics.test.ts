import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultAudioDspConfig,
  type AudioDspConfig,
  type AudioRoomCorrectionRuntimeConfig,
} from '@music-bridge/contracts';
import { AcousticsCoordinator, type AcousticsAudioEngineBridge } from '../src/acoustics/coordinator.js';
import { computeDownwardLoudnessMatch, computeRateExecutionDigestTs } from '../src/acoustics/acoustics-math.js';
import { AcousticsMeasurementResourceServer } from '../src/acoustics/acoustics-resource-server.js';
import { createLogger } from '../src/shared/logger.js';

const APC460L_REAL_CAL = [
  '频率(Hz)\t自由场曲线（dB）',
  '25.1188643\t0.00 ',
  '50.1187234\t0.00 ',
  '100.0000000\t0.00 ',
  '1000.0000000\t0.00 ',
  '10000.0000000\t0.25 ',
  '15848.9319200\t-0.70 ',
  '19952.6231500\t-2.15 ',
].join('\r\n');

function makeMockAudioBridge() {
  let config: AudioDspConfig = createDefaultAudioDspConfig();
  let recordingLocked = false;
  let pausedCount = 0;
  const appliedRoomCorrections: Array<AudioRoomCorrectionRuntimeConfig | undefined> = [];

  const bridge: AcousticsAudioEngineBridge = {
    getConfig: () => config,
    applyRoomCorrectionRuntime: (rc) => {
      appliedRoomCorrections.push(rc);
      config = rc
        ? { ...config, roomCorrection: rc }
        : (() => {
            const copy = { ...config };
            delete copy.roomCorrection;
            return copy;
          })();
    },
    restoreDspConfigSnapshot: (snap) => {
      config = structuredClone(snap);
    },
    isRecordingLocked: () => recordingLocked,
    pauseOrdinaryPlaybackForAcoustics: async () => {
      pausedCount += 1;
    },
  };

  return {
    bridge,
    getConfig: () => config,
    setRecordingLocked: (v: boolean) => {
      recordingLocked = v;
    },
    getPausedCount: () => pausedCount,
    appliedRoomCorrections,
  };
}

function makeRoomChain() {
  return {
    outputDeviceLabel: 'Aurender N200',
    outputSource: 'device_reported' as const,
    dacLabel: 'RME ADI-2/4 Pro SE',
    dacDspNote: 'EQ/Loudness 已关闭',
    dacSource: 'user_confirmed' as const,
    preampLabel: 'Audio Research LS28',
    preampKnobPosition: '28',
    preampSource: 'user_confirmed' as const,
    powerAmpLabel: 'McIntosh MC312',
    speakersLabel: 'Spendor Classic 100',
    relModel: 'REL T/9x',
    relState: 'on' as const,
    relSource: 'user_confirmed' as const,
    externalProcessorNote: 'APC460L 已旁路移出',
  };
}

test('N01 AcousticsMeasurementResourceServer serves immutable finite WAV, Range/HEAD/duplicate GET, and revokes cleanly', async () => {
  const srv = new AcousticsMeasurementResourceServer();
  const { host, port } = await srv.start('127.0.0.1', 0);
  try {
    const payload = Buffer.alloc(4096);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
    const reg = srv.registerResource({
      resourceId: 'res-n01-test',
      wavBytes: payload,
      declaredFrames: 600,
      allowedClientIp: '127.0.0.1',
      ttlMs: 30_000,
      firmware: 'N200-test',
    });
    assert.ok(reg.url.startsWith(`http://${host}:${port}/acoustics/resource/res-n01-test/`));

    // HEAD probe
    const headRes = await fetch(reg.url, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-length'), '4096');

    // Single-segment Range
    const rangeRes = await fetch(reg.url, { headers: { Range: 'bytes=100-199' } });
    assert.equal(rangeRes.status, 206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.length, 100);
    assert.deepEqual(rangeBuf, payload.subarray(100, 200));

    // Duplicate full GET returns bit-identical bytes
    const get1 = Buffer.from(await (await fetch(reg.url)).arrayBuffer());
    const get2 = Buffer.from(await (await fetch(reg.url)).arrayBuffer());
    assert.deepEqual(get1, payload);
    assert.deepEqual(get2, payload);

    // Out-of-range -> 416; multi-range -> 400
    assert.equal((await fetch(reg.url, { headers: { Range: 'bytes=9000-9999' } })).status, 416);
    assert.equal((await fetch(reg.url, { headers: { Range: 'bytes=0-10, 20-30' } })).status, 400);

    // Revoke -> immediate 410 Gone
    srv.revokeResource('res-n01-test');
    assert.equal((await fetch(reg.url)).status, 410);

    const obs = srv.getObservation('res-n01-test');
    assert.ok(obs);
    assert.equal(obs.declaredBytes, 4096);
    assert.ok(obs.requests.length >= 6);
  } finally {
    await srv.stop();
  }
});

test('B01 downward BS.1770 loudness match keeps diff <= 0.2 LU, non-positive gains, and <= -1 dBTP', () => {
  const m = computeDownwardLoudnessMatch({
    uncorrectedLufs: -14.2,
    candidateLufs: -15.6,
    uncorrectedTruePeakDbtp: -0.4,
    candidateTruePeakDbtp: -0.8,
  });
  assert.equal(m.loudnessMatched, true);
  assert.ok(m.matchAttenuationUncorrectedDb <= 0);
  assert.ok(m.matchAttenuationCandidateDb <= 0);
  assert.ok((m.loudnessDifferenceLu ?? 99) <= 0.2);
  assert.ok(m.postTruePeakUncorrectedDbtp <= -1.0 + 1e-6);
  assert.ok(m.postTruePeakCandidateDbtp <= -1.0 + 1e-6);

  const silence = computeDownwardLoudnessMatch({
    uncorrectedLufs: -72,
    candidateLufs: -72,
    uncorrectedTruePeakDbtp: -70,
    candidateTruePeakDbtp: -70,
  });
  assert.equal(silence.loudnessMatched, false);
});

test('AcousticsCoordinator full v7.0 lifecycle: native self-test, APC460L .cal, S04/S05, sealed holdout J02, B PEQ, audition, V07 reject, adopt & safe bypass', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'mousa-acoustics-test-'));
  const mockBridge = makeMockAudioBridge();
  const coord = new AcousticsCoordinator({
    binaryPath: null, // auto-resolves compiled C++20 binary
    dataDirectory: tmpDir,
    logger: createLogger('error'),
    audioBridge: mockBridge.bridge,
    allowSyntheticAdoptionForTests: true,
  });

  try {
    // 1. Native C++20 offline self-test & real Chinese APC460L .cal import
    const diag = await coord.runOfflineDiagnostics();
    assert.equal(diag.passed, true, JSON.stringify(diag));
    assert.ok(diag.checks.length >= 5);

    let snap = await coord.importCalibrationText({
      displayName: 'APC460L_FreeField.txt',
      rawText: APC460L_REAL_CAL,
    });
    assert.equal(snap.calibrations.length, 1);
    assert.equal(snap.calibrations[0]!.orientation, 'free_field_0deg');
    assert.equal(snap.calibrations[0]!.direction, 'mic_response');
    assert.equal(snap.calibrations[0]!.pointCount, 7);
    const calId = snap.calibrations[0]!.calId;
    snap = coord.confirmCalibrationDirection(calId, 'mic_response', 'free_field_0deg');
    assert.equal(snap.calibrations[0]!.directionConfirmedByUser, true);

    // 2. Save room & path config (Apogee Symphony Desktop / UCX II + XLR mic + N200)
    snap = coord.saveRoom({
      name: '主视听室',
      dimensionsMeters: { length: 5.8, width: 4.2, height: 2.8 },
      chain: makeRoomChain(),
    });
    const roomId = snap.activeRoomId!;
    snap = coord.setPathConfig({
      roomId,
      inputDeviceUid: 'apogee-symphony-desktop-uid',
      inputStreamIndex: 0,
      inputPhysicalChannel: 0,
      inputType: 'mic',
      microphoneModel: 'APC460L 配套自由场测量麦',
      microphoneOrientation: 'free_field_0deg',
      calibrationId: calId,
      hardwareGainNote: '+34 dB',
      phantom48vStatus: 'on',
      phantom48vSource: 'user_confirmed',
      outputPathKind: 'upnp_n200',
      outputZoneId: 'mousa-upnp:n200',
      sampleRateHz: 48000,
      referenceSpeaker: 'left',
    });
    assert.ok(snap.activePath);
    assert.equal(snap.activePath.clockDomain, 'independent_clock_network');

    // Gate B recording lock MUST block preflight!
    mockBridge.setRecordingLocked(true);
    snap = await coord.runFeedbackGuard({ directMonitorConfirmedOff: true, phantom48vConfirmed: true });
    assert.equal(snap.lastError?.code, 'RECORDING_LOCKED');
    mockBridge.setRecordingLocked(false);

    // 3. S04 Feedback Guard: unconfirmed direct monitor & rising feedback blocked; clean passes
    snap = await coord.runFeedbackGuard({ directMonitorConfirmedOff: false, phantom48vConfirmed: true });
    assert.equal(snap.lastError?.code, 'DIRECT_MONITOR_UNCONFIRMED');
    assert.equal(snap.preflight?.feedbackGuardPassed, false);

    snap = await coord.runFeedbackGuard({
      directMonitorConfirmedOff: true,
      phantom48vConfirmed: true,
      syntheticMode: 'feedback_rising',
    });
    assert.equal(snap.lastError?.code, 'FEEDBACK_RISK');
    assert.equal(snap.preflight?.feedbackGuardPassed, false);

    snap = await coord.runFeedbackGuard({
      directMonitorConfirmedOff: true,
      phantom48vConfirmed: true,
      syntheticMode: 'clean',
    });
    assert.equal(snap.preflight?.feedbackGuardPassed, true);
    assert.equal(mockBridge.getPausedCount(), 2);

    // 4. S05 Manual Stepped Level Ladder: skipping step (-42 -> -24) MUST fail!
    snap = coord.runShortLevelTest({ levelDbfs: -24, userConfirmedOnsite: true });
    assert.equal(snap.lastError?.code, 'INPUT_CLIPPING');
    snap = coord.runShortLevelTest({ levelDbfs: -42, userConfirmedOnsite: true, syntheticMode: 'clean' });
    assert.equal(snap.preflight?.shortTestPassed, true);
    assert.equal(snap.preflight?.passed, true);

    // 5. J01/J02 Default 5-Point Plan (3 fitting + 1 sealed holdout + sweet spot LAST = 17 items, 5 confirmations!)
    snap = coord.createPlan({
      template: 'five_point_default',
      purpose: 'room_correction',
      sweepTier: 'fast_4s',
      levelDbfs: -42,
      sweetSpotLast: true,
    });
    const plan = snap.activePlan!;
    assert.equal(plan.positions.length, 5);
    assert.equal(plan.positions[4]!.role, 'sweet_spot');
    const totalItems = plan.positions.reduce((s, p) => s + p.items.length, 0);
    assert.equal(totalItems, 17);

    // Confirm all 5 positions (1 confirmation per position!)
    for (const pos of plan.positions) {
      snap = await coord.confirmPoint({
        planId: plan.planId,
        positionId: pos.positionId,
        commandId: `cmd-${pos.positionId}`,
        syntheticProfile: 'clean_peak_52hz',
      });
      assert.equal(snap.lastError, null);
    }

    // R01 Duplicate commandId MUST be idempotent (zero extra captures)
    const captureCountBeforeDup = snap.captures.length;
    snap = await coord.confirmPoint({
      planId: plan.planId,
      positionId: 'pos-sweet',
      commandId: 'cmd-pos-sweet',
      syntheticProfile: 'clean_peak_52hz',
    });
    assert.equal(snap.captures.length, captureCountBeforeDup);

    // J02 Sealed Holdout MUST be hidden from public snapshot AND blocked from export!
    assert.equal(snap.captures.some((c) => c.positionRole === 'holdout'), false);
    assert.equal(snap.captures.length, 14); // 17 total minus 3 sealed holdout items!
    const rawHoldout = coord.vault.getState().captures.find((c) => c.positionRole === 'holdout');
    assert.ok(rawHoldout);
    const blockedExport = coord.exportArtifact({ measurementId: rawHoldout.measurementId, format: 'txt' });
    assert.equal(blockedExport.exported, false);

    // 6. Generate B「原声保护」PEQ candidate (strictly fitting points only, 0-frame latency, cut-only!)
    snap = coord.generateCandidate({ planId: plan.planId, strengthPercent: 70 });
    assert.equal(snap.candidates.length, 1);
    const cand = snap.candidates[0]!;
    assert.equal(cand.recommended, true);
    assert.equal(cand.fixedLatencyFrames, 0);
    assert.ok(cand.leftBands.length >= 1 && cand.rightBands.length >= 1);
    assert.ok(cand.holdoutPositionIdsExcluded.includes('pos-holdout'));
    for (const b of [...cand.leftBands, ...cand.rightBands]) {
      assert.ok(b.gainDb <= 0 && b.gainDb >= -6, 'B_preserve must be cut-only <= 6 dB');
      assert.ok(b.frequencyHz >= 30 && b.frequencyHz <= 200);
    }
    // Execution digest matches standalone formula
    assert.equal(
      cand.executionDigestsByRate['48000'],
      computeRateExecutionDigestTs(48000, cand.fixedHeadroomDb, cand.leftBands, cand.rightBands),
    );

    // 7. Loudness-matched A/B audition (requires real measured loudness; AC05) + clean DSP restore on exit
    const beforeAudition = structuredClone(mockBridge.getConfig());
    // Without measured program loudness, MUST honestly report loudnessMatched=false (AC05)
    snap = coord.startAudition({
      candidateId: cand.candidateId,
      sourceTrackId: 'trk-ref-1',
      sourceTrackTitle: 'Bill Evans - Waltz for Debby',
      startSec: 15,
      durationSec: 30,
      userConfirmedLevel: true,
    });
    assert.equal(snap.audition?.active, true);
    assert.equal(snap.audition?.loudnessMatched, false);
    assert.equal(snap.audition?.integratedLufsCandidate, null);
    snap = coord.stopAudition('切入实测响度试听');

    // With real measured program loudness, computes downward match <= 0.2 LU
    snap = coord.startAudition({
      candidateId: cand.candidateId,
      sourceTrackId: 'trk-ref-1',
      sourceTrackTitle: 'Bill Evans - Waltz for Debby',
      startSec: 15,
      durationSec: 30,
      userConfirmedLevel: true,
      measuredUncorrectedLufs: -15.2,
      measuredCandidateLufs: -16.1,
      measuredUncorrectedTruePeakDbtp: -1.3,
      measuredCandidateTruePeakDbtp: -1.7,
    });
    assert.equal(snap.audition?.active, true);
    assert.equal(snap.audition?.loudnessMatched, true);
    assert.ok((snap.audition?.loudnessDifferenceLu ?? 99) <= 0.2);

    snap = coord.switchAuditionArm('candidate');
    assert.equal(snap.audition?.activeArm, 'candidate');
    assert.equal(mockBridge.getConfig().roomCorrection?.mode, 'temporary_audition');
    assert.equal(mockBridge.getConfig().roomCorrection?.bypassed, false);

    snap = coord.recordAuditionPreference('candidate', '52 Hz 低频更干脆，人声厚度保留完整');
    snap = coord.stopAudition('试听结束');
    assert.equal(snap.audition?.active, false);
    assert.deepEqual(mockBridge.getConfig(), beforeAudition);

    // 8. Reverification V07 counterexample (52 Hz mismatch) MUST be rejected and blocked from adoption!
    snap = coord.startReverification({
      candidateId: cand.candidateId,
      scope: 'sweet_spot',
      syntheticProfile: 'mismatch_52hz',
    });
    const badReport = snap.reverifications[snap.reverifications.length - 1]!;
    assert.equal(badReport.verdict, 'prediction_mismatch');
    assert.equal(badReport.executionMatched, false);
    snap = coord.adoptBinding({ reportId: badReport.reportId, confirmBypassLegacyDsp: true });
    assert.equal(snap.lastError?.code, 'KEY_PEAK_FAILED');
    assert.equal(snap.bindings.length, 0);

    // 9. Reverification with holdout unsealing -> matched_improvement -> Adopt -> Safe Bypass -> Export (X03)
    snap = coord.startReverification({
      candidateId: cand.candidateId,
      scope: 'sweet_spot_plus_holdout',
      syntheticProfile: 'matched_improvement',
    });
    const goodReport = snap.reverifications[snap.reverifications.length - 1]!;
    assert.equal(goodReport.verdict, 'reproducible_improvement');
    assert.equal(goodReport.executionMatched, true);
    assert.equal(goodReport.acousticImproved, true);
    assert.ok(goodReport.unsealedHoldoutIds.includes('pos-holdout'));
    // Holdout is now unsealed & auditable
    assert.equal(snap.captures.length, 17);

    snap = coord.adoptBinding({ reportId: goodReport.reportId, confirmBypassLegacyDsp: true });
    assert.equal(snap.bindings.length, 1);
    const binding = snap.bindings[0]!;
    assert.equal(binding.verifiedScope, 'sweet_spot_plus_holdout');
    assert.equal(mockBridge.getConfig().roomCorrection?.mode, 'bound_daily');
    assert.equal(mockBridge.getConfig().roomCorrection?.bypassed, false);

    // Safe bypass preserves common attenuation (no sudden jump!)
    snap = coord.bypassBinding({ bindingId: binding.bindingId, bypassed: true, reason: '对比原声' });
    assert.equal(mockBridge.getConfig().roomCorrection?.bypassed, true);
    assert.equal(mockBridge.getConfig().roomCorrection?.fixedHeadroomDb, binding.preservedCommonAttenuationDb);

    // X03 standard export (.txt + float32 .wav IR + manifest)
    const sweetCapture = snap.captures.find((c) => c.positionRole === 'sweet_spot' && c.channel === 'left')!;
    const exp = coord.exportArtifact({
      measurementId: sweetCapture.measurementId,
      format: 'bundle_manifest',
    });
    assert.equal(exp.exported, true);
    assert.equal(exp.files?.length, 3);
    for (const f of exp.files!) {
      assert.equal(existsSync(f), true);
    }
    const txtContent = readFileSync(exp.files!.find((f) => f.endsWith('.txt'))!, 'utf8');
    assert.ok(txtContent.includes('\t'));

    // 10. R01-R04 iPhone LAN remote control lease, explicit renew, background pause & emergency stop
    snap = coord.grantRemoteControl({ deviceId: 'iphone-duo', deviceName: 'iPhone Duo', durationMinutes: 30 });
    assert.equal(snap.remoteControl.active, true);
    assert.equal(snap.remoteControl.keepScreenAwake, true);
    const gen1 = snap.remoteControl.generation;
    snap = coord.renewRemoteControl(gen1, 'iphone-duo');
    assert.equal(snap.remoteControl.generation, gen1 + 1);
    // Old generation MUST be rejected
    snap = coord.renewRemoteControl(gen1, 'iphone-duo');
    assert.equal(snap.lastError?.code, 'AUTH_EXPIRED');

    snap = await coord.stop({ reason: '紧急静音', onsiteConfirmedSilent: true });
    assert.equal(snap.sessionState, 'ended');
    assert.equal(snap.stopConfirmationStatus, 'onsite_confirmed');
  } finally {
    await coord.shutdown();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC01/AC02/AC03/AC04 security & volume safety gates: block no-mic/synthetic adoption, emergency stop preserves lower gain + pauses output, block cross-output/rate adoption, persist crash recovery backup', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'mousa-acoustics-safety-'));
  const mockBridge = makeMockAudioBridge();
  // Production defaults (allowSyntheticAdoptionForTests NOT set!)
  const coord = new AcousticsCoordinator({
    binaryPath: null,
    dataDirectory: tmpDir,
    logger: createLogger('error'),
    audioBridge: mockBridge.bridge,
  });

  try {
    let snap = coord.saveRoom({
      name: '安全测试听音室',
      dimensionsMeters: { length: 5.0, width: 4.0, height: 2.8 },
      chain: makeRoomChain(),
    });
    const roomId = snap.activeRoomId!;
    snap = coord.setPathConfig({
      roomId,
      inputDeviceUid: 'no-mic-connected-uid',
      inputStreamIndex: 0,
      inputPhysicalChannel: 0,
      inputType: 'mic',
      microphoneModel: 'APC460L',
      microphoneOrientation: 'free_field_0deg',
      phantom48vStatus: 'on',
      phantom48vSource: 'user_confirmed',
      outputPathKind: 'upnp_n200',
      outputZoneId: 'mousa-upnp:n200',
      sampleRateHz: 48000,
      referenceSpeaker: 'left',
    });

    // AC01-1: Without syntheticMode (no real hardware frames), feedback guard MUST fail closed
    snap = await coord.runFeedbackGuard({ directMonitorConfirmedOff: true, phantom48vConfirmed: true });
    assert.equal(snap.lastError?.code, 'REFERENCE_MISSING');
    assert.equal(snap.preflight, null);

    // Advance preflight via explicit synthetic test mode to test capture & adoption gates
    snap = await coord.runFeedbackGuard({ directMonitorConfirmedOff: true, phantom48vConfirmed: true, syntheticMode: 'clean' });
    assert.equal(snap.preflight?.feedbackGuardPassed, true);

    // AC01-2: Short level test without real frames MUST fail closed
    snap = coord.runShortLevelTest({ levelDbfs: -42, userConfirmedOnsite: true });
    assert.equal(snap.lastError?.code, 'REFERENCE_MISSING');
    snap = coord.runShortLevelTest({ levelDbfs: -42, userConfirmedOnsite: true, syntheticMode: 'clean' });
    assert.equal(snap.preflight?.passed, true);

    snap = coord.createPlan({
      template: 'single_point',
      purpose: 'room_correction',
      sweepTier: 'fast_4s',
      levelDbfs: -42,
    });
    const plan = snap.activePlan!;

    // AC01-3: Normal confirmPoint without real frames MUST NOT silently synthesize valid captures!
    snap = await coord.confirmPoint({
      planId: plan.planId,
      positionId: plan.positions[0]!.positionId,
      commandId: 'cmd-no-mic',
    });
    assert.equal(snap.lastError?.code, 'REFERENCE_MISSING');
    assert.equal(snap.captures.length, 0);

    // Explicitly synthetic capture produces isSynthetic=true record
    snap = await coord.confirmPoint({
      planId: plan.planId,
      positionId: plan.positions[0]!.positionId,
      commandId: 'cmd-synth',
      syntheticProfile: 'clean_peak_52hz',
    });
    assert.equal(snap.lastError, null);
    assert.equal(snap.captures.every((c) => c.isSynthetic === true), true);

    snap = coord.generateCandidate({ planId: plan.planId, strengthPercent: 60 });
    const cand = snap.candidates[0]!;

    // AC01-4: Normal startReverification without real frames MUST fail closed!
    snap = coord.startReverification({ candidateId: cand.candidateId, scope: 'sweet_spot' });
    assert.equal(snap.lastError?.code, 'REFERENCE_MISSING');
    assert.equal(snap.reverifications.length, 0);

    // AC01-5: Synthetic reverification MUST be rejected by adoptBinding in production defaults!
    snap = coord.startReverification({
      candidateId: cand.candidateId,
      scope: 'sweet_spot',
      syntheticProfile: 'matched_improvement',
    });
    const synthReport = snap.reverifications[0]!;
    assert.equal(synthReport.isSynthetic, true);
    snap = coord.adoptBinding({ reportId: synthReport.reportId, confirmBypassLegacyDsp: true });
    assert.equal(snap.lastError?.code, 'KEY_PEAK_FAILED');
    assert.equal(snap.bindings.length, 0);

    // AC02: Emergency stop while auditioning with lowered volume (-36 dB vs pre-audition 0 dB)
    // MUST send pause command AND preserve -36 dB (NEVER jump back up to 0 dB!)
    const cfgBeforeAud = mockBridge.getConfig();
    assert.equal(cfgBeforeAud.output.softwareVolumeDb, 0);
    snap = coord.startAudition({
      candidateId: cand.candidateId,
      sourceTrackId: 'trk-safety',
      sourceTrackTitle: 'Safety Check',
      startSec: 0,
      durationSec: 15,
      userConfirmedLevel: true,
    });
    assert.equal(snap.audition?.active, true);
    // Simulate user lowering volume during audition to -36 dB
    const lowered = structuredClone(mockBridge.getConfig());
    lowered.output.softwareVolumeDb = -36;
    mockBridge.bridge.restoreDspConfigSnapshot(lowered);

    const pausesBeforeStop = mockBridge.getPausedCount();
    snap = await coord.stop({ reason: '听感异常急停' });
    assert.equal(mockBridge.getPausedCount(), pausesBeforeStop + 1, 'stop() MUST actively pause output');
    assert.equal(snap.stopConfirmationStatus, 'renderer_reported');
    assert.equal(mockBridge.getConfig().output.softwareVolumeDb, -36, 'stop() MUST NEVER jump volume back to 0 dB');
    assert.equal(mockBridge.getConfig().roomCorrection, undefined, 'temporary audition overlay MUST be cleared');

    // AC04: Crash mid-audition -> vault persisted preAuditionDspBackup -> fresh coordinator restores on boot!
    snap = coord.startAudition({
      candidateId: cand.candidateId,
      sourceTrackId: 'trk-crash',
      sourceTrackTitle: 'Crash Recovery',
      startSec: 0,
      durationSec: 15,
      userConfirmedLevel: true,
    });
    assert.equal(mockBridge.getConfig().roomCorrection?.mode, 'temporary_audition');
    assert.ok(coord.vault.getState().preAuditionDspBackup);

    const coordAfterRestart = new AcousticsCoordinator({
      binaryPath: null,
      dataDirectory: tmpDir,
      logger: createLogger('error'),
      audioBridge: mockBridge.bridge,
      allowSyntheticAdoptionForTests: true,
    });
    assert.equal(mockBridge.getConfig().roomCorrection, undefined, 'restart MUST strip leaked temporary_audition DSP');
    assert.equal(coordAfterRestart.vault.getState().preAuditionDspBackup, null);

    // AC03: Switching output device / sample rate (48kHz -> 96kHz DAC) MUST reject old 48kHz report adoption!
    snap = coordAfterRestart.setPathConfig({
      roomId,
      inputDeviceUid: 'no-mic-connected-uid',
      inputStreamIndex: 0,
      inputPhysicalChannel: 0,
      inputType: 'mic',
      microphoneModel: 'APC460L',
      microphoneOrientation: 'free_field_0deg',
      phantom48vStatus: 'on',
      phantom48vSource: 'user_confirmed',
      outputPathKind: 'coreaudio_duplex',
      outputZoneId: 'mousa-dac:rme-adi2',
      sampleRateHz: 96000,
      referenceSpeaker: 'left',
    });
    snap = coordAfterRestart.adoptBinding({ reportId: synthReport.reportId, confirmBypassLegacyDsp: true });
    assert.equal(snap.lastError?.code, 'CANDIDATE_MISMATCH');
    assert.equal(snap.bindings.length, 0);

    await coordAfterRestart.shutdown();
  } finally {
    await coord.shutdown();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
