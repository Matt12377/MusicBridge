/**
 * Mousa 7.1 Dual-Axis Music Taxonomy Contract:
 *   Axis A: Language / Region (orthogonal from musical genre)
 *   Axis B: 9 Primary Genres × 55 Sub-Genres (multi-genre supported)
 *
 * Shared between Mac bridge-core, Desktop UI, Acoustic Index V2, and iOS companion.
 */

export const LANGUAGE_CODES = [
  'zh-cmn',
  'zh-yue',
  'zh-nan',
  'en',
  'ja',
  'ko',
  'eu-other',
  'instrumental',
] as const;

export type LanguageCode = (typeof LANGUAGE_CODES)[number];

export interface LanguageDefinition {
  readonly code: LanguageCode;
  readonly label: string;
  readonly englishLabel: string;
  readonly shortLabel: string;
}

export const LANGUAGE_TAXONOMY: readonly LanguageDefinition[] = [
  { code: 'zh-cmn', label: '国语', englishLabel: 'Mandarin', shortLabel: '国语' },
  { code: 'zh-yue', label: '粤语', englishLabel: 'Cantonese', shortLabel: '粤语' },
  { code: 'zh-nan', label: '闽南语', englishLabel: 'Hokkien / Taiwanese', shortLabel: '闽南语' },
  { code: 'en', label: '英语', englishLabel: 'English', shortLabel: '英语' },
  { code: 'ja', label: '日语', englishLabel: 'Japanese', shortLabel: '日语' },
  { code: 'ko', label: '韩语', englishLabel: 'Korean', shortLabel: '韩语' },
  { code: 'eu-other', label: '欧陆及其他语种', englishLabel: 'European & Other', shortLabel: '欧陆语种' },
  { code: 'instrumental', label: '纯器乐（无歌词）', englishLabel: 'Instrumental', shortLabel: '纯器乐' },
] as const;

export const PRIMARY_GENRE_CODES = [
  'classical',
  'jazz',
  'pop',
  'rock',
  'rnb_soul_blues',
  'folk_country_world',
  'instrumental_newage_electronic',
  'soundtrack_stage',
  'hiphop_rap',
] as const;

export type PrimaryGenreCode = (typeof PRIMARY_GENRE_CODES)[number];

export interface SubGenreDefinition {
  readonly code: string;
  readonly primary: PrimaryGenreCode;
  readonly label: string;
  readonly englishLabel: string;
}

export interface PrimaryGenreDefinition {
  readonly code: PrimaryGenreCode;
  readonly label: string;
  readonly englishLabel: string;
  readonly subGenres: readonly SubGenreDefinition[];
}

export const GENRE_TAXONOMY: readonly PrimaryGenreDefinition[] = [
  {
    code: 'classical',
    label: '古典',
    englishLabel: 'Classical',
    subGenres: [
      { code: 'symphony_orchestral', primary: 'classical', label: '交响与管弦乐', englishLabel: 'Symphony & Orchestral' },
      { code: 'chamber', primary: 'classical', label: '室内乐', englishLabel: 'Chamber Music' },
      { code: 'concerto', primary: 'classical', label: '协奏曲', englishLabel: 'Concerto' },
      { code: 'solo_piano', primary: 'classical', label: '钢琴独奏', englishLabel: 'Solo Piano' },
      { code: 'solo_strings', primary: 'classical', label: '弦乐独奏', englishLabel: 'Solo Strings' },
      { code: 'opera_art_song', primary: 'classical', label: '歌剧与艺术歌曲', englishLabel: 'Opera & Art Song' },
      { code: 'choral_sacred', primary: 'classical', label: '合唱与宗教音乐', englishLabel: 'Choral & Sacred' },
      { code: 'baroque_early', primary: 'classical', label: '巴洛克与早期音乐', englishLabel: 'Baroque & Early Music' },
      { code: 'modern_minimalist', primary: 'classical', label: '现代与极简古典', englishLabel: 'Modern & Minimalist' },
    ],
  },
  {
    code: 'jazz',
    label: '爵士',
    englishLabel: 'Jazz',
    subGenres: [
      { code: 'vocal_jazz', primary: 'jazz', label: '人声爵士', englishLabel: 'Vocal Jazz' },
      { code: 'swing_big_band', primary: 'jazz', label: '摇摆与大乐队', englishLabel: 'Swing & Big Band' },
      { code: 'bebop_hardbop', primary: 'jazz', label: '波普与硬波普', englishLabel: 'Bebop & Hard Bop' },
      { code: 'cool_jazz', primary: 'jazz', label: '冷爵士', englishLabel: 'Cool Jazz' },
      { code: 'jazz_fusion', primary: 'jazz', label: '融合爵士', englishLabel: 'Jazz Fusion' },
      { code: 'bossa_latin_jazz', primary: 'jazz', label: 'Bossa Nova与拉丁爵士', englishLabel: 'Bossa Nova & Latin Jazz' },
      { code: 'smooth_jazz', primary: 'jazz', label: '平滑爵士', englishLabel: 'Smooth Jazz' },
      { code: 'contemporary_free_jazz', primary: 'jazz', label: '当代与自由爵士', englishLabel: 'Contemporary & Free Jazz' },
    ],
  },
  {
    code: 'pop',
    label: '流行',
    englishLabel: 'Pop',
    subGenres: [
      { code: 'audiophile_vocal', primary: 'pop', label: '成人抒情与发烧人声', englishLabel: 'Adult Ballad & Audiophile Vocal' },
      { code: 'mainstream_pop', primary: 'pop', label: '主流流行', englishLabel: 'Mainstream Pop' },
      { code: 'city_pop_retro', primary: 'pop', label: 'City Pop与复古流行', englishLabel: 'City Pop & Retro Pop' },
      { code: 'indie_pop', primary: 'pop', label: '独立流行', englishLabel: 'Indie Pop' },
      { code: 'synth_pop', primary: 'pop', label: '合成器流行', englishLabel: 'Synth-Pop' },
      { code: 'pop_rock', primary: 'pop', label: '流行摇滚', englishLabel: 'Pop Rock' },
      { code: 'dance_pop', primary: 'pop', label: '舞曲流行', englishLabel: 'Dance Pop' },
    ],
  },
  {
    code: 'rock',
    label: '摇滚',
    englishLabel: 'Rock',
    subGenres: [
      { code: 'classic_rock', primary: 'rock', label: '经典摇滚', englishLabel: 'Classic Rock' },
      { code: 'hard_rock', primary: 'rock', label: '硬摇滚', englishLabel: 'Hard Rock' },
      { code: 'heavy_metal', primary: 'rock', label: '重金属', englishLabel: 'Heavy Metal' },
      { code: 'alt_indie_rock', primary: 'rock', label: '另类与独立摇滚', englishLabel: 'Alternative & Indie Rock' },
      { code: 'prog_psychedelic', primary: 'rock', label: '前卫与迷幻摇滚', englishLabel: 'Progressive & Psychedelic Rock' },
      { code: 'folk_rock', primary: 'rock', label: '民谣摇滚', englishLabel: 'Folk Rock' },
      { code: 'post_rock', primary: 'rock', label: '后摇滚', englishLabel: 'Post-Rock' },
      { code: 'punk_postpunk', primary: 'rock', label: '朋克与后朋克', englishLabel: 'Punk & Post-Punk' },
    ],
  },
  {
    code: 'rnb_soul_blues',
    label: '蓝调 / 灵魂 / R&B',
    englishLabel: 'Blues / Soul / R&B',
    subGenres: [
      { code: 'rnb', primary: 'rnb_soul_blues', label: 'R&B', englishLabel: 'R&B' },
      { code: 'soul', primary: 'rnb_soul_blues', label: '灵魂乐', englishLabel: 'Soul' },
      { code: 'funk', primary: 'rnb_soul_blues', label: '放克', englishLabel: 'Funk' },
      { code: 'blues', primary: 'rnb_soul_blues', label: '蓝调', englishLabel: 'Blues' },
      { code: 'neo_soul', primary: 'rnb_soul_blues', label: '新灵魂乐', englishLabel: 'Neo-Soul' },
    ],
  },
  {
    code: 'folk_country_world',
    label: '民谣 / 乡村 / 世界音乐',
    englishLabel: 'Folk / Country / World',
    subGenres: [
      { code: 'urban_folk', primary: 'folk_country_world', label: '城市民谣', englishLabel: 'Urban Folk' },
      { code: 'contemporary_folk', primary: 'folk_country_world', label: '当代民谣', englishLabel: 'Contemporary Folk' },
      { code: 'country', primary: 'folk_country_world', label: '乡村音乐', englishLabel: 'Country' },
      { code: 'chinese_traditional', primary: 'folk_country_world', label: '中式民乐与国风', englishLabel: 'Chinese Traditional & Guofeng' },
      { code: 'celtic_european_folk', primary: 'folk_country_world', label: '凯尔特与欧陆民族', englishLabel: 'Celtic & European Folk' },
      { code: 'latin_world', primary: 'folk_country_world', label: '拉丁与世界音乐', englishLabel: 'Latin & World Music' },
    ],
  },
  {
    code: 'instrumental_newage_electronic',
    label: '器乐 / 新世纪 / 电子',
    englishLabel: 'Instrumental / New Age / Electronic',
    subGenres: [
      { code: 'new_age', primary: 'instrumental_newage_electronic', label: '新世纪', englishLabel: 'New Age' },
      { code: 'easy_listening_hifi', primary: 'instrumental_newage_electronic', label: '轻音乐与发烧试音器乐', englishLabel: 'Easy Listening & Hi-Fi Demo' },
      { code: 'ambient', primary: 'instrumental_newage_electronic', label: '氛围音乐', englishLabel: 'Ambient' },
      { code: 'downtempo_triphop', primary: 'instrumental_newage_electronic', label: '电子与弛放', englishLabel: 'Downtempo & Trip-Hop' },
      { code: 'synthwave_house_edm', primary: 'instrumental_newage_electronic', label: '合成波与电音', englishLabel: 'Synthwave / House / EDM' },
    ],
  },
  {
    code: 'soundtrack_stage',
    label: '原声 / 舞台',
    englishLabel: 'Soundtrack & Stage',
    subGenres: [
      { code: 'film_score', primary: 'soundtrack_stage', label: '电影配乐', englishLabel: 'Film Score' },
      { code: 'anime_game_ost', primary: 'soundtrack_stage', label: '动漫与游戏原声', englishLabel: 'Anime & Game OST' },
      { code: 'musical_broadway', primary: 'soundtrack_stage', label: '音乐剧与百老汇', englishLabel: 'Musical & Broadway' },
      { code: 'live_concert', primary: 'soundtrack_stage', label: '现场演唱会', englishLabel: 'Live / Unplugged' },
    ],
  },
  {
    code: 'hiphop_rap',
    label: '嘻哈 / 说唱',
    englishLabel: 'Hip-Hop / Rap',
    subGenres: [
      { code: 'classic_hiphop', primary: 'hiphop_rap', label: '经典说唱', englishLabel: 'Classic Hip-Hop' },
      { code: 'jazz_rap', primary: 'hiphop_rap', label: '爵士说唱', englishLabel: 'Jazz Rap' },
      { code: 'melodic_rap', primary: 'hiphop_rap', label: '旋律说唱', englishLabel: 'Melodic Rap' },
    ],
  },
] as const;

