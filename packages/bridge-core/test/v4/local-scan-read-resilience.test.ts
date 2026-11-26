import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createLocalScanCoordinator } from '../../src/collection/local-scan-coordinator.js';
import { createLocalSourceReadProjection } from '../../src/collection/local-source-read-projection.js';
import { authorizeSourceDirectory, SourceFileError, withCheckedReadonlyMetadataSource } from '../../src/recording/source-files.js';
import { createScanReadAdmission } from '../../src/library/scan-read-admission.js';
import { RUST_MEDIA_METADATA_PARSER_VERSION, type MetadataReaderPort } from '../../src/library/metadata-reader-types.js';
import type { DatasetProjectionPort } from '../../src/collection/dataset-owner-protocol.js';

function createReader(onRead?: (relative: string) => Promise<void> | void): MetadataReaderPort {
  return {
    async read(input, signal) {
      await onRead?.(input.relative);
      try {
        return await withCheckedReadonlyMetadataSource(input.root, input.relative, input.expectedSignature, signal!, async handle => {
          const buffer = Buffer.alloc(8);
          const value = await handle.read(buffer, 0, buffer.length, 0);
          return {
            status: 'ok' as const,
            parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
            fields: { album: '合成专辑', title: path.basename(input.relative, path.extname(input.relative)) },
            technical: {
              container: 'WAVE' as const, codec: 'PCM', lossless: true, sampleRateHz: 48000,
              channels: 2, bitsPerSample: 16, durationSeconds: 1, evidence: 'bounded-parser-reported' as const,
            },
            coverEvidence: [],
            readEvidence: {
              bytesRead: value.bytesRead, readCalls: 1, maxReadBytes: buffer.length, allocationBytes: buffer.length,
              elapsedMs: 0, wholeAudioHash: false, wholeAudioDecode: false,
            },
          };
        });
      } catch (error) {
        if (signal?.aborted && error instanceof SourceFileError && error.code === 'CANCELLED') {
          return { status: 'failure', code: 'CANCELLED', readEvidence: null };
        }
        if (error instanceof SourceFileError && ['REVOKED', 'SOURCE_ROOT_OFFLINE', 'MISSING', 'OUTSIDE_ROOT', 'CONTENT_CHANGED', 'IO_ERROR'].includes(error.code)) {
          return { status: 'failure', code: error.code as 'SOURCE_ROOT_OFFLINE', readEvidence: null };
        }
        throw error;
      }
    },
    async close() {},
  };
}

async function setupWorkspace(t: TestContext) {
  const base = process.env.TMPDIR;
  assert.ok(base && path.isAbsolute(base));
  const dir = await mkdtemp(path.join(base, 'musicbridge-scan-resilience-'));
  const media = path.join(dir, 'media');
  await mkdir(media, { recursive: true });
  const repository = createCollectionRepository({ filePath: path.join(dir, 'collection.sqlite') });
  repository.localCatalog.roots();
  const source = repository.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repository.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const datasetId = randomUUID();
  return { dir, media, repository, source, root, datasetId };
}

