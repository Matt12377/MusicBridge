import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { test } from 'node:test';
import {
  createProxyAwareFetch,
  fetchViaHttpProxy,
  parseScutilProxyOutput,
  shouldBypassProxy,
  type SystemProxyConfig,
} from '../src/governance/proxy-fetch.js';
import { createExternalReleaseLookupPort } from '../src/governance/release-sources.js';

const SAMPLE_SCUTIL_OUTPUT = `<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : 192.168.0.0/16
    2 : 10.0.0.0/8
    3 : 172.16.0.0/12
    4 : localhost
    5 : *.local
    6 : *.crashlytics.com
    7 : <local>
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 7897
  SOCKSProxy : 127.0.0.1
}`;

test('parseScutilProxyOutput parses Clash macOS system proxy and returns null when disabled', () => {
  const parsed = parseScutilProxyOutput(SAMPLE_SCUTIL_OUTPUT);
  assert.ok(parsed);
  assert.equal(parsed.source, 'macos-scutil');
  assert.equal(parsed.httpProxy, 'http://127.0.0.1:7897/');
  assert.equal(parsed.httpsProxy, 'http://127.0.0.1:7897/');
  assert.ok(parsed.exceptions.includes('192.168.0.0/16'));
  assert.ok(parsed.exceptions.includes('*.crashlytics.com'));

  const disabled = parseScutilProxyOutput('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n}');
  assert.equal(disabled, null);
});

test('shouldBypassProxy always bypasses loopback, LAN, Tailscale CGNAT, .local and matching exceptions', () => {
  const ex = ['192.168.0.0/16', '*.crashlytics.com', '<local>'];
  for (const host of ['127.0.0.1', 'localhost', '::1', '192.168.10.20', '10.0.1.2', '172.16.1.1', '100.64.0.10', 'studio-host.local', 'intranet', 'api.crashlytics.com']) {
    assert.equal(shouldBypassProxy(host, ex), true, `expected bypass for ${host}`);
  }
  for (const host of ['musicbrainz.org', 'api.discogs.com', 'itunes.apple.com', 'api.acoustid.org']) {
    assert.equal(shouldBypassProxy(host, ex), false, `expected proxy-eligible for ${host}`);
  }
});