export type GenreClassificationSource =
  | 'embedded_tag'
  | 'dir_prior'
  | 'online_db'
  | 'album_evidence'
  | 'clap_coreml'
  | 'legacy_remap'
  | 'manual';

export interface DualAxisClassification {
  primaryGenre?: PrimaryGenreCode;
  subGenres: string[];
  language?: LanguageCode;
  region?: string;
  confidence: number;
  source: GenreClassificationSource;
}

const PRIMARY_SET = new Set<string>(PRIMARY_GENRE_CODES);
const LANGUAGE_SET = new Set<string>(LANGUAGE_CODES);
const SUB_TO_PRIMARY = new Map<string, PrimaryGenreCode>();
const PRIMARY_LABEL_MAP = new Map<PrimaryGenreCode, string>();
const SUB_LABEL_MAP = new Map<string, string>();
const LANGUAGE_LABEL_MAP = new Map<LanguageCode, string>();

for (const lang of LANGUAGE_TAXONOMY) {
  LANGUAGE_LABEL_MAP.set(lang.code, lang.label);
}
for (const primary of GENRE_TAXONOMY) {
  PRIMARY_LABEL_MAP.set(primary.code, primary.label);
  for (const sub of primary.subGenres) {
    SUB_TO_PRIMARY.set(sub.code, primary.code);
    SUB_LABEL_MAP.set(sub.code, sub.label);
  }
}

export function isLanguageCode(value: unknown): value is LanguageCode {
  return typeof value === 'string' && LANGUAGE_SET.has(value);
}

export function isPrimaryGenreCode(value: unknown): value is PrimaryGenreCode {
  return typeof value === 'string' && PRIMARY_SET.has(value);
}

export function isSubGenreCode(value: unknown): value is string {
  return typeof value === 'string' && SUB_TO_PRIMARY.has(value);
}

export function getPrimaryGenreLabel(code: PrimaryGenreCode): string {
  return PRIMARY_LABEL_MAP.get(code) ?? code;
}

export function getSubGenreLabel(code: string): string {
  return SUB_LABEL_MAP.get(code) ?? code;
}

export function getPrimaryForSubGenre(subCode: string): PrimaryGenreCode | undefined {
  return SUB_TO_PRIMARY.get(subCode);
}

export function getLanguageLabel(code: LanguageCode): string {
  return LANGUAGE_LABEL_MAP.get(code) ?? code;
}

/** Standard ID3v1 numeric genre table (most common codes encountered in real audio libraries). */
const ID3V1_GENRES: Record<number, string> = {
  0: 'Blues', 1: 'Classic Rock', 2: 'Country', 3: 'Dance', 4: 'Disco', 5: 'Funk',
  6: 'Grunge', 7: 'Hip-Hop', 8: 'Jazz', 9: 'Metal', 10: 'New Age', 11: 'Oldies',
  12: 'Other', 13: 'Pop', 14: 'R&B', 15: 'Rap', 16: 'Reggae', 17: 'Rock',
  18: 'Techno', 20: 'Alternative', 22: 'Death Metal', 24: 'Soundtrack',
  26: 'Ambient', 27: 'Trip-Hop', 28: 'Vocal', 29: 'Jazz+Funk', 30: 'Fusion',
  32: 'Classical', 33: 'Instrumental', 36: 'Game', 38: 'Gospel', 40: 'Alt Rock',
  42: 'Soul', 43: 'Punk', 45: 'Meditative', 46: 'Instrumental Pop', 47: 'Instrumental Rock',
  48: 'Ethnic', 52: 'Electronic', 53: 'Pop-Folk', 57: 'Comedy', 60: 'Top 40',
  62: 'Pop/Funk', 66: 'New Wave', 67: 'Psychedelic', 69: 'Showtunes',
  77: 'Musical', 78: 'Rock & Roll', 79: 'Hard Rock', 80: 'Folk', 81: 'Folk-Rock',
  82: 'National Folk', 83: 'Swing', 84: 'Fast Fusion', 85: 'Bebop', 86: 'Latin',
  88: 'Celtic', 89: 'Bluegrass', 90: 'Avantgarde', 92: 'Progressive Rock',
  93: 'Psychedelic Rock', 94: 'Symphonic Rock', 95: 'Slow Rock', 96: 'Big Band',
  97: 'Chorus', 98: 'Easy Listening', 99: 'Acoustic', 101: 'Speech', 102: 'Chanson',
  103: 'Opera', 104: 'Chamber Music', 105: 'Sonata', 106: 'Symphony', 107: 'Booty Bass',
  111: 'Slow Jam', 116: 'Ballad', 117: 'Power Ballad', 118: 'Rhythmic Soul',
  121: 'Punk Rock', 129: 'Hardcore', 131: 'Indie', 132: 'BritPop', 136: 'Christian Gangsta Rap',
  137: 'Heavy Metal', 140: 'Contemporary Christian', 145: 'Anime', 146: 'JPop', 147: 'Synthpop',
};

