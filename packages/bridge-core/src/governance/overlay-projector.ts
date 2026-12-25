import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  isFileAudioParameters,
  isLocalArtworkImage,
  isLocalCatalogText,
  isLocalMetadata,
  LOCAL_ARTWORK_DISPLAY_BYTES,
  LOCAL_ARTWORK_INPUT_BYTES,
  type LocalAlbumPage,
  type LocalAlbumSummary,
  type LocalAlbumTrackPage,
  type LocalAlbumVersionedPage,
  type LocalArtistAlbumsPage,
  type LocalArtistPage,
  type LocalArtistSearchResult,
  type LocalArtistSummary,
  type LocalArtistTracksPage,
  type LocalArtworkImage,
  type LocalLibraryQueryPage,
  type LocalLibraryTrackDetail,
  type LocalLibraryTrackSummary,
  type LocalMetadata,
} from '@music-bridge/contracts';
import path from 'node:path';
import { privatePreviewPath, previewSettings, inspectImageHeaderBuffer } from './local-cover-extractor.js';
import {
  LibraryGovernanceStore,
  normalizeArtistAliasKey,
  type ArtworkOverrideRecord,
  type DurationCacheRecord,
  type TrackGovernanceOverlayRecord,
  type TrackSourceBindingRecord,
} from './store.js';

function cleanCatalogText(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!cleaned) return undefined;
  const bounded = cleaned.length > 512 ? cleaned.slice(0, 512).trim() : cleaned;
  return isLocalCatalogText(bounded) ? bounded : undefined;
}

function dedupeCatalogTexts(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const clean = cleanCatalogText(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 32) break;
  }
  return out;
}

const FORUM_SPAM_ARTIST_RE = /烧客\s*hifi\s*论坛|炫音音乐论坛|巅峰无损音乐论坛|正版cd低速原抓/iu;
const BRACKET_SITE_TAG_RE = /[\[【][^\]】]*(?:www?\.|\.com|\.cn|\.net|pt80|zyt8)[^\]】]*[\]】]/giu;
const BARE_SITE_TAG_RE = /(?:https?:\/\/)?\bwww?\.[a-z0-9-]+\.(?:com|cn|net|org)\b/giu;
const QMARK_PREFIX_PAREN_RE = /^[?.·•\-\s]+[(（]([^()（）]{2,80})[)）]$/u;

/** 清洗艺人标签中的站点水印、问号乱码前缀（如 `??.??(Hans Zimmer)` → `Hans Zimmer`、`G. E. M.[www.zyt8.com]` → `G. E. M.`）。 */
export function sanitizeArtistCredit(raw: string): string {
  let text = raw.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!text) return '';
  text = text.replace(BRACKET_SITE_TAG_RE, ' ').replace(BARE_SITE_TAG_RE, ' ').trim();
  const qParen = text.match(QMARK_PREFIX_PAREN_RE);
  if (qParen?.[1]) text = qParen[1].trim();
  text = text.replace(/[(（]\?{2,}[)）]\s*$/u, '').trim();
  if (/[\p{L}\p{N}]{2}\?{2,}$/u.test(text)) {
    text = text.replace(/\?{2,}$/u, '').trim();
  }
  return text.replace(/\s+/gu, ' ').trim();
}

/** 识别明确乱码/损坏编码/论坛垃圾艺人标签（严格放行 `Carlos Núñez`、`Céline Dion`、`汉斯·季默`、`倖田來未 × 湘南乃風` 等合法艺名）。 */
export function isGarbledArtistCredit(raw: string): boolean {
  const text = raw.trim();
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return true;
  if (/[\ufffd\u0080-\u009f]|\?{2,}/u.test(text)) return true;
  if (/1⁄4|§ß|§à|¡£|¡¤|£¨|£©|δ֪|锟斤拷/u.test(text)) return true;
  if (FORUM_SPAM_ARTIST_RE.test(text)) return true;
  const withoutCross = text.replace(/\s×\s/gu, ' ');
  if (/[\u00a1-\u00b1\u00b5\u00b6\u00b8-\u00bf\u00d7\u00f7]/u.test(withoutCross)) return true;
  if (/\u00b7[\u00a1-\u00ff]/u.test(withoutCross)) return true;
  if (/[\u00a1-\u00ff]{3,}/u.test(withoutCross)) return true;
  if (/[\u00c0-\u00df][\u00c0-\u00ff]|[\u00e0-\u00ff][\u00c0-\u00df]/u.test(withoutCross)) return true;
  return false;
}

/** 清洗并规范化艺人列表；当列表内已有干净艺人名时，自动剔除伴随的乱码/坏编码副标签（如 `['许茹芸', 'ÐíÈãÜ¿']` → `['许茹芸']`）。 */
export function cleanArtistCreditList(rawList: readonly string[], canonicalize: (name: string) => string): string[] {
  const mapped: string[] = [];
  for (const raw of rawList) {
    const cleaned = sanitizeArtistCredit(raw);
    if (!cleaned) continue;
    const canon = cleanCatalogText(canonicalize(cleaned));
    if (canon) mapped.push(canon);
  }
  const deduped = dedupeCatalogTexts(mapped);
  const nonGarbled = deduped.filter(name => !isGarbledArtistCredit(name));
  return nonGarbled.length > 0 ? nonGarbled : deduped;
}

interface CachedGovernanceTables {
  overlays: Map<string, TrackGovernanceOverlayRecord>;
  durations: Map<string, DurationCacheRecord>;
  artworkOverrides: Map<string, ArtworkOverrideRecord>;
  artworkOverridesByAlbumKey: Map<string, ArtworkOverrideRecord>;
  artworkOverrideRoots: Set<string>;
  aliasToCanonical: Map<string, string>;
  canonicalToAliases: Map<string, string[]>;
  pinnedPrimaryDirs: Set<string>;
  suppressedTracks: Map<string, TrackSourceBindingRecord>;
  suppressedCountByDir: Map<string, number>;
  primaryCountByDir: Map<string, number>;
  dirByBoundTrackId: Map<string, string>;
  suppressedDirsByRoot: Map<string, Set<string>>;
  quarantineByDir: Map<string, { corruptCount: number; redundantCount: number; reason: string }>;
}

function indexTrackBindings(bindings: ReadonlyMap<string, TrackSourceBindingRecord>): {
  suppressedTracks: Map<string, TrackSourceBindingRecord>;
  suppressedCountByDir: Map<string, number>;
  primaryCountByDir: Map<string, number>;
  dirByBoundTrackId: Map<string, string>;
  suppressedDirsByRoot: Map<string, Set<string>>;
  quarantineByDir: Map<string, { corruptCount: number; redundantCount: number; reason: string }>;
} {
  const suppressedTracks = new Map<string, TrackSourceBindingRecord>();
  const suppressedCountByDir = new Map<string, number>();
  const primaryCountByDir = new Map<string, number>();
  const dirByBoundTrackId = new Map<string, string>();
  const suppressedDirsByRoot = new Map<string, Set<string>>();
  const quarantineByDir = new Map<string, { corruptCount: number; redundantCount: number; reason: string }>();
  for (const b of bindings.values()) {
    if (b.sourceRole === 'primary') {
      dirByBoundTrackId.set(b.trackId, b.relativeDir);
      const pKey = `${b.rootId}\x00${b.relativeDir}`;
      primaryCountByDir.set(pKey, (primaryCountByDir.get(pKey) ?? 0) + 1);
      continue;
    }
    if (b.sourceRole !== 'redundant_format_archived' && b.sourceRole !== 'corrupted_duplicate' && b.sourceRole !== 'manual_hidden') continue;
    suppressedTracks.set(b.trackId, b);
    dirByBoundTrackId.set(b.trackId, b.relativeDir);
    const dKey = `${b.rootId}\0${b.relativeDir}`;
    suppressedCountByDir.set(dKey, (suppressedCountByDir.get(dKey) ?? 0) + 1);
    let rootDirs = suppressedDirsByRoot.get(b.rootId);
    if (!rootDirs) {
      rootDirs = new Set();
      suppressedDirsByRoot.set(b.rootId, rootDirs);
    }
    rootDirs.add(b.relativeDir);
    const nfcDir = b.relativeDir.normalize('NFC');
    if (nfcDir !== b.relativeDir) rootDirs.add(nfcDir);
    if (b.sourceRole === 'manual_hidden') continue;
    const cur = quarantineByDir.get(dKey) ?? { corruptCount: 0, redundantCount: 0, reason: '' };
    if (b.sourceRole === 'corrupted_duplicate') cur.corruptCount++;
    else cur.redundantCount++;
    if (!cur.reason && b.reason) cur.reason = b.reason;
    quarantineByDir.set(dKey, cur);
  }
  return { suppressedTracks, suppressedCountByDir, primaryCountByDir, dirByBoundTrackId, suppressedDirsByRoot, quarantineByDir };
}

