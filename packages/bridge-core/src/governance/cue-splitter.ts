import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { LibraryGovernanceCueSplitTrackPlan } from '@music-bridge/contracts';
import { loadBundledCueConverter, type CueNativeBundle } from '../library/bundled-cue-converter.js';

const PCM_SUBFORMAT_GUID = Buffer.from([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

export interface CueSplitAudioOutputSpec {
  outputFormat: 'WAV' | 'FLAC';
  outputExtension: '.wav' | '.flac';
  outputFormatLabel: string;
  demuxer: string;
}

/**
 * 探测文件真实的音频容器格式（跳过可能前置的 ID3v2 标签），
 * 防止如“实际为 FLAC 却误命名成 .wav”的整轨文件因扩展名误判导致切片器失败。
 * 真实 RIFF/RF64 WAV 始终识别为 WAV，绝不转 FLAC。
 */
export async function detectActualAudioFormat(sourcePath: string, fallbackFormat: string): Promise<string> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(sourcePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 12) return fallbackFormat.toUpperCase();
    let offset = 0;
    const hdr10 = Buffer.allocUnsafe(10);
    for (let i = 0; i < 2 && offset + 10 < stat.size; i += 1) {
      const { bytesRead } = await handle.read(hdr10, 0, 10, offset);
      if (bytesRead < 10 || hdr10.subarray(0, 3).toString('ascii') !== 'ID3') break;
      const flags = hdr10[5]!;
      const bodyLen =
        ((hdr10[6]! & 0x7f) << 21)
        | ((hdr10[7]! & 0x7f) << 14)
        | ((hdr10[8]! & 0x7f) << 7)
        | (hdr10[9]! & 0x7f);
      const next = offset + 10 + bodyLen + ((flags & 0x10) !== 0 ? 10 : 0);
      if (next <= offset || next >= stat.size) break;
      offset = next;
    }
    const magic = Buffer.allocUnsafe(12);
    const { bytesRead } = await handle.read(magic, 0, 12, offset);
    if (bytesRead >= 12) {
      const m4 = magic.subarray(0, 4).toString('ascii');
      if (m4 === 'fLaC') return 'FLAC';
      if ((m4 === 'RIFF' || m4 === 'RF64') && magic.subarray(8, 12).toString('ascii') === 'WAVE') return 'WAV';
      if (m4 === 'MAC ') return 'APE';
      if (m4 === 'FORM' && (magic.subarray(8, 12).toString('ascii') === 'AIFF' || magic.subarray(8, 12).toString('ascii') === 'AIFC')) return 'AIFF';
      if (m4 === 'wvpk') return 'WV';
    }
  } catch {
    // ignore read failure and fall back to extension
  } finally {
    try { await handle?.close(); } catch { /* ignore */ }
  }
  return fallbackFormat.toUpperCase();
}

/**
 * 严格遵循用户铁律：
 * - WAV 整轨 -> WAV 原格式无损直切（绝不转 FLAC）
 * - FLAC 整轨 -> FLAC 原格式无损分轨
 * - APE / 其他无损整轨 -> WAV 无损 PCM（绝不转 FLAC）
 */
export function resolveCueSplitOutputSpec(sourceFormat: string): CueSplitAudioOutputSpec {
  const upper = sourceFormat.toUpperCase();
  if (upper === 'FLAC') {
    return {
      outputFormat: 'FLAC',
      outputExtension: '.flac',
      outputFormatLabel: 'FLAC 原格式无损分轨',
      demuxer: 'flac',
    };
  }
  if (upper === 'WAV' || upper === 'WAVE') {
    return {
      outputFormat: 'WAV',
      outputExtension: '.wav',
      outputFormatLabel: 'WAV 原格式逐采样无损直切（绝不转 FLAC）',
      demuxer: 'wav',
    };
  }
  const demuxerMap: Record<string, string> = {
    APE: 'ape',
    WV: 'wv',
    AIFF: 'aiff',
    AIF: 'aiff',
    TTA: 'tta',
    TAK: 'tak',
  };
  return {
    outputFormat: 'WAV',
    outputExtension: '.wav',
    outputFormatLabel: `${upper} → WAV 无损 PCM 分轨（绝不转 FLAC）`,
    demuxer: demuxerMap[upper] ?? 'wav',
  };
}

/**
 * 清洗将写入音频标签（ID3v2 / RIFF INFO / Vorbis）的文本字段，确保 100% 通过扫描器 `isLocalCatalogText` 校验：
 * 去除 ASCII 控制字符（0x00–0x1F, 0x7F），折叠空白，并限制最大 480 字符（严守 512 字符硬门槛）。
 */
