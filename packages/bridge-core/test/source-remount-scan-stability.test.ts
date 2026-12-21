import { isFixturePath } from '../../../scripts/ci/test-storage-paths.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMobileTrack } from '@music-bridge/contracts';
import { areLocalSourceFactsEquivalentOnSameMount } from '../src/application/local-source-resolver.js';
import { ingestCommandId } from '../src/collection/ingest-priority.js';
import { currentScanOriginIndex } from '../src/collection/local-scan-origin-index.js';
import { createCollectionRepository } from '../src/collection/repository.js';
import { verifyLocalCatalogDatabase } from '../src/collection/local-catalog-store.js';
import {
  hasLocalScanCueSchema,
  verifyLocalScanDatabase,
  verifyLocalScanStartupTransaction,
  type ScanPreparedBatch,
  type ScanPreparedItem,
} from '../src/collection/local-scan-store.js';
import { createLocalScanCoordinator } from '../src/collection/local-scan-coordinator.js';
import { recoverLocalLibrarySourceRemounts } from '../src/collection/local-library-source-remount-recovery.js';
import { createLocalSourceTickets } from '../src/collection/local-source-tickets.js';
import { isLocalSourceCaptureResult } from '../src/collection/local-source-ticket-types.js';
import { createScanReadAdmission } from '../src/library/scan-read-admission.js';
import {
  RUST_MEDIA_METADATA_PARSER_VERSION,
  type MetadataReaderPort,
} from '../src/library/metadata-reader-types.js';
import {
  authorizeSourceDirectory,
  openLocalPlaybackReadonlySource,
  readonlySourceCatalogFileAvailable,
  sourceFileAvailability,
  withCheckedReadonlyMetadataSource,
  type RootCapability,
} from '../src/recording/source-files.js';
import {
  areSourceRemountProvenSignatures,
  createSourceRemountProof,
  isSourceRemountEquivalentSignature,
  isSourceRemountProvenDeviceTransition,
} from '../src/recording/source-remount-proof.js';
import type { SourceSmbMountEvidence } from '../src/recording/source-smb-mount-evidence.js';
import { LocalFileSourcePool } from '../src/stream/local-file-source.js';
import { createMobileOwnerService } from '../src/mobile/owner-service.js';
import type { MobileOwnerPrivateResult } from '../src/mobile/types.js';
import type {
  DatasetProjectionCommand,
  DatasetProjectionCommandPayloads,
  DatasetProjectionCommandResults,
  DatasetProjectionPort,
} from '../src/collection/dataset-owner-protocol.js';

const SHARE_A = 'a'.repeat(64);
const SHARE_B = 'b'.repeat(64);

function makeWaveBytes(samples = 480, marker = 0x11): Buffer {
  const bytes = Buffer.alloc(44 + samples * 4, marker);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(48000, 24);
  bytes.writeUInt32LE(192000, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  return bytes;
}

function smbEvidence(mountSourceSha256 = SHARE_A, seed = 'e1'): SourceSmbMountEvidence {
  return {
    version: 1,
    provider: 'DARWIN_KERNEL_FSTATFS_SMB_V1',
    mountSourceSha256,
    mountEvidenceSha256: createHash('sha256').update(`${mountSourceSha256}:${seed}`).digest('hex'),
  };
}

function extractMobileTracks(page: MobileOwnerPrivateResult) {
  assert.ok(!('kind' in page) && 'items' in page, `expected catalog page, got ${JSON.stringify(page)}`);
  return page.items.map((item) => {
    assert.ok(isMobileTrack(item));
    return item;
  });
}

async function createSyntheticEnv(t: TestContext) {
  const temporary = process.env.TMPDIR;
  if (
    typeof temporary !== 'string' ||
    !isFixturePath(temporary, '/Volumes/LifeWeave/Developer/CommandLine/tmp/')
  ) {
    throw new Error('合成重挂载扫描测试只能使用外置临时目录 (/Volumes/LifeWeave/Developer/CommandLine/tmp/)。');
  }
  const directory = await mkdtemp(path.join(temporary, 'c29-remount-scan-'));
  const mediaA = path.join(directory, '合成曲库A');
  const mediaB = path.join(directory, '合成曲库B');
  await mkdir(mediaA, { mode: 0o700 });
  await mkdir(mediaB, { mode: 0o700 });

  const databaseFile = path.join(directory, 'collection.sqlite');
  const datasetId = randomUUID();
  const ownerEpoch = randomUUID();
  const closers: Array<() => Promise<void>> = [];

  t.after(async () => {
    for (const close of closers.reverse()) {
      await close();
    }
    await rm(directory, { recursive: true, force: true });
  });

  function openOwner(options?: {
    onRead?: (relative: string) => void;
    durationOverride?: () => number;
    readBehavior?: (relative: string, attempt: number) => 'ok' | 'TIMEOUT' | 'BUDGET_EXCEEDED';
  }) {
    const repository = createCollectionRepository({ filePath: databaseFile });
    const pool = new LocalFileSourcePool();
    const tickets = createLocalSourceTickets(repository, ownerEpoch, datasetId, () => {});
    const catalog = createMobileOwnerService({ collection: repository, datasetId, ownerEpoch, assertCurrent() {} });
    const admission = createScanReadAdmission({ isBusy: () => false });
    const context = { datasetId, epoch: ownerEpoch };
    const projection: DatasetProjectionPort = {
      async call<K extends DatasetProjectionCommand>(
        command: K,
        payload: DatasetProjectionCommandPayloads[K],
      ): Promise<DatasetProjectionCommandResults[K]> {
        let result: unknown;
        if (command === 'scanReadBudget') result = admission.budget(context);
        else if (command === 'scanReadAcquire') result = admission.acquire(context);
        else if (command === 'scanReadWatchRevocation') {
          result = await admission.watchRevocation(context, (payload as { permitId: string }).permitId);
        } else if (command === 'scanReadRelease') {
          result = admission.release(context, (payload as { permitId: string }).permitId);
        } else {
          throw new Error(`unexpected projection command: ${command}`);
        }
        return result as DatasetProjectionCommandResults[K];
      },
    };
    const reads: string[] = [];
    const readAttempts = new Map<string, number>();
    const reader: MetadataReaderPort = {
      async read(input) {
        reads.push(input.relative);
        options?.onRead?.(input.relative);
        const attempt = (readAttempts.get(input.relative) ?? 0) + 1;
        readAttempts.set(input.relative, attempt);
        const behavior = options?.readBehavior?.(input.relative, attempt);
        if (behavior === 'TIMEOUT' || behavior === 'BUDGET_EXCEEDED') {
          return { status: 'failure', code: behavior, readEvidence: null };
        }
        return {
          status: 'ok',
          parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
          fields: {
            title: `曲目-${input.relative}`,
            artist: '合成艺人',
            album: '合成专辑',
          },
          technical: {
            container: 'WAVE',
            codec: 'PCM',
            lossless: true,
            sampleRateHz: 48000,
            channels: 2,
            bitsPerSample: 16,
            durationSeconds: options?.durationOverride ? options.durationOverride() : 1,
            evidence: 'bounded-parser-reported',
          },
          coverEvidence: [],
          readEvidence: {
            bytesRead: 44,
            readCalls: 1,
            maxReadBytes: 44,
            allocationBytes: 44,
            elapsedMs: 1,
            wholeAudioHash: false,
            wholeAudioDecode: false,
          },
        };
      },
      async close() {},
    };
    const scanner = createLocalScanCoordinator({
      repository,
      datasetId,
      assertCurrent() {},
      projection,
      reader,
    });

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await scanner.close();
      admission.close();
      await pool.close();
      tickets.seal();
      repository.close();
    };
    closers.push(close);

    const listLegacyTracks = () =>
      extractMobileTracks(
        catalog.dispatch({
          kind: 'catalog',
          datasetId,
          request: {
            operation: 'listTracks',
            serverId: 'server.c29.synthetic',
            offset: 0,
            limit: 50,
            q: '',
            albumId: null,
            itemId: null,
            expectedRevision: null,
            catalogPlaybackEnabled: true,
          },
        }),
      );

    return {
      repository,
      pool,
      tickets,
      catalog,
      scanner,
      reads,
      listLegacyTracks,
      close,
    };
  }

  function verifyReadonlyAudit() {
    const ro = new DatabaseSync(databaseFile, {
      readOnly: true,
      allowExtension: false,
      enableForeignKeyConstraints: true,
    });
    try {
      ro.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;BEGIN');
      verifyLocalCatalogDatabase(ro);
      verifyLocalScanDatabase(ro);
      ro.exec('ROLLBACK');
      ro.exec('BEGIN');
      verifyLocalCatalogDatabase(ro);
      verifyLocalScanStartupTransaction(ro);
      ro.exec('ROLLBACK');
    } finally {
      ro.close();
    }
  }

  /**
   * 构造处于「旧设备号 dev1 已完成扫描」的合成库根，再按需经 recoverLocalLibrarySourceRemounts
   * 恢复至当前真实内核设备号 dev2（仅 dev 改变，ino/size/mtimeNs/ctimeNs 均取真实 stat）。
   */
  async function seedPriorDevRoot(
    owner: ReturnType<typeof openOwner>,
    mediaDir: string,
    relatives: readonly string[],
    devOffset: bigint,
  ) {
    const fileBytes = new Map<string, Buffer>();
    for (const [idx, rel] of relatives.entries()) {
      const buf = makeWaveBytes(480 + idx * 16, 0x20 + idx);
      await writeFile(path.join(mediaDir, rel), buf, { flag: 'wx', mode: 0o600 });
      fileBytes.set(rel, buf);
    }
    const actualCap = await authorizeSourceDirectory(mediaDir);
    const dev1 = (BigInt(actualCap.dev) + devOffset).toString();
    const captured = owner.repository.sources.authorize(randomUUID(), { ...actualCap, dev: dev1 });
    const root = owner.repository.localCatalog.registerRoot({
      commandId: randomUUID(),
      sourceRootId: captured.id,
      role: 'library',
    });

    const items: ScanPreparedItem[] = [];
    const signatures = new Map<string, string>();
    for (const rel of relatives) {
      const st = await lstat(path.join(mediaDir, rel), { bigint: true });
      const sig = [dev1, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
      signatures.set(rel, sig);
      items.push({
        relative: rel,
        signature: sig,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: { title: `曲目-${rel}`, artist: '合成艺人', album: '合成专辑' },
        failureCode: null,
        reused: false,
        readFacts: {
          technical: {
            container: 'WAVE',
            codec: 'PCM',
            lossless: true,
            sampleRateHz: 48000,
            channels: 2,
            bitsPerSample: 16,
            durationSeconds: 1,
            evidence: 'bounded-parser-reported',
          },
          coverEvidence: [],
          readEvidence: {
            bytesRead: 44,
            readCalls: 1,
            maxReadBytes: 44,
            allocationBytes: 44,
            elapsedMs: 1,
            wholeAudioHash: false,
            wholeAudioDecode: false,
          },
        },
      });
    }

    const pending = owner.repository.localScan.start({
      commandId: randomUUID(),
      datasetId,
      libraryRootId: root.id,
      expectedRootRevision: root.revision,
      parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
    }).job;
    const running = owner.repository.localScan.resume({
      commandId: randomUUID(),
      jobId: pending.jobId,
      expectedRevision: pending.jobRevision,
    });
    const batch: ScanPreparedBatch = {
      batchId: randomUUID(),
      jobId: running.jobId,
      expectedJobRevision: running.jobRevision,
      checkpointBefore: running.checkpointRef,
      items,
      frontier: [],
      completed: true,
    };
    owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: running.jobId, batch });
    const done = owner.repository.localScan.privateCommitBatch({
      commandId: randomUUID(),
      jobId: running.jobId,
      batchId: batch.batchId,
      expectedRevision: running.jobRevision,
    });
    assert.equal(done.phase, 'completed');

    const edition = owner.repository.localCatalog.createEdition({
      commandId: randomUUID(),
      title: `合成专辑-${path.basename(mediaDir)}`,
      edition: '首版',
    });
    const tracks = new Map<string, { trackId: string; assetId: string }>();
    for (const [idx, rel] of relatives.entries()) {
      const state = owner.repository.localScan.privateCurrentFileState(root.id, rel)!;
      assert.ok(state.value.trackId && state.value.assetId);
      owner.repository.localCatalog.linkEditionTrack({
        commandId: randomUUID(),
        editionId: edition.id,
        trackId: state.value.trackId,
        disc: 1,
        trackNumber: idx + 1,
        sequence: idx + 1,
      });
      tracks.set(rel, { trackId: state.value.trackId, assetId: state.value.assetId });
    }

    return { actualCap, dev1, captured, root, edition, signatures, tracks, fileBytes };
  }

  function ledgerOperationCount(repo: ReturnType<typeof createCollectionRepository>, op: string): number {
    return repo.localCatalog.privateRead((db) =>
      Number(db.prepare('SELECT count(*) n FROM local_catalog_ledger WHERE operation=?').get(op)?.n ?? 0),
    );
  }

  return {
    directory,
    mediaA,
    mediaB,
    databaseFile,
    datasetId,
    ownerEpoch,
    openOwner,
    verifyReadonlyAudit,
    seedPriorDevRoot,
    ledgerOperationCount,
  };
}

