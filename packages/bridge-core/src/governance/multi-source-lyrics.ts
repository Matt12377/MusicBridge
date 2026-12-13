/**
 * 媒体处理中心的五来源同步歌词解析器。
 *
 * 数据来源
 *   1. NetEase Cloud Music (authenticated `netease.searchTracks` + `netease.getLyrics`)
 *   2. QQ Music (`c.y.qq.com` search + `fcg_query_lyric_new.fcg` base64 LRC)
 *   3. Kugou Music (`lyrics.kugou.com/search` + `/download` with millisecond duration hint)
 *   4. Kuwo Music (`search.kuwo.cn/r.s` + `www.kuwo.cn/openapi/v1/www/lyric/getlyric`)
 *   5. LRCLIB (`lrclib.net/api/search`, ideal for Japanese & Western catalogs)
 *
 * Enforces:
 *   - Per-source 429/403/503 automatic cooldown (30s)
 *   - Strict Live / Remix / Instrumental version isolation
 *   - Folded CJK (Traditional -> Simplified) title & artist verification
 *   - Duration tolerance check (<= 5s, or <= 8s on exact album+title+artist match)
 *   - Rejects empty / instrumental-only LRC bodies
 */

import type { LyricsSnapshot, Page, PageRequest, TrackSummary } from '@music-bridge/contracts';
import { foldTraditionalChinese } from '../smart-playlist/engine.js';

export type GovernanceLyricsProviderId = 'netease' | 'qq' | 'kugou' | 'kuwo' | 'lrclib';

export interface MultiSourceLyricsCandidate {
  id: string;
  source: GovernanceLyricsProviderId;
  sourceLabel: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  synced: boolean;
  lrcText: string;
  score: number;
}

export interface MultiSourceLyricsNeteasePort {
  searchTracks?(query: string, page: PageRequest): Promise<Page<TrackSummary>>;
  getLyrics?(trackId: string): Promise<LyricsSnapshot>;
}

export interface MultiSourceLyricsTrackQuery {
  title: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  customQuery?: string;
  signal?: AbortSignal;
}

const SOURCE_LABELS: Record<GovernanceLyricsProviderId, string> = {
  netease: '网易云音乐 (同步歌词)',
  qq: 'QQ音乐 (同步歌词)',
  kugou: '酷狗音乐 (同步歌词)',
  kuwo: '酷我音乐 (同步歌词)',
  lrclib: 'LRCLIB (时间轴同步)',
};

const INSTRUMENTAL_PLACEHOLDER_RE = /^(?:纯音乐[，,、 ]*(?:请欣赏)?|純音樂[，,、 ]*(?:請欣賞)?|instrumental|no\s+lyrics)[。.!！]?$/iu;
const LIVE_RE = /\blive\b|现场|現場|演唱[会會]|红馆|紅館|unplugged/iu;
const REMIX_RE = /\bremix\b|混音|\bdj\b|mashup/iu;
const INST_RE = /\binstrumental\b|伴奏|纯音乐|純音樂|カラオケ|karaoke/iu;

function normToken(raw: string): string {
  return foldTraditionalChinese(raw)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[[【(（][^[\]】()（）]{1,40}[\]】)）]/gu, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff\u3041-\u3096\u30a1-\u30f6\uac00-\ud7af]+/gu, '')
    .trim();
}

function detectVersionKind(title: string): 'live' | 'remix' | 'instrumental' | 'original' {
  if (INST_RE.test(title)) return 'instrumental';
  if (LIVE_RE.test(title)) return 'live';
  if (REMIX_RE.test(title)) return 'remix';
  return 'original';
}

function formatLrcTimestamp(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  const min = Math.floor(safeMs / 60_000);
  const sec = ((safeMs % 60_000) / 1000).toFixed(2).padStart(5, '0');
  return `[${String(min).padStart(2, '0')}:${sec}]`;
}

