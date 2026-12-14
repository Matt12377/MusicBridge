/**
 * Mousa 7.1 Natural-Language Smart Search-to-Playlist Engine.
 *
 * Understands real Chinese & English audiophile playlist queries such as:
 *   - "刘德华的金曲" / "张学友经典代表作"
 *   - "98年国语金曲" / "90年代粤语经典" / "80年代欧美摇滚"
 *   - "王菲 90年代 粤语 DSD"
 *   - "深夜微醺慵懒女声爵士" / "低频下潜深的发烧试音碟"
 *
 * Three-signal ranking without duplicates:
 *   1. NetEase top-tracks alignment (when signed in, mapped to highest-quality LOCAL lossless/DSD copy)
 *   2. Local compilation co-occurrence frequency (works 100% offline: true hits recur across Best-Of / Live / Hi-Fi comps!)
 *   3. User hearts + retained CLAP FP16 Text Tower vibe cosine similarity + 11-dim audiophile DSP physics
 */

import { randomUUID } from 'node:crypto';
import type {
  LanguageCode,
  PrimaryGenreCode,
  SmartPlaylistDraftResult,
  SmartPlaylistDraftTrack,
  SmartPlaylistDspHints,
  SmartPlaylistPopularitySource,
  SmartPlaylistQueryIntent,
} from '@music-bridge/contracts';
import { getLanguageLabel, getPrimaryGenreLabel } from '@music-bridge/contracts';
import { SEMANTIC_TAG_LABELS, type SemanticInsightLookup } from '../music-analysis/music-analysis-service.js';
import { normalizeCanonicalText, stripVersionParentheticals } from '../recommendations/recording-identity.js';

const TRAD_SIMP_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['劉','刘'],['華','华'],['學','学'],['陳','陈'],['鄧','邓'],['麗','丽'],['艷','艳'],['國','国'],['榮','荣'],
  ['許','许'],['傑','杰'],['黃','黄'],['駒','驹'],['詠','咏'],['憶','忆'],['蓮','莲'],['齊','齐'],['羅','罗'],
  ['蘇','苏'],['費','费'],['強','强'],['葉','叶'],['關','关'],['鄭','郑'],['謝','谢'],['鋒','锋'],['楊','杨'],
  ['孫','孙'],['倫','伦'],['嫻','娴'],['愛','爱'],['夢','梦'],['風','风'],['雲','云'],['飛','飞'],['離','离'],
  ['開','开'],['聽','听'],['說','说'],['記','记'],['經','经'],['語','语'],['樂','乐'],['無','无'],['為','为'],
  ['與','与'],['這','这'],['裡','里'],['時','时'],['來','来'],['後','后'],['對','对'],['錯','错'],['紅','红'],
  ['藍','蓝'],['綠','绿'],['點','点'],['願','愿'],['淚','泪'],['歡','欢'],['傷','伤'],['歲','岁'],['溫','温'],
  ['獨','独'],['舊','旧'],['誰','谁'],['讓','让'],['遠','远'],['還','还'],['過','过'],['問','问'],['間','间'],
  ['萬','万'],['個','个'],['嗎','吗'],['麼','么'],['們','们'],['張','张'],['趙','赵'],['錢','钱'],['吳','吴'],
  ['馮','冯'],['韓','韩'],['馬','马'],['譚','谭'],['盧','卢'],['蕭','萧'],['鍾','钟'],['韋','韦'],['歐','欧'],
  ['陽','阳'],['臺','台'],['粵','粤'],['廣','广'],['東','东'],['寶','宝'],['島','岛'],['聲','声'],['響','响'],
  ['會','会'],['場','场'],['現','现'],['選','选'],['輯','辑'],['專','专'],['單','单'],['雙','双'],['實','实'],
  ['錄','录'],['帶','带'],['盤','盘'],['純','纯'],['鋼','钢'],['搖','摇'],['滾','滚'],['謠','谣'],['電','电'],
  ['紀','纪'],['靈','灵'],['鄉','乡'],['戲','戏'],['劇','剧'],['協','协'],['鳴','鸣'],['韻','韵'],['戀','恋'],
  ['動','动'],['靜','静'],['輕','轻'],['長','长'],['頭','头'],['邊','边'],['寫','写'],['畫','画'],['書','书'],
  ['頁','页'],['線','线'],['網','网'],['給','给'],['結','结'],['終','终'],['總','总'],['買','买'],['賣','卖'],
  ['車','车'],['門','门'],['陰','阴'],['隨','随'],['難','难'],['顏','颜'],['飲','饮'],['飯','饭'],['魚','鱼'],
  ['鳥','鸟'],['龍','龙'],['鳳','凤'],['齒','齿'],['齡','龄'],['黨','党'],['發','发'],['髮','发'],['燒','烧'],
  ['熱','热'],['試','试'],['滿','满'],['灣','湾'],['覺','觉'],['見','见'],['親','亲'],['認','认'],['話','话'],
  ['請','请'],['變','变'],['轉','转'],['載','载'],['輸','输'],['達','达'],['違','违'],['連','连'],['進','进'],
  ['遊','游'],['運','运'],['遺','遗'],['邁','迈'],['鎮','镇'],['鏡','镜'],['鐵','铁'],['閃','闪'],['閉','闭'],
  ['閒','闲'],['聞','闻'],['陸','陆'],['階','阶'],['際','际'],['隱','隐'],['霧','雾'],['頂','顶'],['順','顺'],
  ['須','须'],['頑','顽'],['頓','顿'],['領','领'],['題','题'],['額','额'],['類','类'],['顧','顾'],['顯','显'],
  ['飄','飘'],['餘','余'],['館','馆'],['馳','驰'],['驅','驱'],['駿','骏'],['驗','验'],['驚','惊'],['體','体'],
  ['鬧','闹'],['鬱','郁'],['鮮','鲜'],['鴻','鸿'],['鵝','鹅'],['鷹','鹰'],['龐','庞'],['龔','龚'],
];
const TRAD_TO_SIMP: ReadonlyMap<string, string> = new Map(TRAD_SIMP_PAIRS);