test('C29 合成复现与验证 1：已证实重挂后全量扫描不重读、不误升 fileRevision、旧 iPhone 版本/播放与重启审计全通过', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();
  const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['01.wav', '02.wav'], 9000n);

  // 未确认重挂前旧 iPhone 不可播
  assert.ok(owner.listLegacyTracks().every((tr) => tr.availability === 'unavailable'));

  // 经内核 SMB 证据完成同源重挂恢复 (dev1 -> dev2)
  const recovery = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
    observeMount: async () => smbEvidence(SHARE_A, 'r1'),
  });
  assert.equal(recovery.recovered, 1);
  assert.ok(recovery.audit === 'reused' || recovery.audit === 'rechecked');

  const beforeTracks = owner.listLegacyTracks().sort((a, b) => a.title.localeCompare(b.title));
  assert.equal(beforeTracks.length, 2);
  assert.ok(beforeTracks.every((tr) => tr.availability === 'available'));
  const replaceCountBefore = env.ledgerOperationCount(owner.repository, 'replace-asset');
  const observeCountBefore = env.ledgerOperationCount(owner.repository, 'observe-metadata');

  // 触发全量扫描
  owner.reads.length = 0;
  const job = owner.scanner.start({
    commandId: randomUUID(),
    libraryRootId: seeded.root.id,
    expectedRootRevision: seeded.root.revision,
  });
  await owner.scanner.privateWait(job.jobId);
  assert.equal(owner.scanner.get(job.jobId).phase, 'completed');

  // 核心断言：零重读、零 replace-asset、零 observe-metadata、fileRevision 保持 "1"
  assert.deepEqual(owner.reads, [], '已证实同源重挂未修改文件不应触发音频重读');
  assert.equal(env.ledgerOperationCount(owner.repository, 'replace-asset'), replaceCountBefore);
  assert.equal(env.ledgerOperationCount(owner.repository, 'observe-metadata'), observeCountBefore);
  for (const [rel, ids] of seeded.tracks) {
    const asset = owner.repository.localCatalog.asset(ids.assetId);
    assert.equal(asset.fileRevision, '1', `${rel} fileRevision 不应误升`);
    const st = owner.repository.localScan.privateCurrentFileState(seeded.root.id, rel)!;
    assert.equal(st.value.signature.split(':')[0], seeded.actualCap.dev, '扫描状态应平滑迁移至当前真实 dev');
    assert.equal(
      st.value.signature.slice(st.value.signature.indexOf(':') + 1),
      seeded.signatures.get(rel)!.slice(seeded.signatures.get(rel)!.indexOf(':') + 1),
    );
  }

  // 同进程内（重启前）立即核验旧 iPhone 目录版本、fileParameters 与真实播放 FD
  const afterTracks = owner.listLegacyTracks().sort((a, b) => a.title.localeCompare(b.title));
  assert.deepEqual(afterTracks, beforeTracks, '旧 iPhone 曲目 versionId/contentRevision/availability 必须完全一致');
  const firstIds = seeded.tracks.get('01.wav')!;
  const capture = owner.tickets.captureMobile({
    local_track_id: firstIds.trackId,
    asset_id: firstIds.assetId,
    expected_asset_revision: '1',
  });
  assert.ok(isLocalSourceCaptureResult(capture));
  const lease = await owner.pool.prepare(
    { source_kind: 'local_file', status: 'prepared_descriptor', facts: capture.facts },
    { ownerId: randomUUID(), attempt: 1, isCurrent: () => owner.tickets.revalidate(capture.ticketId) },
  );
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of lease.readSlice(0, seeded.fileBytes.get('01.wav')!.length - 1, new AbortController().signal)) {
      chunks.push(chunk);
    }
    assert.deepEqual(Buffer.concat(chunks), seeded.fileBytes.get('01.wav'));
    await lease.verify();
  } finally {
    await lease.close();
    owner.tickets.release(capture.ticketId);
  }

  // 关闭后只读冷审计 + 冷重启复核
  await owner.close();
  env.verifyReadonlyAudit();

  const cold = env.openOwner();
  const coldTracks = cold.listLegacyTracks().sort((a, b) => a.title.localeCompare(b.title));
  assert.deepEqual(coldTracks, beforeTracks, '冷重启后旧 iPhone 目录版本与可播性必须完全保持');
  const coldRoot = cold.repository.sources.root(seeded.captured.id);
  const coldState = cold.repository.localScan.privateCurrentFileState(seeded.root.id, '01.wav')!;
  assert.equal(await sourceFileAvailability(coldRoot, '01.wav', coldState.value.signature), 'ONLINE');
  // 严格保护未放宽：旧 dev 签名在严格元数据和 sourceFileAvailability 中仍被拒绝
  assert.equal(await sourceFileAvailability(coldRoot, '01.wav', seeded.signatures.get('01.wav')!), 'CONTENT_CHANGED');
  await assert.rejects(
    withCheckedReadonlyMetadataSource(
      coldRoot,
      '01.wav',
      seeded.signatures.get('01.wav')!,
      new AbortController().signal,
      async () => true,
    ),
  );
  await cold.close();
});

test('C29 合成复现与验证 2：已证实重挂后增量扫描不中断，未变保留修订、新增入库、真实改字节正常升版', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();
  const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['keep.wav', 'edit.wav'], 9100n);

  const recovery = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
    observeMount: async () => smbEvidence(SHARE_A, 'r2'),
  });
  assert.equal(recovery.recovered, 1);

  const beforeTracksByTitle = new Map(owner.listLegacyTracks().map((tr) => [tr.title, tr]));

  // 仅修改 edit.wav（真实字节长度与 mtime 改变），新增 added.wav，保持 keep.wav 不动
  await writeFile(path.join(env.mediaA, 'edit.wav'), makeWaveBytes(960, 0x77), { mode: 0o600 });
  await writeFile(path.join(env.mediaA, 'added.wav'), makeWaveBytes(640, 0x55), { flag: 'wx', mode: 0o600 });

  owner.reads.length = 0;
  const incJob = owner.scanner.start(
    {
      commandId: randomUUID(),
      libraryRootId: seeded.root.id,
      expectedRootRevision: seeded.root.revision,
    },
    'ingest-v1',
  );
  await owner.scanner.privateWait(incJob.jobId);
  assert.equal(owner.scanner.get(incJob.jobId).phase, 'completed', '已证实重挂后的增量扫描不得中断');

  assert.deepEqual([...owner.reads].sort(), ['added.wav', 'edit.wav'], '仅应读取新增和真实变更的文件');
  const keepIds = seeded.tracks.get('keep.wav')!;
  const editIds = seeded.tracks.get('edit.wav')!;
  assert.equal(owner.repository.localCatalog.asset(keepIds.assetId).fileRevision, '1');
  assert.equal(owner.repository.localCatalog.asset(editIds.assetId).fileRevision, '2');
  const addedState = owner.repository.localScan.privateCurrentFileState(seeded.root.id, 'added.wav');
  assert.equal(addedState?.value.outcome, 'accepted');
  assert.equal(owner.repository.localCatalog.asset(addedState!.value.assetId!).fileRevision, '1');
  // 关联新增曲目至专辑发行版（旧手机非目录模式要求曲目归属发行版）后，核验全量三曲版本与可播性
  owner.repository.localCatalog.linkEditionTrack({
    commandId: randomUUID(),
    editionId: seeded.edition.id,
    trackId: addedState!.value.trackId!,
    disc: 1,
    trackNumber: 3,
    sequence: 3,
  });

  const afterTracksByTitle = new Map(owner.listLegacyTracks().map((tr) => [tr.title, tr]));
  assert.equal(afterTracksByTitle.size, 3);
  assert.equal(afterTracksByTitle.get('曲目-added.wav')?.availability, 'available');
  assert.deepEqual(
    afterTracksByTitle.get('曲目-keep.wav'),
    beforeTracksByTitle.get('曲目-keep.wav'),
    '未变曲目的旧 iPhone versionId/contentRevision 必须不变',
  );
  assert.notEqual(
    afterTracksByTitle.get('曲目-edit.wav')?.versionId,
    beforeTracksByTitle.get('曲目-edit.wav')?.versionId,
    '真实变更曲目必须推进 versionId',
  );
  assert.equal(afterTracksByTitle.get('曲目-edit.wav')?.availability, 'available');

  await owner.close();
  env.verifyReadonlyAudit();
});


test('C29 合成验证 3：未确认重挂、未知设备号、篡改证明、跨根和根重关联均闭口拒绝复用', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();

  // 根 A 拥有合法重挂证明 (devA1 -> actualDev)，根 B 没有任何重挂证明（直接以 actualDev 授权，但历史文件含未知 dev）
  const rootA = await env.seedPriorDevRoot(owner, env.mediaA, ['a.wav'], 9200n);
  const recovery = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
    observeMount: async () => smbEvidence(SHARE_A, 'r3-a'),
  });
  assert.equal(recovery.recovered, 1);

  // 为根 B 单独授权当前真实 dev（无 readonlyRemountProof），并写入一条模拟不同 dev 的历史扫描记录
  const relB = 'b.wav';
  await writeFile(path.join(env.mediaB, relB), makeWaveBytes(480, 0x33), { flag: 'wx', mode: 0o600 });
  const actualCapB = await authorizeSourceDirectory(env.mediaB);
  const sourceB = owner.repository.sources.authorize(randomUUID(), actualCapB);
  const libB = owner.repository.localCatalog.registerRoot({
    commandId: randomUUID(),
    sourceRootId: sourceB.id,
    role: 'library',
  });
  const stB = await lstat(path.join(env.mediaB, relB), { bigint: true });
  // 故意让根 B 的历史扫描使用根 A 的旧 devA1（检验跨根绝不能借用根 A 的证明！）
  const foreignDevSig = [rootA.dev1, stB.ino, stB.size, stB.mtimeNs, stB.ctimeNs].join(':');
  const seedJobB = owner.repository.localScan.start({
    commandId: randomUUID(),
    datasetId: env.datasetId,
    libraryRootId: libB.id,
    expectedRootRevision: libB.revision,
    parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
  }).job;
  const runB = owner.repository.localScan.resume({
    commandId: randomUUID(),
    jobId: seedJobB.jobId,
    expectedRevision: seedJobB.jobRevision,
  });
  const batchB: ScanPreparedBatch = {
    batchId: randomUUID(),
    jobId: runB.jobId,
    expectedJobRevision: runB.jobRevision,
    checkpointBefore: runB.checkpointRef,
    items: [
      {
        relative: relB,
        signature: foreignDevSig,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: { title: '跨根B', artist: '合成艺人', album: '合成专辑B' },
        failureCode: null,
        reused: false,
        readFacts: {
          technical: {
            container: 'WAVE',
            codec: 'PCM',
            lossless: true,
            sampleRateHz: 48000,
            channels: 2,
            bitsPerSample: 16,
            durationSeconds: 1,
            evidence: 'bounded-parser-reported',
          },
          coverEvidence: [],
          readEvidence: {
            bytesRead: 44,
            readCalls: 1,
            maxReadBytes: 44,
            allocationBytes: 44,
            elapsedMs: 1,
            wholeAudioHash: false,
            wholeAudioDecode: false,
          },
        },
      },
    ],
    frontier: [],
    completed: true,
  };
  owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: runB.jobId, batch: batchB });
  owner.repository.localScan.privateCommitBatch({
    commandId: randomUUID(),
    jobId: runB.jobId,
    batchId: batchB.batchId,
    expectedRevision: runB.jobRevision,
  });

  // 1) 对无证明的根 B 直接提交 reused=true (devA1 -> actualDevB) 必须被 Store 拒绝
  const tryJobB = owner.repository.localScan.start({
    commandId: randomUUID(),
    datasetId: env.datasetId,
    libraryRootId: libB.id,
    expectedRootRevision: libB.revision,
    parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
  }).job;
  const tryRunB = owner.repository.localScan.resume({
    commandId: randomUUID(),
    jobId: tryJobB.jobId,
    expectedRevision: tryJobB.jobRevision,
  });
  const liveSigB = [stB.dev, stB.ino, stB.size, stB.mtimeNs, stB.ctimeNs].join(':');
  const forgedReuseBatch: ScanPreparedBatch = {
    batchId: randomUUID(),
    jobId: tryRunB.jobId,
    expectedJobRevision: tryRunB.jobRevision,
    checkpointBefore: tryRunB.checkpointRef,
    items: [
      {
        relative: relB,
        signature: liveSigB,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: {},
        failureCode: null,
        reused: true,
        readFacts: null,
      },
    ],
    frontier: [],
    completed: true,
  };
  owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: tryRunB.jobId, batch: forgedReuseBatch });
  assert.throws(
    () =>
      owner.repository.localScan.privateCommitBatch({
        commandId: randomUUID(),
        jobId: tryRunB.jobId,
        batchId: forgedReuseBatch.batchId,
        expectedRevision: tryRunB.jobRevision,
      }),
    /复用扫描结果的原签名或解析器已改变/,
    '无重挂证明的根 B 不得借用根 A 的证明复用旧签名',
  );
  owner.repository.localScan.cancel({
    commandId: randomUUID(),
    jobId: tryRunB.jobId,
    expectedRevision: tryRunB.jobRevision,
  });

  // 2) 对无证明的根 B 启动增量扫描必须仍按原保护中止（不忽略 dev）
  const incB = owner.scanner.start(
    { commandId: randomUUID(), libraryRootId: libB.id, expectedRootRevision: libB.revision },
    'ingest-v1',
  );
  await owner.scanner.privateWait(incB.jobId);
  assert.equal(owner.scanner.get(incB.jobId).phase, 'failed', '无重挂证明的 dev 变化增量扫描必须失败');

  // 3) 即使根 A 拥有合法重挂证明，若尝试对未知 dev（不在 previousDevs 中）或篡改 mtime 的签名提交 reused=true，仍必须拒绝
  const stA = await lstat(path.join(env.mediaA, 'a.wav'), { bigint: true });
  const alteredMtimeSigA = [stA.dev, stA.ino, stA.size, stA.mtimeNs + 1n, stA.ctimeNs].join(':');
  const tryJobA = owner.repository.localScan.start({
    commandId: randomUUID(),
    datasetId: env.datasetId,
    libraryRootId: rootA.root.id,
    expectedRootRevision: rootA.root.revision,
    parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
  }).job;
  const tryRunA = owner.repository.localScan.resume({
    commandId: randomUUID(),
    jobId: tryJobA.jobId,
    expectedRevision: tryJobA.jobRevision,
  });
  const forgedMtimeBatch: ScanPreparedBatch = {
    batchId: randomUUID(),
    jobId: tryRunA.jobId,
    expectedJobRevision: tryRunA.jobRevision,
    checkpointBefore: tryRunA.checkpointRef,
    items: [
      {
        relative: 'a.wav',
        signature: alteredMtimeSigA,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: {},
        failureCode: null,
        reused: true,
        readFacts: null,
      },
    ],
    frontier: [],
    completed: true,
  };
  owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: tryRunA.jobId, batch: forgedMtimeBatch });
  assert.throws(
    () =>
      owner.repository.localScan.privateCommitBatch({
        commandId: randomUUID(),
        jobId: tryRunA.jobId,
        batchId: forgedMtimeBatch.batchId,
        expectedRevision: tryRunA.jobRevision,
      }),
    /复用扫描结果的原签名或解析器已改变/,
    '余四字段（mtime）任何变动即使存在重挂证明也必须拒绝复用',
  );
  owner.repository.localScan.cancel({
    commandId: randomUUID(),
    jobId: tryRunA.jobId,
    expectedRevision: tryRunA.jobRevision,
  });

  await owner.close();
  env.verifyReadonlyAudit();
});


