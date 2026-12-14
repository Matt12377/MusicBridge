import { createHash } from 'node:crypto';
import {
  MOUSA_LOCAL_CHANNELS,
  type MousaHeartSourceKind,
  type MousaLocalChannelDescriptor,
  type MousaLocalChannelId,
  type MousaLocalChannelPlaylist,
  type MousaLocalChannelTrackItem,
  type MousaRecordingSummary,
} from '@music-bridge/contracts';
import type { LocalCatalogCandidateTrack } from './local-catalog-reader.js';
import { computeRecordingIdentity } from './recording-identity.js';

// 轻量繁简归一表（覆盖华语高频歌手、专辑与语种关键词，零外部依赖）
const TRAD_TO_SIMP: Record<string, string> = {
  陳: '陈', 張: '张', 學: '学', 國: '国', 榮: '荣', 譚: '谭', 詠: '咏', 劉: '刘', 華: '华',
  鄧: '邓', 麗: '丽', 鳳: '凤', 飛: '飞', 費: '费', 羅: '罗', 齊: '齐', 趙: '赵', 傳: '传',
  龍: '龙', 飄: '飘', 韓: '韩', 寶: '宝', 儀: '仪', 葦: '苇', 孫: '孙', 倫: '伦', 蕭: '萧',
  亞: '亚', 軒: '轩', 靜: '静', 楊: '杨', 冪: '幂', 嬅: '嬅', 兒: '儿', 謝: '谢', 鋒: '锋',
  許: '许', 漢: '汉', 關: '关', 蘇: '苏', 鄭: '郑', 呂: '吕', 黃: '黄', 凱: '凯', 鄺: '邝',
  雲: '云', 偉: '伟', 傑: '杰', 強: '强', 嫻: '娴', 憶: '忆', 蓮: '莲', 艷: '艳', 葉: '叶',
  盧: '卢', 區: '区', 達: '达', 鍾: '钟', 鎮: '镇', 濤: '涛', 溫: '温', 衛: '卫', 蘭: '兰',
  麥: '麦', 吳: '吴', 藍: '蓝', 連: '连', 詩: '诗', 謙: '谦', 粵: '粤', 語: '语', 臺: '台',
  灣: '湾', 樂: '乐', 團: '团', 隊: '队', 廣: '广', 仲: '仲', 綺: '绮', 貞: '贞', 懸: '悬',
  嶽: '岳', 曉: '晓', 萬: '万', 瑩: '莹', 潔: '洁', 嵐: '岚', 濱: '滨', 倉: '仓', 聖: '圣',
  澤: '泽', 讓: '让', 師: '师', 風: '风', 東: '东', 時: '时', 彈: '弹', 權: '权', 勳: '勋',
  瓔: '璎', 鵬: '鹏', 瑪: '玛', 樹: '树', 鈞: '钧', 竇: '窦', 紅: '红', 歡: '欢', 鈺: '钰',
  靚: '靓', 穎: '颖', 彥: '彦', 瀧: '泷', 傳奇: '传奇', 計劃: '计划', 褲: '裤', 維: '维',
  緯: '纬', 輪: '轮', 龐: '庞', 莊: '庄', 演: '演', 唱: '唱', 會: '会', 實: '实', 況: '况',
  發: '发', 燒: '烧', 試: '试', 碟: '碟', 膠: '胶', 錄: '录', 專: '专', 輯: '辑', 選: '选',
  經: '经', 歷: '历', 舊: '旧', 夢: '梦', 愛: '爱', 戀: '恋', 情: '情', 歲: '岁', 島: '岛',
  獨: '独', 聽: '听', 聲: '声', 響: '响', 雙: '双', 勁: '劲', 館: '馆', 巡: '巡', 迴: '回',
  單: '单', 獨唱: '独唱', 親: '亲', 緣: '缘', 離: '离', 傷: '伤', 淚: '泪', 憶蓮: '忆莲',
  張敬: '张敬', 駒: '驹',
};

function foldTraditional(input: string): string {
  let out = '';
  for (const ch of input) {
    out += TRAD_TO_SIMP[ch] ?? ch;
  }
  return out;
}

