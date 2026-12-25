export const MOUSA_HEART_SOURCE_KINDS = ['netease', 'local', 'mobile', 'roon'] as const;
export type MousaHeartSourceKind = (typeof MOUSA_HEART_SOURCE_KINDS)[number];

export const MOUSA_RECORDING_LANGUAGES = [
  'yue',
  'zh',
  'en',
  'ja',
  'multi',
  'instrumental',
  'unknown',
] as const;
export type MousaRecordingLanguage = (typeof MOUSA_RECORDING_LANGUAGES)[number];

export const MOUSA_DAILY35_SLOT_TIERS = ['core', 'adjacent', 'explore'] as const;
export type MousaDaily35SlotTier = (typeof MOUSA_DAILY35_SLOT_TIERS)[number];

export const MOUSA_RADAR_KINDS = [
  'heart_return', 'repeat', 'rediscovery', 'match', 'artist_deep', 'adjacent', 'explore',
] as const;
export type MousaRadarKind = (typeof MOUSA_RADAR_KINDS)[number];
export type MousaFamiliarity = 'unheard_in_mousa' | 'heard_unhearted' | 'long_unheard' | 'hearted';

export const MOUSA_DAILY35_RECALL_CHANNELS = [
  'personal-return',
  'audio-neighbor',
  'acoustic-genre',
  'album-label-sibling',
  'personal-co-listen',
  'personal-attribute',
  'bridge-exploration',
  'netease-daily',
  'netease-heartbeat',
  'netease-simi-song',
  'netease-simi-artist',
  'netease-simi-playlist',
  'netease-artist-top',
  'user-playlist-cooccurrence',
  'recent-activity',
  'local-library-meta',
  'local-deep-cut',
  'exploration',
] as const;
export type MousaDaily35RecallChannel = (typeof MOUSA_DAILY35_RECALL_CHANNELS)[number];

export const MOUSA_FEEDBACK_EVENT_TYPES = [
  'impression',
  'play_start',
  'effective_listen',
  'manual_skip',
  'system_interrupt',
  'heart',
  'unheart',
  'dislike_recording',
  'replay',
] as const;
export type MousaFeedbackEventType = (typeof MOUSA_FEEDBACK_EVENT_TYPES)[number];

export const MOUSA_PLAYBACK_ORIGINS = [
  'daily35',
  'heartbeat',
  'heart-playlist',
  'library',
  'search',
  'recording-workbench',
  'test-audition',
  'other',
] as const;
export type MousaPlaybackOrigin = (typeof MOUSA_PLAYBACK_ORIGINS)[number];

export const MOUSA_HEARTBEAT_MODES = ['familiar', 'balanced', 'discovery'] as const;
export type MousaHeartbeatMode = (typeof MOUSA_HEARTBEAT_MODES)[number];
export type MousaHeartbeatTrackKind = 'anchor' | 'heart' | 'discovery';
export type MousaHeartbeatFeedbackSignal = 'effective_listen' | 'replay' | 'heart' | 'manual_skip' | 'dislike';

export const MOUSA_INTERRUPT_REASONS = [
  'call',
  'bluetooth',
  'roon_timeout',
  'route_change',
  'other',
] as const;
export type MousaInterruptReason = (typeof MOUSA_INTERRUPT_REASONS)[number];

export const MOUSA_DAILY35_TARGET_COUNT = 35;

export const MOUSA_LOCAL_CHANNEL_IDS = [
  'hk-tw-pop',
  'cantopop',
  'mandopop',
  'jp-kr',
  'western',
  'live-audiophile',
  'golden-8090',
  'classical',
  'jazz',
  'instrumental',
  'late-night',
] as const;
export type MousaLocalChannelId = (typeof MOUSA_LOCAL_CHANNEL_IDS)[number];

export interface MousaLocalChannelDescriptor {
  id: MousaLocalChannelId;
  title: string;
  shortTitle: string;
  subtitle: string;
  badge: string;
  accent: string;
}

export const MOUSA_LOCAL_CHANNELS: readonly MousaLocalChannelDescriptor[] = [
  {
    id: 'hk-tw-pop',
    title: '港台流行',
    shortTitle: '港台流行',
    subtitle: '香港与台湾黄金流行曲库精选 · 纯本地无损',
    badge: 'HK·TW',
    accent: '#f43f5e',
  },
  {
    id: 'cantopop',
    title: '粤语经典',
    shortTitle: '粤语经典',
    subtitle: '香江金曲与红馆时代原声 · 纯本地无损',
    badge: '粤语',
    accent: '#f59e0b',
  },
  {
    id: 'mandopop',
    title: '国语精选',
    shortTitle: '国语精选',
    subtitle: '华语国语口碑专辑与抒情名作 · 纯本地无损',
    badge: '国语',
    accent: '#10b981',
  },
  {
    id: 'jp-kr',
    title: '日韩精选',
    shortTitle: '日韩精选',
    subtitle: '日系原盘与韩语流行精选 · 纯本地无损',
    badge: '日韩',
    accent: '#a855f7',
  },
  {
    id: 'western',
    title: '欧美精选',
    shortTitle: '欧美精选',
    subtitle: '欧美经典流行、摇滚与爵士 · 纯本地无损',
    badge: '欧美',
    accent: '#3b82f6',
  },
  {
    id: 'live-audiophile',
    title: '演唱会 / 发烧试音',
    shortTitle: '现场·发烧',
    subtitle: '现场实况、SACD/XRCD 与人声试音天碟 · 纯本地无损',
    badge: 'Hi-Fi',
    accent: '#ec4899',
  },
  {
    id: 'golden-8090',
    title: '80/90 年代金曲',
    shortTitle: '80/90年代',
    subtitle: '1980–1999 黄金时代原版录制 · 纯本地无损',
    badge: '80·90s',
    accent: '#eab308',
  },
  {
    id: 'classical',
    title: '古典音乐',
    shortTitle: '古典音乐',
    subtitle: '交响、协奏、室内乐与独奏名演 · 纯本地无损',
    badge: '古典',
    accent: '#6366f1',
  },
  {
    id: 'jazz',
    title: '爵士精选',
    shortTitle: '爵士精选',
    subtitle: '人声爵士、器乐三重奏与黑胶小品 · 纯本地无损',
    badge: 'Jazz',
    accent: '#0ea5e9',
  },
  {
    id: 'instrumental',
    title: '纯音乐 / 器乐',
    shortTitle: '纯音乐',
    subtitle: '钢琴、弦乐、新世纪与发烧器乐 · 纯本地无损',
    badge: '器乐',
    accent: '#14b8a6',
  },
  {
    id: 'late-night',
    title: '深夜独听',
    shortTitle: '深夜独听',
    subtitle: '温暖人声、低密度治愈听感 · CLAP 声学精选',
    badge: '深夜',
    accent: '#8b5cf6',
  },
] as const;

