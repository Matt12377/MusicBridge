import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';

export interface OneAudioHeaderSpecs {
  readonly sampleRateHz: number | null;
  readonly bitsPerSample: number | null;
  readonly channels: number | null;
  readonly totalFrames: number | null;
  readonly durationMs: number | null;
  readonly bitrateKbps: number | null;
  readonly lossless: boolean;
  readonly codec?: string | null;
}

export type OneAudioHeaderProbeResult =
  | { readonly kind: 'parsed'; readonly header: OneAudioHeaderSpecs }
  | { readonly kind: 'unsupported_wav_codec'; readonly codec: string; readonly audioFormatTag: number | null }
  | { readonly kind: 'unsupported_aiff_codec'; readonly codec: string; readonly compressionType: string | null }
  | { readonly kind: 'unsupported_mp4_codec'; readonly codec: string; readonly sampleEntryType: string | null }
  | { readonly kind: 'missing_or_unreadable' }
  | { readonly kind: 'unparsed' };

const MAX_HEADER_PEEK_BYTES = 8192;
const MAX_WAV_CHUNK_HOPS = 64;
const MAX_MP4_ATOM_HOPS = 128;
const MAX_ID3V2_SKIP_BYTES = 16 * 1024 * 1024;
const MP3_POST_ID3_PEEK_BYTES = 4096;

