import {
  type ExternalReleaseCandidate,
  type ExternalReleaseDisc,
  type ExternalReleaseTrack,
  type LookupCallDiagnostics,
  type ReleaseSourceHealthSnapshot,
  type ReleaseSourceLookupPort,
  type SourceHealthStatus,
  type UpstreamLookupStatus,
} from './release-matcher.js';
import { normalizeBarcode, normalizeCatalogNumber, normalizeMediaType, normalizeReleaseCountry } from './release-evidence.js';
import { fingerprint, hasFpcalc } from './recording-match.js';
import { defaultProxyAwareFetch } from './proxy-fetch.js';

/**
 * Phase 3 · 限速与退避保护的多源发行查询适配器
 *
 * 1. 强证据主源：
 *    - **MusicBrainz WS/2**（DiscID / MBID / Barcode / CatNo / ISRC / 名称，严格 1 req/s）
 *    - **Discogs API**（可选个人只读 Token，港台首版 / 日版 / T113 / SACD / 厂牌目录号与实体封面极强）
 *    - **AcoustID 多轨联合抽样**（`meta=recordings+releasegroups+releases`，放开单人限制支持合唱/合辑/零标签 WAV）
 * 2. 华语受控弱证据源：
 *    - **网易云（复用既有端口） + Apple iTunes Search**（严格标 `evidenceTier: 'weak'`，仅补空缺资料，绝不串版归组）
 * 3. 源级熔断退避：
 *    - 429 / 503 严格遵守 `Retry-After`；连续失败按 5s → 10s → 20s → ... 最大 180s 源级暂停，绝不污染单张专辑失败计数。
 */

export interface GovernanceExternalSourceConfig {
  readonly userAgent?: string;
  readonly discogsToken?: string;
  readonly acoustIdClientKey?: string;
  readonly neteaseSearchAlbums?: (
    query: string,
    signal?: AbortSignal,
  ) => Promise<
    readonly {
      id: string;
      albumName: string;
      artistName: string;
      year?: number;
      artworkUrl?: string;
      tracks: readonly { trackNumber: number; title: string; artist: string; durationMs?: number }[];
    }[]
  >;
  readonly resolveTrackFilePath?: (trackId: string, relativePath: string) => string | undefined;
  readonly fetchImpl?: typeof fetch;
  /** R6 #05: 实时联网许可校验；运行中撤回授权时在发起下一次请求/详情前立刻终止，绝不额外外发。 */
  readonly isOnlineAllowed?: () => boolean;
}

const SHORT_RETRY_AFTER_MAX_SEC = 3;
const SHORT_PAUSE_WAIT_MAX_MS = 4_000;

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function escapeLucenePhrase(raw: string): string {
  return raw.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').trim();
}

function cleanSearchTitle(raw: string): string {
  return raw
    .replace(/"/gu, '')
    // 去掉前后盘号后缀：CD1 / Disc 1 / (disc 1) / [CD2]
    .replace(/\s*(?:[\(\[（【]\s*(?:cd|disc|disk)\s*\d+\s*[\)\]）】]|(?:cd|disc|disk)\s*\d+)\s*$/giu, '')
    // 去掉发烧再版/载体前缀或括号标签：复黑王 / K2HD / HQCD / XRCD / SACD / LPCD / 24K / SHM-CD / MQA
    .replace(/^(?:复黑王|復黑王|k2hd|hqcd|xrcd\d*|sacd|lpcd\d*|shm-?cd|24k(?:\s*金碟)?|mqa(?:\s*cd)?)\s*[-·:：\s]+/iu, '')
    .replace(/\s*[\(\[（【][^)\]）】]*(?:复黑王|復黑王|k2hd|hqcd|xrcd|sacd|lpcd|shm-?cd|24k|mqa|remaster|dsd|flac|wav|ape)[^)\]）】]*[\)\]）】]/giu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function primarySearchArtist(raw: string): string {
  const cleaned = raw.replace(/"/gu, '').trim();
  const first = cleaned.split(/[;；、\/]/u)[0]?.trim() ?? '';
  return first || cleaned;
}

function hasCjkChars(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(text);
}

class SourceRateBreaker {
  private nextAllowedAt = 0;
  private consecutiveFailures = 0;
  private pausedUntil = 0;
  private authBlockedUntil = 0;

  constructor(private readonly minIntervalMs: number) {}

  isAuthBlocked(now = Date.now()): boolean {
    return now < this.authBlockedUntil;
  }

  isLongPaused(now = Date.now()): boolean {
    return this.pausedUntil - now > SHORT_PAUSE_WAIT_MAX_MS;
  }

  isPaused(now = Date.now()): boolean {
    return now < this.pausedUntil;
  }

  async waitTurn(signal?: AbortSignal): Promise<boolean> {
    const now = Date.now();
    if (this.pausedUntil > now) {
      const pauseRemain = this.pausedUntil - now;
      if (pauseRemain > SHORT_PAUSE_WAIT_MAX_MS) return false;
      await sleepAbortable(pauseRemain, signal);
    }
    const afterPause = Date.now();
    const waitMs = Math.max(0, this.nextAllowedAt - afterPause);
    if (waitMs > 0) {
      await sleepAbortable(waitMs, signal);
    }
    this.nextAllowedAt = Date.now() + this.minIntervalMs;
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.pausedUntil = 0;
    this.authBlockedUntil = 0;
  }

  recordAuthFailure(pauseMs = 15 * 60_000): void {
    const until = Date.now() + Math.max(1_000, pauseMs);
    this.authBlockedUntil = Math.max(this.authBlockedUntil, until);
    this.pausedUntil = Math.max(this.pausedUntil, until);
  }

  recordFailure(retryAfterSeconds?: number): void {
    this.consecutiveFailures += 1;
    const backoffMs =
      retryAfterSeconds && retryAfterSeconds > 0
        ? Math.min(180_000, retryAfterSeconds * 1000)
        : Math.min(180_000, 5_000 * 2 ** Math.min(5, this.consecutiveFailures - 1));
    this.pausedUntil = Date.now() + backoffMs;
  }
}

function parseRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : undefined;
}

function parseDiscogsDurationMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = /^(\d{1,3}):([0-5]\d)$/u.exec(raw.trim());
  if (!m) return undefined;
  return (Number(m[1]) * 60 + Number(m[2])) * 1000;
}

function parseYear(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1880 && raw <= 2099) return raw;
  if (typeof raw === 'string') {
    const m = /\b(19\d{2}|20\d{2})\b/u.exec(raw);
    if (m) return Number(m[1]);
  }
  return undefined;
}

function formatMbArtistCredit(credits: unknown): { primary: string; all: string[] } {
  if (!Array.isArray(credits) || credits.length === 0) return { primary: '', all: [] };
  let joined = '';
  const all: string[] = [];
  for (const c of credits) {
    if (!c || typeof c !== 'object') continue;
    const obj = c as { name?: string; joinphrase?: string; artist?: { name?: string } };
    const name = (obj.name || obj.artist?.name || '').trim();
    if (!name) continue;
    all.push(name);
    joined += name + (typeof obj.joinphrase === 'string' ? obj.joinphrase : '');
  }
  return { primary: joined.trim() || all[0] || '', all };
}

export function mapMusicBrainzReleaseToCandidate(raw: Record<string, unknown>): ExternalReleaseCandidate | null {
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!id || !title) return null;

  const credit = formatMbArtistCredit(raw['artist-credit']);
  const rg = raw['release-group'] && typeof raw['release-group'] === 'object' ? (raw['release-group'] as Record<string, unknown>) : null;
  const externalGroupId = typeof rg?.id === 'string' ? rg.id.trim().toLowerCase() : undefined;

  const labelInfo = Array.isArray(raw['label-info']) ? (raw['label-info'] as Array<Record<string, unknown>>) : [];
  const firstLabelInfo = labelInfo.find((x) => x && (x['catalog-number'] || (x.label as Record<string, unknown> | undefined)?.name));
  const labelObj = firstLabelInfo?.label && typeof firstLabelInfo.label === 'object' ? (firstLabelInfo.label as Record<string, unknown>) : null;
  const label = typeof labelObj?.name === 'string' && labelObj.name.trim() ? labelObj.name.trim() : undefined;
  const catalogNumber = normalizeCatalogNumber(firstLabelInfo?.['catalog-number']);
  const barcode = normalizeBarcode(raw.barcode);
  const country = normalizeReleaseCountry(raw.country);
  const year = parseYear(raw.date) ?? parseYear(rg?.['first-release-date']);

  const rawMedia = Array.isArray(raw.media) ? (raw.media as Array<Record<string, unknown>>) : [];
  const discs: ExternalReleaseDisc[] = [];
  let media: string | undefined;

  for (let i = 0; i < rawMedia.length; i++) {
    const m = rawMedia[i]!;
    if (!media) media = normalizeMediaType(m.format);
    const discNumber = typeof m.position === 'number' && m.position > 0 ? m.position : i + 1;
    const rawTracks = Array.isArray(m.tracks) ? (m.tracks as Array<Record<string, unknown>>) : [];
    const tracks: ExternalReleaseTrack[] = [];
    for (let ti = 0; ti < rawTracks.length; ti++) {
      const tr = rawTracks[ti]!;
      const rec = tr.recording && typeof tr.recording === 'object' ? (tr.recording as Record<string, unknown>) : null;
      const tTitle = (typeof tr.title === 'string' && tr.title.trim()) || (typeof rec?.title === 'string' ? rec.title.trim() : '');
      if (!tTitle) continue;
      const tCredit = formatMbArtistCredit(tr['artist-credit'] ?? rec?.['artist-credit']);
      const len = typeof tr.length === 'number' && tr.length > 0 ? tr.length : typeof rec?.length === 'number' && rec.length > 0 ? rec.length : undefined;
      const isrcs = Array.isArray(rec?.isrcs) ? rec.isrcs : [];
      const firstIsrc = typeof isrcs[0] === 'string' ? isrcs[0] : undefined;
      const pos = typeof tr.position === 'number' && tr.position > 0 ? tr.position : ti + 1;
      tracks.push({
        discNumber,
        trackNumber: pos,
        title: tTitle,
        ...(tCredit.primary ? { artist: tCredit.primary } : {}),
        ...(tCredit.all.length > 0 ? { artists: tCredit.all } : {}),
        ...(len !== undefined ? { durationMs: Math.round(len) } : {}),
        ...(firstIsrc ? { isrc: firstIsrc } : {}),
        ...(typeof rec?.id === 'string' ? { recordingId: rec.id } : {}),
      });
    }
    if (tracks.length > 0) {
      discs.push({ discNumber, tracks });
    }
  }

  if (discs.length === 0) return null;

  const disambig = typeof raw.disambiguation === 'string' && raw.disambiguation.trim() ? raw.disambiguation.trim() : undefined;
  const coverArchive = raw['cover-art-archive'] && typeof raw['cover-art-archive'] === 'object'
    ? (raw['cover-art-archive'] as Record<string, unknown>)
    : null;
  const artworkUrl = coverArchive?.front === true ? `https://coverartarchive.org/release/${id}/front-500` : undefined;

  return {
    source: 'musicbrainz',
    evidenceTier: 'strong',
    externalReleaseId: id,
    ...(externalGroupId ? { externalGroupId } : {}),
    title,
    artist: credit.primary || 'Unknown Artist',
    ...(credit.all.length > 0 ? { artists: credit.all } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(country ? { country } : {}),
    ...(media ? { media } : {}),
    ...(label ? { label } : {}),
    ...(catalogNumber ? { catalogNumber } : {}),
    ...(barcode ? { barcode } : {}),
    ...(disambig ? { editionLabel: disambig } : {}),
    ...(artworkUrl ? { artworkUrl } : {}),
    discs,
  };
}