export function foldTraditionalChinese(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    out += TRAD_TO_SIMP.get(ch) ?? ch;
  }
  return out;
}

export function normalizeSmartMatchKey(value: string | undefined): string {
  return normalizeCanonicalText(foldTraditionalChinese(value ?? ''));
}

function inferCandidateYear(c: SmartCatalogTrackCandidate): number | undefined {
  if (c.year && c.year >= 1900 && c.year <= 2030) return c.year;
  const hay = `${c.album} ${c.relativePath ?? ''}`;
  const m = /(?:^|[^\d])(19[5-9]\d|20[0-2]\d)(?:[^\d]|$)/u.exec(hay);
  return m ? Number(m[1]) : undefined;
}

const SMART_INTENT_KEYWORDS_RE =
  /金曲|代表作|经典|經典|精选|精選|热歌|熱歌|热门|熱門|歌单|歌單|试音|試音|发烧|發燒|合集|必听|必聽|深夜|微醺|慵懒|慵懶|雨夜|放松|放鬆|解压|解壓|睡眠|运动|運動|跑步|开车|開車|咖啡|学习|學習|年代|\b(?:dsd|hi-?res|24bit|flac|live|unplugged|top\s*\d+|best\s*of|hits|playlist)\b|(?:19\d{2}|20\d{2}|\d{2})年|国语|國語|粤语|粵語|港乐|港樂|日语|日語|韩语|韓語|欧美|歐美|纯音乐|純音樂|古典|爵士|摇滚|搖滾|民谣|民謠|蓝调|藍調|电子|電子|新世纪|交响|钢琴|小提琴|原声|配乐|嘻哈|说唱/iu;

const GREATEST_HITS_RE = /金曲|代表作|经典|經典|精选|精選|热歌|熱歌|热门|熱門|必听|必聽|top\s*\d+|best\s*of|hits/iu;

const VIBE_TRANSLATIONS: ReadonlyArray<{ re: RegExp; en: string; kw: string; dsp?: Partial<SmartPlaylistDspHints> }> = [
  { re: /深夜|午夜|夜晚|晚安/iu, en: 'late night intimate warm quiet music', kw: '深夜', dsp: { relaxedTempo: true } },
  { re: /微醺|慵懒|慵懶|放松|放鬆|惬意|咖啡/iu, en: 'laid back smooth mellow lounge relaxed groove', kw: '慵懒放松', dsp: { relaxedTempo: true } },
  { re: /女声|女聲/iu, en: 'warm expressive female vocal singing', kw: '女声', dsp: { vocalFocus: true } },
  { re: /男声|男聲/iu, en: 'rich deep male vocal singing', kw: '男声', dsp: { vocalFocus: true } },
  { re: /低频|低頻|下潜|重低音|鼓声|大鼓|震撼/iu, en: 'deep sub bass punchy dynamic drums audiophile percussion', kw: '深沉低频', dsp: { minSubBass: true, minDynamicRange: true } },
  { re: /动态|動態|大编制|大編制|交响试音|爆棚/iu, en: 'wide dynamic range orchestral audiophile reference recording', kw: '大动态', dsp: { minDynamicRange: true } },
  { re: /试音|試音|发烧|發燒|人声发烧|Hi-?Fi/iu, en: 'audiophile reference hi-fi studio recording crystal clear vocal', kw: '发烧试音', dsp: { minDynamicRange: true } },
  { re: /悲伤|傷感|伤感|治愈|疗愈|抒情|温柔|溫柔/iu, en: 'emotional tender acoustic ballad melancholic melody', kw: '抒情温柔', dsp: { relaxedTempo: true } },
  { re: /木吉他|吉他|不插电|不插電/iu, en: 'acoustic guitar unplugged intimate live recording', kw: '木吉他' },
  { re: /钢琴|鋼琴/iu, en: 'solo acoustic grand piano delicate resonance', kw: '钢琴' },
  { re: /萨克斯|薩克斯/iu, en: 'warm smooth saxophone jazz solo', kw: '萨克斯' },
  { re: /开车|開車|公路|兜风/iu, en: 'driving upbeat classic rock pop cruise rhythm', kw: '开车兜风' },
];

