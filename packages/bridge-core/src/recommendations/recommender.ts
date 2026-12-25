import { discoveryKind, listeningAffinity, radarTargets, returnSignal, sourceKey,
  type ListeningMemory, type RadarResponse, type RadarStamp, type ReturnSignal } from './radar.js';
import { createHash } from 'node:crypto';
import {
  getPrimaryGenreLabel,
  isPrimaryGenreCode,
  mapLegacyFlatGenreToDualAxis,
  MOUSA_DAILY35_TARGET_COUNT,
  type MousaFamiliarity,
  type MousaDaily35RecallChannel,
  type MousaDaily35SlotTier,
  type MousaRecordingLanguage,
  type MousaRecordingSourceRef,
  type MousaRecordingSummary,
} from '@music-bridge/contracts';
import {
  computeFoldedWorkKey,
  type AcousticDspFeatures,
  type AcousticTrackRecord,
  type AudioIndexPort,
  type AudioNeighborHit,
  type AudioSeedRef,
} from './audio-index.js';
import { SEMANTIC_TAG_LABELS, type SemanticInsightLookup } from '../music-analysis/music-analysis-service.js';
import type { LocalCatalogCandidateTrack, LocalCatalogRecallPort } from './local-catalog-reader.js';
import type { Daily35CloudTasteBundle } from './cloud-taste.js';
import {
  buildPersonalTasteModel,
  scoreCandidateAttributeFit,
  type PersonalBehaviorEvent,
  type PersonalTasteModel,
} from './personal-taste.js';
import { primaryArtistKey } from './recording-identity.js';
import {
  DEFAULT_DAILY35_POLICY,
  selectDaily35WithMMR,
  type Daily35PolicyConfig,
  type RerankCandidateItem,
} from './reranker.js';
import type {
  BackupCandidateRecord,
  LanguageFeedbackStats,
  RecentActivityRecord,
  RecommendationsStore,
  StoredHeartSeed,
} from './store.js';

export type { AudioIndexPort, AudioNeighborHit, AudioSeedRef, AcousticTrackRecord };

export interface GranularFeedbackSignals {
  artistFastSkips: ReadonlyMap<string, number>;
  genreFastSkips: ReadonlyMap<string, number>;
  genrePositiveListens: ReadonlyMap<string, number>;
  recordingFastSkips: ReadonlySet<string>;
}

export interface CandidateDraft {
  recordingId: string;
  recording: MousaRecordingSummary;
  seedRecordingId?: string;
  seedTitle?: string;
  reasonDetail?: string;
  labelHint?: string;
  albumSiblingAnchor?: string;
  clusterId?: string;
  acousticSimilarity?: number;
  dsp?: AcousticDspFeatures;
  analysisState: 'current' | 'metadata_only';
  attributeMatchedLabels: string[];
  coListenSessions?: number;
  channels: Set<MousaDaily35RecallChannel>;
  channelRanks: Map<MousaDaily35RecallChannel, number>;
  evidenceTags: Set<string>;
  rawAffinity: number;
  returning?: ReturnSignal;
  preferredSource?: MousaRecordingSourceRef;
  isExplorationCandidate: boolean;
  isAdjacentCandidate: boolean;
}

export interface PlannedDaily35Slot {
  slotIndex: number;
  recordingId: string;
  slotTier: MousaDaily35SlotTier;
  seedRecordingId?: string;
  seedTitle?: string;
  recallChannels: MousaDaily35RecallChannel[];
  reasonText: string;
  evidenceTags: string[];
  familiarity: MousaFamiliarity;
  radar: RadarStamp;
  analysisState: 'current' | 'metadata_only';
}

export interface Daily35GenerationOutput {
  items: PlannedDaily35Slot[];
  backupPool: BackupCandidateRecord[];
  indexVersion?: string;
  policyVersion: string;
  degradationReasons: string[];
}

const canonicalGenre = (key: string) => mapLegacyFlatGenreToDualAxis(key)?.primaryGenre ?? key;
const LONG_UNHEARD_MS = 60 * 24 * 3600_000;
const yieldToEventLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

let gbkReverseMap: Map<string, readonly [number, number]> | null | undefined;
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function getGbkReverseMap(): Map<string, readonly [number, number]> | null {
  if (gbkReverseMap !== undefined) return gbkReverseMap;
  try {
    const decoder = new TextDecoder('gbk');
    const map = new Map<string, readonly [number, number]>();
    const pair = new Uint8Array(2);
    for (let hi = 0x81; hi <= 0xfe; hi += 1) {
      pair[0] = hi;
      for (let lo = 0x40; lo <= 0xfe; lo += 1) {
        if (lo === 0x7f) continue;
        pair[1] = lo;
        const ch = decoder.decode(pair);
        if (ch.length === 1 && ch !== '\uFFFD' && !map.has(ch)) {
          map.set(ch, [hi, lo]);
        }
      }
    }
    gbkReverseMap = map;
  } catch {
    gbkReverseMap = null;
  }
  return gbkReverseMap;
}

/**
 * 识别常见标签乱码：含替换符 U+FFFD、私用区字符（如 UTF-8 误按 GBK 解码残留）、连续 ???，
 * 或可严格逆向编码回 GBK 后完整解码为 >= 2 个常用汉字的 UTF-8 文本（如「鍞夊０鍙规皵」→「唉声叹气」）。
 */
export function isMojibakeText(input: string): boolean {
  const text = input.trim();
  if (!text) return false;
  if (/[\uFFFD\uE000-\uF8FF]/u.test(text) || /\?{3,}/u.test(text)) return true;
  if (!/[^\u0000-\u007F]/u.test(text)) return false;
  const map = getGbkReverseMap();
  if (!map) return false;
  const bytes: number[] = [];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code <= 0x7f) {
      bytes.push(code);
    } else {
      const pair = map.get(ch);
      if (!pair) return false;
      bytes.push(pair[0], pair[1]);
    }
  }
  if (bytes.length < 6) return false;
  try {
    const decoded = utf8FatalDecoder.decode(new Uint8Array(bytes));
    if (decoded === text) return false;
    let cjkCount = 0;
    for (const ch of decoded) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp >= 0x4e00 && cp <= 0x9fff) cjkCount += 1;
    }
    return cjkCount >= 2;
  } catch {
    return false;
  }
}

const UNKNOWN_ARTIST_RE = /^(?:未知艺人|unknown(?:\s*artist)?|various(?:\s*artists)?)$/iu;
const GENERIC_TRACK_TITLE_RE = /^(?:audio\s*)?(?:track|音轨|未知曲目|untitled)\s*#?\d*$/iu;
const TRACK_PREFIX_TITLE_RE = /^(?:audio\s*)?(?:track|音轨)\s*#?\d+\s*[-–—:：]/iu;
const FILLER_TRACK_TITLE_RE = /(?:^|[\s(\[（【「『《\-–—·•*～~_])(?:intro|interlude|outro|skit|prologue|epilogue|commentary|hidden\s*track|karaoke|instrumental|off\s*vocal|minus\s*one|tv\s*size|short\s*ver\.?|music\s*box|cd\s*image|伴奏|纯音乐版|消音版|八音盒|过场|序曲|尾声|旁白|念白|口白|试音|试音碟|测试音|测试碟)(?:$|[\s)\]）】」』》\-–—·•*～~_])/iu;
const ALWAYS_FILLER_TITLE_RE = /^(?:intro|interlude|outro|skit|prologue|epilogue|cd\s*image|image|disc\s*\d+)$/iu;
const RAW_IMAGE_OR_RELEASE_TITLE_RE = /(?:\.-\.\[|\((?:WAV|FLAC|APE|DSD|DFF|DSF|24[_/-]?96|24[_/-]?192)\)|(?:24-96|24bit|16bit|96khz|192khz)$|试音碟|测试碟)/iu;
const CLASSICAL_OR_JAZZ_GENRES = new Set(['classical', 'jazz', 'soundtrack', 'ambient', 'new_age', 'world', 'traditional']);

/** 识别明显专辑过场曲/电视短版/伴奏/测试音/整轨镜像名（用于探索与心动发现硬拦截；古典/爵士豁免序曲与长曲）。 */
export function isFillerDiscoveryTrack(
  rec: Pick<MousaRecordingSummary, 'title' | 'durationMs' | 'primaryGenre' | 'artists'>,
): boolean {
  const cleanTitle = rec.title.trim();
  if (ALWAYS_FILLER_TITLE_RE.test(cleanTitle)) return true;
  if (RAW_IMAGE_OR_RELEASE_TITLE_RE.test(cleanTitle) || rec.artists.some(a => RAW_IMAGE_OR_RELEASE_TITLE_RE.test(a))) {
    return true;
  }
  const genre = rec.primaryGenre ? canonicalGenre(rec.primaryGenre) : undefined;
  const isLongForm = Boolean(genre && CLASSICAL_OR_JAZZ_GENRES.has(genre));
  if (!isLongForm) {
    if (FILLER_TRACK_TITLE_RE.test(cleanTitle)) return true;
    if (rec.durationMs && rec.durationMs > 0 && (rec.durationMs < 65_000 || rec.durationMs > 720_000)) return true;
  }
  return false;
}

/**
 * 本地 14.5 万整张专辑曲库「反水歌 / 代表作」质量先验：
 * - 抑制专辑过场曲（Intro / Interlude / Skit / 伴奏 / 非古典过短或超长音轨）；
 * - 若用户红心绝大多数为人声（≥80%），对非古典/爵士纯器乐适度降权；
 * - 若命中云端高口碑代表作或用户自建主题歌单共现，给予显著代表作加权。
 */
export function scoreTrackQualityPrior(
  rec: Pick<MousaRecordingSummary, 'title' | 'workKey' | 'durationMs' | 'primaryGenre' | 'vocalType' | 'versionMarkers'>,
  opts: {
    representativeWorkKeys?: ReadonlySet<string>;
    playlistCoWorkKeys?: ReadonlySet<string>;
    userVocalPreferenceShare?: number;
    hasLocalLosslessMatch?: boolean;
  } = {},
): number {
  let factor = 1.0;
  const genre = rec.primaryGenre ? canonicalGenre(rec.primaryGenre) : undefined;
  const isLongFormGenre = Boolean(genre && CLASSICAL_OR_JAZZ_GENRES.has(genre));

  if (!isLongFormGenre && FILLER_TRACK_TITLE_RE.test(rec.title)) {
    factor *= 0.45;
  }
  if (rec.versionMarkers.includes('instrumental') && (opts.userVocalPreferenceShare ?? 0) >= 0.80 && !isLongFormGenre) {
    factor *= 0.60;
  } else if (rec.vocalType === 'instrumental' && (opts.userVocalPreferenceShare ?? 0) >= 0.85 && !isLongFormGenre) {
    factor *= 0.78;
  }
  if (rec.durationMs && rec.durationMs > 0 && !isLongFormGenre) {
    if (rec.durationMs < 75_000) factor *= 0.55;
    else if (rec.durationMs > 660_000) factor *= 0.72;
  }
  if (opts.representativeWorkKeys?.has(rec.workKey)) {
    factor *= 1.24;
  }
  if (opts.playlistCoWorkKeys?.has(rec.workKey)) {
    factor *= 1.18;
  }
  if (opts.hasLocalLosslessMatch) {
    factor *= 1.25;
  }
  return factor;
}

/** 拦截明显乱码、无标题占位符或无艺人无专辑的未整理音轨进入今日私藏。 */
export function isSuspiciousDaily35Candidate(summary: MousaRecordingSummary): boolean {
  const title = summary.title?.trim() ?? '';
  if (!title) return true;
  if (isMojibakeText(title)) return true;
  if (summary.artists.some(a => isMojibakeText(a))) return true;
  if (summary.album && isMojibakeText(summary.album)) return true;
  if (GENERIC_TRACK_TITLE_RE.test(title)) return true;
  const allUnknownArtist = summary.artists.length === 0 || summary.artists.every(a => !a.trim() || UNKNOWN_ARTIST_RE.test(a.trim()));
  if (allUnknownArtist && (TRACK_PREFIX_TITLE_RE.test(title) || !summary.album?.trim() || summary.album.trim() === '未知专辑')) {
    return true;
  }
  return false;
}

function deterministicHash(seed: string): number {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 8);
  return Number.parseInt(hex, 16);
}

