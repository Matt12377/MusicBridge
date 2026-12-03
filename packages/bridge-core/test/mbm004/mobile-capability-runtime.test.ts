import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { DatasetOwnerEndpoint } from '../../src/collection/dataset-owner-protocol.js';
import type { NeteaseMobileReadPort } from '../../src/netease/types.js';
import { createMobileContentRuntime } from '../../src/mobile/content-runtime.js';
import { MobileContentPersistenceError } from '../../src/mobile/content-owner-store.js';
import { MobileServiceError } from '../../src/mobile/types.js';
import type { MobileContentCoreResponse } from '../../src/mobile/content-rpc.js';
import { mobileCapabilityRequestSha, snapshotMobileCapabilityTrace } from '../../src/mobile/capability-trace.js';

// 真实runtime/RPC/账号适配器；Owner与账号SDK是有限合成端口，不访问DB、Provider或HTTP。
function fixture(t: TestContext, options: {
  initializeOwner?: () => Promise<void>;
  prepareEpoch?(): string;
  account?: NeteaseMobileReadPort['mobileAccount'];
  release?(): void;
} = {}) {
  const datasetId = randomUUID(), epoch = randomUUID(), serverId = 'capability.synthetic.server';
  const key = new Uint8Array(32).fill(7);
  const calls = { prepare: 0, initialize: 0, update: 0, account: 0, read: 0, quiet: 0 };
  const owner: DatasetOwnerEndpoint = {
    async prepare() { calls.prepare++; return { datasetId, epoch: options.prepareEpoch?.() ?? epoch }; },
    async mobileMain(request) {
      assert.equal(request.kind, 'content'); assert.equal(request.datasetId, datasetId);
      if (request.kind !== 'content') throw new Error('本例不应读取媒体或其他Owner域。');
      if (request.request.action === 'initialize') {
        calls.initialize++; assert.equal(request.request.serverId, serverId);
        assert.equal(request.request.datasetId, datasetId);
        await options.initializeOwner?.();
        return { kind: 'content-initialized', serverId, datasetId, ownerEpoch: epoch };
      }
      if (request.request.action === 'updateScope') calls.update++;
      throw new Error('早拒前不应调用Owner更新或内容读取。');
    },
    async dispatch() { throw new Error('本例不应派发普通命令。'); },
    async commitBoot() {}, async close() {},
  };
  const netease: NeteaseMobileReadPort = {
    configured: options.account !== undefined,
    async mobileAccount(input) {
      calls.account++;
      if (!options.account) throw new MobileServiceError(401, 'UNAUTHORIZED');
      return options.account(input);
    },
    async mobileRead() { calls.read++; throw new Error('本例不应发送Provider请求。'); },
    onMobileAccountInvalidated: () => () => undefined,
    async awaitMobileQuiet() { calls.quiet++; },
  };
  const runtime = createMobileContentRuntime({ owner, netease, assertCurrent() {} });
  t.after(async () => {
    options.release?.();
    try { await runtime.close(); } finally { key.fill(0); }
  });
  const initialize = (id = randomUUID()) => runtime.request({ type: 'mobile-content-core-request', id,
    action: 'initialize', serverId, datasetId, key: new Uint8Array(key) }, new AbortController().signal);
  return { runtime, initialize, calls, serverId, datasetId };
}
function failed(response: MobileContentCoreResponse, id: string, action: 'initialize' | 'scope', outcome: 'not-sent' | 'unknown' | null) {
  assert.deepEqual(response, { type: 'mobile-content-core-response', id, action,
    kind: 'error', status: 503, code: 'BUSY', retryable: false, outcome });
}
function rows(id: string) {
  const sha = mobileCapabilityRequestSha('content', id); assert.ok(sha);
  const snapshot = snapshotMobileCapabilityTrace();
  return { sha, records: snapshot.records.filter(row => row.component === 'core' && row.requestSha256 === sha),
    first: snapshot.firstBusinessFailures.filter(row => row.component === 'core' && row.requestSha256 === sha),
    cleanup: snapshot.cleanupFailures.filter(row => row.component === 'core' && row.requestSha256 === sha) };
}

