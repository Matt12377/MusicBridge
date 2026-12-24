/**
 * Mousa 7.1 Four-Layer Dual-Axis (Language × 9 Primary × 55 Sub-Genre) Classifier
 * & Optional MusicBrainz Online Album Genre Enricher.
 *
 * Hierarchy (higher-confidence layers are NEVER overwritten by lower layers):
 *   Layer 1 (0.90-0.98): Embedded audio GENRE tags + CUE REM GENRE normalized via genre-taxonomy.ts
 *   Layer 2 (0.75-0.88): Root folder & relative path prior + same-album majority consistency
 *   Layer 3 (0.85-0.92): Explicit user-triggered MusicBrainz album-level tag enrichment
 *   Layer 4 (0.55-0.84): Acoustic index V1/V2 fallback (legacy remap or CLAP CoreML audio scores)
 */

import {
  GENRE_TAXONOMY,
  type DualAxisClassification,
  type LanguageCode,
  type PrimaryGenreCode,
  inferDualAxisPriorFromPath,
  mapLegacyFlatGenreToDualAxis,
  normalizeLanguageCode,
  normalizeRawGenreList,
} from '@music-bridge/contracts';
import { defaultProxyAwareFetch } from './proxy-fetch.js';

const ALLOWED_SUBGENRES_BY_PRIMARY = new Map<PrimaryGenreCode, ReadonlySet<string>>(
  GENRE_TAXONOMY.map(g => [g.code, new Set(g.subGenres.map(s => s.code))]),
);

const CLASSICAL_CUE_RE = /古典|交响|交響|协奏|協奏|奏鸣|奏鳴|室内乐|室內樂|歌剧|歌劇|巴洛克|大提琴|小提琴|钢琴独奏|鋼琴獨奏|\bclassical\b|\bsymphony\b|\bconcerto\b|\bsonata\b|\bphilharmonic\b|\borchestra\b/iu;

export interface TrackGenreInput {
  trackId: string;
  rootLabel?: string;
  relativePath: string;
  title?: string;
  artist?: string;
  album?: string;
  embeddedGenres?: readonly string[];
  acousticPrimaryGenre?: string;
  acousticSubGenres?: readonly string[];
  acousticLanguage?: string;
  acousticConfidence?: number;
  existingOverlay?: {
    primaryGenre?: string;
    subGenres?: readonly string[];
    language?: string;
    region?: string;
    genreConfidence?: number;
    genreSource?: string;
  };
}

