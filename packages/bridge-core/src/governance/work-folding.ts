import type { LocalAlbumSummary } from '@music-bridge/contracts';

/**
 * 作品级多版本折叠（L1 Work → L2 Release/Edition）共享纯模块（Node / 浏览器双端同构，无 node:* 依赖）：
 * 供 Mac 桌面专辑墙/艺人页、iOS 照片墙/专辑网格与治理批量引擎共用，确保双端折叠结果 100% 一致。
 */

const EDITION_BRACKET_RE = /[\[(（【][^\]\)）】]*(?:版|首版|再版|复刻|引进|港版|台版|日版|美版|欧版|德版|韩版|英版|新马|新加坡|内地|台湾|香港|日本|西德|德国|法国|美国|韩国|英国|SACD|DSD|LP|黑胶|24[-/·]?(?:48|88\.?2|96|176\.?4|192)|16[-/·]?44|母带|母盘|直刻|HQCD|UHQCD|XRCD\d*|K2HD|LPCD\d*|SHM-?CD|Blu-?spec|AQCD|Remaster(?:ed)?|\bMaster(?:ed|ing)?\b(?!\s+of\b)|Deluxe|Expanded|Special|Anniversary|Edition|Bonus|WAV|FLAC|APE|DFF|DSF|AIFF|ALAC|Hi-?Res|MORA|HDTracks|MFSL|DCC|Analogue|珍藏|限量|编号|金碟|胶圈|银圈|透明圈|东芝|三洋|天龙|索尼|宝丽金|滚石|飞碟|华纳|新艺宝|百代|环球|华星|福茂|上华|海蝶|杰威尔|EMI|SONY|BMG|T113|1A1|1MM1|\d+\s*CD|CD\s*\d+|Disc\s*\d+|DSD\d*|24K|黑胶版|Explicit|Clean|Version|Ver\.?|Single|Int'?l|International|Standard|Platinum|MC\d+|Exclusive|iTunes|U\.?S\.?|U\.?K\.?|Japanese|Import|Mono|Stereo|feat\.?|ft\.?)[^\]\)）】]*[\])）】]/giu;
const TRAILING_FORMAT_RE = /(?:\s+(?:SACD|DSD\d*|K2HD|LPCD\d*|XRCD\d*|SHM-?SACD|SHM-?CD|U?HQCD|Blu-?spec(?:\s*CD\d*)?|AQCD|WAV|FLAC|APE|DSF|DFF|Hi-?Res|24[-/·]?(?:48|88\.?2|96|176\.?4|192)|24bit|16bit|Remaster(?:ed)?|Deluxe(?:\s+Edition)?|Expanded(?:\s+Edition)?|Special(?:\s+Edition)?|24K\s*(?:Gold|金碟)|日本版|香港版|台湾版|内地版|引进版|复刻版|限量版|珍藏版|首版|再版|黑胶版|母带版|原抓|无损|\d+\s*CD)|\s*[-–—]\s*Single)+$/giu;
const TRAILING_ZH_TRANSLATION_RE = /\s*[(（][^()（）]*[\u4e00-\u9fff]{2,}[^()（）]*[)）]\s*$/u;
const LEADING_YEAR_RE = /^\s*(?:19[5-9]\d|20[0-2]\d)(?:[.\-/]\d{1,2}(?:[.\-/]\d{1,2})?)?\s*[-–—._\s]+/u;
const GENERIC_NON_FOLDABLE_RE = /^(?:greatest\s*hits?|best\s*of|the\s*best|the\s*essential|anthology|collection|singles?|live|unplugged|concert|精[选選]集?|金曲精[选選]?|新歌\+精[选選]|演唱[会會]|散落音频|根目录待处理记录|来源目录|untitled|unknown|album)$/iu;
const YEAR_CONCERT_RE = /(?:19[5-9]\d|20[0-2]\d).*?(?:演唱[会會]|live|concert|tour)|(?:演唱[会會]|live|concert|tour).*?(?:19[5-9]\d|20[0-2]\d)/iu;
const COMPOUND_ARTIST_SEP_RE = /[、;；,&＆/]|(?:\s+(?:feat\.?|ft\.?|with)\s+)/iu;
const PROTECTED_BAND_KEYS = new Set(['小娟山谷里的居民']);
const BUILTIN_WORK_ARTIST_ALIASES: Readonly<Record<string, string>> = {
  beatles: 'The Beatles',
  thebeatles披头士: 'The Beatles',
  tayloswift: 'Taylor Swift',
  mariah: 'Mariah Carey',
};

const TRAD_TO_SIMP_CHAR: ReadonlyMap<string, string> = new Map<string, string>([
  ['紀', '纪'], ['錄', '录'], ['選', '选'], ['專', '专'], ['輯', '辑'], ['會', '会'], ['樂', '乐'],
  ['愛', '爱'], ['夢', '梦'], ['風', '风'], ['雲', '云'], ['歲', '岁'], ['舊', '旧'], ['這', '这'],
  ['說', '说'], ['為', '为'], ['與', '与'], ['對', '对'], ['無', '无'], ['來', '来'], ['時', '时'],
  ['間', '间'], ['開', '开'], ['關', '关'], ['門', '门'], ['見', '见'], ['聽', '听'], ['聲', '声'],
  ['傷', '伤'], ['淚', '泪'], ['點', '点'], ['頭', '头'], ['過', '过'], ['還', '还'], ['國', '国'],
  ['語', '语'], ['粵', '粤'], ['華', '华'], ['張', '张'], ['學', '学'], ['陳', '陈'], ['劉', '刘'],
  ['黃', '黄'], ['楊', '杨'], ['鄧', '邓'], ['鄭', '郑'], ['謝', '谢'], ['許', '许'], ['譚', '谭'],
  ['葉', '叶'], ['羅', '罗'], ['鐘', '钟'], ['鍾', '钟'], ['蘇', '苏'], ['蕭', '萧'], ['盧', '卢'],
  ['鄺', '邝'], ['鳳', '凤'], ['龍', '龙'], ['齊', '齐'], ['脈', '脉'], ['雙', '双'], ['綺', '绮'],
  ['貞', '贞'], ['隊', '队'],
]);
const SELECT_COMPILATION_RE = /[選选][輯辑]/gu;

function foldZh(input: string): string {
  let out = input.normalize('NFKC');
  if (out.includes('輯') || out.includes('辑')) {
    out = out.replace(SELECT_COMPILATION_RE, '选集');
  }
  let changed = false;
  let rebuilt = '';
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]!;
    const mapped = TRAD_TO_SIMP_CHAR.get(ch);
    if (mapped !== undefined) {
      if (!changed) {
        rebuilt = out.slice(0, i);
        changed = true;
      }
      rebuilt += mapped;
    } else if (changed) {
      rebuilt += ch;
    }
  }
  return changed ? rebuilt : out;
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
  const stripEditionSuffixes = (input: string): string => {
    let cur = input.trim();
    let prev = '';
    for (let i = 0; i < 4 && cur !== prev; i++) {
      prev = cur;
      cur = cur.replace(EDITION_BRACKET_RE, ' ').replace(TRAILING_FORMAT_RE, '').trim();
      // 纯英文标题后紧跟中文译名括号（如 `#1 to Infinity (1到无限)`、`The Remixes:Chapter II (混音精选：第二章)`）
      const zhMatch = TRAILING_ZH_TRANSLATION_RE.exec(cur);
      if (zhMatch) {
        const prefix = cur.slice(0, zhMatch.index).trim();
        if (/[A-Za-z]{2,}/u.test(prefix) && !/[\u4e00-\u9fff]/u.test(prefix)) {
          cur = prefix;
        }
      }
    }
    return cur;
  };
  const stripPrimaryArtist = (input: string): string => {
    if (!primaryArtist) return input;
    const escaped = primaryArtist.trim().replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    if (escaped.length < 2) return input;
    const stripped = input.replace(new RegExp(`^${escaped}\\s*[-–—._·:：\\s]+`, 'iu'), '').trim();
    return stripped || input;
  };
  // 先剥版本/格式括注再剥前导年份，防止 `1989 (Deluxe)` / `1999 (Super Deluxe Edition)` 被误当成前导年份清空
  text = stripEditionSuffixes(text);
  text = stripPrimaryArtist(text);
  if (!keepConcertYear) {
    const withoutYear = text.replace(LEADING_YEAR_RE, '').trim();
    if (withoutYear) text = withoutYear;
  }
  text = stripPrimaryArtist(text);
  text = stripEditionSuffixes(text);
  if (!keepConcertYear) {
    const withoutTrailingYear = text.replace(/\s*\((?:19[5-9]\d|20[0-2]\d)\)\s*$/u, '').trim();
    if (withoutTrailingYear) text = withoutTrailingYear;
  }
  text = text.replace(/\s+/gu, ' ').replace(/^[-–—._·:：\s]+|[-–—._·:：\s]+$/gu, '');
  return text || rawTitle.trim();
}

