import fs from 'node:fs/promises';
import path from 'node:path';

export interface ParsedAudioHeader {
  durationMs: number;
  sampleRate?: number;
  bitDepth?: number;
  channels?: number;
}

async function readAudioPayloadHead(
  filePath: string,
  maxBytes = 65_536,
): Promise<{ buf: Buffer; fileSize: number; payloadOffset: number } | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return null;

    // 自动跳过文件头部可能超过 64KB 的 ID3v2（含嵌入大封面）标签，最多跳过 3 层嵌套 ID3
    let payloadOffset = 0;
    const hdr10 = Buffer.allocUnsafe(10);
    for (let layer = 0; layer < 3 && payloadOffset + 10 < stat.size; layer += 1) {
      const { bytesRead: hRead } = await handle.read(hdr10, 0, 10, payloadOffset);
      if (hRead < 10 || hdr10.subarray(0, 3).toString('ascii') !== 'ID3') break;
      const flags = hdr10[5]!;
      const id3Body =
        ((hdr10[6]! & 0x7f) << 21)
        | ((hdr10[7]! & 0x7f) << 14)
        | ((hdr10[8]! & 0x7f) << 7)
        | (hdr10[9]! & 0x7f);
      const footerLen = (flags & 0x10) !== 0 ? 10 : 0;
      const nextOffset = payloadOffset + 10 + id3Body + footerLen;
      if (nextOffset <= payloadOffset || nextOffset >= stat.size) break;
      payloadOffset = nextOffset;
    }

    const remaining = stat.size - payloadOffset;
    const toRead = Math.min(remaining, maxBytes);
    if (toRead <= 0) return null;
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, payloadOffset);
    return { buf: buf.subarray(0, bytesRead), fileSize: stat.size, payloadOffset };
  } catch {
    return null;
  } finally {
    try {
      await handle?.close();
    } catch {
      // ignore close errors
    }
  }
}

function parseWavHeader(buf: Buffer, fileSize: number, payloadOffset = 0): ParsedAudioHeader | null {
  if (buf.length < 44) return null;
  const riff = buf.subarray(0, 4).toString('ascii');
  if ((riff !== 'RIFF' && riff !== 'RF64') || buf.subarray(8, 12).toString('ascii') !== 'WAVE') return null;

  let offset = 12;
  let sampleRate = 0;
  let byteRate = 0;
  let channels = 0;
  let bitDepth = 0;
  let dataSize = 0;
  let rf64DataSize = 0;

  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (id === 'ds64' && bodyStart + 16 <= buf.length) {
      rf64DataSize = Number(buf.readBigUInt64LE(bodyStart + 8));
    } else if (id === 'fmt ' && bodyStart + 16 <= buf.length) {
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      byteRate = buf.readUInt32LE(bodyStart + 8);
      bitDepth = buf.readUInt16LE(bodyStart + 14);
    } else if (id === 'data') {
      dataSize = size === 0xffffffff && rf64DataSize > 0 ? rf64DataSize : size;
      // 某些工具写的 WAV data chunk 头超过实际文件余量，做合理钳位
      const remaining = Math.max(0, fileSize - (payloadOffset + bodyStart));
      if (dataSize === 0 || dataSize > remaining + 4096) dataSize = remaining;
      break;
    }
    const advance = size + (size & 1);
    if (advance <= 0 || bodyStart + advance > buf.length) {
      // 若 chunk 超过已读头部，跳过并估算
      if (id === 'data') {
        dataSize = Math.max(0, fileSize - (payloadOffset + bodyStart));
        break;
      }
      offset = bodyStart + advance;
      if (offset >= buf.length) break;
    } else {
      offset = bodyStart + advance;
    }
  }

  if (byteRate <= 0 && sampleRate > 0 && channels > 0 && bitDepth > 0) {
    byteRate = Math.round(sampleRate * channels * (bitDepth / 8));
  }
  if (byteRate <= 0) return null;
  if (dataSize <= 0) dataSize = Math.max(0, fileSize - payloadOffset - 44);
  const durationMs = Math.round((dataSize / byteRate) * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 24 * 3600 * 1000) return null;
  return {
    durationMs,
    ...(sampleRate > 0 ? { sampleRate } : {}),
    ...(bitDepth > 0 ? { bitDepth } : {}),
    ...(channels > 0 ? { channels } : {}),
  };
}

