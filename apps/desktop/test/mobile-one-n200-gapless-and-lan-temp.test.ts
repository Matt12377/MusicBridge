import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { MobileOneQueueEntry, PlaybackSnapshot } from '@music-bridge/contracts';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { UpnpMediaServer } from '../../../packages/bridge-core/src/upnp/upnp-media-server.js';
import { OneQueuePlaybackBridge, type OneQueuePlaybackDriver } from '../src/main/mobile-one-queue-bridge.js';
import { isPrivateOrLoopbackIpv4, OneTempRelaySourceServer } from '../src/main/mobile-one-temp-source.js';

function makeQueueEntry(idx: number, overrides?: Partial<MobileOneQueueEntry>): MobileOneQueueEntry {
  return {
    entryId: `qe-${idx}`,
    orderIndex: idx - 1,
    roundIndex: idx - 1,
    trackId: `local:uuid-${idx}`,
    source: 'local',
    recordingId: `rec-${idx}`,
    versionId: `lv:v-${idx}`,
    contentRevision: `lc:c-${idx}`,
    title: `Synthetic Track ${idx}`,
    artist: 'Synthetic Artist',
    album: 'Synthetic Album',
    durationMs: 180_000,
    ...overrides,
  };
}

function makeSnapshot(trackId: string | null, state: PlaybackSnapshot['state'], positionMs = 0): PlaybackSnapshot {
  return {
    state,
    selectedZoneId: 'upnp:synthetic-n200',
    positionMs,
    queue: { items: [], index: 0, hasNext: false, hasPrevious: false },
    currentTrack: trackId
      ? {
          id: trackId,
          title: `Track ${trackId}`,
          artists: ['Synthetic Artist'],
          album: 'Synthetic Album',
          durationMs: 180_000,
        }
      : undefined,
  } as unknown as PlaybackSnapshot;
}

