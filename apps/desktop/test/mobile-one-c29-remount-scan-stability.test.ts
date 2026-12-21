import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { isMobileTrack, type MousaHeartPlaylistEntry, type MousaHeartPlaylistPage } from '@music-bridge/contracts';
import { createCollectionRepository } from '../../../packages/bridge-core/src/collection/repository.js';
import { verifyLocalCatalogDatabase } from '../../../packages/bridge-core/src/collection/local-catalog-store.js';
import {
  verifyLocalScanDatabase,
  type ScanPreparedBatch,
  type ScanPreparedItem,
} from '../../../packages/bridge-core/src/collection/local-scan-store.js';
import { createLocalScanCoordinator } from '../../../packages/bridge-core/src/collection/local-scan-coordinator.js';
import { recoverLocalLibrarySourceRemounts } from '../../../packages/bridge-core/src/collection/local-library-source-remount-recovery.js';
import { createScanReadAdmission } from '../../../packages/bridge-core/src/library/scan-read-admission.js';
import {
  RUST_MEDIA_METADATA_PARSER_VERSION,
  type MetadataReaderPort,
} from '../../../packages/bridge-core/src/library/metadata-reader-types.js';
import { createMobileOwnerService } from '../../../packages/bridge-core/src/mobile/owner-service.js';
import { OneSyncStore } from '../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  ONE_TRIAL_ALLOWLIST_FILENAME,
  createOneTrialAllowlistController,
  matchCatalogTrackToTrialAllowlist,
} from '../../../packages/bridge-core/src/mobile/one-trial-allowlist.js';
import { authorizeSourceDirectory } from '../../../packages/bridge-core/src/recording/source-files.js';
import { computeRecordingIdentity } from '../../../packages/bridge-core/src/recommendations/recording-identity.js';
import type { SourceSmbMountEvidence } from '../../../packages/bridge-core/src/recording/source-smb-mount-evidence.js';
import type {
  DatasetProjectionCommand,
  DatasetProjectionCommandPayloads,
  DatasetProjectionCommandResults,
  DatasetProjectionPort,
} from '../../../packages/bridge-core/src/collection/dataset-owner-protocol.js';
import { FamilyDirectory, owner } from '../src/main/family-directory.js';
import { createDesktopMobileOnePort } from '../src/main/mobile-one-port.js';
import { createMobileOneBackend } from '../src/main/mobile-one-backend.js';

const APPROVED_TMP_ROOT = process.env.TMPDIR || os.tmpdir();
const SHARE_HASH = 'c'.repeat(64);

