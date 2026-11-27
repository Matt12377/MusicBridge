import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { MessageChannel } from 'node:worker_threads';
import path from 'node:path';
import * as dto from '@music-bridge/contracts';
import { BridgeController } from '../src/application/bridge-controller.js';
import { createCollectionRepository } from '../src/collection/repository.js';
import { createLocalScanCoordinator } from '../src/collection/local-scan-coordinator.js';
import { createScanReadAdmission } from '../src/library/scan-read-admission.js';
import { createMetadataReader } from '../src/library/metadata-reader.js';
import { closeRustMediaWorkerPool } from '../src/library/rust-media-worker.js';
import { authorizeSourceDirectory } from '../src/recording/source-files.js';
import { createSourceWritesMainActor } from '../src/collection/source-writes-authority.js';
import { createTestLocalSourceWritesService } from '../src/collection/local-source-writes-service.js';
import { physicalResourceLocks } from '../src/stream/physical-resource-locks.js';
import { BridgeError } from '../src/shared/errors.js';
import { createLogger } from '../src/shared/logger.js';
import { StreamGateway } from '../src/stream/gateway.js';
import { StreamRegistry } from '../src/stream/registry.js';
import type { NeteasePort, QualityLevel } from '../src/netease/types.js';
import type { RoonPort, RoonState } from '../src/roon/types.js';
import type { DatasetOwnerEndpoint, DatasetProjectionCommand, DatasetProjectionCommandPayloads, DatasetProjectionCommandResults, DatasetProjectionPort } from '../src/collection/dataset-owner-protocol.js';

function makeSilentRoon(): RoonPort {
  const state: RoonState = {
    paired: true,
    coreId: 'audit-core',
    coreName: 'Audit Core',
    selectedZoneId: 'zone-1',
    zones: [{
      id: 'zone-1',
      name: 'Audit Zone',
      state: 'playing',
      outputs: [{ id: 'out-1', name: 'Out' }],
      isPauseAllowed: true,
      isPlayAllowed: true,
      isSeekAllowed: true,
    }],
  };
  return {
    start() {},
    async shutdown() {},
    getState: () => state,
    selectZone() {},
    subscribe: () => () => {},
    subscribeTime: () => () => {},
    setTerminalHandler() {},
    async play() { return { sessionId: 'sess-1' }; },
    async pause() {},
    async resume() {},
    async stop() {},
    async seek() {},
    async setVolume() {},
  };
}