export function sanitizeCatalogTagText(raw: string): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned.length > 480 ? cleaned.slice(0, 480).trim() : cleaned;
}

export function sanitizeTrackFileName(
  trackNumber: number,
  title: string,
  ext: '.wav' | '.flac',
  discPrefix?: string,
): string {
  const num = String(Math.max(1, trackNumber)).padStart(2, '0');
  const cleaned = title
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/gu, '_')
    .replace(/\s+/gu, ' ')
    .replace(/[. ]+$/u, '')
    .trim();
  const cleanDisc = discPrefix
    ? discPrefix.normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/gu, '').replace(/\s+/gu, '').trim()
    : '';
  const prefix = cleanDisc ? `${cleanDisc}-${num}` : num;
  const base = `${prefix} ${cleaned || `Track ${num}`}`;
  let bounded = '';
  let bytes = 0;
  for (const ch of base) {
    const sz = Buffer.byteLength(ch, 'utf8');
    if (bytes + sz > 180) break;
    bounded += ch;
    bytes += sz;
  }
  const safeStem = bounded.replace(/[. ]+$/u, '') || `${prefix} Track`;
  return `${safeStem}${ext}`;
}

interface ParsedWavLayout {
  channels: number;
  sampleRate: number;
  byteRate: number;
  blockAlign: number;
  bitsPerSample: number;
  dataOffset: number;
  dataSize: number;
  totalSamples: number;
}

async function inspectPcmWavLayout(handle: fsp.FileHandle): Promise<ParsedWavLayout | null> {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size < 44) return null;
  const headLen = Math.min(stat.size, 131_072);
  const buf = Buffer.allocUnsafe(headLen);
  const { bytesRead } = await handle.read(buf, 0, headLen, 0);
  const view = buf.subarray(0, bytesRead);
  if (view.length < 44) return null;

  const riff = view.subarray(0, 4).toString('ascii');
  if ((riff !== 'RIFF' && riff !== 'RF64') || view.subarray(8, 12).toString('ascii') !== 'WAVE') return null;

  let offset = 12;
  let isPcm = false;
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let rf64DataSize = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= view.length) {
    const id = view.subarray(offset, offset + 4).toString('ascii');
    const size = view.readUInt32LE(offset + 4);
    const body = offset + 8;

    if (id === 'ds64' && body + 16 <= view.length) {
      rf64DataSize = Number(view.readBigUInt64LE(body + 8));
    } else if (id === 'fmt ' && body + 16 <= view.length) {
      const audioFormat = view.readUInt16LE(body);
      channels = view.readUInt16LE(body + 2);
      sampleRate = view.readUInt32LE(body + 4);
      byteRate = view.readUInt32LE(body + 8);
      blockAlign = view.readUInt16LE(body + 12);
      bitsPerSample = view.readUInt16LE(body + 14);
      if (audioFormat === 1) {
        isPcm = true;
      } else if (audioFormat === 0xfffe && body + 40 <= view.length) {
        const subFormat = view.subarray(body + 24, body + 40);
        isPcm = subFormat.equals(PCM_SUBFORMAT_GUID);
      }
    } else if (id === 'data') {
      dataOffset = body;
      const declared = size === 0xffffffff && rf64DataSize > 0 ? rf64DataSize : size;
      const remaining = Math.max(0, stat.size - body);
      dataSize = declared > 0 && declared <= remaining ? declared : remaining;
      break;
    }

    const advance = size + (size & 1);
    if (advance <= 0 || body + advance > view.length) break;
    offset = body + advance;
  }

  if (!isPcm || dataOffset < 0 || dataSize <= 0 || sampleRate <= 0 || channels <= 0 || blockAlign <= 0 || bitsPerSample <= 0) {
    return null;
  }
  const totalSamples = Math.floor(dataSize / blockAlign);
  if (totalSamples <= 0) return null;
  return { channels, sampleRate, byteRate, blockAlign, bitsPerSample, dataOffset, dataSize, totalSamples };
}

interface ValidatedSplitAudioResult {
  valid: boolean;
  reason?: string;
  durationSec?: number;
}

