import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RecommendationsStore } from '../src/recommendations/store.js';
import { MousaDaily35Service } from '../src/recommendations/service.js';
import { createReadOnlyLocalCatalogReader } from '../src/recommendations/local-catalog-reader.js';
import { buildPersonalCoListenGraph } from '../src/recommendations/personal-taste.js';
import { probeDirectoryChangesIncremental } from '../src/collection/dataset-domain.js';
import { BackgroundEngineManager } from '../src/background-engines/manager.js';
import { BridgeController } from '../src/application/bridge-controller.js';
import { StreamRegistry } from '../src/stream/registry.js';
import type { StreamGateway } from '../src/stream/gateway.js';
import type { NeteasePort } from '../src/netease/types.js';
import type { RoonPort } from '../src/roon/types.js';
import type { Logger } from '../src/logging/logger.js';
import type { AudioIndexPort, AcousticTrackRecord } from '../src/recommendations/audio-index.js';
import { localPlaybackSubmissionUnconfirmed } from '../../../apps/desktop/src/renderer/src/components/player/details.js';
import { LibraryGovernanceStore } from '../src/governance/store.js';
import { GovernanceOverlayProjector } from '../src/governance/overlay-projector.js';
import {
  isLocalAlbumPage,
  isLocalArtistPage,
  isLocalCatalogCommandResult,
  isLocalLibraryTrackDetail,
  type LocalAlbumPage,
  type LocalArtistPage,
  type LocalLibraryTrackDetail,
} from '@music-bridge/contracts';

const silentLogger: Logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
};

test('C1：recording_aliases 绝不劫持独立录音，版本/语种变更仅迁出当前音源且保留原录音', () => {
  const store = new RecommendationsStore(':memory:');
  const now = 1_797_150_000_000;

  // 1. 先创建独立 Studio 录音与 Live 录音
  const studio = store.upsertRecordingWithSource({
    title: '千千阙歌',
    artists: ['陈慧娴'],
    album: '永远是你的朋友',
    durationMs: 299_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-studio-1', playable: true },
    nowMs: now,
  });
  const live = store.upsertRecordingWithSource({
    title: '千千阙歌 (Live)',
    artists: ['陈慧娴'],
    album: '几时再见演唱会',
    durationMs: 325_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-live-1', playable: true },
    nowMs: now + 1000,
  });
  assert.notEqual(studio.recordingId, live.recordingId);

  // 为 loc-studio-1 点亮红心，并绑定第二个 Studio 音源
  store.upsertRecordingWithSource({
    title: '千千阙歌',
    artists: ['陈慧娴'],
    album: '永远是你的朋友 [港版]',
    durationMs: 299_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-studio-2', playable: true },
    nowMs: now + 2000,
  });
  store.setHeartSourceState({
    accountDomain: 'mousa:owner',
    recordingId: studio.recordingId,
    sourceKind: 'local',
    sourceEntityId: 'loc-studio-1',
    entityLevel: 'track',
    liked: true,
    nowMs: now + 3000,
  });

  // 2. loc-studio-1 被误标后修正为 Live 版本 -> 必须迁至 live 录音，绝不把 live 别名劫持回 studio！
  const rebound = store.upsertRecordingWithSource({
    title: '千千阙歌 (Live)',
    artists: ['陈慧娴'],
    album: '几时再见演唱会',
    durationMs: 325_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-studio-1', playable: true },
    nowMs: now + 4000,
  });
  assert.equal(rebound.recordingId, live.recordingId, '修正为 Live 版本的音源应归入独立 Live 录音');
  assert.equal(store.resolveCanonicalRecordingId(live.recordingId), live.recordingId, 'Live 录音 ID 绝不能被别称劫持为 Studio');
  const studioAfter = store.getRecordingSummary(studio.recordingId)!;
  assert.equal(studioAfter.title, '千千阙歌');
  assert.deepEqual(studioAfter.sources.map(s => s.sourceEntityId), ['loc-studio-2'], '旧 Studio 录音仍完整保留其余音源');

  // 3. 同一录音良性元数据补齐（首次无时长 -> 后续补全精准时长）保持稳定录音 ID 并更新字段
  const initialNoDur = store.upsertRecordingWithSource({
    title: '偏偏喜欢你',
    artists: ['陈百强'],
    source: { sourceKind: 'local', sourceEntityId: 'loc-enrich-1', playable: true },
    nowMs: now + 5000,
  });
  const enriched = store.upsertRecordingWithSource({
    title: '偏偏喜欢你',
    artists: ['陈百强'],
    album: '偏偏喜欢你',
    durationMs: 211_000,
    source: { sourceKind: 'local', sourceEntityId: 'loc-enrich-1', playable: true },
    nowMs: now + 6000,
  });
  assert.equal(enriched.recordingId, initialNoDur.recordingId, '良性补齐时长应保持原稳定录音 ID');
  assert.equal(enriched.durationMs, 211_000);
  store.close();
});

