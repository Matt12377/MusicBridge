import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Phase 0 · 发烧友硬证据只读提取器（零源文件改动、零 fileRevision 影响）
 *
 * 从现有只读数据源提取高确定性发行身份线索：
 * 1. 标准 CD TOC → MusicBrainz DiscID（RFC SHA-1 + URL-safe Base64）与 FreeDB/CDDB DiscID；
 * 2. CUE 表中的 CATALOG（条码）、ISRC、REM DISCID/DATE/GENRE 与完整曲目帧表；
 * 3. 同目录 EAC / XLD / CUETools 抓轨 `.log` 中的精确 CD TOC 扇区起止表与 AccurateRip ID；
 * 4. 音频标签与目录中的扩展硬标识符（MUSICBRAINZ_* UUID、ISRC、BARCODE、LABEL、CATALOGNUMBER、MEDIA、COUNTRY 与古典角色标签）。
 */

export interface CdTocSpec {
  readonly firstTrack: number;
  readonly lastTrack: number;
  readonly leadoutSector: number;
  /** 1-based track LBA offsets WITH the standard 150-sector (2-second) CD pregap included. */
  readonly trackOffsets: readonly number[];
}

export interface ComputedDiscIds {
  readonly toc: CdTocSpec;
  readonly musicBrainzDiscId: string;
  readonly cddbDiscId: string;
  readonly totalDurationSeconds: number;
  readonly origin?: 'riplog_exact' | 'cue_estimated';
}

export interface CueHardEvidenceTrack {
  readonly trackNumber: number;
  readonly file?: string;
  readonly title?: string;
  readonly performer?: string;
  readonly isrc?: string;
  readonly index01Frames: number;
  readonly index00Frames?: number;
  readonly durationSeconds?: number;
}

export interface CueHardEvidence {
  readonly fileName?: string;
  readonly encoding: 'utf-8' | 'gb18030' | 'big5';
  readonly barcode?: string;
  readonly discIdHint?: string;
  readonly albumTitle?: string;
  readonly albumPerformer?: string;
  readonly year?: number;
  readonly genre?: string;
  readonly comment?: string;
  readonly fileCount: number;
  readonly referencedFiles?: readonly string[];
  /** 在多个 FILE 段中重复出现的同一源文件名（分轨端必拒，识别阶段提前预警并禁自动定版） */
  readonly duplicateSourceFileRefs?: readonly string[];
  /** 同源文件内重复出现相同 INDEX 01 帧起点的曲目次数 */
  readonly duplicateSourceOffsetCount?: number;
  /** 分轨安全分类：可提取资料 / 可参与认版 / 可安全分轨 明确分层 */
  readonly splitSafetyStatus?: 'safe_single_image' | 'safe_multi_file' | 'unsafe_duplicate_source_file';
  readonly tracks: readonly CueHardEvidenceTrack[];
  readonly computedDiscIds?: ComputedDiscIds;
}

export interface RipLogTocTrack {
  readonly trackNumber: number;
  readonly startTime: string;
  readonly durationSeconds: number;
  readonly startSector: number;
  readonly endSector: number;
}

export interface RipLogHardEvidence {
  readonly fileName: string;
  readonly ripper: 'eac' | 'xld' | 'cuetools' | 'unknown';
  readonly albumHeader?: string;
  readonly accurateRipId?: string;
  readonly tracks: readonly RipLogTocTrack[];
  readonly computedDiscIds?: ComputedDiscIds;
}

export interface TrackExtendedHardTags {
  readonly musicBrainzAlbumId?: string;
  readonly musicBrainzReleaseGroupId?: string;
  readonly musicBrainzRecordingId?: string;
  readonly musicBrainzArtistIds: readonly string[];
  readonly barcode?: string;
  readonly label?: string;
  readonly catalogNumber?: string;
  readonly isrc?: string;
  readonly media?: string;
  readonly releaseCountry?: string;
  readonly discSubtitle?: string;
  readonly composer?: string;
  readonly conductor?: string;
  readonly orchestra?: string;
  readonly work?: string;
  readonly movement?: string;
  readonly movementNumber?: number;
  readonly folderCatalogHint?: string;
  readonly folderEditionHints: readonly string[];
}