test('C29 合成验证 4：连续重挂 (dev1→dev2→dev3)、中途扫描、冷重启溯源、历史已升版不倒改与撤权失效', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();
  const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['chain.wav', 'historic.wav'], 9300n);

  // 先在 dev1 模拟 historic.wav 历史上已发生过一次真实换版（fileRevision="2"），确保不会倒改历史修订
  const historicIds = seeded.tracks.get('historic.wav')!;
  await writeFile(path.join(env.mediaA, 'historic.wav'), makeWaveBytes(600, 0x44), { mode: 0o600 });
  const histStatDev1V2 = await lstat(path.join(env.mediaA, 'historic.wav'), { bigint: true });
  const histSigDev1V2 = [seeded.dev1, histStatDev1V2.ino, histStatDev1V2.size, histStatDev1V2.mtimeNs, histStatDev1V2.ctimeNs].join(':');
  const historicStateBefore = owner.repository.localScan.privateCurrentFileState(seeded.root.id, 'historic.wav')!;
  const preHistJob = owner.repository.localScan.start({
    commandId: randomUUID(),
    datasetId: env.datasetId,
    libraryRootId: seeded.root.id,
    expectedRootRevision: seeded.root.revision,
    parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
  }).job;
  const preHistRun = owner.repository.localScan.resume({
    commandId: randomUUID(),
    jobId: preHistJob.jobId,
    expectedRevision: preHistJob.jobRevision,
  });
  const preHistBatch: ScanPreparedBatch = {
    batchId: randomUUID(),
    jobId: preHistRun.jobId,
    expectedJobRevision: preHistRun.jobRevision,
    checkpointBefore: preHistRun.checkpointRef,
    items: [
      {
        relative: 'historic.wav',
        signature: histSigDev1V2,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: { title: '曲目-historic.wav', artist: '合成艺人', album: '合成专辑' },
        failureCode: null,
        reused: false,
        readFacts: historicStateBefore.value.readFacts!,
      },
    ],
    frontier: [],
    completed: true,
  };
  owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: preHistRun.jobId, batch: preHistBatch });
  owner.repository.localScan.privateCommitBatch({
    commandId: randomUUID(),
    jobId: preHistRun.jobId,
    batchId: preHistBatch.batchId,
    expectedRevision: preHistRun.jobRevision,
  });
  assert.equal(owner.repository.localCatalog.asset(historicIds.assetId).fileRevision, '2');

  const middleDev = (BigInt(seeded.actualCap.dev) + 8500n).toString();
  const middleCap = owner.repository.sources.privateReauthorizeRemount(
    randomUUID(),
    seeded.captured,
    { ...seeded.actualCap, id: seeded.captured.id, dev: middleDev },
    createHash('sha256').update('chain-1').digest('hex'),
    SHARE_A,
  );
  assert.equal(middleCap.readonlyRemountProof?.version, 2);

  // 在 dev2 阶段，两首均经 C29 重挂复用平滑过渡到 middleDev，chain.wav 保持 "1"，historic.wav 保持 "2"
  const histSigDev2 = [middleDev, ...histSigDev1V2.split(':').slice(1)].join(':');
  const histJob = owner.repository.localScan.start({
    commandId: randomUUID(),
    datasetId: env.datasetId,
    libraryRootId: seeded.root.id,
    expectedRootRevision: seeded.root.revision,
    parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
  }).job;
  const histRun = owner.repository.localScan.resume({
    commandId: randomUUID(),
    jobId: histJob.jobId,
    expectedRevision: histJob.jobRevision,
  });
  const histBatch: ScanPreparedBatch = {
    batchId: randomUUID(),
    jobId: histRun.jobId,
    expectedJobRevision: histRun.jobRevision,
    checkpointBefore: histRun.checkpointRef,
    items: [
      {
        relative: 'historic.wav',
        signature: histSigDev2,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: {},
        failureCode: null,
        reused: true,
        readFacts: null,
      },
      {
        // chain.wav 在 dev2 阶段由 C29 逻辑以 reused=true 平滑过渡，fileRevision 保持 "1"
        relative: 'chain.wav',
        signature: [middleDev, ...seeded.signatures.get('chain.wav')!.split(':').slice(1)].join(':'),
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: {},
        failureCode: null,
        reused: true,
        readFacts: null,
      },
    ],
    frontier: [],
    completed: true,
  };
  owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: histRun.jobId, batch: histBatch });
  owner.repository.localScan.privateCommitBatch({
    commandId: randomUUID(),
    jobId: histRun.jobId,
    batchId: histBatch.batchId,
    expectedRevision: histRun.jobRevision,
  });

  const chainIds = seeded.tracks.get('chain.wav')!;
  assert.equal(owner.repository.localCatalog.asset(chainIds.assetId).fileRevision, '1');
  assert.equal(owner.repository.localCatalog.asset(historicIds.assetId).fileRevision, '2');

  // 连续重挂 #2 (dev2 -> actualDev=dev3)，形成 previousDevs: [dev1, dev2] -> currentDev: dev3
  const recovery2 = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
    observeMount: async () => smbEvidence(SHARE_A, 'chain-2'),
  });
  assert.equal(recovery2.recovered, 1);
  const rootAtDev3 = owner.repository.sources.root(seeded.captured.id);
  assert.ok(rootAtDev3.readonlyRemountProof?.version === 2);
  assert.deepEqual(rootAtDev3.readonlyRemountProof.previousDevs, [seeded.dev1, middleDev]);

  // 关键边界：在 dev3 尚未扫描之前先冷重开！
  // 此时 chain.wav 的 batch1 在 dev1、file_state 在 dev2、当前根在 dev3 —— 旧 iPhone 与原件读取必须全通过！
  await owner.close();
  env.verifyReadonlyAudit();

  const coldPreScan = env.openOwner();
  const preScanTracks = coldPreScan.listLegacyTracks().sort((a, b) => a.title.localeCompare(b.title));
  assert.equal(preScanTracks.length, 2);
  assert.ok(preScanTracks.every((tr) => tr.availability === 'available'), 'dev1→dev2→dev3 未扫描前冷开两曲均应可播');
  const chainStateAtDev2 = coldPreScan.repository.localScan.privateCurrentFileState(seeded.root.id, 'chain.wav')!;
  assert.equal(chainStateAtDev2.value.signature.split(':')[0], middleDev);
  const leasePre = await openLocalPlaybackReadonlySource(
    coldPreScan.repository.sources.root(seeded.captured.id),
    'chain.wav',
    chainStateAtDev2.value.signature,
  );
  try {
    await leasePre.verify();
  } finally {
    await leasePre.close();
  }

  // 在 dev3 执行全量扫描：两首均应零重读，chain.wav 保持 "1"，historic.wav 保持 "2"（既不倒改也不升至 "3"）
  coldPreScan.reads.length = 0;
  const scanDev3 = coldPreScan.scanner.start({
    commandId: randomUUID(),
    libraryRootId: seeded.root.id,
    expectedRootRevision: seeded.root.revision,
  });
  await coldPreScan.scanner.privateWait(scanDev3.jobId);
  assert.equal(coldPreScan.scanner.get(scanDev3.jobId).phase, 'completed');
  assert.deepEqual(coldPreScan.reads, [], 'dev3 全量扫描应零重读');
  assert.equal(coldPreScan.repository.localCatalog.asset(chainIds.assetId).fileRevision, '1');
  assert.equal(coldPreScan.repository.localCatalog.asset(historicIds.assetId).fileRevision, '2');
  assert.deepEqual(
    coldPreScan.listLegacyTracks().sort((a, b) => a.title.localeCompare(b.title)),
    preScanTracks,
    'dev3 扫描后旧 iPhone versionId/contentRevision/availability 必须零变化',
  );

  // 撤权后立即失效，proof 不赋予后续许可
  coldPreScan.repository.sources.revoke({ commandId: randomUUID(), id: seeded.captured.id });
  assert.equal(
    coldPreScan.repository.localScan.privateDisplayFileParameters(
      chainIds.trackId,
      coldPreScan.repository.localCatalog.asset(chainIds.assetId),
      'mobile-catalog',
    ),
    null,
  );
  assert.equal(
    readonlySourceCatalogFileAvailable(
      coldPreScan.repository.sources.root(seeded.captured.id),
      'chain.wav',
      coldPreScan.repository.localScan.privateCurrentFileState(seeded.root.id, 'chain.wav')!.value.signature,
      'WAVE',
    ),
    false,
  );

  await coldPreScan.close();
  env.verifyReadonlyAudit();
});