test('C2：反馈写入与 dislike 屏蔽+换槽同一事务原子执行，数据库异常向上抛出不伪装去重', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-c2-'));
  const dbPath = path.join(dir, 'rec.sqlite');
  const store = new RecommendationsStore(dbPath);
  const now = 1_797_150_000_000;
  const service = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'mousa:owner',
    now: () => now,
  });

  const rec1 = store.upsertRecordingWithSource({
    title: '测试曲一',
    artists: ['歌手甲'],
    durationMs: 200_000,
    source: { sourceKind: 'local', sourceEntityId: 'c2-1', playable: true },
    nowMs: now,
  });
  const rec2 = store.upsertRecordingWithSource({
    title: '测试曲二',
    artists: ['歌手乙'],
    durationMs: 210_000,
    source: { sourceKind: 'local', sourceEntityId: 'c2-2', playable: true },
    nowMs: now,
  });
  store.saveIssue({
    issueId: 'd35:2026-12-13:c2',
    accountDomain: 'mousa:owner',
    recommendationDate: '2026-12-13',
    timeZone: 'Asia/Shanghai',
    status: 'ready',
    seedCount: 1,
    targetCount: 35,
    policyVersion: 'daily35-independent-v2',
    items: [{
      slotIndex: 0,
      recordingId: rec1.recordingId,
      slotTier: 'core',
      recallChannels: ['acoustic-genre'],
      reasonText: '测试槽位',
    }],
    backupPool: [{
      recordingId: rec2.recordingId,
      slotTier: 'core',
      recallChannels: ['acoustic-genre'],
      reasonText: '测试替补',
      score: 0.9,
    }],
    generatedAt: now,
  });

  // 1. 模拟历史半成功状态：taste_events 已存在同幂等键，但 blocked_recordings 尚未写入
  store.recordFeedbackEvent({
    eventId: 'ev-partial-1',
    accountDomain: 'mousa:owner',
    event: {
      eventType: 'dislike_recording',
      recordingId: rec1.recordingId,
      idempotencyKey: 'idem-dislike-1',
      occurredAt: now,
    },
    nowMs: now,
  });
  assert.equal(store.getBlockedRecordingIds('mousa:owner').has(rec1.recordingId), false);

  // 同幂等键重试时，recordFeedbackAndApply 必须补齐屏蔽与换槽！
  const retryReply = await service.submitFeedback({
    events: [{
      eventType: 'dislike_recording',
      recordingId: rec1.recordingId,
      idempotencyKey: 'idem-dislike-1',
      occurredAt: now,
    }],
    timeZone: 'Asia/Shanghai',
    targetClient: 'mobile',
  });
  assert.equal(store.getBlockedRecordingIds('mousa:owner').has(rec1.recordingId), true, '重试后必须完成屏蔽');
  assert.deepEqual(retryReply.replacedSlots, [0]);
  assert.equal(retryReply.issue?.items[0]?.recording.recordingId, rec2.recordingId);
  assert.deepEqual(retryReply.acceptedEventIds, ['idem-dislike-1']);

  // 2. 注入只读/关闭错误：绝不吞错伪装成 deduplicated 或返回 acceptedEventIds
  store.close();
  await assert.rejects(
    () => service.submitFeedback({
      events: [{
        eventType: 'dislike_recording',
        recordingId: rec2.recordingId,
        idempotencyKey: 'idem-must-fail',
        occurredAt: now + 1000,
      }],
      timeZone: 'Asia/Shanghai',
      targetClient: 'mobile',
    }),
    /database|closed|readonly|not open/iu,
  );
  rmSync(dir, { recursive: true, force: true });
});

