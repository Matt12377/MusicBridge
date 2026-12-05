import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { fstatSync, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MetadataReadBudget, MetadataReaderLifecycle, MetadataReaderPort, MetadataReadResult } from '../src/library/metadata-reader-types.js';
import { DEFAULT_METADATA_READ_BUDGET, RUST_MEDIA_METADATA_PARSER_VERSION } from '../src/library/metadata-reader-types.js';
import type { RustMediaWorkerPool, RustMetadataReadResult } from '../src/library/rust-media-worker.js';
import type { ScanPreparedBatch } from '../src/collection/local-scan-store.js';
import type { DatasetProjectionPort, DatasetProjectionCommand, DatasetProjectionCommandPayloads,
  DatasetProjectionCommandResults } from '../src/collection/dataset-owner-protocol.js';
import { loadFreshMetadataReader } from './helpers/mbrs003-audio-fixtures.js';

// 原 Reader.close 只归还本 Reader；全部用例收尾后关闭同一 fresh dist 的常驻池。
after(async () => {
  const workers = await import(new URL('../dist/library/rust-media-worker.js', import.meta.url).href) as typeof import('../src/library/rust-media-worker.js');
  await workers.closeRustMediaWorkerPool();
});

// 只生成自有合成媒体；不读取普通 App 曲库、不改标签、不把有限兼容证明当作整曲可播放验收。
const OLD_PARSER = 'music-metadata-11.15.0/mbrs003-v1';
const NEW_PARSER = RUST_MEDIA_METADATA_PARSER_VERSION;
const frames = 4800, sampleRate = 48000, channels = 2, bits = 24, blockAlign = channels * bits / 8;
const expectedTags = Object.freeze({ title: '合成 ID3 标题', artist: '合成 ID3 艺人', album: '合成 INFO 专辑' });
const ordinaryTags = Object.freeze({ title: '合成普通 INFO 标题', artist: '合成普通 INFO 艺人', album: '合成普通 INFO 专辑' });
const expectedFields = Object.freeze({ ...expectedTags, artists: [expectedTags.artist], albumArtists: [] });
const ordinaryFields = Object.freeze({ ...ordinaryTags, artists: [ordinaryTags.artist], albumArtists: [] });
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function chunk(id: string, payload: Buffer, declaredBytes = payload.length): Buffer {
  assert.equal(Buffer.byteLength(id, 'ascii'), 4);
  const header = Buffer.alloc(8); header.write(id, 0, 'ascii'); header.writeUInt32LE(declaredBytes, 4);
  return Buffer.concat([header, payload, ...(payload.length % 2 ? [Buffer.alloc(1)] : [])]);
}
function riff(chunks: readonly Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), ...chunks]), header = Buffer.alloc(8);
  header.write('RIFF', 0, 'ascii'); header.writeUInt32LE(body.length, 4); return Buffer.concat([header, body]);
}
function format(extensible: boolean): Buffer {
  const bytes = Buffer.alloc(extensible ? 40 : 16);
  bytes.writeUInt16LE(extensible ? 0xfffe : 1, 0); bytes.writeUInt16LE(channels, 2);
  bytes.writeUInt32LE(sampleRate, 4); bytes.writeUInt32LE(sampleRate * blockAlign, 8);
  bytes.writeUInt16LE(blockAlign, 12); bytes.writeUInt16LE(bits, 14);
  if (extensible) {
    bytes.writeUInt16LE(22, 16); bytes.writeUInt16LE(bits, 18); bytes.writeUInt32LE(3, 20);
    Buffer.from('0100000000001000800000aa00389b71', 'hex').copy(bytes, 24);
  }
  return chunk('fmt ', bytes);
}
function syncsafe(value: number): Buffer {
  assert.equal(Number.isSafeInteger(value) && value >= 0 && value < 0x10000000, true);
  return Buffer.from([(value >>> 21) & 0x7f, (value >>> 14) & 0x7f, (value >>> 7) & 0x7f, value & 0x7f]);
}
function id3Frame(id: string, text: string): Buffer {
  const payload = Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]);
  return Buffer.concat([Buffer.from(id, 'ascii'), syncsafe(payload.length), Buffer.alloc(2), payload]);
}
function id3(): Buffer {
  const body = Buffer.concat([id3Frame('TIT2', expectedTags.title), id3Frame('TPE1', expectedTags.artist)]);
  const tag = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([4, 0, 0]), syncsafe(body.length), body]);
  return chunk('ID3 ', tag);
}
function info(tags: Readonly<Record<string, string>>): Buffer {
  return chunk('LIST', Buffer.concat([Buffer.from('INFO', 'ascii'), ...Object.entries(tags).map(([id, value]) =>
    chunk(id, Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])])))]));
}
const pcm = Buffer.alloc(frames * blockAlign);
function taggedWave(emptyLists: number): Buffer {
  const fact = Buffer.alloc(4); fact.writeUInt32LE(frames);
  // 真实拒绝样本的形状：extensible fmt/data/fact/空 LIST/ID3/普通 INFO。
  // 完整 PCM GUID 决定编码事实；空 LIST 兼容仍不授予真实播放或源写资格。
  return riff([format(true), chunk('data', pcm), chunk('fact', fact),
    ...(emptyLists > 0 ? [chunk('LIST', Buffer.alloc(0))] : []), id3(),
    ...(emptyLists > 1 ? [chunk('LIST', Buffer.alloc(0))] : []), info({ IPRD: expectedTags.album })]);
}
function ordinaryWave(): Buffer {
  return riff([format(false), chunk('data', pcm), info({ INAM: ordinaryTags.title, IART: ordinaryTags.artist, IPRD: ordinaryTags.album })]);
}

