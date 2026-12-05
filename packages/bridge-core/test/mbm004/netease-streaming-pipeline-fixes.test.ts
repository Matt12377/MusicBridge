import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { MOBILE_OPERATION_TABLE } from '@music-bridge/contracts';
import { createMobileNeteaseHttpStreams, type MobileNeteaseHttpSource } from '../../src/netease/mobile-http-stream.js';
import { createActualMobileNeteasePorts } from '../../src/netease/mobile-actual-ports.js';
import { createMobileContentRuntime } from '../../src/mobile/content-runtime.js';
import type { DatasetOwnerEndpoint } from '../../src/collection/dataset-owner-protocol.js';
import type { MobileNeteaseScope } from '../../src/mobile/netease-source-types.js';
import type { GatewayFetch } from '../../src/stream/upstream-policy.js';
import type { NeteaseMobileReadPort, NeteaseMobileAccountInvalidation } from '../../src/netease/types.js';
import { MobileServiceError } from '../../src/mobile/types.js';

const scope: MobileNeteaseScope = {
  serverId: 'server-stream-fix',
  datasetId: 'dataset-stream-fix',
  deviceId: 'device-stream-fix',
  deviceEpoch: 1,
  accessGeneration: 1,
  ownerEpoch: 'owner-stream-fix',
  accountDomain: 'nc:account-stream-fix',
  providerEpoch: 'provider-stream-fix',
};

function makeFlac(size = 1_800_000): Buffer {
  const b = Buffer.alloc(size);
  b.write('fLaC');
  b[4] = 0x80;
  b.writeUIntBE(34, 5, 3);
  b.writeUInt16BE(4096, 8);
  b.writeUInt16BE(4096, 10);
  b.writeBigUInt64BE((48_000n << 44n) | (1n << 41n) | (15n << 36n) | 480_000n, 18);
  for (let i = 42; i < b.length; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

function makeSource(size: number, expiresAtMs: number): MobileNeteaseHttpSource {
  return {
    account: { accountDomain: scope.accountDomain, providerEpoch: scope.providerEpoch! },
    sourceIdentity: 'ns:stream-fix-source-1',
    size,
    expiresAtMs,
    upstreamUrl: 'https://m701.music.126.net/synthetic/track.flac',
    requestHeaders: { 'Accept-Encoding': 'identity', 'User-Agent': 'test-agent' },
    contentDigest: { algorithm: 'md5', value: 'a'.repeat(32) },
  };
}

test('streaming read-ahead + prefetch + verify freshness + brand-new renew reuse', async () => {
  const audio = makeFlac(1_800_000);
  let now = 10_000;
  let fenced = false;
  let refreshCalls = 0;
  const ranges: string[] = [];

  const mockFetch: GatewayFetch = async (_url, init) => {
    const range = new Headers(init.headers).get('range') ?? '';
    ranges.push(range);
    const match = /^bytes=(\d+)-(\d+)$/u.exec(range);
    assert.ok(match, `unexpected range header: ${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = Uint8Array.from(audio.subarray(start, end + 1));
    return new Response(slice, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${audio.length}`,
        'content-length': String(slice.byteLength),
        etag: '"strong-stream-fix-etag"',
      },
    });
  };

  const streams = createMobileNeteaseHttpStreams({
    assertCurrent: async () => { if (fenced) throw new MobileServiceError(409, 'SOURCE_CHANGED'); },
    refresh: async () => { refreshCalls++; return makeSource(audio.length, now + 300_000); },
    now: () => now,
    fetch: mockFetch,
    streaming: {
      readAheadBytes: 1_048_576,
      initialReadAheadBytes: 524_288,
      probeReadAheadBytes: 65_536,
      verifyFreshnessMs: 15_000,
      renewReuseMs: 15_000,
      readTimeoutMs: 15_000,
      tolerantAbortCancel: true,
    },
  });

  try {
    const selection = { trackId: 'nt:1', source: 'netease' as const, versionId: 'nv:1', contentRevision: 'nr:1' };
    const { lease } = await streams.openFromSource(scope, makeSource(audio.length, now + 300_000), selection, new AbortController().signal);
    // observe() fetches 0..524287 (1 RTT) + tail byte (1 RTT)
    assert.deepEqual(ranges, ['bytes=0-524287', `bytes=${audio.length - 1}-${audio.length - 1}`]);

    // Immediate verify() and renew() (matching playback-service startup sequence) cost 0 upstream RTTs
    await lease.verify(new AbortController().signal);
    const renewedImmediate = await lease.renew(new AbortController().signal);
    assert.equal(renewedImmediate.expiresAtMs, now + 300_000);
    assert.equal(refreshCalls, 0);
    assert.equal(ranges.length, 2);

    // Sequential 64 KiB reads across first 1.5 MiB should serve from RAM + 1 MiB background prefetch!
    const readId = randomUUID();
    const collected = Buffer.alloc(1_572_864);
    for (let offset = 0; offset < collected.length; offset += 65_536) {
      const chunk = await lease.read(readId, offset, 65_536, new AbortController().signal);
      assert.equal(chunk.byteLength, 65_536);
      collected.set(chunk, offset);
    }
    assert.deepEqual(collected, audio.subarray(0, collected.length));
    // Expected upstream calls: 0..524287, tail, prefetch 524288..1572863, prefetch 1572864..1799999
    assert.ok(ranges.length <= 4, `expected <= 4 upstream range fetches, got ${ranges.length}: ${ranges.join(', ')}`);
    assert.equal(ranges[2], 'bytes=524288-1572863');

    await lease.closeRead(readId);

    // Advancing clock beyond freshness window forces real verify() and real renew()
    now += 20_000;
    const beforeVerify = ranges.length;
    await lease.verify(new AbortController().signal);
    assert.equal(ranges.length, beforeVerify + 1);
    assert.equal(ranges[ranges.length - 1], 'bytes=0-0');

    const renewedLater = await lease.renew(new AbortController().signal);
    assert.equal(refreshCalls, 1);
    assert.equal(renewedLater.expiresAtMs, now + 300_000);

    // Scope fence is ALWAYS enforced even within verify freshness window
    fenced = true;
    await assert.rejects(lease.verify(new AbortController().signal), (error: unknown) => error instanceof MobileServiceError && error.code === 'SOURCE_CHANGED');
    fenced = false;

    await lease.release();
  } finally {
    await streams.close();
  }
});