const GENRE_QUERY_RULES: ReadonlyArray<{ re: RegExp; primary: PrimaryGenreCode; sub?: string }> = [
  { re: /人声爵士|爵士女声|女声爵士|vocal\s*jazz/iu, primary: 'jazz', sub: 'vocal_jazz' },
  { re: /融合爵士|fusion/iu, primary: 'jazz', sub: 'jazz_fusion' },
  { re: /bossa|波萨诺瓦|拉丁爵士/iu, primary: 'jazz', sub: 'bossa_latin_jazz' },
  { re: /爵士|jazz/iu, primary: 'jazz' },
  { re: /交响|交響|管弦/iu, primary: 'classical', sub: 'symphony_orchestral' },
  { re: /室内乐|室內樂|四重奏|奏鸣曲/iu, primary: 'classical', sub: 'chamber' },
  { re: /协奏曲|協奏曲/iu, primary: 'classical', sub: 'concerto' },
  { re: /钢琴独奏|鋼琴獨奏/iu, primary: 'classical', sub: 'solo_piano' },
  { re: /小提琴|大提琴|弦乐/iu, primary: 'classical', sub: 'solo_strings' },
  { re: /古典|classical/iu, primary: 'classical' },
  { re: /city\s*pop|都市流行/iu, primary: 'pop', sub: 'city_pop_retro' },
  { re: /发烧人声|發燒人聲|发烧女声|发烧男声/iu, primary: 'pop', sub: 'audiophile_vocal' },
  { re: /重金属|金属/iu, primary: 'rock', sub: 'heavy_metal' },
  { re: /摇滚|搖滾|rock/iu, primary: 'rock' },
  { re: /蓝调|藍調|布鲁斯|blues/iu, primary: 'rnb_soul_blues', sub: 'blues' },
  { re: /灵魂乐|靈魂樂|soul/iu, primary: 'rnb_soul_blues', sub: 'soul' },
  { re: /r&b|rnb|节奏布鲁斯/iu, primary: 'rnb_soul_blues', sub: 'rnb' },
  { re: /中式民乐|民乐|古筝|二胡|国风/iu, primary: 'folk_country_world', sub: 'chinese_traditional' },
  { re: /乡村|鄉村|country/iu, primary: 'folk_country_world', sub: 'country' },
  { re: /民谣|民謠|folk/iu, primary: 'folk_country_world' },
  { re: /新世纪|新世紀|new\s*age/iu, primary: 'instrumental_newage_electronic', sub: 'new_age' },
  { re: /电子|電子|电音|合成器|synthwave/iu, primary: 'instrumental_newage_electronic' },
  { re: /电影配乐|电影原声|配乐|原声|ost|动漫原声/iu, primary: 'soundtrack_stage' },
  { re: /嘻哈|说唱|說唱|hip[\s-]?hop|rap/iu, primary: 'hiphop_rap' },
  { re: /流行|pop/iu, primary: 'pop' },
];

const LANGUAGE_QUERY_RULES: ReadonlyArray<{ re: RegExp; code: LanguageCode }> = [
  { re: /粤语|粵語|港乐|港樂|香港|cantopop/iu, code: 'zh-yue' },
  { re: /闽南语|閩南語|台语|臺語/iu, code: 'zh-nan' },
  { re: /国语|國語|华语|華語|中文|普通话|mandopop/iu, code: 'zh-cmn' },
  { re: /日语|日語|日本|日系|j-?pop/iu, code: 'ja' },
  { re: /韩语|韓語|韩国|韓國|k-?pop/iu, code: 'ko' },
  { re: /英语|英語|英文|欧美|歐美/iu, code: 'en' },
  { re: /法语|法語|意大利语|德语|欧陆/iu, code: 'eu-other' },
  { re: /纯音乐|純音樂|纯器乐|无歌词|器乐/iu, code: 'instrumental' },
];

export interface SmartCatalogTrackCandidate {
  trackId: string;
  recordingId: string;
  workKey: string;
  title: string;
  artist: string;
  canonicalArtist: string;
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
  rootId?: string;
  relativePath?: string;
  isHearted?: boolean;
  dsp?: {
    subBass30_60: number;
    dynamicRangeDb: number;
    vocalRatio: number;
    onsetDensity: number;
  };
}

/**
 * Parse a Chinese/English natural search query into a structured SmartPlaylistQueryIntent.
 */
