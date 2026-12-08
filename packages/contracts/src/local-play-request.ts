import { isCollectionId } from './collection.js';
export type LocalSearchPlayContext = { kind: 'artist'; artistId: string; revision: string } | { kind: 'search'; query: string; revision: string };
/** 旧九字段仍合法；可选专辑身份只选择Owner完整组，不携前端成员或路径许可。 */
export const LOCAL_PLAY_ACTIONS = ['PLAY_NOW', 'APPEND_MB_QUEUE', 'PLAY_NEXT_MB_QUEUE'] as const;
export type LocalPlayAction = typeof LOCAL_PLAY_ACTIONS[number];
export interface LocalPlayTarget { core_id: string; zone_id: string }
export interface LocalPlayAlbum {
  datasetId: string; albumKey: string; rootId: string; revision: string;
  kind: 'edition' | 'source-directory'; editionId: string | null; trackCount: number;
}
export interface LocalCueSegmentOverride {
  segment_id: string;
  start_frame: string;
  end_frame_exclusive?: string;
  timebase_hz: number;
  title?: string;
  artist?: string;
  album?: string;
}
export interface LocalPlayRequest {
  schema_version: '1.2'; request_id: string; route: 'roon_audio_input'; source_kind: 'local_file';
  local_track_id: string; asset_id: string; expected_asset_revision: string; target: LocalPlayTarget; action: LocalPlayAction;
  album?: LocalPlayAlbum;
  context?: LocalSearchPlayContext;
  cue_segment?: LocalCueSegmentOverride;
}
export interface LocalPlaybackIntent extends LocalPlayRequest {
  intent_generation: string; attempt_id: string;
  segment: { segment_id: string; start_frame: string; end_frame_exclusive: string; timebase_hz: number } | null;
  selection_revision: string; autoplay_after_restart: false;
}
export interface LocalSourceUnsupported { status: 'unsupported'; reason: 'TARGET_AUTHORITY_UNAVAILABLE' | 'LOCAL_PLAYBACK_PROTOCOL_UNSUPPORTED' | 'LOCAL_SEGMENT_UNSUPPORTED' }
export interface LocalPlayAccepted { status: 'accepted'; request_id: string; action: LocalPlayAction }
export const LOCAL_PLAY_REJECTIONS = ['REQUEST_REJECTED','TARGET_UNAVAILABLE','SOURCE_UNAVAILABLE','MEDIA_ERROR','ROON_TIMEOUT','INTERNAL_ERROR'] as const;
export type LocalPlayRejection = typeof LOCAL_PLAY_REJECTIONS[number];
/** 只查原提交的已保存回执；missing 不授权再次派发。 */
export type LocalPlayReceipt =
  | { status: 'pending' | 'missing'; request_id: string; action: LocalPlayAction }
  | { status: 'received'; request_id: string; action: LocalPlayAction; result: LocalPlayAccepted | LocalSourceUnsupported }
  | { status: 'rejected'; request_id: string; action: LocalPlayAction; reason: LocalPlayRejection };