test('V4 resilience：共享来源读取队列满 32 项（SOURCE_READ_QUEUE_FULL）时扫描暂停退让而非误判 SCAN_READ_FAILED', { timeout: 20_000 }, async t => {
  const w = await setupWorkspace(t);
  await mkdir(path.join(w.media, '专辑'), { recursive: true });
  await writeFile(path.join(w.media, '专辑/曲目01.wav'), Buffer.from('合成音频内容'), { flag: 'wx' });

  const gate = createScanReadAdmission({ isBusy: () => false, isDisplayBusy: () => false, concurrency: 2 });
  const context = { epoch: randomUUID(), datasetId: w.datasetId };
  const held = new Set<string>();
  const rawProjection: DatasetProjectionPort = {
    async call(command, payload) {
      if (command === 'scanReadBudget') return gate.budget(context) as never;
      if (command === 'scanReadAcquire') {
        const value = gate.acquire(context, Object.hasOwn(payload, 'purpose') ? 'local-album-display' : 'scan');
        if (value.status === 'granted') held.add(value.permitId);
        return value as never;
      }
      if (command === 'scanReadWatchRevocation') return gate.watchRevocation(context, (payload as { permitId: string }).permitId) as never;
      if (command === 'scanReadRelease') {
        const id = (payload as { permitId: string }).permitId;
        held.delete(id);
        return gate.release(context, id) as never;
      }
      throw new Error(`Unexpected command ${String(command)}`);
    },
  };
  const shared = createLocalSourceReadProjection({ projection: rawProjection, concurrency: 2, assertCurrent() {} });
  const coordinator = createLocalScanCoordinator({
    repository: w.repository, datasetId: w.datasetId, assertCurrent() {},
    projection: shared.port, reader: createReader(),
  });
  t.after(async () => {
    await coordinator.close();
    shared.seal();
    gate.close();
    w.repository.close();
  });

  // 占满 2 个活跃槽并排满 32 个前台封面读取，使后续扫描触发 SOURCE_READ_QUEUE_FULL。
  const active = await Promise.all([
    shared.port.call('scanReadAcquire', { purpose: 'local-album-display' }),
    shared.port.call('scanReadAcquire', { purpose: 'local-album-display' }),
  ]);
  const controls = Array.from({ length: 32 }, () => new AbortController());
  const queued = controls.map(c => shared.port.call('scanReadAcquire', { purpose: 'local-album-display' }, { signal: c.signal }).catch(() => {}));
  assert.equal(shared.inspect().pending, 32);

  const started = coordinator.start({ commandId: randomUUID(), libraryRootId: w.root.id, expectedRootRevision: w.root.revision });
  await coordinator.privateWait(started.jobId);
  const paused = coordinator.get(started.jobId);
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.failureCode, null);

  // 排空队列后恢复扫描，应顺利完成。
  for (const c of controls) c.abort();
  await Promise.all(queued);
  for (const permit of active) {
    assert.equal(permit.status, 'granted');
    if (permit.status === 'granted') await shared.port.call('scanReadRelease', { permitId: permit.permitId });
  }
  assert.equal(shared.inspect().pending, 0);

  coordinator.resume({ commandId: randomUUID(), jobId: paused.jobId, expectedRevision: paused.jobRevision });
  await coordinator.privateWait(paused.jobId);
  const done = coordinator.get(paused.jobId);
  assert.equal(done.phase, 'completed');
  assert.equal(done.progress.accepted, '1');
});

test('V4 resilience：单文件 0 字节（LIMIT_EXCEEDED）与硬链接（OUTSIDE_ROOT）保守跳过，不伪造状态也不令整库扫描失败', { timeout: 20_000 }, async t => {
  const w = await setupWorkspace(t);
  await mkdir(path.join(w.media, '专辑'), { recursive: true });
  await writeFile(path.join(w.media, '专辑/正常曲目.wav'), Buffer.from('合成正常音频'), { flag: 'wx' });
  await writeFile(path.join(w.media, '专辑/空文件.flac'), Buffer.alloc(0), { flag: 'wx' });
  const external = path.join(w.dir, 'external-source.wav');
  await writeFile(external, Buffer.from('合成外部硬链接源文件'), { flag: 'wx' });
  await link(external, path.join(w.media, '专辑/硬链接曲目.wav'));

  const gate = createScanReadAdmission({ isBusy: () => false, isDisplayBusy: () => false, concurrency: 2 });
  const context = { epoch: randomUUID(), datasetId: w.datasetId };
  const projection: DatasetProjectionPort = {
    async call(command, payload) {
      if (command === 'scanReadAcquire') return gate.acquire(context) as never;
      if (command === 'scanReadWatchRevocation') return gate.watchRevocation(context, (payload as { permitId: string }).permitId) as never;
      if (command === 'scanReadRelease') return gate.release(context, (payload as { permitId: string }).permitId) as never;
      throw new Error(`Unexpected command ${String(command)}`);
    },
  };
  const coordinator = createLocalScanCoordinator({
    repository: w.repository, datasetId: w.datasetId, assertCurrent() {},
    projection, reader: createReader(),
  });
  t.after(async () => {
    await coordinator.close();
    gate.close();
    w.repository.close();
  });

  const started = coordinator.start({ commandId: randomUUID(), libraryRootId: w.root.id, expectedRootRevision: w.root.revision });
  await coordinator.privateWait(started.jobId);
  const done = coordinator.get(started.jobId);
  assert.equal(done.phase, 'completed');
  assert.equal(done.failureCode, null);
  assert.deepEqual(done.progress, { visited: '1', accepted: '1', rejected: '0' });
  assert.equal(w.repository.localScan.privateCurrentFileState(w.root.id, '专辑/空文件.flac'), null);
  assert.equal(w.repository.localScan.privateCurrentFileState(w.root.id, '专辑/硬链接曲目.wav'), null);
  assert.equal(w.repository.localScan.privateCurrentFileState(w.root.id, '专辑/正常曲目.wav')?.value.outcome, 'accepted');
});

