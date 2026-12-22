import { createHash } from 'node:crypto';
import { constants, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  MOBILE_ONE_LIMITS,
  type MobileOneAudioSpec,
  type MobileOneErrorCode,
  type MobileOneOriginalFormat,
  type MobileOneOriginalIneligibleReason,
} from '@music-bridge/contracts';
import {
  readonlySourceCatalogFileAvailable,
  readonlySourceCatalogFileAvailableAsync,
  type RootCapability,
} from '../recording/source-files.js';
import {
  sourcePlaybackExpectedSignature,
  sourceRemountProofMatchesRoot,
  type SourceRemountProof,
} from '../recording/source-remount-proof.js';
import {
  parseAudioHeaderBuffer,
  probeOriginalAudioHeaderFromAuthorizedPathSync,
  readOriginalAudioHeader,
  readOriginalAudioHeaderFromAuthorizedPathSync,
  type OneAudioHeaderProbeResult,
  type OneAudioHeaderSpecs,
} from './one-audio-header.js';
import type { OneSyncStore } from './one-sync-store.js';

export {
  parseAudioHeaderBuffer,
  probeOriginalAudioHeaderFromAuthorizedPathSync,
  readOriginalAudioHeader,
  readOriginalAudioHeaderFromAuthorizedPathSync,
  type OneAudioHeaderProbeResult,
  type OneAudioHeaderSpecs,
};

const SIGNED_DECIMAL_ID_RE = /^(0|[1-9][0-9]{0,31}|-[1-9][0-9]{0,30})$/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

export interface OneSourceRootIdentity {
  readonly id: string;
  readonly path: string;
  readonly authorized: boolean;
  /** True whenever `source_roots` declares Core physical identity (`dev`, `ino`, or `readonlyRemountProof`). */
  readonly hasPhysicalIdentity: boolean;
  /** Validated Core `RootCapability` when `hasPhysicalIdentity === true`; `null` if malformed/unproven (fail-closed). */
  readonly capability: RootCapability | null;
}

export function parseOneSourceRootIdentity(
  sourceRootId: string | null,
  raw: Record<string, unknown> | null | undefined,
): OneSourceRootIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawPath =
    typeof raw.path === 'string'
      ? raw.path
      : typeof raw.rootPath === 'string'
        ? raw.rootPath
        : typeof raw.directory === 'string'
          ? raw.directory
          : '';
  const authorized = raw.authorized === true;
  const effectiveId =
    typeof raw.id === 'string' && raw.id.trim().length > 0
      ? raw.id.trim()
      : sourceRootId?.trim() ?? '';
  const hasPhysicalIdentity =
    (Object.hasOwn(raw, 'dev') && raw.dev !== undefined) ||
    (Object.hasOwn(raw, 'ino') && raw.ino !== undefined) ||
    (Object.hasOwn(raw, 'readonlyRemountProof') && raw.readonlyRemountProof !== undefined);

  if (!hasPhysicalIdentity) {
    return {
      id: effectiveId,
      path: rawPath,
      authorized,
      hasPhysicalIdentity: false,
      capability: null,
    };
  }

  const hasProof = Object.hasOwn(raw, 'readonlyRemountProof') && raw.readonlyRemountProof !== undefined;
  const validId = typeof raw.id === 'string' && raw.id.length > 0 && (!sourceRootId || raw.id === sourceRootId);
  const validPath =
    typeof raw.path === 'string' &&
    raw.path.length > 0 &&
    raw.path.length <= 4096 &&
    path.isAbsolute(raw.path) &&
    raw.path !== path.parse(raw.path).root &&
    !CONTROL_CHAR_RE.test(raw.path);
  const validDev = typeof raw.dev === 'string' && raw.dev.length <= 32 && SIGNED_DECIMAL_ID_RE.test(raw.dev);
  const validIno = typeof raw.ino === 'string' && raw.ino.length <= 32 && SIGNED_DECIMAL_ID_RE.test(raw.ino);
  const validLabel =
    hasProof
      ? typeof raw.label === 'string' && raw.label.length <= 256
      : raw.label === undefined || (typeof raw.label === 'string' && raw.label.length <= 256);

  if (!authorized || !validId || !validPath || !validDev || !validIno || !validLabel) {
    return {
      id: effectiveId,
      path: rawPath,
      authorized,
      hasPhysicalIdentity: true,
      capability: null,
    };
  }

  const baseCap: RootCapability = {
    id: raw.id as string,
    path: raw.path as string,
    dev: raw.dev as string,
    ino: raw.ino as string,
    authorized: true,
    label: typeof raw.label === 'string' ? raw.label : '',
    ...(hasProof ? { readonlyRemountProof: raw.readonlyRemountProof as SourceRemountProof } : {}),
  };

  if (hasProof) {
    const allowedKeys = new Set(['id', 'path', 'dev', 'ino', 'authorized', 'label', 'readonlyRemountProof']);
    const rawKeys = Object.keys(raw);
    if (
      rawKeys.length !== allowedKeys.size ||
      rawKeys.some((k) => !allowedKeys.has(k)) ||
      !sourceRemountProofMatchesRoot(baseCap)
    ) {
      return {
        id: effectiveId,
        path: rawPath,
        authorized,
        hasPhysicalIdentity: true,
        capability: null,
      };
    }
  }

  return {
    id: effectiveId,
    path: baseCap.path,
    authorized: true,
    hasPhysicalIdentity: true,
    capability: baseCap,
  };
}

