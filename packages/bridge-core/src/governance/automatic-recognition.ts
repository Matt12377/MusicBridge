import { lyricsEvidence, type LyricsTasks } from './lyrics-policy.js';
import { libraryBindings, loadFileEvidence, evidenceFor, type FileEvidence } from './catalog-evidence.js';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { credible, placeholder, normalized, correction, fingerprint, hasFpcalc, localMatch, lookupPrint, type Identity, type Reference } from './recording-match.js';
import { classifyTrackDualAxis } from './genre-classifier.js';
import type { LibraryGovernanceStore } from './store.js';
import type { MultiSourceLyricsResolver } from './multi-source-lyrics.js';

type Patch = Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'][number];
type Root = { id: string; source: string; revision: string; folder: string; dev: string; ino: string };
interface Asset { id: string; libraryRootId: string; sourceRootId: string; rootRevision: string; fileRevision: string; locationRevision: string }
interface Link extends Omit<Asset,'id'> { assetId: string; relative: string; signature: string }
interface Cue { albumTitle?: string; albumPerformer?: string; status: string; tracks: { assetReference?: Link; performer?: string; title?: string }[] }
interface Fact {
  id: string; relative: string; asset: string; signature: string; seconds: number | null; fields: string;
  role: string | null; artist: string | null; title: string | null; album: string | null; genre: string | null;
  rule: string | null; changed: number | null; embedded: number; override: number; rowid: number;
}
interface Item extends Identity { id: string; root: Root; relative: string; signature: string; album: string; seconds: number; asset: Asset; version: string }
interface Options {
  database: string; artistDatabase?: string | undefined; store: LibraryGovernanceStore; changed: () => void; privateLyricsSaved?: (trackId: string) => void;
  lyricsTasks?: LyricsTasks; lyrics?: MultiSourceLyricsResolver; busy?: () => boolean; covers?: (active: Set<string>) => void | boolean;
  online?: boolean; onProgress?: (status: Counts) => void;
}
type Counts = { inspected: number; cue: number; metadata: number; deferred: number; batches: number };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fold = (v: unknown) => normalized(v).toLowerCase();
const key = (asset: Asset, relative: string, signature: string) => JSON.stringify([asset.id,asset.libraryRootId,asset.sourceRootId,
  asset.rootRevision,asset.fileRevision,asset.locationRevision,relative,signature]);
const safePath = (relative: string) => relative.length > 0 && !path.isAbsolute(relative)
  && !relative.split('/').some(p => p === '..' || p === '.' || !p || /[\x00-\x1f\\]/u.test(p));
const selectFacts = `SELECT t.rowid AS rowid,t.id,a.relative,a.data asset,json_extract(f.data,'$.signature') signature,
  coalesce(json_extract(f.data,'$.readFacts.technical.durationSeconds'),d.duration_ms / 1000.0) seconds,
  json_array_length(f.data,'$.readFacts.coverEvidence') embedded,
  (SELECT json_extract(o.data,'$.fields') FROM local_catalog_observations o WHERE o.track_id=t.id
     AND json_type(o.data,'$.fields')='object' ORDER BY o.rowid DESC LIMIT 1) fields,
  (v.track_id IS NOT NULL) override,g.role,g.artist,g.title,g.album,g.primary_genre genre,g.rule_source rule,g.updated_at changed
  FROM local_catalog_tracks t JOIN local_catalog_assets a ON a.id=t.asset_id
  JOIN local_scan_file_state f ON f.library_root_id=a.root_id AND f.relative=a.relative AND f.asset_id=t.asset_id AND f.track_id=t.id
  LEFT JOIN local_catalog_overrides v ON v.track_id=t.id LEFT JOIN gov.track_governance_overlay g ON g.track_id=t.id
  LEFT JOIN gov.duration_cache d ON d.asset_id=a.id AND d.relative=a.relative
  WHERE json_extract(t.data,'$.segment') IS NULL AND json_extract(f.data,'$.outcome')='accepted'`;