export interface ReleaseHardEvidence {
  readonly evidenceFingerprint: string;
  readonly musicBrainzAlbumId?: string;
  readonly musicBrainzReleaseGroupId?: string;
  readonly discIds: readonly ComputedDiscIds[];
  readonly barcodes: readonly string[];
  readonly labels: readonly string[];
  readonly catalogNumbers: readonly string[];
  readonly isrcs: readonly { trackNumber?: number; trackId?: string; isrc: string }[];
  readonly media?: string;
  readonly releaseCountry?: string;
  readonly editionHints: readonly string[];
  readonly cueEvidence: readonly CueHardEvidence[];
  readonly ripLogs: readonly RipLogHardEvidence[];
  readonly hasClassicalTags: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ISRC_RE = /^[A-Z]{2}[A-Z0-9]{3}\d{2}\d{5}$/u;
const BARCODE_DIGITS_RE = /^\d{8,14}$/u;
const MAX_RIP_LOG_BYTES = 512 * 1024;
const MAX_RIP_LOG_FILES = 4;

// 发烧友实体压盘与经典厂牌目录号正则（严格要求 字母前缀 + 分隔/数字，避免误把年份或歌名当作目录号）
const AUDIOPHILE_CATNO_PATTERNS: readonly RegExp[] = [
  /\b(T113[- ]?\d{2}(?:[- ]\d{2})?)\b/iu,
  /\b((?:CP32|CP35|CP28|32DP|35DP|38DP|28DP|32XD|35XD|32VD|35VD|32JC|35JC|CA32|CA35|CA38|TOCP|TOCT|SRCL|SRCS|SICP|UCCG|UCCD|UCCU|UICY|WPCR|WPCS|PHCP|POCP|POCH|PCCD|KICP|KICC|BVCP|BVCM|BVCC|AVCD|ESCA|MHCL|PCCA|VICP|VDP|H33P|H32P|3112|30CH|25CP|30CP|FHCF|FLCF|CT32|D32Y|D35Y|D32P|D35P)[- ]?\d{3,6})\b/iu,
  /\b((?:FIM|XRCD|K2HD|LPCD|AQCD|HQCD|SHM|UHQCD|SACD)[ -]?(?:M|CD|SACD)?[- ]?\d{2,5}[A-Z]?)\b/iu,
  /\b((?:DECCA|DG|PHILIPS|EMI|SONY|RCA|CBS|WEA|POLYGRAM|POLYDOR|ROCK|UFO|WARNER|UNIVERSAL|CINEPOLY|CAPITAL|CROWN|NEW\s+CENTURY)\s+[A-Z0-9]{2,6}[- ]?\d{3,6}(?:[- ]\d)?)\b/iu,
  /\b([A-Z]{2,5}[- ]\d{4,6}(?:[- ]\d{1,2})?)\b/u,
];

const FOLDER_EDITION_TOKEN_RE =
  /(?:首版|头版|頭版|再版|复刻|復刻|胶圈|膠圈|银圈|銀圈|三洋|天龙|天龍|东芝|東芝|日版|港版|台版|美版|欧版|歐版|引进版|引進版|新加坡版|马来西亚版|馬來西亞版|台湾首版|台灣首版|香港首版|限量版|纸盒版|紙盒版|T113[- ]?\d{2}|LPCD\d*|K2HD|XRCD\d*|SHM-?CD|UHQCD|HQCD|MQA|SACD|DSD\d*|24K金碟|黑胶|黑膠|Remaster(?:ed)?|Deluxe|Anniversary|Special\s+Edition|Bonus\s+Tracks?)/iu;

const NON_CATNO_PREFIX_RE =
  /^(?:CD|DISC|DISK|TRACK|FLAC|WAV|APE|DSD|MP3|AAC|ALAC|M4A|PCM|BIT|KHZ|HZ|VOL|NO|PART|LP|EP|OST|HQ|HD|HI|UTF|ISO|CUE|LOG|JPG|PNG|BPM|YEAR|BWV|OP|KV|HOB|RV|HWV|TWV|WOO|SZ)$/iu;

function hexUpper(n: number, width: number): string {
  return Math.max(0, Math.floor(n)).toString(16).toUpperCase().padStart(width, '0');
}

function digitSum(n: number): number {
  let sum = 0;
  let v = Math.max(0, Math.floor(n));
  while (v > 0) {
    sum += v % 10;
    v = Math.floor(v / 10);
  }
  return sum;
}

/**
 * 计算标准 MusicBrainz DiscID 与 FreeDB/CDDB DiscID。
 * 遵循 MusicBrainz 官方规范：
 *   SHA1( "%02X%02X%08X" + 99 * "%08X" ) -> Base64('+'->'.', '/'->'_', '='->'-')
 */
export function computeCdDiscIds(toc: CdTocSpec): ComputedDiscIds | null {
  const { firstTrack, lastTrack, leadoutSector, trackOffsets } = toc;
  if (
    !Number.isSafeInteger(firstTrack) ||
    !Number.isSafeInteger(lastTrack) ||
    firstTrack < 1 ||
    lastTrack < firstTrack ||
    lastTrack > 99
  ) {
    return null;
  }
  const expectedCount = lastTrack - firstTrack + 1;
  if (trackOffsets.length !== expectedCount) return null;
  if (!Number.isSafeInteger(leadoutSector) || leadoutSector <= 150) return null;

  let prev = 149;
  for (const off of trackOffsets) {
    if (!Number.isSafeInteger(off) || off <= prev || off >= leadoutSector) return null;
    prev = off;
  }

  let preimage = hexUpper(firstTrack, 2) + hexUpper(lastTrack, 2) + hexUpper(leadoutSector, 8);
  for (let i = 0; i < 99; i++) {
    const off = i < trackOffsets.length ? trackOffsets[i]! : 0;
    preimage += hexUpper(off, 8);
  }

  const sha1Base64 = createHash('sha1').update(preimage, 'ascii').digest('base64');
  const musicBrainzDiscId = sha1Base64.replace(/\+/gu, '.').replace(/\//gu, '_').replace(/=/gu, '-');

  // Standard FreeDB/CDDB DiscID
  let n = 0;
  for (const off of trackOffsets) {
    n += digitSum(Math.floor(off / 75));
  }
  const totalSeconds = Math.max(1, Math.floor(leadoutSector / 75) - Math.floor(trackOffsets[0]! / 75));
  const cddbInt = (((n % 0xff) << 24) | ((totalSeconds & 0xffff) << 8) | (expectedCount & 0xff)) >>> 0;
  const cddbDiscId = cddbInt.toString(16).padStart(8, '0');

  return {
    toc: {
      firstTrack,
      lastTrack,
      leadoutSector,
      trackOffsets: [...trackOffsets],
    },
    musicBrainzDiscId,
    cddbDiscId,
    totalDurationSeconds: Number(((leadoutSector - trackOffsets[0]!) / 75).toFixed(3)),
  };
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function normalizeBarcode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const digits = String(raw).replace(/[\s-]+/gu, '').trim();
  if (!BARCODE_DIGITS_RE.test(digits)) return undefined;
  if (/^0+$/u.test(digits)) return undefined;
  return digits;
}

export function isValidGtinCheckDigit(digits: string): boolean {
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/u.test(digits)) return false;
  let sum = 0;
  const payloadLen = digits.length - 1;
  for (let i = 0; i < payloadLen; i += 1) {
    const digit = digits.charCodeAt(payloadLen - 1 - i) - 48;
    sum += digit * (i % 2 === 0 ? 3 : 1);
  }
  const expected = (10 - (sum % 10)) % 10;
  return expected === digits.charCodeAt(payloadLen) - 48;
}

export function normalizeGtin14(raw: unknown): string | undefined {
  const digits = normalizeBarcode(raw);
  if (!digits) return undefined;
  if (!isValidGtinCheckDigit(digits)) return undefined;
  return digits.padStart(14, '0');
}

export function barcodesEquivalent(a: unknown, b: unknown): boolean {
  const da = normalizeBarcode(a);
  const db = normalizeBarcode(b);
  if (!da || !db) return false;
  if (da === db) return true;
  const ga = normalizeGtin14(da);
  const gb = normalizeGtin14(db);
  return Boolean(ga && gb && ga === gb);
}

export function normalizeIsrc(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\s-]+/gu, '').trim().toUpperCase();
  return ISRC_RE.test(cleaned) ? cleaned : undefined;
}

export function normalizeUuid(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return UUID_RE.test(trimmed) ? trimmed : undefined;
}

export function normalizeCatalogNumber(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  if (cleaned.length < 3 || cleaned.length > 64) return undefined;
  if (/^(?:none|n\/a|unknown|null|\[none\]|无)$/iu.test(cleaned)) return undefined;
  if (/^\d{4}$/u.test(cleaned)) return undefined;
  return cleaned;
}

export function normalizeMediaType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.normalize('NFKC').trim();
  if (!v) return undefined;
  if (/sacd|super\s*audio\s*cd/iu.test(v)) return 'SACD';
  if (/shm-?cd|uhqcd|hqcd|xrcd|k2hd|lpcd|hdcd|cd\b|compact\s*disc/iu.test(v)) return 'CD';
  if (/vinyl|\blp\b|12"|7"|黑胶|黑膠/iu.test(v)) return 'Vinyl';
  if (/cassette|tape|磁带|磁帶/iu.test(v)) return 'Cassette';
  if (/\bdat\b/iu.test(v)) return 'DAT';
  if (/web|digital/iu.test(v)) return 'Digital Media';
  if (/dvd-?a|blu-?ray|bd-?a/iu.test(v)) return 'Optical Disc';
  return v.slice(0, 32);
}

export function normalizeReleaseCountry(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.normalize('NFKC').trim();
  if (!v) return undefined;
  if (/^[A-Z]{2}$/u.test(v.toUpperCase())) return v.toUpperCase();
  if (/香港|港版|hong\s*kong/iu.test(v)) return 'HK';
  if (/台湾|台灣|台版|taiwan/iu.test(v)) return 'TW';
  if (/日本|日版|日压|日壓|japan/iu.test(v)) return 'JP';
  if (/马来西亚|馬來西亞|大马|大馬|马版|馬版|malaysia/iu.test(v)) return 'MY';
  if (/新加坡|狮城|獅城|singapore/iu.test(v)) return 'SG';
  if (/韩国|韓國|韩版|韓版|korea/iu.test(v)) return 'KR';
  if (/中国|中國|china|大陆|大陸|引进|引進/iu.test(v)) return 'CN';
  if (/美国|美國|美版|united\s*states|usa/iu.test(v)) return 'US';
  if (/英国|英國|英版|united\s*kingdom|uk\b/iu.test(v)) return 'GB';
  if (/德国|德國|德版|germany/iu.test(v)) return 'DE';
  if (/法国|法國|法版|france/iu.test(v)) return 'FR';
  if (/欧洲|歐洲|欧版|歐版|europe/iu.test(v)) return 'XE';
  return undefined;
}