test('C3：同日日榜冲突迁移按更新时刻与修订版择优保留，不受旧域字典序影响', () => {
  const store = new RecommendationsStore(':memory:');
  const now = 1_797_150_000_000;
  const rOld = store.upsertRecordingWithSource({
    title: '旧版曲目',
    artists: ['旧歌手'],
    durationMs: 200_000,
    source: { sourceKind: 'local', sourceEntityId: 'c3-old', playable: true },
    nowMs: now,
  });
  const rNew = store.upsertRecordingWithSource({
    title: '新版曲目',
    artists: ['新歌手'],
    durationMs: 205_000,
    source: { sourceKind: 'local', sourceEntityId: 'c3-new', playable: true },
    nowMs: now,
  });

  // local-default 字典序排在 netease:mayers 前面，但它的日榜更旧且仅 1 首；netease:mayers 是更新的高版本日榜
  store.saveIssue({
    issueId: 'd35:old-local',
    accountDomain: 'local-default',
    recommendationDate: '2026-12-13',
    timeZone: 'Asia/Shanghai',
    status: 'ready',
    seedCount: 1,
    targetCount: 35,
    items: [{ slotIndex: 0, recordingId: rOld.recordingId, slotTier: 'explore', recallChannels: ['local-deep-cut'], reasonText: '旧榜' }],
    backupPool: [],
    generatedAt: now - 3600_000,
  });
  store.saveIssue({
    issueId: 'd35:newer-netease',
    accountDomain: 'netease:mayers',
    recommendationDate: '2026-12-13',
    timeZone: 'Asia/Shanghai',
    status: 'ready',
    seedCount: 5,
    targetCount: 35,
    items: [
      { slotIndex: 0, recordingId: rNew.recordingId, slotTier: 'core', recallChannels: ['acoustic-genre'], reasonText: '新榜0' },
      { slotIndex: 1, recordingId: rOld.recordingId, slotTier: 'adjacent', recallChannels: ['acoustic-genre'], reasonText: '新榜1' },
    ],
    backupPool: [],
    generatedAt: now,
  });

  store.migrateOwnerLegacyDomainsToStable('mousa:owner', now + 1000);
  const winner = store.getIssueByDate('mousa:owner', '2026-12-13');
  assert.ok(winner);
  assert.equal(winner.issueId, 'd35:newer-netease', '同日冲突必须保留更新时间更晚/内容更完整的日榜');
  assert.equal(winner.items.length, 2);
  store.close();
});

test('C5 & C6：超过 2000 条行为事件仍取最新窗口，且同会话多曲可构成私人共同收听图', () => {
  const store = new RecommendationsStore(':memory:');
  const baseMs = 1_797_000_000_000;
  for (let i = 0; i < 2050; i += 1) {
    store.recordFeedbackEvent({
      eventId: `ev-${i}`,
      accountDomain: 'mousa:owner',
      event: {
        eventType: 'effective_listen',
        recordingId: i >= 2046 ? (i % 2 === 0 ? 'rec:pair-a' : 'rec:pair-b') : `rec:old-${i}`,
        playbackOrigin: 'library',
        sessionId: i < 2048 ? 'sess-recent-1' : 'sess-recent-2',
        occurredAt: baseMs + i * 1000,
      },
      nowMs: baseMs + i * 1000,
    });
  }
  const latest = store.getPersonalBehaviorEvents('mousa:owner', baseMs, 2000);
  assert.equal(latest.length, 2000);
  assert.equal(latest[0]!.occurredAt, baseMs + 50 * 1000, '窗口应丢弃最旧的 50 条而非最新的 50 条');
  assert.equal(latest.at(-1)!.occurredAt, baseMs + 2049 * 1000, '最新事件必须在窗口末尾');
  // 验证相同连续会话 ID 在 2 个独立会话中构成私人共同收听边
  const graph = buildPersonalCoListenGraph(latest);
  assert.ok(graph.pairCount >= 1, '连续会话多曲必须生成共同收听边');
  assert.ok(graph.neighbors.get('rec:pair-a')?.some(e => e.partnerRecordingId === 'rec:pair-b'));
  store.close();
});