function parseFlacHeader(buf: Buffer): ParsedAudioHeader | null {
  let offset = 0;
  // 兼容前置 ID3v2 标签的 FLAC
  if (buf.length >= 10 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    const id3Size =
      ((buf[6]! & 0x7f) << 21)
      | ((buf[7]! & 0x7f) << 14)
      | ((buf[8]! & 0x7f) << 7)
      | (buf[9]! & 0x7f);
    offset = 10 + id3Size;
  }
  if (offset + 42 > buf.length || buf.subarray(offset, offset + 4).toString('ascii') !== 'fLaC') return null;
  const blockType = buf[offset + 4]! & 0x7f;
  const blockLen = buf.readUIntBE(offset + 5, 3);
  if (blockType !== 0 || blockLen < 34 || offset + 8 + 34 > buf.length) return null;
  const info = buf.subarray(offset + 8, offset + 8 + 34);
  const bits = info.readBigUInt64BE(10);
  const sampleRate = Number((bits >> 44n) & 0xfffffn);
  const channels = Number((bits >> 41n) & 0x7n) + 1;
  const bitDepth = Number((bits >> 36n) & 0x1fn) + 1;
  const totalSamples = Number(bits & 0xfffffffffn);
  if (sampleRate <= 0 || totalSamples <= 0) return null;
  const durationMs = Math.round((totalSamples / sampleRate) * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return { durationMs, sampleRate, bitDepth, channels };
}

function parseDsfHeader(buf: Buffer): ParsedAudioHeader | null {
  if (buf.length < 80 || buf.subarray(0, 4).toString('ascii') !== 'DSD ') return null;
  const fmtPos = 28;
  if (buf.subarray(fmtPos, fmtPos + 4).toString('ascii') !== 'fmt ') return null;
  const channels = buf.readUInt32LE(fmtPos + 24);
  const sampleRate = buf.readUInt32LE(fmtPos + 28);
  const bitDepth = buf.readUInt32LE(fmtPos + 32);
  const sampleCount = Number(buf.readBigUInt64LE(fmtPos + 36));
  if (sampleRate <= 0 || sampleCount <= 0) return null;
  const durationMs = Math.round((sampleCount / sampleRate) * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return { durationMs, sampleRate, bitDepth: bitDepth || 1, channels };
}

function parseDffHeader(buf: Buffer, fileSize: number): ParsedAudioHeader | null {
  if (buf.length < 64 || buf.subarray(0, 4).toString('ascii') !== 'FRM8') return null;
  if (buf.subarray(12, 16).toString('ascii') !== 'DSD ') return null;
  let offset = 16;
  let sampleRate = 0;
  let channels = 0;
  let dsdDataBytes = 0;
  while (offset + 12 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = Number(buf.readBigUInt64BE(offset + 4));
    const bodyStart = offset + 12;
    if (id === 'PROP' && bodyStart + 4 <= buf.length && buf.subarray(bodyStart, bodyStart + 4).toString('ascii') === 'SND ') {
      let sub = bodyStart + 4;
      const propEnd = Math.min(buf.length, bodyStart + chunkSize);
      while (sub + 12 <= propEnd) {
        const sid = buf.subarray(sub, sub + 4).toString('ascii');
        const ssize = Number(buf.readBigUInt64BE(sub + 4));
        const sbody = sub + 12;
        if (sid === 'FS  ' && sbody + 4 <= propEnd) {
          sampleRate = buf.readUInt32BE(sbody);
        } else if (sid === 'CHNL' && sbody + 2 <= propEnd) {
          channels = buf.readUInt16BE(sbody);
        }
        if (ssize < 0) break;
        sub = sbody + ssize;
      }
    } else if (id === 'DSD ') {
      dsdDataBytes = chunkSize > 0 ? chunkSize : Math.max(0, fileSize - bodyStart);
      break;
    }
    if (chunkSize < 0) break;
    offset = bodyStart + chunkSize;
  }
  if (sampleRate <= 0 || channels <= 0 || dsdDataBytes <= 0) return null;
  // 1-bit DSD: totalSamplesPerChannel = (dsdDataBytes * 8) / channels
  const durationMs = Math.round(((dsdDataBytes * 8) / (channels * sampleRate)) * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return { durationMs, sampleRate, bitDepth: 1, channels };
}

function parseAiffHeader(buf: Buffer): ParsedAudioHeader | null {
  if (buf.length < 44 || buf.subarray(0, 4).toString('ascii') !== 'FORM') return null;
  const formType = buf.subarray(8, 12).toString('ascii');
  if (formType !== 'AIFF' && formType !== 'AIFC') return null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32BE(offset + 4);
    const body = offset + 8;
    if (id === 'COMM' && body + 18 <= buf.length) {
      const channels = buf.readUInt16BE(body);
      const frames = buf.readUInt32BE(body + 2);
      const bitDepth = buf.readUInt16BE(body + 6);
      // IEEE 80-bit extended float sampleRate at body+8..body+17
      const exp = ((buf[body + 8]! & 0x7f) << 8) | buf[body + 9]!;
      const hiMant = buf.readUInt32BE(body + 10);
      const sampleRate = exp > 0 ? Math.round(hiMant * 2 ** (exp - 16383 - 31)) : 0;
      if (sampleRate > 0 && frames > 0) {
        const durationMs = Math.round((frames / sampleRate) * 1000);
        if (durationMs > 0) return { durationMs, sampleRate, bitDepth, channels };
      }
      return null;
    }
    const advance = size + (size & 1);
    if (advance <= 0) break;
    offset = body + advance;
  }
  return null;
}

function parseApeHeader(buf: Buffer): ParsedAudioHeader | null {
  if (buf.length < 76 || buf.subarray(0, 4).toString('ascii') !== 'MAC ') return null;
  const version = buf.readUInt16LE(4);
  if (version >= 3980) {
    const descBytes = buf.readUInt32LE(8);
    const hdrPos = descBytes >= 52 && descBytes + 24 <= buf.length ? descBytes : 52;
    const blocksPerFrame = buf.readUInt32LE(hdrPos + 4);
    const finalFrameBlocks = buf.readUInt32LE(hdrPos + 8);
    const totalFrames = buf.readUInt32LE(hdrPos + 12);
    const bitDepth = buf.readUInt16LE(hdrPos + 16);
    const channels = buf.readUInt16LE(hdrPos + 18);
    const sampleRate = buf.readUInt32LE(hdrPos + 20);
    if (sampleRate <= 0 || totalFrames <= 0) return null;
    const totalBlocks = (totalFrames - 1) * blocksPerFrame + finalFrameBlocks;
    const durationMs = Math.round((totalBlocks / sampleRate) * 1000);
    if (durationMs > 0) return { durationMs, sampleRate, bitDepth, channels };
  }
  return null;
}

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000, 0];

function parseMp3Header(buf: Buffer, fileSize: number, payloadOffset = 0): ParsedAudioHeader | null {
  let offset = 0;
  if (buf.length >= 10 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    const id3Size =
      ((buf[6]! & 0x7f) << 21)
      | ((buf[7]! & 0x7f) << 14)
      | ((buf[8]! & 0x7f) << 7)
      | (buf[9]! & 0x7f);
    offset = 10 + id3Size;
  }
  const scanEnd = Math.min(buf.length - 4, offset + 32_768);
  for (let i = Math.max(0, offset); i < scanEnd; i += 1) {
    const b0 = buf[i]!;
    const b1 = buf[i + 1]!;
    const b2 = buf[i + 2]!;
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
    const versionBits = (b1 >> 3) & 3;
    const layerBits = (b1 >> 1) & 3;
    const bitrateIdx = (b2 >> 4) & 0xf;
    const srIdx = (b2 >> 2) & 3;
    if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) continue;
    const sampleRate = versionBits === 3 ? MPEG1_SAMPLE_RATES[srIdx]! : Math.round(MPEG1_SAMPLE_RATES[srIdx]! / 2);
    const bitrateKbps = MPEG1_L3_BITRATES[bitrateIdx]!;
    const channels = ((buf[i + 3]! >> 6) & 3) === 3 ? 1 : 2;
    if (sampleRate <= 0 || bitrateKbps <= 0) continue;
    // Check Xing / Info VBR frame count
    const sideInfoLen = versionBits === 3 ? (channels === 1 ? 17 : 32) : (channels === 1 ? 9 : 17);
    const xingPos = i + 4 + sideInfoLen;
    if (xingPos + 12 <= buf.length) {
      const tag = buf.subarray(xingPos, xingPos + 4).toString('ascii');
      if (tag === 'Xing' || tag === 'Info') {
        const flags = buf.readUInt32BE(xingPos + 4);
        if ((flags & 1) !== 0) {
          const totalFrames = buf.readUInt32BE(xingPos + 8);
          const samplesPerFrame = versionBits === 3 ? 1152 : 576;
          const durationMs = Math.round(((totalFrames * samplesPerFrame) / sampleRate) * 1000);
          if (durationMs > 0) return { durationMs, sampleRate, channels };
        }
      }
    }
    const audioBytes = Math.max(0, fileSize - (payloadOffset + i));
    const durationMs = Math.round((audioBytes * 8) / bitrateKbps);
    if (durationMs > 0 && durationMs < 24 * 3600 * 1000) {
      return { durationMs, sampleRate, channels };
    }
  }
  return null;
}