export function isOneSourceFileSignatureCompatibleWithRoot(
  identity: OneSourceRootIdentity | null | undefined,
  expectedFileSignature: string | null | undefined,
): boolean {
  if (!identity?.hasPhysicalIdentity) return true;
  if (!identity.authorized || !identity.capability) return false;
  if (!expectedFileSignature) return true;
  const mapped = sourcePlaybackExpectedSignature(identity.capability, expectedFileSignature);
  if (!mapped) return false;
  const colonIdx = mapped.indexOf(':');
  return colonIdx > 0 && mapped.slice(0, colonIdx) === identity.capability.dev;
}

export function evaluateOneSourceRootOnlineSync(
  identity: OneSourceRootIdentity | null | undefined,
): { readonly online: boolean; readonly liveStamp: string } {
  if (!identity || !identity.authorized || !identity.path.trim()) {
    return { online: false, liveStamp: 'off:unauth' };
  }
  if (!identity.hasPhysicalIdentity) {
    return { online: true, liveStamp: 'legacy' };
  }
  const cap = identity.capability;
  if (!cap) {
    return { online: false, liveStamp: 'off:invalid_root' };
  }
  try {
    const info = lstatSync(cap.path, { bigint: true });
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      String(info.dev) !== cap.dev ||
      String(info.ino) !== cap.ino ||
      realpathSync(cap.path) !== cap.path
    ) {
      return { online: false, liveStamp: `off:mismatch:${info.dev}:${info.ino}` };
    }
    return { online: true, liveStamp: `on:${info.dev}:${info.ino}` };
  } catch {
    return { online: false, liveStamp: 'off:missing' };
  }
}

export async function evaluateOneSourceRootOnlineAsync(
  identity: OneSourceRootIdentity | null | undefined,
): Promise<{ readonly online: boolean; readonly liveStamp: string }> {
  if (!identity || !identity.authorized || !identity.path.trim()) {
    return { online: false, liveStamp: 'off:unauth' };
  }
  if (!identity.hasPhysicalIdentity) {
    return { online: true, liveStamp: 'legacy' };
  }
  const cap = identity.capability;
  if (!cap) {
    return { online: false, liveStamp: 'off:invalid_root' };
  }
  try {
    const info = await lstat(cap.path, { bigint: true });
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      String(info.dev) !== cap.dev ||
      String(info.ino) !== cap.ino ||
      (await realpath(cap.path)) !== cap.path
    ) {
      return { online: false, liveStamp: `off:mismatch:${info.dev}:${info.ino}` };
    }
    return { online: true, liveStamp: `on:${info.dev}:${info.ino}` };
  } catch {
    return { online: false, liveStamp: 'off:missing' };
  }
}

export function verifyOneSourceCatalogFileAvailableSync(
  identity: OneSourceRootIdentity | null | undefined,
  relativePath: string,
  expectedFileSignature?: string | null,
): boolean {
  const rootCheck = evaluateOneSourceRootOnlineSync(identity);
  if (!rootCheck.online) return false;
  if (!identity?.hasPhysicalIdentity || !identity.capability) return true;
  if (!expectedFileSignature) return true;
  try {
    return readonlySourceCatalogFileAvailable(identity.capability, relativePath, expectedFileSignature);
  } catch {
    return false;
  }
}

