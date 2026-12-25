import fsp from 'node:fs/promises';
import { TextDecoder } from 'node:util';
import { repairMojibake } from './mojibake.js';

export interface TolerantCueTrack {
  trackNumber: number;
  title?: string;
  performer?: string;
  index00Frames?: number;
  index01Frames: number;
}

export interface TolerantCueResult {
  encoding: string;
  albumTitle?: string;
  albumPerformer?: string;
  year?: number;
  declaredFile?: string;
  tracks: readonly TolerantCueTrack[];
}

function decodeCueBuffer(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    if (body.length % 2 === 1) body[body.length - 1] = 0;
    const swapped = Buffer.allocUnsafe(body.length - (body.length % 2));
    for (let i = 0; i < swapped.length; i += 2) {
      swapped[i] = body[i + 1]!;
      swapped[i + 1] = body[i]!;
    }
    return { text: swapped.toString('utf16le'), encoding: 'utf16be' };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf8-bom' };
  }
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text: utf8, encoding: 'utf8' };
  } catch {
    // 非合法 UTF-8，回退 GB18030（绝大多数华语老 CUE）
  }
  try {
    const gb = new TextDecoder('gb18030', { fatal: true }).decode(buf);
    return { text: gb, encoding: 'gb18030' };
  } catch {
    // 回退 Big5
  }
  try {
    const big5 = new TextDecoder('big5', { fatal: true }).decode(buf);
    return { text: big5, encoding: 'big5' };
  } catch {
    return { text: new TextDecoder('gb18030', { fatal: false }).decode(buf), encoding: 'gb18030-lossy' };
  }
}

function unquoteCueValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let val = trimmed;
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    val = val.slice(1, -1);
  } else if (val.startsWith('"')) {
    val = val.slice(1);
  } else if (val.endsWith('"')) {
    val = val.slice(0, -1);
  }
  val = val.trim();
  return repairMojibake(val)?.repaired ?? val;
}

function parseCueTimestampToCdFrames(ts: string): number | null {
  const m = /^(\d{1,3}):(\d{1,2}):(\d{1,2})$/u.exec(ts.trim());
  if (!m) return null;
  const mins = Number.parseInt(m[1]!, 10);
  const secs = Number.parseInt(m[2]!, 10);
  const frames = Number.parseInt(m[3]!, 10);
  if (!Number.isSafeInteger(mins) || !Number.isSafeInteger(secs) || !Number.isSafeInteger(frames)) return null;
  if (secs >= 60 || frames >= 75) return null;
  return mins * 60 * 75 + secs * 75 + frames;
}

/**
 * 宽容 CUE 解析器：
 * 专门救活被严格扫描器判失败的 310 张老华语 CUE（UNBOUND_FILE / MALFORMED / UNSUPPORTED_DIRECTIVE）：
 * - 自动检测 UTF-8 / UTF-16LE / GB18030 / Big5；
 * - 容忍缺失引号、非标 REM 指令与 FILE 名称不匹配。
 */
