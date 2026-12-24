import { extractClassicalWorkNumbers, detectClassicalComposer } from './classical-rules.js';
import {
  buildSuppressionKey,
  resolveGovernanceFields,
  type FieldCandidate,
  type GovernanceFieldLayer,
  type GovernanceResolvedFieldName,
} from './field-resolver.js';
import { normalized, placeholder } from './recording-match.js';
import { barcodesEquivalent } from './release-evidence.js';
import type { ReleaseUnitCandidate } from './release-organizer.js';
import type { ReleaseRecognitionState } from './store.js';

/**
 * Phase 2 · 整张发行（Release Unit）7 级确定性识别与严格结构核对引擎
 *
 * 严格遵循“错配率 ≈ 0 优先于覆盖率”：
 * 1. 按确定性从高到低执行 7 级证据漏斗：
 *    MB Album ID → CD TOC (CUE/EAC·XLD .log) → 条码 → 厂牌+目录号 → ISRC 抽样 → AcoustID 抽样 → 名称+曲数搜索；
 * 2. 任一强证据 ID 命中但结构核对出现硬反证时，立即停止并转入 `conflict_pending`，绝不降级到弱线索硬凑；
 * 3. 每张候选发行必须通过逐碟曲数 + 逐首时长向量（±3s 或 1%，任一首偏差 > 12s/6% 即硬否决）核对；
 * 4. 同 Release Group 多版无法按本地目录号/地区/介质唯一定版时，归为 `release_group`（不猜压盘厂牌）；
 * 5. 华语流媒体弱源（网易云 / iTunes）严禁触发发行归组或写入实体版本词/厂牌/目录号/条码。
 */

export type ReleaseSourceKind = 'musicbrainz' | 'discogs' | 'acoustid' | 'netease' | 'itunes';
export type ReleaseEvidenceTier = 'strong' | 'weak';

export type RecognitionMatchMethod =
  | 'mb_album_id'
  | 'cd_toc'
  | 'barcode'
  | 'catalog_number'
  | 'isrc_sample'
  | 'acoustid_sample'
  | 'name_search'
  | 'name_search_stripped'
  | 'weak_cn_search'
  | 'none';

export interface ExternalReleaseTrack {
  readonly discNumber: number;
  readonly trackNumber: number;
  readonly title: string;
  readonly artist?: string;
  readonly artists?: readonly string[];
  readonly durationMs?: number;
  readonly isrc?: string;
  readonly recordingId?: string;
}

export interface ExternalReleaseDisc {
  readonly discNumber: number;
  readonly tracks: readonly ExternalReleaseTrack[];
}

export interface ExternalReleaseCandidate {
  readonly source: ReleaseSourceKind;
  readonly evidenceTier: ReleaseEvidenceTier;
  readonly externalReleaseId: string;
  readonly externalGroupId?: string;
  readonly title: string;
  readonly artist: string;
  readonly artists?: readonly string[];
  readonly year?: number;
  readonly country?: string;
  readonly media?: string;
  readonly label?: string;
  readonly catalogNumber?: string;
  readonly barcode?: string;
  readonly editionLabel?: string;
  readonly artworkUrl?: string;
  readonly discs: readonly ExternalReleaseDisc[];
}

export interface TrackAlignmentDetail {
  readonly localTrackId: string;
  readonly discNumber: number;
  readonly trackNumber: number;
  readonly externalTitle: string;
  readonly externalArtist?: string;
  readonly localDurationMs?: number | null;
  readonly externalDurationMs?: number;
  readonly durationDeltaMs?: number;
  readonly withinTolerance: boolean;
}

export interface StructuralVerificationResult {
  readonly passed: boolean;
  readonly hardConflicts: readonly string[];
  readonly softNotes: readonly string[];
  readonly partialAlbum: boolean;
  readonly matchedTracks: number;
  readonly comparableTracks: number;
  readonly withinToleranceTracks: number;
  readonly hasSufficientDurationEvidence: boolean;
  readonly strict2BEligible?: boolean;
  readonly strict2BBlockReasons?: readonly string[];
  readonly maxDurationDeltaMs: number;
  readonly avgDurationDeltaMs: number;
  readonly score: number;
  readonly editionDisambiguationScore: number;
  readonly alignments: readonly TrackAlignmentDetail[];
}

export interface ReleaseRecognitionCandidateSummary {
  readonly source: ReleaseSourceKind;
  readonly evidenceTier: ReleaseEvidenceTier;
  readonly method: RecognitionMatchMethod;
  readonly externalReleaseId: string;
  readonly externalGroupId?: string;
  readonly title: string;
  readonly artist: string;
  readonly year?: number;
  readonly country?: string;
  readonly media?: string;
  readonly label?: string;
  readonly catalogNumber?: string;
  readonly barcode?: string;
  readonly editionLabel?: string;
  readonly artworkUrl?: string;
  readonly trackCount: number;
  readonly verification: StructuralVerificationResult;
}

export interface TrackFieldProposal {
  readonly trackId: string;
  readonly layer: GovernanceFieldLayer;
  readonly source: string;
  readonly fields: Partial<Record<GovernanceResolvedFieldName, string | number | null>>;
}

export type UpstreamLookupStatus = 'ok' | 'not_found' | 'auth_error' | 'rate_limited' | 'unavailable' | 'partial_failed';

export type SourceHealthStatus = 'unconfigured' | 'configured' | 'ok' | 'auth_error' | 'rate_limited' | 'unavailable';

export interface ReleaseSourceHealthSnapshot {
  readonly musicbrainz: SourceHealthStatus;
  readonly discogs: SourceHealthStatus;
  readonly acoustid: SourceHealthStatus;
  readonly itunes: SourceHealthStatus;
  readonly netease: SourceHealthStatus;
}

export interface LookupCallDiagnostics {
  readonly status: UpstreamLookupStatus;
  readonly partialFailure: boolean;
}

export interface ReleaseRecognitionOutcome {
  readonly releaseUnitKey: string;
  readonly evidenceFingerprint: string;
  readonly state: ReleaseRecognitionState;
  readonly method: RecognitionMatchMethod;
  readonly confidence: number;
  readonly selected?: ReleaseRecognitionCandidateSummary;
  readonly groupId?: string;
  readonly conflictReasons: readonly string[];
  readonly candidates: readonly ReleaseRecognitionCandidateSummary[];
  readonly trackProposals: readonly TrackFieldProposal[];
  readonly artworkUrl?: string;
  readonly lookupStatus?: UpstreamLookupStatus;
  readonly partialFailure?: boolean;
}

export interface ReleaseSourceLookupPort {
  lookupByMbAlbumId?(mbAlbumId: string, signal?: AbortSignal): Promise<ExternalReleaseCandidate | null>;
  lookupByDiscId?(musicBrainzDiscId: string, signal?: AbortSignal): Promise<readonly ExternalReleaseCandidate[]>;
  lookupByBarcode?(barcode: string, signal?: AbortSignal): Promise<readonly ExternalReleaseCandidate[]>;
  lookupByCatalogNumber?(
    input: { catalogNumber: string; label?: string; artist?: string; title?: string },
    signal?: AbortSignal,
  ): Promise<readonly ExternalReleaseCandidate[]>;
  lookupByIsrcs?(isrcs: readonly string[], signal?: AbortSignal): Promise<readonly ExternalReleaseCandidate[]>;
  lookupByAcoustIdSamples?(
    samples: readonly { trackId: string; durationSeconds: number; relativePath: string }[],
    signal?: AbortSignal,
  ): Promise<readonly ExternalReleaseCandidate[]>;
  searchStrongByName?(
    input: { title: string; artist: string; trackCount: number; isCompilation: boolean; isClassical: boolean; composer?: string },
    signal?: AbortSignal,
  ): Promise<readonly ExternalReleaseCandidate[]>;
  searchWeakCnByName?(
    input: { title: string; artist: string; trackCount: number; isCompilation: boolean },
    signal?: AbortSignal,
  ): Promise<readonly ExternalReleaseCandidate[]>;
  consumeLastCallDiagnostics?(): LookupCallDiagnostics;
  getSourceHealth?(): ReleaseSourceHealthSnapshot;
}

const EDITION_STRIP_RE =
  /\s*(?:\[[^\]]*(?:首版|再版|复刻|復刻|胶圈|膠圈|银圈|銀圈|三洋|东芝|東芝|日版|港版|台版|美版|欧版|引进|限量|FLAC|WAV|APE|DSD|SACD|XRCD|K2HD|LPCD|SHM|HQCD|MQA|Remaster|Deluxe|Special|Bonus|CD\d*|Disc\s*\d+)[^\]]*\]|【[^】]+】|\([^)]*(?:Remaster|Deluxe|Anniversary|Bonus|Special\s+Edition|Live|首版|复刻|日版|港版|台版)[^)]*\)|（[^）]*(?:首版|复刻|日版|港版|台版|限量)[^）]*）)/giu;

