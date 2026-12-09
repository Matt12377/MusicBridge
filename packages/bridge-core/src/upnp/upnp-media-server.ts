import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import type { AudioDspConfig } from '@music-bridge/contracts';
import type { AudioEngineProcess } from '../audio-engine/engine-process.js';
import type { Logger } from '../shared/logger.js';
import { findLocalLanIpv4ForPeer, isPrivateIpv4 } from './ssdp-discovery.js';

export interface UpnpStreamDescriptor {
  token: string;
  peerIp: string;
  mode: 'passthrough' | 'dsp-wav';
  sourceLoopbackUrl: string;
  formatHint: string;
  mimeType: string;
  localFilePath?: string;
  ffmpegPath?: string;
  startPositionMs?: number;
  endPositionMs?: number;
  dspConfig?: AudioDspConfig;
  effectiveLevelingDb?: number;
  sourceTruePeakDb?: number | undefined;
  resolvedIrPath?: string | null;
  sessionId: string;
}

function normalizeRemoteIp(addr: string | undefined): string {
  if (!addr) return '';
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr;
}

/**
 * 安全受控的 UPnP LAN 媒体服务：
 * - 严格绑定具体私有 LAN IPv4（绝不监听 0.0.0.0）
 * - 严格校验对端 IP 白名单（仅放行目标网播设备如 Aurender N200）
 * - 单次随机令牌，会话结束立即撤销
 * - 真实 TCP 背压控制（PassThrough 满即 pause socket，零 OOM + 实时跟手调音）
 * - 连接级流 ID 隔离（防渲染器探测 GET 关闭误杀正式播放流）
 */
export class UpnpMediaServer {
  private httpServer: HttpServer | null = null;
  private boundLanIp: string | null = null;
  private boundHttpPort = 0;

  private lpcmIngressServer: NetServer | null = null;
  private lpcmIngressPort = 0;
  private readonly pendingLpcmStreams = new Map<string, { sessionId: string; stream: PassThrough }>();

  private readonly descriptors = new Map<string, UpnpStreamDescriptor>();

  constructor(
    private readonly engine: AudioEngineProcess,
    private readonly logger: Logger,
  ) {}

