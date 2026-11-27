import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { catalogFixture } from '../mbrs006/catalog-fixture.js';
import { createMobileLocalAlbumProjection } from '../../src/mobile/local-album-projection.js';
import { MobileServiceError } from '../../src/mobile/types.js';
import type { MobileLocalAlbums } from '../../src/mobile/local-album-projection.js';

test('R01 回归：structure 端口透传 deadlineAtMs，过期时立即以可重试 503 BUSY 退出而不等待完成', async () => {
  let receivedDeadline: number | undefined;
  const datasetId = randomUUID();
  const fakeCollection = {
    localCatalog: {
      roots: () => [],
    },
  } as any;
  const localAlbums: MobileLocalAlbums = {
    getArtwork: async () => { throw new Error('unused'); },
    privateMobile: {
      refresh: async () => {},
      revision: () => 'rev-1',
      read: async () => ({ revision: 'rev-1', total: 0, items: [] }),
      current: () => ({ revision: 'rev-1', total: 0, items: [] }),
      prepare: async () => {},
      closeStructure: async () => {},
      structure: async (_filter, readOptions) => {
        receivedDeadline = readOptions?.deadlineAtMs;
        if (readOptions?.deadlineAtMs !== undefined && Date.now() >= readOptions.deadlineAtMs) {
          throw new MobileServiceError(503, 'BUSY', true, 1000);
        }
        await new Promise(resolve => setTimeout(resolve, 60));
        if (readOptions?.deadlineAtMs !== undefined && Date.now() >= readOptions.deadlineAtMs) {
          throw new MobileServiceError(503, 'BUSY', true, 1000);
        }
        return { revision: 'rev-1', total: 0, items: [] };
      },
    },
  };
  const projection = createMobileLocalAlbumProjection({
    collection: fakeCollection,
    datasetId,
    ownerEpoch: randomUUID(),
    assertCurrent: () => {},
    localAlbums,
  });

  const deadlineAtMs = Date.now() + 20;
  await assert.rejects(
    projection.catalogAsync({
      operation: 'listAlbums',
      serverId: 'srv-1',
      offset: 0,
      limit: 50,
      q: '',
      albumId: null,
      itemId: null,
      expectedRevision: null,
      deadlineAtMs,
    }),
    (error: unknown) => error instanceof MobileServiceError && error.status === 503 && error.code === 'BUSY' && error.retryable === true,
  );
  assert.equal(receivedDeadline, deadlineAtMs);
});

test('R02 回归：并发曲目可用性检查中途遇到 deadlineAtMs 过期时抛出可重试 503 BUSY，绝不产出稀疏空位页', async t => {
  const f = await catalogFixture(t);
  const extraNames = Array.from({ length: 30 }, (_, i) => `track-${i}.wav`);
  for (const name of extraNames) await writeFile(path.join(f.media, name), f.bytes, { mode: 0o600 });
  (await f.commit(extraNames)).apply();
  const tracks = f.repository.localCatalog.pageTracks({ offset: 0, limit: 64 }).items;
  assert.equal(tracks.length, 32);
  const albumId = 'directory-' + 'a'.repeat(64);
  const rows = tracks.map(track => {
    const detail = f.repository.localCatalog.trackDetail(track.id);
    const relative = f.repository.localCatalog.privateAssetLocator(track.assetId).relative;
    return {
      album: {
        id: albumId,
        rootId: f.root.id,
        editionId: null,
        title: 'Test Album',
        artist: '合成作者',
        artists: ['合成作者'],
        trackCount: 32,
        artworkAvailable: false,
        artworkState: 'missing' as const,
        statuses: [],
        revision: 'rev-1',
      },
      online: true,
      sourceHasArtwork: false,
      groupHash: 'b'.repeat(64),
      artworkSourceRevision: 'art-1',
      member: {
        trackId: track.id,
        editionLink: null,
        fact: {
          relative,
          summary: {
            track: detail.track,
            asset: detail.asset,
            metadata: detail.metadata.effective,
          },
        },
      },
    };
  });

  let calls = 0;
  const localAlbums: MobileLocalAlbums = {
    getArtwork: async () => { throw new Error('unused'); },
    privateMobile: {
      refresh: async () => {},
      revision: () => 'rev-1',
      read: async () => ({ revision: 'rev-1', total: 32, items: rows as any }),
      current: () => ({ revision: 'rev-1', total: 32, items: rows as any }),
      prepare: async () => {},
      closeStructure: async () => {},
      structure: async () => ({ revision: 'rev-1', total: 32, items: rows as any }),
    },
  };

  const projection = createMobileLocalAlbumProjection({
    collection: f.repository,
    datasetId: f.datasetId,
    ownerEpoch: f.epoch,
    assertCurrent: () => {},
    localAlbums,
    playbackAvailableAsync: async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      if (calls === 16) {
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      return true;
    },
  });

  const deadlineAtMs = Date.now() + 30;
  await assert.rejects(
    projection.catalogAsync({
      operation: 'listTracks',
      serverId: 'srv-1',
      offset: 0,
      limit: 32,
      q: '',
      albumId: null,
      itemId: null,
      expectedRevision: null,
      catalogPlaybackEnabled: true,
      deadlineAtMs,
    }),
    (error: unknown) => error instanceof MobileServiceError && error.status === 503 && error.code === 'BUSY' && error.retryable === true,
  );
  assert.ok(calls >= 16 && calls < 32, `expected early deadline exit, got ${calls} calls`);
});