export function normalizeWorkToken(text: string): string {
  return foldZh(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function resolveCanonicalArtist(raw: string, canonicalizeArtist?: (name: string) => string): string {
  const step1 = (canonicalizeArtist ? canonicalizeArtist(raw) : raw).trim();
  const tok = normalizeWorkToken(step1);
  return BUILTIN_WORK_ARTIST_ALIASES[tok] ?? step1;
}

function isVariousArtist(name: string): boolean {
  const trimmed = name.trim();
  return !trimmed || trimmed === '多位艺人' || /^various(?:\s+artists)?$/iu.test(trimmed) || trimmed === '群星' || /^va$/iu.test(trimmed);
}

function extractArtistTokens(artists: readonly string[], canonicalizeArtist?: (name: string) => string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const canon = resolveCanonicalArtist(raw, canonicalizeArtist);
    if (isVariousArtist(canon)) return;
    const tok = normalizeWorkToken(canon);
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  };
  for (const credit of artists) {
    const trimmed = credit.trim();
    if (!trimmed) continue;
    push(trimmed);
    const fullTok = normalizeWorkToken(trimmed);
    if (PROTECTED_BAND_KEYS.has(fullTok)) continue;
    if (COMPOUND_ARTIST_SEP_RE.test(trimmed)) {
      for (const seg of trimmed.split(COMPOUND_ARTIST_SEP_RE)) {
        if (seg.trim()) push(seg.trim());
      }
    }
  }
  return out;
}

/** 计算专辑所属作品的稳定 workKey；无法安全归并的泛化/无艺人标题返回 null（独立展示不误折）。 */
export function computeAlbumWorkKey(
  album: Pick<LocalAlbumSummary, 'title' | 'artists' | 'year' | 'id' | 'rootId'>,
  canonicalizeArtist?: (name: string) => string,
): { workKey: string; pureTitle: string; canonicalArtist: string } | null {
  const rawArtist = album.artists[0]?.trim() ?? '';
  if (isVariousArtist(rawArtist)) {
    return null;
  }
  const canonicalArtist = resolveCanonicalArtist(rawArtist, canonicalizeArtist);
  if (isVariousArtist(canonicalArtist)) return null;
  const pureTitle = extractPureAlbumTitle(album.title, canonicalArtist);
  if (!pureTitle || GENERIC_NON_FOLDABLE_RE.test(pureTitle)) return null;
  const artistTok = normalizeWorkToken(canonicalArtist);
  const titleTok = normalizeWorkToken(pureTitle);
  if (artistTok.length < 1 || titleTok.length < 1) return null;
  if (titleTok.length === 1 && artistTok.length < 2) return null;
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
  manualGroups?: ReadonlyMap<string,string>;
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

  // 第一轮：统计每张专辑的规范纯标题与「单艺人独署」可信主艺人（如 `['Mariah Carey']` 对 `#1's`），
  // 供第二轮把同标题但首轨标成客串/复合署名（如 `['JD', 'Mariah Carey']`、`['Jermaine Dupri、Mariah Carey', ...]`）
  // 的同作品多版本精准归并；非复合客串归并须同时满足相近曲数与年份一致（或明确重制/Hi-Res/版本标识），
  // 绝不把不同主艺人的同名独立专辑（如 1990 甲乐队 vs 2025 乙乐队含甲乐队客串）误折成一张。
  const REISSUE_EVIDENCE_RE = /remaster|reissue|anniversary|hi-?res|24[-/·]?\s*(?:bit|44|48|88|96|176|192)|dsd|sacd|xrcd|k2hd|shm|uhqcd|hqcd|deluxe|special|edition|version|复刻|再版|首版|周年|母带|珍藏/iu;
  const parseYearNum = (y: string | null | undefined): number | null => {
    if (!y) return null;
    const m = /(19[5-9]\d|20[0-2]\d)/u.exec(y);
    return m ? Number(m[1]) : null;
  };
  const hasReissueOrEditionEvidence = (alb: LocalAlbumSummary): boolean => {
    if (alb.versionLabel && alb.versionLabel.trim().length > 0) return true;
    if (alb.audioFormats?.some(f => f === 'hires' || f === 'dsd')) return true;
    if (alb.masterKind === 'studio-master' || alb.masterKind === 'whole-disc-split') return true;
    return REISSUE_EVIDENCE_RE.test(alb.title);
  };
  const soloOwnersByTitleTok = new Map<string, Map<string, T[]>>();
  const leadOwnersByTitleTok = new Map<string, Map<string, number>>();
  const staged: Array<{
    album: T;
    wk: { workKey: string; pureTitle: string; canonicalArtist: string } | null;
    titleTok: string;
    artistTok: string;
    allTokens: string[];
    leadCompoundTokens: string[];
  }> = [];

  for (const album of albums) {
    if (!includeEmptyAlbums && album.trackCount === 0) {
      hiddenEmptyCount++;
      continue;
    }
    const wk = foldMultiEditions ? computeAlbumWorkKey(album, options.canonicalizeArtist) : null;
    if (!wk) {
      staged.push({ album, wk: null, titleTok: '', artistTok: '', allTokens: [], leadCompoundTokens: [] });
      continue;
    }
    const sepIdx = wk.workKey.indexOf('::');
    const artistTok = wk.workKey.slice(0, sepIdx);
    const titleTok = wk.workKey.slice(sepIdx + 2);
    const allTokens = extractArtistTokens(album.artists, options.canonicalizeArtist);
    const raw0 = album.artists[0]?.trim() ?? '';
    const leadCompoundTokens = COMPOUND_ARTIST_SEP_RE.test(raw0)
      ? extractArtistTokens([raw0], options.canonicalizeArtist)
      : [];
    const isPureSolo = album.artists.length === 1 && !COMPOUND_ARTIST_SEP_RE.test(raw0) && artistTok.length >= 2;
    if (isPureSolo) {
      let byOwner = soloOwnersByTitleTok.get(titleTok);
      if (!byOwner) { byOwner = new Map(); soloOwnersByTitleTok.set(titleTok, byOwner); }
      let refs = byOwner.get(artistTok);
      if (!refs) { refs = []; byOwner.set(artistTok, refs); }
      refs.push(album);
    }
    if (!COMPOUND_ARTIST_SEP_RE.test(raw0) && artistTok.length >= 2) {
      let map = leadOwnersByTitleTok.get(titleTok);
      if (!map) { map = new Map(); leadOwnersByTitleTok.set(titleTok, map); }
      map.set(artistTok, (map.get(artistTok) ?? 0) + 1);
    }
    staged.push({ album, wk, titleTok, artistTok, allTokens, leadCompoundTokens });
  }

  for (const entry of staged) {
    let resolvedKey: string | null = entry.wk?.workKey ?? null;
    if (resolvedKey && entry.titleTok) {
      const soloOwners = soloOwnersByTitleTok.get(entry.titleTok);
      if (soloOwners && !soloOwners.has(entry.artistTok)) {
        // 1. 复合主艺人首项直接包含该独唱主艺人（如 `Jermaine Dupri、Mariah Carey`）→ 直接归并
        const compoundHit = entry.leadCompoundTokens.find(tok => soloOwners.has(tok));
        if (compoundHit) {
          resolvedKey = `${compoundHit}::${entry.titleTok}`;
        } else {
          // 2. 非复合不同主艺人（如首轨客串导致 `['JD', 'Mariah Carey']`）→ 必须有相近曲数 + 相近年份或明确重制/母带版本证据
          const guestHit = entry.allTokens.find(tok => {
            const refs = soloOwners.get(tok);
            if (!refs || refs.length === 0) return false;
            const yCand = parseYearNum(entry.album.year);
            const hasEdEvidence = hasReissueOrEditionEvidence(entry.album);
            return refs.some(ref => {
              const maxTracks = Math.max(entry.album.trackCount, ref.trackCount);
              const trackTol = Math.max(3, Math.round(maxTracks * 0.25));
              if (Math.abs(entry.album.trackCount - ref.trackCount) > trackTol) return false;
              const yRef = parseYearNum(ref.year);
              if (yCand !== null && yRef !== null && Math.abs(yCand - yRef) > 3) {
                return hasEdEvidence || hasReissueOrEditionEvidence(ref);
              }
              return true;
            });
          });
          if (guestHit) {
            resolvedKey = `${guestHit}::${entry.titleTok}`;
          }
        }
      } else if (!soloOwners) {
        // 无纯单艺人版时，若首艺人含复合分隔符（如 `Mariah Carey、Jermaine Dupri`），归并至同标题高频单名主艺人
        const raw0 = entry.album.artists[0]?.trim() ?? '';
        const leads = leadOwnersByTitleTok.get(entry.titleTok);
        if (leads && COMPOUND_ARTIST_SEP_RE.test(raw0)) {
          const hit = entry.leadCompoundTokens.find(tok => leads.has(tok));
          if (hit) {
            resolvedKey = `${hit}::${entry.titleTok}`;
          }
        }
      }
    }
    const manual = options.manualGroups?.get(entry.album.id);
    if (manual && options.foldMultiEditions !== false) resolvedKey = manual === '@solo' ? null : 'user::' + manual;
    const mapKey = resolvedKey ? `w:${resolvedKey}` : `s:${entry.album.rootId}\0${entry.album.id}`;
    let bucket = grouped.get(mapKey);
    if (!bucket) {
      bucket = { workKey: resolvedKey, items: [] };
      grouped.set(mapKey, bucket);
      orderedKeys.push(mapKey);
    }
    bucket.items.push(entry.album);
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

/**
 * 封面观察回填等不改变专辑成员与折叠结构的纯元数据更新快速路径：
 * O(N) 原位刷新 `work.primary`、`work.editions[].artworkAvailable` 与 `workByAlbumKey` 索引，
 * 避免 1.3 万张专辑重复全量多版本折叠，同时保持详情页版本抽屉与索引映射完全同步。
 */
export function refreshFoldedAlbumsResult<T extends LocalAlbumSummary>(
  cached: FoldAlbumsResult<T>,
  items: readonly T[],
): FoldAlbumsResult<T> {
  const byKey = new Map<string, T>();
  for (const item of items) byKey.set(`${item.rootId}\0${item.id}`, item);
  let anyChanged = false;
  const works = cached.works.map((work) => {
    const updatedPrimary = byKey.get(`${work.primary.rootId}\0${work.primary.id}`);
    const primaryChanged = Boolean(updatedPrimary && updatedPrimary !== work.primary);
    let editionsChanged = false;
    const nextEditions = work.editions.map((ed) => {
      const updatedEd = byKey.get(`${ed.rootId}\0${ed.id}`);
      if (updatedEd) {
        const nextArtworkAvailable = Boolean(updatedEd.artworkAvailable || updatedEd.artworkState === 'available');
        if (nextArtworkAvailable !== ed.artworkAvailable) {
          editionsChanged = true;
          return { ...ed, artworkAvailable: nextArtworkAvailable };
        }
      }
      return ed;
    });
    if (primaryChanged || editionsChanged) {
      anyChanged = true;
      return {
        ...work,
        primary: updatedPrimary ?? work.primary,
        editions: editionsChanged ? nextEditions : work.editions,
      };
    }
    return work;
  });
  if (!anyChanged) return cached;
  const workByAlbumKey = new Map<string, FoldedAlbumWork<T>>();
  for (const work of works) {
    workByAlbumKey.set(`${work.primary.rootId}\0${work.primary.id}`, work);
    for (const ed of work.editions) {
      workByAlbumKey.set(`${ed.rootId}\0${ed.id}`, work);
    }
  }
  return { ...cached, works, workByAlbumKey };
}