export interface MousaLocalChannelTrackItem {
  slotIndex: number;
  recording: MousaRecordingSummary;
  localTrackId: string;
  assetId: string;
  audioFormat?: string;
  reasonText: string;
  matchedSignals: readonly string[];
  aggregatedLiked: boolean;
  activeHeartSources: readonly MousaHeartSourceKind[];
}

export interface MousaLocalChannelPlaylist {
  channel: MousaLocalChannelDescriptor;
  accountDomain: string;
  generatedDate: string;
  seedSalt: number;
  totalScanned: number;
  totalMatched: number;
  targetCount: number;
  generatedAt: number;
  items: readonly MousaLocalChannelTrackItem[];
}

export interface MousaLocalChannelPreview {
  channelId: MousaLocalChannelId;
  totalMatched: number;
  artworkHashes: readonly string[];
  sampleTrackIds?: readonly string[];
}

export interface MousaLocalChannelPreviewsResult {
  channels: readonly MousaLocalChannelPreview[];
}

export interface MousaLocalArtworkBatchResult {
  items: Readonly<Record<string, string>>;
}

export interface MousaRecordingSourceRef {
  sourceKind: MousaHeartSourceKind;
  sourceEntityId: string;
  playable: boolean;
  editionLabel?: string;
  audioFormat?: string;
  isCueSegment?: boolean;
  parentTrackId?: string;
  cueStartFrame?: number;
  cueEndFrame?: number;
  cueTimebaseHz?: number;
  artworkUrl?: string;
  trackId?: string;
  albumId?: string;
}

export interface MousaRecordingSummary {
  recordingId: string;
  workKey: string;
  title: string;
  artists: readonly string[];
  album?: string;
  year?: number;
  durationMs?: number;
  versionMarkers: readonly string[];
  language: MousaRecordingLanguage;
  primaryGenre?: string;
  subGenres?: readonly string[];
  vocalType?: string;
  moodTags?: readonly string[];
  genreConfidence?: number;
  artworkUrl?: string;
  localArtworkHash?: string;
  sources: readonly MousaRecordingSourceRef[];
}

export interface MousaHeartSourceState {
  sourceKind: MousaHeartSourceKind;
  sourceEntityId: string;
  likedAt?: number;
  firstObservedAt: number;
}

export interface MousaHeartPlaylistEntry {
  recording: MousaRecordingSummary;
  sources: readonly MousaHeartSourceState[];
  firstObservedAt: number;
  updatedAt: number;
}

export interface MousaHeartPlaylistPage {
  accountDomain: string;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  sourceCounts: Record<MousaHeartSourceKind, number>;
  items: readonly MousaHeartPlaylistEntry[];
}

export interface MousaHeartToggleRequest {
  recordingId?: string;
  sourceKind: MousaHeartSourceKind;
  sourceEntityId: string;
  entityLevel?: 'track' | 'album';
  liked: boolean;
  title: string;
  artists: readonly string[];
  album?: string;
  year?: number;
  durationMs?: number;
  version?: string;
  artworkUrl?: string;
  audioFormat?: string;
  isCueSegment?: boolean;
  /** 全局红心按钮取消红心时置 true，同时清理该录音在所有来源的活跃红心。 */
  clearAllSources?: boolean;
  idempotencyKey?: string;
  sourceLikedAt?: number;
}

export interface MousaHeartToggleResult {
  recordingId: string;
  aggregatedLiked: boolean;
  activeSources: readonly MousaHeartSourceKind[];
  entry?: MousaHeartPlaylistEntry;
}

export interface MousaDaily35Item {
  slotIndex: number;
  recording: MousaRecordingSummary;
  slotTier: MousaDaily35SlotTier;
  seedRecordingId?: string;
  seedTitle?: string;
  recallChannels: readonly MousaDaily35RecallChannel[];
  reasonText: string;
  aggregatedLiked: boolean;
  activeHeartSources: readonly MousaHeartSourceKind[];
  replacedCount: number;
  evidenceTags?: readonly string[];
  familiarity?: MousaFamiliarity;
  radarKind?: MousaRadarKind;
  canonicalRecordingId?: string;
  isBackupReplacement?: boolean;
  analysisState?: 'current' | 'metadata_only';
}

