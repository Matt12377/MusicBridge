import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { MobileOneEnvelopeFrame } from '@music-bridge/contracts';
import type { OneSyncStore, OneTrackEnvelopeCacheRecord } from './one-sync-store.js';

export interface OneEnvelopeTrackDescriptor {
  readonly datasetId: string;
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string;
  readonly sourceRootPath: string;
  readonly relativePath: string;
  readonly durationMs: number | null;
  readonly isCueSegment?: boolean;
}

export interface OneEnvelopeCacheServiceOptions {
  readonly store: OneSyncStore;
  /** Playback yield predicate: when true, background decoding pauses/defers so audio playback is never starved. */
  readonly isPlaybackBusy?: () => boolean | Promise<boolean>;
  /** Optional explicit ffmpeg path; defaults to bundled/system ffmpeg lookup without shell invocation. */
  readonly ffmpegPath?: string | null;
  readonly stepMs?: number;
  readonly maxQueueSize?: number;
  readonly yieldRetryMs?: number;
}

const FLOOR_DBFS = -96.0;
const SAMPLE_RATE_HZ = 44_100;

function linearToDbfs(v: number): number {
  if (!Number.isFinite(v) || v <= 1e-5) return FLOOR_DBFS;
  const db = 20 * Math.log10(v);
  return Number(Math.max(FLOOR_DBFS, Math.min(0, db)).toFixed(2));
}

function resolveContainedFilePath(sourceRootPath: string, relativePath: string): string | null {
  if (!sourceRootPath || !relativePath || relativePath.includes('\0') || path.isAbsolute(relativePath)) {
    return null;
  }
  const rootReal = realpathSync(sourceRootPath);
  const candidate = path.resolve(rootReal, relativePath);
  if (!candidate.startsWith(rootReal + path.sep) && candidate !== rootReal) {
    return null;
  }
  const targetReal = realpathSync(candidate);
  if (!targetReal.startsWith(rootReal + path.sep) && targetReal !== rootReal) {
    return null;
  }
  return targetReal;
}

