import { extractTrackExtendedTags } from './release-evidence.js';
import { normalized } from './recording-match.js';

/**
 * Phase 3 · 古典音乐与合辑专项规则引擎
 *
 * 1. 古典识别：基于作曲家词典、标准作品目录号（Op./BWV/K./Hob./D./RV/HWV/TWV/WoO/Sz.）、
 *    古典曲式词（Symphony/Concerto/Sonata/交响曲/协奏曲/奏鸣曲/四重奏）与指挥/乐团标签；
 *    避免将古典曲目按流行歌规则粗暴拆艺人，保留作曲家 / 作品号 / 指挥 / 乐团结构。
 * 2. 合辑识别：精准识别 `Various Artists` / `群星` / `合辑` / `原声大碟` / 多人拼盘，
 *    允许专辑匹配阶段保留逐轨独立艺人，不被单人一致性过滤误杀。
 */

export interface ClassicalProfile {
  readonly isClassical: boolean;
  readonly composer?: string;
  readonly workNumbers: readonly string[];
  readonly conductor?: string;
  readonly orchestra?: string;
  readonly confidence: number;
}

const CANONICAL_COMPOSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:j\.?\s*s\.?\s*)?bach\b|巴赫|巴哈/iu, 'Johann Sebastian Bach'],
  [/\b(?:w\.?\s*a\.?\s*)?mozart\b|莫扎特|莫札特/iu, 'Wolfgang Amadeus Mozart'],
  [/\b(?:l\.?\s*v\.?\s*)?beethoven\b|贝多芬|貝多芬/iu, 'Ludwig van Beethoven'],
  [/\b(?:f\.?\s*)?chopin\b|肖邦|蕭邦/iu, 'Frédéric Chopin'],
  [/\btchaikovsky\b|柴可夫斯基|柴科夫斯基/iu, 'Pyotr Ilyich Tchaikovsky'],
  [/\bmahler\b|马勒|馬勒/iu, 'Gustav Mahler'],
  [/\bdebussy\b|德彪西|德布西/iu, 'Claude Debussy'],
  [/\brachmani?no(?:ff|v)\b|拉赫玛尼诺夫|拉赫曼尼諾夫/iu, 'Sergei Rachmaninoff'],
  [/\bschubert\b|舒伯特/iu, 'Franz Schubert'],
  [/\bbrahms\b|勃拉姆斯|布拉姆斯/iu, 'Johannes Brahms'],
  [/\bvivaldi\b|维瓦尔第|韋瓦第/iu, 'Antonio Vivaldi'],
  [/\bhaydn\b|海顿|海頓/iu, 'Joseph Haydn'],
  [/\b(?:g\.?\s*f\.?\s*)?h[aä]ndel\b|亨德尔|韓德爾/iu, 'George Frideric Handel'],
  [/\bliszt\b|李斯特/iu, 'Franz Liszt'],
  [/\bschumann\b|舒曼/iu, 'Robert Schumann'],
  [/\bwagner\b|瓦格纳|華格納/iu, 'Richard Wagner'],
  [/\bstravinsky\b|斯特拉文斯基/iu, 'Igor Stravinsky'],
  [/\bshostakovich\b|肖斯塔科维奇|蕭士塔高維契/iu, 'Dmitri Shostakovich'],
  [/\bprokofiev\b|普罗科菲耶夫/iu, 'Sergei Prokofiev'],
  [/\bravel\b|拉威尔|拉威爾/iu, 'Maurice Ravel'],
  [/\bsibelius\b|西贝柳斯|西貝流士/iu, 'Jean Sibelius'],
  [/\bdvo[rř][aá]k\b|德沃夏克|德弗札克/iu, 'Antonín Dvořák'],
  [/\bmendelssohn\b|门德尔松|孟德爾頌/iu, 'Felix Mendelssohn'],
  [/\bpaganini\b|帕格尼尼/iu, 'Niccolò Paganini'],
  [/\bbart[oó]k\b|巴托克/iu, 'Béla Bartók'],
  [/\bbruckner\b|布鲁克纳|布魯克納/iu, 'Anton Bruckner'],
  [/\bverdi\b|威尔第|威爾第/iu, 'Giuseppe Verdi'],
  [/\bpuccini\b|普契尼/iu, 'Giacomo Puccini'],
  [/\bsaint[- ]sa[eë]ns\b|圣桑|聖桑/iu, 'Camille Saint-Saëns'],
  [/\belgar\b|埃尔加|艾爾加/iu, 'Edward Elgar'],
];

const WORK_NUMBER_RE =
  /\b(?:Op\.?\s*\d+(?:\s*No\.?\s*\d+)?|BWV\s*\d+[a-z]?|KV?\.?\s*\d+[a-z]?|Hob\.?\s*[IVXLCDM]+:\d+|D\.?\s*\d+|RV\s*\d+|HWV\s*\d+|TWV\s*\d+:\w+|WoO\s*\d+|Sz\.?\s*\d+)\b/giu;