function activeRoots(db: DatabaseSync) {
  const active = libraryBindings(db);
  const roots = new Map<string,Root>();
  for (const row of db.prepare('SELECT r.data root,s.data source FROM local_catalog_roots r JOIN source_roots s ON s.id=r.source_root_id').iterate()) {
    const r = JSON.parse(String(row.root)), s = JSON.parse(String(row.source));
    if (r.role === 'library' && active.get(r.id) === true && s.authorized && r.sourceRootId === s.id && path.isAbsolute(s.path)) {
      roots.set(r.id,{id:r.id,source:s.id,revision:r.revision,folder:s.path,dev:s.dev,ino:s.ino});
    }
  }
  return roots;
}
export function cueCredit(cue: Cue, tracks: Cue['tracks'], relative: string): Identity | undefined {
  const artist = normalized(cue.albumPerformer), title = normalized(cue.albumTitle);
  if (cue.status !== 'ok' || tracks.length < 2 || !credible(artist) || relative.split('/').length < 3
    || fold(artist) !== fold(relative.split('/')[0]) || /[;&、/，,]|(?:^|\s)(?:feat[. ]|with )|特别感谢|合唱|发行|未知|歌词|整理|Various|群星|佚名/iu.test(artist)
    || tracks.some(t => normalized(t.performer) && fold(t.performer) !== fold(artist))) return undefined;
  return { artist, title: credible(title) && !/音轨|专辑标题|未知标题/iu.test(title) ? title : '' };
}
async function cueMap(db: DatabaseSync, roots: Map<string,Root>, stop: AbortSignal) {
  const links = new Map<string, Identity | null>(), masters = new Set<string>();
  let n = 0;
  const rows = db.prepare(`SELECT data,library_root_id FROM local_cue_sources
    WHERE rowid IN (SELECT max(rowid) FROM local_cue_sources GROUP BY library_root_id,relative)`);
  for (const row of rows.iterate()) {
    if (++n % 100 === 0) { await sleep(2,undefined,{signal:stop}); }
    if (!roots.has(String(row.library_root_id))) continue;
    const item = JSON.parse(String(row.data)).item, result = item?.result as Cue | undefined;
    if (item?.outcome !== 'accepted' || result?.status !== 'ok' || !Array.isArray(result.tracks)) continue;
    const groups = new Map<string,Cue['tracks']>();
    for (const t of result.tracks) {
      const a = t.assetReference;
      if (!a || a.libraryRootId !== row.library_root_id || !a.signature) continue;
      const k = key({...a,id:a.assetId},a.relative,a.signature);
      const tracks = groups.get(k) ?? []; tracks.push(t); groups.set(k,tracks);
    }
    for (const [k,tracks] of groups) {
      const a = tracks[0]!.assetReference!;
      if (tracks.length > 1) masters.add(a.assetId);
      links.set(k,links.has(k) ? null : cueCredit(result,tracks,a.relative) ?? null);
    }
  }
  return {links,masters};
}

// 同时核对文件名中的署名与标签，仅处理单人，目录线索本身没有决定权。
export function localTagCorrection(input: Identity & { relative:string; album:string; albumArtist:string }): Partial<Identity> {
  const parts = input.relative.split('/');
  const stem = path.parse(input.relative).name.replace(/^\s*(?:\d{1,2}[-.])?\d{1,3}[\s._-]+/u,'');
  if (/(?:^|[^a-z])(?:cd|disc|disk)[ ._-]*\d+(?:$|\W)|\+cue|整轨|整軌/iu.test(input.relative)) return {};
  const pair = stem.split(/\s+[-–—]\s+/u);
  const [first,second] = pair;
  const single = (artist: string) => credible(artist) && !/[;&、，,×]|feat\.?\s|合唱|群星/iu.test(artist);
  const owners = parts.slice(0,-2);
  const backed = single(input.albumArtist) && owners.some(part=>fold(part)===fold(input.albumArtist));
  const result: Partial<Identity> = {};
  if (placeholder(input.artist) && backed && pair.length === 2 && fold(first) === fold(input.albumArtist)
      && credible(input.title) && fold(second) === fold(input.title)) result.artist = input.albumArtist;
  // 只接受文件名、目录、曲名三方一致的独唱署名。合集和已有冲突不补写。
  if (placeholder(input.artist) && !input.albumArtist && pair.length === 2 && first && single(first)
      && !/[\/+]|various|原声|精选|合集|soundtrack/iu.test(first+' '+input.album)
      && owners.some(part=>fold(part)===fold(first)) && credible(input.title) && fold(second)===fold(input.title)) {
    result.artist=normalized(first);
  }
  if (placeholder(input.title) && pair.length === 2 && single(input.artist)
      && fold(first) === fold(input.artist) && second && credible(second) && fold(input.artist) === fold(input.albumArtist)) {
    result.title = normalized(second);
  }
  return result;
}

