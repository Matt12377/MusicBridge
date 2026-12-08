import path from 'node:path';

export interface InferredTrackMetadata {
  title?: string;
  artist?: string;
  album?: string;
  year?: number;
  language?: string;
  region?: string;
  editionKind?: string;
  confidence: number;
  reasons: string[];
}

const GENERIC_FOLDER_RE = /^(?:cd\s*\d+|disc\s*\d+|disk\s*\d+|d\d+|vol\.?\s*\d+|\d{1,3}|wav|flac|dsd|sacd|ape|mp3|audio|tracks?)$/iu;
const FORMAT_BRACKET_RE = /\s*[[【(（]\s*(?:wav|flac|ape|dsd\d*|dsf|dff|sacd|mp3|alac|aiff|hi-?res|24bit|16bit|分轨|整轨|无损|母带|wav\+cue|flac\+cue|ape\+cue|qobuz|tidal|cd\d*|2cd|3cd|\d+cd|16-44|24-96|24-192)[^\]】)）]*[\]】)）]/giu;
const YEAR_TOKEN_RE = /(?:^|[^\d])((?:19[5-9]\d|20[0-2]\d))(?:$|[^\d])/u;
const GENERIC_TITLE_RE = /^(?:track\s*\d+|audio\s*track\s*\d+|cd\s*track\s*\d+|untitled)$/iu;

const LIVE_RE = /(?:演唱会|演唱會|红馆|紅館|现场|現場|live\b|concert|unplugged|mtv\s*不插电)/iu;
const AUDIOPHILE_RE = /(?:发烧|發燒|试音|試音|sacd|xrcd|k2hd|24k金碟|母盘|母帶|hifi|hi-fi|shm-cd|blu-spec|黑胶|黑膠|lpcd|hqcd)/iu;
const COMPILATION_RE = /(?:精选|精選|金曲|全集|珍藏|大全|best\s*of|greatest\s*hits|collection|anthology)/iu;

const CANTO_RE = /(?:粤语|粵語|香港|红馆|紅館|cantonese|粤\b)/iu;
const MANDO_RE = /(?:国语|國語|普通话|mandarin|台湾|台灣)/iu;
const JPKR_RE = /(?:[\u3040-\u30ff]|[\uac00-\ud7af]|日韩|日语|韩语|日本|韩国|j-?pop|k-?pop)/iu;
const WESTERN_RE = /(?:欧美|歐美|英文|english|western)/iu;

