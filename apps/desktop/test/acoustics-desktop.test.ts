import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ACOUSTICS_CONTRACT_VERSION,
  type AcousticsSnapshot,
} from '@music-bridge/contracts';
import { installAcousticsHandlers } from '../src/main/acoustics-ipc.js';
import { resolveDesktopAcousticsEngineBinaryPath } from '../src/main/audio-engine-binary.js';
import { shouldRefreshTrayForCoreEvent } from '../src/main/core-supervisor.js';
import {
  createMobileAcousticsBackend,
  isMobileAcousticsRequest,
  isStrictLanClientIp,
} from '../src/main/mobile-acoustics-backend.js';
import { createAcousticsClient } from '../src/preload/acoustics-client.js';

function fakeAcousticsSnapshot(overrides: Partial<AcousticsSnapshot> = {}): AcousticsSnapshot {
  return {
    contractVersion: ACOUSTICS_CONTRACT_VERSION,
    engineAvailable: true,
    engineVersion: '1.0.0',
    sessionId: 'sess-1',
    sessionRevision: 1,
    sessionState: 'awaiting_confirm',
    activeRoomId: 'room-1',
    rooms: [
      {
        contractVersion: ACOUSTICS_CONTRACT_VERSION,
        roomId: 'room-1',
        roomVersion: 1,
        name: '主听音室',
        dimensionsMeters: { length: 5.2, width: 4.0, height: 2.8 },
        openAreaNote: '',
        chain: {
          outputDeviceLabel: 'Aurender N200',
          outputSource: 'user_confirmed',
          dacLabel: 'RME ADI-2/4 Pro SE',
          dacDspNote: 'bypassed',
          dacSource: 'user_confirmed',
          preampLabel: 'ARC LS28',
          preampKnobPosition: '10:00',
          preampSource: 'user_confirmed',
          powerAmpLabel: 'McIntosh MC312',
          speakersLabel: 'Spendor Classic 100',
          relModel: 'REL T/9x',
          relState: 'on',
          relSource: 'user_confirmed',
          externalProcessorNote: 'APC460L bypassed',
        },
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
      },
    ],
    inputDevices: [],
    calibrations: [],
    activePath: null,
    preflight: null,
    activePlan: {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      planId: 'plan-1',
      planVersion: 1,
      roomId: 'room-1',
      pathDigest: 'path-1',
      template: 'five_point_default',
      purpose: 'room_correction',
      sweepTier: 'balanced_6s',
      levelDbfs: -30,
      targetCandidateId: null,
      reverifyScope: null,
      positions: [
        {
          positionId: 'pos-holdout',
          label: '右后 30cm',
          orderIndex: 0,
          role: 'holdout',
          xCm: 25,
          yCm: -20,
          zCm: 0,
          coordSource: 'user_confirmed',
          sealed: true,
          unsealedAt: null,
          repositioned: false,
          standMarkerNote: '',
          items: [
            {
              itemId: 'item-1',
              sequenceIndex: 0,
              positionId: 'pos-holdout',
              channel: 'left',
              referenceSpeaker: 'left',
              sweepTier: 'balanced_6s',
              levelDbfs: -30,
              isRepeatCheck: false,
              status: 'pending',
              captureId: null,
              errorCode: null,
            },
          ],
        },
        {
          positionId: 'pos-sweet',
          label: '主听音位（压轴留架）',
          orderIndex: 1,
          role: 'sweet_spot',
          xCm: 0,
          yCm: 0,
          zCm: 0,
          coordSource: 'user_confirmed',
          sealed: false,
          unsealedAt: null,
          repositioned: false,
          standMarkerNote: '',
          items: [
            {
              itemId: 'item-2',
              sequenceIndex: 0,
              positionId: 'pos-sweet',
              channel: 'left',
              referenceSpeaker: 'left',
              sweepTier: 'balanced_6s',
              levelDbfs: -30,
              isRepeatCheck: false,
              status: 'pending',
              captureId: null,
              errorCode: null,
            },
          ],
        },
      ],
      createdAt: '2026-12-09T00:00:00.000Z',
    },
    activePermit: null,
    captures: [],
    analyses: [],
    candidates: [],
    audition: null,
    reverifications: [],
    bindings: [],
    remoteControl: {
      active: true,
      authorizedDeviceId: 'iphone-authorized',
      authorizedDeviceName: 'iPhone 16 Pro',
      generation: 1,
      expiresAtIso: new Date(Date.now() + 30 * 60_000).toISOString(),
      remainingSec: 1800,
      challengeNonce: 'nonce-12345',
      keepScreenAwake: true,
      lastAckAtIso: null,
      shortDisconnectActive: false,
    },
    lastError: null,
    stopConfirmationStatus: 'idle',
    ...overrides,
  };
}