async function modules() {
  const reader = await loadFreshMetadataReader();
  // 能力品牌与物理锁只使用同一次 fresh dist；不把 src/dist 两个实例拼成真资源闭环。
  const files = await import(new URL('../dist/recording/source-files.js', import.meta.url).href) as typeof import('../src/recording/source-files.js');
  const repository = await import(new URL('../dist/collection/repository.js', import.meta.url).href) as typeof import('../src/collection/repository.js');
  const scanner = await import(new URL('../dist/collection/local-scan-coordinator.js', import.meta.url).href) as typeof import('../src/collection/local-scan-coordinator.js');
  const admission = await import(new URL('../dist/library/scan-read-admission.js', import.meta.url).href) as typeof import('../src/library/scan-read-admission.js');
  const locks = await import(new URL('../dist/stream/physical-resource-locks.js', import.meta.url).href) as typeof import('../src/stream/physical-resource-locks.js');
  const workers = await import(new URL('../dist/library/rust-media-worker.js', import.meta.url).href) as typeof import('../src/library/rust-media-worker.js');
  return { reader, files, repository, scanner, admission, locks, workers };
}
function metadataIdentity(stat: Stats): Readonly<Record<string, string>> {
  return Object.fromEntries(['dev', 'ino', 'size', 'mode', 'uid', 'gid', 'nlink', 'mtimeMs', 'ctimeMs', 'birthtimeMs'].map(key =>
    [key, String(stat[key as keyof typeof stat])]));
}
function closedFd(fd: number): boolean {
  try { fstatSync(fd); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EBADF'; }
}
interface RustReadObservation {
  startedAt: number; settledAt: number; readCalls: number; pendingReads: number;
  bytesRead: number; requestedBytes: number; maxReadBytes: number; rangesValid: boolean;
  budget: Readonly<MetadataReadBudget>; result?: RustMetadataReadResult;
}
function observeRustReads(t: TestContext, pool: RustMediaWorkerPool) {
  const actual = pool.readMetadata.bind(pool), calls: RustReadObservation[] = [], order = new WeakMap<MetadataReaderLifecycle, number>();
  let sequence = 0;
  // 只观察真实常驻池；原解析与每次有界只读 RPC 都实际执行，不合成 worker-exit。
  t.mock.method(pool, 'readMetadata', async (...[input, signal]: Parameters<RustMediaWorkerPool['readMetadata']>) => {
    const call: RustReadObservation = { startedAt: ++sequence, settledAt: 0, readCalls: 0, pendingReads: 0,
      bytesRead: 0, requestedBytes: 0, maxReadBytes: 0, rangesValid: true, budget: { ...input.budget } }; calls.push(call);
    try {
      call.result = await actual({ ...input, async read(offset, length) {
        call.readCalls++; call.pendingReads++;
        call.requestedBytes += length; call.maxReadBytes = Math.max(call.maxReadBytes, length);
        call.rangesValid &&= Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length > 0 && offset + length <= input.size;
        try { const bytes = await input.read(offset, length); call.bytesRead += bytes.length; return bytes; } finally { call.pendingReads--; }
      } }, signal);
      return call.result;
    } finally { call.settledAt = ++sequence; }
  });
  return { calls, mark(event: MetadataReaderLifecycle) { order.set(event, ++sequence); },
    at(event: MetadataReaderLifecycle) { return order.get(event) ?? -1; },
    assertQuiet() { assert.ok(calls.every(call => call.settledAt > call.startedAt && call.pendingReads === 0), 'Reader close 必须 join 真实 Rust 任务及在途只读 RPC'); } };
}
function actualQuiet(events: readonly MetadataReaderLifecycle[], result: MetadataReadResult, rust: ReturnType<typeof observeRustReads>, firstCall: number): void {
  const calls = rust.calls.slice(firstCall); assert.equal(calls.length, 1, '每次实际读取须恰好调用一次真实 Rust 解析');
  const call = calls[0]!; assert.ok(call.result); assert.ok(call.readCalls > 0); assert.equal(call.pendingReads, 0);
  assert.equal(call.rangesValid, true); assert.ok(call.bytesRead > 0 && call.bytesRead <= call.requestedBytes);
  assert.ok(call.requestedBytes <= call.budget.totalReadBytes); assert.ok(call.maxReadBytes <= call.budget.singleReadBytes);
  assert.ok(call.maxReadBytes <= call.budget.singleAllocationBytes, 'Node 每次真实只读 RPC 的分配不能超过传入预算');
  const { performance: _performance, ...actual } = call.result; assert.deepEqual(result, actual);
  if (result.status === 'failure') assert.equal(result.readEvidence, null, '真实 Rust 失败合同不公开解析器的分配或读取统计');
  const acquired = events.filter((event): event is Extract<MetadataReaderLifecycle, { type: 'lease-acquired' | 'lease-released' }> => event.type === 'lease-acquired');
  const released = events.filter(event => event.type === 'lease-released'), completed = events.filter(event => event.type === 'read-complete');
  const phases = events.filter(event => event.type === 'metadata-phase');
  assert.equal(acquired.length, 1); assert.equal(released.length, 1); assert.equal(completed.length, 1);
  assert.deepEqual(phases.map(event => [event.stage, event.state, event.backend]), [
    ['read', 'start', 'rust-media-worker'], ['parse', 'start', 'rust-media-worker'],
    ['read', result.status === 'ok' ? 'complete' : 'error', 'rust-media-worker'], ['parse', result.status === 'ok' ? 'complete' : 'error', 'rust-media-worker'],
  ]);
  assert.equal(new Set(phases.map(event => event.readId)).size, 1);
  const timeline = [rust.at(acquired[0]!), rust.at(phases[0]!), rust.at(phases[1]!), call.startedAt, call.settledAt,
    rust.at(phases[2]!), rust.at(phases[3]!), rust.at(released[0]!), rust.at(completed[0]!)];
  assert.ok(timeline.every((at, index) => at > 0 && (index === 0 || at > timeline[index - 1]!)),
    '真实 Rust 任务与只读 RPC 完成后才释放原 FD，最后返回本次读取；失败也不能提前放掉保护');
  assert.equal(released[0]!.type === 'lease-released' && released[0]!.fd === acquired[0]!.fd, true);
  assert.equal(closedFd(acquired[0]!.fd), true);
  assert.equal(completed[0]!.type === 'read-complete' && completed[0]!.status === result.status, true);
}
function success(result: MetadataReadResult): Extract<MetadataReadResult, { status: 'ok' }> {
  assert.equal(result.status, 'ok', '有限空 LIST 兼容必须真正完成解析');
  return result;
}
function bounded(result: MetadataReadResult): void {
  if (result.status === 'failure') { assert.equal(result.readEvidence, null); return; }
  assert.ok(result.readEvidence);
  assert.equal(result.readEvidence.bytesRead > 0 && result.readEvidence.bytesRead <= 32 * 1024 * 1024, true);
  assert.equal(result.readEvidence.maxReadBytes <= 8 * 1024 * 1024, true);
  assert.equal(result.readEvidence.allocationBytes <= 64 * 1024 * 1024, true);
  assert.equal(result.readEvidence.wholeAudioHash, false); assert.equal(result.readEvidence.wholeAudioDecode, false);
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function fixture(t: TestContext, sourceFiles: Readonly<Record<string, Buffer>>) {
  const m = await modules(), rust = observeRustReads(t, m.workers.getRustMediaWorkerPool()), temporary = process.env.TMPDIR;
  assert.ok(temporary && path.isAbsolute(temporary), 'Root 必须提供外置 FIX/tmp');
  assert.equal(await realpath(temporary), temporary);
  const parent = await lstat(temporary);
  assert.equal(parent.isDirectory() && !parent.isSymbolicLink(), true);
  assert.equal(parent.mode & 0o777, 0o700); assert.equal(parent.uid, process.getuid!());
  const directory = await mkdtemp(path.join(temporary, 'local-library-wave-empty-list-'));
  await chmod(directory, 0o700);
  const media = path.join(directory, 'media'); await mkdir(media, { mode: 0o700 });
  const originals = new Map<string, { bytes: Buffer; sha256: string; identity: Readonly<Record<string, string>>; signature: string }>();
  const cleanups: (() => void | Promise<void>)[] = [], beforeClaims = m.locks.physicalResourceLocks.combinedSnapshot();
  let root: Awaited<ReturnType<typeof m.files.authorizeSourceDirectory>> & { id: string } | undefined;
  const unchanged = async () => {
    for (const [relative, before] of originals) {
      const file = path.join(media, relative), after = await lstat(file), bytes = await readFile(file);
      assert.deepEqual(metadataIdentity(after), before.identity, '只读解析不能改变真实源身份或元数据');
      assert.deepEqual(bytes, before.bytes); assert.equal(hash(bytes), before.sha256);
      assert.ok(root);
      assert.equal((await m.files.readonlySourceCandidateMetadata(root, relative)).signature, before.signature);
    }
  };
  t.after(async () => {
    const errors: unknown[] = [];
    for (const cleanup of [...cleanups].reverse()) try { await cleanup(); } catch (error) { errors.push(error); }
    try { rust.assertQuiet(); await unchanged(); assert.deepEqual(m.locks.physicalResourceLocks.combinedSnapshot(), beforeClaims); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, '合成 WAV 的 FD、资源保护或原字节未完成真实收口。');
  });
  for (const [relative, bytes] of Object.entries(sourceFiles)) {
    assert.equal(/^[a-z0-9-]+\.wav$/u.test(relative), true);
    const file = path.join(media, relative); await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
    const stat = await lstat(file); assert.equal(stat.isFile() && !stat.isSymbolicLink(), true);
    assert.equal(stat.nlink, 1); assert.equal(stat.mode & 0o777, 0o600);
    originals.set(relative, { bytes: Buffer.from(bytes), sha256: hash(bytes), identity: metadataIdentity(stat), signature: '' });
  }
  root = { ...await m.files.authorizeSourceDirectory(media), id: randomUUID() };
  for (const [relative, before] of originals) before.signature = (await m.files.readonlySourceCandidateMetadata(root, relative)).signature;
  const input = (relative: string) => {
    const original = originals.get(relative); assert.ok(original); assert.ok(root);
    return { root, relative, expectedSignature: original.signature };
  };
  return { m, rust, directory, media, root, originals, input, unchanged, addCleanup: (cleanup: () => void | Promise<void>) => cleanups.push(cleanup) };
}
function openedReader(f: Fixture) {
  const events: MetadataReaderLifecycle[] = [], reader = f.m.reader.createMetadataReader({ onLifecycle(event) { events.push(event); f.rust.mark(event); } });
  f.addCleanup(async () => { const closing = reader.close(); assert.equal(reader.close(), closing); await closing; f.rust.assertQuiet(); });
  return { reader, events, async read(relative: string) {
    const first = events.length, firstCall = f.rust.calls.length, result = await reader.read(f.input(relative));
    actualQuiet(events.slice(first), result, f.rust, firstCall);
    assert.deepEqual(f.rust.calls[firstCall]!.budget, DEFAULT_METADATA_READ_BUDGET); bounded(result); return result;
  } };
}

test('本地 WAV 空 LIST：固定 Worker 保留后续 ID3/INFO 与准确 PCM 参数、原字节', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { 'control.wav': taggedWave(0), 'empty.wav': taggedWave(1), 'two-empty.wav': taggedWave(2) });
  const actual = openedReader(f), control = success(await actual.read('control.wav'));
  assert.deepEqual(control.fields, expectedFields);
  assert.deepEqual(control.technical, { container: 'WAVE', codec: 'PCM', lossless: true,
    sampleRateHz: sampleRate, channels, bitsPerSample: bits, durationSeconds: frames / sampleRate, evidence: 'bounded-parser-reported' });
  for (const relative of ['empty.wav', 'two-empty.wav']) {
    const value = success(await actual.read(relative));
    assert.deepEqual(value.fields, expectedFields, 'ID3 的 title/artist 和之后 INFO 的 album 及原多值艺人必须完整保留');
    assert.deepEqual(value.technical, control.technical, '空 LIST 不改变完整 fmt/GUID 读到的技术事实');
    assert.deepEqual(value.coverEvidence, control.coverEvidence); assert.deepEqual(value.coverEvidence, []);
    assert.equal(value.parserVersion, NEW_PARSER);
  }
  await f.unchanged();
});

