import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, statSync, type ReadStream } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { MobileOneOriginalFormat } from '@music-bridge/contracts';
import type { OneDeviceScope, OneTempUploadRecord } from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';

const MIME_BY_FORMAT: Record<MobileOneOriginalFormat, string> = {
  flac: 'audio/flac',
  wav: 'audio/wav',
  alac: 'audio/mp4',
  aiff: 'audio/aiff',
  mp3: 'audio/mpeg',
};

interface ActiveTempStreamGrant {
  readonly token: string;
  readonly datasetId: string;
  readonly memberId: string;
  readonly deviceId: string;
  readonly deviceEpoch: number;
  readonly uploadId: string;
  readonly filePath: string;
  readonly byteSize: number;
  readonly contentType: string;
  readonly sha256: string;
  readonly expiresAtMs: number;
  readonly assertValid?: () => boolean;
  revokedReason: 'stopped' | 'expired' | 'revoked' | 'member_changed' | null;
  readonly sockets: Set<Socket>;
  readonly streams: Set<ReadStream>;
  expiryTimer: ReturnType<typeof setTimeout> | null;
}

export interface IssuedTempRelayStream {
  readonly token: string;
  readonly url: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly expiresAtMs: number;
}

function parseSingleByteRange(
  header: string,
  totalSize: number,
): { ok: true; start: number; end: number } | { ok: false } {
  const m = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!m) return { ok: false };
  const rawStart = m[1]!;
  const rawEnd = m[2]!;
  if (!rawStart && !rawEnd) return { ok: false };
  if (totalSize <= 0) return { ok: false };

  if (!rawStart) {
    // Suffix range: bytes=-N
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    const start = Math.max(0, totalSize - suffix);
    return { ok: true, start, end: totalSize - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { ok: false };
  if (!rawEnd) {
    return { ok: true, start, end: totalSize - 1 };
  }
  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) return { ok: false };
  return { ok: true, start, end: Math.min(end, totalSize - 1) };
}

function normalizeRemoteIp(addr: string | undefined): string {
  if (!addr) return '';
  const trimmed = addr.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

export function isLoopbackIp(ip: string): boolean {
  const norm = normalizeRemoteIp(ip);
  return norm === '127.0.0.1' || norm === '::1';
}

/**
 * Strictly validates that a bind host is either loopback (`127.0.0.1`) or an explicit RFC 1918
 * private LAN IPv4 address (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`).
 * NEVER permits `0.0.0.0`, `::`, link-local, or public IP addresses.
 */
export function isPrivateOrLoopbackIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host.trim());
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 127 && b === 0 && c === 0 && d === 1) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Ephemeral, Range-capable local HTTP source strictly for Mousa One `tempUploadId` relay playback.
 *
 * Security & lifecycle invariants:
 * - Lazy start strictly on loopback (`127.0.0.1`) or an explicit RFC 1918 private LAN IPv4 (NEVER `0.0.0.0`).
 * - Enforces peer IP verification: loopback-bound listeners accept loopback only; private-LAN-bound
 *   listeners require an explicit `allowedPeerIps` allowlist (fail-closed `403` for unauthorized peers).
 * - Every grant is scoped to `(datasetId, memberId, deviceId, deviceEpoch, uploadId, expiresAtMs)`.
 * - Immediately tears down tokens and destroys active sockets on:
 *   1) playback stop / pause / return_to_headphones / track switch (`releaseToken` / `releaseAll`);
 *   2) TTL expiry (`expiresAtMs`);
 *   3) device revocation (`invalidateDevice`);
 *   4) member transfer / unbind (`invalidateMemberChange` + live `assertValid()` on request & stream chunks).
 */
export class OneTempRelaySourceServer {
  private readonly host: string;
  private readonly port: number;
  private readonly allowedPeerIps: readonly string[] | (() => readonly string[]) | undefined;
  private readonly onExpiredCallback: ((uploadId: string, scope: OneDeviceScope) => void) | undefined;
  private server: Server | null = null;
  private listeningPort = 0;
  private closed = false;
  private readonly grants = new Map<string, ActiveTempStreamGrant>();

  constructor(options?: {
    host?: string;
    port?: number;
    allowedPeerIps?: readonly string[] | (() => readonly string[]);
    onExpired?: (uploadId: string, scope: OneDeviceScope) => void;
  }) {
    const requestedHost = (options?.host ?? '127.0.0.1').trim();
    if (!isPrivateOrLoopbackIpv4(requestedHost)) {
      throw new Error(`OneTempRelaySourceServer 仅允许绑定 127.0.0.1 或明确的私有 LAN IPv4，已拒绝非法绑定地址：${requestedHost}`);
    }
    this.host = requestedHost;
    this.port = options?.port ?? 0;
    this.allowedPeerIps = options?.allowedPeerIps;
    this.onExpiredCallback = options?.onExpired;
  }