test('tolerantAbortCancel prevents undici AbortError on reader.cancel from poisoning fatal flag', async () => {
  const audio = makeFlac(128_000);
  const now = 10_000;
  let holdRead = false;
  let readStartedResolve!: () => void;
  const readStarted = new Promise<void>(resolve => { readStartedResolve = resolve; });

  const mockFetch: GatewayFetch = async (_url, init) => {
    const range = new Headers(init.headers).get('range') ?? '';
    const match = /^bytes=(\d+)-(\d+)$/u.exec(range);
    assert.ok(match);
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = Uint8Array.from(audio.subarray(start, end + 1));
    if (holdRead) {
      const body = new ReadableStream<Uint8Array>({
        pull() {
          readStartedResolve();
          return new Promise(() => {}); // wait forever until cancelled
        },
        cancel() {
          throw new DOMException('The operation was aborted.', 'AbortError');
        },
      });
      return new Response(body, {
        status: 206,
        headers: {
          'content-range': `bytes ${start}-${end}/${audio.length}`,
          'content-length': String(slice.byteLength),
          etag: '"strong-abort-etag"',
        },
      });
    }
    return new Response(slice, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${audio.length}`,
        'content-length': String(slice.byteLength),
        etag: '"strong-abort-etag"',
      },
    });
  };

  const streams = createMobileNeteaseHttpStreams({
    assertCurrent: async () => undefined,
    refresh: async () => makeSource(audio.length, now + 300_000),
    now: () => now,
    fetch: mockFetch,
    streaming: {
      readAheadBytes: 0,
      initialReadAheadBytes: 0,
      probeReadAheadBytes: 0,
      verifyFreshnessMs: 0,
      renewReuseMs: 0,
      tolerantAbortCancel: true,
    },
  });

  try {
    const selection = { trackId: 'nt:2', source: 'netease' as const, versionId: 'nv:2', contentRevision: 'nr:2' };
    const { lease } = await streams.openFromSource(scope, makeSource(audio.length, now + 300_000), selection, new AbortController().signal);

    holdRead = true;
    const readId = randomUUID();
    const ac = new AbortController();
    const reading = lease.read(readId, 0, 1024, ac.signal);
    await readStarted;
    ac.abort();
    await assert.rejects(reading);
    await lease.closeRead(readId);
    await lease.release();

    // Must NOT be poisoned!
    assert.equal(streams.qualified, true);
    assert.equal(streams.snapshot().fatal, false);

    // Subsequent lease works cleanly
    holdRead = false;
    const second = await streams.openFromSource(scope, makeSource(audio.length, now + 300_000), selection, new AbortController().signal);
    await second.lease.release();
  } finally {
    await streams.close();
  }
});

test('actual-ports reuseObservedTrackCache eliminates duplicate API/probe RTTs across track read + revalidate + open', async () => {
  const audio = makeFlac(150_000);
  const now = 50_000;
  let songDetailCalls = 0;
  let streamApiCalls = 0;
  let probeRanges = 0;
  const listeners = new Set<(event: NeteaseMobileAccountInvalidation) => void>();

  const client: NeteaseMobileReadPort = {
    configured: true,
    async mobileAccount() { return { accountId: '700', providerEpoch: 'provider-cache-1' }; },
    async mobileRead(req) {
      if (req.operation === 'daily') {
        return { providerEpoch: 'provider-cache-1', response: { code: 200, data: { dailySongs: [{ id: '1' }] } } };
      }
      if (req.operation === 'song-detail') {
        songDetailCalls++;
        return {
          providerEpoch: 'provider-cache-1',
          response: { code: 200, songs: [{ id: '1', name: '缓存验证曲', ar: [{ id: 10, name: '艺人' }], al: { id: '5', name: '专辑' }, dt: 10_000, alia: [] }] },
        };
      }
      if (req.operation === 'stream' || req.operation === 'streams') {
        streamApiCalls++;
        return {
          providerEpoch: 'provider-cache-1',
          response: { code: 200, data: [{ id: '1', code: 200, md5: 'b'.repeat(32), size: audio.length, expi: 300, url: 'https://m701.music.126.net/1.flac', level: 'hires', type: 'flac', br: 9216000 }] },
        };
      }
      throw new Error(`unexpected op: ${req.operation}`);
    },
    onMobileAccountInvalidated(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async awaitMobileQuiet() {},
  };

  const mockFetch: GatewayFetch = async (_url, init) => {
    probeRanges++;
    const range = new Headers(init.headers).get('range') ?? '';
    const match = /^bytes=(\d+)-(\d+)$/u.exec(range);
    assert.ok(match);
    const start = Number(match[1]);
    const end = Number(match[2]);
    const slice = Uint8Array.from(audio.subarray(start, end + 1));
    return new Response(slice, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${audio.length}`,
        'content-length': String(slice.byteLength),
        etag: '"cache-reuse-etag"',
      },
    });
  };

  const ports = createActualMobileNeteasePorts({
    client,
    serverId: 'server-cache',
    datasetId: 'dataset-cache',
    ownerEpoch: 'owner-cache',
    identityKey32: new Uint8Array(randomBytes(32)),
    assertCurrent: async () => undefined,
    now: () => now,
    fetch: mockFetch,
    reuseObservedTrackCache: true,
  });

  try {
    const account = await ports.account.current(new AbortController().signal);
    assert.ok(account);
    const activeScope: MobileNeteaseScope = {
      serverId: 'server-cache',
      datasetId: 'dataset-cache',
      deviceId: 'device-cache',
      deviceEpoch: 1,
      accessGeneration: 1,
      ownerEpoch: 'owner-cache',
      accountDomain: account.accountDomain,
      providerEpoch: account.providerEpoch,
    };

    const daily = await ports.provider.read({
      operation: 'getNeteaseDailyRecommendations',
      scope: activeScope,
      request: { path: MOBILE_OPERATION_TABLE.getNeteaseDailyRecommendations.path, pathParameters: {}, query: {}, body: null },
      offset: 0,
      limit: 50,
      expectedRevision: null,
      signal: new AbortController().signal,
    });
    const dirTrack = (daily.body as { items: Array<{ id: string; versionId: string; contentRevision: string }> }).items[0]!;
    assert.ok(dirTrack);

    const beforeSongs = songDetailCalls, beforeStreams = streamApiCalls;
    // 1. First readObservedTrack populates cache (1 song-detail + 1 stream + probe ranges)
    const observed = await ports.readObservedTrack(activeScope, dirTrack.id, null, new AbortController().signal);
    assert.equal(songDetailCalls, beforeSongs + 1);
    assert.equal(streamApiCalls, beforeStreams + 1);
    const rangesAfterFirst = probeRanges;
    assert.ok(rangesAfterFirst >= 2);

    const sel = { trackId: observed.id, source: 'netease' as const, versionId: observed.versionId, contentRevision: observed.contentRevision };
    // 2. Revalidation readObservedTrack + resolveSelection + catalog.track all reuse fresh cache (0 extra API or probe calls!)
    await ports.readObservedTrack(activeScope, dirTrack.id, sel, new AbortController().signal);
    await ports.resolveSelection(activeScope, { trackId: sel.trackId, versionId: sel.versionId, contentRevision: sel.contentRevision }, new AbortController().signal);
    await ports.catalog.track(activeScope, sel, new AbortController().signal);
    assert.equal(songDetailCalls, beforeSongs + 1);
    assert.equal(streamApiCalls, beforeStreams + 1);
    assert.equal(probeRanges, rangesAfterFirst);

    // 3. streams.open reuses cached stream URL (0 extra API calls; only opens HTTP lease)
    const lease = await ports.streams.open({ scope: activeScope, resourceId: randomUUID(), selection: sel }, new AbortController().signal);
    assert.equal(songDetailCalls, beforeSongs + 1);
    assert.equal(streamApiCalls, beforeStreams + 1);
    await lease.release();

    // 4. Account invalidation clears cache immediately
    assert.equal(listeners.size, 1);
    for (const listener of listeners) listener({ previousProviderEpoch: 'provider-cache-1', nextProviderEpoch: 'provider-cache-1' });
    await ports.readObservedTrack(activeScope, dirTrack.id, null, new AbortController().signal);
    assert.equal(songDetailCalls, beforeSongs + 2);
    assert.equal(streamApiCalls, beforeStreams + 2);
  } finally {
    await ports.close();
  }
});