interface RawTagRule {
  pattern: RegExp;
  primary?: PrimaryGenreCode;
  sub?: string;
  language?: LanguageCode;
  region?: string;
}

const RAW_TAG_RULES: readonly RawTagRule[] = [
  // 外文风格只认完整词组。标签使用的文字不代表演唱语种，发行地区也不代表风格。
  { pattern: /^(?:ポップス?|ポピュラー音楽|国内ポップス|domestic\s*\(j-pops?\)|j-pops|팝|팝송|대중가요|流行樂|流行曲|musique pop|música pop|поп-музыка)$/iu, primary:'pop' },
  { pattern: /^(?:ロック|ロックンロール|록|록 음악|록음악|搖滾|搖滾樂|рок|rockmusik|musique rock|música rock)$/iu, primary:'rock' },
  { pattern: /^(?:ジャズ|재즈|爵士樂|джаз|musique jazz)$/iu, primary:'jazz' },
  { pattern: /^(?:ブルース|ソウル|リズム[・&]ブルース|블루스|알앤비|节奏布鲁斯|節奏藍調|d_r&b|блюз)$/iu, primary:'rnb_soul_blues' },
  { pattern: /^(?:musique de chambre|kammermusik|musica da camera|室内楽|실내악)$/iu, primary:'classical', sub:'chamber' },
  { pattern: /^(?:classique|musique classique|klassiek|klassik|classica|m[uú]sica cl[aá]sica|m[uú]sica cl[aá]ssica|クラシック|클래식|古典音樂|классическая музыка)$/iu, primary:'classical' },
  { pattern: /^(?:アニメ|アニメソング|ゲーム音楽|애니메이션)$/iu, primary:'soundtrack_stage', sub:'anime_game_ost' },
  { pattern: /^(?:サウンドトラック|オリジナル・?サウンドトラック|사운드트랙|영화음악|bande originale|musique de film|colonna sonora|banda sonora|tv series|serie tv|電視原聲|电视原声|саундтрек)$/iu, primary:'soundtrack_stage' },
  { pattern: /^(?:フォーク|民謠|傳統音樂|传统音乐|民族音楽|국악|민요|カントリー|polka|folklore|musiques? traditionnelles?|musiques? folkloriques?|weltmusik|wereldmuziek)$/iu, primary:'folk_country_world' },
  { pattern: /^(?:エレクトロニカ|エレクトロ|電子音楽|일렉트로닉|電子音樂|뉴에이지|ニューエイジ|インストゥルメンタル|musique électronique|música electrónica|elektronische musik)$/iu, primary:'instrumental_newage_electronic' },
  { pattern: /^(?:ヒップホップ|ラップ|힙합|랩|饒舌|饶舌|хип-хоп)$/iu, primary:'hiphop_rap' },
  // Language-coupled pop/vocal tags (cleanly split into language + genre!)
  { pattern: /\b(?:canto[\s-]?pop|hk\s*pop)\b|粤语流行|粵語流行|港乐|港樂/iu, primary: 'pop', sub: 'mainstream_pop', language: 'zh-yue', region: '香港' },
  { pattern: /\b(?:mando[\s-]?pop|c[\s-]?pop|chinese\s*pop|taiwan\s*pop)\b|华语流行|華語流行|国语流行|國語流行/iu, primary: 'pop', sub: 'mainstream_pop', language: 'zh-cmn' },
  { pattern: /\b(?:j[\s-]?pop|japanese\s*pop)\b|日系流行|日本流行|日韩流行/iu, primary: 'pop', sub: 'mainstream_pop', language: 'ja', region: '日本' },
  { pattern: /\b(?:k[\s-]?pop|korean\s*pop)\b|韩国流行|韓國流行/iu, primary: 'pop', sub: 'mainstream_pop', language: 'ko', region: '韩国' },
  { pattern: /\bcity[\s-]?pop\b|都市流行/iu, primary: 'pop', sub: 'city_pop_retro', language: 'ja', region: '日本' },
  { pattern: /\b(?:chanson|french\s*pop)\b|香颂|法语香颂/iu, primary: 'pop', sub: 'audiophile_vocal', language: 'eu-other', region: '法国' },
  { pattern: /\benka\b|演歌/iu, primary: 'folk_country_world', sub: 'contemporary_folk', language: 'ja', region: '日本' },
  { pattern: /\b(?:j[\s-]?rock|japanese\s*rock)\b|日本摇滚/iu, primary: 'rock', sub: 'alt_indie_rock', language: 'ja', region: '日本' },
  { pattern: /\banime\b|动漫|動漫|动画原声|動畫原聲|acg\b|video\s*game|game\s*ost|游戏原声/iu, primary: 'soundtrack_stage', sub: 'anime_game_ost' },

  // Classical sub-genres
  { pattern: /\b(?:symphon|orchestr|philharmonic)\b|交响|交響|管弦/iu, primary: 'classical', sub: 'symphony_orchestral' },
  { pattern: /\b(?:chamber|quartet|trio|quintet|sonata)\b|室内乐|室內樂|四重奏|三重奏|奏鸣曲/iu, primary: 'classical', sub: 'chamber' },
  { pattern: /\bconcerto\b|协奏曲|協奏曲/iu, primary: 'classical', sub: 'concerto' },
  { pattern: /\b(?:solo\s*piano|piano\s*solo|piano\s*classical)\b|钢琴独奏|鋼琴獨奏/iu, primary: 'classical', sub: 'solo_piano', language: 'instrumental' },
  { pattern: /\b(?:violin|cello|viola|solo\s*strings)\b|小提琴|大提琴|弦乐独奏/iu, primary: 'classical', sub: 'solo_strings', language: 'instrumental' },
  { pattern: /\b(?:opera|lieder|art\s*song|aria|classical\s*vocal|soprano|tenor)\b|歌剧|歌劇|艺术歌曲|咏叹调/iu, primary: 'classical', sub: 'opera_art_song' },
  { pattern: /\b(?:choral|choir|sacred|requiem|mass|cantata)\b|合唱|宗教音乐|安魂曲/iu, primary: 'classical', sub: 'choral_sacred' },
  { pattern: /\b(?:baroque|early\s*music|renaissance|medieval)\b|巴洛克|早期音乐|文艺复兴/iu, primary: 'classical', sub: 'baroque_early' },
  { pattern: /\b(?:modern\s*classical|contemporary\s*classical|neo[\s-]?classical|minimalis)\b|现代古典|新古典|极简古典/iu, primary: 'classical', sub: 'modern_minimalist' },
  { pattern: /\bclassical\b|古典/iu, primary: 'classical' },

  // Jazz sub-genres
  { pattern: /\b(?:vocal\s*jazz|jazz\s*vocal|standards)\b|人声爵士|人聲爵士|爵士人声/iu, primary: 'jazz', sub: 'vocal_jazz' },
  { pattern: /\b(?:swing|big\s*band)\b|摇摆爵士|搖擺|大乐队/iu, primary: 'jazz', sub: 'swing_big_band' },
  { pattern: /\b(?:bebop|hard\s*bop|post[\s-]?bop)\b|波普|硬波普/iu, primary: 'jazz', sub: 'bebop_hardbop' },
  { pattern: /\b(?:cool\s*jazz|west\s*coast\s*jazz)\b|冷爵士/iu, primary: 'jazz', sub: 'cool_jazz' },
  { pattern: /\b(?:jazz\s*fusion|fusion|jazz[\s-]?rock|jazz[\s-]?funk)\b|融合爵士/iu, primary: 'jazz', sub: 'jazz_fusion' },
  { pattern: /\b(?:bossa\s*nova|latin\s*jazz|samba\s*jazz)\b|波萨诺瓦|拉丁爵士/iu, primary: 'jazz', sub: 'bossa_latin_jazz' },
  { pattern: /\b(?:smooth\s*jazz|acid\s*jazz|nu[\s-]?jazz)\b|平滑爵士/iu, primary: 'jazz', sub: 'smooth_jazz' },
  { pattern: /\b(?:free\s*jazz|avant[\s-]?garde\s*jazz|contemporary\s*jazz|modern\s*jazz)\b|自由爵士|当代爵士/iu, primary: 'jazz', sub: 'contemporary_free_jazz' },
  { pattern: /\bjazz\b|爵士/iu, primary: 'jazz' },

  // Soundtrack & Stage
  { pattern: /\b(?:film\s*score|movie\s*score|score|soundtrack|ost|original\s*motion\s*picture|cinematic)\b|电影原声|電影原聲|电影配乐|原声带|原聲帶|配乐/iu, primary: 'soundtrack_stage', sub: 'film_score' },
  { pattern: /\b(?:musical|broadway|showtunes|stage\s*&\s*screen|theatrical)\b|音乐剧|音樂劇|百老汇|舞台/iu, primary: 'soundtrack_stage', sub: 'musical_broadway' },
  { pattern: /\b(?:live\s*concert|live\s*album|unplugged)\b|现场演唱会|現場演唱會|不插电/iu, primary: 'soundtrack_stage', sub: 'live_concert' },

  // Rock sub-genres
  { pattern: /\b(?:heavy\s*metal|thrash\s*metal|death\s*metal|power\s*metal|metal)\b|重金属|重金屬|金属乐/iu, primary: 'rock', sub: 'heavy_metal' },
  { pattern: /\b(?:hard\s*rock|arena\s*rock|glam\s*rock)\b|硬摇滚|硬搖滾/iu, primary: 'rock', sub: 'hard_rock' },
  { pattern: /\b(?:progressive\s*rock|prog\s*rock|psychedelic\s*rock|art\s*rock|symphonic\s*rock)\b|前卫摇滚|迷幻摇滚/iu, primary: 'rock', sub: 'prog_psychedelic' },
  { pattern: /\b(?:post[\s-]?rock|shoegaze|math\s*rock)\b|后摇|後搖/iu, primary: 'rock', sub: 'post_rock' },
  { pattern: /\b(?:folk[\s-]?rock|country\s*rock|roots\s*rock)\b|民谣摇滚|民謠搖滾/iu, primary: 'rock', sub: 'folk_rock' },
  { pattern: /\b(?:punk|post[\s-]?punk|new\s*wave|grunge)\b|朋克|后朋克|新浪潮/iu, primary: 'rock', sub: 'punk_postpunk' },
  { pattern: /\b(?:alternative\s*rock|alt[\s-]?rock|indie\s*rock|britpop|alternative)\b|另类摇滚|独立摇滚|英伦摇滚/iu, primary: 'rock', sub: 'alt_indie_rock' },
  { pattern: /\b(?:classic\s*rock|rock\s*&\s*roll|rockabilly|soft\s*rock|blues\s*rock)\b|经典摇滚|經典搖滾/iu, primary: 'rock', sub: 'classic_rock' },
  { pattern: /\bpop[\s/-]?rock\b|流行摇滚|流行搖滾/iu, primary: 'pop', sub: 'pop_rock' },
  { pattern: /\brock\b|摇滚|搖滾/iu, primary: 'rock', sub: 'classic_rock' },

  // Blues / Soul / R&B
  { pattern: /\b(?:neo[\s-]?soul)\b|新灵魂乐/iu, primary: 'rnb_soul_blues', sub: 'neo_soul' },
  { pattern: /\b(?:r\s*&\s*b|rnb|rhythm\s*(?:and|&)\s*blues|contemporary\s*r&b)\b|节奏布鲁斯|節奏藍調/iu, primary: 'rnb_soul_blues', sub: 'rnb' },
  { pattern: /\b(?:soul|motown|gospel)\b|灵魂乐|靈魂樂|福音/iu, primary: 'rnb_soul_blues', sub: 'soul' },
  { pattern: /\b(?:funk|disco|boogie)\b|放克|迪斯科/iu, primary: 'rnb_soul_blues', sub: 'funk' },
  { pattern: /\bblues\b|蓝调|藍調|布鲁斯/iu, primary: 'rnb_soul_blues', sub: 'blues' },

  // Folk / Country / World
  { pattern: /民乐|民樂|古筝|二胡|琵琶|笛子|古琴|戏曲|戲曲|国风|國風|中国传统|chinese\s*traditional/iu, primary: 'folk_country_world', sub: 'chinese_traditional' },
  { pattern: /\b(?:celtic|irish|scottish|nordic\s*folk|flamenco)\b|凯尔特|凱爾特|爱尔兰|民族/iu, primary: 'folk_country_world', sub: 'celtic_european_folk' },
  { pattern: /\b(?:country|bluegrass|americana)\b|乡村|鄉村/iu, primary: 'folk_country_world', sub: 'country' },
  { pattern: /\b(?:latin|world|reggae|afrobeat|ethnic|tango|fado)\b|世界音乐|世界音樂|拉丁|雷鬼/iu, primary: 'folk_country_world', sub: 'latin_world' },
  { pattern: /城市民谣|校园民谣|校園民謠/iu, primary: 'folk_country_world', sub: 'urban_folk' },
  { pattern: /\b(?:folk|singer[\s/-]?songwriter|acoustic)\b|民谣|民謠/iu, primary: 'folk_country_world', sub: 'contemporary_folk' },

  // Instrumental / New Age / Electronic
  { pattern: /\b(?:new\s*age|meditative|healing|relaxation|spa)\b|新世纪|新世紀|治愈|冥想/iu, primary: 'instrumental_newage_electronic', sub: 'new_age', language: 'instrumental' },
  { pattern: /\b(?:ambient|drone|chillout|chill[\s-]?out)\b|氛围音乐|氛圍音樂/iu, primary: 'instrumental_newage_electronic', sub: 'ambient' },
  { pattern: /\b(?:trip[\s-]?hop|downtempo|lounge|lo[\s-]?fi|idm)\b|弛放|神游舞曲/iu, primary: 'instrumental_newage_electronic', sub: 'downtempo_triphop' },
  { pattern: /\b(?:synthwave|house|techno|trance|edm|electro|electronic|electronica|drum\s*&\s*bass|dubstep)\b|电子|電子|电音|合成器/iu, primary: 'instrumental_newage_electronic', sub: 'synthwave_house_edm' },
  { pattern: /\b(?:easy\s*listening|instrumental|light\s*music|audiophile\s*demo|test\s*cd)\b|轻音乐|輕音樂|纯音乐|純音樂|器乐|器樂|试音碟|試音碟/iu, primary: 'instrumental_newage_electronic', sub: 'easy_listening_hifi', language: 'instrumental' },

  // Hip-Hop / Rap
  { pattern: /\b(?:jazz\s*rap|boom\s*bap)\b|爵士说唱/iu, primary: 'hiphop_rap', sub: 'jazz_rap' },
  { pattern: /\b(?:trap|melodic\s*rap|pop\s*rap)\b|旋律说唱/iu, primary: 'hiphop_rap', sub: 'melodic_rap' },
  { pattern: /\b(?:hip[\s-]?hop|rap)\b|嘻哈|说唱|說唱/iu, primary: 'hiphop_rap', sub: 'classic_hiphop' },

  // Pop sub-genres
  { pattern: /\b(?:synth[\s-]?pop|electro[\s-]?pop)\b|合成器流行/iu, primary: 'pop', sub: 'synth_pop' },
  { pattern: /\b(?:indie\s*pop|dream\s*pop|chamber\s*pop|twee|indie)\b|独立流行|獨立流行/iu, primary: 'pop', sub: 'indie_pop' },
  { pattern: /\b(?:dance[\s-]?pop|dance|club|eurodance)\b|舞曲/iu, primary: 'pop', sub: 'dance_pop' },
  { pattern: /\b(?:ballad|adult\s*contemporary|vocal|audiophile\s*vocal|easy\s*vocal|oldies)\b|发烧人声|發燒人聲|发烧女声|发烧男声|抒情|人声/iu, primary: 'pop', sub: 'audiophile_vocal' },
  { pattern: /\b(?:pop|top\s*40|mainstream)\b|流行/iu, primary: 'pop', sub: 'mainstream_pop' },
];