function parseMp4Header(buf: Buffer): ParsedAudioHeader | null {
  const mvhdIdx = buf.indexOf(Buffer.from('mvhd'));
  if (mvhdIdx < 0 || mvhdIdx + 24 > buf.length) return null;
  const version = buf[mvhdIdx + 4]!;
  if (version === 0 && mvhdIdx + 24 <= buf.length) {
    const timescale = buf.readUInt32BE(mvhdIdx + 16);
    const duration = buf.readUInt32BE(mvhdIdx + 20);
    if (timescale > 0 && duration > 0) {
      return { durationMs: Math.round((duration / timescale) * 1000) };
    }
  } else if (version === 1 && mvhdIdx + 36 <= buf.length) {
    const timescale = buf.readUInt32BE(mvhdIdx + 24);
    const duration = Number(buf.readBigUInt64BE(mvhdIdx + 28));
    if (timescale > 0 && duration > 0) {
      return { durationMs: Math.round((duration / timescale) * 1000) };
    }
  }
  return null;
}

async function parseMp4DurationFromFile(filePath: string, fileSize: number): Promise<ParsedAudioHeader | null> {
  // R6 #10: 受限分块定位顶层 ISO BMFF box（跳过前置 mdat），只读少量 box 头与 moov 前部，零解码、零全文件读取
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const hdr = Buffer.allocUnsafe(16);
    let pos = 0;
    for (let step = 0; step < 64 && pos + 8 <= fileSize; step += 1) {
      const { bytesRead } = await handle.read(hdr, 0, Math.min(16, fileSize - pos), pos);
      if (bytesRead < 8) break;
      const size32 = hdr.readUInt32BE(0);
      const boxType = hdr.subarray(4, 8).toString('ascii');
      let boxSize: number;
      let headerLen = 8;
      if (size32 === 1) {
        if (bytesRead < 16) break;
        const big = hdr.readBigUInt64BE(8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) break;
        boxSize = Number(big);
        headerLen = 16;
      } else if (size32 === 0) {
        boxSize = fileSize - pos;
      } else {
        boxSize = size32;
      }
      if (!Number.isFinite(boxSize) || boxSize < headerLen || pos + boxSize > fileSize + 8) break;
      if (boxType === 'moov') {
        const readLen = Math.min(boxSize, 1_048_576, fileSize - pos);
        const moovBuf = Buffer.allocUnsafe(readLen);
        const { bytesRead: mRead } = await handle.read(moovBuf, 0, readLen, pos);
        if (mRead > 0) {
          return parseMp4Header(moovBuf.subarray(0, mRead));
        }
        return null;
      }
      pos += boxSize;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * 极速只读音频文件头解析器：自动跳过大于 64KB 的前置 ID3v2 封面标签，
 * 按真实文件魔数优先分发（兼容错写扩展名的文件），MP4/M4A 支持受限顶层 box 寻址读取后置 moov/mvhd，零解码、零写盘、绝不转码。
 */
export async function parseAudioHeaderDuration(filePath: string): Promise<ParsedAudioHeader | null> {
  const head = await readAudioPayloadHead(filePath, 65_536);
  if (!head) return null;
  const { buf, fileSize, payloadOffset } = head;

  // 1. 优先按真实文件魔数分发（兼容前置 ID3v2 的 WAV/FLAC 或扩展名写错为 .wav 的真实 FLAC）
  if (buf.length >= 12) {
    const m4 = buf.subarray(0, 4).toString('ascii');
    if (m4 === 'fLaC') return parseFlacHeader(buf);
    if ((m4 === 'RIFF' || m4 === 'RF64') && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
      return parseWavHeader(buf, fileSize, payloadOffset);
    }
    if (m4 === 'DSD ') return parseDsfHeader(buf);
    if (m4 === 'FRM8') return parseDffHeader(buf, fileSize);
    if (m4 === 'FORM') return parseAiffHeader(buf);
    if (m4 === 'MAC ') return parseApeHeader(buf);
    if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
      return parseMp4Header(buf) ?? (await parseMp4DurationFromFile(filePath, fileSize));
    }
  }

  // 2. 回退到按扩展名解析（MP3 / M4A / MP4 等无固定 4 字节魔数的封装）
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.wav':
    case '.wave':
      return parseWavHeader(buf, fileSize, payloadOffset) ?? parseMp3Header(buf, fileSize, payloadOffset);
    case '.flac':
      return parseFlacHeader(buf);
    case '.dsf':
      return parseDsfHeader(buf);
    case '.dff':
      return parseDffHeader(buf, fileSize);
    case '.aiff':
    case '.aif':
      return parseAiffHeader(buf);
    case '.ape':
      return parseApeHeader(buf);
    case '.mp3':
      return parseMp3Header(buf, fileSize, payloadOffset);
    case '.m4a':
    case '.mp4':
    case '.m4b':
      return parseMp4Header(buf) ?? (await parseMp4DurationFromFile(filePath, fileSize));
    default:
      return null;
  }
}