export interface MousaDaily35Issue {
  issueId: string;
  accountDomain: string;
  recommendationDate: string;
  timeZone: string;
  revision: number;
  status: 'ready' | 'needs_seed' | 'stale_fallback';
  seedCount: number;
  targetCount: number;
  generatedAt: number;
  indexVersion?: string;
  policyVersion?: string;
  degradationReasons?: readonly string[];
  familiarityCounts?: {
    unheard: number;
    heardUnhearted: number;
    hearted?: number;
  };
  tierCounts: {
    core: number;
    adjacent: number;
    explore: number;
  };
  items: readonly MousaDaily35Item[];
}

export interface MousaFeedbackEventInput {
  eventType: MousaFeedbackEventType;
  recordingId: string;
  issueId?: string;
  slotIndex?: number;
  listenedMs?: number;
  trackDurationMs?: number;
  playbackOrigin?: MousaPlaybackOrigin;
  /** 缺省为意图未知，不能推断为用户主动选择。 */
  selectionMode?: 'direct' | 'automatic';
  excludeFromLearning?: boolean;
  interruptReason?: MousaInterruptReason;
  deviceId?: string;
  occurredAt?: number;
  idempotencyKey?: string;
  sessionId?: string;
  canonicalRecordingId?: string;
  isBackupReplacement?: boolean;
  playbackEndReason?: 'natural_end' | 'manual_skip' | 'manual_stop' | 'system_interrupt' | 'playback_error';
}

export interface MousaFeedbackResult {
  accepted: number;
  deduplicated: number;
  acceptedEventIds?: readonly string[];
  issue?: MousaDaily35Issue;
  replacedSlots?: readonly number[];
}

export interface MousaTasteProfileSummary {
  accountDomain: string;
  policyVersion?: string;
  activeTrackHearts: number;
  activeAlbumHearts: number;
  blockedRecordings: number;
  totalEffectiveListens: number;
  languageStats: readonly {
    language: MousaRecordingLanguage;
    listened: number;
    hearted: number;
    heartRate: number;
  }[];
  topArtists: readonly {
    artist: string;
    weight: number;
  }[];
  topGenres?: readonly {
    genre: string;
    weight: number;
  }[];
  interestClusters?: readonly {
    id: string;
    label: string;
    seedCount: number;
    recentActivity: number;
  }[];
  attributePreferences?: readonly {
    attribute: string;
    label: string;
    direction: string;
    confidence: 'high' | 'medium' | 'low' | 'insufficient';
    sampleCount: number;
  }[];
  coListenPairCount?: number;
  indexedTrackCount?: number;
  indexedCueTrackCount?: number;
  indexVersion?: string;
}

export interface MousaRecentLocalAlbum {
  id: string;
  rootId: string;
  albumDir: string;
  title: string;
  artists: readonly string[];
  year?: string;
  editionLabel?: string;
  sourceLabel?: string;
  audioFormat?: string;
  trackCount: number;
  representativeTrackId: string;
  artworkContentHash?: string;
}

export interface MousaRecentLocalAlbumsResult {
  albums: readonly MousaRecentLocalAlbum[];
}

export interface MousaHeartbeatTrackItem {
  recording: MousaRecordingSummary;
  kind: MousaHeartbeatTrackKind;
  reasonText: string;
  evidenceTags: readonly string[];
  sourceMode: 'local_lossless' | 'netease_fallback';
  aggregatedLiked: boolean;
  activeHeartSources: readonly MousaHeartSourceKind[];
  similarity?: number;
}

export interface MousaHeartbeatSessionBatch {
  sessionId: string;
  accountDomain: string;
  mode: MousaHeartbeatMode;
  localOnly: boolean;
  anchor: MousaHeartbeatTrackItem;
  items: readonly MousaHeartbeatTrackItem[];
  localMatchRate: number;
  cloudSignalsUsed: boolean;
  generatedAt: number;
}

export interface MousaHeartbeatNextResult {
  sessionId: string;
  mode: MousaHeartbeatMode;
  localOnly: boolean;
  items: readonly MousaHeartbeatTrackItem[];
  localMatchRate: number;
}

export interface MousaHeartbeatFeedbackResult {
  sessionId: string;
  driftApplied: boolean;
  replacementItems?: readonly MousaHeartbeatTrackItem[];
}

export const MOUSA_DAILY35_COMMANDS = [
  'mousaDaily35.heartsList',
  'mousaDaily35.heartsToggle',
  'mousaDaily35.heartsSync',
  'mousaDaily35.getIssue',
  'mousaDaily35.submitFeedback',
  'mousaDaily35.getProfileSummary',
  'mousaDaily35.getLocalChannel',
  'mousaDaily35.getLocalChannelPreviews',
  'mousaDaily35.getLocalArtworkBatch',
  'mousaDaily35.getRecentLocalAlbums',
  'mousaDaily35.heartbeatStart',
  'mousaDaily35.heartbeatNext',
  'mousaDaily35.heartbeatFeedback',
] as const;
export type MousaDaily35Command = (typeof MOUSA_DAILY35_COMMANDS)[number];