test('本地 WAV 旧 v3 已接受错格式：v4 实际重读、身份与人工覆盖保留、历史回执不动且冷开复用', { timeout: 60_000 }, async t => {
  const relative = 'accepted-v3.wav', historicalParser = 'music-metadata-11.15.0/mbrs003-v3';
  const f = await fixture(t, { [relative]: taggedWave(1) }), database = path.join(f.directory, 'accepted-v3.sqlite'), datasetId = randomUUID();
  let activeRepo: ReturnType<Fixture['m']['repository']['createCollectionRepository']> | undefined;
  let activeSession: ReturnType<typeof scanSession> | undefined;
  f.addCleanup(async () => {
    if (activeSession) { const current = activeSession; activeSession = undefined; activeRepo = undefined; await current.close(); }
    else if (activeRepo) { const current = activeRepo; activeRepo = undefined; current.close(); }
  });
  const seed = f.m.repository.createCollectionRepository({ filePath: database }); activeRepo = seed;
  const source = seed.sources.authorize(randomUUID(), await f.m.files.authorizeSourceDirectory(f.media));
  const root = seed.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const startCommand = randomUUID(), resumeCommand = randomUUID(), prepareCommand = randomUUID(), commitCommand = randomUUID();
  const started = seed.localScan.start({ commandId: startCommand, datasetId, libraryRootId: root.id,
    expectedRootRevision: root.revision, parserVersion: historicalParser }).job;
  const running = seed.localScan.resume({ commandId: resumeCommand, jobId: started.jobId, expectedRevision: started.jobRevision });
  const signature = f.originals.get(relative)!.signature;
  // 通过原 store/journal 建立明确的合成历史错事实；不宣称运行过历史 Worker 或读取普通数据库。
  const historicalBatch: ScanPreparedBatch = { batchId: randomUUID(), jobId: running.jobId, expectedJobRevision: running.jobRevision,
    checkpointBefore: running.checkpointRef, items: [{ relative, signature, parserVersion: historicalParser, outcome: 'accepted',
      fields: expectedTags, failureCode: null, reused: false, readFacts: {
        technical: { container: 'WAVE', codec: 'non-PCM (65534)', lossless: false, sampleRateHz: sampleRate, channels,
          bitsPerSample: bits, durationSeconds: frames / sampleRate, evidence: 'bounded-parser-reported' }, coverEvidence: [],
        readEvidence: { bytesRead: 64, readCalls: 1, maxReadBytes: 64, allocationBytes: 128, elapsedMs: 1, wholeAudioHash: false, wholeAudioDecode: false },
      } }], frontier: [], completed: true };
  seed.localScan.privatePrepareBatch({ commandId: prepareCommand, jobId: running.jobId, batch: historicalBatch });
  const historicalJob = seed.localScan.privateCommitBatch({ commandId: commitCommand, jobId: running.jobId,
    batchId: historicalBatch.batchId, expectedRevision: running.jobRevision });
  const historicalState = seed.localScan.privateFileState(root.id, relative); assert.ok(historicalState);
  assert.equal(historicalState.value.outcome, 'accepted'); assert.equal(historicalState.value.parserVersion, historicalParser);
  assert.equal(historicalState.value.readFacts?.technical.codec, 'non-PCM (65534)');
  assert.ok(historicalState.value.trackId && historicalState.value.assetId);
  const oldTrack = seed.localCatalog.track(historicalState.value.trackId), oldAsset = seed.localCatalog.asset(historicalState.value.assetId);
  const override = seed.localCatalog.overrideMetadata({ commandId: randomUUID(), trackId: oldTrack.id, expectedRevision: null,
    fields: { title: '人工标题必须保留', album: '人工专辑必须保留' } });
  const historicalObservations = seed.localCatalog.observations(oldTrack.id);
  const receiptCommands = [startCommand, resumeCommand, prepareCommand, commitCommand];
  const oldReceipts = receiptCommands.map(command => seed.localScan.receipt(command)); assert.ok(oldReceipts.every(Boolean));
  seed.close(); activeRepo = undefined;

  const repo = f.m.repository.createCollectionRepository({ filePath: database }); activeRepo = repo;
  assert.deepEqual(repo.localScan.privateFileState(root.id, relative), historicalState);
  assert.deepEqual(repo.localCatalog.metadata(oldTrack.id).override, override);
  activeSession = scanSession(f, repo, datasetId); const next = activeSession;
  assert.equal(next.observations.length, 0, '冷打开本身不读取或批改旧事实');
  const job = next.coordinator.start({ commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision });
  await next.coordinator.privateWait(job.jobId);
  assert.deepEqual(next.coordinator.get(job.jobId).progress, { visited: '1', accepted: '1', rejected: '0' });
  assert.equal(next.observations.length, 1, '旧 v3 已 accepted 同签名也必须真正进入新固定 Worker');
  const parsed = success(next.observations[0]!.result); assert.equal(parsed.parserVersion, NEW_PARSER);
  assert.equal(parsed.technical.codec, 'PCM'); assert.equal(parsed.technical.lossless, true);
  const state = repo.localScan.privateFileState(root.id, relative); assert.ok(state);
  assert.equal(state.value.signature, signature); assert.equal(state.value.parserVersion, NEW_PARSER);
  assert.equal(state.value.assetId, oldAsset.id); assert.equal(state.value.trackId, oldTrack.id);
  assert.deepEqual(state.value.readFacts, { technical: parsed.technical, coverEvidence: parsed.coverEvidence, readEvidence: parsed.readEvidence });
  const asset = repo.localCatalog.asset(oldAsset.id), track = repo.localCatalog.track(oldTrack.id), metadata = repo.localCatalog.metadata(oldTrack.id);
  assert.deepEqual(track, oldTrack); assert.equal(asset.libraryRootId, oldAsset.libraryRootId); assert.equal(asset.sourceRootId, oldAsset.sourceRootId);
  assert.equal(repo.localCatalog.privateAssetLocator(asset.id).relative, relative);
  assert.equal(BigInt(asset.fileRevision) > BigInt(oldAsset.fileRevision), true, '新解析事实推进既有资产修订，不另造实体');
  assert.deepEqual(metadata.override, override); assert.deepEqual(metadata.raw, expectedFields);
  assert.deepEqual(metadata.effective, { ...expectedFields, ...override.fields });
  const observations = repo.localCatalog.observations(oldTrack.id);
  assert.deepEqual(observations.slice(0, historicalObservations.length), historicalObservations);
  assert.equal(observations.length, historicalObservations.length + 1); assert.equal(observations.at(-1)!.parserVersion, NEW_PARSER);
  assert.deepEqual(repo.localScan.get(historicalJob.jobId), historicalJob);
  assert.deepEqual(receiptCommands.map(command => repo.localScan.receipt(command)), oldReceipts);
  await next.close(); activeSession = undefined; activeRepo = undefined;

  const cold = f.m.repository.createCollectionRepository({ filePath: database }); activeRepo = cold;
  assert.deepEqual(cold.localScan.privateFileState(root.id, relative), state);
  assert.deepEqual(cold.localCatalog.asset(asset.id), asset); assert.deepEqual(cold.localCatalog.track(track.id), track);
  assert.deepEqual(cold.localCatalog.metadata(track.id), metadata); assert.deepEqual(cold.localCatalog.observations(track.id), observations);
  activeSession = scanSession(f, cold, datasetId); const again = activeSession;
  const reused = again.coordinator.start({ commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision });
  await again.coordinator.privateWait(reused.jobId);
  assert.equal(again.observations.length, 0); assert.equal(again.rustCalls, 0);
  assert.deepEqual(cold.localScan.privateFileState(root.id, relative)!.value, state.value);
  assert.deepEqual(cold.localCatalog.asset(asset.id), asset); assert.deepEqual(cold.localCatalog.track(track.id), track);
  assert.deepEqual(cold.localCatalog.metadata(track.id), metadata); assert.deepEqual(cold.localCatalog.observations(track.id), observations);
  assert.deepEqual(cold.localScan.get(historicalJob.jobId), historicalJob);
  assert.deepEqual(receiptCommands.map(command => cold.localScan.receipt(command)), oldReceipts);
  assert.deepEqual(again.admission.resourceCounts(), { permits: 0, revoked: 0, watches: 0, timers: 0, closed: false });
  await again.close(); activeSession = undefined; activeRepo = undefined;
  await f.unchanged();
});