/** 校验纯 FLAC STREAMINFO 元数据块（无需外部进程即可拦截 0 字节、截断或伪造扩展名文件）。 */
async function inspectFlacStreamInfo(handle: fsp.FileHandle): Promise<{ sampleRate: number; channels: number; totalSamples: number } | null> {
  const buf = Buffer.allocUnsafe(42);
  const { bytesRead } = await handle.read(buf, 0, 42, 0);
  if (bytesRead < 42) return null;
  if (buf.subarray(0, 4).toString('ascii') !== 'fLaC') return null;
  const blockType = buf[4]! & 0x7f;
  const blockLen = (buf[5]! << 16) | (buf[6]! << 8) | buf[7]!;
  if (blockType !== 0 || blockLen < 34) return null;
  // STREAMINFO bytes 10..17 (offset 8+10 = 18..25):
  // 20-bit sampleRate | 3-bit (channels-1) | 5-bit (bps-1) | 36-bit totalSamples
  const b10 = buf[18]!;
  const b11 = buf[19]!;
  const b12 = buf[20]!;
  const b13 = buf[21]!;
  const b14 = buf[22]!;
  const b15 = buf[23]!;
  const b16 = buf[24]!;
  const b17 = buf[25]!;
  const sampleRate = (b10 << 12) | (b11 << 4) | ((b12 & 0xf0) >> 4);
  const channels = ((b12 & 0x0e) >> 1) + 1;
  const totalSamplesHi = BigInt(b13 & 0x0f);
  const totalSamplesLo = BigInt(((b14 << 24) | (b15 << 16) | (b16 << 8) | b17) >>> 0);
  const totalSamples = Number((totalSamplesHi << 32n) | totalSamplesLo);
  if (sampleRate <= 0 || channels < 1 || channels > 8) return null;
  return { sampleRate, channels, totalSamples };
}

/**
 * 校验目录内已存在的同名分轨文件是否真实有效、非空且可解码（GV02）。
 * 绝不把 0 字节残文件、损坏头或截断文件视作已完成的无损分轨。
 */
export async function validateExistingSplitAudioFile(
  filePath: string,
  expectedFormat: 'WAV' | 'FLAC',
  expectedDurationMs?: number | undefined,
  signal?: AbortSignal,
  cueNative?: { root: string; manifestSha256: string } | null,
): Promise<ValidatedSplitAudioResult> {
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return { valid: false, reason: '目标文件不可读取' };
  }
  if (!stat.isFile()) {
    return { valid: false, reason: '目标路径不是常规文件' };
  }
  if (stat.size < 1024) {
    return { valid: false, reason: `文件体积异常（${stat.size} 字节）` };
  }

  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(filePath, 'r');
    let durationSec: number | undefined;

    if (expectedFormat === 'WAV') {
      const layout = await inspectPcmWavLayout(handle);
      if (!layout) {
        return { valid: false, reason: 'WAV 头或 PCM 数据块无效' };
      }
      if (stat.size < layout.dataOffset + layout.dataSize) {
        return { valid: false, reason: 'WAV 数据区截断' };
      }
      durationSec = layout.totalSamples / layout.sampleRate;
    } else {
      const info = await inspectFlacStreamInfo(handle);
      if (!info) {
        return { valid: false, reason: 'FLAC STREAMINFO 头无效' };
      }
      if (info.totalSamples > 0) {
        durationSec = info.totalSamples / info.sampleRate;
      }
      // 若经完整性校验的内置 ffprobe 可用，额外通过 fd:3 核实流可解析与时长
      const bins = await locateVerifiedBundledCueFfmpeg(cueNative);
      if (bins) {
        try {
          const { stdout } = await spawnFdProcess(
            bins.ffprobe,
            [
              '-v', 'error',
              '-protocol_whitelist', 'fd',
              '-f', 'flac',
              '-fd', '3',
              '-select_streams', 'a:0',
              '-show_entries', 'stream=codec_name,sample_rate,channels,duration:format=duration',
              '-of', 'json',
              'fd:',
            ],
            [handle.fd],
            signal,
            CUE_SPLIT_PROBE_TIMEOUT_MS,
          );
          const parsed = JSON.parse(stdout.toString('utf8')) as {
            streams?: Array<{ sample_rate?: string; channels?: number; duration?: string }>;
            format?: { duration?: string };
          };
          const st = parsed.streams?.[0];
          if (!st || !st.channels || st.channels < 1) {
            return { valid: false, reason: 'FLAC 音频流探测失败' };
          }
          const probedDur = Number.parseFloat(String(st.duration ?? parsed.format?.duration ?? ''));
          if (Number.isFinite(probedDur) && probedDur > 0) {
            durationSec = probedDur;
          }
        } catch {
          return { valid: false, reason: 'FLAC 文件无法通过 ffprobe 解码核验' };
        }
      }
    }

    if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec < 0.2) {
      return { valid: false, reason: '有效音频时长不足 0.2 秒' };
    }
    if (typeof expectedDurationMs === 'number' && expectedDurationMs >= 3000) {
      const expectedSec = expectedDurationMs / 1000;
      // 容忍 CUE 尾轨/前导间隙差异，但明显截断（不足预期 50%）直接拦截
      if (durationSec < expectedSec * 0.5) {
        return { valid: false, reason: `实测时长 ${durationSec.toFixed(1)}s 明显短于 CUE 预期 ${expectedSec.toFixed(1)}s` };
      }
    }
    return { valid: true, durationSec };
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : '音频文件核验失败' };
  } finally {
    try { await handle?.close(); } catch { /* ignore */ }
  }
}