export function parseSmartPlaylistIntent(
  rawQuery: string,
  knownArtists?: ReadonlyMap<string, string>,
  defaultLimit = 30,
): SmartPlaylistQueryIntent {
  const query = rawQuery.normalize('NFKC').trim();
  const hasSmartTrigger = SMART_INTENT_KEYWORDS_RE.test(query);

  let remaining = query;
  let yearFrom: number | undefined;
  let yearTo: number | undefined;

  // 1. Parse decade: "90年代" / "1990年代" / "80s"
  const decadeMatch = /(?:(19|20)?(\d)0)年代|\b(19|20)?(\d)0s\b/iu.exec(remaining);
  if (decadeMatch) {
    const century = decadeMatch[1] ?? decadeMatch[3];
    const dec = Number(decadeMatch[2] ?? decadeMatch[4]);
    const base = century ? Number(century) * 100 + dec * 10 : (dec >= 3 ? 1900 + dec * 10 : 2000 + dec * 10);
    yearFrom = base;
    yearTo = base + 9;
    remaining = remaining.replace(decadeMatch[0], ' ');
  }

  // 2. Parse exact year or year range: "98年", "1998年", "1995-2000年"
  const rangeMatch = /(19\d{2}|20\d{2})\s*[-–~到至]\s*(19\d{2}|20\d{2})年?/u.exec(remaining);
  if (rangeMatch) {
    yearFrom = Math.min(Number(rangeMatch[1]), Number(rangeMatch[2]));
    yearTo = Math.max(Number(rangeMatch[1]), Number(rangeMatch[2]));
    remaining = remaining.replace(rangeMatch[0], ' ');
  } else if (yearFrom === undefined) {
    const exact4 = /\b(19[5-9]\d|20[0-2]\d)年?\b/u.exec(remaining);
    const exact2 = /(?:^|[^\d])([5-9]\d|0\d|1\d|2[0-6])年/u.exec(remaining);
    if (exact4) {
      yearFrom = Number(exact4[1]);
      yearTo = yearFrom;
      remaining = remaining.replace(exact4[0], ' ');
    } else if (exact2) {
      const y2 = Number(exact2[1]);
      yearFrom = y2 >= 50 ? 1900 + y2 : 2000 + y2;
      yearTo = yearFrom;
      remaining = remaining.replace(exact2[0], ' ');
    }
  }

  // 3. Language & Genre extraction
  let language: LanguageCode | undefined;
  for (const r of LANGUAGE_QUERY_RULES) {
    if (r.re.test(remaining)) {
      language = r.code;
      remaining = remaining.replace(r.re, ' ');
      break;
    }
  }

  let primaryGenre: PrimaryGenreCode | undefined;
  let subGenre: string | undefined;
  for (const r of GENRE_QUERY_RULES) {
    if (r.re.test(remaining)) {
      primaryGenre = r.primary;
      subGenre = r.sub;
      remaining = remaining.replace(r.re, ' ');
      break;
    }
  }

  // 4. Audio format & version filter
  let audioFormatFilter: 'dsd' | 'hires' | 'lossless' | null = null;
  let requiredExactCodec: 'flac' | 'wav' | null = null;
  if (/\b(?:dsd|dsf|dff|sacd)\b/iu.test(remaining)) {
    audioFormatFilter = 'dsd';
    remaining = remaining.replace(/\b(?:dsd\d*|dsf|dff|sacd)\b/giu, ' ');
  } else if (/\b(?:hi-?res|24\s*bit)\b|母带|高解析/iu.test(remaining)) {
    audioFormatFilter = 'hires';
    remaining = remaining.replace(/\b(?:hi-?res|24\s*bit)\b|母带|高解析/giu, ' ');
  } else if (/(?<![a-z])flac(?![a-z])/iu.test(remaining)) {
    audioFormatFilter = 'lossless';
    requiredExactCodec = 'flac';
    remaining = remaining.replace(/(?<![a-z])flac(?![a-z])/giu, ' ');
  } else if (/(?<![a-z])wav(?![a-z])/iu.test(remaining)) {
    audioFormatFilter = 'lossless';
    requiredExactCodec = 'wav';
    remaining = remaining.replace(/(?<![a-z])wav(?![a-z])/giu, ' ');
  } else if (/(?<![a-z])(?:alac|aiff|ape|lossless)(?![a-z])|无损|無損/iu.test(remaining)) {
    audioFormatFilter = 'lossless';
    remaining = remaining.replace(/(?<![a-z])(?:alac|aiff|ape|lossless)(?![a-z])|无损|無損/giu, ' ');
  }

  let versionFilter: 'live' | 'instrumental' | 'acoustic' | null = null;
  if (/现场|現場|演唱会|演唱會|(?<![a-z])live(?![a-z])/iu.test(remaining)) {
    versionFilter = 'live';
    remaining = remaining.replace(/现场|現場|演唱会|演唱會|(?<![a-z])live(?![a-z])/giu, ' ');
  } else if (/不插电|不插電|(?<![a-z])(?:acoustic|unplugged)(?![a-z])/iu.test(remaining)) {
    versionFilter = 'acoustic';
    remaining = remaining.replace(/不插电|不插電|(?<![a-z])(?:acoustic|unplugged)(?![a-z])/giu, ' ');
  } else if (language === 'instrumental') {
    versionFilter = 'instrumental';
  }

  // 5. Vibe & DSP cues
  const vibeEnParts: string[] = [];
  const vibeKeywords: string[] = [];
  const dspHints: SmartPlaylistDspHints = {};
  for (const v of VIBE_TRANSLATIONS) {
    if (v.re.test(query)) {
      vibeEnParts.push(v.en);
      vibeKeywords.push(v.kw);
      if (v.dsp) Object.assign(dspHints, v.dsp);
      remaining = remaining.replace(v.re, ' ');
    }
  }
  if (language === 'instrumental') dspHints.instrumentalOnly = true;

  // 6. Target count ("20首", "top 50")
  let targetCount = defaultLimit;
  const countMatch = /(?:top\s*|前|来)?(\d{1,2})\s*首|\btop\s*(\d{1,2})\b/iu.exec(query);
  if (countMatch) {
    const parsed = Number(countMatch[1] ?? countMatch[2]);
    if (parsed >= 5 && parsed <= 100) targetCount = parsed;
    remaining = remaining.replace(countMatch[0], ' ');
  }

  // 7. Strip filler words to extract Artist name if present ("刘德华的金曲" -> "刘德华")
  const cleanedForArtist = remaining
    .replace(/的金曲|金曲|代表作|经典|經典|精选|精選|热歌|熱歌|热门|熱門|歌单|歌單|专辑|專輯|合集|必听|必聽|歌曲|音乐|音樂|适合|適合|听的|聽的|帮我|幫我|创建|創建|生成|来一张|來一張|的|歌|碟/gu, ' ')
    .replace(/[，,、。!！?？\s]+/gu, ' ')
    .trim();

  let artist: string | undefined;
  let canonicalArtist: string | undefined;
  if (cleanedForArtist.length >= 1 && cleanedForArtist.length <= 40) {
    const key = normalizeSmartMatchKey(cleanedForArtist);
    const rawKey = normalizeCanonicalText(cleanedForArtist);
    if (knownArtists && (knownArtists.has(key) || knownArtists.has(rawKey))) {
      artist = cleanedForArtist;
      canonicalArtist = knownArtists.get(key) ?? knownArtists.get(rawKey)!;
    } else if (GREATEST_HITS_RE.test(query) || yearFrom !== undefined || audioFormatFilter !== null || versionFilter !== null) {
      // Only treat remaining token as artist if there was a clear playlist/modifier cue
      artist = cleanedForArtist;
      canonicalArtist = cleanedForArtist;
    }
  }

  const wantsHits = GREATEST_HITS_RE.test(query);
  const sortStrategy: SmartPlaylistQueryIntent['sortStrategy'] =
    vibeEnParts.length > 0 && !wantsHits && !artist
      ? 'acoustic_vibe'
      : audioFormatFilter !== null && !wantsHits
        ? 'audiophile_quality'
        : 'greatest_hits';

  const hasStructuredConstraint = Boolean(
    artist || yearFrom !== undefined || language || primaryGenre || audioFormatFilter || versionFilter || vibeKeywords.length > 0,
  );
  const isSmartPlaylistIntent = hasSmartTrigger && hasStructuredConstraint;

  // Build crisp playlist title
  const titleParts: string[] = [];
  if (artist) titleParts.push(canonicalArtist ?? artist);
  if (yearFrom !== undefined) {
    titleParts.push(yearTo && yearTo !== yearFrom ? `${yearFrom}–${yearTo}` : `${yearFrom}年`);
  }
  if (language) titleParts.push(getLanguageLabel(language).replace(/（.*）/u, ''));
  if (primaryGenre) titleParts.push(getPrimaryGenreLabel(primaryGenre));
  if (vibeKeywords.length > 0 && titleParts.length < 3) titleParts.push(vibeKeywords[0]!);
  if (audioFormatFilter === 'dsd') titleParts.push('DSD');
  else if (audioFormatFilter === 'hires') titleParts.push('Hi-Res');
  else if (requiredExactCodec === 'flac') titleParts.push('FLAC');
  else if (requiredExactCodec === 'wav') titleParts.push('WAV');
  else if (audioFormatFilter === 'lossless') titleParts.push('无损');
  if (wantsHits) titleParts.push('金曲');
  const suggestedTitle = titleParts.length > 0 ? titleParts.join(' · ') : query;

  return {
    rawQuery: query,
    isSmartPlaylistIntent,
    suggestedTitle,
    ...(artist ? { artist } : {}),
    ...(canonicalArtist ? { canonicalArtist } : {}),
    ...(yearFrom !== undefined ? { yearFrom } : {}),
    ...(yearTo !== undefined ? { yearTo } : {}),
    ...(language ? { language } : {}),
    ...(primaryGenre ? { primaryGenre } : {}),
    ...(subGenre ? { subGenre } : {}),
    audioFormatFilter,
    versionFilter,
    sortStrategy,
    ...(vibeEnParts.length > 0 ? { vibePromptEn: vibeEnParts.join(', ') } : {}),
    vibeKeywords,
    ...(Object.keys(dspHints).length > 0 ? { dspHints } : {}),
    targetCount,
    parserSource: 'rule',
  };
}