test('fetchViaHttpProxy and createProxyAwareFetch support HTTP proxy, gzip decode, direct-first failover, and ECONNREFUSED fallback', async (t) => {
  let proxyHits = 0;
  let lastProxyTarget = '';
  let lastProxyBody = '';

  const proxyServer = http.createServer((req, res) => {
    proxyHits += 1;
    lastProxyTarget = req.url ?? '';
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      lastProxyBody = Buffer.concat(chunks).toString('utf8');
      const payload = zlib.gzipSync(Buffer.from(JSON.stringify({ via: 'proxy', target: lastProxyTarget })));
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => proxyServer.close());
  const proxyAddr = proxyServer.address();
  assert.ok(proxyAddr && typeof proxyAddr === 'object');
  const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

  // 1. Direct fetchViaHttpProxy with gzip + POST body
  const directProxyRes = await fetchViaHttpProxy('http://musicbrainz.org/ws/2/test', proxyUrl, {
    method: 'POST',
    body: new URLSearchParams({ hello: 'world' }),
  });
  assert.equal(directProxyRes.status, 200);
  const directProxyJson = (await directProxyRes.json()) as { via: string; target: string };
  assert.equal(directProxyJson.via, 'proxy');
  assert.equal(directProxyJson.target, 'http://musicbrainz.org/ws/2/test');
  assert.equal(lastProxyBody, 'hello=world');
  assert.equal(proxyHits, 1);

  // 2. macOS auto-proxy mode: direct-first succeeds -> never touches proxy
  let directCalls = 0;
  const scutilCfg: SystemProxyConfig = { httpProxy: proxyUrl, httpsProxy: proxyUrl, exceptions: [], source: 'macos-scutil' };
  const autoFetchOk = createProxyAwareFetch({
    resolveProxy: async () => scutilCfg,
    directFetch: async () => {
      directCalls += 1;
      return new Response(JSON.stringify({ via: 'direct' }), { status: 200 });
    },
  });
  const rOk = await autoFetchOk('http://itunes.apple.com/search');
  assert.equal(((await rOk.json()) as { via: string }).via, 'direct');
  assert.equal(directCalls, 1);
  assert.equal(proxyHits, 1);

  // 3. macOS auto-proxy mode: direct fails with network error -> fails over to proxy & caches per-host preference
  let failDirectCalls = 0;
  const autoFetchFailover = createProxyAwareFetch({
    resolveProxy: async () => scutilCfg,
    directFetch: async () => {
      failDirectCalls += 1;
      throw Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    },
  });
  const rFail1 = await autoFetchFailover('http://musicbrainz.org/ws/2/release');
  assert.equal(((await rFail1.json()) as { via: string }).via, 'proxy');
  assert.equal(failDirectCalls, 1);
  assert.equal(proxyHits, 2);
  // Second request to same host skips doomed direct attempt immediately
  const rFail2 = await autoFetchFailover('http://musicbrainz.org/ws/2/release/2');
  assert.equal(((await rFail2.json()) as { via: string }).via, 'proxy');
  assert.equal(failDirectCalls, 1);
  assert.equal(proxyHits, 3);

  // 4. Loopback target is NEVER routed through proxy even in explicit env mode
  let localDirectCalls = 0;
  const envProxyFetch = createProxyAwareFetch({
    resolveProxy: async () => ({ httpProxy: proxyUrl, httpsProxy: proxyUrl, exceptions: [], source: 'env' }),
    directFetch: async () => {
      localDirectCalls += 1;
      return new Response('local-ok', { status: 200 });
    },
  });
  const rLocal = await envProxyFetch('http://127.0.0.1:38501/health');
  assert.equal(await rLocal.text(), 'local-ok');
  assert.equal(localDirectCalls, 1);
  assert.equal(proxyHits, 3);

  // 5. Caller abort does NOT retry via proxy
  const ac = new AbortController();
  ac.abort(new Error('user-cancelled'));
  await assert.rejects(
    autoFetchFailover('http://api.discogs.com/releases/1', { signal: ac.signal }),
    /user-cancelled/,
  );
  assert.equal(proxyHits, 3);
});

test('createExternalReleaseLookupPort retries short MusicBrainz 503 Retry-After, cleans noisy folder titles, and complements NetEase with iTunes', async () => {
  let mbAttempts = 0;
  const seenUrls: string[] = [];
  const port = createExternalReleaseLookupPort({
    neteaseSearchAlbums: async () => [
      // Track count mismatch (20 vs expected 12) -> should still consult iTunes!
      {
        id: 'ne-wrong',
        albumName: '某精选大合辑',
        artistName: '陈绮贞',
        tracks: Array.from({ length: 20 }, (_, i) => ({ trackNumber: i + 1, title: `T${i + 1}`, artist: '陈绮贞' })),
      },
    ],
    fetchImpl: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.includes('musicbrainz.org/ws/2/release?')) {
        mbAttempts += 1;
        // 1st attempt: transient MusicBrainz search-shed 503 with Retry-After: 1
        if (mbAttempts === 1) {
          return new Response(JSON.stringify({ error: 'busy' }), { status: 503, headers: { 'retry-after': '1' } });
        }
        // 2nd attempt (strict query with Disc1 & tracks:12): 200 OK with 0 hits -> triggers cleaned fallback query
        if (url.includes('Disc1')) {
          return new Response(JSON.stringify({ releases: [] }), { status: 200 });
        }
        // 3rd attempt (cleaned fallback query without Disc1 / tracks): returns candidate release
        return new Response(JSON.stringify({ releases: [{ id: 'mb-rel-1' }] }), { status: 200 });
      }
      if (url.includes('musicbrainz.org/ws/2/release/mb-rel-1')) {
        return new Response(
          JSON.stringify({
            id: 'mb-rel-1',
            title: '花的姿态演唱会经典实录',
            'artist-credit': [{ name: '陈绮贞' }],
            media: [{ position: 1, tracks: [{ position: 1, title: '旅行的意义', length: 245000 }] }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('itunes.apple.com/search')) {
        return new Response(
          JSON.stringify({
            results: [
              { collectionId: 901, collectionName: '无关精选', artistName: '陈绮贞', trackCount: 30 },
              { collectionId: 902, collectionName: '花的姿态演唱会经典实录', artistName: '陈绮贞', trackCount: 12 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('itunes.apple.com/lookup?id=902')) {
        return new Response(
          JSON.stringify({
            results: [
              { wrapperType: 'collection', collectionId: 902 },
              ...Array.from({ length: 12 }, (_, i) => ({
                wrapperType: 'track',
                kind: 'song',
                discNumber: 1,
                trackNumber: i + 1,
                trackName: `曲目${i + 1}`,
                artistName: '陈绮贞',
                trackTimeMillis: 240000,
              })),
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    },
  });

  // Strong search recovers from 503 Retry-After: 1 and cleans "Disc1" suffix
  const strongHits = await port.searchStrongByName!({
    title: '花的姿态演唱会经典实录 Disc1',
    artist: '陈绮贞;群星',
    trackCount: 12,
    isCompilation: false,
    isClassical: false,
  });
  assert.equal(strongHits.length, 1);
  assert.equal(strongHits[0]?.externalReleaseId, 'mb-rel-1');
  assert.equal(port.getSourceHealth!().musicbrainz, 'ok');

  // Weak CN search complements mismatched NetEase with trackCount-ranked iTunes
  const weakHits = await port.searchWeakCnByName!({
    title: '花的姿态演唱会经典实录 Disc1',
    artist: '陈绮贞',
    trackCount: 12,
    isCompilation: false,
  });
  assert.ok(weakHits.some((h) => h.source === 'itunes' && h.externalReleaseId === '902'));
  // Ensure lookup ranked closest trackCount first (902)
  const lookupUrls = seenUrls.filter((u) => u.includes('itunes.apple.com/lookup'));
  assert.ok(lookupUrls[0]?.includes('id=902'), `expected closest trackCount 902 first, got ${lookupUrls[0]}`);
});

test('P1-2: fetchViaHttpProxy blocks gzip/brotli decompression bombs (>4 MiB) without OOM', async (t) => {
  // 5 MiB of zeros compresses to ~5 KiB gzip — well under wire limit, over decompressed limit
  const bombPlain = Buffer.alloc(5 * 1024 * 1024, 0x41);
  const bombGzip = zlib.gzipSync(bombPlain);
  const bombBr = zlib.brotliCompressSync(bombPlain);
  assert.ok(bombGzip.length < 32 * 1024);
  assert.ok(bombBr.length < 32 * 1024);

  const proxyServer = http.createServer((req, res) => {
    const isBr = (req.url ?? '').includes('brotli');
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-encoding': isBr ? 'br' : 'gzip',
    });
    res.end(isBr ? bombBr : bombGzip);
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => proxyServer.close());
  const addr = proxyServer.address();
  assert.ok(addr && typeof addr === 'object');
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  await assert.rejects(
    fetchViaHttpProxy('http://example.com/gzip-bomb', proxyUrl),
    /exceeded maximum allowed decompressed size/i,
  );
  await assert.rejects(
    fetchViaHttpProxy('http://example.com/brotli-bomb', proxyUrl),
    /exceeded maximum allowed decompressed size/i,
  );
});

test('P1-2: fetchViaHttpProxy blocks cross-origin 307/308 POST redirects with body and strips auth/body on 302', async (t) => {
  const seenRequests: Array<{ url: string; method: string; auth?: string; contentType?: string; body: string }> = [];
  const proxyServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seenRequests.push({
        url: req.url ?? '',
        method: req.method ?? '',
        ...(typeof req.headers.authorization === 'string' ? { auth: req.headers.authorization } : {}),
        ...(typeof req.headers['content-type'] === 'string' ? { contentType: req.headers['content-type'] } : {}),
        body,
      });
      if ((req.url ?? '').includes('origin-a.example/307')) {
        res.writeHead(307, { location: 'http://evil-b.example/steal' });
        res.end();
        return;
      }
      if ((req.url ?? '').includes('origin-a.example/308')) {
        res.writeHead(308, { location: 'http://evil-b.example/steal' });
        res.end();
        return;
      }
      if ((req.url ?? '').includes('origin-a.example/302')) {
        res.writeHead(302, { location: 'http://other-b.example/public' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => proxyServer.close());
  const addr = proxyServer.address();
  assert.ok(addr && typeof addr === 'object');
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  await assert.rejects(
    fetchViaHttpProxy('http://origin-a.example/307', proxyUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'client=acoustid-secret-key',
    }),
    /Blocked cross-origin proxy redirect with request body/i,
  );
  await assert.rejects(
    fetchViaHttpProxy('http://origin-a.example/308', proxyUrl, {
      method: 'POST',
      body: 'client=acoustid-secret-key',
    }),
    /Blocked cross-origin proxy redirect with request body/i,
  );
  assert.equal(
    seenRequests.some((r) => r.url.includes('evil-b.example')),
    false,
    '跨源 307/308 绝不能把 POST 请求体转发到第三方域名',
  );

  // Cross-origin 302 converts POST to GET and strips Authorization + body + Content-Type
  const res302 = await fetchViaHttpProxy('http://origin-a.example/302', proxyUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'client=acoustid-secret-key',
  });
  assert.equal(res302.status, 200);
  const forwarded = seenRequests.find((r) => r.url.includes('other-b.example/public'));
  assert.ok(forwarded);
  assert.equal(forwarded.method, 'GET');
  assert.equal(forwarded.auth, undefined);
  assert.equal(forwarded.contentType, undefined);
  assert.equal(forwarded.body, '');
});

test('P2-8: release-sources trips 401/403 auth breaker, escapes Lucene backslashes, and gates AcoustID offline before fpcalc', async () => {
  const seenUrls: string[] = [];
  const seenInits: Array<RequestInit | undefined> = [];
  let discogsCalls = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    seenUrls.push(url);
    seenInits.push(init);
    if (url.includes('api.discogs.com')) {
      discogsCalls += 1;
      return new Response('Unauthorized', { status: 401 });
    }
    if (url.includes('musicbrainz.org')) {
      return new Response(JSON.stringify({ releases: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };

  let online = true;
  let resolveTrackCalls = 0;
  const port = createExternalReleaseLookupPort({
    discogsToken: 'bad-token-123',
    acoustIdClientKey: 'acoustid-secret',
    fetchImpl: mockFetch,
    isOnlineAllowed: () => online,
    resolveTrackFilePath: () => {
      resolveTrackCalls += 1;
      return '/nonexistent/sample.wav';
    },
  });

  // 1. First Discogs 401 trips auth circuit-breaker; second lookup must NOT send another Discogs request
  await port.lookupByCatalogNumber!({ catalogNumber: 'CAT\\01"', label: 'Sony\\BMG' });
  assert.equal(discogsCalls, 1);
  assert.equal(port.getSourceHealth!().discogs, 'auth_error');

  await port.lookupByCatalogNumber!({ catalogNumber: 'CAT-02' });
  assert.equal(discogsCalls, 1, 'Discogs 401 后应熔断退避，后续专辑不得继续重复发 401 请求');
  assert.equal(port.getSourceHealth!().discogs, 'auth_error');

  // 2. Lucene backslash escaping inside quotes (trailing backslash must not escape closing quote)
  const mbCatUrl = seenUrls.find((u) => u.includes('musicbrainz.org') && u.includes('catno'));
  assert.ok(mbCatUrl);
  const decodedCatQuery = new URL(mbCatUrl).searchParams.get('query') ?? '';
  assert.ok(decodedCatQuery.includes('catno:"CAT\\\\01\\""'), `expected escaped backslash & quote, got ${decodedCatQuery}`);
  assert.ok(decodedCatQuery.includes('label:"Sony\\\\BMG"'), `expected escaped label backslash, got ${decodedCatQuery}`);

  await port.searchStrongByName!({
    title: 'Back\\In\\Black\\',
    artist: 'AC\\DC\\',
    trackCount: 10,
    isCompilation: false,
    isClassical: false,
  });
  const mbNameUrl = seenUrls.find((u) => u.includes('musicbrainz.org') && (new URL(u).searchParams.get('query') ?? '').includes('release:'));
  assert.ok(mbNameUrl);
  const decodedNameQuery = new URL(mbNameUrl).searchParams.get('query') ?? '';
  assert.ok(decodedNameQuery.includes('release:"Back\\\\In\\\\Black\\\\"'), `expected escaped trailing backslash in release, got ${decodedNameQuery}`);
  assert.ok(decodedNameQuery.includes('artist:"AC\\\\DC\\\\"'), `expected escaped trailing backslash in artist, got ${decodedNameQuery}`);

  // 3. Offline AcoustID gate must return BEFORE resolving track file path / invoking fpcalc
  online = false;
  const offlineAcoust = await port.lookupByAcoustIdSamples!([{ trackId: 't1', relativePath: '01.wav', durationSeconds: 200 }]);
  assert.deepEqual(offlineAcoust, []);
  assert.equal(resolveTrackCalls, 0, '离线时 AcoustID 不应解析路径或启动 fpcalc');
});
