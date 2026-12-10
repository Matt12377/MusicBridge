/**
 * Mousa 7.1 Natural-Language Smart Search-to-Playlist Contract.
 *
 * Turns natural queries like "刘德华的金曲", "98年国语金曲", "王菲 90年代 粤语 DSD",
 * or "深夜微醺慵懒女声爵士" into a deduplicated, hi-res-prioritized playlist draft
 * that can be played immediately or saved into Personal Playlists (synced to iOS).
 */

import type { LanguageCode, PrimaryGenreCode } from './genre-taxonomy.js';

export type SmartPlaylistSortStrategy =
  | 'greatest_hits'
  | 'acoustic_vibe'
  | 'audiophile_quality'
  | 'chronological';

export interface SmartPlaylistDspHints {
  minSubBass?: boolean;
  minDynamicRange?: boolean;
  vocalFocus?: boolean;
  instrumentalOnly?: boolean;
  relaxedTempo?: boolean;
}

export interface SmartPlaylistQueryIntent {
  rawQuery: string;
  isSmartPlaylistIntent: boolean;
  suggestedTitle: string;
  artist?: string;
  canonicalArtist?: string;
  yearFrom?: number;
  yearTo?: number;
  language?: LanguageCode;
  primaryGenre?: PrimaryGenreCode;
  subGenre?: string;
  audioFormatFilter?: 'dsd' | 'hires' | 'lossless' | null;
  versionFilter?: 'live' | 'instrumental' | 'acoustic' | null;
  sortStrategy: SmartPlaylistSortStrategy;
  vibePromptEn?: string;
  vibeKeywords: readonly string[];
  dspHints?: SmartPlaylistDspHints;
  targetCount: number;
  parserSource: 'rule' | 'llm';
}

export type SmartPlaylistPopularitySource =
  | 'netease_top'
  | 'compilation_cooccurrence'
  | 'user_heart'
  | 'clap_vibe'
  | 'dsp_match'
  | 'catalog_match';

export interface SmartPlaylistDraftTrack {
  trackId: string;
  recordingId: string;
  sourceKind: 'local' | 'netease';
  title: string;
  artist: string;
  album: string;
  year?: number;
  language?: LanguageCode;
  primaryGenre?: PrimaryGenreCode;
  subGenres?: readonly string[];
  audioFormat?: string;
  sampleRate?: number;
  bitDepth?: number;
  durationMs?: number;
  editionLabel?: string;
  score: number;
  matchReasons: readonly string[];
  popularitySource: SmartPlaylistPopularitySource;
  /** Underlying local catalog track/edition/root refs for immediate playback or playlist save */
  localTrackId?: string;
  rootId?: string;
  relativePath?: string;
  neteaseTrackId?: string;
}

export interface SmartPlaylistDraftResult {
  draftId: string;
  intent: SmartPlaylistQueryIntent;
  totalCandidates: number;
  tracks: readonly SmartPlaylistDraftTrack[];
  usedNeteasePopularity: boolean;
  usedClapTextTower: boolean;
  usedCompilationCooccurrence: boolean;
  generatedAt: number;
}

export interface SmartPlaylistCommandPayloads {
  'smartPlaylist.legacy': Record<string, never>;
  'smartPlaylist.legacyTracks': { playlistId: string };
  'smartPlaylist.generateDraft': {
    query: string;
    limit?: number;
    excludeRecordingIds?: readonly string[];
    shuffleSeed?: number;
  };
  'smartPlaylist.saveToPersonalPlaylist': {
    name: string;
    description?: string;
    trackIds: readonly string[];
  };
}

export interface SmartPlaylistCommandResults {
  'smartPlaylist.legacy': { items: { id: string; title: string; count: number }[] };
  'smartPlaylist.legacyTracks': { id: string; title: string; trackIds: string[] };
  'smartPlaylist.generateDraft': SmartPlaylistDraftResult;
  'smartPlaylist.saveToPersonalPlaylist': {
    playlistId: string;
    name: string;
    savedCount: number;
    skippedCount: number;
  };
}

export type SmartPlaylistCommand = keyof SmartPlaylistCommandPayloads;

export const SMART_PLAYLIST_IPC_COMMANDS: readonly SmartPlaylistCommand[] = [
  'smartPlaylist.legacy', 'smartPlaylist.legacyTracks',
  'smartPlaylist.generateDraft',
  'smartPlaylist.saveToPersonalPlaylist',
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isSmartPlaylistCommand(command: string): command is SmartPlaylistCommand {
  return (SMART_PLAYLIST_IPC_COMMANDS as readonly string[]).includes(command);
}

export function isSmartPlaylistCommandPayload(command: SmartPlaylistCommand, payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  switch (command) {
    case 'smartPlaylist.legacy': return Object.keys(payload).length === 0;
    case 'smartPlaylist.legacyTracks': return Object.keys(payload).length === 1 && typeof payload.playlistId === 'string' && /^smart-[a-f0-9-]{36}$/.test(payload.playlistId);
    case 'smartPlaylist.generateDraft':
      return typeof payload.query === 'string'
        && payload.query.trim().length >= 2
        && payload.query.length <= 240
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 5 && payload.limit <= 100))
        && (payload.excludeRecordingIds === undefined || (Array.isArray(payload.excludeRecordingIds) && payload.excludeRecordingIds.length <= 500))
        && (payload.shuffleSeed === undefined || typeof payload.shuffleSeed === 'number');
    case 'smartPlaylist.saveToPersonalPlaylist':
      return typeof payload.name === 'string'
        && payload.name.trim().length >= 1
        && payload.name.length <= 120
        && (payload.description === undefined || (typeof payload.description === 'string' && payload.description.length <= 500))
        && Array.isArray(payload.trackIds)
        && payload.trackIds.length >= 1
        && payload.trackIds.length <= 200
        && payload.trackIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256);
  }
}

export function isSmartPlaylistCommandResult(command: SmartPlaylistCommand, value: unknown): boolean {
  if (!isRecord(value)) return false;
  switch (command) {
    case 'smartPlaylist.legacy': return Array.isArray(value.items) && value.items.length <= 100 && value.items.every(item => isRecord(item) && typeof item.id === 'string' && typeof item.title === 'string' && Number.isSafeInteger(item.count));
    case 'smartPlaylist.legacyTracks': return typeof value.title === 'string' && typeof value.id === 'string' && Array.isArray(value.trackIds) && value.trackIds.length <= 200 && value.trackIds.every(id => typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id));
    case 'smartPlaylist.generateDraft':
      return typeof value.draftId === 'string' && isRecord(value.intent) && Array.isArray(value.tracks);
    case 'smartPlaylist.saveToPersonalPlaylist':
      return typeof value.playlistId === 'string' && typeof value.savedCount === 'number';
  }
}