export function decodeCueOrLogBytes(bytes: Uint8Array): { text: string; encoding: 'utf-8' | 'gb18030' | 'big5' } {
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'utf-8' };
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'utf-8' };
  }
  const hasUtf8Bom = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const payload = hasUtf8Bom ? bytes.subarray(3) : bytes;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(payload), encoding: 'utf-8' };
  } catch {
    // Fall back to GB18030 then Big5 for legacy Chinese CUE/EAC logs
  }
  for (const enc of ['gb18030', 'big5'] as const) {
    try {
      return { text: new TextDecoder(enc, { fatal: true }).decode(bytes), encoding: enc };
    } catch {
      // try next
    }
  }
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(payload), encoding: 'utf-8' };
}

function parseCueMsfToFrames(msf: string): number | null {
  const m = /^(\d{1,3}):([0-5]\d):(\d{2})$/u.exec(msf.trim());
  if (!m) return null;
  const mm = Number(m[1]);
  const ss = Number(m[2]);
  const ff = Number(m[3]);
  if (ff >= 75) return null;
  return (mm * 60 + ss) * 75 + ff;
}

/**
 * 从 CUE 文本中只读提取硬证据：CATALOG（条码）、ISRC、REM DISCID/DATE、逐轨帧表及标准 DiscID。
 */
