import path from 'node:path';

export interface InferredTrackMetadata {
  title?: string;
  artist?: string;
  album?: string;
  year?: number;
  language?: string;
  region?: string;
  editionKind?: string;
  editionLabel?: string;
  confidence: number;
  reasons: string[];
}

export interface ExtractedAlbumEdition {
  pureAlbum?: string;
  editionLabel?: string;
  year?: number;
}

const GENERIC_FOLDER_RE = /^(?:cd\s*\d+|disc\s*\d+|disk\s*\d+|d\d+|vol\.?\s*\d+|\d{1,3}|wav|flac|dsd|sacd|ape|mp3|audio|tracks?)$/iu;
const SUBDISC_FOLDER_RE = /(?:^|[\s._\-()（）[\]【】\u4e00-\u9fff])(?:cd\s*\d+|disc\s*\d+|disk\s*\d+)$/iu;
const PURE_FORMAT_BRACKET_RE = /\s*[[【(（]\s*(?:wav|flac|ape|mp3|alac|aiff|分轨|整轨|无损|wav\+cue|flac\+cue|ape\+cue|wav分轨|wav整轨|flac分轨|flac整轨|qobuz|tidal|60yp\.com|16-44|16bit|16bit-44\.1khz)\s*[\]】)）]/giu;
const YEAR_TOKEN_RE = /(?:^|[^\d])((?:19[5-9]\d|20[0-2]\d))(?:$|[^\d])/u;
const GENERIC_TITLE_RE = /^(?:track\s*\d+|audio\s*track\s*\d+|cd\s*track\s*\d+|untitled|cdimage|image)$/iu;
const NON_ARTIST_ROOT_RE = /^(?:华语|華語|日韩|日韓|欧美|歐美|古典|古典乐|古典樂|纯音乐|純音樂|爵士|民乐|民樂|摇滚|搖滾|电子|電子|原声|原聲|公演音源|公演|演唱会|演唱會|缓冲区|roonmusic|发烧碟|發燒碟|试音碟|試音碟|合集|群星|various\s*artists|va|unknown\s*artist|未知艺人|未知藝人|hires|hi-res|dsd|sacd|classical|jazz|instrumental|soundtrack|ost|pop|rock)$/iu;

// 判断目录段是否像「专辑/盒装/合集名」而非纯艺人名（防止把 2015-百变天后3CD[白天鹅音像] 误判为艺人）
const LOOKS_LIKE_ALBUM_OR_BOX_RE = /(?:(?:19[5-9]\d|20[0-2]\d)|《|》|\[|\]|【|】|(?<![a-zA-Z0-9])\d+cd(?![a-zA-Z0-9])|(?<![a-zA-Z])cd\s*\d+(?![a-zA-Z0-9])|\bwav\b|\bflac\b|\bdsd\b|\bsacd\b|\bdts\b|\bk2hd\b|\bxrcd\b|\bhires\b|\bhi-res\b|金碟|胶圈|银圈|黑胶|首版|复刻|精选|合集|珍藏|套装|全集|大碟|专辑|母带|分轨|整轨)/iu;

const LIVE_RE = /(?:演唱会|演唱會|红馆|紅館|现场|現場|live\b|concert|unplugged|mtv\s*不插电)/iu;
const AUDIOPHILE_RE = /(?:发烧|發燒|试音|試音|sacd|xrcd|k2hd|24k金碟|母盘|母帶|母带|hifi|hi-fi|shm-cd|blu-spec|黑胶|黑膠|lpcd|hqcd|银圈|胶圈|t113|dsd|24-96|24-192|24bit|hi-?res)/iu;
const COMPILATION_RE = /(?:精选|精選|金曲|全集|珍藏|大全|best\s*of|greatest\s*hits|collection|anthology)/iu;

