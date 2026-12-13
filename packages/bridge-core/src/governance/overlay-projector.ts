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

interface CachedGovernanceTables {
  overlays: Map<string, TrackGovernanceOverlayRecord>;
  durations: Map<string, DurationCacheRecord>;
  artworkOverrides: Map<string, ArtworkOverrideRecord>;
  aliasToCanonical: Map<string, string>;
  canonicalToAliases: Map<string, string[]>;
  pinnedPrimaryDirs: Set<string>;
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

export class GovernanceOverlayProjector {
  private creditMark?: { tables: CachedGovernanceTables; digest: string };

  /** 只对会改变索引关系的字段取摘要，封面、歌词及响度缓存更新不触发全库重建。 */
  artistIndexRevision(): string {
    const tables = this.getTables();
    if (this.creditMark?.tables === tables) return this.creditMark.digest;
    const h = createHash('sha256');
    for (const [id, ov] of tables.overlays) {
      if (ov.artist || ov.canonicalArtist || ov.album || ov.title) h.update(JSON.stringify([id, ov.artist, ov.canonicalArtist, ov.album, ov.title]));
    }
    h.update(JSON.stringify([...tables.aliasToCanonical])).update(JSON.stringify([...tables.canonicalToAliases]));
    this.creditMark = { tables, digest: h.digest('hex') };
    return this.creditMark.digest;
  }

  private cached: CachedGovernanceTables | null = null;
  private readonly store: LibraryGovernanceStore | null;
  private readonly readOnlyDbPath: string | null;
  private lastMtimeKey = '';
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

  readPrivateLyrics(trackId: string): string | null {
    if (this.store) return this.store.getLyricsOverride(trackId)?.lrcText ?? null;
    if (!this.readOnlyDbPath || !fs.existsSync(this.readOnlyDbPath)) return null;
    const db = new DatabaseSync(this.readOnlyDbPath, { readOnly: true });
    try {
      const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lyrics_overrides'").get();
      if (!table) return null;
      const row = db.prepare('SELECT lrc_text FROM lyrics_overrides WHERE track_id = ?').get(trackId);
      return typeof row?.lrc_text === 'string' ? row.lrc_text : null;
    } finally { db.close(); }
  }

  invalidate(): void {
    this.cached = null;
    this.lastMtimeKey = '';
    this.closeMobileReadHandle();
  }