test('本地 WAV 普通 LIST：真实 INFO 标签及 PCM 参数保持原语义', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { 'ordinary.wav': ordinaryWave() }), actual = openedReader(f);
  const value = success(await actual.read('ordinary.wav'));
  assert.deepEqual(value.fields, ordinaryFields); assert.deepEqual(value.coverEvidence, []);
  assert.deepEqual(value.technical, { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: sampleRate, channels,
    bitsPerSample: bits, durationSeconds: frames / sampleRate, evidence: 'bounded-parser-reported' });
  await f.unchanged();
});

test('本地 WAV 空 LIST 兼容不能放过越界、截断或非零短 LIST', { timeout: 30_000 }, async t => {
  const valid = ordinaryWave();
  const invalid: Record<string, Buffer> = {
    'truncated.wav': valid.subarray(0, valid.length - 12),
    'list-overrun.wav': riff([format(false), chunk('data', pcm), chunk('LIST', Buffer.from('INFO'), 1_000_000)]),
    'audio-overrun.wav': riff([format(false), chunk('data', pcm, pcm.length + 1_000_000)]),
    'empty-list-followed-overrun.wav': riff([format(true), chunk('data', pcm), chunk('LIST', Buffer.alloc(0)), chunk('LIST', Buffer.from('INFO'), 1_000_000)]),
  };
  for (const length of [1, 2, 3]) invalid[`short-list-${length}.wav`] = riff([
    format(false), chunk('data', pcm), chunk('LIST', Buffer.alloc(length)), id3(), info({ IPRD: expectedTags.album }),
  ]);
  const f = await fixture(t, { ...invalid, 'valid-after.wav': ordinaryWave() }), actual = openedReader(f);
  for (const relative of Object.keys(invalid)) {
    const value = await actual.read(relative); assert.equal(value.status, 'failure');
    if (value.status === 'failure') assert.equal(value.code, 'PARSE_FAILED', '只容忍已验界的零长可选块，不弱化负 ignore 或 RIFF 边界');
  }
  assert.deepEqual(success(await actual.read('valid-after.wav')).fields, ordinaryFields, '坏容器不能污染下一真实 Worker');
  await f.unchanged();
});