export interface MousaDaily35CommandPayloads {
  'mousaDaily35.heartsList': {
    offset?: number;
    limit?: number;
    source?: MousaHeartSourceKind | 'all';
    query?: string;
  };
  'mousaDaily35.heartsToggle': MousaHeartToggleRequest;
  'mousaDaily35.heartsSync': { force?: boolean };
  'mousaDaily35.getIssue': {
    timeZone?: string;
    targetClient?: 'desktop' | 'mobile' | 'roon';
    refresh?: boolean;
    localOnly?: boolean;
  };
  'mousaDaily35.submitFeedback': {
    events: readonly MousaFeedbackEventInput[];
    timeZone?: string;
    targetClient?: 'desktop' | 'mobile' | 'roon';
  };
  'mousaDaily35.getProfileSummary': Record<string, never>;
  'mousaDaily35.getLocalChannel': {
    channelId: MousaLocalChannelId;
    refresh?: boolean;
    targetCount?: number;
    timeZone?: string;
  };
  'mousaDaily35.getLocalChannelPreviews': {
    timeZone?: string;
  };
  'mousaDaily35.getLocalArtworkBatch': {
    hashes?: readonly string[];
    trackIds?: readonly string[];
  };
  'mousaDaily35.getRecentLocalAlbums': {
    limit?: number;
  };
  'mousaDaily35.heartbeatStart': {
    seedRecordingId?: string;
    seedLocalTrackId?: string;
    seedNeteaseTrackId?: string;
    mode?: MousaHeartbeatMode;
    localOnly?: boolean;
    batchSize?: number;
    targetClient?: 'desktop' | 'mobile' | 'roon';
  };
  'mousaDaily35.heartbeatNext': {
    sessionId: string;
    count?: number;
    mode?: MousaHeartbeatMode;
    localOnly?: boolean;
    targetClient?: 'desktop' | 'mobile' | 'roon';
  };
  'mousaDaily35.heartbeatFeedback': {
    sessionId: string;
    recordingId: string;
    signal: MousaHeartbeatFeedbackSignal;
    listenedMs?: number;
    replacementCount?: number;
    targetClient?: 'desktop' | 'mobile' | 'roon';
  };
}

export interface MousaDaily35CommandResults {
  'mousaDaily35.heartsList': MousaHeartPlaylistPage;
  'mousaDaily35.heartsToggle': MousaHeartToggleResult;
  'mousaDaily35.heartsSync': { synced: number; totalActive: number };
  'mousaDaily35.getIssue': MousaDaily35Issue;
  'mousaDaily35.submitFeedback': MousaFeedbackResult;
  'mousaDaily35.getProfileSummary': MousaTasteProfileSummary;
  'mousaDaily35.getLocalChannel': MousaLocalChannelPlaylist;
  'mousaDaily35.getLocalChannelPreviews': MousaLocalChannelPreviewsResult;
  'mousaDaily35.getLocalArtworkBatch': MousaLocalArtworkBatchResult;
  'mousaDaily35.getRecentLocalAlbums': MousaRecentLocalAlbumsResult;
  'mousaDaily35.heartbeatStart': MousaHeartbeatSessionBatch;
  'mousaDaily35.heartbeatNext': MousaHeartbeatNextResult;
  'mousaDaily35.heartbeatFeedback': MousaHeartbeatFeedbackResult;
}

export function isMousaHeartbeatMode(value: unknown): value is MousaHeartbeatMode {
  return typeof value === 'string' && (MOUSA_HEARTBEAT_MODES as readonly string[]).includes(value);
}

export function isMousaLocalChannelId(value: unknown): value is MousaLocalChannelId {
  return typeof value === 'string' && (MOUSA_LOCAL_CHANNEL_IDS as readonly string[]).includes(value);
}

export function isMousaHeartSourceKind(value: unknown): value is MousaHeartSourceKind {
  return typeof value === 'string' && (MOUSA_HEART_SOURCE_KINDS as readonly string[]).includes(value);
}

export function isMousaFeedbackEventType(value: unknown): value is MousaFeedbackEventType {
  return typeof value === 'string' && (MOUSA_FEEDBACK_EVENT_TYPES as readonly string[]).includes(value);
}

export function isMousaPlaybackOrigin(value: unknown): value is MousaPlaybackOrigin {
  return typeof value === 'string' && (MOUSA_PLAYBACK_ORIGINS as readonly string[]).includes(value);
}

export function isMousaInterruptReason(value: unknown): value is MousaInterruptReason {
  return typeof value === 'string' && (MOUSA_INTERRUPT_REASONS as readonly string[]).includes(value);
}

export function isMousaDaily35Date(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value);
}

export function isMousaDaily35Command(command: string): command is MousaDaily35Command {
  return (MOUSA_DAILY35_COMMANDS as readonly string[]).includes(command);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLen = 512): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

function isOptionalString(value: unknown, maxLen = 512): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= maxLen);
}