function normKey(value: string): string {
  return foldTraditional(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_()[\]【】（）·•.,'"!?/&+]+/gu, '')
    .trim();
}

function makeArtistSet(names: readonly string[]): ReadonlySet<string> {
  return new Set(names.map(normKey).filter(Boolean));
}

// 粤语核心艺人（以粤语为主，同样归入港台流行）
const CANTOPOP_PRIMARY_ARTISTS = makeArtistSet([
  'beyond', '黄家驹', '张国荣', '谭咏麟', '徐小凤', '陈百强', '陈慧娴', '林子祥', '李克勤',
  '张敬轩', '彭羚', '草蜢', '区瑞强', '曲瑞强', '梅艳芳', '罗文', '甄妮', '许冠杰', '关正杰',
  '叶倩文', '叶丽仪', '陈慧琳', '杨千嬅', '容祖儿', '古巨基', '许志安', '谢霆锋', '梁汉文',
  '卢冠廷', '达明一派', '黄耀明', '太极', '太极乐队', '林峯', '侧田', '卫兰', '谢安琪', '麦浚龙',
  '泳儿', '关心妍', '苏永康', '郑中基', '吕方', '关淑怡', '周慧敏', '汤宝如', '黎瑞恩', '刘小慧',
  '王馨平', '吴雨霏', 'twins', '软硬天师', '夏韶声', '蔡枫华', '钟镇涛', '温拿', '温拿乐队',
  '邝美云', '陈松伶', '郑伊健', '陈小春', '梁朝伟', '黄凯芹', '杜德伟', '蓝奕邦', '周柏豪',
  '连诗雅', '林家谦', '陈柏宇', '洪卓立', '林欣彤', '蔡国权', '雷安娜', '徐小鳳', '林忆莲',
  '卢巧音', '梁咏琪', '薛凯琪', '何韵诗', '张智霖', '张卫健', '林保怡', '郑少秋', '汪明荃',
]);

// 港台双语天王天后（均归入港台流行；按专辑/路径/歌词线索再细分粤语与国语）
const HK_BILINGUAL_ARTISTS = makeArtistSet([
  '张学友', '刘德华', '黎明', '郭富城', '王菲', '林忆莲', '郑秀文', '陈奕迅', '莫文蔚',
  '梁咏琪', '方大同', '邓紫棋', 'gem', '王杰', '叶倩文', '林子祥', '杜德伟', '苏永康', '郑中基',
]);

// 台湾/新马港台流行国语核心艺人（同时归入港台流行 + 国语精选）
const TW_SG_POP_ARTISTS = makeArtistSet([
  '邓丽君', '周华健', '张信哲', '张惠妹', '王杰', '林俊杰', '孙燕姿', '五月天', 'she', 's.h.e',
  '孟庭苇', '张清芳', '蔡幸娟', '龙飘飘', '韩宝仪', '周杰伦', '陶喆', '王力宏', '蔡依林',
  '萧亚轩', '梁静茹', '刘若英', '范玮琪', '张韶涵', '杨丞琳', '田馥甄', '林宥嘉', '萧敬腾',
  '李宗盛', '罗大佑', '齐秦', '齐豫', '蔡琴', '凤飞飞', '费玉清', '姜育恒', '童安格', '赵传',
  '伍佰', '张宇', '游鸿明', '熊天平', '迪克牛仔', '动力火车', '任贤齐', '苏慧伦', '辛晓琪',
  '万芳', '潘越云', '陈淑桦', '林慧萍', '黄莺莺', '苏芮', '叶启田', '高胜美', '李翊君', '卓依婷',
  '林志炫', '优客李林', '张雨生', '郑智化', '小虎队', '吴奇隆', '苏有朋', '林志颖', '金城武',
  '徐怀钰', '范晓萱', '许茹芸', '许美静', '陈洁仪', '阿杜', '蔡健雅', '戴佩妮', '光良', '品冠',
  '无印良品', 'fir', '飞儿乐团', '信乐团', '苏打绿', '韦礼安', '卢广仲', '周兴哲', '陈绮贞',
  '张悬', '潘玮柏', '罗志祥', '飞轮海', '周传雄', '小刚', '庾澄庆', '黄小琥', '彭佳慧', '顺子',
  '江美琪', '温岚', '徐佳莹', 'alin', '黄丽玲', '张震岳', '伍思凯', '林隆璇', '高明骏', '杨林',
  '方季惟', '潘美辰', '陈明真', '裘海正', '伊能静', '千百惠', '林淑容', '罗时丰', '杨宗纬', '阿桑',
  '张镐哲', '巫启贤', '周治平', '黄品源', '林忆莲', '叶欢', '金瑞瑶', '陈升', '黄安', '郑怡',
  '王识贤', '翁立友', '江蕙', '詹雅雯', '蔡小虎', '甄秀珍', '刘文正', '尤雅', '青山', '姚苏蓉',
]);

// 内地国语/发烧人声核心艺人（归入国语精选，不误入港台流行）
const MAINLAND_MANDOPOP_ARTISTS = makeArtistSet([
  '姚璎格', '童丽', '孙露', '赵鹏', '陈洁丽', '降央卓玛', '刀郎', '许巍', '朴树', '汪峰',
  '郑钧', '窦唯', '黑豹', '唐朝', '崔健', '那英', '韩红', '田震', '孙楠', '刘欢', '毛阿敏',
  '杨钰莹', '毛宁', '李健', '赵雷', '毛不易', '薛之谦', '周深', '张杰', '张靓颖', '李宇春',
  '胡彦斌', '许嵩', '汪苏泷', '徐良', '凤凰传奇', '羽泉', '水木年华', '老狼', '叶蓓', '陈粒',
  '房东的猫', '万能青年旅店', '痛仰', '新裤子', '逃跑计划', '好妹妹', '郁可唯', '谭维维', '袁娅维',
  '华晨宇', '李荣浩', '黑鸭子', '龚玥', '雷婷', '谭艳', '王晰', '云飞', '乌兰图雅', '腾格尔',
  '张碧晨', '黄绮珊', '沙宝亮', '陈明', '林依轮', '解晓东', '屠洪刚', '蔡国庆', '满文军',
  '庞龙', '郑源', '冷漠', '欢子', '六哲', '庄心妍', '陈瑞', '司徒兰芳', '侃侃', '马条', '宋冬野',
  '李志', '郭顶', '陈雪凝', '任然', '程响', '海来阿木', '张玮伽', '周虹', '王闻', '小娟',
]);

// 日韩核心艺人
const JP_KR_ARTISTS = makeArtistSet([
  '中岛美雪', '中島みゆき', '玉置浩二', '安全地带', '安全地帯', '坂井泉水', 'zard', '久石让',
  '宇多田光', '滨崎步', '仓木麻衣', '安室奈美惠', '山口百惠', '松田圣子', '中森明菜', '工藤静香',
  '酒井法子', '小田和正', '德永英明', '谷村新司', '五轮真弓', '桑田佳祐', '南天群星', 'xjapan',
  'glay', 'larcenciel', 'mrchildren', 'spitz', 'bz', '米津玄师', 'yoasobi', 'aimyon', 'radwimps',
  'oneokrock', '藤井风', '椎名林檎', 'aiko', '中岛美嘉', '幸田来未', '平井坚', '福山雅治', '岚',
  'arashi', 'smap', '坂本龙一', '喜多郎', '宗次郎', '神思者', 'sens', '手嶌葵', '小野丽莎', 'lisaono',
  'iu', '李知恩', 'bigbang', 'blackpink', 'bts', '防弹少年团', 'exo', 'twice', '少女时代',
  'girlsgeneration', 'superjunior', '东方神起', 'tvxq', 'shinee', 'redvelvet', 'aespa', 'newjeans',
  'ive', 'seventeen', 'straykids', 'taeyeon', '金泰妍', 'gdragon', '权志龙', 'psy', '申升勋',
  '李贞贤', '白智英', '金钟国', '成始璄', 'boa', '宝儿', 'rain', '李孝利', '张娜拉', '泽野弘之',
]);

// 亚洲艺人的拉丁艺名（用于欧美频道防误判）
const ASIAN_LATIN_STAGE_NAMES = makeArtistSet([
  'beyond', 'she', 'twins', 'fir', 'gem', 'alin', 'fayewong', 'jackycheung', 'andylau',
  'lesliecheung', 'leonlai', 'aaronkwok', 'alantam', 'easonchan', 'jaychou', 'jjlin',
  'stefaniesun', 'mayday', 'sandylam', 'sammicheng', 'priscillachan', 'hackenlee', 'hinscheung',
  'joeyyung', 'miriamyeung', 'kellychen', 'karenmok', 'gigileung', 'khalilfong', 'davidtao',
  'leehom', 'wangleehom', 'jolintsai', 'elvahsiao', 'fishleong', 'teresateng', 'anitamui',
  'dannychan', 'georgelam', 'paulatsui', 'sallyyeh', 'vivianchow', 'cassphang', 'grasshopper',
  'emilchau', 'jeffchang', 'amei', 'wubai', 'harlemyu', 'sodagreen', 'zard', 'yoasobi',
  'radwimps', 'bts', 'exo', 'iu', 'blackpink', 'bigbang', 'twice', 'aespa', 'newjeans',
  'ive', 'boa', 'psy', 'tvxq', 'shinee', 'glay', 'spitz', 'xjapan', 'oneokrock', 'mrchildren',
  'arashi', 'smap', 'lisaono', 'aiko', 'aimyon', 'taeyeon', 'gdragon', 'rain', 'boys',
]);

// 发烧人声/试音代表艺人
const AUDIOPHILE_ARTISTS = makeArtistSet([
  '姚璎格', '童丽', '蔡琴', '区瑞强', '曲瑞强', '陈洁丽', '孙露', '赵鹏', '徐小凤',
  '降央卓玛', '黑鸭子', '龚玥', '雷婷', '谭艳', '王晰', '张玮伽', '周虹', '王闻', '陈百强',
]);

// Exclude Katakana middle dot `・` (\u30FB) and prolonged mark `ー` (\u30FC) from kana detection
const RE_KANA = /[\u3041-\u3096\u30a1-\u30f6]/u;
const RE_HANGUL = /[\uac00-\ud7af]/u;
const RE_HAN = /[\u4e00-\u9fff]/u;
const RE_LATIN_WORD = /[a-z]{2,}/iu;
const RE_CANTONESE_CHAR = /[嘅喺唔冇咁佢啲咗嚟睇瞓嘢諗搵講邊度幾多靚]/u;
const RE_CANTONESE_MARK = /(粤语|粵語|cantonese|粤版|粵版|红馆|紅館|劲歌|勁歌|香港首版|香港版|港版)/iu;
const RE_MANDARIN_MARK = /(国语|國語|普通话|普通話|mandarin|国版|國版|台湾首版|台灣首版|台版|滚石|滾石|飞碟|飛碟|福茂)/iu;
const RE_HK_TW_MARK = /(港台|香港|台湾|臺灣|港版|台版|宝丽金|寶麗金|新艺宝|新藝寶|滚石|滾石|飞碟|飛碟|华星|華星|上华|上華)/iu;
const RE_PRESSING_NOISE = /(?:日本(?:本土|限量|首|头|頭|复刻|復刻|金碟|东芝|東芝|天龙|天龍|三洋|索尼|三菱|压片|壓片|压盘|壓盤|母带|母帶|原版|版|k2hd|sacd|xrcd|shm|hqcd|sony|jvc|toshiba|denon|sanyo)[^\s\]】)）\/]*|韩德银圈版?|韩国版|韓國版)/giu;
const RE_JP_KR_PATH = /((?:^|\/)(?:日韩|日韓|日本|韩国|韓國|日语|日語|韩语|韓語)(?:\/|$)|j-?pop|k-?pop|japanese|korean|anime)/iu;
const RE_WESTERN_PATH = /(欧美|歐美|英文|英语|英語|western|english|billboard|grammy)/iu;
const RE_LIVE_MARK = /(演唱会|演唱會|live|unplugged|音乐会|音樂會|现场|現場|in\s*concert|拉阔|拉闊|红馆|紅館|巡回|巡迴|实况|實況|告别|告別|acoustics?\s*live)/iu;
const RE_AUDIOPHILE_MARK = /(sacd|xr?cd|hdcd|dxd|dsd|hqcd|k2hd|lpcd|母带|母帶|试音|試音|发烧|發燒|金碟|黑胶|黑膠|24bit|96khz|192khz|hi-?res|雨果|柏菲|瑞鸣|瑞鳴|妙音|风林|風林|天艺|天藝)/iu;
const RE_CLASSICAL_PATH = /(?:^|\/)(?:古典|classical|交响|交響|室内乐|室內樂|协奏曲|協奏曲)(?:\/|$)/iu;
const RE_STRICT_CLASSICAL_WORK = /(?:\b(?:beethoven|mozart|bach|chopin|tchaikovsky|mahler|vivaldi|rachmanin\w*|debussy|brahms|schubert|liszt|haydn|handel|dvorak|prokofiev|shostakovich|mendelssohn|ravel|stravinsky|corelli|schumann|wagner|sibelius|paganini|puccini|verdi|berlioz|elgar|bruckner|saint-sa[eë]ns|scarlatti|telemann|albinoni|pachelbel|respighi|bart[oó]k|symphony\s+no\.|piano\s+concerto|violin\s+concerto|cello\s+concerto|piano\s+sonata|string\s+quartet|philharmonic|chamber\s+orchestra|sinfonia)\b|\b(?:bwv|op\.|rv|wq\.?|hob\.|k\.|d\.)\s*\d+|贝多芬|莫扎特|巴赫|柴可夫斯基|马勒|维瓦尔第|拉赫玛尼诺夫|德彪西|勃拉姆斯|舒伯特|李斯特|海顿|亨德尔|德沃夏克|科莱里|舒曼|瓦格纳|斯特拉文斯基|肖斯塔科维奇|门德尔松|拉威尔|西贝柳斯|帕格尼尼|威尔第|普契尼|布鲁克纳)/iu;
const RE_NON_CLASSICAL_POLLUTION = /(?:アニメ|サントラ|サウンドトラック|soundtrack|original\s*score|\bost\b|劇場版|tv\s*animation|电影原声|電影原聲|游戏原声|遊戲原聲|午夜剧院|中国人中国心|超级精装|經典金曲|经典金曲|钢琴精选集|鋼琴精選集|演唱会|演唱會|音乐会|音樂會|金曲)/iu;
const RE_OTHER_POP_ROOT_PATH = /(?:^|\/)(?:华语|華語|日韩|日韓|爵士|纯音乐|純音樂)(?:\/|$)/iu;
const RE_JAZZ_PATH = /(?:^|\/)(?:爵士|jazz|bossa\s*nova|swing|bebop)(?:\/|$)/iu;
const RE_JAZZ_META = /(jazz|bossa\s*nova|quartet|trio|quintet|saxophone|blue\s*note|verve|miles\s*davis|bill\s*evans|chet\s*baker|john\s*coltrane|stan\s*getz|ella\s*fitzgerald|nina\s*simone|diana\s*krall|norah\s*jones|lisa\s*ono|joanna\s*wang|susan\s*wong|小野丽莎|王若琳|爵士)/iu;
const JAZZ_CROSSOVER_ASIAN_ARTISTS = makeArtistSet(['王若琳', 'joannawang', '小野丽莎', 'lisaono', 'susanwong']);
const RE_INSTRUMENTAL_PATH = /(?:^|\/)(?:纯音乐|純音樂|轻音乐|輕音樂|器乐|器樂|new\s*age|instrumental|钢琴|鋼琴|古筝|古箏|二胡)(?:\/|$)/iu;
const RE_LATE_NIGHT_META = /(深夜|夜曲|晚安|微醺|unplugged|不插电|不插電|nocturne|lullaby|midnight|after\s*hours)/iu;