export interface NormalizedRawGenreHit {
  primaryGenre?: PrimaryGenreCode;
  subGenre?: string;
  language?: LanguageCode;
  region?: string;
}

/**
 * Normalize raw embedded audio GENRE tag (supports ID3v1 "(17)" numeric tags,
 * multi-value delimiters `; / ,`, and multilingual Chinese/English/Japanese synonyms).
 */
export function normalizeRawGenreTag(rawInput: string): NormalizedRawGenreHit | null {
  let text = rawInput.normalize('NFKC').trim();
  if (!text) return null;
  // 分发站、广告和团体名里也可能有 Pop、Rock 等词。
  if (/(?:https?:|www\.|[a-z0-9-]+\.(?:net|com|cn|org)\b|交流群|群号|群號|资源分享|资源下载|[0-9]{7,})/iu.test(text)) return null;

  // Decode ID3v1 numeric reference e.g. "(17)", "(32)Classical", "17"
  const numMatch = /^\(?(\d{1,3})\)?(?:\s*(.*))?$/u.exec(text);
  if (numMatch) {
    const num = Number(numMatch[1]);
    const rest = (numMatch[2] ?? '').trim();
    text = rest || ID3V1_GENRES[num] || '';
    if (!text) return null;
  }

  // Ignore uninformative placeholder genres
  if (/^(?:other|unknown|misc|general|genre|none|n\/a|未分类|未知|其他|其它|default)$/iu.test(text)) {
    return null;
  }

  for (const rule of RAW_TAG_RULES) {
    if (rule.pattern.test(text)) {
      return {
        ...(rule.primary ? { primaryGenre: rule.primary } : {}),
        ...(rule.sub ? { subGenre: rule.sub } : {}),
        ...(rule.language ? { language: rule.language } : {}),
        ...(rule.region ? { region: rule.region } : {}),
      };
    }
  }
  return null;
}

