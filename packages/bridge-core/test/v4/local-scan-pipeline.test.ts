import { fixtureTemporaryRoot, isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createLocalScanCoordinator } from '../../src/collection/local-scan-coordinator.js';
import { createScanReaderTurn, scheduleScanAlbums } from '../../src/collection/local-scan-settings.js';
import { authorizeSourceDirectory } from '../../src/recording/source-files.js';
import { createScanReadAdmission } from '../../src/library/scan-read-admission.js';
import { RUST_MEDIA_METADATA_PARSER_VERSION, type MetadataReaderPort, type MetadataReadResult } from '../../src/library/metadata-reader-types.js';
import type { DatasetProjectionPort, DatasetProjectionCommand, DatasetProjectionCommandPayloads, DatasetProjectionCommandResults } from '../../src/collection/dataset-owner-protocol.js';

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const metadata = (): MetadataReadResult => ({ status: 'ok', parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION, fields: { album: '合成专辑' },
  technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 48000, channels: 2, bitsPerSample: 16, durationSeconds: 1, evidence: 'bounded-parser-reported' },
  coverEvidence: [], readEvidence: { bytesRead: 0, readCalls: 0, maxReadBytes: 0, allocationBytes: 0, elapsedMs: 0, wholeAudioHash: false, wholeAudioDecode: false } });

function admission(datasetId: string) {
  const gate = createScanReadAdmission({ isBusy: () => false }), context = { datasetId, epoch: randomUUID() };
  const port: DatasetProjectionPort = {
    async call<K extends DatasetProjectionCommand>(command: K, payload: DatasetProjectionCommandPayloads[K]): Promise<DatasetProjectionCommandResults[K]> {
      let result: unknown;
      if (command === 'scanReadAcquire') result = gate.acquire(context);
      else if (command === 'scanReadWatchRevocation') result = await gate.watchRevocation(context, (payload as { permitId: string }).permitId);
      else if (command === 'scanReadRelease') result = gate.release(context, (payload as { permitId: string }).permitId);
      else throw new Error('合成扫描夹具不调用真实服务。');
      return result as DatasetProjectionCommandResults[K];
    },
  };
  return { gate, port };
}

