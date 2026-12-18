import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, rename, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { isCollectionId, type LibraryRoot, type ScanJobRecord } from '@music-bridge/contracts';
import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import { runIngestOnce, isProductionIngestOwner } from '../../src/collection/library-ingest-once.js';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { createLocalScanCoordinator } from '../../src/collection/local-scan-coordinator.js';
import { authorizeSourceDirectory } from '../../src/recording/source-files.js';
import { createScanReadAdmission } from '../../src/library/scan-read-admission.js';
import type { DatasetProjectionPort, DatasetProjectionCommand, DatasetProjectionCommandPayloads, DatasetProjectionCommandResults } from '../../src/collection/dataset-owner-protocol.js';
import { RUST_MEDIA_METADATA_PARSER_VERSION, type MetadataReaderPort } from '../../src/library/metadata-reader-types.js';

async function setup(categories = ['华语','欧美']) {
  const temp = process.env.TMPDIR!;
  assert.ok(temp && isFixturePath(path.resolve(temp), '/Volumes/LifeWeave/Developer/CommandLine/'));
  const directory = await mkdtemp(path.join(temp, 'mousa-ingest-once-'));
  assert.equal(isProductionIngestOwner(directory), false);
  const id = randomUUID(), request = path.join(directory, 'library-ingest-v1.request.json');
  const output = path.join(directory, 'library-ingest-v1.' + id + '.status.json');
  const inputs = { version: 1, id, categories };
  await writeFile(request, JSON.stringify(inputs), { flag: 'wx', mode: 0o600 });
  const paths: string[] = [], commands: string[] = [], jobs = new Map<string, ScanJobRecord>();
  const controller = new AbortController(), datasetId = randomUUID();
  const owner: Parameters<typeof runIngestOnce>[1] = {
    signal: controller.signal, idle: () => true,
    async resolveRoot(expected) {
      paths.push(expected);
      return { id: randomUUID(), sourceRootId: randomUUID(), role: 'library', revision: '1' };
    },
    async start(command, root) {
      assert.ok(isCollectionId(command));
      commands.push(command);
      const jobId = randomUUID();
      jobs.set(jobId, { schemaVersion: '1.2', jobId, datasetId, libraryRootId: root.id, sourceRootId: root.sourceRootId,
        rootRevision: root.revision, jobRevision: '2', checkpointRef: randomUUID(),
        progress: { visited: '12', accepted: '11', rejected: '1' }, phase: 'completed', failureCode: null });
      return jobId;
    },
    get: id => jobs.get(id)!, mayAutoResume: () => false,
    index: async () => ({ ownerHighWater: 55, indexHighWater: 55, albumCountMismatches: 0 }),
  };
  return { directory, request, output, owner, inputs, commands, paths, controller,
    run: () => runIngestOnce(directory, owner, 1), status: async () => JSON.parse(await readFile(output, 'utf8')) };
}

test('单次领取同一请求，等待就绪，六根只取完整类别，扫描串行且等派生索引水位追平', async () => {
  const f = await setup();
  let idle = false, refreshes = 0;
  f.owner.idle = () => { if (refreshes === 2) throw new Error('刷新后已恢复后台补读'); if (idle) return true; idle = true; return false; };
  f.owner.index = async () => ({ ownerHighWater: 55, indexHighWater: ++refreshes === 1 ? 53 : 55, albumCountMismatches: 0 });
  await Promise.all([f.run(), f.run()]); await f.run();
  assert.deepEqual(f.paths, ['/Volumes/RoonMusic-4/RoonMusic/华语','/Volumes/RoonMusic-4/RoonMusic/欧美']);
  assert.equal(new Set(f.commands).size, 2); assert.equal(refreshes, 2);
  assert.equal((await stat(f.output)).mode & 0o777, 0o600);
  const status = await f.status();
  assert.equal(status.state, 'completed'); assert.equal(status.index.indexHighWater, 55);
  assert.deepEqual(status.results.map((row: { category: string }) => row.category), f.inputs.categories);
  assert.equal(JSON.stringify(status).includes('/Volumes/'), false);
  assert.deepEqual(JSON.parse(await readFile(f.request, 'utf8')), f.inputs);
});