export function normalizeRawGenreList(rawTags: readonly string[]): DualAxisClassification | null {
  let primaryGenre: PrimaryGenreCode | undefined;
  const subGenres: string[] = [];
  let language: LanguageCode | undefined;
  let region: string | undefined;

  for (const raw of rawTags) {
    const parts = raw.split(/[;、|]+/u).map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
      const hit = normalizeRawGenreTag(part);
      if (!hit) continue;
      if (!primaryGenre && hit.primaryGenre) primaryGenre = hit.primaryGenre;
      if (hit.subGenre && !subGenres.includes(hit.subGenre)) {
        const subPrimary = SUB_TO_PRIMARY.get(hit.subGenre);
        if (!primaryGenre && subPrimary) primaryGenre = subPrimary;
        subGenres.push(hit.subGenre);
      }
      if (!language && hit.language) language = hit.language;
      if (!region && hit.region) region = hit.region;
    }
  }

  if (!primaryGenre && !language) return null;
  return {
    ...(primaryGenre ? { primaryGenre } : {}),
    subGenres: subGenres.slice(0, 3),
    ...(language ? { language } : {}),
    ...(region ? { region } : {}),
    confidence: subGenres.length > 0 ? 0.94 : 0.88,
    source: 'embedded_tag',
  };
}

/**
 * Remap Mousa 6.x flat 17-class `primary_genre` strings cleanly into 7.1 Dual-Axis taxonomy.
 * Enables zero-recompute migration of the 120,019 already-indexed tracks.
 */
export function mapLegacyFlatGenreToDualAxis(legacyGenre: string): DualAxisClassification | null {
  const key = legacyGenre.trim();
  // 声学表也存有标准代号，不能把它当成原始文件的 GENRE。
  if (isPrimaryGenreCode(key)) return { primaryGenre: key, subGenres: [], confidence: 0.78, source: 'legacy_remap' };
  switch (key) {
    case '粤语流行':
      return { primaryGenre: 'pop', subGenres: ['mainstream_pop'], language: 'zh-yue', region: '香港', confidence: 0.84, source: 'legacy_remap' };
    case '华语流行':
      return { primaryGenre: 'pop', subGenres: ['mainstream_pop'], language: 'zh-cmn', confidence: 0.84, source: 'legacy_remap' };
    case '华语抒情':
      return { primaryGenre: 'pop', subGenres: ['audiophile_vocal'], language: 'zh-cmn', confidence: 0.84, source: 'legacy_remap' };
    case '欧美流行':
      return { primaryGenre: 'pop', subGenres: ['mainstream_pop'], language: 'en', confidence: 0.82, source: 'legacy_remap' };
    case '日韩流行':
      return { primaryGenre: 'pop', subGenres: ['mainstream_pop'], confidence: 0.78, source: 'legacy_remap' };
    case '发烧人声':
      return { primaryGenre: 'pop', subGenres: ['audiophile_vocal'], confidence: 0.82, source: 'legacy_remap' };
    case '摇滚':
      return { primaryGenre: 'rock', subGenres: ['classic_rock'], confidence: 0.82, source: 'legacy_remap' };
    case '民谣乡村':
      return { primaryGenre: 'folk_country_world', subGenres: ['contemporary_folk'], confidence: 0.8, source: 'legacy_remap' };
    case '蓝调灵魂':
      return { primaryGenre: 'rnb_soul_blues', subGenres: ['soul'], confidence: 0.8, source: 'legacy_remap' };
    case '古典交响':
      return { primaryGenre: 'classical', subGenres: ['symphony_orchestral'], language: 'instrumental', confidence: 0.84, source: 'legacy_remap' };
    case '古典室内乐':
      return { primaryGenre: 'classical', subGenres: ['chamber'], language: 'instrumental', confidence: 0.84, source: 'legacy_remap' };
    case '爵士':
      return { primaryGenre: 'jazz', subGenres: ['vocal_jazz'], confidence: 0.8, source: 'legacy_remap' };
    case '电子合成':
      return { primaryGenre: 'instrumental_newage_electronic', subGenres: ['synthwave_house_edm'], confidence: 0.8, source: 'legacy_remap' };
    case '现场演唱会':
      return { primaryGenre: 'soundtrack_stage', subGenres: ['live_concert'], confidence: 0.82, source: 'legacy_remap' };
    case '嘻哈说唱':
      return { primaryGenre: 'hiphop_rap', subGenres: ['classic_hiphop'], confidence: 0.82, source: 'legacy_remap' };
    case '轻音乐原声':
      return { primaryGenre: 'instrumental_newage_electronic', subGenres: ['easy_listening_hifi'], language: 'instrumental', confidence: 0.78, source: 'legacy_remap' };
    case '中式民乐':
      return { primaryGenre: 'folk_country_world', subGenres: ['chinese_traditional'], language: 'instrumental', confidence: 0.84, source: 'legacy_remap' };
    default: {
      const mapped = normalizeRawGenreList([key]);
      return mapped ? { ...mapped, confidence: Math.min(0.84, mapped.confidence), source: 'legacy_remap' } : null;
    }
  }
}

