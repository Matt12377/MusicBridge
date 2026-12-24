import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { isLibraryGovernanceCommandPayload, type LocalAlbumSummary } from '@music-bridge/contracts';
import { BackgroundEngineManager } from '../src/background-engines/manager.js';
import { LibraryGovernanceError } from '../src/governance/errors.js';
import { computeCdDiscIds } from '../src/governance/release-evidence.js';
import { buildFieldPatchesFromRecognition, recognizeReleaseUnit } from '../src/governance/release-matcher.js';
import { organizeTracksIntoReleaseUnits, STRUCTURAL_WARNING_MISMATCHED_DISC_LOG } from '../src/governance/release-organizer.js';
import { LibraryGovernanceService } from '../src/governance/service.js';
import { LibraryGovernanceStore } from '../src/governance/store.js';
import { foldAlbumsIntoWorks, refreshFoldedAlbumsResult } from '../src/governance/work-folding.js';
import { failureForError } from '../src/shared/ipc-failure.js';

function makeMinimalWavBuffer(durationSec: number, sampleRate = 8000, channels = 1, bitsPerSample = 16): Buffer {
  const bytesPerSample = bitsPerSample / 8;
  const dataSize = durationSec * sampleRate * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function setupVirtualCueFixture(t: test.TestContext, sourceWriteEnabled: boolean) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-v71021-vcue-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const musicRoot = path.join(tmp, 'music');
  const albumDir = path.join(musicRoot, '陈绮贞', 'Sentimental Kills');
  fs.mkdirSync(albumDir, { recursive: true });
  fs.writeFileSync(path.join(albumDir, 'CDImage.wav'), makeMinimalWavBuffer(6));

  const collectionDbPath = path.join(tmp, 'collection.v1.sqlite');
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');
  const col = new DatabaseSync(collectionDbPath);
  col.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_sources (id TEXT PRIMARY KEY, sidecar_id TEXT NOT NULL, library_root_id TEXT NOT NULL, relative TEXT NOT NULL, batch_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_cue_tracks (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, asset_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(snapshot_id, ordinal));
  `);
  col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({ path: musicRoot, label: '华语', authorized: true }));
  col.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r1', 'sr1', JSON.stringify({ label: '华语' }));
  col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run('a1', 'r1', 'sr1', '陈绮贞/Sentimental Kills/CDImage.wav', '{}');
  col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run('t1', 'a1', '{}');
  col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run('o1', 't1', JSON.stringify({ fields: { artist: '陈绮贞', album: 'Sentimental Kills' } }));
  col.close();

  const store = new LibraryGovernanceStore(govDbPath);
  t.after(() => store.close());
  const service = new LibraryGovernanceService({
    collectionDbPath,
    store,
    isSourceWriteEnabled: () => sourceWriteEnabled,
  });
  return { tmp, albumDir, store, service };
}

test('7.10.21: 虚拟 CUE 分轨即使 writeCueFile=false 也受源写门禁拦截，且 IPC 透传中文路径提示（不吞成 Core request failed）', async t => {
  const { albumDir, service } = setupVirtualCueFixture(t, false);
  assert.equal(service.getHealthReport(true).sourceWriteEnabled, false);

  let caught: unknown;
  try {
    await service.applyVirtualCueSplit({
      trackId: 't1',
      album: 'Sentimental Kills - Single',
      artist: '陈绮贞',
      year: 2003,
      writeCueFile: false,
      markAsMaster: true,
      tracks: [{ trackNumber: 1, title: 'Sentimental Kills', artist: '陈绮贞', startMs: 0, endMs: 6000 }],
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof LibraryGovernanceError, '关闭源写时必须抛出可透传的 LibraryGovernanceError');
  assert.match(caught.message, /受控源目录写入当前已关闭/);
  assert.match(caught.message, /设置 → 高级 → 资料整理 → 音乐文件写入 → 允许修改源文件/);
  assert.equal(fs.existsSync(path.join(albumDir, '01 Sentimental Kills.wav')), false, '未授权时不得写入任何分轨文件');

  const projected = failureForError('req-vcue-1', caught, 'libraryGovernance.applyVirtualCueSplit');
  assert.equal(projected.error.code, 'INVENTORY_CONFLICT');
  assert.equal(projected.error.message, caught.message, 'IPC 投影必须完整透传中文原因，不得退化成 Core request failed');
});

test('7.10.21: 虚拟 CUE 重复提交幂等（不生成重复母带批次），且 health.sourceWriteEnabled=true', async t => {
  const { store, service } = setupVirtualCueFixture(t, true);
  assert.equal(service.getHealthReport(true).sourceWriteEnabled, true);

  const payload = {
    trackId: 't1',
    album: 'Sentimental Kills - Single',
    artist: '陈绮贞',
    year: 2003,
    writeCueFile: true,
    markAsMaster: true,
    tracks: [{ trackNumber: 1, title: 'Sentimental Kills', artist: '陈绮贞', startMs: 0, endMs: 6000 }],
  };
  const first = await service.applyVirtualCueSplit(payload);
  assert.equal(first.createdFiles.length, 1);
  assert.equal(first.markedAsMaster, true);
  assert.ok(first.batchId);

  const second = await service.applyVirtualCueSplit(payload);
  assert.equal(second.createdFiles.length, 0);
  assert.equal(second.skippedExisting.length, 1);
  assert.equal(second.markedAsMaster, true);
  assert.equal(second.batchId, undefined, '已是整轨母带时二次提交不应再写重复治理批次');
  assert.equal(store.listBatches(10).length, 1);
});

test('7.10.21: 媒体处理中心存在下游待办时，第 3 步存量识别轻量微批（30 张）后轮转下游并实时更新进度', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-v71021-mgr-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const startedCalls: Array<{ maxReleases?: number; cursor?: string }> = [];
  let savedCursor = '';
  let artworkStarted = false;

  const mgr = new BackgroundEngineManager({
    dataDir,
    pipelinePollMs: 15,
    probes: {
      onlineAllowed: () => true,
      getAutoPipelinePendingCounts: () => ({
        rulesPending: 0,
        durationMissing: 0,
        loudnessPending: 0,
        artworkMissing: 12,
        lyricsMissing: 0,
      }),
      getReleaseRecognitionBackfillState: () => ({
        enabled: true,
        cursor: savedCursor,
        retryPendingCount: 0,
      }),
      setReleaseRecognitionBackfillCursor: (c) => {
        savedCursor = c;
      },
      controlReleaseRecognition: async (action, opts) => {
        if (action === 'start') {
          startedCalls.push({
            ...(opts?.maxReleases !== undefined ? { maxReleases: opts.maxReleases } : {}),
            ...(opts?.cursor !== undefined ? { cursor: opts.cursor } : {}),
          });
        }
        return true;
      },
      waitForReleaseRecognition: async () => ({
        state: 'completed',
        processedReleases: 30,
        remainingReleases: 12_000,
        nextCursor: 'ru:page-30-end',
        exactEditionCount: 4,
        conflictCount: 1,
      }),
      startPrivateArtworkBatch: async () => {
        artworkStarted = true;
        return true;
      },
      getArtworkQueueStatus: () => ({ state: 'completed', current: 12, total: 12, startedAt: 1 }),
    },
  });
  t.after(() => mgr.dispose());

  await mgr.controlAutoPipeline('start');
  for (let i = 0; i < 120 && mgr.getSnapshot().autoPipeline?.state === 'running'; i += 1) {
    await new Promise(r => setTimeout(r, 15));
  }

  assert.equal(startedCalls.length, 1, '有下游待办时第 3 步先跑 1 个微批即轮转下游');
  assert.equal(startedCalls[0]?.maxReleases, 30, '存量轮转微批应收敛到 30 张，避免数十分钟无响应');
  assert.equal(savedCursor, 'ru:page-30-end', '必须持久化游标供后续空闲自动续批');
  assert.equal(artworkStarted, true, '第 3 步轮转后第 6 步封面补齐应在同一轮立即执行，不得被 1.2 万张识别饿死');
  const stage3 = mgr.getSnapshot().autoPipeline?.stages.find(s => s.id === 'release-recognition');
  assert.equal(stage3?.state, 'completed');
  assert.match(stage3?.detail ?? '', /余 12000 张空闲自动续批/);
});

test('7.10.21: 繁简艺人名归一覆盖 綺→绮 / 隊→队，陈绮贞《吉他手》CD TOC 不再误判艺人冲突', async () => {
  const toc = { firstTrack: 1, lastTrack: 3, leadoutSector: 46725, trackOffsets: [150, 13125, 32850] };
  const computed = computeCdDiscIds(toc);
  assert.ok(computed, 'CD TOC 应能计算 DiscID');
  const units = organizeTracksIntoReleaseUnits({
    tracks: [
      { trackId: 't1', assetId: 'a1', rootId: 'r1', relativePath: '陈绮贞/2002-吉他手/01.wav', audioFormat: 'WAV', discNumber: 1, trackNumber: 1, title: '我亲爱的偏执狂', artist: '陈绮贞', album: '吉他手', durationMs: 173_000, rawFields: {} },
      { trackId: 't2', assetId: 'a2', rootId: 'r1', relativePath: '陈绮贞/2002-吉他手/02.wav', audioFormat: 'WAV', discNumber: 1, trackNumber: 2, title: '太聪明', artist: '陈绮贞', album: '吉他手', durationMs: 263_000, rawFields: {} },
      { trackId: 't3', assetId: 'a3', rootId: 'r1', relativePath: '陈绮贞/2002-吉他手/03.wav', audioFormat: 'WAV', discNumber: 1, trackNumber: 3, title: '吉他手', artist: '陈绮贞', album: '吉他手', durationMs: 185_000, rawFields: {} },
    ],
    cueByDir: new Map([[
      'r1\0陈绮贞/2002-吉他手',
      [{
        fileName: 'CDImage.cue',
        encoding: 'utf-8',
        albumTitle: '吉他手',
        albumPerformer: '陈绮贞',
        fileCount: 1,
        tracks: [
          { trackNumber: 1, title: '我亲爱的偏执狂', performer: '陈绮贞', index01Frames: 0, durationSeconds: 173 },
          { trackNumber: 2, title: '太聪明', performer: '陈绮贞', index01Frames: 12975, durationSeconds: 263 },
          { trackNumber: 3, title: '吉他手', performer: '陈绮贞', index01Frames: 32700, durationSeconds: 185 },
        ],
        computedDiscIds: {
          ...computed,
          origin: 'cue_estimated',
        },
      }],
    ]]),
  });
  const unit = units[0]!;
  assert.ok(unit, '应生成陈绮贞《吉他手》发行单元');

  const outcome = await recognizeReleaseUnit(unit, {
    lookupByDiscId: async () => [{
      source: 'musicbrainz',
      externalReleaseId: 'mb-cheer-guitarist',
      externalGroupId: 'rg-cheer-guitarist',
      title: '吉他手',
      artist: '陳綺貞',
      year: 2002,
      country: 'TW',
      evidenceTier: 'strong',
      matchedBy: 'cd_toc',
      discs: [{
        discNumber: 1,
        tracks: [
          { discNumber: 1, trackNumber: 1, title: '我親愛的偏執狂', artist: '陳綺貞', durationMs: 173_000 },
          { discNumber: 1, trackNumber: 2, title: '太聰明', artist: '陳綺貞', durationMs: 263_000 },
          { discNumber: 1, trackNumber: 3, title: '吉他手', artist: '陳綺貞', durationMs: 185_000 },
        ],
      }],
    }],
  });

  assert.equal(outcome.conflictReasons.includes('cue_estimated_artist_mismatch'), false, '陳綺貞 与 陈绮贞 不应被误判为 cue_estimated 艺人冲突');
  assert.deepEqual(outcome.conflictReasons, [], '不应出现任何艺人/曲目冲突');
  assert.equal(outcome.state, 'release_group', 'cue_estimated 无硬冲突时应正常定级为 release_group（非 conflict_pending）');
  assert.equal(outcome.selected?.externalReleaseId, 'mb-cheer-guitarist');

  // 同时验证 隊→队（新宝岛康乐队 vs 新寶島康樂隊）无艺人冲突
  const bandUnits = organizeTracksIntoReleaseUnits({
    tracks: [
      { trackId: 'b1', assetId: 'ba1', rootId: 'r1', relativePath: '新宝岛康乐队/第舞辑/01.wav', audioFormat: 'WAV', discNumber: 1, trackNumber: 1, title: '欢聚歌', artist: '新宝岛康乐队', album: '第舞辑', durationMs: 220_000, rawFields: {} },
      { trackId: 'b2', assetId: 'ba2', rootId: 'r1', relativePath: '新宝岛康乐队/第舞辑/02.wav', audioFormat: 'WAV', discNumber: 1, trackNumber: 2, title: '鼓声若响', artist: '新宝岛康乐队', album: '第舞辑', durationMs: 240_000, rawFields: {} },
    ],
    cueByDir: new Map([[
      'r1\0新宝岛康乐队/第舞辑',
      [{
        fileName: 'CDImage.cue',
        encoding: 'utf-8',
        albumTitle: '第舞辑',
        albumPerformer: '新宝岛康乐队',
        fileCount: 1,
        tracks: [
          { trackNumber: 1, title: '欢聚歌', performer: '新宝岛康乐队', index01Frames: 0, durationSeconds: 220 },
          { trackNumber: 2, title: '鼓声若响', performer: '新宝岛康乐队', index01Frames: 16500, durationSeconds: 240 },
        ],
        computedDiscIds: {
          toc: { firstTrack: 1, lastTrack: 2, leadoutSector: 34650, trackOffsets: [150, 16650] },
          musicBrainzDiscId: 'band-toc-1',
          cddbDiscId: '87654321',
          totalDurationSeconds: 460,
          origin: 'cue_estimated',
        },
      }],
    ]]),
  });
  const bandOutcome = await recognizeReleaseUnit(bandUnits[0]!, {
    lookupByDiscId: async () => [{
      source: 'musicbrainz',
      externalReleaseId: 'mb-band-1',
      externalGroupId: 'rg-band-1',
      title: '第舞輯',
      artist: '新寶島康樂隊',
      year: 2000,
      country: 'TW',
      evidenceTier: 'strong',
      matchedBy: 'cd_toc',
      discs: [{
        discNumber: 1,
        tracks: [
          { discNumber: 1, trackNumber: 1, title: '歡聚歌', artist: '新寶島康樂隊', durationMs: 220_000 },
          { discNumber: 1, trackNumber: 2, title: '鼓聲若響', artist: '新寶島康樂隊', durationMs: 240_000 },
        ],
      }],
    }],
  });
  assert.equal(bandOutcome.conflictReasons.includes('cue_estimated_artist_mismatch'), false, '新寶島康樂隊 与 新宝岛康乐队 不应误判艺人冲突');
  assert.equal(bandOutcome.state, 'release_group');
});

test('Audit P1-3: BackgroundEngineManager default onlineGuard avoids 5ms polling storm and supports instant notifyOnlinePermissionChanged(false)', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-audit-p13-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let online = true;
  let onlinePollCount = 0;
  let stopCalls = 0;
  let resolveWait!: (val: { state: string; processedReleases: number; remainingReleases: number }) => void;
  const waitPromise = new Promise<{ state: string; processedReleases: number; remainingReleases: number }>((resolve) => {
    resolveWait = resolve;
  });

  const mgr = new BackgroundEngineManager({
    dataDir: tmp,
    // 不传短 pipelinePollMs，模拟生产默认值（onlineGuardPollMs 应为 1000ms，而非 5ms）
    probes: {
      onlineAllowed: () => {
        onlinePollCount += 1;
        return online;
      },
      isMediaBusy: () => false,
      getReleaseRecognitionBackfillState: () => ({ enabled: true, cursor: '', retryPendingCount: 0 }),
      controlReleaseRecognition: async (action) => {
        if (action === 'stop') {
          stopCalls += 1;
          resolveWait({ state: 'stopped', processedReleases: 1, remainingReleases: 5 });
        }
        return true;
      },
      waitForReleaseRecognition: () => waitPromise,
      getReleaseRecognitionStatus: () => ({ state: 'running', current: 1, total: 6 }),
      getAutoPipelinePendingCounts: () => ({
        rulesPending: 0,
        durationMissing: 0,
        loudnessPending: 0,
        artworkMissing: 0,
        lyricsMissing: 0,
      }),
    },
  });
  t.after(() => mgr.dispose());

  await mgr.controlAutoPipeline('start');
  await new Promise((r) => setTimeout(r, 120));
  const pollsDuring120ms = onlinePollCount;
  assert.ok(pollsDuring120ms < 10, `生产默认轮询不应以 5ms 空转（120ms 内实际检查 ${pollsDuring120ms} 次）`);

  // 切换离线并通过事件即时通知，无需等待 1000ms 定时器即立刻停止当前批次
  online = false;
  const t0 = performance.now();
  mgr.notifyOnlinePermissionChanged(false);
  await waitPromise;
  const stopLatencyMs = performance.now() - t0;
  assert.equal(stopCalls, 1);
  assert.ok(stopLatencyMs < 150, `事件通知中止应立即触发（实际 ${Math.round(stopLatencyMs)}ms）`);
});

test('Audit P1-4: 2B autoNormalizeExact blocks when unit carries mismatched_disc_log emitted by organizer', () => {
  const units = organizeTracksIntoReleaseUnits({
    tracks: [
      { trackId: 't1', assetId: 'a1', rootId: 'r1', relativePath: 'Artist/Album/01.wav', audioFormat: 'WAV', discNumber: 1, trackNumber: 1, title: '01. Track One', artist: 'Artist', album: 'Album', durationMs: 200_000, rawFields: {} },
      { trackId: 't2', assetId: 'a2', rootId: 'r1', relativePath: 'Artist/Album/02.wav', audioFormat: 'WAV', discNumber: 1, trackNumber: 2, title: '02. Track Two', artist: 'Artist', album: 'Album', durationMs: 210_000, rawFields: {} },
    ],
    ripLogsByDir: new Map([[
      'r1\0Artist/Album',
      [{
        fileName: 'EAC.log',
        ripper: 'eac',
        tracks: [
          { trackNumber: 1, startTime: '00:00.00', startSector: 0, endSector: 14999, durationSeconds: 200 },
          { trackNumber: 2, startTime: '03:20.00', startSector: 15000, endSector: 30749, durationSeconds: 210 },
          { trackNumber: 3, startTime: '06:50.00', startSector: 30750, endSector: 45749, durationSeconds: 200 },
        ],
      }],
    ]]),
  });
  assert.equal(units.length, 1);
  const unit = units[0]!;
  assert.ok(unit.structuralWarnings?.includes(STRUCTURAL_WARNING_MISMATCHED_DISC_LOG));

  const selected = {
    source: 'musicbrainz' as const,
    evidenceTier: 'strong' as const,
    method: 'cd_toc' as const,
    externalReleaseId: 'mb-exact-1',
    title: 'Canonical Album',
    artist: 'Artist',
    editionLabel: 'JP First Press',
    trackCount: 2,
    verification: {
      passed: true,
      hardConflicts: [],
      softNotes: [],
      partialAlbum: false,
      matchedTracks: 2,
      comparableTracks: 2,
      withinToleranceTracks: 2,
      hasSufficientDurationEvidence: true,
      strict2BEligible: true,
      maxDurationDeltaMs: 0,
      avgDurationDeltaMs: 0,
      score: 0.99,
      editionDisambiguationScore: 1,
      alignments: [
        { localTrackId: 't1', discNumber: 1, trackNumber: 1, externalTitle: 'Track One', externalArtist: 'Artist', localDurationMs: 200_000, externalDurationMs: 200_000, durationDeltaMs: 0, withinTolerance: true },
        { localTrackId: 't2', discNumber: 1, trackNumber: 2, externalTitle: 'Track Two', externalArtist: 'Artist', localDurationMs: 210_000, externalDurationMs: 210_000, durationDeltaMs: 0, withinTolerance: true },
      ],
    },
  };

  const blockedPatches = buildFieldPatchesFromRecognition(unit, selected, 'exact_edition', undefined, { autoNormalizeExact: true });
  assert.equal(
    blockedPatches.some((p) => p.fields.title === 'Track One'),
    false,
    'mismatched_disc_log 告警存在时，2B 自动规范护栏必须阻止改写已有 title',
  );
  // 移除告警后的对照：同样输入在无告警时应允许 2B 规范 title
  const cleanUnit = { ...unit, structuralWarnings: [] };
  const allowedPatches = buildFieldPatchesFromRecognition(cleanUnit, selected, 'exact_edition', undefined, { autoNormalizeExact: true });
  assert.equal(
    allowedPatches.some((p) => p.fields.title === 'Track One'),
    true,
    '无结构告警时 2B 自动规范应正常生效',
  );
});

test('Audit P1-5: recognizeIngestDraft contract accepts up to 32 CUEs within 2 MiB budget and rejects >32 or >2 MiB', () => {
  const baseTrack = { trackId: '1', relativePath: 'CD01/01.wav', title: 'Track 1', artist: 'Artist', album: 'Boxset' };
  const twelveCues = Array.from({ length: 12 }, (_, i) => `REM DISC ${i + 1}\nFILE "CD${i + 1}.wav" WAVE\nTRACK 01 AUDIO\nINDEX 01 00:00:00`);
  assert.equal(isLibraryGovernanceCommandPayload('libraryGovernance.recognizeIngestDraft', { cueTexts: twelveCues, tracks: [baseTrack] }), true);

  const thirtyTwoCues = Array.from({ length: 32 }, (_, i) => `REM DISC ${i + 1}`);
  assert.equal(isLibraryGovernanceCommandPayload('libraryGovernance.recognizeIngestDraft', { cueTexts: thirtyTwoCues, tracks: [baseTrack] }), true);

  const thirtyThreeCues = Array.from({ length: 33 }, (_, i) => `REM DISC ${i + 1}`);
  assert.equal(isLibraryGovernanceCommandPayload('libraryGovernance.recognizeIngestDraft', { cueTexts: thirtyThreeCues, tracks: [baseTrack] }), false);

  const overBudgetCues = Array.from({ length: 5 }, () => 'A'.repeat(500 * 1024));
  assert.equal(isLibraryGovernanceCommandPayload('libraryGovernance.recognizeIngestDraft', { cueTexts: overBudgetCues, tracks: [baseTrack] }), false);
});

test('Audit P2-8: refreshFoldedAlbumsResult updates work.primary, work.editions[].artworkAvailable, and workByAlbumKey', () => {
  const mkAlbum = (id: string, title: string, versionLabel: string | null, artworkAvailable: boolean, artworkState: NonNullable<LocalAlbumSummary['artworkState']>): LocalAlbumSummary => ({
    id,
    kind: 'edition',
    rootId: 'root-1',
    editionId: id,
    title,
    artists: ['陈绮贞'],
    trackCount: 10,
    representativeTrackId: `${id}-t1`,
    year: '2003',
    versionLabel,
    audioFormats: ['wav'],
    artworkAvailable,
    artworkState,
    revision: '1',
    statuses: [],
  });

  const initialItems = [
    mkAlbum('alb-jp', '吉他手 (日本版)', '日本版', false, 'unknown'),
    mkAlbum('alb-tw', '吉他手 (台版)', '台版', false, 'unknown'),
  ];
  const folded = foldAlbumsIntoWorks(initialItems, { foldMultiEditions: true });
  assert.equal(folded.works.length, 1);
  assert.equal(folded.works[0]!.editions.length, 2);
  assert.equal(folded.works[0]!.editions.every((e) => e.artworkAvailable === false), true);

  // 模拟封面观察异步回填：非主版本 alb-tw 的封面率先就绪
  const updatedItems = [
    initialItems[0]!,
    mkAlbum('alb-tw', '吉他手 (台版)', '台版', true, 'available'),
  ];
  const refreshed = refreshFoldedAlbumsResult(folded, updatedItems);
  assert.notEqual(refreshed, folded);
  const twEdition = refreshed.works[0]!.editions.find((e) => e.id === 'alb-tw');
  assert.equal(twEdition?.artworkAvailable, true, 'work.editions[].artworkAvailable 必须同步刷新');
  const lookedUpByTw = refreshed.workByAlbumKey.get('root-1\0alb-tw');
  assert.equal(lookedUpByTw, refreshed.works[0], 'workByAlbumKey 必须指向刷新后的新 work 对象');
  assert.equal(lookedUpByTw?.editions.find((e) => e.id === 'alb-tw')?.artworkAvailable, true);
});
