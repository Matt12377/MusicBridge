import type { LocalAlbumSummary } from '@music-bridge/contracts';

/**
 * 作品级多版本折叠（L1 Work → L2 Release/Edition）共享纯模块（Node / 浏览器双端同构，无 node:* 依赖）：
 * 供 Mac 桌面专辑墙/艺人页、iOS 照片墙/专辑网格与治理批量引擎共用，确保双端折叠结果 100% 一致。
 */

const EDITION_BRACKET_RE = /[\[(（【][^\]\)）】]*(?:版|首版|再版|复刻|引进|港版|台版|日版|美版|欧版|德版|韩版|英版|新马|新加坡|内地|台湾|香港|日本|西德|德国|法国|美国|韩国|英国|SACD|DSD|LP|黑胶|24[-/·]?(?:48|88\.?2|96|176\.?4|192)|16[-/·]?44|母带|母盘|直刻|HQCD|UHQCD|XRCD\d*|K2HD|LPCD\d*|SHM-?CD|Blu-?spec|AQCD|Remaster(?:ed)?|Deluxe|Expanded|Special|Anniversary|Edition|Bonus|WAV|FLAC|APE|DFF|DSF|AIFF|ALAC|Hi-?Res|MORA|HDTracks|MFSL|DCC|Analogue|珍藏|限量|编号|金碟|胶圈|银圈|透明圈|东芝|三洋|天龙|索尼|宝丽金|滚石|飞碟|华纳|新艺宝|百代|环球|华星|福茂|上华|海蝶|杰威尔|EMI|SONY|BMG|T113|1A1|1MM1|\d+\s*CD|CD\s*\d+|Disc\s*\d+|DSD\d*|24K|黑胶版)[^\]\)）】]*[\])）】]/giu;
const TRAILING_FORMAT_RE = /(?:\s+(?:SACD|DSD\d*|K2HD|LPCD\d*|XRCD\d*|SHM-?SACD|SHM-?CD|U?HQCD|Blu-?spec(?:\s*CD\d*)?|AQCD|WAV|FLAC|APE|DSF|DFF|Hi-?Res|24[-/·]?(?:48|88\.?2|96|176\.?4|192)|24bit|16bit|Remaster(?:ed)?|Deluxe(?:\s+Edition)?|Expanded(?:\s+Edition)?|Special(?:\s+Edition)?|24K\s*(?:Gold|金碟)|日本版|香港版|台湾版|内地版|引进版|复刻版|限量版|珍藏版|首版|再版|黑胶版|母带版|原抓|无损|\d+\s*CD))+$/giu;
const LEADING_YEAR_RE = /^\s*(?:19[5-9]\d|20[0-2]\d)(?:[.\-/]\d{1,2}(?:[.\-/]\d{1,2})?)?\s*[-–—._\s]+/u;
const GENERIC_NON_FOLDABLE_RE = /^(?:greatest\s*hits?|best\s*of|the\s*best|the\s*essential|anthology|collection|singles?|live|unplugged|concert|精[选選]集?|金曲精[选選]?|新歌\+精[选選]|演唱[会會]|散落音频|根目录待处理记录|来源目录|untitled|unknown|album)$/iu;
const YEAR_CONCERT_RE = /(?:19[5-9]\d|20[0-2]\d).*?(?:演唱[会會]|live|concert|tour)|(?:演唱[会會]|live|concert|tour).*?(?:19[5-9]\d|20[0-2]\d)/iu;

