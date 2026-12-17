import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  LibraryGovernanceArtistAliasRule,
  LibraryGovernanceBatchSummary,
  LibraryGovernanceSacdMasterRecord,
  LibraryGovernanceTrackRole,
} from '@music-bridge/contracts';

export interface TrackGovernanceOverlayRecord {
  trackId: string;
  role: LibraryGovernanceTrackRole;
  title?: string;
  artist?: string;
  canonicalArtist?: string;
  album?: string;
  year?: number;
  language?: string;
  region?: string;
  primaryGenre?: string;
  subGenres?: readonly string[];
  genreConfidence?: number;
  genreSource?: string;
  linkedMasterAssetId?: string;
  editionKind?: string;
  editionLabel?: string;
  confidence: number;
  ruleSource: string;
  batchId?: string;
  updatedAt: number;
}

export interface DurationCacheRecord {
  assetId: string;
  relative: string;
  durationMs: number;
  sampleRate?: number;
  bitDepth?: number;
  channels?: number;
  scannedAt: number;
}

export interface ArtworkOverrideRecord {
  albumKey: string;
  rootId: string;
  relativeDir: string;
  filePath: string;
  sourceLabel: string;
  width: number;
  height: number;
  updatedAt: number;
}

export interface PrimaryEditionRecord {
  groupKey: string;
  rootId: string;
  relativeDir: string;
  editionLabel?: string;
  updatedAt: number;
}

export interface LyricsOverrideRecord {
  trackId: string;
  lrcText: string;
  sourceLabel: string;
  updatedAt: number;
}

export type TrackSourceBindingRole =
  | 'primary'
  | 'redundant_format_archived'
  | 'corrupted_duplicate'
  | 'alternate_format'
  | 'whole_disc_mirror'
  | 'manual_hidden';

export interface TrackSourceBindingRecord {
  trackId: string;
  assetId: string;
  rootId: string;
  relativeDir: string;
  relativePath: string;
  sourceRole: TrackSourceBindingRole;
  primaryTrackId?: string;
  pcmSha256?: string;
  format?: string;
  sampleRate?: number;
  bitDepth?: number;
  fileBytes?: number;
  reason?: string;
  batchId?: string;
  updatedAt: number;
}

export interface AlbumWorkRecord {
  workKey: string;
  canonicalArtist: string;
  pureTitle: string;
  primaryRootId: string;
  primaryAlbumKey?: string;
  primaryRelativeDir: string;
  pinnedByUser: boolean;
  editionCount: number;
  batchId?: string;
  updatedAt: number;
}

export interface AlbumIdAliasRecord {
  oldAlbumKey: string;
  rootId: string;
  newAlbumKey: string;
  workKey?: string;
  updatedAt: number;
}

export interface MediaFallbackRecord {
  rootId: string;
  relativePath: string;
  kind: 'audio_ffprobe' | 'cue_virtual' | 'cue_redundant_split';
  status: string;
  payloadJson: string;
  batchId?: string;
  updatedAt: number;
}

export function normalizeArtistAliasKey(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_.'·•()（）[\]【】]+/gu, '')
    .trim();
}

const BUILTIN_ARTIST_ALIASES: ReadonlyArray<[string, string]> = [
  // 用户明确确认合并的核心规范名（含王靖雯 -> 王菲、G.E.M. -> 邓紫棋、Beyond -> BEYOND、繁转简等）
  ['王靖雯', '王菲'],
  ['Faye Wong', '王菲'],
  ['G.E.M.', '邓紫棋'],
  ['G.E.M.邓紫棋', '邓紫棋'],
  ['G.E.M. 邓紫棋', '邓紫棋'],
  ['G.E.M. 鄧紫棋', '邓紫棋'],
  ['鄧紫棋', '邓紫棋'],
  ['Gloria Tang', '邓紫棋'],
  ['Beyond', 'BEYOND'],
  ['beyond', 'BEYOND'],
  ['张学友(ジャッキー·チュン)', '张学友'],
  ['張學友', '张学友'],
  ['Jacky Cheung', '张学友'],
  ['陳百強', '陈百强'],
  ['Danny Chan', '陈百强'],
  ['譚詠麟', '谭咏麟'],
  ['Alan Tam', '谭咏麟'],
  ['張國榮', '张国荣'],
  ['Leslie Cheung', '张国荣'],
  ['梅艷芳', '梅艳芳'],
  ['Anita Mui', '梅艳芳'],
  ['劉德華', '刘德华'],
  ['Andy Lau', '刘德华'],
  ['鄧麗君', '邓丽君'],
  ['Teresa Teng', '邓丽君'],
  ['陳奕迅', '陈奕迅'],
  ['Eason Chan', '陈奕迅'],
  ['林俊傑', '林俊杰'],
  ['JJ Lin', '林俊杰'],
  ['周杰倫', '周杰伦'],
  ['Jay Chou', '周杰伦'],
  ['葉蒨文', '叶倩文'],
  ['Sally Yeh', '叶倩文'],
  ['林憶蓮', '林忆莲'],
  ['Sandy Lam', '林忆莲'],
  ['周華健', '周华健'],
  ['Emil Chau', '周华健'],
  ['齊秦', '齐秦'],
  ['趙傳', '赵传'],
  ['羅大佑', '罗大佑'],
  ['李宗盛', '李宗盛'],
  ['蔡琴', '蔡琴'],
  ['Tsai Chin', '蔡琴'],
  ['孫燕姿', '孙燕姿'],
  ['Stefanie Sun', '孙燕姿'],
  ['梁靜茹', '梁静茹'],
  ['Fish Leong', '梁静茹'],
  ['Mayday', '五月天'],
  ['陶喆', '陶喆'],
  ['David Tao', '陶喆'],
  ['Leehom Wang', '王力宏'],
  ['許冠傑', '许冠杰'],
  ['Sam Hui', '许冠杰'],
  ['Hacken Lee', '李克勤'],
  ['陳慧嫻', '陈慧娴'],
  ['Priscilla Chan', '陈慧娴'],
  ['關淑怡', '关淑怡'],
  ['鄭秀文', '郑秀文'],
  ['Sammi Cheng', '郑秀文'],
  ['Karen Mok', '莫文蔚'],
  ['張惠妹', '张惠妹'],
  ['aMEI', '张惠妹'],
  ['Wu Bai', '伍佰'],
  ['黃品源', '黄品源'],
  ['任賢齊', '任贤齐'],
  ['蘇打綠', '苏打绿'],
  ['張信哲', '张信哲'],
  ['庾澄慶', '庾澄庆'],
  ['謝霆鋒', '谢霆锋'],
  ['容祖兒', '容祖儿'],
  ['楊千嬅', '杨千嬅'],
  ['梁漢文', '梁汉文'],
  ['許美靜', '许美静'],
  ['梁詠琪', '梁咏琪'],
  ['鄭伊健', '郑伊健'],
  ['達明一派', '达明一派'],
  ['太極', '太极'],
  ['Leon Lai', '黎明'],
  ['Aaron Kwok', '郭富城'],
  ['林子祥', '林子祥'],
  ['George Lam', '林子祥'],
  ['區瑞強', '区瑞强'],
  ['盧冠廷', '卢冠廷'],
  ['黃凱芹', '黄凯芹'],
  ['陳慧琳', '陈慧琳'],
  ['Kelly Chen', '陈慧琳'],
  ['張學友', '张学友'],
  ['周慧敏', '周慧敏'],
  ['Vivian Chow', '周慧敏'],
  ['王傑', '王杰'],
  ['Dave Wang', '王杰'],
  ['齊豫', '齐豫'],
  ['費玉清', '费玉清'],
  ['張雨生', '张雨生'],
  ['姜育恆', '姜育恒'],
  ['童安格', '童安格'],
  ['潘越雲', '潘越云'],
  ['陳淑樺', '陈淑桦'],
  ['黃鶯鶯', '黄莺莺'],
  ['蘇芮', '苏芮'],
  ['鄺美雲', '邝美云'],
  ['關正傑', '关正杰'],
  ['徐小鳳', '徐小凤'],
  ['羅文', '罗文'],
  ['甄妮', '甄妮'],
  ['葉麗儀', '叶丽仪'],
  ['張敬軒', '张敬轩'],
  ['Hins Cheung', '张敬轩'],
  ['衛蘭', '卫兰'],
  ['Janice Vidal', '卫兰'],
  ['許志安', '许志安'],
  ['蘇永康', '苏永康'],
  ['張宇', '张宇'],
  ['張清芳', '张清芳'],
  ['鳳飛飛', '凤飞飞'],
  ['周傳雄', '周传雄'],
  ['龍飄飄', '龙飘飘'],
  ['韓寶儀', '韩宝仪'],
  ['姚瓔格', '姚璎格'],
  ['童麗', '童丽'],
  ['孫露', '孙露'],
  ['溫拿', '温拿'],
  ['ビヨンド', 'BEYOND'],
  ['久石譲', '久石让'],
  ['Joe Hisaishi', '久石让'],
  ['徳永英明', '德永英明'],
  ['濱崎步', '滨崎步'],
  ['浜崎あゆみ', '滨崎步'],
  ['Ayumi Hamasaki', '滨崎步'],
  ['宇多田ヒカル', '宇多田光'],
  ['Hikaru Utada', '宇多田光'],
  ['中島みゆき', '中岛美雪'],
  ['中島美嘉', '中岛美嘉'],
  ['倉木麻衣', '仓木麻衣'],
  ['坂本龍一', '坂本龙一'],
  ['Ryuichi Sakamoto', '坂本龙一'],
  ['玉置浩二', '玉置浩二'],
  ['小田和正', '小田和正'],
  ['いきものがかり', '生物股长'],
  ['生物股長', '生物股长'],
  ['ヨルシカ', 'Yorushika'],
  ['Beatles', 'The Beatles'],
  ['The Beatles(披头士)', 'The Beatles'],
  ['Taylo Swift', 'Taylor Swift'],
  ['Mariah', 'Mariah Carey'],
  ['MARIAH CAREY', 'Mariah Carey'],
  ['Lady GaGa', 'Lady Gaga'],
  ['LADY GAGA', 'Lady Gaga'],
  ['WestLife', 'Westlife'],
];