export function extractCueHardEvidence(
  cueText: string,
  options: {
    encoding?: 'utf-8' | 'gb18030' | 'big5';
    totalAudioSeconds?: number;
  } = {},
): CueHardEvidence {
  const lines = cueText.replace(/\r\n?/gu, '\n').split('\n');
  let barcode: string | undefined;
  let discIdHint: string | undefined;
  let albumTitle: string | undefined;
  let albumPerformer: string | undefined;
  let year: number | undefined;
  let genre: string | undefined;
  let comment: string | undefined;
  let fileCount = 0;
  const referencedFiles: string[] = [];
  const fileRefCounts = new Map<string, number>();
  let currentFileNorm = '';

  interface MutableTrack {
    trackNumber: number;
    fileNorm?: string;
    index01FileNorm?: string;
    index00FileNorm?: string;
    title?: string;
    performer?: string;
    isrc?: string;
    index01Frames?: number;
    index00Frames?: number;
  }
  const rawTracks: MutableTrack[] = [];
  let current: MutableTrack | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const remMatch = /^REM\s+([A-Z0-9_-]+)\s+(.+)$/iu.exec(line);
    if (remMatch) {
      const k = remMatch[1]!.toUpperCase();
      const v = unquote(remMatch[2]!);
      if (k === 'DISCID' && /^[0-9a-f]{8}$/iu.test(v)) discIdHint = v.toLowerCase();
      else if (k === 'DATE') {
        const ym = /\b(19\d{2}|20\d{2})\b/u.exec(v);
        if (ym) year = Number(ym[1]);
      } else if (k === 'GENRE' && v) genre = v;
      else if (k === 'COMMENT' && v) comment = v;
      continue;
    }

    const catMatch = /^CATALOG\s+(.+)$/iu.exec(line);
    if (catMatch) {
      barcode = normalizeBarcode(unquote(catMatch[1]!));
      continue;
    }

    const fileMatch = /^FILE\s+"([^"]+)"\s+/iu.exec(line) ?? /^FILE\s+(\S+)\s+/iu.exec(line);
    if (fileMatch) {
      fileCount += 1;
      if (fileMatch[1]) {
        const refName = fileMatch[1].trim();
        referencedFiles.push(refName);
        currentFileNorm = path.posix.basename(refName.replace(/\\/gu, '/')).normalize('NFC').toLowerCase();
        fileRefCounts.set(currentFileNorm, (fileRefCounts.get(currentFileNorm) ?? 0) + 1);
      }
      continue;
    }

    const trackMatch = /^TRACK\s+(\d{1,2})\s+AUDIO\b/iu.exec(line);
    if (trackMatch) {
      current = { trackNumber: Number(trackMatch[1]), ...(currentFileNorm ? { fileNorm: currentFileNorm } : {}) };
      rawTracks.push(current);
      continue;
    }

    const titleMatch = /^TITLE\s+(.+)$/iu.exec(line);
    if (titleMatch) {
      const val = unquote(titleMatch[1]!);
      if (current) current.title = val;
      else if (!albumTitle && val) albumTitle = val;
      continue;
    }

    const perfMatch = /^PERFORMER\s+(.+)$/iu.exec(line);
    if (perfMatch) {
      const val = unquote(perfMatch[1]!);
      if (current) current.performer = val;
      else if (!albumPerformer && val) albumPerformer = val;
      continue;
    }

    const isrcMatch = /^ISRC\s+(.+)$/iu.exec(line);
    if (isrcMatch && current) {
      const val = normalizeIsrc(unquote(isrcMatch[1]!));
      if (val) current.isrc = val;
      continue;
    }

    const idxMatch = /^INDEX\s+(00|01)\s+(\d{1,3}:\d{2}:\d{2})$/iu.exec(line);
    if (idxMatch && current) {
      const frames = parseCueMsfToFrames(idxMatch[2]!);
      if (frames !== null) {
        if (idxMatch[1] === '01') {
          current.index01Frames = frames;
          // R6 #08: 跨文件预间隙（TRACK -> INDEX 00 -> FILE 02 -> INDEX 01）必须按 INDEX 01 当下所在文件归属，绝不沿用 TRACK 时旧文件误报重复起点
          if (currentFileNorm) current.index01FileNorm = currentFileNorm;
        } else {
          current.index00Frames = frames;
          if (currentFileNorm) current.index00FileNorm = currentFileNorm;
        }
      }
    }
  }

  const validTracks = rawTracks
    .filter((t): t is MutableTrack & { index01Frames: number } => typeof t.index01Frames === 'number')
    .sort((a, b) => a.trackNumber - b.trackNumber);

  // 5.1 + R6 #08: 重复同源起点与多 FILE 重复引用检测（按 INDEX 01 真实文件归属统计）
  const duplicateSourceFileRefs = [...fileRefCounts.entries()]
    .filter(([, cnt]) => cnt > 1)
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b));
  const seenFileOffsets = new Set<string>();
  let duplicateSourceOffsetCount = 0;
  for (const t of validTracks) {
    const fKey = t.index01FileNorm || t.fileNorm || '__single__';
    const offKey = `${fKey}\0${t.index01Frames}`;
    if (seenFileOffsets.has(offKey)) {
      duplicateSourceOffsetCount += 1;
    } else {
      seenFileOffsets.add(offKey);
    }
  }
  const hasDuplicateSourceHazard = duplicateSourceFileRefs.length > 0 || duplicateSourceOffsetCount > 0;
  const splitSafetyStatus: CueHardEvidence['splitSafetyStatus'] = hasDuplicateSourceHazard
    ? 'unsafe_duplicate_source_file'
    : fileCount <= 1
      ? 'safe_single_image'
      : 'safe_multi_file';

  const singleImage = !hasDuplicateSourceHazard && fileCount <= 1 && validTracks.length >= 1;
  const tracks: CueHardEvidenceTrack[] = validTracks.map((t, i) => {
    let durationSeconds: number | undefined;
    if (singleImage) {
      const next = validTracks[i + 1];
      if (next && next.index01Frames > t.index01Frames) {
        durationSeconds = Number(((next.index01Frames - t.index01Frames) / 75).toFixed(3));
      } else if (
        !next &&
        typeof options.totalAudioSeconds === 'number' &&
        Number.isFinite(options.totalAudioSeconds) &&
        options.totalAudioSeconds > t.index01Frames / 75
      ) {
        durationSeconds = Number((options.totalAudioSeconds - t.index01Frames / 75).toFixed(3));
      }
    }
    const trackFile = t.index01FileNorm || t.fileNorm;
    return {
      trackNumber: t.trackNumber,
      ...(trackFile ? { file: trackFile } : {}),
      ...(t.title ? { title: t.title } : {}),
      ...(t.performer ? { performer: t.performer } : {}),
      ...(t.isrc ? { isrc: t.isrc } : {}),
      index01Frames: t.index01Frames,
      ...(t.index00Frames !== undefined ? { index00Frames: t.index00Frames } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    };
  });

  let computedDiscIds: ComputedDiscIds | undefined;
  if (
    singleImage &&
    !hasDuplicateSourceHazard &&
    tracks.length >= 1 &&
    typeof options.totalAudioSeconds === 'number' &&
    Number.isFinite(options.totalAudioSeconds) &&
    options.totalAudioSeconds > 10
  ) {
    const firstTrack = tracks[0]!.trackNumber;
    const lastTrack = tracks[tracks.length - 1]!.trackNumber;
    const sequential = tracks.every((t, idx) => t.trackNumber === firstTrack + idx);
    if (sequential) {
      const leadoutSector = Math.round(options.totalAudioSeconds * 75) + 150;
      const offsets = tracks.map((t) => t.index01Frames + 150);
      const rawComputed = computeCdDiscIds({ firstTrack, lastTrack, leadoutSector, trackOffsets: offsets });
      computedDiscIds = rawComputed ? { ...rawComputed, origin: 'cue_estimated' } : undefined;
    }
  }

  return {
    encoding: options.encoding ?? 'utf-8',
    ...(barcode ? { barcode } : {}),
    ...(discIdHint ? { discIdHint } : {}),
    ...(albumTitle ? { albumTitle } : {}),
    ...(albumPerformer ? { albumPerformer } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(genre ? { genre } : {}),
    ...(comment ? { comment } : {}),
    fileCount,
    ...(referencedFiles.length > 0 ? { referencedFiles } : {}),
    ...(duplicateSourceFileRefs.length > 0 ? { duplicateSourceFileRefs } : {}),
    ...(duplicateSourceOffsetCount > 0 ? { duplicateSourceOffsetCount } : {}),
    splitSafetyStatus,
    tracks,
    ...(computedDiscIds ? { computedDiscIds } : {}),
  };
}

function parseLogDuration(raw: string): number | null {
  const m = /^(\d{1,3}):([0-5]\d)[.:](\d{2})$/u.exec(raw.trim());
  if (!m) return null;
  const mm = Number(m[1]);
  const ss = Number(m[2]);
  const ff = Number(m[3]);
  if (ff >= 75) return null;
  return Number((mm * 60 + ss + ff / 75).toFixed(3));
}

/**
 * 从 EAC / XLD / CUETools 抓轨 `.log` 中提取精确 CD TOC 扇区表、MusicBrainz DiscID、CDDB DiscID 与 AccurateRip ID。
 */
export function extractRipLogHardEvidence(logText: string, fileName = 'rip.log'): RipLogHardEvidence | null {
  const normalized = logText.replace(/\r\n?/gu, '\n');
  const ripper: RipLogHardEvidence['ripper'] =
    /exact\s+audio\s+copy/iu.test(normalized)
      ? 'eac'
      : /\bX\s+Lossless\s+Decoder\b|\bXLD\b/iu.test(normalized)
        ? 'xld'
        : /CUETools/iu.test(normalized)
          ? 'cuetools'
          : 'unknown';

  let albumHeader: string | undefined;
  let accurateRipId: string | undefined;
  const tracks: RipLogTocTrack[] = [];

  const arMatch = /AccurateRip\s+(?:disc\s+)?ID\s*[:=]?\s*([0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8})/iu.exec(normalized);
  if (arMatch) accurateRipId = arMatch[1]!.toLowerCase();

  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!albumHeader && /^EAC extraction logfile from/iu.test(line) && lines[i + 2]?.trim()) {
      const candidate = lines[i + 2]!.trim();
      if (candidate.includes(' / ') && candidate.length <= 240) {
        albumHeader = candidate;
      }
    }
    if (!albumHeader && /^XLD extraction logfile from/iu.test(line) && lines[i + 2]?.trim()) {
      const candidate = lines[i + 2]!.trim();
      if (candidate.includes(' / ') && candidate.length <= 240) {
        albumHeader = candidate;
      }
    }

    // Standard EAC / XLD TOC row:
    //   1  |  0:00.00 |  4:12.37 |         0 |     18936
    //   1  |  0:00:00 |  4:12:37 |         0 |     18936
    const tocMatch =
      /^\s*(\d{1,2})\s*\|\s*(\d{1,3}:\d{2}[.:]\d{2})\s*\|\s*(\d{1,3}:\d{2}[.:]\d{2})\s*\|\s*(\d+)\s*\|\s*(\d+)\s*$/u.exec(
        line,
      );
    if (tocMatch) {
      const trackNumber = Number(tocMatch[1]);
      const startTime = tocMatch[2]!;
      const durationSeconds = parseLogDuration(tocMatch[3]!);
      const startSector = Number(tocMatch[4]);
      const endSector = Number(tocMatch[5]);
      if (
        Number.isSafeInteger(trackNumber) &&
        trackNumber >= 1 &&
        trackNumber <= 99 &&
        durationSeconds !== null &&
        Number.isSafeInteger(startSector) &&
        Number.isSafeInteger(endSector) &&
        endSector >= startSector
      ) {
        tracks.push({ trackNumber, startTime, durationSeconds, startSector, endSector });
      }
    }
  }

  if (tracks.length === 0) {
    return null;
  }

  // Keep only the first contiguous TOC block (in case a log has multiple appended sessions)
  const deduped: RipLogTocTrack[] = [];
  const seenTrackNums = new Set<number>();
  for (const t of tracks) {
    if (seenTrackNums.has(t.trackNumber)) break;
    seenTrackNums.add(t.trackNumber);
    deduped.push(t);
  }

  let computedDiscIds: ComputedDiscIds | undefined;
  const firstTrack = deduped[0]!.trackNumber;
  const lastTrack = deduped[deduped.length - 1]!.trackNumber;
  const sequential = deduped.every((t, idx) => t.trackNumber === firstTrack + idx);
  if (sequential) {
    const trackOffsets = deduped.map((t) => t.startSector + 150);
    const leadoutSector = deduped[deduped.length - 1]!.endSector + 1 + 150;
    const rawComputed = computeCdDiscIds({ firstTrack, lastTrack, leadoutSector, trackOffsets });
    computedDiscIds = rawComputed ? { ...rawComputed, origin: 'riplog_exact' } : undefined;
  }

  return {
    fileName,
    ripper,
    ...(albumHeader ? { albumHeader } : {}),
    ...(accurateRipId ? { accurateRipId } : {}),
    tracks: deduped,
    ...(computedDiscIds ? { computedDiscIds } : {}),
  };
}

/**
 * 只读扫描专辑目录中的 EAC / XLD `.log` 文件（最多 4 个、单文件 ≤ 512 KiB、拒绝符号链接）。
 */