test('C29 合成验证 5：证明原语严格闭集核验（v1/v2、连续重挂、未知设备、篡改、四字段与未授权全拒绝）', async (t) => {
  const env = await createSyntheticEnv(t);
  const actual = await authorizeSourceDirectory(env.mediaA);
  const id = randomUUID();
  const dev1 = (BigInt(actual.dev) + 101n).toString();
  const dev2 = (BigInt(actual.dev) + 102n).toString();
  const dev3 = actual.dev;
  const unknownDev = (BigInt(actual.dev) + 999n).toString();

  const cap1: RootCapability = { ...actual, id, dev: dev1 };
  const cap2Base: RootCapability = { ...actual, id, dev: dev2 };
  const cap3Base: RootCapability = { ...actual, id, dev: dev3 };

  const proofV1 = createSourceRemountProof(cap1, cap3Base, '1'.repeat(64));
  const rootV1: RootCapability = { ...cap3Base, readonlyRemountProof: proofV1 };

  const proofV2Step1 = createSourceRemountProof(cap1, cap2Base, '2'.repeat(64), SHARE_A);
  const cap2: RootCapability = { ...cap2Base, readonlyRemountProof: proofV2Step1 };
  const proofV2Step2 = createSourceRemountProof(cap2, cap3Base, '3'.repeat(64), SHARE_A);
  const rootV2: RootCapability = { ...cap3Base, readonlyRemountProof: proofV2Step2 };

  const sig1 = `${dev1}:555:4096:1700000000000:1700000000000`;
  const sig2 = `${dev2}:555:4096:1700000000000:1700000000000`;
  const sig3 = `${dev3}:555:4096:1700000000000:1700000000000`;
  const sigUnknown = `${unknownDev}:555:4096:1700000000000:1700000000000`;

  // 合法 v1 / v2 映射通过
  assert.equal(isSourceRemountProvenDeviceTransition(rootV1, dev1, dev3), true);
  assert.equal(isSourceRemountEquivalentSignature(rootV1, sig1, sig3), true);
  assert.equal(areSourceRemountProvenSignatures(rootV1, sig1, sig3), true);

  assert.equal(isSourceRemountProvenDeviceTransition(rootV2, dev1, dev3), true);
  assert.equal(isSourceRemountProvenDeviceTransition(rootV2, dev2, dev3), true);
  assert.equal(isSourceRemountEquivalentSignature(rootV2, sig1, sig3), true);
  assert.equal(isSourceRemountEquivalentSignature(rootV2, sig2, sig3), true);
  // v2 连续重挂时，dev1 与 dev2 互为同源证明签名（二者均映射至当前 dev3）
  assert.equal(areSourceRemountProvenSignatures(rootV2, sig1, sig2), true);
  assert.equal(areSourceRemountProvenSignatures(rootV2, sig1, sig3), true);
  assert.equal(areSourceRemountProvenSignatures(rootV2, sig2, sig3), true);
  // 但 isSourceRemountEquivalentSignature 要求第二参数必须是当前真实 dev3，拒绝过时目标 dev2
  assert.equal(isSourceRemountEquivalentSignature(rootV2, sig1, sig2), false);

  // 无证明、未知 dev、相同签名、四字段任意改 1 均严格拒绝
  assert.equal(isSourceRemountEquivalentSignature(cap3Base, sig1, sig3), false);
  assert.equal(areSourceRemountProvenSignatures(cap3Base, sig1, sig3), false);
  assert.equal(isSourceRemountProvenDeviceTransition(rootV2, unknownDev, dev3), false);
  assert.equal(isSourceRemountEquivalentSignature(rootV2, sigUnknown, sig3), false);
  assert.equal(areSourceRemountProvenSignatures(rootV2, sigUnknown, sig3), false);
  assert.equal(isSourceRemountEquivalentSignature(rootV2, sig3, sig3), false);
  assert.equal(areSourceRemountProvenSignatures(rootV2, sig3, sig3), false);
  for (const fieldIdx of [1, 2, 3, 4]) {
    const pieces = sig3.split(':');
    pieces[fieldIdx] = (BigInt(pieces[fieldIdx]!) + 1n).toString();
    const mutated = pieces.join(':');
    assert.equal(isSourceRemountEquivalentSignature(rootV2, sig1, mutated), false);
    assert.equal(areSourceRemountProvenSignatures(rootV2, sig1, mutated), false);
  }

  // 根未授权、篡改 proof 字段、换 rootId/path/ino 全部拒绝
  const badRoots: RootCapability[] = [
    { ...rootV2, authorized: false },
    { ...rootV2, id: randomUUID() },
    { ...rootV2, path: env.mediaB },
    { ...rootV2, ino: '0' },
    { ...rootV2, dev: dev2 },
    { ...rootV2, readonlyRemountProof: { ...proofV2Step2, sourceRootId: randomUUID() } },
    { ...rootV2, readonlyRemountProof: { ...proofV2Step2, pathSha256: '0'.repeat(64) } },
    { ...rootV2, readonlyRemountProof: { ...proofV2Step2, extra: 1 } as unknown as typeof proofV2Step2 },
  ];
  for (const bad of badRoots) {
    assert.equal(isSourceRemountProvenDeviceTransition(bad, dev1, dev3), false);
    assert.equal(isSourceRemountEquivalentSignature(bad, sig1, sig3), false);
    assert.equal(areSourceRemountProvenSignatures(bad, sig1, sig3), false);
  }
});

test('C29 合成验证 6：全量扫描中真实改字节正常升版、根重关联(relink)即使目标根有重挂证明也不得跨根复用', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();
  const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['stay.wav', 'changed.wav'], 9400n);
  await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
    observeMount: async () => smbEvidence(SHARE_A, 'r6-1'),
  });

  // 全量扫描中同时包含未变文件(stay.wav)与真实改字节文件(changed.wav)
  await writeFile(path.join(env.mediaA, 'changed.wav'), makeWaveBytes(720, 0x88), { mode: 0o600 });
  owner.reads.length = 0;
  const fullJob = owner.scanner.start({
    commandId: randomUUID(),
    libraryRootId: seeded.root.id,
    expectedRootRevision: seeded.root.revision,
  });
  await owner.scanner.privateWait(fullJob.jobId);
  assert.equal(owner.scanner.get(fullJob.jobId).phase, 'completed');
  assert.deepEqual(owner.reads, ['changed.wav'], '全量扫描中仅真实改字节文件应重读');
  assert.equal(owner.repository.localCatalog.asset(seeded.tracks.get('stay.wav')!.assetId).fileRevision, '1');
  assert.equal(owner.repository.localCatalog.asset(seeded.tracks.get('changed.wav')!.assetId).fileRevision, '2');

  // 根重关联 (relink) 到全新 sourceRootId（即使新源根自身带有合法重挂证明，也绝不能复用旧 sourceRootId/旧 rootRevision 的扫描事实）
  const mediaRelink = path.join(env.directory, '合成重关联目录');
  await mkdir(mediaRelink, { mode: 0o700 });
  await writeFile(path.join(mediaRelink, 'stay.wav'), seeded.fileBytes.get('stay.wav')!, { flag: 'wx', mode: 0o600 });
  const relinkActual = await authorizeSourceDirectory(mediaRelink);
  const relinkOldDev = (BigInt(relinkActual.dev) + 9500n).toString();
  const relinkOldCap = owner.repository.sources.authorize(randomUUID(), { ...relinkActual, dev: relinkOldDev });
  owner.repository.sources.privateReauthorizeRemount(
    randomUUID(),
    relinkOldCap,
    { ...relinkActual, id: relinkOldCap.id },
    createHash('sha256').update('relink-proof').digest('hex'),
    SHARE_B,
  );
  const relinkedRoot = owner.repository.localCatalog.relinkRoot({
    commandId: randomUUID(),
    rootId: seeded.root.id,
    expectedRevision: seeded.root.revision,
    sourceRootId: relinkOldCap.id,
    role: 'library',
  });
  assert.equal(relinkedRoot.revision, '2');

  owner.reads.length = 0;
  const relinkScan = owner.scanner.start({
    commandId: randomUUID(),
    libraryRootId: relinkedRoot.id,
    expectedRootRevision: relinkedRoot.revision,
  });
  await owner.scanner.privateWait(relinkScan.jobId);
  assert.equal(owner.scanner.get(relinkScan.jobId).phase, 'completed');
  assert.deepEqual(owner.reads, ['stay.wav'], '根重关联后必须重新读取并刷新资产修订，不得复用旧源根事实');
  const afterRelinkAsset = owner.repository.localCatalog.asset(seeded.tracks.get('stay.wav')!.assetId);
  assert.equal(afterRelinkAsset.sourceRootId, relinkOldCap.id);
  assert.equal(afterRelinkAsset.rootRevision, '2');
  assert.equal(afterRelinkAsset.fileRevision, '2');

  await owner.close();
  env.verifyReadonlyAudit();
});

for (const ingest of [false, true] as const) {
  test(`C29A 跨扫描持票与原件 FD 连续性（${ingest ? 'ingest-v1 增量' : '全量'}扫描）：同源已确认挂载内旧 iPhone/Mac 播放在扫描提交期间不中断`, async (t) => {
    const env = await createSyntheticEnv(t);
    const owner = env.openOwner();
    const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['live.wav'], 9600n);
    const recovery = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
      observeMount: async () => smbEvidence(SHARE_A, `c29a-live-${ingest}`),
    });
    assert.equal(recovery.recovered, 1);

    const beforeTracks = owner.listLegacyTracks();
    assert.equal(beforeTracks.length, 1);
    assert.equal(beforeTracks[0]!.availability, 'available');

    const { trackId, assetId } = seeded.tracks.get('live.wav')!;
    const selection = { local_track_id: trackId, asset_id: assetId, expected_asset_revision: '1' };
    const capturedMobile = owner.tickets.captureMobile(selection);
    assert.ok(isLocalSourceCaptureResult(capturedMobile));
    const liveBytes = seeded.fileBytes.get('live.wav')!;

    // 同时持有 Mac Roon/AudioEngine 票据与旁置 LRC，验证歌词读取与 fence 引用也不受扫描误撤销
    await writeFile(path.join(env.mediaA, 'live.lrc'), '[00:01.00]同源重挂跨扫描歌词\n', { mode: 0o600 });
    const capturedMac = owner.tickets.capture({
      schema_version: '1.2',
      request_id: randomUUID(),
      route: 'roon_audio_input',
      source_kind: 'local_file',
      action: 'PLAY_NOW',
      target: { core_id: 'mousa-local-audio', zone_id: 'zone-c29a' },
      local_track_id: trackId,
      asset_id: assetId,
      expected_asset_revision: '1',
    });

    const lease = await owner.pool.prepare(
      {
        source_kind: 'local_file',
        status: 'prepared_descriptor',
        target: { core_id: 'mousa-local-audio', zone_id: 'zone-c29a' },
        facts: capturedMobile.facts,
      },
      { ownerId: 'c29a-mobile', attempt: 1, isCurrent: () => owner.tickets.revalidate(capturedMobile.ticketId) },
    );
    try {
      // 1. 扫描前先校验并读出前 64 字节，保持票据与 FD 持续打开
      await lease.verify();
      const headChunks: Buffer[] = [];
      for await (const chunk of lease.readSlice(0, 63, new AbortController().signal)) {
        headChunks.push(chunk);
      }
      assert.ok(Buffer.concat(headChunks).equals(liveBytes.subarray(0, 64)));

      // 2. 持票且持 FD 期间执行全量或 ingest-v1 增量扫描，平滑迁移 local_scan_file_state.signature (dev1 -> dev2)
      owner.reads.length = 0;
      const commandId = ingest ? ingestCommandId() : randomUUID();
      const job = owner.scanner.start({
        commandId,
        libraryRootId: seeded.root.id,
        expectedRootRevision: seeded.root.revision,
      });
      await owner.scanner.privateWait(job.jobId);
      assert.equal(owner.scanner.get(job.jobId).phase, 'completed');
      assert.deepEqual(owner.reads, [], '已证实同源重挂扫描不得重读原音频');

      const freshMobile = owner.tickets.captureMobile(selection);
      assert.notEqual(
        capturedMobile.facts.observation!.signature,
        freshMobile.facts.observation!.signature,
        '扫描后 state 签名应已平滑迁移至新 dev',
      );
      assert.equal(
        areLocalSourceFactsEquivalentOnSameMount(capturedMobile.facts, freshMobile.facts),
        true,
        '同一已确认挂载内仅 observation.signature dev 迁移必须判为等价事实',
      );
      assert.equal(
        areLocalSourceFactsEquivalentOnSameMount(freshMobile.facts, capturedMobile.facts),
        false,
        '不得允许逆向(dev2→dev1)签名等价',
      );
      owner.tickets.release(freshMobile.ticketId);

      // 3. 旧票据、打开中的 FD 后半段读取、Mac 歌词读取与版本号全部保持连续
      assert.equal(owner.tickets.revalidate(capturedMobile.ticketId), true, '旧端活动票据在同源扫描提交后必须仍有效');
      assert.equal(owner.tickets.revalidate(capturedMac.ticketId), true, 'Mac 端活动票据在同源扫描提交后必须仍有效');
      await lease.verify();
      const tailChunks: Buffer[] = [];
      for await (const chunk of lease.readSlice(64, liveBytes.length - 1, new AbortController().signal)) {
        tailChunks.push(chunk);
      }
      assert.ok(Buffer.concat(tailChunks).equals(liveBytes.subarray(64)), '后半段原件字节必须无中断完整读出');

      const lyrics = await owner.tickets.readLyrics(capturedMac.ticketId);
      assert.equal(lyrics.status, 'ready');
      assert.equal(lyrics.lines.length, 1);

      const afterTracks = owner.listLegacyTracks();
      assert.equal(afterTracks[0]!.versionId, beforeTracks[0]!.versionId);
      assert.equal(afterTracks[0]!.availability, 'available');
    } finally {
      await lease.close();
      owner.tickets.release(capturedMobile.ticketId);
      owner.tickets.release(capturedMac.ticketId);
    }

    await owner.close();
    env.verifyReadonlyAudit();
  });
}