const TRAD_TO_SIMP: ReadonlyArray<[RegExp, string]> = [
  [/紀錄/gu, '记录'], [/記錄/gu, '记录'], [/精選/gu, '精选'], [/選輯/gu, '选集'], [/选辑/gu, '选集'],
  [/專輯/gu, '专辑'], [/演唱會/gu, '演唱会'], [/音樂/gu, '音乐'], [/樂/gu, '乐'], [/愛/gu, '爱'],
  [/夢/gu, '梦'], [/風/gu, '风'], [/雲/gu, '云'], [/歲/gu, '岁'], [/舊/gu, '旧'], [/這/gu, '这'],
  [/說/gu, '说'], [/為/gu, '为'], [/與/gu, '与'], [/對/gu, '对'], [/無/gu, '无'], [/來/gu, '来'],
  [/時/gu, '时'], [/間/gu, '间'], [/開/gu, '开'], [/關/gu, '关'], [/門/gu, '门'], [/見/gu, '见'],
  [/聽/gu, '听'], [/歌/gu, '歌'], [/聲/gu, '声'], [/情/gu, '情'], [/傷/gu, '伤'], [/淚/gu, '泪'],
  [/點/gu, '点'], [/頭/gu, '头'], [/過/gu, '过'], [/還/gu, '还'], [/國/gu, '国'], [/語/gu, '语'],
  [/粵/gu, '粤'], [/華/gu, '华'], [/張/gu, '张'], [/學/gu, '学'], [/陳/gu, '陈'], [/劉/gu, '刘'],
  [/黃/gu, '黄'], [/楊/gu, '杨'], [/鄧/gu, '邓'], [/鄭/gu, '郑'], [/謝/gu, '谢'], [/許/gu, '许'],
  [/譚/gu, '谭'], [/葉/gu, '叶'], [/羅/gu, '罗'], [/鐘/gu, '钟'], [/鍾/gu, '钟'], [/蘇/gu, '苏'],
  [/蕭/gu, '萧'], [/盧/gu, '卢'], [/鄺/gu, '邝'], [/鳳/gu, '凤'], [/龍/gu, '龙'], [/齊/gu, '齐'],
  [/脈/gu, '脉'], [/選/gu, '选'], [/專/gu, '专'], [/輯/gu, '辑'], [/紀/gu, '纪'], [/雙/gu, '双'],
];

function foldZh(input: string): string {
  let out = input.normalize('NFKC');
  for (const [re, rep] of TRAD_TO_SIMP) out = out.replace(re, rep);
  return out;
}

export function extractPureAlbumTitle(rawTitle: string, primaryArtist?: string): string {
  let text = rawTitle.trim();
  if (!text) return '';
  // EAC 目录名模式 `艺人.-.[专辑名](年份)[WAV]`
  const eac = /^.+?\s*\.\s*-\s*\.\s*\[([^\]]{1,96})\]/u.exec(text);
  if (eac) text = eac[1]!.trim();
  text = text.replace(/[《》〈〉「」『』]/gu, ' ');
  // 保留年份演唱会的核心年份以免把不同年份演唱会（如 1987 演唱会 vs 1989 演唱会）误折成一张
  const keepConcertYear = YEAR_CONCERT_RE.test(text);
  if (!keepConcertYear) {
    text = text.replace(LEADING_YEAR_RE, '');
  }
  if (primaryArtist) {
    const escaped = primaryArtist.trim().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (escaped.length >= 2) {
      text = text.replace(new RegExp(`^${escaped}\\s*[-–—._·:：\\s]+`, 'iu'), '');
    }
  }
  let prev = '';
  for (let i = 0; i < 4 && text !== prev; i++) {
    prev = text;
    text = text.replace(EDITION_BRACKET_RE, ' ').replace(TRAILING_FORMAT_RE, '').trim();
  }
  if (!keepConcertYear) {
    text = text.replace(/\s*\((?:19[5-9]\d|20[0-2]\d)\)\s*$/u, '').trim();
  }
  text = text.replace(/\s+/gu, ' ').replace(/^[-–—._·:：\s]+|[-–—._·:：\s]+$/gu, '');
  return text || rawTitle.trim();
}

