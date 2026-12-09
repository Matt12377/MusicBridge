import { createHash, randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type {
  AcousticsStopGrade,
  AcousticsTransportObservation,
  AcousticsTransportRequestObservation,
} from '@music-bridge/contracts';
import { ACOUSTICS_CONTRACT_VERSION } from '@music-bridge/contracts';

interface RegisteredMeasurementResource {
  resourceId: string;
  token: string;
  bytes: Buffer;
  sha256: string;
  declaredFrames: number;
  allowedClientIp: string | null;
  expiresAtMs: number;
  revoked: boolean;
  requests: AcousticsTransportRequestObservation[];
  commandSentMonoMs: number | null;
  deviceAckMonoMs: number | null;
  firstSoundMonoMs: number | null;
  stopCommandMonoMs: number | null;
  stopAckMonoMs: number | null;
  lastSoundMonoMs: number | null;
  replayedAfterStop: boolean;
  firmware: string | null;
  networkNote: string;
}

function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) return raw.slice(7);
  return raw;
}

/**
 * Mousa 7.0 §7.3 & N01: Finite-length, immutable measurement resource HTTP server for Aurender N200.
 * - Serves ONLY a single registered finite WAV buffer bound to resourceId + unguessable token + client IP.
 * - Handles HEAD, full GET, single-segment Range, duplicate GET returning bit-identical bytes.
 * - NEVER triggers a new sweep or resets capture on read; revoked/expired resources immediately return 410.
 */
export class AcousticsMeasurementResourceServer {
  private server: Server | null = null;
  private boundHost = '127.0.0.1';
  private boundPort = 0;
  private readonly resources = new Map<string, RegisteredMeasurementResource>();
  private readonly monoStartNs = process.hrtime.bigint();

  private nowMonoMs(): number {
    return Number(process.hrtime.bigint() - this.monoStartNs) / 1e6;
  }

