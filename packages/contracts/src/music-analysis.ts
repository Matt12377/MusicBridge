export type MusicAnalysisTagCategory = 'scene' | 'instrument' | 'mood' | 'vocal';

export interface MusicAnalysisTagBucket {
  tag: string;
  label: string;
  category: MusicAnalysisTagCategory;
  count: number;
}

export interface MusicAnalysisBpmBucket {
  id: 'slow' | 'mid' | 'upbeat' | 'fast';
  label: string;
  minBpm: number;
  maxBpm: number;
  count: number;
}

export interface MusicAnalysisKeyBucket {
  keyName: string;
  camelotKey: string;
  count: number;
}

export interface MusicAnalysisJobStatus {
  kind: 'idle' | 'semantic' | 'theory';
  status: 'idle' | 'running' | 'completed' | 'stopped' | 'failed';
  processed: number;
  total: number;
  succeeded: number;
  failed: number;
  stageText: string;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface MusicAnalysisOverview {
  indexedAcousticTracks: number;
  semanticTaggedTracks: number;
  theoryAnalyzedTracks: number;
  clapTextAvailable: boolean;
  karaokeAnalyzerAvailable: boolean;
  tagBuckets: MusicAnalysisTagBucket[];
  bpmBuckets: MusicAnalysisBpmBucket[];
  keyBuckets: MusicAnalysisKeyBucket[];
  job: MusicAnalysisJobStatus;
  lastUpdatedAt: string | null;
}

export interface MusicAnalysisTrackInsight {
  sourceEntityId: string;
  recordingId: string;
  title: string;
  artist: string;
  album: string;
  primaryGenre: string;
  vocalType: string;
  semanticTags: string[];
  moodTags: string[];
  bpm: number | null;
  bpmConfidence: number | null;
  keyName: string | null;
  camelotKey: string | null;
  keyConfidence: number | null;
  dynamicRangeDb: number | null;
  loudnessLufs: number | null;
  updatedAt: string;
  /** 经 Owner 解析对齐后的当前现役本地曲目身份；未唯一匹配（如无现役分段记录的 CUE 条目或已移除文件）为 null 且 playable=false。 */
  resolvedLocalTrackId?: string | null;
  resolvedRootId?: string | null;
  resolvedAssetId?: string | null;
  resolvedRelativePath?: string | null;
  isCueSegment?: boolean;
  playable?: boolean;
}

export interface MusicAnalysisQueryRequest {
  tag?: string;
  vocalType?: string;
  bpmMin?: number;
  bpmMax?: number;
  keyName?: string;
  minDynamicRangeDb?: number;
  query?: string;
  limit?: number;
  offset?: number;
}

export interface MusicAnalysisQueryResult {
  items: MusicAnalysisTrackInsight[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface MusicAnalysisStartTheoryRequest {
  limit?: number;
  prioritizeHearted?: boolean;
}

export interface MusicAnalysisCommandPayloads {
  'musicAnalysis.getOverview': Record<string, never>;
  'musicAnalysis.startSemanticTagging': Record<string, never>;
  'musicAnalysis.startTheoryScan': MusicAnalysisStartTheoryRequest;
  'musicAnalysis.stopJob': Record<string, never>;
  'musicAnalysis.queryTracks': MusicAnalysisQueryRequest;
  'musicAnalysis.getTrackInsight': { sourceEntityId?: string; recordingId?: string };
}

export interface MusicAnalysisCommandResults {
  'musicAnalysis.getOverview': MusicAnalysisOverview;
  'musicAnalysis.startSemanticTagging': MusicAnalysisOverview;
  'musicAnalysis.startTheoryScan': MusicAnalysisOverview;
  'musicAnalysis.stopJob': MusicAnalysisOverview;
  'musicAnalysis.queryTracks': MusicAnalysisQueryResult;
  'musicAnalysis.getTrackInsight': { insight: MusicAnalysisTrackInsight | null };
}

export type MusicAnalysisCommand = keyof MusicAnalysisCommandPayloads;

export interface MusicAnalysisPublicApi {
  getOverview(): Promise<MusicAnalysisOverview>;
  startSemanticTagging(): Promise<MusicAnalysisOverview>;
  startTheoryScan(request?: MusicAnalysisStartTheoryRequest): Promise<MusicAnalysisOverview>;
  stopJob(): Promise<MusicAnalysisOverview>;
  queryTracks(request?: MusicAnalysisQueryRequest): Promise<MusicAnalysisQueryResult>;
  getTrackInsight(request: { sourceEntityId?: string; recordingId?: string }): Promise<{ insight: MusicAnalysisTrackInsight | null }>;
  onChanged(listener: (overview: MusicAnalysisOverview) => void): () => void;
}

export const MUSIC_ANALYSIS_IPC_COMMANDS = [
  'musicAnalysis.getOverview',
  'musicAnalysis.startSemanticTagging',
  'musicAnalysis.startTheoryScan',
  'musicAnalysis.stopJob',
  'musicAnalysis.queryTracks',
  'musicAnalysis.getTrackInsight',
] as const;

export function isMusicAnalysisCommand(command: string): command is MusicAnalysisCommand {
  return (MUSIC_ANALYSIS_IPC_COMMANDS as readonly string[]).includes(command);
}

export function isMusicAnalysisOverview(value: unknown): value is MusicAnalysisOverview {
  return (
    isPlainObject(value) &&
    typeof value.indexedAcousticTracks === 'number' &&
    typeof value.semanticTaggedTracks === 'number' &&
    typeof value.theoryAnalyzedTracks === 'number' &&
    Array.isArray(value.tagBuckets) &&
    Array.isArray(value.bpmBuckets) &&
    Array.isArray(value.keyBuckets) &&
    isPlainObject(value.job)
  );
}

export function isMusicAnalysisCommandResult(command: MusicAnalysisCommand, value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  switch (command) {
    case 'musicAnalysis.queryTracks':
      return Array.isArray(value.items) && typeof value.total === 'number';
    case 'musicAnalysis.getTrackInsight':
      return value.insight === null || isPlainObject(value.insight);
    default:
      return isMusicAnalysisOverview(value);
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isMusicAnalysisCommandPayload(command: MusicAnalysisCommand, payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  switch (command) {
    case 'musicAnalysis.getOverview':
    case 'musicAnalysis.startSemanticTagging':
    case 'musicAnalysis.stopJob':
      return true;
    case 'musicAnalysis.startTheoryScan':
      return (
        (payload.limit === undefined || (typeof payload.limit === 'number' && payload.limit >= 1 && payload.limit <= 20000)) &&
        (payload.prioritizeHearted === undefined || typeof payload.prioritizeHearted === 'boolean')
      );
    case 'musicAnalysis.queryTracks':
      return (
        (payload.limit === undefined || (typeof payload.limit === 'number' && payload.limit >= 1 && payload.limit <= 200)) &&
        (payload.offset === undefined || (typeof payload.offset === 'number' && payload.offset >= 0))
      );
    case 'musicAnalysis.getTrackInsight':
      return typeof payload.sourceEntityId === 'string' || typeof payload.recordingId === 'string';
    default:
      return false;
  }
}
