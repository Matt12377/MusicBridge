import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createLocalAlbumArtworkReader } from '../../src/collection/local-album-browser/artwork-read-port.js';
import { createSourceRemountProof } from '../../src/recording/source-remount-proof.js';
import type { RootCapability } from '../../src/recording/source-files.js';
import { LibraryGovernanceStore } from '../../src/governance/store.js';
import { GovernanceOverlayProjector } from '../../src/governance/overlay-projector.js';
import { createArtistMetadataBackfillCoordinator } from '../../src/collection/local-artist-metadata-backfill.js';
import { createMobileSqlWorker, mobileSqlFileIdentity } from '../../src/collection/local-album-browser/mobile-sql-worker.js';
import { BackgroundEngineManager } from '../../src/background-engines/manager.js';
import type { LocalAlbumArtworkResourceBinding } from '../../src/collection/local-album-browser/artwork-resource-store.js';
import type { LocalAlbumDisplayCacheRecord } from '../../src/collection/local-album-browser/display-cache.js';

const sha = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function tinyJpegRecord(): LocalAlbumDisplayCacheRecord {
  const jpeg = fs.readFileSync(new URL('../fixtures/mbrs012-source/owned-cover-16.jpg', import.meta.url));
  const digest = createHash('sha256').update(jpeg).digest('hex');
  return {
    image: {
      original: { mime: 'image/jpeg', bytes: jpeg.length, sha256: digest, width: 16, height: 16 },
      display: { mime: 'image/jpeg', bytes: jpeg.length, sha256: digest, width: 16, height: 16, dataUrl: `data:image/jpeg;base64,${jpeg.toString('base64')}` },
    },
    evidence: {
      independent: [{ relative: 'Artist/Album/cover.jpg', signature: '1001:42:14:1:1', size: jpeg.length, included: true }],
      embedded: null,
      unresolved: false,
      embeddedConfirmed: true,
      independentOnly: true,
    },
  };
}