for (const boundaryKind of [
  'pre-remount-ticket-cannot-cross-remount',
  'new-remount-and-bounce-back',
  'source-revoked',
  'same-size-audio-modified',
  'same-bytes-new-inode',
] as const) {
  test(`C29A 严格失效边界（${boundaryKind}）：撤权、真实换版与跨越真实重挂边界均必须立刻失效`, async (t) => {
    const env = await createSyntheticEnv(t);
    const owner = env.openOwner();
    const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['guard.wav'], 9700n);
    const { trackId, assetId } = seeded.tracks.get('guard.wav')!;
    const selection = { local_track_id: trackId, asset_id: assetId, expected_asset_revision: '1' };

    if (boundaryKind === 'pre-remount-ticket-cannot-cross-remount') {
      // 重挂前在 dev1 上捕获的票据，在真实重挂 dev1 -> dev2 提交时必须立刻失效
      const beforeRemountCap = owner.tickets.captureMobile(selection);
      assert.equal(owner.tickets.revalidate(beforeRemountCap.ticketId), true);
      const recovery = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
        observeMount: async () => smbEvidence(SHARE_A, 'c29a-pre-remount'),
      });
      assert.equal(recovery.recovered, 1);
      assert.equal(owner.tickets.revalidate(beforeRemountCap.ticketId), false, '旧挂载票据绝不能跨越真实重挂边界');
      owner.tickets.release(beforeRemountCap.ticketId);
      await owner.close();
      return;
    }

    const recovery = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
      observeMount: async () => smbEvidence(SHARE_A, `c29a-b-${boundaryKind}`),
    });
    assert.equal(recovery.recovered, 1);
    const rootAtDev2 = owner.repository.sources.root(seeded.captured.id);

    const captured = owner.tickets.captureMobile(selection);
    const lease = await owner.pool.prepare(
      {
        source_kind: 'local_file',
        status: 'prepared_descriptor',
        target: { core_id: 'mousa-local-audio', zone_id: 'zone-c29a-guard' },
        facts: captured.facts,
      },
      { ownerId: 'c29a-guard', attempt: 1, isCurrent: () => owner.tickets.revalidate(captured.ticketId) },
    );
    try {
      await lease.verify();
      // 先在同挂载 dev2 下跑一次增量扫描，确认跨扫描本身不中断
      const first = owner.scanner.start({
        commandId: ingestCommandId(),
        libraryRootId: seeded.root.id,
        expectedRootRevision: seeded.root.revision,
      });
      await owner.scanner.privateWait(first.jobId);
      assert.equal(owner.scanner.get(first.jobId).phase, 'completed');
      assert.equal(owner.reads.length, 0);
      assert.equal(owner.tickets.revalidate(captured.ticketId), true);

      if (boundaryKind === 'source-revoked') {
        owner.repository.sources.revoke({ commandId: randomUUID(), id: seeded.captured.id });
        assert.throws(() => owner.tickets.captureMobile(selection));
      } else if (boundaryKind === 'new-remount-and-bounce-back') {
        // 跨越 dev2 -> dev3：原票据必须立刻永久失效
        const dev3Cap = owner.repository.sources.privateReauthorizeRemount(
          randomUUID(),
          rootAtDev2,
          { ...seeded.actualCap, id: seeded.captured.id, dev: (BigInt(seeded.actualCap.dev) + 8100n).toString() },
          createHash('sha256').update('c29a-hop-dev3').digest('hex'),
          SHARE_A,
        );
        assert.equal(owner.tickets.revalidate(captured.ticketId), false, '跨到新设备 dev3 时旧票据必须立刻失效');
        // 即使再重挂回 dev2，旧票据的 fence 已永久撤销且 proof 已变，仍必须保持失效；而新扫描仍保版 0 重读
        owner.repository.sources.privateReauthorizeRemount(
          randomUUID(),
          dev3Cap,
          { ...seeded.actualCap, id: seeded.captured.id },
          createHash('sha256').update('c29a-hop-back-dev2').digest('hex'),
          SHARE_A,
        );
        owner.reads.length = 0;
        const backScan = owner.scanner.start({
          commandId: randomUUID(),
          libraryRootId: seeded.root.id,
          expectedRootRevision: seeded.root.revision,
        });
        await owner.scanner.privateWait(backScan.jobId);
        assert.equal(owner.scanner.get(backScan.jobId).phase, 'completed');
        assert.equal(owner.reads.length, 0);
        assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '1');
      } else {
        const filePath = path.join(env.mediaA, 'guard.wav');
        const nextBytes = Buffer.from(seeded.fileBytes.get('guard.wav')!);
        if (boundaryKind === 'same-size-audio-modified') {
          await new Promise((resolve) => setTimeout(resolve, 15));
          nextBytes.writeInt16LE(882, 44);
          await writeFile(filePath, nextBytes, { mode: 0o600 });
        } else {
          await writeFile(`${filePath}.new`, nextBytes, { flag: 'wx', mode: 0o600 });
          await rename(`${filePath}.new`, filePath);
        }
        owner.reads.length = 0;
        const rescan = owner.scanner.start({
          commandId: randomUUID(),
          libraryRootId: seeded.root.id,
          expectedRootRevision: seeded.root.revision,
        });
        await owner.scanner.privateWait(rescan.jobId);
        assert.equal(owner.scanner.get(rescan.jobId).phase, 'completed');
        assert.deepEqual(owner.reads, ['guard.wav']);
        assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '2');
        assert.throws(() => owner.tickets.captureMobile(selection));
      }

      assert.equal(owner.tickets.revalidate(captured.ticketId), false);
      await assert.rejects(() => lease.verify());
    } finally {
      await lease.close();
      owner.tickets.release(captured.ticketId);
    }

    await owner.close();
    env.verifyReadonlyAudit();
  });
}

for (const mode of ['remount', 'same-device'] as const) {
  for (const failureCode of ['TIMEOUT', 'BUDGET_EXCEEDED'] as const) {
    for (const ingest of [false, true] as const) {
      test(`C29B 真实改字节遇首扫 ${failureCode} 后恢复（${mode === 'remount' ? '已证实重挂' : '同设备对照'} · ${ingest ? 'ingest-v1 增量' : '全量'}）：恰升一次 replace-asset 且旧端可播`, async (t) => {
        const env = await createSyntheticEnv(t);
        let injectFailure: 'ok' | 'TIMEOUT' | 'BUDGET_EXCEEDED' = failureCode;
        const owner = env.openOwner({
          readBehavior: () => injectFailure,
        });
        const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['recover.wav'], mode === 'remount' ? 9800n : 0n);
        if (mode === 'remount') {
          const rec = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
            observeMount: async () => smbEvidence(SHARE_A, `c29b-${failureCode}-${ingest}`),
          });
          assert.equal(rec.recovered, 1);
        }
        const { trackId, assetId } = seeded.tracks.get('recover.wav')!;
        const beforeTrack = owner.listLegacyTracks()[0]!;
        assert.equal(beforeTrack.availability, 'available');
        const replaceBefore = env.ledgerOperationCount(owner.repository, 'replace-asset');

        // 同路径、同大小真实修改音频字节，并使首次扫描返回 TIMEOUT / BUDGET_EXCEEDED
        await new Promise((resolve) => setTimeout(resolve, 15));
        const changed = Buffer.from(seeded.fileBytes.get('recover.wav')!);
        changed.writeInt16LE(-1331, 50);
        await writeFile(path.join(env.mediaA, 'recover.wav'), changed, { mode: 0o600 });

        const runScan = async (useIngest: boolean) => {
          const cmdId = useIngest ? ingestCommandId() : randomUUID();
          const job = owner.scanner.start({
            commandId: cmdId,
            libraryRootId: seeded.root.id,
            expectedRootRevision: seeded.root.revision,
          });
          await owner.scanner.privateWait(job.jobId);
          return owner.scanner.get(job.jobId);
        };

        const firstJob = await runScan(ingest);
        assert.equal(firstJob.phase, 'completed');
        const rejectedState = owner.repository.localScan.privateCurrentFileState(seeded.root.id, 'recover.wav')!.value;
        assert.equal(rejectedState.outcome, 'rejected');
        assert.equal(rejectedState.failureCode, failureCode);
        assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '1');
        assert.equal(env.ledgerOperationCount(owner.repository, 'replace-asset'), replaceBefore);

        // 第二次扫描恢复成功：比较有账本支撑的前次已接受原版，真实变化恰升一次至 '2'
        injectFailure = 'ok';
        const secondJob = await runScan(ingest);
        assert.equal(secondJob.phase, 'completed');
        const acceptedState = owner.repository.localScan.privateCurrentFileState(seeded.root.id, 'recover.wav')!.value;
        assert.equal(acceptedState.outcome, 'accepted');
        assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '2', '真实换字节经首扫拒收恢复后必须恰升一次至 fileRevision=2');
        assert.equal(env.ledgerOperationCount(owner.repository, 'replace-asset'), replaceBefore + 1);

        const afterTrack = owner.listLegacyTracks()[0]!;
        assert.equal(afterTrack.availability, 'available');
        assert.notEqual(afterTrack.versionId, beforeTrack.versionId);

        // 确认新版本读出的是修改后的字节，且后续复扫 0 重读保版 '2'
        const newTicket = owner.tickets.captureMobile({
          local_track_id: trackId,
          asset_id: assetId,
          expected_asset_revision: '2',
        });
        const newLease = await owner.pool.prepare(
          {
            source_kind: 'local_file',
            status: 'prepared_descriptor',
            target: { core_id: 'mousa-local-audio', zone_id: 'zone-c29b-recover' },
            facts: newTicket.facts,
          },
          { ownerId: 'c29b-recover', attempt: 1, isCurrent: () => owner.tickets.revalidate(newTicket.ticketId) },
        );
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of newLease.readSlice(0, changed.length - 1, new AbortController().signal)) chunks.push(chunk);
          assert.ok(Buffer.concat(chunks).equals(changed));
        } finally {
          await newLease.close();
          owner.tickets.release(newTicket.ticketId);
        }

        owner.reads.length = 0;
        const thirdJob = await runScan(!ingest);
        assert.equal(thirdJob.phase, 'completed');
        assert.equal(owner.reads.length, 0);
        assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '2');
        assert.equal(env.ledgerOperationCount(owner.repository, 'replace-asset'), replaceBefore + 1);

        await owner.close();
        const reopened = env.openOwner();
        assert.equal(reopened.listLegacyTracks()[0]!.availability, 'available');
        await reopened.close();
        env.verifyReadonlyAudit();
      });
    }
  }
}

