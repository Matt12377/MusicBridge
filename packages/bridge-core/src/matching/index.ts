import type { RoonLibraryItem } from '@music-bridge/contracts';
import {
  MATCH_ALGORITHM_VERSION,
  type LogicalRecording,
  type MatchCandidateScore,
  type MatchResult,
} from './types.js';

export {
  MATCH_ALGORITHM_VERSION,
  type LogicalRecording,
  type MatchCandidateScore,
  type MatchResult,
  type MatchState,
} from './types.js';

const VERSION_MARKERS = [
  'live',
  'remix',
  'instrumental',
  'cover',
  'demo',
  'acoustic',
  'karaoke',
  'cantonese',
  'mandarin',
  'english',
  'japanese',
  '纯音乐',
  '伴奏',
  '现场',
  '混音',
  '翻唱',
  '演奏',
  '演示',
  '粤语',
  '国语',
  '英语',
  '日语',
  '台语',
  '闽南语',
] as const;

const MAX_CACHE_ENTRIES = 512;
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;

function normalizeText(value: string | undefined): string {
  return (value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/[()[\]{}。、，,。:：;；!！?？'"“”‘’·•\-_]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function markerSet(value: string | undefined): Set<string> {
  const normalized = normalizeText(value);
  return new Set(VERSION_MARKERS.filter((marker) => normalized.includes(marker)));
}

function artistMatches(recording: LogicalRecording, candidate: RoonLibraryItem): boolean {
  const candidateArtist = candidate.artist ?? candidate.subtitle;
  const normalizedCandidateArtist = normalizeText(candidateArtist);
  if (!normalizedCandidateArtist) return false;
  const candidateCredits = new Set([
    normalizedCandidateArtist,
    ...(candidateArtist ?? '')
      .split(/\s*(?:,|，|、|&|；|;|\b(?:and|feat\.?|featuring)\b)\s*/giu)
      .map((artist) => normalizeText(artist))
      .filter(Boolean),
  ]);
  return recording.artists.some((artist) => candidateCredits.has(normalizeText(artist)));
}

function durationScore(recording: LogicalRecording, candidate: RoonLibraryItem): number {
  if (recording.durationMs === undefined || candidate.durationMs === undefined) return 0;
  const difference = Math.abs(recording.durationMs - candidate.durationMs);
  if (difference <= 1_000) return 1;
  if (difference <= 3_000) return 0.75;
  if (difference <= 8_000) return 0.35;
  return 0;
}

function versionRejected(recording: LogicalRecording, candidate: RoonLibraryItem): boolean {
  const recordingMarkers = markerSet(
    `${recording.title} ${recording.album ?? ''} ${recording.version ?? ''}`,
  );
  const candidateMarkers = markerSet(
    `${candidate.title} ${candidate.album ?? ''} ${candidate.version ?? ''}`,
  );
  if (recordingMarkers.size === 0 && candidateMarkers.size === 0) return false;
  if (recordingMarkers.size === 0) return candidateMarkers.size > 0;
  for (const marker of candidateMarkers) {
    if (!recordingMarkers.has(marker)) return true;
  }
  for (const marker of recordingMarkers) {
    if (!candidateMarkers.has(marker)) return true;
  }
  return false;
}

function scoreCandidate(recording: LogicalRecording, candidate: RoonLibraryItem): MatchCandidateScore {
  const evidence: string[] = [];
  const titleExact = normalizeText(recording.title) === normalizeText(candidate.title);
  if (titleExact) evidence.push('title-exact');
  const artistExact = artistMatches(recording, candidate);
  if (artistExact) evidence.push('artist-exact');
  const albumExact = recording.album !== undefined && normalizeText(recording.album) === normalizeText(candidate.album);
  if (albumExact) evidence.push('album-exact');
  const duration = durationScore(recording, candidate);
  if (duration >= 1) evidence.push('duration-close');
  else if (duration > 0) evidence.push('duration-near');
  const rejected = versionRejected(recording, candidate);
  if (rejected) evidence.push('version-reject');

  const score = rejected
    ? 0
    : (titleExact ? 0.48 : 0) +
      (artistExact ? 0.28 : 0) +
      (albumExact ? 0.14 : 0) +
      duration * 0.1;
  return { candidate, score, evidence };
}

export function matchLogicalRecording(
  recording: LogicalRecording,
  candidates: readonly RoonLibraryItem[],
): MatchResult {
  const scored = candidates
    .filter((candidate) => candidate.kind === 'track')
    .map((candidate) => scoreCandidate(recording, candidate))
    .sort((left, right) => right.score - left.score || left.candidate.reference.localeCompare(right.candidate.reference));
  const rejected = scored.filter((entry) => entry.evidence.includes('version-reject'));
  const usable = scored.filter((entry) => !entry.evidence.includes('version-reject'));
  const top = usable[0];
  if (!top) {
    const firstRejected = rejected[0];
    return {
      state: firstRejected ? 'REJECTED' : 'NONE',
      confidence: 0,
      evidence: firstRejected ? [...firstRejected.evidence] : ['no-candidate'],
      candidates: scored,
      algorithmVersion: MATCH_ALGORITHM_VERSION,
    };
  }
  const second = usable[1];
  const margin = second ? top.score - second.score : top.score;
  const exactTitleCandidates = usable.filter((entry) => entry.evidence.includes('title-exact'));
  const secondExactTitle = exactTitleCandidates[1];
  const exactTitleMargin = secondExactTitle
    ? top.score - secondExactTitle.score
    : top.score;
  const ambiguousExactTitleCandidates = exactTitleCandidates.length > 1;
  const titleAlbumConfirmed = top.evidence.includes('title-exact')
    && top.evidence.includes('album-exact')
    && exactTitleMargin >= 0.2;
  const confirmed = (top.score >= 0.86 && margin >= 0.2) || titleAlbumConfirmed;
  const possible = top.score >= 0.52 || ambiguousExactTitleCandidates;
  return {
    state: confirmed ? 'CONFIRMED' : possible ? 'POSSIBLE' : 'NONE',
    confidence: Number(top.score.toFixed(3)),
    evidence: [
      ...top.evidence,
      ...(titleAlbumConfirmed ? ['title-album-unique'] : []),
      ...(ambiguousExactTitleCandidates ? ['ambiguous-exact-title-candidates'] : []),
      ...(second && margin < 0.08 ? ['ambiguous-top-candidates'] : []),
    ],
    candidates: scored,
    ...(confirmed ? { candidate: top.candidate } : {}),
    algorithmVersion: MATCH_ALGORITHM_VERSION,
  };
}

export interface MatchCache {
  get(recording: LogicalRecording): MatchResult | undefined;
  set(recording: LogicalRecording, result: MatchResult): void;
  invalidate(): void;
}

export function isCacheableMatchResult(result: Pick<MatchResult, 'evidence'>): boolean {
  return !result.evidence.includes('roon-library-unavailable');
}

export function createMatchCache(
  maxEntries = MAX_CACHE_ENTRIES,
  now: () => number = () => Date.now(),
  ttlMs = DEFAULT_CACHE_TTL_MS,
): MatchCache {
  const boundedMax = Number.isSafeInteger(maxEntries) && maxEntries > 0
    ? Math.min(maxEntries, MAX_CACHE_ENTRIES)
    : MAX_CACHE_ENTRIES;
  const boundedTtlMs = Number.isSafeInteger(ttlMs) && ttlMs > 0
    ? Math.min(ttlMs, DEFAULT_CACHE_TTL_MS)
    : DEFAULT_CACHE_TTL_MS;
  const entries = new Map<string, { result: MatchResult; expiresAt: number }>();
  return {
    get(recording) {
      const entry = entries.get(recording.neteaseTrackId);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        entries.delete(recording.neteaseTrackId);
        return undefined;
      }
      entries.delete(recording.neteaseTrackId);
      entries.set(recording.neteaseTrackId, entry);
      return entry.result;
    },
    set(recording, result) {
      entries.delete(recording.neteaseTrackId);
      entries.set(recording.neteaseTrackId, {
        result,
        expiresAt: now() + boundedTtlMs,
      });
      while (entries.size > boundedMax) {
        const first = entries.keys().next().value;
        if (first === undefined) break;
        entries.delete(first);
      }
    },
    invalidate() {
      entries.clear();
    },
  };
}

export { resolvePlaybackSource } from './playback-resolver.js';
export type {
  PlaybackSourcePolicy,
  ResolvedPlaybackSource,
} from './playback-resolver.js';
export {
  planMixedQueueTransition,
  resolveMixedQueueSource,
} from './mixed-queue.js';
export type {
  MixedQueueSource,
  MixedQueueTransition,
  MixedQueueTransitionRequest,
} from './mixed-queue.js';