export function readDirectoryRipLogsReadonly(albumDirPath: string): RipLogHardEvidence[] {
  const results: RipLogHardEvidence[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(albumDirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  const logNames = entries
    .filter((e) => !e.name.startsWith('.') && /\.log$/iu.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_RIP_LOG_FILES);

  for (const name of logNames) {
    const fullPath = path.join(albumDirPath, name);
    try {
      const st = fs.lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_RIP_LOG_BYTES) continue;
      const bytes = fs.readFileSync(fullPath);
      const { text } = decodeCueOrLogBytes(new Uint8Array(bytes));
      const parsed = extractRipLogHardEvidence(text, name);
      if (parsed) results.push(parsed);
    } catch {
      // Ignore unreadable logs; never block recognition
    }
  }
  return results;
}

/**
 * 异步只读扫描单个专辑目录中的 EAC / XLD `.log` 文件（最多 4 个、单文件 ≤ 512 KiB、拒绝符号链接，不阻塞事件循环）。
 */
export async function readDirectoryRipLogsReadonlyAsync(albumDirPath: string): Promise<RipLogHardEvidence[]> {
  const results: RipLogHardEvidence[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(albumDirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  const logNames = entries
    .filter((e) => !e.name.startsWith('.') && /\.log$/iu.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, MAX_RIP_LOG_FILES);

  for (const name of logNames) {
    const fullPath = path.join(albumDirPath, name);
    try {
      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_RIP_LOG_BYTES) continue;
      const bytes = await fs.promises.readFile(fullPath);
      const { text } = decodeCueOrLogBytes(new Uint8Array(bytes));
      const parsed = extractRipLogHardEvidence(text, name);
      if (parsed) results.push(parsed);
    } catch {
      // Ignore unreadable logs
    }
  }
  return results;
}

/**
 * 根据已知单碟总音频时长（秒）为未计算盘号的 CUE 重新补算 CD TOC 盘号（cue_estimated）。
 * 仅在总时长严格大于末轨起始偏移时返回带盘号副本，否则保持原样避免算出非法负余量。
 */
export function formatCueSafetyWarning(c: CueHardEvidence): string | null {
  const offsetCount = c.duplicateSourceOffsetCount ?? 0;
  const dupFiles = c.duplicateSourceFileRefs ?? [];
  if (offsetCount > 0) {
    return `${c.fileName || 'CUE'} 含重复同源起点（${offsetCount} 处），可提取参考曲目，但不可用于自动定版或直接分轨`;
  }
  if (dupFiles.length > 0 || c.splitSafetyStatus === 'unsafe_duplicate_source_file') {
    const refText = dupFiles.length > 0 ? `（${dupFiles.join('、')}）` : '';
    return `${c.fileName || 'CUE'} 重复引用同一音频文件${refText}，需核对时间轴，不可用于自动定版或直接分轨`;
  }
  return null;
}

/**
 * R6 #09: 同目录多份 CUE 跨表同源冲突检测 —— 当多份 CUE 指向同一整轨音频文件，
 * 但轨数、时间轴或曲名/碟名不同（非同盘重复编码备份）时，明确预警跨碟错源风险并阻断自动定版/分轨。
 */
export function detectCrossCueSameSourceConflicts(cues: readonly CueHardEvidence[]): string[] {
  if (cues.length < 2) return [];
  const bySourceFile = new Map<string, { displayName: string; sheets: CueHardEvidence[] }>();
  for (const cue of cues) {
    const refs = new Set<string>();
    for (const raw of cue.referencedFiles ?? []) {
      const base = path.posix.basename(raw.replace(/\\/gu, '/')).normalize('NFC').trim();
      if (!base) continue;
      const norm = base.toLowerCase();
      if (refs.has(norm)) continue;
      refs.add(norm);
      const entry = bySourceFile.get(norm);
      if (entry) entry.sheets.push(cue);
      else bySourceFile.set(norm, { displayName: base, sheets: [cue] });
    }
  }
  const warnings: string[] = [];
  const normText = (s?: string) => (s ?? '').normalize('NFKC').trim().toLowerCase();
  for (const [, { displayName, sheets }] of bySourceFile.entries()) {
    if (sheets.length < 2) continue;
    const base = sheets[0]!;
    let hasConflict = false;
    for (const other of sheets.slice(1)) {
      const sameCount = other.tracks.length === base.tracks.length;
      const sameOffsets =
        sameCount &&
        other.tracks.every((t, idx) => Math.abs(t.index01Frames - base.tracks[idx]!.index01Frames) <= 75);
      const sameAlbum = normText(other.albumTitle) === normText(base.albumTitle);
      const sameTitles =
        sameCount &&
        other.tracks.every((t, idx) => normText(t.title) === normText(base.tracks[idx]!.title));
      if (!sameOffsets || !sameAlbum || !sameTitles) {
        hasConflict = true;
        break;
      }
    }
    if (hasConflict) {
      warnings.push(
        `同目录有 ${sheets.length} 份 CUE 冲突引用同一整轨文件（${displayName}），存在跨碟错源分轨风险，禁止自动定版或分轨，请先核对每碟对应整轨`,
      );
    }
  }
  return warnings;
}

export function recomputeCueDiscIdsWithTotalSeconds(
  cue: CueHardEvidence,
  totalAudioSeconds: number,
): CueHardEvidence {
  if (
    cue.computedDiscIds ||
    cue.splitSafetyStatus === 'unsafe_duplicate_source_file' ||
    (cue.duplicateSourceOffsetCount ?? 0) > 0 ||
    (cue.duplicateSourceFileRefs?.length ?? 0) > 0 ||
    cue.tracks.length === 0 ||
    !Number.isFinite(totalAudioSeconds) ||
    totalAudioSeconds <= 10
  ) {
    return cue;
  }
  const firstTrack = cue.tracks[0]!.trackNumber;
  const lastTrack = cue.tracks[cue.tracks.length - 1]!.trackNumber;
  const sequential = cue.tracks.every((t, idx) => t.trackNumber === firstTrack + idx);
  if (!sequential) return cue;
  const leadoutSector = Math.round(totalAudioSeconds * 75) + 150;
  const offsets = cue.tracks.map((t) => t.index01Frames + 150);
  if (leadoutSector <= offsets[offsets.length - 1]!) return cue;
  const rawComputed = computeCdDiscIds({ firstTrack, lastTrack, leadoutSector, trackOffsets: offsets });
  if (!rawComputed) return cue;
  return {
    ...cue,
    computedDiscIds: { ...rawComputed, origin: 'cue_estimated' },
  };
}

function resolveCueTotalAudioSeconds(
  initial: CueHardEvidence,
  cueCountInDir: number,
  options: {
    totalAudioSeconds?: number;
    totalAudioSecondsByFile?: ReadonlyMap<string, number>;
    allowDirTotalFallback?: boolean;
  },
): number | undefined {
  if (options.totalAudioSecondsByFile && initial.referencedFiles && initial.referencedFiles.length === 1) {
    const refBase = path.posix.basename(initial.referencedFiles[0]!.replace(/\\/gu, '/')).trim().toLowerCase();
    const refDur = options.totalAudioSecondsByFile.get(refBase);
    if (typeof refDur === 'number' && Number.isFinite(refDur) && refDur > 10) {
      return refDur;
    }
  } else if (options.totalAudioSecondsByFile && initial.referencedFiles && initial.referencedFiles.length > 1) {
    let sum = 0;
    let allFound = true;
    for (const ref of initial.referencedFiles) {
      const refBase = path.posix.basename(ref.replace(/\\/gu, '/')).trim().toLowerCase();
      const refDur = options.totalAudioSecondsByFile.get(refBase);
      if (typeof refDur === 'number' && Number.isFinite(refDur) && refDur > 0) {
        sum += refDur;
      } else {
        allFound = false;
        break;
      }
    }
    if (allFound && sum > 10) return sum;
  }
  // 5.1 保护：仅当目录内只有 1 份 CUE 且调用方允许目录级回退时，才使用整目录分轨总长；
  // 同目录多碟（如 A11/A12/E18 双 CUE 且缺母带时长）绝不把两碟总长相加误赋给单张 CUE！
  if (cueCountInDir === 1 && options.allowDirTotalFallback !== false) {
    return options.totalAudioSeconds;
  }
  return undefined;
}

/**
 * 异步只读扫描单个专辑目录中的 `.cue` 文件（最多 4 个、单文件 ≤ 256 KiB、拒绝符号链接，不阻塞事件循环）。
 */
export async function readDirectoryCueSheetsReadonlyAsync(
  albumDirPath: string,
  options: {
    totalAudioSeconds?: number;
    totalAudioSecondsByFile?: ReadonlyMap<string, number>;
    allowDirTotalFallback?: boolean;
  } = {},
): Promise<CueHardEvidence[]> {
  const results: CueHardEvidence[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(albumDirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  const cueNames = entries
    .filter((e) => !e.name.startsWith('.') && /\.cue$/iu.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 4);

  for (const name of cueNames) {
    const fullPath = path.join(albumDirPath, name);
    try {
      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 256 * 1024) continue;
      const bytes = await fs.promises.readFile(fullPath);
      const decoded = decodeCueOrLogBytes(new Uint8Array(bytes));
      const initial = extractCueHardEvidence(decoded.text, { encoding: decoded.encoding });
      const matchedTotalSec = resolveCueTotalAudioSeconds(initial, cueNames.length, options);
      const parsed = extractCueHardEvidence(decoded.text, {
        encoding: decoded.encoding,
        ...(matchedTotalSec !== undefined ? { totalAudioSeconds: matchedTotalSec } : {}),
      });
      if (parsed.tracks.length > 0 || parsed.barcode || parsed.discIdHint) {
        results.push({ ...parsed, fileName: name });
      }
    } catch {
      // Ignore unreadable CUE sheets
    }
  }
  return results;
}

/**
 * 同步只读扫描单个专辑目录中的 `.cue` 文件（用于人工确认前对单个目标目录的实时防漂移复核，最多 4 个、≤ 256 KiB、拒符号链接）。
 */
export function readDirectoryCueSheetsReadonlySync(
  albumDirPath: string,
  options: {
    totalAudioSeconds?: number;
    totalAudioSecondsByFile?: ReadonlyMap<string, number>;
    allowDirTotalFallback?: boolean;
  } = {},
): CueHardEvidence[] {
  const results: CueHardEvidence[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(albumDirPath, { withFileTypes: true });
  } catch {
    return results;
  }

  const cueNames = entries
    .filter((e) => !e.name.startsWith('.') && /\.cue$/iu.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b))
    .slice(0, 4);

  for (const name of cueNames) {
    const fullPath = path.join(albumDirPath, name);
    try {
      const st = fs.lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 256 * 1024) continue;
      const bytes = fs.readFileSync(fullPath);
      const decoded = decodeCueOrLogBytes(new Uint8Array(bytes));
      const initial = extractCueHardEvidence(decoded.text, { encoding: decoded.encoding });
      const matchedTotalSec = resolveCueTotalAudioSeconds(initial, cueNames.length, options);
      const parsed = extractCueHardEvidence(decoded.text, {
        encoding: decoded.encoding,
        ...(matchedTotalSec !== undefined ? { totalAudioSeconds: matchedTotalSec } : {}),
      });
      if (parsed.tracks.length > 0 || parsed.barcode || parsed.discIdHint) {
        results.push({ ...parsed, fileName: name });
      }
    } catch {
      // Ignore unreadable CUE sheets
    }
  }
  return results;
}

/**
 * 计算目录列表内 `.cue`/`.log` 旁文件的确定性内容摘要（同步，供小/中规模库增量变化检测，即使同尺寸同毫秒改写也能 100% 检出）。
 */
export function readDirectorySidecarDigestSync(dirPaths: readonly string[]): string {
  const uniqueDirs = [...new Set(dirPaths.filter(Boolean))].sort((a, b) => a.localeCompare(b)).slice(0, 9);
  const hash = createHash('sha256');
  let count = 0;
  for (const dirPath of uniqueDirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    const cueNames = entries
      .filter((e) => !e.name.startsWith('.') && /\.cue$/iu.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 64);
    const logNames = entries
      .filter((e) => !e.name.startsWith('.') && /\.log$/iu.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 32);
    for (const name of [...cueNames, ...logNames]) {
      const fullPath = path.join(dirPath, name);
      const maxBytes = /\.cue$/iu.test(name) ? 256 * 1024 : MAX_RIP_LOG_BYTES;
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) continue;
        const bytes = fs.readFileSync(fullPath);
        hash.update(`${dirPath}\0${name}\0${st.size}\0`);
        hash.update(bytes);
        count += 1;
      } catch {
        // ignore
      }
    }
  }
  return count === 0 ? 'sc0' : `sc1:${count}:${hash.digest('hex').slice(0, 16)}`;
}