export function formatLyricsSnapshotToLrc(snapshot: LyricsSnapshot): string {
  if (snapshot.status !== 'ready' || snapshot.lines.length === 0) return '';
  const out: string[] = [];
  for (const line of snapshot.lines) {
    const txt = line.text.trim();
    if (!txt) continue;
    out.push(`${formatLrcTimestamp(line.startMs)}${txt}`);
  }
  return out.join('\n');
}

function isUsableSyncedLrc(lrcText: string): boolean {
  const lines = lrcText
    .replace(/^\uFEFF/u, '')
    .split(/\r?\n/u)
    .map(l => l.trim())
    .filter(Boolean);
  let lyricContentLines = 0;
  for (const line of lines) {
    const m = /^\[(\d{1,3}):(\d{2}(?:\.\d{1,3})?)\](.*)$/u.exec(line);
    if (!m) continue;
    const body = (m[3] ?? '').trim();
    if (!body) continue;
    if (/^(?:作词|作曲|编曲|制作人|词|曲|演唱|歌手|专辑|by|ti|ar|al|offset)\s*[:：]/iu.test(body)) continue;
    if (INSTRUMENTAL_PLACEHOLDER_RE.test(body)) continue;
    lyricContentLines += 1;
  }
  return lyricContentLines >= 2;
}

function scoreTrackCandidate(
  query: MultiSourceLyricsTrackQuery,
  cand: { title: string; artist: string; album?: string; durationMs?: number },
): number {
  const expTitle = normToken(query.title);
  const gotTitle = normToken(cand.title);
  if (!expTitle || !gotTitle) return 0;

  // Title check: exact or clean prefix/containment with high ratio
  const titleExact = expTitle === gotTitle;
  const titleClose =
    !titleExact
    && expTitle.length >= 2
    && gotTitle.length >= 2
    && (gotTitle.includes(expTitle) || expTitle.includes(gotTitle))
    && Math.min(expTitle.length, gotTitle.length) / Math.max(expTitle.length, gotTitle.length) >= 0.55;
  if (!titleExact && !titleClose) return 0;

  // Version isolation (Studio vs Live vs Remix vs Instrumental)
  const expVer = detectVersionKind(query.title);
  const gotVer = detectVersionKind(cand.title);
  if (expVer !== gotVer) return 0;

  // Artist check
  let artistScore = 0;
  if (query.artist?.trim()) {
    const expArt = normToken(query.artist);
    const candParts = cand.artist.split(/[/,&、×]+/u).map(normToken).filter(Boolean);
    const fullCandArt = normToken(cand.artist);
    const exactArt = fullCandArt === expArt || candParts.includes(expArt);
    const partialArt = !exactArt && expArt.length >= 2 && fullCandArt.length >= 2 && (fullCandArt.includes(expArt) || expArt.includes(fullCandArt));
    if (!exactArt && !partialArt) return 0;
    artistScore = exactArt ? 25 : 14;
  }

  // Album bonus
  const expAlb = query.album ? normToken(query.album) : '';
  const gotAlb = cand.album ? normToken(cand.album) : '';
  const sameAlbum = Boolean(expAlb && gotAlb && (expAlb === gotAlb || (expAlb.length >= 3 && gotAlb.includes(expAlb))));

  // Duration tolerance check
  let durScore = 0;
  if (query.durationMs && query.durationMs > 0 && cand.durationMs && cand.durationMs > 0) {
    const diffSec = Math.abs(query.durationMs - cand.durationMs) / 1000;
    const maxTol = sameAlbum && titleExact ? 8 : 5;
    if (diffSec > maxTol) return 0;
    durScore = diffSec <= 1.5 ? 25 : diffSec <= 3 ? 18 : 10;
  }

  let score = titleExact ? 55 : 42;
  score += artistScore;
  score += durScore;
  if (sameAlbum) score += 10;
  return score;
}

