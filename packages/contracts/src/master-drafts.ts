import { isCollectionId } from './collection.js';
import { isRoonAlbumReference, type DigitalRuntime } from './physical-links.js';
import type { Page, PageRequest } from './library.js';

export type DraftProgramType = 'compilation' | 'concert' | 'continuous';
export type MasterDraftTrackSource = 'roon' | 'local' | 'netease';
export type MasterDraftTrackSourceStatus = 'verified_local' | 'version_mismatch' | 'online_only' | 'source_unavailable';

/** 保留自配带/歌单导入时的原始三元身份与待核状态；仍不能替代工作台 Source Lock。 */
export interface MasterDraftTrackSourceIdentity {
  trackId: string;
  versionId: string;
  contentRevision: string;
  sourceStatus: MasterDraftTrackSourceStatus;
}

export interface MasterDraftTapeIntentPreferredCollection {
  modelId?: string | null;
  skuId?: string | null;
  physicalId?: string | null;
  packaging?: 'opened' | 'sealed' | null;
  lengthMinutes?: number | null;
}

export interface MasterDraftTapeIntentRecommendedModel {
  modelId: string;
  skuId: string;
  brand: string;
  name: string;
  packaging: 'opened' | 'sealed' | 'unknown';
  lengthMinutes: number | null;
}

/** Mac 独立配带或 Mousa One 送录导入工作台时保留的选带/分面/留白估算意图（非冻结实录方案，不自动预留）。 */
export interface MasterDraftTapeIntent {
  format: 'cassette' | 'dat';
  requestedTapeLengthMinutes: number | null;
  effectiveTapeLengthMinutes: number | null;
  recommendedTapeLengthMinutes: number | null;
  lengthSelectionMode: 'explicit' | 'auto_suggest';
  splitMode: 'auto' | 'explicit';
  splitAfter: number | null;
  defaultGapMs: number;
  leadInMs: number;
  tailMs: number;
  preferredCollection: MasterDraftTapeIntentPreferredCollection | null;
  recommendedModel?: MasterDraftTapeIntentRecommendedModel | null;
  estimatedBasis: 'tape_plan_estimate';
  sourceVerificationRequired: true;
  origin: 'mac_standalone' | 'mousa_one';
  sourceDraftId: string;
}

/** 草稿元数据不代表已校验音频，不能充当 Source Lock。 */
export interface DraftTrackMetadata { title: string; artist?: string; album?: string; version?: string; durationMs?: number; discNumber?: number; trackNumber?: number }
export interface MasterDraftTrack { id: string; source: MasterDraftTrackSource; metadata: DraftTrackMetadata; sourceIdentity?: MasterDraftTrackSourceIdentity }
export interface MasterDraftSummary { id: string; title: string; programType: DraftProgramType; revision: number; status: 'draft'; sourceLockEligible: boolean; trackCount: number; estimatedDurationMs?: number; tapeIntent?: MasterDraftTapeIntent }
export interface MasterDraft extends MasterDraftSummary { tracks: readonly MasterDraftTrack[] }
export interface AppendMasterDraftRequest { commandId: string; draftId?: string; expectedRevision?: number; title?: string; programType?: DraftProgramType; references: readonly string[]; userConfirmed: true }
export interface UpdateMasterDraftRequest { commandId: string; draftId: string; expectedRevision: number; title: string; programType: DraftProgramType; trackIds: readonly string[] }
export interface MasterDraftResult { draftId: string; trackIds: readonly string[] }
export interface MasterDraftsPublicApi {
  listMasterDrafts(page: PageRequest): Promise<Page<MasterDraftSummary>>;
  getMasterDraft(id: string): Promise<MasterDraft>;
  appendMasterDraft(request: AppendMasterDraftRequest): Promise<MasterDraftResult>;
  updateMasterDraft(request: UpdateMasterDraftRequest): Promise<MasterDraftResult>;
  getMasterDraftTrackRuntime(draftId: string, trackId: string): Promise<DigitalRuntime>;
}
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(v).every(k => allowed.includes(k));
export const isDraftText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 240 && !/[\u0000-\u001f\u007f]/u.test(v);
const isBoundedId = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(v);
const integer = (v: unknown, min = 1, max = 1_000_000): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const nullableTapeMinutes = (v: unknown): v is number | null => v === null || integer(v, 1, 360);
export const isDraftProgramType = (v: unknown): v is DraftProgramType => ['compilation', 'concert', 'continuous'].includes(String(v));
const isTrackSource = (v: unknown): v is MasterDraftTrackSource => v === 'roon' || v === 'local' || v === 'netease';
const isTrackSourceStatus = (v: unknown): v is MasterDraftTrackSourceStatus =>
  v === 'verified_local' || v === 'version_mismatch' || v === 'online_only' || v === 'source_unavailable';