/**
 * 异步探测目录列表内 `.cue`/`.log` 旁文件摘要，明确区分“目录暂时不可读（NAS 超时/掉线）”与“目录存在且无旁文件”，
 * 绝不把短暂不可读误判成旁文件删除。
 */
export async function probeDirectorySidecarDigestAsync(dirPaths: readonly string[]): Promise<{
  readable: boolean;
  digest: string;
}> {
  const uniqueDirs = [...new Set(dirPaths.filter(Boolean))].sort((a, b) => a.localeCompare(b)).slice(0, 9);
  if (uniqueDirs.length === 0) return { readable: true, digest: 'sc0' };
  const hash = createHash('sha256');
  let count = 0;
  let readableDirs = 0;
  let transientErrors = 0;
  for (const dirPath of uniqueDirs) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      readableDirs += 1;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // 仅 ENOENT / ENOTDIR 视为目录缺失；EIO/ETIMEDOUT/EACCES/ESTALE 视为 NAS 短暂不可读
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
        transientErrors += 1;
      }
      continue;
    }
    const cueNames = entries
      .filter((e) => !e.name.startsWith('.') && /\.cue$/iu.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 64);
    const logNames = entries
      .filter((e) => !e.name.startsWith('.') && /\.log$/iu.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 32);
    for (const name of [...cueNames, ...logNames]) {
      const fullPath = path.join(dirPath, name);
      const maxBytes = /\.cue$/iu.test(name) ? 256 * 1024 : MAX_RIP_LOG_BYTES;
      try {
        const st = await fs.promises.lstat(fullPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > maxBytes) continue;
        const bytes = await fs.promises.readFile(fullPath);
        hash.update(`${dirPath}\0${name}\0${st.size}\0`);
        hash.update(bytes);
        count += 1;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code && code !== 'ENOENT') {
          transientErrors += 1;
        }
      }
    }
  }
  if (transientErrors > 0 && readableDirs === 0) {
    return { readable: false, digest: 'sc_unreadable' };
  }
  return {
    readable: transientErrors === 0,
    digest: count === 0 ? 'sc0' : `sc1:${count}:${hash.digest('hex').slice(0, 16)}`,
  };
}

/**
 * 异步计算目录列表内 `.cue`/`.log` 旁文件确定性内容摘要。
 */
