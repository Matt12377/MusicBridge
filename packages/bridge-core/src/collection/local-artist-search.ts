import { missingArtistLink, classificationVersion, isClassifiedAlbumForRelative, releaseTrackMetadata, validCredit } from './local-album-browser/release-classification.js';
import { isGarbledArtistCredit, sanitizeArtistCredit, type ArtistIndexGovernanceSnapshot, type GovernanceOverlayProjector } from '../governance/overlay-projector.js';
import { foldAlbumsIntoWorks } from '../governance/work-folding.js';
import { albumCreditInput, albumCreditKey, artistDigest, decideAlbumCredit, normalizeCredit, numberedPerformer } from './album-artist-credits.js';
import { matchesReviewedRole, readAlbumPolicies, roleHeader, roleTarget } from './album-artist-roles.js';
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { setImmediate as yieldOwner } from 'node:timers/promises';
import { pinyin } from 'pinyin-pro';
import {
  isArtistQuery, isLocalArtistAlbumsQuery, isLocalArtistTracksQuery, isLocalArtistId,
  isLocalArtistSummary, isLocalArtistPage, isLocalArtistAlbumsPage, isLocalArtistTracksPage,
  isLocalArtistSearchResult, isLocalArtistTrackItem, isLocalLibraryTrackSummary, isLocalAlbumSummary,
  type ArtistQuery, type LocalArtistSummary, type LocalArtistPage, type LocalArtistAlbumsQuery, type LocalArtistAlbumsPage,
  type LocalArtistTracksQuery, type LocalArtistTracksPage, type LocalArtistTrackItem, type LocalArtistTrackMembership,
  type LocalArtistSearchResult, type LocalLibraryTrackSummary, type LocalAlbumSummary,
} from '@music-bridge/contracts';
import type { CollectionRepository } from './repository.js';
import type { LocalAlbumOwnerService } from './local-album-browser/owner-port.js';
import type { LocalAlbumSqlMobilePage, LocalAlbumSqlMobileQuery, LocalAlbumSqlMobileRow } from './local-album-browser/sql-types.js';
import { LocalAlbumReadError } from './local-album-browser/grouping.js';
import { localMetadataArtists } from '../library/local-artist-fields.js';

export class LocalArtistSearchError extends Error {
  constructor(readonly code: 'INVALID_REQUEST' | 'NOT_FOUND' | 'SNAPSHOT_CHANGED' | 'UNAVAILABLE' | 'CLOSED' | 'PREPARING') {
    super(code === 'NOT_FOUND' ? '本地艺人或曲目已不存在。' : code === 'SNAPSHOT_CHANGED' ? '音乐库已变化，请重新读取。' : '本地艺人索引暂时无法读取。');
    this.name = 'LocalArtistSearchError';
  }
}
const fail = (code: LocalArtistSearchError['code']): never => { throw new LocalArtistSearchError(code); };
export const normalizeLocalArtistName = normalizeCredit;
export const localArtistId = (name: string): string => `local-artist:${artistDigest(name)}`;
const fold = (value: string): string => value.normalize('NFKD').replace(/\p{M}/gu, '').toLocaleLowerCase('und').replace(/\s+/gu, ' ').trim();
const albumIdentity = (rootId: string, albumKey: string) => JSON.stringify([rootId, albumKey]);
type Row = Record<string, unknown>;
interface SourceMark { revision: string; highWater: number; credits?: string; govStructural?: string; albumCredits?: string }
interface SearchForms { original: string; full: string; initials: string }
interface SingleForm { original: string; fullSpaced: string; fullCompact: string; initials: string }
type FormCache = Map<string, SingleForm>;
const MAX_FORM_CACHE = 50_000;
function singleSearchForm(value: string, cache?: FormCache): SingleForm {
  const cached = cache?.get(value);
  if (cached) return cached;
  const original = fold(value);
  const syllables = pinyin(value, { toneType: 'none', type: 'array' });
  const normalized = syllables.map(fold).filter(Boolean);
  const entry: SingleForm = {
    original,
    fullSpaced: normalized.join(' '),
    fullCompact: normalized.join(''),
    initials: normalized.map(part => [...part][0] ?? '').join(''),
  };
  if (cache && cache.size < MAX_FORM_CACHE) cache.set(value, entry);
  return entry;
}
/** 转写只发生于文档变更；查询仅访问已持久化的原文、全拼和首字母。 */
export function localArtistSearchForms(values: readonly string[], cache?: FormCache): SearchForms {
  const originals: string[] = [], full: string[] = [], initials: string[] = [];
  for (const value of values) {
    if (!value.trim()) continue;
    const entry = singleSearchForm(value, cache);
    originals.push(entry.original);
    full.push(entry.fullSpaced, entry.fullCompact);
    initials.push(entry.initials);
  }
  return { original: originals.join(' '), full: full.join(' '), initials: initials.join(' ') };
}
const mobileQuery = (patch: Partial<LocalAlbumSqlMobileQuery> = {}): LocalAlbumSqlMobileQuery => ({
  kind: 'members', offset: 0, limit: 100, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null, ...patch,
});
const APP_ID = 0x4d424153;
const INDEX_WORK_SLICE_MS = 10;
const MAX_INCREMENTAL_GOV_TRACKS = 2_000;
// 只读虚拟列与既有四列写入兼容，摘要和验收 SQL 共用一个值。
const countColumn = "track_count INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.trackCount')) VIRTUAL";
const schema = `
CREATE TABLE state(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;
CREATE TABLE gov_track_hashes(track_id TEXT PRIMARY KEY,digest TEXT NOT NULL) STRICT;
CREATE TABLE tracks(id TEXT PRIMARY KEY,payload TEXT NOT NULL,performers TEXT NOT NULL,album_artists TEXT NOT NULL) STRICT;
CREATE TABLE albums(id TEXT PRIMARY KEY,root_id TEXT NOT NULL,album_key TEXT NOT NULL,payload TEXT NOT NULL,${countColumn}) STRICT;
CREATE TABLE members(album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,PRIMARY KEY(album_id,track_id)) STRICT;
CREATE INDEX members_track ON members(track_id,album_id);
CREATE TABLE track_artists(track_id TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,artist_id TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(track_id,artist_id)) STRICT;
CREATE INDEX track_artists_artist ON track_artists(artist_id,track_id);
CREATE TABLE artist_albums(artist_id TEXT NOT NULL,album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,relation TEXT NOT NULL CHECK(relation IN('albums','appearsOn')),name TEXT NOT NULL,PRIMARY KEY(artist_id,album_id,relation)) STRICT;
CREATE INDEX artist_albums_album ON artist_albums(album_id,artist_id);
CREATE TABLE artists(id TEXT PRIMARY KEY,name TEXT NOT NULL,sort_key TEXT NOT NULL,album_count INTEGER NOT NULL,track_count INTEGER NOT NULL) STRICT;
CREATE TABLE documents(rowid INTEGER PRIMARY KEY,kind TEXT NOT NULL,id TEXT NOT NULL,original TEXT NOT NULL,full TEXT NOT NULL,initials TEXT NOT NULL,UNIQUE(kind,id)) STRICT;
CREATE VIRTUAL TABLE documents_fts USING fts5(original,full,initials,content='documents',content_rowid='rowid',tokenize='trigram');
PRAGMA application_id=${APP_ID}; PRAGMA user_version=1;`;