// 仅用于自动采用。保留手动搜索结果，已有手动歌词和磁盘 LRC 均不覆盖。
export function timedLyricsMatch(query: MultiSourceLyricsTrackQuery, hit: MultiSourceLyricsCandidate, strict = true): boolean {
  if (!hit.synced || !query.artist || (strict && (!query.durationMs || !hit.durationMs))
      || (query.durationMs !== undefined && (!Number.isFinite(query.durationMs) || query.durationMs <= 0))
      || (hit.durationMs !== undefined && (!Number.isFinite(hit.durationMs) || hit.durationMs <= 0))
      || (query.durationMs && hit.durationMs && Math.abs(query.durationMs-hit.durationMs) > 3000)
      || normToken(query.artist) !== normToken(hit.artist) || !normToken(query.title)
      || normToken(query.title) !== normToken(hit.title) || !normToken(hit.artist)
      || detectVersionKind(query.title) === 'instrumental' || detectVersionKind(query.title) !== detectVersionKind(hit.title)
      || !hit.lrcText || hit.lrcText.length > 256_000) return false;
  const offsets = [...hit.lrcText.matchAll(/\[offset\s*:\s*([+-]?\d+)\s*\]/giu)];
  if (offsets.length > 1) return false;
  const offset = Number(offsets[0]?.[1] ?? 0);
  if (Math.abs(offset) > 5000) return false;
  for (const match of hit.lrcText.matchAll(/\[(ti|ar)\s*:\s*([^\]\r\n]+)\]/giu)) {
    const name = match[2]!.trim(), kind = match[1]!.toLowerCase();
    if (name && (normToken(name) !== normToken(kind === 'ti' ? query.title : query.artist)
      || (kind === 'ti' && detectVersionKind(name) !== detectVersionKind(query.title)))) return false;
  }
  if (strict) {
    // 不在比较版本前移除括号，避免粤语版、重混和现场的歌词相互冒用。
    const exact = (text:string) => foldTraditionalChinese(text).normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu,'');
    if (exact(query.title)!==exact(hit.title) || exact(query.artist)!==exact(hit.artist)) return false;
    if (query.album && hit.album && exact(query.album)!==exact(hit.album)) return false;
    if (query.album && !hit.album && detectVersionKind(query.album)!=='original') return false;
    // 搜索结果正确也可能附带另一版的歌词。逐项核对，包括重复或相互冲突的头部。
    const expected = { ti: query.title, ar: query.artist, al: query.album || hit.album };
    for (const field of hit.lrcText.matchAll(/\[(ti|ar|al)\s*:\s*([^\]\r\n]+)\]/giu)) {
      const name = field[2]!.trim();
      const target = expected[field[1]!.toLowerCase() as keyof typeof expected];
      if (name && target && exact(name)!==exact(target)) return false;
    }
    const body = hit.lrcText.replace(/\[[^\]]*\]/gu,'').trim();
    if (INSTRUMENTAL_PLACEHOLDER_RE.test(body)) return false;
  }
  const times = new Set<number>();
  let last = -Infinity, bodyLines = 0;
  if (strict) for (const line of hit.lrcText.split(/\r?\n/u)) {
    if (/^\s*(?:\[\d{1,4}:\d{2}(?:[.:]\d{1,3})?\])+\s*[^\s\[]/u.test(line)) bodyLines++;
  }
  if (strict && bodyLines < 3) return false;
  for (const match of hit.lrcText.matchAll(/\[(\d{1,4}):(\d{2})(?:[.:](\d{1,3}))?\]/gu)) {
    const second = Number(match[2]);
    if (second > 59) return false;
    const ms = (Number(match[1])*60 + second)*1000 + Number((match[3] ?? '').padEnd(3,'0')) - offset;
    if (ms < -5000 || ms > (query.durationMs ?? hit.durationMs ?? 3600000) + 5000) return false;
    if (strict && ms < last) return false;
    last = ms;
    times.add(ms);
  }
  return times.size >= (strict ? 3 : 2);
}

