import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  KaraokeAudioDeviceInfo,
  KaraokeTransportState,
  KaraokeVocalMixParams,
} from '@music-bridge/contracts';
import type { Logger } from '../shared/logger.js';

export interface NativeKaraokeAnalysis {
  ok: boolean;
  error: string | null;
  sampleRateHz: number;
  channels: number;
  durationMs: number;
  bpm: number;
  bpmConfidence: number;
  keyName: string;
  camelotKey: string;
  pitchClass: number;
  mode: string;
  keyConfidence: number;
  peakDbfs: number;
  rmsDbfs: number;
  dynamicRangeDb: number;
  waveformPeaks: number[];
}

export interface NativeRenderMixRequest {
  backingWavPath: string;
  guideWavPath?: string;
  vocalWavPath?: string;
  outputMixWavPath: string;
  outputVocalWetWavPath?: string;
  params: KaraokeVocalMixParams;
}

export interface NativeRenderMixResult {
  ok: boolean;
  error?: string;
  sampleRateHz: number;
  totalFrames: number;
  durationMs: number;
  peakDbfs: number;
  rmsDbfs: number;
  vocalPeakDbfs: number;
  limiterEngagedFrames: number;
}

export interface NativeSessionLoadRequest {
  outputDeviceUid: string;
  inputDeviceUid: string;
  inputChannelIndex: number;
  requestedSampleRateHz?: number;
  backingWavPath: string;
  guideWavPath?: string;
  vocalAuditionPath?: string;
  backingGain: number;
  guideGain: number;
  vocalGain: number;
  softwareMonitorEnabled: boolean;
  softwareMonitorGain?: number;
}

export interface NativeSessionTelemetryEvent {
  state: KaraokeTransportState;
  positionMs: number;
  durationMs: number;
  sampleRateHz: number;
  inputPeakDbfs: number;
  outputPeakDbfs: number;
  clippedSamples: number;
  overflowCount: number;
  autoLatencyOffsetMs: number;
  countInRemaining: number;
  duplexSameClock: boolean;
  hasInputActive: boolean;
}

export interface NativeStopRecordResult {
  ok: boolean;
  error?: string;
  outputWavPath: string;
  sampleRateHz: number;
  recordedFrames: number;
  durationMs: number;
  peakDbfs: number;
  autoLatencyOffsetMs: number;
  clippedSamples: number;
  overflowCount: number;
}