export async function verifyOneSourceCatalogFileAvailableAsync(
  identity: OneSourceRootIdentity | null | undefined,
  relativePath: string,
  expectedFileSignature?: string | null,
): Promise<boolean> {
  const rootCheck = await evaluateOneSourceRootOnlineAsync(identity);
  if (!rootCheck.online) return false;
  if (!identity?.hasPhysicalIdentity || !identity.capability) return true;
  if (!expectedFileSignature) return true;
  try {
    return await readonlySourceCatalogFileAvailableAsync(identity.capability, relativePath, expectedFileSignature);
  } catch {
    return false;
  }
}

export interface OneOriginalFileDescriptor {
  readonly datasetId: string;
  readonly trackId: string;
  readonly localTrackUuid: string;
  readonly assetId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly fileRevision: string;
  readonly sourceRootPath: string;
  readonly relativePath: string;
  readonly isCueSegment: boolean;
  readonly audio: MobileOneAudioSpec;
  readonly durationMs: number | null;
  readonly sourceRootIdentity?: OneSourceRootIdentity | null;
  readonly expectedFileSignature?: string | null;
}

export interface OneOriginalPreparedMeta {
  readonly descriptor: OneOriginalFileDescriptor;
  readonly resolvedPath: string;
  readonly byteSize: number;
  readonly mtimeMs: number;
  readonly ino: number;
  readonly sha256: string;
  readonly totalFrames: number | null;
  readonly audioHeader: OneAudioHeaderSpecs | null;
  readonly contentType: string;
  readonly format: MobileOneOriginalFormat;
}

export interface OneParsedByteRange {
  readonly partial: boolean;
  readonly start: number;
  readonly end: number;
  readonly length: number;
}

export class OneOriginalError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 416 | 429 | 503,
    readonly code: MobileOneErrorCode,
    message: string,
    readonly retryable = false,
    readonly retryAfterMs?: number,
    readonly detail?: Record<string, string | number | boolean | null>,
  ) {
    super(message);
    this.name = 'OneOriginalError';
  }
}

const NON_PCM_WAV_CODEC_RE =
  /(?:ADPCM|ALAW|A-LAW|ULAW|MU-LAW|MULAW|MP3|MPEG|AAC|DTS|AC3|AC-3|OPUS|VORBIS|G711|G722|G723|G726|GSM|WMA|ATRAC|FLAC|OGG|SPEEX|AMR|CELP|TRUESPEECH|WAVE_EXTENSIBLE_UNKNOWN|UNKNOWN_WAV|COMPRESSED_WAV)/u;

const NON_PCM_AIFC_CODEC_RE =
  /(?:PCM_FLOAT|IEEE_FLOAT|FL32|FL64|ADPCM|IMA4|ALAW|A-LAW|ULAW|MU-LAW|MULAW|MAC3|MAC6|ALAC|MP3|MPEG|AAC|OPUS|VORBIS|COMPRESSED_AIFC|UNKNOWN_AIFC|UNKNOWN_AIFF)/u;

export function classifyOneOriginalFormat(audio: MobileOneAudioSpec, isCueSegment: boolean): {
  eligible: true;
  format: MobileOneOriginalFormat;
  contentType: string;
} | {
  eligible: false;
  reason: MobileOneOriginalIneligibleReason;
} {
  if (isCueSegment) {
    return { eligible: false, reason: 'cue_segment_not_yet_supported' };
  }
  const container = audio.container.trim().toUpperCase();
  const codec = audio.codec.trim().toUpperCase();
  if (container === 'DSF' || container === 'DFF' || codec.includes('DSD')) {
    return { eligible: false, reason: 'dsd_raw_not_yet_supported' };
  }
  if (container === 'FLAC' || codec === 'FLAC') {
    return { eligible: true, format: 'flac', contentType: 'audio/flac' };
  }
  if (container === 'WAVE' || container === 'WAV' || (container.includes('WAV') && codec.includes('PCM'))) {
    if ((codec && NON_PCM_WAV_CODEC_RE.test(codec)) || audio.lossless === false) {
      return { eligible: false, reason: 'unsupported_format' };
    }
    return { eligible: true, format: 'wav', contentType: 'audio/wav' };
  }
  if ((container === 'MP4' || container === 'M4A' || container === 'QUICKTIME') && codec.includes('ALAC')) {
    return { eligible: true, format: 'alac', contentType: 'audio/mp4' };
  }
  if (container === 'AIFF' || container === 'AIF' || container === 'AIFC') {
    if ((codec && NON_PCM_AIFC_CODEC_RE.test(codec)) || audio.lossless === false) {
      return { eligible: false, reason: 'unsupported_format' };
    }
    return { eligible: true, format: 'aiff', contentType: 'audio/aiff' };
  }
  if (container === 'MPEG' || container === 'MP3' || codec === 'MP3' || codec.includes('MPEG 1 LAYER 3')) {
    return { eligible: true, format: 'mp3', contentType: 'audio/mpeg' };
  }
  return { eligible: false, reason: 'unsupported_format' };
}