export class MultiSourceLyricsResolver {
  private readonly cooldownUntil = new Map<GovernanceLyricsProviderId, number>();

  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly netease?: MultiSourceLyricsNeteasePort,
  ) {}

  private isCooling(source: GovernanceLyricsProviderId): boolean {
    return (this.cooldownUntil.get(source) ?? 0) > Date.now();
  }

  private markCooldown(source: GovernanceLyricsProviderId, ms = 30_000): void {
    this.cooldownUntil.set(source, Date.now() + ms);
  }

  private async fetchJson<T>(
    source: GovernanceLyricsProviderId,
    url: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
    timeoutMs = 5500,
  ): Promise<T | null> {
    if (signal?.aborted || this.isCooling(source)) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await this.fetchImpl(url, {
        signal: signal ? AbortSignal.any([ctrl.signal,signal]) : ctrl.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Mousa/7.1.8',
          Accept: 'application/json, text/plain',
          ...headers,
        },
      });
      if (resp.status === 429 || resp.status === 403 || resp.status === 503) {
        this.markCooldown(source, 30_000);
        return null;
      }
      if (!resp.ok) return null;
      const text = await resp.text();
      return JSON.parse(text) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private pickSourceOrder(query: MultiSourceLyricsTrackQuery): GovernanceLyricsProviderId[] {
    const sample = `${query.title} ${query.artist ?? ''}`;
    const hasKanaOrHangul = /[\u3041-\u3096\u30a1-\u30f6\uac00-\ud7af]/u.test(sample);
    const hasHanzi = /[\u4e00-\u9fff]/u.test(sample);
    if (hasKanaOrHangul || !hasHanzi) {
      // Japanese / Korean / Western: LRCLIB + NetEase first, then QQ/Kugou/Kuwo
      return ['lrclib', 'netease', 'qq', 'kugou', 'kuwo'];
    }
    // Chinese (Mandarin / Cantonese): NetEase -> QQ -> Kugou -> Kuwo -> LRCLIB
    return ['netease', 'qq', 'kugou', 'kuwo', 'lrclib'];
  }

  private async queryNetease(query: MultiSourceLyricsTrackQuery, maxCandidates: number): Promise<MultiSourceLyricsCandidate[]> {
    if (!this.netease?.searchTracks || !this.netease?.getLyrics || this.isCooling('netease')) return [];
    try {
      const q = (query.customQuery || [query.title, query.artist].filter(Boolean).join(' ')).trim();
      if (!q) return [];
      const page = await Promise.race([
        this.netease.searchTracks(q, { offset: 0, limit: 8 }),
        new Promise<null>(r => setTimeout(() => r(null), 5000)),
      ]);
      if (!page?.items?.length) return [];
      const out: MultiSourceLyricsCandidate[] = [];
      for (const item of page.items) {
        if (query.signal?.aborted) return [];
        const artistStr = item.artists.join(' / ');
        const score = query.customQuery
          ? 60
          : scoreTrackCandidate(query, {
              title: item.title,
              artist: artistStr,
              ...(item.album ? { album: item.album } : {}),
              ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
            });
        if (!query.customQuery && score < 60) continue;
        const snap = await Promise.race([
          this.netease.getLyrics(item.id),
          new Promise<null>(r => setTimeout(() => r(null), 4500)),
        ]);
        if (!snap) continue;
        const lrc = formatLyricsSnapshotToLrc(snap);
        if (!lrc || !isUsableSyncedLrc(lrc)) continue;
        out.push({
          id: `netease:${item.id}`,
          source: 'netease',
          sourceLabel: SOURCE_LABELS.netease,
          title: item.title,
          artist: artistStr,
          ...(item.album ? { album: item.album } : {}),
          ...(item.durationMs !== undefined && item.durationMs > 0 ? { durationMs: item.durationMs } : {}),
          synced: true,
          lrcText: lrc,
          score,
        });
        if (out.length >= maxCandidates) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  private async queryQq(query: MultiSourceLyricsTrackQuery, maxCandidates: number): Promise<MultiSourceLyricsCandidate[]> {
    const q = (query.customQuery || [query.title, query.artist].filter(Boolean).join(' ')).trim();
    if (!q) return [];
    const searchUrl = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&w=${encodeURIComponent(q)}&p=1&n=8`;
    const searchJson = await this.fetchJson<{
      code?: number;
      data?: {
        song?: {
          list?: Array<{
            songmid?: string;
            songname?: string;
            albumname?: string;
            interval?: number;
            singer?: Array<{ name?: string }>;
          }>;
        };
      };
    }>('qq', searchUrl, { Referer: 'https://y.qq.com/' }, query.signal);
    const list = searchJson?.data?.song?.list ?? [];
    if (list.length === 0) return [];
    const out: MultiSourceLyricsCandidate[] = [];
    for (const row of list) {
      const songmid = row.songmid?.trim();
      const title = row.songname?.trim() ?? '';
      const artist = (row.singer ?? []).map(s => s.name ?? '').filter(Boolean).join(' / ');
      const durationMs = typeof row.interval === 'number' && row.interval > 0 ? row.interval * 1000 : undefined;
      if (!songmid || !title) continue;
      const score = query.customQuery
        ? 60
        : scoreTrackCandidate(query, {
            title,
            artist,
            ...(row.albumname ? { album: row.albumname } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
      if (!query.customQuery && score < 60) continue;
      const bodyUrl = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?format=json&songmid=${encodeURIComponent(songmid)}&nobase64=0`;
      const bodyJson = await this.fetchJson<{ code?: number; lyric?: string }>('qq', bodyUrl, { Referer: 'https://y.qq.com/' }, query.signal);
      if (!bodyJson || bodyJson.code !== 0 || !bodyJson.lyric) continue;
      let lrc = '';
      try {
        lrc = Buffer.from(bodyJson.lyric, 'base64').toString('utf8');
      } catch {
        continue;
      }
      if (!isUsableSyncedLrc(lrc)) continue;
      out.push({
        id: `qq:${songmid}`,
        source: 'qq',
        sourceLabel: SOURCE_LABELS.qq,
        title,
        artist,
        ...(row.albumname ? { album: row.albumname } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        synced: true,
        lrcText: lrc,
        score,
      });
      if (out.length >= maxCandidates) break;
    }
    return out;
  }

  private async queryKugou(query: MultiSourceLyricsTrackQuery, maxCandidates: number): Promise<MultiSourceLyricsCandidate[]> {
    const keyword = (query.customQuery || (query.artist ? `${query.artist} - ${query.title}` : query.title)).trim();
    if (!keyword) return [];
    const durParam = query.durationMs && query.durationMs >= 10_000 && query.durationMs <= 3_600_000
      ? `&duration=${Math.round(query.durationMs)}`
      : '';
    const searchUrl = `https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=${encodeURIComponent(keyword)}${durParam}`;
    const searchJson = await this.fetchJson<{
      status?: number;
      candidates?: Array<{
        id?: string;
        accesskey?: string;
        song?: string;
        singer?: string;
        duration?: number;
      }>;
    }>('kugou', searchUrl, {}, query.signal);
    const cands = searchJson?.candidates ?? [];
    if (cands.length === 0) return [];
    const out: MultiSourceLyricsCandidate[] = [];
    for (const c of cands.slice(0, 8)) {
      const id = c.id?.trim();
      const accesskey = c.accesskey?.trim();
      const title = c.song?.trim() ?? '';
      const artist = c.singer?.trim() ?? '';
      const durationMs = typeof c.duration === 'number' && c.duration > 0 ? Math.round(c.duration) : undefined;
      if (!id || !accesskey || !title) continue;
      const score = query.customQuery
        ? 60
        : scoreTrackCandidate(query, {
            title,
            artist,
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
      if (!query.customQuery && score < 60) continue;
      const dlUrl = `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(id)}&accesskey=${encodeURIComponent(accesskey)}&fmt=lrc&charset=utf8`;
      const dlJson = await this.fetchJson<{ content?: string }>('kugou', dlUrl, {}, query.signal);
      if (!dlJson?.content) continue;
      let lrc = '';
      try {
        lrc = Buffer.from(dlJson.content, 'base64').toString('utf8').replace(/^\uFEFF/u, '');
      } catch {
        continue;
      }
      if (!isUsableSyncedLrc(lrc)) continue;
      out.push({
        id: `kugou:${id}`,
        source: 'kugou',
        sourceLabel: SOURCE_LABELS.kugou,
        title,
        artist,
        ...(durationMs !== undefined ? { durationMs } : {}),
        synced: true,
        lrcText: lrc,
        score,
      });
      if (out.length >= maxCandidates) break;
    }
    return out;
  }

  private async queryKuwo(query: MultiSourceLyricsTrackQuery, maxCandidates: number): Promise<MultiSourceLyricsCandidate[]> {
    const q = (query.customQuery || [query.title, query.artist].filter(Boolean).join(' ')).trim();
    if (!q) return [];
    const searchUrl = `https://search.kuwo.cn/r.s?all=${encodeURIComponent(q)}&ft=music&client=kt&pn=0&rn=8&rformat=json&encoding=utf8&mobi=1&vipver=1`;
    const searchJson = await this.fetchJson<{
      abslist?: Array<{
        MUSICRID?: string;
        NAME?: string;
        ARTIST?: string;
        ALBUM?: string;
        DURATION?: string | number;
      }>;
    }>('kuwo', searchUrl, {}, query.signal);
    const list = searchJson?.abslist ?? [];
    if (list.length === 0) return [];
    const out: MultiSourceLyricsCandidate[] = [];
    for (const row of list) {
      const rid = String(row.MUSICRID ?? '').replace(/^MUSIC_/u, '').trim();
      const title = String(row.NAME ?? '').trim();
      const artist = String(row.ARTIST ?? '').replace(/&/gu, ' / ').trim();
      const album = String(row.ALBUM ?? '').trim();
      const durNum = Number(row.DURATION);
      const durationMs = Number.isFinite(durNum) && durNum > 0 ? Math.round(durNum * 1000) : undefined;
      if (!rid || !title) continue;
      const score = query.customQuery
        ? 60
        : scoreTrackCandidate(query, {
            title,
            artist,
            ...(album ? { album } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
      if (!query.customQuery && score < 60) continue;
      const lrcUrl = `https://www.kuwo.cn/openapi/v1/www/lyric/getlyric?musicId=${encodeURIComponent(rid)}`;
      const lrcJson = await this.fetchJson<{
        data?: { lrclist?: Array<{ time?: string | number; lineLyric?: string }> | null };
      }>('kuwo', lrcUrl, {}, query.signal);
      const lrclist = lrcJson?.data?.lrclist;
      if (!Array.isArray(lrclist) || lrclist.length < 3) continue;
      const lines: string[] = [];
      for (const item of lrclist) {
        const t = Number(item.time);
        const text = typeof item.lineLyric === 'string' ? item.lineLyric.trim() : '';
        if (!Number.isFinite(t) || t < 0 || !text) continue;
        lines.push(`${formatLrcTimestamp(t * 1000)}${text}`);
      }
      const lrc = lines.join('\n');
      if (!isUsableSyncedLrc(lrc)) continue;
      out.push({
        id: `kuwo:${rid}`,
        source: 'kuwo',
        sourceLabel: SOURCE_LABELS.kuwo,
        title,
        artist,
        ...(album ? { album } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        synced: true,
        lrcText: lrc,
        score,
      });
      if (out.length >= maxCandidates) break;
    }
    return out;
  }

  private async queryLrclib(query: MultiSourceLyricsTrackQuery, maxCandidates: number): Promise<MultiSourceLyricsCandidate[]> {
    const sp = new URLSearchParams();
    if (query.customQuery) {
      sp.set('q', query.customQuery);
    } else {
      sp.set('track_name', query.title);
      if (query.artist) sp.set('artist_name', query.artist);
    }
    const url = `https://lrclib.net/api/search?${sp.toString()}`;
    const arr = await this.fetchJson<Array<{
      id?: number;
      trackName?: string;
      artistName?: string;
      albumName?: string;
      duration?: number;
      instrumental?: boolean;
      syncedLyrics?: string;
      plainLyrics?: string;
    }>>('lrclib', url, {}, query.signal);
    if (!Array.isArray(arr) || arr.length === 0) return [];
    const out: MultiSourceLyricsCandidate[] = [];
    for (const r of arr) {
      if (r.instrumental === true) continue;
      const lrc = typeof r.syncedLyrics === 'string' && r.syncedLyrics.trim() ? r.syncedLyrics.trim() : '';
      if (!lrc || !isUsableSyncedLrc(lrc)) continue;
      const title = r.trackName?.trim() ?? '';
      const artist = r.artistName?.trim() ?? '';
      const durationMs = typeof r.duration === 'number' && r.duration > 0 ? Math.round(r.duration * 1000) : undefined;
      const score = query.customQuery
        ? 60
        : scoreTrackCandidate(query, {
            title,
            artist,
            ...(r.albumName ? { album: r.albumName } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
          });
      if (!query.customQuery && score < 60) continue;
      out.push({
        id: `lrclib:${r.id ?? out.length + 1}`,
        source: 'lrclib',
        sourceLabel: SOURCE_LABELS.lrclib,
        title,
        artist,
        ...(r.albumName ? { album: r.albumName } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        synced: true,
        lrcText: lrc,
        score,
      });
      if (out.length >= maxCandidates) break;
    }
    return out;
  }

  private async queryOneSource(
    source: GovernanceLyricsProviderId,
    query: MultiSourceLyricsTrackQuery,
    maxCandidates: number,
  ): Promise<MultiSourceLyricsCandidate[]> {
    switch (source) {
      case 'netease': return this.queryNetease(query, maxCandidates);
      case 'qq': return this.queryQq(query, maxCandidates);
      case 'kugou': return this.queryKugou(query, maxCandidates);
      case 'kuwo': return this.queryKuwo(query, maxCandidates);
      case 'lrclib': return this.queryLrclib(query, maxCandidates);
    }
  }

  /**
   * 后台批量模式：按语种智能排序依次尝试五路源，命中首个高置信同步歌词（score >= 70）即刻返回，省流且极快。
   */
  async findBestSyncedLyrics(query: MultiSourceLyricsTrackQuery, strict = false): Promise<MultiSourceLyricsCandidate | null> {
    const order = this.pickSourceOrder(query);
    let fallback: MultiSourceLyricsCandidate | null = null;
    for (const src of order) {
      query.signal?.throwIfAborted();
      if (this.isCooling(src)) continue;
      const hits = await this.queryOneSource(src, query, 2);
      query.signal?.throwIfAborted();
      for (const hit of [...hits].sort((a,b) => b.score-a.score)) {
        if (!timedLyricsMatch(query,hit,strict)) continue;
        if (hit.score >= 75) return hit;
        if (!fallback || hit.score > fallback.score) fallback = hit;
      }
    }
    return fallback && fallback.score >= 60 ? fallback : null;
  }

  /**
   * 单曲手动检索弹窗模式：并行检索全部五路源并按匹配度与时长接近度排序，最多返回 12 条。
   */
  async searchAllSources(query: MultiSourceLyricsTrackQuery): Promise<MultiSourceLyricsCandidate[]> {
    const order = this.pickSourceOrder(query);
    const settled = await Promise.allSettled(order.map(src => this.queryOneSource(src, query, 3)));
    const all: MultiSourceLyricsCandidate[] = [];
    for (const res of settled) {
      if (res.status === 'fulfilled') all.push(...res.value);
    }
    all.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (query.durationMs && a.durationMs && b.durationMs) {
        return Math.abs(a.durationMs - query.durationMs) - Math.abs(b.durationMs - query.durationMs);
      }
      return 0;
    });
    return all.slice(0, 12);
  }
}