// True Japanese Hiragana & Katakana letters ONLY — explicitly excludes Katakana punctuation
// such as middle dot `・` (\u30FB), prolonged sound mark `ー` (\u30FC), and double hyphen `゠` (\u30A0)
// which appear heavily in Chinese Qobuz/HK/TW album titles (e.g. `愛・情大舞台`, `乐人・Live`, `如果・愛`).
const TRUE_KANA_GLOBAL_RE = /[\u3041-\u3096\u30A1-\u30F6]/gu;
const HANGUL_GLOBAL_RE = /[\uAC00-\uD7AF]/gu;
const CJK_RE = /[\u4E00-\u9FFF]/u;
const RIPPER_WATERMARK_RE = /ャ[^ャ]{1,16}ャ/gu;
// Decorative `の`/`ノ` sandwiched between Hanzi in Chinese pop titles (e.g. `愛の鳥`, `红玫瑰の盼情`, `夏の寒風`)
const DECORATIVE_HANZI_NO_RE = /(?<=[\u4E00-\u9FFF])[のノ](?=[\u4E00-\u9FFF])/gu;
const EXPLICIT_CANTONESE_VERSION_RE = /(?:粤语|粵語)(?:版|版本)?|cantonese/iu;
const EXPLICIT_MANDARIN_VERSION_RE = /(?:国语|國語|普通话|普通話|中文|华语|華語)(?:版|版本)?|mandarin/iu;
const EXPLICIT_JAPANESE_VOCAL_RE = /(?:日语|日語|日文)(?:版|版本|专辑|專輯|歌)?|[(（]\s*日\s*[)）]|[\/／]\s*日语|\bjapanese\s+ver/iu;
const EXPLICIT_KOREAN_VOCAL_RE = /(?:韩语|韓語|韩文|韓文)(?:版|版本|专辑|專輯)?|[(（]\s*韩\s*[)）]|[\/／]\s*韩语|\bkorean\s+ver/iu;
const CANTONESE_HINT_RE = /粤语|粵語|港版|香港版|cantonese|香港首版|宝丽金|寶麗金|新艺宝|新藝寶|滚石香港|华星|華星/iu;
const HOKKIEN_HINT_RE = /闽南语|閩南語|台语|臺語|hokkien|taiwanese/iu;

const JP_ROOT_ARTIST_OR_KEYWORD_RE =
  /滨崎步|濱崎步|玉置浩二|中岛美雪|中島美雪|中岛美嘉|中島美嘉|久石让|久石讓|hisaishi|小田和正|宇多田|坂本龙一|坂本龍一|米津|中孝介|平原绫香|平原綾香|手嶌葵|谷村新司|德永英明|徳永英明|松任谷|山下达郎|山下達郎|竹内玛莉亚|竹內瑪莉亞|椎名林檎|东京事变|東京事變|東京事変|tokyo\s*jihen|仓木麻衣|倉木麻衣|西野加奈|蓝井艾露|藍井艾露|织部里沙|織部里沙|山冈晃|山岡晃|岛谷瞳|島谷瞳|中原明子|小野丽莎|小野麗莎|泽野弘之|澤野弘之|五轮真弓|五輪真弓|平井坚|平井堅|菊池桃子|生物股长|生物股長|吉卜力|ghibli|初音|miku|进击的巨人|進撃の巨人|尼尔|nier|日本武道|lovelive|love\s*live|akb48|aqours|afterglow|aimer|ayasa|lisa\b|radwimps|miwa\b|kokia|dj\s*okawari|yorushika|ヨルシカ|amazarashi|yui\b|rurutia|zard|x\s*japan|\bmili\b|evan\s*call|\[mora\]|松田圣子|松田聖子|中森明菜|山口百惠|山口百恵|藤田惠美|藤田恵美|emi\s*fujita|大塚爱|大塚愛|otsuka\s*ai|garnidelia|\bmisia\b|trysail|寺井尚子|depapepe|do\s*as\s*infinity|yuki\s*arimasa|綾戸智恵|绫户智绘|\breol\b|牛尾憲輔|牛尾宪辅|菅野洋子|yoko\s*kanno|大原樱子|大原櫻子|official髭男|木住野佳子|七尾旅人|\bjuju\b|水树奈奈|水樹奈々|上原广美|上原ひろみ|fictionjunction|向井太一|雨宮天|雨宫天|\basca\b|keiko\s*lee|羽毛田丈史|夏川|熊木杏里|工藤静香|酒井法子|安室奈美惠|安室奈美恵|安全地带|安全地帯|桑田佳祐|福山雅治|星野源|藤井风|藤井風|yoasobi|king\s*gnu|one\s*ok\s*rock|mr\.?children|东方project|東方project|mari\s*kodama|陰陽座|阴阳座|\bkirinji\b|実況録音|桜花|忍法帖|蛟龍|忍法|[桜実竜黒剣駅聴気]/iu;
const KR_ROOT_ARTIST_OR_KEYWORD_RE =
  /\bbts\b|blackpink|\biu\b|bigbang|\bexo\b|twice|mamamoo|t-ara|after\s*school|\brainbow\b|少女时代|少女時代|super\s*junior|shinee|2ne1|red\s*velvet|seventeen|newjeans|\bive\b|aespa|太妍|金钟国|金鐘國|申升勋|申升勳|李承哲|白智英|朴孝信/iu;

export function normalizeLanguageCode(raw?: string | null): LanguageCode | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase();
  if (key === 'zh') return 'zh-cmn';
  if (key === 'yue') return 'zh-yue';
  if (LANGUAGE_TAXONOMY.some(l => l.code === key)) return key as LanguageCode;
  return undefined;
}

/** Count true Japanese Hiragana/Katakana letters after stripping ripper watermarks and decorative Hanzi-sandwiched `の`. */
export function countTrueJapaneseKana(text: string): number {
  const cleaned = text
    .normalize('NFKC')
    .replace(RIPPER_WATERMARK_RE, ' ')
    .replace(DECORATIVE_HANZI_NO_RE, '');
  const matches = cleaned.match(TRUE_KANA_GLOBAL_RE);
  return matches ? matches.length : 0;
}