async function fixture(t: TestContext, options: { covers?: boolean; blockAfter?: number; deferAbort?: boolean } = {}) {
  const temporary = process.env.TMPDIR; assert.ok(temporary && path.isAbsolute(temporary));
  if(process.platform==='darwin')assert.ok(temporary==='/Volumes/LifeWeave/Developer/CommandLine/tmp/' || temporary===fixtureTemporaryRoot()
    || isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/'));
  assert.ok((await lstat(temporary)).isDirectory());
  const directory = await mkdtemp(path.join(temporary, 'musicbridge-scan-pipeline-')), media = path.join(directory, 'media');
  await mkdir(media); await mkdir(path.join(media, 'album'));
  for (let index = 0; index < 40; index++) await writeFile(path.join(media, 'album', `${index}.wav`), Buffer.from('合成扫描占位文件'), { flag: 'wx' });
  const file = path.join(directory, 'collection.sqlite'), datasetId = randomUUID();
  let repository = createCollectionRepository({ filePath: file }); repository.localCatalog.roots();
  const source = repository.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repository.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  let admitted = admission(datasetId), blocked = true, calls = 0;
  const artworkReads: boolean[] = [], readRelatives: string[] = [];
  let releaseQuiet!: () => void, observedAbort!: () => void, observedBlocked!: () => void;
  const quiet = new Promise<void>(resolve => { releaseQuiet = resolve; });
  const aborted = new Promise<void>(resolve => { observedAbort = resolve; });
  const readBlocked = new Promise<void>(resolve => { observedBlocked = resolve; });
  const reader: MetadataReaderPort = { async read(input, signal) {
    calls++;
    readRelatives.push(input.relative);
    artworkReads.push(input.includeEmbeddedArtwork !== false);
    if (blocked && calls > (options.blockAfter ?? 18) && !signal?.aborted) {
      observedBlocked(); await new Promise<void>(resolve => signal?.addEventListener('abort', () => {
        observedAbort(); if (options.deferAbort) void quiet.then(resolve); else resolve();
      }, { once: true }));
    }
    if (signal?.aborted) return { status: 'failure', code: 'CANCELLED', readEvidence: null };
    const value = metadata();
    if (value.status === 'ok' && options.covers && input.includeEmbeddedArtwork !== false)
      value.coverEvidence = [{ mime: 'image/png', bytes: 32, sha256: 'a'.repeat(64), evidence: 'encoded-bytes-magic-and-digest' }];
    return value;
  }, async close() {} };
  let coordinator = createLocalScanCoordinator({ repository, datasetId, assertCurrent() {}, reader, projection: admitted.port });
  t.after(async () => { releaseQuiet(); await coordinator.close(); admitted.gate.close(); repository.close(); });
  async function reopen() {
    await coordinator.close(); admitted.gate.close(); repository.close();
    repository = createCollectionRepository({ filePath: file }); repository.localCatalog.roots(); admitted = admission(datasetId); blocked = false;
    coordinator = createLocalScanCoordinator({ repository, datasetId, assertCurrent() {}, reader, projection: admitted.port });
  }
  async function partial() {
    const pending = coordinator.start({ commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision });
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      if (BigInt(coordinator.get(pending.jobId).progress.visited) >= 16n) return coordinator.get(pending.jobId);
      await new Promise<void>(resolve => setTimeout(resolve, 5));
    }
    assert.fail('合成扫描没有提交首个有界前缀。');
  }
  return { media, directory, root, partial, reopen, artworkReads, readRelatives, aborted, readBlocked, releaseQuiet, unblock: () => { blocked = false; },
    coordinator: () => coordinator, repository: () => repository, calls: () => calls };
}

test('V4：单张大专辑可使用两个真实读取槽，完成顺序仍按发现顺序返回', async () => {
  const turn = createScanReaderTurn(2), relatives = Array.from({ length: 16 }, (_, index) => `album/${index}.wav`);
  let active = 0, peak = 0;
  const values = await scheduleScanAlbums(relatives, 12, new AbortController().signal, (relative, signal) => turn.consume(signal, async () => {
    active++; peak = Math.max(peak, active); await nextTurn(); active--; return relative;
  }));
  assert.deepEqual(values, relatives); assert.equal(peak, 2); assert.equal(turn.inspect().active, 0); turn.close();
});

test('V4：取消后真实读取未quiet前仍占槽，排队任务不取得读取许可', async () => {
  const turn = createScanReaderTurn(1), controller = new AbortController(); let release!: () => void, done = false;
  const running = turn.consume(controller.signal, () => new Promise<void>(resolve => { release = resolve; })).finally(() => { done = true; });
  const queued = turn.consume(controller.signal, async () => assert.fail('取消的排队读取不应进入消费。'));
  const rejected = assert.rejects(queued, { name: 'AbortError' }); controller.abort(); await nextTurn();
  assert.equal(done, false); assert.equal(turn.inspect().active, 1); release(); await running; await rejected;
  assert.equal(turn.inspect().active, 0); turn.close();
});

test('V4：同目录已有本轮封面证据后跳过重复提取；没有证据时保留每首候选读取', { timeout: 30_000 }, async t => {
  for (const covers of [false, true]) {
    const f = await fixture(t, { covers, blockAfter: Infinity }), started = await f.partial();
    await f.coordinator().privateWait(started.jobId); assert.equal(f.coordinator().get(started.jobId).progress.accepted, '40');
    assert.equal(f.artworkReads.length, 40);
    if (covers) { assert.ok(f.artworkReads.filter(Boolean).length <= 2); assert.ok(f.artworkReads.includes(false)); }
    else assert.ok(f.artworkReads.every(Boolean));
  }
});