function buildRiffListInfoChunk(meta: {
  title: string;
  artist: string;
  album: string;
  trackNumber: number;
  year?: number | undefined;
}): Buffer {
  const entries: Array<[string, string]> = [
    ['INAM', sanitizeCatalogTagText(meta.title)],
    ['IART', sanitizeCatalogTagText(meta.artist)],
    ['IPRD', sanitizeCatalogTagText(meta.album)],
    ['ITRK', String(meta.trackNumber)],
  ];
  if (meta.year !== undefined) {
    entries.push(['ICRD', String(meta.year)]);
  }
  const parts: Buffer[] = [Buffer.from('INFO', 'ascii')];
  for (const [tag, val] of entries) {
    if (!val) continue;
    const textBuf = Buffer.concat([Buffer.from(val, 'utf8'), Buffer.from([0])]);
    const pad = textBuf.length & 1;
    const hdr = Buffer.alloc(8);
    hdr.write(tag, 0, 'ascii');
    hdr.writeUInt32LE(textBuf.length, 4);
    parts.push(hdr, textBuf);
    if (pad) parts.push(Buffer.from([0]));
  }
  const body = Buffer.concat(parts);
  const chunkHdr = Buffer.alloc(8);
  chunkHdr.write('LIST', 0, 'ascii');
  chunkHdr.writeUInt32LE(body.length, 4);
  const trailingPad = body.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([chunkHdr, body, trailingPad]);
}

function encodeSynchsafe32(value: number): Buffer {
  return Buffer.from([
    (value >> 21) & 0x7f,
    (value >> 14) & 0x7f,
    (value >> 7) & 0x7f,
    value & 0x7f,
  ]);
}

function buildId3v23TextFrame(frameId: string, text: string): Buffer {
  // ID3v2.3 UTF-16 with BOM (encoding = 0x01, BOM = 0xFF 0xFE) — Roon / TagLib / Windows / macOS 通用无乱码
  const utf16 = Buffer.from(text, 'utf16le');
  const payload = Buffer.concat([Buffer.from([0x01, 0xff, 0xfe]), utf16]);
  const hdr = Buffer.alloc(10);
  hdr.write(frameId, 0, 'ascii');
  hdr.writeUInt32BE(payload.length, 4);
  hdr.writeUInt16BE(0, 8);
  return Buffer.concat([hdr, payload]);
}

function buildRiffId3Chunk(meta: {
  title: string;
  artist: string;
  album: string;
  trackNumber: number;
  totalTracks: number;
  year?: number | undefined;
}): Buffer {
  const frames: Buffer[] = [];
  const safeTitle = sanitizeCatalogTagText(meta.title);
  const safeArtist = sanitizeCatalogTagText(meta.artist);
  const safeAlbum = sanitizeCatalogTagText(meta.album);
  if (safeTitle) frames.push(buildId3v23TextFrame('TIT2', safeTitle));
  if (safeArtist) frames.push(buildId3v23TextFrame('TPE1', safeArtist));
  if (safeAlbum) frames.push(buildId3v23TextFrame('TALB', safeAlbum));
  frames.push(buildId3v23TextFrame('TRCK', `${meta.trackNumber}/${meta.totalTracks}`));
  if (meta.year !== undefined) frames.push(buildId3v23TextFrame('TYER', String(meta.year)));

  const body = Buffer.concat(frames);
  const id3Header = Buffer.concat([
    Buffer.from('ID3', 'ascii'),
    Buffer.from([3, 0, 0]), // ID3v2.3.0, flags=0
    encodeSynchsafe32(body.length),
  ]);
  const id3Full = Buffer.concat([id3Header, body]);
  const chunkHdr = Buffer.alloc(8);
  chunkHdr.write('id3 ', 0, 'ascii');
  chunkHdr.writeUInt32LE(id3Full.length, 4);
  const pad = id3Full.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([chunkHdr, id3Full, pad]);
}