const CLASSICAL_FORM_RE =
  /\b(?:symphony|concerto|sonata|quartet|quintet|trio|requiem|nocturne|prelude|etude|étude|suite|overture|partita|cantata|oratorio|scherzo|adagio|allegro|andante|presto|largo|vivace|moderato|philharmonic|symphony\s+orchestra|chamber\s+orchestra)\b|交响曲|交響曲|协奏曲|協奏曲|奏鸣曲|奏鳴曲|四重奏|五重奏|安魂曲|夜曲|前奏曲|练习曲|練習曲|组曲|組曲|序曲|爱乐乐团|愛樂樂團|交响乐团|交響樂團/iu;

const COMPILATION_MARKER_RE =
  /^(?:various(?:\s+artists?)?|va|v\.a\.|合辑|合輯|精选合辑|精選合輯|群星合唱|电影原声|電影原聲|电视原声|電視原聲|原声带|原聲帶|soundtrack|ost)$|群星/iu;

const COMPILATION_TITLE_RE =
  /\b(?:various\s+artists|original\s+(?:motion\s+picture\s+|television\s+)?soundtrack|soundtrack|compilation|greatest\s+hits\s+collection|ost)\b|群星|合辑|合輯|电影原声|電影原聲|电视原声|電視原聲|影视原声|影視原聲|原声大碟|原聲大碟|原声带|原聲帶|试音碟|試音碟|发烧试音|發燒試音|サウンドトラック|サントラ|オムニバス|ヴァリアス/iu;

const DISC_SUFFIX_RE = /\s*(?:[\[(（【]?\s*(?:cd|disc|disk|vol\.?)\s*0*\d+\s*[\])）】]?)$/iu;

export function extractClassicalWorkNumbers(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(WORK_NUMBER_RE)) {
    const norm = m[0].replace(/\s+/gu, ' ').trim().toUpperCase();
    if (norm && !out.includes(norm)) out.push(norm);
  }
  return out;
}

export function detectClassicalComposer(text: string): string | undefined {
  for (const [re, canonical] of CANONICAL_COMPOSERS) {
    if (re.test(text)) return canonical;
  }
  return undefined;
}

export function detectClassicalProfile(input: {
  readonly albumTitle: string;
  readonly albumArtist: string;
  readonly tracks: readonly {
    readonly title: string;
    readonly artist: string;
    readonly rawFields: Readonly<Record<string, unknown>>;
  }[];
}): ClassicalProfile {
  let composer: string | undefined;
  let conductor: string | undefined;
  let orchestra: string | undefined;
  const workNumbers = new Set<string>();
  let formHits = 0;
  let classicalTrackHits = 0;
  let explicitClassicalGenre = false;

  for (const tr of input.tracks) {
    const ext = extractTrackExtendedTags(tr.rawFields);
    if (!composer && ext.composer) {
      composer = detectClassicalComposer(ext.composer) ?? ext.composer;
    }
    if (!conductor && ext.conductor) conductor = ext.conductor;
    if (!orchestra && ext.orchestra) orchestra = ext.orchestra;
    const rawGenre = String(tr.rawFields.genre ?? tr.rawFields.genres ?? '');
    if (/\bclassical\b|古典|交响|交響|室内乐|室內樂|协奏|協奏|歌剧|歌劇/iu.test(rawGenre)) {
      explicitClassicalGenre = true;
    }
    const trackWorks = extractClassicalWorkNumbers(`${tr.title} ${ext.work ?? ''}`);
    for (const wn of trackWorks) {
      workNumbers.add(wn);
    }
    const trackHasForm = CLASSICAL_FORM_RE.test(tr.title);
    if (trackHasForm) formHits += 1;
    if (trackWorks.length > 0 || trackHasForm || Boolean(detectClassicalComposer(`${tr.artist} ${tr.title}`))) {
      classicalTrackHits += 1;
    }
  }

  const headerText = `${input.albumTitle} ${input.albumArtist}`;
  const headerWorks = extractClassicalWorkNumbers(headerText);
  for (const wn of headerWorks) workNumbers.add(wn);
  const headerComposer = detectClassicalComposer(headerText);
  if (!composer) {
    composer = headerComposer ?? detectClassicalComposer(input.tracks.slice(0, 6).map((t) => `${t.artist} ${t.title}`).join(' '));
  }
  const headerHasForm = CLASSICAL_FORM_RE.test(headerText);
  if (headerHasForm) formHits += 2;

  const isSoundtrackLike = COMPILATION_TITLE_RE.test(normalized(input.albumTitle));
  const classicalTrackRatio = input.tracks.length > 0 ? classicalTrackHits / input.tracks.length : 0;

  let score = 0;
  if (explicitClassicalGenre) score += 0.45;
  if (composer) score += headerComposer ? 0.35 : classicalTrackRatio >= 0.25 ? 0.35 : 0.15;
  if (workNumbers.size > 0) score += headerWorks.length > 0 || classicalTrackRatio >= 0.25 ? 0.35 : 0.15;
  if (conductor || orchestra) score += 0.3;
  if (formHits >= 2) score += 0.3;
  else if (formHits === 1) score += 0.15;

  // 原声大碟/影视合辑中若仅零星 1-2 首引用古典曲目（如 E15 47 首中 1 首 BWV 853），绝不把整张原声误判为古典
  if (isSoundtrackLike && !explicitClassicalGenre && !headerComposer && !headerHasForm && classicalTrackRatio < 0.35) {
    score = Math.min(score, 0.35);
  }

  const confidence = Math.min(1, Number(score.toFixed(2)));
  return {
    isClassical: confidence >= 0.6,
    ...(composer ? { composer } : {}),
    workNumbers: [...workNumbers],
    ...(conductor ? { conductor } : {}),
    ...(orchestra ? { orchestra } : {}),
    confidence,
  };
}

