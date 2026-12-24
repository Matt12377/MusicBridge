import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gunzipAsync = promisify(zlib.gunzip);
const inflateAsync = promisify(zlib.inflate);
const brotliDecompressAsync = promisify(zlib.brotliDecompress);

export interface SystemProxyConfig {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly exceptions: readonly string[];
  /** Explicit env var (HTTPS_PROXY/HTTP_PROXY) vs auto-detected macOS scutil --proxy. */
  readonly source: 'env' | 'macos-scutil';
}

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const SCUTIL_CACHE_TTL_MS = 60_000;
const HOST_PROXY_PREF_TTL_MS = 15 * 60_000;
const DEFAULT_DIRECT_FAILOVER_TIMEOUT_MS = 5_000;

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local')) return true;
  const ipVer = net.isIP(lower);
  if (ipVer === 6) {
    if (lower === '::1' || lower === '::' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrLoopbackHost(lower.slice('::ffff:'.length));
    }
    return false;
  }
  if (ipVer === 4) {
    const parts = lower.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts as [number, number, number, number];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
    return false;
  }
  return false;
}

function ipToUint32(ip: string): number | null {
  if (net.isIP(ip) !== 4) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return null;
  return (((parts[0]! << 24) >>> 0) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

export function shouldBypassProxy(hostname: string, exceptions: readonly string[]): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '');
  if (!lower || isPrivateOrLoopbackHost(lower)) return true;
  const targetIpv4 = ipToUint32(lower);

  for (const rawRule of exceptions) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === '*') return true;
    if (rule === '<local>') {
      if (!lower.includes('.')) return true;
      continue;
    }
    if (rule.includes('/') && targetIpv4 !== null) {
      const [cidrHost, prefixStr] = rule.split('/', 2);
      const prefix = Number(prefixStr);
      const cidrIp = cidrHost ? ipToUint32(cidrHost) : null;
      if (cidrIp !== null && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
        if ((targetIpv4 & mask) === (cidrIp & mask)) return true;
      }
      continue;
    }
    const cleanRule = rule.replace(/^\*\./u, '.');
    if (cleanRule.startsWith('.')) {
      if (lower === cleanRule.slice(1) || lower.endsWith(cleanRule)) return true;
    } else if (lower === cleanRule || lower.endsWith(`.${cleanRule}`)) {
      return true;
    }
  }
  return false;
}

function normalizeProxyUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname) return undefined;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function parseScutilProxyOutput(stdout: string): SystemProxyConfig | null {
  const getVal = (key: string): string | undefined => {
    const re = new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, 'mu');
    return re.exec(stdout)?.[1]?.trim();
  };

  const httpEnabled = getVal('HTTPEnable') === '1';
  const httpHost = getVal('HTTPProxy');
  const httpPort = getVal('HTTPPort');
  const httpsEnabled = getVal('HTTPSEnable') === '1';
  const httpsHost = getVal('HTTPSProxy');
  const httpsPort = getVal('HTTPSPort');

  const httpProxy =
    httpEnabled && httpHost && httpPort ? normalizeProxyUrl(`http://${httpHost}:${httpPort}`) : undefined;
  const httpsProxy =
    httpsEnabled && httpsHost && httpsPort ? normalizeProxyUrl(`http://${httpsHost}:${httpsPort}`) : httpProxy;

  if (!httpProxy && !httpsProxy) return null;

  const exceptions: string[] = [];
  const exBlock = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/u.exec(stdout)?.[1];
  if (exBlock) {
    for (const line of exBlock.split(/\r?\n/u)) {
      const m = /^\s*\d+\s*:\s*(.+?)\s*$/u.exec(line);
      if (m?.[1]) exceptions.push(m[1].trim());
    }
  }

  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    exceptions,
    source: 'macos-scutil',
  };
}

function readEnvProxyConfig(env: NodeJS.ProcessEnv = process.env): SystemProxyConfig | null {
  const httpsProxy = normalizeProxyUrl(env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy);
  const httpProxy = normalizeProxyUrl(env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy);
  if (!httpsProxy && !httpProxy) return null;
  const rawNoProxy = env.NO_PROXY ?? env.no_proxy ?? '';
  const exceptions = rawNoProxy
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    exceptions,
    source: 'env',
  };
}

