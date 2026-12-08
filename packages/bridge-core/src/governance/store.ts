import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  LibraryGovernanceArtistAliasRule,
  LibraryGovernanceBatchSummary,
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
];

/**
 * 独立曲库治理侧车库（library-governance.v1.sqlite）：
 * 绝不修改 collection.v1.sqlite 的任何表结构与活数据，支持全批次审计与一键撤回。
 */
export class LibraryGovernanceStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(readonly dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 3000;');
    this.initSchema();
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

      CREATE TABLE IF NOT EXISTS duration_cache (
        asset_id TEXT PRIMARY KEY,
        relative TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        sample_rate INTEGER,
        bit_depth INTEGER,
        channels INTEGER,
        scanned_at INTEGER NOT NULL
      ) STRICT;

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
    `);

    // 幂等列迁移：兼容已存在的 library-governance.v1.sqlite 升级增加 edition_label
    const cols = this.db.prepare('PRAGMA table_info(track_governance_overlay)').all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === 'edition_label')) {
      this.db.exec('ALTER TABLE track_governance_overlay ADD COLUMN edition_label TEXT;');
    }
  }

  private seedBuiltinArtistAliases(): void {
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO artist_alias_rules (alias_key, alias_display, canonical_name, built_in, updated_at)
      VALUES (?, ?, ?, 1, ?)
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [alias, canonical] of BUILTIN_ARTIST_ALIASES) {
        if (alias === canonical) continue;
        const key = normalizeArtistAliasKey(alias);
        if (!key) continue;
        stmt.run(key, alias, canonical, now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }

  getAllOverlays(): Map<string, TrackGovernanceOverlayRecord> {
    const rows = this.db.prepare('SELECT * FROM track_governance_overlay').all() as Array<{
      track_id: string;
      role: string;
      title: string | null;
      artist: string | null;
      canonical_artist: string | null;
      album: string | null;
      year: number | null;
      language: string | null;
      region: string | null;
      edition_kind: string | null;
      edition_label: string | null;
      confidence: number;
      rule_source: string;
      batch_id: string | null;
      updated_at: number;
    }>;
    const map = new Map<string, TrackGovernanceOverlayRecord>();
    for (const r of rows) {
      map.set(r.track_id, {
        trackId: r.track_id,
        role: r.role === 'whole_disc_master' ? 'whole_disc_master' : 'playable_track',
        ...(r.title !== null ? { title: r.title } : {}),
        ...(r.artist !== null ? { artist: r.artist } : {}),
        ...(r.canonical_artist !== null ? { canonicalArtist: r.canonical_artist } : {}),
        ...(r.album !== null ? { album: r.album } : {}),
        ...(r.year !== null ? { year: r.year } : {}),
        ...(r.language !== null ? { language: r.language } : {}),
        ...(r.region !== null ? { region: r.region } : {}),
        ...(r.edition_kind !== null ? { editionKind: r.edition_kind } : {}),
        ...(r.edition_label !== null ? { editionLabel: r.edition_label } : {}),
        confidence: r.confidence,
        ruleSource: r.rule_source,
        ...(r.batch_id !== null ? { batchId: r.batch_id } : {}),
        updatedAt: r.updated_at,
      });
    }
    return map;
  }

  applyOverlayBatch(options: {
    action: string;
    title: string;
    patches: readonly {
      trackId: string;
      role?: LibraryGovernanceTrackRole;
      title?: string;
      artist?: string;
      canonicalArtist?: string;
      album?: string;
      year?: number | null;
      language?: string;
      region?: string;
      editionKind?: string;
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
        language, region, edition_kind, edition_label, confidence, rule_source, batch_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(track_id) DO UPDATE SET
        role = excluded.role,
        title = excluded.title,
        artist = excluded.artist,
        canonical_artist = excluded.canonical_artist,
        album = excluded.album,
        year = excluded.year,
        language = excluded.language,
        region = excluded.region,
        edition_kind = excluded.edition_kind,
        edition_label = excluded.edition_label,
        confidence = excluded.confidence,
        rule_source = excluded.rule_source,
        batch_id = excluded.batch_id,
        updated_at = excluded.updated_at
    `);

    const snapshots: Array<{ trackId: string; before: Record<string, unknown> | null }> = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const patch of options.patches) {
        const existing = selectExisting.get(patch.trackId) as Record<string, unknown> | undefined;
        snapshots.push({ trackId: patch.trackId, before: existing ? { ...existing } : null });
        const strOrNull = (val: string | null | undefined, prev: unknown): string | null =>
          val === null ? null : val !== undefined ? val : (typeof prev === 'string' ? prev : null);
        const numOrNull = (val: number | null | undefined, prev: unknown): number | null =>
          val === null ? null : val !== undefined ? val : (typeof prev === 'number' ? prev : null);
        upsert.run(
          patch.trackId,
          patch.role ?? (typeof existing?.role === 'string' ? existing.role : 'playable_track'),
          strOrNull(patch.title, existing?.title),
          strOrNull(patch.artist, existing?.artist),
          strOrNull(patch.canonicalArtist, existing?.canonical_artist),
          strOrNull(patch.album, existing?.album),
          numOrNull(patch.year, existing?.year),
          strOrNull(patch.language, existing?.language),
          strOrNull(patch.region, existing?.region),
          strOrNull(patch.editionKind, existing?.edition_kind),
          strOrNull(patch.editionLabel, existing?.edition_label),
          patch.confidence,
          patch.ruleSource,
          batchId,
          now,
        );
      }
      this.db.prepare(`
        INSERT INTO governance_batches (batch_id, action, title, affected_count, snapshot_json, created_at, reverted_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(batchId, options.action, options.title, options.patches.length, JSON.stringify(snapshots), now);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }

    return { batchId, affectedCount: options.patches.length, createdAt: now };
  }

  undoBatch(batchId: string): { batchId: string; revertedCount: number } {
    const row = this.db.prepare(
      'SELECT snapshot_json, reverted_at FROM governance_batches WHERE batch_id = ?',
    ).get(batchId) as { snapshot_json: string; reverted_at: number | null } | undefined;
    if (!row || row.reverted_at !== null) {
      return { batchId, revertedCount: 0 };
    }
    const snapshots = JSON.parse(row.snapshot_json) as Array<{ trackId: string; before: Record<string, unknown> | null }>;
    const del = this.db.prepare('DELETE FROM track_governance_overlay WHERE track_id = ?');
    const restore = this.db.prepare(`
      INSERT OR REPLACE INTO track_governance_overlay (
        track_id, role, title, artist, canonical_artist, album, year,
        language, region, edition_kind, edition_label, confidence, rule_source, batch_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const snap of snapshots) {
        if (!snap.before) {
          del.run(snap.trackId);
        } else {
          const b = snap.before;
          restore.run(
            String(b.track_id ?? snap.trackId),
            String(b.role ?? 'playable_track'),
            (b.title as string | null) ?? null,
            (b.artist as string | null) ?? null,
            (b.canonical_artist as string | null) ?? null,
            (b.album as string | null) ?? null,
            (b.year as number | null) ?? null,
            (b.language as string | null) ?? null,
            (b.region as string | null) ?? null,
            (b.edition_kind as string | null) ?? null,
            (b.edition_label as string | null) ?? null,
            typeof b.confidence === 'number' ? b.confidence : 1.0,
            String(b.rule_source ?? 'manual'),
            (b.batch_id as string | null) ?? null,
            typeof b.updated_at === 'number' ? b.updated_at : now,
          );
        }
      }
      this.db.prepare('UPDATE governance_batches SET reverted_at = ? WHERE batch_id = ?').run(now, batchId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { batchId, revertedCount: snapshots.length };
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
    return { aliasKey, aliasDisplay: cleanAlias, canonicalName: cleanCanonical, builtIn: false, updatedAt: now };
  }

  deleteArtistAlias(aliasKey: string): boolean {
    const info = this.db.prepare('DELETE FROM artist_alias_rules WHERE alias_key = ?').run(aliasKey);
    return Number(info.changes) > 0;
  }

  getAllDurations(): Map<string, DurationCacheRecord> {
    const rows = this.db.prepare('SELECT * FROM duration_cache').all() as Array<{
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

  upsertArtworkOverride(rec: ArtworkOverrideRecord): void {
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
  }

  clearPrimaryEdition(groupKey: string): boolean {
    const info = this.db.prepare('DELETE FROM album_primary_edition WHERE group_key = ?').run(groupKey);
    return Number(info.changes) > 0;
  }
}
