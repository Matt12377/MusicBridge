import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyMobileContentMutation,
  applyMobilePlaylistManageMutation,
  createMobileContentState,
  mobileContentDomainSnapshot,
} from '../../src/mobile/content-state.js';
import type { MobileContentScope, MobileContentStateLimits } from '../../src/mobile/content-types.js';
import type { MobileTrack } from '@music-bridge/contracts';

const limits: MobileContentStateLimits = {
  stateBytes: 4 * 1024 * 1024,
  receipts: 64,
  albums: 500,
  favoriteTracks: 500,
  playlists: 100,
  playlistTracks: 1000,
};

const scope: MobileContentScope = {
  serverId: 'srv-1',
  datasetId: 'ds-1',
  ownerEpoch: 'ep-1',
  deviceId: 'dev-1',
  deviceEpoch: 1,
  accessGeneration: 1,
  accountDomain: 'local-only',
  providerEpoch: null,
};

const track1: MobileTrack = {
  id: 'local:t1',
  source: 'local',
  sourceItemId: 'src:t1',
  title: 'Song One',
  artists: ['Artist A'],
  albumId: 'local:a1',
  editionLabel: 'FLAC 24/96',
  durationMs: 200_000,
  artworkId: 'art-1',
  versionId: 'v1',
  contentRevision: 'r1',
  audio: { codec: 'flac', container: 'flac', sampleRateHz: 96000, bitsPerSample: 24, channels: 2 },
  availability: 'available',
};

const track2: MobileTrack = {
  ...track1,
  id: 'local:t2',
  sourceItemId: 'src:t2',
  title: 'Song Two',
  artworkId: 'art-2',
  versionId: 'v2',
  contentRevision: 'r2',
};

