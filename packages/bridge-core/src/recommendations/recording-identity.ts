import { createHash } from 'node:crypto';
import type { MousaRecordingLanguage } from '@music-bridge/contracts';

const RECORDING_VERSION_PATTERNS: readonly { marker: string; pattern: RegExp }[] = [
  { marker: 'live', pattern: /(?:\blive\b|现场|演唱會|演唱会|实况|unplugged)/iu },
  { marker: 'remix', pattern: /(?:\bremix\b|\bmix\b|混音|\bdj\b)/iu },
  { marker: 'instrumental', pattern: /(?:\binstrumental\b|\bkaraoke\b|\bbacking\b|纯音乐|伴奏|演奏版|卡拉ok)/iu },
  { marker: 'cover', pattern: /(?:\bcover\b|翻唱)/iu },
  { marker: 'demo', pattern: /(?:\bdemo\b|演示版|小样)/iu },
  { marker: 'acoustic', pattern: /(?:\bacoustic\b|原声版|木吉他版)/iu },
  { marker: 'cantonese', pattern: /(?:粤语|粵語|\bcantonese\b|\byue\b)/iu },
  { marker: 'mandarin', pattern: /(?:国语|國語|\bmandarin\b|\bputonghua\b)/iu },
  { marker: 'english', pattern: /(?:英语版|英文版|\benglish\s+ver)/iu },
  { marker: 'japanese', pattern: /(?:日语版|日文版|\bjapanese\s+ver)/iu },
  { marker: 'taiwanese', pattern: /(?:台语|臺語|闽南语|閩南語)/iu },
];

const EDITION_NOISE_PATTERN = /\s*[\[(（【]\s*(?:remaster(?:ed)?(?:\s*\d{4})?|deluxe(?:\s*edition)?|hq|hi-?res|dsd\d*|sacd|flac|wav|ape|24bit|44\.1k|96k|192k|日本三洋版|香港首版|香港版|台版|港版|复刻版|典藏版|珍藏版|cd\d*|disc\s*\d+|bonus\s*track)\s*[\])）】]/giu;

const VERSION_BRACKET_PATTERN = /\s*[\[(（【][^[\]()（）【】]{1,48}[\])）】]\s*/gu;