function mark(db: DatabaseSync) {
  // 时长任务异步写入，原曲目行号可能完全不变。
  const durations = db.prepare('SELECT count(*) n,max(scanned_at) at FROM gov.duration_cache').get();
  return hash(['verified-v2',durations,...['local_scan_batches','local_scan_snapshot_commits','local_catalog_tracks','local_catalog_observations',
    'local_cue_sources','local_catalog_overrides','local_catalog_ledger'].map(name => db.prepare(`SELECT max(rowid) n FROM ${name}`).get()?.n)]);
}
function readLibrary(options: Options) {
  const db = new DatabaseSync(options.database,{readOnly:true});
  try {
    db.prepare('ATTACH DATABASE ? AS gov').run(options.store.dbPath);
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=200; PRAGMA cache_size=-32000');
    return db;
  } catch (err) { db.close(); throw err; }
}
function prepareState(file: string) {
  const state = new DatabaseSync(file);
  state.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=300;
    CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY, version TEXT NOT NULL, seconds REAL, priority INTEGER, checked INTEGER DEFAULT 0,
      retry INTEGER DEFAULT 0, words BLOB, trusted INTEGER DEFAULT 0, lyric INTEGER DEFAULT 0, generation INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS by_duration ON work(trusted,seconds);
    CREATE INDEX IF NOT EXISTS by_priority ON work(checked,priority,retry);
    CREATE TABLE IF NOT EXISTS applied(id TEXT PRIMARY KEY, version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS progress(name TEXT PRIMARY KEY,value TEXT NOT NULL);`);
  return state;
}
const manual = (row: Fact) => !!row.override || /manual|user[-_]|locked|hand-edit/iu.test(row.rule ?? '');
const readFields = (row: Fact) => JSON.parse(row.fields || '{}') as Record<string,unknown>;
function identity(row: Fact, roots: Map<string, Root>): Item | undefined {
  const asset = JSON.parse(row.asset) as Asset, root = roots.get(asset.libraryRootId);
  if (!root || root.source !== asset.sourceRootId || root.revision !== asset.rootRevision || !row.signature || !safePath(row.relative)) return undefined;
  const fields = readFields(row);
  const artist = normalized(row.artist ?? fields.artist), title = normalized(row.title ?? fields.title), album = normalized(row.album ?? fields.album);
  return { id:row.id,root,relative:row.relative,asset,signature:row.signature,artist,title,album,seconds:row.seconds ?? 0,
    version:hash([key(asset,row.relative,row.signature),row.fields,row.override]) };
}

// 原文件只读，扫描状态与当前文件不一致时等下一轮扫描，严禁根据过期缓存修订。
async function verifiedFile(item: Item) {
  const file = path.join(item.root.folder,item.relative);
  const [root,real,stat] = await Promise.all([fs.stat(item.root.folder,{bigint:true}),fs.realpath(file),fs.lstat(file,{bigint:true})]);
  if (real.normalize('NFC') !== file.normalize('NFC') || !stat.isFile() || String(root.dev) !== item.root.dev || String(root.ino) !== item.root.ino) return;
  if ([stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':') !== item.signature) return;
  return file;
}

// lyric 状态：0=待查；1=已确认有词或明确排除（纯音乐/非人声/无有效署名）；2=联网未命中待退避重试。
const LYRIC_PENDING = 0;
const LYRIC_DONE = 1;
const LYRIC_MISS_RETRYABLE = 2;

// 等值固定前三列后直接反向读 rowid，避免每首都给整批未处理曲目排序。
// 每八次优先取一次已到期重试，空队列不必等到下一轮。
export function nextRecognitionTarget(state: DatabaseSync, now: number, turn: number, requirePendingLyrics = false) {
  const columns = 'SELECT id,version,priority,words,lyric,retry FROM work WHERE checked=0 AND priority=?'
    + (requirePendingLyrics ? ` AND lyric<>${LYRIC_DONE}` : '');
  const fresh = state.prepare(columns+' AND retry=0 ORDER BY rowid DESC LIMIT 1');
  const due = state.prepare(columns+' AND retry>0 AND retry<=? ORDER BY retry ASC LIMIT 1');
  const order = turn%3 === 0 ? [2,1,0] : [0,1,2];
  const retryFirst = turn%8 === 7;
  for (const retry of [retryFirst,!retryFirst]) {
    for (const priority of order) {
      const row = retry ? due.get(priority,now) : fresh.get(priority);
      if (row) return row;
    }
  }
  return undefined;
}

export class AutomaticRecognition {
  private readonly stop = new AbortController();
  private activeStep?: AbortController;
  // 只中断可重试的指纹与联网读取。已提交的资料保留，下一轮重新校验版本。
  yieldToPlayback(): void { this.activeStep?.abort(); }
  private job?: Promise<void>;
  private readonly stateFile: string;
  private cooling = 0;
  private nextCoversAt = 0;
  private scheduleCovers(roots: Map<string, Root>) {
    if (!this.options.covers || !roots.size || this.options.busy?.() ||
        this.stop.signal.aborted || Date.now()<this.nextCoversAt) return;
    if(this.options.covers(new Set(roots.keys()))===false) return;
    this.nextCoversAt = Date.now()+6*3600_000;
  }
  private nextLyricsAt = 0;
  private nextLookupAt = 0;
  private stepDelay = 2500;
  private evidence?: Map<string,FileEvidence>;
  private fileEvidence(item: Item) {
    this.evidence ??= loadFileEvidence(this.options.store.dbPath);
    return evidenceFor(this.evidence,item.id,item.asset.id,item.asset.fileRevision);
  }
  constructor(private readonly options: Options) {
    this.stateFile = path.join(path.dirname(options.store.dbPath),'automatic-recognition.v1.sqlite');
  }
  start() {
    if (!this.job && this.options.database !== ':memory:' && this.options.store.dbPath !== ':memory:') {
      this.job = this.run().catch(() => undefined);
    }
  }
  async close() { this.stop.abort(); await this.job; }
  private async run() {
    const signal = this.stop.signal;
    await sleep(60_000,undefined,{signal,ref:false});
    let next = 0;
    while (!signal.aborted) {
      this.stepDelay = 2500;
      try {
        if (!this.options.busy?.() && existsSync(this.options.database)) {
          if (Date.now() >= next) { await this.refresh(); next = Date.now()+90_000; }
          if (!this.options.busy?.()) await this.step();
        }
      } catch {
        if (!signal.aborted) await sleep(25_000,undefined,{signal,ref:false});
      }
      await sleep(this.stepDelay,undefined,{signal,ref:false});
    }
  }
  async refresh(force = false) {
    const db = readLibrary(this.options), state = prepareState(this.stateFile);
    const counts: Counts = {inspected:0,cue:0,metadata:0,deferred:0,batches:0};
    try {
      const token = mark(db);
      const previous = state.prepare("SELECT value FROM progress WHERE name='catalog'").get()?.value;

      if (db.prepare("SELECT 1 FROM local_scan_jobs WHERE json_extract(data,'$.phase') NOT IN ('completed','failed','cancelled') LIMIT 1").get()) return counts;
      const roots = activeRoots(db);
      if (!roots.size) return counts;
      // 一次性定向恢复：仅把此前未命中被误标为 lyric=1 且无私有/内嵌歌词证据的退避项恢复为可重试状态，不重置全库。
      if (!state.prepare("SELECT 1 FROM progress WHERE name='lyric_miss_recovery_v1'").get()) {
        const candidates = state.prepare(`SELECT id FROM work WHERE lyric=${LYRIC_DONE} AND checked=0 AND retry>0`).all() as Array<{ id?: unknown }>;
        if (candidates.length) {
          this.evidence ??= loadFileEvidence(this.options.store.dbPath);
          const recover = state.prepare(`UPDATE work SET lyric=${LYRIC_MISS_RETRYABLE} WHERE id=?`);
          state.exec('BEGIN');
          try {
            for (const c of candidates) {
              const cid = String(c.id ?? '');
              if (!cid) continue;
              if (this.options.store.getLyricsOverride(cid)) continue;
              if (this.evidence.get(cid)?.embeddedLyrics === true) continue;
              recover.run(cid);
            }
            state.prepare("INSERT OR REPLACE INTO progress VALUES('lyric_miss_recovery_v1','1')").run();
            state.exec('COMMIT');
          } catch (err) {
            state.exec('ROLLBACK');
            throw err;
          }
        } else {
          state.prepare("INSERT OR REPLACE INTO progress VALUES('lyric_miss_recovery_v1','1')").run();
        }
      }
      // 本地曲目未变并不代表上次补图已经成功。让过期的未命中结果能够重新核验。
      if (!force && token === previous) {
        this.scheduleCovers(roots);
        return counts;
      }
      const { links,masters } = await cueMap(db,roots,this.stop.signal);
      // 专辑索引只用于否决冲突或多碟错配，单首证据必须始终来自当前绑定。
      const albumDb = this.options.artistDatabase;
      let indexed = false;
      if (albumDb && existsSync(albumDb)) {
        db.prepare('ATTACH DATABASE ? AS art').run(albumDb);
        indexed = !!db.prepare("SELECT 1 FROM art.state WHERE key='source' AND json_extract(value,'$.credits') LIKE 'release-credits-%' AND json_extract(value,'$.highWater')=(SELECT max(rowid) FROM main.local_catalog_ledger)").get();
      }
      const membership = indexed ? db.prepare(`SELECT a.payload album, f.payload track,
        EXISTS(SELECT 1 FROM art.track_artists ta WHERE ta.track_id=f.id) linked FROM art.tracks f
        JOIN art.members m ON m.track_id=f.id JOIN art.albums a ON a.id=m.album_id WHERE f.id=? LIMIT 2`) : undefined;
      const page = db.prepare(selectFacts+' AND t.rowid>? ORDER BY t.rowid LIMIT 96');
      const applied = state.prepare('SELECT version FROM applied WHERE id=?');
      const remember = state.prepare('INSERT OR REPLACE INTO applied(id,version) VALUES(?,?)');
      const enqueue = state.prepare(`INSERT INTO work(id,version,seconds,priority,generation) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET generation=excluded.generation,seconds=excluded.seconds,
        priority=CASE WHEN version=excluded.version THEN priority ELSE excluded.priority END,
        checked=CASE WHEN version=excluded.version THEN checked ELSE 0 END, retry=CASE WHEN version=excluded.version THEN retry ELSE 0 END,
        trusted=CASE WHEN version=excluded.version THEN trusted ELSE 0 END,words=CASE WHEN version=excluded.version THEN words END,
        lyric=CASE WHEN version=excluded.version THEN lyric ELSE 0 END,version=excluded.version`);
      let cursor = 0;
      const pending: Patch[] = [], identities = new Map<string,string>();
      const flush = () => {
        if (!pending.length) return;
        if (mark(db) !== token || this.stop.signal.aborted) throw new Error('曲库已更新');
        const check = db.prepare(selectFacts+' AND t.id=?');
        const safe = pending.filter(p => {
          const row = check.get(p.trackId) as unknown as Fact | undefined;
          return row && !manual(row) && identity(row,roots)?.version === identities.get(p.trackId)
            && !(p.artist && (row.artist || row.title))
            && !(p.title && row.title)
            && !(p.album && row.album)
            && !(p.primaryGenre && row.genre);
        });
        if (safe.length) {
          this.options.store.applyOverlayBatch({action:'infer-missing-metadata',title:'自动识别 · 曲表和音频标签',patches:safe});
          for (const p of safe) remember.run(p.trackId,identities.get(p.trackId)!);
          counts.batches++;
        }
        pending.length = 0;identities.clear();
      };
      const generation = Date.now();
      while (!this.stop.signal.aborted) {
        // 每页已提交，等待时不持有写事务。恢复前重新核对曲库代次。
        if (this.options.busy?.()) {
          do { await sleep(400,undefined,{signal:this.stop.signal,ref:false}); } while (this.options.busy?.());
          if (mark(db) !== token) return counts;
        }
        const rows = page.all(cursor) as unknown as Fact[];
        if (!rows.length) break;
        const patches: Patch[] = [], versions = new Map<string,string>();
        state.exec('BEGIN');
        try {
          for (const row of rows) {
            cursor = row.rowid;
            const item = identity(row,roots);
            if (!item || manual(row)) continue;
            counts.inspected++;
            const { id,artist,album,title,relative,asset,root,seconds,version } = item;
            const binding = key(asset,relative,item.signature);
            const cue = links.get(binding);
            const master = masters.has(asset.id) || row.role === 'whole_disc_master' || row.role === 'sacd_iso_master';
            const known = applied.get(id)?.version === version;
            if (master || links.has(binding)) {
              if (!known && cue && !artist && !row.artist && !row.title && !row.album && !readFields(row).albumArtist) {
                const listings = membership?.all(id) ?? [];
                if (listings.length !== 1 || listings[0]!.linked) { counts.deferred++; continue; }
                const card = JSON.parse(String(listings[0]!.album));
                const track = JSON.parse(String(listings[0]!.track));
                if (card.rootId !== root.id || card.artists?.length !== 0 || track.track?.id !== id ||
                    track.asset?.id !== asset.id || track.asset?.fileRevision !== asset.fileRevision || track.metadata?.artist) {
                  counts.deferred++; continue;
                }
                patches.push({trackId:id,artist:cue.artist,...(!album && !track.metadata?.album && card.trackCount === 1 && cue.title ? { album:cue.title } : {}),
                  confidence:0.99,ruleSource:'verified-cue-and-directory-v1',...(!row.role ? {role:'whole_disc_master' as const} : {})});
                versions.set(id,version);counts.cue++;
              } else if (!artist) counts.deferred++;
              if (master) continue;
            }
            if (row.role && row.role !== 'playable_track') continue;
            const fields = readFields(row);
            if (!known && seconds >= 30 && seconds <= 900 && !row.title && !row.artist && !versions.has(id)) {
              const resolved = localTagCorrection({...item,albumArtist:normalized(fields.albumArtist)});
              if (Object.keys(resolved).length) {
                patches.push({trackId:id,...resolved,confidence:0.97,ruleSource:'verified-filename-tags-v1'});
                versions.set(id,version);counts.metadata++;
              }
            }
            if (!known && !row.genre && !versions.has(id)) {
              const embeddedGenres = [...(Array.isArray(fields.genres) ? fields.genres.map(normalized) : []),normalized(fields.genre)].filter(Boolean);
              if (!embeddedGenres.length) embeddedGenres.push(...(this.fileEvidence(item)?.genres ?? []));
              const genre = classifyTrackDualAxis({trackId:id,rootLabel:path.basename(root.folder),relativePath:relative,title,artist,album,embeddedGenres});
              if (genre && genre.primaryGenre && genre.source === 'embedded_tag' && genre.confidence >= 0.85 && embeddedGenres.length) {
                patches.push({trackId:id,primaryGenre:genre.primaryGenre,subGenres:genre.subGenres,genreConfidence:genre.confidence,
                  genreSource:genre.source,confidence:genre.confidence,ruleSource:'verified-tags-v1'});
                versions.set(id,version);counts.metadata++;
              }
            }
            if (seconds >= 65 && seconds <= 900 && !/\.(?:iso|dff|dsf)$/iu.test(relative)) {
              const weak = placeholder(artist) || placeholder(title) || fold(artist) === fold(title) || fold(artist) === fold(album);
              enqueue.run(id,version,seconds,weak ? 0 : previous ? 1 : 2,generation);
            }
          }
          pending.push(...patches);
          for (const [id,version] of versions) identities.set(id,version);
          if (pending.length >= 500) flush();
          state.exec('COMMIT');
        } catch (err) { state.exec('ROLLBACK'); throw err; }
        await sleep(6,undefined,{signal:this.stop.signal});
      }
      if (this.stop.signal.aborted || mark(db) !== token) return counts;
      flush();
      state.prepare('DELETE FROM work WHERE generation<>?').run(generation);
      if (indexed || !links.size) state.prepare("INSERT OR REPLACE INTO progress VALUES('catalog',?)").run(token);
      state.prepare("INSERT OR REPLACE INTO progress VALUES('summary',?)").run(JSON.stringify(counts));
      this.options.onProgress?.(counts);
      if (indexed || !links.size) {
        this.nextCoversAt = 0;
        this.scheduleCovers(roots);
      }
      return counts;
    } finally { state.close(); db.close(); if (counts.batches) this.options.changed(); }
  }
  async step() {
    if (this.stop.signal.aborted || this.options.busy?.() || this.activeStep) return;
    const canFingerprint = hasFpcalc();
    const canLyrics = Boolean(this.options.online && this.options.lyrics);
    if (!canFingerprint && !canLyrics) {
      this.stepDelay = 60_000;
      return;
    }
    const db = readLibrary(this.options), state = prepareState(this.stateFile);
    const work = new AbortController();
    this.activeStep = work;
    const signal = AbortSignal.any([work.signal, this.stop.signal]);
    try {
      const now = Date.now();
      const roots = activeRoots(db);
      const current = db.prepare(selectFacts+' AND t.id=?');
      const load = (id: string) => {
        const row = current.get(id) as unknown as Fact | undefined;
        if (!row || manual(row) || (row.role && row.role !== 'playable_track')) return;
        const item = identity(row,roots);
        return item ? {item,row} : undefined;
      };
      const turn = Number(state.prepare("SELECT value FROM progress WHERE name='turn'").get()?.value ?? 0);
      state.prepare("INSERT OR REPLACE INTO progress VALUES('turn',?)").run(String(turn+1));
      // 新歌优先，同时交替积累可信参考，以免未知曲把已知曲堵在队尾。
      const target = nextRecognitionTarget(state,now,turn,!canFingerprint);
      if (!target) {
        if (!canFingerprint) this.stepDelay = 15_000;
        return;
      }
      // 仍为单任务，播放抢占立即生效。保持温和节拍，避免主线程与 SMB 拥堵。
      this.stepDelay = 1500;
      const id = String(target.id), saved = load(id);
      const postpone = (delay: number) => {
        // 播放抢占不属于识别失败，不能将未完成曲目推迟十五分钟甚至一周。
        if (!signal.aborted && !this.options.busy?.()) state.prepare('UPDATE work SET retry=? WHERE id=?').run(now+delay,id);
      };
      if (!saved || saved.item.version !== target.version) { postpone(3600_000); return; }
      const {item,row} = saved;
      const same = () => {
        if (signal.aborted || this.options.busy?.()) return false;
        const fresh = load(id);
        return fresh?.item.version === item.version && fresh.row.changed === row.changed
          && hash(activeRoots(db).get(item.root.id)) === hash(item.root);
      };
      try {
        const file = await verifiedFile(item);
        if (!file || !same()) { postpone(900_000); return; }
        const raw = target.words instanceof Uint8Array ? { duration:item.seconds,values:decode(target.words) } : await fingerprint(file,signal,true);
        if (signal.aborted || this.options.busy?.()) return;
        const values = raw?.values;
        let match: Identity | undefined, external: Identity | undefined;
        const weak = target.priority === 0;
        if (values && Math.abs(raw.duration-item.seconds) <= 3 && same() && await verifiedFile(item)) {
          // 已有不同的有效曲名和艺人且无需外部复核时，correction 不会写入任何字段。
          // 仍保存声纹供未知曲目匹配，跳过无法产生修订的全量参考比对。
          if (weak || placeholder(item.title) || placeholder(item.artist)
            || item.title.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,'') === item.artist.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,'')) {
            const candidates: Reference[] = [];
            const rows = state.prepare(`SELECT id,words,version FROM work WHERE trusted=1 AND seconds BETWEEN ? AND ? AND id<>? LIMIT 4097`)
              .all(item.seconds-3,item.seconds+3,id);
            // 候选过多时禁止截断后假装只有一个匹配。
            let visited = 0;
            if (rows.length <= 4096) for (const ref of rows) {
              if (++visited % 32 === 0) {
                await sleep(2,undefined,{signal});
                if (this.options.busy?.()) return;
              }
              const other = load(String(ref.id))?.item;
              if (!other || ref.version !== other.version || !(ref.words instanceof Uint8Array)) continue;
              candidates.push({...other,duration:other.seconds,values:decode(ref.words)});
            }
            match = localMatch({duration:raw.duration,values},candidates);
            if (weak && this.options.online && process.env.ACOUSTID_API_KEY && Date.now() > this.cooling && same()) {
              const wait = this.nextLookupAt - Date.now();
              if (wait > 0) await sleep(wait,undefined,{signal});
              if (!same()) return;
              const encoded = await fingerprint(file,signal,false);
              if (encoded?.encoded && await verifiedFile(item) && same()) {
                this.nextLookupAt = Date.now()+2500;
                try { external = await lookupPrint(encoded.encoded,encoded.duration,process.env.ACOUSTID_API_KEY,signal); }
                catch { if (signal.aborted) return; this.cooling = Date.now()+900_000; }
              }
            }
            const winner = match ?? external;
            if (winner && (!external || !match || (fold(match.artist) === fold(external.artist) && fold(match.title) === fold(external.title)))) {
              const patch = correction(item,winner,match && external);
              if (Object.keys(patch).length && !row.artist && !row.title && same() && state.prepare('SELECT version FROM applied WHERE id=?').get(id)?.version !== item.version) {
                this.options.store.applyOverlayBatch({action:'infer-missing-metadata',title:'自动识别 · 录音指纹',
                  patches:[{trackId:id,...patch,confidence:0.98,ruleSource:external ? 'acoustid-recording-v1' : 'local-chromaprint-v1'}]});
                state.prepare('INSERT OR REPLACE INTO applied VALUES(?,?)').run(id,item.version);
                this.options.changed();
              }
            }
          }
          if (signal.aborted || this.options.busy?.()) return;
          const fields = readFields(row);
          const trusted = !weak && credible(item.artist) && credible(item.title) && !row.artist && !row.title
            && (fold(fields.albumArtist) === fold(item.artist) || item.relative.split('/').slice(0,-1).some(part => fold(part) === fold(item.artist)));
          state.prepare('UPDATE work SET words=?,trusted=? WHERE id=?').run(Buffer.from(values.buffer,values.byteOffset,values.byteLength),Number(trusted),id);
        }
        const lyricState = Number(target.lyric ?? LYRIC_PENDING);
        const lyricsResolver = this.options.lyrics;
        if (canLyrics && lyricsResolver && lyricState !== LYRIC_DONE) {
          const eligibleForLyrics = !weak && credible(item.title) && credible(item.artist) && same()
            && lyricsEvidence(false, this.fileEvidence(item)?.embeddedLyrics === true, !!this.options.store.getLyricsOverride(id)) === 'missing'
            && !/纯音乐|instrumental|伴奏|karaoke|交响|协奏|奏鸣|classical/iu.test([item.album,item.title,row.genre].join(' '));
          if (eligibleForLyrics) {
            const hasLocal = async () => {
              const stem = fold(path.parse(file).name);
              return (await fs.readdir(path.dirname(file))).some(name => fold(name) === stem+'.lrc');
            };
            if (!await hasLocal()) {
              const release = this.options.lyricsTasks?.claim(id);
              if (this.options.lyricsTasks && !release) { postpone(60_000); return; }
              try {
                if (this.options.store.getLyricsOverride(id)) {
                  state.prepare(`UPDATE work SET lyric=${LYRIC_DONE} WHERE id=?`).run(id);
                } else {
                  const wait = this.nextLyricsAt - Date.now();
                  if (wait > 0) await sleep(wait,undefined,{signal});
                  if (!same()) { postpone(900_000); return; }
                  if (this.options.store.getLyricsOverride(id)) {
                    state.prepare(`UPDATE work SET lyric=${LYRIC_DONE} WHERE id=?`).run(id);
                  } else {
                    this.nextLyricsAt = Date.now()+2500;
                    const found = await lyricsResolver.findBestSyncedLyrics({ signal,title:item.title,artist:item.artist,
                      ...(credible(item.album) ? {album:item.album} : {}),durationMs:Math.round(item.seconds*1000) },true);
                    if (!same()) { postpone(900_000); return; }
                    if (!found) {
                      state.prepare(`UPDATE work SET lyric=${LYRIC_MISS_RETRYABLE} WHERE id=?`).run(id);
                      postpone(7*24*3600_000);
                      return;
                    }
                    if (!await verifiedFile(item) || !same()) { postpone(900_000); return; }
                    if (!await hasLocal() && !signal.aborted && !this.options.busy?.() && same() && !this.options.store.getLyricsOverride(id)) {
                      this.options.store.upsertLyricsOverride({trackId:id,lrcText:found.lrcText,sourceLabel:found.sourceLabel,updatedAt:Date.now()});
                      if (this.options.privateLyricsSaved) this.options.privateLyricsSaved(id);
                      else this.options.changed();
                    }
                  }
                }
              } finally { release?.(); }
            }
            if (signal.aborted || this.options.busy?.()) return;
            state.prepare(`UPDATE work SET lyric=${LYRIC_DONE} WHERE id=?`).run(id);
          } else if (!weak || !canFingerprint) {
            if (signal.aborted || this.options.busy?.()) return;
            state.prepare(`UPDATE work SET lyric=${LYRIC_DONE} WHERE id=?`).run(id);
          }
        }
        if (signal.aborted || this.options.busy?.()) return;
        if (!values || (weak && !match && !external)) postpone(values ? 24*3600_000 : 7*24*3600_000);
        else state.prepare('UPDATE work SET checked=1 WHERE id=?').run(id);
      } catch { this.stepDelay = 2500; if (!signal.aborted) postpone(3600_000); }
    } finally { delete this.activeStep; state.close(); db.close(); }
  }
}
function decode(bytes: Uint8Array) { return new Uint32Array(Uint8Array.from(bytes).buffer); }