export function detectCompilationProfile(input: {
  readonly albumTitle: string;
  readonly albumArtists: readonly string[];
  readonly trackArtists: readonly string[];
  readonly relativeDir?: string;
}): boolean {
  for (const aa of input.albumArtists) {
    if (COMPILATION_MARKER_RE.test(normalized(aa))) return true;
  }
  for (const ta of input.trackArtists) {
    if (COMPILATION_MARKER_RE.test(normalized(ta))) return true;
  }
  if (COMPILATION_TITLE_RE.test(normalized(input.albumTitle))) return true;

  const dirSegments = (input.relativeDir ?? '')
    .replace(/\\/gu, '/')
    .split('/')
    .map((s) => normalized(s).toLowerCase())
    .filter((s) => s.length >= 3);
  const dirHasSoundtrackCue = dirSegments.some((s) => COMPILATION_TITLE_RE.test(s) || /原声|原聲|ost/iu.test(s));

  const nonEmptyAlbumArtists = new Set(
    input.albumArtists
      .map((a) => normalized(a).toLowerCase())
      .filter((a) => a.length > 0 && !COMPILATION_MARKER_RE.test(a)),
  );
  const normAlbumTitle = normalized(input.albumTitle).toLowerCase();
  const singleAA = nonEmptyAlbumArtists.size === 1 ? [...nonEmptyAlbumArtists][0]! : '';
  const singleAAStripped = singleAA.replace(DISC_SUFFIX_RE, '').trim();
  const albumArtistLooksLikeFolderOrDisc =
    singleAA.length >= 3 &&
    (DISC_SUFFIX_RE.test(singleAA) ||
      dirSegments.some(
        (seg) =>
          seg === singleAA ||
          (singleAAStripped.length >= 4 && seg.replace(DISC_SUFFIX_RE, '').trim() === singleAAStripped),
      ));
  const albumArtistLooksLikeTitle =
    singleAA.length >= 4 &&
    normAlbumTitle.length >= 4 &&
    (singleAA === normAlbumTitle ||
      singleAA.includes(normAlbumTitle) ||
      normAlbumTitle.includes(singleAA) ||
      (singleAAStripped.length >= 4 &&
        (singleAAStripped === normAlbumTitle ||
          singleAAStripped.includes(normAlbumTitle) ||
          normAlbumTitle.includes(singleAAStripped))));

  const trackArtistKeys = input.trackArtists
    .map((a) => normalized(a).toLowerCase().split(/[;&、,/]+/u)[0]?.trim() ?? '')
    .filter((a) => a.length > 0);
  if (trackArtistKeys.length < 4) return false;

  const distinct = new Set(trackArtistKeys);
  const topCount = Math.max(
    ...[...distinct].map((k) => trackArtistKeys.filter((x) => x === k).length),
  );
  const topRatio = topCount / trackArtistKeys.length;

  // E08/E09: 当专辑艺人/单曲艺人明显直接误填了带 CD01/cd02 的目录名（如 Fifties Jazz CD01）且标题或目录为合辑风格时
  if (albumArtistLooksLikeFolderOrDisc && (distinct.size >= 3 || /\b(?:jazz|hits|collection|favorites|favourites|best\s+of|gold|classics)\b/iu.test(`${singleAA} ${normAlbumTitle}`))) {
    return true;
  }

  // E15: 多艺人影视原声（目录含原声/OST 且多表演者分散）
  if (dirHasSoundtrackCue && distinct.size >= 4 && topRatio < 0.7) {
    return true;
  }

  // 若单曲艺人高度分散（>=5 位不同主表演者且最高占比 <55%），或专辑艺人明显误填了专辑/目录名，判为合辑
  if (nonEmptyAlbumArtists.size === 1 && !albumArtistLooksLikeTitle && !albumArtistLooksLikeFolderOrDisc) {
    return distinct.size >= 5 && topRatio < 0.55;
  }
  return distinct.size >= 4 && topRatio < 0.5;
}