// 轻量繁简归一（高频华语音乐字），零外部依赖保证离线确定性
const TC_SC_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['愛', '爱'], ['樂', '乐'], ['夢', '梦'], ['聲', '声'], ['國', '国'], ['語', '语'], ['華', '华'],
  ['粵', '粤'], ['臺', '台'], ['灣', '湾'], ['張', '张'], ['陳', '陈'], ['劉', '刘'], ['黃', '黄'],
  ['鄧', '邓'], ['葉', '叶'], ['譚', '谭'], ['謝', '谢'], ['鄭', '郑'], ['楊', '杨'], ['趙', '赵'],
  ['許', '许'], ['蘇', '苏'], ['盧', '卢'], ['蕭', '萧'], ['羅', '罗'], ['鍾', '钟'], ['韓', '韩'],
  ['學', '学'], ['榮', '荣'], ['傑', '杰'], ['倫', '伦'], ['麗', '丽'], ['憶', '忆'], ['蓮', '莲'],
  ['詠', '咏'], ['艷', '艳'], ['強', '强'], ['齊', '齐'], ['傳', '传'], ['摯', '挚'], ['選', '选'],
  ['輯', '辑'], ['錄', '录'], ['獨', '独'], ['點', '点'], ['風', '风'], ['雲', '云'], ['紅', '红'],
  ['藍', '蓝'], ['夜', '夜'], ['銀', '银'], ['膠', '胶'], ['復', '复'], ['舊', '旧'], ['歲', '岁'],
  ['記', '记'], ['憶', '忆'], ['聽', '听'], ['說', '说'], ['話', '话'], ['這', '这'], ['裡', '里'],
  ['與', '与'], ['為', '为'], ['無', '无'], ['來', '来'], ['時', '时'], ['間', '间'], ['開', '开'],
  ['關', '关'], ['門', '门'], ['問', '问'], ['過', '过'], ['還', '还'], ['進', '进'], ['遠', '远'],
  ['邊', '边'], ['頭', '头'], ['飛', '飞'], ['馬', '马'], ['鳥', '鸟'], ['魚', '鱼'], ['長', '长'],
  ['雙', '双'], ['單', '单'], ['萬', '万'], ['億', '亿'], ['東', '东'], ['廣', '广'], ['響', '响'],
  ['協', '协'], ['鳴', '鸣'], ['實', '实'], ['體', '体'], ['當', '当'], ['會', '会'], ['給', '给'],
  ['經', '经'], ['線', '线'], ['緣', '缘'], ['絕', '绝'], ['戀', '恋'], ['情', '情'], ['傷', '伤'],
  ['淚', '泪'], ['溫', '温'], ['滅', '灭'], ['滿', '满'], ['淺', '浅'], ['漸', '渐'], ['潔', '洁'],
  ['燈', '灯'], ['熱', '热'], ['燒', '烧'], ['煙', '烟'], ['獨', '独'], ['現', '现'], ['環', '环'],
  ['畫', '画'], ['異', '异'], ['發', '发'], ['盡', '尽'], ['眾', '众'], ['離', '离'], ['種', '种'],
  ['稱', '称'], ['穩', '稳'], ['空', '空'], ['筆', '笔'], ['簽', '签'], ['簡', '简'], ['節', '节'],
  ['紀', '纪'], ['約', '约'], ['純', '纯'], ['紙', '纸'], ['細', '细'], ['終', '终'], ['組', '组'],
  ['結', '结'], ['統', '统'], ['絲', '丝'], ['維', '维'], ['網', '网'], ['緊', '紧'], ['總', '总'],
  ['續', '续'], ['義', '义'], ['習', '习'], ['翻', '翻'], ['聯', '联'], ['臉', '脸'], ['臨', '临'],
  ['舉', '举'], ['舊', '旧'], ['舞', '舞'], ['色', '色'], ['藝', '艺'], ['節', '节'], ['花', '花'],
  ['蘇', '苏'], ['莊', '庄'], ['華', '华'], ['萬', '万'], ['落', '落'], ['葉', '叶'], ['著', '着'],
  ['藍', '蓝'], ['藏', '藏'], ['號', '号'], ['補', '补'], ['裝', '装'], ['裏', '里'], ['製', '制'],
  ['見', '见'], ['視', '视'], ['覺', '觉'], ['覽', '览'], ['觀', '观'], ['觸', '触'], ['訂', '订'],
  ['計', '计'], ['訊', '讯'], ['討', '讨'], ['訓', '训'], ['記', '记'], ['設', '设'], ['許', '许'],
  ['訴', '诉'], ['詞', '词'], ['詩', '诗'], ['試', '试'], ['話', '话'], ['該', '该'], ['詳', '详'],
  ['認', '认'], ['語', '语'], ['誤', '误'], ['說', '说'], ['誰', '谁'], ['課', '课'], ['調', '调'],
  ['談', '谈'], ['請', '请'], ['論', '论'], ['諸', '诸'], ['諾', '诺'], ['讀', '读'], ['變', '变'],
  ['讓', '让'], ['讚', '赞'], ['貝', '贝'], ['貞', '贞'], ['財', '财'], ['貢', '贡'], ['貧', '贫'],
  ['貨', '货'], ['貫', '贯'], ['責', '责'], ['貴', '贵'], ['買', '买'], ['費', '费'], ['貼', '贴'],
  ['賀', '贺'], ['資', '资'], ['賞', '赏'], ['賢', '贤'], ['賣', '卖'], ['質', '质'], ['賴', '赖'],
  ['賺', '赚'], ['賽', '赛'], ['贊', '赞'], ['贈', '赠'], ['贏', '赢'], ['紅', '红'], ['軌', '轨'],
  ['輕', '轻'], ['輪', '轮'], ['輯', '辑'], ['輸', '输'], ['轉', '转'], ['辭', '辞'], ['達', '达'],
  ['違', '违'], ['連', '连'], ['週', '周'], ['進', '进'], ['運', '运'], ['過', '过'], ['道', '道'],
  ['遠', '远'], ['適', '适'], ['選', '选'], ['遺', '遗'], ['還', '还'], ['邊', '边'], ['郵', '邮'],
  ['鄉', '乡'], ['鄭', '郑'], ['鄰', '邻'], ['釋', '释'], ['里', '里'], ['重', '重'], ['野', '野'],
  ['量', '量'], ['金', '金'], ['針', '针'], ['釣', '钓'], ['鈴', '铃'], ['銀', '银'], ['銅', '铜'],
  ['銘', '铭'], ['銷', '销'], ['鎖', '锁'], ['錯', '错'], ['錢', '钱'], ['錦', '锦'], ['錫', '锡'],
  ['錄', '录'], ['鍵', '键'], ['鍾', '钟'], ['鎮', '镇'], ['鏡', '镜'], ['鐵', '铁'], ['鑑', '鉴'],
  ['鑽', '钻'], ['長', '长'], ['門', '门'], ['閃', '闪'], ['閉', '闭'], ['開', '开'], ['閒', '闲'],
  ['間', '间'], ['閣', '阁'], ['閱', '阅'], ['關', '关'], ['防', '防'], ['陰', '阴'], ['陳', '陈'],
  ['陸', '陆'], ['陽', '阳'], ['階', '阶'], ['際', '际'], ['隨', '随'], ['險', '险'], ['隱', '隐'],
  ['隻', '只'], ['雙', '双'], ['雜', '杂'], ['雞', '鸡'], ['離', '离'], ['難', '难'], ['雨', '雨'],
  ['雪', '雪'], ['雲', '云'], ['零', '零'], ['雷', '雷'], ['電', '电'], ['需', '需'], ['震', '震'],
  ['霧', '雾'], ['露', '露'], ['靈', '灵'], ['青', '青'], ['靜', '静'], ['面', '面'], ['音', '音'],
  ['韻', '韵'], ['響', '响'], ['頁', '页'], ['頂', '顶'], ['項', '项'], ['順', '顺'], ['須', '须'],
  ['預', '预'], ['頑', '顽'], ['頒', '颁'], ['頓', '顿'], ['領', '领'], ['頭', '头'], ['頻', '频'],
  ['題', '题'], ['額', '额'], ['顏', '颜'], ['願', '愿'], ['類', '类'], ['顧', '顾'], ['顯', '显'],
  ['風', '风'], ['飄', '飘'], ['飛', '飞'], ['飯', '饭'], ['飲', '饮'], ['飾', '饰'], ['飽', '饱'],
  ['養', '养'], ['餐', '餐'], ['館', '馆'], ['馬', '马'], ['駐', '驻'], ['駕', '驾'], ['駛', '驶'],
  ['駝', '驼'], ['騎', '骑'], ['騙', '骗'], ['騷', '骚'], ['驅', '驱'], ['驗', '验'], ['驚', '惊'],
  ['體', '体'], ['髮', '发'], ['鬧', '闹'], ['鬱', '郁'], ['鬼', '鬼'], ['魂', '魂'], ['魅', '魅'],
  ['魔', '魔'], ['魚', '鱼'], ['鮮', '鲜'], ['鯨', '鲸'], ['鳥', '鸟'], ['鳴', '鸣'], ['鳳', '凤'],
  ['鴨', '鸭'], ['鴻', '鸿'], ['鵝', '鹅'], ['鶴', '鹤'], ['鷹', '鹰'], ['麥', '麦'], ['黃', '黄'],
  ['點', '点'], ['黨', '党'], ['鼓', '鼓'], ['齊', '齐'], ['龍', '龙'], ['龜', '龟'],
  ['儀', '仪'], ['塵', '尘'], ['猶', '犹'], ['蘭', '兰'], ['寶', '宝'], ['輝', '辉'], ['豔', '艳'],
  ['孫', '孙'], ['嫻', '娴'], ['兒', '儿'], ['鋒', '锋'], ['衛', '卫'], ['側', '侧'], ['區', '区'],
  ['極', '极'], ['遊', '游'], ['亂', '乱'], ['牆', '墙'], ['濃', '浓'], ['懷', '怀'], ['別', '别'],
  ['誠', '诚'], ['島', '岛'], ['宮', '宫'], ['駿', '骏'], ['齋', '斋'], ['澤', '泽'], ['濱', '滨'],
  ['橋', '桥'], ['櫻', '樱'], ['岡', '冈'], ['劇', '剧'], ['場', '场'], ['優', '优'], ['億', '亿'],
  ['綺', '绮'], ['隊', '队'], ['鈺', '钰'], ['瑋', '玮'], ['嵐', '岚'], ['瑩', '莹'], ['喬', '乔'],
  ['偉', '伟'], ['凱', '凯'], ['軒', '轩'], ['堯', '尧'], ['漢', '汉'], ['團', '团'], ['獻', '献'],
  ['盤', '盘'], ['鋼', '钢'], ['爾', '尔'], ['薩', '萨'], ['瑪', '玛'], ['亞', '亚'], ['歐', '欧'],
  ['馮', '冯'], ['鄒', '邹'], ['竇', '窦'], ['龐', '庞'], ['龔', '龚'], ['嚴', '严'], ['範', '范'],
  ['韋', '韦'], ['賈', '贾'], ['蔣', '蒋'], ['鮑', '鲍'], ['畢', '毕'], ['寧', '宁'], ['吳', '吴'],
  ['呂', '吕'], ['湯', '汤'], ['魯', '鲁'], ['鄔', '邬'], ['饒', '饶'], ['繆', '缪'], ['鄺', '邝'],
  ['閻', '阎'], ['婁', '娄'], ['聶', '聂'], ['遲', '迟'], ['閔', '闵'], ['欒', '栾'], ['應', '应'],
  ['歸', '归'], ['權', '权'], ['棟', '栋'], ['樹', '树'], ['機', '机'], ['歡', '欢'], ['殘', '残'],
  ['氣', '气'], ['瀟', '潇'], ['灘', '滩'], ['燦', '灿'], ['燭', '烛'], ['爺', '爷'], ['瑤', '瑶'],
  ['監', '监'], ['確', '确'], ['禮', '礼'], ['禱', '祷'], ['積', '积'], ['競', '竞'], ['箋', '笺'],
  ['箏', '筝'], ['築', '筑'], ['簫', '箫'], ['簾', '帘'], ['籃', '篮'], ['籌', '筹'], ['籬', '篱'],
  ['級', '级'], ['紛', '纷'], ['納', '纳'], ['絆', '绊'], ['絡', '络'], ['絨', '绒'], ['絹', '绢'],
  ['綁', '绑'], ['綠', '绿'], ['綱', '纲'], ['綻', '绽'], ['綴', '缀'], ['綿', '绵'], ['緋', '绯'],
  ['締', '缔'], ['編', '编'], ['緩', '缓'], ['緬', '缅'], ['緯', '纬'], ['練', '练'], ['縛', '缚'],
  ['縫', '缝'], ['縮', '缩'], ['縱', '纵'], ['績', '绩'], ['織', '织'], ['繞', '绕'], ['繡', '绣'],
  ['繩', '绳'], ['繪', '绘'], ['繭', '茧'], ['繳', '缴'], ['繹', '绎'], ['繼', '继'], ['繽', '缤'],
  ['纏', '缠'], ['纖', '纤'], ['纜', '缆'], ['翹', '翘'], ['聖', '圣'], ['聞', '闻'], ['聰', '聪'],
  ['職', '职'], ['肅', '肃'], ['勝', '胜'], ['脫', '脱'], ['腦', '脑'], ['腳', '脚'], ['興', '兴'],
  ['艱', '艰'], ['蘋', '苹'], ['葦', '苇'], ['藥', '药'], ['蒼', '苍'], ['蓋', '盖'], ['蔭', '荫'],
  ['蔥', '葱'], ['蘆', '芦'], ['蘿', '萝'], ['處', '处'], ['虧', '亏'], ['衝', '冲'], ['複', '复'],
  ['襲', '袭'],
];
const TC_TO_SC_MAP = new Map<string, string>(TC_SC_PAIRS);

// 仅用于身份比对（绝不自动覆写本地署名或绕过目录号/条码冲突）
const CANONICAL_ARTIST_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ['王菲', '王靖雯', 'fayewong', 'shirleywong'],
  ['陈洁仪', 'kitchan'],
  ['张学友', 'jackycheung'],
  ['张国荣', 'lesliecheung'],
  ['邓丽君', 'teresateng'],
  ['刘德华', 'andylau'],
  ['李玟', 'cocolee'],
  ['陈慧娴', 'priscillachan'],
  ['林忆莲', 'sandylam'],
  ['梅艳芳', 'anitamui'],
  ['蔡琴', 'tsaichin'],
  ['谭咏麟', 'alantam'],
  ['陈奕迅', 'easonchan'],
  ['周杰伦', 'jaychou'],
  ['黎明', 'leonlai'],
  ['郭富城', 'aaronkwok'],
  ['叶倩文', 'sallyyeh'],
  ['关淑怡', 'shirleykwan'],
  ['童安格', 'angustung'],
  ['陈绮贞', 'cheerchen'],
];
const ARTIST_ALIAS_CANONICAL = new Map<string, string>();
for (const group of CANONICAL_ARTIST_ALIAS_GROUPS) {
  const canon = group[0]!;
  for (const name of group) {
    ARTIST_ALIAS_CANONICAL.set(name, canon);
  }
}