export function classifyTrackDualAxis(input: TrackGenreInput): DualAxisClassification | null {
  // Respect manual user overrides above all else
  if (input.existingOverlay?.genreSource === 'manual' && input.existingOverlay.primaryGenre) {
    return {
      primaryGenre: input.existingOverlay.primaryGenre as PrimaryGenreCode,
      subGenres: [...(input.existingOverlay.subGenres ?? [])],
      ...(input.existingOverlay.language ? { language: input.existingOverlay.language as LanguageCode } : {}),
      ...(input.existingOverlay.region ? { region: input.existingOverlay.region } : {}),
      confidence: 1.0,
      source: 'manual',
    };
  }

  // Layer 1: Embedded tags
  const embedded = input.embeddedGenres?.length
    ? normalizeRawGenreList(input.embeddedGenres)
    : null;

  // Layer 2: Root folder & relative path + script cues
  const prior = inferDualAxisPriorFromPath({
    ...(input.rootLabel ? { rootLabel: input.rootLabel } : {}),
    relativePath: input.relativePath,
    ...(input.title ? { title: input.title } : {}),
    ...(input.artist ? { artist: input.artist } : {}),
    ...(input.album ? { album: input.album } : {}),
  });

  // Layer 4: Acoustic index (either V2 dual-axis or V1 flat remap)
  let acoustic: DualAxisClassification | null = null;
  if (input.acousticPrimaryGenre) {
    acoustic = mapLegacyFlatGenreToDualAxis(input.acousticPrimaryGenre);
    if (acoustic && input.acousticSubGenres?.length && acoustic.subGenres.length === 0) {
      acoustic = { ...acoustic, subGenres: [...input.acousticSubGenres].slice(0, 3) };
    }
    if (acoustic && input.acousticConfidence !== undefined) {
      acoustic = { ...acoustic, confidence: Math.min(0.84, Math.max(0.55, input.acousticConfidence)) };
    }
    // 防止 V1 扁平声学模型把华语/日韩人声慢板抒情歌（如王菲《暗涌》、张学友）误归入古典！
    // 仅在路径/专辑/艺人明确出现古典交响乐线索，或置信度极高（>=0.92）且非华语人声目录时，才允许 legacy_remap 判为 classical。
    const isVocalPopRoot = /(?:^|\/)(?:华语|華語|国语|國語|粤语|粵語|日韩|日韓)(?:\/|$)/iu.test(`${input.rootLabel ?? ''}/${input.relativePath}`);
    const hasClassicalSignal = CLASSICAL_CUE_RE.test(`${input.rootLabel ?? ''} ${input.relativePath} ${input.album ?? ''} ${input.artist ?? ''}`);
    if (acoustic?.primaryGenre === 'classical' && acoustic.source === 'legacy_remap' && isVocalPopRoot && !hasClassicalSignal) {
      acoustic = null;
    }
  }

  // Fuse orthogonal axes independently:
  //   primaryGenre + subGenres priority: embedded > online overlay > strong dir_prior (Classical/Jazz/Pure) > acoustic > weak prior
  //   language priority: script/path prior (kana/hangul/cantonese/root) > embedded language > acoustic language
  const strongRootGenre = prior?.primaryGenre && prior.confidence >= 0.84 ? prior : null;

  const genreWinner =
    (embedded?.primaryGenre ? embedded : null)
    ?? (input.existingOverlay?.genreSource === 'online_db' && input.existingOverlay.primaryGenre
      ? {
          primaryGenre: input.existingOverlay.primaryGenre as PrimaryGenreCode,
          subGenres: [...(input.existingOverlay.subGenres ?? [])],
          confidence: input.existingOverlay.genreConfidence ?? 0.88,
          source: 'online_db' as const,
        }
      : null)
    ?? strongRootGenre
    ?? (acoustic?.primaryGenre ? acoustic : null)
    ?? (prior?.primaryGenre ? prior : null);

  // 严格保证所有 subGenres 均隶属于最终胜出的 primaryGenre（杜绝主/子流派跨大类错配！）
  const allowedSubs = genreWinner?.primaryGenre
    ? ALLOWED_SUBGENRES_BY_PRIMARY.get(genreWinner.primaryGenre)
    : undefined;
  const subGenres: string[] = [];
  for (const candidate of [embedded, strongRootGenre, genreWinner, prior, acoustic]) {
    if (!candidate) continue;
    for (const sg of candidate.subGenres) {
      if (allowedSubs && !allowedSubs.has(sg)) continue;
      if (!subGenres.includes(sg) && subGenres.length < 3) {
        subGenres.push(sg);
      }
    }
  }

  const existingNormalizedLang = normalizeLanguageCode(input.existingOverlay?.language);
  const language: LanguageCode | undefined =
    (prior?.language && prior.confidence >= 0.8 ? prior.language : undefined)
    ?? embedded?.language
    ?? prior?.language
    ?? acoustic?.language
    ?? existingNormalizedLang;

  const region: string | undefined =
    prior?.region
    ?? embedded?.region
    ?? acoustic?.region
    ?? input.existingOverlay?.region;

  if (!genreWinner?.primaryGenre && !language) return null;

  return {
    ...(genreWinner?.primaryGenre ? { primaryGenre: genreWinner.primaryGenre } : {}),
    subGenres,
    ...(language ? { language } : {}),
    ...(region ? { region } : {}),
    confidence: genreWinner?.confidence ?? prior?.confidence ?? 0.72,
    source: genreWinner?.source ?? prior?.source ?? 'dir_prior',
  };
}

/**
 * Album-level majority consistency pass:
 * Within the same album directory, if >= 50% of tracks agree on a primaryGenre/language,
 * propagate it to unclassified sibling tracks (never overriding manual or embedded tags).
 */