function scanSession(f: Fixture, repo: ReturnType<Fixture['m']['repository']['createCollectionRepository']>, datasetId: string) {
  const context = { datasetId, epoch: randomUUID() }, admission = f.m.admission.createScanReadAdmission({ isBusy: () => false });
  const projection: DatasetProjectionPort = {
    async call<K extends DatasetProjectionCommand>(command: K, payload: DatasetProjectionCommandPayloads[K]): Promise<DatasetProjectionCommandResults[K]> {
      let result: unknown;
      if (command === 'scanReadAcquire') result = admission.acquire(context);
      else if (command === 'scanReadWatchRevocation') result = await admission.watchRevocation(context, (payload as { permitId: string }).permitId);
      else if (command === 'scanReadRelease') result = admission.release(context, (payload as { permitId: string }).permitId);
      else throw new Error('合成扫描只接原真实准入，不构造媒体、Roon 或其他投影事实。');
      return result as DatasetProjectionCommandResults[K];
    },
  };
  const events: MetadataReaderLifecycle[] = [], observations: { relative: string; result: MetadataReadResult }[] = [];
  const firstSessionCall = f.rust.calls.length;
  const actual = f.m.reader.createMetadataReader({ onLifecycle(event) { events.push(event); f.rust.mark(event); } });
  const reader: MetadataReaderPort = {
    async read(input, signal) {
      const first = events.length, firstCall = f.rust.calls.length, result = await actual.read(input, signal);
      actualQuiet(events.slice(first), result, f.rust, firstCall);
      assert.deepEqual(f.rust.calls[firstCall]!.budget, DEFAULT_METADATA_READ_BUDGET); bounded(result); observations.push({ relative: input.relative, result }); return result;
    }, close: () => actual.close(),
  };
  const coordinator = f.m.scanner.createLocalScanCoordinator({ repository: repo, datasetId,
    assertCurrent() { repo.readonlySnapshotStamp(); }, projection, reader });
  return { coordinator, admission, events, observations, get rustCalls() { return f.rust.calls.length - firstSessionCall; }, async close() {
    try { await coordinator.close(); const closing = actual.close(); assert.equal(actual.close(), closing); await closing; f.rust.assertQuiet(); }
    finally { admission.close(); repo.close(); }
  } };
}