const CANTO_RE = /(?:粤语|粵語|香港|红馆|紅館|cantonese|粤\b)/iu;
const MANDO_RE = /(?:国语|國語|普通话|mandarin|台湾|台灣)/iu;
// Exclude Japanese/Korean audiophile pressing & mastering origin phrases (e.g. 日本东芝1A1, 日本母带, 日本金碟版, 韩德银圈版)
// so Chinese albums pressed in Japan/Korea are NEVER tagged as Japanese/Korean language!
const PRESSING_ORIGIN_NOISE_RE = /(?:日本(?:本土|限量|首|头|頭|复刻|復刻|金碟|东芝|東芝|天龙|天龍|三洋|索尼|三菱|压片|壓片|压盘|壓盤|母带|母帶|原版|纸套|紙套|黑胶|黑膠|版|k2hd|sacd|xrcd|shm|hqcd|sony|jvc|toshiba|denon|sanyo|1a1)[^\s\]】)）\/]*|韩德银圈版?|韓德銀圈版?|韩国首版|韩国版|韓國版|日版|日压|日壓|日首版)/giu;
const RIPPER_WATERMARK_NOISE_RE = /ャ[^ャ]{1,16}ャ/gu;
const DECORATIVE_NO_RE = /(?<=[\u4e00-\u9fff])[のノ](?=[\u4e00-\u9fff])/gu;
const TRUE_KANA_RE = /[\u3041-\u3096\u30a1-\u30f6]/gu;
const TRUE_HANGUL_RE = /[\uac00-\ud7af]/gu;
const JPKR_PATH_RE = /(?:(?:^|\/)(?:日韩|日韓|日语|日語|韩语|韓語)(?:\/|$)|(?:日语|日語|日文|韩语|韓語|韩文)(?:版|版本|专辑|專輯)?|[(（]\s*[日韩韓]\s*[)）]|[\/／]\s*(?:日语|韩语)|\bj-?pop\b|\bk-?pop\b)/iu;
const CHINESE_ROOT_PATH_RE = /(?:^|\/)(?:华语|華語|国语|國語|粤语|粵語)(?:\/|$)/iu;
const WESTERN_RE = /(?:欧美|歐美|英文|english|western)/iu;

// 发烧版别 / 压盘 / 高解析规格词典（Roon 同款独立版本徽章提取）
const EDITION_BRACKET_KEYWORD_RE = /(?:首版|头版|頭版|第二版|再版|复刻|復刻|限量|珍藏|纪念|紀念|典藏|黑胶|黑膠|lpcd|k2hd|xrcd\d*|sacd|dsd\d*|shm-cd|blu-spec|hqcd[Ⅱ2]?|24k|金碟|银圈|銀圈|胶圈|膠圈|t113|大理石|母带|母帶|母盘|remaster(?:ed)?|hi-?res|24[\s-]*96|24[\s-]*192|24[\s-]*48|24[\s-]*88|24bit|日本版|港版|香港版|台湾版|台版|新马|德国|德國|美国|韩德|环球|宝丽金|华纳|百代|滚石|飞碟|新艺宝|上华|丰华|dts|202\d版)/iu;
const INLINE_SPEC_PATTERNS: ReadonlyArray<{ re: RegExp; label: (m: RegExpExecArray) => string }> = [
  { re: /\b(K2HD)\b/iu, label: () => 'K2HD' },
  { re: /\b(XRCD\d*)\b/iu, label: m => m[1]!.toUpperCase() },
  { re: /\b(SACD)\b/iu, label: () => 'SACD' },
  { re: /\b(SHM-CD)\b/iu, label: () => 'SHM-CD' },
  { re: /\b(HQCD(?:Ⅱ|II|2)?)\b/iu, label: m => m[1]!.toUpperCase() },
  { re: /\b(LPCD\d*)\b/iu, label: m => m[1]!.toUpperCase() },
  { re: /\b(DSD\d*)\b/iu, label: m => m[1]!.toUpperCase() },
  { re: /(24K\s*金碟(?:限量头版|限量版)?)/iu, label: m => m[1]!.replace(/\s+/gu, '') },
  { re: /(T113-\d+\s*胶圈版?)/iu, label: m => m[1]!.replace(/\s+/gu, '') },
  { re: /(韩德银圈版|德国HD24K金碟|黑胶LP|香港限量黑胶版|香港首版|香港第二版|日本限量版|日本首版|台湾首版|港首版)/iu, label: m => m[1]! },
  { re: /\b(24[\s-]*192|24[\s-]*96|24[\s-]*88\.?2|24[\s-]*48|24bit[\s-]*96k?hz|24bit[\s-]*192k?hz)\b/iu, label: m => `Hi-Res ${m[1]!.replace(/\s+/gu, '-')}` },
  { re: /\b(Hi-?Res)\b/iu, label: () => 'Hi-Res' },
  { re: /\b(Remastered)\b/iu, label: () => 'Remastered' },
];

