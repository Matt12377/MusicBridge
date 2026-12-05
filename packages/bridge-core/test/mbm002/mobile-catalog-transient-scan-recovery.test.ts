import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { authorizeSourceDirectory, readonlySourceCandidateMetadata } from '../../src/recording/source-files.js';
import { createLocalAlbumOwnerRuntime } from '../../src/collection/local-album-browser/owner-runtime.js';
import { createMobileOwnerService } from '../../src/mobile/owner-service.js';
import { CUE_INPUT_SCAN_VERSION, METADATA_PARSER_VERSION } from '../../src/library/metadata-reader-types.js';
import type { ScanPreparedBatch, ScanPreparedItem } from '../../src/collection/local-scan-store.js';
import { mobileCatalogResponseSnapshot } from '@music-bridge/contracts';

async function commitScan(
  repository: ReturnType<typeof createCollectionRepository>,
  datasetId: string,
  rootId: string,
  items: ScanPreparedItem[],
) {
  const root = repository.localCatalog.root(rootId);
  const pending = repository.localScan.start({
    commandId: randomUUID(), datasetId, libraryRootId: root.id,
    expectedRootRevision: root.revision, parserVersion: CUE_INPUT_SCAN_VERSION,
  }).job;
  const job = repository.localScan.resume({ commandId: randomUUID(), jobId: pending.jobId, expectedRevision: pending.jobRevision });
  const batch: ScanPreparedBatch = {
    batchId: randomUUID(), jobId: job.jobId, expectedJobRevision: job.jobRevision,
    checkpointBefore: job.checkpointRef, items, frontier: [], completed: true,
  };
  repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
  return repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: job.jobId, batchId: batch.batchId, expectedRevision: job.jobRevision });
}

async function setup(t: TestContext) {
  assert.ok(isFixturePath(process.env.TMPDIR, '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  const directory = await mkdtemp(path.join(process.env.TMPDIR!, 'scan-transient-')), media = path.join(directory, 'media');
  await mkdir(media);
  const repository = createCollectionRepository({ filePath: path.join(directory, 'collection.sqlite') });
  const sourceRoot = await authorizeSourceDirectory(media), source = repository.sources.authorize(randomUUID(), sourceRoot);
  const root = repository.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const datasetId = randomUUID(), ownerEpoch = randomUUID();
  const relative = 'synthetic-transient.wav';
  await writeFile(path.join(media, relative), Buffer.from('RIFF0000WAVEfmt '));
  const observation = await readonlySourceCandidateMetadata(repository.sources.root(source.id), relative);
  await commitScan(repository, datasetId, root.id, [{
    relative, signature: observation.signature, parserVersion: METADATA_PARSER_VERSION,
    outcome: 'accepted', fields: { title: '合成王菲曲目', artist: '王菲', album: '合成专辑' },
    failureCode: null, reused: false,
    readFacts: {
      technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 180, evidence: 'bounded-parser-reported' },
      coverEvidence: [],
      readEvidence: { bytesRead: 16, readCalls: 1, maxReadBytes: 16, allocationBytes: 16, elapsedMs: 0, wholeAudioHash: false, wholeAudioDecode: false },
    },
  }]);
  const runtime = createLocalAlbumOwnerRuntime({
    repository, datasetId, assertCurrent() {},
    readRootViews: async () => [{ root: repository.localCatalog.root(root.id), label: '合成来源', availability: 'ONLINE' }],
  });
  const catalog = createMobileOwnerService({ collection: repository, datasetId, ownerEpoch, localAlbums: runtime.localAlbums, assertCurrent() {} });
  t.after(async () => { await runtime.close(); repository.close(); await rm(directory, { recursive: true, force: true }); });
  return { repository, datasetId, rootId: root.id, relative, signature: observation.signature, catalog };
}

test('瞬态重扫超时保留原账本已证明展示参数，移动曲目页不因单曲503且保持unavailable', { timeout: 15_000 }, async t => {
  const f = await setup(t);
  const parts = f.signature.split(':');
  // 模拟 SMB 重挂载后 dev 变化且重扫 TIMEOUT，ino:size:mtime:ctime 完全一致。
  const remountedSignature = `${Number(parts[0]) + 17}:${parts.slice(1).join(':')}`;
  await commitScan(f.repository, f.datasetId, f.rootId, [{
    relative: f.relative, signature: remountedSignature, parserVersion: METADATA_PARSER_VERSION,
    outcome: 'rejected', fields: null, failureCode: 'TIMEOUT', reused: false, readFacts: null,
  }]);
  const result = await f.catalog.dispatch({
    kind: 'catalog', datasetId: f.datasetId,
    request: { operation: 'listTracks', serverId: 'server.synthetic', offset: 0, limit: 20, q: '王菲', albumId: null, itemId: null, expectedRevision: null, catalogPlaybackEnabled: true },
  });
  assert.ok('items' in result && !('kind' in result));
  assert.equal(result.total, 1);
  assert.equal(result.items.length, 1);
  const checked = mobileCatalogResponseSnapshot('track', result.items[0]);
  assert.ok(checked.ok);
  assert.equal(checked.value.title, '合成王菲曲目');
  assert.equal(checked.value.audio.codec, 'pcm_s16le');
  assert.equal(checked.value.audio.container, 'wav');
  assert.equal(checked.value.durationMs, 180_000);
  // 最新扫描未验收前不得授予播放资格。
  assert.equal(checked.value.availability, 'unavailable');
});

test('文件身份已变或非瞬态拒绝不得借用旧展示参数', { timeout: 15_000 }, async t => {
  for (const scenario of ['changed-file', 'non-transient'] as const) {
    const f = await setup(t);
    const parts = f.signature.split(':');
    const nextSig = scenario === 'changed-file'
      ? `${parts[0]}:${parts[1]}:${Number(parts[2]) + 1024}:${parts.slice(3).join(':')}`
      : f.signature;
    await commitScan(f.repository, f.datasetId, f.rootId, [{
      relative: f.relative, signature: nextSig, parserVersion: METADATA_PARSER_VERSION,
      outcome: 'rejected', fields: null,
      failureCode: scenario === 'changed-file' ? 'TIMEOUT' : 'PARSE_FAILED',
      reused: false, readFacts: null,
    }]);
    const result = await f.catalog.dispatch({
      kind: 'catalog', datasetId: f.datasetId,
      request: { operation: 'listTracks', serverId: 'server.synthetic', offset: 0, limit: 20, q: '王菲', albumId: null, itemId: null, expectedRevision: null, catalogPlaybackEnabled: true },
    });
    assert.ok('kind' in result && result.kind === 'mobile-error' && result.status === 503);
  }
});