/**
 * Strict RFC 9110 single-range parser (`bytes=<start>-<end?>`).
 * Multi-ranges and suffix-only ranges are rejected cleanly with 416/400.
 */
export function parseOneByteRange(header: string | undefined, totalSize: number): OneParsedByteRange {
  if (!header || !header.trim()) {
    if (totalSize === 0) {
      return { partial: false, start: 0, end: -1, length: 0 };
    }
    return { partial: false, start: 0, end: totalSize - 1, length: totalSize };
  }
  const match = /^bytes=(\d+)-(\d*)$/u.exec(header.trim());
  if (!match) {
    throw new OneOriginalError(416, 'RANGE_NOT_SATISFIABLE', '请求的字节范围格式不受支持。', false, undefined, { byteSize: totalSize });
  }
  const start = Number(match[1]);
  const endRaw = match[2];
  const end = endRaw === '' ? totalSize - 1 : Number(endRaw);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start ||
    end >= totalSize
  ) {
    throw new OneOriginalError(416, 'RANGE_NOT_SATISFIABLE', '请求的字节范围超出原文件长度。', false, undefined, { byteSize: totalSize });
  }
  return { partial: true, start, end, length: end - start + 1 };
}

/**
 * Isolated concurrency gate for Mousa One original downloads.
 * Completely independent of the 8-slot `LocalFileSourcePool` used by live playback!
 */
export class OneOriginalTransferGate {
  private active = 0;

  constructor(readonly maxConcurrent: number = MOBILE_ONE_LIMITS.maxConcurrentDownloads) {}

  get activeCount(): number {
    return this.active;
  }

  acquire(): () => void {
    if (this.active >= this.maxConcurrent) {
      throw new OneOriginalError(429, 'ONE_TRANSFER_BUSY', '原件下载并发已达上限，请稍后继续。', true, 1500, {
        maxConcurrentDownloads: this.maxConcurrent,
      });
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }
}

async function resolveSafeOriginalPath(sourceRootPath: string, relativePath: string): Promise<string> {
  if (!sourceRootPath || !relativePath || relativePath.startsWith('/') || relativePath.includes('\0')) {
    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件路径不可用。', false, undefined, {
      reason: 'source_unavailable',
    });
  }
  const normalizedRel = path.posix.normalize(relativePath.replace(/\\/gu, '/'));
  if (normalizedRel === '..' || normalizedRel.startsWith('../') || normalizedRel.includes('/../')) {
    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件相对路径越界。', false, undefined, {
      reason: 'source_unavailable',
    });
  }
  let rootReal: string;
  try {
    rootReal = await realpath(sourceRootPath);
  } catch {
    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原曲库根目录当前不可访问。', false, undefined, {
      reason: 'source_unavailable',
    });
  }
  const candidate = path.resolve(rootReal, normalizedRel);
  const relFromRoot = path.relative(rootReal, candidate);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件路径超出授权目录。', false, undefined, {
      reason: 'source_unavailable',
    });
  }
  let info;
  try {
    info = await lstat(candidate);
  } catch {
    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件当前不存在或不可读。', false, undefined, {
      reason: 'source_unavailable',
    });
  }
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件必须是常规普通文件。', false, undefined, {
      reason: 'source_unavailable',
    });
  }
  const fileReal = await realpath(candidate);
  const relReal = path.relative(rootReal, fileReal);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件真实路径超出授权目录。', false, undefined, {
      reason: 'source_unavailable',
    });
  }
  return fileReal;
}