test('V4 resilience：并发 flush 期间收到 deferred 退让时，次生 AbortError 不覆盖 ScanYield 误报 SCAN_READ_FAILED', { timeout: 20_000 }, async t => {
  const w = await setupWorkspace(t);
  await mkdir(path.join(w.media, '专辑A'), { recursive: true });
  await mkdir(path.join(w.media, '专辑B'), { recursive: true });
  for (let i = 0; i < 16; i++) {
    await writeFile(path.join(w.media, `专辑A/曲目${String(i).padStart(2, '0')}.wav`), Buffer.from(`合成音频A-${i}`), { flag: 'wx' });
  }
  for (let i = 0; i < 4; i++) {
    await writeFile(path.join(w.media, `专辑B/曲目${String(i).padStart(2, '0')}.wav`), Buffer.from(`合成音频B-${i}`), { flag: 'wx' });
  }

  let busy = false;
  let reads = 0;
  const gate = createScanReadAdmission({ isBusy: () => busy, isDisplayBusy: () => false, concurrency: 2 });
  const context = { epoch: randomUUID(), datasetId: w.datasetId };
  const projection: DatasetProjectionPort = {
    async call(command, payload) {
      if (command === 'scanReadBudget') return gate.budget(context) as never;
      if (command === 'scanReadAcquire') {
        reads++;
        if (reads === 17) { busy = true; gate.observe(); }
        return gate.acquire(context) as never;
      }
      if (command === 'scanReadWatchRevocation') return gate.watchRevocation(context, (payload as { permitId: string }).permitId) as never;
      if (command === 'scanReadRelease') return gate.release(context, (payload as { permitId: string }).permitId) as never;
      throw new Error(`Unexpected command ${String(command)}`);
    },
  };
  const coordinator = createLocalScanCoordinator({
    repository: w.repository, datasetId: w.datasetId, assertCurrent() {},
    projection, reader: createReader(),
  });
  t.after(async () => {
    await coordinator.close();
    gate.close();
    w.repository.close();
  });

  const started = coordinator.start({ commandId: randomUUID(), libraryRootId: w.root.id, expectedRootRevision: w.root.revision });
  await coordinator.privateWait(started.jobId);
  const paused = coordinator.get(started.jobId);
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.failureCode, null);

  busy = false;
  gate.observe();
  coordinator.resume({ commandId: randomUUID(), jobId: paused.jobId, expectedRevision: paused.jobRevision });
  await coordinator.privateWait(paused.jobId);
  const done = coordinator.get(paused.jobId);
  assert.equal(done.phase, 'completed');
  assert.equal(done.progress.accepted, '20');
});