export async function readDirectorySidecarDigestAsync(dirPaths: readonly string[]): Promise<string> {
  const probed = await probeDirectorySidecarDigestAsync(dirPaths);
  return probed.readable ? probed.digest : 'sc0';
}

function pickFieldString(fields: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined {
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(fields)) {
    lowerMap.set(k.toLowerCase(), v);
  }
  for (const k of keys) {
    const val = lowerMap.get(k.toLowerCase());
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (Array.isArray(val)) {
      const first = val.find((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (first) return first.trim();
    }
  }
  return undefined;
}

function pickFieldStringList(fields: Readonly<Record<string, unknown>>, keys: readonly string[]): string[] {
  const out: string[] = [];
  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(fields)) {
    lowerMap.set(k.toLowerCase(), v);
  }
  for (const k of keys) {
    const val = lowerMap.get(k.toLowerCase());
    if (typeof val === 'string' && val.trim()) {
      for (const part of val.split(/[;,/]+/u)) {
        const t = part.trim();
        if (t && !out.includes(t)) out.push(t);
      }
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim() && !out.includes(item.trim())) {
          out.push(item.trim());
        }
      }
    }
  }
  return out;
}

/**
 * 从目录名/路径中安全提取发烧友目录号线索与版本词（仅作为提示，不覆盖真实内嵌目录号）。
 */
export function extractFolderHardHints(relativePath: string): {
  catalogHint?: string;
  editionHints: string[];
  countryHint?: string;
  mediaHint?: string;
} {
  const normalized = relativePath.replace(/\\/gu, '/').replace(/\/+$/u, '');
  const looksLikeFile = /\.(?:flac|wav|wave|ape|dsf|dff|mp3|m4a|aac|ogg|opus|aiff?|wv|wma|alac|cue|log|txt)$/iu.test(
    normalized,
  );
  const dirPart =
    looksLikeFile && normalized.includes('/') ? normalized.slice(0, normalized.lastIndexOf('/')) : normalized;
  const segments = dirPart.split('/').filter(Boolean);
  const albumSeg = segments[segments.length - 1] ?? '';
  const parentSeg = segments.length >= 2 ? segments[segments.length - 2]! : '';
  const inspectText = /^(?:cd|disc|disk)\s*\d+$/iu.test(albumSeg) ? `${parentSeg} ${albumSeg}` : albumSeg;

  let catalogHint: string | undefined;
  for (const re of AUDIOPHILE_CATNO_PATTERNS) {
    const m = re.exec(inspectText);
    if (m?.[1]) {
      const prefix = m[1].split(/[- ]/u)[0] ?? '';
      if (!NON_CATNO_PREFIX_RE.test(prefix)) {
        catalogHint = m[1].trim().toUpperCase();
        break;
      }
    }
  }

  const editionHints: string[] = [];
  for (const m of inspectText.matchAll(/\[([^\]]{2,60})\]|【([^】]{2,60})】|\(([^)]{2,60})\)|（([^）]{2,60})）/gu)) {
    const token = (m[1] || m[2] || m[3] || m[4] || '').trim();
    if (!token) continue;
    if (FOLDER_EDITION_TOKEN_RE.test(token) && !editionHints.includes(token)) {
      editionHints.push(token);
    }
  }
  // Also catch unbracketed tokens like `T113-02胶圈版`
  const bareMatch = FOLDER_EDITION_TOKEN_RE.exec(inspectText);
  if (bareMatch?.[0] && !editionHints.some((e) => e.includes(bareMatch[0]!))) {
    editionHints.push(bareMatch[0]);
  }

  const countryHint =
    (editionHints.length > 0 ? normalizeReleaseCountry(editionHints.join(' ')) : undefined) ??
    normalizeReleaseCountry(inspectText);
  const mediaHint =
    /\bsacd\b/iu.test(inspectText)
      ? 'SACD'
      : /黑胶|黑膠|\bvinyl\b|\blp\b/iu.test(inspectText)
        ? 'Vinyl'
        : /xr?cd|k2hd|lpcd|shm-?cd|uhqcd|hqcd|胶圈|銀圈|银圈|首版|三洋|东芝|天龙/iu.test(inspectText)
          ? 'CD'
          : undefined;

  return {
    ...(catalogHint ? { catalogHint } : {}),
    editionHints,
    ...(countryHint ? { countryHint } : {}),
    ...(mediaHint ? { mediaHint } : {}),
  };
}

/**
 * 从单曲原始观察字段与相对路径提取扩展硬证据标签（只读、零副作用）。
 */
export function extractTrackExtendedTags(
  rawFields: Readonly<Record<string, unknown>>,
  relativePath = '',
): TrackExtendedHardTags {
  const musicBrainzAlbumId = normalizeUuid(
    pickFieldString(rawFields, ['musicbrainz_albumid', 'musicbrainzAlbumId', 'mb_albumid', 'mbAlbumId']),
  );
  const musicBrainzReleaseGroupId = normalizeUuid(
    pickFieldString(rawFields, ['musicbrainz_releasegroupid', 'musicbrainzReleaseGroupId', 'mb_releasegroupid']),
  );
  const musicBrainzRecordingId = normalizeUuid(
    pickFieldString(rawFields, ['musicbrainz_trackid', 'musicbrainz_recordingid', 'musicbrainzRecordingId']),
  );
  const musicBrainzArtistIds = pickFieldStringList(rawFields, [
    'musicbrainz_artistid',
    'musicbrainz_albumartistid',
    'musicbrainzArtistId',
  ])
    .map((x) => normalizeUuid(x))
    .filter((x): x is string => Boolean(x));

  const barcode = normalizeBarcode(pickFieldString(rawFields, ['barcode', 'upc', 'ean']));
  const label = pickFieldString(rawFields, ['label', 'publisher', 'organization', 'tpub']);
  const catalogNumber = normalizeCatalogNumber(
    pickFieldString(rawFields, ['catalognumber', 'catalogNumber', 'catno', 'catalog', 'catalog_number']),
  );
  const isrc = normalizeIsrc(pickFieldString(rawFields, ['isrc', 'tsrc']));
  const folderHints = relativePath ? extractFolderHardHints(relativePath) : { editionHints: [] };
  const media =
    normalizeMediaType(pickFieldString(rawFields, ['media', 'medium', 'tmed', 'sourceMedia'])) ??
    folderHints.mediaHint;
  const releaseCountry =
    normalizeReleaseCountry(pickFieldString(rawFields, ['releasecountry', 'releaseCountry', 'country'])) ??
    folderHints.countryHint;
  const discSubtitle = pickFieldString(rawFields, ['discsubtitle', 'discSubtitle', 'setsubtitle', 'tsst']);
  const composer = pickFieldString(rawFields, ['composer', 'composers', 'tcom']);
  const conductor = pickFieldString(rawFields, ['conductor', 'tpe3']);
  const orchestra = pickFieldString(rawFields, ['orchestra', 'ensemble', 'performer']);
  const work = pickFieldString(rawFields, ['work', 'grouping', 'tit1']);
  const movement = pickFieldString(rawFields, ['movement', 'movementname', 'mvnm']);
  const rawMvNum = pickFieldString(rawFields, ['movementnumber', 'mvin']);
  const parsedMvNum = rawMvNum ? Number(rawMvNum.split('/')[0]) : NaN;
  const movementNumber = Number.isSafeInteger(parsedMvNum) && parsedMvNum > 0 ? parsedMvNum : undefined;

  return {
    ...(musicBrainzAlbumId ? { musicBrainzAlbumId } : {}),
    ...(musicBrainzReleaseGroupId ? { musicBrainzReleaseGroupId } : {}),
    ...(musicBrainzRecordingId ? { musicBrainzRecordingId } : {}),
    musicBrainzArtistIds,
    ...(barcode ? { barcode } : {}),
    ...(label ? { label } : {}),
    ...(catalogNumber ? { catalogNumber } : {}),
    ...(isrc ? { isrc } : {}),
    ...(media ? { media } : {}),
    ...(releaseCountry ? { releaseCountry } : {}),
    ...(discSubtitle ? { discSubtitle } : {}),
    ...(composer ? { composer } : {}),
    ...(conductor ? { conductor } : {}),
    ...(orchestra ? { orchestra } : {}),
    ...(work ? { work } : {}),
    ...(movement ? { movement } : {}),
    ...(movementNumber !== undefined ? { movementNumber } : {}),
    ...(folderHints.catalogHint ? { folderCatalogHint: folderHints.catalogHint } : {}),
    folderEditionHints: folderHints.editionHints,
  };
}