  async start(host = '127.0.0.1', port = 0): Promise<{ host: string; port: number }> {
    if (this.server) return { host: this.boundHost, port: this.boundPort };
    this.boundHost = host;
    const server = http.createServer((req, res) => this.handleRequest(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
    this.server = server;
    return { host: this.boundHost, port: this.boundPort };
  }

  async stop(): Promise<void> {
    this.revokeAll();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  registerResource(params: {
    resourceId: string;
    wavBytes: Buffer;
    declaredFrames: number;
    allowedClientIp?: string | null;
    ttlMs?: number;
    firmware?: string | null;
    networkNote?: string;
  }): { url: string; sha256: string; resourceId: string; byteLength: number } {
    const token = randomBytes(16).toString('hex');
    const sha256 = createHash('sha256').update(params.wavBytes).digest('hex');
    const entry: RegisteredMeasurementResource = {
      resourceId: params.resourceId,
      token,
      bytes: Buffer.from(params.wavBytes), // Immutable copy
      sha256,
      declaredFrames: params.declaredFrames,
      allowedClientIp: params.allowedClientIp ?? null,
      expiresAtMs: Date.now() + Math.max(5_000, params.ttlMs ?? 120_000),
      revoked: false,
      requests: [],
      commandSentMonoMs: null,
      deviceAckMonoMs: null,
      firstSoundMonoMs: null,
      stopCommandMonoMs: null,
      stopAckMonoMs: null,
      lastSoundMonoMs: null,
      replayedAfterStop: false,
      firmware: params.firmware ?? null,
      networkNote: params.networkNote ?? '',
    };
    this.resources.set(params.resourceId, entry);
    const url = `http://${this.boundHost}:${this.boundPort}/acoustics/resource/${encodeURIComponent(params.resourceId)}/${token}.wav`;
    return { url, sha256, resourceId: params.resourceId, byteLength: entry.bytes.byteLength };
  }

  revokeResource(resourceId: string): void {
    const res = this.resources.get(resourceId);
    if (res) {
      res.revoked = true;
      res.stopCommandMonoMs ??= this.nowMonoMs();
    }
  }

  revokeAll(): void {
    const now = this.nowMonoMs();
    for (const res of this.resources.values()) {
      res.revoked = true;
      res.stopCommandMonoMs ??= now;
    }
  }

  getObservation(resourceId: string, stopGrade: AcousticsStopGrade = 'within_target_2s'): AcousticsTransportObservation | null {
    const res = this.resources.get(resourceId);
    if (!res) return null;
    return {
      contractVersion: ACOUSTICS_CONTRACT_VERSION,
      observationId: `obs-${resourceId}`,
      resourceId: res.resourceId,
      declaredFrames: res.declaredFrames,
      declaredBytes: res.bytes.byteLength,
      firmware: res.firmware,
      networkNote: res.networkNote,
      requests: [...res.requests],
      commandSentMonoMs: res.commandSentMonoMs,
      deviceAckMonoMs: res.deviceAckMonoMs,
      firstSoundMonoMs: res.firstSoundMonoMs,
      stopCommandMonoMs: res.stopCommandMonoMs,
      stopAckMonoMs: res.stopAckMonoMs,
      lastSoundMonoMs: res.lastSoundMonoMs,
      replayedAfterStop: res.replayedAfterStop,
      stopGrade,
    };
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const methodRaw = (req.method ?? 'OTHER').toUpperCase();
    const method: 'HEAD' | 'GET' | 'OTHER' = methodRaw === 'HEAD' || methodRaw === 'GET' ? methodRaw : 'OTHER';
    if (method === 'OTHER') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    const reqUrl = req.url ?? '';
    const match = /^\/acoustics\/resource\/([^/?#]+)\/([a-f0-9]{32})\.wav$/u.exec(reqUrl);
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    const resourceId = decodeURIComponent(match[1]!);
    const token = match[2]!;
    const entry = this.resources.get(resourceId);
    if (!entry || entry.token !== token) {
      res.writeHead(404).end();
      return;
    }

    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
    if (entry.allowedClientIp && remoteIp !== entry.allowedClientIp) {
      entry.requests.push({
        method,
        rangeStart: null,
        rangeEnd: null,
        sentBytes: 0,
        statusCode: 403,
        timestampMonoMs: this.nowMonoMs(),
      });
      res.writeHead(403).end();
      return;
    }

    if (entry.revoked || Date.now() > entry.expiresAtMs) {
      entry.requests.push({
        method,
        rangeStart: null,
        rangeEnd: null,
        sentBytes: 0,
        statusCode: 410,
        timestampMonoMs: this.nowMonoMs(),
      });
      res.writeHead(410).end();
      return;
    }

    const totalLen = entry.bytes.byteLength;
    const rangeHeader = req.headers.range;
    let start = 0;
    let end = totalLen - 1;
    let statusCode = 200;

    if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
      // Strictly allow single-segment byte Range only (reject multi-range or invalid syntax!)
      const rangeMatch = /^bytes=(\d*)-(\d*)$/u.exec(rangeHeader.trim());
      if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2])) {
        entry.requests.push({
          method,
          rangeStart: null,
          rangeEnd: null,
          sentBytes: 0,
          statusCode: 400,
          timestampMonoMs: this.nowMonoMs(),
        });
        res.writeHead(400).end();
        return;
      }
      if (rangeMatch[1] && rangeMatch[2]) {
        start = Number.parseInt(rangeMatch[1], 10);
        end = Math.min(totalLen - 1, Number.parseInt(rangeMatch[2], 10));
      } else if (rangeMatch[1]) {
        start = Number.parseInt(rangeMatch[1], 10);
        end = totalLen - 1;
      } else {
        const suffix = Number.parseInt(rangeMatch[2]!, 10);
        start = Math.max(0, totalLen - suffix);
        end = totalLen - 1;
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalLen || end < start) {
        entry.requests.push({
          method,
          rangeStart: start,
          rangeEnd: end,
          sentBytes: 0,
          statusCode: 416,
          timestampMonoMs: this.nowMonoMs(),
        });
        res.writeHead(416, { 'Content-Range': `bytes */${totalLen}` }).end();
        return;
      }
      statusCode = 206;
    }

    const slice = entry.bytes.subarray(start, end + 1);
    const sentBytes = method === 'HEAD' ? 0 : slice.byteLength;
    entry.requests.push({
      method,
      rangeStart: statusCode === 206 ? start : 0,
      rangeEnd: statusCode === 206 ? end : totalLen - 1,
      sentBytes,
      statusCode,
      timestampMonoMs: this.nowMonoMs(),
    });

    const headers: Record<string, string | number> = {
      'Content-Type': 'audio/wav',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'Content-Length': slice.byteLength,
      ETag: `"${entry.sha256}"`,
    };
    if (statusCode === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${totalLen}`;
    }
    res.writeHead(statusCode, headers);
    if (method === 'HEAD') {
      res.end();
    } else {
      res.end(slice);
    }
  }
}