/**
 * Parses the mandatory 42-byte FLAC `STREAMINFO` header (`fLaC` + 4-byte block header + 34-byte body)
 * to extract exact sample rate, channels, bits/sample, and 36-bit unsigned `totalFrames`.
 * Returns `null` if the file does not start with a valid FLAC STREAMINFO block.
 */
export async function readFlacStreamInfo(handle: FileHandle): Promise<{
  sampleRateHz: number;
  channels: number;
  bitsPerSample: number;
  totalFrames: number | null;
} | null> {
  const header = Buffer.allocUnsafe(42);
  const { bytesRead } = await handle.read(header, 0, 42, 0);
  if (bytesRead < 42) return null;
  const parsed = parseAudioHeaderBuffer(header.subarray(0, bytesRead), 'FLAC');
  if (!parsed || parsed.sampleRateHz === null || parsed.channels === null || parsed.bitsPerSample === null) return null;
  return {
    sampleRateHz: parsed.sampleRateHz,
    channels: parsed.channels,
    bitsPerSample: parsed.bitsPerSample,
    totalFrames: parsed.totalFrames,
  };
}

async function computeFileSha256(handle: FileHandle, expectedSize: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(256 * 1024);
  let position = 0;
  while (position < expectedSize) {
    if (signal?.aborted) {
      throw new OneOriginalError(503, 'BUSY', '计算原件摘要已取消。', true);
    }
    const toRead = Math.min(buf.byteLength, expectedSize - position);
    const { bytesRead } = await handle.read(buf, 0, toRead, position);
    if (bytesRead <= 0) break;
    hash.update(buf.subarray(0, bytesRead));
    position += bytesRead;
  }
  if (position !== expectedSize) {
    throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '原文件在校验期间长度发生变化。', false);
  }
  return hash.digest('hex');
}

export class OneOriginalService {
  readonly gate: OneOriginalTransferGate;

  constructor(
    private readonly store: OneSyncStore,
    options?: { maxConcurrentDownloads?: number },
  ) {
    this.gate = new OneOriginalTransferGate(options?.maxConcurrentDownloads ?? MOBILE_ONE_LIMITS.maxConcurrentDownloads);
  }

  /**
   * Resolves authorized local original file, verifies format eligibility & computes/caches sidecar SHA-256.
   * Never mutates `collection.v1.sqlite` or scan ledger `local_catalog_assets.sha256`.
   */
  async prepareOriginalMeta(
    descriptor: OneOriginalFileDescriptor,
    options?: {
      expectedVersionId?: string | undefined;
      expectedContentRevision?: string | undefined;
      expectedSha256?: string | undefined;
      signal?: AbortSignal | undefined;
    },
  ): Promise<OneOriginalPreparedMeta> {
    const classified = classifyOneOriginalFormat(descriptor.audio, descriptor.isCueSegment);
    if (!classified.eligible) {
      throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '该曲目当前不可作为离线原件下发。', false, undefined, {
        reason: classified.reason,
      });
    }

    if (descriptor.sourceRootIdentity?.hasPhysicalIdentity) {
      const liveOk = await verifyOneSourceCatalogFileAvailableAsync(
        descriptor.sourceRootIdentity,
        descriptor.relativePath,
        descriptor.expectedFileSignature,
      );
      if (!liveOk) {
        throw new OneOriginalError(
          409,
          'ORIGINAL_NOT_ELIGIBLE',
          '原曲库目录物理身份尚未确认或文件签名与授权根不一致，请确认挂载后重试。',
          false,
          undefined,
          { reason: 'source_unavailable' },
        );
      }
    }