test('V4：部分结果已入原目录；系统让路重开后复用发现清单及已提交或已准备事实', { timeout: 30_000 }, async t => {
  const f = await fixture(t), partial = await f.partial(), before = f.repository().localScan.privatePendingDiscovery(partial.jobId);
  assert.ok(before && before.consumed >= 16); assert.ok(BigInt(partial.progress.visited) < 40n);
  const committed = before.discovery.entries.slice(0, before.consumed);
  assert.ok(committed.every(entry => f.repository().localScan.privateCurrentFileState(f.root.id, entry.relative)?.value.outcome === 'accepted'));
  await f.coordinator().yieldForMedia(); await f.reopen();
  const restored = f.repository().localScan.privatePendingDiscovery(partial.jobId); assert.deepEqual(restored, before);
  // quiet 可留下原 prepare 收据；恢复先重核并提交该批，不应为它重新调用 Reader。
  const retained = new Set([...committed.map(entry => entry.relative), ...f.repository().localScan.privatePreparedBatches(partial.jobId).flatMap(batch => batch.items.map(item => item.relative))]);
  const expectedReads = before.discovery.entries.filter(entry => !retained.has(entry.relative)).map(entry => entry.relative);
  const calls = f.calls(); await f.coordinator().privateRecoverAvailable(); await f.coordinator().privateWait(partial.jobId);
  assert.equal(f.coordinator().get(partial.jobId).phase, 'completed');
  assert.equal(f.coordinator().get(partial.jobId).progress.accepted, '40');
  assert.equal(f.calls() - calls, expectedReads.length);
  assert.deepEqual(f.readRelatives.slice(calls).sort(), expectedReads.sort());
});

test('V4：手动pause跨重启持续保留，ONLINE恢复不会读取；显式resume继续原任务', { timeout: 30_000 }, async t => {
  const f = await fixture(t), partial = await f.partial();
  await f.coordinator().pause({ commandId: randomUUID(), jobId: partial.jobId, expectedRevision: partial.jobRevision });
  await f.reopen(); const calls = f.calls(); await f.coordinator().privateRecoverAvailable();
  assert.equal(f.calls(), calls); const paused = f.coordinator().get(partial.jobId); assert.equal(paused.phase, 'paused');
  f.coordinator().resume({ commandId: randomUUID(), jobId: paused.jobId, expectedRevision: paused.jobRevision });
  await f.coordinator().privateWait(paused.jobId); assert.equal(f.coordinator().get(paused.jobId).phase, 'completed');
});

test('V4：系统中断遇离线保留已提交事实，来源恢复ONLINE后自动继续', { timeout: 30_000 }, async t => {
  const f = await fixture(t), partial = await f.partial(); await f.coordinator().close(); await f.reopen();
  const offline = path.join(f.directory, 'media-offline'); await rename(f.media, offline);
  try { const calls = f.calls(); await f.coordinator().privateRecoverAvailable(); assert.equal(f.calls(), calls); assert.equal(f.coordinator().get(partial.jobId).phase, 'paused'); }
  finally { await rename(offline, f.media); }
  await f.coordinator().privateRecoverAvailable(); await f.coordinator().privateWait(partial.jobId);
  assert.equal(f.coordinator().get(partial.jobId).progress.accepted, '40'); assert.equal(f.coordinator().get(partial.jobId).phase, 'completed');
});