function dayOfYear(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return 0;
  const start = Date.UTC(y, 0, 0);
  const current = Date.UTC(y, m - 1, d);
  return Math.floor((current - start) / 86_400_000);
}

/**
 * 从多兴趣方向轮询取样种子（确保少数稳定兴趣不被大簇淹没，绝不把全部红心压成单一中心）。
 */
function selectSeedsFromClusters(
  taste: PersonalTasteModel,
  fallbackSeeds: readonly StoredHeartSeed[],
  maxSeeds: number,
): Array<{ seed: StoredHeartSeed; clusterId: string }> {
  const result: Array<{ seed: StoredHeartSeed; clusterId: string }> = [];
  const seen = new Set<string>();

  if (taste.clusters.length > 0) {
    let round = 0;
    while (result.length < maxSeeds) {
      let progressed = false;
      for (const cluster of taste.clusters) {
        const pick = cluster.seeds[round];
        if (pick && !seen.has(pick.recording.recordingId)) {
          seen.add(pick.recording.recordingId);
          result.push({ seed: pick, clusterId: cluster.id });
          progressed = true;
          if (result.length >= maxSeeds) break;
        }
      }
      if (!progressed) break;
      round += 1;
    }
  }

  for (const s of fallbackSeeds) {
    if (result.length >= maxSeeds) break;
    if (seen.has(s.recording.recordingId)) continue;
    seen.add(s.recording.recordingId);
    result.push({ seed: s, clusterId: 'interest_fallback' });
  }
  return result;
}

function isPlayableForTarget(
  recording: MousaRecordingSummary,
  targetClient: 'desktop' | 'mobile' | 'roon',
  allowDesktopCueSegments: boolean,
): boolean {
  if (!recording.sources.length) return false;
  if (targetClient === 'roon') {
    return recording.sources.some(s => (s.playable && !s.isCueSegment) || s.sourceKind === 'roon' || s.sourceKind === 'netease');
  }
  if (targetClient === 'desktop' && allowDesktopCueSegments) {
    return recording.sources.some(s => s.playable && (!s.isCueSegment || Boolean(s.parentTrackId)));
  }
  return recording.sources.some(s => s.playable && !s.isCueSegment);
}

/**
 * 诚实、基于真实证据的推荐理由：
 * - 无声学分析（metadata_only）绝不编造“低频/声学相似”；
 * - 语种未知绝不编造“因为你喜欢粤语”；
 * - 明确区分红心声学邻居、个人属性契合、私人共同收听与桥接探索。
 */
function buildReasonText(draft: CandidateDraft, tier: MousaDaily35SlotTier, coldStart: boolean): string {
  if (draft.returning) return draft.returning.reason;
  if (coldStart) {
    return '从本地曲库挑选不同风格，主动回听和红心都会帮助下次选歌。';
  }
  const seedRef = draft.seedTitle ? `「${draft.seedTitle}」` : '你常听的音乐';
  const hasAcoustic = draft.analysisState === 'current';

  if (draft.channels.has('personal-co-listen') && (draft.coListenSessions ?? 0) >= 2) {
    return `你曾在 ${draft.coListenSessions} 次独立主动收听中把相关曲目一起听`;
  }
  const hasLocalLossless = draft.preferredSource?.sourceKind === 'local'
    || draft.recording.sources.some(s => s.sourceKind === 'local' && s.playable && !s.isCueSegment);
  const localPrefix = hasLocalLossless ? '本地无损直放 · ' : '';
  if (draft.channels.has('user-playlist-cooccurrence')) {
    return `${localPrefix}${draft.reasonDetail ?? '来自你的主题歌单共现曲目'}`;
  }
  if (draft.channels.has('netease-daily')) {
    return `${localPrefix}${draft.reasonDetail ?? '云端十年口味协同命中'}`;
  }
  if (draft.channels.has('netease-simi-song')) {
    return `${localPrefix}${draft.reasonDetail ?? `与${seedRef}在听众歌单中高频共现`}`;
  }
  if (draft.channels.has('netease-artist-top') || draft.channels.has('netease-simi-artist')) {
    return `${localPrefix}${draft.reasonDetail ?? `呼应${seedRef}审美圈层的高口碑代表作`}`;
  }
  if (draft.channels.has('audio-neighbor') && hasAcoustic) {
    const detail = draft.reasonDetail ? ` · ${draft.reasonDetail}` : '';
    if (tier === 'explore') return `声音质感与${seedRef}有暗线呼应 · 跨方向探索${detail}`;
    if (tier === 'adjacent') return `声音风格呼应${seedRef}${detail}`;
    return `与${seedRef}在声音听感上高度接近${detail}`;
  }
  if (draft.channels.has('bridge-exploration')) {
    const attrHint = hasAcoustic && draft.attributeMatchedLabels.length > 0
      ? `（${draft.attributeMatchedLabels.slice(0, 2).join('、')}）`
      : '';
    return `保留你偏好的声音线索${attrHint}，试探一位新艺人`;
  }
  if (draft.channels.has('personal-attribute') && hasAcoustic) {
    const attrHint = draft.attributeMatchedLabels.length > 0
      ? draft.attributeMatchedLabels.slice(0, 2).join('与')
      : '声音频段与动态';
    return `在${attrHint}上贴合你近期的个人听感证据`;
  }
  if (draft.channels.has('album-label-sibling')) {
    if (draft.albumSiblingAnchor) {
      return `来自「${draft.albumSiblingAnchor}」同专辑在 Mousa 尚未有效听过的曲目`;
    }
    if (draft.labelHint) {
      return `同厂牌「${draft.labelHint}」相关发行 · 弱关联延展`;
    }
    return `与${seedRef}同专辑脉络的本地藏曲`;
  }
  if (draft.channels.has('acoustic-genre') && hasAcoustic) {
    const key = draft.recording.primaryGenre;
    const g = key && isPrimaryGenreCode(key) ? getPrimaryGenreLabel(key) : key;
    if (g) {
      return tier === 'explore'
        ? `沿着你偏好的「${g}」听感 · 本地低曝光新发现`
        : `匹配你偏好的「${g}」声学风格`;
    }
  }
  if (draft.channels.has('recent-activity')) {
    return `呼应你近两周主动回听的音乐方向`;
  }
  if (draft.channels.has('local-deep-cut')) {
    return `来自本地曲库在 Mousa 尚未有效听过的深曲 · 探索位`;
  }
  if (draft.channels.has('local-library-meta')) {
    return tier === 'adjacent'
      ? `与${seedRef}同年代或制作脉络的本地藏曲`
      : `来自本地曲库中与${seedRef}同艺人的未听曲目`;
  }
  return `基于你的私人红心与收听证据挑选`;
}