function qualityScore(t: SmartCatalogTrackCandidate): number {
  const fmt = (t.audioFormat ?? '').toLowerCase();
  if (fmt === 'dsf' || fmt === 'dff' || fmt.startsWith('dsd')) {
    return 100 + ((t.sampleRate ?? 2822400) >= 5644800 ? 10 : 0);
  }
  const bits = t.bitDepth ?? 16;
  const sr = t.sampleRate ?? 44100;
  if (bits >= 24 && sr >= 176400) return 94;
  if (bits >= 24 && sr >= 88200) return 88;
  if (bits >= 24) return 82;
  if (fmt === 'flac' || fmt === 'wav' || fmt === 'aiff' || fmt === 'alac') return 70;
  return 40;
}

const COMPILATION_ALBUM_RE = /精选|精選|金曲|经典|經典|极品|極品|典藏|珍藏|全集|大全|试音|試音|演唱会|演唱會|best\s*of|greatest\s*hits|collection|anthology|essential|hits/iu;
/** F03: 严格词边界匹配现场版，避免 "Stay Alive" / "Deliver" / "Oliver" 被误判为 Live。 */
const LIVE_VERSION_RE = /(?<![a-z])live(?![a-z])|现场|現場|演唱會|演唱会/iu;
const ACOUSTIC_VERSION_RE = /(?<![a-z])(?:acoustic|unplugged)(?![a-z])|不插电|不插電/iu;
const INSTRUMENTAL_VERSION_RE = /(?<![a-z])instrumental(?![a-z])|纯音乐|純音樂|器乐|器樂|伴奏/iu;
const LOSSLESS_AUDIO_FORMATS = new Set([
  'flac', 'wav', 'wave', 'aiff', 'aif', 'alac', 'ape', 'wv', 'wavpack', 'tta', 'tak', 'dsf', 'dff', 'dsd', 'dsd64', 'dsd128', 'dsd256', 'dsd512',
]);