test('installAcousticsHandlers registers all 29 channels, validates payloads, imports Chinese .cal, and guards mic permission', async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'mousa-acoustics-ipc-'));
  const calPath = path.join(tempRoot, 'SineMedia_P30_MIC_CAL1.0.txt');
  const badExtPath = path.join(tempRoot, 'script.sh');
  await writeFile(calPath, '频率(Hz)\t自由场曲线（dB）\r\n25.12\t0.00\r\n1000.00\t0.00\r\n19952.62\t-2.15\r\n', 'utf8');
  await writeFile(badExtPath, '#!/bin/sh\n', 'utf8');
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const coreCalls: Array<[string, unknown, boolean]> = [];
  let pickedCalFiles: string[] = [calPath];
  let calCanceled = false;
  let micStatus: 'granted' | 'denied' = 'granted';
  let micChecks = 0;

  installAcousticsHandlers({
    handle: (ch, fn) => { handlers.set(ch, fn); },
    invokeCore: async (_ev, action) => action(),
    requireTrusted: () => ({}),
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); },
    supervisor: {
      request: async (command, payload) => {
        coreCalls.push([command, payload, false]);
        return fakeAcousticsSnapshot() as never;
      },
      requestInternal: async (command, payload) => {
        coreCalls.push([command, payload, true]);
        if (command === 'acoustics.exportArtifactFromMain') {
          return { exported: true, files: ['fr.txt'], manifestSha256: 'a'.repeat(64) } as never;
        }
        return fakeAcousticsSnapshot() as never;
      },
    },
    pickCalibrationDialog: async () => ({ canceled: calCanceled, filePaths: pickedCalFiles }),
    pickExportDirectoryDialog: async () => ({ canceled: false, filePaths: [tempRoot] }),
    ensureMicrophoneAccess: async () => {
      micChecks += 1;
      return micStatus;
    },
  });

  assert.equal(handlers.size, 29);

  // Refresh input devices invokes macOS mic permission check on demand (§3.2)
  await handlers.get('acoustics:refresh-input-devices')!({});
  assert.equal(micChecks, 1);
  assert.equal(coreCalls.at(-1)?.[0], 'acoustics.refreshInputDevices');

  // Denied mic blocks live Feedback Guard, while syntheticMode bypasses hardware mic check
  micStatus = 'denied';
  await assert.rejects(
    async () =>
      handlers.get('acoustics:run-feedback-guard')!({}, {
        directMonitorConfirmedOff: true,
        phantom48vConfirmed: true,
      }),
    /麦克风权限/,
  );
  await handlers.get('acoustics:run-feedback-guard')!({}, {
    directMonitorConfirmedOff: true,
    phantom48vConfirmed: true,
    syntheticMode: 'clean',
  });
  assert.equal(coreCalls.at(-1)?.[0], 'acoustics.runFeedbackGuard');
  micStatus = 'granted';

  // Invalid level step rejected
  await assert.rejects(
    async () => handlers.get('acoustics:select-level-step')!({}, -3),
    /电平档位无效/,
  );

  // Valid Chinese APC460L .cal file imported via internal command
  const imported = (await handlers.get('acoustics:pick-calibration-file')!({})) as {
    imported: boolean;
    cancelled?: boolean;
  };
  assert.equal(imported.imported, true);
  const internalCalCall = coreCalls.at(-1)!;
  assert.equal(internalCalCall[0], 'acoustics.importCalibrationFromMain');
  assert.equal(internalCalCall[2], true);
  const calPayload = internalCalCall[1] as { displayName: string; rawText: string };
  assert.equal(calPayload.displayName, 'SineMedia_P30_MIC_CAL1.0.txt');
  assert.ok(calPayload.rawText.includes('自由场曲线'));

  // Non-cal extension rejected
  pickedCalFiles = [badExtPath];
  await assert.rejects(
    async () => handlers.get('acoustics:pick-calibration-file')!({}),
    /\.cal/,
  );

  // Cancel returns cleanly
  calCanceled = true;
  const cancelledRes = (await handlers.get('acoustics:pick-calibration-file')!({})) as {
    imported: boolean;
    cancelled?: boolean;
  };
  assert.deepEqual(cancelledRes, { imported: false, cancelled: true });

  // Export routes through Main directory picker internal command
  const exported = (await handlers.get('acoustics:export-artifact')!({}, 'meas-1', 'wav_ir')) as {
    exported: boolean;
  };
  assert.equal(exported.exported, true);
  assert.equal(coreCalls.at(-1)?.[0], 'acoustics.exportArtifactFromMain');
  assert.equal(coreCalls.at(-1)?.[2], true);
});