function cleanAlbumFolderName(folder: string): { album?: string; year?: number } {
  let text = folder.trim();
  if (!text) return {};
  const yearMatch = YEAR_TOKEN_RE.exec(text);
  const year = yearMatch ? Number.parseInt(yearMatch[1]!, 10) : undefined;
  // 去掉开头的年份/序号前缀如 "1994-" / "[2009] " / "05."
  text = text
    .replace(/^[\[(【]?(?:19[5-9]\d|20[0-2]\d)[\])】]?[\s._\-]+/u, '')
    .replace(/^\d{1,3}[.\s_\-]+/u, '')
    .replace(FORMAT_BRACKET_RE, '')
    .replace(/《([^》]+)》/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
  // 若目录名是 "歌手 - 专辑" 或 "歌手.专辑"，剥离前段
  const dashSplit = text.split(/\s+-\s+/u);
  if (dashSplit.length >= 2 && dashSplit[1]!.length >= 2) {
    text = dashSplit.slice(1).join(' - ').trim();
  }
  return {
    ...(text.length >= 1 && !GENERIC_FOLDER_RE.test(text) ? { album: text } : {}),
    ...(year && year >= 1950 && year <= 2030 ? { year } : {}),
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

  // 模式 "歌手 - 歌名"
  const sep = withoutTrackNo.indexOf(' - ');
  if (sep > 0 && sep < withoutTrackNo.length - 3) {
    const left = withoutTrackNo.slice(0, sep).trim();
    const right = withoutTrackNo.slice(sep + 3).trim();
    if (left.length >= 1 && left.length <= 60 && right.length >= 1 && !GENERIC_TITLE_RE.test(right)) {
      return { artist: left, title: right };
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
}): { language?: string; region?: string; editionKind?: string } {
  const full = `${input.rootPath ?? ''} ${input.relativePath} ${input.album ?? ''} ${input.title ?? ''}`;
  let editionKind: string | undefined;
  if (LIVE_RE.test(full)) editionKind = 'live';
  else if (AUDIOPHILE_RE.test(full)) editionKind = 'audiophile';
  else if (COMPILATION_RE.test(full)) editionKind = 'compilation';
  else editionKind = 'studio';

  let language: string | undefined;
  let region: string | undefined;
  if (JPKR_RE.test(full)) {
    language = /[\uac00-\ud7af]|韩/u.test(full) ? 'ko' : 'ja';
    region = 'jp-kr';
  } else if (CANTO_RE.test(full)) {
    language = 'yue';
    region = 'hk-tw';
  } else if (MANDO_RE.test(full)) {
    language = 'zh';
    region = /台湾|台灣/u.test(full) ? 'hk-tw' : 'cn';
  } else if (WESTERN_RE.test(full)) {
    language = 'en';
    region = 'western';
  } else if (/[\u4e00-\u9fff]/u.test(`${input.title ?? ''}${input.artist ?? ''}${input.album ?? ''}`)) {
    language = 'zh';
    region = 'hk-tw';
  } else if (/^[A-Za-z0-9\s\-'.,!?()&]+$/u.test(`${input.title ?? ''} ${input.artist ?? ''}`.trim())) {
    language = 'en';
    region = 'western';
  }

  return {
    ...(language ? { language } : {}),
    ...(region ? { region } : {}),
    ...(editionKind ? { editionKind } : {}),
  };
}

/**
 * 结合文件路径、文件名与同专辑目录兄弟曲目共识，确定性推断缺失的标题、艺人、专辑与年份。
 * 严格遵循 A 档（≥0.95）和 B 档（0.75–0.94）置信度分级，不猜测无依据信息。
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

  // 找出最近的有意义专辑目录与顶层艺人目录
  let albumFolder: string | undefined;
  let artistFolder: string | undefined;
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    const seg = dirs[i]!;
    if (!GENERIC_FOLDER_RE.test(seg)) {
      if (!albumFolder) albumFolder = seg;
      else if (!artistFolder) {
        artistFolder = seg;
        break;
      }
    }
  }
  // 若目录层级是 华语根下的 "艺人/专辑/曲目" 且 rootLabel 不是 "华语"（例如单艺人根），用 rootLabel
  if (!artistFolder && dirs.length >= 1 && !GENERIC_FOLDER_RE.test(dirs[0]!) && dirs[0] !== albumFolder) {
    artistFolder = dirs[0];
  }
  if (!artistFolder && input.rootLabel && !/^(?:华语|日韩|欧美|演唱会|缓冲区|roonmusic)$/iu.test(input.rootLabel)) {
    artistFolder = input.rootLabel;
  }
  if (artistFolder) {
    artistFolder = artistFolder.replace(FORMAT_BRACKET_RE, '').trim();
  }

  const parsedAlbumFolder = albumFolder ? cleanAlbumFolderName(albumFolder) : {};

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
    if (input.siblingConsensus?.artist) {
      artist = input.siblingConsensus.artist;
      confidence = Math.max(confidence, 0.98);
      reasons.push('同专辑曲目共识补全艺人');
    } else if (fromFile.artist) {
      artist = fromFile.artist;
      confidence = Math.max(confidence, 0.95);
      reasons.push('文件名解析艺人');
    } else if (artistFolder) {
      artist = artistFolder;
      confidence = Math.max(confidence, 0.88);
      reasons.push('艺人目录补全艺人');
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
      // 查整个路径中的年份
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

  return {
    ...(title ? { title } : {}),
    ...(artist ? { artist } : {}),
    ...(album ? { album } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(cls.language ? { language: cls.language } : {}),
    ...(cls.region ? { region: cls.region } : {}),
    ...(cls.editionKind ? { editionKind: cls.editionKind } : {}),
    confidence,
    reasons,
  };
}