  get boundHost(): string {
    return this.host;
  }

  get boundPort(): number {
    return this.listeningPort;
  }

  private isPeerAllowed(remoteAddress: string | undefined): boolean {
    const peer = normalizeRemoteIp(remoteAddress);
    if (!peer) return false;
    if (this.allowedPeerIps !== undefined) {
      const list = typeof this.allowedPeerIps === 'function' ? this.allowedPeerIps() : this.allowedPeerIps;
      for (const raw of list) {
        if (normalizeRemoteIp(raw) === peer) return true;
      }
      return false;
    }
    // Default fail-closed rule: loopback listener accepts loopback only; LAN listener with no allowlist rejects all.
    return this.host === '127.0.0.1' && isLoopbackIp(peer);
  }

  private async ensureListening(): Promise<number> {
    if (this.closed) throw new Error('OneTempRelaySourceServer 已关闭。');
    if (this.server && this.listeningPort > 0) return this.listeningPort;
    const srv = createServer((req, res) => this.handleRequest(req, res));
    this.server = srv;
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.port, this.host, () => {
        srv.removeListener('error', reject);
        const addr = srv.address();
        this.listeningPort = typeof addr === 'object' && addr ? addr.port : this.port;
        resolve();
      });
    });
    return this.listeningPort;
  }

  async issueStream(input: {
    scope: OneDeviceScope;
    upload: OneTempUploadRecord;
    assertValid?: () => boolean;
    nowMs?: number;
  }): Promise<IssuedTempRelayStream> {
    const now = input.nowMs ?? Date.now();
    if (input.upload.expiresAtMs <= now) {
      throw new Error('临时接力上传文件已过期。');
    }
    if (!existsSync(input.upload.filePath)) {
      throw new Error('临时接力上传文件不存在。');
    }
    const st = statSync(input.upload.filePath);
    if (!st.isFile() || st.size !== input.upload.byteSize) {
      throw new Error('临时接力上传文件字节校验异常。');
    }

    const boundPort = await this.ensureListening();
    const token = randomBytes(24).toString('hex');
    const contentType = MIME_BY_FORMAT[input.upload.container] ?? 'application/octet-stream';

    const grant: ActiveTempStreamGrant = {
      token,
      datasetId: input.scope.datasetId,
      memberId: input.scope.memberId,
      deviceId: input.scope.deviceId,
      deviceEpoch: input.scope.deviceEpoch,
      uploadId: input.upload.uploadId,
      filePath: input.upload.filePath,
      byteSize: input.upload.byteSize,
      contentType,
      sha256: input.upload.sha256,
      expiresAtMs: input.upload.expiresAtMs,
      ...(input.assertValid ? { assertValid: input.assertValid } : {}),
      revokedReason: null,
      sockets: new Set(),
      streams: new Set(),
      expiryTimer: null,
    };

    const ttlDelay = Math.max(1, grant.expiresAtMs - now);
    grant.expiryTimer = setTimeout(() => {
      this.teardownGrant(token, 'expired');
      this.onExpiredCallback?.(grant.uploadId, {
        datasetId: grant.datasetId,
        memberId: grant.memberId,
        deviceId: grant.deviceId,
        deviceEpoch: grant.deviceEpoch,
      });
    }, ttlDelay);
    grant.expiryTimer.unref?.();

    this.grants.set(token, grant);
    return {
      token,
      url: `http://${this.host}:${boundPort}/one-temp/${token}`,
      contentType,
      byteSize: grant.byteSize,
      sha256: grant.sha256,
      expiresAtMs: grant.expiresAtMs,
    };
  }

  releaseToken(token: string): boolean {
    return this.teardownGrant(token, 'stopped');
  }

  releaseUpload(uploadId: string): number {
    let count = 0;
    for (const [token, grant] of [...this.grants.entries()]) {
      if (grant.uploadId === uploadId) {
        if (this.teardownGrant(token, 'stopped')) count += 1;
      }
    }
    return count;
  }

  releaseAllActive(): number {
    let count = 0;
    for (const token of [...this.grants.keys()]) {
      if (this.teardownGrant(token, 'stopped')) count += 1;
    }
    return count;
  }

  invalidateDevice(datasetId: string, deviceId: string, maxEpoch = Number.MAX_SAFE_INTEGER): number {
    let count = 0;
    for (const [token, grant] of [...this.grants.entries()]) {
      if (grant.datasetId === datasetId && grant.deviceId === deviceId && grant.deviceEpoch <= maxEpoch) {
        if (this.teardownGrant(token, 'revoked')) count += 1;
      }
    }
    return count;
  }

  invalidateMemberChange(datasetId: string, deviceId: string, deviceEpoch: number): number {
    let count = 0;
    for (const [token, grant] of [...this.grants.entries()]) {
      if (grant.datasetId === datasetId && grant.deviceId === deviceId && grant.deviceEpoch === deviceEpoch) {
        if (this.teardownGrant(token, 'member_changed')) count += 1;
      }
    }
    return count;
  }

  activeGrantCount(): number {
    return this.grants.size;
  }

  isTokenActive(token: string, nowMs = Date.now()): boolean {
    const grant = this.grants.get(token);
    if (!grant || grant.revokedReason !== null) return false;
    if (nowMs >= grant.expiresAtMs) {
      this.teardownGrant(token, 'expired');
      return false;
    }
    if (grant.assertValid && !grant.assertValid()) {
      this.teardownGrant(token, 'member_changed');
      return false;
    }
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.releaseAllActive();
    const srv = this.server;
    this.server = null;
    this.listeningPort = 0;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private teardownGrant(token: string, reason: NonNullable<ActiveTempStreamGrant['revokedReason']>): boolean {
    const grant = this.grants.get(token);
    if (!grant) return false;
    grant.revokedReason = reason;
    this.grants.delete(token);
    if (grant.expiryTimer) {
      clearTimeout(grant.expiryTimer);
      grant.expiryTimer = null;
    }
    for (const stream of grant.streams) {
      try { stream.destroy(); } catch { /* ignore */ }
    }
    grant.streams.clear();
    for (const socket of grant.sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    grant.sockets.clear();
    return true;
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!this.isPeerAllowed(req.socket.remoteAddress)) {
      res.writeHead(403, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Cache-Control': 'no-store', Allow: 'GET, HEAD' });
      res.end();
      return;
    }

    const match = /^\/one-temp\/([a-f0-9]{48})$/u.exec((req.url ?? '').split('?')[0] ?? '');
    if (!match) {
      res.writeHead(404, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    const token = match[1]!;
    const grant = this.grants.get(token);
    if (!grant) {
      res.writeHead(410, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    // Re-verify TTL, live device/member binding, and underlying temp file BEFORE sending any bytes
    if (Date.now() >= grant.expiresAtMs) {
      this.teardownGrant(token, 'expired');
      res.writeHead(410, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (grant.assertValid) {
      let ok = false;
      try { ok = grant.assertValid(); } catch { ok = false; }
      if (!ok) {
        this.teardownGrant(token, 'member_changed');
        res.writeHead(403, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
    }
    if (!existsSync(grant.filePath)) {
      this.teardownGrant(token, 'stopped');
      res.writeHead(410, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    let start = 0;
    let end = grant.byteSize - 1;
    let status = 200;

    if (rangeHeader) {
      const parsed = parseSingleByteRange(rangeHeader, grant.byteSize);
      if (!parsed.ok) {
        res.writeHead(416, {
          'Content-Range': `bytes */${grant.byteSize}`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      start = parsed.start;
      end = parsed.end;
      status = 206;
    }

    const length = end - start + 1;
    const headers: Record<string, string> = {
      'Content-Type': grant.contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(length),
      ETag: `"sha256:${grant.sha256}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };
    if (status === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${grant.byteSize}`;
    }

    if (method === 'HEAD') {
      res.writeHead(status, headers);
      res.end();
      return;
    }

    const socket = req.socket;
    grant.sockets.add(socket);
    const rs = createReadStream(grant.filePath, { start, end, highWaterMark: 32 * 1024 });
    grant.streams.add(rs);

    const cleanup = () => {
      grant.streams.delete(rs);
      grant.sockets.delete(socket);
    };

    res.writeHead(status, headers);
    rs.on('data', (chunk: Buffer | string) => {
      // Mid-stream re-validation: immediately abort if expired, revoked, stopped, or member changed
      const expired = Date.now() >= grant.expiresAtMs;
      const bindingFailed = grant.assertValid ? !grant.assertValid() : false;
      if (grant.revokedReason !== null || expired || bindingFailed) {
        this.teardownGrant(token, expired ? 'expired' : bindingFailed ? 'member_changed' : grant.revokedReason!);
        return;
      }
      if (!res.write(chunk)) {
        rs.pause();
        res.once('drain', () => {
          if (grant.revokedReason === null) rs.resume();
        });
      }
    });
    rs.once('end', () => {
      cleanup();
      if (!res.writableEnded && !res.destroyed) res.end();
    });
    rs.once('error', () => {
      cleanup();
      if (!res.destroyed) res.destroy();
    });
    res.once('close', () => {
      cleanup();
      rs.destroy();
    });
  }
}