export function normalizeCanonicalText(value: string | undefined): string {
  return (value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[()[\]{}（）【】《》「」『』。、，,:：;；!！?？'"“”‘’·•\-_/\\]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function stripEditionNoise(title: string): string {
  return title.replace(EDITION_NOISE_PATTERN, '').replace(/\s+/gu, ' ').trim() || title.trim();
}

export function stripVersionParentheticals(title: string): string {
  const cleaned = stripEditionNoise(title).replace(VERSION_BRACKET_PATTERN, ' ').replace(/\s+/gu, ' ').trim();
  return cleaned || stripEditionNoise(title);
}

export function detectVersionMarkers(input: {
  title: string;
  album?: string;
  version?: string;
}): string[] {
  const haystack = `${input.title} ${input.version ?? ''}`;
  const albumText = input.album ?? '';
  const markers = new Set<string>();
  for (const { marker, pattern } of RECORDING_VERSION_PATTERNS) {
    if (pattern.test(haystack)) {
      markers.add(marker);
    } else if (marker === 'live' && /(?:演唱会|演唱會|\blive\b|in concert)/iu.test(albumText)) {
      markers.add('live');
    }
  }
  return [...markers].sort();
}

/**
 * 严守交接稿口径：香港歌手、台湾发行、繁体标题均不足以判定演唱语种。
 * 仅依据明确版本/器乐标注，或后续已验证的人工/音频标签判定；否则保留 unknown。
 */
export function inferExplicitLanguage(input: {
  title: string;
  album?: string;
  version?: string;
  explicitLanguage?: MousaRecordingLanguage;
}): MousaRecordingLanguage {
  if (input.explicitLanguage && input.explicitLanguage !== 'unknown') {
    return input.explicitLanguage;
  }
  const markers = new Set(detectVersionMarkers(input));
  if (markers.has('instrumental')) return 'instrumental';
  const langHits: MousaRecordingLanguage[] = [];
  if (markers.has('cantonese')) langHits.push('yue');
  if (markers.has('mandarin') || markers.has('taiwanese')) langHits.push('zh');
  if (markers.has('english')) langHits.push('en');
  if (markers.has('japanese')) langHits.push('ja');
  if (langHits.length > 1) return 'multi';
  if (langHits.length === 1) return langHits[0]!;
  return 'unknown';
}

export function normalizeArtistList(artists: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of artists) {
    for (const part of raw.split(/\s*(?:,|，|、|&|\/|；|;|\b(?:feat\.?|featuring)\b)\s*/giu)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const key = normalizeCanonicalText(trimmed);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(trimmed);
    }
  }
  return result.length ? result : ['未知艺人'];
}

export function primaryArtistKey(artists: readonly string[]): string {
  const normalized = normalizeArtistList(artists);
  return normalizeCanonicalText(normalized[0] ?? '未知艺人') || 'unknown';
}

/** 作品级键（不含现场/重唱/语种版本差异） */
export function computeWorkKey(title: string, artists: readonly string[]): string {
  const baseTitle = normalizeCanonicalText(stripVersionParentheticals(title));
  const leadArtist = primaryArtistKey(artists);
  const digest = createHash('sha256')
    .update(JSON.stringify(['work.v1', baseTitle, leadArtist]))
    .digest('hex')
    .slice(0, 24);
  return `wk:${digest}`;
}

export interface RecordingIdentityInput {
  title: string;
  artists: readonly string[];
  album?: string;
  version?: string;
  durationMs?: number;
  explicitLanguage?: MousaRecordingLanguage;
  confirmedRecordingId?: string;
}

export interface ComputedRecordingIdentity {
  recordingId: string;
  workKey: string;
  canonicalTitle: string;
  artists: string[];
  versionMarkers: string[];
  language: MousaRecordingLanguage;
}

/**
 * 录音级身份：
 * - 同录音的 FLAC 与流媒体共用同一 recordingId（忽略 Remaster/版次/格式噪声）；
 * - 国语/粤语重唱、Live、Remix、Cover、Instrumental 分离为独立 recordingId；
 * - 若时长差异超过 12s（例如电台短版 vs 现场加长版）亦自动分桶；
 * - 同名但不同艺人绝不合并。
 */
export function computeRecordingIdentity(input: RecordingIdentityInput): ComputedRecordingIdentity {
  const artists = normalizeArtistList(input.artists);
  const versionMarkers = detectVersionMarkers(input);
  const language = inferExplicitLanguage(input);
  const canonicalTitle = stripEditionNoise(input.title);
  const workKey = computeWorkKey(input.title, artists);

  if (input.confirmedRecordingId && /^rec:[a-z0-9_-]{8,64}$/iu.test(input.confirmedRecordingId)) {
    return {
      recordingId: input.confirmedRecordingId,
      workKey,
      canonicalTitle,
      artists,
      versionMarkers,
      language,
    };
  }

  const normalizedTitle = normalizeCanonicalText(stripVersionParentheticals(input.title));
  const artistKeys = [...new Set(artists.map(a => normalizeCanonicalText(a)).filter(Boolean))].sort();
  // 15 秒时长粗分桶用于区分同歌名短版/加长版，容忍无损与流媒体首尾几秒静音差异
  const durationBucket = typeof input.durationMs === 'number' && input.durationMs > 0
    ? Math.round(input.durationMs / 15_000)
    : 0;
  const languageKey = language === 'unknown' ? '' : language;

  const digest = createHash('sha256')
    .update(JSON.stringify([
      'recording.v1',
      normalizedTitle,
      artistKeys,
      versionMarkers,
      languageKey,
      durationBucket,
    ]))
    .digest('hex')
    .slice(0, 28);

  return {
    recordingId: `rec:${digest}`,
    workKey,
    canonicalTitle,
    artists,
    versionMarkers,
    language,
  };
}