export interface ReleaseEvidenceTrackInput {
  readonly trackId?: string;
  readonly relativePath: string;
  readonly trackNumber?: number | null;
  readonly discNumber?: number | null;
  readonly durationMs?: number | null;
  readonly rawFields: Readonly<Record<string, unknown>>;
}

/**
 * 聚合整张发行单元的硬证据快照，并生成稳定 `evidenceFingerprint`（供 Phase 1 依据绑定与增量复核使用）。
 */
export function buildReleaseHardEvidence(input: {
  readonly tracks: readonly ReleaseEvidenceTrackInput[];
  readonly cueEvidence?: readonly CueHardEvidence[];
  readonly ripLogs?: readonly RipLogHardEvidence[];
}): ReleaseHardEvidence {
  const mbAlbumIds = new Set<string>();
  const mbGroupIds = new Set<string>();
  const barcodes = new Set<string>();
  const labels = new Set<string>();
  const catalogNumbers = new Set<string>();
  const folderCatNos = new Set<string>();
  const editionHints = new Set<string>();
  const isrcs: Array<{ trackNumber?: number; trackId?: string; isrc: string }> = [];
  const seenIsrcs = new Set<string>();
  const discIds: ComputedDiscIds[] = [];
  const seenMbDiscIds = new Set<string>();
  let media: string | undefined;
  let releaseCountry: string | undefined;
  let hasClassicalTags = false;

  const fpItems: unknown[] = [];

  for (const tr of input.tracks) {
    const ext = extractTrackExtendedTags(tr.rawFields, tr.relativePath);
    if (ext.musicBrainzAlbumId) mbAlbumIds.add(ext.musicBrainzAlbumId);
    if (ext.musicBrainzReleaseGroupId) mbGroupIds.add(ext.musicBrainzReleaseGroupId);
    if (ext.barcode) barcodes.add(ext.barcode);
    if (ext.label) labels.add(ext.label);
    if (ext.catalogNumber) catalogNumbers.add(ext.catalogNumber);
    if (ext.folderCatalogHint) folderCatNos.add(ext.folderCatalogHint);
    for (const eh of ext.folderEditionHints) editionHints.add(eh);
    if (ext.isrc && !seenIsrcs.has(ext.isrc)) {
      seenIsrcs.add(ext.isrc);
      isrcs.push({
        ...(typeof tr.trackNumber === 'number' ? { trackNumber: tr.trackNumber } : {}),
        ...(tr.trackId ? { trackId: tr.trackId } : {}),
        isrc: ext.isrc,
      });
    }
    if (!media && ext.media) media = ext.media;
    if (!releaseCountry && ext.releaseCountry) releaseCountry = ext.releaseCountry;
    if (ext.conductor || ext.orchestra || ext.work || ext.movement) {
      hasClassicalTags = true;
    }

    fpItems.push([
      tr.relativePath,
      tr.discNumber ?? null,
      tr.trackNumber ?? null,
      tr.durationMs ?? null,
      tr.rawFields.title ?? null,
      tr.rawFields.artist ?? tr.rawFields.artists ?? null,
      tr.rawFields.album ?? null,
      tr.rawFields.albumArtist ?? tr.rawFields.albumArtists ?? null,
      ext.musicBrainzAlbumId ?? null,
      ext.barcode ?? null,
      ext.catalogNumber ?? null,
      ext.isrc ?? null,
    ]);
  }

  // 优先纳入抓轨日志的实测 TOC 盘号（riplog_exact），避免同号 CUE 估算值（cue_estimated）掩盖实证
  const ripLogs = input.ripLogs ?? [];
  for (const log of ripLogs) {
    if (log.computedDiscIds && !seenMbDiscIds.has(log.computedDiscIds.musicBrainzDiscId)) {
      seenMbDiscIds.add(log.computedDiscIds.musicBrainzDiscId);
      discIds.push(log.computedDiscIds);
    }
  }

  const cueEvidence = input.cueEvidence ?? [];
  for (const cue of cueEvidence) {
    if (cue.barcode) barcodes.add(cue.barcode);
    if (cue.computedDiscIds && !seenMbDiscIds.has(cue.computedDiscIds.musicBrainzDiscId)) {
      seenMbDiscIds.add(cue.computedDiscIds.musicBrainzDiscId);
      discIds.push(cue.computedDiscIds);
    }
    for (const ct of cue.tracks) {
      if (ct.isrc && !seenIsrcs.has(ct.isrc)) {
        seenIsrcs.add(ct.isrc);
        isrcs.push({ trackNumber: ct.trackNumber, isrc: ct.isrc });
      }
    }
  }

  // Folder catalog hints are appended AFTER explicit embedded catalog numbers
  for (const fc of folderCatNos) {
    if (!catalogNumbers.has(fc)) catalogNumbers.add(fc);
  }

  const sortedMbAlbums = [...mbAlbumIds].sort();
  const sortedMbGroups = [...mbGroupIds].sort();
  const evidenceFingerprint = `ev1:${createHash('sha256')
    .update(
      JSON.stringify({
        tracks: fpItems,
        discIds: discIds.map((d) => d.musicBrainzDiscId).sort(),
        barcodes: [...barcodes].sort(),
        catalogNumbers: [...catalogNumbers].sort(),
        cueCount: cueEvidence.length,
        cueSignatures: cueEvidence.map((c) => [
          c.fileName ?? '',
          c.barcode ?? '',
          c.tracks.map((t) => [t.trackNumber, t.index01Frames, t.title ?? '']),
        ]),
        ripLogCount: ripLogs.length,
        ripLogSignatures: ripLogs.map((l) => [
          l.fileName,
          l.computedDiscIds?.musicBrainzDiscId ?? '',
          l.tracks.map((t) => [t.trackNumber, t.startSector, t.endSector]),
        ]),
      }),
    )
    .digest('hex')
    .slice(0, 32)}`;

  return {
    evidenceFingerprint,
    ...(sortedMbAlbums.length === 1 ? { musicBrainzAlbumId: sortedMbAlbums[0] } : {}),
    ...(sortedMbGroups.length === 1 ? { musicBrainzReleaseGroupId: sortedMbGroups[0] } : {}),
    discIds,
    barcodes: [...barcodes].sort(),
    labels: [...labels].sort(),
    catalogNumbers: [...catalogNumbers],
    isrcs,
    ...(media ? { media } : {}),
    ...(releaseCountry ? { releaseCountry } : {}),
    editionHints: [...editionHints],
    cueEvidence,
    ripLogs,
    hasClassicalTags,
  };
}