export interface LocalChannelClassification {
  matched: boolean;
  confidence: number;
  signals: string[];
  reasonText: string;
}

export function getLocalChannelDescriptor(channelId: MousaLocalChannelId): MousaLocalChannelDescriptor {
  return MOUSA_LOCAL_CHANNELS.find(c => c.id === channelId) ?? MOUSA_LOCAL_CHANNELS[0]!;
}

export function classifyTrackForLocalChannel(
  track: LocalCatalogCandidateTrack,
  channelId: MousaLocalChannelId,
): LocalChannelClassification {
  const artistList = track.artists.map(a => a.trim()).filter(Boolean);
  const artistKeys = artistList.map(normKey).filter(Boolean);
  const fullPath = `${track.rootPath ?? ''}/${track.relativePath ?? ''}`;
  const album = track.album ?? '';
  const title = track.title ?? '';
  const metaText = `${title} ${album} ${artistList.join(' ')}`;
  const allText = `${metaText} ${fullPath}`;

  const hasAnyArtist = (set: ReadonlySet<string>): boolean =>
    artistKeys.some(k => set.has(k))
    || artistKeys.some(k => {
      for (const entry of set) {
        if (entry.length >= 2 && (k === entry || (k.length <= entry.length + 3 && k.includes(entry)))) {
          return true;
        }
      }
      return false;
    });

  const isCantoPrimary = hasAnyArtist(CANTOPOP_PRIMARY_ARTISTS);
  const isHkBilingual = hasAnyArtist(HK_BILINGUAL_ARTISTS);
  const isTwSg = hasAnyArtist(TW_SG_POP_ARTISTS);
  const isMainland = hasAnyArtist(MAINLAND_MANDOPOP_ARTISTS);
  const isJpKrArtist = hasAnyArtist(JP_KR_ARTISTS);
  const isAsianLatin = hasAnyArtist(ASIAN_LATIN_STAGE_NAMES);
  const isAudiophileArtist = hasAnyArtist(AUDIOPHILE_ARTISTS);

  const hasKana = RE_KANA.test(metaText);
  const hasHangul = RE_HANGUL.test(metaText);
  const hasHan = RE_HAN.test(metaText);
  const hasCantoChar = RE_CANTONESE_CHAR.test(title) || RE_CANTONESE_CHAR.test(album);
  const hasCantoMark = RE_CANTONESE_MARK.test(allText);
  const hasMandarinMark = RE_MANDARIN_MARK.test(allText);
  const hasHkTwMark = RE_HK_TW_MARK.test(allText);

  const govGenre = track.primaryGenre;
  const govLang = track.language;
  const semTags = track.semanticTags ?? [];
  const hasSem = (tag: string): boolean => semTags.includes(tag);
  const vocalType = track.vocalType ?? 'unknown';
  const dr = track.dynamicRangeDb;
  const isDrOutlier = dr !== undefined && dr >= 35;

  const signals: string[] = [];

  switch (channelId) {
    case 'hk-tw-pop': {
      let score = 0;
      if (isTwSg) { score += 1.0; signals.push('港台经典歌手'); }
      if (isHkBilingual) { score += 1.0; signals.push('港台双语代表'); }
      if (isCantoPrimary) { score += 0.9; signals.push('香港乐坛经典'); }
      if (hasHkTwMark && !isMainland && !isJpKrArtist) { score += 0.65; signals.push('港台版次/厂牌'); }
      if (govGenre === 'classical' || govGenre === 'jazz') score = 0;
      if (govLang === 'ja' || govLang === 'ko' || govLang === 'en' || govLang === 'eu-other' || govLang === 'instrumental') {
        if (!isTwSg && !isHkBilingual && !isCantoPrimary) score = 0;
      }
      if (isMainland && !isTwSg && !isHkBilingual && !isCantoPrimary) score = 0;
      if (hasKana || hasHangul || isJpKrArtist) score = 0;
      if (score <= 0) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: `${signals[0] ?? '港台流行'} · ${badge}`,
      };
    }

    case 'cantopop': {
      let score = 0;
      if (govLang === 'zh-yue' || (govLang as string | undefined) === 'yue') {
        score += 0.95;
        signals.push('治理语种 · 粤语');
      }
      if (hasCantoChar) { score += 1.0; signals.push('粤语词韵'); }
      if (hasCantoMark) { score += 0.85; signals.push('粤语/港版标注'); }
      if (isCantoPrimary) {
        if (!hasMandarinMark) {
          score += 0.95;
          signals.push('粤语代表艺人');
        }
      } else if (isHkBilingual) {
        if (hasCantoMark || hasCantoChar) {
          score += 0.95;
          signals.push('香港歌手粤语版');
        } else if (!hasMandarinMark && govLang !== 'zh-cmn') {
          score += 0.55;
          signals.push('香港经典乐坛');
        }
      }
      if ((hasMandarinMark || govLang === 'zh-cmn') && !hasCantoChar && !/粤|粵|cantonese/iu.test(title + album) && govLang !== 'zh-yue') {
        score = 0;
      }
      if (govLang === 'ja' || govLang === 'ko' || govLang === 'en' || govLang === 'instrumental') score = 0;
      if (hasKana || hasHangul || isJpKrArtist) score = 0;
      if (score < 0.55) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: `${signals[0] ?? '粤语经典'} · ${badge}`,
      };
    }

    case 'mandopop': {
      let score = 0;
      if (govLang === 'zh-cmn' && govGenre !== 'classical' && vocalType !== 'instrumental') {
        score += 0.95;
        signals.push('治理语种 · 国语');
      }
      if (hasMandarinMark) { score += 0.95; signals.push('国语版标注'); }
      if (isMainland) { score += 0.95; signals.push('华语国语艺人'); }
      if (isTwSg) { score += 0.9; signals.push('港台国语经典'); }
      if (isHkBilingual && (hasMandarinMark || govLang === 'zh-cmn')) { score += 0.9; signals.push('双语艺人国语名作'); }
      // 兜底：包含中文曲名/专辑、非日韩、非纯粤语艺人/特征词
      if (score === 0 && hasHan && !hasKana && !hasHangul && !hasCantoChar && !hasCantoMark && !isCantoPrimary && !isHkBilingual && !isJpKrArtist && govGenre !== 'classical' && vocalType !== 'instrumental') {
        score = 0.55;
        signals.push('华语本地曲目');
      }
      if (govLang === 'zh-yue' || (govLang as string | undefined) === 'yue' || govLang === 'ja' || govLang === 'ko' || govLang === 'en' || govLang === 'instrumental') {
        score = 0;
      }
      if (govGenre === 'classical') score = 0;
      if (hasCantoChar || (hasCantoMark && !hasMandarinMark && govLang !== 'zh-cmn')) score = 0;
      if (isCantoPrimary && !hasMandarinMark && govLang !== 'zh-cmn') score = 0;
      if (hasKana || hasHangul || isJpKrArtist) score = 0;
      if (score < 0.55) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: `${signals[0] ?? '国语精选'} · ${badge}`,
      };
    }

    case 'jp-kr': {
      let score = 0;
      if (govLang === 'ja') { score += 0.95; signals.push('治理语种 · 日语'); }
      if (govLang === 'ko') { score += 0.95; signals.push('治理语种 · 韩语'); }
      if (hasKana) { score += 1.0; signals.push('日语原盘'); }
      if (hasHangul) { score += 1.0; signals.push('韩语原盘'); }
      if (isJpKrArtist) { score += 0.95; signals.push('日韩代表艺人'); }
      if (RE_JP_KR_PATH.test(fullPath.replace(RE_PRESSING_NOISE, ' ')) && !/(?:^|\/)(?:华语|華語|国语|國語|粤语|粵語)(?:\/|$)/iu.test(fullPath) && !isCantoPrimary && !isHkBilingual && !isTwSg && !isMainland) {
        score += 0.85;
        signals.push('日韩目录');
      }
      // 避免把港台歌手的“日本压盘限量版 SACD”误判进日韩（除非曲名含假名或治理语种已确认为日/韩）
      if ((isCantoPrimary || isHkBilingual || isTwSg || isMainland) && !hasKana && !hasHangul && govLang !== 'ja' && govLang !== 'ko') {
        score = 0;
      }
      if (score < 0.7) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: `${signals[0] ?? '日韩精选'} · ${badge}`,
      };
    }

    case 'western': {
      let score = 0;
      const inWesternPath = RE_WESTERN_PATH.test(fullPath);
      const isPureLatinMeta = !hasHan && !hasKana && !hasHangul && RE_LATIN_WORD.test(title) && RE_LATIN_WORD.test(artistList.join(' '));
      if (inWesternPath) { score += 0.95; signals.push('欧美曲库目录'); }
      if ((govLang === 'en' || govLang === 'eu-other') && govGenre !== 'classical') {
        score += 0.88;
        signals.push('治理语种 · 欧美');
      }
      if (isPureLatinMeta && !isAsianLatin) { score += 0.85; signals.push('英文原声曲目'); }
      // 即使在华语库里，纯英文标题+非已知亚洲歌手英文名，也收录（排除中文伴奏/器乐编号如 Track 01）
      if (/^(track|disc|cd)\s*\d+$/iu.test(title.trim())) score = 0;
      if (govGenre === 'classical') score = 0;
      if (isAsianLatin || isCantoPrimary || isHkBilingual || isTwSg || isMainland || isJpKrArtist) {
        if (!inWesternPath) score = 0;
      }
      if (hasHan || hasKana || hasHangul) {
        if (!inWesternPath) score = 0;
      }
      if (score < 0.7) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: `${signals[0] ?? '欧美精选'} · ${badge}`,
      };
    }

    case 'live-audiophile': {
      if (isDrOutlier) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      let score = 0;
      const isLive = RE_LIVE_MARK.test(allText);
      const isAudiophile = RE_AUDIOPHILE_MARK.test(allText);
      const fmt = (track.audioFormat ?? '').toUpperCase();
      const isHiResFmt = fmt === 'DSF' || fmt === 'DFF' || fmt === 'DSD' || fmt === 'WAV' || fmt === 'AIFF';
      if (isLive) { score += 0.95; signals.push('演唱会实况 Live'); }
      if (isAudiophile) { score += 0.95; signals.push('发烧母带 / SACD·XRCD'); }
      if (isAudiophileArtist) { score += 0.75; signals.push('人声试音代表'); }
      if (hasSem('live_concert')) { score += 0.85; signals.push('CLAP 现场实况'); }
      if (hasSem('audiophile_vocal')) { score += 0.85; signals.push('CLAP 人声试音'); }
      if (hasSem('studio_hifi') && (isHiResFmt || (dr !== undefined && dr >= 13.5))) {
        score += 0.8;
        signals.push('CLAP 发烧录音室');
      }
      if (dr !== undefined && dr >= 14.0 && score > 0) {
        score += 0.15;
        signals.push(`高动态 DR ${dr.toFixed(1)}`);
      }
      if (isHiResFmt && score > 0) { score += 0.15; signals.push(`高规格 ${fmt}`); }
      if (score < 0.7) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel;
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: badge ? `${signals[0] ?? '发烧母带'} · ${badge}` : `${signals.slice(0, 2).join(' · ')}`,
      };
    }

    case 'golden-8090': {
      if (isDrOutlier) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      let year = track.year;
      if (year === undefined) {
        const yearMatch = /(?:^|[^\d])(198\d|199\d)(?:[^\d]|$)/u.exec(`${album} ${track.relativePath ?? ''}`);
        if (yearMatch) year = Number.parseInt(yearMatch[1]!, 10);
      }
      if (year === undefined || year < 1980 || year > 1999) {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }
      const decadeLabel = year < 1990 ? `${year} · 80 年代金曲` : `${year} · 90 年代金曲`;
      signals.push(decadeLabel);
      if (track.editionLabel) signals.push(track.editionLabel);
      else if (track.audioFormat) signals.push(`本地 ${track.audioFormat}`);
      return {
        matched: true,
        confidence: track.year !== undefined ? 1.0 : 0.85,
        signals,
        reasonText: signals.join(' · '),
      };
    }

    case 'classical': {
      if (isDrOutlier) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const inClassicalDir = RE_CLASSICAL_PATH.test(fullPath);
      if (inClassicalDir) {
        signals.push('古典曲库目录');
        if (hasSem('strings_orch')) signals.push('弦乐交响');
        else if (hasSem('piano_focus')) signals.push('钢琴独奏');
        const badge = track.editionLabel || (dr !== undefined && dr >= 14 ? `DR ${dr.toFixed(1)}` : track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
        return {
          matched: true,
          confidence: 1.0,
          signals,
          reasonText: `${signals.slice(0, 2).join(' · ')} · ${badge}`,
        };
      }

      // 严禁华语/日韩流行歌手、动漫/影视/游戏 OST 借脏 ID3 标签混入古典频道
      if (isCantoPrimary || isHkBilingual || isTwSg || isMainland || isJpKrArtist || isAsianLatin) {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }
      if (RE_NON_CLASSICAL_POLLUTION.test(allText)) {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }
      if (govGenre && govGenre !== 'classical') {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }

      const hasStrictWork = RE_STRICT_CLASSICAL_WORK.test(allText);
      const inOtherPopRoot = RE_OTHER_POP_ROOT_PATH.test(fullPath);
      // 位于 /华语 /日韩 /爵士 /纯音乐 目录下的曲目，必须明确命中西方严肃古典作曲家或作品编号才允许收录
      if (inOtherPopRoot && !hasStrictWork) {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }

      let score = 0;
      if (hasStrictWork) { score += 0.9; signals.push('古典作曲家/作品编号'); }
      if (govGenre === 'classical' && !inOtherPopRoot) { score += 0.85; signals.push('治理流派 · 古典'); }
      if (hasSem('strings_orch') && vocalType === 'instrumental' && score > 0) {
        score += 0.1;
        signals.push('CLAP 弦乐交响');
      }
      if (score < 0.85) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (dr !== undefined && dr >= 14 ? `DR ${dr.toFixed(1)}` : track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(0.92, score),
        signals,
        reasonText: `${signals[0] ?? '古典音乐'} · ${badge}`,
      };
    }

    case 'jazz': {
      if (isDrOutlier) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const inJazzDir = RE_JAZZ_PATH.test(fullPath);
      if (inJazzDir) {
        signals.push('爵士曲库目录');
        if (hasSem('jazz_ensemble')) signals.push('CLAP 爵士编制');
        const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
        return {
          matched: true,
          confidence: 1.0,
          signals,
          reasonText: `${signals.slice(0, 2).join(' · ')} · ${badge}`,
        };
      }
      if (govGenre === 'classical' || govGenre === 'hiphop_rap' || hasSem('rock_band')) {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }
      const isKnownJazzCrossover = hasAnyArtist(JAZZ_CROSSOVER_ASIAN_ARTISTS);
      const hasJazzMeta = RE_JAZZ_META.test(metaText);
      // 严禁华语/日韩普通老歌借脏 ID3「Jazz」标签混入爵士频道（保留明确爵士跨界艺人如王若琳/小野丽莎）
      if ((isCantoPrimary || isHkBilingual || isTwSg || isMainland || isJpKrArtist) && !isKnownJazzCrossover && !/jazz|bossa\s*nova|爵士/iu.test(`${title} ${album}`)) {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }
      let score = 0;
      if (govGenre === 'jazz') { score += 0.92; signals.push('治理流派 · 爵士'); }
      if (hasJazzMeta) { score += 0.85; signals.push('爵士乐手/厂牌'); }
      if (hasSem('jazz_ensemble') && !hasSem('rock_band')) {
        score += 0.8;
        signals.push('CLAP 爵士编制');
      }
      if (score < 0.78) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(0.94, score),
        signals,
        reasonText: `${signals[0] ?? '爵士精选'} · ${badge}`,
      };
    }

    case 'instrumental': {
      if (isDrOutlier) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      // 严禁人声演唱混入纯音乐频道
      if (vocalType === 'female_vocal' || vocalType === 'male_vocal' || vocalType === 'choir_duet') {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }
      let score = 0;
      if (govLang === 'instrumental') { score += 0.95; signals.push('治理语种 · 纯器乐'); }
      if (govGenre === 'instrumental_newage_electronic') { score += 0.9; signals.push('纯音乐 / 新世纪'); }
      if (RE_INSTRUMENTAL_PATH.test(fullPath)) { score += 0.95; signals.push('纯音乐目录'); }
      if (vocalType === 'instrumental' || hasSem('instrumental')) {
        if (hasSem('piano_focus')) { score += 0.85; signals.push('CLAP 钢琴器乐'); }
        else if (hasSem('acoustic_guitar') || hasSem('unplugged')) { score += 0.82; signals.push('CLAP 原声器乐'); }
        else if (govGenre !== 'classical') { score += 0.8; signals.push('CLAP 纯器乐'); }
      }
      if (score < 0.75) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: `${signals[0] ?? '纯音乐'} · ${badge}`,
      };
    }

    case 'late-night': {
      if (isDrOutlier) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      if (hasSem('upbeat_groove') || hasSem('rock_band') || hasSem('electronic_synth') || govGenre === 'hiphop_rap') {
        return { matched: false, confidence: 0, signals: [], reasonText: '' };
      }
      let score = 0;
      if (hasSem('late_night')) { score += 0.95; signals.push('CLAP 深夜静听'); }
      if (hasSem('warm_healing')) { score += 0.55; signals.push('温暖抒情'); }
      if (hasSem('audiophile_vocal')) { score += 0.3; signals.push('亲近人声'); }
      if (hasSem('unplugged') || hasSem('piano_focus') || hasSem('jazz_ensemble')) {
        score += 0.25;
        signals.push(hasSem('jazz_ensemble') ? '微醺爵士' : hasSem('piano_focus') ? '柔美钢琴' : '不插电原声');
      }
      if (score === 0 && RE_LATE_NIGHT_META.test(metaText)) {
        score = 0.75;
        signals.push('深夜氛围曲目');
      }
      if (score < 0.75) return { matched: false, confidence: 0, signals: [], reasonText: '' };
      const badge = track.editionLabel || (dr !== undefined && dr >= 12 ? `DR ${dr.toFixed(1)}` : track.audioFormat ? `本地 ${track.audioFormat}` : '本地无损');
      return {
        matched: true,
        confidence: Math.min(1, score),
        signals,
        reasonText: `${signals.slice(0, 2).join(' · ')} · ${badge}`,
      };
    }
  }
}