/**
 * Roon 同款发烧版本信息提取器：
 * 从文件夹名 / 原专辑名中提取纯净专辑名（pureAlbum）+ 独立版本徽章（editionLabel），
 * 例如：
 * - `2018 林忆莲《0》[香港限量黑胶版] [WAV]` -> pureAlbum: `0`, editionLabel: `香港限量黑胶版`
 * - `[Hires]林忆莲 - 0 2024 24-96` -> pureAlbum: `0`, editionLabel: `Hi-Res 24-96`
 * - `1991 林忆莲《野花 K2HD》[日本限量版] [WAV]` -> pureAlbum: `野花`, editionLabel: `K2HD · 日本限量版`
 * - `林忆莲 Wild Flower野花[DSD]` -> pureAlbum: `Wild Flower野花`, editionLabel: `DSD`
 */
export function extractAlbumAndEdition(rawInput: string, knownArtist?: string): ExtractedAlbumEdition {
  let text = rawInput.trim();
  if (!text) return {};

  const yearMatch = YEAR_TOKEN_RE.exec(text);
  const year = yearMatch ? Number.parseInt(yearMatch[1]!, 10) : undefined;

  const editionParts: string[] = [];
  const normEdition = (s: string) => s.toLowerCase().replace(/[\s\-_]+/gu, '');
  const pushEdition = (part: string) => {
    let clean = part.trim();
    if (!clean) return;
    if (/^hi-?res$/iu.test(clean)) clean = 'Hi-Res';
    const cleanNorm = normEdition(clean);
    if (!editionParts.some(p => normEdition(p) === cleanNorm || normEdition(p).includes(cleanNorm))) {
      // 如果新词更具体（包含已有短词，如 "Hi-Res 24-96" 包含 "Hi-Res"），替换短词
      const idx = editionParts.findIndex(p => cleanNorm.includes(normEdition(p)));
      if (idx >= 0) editionParts[idx] = clean;
      else editionParts.push(clean);
    }
  };

  // 1. 提取括号里的版本属性（如 [香港限量黑胶版]、[日本限量版]、[T113-01胶圈版]、(2024版)、[DSD]）
  const bracketRe = /[[【(（]([^[\]】()（）]{1,40})[\]】)）]/gu;
  let m: RegExpExecArray | null;
  while ((m = bracketRe.exec(text)) !== null) {
    const inside = m[1]!.trim();
    if (EDITION_BRACKET_KEYWORD_RE.test(inside) && !/^(?:wav|flac|ape|mp3|分轨|整轨|无损|wav\+cue|flac\+cue)$/iu.test(inside)) {
      pushEdition(inside);
    }
  }

  // 2. 提取非括号内的发烧规格词（如 K2HD、24-96、24K金碟、韩德银圈版）
  for (const pat of INLINE_SPEC_PATTERNS) {
    const found = pat.re.exec(text);
    if (found) pushEdition(pat.label(found));
  }

  // 3. 清洗出纯净专辑名（优先保留书名号《...》内的核心专辑名）
  let pure = text;
  const bookMatch = /《([^》]+)》/u.exec(pure);
  if (bookMatch && bookMatch[1]!.trim().length >= 1) {
    pure = bookMatch[1]!.trim();
  } else {
    pure = pure
      .replace(PURE_FORMAT_BRACKET_RE, '')
      .replace(/^[[【(（]\s*(?:hi-?res|hires|dsd\d*|sacd|19[5-9]\d|20[0-2]\d)[^\]】)）]*[\]】)）][\s._\-]*/giu, '')
      .replace(/^(?:19[5-9]\d|20[0-2]\d)[\s._\-]+/u, '')
      .replace(/^\d{1,3}[.\s_\-]+/u, '');
    // 剥离尾部括号
    pure = pure.replace(/\s*[[【(（][^[\]】()（）]{1,40}[\]】)）]/gu, '').trim();
    const dashSplit = pure.split(/\s+-\s+/u);
    if (dashSplit.length >= 2 && dashSplit[1]!.trim().length >= 1) {
      pure = dashSplit.slice(1).join(' - ').trim();
    } else if (knownArtist && pure.startsWith(knownArtist) && pure.length > knownArtist.length + 1) {
      pure = pure.slice(knownArtist.length).replace(/^[\s._\-]+/u, '').trim();
    }
    // 去掉尾部纯年份/规格残片如 " 2024 24-96"
    pure = pure
      .replace(/\s+(?:19[5-9]\d|20[0-2]\d)(?:\s+24[\s-]*\d{2,3})?$/u, '')
      .replace(/\s+24[\s-]*\d{2,3}$/u, '')
      .trim();
  }

  // 从书名号内去掉尾部规格后缀（如 "野花 K2HD" -> "野花"）
  pure = pure
    .replace(/\s+(?:K2HD|XRCD\d*|SACD|SHM-CD|HQCD(?:Ⅱ|II|2)?|LPCD\d*|2CD|3CD|\d+CD)$/iu, '')
    .replace(/\s+/gu, ' ')
    .trim();

  // 特例保护：单字符 "0" 是林忆莲著名专辑《0》，允许保留；其他单字符纯数字过滤
  const validPure = pure.length >= 1
    && (pure === '0' || !GENERIC_FOLDER_RE.test(pure));

  return {
    ...(validPure ? { pureAlbum: pure } : {}),
    ...(editionParts.length > 0 ? { editionLabel: editionParts.slice(0, 3).join(' · ') } : {}),
    ...(year && year >= 1950 && year <= 2035 ? { year } : {}),
  };
}