/** 独立派生库不改主库schema或账本；任何失败保留原库事实，下次可重新建立。 */
export function createLocalArtistSearchService(options: {
  collection: Pick<CollectionRepository, 'localCatalog'>;
  localAlbums: Pick<LocalAlbumOwnerService, 'privateMobile'> & Partial<Pick<LocalAlbumOwnerService, 'rememberVisibleAlbums'>>;
  directory: string | null;
  governanceProjector?: Pick<GovernanceOverlayProjector, 'artistIndexRevision' | 'projectLocalMetadata' | 'canonicalizeArtistName' | 'expandAliasSearchTerms'> & Partial<Pick<GovernanceOverlayProjector, 'artistIndexSnapshot' | 'isSuppressedTrack' | 'projectLocalAlbumSummary' | 'isPinnedPrimaryAlbum' | 'foldingRevision' | 'replaceAlbumCredits'>>;
  assertCurrent(): void;
  withRefresh?(action: () => Promise<void>, mode: 'read' | 'prepare' | 'background'): Promise<void>;
}) {
  const governance = options.governanceProjector;
  const creditRevision = () => classificationVersion + ':' + (governance?.artistIndexRevision() ?? '');
  const CLASSICAL_ROLE_RE = /\s*\[(?:soprano|mezzo-?soprano|alto|contralto|tenor|baritone|bass|conductor|piano|violin|viola|cello|orchestra|choir|chorus|organ|flute|harpsichord|ensemble|vocals?|guitar|drums|trumpet|clarinet|oboe|harp)\]/giu;
  const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;
  const PROTECTED_CJK_AMP_BANDS = new Set(['小娟&山谷里的居民', '小娟＆山谷里的居民']);
  const NON_SPLIT_AMP_SEGMENT_RE = /(?:メンバー|居民|合唱[团團]|乐[团團]|樂[团團]|乐队|樂隊|交响|交響|管弦|室内乐|室內樂|\d+年)/u;
  function splitCjkAmpersandCollab(token: string): string[] {
    if (!/[&＆]/u.test(token) || /[:：()（）[\]【】,，]/u.test(token)) return [token];
    const compact = token.replace(/\s+/gu, '');
    if (PROTECTED_CJK_AMP_BANDS.has(compact)) return [token];
    const segs = token.split(/\s*[&＆]\s*/u).map(s => s.trim()).filter(Boolean);
    if (segs.length >= 2 && segs.length <= 6
      && segs.every(s => s.length >= 2 && s.length <= 20 && CJK_CHAR_RE.test(s) && !NON_SPLIT_AMP_SEGMENT_RE.test(s))) {
      return segs;
    }
    return [token];
  }
  function sanitizeCreditToken(raw: string): string[] {
    let text = raw.replaceAll('¡¢', ';').trim();
    if (!text) return [];
    const hasClassicalRole = CLASSICAL_ROLE_RE.test(text);
    CLASSICAL_ROLE_RE.lastIndex = 0;
    if (hasClassicalRole) {
      // 古典乐手角色后缀粘连（如 `& Ann Monoyios [Soprano]Marinella Pennicchi [Soprano]`、`Wiener Philharmoniker [Orchestra] & Claudio Abbado [Conductor]`）
      text = text.replace(CLASSICAL_ROLE_RE, ';').replace(/\s+(?:&|and)\s+/giu, ';');
    }
    const splitParts = text.split(/[;；、]/u);
    const cleaned: string[] = [];
    for (let part of splitParts) {
      part = part.trim();
      // 剥离成对或孤立的引号与非法前导连接符（如 `"Mariah Carey"`、`& Edith Mathis`）
      part = part.replace(/^["“”'‘’]+|["“”'‘’]+$/gu, '').replace(/^[&,.;:+\s]+/u, '').trim();
      part = sanitizeArtistCredit(part);
      if (!part) continue;
      // 丢弃纯标点/占位垃圾（如 `....`、`"`、`---`）
      if (!/[\p{L}\p{N}]/u.test(part)) continue;
      if (validCredit(part)) cleaned.push(part);
    }
    return cleaned;
  }
  function credits(names: string[]): string[] {
    // 结构化多人标签优先。标量只取明确的分号、顿号、乱码分隔符与古典角色粘连，绝不拆 AC/DC、Earth, Wind & Fire 等组合。
    const parts = names.length === 1
      ? sanitizeCreditToken(names[0]!)
      : names.flatMap(sanitizeCreditToken);
    const values = parts.length > 0 && parts.length <= 32 ? parts : names.filter(n => /[\p{L}\p{N}]/u.test(n) && validCredit(n));
    const canonical = values.filter(validCredit).map(n => governance?.canonicalizeArtistName(n) ?? n).filter(validCredit);
    const deduped = [...new Map(canonical.map(n => [normalizeLocalArtistName(n), n])).values()];
    const cleanOnly = deduped.filter(n => !isGarbledArtistCredit(n));
    return cleanOnly.length > 0 ? cleanOnly : deduped;
  }
  let reviews = readAlbumPolicies(null);
  let database: DatabaseSync | undefined, closed = false, refreshTask: Promise<void> | null = null;
  function projectAlbumForStore(album: LocalAlbumSummary): LocalAlbumSummary {
    const projected = governance?.projectLocalAlbumSummary?.(album) ?? album;
    return isLocalAlbumSummary(projected) ? projected : album;
  }
  function linkVerifiedCjkCollabParticipants(db: DatabaseSync, bulk: boolean, formCache?: FormCache): void {
    const collabRows = stmt(db, "SELECT id, name FROM artists WHERE instr(name, '&') > 0 OR instr(name, '＆') > 0").all();
    if (!collabRows.length) return;
    // 新核准的发行关系只能说明专辑归属，不能反向证明另一个合唱署名中的两人是谁。
    // 有原始参与关系的仍可用于交叉核对。只排除本次从无到有的专辑关系。
    const originalLink = `NOT EXISTS (
      SELECT 1 FROM album_role_evidence e, json_each(e.changes) c
      WHERE e.album_id=r.album_id AND json_extract(c.value,'$.artistId')=r.artist_id
        AND json_extract(c.value,'$.prior') IS NULL)`;
    const existingArtist = stmt(db, `SELECT name FROM artists a WHERE a.id=? AND (
      a.track_count>0 OR EXISTS (SELECT 1 FROM artist_albums r WHERE r.artist_id=a.id AND ${originalLink}))`);
    const collabTracksStmt = stmt(db, 'SELECT track_id FROM track_artists WHERE artist_id = ?');
    const collabAlbumsStmt = stmt(db, `SELECT DISTINCT r.album_id FROM artist_albums r WHERE r.artist_id = ? AND ${originalLink}`);
    const insertTrackArtist = stmt(db, 'INSERT OR IGNORE INTO track_artists VALUES(?,?,?)');
    const hasPrimaryAlbum = stmt(db, "SELECT 1 FROM artist_albums WHERE artist_id = ? AND album_id = ? AND relation = 'albums'");
    const insertAppearsOn = stmt(db, "INSERT OR IGNORE INTO artist_albums VALUES(?,?,'appearsOn',?)");
    const updatedParticipants = new Set<string>();
    for (const row of collabRows) {
      const collabId = String(row.id);
      const collabName = String(row.name);
      const parts = splitCjkAmpersandCollab(collabName);
      if (parts.length < 2) continue;
      const resolved: Array<{ id: string; name: string }> = [];
      let allExist = true;
      for (const rawPart of parts) {
        const canon = governance?.canonicalizeArtistName(rawPart) ?? rawPart;
        if (!validCredit(canon)) { allExist = false; break; }
        const pid = localArtistId(canon);
        if (pid === collabId) { allExist = false; break; }
        const found = existingArtist.get(pid);
        if (!found || typeof found.name !== 'string') { allExist = false; break; }
        resolved.push({ id: pid, name: found.name });
      }
      if (!allExist || resolved.length < 2) continue;
      const trackRows = collabTracksStmt.all(collabId);
      const albumRows = collabAlbumsStmt.all(collabId);
      for (const participant of resolved) {
        let linkedAny = false;
        for (const tr of trackRows) {
          const res = insertTrackArtist.run(String(tr.track_id), participant.id, participant.name);
          if (Number(res.changes) > 0) linkedAny = true;
        }
        for (const al of albumRows) {
          const aid = String(al.album_id);
          if (!hasPrimaryAlbum.get(participant.id, aid)) {
            const res = insertAppearsOn.run(participant.id, aid, participant.name);
            if (Number(res.changes) > 0) linkedAny = true;
          }
        }
        if (linkedAny) updatedParticipants.add(participant.id);
      }
    }
    for (const pid of updatedParticipants) {
      rebuildArtist(db, pid, bulk, formCache);
    }
  }
  const exactFormCache: FormCache = new Map();
  const statementCache = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
  function stmt(db: DatabaseSync, text: string): StatementSync {
    let map = statementCache.get(db);
    if (!map) { map = new Map(); statementCache.set(db, map); }
    let prepared = map.get(text);
    if (!prepared) { prepared = db.prepare(text); map.set(text, prepared); }
    return prepared;
  }
  const lifetime = new AbortController();
  // 治理层可隐藏曲目，同目录也可能有不同版次。校准只认这一张卡片的实际成员。
  function alignSummary(db: DatabaseSync, id: string, album: LocalAlbumSummary, count: number, representative: string | null): void {
    if (count === album.trackCount && representative === album.representativeTrackId) return;
    const next = { ...album, trackCount: count, representativeTrackId: representative };
    const stats = album.lyricsStats;
    if (stats && stats.missing + stats.unchecked > count) {
      const unchecked = Math.min(count, stats.unchecked);
      next.lyricsStats = { ...stats, unchecked, missing: Math.min(stats.missing, count - unchecked) };
    }
    if (!isLocalAlbumSummary(next)) return fail('UNAVAILABLE');
    stmt(db, 'UPDATE albums SET payload=? WHERE id=?').run(JSON.stringify(next), id);
  }
  function reconcileSummaries(db: DatabaseSync): void {
    const rows = stmt(db, `SELECT a.id,a.payload,
      (SELECT count(*) FROM members WHERE album_id=a.id) AS visible,
      (SELECT min(track_id) FROM members WHERE album_id=a.id) AS first_id
      FROM albums a WHERE a.track_count IS NOT (SELECT count(*) FROM members WHERE album_id=a.id)
      OR (a.track_count=0 AND json_extract(a.payload,'$.representativeTrackId') IS NOT NULL)
      OR (a.track_count>0 AND NOT EXISTS (SELECT 1 FROM members WHERE album_id=a.id AND track_id=json_extract(a.payload,'$.representativeTrackId')))`).all();
    for (const row of rows) {
      const album = JSON.parse(String(row.payload)) as LocalAlbumSummary;
      const id = String(row.id), rep = album.representativeTrackId;
      const keep = rep !== null && stmt(db, 'SELECT 1 FROM members WHERE album_id=? AND track_id=?').get(id, rep);
      alignSummary(db, id, album, Number(row.visible), keep ? rep : row.first_id === null ? null : String(row.first_id));
    }
  }
  function migrateAlbumCounts(db: DatabaseSync): void {
    if (db.prepare('PRAGMA table_xinfo(albums)').all().some(row => row.name === 'track_count')) return;
    // 只校准已有派生摘要，不重建全文索引，不推进 source 水位。中断会连同加列一起回滚。
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('ALTER TABLE albums ADD COLUMN ' + countColumn);
      reconcileSummaries(db);
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  function migrateGovTrackHashes(db: DatabaseSync): void {
    const hasTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gov_track_hashes'").get());
    const snap: ArtistIndexGovernanceSnapshot | undefined = governance?.artistIndexSnapshot?.();
    const saved = sourceMark(db);
    const currentCredits = snap ? `${classificationVersion}:${snap.revision}` : null;
    const currentGovStructural = snap ? `${classificationVersion}:${snap.structuralRevision}` : null;
    // 若既有派生库 credits 与当前治理总摘要完全一致，就地种子化逐曲摘要表，升级后零重建。
    const shouldSeed = Boolean(
      snap && saved && currentCredits !== null && currentGovStructural !== null
      && saved.credits === currentCredits && saved.govStructural !== currentGovStructural,
    );
    if (hasTable && !shouldSeed) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!hasTable) {
        db.exec('CREATE TABLE gov_track_hashes(track_id TEXT PRIMARY KEY,digest TEXT NOT NULL) STRICT');
      }
      if (shouldSeed && snap && saved && currentGovStructural !== null) {
        db.exec('DELETE FROM gov_track_hashes');
        const insert = db.prepare('INSERT INTO gov_track_hashes(track_id,digest) VALUES(?,?)');
        for (const [trackId, digestValue] of snap.trackDigests) {
          insert.run(trackId, digestValue);
        }
        const upgraded: SourceMark = { ...saved, govStructural: currentGovStructural };
        db.prepare("INSERT OR REPLACE INTO state VALUES('source',?)").run(JSON.stringify(upgraded));
      }
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  let refreshReadiness: Promise<'ready' | 'preparing'> | null = null;
  let preparationFailure: { error: unknown; revision: string | null; atMs: number } | null = null;
  const assertCurrent = () => { if (closed) fail('CLOSED'); options.assertCurrent(); };
  function open(): DatabaseSync {
    assertCurrent(); if (database) return database;
    let file = ':memory:';
    if (options.directory !== null) {
      if (!path.isAbsolute(options.directory)) return fail('UNAVAILABLE');
      mkdirSync(options.directory, { recursive: true, mode: 0o700 });
      if (!lstatSync(options.directory).isDirectory() || lstatSync(options.directory).isSymbolicLink()) return fail('UNAVAILABLE');
      file = path.join(options.directory, 'catalog.sqlite');
      for (const suffix of ['', '-wal', '-shm']) {
        try { const stat = lstatSync(file + suffix); if (!stat.isFile() || stat.isSymbolicLink()) return fail('UNAVAILABLE'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      const fd = openSync(file, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
    }
    let db: DatabaseSync;
    try { db = new DatabaseSync(file, { enableForeignKeyConstraints: true, allowExtension: false }); }
    catch { return fail('UNAVAILABLE'); }
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if (version === 0 && Number(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get()!.n) === 0) db.exec(schema);
      else if (version !== 1 || db.prepare('PRAGMA application_id').get()?.application_id !== APP_ID) return fail('UNAVAILABLE');
      if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) return fail('UNAVAILABLE');
      migrateAlbumCounts(db);
      migrateGovTrackHashes(db);
      db.exec(`CREATE TABLE IF NOT EXISTS album_credit_evidence(
        album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
        artist_id TEXT NOT NULL, method TEXT NOT NULL, proof TEXT NOT NULL,
        PRIMARY KEY(album_id,artist_id)) STRICT`);
      db.exec(`CREATE TABLE IF NOT EXISTS album_role_evidence(
        album_id TEXT PRIMARY KEY REFERENCES albums(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, proof TEXT NOT NULL, evidence TEXT NOT NULL, header TEXT NOT NULL, artists TEXT NOT NULL,
        changes TEXT NOT NULL, prior_search TEXT) STRICT`);
      reviews = readAlbumPolicies(options.directory);
      // 按主名与治理别名逐项校验完整匹配，避免多别名拼入 documents 后破坏艺人精准置顶。
      db.function('mb_artist_exact', { deterministic: false }, (artistName: unknown, queryExact: unknown, queryCompact: unknown) => {
        const name = typeof artistName === 'string' ? artistName : '';
        const exact = typeof queryExact === 'string' ? queryExact : '';
        const compact = typeof queryCompact === 'string' ? queryCompact : '';
        if (!name || !exact) return 1;
        const terms = governance?.expandAliasSearchTerms(name) ?? [name];
        for (const term of terms) {
          if (!term.trim()) continue;
          const form = singleSearchForm(term, exactFormCache);
          if (form.original === exact || form.fullSpaced === exact || form.fullCompact === compact || form.initials === exact) return 0;
        }
        return 1;
      });
      database = db;
      // 若历史异常退出或全量重建遗留超大 WAL（>32 MiB），打开时做一次无阻塞 PASSIVE 收缩
      if (options.directory !== null) {
        try {
          const walStat = lstatSync(file + '-wal');
          if (walStat.size > 32 * 1024 * 1024) db.exec('PRAGMA wal_checkpoint(PASSIVE)');
        } catch { /* 无 WAL 或并发占用时忽略 */ }
      }
      return db;
    } catch (error) { db.close(); throw error; }
  }
  function sourceMark(db: DatabaseSync): SourceMark | null {
    const row = db.prepare("SELECT value FROM state WHERE key='source'").get();
    if (!row) return null;
    try {
      const value = JSON.parse(String(row.value)) as SourceMark;
      return typeof value.revision === 'string' && Number.isSafeInteger(value.highWater) && value.highWater >= 0 ? value : null;
    } catch { return null; }
  }
  function document(db: DatabaseSync, kind: 'artist' | 'album' | 'track', id: string, values: string[], bulk = false, formCache?: FormCache): void {
    writeSearchForms(db, kind, id, localArtistSearchForms(values, formCache), bulk);
  }
  function writeSearchForms(db: DatabaseSync, kind: 'artist' | 'album' | 'track', id: string, forms: SearchForms, bulk: boolean): void {
    if (bulk) {
      stmt(db, `INSERT INTO documents(kind,id,original,full,initials) VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET
        original=excluded.original,full=excluded.full,initials=excluded.initials`)
        .run(kind, id, forms.original, forms.full, forms.initials);
      return;
    }
    const previous = stmt(db, 'SELECT rowid,original,full,initials FROM documents WHERE kind=? AND id=?').get(kind, id);
    if (previous && previous.original === forms.original && previous.full === forms.full && previous.initials === forms.initials) return;
    if (previous) stmt(db, "INSERT INTO documents_fts(documents_fts,rowid,original,full,initials) VALUES('delete',?,?,?,?)")
      .run(previous.rowid!, previous.original!, previous.full!, previous.initials!);
    stmt(db, `INSERT INTO documents(kind,id,original,full,initials) VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET
      original=excluded.original,full=excluded.full,initials=excluded.initials`)
      .run(kind, id, forms.original, forms.full, forms.initials);
    const ordinal = stmt(db, 'SELECT rowid FROM documents WHERE kind=? AND id=?').get(kind, id)!.rowid!;
    stmt(db, 'INSERT INTO documents_fts(rowid,original,full,initials) VALUES(?,?,?,?)').run(ordinal, forms.original, forms.full, forms.initials);
  }
  function forgetDocument(db: DatabaseSync, kind: string, id: string, bulk = false): void {
    if (bulk) {
      stmt(db, 'DELETE FROM documents WHERE kind=? AND id=?').run(kind, id);
      return;
    }
    const previous = stmt(db, 'SELECT rowid,original,full,initials FROM documents WHERE kind=? AND id=?').get(kind, id);
    if (!previous) return;
    stmt(db, "INSERT INTO documents_fts(documents_fts,rowid,original,full,initials) VALUES('delete',?,?,?,?)")
      .run(previous.rowid!, previous.original!, previous.full!, previous.initials!);
    stmt(db, 'DELETE FROM documents WHERE kind=? AND id=?').run(kind, id);
  }
  function putTrack(db: DatabaseSync, row: LocalAlbumSqlMobileRow, touchedAlbums: Set<string>, touchedArtists: Set<string>, bulk = false, formCache?: FormCache): void {
    if (!row.member || !isLocalAlbumSummary(row.album) || !isLocalLibraryTrackSummary(row.member.fact.summary)) return fail('UNAVAILABLE');
    const original = row.member.fact.summary;
    // 已被四层治理层 PCM 实证归档（冗余副格式）或隔离（实锤坏轨 WAV）的物理文件不再进入检索与曲目计数。
    if (governance?.isSuppressedTrack?.(original.track.id)) return;
    const corrected = releaseTrackMetadata(original.metadata, row.member.fact.relative, row.album);
    const projectedMeta = governance?.projectLocalMetadata(original.track.id, corrected) ?? corrected;
    const metadata = !projectedMeta.disc && row.member.disc !== null && Number.isSafeInteger(row.member.disc) && row.member.disc > 0
      ? { ...projectedMeta, disc: String(row.member.disc) }
      : projectedMeta;
    const facts = { ...original, metadata };
    if (!isLocalLibraryTrackSummary(facts)) return fail('UNAVAILABLE');
    const performers = credits(localMetadataArtists(metadata)), albumArtists = credits(localMetadataArtists(metadata, 'album'));
    const commonOwner = row.album.editionId === null && row.album.artists.length === 1
      && isClassifiedAlbumForRelative(row.album, row.member.fact.relative)
      ? credits([...row.album.artists]) : [];
    // 可靠的单艺人发行可从主艺人检索到全部曲目，原多人表演者和客串关系仍然保留。
    if (!performers.length && !commonOwner.length) {
      const link = missingArtistLink(row.member.fact.relative, albumArtists);
      if (link) {
        const linked = credits([link]);
        commonOwner.push(...linked);
        if (!albumArtists.length) albumArtists.push(...linked);
      }
    }
    const related = [...new Set([...performers, ...commonOwner])];
    const albumId = albumIdentity(row.album.rootId, row.album.id);
    if (facts.asset.libraryRootId !== row.album.rootId) return fail('SNAPSHOT_CHANGED');
    stmt(db, 'INSERT INTO tracks VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,performers=excluded.performers,album_artists=excluded.album_artists')
      .run(facts.track.id, JSON.stringify(facts), JSON.stringify(performers), JSON.stringify(albumArtists));
    const albumForStore = projectAlbumForStore(row.album);
    stmt(db, 'INSERT INTO albums VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
      .run(albumId, albumForStore.rootId, albumForStore.id, JSON.stringify(albumForStore));
    stmt(db, 'INSERT OR IGNORE INTO members VALUES(?,?)').run(albumId, facts.track.id);
    for (const name of related) {
      const id = localArtistId(name); touchedArtists.add(id);
      stmt(db, 'INSERT OR REPLACE INTO track_artists VALUES(?,?,?)').run(facts.track.id, id, name);
    }
    for (const name of albumArtists) touchedArtists.add(localArtistId(name));
    touchedAlbums.add(albumId);
    document(db, 'track', facts.track.id, [facts.metadata.title ?? '', facts.metadata.album ?? '', facts.metadata.year ?? '', ...related, ...albumArtists], bulk, formCache);
  }
  function forgetTrack(db: DatabaseSync, id: string, touchedAlbums: Set<string>, touchedArtists: Set<string>): void {
    for (const row of stmt(db, 'SELECT album_id FROM members WHERE track_id=?').all(id)) touchedAlbums.add(String(row.album_id));
    for (const row of stmt(db, 'SELECT artist_id FROM track_artists WHERE track_id=?').all(id)) touchedArtists.add(String(row.artist_id));
    forgetDocument(db, 'track', id);
    stmt(db, 'DELETE FROM tracks WHERE id=?').run(id);
  }
  function rebuildAlbum(db: DatabaseSync, id: string, touchedArtists: Set<string>, bulk = false, formCache?: FormCache): void {
    if (!bulk) {
      for (const row of stmt(db, 'SELECT artist_id FROM artist_albums WHERE album_id=?').all(id)) touchedArtists.add(String(row.artist_id));
      stmt(db, 'DELETE FROM album_credit_evidence WHERE album_id=?').run(id);
      stmt(db, 'DELETE FROM album_role_evidence WHERE album_id=?').run(id);
      stmt(db, 'DELETE FROM artist_albums WHERE album_id=?').run(id);
    }
    const row = stmt(db, 'SELECT payload FROM albums WHERE id=?').get(id);
    if (!row) return;
    const album = JSON.parse(String(row.payload)) as LocalAlbumSummary;
    const members = stmt(db, 'SELECT m.track_id,t.performers,t.album_artists FROM members m JOIN tracks t ON t.id=m.track_id WHERE m.album_id=? ORDER BY m.track_id').all(id);
    if (!members.length && album.trackCount !== 0) {
      forgetDocument(db, 'album', id, bulk);
      stmt(db, 'DELETE FROM albums WHERE id=?').run(id); return;
    }
    const representative = members.some(member => member.track_id === album.representativeTrackId)
      ? album.representativeTrackId : members.length ? String(members[0]!.track_id) : null;
    alignSummary(db, id, album, members.length, representative);
    const performers = new Map<string, string>(), explicitOwners = new Map<string, string>();
    const sets = new Set<string>();
    for (const member of members) {
      const names = JSON.parse(String(member.performers)) as string[], owners = JSON.parse(String(member.album_artists)) as string[];
      sets.add(JSON.stringify(names.map(normalizeLocalArtistName).sort()));
      for (const name of names) performers.set(localArtistId(name), name);
      for (const name of owners) explicitOwners.set(localArtistId(name), name);
    }
    // 缺专辑艺人时，只对整组一致的歌曲艺人回退；合辑不被分配给每位参与者。
    const owners = explicitOwners.size ? explicitOwners : sets.size === 1 ? performers : new Map<string, string>();
    const relation = stmt(db, 'INSERT INTO artist_albums VALUES(?,?,?,?)');
    for (const [artistId, name] of owners) { relation.run(artistId, id, 'albums', name); touchedArtists.add(artistId); }
    for (const [artistId, name] of performers) if (!owners.has(artistId)) { relation.run(artistId, id, 'appearsOn', name); touchedArtists.add(artistId); }
    document(db, 'album', id, [album.title, ...owners.values(), ...performers.values(), album.versionLabel ?? '', album.year ?? '', album.sourceLabel ?? ''], bulk, formCache);
  }
  // 此表只记补上的关系。回撤时只还原这些行，不影响原有专辑艺人或其他参与者。
  function reconcileCredit(db: DatabaseSync, id: string, counts: Set<string>): void {
    const before = stmt(db, 'SELECT artist_id,method,proof FROM album_credit_evidence WHERE album_id=? ORDER BY artist_id').all(id);
    if (!before.length && !reviews.entries.size) return;
    if (!before.length && stmt(db, "SELECT 1 FROM artist_albums WHERE album_id=? AND relation='albums' LIMIT 1").get(id)) return;
    const row = stmt(db, 'SELECT payload FROM albums WHERE id=? AND track_count>=2').get(id);
    const input = row ? albumCreditInput(id, JSON.parse(String(row.payload)) as LocalAlbumSummary,
      stmt(db, 'SELECT t.payload,t.performers,t.album_artists FROM members m JOIN tracks t ON t.id=m.track_id WHERE m.album_id=?').all(id)) : null;
    const decision = input ? decideAlbumCredit(input, reviews.entries) : null;
    const proof = input && decision ? albumCreditKey(input) : null;
    const ids = decision?.artists.map(hash => 'local-artist:' + hash) ?? [];
    if (before.length === ids.length && before.every((r, i) =>
      r.artist_id === ids[i] && r.method === decision?.method && r.proof === proof)) return;
    for (const old of before) {
      const artistId = String(old.artist_id);
      if (old.method === 'numbered' || old.method === 'joint') {
        stmt(db, "DELETE FROM artist_albums WHERE album_id=? AND artist_id=? AND relation='albums'").run(id, artistId);
      } else {
        stmt(db, "UPDATE artist_albums SET relation='appearsOn' WHERE album_id=? AND artist_id=? AND relation='albums'").run(id, artistId);
      }
      counts.add(artistId);
    }
    if (before.length) stmt(db, 'DELETE FROM album_credit_evidence WHERE album_id=?').run(id);
    if (!decision || !proof) return;
    for (const artistId of ids) {
      if (decision.method === 'numbered' && input) {
        const name = numberedPerformer(input);
        if (!name || localArtistId(name) !== artistId) return fail('SNAPSHOT_CHANGED');
        stmt(db, "INSERT INTO artist_albums VALUES(?,?,'albums',?)").run(artistId, id, name);
      } else {
        const result = stmt(db, "UPDATE artist_albums SET relation='albums' WHERE album_id=? AND artist_id=? AND relation='appearsOn'").run(id, artistId);
        if (Number(result.changes) !== 1) return fail('SNAPSHOT_CHANGED');
      }
      stmt(db, 'INSERT INTO album_credit_evidence VALUES(?,?,?,?)').run(id, artistId, decision.method, proof);
      counts.add(artistId);
    }
  }
  function reconcileJointCredits(db: DatabaseSync, counts: Set<string>): void {
    if (!reviews.joint.size) return;
    const links = stmt(db, `SELECT e.album_id,e.artist_id,e.method,e.proof,r.name FROM album_credit_evidence e
      JOIN artist_albums r ON r.album_id=e.album_id AND r.artist_id=e.artist_id AND r.relation='albums'`).all();
    const active = new Map(links.map(row => [String(row.proof) + ':' + String(row.artist_id), row]));
    for (const [proof, { from, to, reference }] of reviews.joint) {
      const source = 'local-artist:' + from, target = 'local-artist:' + to;
      const prior = active.get(proof + ':' + target);
      const witness = active.get(reference + ':' + target);
      // 对照发行缺失、变版或被显式标签替代时，原发行恢复自己的独立署名。
      if (!witness) {
        if (prior?.method === 'joint') reconcileCredit(db, String(prior.album_id), counts);
        continue;
      }
      const credit = active.get(proof + ':' + source);
      if (!credit || prior) continue;
      const album = String(credit.album_id);
      if (stmt(db, 'SELECT 1 FROM artist_albums WHERE album_id=? AND artist_id=?').get(album, target)) continue;
      stmt(db, "UPDATE artist_albums SET relation='appearsOn' WHERE album_id=? AND artist_id=? AND relation='albums'").run(album, source);
      stmt(db, "INSERT INTO artist_albums VALUES(?,?,'albums',?)").run(target, album, String(witness.name));
      stmt(db, "UPDATE album_credit_evidence SET artist_id=?,method='joint' WHERE album_id=? AND artist_id=?").run(target, album, source);
      counts.add(source); counts.add(target);
    }
  }
  type RoleChange = { artistId: string; prior: 'albums' | 'appearsOn' | null };
  // 仅回退本次调整过的关系和新增的专辑搜索词。原始曲目及其检索、版本分组始终不变。
  function withdrawRole(db: DatabaseSync, albumId: string, counts: Set<string>): void {
    const row = stmt(db, 'SELECT changes, prior_search FROM album_role_evidence WHERE album_id=?').get(albumId);
    if (!row) return;
    const changed = JSON.parse(String(row.changes)) as RoleChange[];
    for (const { artistId, prior } of changed) {
      if (prior === null) {
        stmt(db, "DELETE FROM artist_albums WHERE album_id=? AND artist_id=? AND relation='albums'").run(albumId, artistId);
      } else {
        stmt(db, 'UPDATE artist_albums SET relation=? WHERE album_id=? AND artist_id=? AND relation=?')
          .run(prior, albumId, artistId, prior === 'albums' ? 'appearsOn' : 'albums');
      }
      counts.add(artistId);
    }
    if (row.prior_search) writeSearchForms(db, 'album', albumId, JSON.parse(String(row.prior_search)) as SearchForms, false);
    stmt(db, 'DELETE FROM album_role_evidence WHERE album_id=?').run(albumId);
  }

  function applyRole(db: DatabaseSync, id: string, counts: Set<string>, bulk: boolean, cache: FormCache): void {
    const role = reviews.roles.get(roleTarget(id));
    if (!role || stmt(db, 'SELECT 1 FROM album_credit_evidence WHERE album_id=? LIMIT 1').get(id)) return;
    const row = stmt(db, 'SELECT payload FROM albums WHERE id=?').get(id);
    if (!row) return;
    const album = JSON.parse(String(row.payload)) as LocalAlbumSummary;
    const original = stmt(db, 'SELECT artist_id,relation FROM artist_albums WHERE album_id=?').all(id);
    const owners = original.filter(r => r.relation === 'albums').map(r => String(r.artist_id).slice('local-artist:'.length));
    const members = stmt(db, 'SELECT t.payload,t.performers,t.album_artists FROM members m JOIN tracks t ON t.id=m.track_id WHERE m.album_id=?').all(id);
    const input = albumCreditInput(id, album, members);
    if (!matchesReviewedRole(role, input, album, owners, credits)) return;
    const changes: RoleChange[] = [];
    let priorSearch: SearchForms | null = null;
    if (role.kind !== 'master') {
      const selected = new Map(role.artists.map(name => [localArtistId(name), name]));
      const additional = new Map(selected);
      for (const r of original) {
        const artistId = String(r.artist_id), prior = r.relation === 'albums' ? 'albums' : 'appearsOn';
        const next = selected.has(artistId) ? 'albums' : 'appearsOn';
        additional.delete(artistId);
        if (prior === next) continue;
        stmt(db, 'UPDATE artist_albums SET relation=? WHERE album_id=? AND artist_id=? AND relation=?')
          .run(next, id, artistId, prior);
        changes.push({ artistId, prior }); counts.add(artistId);
      }
      for (const [artistId, name] of additional) {
        stmt(db, "INSERT INTO artist_albums VALUES(?,?,'albums',?)").run(artistId, id, name);
        changes.push({ artistId, prior: null }); counts.add(artistId);
      }
      // 合辑和器乐整轨的专辑艺人可不在逐曲字段中。为它补检索词，不伪造曲目署名。
      const performers = new Set(input.members.flatMap(m => m.performers.map(localArtistId)));
      const extra = role.artists.filter(name => !performers.has(localArtistId(name)));
      if (extra.length) {
        const doc = stmt(db, "SELECT original,full,initials FROM documents WHERE kind='album' AND id=?").get(id);
        if (!doc) return fail('SNAPSHOT_CHANGED');
        priorSearch = { original: String(doc.original), full: String(doc.full), initials: String(doc.initials) };
        const added = localArtistSearchForms(extra, cache);
        writeSearchForms(db, 'album', id, {
          original: priorSearch.original + ' ' + added.original,
          full: priorSearch.full + ' ' + added.full,
          initials: priorSearch.initials + ' ' + added.initials,
        }, bulk);
      }
    }
    stmt(db, 'INSERT INTO album_role_evidence(album_id,kind,proof,evidence,header,artists,changes,prior_search) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, role.kind, role.proof, role.evidence, roleHeader(album), JSON.stringify(role.artists), JSON.stringify(changes), priorSearch ? JSON.stringify(priorSearch) : null);
  }
  function rebuildArtist(db: DatabaseSync, id: string, bulk = false, formCache?: FormCache): void {
    const name = stmt(db, `SELECT name FROM (SELECT name FROM track_artists WHERE artist_id=? UNION ALL SELECT name FROM artist_albums WHERE artist_id=?) ORDER BY name LIMIT 1`).get(id, id)?.name;
    if (typeof name !== 'string') {
      if (!bulk) stmt(db, 'DELETE FROM artists WHERE id=?').run(id);
      forgetDocument(db, 'artist', id, bulk); return;
    }
    const tracks = Number(stmt(db, 'SELECT count(*) n FROM track_artists WHERE artist_id=?').get(id)!.n);
    const albums = Number(stmt(db, "SELECT count(*) n FROM artist_albums WHERE artist_id=? AND relation='albums'").get(id)!.n);
    const forms = localArtistSearchForms([name], formCache);
    stmt(db, 'INSERT INTO artists VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,sort_key=excluded.sort_key,album_count=excluded.album_count,track_count=excluded.track_count')
      .run(id, name, forms.full, albums, tracks);
    document(db, 'artist', id, governance?.expandAliasSearchTerms(name) ?? [name], bulk, formCache);
  }
  // 只发布已通过完整署名核对的快照，同一份快照供 Mac 及移动端绘制卡片。
  let creditsPublished = false;
  function buildCreditDisplay(db: DatabaseSync): Map<string, LocalAlbumSummary> {
    const byId = new Map<string, LocalAlbumSummary>();
    if (!governance?.replaceAlbumCredits || (!reviews.entries.size && !reviews.roles.size)) return byId;
    const rows = stmt(db, `SELECT e.album_id,a.payload,r.name FROM album_credit_evidence e
      JOIN albums a ON a.id=e.album_id JOIN artist_albums r
      ON r.album_id=e.album_id AND r.artist_id=e.artist_id AND r.relation='albums'
      ORDER BY e.album_id,r.name`).all();
    for (const row of rows) {
      const id = String(row.album_id);
      const old = byId.get(id);
      const album = old ?? JSON.parse(String(row.payload)) as LocalAlbumSummary;
      byId.set(id, { ...album, artists: [...(old?.artists ?? []), String(row.name)] });
    }
    const roles = stmt(db, 'SELECT e.album_id,e.artists,a.payload FROM album_role_evidence e JOIN albums a ON a.id=e.album_id').all();
    for (const row of roles) {
      const album = JSON.parse(String(row.payload)) as LocalAlbumSummary;
      byId.set(String(row.album_id), { ...album, artists: JSON.parse(String(row.artists)) as string[] });
    }
    return byId;
  }
  async function update(preparing: () => void): Promise<void> {
    assertCurrent(); await options.localAlbums.privateMobile.refresh(); assertCurrent();
    const revision = options.localAlbums.privateMobile.revision(), db = open(), saved = sourceMark(db);
    const govSnap = governance?.artistIndexSnapshot?.();
    const credits = govSnap ? `${classificationVersion}:${govSnap.revision}` : creditRevision();
    const currentGovStructural = govSnap ? `${classificationVersion}:${govSnap.structuralRevision}` : null;
    const currentGovDigests = govSnap ? govSnap.trackDigests : null;
    if (saved && saved.credits === credits && saved.albumCredits === reviews.revision && saved.revision === revision) {
      if (!creditsPublished) {
        governance?.replaceAlbumCredits?.(buildCreditDisplay(db), revision, reviews.revision);
        creditsPublished = true;
      }
      return;
    }
    let previous: SourceMark | null = null;
    const govChangedTrackIds: string[] = [];
    const govUpserts: Array<[string, string]> = [];
    const govDeletes: string[] = [];
    let govRewriteAll = false;
    if (saved) {
      if (saved.credits === credits) {
        previous = saved;
        if (currentGovStructural !== null && saved.govStructural !== currentGovStructural) govRewriteAll = true;
      } else if (currentGovStructural !== null && saved.govStructural === currentGovStructural && currentGovDigests !== null) {
        const stored = new Map<string, string>();
        for (const row of stmt(db, 'SELECT track_id, digest FROM gov_track_hashes').all()) {
          stored.set(String(row.track_id), String(row.digest));
        }
        for (const [trackId, digestValue] of currentGovDigests) {
          if (stored.get(trackId) !== digestValue) {
            govChangedTrackIds.push(trackId);
            govUpserts.push([trackId, digestValue]);
          }
        }
        for (const trackId of stored.keys()) {
          if (!currentGovDigests.has(trackId)) {
            govChangedTrackIds.push(trackId);
            govDeletes.push(trackId);
          }
        }
        if (govChangedTrackIds.length <= MAX_INCREMENTAL_GOV_TRACKS) {
          previous = saved;
        }
      }
    }
    const changes = options.collection.localCatalog.privateArtistSearchChanges(previous?.highWater ?? 0);
    const rebuild = !previous || changes.rebuild;
    const affectedTrackIds = rebuild ? [] : [...new Set([...changes.trackIds, ...govChangedTrackIds])];
    const refreshGroups = !rebuild && previous !== null && previous.revision !== revision && changes.highWater === previous.highWater;
    const touchedAlbums = new Set<string>(), touchedArtists = new Set<string>();
    const check = () => { assertCurrent(); if (options.localAlbums.privateMobile.revision() !== revision) fail('SNAPSHOT_CHANGED'); };
    const readPage = async (query: LocalAlbumSqlMobileQuery): Promise<LocalAlbumSqlMobilePage> => {
      check();
      try {
        const port = options.localAlbums.privateMobile;
        const page = port.indexRead ? await port.indexRead(query, lifetime.signal) : port.current(query);
        check(); return page;
      } catch (error) { check(); throw error; }
    };
    let sliceDeadline = performance.now() + INDEX_WORK_SLICE_MS;
    const yieldSlice = (force = false): Promise<void> | undefined => {
      if (!force && performance.now() < sliceDeadline) return;
      // 只让出本 Owner 的执行时间，不提交派生事务或发布部分水位；恢复后仍核原作用域。
      return yieldOwner().then(() => { check(); sliceDeadline = performance.now() + INDEX_WORK_SLICE_MS; });
    };
    // 先把明确的准备状态送回各读取者，再开始共享索引；不让短请求等待整个事务。
    preparing(); await yieldSlice(true);
    const formCache: FormCache = new Map();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (rebuild) {
        db.exec("DELETE FROM artist_albums; DELETE FROM track_artists; DELETE FROM members; DELETE FROM albums; DELETE FROM tracks; DELETE FROM artists; INSERT INTO documents_fts(documents_fts) VALUES('delete-all'); DELETE FROM documents");
        // 先由原作者建立目录摘要。成员分页借用同屏障的目录计划，避免冷态每页整库物化。
        // 无成员专辑同样保留；名称不会制造曲目或发行关系。
        for (let offset = 0; ; offset += 100) {
          const page = await readPage(mobileQuery({ kind: 'groups', offset }));
          if (page.revision !== revision) return fail('SNAPSHOT_CHANGED');
          for (const row of page.items) {
            const id = albumIdentity(row.album.rootId, row.album.id);
            const albumForStore = projectAlbumForStore(row.album);
            stmt(db, 'INSERT INTO albums VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(id, albumForStore.rootId, albumForStore.id, JSON.stringify(albumForStore));
            touchedAlbums.add(id);
            const pause = yieldSlice(); if (pause) await pause;
          }
          if (offset + page.items.length >= page.total) break;
          if (!page.items.length) return fail('UNAVAILABLE');
          await yieldSlice(true);
        }
        let total: number | null = null;
        for (let offset = 0; ; offset += 100) {
          const page = await readPage(mobileQuery({ offset }));
          if (page.revision !== revision || total !== null && page.total !== total || page.total > 1_200_000) return fail('SNAPSHOT_CHANGED');
          total = page.total;
          for (const row of page.items) {
            putTrack(db, row, touchedAlbums, touchedArtists, true, formCache);
            const pause = yieldSlice(); if (pause) await pause;
          }
          if (offset + page.items.length >= page.total) break;
          if (!page.items.length) return fail('UNAVAILABLE');
          await yieldSlice(true);
        }
      } else {
        if (affectedTrackIds.length > 0) {
          for (const trackId of affectedTrackIds) {
            check(); forgetTrack(db, trackId, touchedAlbums, touchedArtists);
            for (let offset = 0; ; offset += 100) {
              const page = await readPage(mobileQuery({ trackId, offset }));
              if (page.revision !== revision) return fail('SNAPSHOT_CHANGED');
              for (const row of page.items) {
                putTrack(db, row, touchedAlbums, touchedArtists, false, formCache);
                const pause = yieldSlice(); if (pause) await pause;
              }
              if (offset + page.items.length >= page.total) break;
              if (!page.items.length) return fail('UNAVAILABLE');
            }
            const pause = yieldSlice(); if (pause) await pause;
          }
          if (!refreshGroups) {
            for (const id of touchedAlbums) {
              check();
              const [rootId, albumKey] = JSON.parse(id) as [string, string];
              const page = await readPage(mobileQuery({ kind: 'groups', rootId, albumKey, limit: 1 }));
              if (page.revision !== revision || page.total > 1) return fail('SNAPSHOT_CHANGED');
              if (page.items[0]) stmt(db, 'UPDATE albums SET payload=? WHERE id=?').run(JSON.stringify(projectAlbumForStore(page.items[0].album)), id);
              const pause = yieldSlice(); if (pause) await pause;
            }
          }
        }
        if (refreshGroups) {
          // 仅封面/歌词/扫描修订推进而主库曲目未变时，只刷新专辑摘要载荷，不重建全库曲目与 FTS5。
          const liveAlbums = new Set<string>();
          for (let offset = 0; ; offset += 100) {
            const page = await readPage(mobileQuery({ kind: 'groups', offset }));
            if (page.revision !== revision) return fail('SNAPSHOT_CHANGED');
            for (const row of page.items) {
              const id = albumIdentity(row.album.rootId, row.album.id);
              liveAlbums.add(id);
              const albumForStore = projectAlbumForStore(row.album);
              stmt(db, 'INSERT INTO albums VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(id, albumForStore.rootId, albumForStore.id, JSON.stringify(albumForStore));
              const pause = yieldSlice(); if (pause) await pause;
            }
            if (offset + page.items.length >= page.total) break;
            if (!page.items.length) return fail('UNAVAILABLE');
            await yieldSlice(true);
          }
          for (const row of stmt(db, 'SELECT id FROM albums').all()) {
            const id = String(row.id);
            if (!liveAlbums.has(id)) {
              for (const credit of stmt(db, 'SELECT artist_id FROM artist_albums WHERE album_id=?').all(id)) touchedArtists.add(String(credit.artist_id));
              forgetDocument(db, 'album', id);
              stmt(db, 'DELETE FROM albums WHERE id=?').run(id);
              touchedAlbums.add(id);
            }
          }
          // 仅更新封面等摘要时不会调用 rebuildAlbum，也不能把目录原始计数写回索引。
          reconcileSummaries(db);
        }
      }
      let processed = 0;
      for (const id of touchedAlbums) {
        check(); rebuildAlbum(db, id, touchedArtists, rebuild, formCache);
        const pause = yieldSlice(++processed % 100 === 0); if (pause) await pause;
      }
      const counts = new Set<string>();
      const reviewChanged = !rebuild && (saved?.albumCredits !== reviews.revision || refreshGroups);
      // 曲目变动已由 rebuildAlbum 还原。仅清单或分组变化时，在同一事务内撤回旧决定再核准。
      const retained = new Set<string>();
      if (reviewChanged) {
        for (const r of stmt(db, 'SELECT e.album_id,e.header,a.payload FROM album_role_evidence e JOIN albums a ON e.album_id=a.id').all()) {
          // 封面、歌词等更新不撤回仍匹配的署名，避免反复改写搜索文档。
          if (saved?.albumCredits === reviews.revision && r.header === roleHeader(JSON.parse(String(r.payload)) as LocalAlbumSummary)) {
            retained.add(String(r.album_id));
          } else {
            withdrawRole(db, String(r.album_id), counts);
          }
          const pause = yieldSlice(++processed % 100 === 0); if (pause) await pause;
        }
      }
      const candidates = reviewChanged
        ? stmt(db, `SELECT a.id FROM albums a WHERE a.track_count>=2 AND NOT EXISTS (
              SELECT 1 FROM artist_albums r WHERE r.album_id=a.id AND r.relation='albums')
            UNION SELECT album_id FROM album_credit_evidence`).all().map(r => String(r.id))
        : touchedAlbums;
      for (const id of candidates) {
        reconcileCredit(db, id, counts);
        const pause = yieldSlice(++processed % 100 === 0); if (pause) await pause;
      }
      reconcileJointCredits(db, counts);
      if (reviews.roles.size) {
        const targets = reviewChanged ? stmt(db, 'SELECT id FROM albums').all().map(r => String(r.id)) : touchedAlbums;
        for (const id of targets) {
          if (!retained.has(id)) applyRole(db, id, counts, rebuild, formCache);
          const pause = yieldSlice(); if (pause) await pause;
        }
      }
      for (const id of counts) {
        if (!touchedArtists.has(id)) {
          if (rebuild || !stmt(db, 'SELECT 1 FROM artists WHERE id=? AND track_count>0').get(id)) touchedArtists.add(id);
          else stmt(db, "UPDATE artists SET album_count=(SELECT count(*) FROM artist_albums WHERE artist_id=? AND relation='albums') WHERE id=?").run(id, id);
        }
      }
      for (const id of touchedArtists) {
        check(); rebuildArtist(db, id, rebuild, formCache);
        const pause = yieldSlice(++processed % 100 === 0); if (pause) await pause;
      }
      if (rebuild || touchedArtists.size > 0) {
        linkVerifiedCjkCollabParticipants(db, rebuild, formCache);
      }
      check();
      if (rebuild) {
        // 分批构建 FTS5 trigram 索引并在批次间让出事件循环，避免大库全量重建长时间冻结 Dataset Owner。
        const nextBatchMax = stmt(db, 'SELECT max(rowid) AS hi FROM (SELECT rowid FROM documents WHERE rowid > ? ORDER BY rowid LIMIT 500)');
        const insertFtsChunk = stmt(db, 'INSERT INTO documents_fts(rowid,original,full,initials) SELECT rowid,original,full,initials FROM documents WHERE rowid > ? AND rowid <= ?');
        let cursor = 0;
        for (;;) {
          check();
          const hiRow = nextBatchMax.get(cursor);
          if (hiRow?.hi === null || hiRow?.hi === undefined) break;
          const hi = Number(hiRow.hi);
          insertFtsChunk.run(cursor, hi);
          cursor = hi;
          const pause = yieldSlice(); if (pause) await pause;
        }
        check();
      }
      if (rebuild || govRewriteAll) {
        db.exec('DELETE FROM gov_track_hashes');
        if (currentGovDigests) {
          const insertGovHash = stmt(db, 'INSERT INTO gov_track_hashes(track_id,digest) VALUES(?,?)');
          let written = 0;
          for (const [trackId, digestValue] of currentGovDigests) {
            insertGovHash.run(trackId, digestValue);
            if (++written % 1000 === 0) { const pause = yieldSlice(); if (pause) await pause; }
          }
        }
      } else if (govUpserts.length > 0 || govDeletes.length > 0) {
        const upsertGovHash = stmt(db, 'INSERT INTO gov_track_hashes(track_id,digest) VALUES(?,?) ON CONFLICT(track_id) DO UPDATE SET digest=excluded.digest');
        for (const [trackId, digestValue] of govUpserts) upsertGovHash.run(trackId, digestValue);
        const deleteGovHash = stmt(db, 'DELETE FROM gov_track_hashes WHERE track_id=?');
        for (const trackId of govDeletes) deleteGovHash.run(trackId);
      }
      if (options.collection.localCatalog.privateArtistSearchChanges(changes.highWater).highWater !== changes.highWater) return fail('SNAPSHOT_CHANGED');
      if (creditRevision() !== credits) return fail('SNAPSHOT_CHANGED');
      const nextMark: SourceMark = {
        revision,
        highWater: changes.highWater,
        albumCredits: reviews.revision,
        credits,
        ...(currentGovStructural !== null ? { govStructural: currentGovStructural } : {}),
      };
      stmt(db, "INSERT OR REPLACE INTO state VALUES('source',?)").run(JSON.stringify(nextMark));
      const display = buildCreditDisplay(db);
      db.exec('COMMIT'); clearQueryCache();
      governance?.replaceAlbumCredits?.(display, revision, reviews.revision);
      creditsPublished = true;
      // 全量重建后主动收缩 WAL，防止数百 MB 的 WAL 滞留拖慢后续艺人/专辑分页查询
      if (rebuild && options.directory !== null) {
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* 并发只读连接占用时跳过，下轮再收缩 */ }
      }
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    finally { formCache.clear(); }
  }
  function beginRefresh(interactive = false): { task: Promise<void>; readiness: Promise<'ready' | 'preparing'> } {
    assertCurrent();
    if (!refreshTask) {
      let resolveReadiness!: (state: 'ready' | 'preparing') => void, rejectReadiness!: (error: unknown) => void;
      let announced = false;
      const readiness = new Promise<'ready' | 'preparing'>((resolve, reject) => { resolveReadiness = resolve; rejectReadiness = reject; });
      void readiness.catch(() => undefined);
      const preparing = () => { announced = true; resolveReadiness('preparing'); };
      // 没有成功水位或已滞后于当前原修订时，立即报告准备状态，避免交互请求空等整轮刷新。
      const previous = sourceMark(open());
      let currentRevision: string | null = null;
      try { currentRevision = options.localAlbums.privateMobile.revision(); } catch { /* 原修订暂不可读时交给 refresh。 */ }
      if (!previous || previous.albumCredits !== reviews.revision || previous.credits !== creditRevision() || currentRevision !== null && previous.revision !== currentRevision) preparing();
      const mode = !interactive ? 'background' : announced ? 'prepare' : 'read';
      const run = () => update(preparing);
      const task = options.withRefresh ? options.withRefresh(run, mode) : Promise.resolve().then(run);
      refreshTask = task; refreshReadiness = readiness;
      void task.then(() => { preparationFailure = null; resolveReadiness('ready'); }, error => {
        if ((error instanceof LocalArtistSearchError || error instanceof LocalAlbumReadError) && error.code === 'SNAPSHOT_CHANGED') {
          // 撤销只结束旧快照；下一轮交互重新核权，不能把旧失败冻结到新修订。
          preparationFailure = null;
        } else if (announced) {
          let revision: string | null = null;
          try { revision = options.localAlbums.privateMobile.revision(); } catch { /* 失败时没有可靠的新修订。 */ }
          preparationFailure = { error, revision, atMs: Date.now() };
        }
        rejectReadiness(error);
      });
      void task.finally(() => { if (refreshTask === task) { refreshTask = null; refreshReadiness = null; } }).catch(() => undefined);
    }
    return { task: refreshTask, readiness: refreshReadiness! };
  }
  async function refresh(): Promise<void> {
    // 内部明确刷新可重试失败；公开轮询不能由第一个读者消费其他设备的失败状态。
    if (!refreshTask) preparationFailure = null;
    await beginRefresh().task; assertCurrent();
  }
  async function refreshForRead(mode: 'wait' | 'interactive'): Promise<void> {
    assertCurrent();
    if (mode === 'wait') return refresh();
    if (preparationFailure !== null) {
      const failure = preparationFailure;
      let revision: string | null = null;
      try { revision = options.localAlbums.privateMobile.revision(); } catch { /* 保留原准备失败。 */ }
      if ((revision !== null && failure.revision !== null && revision !== failure.revision) || Date.now() - failure.atMs >= 5_000) preparationFailure = null;
      else {
        if (failure.error instanceof LocalArtistSearchError) throw failure.error;
        return fail('UNAVAILABLE');
      }
    }
    const flight = beginRefresh(true);
    if (await flight.readiness === 'preparing') return fail('PREPARING');
    await flight.task; assertCurrent();
  }
  function current() {
    assertCurrent(); const db = open(), source = sourceMark(db);
    if (!source || source.albumCredits !== reviews.revision || source.credits !== creditRevision() || source.revision !== options.localAlbums.privateMobile.revision()) return fail('SNAPSHOT_CHANGED');
    return { db, revision: source.revision };
  }
  function artistRow(row: Row): LocalArtistSummary {
    const result = { id: String(row.id), name: String(row.name), source: 'local' as const, albumCount: Number(row.album_count), trackCount: Number(row.track_count) };
    if (!isLocalArtistSummary(result)) return fail('UNAVAILABLE'); return result;
  }
  function artistExists(db: DatabaseSync, artistId: string): Row {
    if (!isLocalArtistId(artistId)) return fail('INVALID_REQUEST');
    return db.prepare('SELECT * FROM artists WHERE id=?').get(artistId) ?? fail('NOT_FOUND');
  }
  function searchWhere(query: string): { sql: string; orderPrefix: string; values: Record<string, SQLInputValue> } {
    const tokens = fold(query).split(/\s+/u).filter(Boolean);
    const values: Record<string, SQLInputValue> = {};
    const conditions = tokens.map((token, index) => {
      values[`q${index}`] = token;
      return `(instr(d.original,@q${index})>0 OR instr(d.full,@q${index})>0 OR instr(d.initials,@q${index})>0)`;
    });
    // 三字以上走持久trigram候选；短词继续同一原文/拼音精确子串语义，不截断召回。
    const indexed = tokens.filter(token => [...token].length >= 3);
    if (indexed.length) {
      values.match = indexed.map(token => `"${token.replaceAll('"', '""')}"`).join(' AND ');
      conditions.unshift('d.rowid IN(SELECT rowid FROM documents_fts WHERE documents_fts MATCH @match)');
    }
    // 每个词可来自不同原文字段；全部原文命中优先，其余沿用原有稳定顺序。
    const original = tokens.map((_, index) => `instr(d.original,@q${index})>0`).join(' AND ');
    return { sql: conditions.length ? conditions.join(' AND ') : '1',
      orderPrefix: tokens.length ? `CASE WHEN ${original} THEN 0 ELSE 1 END,` : '', values };
  }
  function trackItem(db: DatabaseSync, row: Row): LocalArtistTrackItem {
    const facts = JSON.parse(String(row.payload)) as LocalLibraryTrackSummary;
    const member = db.prepare('SELECT a.root_id,a.album_key FROM members m JOIN albums a ON a.id=m.album_id WHERE m.track_id=? ORDER BY a.root_id,a.album_key LIMIT 1').get(String(row.id));
    if (!member) return fail('UNAVAILABLE');
    const item = { ...facts, rootId: String(member.root_id), albumKey: String(member.album_key) };
    if (!isLocalArtistTrackItem(item)) return fail('UNAVAILABLE'); return item;
  }
  const page = <T>(offset: number, limit: number, total: number, revision: string, items: T[]) => ({ offset, limit, total, revision, hasMore: offset + items.length < total, items });
  const MAX_QUERY_CACHE = 256;
  let queryCacheRevision: string | null = null;
  const queryCache = new Map<string, unknown>();
  let foldedWallCache: { key: string; items: readonly LocalAlbumSummary[] } | null = null;
  let foldedArtistAlbumsCache: { key: string; byArtist: Map<string, readonly LocalAlbumSummary[]> } | null = null;
  function clearQueryCache(): void {
    queryCache.clear();
    queryCacheRevision = null;
    foldedWallCache = null;
    foldedArtistAlbumsCache = null;
  }
  function foldCacheKey(revision: string): string {
    return `${revision}:${governance?.foldingRevision?.() ?? ''}`;
  }
  function cachedQuery<T>(revision: string, key: string, compute: () => T): T {
    if (queryCacheRevision !== revision) { queryCache.clear(); queryCacheRevision = revision; }
    const hit = queryCache.get(key);
    if (hit !== undefined) {
      queryCache.delete(key);
      queryCache.set(key, hit);
      return structuredClone(hit) as T;
    }
    const value = compute();
    if (queryCache.size >= MAX_QUERY_CACHE) {
      const oldest = queryCache.keys().next().value;
      if (oldest !== undefined) queryCache.delete(oldest);
    }
    queryCache.set(key, structuredClone(value));
    return value;
  }
  function pagedTotal(db: DatabaseSync, rows: readonly Row[], offset: number, from: string, values: Record<string, SQLInputValue>): number {
    if (rows.length > 0) return Number(rows[0]!._total);
    if (offset === 0) return 0;
    return Number(db.prepare(`SELECT count(*) n ${from}`).get(values)!.n);
  }
  const wholeDiscBackupOrder = "CASE WHEN json_extract(a.payload,'$.masterKind')='whole-disc-split' THEN 1 ELSE 0 END,";
  function findArtists(request: ArtistQuery): LocalArtistPage {
    const { db, revision } = current();
    const primaryOnly = request.primaryOnly === true;
    return cachedQuery(revision, JSON.stringify(['artists', request.query, request.offset, request.limit, primaryOnly]), () => {
      const where = searchWhere(request.query);
      // 缺少专辑艺人时，旧索引会将一致的多人表演署名全部回退为专辑归属。
      // 名录只认可唯一归属或明确的联合发行。仅限制本次分页，保留曲目、版本和搜索索引。
      const primaryClause = primaryOnly ? ` AND a.album_count>0 AND EXISTS (
        SELECT 1 FROM artist_albums own WHERE own.artist_id=a.id AND own.relation='albums' AND (
          NOT EXISTS (SELECT 1 FROM artist_albums peer WHERE peer.album_id=own.album_id
            AND peer.relation='albums' AND peer.artist_id<>own.artist_id)
          OR EXISTS (SELECT 1 FROM album_credit_evidence e WHERE e.album_id=own.album_id AND e.artist_id=own.artist_id)
          OR EXISTS (SELECT 1 FROM album_role_evidence e WHERE e.album_id=own.album_id AND e.kind='joint')
          OR EXISTS (SELECT 1 FROM members m JOIN tracks t ON t.id=m.track_id
            WHERE m.album_id=own.album_id AND json_array_length(t.album_artists)>0)
        )
      )` : '';
      const from = `FROM artists a JOIN documents d ON d.kind='artist' AND d.id=a.id WHERE ${where.sql}${primaryClause}`;
      // 原文匹配层仍优先；同层完整原名/别名、全拼或首字母优先，不拆复合名或改变分词召回。
      // 非空搜索同层内优先真实有专辑的主艺人，避免零专辑合作名挤占前排预览。
      const exact = fold(request.query);
      const exactOrder = exact
        ? 'mb_artist_exact(a.name,@artistExact,@artistCompact),CASE WHEN a.album_count>0 THEN 0 ELSE 1 END,a.album_count DESC,a.track_count DESC,'
        : '';
      const rows = db.prepare(`SELECT a.*, count(*) OVER() AS _total ${from} ORDER BY ${where.orderPrefix}${exactOrder}a.sort_key,a.name,a.id LIMIT @limit OFFSET @offset`)
        .all({ ...where.values, ...(exact ? { artistExact: exact, artistCompact: exact.replaceAll(' ', '') } : {}), limit: request.limit, offset: request.offset });
      const total = pagedTotal(db, rows, request.offset, from, where.values);
      const items = rows.map(artistRow);
      const result = { query: request.query, ...page(request.offset, request.limit, total, revision, items) };
      if (!isLocalArtistPage(result)) return fail('UNAVAILABLE'); return result;
    });
  }
  function foldCatalogAlbums(items: readonly LocalAlbumSummary[]): LocalAlbumSummary[] {
    if (!governance || items.length === 0) return [...items];
    const folded = foldAlbumsIntoWorks(items, {
      foldMultiEditions: true,
      includeWholeDiscBackups: false,
      includeEmptyAlbums: false,
      canonicalizeArtist: name => governance.canonicalizeArtistName(name),
      ...(governance.isPinnedPrimaryAlbum
        ? { isPinnedPrimary: item => governance.isPinnedPrimaryAlbum!(item.rootId, item.sourceLabel) }
        : {}),
    });
    return folded.works.map(work => work.primary);
  }
  function findAlbums(request: ArtistQuery) {
    const { db, revision } = current();
    const isBrowseWall = Boolean(governance) && request.query.trim() === '';
    if (isBrowseWall) {
      const fKey = foldCacheKey(revision);
      let foldedAll: readonly LocalAlbumSummary[];
      if (foldedWallCache && foldedWallCache.key === fKey) {
        foldedAll = foldedWallCache.items;
      } else {
        const rows = db.prepare(`SELECT a.payload FROM albums a ORDER BY ${wholeDiscBackupOrder}json_extract(a.payload,'$.title'),a.id`).all();
        const all: LocalAlbumSummary[] = [];
        for (const row of rows) {
          const album: unknown = JSON.parse(String(row.payload));
          if (!isLocalAlbumSummary(album)) return fail('UNAVAILABLE');
          all.push(album);
        }
        foldedAll = foldCatalogAlbums(all);
        foldedWallCache = { key: fKey, items: foldedAll };
      }
      const items = foldedAll.slice(request.offset, request.offset + request.limit).map(item => structuredClone(item));
      const result = { query: request.query, ...page(request.offset, request.limit, foldedAll.length, revision, items) };
      options.localAlbums.rememberVisibleAlbums?.(result.items);
      return result;
    }
    const result = cachedQuery(revision, JSON.stringify(['albums', request.query, request.offset, request.limit]), () => {
      const where = searchWhere(request.query);
      const from = `FROM albums a JOIN documents d ON d.kind='album' AND d.id=a.id WHERE ${where.sql}`;
      // 已分轨可播专辑与母带版优先展示；同目录已有分轨的整轨备份保留在后，不挤占首页与搜索首屏。
      const rows = db.prepare(`SELECT a.payload, count(*) OVER() AS _total ${from} ORDER BY ${where.orderPrefix}${wholeDiscBackupOrder}json_extract(a.payload,'$.title'),a.id LIMIT @limit OFFSET @offset`)
        .all({ ...where.values, limit: request.limit, offset: request.offset });
      const total = pagedTotal(db, rows, request.offset, from, where.values);
      const items = rows.map(row => {
        const album: unknown = JSON.parse(String(row.payload)); if (!isLocalAlbumSummary(album)) return fail('UNAVAILABLE'); return album;
      });
      return { query: request.query, ...page(request.offset, request.limit, total, revision, items) };
    });
    options.localAlbums.rememberVisibleAlbums?.(result.items);
    return result;
  }
  function findTracks(request: ArtistQuery) {
    const { db, revision } = current();
    return cachedQuery(revision, JSON.stringify(['tracks', request.query, request.offset, request.limit]), () => {
      const where = searchWhere(request.query);
      const from = `FROM tracks t JOIN documents d ON d.kind='track' AND d.id=t.id WHERE ${where.sql}`;
      const rows = db.prepare(`SELECT t.id, t.payload, count(*) OVER() AS _total ${from} ORDER BY ${where.orderPrefix}json_extract(t.payload,'$.metadata.title'),t.id LIMIT @limit OFFSET @offset`)
        .all({ ...where.values, limit: request.limit, offset: request.offset });
      const total = pagedTotal(db, rows, request.offset, from, where.values);
      const items = rows.map(row => trackItem(db, row));
      return { query: request.query, ...page(request.offset, request.limit, total, revision, items) };
    });
  }
  return {
    refresh,
    get preparing(): boolean { return refreshTask !== null; },
    needsRefresh(): boolean {
      if (closed || refreshTask !== null) return false;
      try {
        assertCurrent();
        const saved = sourceMark(open());
        if (!creditsPublished && (reviews.entries.size || reviews.roles.size) && governance?.replaceAlbumCredits) return true;
        if (!saved || saved.albumCredits !== reviews.revision || saved.credits !== creditRevision()) return true;
        return saved.revision !== options.localAlbums.privateMobile.revision();
      } catch {
        return false;
      }
    },
    async revision(): Promise<string> { await refresh(); return current().revision; },
    /** 等待派生事务提交，再同时核对目录修订、屏蔽/署名摘要、权威账本水位与可见成员数。 */
    async privateIngestState() {
      await refresh();
      const { db } = current();
      const indexHighWater = sourceMark(db)!.highWater;
      const ownerHighWater = options.collection.localCatalog.privateArtistSearchChanges(Number.MAX_SAFE_INTEGER).highWater;
      const albumCountMismatches = Number(db.prepare(
        'SELECT count(*) n FROM albums a WHERE a.track_count IS NOT (SELECT count(*) FROM members m WHERE m.album_id=a.id)',
      ).get()!.n);
      return { ownerHighWater, indexHighWater, albumCountMismatches };
    },
    /** 只撤销派生水位；下一次原作者快照完整替换索引，主库和旧资料不变。 */
    async rebuild(): Promise<void> {
      await refreshTask?.catch(() => undefined); assertCurrent();
      clearQueryCache();
      open().prepare("DELETE FROM state WHERE key='source'").run(); await refresh();
    },
    async queryArtists(request: ArtistQuery, mode: 'wait' | 'interactive' = 'wait'): Promise<LocalArtistPage> {
      if (!isArtistQuery(request)) return fail('INVALID_REQUEST'); await refreshForRead(mode); return findArtists(request);
    },
    async querySearchTracks(request: ArtistQuery) {
      if (!isArtistQuery(request)) return fail('INVALID_REQUEST'); await refresh(); return findTracks(request);
    },
    async artist(artistId: string, mode: 'wait' | 'interactive' = 'wait'): Promise<LocalArtistSummary> {
      if (!isLocalArtistId(artistId)) return fail('INVALID_REQUEST');
      await refreshForRead(mode); const { db } = current(); return artistRow(artistExists(db, artistId));
    },
    async queryArtistAlbums(request: LocalArtistAlbumsQuery, mode: 'wait' | 'interactive' = 'wait'): Promise<LocalArtistAlbumsPage> {
      if (!isLocalArtistAlbumsQuery(request)) return fail('INVALID_REQUEST'); await refreshForRead(mode); const { db, revision } = current();
      const compute = (): LocalArtistAlbumsPage => {
        artistExists(db, request.artistId);
        const values = { artist: request.artistId, relation: request.relation }, from = 'FROM artist_albums r JOIN albums a ON a.id=r.album_id WHERE r.artist_id=@artist AND r.relation=@relation';
        if (governance && request.relation === 'albums') {
          const fKey = foldCacheKey(revision);
          if (!foldedArtistAlbumsCache || foldedArtistAlbumsCache.key !== fKey) {
            foldedArtistAlbumsCache = { key: fKey, byArtist: new Map() };
          }
          let foldedArtist = foldedArtistAlbumsCache.byArtist.get(request.artistId);
          if (!foldedArtist) {
            const allRows = db.prepare(`SELECT a.payload ${from} ORDER BY ${wholeDiscBackupOrder}json_extract(a.payload,'$.year') DESC,json_extract(a.payload,'$.title'),a.id`).all(values);
            const all = allRows.map(row => JSON.parse(String(row.payload)) as LocalAlbumSummary);
            foldedArtist = foldCatalogAlbums(all);
            if (foldedArtistAlbumsCache.byArtist.size >= MAX_QUERY_CACHE) {
              const oldest = foldedArtistAlbumsCache.byArtist.keys().next().value;
              if (oldest !== undefined) foldedArtistAlbumsCache.byArtist.delete(oldest);
            }
            foldedArtistAlbumsCache.byArtist.set(request.artistId, foldedArtist);
          }
          const items = foldedArtist.slice(request.offset, request.offset + request.limit).map(item => structuredClone(item));
          const result = { ...request, ...page(request.offset, request.limit, foldedArtist.length, revision, items) };
          if (!isLocalArtistAlbumsPage(result)) return fail('UNAVAILABLE');
          return result;
        }
        const rows = db.prepare(`SELECT a.payload, count(*) OVER() AS _total ${from} ORDER BY ${wholeDiscBackupOrder}json_extract(a.payload,'$.year') DESC,json_extract(a.payload,'$.title'),a.id LIMIT @limit OFFSET @offset`)
          .all({ ...values, limit: request.limit, offset: request.offset });
        const total = pagedTotal(db, rows, request.offset, from, values);
        const items = rows.map(row => JSON.parse(String(row.payload)) as LocalAlbumSummary);
        const result = { ...request, ...page(request.offset, request.limit, total, revision, items) };
        if (!isLocalArtistAlbumsPage(result)) return fail('UNAVAILABLE');
        return result;
      };
      const result = request.offset === 0 && request.limit <= 6
        ? cachedQuery(revision, JSON.stringify(['artist-albums', request.artistId, request.relation, request.limit, governance?.foldingRevision?.() ?? '']), compute)
        : compute();
      options.localAlbums.rememberVisibleAlbums?.(result.items);
      return result;
    },
    async queryArtistTracks(request: LocalArtistTracksQuery, mode: 'wait' | 'interactive' = 'wait'): Promise<LocalArtistTracksPage> {
      if (!isLocalArtistTracksQuery(request)) return fail('INVALID_REQUEST'); await refreshForRead(mode); const { db, revision } = current(); artistExists(db, request.artistId);
      const from = 'FROM track_artists r JOIN tracks t ON t.id=r.track_id WHERE r.artist_id=@artist', values = { artist: request.artistId };
      const rows = db.prepare(`SELECT t.id, t.payload, count(*) OVER() AS _total ${from} ORDER BY json_extract(t.payload,'$.metadata.title'),t.id LIMIT @limit OFFSET @offset`)
        .all({ ...values, limit: request.limit, offset: request.offset });
      const total = pagedTotal(db, rows, request.offset, from, values);
      const items = rows.map(row => trackItem(db, row));
      const result = { ...request, ...page(request.offset, request.limit, total, revision, items) };
      if (!isLocalArtistTracksPage(result)) return fail('UNAVAILABLE'); return result;
    },
    async search(request: ArtistQuery, mode: 'wait' | 'interactive' = 'wait'): Promise<LocalArtistSearchResult> {
      if (!isArtistQuery(request)) return fail('INVALID_REQUEST'); await refreshForRead(mode); const { revision } = current();
      const result = { query: request.query, revision, artists: findArtists(request), albums: findAlbums(request), tracks: findTracks(request) };
      if (!isLocalArtistSearchResult(result)) return fail('UNAVAILABLE'); return result;
    },
    async trackMemberships(trackId: string): Promise<readonly LocalArtistTrackMembership[]> {
      await refresh(); const { db } = current();
      return db.prepare('SELECT a.root_id,a.album_key FROM members m JOIN albums a ON a.id=m.album_id WHERE m.track_id=? ORDER BY a.root_id,a.album_key').all(trackId)
        .map(row => ({ rootId: String(row.root_id), albumKey: String(row.album_key) }));
    },
    async close(): Promise<void> {
      if (closed) return; closed = true; lifetime.abort(); clearQueryCache(); exactFormCache.clear();
      await refreshTask?.catch(() => undefined); database?.close(); database = undefined;
      if (creditsPublished) governance?.replaceAlbumCredits?.(new Map(), '', '');
    },
  };
}
export type LocalArtistSearchService = ReturnType<typeof createLocalArtistSearchService>;