function resolveFfmpegBinary(explicit?: string | null): string | null {
  if (explicit && existsSync(explicit)) return explicit;
  for (const candidate of ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Pure-Node fallback stereo PCM reader for standard uncompressed RIFF WAVE (16/24/32-bit PCM / 32-bit float).
 * Ensures tests and machines without ffmpeg still get real audio measurements on WAV files.
 */
function computeStereoEnvelopeFromWavBuffer(
  buf: Buffer,
  stepMs: number,
): { frames: MobileOneEnvelopeFrame[]; durationMs: number } | null {
  if (buf.byteLength < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;

  let formatTag = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    if (payloadStart + size > buf.byteLength) break;
    if (id === 'fmt ' && size >= 16) {
      formatTag = buf.readUInt16LE(payloadStart);
      channels = buf.readUInt16LE(payloadStart + 2);
      sampleRate = buf.readUInt32LE(payloadStart + 4);
      bitsPerSample = buf.readUInt16LE(payloadStart + 14);
    } else if (id === 'data') {
      dataOffset = payloadStart;
      dataSize = size;
      break;
    }
    offset = payloadStart + size + (size & 1);
  }

  if (dataOffset < 0 || channels < 1 || channels > 2 || sampleRate < 8_000) return null;
  if (formatTag !== 1 && formatTag !== 3) return null;
  if (formatTag === 1 && bitsPerSample !== 16 && bitsPerSample !== 24) return null;
  if (formatTag === 3 && bitsPerSample !== 32) return null;

  const bytesPerSample = bitsPerSample / 8;
  const frameStride = bytesPerSample * channels;
  const totalSamples = Math.floor(dataSize / frameStride);
  if (totalSamples <= 0) return null;

  const samplesPerStep = Math.max(1, Math.round((sampleRate * stepMs) / 1000));
  const frames: MobileOneEnvelopeFrame[] = [];

  const readSample = (pos: number): number => {
    if (formatTag === 3) return buf.readFloatLE(pos);
    if (bitsPerSample === 16) return buf.readInt16LE(pos) / 32768;
    const b0 = buf[pos]!;
    const b1 = buf[pos + 1]!;
    const b2 = buf[pos + 2]!;
    let v = b0 | (b1 << 8) | (b2 << 16);
    if (v & 0x800000) v |= ~0xffffff;
    return v / 8388608;
  };

  let frameIdx = 0;
  for (let start = 0; start < totalSamples; start += samplesPerStep) {
    const end = Math.min(totalSamples, start + samplesPerStep);
    let sumSqL = 0;
    let sumSqR = 0;
    let peakL = 0;
    let peakR = 0;
    const count = end - start;
    for (let s = start; s < end; s++) {
      const base = dataOffset + s * frameStride;
      const l = readSample(base);
      const r = channels === 2 ? readSample(base + bytesPerSample) : l;
      const al = Math.abs(l);
      const ar = Math.abs(r);
      sumSqL += l * l;
      sumSqR += r * r;
      if (al > peakL) peakL = al;
      if (ar > peakR) peakR = ar;
    }
    frames.push({
      timeMs: frameIdx * stepMs,
      leftDbfs: linearToDbfs(Math.sqrt(sumSqL / count)),
      rightDbfs: linearToDbfs(Math.sqrt(sumSqR / count)),
      leftPeakDbfs: linearToDbfs(peakL),
      rightPeakDbfs: linearToDbfs(peakR),
    });
    frameIdx += 1;
  }

  return { frames, durationMs: Math.round((totalSamples / sampleRate) * 1000) };
}

/**
 * Decodes real stereo f32le PCM via ffmpeg (no shell, streaming O(1) memory, AbortSignal-cancellable)
 * and computes real RMS & Peak dBFS windows at `stepMs`.
 */
async function computeStereoEnvelopeViaFfmpeg(
  ffmpegBin: string,
  absPath: string,
  stepMs: number,
  shouldYield: () => boolean | Promise<boolean>,
  signal: AbortSignal,
): Promise<{ frames: MobileOneEnvelopeFrame[]; durationMs: number; yielded?: boolean }> {
  const samplesPerStep = Math.max(1, Math.round((SAMPLE_RATE_HZ * stepMs) / 1000));
  const frames: MobileOneEnvelopeFrame[] = [];
  let sumSqL = 0;
  let sumSqR = 0;
  let peakL = 0;
  let peakR = 0;
  let sampleCount = 0;
  let totalSamples = 0;
  let frameIndex = 0;
  let leftover: Buffer = Buffer.alloc(0);

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('ABORTED'));
      return;
    }
    const child = spawn(
      ffmpegBin,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-nostdin',
        '-threads', '1',
        '-i', absPath,
        '-vn',
        '-sn',
        '-dn',
        '-ac', '2',
        '-ar', String(SAMPLE_RATE_HZ),
        '-f', 'f32le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let finished = false;
    let yielded = false;
    let stderrText = '';

    const abortChild = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    };
    signal.addEventListener('abort', abortChild, { once: true });

    const consumeFloatBuffer = (buf: Buffer) => {
      const combined = leftover.byteLength > 0 ? Buffer.concat([leftover, buf]) : buf;
      const stride = 8; // 2 channels * 4 bytes f32le
      const fullPairs = Math.floor(combined.byteLength / stride);
      const consumedBytes = fullPairs * stride;
      leftover = consumedBytes < combined.byteLength ? Buffer.from(combined.subarray(consumedBytes)) : Buffer.alloc(0);

      for (let i = 0; i < fullPairs; i++) {
        const off = i * stride;
        const l = combined.readFloatLE(off);
        const r = combined.readFloatLE(off + 4);
        const al = Math.abs(l);
        const ar = Math.abs(r);
        sumSqL += l * l;
        sumSqR += r * r;
        if (al > peakL) peakL = al;
        if (ar > peakR) peakR = ar;
        sampleCount += 1;
        totalSamples += 1;
        if (sampleCount >= samplesPerStep) {
          frames.push({
            timeMs: frameIndex * stepMs,
            leftDbfs: linearToDbfs(Math.sqrt(sumSqL / sampleCount)),
            rightDbfs: linearToDbfs(Math.sqrt(sumSqR / sampleCount)),
            leftPeakDbfs: linearToDbfs(peakL),
            rightPeakDbfs: linearToDbfs(peakR),
          });
          frameIndex += 1;
          sumSqL = 0;
          sumSqR = 0;
          peakL = 0;
          peakR = 0;
          sampleCount = 0;
        }
      }
    };

    let chunksSeen = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      if (finished) return;
      consumeFloatBuffer(chunk);
      chunksSeen += 1;
      // Periodically check playback busy flag so active playback is never starved
      if ((chunksSeen & 15) === 0) {
        const busy = shouldYield();
        if (busy === true) {
          yielded = true;
          abortChild();
        } else if (busy && typeof (busy as Promise<boolean>).then === 'function') {
          void (busy as Promise<boolean>).then((isBusy) => {
            if (isBusy && !finished) {
              yielded = true;
              abortChild();
            }
          });
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrText.length < 1024) stderrText += chunk.toString('utf8');
    });

    child.once('error', (err) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abortChild);
      reject(err);
    });

    child.once('close', (code) => {
      if (finished) return;
      finished = true;
      signal.removeEventListener('abort', abortChild);
      if (yielded) {
        resolve({ frames: [], durationMs: 0, yielded: true });
        return;
      }
      if (signal.aborted) {
        reject(new Error('ABORTED'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`FFMPEG_DECODE_FAILED:${code}:${stderrText.trim()}`));
        return;
      }
      if (sampleCount > 0) {
        frames.push({
          timeMs: frameIndex * stepMs,
          leftDbfs: linearToDbfs(Math.sqrt(sumSqL / sampleCount)),
          rightDbfs: linearToDbfs(Math.sqrt(sumSqR / sampleCount)),
          leftPeakDbfs: linearToDbfs(peakL),
          rightPeakDbfs: linearToDbfs(peakR),
        });
      }
      resolve({ frames, durationMs: Math.round((totalSamples / SAMPLE_RATE_HZ) * 1000) });
    });
  });
}

