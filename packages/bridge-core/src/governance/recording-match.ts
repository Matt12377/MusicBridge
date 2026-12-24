import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { defaultProxyAwareFetch } from './proxy-fetch.js';

const execute = promisify(execFile);
export const normalized = (s: unknown): string => typeof s === 'string' ? s.normalize('NFC').trim() : '';
const key = (s: string): string => normalized(s).toLowerCase().normalize('NFKC').replace(/[\s\p{P}]/gu, '');
// 不把数字歌名、串烧分隔符或特殊标点当作占位值。联网过滤与允许纠错是两件事。
export const placeholder = (s:string) => !normalized(s)
  || /^(?:unknown(?: artist| title)?|未知(?:歌曲|歌手|艺术家|艺人|曲名)?|(?:track|音轨|轨道)[ ._-]*\d{1,3})$/iu.test(normalized(s));
export const credible = (s: string): boolean => !!key(s) && s.length <= 220
  && !/^(?:unknown.*|various(?:artists?)?|va|群星(?:合集)?|合辑|合輯|艺术家|艺人|佚名|未知.*|演唱者|歌手|artist|album|none|null|标题|专辑名|音轨\d*|track\d*|cd\d*|disc\d*|\d+)$/iu.test(key(s))
  && !/[\\/\x00-\x1f]|www\.|https?:|\.(?:com|net|cn)\b|60yp|原聲帶|网络歌手|詩歌集/iu.test(s);

export interface Identity { artist: string; title: string }
export interface Reference extends Identity { duration: number; values: Uint32Array }
export function scorePrint(a: Uint32Array, b: Uint32Array): number {
  const length = Math.min(a.length, b.length) - 100;
  if (length < 350) return 0;
  let best = 0;
  for (let offset = 0; offset <= 100; offset++) {
    let distance = 0;
    for (let i = 0; i < length; i++) {
      let v = a[i + 50]! ^ b[i + offset]!;
      v -= (v >>> 1) & 0x55555555;
      v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
      distance += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
    }
    best = Math.max(best, 1 - distance / (32 * length));
  }
  return best;
}

// 指纹仅提供录音线索，禁止跨发行复制专辑、封面、年份、曲序或内部 ID。
export function localMatch(probe: Pick<Reference, 'values' | 'duration'>, candidates: Reference[]): Identity | undefined {
  const groups = new Map<string, Identity & { score: number }>();
  for (const other of candidates) {
    if (Math.abs(probe.duration - other.duration) > 3 || !credible(other.artist) || !credible(other.title)) continue;
    const score = scorePrint(probe.values, other.values);
    const k = JSON.stringify([key(other.artist), key(other.title)]);
    if (score > (groups.get(k)?.score ?? 0)) groups.set(k, { artist: other.artist, title: other.title, score });
  }
  const [best, second] = [...groups.values()].sort((a, b) => b.score - a.score);
  return best && best.score >= 0.90 && best.score - (second?.score ?? 0) >= 0.08
    ? { artist: best.artist, title: best.title } : undefined;
}

export function findFpcalcBinary(): string | undefined {
  return ['/opt/homebrew/bin/fpcalc', '/usr/local/bin/fpcalc'].find(p => existsSync(p));
}
export function hasFpcalc(): boolean {
  return findFpcalcBinary() !== undefined;
}

export async function fingerprint(file: string, signal: AbortSignal, raw: boolean) {
  const binary = findFpcalcBinary();
  if (!binary) return undefined;
  const { stdout } = await execute(binary, ['-json', '-length', '120', ...(raw ? ['-raw'] : []), file],
    { timeout: 75_000, killSignal: 'SIGKILL', maxBuffer: 96 * 1024, signal });
  const value = JSON.parse(stdout) as { duration: number; fingerprint: string | number[] };
  if (!(value.duration >= 65 && value.duration <= 900)) return undefined;
  if (raw && Array.isArray(value.fingerprint) && value.fingerprint.length >= 450 && value.fingerprint.length <= 1200
    && value.fingerprint.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff)) {
    const values = Uint32Array.from(value.fingerprint);
    if (new Set(values).size >= 100) return { duration: value.duration, values };
  }
  if (!raw && typeof value.fingerprint === 'string' && /^[a-zA-Z0-9_-]{100,8192}$/u.test(value.fingerprint)) {
    return { duration: value.duration, encoded: value.fingerprint };
  }
  return undefined;
}

interface PublicHit { score: number; recordings?: Array<{ title?: string; duration?: number; artists?: Array<{ name: string }> }> }
export function publicMatch(hits: PublicHit[], duration: number): Identity | undefined {
  const sorted = [...hits].sort((a,b) => b.score - a.score);
  const first = sorted[0];
  if (!first || !Number.isFinite(first.score) || first.score < 0.95 || first.score - (sorted[1]?.score ?? 0) < 0.08) return undefined;
  const rows = first.recordings ?? [];
  if (!rows.length) return undefined;
  const titles = new Map<string, Identity>();
  for (const row of rows) {
    const artist = normalized(row.artists?.[0]?.name), title = normalized(row.title);
    if (row.artists?.length !== 1 || !credible(artist) || !credible(title) || !row.duration || Math.abs(row.duration - duration) > 3) return undefined;
    titles.set(JSON.stringify([key(artist), key(title)]), { artist, title });
  }
  return titles.size === 1 ? titles.values().next().value : undefined;
}

// 只查库，不提交录音。独立应用密钥只在主进程由本地环境注入，禁止写入日志、URL 或持久化缓存。
export async function lookupPrint(encoded: string, duration: number, client: string, signal: AbortSignal) {
  if (!client || !/^[a-zA-Z0-9_-]{100,8192}$/u.test(encoded) || duration < 65 || duration > 900) return undefined;
  const response = await defaultProxyAwareFetch('https://api.acoustid.org/v2/lookup', {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    body: new URLSearchParams({ client, duration: String(Math.round(duration)), fingerprint: encoded, meta: 'recordings', format: 'json' }),
  });
  if (!response.ok || Number(response.headers.get('content-length')) > 512_000) throw new Error('指纹服务暂不可用');
  const value = await response.json() as {status:string;results:PublicHit[]};
  return value.status === 'ok' && Array.isArray(value.results) ? publicMatch(value.results, duration) : undefined;
}

export function correction(current: Identity, match: Identity, independent?: Identity): Partial<Identity> {
  const artist = key(current.artist) === key(match.artist), title = key(current.title) === key(match.title);
  const corroborated = independent && key(independent.artist) === key(match.artist) && key(independent.title) === key(match.title);
  if (!credible(match.title) || !credible(match.artist)) return {};
  if (!placeholder(current.title) && !title && /(?:live|remix|伴奏|现场|演唱会|mix|version|版|串烧|medley|[／/])/iu.test(current.title)) return {};
  // 不用一条参考记录覆盖已有有效署名。可确认的占位值、艺人误填为曲名均须另一字段支持。
  const result: Partial<Identity> = {};
  if (!artist && (corroborated || (title && (placeholder(current.artist) || key(current.artist) === key(current.title))))) result.artist = match.artist;
  if (!title && (corroborated || (artist && (placeholder(current.title) || key(current.title) === key(current.artist))))) result.title = match.title;
  if (placeholder(current.title) && placeholder(current.artist)) return { artist: match.artist, title: match.title };
  return result;
}
