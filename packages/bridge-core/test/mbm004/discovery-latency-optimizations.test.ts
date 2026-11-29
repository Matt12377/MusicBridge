import assert from 'node:assert/strict';
import test from 'node:test';
import { MOBILE_OPERATION_TABLE } from '@music-bridge/contracts';
import { createActualMobileNeteasePorts } from '../../src/netease/mobile-actual-ports.js';
import { NeteaseRequestScheduler } from '../../src/netease/request-scheduler.js';
import { projectMobileReadResponse } from '../../src/netease/mobile-read-response.js';
import { captureMobileContentRequest } from '../../src/mobile/content-protocol.js';
import { createMobileContentProviderService, type MobileNeteaseContentOperation } from '../../src/mobile/content-provider-service.js';
import type { NeteaseMobileReadPort, NeteaseMobileReadRequest, NeteaseRequestOptions } from '../../src/netease/types.js';

function request<O extends MobileNeteaseContentOperation>(operation: O, query: Record<string, string | number> = {}) {
  return captureMobileContentRequest(operation, { path: MOBILE_OPERATION_TABLE[operation].path, pathParameters: {}, query, body: null });
}

test('NeteaseRequestScheduler 支持生产自定义 14 槽 / 10 交互并发并始终为播放预留 4 槽', async () => {
  const scheduler = new NeteaseRequestScheduler({ maximumActive: 14, maximumInteractive: 10, maximumQueued: 64 });
  let active = 0, peakInteractive = 0;
  const releases: Array<() => void> = [];
  const runJob = (priority: 'playback' | 'interactive') => scheduler.run(
    () => new Promise<void>(resolve => {
      active++;
      if (priority === 'interactive') peakInteractive = Math.max(peakInteractive, active);
      releases.push(() => { active--; resolve(); });
    }),
    { priority },
    () => true,
  );
  const interactive = Array.from({ length: 12 }, () => runJob('interactive'));
  await new Promise<void>(r => setTimeout(r, 15));
  assert.equal(peakInteractive, 10);
  assert.equal(active, 10);
  const playback = Array.from({ length: 4 }, () => runJob('playback'));
  await new Promise<void>(r => setTimeout(r, 15));
  assert.equal(active, 14);
  while (releases.length) releases.shift()!();
  await new Promise<void>(r => setTimeout(r, 15));
  while (releases.length) releases.shift()!();
  await Promise.all([...interactive, ...playback]);
});

test('mobile-actual-ports 生产推荐并发为 6，榜单续页自动降级为 background 优先级', async t => {
  let active = 0, peakRecommended = 0;
  const prioritiesByOp: Array<{ op: string; priority: string | undefined }> = [];
  const ids = Array.from({ length: 10 }, (_, i) => String(500 + i));
  const client: NeteaseMobileReadPort = {
    configured: true,
    async mobileAccount() { return { accountId: '700', providerEpoch: 'epoch-1' }; },
    onMobileAccountInvalidated() { return () => {}; },
    async awaitMobileQuiet() {},
    async mobileRead(req: NeteaseMobileReadRequest, opts?: NeteaseRequestOptions) {
      prioritiesByOp.push({ op: req.operation, priority: opts?.priority });
      active++;
      if (req.operation === 'playlist-detail') peakRecommended = Math.max(peakRecommended, active);
      try {
        await new Promise<void>(r => setTimeout(r, 15));
        let body: unknown;
        if (req.operation === 'recommended-playlists') body = { code: 200, result: ids.map(id => ({ id })) };
        else if (req.operation === 'charts') body = { code: 200, list: ids.map(id => ({ id })) };
        else if (req.operation === 'playlist-detail') body = { code: 200, playlist: { id: req.id, name: `歌单${req.id}`, trackCount: 1, trackIds: [{ id: '1' }] } };
        else throw new Error('unexpected');
        return { providerEpoch: 'epoch-1', response: projectMobileReadResponse({ body }, req.operation) };
      } finally {
        active--;
      }
    },
  };
  const actual = createActualMobileNeteasePorts({
    client, serverId: 'srv-1', datasetId: 'ds-1', ownerEpoch: 'owner-1',
    identityKey32: new Uint8Array(32).fill(11), now: () => 1_700_000_000_000,
    recommendedConcurrency: 6, chartsConcurrency: 8,
    async assertCurrent() {},
  });
  const provider = createMobileContentProviderService({
    provider: actual.provider, cursorKey: new Uint8Array(32).fill(19), now: () => 1_700_000_000_000,
    assertCurrent: async () => {},
  });
  t.after(async () => { provider.close(); await actual.close(); });
  const account = await actual.account.current(new AbortController().signal);
  assert.ok(account);
  const scope = { serverId: 'srv-1', datasetId: 'ds-1', ownerEpoch: 'owner-1', deviceId: 'dev-1', deviceEpoch: 1, accessGeneration: 1, ...account };

  const rec = await provider.dispatch({ operation: 'listNeteaseRecommendedPlaylists', request: request('listNeteaseRecommendedPlaylists', { limit: 10 }), scope, signal: new AbortController().signal });
  assert.equal(rec.reply.body.items.length, 10);
  assert.equal(peakRecommended, 6, '推荐歌单详情在生产配置下应达到 6 并发');

  prioritiesByOp.length = 0;
  const chartPage1 = await provider.dispatch({ operation: 'listNeteaseCharts', request: request('listNeteaseCharts', { limit: 5 }), scope, signal: new AbortController().signal });
  assert.ok(chartPage1.reply.body.nextCursor);
  assert.ok(prioritiesByOp.every(entry => entry.priority === 'interactive'), '榜单首页应保持 interactive');

  prioritiesByOp.length = 0;
  const chartPage2 = await provider.dispatch({ operation: 'listNeteaseCharts', request: request('listNeteaseCharts', { limit: 5, cursor: chartPage1.reply.body.nextCursor }), scope, signal: new AbortController().signal });
  assert.equal(chartPage2.reply.body.items.length, 5);
  assert.ok(prioritiesByOp.every(entry => entry.priority === 'background'), '榜单续页必须降级为 background 避免阻塞前台歌单/专辑雷达');
});