export function isMasterDraftTrackSourceIdentity(v: unknown): v is MasterDraftTrackSourceIdentity {
  return record(v)
    && keys(v, ['trackId', 'versionId', 'contentRevision', 'sourceStatus'])
    && isBoundedId(v.trackId)
    && typeof v.versionId === 'string' && v.versionId.length <= 256
    && typeof v.contentRevision === 'string' && v.contentRevision.length <= 256
    && isTrackSourceStatus(v.sourceStatus);
}

export function isMasterDraftTapeIntent(v: unknown): v is MasterDraftTapeIntent {
  if (!record(v) || !keys(v, [
    'format', 'requestedTapeLengthMinutes', 'effectiveTapeLengthMinutes', 'recommendedTapeLengthMinutes',
    'lengthSelectionMode', 'splitMode', 'splitAfter', 'defaultGapMs', 'leadInMs', 'tailMs',
    'preferredCollection', 'recommendedModel', 'estimatedBasis', 'sourceVerificationRequired', 'origin', 'sourceDraftId',
  ])) return false;
  if (v.format !== 'cassette' && v.format !== 'dat') return false;
  if (!nullableTapeMinutes(v.requestedTapeLengthMinutes) || !nullableTapeMinutes(v.effectiveTapeLengthMinutes) || !nullableTapeMinutes(v.recommendedTapeLengthMinutes)) return false;
  if (v.lengthSelectionMode !== 'explicit' && v.lengthSelectionMode !== 'auto_suggest') return false;
  if (v.splitMode !== 'auto' && v.splitMode !== 'explicit') return false;
  if (v.splitAfter !== null && !integer(v.splitAfter, 0, 200)) return false;
  if (!integer(v.defaultGapMs, 0, 60_000) || !integer(v.leadInMs, 0, 120_000) || !integer(v.tailMs, 0, 120_000)) return false;
  if (v.preferredCollection !== null) {
    if (!record(v.preferredCollection) || !keys(v.preferredCollection, ['modelId', 'skuId', 'physicalId', 'packaging', 'lengthMinutes'])) return false;
    const pc = v.preferredCollection;
    if (pc.modelId !== undefined && pc.modelId !== null && !isBoundedId(pc.modelId)) return false;
    if (pc.skuId !== undefined && pc.skuId !== null && !isBoundedId(pc.skuId)) return false;
    if (pc.physicalId !== undefined && pc.physicalId !== null && !isBoundedId(pc.physicalId)) return false;
    if (pc.packaging !== undefined && pc.packaging !== null && pc.packaging !== 'opened' && pc.packaging !== 'sealed') return false;
    if (pc.lengthMinutes !== undefined && !nullableTapeMinutes(pc.lengthMinutes)) return false;
  }
  if (v.recommendedModel !== undefined && v.recommendedModel !== null) {
    if (!record(v.recommendedModel) || !keys(v.recommendedModel, ['modelId', 'skuId', 'brand', 'name', 'packaging', 'lengthMinutes'])) return false;
    const rm = v.recommendedModel;
    if (!isBoundedId(rm.modelId) || !isBoundedId(rm.skuId) || !isDraftText(rm.brand) || !isDraftText(rm.name)) return false;
    if (rm.packaging !== 'opened' && rm.packaging !== 'sealed' && rm.packaging !== 'unknown') return false;
    if (!nullableTapeMinutes(rm.lengthMinutes)) return false;
  }
  if (v.estimatedBasis !== 'tape_plan_estimate' || v.sourceVerificationRequired !== true) return false;
  if (v.origin !== 'mac_standalone' && v.origin !== 'mousa_one') return false;
  return isBoundedId(v.sourceDraftId);
}