test('OneQueuePlaybackBridge: UPnP SetNextAVTransportURI gapless pre-staging, seamless advance, edit invalidation & detach protection', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-one-gapless-bridge-'));
  const store = new OneSyncStore(path.join(dir, 'one.sqlite'));
  try {
    const scope = { datasetId: 'ds-gapless', memberId: 'owner', deviceId: 'dev-706', deviceEpoch: 1 };
    store.mutateQueue(scope, {
      action: 'replace_all',
      entries: [makeQueueEntry(1), makeQueueEntry(2), makeQueueEntry(3)],
      currentEntryId: 'qe-1',
      positionMs: 0,
      repeatMode: 'off',
      shuffleMode: 'off',
    });

    const playedLocal: string[] = [];
    const stagedLocal: string[] = [];
    let clearStagedCalls = 0;
    let versionOverrideForUuid3: string | undefined;

    const driver: OneQueuePlaybackDriver = {
      async getPlaybackState() {
        return makeSnapshot('uuid-1', 'playing', 0);
      },
      async playLocalTrack(uuid) {
        playedLocal.push(uuid);
        return { ok: true };
      },
      async stageNextLocalTrack(uuid) {
        stagedLocal.push(uuid);
        return { ok: true };
      },
      async clearStagedNext() {
        clearStagedCalls += 1;
      },
      async playNeteaseTrack() {},
      async seek() {},
      async pause() {},
      async resolveEntryTrack(_ds, entry) {
        const uuid = entry.trackId.replace(/^local:/u, '');
        return {
          source: 'local',
          localTrackUuid: uuid,
          playbackTrackId: uuid,
          resolvedVersionId: uuid === 'uuid-3' && versionOverrideForUuid3 ? versionOverrideForUuid3 : entry.versionId,
          resolvedContentRevision: entry.contentRevision,
        };
      },
    };

    const bridge = new OneQueuePlaybackBridge(store, driver, { progressSyncDeltaMs: 1_000 });
    const headBefore = store.getQueueHead(scope.datasetId, scope.memberId);

    // 1. Explicit attach plays uuid-1 and immediately pre-stages uuid-2
    const attached = await bridge.attachAndPlay({
      datasetId: scope.datasetId,
      memberId: scope.memberId,
    });
    assert.equal(attached.ok, true);
    assert.deepEqual(playedLocal, ['uuid-1']);
    assert.deepEqual(stagedLocal, ['uuid-2']);
    assert.equal(attached.status.stagedNextEntryId, 'qe-2');
    assert.equal(attached.status.stagedNextTrackId, 'local:uuid-2');

    // 2. Seamless UPnP/CoreAudio gapless transition A -> B promotes qe-2 WITHOUT detaching or mutating entriesRevision!
    bridge.observePlaybackSnapshot(makeSnapshot('uuid-2', 'playing', 250));
    await new Promise((r) => setTimeout(r, 25));
    const afterHandover = bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId });
    assert.equal(afterHandover.attached, true);
    assert.equal(afterHandover.activeEntryId, 'qe-2');
    assert.equal(afterHandover.activeIndex, 1);
    assert.equal(afterHandover.stagedNextEntryId, 'qe-3');
    assert.deepEqual(stagedLocal, ['uuid-2', 'uuid-3']);
    const headAfterHandover = store.getQueueHead(scope.datasetId, scope.memberId);
    assert.equal(headAfterHandover.currentEntryId, 'qe-2');
    assert.equal(headAfterHandover.entriesRevision, headBefore.entriesRevision);

    // 3. Shared queue edit (706 switches repeatMode to 'one') immediately clears staged next!
    store.mutateQueue(scope, { action: 'set_modes', repeatMode: 'one' });
    bridge.observePlaybackProgress(5_000);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(clearStagedCalls, 1);
    assert.equal(bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId }).stagedNextEntryId, null);

    // 4. Switching repeatMode back to 'all' re-stages uuid-3; version mismatch refuses pre-staging!
    versionOverrideForUuid3 = 'lv:WRONG-VERSION';
    store.mutateQueue(scope, { action: 'set_modes', repeatMode: 'all' });
    bridge.observePlaybackProgress(10_000);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId }).stagedNextEntryId, null);

    // Restore matching version and edit entries -> re-stages cleanly
    versionOverrideForUuid3 = undefined;
    store.mutateQueue(scope, {
      action: 'replace_all',
      entries: [makeQueueEntry(2), makeQueueEntry(3)],
      currentEntryId: 'qe-2',
      positionMs: 10_000,
      repeatMode: 'all',
      shuffleMode: 'off',
    });
    bridge.observePlaybackProgress(12_000);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId }).stagedNextEntryId, 'qe-3');

    // 5. Seamless transition to last track in repeatMode='all' wraps around and pre-stages qe-2!
    bridge.observePlaybackSnapshot(makeSnapshot('uuid-3', 'playing', 100));
    await new Promise((r) => setTimeout(r, 25));
    const wrapped = bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId });
    assert.equal(wrapped.activeEntryId, 'qe-3');
    assert.equal(wrapped.stagedNextEntryId, 'qe-2');

    // 6. Explicit detach (return_to_headphones / user detach) MUST call clearStagedNext()
    const clearBeforeDetach = clearStagedCalls;
    await bridge.detach({ positionMs: 15_000 });
    assert.equal(clearStagedCalls, clearBeforeDetach + 1);
    assert.equal(bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId }).stagedNextEntryId, null);

    // 7. External Mac / legacy iPhone takeover detaches WITHOUT clobbering external queue!
    await bridge.attachAndPlay({ datasetId: scope.datasetId, memberId: scope.memberId, entryId: 'qe-2' });
    const clearBeforeTakeover = clearStagedCalls;
    bridge.observePlaybackSnapshot(makeSnapshot('external-iphone-track', 'playing', 0));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId }).attached, false);
    assert.equal(clearStagedCalls, clearBeforeTakeover);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OneQueuePlaybackBridge: in-flight slow stageNextLocalTrack is calm under rapid progress ticks and serializes mid-flight queue edits cleanly', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-one-gapless-race-'));
  const store = new OneSyncStore(path.join(dir, 'one.sqlite'));
  try {
    const scope = { datasetId: 'ds-race', memberId: 'owner', deviceId: 'dev-706', deviceEpoch: 1 };
    store.mutateQueue(scope, {
      action: 'replace_all',
      entries: [makeQueueEntry(1), makeQueueEntry(2), makeQueueEntry(3)],
      currentEntryId: 'qe-1',
      positionMs: 0,
      repeatMode: 'off',
      shuffleMode: 'off',
    });

    const ops: string[] = [];
    let currentDriverStaged: string | null = null;
    const driver: OneQueuePlaybackDriver = {
      async getPlaybackState() {
        return makeSnapshot('uuid-1', 'playing', 0);
      },
      async playLocalTrack() {
        return { ok: true };
      },
      async stageNextLocalTrack(uuid) {
        ops.push(`stage-start:${uuid}`);
        await new Promise((r) => setTimeout(r, 40));
        currentDriverStaged = uuid;
        ops.push(`stage-done:${uuid}`);
        return { ok: true };
      },
      async clearStagedNext() {
        ops.push('clear-start');
        await new Promise((r) => setTimeout(r, 15));
        currentDriverStaged = null;
        ops.push('clear-done');
      },
      async playNeteaseTrack() {},
      async seek() {},
      async pause() {},
    };

    const bridge = new OneQueuePlaybackBridge(store, driver, { progressSyncDeltaMs: 1_000 });

    // 1. Start attachAndPlay while stageNextLocalTrack takes 40ms, then hammer rapid progress/snapshot ticks
    const attachPromise = bridge.attachAndPlay({ datasetId: scope.datasetId, memberId: scope.memberId });
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 1; i <= 8; i++) {
      bridge.observePlaybackProgress(i * 200);
      bridge.observePlaybackSnapshot(makeSnapshot('uuid-1', 'playing', i * 200));
    }
    const res = await attachPromise;
    assert.equal(res.ok, true);
    assert.equal(res.status.stagedNextEntryId, 'qe-2');
    assert.equal(currentDriverStaged, 'uuid-2');
    // Must NEVER cancel, restart, or call clearStagedNext during calm progress ticks!
    assert.deepEqual(ops, ['stage-start:uuid-2', 'stage-done:uuid-2']);

    // 2. Seamless handover A -> B triggers async 40ms stage of uuid-3; mid-flight queue reorder swaps next to uuid-4!
    ops.length = 0;
    bridge.observePlaybackSnapshot(makeSnapshot('uuid-2', 'playing', 100));
    await new Promise((r) => setTimeout(r, 10));
    // Rapid progress ticks while staging uuid-3 must not cancel
    bridge.observePlaybackProgress(500);
    bridge.observePlaybackProgress(900);

    // Now genuinely mutate queue mid-flight so next entry after qe-2 becomes qe-4
    store.mutateQueue(scope, {
      action: 'replace_all',
      entries: [makeQueueEntry(2), makeQueueEntry(4)],
      currentEntryId: 'qe-2',
      positionMs: 1_000,
      repeatMode: 'off',
      shuffleMode: 'off',
    });
    bridge.observePlaybackProgress(1_200);

    // Wait for serialized stageTail to settle
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(bridge.getStatus({ datasetId: scope.datasetId, memberId: scope.memberId }).stagedNextEntryId, 'qe-4');
    // Crucial: stale clear from uuid-3 MUST run strictly BEFORE uuid-4's stage, never wiping currentDriverStaged!
    assert.equal(currentDriverStaged, 'uuid-4');
    assert.deepEqual(ops, [
      'stage-start:uuid-3',
      'stage-done:uuid-3',
      'clear-start',
      'clear-done',
      'stage-start:uuid-4',
      'stage-done:uuid-4',
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OneTempRelaySourceServer: bind-address & peer-IP guards + end-to-end UpnpMediaServer passthrough proof', async () => {
  // 1. Strict private/loopback IPv4 bind validation (NEVER 0.0.0.0, ::, or public IPs!)
  assert.equal(isPrivateOrLoopbackIpv4('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackIpv4('192.168.1.10'), true);
  assert.equal(isPrivateOrLoopbackIpv4('10.0.0.12'), true);
  assert.equal(isPrivateOrLoopbackIpv4('172.16.4.2'), true);
  assert.equal(isPrivateOrLoopbackIpv4('0.0.0.0'), false);
  assert.equal(isPrivateOrLoopbackIpv4('::'), false);
  assert.equal(isPrivateOrLoopbackIpv4('8.8.8.8'), false);
  assert.equal(isPrivateOrLoopbackIpv4('169.254.1.1'), false);
  assert.throws(() => new OneTempRelaySourceServer({ host: '0.0.0.0' }));
  assert.throws(() => new OneTempRelaySourceServer({ host: '8.8.8.8' }));

  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-one-upnp-temp-passthrough-'));
  const sampleBytes = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(64 * 1024, 0x5a)]);
  const samplePath = path.join(dir, 'temp-exclusive.flac');
  writeFileSync(samplePath, sampleBytes);
  const sha256 = createHash('sha256').update(sampleBytes).digest('hex');

  const scope = { datasetId: 'ds-temp', memberId: 'owner', deviceId: 'dev-706', deviceEpoch: 1 };
  const upload = {
    uploadId: 'up-e2e-1',
    datasetId: scope.datasetId,
    memberId: scope.memberId,
    deviceId: scope.deviceId,
    deviceEpoch: scope.deviceEpoch,
    title: '706 Exclusive Demo',
    artists: ['Synthetic'],
    album: 'Exclusive',
    container: 'flac' as const,
    byteSize: sampleBytes.byteLength,
    sha256,
    durationMs: 10_000,
    filePath: samplePath,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
  };

  // 2. Peer IP allowlist rejects unauthorized peers fail-closed with 403
  const guardedServer = new OneTempRelaySourceServer({
    host: '127.0.0.1',
    port: 0,
    allowedPeerIps: ['192.168.1.200'], // explicitly excludes 127.0.0.1
  });
  try {
    const issuedDenied = await guardedServer.issueStream({ scope, upload });
    const deniedRes = await fetch(issuedDenied.url);
    assert.equal(deniedRes.status, 403);
  } finally {
    await guardedServer.close();
  }

  // 3. End-to-end real OneTempRelaySourceServer (127.0.0.1) -> real UpnpMediaServer (peer-checked passthrough)
  let bindingValid = true;
  const tempSource = new OneTempRelaySourceServer({ host: '127.0.0.1', port: 0 });
  const fakeEngine = {} as never;
  const silentLogger = { info() {}, warn() {}, error() {}, debug() {} } as never;
  const upnpMedia = new UpnpMediaServer(fakeEngine, silentLogger);
  try {
    const tempStream = await tempSource.issueStream({
      scope,
      upload,
      assertValid: () => bindingValid,
    });
    assert.equal(tempSource.boundHost, '127.0.0.1');
    assert.ok(tempSource.boundPort > 0);

    await upnpMedia.ensureListeningForPeer('127.0.0.1');
    const { token: upnpToken, publicUrl } = upnpMedia.registerStream({
      peerIp: '127.0.0.1',
      mode: 'passthrough',
      sourceLoopbackUrl: tempStream.url,
      formatHint: 'flac',
      mimeType: 'audio/flac',
      durationMs: 10_000,
      sessionId: 'upnp-temp-e2e-1',
    });

    // HEAD probe through UpnpMediaServer
    const headRes = await fetch(publicUrl, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'audio/flac');
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(headRes.headers.get('content-length'), String(sampleBytes.byteLength));

    // Byte-range 206 read through UpnpMediaServer (zero transcode!)
    const rangeRes = await fetch(publicUrl, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(rangeRes.status, 206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.byteLength, 1024);
    assert.ok(rangeBuf.equals(sampleBytes.subarray(0, 1024)));

    // Full byte-identical lossless passthrough through UpnpMediaServer
    const fullRes = await fetch(publicUrl);
    assert.equal(fullRes.status, 200);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(createHash('sha256').update(fullBuf).digest('hex'), sha256);

    // Revoking member binding immediately fails closed through UpnpMediaServer!
    bindingValid = false;
    const afterRevoke = await fetch(publicUrl);
    assert.equal(afterRevoke.status, 403);
    assert.equal(tempSource.activeGrantCount(), 0);

    upnpMedia.revokeStream(upnpToken);
    const afterUpnpRevoke = await fetch(publicUrl);
    assert.equal(afterUpnpRevoke.status, 404);
  } finally {
    await upnpMedia.shutdown();
    await tempSource.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