test('V4：并发前台目录读先等扫描真实quiet，整个异步读及最后短静默期不推进扫描', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { deferAbort: true }), partial = await f.partial(), coordinator = f.coordinator();
  await f.readBlocked;
  let now = performance.now(); t.mock.method(performance, 'now', () => now);
  let enterA!: () => void, enterB!: () => void, releaseA!: () => void, releaseB!: () => void;
  const enteredA = new Promise<void>(resolve => { enterA = resolve; }), enteredB = new Promise<void>(resolve => { enterB = resolve; });
  const gateA = new Promise<void>(resolve => { releaseA = resolve; }), gateB = new Promise<void>(resolve => { releaseB = resolve; });
  let actions = 0;
  t.after(() => { releaseA(); releaseB(); });
  const a = coordinator.privateWithForegroundRead(async () => { actions++; enterA(); await gateA; return 'a'; });
  const b = coordinator.privateWithForegroundRead(async () => { actions++; enterB(); await gateB; return 'b'; });
  await f.aborted; await nextTurn(); assert.equal(actions, 0, 'abort信号不是真实Reader/FD quiet。');
  f.releaseQuiet(); await Promise.all([enteredA, enteredB]);
  const paused = coordinator.get(partial.jobId), stamp = f.repository().readonlySnapshotStamp(), calls = f.calls();
  const discovery = f.repository().localScan.privatePendingDiscovery(partial.jobId);
  const prepared = f.repository().localScan.privatePreparedBatches(partial.jobId);
  assert.equal(paused.phase, 'paused'); assert.equal(coordinator.privateReaderTurn().active, 0);
  assert.throws(() => coordinator.start({ commandId: randomUUID(), libraryRootId: f.root.id, expectedRootRevision: f.root.revision }), /前台/);
  assert.throws(() => coordinator.resume({ commandId: randomUUID(), jobId: paused.jobId, expectedRevision: paused.jobRevision }), /前台/);
  now += 10_000; await coordinator.privateRecoverAvailable();
  assert.deepEqual(f.repository().readonlySnapshotStamp(), stamp); assert.equal(f.calls(), calls);
  releaseA(); assert.equal(await a, 'a'); await coordinator.privateRecoverAvailable();
  assert.equal(coordinator.get(paused.jobId).jobRevision, paused.jobRevision, '先完成的读不能释放另一个读的扫描hold。');
  releaseB(); assert.equal(await b, 'b'); await coordinator.privateRecoverAvailable();
  assert.deepEqual(f.repository().readonlySnapshotStamp(), stamp, '最后读完成后grace内仍无扫描状态/发现/prepare/commit写。');
  assert.deepEqual(f.repository().localScan.privatePendingDiscovery(paused.jobId), discovery);
  assert.deepEqual(f.repository().localScan.privatePreparedBatches(paused.jobId), prepared);
  now += 5_001; f.unblock(); await coordinator.privateRecoverAvailable(); await coordinator.privateWait(paused.jobId);
  const completed = coordinator.get(paused.jobId);
  assert.equal(completed.jobId, partial.jobId); assert.equal(completed.phase, 'completed'); assert.equal(completed.progress.accepted, '40');
});

test('V4：前台目录读等待先入场的人工控制，且不自动恢复人工暂停', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { deferAbort: true }), partial = await f.partial(), coordinator = f.coordinator();
  await f.readBlocked;
  let now = performance.now(); t.mock.method(performance, 'now', () => now);
  const current = coordinator.get(partial.jobId);
  const pausing = coordinator.pause({ commandId: randomUUID(), jobId: current.jobId, expectedRevision: current.jobRevision });
  await f.aborted;
  let entered = false;
  const reading = coordinator.privateWithForegroundRead(async () => { entered = true; });
  await nextTurn(); assert.equal(entered, false, '先入场control尚未quiet时不能捕获目录修订。');
  f.releaseQuiet(); await pausing; await reading;
  const paused = coordinator.get(partial.jobId), calls = f.calls();
  assert.equal(entered, true); assert.equal(paused.phase, 'paused');
  now += 5_001; f.unblock(); await coordinator.privateRecoverAvailable();
  assert.equal(f.calls(), calls); assert.equal(coordinator.get(paused.jobId).jobRevision, paused.jobRevision);
});