test('本地 WAV 旧 v1 失败记录：新版本真实增量读入标签和技术事实、单作者持久与冷恢复', { timeout: 60_000 }, async t => {
  const relative = 'legacy-empty.wav', f = await fixture(t, { [relative]: taggedWave(1) });
  const database = path.join(f.directory, 'collection.sqlite'), datasetId = randomUUID();
  let activeRepo: ReturnType<Fixture['m']['repository']['createCollectionRepository']> | undefined;
  let activeSession: ReturnType<typeof scanSession> | undefined;
  f.addCleanup(async () => {
    if (activeSession) { const current = activeSession; activeSession = undefined; activeRepo = undefined; await current.close(); }
    else if (activeRepo) { const current = activeRepo; activeRepo = undefined; current.close(); }
  });
  const seed = f.m.repository.createCollectionRepository({ filePath: database }); activeRepo = seed;
  const source = seed.sources.authorize(randomUUID(), await f.m.files.authorizeSourceDirectory(f.media));
  const root = seed.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const historicalStart = { commandId: randomUUID(), datasetId, libraryRootId: root.id, expectedRootRevision: root.revision, parserVersion: OLD_PARSER };
  const started = seed.localScan.start(historicalStart).job;
  const running = seed.localScan.resume({ commandId: randomUUID(), jobId: started.jobId, expectedRevision: started.jobRevision });
  const signature = f.originals.get(relative)!.signature;
  // 经原唯一 store/journal 四回执闭链写入合成旧失败；不直接写 SQL，不伪称此处执行了历史 Worker。
  const historicalBatch: ScanPreparedBatch = { batchId: randomUUID(), jobId: running.jobId, expectedJobRevision: running.jobRevision,
    checkpointBefore: running.checkpointRef, items: [{ relative, signature, parserVersion: OLD_PARSER, outcome: 'rejected',
      fields: null, failureCode: 'PARSE_FAILED', reused: false, readFacts: null }], frontier: [], completed: true };
  seed.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: running.jobId, batch: historicalBatch });
  const historicalCommit = { commandId: randomUUID(), jobId: running.jobId, batchId: historicalBatch.batchId, expectedRevision: running.jobRevision };
  const failed = seed.localScan.privateCommitBatch(historicalCommit);
  assert.equal(failed.phase, 'completed'); assert.deepEqual(failed.progress, { visited: '1', accepted: '0', rejected: '1' });
  const historicalReceipt = seed.localScan.receipt(historicalCommit.commandId); assert.ok(historicalReceipt);
  const historicalState = seed.localScan.privateFileState(root.id, relative); assert.ok(historicalState);
  assert.equal(historicalState.value.outcome, 'rejected'); assert.equal(historicalState.value.parserVersion, OLD_PARSER);
  assert.equal(historicalState.value.signature, signature); assert.equal(historicalState.value.assetId, null);
  assert.equal(historicalState.value.trackId, null); assert.equal(historicalState.value.readFacts, null);
  assert.equal(seed.localCatalog.pageTracks({ offset: 0, limit: 200 }).total, 0);
  seed.close(); activeRepo = undefined;

  // 冷开原记录后创建新增量 job，绝不重播旧 completed 命令或直接提升其失败状态。
  const repo = f.m.repository.createCollectionRepository({ filePath: database }); activeRepo = repo;
  assert.deepEqual(repo.localScan.privateFileState(root.id, relative), historicalState);
  activeSession = scanSession(f, repo, datasetId); const next = activeSession;
  assert.equal(next.observations.length, 0, '冷打开不自动解析或执行历史命令');
  const newJob = next.coordinator.start({ commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision });
  assert.notEqual(newJob.jobId, failed.jobId); await next.coordinator.privateWait(newJob.jobId);
  const completed = next.coordinator.get(newJob.jobId);
  assert.equal(completed.phase, 'completed'); assert.deepEqual(completed.progress, { visited: '1', accepted: '1', rejected: '0' });
  assert.equal(next.observations.length, 1, '未改源签名的旧失败必须真实重读，不能拼造或复用 readFacts');
  assert.equal(next.observations[0]!.relative, relative);
  const parsed = success(next.observations[0]!.result); assert.equal(parsed.parserVersion, NEW_PARSER);
  assert.deepEqual(parsed.fields, expectedFields);
  const state = repo.localScan.privateFileState(root.id, relative); assert.ok(state);
  assert.equal(state.value.outcome, 'accepted'); assert.equal(state.value.failureCode, null);
  assert.equal(state.value.signature, signature); assert.equal(state.value.parserVersion, NEW_PARSER);
  assert.ok(state.value.assetId); assert.ok(state.value.trackId);
  assert.deepEqual(state.value.readFacts, { technical: parsed.technical, coverEvidence: parsed.coverEvidence, readEvidence: parsed.readEvidence });
  const asset = repo.localCatalog.asset(state.value.assetId), track = repo.localCatalog.track(state.value.trackId);
  const metadata = repo.localCatalog.metadata(track.id), tags = repo.localCatalog.observations(track.id);
  assert.equal(repo.localCatalog.privateAssetLocator(asset.id).relative, relative);
  assert.equal(asset.sourceRootId, source.id); assert.equal(track.assetId, asset.id);
  assert.equal(repo.localCatalog.pageTracks({ offset: 0, limit: 200 }).total, 1);
  assert.deepEqual(metadata, { raw: expectedFields, override: null, effective: expectedFields });
  assert.equal(tags.length, 1); assert.equal(tags[0]!.source, 'tag'); assert.equal(tags[0]!.parserVersion, NEW_PARSER);
  assert.deepEqual(tags[0]!.fields, expectedFields);
  assert.deepEqual(repo.localScan.get(failed.jobId), failed, '原失败 job/receipt 不被新事实改写');
  assert.deepEqual(repo.localScan.receipt(historicalCommit.commandId), historicalReceipt);
  assert.deepEqual(next.admission.resourceCounts(), { permits: 0, revoked: 0, watches: 0, timers: 0, closed: false });
  await next.close(); activeSession = undefined; activeRepo = undefined;

  const cold = f.m.repository.createCollectionRepository({ filePath: database }); activeRepo = cold;
  assert.deepEqual(cold.localScan.privateFileState(root.id, relative), state);
  assert.deepEqual(cold.localCatalog.asset(asset.id), asset); assert.deepEqual(cold.localCatalog.track(track.id), track);
  assert.deepEqual(cold.localCatalog.metadata(track.id), metadata); assert.deepEqual(cold.localCatalog.observations(track.id), tags);
  assert.deepEqual(cold.localScan.get(failed.jobId), failed); assert.deepEqual(cold.localScan.receipt(historicalCommit.commandId), historicalReceipt);
  activeSession = scanSession(f, cold, datasetId); const again = activeSession;
  const last = again.coordinator.start({ commandId: randomUUID(), libraryRootId: root.id, expectedRootRevision: root.revision });
  await again.coordinator.privateWait(last.jobId);
  assert.equal(again.coordinator.get(last.jobId).phase, 'completed'); assert.equal(again.observations.length, 0);
  assert.equal(again.rustCalls, 0, '新版本已认证同签名 accepted 仍复用原事实，不再进入真实 Rust 解析');
  assert.deepEqual(cold.localScan.privateFileState(root.id, relative)!.value, state.value);
  assert.deepEqual(cold.localCatalog.asset(asset.id), asset); assert.deepEqual(cold.localCatalog.track(track.id), track);
  assert.deepEqual(cold.localCatalog.metadata(track.id), metadata); assert.deepEqual(cold.localCatalog.observations(track.id), tags);
  assert.deepEqual(again.admission.resourceCounts(), { permits: 0, revoked: 0, watches: 0, timers: 0, closed: false });
  await again.close(); activeSession = undefined; activeRepo = undefined;
  await f.unchanged();
});