/**
 * In Chinese-root Japanese pressings (e.g. `离开以后(一人になっても)`, `祝您愉快(たのしくすごして)`),
 * labels append a parenthetical Japanese translation gloss after a pure-Chinese main title.
 * Strip that parenthetical gloss before counting kana in a track title unless the parenthetical
 * explicitly marks a Japanese vocal version (`日语版`/`日文版`).
 */
function stripChineseMainTitleParenGloss(rawTitle: string): string {
  const norm = rawTitle.normalize('NFKC').trim();
  const parenMatch = /^([^（(]+?)\s*[(（]([^)）]+)[)）]\s*$/u.exec(norm);
  if (!parenMatch) return norm;
  const mainPart = parenMatch[1]!.trim();
  const parenPart = parenMatch[2]!.trim();
  if (EXPLICIT_JAPANESE_VOCAL_RE.test(parenPart)) return norm;
  const mainHanzi = (mainPart.match(/[\u4E00-\u9FFF]/gu) ?? []).length;
  if (mainHanzi >= 2 && countTrueJapaneseKana(mainPart) === 0) {
    return mainPart;
  }
  return norm;
}

/** Count Korean Hangul syllables (excluding lone Jamo noise). */
export function countHangulSyllables(text: string): number {
  const matches = text.normalize('NFKC').match(HANGUL_GLOBAL_RE);
  return matches ? matches.length : 0;
}

/**
 * Layer 2 prior inference from root folder name, relative path, and script/character cues.
 */