test('C7：NAS 增量目录探测支持 4 级深层目录与跨轮游标续扫，错误与无变更明确区分', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mousa-c7-deep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deepAlbum = path.join(root, '华语', '粤语经典', '张国荣', '1988-Hot Summer');
  const sibling1 = path.join(root, '欧美', '爵士', 'Bill Evans', 'Waltz for Debby');
  mkdirSync(deepAlbum, { recursive: true });
  mkdirSync(sibling1, { recursive: true });
  const pastSec = Math.floor((Date.now() - 120_000) / 1000);
  const sinceMs = Date.now() - 30_000;
  for (const p of [
    deepAlbum,
    path.dirname(deepAlbum),
    path.dirname(path.dirname(deepAlbum)),
    path.dirname(path.dirname(path.dirname(deepAlbum))),
    sibling1,
    path.dirname(sibling1),
    path.dirname(path.dirname(sibling1)),
    path.dirname(path.dirname(path.dirname(sibling1))),
    root,
  ]) {
    utimesSync(p, pastSec, pastSec);
  }

  // 1. 无新增时，每轮限流 maxDirs=2，游标推进多轮后最终返回 clean
  let cursor = null;
  let rounds = 0;
  let finalStatus = '';
  while (rounds < 20) {
    rounds += 1;
    const res = await probeDirectoryChangesIncremental(root, sinceMs, { maxDirs: 2, maxDepth: 6, cursor });
    finalStatus = res.status;
    cursor = res.cursor;
    if (res.status !== 'incomplete') break;
  }
  assert.equal(finalStatus, 'clean');
  assert.ok(rounds >= 3, '受限配额应跨多轮推进而非原地停滞');

  // 2. 在第 4 级子目录新增专辑（不改根/1/2 级 mtime），跨轮续扫必须发现变更！
  const brandNewDeep = path.join(deepAlbum, 'Disc2-Bonus');
  mkdirSync(brandNewDeep);
  utimesSync(deepAlbum, pastSec, pastSec);
  utimesSync(root, pastSec, pastSec);
  let cursor2 = null;
  let foundChanged = false;
  for (let i = 0; i < 20; i += 1) {
    const res = await probeDirectoryChangesIncremental(root, sinceMs, { maxDirs: 2, maxDepth: 6, cursor: cursor2 });
    if (res.status === 'changed') {
      foundChanged = true;
      break;
    }
    if (res.status !== 'incomplete') break;
    cursor2 = res.cursor;
  }
  assert.equal(foundChanged, true, '深层目录新增专辑必须被游标续扫发现');

  // 3. 根目录不存在时返回 error，绝不伪装成 clean
  const errRes = await probeDirectoryChangesIncremental(path.join(root, 'not-exist'), sinceMs);
  assert.equal(errRes.status, 'error');
});

test('C8：声学索引停止等待退出确认；非 0 退出不 reload 且报错，0+done 才重载并报告已保存', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-c8-'));
  const modelDir = path.join(dir, 'models', 'clap-music-speech-fp16-v1');
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(path.join(modelDir, 'audio_tower.mlpackage'), 'stub');
  writeFileSync(path.join(modelDir, 'manifest.json'), JSON.stringify({
    modelId: 'clap-music-speech-fp16-v1',
    version: '1.0',
    audioTowerFile: 'audio_tower.mlpackage',
    files: {},
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const failScript = path.join(dir, 'worker-fail.mjs');
  writeFileSync(failScript, `#!${process.execPath}
process.on('SIGTERM', () => {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: 'error', message: '模拟落盘失败' }) + '\\n');
    process.exit(1);
  }, 120);
});
process.stdout.write(JSON.stringify({ type: 'progress', current: 1, total: 10, detail: '分析中' }) + '\\n');
setInterval(() => {}, 1000);
`);
  chmodSync(failScript, 0o755);

  const waitForProgress = async (mgr: BackgroundEngineManager, minCurrent: number) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const row = mgr.getSnapshot().tasks.find(x => x.id === 'acoustic-index');
      if (row && row.current >= minCurrent) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`worker did not emit progress >= ${minCurrent} within 5s`);
  };

  let reloadCountFail = 0;
  const mgrFail = new BackgroundEngineManager({
    dataDir: dir,
    modelsDir: path.join(dir, 'models'),
    workerBinaryPath: failScript,
    probes: {
      reloadAudioIndex: () => { reloadCountFail += 1; },
      getAcousticIndexStats: () => ({ indexedCount: 0, pendingCount: 10, totalTracks: 10, cueTrackCount: 0 }),
    },
  });
  t.after(() => mgrFail.dispose());

  const startFail = await mgrFail.triggerIncrementalIndex();
  assert.equal(startFail.started, true);
  await waitForProgress(mgrFail, 1);
  const stopFail = await mgrFail.controlTask('acoustic-index', 'stop');
  assert.equal(stopFail.ok, true);
  // 停止过渡期间不允许启动第二个重叠 worker
  const overlap = await mgrFail.triggerIncrementalIndex();
  assert.equal(overlap.started, false);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(reloadCountFail, 0, '非 0 退出绝不能触发 reloadAudioIndex');
  const failRow = mgrFail.getSnapshot().tasks.find(x => x.id === 'acoustic-index');
  assert.equal(failRow?.state, 'error');

  // 成功 SIGTERM + done + exit 0
  const okScript = path.join(dir, 'worker-ok.mjs');
  writeFileSync(okScript, `#!${process.execPath}
process.on('SIGTERM', () => {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ type: 'done', indexed: 5, total: 10, partial: true }) + '\\n');
    process.exit(0);
  }, 80);
});
process.stdout.write(JSON.stringify({ type: 'progress', current: 5, total: 10, detail: '分析中' }) + '\\n');
setInterval(() => {}, 1000);
`);
  chmodSync(okScript, 0o755);

  let reloadCountOk = 0;
  const mgrOk = new BackgroundEngineManager({
    dataDir: dir,
    modelsDir: path.join(dir, 'models'),
    workerBinaryPath: okScript,
    probes: {
      reloadAudioIndex: () => { reloadCountOk += 1; },
      getAcousticIndexStats: () => ({ indexedCount: 5, pendingCount: 5, totalTracks: 10, cueTrackCount: 0 }),
    },
  });
  t.after(() => mgrOk.dispose());

  assert.equal((await mgrOk.triggerIncrementalIndex()).started, true);
  await waitForProgress(mgrOk, 5);
  assert.equal((await mgrOk.controlTask('acoustic-index', 'stop')).ok, true);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(reloadCountOk, 1, '退出码 0 且收到 done 回执后才执行一次热重载');
  const okRow = mgrOk.getSnapshot().tasks.find(x => x.id === 'acoustic-index');
  assert.equal(okRow?.state, 'idle');
  assert.match(okRow?.detail ?? '', /已安全保存 5 首/);
});