function cleanAlbumFolderName(folder: string, knownArtist?: string): { album?: string; editionLabel?: string; year?: number } {
  const res = extractAlbumAndEdition(folder, knownArtist);
  return {
    ...(res.pureAlbum ? { album: res.pureAlbum } : {}),
    ...(res.editionLabel ? { editionLabel: res.editionLabel } : {}),
    ...(res.year !== undefined ? { year: res.year } : {}),
  };
}

function parseFilename(relativePath: string): { title?: string; artist?: string } {
  const base = path.basename(relativePath, path.extname(relativePath)).trim();
  if (!base) return {};
  // 去掉开头的曲号: "01 ", "01. ", "01-", "1-02 "
  const withoutTrackNo = base
    .replace(/^(?:\d{1,2}-)?\d{1,3}[\s._\-]+/u, '')
    .trim();
  if (!withoutTrackNo) return {};

  // 模式 "歌手 - 歌名"（严禁把 "Track 1 - xxx" / "古典 - xxx" / "公演音源 - xxx" 的左侧误当作歌手）
  const sep = withoutTrackNo.indexOf(' - ');
  if (sep > 0 && sep < withoutTrackNo.length - 3) {
    const left = withoutTrackNo.slice(0, sep).trim();
    const right = withoutTrackNo.slice(sep + 3).trim();
    if (
      left.length >= 1
      && left.length <= 40
      && !GENERIC_TITLE_RE.test(left)
      && !GENERIC_FOLDER_RE.test(left)
      && !NON_ARTIST_ROOT_RE.test(left)
      && !LOOKS_LIKE_ALBUM_OR_BOX_RE.test(left)
      && right.length >= 1
      && !GENERIC_TITLE_RE.test(right)
    ) {
      return { artist: left, title: right };
    }
    if (right.length >= 1 && !GENERIC_TITLE_RE.test(right)) {
      return { title: right };
    }
  }
  if (!GENERIC_TITLE_RE.test(withoutTrackNo)) {
    return { title: withoutTrackNo };
  }
  return {};
}