for (const failureCode of ['TIMEOUT', 'BUDGET_EXCEEDED'] as const) {
  test(`C29B 同源原版经 ${failureCode} 恢复不误升版（同设备对照 / 重挂后拒收 / 拒收后重挂）与无证据换 dev 严禁复用`, async (t) => {
    // 1) 同设备对照：原文件未变 -> 写入同签名 rejected -> 真实扫描恢复 -> 0 次 replace-asset、版本不变
    {
      const env = await createSyntheticEnv(t);
      const owner = env.openOwner();
      const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['same-unchanged.wav'], 0n);
      const { assetId } = seeded.tracks.get('same-unchanged.wav')!;
      const beforeTrack = owner.listLegacyTracks()[0]!;
      assert.equal(beforeTrack.availability, 'available');
      const sig = seeded.signatures.get('same-unchanged.wav')!;
      const commitRejected = () => {
        const cur = owner.repository.localCatalog.root(seeded.root.id);
        const pending = owner.repository.localScan.start({
          commandId: randomUUID(),
          datasetId: env.datasetId,
          libraryRootId: cur.id,
          expectedRootRevision: cur.revision,
          parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        }).job;
        const job = owner.repository.localScan.resume({ commandId: randomUUID(), jobId: pending.jobId, expectedRevision: pending.jobRevision });
        const batch: ScanPreparedBatch = {
          batchId: randomUUID(),
          jobId: job.jobId,
          expectedJobRevision: job.jobRevision,
          checkpointBefore: job.checkpointRef,
          items: [{ relative: 'same-unchanged.wav', signature: sig, parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION, outcome: 'rejected', fields: null, failureCode, reused: false, readFacts: null }],
          frontier: [],
          completed: true,
        };
        owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
        owner.repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: job.jobId, batchId: batch.batchId, expectedRevision: job.jobRevision });
      };
      commitRejected();
      const replaceBefore = env.ledgerOperationCount(owner.repository, 'replace-asset');
      const recoverJob = owner.scanner.start({ commandId: randomUUID(), libraryRootId: seeded.root.id, expectedRootRevision: seeded.root.revision });
      await owner.scanner.privateWait(recoverJob.jobId);
      assert.equal(owner.scanner.get(recoverJob.jobId).phase, 'completed');
      assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '1', '同设备未变原版恢复不得误升 fileRevision');
      assert.equal(env.ledgerOperationCount(owner.repository, 'replace-asset'), replaceBefore);
      const afterTrack = owner.listLegacyTracks()[0]!;
      assert.equal(afterTrack.availability, 'available');
      assert.equal(afterTrack.versionId, beforeTrack.versionId);
      owner.reads.length = 0;
      const followJob = owner.scanner.start({ commandId: ingestCommandId(), libraryRootId: seeded.root.id, expectedRootRevision: seeded.root.revision });
      await owner.scanner.privateWait(followJob.jobId);
      assert.equal(owner.reads.length, 0);
      await owner.close();
      env.verifyReadonlyAudit();
    }

    // 2) 拒收后重挂 (dev1 遇拒收 -> 合法重挂 dev1→dev2 -> 在 dev2 上恢复，原文件未变)：
    //    尽管 previous(rejected) 为 dev1 且当前为 dev2，比较账本支撑的原批后仍应保版 '1' 不误升
    {
      const env = await createSyntheticEnv(t);
      const owner = env.openOwner();
      const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['cross-remount-recover.wav'], 9820n);
      const { assetId } = seeded.tracks.get('cross-remount-recover.wav')!;
      const sigDev1 = seeded.signatures.get('cross-remount-recover.wav')!;
      const cur = owner.repository.localCatalog.root(seeded.root.id);
      const pending = owner.repository.localScan.start({
        commandId: randomUUID(),
        datasetId: env.datasetId,
        libraryRootId: cur.id,
        expectedRootRevision: cur.revision,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
      }).job;
      const job = owner.repository.localScan.resume({ commandId: randomUUID(), jobId: pending.jobId, expectedRevision: pending.jobRevision });
      const batch: ScanPreparedBatch = {
        batchId: randomUUID(),
        jobId: job.jobId,
        expectedJobRevision: job.jobRevision,
        checkpointBefore: job.checkpointRef,
        items: [{ relative: 'cross-remount-recover.wav', signature: sigDev1, parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION, outcome: 'rejected', fields: null, failureCode, reused: false, readFacts: null }],
        frontier: [],
        completed: true,
      };
      owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
      owner.repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: job.jobId, batchId: batch.batchId, expectedRevision: job.jobRevision });

      const rec = await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
        observeMount: async () => smbEvidence(SHARE_A, `c29b-cross-${failureCode}`),
      });
      assert.equal(rec.recovered, 1);

      const replaceBefore = env.ledgerOperationCount(owner.repository, 'replace-asset');
      const recoverJob = owner.scanner.start({ commandId: ingestCommandId(), libraryRootId: seeded.root.id, expectedRootRevision: seeded.root.revision });
      await owner.scanner.privateWait(recoverJob.jobId);
      assert.equal(owner.scanner.get(recoverJob.jobId).phase, 'completed');
      assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '1', '先拒收再合法重挂的原版恢复不得误升 fileRevision');
      assert.equal(env.ledgerOperationCount(owner.repository, 'replace-asset'), replaceBefore);
      assert.equal(owner.listLegacyTracks()[0]!.availability, 'available');
      owner.reads.length = 0;
      const followJob = owner.scanner.start({ commandId: randomUUID(), libraryRootId: seeded.root.id, expectedRootRevision: seeded.root.revision });
      await owner.scanner.privateWait(followJob.jobId);
      assert.equal(owner.reads.length, 0);
      await owner.close();
      env.verifyReadonlyAudit();
    }

    // 3) 无重挂证明的未知 dev 经拒收再恢复：即使物理四字段相同也绝不可复用旧版，必须升版至 '2'
    {
      const env = await createSyntheticEnv(t);
      const owner = env.openOwner();
      const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['no-proof-recover.wav'], 0n);
      const { assetId } = seeded.tracks.get('no-proof-recover.wav')!;
      const st = await lstat(path.join(env.mediaA, 'no-proof-recover.wav'), { bigint: true });
      const unprovenSig = [(BigInt(st.dev) + 7777n).toString(), st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
      const commitItems = (items: ScanPreparedItem[]) => {
        const cur = owner.repository.localCatalog.root(seeded.root.id);
        const pending = owner.repository.localScan.start({
          commandId: randomUUID(),
          datasetId: env.datasetId,
          libraryRootId: cur.id,
          expectedRootRevision: cur.revision,
          parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        }).job;
        const job = owner.repository.localScan.resume({ commandId: randomUUID(), jobId: pending.jobId, expectedRevision: pending.jobRevision });
        const batch: ScanPreparedBatch = {
          batchId: randomUUID(),
          jobId: job.jobId,
          expectedJobRevision: job.jobRevision,
          checkpointBefore: job.checkpointRef,
          items,
          frontier: [],
          completed: true,
        };
        owner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
        owner.repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: job.jobId, batchId: batch.batchId, expectedRevision: job.jobRevision });
      };
      commitItems([{ relative: 'no-proof-recover.wav', signature: unprovenSig, parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION, outcome: 'rejected', fields: null, failureCode, reused: false, readFacts: null }]);
      commitItems([{
        relative: 'no-proof-recover.wav',
        signature: unprovenSig,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        outcome: 'accepted',
        fields: { title: '曲目-no-proof-recover.wav', artist: '合成艺人', album: '合成专辑' },
        failureCode: null,
        reused: false,
        readFacts: {
          technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 48000, channels: 2, bitsPerSample: 16, durationSeconds: 1, evidence: 'bounded-parser-reported' },
          coverEvidence: [],
          readEvidence: { bytesRead: 44, readCalls: 1, maxReadBytes: 44, allocationBytes: 44, elapsedMs: 1, wholeAudioHash: false, wholeAudioDecode: false },
        },
      }]);
      assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '2', '无合法重挂证明的 dev 变化经拒收恢复严禁复用旧版');
      await owner.close();
      env.verifyReadonlyAudit();
    }
  });
}

test('C29A 扫描源查找开销与历史审计：重挂与扫描期间热/冷索引均 O(1) 零全表历史扫描，未知写后仅 1 次有界 instr 回退', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();
  const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['cost1.wav', 'cost2.wav'], 9900n);
  // 冷重开以建立初始完整 scanOriginIndex（模拟生产启动态）
  await owner.close();

  const live = env.openOwner();
  live.repository.localCatalog.roots();
  const db = live.repository.localCatalog.privateRead((value) => value);
  assert.ok(currentScanOriginIndex(db), '冷启动后必须存在完整 scanOriginIndex');

  const countHistoryScans = (targetDb: DatabaseSync) => {
    const origPrepare = DatabaseSync.prototype.prepare;
    const stats = { history: 0, point: 0, hasInstr: 0 };
    const mocked = t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
      const stmt = origPrepare.call(this, sql);
      if (this !== targetDb) return stmt;
      const isOrigin = sql.includes('FROM local_scan_batches b') && sql.includes("json_each(b.result");
      const isPoint = /\bb\.id\s*=\s*@batch\b/u.test(sql);
      if (isOrigin) {
        for (const method of ['get', 'all', 'iterate'] as const) {
          const orig = stmt[method];
          t.mock.method(stmt, method, (...args: unknown[]) => {
            if (isPoint) stats.point++;
            else {
              stats.history++;
              if (sql.includes('instr(b.result,@asset)>0')) stats.hasInstr++;
            }
            return Reflect.apply(orig, stmt, args);
          });
        }
      }
      return stmt;
    });
    return { stats, restore: () => mocked.mock.restore() };
  };

  // 1. 合法重挂 dev1 -> dev2 后，scanOriginIndex 应继续存活，不被无谓丢弃
  const recovery = await recoverLocalLibrarySourceRemounts(live.repository, () => {}, {
    observeMount: async () => smbEvidence(SHARE_A, 'c29a-cost-1'),
  });
  assert.equal(recovery.recovered, 1);
  assert.ok(currentScanOriginIndex(db), '合法重挂仅写 source_roots/source_ledger，应保留原 scanOriginIndex');

  // 2. 重挂后扫描提交 reused 批，publishOrigins 续接后 scanOriginIndex 仍存活
  const job = live.scanner.start({
    commandId: randomUUID(),
    libraryRootId: seeded.root.id,
    expectedRootRevision: seeded.root.revision,
  });
  await live.scanner.privateWait(job.jobId);
  assert.equal(live.scanner.get(job.jobId).phase, 'completed');
  assert.equal(live.reads.length, 0);
  assert.ok(currentScanOriginIndex(db), '同源重挂 reused 扫描提交后应保持 scanOriginIndex 存活');

  // 3. 热路径查询两首曲目的 privateDisplayFileParameters：必须 0 次历史全表扫描（纯 O(1) 点查）
  const hotObs = countHistoryScans(db);
  for (const rel of ['cost1.wav', 'cost2.wav']) {
    const { trackId, assetId } = seeded.tracks.get(rel)!;
    const params = live.repository.localScan.privateDisplayFileParameters(trackId, live.repository.localCatalog.asset(assetId));
    assert.ok(params);
    assert.equal(params.codec, 'PCM');
  }
  assert.equal(hotObs.stats.history, 0, '热索引命中下不得执行全表历史扫描');
  assert.ok(hotObs.stats.point >= 2);
  hotObs.restore();

  // 4. 未知同连接 DML 仍立即撤销 scanOriginIndex，无索引兜底对重挂 reused 项仅执行 1 次含 instr(@asset) 的合并历史查询（非两次）
  db.prepare("UPDATE physical_sequences SET next_value=next_value+1 WHERE format='cassette'").run();
  const fallbackObs = countHistoryScans(db);
  const { trackId, assetId } = seeded.tracks.get('cost1.wav')!;
  const fallbackParams = live.repository.localScan.privateDisplayFileParameters(trackId, live.repository.localCatalog.asset(assetId));
  assert.ok(fallbackParams);
  assert.equal(fallbackObs.stats.history, 1, '无索引兜底应合并为单次历史扫描而非两次全表扫描');
  assert.equal(fallbackObs.stats.hasInstr, 1, '无索引兜底历史查询必须包含 instr(b.result,@asset)>0 剪枝');
  fallbackObs.restore();

  // 5. 关闭重开冷启动后，identity 键 O(1) 命中，零历史全表扫描
  await live.close();
  const cold = env.openOwner();
  cold.repository.localCatalog.roots();
  const coldDb = cold.repository.localCatalog.privateRead((value) => value);
  assert.ok(currentScanOriginIndex(coldDb));
  const coldObs = countHistoryScans(coldDb);
  for (const rel of ['cost1.wav', 'cost2.wav']) {
    const info = seeded.tracks.get(rel)!;
    const params = cold.repository.localScan.privateDisplayFileParameters(info.trackId, cold.repository.localCatalog.asset(info.assetId));
    assert.ok(params);
    assert.equal(params.codec, 'PCM');
  }
  assert.equal(coldObs.stats.history, 0, '冷重开 identity 键 O(1) 命中不得执行历史全表扫描');
  coldObs.restore();

  // 6. 连续跳回 dev1 (dev1 -> dev2 已扫描 -> dev2 -> dev1 尚未扫描)：热索引仍 O(1) 命中零历史全表扫描
  const rootAtDev2 = cold.repository.sources.root(seeded.captured.id);
  cold.repository.sources.privateReauthorizeRemount(
    randomUUID(),
    rootAtDev2,
    { ...seeded.actualCap, id: seeded.captured.id, dev: seeded.dev1 },
    createHash('sha256').update('c29a-bounce-back-dev1').digest('hex'),
    SHARE_A,
  );
  assert.ok(currentScanOriginIndex(coldDb), '重挂跳回 dev1 也应保留 scanOriginIndex');
  const bounceObs = countHistoryScans(coldDb);
  for (const rel of ['cost1.wav', 'cost2.wav']) {
    const info = seeded.tracks.get(rel)!;
    const params = cold.repository.localScan.privateDisplayFileParameters(info.trackId, cold.repository.localCatalog.asset(info.assetId));
    assert.ok(params);
    assert.equal(params.codec, 'PCM');
  }
  assert.equal(bounceObs.stats.history, 0, '跳回 dev1 后热索引应凭 identity/source.dev O(1) 命中且零历史扫描');
  bounceObs.restore();

  await cold.close();
  env.verifyReadonlyAudit();
});