test('Remount-proven SMB roots preserve cached album artwork reads while rejecting unproven or tampered dev changes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-remount-art-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'collection.v1.sqlite');
  const musicDir = path.join(dir, 'music');
  fs.mkdirSync(musicDir, { recursive: true });
  const repo = createCollectionRepository({ filePath: dbPath });
  t.after(() => repo.close());

  const datasetId = randomUUID();
  const rootPath = fs.realpathSync(musicDir);
  const rootStat = fs.lstatSync(rootPath, { bigint: true });
  const initialSource = repo.sources.authorize(randomUUID(), {
    path: rootPath,
    dev: '1001',
    ino: String(rootStat.ino),
    authorized: true,
    label: '华语',
  });
  const libRoot = repo.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: initialSource.id, role: 'library' });
  const asset = repo.localCatalog.registerAsset({
    commandId: randomUUID(),
    libraryRootId: libRoot.id,
    expectedRootRevision: libRoot.revision,
    relative: 'Artist/Album/01.wav',
    sha256: null,
    sampleFrames: null,
    timebaseHz: null,
  });
  const track = repo.localCatalog.createTrack({ commandId: randomUUID(), assetId: asset.id, segment: null });
  repo.localCatalog.observeMetadata({
    commandId: randomUUID(),
    trackId: track.id,
    source: 'tag',
    parserVersion: 'test-1',
    fields: { title: 'Song 1', artist: 'Artist', album: 'Album' },
  });

  const detail = repo.localCatalog.trackDetail(track.id);
  const locator = repo.localCatalog.privateAssetLocator(detail.asset.id);
  const albumKey = `directory-${sha([libRoot.id, 'Artist/Album', 'Album', []])}`;
  const membership = sha(['album-membership-v1', detail.track.id, detail.track.assetId, locator.relative, detail.asset.locationRevision, null, 'Album', []]);
  const oldAuthority = sha(['local-album-resource-authority-v1', libRoot.id, libRoot.sourceRootId, libRoot.revision, initialSource.id, initialSource.path, '1001', initialSource.ino, null]);
  const binding: LocalAlbumArtworkResourceBinding = {
    datasetId,
    rootId: libRoot.id,
    albumKey,
    authority: oldAuthority,
    membership,
    editionId: null,
    representativeTrackId: track.id,
  };
  repo.privateLocalAlbumArtworkResources!.put(binding, tinyJpegRecord(), () => {});

  let currentCap: RootCapability = { ...initialSource };
  const mockRepo = {
    ...repo,
    sources: {
      ...repo.sources,
      root(id: string): RootCapability {
        if (id === initialSource.id) return currentCap;
        return repo.sources.root(id);
      },
    },
  };
  const reader = createLocalAlbumArtworkReader({
    repository: mockRepo,
    datasetId,
    assertCurrent: () => {},
  });
  t.after(() => reader.close());

  const req = { albumKey, rootId: libRoot.id, editionId: null, representativeTrackId: track.id, revision: '0'.repeat(64) };

  // 1. Original dev=1001 hits cache
  assert.ok(reader.readCached(req)?.image);
  assert.equal(reader.withInventoryRead(() => reader.cachedState(albumKey, libRoot.id)), 'available');
  assert.equal(reader.withInventoryRead(() => reader.persistedState(req)), 'available');

  // 2. Unproven dev change (no readonlyRemountProof) MUST miss cache
  currentCap = { ...initialSource, dev: '2002' };
  assert.equal(reader.readCached(req), null);
  assert.equal(reader.withInventoryRead(() => reader.cachedState(albumKey, libRoot.id)), null);
  assert.equal(reader.withInventoryRead(() => reader.persistedState(req)), null);

  // 3. Proven remount v2 (1001 -> 2002 -> 3003) MUST preserve cache hits across all read APIs
  const evidence = 'b'.repeat(64);
  const mountSource = 'c'.repeat(64);
  const proof1 = createSourceRemountProof(initialSource, { ...initialSource, dev: '2002' }, evidence, mountSource);
  const cap2: RootCapability = { ...initialSource, dev: '2002', readonlyRemountProof: proof1 };
  const proof2 = createSourceRemountProof(cap2, { ...initialSource, dev: '3003' }, evidence, mountSource);
  currentCap = { ...initialSource, dev: '3003', readonlyRemountProof: proof2 };

  assert.ok(reader.readCached(req)?.image, 'readCached must reuse proven pre-remount artwork');
  assert.equal(reader.withInventoryRead(() => reader.cachedState(albumKey, libRoot.id)), 'available');
  assert.equal(reader.withInventoryRead(() => reader.persistedState(req)), 'available');

  // 4. Tampered proof (mismatched rootIno) or revoked root MUST be rejected
  currentCap = { ...currentCap, readonlyRemountProof: { ...proof2, rootIno: '999999' } };
  assert.equal(reader.readCached(req), null);
  assert.equal(reader.withInventoryRead(() => reader.cachedState(albumKey, libRoot.id)), null);

  currentCap = { ...initialSource, dev: '3003', readonlyRemountProof: proof2, authorized: false };
  assert.equal(reader.readCached(req), null);
  assert.equal(reader.withInventoryRead(() => reader.persistedState(req)), null);
});