/**
 * On-demand, per-version real stereo VU envelope cache service.
 *
 * Guarantees:
 * - Strictly NEVER initiates a full-library scan: computes ONLY single explicitly requested tracks.
 * - Strictly version-keyed (`datasetId`, `trackId`, `versionId`, `contentRevision`, `fileRevision`, `fileSize`, `fileMtimeMs`).
 * - Strictly playback-yielding: defers or aborts background work whenever `isPlaybackBusy()` is true.
 * - Strictly honest: returns `null` when unavailable/deferred so callers emit `available: false, unavailableReason: 'not_computed'`.
 */
export class OneEnvelopeCacheService {
  private readonly store: OneSyncStore;
  private readonly isPlaybackBusy: () => boolean | Promise<boolean>;
  private readonly ffmpegPath: string | null;
  private readonly stepMs: number;
  private readonly maxQueueSize: number;
  private readonly yieldRetryMs: number;

  private readonly pendingQueue = new Map<string, OneEnvelopeTrackDescriptor>();
  private readonly inFlight = new Set<string>();
  private activeAbort: AbortController | null = null;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  // Observable counters for tests and diagnostics (zero private paths)
  private computedCount = 0;
  private yieldedCount = 0;
  private failedCount = 0;

  constructor(options: OneEnvelopeCacheServiceOptions) {
    this.store = options.store;
    this.isPlaybackBusy = options.isPlaybackBusy ?? (() => false);
    this.ffmpegPath = resolveFfmpegBinary(options.ffmpegPath);
    this.stepMs = options.stepMs ?? 100;
    this.maxQueueSize = Math.max(1, Math.min(options.maxQueueSize ?? 4, 16));
    this.yieldRetryMs = Math.max(25, options.yieldRetryMs ?? 250);
  }

  private keyOf(desc: OneEnvelopeTrackDescriptor): string {
    return `${desc.datasetId}|${desc.trackId}|${desc.versionId}|${desc.contentRevision}|${desc.fileRevision}`;
  }

  /** Pure cache lookup — zero decoding, zero background scheduling. Validates file size & mtime against disk. */
  lookupCached(desc: OneEnvelopeTrackDescriptor): OneTrackEnvelopeCacheRecord | null {
    if (this.closed || desc.isCueSegment) return null;
    let absPath: string | null;
    let st: ReturnType<typeof statSync>;
    try {
      absPath = resolveContainedFilePath(desc.sourceRootPath, desc.relativePath);
      if (!absPath) return null;
      st = statSync(absPath);
      if (!st.isFile() || st.size <= 0) return null;
    } catch {
      return null;
    }
    return this.store.getTrackEnvelope({
      datasetId: desc.datasetId,
      trackId: desc.trackId,
      versionId: desc.versionId,
      contentRevision: desc.contentRevision,
      fileRevision: desc.fileRevision,
      fileSize: st.size,
      fileMtimeMs: Math.trunc(st.mtimeMs),
    });
  }

  /**
   * Enqueues ONLY this single track for background computation (bounded queue, never scans library).
   * Returns `true` if queued or already in-flight/cached; `false` if queue is full or closed.
   */
  enqueue(desc: OneEnvelopeTrackDescriptor): boolean {
    if (this.closed || desc.isCueSegment) return false;
    if (this.lookupCached(desc)) return true;
    const key = this.keyOf(desc);
    if (this.inFlight.has(key) || this.pendingQueue.has(key)) return true;
    if (this.pendingQueue.size >= this.maxQueueSize) {
      // Evict oldest queued request to keep memory/work strictly bounded
      const oldest = this.pendingQueue.keys().next().value;
      if (oldest !== undefined) this.pendingQueue.delete(oldest);
    }
    this.pendingQueue.set(key, desc);
    this.schedulePump(0);
    return true;
  }

  /** Notifies service that playback became idle so deferred tracks can resume immediately. */
  notifyPlaybackIdle(): void {
    if (this.closed || this.pendingQueue.size === 0) return;
    this.schedulePump(0);
  }