test('拒绝重复、嵌套、越界、超长、额外参数、非私有权限及链接请求，全程不派发', async () => {
  for (const names of [[],['华语','华语'],['华语/林俊杰'],['Beyond'],['../_Mousa_Inbox']]) {
    const f = await setup(names); await f.run(); assert.equal(f.commands.length, 0);
  }
  for (const condition of ['link','symlink','mode','extra','size','id']) {
    const f = await setup(), other = path.join(f.directory, 'another.json');
    if (condition === 'link') await link(f.request, other);
    if (condition === 'symlink') { await rename(f.request, other); await symlink(other, f.request); }
    if (condition === 'mode') await chmod(f.request, 0o644);
    if (condition === 'extra') await writeFile(f.request, JSON.stringify({ ...f.inputs, extra: true }));
    if (condition === 'size') await writeFile(f.request, JSON.stringify(f.inputs) + ' '.repeat(1024));
    if (condition === 'id') await writeFile(f.request, JSON.stringify({ ...f.inputs, id: '../other' }));
    await f.run(); assert.equal(f.commands.length, 0); assert.deepEqual(f.paths, []);
  }
});

test('整批预检遇离线根、手动暂停、索引计数不符均不可报完成，播放让行后允许观察原任务恢复', async () => {
  const offline = await setup(), resolve = offline.owner.resolveRoot;
  offline.owner.resolveRoot = async expected => expected.endsWith('欧美') ? null : resolve(expected);
  await offline.run(); assert.equal(offline.commands.length, 0); assert.equal((await offline.status()).code, 'ROOT_UNAVAILABLE');
  for (const auto of [false, true]) {
    const f = await setup(), get = f.owner.get;
    let waiting = true;
    f.owner.get = id => waiting ? { ...get(id), phase: 'paused' } : get(id);
    f.owner.mayAutoResume = () => { waiting = false; return auto; };
    await f.run();
    assert.equal((await f.status()).state, auto ? 'completed' : 'failed'); assert.equal(f.commands.length, auto ? 2 : 1);
  }
  const mismatch = await setup();
  mismatch.owner.index = async () => ({ ownerHighWater: 55, indexHighWater: 55, albumCountMismatches: 1 });
  await mismatch.run(); assert.equal((await mismatch.status()).code, 'ALBUM_COUNTS');
});