test('applyMobilePlaylistManageMutation 支持重命名编辑、移除单曲与删除歌单并严格校验 CAS', () => {
  const empty = createMobileContentState({ serverId: scope.serverId, datasetId: scope.datasetId });
  const initialDomain = mobileContentDomainSnapshot(empty, scope, limits);
  const created = applyMobileContentMutation(
    empty,
    {
      operation: 'createPersonalPlaylist',
      scope,
      request: {
        path: '/mobile/v1/ui/playlists',
        pathParameters: {},
        query: {},
        idempotencyKey: 'k-create',
        body: {
          accountDomain: scope.accountDomain,
          expectedCollectionRevision: initialDomain.collectionRevision,
          draft: { title: '老名字', icon: 'music.note', description: '初始描述' },
          initialTrack: { trackId: track1.id, source: 'local', versionId: track1.versionId, contentRevision: track1.contentRevision },
        },
      },
    },
    { track: track1 },
    { limits, newPlaylistId: 'pl-1' },
  );
  const createdReceipt = created.reply.body as { collectionRevision: string; playlist: { playlistId: string; playlistRevision: string } };

  const added = applyMobileContentMutation(
    created.state,
    {
      operation: 'addPersonalPlaylistTrack',
      scope,
      request: {
        path: '/mobile/v1/ui/playlists/pl-1/tracks',
        pathParameters: { playlistId: 'pl-1' },
        query: {},
        idempotencyKey: 'k-add',
        body: {
          accountDomain: scope.accountDomain,
          expectedRevision: createdReceipt.playlist.playlistRevision,
          selection: { trackId: track2.id, source: 'local', versionId: track2.versionId, contentRevision: track2.contentRevision },
        },
      },
    },
    { track: track2 },
    { limits },
  );
  const addedReceipt = added.reply.body as { collectionRevision: string; playlist: { playlistId: string; playlistRevision: string; trackCount: number; coverArtworkId: string | null } };
  assert.equal(addedReceipt.playlist.trackCount, 2);
  assert.equal(addedReceipt.playlist.coverArtworkId, 'art-1');

  // 1. 重命名与编辑图标/描述
  const updated = applyMobilePlaylistManageMutation(added.state, scope, {
    kind: 'update',
    playlistId: 'pl-1',
    expectedRevision: addedReceipt.playlist.playlistRevision,
    draft: { title: '夜晚精选', icon: 'headphones', description: '睡前听' },
  }, limits);
  assert.equal(updated.changed, true);
  assert.equal(updated.reply.kind, 'receipt');
  if (updated.reply.kind !== 'receipt') throw new Error('expected receipt');
  assert.equal(updated.reply.receipt.playlist.title, '夜晚精选');
  assert.equal(updated.reply.receipt.playlist.icon, 'headphones');
  assert.equal(updated.reply.receipt.playlist.description, '睡前听');

  // 旧 revision 必须 CAS 冲突拒绝
  assert.throws(() => applyMobilePlaylistManageMutation(updated.state, scope, {
    kind: 'update',
    playlistId: 'pl-1',
    expectedRevision: addedReceipt.playlist.playlistRevision,
    draft: { title: '过期写入', icon: 'music.note', description: '' },
  }, limits), (err: unknown) => (err as { status?: number; code?: string }).status === 409 && (err as { code?: string }).code === 'REVISION_CONFLICT');

  // 1b. 调整曲目顺序：将 track2 调到第一位，封面随之切换为 art-2
  const reordered = applyMobilePlaylistManageMutation(updated.state, scope, {
    kind: 'reorder-tracks',
    playlistId: 'pl-1',
    expectedRevision: updated.reply.receipt.playlist.playlistRevision,
    orderedSelections: [
      { trackId: track2.id, source: 'local', versionId: track2.versionId, contentRevision: track2.contentRevision },
      { trackId: track1.id, source: 'local', versionId: track1.versionId, contentRevision: track1.contentRevision },
    ],
  }, limits);
  assert.equal(reordered.changed, true);
  assert.equal(reordered.reply.kind, 'receipt');
  if (reordered.reply.kind !== 'receipt') throw new Error('expected receipt');
  assert.equal(reordered.reply.receipt.playlist.coverArtworkId, 'art-2');

  const reorderedRevision = reordered.reply.receipt.playlist.playlistRevision;
  // 非法排列（重复/缺失）必须拒绝
  assert.throws(() => applyMobilePlaylistManageMutation(reordered.state, scope, {
    kind: 'reorder-tracks',
    playlistId: 'pl-1',
    expectedRevision: reorderedRevision,
    orderedSelections: [
      { trackId: track2.id, source: 'local', versionId: track2.versionId, contentRevision: track2.contentRevision },
      { trackId: track2.id, source: 'local', versionId: track2.versionId, contentRevision: track2.contentRevision },
    ],
  }, limits), (err: unknown) => (err as { status?: number; code?: string }).status === 400 && (err as { code?: string }).code === 'INVALID_REQUEST');

  // 2. 移除 track1，剩余 track2 封面保持 art-2
  const removed = applyMobilePlaylistManageMutation(reordered.state, scope, {
    kind: 'remove-track',
    playlistId: 'pl-1',
    expectedRevision: reordered.reply.receipt.playlist.playlistRevision,
    selection: { trackId: track1.id, source: 'local', versionId: track1.versionId, contentRevision: track1.contentRevision },
  }, limits);
  assert.equal(removed.changed, true);
  assert.equal(removed.reply.kind, 'receipt');
  if (removed.reply.kind !== 'receipt') throw new Error('expected receipt');
  assert.equal(removed.reply.receipt.playlist.trackCount, 1);
  assert.equal(removed.reply.receipt.playlist.coverArtworkId, 'art-2');

  // 3. 删除歌单
  const deleted = applyMobilePlaylistManageMutation(removed.state, scope, {
    kind: 'delete',
    playlistId: 'pl-1',
    expectedCollectionRevision: removed.reply.receipt.collectionRevision,
  }, limits);
  assert.equal(deleted.changed, true);
  assert.equal(deleted.reply.kind, 'deleted');
  if (deleted.reply.kind !== 'deleted') throw new Error('expected deleted');
  assert.equal(deleted.reply.deletedPlaylistId, 'pl-1');
  assert.equal(mobileContentDomainSnapshot(deleted.state, scope, limits).playlists.length, 0);
});