test('C29A 原语边界：areLocalSourceFactsEquivalentOnSameMount 严格限制同挂载单向迁移并拒绝所有篡改', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();
  const seeded = await env.seedPriorDevRoot(owner, env.mediaA, ['prim.wav'], 9950n);
  await recoverLocalLibrarySourceRemounts(owner.repository, () => {}, {
    observeMount: async () => smbEvidence(SHARE_A, 'c29a-prim'),
  });
  const { trackId, assetId } = seeded.tracks.get('prim.wav')!;
  const selection = { local_track_id: trackId, asset_id: assetId, expected_asset_revision: '1' };
  const capBefore = owner.tickets.captureMobile(selection);
  const job = owner.scanner.start({
    commandId: randomUUID(),
    libraryRootId: seeded.root.id,
    expectedRootRevision: seeded.root.revision,
  });
  await owner.scanner.privateWait(job.jobId);
  const capAfter = owner.tickets.captureMobile(selection);
  const a = capBefore.facts;
  const b = capAfter.facts;
  owner.tickets.release(capBefore.ticketId);
  owner.tickets.release(capAfter.ticketId);

  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, a), true);
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, b), true);
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(b, a), false, '禁止逆向迁移 dev2 -> dev1');

  const noObsA = structuredClone(a);
  delete noObsA.observation;
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(noObsA, b), false);
  const noObsB = structuredClone(b);
  delete noObsB.observation;
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, noObsB), false);

  const unauthB = structuredClone(b);
  unauthB.sourceRoot.authorized = false;
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, unauthB), false);

  const diffProofB = structuredClone(b);
  diffProofB.sourceRoot.readonlyRemountProof = {
    ...diffProofB.sourceRoot.readonlyRemountProof!,
    evidenceSha256: 'f'.repeat(64),
  };
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, diffProofB), false);

  const diffRevB = structuredClone(b);
  diffRevB.asset.fileRevision = '2';
  diffRevB.observation!.fileRevision = '2';
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, diffRevB), false);

  const diffLocB = structuredClone(b);
  diffLocB.asset.locationRevision = '2';
  diffLocB.observation!.locationRevision = '2';
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, diffLocB), false);

  const diffRelB = structuredClone(b);
  diffRelB.relative = 'other.wav';
  assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, diffRelB), false);

  for (const fieldIdx of [1, 2, 3, 4]) {
    const mutatedB = structuredClone(b);
    const parts = mutatedB.observation!.signature.split(':');
    parts[fieldIdx] = (BigInt(parts[fieldIdx]!) + 1n).toString();
    mutatedB.observation!.signature = parts.join(':');
    assert.equal(areLocalSourceFactsEquivalentOnSameMount(a, mutatedB), false, `sig 字段 ${fieldIdx} 变化必须拒绝`);
  }

  await owner.close();
});

for (const earlier of [false, true] as const) {
  for (const changed of [false, true] as const) {
    for (const reason of ['TIMEOUT', 'BUDGET_EXCEEDED'] as const) {
      test(`C29C 拒收后再次重挂恢复（${earlier ? '二次连续重挂' : '首次重挂'} · ${changed ? '真实同长换版' : '未变原件保版'} · ${reason}）`, async (t) => {
        const env = await createSyntheticEnv(t);
        const firstOwner = env.openOwner();
        const seeded = await env.seedPriorDevRoot(firstOwner, env.mediaA, ['hop-reject.wav'], 9860n);
        const { trackId, assetId } = seeded.tracks.get('hop-reject.wav')!;

        // 1. 若 earlier=true，先完成一次中间重挂 (dev1 -> dev_mid)
        const middleCap = earlier
          ? firstOwner.repository.sources.privateReauthorizeRemount(
              randomUUID(),
              seeded.captured,
              { ...seeded.actualCap, id: seeded.captured.id, dev: (BigInt(seeded.actualCap.dev) + 6500n).toString() },
              createHash('sha256').update(`c29c-mid-${changed}-${reason}`).digest('hex'),
              SHARE_A,
            )
          : seeded.captured;

        // 2. 按需同长度替换音频字节，并记录一次 rejected (TIMEOUT / BUDGET_EXCEEDED) 状态
        const expectedBytes = Buffer.from(seeded.fileBytes.get('hop-reject.wav')!);
        if (changed) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          expectedBytes.writeInt16LE(1789, 50);
          await writeFile(path.join(env.mediaA, 'hop-reject.wav'), expectedBytes, { mode: 0o600 });
        }
        const st = await lstat(path.join(env.mediaA, 'hop-reject.wav'), { bigint: true });
        const rejectSig = [middleCap.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
        const curRoot = firstOwner.repository.localCatalog.root(seeded.root.id);
        const pending = firstOwner.repository.localScan.start({
          commandId: randomUUID(),
          datasetId: env.datasetId,
          libraryRootId: curRoot.id,
          expectedRootRevision: curRoot.revision,
          parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        }).job;
        const job = firstOwner.repository.localScan.resume({
          commandId: randomUUID(),
          jobId: pending.jobId,
          expectedRevision: pending.jobRevision,
        });
        const batch: ScanPreparedBatch = {
          batchId: randomUUID(),
          jobId: job.jobId,
          expectedJobRevision: job.jobRevision,
          checkpointBefore: job.checkpointRef,
          items: [
            {
              relative: 'hop-reject.wav',
              signature: rejectSig,
              parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
              outcome: 'rejected',
              fields: null,
              failureCode: reason,
              reused: false,
              readFacts: null,
            },
          ],
          frontier: [],
          completed: true,
        };
        firstOwner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
        assert.equal(
          firstOwner.repository.localScan.privateCommitBatch({
            commandId: randomUUID(),
            jobId: job.jobId,
            batchId: batch.batchId,
            expectedRevision: job.jobRevision,
          }).phase,
          'completed',
        );
        assert.equal(firstOwner.repository.localScan.privateCurrentFileState(seeded.root.id, 'hop-reject.wav')!.value.outcome, 'rejected');

        // 3. 冷重启审计后再次合法重挂至真实当前 dev，再执行恢复扫描
        await firstOwner.close();
        env.verifyReadonlyAudit();

        const owner = env.openOwner();
        owner.repository.sources.privateReauthorizeRemount(
          randomUUID(),
          middleCap,
          { ...seeded.actualCap, id: seeded.captured.id },
          createHash('sha256').update(`c29c-final-${earlier}-${changed}-${reason}`).digest('hex'),
          SHARE_A,
        );
        const replaceBefore = env.ledgerOperationCount(owner.repository, 'replace-asset');

        owner.reads.length = 0;
        const recoverJob = owner.scanner.start({
          commandId: earlier ? ingestCommandId() : randomUUID(),
          libraryRootId: seeded.root.id,
          expectedRootRevision: seeded.root.revision,
        });
        await owner.scanner.privateWait(recoverJob.jobId);
        assert.equal(owner.scanner.get(recoverJob.jobId).phase, 'completed');
        assert.deepEqual(owner.reads, ['hop-reject.wav']);

        const expectedRev = changed ? '2' : '1';
        assert.equal(
          owner.repository.localCatalog.asset(assetId).fileRevision,
          expectedRev,
          '拒收后再次重挂恢复：未变原件应保版 1，真实换版应恰升至 2',
        );
        assert.equal(env.ledgerOperationCount(owner.repository, 'replace-asset'), replaceBefore + (changed ? 1 : 0));

        const legacyTrack = owner.listLegacyTracks()[0]!;
        assert.equal(legacyTrack.availability, 'available');

        // 实盘读出完整字节校验
        const ticket = owner.tickets.captureMobile({
          local_track_id: trackId,
          asset_id: assetId,
          expected_asset_revision: expectedRev,
        });
        const lease = await owner.pool.prepare(
          {
            source_kind: 'local_file',
            status: 'prepared_descriptor',
            target: { core_id: 'mousa-local-audio', zone_id: 'zone-c29c' },
            facts: ticket.facts,
          },
          { ownerId: 'c29c-verify', attempt: 1, isCurrent: () => owner.tickets.revalidate(ticket.ticketId) },
        );
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of lease.readSlice(0, expectedBytes.length - 1, new AbortController().signal)) chunks.push(chunk);
          assert.ok(Buffer.concat(chunks).equals(expectedBytes));
        } finally {
          await lease.close();
          owner.tickets.release(ticket.ticketId);
        }

        // 反向模式复扫 0 重读、修订不变
        owner.reads.length = 0;
        const nextJob = owner.scanner.start({
          commandId: earlier ? randomUUID() : ingestCommandId(),
          libraryRootId: seeded.root.id,
          expectedRootRevision: seeded.root.revision,
        });
        await owner.scanner.privateWait(nextJob.jobId);
        assert.equal(owner.scanner.get(nextJob.jobId).phase, 'completed');
        assert.equal(owner.reads.length, 0);
        assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, expectedRev);

        await owner.close();
        env.verifyReadonlyAudit();
        const cold = env.openOwner();
        assert.equal(cold.listLegacyTracks()[0]!.availability, 'available');
        await cold.close();
      });
    }
  }
}

test('C29C 可选 CUE 表安全兼容：两表均未建返回 false，半建或损坏 CUE 结构仍严格拒绝', async (t) => {
  const env = await createSyntheticEnv(t);
  const owner = env.openOwner();
  await env.seedPriorDevRoot(owner, env.mediaA, ['no-cue.wav'], 0n);

  // 两张可选 CUE 表均未建立时，只读探测返回 false（不抛 no such table）
  const hasCue = owner.repository.localCatalog.privateRead((db) => hasLocalScanCueSchema(db));
  assert.equal(hasCue, false);

  // 人为制造半建状态（仅建 local_cue_sources、缺 local_cue_tracks）：必须按损坏抛出，绝不静默吞掉
  owner.repository.localCatalog.privateRead((db) => {
    db.exec('CREATE TABLE local_cue_sources(id TEXT PRIMARY KEY,sidecar_id TEXT NOT NULL,library_root_id TEXT NOT NULL,relative TEXT NOT NULL,batch_id TEXT NOT NULL,data TEXT NOT NULL) STRICT');
    assert.throws(() => hasLocalScanCueSchema(db));
  });

  await owner.close();
});

