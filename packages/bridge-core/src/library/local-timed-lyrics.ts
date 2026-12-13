import type { LyricsSnapshot } from '@music-bridge/contracts';
import { emptyLyricsSnapshot } from '../netease/lyrics.js';
import { isLocalSourceLyricsSnapshot } from '../collection/local-source-ticket-types.js';

export const MAX_LOCAL_LRC_BYTES = 64 * 1024;
const MAX_LINES = 500, MAX_TEXT = 2048, MAX_TIME = 24 * 60 * 60 * 1000;
const unavailable = (): LyricsSnapshot => emptyLyricsSnapshot('unavailable');
/** 只接受完整、有界、严格UTF8的同步LRC；不猜编码、不截行、不推断纯音乐或网络来源。 */
export function parseLocalPlaybackLrc(raw: Uint8Array): LyricsSnapshot {
  return parseTimedLrc(raw, false);
}

/** 私有库接收多家提供方的 LRC。只在读取时处理已知扩展，不更改原文或放宽源文件校验。 */
export function parsePrivateLyrics(text: string): LyricsSnapshot {
  if (Buffer.byteLength(text, 'utf8') > MAX_LOCAL_LRC_BYTES) return unavailable();
  return parseTimedLrc(Buffer.from(text, 'utf8'), true);
}

function parseTimedLrc(raw: Uint8Array, fromPrivateLibrary: boolean): LyricsSnapshot {
  if (raw.byteLength < 1 || raw.byteLength > MAX_LOCAL_LRC_BYTES) return unavailable();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    if (raw.byteLength >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
      try { text = new TextDecoder('utf-16le', { fatal: true }).decode(raw.subarray(2)); } catch { return unavailable(); }
    } else if (raw.byteLength >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
      try { text = new TextDecoder('utf-16be', { fatal: true }).decode(raw.subarray(2)); } catch { return unavailable(); }
    } else {
      try { text = new TextDecoder('gb18030', { fatal: true }).decode(raw); } catch { return unavailable(); }
    }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) return unavailable();
  let offset = 0, offsetSeen = false, timestamps = 0;
  const lines: { startMs: number; endMs?: number; text: string }[] = [];
  const timestamp = /^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/u;
  for (const rawLine of text.split(/\r\n|\n|\r/u)) {
    const line = (fromPrivateLibrary ? rawLine.replace(/\t/gu, ' ') : rawLine).trim();
    if (!line) continue;
    if (fromPrivateLibrary) {
      if (/^\[(?:hash|sign|total|qq|kana):[^\]\r\n]*\]$/iu.test(line)) continue;
      // 没有行首时间的附注不进入时间轴，也不把正文中间的时间字样当作起点。
      if (!line.startsWith('[')) continue;
    }
    // 常见编辑器/抓轨器的非时序元信息只忽略，不据此改变来源、编码或推断时间。
    if (/^\[(?:ar|al|ti|au|by|re|ve|id|length|language|tool):[^\]\r\n]*\]$/iu.test(line)) continue;
    const shift = /^\[offset:([+-]?\d{1,8})\]$/iu.exec(line);
    if (shift) { if (offsetSeen) return unavailable(); offsetSeen = true; offset = Number(shift[1]); continue; }
    const starts: number[] = []; let remaining = line;
    for (;;) {
      const match = timestamp.exec(remaining); if (!match) break;
      const value = Number(match[1]) * 60_000 + Number(match[2]) * 1000 + Number((match[3] ?? '').padEnd(3, '0'));
      if (Number(match[2]) >= 60 || !Number.isSafeInteger(value) || value > MAX_TIME || ++timestamps > MAX_LINES) return unavailable();
      starts.push(value); remaining = remaining.slice(match[0].length);
    }
    const body = remaining.trim();
    if (!starts.length || body.length > MAX_TEXT || /[\u0000-\u001f\u007f]/u.test(body)) return unavailable();
    // 空同步行是常见间奏/起止标记；已校验并计时间戳预算，不能使整份有正文的LRC失效。
    if (!body) continue;
    for (const startMs of starts) lines.push({ startMs, text: body });
  }
  if (!lines.length) return unavailable();
  for (const line of lines) {
    line.startMs += offset;
    // 允许小幅提前时将超出开头的提示行留在零点。异常偏移依然拒绝。
    if (fromPrivateLibrary && offset >= -1000 && line.startMs < 0) line.startMs = 0;
    if (line.startMs < 0 || line.startMs > MAX_TIME) return unavailable();
  }
  return timedLyrics(lines);
}
export function timedLyrics(lines: { startMs: number; endMs?: number; text: string }[]): LyricsSnapshot {
  if (!lines.length || lines.length > MAX_LINES) return unavailable();
  lines.sort((a, b) => a.startMs - b.startMs);
  let previousStart: number | undefined, nextStart: number | undefined;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (previousStart !== undefined && previousStart > line.startMs) nextStart = previousStart;
    if (nextStart !== undefined) line.endMs = nextStart;
    previousStart = line.startMs;
  }
  const result: LyricsSnapshot = { status: 'ready', lines, activeLineIndex: -1, timingSource: 'static' };
  return isLocalSourceLyricsSnapshot(result) ? result : unavailable();
}