test('V4 resilience：扫描期间源根突然离线（模拟 SMB 断连）暂停等待恢复而非永久失败', { timeout: 20_000 }, async t => {
  const w = await setupWorkspace(t);
  await mkdir(path.join(w.media, '专辑'), { recursive: true });
  await writeFile(path.join(w.media, '专辑/曲目01.wav'), Buffer.from('合成音频1'), { flag: 'wx' });
  await writeFile(path.join(w.media, '专辑/曲目02.wav'), Buffer.from('合成音频2'), { flag: 'wx' });

  const offlinePath = path.join(w.dir, 'media-offline');
  let detached = false;
  let detachedOnce = false;
  const gate = createScanReadAdmission({ isBusy: () => false, isDisplayBusy: () => false, concurrency: 2 });
  const context = { epoch: randomUUID(), datasetId: w.datasetId };
  const projection: DatasetProjectionPort = {
    async call(command, payload) {
      if (command === 'scanReadAcquire') return gate.acquire(context) as never;
      if (command === 'scanReadWatchRevocation') return gate.watchRevocation(context, (payload as { permitId: string }).permitId) as never;
      if (command === 'scanReadRelease') return gate.release(context, (payload as { permitId: string }).permitId) as never;
      throw new Error(`Unexpected command ${String(command)}`);
    },
  };
  const coordinator = createLocalScanCoordinator({
    repository: w.repository, datasetId: w.datasetId, assertCurrent() {},
    projection,
    reader: createReader(async () => {
      if (!detachedOnce) {
        detachedOnce = true;
        detached = true;
        await rename(w.media, offlinePath);
      }
    }),
  });
  t.after(async () => {
    if (detached) await rename(offlinePath, w.media).catch(() => {});
    await coordinator.close();
    gate.close();
    w.repository.close();
  });

  const started = coordinator.start({ commandId: randomUUID(), libraryRootId: w.root.id, expectedRootRevision: w.root.revision });
  await coordinator.privateWait(started.jobId);
  const paused = coordinator.get(started.jobId);
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.failureCode, null);

  await rename(offlinePath, w.media);
  detached = false;
  coordinator.resume({ commandId: randomUUID(), jobId: paused.jobId, expectedRevision: paused.jobRevision });
  await coordinator.privateWait(paused.jobId);
  const done = coordinator.get(paused.jobId);
  assert.equal(done.phase, 'completed');
  assert.equal(done.progress.accepted, '2');
});

test('V4 resilience：5.67 MiB 大内嵌封面与 64 MiB 预算内文件正常准备并通过批校验，不触发 SCAN_READ_FAILED', { timeout: 20_000 }, async t => {
  const w = await setupWorkspace(t);
  await mkdir(path.join(w.media, '大封面专辑'), { recursive: true });
  await writeFile(path.join(w.media, '大封面专辑/01. HELL.flac'), Buffer.from('fLaC合成大封面音频'), { flag: 'wx' });

  const gate = createScanReadAdmission({ isBusy: () => false, isDisplayBusy: () => false, concurrency: 2 });
  const context = { epoch: randomUUID(), datasetId: w.datasetId };
  const projection: DatasetProjectionPort = {
    async call(command, payload) {
      if (command === 'scanReadAcquire') return gate.acquire(context) as never;
      if (command === 'scanReadWatchRevocation') return gate.watchRevocation(context, (payload as { permitId: string }).permitId) as never;
      if (command === 'scanReadRelease') return gate.release(context, (payload as { permitId: string }).permitId) as never;
      throw new Error(`Unexpected command ${String(command)}`);
    },
  };
  const largeCoverReader: MetadataReaderPort = {
    async read(input, signal) {
      return withCheckedReadonlyMetadataSource(input.root, input.relative, input.expectedSignature, signal!, async () => ({
        status: 'ok' as const,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        fields: { album: '大封面专辑', title: 'HELL', artists: ['测试艺人'] },
        technical: {
          container: 'FLAC' as const, codec: 'FLAC', lossless: true, sampleRateHz: 44100,
          channels: 2, bitsPerSample: 16, durationSeconds: 210, evidence: 'bounded-parser-reported' as const,
        },
        coverEvidence: [{ mime: 'image/jpeg', bytes: 5_946_261, sha256: 'a'.repeat(64), evidence: 'encoded-bytes-magic-and-digest' as const }],
        readEvidence: {
          bytesRead: 6_291_456, readCalls: 3, maxReadBytes: 6_000_000, allocationBytes: 12_582_912,
          elapsedMs: 12, wholeAudioHash: false, wholeAudioDecode: false,
        },
      }));
    },
    async close() {},
  };
  const coordinator = createLocalScanCoordinator({
    repository: w.repository, datasetId: w.datasetId, assertCurrent() {},
    projection, reader: largeCoverReader,
  });
  t.after(async () => {
    await coordinator.close();
    gate.close();
    w.repository.close();
  });

  const started = coordinator.start({ commandId: randomUUID(), libraryRootId: w.root.id, expectedRootRevision: w.root.revision });
  await coordinator.privateWait(started.jobId);
  const done = coordinator.get(started.jobId);
  assert.equal(done.phase, 'completed');
  assert.equal(done.failureCode, null);
  assert.deepEqual(done.progress, { visited: '1', accepted: '1', rejected: '0' });
  const state = w.repository.localScan.privateCurrentFileState(w.root.id, '大封面专辑/01. HELL.flac');
  assert.equal(state?.value.outcome, 'accepted');
});