export function inferEditionAndClassification(input: {
  rootPath?: string | undefined;
  relativePath: string;
  title?: string | undefined;
  artist?: string | undefined;
  album?: string | undefined;
}): { language?: string; region?: string; editionKind?: string; editionLabel?: string } {
  const full = `${input.rootPath ?? ''} ${input.relativePath} ${input.album ?? ''} ${input.title ?? ''}`;
  let editionKind: string | undefined;
  if (LIVE_RE.test(full)) editionKind = 'live';
  else if (AUDIOPHILE_RE.test(full)) editionKind = 'audiophile';
  else if (COMPILATION_RE.test(full)) editionKind = 'compilation';
  else editionKind = 'studio';

  // 从路径父目录 + 专辑名综合提取发烧版本徽章
  const parts = input.relativePath.split('/').filter(Boolean);
  const dirText = parts.slice(0, -1).join(' ');
  const extracted = extractAlbumAndEdition(`${dirText} ${input.album ?? ''}`, input.artist);

  let language: string | undefined;
  let region: string | undefined;
  const fullPathForRoot = `${input.rootPath ?? ''}/${input.relativePath}`.normalize('NFKC');
  const isChineseRoot = CHINESE_ROOT_PATH_RE.test(fullPathForRoot);
  const cleanFullForLang = full
    .normalize('NFKC')
    .replace(PRESSING_ORIGIN_NOISE_RE, ' ')
    .replace(RIPPER_WATERMARK_NOISE_RE, ' ')
    .replace(DECORATIVE_NO_RE, '');
  const cleanTitle = (input.title ?? '')
    .normalize('NFKC')
    .replace(RIPPER_WATERMARK_NOISE_RE, ' ')
    .replace(DECORATIVE_NO_RE, '');
  const titleKanaCnt = (cleanTitle.match(TRUE_KANA_RE) ?? []).length;
  const titleHangulCnt = (cleanTitle.match(TRUE_HANGUL_RE) ?? []).length;
  const fullKanaCnt = (cleanFullForLang.match(TRUE_KANA_RE) ?? []).length;
  const fullHangulCnt = (cleanFullForLang.match(TRUE_HANGUL_RE) ?? []).length;

  const isExplicitJpKr = isChineseRoot
    ? (
        /(?:日语|日語|日文|韩语|韓語|韩文)(?:版|版本)?|[(（]\s*[日韩韓]\s*[)）]|[\/／]\s*(?:日语|韩语)/iu.test(cleanTitle)
        || titleKanaCnt >= 2
        || titleHangulCnt >= 2
      ) && !/(?:粤语|粵語|国语|國語|中文|华语)(?:版|版本)/iu.test(cleanTitle)
    : (JPKR_PATH_RE.test(cleanFullForLang) || fullKanaCnt >= 1 || fullHangulCnt >= 1);

  if (isExplicitJpKr) {
    const isKo = isChineseRoot
      ? (titleHangulCnt >= 2 || /韩语|韓語|韩文|[(（]韩[)）]/iu.test(cleanTitle))
      : (fullHangulCnt >= 1 || /韩语|韓語|韩文|k-?pop/iu.test(cleanFullForLang));
    language = isKo ? 'ko' : 'ja';
    region = 'jp-kr';
  } else if (CANTO_RE.test(cleanFullForLang) && !/(?:国语|國語|普通话|mandarin)/iu.test(cleanTitle)) {
    language = 'zh-yue';
    region = 'hk-tw';
  } else if (MANDO_RE.test(cleanFullForLang)) {
    language = 'zh-cmn';
    region = /台湾|台灣/u.test(cleanFullForLang) ? 'hk-tw' : 'cn';
  } else if (WESTERN_RE.test(cleanFullForLang) && !isChineseRoot) {
    language = 'en';
    region = 'western';
  } else if (isChineseRoot || /[\u4e00-\u9fff]/u.test(`${input.title ?? ''}${input.artist ?? ''}${input.album ?? ''}`)) {
    language = 'zh-cmn';
    region = 'hk-tw';
  } else if (/^[A-Za-z0-9\s\-'.,!?()&]+$/u.test(`${input.title ?? ''} ${input.artist ?? ''}`.trim())) {
    language = 'en';
    region = 'western';
  }

  return {
    ...(language ? { language } : {}),
    ...(region ? { region } : {}),
    ...(editionKind ? { editionKind } : {}),
    ...(extracted.editionLabel ? { editionLabel: extracted.editionLabel } : {}),
  };
}

function isPlausibleArtistSegment(seg: string): boolean {
  const clean = seg.trim();
  if (!clean || clean.length > 24) return false;
  if (GENERIC_TITLE_RE.test(clean) || GENERIC_FOLDER_RE.test(clean) || NON_ARTIST_ROOT_RE.test(clean)) return false;
  if (LOOKS_LIKE_ALBUM_OR_BOX_RE.test(clean)) return false;
  return true;
}

/**
 * 结合文件路径、文件名与同专辑目录兄弟曲目共识，确定性推断缺失的标题、艺人、专辑、年份与版本徽章。
 * 修复多碟套装目录（如 邓紫棋/2015-百变天后3CD[白天鹅音像]/百变天后CD1/...）误把专辑盒装名当成艺人的问题：
 * 优先采用顶层艺人目录 `dirs[0]`，绝不把含年份/CD套装/规格括号的目录名当作艺人。
 */
export function inferMissingTrackMetadata(input: {
  rootLabel?: string | undefined;
  rootPath?: string | undefined;
  relativePath: string;
  currentTitle?: string | undefined;
  currentArtist?: string | undefined;
  currentAlbum?: string | undefined;
  currentYear?: number | undefined;
  siblingConsensus?: {
    artist?: string | undefined;
    album?: string | undefined;
    year?: number | undefined;
  } | undefined;
}): InferredTrackMetadata | null {
  const reasons: string[] = [];
  let confidence = 0;

  const needTitle = !input.currentTitle || GENERIC_TITLE_RE.test(input.currentTitle.trim());
  const needArtist = !input.currentArtist;
  const needAlbum = !input.currentAlbum;
  const needYear = !input.currentYear;

  const parts = input.relativePath.split('/').filter(Boolean);
  const dirs = parts.slice(0, -1);
  const fromFile = parseFilename(input.relativePath);

  // 1. 精准识别艺人目录：优先看最顶层目录 dirs[0]（例如 华语/邓紫棋/... 或 华语/林子祥/...）
  let artistFolder: string | undefined;
  if (dirs.length >= 2 && isPlausibleArtistSegment(dirs[0]!)) {
    artistFolder = dirs[0]!.trim();
  } else if (dirs.length >= 3 && isPlausibleArtistSegment(dirs[1]!)) {
    artistFolder = dirs[1]!.trim();
  }
  if (!artistFolder && input.rootLabel && isPlausibleArtistSegment(input.rootLabel)) {
    artistFolder = input.rootLabel.trim();
  }

  // 2. 精准识别专辑目录：跳过纯子碟目录（CD1 / Disc 2 / 百变天后CD1 若父目录为 3CD 盒装）
  let albumFolder: string | undefined;
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    const seg = dirs[i]!;
    if (seg === artistFolder) continue;
    if (GENERIC_FOLDER_RE.test(seg)) continue;
    // 若当前目录是 "百变天后CD1" 且上一级是 "2015-百变天后3CD[白天鹅音像]"，优先用上一级主专辑目录提取专辑名与年份
    if (SUBDISC_FOLDER_RE.test(seg) && i >= 1 && dirs[i - 1] !== artistFolder && !GENERIC_FOLDER_RE.test(dirs[i - 1]!)) {
      albumFolder = dirs[i - 1];
      break;
    }
    albumFolder = seg;
    break;
  }

  const parsedAlbumFolder = albumFolder ? cleanAlbumFolderName(albumFolder, artistFolder) : {};

  let title: string | undefined;
  let artist: string | undefined;
  let album: string | undefined;
  let year: number | undefined;

  if (needTitle && fromFile.title) {
    title = fromFile.title;
    confidence = Math.max(confidence, 0.96);
    reasons.push('文件名解析曲名');
  }

  if (needArtist) {
    if (input.siblingConsensus?.artist && isPlausibleArtistSegment(input.siblingConsensus.artist)) {
      artist = input.siblingConsensus.artist;
      confidence = Math.max(confidence, 0.98);
      reasons.push('同专辑曲目共识补全艺人');
    } else if (fromFile.artist && isPlausibleArtistSegment(fromFile.artist)) {
      artist = fromFile.artist;
      confidence = Math.max(confidence, 0.95);
      reasons.push('文件名解析艺人');
    } else if (artistFolder) {
      artist = artistFolder;
      confidence = Math.max(confidence, 0.92);
      reasons.push('顶层艺人目录补全艺人');
    }
  }

  if (needAlbum) {
    if (input.siblingConsensus?.album) {
      album = input.siblingConsensus.album;
      confidence = Math.max(confidence, 0.97);
      reasons.push('同专辑曲目共识补全专辑');
    } else if (parsedAlbumFolder.album) {
      album = parsedAlbumFolder.album;
      confidence = Math.max(confidence, 0.88);
      reasons.push('专辑目录名补全专辑');
    }
  }

  if (needYear) {
    if (input.siblingConsensus?.year) {
      year = input.siblingConsensus.year;
      confidence = Math.max(confidence, 0.97);
      reasons.push('同专辑曲目共识补全年份');
    } else if (parsedAlbumFolder.year) {
      year = parsedAlbumFolder.year;
      confidence = Math.max(confidence, 0.95);
      reasons.push('专辑目录年份提取');
    } else {
      const pathYear = YEAR_TOKEN_RE.exec(dirs.join('/'));
      if (pathYear) {
        year = Number.parseInt(pathYear[1]!, 10);
        confidence = Math.max(confidence, 0.92);
        reasons.push('路径年份提取');
      }
    }
  }

  if (!title && !artist && !album && year === undefined) return null;

  const cls = inferEditionAndClassification({
    rootPath: input.rootPath,
    relativePath: input.relativePath,
    title: title ?? input.currentTitle,
    artist: artist ?? input.currentArtist,
    album: album ?? input.currentAlbum,
  });

  const editionLabel = parsedAlbumFolder.editionLabel ?? cls.editionLabel;

  return {
    ...(title ? { title } : {}),
    ...(artist ? { artist } : {}),
    ...(album ? { album } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(cls.language ? { language: cls.language } : {}),
    ...(cls.region ? { region: cls.region } : {}),
    ...(cls.editionKind ? { editionKind: cls.editionKind } : {}),
    ...(editionLabel ? { editionLabel } : {}),
    confidence,
    reasons,
  };
}