  async ensureListeningForPeer(peerIp: string): Promise<{ lanIp: string; httpPort: number; lpcmPort: number }> {
    const lanIp = peerIp === '127.0.0.1' ? '127.0.0.1' : findLocalLanIpv4ForPeer(peerIp);
    if (!lanIp || (lanIp !== '127.0.0.1' && !isPrivateIpv4(lanIp))) {
      throw new Error('无法找到与目标 UPnP 网播同网段的本机私有 IPv4 接口');
    }

    if (!this.lpcmIngressServer) {
      await this.startLpcmIngress();
    }

    if (this.httpServer && this.boundLanIp === lanIp && this.boundHttpPort > 0) {
      return { lanIp, httpPort: this.boundHttpPort, lpcmPort: this.lpcmIngressPort };
    }

    await this.closeHttp();
    const server = createHttpServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, lanIp, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('UPnP LAN 媒体监听端口获取失败');
    }
    this.httpServer = server;
    this.boundLanIp = lanIp;
    this.boundHttpPort = address.port;
    this.logger.info('upnp_media_server_started', { lanIp, port: this.boundHttpPort });
    return { lanIp, httpPort: this.boundHttpPort, lpcmPort: this.lpcmIngressPort };
  }

  private async startLpcmIngress(): Promise<void> {
    const netServer = createNetServer((socket) => this.handleLpcmSocket(socket));
    await new Promise<void>((resolve, reject) => {
      netServer.once('error', reject);
      netServer.listen(0, '127.0.0.1', () => {
        netServer.off('error', reject);
        resolve();
      });
    });
    const addr = netServer.address();
    if (!addr || typeof addr === 'string') {
      netServer.close();
      throw new Error('LPCM 内部回环端口启动失败');
    }
    this.lpcmIngressServer = netServer;
    this.lpcmIngressPort = addr.port;
  }

  private handleLpcmSocket(socket: Socket): void {
    let headerBuf = Buffer.alloc(0);
    let targetStream: PassThrough | null = null;
    let headerDone = false;

    const writeWithBackpressure = (buf: Buffer) => {
      if (!targetStream || targetStream.destroyed) {
        socket.destroy();
        return;
      }
      if (!targetStream.write(buf)) {
        // Real TCP backpressure: pause loopback TCP reads until HTTP renderer drains PassThrough!
        socket.pause();
        targetStream.once('drain', () => {
          if (!socket.destroyed) socket.resume();
        });
      }
    };

    const onData = (chunk: Buffer) => {
      if (headerDone) {
        writeWithBackpressure(chunk);
        return;
      }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const nl = headerBuf.indexOf(0x0a);
      if (nl < 0) {
        if (headerBuf.length > 256) socket.destroy();
        return;
      }
      const line = headerBuf.subarray(0, nl).toString('utf8').trim();
      const rest = headerBuf.subarray(nl + 1);
      headerDone = true;
      const parts = line.split(' ');
      if (parts[0] !== 'MOUSA-LPCM-V1' || !parts[1]) {
        socket.destroy();
        return;
      }
      const streamId = parts[1];
      const entry = this.pendingLpcmStreams.get(streamId);
      targetStream = entry?.stream ?? null;
      if (!targetStream || targetStream.destroyed) {
        socket.destroy();
        return;
      }
      targetStream.once('close', () => {
        if (!socket.destroyed) socket.destroy();
      });
      if (rest.length > 0) writeWithBackpressure(rest);
    };

    socket.on('data', onData);
    socket.on('end', () => {
      targetStream?.end();
    });
    socket.on('error', () => {
      targetStream?.end();
    });
  }

  registerStream(input: Omit<UpnpStreamDescriptor, 'token'>): { token: string; publicUrl: string } {
    if (!this.boundLanIp || !this.boundHttpPort) {
      throw new Error('UPnP LAN 媒体服务未就绪');
    }
    const token = randomBytes(24).toString('hex');
    const ext = input.mode === 'dsp-wav' ? 'wav' : (input.formatHint.replace(/[^a-z0-9]/giu, '').toLowerCase() || 'flac');
    this.descriptors.set(token, { ...input, token });
    return {
      token,
      publicUrl: `http://${this.boundLanIp}:${this.boundHttpPort}/upnp-stream/${token}.${ext}`,
    };
  }

  revokeStream(token: string): void {
    const desc = this.descriptors.get(token);
    this.descriptors.delete(token);
    if (desc) {
      for (const [streamId, entry] of [...this.pendingLpcmStreams.entries()]) {
        if (entry.sessionId === desc.sessionId) {
          entry.stream.end();
          this.pendingLpcmStreams.delete(streamId);
        }
      }
    }
  }

  revokeAll(): void {
    for (const token of [...this.descriptors.keys()]) {
      this.revokeStream(token);
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
    const urlPath = req.url ?? '';
    const match = urlPath.match(/^\/upnp-stream\/([a-f0-9]{48})\.[a-z0-9]{1,8}$/u);
    if (!match?.[1] || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404);
      res.end();
      return;
    }

    const descriptor = this.descriptors.get(match[1]);
    if (!descriptor) {
      res.writeHead(404);
      res.end();
      return;
    }

    if (remoteIp !== descriptor.peerIp) {
      this.logger.warn('upnp_media_peer_rejected', { remoteIp, expected: descriptor.peerIp });
      res.writeHead(403);
      res.end();
      return;
    }

    if (descriptor.mode === 'passthrough') {
      await this.proxyPassthrough(descriptor, req, res);
      return;
    }

    // DSP WAV live streaming mode
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'transferMode.dlna.org': 'Streaming',
        'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    // Per-connection unique streamId prevents a probe GET closing from deleting a subsequent playback stream!
    const lpcmStreamId = `${descriptor.sessionId}-${randomBytes(4).toString('hex')}`;
    const pt = new PassThrough({ highWaterMark: 128 * 1024 });
    this.pendingLpcmStreams.set(lpcmStreamId, { sessionId: descriptor.sessionId, stream: pt });

    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'transferMode.dlna.org': 'Streaming',
      'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
      'Cache-Control': 'no-store',
    });

    res.on('close', () => {
      pt.destroy();
      const cur = this.pendingLpcmStreams.get(lpcmStreamId);
      if (cur?.stream === pt) {
        this.pendingLpcmStreams.delete(lpcmStreamId);
      }
    });

    pt.pipe(res);

    const started = await this.engine.play({
      sessionId: descriptor.sessionId,
      mediaUrl: descriptor.sourceLoopbackUrl,
      formatHint: descriptor.formatHint,
      ...(descriptor.localFilePath ? { localFilePath: descriptor.localFilePath } : {}),
      ...(descriptor.ffmpegPath ? { ffmpegPath: descriptor.ffmpegPath } : {}),
      ...(descriptor.startPositionMs !== undefined ? { startPositionMs: descriptor.startPositionMs } : {}),
      ...(descriptor.endPositionMs !== undefined ? { endPositionMs: descriptor.endPositionMs } : {}),
      outputMode: 'lpcm-stream',
      lpcmPort: this.lpcmIngressPort,
      lpcmStreamId,
      dsp: descriptor.dspConfig!,
      effectiveLevelingDb: descriptor.effectiveLevelingDb ?? 0,
      ...(descriptor.sourceTruePeakDb !== undefined ? { sourceTruePeakDb: descriptor.sourceTruePeakDb } : {}),
      resolvedIrPath: descriptor.resolvedIrPath ?? null,
    });
    if (!started) {
      pt.end();
      const cur = this.pendingLpcmStreams.get(lpcmStreamId);
      if (cur?.stream === pt) {
        this.pendingLpcmStreams.delete(lpcmStreamId);
      }
    }
  }

  private async proxyPassthrough(
    descriptor: UpnpStreamDescriptor,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    try {
      const headers: Record<string, string> = {};
      if (typeof req.headers.range === 'string') headers.Range = req.headers.range;
      const upstream = await fetch(descriptor.sourceLoopbackUrl, {
        method: req.method ?? 'GET',
        redirect: 'error',
        headers,
        signal: controller.signal,
      });
      const upstreamType = upstream.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      const effectiveContentType =
        upstreamType && upstreamType !== 'application/octet-stream' && upstreamType !== 'binary/octet-stream'
          ? upstream.headers.get('content-type')!
          : descriptor.mimeType;

      const outHeaders: Record<string, string> = {
        'Content-Type': effectiveContentType,
        'transferMode.dlna.org': 'Streaming',
        'contentFeatures.dlna.org': 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
        'Accept-Ranges': upstream.headers.get('accept-ranges') ?? 'bytes',
        'Cache-Control': 'no-store',
      };
      const len = upstream.headers.get('content-length');
      if (len) outHeaders['Content-Length'] = len;
      const range = upstream.headers.get('content-range');
      if (range) outHeaders['Content-Range'] = range;

      res.writeHead(upstream.status, outHeaders);
      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }
      const reader = upstream.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(value)) {
            await new Promise<void>((r) => res.once('drain', r));
          }
        }
      } finally {
        reader.releaseLock();
      }
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    }
  }

  private async closeHttp(): Promise<void> {
    if (!this.httpServer) return;
    const srv = this.httpServer;
    this.httpServer = null;
    this.boundLanIp = null;
    this.boundHttpPort = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  async shutdown(): Promise<void> {
    this.revokeAll();
    await this.closeHttp();
    if (this.lpcmIngressServer) {
      const srv = this.lpcmIngressServer;
      this.lpcmIngressServer = null;
      this.lpcmIngressPort = 0;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}