async function splitPcmWavDirectly(
  sourcePath: string,
  targetDir: string,
  tracks: readonly LibraryGovernanceCueSplitTrackPlan[],
  signal?: AbortSignal,
): Promise<{
  createdFiles: string[];
  skippedExisting: string[];
  invalidExisting: Array<{ fileName: string; reason: string }>;
} | null> {
  const srcHandle = await fsp.open(sourcePath, 'r');
  try {
    const layout = await inspectPcmWavLayout(srcHandle);
    if (!layout) return null;

    const createdFiles: string[] = [];
    const skippedExisting: string[] = [];
    const invalidExisting: Array<{ fileName: string; reason: string }> = [];
    const copyBuf = Buffer.allocUnsafe(1024 * 1024); // 1MB sequential buffer（SMB 吞吐最优）

    for (const track of tracks) {
      if (signal?.aborted) throw new Error('分轨任务已暂停');
      const destPath = path.join(targetDir, track.outputFileName);
      if (fs.existsSync(destPath)) {
        const check = await validateExistingSplitAudioFile(destPath, 'WAV', track.durationMs, signal);
        if (check.valid) {
          skippedExisting.push(track.outputFileName);
        } else {
          invalidExisting.push({ fileName: track.outputFileName, reason: check.reason ?? '已有文件校验失败' });
        }
        continue;
      }

      const startSample = Math.max(
        0,
        Math.min(layout.totalSamples, Number((BigInt(track.startCdFrames) * BigInt(layout.sampleRate)) / 75n)),
      );
      const endSample = track.endCdFrames !== undefined
        ? Math.max(startSample, Math.min(layout.totalSamples, Number((BigInt(track.endCdFrames) * BigInt(layout.sampleRate)) / 75n)))
        : layout.totalSamples;
      const sampleCount = endSample - startSample;
      if (sampleCount <= 0) {
        throw new Error(`第 ${track.trackNumber} 首「${track.title}」时间范围无效`);
      }
      const pcmBytes = sampleCount * layout.blockAlign;
      const pcmPad = pcmBytes & 1;

      const listChunk = buildRiffListInfoChunk({
        title: track.title,
        artist: track.artist,
        album: track.album,
        trackNumber: track.trackNumber,
        year: track.year,
      });
      const id3Chunk = buildRiffId3Chunk({
        title: track.title,
        artist: track.artist,
        album: track.album,
        trackNumber: track.trackNumber,
        totalTracks: tracks.length,
        year: track.year,
      });

      const riffPayloadSize = 4 + 24 + 8 + pcmBytes + pcmPad + listChunk.length + id3Chunk.length;
      if (riffPayloadSize > 0xffffffff) {
        throw new Error(`单曲「${track.title}」超过标准 WAV 4GB 限制`);
      }

      const wavHdr = Buffer.alloc(44);
      wavHdr.write('RIFF', 0, 'ascii');
      wavHdr.writeUInt32LE(riffPayloadSize, 4);
      wavHdr.write('WAVE', 8, 'ascii');
      wavHdr.write('fmt ', 12, 'ascii');
      wavHdr.writeUInt32LE(16, 16);
      wavHdr.writeUInt16LE(1, 20); // PCM
      wavHdr.writeUInt16LE(layout.channels, 22);
      wavHdr.writeUInt32LE(layout.sampleRate, 24);
      wavHdr.writeUInt32LE(layout.sampleRate * layout.blockAlign, 28);
      wavHdr.writeUInt16LE(layout.blockAlign, 32);
      wavHdr.writeUInt16LE(layout.bitsPerSample, 34);
      wavHdr.write('data', 36, 'ascii');
      wavHdr.writeUInt32LE(pcmBytes, 40);

      const tmpPath = path.join(targetDir, `.${track.outputFileName}.mousa-split-${Date.now()}.tmp`);
      let dstHandle: fsp.FileHandle | undefined;
      try {
        dstHandle = await fsp.open(tmpPath, 'w');
        await dstHandle.write(wavHdr, 0, wavHdr.length, null);

        let srcPos = layout.dataOffset + startSample * layout.blockAlign;
        let remaining = pcmBytes;
        while (remaining > 0) {
          if (signal?.aborted) throw new Error('分轨任务已暂停');
          const toRead = Math.min(copyBuf.length, remaining);
          const { bytesRead } = await srcHandle.read(copyBuf, 0, toRead, srcPos);
          if (bytesRead <= 0) break;
          await dstHandle.write(copyBuf, 0, bytesRead, null);
          srcPos += bytesRead;
          remaining -= bytesRead;
        }
        if (remaining > 0) {
          throw new Error(`读取整轨源数据不完整（剩余 ${remaining} 字节）`);
        }
        if (pcmPad) {
          await dstHandle.write(Buffer.from([0]), 0, 1, null);
        }
        await dstHandle.write(listChunk, 0, listChunk.length, null);
        await dstHandle.write(id3Chunk, 0, id3Chunk.length, null);
        await dstHandle.sync();
        await dstHandle.close();
        dstHandle = undefined;

        await fsp.rename(tmpPath, destPath);
        createdFiles.push(track.outputFileName);
      } catch (err) {
        try { await dstHandle?.close(); } catch { /* ignore */ }
        try { await fsp.unlink(tmpPath); } catch { /* ignore */ }
        throw err;
      }
    }

    return { createdFiles, skippedExisting, invalidExisting };
  } finally {
    try { await srcHandle.close(); } catch { /* ignore */ }
  }
}