export function inferDualAxisPriorFromPath(input: {
  rootLabel?: string;
  relativePath?: string;
  title?: string;
  artist?: string;
  album?: string;
}): DualAxisClassification | null {
  const root = (input.rootLabel ?? '').normalize('NFKC');
  const rel = (input.relativePath ?? '').normalize('NFKC');
  const combinedPath = `${root}/${rel}`;
  const rawTitle = (input.title ?? '').normalize('NFKC');
  const rawArtist = (input.artist ?? '').normalize('NFKC');
  const rawAlbum = (input.album ?? '').normalize('NFKC');
  const textSample = `${rawTitle} ${rawArtist} ${rawAlbum}`;

  let primaryGenre: PrimaryGenreCode | undefined;
  const subGenres: string[] = [];
  let language: LanguageCode | undefined;
  let region: string | undefined;
  let confidence = 0.72;

  // Root-level strong priors
  if (/(?:^|\/)(?:古典|classical)(?:\/|$)/iu.test(combinedPath)) {
    primaryGenre = 'classical';
    confidence = 0.86;
    if (/钢琴|鋼琴|piano/iu.test(combinedPath)) subGenres.push('solo_piano');
    else if (/小提琴|大提琴|violin|cello/iu.test(combinedPath)) subGenres.push('solo_strings');
    else if (/协奏曲|協奏曲|concerto/iu.test(combinedPath)) subGenres.push('concerto');
    else if (/室内乐|室內樂|quartet|trio|sonata/iu.test(combinedPath)) subGenres.push('chamber');
    else if (/交响|交響|symphony|philharmonic/iu.test(combinedPath)) subGenres.push('symphony_orchestral');
    else if (/(?:歌剧|歌劇|\bopera\b(?!\s+(?:orchestra|house|chorus|philharmonic|ballet)))/iu.test(combinedPath)) {
      subGenres.push('opera_art_song');
    } else if (/巴洛克|baroque|bach|vivaldi/iu.test(combinedPath)) subGenres.push('baroque_early');
    else subGenres.push('symphony_orchestral');
    if (!subGenres.includes('opera_art_song')) language = 'instrumental';
  } else if (/(?:^|\/)(?:爵士|jazz)(?:\/|$)/iu.test(combinedPath)) {
    primaryGenre = 'jazz';
    confidence = 0.86;
    if (/bossa|latin/iu.test(combinedPath)) subGenres.push('bossa_latin_jazz');
    else if (/swing|big\s*band/iu.test(combinedPath)) subGenres.push('swing_big_band');
    else if (/fusion/iu.test(combinedPath)) subGenres.push('jazz_fusion');
  } else if (/(?:^|\/)(?:纯音乐|純音樂|instrumental)(?:\/|$)/iu.test(combinedPath)) {
    language = 'instrumental';
    confidence = 0.84;
    if (/new\s*age|新世纪|班得瑞|神秘园|secret\s*garden|yanni|雅尼/iu.test(combinedPath)) {
      primaryGenre = 'instrumental_newage_electronic';
      subGenres.push('new_age');
    } else if (/久石让|久石讓|hisaishi|(?<![a-z])ost(?![a-z])|配乐|原声/iu.test(combinedPath)) {
      primaryGenre = 'soundtrack_stage';
      subGenres.push('film_score');
    } else if (/民乐|古筝|二胡|琵琶|古琴/iu.test(combinedPath)) {
      primaryGenre = 'folk_country_world';
      subGenres.push('chinese_traditional');
    } else {
      primaryGenre = 'instrumental_newage_electronic';
      subGenres.push('easy_listening_hifi');
    }
  }

  const isChineseRoot = /(?:^|\/)(?:华语|華語|国语|國語|粤语|粵語)(?:\/|$)/iu.test(combinedPath);
  const isJpKrRoot = /(?:^|\/)(?:日韩|日韓)(?:\/|$)/iu.test(combinedPath);

  // Language inference from script & path (root-aware so Japanese pressings / decorative の / `・` in 华语 never leak into `ja`)
  if (!language) {
    const titleForKana = isChineseRoot ? stripChineseMainTitleParenGloss(rawTitle) : rawTitle;
    const titleKanaCount = countTrueJapaneseKana(titleForKana);
    const albumKanaCount = countTrueJapaneseKana(rawAlbum);
    const allKanaCount = countTrueJapaneseKana(textSample);
    const titleHangulCount = countHangulSyllables(rawTitle);
    const allHangulCount = countHangulSyllables(textSample);

    if (isChineseRoot) {
      // Inside 华语/国语/粤语 libraries, pressing labels (`日本东芝`, `日本母带`, `日本版`, `韩德银圈版`),
      // middle dots (`愛・情大舞台`, `乐人・Live`), decorative `の` (`愛の鳥`), and watermarks (`ャ鑫达收藏ャ`)
      // MUST NOT hijack Mandarin/Cantonese albums into Japanese/Korean.
      const hasExplicitCantoTrack = EXPLICIT_CANTONESE_VERSION_RE.test(rawTitle) || EXPLICIT_CANTONESE_VERSION_RE.test(rawAlbum);
      const hasExplicitMandoTrack = EXPLICIT_MANDARIN_VERSION_RE.test(rawTitle) || EXPLICIT_MANDARIN_VERSION_RE.test(rawAlbum);
      const hasExplicitJaTitle = EXPLICIT_JAPANESE_VOCAL_RE.test(rawTitle);
      const hasExplicitJaAlbum = EXPLICIT_JAPANESE_VOCAL_RE.test(rawAlbum);
      const hasExplicitKoTitle = EXPLICIT_KOREAN_VOCAL_RE.test(rawTitle);

      if (EXPLICIT_CANTONESE_VERSION_RE.test(rawTitle)) {
        language = 'zh-yue';
        region = '香港';
        confidence = Math.max(confidence, 0.88);
      } else if (EXPLICIT_MANDARIN_VERSION_RE.test(rawTitle)) {
        language = 'zh-cmn';
        confidence = Math.max(confidence, 0.88);
      } else if (hasExplicitJaTitle || titleKanaCount >= 2) {
        language = 'ja';
        region = '日本';
        confidence = Math.max(confidence, 0.86);
      } else if (hasExplicitKoTitle || titleHangulCount >= 2) {
        language = 'ko';
        region = '韩国';
        confidence = Math.max(confidence, 0.86);
      } else if ((hasExplicitJaAlbum || albumKanaCount >= 4) && !hasExplicitCantoTrack && !hasExplicitMandoTrack) {
        language = 'ja';
        region = '日本';
        confidence = Math.max(confidence, 0.82);
      } else if (HOKKIEN_HINT_RE.test(`${combinedPath} ${textSample}`)) {
        language = 'zh-nan';
        region = '台湾';
        confidence = Math.max(confidence, 0.84);
      } else if (CANTONESE_HINT_RE.test(`${combinedPath} ${textSample}`) && !hasExplicitMandoTrack) {
        language = 'zh-yue';
        region = '香港';
        confidence = Math.max(confidence, 0.82);
      } else {
        language = 'zh-cmn';
        confidence = Math.max(confidence, 0.8);
      }
    } else if (allKanaCount >= 1) {
      language = 'ja';
      region = '日本';
      confidence = Math.max(confidence, 0.88);
    } else if (allHangulCount >= 1) {
      language = 'ko';
      region = '韩国';
      confidence = Math.max(confidence, 0.88);
    } else if (HOKKIEN_HINT_RE.test(`${combinedPath} ${textSample}`)) {
      language = 'zh-nan';
      region = '台湾';
      confidence = Math.max(confidence, 0.84);
    } else if (CANTONESE_HINT_RE.test(`${combinedPath} ${textSample}`)) {
      language = 'zh-yue';
      region = '香港';
      confidence = Math.max(confidence, 0.82);
    } else if (/(?:^|\/)(?:欧美|歐美)(?:\/|$)/iu.test(combinedPath)) {
      if (/[àâçéèêëîïôùûüÿæœ]|céline|dion|chanson/iu.test(`${combinedPath} ${textSample}`)) {
        language = 'eu-other';
        region = '法国';
      } else if (/bocelli|pavarotti|italiano/iu.test(`${combinedPath} ${textSample}`)) {
        language = 'eu-other';
        region = '意大利';
      } else {
        language = 'en';
      }
      confidence = Math.max(confidence, 0.76);
    } else if (isJpKrRoot) {
      // Distinguish Japanese vs Korean inside 日韩 when script isn't kana/hangul
      if (KR_ROOT_ARTIST_OR_KEYWORD_RE.test(`${combinedPath} ${textSample}`)) {
        language = 'ko';
        region = '韩国';
        confidence = Math.max(confidence, 0.84);
      } else if (JP_ROOT_ARTIST_OR_KEYWORD_RE.test(`${combinedPath} ${textSample}`)) {
        language = 'ja';
        region = '日本';
        confidence = Math.max(confidence, 0.84);
      }
    } else if (CJK_RE.test(textSample)) {
      language = 'zh-cmn';
      confidence = Math.max(confidence, 0.68);
    } else if (primaryGenre === 'classical' && subGenres.includes('opera_art_song')) {
      language = 'eu-other';
      confidence = Math.max(confidence, 0.78);
    }
  }

  // Secondary path & well-known artist/composer keywords for genre if not yet set
  const genreSignalText = `${combinedPath} ${rawArtist} ${rawAlbum}`;
  if (!primaryGenre) {
    // 现场、母带、载体和演唱语言不决定音乐风格。
    if (/mari\s*kodama|beethoven|chopin|mozart|rachmaninoff|debussy/iu.test(genreSignalText)) {
      primaryGenre = 'classical';
      subGenres.push('solo_piano');
      language = 'instrumental';
    } else if (/(?<![a-z])ost(?![a-z])|(?<![a-z])soundtrack(?![a-z])|原声|原聲|电影配乐|電影配樂|主题曲|主題曲|久石让|久石讓|hisaishi|山冈晃|山岡晃|泽野弘之|澤野弘之|evan\s*call|吉卜力|ghibli|尼尔|(?<![a-z])nier(?![a-z])|进击的巨人|進撃の巨人|lovelive|love\s*live|菅野洋子|yoko\s*kanno|牛尾憲輔|牛尾宪辅|fictionjunction|东方project|東方project/iu.test(genreSignalText)) {
      primaryGenre = 'soundtrack_stage';
      subGenres.push(language === 'ja' || /anime|动画|動畫|吉卜力|ghibli|山冈晃|山岡晃|泽野弘之|澤野弘之|尼尔|(?<![a-z])nier(?![a-z])|lovelive|love\s*live|菅野洋子|牛尾|东方|東方/iu.test(genreSignalText) ? 'anime_game_ost' : 'film_score');
    } else if (/jazz|爵士|王若琳|joanna\s*wang|susan\s*wong|綾戸智恵|绫户智绘|小野丽莎|小野麗莎|emi\s*fujita|藤田惠美|藤田恵美|寺井尚子|上原广美|上原ひろみ|木住野佳子|keiko\s*lee|yuki\s*arimasa/iu.test(genreSignalText)) {
      primaryGenre = 'jazz';
      subGenres.push(/寺井尚子|上原广美|上原ひろみ|木住野佳子|yuki\s*arimasa/iu.test(genreSignalText) ? 'smooth_jazz' : 'vocal_jazz');
      if (/寺井尚子|上原广美|上原ひろみ|木住野佳子|yuki\s*arimasa/iu.test(genreSignalText)) language = 'instrumental';
    } else if (/dj\s*okawari|喜多郎|kitaro|坂本龙一|坂本龍一|ryuichi\s*sakamoto|ayasa|depapepe|羽毛田丈史/iu.test(genreSignalText)) {
      primaryGenre = 'instrumental_newage_electronic';
      subGenres.push(/dj\s*okawari/iu.test(genreSignalText) ? 'downtempo_triphop' : /depapepe/iu.test(genreSignalText) ? 'easy_listening_hifi' : 'new_age');
      language = 'instrumental';
    } else if (/metallica|queen|bon\s*jovi|pink\s*floyd|led\s*zeppelin|deep\s*purple|guns\s*n|nirvana|radiohead|coldplay|u2|beyond|伍佰|许巍|許巍|汪峰|崔健|窦唯|竇唯|黑豹|唐朝|五月天|赵传|趙傳|郑智化|鄭智化|羽泉|夏日入侵企画|my\s*little\s*airport|东京事变|東京事變|東京事変|tokyo\s*jihen|椎名林檎|amazarashi|radwimps|x\s*japan|do\s*as\s*infinity|official髭男|king\s*gnu|one\s*ok\s*rock|\bmono\b/iu.test(genreSignalText)) {
      primaryGenre = 'rock';
      subGenres.push(
        /metallica/iu.test(genreSignalText)
          ? 'heavy_metal'
          : /my\s*little\s*airport|夏日入侵企画|amazarashi|椎名林檎|东京事变|東京事變|東京事変|tokyo\s*jihen|\bmono\b/iu.test(genreSignalText)
            ? 'alt_indie_rock'
            : 'classic_rock',
      );
      if (/\bmono\b/iu.test(genreSignalText) && isJpKrRoot) language = 'instrumental';
    } else if (/赵雷|趙雷|阿宝|阿寶|夏川|民谣|民謠|folk/iu.test(genreSignalText)) {
      primaryGenre = 'folk_country_world';
      subGenres.push(/夏川/iu.test(genreSignalText) ? 'latin_world' : 'contemporary_folk');
    }
  }

  if (!primaryGenre && !language) return null;
  return {
    ...(primaryGenre ? { primaryGenre } : {}),
    subGenres,
    ...(language ? { language } : {}),
    ...(region ? { region } : {}),
    confidence,
    source: 'dir_prior',
  };
}