export function mapDiscogsReleaseToCandidate(raw: Record<string, unknown>): ExternalReleaseCandidate | null {
  const id = raw.id !== undefined ? String(raw.id) : '';
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!id || !title) return null;

  const artistsArr = Array.isArray(raw.artists) ? (raw.artists as Array<Record<string, unknown>>) : [];
  const cleanDiscogsArtist = (name: string) => name.replace(/\s*\(\d+\)$/u, '').trim();
  const artists = artistsArr
    .map((a) => (typeof a?.name === 'string' ? cleanDiscogsArtist(a.name) : ''))
    .filter(Boolean);
  const artist = artists.join(' & ') || (typeof raw.artists_sort === 'string' ? cleanDiscogsArtist(raw.artists_sort) : 'Unknown Artist');

  const labels = Array.isArray(raw.labels) ? (raw.labels as Array<Record<string, unknown>>) : [];
  const label = typeof labels[0]?.name === 'string' && labels[0].name.trim() ? cleanDiscogsArtist(labels[0].name) : undefined;
  const catalogNumber = normalizeCatalogNumber(labels[0]?.catno);

  const identifiers = Array.isArray(raw.identifiers) ? (raw.identifiers as Array<Record<string, unknown>>) : [];
  const bcRow = identifiers.find((x) => typeof x?.type === 'string' && x.type.toLowerCase() === 'barcode');
  const barcode = normalizeBarcode(bcRow?.value);

  const formats = Array.isArray(raw.formats) ? (raw.formats as Array<Record<string, unknown>>) : [];
  const fmtDescs = Array.isArray(formats[0]?.descriptions)
    ? (formats[0]!.descriptions as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const fmtText = typeof formats[0]?.text === 'string' ? formats[0].text.trim() : '';
  const media = normalizeMediaType([formats[0]?.name, ...fmtDescs, fmtText].filter(Boolean).join(' '));
  const editionParts = [
    ...fmtDescs.filter((d) => /remaster|limited|first|reissue|sacd|shm|xrcd|k2hd|lpcd|hdcd|deluxe|mono|club/iu.test(d)),
    ...(fmtText ? [fmtText] : []),
  ];
  const editionLabel = editionParts.length > 0 ? editionParts.slice(0, 3).join(' · ') : undefined;

  const country = normalizeReleaseCountry(raw.country);
  const year = parseYear(raw.year) ?? parseYear(raw.released);
  const masterId = raw.master_id ? `discogs-master:${raw.master_id}` : undefined;

  const images = Array.isArray(raw.images) ? (raw.images as Array<Record<string, unknown>>) : [];
  const primaryImg = images.find((im) => im?.type === 'primary') ?? images[0];
  const artworkUrl =
    typeof primaryImg?.uri === 'string' && /^https:\/\//u.test(primaryImg.uri)
      ? primaryImg.uri
      : typeof raw.thumb === 'string' && /^https:\/\//u.test(raw.thumb)
        ? raw.thumb
        : undefined;

  const rawTracklist = Array.isArray(raw.tracklist) ? (raw.tracklist as Array<Record<string, unknown>>) : [];
  const byDisc = new Map<number, ExternalReleaseTrack[]>();
  let fallbackTrackNum = 0;

  for (const item of rawTracklist) {
    if (item?.type_ && item.type_ !== 'track') continue;
    const tTitle = typeof item?.title === 'string' ? item.title.trim() : '';
    if (!tTitle) continue;
    const posStr = typeof item?.position === 'string' ? item.position.trim() : '';
    let discNumber = 1;
    let trackNumber = ++fallbackTrackNum;
    const discPosMatch = /^(?:CD|DISC)?\s*(\d+)[-.](\d+)$/iu.exec(posStr);
    const simpleNumMatch = /^(\d+)$/u.exec(posStr);
    if (discPosMatch) {
      discNumber = Number(discPosMatch[1]);
      trackNumber = Number(discPosMatch[2]);
    } else if (simpleNumMatch) {
      trackNumber = Number(simpleNumMatch[1]);
    }
    const tArtistsArr = Array.isArray(item?.artists) ? (item.artists as Array<Record<string, unknown>>) : [];
    const tArtists = tArtistsArr
      .map((a) => (typeof a?.name === 'string' ? cleanDiscogsArtist(a.name) : ''))
      .filter(Boolean);
    const durMs = parseDiscogsDurationMs(item?.duration);
    const list = byDisc.get(discNumber) ?? [];
    list.push({
      discNumber,
      trackNumber,
      title: tTitle,
      ...(tArtists.length > 0 ? { artist: tArtists.join(' & '), artists: tArtists } : {}),
      ...(durMs !== undefined ? { durationMs: durMs } : {}),
    });
    byDisc.set(discNumber, list);
  }

  const discs: ExternalReleaseDisc[] = [...byDisc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([discNumber, tracks]) => ({ discNumber, tracks }));

  if (discs.length === 0) return null;

  return {
    source: 'discogs',
    evidenceTier: 'strong',
    externalReleaseId: id,
    ...(masterId ? { externalGroupId: masterId } : {}),
    title,
    artist,
    ...(artists.length > 0 ? { artists } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(country ? { country } : {}),
    ...(media ? { media } : {}),
    ...(label ? { label } : {}),
    ...(catalogNumber ? { catalogNumber } : {}),
    ...(barcode ? { barcode } : {}),
    ...(editionLabel ? { editionLabel } : {}),
    ...(artworkUrl ? { artworkUrl } : {}),
    discs,
  };
}

/**
 * 构建生产级组合外部源端口（MusicBrainz + Discogs + AcoustID 抽样 + 华语受控弱源）。
 * 所有网络调用内置超时、速率限制、源级退避熔断；Discogs / AcoustID 未配置密钥时静默跳过。
 */
export function createExternalReleaseLookupPort(config: GovernanceExternalSourceConfig = {}): ReleaseSourceLookupPort {
  const fetchFn = config.fetchImpl ?? defaultProxyAwareFetch;
  const userAgent = config.userAgent ?? 'Mousa/7.10 (https://github.com/Matt12377/MusicBridge)';
  const mbBreaker = new SourceRateBreaker(1350); // MusicBrainz strict 1 req/s + safety headroom against search-shed
  const discogsBreaker = new SourceRateBreaker(1100);
  const acoustIdBreaker = new SourceRateBreaker(400);
  const itunesBreaker = new SourceRateBreaker(1600); // Apple Search API conservative rate limit

  const sourceHealth: Record<keyof ReleaseSourceHealthSnapshot, SourceHealthStatus> = {
    musicbrainz: 'configured',
    discogs: config.discogsToken?.trim() ? 'configured' : 'unconfigured',
    acoustid: config.acoustIdClientKey?.trim() ? 'configured' : 'unconfigured',
    itunes: 'configured',
    netease: config.neteaseSearchAlbums ? 'configured' : 'unconfigured',
  };

  let lastCallStatus: UpstreamLookupStatus = 'ok';
  let lastCallPartialFailure = false;

  function resetCallDiag(): void {
    lastCallStatus = 'ok';
    lastCallPartialFailure = false;
  }

  function noteCallFailure(status: 'auth_error' | 'rate_limited' | 'unavailable'): void {
    lastCallPartialFailure = true;
    if (lastCallStatus === 'ok' || lastCallStatus === 'not_found') {
      lastCallStatus = status;
    }
  }

  async function fetchJsonSafe(
    url: string,
    breaker: SourceRateBreaker,
    sourceKey: keyof ReleaseSourceHealthSnapshot,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 'not_found' | 'auth_error' | 'rate_limited' | 'unavailable' }> {
    if (config.isOnlineAllowed && !config.isOnlineAllowed()) {
      noteCallFailure('unavailable');
      return { ok: false, status: 'unavailable' };
    }
    if (breaker.isAuthBlocked()) {
      sourceHealth[sourceKey] = 'auth_error';
      noteCallFailure('auth_error');
      return { ok: false, status: 'auth_error' };
    }
    if (breaker.isLongPaused()) {
      const pausedReason = sourceHealth[sourceKey] === 'unavailable' ? 'unavailable' : 'rate_limited';
      sourceHealth[sourceKey] = pausedReason;
      noteCallFailure(pausedReason);
      return { ok: false, status: pausedReason };
    }
    const maxAttempts = 3; // 仅在服务端明确返回短期 Retry-After (1..3s，如 MusicBrainz search-shed 503) 时礼貌重试最多 2 次
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const ok = await breaker.waitTurn(signal);
        if (!ok) {
          const pausedReason = breaker.isAuthBlocked()
            ? 'auth_error'
            : sourceHealth[sourceKey] === 'unavailable'
              ? 'unavailable'
              : 'rate_limited';
          sourceHealth[sourceKey] = pausedReason;
          noteCallFailure(pausedReason);
          return { ok: false, status: pausedReason };
        }
        if (config.isOnlineAllowed && !config.isOnlineAllowed()) {
          noteCallFailure('unavailable');
          return { ok: false, status: 'unavailable' };
        }
        const timeoutSig = AbortSignal.timeout(12_000);
        const mergedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
        const res = await fetchFn(url, {
          ...init,
          signal: mergedSig,
          headers: {
            'User-Agent': userAgent,
            Accept: 'application/json',
            ...(init.headers ?? {}),
          },
        });
        if (res.status === 401 || res.status === 403) {
          breaker.recordAuthFailure();
          sourceHealth[sourceKey] = 'auth_error';
          noteCallFailure('auth_error');
          return { ok: false, status: 'auth_error' };
        }
        if (res.status === 429 || res.status === 503) {
          const retryAfter = parseRetryAfter(res);
          if (
            retryAfter !== undefined &&
            retryAfter >= 1 &&
            retryAfter <= SHORT_RETRY_AFTER_MAX_SEC &&
            attempt + 1 < maxAttempts &&
            !signal?.aborted &&
            (!config.isOnlineAllowed || config.isOnlineAllowed())
          ) {
            const jitterMs = 250 + ((attempt + 1) * 180);
            await sleepAbortable(retryAfter * 1000 + jitterMs, signal);
            continue;
          }
          breaker.recordFailure(retryAfter);
          const status = res.status === 429 ? 'rate_limited' : 'unavailable';
          sourceHealth[sourceKey] = status;
          noteCallFailure(status);
          return { ok: false, status };
        }
        if (res.status === 404) {
          breaker.recordSuccess();
          sourceHealth[sourceKey] = 'ok';
          if (lastCallStatus === 'ok') lastCallStatus = 'not_found';
          return { ok: false, status: 'not_found' };
        }
        if (!res.ok) {
          breaker.recordFailure();
          sourceHealth[sourceKey] = 'unavailable';
          noteCallFailure('unavailable');
          return { ok: false, status: 'unavailable' };
        }
        breaker.recordSuccess();
        sourceHealth[sourceKey] = 'ok';
        return { ok: true, data: (await res.json()) as Record<string, unknown> };
      } catch {
        if (!signal?.aborted) {
          breaker.recordFailure();
          sourceHealth[sourceKey] = 'unavailable';
          noteCallFailure('unavailable');
        }
        return { ok: false, status: 'unavailable' };
      }
    }
    return { ok: false, status: 'unavailable' };
  }

  async function mbFetchReleaseById(mbid: string, signal?: AbortSignal): Promise<ExternalReleaseCandidate | null> {
    const url = `https://musicbrainz.org/ws/2/release/${encodeURIComponent(mbid)}?inc=recordings+artist-credits+labels+release-groups+isrcs+media&fmt=json`;
    const res = await fetchJsonSafe(url, mbBreaker, 'musicbrainz', {}, signal);
    return res.ok ? mapMusicBrainzReleaseToCandidate(res.data) : null;
  }

  async function discogsFetchReleaseById(releaseId: string, signal?: AbortSignal): Promise<ExternalReleaseCandidate | null> {
    if (!config.discogsToken?.trim()) return null;
    const url = `https://api.discogs.com/releases/${encodeURIComponent(releaseId)}`;
    const res = await fetchJsonSafe(
      url,
      discogsBreaker,
      'discogs',
      { headers: { Authorization: `Discogs token=${config.discogsToken.trim()}` } },
      signal,
    );
    return res.ok ? mapDiscogsReleaseToCandidate(res.data) : null;
  }

  async function discogsSearch(params: Record<string, string>, signal?: AbortSignal): Promise<ExternalReleaseCandidate[]> {
    if (!config.discogsToken?.trim()) return [];
    const qs = new URLSearchParams({ type: 'release', per_page: '5', ...params });
    const url = `https://api.discogs.com/database/search?${qs.toString()}`;
    const res = await fetchJsonSafe(
      url,
      discogsBreaker,
      'discogs',
      { headers: { Authorization: `Discogs token=${config.discogsToken.trim()}` } },
      signal,
    );
    if (!res.ok) return [];
    const results = Array.isArray(res.data?.results) ? (res.data.results as Array<{ id?: number | string }>) : [];
    const out: ExternalReleaseCandidate[] = [];
    for (const row of results.slice(0, 4)) {
      if (config.isOnlineAllowed && !config.isOnlineAllowed()) break;
      if (!row?.id) continue;
      const detail = await discogsFetchReleaseById(String(row.id), signal);
      if (detail) out.push(detail);
    }
    return out;
  }

  async function mbSearchReleases(luceneQuery: string, limit: number, signal?: AbortSignal): Promise<ExternalReleaseCandidate[]> {
    if (config.isOnlineAllowed && !config.isOnlineAllowed()) return [];
    const qs = new URLSearchParams({ query: luceneQuery, limit: String(limit), fmt: 'json' });
    const url = `https://musicbrainz.org/ws/2/release?${qs.toString()}`;
    const res = await fetchJsonSafe(url, mbBreaker, 'musicbrainz', {}, signal);
    if (!res.ok) return [];
    const releases = Array.isArray(res.data?.releases) ? (res.data.releases as Array<{ id?: string }>) : [];
    const out: ExternalReleaseCandidate[] = [];
    for (const r of releases.slice(0, limit)) {
      if (config.isOnlineAllowed && !config.isOnlineAllowed()) break;
      if (!r?.id) continue;
      const full = await mbFetchReleaseById(r.id, signal);
      if (full) out.push(full);
    }
    return out;
  }

  async function searchItunesWeak(
    title: string,
    artist: string,
    expectedTrackCount: number,
    signal?: AbortSignal,
  ): Promise<ExternalReleaseCandidate[]> {
    if (config.isOnlineAllowed && !config.isOnlineAllowed()) return [];
    const cleanedTitle = cleanSearchTitle(title) || title.trim();
    const cleanedArtist = artist ? primarySearchArtist(artist) : '';
    const term = `${cleanedArtist} ${cleanedTitle}`.trim();
    if (!term) return [];

    const queryStorefront = async (country: 'HK' | 'US'): Promise<Array<Record<string, unknown>>> => {
      const qs = new URLSearchParams({ term, entity: 'album', limit: '6', country });
      const res = await fetchJsonSafe(`https://itunes.apple.com/search?${qs.toString()}`, itunesBreaker, 'itunes', {}, signal);
      if (!res.ok) return [];
      return Array.isArray(res.data?.results) ? (res.data.results as Array<Record<string, unknown>>) : [];
    };

    let countryUsed: 'HK' | 'US' = 'HK';
    let results = await queryStorefront('HK');
    if (results.length === 0 && !hasCjkChars(term) && (!config.isOnlineAllowed || config.isOnlineAllowed())) {
      countryUsed = 'US';
      results = await queryStorefront('US');
    }
    if (results.length === 0) return [];

    // 优先查曲目数最接近的 Top 2 候选，节省 40%–60% Apple Search 频次配额
    const ranked = [...results]
      .filter((col) => Boolean(col?.collectionId))
      .sort((a, b) => {
        if (expectedTrackCount <= 0) return 0;
        const da = typeof a.trackCount === 'number' ? Math.abs(a.trackCount - expectedTrackCount) : 999;
        const db = typeof b.trackCount === 'number' ? Math.abs(b.trackCount - expectedTrackCount) : 999;
        return da - db;
      })
      .slice(0, 2);

    const out: ExternalReleaseCandidate[] = [];
    for (const col of ranked) {
      if (config.isOnlineAllowed && !config.isOnlineAllowed()) break;
      const colId = col.collectionId;
      if (!colId) continue;
      const detailRes = await fetchJsonSafe(
        `https://itunes.apple.com/lookup?id=${encodeURIComponent(String(colId))}&entity=song&country=${countryUsed}`,
        itunesBreaker,
        'itunes',
        {},
        signal,
      );
      if (!detailRes.ok) continue;
      const items = Array.isArray(detailRes.data?.results) ? (detailRes.data.results as Array<Record<string, unknown>>) : [];
      const tracksRaw = items.filter((it) => it.wrapperType === 'track' && it.kind === 'song');
      if (tracksRaw.length === 0) continue;
      const byDisc = new Map<number, ExternalReleaseTrack[]>();
      for (const tr of tracksRaw) {
        const dn = typeof tr.discNumber === 'number' && tr.discNumber > 0 ? tr.discNumber : 1;
        const tn = typeof tr.trackNumber === 'number' && tr.trackNumber > 0 ? tr.trackNumber : (byDisc.get(dn)?.length ?? 0) + 1;
        const list = byDisc.get(dn) ?? [];
        list.push({
          discNumber: dn,
          trackNumber: tn,
          title: String(tr.trackName ?? '').trim(),
          artist: String(tr.artistName ?? '').trim(),
          ...(typeof tr.trackTimeMillis === 'number' && tr.trackTimeMillis > 0 ? { durationMs: tr.trackTimeMillis } : {}),
        });
        byDisc.set(dn, list);
      }
      const discs: ExternalReleaseDisc[] = [...byDisc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([discNumber, tracks]) => ({ discNumber, tracks }));
      const art = typeof col.artworkUrl100 === 'string' ? col.artworkUrl100.replace(/100x100bb/u, '600x600bb') : undefined;
      const itunesYear = parseYear(col.releaseDate);
      out.push({
        source: 'itunes',
        evidenceTier: 'weak',
        externalReleaseId: String(colId),
        title: String(col.collectionName ?? '').trim(),
        artist: String(col.artistName ?? '').trim(),
        ...(itunesYear !== undefined ? { year: itunesYear } : {}),
        ...(art ? { artworkUrl: art } : {}),
        discs,
      });
    }
    return out;
  }

  return {
    getSourceHealth(): ReleaseSourceHealthSnapshot {
      return { ...sourceHealth };
    },

    consumeLastCallDiagnostics(): LookupCallDiagnostics {
      const diag: LookupCallDiagnostics = {
        status: lastCallPartialFailure ? (lastCallStatus === 'ok' ? 'partial_failed' : lastCallStatus) : lastCallStatus,
        partialFailure: lastCallPartialFailure,
      };
      resetCallDiag();
      return diag;
    },

    async lookupByMbAlbumId(mbAlbumId, signal) {
      resetCallDiag();
      return mbFetchReleaseById(mbAlbumId, signal);
    },

    async lookupByDiscId(musicBrainzDiscId, signal) {
      resetCallDiag();
      // P1-1: MusicBrainz /ws/2/discid 不允许单独带 +media（会返回 HTTP 400），去掉 +media 后返回完整 media/tracks
      const url = `https://musicbrainz.org/ws/2/discid/${encodeURIComponent(musicBrainzDiscId)}?inc=recordings+artist-credits+labels+release-groups&fmt=json`;
      const res = await fetchJsonSafe(url, mbBreaker, 'musicbrainz', {}, signal);
      if (!res.ok) return [];
      const releases = Array.isArray(res.data?.releases) ? (res.data.releases as Array<Record<string, unknown>>) : [];
      return releases
        .map((r) => mapMusicBrainzReleaseToCandidate(r))
        .filter((x): x is ExternalReleaseCandidate => x !== null);
    },

    async lookupByBarcode(barcode, signal) {
      resetCallDiag();
      const out: ExternalReleaseCandidate[] = [];
      const [mbHits, dgHits] = await Promise.all([
        mbSearchReleases(`barcode:${barcode}`, 4, signal),
        discogsSearch({ barcode }, signal),
      ]);
      out.push(...mbHits, ...dgHits);
      return out;
    },

    async lookupByCatalogNumber(input, signal) {
      resetCallDiag();
      const out: ExternalReleaseCandidate[] = [];
      if (config.isOnlineAllowed && !config.isOnlineAllowed()) return out;
      // Discogs FIRST for catalog numbers (especially HK/TW/JP audiophile pressings!)
      const dgHits = await discogsSearch(
        {
          catno: input.catalogNumber,
          ...(input.label ? { label: input.label } : {}),
        },
        signal,
      );
      out.push(...dgHits);
      if (config.isOnlineAllowed && !config.isOnlineAllowed()) return out;
      const mbCatno = escapeLucenePhrase(input.catalogNumber);
      const mbLabel = input.label ? escapeLucenePhrase(input.label) : '';
      const mbQuery = mbLabel
        ? `catno:"${mbCatno}" AND label:"${mbLabel}"`
        : `catno:"${mbCatno}"`;
      const mbHits = await mbSearchReleases(mbQuery, 4, signal);
      out.push(...mbHits);
      return out;
    },

    async lookupByIsrcs(isrcs, signal) {
      resetCallDiag();
      const releaseCounts = new Map<string, number>();
      for (const isrc of isrcs.slice(0, 4)) {
        if (config.isOnlineAllowed && !config.isOnlineAllowed()) break;
        const url = `https://musicbrainz.org/ws/2/isrc/${encodeURIComponent(isrc)}?inc=releases&fmt=json`;
        const res = await fetchJsonSafe(url, mbBreaker, 'musicbrainz', {}, signal);
        if (!res.ok) continue;
        const recs = Array.isArray(res.data?.recordings) ? (res.data.recordings as Array<{ releases?: Array<{ id?: string }> }>) : [];
        const seenForThisIsrc = new Set<string>();
        for (const rec of recs) {
          for (const rel of rec.releases ?? []) {
            if (rel?.id && !seenForThisIsrc.has(rel.id)) {
              seenForThisIsrc.add(rel.id);
              releaseCounts.set(rel.id, (releaseCounts.get(rel.id) ?? 0) + 1);
            }
          }
        }
      }
      const rankedIds = [...releaseCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([id]) => id);
      const out: ExternalReleaseCandidate[] = [];
      for (const id of rankedIds) {
        const full = await mbFetchReleaseById(id, signal);
        if (full) out.push(full);
      }
      return out;
    },

    async lookupByAcoustIdSamples(samples, signal) {
      resetCallDiag();
      if (config.isOnlineAllowed && !config.isOnlineAllowed()) {
        noteCallFailure('unavailable');
        return [];
      }
      if (acoustIdBreaker.isAuthBlocked()) {
        sourceHealth.acoustid = 'auth_error';
        noteCallFailure('auth_error');
        return [];
      }
      if (acoustIdBreaker.isLongPaused()) {
        const pausedReason = sourceHealth.acoustid === 'unavailable' ? 'unavailable' : 'rate_limited';
        sourceHealth.acoustid = pausedReason;
        noteCallFailure(pausedReason);
        return [];
      }
      const clientKey = config.acoustIdClientKey?.trim();
      if (!clientKey || !hasFpcalc() || !config.resolveTrackFilePath) return [];
      const releaseVotes = new Map<string, number>();

      for (const sample of samples.slice(0, 4)) {
        if (signal?.aborted) break;
        if (config.isOnlineAllowed && !config.isOnlineAllowed()) {
          noteCallFailure('unavailable');
          break;
        }
        if (acoustIdBreaker.isAuthBlocked() || acoustIdBreaker.isLongPaused()) break;
        const filePath = config.resolveTrackFilePath(sample.trackId, sample.relativePath);
        if (!filePath) continue;
        const fp = await fingerprint(filePath, signal ?? AbortSignal.timeout(30_000), false).catch(() => undefined);
        if (!fp?.encoded) continue;

        const res = await fetchJsonSafe(
          'https://api.acoustid.org/v2/lookup',
          acoustIdBreaker,
          'acoustid',
          {
            method: 'POST',
            redirect: 'error',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client: clientKey,
              duration: String(Math.round(fp.duration)),
              fingerprint: fp.encoded,
              meta: 'recordings+releasegroups+releases',
              format: 'json',
            }),
          },
          signal,
        );
        if (!res.ok) continue;
        const results = Array.isArray(res.data?.results) ? (res.data.results as Array<Record<string, unknown>>) : [];
        const seenForSample = new Set<string>();
        for (const item of results) {
          const score = typeof item.score === 'number' ? item.score : 0;
          if (score < 0.85) continue;
          const recs = Array.isArray(item.recordings) ? (item.recordings as Array<Record<string, unknown>>) : [];
          for (const rec of recs) {
            const rgs = Array.isArray(rec.releasegroups) ? (rec.releasegroups as Array<Record<string, unknown>>) : [];
            for (const rg of rgs) {
              const rels = Array.isArray(rg.releases) ? (rg.releases as Array<{ id?: string }>) : [];
              for (const rel of rels) {
                if (rel?.id && !seenForSample.has(rel.id)) {
                  seenForSample.add(rel.id);
                  releaseVotes.set(rel.id, (releaseVotes.get(rel.id) ?? 0) + 1);
                }
              }
            }
          }
        }
      }

      const minVotes = samples.length >= 2 ? 2 : 1;
      const topIds = [...releaseVotes.entries()]
        .filter(([, votes]) => votes >= minVotes)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([id]) => id);

      const out: ExternalReleaseCandidate[] = [];
      for (const id of topIds) {
        const full = await mbFetchReleaseById(id, signal);
        if (full) out.push(full);
      }
      return out;
    },

    async searchStrongByName(input, signal) {
      resetCallDiag();
      const safeTitle = input.title.replace(/"/gu, '').trim();
      const safeArtist = (input.isClassical && input.composer ? input.composer : input.artist).replace(/"/gu, '').trim();
      const mbTitle = escapeLucenePhrase(input.title);
      const mbArtist = escapeLucenePhrase(input.isClassical && input.composer ? input.composer : input.artist);
      const mbParts = [`release:"${mbTitle}"`];
      if (!input.isCompilation && mbArtist) {
        mbParts.push(`artist:"${mbArtist}"`);
      }
      if (input.trackCount > 0) {
        mbParts.push(`tracks:${input.trackCount}`);
      }
      const strictMbQuery = mbParts.join(' AND ');
      const [mbHitsStrict, dgHits] = await Promise.all([
        mbSearchReleases(strictMbQuery, 4, signal),
        discogsSearch(
          {
            release_title: cleanSearchTitle(safeTitle) || safeTitle,
            ...(!input.isCompilation && safeArtist ? { artist: primarySearchArtist(safeArtist) } : {}),
          },
          signal,
        ),
      ]);
      let mbHits = mbHitsStrict;
      // 当严格查询成功返回 0 条（非限流/故障）时，对带盘号/再版标记或多艺人分隔符的发行做一次清洗回退查询（后续仍经严格轨数与时长校验）
      if (
        mbHits.length === 0 &&
        !lastCallPartialFailure &&
        sourceHealth.musicbrainz === 'ok' &&
        (!config.isOnlineAllowed || config.isOnlineAllowed())
      ) {
        const cleanedTitle = escapeLucenePhrase(cleanSearchTitle(safeTitle) || safeTitle);
        const cleanedArtist = !input.isCompilation && safeArtist ? escapeLucenePhrase(primarySearchArtist(safeArtist)) : '';
        const fallbackParts = [`release:"${cleanedTitle || mbTitle}"`];
        if (cleanedArtist) fallbackParts.push(`artist:"${cleanedArtist}"`);
        const fallbackQuery = fallbackParts.join(' AND ');
        if (fallbackQuery !== strictMbQuery && (cleanedTitle || mbTitle)) {
          mbHits = await mbSearchReleases(fallbackQuery, 4, signal);
        }
      }
      return [...mbHits, ...dgHits];
    },

    async searchWeakCnByName(input, signal) {
      resetCallDiag();
      const out: ExternalReleaseCandidate[] = [];
      if (config.isOnlineAllowed && !config.isOnlineAllowed()) return out;
      if (config.neteaseSearchAlbums) {
        const cleanedTitle = cleanSearchTitle(input.title) || input.title.trim();
        const cleanedArtist = input.isCompilation ? '' : primarySearchArtist(input.artist);
        const query = `${cleanedArtist} ${cleanedTitle}`.trim();
        if (query.length > 0 && (!config.isOnlineAllowed || config.isOnlineAllowed())) {
          try {
            const hits = await config.neteaseSearchAlbums(query, signal);
            sourceHealth.netease = 'ok';
            for (const h of hits.slice(0, 4)) {
              if (h.tracks.length === 0) continue;
              out.push({
                source: 'netease',
                evidenceTier: 'weak',
                externalReleaseId: h.id,
                title: h.albumName,
                artist: h.artistName,
                ...(h.year !== undefined ? { year: h.year } : {}),
                ...(h.artworkUrl ? { artworkUrl: h.artworkUrl } : {}),
                discs: [
                  {
                    discNumber: 1,
                    tracks: h.tracks.map((t) => ({
                      discNumber: 1,
                      trackNumber: t.trackNumber,
                      title: t.title,
                      artist: t.artist,
                      ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
                    })),
                  },
                ],
              });
            }
          } catch {
            sourceHealth.netease = 'unavailable';
          }
        }
      }
      // 仅当网易云未返回轨数相近候选时补充查 Apple iTunes（避免误命中错版合辑后直接跳过 iTunes）
      const hasCloseNeteaseTrackCount =
        input.trackCount > 0 &&
        out.some((cand) => {
          const cnt = cand.discs.reduce((acc, d) => acc + d.tracks.length, 0);
          return Math.abs(cnt - input.trackCount) <= 1;
        });
      if ((out.length === 0 || !hasCloseNeteaseTrackCount) && (!config.isOnlineAllowed || config.isOnlineAllowed())) {
        const itunesHits = await searchItunesWeak(
          input.title,
          input.isCompilation ? '' : input.artist,
          input.trackCount,
          signal,
        );
        out.push(...itunesHits);
      }
      return out;
    },
  };
}
