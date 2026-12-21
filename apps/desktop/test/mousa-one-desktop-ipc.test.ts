import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { FamilyDirectory } from '../src/main/family-directory.js';
import type { MobileOneCatalogTrackRecord, MobileOnePort } from '../src/main/mobile-one-backend.js';
import { createMousaOneDesktopService, installMousaOneDesktopHandlers } from '../src/main/mousa-one-desktop-ipc.js';
import { createMousaOneClient } from '../src/preload/mousa-one-client.js';

test('Mac 桌面 Mousa One IPC 与 Preload：设备摘要、发送原件、歌单跟进与成员隔离', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mousa-one-ipc-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  const family = new FamilyDirectory(dir);
  const memberA = family.current;
  const memberB = family.add('家庭成员B').id;
  const store = new OneSyncStore(path.join(dir, 'one.sqlite'));
  t.after(() => store.close());

  family.inventory([]);
  family.inventory([
    { deviceId: 'dev-706-a', deviceName: 'Sony NW-ZX706', deviceEpoch: 1, revoked: false },
    { deviceId: 'dev-706-b', deviceName: 'Member B 706', deviceEpoch: 1, revoked: false },
  ]);
  family.bind('dev-706-a', 1, memberA);
  family.contact('dev-706-a', 1, new Map([['clientKind', 'mousa_one'], ['model', 'NW-ZX706']]));
  family.bind('dev-706-b', 1, memberB);
  family.contact('dev-706-b', 1, new Map([['clientKind', 'mousa_one'], ['model', 'NW-ZX706']]));

  let activeMember = memberA;
  const datasetId = 'ds-desktop-one-test';

  const trackA: MobileOneCatalogTrackRecord = {
    datasetId,
    source: 'local',
    trackId: 'local:track-a',
    localTrackUuid: 'track-a',
    sourceItemId: 'track-a',
    assetId: 'asset-a',
    recordingId: 'rec-chuguang',
    versionId: 'ver-a',
    contentRevision: 'rev-a',
    fileRevision: 'frev-a',
    title: '初光',
    artists: ['测试艺人'],
    album: '测试专辑',
    albumArtist: '测试艺人',
    editionLabel: 'FLAC 16/44.1',
    durationMs: 96000,
    audio: {
      container: 'flac',
      codec: 'flac',
      lossless: true,
      sampleRateHz: 44100,
      bitsPerSample: 16,
      channels: 2,
      bitrateKbps: 900,
      totalFrames: 4233600,
    },
    isCueSegment: false,
    cueRange: null,
    sourceRootPath: dir,
    relativePath: 'chuguang-a.flac',
    available: true,
  };

  const port: MobileOnePort = {
    async getLibraryRevision() { return 'lib-1'; },
    async findTracksByIds(_ds, ids) {
      return ids.some(id => id === 'track-a' || id === 'local:track-a') ? [trackA] : [];
    },
    async findTracksByTitle() { return [trackA]; },
    async findTracksByRecordingIds() { return new Map([['rec-chuguang', [trackA]]]); },
    async getLoudness() { return { found: false }; },
    async listMemberHearts() { return []; },
    async setMemberHeart() {
      return { recordingId: 'rec-chuguang', liked: true, replayed: false, applied: true, supersededByNewer: false, candidates: [trackA] };
    },
  };

  const service = createMousaOneDesktopService({
    family,
    store,
    port,
    getAudioEngineSnapshot: async () =>
      ({
        upnpDevices: [
          {
            udn: 'uuid:n200-ipc-1',
            zoneId: 'mousa-upnp:n200-ipc-1',
            friendlyName: 'Aurender N200',
            manufacturer: 'Aurender',
            modelName: 'N200',
            host: '192.168.1.50',
            port: 49152,
            manual: false,
            online: true,
            supportsGapless: true,
            supportsDsd: true,
          },
        ],
      }) as any,
    currentDataset: async () => datasetId,
    getActiveMemberId: () => activeMember,
    enabled: () => true,
  });

  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  installMousaOneDesktopHandlers({
    handle: (channel, handler) => { handlers.set(channel, handler); },
    requireTrusted: () => {},
    service,
  });

  assert.deepEqual(
    [...handlers.keys()],
    [
      'mousaOne:summary',
      'mousaOne:send-tracks',
      'mousaOne:follow-playlist',
      'mousaOne:unfollow-playlist',
      'mousaOne:resolve-conflict',
      'mousaOne:recording-drafts',
      'mousaOne:confirm-draft-to-workbench',
      'mousaOne:collection-tapes',
      'mousaOne:preview-tape-plan',
      'mousaOne:create-tape-draft',
      'mousaOne:saved-playlists-list',
      'mousaOne:saved-playlist-update',
      'mousaOne:queue-status',
      'mousaOne:queue-resume',
      'mousaOne:queue-advance',
      'mousaOne:queue-detach',
      'mousaOne:relay-binding-get',
      'mousaOne:relay-binding-set',
    ],
  );

  const client = createMousaOneClient(async (channel, ...args) => {
    const fn = handlers.get(channel);
    assert.ok(fn, `missing handler ${channel}`);
    return fn({}, ...args);
  });

  // 1. Summary only exposes current member's 706
  const sumA = await client.getSummary();
  assert.equal(sumA.enabled, true);
  assert.equal(sumA.devices.length, 1);
  assert.equal(sumA.devices[0]!.deviceId, 'dev-706-a');

  // 2. Send tracks with partial failure isolation (track-a ok, track-missing skipped)
  const sent = await client.sendTracks({ deviceId: 'dev-706-a', trackIds: ['local:track-a', 'track-missing'], label: '初光' });
  assert.equal(sent.sentCount, 1);
  assert.equal(sent.failed.length, 1);
  assert.equal(sent.failed[0]!.trackId, 'track-missing');

  // 3. Member A cannot send to Member B's 706
  await assert.rejects(
    client.sendTracks({ deviceId: 'dev-706-b', trackIds: ['track-a'] }),
    /不存在或不属于当前成员/u,
  );

  // 4. Follow playlist records conflict for missing item & keeps valid item; unfollow preserves manual send
  const follow = await client.followPlaylist({
    deviceId: 'dev-706-a',
    playlistId: 'pl-1',
    title: '夜行精选',
    trackIds: ['track-a', 'track-missing'],
  });
  assert.equal(follow.addedCount, 1);
  assert.equal(follow.failedCount, 1);

  const sumWithConflict = await client.getSummary();
  assert.equal(sumWithConflict.follows.length, 1);
  assert.equal(sumWithConflict.conflicts.length, 1);

  const resolved = await client.resolveConflict({
    conflictId: sumWithConflict.conflicts[0]!.conflictId,
    resolution: 'dismiss',
  });
  assert.equal(resolved.resolved, true);

  const unfollow = await client.unfollowPlaylist({ deviceId: 'dev-706-a', playlistId: 'pl-1' });
  assert.equal(unfollow.unfollowed, true);
  assert.equal(unfollow.removedCount, 0, '手动发送的保留项仍在，不应删除该收件箱项');

  const afterUnfollow = await client.getSummary();
  assert.equal(afterUnfollow.devices[0]!.summary.total, 1, '手动发送的保留项在取消跟进后必须保留');

  // 5. Switch active member to B -> sees only dev-706-b
  activeMember = memberB;
  const sumB = await client.getSummary();
  assert.equal(sumB.devices.length, 1);
  assert.equal(sumB.devices[0]!.deviceId, 'dev-706-b');

  // 6. C14/C15 Preload queue status & detach + explicit N200 output binding via real preload client
  const qStatus = await client.getQueueStatus();
  assert.equal(qStatus.attached, false);
  assert.equal(qStatus.mode, 'detached');
  assert.equal(qStatus.totalEntries, 0);
  const detached = await client.detachQueue();
  assert.equal(detached.attached, false);

  const binding0 = await client.getRelayOutputBinding();
  assert.equal(binding0.bound, null);
  assert.equal(binding0.candidates.length, 1);
  assert.equal(binding0.candidates[0]!.targetId, 'upnp-udn:uuid:n200-ipc-1');

  const binding1 = await client.setRelayOutputBinding({
    targetId: 'upnp-udn:uuid:n200-ipc-1',
    zoneId: 'mousa-upnp:n200-ipc-1',
    udn: 'uuid:n200-ipc-1',
    displayName: 'Aurender N200',
  });
  assert.equal(binding1.bound?.targetId, 'upnp-udn:uuid:n200-ipc-1');
  assert.equal(binding1.bound?.udn, 'uuid:n200-ipc-1');

  const bindingCleared = await client.setRelayOutputBinding({ clear: true });
  assert.equal(bindingCleared.bound, null);

  // 7. Malformed preload response rejected
  const brokenClient = createMousaOneClient(async () => ({ bad: true }));
  await assert.rejects(brokenClient.getSummary(), /状态回执无效/u);
  await assert.rejects(brokenClient.getQueueStatus(), /共享队列续播状态回执无效/u);
  await assert.rejects(brokenClient.getRelayOutputBinding(), /N200 输出绑定状态回执无效/u);
});