function isOptionalNonNegInt(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function isRecordingSourceRef(value: unknown): value is MousaRecordingSourceRef {
  if (!isPlainRecord(value)) return false;
  return isMousaHeartSourceKind(value.sourceKind)
    && isNonEmptyString(value.sourceEntityId, 256)
    && typeof value.playable === 'boolean'
    && isOptionalString(value.editionLabel, 256)
    && isOptionalString(value.audioFormat, 128)
    && (value.isCueSegment === undefined || typeof value.isCueSegment === 'boolean')
    && isOptionalString(value.parentTrackId, 256)
    && isOptionalNonNegInt(value.cueStartFrame)
    && isOptionalNonNegInt(value.cueEndFrame)
    && isOptionalNonNegInt(value.cueTimebaseHz)
    && isOptionalString(value.artworkUrl, 2048)
    && isOptionalString(value.trackId, 256)
    && isOptionalString(value.albumId, 256);
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}

function isRecordingSummary(value: unknown): value is MousaRecordingSummary {
  if (!isPlainRecord(value)) return false;
  return isNonEmptyString(value.recordingId, 160)
    && isNonEmptyString(value.workKey, 160)
    && isNonEmptyString(value.title, 512)
    && Array.isArray(value.artists)
    && value.artists.every(a => typeof a === 'string' && a.length <= 256)
    && isOptionalString(value.album, 512)
    && isOptionalNonNegInt(value.year)
    && isOptionalNonNegInt(value.durationMs)
    && Array.isArray(value.versionMarkers)
    && value.versionMarkers.every(m => typeof m === 'string' && m.length <= 64)
    && typeof value.language === 'string'
    && (MOUSA_RECORDING_LANGUAGES as readonly string[]).includes(value.language)
    && isOptionalString(value.primaryGenre, 64)
    && (value.subGenres === undefined || (Array.isArray(value.subGenres) && value.subGenres.length <= 8 && value.subGenres.every(g => typeof g === 'string' && g.length <= 64)))
    && isOptionalString(value.vocalType, 32)
    && (value.moodTags === undefined || (Array.isArray(value.moodTags) && value.moodTags.length <= 8 && value.moodTags.every(m => typeof m === 'string' && m.length <= 64)))
    && (value.genreConfidence === undefined || (typeof value.genreConfidence === 'number' && Number.isFinite(value.genreConfidence) && value.genreConfidence >= 0 && value.genreConfidence <= 1))
    && isOptionalString(value.artworkUrl, 2048)
    && (value.localArtworkHash === undefined || isHex64(value.localArtworkHash))
    && Array.isArray(value.sources)
    && value.sources.every(isRecordingSourceRef);
}

function isHeartPlaylistEntry(value: unknown): value is MousaHeartPlaylistEntry {
  if (!isPlainRecord(value)) return false;
  return isRecordingSummary(value.recording)
    && Array.isArray(value.sources)
    && value.sources.every(s => isPlainRecord(s) && isMousaHeartSourceKind(s.sourceKind) && isNonEmptyString(s.sourceEntityId, 256) && isOptionalNonNegInt(s.likedAt) && typeof s.firstObservedAt === 'number' && Number.isSafeInteger(s.firstObservedAt) && s.firstObservedAt >= 0)
    && typeof value.firstObservedAt === 'number' && Number.isSafeInteger(value.firstObservedAt) && value.firstObservedAt >= 0
    && typeof value.updatedAt === 'number' && Number.isSafeInteger(value.updatedAt) && value.updatedAt >= 0;
}

function isDaily35Item(value: unknown): value is MousaDaily35Item {
  if (!isPlainRecord(value)) return false;
  return typeof value.slotIndex === 'number' && Number.isSafeInteger(value.slotIndex) && value.slotIndex >= 0
    && isRecordingSummary(value.recording)
    && typeof value.slotTier === 'string' && (MOUSA_DAILY35_SLOT_TIERS as readonly string[]).includes(value.slotTier)
    && isOptionalString(value.seedRecordingId, 160)
    && isOptionalString(value.seedTitle, 512)
    && Array.isArray(value.recallChannels) && value.recallChannels.every(c => typeof c === 'string' && (MOUSA_DAILY35_RECALL_CHANNELS as readonly string[]).includes(c))
    && typeof value.reasonText === 'string' && value.reasonText.length <= 512
    && typeof value.aggregatedLiked === 'boolean'
    && Array.isArray(value.activeHeartSources) && value.activeHeartSources.every(isMousaHeartSourceKind)
    && typeof value.replacedCount === 'number' && Number.isSafeInteger(value.replacedCount) && value.replacedCount >= 0
    && (value.evidenceTags === undefined || (Array.isArray(value.evidenceTags) && value.evidenceTags.every(t => typeof t === 'string' && t.length <= 128)))
    && (value.familiarity === undefined || value.familiarity === 'unheard_in_mousa' || value.familiarity === 'heard_unhearted' || value.familiarity === 'long_unheard' || value.familiarity === 'hearted')
    && (value.radarKind === undefined || (typeof value.radarKind === 'string' && (MOUSA_RADAR_KINDS as readonly string[]).includes(value.radarKind)))
    && isOptionalString(value.canonicalRecordingId, 160)
    && (value.isBackupReplacement === undefined || typeof value.isBackupReplacement === 'boolean')
    && (value.analysisState === undefined || value.analysisState === 'current' || value.analysisState === 'metadata_only');
}

function isDaily35Issue(value: unknown): value is MousaDaily35Issue {
  if (!isPlainRecord(value)) return false;
  return isNonEmptyString(value.issueId, 160)
    && isNonEmptyString(value.accountDomain, 160)
    && isMousaDaily35Date(value.recommendationDate)
    && isNonEmptyString(value.timeZone, 128)
    && typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 1
    && (value.status === 'ready' || value.status === 'needs_seed' || value.status === 'stale_fallback')
    && typeof value.seedCount === 'number' && Number.isSafeInteger(value.seedCount) && value.seedCount >= 0
    && typeof value.targetCount === 'number' && Number.isSafeInteger(value.targetCount) && value.targetCount >= 1
    && typeof value.generatedAt === 'number' && Number.isSafeInteger(value.generatedAt) && value.generatedAt >= 0
    && isOptionalString(value.indexVersion, 128)
    && isOptionalString(value.policyVersion, 64)
    && (value.degradationReasons === undefined || (Array.isArray(value.degradationReasons) && value.degradationReasons.every(r => typeof r === 'string' && r.length <= 128)))
    && (value.familiarityCounts === undefined || (isPlainRecord(value.familiarityCounts) && typeof value.familiarityCounts.unheard === 'number' && typeof value.familiarityCounts.heardUnhearted === 'number' && isOptionalNonNegInt(value.familiarityCounts.hearted)))
    && isPlainRecord(value.tierCounts)
    && typeof value.tierCounts.core === 'number'
    && typeof value.tierCounts.adjacent === 'number'
    && typeof value.tierCounts.explore === 'number'
    && Array.isArray(value.items) && value.items.every(isDaily35Item);
}

export function isMousaFeedbackEventInput(value: unknown): value is MousaFeedbackEventInput {
  if (!isPlainRecord(value)) return false;
  return isMousaFeedbackEventType(value.eventType)
    && isNonEmptyString(value.recordingId, 160)
    && isOptionalString(value.issueId, 160)
    && isOptionalNonNegInt(value.slotIndex)
    && isOptionalNonNegInt(value.listenedMs)
    && isOptionalNonNegInt(value.trackDurationMs)
    && (value.selectionMode === undefined || value.selectionMode === 'direct' || value.selectionMode === 'automatic')
    && (value.playbackOrigin === undefined || isMousaPlaybackOrigin(value.playbackOrigin))
    && (value.excludeFromLearning === undefined || typeof value.excludeFromLearning === 'boolean')
    && (value.interruptReason === undefined || isMousaInterruptReason(value.interruptReason))
    && isOptionalString(value.deviceId, 160)
    && isOptionalNonNegInt(value.occurredAt)
    && isOptionalString(value.idempotencyKey, 160)
    && isOptionalString(value.sessionId, 160)
    && isOptionalString(value.canonicalRecordingId, 160)
    && (value.isBackupReplacement === undefined || typeof value.isBackupReplacement === 'boolean')
    && (value.playbackEndReason === undefined || value.playbackEndReason === 'natural_end' || value.playbackEndReason === 'manual_skip' || value.playbackEndReason === 'manual_stop' || value.playbackEndReason === 'system_interrupt' || value.playbackEndReason === 'playback_error');
}

export function isMousaHeartToggleRequest(value: unknown): value is MousaHeartToggleRequest {
  if (!isPlainRecord(value)) return false;
  return isOptionalString(value.recordingId, 160)
    && isMousaHeartSourceKind(value.sourceKind)
    && isNonEmptyString(value.sourceEntityId, 256)
    && (value.entityLevel === undefined || value.entityLevel === 'track' || value.entityLevel === 'album')
    && typeof value.liked === 'boolean'
    && isNonEmptyString(value.title, 512)
    && Array.isArray(value.artists) && value.artists.every(a => typeof a === 'string' && a.length <= 256)
    && isOptionalString(value.album, 512)
    && isOptionalNonNegInt(value.year)
    && isOptionalNonNegInt(value.durationMs)
    && isOptionalString(value.version, 256)
    && isOptionalString(value.artworkUrl, 2048)
    && isOptionalString(value.audioFormat, 128)
    && (value.isCueSegment === undefined || typeof value.isCueSegment === 'boolean')
    && (value.clearAllSources === undefined || typeof value.clearAllSources === 'boolean')
    && isOptionalString(value.idempotencyKey, 160)
    && isOptionalNonNegInt(value.sourceLikedAt);
}

export function isMousaDaily35CommandPayload(command: MousaDaily35Command, payload: unknown): boolean {
  if (!isPlainRecord(payload)) return false;
  switch (command) {
    case 'mousaDaily35.heartsList':
      return isOptionalNonNegInt(payload.offset)
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 200))
        && (payload.source === undefined || payload.source === 'all' || isMousaHeartSourceKind(payload.source))
        && isOptionalString(payload.query, 200);
    case 'mousaDaily35.heartsToggle':
      return isMousaHeartToggleRequest(payload);
    case 'mousaDaily35.heartsSync':
      return payload.force === undefined || typeof payload.force === 'boolean';
    case 'mousaDaily35.getIssue':
      return isOptionalString(payload.timeZone, 128)
        && (payload.targetClient === undefined || payload.targetClient === 'desktop' || payload.targetClient === 'mobile' || payload.targetClient === 'roon')
        && (payload.refresh === undefined || typeof payload.refresh === 'boolean')
        && (payload.localOnly === undefined || typeof payload.localOnly === 'boolean');
    case 'mousaDaily35.submitFeedback':
      return Array.isArray(payload.events) && payload.events.length <= 100 && payload.events.every(isMousaFeedbackEventInput)
        && isOptionalString(payload.timeZone, 128)
        && (payload.targetClient === undefined || payload.targetClient === 'desktop' || payload.targetClient === 'mobile' || payload.targetClient === 'roon');
    case 'mousaDaily35.getProfileSummary':
      return Reflect.ownKeys(payload).length === 0;
    case 'mousaDaily35.getLocalChannel':
      return isMousaLocalChannelId(payload.channelId)
        && (payload.refresh === undefined || typeof payload.refresh === 'boolean')
        && (payload.targetCount === undefined || (typeof payload.targetCount === 'number' && Number.isSafeInteger(payload.targetCount) && payload.targetCount >= 1 && payload.targetCount <= 60))
        && isOptionalString(payload.timeZone, 128);
    case 'mousaDaily35.getLocalChannelPreviews':
      return isOptionalString(payload.timeZone, 128);
    case 'mousaDaily35.getLocalArtworkBatch':
      return (payload.hashes === undefined || (Array.isArray(payload.hashes) && payload.hashes.length <= 48 && payload.hashes.every(isHex64)))
        && (payload.trackIds === undefined || (Array.isArray(payload.trackIds) && payload.trackIds.length <= 48 && payload.trackIds.every(id => isNonEmptyString(id, 256))));
    case 'mousaDaily35.getRecentLocalAlbums':
      return payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 60);
    case 'mousaDaily35.heartbeatStart':
      return isOptionalString(payload.seedRecordingId, 160)
        && isOptionalString(payload.seedLocalTrackId, 256)
        && isOptionalString(payload.seedNeteaseTrackId, 128)
        && (payload.mode === undefined || isMousaHeartbeatMode(payload.mode))
        && (payload.localOnly === undefined || typeof payload.localOnly === 'boolean')
        && (payload.batchSize === undefined || (typeof payload.batchSize === 'number' && Number.isSafeInteger(payload.batchSize) && payload.batchSize >= 4 && payload.batchSize <= 30))
        && (payload.targetClient === undefined || payload.targetClient === 'desktop' || payload.targetClient === 'mobile' || payload.targetClient === 'roon');
    case 'mousaDaily35.heartbeatNext':
      return isNonEmptyString(payload.sessionId, 128)
        && (payload.count === undefined || (typeof payload.count === 'number' && Number.isSafeInteger(payload.count) && payload.count >= 1 && payload.count <= 20))
        && (payload.mode === undefined || isMousaHeartbeatMode(payload.mode))
        && (payload.localOnly === undefined || typeof payload.localOnly === 'boolean')
        && (payload.targetClient === undefined || payload.targetClient === 'desktop' || payload.targetClient === 'mobile' || payload.targetClient === 'roon');
    case 'mousaDaily35.heartbeatFeedback':
      return isNonEmptyString(payload.sessionId, 128)
        && isNonEmptyString(payload.recordingId, 160)
        && typeof payload.signal === 'string'
        && ['effective_listen', 'replay', 'heart', 'manual_skip', 'dislike'].includes(payload.signal)
        && isOptionalNonNegInt(payload.listenedMs)
        && (payload.replacementCount === undefined || (typeof payload.replacementCount === 'number' && Number.isSafeInteger(payload.replacementCount) && payload.replacementCount >= 1 && payload.replacementCount <= 12))
        && (payload.targetClient === undefined || payload.targetClient === 'desktop' || payload.targetClient === 'mobile' || payload.targetClient === 'roon');
  }
}