/**
 * 全链路非破坏性治理投影器：
 * 在不改动 collection.v1.sqlite 原表结构与账本校验的前提下，将独立治理侧库
 * （乱码修复、艺人合并、WAV 推断标签、多版本发烧徽章、64KB 时长、整轨母带标记）
 * 统一实时投影至：
 * - 桌面「全部本地曲库」专辑墙 & 专辑曲目详情
 * - 桌面本地艺人列表 & 综合搜索（支持别名双向展开）
 * - iPhone 手机端本地曲库（含 64KB 真实时长解锁 WAV 播放与版本徽章）
 */
const creditAliases = new Map([
  ['Miriam Yeung', '杨千嬅'], ['楊千嬅', '杨千嬅'], ['Lo Ta-You', '罗大佑'],
  ['Mika Nakashima', '中岛美嘉'], ['Beyonce', 'Beyoncé'],
])
const creditDefaults = new Map([...creditAliases].map(([name, canonical]) => [normalizeArtistAliasKey(name), canonical]))

export interface ArtistIndexGovernanceSnapshot {
  revision: string;
  structuralRevision: string;
  trackDigests: ReadonlyMap<string, string>;
}

export class GovernanceOverlayProjector {
  private creditMark?: { tables: CachedGovernanceTables; digest: string };
  private structuralMark?: { tables: CachedGovernanceTables; digest: string };
  private trackDigestsMark?: { tables: CachedGovernanceTables; digests: ReadonlyMap<string, string> };
  private foldMark?: { tables: CachedGovernanceTables; digest: string };

  private computeArtistIndexRevision(tables: CachedGovernanceTables): string {
    if (this.creditMark?.tables === tables) return this.creditMark.digest;
    const h = createHash('sha256');
    h.update('artist-index-v2-clean-credits\0');
    for (const [id, ov] of tables.overlays) {
      if (ov.artist || ov.canonicalArtist || ov.album || ov.title || ov.year !== undefined || ov.role === 'whole_disc_master') {
        h.update(JSON.stringify([id, ov.artist, ov.canonicalArtist, ov.album, ov.title, ov.year, ov.role]));
      }
    }
    for (const [id, b] of tables.suppressedTracks) {
      h.update(JSON.stringify(['suppressed', id, b.sourceRole, b.primaryTrackId ?? null]));
    }
    h.update(JSON.stringify([...tables.aliasToCanonical])).update(JSON.stringify([...tables.canonicalToAliases]));
    this.creditMark = { tables, digest: h.digest('hex') };
    return this.creditMark.digest;
  }

  private computeArtistIndexStructuralRevision(tables: CachedGovernanceTables): string {
    if (this.structuralMark?.tables === tables) return this.structuralMark.digest;
    const h = createHash('sha256');
    h.update('artist-index-v2-clean-credits\0');
    h.update(JSON.stringify([...tables.aliasToCanonical])).update(JSON.stringify([...tables.canonicalToAliases]));
    this.structuralMark = { tables, digest: h.digest('hex') };
    return this.structuralMark.digest;
  }

  private computeArtistIndexTrackDigests(tables: CachedGovernanceTables): ReadonlyMap<string, string> {
    if (this.trackDigestsMark?.tables === tables) return this.trackDigestsMark.digests;
    const digests = new Map<string, string>();
    for (const [id, ov] of tables.overlays) {
      if (ov.artist || ov.canonicalArtist || ov.album || ov.title || ov.year !== undefined || ov.role === 'whole_disc_master') {
        digests.set(id, JSON.stringify([ov.artist ?? null, ov.canonicalArtist ?? null, ov.album ?? null, ov.title ?? null, ov.year ?? null, ov.role]));
      }
    }
    for (const [id, b] of tables.suppressedTracks) {
      const existing = digests.get(id);
      const sup = JSON.stringify(['suppressed', b.sourceRole, b.primaryTrackId ?? null]);
      digests.set(id, existing ? `${existing}|${sup}` : sup);
    }
    this.trackDigestsMark = { tables, digests };
    return digests;
  }

  /** 只对会改变索引关系的字段取摘要，封面、歌词及响度缓存更新不触发全库重建。 */
  artistIndexRevision(): string {
    return this.computeArtistIndexRevision(this.getTables());
  }

  /** 同一治理表快照内原子返回全局结构修订与逐曲摘要，供本地艺人检索库按变更曲目做毫秒级增量同步。 */
  artistIndexSnapshot(): ArtistIndexGovernanceSnapshot {
    const tables = this.getTables();
    return {
      revision: this.computeArtistIndexRevision(tables),
      structuralRevision: this.computeArtistIndexStructuralRevision(tables),
      trackDigests: this.computeArtistIndexTrackDigests(tables),
    };
  }

  /** 影响作品多版本折叠、曲目屏蔽、改名/别名或封面覆盖的治理摘要（供手机目录修订号感知治理变更；纯写歌词不触发重折叠）。 */
  foldingRevision(): string {
    const tables = this.getTables();
    if (this.foldMark?.tables === tables) return this.foldMark.digest;
    const h = createHash('sha256');
    h.update('fold-v3\0');
    for (const dir of tables.pinnedPrimaryDirs) h.update(dir).update('\0');
    for (const [id, b] of tables.suppressedTracks) {
      h.update('s:').update(id).update(':').update(b.sourceRole).update(':').update(b.primaryTrackId ?? '').update('\0');
    }
    for (const [id, ov] of tables.overlays) {
      if (ov.artist || ov.canonicalArtist || ov.album || ov.editionLabel || ov.role === 'whole_disc_master') {
        h.update('o:').update(JSON.stringify([id, ov.artist ?? null, ov.canonicalArtist ?? null, ov.album ?? null, ov.editionLabel ?? null, ov.role])).update('\0');
      }
    }
    for (const [aliasKey, canon] of tables.aliasToCanonical) {
      h.update('a:').update(aliasKey).update('=').update(canon).update('\0');
    }
    for (const [artKey, rec] of tables.artworkOverrides) {
      h.update('c:').update(artKey).update(':').update(rec.filePath).update(':').update(String(rec.updatedAt)).update('\0');
    }
    this.foldMark = { tables, digest: h.digest('hex').slice(0, 24) };
    return this.foldMark.digest;
  }

  /** 判定某张专辑是否已被人工锁定为首选发行版。 */
  isPinnedPrimaryAlbum(rootId: string, sourceLabelOrDir: string | null | undefined): boolean {
    if (!sourceLabelOrDir) return false;
    const tables = this.getTables();
    return tables.pinnedPrimaryDirs.has(`${rootId}\0${sourceLabelOrDir}`) || tables.pinnedPrimaryDirs.has(sourceLabelOrDir);
  }

  private cached: CachedGovernanceTables | null = null;
  private readonly store: LibraryGovernanceStore | null;
  private readonly readOnlyDbPath: string | null;
  private lastMtimeKey = '';
  private lastTableWatermark = '';
  private lastStatCheckAt = 0;
  private mobileReadHandle: {
    db: DatabaseSync;
    ovStmt: StatementSync;
    durStmt: StatementSync;
    aliasStmt: StatementSync;
    closeTimer: ReturnType<typeof setTimeout>;
  } | null = null;

  private closeMobileReadHandle(): void {
    const handle = this.mobileReadHandle;
    if (!handle) return;
    this.mobileReadHandle = null;
    clearTimeout(handle.closeTimer);
    try { handle.db.close(); } catch { /* ignore */ }
  }

  constructor(storeOrDbPath: LibraryGovernanceStore | string) {
    if (typeof storeOrDbPath === 'string') {
      this.store = null;
      this.readOnlyDbPath = storeOrDbPath;
    } else {
      this.store = storeOrDbPath;
      this.readOnlyDbPath = null;
    }
  }

  readPrivateLyrics(trackId: string, confirmedOnly = false): string | null {
    if (this.store) {
      if (confirmedOnly && !this.store.manualValue('lyrics', trackId)) return null;
      return this.store.getLyricsOverride(trackId)?.lrcText ?? null;
    }
    if (!this.readOnlyDbPath || !fs.existsSync(this.readOnlyDbPath)) return null;
    const db = new DatabaseSync(this.readOnlyDbPath, { readOnly: true });
    try {
      const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lyrics_overrides'").get();
      if (!table) return null;
      if (confirmedOnly && (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='manual_decisions'").get()
        || !db.prepare("SELECT 1 FROM manual_decisions WHERE kind='lyrics' AND target=?").get(trackId))) return null;
      const row = db.prepare('SELECT lrc_text FROM lyrics_overrides WHERE track_id = ?').get(trackId);
      return typeof row?.lrc_text === 'string' ? row.lrc_text : null;
    } finally { db.close(); }
  }