export function parseTolerantCueText(text: string, encoding = 'utf8'): TolerantCueResult | null {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n');

  let albumTitle: string | undefined;
  let albumPerformer: string | undefined;
  let year: number | undefined;
  let declaredFile: string | undefined;
  const distinctFiles = new Set<string>();
  let tracksInCurrentFile = 0;
  let filesWithTracks = 0;

  let currentTrack: {
    trackNumber: number;
    title?: string;
    performer?: string;
    index00Frames?: number;
    index01Frames?: number;
  } | null = null;
  const tracks: TolerantCueTrack[] = [];

  const flushTrack = () => {
    if (!currentTrack) return;
    const idx01 = currentTrack.index01Frames ?? currentTrack.index00Frames;
    if (idx01 !== undefined) {
      tracks.push({
        trackNumber: currentTrack.trackNumber,
        ...(currentTrack.title ? { title: currentTrack.title } : {}),
        ...(currentTrack.performer ? { performer: currentTrack.performer } : {}),
        ...(currentTrack.index00Frames !== undefined ? { index00Frames: currentTrack.index00Frames } : {}),
        index01Frames: idx01,
      });
    }
    currentTrack = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // REM DATE 1994
    const remDate = /^REM\s+DATE\s+"?(\d{4})/iu.exec(line);
    if (remDate) {
      const y = Number.parseInt(remDate[1]!, 10);
      if (y >= 1950 && y <= 2035) year = y;
      continue;
    }
    if (/^REM\b/iu.test(line)) continue;

    // FILE "..." WAVE
    const fileMatch = /^FILE\s+(.+?)\s+(?:WAVE|MP3|AIFF|BINARY|MOTOROLA|FLAC|APE)\s*$/iu.exec(line);
    if (fileMatch) {
      flushTrack();
      const name = unquoteCueValue(fileMatch[1]!);
      if (name) {
        if (!declaredFile) declaredFile = name;
        distinctFiles.add(name.toLocaleLowerCase());
      }
      tracksInCurrentFile = 0;
      continue;
    }

    // TRACK 01 AUDIO
    const trackMatch = /^TRACK\s+(\d{1,3})\s+([A-Z0-9/_-]+)\s*$/iu.exec(line);
    if (trackMatch) {
      flushTrack();
      if (trackMatch[2]!.toUpperCase() === 'AUDIO') {
        if (tracksInCurrentFile === 0) filesWithTracks += 1;
        tracksInCurrentFile += 1;
        currentTrack = { trackNumber: Number.parseInt(trackMatch[1]!, 10) };
      }
      continue;
    }

    // TITLE ...
    const titleMatch = /^TITLE\s+(.+)$/iu.exec(line);
    if (titleMatch) {
      const val = unquoteCueValue(titleMatch[1]!);
      if (currentTrack) {
        if (val) currentTrack.title = val;
      } else if (!albumTitle && val) {
        albumTitle = val;
      }
      continue;
    }

    // PERFORMER ...
    const perfMatch = /^PERFORMER\s+(.+)$/iu.exec(line);
    if (perfMatch) {
      const val = unquoteCueValue(perfMatch[1]!);
      if (currentTrack) {
        if (val) currentTrack.performer = val;
      } else if (!albumPerformer && val) {
        albumPerformer = val;
      }
      continue;
    }

    // INDEX 00 / 01 MM:SS:FF
    const idxMatch = /^INDEX\s+(\d{2})\s+(\d{1,3}:\d{1,2}:\d{1,2})\s*$/iu.exec(line);
    if (idxMatch && currentTrack) {
      const idxNo = idxMatch[1]!;
      const frames = parseCueTimestampToCdFrames(idxMatch[2]!);
      if (frames !== null) {
        if (idxNo === '00') currentTrack.index00Frames = frames;
        else if (idxNo === '01') currentTrack.index01Frames = frames;
      }
    }
  }
  flushTrack();

  // 多 FILE 分轨 CUE（如每首歌对应独立音频文件）不能错误绑定到首个 FILE 上
  if (distinctFiles.size > 1 && filesWithTracks > 1) return null;
  if (tracks.length < 2) return null;
  // 按 index01Frames 校验单调递增，避免损坏乱序 CUE
  for (let i = 1; i < tracks.length; i += 1) {
    if (tracks[i]!.index01Frames <= tracks[i - 1]!.index01Frames) {
      return null;
    }
  }

  return {
    encoding,
    ...(albumTitle ? { albumTitle } : {}),
    ...(albumPerformer ? { albumPerformer } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(declaredFile ? { declaredFile } : {}),
    tracks,
  };
}

export async function parseTolerantCueFile(cueFilePath: string): Promise<TolerantCueResult | null> {
  try {
    const buf = await fsp.readFile(cueFilePath);
    if (buf.length === 0 || buf.length > 2 * 1024 * 1024) return null;
    const { text, encoding } = decodeCueBuffer(buf);
    return parseTolerantCueText(text, encoding);
  } catch {
    return null;
  }
}

function msToCueTimestamp(ms: number): string {
  const totalFrames = Math.max(0, Math.round((ms / 1000) * 75));
  const mins = Math.floor(totalFrames / (60 * 75));
  const rem = totalFrames % (60 * 75);
  const secs = Math.floor(rem / 75);
  const frames = rem % 75;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}:${String(frames).padStart(2, '0')}`;
}

function escapeCueQuotes(text: string): string {
  return text.replace(/"/gu, "'").replace(/[\r\n]+/gu, ' ').trim();
}

/**
 * 为「虚拟 CUE」生成标准 UTF-8 .cue 文本，与原整轨音频并排落盘，方便 Roon 与录音模块永久复用。
 */
export function generateStandardCueText(input: {
  audioFileName: string;
  album: string;
  artist: string;
  year?: number | undefined;
  tracks: readonly { trackNumber: number; title: string; artist: string; startMs: number }[];
}): string {
  const lines: string[] = [
    'REM COMMENT "Generated by Mousa Library Governance (Virtual CUE)"',
  ];
  if (input.year !== undefined) {
    lines.push(`REM DATE ${input.year}`);
  }
  lines.push(`PERFORMER "${escapeCueQuotes(input.artist)}"`);
  lines.push(`TITLE "${escapeCueQuotes(input.album)}"`);
  lines.push(`FILE "${escapeCueQuotes(input.audioFileName)}" WAVE`);
  for (const tr of input.tracks) {
    const num = String(Math.max(1, tr.trackNumber)).padStart(2, '0');
    lines.push(`  TRACK ${num} AUDIO`);
    lines.push(`    TITLE "${escapeCueQuotes(tr.title)}"`);
    lines.push(`    PERFORMER "${escapeCueQuotes(tr.artist || input.artist)}"`);
    lines.push(`    INDEX 01 ${msToCueTimestamp(tr.startMs)}`);
  }
  return `${lines.join('\r\n')}\r\n`;
}