  private getTables(): CachedGovernanceTables {
    if (this.store) {
      if (this.cached) return this.cached;
      const overlays = this.store.getAllOverlays();
      const durations = this.store.getAllDurations();
      const artworkOverrides = this.store.getAllArtworkOverrides();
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
      this.cached = { overlays, durations, artworkOverrides, aliasToCanonical, canonicalToAliases, pinnedPrimaryDirs };
      return this.cached;
    }

    // 跨线程只读模式（供 Dataset Owner Worker / iPhone 手机端投影只读跟随 WAL 变更，绝不加写锁）
    const dbPath = this.readOnlyDbPath!;
    const now = Date.now();
    if (this.cached && now - this.lastStatCheckAt < 1500) {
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
        aliasToCanonical: new Map(),
        canonicalToAliases: new Map(),
        pinnedPrimaryDirs: new Set(),
      };
      this.cached = empty;
      this.lastMtimeKey = '';
      return empty;
    }
    if (this.cached && mtimeKey === this.lastMtimeKey) {
      return this.cached;
    }
    const overlays = new Map<string, TrackGovernanceOverlayRecord>();
    const durations = new Map<string, DurationCacheRecord>();
    const artworkOverrides = new Map<string, ArtworkOverrideRecord>();
    const aliasToCanonical = new Map<string, string>();
    const canonicalToAliases = new Map<string, string[]>();
    const pinnedPrimaryDirs = new Set<string>();
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 1500;');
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
            const nfc = rdir.normalize('NFC');
            if (nfc !== rdir) artworkOverrides.set(`${rid}\0${nfc}`, rec);
          }
        } catch {
          // 旧版侧库尚无 artwork_overrides 表时忽略
        }
      } finally {
        try { db.close(); } catch { /* ignore */ }
      }
    } catch {
      // 侧库暂不可读时回退空视图，绝不阻断原曲库浏览
    }
    this.cached = { overlays, durations, artworkOverrides, aliasToCanonical, canonicalToAliases, pinnedPrimaryDirs };
    this.lastMtimeKey = mtimeKey;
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

  hasAnyArtworkOverrides(): boolean {
    return this.getTables().artworkOverrides.size > 0;
  }

  getArtworkOverride(rootId: string, relativeDir: string): ArtworkOverrideRecord | undefined {
    const map = this.getTables().artworkOverrides;
    return map.get(`${rootId}\0${relativeDir}`) ?? map.get(`${rootId}\0${relativeDir.normalize('NFC')}`);
  }

  /**
   * 从治理侧库 `artwork_overrides`（含纯 DB 模式下的 `db-covers/` 高清封面）读取并构造严格符合
   * `LocalArtworkImage` 合约的封面响应，使桌面「本地专辑墙 / 专辑详情」无需改写 NAS 源文件即可实时出图。
   */
  readGovernanceArtworkImage(rootId: string, relativeDir: string): LocalArtworkImage | null {
    const rec = this.getArtworkOverride(rootId, relativeDir);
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
    const governedArtist = cleanCatalogText(ov?.canonicalArtist ?? ov?.artist);
    if (governedArtist) {
      if (next.artist !== governedArtist) {
        next.artist = governedArtist;
        changed = true;
      }
      if (next.artists && next.artists.length > 0) {
        const mapped = dedupeCatalogTexts([governedArtist, ...next.artists.slice(1).map(a => this.canonicalizeArtistName(a))]);
        if (mapped.length > 0) {
          next.artists = mapped;
          changed = true;
        }
      } else {
        next.artists = [governedArtist];
        changed = true;
      }
    } else if (next.artist || next.artists?.length) {
      if (next.artist) {
        const canon = cleanCatalogText(this.canonicalizeArtistName(next.artist));
        if (canon && canon !== next.artist) {
          next.artist = canon;
          changed = true;
        }
      }
      if (next.artists?.length) {
        const mapped = dedupeCatalogTexts(next.artists.map(a => this.canonicalizeArtistName(a)));
        if (mapped.length > 0 && mapped.join('\0') !== next.artists.join('\0')) {
          next.artists = mapped;
          changed = true;
        }
      }
    }

    if (ov?.album) {
      const clean = cleanCatalogText(ov.album);
      if (clean && clean !== next.album) {
        next.album = clean;
        changed = true;
      }
    }
    if (ov?.year !== undefined) {
      const yStr = String(ov.year);
      if (next.year !== yStr && isLocalCatalogText(yStr)) {
        next.year = yStr;
        changed = true;
      }
    }
    return changed ? next : metadata;
  }

  projectLocalAlbumSummary<T extends {
    rootId?: string | undefined;
    title: string;
    artists: readonly string[];
    versionLabel: string | null;
    year?: string | null | undefined;
    representativeTrackId?: string | null | undefined;
    artworkAvailable?: boolean | undefined;
    artworkPrepared?: boolean | undefined;
    artworkState?: 'available' | 'missing' | 'unknown' | 'source-unavailable' | undefined;
    statuses?: readonly string[] | undefined;
  }>(
    album: T,
    resolveTrackDir?: (trackId: string) => string | undefined,
    options?: { preserveMissingArtworkStatus?: boolean },
  ): T {
    const ov = album.representativeTrackId ? this.getTables().overlays.get(album.representativeTrackId) : undefined;
    let changed = false;
    let title = album.title;
    let artists = album.artists;
    let year = album.year;
    let versionLabel = album.versionLabel;
    let artworkAvailable = album.artworkAvailable;
    let artworkPrepared = album.artworkPrepared;
    let artworkState = album.artworkState;
    let statuses = album.statuses;

    if (ov?.album) {
      const clean = cleanCatalogText(ov.album);
      if (clean && clean !== title) {
        title = clean;
        changed = true;
      }
    }
    const governedArtist = cleanCatalogText(ov?.canonicalArtist ?? ov?.artist);
    if (governedArtist) {
      const nextArtists = dedupeCatalogTexts([governedArtist, ...album.artists.slice(1).map(a => this.canonicalizeArtistName(a))]);
      if (nextArtists.length > 0 && nextArtists.join('\0') !== artists.join('\0')) {
        artists = nextArtists;
        changed = true;
      }
    } else if (album.artists.length > 0) {
      const nextArtists = dedupeCatalogTexts(album.artists.map(a => this.canonicalizeArtistName(a)));
      if (nextArtists.length > 0 && nextArtists.join('\0') !== artists.join('\0')) {
        artists = nextArtists;
        changed = true;
      }
    }
    if ('year' in album && ov?.year !== undefined && (!year || year.trim() === '')) {
      const yStr = String(ov.year);
      if (isLocalCatalogText(yStr)) {
        year = yStr;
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
    if (!options?.preserveMissingArtworkStatus && resolveTrackDir && album.rootId && album.representativeTrackId && this.hasAnyArtworkOverrides()) {
      const dir = resolveTrackDir(album.representativeTrackId);
      if (dir !== undefined && this.getArtworkOverride(album.rootId, dir)) {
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
      ...(artworkAvailable !== undefined ? { artworkAvailable } : {}),
      ...(artworkPrepared !== undefined ? { artworkPrepared } : {}),
      ...(artworkState !== undefined ? { artworkState } : {}),
      ...(statuses !== undefined ? { statuses } : {}),
    };
  }

  projectLocalAlbumPage(page: LocalAlbumPage, resolveTrackDir?: (trackId: string) => string | undefined): LocalAlbumPage {
    const preserveMissingArtworkStatus = page.filter === 'missing-artwork';
    return {
      ...page,
      items: page.items.map(album => this.projectLocalAlbumSummary(album, resolveTrackDir, { preserveMissingArtworkStatus })),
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

  projectLocalAlbumTrackPage(page: LocalAlbumTrackPage, resolveTrackDir?: (trackId: string) => string | undefined): LocalAlbumTrackPage {
    const album = this.projectLocalAlbumSummary(page.album, resolveTrackDir);
    const items = page.items.map(item => {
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
      return { ...item, facts, ...(display !== original.metadata.effective ? { displayMetadata: display } : {}) };
    });
    return { ...page, album, items };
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
      items: page.items.map(a => this.projectLocalAlbumSummary(a, resolveTrackDir)),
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
        items: result.albums.items.map(a => this.projectLocalAlbumSummary(a, resolveTrackDir)),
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