test('V4 resilience：单文件 WORKER_FAILED 记为单曲跳过而不令整库失败，QUEUE_FULL 退让为 paused', { timeout: 20_000 }, async t => {
  const w = await setupWorkspace(t);
  await mkdir(path.join(w.media, '混合专辑'), { recursive: true });
  await writeFile(path.join(w.media, '混合专辑/01. 正常.wav'), Buffer.from('合成正常音频'), { flag: 'wx' });
  await writeFile(path.join(w.media, '混合专辑/02. 坏文件.wav'), Buffer.from('合成坏文件音频'), { flag: 'wx' });

  const gate = createScanReadAdmission({ isBusy: () => false, isDisplayBusy: () => false, concurrency: 2 });
  const context = { epoch: randomUUID(), datasetId: w.datasetId };
  const projection: DatasetProjectionPort = {
    async call(command, payload) {
      if (command === 'scanReadAcquire') return gate.acquire(context) as never;
      if (command === 'scanReadWatchRevocation') return gate.watchRevocation(context, (payload as { permitId: string }).permitId) as never;
      if (command === 'scanReadRelease') return gate.release(context, (payload as { permitId: string }).permitId) as never;
      throw new Error(`Unexpected command ${String(command)}`);
    },
  };
  let queueFullOnce = true;
  const flakyReader: MetadataReaderPort = {
    async read(input, signal) {
      if (input.relative.includes('01.') && queueFullOnce) {
        queueFullOnce = false;
        return { status: 'failure', code: 'QUEUE_FULL', readEvidence: null };
      }
      if (input.relative.includes('02.')) {
        return { status: 'failure', code: 'WORKER_FAILED', readEvidence: null };
      }
      return createReader().read(input, signal);
    },
    async close() {},
  };
  const coordinator = createLocalScanCoordinator({
    repository: w.repository, datasetId: w.datasetId, assertCurrent() {},
    projection, reader: flakyReader,
  });
  t.after(async () => {
    await coordinator.close();
    gate.close();
    w.repository.close();
  });

  const started = coordinator.start({ commandId: randomUUID(), libraryRootId: w.root.id, expectedRootRevision: w.root.revision });
  await coordinator.privateWait(started.jobId);
  const paused = coordinator.get(started.jobId);
  assert.equal(paused.phase, 'paused');
  assert.equal(paused.failureCode, null);

  coordinator.resume({ commandId: randomUUID(), jobId: paused.jobId, expectedRevision: paused.jobRevision });
  await coordinator.privateWait(paused.jobId);
  const done = coordinator.get(paused.jobId);
  assert.equal(done.phase, 'completed');
  assert.equal(done.failureCode, null);
  assert.deepEqual(done.progress, { visited: '2', accepted: '1', rejected: '1' });
  assert.equal(w.repository.localScan.privateCurrentFileState(w.root.id, '混合专辑/02. 坏文件.wav')?.value.outcome, 'rejected');
});