function toMatchSimplified(raw: string): string {
  let out = '';
  for (const ch of raw.normalize('NFKC')) {
    out += TC_TO_SC_MAP.get(ch) ?? ch;
  }
  return out;
}

export function stripEditionNoise(raw: string): string {
  let s = normalized(raw);
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s.replace(EDITION_STRIP_RE, '').trim();
  }
  return s.replace(/\s{2,}/gu, ' ').trim();
}

export function normalizeCompareKey(raw: string): string {
  return toMatchSimplified(stripEditionNoise(raw))
    .toLowerCase()
    .replace(/[\s\-_.,'·•!?:;()（）[\]【】《》「」『』"+&/\\]+/gu, '');
}

function normalizeAlnumCode(raw: string): string {
  return raw.normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/gu, '');
}

function textsSimilar(a: string, b: string): boolean {
  const ka = normalizeCompareKey(a);
  const kb = normalizeCompareKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  if (ka.length >= 3 && kb.length >= 3 && (ka.includes(kb) || kb.includes(ka))) return true;
  return false;
}

function artistsSimilar(a: string, b: string): boolean {
  if (textsSimilar(a, b)) return true;
  const ka = normalizeCompareKey(a);
  const kb = normalizeCompareKey(b);
  if (!ka || !kb) return false;
  const ca = ARTIST_ALIAS_CANONICAL.get(ka);
  const cb = ARTIST_ALIAS_CANONICAL.get(kb);
  return Boolean(ca && cb && ca === cb);
}

function flattenExternalTracks(discs: readonly ExternalReleaseDisc[]): ExternalReleaseTrack[] {
  return [...discs]
    .sort((a, b) => a.discNumber - b.discNumber)
    .flatMap((d) =>
      [...d.tracks]
        .sort((a, b) => a.trackNumber - b.trackNumber)
        .map((t) => ({ ...t, discNumber: t.discNumber || d.discNumber })),
    );
}

/**
 * 严格结构核对（每碟曲数 + 逐首时长向量 ±3s/1% + 硬反证拦截 + 古典/合辑专项校验）。
 */
export function verifyReleaseCandidateStructure(
  unit: ReleaseUnitCandidate,
  candidate: ExternalReleaseCandidate,
  method: RecognitionMatchMethod,
): StructuralVerificationResult {
  const hardConflicts: string[] = [];
  const softNotes: string[] = [];

  // 1. 硬反证检查（即使来自强源也绝不放过明显矛盾）
  if (
    unit.evidence.musicBrainzAlbumId &&
    candidate.source === 'musicbrainz' &&
    candidate.externalReleaseId &&
    candidate.externalReleaseId.toLowerCase() !== unit.evidence.musicBrainzAlbumId.toLowerCase()
  ) {
    hardConflicts.push('mbid_mismatch');
  }

  if (unit.evidence.barcodes.length > 0 && candidate.barcode) {
    const extBc = candidate.barcode.replace(/\D/gu, '');
    if (extBc && !unit.evidence.barcodes.some((b) => barcodesEquivalent(b, extBc))) {
      hardConflicts.push('barcode_mismatch');
    }
  }

  // Only treat EXPLICIT embedded tag catalogNumbers (not heuristic folder hints) as hard counter-evidence
  const hasEmbeddedCatNo = unit.tracks.some((t) =>
    Object.entries(t.rawFields).some(
      ([k, v]) => /^(?:catalognumber|catno|catalog_number|catalog)$/iu.test(k) && v !== undefined && v !== null && String(v).trim().length > 0,
    ),
  );
  const explicitEmbeddedCatNos = hasEmbeddedCatNo ? unit.evidence.catalogNumbers : [];
  if (explicitEmbeddedCatNos.length > 0 && candidate.catalogNumber) {
    const extCat = normalizeAlnumCode(candidate.catalogNumber);
    if (extCat.length >= 4 && !explicitEmbeddedCatNos.some((c) => normalizeAlnumCode(c) === extCat)) {
      hardConflicts.push('catno_mismatch');
    }
  }

  const localFlat = unit.tracks;
  const extFlat = flattenExternalTracks(candidate.discs);
  const localCount = localFlat.length;
  const extCount = extFlat.length;

  if (localCount === 0 || extCount === 0) {
    return {
      passed: false,
      hardConflicts: [...hardConflicts, 'empty_tracklist'],
      softNotes,
      partialAlbum: false,
      matchedTracks: 0,
      comparableTracks: 0,
      withinToleranceTracks: 0,
      hasSufficientDurationEvidence: false,
      maxDurationDeltaMs: 0,
      avgDurationDeltaMs: 0,
      score: 0,
      editionDisambiguationScore: 0,
      alignments: [],
    };
  }

  // 2. 碟数与曲数核对（精确匹配优先；仅满足严格条件时允许少 1..3 首的部分覆盖）
  let exactStructure = false;
  let partialAlbum = false;
  const pairs: Array<{ local: (typeof localFlat)[number]; ext: ExternalReleaseTrack }> = [];

  if (unit.discs.length === candidate.discs.length) {
    const discCountsMatch = unit.discs.every((ld, idx) => {
      const ed = candidate.discs[idx];
      return ed !== undefined && ld.tracks.length === ed.tracks.length;
    });
    if (discCountsMatch) {
      exactStructure = true;
      for (let d = 0; d < unit.discs.length; d++) {
        const ld = unit.discs[d]!;
        const ed = candidate.discs[d]!;
        const sortedExt = [...ed.tracks].sort((a, b) => a.trackNumber - b.trackNumber);
        for (let i = 0; i < ld.tracks.length; i++) {
          pairs.push({ local: ld.tracks[i]!, ext: sortedExt[i]! });
        }
      }
    }
  }

  if (!exactStructure && unit.discs.length !== candidate.discs.length) {
    // P1-5: 严禁把单碟与多碟（如 1×10 vs 2×5）展平当成结构一致
    hardConflicts.push(`disc_count_mismatch:${unit.discs.length}_vs_${candidate.discs.length}`);
  } else if (!exactStructure) {
    const diff = extCount - localCount;
    const titleOk = textsSimilar(unit.displayTitle, candidate.title);
    const artistOk = unit.isCompilation || unit.classical.isClassical || artistsSimilar(unit.displayArtist, candidate.artist);
    if (localCount >= 3 && diff > 0 && diff <= 3 && titleOk && artistOk) {
      // Align by explicit trackNumber first, fallback to title+duration proximity
      const extByPos = new Map<string, ExternalReleaseTrack>();
      for (const et of extFlat) {
        extByPos.set(`${et.discNumber}:${et.trackNumber}`, et);
      }
      const usedExt = new Set<ExternalReleaseTrack>();
      for (const lt of localFlat) {
        const dn = lt.discNumber ?? 1;
        let hit = lt.trackNumber ? extByPos.get(`${dn}:${lt.trackNumber}`) : undefined;
        if (hit && usedExt.has(hit)) hit = undefined;
        if (!hit && !placeholder(lt.title)) {
          hit = extFlat.find((e) => !usedExt.has(e) && textsSimilar(lt.title, e.title));
        }
        if (hit) {
          usedExt.add(hit);
          pairs.push({ local: lt, ext: hit });
        }
      }
      if (pairs.length === localCount) {
        partialAlbum = true;
        softNotes.push(`partial_album_missing_${diff}`);
      } else {
        hardConflicts.push(`track_count_mismatch:${localCount}_vs_${extCount}`);
      }
    } else {
      hardConflicts.push(`track_count_mismatch:${localCount}_vs_${extCount}`);
    }
  }

  // 3. 逐首时长向量与曲名核对（严格对齐蓝图：每碟每首误差严格不超过 max(3s, 1%)，双碟/多碟完全对称一致）
  let comparableTracks = 0;
  let withinToleranceTracks = 0;
  let maxDurationDeltaMs = 0;
  let totalDeltaMs = 0;
  let titleAlignedCount = 0;
  let comparableTitleCount = 0;
  const alignments: TrackAlignmentDetail[] = [];

  for (let pIdx = 0; pIdx < pairs.length; pIdx += 1) {
    const { local, ext } = pairs[pIdx]!;
    const lMs = typeof local.durationMs === 'number' && local.durationMs > 0 ? local.durationMs : undefined;
    const eMs = typeof ext.durationMs === 'number' && ext.durationMs > 0 ? ext.durationMs : undefined;
    let deltaMs: number | undefined;
    let within = true;

    if (lMs !== undefined && eMs !== undefined) {
      comparableTracks += 1;
      deltaMs = Math.abs(lMs - eMs);
      totalDeltaMs += deltaMs;
      if (deltaMs > maxDurationDeltaMs) maxDurationDeltaMs = deltaMs;

      const toleranceMs = Math.max(3_000, Math.round(eMs * 0.01));
      if (deltaMs <= toleranceMs) {
        withinToleranceTracks += 1;
      } else {
        within = false;
        hardConflicts.push(`track_${ext.discNumber}-${ext.trackNumber}_duration_diverged:${deltaMs}ms`);
      }
    }

    if (!placeholder(local.title) && !placeholder(ext.title)) {
      comparableTitleCount += 1;
      if (textsSimilar(local.title, ext.title)) {
        titleAlignedCount += 1;
      }
    }

    alignments.push({
      localTrackId: local.trackId,
      discNumber: ext.discNumber,
      trackNumber: ext.trackNumber,
      externalTitle: ext.title,
      ...(ext.artist ? { externalArtist: ext.artist } : {}),
      localDurationMs: local.durationMs ?? null,
      ...(eMs !== undefined ? { externalDurationMs: eMs } : {}),
      ...(deltaMs !== undefined ? { durationDeltaMs: deltaMs } : {}),
      withinTolerance: within,
    });
  }

  const avgDurationDeltaMs = comparableTracks > 0 ? Math.round(totalDeltaMs / comparableTracks) : 0;
  const isHardIdMethod =
    method === 'mb_album_id' || method === 'cd_toc' || method === 'barcode' || method === 'isrc_sample' || method === 'acoustid_sample';

  // P0-D: 蓝图下限要求至少一半曲目有可比时长，且全部可比曲目落在 max(3s, 1%) 内；
  // 缺少足够可比时长时仅可保留为参考候选，严禁自动定版写入！
  const requiredComparable = Math.max(1, Math.ceil(pairs.length * 0.5));
  const hasSufficientDurationEvidence = comparableTracks >= requiredComparable;
  if (hasSufficientDurationEvidence) {
    if (comparableTracks > withinToleranceTracks) {
      hardConflicts.push(`duration_ratio_too_low:${withinToleranceTracks}/${comparableTracks}`);
    }
  } else {
    softNotes.push(`insufficient_comparable_durations:${comparableTracks}/${pairs.length}`);
    if (!isHardIdMethod) {
      if (comparableTitleCount < requiredComparable || titleAlignedCount / Math.max(1, comparableTitleCount) < 0.85) {
        hardConflicts.push('insufficient_duration_and_title_evidence');
      } else {
        softNotes.push('verified_by_strict_track_titles_without_ext_durations');
      }
    }
  }

  // 4. 专辑/艺人/古典作品号一致性检查
  const titleMatch = textsSimilar(unit.displayTitle, candidate.title);
  const artistMatch = artistsSimilar(unit.displayArtist, candidate.artist);

  if (!isHardIdMethod) {
    if (unit.classical.isClassical) {
      const extWorkNums = extractClassicalWorkNumbers(`${candidate.title} ${extFlat.map((t) => t.title).join(' ')}`);
      const extComposer = detectClassicalComposer(`${candidate.artist} ${candidate.title}`);
      const workOverlap =
        unit.classical.workNumbers.length > 0 &&
        extWorkNums.some((w) => unit.classical.workNumbers.includes(w));
      const composerOk = !unit.classical.composer || !extComposer || extComposer === unit.classical.composer;
      if (!composerOk) hardConflicts.push('classical_composer_mismatch');
      if (!titleMatch && !workOverlap) hardConflicts.push('classical_title_and_work_mismatch');
    } else if (unit.isCompilation) {
      if (!titleMatch && (comparableTitleCount === 0 || titleAlignedCount / comparableTitleCount < 0.7)) {
        hardConflicts.push('compilation_title_mismatch');
      }
    } else {
      if (localCount <= 3 && (!titleMatch || !artistMatch)) {
        hardConflicts.push('short_release_requires_exact_title_and_artist');
      } else if (!artistMatch && !titleMatch) {
        hardConflicts.push('album_and_artist_mismatch');
      }
    }
  } else if (comparableTitleCount >= 2 && titleAlignedCount === 0 && !titleMatch && method !== 'cd_toc') {
    // 即使声纹/目录号命中，若所有非占位曲名和专辑名完全风马牛不相及，记冲突交人工核对
    hardConflicts.push('hard_id_title_disagreement');
  }

  // 5. 计算版本区分度评分 + 本地压盘线索反证检测（P0-2：保护港/台/日首版不被同 TOC 复刻版覆盖）
  let editionDisambiguationScore = 0;
  let pressingConflict = false;
  const matchedExactBarcode = Boolean(candidate.barcode && unit.evidence.barcodes.some((b) => barcodesEquivalent(b, candidate.barcode)));
  const matchedExactCatno = Boolean(
    candidate.catalogNumber &&
    unit.evidence.catalogNumbers.some((c) => normalizeAlnumCode(c) === normalizeAlnumCode(candidate.catalogNumber!)),
  );
  if (matchedExactBarcode) {
    editionDisambiguationScore += 40;
  }
  if (matchedExactCatno) {
    editionDisambiguationScore += 35;
  }
  if (candidate.country && unit.evidence.releaseCountry) {
    if (candidate.country === unit.evidence.releaseCountry) {
      editionDisambiguationScore += 12;
    } else if (!matchedExactBarcode && !matchedExactCatno) {
      pressingConflict = true;
      softNotes.push(`pressing_country_conflict:${unit.evidence.releaseCountry}_vs_${candidate.country}`);
    }
  }
  if (candidate.media && unit.evidence.media && candidate.media.toLowerCase() === unit.evidence.media.toLowerCase()) {
    editionDisambiguationScore += 10;
  }
  if (candidate.year && unit.year) {
    if (candidate.year === unit.year) {
      editionDisambiguationScore += 8;
    } else if (
      candidate.year - unit.year >= 3 &&
      (unit.evidence.editionHints.some((h) => /首版|头版|頭版/u.test(h)) ||
        /复刻|復刻|再版|reissue|remaster|shm-?cd|anniversary/iu.test(`${candidate.editionLabel ?? ''} ${candidate.title}`))
    ) {
      pressingConflict = true;
      softNotes.push(`pressing_reissue_conflict:${unit.year}_vs_${candidate.year}`);
    }
  }
  if (candidate.editionLabel && unit.evidence.editionHints.some((h) => textsSimilar(h, candidate.editionLabel!))) {
    editionDisambiguationScore += 12;
  }
  const localSpecMedia = unit.evidence.editionHints.join(' ').match(/\b(XRCD\d*|SHM-?CD|K2HD|LPCD\d*|UHQCD|SACD)\b/iu)?.[1]?.toUpperCase().replace(/[^A-Z0-9]/gu, '');
  const candSpecMedia = `${candidate.editionLabel ?? ''} ${candidate.media ?? ''} ${candidate.title}`.match(/\b(XRCD\d*|SHM-?CD|K2HD|LPCD\d*|UHQCD|SACD)\b/iu)?.[1]?.toUpperCase().replace(/[^A-Z0-9]/gu, '');
  if (localSpecMedia && candSpecMedia && !localSpecMedia.startsWith(candSpecMedia.slice(0, 4)) && !candSpecMedia.startsWith(localSpecMedia.slice(0, 4))) {
    pressingConflict = true;
    softNotes.push(`pressing_media_conflict:${localSpecMedia}_vs_${candSpecMedia}`);
  }
  if (pressingConflict) {
    editionDisambiguationScore = Math.max(0, editionDisambiguationScore - 30);
  }

  const passed = hardConflicts.length === 0 && pairs.length > 0;
  const durationScore = comparableTracks > 0 ? withinToleranceTracks / comparableTracks : 0.7;
  const titleScore = comparableTitleCount > 0 ? titleAlignedCount / comparableTitleCount : titleMatch ? 0.85 : 0.5;
  const baseMethodBonus =
    method === 'mb_album_id' || method === 'cd_toc'
      ? 0.98
      : method === 'barcode' || method === 'catalog_number'
        ? 0.95
        : method === 'isrc_sample' || method === 'acoustid_sample'
          ? 0.92
          : candidate.evidenceTier === 'strong'
            ? 0.86
            : 0.78;
  const score = passed
    ? Number(Math.min(1, baseMethodBonus * 0.5 + durationScore * 0.35 + titleScore * 0.15 - (partialAlbum ? 0.05 : 0)).toFixed(3))
    : 0;

  // ── 2B 独立严格护栏：候选检索可宽松，但改写已有非空曲名/专辑名/版次必须 100% 一对一、满曲满时长且无矛盾 ──
  const strict2BBlockReasons: string[] = [];
  if (partialAlbum || !exactStructure || pairs.length !== localCount || pairs.length !== extCount) {
    strict2BBlockReasons.push('partial_or_count_mismatch');
  }
  if (unit.discs.length !== candidate.discs.length) {
    strict2BBlockReasons.push('disc_count_mismatch');
  }
  if (pairs.length === 0 || comparableTracks < pairs.length || withinToleranceTracks < pairs.length) {
    strict2BBlockReasons.push(`incomplete_duration_coverage:${withinToleranceTracks}/${comparableTracks}/${pairs.length}`);
  }
  // 校验外部每一碟的 discNumber 一致性、轨号唯一且 1..N 连续无跳号/重复
  for (let d = 0; d < candidate.discs.length; d += 1) {
    const ed = candidate.discs[d]!;
    const extNums = new Set<number>();
    let extDiscMismatch = false;
    let extDupNum = false;
    let extGapNum = false;
    for (const et of ed.tracks) {
      if (et.discNumber !== ed.discNumber) extDiscMismatch = true;
      if (!Number.isInteger(et.trackNumber) || et.trackNumber <= 0) {
        extGapNum = true;
      } else if (extNums.has(et.trackNumber)) {
        extDupNum = true;
      } else {
        extNums.add(et.trackNumber);
      }
    }
    if (!extDupNum && extNums.size === ed.tracks.length) {
      for (let expected = 1; expected <= ed.tracks.length; expected += 1) {
        if (!extNums.has(expected)) {
          extGapNum = true;
          break;
        }
      }
    }
    if (extDiscMismatch) strict2BBlockReasons.push(`ext_disc_${ed.discNumber}_track_disc_mismatch`);
    if (extDupNum) strict2BBlockReasons.push(`ext_disc_${ed.discNumber}_duplicate_track_number`);
    if (extGapNum) strict2BBlockReasons.push(`ext_disc_${ed.discNumber}_non_contiguous_track_number`);
  }
  // 校验本地每一碟的轨号唯一性、无重复且与对应外部轨号 1:1 对齐
  for (let d = 0; d < unit.discs.length; d += 1) {
    const ld = unit.discs[d]!;
    const localNums = new Set<number>();
    let localDupNum = false;
    let localInvalidNum = false;
    for (const lt of ld.tracks) {
      if (typeof lt.trackNumber !== 'number' || !Number.isInteger(lt.trackNumber) || lt.trackNumber <= 0) {
        localInvalidNum = true;
      } else if (localNums.has(lt.trackNumber)) {
        localDupNum = true;
      } else {
        localNums.add(lt.trackNumber);
      }
    }
    if (!localDupNum && !localInvalidNum && localNums.size === ld.tracks.length) {
      for (let expected = 1; expected <= ld.tracks.length; expected += 1) {
        if (!localNums.has(expected)) {
          localInvalidNum = true;
          break;
        }
      }
    }
    if (localDupNum) strict2BBlockReasons.push(`local_disc_${ld.discNumber}_duplicate_track_number`);
    if (localInvalidNum) strict2BBlockReasons.push(`local_disc_${ld.discNumber}_incomplete_track_number`);
  }
  // 校验一对一配对后的碟号与轨号严格一致
  if (pairs.some(({ local, ext }) => (local.discNumber ?? 1) !== ext.discNumber || local.trackNumber !== ext.trackNumber)) {
    strict2BBlockReasons.push('pair_ordinal_mismatch');
  }
  // 校验非合辑/非古典专辑艺人无实质矛盾
  if (
    !unit.isCompilation &&
    !unit.classical.isClassical &&
    !placeholder(unit.displayArtist) &&
    !placeholder(candidate.artist) &&
    !artistMatch
  ) {
    strict2BBlockReasons.push('artist_mismatch_for_2b');
  }
  // 校验非占位曲名无整张矛盾或跨轨互换
  let incompatibleTitleCount = 0;
  let swappedTitleDetected = false;
  for (const { local, ext } of pairs) {
    if (isTitlePlaceholderWithArtist(local.title, local.artist) || placeholder(ext.title)) continue;
    if (!titlesCompatibleFor2B(local.title, ext.title, local.artist)) {
      incompatibleTitleCount += 1;
      if (
        pairs.some(
          (other) =>
            other.local.trackId !== local.trackId &&
            !isTitlePlaceholderWithArtist(other.local.title, other.local.artist) &&
            titlesCompatibleFor2B(other.local.title, ext.title, other.local.artist),
        )
      ) {
        swappedTitleDetected = true;
      }
    }
  }
  if (swappedTitleDetected) {
    strict2BBlockReasons.push('swapped_track_titles_for_2b');
  } else if (incompatibleTitleCount >= 2 || (comparableTitleCount > 0 && incompatibleTitleCount / comparableTitleCount > 0.5)) {
    strict2BBlockReasons.push(`track_titles_disagree_for_2b:${incompatibleTitleCount}/${comparableTitleCount}`);
  }
  const strict2BEligible = passed && hardConflicts.length === 0 && strict2BBlockReasons.length === 0;

  return {
    passed,
    hardConflicts,
    softNotes,
    partialAlbum,
    matchedTracks: pairs.length,
    comparableTracks,
    withinToleranceTracks,
    hasSufficientDurationEvidence,
    strict2BEligible,
    ...(strict2BBlockReasons.length > 0 ? { strict2BBlockReasons } : {}),
    maxDurationDeltaMs,
    avgDurationDeltaMs,
    score,
    editionDisambiguationScore,
    alignments,
  };
}

const DIRTY_TITLE_BRACKET_RE =
  /\s*(?:\((?:dirty[^)]*|remaster(?:ed)?(?:\s*\d{4})?|bonus\s*track|album\s*version|single\s*version|explicit|clean|hq|hd)\)|\[(?:[^\]\n]*(?:dirty|脏标|WAV|FLAC|APE|DSD|MP3|MQA|Hi-?Res|24bit|16bit|无损|無損)[^\]\n]*)\]|【[^】\n]*(?:dirty|脏标|WAV|FLAC|APE|DSD|无损|無損)[^】\n]*】)/giu;