export interface SmartPlaylistDeps {
  candidates: readonly SmartCatalogTrackCandidate[];
  knownArtists?: ReadonlyMap<string, string>;
  /** Optional normalized work_key -> NetEase popularity score [0..1] (strictly best-effort, works offline without it) */
  neteasePopularityByWorkKey?: ReadonlyMap<string, number>;
  /** Optional CLAP text-tower cosine scores by recordingId [0..1] */
  clapVibeScoreByRecordingId?: ReadonlyMap<string, number>;
  /** Optional calibrated CLAP semantic tags & vocal types from MusicAnalysisService */
  semanticInsights?: SemanticInsightLookup | null | undefined;
  shuffleSeed?: number;
  excludeRecordingIds?: ReadonlySet<string>;
}

const QUERY_SEMANTIC_TAG_RULES: ReadonlyArray<{ re: RegExp; tags: readonly string[] }> = [
  { re: /深夜|午夜|夜晚|晚安|静听|靜聽/iu, tags: ['late_night'] },
  { re: /微醺|慵懒|慵懶|放松|放鬆|惬意|咖啡|治愈|疗愈|温暖|溫柔|抒情/iu, tags: ['warm_healing', 'late_night'] },
  { re: /女声|女聲/iu, tags: ['female_vocal'] },
  { re: /男声|男聲/iu, tags: ['male_vocal'] },
  { re: /试音|試音|发烧|發燒|人声发烧|Hi-?Fi/iu, tags: ['audiophile_vocal', 'studio_hifi'] },
  { re: /现场|現場|演唱会|演唱會|\blive\b/iu, tags: ['live_concert'] },
  { re: /不插电|不插電|原声|木吉他|吉他/iu, tags: ['unplugged', 'acoustic_guitar'] },
  { re: /钢琴|鋼琴/iu, tags: ['piano_focus'] },
  { re: /爵士|萨克斯|薩克斯|\bjazz\b/iu, tags: ['jazz_ensemble'] },
  { re: /弦乐|弦樂|交响|交響|小提琴|大提琴|大编制|大編制/iu, tags: ['strings_orch'] },
  { re: /摇滚|搖滾|\brock\b/iu, tags: ['rock_band'] },
  { re: /电子|電子|电音|合成器/iu, tags: ['electronic_synth'] },
  { re: /开车|開車|公路|兜风|欢快|律动|运动|跑步/iu, tags: ['upbeat_groove'] },
  { re: /纯音乐|純音樂|器乐|器樂|无歌词/iu, tags: ['instrumental'] },
];

/**
 * Rank, deduplicate by canonical work_key (keeping highest audiophile quality), and emit a SmartPlaylistDraftResult.
 */