test('U2：recoverLocalUnconfirmed 可显式解除 SUBMISSION_UNKNOWN / OWNERSHIP_LOST 锁定而不需重启', async () => {
  let stopCalls = 0;
  const roon: RoonPort = {
    getState: () => ({ status: 'ready', coreName: 'Synthetic', selectedZoneId: 'z1', selectedZoneName: 'Studio', transportState: 'stopped' }),
    listZones: () => [{ zone_id: 'z1', display_name: 'Studio' }],
    selectZone: () => {},
    getVolume: () => ({ available: false, muted: false }),
    setVolume: async () => ({ available: false, muted: false }),
    setStateHandler: () => {},
    setTerminalHandler: () => {},
    setTimeHandler: () => {},
    start: async () => {},
    shutdown: async () => {},
    play: async () => {},
    pause: async () => {},
    resume: async () => {},
    stop: async () => { stopCalls += 1; },
    control: async () => {},
  };
  const gateway = {
    localStreamUrl: () => 'http://127.0.0.1:0/stream',
    streamUrl: () => 'http://127.0.0.1:0/stream',
    iconUrl: () => 'http://127.0.0.1:0/icon.png',
    clearStageObserver: () => {},
  } as unknown as StreamGateway;
  const controller = new BridgeController({
    roon,
    netease: { configured: false } as NeteasePort,
    registry: new StreamRegistry(),
    gateway,
    logger: silentLogger,
  });

  // 注入模拟 OWNERSHIP_LOST/UNKNOWN 锁定状态
  (controller as unknown as { localObservation: unknown; playbackState: string }).localObservation = {
    schema_version: '1.2',
    request_id: '00000000-0000-4000-8000-000000000001',
    attempt_id: 'lane0_1',
    intent_generation: '1',
    route: 'roon_audio_input',
    local_track_id: 'trk-1',
    asset_id: 'ast-1',
    asset_revision: '1',
    target: { core_id: 'core-1', zone_id: 'z1' },
    session_epoch: null,
    phase: 'OWNERSHIP_LOST',
    ownership: 'UNKNOWN',
    queue_owner: 'MB',
    delivery_state: 'UNKNOWN',
    roon_observation: { event: 'UNKNOWN', observed: false, correlation: 'UNKNOWN' },
    position_ms: null,
    quality: { http_bytes: 'NOT_TESTED', signal_path: 'NOT_TESTED', digital_output: 'NOT_TESTED', gapless: 'NOT_TESTED' },
    error_code: null,
  };
  (controller as unknown as { playbackState: string }).playbackState = 'error';

  assert.equal(localPlaybackSubmissionUnconfirmed(controller.getPlaybackState()), true);
  // 常规 stop() 仍保留历史不伪装 CANCELLED 契约
  await controller.stop();
  assert.equal(localPlaybackSubmissionUnconfirmed(controller.getPlaybackState()), true);

  // 显式解除锁定 -> 清空 localObservation 并恢复 idle，重新可点播
  await controller.recoverLocalUnconfirmed();
  const after = controller.getPlaybackState();
  assert.equal(after.state, 'idle');
  assert.equal(after.local, undefined);
  assert.equal(localPlaybackSubmissionUnconfirmed(after), false);
  assert.ok(stopCalls >= 0);
});