export async function generateDaily35Plan(options: {
  store: RecommendationsStore;
  accountDomain: string;
  recommendationDate: string;
  seeds: readonly StoredHeartSeed[];
  recentActivity: readonly RecentActivityRecord[];
  personalEvents?: readonly PersonalBehaviorEvent[] | undefined;
  heardMap?: ReadonlyMap<string, { lastHeardAt: number; count: number }> | undefined;
  memory?: ReadonlyMap<string, ListeningMemory>;
  response?: RadarResponse;
  languageStats: readonly LanguageFeedbackStats[];
  granularFeedback?: GranularFeedbackSignals | undefined;
  blockedIds: ReadonlySet<string>;
  cooldownIds: ReadonlySet<string>;
  targetClient: 'desktop' | 'mobile' | 'roon';
  allowDesktopCueSegments?: boolean | undefined;
  /** 可选只读云端协同口味信号（由 service 在显式启用且登录网易云时预采集注入；未注入时 100% 离线零外网）。 */
  cloudTaste?: Daily35CloudTasteBundle | undefined;
  /** 纯本地无损模式：过滤纯在线网易云候选，仅保留本地直放曲目（仍可用云端协同信号帮助选本地曲）。 */
  localOnly?: boolean | undefined;
  /** 保留可选兼容签名，本函数自身不发起任何网易云网络调用。 */
  netease?: unknown;
  localCatalog?: LocalCatalogRecallPort | undefined;
  audioIndex?: AudioIndexPort | undefined;
  semanticInsights?: SemanticInsightLookup | null | undefined;
  policy?: Partial<Daily35PolicyConfig> | undefined;
  nowMs: number;
  refreshRevision?: number | undefined;
  neteaseRecallBudgetMs?: number | undefined;
  neteasePerCallTimeoutMs?: number | undefined;
}): Promise<Daily35GenerationOutput> {
  const {
    store,
    seeds,
    recentActivity,
    languageStats,
    granularFeedback,
    blockedIds,
    cooldownIds,
    targetClient,
    localCatalog,
    audioIndex,
    semanticInsights,
    nowMs,
  } = options;
  const policy: Daily35PolicyConfig = { ...DEFAULT_DAILY35_POLICY, ...options.policy };
  const allowDesktopCue = targetClient === 'desktop' && options.allowDesktopCueSegments === true;
  const memory = options.memory ?? store.getListeningMemory(options.accountDomain, nowMs);
  const heardMap = options.heardMap ?? memory;
  const personalEvents = options.personalEvents ?? store.getPersonalBehaviorEvents(
    options.accountDomain,
    nowMs - 90 * 24 * 3600_000,
    2000,
    nowMs,
  );

  const trackHeartSeeds = seeds.filter(s => s.entityLevel === 'track');
  const trackHeartRecordingIds = new Set(trackHeartSeeds.map(s => s.recording.recordingId));

  // Audit #R08: 繁简体同版本同录音排除集合（不同版本如 Live / 粤语 / 国语 / Remix 保持独立）
  const heartedWorkEntries = new Map<string, Array<{ markers: string; lang: string; durationMs?: number }>>();
  for (const s of trackHeartSeeds) {
    const fwk = computeFoldedWorkKey(s.recording.title, s.recording.artists);
    const list = heartedWorkEntries.get(fwk) ?? [];
    list.push({
      markers: s.recording.versionMarkers.join(','),
      lang: s.recording.language === 'unknown' ? '' : s.recording.language,
      ...(s.recording.durationMs ? { durationMs: s.recording.durationMs } : {}),
    });
    heartedWorkEntries.set(fwk, list);
  }
  const matchesHeartedSameRecording = (rec: MousaRecordingSummary): boolean => {
    if (trackHeartRecordingIds.has(rec.recordingId)) return true;
    const fwk = computeFoldedWorkKey(rec.title, rec.artists);
    const entries = heartedWorkEntries.get(fwk);
    if (!entries?.length) return false;
    const recMarkers = rec.versionMarkers.join(',');
    const recLang = rec.language === 'unknown' ? '' : rec.language;
    for (const h of entries) {
      if (h.markers !== recMarkers) continue;
      if (h.lang && recLang && h.lang !== recLang) continue;
      if (h.durationMs && rec.durationMs && Math.abs(h.durationMs - rec.durationMs) > 15_000) continue;
      return true;
    }
    return false;
  };

  const targets = radarTargets(options.response);
  const heartById = new Map(trackHeartSeeds.map(s => [s.recording.recordingId, s]));
  // 主动回听与长期偏好只用于候选检索，不向红心账本写入推断。
  const behaviorSeeds: StoredHeartSeed[] = [];
  const history = [...memory].filter(([id, m]) => !blockedIds.has(id) && !heartById.has(id) && m.directDays > 0
    && !granularFeedback?.recordingFastSkips.has(id))
    .map(([id, m]) => ({id, m, weight: listeningAffinity(m)}))
    .filter(x => x.weight > 0)
    .sort((a,b) => b.weight - a.weight || b.m.lastHeardAt - a.m.lastHeardAt);
  for (const {id, m} of history.slice(0, 24)) {
    const rec = store.getRecordingSummary(id);
    if (!rec || matchesHeartedSameRecording(rec) || isSuspiciousDaily35Candidate(rec)) continue;
    behaviorSeeds.push({recording:rec, entityLevel:'track', sources:[], firstObservedAt:m.lastHeardAt, updatedAt:m.lastHeardAt});
    if (behaviorSeeds.length >= (seeds.length ? 6 : 16)) break;
  }
  const anchors = [...behaviorSeeds, ...seeds.filter(s => !blockedIds.has(s.recording.recordingId))];
  const seedArtistKeys = new Set(anchors.map(s => primaryArtistKey(s.recording.artists)));
  const seedYears = anchors.map(s => s.recording.year).filter((y): y is number => y !== undefined);
  const seedSuffix = options.refreshRevision ? `:r${options.refreshRevision}` : '';
  const dateSeedHash = deterministicHash(`${options.accountDomain}:${options.recommendationDate}${seedSuffix}`);

  // 预取种子声学档案与向量以构建多兴趣个人画像（不把全部红心压成单一中心）
  const seedProfileCache = new Map<string, AcousticTrackRecord | null>();
  const lookupAcousticProfile = (recordingId: string, seed?: StoredHeartSeed): AcousticTrackRecord | null => {
    if (seedProfileCache.has(recordingId)) return seedProfileCache.get(recordingId) ?? null;
    let found: AcousticTrackRecord | null = null;
    if (audioIndex?.lookupTrackProfile) {
      const ref: AudioSeedRef = seed
        ? {
            recordingId: seed.recording.recordingId,
            title: seed.recording.title,
            artists: seed.recording.artists,
            ...(seed.recording.album ? { album: seed.recording.album } : {}),
          }
        : { recordingId, title: '', artists: [] };
      found = audioIndex.lookupTrackProfile(ref);
    }
    seedProfileCache.set(recordingId, found);
    return found;
  };

  const seedEmbeddingIds = new Set<string>();
  const seedLookupCap = Math.min(anchors.length, 120);
  for (let i = 0; i < seedLookupCap; i += 1) {
    const s = anchors[i]!;
    seedEmbeddingIds.add(s.recording.recordingId);
    const prof = lookupAcousticProfile(s.recording.recordingId, s);
    if (prof) seedEmbeddingIds.add(prof.recordingId);
    if ((i + 1) % 32 === 0) await yieldToEventLoop();
  }
  const seedEmbeddings = audioIndex?.getEmbeddingsByRecordingIds && seedEmbeddingIds.size > 0
    ? await audioIndex.getEmbeddingsByRecordingIds([...seedEmbeddingIds]).catch(() => new Map<string, Float32Array>())
    : new Map<string, Float32Array>();

  const personalTaste = buildPersonalTasteModel({
    seeds: anchors.slice(0, 480),
    recentEvents: personalEvents,
    lookupProfile: lookupAcousticProfile,
    embeddings: seedEmbeddings,
    nowMs,
  });
  await yieldToEventLoop();

  // 统计用户红心的人声占比与高频 CLAP 语义标签，用于反水歌先验与语义一致加权
  let vocalSampleTotal = 0;
  let vocalTrackCount = 0;
  const userSemanticTagCounts = new Map<string, number>();
  for (const s of anchors.slice(0, 160)) {
    const prof = lookupAcousticProfile(s.recording.recordingId, s);
    const vType = s.recording.vocalType ?? prof?.vocalType;
    if (vType && vType !== 'unknown') {
      vocalSampleTotal += 1;
      if (vType !== 'instrumental') vocalTrackCount += 1;
    }
    for (const tag of s.recording.moodTags ?? []) {
      userSemanticTagCounts.set(tag, (userSemanticTagCounts.get(tag) ?? 0) + 1);
    }
    if (prof) {
      const sem = semanticInsights?.bySourceId.get(prof.sourceEntityId)
        ?? semanticInsights?.bySourceId.get(prof.localTrackId)
        ?? semanticInsights?.byRecordingId.get(prof.recordingId);
      for (const st of sem?.semanticTags ?? []) {
        const lbl = SEMANTIC_TAG_LABELS[st];
        if (lbl) userSemanticTagCounts.set(lbl, (userSemanticTagCounts.get(lbl) ?? 0) + 1);
      }
    }
  }
  const userVocalPreferenceShare = vocalSampleTotal >= 6 ? vocalTrackCount / vocalSampleTotal : 0;
  const topUserSemanticTags = new Set(
    [...userSemanticTagCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([tag]) => tag),
  );
  const clusterGenres = new Set(
    personalTaste.clusters.map(c => c.genreHint).filter((g): g is string => Boolean(g)),
  );
  const clusterVocals = new Set(
    personalTaste.clusters.map(c => c.vocalHint).filter((v): v is string => Boolean(v)),
  );

  const clusteredSeeds = selectSeedsFromClusters(personalTaste, anchors, 28);
  const selectedSeeds = clusteredSeeds.slice(0, 12).map(x => x.seed);
  const acousticSeedPairs = clusteredSeeds.slice(0, 24);
  const seedClusterById = new Map<string, string>();
  for (const pair of clusteredSeeds) seedClusterById.set(pair.seed.recording.recordingId, pair.clusterId);

  const candidates = new Map<string, CandidateDraft>();
  const acousticWorkSignatures = new Set<string>();
  const workSignatureOf = (rec: { title: string; artists: readonly string[]; versionMarkers: readonly string[]; language: string }): string =>
    `${computeFoldedWorkKey(rec.title, rec.artists)}|${rec.versionMarkers.join(',')}|${rec.language === 'unknown' ? '' : rec.language}`;

  const mergeCandidate = (
    summary: MousaRecordingSummary,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: { recordingId?: string | undefined; title?: string | undefined },
    opts?: {
      explore?: boolean;
      adjacent?: boolean;
      tags?: readonly string[];
      reasonDetail?: string;
      labelHint?: string;
      albumSiblingAnchor?: string;
      dsp?: AcousticDspFeatures;
      analysisState?: 'current' | 'metadata_only';
      acousticSimilarity?: number;
      clusterId?: string;
      coListenSessions?: number;
      returning?: ReturnSignal;
      preferredSource?: MousaRecordingSourceRef;
    },
  ) => {
    if (blockedIds.has(summary.recordingId)) return;
    if (!opts?.returning && matchesHeartedSameRecording(summary)) return;
    if (!isPlayableForTarget(summary, targetClient, allowDesktopCue)) return;
    if (isSuspiciousDaily35Candidate(summary)) return;
    if (!opts?.returning && isFillerDiscoveryTrack(summary)) return;
    if (opts?.dsp && opts.dsp.dynamicRangeDb >= 35) return;
    if (audioIndex?.isStudioDurationOutlier?.({
      title: summary.title,
      artists: summary.artists,
      durationMs: summary.durationMs,
      album: summary.album,
      versionMarkers: summary.versionMarkers,
    })) return;

    const analysisState = opts?.analysisState ?? (opts?.dsp ? 'current' : 'metadata_only');
    let draft = candidates.get(summary.recordingId);
    if (!draft) {
      draft = {
        recordingId: summary.recordingId,
        recording: summary,
        ...(seed?.recordingId ? { seedRecordingId: seed.recordingId } : {}),
        ...(seed?.title ? { seedTitle: seed.title } : {}),
        ...(opts?.reasonDetail ? { reasonDetail: opts.reasonDetail } : {}),
        ...(opts?.labelHint ? { labelHint: opts.labelHint } : {}),
        ...(opts?.albumSiblingAnchor ? { albumSiblingAnchor: opts.albumSiblingAnchor } : {}),
        ...(opts?.clusterId ? { clusterId: opts.clusterId } : {}),
        ...(opts?.acousticSimilarity !== undefined ? { acousticSimilarity: opts.acousticSimilarity } : {}),
        ...(opts?.dsp ? { dsp: opts.dsp } : {}),
        ...(opts?.coListenSessions !== undefined ? { coListenSessions: opts.coListenSessions } : {}),
        analysisState,
        attributeMatchedLabels: [],
        channels: new Set(),
        channelRanks: new Map(),
        evidenceTags: new Set(),
        rawAffinity: 0,
        isExplorationCandidate: false,
        isAdjacentCandidate: false,
      };
      candidates.set(summary.recordingId, draft);
      if (analysisState === 'current') {
        acousticWorkSignatures.add(workSignatureOf(summary));
      }
    } else {
      draft.recording = summary;
      if (analysisState === 'current') {
        acousticWorkSignatures.add(workSignatureOf(summary));
      }
      if (opts?.reasonDetail && !draft.reasonDetail) draft.reasonDetail = opts.reasonDetail;
      if (opts?.labelHint && !draft.labelHint) draft.labelHint = opts.labelHint;
      if (opts?.albumSiblingAnchor && !draft.albumSiblingAnchor) draft.albumSiblingAnchor = opts.albumSiblingAnchor;
      if (opts?.clusterId && !draft.clusterId) draft.clusterId = opts.clusterId;
      if (opts?.dsp && !draft.dsp) {
        draft.dsp = opts.dsp;
        draft.analysisState = 'current';
      }
      if (opts?.acousticSimilarity !== undefined && (draft.acousticSimilarity === undefined || opts.acousticSimilarity > draft.acousticSimilarity)) {
        draft.acousticSimilarity = opts.acousticSimilarity;
      }
      if (opts?.coListenSessions !== undefined && (draft.coListenSessions === undefined || opts.coListenSessions > draft.coListenSessions)) {
        draft.coListenSessions = opts.coListenSessions;
      }
      if (seed?.title && !draft.seedTitle) {
        draft.seedTitle = seed.title;
        if (seed.recordingId) draft.seedRecordingId = seed.recordingId;
      }
    }

    if (opts?.returning) {
      draft.returning = opts.returning;
      draft.channels.clear();
      draft.channelRanks.clear();
      draft.evidenceTags.clear();
      delete draft.seedTitle;
      delete draft.seedRecordingId;
    }
    if (opts?.preferredSource && (opts.returning || !draft.preferredSource
      || (draft.preferredSource.isCueSegment && !opts.preferredSource.isCueSegment))) {
      draft.preferredSource = opts.preferredSource;
    }
    draft.channels.add(channel);
    const prevRank = draft.channelRanks.get(channel);
    if (prevRank === undefined || rank < prevRank) {
      draft.channelRanks.set(channel, rank);
    }
    if (opts?.explore) draft.isExplorationCandidate = true;
    if (opts?.adjacent) draft.isAdjacentCandidate = true;
    if (opts?.tags) {
      for (const t of opts.tags) {
        if (t) draft.evidenceTags.add(t);
      }
    }
  };

  const registerAcousticTrack = (
    track: AcousticTrackRecord,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: { recordingId?: string | undefined; title?: string | undefined },
    opts?: {
      explore?: boolean;
      adjacent?: boolean;
      tags?: readonly string[];
      reasonDetail?: string;
      labelHint?: string;
      albumSiblingAnchor?: string;
      acousticSimilarity?: number;
      clusterId?: string;
    },
  ) => {
    let resolvedTrackId = track.localTrackId;
    const hasDirectLocalId = Boolean(localCatalog?.hasTrackId && localCatalog.hasTrackId(track.localTrackId));
    if (!hasDirectLocalId) {
      if (localCatalog?.resolveByRelativePath && track.relativePath) {
        const localHit = localCatalog.resolveByRelativePath(track.relativePath, {
          isCueSegment: track.isCueSegment,
          year: track.year,
          title: track.title,
          artists: track.artists,
          ...(track.album ? { album: track.album } : {}),
          ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}),
        });
        if (localHit) {
          resolvedTrackId = localHit.trackId;
        } else if (localCatalog.hasTrackId) {
          return;
        }
      } else if (localCatalog?.hasTrackId) {
        return;
      }
    }
    const sourceEntityId = track.isCueSegment ? track.sourceEntityId : resolvedTrackId;
    const sourceRef: MousaRecordingSourceRef = {
      sourceKind: 'local',
      sourceEntityId,
      playable: true,
      ...(track.editionLabel ? { editionLabel: track.editionLabel } : {}),
      ...(track.audioFormat ? { audioFormat: track.audioFormat } : {}),
      isCueSegment: track.isCueSegment,
      ...(track.isCueSegment
        ? {
            parentTrackId: resolvedTrackId,
            ...(track.cueStartFrame !== undefined ? { cueStartFrame: track.cueStartFrame } : {}),
            ...(track.cueEndFrame !== undefined ? { cueEndFrame: track.cueEndFrame } : {}),
            ...(track.cueTimebaseHz !== undefined ? { cueTimebaseHz: track.cueTimebaseHz } : {}),
          }
        : {}),
      trackId: resolvedTrackId,
    };
    const verified = localCatalog?.recordingTags?.(resolvedTrackId);
    const sem = semanticInsights?.bySourceId.get(sourceEntityId)
      ?? semanticInsights?.bySourceId.get(resolvedTrackId)
      ?? semanticInsights?.byRecordingId.get(track.recordingId);
    if (sem?.dynamicRangeDb !== null && sem?.dynamicRangeDb !== undefined && sem.dynamicRangeDb >= 35) {
      return;
    }
    const calibratedLabels = (sem?.semanticTags ?? [])
      .map(t => SEMANTIC_TAG_LABELS[t])
      .filter((x): x is string => Boolean(x));
    const mergedMoodTags = calibratedLabels.length > 0
      ? [...new Set([...calibratedLabels, ...track.moodTags])].slice(0, 5)
      : track.moodTags;

    // 优先采用已校准的 CLAP 语义标签或治理库真实流派来生成推荐理由，彻底摆脱旧声学索引的「粤语流行」偏斜
    let refinedReasonDetail = opts?.reasonDetail;
    const isStaleCantoFallback = Boolean(refinedReasonDetail && /粤语流行声学质感相近/u.test(refinedReasonDetail) && verified?.explicitLanguage && verified.explicitLanguage !== 'yue');
    if (calibratedLabels.length > 0 && (!refinedReasonDetail || isStaleCantoFallback || /声学质感相近|声场轮廓相近/u.test(refinedReasonDetail))) {
      refinedReasonDetail = `${calibratedLabels.slice(0, 2).join(' · ')}听感接近`;
    } else if (isStaleCantoFallback) {
      const verifiedGenreLabel = verified?.primaryGenre && isPrimaryGenreCode(verified.primaryGenre)
        ? getPrimaryGenreLabel(verified.primaryGenre)
        : '';
      refinedReasonDetail = verifiedGenreLabel ? `${verifiedGenreLabel}声学质感相近` : '音色与声场轮廓相近';
    }
    const refinedTags = calibratedLabels.length > 0
      ? [...new Set([...calibratedLabels.slice(0, 2), ...(opts?.tags ?? [])])].slice(0, 4)
      : opts?.tags;

    const summary = store.upsertRecordingWithSource({
      recordingId: track.recordingId,
      title: track.title,
      artists: track.artists,
      album: track.album,
      year: track.year,
      durationMs: track.durationMs,
      primaryGenre: verified?.primaryGenre ?? track.primaryGenre,
      subGenres: verified?.primaryGenre && canonicalGenre(track.primaryGenre) !== verified.primaryGenre ? [] : track.subGenres,
      explicitLanguage: verified?.explicitLanguage,
      vocalType: sem?.vocalType && sem.vocalType !== 'unknown' ? sem.vocalType : track.vocalType,
      moodTags: mergedMoodTags,
      genreConfidence: verified?.genreConfidence ?? track.genreConfidence,
      source: sourceRef,
      nowMs,
    });
    mergeCandidate(summary, channel, rank, seed, {
      preferredSource: sourceRef,
      ...(opts?.explore !== undefined ? { explore: opts.explore } : {}),
      ...(opts?.adjacent !== undefined ? { adjacent: opts.adjacent } : {}),
      ...(refinedTags ? { tags: refinedTags } : {}),
      ...(refinedReasonDetail ? { reasonDetail: refinedReasonDetail } : {}),
      ...(opts?.labelHint ? { labelHint: opts.labelHint } : {}),
      ...(opts?.albumSiblingAnchor ? { albumSiblingAnchor: opts.albumSiblingAnchor } : {}),
      ...(opts?.acousticSimilarity !== undefined ? { acousticSimilarity: opts.acousticSimilarity } : {}),
      ...(opts?.clusterId ? { clusterId: opts.clusterId } : {}),
      dsp: track.dsp,
      analysisState: 'current',
    });
  };

  const registerLocalTrack = (
    track: LocalCatalogCandidateTrack,
    channel: MousaDaily35RecallChannel,
    rank: number,
    seed?: StoredHeartSeed,
    opts?: { explore?: boolean; adjacent?: boolean; tag?: string | undefined; clusterId?: string },
  ) => {
    if (localCatalog?.hasTrackId && !localCatalog.hasTrackId(track.trackId)) return;
    const sourceRef: MousaRecordingSourceRef = {
      sourceKind: 'local',
      sourceEntityId: track.trackId,
      playable: track.playableDirect,
      ...(track.editionLabel ? { editionLabel: track.editionLabel } : {}),
      ...(track.audioFormat ? { audioFormat: track.audioFormat } : {}),
      isCueSegment: track.isCueSegment,
      trackId: track.trackId,
    };
    const acousticHit = audioIndex?.lookupBySourceEntityId?.(track.trackId)
      ?? (!track.isCueSegment && track.relativePath ? audioIndex?.lookupByRelativePath?.(track.relativePath) : null)
      ?? null;
    const summary = store.upsertRecordingWithSource({
      title: track.title,
      artists: track.artists,
      album: track.album,
      year: track.year,
      durationMs: track.durationMs,
      ...localCatalog?.recordingTags?.(track.trackId),
      source: sourceRef,
      nowMs,
    });
    // If an acoustic-indexed candidate (with verified CUE/DSP profile) ALREADY represents this exact work+version,
    // do not create a lower-grade metadata_only duplicate that could compete with it!
    if (!acousticHit && !candidates.has(summary.recordingId) && acousticWorkSignatures.has(workSignatureOf(summary))) {
      return;
    }
    mergeCandidate(
      summary,
      channel,
      rank,
      seed ? { recordingId: seed.recording.recordingId, title: seed.recording.title } : undefined,
      {
        ...(track.playableDirect && !track.isCueSegment ? { preferredSource: sourceRef } : {}),
        ...(opts?.explore !== undefined ? { explore: opts.explore } : {}),
        ...(opts?.adjacent !== undefined ? { adjacent: opts.adjacent } : {}),
        ...(opts?.tag ? { tags: [opts.tag] } : {}),
        ...(opts?.clusterId ? { clusterId: opts.clusterId } : {}),
        ...(acousticHit ? { dsp: acousticHit.dsp, analysisState: 'current' as const } : { analysisState: 'metadata_only' as const }),
      },
    );
  };

  // --- 冷启动分支：新成员无红心时，优先从声学索引跨全流派分层抽样（严格一艺人一曲），再由本地跨库抽样补足 ---
  const isColdStart = anchors.length === 0;
  if (isColdStart) {
    const coldArtists = new Set<string>();
    if (audioIndex?.sampleStratifiedDiverse) {
      try {
        const acousticSample = audioIndex.sampleStratifiedDiverse({
          limit: Math.max(policy.targetCount * 3, 105),
          allowCueSegments: allowDesktopCue,
          excludeRecordingIds: blockedIds,
          seedHash: dateSeedHash,
          maxPerArtist: 1,
        });
        await yieldToEventLoop();
        for (let idx = 0; idx < acousticSample.length; idx += 1) {
          const tr = acousticSample[idx]!;
          const ak = primaryArtistKey(tr.artists);
          if (coldArtists.has(ak)) continue;
          coldArtists.add(ak);
          const tags = [tr.primaryGenre, '新成员试探', ...(tr.editionLabel ? [tr.editionLabel] : [])].filter(Boolean);
          registerAcousticTrack(tr, 'acoustic-genre', idx, undefined, {
            explore: true,
            tags,
          });
          if ((idx + 1) % 24 === 0) await yieldToEventLoop();
        }
      } catch {
        // 声学索引异常时回退本地目录抽样
      }
    }
    if (localCatalog && candidates.size < Math.max(policy.targetCount * 2, 70)) {
      await yieldToEventLoop();
      const sample = localCatalog.sampleDeepCuts(Math.max(policy.targetCount * 2, 70), dateSeedHash);
      await yieldToEventLoop();
      for (let idx = 0; idx < sample.length; idx += 1) {
        const tr = sample[idx]!;
        const ak = primaryArtistKey(tr.artists);
        if (coldArtists.size >= policy.targetCount && coldArtists.has(ak)) continue;
        coldArtists.add(ak);
        registerLocalTrack(tr, 'local-deep-cut', idx, undefined, {
          explore: true,
          tag: '新成员试探',
        });
        if ((idx + 1) % 24 === 0) await yieldToEventLoop();
      }
    }
  } else {
    // 汇总多簇声学种子（按各稳定兴趣簇轮询 + 近 14 天高频主动回听）
    const allAcousticSeedRefs: AudioSeedRef[] = acousticSeedPairs.map(({ seed: s }) => ({
      recordingId: s.recording.recordingId,
      title: s.recording.title,
      artists: s.recording.artists,
      ...(s.recording.album ? { album: s.recording.album } : {}),
      versionMarkers: s.recording.versionMarkers,
      language: s.recording.language,
      ...(s.recording.durationMs ? { durationMs: s.recording.durationMs } : {}),
    }));
    for (const act of recentActivity) {
      if (act.replays >= 2 && !allAcousticSeedRefs.some(s => s.recordingId === act.recordingId)) {
        allAcousticSeedRefs.push({
          recordingId: act.recordingId,
          title: act.title,
          artists: act.artists,
        });
      }
    }

    const excludeForAcoustic = new Set<string>([...blockedIds, ...trackHeartRecordingIds]);
    if (audioIndex?.resolveSameRecordingIdsForSeeds && trackHeartSeeds.length > 0) {
      try {
        const heartSeedRefs: AudioSeedRef[] = trackHeartSeeds.map(s => ({
          recordingId: s.recording.recordingId,
          title: s.recording.title,
          artists: s.recording.artists,
          ...(s.recording.album ? { album: s.recording.album } : {}),
          versionMarkers: s.recording.versionMarkers,
          language: s.recording.language,
          ...(s.recording.durationMs ? { durationMs: s.recording.durationMs } : {}),
        }));
        for (let offset = 0; offset < heartSeedRefs.length; offset += 120) {
          for (const id of audioIndex.resolveSameRecordingIdsForSeeds(heartSeedRefs.slice(offset, offset + 120))) {
            excludeForAcoustic.add(id);
            trackHeartRecordingIds.add(id);
          }
          if (offset + 120 < heartSeedRefs.length) await yieldToEventLoop();
        }
      } catch {
        // ignore
      }
    }
    await yieldToEventLoop();

    // 计算校准后的流派偏好权重（单次快切不压低整个流派；仅 ≥3 首跨曲目快切才温和降权）
    const seedGenreWeights = new Map<string, number>();
    if (audioIndex?.computeSeedGenreWeights && allAcousticSeedRefs.length > 0) {
      try {
        const rawWeights = audioIndex.computeSeedGenreWeights(allAcousticSeedRefs);
        for (const [g, w] of rawWeights.entries()) seedGenreWeights.set(g, w);
      } catch {
        // ignore
      }
    }
    if (granularFeedback) {
      for (const [g, pos] of granularFeedback.genrePositiveListens.entries()) {
        seedGenreWeights.set(g, (seedGenreWeights.get(g) ?? 0) + pos * 0.45);
      }
      for (const [g, skips] of granularFeedback.genreFastSkips.entries()) {
        if (skips < 3) continue;
        const prev = seedGenreWeights.get(g) ?? 0;
        if (prev > 0) {
          seedGenreWeights.set(g, Math.max(0.15, prev * Math.max(0.65, 1 - (skips - 2) * 0.08)));
        }
      }
    }

    // --- 通道 0（本地优先 + 云端审美大脑）：把网易云协同过滤/自建歌单/代表作优先映射到本地 14.5 万无损原件 ---
    if (options.cloudTaste && options.cloudTaste.candidates.length > 0) {
      for (let idx = 0; idx < options.cloudTaste.candidates.length; idx += 1) {
        const cc = options.cloudTaste.candidates[idx]!;
        const ccDur = cc.track.durationMs && cc.track.durationMs > 0 ? cc.track.durationMs : undefined;
        const localHit = localCatalog?.matchTrackToLocal?.({
          title: cc.track.title,
          artists: cc.track.artists,
          ...(cc.track.album ? { album: cc.track.album } : {}),
          ...(ccDur ? { durationMs: ccDur } : {}),
        });

        const neteaseRef: MousaRecordingSourceRef = {
          sourceKind: 'netease',
          sourceEntityId: cc.track.id,
          playable: true,
          isCueSegment: false,
          ...(cc.track.artworkUrl ? { artworkUrl: cc.track.artworkUrl } : {}),
          trackId: cc.track.id,
        };

        if (localHit) {
          const localRef: MousaRecordingSourceRef = {
            sourceKind: 'local',
            sourceEntityId: localHit.trackId,
            playable: localHit.playableDirect,
            ...(localHit.editionLabel ? { editionLabel: localHit.editionLabel } : {}),
            ...(localHit.audioFormat ? { audioFormat: localHit.audioFormat } : {}),
            isCueSegment: localHit.isCueSegment,
            trackId: localHit.trackId,
          };
          const acousticHit = audioIndex?.lookupBySourceEntityId?.(localHit.trackId)
            ?? (!localHit.isCueSegment && localHit.relativePath ? audioIndex?.lookupByRelativePath?.(localHit.relativePath) : null)
            ?? null;
          // 先挂载本地无损源，再挂网易云源作为备用映射（合并到同一 recordingId）
          store.upsertRecordingWithSource({
            title: localHit.title,
            artists: localHit.artists,
            album: localHit.album ?? cc.track.album,
            year: localHit.year,
            durationMs: localHit.durationMs ?? ccDur,
            artworkUrl: cc.track.artworkUrl,
            ...localCatalog?.recordingTags?.(localHit.trackId),
            source: neteaseRef,
            nowMs,
          });
          const summary = store.upsertRecordingWithSource({
            title: localHit.title,
            artists: localHit.artists,
            album: localHit.album ?? cc.track.album,
            year: localHit.year,
            durationMs: localHit.durationMs ?? ccDur,
            artworkUrl: cc.track.artworkUrl,
            ...localCatalog?.recordingTags?.(localHit.trackId),
            source: localRef,
            nowMs,
          });
          const isAdj = cc.channel === 'netease-simi-artist';
          mergeCandidate(summary, cc.channel, cc.rank, cc.seedTitle ? { recordingId: cc.seedRecordingId, title: cc.seedTitle } : undefined, {
            preferredSource: localRef,
            ...(isAdj ? { adjacent: true } : {}),
            ...(cc.reasonDetail ? { reasonDetail: cc.reasonDetail } : {}),
            tags: [
              localHit.audioFormat ? `本地 ${localHit.audioFormat}` : '本地无损',
              ...(cc.evidenceTag ? [cc.evidenceTag] : []),
            ],
            ...(acousticHit ? { dsp: acousticHit.dsp, analysisState: 'current' as const } : { analysisState: 'metadata_only' as const }),
          });
        } else if (!options.localOnly) {
          const summary = store.upsertRecordingWithSource({
            title: cc.track.title,
            artists: cc.track.artists,
            album: cc.track.album,
            durationMs: ccDur,
            artworkUrl: cc.track.artworkUrl,
            source: neteaseRef,
            nowMs,
          });
          const isAdj = cc.channel === 'netease-simi-artist';
          mergeCandidate(summary, cc.channel, cc.rank, cc.seedTitle ? { recordingId: cc.seedRecordingId, title: cc.seedTitle } : undefined, {
            preferredSource: neteaseRef,
            ...(isAdj ? { adjacent: true } : {}),
            ...(cc.reasonDetail ? { reasonDetail: cc.reasonDetail } : {}),
            tags: ['网易云补齐', ...(cc.evidenceTag ? [cc.evidenceTag] : [])],
            analysisState: 'metadata_only',
          });
        }
        if ((idx + 1) % 24 === 0) await yieldToEventLoop();
      }
      await yieldToEventLoop();
    }

    // --- 通道 1：多兴趣簇 CLAP + DSP 声学近邻（带校准最低相关性门槛，不再盲取低分噪声） ---
    if (audioIndex && allAcousticSeedRefs.length > 0) {
      try {
        const hits = await audioIndex.queryNeighbors(
          allAcousticSeedRefs.map(s => s.recordingId),
          140,
          {
            seeds: allAcousticSeedRefs,
            allowCueSegments: allowDesktopCue,
            excludeRecordingIds: excludeForAcoustic,
            minSimilarity: policy.exploreAcousticMinSim,
          },
        );
        for (let idx = 0; idx < hits.length; idx += 1) {
          const hit = hits[idx]!;
          const seedMatch = acousticSeedPairs.find(p => p.seed.recording.recordingId === hit.seedRecordingId)?.seed;
          const seedMeta = {
            recordingId: hit.seedRecordingId,
            title: hit.seedTitle ?? seedMatch?.recording.title,
          };
          const clusterId = (hit.seedRecordingId && seedClusterById.get(hit.seedRecordingId))
            ?? `cluster_${hit.clusterIndex ?? 0}`;
          const isHighCore = hit.similarity >= policy.coreAcousticMinSim;
          const isAdj = !isHighCore && hit.similarity >= policy.adjacentAcousticMinSim;
          const isBridgeExplore = !isHighCore && !isAdj && hit.similarity >= policy.exploreAcousticMinSim;

          if (hit.track) {
            const unknownArtist = !seedArtistKeys.has(primaryArtistKey(hit.track.artists));
            registerAcousticTrack(hit.track, isBridgeExplore && unknownArtist ? 'bridge-exploration' : 'audio-neighbor', idx, seedMeta, {
              adjacent: isAdj || (isBridgeExplore && !unknownArtist),
              explore: isBridgeExplore && unknownArtist,
              acousticSimilarity: hit.similarity,
              clusterId,
              ...(hit.evidenceTags ? { tags: hit.evidenceTags } : {}),
              ...(hit.reasonDetail ? { reasonDetail: hit.reasonDetail } : {}),
            });
          } else {
            const rec = store.getRecordingSummary(hit.recordingId);
            if (!rec) continue;
            const unknownArtist = !seedArtistKeys.has(primaryArtistKey(rec.artists));
            mergeCandidate(rec, isBridgeExplore && unknownArtist ? 'bridge-exploration' : 'audio-neighbor', idx, seedMeta, {
              adjacent: isAdj || (isBridgeExplore && !unknownArtist),
              explore: isBridgeExplore && unknownArtist,
              acousticSimilarity: hit.similarity,
              clusterId,
              analysisState: 'current',
              ...(hit.evidenceTags ? { tags: hit.evidenceTags } : {}),
              ...(hit.reasonDetail ? { reasonDetail: hit.reasonDetail } : {}),
            });
          }
          if ((idx + 1) % 24 === 0) await yieldToEventLoop();
        }
      } catch {
        // 声学索引不可用时自然走其余本地通道
      }
    }
    await yieldToEventLoop();

    // --- 通道 2：个人属性区间匹配（降为辅助精排补充：上限收紧至 14 首且要求至少匹配兴趣簇的流派或人声，防止低频数值噪声刷屏） ---
    if (audioIndex?.queryByAttributeInterval && personalTaste.attributePreferences.length > 0) {
      const bassPref = personalTaste.attributePreferences.find(p => p.attribute === 'bass_weight' && (p.confidence === 'high' || p.confidence === 'medium'));
      const vocalPref = personalTaste.attributePreferences.find(p => p.attribute === 'vocal_prominence' && (p.confidence === 'high' || p.confidence === 'medium'));
      const vocalTypePref = personalTaste.attributePreferences.find(p => p.attribute === 'vocal_type' && (p.confidence === 'high' || p.confidence === 'medium'));
      if (bassPref || vocalPref) {
        try {
          const attrHits = audioIndex.queryByAttributeInterval({
            ...(bassPref ? { bassMin: Math.max(0, bassPref.targetCenter - bassPref.targetSpread), bassMax: bassPref.targetCenter + bassPref.targetSpread } : {}),
            ...(vocalPref ? { vocalMin: Math.max(0, vocalPref.targetCenter - vocalPref.targetSpread), vocalMax: vocalPref.targetCenter + vocalPref.targetSpread } : {}),
            ...(vocalTypePref?.preferredCategory ? { vocalType: vocalTypePref.preferredCategory } : {}),
            allowCueSegments: allowDesktopCue,
            excludeRecordingIds: excludeForAcoustic,
            limit: 18,
            seedHash: dateSeedHash,
          });
          await yieldToEventLoop();
          let keptAttr = 0;
          for (let idx = 0; idx < attrHits.length && keptAttr < 14; idx += 1) {
            const tr = attrHits[idx]!;
            const trGenre = canonicalGenre(tr.primaryGenre);
            if (clusterGenres.size > 0 && trGenre && !clusterGenres.has(trGenre)
              && clusterVocals.size > 0 && tr.vocalType && !clusterVocals.has(tr.vocalType)) {
              continue;
            }
            const unknownArtist = !seedArtistKeys.has(primaryArtistKey(tr.artists));
            const topGenre = personalTaste.clusters[0]?.genreHint;
            const crossesGenre = Boolean(topGenre && trGenre !== topGenre);
            registerAcousticTrack(
              tr,
              unknownArtist && crossesGenre ? 'bridge-exploration' : 'personal-attribute',
              keptAttr++,
              undefined,
              {
                adjacent: !crossesGenre,
                explore: unknownArtist && crossesGenre,
                tags: ['个人听感区间', tr.primaryGenre].filter(Boolean),
              },
            );
            if ((idx + 1) % 24 === 0) await yieldToEventLoop();
          }
        } catch {
          // ignore
        }
      }
    }
    await yieldToEventLoop();

    // --- 通道 3：校准流派细分召回 ---
    if (audioIndex?.queryByGenres && seedGenreWeights.size > 0) {
      try {
        const genreHits = audioIndex.queryByGenres(seedGenreWeights, {
          limit: 60,
          allowCueSegments: allowDesktopCue,
          excludeArtists: seedArtistKeys,
          excludeRecordingIds: excludeForAcoustic,
          seedHash: dateSeedHash,
        });
        await yieldToEventLoop();
        for (let idx = 0; idx < genreHits.length; idx += 1) {
          const tr = genreHits[idx]!;
          const tags = [tr.primaryGenre, ...(tr.editionLabel ? [tr.editionLabel] : []), ...(tr.isCueSegment ? ['整轨 CUE'] : [])];
          registerAcousticTrack(tr, 'acoustic-genre', idx, undefined, {
            adjacent: idx < 42,
            explore: idx >= 42,
            tags,
          });
          if ((idx + 1) % 24 === 0) await yieldToEventLoop();
        }
      } catch {
        // ignore
      }
    }
    await yieldToEventLoop();

    // --- 通道 4：同专辑未听遗珠 + 厂牌弱关联延展 ---
    if (audioIndex?.queryAlbumAndLabelSiblings && allAcousticSeedRefs.length > 0) {
      try {
        const siblings = audioIndex.queryAlbumAndLabelSiblings(allAcousticSeedRefs, {
          limit: 32,
          allowCueSegments: allowDesktopCue,
          excludeRecordingIds: excludeForAcoustic,
        });
        await yieldToEventLoop();
        for (let idx = 0; idx < siblings.length; idx += 1) {
          const hit = siblings[idx]!;
          const tags = [
            hit.reasonKind === 'same_album' ? '同专辑遗珠' : `厂牌 ${hit.labelHint ?? ''}`.trim(),
            hit.track.primaryGenre,
            ...(hit.track.isCueSegment ? ['整轨 CUE'] : []),
          ].filter(Boolean);
          registerAcousticTrack(
            hit.track,
            'album-label-sibling',
            idx,
            { recordingId: hit.anchorRecordingId, title: hit.anchorTitle },
            {
              adjacent: true,
              tags,
              ...(hit.reasonKind === 'same_album' && hit.anchorTitle ? { albumSiblingAnchor: hit.anchorTitle } : {}),
              ...(hit.reasonKind === 'same_label' && hit.labelHint ? { labelHint: hit.labelHint } : {}),
            },
          );
          if ((idx + 1) % 24 === 0) await yieldToEventLoop();
        }
      } catch {
        // ignore
      }
    }
    await yieldToEventLoop();

    // --- 通道 5：私人共同收听关系（严格仅本人主动会话，排除系统日推自动连播） ---
    if (personalTaste.coListenNeighbors.size > 0) {
      const coSeedIds = new Set<string>([
        ...selectedSeeds.map(s => s.recording.recordingId),
        ...personalTaste.recentPositiveIds,
      ]);
      const coCandidates = new Map<string, { sessions: number; strength: number; anchorId: string }>();
      for (const anchorId of coSeedIds) {
        const edges = personalTaste.coListenNeighbors.get(anchorId);
        if (!edges) continue;
        for (const edge of edges.slice(0, 8)) {
          if (excludeForAcoustic.has(edge.partnerRecordingId)) continue;
          const prev = coCandidates.get(edge.partnerRecordingId);
          if (!prev || edge.strength > prev.strength) {
            coCandidates.set(edge.partnerRecordingId, {
              sessions: edge.sessionCount,
              strength: edge.strength,
              anchorId,
            });
          }
        }
      }
      const rankedCo = [...coCandidates.entries()].sort((a, b) => b[1].strength - a[1].strength).slice(0, 30);
      rankedCo.forEach(([recId, info], idx) => {
        const rec = store.getRecordingSummary(recId);
        if (!rec) return;
        const prof = lookupAcousticProfile(recId);
        mergeCandidate(rec, 'personal-co-listen', idx, { recordingId: info.anchorId }, {
          coListenSessions: info.sessions,
          tags: ['私人共同收听'],
          ...(prof ? { dsp: prof.dsp, analysisState: 'current' as const } : { analysisState: 'metadata_only' as const }),
        });
      });
    }
    await yieldToEventLoop();

    // --- 通道 6：本地曲库只读元数据召回（完全离线可独立运行，不依赖网易云） ---
    if (localCatalog) {
      const seedArtists = [...new Set(selectedSeeds.flatMap(s => s.recording.artists))].slice(0, 8);
      const seenArtistTrackIds = new Set<string>();
      const perArtistLimit = Math.max(6, Math.ceil(48 / Math.max(1, seedArtists.length)));
      let artistRank = 0;
      for (const artist of seedArtists) {
        const artistTracks = localCatalog.findByArtists([artist], perArtistLimit);
        await yieldToEventLoop();
        for (const track of artistTracks) {
          if (seenArtistTrackIds.has(track.trackId)) continue;
          seenArtistTrackIds.add(track.trackId);
          const matchingSeed = selectedSeeds.find(s =>
            s.recording.artists.some(a => track.artists.some(ta => ta.toLocaleLowerCase() === a.toLocaleLowerCase())),
          );
          const clusterId = matchingSeed ? seedClusterById.get(matchingSeed.recording.recordingId) : undefined;
          registerLocalTrack(track, 'local-library-meta', artistRank++, matchingSeed ?? selectedSeeds[0], {
            tag: track.audioFormat ? `本地 ${track.audioFormat}` : '本地曲库',
            ...(clusterId ? { clusterId } : {}),
          });
          if (seenArtistTrackIds.size >= 48) break;
        }
        if (seenArtistTrackIds.size >= 48) break;
      }
      await yieldToEventLoop();

      const decadeLimit = seedGenreWeights.size > 0 ? 16 : 36;
      const decadeSeeds = seedYears.length ? seedYears : [1995, 2005];
      const uniqueDecades = [...new Set(decadeSeeds.map(y => Math.floor(y / 10) * 10))].slice(0, 3);
      const seenDecadeTrackIds = new Set<string>();
      const perDecadeLimit = Math.max(8, Math.ceil(decadeLimit / Math.max(1, uniqueDecades.length)));
      let decadeRank = 0;
      for (const decade of uniqueDecades) {
        const decadeLocal = localCatalog.findByDecade([decade], seedArtistKeys, perDecadeLimit);
        await yieldToEventLoop();
        for (const track of decadeLocal) {
          if (seenDecadeTrackIds.has(track.trackId)) continue;
          seenDecadeTrackIds.add(track.trackId);
          registerLocalTrack(track, 'local-library-meta', 12 + decadeRank++, selectedSeeds[0], {
            adjacent: true,
            tag: track.year ? `${Math.floor(track.year / 10) * 10}s 年代` : '相邻年代',
          });
          if (seenDecadeTrackIds.size >= decadeLimit) break;
        }
        if (seenDecadeTrackIds.size >= decadeLimit) break;
      }
      await yieldToEventLoop();

      const deepCutLimit = options.refreshRevision ? 56 : 32;
      const deepCuts = localCatalog.sampleDeepCuts(deepCutLimit, dateSeedHash);
      await yieldToEventLoop();
      for (let idx = 0; idx < deepCuts.length; idx += 1) {
        const track = deepCuts[idx]!;
        if (seedArtistKeys.has(primaryArtistKey(track.artists))) continue;
        registerLocalTrack(track, 'local-deep-cut', idx, selectedSeeds[0], {
          explore: true,
          tag: '曲库深曲探索',
        });
        if ((idx + 1) % 24 === 0) await yieldToEventLoop();
      }
    }
  }
  await yieldToEventLoop();

  // 重温有单独、有限的入口。用真实历史选曲，不把所有红心当作已听过的歌曲。
  const returnCandidates: Array<{id: string; signal: ReturnSignal; key: number}> = [];
  for (const id of new Set([...heartById.keys(), ...memory.keys()])) {
    if (blockedIds.has(id) || cooldownIds.has(id) || granularFeedback?.recordingFastSkips.has(id)) continue;
    const signal = returnSignal(heartById.get(id), memory.get(id), nowMs);
    if (signal) returnCandidates.push({id, signal, key: deterministicHash(dateSeedHash + ':' + id)});
  }
  returnCandidates.sort((a,b) => b.signal.score-a.signal.score || a.key-b.key);
  const totals = {heart_return:0,repeat:0,rediscovery:0};
  for (const {id, signal} of returnCandidates) {
    if (totals[signal.kind] >= 32) continue;
    const heart = heartById.get(id);
    const rec = heart?.recording ?? store.getRecordingSummary(id);
    if (!rec || (!heart && matchesHeartedSameRecording(rec))) continue;
    const remembered = memory.get(id)?.latestSource;
    const preferred = rec.sources.find(src => {
      if (src.sourceKind !== 'local' && src.sourceKind !== 'netease') return false;
      if (!src.playable || (src.isCueSegment && !(allowDesktopCue && src.parentTrackId))) return false;
      if (src.sourceKind === 'local' && localCatalog?.hasTrackId
        && !localCatalog.hasTrackId(src.parentTrackId ?? src.trackId ?? src.sourceEntityId)) return false;
      if (heart) return heart.sources.some(ledger => sourceKey(ledger) === sourceKey(src));
      // 旧版未记录具体播放源，存在多个发行版时不猜。
      return remembered ? sourceKey(src) === remembered : rec.sources.length === 1;
    });
    if (!preferred) continue;
    const album = store.albumForSource(id, preferred);
    mergeCandidate({ ...rec, ...(album ? {album} : {}), sources:[preferred] }, 'personal-return', totals[signal.kind]++, undefined,
      {returning: signal, preferredSource:preferred});
  }
  await yieldToEventLoop();

  // --- 带试听分母的语种偏好权重（未知语种保持中性 1.0，绝不惩罚） ---
  const langMultiplier = new Map<MousaRecordingLanguage, number>();
  for (const stat of languageStats) {
    if (stat.language === 'unknown' || stat.listened < 3) continue;
    const smoothedRate = (stat.hearted + 1) / (stat.listened + 4);
    const skipPenalty = stat.skipped > 0 ? Math.min(0.20, (stat.skipped / (stat.listened + 4)) * 0.25) : 0;
    langMultiplier.set(stat.language, Math.max(0.85, Math.min(1.15, 0.90 + smoothedRate * 0.40 - skipPenalty)));
  }

  const recentArtistBoost = new Map<string, number>();
  for (const act of recentActivity) {
    const key = primaryArtistKey(act.artists);
    recentArtistBoost.set(key, (recentArtistBoost.get(key) ?? 0) + act.replays * 2 + act.effectiveListens);
  }

  const fastSkips = new Map<string, number>();
  for (const [key, n] of granularFeedback?.genreFastSkips ?? []) {
    const name = canonicalGenre(key);
    fastSkips.set(name, (fastSkips.get(name) ?? 0) + n);
  }

  // --- 多通道 RRF 融合 + 有界个人属性拟合（[0.85..1.15]） + 反水歌质量先验 + 本地优先加权 ---
  const channelWeights: Partial<Record<MousaDaily35RecallChannel, number>> = {
    'netease-daily': 1.62,
    'netease-simi-song': 1.56,
    'user-playlist-cooccurrence': 1.52,
    'audio-neighbor': 1.50,
    'netease-artist-top': 1.40,
    'netease-simi-artist': 1.34,
    'personal-return': 1.32,
    'personal-co-listen': 1.32,
    'album-label-sibling': 1.10,
    'recent-activity': 1.10,
    'acoustic-genre': 1.04,
    'local-library-meta': 0.92,
    'bridge-exploration': 0.88,
    'personal-attribute': 0.55,
    'local-deep-cut': 0.58,
    exploration: 0.65,
  };

  const preRanked: Array<{ draft: CandidateDraft; score: number; trueTier: MousaDaily35SlotTier }> = [];
  for (const draft of candidates.values()) {
    let rrf = 0;
    for (const [channel, rank] of draft.channelRanks.entries()) {
      const w = channelWeights[channel] ?? 0;
      if (w <= 0) continue;
      rrf += w / (policy.rrfK + rank + 1);
    }

    const artistKey = primaryArtistKey(draft.recording.artists);
    const recentBoost = Math.min(0.012, (recentArtistBoost.get(artistKey) ?? 0) * 0.002);
    const langBoost = langMultiplier.get(draft.recording.language) ?? 1.0;

    // 个人声音属性拟合乘子（严格限制在 [0.85..1.15]，metadata_only 返回 1.0 不造假）
    const attrFit = scoreCandidateAttributeFit(
      draft.dsp,
      draft.recording.vocalType,
      personalTaste.attributePreferences,
      { min: policy.attributeMultiplierMin, max: policy.attributeMultiplierMax },
    );
    draft.attributeMatchedLabels = attrFit.matchedLabels;
    for (const lbl of attrFit.matchedLabels) draft.evidenceTags.add(lbl);

    // 语义标签重合加权（CLAP 29.2 万语义标签与红心高频语义契合时温和加分）
    let semanticBonus = 1.0;
    if (topUserSemanticTags.size > 0) {
      let overlap = 0;
      for (const t of draft.recording.moodTags ?? []) {
        if (topUserSemanticTags.has(t)) overlap += 1;
      }
      if (overlap >= 2) semanticBonus = 1.10;
      else if (overlap === 1) semanticBonus = 1.05;
    }

    // 反水歌 / 代表作 / 本地无损优先质量先验（重温红心保持原分，不误伤用户主动收藏的纯音乐/短曲）
    const hasLocalLosslessMatch = Boolean(
      draft.preferredSource?.sourceKind === 'local'
      || draft.recording.sources.some(s => s.sourceKind === 'local' && s.playable && !s.isCueSegment),
    );
    const isCloudOriginated = draft.channels.has('netease-daily')
      || draft.channels.has('netease-simi-song')
      || draft.channels.has('netease-simi-artist')
      || draft.channels.has('netease-artist-top')
      || draft.channels.has('user-playlist-cooccurrence');
    const qualityPrior = draft.returning
      ? (hasLocalLosslessMatch ? 1.12 : 1.0)
      : scoreTrackQualityPrior(draft.recording, {
          ...(options.cloudTaste?.representativeWorkKeys ? { representativeWorkKeys: options.cloudTaste.representativeWorkKeys } : {}),
          ...(options.cloudTaste?.playlistCoWorkKeys ? { playlistCoWorkKeys: options.cloudTaste.playlistCoWorkKeys } : {}),
          userVocalPreferenceShare,
          hasLocalLosslessMatch: isCloudOriginated && hasLocalLosslessMatch,
        });

    // 细粒度负反馈：仅对明确 <15s 秒切惩罚；单次快切只影响该曲，流派需 ≥3 首证据才温和降权
    let skipPenaltyFactor = 1.0;
    if (granularFeedback) {
      if (granularFeedback.recordingFastSkips.has(draft.recordingId)) {
        skipPenaltyFactor *= 0.55;
      }
      const aSkips = granularFeedback.artistFastSkips.get(artistKey) ?? 0;
      if (aSkips >= 2) {
        skipPenaltyFactor *= Math.max(0.78, 1 - (aSkips - 1) * 0.06);
      }
      const gSkips = draft.recording.primaryGenre
        ? (fastSkips.get(canonicalGenre(draft.recording.primaryGenre)) ?? 0)
        : 0;
      if (gSkips >= 3) {
        skipPenaltyFactor *= Math.max(0.85, 1 - (gSkips - 2) * 0.04);
      }
    }

    const cooldownFactor = cooldownIds.has(draft.recordingId) ? 0.25 : 1.0;
    const tieBreak = (deterministicHash(`${options.recommendationDate}${seedSuffix}:${draft.recordingId}`) % 1000) * 1e-7;

    const finalScore =
      (rrf + recentBoost + (draft.returning?.score ?? 0) * 0.005)
      * langBoost
      * attrFit.multiplier
      * semanticBonus
      * qualityPrior
      * skipPenaltyFactor
      * cooldownFactor
      + tieBreak;
    draft.rawAffinity = finalScore;

    // 真实分组判定：由证据与兴趣距离决定，绝不因补足槽位反向改标
    const isUnknownArtist = !seedArtistKeys.has(artistKey);
    let trueTier: MousaDaily35SlotTier;
    if (draft.returning) {
      trueTier = 'core';
    } else if (isColdStart) {
      trueTier = 'explore';
    } else if (
      draft.channels.has('bridge-exploration')
      || (draft.isExplorationCandidate && isUnknownArtist && !draft.channels.has('personal-co-listen') && (draft.acousticSimilarity ?? 0) < policy.coreAcousticMinSim)
      || (draft.channels.has('local-deep-cut') && isUnknownArtist && draft.channels.size === 1)
    ) {
      trueTier = 'explore';
    } else if (
      draft.isAdjacentCandidate
      || draft.channels.has('album-label-sibling')
      || (isUnknownArtist && (draft.channels.has('acoustic-genre') || draft.channels.has('personal-attribute')))
    ) {
      trueTier = 'adjacent';
    } else {
      trueTier = 'core';
    }

    preRanked.push({ draft, score: finalScore, trueTier });
  }

  preRanked.sort((a, b) => b.score - a.score);
  // 曲库足够时，两端共用直放录音。不把整轨重温换成同名的另一个版本。
  // 仅有整轨或候选较少的曲库仍保留原来的 Mac 分段与手机替补能力。
  const crossDevice = allowDesktopCue ? preRanked.filter(({draft}) => draft.preferredSource
    ? !draft.preferredSource.isCueSegment
    : isPlayableForTarget(draft.recording, 'mobile', false)) : preRanked;
  const plenty = crossDevice !== preRanked && new Set(crossDevice
    .filter(({draft}) => !draft.returning && !cooldownIds.has(draft.recordingId))
    .map(({draft}) => computeFoldedWorkKey(draft.recording.title, draft.recording.artists))).size >= policy.targetCount;
  const topForRerank = (plenty ? crossDevice : preRanked).slice(0, policy.maxRankCandidates);
  const stamps = new Map<string, RadarStamp>();

  // 为精排池读取真实 512 维 CLAP 向量（供 MMR 计算真实曲目间声学冗余）
  const candidateEmbeddings = audioIndex?.getEmbeddingsByRecordingIds && topForRerank.length > 0
    ? await audioIndex.getEmbeddingsByRecordingIds(topForRerank.map(x => x.draft.recordingId)).catch(() => new Map<string, Float32Array>())
    : new Map<string, Float32Array>();

  const rerankInputs: Array<RerankCandidateItem<CandidateDraft>> = topForRerank.map(entry => {
    const rec = entry.draft.recording;
    const heard = heardMap.get(rec.recordingId);
    const familiarity: MousaFamiliarity = entry.draft.returning?.kind === 'heart_return' ? 'hearted' : !heard
      ? 'unheard_in_mousa'
      : nowMs - heard.lastHeardAt >= LONG_UNHEARD_MS
        ? 'long_unheard'
        : 'heard_unhearted';
    const emb = candidateEmbeddings.get(rec.recordingId);
    const source = entry.draft.preferredSource ?? rec.sources.find(src =>
      src.playable && (src.sourceKind === 'local' || src.sourceKind === 'netease')
      && (!src.isCueSegment || (!plenty && allowDesktopCue && src.parentTrackId))
      && (src.sourceKind !== 'local' || !localCatalog?.hasTrackId ||
        localCatalog.hasTrackId(src.parentTrackId ?? src.trackId ?? src.sourceEntityId)));
    const radarKind = entry.draft.returning?.kind ?? discoveryKind(entry.trueTier,
      !heard && seedArtistKeys.has(primaryArtistKey(rec.artists)) && !entry.draft.channels.has('audio-neighbor'));
    const album = source && rec.sources.length > 1 ? store.albumForSource(rec.recordingId, source) : rec.album;
    const sameAlbum = source?.sourceKind === 'local' && !source.isCueSegment && !entry.draft.returning && album
      ? rec.sources.find(alt => alt.sourceKind === 'netease' && alt.playable && !alt.editionLabel
        && !alt.isCueSegment && store.albumForSource(rec.recordingId, alt) === album
        && (!source.editionLabel || /^本地 (?:原文件|[a-z0-9]+)$/iu.test(source.editionLabel))) : undefined;
    stamps.set(rec.recordingId, {radarKind, familiarity, analysisState:entry.draft.analysisState,
      ...(sameAlbum ? {sameAlbumSource: sourceKey(sameAlbum)} : {}),
      ...(source ? {sourceKey: sourceKey(source)} : {}),
      ...(album ? {album} : {})});
    return {
      item: entry.draft,
      recordingId: rec.recordingId,
      workKey: computeFoldedWorkKey(rec.title, rec.artists),
      artistKey: primaryArtistKey(rec.artists),
      ...(album ? { albumKey: album.trim().toLocaleLowerCase() } : {}),
      ...(rec.primaryGenre ? { genreKey: canonicalGenre(rec.primaryGenre) } : {}),
      ...(entry.draft.clusterId ? { clusterId: entry.draft.clusterId } : {}),
      trueTier: entry.trueTier,
      radarKind,
      familiarity,
      score: entry.score,
      inCooldown: cooldownIds.has(rec.recordingId),
      directLocal: source?.sourceKind === 'local' && !source.isCueSegment,
      ...(emb ? { embedding: emb } : {}),
      ...(entry.draft.dsp ? { dsp: entry.draft.dsp } : {}),
    };
  });

  const rotationOffset = (dayOfYear(options.recommendationDate) + (options.refreshRevision ?? 0)) % 3;
  // 若红心库丰厚（>=100 首）但 Mousa 内尚未积累回听/老歌重逢历史（repeat + rediscovery 均为 0），
  // 将 3 席未用掉的熟悉配额回补给 heart_return（总熟悉托底 7 首），大幅提升老用户听感安全感。
  const effectiveTargets = { ...targets };
  if (trackHeartSeeds.length >= 100 && totals.repeat === 0 && totals.rediscovery === 0 && totals.heart_return >= 7) {
    effectiveTargets.heart_return = Math.min(8, targets.heart_return + 3);
    effectiveTargets.match = Math.max(6, targets.match - 1);
    effectiveTargets.adjacent = Math.max(4, targets.adjacent - 1);
    effectiveTargets.explore = Math.max(3, targets.explore - 1);
  }
  const effectivePolicy: Daily35PolicyConfig = isColdStart
    ? { ...policy, maxPerPrimaryArtist: 1, maxPerAlbum: 1 }
    : policy;
  const reranked = selectDaily35WithMMR({
    candidates: rerankInputs,
    policy: { ...effectivePolicy, targetExplore: effectiveTargets.explore,
      targetAdjacent: policy.targetAdjacent + policy.targetExplore - effectiveTargets.explore,
      targetUnheardMin: policy.targetCount - effectiveTargets.heart_return - effectiveTargets.repeat - effectiveTargets.rediscovery },
    targets: effectiveTargets,
    rotationOffset,
  });

  const reason = (draft: CandidateDraft, tier: MousaDaily35SlotTier) => {
    const stamp = stamps.get(draft.recordingId)!;
    if (draft.returning) return draft.returning.reason;
    if (stamp.radarKind === 'artist_deep') {
      return `你关注过${draft.recording.artists[0] ?? '这位艺人'}的作品，这首在 Mousa 还没有有效收听记录。`.slice(0,512);
    }
    if (stamp.familiarity !== 'unheard_in_mousa') {
      return '从你在 Mousa 听过的曲目中，再选一首符合个人口味的作品。';
    }
    return buildReasonText(draft,tier,isColdStart).slice(0,512);
  };
  const usedIds = new Set(reranked.ordered.map(o => o.item.recordingId));
  const items: PlannedDaily35Slot[] = reranked.ordered.map((entry, idx) => ({
    slotIndex: idx,
    recordingId: entry.item.recordingId,
    slotTier: entry.tier,
    ...(entry.item.seedRecordingId ? { seedRecordingId: entry.item.seedRecordingId } : {}),
    ...(entry.item.seedTitle ? { seedTitle: entry.item.seedTitle } : {}),
    recallChannels: [...entry.item.channels],
    reasonText: reason(entry.item, entry.tier),
    radar: stamps.get(entry.item.recordingId)!,
    evidenceTags: [...entry.item.evidenceTags].slice(0, 6),
    familiarity: entry.familiarity,
    analysisState: entry.item.analysisState,
  }));

  // 备用池优先放全端可直放（非 CUE）曲目，保留真实分组标签
  const usedWorks = new Set(reranked.ordered.map(o => computeFoldedWorkKey(o.item.recording.title, o.item.recording.artists)));
  const remaining = topForRerank.filter(e => !usedIds.has(e.draft.recordingId) && !e.draft.returning
    && !usedWorks.has(computeFoldedWorkKey(e.draft.recording.title, e.draft.recording.artists)));
  const universalBackups = remaining.filter(e => isPlayableForTarget(e.draft.recording, 'mobile', false));
  const cueOnlyBackups = remaining.filter(e => !isPlayableForTarget(e.draft.recording, 'mobile', false));
  const backupPool: BackupCandidateRecord[] = [];
  for (const entry of [...universalBackups, ...cueOnlyBackups]) {
    backupPool.push({
      recordingId: entry.draft.recordingId,
      slotTier: entry.trueTier,
      ...(entry.draft.seedRecordingId ? { seedRecordingId: entry.draft.seedRecordingId } : {}),
      ...(entry.draft.seedTitle ? { seedTitle: entry.draft.seedTitle } : {}),
      recallChannels: [...entry.draft.channels],
      reasonText: reason(entry.draft, entry.trueTier),
      radar: stamps.get(entry.draft.recordingId)!,
      evidenceTags: [...entry.draft.evidenceTags].slice(0, 6),
      score: entry.score,
    });
    if (backupPool.length >= 80) break;
  }

  return {
    items,
    backupPool,
    ...(audioIndex?.indexVersion ? { indexVersion: audioIndex.indexVersion } : {}),
    policyVersion: policy.policyVersion,
    degradationReasons: reranked.degradationReasons,
  };
}