/**
 * 独立曲库治理侧车库（library-governance.v1.sqlite）：
 * 绝不修改 collection.v1.sqlite 的任何表结构与活数据，支持全批次审计与一键撤回。
 */
export class LibraryGovernanceStore {
  private readonly db: DatabaseSync;
  private readonly revisionHasTimestamp: boolean;
  private closed = false;

  constructor(readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 3000;');
    this.initSchema();
    // 已部署的部分侧库还要求 updated_at。兼容两种表定义，不重建或重置既有修订号。
    this.revisionHasTimestamp = this.db.prepare('PRAGMA table_info(governance_revisions)').all()
      .some(column => column.name === 'updated_at');
    this.seedBuiltinArtistAliases();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS track_governance_overlay (
        track_id TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'playable_track',
        title TEXT,
        artist TEXT,
        canonical_artist TEXT,
        album TEXT,
        year INTEGER,
        language TEXT,
        region TEXT,
        edition_kind TEXT,
        edition_label TEXT,
        confidence REAL NOT NULL DEFAULT 1.0,
        rule_source TEXT NOT NULL DEFAULT 'manual',
        batch_id TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_overlay_role ON track_governance_overlay(role);
      CREATE INDEX IF NOT EXISTS idx_gov_overlay_batch ON track_governance_overlay(batch_id);
      CREATE INDEX IF NOT EXISTS idx_gov_overlay_updated ON track_governance_overlay(updated_at);

      CREATE TABLE IF NOT EXISTS duration_cache (
        asset_id TEXT PRIMARY KEY,
        relative TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        sample_rate INTEGER,
        bit_depth INTEGER,
        channels INTEGER,
        scanned_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_duration_scanned ON duration_cache(scanned_at);

      CREATE TABLE IF NOT EXISTS artist_alias_rules (
        alias_key TEXT PRIMARY KEY,
        alias_display TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        built_in INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS governance_batches (
        batch_id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        title TEXT NOT NULL,
        affected_count INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        reverted_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_batches_created ON governance_batches(created_at DESC);

      CREATE TABLE IF NOT EXISTS manual_decisions (
        kind TEXT NOT NULL, target TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(kind, target)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS artwork_overrides (
        album_key TEXT PRIMARY KEY,
        root_id TEXT NOT NULL,
        relative_dir TEXT NOT NULL,
        file_path TEXT NOT NULL,
        source_label TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_art_root_dir ON artwork_overrides(root_id, relative_dir);

      CREATE TABLE IF NOT EXISTS album_primary_edition (
        group_key TEXT PRIMARY KEY,
        root_id TEXT NOT NULL,
        relative_dir TEXT NOT NULL,
        edition_label TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_primary_dir ON album_primary_edition(root_id, relative_dir);

      CREATE TABLE IF NOT EXISTS sacd_iso_masters (
        asset_id TEXT PRIMARY KEY,
        root_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        album_dir TEXT NOT NULL,
        file_size_bytes INTEGER NOT NULL,
        toc_title TEXT,
        toc_artist TEXT,
        stereo_track_count INTEGER,
        multichannel_track_count INTEGER,
        extraction_status TEXT NOT NULL DEFAULT 'master_only',
        linked_dsf_count INTEGER NOT NULL DEFAULT 0,
        linked_edition_key TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_sacd_root_dir ON sacd_iso_masters(root_id, album_dir);

      CREATE TABLE IF NOT EXISTS governance_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS lyrics_overrides (
        track_id TEXT PRIMARY KEY,
        lrc_text TEXT NOT NULL,
        source_label TEXT NOT NULL DEFAULT 'LRCLIB',
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS dir_lrc_index (
        root_id TEXT NOT NULL,
        relative_dir TEXT NOT NULL,
        stems_json TEXT NOT NULL,
        scanned_at INTEGER NOT NULL,
        PRIMARY KEY (root_id, relative_dir)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS governance_track_source_bindings (
        track_id TEXT PRIMARY KEY,
        asset_id TEXT NOT NULL,
        root_id TEXT NOT NULL,
        relative_dir TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        source_role TEXT NOT NULL,
        primary_track_id TEXT,
        pcm_sha256 TEXT,
        format TEXT,
        sample_rate INTEGER,
        bit_depth INTEGER,
        file_bytes INTEGER,
        reason TEXT,
        batch_id TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_tsb_role ON governance_track_source_bindings(source_role);
      CREATE INDEX IF NOT EXISTS idx_gov_tsb_dir ON governance_track_source_bindings(root_id, relative_dir);
      CREATE INDEX IF NOT EXISTS idx_gov_tsb_batch ON governance_track_source_bindings(batch_id);

      CREATE TABLE IF NOT EXISTS governance_album_works (
        work_key TEXT PRIMARY KEY,
        canonical_artist TEXT NOT NULL,
        pure_title TEXT NOT NULL,
        primary_root_id TEXT NOT NULL,
        primary_album_key TEXT,
        primary_relative_dir TEXT NOT NULL,
        pinned_by_user INTEGER NOT NULL DEFAULT 0,
        edition_count INTEGER NOT NULL DEFAULT 1,
        batch_id TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_works_dir ON governance_album_works(primary_root_id, primary_relative_dir);

      CREATE TABLE IF NOT EXISTS governance_album_id_aliases (
        old_album_key TEXT PRIMARY KEY,
        root_id TEXT NOT NULL,
        new_album_key TEXT NOT NULL,
        work_key TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_alias_new ON governance_album_id_aliases(root_id, new_album_key);

      CREATE TABLE IF NOT EXISTS governance_media_fallbacks (
        root_id TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        batch_id TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (root_id, relative_path)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_gov_fallback_kind ON governance_media_fallbacks(kind, status);

      CREATE TABLE IF NOT EXISTS governance_revisions (
        domain TEXT PRIMARY KEY,
        seq INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);

    // 幂等列迁移：兼容已存在的 library-governance.v1.sqlite 升级增加 7.1 双轴流派与母盘关联列
    const cols = this.db.prepare('PRAGMA table_info(track_governance_overlay)').all() as Array<{ name: string }>;
    const colSet = new Set(cols.map(c => c.name));
    const additiveCols: ReadonlyArray<[string, string]> = [
      ['edition_label', 'TEXT'],
      ['primary_genre', 'TEXT'],
      ['sub_genres_json', 'TEXT'],
      ['genre_confidence', 'REAL'],
      ['genre_source', 'TEXT'],
      ['linked_master_asset_id', 'TEXT'],
    ];
    for (const [colName, colType] of additiveCols) {
      if (!colSet.has(colName)) {
        this.db.exec(`ALTER TABLE track_governance_overlay ADD COLUMN ${colName} ${colType};`);
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_gov_overlay_genre ON track_governance_overlay(primary_genre, language);');
  }

  private seedBuiltinArtistAliases(): void {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO artist_alias_rules (alias_key, alias_display, canonical_name, built_in, updated_at)
      VALUES (?, ?, ?, 1, ?)
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let inserted = 0;
      for (const [alias, canonical] of BUILTIN_ARTIST_ALIASES) {
        if (alias === canonical) continue;
        const key = normalizeArtistAliasKey(alias);
        if (!key) continue;
        inserted += Number(stmt.run(key, alias, canonical, now).changes ?? 0);
      }
      if (inserted > 0) this.bumpRevision('alias');
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // 人工决定独立于自动批次，按字段保护，避免编辑歌名后停掉流派等后台补齐。
  manualValue(kind: string, target: string): string | undefined {
    const v = this.db.prepare('SELECT value FROM manual_decisions WHERE kind=? AND target=?').get(kind, target)?.value;
    return typeof v === 'string' ? v : undefined;
  }
  manualEntries(kind: string): [string, string][] {
    return this.db.prepare('SELECT target,value FROM manual_decisions WHERE kind=? ORDER BY target').all(kind)
      .map(r => [String(r.target), String(r.value)]);
  }
  decide(kind: string, target: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM manual_decisions WHERE kind=? AND target=?').run(kind,target);
    else this.db.prepare('INSERT OR REPLACE INTO manual_decisions(kind,target,value,updated_at) VALUES(?,?,?,?)')
      .run(kind,target,value,Date.now());
    if (kind === 'hidden') this.bumpRevision('bindings');
    if (kind === 'group') this.bumpRevision('works');
  }

  private saveChoice(kind: 'artwork'|'lyrics', key: string, manual: boolean, apply: () => void): void {
    this.db.exec('SAVEPOINT user_confirmation');
    try {
      if (!manual && this.manualValue(kind,key)) throw new Error('已保留人工选择');
      apply();
      if (manual) this.decide(kind,key,'locked');
      this.db.exec('RELEASE user_confirmation');
    } catch (error) {
      this.db.exec('ROLLBACK TO user_confirmation; RELEASE user_confirmation');
      throw error;
    }
  }

  private bumpRevision(domain: 'overlay' | 'duration' | 'alias' | 'artwork' | 'primary' | 'works' | 'bindings'): void {
    if (this.revisionHasTimestamp) {
      this.db.prepare(
        'INSERT INTO governance_revisions (domain, seq, updated_at) VALUES (?, 1, ?) ' +
        'ON CONFLICT(domain) DO UPDATE SET seq = seq + 1, updated_at = excluded.updated_at',
      ).run(domain, Date.now());
      return;
    }
    this.db.prepare(
      'INSERT INTO governance_revisions (domain, seq) VALUES (?, 1) ON CONFLICT(domain) DO UPDATE SET seq = seq + 1',
    ).run(domain);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }

  // 推荐只信手工确认、文件标签和已核验的在线资料。避免将旧目录猜测灌回偏好。
  readRevision(): string {
    const row=this.db.prepare('SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version').get();
    return String(row?.writes)+'/'+String(row?.external);
  }

  // 只记录提交成功的覆盖变更。后台补词、补图不应使流派浏览缓存失效。
  private readonly genreObservers = new Set<(ids: readonly string[]) => void>();

  observeGenreEdits(listener: (ids: readonly string[]) => void): () => void {
    this.genreObservers.add(listener);
    return () => this.genreObservers.delete(listener);
  }

  externalRevision(): number {
    return Number(this.db.prepare('PRAGMA data_version').get()?.data_version);
  }

  pageDurations(ids: readonly string[]): Map<string, number> {
    const result = new Map<string,number>();
    if (!ids.length) return result;
    const rows=this.db.prepare('SELECT asset_id,duration_ms FROM duration_cache WHERE asset_id IN ('+
      ids.map(()=>'?').join(',')+')').iterate(...ids);
    for (const row of rows) result.set(String(row.asset_id),Number(row.duration_ms));
    return result;
  }

  getConfirmedGenres() {
    const out = new Map<string,{primaryGenre:string;language?:string;manual:boolean}>();
    for (const row of this.db.prepare("SELECT track_id,primary_genre,genre_source,language FROM track_governance_overlay WHERE primary_genre IS NOT NULL AND genre_source IN ('manual','online_db')").iterate()) {
      const manual = row.genre_source === 'manual';
      out.set(String(row.track_id), {primaryGenre:String(row.primary_genre), manual,
        ...(manual && row.language ? {language:String(row.language)} : {})});
    }
    return out;
  }

  getAllOverlays(ids?: ReadonlySet<string>): Map<string, TrackGovernanceOverlayRecord> {
    if (!ids) return new Map(this.overlayEntries());
    const list = [...ids], out = new Map<string,TrackGovernanceOverlayRecord>();
    for (let i=0;i<list.length;i+=512) {
      for (const [id,value] of this.overlayEntries(list.slice(i,i+512))) out.set(id,value);
    }
    return out;
  }

  *overlayEntries(ids?: readonly string[]): Generator<[string,TrackGovernanceOverlayRecord]> {
    if (ids && !ids.length) return;
    const where=ids ? ' WHERE track_id IN ('+ids.map(()=>'?').join(',')+')' : '';
    const rows = this.db.prepare('SELECT * FROM track_governance_overlay'+where).iterate(...(ids??[])) as Iterable<{
      track_id: string;
      role: string;
      title: string | null;
      artist: string | null;
      canonical_artist: string | null;
      album: string | null;
      year: number | null;
      language: string | null;
      region: string | null;
      primary_genre?: string | null;
      sub_genres_json?: string | null;
      genre_confidence?: number | null;
      genre_source?: string | null;
      linked_master_asset_id?: string | null;
      edition_kind: string | null;
      edition_label: string | null;
      confidence: number;
      rule_source: string;
      batch_id: string | null;
      updated_at: number;
    }>;
    for (const r of rows) {
      let parsedSubGenres: string[] | undefined;
      if (r.sub_genres_json) {
        try {
          const arr = JSON.parse(r.sub_genres_json);
          if (Array.isArray(arr)) parsedSubGenres = arr.filter((s): s is string => typeof s === 'string' && s.length > 0);
        } catch { /* ignore */ }
      }
      const role: LibraryGovernanceTrackRole =
        r.role === 'whole_disc_master' ? 'whole_disc_master'
          : r.role === 'sacd_iso_master' ? 'sacd_iso_master'
            : 'playable_track';
      yield [r.track_id, {
        trackId: r.track_id,
        role,
        ...(r.title !== null ? { title: r.title } : {}),
        ...(r.artist !== null ? { artist: r.artist } : {}),
        ...(r.canonical_artist !== null ? { canonicalArtist: r.canonical_artist } : {}),
        ...(r.album !== null ? { album: r.album } : {}),
        ...(r.year !== null ? { year: r.year } : {}),
        ...(r.language !== null ? { language: r.language } : {}),
        ...(r.region !== null ? { region: r.region } : {}),
        ...(r.primary_genre ? { primaryGenre: r.primary_genre } : {}),
        ...(parsedSubGenres?.length ? { subGenres: parsedSubGenres } : {}),
        ...(typeof r.genre_confidence === 'number' ? { genreConfidence: r.genre_confidence } : {}),
        ...(r.genre_source ? { genreSource: r.genre_source } : {}),
        ...(r.linked_master_asset_id ? { linkedMasterAssetId: r.linked_master_asset_id } : {}),
        ...(r.edition_kind !== null ? { editionKind: r.edition_kind } : {}),
        ...(r.edition_label !== null ? { editionLabel: r.edition_label } : {}),
        confidence: r.confidence,
        ruleSource: r.rule_source,
        ...(r.batch_id !== null ? { batchId: r.batch_id } : {}),
        updatedAt: r.updated_at,
      }];
    }
  }

  applyOverlayBatch(options: {
    action: string;
    title: string;
    patches: readonly {
      trackId: string;
      role?: LibraryGovernanceTrackRole;
      title?: string | null;
      artist?: string | null;
      canonicalArtist?: string | null;
      album?: string | null;
      year?: number | null;
      language?: string | null;
      region?: string | null;
      primaryGenre?: string | null;
      subGenres?: readonly string[] | null;
      genreConfidence?: number | null;
      genreSource?: string | null;
      linkedMasterAssetId?: string | null;
      editionKind?: string | null;
      editionLabel?: string | null;
      confidence: number;
      ruleSource: string;
    }[];
  }): { batchId: string; affectedCount: number; createdAt: number } {
    const batchId = randomUUID();
    const now = Date.now();
    if (!options.patches.length) {
      return { batchId, affectedCount: 0, createdAt: now };
    }

    const selectExisting = this.db.prepare('SELECT * FROM track_governance_overlay WHERE track_id = ?');
    const upsert = this.db.prepare(`
      INSERT INTO track_governance_overlay (
        track_id, role, title, artist, canonical_artist, album, year,
        language, region, primary_genre, sub_genres_json, genre_confidence, genre_source, linked_master_asset_id,
        edition_kind, edition_label, confidence, rule_source, batch_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET
        role = excluded.role,
        title = excluded.title,
        artist = excluded.artist,
        canonical_artist = excluded.canonical_artist,
        album = excluded.album,
        year = excluded.year,
        language = excluded.language,
        region = excluded.region,
        primary_genre = excluded.primary_genre,
        sub_genres_json = excluded.sub_genres_json,
        genre_confidence = excluded.genre_confidence,
        genre_source = excluded.genre_source,
        linked_master_asset_id = excluded.linked_master_asset_id,
        edition_kind = excluded.edition_kind,
        edition_label = excluded.edition_label,
        confidence = excluded.confidence,
        rule_source = excluded.rule_source,
        batch_id = excluded.batch_id,
        updated_at = excluded.updated_at
    `);

    const snapshots: Array<{
      trackId: string;
      before: Record<string, unknown> | null;
      touched: Record<string, unknown>;
    }> = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const locks = new Map(this.manualEntries('metadata'));
      for (const original of options.patches) {
        const patch = { ...original };
        const manual = patch.ruleSource.startsWith('manual');
        const fields: Record<string, string> = JSON.parse(locks.get(patch.trackId) ?? '{}');
        // 旧版手动确认可只写 ruleSource，不带字段。这是有效的整条保护，不能按空补丁过滤。
        const fieldNames = Object.keys(patch).filter(k=>!['trackId','confidence','ruleSource'].includes(k) && Reflect.get(patch,k)!==undefined);
        if (manual && !fieldNames.length) fields['*'] = batchId;
        for (const field of fieldNames) {
          if (!manual && (fields['*'] || fields[field])) Reflect.deleteProperty(patch, field);
          else if (manual && Reflect.get(patch,field) !== undefined) fields[field] = batchId;
        }
        if (manual) this.decide('metadata', patch.trackId, JSON.stringify(fields));
        const existing = selectExisting.get(patch.trackId) as Record<string, unknown> | undefined;
        const strOrNull = (val: string | null | undefined, prev: unknown): string | null =>
          val === null ? null : val !== undefined ? val : (typeof prev === 'string' ? prev : null);
        const numOrNull = (val: number | null | undefined, prev: unknown): number | null =>
          val === null ? null : val !== undefined ? val : (typeof prev === 'number' ? prev : null);
        const subGenresJson =
          patch.subGenres === null
            ? null
            : patch.subGenres !== undefined
              ? JSON.stringify(patch.subGenres)
              : (typeof existing?.sub_genres_json === 'string' ? existing.sub_genres_json : null);

        const nextRole = patch.role ?? (typeof existing?.role === 'string' ? existing.role : 'playable_track');
        const nextTitle = strOrNull(patch.title, existing?.title);
        const nextArtist = strOrNull(patch.artist, existing?.artist);
        const nextCanonicalArtist = strOrNull(patch.canonicalArtist, existing?.canonical_artist);
        const nextAlbum = strOrNull(patch.album, existing?.album);
        const nextYear = numOrNull(patch.year, existing?.year);
        const nextLanguage = strOrNull(patch.language, existing?.language);
        const nextRegion = strOrNull(patch.region, existing?.region);
        const nextPrimaryGenre = strOrNull(patch.primaryGenre, existing?.primary_genre);
        const nextGenreConfidence = numOrNull(patch.genreConfidence, existing?.genre_confidence);
        const nextGenreSource = strOrNull(patch.genreSource, existing?.genre_source);
        const nextLinkedMasterAssetId = strOrNull(patch.linkedMasterAssetId, existing?.linked_master_asset_id);
        const nextEditionKind = strOrNull(patch.editionKind, existing?.edition_kind);
        const nextEditionLabel = strOrNull(patch.editionLabel, existing?.edition_label);

        const touched: Record<string, unknown> = {};
        if (patch.role !== undefined) touched.role = nextRole;
        if (patch.title !== undefined) touched.title = nextTitle;
        if (patch.artist !== undefined) touched.artist = nextArtist;
        if (patch.canonicalArtist !== undefined) touched.canonical_artist = nextCanonicalArtist;
        if (patch.album !== undefined) touched.album = nextAlbum;
        if (patch.year !== undefined) touched.year = nextYear;
        if (patch.language !== undefined) touched.language = nextLanguage;
        if (patch.region !== undefined) touched.region = nextRegion;
        if (patch.primaryGenre !== undefined) touched.primary_genre = nextPrimaryGenre;
        if (patch.subGenres !== undefined) touched.sub_genres_json = subGenresJson;
        if (patch.genreConfidence !== undefined) touched.genre_confidence = nextGenreConfidence;
        if (patch.genreSource !== undefined) touched.genre_source = nextGenreSource;
        if (patch.linkedMasterAssetId !== undefined) touched.linked_master_asset_id = nextLinkedMasterAssetId;
        if (patch.editionKind !== undefined) touched.edition_kind = nextEditionKind;
        if (patch.editionLabel !== undefined) touched.edition_label = nextEditionLabel;

        if (!manual && fieldNames.length && Object.keys(touched).length===0) continue;
        snapshots.push({
          trackId: patch.trackId,
          before: existing ? { ...existing } : null,
          touched,
        });

        upsert.run(
          patch.trackId,
          nextRole,
          nextTitle,
          nextArtist,
          nextCanonicalArtist,
          nextAlbum,
          nextYear,
          nextLanguage,
          nextRegion,
          nextPrimaryGenre,
          subGenresJson,
          nextGenreConfidence,
          nextGenreSource,
          nextLinkedMasterAssetId,
          nextEditionKind,
          nextEditionLabel,
          patch.confidence,
          patch.ruleSource,
          batchId,
          now,
        );
      }
      this.db.prepare(`
        INSERT INTO governance_batches (batch_id, action, title, affected_count, snapshot_json, created_at, reverted_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(batchId, options.action, options.title, snapshots.length, JSON.stringify(snapshots), now);
      this.setSetting('genre_overlay_revision', batchId);
      this.bumpRevision('overlay');
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }

    for (const notify of this.genreObservers) notify(options.patches.map(p=>p.trackId));
    return { batchId, affectedCount: snapshots.length, createdAt: now };
  }

  private static readonly OVERLAY_DATA_COLUMNS = [
    'role',
    'title',
    'artist',
    'canonical_artist',
    'album',
    'year',
    'language',
    'region',
    'primary_genre',
    'sub_genres_json',
    'genre_confidence',
    'genre_source',
    'linked_master_asset_id',
    'edition_kind',
    'edition_label',
  ] as const;

  private static defaultValueForOverlayColumn(col: string): unknown {
    return col === 'role' ? 'playable_track' : null;
  }

  private static sameColumnValue(a: unknown, b: unknown): boolean {
    const na = a === undefined ? null : a;
    const nb = b === undefined ? null : b;
    return na === nb;
  }

  private buildLegacyNextBeforeIndex(createdAt: number, excludeBatchId: string): Map<string, Record<string, unknown>> {
    const laterRows = this.db.prepare(`
      SELECT batch_id, snapshot_json
      FROM governance_batches
      WHERE created_at >= ? AND batch_id != ?
      ORDER BY created_at ASC, rowid ASC
    `).all(createdAt, excludeBatchId) as Array<{ batch_id: string; snapshot_json: string }>;
    const earliestAfter = new Map<string, Record<string, unknown>>();
    for (const lr of laterRows) {
      try {
        const items = JSON.parse(lr.snapshot_json) as Array<{ trackId: string; before: Record<string, unknown> | null }>;
        for (const item of items) {
          if (item.before && !earliestAfter.has(item.trackId)) {
            earliestAfter.set(item.trackId, item.before);
          }
        }
      } catch {
        // 忽略损坏的历史快照
      }
    }
    return earliestAfter;
  }

  private planUndoSnapshots(batchId: string): {
    found: boolean;
    alreadyReverted: boolean;
    plans: Array<{
      trackId: string;
      action: 'delete' | 'update' | 'skip';
      nextRow?: Record<string, unknown>;
      revertedFields: string[];
      preservedConflictFields: string[];
    }>;
  } {
    const row = this.db.prepare(
      'SELECT snapshot_json, created_at, reverted_at FROM governance_batches WHERE batch_id = ?',
    ).get(batchId) as { snapshot_json: string; created_at: number; reverted_at: number | null } | undefined;
    if (!row) {
      return { found: false, alreadyReverted: false, plans: [] };
    }
    if (row.reverted_at !== null) {
      return { found: true, alreadyReverted: true, plans: [] };
    }

    const snapshots = JSON.parse(row.snapshot_json) as Array<{
      trackId: string;
      before: Record<string, unknown> | null;
      touched?: Record<string, unknown>;
    }>;
    const hasLegacyWithoutTouched = snapshots.some(s => !s.touched);
    const legacyAfterMap = hasLegacyWithoutTouched
      ? this.buildLegacyNextBeforeIndex(row.created_at, batchId)
      : null;

    const selectCurrent = this.db.prepare('SELECT * FROM track_governance_overlay WHERE track_id = ?');
    const plans: Array<{
      trackId: string;
      action: 'delete' | 'update' | 'skip';
      nextRow?: Record<string, unknown>;
      revertedFields: string[];
      preservedConflictFields: string[];
    }> = [];

    for (const snap of snapshots) {
      const current = selectCurrent.get(snap.trackId) as Record<string, unknown> | undefined;
      if (!current) {
        plans.push({ trackId: snap.trackId, action: 'skip', revertedFields: [], preservedConflictFields: [] });
        continue;
      }

      // 确定本批次实际修改过的字段及写入值（新批次直接读取 touched；旧批次若无后续写入可整行回滚，有后续写入则从下一批次 before 反推）
      let effectiveTouched: Record<string, unknown> | null = snap.touched ? { ...snap.touched } : null;
      if (!effectiveTouched) {
        if (current.batch_id === batchId) {
          // 该行没有被后续任何批次或手工覆盖：整行安全回退
          if (!snap.before) {
            plans.push({
              trackId: snap.trackId,
              action: 'delete',
              revertedFields: [...LibraryGovernanceStore.OVERLAY_DATA_COLUMNS],
              preservedConflictFields: [],
            });
          } else {
            plans.push({
              trackId: snap.trackId,
              action: 'update',
              nextRow: { ...snap.before, track_id: String(snap.before.track_id ?? snap.trackId) },
              revertedFields: [...LibraryGovernanceStore.OVERLAY_DATA_COLUMNS],
              preservedConflictFields: [],
            });
          }
          continue;
        }
        const inferredAfter = legacyAfterMap?.get(snap.trackId);
        if (inferredAfter) {
          effectiveTouched = {};
          for (const col of LibraryGovernanceStore.OVERLAY_DATA_COLUMNS) {
            const beforeVal = snap.before ? (snap.before[col] ?? LibraryGovernanceStore.defaultValueForOverlayColumn(col)) : LibraryGovernanceStore.defaultValueForOverlayColumn(col);
            const afterVal = inferredAfter[col] ?? LibraryGovernanceStore.defaultValueForOverlayColumn(col);
            if (!LibraryGovernanceStore.sameColumnValue(beforeVal, afterVal)) {
              effectiveTouched[col] = afterVal;
            }
          }
        } else {
          // 无法确认旧批次改动字段且行已被后续修改：宁可保留当前人工结果，绝不盲目覆盖整行
          plans.push({
            trackId: snap.trackId,
            action: 'skip',
            revertedFields: [],
            preservedConflictFields: ['*'],
          });
          continue;
        }
      }

      const merged: Record<string, unknown> = { ...current };
      const revertedFields: string[] = [];
      const preservedConflictFields: string[] = [];

      for (const col of LibraryGovernanceStore.OVERLAY_DATA_COLUMNS) {
        if (!Object.prototype.hasOwnProperty.call(effectiveTouched, col)) continue;
        const writtenVal = effectiveTouched[col];
        const liveVal = current[col] ?? LibraryGovernanceStore.defaultValueForOverlayColumn(col);
        const normalizedWritten = writtenVal ?? LibraryGovernanceStore.defaultValueForOverlayColumn(col);
        if (LibraryGovernanceStore.sameColumnValue(liveVal, normalizedWritten)) {
          merged[col] = snap.before
            ? (snap.before[col] ?? LibraryGovernanceStore.defaultValueForOverlayColumn(col))
            : LibraryGovernanceStore.defaultValueForOverlayColumn(col);
          revertedFields.push(col);
        } else {
          // 该字段后续又被手工或新批次修改过：保留最新值，不覆盖冲突字段（GV01）
          preservedConflictFields.push(col);
        }
      }

      if (revertedFields.length === 0) {
        plans.push({
          trackId: snap.trackId,
          action: 'skip',
          revertedFields,
          preservedConflictFields,
        });
        continue;
      }

      // 若原无覆盖行，且合并后所有业务字段均已回归默认空值，则干净删除覆盖行；只要保留了任何后续编辑字段就必须保留该行
      const isAllEmptyDefault = LibraryGovernanceStore.OVERLAY_DATA_COLUMNS.every(col =>
        LibraryGovernanceStore.sameColumnValue(merged[col], LibraryGovernanceStore.defaultValueForOverlayColumn(col)),
      );
      if (!snap.before && isAllEmptyDefault) {
        plans.push({
          trackId: snap.trackId,
          action: 'delete',
          revertedFields,
          preservedConflictFields,
        });
      } else {
        if (current.batch_id === batchId && snap.before) {
          merged.confidence = typeof snap.before.confidence === 'number' ? snap.before.confidence : 1.0;
          merged.rule_source = String(snap.before.rule_source ?? 'manual');
          merged.batch_id = (snap.before.batch_id as string | null) ?? null;
          merged.updated_at = typeof snap.before.updated_at === 'number' ? snap.before.updated_at : Date.now();
        }
        plans.push({
          trackId: snap.trackId,
          action: 'update',
          nextRow: merged,
          revertedFields,
          preservedConflictFields,
        });
      }
    }

    return { found: true, alreadyReverted: false, plans };
  }

  previewUndoBatch(batchId: string): {
    batchId: string;
    totalSnapshots: number;
    revertibleCount: number;
    preservedConflictCount: number;
    items: Array<{
      trackId: string;
      action: 'delete' | 'update' | 'skip';
      revertedFields: string[];
      preservedConflictFields: string[];
    }>;
  } {
    const planned = this.planUndoSnapshots(batchId);
    const items = planned.plans.map(p => ({
      trackId: p.trackId,
      action: p.action,
      revertedFields: p.revertedFields,
      preservedConflictFields: p.preservedConflictFields,
    }));
    return {
      batchId,
      totalSnapshots: items.length,
      revertibleCount: items.filter(i => i.action !== 'skip').length,
      preservedConflictCount: items.filter(i => i.preservedConflictFields.length > 0).length,
      items,
    };
  }

  undoBatch(batchId: string): { batchId: string; revertedCount: number; preservedConflictCount?: number } {
    const planned = this.planUndoSnapshots(batchId);
    if (!planned.found || planned.alreadyReverted) {
      return { batchId, revertedCount: 0 };
    }
    const del = this.db.prepare('DELETE FROM track_governance_overlay WHERE track_id = ?');
    const restore = this.db.prepare(`
      INSERT OR REPLACE INTO track_governance_overlay (
        track_id, role, title, artist, canonical_artist, album, year,
        language, region, primary_genre, sub_genres_json, genre_confidence, genre_source, linked_master_asset_id,
        edition_kind, edition_label, confidence, rule_source, batch_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    let revertedCount = 0;
    let preservedConflictCount = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of planned.plans) {
        if (item.preservedConflictFields.length > 0) {
          preservedConflictCount += 1;
        }
        if (item.action === 'skip') continue;
        if (item.action === 'delete') {
          del.run(item.trackId);
          revertedCount += 1;
        } else if (item.nextRow) {
          const b = item.nextRow;
          restore.run(
            String(b.track_id ?? item.trackId),
            String(b.role ?? 'playable_track'),
            (b.title as string | null) ?? null,
            (b.artist as string | null) ?? null,
            (b.canonical_artist as string | null) ?? null,
            (b.album as string | null) ?? null,
            (b.year as number | null) ?? null,
            (b.language as string | null) ?? null,
            (b.region as string | null) ?? null,
            (b.primary_genre as string | null) ?? null,
            (b.sub_genres_json as string | null) ?? null,
            (b.genre_confidence as number | null) ?? null,
            (b.genre_source as string | null) ?? null,
            (b.linked_master_asset_id as string | null) ?? null,
            (b.edition_kind as string | null) ?? null,
            (b.edition_label as string | null) ?? null,
            typeof b.confidence === 'number' ? b.confidence : 1.0,
            String(b.rule_source ?? 'manual'),
            (b.batch_id as string | null) ?? null,
            typeof b.updated_at === 'number' ? b.updated_at : now,
          );
          revertedCount += 1;
        }
      }
      this.db.prepare('UPDATE governance_batches SET reverted_at = ? WHERE batch_id = ?').run(now, batchId);
      this.setSetting('genre_overlay_revision', randomUUID());
      if (revertedCount > 0) {
        for (const [key, raw] of this.manualEntries('metadata')) {
          const locks = Object.entries(JSON.parse(raw)).filter(([,id])=>id!==batchId);
          if (raw.includes(batchId)) this.decide('metadata',key, locks.length ? JSON.stringify(Object.fromEntries(locks)) : null);
        }
        this.bumpRevision('overlay');
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    for (const notify of this.genreObservers) notify(planned.plans.map(p=>p.trackId));
    return {
      batchId,
      revertedCount,
      ...(preservedConflictCount > 0 ? { preservedConflictCount } : {}),
    };
  }

  listBatches(limit = 20): LibraryGovernanceBatchSummary[] {
    const rows = this.db.prepare(`
      SELECT batch_id, action, title, affected_count, created_at, reverted_at
      FROM governance_batches
      ORDER BY created_at DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(100, limit))) as Array<{
      batch_id: string;
      action: string;
      title: string;
      affected_count: number;
      created_at: number;
      reverted_at: number | null;
    }>;
    return rows.map(r => ({
      batchId: r.batch_id,
      action: r.action,
      title: r.title,
      affectedCount: r.affected_count,
      createdAt: r.created_at,
      ...(r.reverted_at !== null ? { revertedAt: r.reverted_at } : {}),
    }));
  }

  setTrackRole(trackId: string, role: LibraryGovernanceTrackRole): void {
    this.applyOverlayBatch({
      action: 'set-track-role',
      title: role === 'whole_disc_master' ? '标记为整轨母带' : '恢复为日常单曲',
      patches: [{ trackId, role, confidence: 1.0, ruleSource: 'manual-role' }],
    });
  }

  listArtistAliases(): LibraryGovernanceArtistAliasRule[] {
    const rows = this.db.prepare(
      'SELECT alias_key, alias_display, canonical_name, built_in, updated_at FROM artist_alias_rules ORDER BY built_in ASC, canonical_name ASC, alias_display ASC',
    ).all() as Array<{
      alias_key: string;
      alias_display: string;
      canonical_name: string;
      built_in: number;
      updated_at: number;
    }>;
    return rows.map(r => ({
      aliasKey: r.alias_key,
      aliasDisplay: r.alias_display,
      canonicalName: r.canonical_name,
      builtIn: r.built_in === 1,
      updatedAt: r.updated_at,
    }));
  }

  upsertArtistAlias(aliasDisplay: string, canonicalName: string): LibraryGovernanceArtistAliasRule {
    const cleanAlias = aliasDisplay.trim();
    const cleanCanonical = canonicalName.trim();
    const aliasKey = normalizeArtistAliasKey(cleanAlias);
    if (!aliasKey || !cleanCanonical) {
      throw new Error('无效的艺人别名规则');
    }
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO artist_alias_rules (alias_key, alias_display, canonical_name, built_in, updated_at)
      VALUES (?, ?, ?, 0, ?)
      ON CONFLICT(alias_key) DO UPDATE SET
        alias_display = excluded.alias_display,
        canonical_name = excluded.canonical_name,
        built_in = 0,
        updated_at = excluded.updated_at
    `).run(aliasKey, cleanAlias, cleanCanonical, now);
    this.bumpRevision('alias');
    return { aliasKey, aliasDisplay: cleanAlias, canonicalName: cleanCanonical, builtIn: false, updatedAt: now };
  }

  deleteArtistAlias(aliasKey: string): boolean {
    const info = this.db.prepare('DELETE FROM artist_alias_rules WHERE alias_key = ?').run(aliasKey);
    const changed = Number(info.changes) > 0;
    if (changed) this.bumpRevision('alias');
    return changed;
  }

  getAllDurations(assets?: ReadonlySet<string>): Map<string, DurationCacheRecord> {
    const query = 'SELECT * FROM duration_cache' + (assets ? ' WHERE asset_id IN (SELECT value FROM json_each(?))' : '');
    const rows = this.db.prepare(query).all(...(assets ? [JSON.stringify([...assets])] : [])) as Array<{
      asset_id: string;
      relative: string;
      duration_ms: number;
      sample_rate: number | null;
      bit_depth: number | null;
      channels: number | null;
      scanned_at: number;
    }>;
    const map = new Map<string, DurationCacheRecord>();
    for (const r of rows) {
      map.set(r.asset_id, {
        assetId: r.asset_id,
        relative: r.relative,
        durationMs: r.duration_ms,
        ...(r.sample_rate !== null ? { sampleRate: r.sample_rate } : {}),
        ...(r.bit_depth !== null ? { bitDepth: r.bit_depth } : {}),
        ...(r.channels !== null ? { channels: r.channels } : {}),
        scannedAt: r.scanned_at,
      });
    }
    return map;
  }

  upsertDurations(records: readonly DurationCacheRecord[]): void {
    if (!records.length) return;
    const stmt = this.db.prepare(`
      INSERT INTO duration_cache (asset_id, relative, duration_ms, sample_rate, bit_depth, channels, scanned_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(asset_id) DO UPDATE SET
        relative = excluded.relative,
        duration_ms = excluded.duration_ms,
        sample_rate = excluded.sample_rate,
        bit_depth = excluded.bit_depth,
        channels = excluded.channels,
        scanned_at = excluded.scanned_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of records) {
        stmt.run(
          r.assetId,
          r.relative,
          r.durationMs,
          r.sampleRate ?? null,
          r.bitDepth ?? null,
          r.channels ?? null,
          r.scannedAt,
        );
      }
      this.bumpRevision('duration');
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  getAllArtworkOverrides(): Map<string, ArtworkOverrideRecord> {
    const rows = this.db.prepare('SELECT * FROM artwork_overrides').all() as Array<{
      album_key: string;
      root_id: string;
      relative_dir: string;
      file_path: string;
      source_label: string;
      width: number;
      height: number;
      updated_at: number;
    }>;
    const map = new Map<string, ArtworkOverrideRecord>();
    for (const r of rows) {
      map.set(`${r.root_id}\0${r.relative_dir}`, {
        albumKey: r.album_key,
        rootId: r.root_id,
        relativeDir: r.relative_dir,
        filePath: r.file_path,
        sourceLabel: r.source_label,
        width: r.width,
        height: r.height,
        updatedAt: r.updated_at,
      });
    }
    return map;
  }

  upsertArtworkOverride(rec: ArtworkOverrideRecord, manual = false): void {
    this.saveChoice('artwork',rec.albumKey,manual,()=> {
    this.db.prepare(`
      INSERT INTO artwork_overrides (album_key, root_id, relative_dir, file_path, source_label, width, height, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(album_key) DO UPDATE SET
        file_path = excluded.file_path,
        source_label = excluded.source_label,
        width = excluded.width,
        height = excluded.height,
        updated_at = excluded.updated_at
    `).run(
      rec.albumKey,
      rec.rootId,
      rec.relativeDir,
      rec.filePath,
      rec.sourceLabel,
      rec.width,
      rec.height,
      rec.updatedAt,
    );
    this.bumpRevision('artwork');
    });
  }

  deleteArtworkOverride(albumKey: string): boolean {
    const info = this.db.prepare('DELETE FROM artwork_overrides WHERE album_key = ?').run(albumKey);
    const changed = Number(info.changes ?? 0) > 0;
    if (changed) this.bumpRevision('artwork');
    return changed;
  }

  getAllPrimaryEditions(): Map<string, PrimaryEditionRecord> {
    const rows = this.db.prepare('SELECT * FROM album_primary_edition').all() as Array<{
      group_key: string;
      root_id: string;
      relative_dir: string;
      edition_label: string | null;
      updated_at: number;
    }>;
    const map = new Map<string, PrimaryEditionRecord>();
    for (const r of rows) {
      map.set(r.group_key, {
        groupKey: r.group_key,
        rootId: r.root_id,
        relativeDir: r.relative_dir,
        ...(r.edition_label ? { editionLabel: r.edition_label } : {}),
        updatedAt: r.updated_at,
      });
    }
    return map;
  }

  getPinnedPrimaryDirKeys(): Set<string> {
    const rows = this.db.prepare('SELECT root_id, relative_dir FROM album_primary_edition').all() as Array<{
      root_id: string;
      relative_dir: string;
    }>;
    const set = new Set<string>();
    for (const r of rows) {
      set.add(`${r.root_id}\0${r.relative_dir}`);
      // 同时按相对目录名索引，便于不同机器或本地推荐路径比对
      set.add(r.relative_dir);
    }
    return set;
  }

  setPrimaryEdition(rec: PrimaryEditionRecord): void {
    this.db.prepare(`
      INSERT INTO album_primary_edition (group_key, root_id, relative_dir, edition_label, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_key) DO UPDATE SET
        root_id = excluded.root_id,
        relative_dir = excluded.relative_dir,
        edition_label = excluded.edition_label,
        updated_at = excluded.updated_at
    `).run(rec.groupKey, rec.rootId, rec.relativeDir, rec.editionLabel ?? null, rec.updatedAt);
    this.bumpRevision('primary');
  }

  clearPrimaryEdition(groupKey: string): boolean {
    const info = this.db.prepare('DELETE FROM album_primary_edition WHERE group_key = ?').run(groupKey);
    const changed = Number(info.changes) > 0;
    if (changed) this.bumpRevision('primary');
    return changed;
  }

  upsertSacdMaster(rec: LibraryGovernanceSacdMasterRecord): void {
    this.db.prepare(`
      INSERT INTO sacd_iso_masters (
        asset_id, root_id, relative_path, album_dir, file_size_bytes,
        toc_title, toc_artist, stereo_track_count, multichannel_track_count,
        extraction_status, linked_dsf_count, linked_edition_key, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(asset_id) DO UPDATE SET
        root_id = excluded.root_id,
        relative_path = excluded.relative_path,
        album_dir = excluded.album_dir,
        file_size_bytes = excluded.file_size_bytes,
        toc_title = excluded.toc_title,
        toc_artist = excluded.toc_artist,
        stereo_track_count = excluded.stereo_track_count,
        multichannel_track_count = excluded.multichannel_track_count,
        extraction_status = excluded.extraction_status,
        linked_dsf_count = excluded.linked_dsf_count,
        linked_edition_key = excluded.linked_edition_key,
        updated_at = excluded.updated_at
    `).run(
      rec.assetId,
      rec.rootId,
      rec.relativePath,
      rec.albumDir,
      rec.fileSizeBytes,
      rec.tocTitle ?? null,
      rec.tocArtist ?? null,
      rec.stereoTrackCount ?? null,
      rec.multichannelTrackCount ?? null,
      rec.extractionStatus,
      rec.linkedDsfCount,
      rec.linkedEditionKey ?? null,
      rec.updatedAt,
    );
  }

  getAllSacdMasters(): LibraryGovernanceSacdMasterRecord[] {
    const rows = this.db.prepare('SELECT * FROM sacd_iso_masters ORDER BY relative_path ASC').all() as Array<{
      asset_id: string;
      root_id: string;
      relative_path: string;
      album_dir: string;
      file_size_bytes: number;
      toc_title: string | null;
      toc_artist: string | null;
      stereo_track_count: number | null;
      multichannel_track_count: number | null;
      extraction_status: string;
      linked_dsf_count: number;
      linked_edition_key: string | null;
      updated_at: number;
    }>;
    return rows.map(r => ({
      assetId: r.asset_id,
      rootId: r.root_id,
      relativePath: r.relative_path,
      albumDir: r.album_dir,
      fileSizeBytes: r.file_size_bytes,
      ...(r.toc_title ? { tocTitle: r.toc_title } : {}),
      ...(r.toc_artist ? { tocArtist: r.toc_artist } : {}),
      ...(r.stereo_track_count !== null ? { stereoTrackCount: r.stereo_track_count } : {}),
      ...(r.multichannel_track_count !== null ? { multichannelTrackCount: r.multichannel_track_count } : {}),
      extractionStatus: (['master_only', 'linked_dsf', 'extracting', 'error'].includes(r.extraction_status)
        ? r.extraction_status
        : 'master_only') as LibraryGovernanceSacdMasterRecord['extractionStatus'],
      linkedDsfCount: r.linked_dsf_count,
      ...(r.linked_edition_key ? { linkedEditionKey: r.linked_edition_key } : {}),
      updatedAt: r.updated_at,
    }));
  }

  getSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM governance_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO governance_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, Date.now());
  }

  upsertLyricsOverride(rec: LyricsOverrideRecord, manual = false): void {
    this.saveChoice('lyrics',rec.trackId,manual,()=> {
    this.db.prepare(`
      INSERT INTO lyrics_overrides (track_id, lrc_text, source_label, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET
        lrc_text = excluded.lrc_text,
        source_label = excluded.source_label,
        updated_at = excluded.updated_at
    `).run(rec.trackId, rec.lrcText, rec.sourceLabel, rec.updatedAt);
    });
  }

  getLyricsOverride(trackId: string): LyricsOverrideRecord | undefined {
    const row = this.db.prepare(
      'SELECT track_id, lrc_text, source_label, updated_at FROM lyrics_overrides WHERE track_id = ?',
    ).get(trackId) as { track_id: string; lrc_text: string; source_label: string; updated_at: number } | undefined;
    if (!row) return undefined;
    return {
      trackId: row.track_id,
      lrcText: row.lrc_text,
      sourceLabel: row.source_label,
      updatedAt: row.updated_at,
    };
  }

  getAllLyricsOverrideIds(): Set<string> {
    const rows = this.db.prepare('SELECT track_id FROM lyrics_overrides').all() as Array<{ track_id: string }>;
    const set = new Set<string>();
    for (const r of rows) set.add(r.track_id);
    return set;
  }

  getAllDirLrcIndex(): Map<string, Set<string>> {
    const rows = this.db.prepare('SELECT root_id, relative_dir, stems_json FROM dir_lrc_index').all() as Array<{
      root_id: string;
      relative_dir: string;
      stems_json: string;
    }>;
    const out = new Map<string, Set<string>>();
    for (const r of rows) {
      try {
        const arr = JSON.parse(r.stems_json);
        if (Array.isArray(arr)) {
          out.set(`${r.root_id}\0${r.relative_dir}`, new Set(arr.filter((x): x is string => typeof x === 'string')));
        }
      } catch {
        // ignore corrupted cache row
      }
    }
    return out;
  }

  upsertDirLrcIndexBatch(entries: readonly { dirKey: string; stems: readonly string[]; scannedAt: number }[]): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO dir_lrc_index (root_id, relative_dir, stems_json, scanned_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(root_id, relative_dir) DO UPDATE SET
        stems_json = excluded.stems_json,
        scanned_at = excluded.scanned_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) {
        const sep = e.dirKey.indexOf('\0');
        const rootId = sep >= 0 ? e.dirKey.slice(0, sep) : '';
        const relDir = sep >= 0 ? e.dirKey.slice(sep + 1) : e.dirKey;
        stmt.run(rootId, relDir, JSON.stringify(e.stems), e.scannedAt);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  // ===== 四层模型：物理音源绑定 / 作品聚合 / 专辑ID别名 / 媒体兜底（全批次可一键回滚） =====

  getAllArtworkOverridesByAlbumKey(): Map<string, ArtworkOverrideRecord> {
    const rows = this.db.prepare('SELECT * FROM artwork_overrides').all() as Array<Record<string, unknown>>;
    const map = new Map<string, ArtworkOverrideRecord>();
    for (const r of rows) {
      const albumKey = String(r.album_key ?? '');
      if (!albumKey) continue;
      map.set(albumKey, {
        albumKey,
        rootId: String(r.root_id ?? ''),
        relativeDir: String(r.relative_dir ?? ''),
        filePath: String(r.file_path ?? ''),
        sourceLabel: String(r.source_label ?? 'governance-cover'),
        width: Number(r.width ?? 0),
        height: Number(r.height ?? 0),
        updatedAt: Number(r.updated_at ?? 0),
      });
    }
    return map;
  }

  private bindingsRevision?: ReturnType<DatabaseSync['prepare']>;
  private suppressedTracks?: { revision: number; ids: ReadonlySet<string> };

  /** 推荐只需排除不可见音源。按治理修订复用结果，不为每次点查读取全表或解析所有曲目的附加资料。 */
  getSuppressedTrackIds(): ReadonlySet<string> {
    this.bindingsRevision ??= this.db.prepare("SELECT seq FROM governance_revisions WHERE domain = 'bindings'");
    const revision = Number(this.bindingsRevision.get()?.seq ?? 0);
    if (this.suppressedTracks?.revision === revision) return this.suppressedTracks.ids;
    const ids = new Set<string>();
    const rows = this.db.prepare(`
      SELECT track_id FROM governance_track_source_bindings
      WHERE source_role IN ('redundant_format_archived','corrupted_duplicate','manual_hidden')
    `).iterate();
    for (const row of rows) ids.add(String(row.track_id));
    for (const [id,json] of this.manualEntries('hidden')) {
      const entry = JSON.parse(json) as TrackSourceBindingRecord;
      if (entry.trackId === id && entry.sourceRole === 'manual_hidden') ids.add(id);
    }
    this.suppressedTracks = { revision, ids };
    return ids;
  }

  getAllTrackSourceBindings(): Map<string, TrackSourceBindingRecord> {
    const rows = this.db.prepare('SELECT * FROM governance_track_source_bindings').all() as Array<Record<string, unknown>>;
    const map = new Map<string, TrackSourceBindingRecord>();
    for (const r of rows) {
      const role = String(r.source_role ?? 'primary');
      if (!['primary', 'redundant_format_archived', 'corrupted_duplicate', 'alternate_format', 'whole_disc_mirror'].includes(role)) continue;
      map.set(String(r.track_id), {
        trackId: String(r.track_id),
        assetId: String(r.asset_id),
        rootId: String(r.root_id),
        relativeDir: String(r.relative_dir),
        relativePath: String(r.relative_path),
        sourceRole: role as TrackSourceBindingRole,
        ...(typeof r.primary_track_id === 'string' ? { primaryTrackId: r.primary_track_id } : {}),
        ...(typeof r.pcm_sha256 === 'string' ? { pcmSha256: r.pcm_sha256 } : {}),
        ...(typeof r.format === 'string' ? { format: r.format } : {}),
        ...(typeof r.sample_rate === 'number' ? { sampleRate: r.sample_rate } : {}),
        ...(typeof r.bit_depth === 'number' ? { bitDepth: r.bit_depth } : {}),
        ...(typeof r.file_bytes === 'number' ? { fileBytes: r.file_bytes } : {}),
        ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
        ...(typeof r.batch_id === 'string' ? { batchId: r.batch_id } : {}),
        updatedAt: Number(r.updated_at ?? 0),
      });
    }
    for (const [id,json] of this.manualEntries('hidden')) {
      const b = JSON.parse(json) as TrackSourceBindingRecord;
      if (b.trackId === id && b.sourceRole === 'manual_hidden') map.set(id,b);
    }
    return map;
  }

  /**
   * 原子写入一批音源绑定（例如 WAV 主源 + 冗余 APE 隐藏、或坏轨 WAV 隔离）及伴随的标签继承覆盖，
   * 同步在 governance_batches 记录完整前镜像以支持一键回滚。
   */
  applyTrackSourceBindingsBatch(input: {
    batchId?: string;
    action: string;
    title: string;
    bindings: readonly TrackSourceBindingRecord[];
    overlayUpserts?: readonly TrackGovernanceOverlayRecord[];
  }): { batchId: string; bindingsCount: number; overlaysCount: number } {
    const batchId = input.batchId ?? `tsb-${randomUUID()}`;
    const now = Date.now();
    const overlayUpserts = input.overlayUpserts ?? [];

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prevBindings: TrackSourceBindingRecord[] = [];
      const prevBindingIds: string[] = [];
      const selectBinding = this.db.prepare('SELECT * FROM governance_track_source_bindings WHERE track_id = ?');
      for (const b of input.bindings) {
        prevBindingIds.push(b.trackId);
        const existing = selectBinding.get(b.trackId) as Record<string, unknown> | undefined;
        if (existing) {
          prevBindings.push({
            trackId: String(existing.track_id),
            assetId: String(existing.asset_id),
            rootId: String(existing.root_id),
            relativeDir: String(existing.relative_dir),
            relativePath: String(existing.relative_path),
            sourceRole: String(existing.source_role) as TrackSourceBindingRole,
            ...(typeof existing.primary_track_id === 'string' ? { primaryTrackId: existing.primary_track_id } : {}),
            ...(typeof existing.pcm_sha256 === 'string' ? { pcmSha256: existing.pcm_sha256 } : {}),
            ...(typeof existing.format === 'string' ? { format: existing.format } : {}),
            ...(typeof existing.sample_rate === 'number' ? { sampleRate: existing.sample_rate } : {}),
            ...(typeof existing.bit_depth === 'number' ? { bitDepth: existing.bit_depth } : {}),
            ...(typeof existing.file_bytes === 'number' ? { fileBytes: existing.file_bytes } : {}),
            ...(typeof existing.reason === 'string' ? { reason: existing.reason } : {}),
            ...(typeof existing.batch_id === 'string' ? { batchId: existing.batch_id } : {}),
            updatedAt: Number(existing.updated_at ?? 0),
          });
        }
      }

      const prevOverlays: Array<{ trackId: string; row: Record<string, unknown> | null }> = [];
      const selectOverlay = this.db.prepare('SELECT * FROM track_governance_overlay WHERE track_id = ?');
      for (const ov of overlayUpserts) {
        const existing = selectOverlay.get(ov.trackId) as Record<string, unknown> | undefined;
        prevOverlays.push({ trackId: ov.trackId, row: existing ? { ...existing } : null });
      }

      const upsertBinding = this.db.prepare(`
        INSERT INTO governance_track_source_bindings (
          track_id, asset_id, root_id, relative_dir, relative_path,
          source_role, primary_track_id, pcm_sha256, format,
          sample_rate, bit_depth, file_bytes, reason, batch_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET
          asset_id = excluded.asset_id,
          root_id = excluded.root_id,
          relative_dir = excluded.relative_dir,
          relative_path = excluded.relative_path,
          source_role = excluded.source_role,
          primary_track_id = excluded.primary_track_id,
          pcm_sha256 = excluded.pcm_sha256,
          format = excluded.format,
          sample_rate = excluded.sample_rate,
          bit_depth = excluded.bit_depth,
          file_bytes = excluded.file_bytes,
          reason = excluded.reason,
          batch_id = excluded.batch_id,
          updated_at = excluded.updated_at
      `);
      for (const b of input.bindings) {
        upsertBinding.run(
          b.trackId, b.assetId, b.rootId, b.relativeDir, b.relativePath,
          b.sourceRole, b.primaryTrackId ?? null, b.pcmSha256 ?? null, b.format ?? null,
          b.sampleRate ?? null, b.bitDepth ?? null, b.fileBytes ?? null, b.reason ?? null,
          batchId, b.updatedAt || now,
        );
      }

      const upsertOverlay = this.db.prepare(`
        INSERT INTO track_governance_overlay (
          track_id, role, title, artist, canonical_artist, album, year,
          edition_label, confidence, rule_source, batch_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(track_id) DO UPDATE SET
          role = excluded.role,
          title = COALESCE(excluded.title, track_governance_overlay.title),
          artist = COALESCE(excluded.artist, track_governance_overlay.artist),
          canonical_artist = COALESCE(excluded.canonical_artist, track_governance_overlay.canonical_artist),
          album = COALESCE(excluded.album, track_governance_overlay.album),
          year = COALESCE(excluded.year, track_governance_overlay.year),
          edition_label = COALESCE(excluded.edition_label, track_governance_overlay.edition_label),
          confidence = excluded.confidence,
          rule_source = excluded.rule_source,
          batch_id = excluded.batch_id,
          updated_at = excluded.updated_at
      `);
      for (const ov of overlayUpserts) {
        if (this.manualValue('metadata', ov.trackId)) continue;
        upsertOverlay.run(
          ov.trackId, ov.role, ov.title ?? null, ov.artist ?? null, ov.canonicalArtist ?? null,
          ov.album ?? null, ov.year ?? null, ov.editionLabel ?? null,
          ov.confidence, ov.ruleSource, batchId, ov.updatedAt || now,
        );
      }

      const snapshot = JSON.stringify({
        kind: 'track-source-bindings-v1',
        bindingIds: prevBindingIds,
        prevBindings,
        prevOverlays,
      });
      this.db.prepare(`
        INSERT INTO governance_batches (batch_id, action, title, affected_count, snapshot_json, created_at, reverted_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(batchId, input.action, input.title, input.bindings.length + overlayUpserts.length, snapshot, now);
      if (input.bindings.length > 0) this.bumpRevision('bindings');
      if (overlayUpserts.length > 0) this.bumpRevision('overlay');

      this.db.exec('COMMIT');
      return { batchId, bindingsCount: input.bindings.length, overlaysCount: overlayUpserts.length };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  revertTrackSourceBindingsBatch(batchId: string): { revertedBindings: number; revertedOverlays: number } {
    const row = this.db.prepare('SELECT snapshot_json, reverted_at FROM governance_batches WHERE batch_id = ?').get(batchId) as
      | { snapshot_json: string; reverted_at: number | null }
      | undefined;
    if (!row) throw new Error(`治理批次不存在：${batchId}`);
    if (row.reverted_at !== null) return { revertedBindings: 0, revertedOverlays: 0 };
    const snap = JSON.parse(row.snapshot_json) as {
      kind?: string;
      bindingIds?: string[];
      prevBindings?: TrackSourceBindingRecord[];
      prevOverlays?: Array<{ trackId: string; row: Record<string, unknown> | null }>;
    };
    if (snap.kind !== 'track-source-bindings-v1') throw new Error(`批次类型不支持音源绑定回滚：${batchId}`);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const delBinding = this.db.prepare('DELETE FROM governance_track_source_bindings WHERE track_id = ? AND batch_id = ?');
      let revertedBindings = 0;
      for (const tid of snap.bindingIds ?? []) {
        revertedBindings += Number(delBinding.run(tid, batchId).changes);
      }
      const restoreBinding = this.db.prepare(`
        INSERT OR REPLACE INTO governance_track_source_bindings (
          track_id, asset_id, root_id, relative_dir, relative_path,
          source_role, primary_track_id, pcm_sha256, format,
          sample_rate, bit_depth, file_bytes, reason, batch_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const b of snap.prevBindings ?? []) {
        restoreBinding.run(
          b.trackId, b.assetId, b.rootId, b.relativeDir, b.relativePath,
          b.sourceRole, b.primaryTrackId ?? null, b.pcmSha256 ?? null, b.format ?? null,
          b.sampleRate ?? null, b.bitDepth ?? null, b.fileBytes ?? null, b.reason ?? null,
          b.batchId ?? null, b.updatedAt,
        );
      }

      let revertedOverlays = 0;
      const delOverlay = this.db.prepare('DELETE FROM track_governance_overlay WHERE track_id = ? AND batch_id = ?');
      const cols = (this.db.prepare('PRAGMA table_info(track_governance_overlay)').all() as Array<{ name: string }>).map(c => c.name);
      for (const prev of snap.prevOverlays ?? []) {
        if (!prev.row) {
          revertedOverlays += Number(delOverlay.run(prev.trackId, batchId).changes);
        } else {
          const validCols = cols.filter(c => Object.hasOwn(prev.row!, c));
          const placeholders = validCols.map(() => '?').join(', ');
          this.db.prepare(`INSERT OR REPLACE INTO track_governance_overlay (${validCols.join(', ')}) VALUES (${placeholders})`)
            .run(...validCols.map(c => (prev.row![c] as string | number | null) ?? null));
          revertedOverlays++;
        }
      }

      this.db.prepare('UPDATE governance_batches SET reverted_at = ? WHERE batch_id = ?').run(Date.now(), batchId);
      if (revertedBindings > 0) this.bumpRevision('bindings');
      if (revertedOverlays > 0) this.bumpRevision('overlay');
      this.db.exec('COMMIT');
      return { revertedBindings, revertedOverlays };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  getAllAlbumWorks(): Map<string, AlbumWorkRecord> {
    const rows = this.db.prepare('SELECT * FROM governance_album_works').all() as Array<Record<string, unknown>>;
    const map = new Map<string, AlbumWorkRecord>();
    for (const r of rows) {
      map.set(String(r.work_key), {
        workKey: String(r.work_key),
        canonicalArtist: String(r.canonical_artist),
        pureTitle: String(r.pure_title),
        primaryRootId: String(r.primary_root_id),
        ...(typeof r.primary_album_key === 'string' ? { primaryAlbumKey: r.primary_album_key } : {}),
        primaryRelativeDir: String(r.primary_relative_dir),
        pinnedByUser: Number(r.pinned_by_user) === 1,
        editionCount: Number(r.edition_count ?? 1),
        ...(typeof r.batch_id === 'string' ? { batchId: r.batch_id } : {}),
        updatedAt: Number(r.updated_at ?? 0),
      });
    }
    return map;
  }

  upsertAlbumWorksBatch(works: readonly AlbumWorkRecord[]): void {
    if (works.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO governance_album_works (
        work_key, canonical_artist, pure_title, primary_root_id, primary_album_key,
        primary_relative_dir, pinned_by_user, edition_count, batch_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(work_key) DO UPDATE SET
        canonical_artist = excluded.canonical_artist,
        pure_title = excluded.pure_title,
        primary_root_id = CASE WHEN governance_album_works.pinned_by_user = 1 AND excluded.pinned_by_user = 0 THEN governance_album_works.primary_root_id ELSE excluded.primary_root_id END,
        primary_album_key = CASE WHEN governance_album_works.pinned_by_user = 1 AND excluded.pinned_by_user = 0 THEN governance_album_works.primary_album_key ELSE excluded.primary_album_key END,
        primary_relative_dir = CASE WHEN governance_album_works.pinned_by_user = 1 AND excluded.pinned_by_user = 0 THEN governance_album_works.primary_relative_dir ELSE excluded.primary_relative_dir END,
        pinned_by_user = MAX(governance_album_works.pinned_by_user, excluded.pinned_by_user),
        edition_count = excluded.edition_count,
        batch_id = excluded.batch_id,
        updated_at = excluded.updated_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const w of works) {
        stmt.run(
          w.workKey, w.canonicalArtist, w.pureTitle, w.primaryRootId, w.primaryAlbumKey ?? null,
          w.primaryRelativeDir, w.pinnedByUser ? 1 : 0, w.editionCount, w.batchId ?? null, w.updatedAt,
        );
      }
      this.bumpRevision('works');
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  upsertAlbumIdAliases(aliases: readonly AlbumIdAliasRecord[]): void {
    if (aliases.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO governance_album_id_aliases (old_album_key, root_id, new_album_key, work_key, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(old_album_key) DO UPDATE SET
        root_id = excluded.root_id,
        new_album_key = excluded.new_album_key,
        work_key = excluded.work_key,
        updated_at = excluded.updated_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const a of aliases) {
        stmt.run(a.oldAlbumKey, a.rootId, a.newAlbumKey, a.workKey ?? null, a.updatedAt);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  resolveAlbumIdAlias(oldAlbumKey: string): AlbumIdAliasRecord | undefined {
    const r = this.db.prepare('SELECT * FROM governance_album_id_aliases WHERE old_album_key = ?').get(oldAlbumKey) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      oldAlbumKey: String(r.old_album_key),
      rootId: String(r.root_id),
      newAlbumKey: String(r.new_album_key),
      ...(typeof r.work_key === 'string' ? { workKey: r.work_key } : {}),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  upsertMediaFallbacksBatch(entries: readonly MediaFallbackRecord[]): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO governance_media_fallbacks (root_id, relative_path, kind, status, payload_json, batch_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(root_id, relative_path) DO UPDATE SET
        kind = excluded.kind,
        status = excluded.status,
        payload_json = excluded.payload_json,
        batch_id = excluded.batch_id,
        updated_at = excluded.updated_at
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of entries) {
        stmt.run(e.rootId, e.relativePath, e.kind, e.status, e.payloadJson, e.batchId ?? null, e.updatedAt);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  getMediaFallbacks(kind?: MediaFallbackRecord['kind']): MediaFallbackRecord[] {
    const rows = (kind
      ? this.db.prepare('SELECT * FROM governance_media_fallbacks WHERE kind = ?').all(kind)
      : this.db.prepare('SELECT * FROM governance_media_fallbacks').all()) as Array<Record<string, unknown>>;
    return rows.map(r => ({
      rootId: String(r.root_id),
      relativePath: String(r.relative_path),
      kind: String(r.kind) as MediaFallbackRecord['kind'],
      status: String(r.status),
      payloadJson: String(r.payload_json),
      ...(typeof r.batch_id === 'string' ? { batchId: r.batch_id } : {}),
      updatedAt: Number(r.updated_at ?? 0),
    }));
  }
}