export function buildSmartPlaylistDraft(
  rawQuery: string,
  deps: SmartPlaylistDeps,
  limitOverride?: number,
): SmartPlaylistDraftResult {
  const intent = parseSmartPlaylistIntent(rawQuery, deps.knownArtists, limitOverride ?? 30);
  const limit = limitOverride ?? intent.targetCount;
  const exclude = deps.excludeRecordingIds ?? new Set<string>();

  // 1. Precompute local compilation co-occurrence frequency across ALL candidates (offline greatest-hits detector!)
  const workAlbums = new Map<string, Set<string>>();
  const workCompHits = new Map<string, number>();
  for (const c of deps.candidates) {
    const wk = normalizeSmartMatchKey(`${c.canonicalArtist || c.artist} ${stripVersionParentheticals(c.title)}`) || c.workKey;
    let set = workAlbums.get(wk);
    if (!set) { set = new Set(); workAlbums.set(wk, set); }
    const albKey = normalizeSmartMatchKey(c.album);
    if (!set.has(albKey)) {
      set.add(albKey);
      if (COMPILATION_ALBUM_RE.test(c.album)) {
        workCompHits.set(wk, (workCompHits.get(wk) ?? 0) + 1);
      }
    }
  }

  // 2. Hard-filter candidates matching structured intent
  const artistNeedle = intent.canonicalArtist ? normalizeSmartMatchKey(intent.canonicalArtist) : undefined;
  const filtered: SmartCatalogTrackCandidate[] = [];

  for (const c of deps.candidates) {
    if (exclude.has(c.recordingId)) continue;
    if (artistNeedle) {
      const ca = normalizeSmartMatchKey(c.canonicalArtist || c.artist);
      const ra = normalizeSmartMatchKey(c.artist);
      if (ca !== artistNeedle && !ca.includes(artistNeedle) && !ra.includes(artistNeedle)) continue;
    }
    if (intent.yearFrom !== undefined) {
      const effYear = inferCandidateYear(c);
      if (!effYear || effYear < intent.yearFrom || (intent.yearTo !== undefined && effYear > intent.yearTo)) continue;
    }
    if (intent.language && c.language && c.language !== intent.language) continue;
    if (intent.language && !c.language) continue;
    if (intent.primaryGenre && c.primaryGenre !== intent.primaryGenre) continue;
    if (intent.subGenre && !(c.subGenres ?? []).includes(intent.subGenre)) {
      // Allow same primaryGenre when subGenre match is scarce — score boost handles exact subGenre
      if (!intent.primaryGenre) continue;
    }
    const f = (c.audioFormat ?? '').trim().toLowerCase();
    if (intent.audioFormatFilter === 'dsd') {
      if (!(f === 'dsf' || f === 'dff' || f.startsWith('dsd'))) continue;
    } else if (intent.audioFormatFilter === 'hires') {
      const isDsd = f === 'dsf' || f === 'dff' || f.startsWith('dsd');
      const isLossless = LOSSLESS_AUDIO_FORMATS.has(f) || f.startsWith('dsd');
      if (!isLossless) continue;
      if (!isDsd && !((c.bitDepth ?? 16) >= 24 || (c.sampleRate ?? 44100) > 48000)) continue;
    } else if (intent.audioFormatFilter === 'lossless') {
      // F03: 严格落实 FLAC / WAV / 无损格式约束，绝不放行 MP3/AAC/OGG 等有损格式
      const wantsFlacOnly = /(?<![a-z])flac(?![a-z])/iu.test(intent.rawQuery) && !/(?<![a-z])wav(?![a-z])|无损|無損/iu.test(intent.rawQuery);
      const wantsWavOnly = /(?<![a-z])wav(?![a-z])/iu.test(intent.rawQuery) && !/(?<![a-z])flac(?![a-z])|无损|無損/iu.test(intent.rawQuery);
      if (wantsFlacOnly) {
        if (f !== 'flac') continue;
      } else if (wantsWavOnly) {
        if (f !== 'wav' && f !== 'wave') continue;
      } else {
        if (!LOSSLESS_AUDIO_FORMATS.has(f) && !f.startsWith('dsd')) continue;
      }
    }
    const semCheck = deps.semanticInsights?.bySourceId.get(c.trackId)
      ?? deps.semanticInsights?.byRecordingId.get(c.recordingId);
    if (intent.versionFilter === 'live' && !LIVE_VERSION_RE.test(`${c.title} ${c.album}`) && !semCheck?.semanticTags.includes('live_concert')) continue;
    if (intent.versionFilter === 'acoustic' && !ACOUSTIC_VERSION_RE.test(`${c.title} ${c.album}`) && !semCheck?.semanticTags.includes('unplugged') && !semCheck?.semanticTags.includes('acoustic_guitar')) continue;
    if (intent.versionFilter === 'instrumental' && c.language !== 'instrumental' && !INSTRUMENTAL_VERSION_RE.test(`${c.title} ${c.album}`) && semCheck?.vocalType !== 'instrumental') continue;
    filtered.push(c);
  }

  // 3. Deduplicate by work_key, selecting the HIGHEST audiophile quality edition (preferring non-live unless live requested)
  const bestByWork = new Map<string, SmartCatalogTrackCandidate>();
  for (const c of filtered) {
    const wk = normalizeSmartMatchKey(`${c.canonicalArtist || c.artist} ${stripVersionParentheticals(c.title)}`) || c.workKey;
    const prev = bestByWork.get(wk);
    if (!prev) {
      bestByWork.set(wk, c);
      continue;
    }
    const cIsLive = LIVE_VERSION_RE.test(`${c.title} ${c.album}`);
    const pIsLive = LIVE_VERSION_RE.test(`${prev.title} ${prev.album}`);
    const cPref = qualityScore(c) + (intent.versionFilter !== 'live' && !cIsLive ? 25 : 0) + (c.isHearted ? 15 : 0);
    const pPref = qualityScore(prev) + (intent.versionFilter !== 'live' && !pIsLive ? 25 : 0) + (prev.isHearted ? 15 : 0);
    if (cPref > pPref) bestByWork.set(wk, c);
  }

  // 4. Score deduplicated works using our 3 real signals
  let usedNeteasePopularity = false;
  let usedClapTextTower = false;
  let usedCompilationCooccurrence = false;

  const scored: SmartPlaylistDraftTrack[] = [];
  const seed = deps.shuffleSeed ?? 0;
  const requestedSemanticTags = new Set<string>();
  for (const rule of QUERY_SEMANTIC_TAG_RULES) {
    if (rule.re.test(rawQuery)) {
      for (const t of rule.tags) requestedSemanticTags.add(t);
    }
  }

  for (const [wk, c] of bestByWork.entries()) {
    let score = 0;
    const reasons: string[] = [];
    let popSource: SmartPlaylistPopularitySource = 'catalog_match';

    // Signal A: NetEase popularity alignment
    const foldedTitleKey = normalizeSmartMatchKey(stripVersionParentheticals(c.title));
    const nePop = deps.neteasePopularityByWorkKey?.get(wk)
      ?? deps.neteasePopularityByWorkKey?.get(foldedTitleKey)
      ?? deps.neteasePopularityByWorkKey?.get(normalizeCanonicalText(stripVersionParentheticals(c.title)));
    if (nePop !== undefined && nePop > 0) {
      usedNeteasePopularity = true;
      score += nePop * 45;
      reasons.push('代表作热度匹配');
      popSource = 'netease_top';
    }

    // Signal B: Offline compilation co-occurrence frequency
    const albumAppearances = workAlbums.get(wk)?.size ?? 1;
    const compHits = workCompHits.get(wk) ?? 0;
    if (albumAppearances >= 2 || compHits >= 1) {
      usedCompilationCooccurrence = true;
      const coScore = Math.min(35, (albumAppearances - 1) * 7 + compHits * 9);
      score += coScore;
      reasons.push(compHits >= 1 ? `收录于 ${compHits} 张精选/典藏碟` : `跨 ${albumAppearances} 张专辑收录`);
      if (popSource === 'catalog_match') popSource = 'compilation_cooccurrence';
    }

    // Signal C: User hearts
    if (c.isHearted) {
      score += 18;
      reasons.push('你的红心曲目');
      if (popSource === 'catalog_match') popSource = 'user_heart';
    }

    // Signal D: Exact subGenre boost
    if (intent.subGenre && (c.subGenres ?? []).includes(intent.subGenre)) {
      score += 14;
    }

    // Signal E: CLAP Text Tower semantic vibe cosine similarity
    const clapSim = deps.clapVibeScoreByRecordingId?.get(c.recordingId);
    if (clapSim !== undefined) {
      usedClapTextTower = true;
      score += clapSim * (intent.sortStrategy === 'acoustic_vibe' ? 55 : 22);
      if (clapSim >= 0.25) {
        reasons.push(`声学氛围吻合 ${(clapSim * 100).toFixed(0)}%`);
        popSource = 'clap_vibe';
      }
    }

    // Signal E2: Calibrated CLAP semantic tag & vocal type boost from MusicAnalysisService
    const semEntry = deps.semanticInsights?.bySourceId.get(c.trackId)
      ?? deps.semanticInsights?.byRecordingId.get(c.recordingId);
    if (semEntry && requestedSemanticTags.size > 0) {
      const trackTagSet = new Set<string>(semEntry.semanticTags);
      if (semEntry.vocalType && semEntry.vocalType !== 'unknown') trackTagSet.add(semEntry.vocalType);
      const matchedLabels: string[] = [];
      for (const reqTag of requestedSemanticTags) {
        if (trackTagSet.has(reqTag)) {
          score += reqTag === 'female_vocal' || reqTag === 'male_vocal' || reqTag === 'instrumental' ? 18 : 26;
          const lbl = SEMANTIC_TAG_LABELS[reqTag];
          if (lbl && !matchedLabels.includes(lbl)) matchedLabels.push(lbl);
        }
      }
      if (matchedLabels.length > 0) {
        usedClapTextTower = true;
        reasons.push(`语义命中 · ${matchedLabels.slice(0, 2).join('/')}`);
        if (popSource === 'catalog_match') popSource = 'clap_vibe';
      }
    }

    // Signal F: 11-dim Audiophile DSP physics
    if (c.dsp && intent.dspHints) {
      if (intent.dspHints.minSubBass && c.dsp.subBass30_60 >= 0.08) {
        score += 18;
        reasons.push('深沉低频表现');
        if (popSource === 'catalog_match') popSource = 'dsp_match';
      }
      if (intent.dspHints.minDynamicRange && c.dsp.dynamicRangeDb >= 14) {
        score += 16;
        reasons.push(`大动态 DR ${c.dsp.dynamicRangeDb.toFixed(0)} dB`);
      }
      if (intent.dspHints.vocalFocus && c.dsp.vocalRatio >= 0.35) {
        score += 12;
        reasons.push('突出人声结像');
      }
      if (intent.dspHints.relaxedTempo && c.dsp.onsetDensity <= 0.14) {
        score += 10;
      }
    }

    // Audiophile format bonus
    const q = qualityScore(c);
    score += intent.sortStrategy === 'audiophile_quality' ? q * 0.45 : q * 0.12;
    if (q >= 100) reasons.push('DSD 原盘');
    else if (q >= 82) reasons.push('Hi-Res 高解析');

    // Mild deterministic jitter when user clicks "换一批" (shuffleSeed > 0)
    if (seed > 0) {
      const h = ((wk.charCodeAt(0) * 31 + wk.length * 17 + seed * 131) % 100) / 100;
      score += h * 12;
    }

    if (reasons.length === 0) reasons.push('曲库精准匹配');

    scored.push({
      trackId: c.trackId,
      recordingId: c.recordingId,
      sourceKind: 'local',
      title: c.title,
      artist: c.canonicalArtist || c.artist,
      album: c.album,
      ...(c.year ? { year: c.year } : {}),
      ...(c.language ? { language: c.language } : {}),
      ...(c.primaryGenre ? { primaryGenre: c.primaryGenre } : {}),
      ...(c.subGenres?.length ? { subGenres: [...c.subGenres] } : {}),
      ...(c.audioFormat ? { audioFormat: c.audioFormat } : {}),
      ...(c.sampleRate ? { sampleRate: c.sampleRate } : {}),
      ...(c.bitDepth ? { bitDepth: c.bitDepth } : {}),
      ...(c.durationMs ? { durationMs: c.durationMs } : {}),
      ...(c.editionLabel ? { editionLabel: c.editionLabel } : {}),
      score: Math.round(score * 100) / 100,
      matchReasons: reasons.slice(0, 3),
      popularitySource: popSource,
      localTrackId: c.trackId,
      ...(c.rootId ? { rootId: c.rootId } : {}),
      ...(c.relativePath ? { relativePath: c.relativePath } : {}),
    });
  }

  scored.sort((a, b) => b.score - a.score);

  // Enforce gentle artist diversity when query did NOT pin a specific artist (max 3 songs per artist!)
  let picked: SmartPlaylistDraftTrack[];
  if (artistNeedle) {
    picked = scored.slice(0, limit);
  } else {
    picked = [];
    const artistCount = new Map<string, number>();
    for (const item of scored) {
      if (picked.length >= limit) break;
      const ak = normalizeCanonicalText(item.artist);
      const cnt = artistCount.get(ak) ?? 0;
      if (cnt >= 3) continue;
      artistCount.set(ak, cnt + 1);
      picked.push(item);
    }
  }

  return {
    draftId: randomUUID(),
    intent,
    totalCandidates: bestByWork.size,
    tracks: picked,
    usedNeteasePopularity,
    usedClapTextTower,
    usedCompilationCooccurrence,
    generatedAt: Date.now(),
  };
}