export interface LocalQueueIdentity { local_track_id: string; asset_id: string; asset_revision: string; selection_revision: string; location_revision: string; root_revision: string }
const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && [Object.prototype,null].includes(Object.getPrototypeOf(v));
const keys = (v: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean => required.every(k => Object.hasOwn(v, k)) && Reflect.ownKeys(v).every(k => typeof k === 'string' && [...required,...optional].includes(k) && Object.getOwnPropertyDescriptor(v,k)?.enumerable === true && Object.hasOwn(Object.getOwnPropertyDescriptor(v,k)!, 'value'));
const text = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 512 && Array.from(v).length <= 256;
// 保留原pack pattern/maxLength与0/20位范围，不使用目录positive-u64或Number。
export const isLocalPlayDecimal = (v: unknown): v is string => typeof v === 'string' && v.length <= 20 && /^(0|[1-9][0-9]*)$/u.test(v);
export const isLocalPlayTarget = (v: unknown): v is LocalPlayTarget => record(v) && keys(v, ['core_id','zone_id']) && text(v.core_id) && text(v.zone_id);
export function isLocalPlayAlbum(v: unknown): v is LocalPlayAlbum {
  const opaque = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,255}$/u.test(value);
  return record(v) && keys(v,['datasetId','albumKey','rootId','revision','kind','editionId','trackCount'])
    && isCollectionId(v.datasetId) && isCollectionId(v.rootId) && opaque(v.albumKey) && opaque(v.revision)
    && (v.kind === 'source-directory' && v.editionId === null || v.kind === 'edition' && isCollectionId(v.editionId))
    && typeof v.trackCount === 'number' && Number.isSafeInteger(v.trackCount) && v.trackCount >= 1 && v.trackCount <= 5000;
}
export function isLocalSearchPlayContext(v: unknown): v is LocalSearchPlayContext {
  const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,255}$/u.test(value);
  return record(v) && revision(v.revision) && (v.kind === 'artist'
    ? keys(v, ['kind','artistId','revision']) && typeof v.artistId === 'string' && /^local-artist:[a-f0-9]{64}$/u.test(v.artistId)
    : v.kind === 'search' && keys(v, ['kind','query','revision']) && typeof v.query === 'string' && [...v.query].length <= 256
      && !/[\u0000-\u001f\u007f]/u.test(v.query));
}
export function isLocalCueSegmentOverride(v: unknown): v is LocalCueSegmentOverride {
  if (!record(v) || !keys(v, ['segment_id', 'start_frame', 'timebase_hz'], ['end_frame_exclusive', 'title', 'artist', 'album'])) return false;
  if (!text(v.segment_id) || !isLocalPlayDecimal(v.start_frame)) return false;
  if (typeof v.timebase_hz !== 'number' || !Number.isInteger(v.timebase_hz) || v.timebase_hz < 1 || v.timebase_hz > 1_000_000_000) return false;
  if (Object.hasOwn(v, 'end_frame_exclusive')) {
    if (!isLocalPlayDecimal(v.end_frame_exclusive) || BigInt(v.end_frame_exclusive) <= BigInt(v.start_frame)) return false;
  }
  if (Object.hasOwn(v, 'title') && !text(v.title)) return false;
  if (Object.hasOwn(v, 'artist') && !text(v.artist)) return false;
  if (Object.hasOwn(v, 'album') && !text(v.album)) return false;
  return true;
}
const publicKeys = ['schema_version','request_id','route','source_kind','local_track_id','asset_id','expected_asset_revision','target','action'] as const;
function publicFields(v: Record<string, unknown>): boolean {
  return v.schema_version === '1.2' && text(v.request_id) && v.route === 'roon_audio_input' && v.source_kind === 'local_file'
    && text(v.local_track_id) && text(v.asset_id) && isLocalPlayDecimal(v.expected_asset_revision) && isLocalPlayTarget(v.target)
    && (LOCAL_PLAY_ACTIONS as readonly unknown[]).includes(v.action)
    && (!Object.hasOwn(v,'album') || v.action === 'PLAY_NOW' && !Object.hasOwn(v,'context') && isLocalPlayAlbum(v.album))
    && (!Object.hasOwn(v,'context') || v.action === 'PLAY_NOW' && !Object.hasOwn(v,'album') && isLocalSearchPlayContext(v.context))
    && (!Object.hasOwn(v,'cue_segment') || isLocalCueSegmentOverride(v.cue_segment));
}
export const isLocalPlayRequest = (v: unknown): v is LocalPlayRequest => record(v) && keys(v, publicKeys, ['album','context','cue_segment']) && publicFields(v);
export function isLocalPlaybackIntent(v: unknown): v is LocalPlaybackIntent {
  if (!record(v) || !keys(v, [...publicKeys,'intent_generation','attempt_id','segment','selection_revision','autoplay_after_restart'], ['album','context','cue_segment']) || !publicFields(v)) return false;
  const segment = v.segment;
  return isLocalPlayDecimal(v.intent_generation) && text(v.attempt_id) && isLocalPlayDecimal(v.selection_revision) && v.autoplay_after_restart === false
    && (segment === null || record(segment) && keys(segment, ['segment_id','start_frame','end_frame_exclusive','timebase_hz'])
      && text(segment.segment_id) && isLocalPlayDecimal(segment.start_frame) && isLocalPlayDecimal(segment.end_frame_exclusive)
      && typeof segment.timebase_hz === 'number' && Number.isInteger(segment.timebase_hz) && segment.timebase_hz >= 1 && segment.timebase_hz <= 1_000_000_000);
}
export const isLocalSourceUnsupported = (v: unknown): v is LocalSourceUnsupported => record(v) && keys(v, ['status','reason']) && v.status === 'unsupported' && (v.reason === 'TARGET_AUTHORITY_UNAVAILABLE' || v.reason === 'LOCAL_PLAYBACK_PROTOCOL_UNSUPPORTED' || v.reason === 'LOCAL_SEGMENT_UNSUPPORTED');

export const isLocalPlayAccepted = (v: unknown): v is LocalPlayAccepted => record(v) && keys(v,['status','request_id','action']) && v.status === 'accepted' && text(v.request_id) && (LOCAL_PLAY_ACTIONS as readonly unknown[]).includes(v.action);
export function isLocalPlayReceipt(v: unknown): v is LocalPlayReceipt {
  if (!record(v) || !text(v.request_id) || !(LOCAL_PLAY_ACTIONS as readonly unknown[]).includes(v.action)) return false;
  if (v.status === 'pending' || v.status === 'missing') return keys(v,['status','request_id','action']);
  if (v.status === 'rejected') return keys(v,['status','request_id','action','reason']) && (LOCAL_PLAY_REJECTIONS as readonly unknown[]).includes(v.reason);
  return v.status === 'received' && keys(v,['status','request_id','action','result'])
    && (isLocalSourceUnsupported(v.result) || isLocalPlayAccepted(v.result) && v.result.request_id === v.request_id && v.result.action === v.action);
}
export const isLocalQueueIdentity = (v: unknown): v is LocalQueueIdentity => record(v) && keys(v,['local_track_id','asset_id','asset_revision','selection_revision','location_revision','root_revision']) && text(v.local_track_id) && text(v.asset_id) && ['asset_revision','selection_revision','location_revision','root_revision'].every(k=>isLocalPlayDecimal(v[k]));