const AUDIOPHILE_PRESSING_TIER1_RE = /(?:黑胶|黑膠|母带|母帶|母盘|k2hd|xrcd|sacd|24k金碟|t113|银圈|銀圈|胶圈|膠圈|shm-cd|lpcd|hqcd|首版|头版|頭版|日本限量版)/iu;
const AUDIOPHILE_HIRES_RE = /(?:hi-?res|24[\s-]*192|24[\s-]*96|24[\s-]*88|24bit)/iu;
const AUDIOPHILE_PRESSING_TIER2_RE = /(?:第二版|复刻|復刻|remaster(?:ed)?|珍藏|限量)/iu;

/**
 * 发烧友多版本优选权重：
 * 同一首歌存在多个本地版本时（如 林忆莲《0》香港限量黑胶版 WAV vs Hi-Res 24-96 FLAC vs 普通 FLAC），
 * 严格按用户偏好排序：WAV 原盘/母带 > DSD > AIFF > Hi-Res FLAC > 普通 FLAC > 有损；
 * 同格式内再优先黑胶母带/K2HD/24K金碟/首版/Hi-Res。
 */
export function audiophileEditionPriority(track: {
  audioFormat?: string | undefined;
  editionLabel?: string | undefined;
  album?: string | undefined;
  relativePath?: string | undefined;
  isPinnedPrimary?: boolean | undefined;
}): number {
  const fmt = (track.audioFormat ?? '').toUpperCase();
  let base = 5;
  if (fmt === 'WAV' || fmt === 'WAVE') base = 50;
  else if (fmt === 'DSF' || fmt === 'DFF' || fmt === 'DSD') base = 45;
  else if (fmt === 'AIFF' || fmt === 'AIF') base = 40;
  else if (fmt === 'FLAC') base = 32;
  else if (fmt === 'ALAC' || fmt === 'APE' || fmt === 'WV') base = 24;
  else if (fmt === 'M4A' || fmt === 'AAC') base = 12;

  const editionContext = `${track.editionLabel ?? ''} ${track.album ?? ''} ${track.relativePath ?? ''}`;
  let bonus = 0;
  if (AUDIOPHILE_PRESSING_TIER1_RE.test(editionContext)) bonus += 15;
  else if (AUDIOPHILE_HIRES_RE.test(editionContext)) bonus += 10;
  else if (AUDIOPHILE_PRESSING_TIER2_RE.test(editionContext)) bonus += 6;
  if (track.isPinnedPrimary) bonus += 1000;

  return base + bonus;
}