const CUE_SPLIT_PROBE_TIMEOUT_MS = 30_000;
const CUE_SPLIT_ENCODE_TIMEOUT_MS = 180_000;
const CUE_SPLIT_MAX_STDIO_BYTES = 16 * 1024 * 1024;
const verifiedCueBundles = new Map<string, CueNativeBundle>();

async function verifyBundledCueRoot(rootDir: string, expectedManifestSha256?: string): Promise<CueNativeBundle | null> {
  try {
    const realRoot = await fsp.realpath(rootDir);
    const manifestPath = path.join(realRoot, 'manifest.json');
    const handle = await fsp.open(manifestPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let manifestBytes: Buffer;
    try {
      const st = await handle.stat({ bigint: true });
      if (!st.isFile() || st.size < 1n || st.size > 64n * 1024n || (st.mode & 0o022n) !== 0n) return null;
      manifestBytes = await handle.readFile();
    } finally {
      await handle.close();
    }
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    if (expectedManifestSha256 && expectedManifestSha256 !== manifestSha256) return null;
    const cacheKey = `${realRoot}:${manifestSha256}`;
    const cached = verifiedCueBundles.get(cacheKey);
    if (cached) return cached;
    const verified = await loadBundledCueConverter(realRoot, manifestSha256);
    verifiedCueBundles.set(cacheKey, verified);
    return verified;
  } catch {
    return null;
  }
}

async function locateVerifiedBundledCueFfmpeg(
  cueNative?: { root: string; manifestSha256: string } | null,
): Promise<{ ffmpeg: string; ffprobe: string; bundle: CueNativeBundle } | null> {
  if (cueNative === null) {
    // 宿主显式声明内置 cue-ffmpeg 不可用/未校验时保持 fail-closed，禁止回退扫描磁盘路径
    return null;
  }
  if (cueNative) {
    const bundle = await verifyBundledCueRoot(cueNative.root, cueNative.manifestSha256);
    if (!bundle) return null;
    return {
      ffmpeg: path.join(bundle.root, 'bin', 'ffmpeg'),
      ffprobe: path.join(bundle.root, 'bin', 'ffprobe'),
      bundle,
    };
  }
  const candidates: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'cue-ffmpeg', 'darwin-arm64'));
  }
  candidates.push(
    '/Applications/Mousa.app/Contents/Resources/cue-ffmpeg/darwin-arm64',
    path.resolve(process.cwd(), 'native', 'cue-ffmpeg', 'darwin-arm64'),
  );
  for (const rootDir of candidates) {
    const bundle = await verifyBundledCueRoot(rootDir);
    if (bundle) {
      return {
        ffmpeg: path.join(bundle.root, 'bin', 'ffmpeg'),
        ffprobe: path.join(bundle.root, 'bin', 'ffprobe'),
        bundle,
      };
    }
  }
  return null;
}

function spawnFdProcess(
  binary: string,
  args: readonly string[],
  fds: readonly number[],
  signal?: AbortSignal,
  timeoutMs = CUE_SPLIT_ENCODE_TIMEOUT_MS,
): Promise<{ stdout: Buffer; stderr: string }> {
  if (signal?.aborted) {
    return Promise.reject(new Error('分轨任务已取消'));
  }
  return new Promise((resolve, reject) => {
    const stdio: Array<'ignore' | 'pipe' | number> = ['ignore', 'pipe', 'pipe', ...fds];
    const child = spawn(binary, [...args], {
      shell: false,
      detached: true,
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      stdio,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    let failure: string | null = null;
    let settled = false;

    const killGroup = (): void => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
          }
        }
      }
    };

    const onAbort = (): void => {
      failure ??= '分轨任务已取消';
      killGroup();
    };
    const timer = setTimeout(() => {
      failure ??= `cue-ffmpeg 超过 ${Math.round(timeoutMs / 1000)} 秒超时，已终止进程组`;
      killGroup();
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    const collect = (target: Buffer[], chunk: Buffer): void => {
      totalBytes += chunk.length;
      if (totalBytes > CUE_SPLIT_MAX_STDIO_BYTES) {
        failure ??= 'cue-ffmpeg 输出超出 16 MiB 上限';
        killGroup();
        return;
      }
      target.push(chunk);
    };
    child.stdout?.on('data', (chunk: Buffer) => collect(outChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => collect(errChunks, chunk));
    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      killGroup();
      reject(err);
    });
    child.on('close', (code, stopSignal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // 确认整个进程组已彻底退出，不留孤儿 ffmpeg 进程
      if (child.pid) {
        try {
          process.kill(-child.pid, 0);
          killGroup();
        } catch {
          // ESRCH: 进程组已完全退出
        }
      }
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (!failure && code === 0 && !stopSignal) {
        resolve({ stdout: Buffer.concat(outChunks), stderr });
      } else {
        reject(new Error(failure || stderr || `ffmpeg 退出码 ${code ?? stopSignal}`));
      }
    });
  });
}

