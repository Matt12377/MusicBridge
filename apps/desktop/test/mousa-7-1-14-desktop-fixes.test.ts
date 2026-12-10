import assert from 'node:assert/strict';
import test from 'node:test';
import type { PlaybackSnapshot, AcousticsSnapshot } from '@music-bridge/contracts';
import { createMobileRoonRemoteBackend } from '../src/main/mobile-roon-remote-backend.js';
import { createMobileAcousticsBackend } from '../src/main/mobile-acoustics-backend.js';
import { useSmartPlaylist } from '../src/renderer/src/composables/useSmartPlaylist.js';

function makeAuthStub() {
  return {
    async authenticate() {
      return {
        serverId: 'srv-1',
        datasetId: 'ds-1',
        deviceId: 'iphone-duo',
        accountDomain: 'local-only',
        deviceEpoch: 1,
        generation: 1,
        accessTokenHash: '0'.repeat(64),
        accessExpiresAt: '2099-01-01T00:00:00.000Z',
      };
    },
  } as any;
}

test('F04: useSmartPlaylist invalidates in-flight smart query when switching to a regular search', async () => {
  let resolveSmart!: (val: any) => void;
  const origWindow = (globalThis as any).window;
  (globalThis as any).window = {
    musicBridgeEngines: {
      generateSmartPlaylistDraft: () =>
        new Promise((resolve) => {
          resolveSmart = resolve;
        }),
    },
  };

  try {
    const sp = useSmartPlaylist();
    // 1. Start slow smart playlist query
    const p1 = sp.generateForQuery('深夜爵士歌单');
    assert.equal(sp.loading.value, true);

    // 2. Immediately switch to regular non-smart query before p1 resolves
    await sp.generateForQuery('北极星');
    assert.equal(sp.draft.value, null);
    assert.equal(sp.loading.value, false);
    assert.equal(sp.lastQuery.value, '北极星');

    // 3. Stale smart playlist response arrives late -> MUST be discarded!
    resolveSmart({
      intent: { rawQuery: '深夜爵士歌单', isSmartPlaylistIntent: true, suggestedTitle: '深夜爵士' },
      tracks: [{ trackId: 't-jazz-1', title: 'Blue in Green' }],
    });
    await p1;

    assert.equal(sp.draft.value, null, 'Late smart playlist reply MUST NOT resurrect over regular search (F04)');
    assert.equal(sp.selectedIds.value.size, 0);
  } finally {
    (globalThis as any).window = origWindow;
  }
});

test('F06: Mobile Roon remote next/previous on empty idle queue returns ok=false instead of fake switched message', async () => {
  const emptyIdleState: PlaybackSnapshot = {
    state: 'idle',
    queue: { items: [], index: -1, hasNext: false, hasPrevious: false },
    positionMs: 0,
    canNext: false,
    canPrevious: false,
    canStop: false,
    canPause: false,
    canResume: false,
  };
  let nextCalled = 0;
  const backend = createMobileRoonRemoteBackend({
    auth: makeAuthStub(),
    assertCurrent: () => undefined,
    port: {
      listZones: async () => ({ zones: [] }),
      selectZone: async () => undefined,
      getVolume: async () => null,
      setVolume: async () => undefined,
      getPlaybackState: async () => emptyIdleState,
      pause: async () => undefined,
      resume: async () => undefined,
      next: async () => { nextCalled += 1; },
      previous: async () => undefined,
      stop: async () => undefined,
      playNeteaseTrack: async () => undefined,
      playLocalTrack: async () => ({ ok: true, message: 'ok' }),
    },
  });

  const res = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/roon/control',
    query: [],
    headers: [],
    body: new TextEncoder().encode(JSON.stringify({ action: 'next' })),
    accessToken: 'tok-valid',
    signal: new AbortController().signal,
  });

  assert.equal(res.status, 200);
  const body = JSON.parse(new TextDecoder().decode(res.body));
  assert.equal(body.ok, false, 'Empty idle queue MUST NOT report ok=true on next (F06)');
  assert.match(body.message, /为空|没有/u);
  assert.equal(nextCalled, 0);
});

test('MB01: Mobile acoustics confirmPoint returns 409 + ok=false when coordinator rejects with RECORDING_LOCKED', async () => {
  const lockedSnapshot = {
    contractVersion: 1,
    engineAvailable: true,
    sessionId: 'sess-1',
    sessionRevision: 3,
    sessionState: 'awaiting_confirm',
    inputDevices: [],
    activeRoomId: 'room-1',
    rooms: [],
    calibrations: [],
    activePath: null,
    preflight: null,
    activePlan: null,
    activePermit: null,
    captures: [],
    analyses: [],
    candidates: [],
    audition: null,
    reverifications: [],
    bindings: [],
    remoteControl: {
      active: true,
      authorizedDeviceId: 'iphone-duo',
      authorizedDeviceName: 'iPhone Duo',
      generation: 1,
      expiresAtIso: '2099-01-01T00:00:00.000Z',
      remainingSec: 1800,
      challengeNonce: 'nonce-1234',
      keepScreenAwake: true,
      lastAckAtIso: null,
      shortDisconnectActive: false,
    },
    lastError: {
      code: 'RECORDING_LOCKED',
      message: '磁带录音正在占用硬件设备，拒绝启动测点发声。',
      affectedScope: 'capture',
      preservedItemIds: [],
      requiresOnsiteConfirm: false,
      allowedNextActions: [],
    },
    stopConfirmationStatus: 'idle',
  } as unknown as AcousticsSnapshot;

  const backend = createMobileAcousticsBackend({
    auth: makeAuthStub(),
    assertCurrent: () => undefined,
    port: {
      getSnapshot: async () => ({ ...lockedSnapshot, lastError: null }),
      confirmPoint: async () => lockedSnapshot,
      stop: async () => ({ ...lockedSnapshot, lastError: null }),
      switchAuditionArm: async () => lockedSnapshot,
      recordAuditionPreference: async () => lockedSnapshot,
      startReverification: async () => lockedSnapshot,
      renewRemoteControl: async () => lockedSnapshot,
      remoteChallengeAck: async () => lockedSnapshot,
    },
  });

  const res = await backend.dispatch({
    method: 'POST',
    path: '/mobile/v1/acoustics/confirm-point',
    query: [],
    headers: [],
    remoteAddress: '192.168.1.50',
    body: new TextEncoder().encode(JSON.stringify({
      planId: 'plan-1',
      positionId: 'pos-1',
      commandId: 'cmd-1',
      challengeNonce: 'nonce-1234',
    })),
    accessToken: 'tok-valid',
    signal: new AbortController().signal,
  });

  assert.equal(res.status, 409, 'Rejected confirmPoint MUST NOT return HTTP 200 (MB01)');
  const body = JSON.parse(new TextDecoder().decode(res.body));
  assert.equal(body.ok, false);
  assert.equal(body.code, 'RECORDING_LOCKED');
  assert.doesNotMatch(body.message, /已完成本测点扫频采集/u);
});