    const resolvedPath = await resolveSafeOriginalPath(descriptor.sourceRootPath, descriptor.relativePath);
    const handle = await open(resolvedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile()) {
        throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件不是常规普通文件。', false, undefined, {
          reason: 'source_unavailable',
        });
      }
      if (descriptor.sourceRootIdentity?.hasPhysicalIdentity) {
        const cap = descriptor.sourceRootIdentity.capability;
        const rootCheckAfterOpen = await evaluateOneSourceRootOnlineAsync(descriptor.sourceRootIdentity);
        if (!cap || !rootCheckAfterOpen.online) {
          throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原曲库目录身份已变化，请确认挂载后重试。', false, undefined, {
            reason: 'source_unavailable',
          });
        }
        if (descriptor.expectedFileSignature) {
          const expectedCurrentSig = sourcePlaybackExpectedSignature(cap, descriptor.expectedFileSignature);
          const openedBig = await handle.stat({ bigint: true });
          const actualSig = [openedBig.dev, openedBig.ino, openedBig.size, openedBig.mtimeNs, openedBig.ctimeNs].join(':');
          if (!expectedCurrentSig || actualSig !== expectedCurrentSig) {
            throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原文件身份与已授权历史签名不一致。', false, undefined, {
              reason: 'source_unavailable',
            });
          }
        }
      }
      const byteSize = st.size;
      const mtimeMs = Math.trunc(st.mtimeMs);
      const ino = Number(st.ino);

      const audioHeader = await readOriginalAudioHeader(handle, classified.format, byteSize);
      let hasKnownContainerMagic = false;
      if (audioHeader === null && byteSize >= 12 && (classified.format === 'wav' || classified.format === 'flac')) {
        const magic = Buffer.allocUnsafe(12);
        const { bytesRead } = await handle.read(magic, 0, 12, 0);
        if (bytesRead >= 12) {
          const sig0 = magic.subarray(0, 4).toString('ascii');
          const sig8 = magic.subarray(8, 12).toString('ascii');
          if (classified.format === 'wav' && (sig0 === 'RIFF' || sig0 === 'RF64') && sig8 === 'WAVE') {
            hasKnownContainerMagic = true;
          } else if (classified.format === 'flac' && sig0 === 'fLaC') {
            hasKnownContainerMagic = true;
          }
        }
      }
      if (
        ((classified.format === 'wav' || classified.format === 'aiff' || classified.format === 'alac') &&
          audioHeader === null) ||
        (classified.format === 'flac' &&
          audioHeader === null &&
          (hasKnownContainerMagic || descriptor.audio.sampleRateHz === null || descriptor.audio.channels === null))
      ) {
        throw new OneOriginalError(
          409,
          'ORIGINAL_NOT_ELIGIBLE',
          '原文件音频头无法核实或为非标准无损编码，禁止承诺可播或原件下发。',
          false,
          undefined,
          { reason: 'unsupported_format' },
        );
      }

      const cached = this.store.getOriginalDigest({
        datasetId: descriptor.datasetId,
        assetId: descriptor.assetId,
        fileRevision: descriptor.fileRevision,
        byteSize,
        mtimeMs,
      });
      let sha256 = cached?.sha256 ?? null;
      let totalFrames: number | null =
        audioHeader?.totalFrames ?? cached?.totalFrames ?? descriptor.audio.totalFrames ?? null;
      if (!sha256) {
        sha256 = await computeFileSha256(handle, byteSize, options?.signal);
        const stAfter = await handle.stat();
        if (stAfter.size !== byteSize || Math.trunc(stAfter.mtimeMs) !== mtimeMs || Number(stAfter.ino) !== ino) {
          throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '原文件在校验期间被修改，请重试。', false);
        }
        this.store.putOriginalDigest({
          datasetId: descriptor.datasetId,
          assetId: descriptor.assetId,
          fileRevision: descriptor.fileRevision,
          byteSize,
          mtimeMs,
          sha256,
          totalFrames,
        });
      } else if (totalFrames !== null && cached?.totalFrames !== totalFrames) {
        this.store.putOriginalDigest({
          datasetId: descriptor.datasetId,
          assetId: descriptor.assetId,
          fileRevision: descriptor.fileRevision,
          byteSize,
          mtimeMs,
          sha256,
          totalFrames,
        });
      }

      if (
        (options?.expectedVersionId && options.expectedVersionId !== descriptor.versionId) ||
        (options?.expectedContentRevision && options.expectedContentRevision !== descriptor.contentRevision) ||
        (options?.expectedSha256 && options.expectedSha256.toLowerCase() !== sha256)
      ) {
        throw new OneOriginalError(
          409,
          'CONTENT_REVISION_MISMATCH',
          '原文件内容修订已变更，请弃用旧分段并按新修订重新接收。',
          false,
          undefined,
          {
            currentVersionId: descriptor.versionId,
            currentContentRevision: descriptor.contentRevision,
            currentSha256: sha256,
            currentByteSize: byteSize,
          },
        );
      }

      return {
        descriptor,
        resolvedPath,
        byteSize,
        mtimeMs,
        ino,
        sha256,
        totalFrames,
        audioHeader,
        contentType: classified.contentType,
        format: classified.format,
      };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  /**
   * Opens a direct raw-byte Range stream under the isolated One transfer gate.
   * Re-verifies `fstat` and `assertActive()` across chunks so mid-transfer file swap or
   * device revocation aborts immediately without feeding corrupted bytes.
   */
  async openOriginalRangeStream(
    descriptor: OneOriginalFileDescriptor,
    options: {
      rangeHeader?: string | undefined;
      expectedVersionId?: string | undefined;
      expectedContentRevision?: string | undefined;
      expectedSha256?: string | undefined;
      signal: AbortSignal;
      assertActive(): Promise<void> | void;
    },
  ): Promise<{
    meta: OneOriginalPreparedMeta;
    range: OneParsedByteRange;
    chunks: AsyncIterable<Buffer>;
    release: () => void;
  }> {
    const releaseGate = this.gate.acquire();
    let handle: FileHandle | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseGate();
      if (handle) {
        const h = handle;
        handle = undefined;
        void h.close().catch(() => {});
      }
    };

    try {
      const meta = await this.prepareOriginalMeta(descriptor, {
        expectedVersionId: options.expectedVersionId,
        expectedContentRevision: options.expectedContentRevision,
        expectedSha256: options.expectedSha256,
        signal: options.signal,
      });
      const range = parseOneByteRange(options.rangeHeader, meta.byteSize);
      handle = await open(meta.resolvedPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const openedStat = await handle.stat();
      if (openedStat.size !== meta.byteSize || Math.trunc(openedStat.mtimeMs) !== meta.mtimeMs || Number(openedStat.ino) !== meta.ino) {
        throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '原文件在打开传输前已变更。', false);
      }
      await options.assertActive();

      const activeHandle = handle;
      const chunkBytes = MOBILE_ONE_LIMITS.downloadChunkBytes;
      const chunks: AsyncIterable<Buffer> = {
        async *[Symbol.asyncIterator]() {
          let position = range.start;
          const endExclusive = range.start + range.length;
          let chunksSinceVerify = 0;
          try {
            while (position < endExclusive) {
              if (options.signal.aborted) {
                throw new OneOriginalError(503, 'BUSY', '传输已中止。', true);
              }
              if (chunksSinceVerify === 0 || chunksSinceVerify >= 8) {
                await options.assertActive();
                if (descriptor.sourceRootIdentity?.hasPhysicalIdentity) {
                  const rootOnline = await evaluateOneSourceRootOnlineAsync(descriptor.sourceRootIdentity);
                  if (!rootOnline.online) {
                    throw new OneOriginalError(409, 'ORIGINAL_NOT_ELIGIBLE', '原曲库挂载身份在传输期间发生变化，已中止。', false, undefined, {
                      reason: 'source_unavailable',
                    });
                  }
                }
                const currentStat = await activeHandle.stat();
                if (
                  currentStat.size !== meta.byteSize ||
                  Math.trunc(currentStat.mtimeMs) !== meta.mtimeMs ||
                  Number(currentStat.ino) !== meta.ino
                ) {
                  throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '原文件在传输期间发生变更，已中止。', false);
                }
                chunksSinceVerify = 0;
              }
              const toRead = Math.min(chunkBytes, endExclusive - position);
              const buffer = Buffer.allocUnsafe(toRead);
              const { bytesRead } = await activeHandle.read(buffer, 0, toRead, position);
              if (bytesRead <= 0) {
                throw new OneOriginalError(409, 'CONTENT_REVISION_MISMATCH', '原文件读取提前结束。', false);
              }
              position += bytesRead;
              chunksSinceVerify += 1;
              yield bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead);
            }
          } finally {
            release();
          }
        },
      };

      return { meta, range, chunks, release };
    } catch (error) {
      release();
      throw error;
    }
  }
}