async function splitWithBundledCueFfmpeg(
  sourcePath: string,
  targetDir: string,
  spec: CueSplitAudioOutputSpec,
  tracks: readonly LibraryGovernanceCueSplitTrackPlan[],
  signal?: AbortSignal,
  cueNative?: { root: string; manifestSha256: string } | null,
): Promise<{
  createdFiles: string[];
  skippedExisting: string[];
  invalidExisting: Array<{ fileName: string; reason: string }>;
}> {
  const bins = await locateVerifiedBundledCueFfmpeg(cueNative);
  if (!bins) {
    throw new Error('未找到经签名与摘要校验通过的内置 cue-ffmpeg 引擎，无法切分非 PCM 整轨文件');
  }

  // 1. 通过 fd:3 探测源采样率、声道与位深（不传文件路径给 ffmpeg，严格兼容 --enable-protocol=fd）
  let sampleRate = 44100;
  let channels = 2;
  let bitsPerSample = 16;
  const probeHandle = await fsp.open(sourcePath, 'r');
  try {
    const { stdout } = await spawnFdProcess(
      bins.ffprobe,
      [
        '-v', 'error',
        '-protocol_whitelist', 'fd',
        '-f', spec.demuxer,
        '-fd', '3',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=sample_rate,channels,sample_fmt,bits_per_raw_sample,bits_per_sample',
        '-of', 'json',
        'fd:',
      ],
      [probeHandle.fd],
      signal,
      CUE_SPLIT_PROBE_TIMEOUT_MS,
    );
    const parsed = JSON.parse(stdout.toString('utf8')) as {
      streams?: Array<{
        sample_rate?: string;
        channels?: number;
        sample_fmt?: string;
        bits_per_raw_sample?: string;
        bits_per_sample?: number;
      }>;
    };
    const st = parsed.streams?.[0];
    if (st) {
      const sr = Number.parseInt(String(st.sample_rate ?? ''), 10);
      if (Number.isSafeInteger(sr) && sr > 0) sampleRate = sr;
      if (typeof st.channels === 'number' && st.channels >= 1 && st.channels <= 8) channels = st.channels;
      const rawBits = Number.parseInt(String(st.bits_per_raw_sample ?? ''), 10) || Number(st.bits_per_sample ?? 0);
      if (rawBits > 0) bitsPerSample = rawBits;
      else if (st.sample_fmt?.startsWith('s32')) bitsPerSample = 24;
    }
  } finally {
    try { await probeHandle.close(); } catch { /* ignore */ }
  }

  const createdFiles: string[] = [];
  const skippedExisting: string[] = [];
  const invalidExisting: Array<{ fileName: string; reason: string }> = [];

  for (const track of tracks) {
    if (signal?.aborted) throw new Error('分轨任务已暂停');
    const destPath = path.join(targetDir, track.outputFileName);
    if (fs.existsSync(destPath)) {
      const check = await validateExistingSplitAudioFile(destPath, spec.outputFormat, track.durationMs, signal, cueNative);
      if (check.valid) {
        skippedExisting.push(track.outputFileName);
      } else {
        invalidExisting.push({ fileName: track.outputFileName, reason: check.reason ?? '已有文件校验失败' });
      }
      continue;
    }

    const startSample = Number((BigInt(track.startCdFrames) * BigInt(sampleRate)) / 75n);
    const endSample = track.endCdFrames !== undefined
      ? Number((BigInt(track.endCdFrames) * BigInt(sampleRate)) / 75n)
      : undefined;
    const atrimExpr = endSample !== undefined
      ? `atrim=start_sample=${startSample}:end_sample=${endSample},asetpts=PTS-STARTPTS`
      : `atrim=start_sample=${startSample},asetpts=PTS-STARTPTS`;

    const codec = spec.outputFormat === 'FLAC'
      ? 'flac'
      : bitsPerSample <= 16
        ? 'pcm_s16le'
        : bitsPerSample <= 24
          ? 'pcm_s24le'
          : 'pcm_s32le';
    const mux = spec.outputFormat === 'FLAC' ? 'flac' : 'wav';

    const tmpPath = path.join(targetDir, `.${track.outputFileName}.mousa-split-${Date.now()}.tmp`);
    const srcHandle = await fsp.open(sourcePath, 'r');
    let dstHandle: fsp.FileHandle | undefined;
    try {
      dstHandle = await fsp.open(tmpPath, 'w');
      const args: string[] = [
        '-hide_banner', '-nostdin', '-v', 'error', '-y',
        '-protocol_whitelist', 'fd',
        '-f', spec.demuxer,
        '-fd', '3', '-i', 'fd:',
        '-map', '0:a:0',
        '-map_metadata', '-1',
        '-map_chapters', '-1',
        '-af', atrimExpr,
        '-ar', String(sampleRate),
        '-ac', String(channels),
        '-c:a', codec,
        '-metadata', `title=${sanitizeCatalogTagText(track.title)}`,
        '-metadata', `artist=${sanitizeCatalogTagText(track.artist)}`,
        '-metadata', `album=${sanitizeCatalogTagText(track.album)}`,
        '-metadata', `track=${track.trackNumber}/${tracks.length}`,
        ...(track.year !== undefined ? ['-metadata', `date=${track.year}`] : []),
        ...(mux === 'wav' ? ['-write_id3v2', '1'] : []),
        '-f', mux,
        '-fd', '4', 'fd:',
      ];
      await spawnFdProcess(bins.ffmpeg, args, [srcHandle.fd, dstHandle.fd], signal);
      await dstHandle.sync();
      await dstHandle.close();
      dstHandle = undefined;

      const stat = await fsp.stat(tmpPath);
      if (stat.size < 100) {
        throw new Error(`分轨文件「${track.outputFileName}」写入异常（${stat.size} 字节）`);
      }
      await fsp.rename(tmpPath, destPath);
      createdFiles.push(track.outputFileName);
    } catch (err) {
      try { await dstHandle?.close(); } catch { /* ignore */ }
      try { await fsp.unlink(tmpPath); } catch { /* ignore */ }
      throw err;
    } finally {
      try { await srcHandle.close(); } catch { /* ignore */ }
    }
  }

  return { createdFiles, skippedExisting, invalidExisting };
}