for (const scenario of ['remount-to-dev3', 'reuse-dev1'] as const) {
  test(`C29D 旧库交接（${scenario === 'reuse-dev1' ? '设备号复用 dev1→dev2→dev1' : '连续重挂 dev1→dev2→dev3'}）：旧版误升 v2 后在新版热/冷/无索引均严核 v2 账本不报 503`, async (t) => {
    const env = await createSyntheticEnv(t);
    const seedOwner = env.openOwner();
    const count = 35;
    const relatives = Array.from({ length: count }, (_, idx) => `L${String(idx + 1).padStart(4, '0')}.wav`);
    const seeded = await env.seedPriorDevRoot(seedOwner, env.mediaA, relatives, scenario === 'reuse-dev1' ? 0n : 9100n);
    const dev2 = (BigInt(seeded.actualCap.dev) + 8000n).toString();

    // 1) 模拟旧版 bd15c00f 在无保版逻辑下把 dev1(v1) 误升为 dev2(v2)：
    //    先在未建立 dev2 重挂证明前提交 dev2 批，使真实 ledger 为全部 35 项写入 replace-asset (fileRevision='2')
    const commitDev2 = () => {
      const curRoot = seedOwner.repository.localCatalog.root(seeded.root.id);
      const pending = seedOwner.repository.localScan.start({
        commandId: randomUUID(),
        datasetId: env.datasetId,
        libraryRootId: curRoot.id,
        expectedRootRevision: curRoot.revision,
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
      }).job;
      let job = seedOwner.repository.localScan.resume({
        commandId: randomUUID(),
        jobId: pending.jobId,
        expectedRevision: pending.jobRevision,
      });
      for (let i = 0; i < relatives.length; i += 16) {
        const slice = relatives.slice(i, i + 16);
        const completed = i + 16 >= relatives.length;
        const items: ScanPreparedItem[] = slice.map((rel) => {
          const oldSig = seeded.signatures.get(rel)!;
          return {
            relative: rel,
            signature: [dev2, ...oldSig.split(':').slice(1)].join(':'),
            parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
            outcome: 'accepted',
            fields: { title: `曲目-${rel}`, artist: '合成艺人', album: '合成专辑' },
            failureCode: null,
            reused: false,
            readFacts: {
              technical: {
                container: 'WAVE',
                codec: 'PCM',
                lossless: true,
                sampleRateHz: 48000,
                channels: 2,
                bitsPerSample: 16,
                durationSeconds: 1,
                evidence: 'bounded-parser-reported',
              },
              coverEvidence: [],
              readEvidence: {
                bytesRead: 44,
                readCalls: 1,
                maxReadBytes: 44,
                allocationBytes: 44,
                elapsedMs: 1,
                wholeAudioHash: false,
                wholeAudioDecode: false,
              },
            },
          };
        });
        const batch: ScanPreparedBatch = {
          batchId: randomUUID(),
          jobId: job.jobId,
          expectedJobRevision: job.jobRevision,
          checkpointBefore: job.checkpointRef,
          items,
          frontier: completed ? [] : [slice.at(-1)!],
          completed,
        };
        seedOwner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
        job = seedOwner.repository.localScan.privateCommitBatch({
          commandId: randomUUID(),
          jobId: job.jobId,
          batchId: batch.batchId,
          expectedRevision: job.jobRevision,
        });
      }
      assert.equal(job.phase, 'completed');
    };
    commitDev2();
    const middleCap = seedOwner.repository.sources.privateReauthorizeRemount(
      randomUUID(),
      seeded.captured,
      { ...seeded.actualCap, id: seeded.captured.id, dev: dev2 },
      createHash('sha256').update(`c29d-mid-${scenario}`).digest('hex'),
      SHARE_A,
    );
    for (const rel of relatives) {
      assert.equal(seedOwner.repository.localCatalog.asset(seeded.tracks.get(rel)!.assetId).fileRevision, '2');
    }
    const ledgerDigest = (repo: ReturnType<typeof createCollectionRepository>) =>
      repo.localCatalog.privateRead((db) => {
        const h = createHash('sha256');
        for (const r of db.prepare('SELECT * FROM local_catalog_ledger ORDER BY rowid').iterate()) {
          h.update(JSON.stringify(r)).update('\n');
        }
        return h.digest('hex');
      });
    const expectedLedger = ledgerDigest(seedOwner.repository);
    await seedOwner.close();

    // 2) 新代码冷启动（此时热 scanOriginIndex 内 idKey=[Batch1(v1)], exactKey(dev2)=[Batch2(v2)]）
    const owner = env.openOwner();
    owner.repository.localCatalog.roots();
    const db = owner.repository.localCatalog.privateRead((v) => v);
    assert.ok(currentScanOriginIndex(db));
    assert.equal(ledgerDigest(owner.repository), expectedLedger);

    // 再次重挂至当前真实设备（dev3 或复用回原 dev1）
    owner.repository.sources.privateReauthorizeRemount(
      randomUUID(),
      middleCap,
      { ...seeded.actualCap, id: seeded.captured.id },
      createHash('sha256').update(`c29d-cur-${scenario}`).digest('hex'),
      SHARE_A,
    );
    assert.ok(currentScanOriginIndex(db), '合法重挂后热 scanOriginIndex 保持存活');

    const beforeTracks = owner.listLegacyTracks();
    assert.equal(beforeTracks.length, count);
    assert.ok(beforeTracks.every((tr) => tr.availability === 'available'));

    // 持旧端活动票据与打开 FD，跨全量与增量两轮扫描，零重读、保版 v2、账本不变、旧手机不报 503
    const firstInfo = seeded.tracks.get(relatives[0]!)!;
    const sel = { local_track_id: firstInfo.trackId, asset_id: firstInfo.assetId, expected_asset_revision: '2' };
    const captured = owner.tickets.captureMobile(sel);
    const lease = await owner.pool.prepare(
      {
        source_kind: 'local_file',
        status: 'prepared_descriptor',
        target: { core_id: 'mousa-local-audio', zone_id: `zone-c29d-${scenario}` },
        facts: captured.facts,
      },
      { ownerId: `c29d-${scenario}`, attempt: 1, isCurrent: () => owner.tickets.revalidate(captured.ticketId) },
    );

    const observeHistory = (targetDb: DatabaseSync) => {
      const origPrepare = DatabaseSync.prototype.prepare;
      const stats = { history: 0 };
      const mocked = t.mock.method(DatabaseSync.prototype, 'prepare', function (this: DatabaseSync, sql: string) {
        const stmt = origPrepare.call(this, sql);
        if (this !== targetDb) return stmt;
        const isOrigin = sql.includes('FROM local_scan_batches b') && sql.includes('json_each(b.result');
        const isPoint = /\bb\.id\s*=\s*@batch\b/u.test(sql);
        if (isOrigin && !isPoint) {
          for (const method of ['get', 'all', 'iterate'] as const) {
            const orig = stmt[method];
            t.mock.method(stmt, method, (...args: unknown[]) => {
              stats.history++;
              return Reflect.apply(orig, stmt, args);
            });
          }
        }
        return stmt;
      });
      return { stats, restore: () => mocked.mock.restore() };
    };

    try {
      for (const useIngest of [false, true]) {
        owner.reads.length = 0;
        const job = owner.scanner.start({
          commandId: useIngest ? ingestCommandId() : randomUUID(),
          libraryRootId: seeded.root.id,
          expectedRootRevision: seeded.root.revision,
        });
        await owner.scanner.privateWait(job.jobId);
        assert.equal(owner.scanner.get(job.jobId).phase, 'completed');
        assert.equal(owner.reads.length, 0, '旧版已升 v2 曲目再重挂全/增扫均应 0 重读');
        assert.equal(ledgerDigest(owner.repository), expectedLedger);

        // 热索引验证：旧手机完整列表不报 503、全部 35 首 available 且 0 次历史全表扫描
        const hotObs = observeHistory(db);
        const afterTracks = owner.listLegacyTracks();
        assert.equal(afterTracks.length, count);
        assert.deepEqual(
          afterTracks.map((tr) => [tr.id, tr.versionId, tr.contentRevision, tr.availability]),
          beforeTracks.map((tr) => [tr.id, tr.versionId, tr.contentRevision, tr.availability]),
        );
        assert.equal(hotObs.stats.history, 0, '热索引跳过旧 v1 并命中 v2 期间不得退回全表扫描');
        hotObs.restore();

        assert.equal(owner.tickets.revalidate(captured.ticketId), true);
        await lease.verify();
      }
    } finally {
      await lease.close();
      owner.tickets.release(captured.ticketId);
    }

    // 3) 无索引路径验证：未知同连接 DML 撤销索引后，合并单次有界 SQL 仍能证明 v2
    db.prepare("UPDATE physical_sequences SET next_value=next_value+1 WHERE format='cassette'").run();
    const noIdxObs = observeHistory(db);
    const noIdxParams = owner.repository.localScan.privateDisplayFileParameters(
      firstInfo.trackId,
      owner.repository.localCatalog.asset(firstInfo.assetId),
      'mobile-catalog',
    );
    assert.equal(noIdxParams?.sampleRateHz, 48000);
    assert.equal(noIdxObs.stats.history, 1, '无索引路径应以单次合并查询命中 v2');
    noIdxObs.restore();

    // 4) 冷重开路径验证（尤其对 reuse-dev1：冷启后 exact(dev1)=[Batch1(v1)] 先被 provesOrigin 命中，仍须放行至 idKey=[Batch2(v2)] 且零历史扫描）
    await owner.close();
    env.verifyReadonlyAudit();
    const cold = env.openOwner();
    cold.repository.localCatalog.roots();
    const coldDb = cold.repository.localCatalog.privateRead((v) => v);
    assert.ok(currentScanOriginIndex(coldDb));
    const coldObs = observeHistory(coldDb);
    const coldTracks = cold.listLegacyTracks();
    assert.equal(coldTracks.length, count);
    assert.deepEqual(
      coldTracks.map((tr) => [tr.id, tr.versionId, tr.contentRevision, tr.availability]),
      beforeTracks.map((tr) => [tr.id, tr.versionId, tr.contentRevision, tr.availability]),
    );
    assert.equal(coldObs.stats.history, 0, '冷重开路径应 O(1) 跳过历史 v1 并严格核实 v2');
    coldObs.restore();
    await cold.close();
  });
}

test('C29D 安全边界：同修订账本冲突、异源冲突、更高修订篡改与撤销证明均严格拒绝', async (t) => {
  for (const attack of ['same-revision-conflict', 'same-revision-other-source', 'higher-revision-tamper', 'unproven-source'] as const) {
    const env = await createSyntheticEnv(t);
    const seedOwner = env.openOwner();
    const seeded = await env.seedPriorDevRoot(seedOwner, env.mediaA, ['sec.wav'], 9150n);
    const dev2 = (BigInt(seeded.actualCap.dev) + 8150n).toString();
    const { trackId, assetId } = seeded.tracks.get('sec.wav')!;
    const oldSig = seeded.signatures.get('sec.wav')!;

    // 先写入 dev2(v2)
    const curRoot = seedOwner.repository.localCatalog.root(seeded.root.id);
    const pending = seedOwner.repository.localScan.start({
      commandId: randomUUID(),
      datasetId: env.datasetId,
      libraryRootId: curRoot.id,
      expectedRootRevision: curRoot.revision,
      parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
    }).job;
    const job = seedOwner.repository.localScan.resume({ commandId: randomUUID(), jobId: pending.jobId, expectedRevision: pending.jobRevision });
    const batch: ScanPreparedBatch = {
      batchId: randomUUID(),
      jobId: job.jobId,
      expectedJobRevision: job.jobRevision,
      checkpointBefore: job.checkpointRef,
      items: [
        {
          relative: 'sec.wav',
          signature: [dev2, ...oldSig.split(':').slice(1)].join(':'),
          parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
          outcome: 'accepted',
          fields: { title: '曲目-sec.wav', artist: '合成艺人', album: '合成专辑' },
          failureCode: null,
          reused: false,
          readFacts: {
            technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 48000, channels: 2, bitsPerSample: 16, durationSeconds: 1, evidence: 'bounded-parser-reported' },
            coverEvidence: [],
            readEvidence: { bytesRead: 44, readCalls: 1, maxReadBytes: 44, allocationBytes: 44, elapsedMs: 1, wholeAudioHash: false, wholeAudioDecode: false },
          },
        },
      ],
      frontier: [],
      completed: true,
    };
    seedOwner.repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: job.jobId, batch });
    seedOwner.repository.localScan.privateCommitBatch({ commandId: randomUUID(), jobId: job.jobId, batchId: batch.batchId, expectedRevision: job.jobRevision });
    const midCap = seedOwner.repository.sources.privateReauthorizeRemount(
      randomUUID(),
      seeded.captured,
      { ...seeded.actualCap, id: seeded.captured.id, dev: dev2 },
      createHash('sha256').update(`c29d-sec-mid-${attack}`).digest('hex'),
      SHARE_A,
    );
    await seedOwner.close();

    const owner = env.openOwner();
    owner.repository.sources.privateReauthorizeRemount(
      randomUUID(),
      midCap,
      { ...seeded.actualCap, id: seeded.captured.id },
      createHash('sha256').update(`c29d-sec-cur-${attack}`).digest('hex'),
      SHARE_A,
    );
    const scanJob = owner.scanner.start({ commandId: randomUUID(), libraryRootId: seeded.root.id, expectedRootRevision: seeded.root.revision });
    await owner.scanner.privateWait(scanJob.jobId);
    assert.equal(owner.repository.localCatalog.asset(assetId).fileRevision, '2');
    assert.ok(owner.repository.localScan.privateDisplayFileParameters(trackId, owner.repository.localCatalog.asset(assetId)));

    // 注入篡改：同版本冲突 / 更高版本篡改 / 抹除重挂证明（未知来源）
    const db = owner.repository.localCatalog.privateRead((v) => v);
    if (attack === 'unproven-source') {
      const rootRow = db.prepare('SELECT data FROM source_roots WHERE id=?').get(seeded.captured.id)!;
      const stripped = JSON.parse(String(rootRow.data));
      delete stripped.readonlyRemountProof;
      db.prepare('UPDATE source_roots SET data=? WHERE id=?').run(JSON.stringify(stripped), seeded.captured.id);
    } else {
      const ledgerRow = db.prepare("SELECT command_id,result FROM local_catalog_ledger WHERE operation='replace-asset' AND json_extract(result,'$.id')=?").get(assetId)!;
      const tampered = JSON.parse(String(ledgerRow.result));
      if (attack === 'same-revision-conflict') {
        tampered.sampleFrames = '480';
        tampered.timebaseHz = 48000;
      } else if (attack === 'same-revision-other-source') {
        tampered.sourceRootId = randomUUID();
      } else {
        tampered.fileRevision = '3';
      }
      db.exec('DROP TRIGGER local_catalog_ledger_no_update');
      db.prepare('UPDATE local_catalog_ledger SET result=? WHERE command_id=?').run(JSON.stringify(tampered), String(ledgerRow.command_id));
    }

    assert.equal(
      owner.repository.localScan.privateDisplayFileParameters(trackId, owner.repository.localCatalog.asset(assetId)),
      null,
      `C29D 安全边界 ${attack} 必须严格拒绝`,
    );
    await owner.close();
  }
});