export function applyAlbumMajorityConsistency(
  albumTrackResults: Map<string, DualAxisClassification | null>,
): void {
  const primaryVotes = new Map<PrimaryGenreCode, number>();
  const subVotes = new Map<string, number>();
  const langVotes = new Map<LanguageCode, number>();
  let total = 0;

  for (const res of albumTrackResults.values()) {
    total += 1;
    if (!res || res.confidence < 0.85 || !['manual','embedded_tag','online_db'].includes(res.source)) continue;
    if (res.primaryGenre) primaryVotes.set(res.primaryGenre, (primaryVotes.get(res.primaryGenre) ?? 0) + 1);
    for (const sg of res.subGenres) subVotes.set(sg, (subVotes.get(sg) ?? 0) + 1);
    if (res.language) langVotes.set(res.language, (langVotes.get(res.language) ?? 0) + 1);
  }
  if (total < 2) return;

  const topEntry = <K>(map: Map<K, number>): [K, number] | null => {
    let best: [K, number] | null = null;
    for (const entry of map.entries()) {
      if (!best || entry[1] > best[1]) best = entry;
    }
    return best;
  };

  const majPrimary = topEntry(primaryVotes);
  const majSub = topEntry(subVotes);
  const majLang = topEntry(langVotes);

  for (const [trackId, cur] of albumTrackResults.entries()) {
    if (cur?.source === 'manual' || cur?.source === 'embedded_tag') continue;
    const nextPrimary = cur?.primaryGenre ?? (majPrimary && majPrimary[1] > total * 0.5 ? majPrimary[0] : undefined);
    const nextLang = cur?.language ?? (majLang && majLang[1] > total * 0.5 ? majLang[0] : undefined);
    const allowedForNext = nextPrimary ? ALLOWED_SUBGENRES_BY_PRIMARY.get(nextPrimary) : undefined;
    const rawSubs = cur?.subGenres?.length
      ? [...cur.subGenres]
      : (majSub && majSub[1] > total * 0.5 ? [majSub[0]] : []);
    const nextSubs = allowedForNext ? rawSubs.filter(sg => allowedForNext.has(sg)) : rawSubs;
    if (nextPrimary || nextLang) {
      albumTrackResults.set(trackId, {
        ...(nextPrimary ? { primaryGenre: nextPrimary } : {}),
        subGenres: nextSubs,
        ...(nextLang ? { language: nextLang } : {}),
        ...(cur?.region ? { region: cur.region } : {}),
        confidence: cur?.primaryGenre ? cur.confidence : 0.72,
        source: cur?.source ?? 'dir_prior',
      });
    }
  }
}

/**
 * Layer 3: Polite, album-level MusicBrainz Release-Group genre lookup (only triggered manually by user).
 */
export async function lookupMusicBrainzAlbumGenre(params: {
  artist: string;
  album: string;
  signal?: AbortSignal;
}): Promise<DualAxisClassification | null> {
  const artist = params.artist.trim();
  const album = params.album.trim();
  if (!artist || !album) return null;

  // 保留括号内发行、版本、现场等标识，避免近似词搜索给另一版套资料。
  if (/["\\\x00-\x1f]|:\/\//u.test(artist+album)) return null;
  const query = 'releasegroup:"'+album+'" AND artist:"'+artist+'"';
  const url = `https://musicbrainz.org/ws/2/release-group/?query=${encodeURIComponent(query)}&fmt=json&limit=3`;

  try {
    const resp = await defaultProxyAwareFetch(url, {
      headers: {
        'User-Agent': 'Mousa/7.1.0 (https://mousa.local)',
        Accept: 'application/json',
      },
      signal: params.signal ?? AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      'release-groups'?: Array<{
        score?: number;
        title?: string;
        'artist-credit'?: {name?:string;artist?:{name?:string}}[];
        tags?: Array<{ name?: string; count?: number }>;
      }>;
    };
    const groups = data['release-groups'] ?? [];
    const norm = (v?:string) => v?.normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
    const matches = groups.filter(g=>{
      const credit=g['artist-credit'];
      return (g.score ?? 0)>=95 && norm(g.title)===norm(album) && credit?.length===1
        && [credit[0]?.name,credit[0]?.artist?.name].some(name=>norm(name)===norm(artist));
    });
    if (matches.length!==1) return null;
    const best=matches[0];
    if (!best?.tags) return null;

    const sortedTags = [...best.tags]
      .filter(t => typeof t.name === 'string' && t.name.trim().length > 0 && (t.count ?? 0)>0)
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
      .map(t => t.name!.trim());

    const normalized = normalizeRawGenreList(sortedTags);
    if (!normalized) return null;
    return {
      ...normalized,
      confidence: 0.89,
      source: 'online_db',
    };
  } catch {
    return null;
  }
}