const WAV_SUBFORMAT_PCM = Buffer.from([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);
const WAV_SUBFORMAT_IEEE_FLOAT = Buffer.from([
  0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

interface ParsedWavFmt {
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly blockAlign: number;
  readonly codec: 'PCM' | 'PCM_FLOAT';
}

type WavFmtProbeOutcome =
  | { readonly ok: true; readonly fmt: ParsedWavFmt }
  | { readonly ok: false; readonly codec: string; readonly audioFormatTag: number | null };

function classifyUnsupportedWavFormatTag(audioFormat: number): string {
  if (audioFormat === 0x0002 || audioFormat === 0x0011 || audioFormat === 0x0020 || audioFormat === 0x0038 || audioFormat === 0x0040) {
    return 'ADPCM';
  }
  if (audioFormat === 0x0006) return 'ALAW';
  if (audioFormat === 0x0007) return 'ULAW';
  if (audioFormat === 0x0031) return 'GSM';
  if (audioFormat === 0x0050) return 'MPEG';
  if (audioFormat === 0x0055) return 'MP3';
  if (audioFormat === 0x00ff || audioFormat === 0x1600 || audioFormat === 0x1602) return 'AAC';
  if (audioFormat === 0x0160 || audioFormat === 0x0161 || audioFormat === 0x0162 || audioFormat === 0x0163) return 'WMA';
  return 'UNKNOWN_WAV';
}

function probeWavFmtChunk(body: Buffer, chunkSize: number): WavFmtProbeOutcome {
  if (chunkSize < 16 || body.byteLength < 16) {
    return { ok: false, codec: 'UNKNOWN_WAV', audioFormatTag: null };
  }
  const audioFormat = body.readUInt16LE(0);
  const channels = body.readUInt16LE(2);
  const sampleRateHz = body.readUInt32LE(4);
  const blockAlign = body.readUInt16LE(12);
  const containerBits = body.readUInt16LE(14);
  if (sampleRateHz <= 0 || channels <= 0 || containerBits <= 0 || blockAlign <= 0) {
    return { ok: false, codec: 'UNKNOWN_WAV', audioFormatTag: audioFormat };
  }

  if (audioFormat === 1) {
    return { ok: true, fmt: { sampleRateHz, channels, bitsPerSample: containerBits, blockAlign, codec: 'PCM' } };
  }
  if (audioFormat === 3) {
    return { ok: true, fmt: { sampleRateHz, channels, bitsPerSample: containerBits, blockAlign, codec: 'PCM_FLOAT' } };
  }
  if (audioFormat === 0xfffe) {
    // WAVE_FORMAT_EXTENSIBLE: must carry 22-byte extension with valid PCM or IEEE Float SubFormat GUID
    if (chunkSize < 40 || body.byteLength < 40) {
      return { ok: false, codec: 'UNKNOWN_WAV', audioFormatTag: audioFormat };
    }
    const validBits = body.readUInt16LE(18);
    const subFormat = body.subarray(24, 40);
    let codec: 'PCM' | 'PCM_FLOAT' | null = null;
    if (subFormat.equals(WAV_SUBFORMAT_PCM)) codec = 'PCM';
    else if (subFormat.equals(WAV_SUBFORMAT_IEEE_FLOAT)) codec = 'PCM_FLOAT';
    else return { ok: false, codec: 'WAVE_EXTENSIBLE_UNKNOWN', audioFormatTag: audioFormat };
    const effectiveBits = validBits > 0 && validBits <= containerBits ? validBits : containerBits;
    return { ok: true, fmt: { sampleRateHz, channels, bitsPerSample: effectiveBits, blockAlign, codec } };
  }
  // Reject non-PCM compressed or unknown WAV formats (ADPCM, A-law, mu-law, MP3-in-WAV, etc.)
  return { ok: false, codec: classifyUnsupportedWavFormatTag(audioFormat), audioFormatTag: audioFormat };
}

function parseWavFmtChunk(body: Buffer, chunkSize: number): ParsedWavFmt | null {
  const outcome = probeWavFmtChunk(body, chunkSize);
  return outcome.ok ? outcome.fmt : null;
}

function finalizeWavSpecs(
  fmt: ParsedWavFmt | null,
  dataBytes: bigint | null,
  dataBodyOffset: bigint | null,
  fileSize?: number,
): OneAudioHeaderSpecs | null {
  if (!fmt) return null;
  let totalFrames: number | null = null;
  if (dataBytes !== null && dataBytes > 0n && fmt.blockAlign > 0) {
    let validDataBytes = true;
    if (typeof fileSize === 'number' && fileSize > 0 && dataBodyOffset !== null) {
      // Guard against corrupt/truncated headers claiming larger data than actual file bytes
      if (dataBodyOffset + dataBytes > BigInt(fileSize)) {
        validDataBytes = false;
      }
    }
    if (validDataBytes) {
      const framesBig = dataBytes / BigInt(fmt.blockAlign);
      if (framesBig > 0n && framesBig <= BigInt(Number.MAX_SAFE_INTEGER)) {
        totalFrames = Number(framesBig);
      }
    }
  }
  const durationMs = totalFrames !== null ? Math.round((totalFrames / fmt.sampleRateHz) * 1000) : null;
  const bitrateKbps = Math.round((fmt.sampleRateHz * fmt.channels * fmt.bitsPerSample) / 1000);
  return {
    sampleRateHz: fmt.sampleRateHz,
    bitsPerSample: fmt.bitsPerSample,
    channels: fmt.channels,
    totalFrames,
    durationMs,
    bitrateKbps,
    lossless: true,
    codec: fmt.codec,
  };
}

type AiffCommParseOutcome =
  | { readonly ok: true; readonly specs: OneAudioHeaderSpecs }
  | { readonly ok: false; readonly codec: string; readonly compressionType: string | null };

function classifyAifcCompression(compressionType: string): { readonly pcm: true } | { readonly pcm: false; readonly codec: string } {
  // Only uncompressed linear PCM 4CCs (`NONE` big-endian, `sowt` little-endian, `twos` two's-complement) are accepted.
  if (compressionType === 'NONE' || compressionType === 'sowt' || compressionType === 'twos') {
    return { pcm: true };
  }
  const upper = compressionType.toUpperCase();
  if (upper === 'FL32' || upper === 'FL64') return { pcm: false, codec: 'PCM_FLOAT' };
  if (upper === 'ULAW') return { pcm: false, codec: 'ULAW' };
  if (upper === 'ALAW') return { pcm: false, codec: 'ALAW' };
  if (upper === 'IMA4') return { pcm: false, codec: 'ADPCM' };
  return { pcm: false, codec: 'COMPRESSED_AIFC' };
}

function parseAiffCommBody(
  formType: 'AIFF' | 'AIFC',
  body: Buffer,
  chunkSize: number,
): AiffCommParseOutcome {
  if (chunkSize < 18 || body.byteLength < 18) {
    return { ok: false, codec: formType === 'AIFC' ? 'UNKNOWN_AIFC' : 'UNKNOWN_AIFF', compressionType: null };
  }
  const channels = body.readUInt16BE(0);
  const numSampleFrames = body.readUInt32BE(2);
  const bitsPerSample = body.readUInt16BE(6);
  const sampleRateHz = parseIeee80Extended(body, 8);
  if (!sampleRateHz || sampleRateHz <= 0 || channels <= 0 || bitsPerSample <= 0) {
    return { ok: false, codec: formType === 'AIFC' ? 'UNKNOWN_AIFC' : 'UNKNOWN_AIFF', compressionType: null };
  }
  if (formType === 'AIFC') {
    if (chunkSize < 22 || body.byteLength < 22) {
      return { ok: false, codec: 'UNKNOWN_AIFC', compressionType: null };
    }
    const compressionType = body.subarray(18, 22).toString('ascii');
    const classified = classifyAifcCompression(compressionType);
    if (!classified.pcm) {
      return { ok: false, codec: classified.codec, compressionType };
    }
  }
  const totalFrames = numSampleFrames > 0 ? numSampleFrames : null;
  const durationMs = totalFrames !== null ? Math.round((totalFrames / sampleRateHz) * 1000) : null;
  const bitrateKbps = Math.round((sampleRateHz * channels * bitsPerSample) / 1000);
  return {
    ok: true,
    specs: { sampleRateHz, bitsPerSample, channels, totalFrames, durationMs, bitrateKbps, lossless: true, codec: 'PCM' },
  };
}

function parseIeee80Extended(buf: Buffer, offset: number): number | null {
  if (offset + 10 > buf.byteLength) return null;
  const expon = ((buf[offset]! & 0x7f) << 8) | buf[offset + 1]!;
  const hiMant = buf.readUInt32BE(offset + 2);
  const loMant = buf.readUInt32BE(offset + 6);
  if (expon === 0 && hiMant === 0 && loMant === 0) return 0;
  if (expon === 0x7fff) return null;
  const exp = expon - 16383;
  const val = hiMant * Math.pow(2, exp - 31) + loMant * Math.pow(2, exp - 63);
  return Number.isFinite(val) && val > 0 ? Math.round(val) : null;
}

function parseMp3FrameFromBuffer(
  buf: Buffer,
  startOffset: number,
  audioDataStart: number,
  fileSize?: number,
): OneAudioHeaderSpecs | null {
  const srTableV1 = [44100, 48000, 32000];
  const srTableV2 = [22050, 24000, 16000];
  const brTableV1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const brTableV2L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const end = Math.min(buf.byteLength - 4, startOffset + MP3_POST_ID3_PEEK_BYTES);
  // 优先跳过有限前置零字节填充，再在有界窗口内定位合法 MPEG Layer III 帧同步头
  let scanStart = Math.max(0, startOffset);
  while (scanStart <= end && buf[scanStart] === 0x00) scanStart += 1;
  for (let i = scanStart; i <= end; i++) {
    const b0 = buf[i]!;
    const b1 = buf[i + 1]!;
    const b2 = buf[i + 2]!;
    const b3 = buf[i + 3]!;
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) continue;
    const versionBits = (b1 >>> 3) & 0x03;
    const layerBits = (b1 >>> 1) & 0x03;
    const brIdx = (b2 >>> 4) & 0x0f;
    const srIdx = (b2 >>> 2) & 0x03;
    if (versionBits === 1 || layerBits !== 1 || brIdx === 0 || brIdx === 15 || srIdx === 3) continue;
    const sampleRateHz =
      versionBits === 3 ? srTableV1[srIdx]! : versionBits === 2 ? srTableV2[srIdx]! : srTableV2[srIdx]! / 2;
    const bitrateKbps = versionBits === 3 ? brTableV1L3[brIdx]! : brTableV2L3[brIdx]!;
    const channelMode = (b3 >>> 6) & 0x03;
    const channels = channelMode === 3 ? 1 : 2;
    const samplesPerFrame = versionBits === 3 ? 1152 : 576;

    // Optional Xing/Info VBR/CBR header directly after side-info gives exact total frame count.
    const sideInfoBytes = versionBits === 3 ? (channels === 1 ? 17 : 32) : (channels === 1 ? 9 : 17);
    const xingOff = i + 4 + sideInfoBytes;
    let totalFrames: number | null = null;
    if (xingOff + 12 <= buf.byteLength) {
      const tag = buf.subarray(xingOff, xingOff + 4).toString('ascii');
      if (tag === 'Xing' || tag === 'Info') {
        const flags = buf.readUInt32BE(xingOff + 4);
        if ((flags & 0x01) !== 0) {
          const mpegFrames = buf.readUInt32BE(xingOff + 8);
          if (mpegFrames > 0) {
            const samples = mpegFrames * samplesPerFrame;
            if (Number.isSafeInteger(samples)) totalFrames = samples;
          }
        }
      }
    }
    const durationMs =
      totalFrames !== null
        ? Math.round((totalFrames / sampleRateHz) * 1000)
        : bitrateKbps > 0 && typeof fileSize === 'number' && fileSize > audioDataStart
          ? Math.round(((fileSize - audioDataStart) * 8) / bitrateKbps)
          : null;
    const effectiveBitrateKbps =
      durationMs && durationMs > 0 && typeof fileSize === 'number' && fileSize > audioDataStart && totalFrames !== null
        ? Math.round(((fileSize - audioDataStart) * 8) / durationMs)
        : bitrateKbps;
    return {
      sampleRateHz,
      bitsPerSample: null,
      channels,
      totalFrames,
      durationMs,
      bitrateKbps: effectiveBitrateKbps,
      lossless: false,
      codec: 'MP3',
    };
  }
  return null;
}

function getId3v2AudioOffset(buf: Buffer): number | null {
  if (buf.byteLength < 10 || buf.subarray(0, 3).toString('ascii') !== 'ID3') return null;
  if (buf[3]! === 0xff || buf[4]! === 0xff) return null;
  if ((buf[6]! | buf[7]! | buf[8]! | buf[9]!) & 0x80) return null;
  const tagSize =
    ((buf[6]! & 0x7f) << 21) |
    ((buf[7]! & 0x7f) << 14) |
    ((buf[8]! & 0x7f) << 7) |
    (buf[9]! & 0x7f);
  const footerSize = (buf[5]! & 0x10) !== 0 ? 10 : 0;
  return 10 + tagSize + footerSize;
}

type IsoBmffProbeOutcome =
  | { readonly kind: 'parsed'; readonly header: OneAudioHeaderSpecs }
  | { readonly kind: 'unsupported_mp4_codec'; readonly codec: string; readonly sampleEntryType: string | null }
  | { readonly kind: 'unparsed' };

interface IsoBmffBoxReader {
  readonly fileSize: number;
  readAt(offset: number, length: number): Promise<Buffer> | Buffer;
}

function isIsoBmffSignature(buf: Buffer): boolean {
  return buf.byteLength >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
}

function parseAlacSpecificConfigFromStsd(
  stsdPayload: Buffer,
  mdhdTimescale: number | null,
  mdhdDuration: number | null,
  fileSize?: number,
): IsoBmffProbeOutcome {
  // FullBox: version(1) + flags(3) + entry_count(4) = 8 bytes
  if (stsdPayload.byteLength < 16) return { kind: 'unparsed' };
  const entryCount = stsdPayload.readUInt32BE(4);
  if (entryCount < 1) return { kind: 'unparsed' };

  let offset = 8;
  let firstUnsupported: { codec: string; sampleEntryType: string } | null = null;
  for (let i = 0; i < Math.min(entryCount, 8) && offset + 8 <= stsdPayload.byteLength; i++) {
    const entrySize = stsdPayload.readUInt32BE(offset);
    if (entrySize < 8 || offset + entrySize > stsdPayload.byteLength) break;
    const sampleType = stsdPayload.subarray(offset + 4, offset + 8).toString('ascii');
    if (sampleType === 'alac') {
      // AudioSampleEntry header is 36 bytes (8 box hdr + 6 reserved + 2 dataRefIdx + 8 reserved +
      // 2 channels + 2 sampleSize + 4 preDefined/reserved + 4 sampleRateFixed16_16),
      // followed by child 'alac' FullBox (8 box hdr + 4 version/flags + 24-byte ALACSpecificConfig).
      const entryEnd = offset + entrySize;
      let sampleRateHz: number | null = null;
      let bitsPerSample: number | null = null;
      let channels: number | null = null;
      let avgBitRate = 0;

      // Scan child boxes inside the 'alac' sample entry for the inner 'alac' magic cookie box.
      let childOff = offset + 36;
      while (childOff + 8 <= entryEnd) {
        const cSize = stsdPayload.readUInt32BE(childOff);
        const cType = stsdPayload.subarray(childOff + 4, childOff + 8).toString('ascii');
        if (cSize < 8 || childOff + cSize > entryEnd) break;
        if (cType === 'alac' && cSize >= 36 && childOff + 36 <= entryEnd) {
          // Magic cookie starts at childOff + 12 (after 8-byte box hdr + 4-byte version/flags):
          // [0..3] frameLength, [4] compatibleVersion, [5] bitDepth, [6..8] pb/mb/kb,
          // [9] numChannels, [10..11] maxRun, [12..15] maxFrameBytes, [16..19] avgBitRate, [20..23] sampleRate
          const cfgOff = childOff + 12;
          bitsPerSample = stsdPayload[cfgOff + 5]!;
          channels = stsdPayload[cfgOff + 9]!;
          avgBitRate = stsdPayload.readUInt32BE(cfgOff + 16);
          sampleRateHz = stsdPayload.readUInt32BE(cfgOff + 20);
          break;
        }
        childOff += cSize;
      }

      // Fallback to AudioSampleEntry fields only if inner 'alac' cookie lacked values
      if ((sampleRateHz === null || sampleRateHz <= 0) && offset + 36 <= entryEnd) {
        const srFixed = stsdPayload.readUInt32BE(offset + 32) >>> 16;
        if (srFixed > 0) sampleRateHz = srFixed;
      }
      if ((channels === null || channels <= 0) && offset + 26 <= entryEnd) {
        const ch = stsdPayload.readUInt16BE(offset + 24);
        if (ch > 0 && ch <= 8) channels = ch;
      }
      if ((bitsPerSample === null || bitsPerSample <= 0) && offset + 28 <= entryEnd) {
        const bd = stsdPayload.readUInt16BE(offset + 26);
        if (bd > 0 && bd <= 64) bitsPerSample = bd;
      }

      if (
        sampleRateHz !== null &&
        sampleRateHz > 0 &&
        bitsPerSample !== null &&
        bitsPerSample > 0 &&
        bitsPerSample <= 64 &&
        channels !== null &&
        channels > 0 &&
        channels <= 8
      ) {
        let totalFrames: number | null = null;
        let durationMs: number | null = null;
        if (mdhdTimescale !== null && mdhdTimescale > 0 && mdhdDuration !== null && mdhdDuration > 0) {
          durationMs = Math.round((mdhdDuration / mdhdTimescale) * 1000);
          const computedFrames =
            mdhdTimescale === sampleRateHz
              ? mdhdDuration
              : Math.round((mdhdDuration / mdhdTimescale) * sampleRateHz);
          if (computedFrames > 0 && Number.isSafeInteger(computedFrames)) {
            totalFrames = computedFrames;
          }
        }
        const bitrateKbps =
          avgBitRate > 0
            ? Math.round(avgBitRate / 1000)
            : durationMs && durationMs > 0 && typeof fileSize === 'number' && fileSize > 0
              ? Math.round((fileSize * 8) / durationMs)
              : null;
        return {
          kind: 'parsed',
          header: {
            sampleRateHz,
            bitsPerSample,
            channels,
            totalFrames,
            durationMs,
            bitrateKbps,
            lossless: true,
            codec: 'ALAC',
          },
        };
      }
      return { kind: 'unparsed' };
    }

    if (sampleType === 'mp4a') {
      firstUnsupported ??= { codec: 'AAC', sampleEntryType: 'mp4a' };
    } else if (
      sampleType === 'ac-3' ||
      sampleType === 'ec-3' ||
      sampleType === 'Opus' ||
      sampleType === 'fLaC' ||
      sampleType === 'samr' ||
      sampleType === 'sawb' ||
      sampleType === '.mp3'
    ) {
      firstUnsupported ??= {
        codec: sampleType === 'Opus' ? 'OPUS' : sampleType === 'ac-3' ? 'AC3' : sampleType === 'ec-3' ? 'EAC3' : 'COMPRESSED_MP4',
        sampleEntryType: sampleType,
      };
    }
    offset += entrySize;
  }

  if (firstUnsupported) {
    return {
      kind: 'unsupported_mp4_codec',
      codec: firstUnsupported.codec,
      sampleEntryType: firstUnsupported.sampleEntryType,
    };
  }
  return { kind: 'unparsed' };
}

function parseMdhdBoxPayload(payload: Buffer): { timescale: number | null; duration: number | null } {
  if (payload.byteLength < 20) return { timescale: null, duration: null };
  const version = payload[0]!;
  if (version === 0 && payload.byteLength >= 20) {
    const timescale = payload.readUInt32BE(12);
    const duration = payload.readUInt32BE(16);
    return {
      timescale: timescale > 0 ? timescale : null,
      duration: duration > 0 ? duration : null,
    };
  }
  if (version === 1 && payload.byteLength >= 32) {
    const timescale = payload.readUInt32BE(20);
    const durBig = payload.readBigUInt64BE(24);
    const duration = durBig > 0n && durBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(durBig) : null;
    return {
      timescale: timescale > 0 ? timescale : null,
      duration,
    };
  }
  return { timescale: null, duration: null };
}

function walkIsoBmffSync(
  readSlice: (offset: number, length: number) => Buffer,
  fileSize: number,
): IsoBmffProbeOutcome {
  let hops = 0;
  const readBoxHeader = (offset: number, limitEnd: number): { type: string; bodyStart: number; boxEnd: number } | null => {
    if (hops >= MAX_MP4_ATOM_HOPS || offset + 8 > limitEnd) return null;
    hops += 1;
    const hdr = readSlice(offset, Math.min(16, limitEnd - offset));
    if (hdr.byteLength < 8) return null;
    const size32 = hdr.readUInt32BE(0);
    const type = hdr.subarray(4, 8).toString('ascii');
    let bodyStart = offset + 8;
    let boxSize: number;
    if (size32 === 0) {
      boxSize = limitEnd - offset;
    } else if (size32 === 1) {
      if (hdr.byteLength < 16) return null;
      const big = hdr.readBigUInt64BE(8);
      if (big < 16n || big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      boxSize = Number(big);
      bodyStart = offset + 16;
    } else if (size32 >= 8) {
      boxSize = size32;
    } else {
      return null;
    }
    const boxEnd = Math.min(limitEnd, offset + boxSize);
    if (boxEnd <= offset || bodyStart > boxEnd) return null;
    return { type, bodyStart, boxEnd };
  };

  const inspectMdia = (start: number, end: number): IsoBmffProbeOutcome => {
    let mdhdTimescale: number | null = null;
    let mdhdDuration: number | null = null;
    let minfRange: { start: number; end: number } | null = null;
    let cursor = start;
    while (cursor + 8 <= end && hops < MAX_MP4_ATOM_HOPS) {
      const box = readBoxHeader(cursor, end);
      if (!box) break;
      if (box.type === 'mdhd') {
        const len = Math.min(36, box.boxEnd - box.bodyStart);
        const parsed = parseMdhdBoxPayload(readSlice(box.bodyStart, len));
        mdhdTimescale = parsed.timescale;
        mdhdDuration = parsed.duration;
      } else if (box.type === 'minf') {
        minfRange = { start: box.bodyStart, end: box.boxEnd };
      }
      cursor = box.boxEnd;
    }
    if (!minfRange) return { kind: 'unparsed' };
    let stblRange: { start: number; end: number } | null = null;
    cursor = minfRange.start;
    while (cursor + 8 <= minfRange.end && hops < MAX_MP4_ATOM_HOPS) {
      const box = readBoxHeader(cursor, minfRange.end);
      if (!box) break;
      if (box.type === 'stbl') {
        stblRange = { start: box.bodyStart, end: box.boxEnd };
        break;
      }
      cursor = box.boxEnd;
    }
    if (!stblRange) return { kind: 'unparsed' };
    cursor = stblRange.start;
    while (cursor + 8 <= stblRange.end && hops < MAX_MP4_ATOM_HOPS) {
      const box = readBoxHeader(cursor, stblRange.end);
      if (!box) break;
      if (box.type === 'stsd') {
        const len = Math.min(512, box.boxEnd - box.bodyStart);
        return parseAlacSpecificConfigFromStsd(readSlice(box.bodyStart, len), mdhdTimescale, mdhdDuration, fileSize);
      }
      cursor = box.boxEnd;
    }
    return { kind: 'unparsed' };
  };

  let topOff = 0;
  let seenFtyp = false;
  let unsupportedFallback: IsoBmffProbeOutcome | null = null;
  while (topOff + 8 <= fileSize && hops < MAX_MP4_ATOM_HOPS) {
    const box = readBoxHeader(topOff, fileSize);
    if (!box) break;
    if (box.type === 'ftyp') {
      seenFtyp = true;
    } else if (box.type === 'moov') {
      let moovOff = box.bodyStart;
      while (moovOff + 8 <= box.boxEnd && hops < MAX_MP4_ATOM_HOPS) {
        const child = readBoxHeader(moovOff, box.boxEnd);
        if (!child) break;
        if (child.type === 'trak') {
          let trakOff = child.bodyStart;
          while (trakOff + 8 <= child.boxEnd && hops < MAX_MP4_ATOM_HOPS) {
            const tChild = readBoxHeader(trakOff, child.boxEnd);
            if (!tChild) break;
            if (tChild.type === 'mdia') {
              const res = inspectMdia(tChild.bodyStart, tChild.boxEnd);
              if (res.kind === 'parsed') return res;
              if (res.kind === 'unsupported_mp4_codec') unsupportedFallback ??= res;
              break;
            }
            trakOff = tChild.boxEnd;
          }
        }
        moovOff = child.boxEnd;
      }
      return unsupportedFallback ?? { kind: 'unparsed' };
    }
    topOff = box.boxEnd;
  }
  return seenFtyp && unsupportedFallback ? unsupportedFallback : { kind: 'unparsed' };
}

async function walkIsoBmffAsync(handle: FileHandle, fileSize: number): Promise<IsoBmffProbeOutcome> {
  let hops = 0;
  const readSlice = async (offset: number, length: number): Promise<Buffer> => {
    if (length <= 0 || offset < 0 || offset >= fileSize) return Buffer.alloc(0);
    const toRead = Math.min(length, fileSize - offset);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, offset);
    return buf.subarray(0, bytesRead);
  };
  const readBoxHeader = async (
    offset: number,
    limitEnd: number,
  ): Promise<{ type: string; bodyStart: number; boxEnd: number } | null> => {
    if (hops >= MAX_MP4_ATOM_HOPS || offset + 8 > limitEnd) return null;
    hops += 1;
    const hdr = await readSlice(offset, Math.min(16, limitEnd - offset));
    if (hdr.byteLength < 8) return null;
    const size32 = hdr.readUInt32BE(0);
    const type = hdr.subarray(4, 8).toString('ascii');
    let bodyStart = offset + 8;
    let boxSize: number;
    if (size32 === 0) {
      boxSize = limitEnd - offset;
    } else if (size32 === 1) {
      if (hdr.byteLength < 16) return null;
      const big = hdr.readBigUInt64BE(8);
      if (big < 16n || big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      boxSize = Number(big);
      bodyStart = offset + 16;
    } else if (size32 >= 8) {
      boxSize = size32;
    } else {
      return null;
    }
    const boxEnd = Math.min(limitEnd, offset + boxSize);
    if (boxEnd <= offset || bodyStart > boxEnd) return null;
    return { type, bodyStart, boxEnd };
  };

  const inspectMdia = async (start: number, end: number): Promise<IsoBmffProbeOutcome> => {
    let mdhdTimescale: number | null = null;
    let mdhdDuration: number | null = null;
    let minfRange: { start: number; end: number } | null = null;
    let cursor = start;
    while (cursor + 8 <= end && hops < MAX_MP4_ATOM_HOPS) {
      const box = await readBoxHeader(cursor, end);
      if (!box) break;
      if (box.type === 'mdhd') {
        const len = Math.min(36, box.boxEnd - box.bodyStart);
        const parsed = parseMdhdBoxPayload(await readSlice(box.bodyStart, len));
        mdhdTimescale = parsed.timescale;
        mdhdDuration = parsed.duration;
      } else if (box.type === 'minf') {
        minfRange = { start: box.bodyStart, end: box.boxEnd };
      }
      cursor = box.boxEnd;
    }
    if (!minfRange) return { kind: 'unparsed' };
    let stblRange: { start: number; end: number } | null = null;
    cursor = minfRange.start;
    while (cursor + 8 <= minfRange.end && hops < MAX_MP4_ATOM_HOPS) {
      const box = await readBoxHeader(cursor, minfRange.end);
      if (!box) break;
      if (box.type === 'stbl') {
        stblRange = { start: box.bodyStart, end: box.boxEnd };
        break;
      }
      cursor = box.boxEnd;
    }
    if (!stblRange) return { kind: 'unparsed' };
    cursor = stblRange.start;
    while (cursor + 8 <= stblRange.end && hops < MAX_MP4_ATOM_HOPS) {
      const box = await readBoxHeader(cursor, stblRange.end);
      if (!box) break;
      if (box.type === 'stsd') {
        const len = Math.min(512, box.boxEnd - box.bodyStart);
        return parseAlacSpecificConfigFromStsd(await readSlice(box.bodyStart, len), mdhdTimescale, mdhdDuration, fileSize);
      }
      cursor = box.boxEnd;
    }
    return { kind: 'unparsed' };
  };

  let topOff = 0;
  let seenFtyp = false;
  let unsupportedFallback: IsoBmffProbeOutcome | null = null;
  while (topOff + 8 <= fileSize && hops < MAX_MP4_ATOM_HOPS) {
    const box = await readBoxHeader(topOff, fileSize);
    if (!box) break;
    if (box.type === 'ftyp') {
      seenFtyp = true;
    } else if (box.type === 'moov') {
      let moovOff = box.bodyStart;
      while (moovOff + 8 <= box.boxEnd && hops < MAX_MP4_ATOM_HOPS) {
        const child = await readBoxHeader(moovOff, box.boxEnd);
        if (!child) break;
        if (child.type === 'trak') {
          let trakOff = child.bodyStart;
          while (trakOff + 8 <= child.boxEnd && hops < MAX_MP4_ATOM_HOPS) {
            const tChild = await readBoxHeader(trakOff, child.boxEnd);
            if (!tChild) break;
            if (tChild.type === 'mdia') {
              const res = await inspectMdia(tChild.bodyStart, tChild.boxEnd);
              if (res.kind === 'parsed') return res;
              if (res.kind === 'unsupported_mp4_codec') unsupportedFallback ??= res;
              break;
            }
            trakOff = tChild.boxEnd;
          }
        }
        moovOff = child.boxEnd;
      }
      return unsupportedFallback ?? { kind: 'unparsed' };
    }
    topOff = box.boxEnd;
  }
  return seenFtyp && unsupportedFallback ? unsupportedFallback : { kind: 'unparsed' };
}

/**
 * Pure bounded audio header parser (`<= 8 KiB` prefix) for FLAC, WAV, AIFF, ISO-BMFF/ALAC, DSF, and MP3.
 * Never reads or decodes whole audio streams; returns `null` if container signature is missing/invalid.
 */
export function parseAudioHeaderBuffer(
  buf: Buffer,
  formatHint: string,
  fileSize?: number,
): OneAudioHeaderSpecs | null {
  const hint = formatHint.trim().toUpperCase();

  // 1. FLAC STREAMINFO (mandatory first metadata block, 42 bytes; also supports ID3v2-prefixed FLAC)
  const id3FlacOffset = buf.byteLength >= 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33
    ? (getId3v2AudioOffset(buf) ?? -1)
    : 0;
  if (
    id3FlacOffset >= 0 &&
    id3FlacOffset + 42 <= buf.byteLength &&
    buf[id3FlacOffset] === 0x66 &&
    buf[id3FlacOffset + 1] === 0x4c &&
    buf[id3FlacOffset + 2] === 0x61 &&
    buf[id3FlacOffset + 3] === 0x43
  ) {
    const flacBuf = id3FlacOffset === 0 ? buf : buf.subarray(id3FlacOffset);
    const blockType = flacBuf[4]! & 0x7f;
    const blockLen = (flacBuf[5]! << 16) | (flacBuf[6]! << 8) | flacBuf[7]!;
    if (blockType === 0 && blockLen === 34) {
      const b18 = flacBuf[18]!;
      const b19 = flacBuf[19]!;
      const b20 = flacBuf[20]!;
      const b21 = flacBuf[21]!;
      const sampleRateHz = (b18 << 12) | (b19 << 4) | (b20 >>> 4);
      const channels = ((b20 >>> 1) & 0x07) + 1;
      const bitsPerSample = (((b20 & 0x01) << 4) | (b21 >>> 4)) + 1;
      const totalSamples = (b21 & 0x0f) * 4_294_967_296 + flacBuf.readUInt32BE(22);
      if (sampleRateHz > 0 && channels > 0 && bitsPerSample > 0) {
        const totalFrames = totalSamples > 0 && Number.isSafeInteger(totalSamples) ? totalSamples : null;
        const durationMs = totalFrames !== null ? Math.round((totalFrames / sampleRateHz) * 1000) : null;
        const bitrateKbps =
          durationMs && durationMs > 0 && typeof fileSize === 'number' && fileSize > 0
            ? Math.round((fileSize * 8) / durationMs)
            : null;
        return { sampleRateHz, bitsPerSample, channels, totalFrames, durationMs, bitrateKbps, lossless: true, codec: 'FLAC' };
      }
    }
    return null;
  }

  // 2. RIFF / RF64 WAVE (`fmt ` + optional `ds64` + `data` chunk within buffer)
  if (
    buf.byteLength >= 12 &&
    (buf.subarray(0, 4).toString('ascii') === 'RIFF' || buf.subarray(0, 4).toString('ascii') === 'RF64') &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    const isRf64 = buf.subarray(0, 4).toString('ascii') === 'RF64';
    let offset = 12;
    let fmt: ParsedWavFmt | null = null;
    let fmtSeen = false;
    let rf64DataSize: bigint | null = null;
    let dataBytes: bigint | null = null;
    let dataBodyOffset: bigint | null = null;
    let hops = 0;
    while (offset + 8 <= buf.byteLength && hops < MAX_WAV_CHUNK_HOPS) {
      hops++;
      const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
      const chunkSize = buf.readUInt32LE(offset + 4);
      const bodyStart = offset + 8;
      if (chunkId === 'ds64' && isRf64 && chunkSize >= 28 && bodyStart + 28 <= buf.byteLength) {
        rf64DataSize = buf.readBigUInt64LE(bodyStart + 8);
      } else if (chunkId === 'fmt ') {
        fmtSeen = true;
        const available = Math.min(chunkSize, buf.byteLength - bodyStart);
        fmt = parseWavFmtChunk(buf.subarray(bodyStart, bodyStart + available), chunkSize);
        if (!fmt) return null;
      } else if (chunkId === 'data') {
        dataBytes = chunkSize === 0xffffffff && rf64DataSize !== null ? rf64DataSize : BigInt(chunkSize);
        dataBodyOffset = BigInt(bodyStart);
        if (fmtSeen) break;
      }
      const paddedSize =
        chunkId === 'data' && chunkSize === 0xffffffff && rf64DataSize !== null
          ? Number(rf64DataSize + (rf64DataSize & 1n))
          : chunkSize + (chunkSize & 1);
      const next = bodyStart + paddedSize;
      if (!Number.isSafeInteger(next) || next <= offset) break;
      offset = next;
    }
    return finalizeWavSpecs(fmt, dataBytes, dataBodyOffset, fileSize);
  }

  // 3. FORM AIFF / AIFC (`COMM` chunk)
  if (
    buf.byteLength >= 38 &&
    buf.subarray(0, 4).toString('ascii') === 'FORM' &&
    (buf.subarray(8, 12).toString('ascii') === 'AIFF' || buf.subarray(8, 12).toString('ascii') === 'AIFC')
  ) {
    const formType = buf.subarray(8, 12).toString('ascii') as 'AIFF' | 'AIFC';
    let offset = 12;
    let hops = 0;
    while (offset + 8 <= buf.byteLength && hops < MAX_WAV_CHUNK_HOPS) {
      hops += 1;
      const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
      const chunkSize = buf.readUInt32BE(offset + 4);
      const bodyStart = offset + 8;
      if (chunkId === 'COMM') {
        const minLen = formType === 'AIFC' ? 22 : 18;
        if (chunkSize < minLen || bodyStart + minLen > buf.byteLength) return null;
        const outcome = parseAiffCommBody(formType, buf.subarray(bodyStart, bodyStart + Math.min(chunkSize, 32)), chunkSize);
        return outcome.ok ? outcome.specs : null;
      }
      const next = bodyStart + chunkSize + (chunkSize & 1);
      if (next <= offset) break;
      offset = next;
    }
    return null;
  }

  // 4. ISO-BMFF / MP4 / M4A (`ftyp` + `moov` within buffer, strictly ALAC lossless vs AAC/lossy rejection)
  if (isIsoBmffSignature(buf)) {
    const outcome = walkIsoBmffSync(
      (off, len) => buf.subarray(off, Math.min(buf.byteLength, off + len)),
      buf.byteLength,
    );
    return outcome.kind === 'parsed' ? outcome.header : null;
  }

  // 5. DSF (`DSD ` + `fmt `)
  if (
    buf.byteLength >= 80 &&
    buf.subarray(0, 4).toString('ascii') === 'DSD ' &&
    buf.subarray(28, 32).toString('ascii') === 'fmt '
  ) {
    const channels = buf.readUInt32LE(52);
    const sampleRateHz = buf.readUInt32LE(56);
    const bitsPerSample = buf.readUInt32LE(60);
    const sampleCount = Number(buf.readBigUInt64LE(64));
    if (sampleRateHz > 0 && channels > 0 && bitsPerSample > 0) {
      const totalFrames = sampleCount > 0 && Number.isSafeInteger(sampleCount) ? sampleCount : null;
      const durationMs = totalFrames !== null ? Math.round((totalFrames / sampleRateHz) * 1000) : null;
      return { sampleRateHz, bitsPerSample, channels, totalFrames, durationMs, bitrateKbps: null, lossless: true };
    }
    return null;
  }

  // 6. MP3 (optional ID3v2 prefix skip + MPEG-1/2/2.5 Layer III frame header + optional Xing/Info VBR)
  if (hint === 'MP3' || hint === 'MPEG') {
    const id3Offset = getId3v2AudioOffset(buf) ?? 0;
    if (id3Offset < buf.byteLength) {
      return parseMp3FrameFromBuffer(buf, id3Offset, id3Offset, fileSize);
    }
  }

  return null;
}

/**
 * Bounded RIFF/RF64 chunk-skipping WAV parser for files where preceding metadata chunks
 * (`id3 `, `LIST`, `bext`, `JUNK`, embedded artwork, etc.) push `fmt ` or `data` past 8 KiB.
 * Reads ONLY 8-byte chunk headers + `fmt `/`ds64` payloads (<= 64 hops, zero audio payload reads).
 */
async function readWavHeaderChunkedAsync(handle: FileHandle, fileSize: number): Promise<OneAudioHeaderSpecs | null> {
  const head = Buffer.allocUnsafe(12);
  const { bytesRead: headRead } = await handle.read(head, 0, 12, 0);
  if (headRead < 12) return null;
  const sig = head.subarray(0, 4).toString('ascii');
  if ((sig !== 'RIFF' && sig !== 'RF64') || head.subarray(8, 12).toString('ascii') !== 'WAVE') return null;
  const isRf64 = sig === 'RF64';

  const chunkHdr = Buffer.allocUnsafe(8);
  let offset = 12;
  let fmt: ParsedWavFmt | null = null;
  let fmtSeen = false;
  let rf64DataSize: bigint | null = null;
  let dataBytes: bigint | null = null;
  let dataBodyOffset: bigint | null = null;

  for (let hops = 0; hops < MAX_WAV_CHUNK_HOPS && offset + 8 <= fileSize; hops++) {
    const { bytesRead } = await handle.read(chunkHdr, 0, 8, offset);
    if (bytesRead < 8) break;
    const chunkId = chunkHdr.subarray(0, 4).toString('ascii');
    const chunkSize = chunkHdr.readUInt32LE(4);
    const bodyStart = offset + 8;

    if (chunkId === 'ds64' && isRf64 && chunkSize >= 28 && bodyStart + 28 <= fileSize) {
      const ds64Buf = Buffer.allocUnsafe(28);
      const { bytesRead: r } = await handle.read(ds64Buf, 0, 28, bodyStart);
      if (r >= 28) rf64DataSize = ds64Buf.readBigUInt64LE(8);
    } else if (chunkId === 'fmt ') {
      fmtSeen = true;
      const toRead = Math.min(chunkSize, 64, Math.max(0, fileSize - bodyStart));
      if (toRead < 16) return null;
      const fmtBuf = Buffer.allocUnsafe(toRead);
      const { bytesRead: r } = await handle.read(fmtBuf, 0, toRead, bodyStart);
      fmt = parseWavFmtChunk(fmtBuf.subarray(0, r), chunkSize);
      if (!fmt) return null;
      if (dataBytes !== null) break;
    } else if (chunkId === 'data') {
      dataBytes = chunkSize === 0xffffffff && rf64DataSize !== null ? rf64DataSize : BigInt(chunkSize);
      dataBodyOffset = BigInt(bodyStart);
      if (fmtSeen) break;
    }

    const paddedSize =
      chunkId === 'data' && chunkSize === 0xffffffff && rf64DataSize !== null
        ? Number(rf64DataSize + (rf64DataSize & 1n))
        : chunkSize + (chunkSize & 1);
    const next = bodyStart + paddedSize;
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
  }
  return finalizeWavSpecs(fmt, dataBytes, dataBodyOffset, fileSize);
}

function probeWavHeaderChunkedSync(fd: number, fileSize: number): OneAudioHeaderProbeResult {
  const head = Buffer.allocUnsafe(12);
  if (readSync(fd, head, 0, 12, 0) < 12) return { kind: 'unparsed' };
  const sig = head.subarray(0, 4).toString('ascii');
  if ((sig !== 'RIFF' && sig !== 'RF64') || head.subarray(8, 12).toString('ascii') !== 'WAVE') {
    return { kind: 'unparsed' };
  }
  const isRf64 = sig === 'RF64';

  const chunkHdr = Buffer.allocUnsafe(8);
  let offset = 12;
  let fmt: ParsedWavFmt | null = null;
  let fmtSeen = false;
  let rf64DataSize: bigint | null = null;
  let dataBytes: bigint | null = null;
  let dataBodyOffset: bigint | null = null;

  for (let hops = 0; hops < MAX_WAV_CHUNK_HOPS && offset + 8 <= fileSize; hops++) {
    if (readSync(fd, chunkHdr, 0, 8, offset) < 8) break;
    const chunkId = chunkHdr.subarray(0, 4).toString('ascii');
    const chunkSize = chunkHdr.readUInt32LE(4);
    const bodyStart = offset + 8;

    if (chunkId === 'ds64' && isRf64 && chunkSize >= 28 && bodyStart + 28 <= fileSize) {
      const ds64Buf = Buffer.allocUnsafe(28);
      if (readSync(fd, ds64Buf, 0, 28, bodyStart) >= 28) rf64DataSize = ds64Buf.readBigUInt64LE(8);
    } else if (chunkId === 'fmt ') {
      fmtSeen = true;
      const toRead = Math.min(chunkSize, 64, Math.max(0, fileSize - bodyStart));
      if (toRead < 16) {
        return { kind: 'unsupported_wav_codec', codec: 'UNKNOWN_WAV', audioFormatTag: null };
      }
      const fmtBuf = Buffer.allocUnsafe(toRead);
      const r = readSync(fd, fmtBuf, 0, toRead, bodyStart);
      const outcome = probeWavFmtChunk(fmtBuf.subarray(0, r), chunkSize);
      if (!outcome.ok) {
        return { kind: 'unsupported_wav_codec', codec: outcome.codec, audioFormatTag: outcome.audioFormatTag };
      }
      fmt = outcome.fmt;
      if (dataBytes !== null) break;
    } else if (chunkId === 'data') {
      dataBytes = chunkSize === 0xffffffff && rf64DataSize !== null ? rf64DataSize : BigInt(chunkSize);
      dataBodyOffset = BigInt(bodyStart);
      if (fmtSeen) break;
    }

    const paddedSize =
      chunkId === 'data' && chunkSize === 0xffffffff && rf64DataSize !== null
        ? Number(rf64DataSize + (rf64DataSize & 1n))
        : chunkSize + (chunkSize & 1);
    const next = bodyStart + paddedSize;
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
  }
  const finalized = finalizeWavSpecs(fmt, dataBytes, dataBodyOffset, fileSize);
  if (finalized) return { kind: 'parsed', header: finalized };
  return { kind: 'unsupported_wav_codec', codec: 'UNKNOWN_WAV', audioFormatTag: null };
}

/**
 * Bounded FORM AIFF/AIFC chunk-skipping parser for files with large preceding chunks (e.g., `ID3 `/`ANNO`)
 * or AIFC compression classification (`NONE`/`sowt`/`twos` only).
 */
async function readAiffHeaderChunkedAsync(handle: FileHandle, fileSize: number): Promise<OneAudioHeaderSpecs | null> {
  if (fileSize < 38) return null;
  const head = Buffer.allocUnsafe(12);
  const { bytesRead } = await handle.read(head, 0, 12, 0);
  if (bytesRead < 12 || head.subarray(0, 4).toString('ascii') !== 'FORM') return null;
  const formTag = head.subarray(8, 12).toString('ascii');
  if (formTag !== 'AIFF' && formTag !== 'AIFC') return null;
  const formType = formTag as 'AIFF' | 'AIFC';

  const hdr = Buffer.allocUnsafe(8);
  let offset = 12;
  for (let hops = 0; hops < MAX_WAV_CHUNK_HOPS && offset + 8 <= fileSize; hops++) {
    const r = await handle.read(hdr, 0, 8, offset);
    if (r.bytesRead < 8) break;
    const chunkId = hdr.subarray(0, 4).toString('ascii');
    const chunkSize = hdr.readUInt32BE(4);
    const bodyStart = offset + 8;
    if (chunkId === 'COMM') {
      const readLen = Math.min(chunkSize, 32, fileSize - bodyStart);
      if (readLen < (formType === 'AIFC' ? 22 : 18)) return null;
      const body = Buffer.allocUnsafe(readLen);
      const cr = await handle.read(body, 0, readLen, bodyStart);
      if (cr.bytesRead < (formType === 'AIFC' ? 22 : 18)) return null;
      const outcome = parseAiffCommBody(formType, body.subarray(0, cr.bytesRead), chunkSize);
      return outcome.ok ? outcome.specs : null;
    }
    const next = bodyStart + chunkSize + (chunkSize & 1);
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
  }
  return null;
}

function probeAiffHeaderChunkedSync(fd: number, fileSize: number): OneAudioHeaderProbeResult {
  if (fileSize < 38) return { kind: 'unparsed' };
  const head = Buffer.allocUnsafe(12);
  if (readSync(fd, head, 0, 12, 0) < 12 || head.subarray(0, 4).toString('ascii') !== 'FORM') {
    return { kind: 'unparsed' };
  }
  const formTag = head.subarray(8, 12).toString('ascii');
  if (formTag !== 'AIFF' && formTag !== 'AIFC') return { kind: 'unparsed' };
  const formType = formTag as 'AIFF' | 'AIFC';

  const hdr = Buffer.allocUnsafe(8);
  let offset = 12;
  for (let hops = 0; hops < MAX_WAV_CHUNK_HOPS && offset + 8 <= fileSize; hops++) {
    if (readSync(fd, hdr, 0, 8, offset) < 8) break;
    const chunkId = hdr.subarray(0, 4).toString('ascii');
    const chunkSize = hdr.readUInt32BE(4);
    const bodyStart = offset + 8;
    if (chunkId === 'COMM') {
      const minLen = formType === 'AIFC' ? 22 : 18;
      const readLen = Math.min(chunkSize, 32, fileSize - bodyStart);
      if (readLen < minLen) {
        return { kind: 'unsupported_aiff_codec', codec: formType === 'AIFC' ? 'UNKNOWN_AIFC' : 'UNKNOWN_AIFF', compressionType: null };
      }
      const body = Buffer.allocUnsafe(readLen);
      const got = readSync(fd, body, 0, readLen, bodyStart);
      if (got < minLen) {
        return { kind: 'unsupported_aiff_codec', codec: formType === 'AIFC' ? 'UNKNOWN_AIFC' : 'UNKNOWN_AIFF', compressionType: null };
      }
      const outcome = parseAiffCommBody(formType, body.subarray(0, got), chunkSize);
      if (!outcome.ok) {
        return { kind: 'unsupported_aiff_codec', codec: outcome.codec, compressionType: outcome.compressionType };
      }
      return { kind: 'parsed', header: outcome.specs };
    }
    const next = bodyStart + chunkSize + (chunkSize & 1);
    if (!Number.isSafeInteger(next) || next <= offset) break;
    offset = next;
  }
  return { kind: 'unsupported_aiff_codec', codec: formType === 'AIFC' ? 'UNKNOWN_AIFC' : 'UNKNOWN_AIFF', compressionType: null };
}

/**
 * Reads a bounded audio header from an already-opened FileHandle.
 * Uses bounded chunk-header skipping for WAV and AIFF/AIFC files so large preceding metadata chunks never miss `fmt `/`data`/`COMM`.
 */
export async function readOriginalAudioHeader(
  handle: FileHandle,
  formatHint: string,
  fileSize?: number,
): Promise<OneAudioHeaderSpecs | null> {
  const effectiveSize = typeof fileSize === 'number' && fileSize > 0 ? fileSize : (await handle.stat()).size;
  const toRead = Math.min(MAX_HEADER_PEEK_BYTES, effectiveSize);
  if (toRead < 16) return null;
  const buf = Buffer.allocUnsafe(toRead);
  const { bytesRead } = await handle.read(buf, 0, toRead, 0);
  if (bytesRead < 16) return null;
  const slice = buf.subarray(0, bytesRead);
  const parsed = parseAudioHeaderBuffer(slice, formatHint, effectiveSize);
  const isWavSignature =
    bytesRead >= 12 &&
    (slice.subarray(0, 4).toString('ascii') === 'RIFF' || slice.subarray(0, 4).toString('ascii') === 'RF64') &&
    slice.subarray(8, 12).toString('ascii') === 'WAVE';
  if (isWavSignature && (parsed === null || parsed.totalFrames === null) && effectiveSize > MAX_HEADER_PEEK_BYTES) {
    return readWavHeaderChunkedAsync(handle, effectiveSize);
  }
  const isAiffSignature =
    bytesRead >= 12 &&
    slice.subarray(0, 4).toString('ascii') === 'FORM' &&
    (slice.subarray(8, 12).toString('ascii') === 'AIFF' || slice.subarray(8, 12).toString('ascii') === 'AIFC');
  if (isAiffSignature && parsed === null && effectiveSize > MAX_HEADER_PEEK_BYTES) {
    return readAiffHeaderChunkedAsync(handle, effectiveSize);
  }
  if (isIsoBmffSignature(slice)) {
    if (parsed !== null) return parsed;
    const mp4Outcome = await walkIsoBmffAsync(handle, effectiveSize);
    return mp4Outcome.kind === 'parsed' ? mp4Outcome.header : null;
  }
  const hintUpper = formatHint.trim().toUpperCase();
  if (parsed === null) {
    const id3Offset = getId3v2AudioOffset(slice);
    if (id3Offset !== null && id3Offset < effectiveSize && id3Offset <= MAX_ID3V2_SKIP_BYTES) {
      if (hintUpper === 'FLAC' || hintUpper === '') {
        const flacPeekLen = Math.min(64, effectiveSize - id3Offset);
        if (flacPeekLen >= 42) {
          const flacBuf = Buffer.allocUnsafe(flacPeekLen);
          const { bytesRead: fr } = await handle.read(flacBuf, 0, flacPeekLen, id3Offset);
          if (fr >= 42 && flacBuf.subarray(0, 4).toString('ascii') === 'fLaC') {
            const flacParsed = parseAudioHeaderBuffer(flacBuf.subarray(0, fr), 'FLAC', effectiveSize);
            if (flacParsed) return flacParsed;
          }
        }
      }
      if ((hintUpper === 'MP3' || hintUpper === 'MPEG') && id3Offset >= bytesRead) {
        const peekLen = Math.min(MP3_POST_ID3_PEEK_BYTES, effectiveSize - id3Offset);
        if (peekLen >= 4) {
          const frameBuf = Buffer.allocUnsafe(peekLen);
          const { bytesRead: fr } = await handle.read(frameBuf, 0, peekLen, id3Offset);
          if (fr >= 4) {
            return parseMp3FrameFromBuffer(frameBuf.subarray(0, fr), 0, id3Offset, effectiveSize);
          }
        }
      }
    }
  }
  return parsed;
}

/**
 * Bounded synchronous header probe (`<= 8 KiB` + bounded WAV chunk skip, `O_NOFOLLOW`, root containment check).
 * Explicitly distinguishes verified PCM/PCM_FLOAT (`parsed`), verified non-PCM/compressed/unknown WAV (`unsupported_wav_codec`),
 * and missing/unreadable files (`missing_or_unreadable`) so missing files preserve `409 source_unavailable`
 * and non-PCM/Float/unknown WAVs are NEVER coerced to `'PCM'`.
 */
export function probeOriginalAudioHeaderFromAuthorizedPathSync(
  sourceRootPath: string,
  relativePath: string,
  formatHint: string,
): OneAudioHeaderProbeResult {
  if (!sourceRootPath || !relativePath || relativePath.startsWith('/') || relativePath.includes('\0')) {
    return { kind: 'missing_or_unreadable' };
  }
  const normalizedRel = path.posix.normalize(relativePath.replace(/\\/gu, '/'));
  if (normalizedRel === '..' || normalizedRel.startsWith('../') || normalizedRel.includes('/../')) {
    return { kind: 'missing_or_unreadable' };
  }
  let fd: number | undefined;
  try {
    const rootReal = realpathSync(sourceRootPath);
    const candidate = path.resolve(rootReal, normalizedRel);
    const relFromRoot = path.relative(rootReal, candidate);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      return { kind: 'missing_or_unreadable' };
    }
    const info = lstatSync(candidate);
    if (!info.isFile() || info.isSymbolicLink()) return { kind: 'missing_or_unreadable' };
    const fileReal = realpathSync(candidate);
    const relReal = path.relative(rootReal, fileReal);
    if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
      return { kind: 'missing_or_unreadable' };
    }
    fd = openSync(fileReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return { kind: 'missing_or_unreadable' };
    if (st.size < 16) return { kind: 'unparsed' };
    const toRead = Math.min(MAX_HEADER_PEEK_BYTES, st.size);
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, 0);
    if (bytesRead < 16) return { kind: 'unparsed' };
    const slice = buf.subarray(0, bytesRead);
    const parsed = parseAudioHeaderBuffer(slice, formatHint, st.size);
    const isWavSignature =
      bytesRead >= 12 &&
      (slice.subarray(0, 4).toString('ascii') === 'RIFF' || slice.subarray(0, 4).toString('ascii') === 'RF64') &&
      slice.subarray(8, 12).toString('ascii') === 'WAVE';
    if (isWavSignature) {
      if (parsed !== null && parsed.totalFrames !== null) {
        return { kind: 'parsed', header: parsed };
      }
      // Run bounded chunk-skipping WAV probe to either resolve late `fmt `/`data` chunks (e.g. >8 KiB `id3 ` prefix)
      // OR accurately classify unsupported `wFormatTag` / unknown EXTENSIBLE SubFormat / corrupt `fmt ` chunk!
      return probeWavHeaderChunkedSync(fd, st.size);
    }
    const isAiffSignature =
      bytesRead >= 12 &&
      slice.subarray(0, 4).toString('ascii') === 'FORM' &&
      (slice.subarray(8, 12).toString('ascii') === 'AIFF' || slice.subarray(8, 12).toString('ascii') === 'AIFC');
    if (isAiffSignature) {
      if (parsed !== null) {
        return { kind: 'parsed', header: parsed };
      }
      return probeAiffHeaderChunkedSync(fd, st.size);
    }
    if (isIsoBmffSignature(slice)) {
      if (parsed !== null) {
        return { kind: 'parsed', header: parsed };
      }
      return walkIsoBmffSync((off, len) => {
        if (len <= 0 || off < 0 || off >= st.size) return Buffer.alloc(0);
        const toReadLen = Math.min(len, st.size - off);
        const b = Buffer.allocUnsafe(toReadLen);
        const r = readSync(fd!, b, 0, toReadLen, off);
        return b.subarray(0, r);
      }, st.size);
    }
    const hintUpper = formatHint.trim().toUpperCase();
    if (parsed === null) {
      const id3Offset = getId3v2AudioOffset(slice);
      if (id3Offset !== null && id3Offset < st.size && id3Offset <= MAX_ID3V2_SKIP_BYTES) {
        if (hintUpper === 'FLAC' || hintUpper === '') {
          const flacPeekLen = Math.min(64, st.size - id3Offset);
          if (flacPeekLen >= 42) {
            const flacBuf = Buffer.allocUnsafe(flacPeekLen);
            const fr = readSync(fd, flacBuf, 0, flacPeekLen, id3Offset);
            if (fr >= 42 && flacBuf.subarray(0, 4).toString('ascii') === 'fLaC') {
              const flacParsed = parseAudioHeaderBuffer(flacBuf.subarray(0, fr), 'FLAC', st.size);
              if (flacParsed) return { kind: 'parsed', header: flacParsed };
            }
          }
        }
        if ((hintUpper === 'MP3' || hintUpper === 'MPEG') && id3Offset >= bytesRead) {
          const peekLen = Math.min(MP3_POST_ID3_PEEK_BYTES, st.size - id3Offset);
          if (peekLen >= 4) {
            const frameBuf = Buffer.allocUnsafe(peekLen);
            const fr = readSync(fd, frameBuf, 0, peekLen, id3Offset);
            if (fr >= 4) {
              const mp3Parsed = parseMp3FrameFromBuffer(frameBuf.subarray(0, fr), 0, id3Offset, st.size);
              if (mp3Parsed) return { kind: 'parsed', header: mp3Parsed };
            }
          }
        }
      }
    }
    if (parsed !== null) {
      return { kind: 'parsed', header: parsed };
    }
    return { kind: 'unparsed' };
  } catch {
    return { kind: 'missing_or_unreadable' };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Bounded synchronous header-only peek (`<= 8 KiB` + bounded WAV chunk skip, `O_NOFOLLOW`, root containment check).
 * Used strictly as an authorized fallback when DB scan technical facts are absent.
 */
export function readOriginalAudioHeaderFromAuthorizedPathSync(
  sourceRootPath: string,
  relativePath: string,
  formatHint: string,
): OneAudioHeaderSpecs | null {
  const probed = probeOriginalAudioHeaderFromAuthorizedPathSync(sourceRootPath, relativePath, formatHint);
  return probed.kind === 'parsed' ? probed.header : null;
}