const TRACK_MEANINGFUL_QUALIFIER_RE =
  /(?:\b(?:feat\.?|ft\.?|featuring|with\s+\S|live|unplugged|acoustic|demo|remix|instrumental|radio\s*edit|extended|orchestral|duet|mix|ver\.?|version)\b|现场|現場|不插电|不插電|伴奏|纯音乐|純音樂|合唱|独唱|獨唱|对唱|對唱|钢琴版|鋼琴版|粤语|粵語|国语|國語|日文版|英文版|演奏版)/iu;

const ALBUM_REGION_EDITION_RE =
  /(?:\b(?:japanese|japan|jp|hong\s*kong|hk|taiwan|tw|korean|kr|uk|us|eu|deluxe|special|limited|anniversary|bonus|first\s*press(?:ing)?|xrcd\d*|shm-?cd|k2hd|lpcd\d*|uhqcd|sacd|dsd|24k)\b|日版|日本版|港版|香港|台版|台湾|台灣|韩版|韓版|美版|欧版|歐版|首版|头版|頭版|限量|精装|精裝|珍藏|金碟|黑胶|黑膠|胶圈|膠圈|银圈|銀圈|三洋|东芝|東芝)/iu;

const COUNTRY_DISPLAY_PREFIX: Record<string, string> = {
  JP: '日版',
  HK: '港版',
  TW: '台版',
  KR: '韩版',
  US: '美版',
  GB: '英版',
  DE: '德版',
  FR: '法版',
  MY: '马来西亚版',
  SG: '新加坡版',
  CN: '引进版',
};