test('GovernanceOverlayProjector ignores unread recognition revision bumps and avoids reloading 312k-row tables', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-gov-wm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'library-governance.v1.sqlite');
  const store = new LibraryGovernanceStore(dbPath);
  t.after(() => store.close());

  store.applyOverlayBatch({
    action: 'test-init',
    title: 'Test init',
    patches: [{
      trackId: 't-1',
      role: 'playable_track',
      title: 'Original Title',
      confidence: 0.9,
      ruleSource: 'test',
    }],
  });

  const projector = new GovernanceOverlayProjector(dbPath);
  const firstRev = projector.foldingRevision();
  const firstOverlay = projector.getOverlay('t-1');
  assert.equal(firstOverlay?.title, 'Original Title');

  // Directly bump ONLY recognition domain (simulating Media Center Step 3 tick) and bypass 3s stat throttle
  const writer = new DatabaseSync(dbPath);
  t.after(() => writer.close());
  writer.prepare("INSERT INTO governance_revisions(domain, seq) VALUES('recognition', 1) ON CONFLICT(domain) DO UPDATE SET seq = seq + 1").run();

  const projAny = projector as unknown as { lastStatCheckAt: number; cached: unknown };
  const cachedBefore = projAny.cached;
  projAny.lastStatCheckAt = 0;

  // Must NOT reload tables when only recognition changed
  assert.equal(projector.foldingRevision(), firstRev);
  assert.strictEqual(projAny.cached, cachedBefore, 'recognition tick must not trigger full governance table reload');

  // Real overlay update MUST still reload immediately once stat window passes
  store.applyOverlayBatch({
    action: 'test-update',
    title: 'Test update',
    patches: [{
      trackId: 't-1',
      role: 'playable_track',
      title: 'Updated Title',
      confidence: 0.95,
      ruleSource: 'test',
    }],
  });
  projAny.lastStatCheckAt = 0;
  assert.equal(projector.getOverlay('t-1')?.title, 'Updated Title');
  assert.notStrictEqual(projAny.cached, cachedBefore);
});

test('ArtistMetadataBackfill suspend() stays O(1) with cached counts and skips redundant upserts on unchanged completed entries', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-backfill-fast-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let highWater = 10;
  const trackId = randomUUID();
  const assetId = randomUUID();
  const scanJobId = randomUUID();
  const candidate = {
    ordinal: 1,
    complete: true,
    track: { id: trackId, assetId, selectionRevision: '1', segment: null } as never,
    asset: { id: assetId, libraryRootId: randomUUID(), sourceRootId: randomUUID(), rootRevision: '1', fileRevision: '1', locationRevision: '1' } as never,
    relative: 'Artist/Album/01.wav',
    signature: '100:200:300:400:500',
    scanJobId,
  };
  let states = 0;
  const coord = createArtistMetadataBackfillCoordinator({
    collection: {
      localCatalog: {
        privateArtistSearchChanges: () => ({ highWater, items: [] }),
        privateArtistMetadataBackfillCandidates: (cursor: number) => ({
          items: cursor < 1 ? [candidate] : [],
          hasMore: false,
        }),
        privateCommitArtistMetadataBackfill: () => {},
      } as never,
    },
    directory: dir,
    assertCurrent: () => {},
    read: async () => { throw new Error('should not read already-complete candidate'); },
    onState: () => { states++; },
  });
  t.after(() => coord.close());

  const first = await coord.runBatch(25);
  assert.equal(first.succeeded, 1);
  assert.equal(first.failed, 0);
  assert.equal(first.pending, 0);
  assert.equal(first.enumerationComplete, true);

  // Idle suspend must NOT trigger noisy notifications or alter counts
  const statesBefore = states;
  const suspended = await coord.suspend();
  assert.equal(suspended.phase, 'paused');
  assert.equal(suspended.succeeded, 1);
  assert.equal(states, statesBefore, 'idle suspend must avoid redundant notify/scan');

  // Delayed resume accepts non-zero delay cleanly
  coord.resume(5_000);
  assert.equal(coord.status().succeeded, 1);
  await coord.close();
});