function readMacOsScutilProxy(): Promise<SystemProxyConfig | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 1500, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err || !stdout) {
        resolve(null);
        return;
      }
      resolve(parseScutilProxyOutput(stdout));
    });
  });
}

function normalizeHeadersRecord(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  const h = new Headers(initHeaders);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function serializeRequestBody(body: BodyInit | null | undefined, headers: Record<string, string>): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) {
    const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
    if (!hasCt) headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    return Buffer.from(body.toString(), 'utf8');
  }
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  throw new Error('Unsupported request body type for proxy fetch');
}

async function decodeResponseBuffer(raw: Buffer, encodingHeader: string | undefined): Promise<Buffer> {
  const enc = (encodingHeader ?? '').trim().toLowerCase();
  if (!enc || enc === 'identity') return raw;
  const opts = { maxOutputLength: MAX_RESPONSE_BYTES };
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return await gunzipAsync(raw, opts);
    if (enc === 'deflate') return await inflateAsync(raw, opts);
    if (enc === 'br') return await brotliDecompressAsync(raw, opts);
    return raw;
  } catch (err) {
    if (err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error('Proxy response exceeded maximum allowed decompressed size');
    }
    throw err;
  }
}

function collectIncomingResponse(
  res: http.IncomingMessage,
  signal?: AbortSignal,
): Promise<{ status: number; statusText: string; headers: Headers; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      res.destroy();
      reject(err);
    };

    const onAbort = () => fail(signal?.reason ?? new Error('aborted'));
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    res.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_RESPONSE_BYTES) {
        fail(new Error('Proxy response exceeded maximum allowed size'));
        return;
      }
      chunks.push(buf);
    });

    res.on('error', fail);
    res.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const combined = Buffer.concat(chunks);
      void decodeResponseBuffer(combined, headers.get('content-encoding') ?? undefined)
        .then((decoded) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new Error('aborted'));
            return;
          }
          if (headers.has('content-encoding')) {
            headers.delete('content-encoding');
            headers.delete('content-length');
          }
          resolve({
            status: res.statusCode ?? 502,
            statusText: res.statusMessage ?? '',
            headers,
            body: decoded,
          });
        })
        .catch(reject);
    });
  });
}