  /** Waits until queue & in-flight work finish (for deterministic tests only). */
  async drainForTest(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed && (this.pendingQueue.size > 0 || this.inFlight.size > 0)) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  stats(): { computedCount: number; yieldedCount: number; failedCount: number; queuedCount: number; inFlightCount: number } {
    return {
      computedCount: this.computedCount,
      yieldedCount: this.yieldedCount,
      failedCount: this.failedCount,
      queuedCount: this.pendingQueue.size,
      inFlightCount: this.inFlight.size,
    };
  }

  close(): void {
    this.closed = true;
    this.pendingQueue.clear();
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  private schedulePump(delayMs: number): void {
    if (this.closed || this.inFlight.size > 0 || this.pumpTimer) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      void this.pumpNext();
    }, delayMs);
    this.pumpTimer.unref?.();
  }

  private async pumpNext(): Promise<void> {
    if (this.closed || this.inFlight.size > 0 || this.pendingQueue.size === 0) return;
    let busy = false;
    try {
      busy = await this.isPlaybackBusy();
    } catch {
      busy = true;
    }
    if (busy) {
      this.yieldedCount += 1;
      this.schedulePump(this.yieldRetryMs);
      return;
    }

    const first = this.pendingQueue.entries().next().value as [string, OneEnvelopeTrackDescriptor] | undefined;
    if (!first) return;
    const [key, desc] = first;
    this.pendingQueue.delete(key);
    this.inFlight.add(key);

    const controller = new AbortController();
    this.activeAbort = controller;

    try {
      await this.computeAndStoreOne(desc, controller.signal);
    } catch {
      this.failedCount += 1;
    } finally {
      this.inFlight.delete(key);
      if (this.activeAbort === controller) this.activeAbort = null;
      if (!this.closed && this.pendingQueue.size > 0) {
        this.schedulePump(10);
      }
    }
  }

  private async computeAndStoreOne(desc: OneEnvelopeTrackDescriptor, signal: AbortSignal): Promise<void> {
    const absPath = resolveContainedFilePath(desc.sourceRootPath, desc.relativePath);
    if (!absPath) return;
    const st = statSync(absPath);
    if (!st.isFile() || st.size <= 0) return;
    const fileSize = st.size;
    const fileMtimeMs = Math.trunc(st.mtimeMs);

    // Double-check cache before spawning decoder
    const existing = this.store.getTrackEnvelope({
      datasetId: desc.datasetId,
      trackId: desc.trackId,
      versionId: desc.versionId,
      contentRevision: desc.contentRevision,
      fileRevision: desc.fileRevision,
      fileSize,
      fileMtimeMs,
    });
    if (existing) return;

    let decoded: { frames: MobileOneEnvelopeFrame[]; durationMs: number; yielded?: boolean } | null = null;
    if (this.ffmpegPath) {
      decoded = await computeStereoEnvelopeViaFfmpeg(
        this.ffmpegPath,
        absPath,
        this.stepMs,
        this.isPlaybackBusy,
        signal,
      );
      if (decoded.yielded) {
        this.yieldedCount += 1;
        // Re-queue cleanly so track computes as soon as playback yields
        if (!this.closed) {
          this.pendingQueue.set(this.keyOf(desc), desc);
          this.schedulePump(this.yieldRetryMs);
        }
        return;
      }
    } else if (absPath.toLowerCase().endsWith('.wav')) {
      decoded = computeStereoEnvelopeFromWavBuffer(readFileSync(absPath), this.stepMs);
    }

    if (!decoded || decoded.frames.length === 0) return;

    // Verify file wasn't replaced mid-decode before committing to sidecar cache
    const stAfter = statSync(absPath);
    if (stAfter.size !== fileSize || Math.trunc(stAfter.mtimeMs) !== fileMtimeMs) return;

    const revHash = createHash('sha256')
      .update(`${desc.versionId}|${desc.contentRevision}|${desc.fileRevision}|${fileSize}|${fileMtimeMs}|${this.stepMs}|${decoded.frames.length}`)
      .digest('hex')
      .slice(0, 16);

    this.store.saveTrackEnvelope({
      datasetId: desc.datasetId,
      trackId: desc.trackId,
      versionId: desc.versionId,
      contentRevision: desc.contentRevision,
      fileRevision: desc.fileRevision,
      fileSize,
      fileMtimeMs,
      stepMs: this.stepMs,
      durationMs: decoded.durationMs || (desc.durationMs ?? decoded.frames.length * this.stepMs),
      revision: `env:${revHash}`,
      outputPoint: 'pre_dac_pcm',
      frames: decoded.frames,
      computedAtMs: Date.now(),
    });
    this.computedCount += 1;
  }
}