export function normalizeWorkToken(text: string): string {
  return foldZh(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 计算专辑所属作品的稳定 workKey；无法安全归并的泛化/无艺人标题返回 null（独立展示不误折）。 */
export function computeAlbumWorkKey(
  album: Pick<LocalAlbumSummary, 'title' | 'artists' | 'year' | 'id' | 'rootId'>,
  canonicalizeArtist?: (name: string) => string,
): { workKey: string; pureTitle: string; canonicalArtist: string } | null {
  const rawArtist = album.artists[0]?.trim() ?? '';
  if (!rawArtist || rawArtist === '多位艺人' || /^various(?:\s+artists)?$/iu.test(rawArtist) || rawArtist === '群星') {
    return null;
  }
  const canonicalArtist = (canonicalizeArtist ? canonicalizeArtist(rawArtist) : rawArtist).trim();
  const pureTitle = extractPureAlbumTitle(album.title, canonicalArtist);
  if (!pureTitle || GENERIC_NON_FOLDABLE_RE.test(pureTitle)) return null;
  const artistTok = normalizeWorkToken(canonicalArtist);
  const titleTok = normalizeWorkToken(pureTitle);
  if (artistTok.length < 1 || titleTok.length < 2) return null;
  return {
    workKey: `${artistTok}::${titleTok}`,
    pureTitle,
    canonicalArtist,
  };
}

export function workIdFromKey(workKey: string): string {
  // 纯 JS 双 32-bit FNV-1a 确定性哈希（64-bit hex），Node 与 Electron Renderer 100% 同构且零依赖。
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < workKey.length; i++) {
    const ch = workKey.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (ch ^ (i & 0xff));
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const p2 = (h2 >>> 0).toString(16).padStart(8, '0');
  const p3 = ((h1 ^ Math.imul(h2, 0xc2b2ae35)) >>> 0).toString(16).padStart(8, '0');
  return `work-${p1}${p2}${p3}`;
}

/** 音质与收藏优先级评分（遵守用户拍板：高规格 DSD/Hi-Res > 同规格无压缩 WAV > 其它无损 > 有损；分轨永远高于整轨备份）。 */
export function scoreAlbumEditionPriority(
  album: LocalAlbumSummary,
  isPinnedPrimary: boolean,
): number {
  let score = 0;
  if (isPinnedPrimary) score += 100_000;
  // 已分轨整轨备份永远排在可播分轨之后
  if (album.masterKind === 'whole-disc-split') score -= 50_000;
  else if (album.masterKind === 'whole-disc-unsplit' || album.statuses.includes('cue-unsplit')) score -= 5_000;
  else score += 5_000;

  if (album.trackCount === 0) score -= 40_000;

  const formats = new Set(album.audioFormats ?? []);
  if (formats.has('dsd')) score += 900;
  else if (formats.has('hires')) score += 800;
  else if (formats.has('wav')) score += 650;
  else if (formats.has('aiff')) score += 620;
  else if (formats.has('flac')) score += 600;
  else if (formats.has('alac')) score += 560;
  else if (formats.has('ape')) score += 520;
  else if (formats.has('wv')) score += 500;
  else if (formats.has('lossy')) score += 100;

  if (album.masterKind === 'studio-master') score += 180;
  const label = `${album.versionLabel ?? ''} ${album.title}`;
  if (/(?:头版|首版|1A1|1MM1|T113|西德银圈|日本东芝|日本天龙|母盘直刻|黑胶)/iu.test(label)) score += 90;
  if (album.artworkState === 'available' || album.artworkAvailable) score += 120;
  score += Math.min(album.trackCount, 60);
  return score;
}

export interface FoldedAlbumEditionRef {
  id: string;
  rootId: string;
  title: string;
  versionLabel: string | null;
  year: string | null;
  trackCount: number;
  audioFormats: readonly string[];
  masterKind?: LocalAlbumSummary['masterKind'];
  artworkAvailable: boolean;
  isPrimary: boolean;
  isWholeDiscBackup: boolean;
}

export interface FoldedAlbumWork<T extends LocalAlbumSummary = LocalAlbumSummary> {
  workId: string;
  workKey: string | null;
  primary: T;
  /** 独立可播发行版数（不含 whole-disc-split 整轨备份）。 */
  editionCount: number;
  /** 同作品收纳的已分轨整轨备份数。 */
  wholeDiscBackupCount: number;
  /** 全部发行版（按优先级降序，含整轨备份排在末尾）。 */
  editions: readonly FoldedAlbumEditionRef[];
}

export interface FoldAlbumsOptions {
  /** 是否保留 whole-disc-split 整轨备份作为独立墙面卡片（默认 false，收纳至对应作品抽屉）。 */
  includeWholeDiscBackups?: boolean;
  /** 是否保留 0 曲目占位空专辑（默认 false）。 */
  includeEmptyAlbums?: boolean;
  /** 是否按作品折叠多版本（默认 true）。 */
  foldMultiEditions?: boolean;
  canonicalizeArtist?: (name: string) => string;
  /** 判定某张专辑是否为人工锁定首选版（复用 album_primary_edition / governance_album_works）。 */
  isPinnedPrimary?: (album: LocalAlbumSummary) => boolean;
}

export interface FoldAlbumsResult<T extends LocalAlbumSummary = LocalAlbumSummary> {
  works: readonly FoldedAlbumWork<T>[];
  /** 按 `${rootId}\0${albumId}` 索引所属作品（供专辑详情页瞬间取出同作品全部其他版本与整轨备份）。 */
  workByAlbumKey: ReadonlyMap<string, FoldedAlbumWork<T>>;
  stats: {
    inputCount: number;
    outputCount: number;
    hiddenEmptyCount: number;
    foldedWholeDiscBackupCount: number;
    foldedMultiEditionCards: number;
    multiEditionWorkCount: number;
  };
}

export function foldAlbumsIntoWorks<T extends LocalAlbumSummary>(
  albums: readonly T[],
  options: FoldAlbumsOptions = {},
): FoldAlbumsResult<T> {
  const includeWholeDiscBackups = options.includeWholeDiscBackups === true;
  const includeEmptyAlbums = options.includeEmptyAlbums === true;
  const foldMultiEditions = options.foldMultiEditions !== false;

  const grouped = new Map<string, { workKey: string | null; items: T[] }>();
  const orderedKeys: string[] = [];
  let hiddenEmptyCount = 0;

  for (const album of albums) {
    if (!includeEmptyAlbums && album.trackCount === 0) {
      hiddenEmptyCount++;
      continue;
    }
    const wk = foldMultiEditions ? computeAlbumWorkKey(album, options.canonicalizeArtist) : null;
    const mapKey = wk ? `w:${wk.workKey}` : `s:${album.rootId}\0${album.id}`;
    let bucket = grouped.get(mapKey);
    if (!bucket) {
      bucket = { workKey: wk?.workKey ?? null, items: [] };
      grouped.set(mapKey, bucket);
      orderedKeys.push(mapKey);
    }
    bucket.items.push(album);
  }

  const works: FoldedAlbumWork<T>[] = [];
  const workByAlbumKey = new Map<string, FoldedAlbumWork<T>>();
  let foldedWholeDiscBackupCount = 0;
  let foldedMultiEditionCards = 0;
  let multiEditionWorkCount = 0;

  for (const key of orderedKeys) {
    const bucket = grouped.get(key)!;
    const allWholeDiscBackups = bucket.items.every(a => a.masterKind === 'whole-disc-split');
    if (allWholeDiscBackups && !includeWholeDiscBackups) {
      // 孤立整轨备份（例如原目录命名含 1986- 前缀且无艺人标签的 whole-disc-split），默认不占主专辑墙
      foldedWholeDiscBackupCount += bucket.items.length;
      continue;
    }

    const sorted = [...bucket.items].sort((a, b) => {
      const pa = options.isPinnedPrimary?.(a) === true;
      const pb = options.isPinnedPrimary?.(b) === true;
      const diff = scoreAlbumEditionPriority(b, pb) - scoreAlbumEditionPriority(a, pa);
      if (diff !== 0) return diff;
      return a.title.localeCompare(b.title, 'zh', { numeric: true }) || a.id.localeCompare(b.id);
    });

    const primary = sorted[0]!;
    const playableEditions = sorted.filter(a => a.masterKind !== 'whole-disc-split');
    const backupEditions = sorted.filter(a => a.masterKind === 'whole-disc-split');
    if (!includeWholeDiscBackups) {
      foldedWholeDiscBackupCount += backupEditions.length;
    }
    const visibleEditionCount = Math.max(1, playableEditions.length);
    if (visibleEditionCount >= 2) {
      multiEditionWorkCount++;
      foldedMultiEditionCards += (visibleEditionCount - 1);
    }

    const editions: FoldedAlbumEditionRef[] = sorted.map((a, idx) => ({
      id: a.id,
      rootId: a.rootId,
      title: a.title,
      versionLabel: a.versionLabel,
      year: a.year,
      trackCount: a.trackCount,
      audioFormats: a.audioFormats ?? [],
      ...(a.masterKind ? { masterKind: a.masterKind } : {}),
      artworkAvailable: a.artworkAvailable || a.artworkState === 'available',
      isPrimary: idx === 0,
      isWholeDiscBackup: a.masterKind === 'whole-disc-split',
    }));

    const work: FoldedAlbumWork<T> = {
      workId: bucket.workKey ? workIdFromKey(bucket.workKey) : primary.id,
      workKey: bucket.workKey,
      primary,
      editionCount: visibleEditionCount,
      wholeDiscBackupCount: backupEditions.length,
      editions,
    };
    works.push(work);
    for (const a of sorted) {
      workByAlbumKey.set(`${a.rootId}\0${a.id}`, work);
    }
  }

  return {
    works,
    workByAlbumKey,
    stats: {
      inputCount: albums.length,
      outputCount: works.length,
      hiddenEmptyCount,
      foldedWholeDiscBackupCount,
      foldedMultiEditionCards,
      multiEditionWorkCount,
    },
  };
}