  invalidate(): void {
    this.cached = null;
    delete this.creditMark;
    delete this.structuralMark;
    delete this.trackDigestsMark;
    delete this.foldMark;
    this.lastMtimeKey = '';
    this.lastTableWatermark = '';
    this.closeMobileReadHandle();
  }

  /**
   * 优先读取事务内单调递增的 `governance_revisions`（精确捕获中间批次撤销/同毫秒覆写），
   * 并辅以拆分的轻量表级水位检查（跳过 lyrics_overrides / dir_lrc_index 等高频后台写入表），
   * 既保证零漏检，又防止自动补词触发跨线程 32 万行全量重载。
   */
  private readRelevantTableWatermark(db: DatabaseSync): string {
    const existing = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => String(r.name)),
    );
    let revPart = '-';
    if (existing.has('governance_revisions')) {
      try {
        // 仅监听 getTables() 实际加载的 7 个域，跳过高频写入但未参与投影的 recognition 域，
        // 避免媒体处理中心第 3 步每推进一张识别就触发跨线程 31 万行全量重载冻结 Dataset Owner。
        const rows = db.prepare(
          "SELECT domain, seq FROM governance_revisions WHERE domain IN ('overlay','duration','alias','artwork','primary','works','bindings') ORDER BY domain",
        ).all() as Array<{ domain: string; seq: number }>;
        revPart = rows.map(r => `${r.domain}=${Number(r.seq)}`).join(',');
      } catch {
        revPart = 'err';
      }
    }
    const probe = (table: string, tsCol: string, where = ''): string => {
      if (!existing.has(table)) return '-';
      try {
        const cntRow = db.prepare(`SELECT count(*) AS cnt FROM ${table}${where}`).get() as { cnt?: number } | undefined;
        const tsRow = db.prepare(`SELECT coalesce(max(${tsCol}), 0) AS ts FROM ${table}${where}`).get() as { ts?: number } | undefined;
        return `${Number(cntRow?.cnt ?? 0)}:${Number(tsRow?.ts ?? 0)}`;
      } catch {
        return 'err';
      }
    };
    return [
      revPart,
      probe('track_governance_overlay', 'updated_at'),
      probe('duration_cache', 'scanned_at'),
      probe('artist_alias_rules', 'updated_at'),
      probe('artwork_overrides', 'updated_at'),
      probe('album_primary_edition', 'updated_at'),
      probe('governance_album_works', 'updated_at', ' WHERE pinned_by_user = 1'),
      probe('governance_track_source_bindings', 'updated_at'),
    ].join('|');
  }

  private getTables(): CachedGovernanceTables {
    if (this.store) {
      if (this.cached) return this.cached;
      const overlays = this.store.getAllOverlays();
      const durations = this.store.getAllDurations();
      const artworkOverrides = this.store.getAllArtworkOverrides();
      const artworkOverridesByAlbumKey = this.store.getAllArtworkOverridesByAlbumKey();
      const artworkOverrideRoots = new Set<string>();
      for (const rec of artworkOverrides.values()) {
        if (rec.rootId) artworkOverrideRoots.add(rec.rootId);
      }
      const aliasToCanonical = new Map<string, string>();
      const canonicalToAliases = new Map<string, string[]>();
      for (const rule of this.store.listArtistAliases()) {
        aliasToCanonical.set(rule.aliasKey, rule.canonicalName);
        const canonKey = normalizeArtistAliasKey(rule.canonicalName);
        if (canonKey) {
          let list = canonicalToAliases.get(canonKey);
          if (!list) {
            list = [];
            canonicalToAliases.set(canonKey, list);
          }
          if (!list.includes(rule.aliasDisplay)) list.push(rule.aliasDisplay);
        }
      }
      const pinnedPrimaryDirs = this.store.getPinnedPrimaryDirKeys();
      for (const work of this.store.getAllAlbumWorks().values()) {
        if (work.pinnedByUser && work.primaryRootId && work.primaryRelativeDir) {
          pinnedPrimaryDirs.add(`${work.primaryRootId}\0${work.primaryRelativeDir}`);
          pinnedPrimaryDirs.add(work.primaryRelativeDir);
        }
      }
      const { suppressedTracks, suppressedCountByDir, primaryCountByDir, dirByBoundTrackId, suppressedDirsByRoot, quarantineByDir } = indexTrackBindings(this.store.getAllTrackSourceBindings());
      this.cached = {
        overlays, durations, artworkOverrides, artworkOverridesByAlbumKey, artworkOverrideRoots,
        aliasToCanonical, canonicalToAliases, pinnedPrimaryDirs,
        suppressedTracks, suppressedCountByDir, primaryCountByDir, dirByBoundTrackId, suppressedDirsByRoot, quarantineByDir,
      };
      return this.cached;
    }

    // 跨线程只读模式（供 Dataset Owner Worker / iPhone 手机端投影只读跟随 WAL 变更，绝不加写锁）
    const dbPath = this.readOnlyDbPath!;
    const now = Date.now();
    if (this.cached && now - this.lastStatCheckAt < 3000) {
      return this.cached;
    }
    this.lastStatCheckAt = now;
    let mtimeKey = '';
    try {
      const st = fs.statSync(dbPath);
      let walMtime = 0;
      try { walMtime = fs.statSync(`${dbPath}-wal`).mtimeMs; } catch { /* no wal */ }
      mtimeKey = `${st.size}:${st.mtimeMs}:${walMtime}`;
    } catch {
      const empty: CachedGovernanceTables = {
        overlays: new Map(),
        durations: new Map(),
        artworkOverrides: new Map(),
        artworkOverridesByAlbumKey: new Map(),
        artworkOverrideRoots: new Set(),
        aliasToCanonical: new Map(),
        canonicalToAliases: new Map(),
        pinnedPrimaryDirs: new Set(),
        suppressedTracks: new Map(),
        suppressedCountByDir: new Map(),
        primaryCountByDir: new Map(),
        dirByBoundTrackId: new Map(),
        suppressedDirsByRoot: new Map(),
        quarantineByDir: new Map(),
      };
      this.cached = empty;
      this.lastMtimeKey = '';
      this.lastTableWatermark = '';
      return empty;
    }
    if (this.cached && mtimeKey === this.lastMtimeKey) {
      return this.cached;
    }
    const overlays = new Map<string, TrackGovernanceOverlayRecord>();
    const durations = new Map<string, DurationCacheRecord>();
    const artworkOverrides = new Map<string, ArtworkOverrideRecord>();
    const artworkOverridesByAlbumKey = new Map<string, ArtworkOverrideRecord>();
    const artworkOverrideRoots = new Set<string>();
    const aliasToCanonical = new Map<string, string>();
    const canonicalToAliases = new Map<string, string[]>();
    const pinnedPrimaryDirs = new Set<string>();
    const allBindings = new Map<string, TrackSourceBindingRecord>();
    let tableWatermark = '';
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 1500;');
        tableWatermark = this.readRelevantTableWatermark(db);
        if (this.cached && this.lastTableWatermark && tableWatermark === this.lastTableWatermark) {
          this.lastMtimeKey = mtimeKey;
          return this.cached;
        }
        const ovCols = (db.prepare('PRAGMA table_info(track_governance_overlay)').all() as Array<{ name: string }>).map(c => c.name);
        const hasEdCol = ovCols.includes('edition_label');
        for (const r of db.prepare('SELECT * FROM track_governance_overlay').all() as Array<Record<string, unknown>>) {
          overlays.set(String(r.track_id), {
            trackId: String(r.track_id),
            role: (r.role === 'whole_disc_master' ? 'whole_disc_master' : 'playable_track'),
            ...(typeof r.title === 'string' ? { title: r.title } : {}),
            ...(typeof r.artist === 'string' ? { artist: r.artist } : {}),
            ...(typeof r.canonical_artist === 'string' ? { canonicalArtist: r.canonical_artist } : {}),
            ...(typeof r.album === 'string' ? { album: r.album } : {}),
            ...(typeof r.year === 'number' ? { year: r.year } : {}),
            ...(hasEdCol && typeof r.edition_label === 'string' ? { editionLabel: r.edition_label } : {}),
            confidence: typeof r.confidence === 'number' ? r.confidence : 0,
            ruleSource: typeof r.rule_source === 'string' ? r.rule_source : '',
            updatedAt: typeof r.updated_at === 'number' ? r.updated_at : 0,
          });
        }
        for (const r of db.prepare('SELECT asset_id, relative, duration_ms, scanned_at FROM duration_cache').all() as Array<Record<string, unknown>>) {
          durations.set(String(r.asset_id), {
            assetId: String(r.asset_id),
            relative: String(r.relative ?? ''),
            durationMs: Number(r.duration_ms ?? 0),
            scannedAt: Number(r.scanned_at ?? 0),
          });
        }
        for (const r of db.prepare('SELECT alias_key, alias_display, canonical_name FROM artist_alias_rules').all() as Array<Record<string, unknown>>) {
          const aliasKey = String(r.alias_key ?? '');
          const aliasDisplay = String(r.alias_display ?? '');
          const canonicalName = String(r.canonical_name ?? '');
          if (!aliasKey || !canonicalName) continue;
          aliasToCanonical.set(aliasKey, canonicalName);
          const ck = normalizeArtistAliasKey(canonicalName);
          if (ck) {
            let list = canonicalToAliases.get(ck);
            if (!list) { list = []; canonicalToAliases.set(ck, list); }
            if (aliasDisplay && !list.includes(aliasDisplay)) list.push(aliasDisplay);
          }
        }
        try {
          for (const r of db.prepare('SELECT root_id, relative_dir FROM album_primary_edition').all() as Array<Record<string, unknown>>) {
            const rid = String(r.root_id ?? '');
            const rdir = String(r.relative_dir ?? '');
            if (rid && rdir) {
              pinnedPrimaryDirs.add(`${rid}\0${rdir}`);
              pinnedPrimaryDirs.add(rdir);
            }
          }
        } catch {
          // 旧版侧库尚无 album_primary_edition 表时忽略
        }
        try {
          for (const r of db.prepare('SELECT album_key, root_id, relative_dir, file_path, source_label, width, height, updated_at FROM artwork_overrides').all() as Array<Record<string, unknown>>) {
            const rid = String(r.root_id ?? '');
            const rdir = String(r.relative_dir ?? '');
            const fpath = String(r.file_path ?? '');
            if (!rid || !fpath) continue;
            const rec: ArtworkOverrideRecord = {
              albumKey: String(r.album_key ?? `${rid}:${rdir}`),
              rootId: rid,
              relativeDir: rdir,
              filePath: fpath,
              sourceLabel: String(r.source_label ?? 'governance-cover'),
              width: Number(r.width ?? 0),
              height: Number(r.height ?? 0),
              updatedAt: Number(r.updated_at ?? 0),
            };
            artworkOverrides.set(`${rid}\0${rdir}`, rec);
            artworkOverrideRoots.add(rid);
            if (rec.albumKey) artworkOverridesByAlbumKey.set(rec.albumKey, rec);
            const nfc = rdir.normalize('NFC');
            if (nfc !== rdir) artworkOverrides.set(`${rid}\0${nfc}`, rec);
          }
        } catch {
          // 旧版侧库尚无 artwork_overrides 表时忽略
        }
        try {
          for (const r of db.prepare('SELECT primary_root_id, primary_relative_dir FROM governance_album_works WHERE pinned_by_user = 1').all() as Array<Record<string, unknown>>) {
            const rid = String(r.primary_root_id ?? '');
            const rdir = String(r.primary_relative_dir ?? '');
            if (rid && rdir) {
              pinnedPrimaryDirs.add(`${rid}\0${rdir}`);
              pinnedPrimaryDirs.add(rdir);
            }
          }
        } catch {
          // 旧版侧库尚无 governance_album_works 表时忽略
        }
        try {
          for (const r of db.prepare('SELECT * FROM governance_track_source_bindings').all() as Array<Record<string, unknown>>) {
            const role = String(r.source_role ?? '');
            if (role !== 'primary' && role !== 'redundant_format_archived' && role !== 'corrupted_duplicate') continue;
            allBindings.set(String(r.track_id), {
              trackId: String(r.track_id),
              assetId: String(r.asset_id),
              rootId: String(r.root_id),
              relativeDir: String(r.relative_dir),
              relativePath: String(r.relative_path),
              sourceRole: role,
              ...(typeof r.primary_track_id === 'string' ? { primaryTrackId: r.primary_track_id } : {}),
              ...(typeof r.pcm_sha256 === 'string' ? { pcmSha256: r.pcm_sha256 } : {}),
              ...(typeof r.format === 'string' ? { format: r.format } : {}),
              ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
              ...(typeof r.batch_id === 'string' ? { batchId: r.batch_id } : {}),
              updatedAt: Number(r.updated_at ?? 0),
            });
          }
        } catch {
          // 旧版侧库尚无 governance_track_source_bindings 表时忽略
        }
        try {
          for (const r of db.prepare("SELECT target,value FROM manual_decisions WHERE kind='hidden'").all()) {
            const b = JSON.parse(String(r.value)) as TrackSourceBindingRecord;
            if (b.trackId===r.target && b.sourceRole==='manual_hidden') allBindings.set(b.trackId,b);
          }
        } catch { /* 历史侧库尚无人工隐藏记录 */ }
      } finally {
        try { db.close(); } catch { /* ignore */ }
      }
    } catch {
      // 侧库暂不可读时回退空视图，绝不阻断原曲库浏览
    }
    const { suppressedTracks, suppressedCountByDir, primaryCountByDir, dirByBoundTrackId, suppressedDirsByRoot, quarantineByDir } = indexTrackBindings(allBindings);
    this.cached = {
      overlays, durations, artworkOverrides, artworkOverridesByAlbumKey, artworkOverrideRoots,
      aliasToCanonical, canonicalToAliases, pinnedPrimaryDirs,
      suppressedTracks, suppressedCountByDir, primaryCountByDir, dirByBoundTrackId, suppressedDirsByRoot, quarantineByDir,
    };
    this.lastMtimeKey = mtimeKey;
    if (tableWatermark) this.lastTableWatermark = tableWatermark;
    return this.cached;
  }

  canonicalizeArtistName(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return raw;
    const { aliasToCanonical } = this.getTables();
    const hit = aliasToCanonical.get(normalizeArtistAliasKey(trimmed));
    return hit ?? creditDefaults.get(normalizeArtistAliasKey(trimmed)) ?? trimmed;
  }

  /** 将规范艺人名展开为原始别名列表，供本地搜索兼容「搜王菲也能命中文库原标王靖雯」 */
  expandAliasSearchTerms(query: string): string[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const { aliasToCanonical, canonicalToAliases } = this.getTables();
    const key = normalizeArtistAliasKey(trimmed);
    const terms = new Set<string>([trimmed]);
    const canonical = aliasToCanonical.get(key) ?? creditDefaults.get(key);
    if (canonical) terms.add(canonical);
    const canonKey = canonical ? normalizeArtistAliasKey(canonical) : key;
    for (const alias of canonicalToAliases.get(canonKey) ?? []) {
      terms.add(alias);
    }
    for (const [alias, name] of creditAliases) {
      if (normalizeArtistAliasKey(name) === canonKey && this.canonicalizeArtistName(alias) === name) terms.add(alias);
    }
    return [...terms].slice(0, 8);
  }

  isWholeDiscMaster(trackId: string): boolean {
    return this.getTables().overlays.get(trackId)?.role === 'whole_disc_master';
  }

  getOverlay(trackId: string): TrackGovernanceOverlayRecord | undefined {
    return this.getTables().overlays.get(trackId);
  }

  getCachedDurationMs(assetId: string): number | undefined {
    const rec = this.getTables().durations.get(assetId);
    if (!rec || !Number.isFinite(rec.durationMs) || rec.durationMs <= 0) return undefined;
    const rounded = Math.round(rec.durationMs);
    return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : undefined;
  }

  isPinnedPrimaryDir(rootId: string, relativeDir: string): boolean {
    const set = this.getTables().pinnedPrimaryDirs;
    return set.has(`${rootId}\0${relativeDir}`) || set.has(relativeDir);
  }

  isSuppressedTrack(trackId: string): boolean {
    return this.getTables().suppressedTracks.has(trackId);
  }

  hasSuppressedTracks(): boolean {
    return this.getTables().suppressedTracks.size > 0;
  }

  getSuppressedTrackBinding(trackId: string): TrackSourceBindingRecord | undefined {
    return this.getTables().suppressedTracks.get(trackId);
  }

  getSuppressedCountForDir(rootId: string, relativeDir: string): number {
    const map = this.getTables().suppressedCountByDir;
    return map.get(`${rootId}\0${relativeDir}`) ?? map.get(`${rootId}\0${relativeDir.normalize('NFC')}`) ?? 0;
  }

  getBoundDirForTrack(trackId: string): string | undefined {
    return this.getTables().dirByBoundTrackId.get(trackId);
  }

  /** 判断某库根下指定目录（或其父目录，多碟子目录场景）是否存在被隐藏曲目；未命中时免去大专辑全量重扫。 */
  hasSuppressedTracksInDirScope(rootId: string, relativeDir: string | undefined): boolean {
    const rootDirs = this.getTables().suppressedDirsByRoot.get(rootId);
    if (!rootDirs || rootDirs.size === 0) return false;
    if (relativeDir === undefined) return true;
    const norm = relativeDir.normalize('NFC');
    if (rootDirs.has(relativeDir) || rootDirs.has(norm)) return true;
    return false;
  }

  getQuarantineSummaryForDir(rootId: string, relativeDir: string): { corruptCount: number; redundantCount: number; reason: string } | null {
    const map = this.getTables().quarantineByDir;
    return map.get(`${rootId}\0${relativeDir}`) ?? map.get(`${rootId}\0${relativeDir.normalize('NFC')}`) ?? null;
  }

  hasAnyArtworkOverrides(): boolean {
    return this.getTables().artworkOverrides.size > 0;
  }

  hasArtworkOverrideForRoot(rootId: string): boolean {
    return this.getTables().artworkOverrideRoots.has(rootId);
  }

  getArtworkOverrideByAlbumKey(rootId: string, albumKey?: string): ArtworkOverrideRecord | undefined {
    if (!albumKey) return undefined;
    const tables = this.getTables();
    return tables.artworkOverridesByAlbumKey.get(albumKey) ?? tables.artworkOverridesByAlbumKey.get(`${rootId}:${albumKey}`);
  }

  getArtworkOverride(rootId: string, relativeDir: string, albumKey?: string): ArtworkOverrideRecord | undefined {
    const tables = this.getTables();
    if (albumKey) {
      const byAlbum = tables.artworkOverridesByAlbumKey.get(albumKey) ?? tables.artworkOverridesByAlbumKey.get(`${rootId}:${albumKey}`);
      if (byAlbum) return byAlbum;
    }
    const map = tables.artworkOverrides;
    return map.get(`${rootId}\0${relativeDir}`) ?? map.get(`${rootId}\0${relativeDir.normalize('NFC')}`);
  }

  /**
   * 从治理侧库 `artwork_overrides`（含纯 DB 模式下的 `db-covers/` 高清封面）读取并构造严格符合
   * `LocalArtworkImage` 合约的封面响应，使桌面「本地专辑墙 / 专辑详情」无需改写 NAS 源文件即可实时出图。
   */
  readGovernanceArtworkImage(rootId: string, relativeDir: string, albumKey?: string): LocalArtworkImage | null {
    const rec = this.getArtworkOverride(rootId, relativeDir, albumKey);
    if (!rec?.filePath) return null;
    try {
      const source=fs.lstatSync(rec.filePath);
      if(!source.isFile() || source.size<24 || source.size>8*1024*1024) return null;
      const origBuf = fs.readFileSync(rec.filePath);
      const origInfo = inspectImageHeaderBuffer(origBuf);
      if (!origInfo || Math.max(origInfo.width,origInfo.height)>8192 || origInfo.width*origInfo.height>40_000_000) return null;
      const digest=createHash('sha256').update(origBuf).digest('hex');
      const large=origBuf.byteLength>LOCAL_ARTWORK_INPUT_BYTES || Math.max(origInfo.width,origInfo.height)>4096;

      let dispBuf = origBuf;
      let dispInfo = origInfo;
      const needsJpegConvert =
        origInfo.mime !== 'image/jpeg'
        || origInfo.width > 1200
        || origInfo.height > 1200
        || origBuf.byteLength > LOCAL_ARTWORK_DISPLAY_BYTES;

      if (needsJpegConvert) {
        const sidecarPath=privatePreviewPath(this.store?.dbPath??this.readOnlyDbPath,digest);
        if(!sidecarPath) return null;
        const accept=(file:string)=>{
          if(!fs.existsSync(file)) return false;
          const stat=fs.lstatSync(file);
          if(!stat.isFile() || stat.size>LOCAL_ARTWORK_DISPLAY_BYTES) return false;
          const sb=fs.readFileSync(file),si=inspectImageHeaderBuffer(sb);
          if(!si || si.mime!=='image/jpeg' || si.width>1200 || si.height>1200 || sb.length>LOCAL_ARTWORK_DISPLAY_BYTES) return false;
          dispBuf=sb;
          dispInfo=si;
          return true;
        };
        if(!accept(sidecarPath) && process.platform==='darwin') {
          fs.mkdirSync(path.dirname(sidecarPath),{recursive:true,mode:0o700});
          for(const args of previewSettings) {
            const temp=sidecarPath+'.'+randomUUID()+'.jpg';
            try {
              execFileSync('/usr/bin/sips',[...args,rec.filePath,'--out',temp],{stdio:'ignore',timeout:5000});
              if(accept(temp)) {fs.renameSync(temp,sidecarPath);break;}
            } catch { /* 未通过检查的预览图不发布。 */ }
            finally {try {fs.unlinkSync(temp);}catch { /* 已发布或未生成。 */ }}
          }
        }
      }

      if (dispInfo.mime !== 'image/jpeg' || dispInfo.width > 1200 || dispInfo.height > 1200 || dispBuf.byteLength > LOCAL_ARTWORK_DISPLAY_BYTES) {
        return null;
      }

      const image: LocalArtworkImage = {
        // 大图使用已验证的私有衍生图作为本次返回的资源，前端上限保持不变。
        original: large ? {
          mime:'image/jpeg',bytes:dispBuf.byteLength,sha256:createHash('sha256').update(dispBuf).digest('hex'),
          width:dispInfo.width,height:dispInfo.height,
        } : {
          mime: origInfo.mime,
          bytes: origBuf.byteLength,
          sha256: digest,
          width: origInfo.width,
          height: origInfo.height,
        },
        display: {
          mime: 'image/jpeg',
          bytes: dispBuf.byteLength,
          sha256: createHash('sha256').update(dispBuf).digest('hex'),
          width: dispInfo.width,
          height: dispInfo.height,
          dataUrl: `data:image/jpeg;base64,${dispBuf.toString('base64')}`,
        },
      };
      return isLocalArtworkImage(image) ? image : null;
    } catch {
      return null;
    }
  }

  projectLocalMetadata(trackId: string, metadata: LocalMetadata): LocalMetadata {
    const ov = this.getTables().overlays.get(trackId);
    let changed = false;
    const next: LocalMetadata = { ...metadata };

    if (ov?.title) {
      const clean = cleanCatalogText(ov.title);
      if (clean && clean !== next.title) {
        next.title = clean;
        changed = true;
      }
    }
    const rawPrimaryArtist = next.artist;
    const canon = (a: string): string => this.canonicalizeArtistName(a);
    const governedArtist = cleanCatalogText(ov?.canonicalArtist ?? ov?.artist);
    if (governedArtist) {
      const cleanGoverned = cleanCatalogText(this.canonicalizeArtistName(sanitizeArtistCredit(governedArtist) || governedArtist)) ?? governedArtist;
      if (next.artist !== cleanGoverned) {
        next.artist = cleanGoverned;
        changed = true;
      }
      if (next.artists && next.artists.length > 0) {
        const mapped = cleanArtistCreditList([cleanGoverned, ...next.artists.slice(1)], canon);
        if (mapped.length > 0 && mapped.join('\0') !== next.artists.join('\0')) {
          next.artists = mapped;
          changed = true;
        }
      } else {
        next.artists = [cleanGoverned];
        changed = true;
      }
      const albumArtistNeedsGov = (!next.albumArtist && !next.albumArtists?.length && Boolean(ov?.canonicalArtist))
        || (Boolean(next.albumArtist) && (isGarbledArtistCredit(next.albumArtist!) || (Boolean(rawPrimaryArtist) && next.albumArtist === rawPrimaryArtist)))
        || (Boolean(next.albumArtists?.length) && next.albumArtists!.every(a => isGarbledArtistCredit(a)));
      if (albumArtistNeedsGov) {
        next.albumArtist = cleanGoverned;
        next.albumArtists = [cleanGoverned];
        changed = true;
      }
    } else if (next.artist || next.artists?.length) {
      if (next.artist) {
        const sanitized = sanitizeArtistCredit(next.artist);
        const mappedArtist = cleanCatalogText(this.canonicalizeArtistName(sanitized || next.artist));
        if (mappedArtist && mappedArtist !== next.artist) {
          next.artist = mappedArtist;
          changed = true;
        }
      }
      if (next.artists?.length) {
        const mapped = cleanArtistCreditList(next.artists, canon);
        if (mapped.length > 0 && mapped.join('\0') !== next.artists.join('\0')) {
          next.artists = mapped;
          changed = true;
        }
        if (next.artist && isGarbledArtistCredit(next.artist) && mapped.length > 0 && !isGarbledArtistCredit(mapped[0]!)) {
          next.artist = mapped[0]!;
          changed = true;
        }
      }
    }
    if (next.albumArtist) {
      const sanitizedAlb = sanitizeArtistCredit(next.albumArtist);
      const canonAlbumArtist = cleanCatalogText(this.canonicalizeArtistName(sanitizedAlb || next.albumArtist));
      if (canonAlbumArtist && canonAlbumArtist !== next.albumArtist) {
        next.albumArtist = canonAlbumArtist;
        changed = true;
      }
    }
    if (next.albumArtists?.length) {
      const mappedAlbumArtists = cleanArtistCreditList(next.albumArtists, canon);
      if (mappedAlbumArtists.length > 0 && mappedAlbumArtists.join('\0') !== next.albumArtists.join('\0')) {
        next.albumArtists = mappedAlbumArtists;
        changed = true;
      }
      if (next.albumArtist && isGarbledArtistCredit(next.albumArtist) && mappedAlbumArtists.length > 0 && !isGarbledArtistCredit(mappedAlbumArtists[0]!)) {
        next.albumArtist = mappedAlbumArtists[0]!;
        changed = true;
      }
    }

    if (ov?.album) {
      const clean = cleanCatalogText(ov.album);
      if (clean && clean !== next.album) {
        next.album = clean;
        changed = true;
      }
    }
    const isValidYearNumber = (y: number): boolean => Number.isInteger(y) && y >= 1900 && y <= 2026;
    const isValidYearStr = (s: string | undefined): boolean => {
      if (!s || !/^\d{4}$/u.test(s.trim())) return false;
      return isValidYearNumber(Number(s.trim()));
    };
    if (ov?.year !== undefined) {
      if (isValidYearNumber(ov.year)) {
        const yStr = String(ov.year);
        if (next.year !== yStr && isLocalCatalogText(yStr)) {
          next.year = yStr;
          changed = true;
        }
      } else if (next.year !== undefined) {
        delete next.year;
        changed = true;
      }
    } else if (next.year !== undefined && /^\d+$/u.test(next.year.trim()) && !isValidYearStr(next.year)) {
      delete next.year;
      changed = true;
    }
    return changed ? next : metadata;
  }

  // 仅用于已提交的目录展示。不可参与曲目识别、折叠分组、版本选择或下一轮索引输入。
  private confirmedAlbumCredits: ReadonlyMap<string, LocalAlbumSummary> = new Map();
  private albumCreditsSource = '';
  private albumCreditsVersion = '';
  replaceAlbumCredits(credits: ReadonlyMap<string, LocalAlbumSummary>, source: string, version: string): void {
    this.confirmedAlbumCredits = credits;
    this.albumCreditsSource = source;
    this.albumCreditsVersion = credits.size ? version : '';
  }
  albumCreditRevision(source: string): string {
    return source === this.albumCreditsSource ? this.albumCreditsVersion : '';
  }
  presentAlbumCredits<T extends Pick<LocalAlbumSummary, 'rootId' | 'id' | 'editionId' | 'title' | 'versionLabel' | 'trackCount' | 'representativeTrackId' | 'artists'>
    & Partial<Pick<LocalAlbumSummary, 'revision' | 'year'>>>(album: T, source?: string): T {
    if (!this.confirmedAlbumCredits.size) return album;
    // 移动端快速结构页没有逐张修订号，改用同一次目录读取的原始水位。
    if (source !== undefined ? this.albumCreditsSource !== source : !album.revision) return album;
    const confirmed = this.confirmedAlbumCredits.get(JSON.stringify([album.rootId, album.id]));
    if (!confirmed || (source === undefined && album.revision !== confirmed.revision) || album.editionId !== confirmed.editionId
      || album.versionLabel !== confirmed.versionLabel || album.trackCount !== confirmed.trackCount
      || album.title !== confirmed.title || ('year' in album && album.year !== confirmed.year)
      || album.representativeTrackId !== confirmed.representativeTrackId) return album;
    return { ...album, artists: [...confirmed.artists] };
  }

  projectLocalAlbumSummary<T extends {
    id?: string | undefined;
    rootId?: string | undefined;
    title: string;
    artists: readonly string[];
    versionLabel: string | null;
    year?: string | null | undefined;
    trackCount?: number | undefined;
    lyricsStats?: { missing: number; unchecked: number; online: boolean; checkedAt: string | null } | undefined;
    masterKind?: string | undefined;
    representativeTrackId?: string | null | undefined;
    artworkAvailable?: boolean | undefined;
    artworkPrepared?: boolean | undefined;
    artworkState?: 'available' | 'missing' | 'unknown' | 'source-unavailable' | undefined;
    statuses?: readonly string[] | undefined;
  }>(
    album: T,
    resolveTrackDir?: (trackId: string) => string | undefined,
    options?: { preserveMissingArtworkStatus?: boolean; visibleMembers?: boolean },
  ): T {
    const tables = this.getTables();
    let representativeTrackId = album.representativeTrackId;
    let changed = false;
    if (representativeTrackId) {
      const sup = tables.suppressedTracks.get(representativeTrackId);
      if (sup?.primaryTrackId && sup.primaryTrackId !== representativeTrackId) {
        representativeTrackId = sup.primaryTrackId;
        changed = true;
      }
    }
    const ov = representativeTrackId ? tables.overlays.get(representativeTrackId) : undefined;
    let title = album.title;
    let artists = album.artists;
    let year = album.year;
    let versionLabel = album.versionLabel;
    let trackCount = album.trackCount;
    let lyricsStats = album.lyricsStats;
    let artworkAvailable = album.artworkAvailable;
    let artworkPrepared = album.artworkPrepared;
    let artworkState = album.artworkState;
    let statuses = album.statuses;
    let masterKind = album.masterKind;

    // F02 整轨标识对齐：若处理中心已将该唯一单轨标为 whole_disc_master 而扫描侧未产生 CUE 整轨标记，同步补齐 masterKind
    if (trackCount === 1 && ov?.role === 'whole_disc_master' && masterKind !== 'whole-disc-split' && masterKind !== 'whole-disc-unsplit') {
      const coexistsWithSplits = ov.ruleSource === 'failed-cue-coexists-with-splits'
        || ov.ruleSource === 'cue-coexists-with-splits'
        || ov.ruleSource === 'cue-split-master';
      masterKind = coexistsWithSplits ? 'whole-disc-split' : 'whole-disc-unsplit';
      changed = true;
    }

    // 同一专辑摘要内最多解析一次目录（优先 O(1) 绑定表命中，免除万级专辑重复查库/lstat）
    let resolvedDir: string | undefined;
    let dirLookupDone = false;
    const lookupDir = (): string | undefined => {
      if (dirLookupDone) return resolvedDir;
      dirLookupDone = true;
      if (!representativeTrackId) return undefined;
      resolvedDir = tables.dirByBoundTrackId.get(representativeTrackId)
        ?? tables.dirByBoundTrackId.get(album.representativeTrackId ?? '')
        ?? resolveTrackDir?.(representativeTrackId);
      return resolvedDir;
    };

    // 同步扣除该目录内已被 PCM 实证归档或隔离的冗余/坏轨曲目数（不作用于单轨整轨备份卡）
    // 艺人页和搜索结果已按 members 计数，不能再按目录扣除其他版本或已隔离的曲目。
    if (!options?.visibleMembers && album.rootId && representativeTrackId && typeof trackCount === 'number' && trackCount > 1 && album.masterKind !== 'whole-disc-split' && tables.suppressedDirsByRoot.has(album.rootId)) {
      const dir = lookupDir();
      if (dir !== undefined) {
        const supCnt = this.getSuppressedCountForDir(album.rootId, dir);
        const primCnt = tables.primaryCountByDir.get(`${album.rootId}\x00${dir}`) ?? tables.primaryCountByDir.get(`${album.rootId}\x00${dir.normalize('NFC')}`) ?? 0;
        // 若用户后续按清理清单物理移除了冗余/坏轨文件并重扫，trackCount 已降回 primCnt，绝不再重复扣除
        const shouldDeduct = supCnt > 0 && (primCnt > 0 ? trackCount >= primCnt + supCnt : trackCount > supCnt);
        if (shouldDeduct) {
          trackCount = trackCount - supCnt;
          if (lyricsStats && lyricsStats.missing + lyricsStats.unchecked > trackCount) {
            const unchecked = Math.min(lyricsStats.unchecked, trackCount);
            const missing = Math.min(lyricsStats.missing, Math.max(0, trackCount - unchecked));
            lyricsStats = { ...lyricsStats, missing, unchecked };
          }
          changed = true;
        }
      }
    }

    if (ov?.album) {
      const clean = cleanCatalogText(ov.album);
      if (clean && clean !== title) {
        title = clean;
        changed = true;
      }
    }
    const governedArtist = cleanCatalogText(ov?.canonicalArtist ?? ov?.artist);
    const canonAlbum = (a: string): string => this.canonicalizeArtistName(a);
    if (governedArtist) {
      const nextArtists = cleanArtistCreditList([governedArtist, ...album.artists.slice(1)], canonAlbum);
      if (nextArtists.length > 0 && nextArtists.join('\0') !== artists.join('\0')) {
        artists = nextArtists;
        changed = true;
      }
    } else if (album.artists.length > 0) {
      const nextArtists = cleanArtistCreditList(album.artists, canonAlbum);
      if (nextArtists.length > 0 && nextArtists.join('\0') !== artists.join('\0')) {
        artists = nextArtists;
        changed = true;
      }
    }
    if ('year' in album) {
      const trimmedYear = typeof year === 'string' ? year.trim() : '';
      const rawYearNumeric = /^\d+$/u.test(trimmedYear) ? Number(trimmedYear) : NaN;
      const yearInvalid = trimmedYear === '' || (Number.isFinite(rawYearNumeric) && (rawYearNumeric < 1900 || rawYearNumeric > 2026));
      if (ov?.year !== undefined && Number.isInteger(ov.year) && ov.year >= 1900 && ov.year <= 2026) {
        const yStr = String(ov.year);
        if ((yearInvalid || year !== yStr) && isLocalCatalogText(yStr)) {
          year = yStr;
          changed = true;
        }
      } else if (trimmedYear !== '' && Number.isFinite(rawYearNumeric) && (rawYearNumeric < 1900 || rawYearNumeric > 2026)) {
        year = null;
        changed = true;
      }
    }
    if (ov?.editionLabel) {
      const cleanEd = cleanCatalogText(ov.editionLabel);
      if (cleanEd && cleanEd !== versionLabel) {
        versionLabel = cleanEd;
        changed = true;
      }
    }
    // 治理侧库已补齐高清封面（含纯 DB db-covers/ 模式）：同步点亮本地专辑墙封面就绪态！
    // 当调用方按 `missing-artwork` 过滤分页时，必须保持 `missing-artwork` 与 artworkState 一致，否则会违反 isLocalAlbumPage 合约。
    if (!options?.preserveMissingArtworkStatus && album.rootId && tables.artworkOverrideRoots.has(album.rootId)) {
      const override = this.getArtworkOverrideByAlbumKey(album.rootId, album.id)
        ?? this.getArtworkOverride(album.rootId, lookupDir() ?? '', album.id);
      if (override) {
        if (!artworkAvailable || artworkState === 'missing' || artworkState === 'unknown') {
          artworkAvailable = true;
          artworkPrepared = true;
          artworkState = 'available';
          if (Array.isArray(statuses)) {
            const nextStatuses = statuses.filter(s => s !== 'missing-artwork');
            if (!nextStatuses.includes('has-artwork')) nextStatuses.push('has-artwork');
            statuses = nextStatuses;
          }
          changed = true;
        }
      }
    }

    if (!changed) return album;
    return {
      ...album,
      title,
      artists,
      ...(year !== undefined ? { year } : {}),
      versionLabel,
      ...(trackCount !== undefined ? { trackCount } : {}),
      ...(lyricsStats !== undefined ? { lyricsStats } : {}),
      ...(representativeTrackId !== undefined ? { representativeTrackId } : {}),
      ...(artworkAvailable !== undefined ? { artworkAvailable } : {}),
      ...(artworkPrepared !== undefined ? { artworkPrepared } : {}),
      ...(artworkState !== undefined ? { artworkState } : {}),
      ...(statuses !== undefined ? { statuses } : {}),
      ...(masterKind !== undefined ? { masterKind } : {}),
    };
  }

  projectLocalAlbumPage(page: LocalAlbumPage, resolveTrackDir?: (trackId: string) => string | undefined): LocalAlbumPage {
    const preserveMissingArtworkStatus = page.filter === 'missing-artwork';
    return {
      ...page,
      items: page.items.map(album => this.presentAlbumCredits(this.projectLocalAlbumSummary(album, resolveTrackDir, { preserveMissingArtworkStatus }))),
    };
  }

  projectLocalAlbumVersionedPage(vpage: LocalAlbumVersionedPage, resolveTrackDir?: (trackId: string) => string | undefined): LocalAlbumVersionedPage {
    return {
      ...vpage,
      page: this.projectLocalAlbumPage(vpage.page, resolveTrackDir),
    };
  }

  projectLocalLibraryTrackSummary<T extends LocalLibraryTrackSummary>(item: T): T {
    const nextMeta = this.projectLocalMetadata(item.track.id, item.metadata);
    return nextMeta === item.metadata ? item : { ...item, metadata: nextMeta };
  }

  projectLocalLibraryTrackDetail(detail: LocalLibraryTrackDetail): LocalLibraryTrackDetail {
    // 7.3.2 关键修复：LocalLibraryTrackDetail.metadata 必须严格满足 isLocalMetadataView(raw + override === effective)，
    // 绝不能把治理侧库的展示补全覆写进 metadata.effective，否则 dataset-owner-client 会判定 protocol-failure 并停服！
    let nextFileParams = detail.fileParameters;
    if (nextFileParams && (nextFileParams.durationMs === null || nextFileParams.durationMs <= 0)) {
      const cachedDur = this.getCachedDurationMs(detail.asset.id);
      if (cachedDur !== undefined) {
        const candidate = { ...nextFileParams, durationMs: cachedDur };
        if (isFileAudioParameters(candidate)) {
          nextFileParams = candidate;
        }
      }
    }
    if (nextFileParams === detail.fileParameters) {
      return detail;
    }
    return {
      ...detail,
      fileParameters: nextFileParams,
    };
  }

  projectLocalAlbumTrackPage(
    page: LocalAlbumTrackPage,
    resolveTrackDir?: (trackId: string) => string | undefined,
    options?: { alreadyFiltered?: boolean },
  ): LocalAlbumTrackPage {
    const rawProjectedAlbum = options?.alreadyFiltered
      ? { ...this.projectLocalAlbumSummary(page.album, resolveTrackDir), trackCount: page.total }
      : this.projectLocalAlbumSummary(page.album, resolveTrackDir);
    const suppressActive = !options?.alreadyFiltered && !page.lyricsFor && this.hasSuppressedTracks();
    const visibleRawItems = suppressActive
      ? page.items.filter(item => !this.isSuppressedTrack(item.facts.track.id))
      : page.items;
    const removedInPage = page.items.length - visibleRawItems.length;
    const items = visibleRawItems.map((item, idx) => {
      // facts 仍须通过原始标签与人工覆盖的一致性校验，展示补名不能伪装成人工编辑。
      const original = item.facts;
      const displayCandidate = this.projectLocalMetadata(original.track.id, item.displayMetadata ?? original.metadata.effective);
      const display = isLocalMetadata(displayCandidate) ? displayCandidate : original.metadata.effective;
      const duration = original.fileParameters && !original.fileParameters.durationMs ? this.getCachedDurationMs(original.asset.id) : undefined;
      let facts = original;
      if (original.fileParameters && duration !== undefined) {
        const candidateParams = { ...original.fileParameters, durationMs: duration };
        if (isFileAudioParameters(candidateParams)) {
          facts = { ...original, fileParameters: candidateParams };
        }
      }
      const sequence = removedInPage > 0 ? page.offset + idx + 1 : item.sequence;
      return { ...item, sequence, facts, ...(display !== original.metadata.effective ? { displayMetadata: display } : {}) };
    });
    if (removedInPage > 0) {
      // 若调用方传入未预分页的原始单页且删去隐藏项导致不足页长，同步校准 total 使 isLocalAlbumTrackPage 保持一致
      const projectedCap = typeof rawProjectedAlbum.trackCount === 'number' ? rawProjectedAlbum.trackCount : page.total - removedInPage;
      let nextTotal = Math.max(page.offset + items.length, Math.min(page.total - removedInPage, projectedCap));
      if (items.length < page.limit) {
        nextTotal = page.offset + items.length;
      }
      const nextHasMore = page.offset + items.length < nextTotal;
      let nextLyricsStats = rawProjectedAlbum.lyricsStats;
      if (nextLyricsStats && nextLyricsStats.missing + nextLyricsStats.unchecked > nextTotal) {
        const unchecked = Math.min(nextLyricsStats.unchecked, nextTotal);
        const missing = Math.min(nextLyricsStats.missing, Math.max(0, nextTotal - unchecked));
        nextLyricsStats = { ...nextLyricsStats, missing, unchecked };
      }
      const nextRep = nextTotal === 0
        ? null
        : (rawProjectedAlbum.representativeTrackId && !this.isSuppressedTrack(rawProjectedAlbum.representativeTrackId)
          ? rawProjectedAlbum.representativeTrackId
          : (items[0]?.facts.track.id ?? rawProjectedAlbum.representativeTrackId));
      const album = {
        ...rawProjectedAlbum,
        trackCount: nextTotal,
        representativeTrackId: nextRep,
        ...(nextLyricsStats !== undefined ? { lyricsStats: nextLyricsStats } : {}),
      };
      return { ...page, album: this.presentAlbumCredits(album), total: nextTotal, hasMore: nextHasMore, items };
    }
    const alignedAlbum = rawProjectedAlbum.trackCount !== page.total
      ? { ...rawProjectedAlbum, trackCount: page.total }
      : rawProjectedAlbum;
    return { ...page, album: this.presentAlbumCredits(alignedAlbum), items };
  }

  projectLocalCatalogQueryPage(page: LocalLibraryQueryPage): LocalLibraryQueryPage {
    return {
      ...page,
      items: page.items.map(item => this.projectLocalLibraryTrackSummary(item)),
    };
  }

  projectLocalArtistSummary(artist: LocalArtistSummary): LocalArtistSummary {
    const canon = cleanCatalogText(this.canonicalizeArtistName(artist.name));
    return canon && canon !== artist.name ? { ...artist, name: canon } : artist;
  }

  /**
   * 将同一页内映射到相同规范艺人名的条目（例如 `陳奕迅` + `陈奕迅` + `Eason Chan`、`王菲` + `王靖雯`）
   * 真正聚合成单一艺人行并汇总专辑数与曲目数，彻底消除本地艺人墙里的重复重名卡片。
   */
  projectLocalArtistPage(page: LocalArtistPage): LocalArtistPage {
    const byKey = new Map<string, LocalArtistSummary>();
    const orderedKeys: string[] = [];
    let mergedDuplicates = 0;

    for (const raw of page.items) {
      const projected = this.projectLocalArtistSummary(raw);
      const key = `${projected.source}:${normalizeArtistAliasKey(projected.name) || projected.id}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, projected);
        orderedKeys.push(key);
      } else {
        mergedDuplicates += 1;
        // 保留曲目数更多或已有规范名匹配的条目作为主 ID，并累加专辑数与曲目数
        const preferProjected = projected.trackCount > existing.trackCount;
        const primary = preferProjected ? projected : existing;
        const secondary = preferProjected ? existing : projected;
        byKey.set(key, {
          ...primary,
          albumCount: primary.albumCount + secondary.albumCount,
          trackCount: primary.trackCount + secondary.trackCount,
          ...(primary.artworkId ? { artworkId: primary.artworkId } : (secondary.artworkId ? { artworkId: secondary.artworkId } : {})),
          ...(primary.linkedNeteaseId ? { linkedNeteaseId: primary.linkedNeteaseId } : (secondary.linkedNeteaseId ? { linkedNeteaseId: secondary.linkedNeteaseId } : {})),
        });
      }
    }

    const items = orderedKeys.map(k => byKey.get(k)!);
    // isLocalArtistPage 严格要求 items.length === Math.min(limit, Math.max(0, total - offset)) 且 hasMore === (offset + items.length < total)。
    // 若分页未到底（hasMore === true），页内删行会破坏分页合约，仅在末页/完整页时合并去重并同步修正 total。
    if (mergedDuplicates > 0 && page.hasMore) {
      return {
        ...page,
        items: page.items.map(raw => this.projectLocalArtistSummary(raw)),
      };
    }
    const nextTotal = mergedDuplicates > 0 ? page.offset + items.length : page.total;
    return {
      ...page,
      total: nextTotal,
      hasMore: page.offset + items.length < nextTotal,
      items,
    };
  }

  projectLocalArtistAlbumsPage(page: LocalArtistAlbumsPage, resolveTrackDir?: (trackId: string) => string | undefined): LocalArtistAlbumsPage {
    return {
      ...page,
      items: page.items.map(a => this.presentAlbumCredits(this.projectLocalAlbumSummary(a, resolveTrackDir, { visibleMembers: true }))),
    };
  }

  projectLocalArtistTracksPage(page: LocalArtistTracksPage): LocalArtistTracksPage {
    return {
      ...page,
      items: page.items.map(t => this.projectLocalLibraryTrackSummary(t)),
    };
  }

  projectLocalArtistSearchResult(result: LocalArtistSearchResult, resolveTrackDir?: (trackId: string) => string | undefined): LocalArtistSearchResult {
    return {
      ...result,
      artists: this.projectLocalArtistPage(result.artists),
      albums: {
        ...result.albums,
        items: result.albums.items.map(a => this.presentAlbumCredits(this.projectLocalAlbumSummary(a, resolveTrackDir, { visibleMembers: true }))),
      },
      tracks: {
        ...result.tracks,
        items: result.tracks.items.map(t => this.projectLocalLibraryTrackSummary(t)),
      },
    };
  }

  // 单曲冷启动只读目标行，避免在播放请求内装载十几万条修订、时长和封面。
  // 复用短生命周期只读连接（空闲 500ms 自动释放），防止手机曲库分页反复开闭 SQLite 导致卡顿。
  private mobileRow(trackId: string, assetId: string, names: readonly string[]) {
    if (!this.readOnlyDbPath || (this.cached && Date.now()-this.lastStatCheckAt < 1500)) return;
    try {
      let handle = this.mobileReadHandle;
      if (!handle) {
        const db = new DatabaseSync(this.readOnlyDbPath, { readOnly: true });
        try {
          db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100;');
          const ovStmt = db.prepare('SELECT * FROM track_governance_overlay WHERE track_id=?');
          const durStmt = db.prepare('SELECT duration_ms FROM duration_cache WHERE asset_id=?');
          const aliasStmt = db.prepare('SELECT canonical_name FROM artist_alias_rules WHERE alias_key=?');
          const closeTimer = setTimeout(() => this.closeMobileReadHandle(), 500);
          closeTimer.unref();
          handle = { db, ovStmt, durStmt, aliasStmt, closeTimer };
          this.mobileReadHandle = handle;
        } catch (err) {
          try { db.close(); } catch { /* ignore */ }
          throw err;
        }
      } else {
        handle.closeTimer.refresh();
      }
      handle.db.exec('BEGIN');
      try {
        const row = handle.ovStmt.get(trackId);
        const duration = handle.durStmt.get(assetId);
        const artists = names.map(name => {
          const trimmed = name.trim(), key = normalizeArtistAliasKey(trimmed);
          if (!trimmed) return name;
          const hit = handle.aliasStmt.get(key)?.canonical_name;
          return typeof hit === 'string' && hit ? hit : creditDefaults.get(key) ?? trimmed;
        });
        const text = (value: unknown) => typeof value === 'string' ? value : undefined;
        return {
          ov: { title:text(row?.title), artist:text(row?.artist), canonicalArtist:text(row?.canonical_artist), editionLabel:text(row?.edition_label) },
          artists, duration: Number(duration?.duration_ms) > 0 ? Number(duration!.duration_ms) : null,
        };
      } finally {
        try { handle.db.exec('COMMIT'); } catch { try { handle.db.exec('ROLLBACK'); } catch { /* ignore */ } }
      }
    } catch {
      this.closeMobileReadHandle();
      return; // 旧库由原兼容读取器处理。
    }
  }

  /** 供 iPhone 手机端本地曲库投影使用：同步修复乱码、规范艺人名、版本徽章与 64KB 真实时长 */
  projectMobileTrackFields(input: {
    trackId: string;
    assetId: string;
    title: string;
    artists: readonly string[];
    editionLabel: string;
    durationMs: number | null;
  }): {
    title: string;
    artists: string[];
    editionLabel: string;
    durationMs: number | null;
  } {
    const single = this.mobileRow(input.trackId, input.assetId, input.artists);
    const ov = single ? single.ov : this.getTables().overlays.get(input.trackId);
    const title = cleanCatalogText(ov?.title) ?? input.title;
    const governedArtist = cleanCatalogText(ov?.canonicalArtist ?? ov?.artist);
    const canonical = single?.artists ?? input.artists.map(a => this.canonicalizeArtistName(a));
    const rawArtists = governedArtist ? [governedArtist, ...canonical.slice(1)] : canonical;
    const artists = dedupeCatalogTexts(rawArtists);
    const editionLabel = cleanCatalogText(ov?.editionLabel) ?? input.editionLabel;
    const durationMs = (input.durationMs !== null && input.durationMs > 0)
      ? input.durationMs
      : single ? single.duration : (this.getCachedDurationMs(input.assetId) ?? null);
    return {
      title,
      artists: artists.length > 0 ? artists : [...input.artists],
      editionLabel,
      durationMs,
    };
  }
}