function sendSingleRequestViaHttpProxy(
  targetUrl: URL,
  proxyUrl: URL,
  method: string,
  headers: Record<string, string>,
  bodyBuf: Buffer | undefined,
  signal?: AbortSignal,
): Promise<{ status: number; statusText: string; headers: Headers; body: Buffer }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }

    const proxyHost = proxyUrl.hostname;
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
    const proxyAuth =
      proxyUrl.username || proxyUrl.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
        : undefined;

    const reqHeaders: Record<string, string> = {
      'accept-encoding': 'gzip, deflate, br',
      ...headers,
    };
    if (bodyBuf !== undefined) {
      reqHeaders['content-length'] = String(bodyBuf.length);
    }

    let settled = false;
    let connectReq: http.ClientRequest | undefined;
    let upstreamReq: http.ClientRequest | undefined;
    let tunnelSocket: net.Socket | tls.TLSSocket | undefined;

    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      connectReq?.destroy();
      upstreamReq?.destroy();
      tunnelSocket?.destroy();
      reject(err);
    };

    const finishOk = (val: { status: number; statusText: string; headers: Headers; body: Buffer }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const onAbort = () => finishErr(signal?.reason ?? new Error('aborted'));
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    if (targetUrl.protocol === 'http:') {
      const proxyHttpHeaders: Record<string, string> = {
        ...reqHeaders,
        host: targetUrl.host,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      };
      const transport = proxyUrl.protocol === 'https:' ? https : http;
      upstreamReq = transport.request(
        {
          host: proxyHost,
          port: proxyPort,
          method,
          path: targetUrl.toString(),
          headers: proxyHttpHeaders,
        },
        (res) => {
          collectIncomingResponse(res, signal).then(finishOk, finishErr);
        },
      );
      upstreamReq.on('error', finishErr);
      if (bodyBuf !== undefined) upstreamReq.write(bodyBuf);
      upstreamReq.end();
      return;
    }

    // HTTPS target via HTTP CONNECT tunnel + full TLS verification
    const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
    const authority = `${targetUrl.hostname}:${targetPort}`;
    const connectHeaders: Record<string, string> = {
      Host: authority,
      ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
    };
    const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
    connectReq = proxyTransport.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
    });

    connectReq.on('connect', (res, socket) => {
      tunnelSocket = socket;
      if (signal?.aborted) {
        finishErr(signal.reason ?? new Error('aborted'));
        return;
      }
      if (res.statusCode !== 200) {
        const err = new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? 0}`);
        (err as NodeJS.ErrnoException).code = 'EPROXYCONNECT';
        finishErr(err);
        return;
      }

      const tlsSocket = tls.connect({
        socket,
        servername: targetUrl.hostname,
        rejectUnauthorized: true,
      });
      tunnelSocket = tlsSocket;
      tlsSocket.on('error', finishErr);

      upstreamReq = https.request(
        {
          host: targetUrl.hostname,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: {
            host: targetUrl.host,
            connection: 'close',
            ...reqHeaders,
          },
          createConnection: () => tlsSocket,
          agent: false,
        },
        (upstreamRes) => {
          collectIncomingResponse(upstreamRes, signal).then(finishOk, finishErr);
        },
      );
      upstreamReq.on('error', finishErr);
      if (bodyBuf !== undefined) upstreamReq.write(bodyBuf);
      upstreamReq.end();
    });

    connectReq.on('error', finishErr);
    connectReq.end();
  });
}

export async function fetchViaHttpProxy(
  targetUrlInput: string | URL,
  proxyUrlInput: string,
  init: RequestInit = {},
): Promise<Response> {
  const proxyUrl = new URL(proxyUrlInput);
  let currentUrl = typeof targetUrlInput === 'string' ? new URL(targetUrlInput) : new URL(targetUrlInput.toString());
  let method = (init.method ?? 'GET').toUpperCase();
  const baseHeaders = normalizeHeadersRecord(init.headers);
  let bodyBuf = serializeRequestBody(init.body, baseHeaders);
  const redirectMode = init.redirect ?? 'follow';
  const signal = init.signal ?? undefined;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      throw new Error(`Unsupported target protocol: ${currentUrl.protocol}`);
    }
    const res = await sendSingleRequestViaHttpProxy(currentUrl, proxyUrl, method, baseHeaders, bodyBuf, signal);
    const isRedirect = res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308;
    if (!isRedirect || redirectMode === 'manual') {
      const responseBody = res.status === 204 || res.status === 304 ? null : new Uint8Array(res.body);
      return new Response(responseBody, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
    if (redirectMode === 'error') {
      throw new TypeError('Redirect mode is set to error');
    }
    const loc = res.headers.get('location');
    if (!loc || hop === MAX_REDIRECTS) {
      const responseBody = new Uint8Array(res.body);
      return new Response(responseBody, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    }
    const nextUrl = new URL(loc, currentUrl);
    if ((nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') || isPrivateOrLoopbackHost(nextUrl.hostname)) {
      throw new Error('Blocked unsafe proxy redirect target');
    }
    const isCrossOrigin = nextUrl.origin !== currentUrl.origin;
    if (isCrossOrigin) {
      for (const k of Object.keys(baseHeaders)) {
        const lk = k.toLowerCase();
        if (lk === 'authorization' || lk === 'cookie' || lk === 'proxy-authorization') delete baseHeaders[k];
      }
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      bodyBuf = undefined;
      for (const k of Object.keys(baseHeaders)) {
        const lk = k.toLowerCase();
        if (lk === 'content-type' || lk === 'content-length') delete baseHeaders[k];
      }
    } else if (isCrossOrigin && bodyBuf !== undefined) {
      throw new Error('Blocked cross-origin proxy redirect with request body');
    }
    currentUrl = nextUrl;
  }

  throw new Error('Exceeded maximum proxy redirects');
}

export interface ProxyAwareFetchOptions {
  readonly directFetch?: typeof fetch;
  readonly resolveProxy?: () => Promise<SystemProxyConfig | null>;
  readonly directFailoverTimeoutMs?: number;
}

function isProxyRefusedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH';
}

/**
 * 代理感知外部元数据 fetch：
 * 1. 回环地址、内网/Tailscale IP、`.local` 及 `NO_PROXY`/`ExceptionsList` 永不走代理；
 * 2. 若显式配置 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量则直接经代理请求；
 * 3. macOS 上自动发现 `scutil --proxy`（如 Clash Verge 127.0.0.1:7897）时，采取「直连优先、网络失败自动切代理并按域名缓存 15 分钟」策略，
 *    既避免共享代理出口 IP 触发 MusicBrainz 全局限流，又能在海外源直连受阻时自动无缝走系统代理恢复。
 */
export function createProxyAwareFetch(options: ProxyAwareFetchOptions = {}): typeof fetch {
  const directFetch = options.directFetch ?? fetch;
  const directFailoverTimeoutMs = options.directFailoverTimeoutMs ?? DEFAULT_DIRECT_FAILOVER_TIMEOUT_MS;
  let scutilCache: { expiresAt: number; value: SystemProxyConfig | null } | null = null;
  const preferProxyUntilByHost = new Map<string, number>();

  async function getProxyConfig(): Promise<SystemProxyConfig | null> {
    if (options.resolveProxy) return options.resolveProxy();
    const envCfg = readEnvProxyConfig();
    if (envCfg) return envCfg;
    const now = Date.now();
    if (scutilCache && now < scutilCache.expiresAt) return scutilCache.value;
    const detected = await readMacOsScutilProxy();
    scutilCache = { expiresAt: now + SCUTIL_CACHE_TTL_MS, value: detected };
    return detected;
  }

  function pickProxyForTarget(cfg: SystemProxyConfig, targetUrl: URL): string | undefined {
    if (shouldBypassProxy(targetUrl.hostname, cfg.exceptions)) return undefined;
    return targetUrl.protocol === 'https:' ? cfg.httpsProxy ?? cfg.httpProxy : cfg.httpProxy;
  }

  return async function proxyAwareFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new Error('aborted');
    }
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let targetUrl: URL;
    try {
      targetUrl = new URL(rawUrl);
    } catch {
      return directFetch(input, init);
    }
    if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
      return directFetch(input, init);
    }
    if (isPrivateOrLoopbackHost(targetUrl.hostname)) {
      return directFetch(input, init);
    }

    const proxyCfg = await getProxyConfig();
    const proxyUrl = proxyCfg ? pickProxyForTarget(proxyCfg, targetUrl) : undefined;
    if (!proxyCfg || !proxyUrl) {
      return directFetch(input, init);
    }

    const callerSignal = init?.signal ?? undefined;
    const hostKey = targetUrl.hostname.toLowerCase();
    const now = Date.now();
    const hostPrefersProxy = proxyCfg.source === 'env' || (preferProxyUntilByHost.get(hostKey) ?? 0) > now;

    if (hostPrefersProxy) {
      try {
        return await fetchViaHttpProxy(targetUrl, proxyUrl, init);
      } catch (err) {
        if (callerSignal?.aborted) throw err;
        if (isProxyRefusedError(err)) {
          preferProxyUntilByHost.delete(hostKey);
          scutilCache = null;
          return directFetch(input, init);
        }
        throw err;
      }
    }

    // macOS 自动系统代理模式：直连优先（超时短探测），若直连发生网络错误或超时则立刻通过系统代理重试并缓存该域名
    const probeTimeout = directFailoverTimeoutMs > 0 ? AbortSignal.timeout(directFailoverTimeoutMs) : undefined;
    const directSignal =
      callerSignal && probeTimeout
        ? AbortSignal.any([callerSignal, probeTimeout])
        : callerSignal ?? probeTimeout;

    try {
      return await directFetch(input, { ...(init ?? {}), ...(directSignal ? { signal: directSignal } : {}) });
    } catch (directErr) {
      if (callerSignal?.aborted) throw directErr;
      try {
        const res = await fetchViaHttpProxy(targetUrl, proxyUrl, init);
        preferProxyUntilByHost.set(hostKey, Date.now() + HOST_PROXY_PREF_TTL_MS);
        return res;
      } catch (proxyErr) {
        if (isProxyRefusedError(proxyErr)) {
          scutilCache = null;
        }
        throw directErr;
      }
    }
  };
}

export const defaultProxyAwareFetch: typeof fetch = createProxyAwareFetch();
