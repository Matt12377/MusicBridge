import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoonGaplessAdvanceEvent, RoonPlayRequest } from '../../src/roon/types.js';
import { eventually } from '../mbrs005/fixture.js';
import { queueFixture } from './queue-fixture.js';

async function setup(t: test.TestContext, durationMs: number) {
  let advance: ((event: RoonGaplessAdvanceEvent) => void) | undefined;
  let pending: RoonPlayRequest | undefined;
  let stagedCount = 0;
  const f = await queueFixture(t, 1_000, undefined, {
    setGaplessAdvanceHandler: handler => { advance = handler; },
    async queueNext(request) { pending = request; stagedCount++; return true; },
    async cancelQueuedNext() { pending = undefined; },
  });
  const capture = f.localSources.captureLocalSource!.bind(f.localSources);
  f.localSources.captureLocalSource = async request => {
    const source = await capture(request);
    return { ...source, metadata: { ...source.metadata, durationMs } };
  };
  await f.start(0);
  await f.controller.playLocal(f.request(1, 'APPEND_MB_QUEUE'));
  const internal = f.controller as any;
  await eventually(() => !!internal.localNext?.owner.local?.lease, '第二首已预备');
  await internal.localNext.work;
  const confirm = (request: RoonPlayRequest, owned = true) => {
    const detail = { sessionId: 'gapless-b', generation: 2, isConfirmed: () => owned, isOwned: () => owned };
    request.onLocalSession?.({ ...detail, event: 'SESSION' });
    request.onLocalSession?.({ ...detail, event: 'PLAYING' });
    advance!({ request, generation: 2, fromSessionId: 'controlled-1', toSessionId: detail.sessionId });
  };
  return { ...f, internal, confirm, pending: () => pending, count: () => stagedCount };
}

test('长曲的快速手动预备可过期，自动连播临近结尾才取得新许可并保留下一首身份', async t => {
  const f = await setup(t, 282_000);
  const early = f.internal.localNext.owner.local.lease;
  const oldToken = f.internal.localNext.owner.token;
  f.advance(31_000);
  await assert.rejects(early.verify(), { code: 'EXPIRED' });
  assert.equal(f.pending(), undefined, '不可将已失效的预备项留给音响自动切歌');
  f.advance(238_000);
  assert.equal(f.controller.updateRoonTime(269_000), true);
  await eventually(() => !!f.pending(), '距结束 13 秒，应重新核对并提交');
  assert.equal(f.count(), 1);
  assert.notEqual(f.internal.localNext.owner.token, oldToken);
  assert.equal(f.registry.getLocal(oldToken), undefined);
  const prepared = f.internal.localNext.owner.local.lease;
  f.advance(13_000);
  f.confirm(f.pending()!);
  await eventually(() => f.controller.getPlaybackState().queue.index === 1, '确认交接');
  assert.equal(prepared.state, 'ACTIVE');
  assert.equal(f.controller.getPlaybackState().state, 'playing');
  assert.equal(f.controller.getPlaybackState().local?.local_track_id, f.requests[1]!.local_track_id);
  assert.equal(f.controller.getPlaybackState().local?.phase, 'PLAYING');
  assert.equal(f.controller.updateRoonTime(1_000), true);
  assert.equal(f.controller.getPlaybackState().local?.position_ms, 1_000);
});

test('无缝换曲后暂停与继续更新同一首的本地播放状态', async t => {
  const f = await setup(t, 12_000);
  const staged = f.pending()!;
  assert.ok(staged);
  f.confirm(staged);
  await eventually(() => f.controller.getPlaybackState().queue.index === 1, '第二首接手');
  const current = f.controller.getPlaybackState().local;
  assert.equal(current?.ownership, 'MB_OWNED');
  const detail = { generation: 2, sessionId: 'gapless-b', isConfirmed: () => true, isOwned: () => true };
  staged.onLocalSession?.({ ...detail, event: 'PAUSED' });
  assert.equal(f.controller.getPlaybackState().local?.phase, 'PAUSED');
  staged.onLocalSession?.({ ...detail, event: 'PLAYING' });
  assert.equal(f.controller.getPlaybackState().local?.phase, 'PLAYING');
  assert.equal(f.controller.getPlaybackState().local?.session_epoch, current?.session_epoch);
});

test('临近结尾再拖回开头时，撤销旧的自动切歌，停止后迟到回执不得接管', async t => {
  const f = await setup(t, 210_000);
  f.advance(193_000);
  f.controller.updateRoonTime(193_000);
  await eventually(() => !!f.pending(), '已经提交下一首');
  const old = f.pending()!;
  f.advance(1_000);
  f.controller.updateRoonTime(0);
  await eventually(() => !f.pending(), '拖回开头后清除即将过期的预备项');
  await f.controller.stop();
  f.confirm(old);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.controller.getPlaybackState().queue.index, 0);
  assert.equal(f.controller.getPlaybackState().state, 'idle');
});

for (const cause of ['设备未确认归属', '预备许可已过期'] as const) {
  test(`连播交接时${cause}，不冒充下一首已在播放`, async t => {
    const f = await setup(t, 12_000);
    const staged = f.pending()!;
    if (cause === '预备许可已过期') f.advance(31_000);
    f.confirm(staged, cause !== '设备未确认归属');
    await eventually(() => f.controller.getPlaybackState().state === 'error', '交接被拒绝');
    assert.equal(f.controller.getPlaybackState().queue.index, 0);
    assert.equal(f.internal.localNext, undefined);
    assert.equal(f.pending(), undefined);
    assert.match(f.internal.lastPlaybackIssue.message, /换曲/);
  });
}

test('临近收尾暂停后撤回预排，长时间后恢复重新授权，迟到的旧回执无效', async t => {
  const f = await setup(t, 12_000);
  const first = f.pending()!;
  const report = (state: string) => f.zoneCallback('Changed', { zones_changed: [{
    zone_id: 'synthetic-zone', state, outputs: [{ output_id: 'synthetic-output' }],
    is_pause_allowed: true, is_play_allowed: true, is_seek_allowed: true, now_playing: { seek_position: 0 },
  }] });
  const pause = f.controller.pause();
  await new Promise<void>(resolve => setImmediate(resolve));
  f.plays[0]!('Paused', {});
  report('paused');
  await pause;
  assert.equal(f.pending(), undefined);
  f.advance(51_000);
  const resume = f.controller.resume();
  await new Promise<void>(resolve => setImmediate(resolve));
  f.plays[0]!('Playing', {});
  report('playing');
  await resume;
  await eventually(() => !!f.pending(), '已重新预排');
  const fresh = f.pending()!;
  assert.notEqual(fresh.mediaUrl, first.mediaUrl);
  f.confirm(first);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.controller.getPlaybackState().queue.index, 0);
  assert.equal(f.pending(), fresh);
  f.confirm(fresh);
  await eventually(() => f.controller.getPlaybackState().queue.index === 1, '新回执生效');
  assert.equal(f.controller.getPlaybackState().local?.phase, 'PLAYING');
});