test('MBM能力诊断：Core初始化结果未知时复用原失败并保持身份', async t => {
  let entered!: () => void, release!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const original = new MobileContentPersistenceError('unknown');
  const f = fixture(t, { release, async initializeOwner() { entered(); await held; throw original; } });
  const firstId = randomUUID(), pendingId = randomUUID(), rejectedId = randomUUID();
  const first = f.initialize(firstId); await enteredPromise;
  const pending = f.initialize(pendingId);
  // 原第二次execute已排入微任务；只推进该队列，不等待真实计时器或调大期限。
  await Promise.resolve();
  assert.ok(rows(pendingId).records.some(row => row.stage === 'core.rpc.initialize.cache'
    && row.initState === 'reuse-pending' && row.relatedSha256 === rows(firstId).sha));
  release();
  failed(await first, firstId, 'initialize', 'unknown');
  failed(await pending, pendingId, 'initialize', 'unknown');
  failed(await f.initialize(rejectedId), rejectedId, 'initialize', 'unknown');
  assert.deepEqual(f.calls, { prepare: 1, initialize: 1, update: 0, account: 0, read: 0, quiet: 0 });
  const firstTrace = rows(firstId), rejectedTrace = rows(rejectedId);
  for (const state of ['new-pending', 'rejected']) assert.ok(firstTrace.records.some(row =>
    row.stage === 'core.rpc.initialize.cache' && row.initState === state && row.relatedSha256 === firstTrace.sha));
  assert.equal(firstTrace.first.length, 1);
  assert.equal(firstTrace.first[0]!.stage, 'core.initialize.owner.initialize');
  assert.equal(firstTrace.first[0]!.code, 'BUSY'); assert.equal(firstTrace.first[0]!.outcome, 'unknown');
  assert.equal(firstTrace.first[0]!.aborted, false);
  assert.ok(rejectedTrace.records.some(row => row.stage === 'core.rpc.initialize.cache'
    && row.initState === 'reuse-rejected' && row.relatedSha256 === firstTrace.sha));
  for (const id of [pendingId, rejectedId]) {
    const trace = rows(id);
    assert.equal(trace.records.some(row => row.stage.startsWith('core.initialize.')), false);
    assert.equal(trace.first.length, 1); assert.equal(trace.first[0]!.stage, 'core.rpc.initialize.wait');
    assert.equal(trace.cleanup.length, 0);
  }
  await f.runtime.close();
  assert.deepEqual(f.calls, { prepare: 1, initialize: 1, update: 0, account: 0, read: 0, quiet: 0 });
});

test('Owner 暂忙后仅同一密钥和曲库能再次初始化，成功后维持原绑定', async t => {
  let n = 0;
  const f = fixture(t, { async initializeOwner() { if (++n === 1) throw new MobileServiceError(503, 'BUSY'); } });
  const first = randomUUID();
  failed(await f.initialize(first), first, 'initialize', null);
  const foreign = await f.runtime.request({ type: 'mobile-content-core-request', id: randomUUID(), action: 'initialize',
    serverId: f.serverId, datasetId: f.datasetId, key: new Uint8Array(32).fill(8) }, new AbortController().signal);
  assert.ok('code' in foreign && foreign.code === 'SOURCE_CHANGED');
  const later = randomUUID(), reused = randomUUID();
  assert.deepEqual(await f.initialize(later), { type: 'mobile-content-core-response', id: later, action: 'initialize', ok: true });
  assert.deepEqual(await f.initialize(reused), { type: 'mobile-content-core-response', id: reused, action: 'initialize', ok: true });
  assert.equal(f.calls.initialize, 2);
});

test('Owner 暂忙后若代次发生变化，旧端口不能沿用新 Owner', async t => {
  let epoch = randomUUID();
  const f = fixture(t, { prepareEpoch: () => epoch, async initializeOwner() { throw new MobileContentPersistenceError('not-sent'); } });
  const first = randomUUID();
  failed(await f.initialize(first), first, 'initialize', 'not-sent');
  epoch = randomUUID();
  const retry = await f.initialize();
  assert.ok('code' in retry && retry.code === 'SOURCE_CHANGED');
  assert.equal(f.calls.initialize, 1);
});

test('MBM能力诊断：首次scope账号早拒保原阶段且不调用Owner更新与后续资格', async t => {
  const original = new MobileServiceError(503, 'BUSY');
  const f = fixture(t, { async account() { throw original; } });
  const firstId = randomUUID(), reusedId = randomUUID(), scopeId = randomUUID();
  assert.deepEqual(await f.initialize(firstId), { type: 'mobile-content-core-response', id: firstId, action: 'initialize', ok: true });
  assert.deepEqual(await f.initialize(reusedId), { type: 'mobile-content-core-response', id: reusedId, action: 'initialize', ok: true });
  const reused = rows(reusedId);
  assert.ok(reused.records.some(row => row.stage === 'core.rpc.initialize.cache'
    && row.initState === 'reuse-fulfilled' && row.relatedSha256 === rows(firstId).sha));
  const response = await f.runtime.request({ type: 'mobile-content-core-request', id: scopeId, action: 'scope',
    principal: { serverId: f.serverId, datasetId: f.datasetId, deviceId: 'capability.synthetic.device',
      deviceEpoch: 1, accessGeneration: 1 } }, new AbortController().signal);
  failed(response, scopeId, 'scope', null);
  assert.deepEqual(f.calls, { prepare: 1, initialize: 1, update: 0, account: 1, read: 0, quiet: 0 });
  const trace = rows(scopeId);
  assert.equal(trace.first.length, 1); assert.equal(trace.first[0]!.stage, 'core.scope.account.first');
  assert.equal(trace.first[0]!.code, 'BUSY'); assert.equal(trace.first[0]!.aborted, false);
  assert.ok(trace.records.some(row => row.stage === 'core.scope.provider-tail' && row.phase === 'ok'));
  assert.ok(trace.records.some(row => row.stage === 'core.rpc.scope.resolve' && row.phase === 'reject'));
  assert.equal(trace.records.some(row => ['core.scope.queue', 'core.scope.account.second', 'core.scope.owner.update',
    'core.scope.assert', 'core.assert.account', 'core.rpc.scope.assert.before', 'core.rpc.scope.qualified',
    'core.rpc.scope.assert.after'].includes(row.stage)), false);
  assert.equal(trace.cleanup.length, 0);
  await f.runtime.close();
  assert.deepEqual(f.calls, { prepare: 1, initialize: 1, update: 0, account: 1, read: 0, quiet: 1 });
});