export function resolveKaraokeEngineBinaryPath(explicitPath?: string | null): string | null {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const candidates = [
    path.resolve(process.cwd(), 'apps/desktop/native/karaoke-engine/darwin-arm64/bin/mousa-karaoke-engine'),
    path.resolve(process.cwd(), '../../apps/desktop/native/karaoke-engine/darwin-arm64/bin/mousa-karaoke-engine'),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

export class KaraokeEngineProcess {
  readonly binaryPath: string | null;
  private versionCache: string | null = null;
  private daemon: ChildProcessWithoutNullStreams | null = null;
  private daemonLineBuf = '';
  private daemonReadyPromise: Promise<void> | null = null;
  private nextReqId = 1;
  private pending = new Map<string, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
  private telemetryListener: ((ev: NativeSessionTelemetryEvent) => void) | null = null;

  constructor(
    binaryPath: string | null | undefined,
    private readonly logger: Logger,
  ) {
    this.binaryPath = resolveKaraokeEngineBinaryPath(binaryPath);
  }

  isAvailable(): boolean {
    return this.binaryPath !== null && existsSync(this.binaryPath);
  }

  getVersion(): string | null {
    return this.versionCache ?? (this.isAvailable() ? '1.0.0' : null);
  }

  setTelemetryListener(listener: ((ev: NativeSessionTelemetryEvent) => void) | null): void {
    this.telemetryListener = listener;
  }

  private execOneshot(args: readonly string[], stdinText?: string, timeoutMs = 45_000): Promise<string | null> {
    if (!this.binaryPath || !existsSync(this.binaryPath)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const child = execFile(
        this.binaryPath!,
        [...args],
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout) => {
          if (err && (!stdout || stdout.trim().length === 0)) {
            this.logger.warn?.('karaoke-engine oneshot failed', { args: args[0], error: err.message });
            resolve(null);
            return;
          }
          resolve(stdout.trim());
        },
      );
      if (stdinText !== undefined && child.stdin) {
        child.stdin.write(stdinText);
        child.stdin.end();
      }
    });
  }

  async probeVersion(): Promise<string | null> {
    const out = await this.execOneshot(['--version'], undefined, 5_000);
    if (!out) return null;
    try {
      const parsed = JSON.parse(out) as { version?: string };
      if (typeof parsed.version === 'string' && parsed.version.length > 0) {
        this.versionCache = parsed.version;
        return parsed.version;
      }
    } catch { /* ignore */ }
    return null;
  }

  async listDevices(): Promise<KaraokeAudioDeviceInfo[]> {
    const out = await this.execOneshot(['--list-devices'], undefined, 8_000);
    if (!out) return [];
    try {
      const parsed = JSON.parse(out) as { ok?: boolean; devices?: KaraokeAudioDeviceInfo[] };
      if (parsed.ok && Array.isArray(parsed.devices)) return parsed.devices;
    } catch { /* ignore */ }
    return [];
  }

  async analyzeWav(wavPath: string, buckets = 240): Promise<NativeKaraokeAnalysis | null> {
    const out = await this.execOneshot(['--analyze', wavPath, String(buckets)], undefined, 30_000);
    if (!out) return null;
    try {
      return JSON.parse(out) as NativeKaraokeAnalysis;
    } catch {
      return null;
    }
  }

  async computeWaveform(wavPath: string, buckets = 240): Promise<{ durationMs: number; sampleRateHz: number; peaks: number[] } | null> {
    const out = await this.execOneshot(['--waveform', wavPath, String(buckets)], undefined, 20_000);
    if (!out) return null;
    try {
      const parsed = JSON.parse(out) as { ok?: boolean; durationMs?: number; sampleRateHz?: number; peaks?: number[] };
      if (parsed.ok && Array.isArray(parsed.peaks)) {
        return {
          durationMs: parsed.durationMs ?? 0,
          sampleRateHz: parsed.sampleRateHz ?? 48000,
          peaks: parsed.peaks,
        };
      }
    } catch { /* ignore */ }
    return null;
  }

  async renderMix(request: NativeRenderMixRequest): Promise<NativeRenderMixResult> {
    const payload = JSON.stringify({
      backingWavPath: request.backingWavPath,
      ...(request.guideWavPath ? { guideWavPath: request.guideWavPath } : {}),
      ...(request.vocalWavPath ? { vocalWavPath: request.vocalWavPath } : {}),
      outputMixWavPath: request.outputMixWavPath,
      ...(request.outputVocalWetWavPath ? { outputVocalWetWavPath: request.outputVocalWetWavPath } : {}),
      ...request.params,
    });
    const out = await this.execOneshot(['--render-mix'], payload, 120_000);
    if (!out) {
      return {
        ok: false,
        error: '原生混音引擎不可用或执行超时',
        sampleRateHz: 48000,
        totalFrames: 0,
        durationMs: 0,
        peakDbfs: -120,
        rmsDbfs: -120,
        vocalPeakDbfs: -120,
        limiterEngagedFrames: 0,
      };
    }
    try {
      return JSON.parse(out) as NativeRenderMixResult;
    } catch {
      return {
        ok: false,
        error: '混音引擎返回格式无效',
        sampleRateHz: 48000,
        totalFrames: 0,
        durationMs: 0,
        peakDbfs: -120,
        rmsDbfs: -120,
        vocalPeakDbfs: -120,
        limiterEngagedFrames: 0,
      };
    }
  }

  private async ensureDaemon(): Promise<void> {
    if (this.daemon && !this.daemon.killed && this.daemonReadyPromise) {
      return this.daemonReadyPromise;
    }
    if (!this.binaryPath || !existsSync(this.binaryPath)) {
      throw new Error('mousa-karaoke-engine 原生音频引擎未找到');
    }

    this.daemonLineBuf = '';
    const child = spawn(this.binaryPath, ['--session'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.daemon = child;

    this.daemonReadyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const readyTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('mousa-karaoke-engine 会话启动超时'));
        }
      }, 6_000);
      readyTimer.unref?.();

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.event === 'ready') {
          if (!settled) {
            settled = true;
            clearTimeout(readyTimer);
            resolve();
          }
          return;
        }
        if (msg.event === 'telemetry') {
          this.telemetryListener?.({
            state: (msg.state as KaraokeTransportState) ?? 'idle',
            positionMs: Number(msg.positionMs ?? 0),
            durationMs: Number(msg.durationMs ?? 0),
            sampleRateHz: Number(msg.sampleRateHz ?? 48000),
            inputPeakDbfs: Number(msg.inputPeakDbfs ?? -120),
            outputPeakDbfs: Number(msg.outputPeakDbfs ?? -120),
            clippedSamples: Number(msg.clippedSamples ?? 0),
            overflowCount: Number(msg.overflowCount ?? 0),
            autoLatencyOffsetMs: Number(msg.autoLatencyOffsetMs ?? 0),
            countInRemaining: Number(msg.countInRemaining ?? 0),
            duplexSameClock: Boolean(msg.duplexSameClock),
            hasInputActive: Boolean(msg.hasInputActive),
          });
          return;
        }
        const id = typeof msg.id === 'string' ? msg.id : '';
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.resolve(msg);
        }
      };

      child.stdout.on('data', (chunk: Buffer) => {
        this.daemonLineBuf += chunk.toString('utf8');
        let idx = this.daemonLineBuf.indexOf('\n');
        while (idx !== -1) {
          const line = this.daemonLineBuf.slice(0, idx);
          this.daemonLineBuf = this.daemonLineBuf.slice(idx + 1);
          handleLine(line);
          idx = this.daemonLineBuf.indexOf('\n');
        }
      });

      child.on('exit', () => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new Error('mousa-karaoke-engine 会话进程已退出'));
        }
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('K 歌音频会话意外中断'));
        }
        this.pending.clear();
        if (this.daemon === child) {
          this.daemon = null;
          this.daemonReadyPromise = null;
        }
      });
    });

    return this.daemonReadyPromise;
  }

  private async sendCmd(cmd: string, payload: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    await this.ensureDaemon();
    const child = this.daemon;
    if (!child || !child.stdin.writable) {
      throw new Error('K 歌音频引擎未就绪');
    }
    const id = `k-${this.nextReqId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`K 歌引擎指令 ${cmd} 超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, cmd, ...payload })}\n`);
    });
  }

  async sessionLoad(req: NativeSessionLoadRequest): Promise<{ sampleRateHz: number; durationMs: number; autoLatencyOffsetMs: number; duplexSameClock: boolean }> {
    const res = await this.sendCmd('load', { ...req }, 30_000);
    if (!res.ok) throw new Error(String(res.error ?? '加载伴奏到音频引擎失败'));
    return {
      sampleRateHz: Number(res.sampleRateHz ?? 48000),
      durationMs: Number(res.durationMs ?? 0),
      autoLatencyOffsetMs: Number(res.autoLatencyOffsetMs ?? 0),
      duplexSameClock: Boolean(res.duplexSameClock),
    };
  }

  async sessionReloadVocalAudition(vocalWavPath: string): Promise<void> {
    if (!this.daemon) return;
    const res = await this.sendCmd('reloadVocalAudition', { vocalWavPath }, 20_000);
    if (!res.ok) throw new Error(String(res.error ?? '重载人声试听轨失败'));
  }

  async sessionPlay(startPositionMs = 0): Promise<void> {
    const res = await this.sendCmd('play', { startPositionMs });
    if (!res.ok) throw new Error(String(res.error ?? '启动伴奏播放失败'));
  }

  async sessionPause(): Promise<void> {
    if (!this.daemon) return;
    await this.sendCmd('pause');
  }

  async sessionResume(): Promise<void> {
    if (!this.daemon) return;
    await this.sendCmd('resume');
  }

  async sessionSeek(positionMs: number): Promise<void> {
    if (!this.daemon) return;
    await this.sendCmd('seek', { positionMs });
  }

  async sessionStop(): Promise<void> {
    if (!this.daemon) return;
    await this.sendCmd('stop');
  }

  async sessionSetGains(gains: {
    backingGain?: number;
    guideGain?: number;
    vocalGain?: number;
    softwareMonitorEnabled?: boolean;
    softwareMonitorGain?: number;
  }): Promise<void> {
    if (!this.daemon) return;
    await this.sendCmd('setGains', gains);
  }

  async sessionStartRecord(startPositionMs: number, countInBeats: number, bpm: number): Promise<void> {
    const res = await this.sendCmd('startRecord', { startPositionMs, countInBeats, bpm });
    if (!res.ok) throw new Error(String(res.error ?? '启动全双工录音失败'));
  }

  async sessionStopRecord(outputWavPath: string): Promise<NativeStopRecordResult> {
    const res = await this.sendCmd('stopRecord', { outputWavPath }, 30_000);
    return {
      ok: Boolean(res.ok),
      ...(typeof res.error === 'string' ? { error: res.error } : {}),
      outputWavPath: String(res.outputWavPath ?? outputWavPath),
      sampleRateHz: Number(res.sampleRateHz ?? 48000),
      recordedFrames: Number(res.recordedFrames ?? 0),
      durationMs: Number(res.durationMs ?? 0),
      peakDbfs: Number(res.peakDbfs ?? -120),
      autoLatencyOffsetMs: Number(res.autoLatencyOffsetMs ?? 0),
      clippedSamples: Number(res.clippedSamples ?? 0),
      overflowCount: Number(res.overflowCount ?? 0),
    };
  }

  async shutdown(): Promise<void> {
    if (!this.daemon) return;
    const child = this.daemon;
    try {
      await this.sendCmd('quit', {}, 2_000);
    } catch {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    this.daemon = null;
    this.daemonReadyPromise = null;
  }
}