test('createAcousticsClient validates client arguments and maps IPC channels', async () => {
  const calls: Array<[string, unknown[]]> = [];
  const client = createAcousticsClient(async (channel, ...args) => {
    calls.push([channel, args]);
    return fakeAcousticsSnapshot();
  });

  await client.getAcousticsSnapshot();
  await client.selectAcousticsLevelStep(-30);
  await client.stopAcoustics({ reason: 'test' });
  await client.exportAcousticsArtifact('meas-1', 'txt');

  assert.deepEqual(
    calls.map(([ch]) => ch),
    [
      'acoustics:get-state',
      'acoustics:select-level-step',
      'acoustics:stop',
      'acoustics:export-artifact',
    ],
  );
  assert.throws(() => client.selectAcousticsLevelStep(-1 as never), /电平档位无效/);
  assert.throws(() => client.exportAcousticsArtifact('', 'txt'), /导出参数无效/);
});

test('shouldRefreshTrayForCoreEvent ignores acoustics.changed events', () => {
  assert.equal(
    shouldRefreshTrayForCoreEvent({
      version: 1,
      event: 'acoustics.changed',
      payload: { state: fakeAcousticsSnapshot() },
    }),
    false,
  );
});

test('Mobile Acoustics LAN Backend enforces RFC1918 LAN boundary (§9.3), hides sealed holdout, and keeps stop highest priority', async () => {
  assert.equal(isStrictLanClientIp('192.168.1.42'), true);
  assert.equal(isStrictLanClientIp('10.0.0.5'), true);
  assert.equal(isStrictLanClientIp('172.16.1.9'), true);
  assert.equal(isStrictLanClientIp('100.80.12.5'), false); // Tailscale CGNAT rejected!
  assert.equal(isStrictLanClientIp('8.8.8.8'), false);

  assert.equal(isMobileAcousticsRequest('GET', '/mobile/v1/acoustics/state'), true);
  assert.equal(isMobileAcousticsRequest('POST', '/mobile/v1/acoustics/confirm-point'), true);
  assert.equal(isMobileAcousticsRequest('POST', '/mobile/v1/acoustics/adopt'), false); // Mac-only!

  const calls: string[] = [];
  let activeDeviceId = 'iphone-authorized';
  const backend = createMobileAcousticsBackend({
    auth: {
      authenticate: async () =>
        ({
          serverId: 'srv-1',
          deviceId: activeDeviceId,
          datasetId: 'ds-1',
          accountDomain: 'local',
          deviceEpoch: 1,
          generation: 1,
          accessTokenHash: 'hash',
          accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }) as never,
    } as never,
    port: {
      getSnapshot: async () => fakeAcousticsSnapshot(),
      remoteChallengeAck: async () => {
        calls.push('ack');
        return fakeAcousticsSnapshot();
      },
      confirmPoint: async () => {
        calls.push('confirmPoint');
        return fakeAcousticsSnapshot();
      },
      stop: async () => {
        calls.push('stop');
        return fakeAcousticsSnapshot({ sessionState: 'ended' });
      },
      switchAuditionArm: async () => {
        calls.push('switchAuditionArm');
        return fakeAcousticsSnapshot();
      },
      recordAuditionPreference: async () => {
        calls.push('recordAuditionPreference');
        return fakeAcousticsSnapshot();
      },
      startReverification: async () => {
        calls.push('startReverification');
        return fakeAcousticsSnapshot();
      },
      renewRemoteControl: async () => {
        calls.push('renewRemoteControl');
        return fakeAcousticsSnapshot();
      },
    },
    assertCurrent: () => {},
  });

  const controller = new AbortController();

  // 1. GET state over LAN sanitizes sealed holdout role so phone cannot see which point is sealed!
  const getRes = await backend.dispatch({
    method: 'GET',
    path: '/mobile/v1/acoustics/state',
    query: [],
    headers: [],
    body: new Uint8Array(),
    remoteAddress: '192.168.1.42',
    accessToken: 'tok-1',
    signal: controller.signal,
  });
  assert.equal(getRes.status, 200);
  const stateJson = JSON.parse(new TextDecoder().decode(getRes.body)) as {
    isAuthorizedController: boolean;
    lanControlAllowed: boolean;
    activePlan: { positions: Array<{ role: string }> };
  };
  assert.equal(stateJson.isAuthorizedController, true);
  assert.equal(stateJson.lanControlAllowed, true);
  assert.equal(stateJson.activePlan.positions[0]!.role, 'listening_point');

  // 2. Tailscale IP (100.80.12.5) is REJECTED for active sound control (confirm-point -> 403)
  const tsConfirm = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/acoustics/confirm-point',
    query: [],
    headers: [],
    body: new TextEncoder().encode(
      JSON.stringify({ planId: 'plan-1', positionId: 'pos-sweet', commandId: 'cmd-1', challengeNonce: 'nonce-12345' }),
    ),
    remoteAddress: '100.80.12.5',
    accessToken: 'tok-1',
    signal: controller.signal,
  });
  assert.equal(tsConfirm.status, 403);

  // 3. Emergency STOP is ALWAYS allowed even over Tailscale or unauthorized device!
  activeDeviceId = 'iphone-other';
  const tsStop = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/acoustics/stop',
    query: [],
    headers: [],
    body: new TextEncoder().encode(JSON.stringify({ reason: 'emergency' })),
    remoteAddress: '100.80.12.5',
    accessToken: 'tok-other',
    signal: controller.signal,
  });
  assert.equal(tsStop.status, 200);
  assert.equal(calls.at(-1), 'stop');

  // 4. Unauthorized device on LAN is rejected for confirm-point (403)
  const unauthConfirm = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/acoustics/confirm-point',
    query: [],
    headers: [],
    body: new TextEncoder().encode(
      JSON.stringify({ planId: 'plan-1', positionId: 'pos-sweet', commandId: 'cmd-2', challengeNonce: 'nonce-12345' }),
    ),
    remoteAddress: '192.168.1.43',
    accessToken: 'tok-other',
    signal: controller.signal,
  });
  assert.equal(unauthConfirm.status, 403);

  // 5. Authorized device on LAN succeeds for confirm-point & renew
  activeDeviceId = 'iphone-authorized';
  const okConfirm = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/acoustics/confirm-point',
    query: [],
    headers: [],
    body: new TextEncoder().encode(
      JSON.stringify({ planId: 'plan-1', positionId: 'pos-sweet', commandId: 'cmd-3', challengeNonce: 'nonce-12345' }),
    ),
    remoteAddress: '192.168.1.42',
    accessToken: 'tok-1',
    signal: controller.signal,
  });
  assert.equal(okConfirm.status, 200);
  assert.equal(calls.at(-1), 'confirmPoint');

  const okRenew = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/acoustics/renew',
    query: [],
    headers: [],
    body: new TextEncoder().encode(JSON.stringify({ generation: 1 })),
    remoteAddress: '192.168.1.42',
    accessToken: 'tok-1',
    signal: controller.signal,
  });
  assert.equal(okRenew.status, 200);
  assert.equal(calls.at(-1), 'renewRemoteControl');
});

test('resolveDesktopAcousticsEngineBinaryPath locates SHA-256 verified binary in dev repo', () => {
  const resolved = resolveDesktopAcousticsEngineBinaryPath({ packaged: false });
  assert.ok(resolved, 'expected built mousa-acoustics-engine binary in apps/desktop/native/acoustics-engine/darwin-arm64');
  assert.ok(resolved.endsWith('mousa-acoustics-engine'));
});