function deterministicHash(input: string): number {
  const digest = createHash('sha256').update(input).digest();
  return digest.readUInt32BE(0) / 0xffffffff;
}

export interface BuildLocalChannelOptions {
  channelId: MousaLocalChannelId;
  accountDomain: string;
  generatedDate: string;
  seedSalt: number;
  targetCount: number;
  nowMs: number;
  playableTracks: readonly LocalCatalogCandidateTrack[];
  heartedArtistWeights: ReadonlyMap<string, number>;
  blockedRecordingIds: ReadonlySet<string>;
  previousTrackIds?: ReadonlySet<string>;
  heartLookup: (recordingId: string, localTrackId: string) => {
    aggregatedLiked: boolean;
    activeHeartSources: readonly MousaHeartSourceKind[];
  };
}

export function buildLocalChannelPlaylist(options: BuildLocalChannelOptions): MousaLocalChannelPlaylist {
  const channel = getLocalChannelDescriptor(options.channelId);
  const targetCount = Math.max(1, Math.min(60, options.targetCount));

  // 1. 严格纯本地直放曲目分类 + 同曲去重（多版次优先保留更高音质本地无损）
  type ScoredCandidate = {
    track: LocalCatalogCandidateTrack;
    recordingId: string;
    workKey: string;
    versionMarkers: string[];
    language: MousaRecordingSummary['language'];
    classification: LocalChannelClassification;
    score: number;
    primaryArtistKey: string;
    fmtRank: number;
  };

  const dedupedByWork = new Map<string, ScoredCandidate>();
  const seedBase = `${options.accountDomain}|${options.channelId}|${options.generatedDate}|${options.seedSalt}`;

  for (const track of options.playableTracks) {
    if (!track.playableDirect || track.isCueSegment) continue;
    const classification = classifyTrackForLocalChannel(track, options.channelId);
    if (!classification.matched) continue;

    const identity = computeRecordingIdentity({
      title: track.title,
      artists: track.artists,
      ...(track.album !== undefined ? { album: track.album } : {}),
      ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}),
    });
    if (options.blockedRecordingIds.has(identity.recordingId)) continue;

    const primaryArtistKey = normKey(track.artists[0] ?? '未知艺人') || 'unknown';
    const artistAffinity = options.heartedArtistWeights.get(primaryArtistKey) ?? 0;
    const fmtRank = audiophileEditionPriority(track);
    const jitter = deterministicHash(`${seedBase}|${track.trackId}`);
    const repeatPenalty = options.previousTrackIds?.has(track.trackId) ? -0.45 : 0;

    // 综合得分 = 分类置信度 + 口味画像温和加权 + 发烧版本优先轻加权 + 当日确定性洗牌
    const score =
      classification.confidence * 0.42
      + Math.min(0.32, artistAffinity * 0.14)
      + (fmtRank / 65) * 0.10
      + jitter * 0.58
      + repeatPenalty;

    const existing = dedupedByWork.get(identity.workKey);
    if (!existing || fmtRank > existing.fmtRank || (fmtRank === existing.fmtRank && score > existing.score)) {
      dedupedByWork.set(identity.workKey, {
        track,
        recordingId: identity.recordingId,
        workKey: identity.workKey,
        versionMarkers: [...identity.versionMarkers],
        language: identity.language,
        classification,
        score,
        primaryArtistKey,
        fmtRank,
      });
    }
  }

  const allMatched = [...dedupedByWork.values()];
  allMatched.sort((a, b) => b.score - a.score);

  // 2. 多样性精选：控制同艺人最多 2 首（艺人池较小时自动放宽，绝不强行凑假数据）
  const distinctArtistCount = new Set(allMatched.map(c => c.primaryArtistKey)).size;
  const maxPerArtist = distinctArtistCount >= Math.ceil(targetCount / 2) ? 2 : distinctArtistCount >= 8 ? 4 : 8;

  const selected: ScoredCandidate[] = [];
  const artistCounts = new Map<string, number>();
  const usedIds = new Set<string>();

  for (const cand of allMatched) {
    if (selected.length >= targetCount) break;
    const count = artistCounts.get(cand.primaryArtistKey) ?? 0;
    if (count >= maxPerArtist) continue;
    selected.push(cand);
    usedIds.add(cand.track.trackId);
    artistCounts.set(cand.primaryArtistKey, count + 1);
  }

  // 若因艺人限额导致不足 targetCount 但仍有剩余匹配本地曲目，做一次宽容补位
  if (selected.length < targetCount && selected.length < allMatched.length) {
    for (const cand of allMatched) {
      if (selected.length >= targetCount) break;
      if (usedIds.has(cand.track.trackId)) continue;
      selected.push(cand);
      usedIds.add(cand.track.trackId);
    }
  }

  // 3. 构造严格纯本地 MousaLocalChannelTrackItem（0 在线来源）
  const items: MousaLocalChannelTrackItem[] = selected.map((cand, index) => {
    const heart = options.heartLookup(cand.recordingId, cand.track.trackId);
    const recording: MousaRecordingSummary = {
      recordingId: cand.recordingId,
      workKey: cand.workKey,
      title: cand.track.title,
      artists: cand.track.artists,
      ...(cand.track.album ? { album: cand.track.album } : {}),
      ...(cand.track.year !== undefined ? { year: cand.track.year } : {}),
      ...(cand.track.durationMs !== undefined ? { durationMs: cand.track.durationMs } : {}),
      versionMarkers: cand.versionMarkers,
      language: cand.language,
      ...(cand.track.artworkContentHash ? { localArtworkHash: cand.track.artworkContentHash } : {}),
      sources: [
        {
          sourceKind: 'local',
          sourceEntityId: cand.track.trackId,
          playable: true,
          ...(cand.track.editionLabel ? { editionLabel: cand.track.editionLabel } : {}),
          ...(cand.track.audioFormat ? { audioFormat: cand.track.audioFormat } : {}),
          isCueSegment: false,
          trackId: cand.track.trackId,
        },
      ],
    };
    return {
      slotIndex: index,
      recording,
      localTrackId: cand.track.trackId,
      assetId: cand.track.assetId,
      ...(cand.track.audioFormat ? { audioFormat: cand.track.audioFormat } : {}),
      reasonText: cand.classification.reasonText,
      matchedSignals: cand.classification.signals,
      aggregatedLiked: heart.aggregatedLiked,
      activeHeartSources: heart.activeHeartSources,
    };
  });

  return {
    channel,
    accountDomain: options.accountDomain,
    generatedDate: options.generatedDate,
    seedSalt: options.seedSalt,
    totalScanned: options.playableTracks.length,
    totalMatched: allMatched.length,
    targetCount,
    generatedAt: options.nowMs,
    items,
  };
}