function makeTempDir(prefix: string): string {
  mkdirSync(APPROVED_TMP_ROOT, { recursive: true });
  const dir = path.join(APPROVED_TMP_ROOT, `${prefix}-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realpathSync(dir);
}

function buildPcmWav(totalFrames = 4800, seed = 0x31): Buffer {
  const sampleRateHz = 48000;
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = totalFrames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRateHz, 24);
  buf.writeUInt32LE(sampleRateHz * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < dataSize; i++) buf[44 + i] = (i * 13 + seed) & 0xff;
  return buf;
}

function smbEvidence(seed: string): SourceSmbMountEvidence {
  return {
    version: 1,
    provider: 'DARWIN_KERNEL_FSTATFS_SMB_V1',
    mountSourceSha256: SHARE_HASH,
    mountEvidenceSha256: createHash('sha256').update(`${SHARE_HASH}:${seed}`).digest('hex'),
  };
}

test('MO706-C29 Desktop 端到端：已证实重挂全扫/增扫保持 One 版本、verified_playable 回执、六首白名单与旧 iPhone 全稳定，真实改字节正常升版', async (t) => {
  const rootTmp = makeTempDir('c29-desktop-one');
  const dataDir = path.join(rootTmp, 'data');
  const mediaDir = path.join(rootTmp, 'media');
  await mkdir(dataDir, { mode: 0o700 });
  await mkdir(mediaDir, { mode: 0o700 });
  const collectionPath = path.join(dataDir, 'collection.v1.sqlite');
  const syncPath = path.join(dataDir, 'mousa-one-sync.v1.sqlite');
  const allowlistPath = path.join(dataDir, ONE_TRIAL_ALLOWLIST_FILENAME);
  const datasetId = randomUUID();
  const ownerEpoch = randomUUID();
  const deviceId = `one-dev-${randomUUID().slice(0, 8)}`;

  const stableBuf = buildPcmWav(4800, 0x21);
  const editedBufV1 = buildPcmWav(4800, 0x42);
  const editedBufV2 = buildPcmWav(7200, 0x79);
  await writeFile(path.join(mediaDir, 'stable.wav'), stableBuf, { flag: 'wx', mode: 0o600 });
  await writeFile(path.join(mediaDir, 'mutable.wav'), editedBufV1, { flag: 'wx', mode: 0o600 });

  const repository = createCollectionRepository({ filePath: collectionPath });
  const admission = createScanReadAdmission({ isBusy: () => false });
  const syncStore = new OneSyncStore(syncPath);
  let closed = false;
  t.after(async () => {
    if (!closed) {
      closed = true;
      admission.close();
      syncStore.close();
      repository.close();
    }
    rmSync(rootTmp, { recursive: true, force: true });
  });

  // 1) 在旧设备号 dev1 上完成初始扫描
  const actualCap = await authorizeSourceDirectory(mediaDir);
  const dev1 = (BigInt(actualCap.dev) + 9700n).toString();
  const captured = repository.sources.authorize(randomUUID(), { ...actualCap, dev: dev1 });
  const libRoot = repository.localCatalog.registerRoot({
    commandId: randomUUID(),
    sourceRootId: captured.id,
    role: 'library',
  });

  const seedItems: ScanPreparedItem[] = [];
  for (const rel of ['stable.wav', 'mutable.wav']) {
    const st = await lstat(path.join(mediaDir, rel), { bigint: true });
    seedItems.push({
      relative: rel,
      signature: [dev1, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'),
      parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
      outcome: 'accepted',
      fields: { title: rel === 'stable.wav' ? '初光不变' : '初光可变', artist: '合成艺人', album: '合成重挂专辑' },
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
          durationSeconds: 0.1,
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
  const j0 = repository.localScan.start({
    commandId: randomUUID(),
    datasetId,
    libraryRootId: libRoot.id,
    expectedRootRevision: libRoot.revision,
    parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
  }).job;
  const r0 = repository.localScan.resume({ commandId: randomUUID(), jobId: j0.jobId, expectedRevision: j0.jobRevision });
  const b0: ScanPreparedBatch = {
    batchId: randomUUID(),
    jobId: r0.jobId,
    expectedJobRevision: r0.jobRevision,
    checkpointBefore: r0.checkpointRef,
    items: seedItems,
    frontier: [],
    completed: true,
  };
  repository.localScan.privatePrepareBatch({ commandId: randomUUID(), jobId: r0.jobId, batch: b0 });
  repository.localScan.privateCommitBatch({
    commandId: randomUUID(),
    jobId: r0.jobId,
    batchId: b0.batchId,
    expectedRevision: r0.jobRevision,
  });

  const edition = repository.localCatalog.createEdition({
    commandId: randomUUID(),
    title: '合成重挂专辑',
    edition: '首版',
  });
  const stableState0 = repository.localScan.privateCurrentFileState(libRoot.id, 'stable.wav')!;
  const mutableState0 = repository.localScan.privateCurrentFileState(libRoot.id, 'mutable.wav')!;
  repository.localCatalog.linkEditionTrack({
    commandId: randomUUID(),
    editionId: edition.id,
    trackId: stableState0.value.trackId!,
    disc: 1,
    trackNumber: 1,
    sequence: 1,
  });
  repository.localCatalog.linkEditionTrack({
    commandId: randomUUID(),
    editionId: edition.id,
    trackId: mutableState0.value.trackId!,
    disc: 1,
    trackNumber: 2,
    sequence: 2,
  });

  // 2) 模拟已证实 SMB 重挂恢复 (dev1 -> dev2)
  const rec = await recoverLocalLibrarySourceRemounts(repository, () => {}, {
    observeMount: async () => smbEvidence('step-1'),
  });
  assert.equal(rec.recovered, 1);

  // 3) 启动真实 Desktop One Port + Backend + TrialAllowlist + Legacy iPhone Service
  const family = new FamilyDirectory(dataDir);
  const deviceEpoch = 1;
  family.inventory([]);
  family.inventory([{ deviceId, deviceEpoch, deviceName: 'One 706 C29', revoked: false }]);
  family.bind(deviceId, deviceEpoch, owner);
  const trialAllowlist = createOneTrialAllowlistController({
    dataDirectory: dataDir,
    appVersion: '7.10.12',
    buildVersion: '272',
  });

  const makeHeart = (title: string, trackUuid: string, ts: number): MousaHeartPlaylistEntry => {
    const recId = computeRecordingIdentity({
      title,
      artists: ['合成艺人'],
      durationMs: 100,
    }).recordingId;
    return {
      recording: {
        recordingId: recId,
        workKey: `wk:${recId}`,
        title,
        artists: ['合成艺人'],
        album: '合成重挂专辑',
        durationMs: 100,
        versionMarkers: [],
        language: 'zh',
        sources: [{ sourceKind: 'local', sourceEntityId: trackUuid, trackId: trackUuid, playable: true }],
      },
      firstObservedAt: ts,
      updatedAt: ts,
      sources: [{ sourceKind: 'local', sourceEntityId: trackUuid, likedAt: ts }],
    } as unknown as MousaHeartPlaylistEntry;
  };
  const hearts: MousaHeartPlaylistEntry[] = [
    makeHeart('初光不变', stableState0.value.trackId!, 1700000000000),
    makeHeart('初光可变', mutableState0.value.trackId!, 1700000001000),
  ];
  const onePort = createDesktopMobileOnePort({
    getDataDirectory: () => dataDir,
    listHearts: async () =>
      ({
        items: hearts,
        total: hearts.length,
        offset: 0,
        limit: hearts.length,
      }) as unknown as MousaHeartPlaylistPage,
    toggleHeart: async () =>
      ({
        recordingId: 'unused',
        aggregatedLiked: true,
        activeSources: [],
      }) as unknown as import('@music-bridge/contracts').MousaHeartToggleResult,
    getTrackLoudness: async () => ({ found: true, integratedLufs: -14.0, truePeakDbtp: -1.0 }),
    canInspectLocalFile: (cand) => {
      const ev = trialAllowlist.evaluate(cand.datasetId);
      if (ev.state === 'unrestricted') return true;
      if (ev.state === 'invalid_fail_closed') return false;
      return matchCatalogTrackToTrialAllowlist(ev.policy, { ...cand, source: 'local', isCueSegment: false }) !== null;
    },
  });
  const oneBackend = createMobileOneBackend({
    auth: {
      authenticate: async () => ({
        deviceId,
        deviceEpoch,
        serverId: 'server.c29.desktop',
        datasetId,
        tokenId: 'tok-c29',
        sessionId: 'sess-c29',
        clientName: 'One 706 C29',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        issuedAt: new Date().toISOString(),
        scopes: ['catalog:read', 'playback:control'],
      }) as any,
      assertCurrent: async () => undefined,
    },
    family,
    store: syncStore,
    port: onePort,
    trialAllowlist,
    enabled: () => true,
    assertCurrent: () => undefined,
  });
  const legacyService = createMobileOwnerService({
    collection: repository,
    datasetId,
    ownerEpoch,
    assertCurrent() {},
  });

  const callOne = async (
    method: string,
    reqPath: string,
    body?: unknown,
    extraHeaders: Array<[string, string]> = [],
  ) => {
    const parsedUrl = new URL(`https://127.0.0.1${reqPath}`);
    const queryPairs: Array<[string, string]> = [];
    parsedUrl.searchParams.forEach((v, k) => queryPairs.push([k, v]));
    const headers: Array<[string, string]> = [...extraHeaders];
    if (body !== undefined) headers.push(['content-type', 'application/json']);
    const reply = await oneBackend.dispatch({
      method,
      path: parsedUrl.pathname,
      query: queryPairs,
      headers,
      body: body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : new Uint8Array(0),
      accessToken: 'tok-c29',
      signal: new AbortController().signal,
    });
    assert.equal(reply.kind, 'json', `expected json reply, got ${reply.kind}`);
    const parsed = JSON.parse(Buffer.from(reply.body).toString('utf8'));
    return { status: reply.status, body: parsed };
  };

  const listLegacy = () => {
    const res = legacyService.dispatch({
      kind: 'catalog',
      datasetId,
      request: {
        operation: 'listTracks',
        serverId: 'server.c29.desktop',
        offset: 0,
        limit: 20,
        q: '',
        albumId: null,
        itemId: null,
        expectedRevision: null,
        catalogPlaybackEnabled: true,
      },
    });
    assert.ok(!('kind' in res) && 'items' in res);
    return res.items.map((it) => {
      assert.ok(isMobileTrack(it));
      return it;
    });
  };

  // 先在常规模式取回两曲精确版本、原件 meta 200、落 verified_playable 回执，并写入六首限定白名单（钉死 stable.wav）
  const preCapsRes = await callOne('GET', '/mobile/v1/one/capabilities');
  assert.equal(preCapsRes.status, 200, `preCaps=${JSON.stringify(preCapsRes.body)}`);
  const portRev = await onePort.getLibraryRevision(datasetId);
  assert.ok(portRev.length > 0);
  const inboxBeforeRes = await callOne('GET', '/mobile/v1/one/inbox?limit=10&includeCompleted=1&detail=full');
  assert.equal(inboxBeforeRes.status, 200, JSON.stringify(inboxBeforeRes.body));
  const inboxBefore = inboxBeforeRes.body as any;
  assert.equal(inboxBefore.items.length, 2);
  const stableItemBefore = inboxBefore.items.find((it: any) => it.edition?.title === '初光不变');
  const mutableItemBefore = inboxBefore.items.find((it: any) => it.edition?.title === '初光可变');
  assert.ok(stableItemBefore && mutableItemBefore);
  assert.equal(stableItemBefore.resolutionState, 'resolved_original');
  assert.equal(mutableItemBefore.resolutionState, 'resolved_original');

  const metaBeforeRes = await callOne(
    'GET',
    `/mobile/v1/one/originals/${encodeURIComponent(stableItemBefore.edition.trackId)}/meta?expectedVersionId=${encodeURIComponent(stableItemBefore.edition.versionId)}&expectedContentRevision=${encodeURIComponent(stableItemBefore.edition.contentRevision)}`,
  );
  assert.equal(metaBeforeRes.status, 200, JSON.stringify(metaBeforeRes.body));
  const stableMetaBefore = metaBeforeRes.body as any;
  assert.equal(stableMetaBefore.sha256, createHash('sha256').update(stableBuf).digest('hex'));

  const rcptRes = await callOne(
    'POST',
    '/mobile/v1/one/inbox/receipts',
    {
      itemId: stableItemBefore.itemId,
      trackId: stableItemBefore.edition.trackId,
      versionId: stableItemBefore.edition.versionId,
      contentRevision: stableItemBefore.edition.contentRevision,
      state: 'verified_playable',
      receivedBytes: stableMetaBefore.byteSize,
      verifiedSha256: stableMetaBefore.sha256,
      devicePlayable: true,
      verifiedTotalFrames: stableMetaBefore.audio.totalFrames,
    },
    [['idempotency-key', 'rcpt-stable-c29-1']],
  );
  assert.equal(rcptRes.status, 200, JSON.stringify(rcptRes.body));

  const legacyBefore = listLegacy().sort((a, b) => a.title.localeCompare(b.title));
  assert.equal(legacyBefore.length, 2);
  assert.ok(legacyBefore.every((tr) => tr.availability === 'available'));

  // 写入严格六首白名单（钉死 stable.wav 的 fileRevision="1"、versionId、contentRevision、sha256、byteSize、totalFrames）
  writeFileSync(
    allowlistPath,
    JSON.stringify({
      schemaVersion: 1,
      mode: 'strict_allowlist_v1',
      enabled: true,
      datasetId,
      maxEntries: 6,
      allowedMemberIds: [owner],
      blockAutomaticHeartSync: true,
      allowOnlyEssentialReceipts: true,
      entries: [
        {
          slot: 1,
          localTrackUuid: stableState0.value.trackId!,
          assetId: stableState0.value.assetId!,
          fileRevision: '1',
          versionId: stableItemBefore.edition.versionId,
          contentRevision: stableItemBefore.edition.contentRevision,
          trackId: stableItemBefore.edition.trackId,
          expectedSha256: stableMetaBefore.sha256,
          expectedByteSize: stableMetaBefore.byteSize,
          expectedTotalFrames: stableMetaBefore.audio.totalFrames,
        },
      ],
    }),
    { mode: 0o600 },
  );

  // 4) 真实扫描器在 dev2 上运行全量扫描（两曲均未改字节）
  const reads: string[] = [];
  const context = { datasetId, epoch: ownerEpoch };
  const projection: DatasetProjectionPort = {
    async call<K extends DatasetProjectionCommand>(
      command: K,
      payload: DatasetProjectionCommandPayloads[K],
    ): Promise<DatasetProjectionCommandResults[K]> {
      let res: unknown;
      if (command === 'scanReadBudget') res = admission.budget(context);
      else if (command === 'scanReadAcquire') res = admission.acquire(context);
      else if (command === 'scanReadWatchRevocation') {
        res = await admission.watchRevocation(context, (payload as { permitId: string }).permitId);
      } else if (command === 'scanReadRelease') {
        res = admission.release(context, (payload as { permitId: string }).permitId);
      } else {
        throw new Error(`unexpected command ${command}`);
      }
      return res as DatasetProjectionCommandResults[K];
    },
  };
  const reader: MetadataReaderPort = {
    async read(input) {
      reads.push(input.relative);
      return {
        status: 'ok',
        parserVersion: RUST_MEDIA_METADATA_PARSER_VERSION,
        fields: {
          title: input.relative === 'stable.wav' ? '初光不变' : '初光可变',
          artist: '合成艺人',
          album: '合成重挂专辑',
        },
        technical: {
          container: 'WAVE',
          codec: 'PCM',
          lossless: true,
          sampleRateHz: 48000,
          channels: 2,
          bitsPerSample: 16,
          durationSeconds: 0.15,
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
  const scanner = createLocalScanCoordinator({ repository, datasetId, assertCurrent() {}, projection, reader });
  t.after(async () => {
    await scanner.close();
  });

  const fullJob = scanner.start({
    commandId: randomUUID(),
    libraryRootId: libRoot.id,
    expectedRootRevision: libRoot.revision,
  });
  await scanner.privateWait(fullJob.jobId);
  assert.equal(scanner.get(fullJob.jobId).phase, 'completed');
  assert.deepEqual(reads, [], '已证实重挂全量扫描零重读');

  // 白名单仍有效、stable.wav 的 versionId/contentRevision/verified_playable 回执完全不变、meta 200 正常
  const capsRes = await callOne('GET', '/mobile/v1/one/capabilities');
  assert.equal(capsRes.status, 200);
  assert.equal((capsRes.body as any).trialAllowlist?.active, true);
  assert.equal((capsRes.body as any).trialAllowlist?.valid, true);
  const allowInboxRes = await callOne('GET', '/mobile/v1/one/inbox?limit=10&includeCompleted=1&detail=full');
  assert.equal(allowInboxRes.status, 200);
  const allowInbox = allowInboxRes.body as any;
  assert.equal(allowInbox.items.length, 1);
  assert.equal(allowInbox.items[0].edition?.versionId, stableItemBefore.edition.versionId);
  assert.equal(allowInbox.items[0].edition?.contentRevision, stableItemBefore.edition.contentRevision);
  assert.equal(allowInbox.items[0].receipt?.state, 'verified_playable');

  const metaAfterFullRes = await callOne(
    'GET',
    `/mobile/v1/one/originals/${encodeURIComponent(stableItemBefore.edition.trackId)}/meta?expectedVersionId=${encodeURIComponent(stableItemBefore.edition.versionId)}&expectedContentRevision=${encodeURIComponent(stableItemBefore.edition.contentRevision)}`,
  );
  assert.equal(metaAfterFullRes.status, 200);
  assert.equal((metaAfterFullRes.body as any).sha256, stableMetaBefore.sha256);

  // 原件 Range 206 字节精确可读（含六首白名单校验）
  const rangeReply = await oneBackend.dispatch({
    method: 'GET',
    path: `/mobile/v1/one/originals/${encodeURIComponent(stableItemBefore.edition.trackId)}/file`,
    query: [
      ['expectedVersionId', stableItemBefore.edition.versionId],
      ['expectedContentRevision', stableItemBefore.edition.contentRevision],
    ],
    headers: [['range', 'bytes=0-127']],
    body: new Uint8Array(0),
    accessToken: 'tok-c29',
    signal: new AbortController().signal,
  });
  assert.equal(rangeReply.kind, 'stream');
  assert.equal(rangeReply.status, 206);
  const rangeChunks: Buffer[] = [];
  try {
    for await (const ch of rangeReply.chunks) rangeChunks.push(ch);
  } finally {
    rangeReply.release();
  }
  assert.deepEqual(Buffer.concat(rangeChunks), stableBuf.subarray(0, 128), '重挂全扫后 Range 206 原件字节必须逐比特一致');

  const legacyAfterFull = listLegacy().sort((a, b) => a.title.localeCompare(b.title));
  assert.deepEqual(legacyAfterFull, legacyBefore, '旧 iPhone 曲目版本与可播性零漂移');

  // 5) 移除白名单，真实修改 mutable.wav 字节后执行增量扫描：stable.wav 不动，mutable.wav 真实升版
  rmSync(allowlistPath, { force: true });
  await writeFile(path.join(mediaDir, 'mutable.wav'), editedBufV2, { mode: 0o600 });
  reads.length = 0;
  const incJob = scanner.start(
    { commandId: randomUUID(), libraryRootId: libRoot.id, expectedRootRevision: libRoot.revision },
    'ingest-v1',
  );
  await scanner.privateWait(incJob.jobId);
  assert.equal(scanner.get(incJob.jobId).phase, 'completed');
  assert.deepEqual(reads, ['mutable.wav']);
  assert.equal(repository.localCatalog.asset(stableState0.value.assetId!).fileRevision, '1');
  assert.equal(repository.localCatalog.asset(mutableState0.value.assetId!).fileRevision, '2');

  const inboxAfterEditRes = await callOne('GET', '/mobile/v1/one/inbox?limit=10&includeCompleted=1&detail=light');
  assert.equal(inboxAfterEditRes.status, 200);
  const inboxAfterEdit = inboxAfterEditRes.body as any;
  const stableAfterEdit = inboxAfterEdit.items.find((it: any) => it.edition?.title === '初光不变');
  const mutableAfterEdit = inboxAfterEdit.items.find((it: any) => it.edition?.title === '初光可变');
  assert.ok(stableAfterEdit && mutableAfterEdit);
  assert.equal(stableAfterEdit.edition?.versionId, stableItemBefore.edition.versionId);
  assert.equal(stableAfterEdit.receipt?.state, 'verified_playable');
  assert.notEqual(mutableAfterEdit.edition?.versionId, mutableItemBefore.edition.versionId);
  assert.equal(mutableAfterEdit.resolutionState, 'resolved_original');

  const legacyAfterEdit = new Map(listLegacy().map((tr) => [tr.title, tr]));
  assert.deepEqual(
    legacyAfterEdit.get('初光不变'),
    legacyBefore.find((tr) => tr.title === '初光不变'),
  );
  assert.notEqual(
    legacyAfterEdit.get('初光可变')?.versionId,
    legacyBefore.find((tr) => tr.title === '初光可变')?.versionId,
  );

  // 6) 关闭并只读审计验证
  await scanner.close();
  admission.close();
  syncStore.close();
  repository.close();
  closed = true;

  const ro = new DatabaseSync(collectionPath, {
    readOnly: true,
    allowExtension: false,
    enableForeignKeyConstraints: true,
  });
  try {
    ro.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;BEGIN');
    verifyLocalCatalogDatabase(ro);
    verifyLocalScanDatabase(ro);
    ro.exec('ROLLBACK');
  } finally {
    ro.close();
  }
});