function stripLeadingTrackAndArtistNoise(title: string, artist?: string): string {
  let s = title.trim();
  if (artist && artist.trim().length > 0) {
    const aNorm = toMatchSimplified(artist.trim()).toLowerCase();
    const sNorm = toMatchSimplified(s).toLowerCase();
    for (const sep of [' - ', ' – ', ' — ', ' / ']) {
      if (sNorm.startsWith(`${aNorm}${sep}`)) {
        s = s.slice(artist.trim().length + sep.length).trim();
        break;
      }
    }
  }
  s = s.replace(/^\d{1,3}\s*[.\-_、]\s*/u, '').trim();
  return s;
}

function isTitlePlaceholderWithArtist(title: string | undefined, artist?: string): boolean {
  if (!title || placeholder(title)) return true;
  const stripped = stripLeadingTrackAndArtistNoise(title, artist);
  return placeholder(stripped);
}

function cleanTitleFor2BCompare(title: string, artist?: string): string {
  const withoutPrefix = stripLeadingTrackAndArtistNoise(title, artist);
  return withoutPrefix.replace(DIRTY_TITLE_BRACKET_RE, ' ').replace(/\s+/gu, ' ').trim();
}

function strictSemanticTrackKey(raw: string): string {
  return toMatchSimplified(raw)
    .toLowerCase()
    .replace(/[\s\-_.,'·•!?:;()（）[\]【】《》「」『』"+&/\\]+/gu, '');
}

function titlesCompatibleFor2B(localTitle: string, extTitle: string, localArtist?: string): boolean {
  if (isTitlePlaceholderWithArtist(localTitle, localArtist)) return true;
  const cl = cleanTitleFor2BCompare(localTitle, localArtist);
  const ce = cleanTitleFor2BCompare(extTitle);
  if (!cl || !ce) return false;
  // R6 #03: 严禁使用子串包含或 stripEditionNoise 放行 2B 改名！
  // 仅允许明确白名单（一致的艺人前缀、轨号前缀、格式脏括号、简繁与标点）剥离后完全等价，杜绝截短/加字/序号错位/版本互换/双客座丢人。
  return strictSemanticTrackKey(cl) === strictSemanticTrackKey(ce);
}

function localTitleDropsMeaningfulQualifier(localTitle: string, extTitle: string): boolean {
  if (!TRACK_MEANINGFUL_QUALIFIER_RE.test(localTitle)) return false;
  // 双向校验：只要本地含客座/现场/混音/纯音乐/语种等版本限定词，剥离格式脏标后与外部标题不完全等价即视为丢失或篡改限定词
  return strictSemanticTrackKey(cleanTitleFor2BCompare(localTitle)) !== strictSemanticTrackKey(cleanTitleFor2BCompare(extTitle));
}

function extractAlbumEditionCues(raw: string | undefined): Set<string> {
  const cues = new Set<string>();
  if (!raw || !raw.trim()) return cues;
  const s = toMatchSimplified(raw);
  // 地区标记（互斥检测）
  if (/\b(?:japanese|japan|jp)\b|日版|日本/iu.test(s)) cues.add('region:JP');
  if (/\b(?:hong\s*kong|hk)\b|港版|香港/iu.test(s)) cues.add('region:HK');
  if (/\b(?:taiwan|tw)\b|台版|台湾/iu.test(s)) cues.add('region:TW');
  if (/\b(?:korean|korea|kr)\b|韩版|韩国/iu.test(s)) cues.add('region:KR');
  if (/\b(?:uk|british|england|gb)\b|英版|英国/iu.test(s)) cues.add('region:UK');
  if (/\b(?:usa|us)\b|美版|美国/iu.test(s)) cues.add('region:US');
  if (/\b(?:eu|europe)\b|欧版|欧洲/iu.test(s)) cues.add('region:EU');
  if (/\b(?:german|germany|de)\b|德版|德国/iu.test(s)) cues.add('region:DE');
  if (/\b(?:french|france|fr)\b|法版|法国/iu.test(s)) cues.add('region:FR');
  if (/引进版|大陆版|内地版/iu.test(s)) cues.add('region:CN');
  // 物理介质与母带制式
  if (/xrcd24/iu.test(s)) cues.add('media:xrcd24');
  else if (/xrcd2/iu.test(s)) cues.add('media:xrcd2');
  else if (/\bxrcd\b/iu.test(s)) cues.add('media:xrcd');
  if (/shm-?cd/iu.test(s)) cues.add('media:shmcd');
  if (/k2hd/iu.test(s)) cues.add('media:k2hd');
  if (/lpcd\d*/iu.test(s)) cues.add('media:lpcd');
  if (/uhqcd/iu.test(s)) cues.add('media:uhqcd');
  if (/hqcd/iu.test(s)) cues.add('media:hqcd');
  if (/sacd/iu.test(s)) cues.add('media:sacd');
  if (/\bdsd\b/iu.test(s)) cues.add('media:dsd');
  if (/金碟|24k|gold\s*cd|黄金版/iu.test(s)) cues.add('media:gold');
  if (/黑胶|vinyl|\blp\b/iu.test(s)) cues.add('media:vinyl');
  if (/三洋/iu.test(s)) cues.add('media:sanyo');
  if (/东芝/iu.test(s)) cues.add('media:toshiba');
  if (/银圈|胶圈/iu.test(s)) cues.add('media:silver');
  // 压片与限量属性
  if (/首版|头版|first\s*press(?:ing)?|1st\s*press(?:ing)?/iu.test(s)) cues.add('ed:first');
  if (/限量|limited/iu.test(s)) cues.add('ed:limited');
  if (/豪华|deluxe/iu.test(s)) cues.add('ed:deluxe');
  if (/特别|special/iu.test(s)) cues.add('ed:special');
  if (/周年|anniversary/iu.test(s)) cues.add('ed:anniversary');
  if (/精装|珍藏|collector/iu.test(s)) cues.add('ed:collector');
  if (/bonus|加曲/iu.test(s)) cues.add('ed:bonus');
  return cues;
}

function getLocalCueTrackEvidence(
  unit: ReleaseUnitCandidate,
  tr: ReleaseUnitCandidate['tracks'][number],
): { title?: string; performer?: string } | undefined {
  const cues = unit.evidence.cueEvidence;
  if (!cues || cues.length === 0) return undefined;
  const relBase = tr.relativePath.replace(/\\/gu, '/').split('/').pop()?.toLowerCase() ?? '';
  let fallback: { title?: string; performer?: string } | undefined;
  for (const cue of cues) {
    if (!cue.tracks || cue.tracks.length === 0) continue;
    for (const ct of cue.tracks) {
      if (ct.trackNumber !== tr.trackNumber) continue;
      const cueFileBase = ct.file ? ct.file.replace(/\\/gu, '/').split('/').pop()?.toLowerCase() : '';
      const exactFileMatch = Boolean(cueFileBase && relBase && cueFileBase === relBase);
      const entry = {
        ...(ct.title && !placeholder(ct.title) ? { title: ct.title.trim() } : {}),
        ...(ct.performer && !placeholder(ct.performer) ? { performer: ct.performer.trim() } : {}),
      };
      if (!entry.title && !entry.performer) continue;
      if (exactFileMatch) return entry;
      if (!fallback && unit.discs.length === 1) fallback = entry;
    }
  }
  return fallback;
}

function resolveEffectiveEditionLabelFor2B(
  selected: ReleaseRecognitionCandidateSummary,
  localAlbum: string | undefined,
): string | undefined {
  const base = selected.editionLabel?.trim() || '';
  const countryCode = selected.country?.toUpperCase();
  const countryPrefix = countryCode ? COUNTRY_DISPLAY_PREFIX[countryCode] : undefined;
  if (!countryPrefix) return base || undefined;
  const localCues = extractAlbumEditionCues(localAlbum);
  if (localCues.size === 0) return base || undefined;
  // 若本地专辑名明确标了另一地区（如台版/日版/英版），绝不强行拼接候选国家前缀掩盖冲突
  const extRegionCue = countryCode === 'GB' ? 'region:UK' : `region:${countryCode}`;
  for (const c of localCues) {
    if (c.startsWith('region:') && c !== extRegionCue) {
      return base || undefined;
    }
  }
  const baseCues = extractAlbumEditionCues(base);
  if (baseCues.has(extRegionCue)) return base;
  return base ? `${countryPrefix} · ${base}` : countryPrefix;
}

function localAlbumDropsUnpreservedEditionCue(
  localAlbum: string | undefined,
  extAlbum: string | undefined,
  effectiveEditionLabel: string | undefined,
): boolean {
  if (!localAlbum || !extAlbum) return false;
  const localCues = extractAlbumEditionCues(localAlbum);
  if (localCues.size === 0) return false;
  const preservedCues = extractAlbumEditionCues(`${extAlbum} ${effectiveEditionLabel ?? ''}`);
  // 1. 双向地区互斥：本地写了某地区，外部/版次写了不同地区，一律拒绝覆盖
  for (const lc of localCues) {
    if (lc.startsWith('region:')) {
      for (const pc of preservedCues) {
        if (pc.startsWith('region:') && pc !== lc) return true;
      }
    }
  }
  // 2. 全量保留：本地声明的每一项地区/介质/限量/首版标记都必须在外部专辑名或 editionLabel 中得到完整承接
  for (const lc of localCues) {
    if (!preservedCues.has(lc)) return true;
  }
  return false;
}

function selectAcoustIdSampleTracks(unit: ReleaseUnitCandidate): Array<{ trackId: string; durationSeconds: number; relativePath: string }> {
  const eligible = unit.tracks
    .map((t) => ({
      trackId: t.trackId,
      durationSeconds: typeof t.durationMs === 'number' && t.durationMs > 0 ? t.durationMs / 1000 : 0,
      relativePath: t.relativePath,
    }))
    .filter((t) => t.durationSeconds >= 45 && t.durationSeconds <= 900);
  if (eligible.length <= 4) return eligible;
  // Spread across start / middle / late tracks for maximum disc disambiguation
  const indices = [
    0,
    Math.floor(eligible.length / 3),
    Math.floor((eligible.length * 2) / 3),
    eligible.length - 1,
  ];
  return [...new Set(indices)].map((idx) => eligible[idx]!);
}

/**
 * 依据认版结论和统一字段投影器，生成安全的逐轨治理补丁（绝不覆盖人工值与有效扫描原值；
 * 当显式启用 2B `autoNormalizeExact` 且四重强证据零冲突门禁全过时，仅允许规范未锁定的 title/album/editionLabel）。
 */
/** 2B 自动规范护栏阻止列表（与 release-organizer.ts 产出的结构告警码严格对齐，保留 disc_log_mismatch 兼容旧快照）。 */
export const BLOCKING_2B_STRUCTURAL_WARNINGS = new Set<string>([
  'cue_duplicate_source_offsets',
  'cue_cross_sheet_same_source_conflict',
  'mismatched_disc_log',
  'disc_log_mismatch',
  'member_mapping_pending',
]);

export function buildFieldPatchesFromRecognition(
  unit: ReleaseUnitCandidate,
  selected: ReleaseRecognitionCandidateSummary,
  state: ReleaseRecognitionState,
  suppressions?: ReadonlySet<string>,
  options: { readonly autoNormalizeExact?: boolean } = {},
): TrackFieldProposal[] {
  const isWeak = selected.evidenceTier === 'weak';
  const isGroupOnly = state === 'release_group';
  const layer: GovernanceFieldLayer = isWeak ? 'external_weak' : 'external_strong';
  const sourceTag = `${isWeak ? 'external-weak' : 'external-strong'}:${selected.source}:${selected.externalReleaseId}`;
  const alignByTrackId = new Map(selected.verification.alignments.map((a) => [a.localTrackId, a]));

  // 2B 严格独立门禁：唯一精确实体版 + 100% 满曲满碟满时长一对一无矛盾 + 无危险结构告警 + 显式开启 2B
  const hasBlockingStructuralWarning = Boolean(
    unit.structuralWarnings?.some((w) => BLOCKING_2B_STRUCTURAL_WARNINGS.has(w)),
  );
  const canAutoNormalize2B = Boolean(
    options.autoNormalizeExact &&
      state === 'exact_edition' &&
      !isWeak &&
      selected.evidenceTier === 'strong' &&
      selected.verification.passed &&
      selected.verification.hardConflicts.length === 0 &&
      selected.verification.hasSufficientDurationEvidence &&
      selected.verification.strict2BEligible === true &&
      !selected.verification.partialAlbum &&
      !selected.verification.softNotes.some((n) => n.startsWith('pressing_')) &&
      !hasBlockingStructuralWarning,
  );

  const proposals: TrackFieldProposal[] = [];

  for (const tr of unit.tracks) {
    // 整轨母带绝不允许被自动改写展示曲名/专辑名/版次（仅作发行证据）
    if (tr.isWholeDiscMaster) continue;

    const align = alignByTrackId.get(tr.trackId);
    const candidates: FieldCandidate[] = [];

    // Existing scan values
    if (tr.title) candidates.push({ field: 'title', layer: 'scan', source: 'scan', value: tr.title });
    if (tr.artist) candidates.push({ field: 'artist', layer: 'scan', source: 'scan', value: tr.artist });
    if (tr.album) candidates.push({ field: 'album', layer: 'scan', source: 'scan', value: tr.album });
    if (tr.albumArtist) candidates.push({ field: 'albumArtist', layer: 'scan', source: 'scan', value: tr.albumArtist });
    if (tr.year) candidates.push({ field: 'year', layer: 'scan', source: 'scan', value: tr.year });
    if (tr.existingEditionLabel && tr.existingEditionLabel.trim()) {
      candidates.push({ field: 'editionLabel', layer: 'scan', source: 'scan', value: tr.existingEditionLabel.trim() });
    }

    const fp = unit.evidence.evidenceFingerprint;
    const supp = (field: string) =>
      buildSuppressionKey({ scope: 'track', targetId: tr.trackId, kind: 'field', valueKey: `${field}:${selected.source}` });

    // R6 #02/#03: 补占位曲名与 2B 规范旧值共用同一套逐曲否决规则（艺人冲突 + 本地 CUE 版本说明冲突）
    const localCue = getLocalCueTrackEvidence(unit, tr);
    const trackArtistContradicts = Boolean(
      !unit.isCompilation &&
        !unit.classical.isClassical &&
        align?.externalArtist &&
        !placeholder(align.externalArtist) &&
        ((tr.artist && !placeholder(tr.artist) && !artistsSimilar(tr.artist, align.externalArtist)) ||
          (localCue?.performer && !artistsSimilar(localCue.performer, align.externalArtist))),
    );
    const localCueTitleConflicts = Boolean(
      localCue?.title &&
        align?.externalTitle &&
        !placeholder(align.externalTitle) &&
        (!titlesCompatibleFor2B(localCue.title, align.externalTitle, tr.artist) ||
          localTitleDropsMeaningfulQualifier(localCue.title, align.externalTitle)),
    );
    const trackIsPlaceholder = isTitlePlaceholderWithArtist(tr.title, tr.artist);
    const trackTitleSafeFor2B = Boolean(
      canAutoNormalize2B &&
        align?.externalTitle &&
        !trackArtistContradicts &&
        !localCueTitleConflicts &&
        (trackIsPlaceholder ||
          (titlesCompatibleFor2B(tr.title ?? '', align.externalTitle, tr.artist) &&
            !localTitleDropsMeaningfulQualifier(tr.title ?? '', align.externalTitle))),
    );
    const titleLayer: GovernanceFieldLayer = trackTitleSafeFor2B ? 'local_governance' : layer;

    // External proposals (only fill missing/placeholder when artist & local CUE do not conflict; under 2B gate, normalize unlocked scan values)
    if (align?.externalTitle && !placeholder(align.externalTitle) && !trackArtistContradicts && !localCueTitleConflicts) {
      // 若本地标题形如 "歌手 - Track 03" 实质是占位名，且无艺人/本地 CUE 版本冲突，方可视作可安全补全
      if (trackIsPlaceholder && tr.title && !placeholder(tr.title)) {
        candidates.push({
          field: 'title',
          layer: 'local_governance',
          source: sourceTag,
          value: align.externalTitle,
          confidence: selected.verification.score,
          evidenceFingerprint: fp,
          suppressionKey: supp('title'),
        });
      } else {
        candidates.push({
          field: 'title',
          layer: titleLayer,
          source: sourceTag,
          value: align.externalTitle,
          confidence: selected.verification.score,
          evidenceFingerprint: fp,
          suppressionKey: supp('title'),
        });
      }
    }
    const extArtist = align?.externalArtist || (!unit.isCompilation ? selected.artist : undefined);
    if (extArtist && !placeholder(extArtist) && !unit.classical.isClassical) {
      candidates.push({
        field: 'artist',
        layer,
        source: sourceTag,
        value: extArtist,
        confidence: selected.verification.score,
        evidenceFingerprint: fp,
        suppressionKey: supp('artist'),
      });
    }
    const effectiveEditionLabel =
      !isWeak && !isGroupOnly ? resolveEffectiveEditionLabelFor2B(selected, tr.album) : undefined;
    const albumSafeFor2B = Boolean(
      canAutoNormalize2B &&
        selected.title &&
        !localAlbumDropsUnpreservedEditionCue(tr.album, selected.title, effectiveEditionLabel),
    );
    const albumLayer: GovernanceFieldLayer = albumSafeFor2B ? 'local_governance' : layer;
    if (selected.title && !placeholder(selected.title) && (!isWeak || placeholder(tr.album))) {
      candidates.push({
        field: 'album',
        layer: albumLayer,
        source: sourceTag,
        value: selected.title,
        confidence: selected.verification.score,
        evidenceFingerprint: fp,
        suppressionKey: supp('album'),
      });
    }
    if (selected.year) {
      candidates.push({
        field: 'year',
        layer,
        source: sourceTag,
        value: selected.year,
        confidence: selected.verification.score,
        evidenceFingerprint: fp,
        suppressionKey: supp('year'),
      });
    }

    // Pressing-specific fields ONLY on strong exact_edition; existing non-empty editionLabel only normalized when 2B gate passes
    if (!isWeak && !isGroupOnly) {
      const hasExistingEdition = Boolean(tr.existingEditionLabel && tr.existingEditionLabel.trim().length > 0);
      if (effectiveEditionLabel && (!hasExistingEdition || canAutoNormalize2B)) {
        candidates.push({
          field: 'editionLabel',
          layer: canAutoNormalize2B ? 'local_governance' : layer,
          source: sourceTag,
          value: effectiveEditionLabel,
          confidence: selected.verification.score,
          evidenceFingerprint: fp,
          suppressionKey: supp('editionLabel'),
        });
      }
      if (selected.label) {
        candidates.push({
          field: 'label',
          layer,
          source: sourceTag,
          value: selected.label,
          confidence: selected.verification.score,
          evidenceFingerprint: fp,
          suppressionKey: supp('label'),
        });
      }
      if (selected.catalogNumber) {
        candidates.push({
          field: 'catalogNumber',
          layer,
          source: sourceTag,
          value: selected.catalogNumber,
          confidence: selected.verification.score,
          evidenceFingerprint: fp,
          suppressionKey: supp('catalogNumber'),
        });
      }
      if (selected.barcode) {
        candidates.push({
          field: 'barcode',
          layer,
          source: sourceTag,
          value: selected.barcode,
          confidence: selected.verification.score,
          evidenceFingerprint: fp,
          suppressionKey: supp('barcode'),
        });
      }
    }

    const resolved = resolveGovernanceFields(candidates, {
      currentEvidenceFingerprint: fp,
      ...(suppressions ? { suppressions } : {}),
    });

    const changedFields: Partial<Record<GovernanceResolvedFieldName, string | number | null>> = {};
    for (const [field, prov] of resolved.provenance.entries()) {
      if (prov.source === sourceTag) {
        // 避免无意义自覆盖：与当前 scan 值完全一致则不发补丁
        const prevVal =
          field === 'title'
            ? tr.title
            : field === 'artist'
              ? tr.artist
              : field === 'album'
                ? tr.album
                : field === 'year'
                  ? tr.year
                  : field === 'editionLabel'
                    ? tr.existingEditionLabel
                    : undefined;
        if (prevVal !== undefined && prevVal !== null && String(prevVal).trim() === String(prov.value ?? '').trim()) {
          continue;
        }
        changedFields[field] = prov.value;
      }
    }

    if (Object.keys(changedFields).length > 0) {
      proposals.push({
        trackId: tr.trackId,
        layer: canAutoNormalize2B ? 'local_governance' : layer,
        source: sourceTag,
        fields: changedFields,
      });
    }
  }

  return proposals;
}

function summarizeCandidate(
  unit: ReleaseUnitCandidate,
  cand: ExternalReleaseCandidate,
  method: RecognitionMatchMethod,
): ReleaseRecognitionCandidateSummary {
  const verification = verifyReleaseCandidateStructure(unit, cand, method);
  const trackCount = cand.discs.reduce((acc, d) => acc + d.tracks.length, 0);
  return {
    source: cand.source,
    evidenceTier: cand.evidenceTier,
    method,
    externalReleaseId: cand.externalReleaseId,
    ...(cand.externalGroupId ? { externalGroupId: cand.externalGroupId } : {}),
    title: cand.title,
    artist: cand.artist,
    ...(cand.year !== undefined ? { year: cand.year } : {}),
    ...(cand.country ? { country: cand.country } : {}),
    ...(cand.media ? { media: cand.media } : {}),
    ...(cand.label ? { label: cand.label } : {}),
    ...(cand.catalogNumber ? { catalogNumber: cand.catalogNumber } : {}),
    ...(cand.barcode ? { barcode: cand.barcode } : {}),
    ...(cand.editionLabel ? { editionLabel: cand.editionLabel } : {}),
    ...(cand.artworkUrl ? { artworkUrl: cand.artworkUrl } : {}),
    trackCount,
    verification,
  };
}

function hasPressingLevelProof(
  unit: ReleaseUnitCandidate,
  candidate: ReleaseRecognitionCandidateSummary,
  method: RecognitionMatchMethod,
  fromCueEstimatedDiscId: boolean,
): boolean {
  if (!candidate.verification.hasSufficientDurationEvidence) return false;
  if (
    unit.structuralWarnings?.includes('cue_duplicate_source_offsets') ||
    unit.structuralWarnings?.includes('cue_cross_sheet_same_source_conflict')
  ) {
    return false;
  }
  const hasPressingConflict = candidate.verification.softNotes.some((n) => n.startsWith('pressing_'));
  if (hasPressingConflict) return false;
  if (method === 'mb_album_id') return true;
  if (candidate.barcode && unit.evidence.barcodes.some((b) => barcodesEquivalent(b, candidate.barcode))) return true;
  if (
    candidate.catalogNumber &&
    unit.evidence.catalogNumbers.some((c) => normalizeAlnumCode(c) === normalizeAlnumCode(candidate.catalogNumber!))
  ) {
    return true;
  }
  if (fromCueEstimatedDiscId) return false;
  return candidate.verification.editionDisambiguationScore >= 20;
}

function decideFromCandidates(
  unit: ReleaseUnitCandidate,
  evaluated: readonly ReleaseRecognitionCandidateSummary[],
  method: RecognitionMatchMethod,
  stopOnConflict: boolean,
  suppressions?: ReadonlySet<string>,
  opts: {
    partialFailure?: boolean;
    fromCueEstimatedDiscId?: boolean;
    upstreamStatus?: UpstreamLookupStatus;
    autoNormalizeExact?: boolean;
  } = {},
): ReleaseRecognitionOutcome | null {
  const partialFailure = Boolean(opts.partialFailure);
  const fromCueEstimatedDiscId = Boolean(opts.fromCueEstimatedDiscId);
  const autoNormalizeExact = Boolean(opts.autoNormalizeExact);
  const effectiveLookupStatus: UpstreamLookupStatus | undefined = partialFailure
    ? opts.upstreamStatus && opts.upstreamStatus !== 'ok' && opts.upstreamStatus !== 'not_found'
      ? opts.upstreamStatus
      : 'partial_failed'
    : undefined;
  const filtered = evaluated.filter((c) => {
    const sk = buildSuppressionKey({
      scope: 'release',
      targetId: unit.releaseUnitKey,
      kind: 'recognition',
      valueKey: `${c.source}:${c.externalReleaseId}`,
    });
    return !suppressions?.has(sk);
  });
  if (filtered.length === 0) return null;

  const passed = filtered
    .filter((c) => c.verification.passed)
    .sort(
      (a, b) =>
        b.verification.editionDisambiguationScore - a.verification.editionDisambiguationScore ||
        b.verification.score - a.verification.score ||
        a.verification.avgDurationDeltaMs - b.verification.avgDurationDeltaMs ||
        (a.year ?? 9999) - (b.year ?? 9999),
    );

  if (passed.length === 0) {
    if (stopOnConflict) {
      const reasons = [...new Set(filtered.flatMap((c) => c.verification.hardConflicts))];
      return {
        releaseUnitKey: unit.releaseUnitKey,
        evidenceFingerprint: unit.evidence.evidenceFingerprint,
        state: 'conflict_pending',
        method,
        confidence: 0,
        conflictReasons: reasons.length > 0 ? reasons : ['structural_verification_failed'],
        candidates: filtered.slice(0, 5),
        trackProposals: [],
        ...(partialFailure ? { partialFailure: true, lookupStatus: 'partial_failed' as const } : {}),
      };
    }
    return null;
  }

  // P0-D: 外部候选缺少足够可比时长（<50% 蓝图下限）时，严禁自动定版写入，仅列为参考候选交人工核对
  const best = passed[0]!;
  if (!best.verification.hasSufficientDurationEvidence && !(method === 'cd_toc' && !fromCueEstimatedDiscId)) {
    return {
      releaseUnitKey: unit.releaseUnitKey,
      evidenceFingerprint: unit.evidence.evidenceFingerprint,
      state: 'conflict_pending',
      method,
      confidence: best.verification.score,
      conflictReasons: [
        `insufficient_comparable_durations:${best.verification.comparableTracks}/${best.verification.matchedTracks}`,
        ...(partialFailure ? ['upstream_partial_failure'] : []),
      ],
      candidates: passed.slice(0, 5),
      trackProposals: [],
      ...(partialFailure ? { partialFailure: true, ...(effectiveLookupStatus ? { lookupStatus: effectiveLookupStatus } : {}) } : {}),
    };
  }

  // Weak source path: NEVER exact_edition / release_group, ONLY local_curated (fill gaps only!)
  if (best.evidenceTier === 'weak') {
    const distinctWeakGroups = new Set(passed.map((p) => normalizeCompareKey(`${p.title}:${p.artist}`)));
    if (distinctWeakGroups.size > 1 && best.verification.score - (passed[1]?.verification.score ?? 0) < 0.08) {
      return {
        releaseUnitKey: unit.releaseUnitKey,
        evidenceFingerprint: unit.evidence.evidenceFingerprint,
        state: 'conflict_pending',
        method,
        confidence: best.verification.score,
        conflictReasons: ['multiple_ambiguous_weak_candidates', ...(partialFailure ? ['upstream_partial_failure'] : [])],
        candidates: passed.slice(0, 5),
        trackProposals: [],
        ...(partialFailure ? { partialFailure: true, ...(effectiveLookupStatus ? { lookupStatus: effectiveLookupStatus } : {}) } : {}),
      };
    }
    const trackProposals = buildFieldPatchesFromRecognition(unit, best, 'local_curated', suppressions);
    return {
      releaseUnitKey: unit.releaseUnitKey,
      evidenceFingerprint: unit.evidence.evidenceFingerprint,
      state: 'local_curated',
      method,
      confidence: best.verification.score,
      selected: best,
      conflictReasons: partialFailure ? ['upstream_partial_failure'] : [],
      candidates: passed.slice(0, 5),
      trackProposals,
      ...(best.artworkUrl ? { artworkUrl: best.artworkUrl } : {}),
      ...(partialFailure ? { partialFailure: true, ...(effectiveLookupStatus ? { lookupStatus: effectiveLookupStatus } : {}) } : {}),
    };
  }

  // P0-2 + P1-1: Strong source path with single candidate — NEVER auto-grant `exact_edition` without pressing-level proof or under partial upstream failure!
  if (passed.length === 1) {
    const pressingConflicts = best.verification.softNotes.filter((n) => n.startsWith('pressing_'));
    if (pressingConflicts.length > 0) {
      return {
        releaseUnitKey: unit.releaseUnitKey,
        evidenceFingerprint: unit.evidence.evidenceFingerprint,
        state: 'conflict_pending',
        method,
        confidence: best.verification.score,
        conflictReasons: [...pressingConflicts, ...(partialFailure ? ['upstream_partial_failure'] : [])],
        candidates: [best],
        trackProposals: [],
        ...(partialFailure ? { partialFailure: true, lookupStatus: 'partial_failed' as const } : {}),
      };
    }
    const canBeExact = !partialFailure && hasPressingLevelProof(unit, best, method, fromCueEstimatedDiscId);
    const state: ReleaseRecognitionState = canBeExact ? 'exact_edition' : 'release_group';
    const trackProposals = buildFieldPatchesFromRecognition(unit, best, state, suppressions, { autoNormalizeExact });
    return {
      releaseUnitKey: unit.releaseUnitKey,
      evidenceFingerprint: unit.evidence.evidenceFingerprint,
      state,
      method,
      confidence: best.verification.score,
      selected: best,
      ...(best.externalGroupId ? { groupId: best.externalGroupId } : {}),
      conflictReasons: partialFailure ? ['upstream_partial_failure'] : [],
      candidates: [best],
      trackProposals,
      ...(best.artworkUrl ? { artworkUrl: best.artworkUrl } : {}),
      ...(partialFailure ? { partialFailure: true, lookupStatus: 'partial_failed' as const } : {}),
    };
  }

  // Multiple verified strong candidates: check whether they belong to the SAME Release Group
  const groupKeys = new Set(
    passed.map((c) => c.externalGroupId || `${c.source}:${normalizeCompareKey(c.title)}:${normalizeCompareKey(c.artist)}`),
  );

  if (groupKeys.size === 1) {
    // 3.1: 合并同组多候选时绝不可吞掉单条候选的版次反证（如 E03 MY vs 双 HK 候选）！
    const perCandidatePressingConflicts = passed.map((c) =>
      c.verification.softNotes.filter((n) => n.startsWith('pressing_')),
    );
    const everyCandidateHasPressingConflict =
      perCandidatePressingConflicts.length > 0 && perCandidatePressingConflicts.every((arr) => arr.length > 0);
    const mergedPressingConflicts = [...new Set(perCandidatePressingConflicts.flat())];

    if (everyCandidateHasPressingConflict) {
      return {
        releaseUnitKey: unit.releaseUnitKey,
        evidenceFingerprint: unit.evidence.evidenceFingerprint,
        state: 'conflict_pending',
        method,
        confidence: best.verification.score,
        conflictReasons: [
          ...mergedPressingConflicts,
          ...(partialFailure ? ['upstream_partial_failure'] : []),
        ],
        candidates: passed.slice(0, 5),
        trackProposals: [],
        ...(partialFailure ? { partialFailure: true, lookupStatus: 'partial_failed' as const } : {}),
      };
    }

    const nonConflicting = passed.filter(
      (c) => !c.verification.softNotes.some((n) => n.startsWith('pressing_')),
    );
    const effectiveBest = nonConflicting[0] ?? best;
    const effectiveSecond = (nonConflicting.length > 1 ? nonConflicting[1] : passed.find((c) => c !== effectiveBest))!;
    const clearEditionWinner =
      !partialFailure &&
      !effectiveBest.verification.softNotes.some((n) => n.startsWith('pressing_')) &&
      hasPressingLevelProof(unit, effectiveBest, method, fromCueEstimatedDiscId) &&
      effectiveBest.verification.editionDisambiguationScore - effectiveSecond.verification.editionDisambiguationScore >= 10;

    const state: ReleaseRecognitionState = clearEditionWinner ? 'exact_edition' : 'release_group';
    const representativePool = nonConflicting.length > 0 ? nonConflicting : passed;
    const representative = clearEditionWinner
      ? effectiveBest
      : [...representativePool].sort((a, b) => (a.year ?? 9999) - (b.year ?? 9999) || b.verification.score - a.verification.score)[0]!;
    const trackProposals = buildFieldPatchesFromRecognition(unit, representative, state, suppressions, { autoNormalizeExact });
    return {
      releaseUnitKey: unit.releaseUnitKey,
      evidenceFingerprint: unit.evidence.evidenceFingerprint,
      state,
      method,
      confidence: representative.verification.score,
      selected: representative,
      ...(representative.externalGroupId ? { groupId: representative.externalGroupId } : {}),
      conflictReasons: [
        ...(partialFailure ? ['upstream_partial_failure'] : []),
      ],
      candidates: passed.slice(0, 5),
      trackProposals,
      ...(representative.artworkUrl ? { artworkUrl: representative.artworkUrl } : {}),
      ...(partialFailure ? { partialFailure: true, lookupStatus: 'partial_failed' as const } : {}),
    };
  }

  // Multiple verified candidates across DIFFERENT release groups:
  // Allow clear winner ONLY if one has strong local pressing evidence (barcode/catno), no pressing conflicts, and the others don't, with no partial failure.
  const second = passed[1]!;
  if (
    !partialFailure &&
    !best.verification.softNotes.some((n) => n.startsWith('pressing_')) &&
    hasPressingLevelProof(unit, best, method, fromCueEstimatedDiscId) &&
    best.verification.editionDisambiguationScore >= 35 &&
    second.verification.editionDisambiguationScore === 0
  ) {
    const trackProposals = buildFieldPatchesFromRecognition(unit, best, 'exact_edition', suppressions, { autoNormalizeExact });
    return {
      releaseUnitKey: unit.releaseUnitKey,
      evidenceFingerprint: unit.evidence.evidenceFingerprint,
      state: 'exact_edition',
      method,
      confidence: best.verification.score,
      selected: best,
      ...(best.externalGroupId ? { groupId: best.externalGroupId } : {}),
      conflictReasons: [],
      candidates: passed.slice(0, 5),
      trackProposals,
      ...(best.artworkUrl ? { artworkUrl: best.artworkUrl } : {}),
    };
  }

  // Otherwise: NEVER guess between different release groups! Surface cleanly to Conflict Workbench.
  return {
    releaseUnitKey: unit.releaseUnitKey,
    evidenceFingerprint: unit.evidence.evidenceFingerprint,
    state: 'conflict_pending',
    method,
    confidence: best.verification.score,
    conflictReasons: ['multiple_distinct_release_groups', ...(partialFailure ? ['upstream_partial_failure'] : [])],
    candidates: passed.slice(0, 5),
    trackProposals: [],
    ...(partialFailure ? { partialFailure: true, lookupStatus: 'partial_failed' as const } : {}),
  };
}

/**
 * 执行整张发行单元的 7 级确定性识别漏斗。
 */
export async function recognizeReleaseUnit(
  unit: ReleaseUnitCandidate,
  port: ReleaseSourceLookupPort,
  options: {
    readonly signal?: AbortSignal;
    readonly suppressions?: ReadonlySet<string>;
    readonly allowWeakCnFallback?: boolean;
    readonly autoNormalizeExact?: boolean;
  } = {},
): Promise<ReleaseRecognitionOutcome> {
  const { signal, suppressions, autoNormalizeExact = false } = options;

  // Check if the user explicitly marked this release unit as an independent local release
  const independentKey = buildSuppressionKey({
    scope: 'release',
    targetId: unit.releaseUnitKey,
    kind: 'recognition',
    valueKey: 'independent_local',
  });
  if (suppressions?.has(independentKey)) {
    return {
      releaseUnitKey: unit.releaseUnitKey,
      evidenceFingerprint: unit.evidence.evidenceFingerprint,
      state: 'independent_local',
      method: 'none',
      confidence: 1,
      conflictReasons: [],
      candidates: [],
      trackProposals: [],
    };
  }

  // Loose singles are intentionally excluded from album-level recognition
  if (unit.kind === 'loose_singles') {
    return {
      releaseUnitKey: unit.releaseUnitKey,
      evidenceFingerprint: unit.evidence.evidenceFingerprint,
      state: 'unmatched',
      method: 'none',
      confidence: 0,
      conflictReasons: [],
      candidates: [],
      trackProposals: [],
    };
  }

  let sawUpstreamFailure: UpstreamLookupStatus | undefined;
  let anyUpstreamPartialFailure = false;
  const recordDiag = (): LookupCallDiagnostics => {
    const d = port.consumeLastCallDiagnostics?.() ?? { status: 'ok' as const, partialFailure: false };
    if (d.status === 'rate_limited' || d.status === 'unavailable' || d.status === 'auth_error' || d.status === 'partial_failed') {
      sawUpstreamFailure = d.status;
      anyUpstreamPartialFailure = true;
    } else if (d.partialFailure) {
      anyUpstreamPartialFailure = true;
      sawUpstreamFailure ??= 'partial_failed';
    }
    return d;
  };

  // Tier 1: Explicit MusicBrainz Release UUID
  if (unit.evidence.musicBrainzAlbumId && port.lookupByMbAlbumId) {
    const hit = await port.lookupByMbAlbumId(unit.evidence.musicBrainzAlbumId, signal);
    const diag = recordDiag();
    if (hit) {
      const outcome = decideFromCandidates(unit, [summarizeCandidate(unit, hit, 'mb_album_id')], 'mb_album_id', true, suppressions, {
        partialFailure: anyUpstreamPartialFailure || diag.partialFailure,
        autoNormalizeExact,
        ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
      });
      if (outcome) return outcome;
    }
  }

  // Tier 2: CD TOC / DiscID (区分实测日志 DiscID 与 CUE 估算 DiscID；CUE 估算绝不自动落精确版，且须与本地署名一致)
  if (unit.evidence.discIds.length > 0 && port.lookupByDiscId) {
    const exactLogDiscs = unit.evidence.discIds.filter((d) => d.origin !== 'cue_estimated');
    const cueEstDiscs = unit.evidence.discIds.filter((d) => d.origin === 'cue_estimated');
    const targetDiscs = exactLogDiscs.length > 0 ? exactLogDiscs : cueEstDiscs;
    const fromCueEstimated = exactLogDiscs.length === 0;
    const hits: ExternalReleaseCandidate[] = [];
    let anyPartial = false;
    for (const d of targetDiscs.slice(0, 2)) {
      const list = await port.lookupByDiscId(d.musicBrainzDiscId, signal);
      const diag = recordDiag();
      if (diag.partialFailure) anyPartial = true;
      hits.push(...list);
    }
    if (hits.length > 0) {
      // CUE 估算盘号遇到艺人明显冲突时（如李玟 vs Various Artists），降级给冲突待拍板而非自动采纳
      const summarized = hits.map((h) => {
        const s = summarizeCandidate(unit, h, 'cd_toc');
        if (
          fromCueEstimated &&
          !placeholder(unit.displayArtist) &&
          !unit.isCompilation &&
          !artistsSimilar(unit.displayArtist, h.artist)
        ) {
          return {
            ...s,
            verification: {
              ...s.verification,
              passed: false,
              hardConflicts: [...s.verification.hardConflicts, 'cue_estimated_artist_mismatch'],
            },
          };
        }
        return s;
      });
      const outcome = decideFromCandidates(unit, summarized, 'cd_toc', true, suppressions, {
        partialFailure: anyUpstreamPartialFailure || anyPartial,
        fromCueEstimatedDiscId: fromCueEstimated,
        autoNormalizeExact,
        ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
      });
      if (outcome) return outcome;
    }
  }

  // Tier 3: Barcode (MusicBrainz + Discogs)
  if (unit.evidence.barcodes.length > 0 && port.lookupByBarcode) {
    const hits: ExternalReleaseCandidate[] = [];
    let anyPartial = false;
    for (const bc of unit.evidence.barcodes.slice(0, 2)) {
      const list = await port.lookupByBarcode(bc, signal);
      const diag = recordDiag();
      if (diag.partialFailure) anyPartial = true;
      hits.push(...list);
    }
    if (hits.length > 0) {
      const outcome = decideFromCandidates(
        unit,
        hits.map((h) => summarizeCandidate(unit, h, 'barcode')),
        'barcode',
        true,
        suppressions,
        {
          partialFailure: anyUpstreamPartialFailure || anyPartial,
          autoNormalizeExact,
          ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
        },
      );
      if (outcome) return outcome;
    }
  }

  // Tier 4: Label + Catalog Number (Discogs + MusicBrainz — strong for HK/TW/JP audiophile pressings)
  if (unit.evidence.catalogNumbers.length > 0 && port.lookupByCatalogNumber) {
    const hits: ExternalReleaseCandidate[] = [];
    let anyPartial = false;
    for (const catno of unit.evidence.catalogNumbers.slice(0, 2)) {
      const list = await port.lookupByCatalogNumber(
        {
          catalogNumber: catno,
          ...(unit.evidence.labels[0] ? { label: unit.evidence.labels[0] } : {}),
          artist: unit.displayArtist,
          title: unit.displayTitle,
        },
        signal,
      );
      const diag = recordDiag();
      if (diag.partialFailure) anyPartial = true;
      hits.push(...list);
    }
    if (hits.length > 0) {
      const outcome = decideFromCandidates(
        unit,
        hits.map((h) => summarizeCandidate(unit, h, 'catalog_number')),
        'catalog_number',
        // Stop on conflict only when catalogNumber came from explicit embedded tag (not folder hint)
        unit.tracks.some((t) =>
          Object.entries(t.rawFields).some(
            ([k, v]) => /^(?:catalognumber|catno|catalog_number|catalog)$/iu.test(k) && v !== undefined && v !== null && String(v).trim().length > 0,
          ),
        ),
        suppressions,
        {
          partialFailure: anyUpstreamPartialFailure || anyPartial,
          autoNormalizeExact,
          ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
        },
      );
      if (outcome) return outcome;
    }
  }

  // Tier 5: ISRC sampling (up to 4 tracks)
  if (unit.evidence.isrcs.length > 0 && port.lookupByIsrcs) {
    const sampleIsrcs = unit.evidence.isrcs.slice(0, 4).map((x) => x.isrc);
    const hits = await port.lookupByIsrcs(sampleIsrcs, signal);
    const diag = recordDiag();
    if (hits.length > 0) {
      const outcome = decideFromCandidates(
        unit,
        hits.map((h) => summarizeCandidate(unit, h, 'isrc_sample')),
        'isrc_sample',
        true,
        suppressions,
        {
          partialFailure: anyUpstreamPartialFailure || diag.partialFailure,
          autoNormalizeExact,
          ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
        },
      );
      if (outcome) return outcome;
    }
  }

  // Tier 6: Multi-track AcoustID sampling (works for duets, compilations, and zero-tag WAVs!)
  if (port.lookupByAcoustIdSamples) {
    const samples = selectAcoustIdSampleTracks(unit);
    if (samples.length > 0) {
      const hits = await port.lookupByAcoustIdSamples(samples, signal);
      const diag = recordDiag();
      if (hits.length > 0) {
        const outcome = decideFromCandidates(
          unit,
          hits.map((h) => summarizeCandidate(unit, h, 'acoustid_sample')),
          'acoustid_sample',
          false,
          suppressions,
          {
            partialFailure: anyUpstreamPartialFailure || diag.partialFailure,
            autoNormalizeExact,
            ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
          },
        );
        if (outcome) return outcome;
      }
    }
  }

  // Tier 7a: Strong name + artist + trackCount search (MusicBrainz + Discogs)
  const hasRealTitle = !placeholder(unit.displayTitle);
  const hasRealArtist = unit.isCompilation || unit.classical.isClassical || !placeholder(unit.displayArtist);
  if (hasRealTitle && hasRealArtist && port.searchStrongByName) {
    const exactHits = await port.searchStrongByName(
      {
        title: unit.displayTitle,
        artist: unit.displayArtist,
        trackCount: unit.tracks.length,
        isCompilation: unit.isCompilation,
        isClassical: unit.classical.isClassical,
        ...(unit.classical.composer ? { composer: unit.classical.composer } : {}),
      },
      signal,
    );
    const diag1 = recordDiag();
    if (exactHits.length > 0) {
      const outcome = decideFromCandidates(
        unit,
        exactHits.map((h) => summarizeCandidate(unit, h, 'name_search')),
        'name_search',
        false,
        suppressions,
        {
          partialFailure: anyUpstreamPartialFailure || diag1.partialFailure,
          autoNormalizeExact,
          ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
        },
      );
      if (outcome) return outcome;
    }

    // Retry ONCE with bracketed edition noise stripped if initial search had zero verified hits
    const stripped = stripEditionNoise(unit.displayTitle);
    if (stripped && stripped !== unit.displayTitle) {
      const strippedHits = await port.searchStrongByName(
        {
          title: stripped,
          artist: unit.displayArtist,
          trackCount: unit.tracks.length,
          isCompilation: unit.isCompilation,
          isClassical: unit.classical.isClassical,
          ...(unit.classical.composer ? { composer: unit.classical.composer } : {}),
        },
        signal,
      );
      const diag2 = recordDiag();
      if (strippedHits.length > 0) {
        const outcome = decideFromCandidates(
          unit,
          strippedHits.map((h) => summarizeCandidate(unit, h, 'name_search_stripped')),
          'name_search_stripped',
          false,
          suppressions,
          {
            partialFailure: anyUpstreamPartialFailure || diag2.partialFailure,
            autoNormalizeExact,
            ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
          },
        );
        if (outcome) return outcome;
      }
    }
  }

  // Tier 7b: Controlled Weak CN Source fallback (Netease / iTunes — strictly fill gaps only, NEVER group!)
  if ((options.allowWeakCnFallback ?? true) && hasRealTitle && port.searchWeakCnByName) {
    const weakHits = await port.searchWeakCnByName(
      {
        title: stripEditionNoise(unit.displayTitle) || unit.displayTitle,
        artist: unit.displayArtist,
        trackCount: unit.tracks.length,
        isCompilation: unit.isCompilation,
      },
      signal,
    );
    const diagW = recordDiag();
    if (weakHits.length > 0) {
      const outcome = decideFromCandidates(
        unit,
        weakHits.map((h) => summarizeCandidate(unit, h, 'weak_cn_search')),
        'weak_cn_search',
        false,
        suppressions,
        {
          partialFailure: anyUpstreamPartialFailure || diagW.partialFailure,
          ...(sawUpstreamFailure ? { upstreamStatus: sawUpstreamFailure } : {}),
        },
      );
      if (outcome) return outcome;
    }
  }

  return {
    releaseUnitKey: unit.releaseUnitKey,
    evidenceFingerprint: unit.evidence.evidenceFingerprint,
    state: 'unmatched',
    method: 'none',
    confidence: 0,
    conflictReasons: [],
    candidates: [],
    trackProposals: [],
    lookupStatus: sawUpstreamFailure ?? 'not_found',
    ...(sawUpstreamFailure ? { partialFailure: true } : {}),
  };
}
