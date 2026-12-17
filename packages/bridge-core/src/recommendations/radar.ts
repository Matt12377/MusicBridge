import type { MousaDaily35SlotTier, MousaFamiliarity, MousaRadarKind, MousaRecordingSourceRef,
  MousaRecordingSummary } from '@music-bridge/contracts';
import { MOUSA_RADAR_KINDS } from '@music-bridge/contracts';
import type { StoredHeartSeed } from './store.js';

const day = 86_400_000;

/** 每个成员独立从有效收听建立。日数按该成员服务时区计算，自动连播不能变成主动回听。 */
export interface ListeningMemory {
  lastHeardAt: number;
  count: number;
  days: number;
  directDays: number;
  directMonth: number;
  week: number;
  month: number;
  halfYear: number;
  latestSource?: string;
}

export interface RadarResponse {
  familiarAccepted: number;
  familiarSkipped: number;
  exploreAccepted: number;
  exploreSkipped: number;
}
export interface RadarStamp {
  radarKind: MousaRadarKind;
  familiarity: MousaFamiliarity;
  sourceKey?: string;
  sameAlbumSource?: string;
  album?: string;
  analysisState?: 'current' | 'metadata_only';
}
export type RadarTargets = Record<MousaRadarKind, number>;
export function radarTargets(response?: RadarResponse): RadarTargets {
  // 先积累足够多的不同录音反馈，最多移动少量位置，避免一次快切改变整张榜。
  const shift = (accepted: number, skipped: number) => {
    if (accepted + skipped < 5) return 0;
    if (accepted >= 3 * skipped && accepted >= 5) return 2;
    if (skipped >= 2 * accepted && skipped >= 4) return -2;
    return 0;
  };
  const familiar = response ? shift(response.familiarAccepted, response.familiarSkipped) : 0;
  const explore = response ? shift(response.exploreAccepted, response.exploreSkipped) : 0;
  return {
    heart_return: 4 + familiar / 2, repeat: 3 + familiar / 2, rediscovery: 3,
    match: 10 - familiar, artist_deep: 4, adjacent: 6 - explore, explore: 5 + explore,
  };
}

export function sourceKey(source: Pick<MousaRecordingSourceRef, 'sourceKind' | 'sourceEntityId'>): string {
  return source.sourceKind + ':' + source.sourceEntityId;
}

export function parseRadar(json: string | null | undefined): RadarStamp | undefined {
  if (!json) return undefined;
  try {
    const value = JSON.parse(json) as RadarStamp;
    if (!value || !MOUSA_RADAR_KINDS.includes(value.radarKind)
      || !['hearted','heard_unhearted','long_unheard','unheard_in_mousa'].includes(value.familiarity)
      || (value.sourceKey !== undefined && typeof value.sourceKey !== 'string')
      || (value.sameAlbumSource !== undefined && (typeof value.sameAlbumSource !== 'string'
        || !value.sameAlbumSource.startsWith('netease:') || !value.sourceKey?.startsWith('local:')))
      || (value.album !== undefined && typeof value.album !== 'string')
      || (value.analysisState !== undefined && !['current','metadata_only'].includes(value.analysisState))) return undefined;
    return value;
  } catch { return undefined; }
}

/** 录音可共用音源映射，已出榜槽位只播当时选定的那一版。失效交由替补处理。 */
export function pinRecording(recording: MousaRecordingSummary, stamp: RadarStamp | undefined): MousaRecordingSummary {
  if (!stamp?.sourceKey) return recording;
  const sources = recording.sources.filter(s => sourceKey(s) === stamp.sourceKey);
  // 发现位允许保留同录音同专辑的跨平台映射，不允许切换至另一张发行。
  if (sources.length && stamp.sameAlbumSource) {
    const alternate = recording.sources.find(s => sourceKey(s) === stamp.sameAlbumSource);
    if (alternate) sources.push(alternate);
  }
  return { ...recording, sources, ...(stamp.album ? { album: stamp.album } : {}) };
}

export interface ReturnSignal {
  kind: 'heart_return' | 'repeat' | 'rediscovery';
  score: number;
  reason: string;
}
export function returnSignal(heart: StoredHeartSeed | undefined, memory: ListeningMemory | undefined,
  now: number): ReturnSignal | undefined {
  const gap = memory ? Math.floor((now - memory.lastHeardAt) / day) : undefined;
  if (heart) {
    // 旧红心可能没有原始日期。只说明确知道的事实，不把迁入日期当成上次播放。
    const age = Math.floor((now - (heart.sourceLikedAt ?? heart.firstObservedAt)) / day);
    if (age < 7 || (gap !== undefined && gap < 28)) return undefined;
    return { kind: 'heart_return', score: 1 + Math.min(1, (gap ?? age) / 180),
      reason: gap === undefined ? '来自你的红心收藏，Mousa 还没有这首的有效收听记录。'
        : `你点过红心，距上次在 Mousa 听这首已过 ${gap} 天。` };
  }
  if (!memory || gap === undefined || gap < 0) return undefined;
  if (gap >= 60 && (memory.directDays >= 1 || memory.days >= 2)) {
    return { kind: 'rediscovery', score: 1 + Math.min(1, gap / 365) + Math.min(memory.directDays, 5) * 0.1,
      reason: `你曾在 Mousa 听过这首，距上次已有 ${gap} 天。` };
  }
  if (memory.directMonth >= 2 && gap < 30) {
    return { kind: 'repeat', score: 1 + Math.min(1, memory.directMonth * 0.16 + memory.week * 0.04),
      reason: `过去 30 天，你有 ${memory.directMonth} 天主动点播并听了这首歌。` };
  }
  return undefined;
}

/** 每次只让少数可靠的回听锚点参与音乐相似检索，保留长期与本周两种口味。 */
export function listeningAffinity(m: ListeningMemory): number {
  if (!m.directDays && m.days < 2) return 0;
  return Math.log1p(m.week) * 1.8 + Math.log1p(m.month) + Math.log1p(m.halfYear) * 0.6
    + Math.log1p(m.days) * 0.4 + Math.log1p(m.directDays) * 1.6;
}

export function discoveryKind(tier: MousaDaily35SlotTier, familiarArtist: boolean): MousaRadarKind {
  if (tier === 'explore') return 'explore';
  if (familiarArtist) return 'artist_deep';
  return tier === 'adjacent' ? 'adjacent' : 'match';
}