test('content-runtime isolates NetEase prepare failure from local playback', async () => {
  const serverId = 'srv-iso-1', datasetId = 'ds-iso-1', ownerEpoch = 'owner-iso-1';
  const audio = { codec: 'flac' as const, container: 'flac' as const, sampleRateHz: 48_000, bitsPerSample: 24, channels: 2 };
  const owner: DatasetOwnerEndpoint = {
    async prepare() { return { datasetId, epoch: ownerEpoch }; },
    async mobileMain(req: Parameters<NonNullable<DatasetOwnerEndpoint['mobileMain']>>[0]) {
      if (req.kind === 'content') {
        if (req.request.action === 'initialize') return { kind: 'content-initialized', serverId, datasetId, ownerEpoch };
        if (req.request.action === 'updateScope') return { kind: 'content-scope-updated', datasetId, ownerEpoch, scope: req.request.scope };
      }
      if (req.kind === 'media-source') {
        if (req.request.operation === 'prepare') {
          return {
            kind: 'mobile-source-prepared',
            source: {
              handle: req.request.selection.resourceId,
              sourceAudio: audio,
              actualAudio: { ...audio },
              processing: { mode: 'direct', reason: 'local', fromPreparedCache: false },
              contentType: 'audio/flac',
              size: 4096,
              durationMs: 1000,
              seekable: true,
            },
          };
        }
        if (req.request.operation === 'verify' || req.request.operation === 'renew' || req.request.operation === 'release')
          return { kind: 'mobile-source-ack', operation: req.request.operation, handle: req.request.handle, readId: null, quiet: true };
      }
      throw new Error(`unexpected owner req: ${JSON.stringify(req)}`);
    },
  } as unknown as DatasetOwnerEndpoint;

  const client: NeteaseMobileReadPort = {
    configured: true,
    async mobileAccount() { return { accountId: '700', providerEpoch: 'prov-iso-1' }; },
    async mobileRead() { throw new MobileServiceError(503, 'BUSY', true, 1000); },
    onMobileAccountInvalidated: () => () => undefined,
    async awaitMobileQuiet() {},
  };

  const runtime = createMobileContentRuntime({ owner, netease: client, assertCurrent: () => undefined });
  try {
    const sig = () => new AbortController().signal;
    const init = await runtime.request({ type: 'mobile-content-core-request', id: randomUUID(), action: 'initialize', serverId, datasetId, key: new Uint8Array(randomBytes(32)) }, sig());
    assert.ok(init.action === 'initialize' && 'ok' in init && init.ok);
    const scopeRes = await runtime.request({
      type: 'mobile-content-core-request',
      id: randomUUID(),
      action: 'scope',
      principal: { serverId, datasetId, deviceId: 'dev-1', deviceEpoch: 1, accessGeneration: 1 },
    }, sig());
    assert.ok(scopeRes.action === 'scope' && 'kind' in scopeRes && scopeRes.kind === 'scope');

    // Failing NetEase prepare must NOT poison local source prepare
    const netFail = await runtime.request({
      type: 'mobile-content-core-request',
      id: randomUUID(),
      action: 'source',
      scope: scopeRes.scope,
      request: { operation: 'prepare', selection: { resourceId: randomUUID(), trackId: 'nt:bad:1', versionId: 'nv:1', contentRevision: 'nr:1' } },
    }, sig());
    assert.ok('kind' in netFail && netFail.kind === 'error');

    const localId = randomUUID();
    const localOk = await runtime.request({
      type: 'mobile-content-core-request',
      id: randomUUID(),
      action: 'source',
      scope: scopeRes.scope,
      request: { operation: 'prepare', selection: { resourceId: localId, trackId: 'lt:local:1', versionId: 'lv:1', contentRevision: 'lr:1' } },
    }, sig());
    assert.ok(localOk.action === 'source' && 'kind' in localOk && localOk.kind === 'source' && localOk.source === 'local');
    await runtime.request({
      type: 'mobile-content-core-request',
      id: randomUUID(),
      action: 'source',
      scope: scopeRes.scope,
      request: { operation: 'release', handle: localId },
    }, sig());
  } finally {
    await runtime.close();
  }
});