test('V4：foreground quiet期间close拒绝action，真Reader收口后所有等待者结束', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { deferAbort: true }); await f.partial(); await f.readBlocked;
  const coordinator = f.coordinator(); let entered = false;
  const reading = coordinator.privateWithForegroundRead(async () => { entered = true; });
  const rejected = assert.rejects(reading, /关闭/);
  await f.aborted; const closing = coordinator.close();
  f.releaseQuiet(); await Promise.all([closing, rejected]); assert.equal(entered, false);
  await assert.rejects(coordinator.privateWithForegroundRead(async () => { entered = true; }), /关闭/);
  assert.equal(entered, false);
});

test('V4：人工明确恢复可打断grace，下一轮前台读必须重新quiet', { timeout: 30_000 }, async t => {
  const f = await fixture(t), partial = await f.partial(), coordinator = f.coordinator();
  await coordinator.privateWithForegroundRead(async () => {});
  const paused = coordinator.get(partial.jobId);
  coordinator.resume({ commandId: randomUUID(), jobId: paused.jobId, expectedRevision: paused.jobRevision });
  await f.readBlocked;
  await coordinator.privateWithForegroundRead(async () => {
    assert.equal(coordinator.get(paused.jobId).phase, 'paused');
    assert.equal(coordinator.privateReaderTurn().active, 0);
  });
});

test('V4：watch自动失效不忙退或丢重扫，等最后前台读归还后重核并启动', { timeout: 30_000 }, async t => {
  const f = await fixture(t); await f.partial(); const coordinator = f.coordinator();
  let releaseA!: () => void, releaseB!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gateA = new Promise<void>(resolve => { releaseA = resolve; }), gateB = new Promise<void>(resolve => { releaseB = resolve; });
  t.after(() => { releaseA(); releaseB(); });
  const a = coordinator.privateWithForegroundRead(async () => { entered(); await gateA; });
  const b = coordinator.privateWithForegroundRead(async () => { await gateB; });
  await ready; let revalidated = 0;
  const watch = coordinator.privateAfterForeground(() => {
    revalidated++; const root = f.repository().localCatalog.root(f.root.id);
    return coordinator.start({ commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision });
  });
  await nextTurn(); assert.equal(revalidated, 0);
  releaseA(); await a; await nextTurn(); assert.equal(revalidated, 0, '还有另一目录读，不提前执行watch写。');
  releaseB(); await b; const started = await watch;
  assert.equal(revalidated, 1); assert.equal(started.libraryRootId, f.root.id);
  await coordinator.privateWithForegroundRead(async () => { assert.equal(coordinator.privateReaderTurn().active, 0); });
});

test('V4：等待前台归还的watch在close时明确结束，绝不迟到启动', { timeout: 30_000 }, async t => {
  const f = await fixture(t); await f.partial(); const coordinator = f.coordinator();
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => { release(); });
  const reading = coordinator.privateWithForegroundRead(async () => { entered(); await gate; });
  await ready; let wrote = false;
  const rejected = assert.rejects(coordinator.privateAfterForeground(() => { wrote = true; }), /关闭/);
  await coordinator.close(); await rejected; release(); await reading; assert.equal(wrote, false);
});

test('V4：前台读失败也归还hold，短静默后仅恢复原系统暂停任务', { timeout: 30_000 }, async t => {
  const f = await fixture(t), partial = await f.partial(), coordinator = f.coordinator();
  let now = performance.now(); t.mock.method(performance, 'now', () => now);
  await assert.rejects(coordinator.privateWithForegroundRead(async () => { throw new Error('synthetic-read-failed'); }), /synthetic-read-failed/);
  const paused = coordinator.get(partial.jobId); assert.equal(paused.phase, 'paused');
  const calls = f.calls(); await coordinator.privateRecoverAvailable(); assert.equal(f.calls(), calls);
  now += 5_001; f.unblock(); await coordinator.privateRecoverAvailable(); await coordinator.privateWait(paused.jobId);
  assert.equal(coordinator.get(paused.jobId).phase, 'completed'); assert.equal(coordinator.get(paused.jobId).progress.accepted, '40');
});