test('A07 回归：队列跳过不可用项播放下一项后，持久化 currentEntryId 指向实际生效曲目', async t => {
  const tmpRoot = process.env.TMPDIR ?? '/Volumes/LifeWeave/Developer/CommandLine/tmp/run';
  const dir = await mkdtemp(path.join(tmpRoot, 'audit-a07-'));
  await chmod(dir, 0o700);
  const repository = createCollectionRepository({ filePath: path.join(dir, 'collection.sqlite') });
  const datasetId = randomUUID();
  const epoch = randomUUID();
  const logger = createLogger('error');
  const registry = new StreamRegistry();
  const gateway = new StreamGateway({ host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1:0', registry, logger });
  gateway.preflight = async () => {};
  await gateway.start();
  t.after(async () => {
    await gateway.stop();
    repository.close();
  });

  const netease: NeteasePort = {
    configured: true,
    async searchTracks() { return { items: [], offset: 0, limit: 10, total: 0, hasMore: false }; },
    async searchArtists() { return { items: [], offset: 0, limit: 10, total: 0, hasMore: false }; },
    async searchAlbums() { return { items: [], offset: 0, limit: 10, total: 0, hasMore: false }; },
    async getArtist() { return { id: '1', name: 'A', tracks: { items: [], offset: 0, limit: 10, total: 0, hasMore: false } }; },
    async getAlbum() { return { id: '1', name: 'Al', artistName: 'A', tracks: { items: [], offset: 0, limit: 10, total: 0, hasMore: false } }; },
    async getLikedTracks() { return { items: [], offset: 0, limit: 10, total: 0, hasMore: false }; },
    async isTrackLiked() { return { liked: false }; },
    async likeTrack(_id: string, liked: boolean) { return { liked }; },
    async getUserPlaylists() { return []; },
    async getPlaylistTracks() { return { id: '1', name: 'P', trackCount: 0, tracks: { items: [], offset: 0, limit: 10, total: 0, hasMore: false } }; },
    async getAccountInfo() { return { loggedIn: true }; },
    async getTrack(trackId: string) {
      return { id: trackId, title: `Track ${trackId}`, artists: ['Audit'], album: 'Album', durationMs: 120_000 };
    },
    async resolveStream(trackId: string, quality: QualityLevel) {
      if (trackId === '100001') {
        throw new BridgeError('TRACK_UNAVAILABLE', 'synthetic unavailable');
      }
      return {
        trackId,
        upstreamUrl: 'http://127.0.0.1:1/audio.flac',
        requestedQuality: quality,
        actualQuality: 'lossless',
        format: 'flac',
        bitrate: 900_000,
        expiresInSeconds: 60,
      };
    },
    async getLyric() { return { lrc: '' }; },
  };

  const localSources: DatasetOwnerEndpoint = {
    loadMBQueue: async () => repository.mbQueue.load(datasetId),
    saveMBQueue: async req => repository.mbQueue.save(req),
    prepare: async () => ({ epoch, datasetId }),
    dispatch: async () => undefined,
    commitBoot: async () => {},
    close: async () => {},
    isLocalSourceCurrent: () => true,
    sealLocalSources() {},
    captureLocalSource: async () => { throw new Error('unexpected local capture'); },
    revalidateLocalSource: async () => { throw new Error('unexpected local revalidate'); },
    releaseLocalSource: async () => {},
  };

  const controller = new BridgeController({
    roon: makeSilentRoon(),
    netease,
    registry,
    gateway,
    logger,
    localSources,
  });
  t.after(async () => {
    await controller.shutdown();
  });

  await controller.replaceQueue([
    { trackId: '100001', quality: 'auto' },
    { trackId: '100002', quality: 'auto' },
  ], 0);

  const state = controller.getPlaybackState();
  assert.equal(state.queue.index, 1);
  const persisted = repository.mbQueue.load(datasetId);
  assert.ok(persisted, '预期队列已持久化到 SQLite');
  assert.equal(persisted.entries.length, 2);
  assert.equal(persisted.currentEntryId, persisted.entries[1]!.entryId, '持久化 currentEntryId 应为跳过后的实际生效项');
});

test('A11 回归：CAPTURED 阶段中断后同一 Owner 允许 recovery 预览/确认/执行与 receipt 重放，同时仍阻止普通新写', async t => {
  const tmpRoot = process.env.TMPDIR ?? '/Volumes/LifeWeave/Developer/CommandLine/tmp/run';
  const dir = await mkdtemp(path.join(tmpRoot, 'audit-a11-'));
  await chmod(dir, 0o700);
  const media = path.join(dir, 'owned-media');
  await mkdir(media, { mode: 0o700 });

  const sampleName = 'owned-stereo-fixed-tags.flac';
  const sampleBytes = await readFile(new URL(`./fixtures/mbrs012-source/${sampleName}`, import.meta.url));
  const targetFile = path.join(media, sampleName);
  await writeFile(targetFile, sampleBytes, { flag: 'wx', mode: 0o600 });

  const repository = createCollectionRepository({ filePath: path.join(dir, 'collection.sqlite') });
  const datasetId = randomUUID();
  const epoch = randomUUID();
  const source = repository.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repository.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const admission = createScanReadAdmission({ isBusy: () => false });
  const context = { datasetId, epoch };
  const projection: DatasetProjectionPort = {
    async call<K extends DatasetProjectionCommand>(command: K, payload: DatasetProjectionCommandPayloads[K]): Promise<DatasetProjectionCommandResults[K]> {
      if (command === 'scanReadAcquire') return admission.acquire(context) as DatasetProjectionCommandResults[K];
      if (command === 'scanReadWatchRevocation') return await admission.watchRevocation(context, (payload as { permitId: string }).permitId) as DatasetProjectionCommandResults[K];
      if (command === 'scanReadRelease') return admission.release(context, (payload as { permitId: string }).permitId) as DatasetProjectionCommandResults[K];
      throw new Error(`unexpected command: ${command}`);
    },
  };

  const reader = createMetadataReader();
  const scanner = createLocalScanCoordinator({
    repository,
    datasetId,
    assertCurrent() { repository.list({ offset: 0, limit: 1 }); },
    projection,
    reader,
  });
  const scan = scanner.start({ commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision });
  await scanner.privateWait(scan.jobId);
  assert.equal(scanner.get(scan.jobId).phase, 'completed');

  const tracks = repository.localCatalog.pageTracks({ offset: 0, limit: 10 }).items;
  assert.equal(tracks.length, 1);
  const target: dto.LocalSourceWritesTarget = { mode: 'single', trackId: tracks[0]!.id };

  const channel = new MessageChannel();
  const actor = createSourceWritesMainActor(channel.port1);
  let failOnceOnCaptured = true;
  const api = createTestLocalSourceWritesService(
    {
      repository,
      datasetId,
      ownerEpoch: epoch,
      assertCurrent() { repository.localCatalog.root(root.id); },
      beforeMedia: () => scanner.yieldForMedia(),
    },
    {
      phase(fact) {
        if (failOnceOnCaptured && fact.phase === 'CAPTURED') {
          failOnceOnCaptured = false;
          throw new Error('simulated CAPTURED fault for A11');
        }
      },
    },
  );

  t.after(async () => {
    try { await api.close(); } finally {
      await scanner.close();
      await reader.close();
      await closeRustMediaWorkerPool();
      admission.close();
      channel.port1.close();
      channel.port2.close();
      repository.close();
    }
  });

  const getPlan = (planId: string): dto.LocalSourceWritesPlan => {
    const res = api.get({ datasetId, selector: { kind: 'plan', planId } });
    assert.equal(res.kind, 'plan');
    assert.ok(res.plan);
    return res.plan;
  };
  const waitPlan = async (planId: string, predicate: (p: dto.LocalSourceWritesPlan) => boolean): Promise<dto.LocalSourceWritesPlan> => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const p = getPlan(planId);
      if (predicate(p)) return p;
      if (Date.now() >= deadline) assert.fail(`timeout waiting for plan ${planId}: ${p.state} (${p.issues.join(',')})`);
      await new Promise(r => setTimeout(r, 10));
    }
  };

  // Enable source writes policy
  const ctx = api.get({ datasetId, selector: { kind: 'context', target: null } });
  assert.equal(ctx.kind, 'context');
  const enabled = api.setPolicy({ datasetId, commandId: randomUUID(), expectedPolicyRevision: ctx.context.policy.revision, enabled: true });
  assert.equal(enabled.outcome, 'accepted');

  // Preview and execute ordinary tag write -> injected CAPTURED fault leaves RECOVERY_REQUIRED with retained physical claims
  const preview = api.preview({
    datasetId,
    commandId: randomUUID(),
    intent: { kind: 'tags', target, fields: { title: { action: 'set', value: 'A11 CAPTURED 测试' } } },
  });
  assert.equal(preview.outcome, 'accepted');
  assert.ok(preview.planId);
  const ready = await waitPlan(preview.planId, p => p.state !== 'PREVIEWING');
  assert.equal(ready.state, 'READY', ready.issues.join(','));

  const confirmReq: dto.ConfirmLocalSourceWrites = {
    datasetId,
    commandId: randomUUID(),
    planId: ready.planId,
    expectedViewRevision: ready.viewRevision,
    scope: 'SOURCE_FILES',
    range: ready.range,
    planHash: ready.planHash!,
    contextFingerprint: ready.contextFingerprint!,
  };
  const challenge = api.challenge({ datasetId, confirm: confirmReq }, actor);
  const accepted = api.executeGranted({ datasetId, confirm: confirmReq, grant: challenge.grant }, actor);
  assert.equal(accepted.outcome, 'accepted');

  const broken = await waitPlan(ready.planId, p => ['RECOVERY_REQUIRED', 'FAILED', 'COMPLETED'].includes(p.state));
  assert.equal(broken.state, 'RECOVERY_REQUIRED');
  await assert.rejects(lstat(targetFile), { code: 'ENOENT' });

  // 1) Ordinary new writes MUST still be rejected with RECOVERY_REQUIRED
  const ordinaryBlocked = api.preview({
    datasetId,
    commandId: randomUUID(),
    intent: { kind: 'tags', target, fields: { title: { action: 'set', value: '禁止普通新写' } } },
  });
  assert.equal(ordinaryBlocked.outcome, 'rejected');
  assert.equal(ordinaryBlocked.issue, 'RECOVERY_REQUIRED');

  // 2) Cached executeGranted receipt replay MUST still succeed without being blocked by ownedRuns
  const replayed = api.executeGranted({ datasetId, confirm: confirmReq, grant: challenge.grant }, actor);
  assert.deepEqual(replayed, accepted);

  // 3) Same-owner recovery preview -> challenge -> executeGranted MUST succeed!
  const choice = broken.recoveryChoices[0];
  assert.ok(choice, '预期存在恢复选项');
  const recPreview = api.preview({
    datasetId,
    commandId: randomUUID(),
    intent: {
      kind: 'recovery',
      originPlanId: broken.planId,
      expectedOriginViewRevision: broken.viewRevision,
      choiceId: choice.choiceId,
      recoveryFingerprint: choice.recoveryFingerprint,
    },
  });
  assert.equal(recPreview.outcome, 'accepted', `恢复预览不应被自锁拒绝: ${recPreview.issue}`);
  assert.ok(recPreview.planId);
  const recReady = await waitPlan(recPreview.planId, p => p.state !== 'PREVIEWING');
  assert.equal(recReady.state, 'READY', recReady.issues.join(','));

  const recConfirm: dto.ConfirmLocalSourceWrites = {
    datasetId,
    commandId: randomUUID(),
    planId: recReady.planId,
    expectedViewRevision: recReady.viewRevision,
    scope: 'SOURCE_FILES',
    range: recReady.range,
    planHash: recReady.planHash!,
    contextFingerprint: recReady.contextFingerprint!,
  };
  const recChallenge = api.challenge({ datasetId, confirm: recConfirm }, actor);
  const recAccepted = api.executeGranted({ datasetId, confirm: recConfirm, grant: recChallenge.grant }, actor);
  assert.equal(recAccepted.outcome, 'accepted');

  const recDone = await waitPlan(recReady.planId, p => ['COMPLETED', 'FAILED', 'RECOVERY_REQUIRED'].includes(p.state));
  assert.equal(recDone.state, 'COMPLETED', recDone.issues.join(','));
  assert.equal(getPlan(broken.planId).state, 'FAILED');
  assert.deepEqual(await readFile(targetFile), sampleBytes);
  assert.equal(physicalResourceLocks.combinedSnapshot().resources, 0);
});