test('U3：新成员冷启动跨全流派声学分层抽样（35 位不同艺人 + 真实声学命中），且自动自愈旧单艺人退化期次', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-u3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const colPath = path.join(dir, 'collection.v1.sqlite');
  const col = new DatabaseSync(colPath);
  col.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT, source_root_id TEXT, relative TEXT, sha256 TEXT, data TEXT);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT, data TEXT);
    CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT);
  `);
  col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({ id: 'sr1', path: '/nas/music', authorized: true }));

  // 前 60 首全部是同一位艺人（复现 Maksim Mrvica 盒装合集在库前部的真实情况！）
  for (let i = 0; i < 60; i += 1) {
    const aid = `asset-m-${i}`, tid = `track-m-${i}`;
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(aid, 'r1', 'sr1', `Maksim/BoxSet/Track${i}.wav`, `hm${i}`, '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(tid, aid, '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(tid, JSON.stringify({ fields: { title: `Piano Piece ${i}`, artist: 'Maksim Mrvica', album: 'Greatest Box', year: '2012', durationMs: 210_000 } }));
  }
  // 后 60 首是 60 位不同艺人
  const genres = ['pop', 'cantopop', 'jazz', 'classical', 'rock', 'folk', 'electronic', 'rnb_soul_blues', 'soundtrack'];
  const acousticTracks: AcousticTrackRecord[] = [];
  for (let i = 0; i < 60; i += 1) {
    const aid = `asset-d-${i}`, tid = `track-d-${i}`;
    const artist = `Diverse Artist ${i}`;
    const genre = genres[i % genres.length]!;
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(aid, 'r1', 'sr1', `${artist}/Album${i}/Song${i}.flac`, `hd${i}`, '{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(tid, aid, '{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(tid, JSON.stringify({ fields: { title: `Song ${i}`, artist, album: `Album ${i}`, year: '2018', durationMs: 220_000 } }));
    acousticTracks.push({
      rowIndex: i,
      sourceEntityId: tid,
      recordingId: `rec:local:${tid}`,
      workKey: `wk:${artist.toLowerCase()}:song ${i}`,
      foldedWorkKey: `fwk:${artist.toLowerCase()}:song ${i}`,
      foldedArtistKey: artist.toLowerCase(),
      localTrackId: tid,
      assetId: aid,
      isCueSegment: false,
      title: `Song ${i}`,
      artists: [artist],
      album: `Album ${i}`,
      year: 2018,
      durationMs: 220_000,
      audioFormat: 'FLAC',
      relativePath: `${artist}/Album${i}/Song${i}.flac`,
      primaryGenre: genre,
      subGenres: [],
      vocalType: 'female_vocal',
      moodTags: ['warm'],
      genreConfidence: 0.9,
      genreSources: ['clap-coreml-fp16'],
      dsp: {
        subBass30_60: 0.12,
        bass60_120: 0.24,
        lowMid120_250: 0.22,
        sustainedBassVsKick: 0.5,
        dynamicRangeDb: 11.5,
        loudnessLufs: -14.0,
        spectralCentroidHz: 1800,
        vocalRatio: 0.52,
        harmonicRatio: 0.72,
        onsetDensity: 0.35,
        stereoWidth: 0.65,
      },
    });
  }
  col.close();

  const localCatalog = createReadOnlyLocalCatalogReader(colPath);
  // 1. 纯本地 sampleDeepCuts 跨全库抽样，绝不挤在同一位艺人盒装里
  const deepCuts = localCatalog.sampleDeepCuts(35, 12345);
  const deepCutArtists = new Set(deepCuts.map(x => x.artists[0]));
  assert.ok(deepCutArtists.size >= 25, `期望纯本地冷启动抽样至少 25 位不同艺人，实际仅 ${deepCutArtists.size}`);

  // 2. 接入声学索引后，冷启动新成员获得 35 位完全不同艺人 + 35/35 真实声学命中
  const audioIndex: AudioIndexPort = {
    indexVersion: 'v2-test',
    queryNeighbors: async () => [],
    sampleStratifiedDiverse: ({ limit }) => acousticTracks.slice(0, limit),
  };
  const store = new RecommendationsStore(':memory:');
  const now = 1_797_150_000_000;
  const svc = new MousaDaily35Service({
    store,
    getAccountDomain: () => 'member:matt-test',
    localCatalog,
    audioIndex,
    now: () => now,
  });

  // 先预置一期 7.3.0 退化单艺人冷启动期次，验证 getDaily35Issue 自动自愈！
  const badRecs = Array.from({ length: 12 }, (_, idx) => store.upsertRecordingWithSource({
    title: `Piano Piece ${idx}`,
    artists: ['Maksim Mrvica'],
    album: 'Greatest Box',
    durationMs: 210_000,
    source: { sourceKind: 'local', sourceEntityId: `track-m-${idx}`, playable: true },
    nowMs: now - 60_000,
  }));
  store.saveIssue({
    issueId: 'd35:2026-12-13:bad-cold',
    accountDomain: 'member:matt-test',
    recommendationDate: '2026-12-13',
    timeZone: 'Asia/Shanghai',
    status: 'ready',
    seedCount: 0,
    targetCount: 35,
    indexVersion: 'v2-test',
    policyVersion: 'daily35-independent-v2',
    items: badRecs.map((r, i) => ({
      slotIndex: i,
      recordingId: r.recordingId,
      slotTier: 'explore',
      recallChannels: ['local-deep-cut'],
      reasonText: '旧退化冷启动',
      analysisState: 'metadata_only',
    })),
    backupPool: [],
    generatedAt: now - 60_000,
  });

  const healed = await svc.getDaily35Issue({ timeZone: 'Asia/Shanghai', targetClient: 'desktop' });
  assert.equal(healed.items.length, 35, '冷启动应返回满额 35 首');
  const uniqueArtists = new Set(healed.items.map(it => it.recording.artists[0]));
  assert.equal(uniqueArtists.size, 35, '冷启动 35 首必须来自 35 位不同艺人');
  const acousticHits = healed.items.filter(it => it.analysisState === 'current').length;
  assert.equal(acousticHits, 35, '接入声学索引后冷启动应为真实 35/35 声学命中');
  store.close();
});

test('7.3.2：治理投影严守 localCatalog.trackDetail / genres / missing-artwork / localArtist 分页合约，绝不触发 protocol-failure 停服', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-732-gov-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const govStore = new LibraryGovernanceStore(path.join(dir, 'library-governance.v1.sqlite'));
  t.after(() => govStore.close());

  const trackId = '74f00315-b7df-4042-b982-c64e628489c4';
  const assetId = 'b25a076c-4fa7-4a3e-b0b1-6cef3c1de358';
  const rootId = '1ea95b27-08fa-48b0-8bb2-7c32d840fa82';
  const sourceRootId = 'e68f15a2-bab6-4521-8ef1-0b601b1a610d';

  // 复现 M2 Max Matt 今日私藏第 7 首（RADWIMPS）：raw 无 year，治理侧库补了 year=2022 + canonicalArtist + 时长缓存
  govStore.applyOverlayBatch({
    action: 'test-732',
    title: '7.3.2 回归样本',
    patches: [{
      trackId,
      role: 'playable_track',
      title: '病室での吐露',
      artist: 'RADWIMPS',
      canonicalArtist: 'RADWIMPS',
      year: 2022,
      language: 'ja',
      region: '日本',
      confidence: 0.9,
      ruleSource: 'dual-axis:dir_prior',
      primaryGenre: 'soundtrack_stage',
    }],
  });
  govStore.upsertDurations([{
    assetId,
    relative: 'RADWIMPS/OST/008.flac',
    durationMs: 100080,
    sampleRate: 48000,
    bitDepth: 24,
    channels: 2,
    scannedAt: Date.now(),
  }]);
  govStore.upsertArtworkOverride({
    albumKey: 'album:radwimps-ost',
    rootId,
    relativeDir: 'RADWIMPS/OST',
    filePath: path.join(dir, 'cover.jpg'),
    sourceLabel: 'db-cover',
    width: 600,
    height: 600,
    updatedAt: Date.now(),
  });

  const projector = new GovernanceOverlayProjector(govStore);

  // 1) localCatalog.trackDetail：包含 genres 字段 + 治理侧库有 year=2022 与缓存时长，投影后必须通过严格合约校验
  const rawDetail: LocalLibraryTrackDetail = {
    track: { id: trackId, assetId, selectionRevision: '1', segment: null },
    asset: {
      id: assetId,
      libraryRootId: rootId,
      sourceRootId,
      rootRevision: '1',
      fileRevision: '1',
      locationRevision: '1',
      sampleFrames: null,
      timebaseHz: null,
    },
    metadata: {
      raw: {
        title: '病室での吐露',
        artist: 'RADWIMPS',
        artists: ['RADWIMPS'],
        album: '余命10年 (Original Soundtrack)',
        genres: ['Soundtrack'],
      },
      override: null,
      effective: {
        title: '病室での吐露',
        artist: 'RADWIMPS',
        artists: ['RADWIMPS'],
        album: '余命10年 (Original Soundtrack)',
        genres: ['Soundtrack'],
      },
    },
    versionTokens: [],
    editions: [],
    fileParameters: {
      container: 'FLAC',
      codec: 'FLAC',
      lossless: true,
      sampleRateHz: 48000,
      channels: 2,
      bitsPerSample: 24,
      durationMs: null,
      evidence: 'bounded-parser-reported',
    },
  };
  const projectedDetail = projector.projectLocalLibraryTrackDetail(rawDetail);
  assert.equal(isLocalLibraryTrackDetail(projectedDetail), true, 'projectLocalLibraryTrackDetail 必须通过 isLocalLibraryTrackDetail 校验');
  assert.equal(isLocalCatalogCommandResult('localCatalog.trackDetail', projectedDetail), true, '必须通过 localCatalog.trackDetail 契约校验');
  assert.equal(projectedDetail.fileParameters?.durationMs, 100080, '缓存时长应正常回填');
  assert.equal(projectedDetail.metadata.effective.year, undefined, '不得破坏 raw + override === effective 不变量');

  // 2) localAlbum.query(filter='missing-artwork')：即使有治理封面覆盖，也不得移除 missing-artwork 导致 isLocalAlbumPage 报错停服
  const albumQuery = { query: '', rootId: null, filter: 'missing-artwork' as const, offset: 0, limit: 20 };
  const albumPage: LocalAlbumPage = {
    ...albumQuery,
    total: 1,
    hasMore: false,
    counts: {
      all: 1,
      'has-artwork': 0,
      'missing-artwork': 1,
      'missing-lyrics': 0,
      'cue-unsplit': 0,
      'metadata-issue': 0,
      'parse-failed': 0,
      'loose-audio': 0,
      'track-named-audio': 0,
    },
    items: [{
      id: 'directory-' + 'a'.repeat(64),
      kind: 'source-directory',
      rootId,
      editionId: null,
      title: '余命10年 (Original Soundtrack)',
      artists: ['RADWIMPS'],
      year: null,
      versionLabel: null,
      trackCount: 1,
      representativeTrackId: trackId,
      revision: 'b'.repeat(64),
      artworkAvailable: false,
      artworkState: 'missing',
      statuses: ['missing-artwork'],
    }],
  };
  assert.equal(isLocalAlbumPage(albumPage, albumQuery), true, '测试夹具本身须符合 isLocalAlbumPage');
  const projectedAlbumPage = projector.projectLocalAlbumPage(albumPage, () => 'RADWIMPS/OST');
  assert.equal(isLocalAlbumPage(projectedAlbumPage, albumQuery), true, 'missing-artwork 过滤页投影后必须通过 isLocalAlbumPage 校验');

  // 3) localArtist 分页：末页允许合并并修正 total，中间页（hasMore=true）绝不缩减 items.length 破坏分页不变量
  const artistPageMid: LocalArtistPage = {
    query: '',
    offset: 0,
    limit: 2,
    total: 5,
    hasMore: true,
    revision: 'rev-1',
    items: [
      { id: 'local-artist:' + 'a'.repeat(64), name: '楊千嬅', source: 'local', albumCount: 2, trackCount: 20 },
      { id: 'local-artist:' + 'b'.repeat(64), name: '杨千嬅', source: 'local', albumCount: 3, trackCount: 30 },
    ],
  };
  const projectedMid = projector.projectLocalArtistPage(artistPageMid);
  assert.equal(isLocalArtistPage(projectedMid), true, 'hasMore=true 分页投影必须通过 isLocalArtistPage 校验');

  const artistPageEnd: LocalArtistPage = {
    query: '杨千嬅',
    offset: 0,
    limit: 10,
    total: 2,
    hasMore: false,
    revision: 'rev-1',
    items: [
      { id: 'local-artist:' + 'a'.repeat(64), name: '楊千嬅', source: 'local', albumCount: 2, trackCount: 20 },
      { id: 'local-artist:' + 'b'.repeat(64), name: '杨千嬅', source: 'local', albumCount: 3, trackCount: 30 },
    ],
  };
  const projectedEnd = projector.projectLocalArtistPage(artistPageEnd);
  assert.equal(isLocalArtistPage(projectedEnd), true, 'hasMore=false 末页合并后必须通过 isLocalArtistPage 校验');
  assert.equal(projectedEnd.items.length, 1);
  assert.equal(projectedEnd.total, 1);
});