test('真实扫描作者只重读新名、同名重封与旧拒收 WAV，保留未变文件、手动信息和隔离审计', async t => {
  const f = await setup(['华语']);
  const media = path.join(f.directory, '合成媒体');
  await mkdir(media, { mode: 0o700 });
  for (const name of ['首版.wav','重封.wav','长轨.wav','原拒收.mp3','原隔离.wav'])
    await writeFile(path.join(media, name), '合成原始内容', { mode: 0o600 });
  const repository = createCollectionRepository({ filePath: path.join(f.directory, 'collection.sqlite') });
  const source = repository.sources.authorize(randomUUID(), await authorizeSourceDirectory(media));
  const root = repository.localCatalog.registerRoot({ commandId: randomUUID(), sourceRootId: source.id, role: 'library' });
  const context = { datasetId: randomUUID(), epoch: randomUUID() }, admission = createScanReadAdmission({ isBusy: () => false });
  const projection: DatasetProjectionPort = { async call<K extends DatasetProjectionCommand>(command: K, payload: DatasetProjectionCommandPayloads[K]): Promise<DatasetProjectionCommandResults[K]> {
    let result: unknown;
    if (command === 'scanReadBudget') result = admission.budget(context);
    else if (command === 'scanReadAcquire') result = admission.acquire(context);
    else if (command === 'scanReadWatchRevocation') result = await admission.watchRevocation(context, (payload as { permitId: string }).permitId);
    else if (command === 'scanReadRelease') result = admission.release(context, (payload as { permitId: string }).permitId);
    else throw new Error('仅允许合成票据');
    return result as DatasetProjectionCommandResults[K];
  } };
  const reads: string[] = [];
  let after = false;
  const reader: MetadataReaderPort = { async read(input) {
    reads.push(input.relative);
    if (!after && ['长轨.wav','原拒收.mp3'].includes(input.relative))
      return { status: 'failure', code: 'UNSUPPORTED', readEvidence: null };
    return { status: 'ok', parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION, fields: { title: input.relative, artist: '歌手', album: '专辑' },
      technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 48000, channels: 2, bitsPerSample: 16, durationSeconds: 1, evidence: 'bounded-parser-reported' }, coverEvidence: [],
      readEvidence: { bytesRead: 8, readCalls: 1, maxReadBytes: 8, allocationBytes: 8, elapsedMs: 1, wholeAudioHash: false, wholeAudioDecode: false } };
  }, async close() {} };
  const scan = createLocalScanCoordinator({ repository, datasetId: context.datasetId, assertCurrent() {}, projection, reader });
  t.after(async () => { await scan.close(); admission.close(); repository.close(); });
  const start = (commandId: string, target: Readonly<LibraryRoot>, origin?: 'ingest-v1') =>
    scan.start({ commandId, libraryRootId: target.id, expectedRootRevision: target.revision }, origin).jobId;
  const initial = start(randomUUID(), root); await scan.privateWait(initial);
  assert.equal(scan.get(initial).phase, 'completed');
  const state = (relative: string) => repository.localScan.privateCurrentFileState(root.id, relative)!.value;
  const first = state('首版.wav'), remux = state('重封.wav'), old = state('原拒收.mp3'), hidden = state('原隔离.wav');
  assert.equal(old.outcome, 'rejected');
  repository.localCatalog.overrideMetadata({ commandId: randomUUID(), trackId: first.trackId!, expectedRevision: null, fields: { title: '保留首版' } });
  const metadata = repository.localCatalog.metadata(first.trackId!);
  after = true; reads.length = 0;
  await rename(path.join(media, '原拒收.mp3'), path.join(media, '新名.wav'));
  await rename(path.join(media, '原隔离.wav'), path.join(f.directory, '合成隔离.wav'));
  await writeFile(path.join(media, '重封.wav'), '合成不同封装的内容');
  f.owner.resolveRoot = async () => root;
  f.owner.start = async (command, target) => start(command, target, 'ingest-v1');
  f.owner.get = id => scan.get(id); f.owner.idle = () => !scan.isActive();
  await f.run();
  assert.equal((await f.status()).state, 'completed');
  assert.deepEqual(reads.sort(), ['长轨.wav','重封.wav','新名.wav'].sort());
  assert.deepEqual(first, state('首版.wav')); assert.deepEqual(repository.localCatalog.metadata(first.trackId!), metadata);
  assert.equal(remux.trackId, state('重封.wav').trackId); assert.notEqual(remux.signature, state('重封.wav').signature);
  assert.equal(state('长轨.wav').outcome, 'accepted'); assert.equal(state('新名.wav').outcome, 'accepted');
  assert.deepEqual(old, state('原拒收.mp3')); assert.deepEqual(hidden, state('原隔离.wav'));
});

test('version 2 单专辑定向修复：写入 album-only 凭据并使用 1a9e57aa 命令前缀，串行完成并等索引追平', async () => {
  const f = await setup(['华语']);
  const id = randomUUID();
  const v2Output = path.join(f.directory, 'library-ingest-v1.' + id + '.status.json');
  const v2Req = { version: 2, id, targets: [{ category: '华语', album: '王菲/2026-是名王菲[FLAC]' }] };
  await writeFile(f.request, JSON.stringify(v2Req), { mode: 0o600 });
  f.owner.datasetId = randomUUID();
  await f.run();
  assert.equal(f.commands.length, 1);
  assert.ok(f.commands[0]!.startsWith('1a9e57aa-'));
  const status = JSON.parse(await readFile(v2Output, 'utf8'));
  assert.equal(status.version, 2);
  assert.equal(status.state, 'completed');
  assert.equal(status.results[0].category, '华语');
  assert.equal(status.results[0].album, '王菲/2026-是名王菲[FLAC]');
});