export function isDraftTrackMetadata(v: unknown): v is DraftTrackMetadata {
  return record(v) && keys(v, ['title', 'artist', 'album', 'version', 'durationMs', 'discNumber', 'trackNumber']) && isDraftText(v.title)
    && ['artist', 'album', 'version'].every(k => v[k] === undefined || isDraftText(v[k]))
    && (v.durationMs === undefined || integer(v.durationMs, 1, 86_400_000)) && (v.discNumber === undefined || integer(v.discNumber, 1, 1000)) && (v.trackNumber === undefined || integer(v.trackNumber, 1, 10000));
}
const summaryKeys = ['id', 'title', 'programType', 'revision', 'status', 'sourceLockEligible', 'trackCount', 'estimatedDurationMs', 'tapeIntent'];
function summary(v: Record<string, unknown>): boolean {
  return isCollectionId(v.id) && isDraftText(v.title) && isDraftProgramType(v.programType) && integer(v.revision) && v.status === 'draft'
    && typeof v.sourceLockEligible === 'boolean' && integer(v.trackCount, 0, 200)
    && (v.estimatedDurationMs === undefined || integer(v.estimatedDurationMs, 0, 20_000_000_000))
    && (v.tapeIntent === undefined || isMasterDraftTapeIntent(v.tapeIntent));
}
export function isMasterDraftSummary(v: unknown): v is MasterDraftSummary { return record(v) && keys(v, summaryKeys) && summary(v); }
export function isMasterDraft(v: unknown): v is MasterDraft {
  return record(v) && keys(v, [...summaryKeys, 'tracks']) && summary(v) && Array.isArray(v.tracks) && v.tracks.length === v.trackCount && v.tracks.length <= 200
    && v.tracks.every(t => record(t) && keys(t, ['id', 'source', 'metadata', 'sourceIdentity']) && isCollectionId(t.id) && isTrackSource(t.source) && isDraftTrackMetadata(t.metadata) && (t.sourceIdentity === undefined || isMasterDraftTrackSourceIdentity(t.sourceIdentity)))
    && new Set(v.tracks.map(t => (t as MasterDraftTrack).id)).size === v.tracks.length;
}
export function isAppendMasterDraftRequest(v: unknown): v is AppendMasterDraftRequest {
  return record(v) && keys(v, ['commandId', 'draftId', 'expectedRevision', 'title', 'programType', 'references', 'userConfirmed']) && isCollectionId(v.commandId) && v.userConfirmed === true
    && Array.isArray(v.references) && v.references.length > 0 && v.references.length <= 100 && v.references.every(isRoonAlbumReference) && new Set(v.references).size === v.references.length
    && (v.draftId === undefined ? v.expectedRevision === undefined && isDraftText(v.title) && isDraftProgramType(v.programType) : isCollectionId(v.draftId) && integer(v.expectedRevision) && v.title === undefined && v.programType === undefined);
}
export function isUpdateMasterDraftRequest(v: unknown): v is UpdateMasterDraftRequest {
  return record(v) && keys(v, ['commandId', 'draftId', 'expectedRevision', 'title', 'programType', 'trackIds']) && isCollectionId(v.commandId) && isCollectionId(v.draftId) && integer(v.expectedRevision) && isDraftText(v.title) && isDraftProgramType(v.programType)
    && Array.isArray(v.trackIds) && v.trackIds.length <= 200 && v.trackIds.every(isCollectionId) && new Set(v.trackIds).size === v.trackIds.length;
}
export function isMasterDraftResult(v: unknown): v is MasterDraftResult { return record(v) && keys(v, ['draftId', 'trackIds']) && isCollectionId(v.draftId) && Array.isArray(v.trackIds) && v.trackIds.length <= 200 && v.trackIds.every(isCollectionId) && new Set(v.trackIds).size === v.trackIds.length; }