/**
 * 执行整轨无损分轨（WAV 直接按采样点无损直切，FLAC/APE 走内置签名 cue-ffmpeg）。
 * 绝不修改、绝不删除、绝不移动原整轨文件与 .cue 文件；绝不覆盖目录内已有同名分轨。
 */
export async function executeLosslessCueSplit(input: {
  sourcePath: string;
  targetDir: string;
  sourceFormat: string;
  tracks: readonly LibraryGovernanceCueSplitTrackPlan[];
  signal?: AbortSignal | undefined;
  cueNative?: { root: string; manifestSha256: string } | null | undefined;
}): Promise<{
  outputFormat: 'WAV' | 'FLAC';
  createdFiles: string[];
  skippedExisting: string[];
  invalidExisting: Array<{ fileName: string; reason: string }>;
}> {
  const actualFormat = await detectActualAudioFormat(input.sourcePath, input.sourceFormat);
  const spec = resolveCueSplitOutputSpec(actualFormat);
  // 若预览阶段已决定输出扩展名（如 .wav 或 .flac），确保最终编码封装与计划文件名扩展名一致
  const plannedExt = input.tracks[0]?.outputFileName.toLowerCase().endsWith('.flac') ? '.flac' : '.wav';
  const alignedSpec: CueSplitAudioOutputSpec =
    plannedExt === '.flac' && actualFormat === 'FLAC'
      ? spec
      : plannedExt === '.wav' && spec.outputFormat === 'FLAC'
        ? { ...spec, outputFormat: 'WAV', outputExtension: '.wav' }
        : spec;

  if (alignedSpec.outputFormat === 'WAV' && actualFormat === 'WAV') {
    const direct = await splitPcmWavDirectly(input.sourcePath, input.targetDir, input.tracks, input.signal);
    if (direct) {
      return { outputFormat: 'WAV', ...direct };
    }
  }
  const ffRes = await splitWithBundledCueFfmpeg(input.sourcePath, input.targetDir, alignedSpec, input.tracks, input.signal, input.cueNative);
  return { outputFormat: alignedSpec.outputFormat, ...ffRes };
}