function isHeartbeatTrackItem(value: unknown): boolean {
  return isPlainRecord(value)
    && isRecordingSummary(value.recording)
    && (value.kind === 'anchor' || value.kind === 'heart' || value.kind === 'discovery')
    && typeof value.reasonText === 'string' && value.reasonText.length <= 512
    && Array.isArray(value.evidenceTags) && value.evidenceTags.length <= 8 && value.evidenceTags.every(t => typeof t === 'string' && t.length <= 64)
    && (value.sourceMode === 'local_lossless' || value.sourceMode === 'netease_fallback')
    && typeof value.aggregatedLiked === 'boolean'
    && Array.isArray(value.activeHeartSources) && value.activeHeartSources.every(isMousaHeartSourceKind)
    && (value.similarity === undefined || (typeof value.similarity === 'number' && Number.isFinite(value.similarity)));
}

export function isMousaDaily35CommandResult(command: MousaDaily35Command, value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  switch (command) {
    case 'mousaDaily35.heartsList':
      return isNonEmptyString(value.accountDomain, 160)
        && typeof value.total === 'number' && Number.isSafeInteger(value.total) && value.total >= 0
        && typeof value.offset === 'number' && Number.isSafeInteger(value.offset) && value.offset >= 0
        && typeof value.limit === 'number' && Number.isSafeInteger(value.limit) && value.limit >= 1
        && typeof value.hasMore === 'boolean'
        && isPlainRecord(value.sourceCounts)
        && Array.isArray(value.items) && value.items.every(isHeartPlaylistEntry);
    case 'mousaDaily35.heartsToggle':
      return isNonEmptyString(value.recordingId, 160)
        && typeof value.aggregatedLiked === 'boolean'
        && Array.isArray(value.activeSources) && value.activeSources.every(isMousaHeartSourceKind)
        && (value.entry === undefined || isHeartPlaylistEntry(value.entry));
    case 'mousaDaily35.heartsSync':
      return typeof value.synced === 'number' && Number.isSafeInteger(value.synced) && value.synced >= 0
        && typeof value.totalActive === 'number' && Number.isSafeInteger(value.totalActive) && value.totalActive >= 0;
    case 'mousaDaily35.getIssue':
      return isDaily35Issue(value);
    case 'mousaDaily35.submitFeedback':
      return typeof value.accepted === 'number' && Number.isSafeInteger(value.accepted) && value.accepted >= 0
        && typeof value.deduplicated === 'number' && Number.isSafeInteger(value.deduplicated) && value.deduplicated >= 0
        && (value.issue === undefined || isDaily35Issue(value.issue))
        && (value.replacedSlots === undefined || (Array.isArray(value.replacedSlots) && value.replacedSlots.every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)));
    case 'mousaDaily35.getProfileSummary':
      return isNonEmptyString(value.accountDomain, 160)
        && typeof value.activeTrackHearts === 'number'
        && typeof value.activeAlbumHearts === 'number'
        && typeof value.blockedRecordings === 'number'
        && typeof value.totalEffectiveListens === 'number'
        && Array.isArray(value.languageStats)
        && Array.isArray(value.topArtists)
        && (value.topGenres === undefined || (Array.isArray(value.topGenres) && value.topGenres.every(g => isPlainRecord(g) && isNonEmptyString(g.genre, 64) && typeof g.weight === 'number')))
        && isOptionalNonNegInt(value.indexedTrackCount)
        && isOptionalNonNegInt(value.indexedCueTrackCount)
        && isOptionalString(value.indexVersion, 128);
    case 'mousaDaily35.getLocalChannel':
      return isPlainRecord(value.channel)
        && isMousaLocalChannelId(value.channel.id)
        && isNonEmptyString(value.accountDomain, 160)
        && isMousaDaily35Date(value.generatedDate)
        && typeof value.seedSalt === 'number' && Number.isSafeInteger(value.seedSalt) && value.seedSalt >= 0
        && typeof value.totalScanned === 'number' && Number.isSafeInteger(value.totalScanned) && value.totalScanned >= 0
        && typeof value.totalMatched === 'number' && Number.isSafeInteger(value.totalMatched) && value.totalMatched >= 0
        && typeof value.targetCount === 'number' && Number.isSafeInteger(value.targetCount) && value.targetCount >= 1
        && typeof value.generatedAt === 'number' && Number.isSafeInteger(value.generatedAt) && value.generatedAt >= 0
        && Array.isArray(value.items)
        && value.items.every(item =>
          isPlainRecord(item)
          && typeof item.slotIndex === 'number' && Number.isSafeInteger(item.slotIndex) && item.slotIndex >= 0
          && isRecordingSummary(item.recording)
          && isNonEmptyString(item.localTrackId, 256)
          && isNonEmptyString(item.assetId, 256)
          && typeof item.reasonText === 'string' && item.reasonText.length <= 512
          && Array.isArray(item.matchedSignals)
          && typeof item.aggregatedLiked === 'boolean'
          && Array.isArray(item.activeHeartSources) && item.activeHeartSources.every(isMousaHeartSourceKind),
        );
    case 'mousaDaily35.getLocalChannelPreviews':
      return Array.isArray(value.channels)
        && value.channels.length <= MOUSA_LOCAL_CHANNELS.length
        && value.channels.every(ch =>
          isPlainRecord(ch)
          && isMousaLocalChannelId(ch.channelId)
          && typeof ch.totalMatched === 'number' && Number.isSafeInteger(ch.totalMatched) && ch.totalMatched >= 0
          && Array.isArray(ch.artworkHashes) && ch.artworkHashes.length <= 8 && ch.artworkHashes.every(isHex64)
          && (ch.sampleTrackIds === undefined || (Array.isArray(ch.sampleTrackIds) && ch.sampleTrackIds.length <= 8 && ch.sampleTrackIds.every(id => isNonEmptyString(id, 256)))),
        );
    case 'mousaDaily35.getLocalArtworkBatch':
      return isPlainRecord(value.items)
        && Object.entries(value.items).every(([k, v]) =>
          k.length > 0 && k.length <= 300
          && typeof v === 'string' && v.startsWith('data:image/') && v.length <= 2_100_000,
        );
    case 'mousaDaily35.getRecentLocalAlbums':
      return Array.isArray(value.albums)
        && value.albums.length <= 60
        && value.albums.every(album =>
          isPlainRecord(album)
          && isNonEmptyString(album.id, 512)
          && isNonEmptyString(album.rootId, 160)
          && typeof album.albumDir === 'string' && album.albumDir.length <= 1024
          && isNonEmptyString(album.title, 256)
          && Array.isArray(album.artists) && album.artists.length <= 32 && album.artists.every(a => isNonEmptyString(a, 160))
          && isOptionalString(album.year, 16)
          && isOptionalString(album.editionLabel, 128)
          && isOptionalString(album.sourceLabel, 128)
          && isOptionalString(album.audioFormat, 32)
          && typeof album.trackCount === 'number' && Number.isSafeInteger(album.trackCount) && album.trackCount >= 1
          && isNonEmptyString(album.representativeTrackId, 256)
          && (album.artworkContentHash === undefined || isHex64(album.artworkContentHash)),
        );
    case 'mousaDaily35.heartbeatStart':
      return isNonEmptyString(value.sessionId, 128)
        && isNonEmptyString(value.accountDomain, 160)
        && isMousaHeartbeatMode(value.mode)
        && typeof value.localOnly === 'boolean'
        && isHeartbeatTrackItem(value.anchor)
        && Array.isArray(value.items) && value.items.length <= 32 && value.items.every(isHeartbeatTrackItem)
        && typeof value.localMatchRate === 'number' && Number.isFinite(value.localMatchRate)
        && typeof value.cloudSignalsUsed === 'boolean'
        && typeof value.generatedAt === 'number' && Number.isSafeInteger(value.generatedAt) && value.generatedAt >= 0;
    case 'mousaDaily35.heartbeatNext':
      return isNonEmptyString(value.sessionId, 128)
        && isMousaHeartbeatMode(value.mode)
        && typeof value.localOnly === 'boolean'
        && Array.isArray(value.items) && value.items.length <= 24 && value.items.every(isHeartbeatTrackItem)
        && typeof value.localMatchRate === 'number' && Number.isFinite(value.localMatchRate);
    case 'mousaDaily35.heartbeatFeedback':
      return isNonEmptyString(value.sessionId, 128)
        && typeof value.driftApplied === 'boolean'
        && (value.replacementItems === undefined || (Array.isArray(value.replacementItems) && value.replacementItems.length <= 16 && value.replacementItems.every(isHeartbeatTrackItem)));
  }
}