test('本地 WAV 可选封面：误标 WebP 不拒整份元数据、PNG/JPEG 证据与原预算保持', { timeout: 30_000 }, async t => {
  // PNG 是既有自有 16×16 合成样本的原字节；JPEG 是既有自有纯色 8×8 样本的原字节。
  // 都内嵌在本例，不额外读取图片或借用普通曲库。WebP 只作为未支持的可选编码，不声明解码或显示成功。
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAACcElEQVR42gXBIYu0QBgA4DeYhAuD7UDDBC9sdMMaF2bbsGHBZJgmhkuCDFcFP2xWBf+A2i0DFqvB+QHTJhmsE+d7HgAABF8YviP4IXBP4JnBm0PaQN5DOUEloN1hUDBesFjYALwv5H1j7yfy7sR7Jt4781Lu5Y1X9l41ea3wht0blbdc3ma9AyD8RuEPDu9R+CThOwnTLMx5WDZh1YftFA4iHPdwUeF2hYcNFUD8g+I7jp9R/CZxmsR5Fpc8rpq47eNhikcRL3u8qfi4YmXjE4DeEX1i+o5oSmie0DKjFadtQ4eejhNdBN12eiiqLnpaagDYE7E3ZmnEcsLKhFUZazkbGjb2bJnYJtixM6XYeTFjmQNQvFGR4iKPipIUVVK0WTHwYmyKpS+2qThEofbiVIW5CscWCKBOUZ3juozqitRtUg9ZPfJ6aeqtr4+pVqI+99qo2rlqZOsAoMtRV+KuirqWdEPSjVm38G5ruqPv1NSdojN756gOXV1guxvAXKK5wnMbzQOZx2Resnnj89HMqp/PaTZidvYZqTm45pudHwBrhdYWr0O0jmRdknXL1oOvqlnPfjXT6ogV7Wug1tu1Puz6ApAtkgOWYyQXIrdEHplUXJ6NNL10JomEDHZ5U/JxyZeVHwA9ID1ivUR6I/pItMr0ybVptNNrNOlA6NuuH0q/Lv2xmgGYEZkFmy0yBzEqMWdmDDdOY1BvgsnchHns5qXM5zLMml8Ad0Huht0jchVxz8Q1metwFzVu0Lu3yX0I97W7H+Wyy/217h+AvyH/wL6K/JP4JvGdzEfcDxr/1vuPyX8J/7P7TPm/l/9n/X//ATO1bxCe6acIAAAAAElFTkSuQmCC', 'base64');
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDo6KKK9g8s/9k=', 'base64');
  const webp = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64');
  const unknown = Buffer.from('自有未知图片字节，仅核可选图片证据边界', 'utf8');
  assert.equal(png.length, 681); assert.equal(hash(png), '243ddd560483dfae4f0ac0cce1e922a7828baab254b6df5d3402d0fec4f06e45');
  assert.equal(jpeg.subarray(0, 3).toString('hex'), 'ffd8ff');
  assert.equal(webp.subarray(0, 4).toString('ascii'), 'RIFF'); assert.equal(webp.subarray(8, 12).toString('ascii'), 'WEBP');

  type Picture = Readonly<{ mime: string; data: Buffer; description?: string; utf16?: boolean }>;
  const wave = (pictures: readonly Picture[]): Buffer => {
    const apic = pictures.map((picture, index) => {
      const text = picture.description ?? `合成可选封面 ${index}`;
      const description = picture.utf16 ? Buffer.from('\uFEFF' + text, 'utf16le') : Buffer.from(text, 'utf8');
      const payload = Buffer.concat([Buffer.from([picture.utf16 ? 1 : 3]), Buffer.from(picture.mime, 'ascii'), Buffer.from([0, 3]),
        description, Buffer.alloc(picture.utf16 ? 2 : 1), picture.data]);
      return Buffer.concat([Buffer.from('APIC', 'ascii'), syncsafe(payload.length), Buffer.alloc(2), payload]);
    });
    // 空 LIST 之后的 APIC 不得吞掉后续 ID3 title/artist 或 INFO album；原 PCM 音频块保持不变。
    const body = Buffer.concat([...apic, id3Frame('TIT2', expectedTags.title), id3Frame('TPE1', expectedTags.artist)]);
    const tag = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.from([4, 0, 0]), syncsafe(body.length), body]);
    return riff([format(false), chunk('data', pcm), chunk('LIST', Buffer.alloc(0)), chunk('ID3 ', tag), info({ IPRD: expectedTags.album })]);
  };
  const coverLimit = DEFAULT_METADATA_READ_BUDGET.coverBytes;
  const optionalCovers = {
    'unknown-cover-size.wav': wave([{ mime: 'image/png', data: Buffer.alloc(coverLimit + 1, 0x41) },
      { mime: 'image/png', data: png, description: 'a'.repeat(3800), utf16: true }]),
    'unknown-cover-total.wav': wave([0x42, 0x43].map(byte => ({ mime: 'image/png', data: Buffer.alloc(coverLimit / 2 + 1, byte) }))),
    'unknown-cover-count.wav': wave(Array.from({ length: 9 }, (_, index) => ({ mime: 'image/png', data: Buffer.from(`未知图片 ${index}`, 'utf8') }))),
  };
  const invalidDescription = {
    'unknown-cover-text.wav': wave([{ mime: 'image/png', data: unknown, description: 'x'.repeat(4097) }]),
  };
  const f = await fixture(t, {
    'mislabeled-webp.wav': wave([{ mime: 'image/png', data: webp }]),
    'mixed-cover.wav': wave([{ mime: 'image/jpeg', data: png }, { mime: 'image/png', data: webp },
      { mime: 'image/png', data: jpeg }, { mime: 'image/jpeg', data: unknown }]),
    'eight-unknown-covers.wav': wave(Array.from({ length: 8 }, (_, index) => ({ mime: 'image/png', data: Buffer.from(`未知图片 ${index}`, 'utf8') }))),
    ...optionalCovers, ...invalidDescription, 'valid-after-covers.wav': wave([{ mime: 'image/png', data: png }, { mime: 'image/jpeg', data: jpeg }]),
  });
  const actual = openedReader(f), beforeClaims = f.m.locks.physicalResourceLocks.combinedSnapshot();
  const audio = { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: sampleRate, channels,
    bitsPerSample: bits, durationSeconds: frames / sampleRate, evidence: 'bounded-parser-reported' };
  const evidence = [{ mime: 'image/png', bytes: png.length, sha256: hash(png), evidence: 'encoded-bytes-magic-and-digest' },
    { mime: 'image/jpeg', bytes: jpeg.length, sha256: hash(jpeg), evidence: 'encoded-bytes-magic-and-digest' }];
  const omitted = success(await actual.read('mislabeled-webp.wav'));
  assert.deepEqual(omitted.fields, expectedFields); assert.deepEqual(omitted.technical, audio);
  assert.deepEqual(omitted.coverEvidence, [], '未支持的可选 WebP 不产生 PNG/JPEG 证据，也不拒绝整份元数据');
  assert.equal(omitted.parserVersion, NEW_PARSER);
  const mixed = success(await actual.read('mixed-cover.wav'));
  assert.deepEqual(mixed.fields, expectedFields); assert.deepEqual(mixed.technical, audio);
  assert.deepEqual(mixed.coverEvidence, evidence, '仅原 PNG/JPEG 字节魔数与整张摘要决定证据，不相信 APIC 的 MIME 声明');
  assert.equal(mixed.parserVersion, NEW_PARSER);
  const eight = success(await actual.read('eight-unknown-covers.wav'));
  assert.deepEqual(eight.fields, expectedFields); assert.deepEqual(eight.technical, audio);
  assert.deepEqual(eight.coverEvidence, [], '8张未知图片仍可省略证据，第9张仍受数量预算约束');
  for (const relative of Object.keys(optionalCovers)) {
    const read = await actual.read(relative);
    assert.equal(read.status, 'ok', relative);
    const result = success(read);
    assert.deepEqual(result.fields, expectedFields); assert.deepEqual(result.technical, audio);
    assert.deepEqual(result.coverEvidence, relative === 'unknown-cover-size.wav' ? evidence.slice(0, 1) : []);
    assert.ok(result.readEvidence.bytesRead < 1024 * 1024, '跳过可选大图时不应读取其整段数据');
  }
  const description = await actual.read('unknown-cover-text.wav');
  assert.equal(description.status, 'failure');
  if (description.status === 'failure') assert.equal(description.code, 'BUDGET_EXCEEDED');
  const after = success(await actual.read('valid-after-covers.wav'));
  assert.deepEqual(after.fields, expectedFields); assert.deepEqual(after.technical, audio); assert.deepEqual(after.coverEvidence, evidence);
  assert.equal(after.parserVersion, NEW_PARSER);
  assert.deepEqual(f.m.locks.physicalResourceLocks.combinedSnapshot(), beforeClaims, '全部真实 Worker/FD 完成关闭后，原资源保护必须已释放');
  await f.unchanged();
});