test('MobileSqlWorker prioritizes interactive trackId lookups ahead of queued background catalog pages', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-sql-prio-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbFile = path.join(dir, 'collection.v1.sqlite');
  fs.writeFileSync(dbFile, 'placeholder');
  const rootId = randomUUID();
  const trackId = randomUUID();
  const scope = {
    revision: 'rev-1',
    roots: [{
      root: { id: rootId, sourceRootId: randomUUID(), role: 'library' as const, revision: '1' },
      source: { id: randomUUID(), label: '华语', authorized: true },
      availability: 'ONLINE' as const,
      label: '华语',
    }],
  };

  const startedOrder: string[] = [];
  const pendingJobs: Array<{ jobId: number; label: string; finish(): void }> = [];

  class MockWorker extends EventEmitter {
    constructor() {
      super();
      queueMicrotask(() => this.emit('message', { type: 'stage', stage: 'opened' }));
    }
    postMessage(msg: { type: string; jobId?: number; request?: { trackId?: string | null; offset?: number } | null }) {
      if (msg.type === 'close') {
        queueMicrotask(() => {
          this.emit('message', { type: 'stage', stage: 'closed' });
          this.emit('exit', 0);
        });
        return;
      }
      if (msg.type === 'job' && typeof msg.jobId === 'number') {
        const label = msg.request?.trackId ? `track:${msg.request.trackId}` : `page:${msg.request?.offset ?? 0}`;
        startedOrder.push(label);
        const jobId = msg.jobId;
        pendingJobs.push({
          jobId,
          label,
          finish: () => {
            this.emit('message', { type: 'stage', jobId, stage: 'begun' });
            if (jobId === 1) {
              this.emit('message', { type: 'stage', jobId, stage: 'audit-begin' });
              this.emit('message', { type: 'stage', jobId, stage: 'audit-catalog' });
              this.emit('message', { type: 'stage', jobId, stage: 'audit-scan' });
            }
            this.emit('message', { type: 'stage', jobId, stage: 'entered' });
            this.emit('message', { type: 'stage', jobId, stage: 'rollback' });
            this.emit('message', { type: 'result', jobId, page: { revision: 'rev-1', total: 0, items: [] } });
          },
        });
      }
    }
  }

  // Ensure file identity check succeeds
  assert.ok(mobileSqlFileIdentity(dbFile));
  const worker = createMobileSqlWorker({
    databaseFile: dbFile,
    workerFactory: () => new MockWorker() as never,
  });
  t.after(() => worker.close());

  const baseReq = { kind: 'members' as const, offset: 0, limit: 50, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null };
  const p1 = worker.read({ ...baseReq, offset: 0 }, scope as never, () => {});
  const p2 = worker.read({ ...baseReq, offset: 50 }, scope as never, () => {});
  const p3 = worker.read({ ...baseReq, offset: 100 }, scope as never, () => {});
  const pTrack = worker.read({ ...baseReq, offset: 0, limit: 2, trackId }, scope as never, () => {});

  // Wait for first job to arrive, then finish each job one by one
  for (let i = 0; i < 4; i++) {
    while (pendingJobs.length === 0) await new Promise(r => setTimeout(r, 5));
    pendingJobs.shift()!.finish();
  }
  await Promise.all([p1, p2, p3, pTrack]);
  assert.deepEqual(startedOrder, ['page:0', `track:${trackId}`, 'page:50', 'page:100'],
    'interactive trackId lookup must jump ahead of queued background pagination jobs');
});

test('BackgroundEngineManager reuses cached pending acoustic count while media is busy to avoid Core main-thread stalls', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-bg-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let probeCalls = 0;
  let mediaBusy = false;
  const manager = new BackgroundEngineManager({
    dataDir: dir,
    modelsDir: path.join(dir, 'models'),
    probes: {
      isMediaBusy: () => mediaBusy,
      getPendingAcousticTrackCount: () => {
        probeCalls += 1;
        return 1234;
      },
    },
  });
  t.after(() => manager.dispose());

  const s1 = manager.getSnapshot();
  assert.equal(s1.acousticModel.pendingTrackCount, 1234);
  assert.equal(probeCalls, 1);

  mediaBusy = true;
  const s2 = manager.getSnapshot();
  assert.equal(s2.acousticModel.pendingTrackCount, 1234);
  assert.equal(probeCalls, 1, 'must not run heavy countUnindexedTracks while mobile/media is busy');
});
