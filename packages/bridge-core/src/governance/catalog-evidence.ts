import { isPrimaryGenreCode, type PrimaryGenreCode } from '@music-bridge/contracts';
import type { TrackGovernanceOverlayRecord } from './store.js';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

interface CachedBindings {
  ino: number;
  maxRowid: number;
  tailLen: number;
  bindings: Map<string, boolean>;
}
const bindingsCache = new Map<string, CachedBindings>();

// 同一个目录可以有已停用的旧绑定。只读取最后一次绑定，不据目录名称删除或拼接发行。
export function libraryBindings(db: DatabaseSync): Map<string, boolean> {
  const bindings = new Map<string,boolean>();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_catalog_ledger'").get()) return bindings;
  let cacheKey = '';
  let ino = 0;
  let maxRowid = 0;
  let tailLen = 0;
  try {
    const dbList = db.prepare('PRAGMA database_list').all() as Array<{ name?: unknown; file?: unknown }>;
    const mainFile = dbList.find(entry => entry.name === 'main')?.file;
    if (typeof mainFile === 'string' && mainFile.length > 0) {
      const tail = db.prepare('SELECT rowid, length(request) AS len FROM local_catalog_ledger ORDER BY rowid DESC LIMIT 1').get() as
        | { rowid?: unknown; len?: unknown }
        | undefined;
      maxRowid = Number(tail?.rowid ?? 0);
      tailLen = Number(tail?.len ?? 0);
      ino = statSync(mainFile).ino;
      cacheKey = mainFile;
      const hit = bindingsCache.get(cacheKey);
      if (hit && hit.ino === ino && hit.maxRowid === maxRowid && hit.tailLen === tailLen) {
        return new Map(hit.bindings);
      }
    }
  } catch {
    cacheKey = '';
  }
  for (const row of db.prepare("SELECT request FROM local_catalog_ledger WHERE operation='local-library-management-v1' ORDER BY rowid").iterate()) {
    const entry = JSON.parse(String(row.request));
    if (entry.kind !== 'chunk' || entry.recordKind !== 'binding') continue;
    const value = JSON.parse(Buffer.from(entry.payload,'base64').toString());
    bindings.set(entry.key, value.active === true);
  }
  if (cacheKey) {
    if (bindingsCache.size >= 8) {
      const oldest = bindingsCache.keys().next().value;
      if (oldest !== undefined) bindingsCache.delete(oldest);
    }
    bindingsCache.set(cacheKey, { ino, maxRowid, tailLen, bindings: new Map(bindings) });
  }
  return bindings;
}

// 批量计算只产生风格旁证，不携带任何可写回的媒体、封面或曲目元数据。
export interface VerifiedStyle {
  root: string;
  relative: string;
  observation: number;
  identity: string;
  primaryGenre: PrimaryGenreCode;
  source: 'clap_coreml' | 'album_evidence';
  confidence: number;
}
export function matchingStyle(style: VerifiedStyle | undefined, ov?: TrackGovernanceOverlayRecord) {
  if (!style || ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') return;
  const identity = JSON.stringify([ov?.title,ov?.artist,ov?.canonicalArtist,ov?.album,ov?.year,ov?.editionLabel]);
  return identity === style.identity ? style : undefined;
}

export type FileEvidence = { style?: VerifiedStyle; asset: string; revision: string; genres: string[]; embeddedLyrics: boolean; embeddedArt: boolean };
export function loadFileEvidence(storePath: string, ids?: ReadonlySet<string>): Map<string,FileEvidence> {
  const steps=readEvidencePages(storePath,ids);
  for (;;) {
    const step=steps.next();
    if (step.done) return step.value;
  }
}
export function* readEvidencePages(storePath: string, ids?: ReadonlySet<string>): Generator<void,Map<string,FileEvidence>> {
  const out = new Map<string,FileEvidence>();
  if (!storePath || storePath === ':memory:') return out;
  const file = path.join(path.dirname(storePath),'library-genre-evidence.v2.sqlite');
  if (!existsSync(file)) return out;
  // 离线补读缓存只作旧观察的旁证。新扫描直接使用该文件当前的原标签。
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file,{readOnly:true});
    db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF');
    const params = ids ? [JSON.stringify([...ids])] : [];
    const filter = ids ? 'track IN (SELECT value FROM json_each(?))' : '1';
    for (const row of db.prepare("SELECT track,asset,revision,genres,has_lyrics,has_art FROM genre_evidence WHERE length(genres)<=8192 AND "+filter).iterate(...params)) {
      const genres: unknown = JSON.parse(String(row.genres));
      if (!Array.isArray(genres) || genres.length>64 || genres.some(s=>typeof s!=='string'||s.length>512||/[\x00-\x1f]|:\/\//u.test(s))) continue;
      out.set(String(row.track),{asset:String(row.asset),revision:String(row.revision),genres,
        embeddedLyrics:row.has_lyrics===1,embeddedArt:row.has_art===1});
      if (out.size % 512 === 0) yield;
    }
    // 7.1.21 及更早的缓存没有此表，仍可照常读取。附表异常时保留已核实的内嵌资料。
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='style_support_v1'").get()) {
      try {
        let count = 0;
        for (const row of db.prepare('SELECT * FROM style_support_v1 WHERE '+filter).iterate(...params)) {
          const file = out.get(String(row.track));
          if (!file || file.asset !== row.asset || file.revision !== row.revision ||
              !isPrimaryGenreCode(row.genre) || (row.source !== 'album_evidence' && row.source !== 'clap_coreml') ||
              typeof row.confidence !== 'number' || row.confidence < 0.7 || row.confidence > 0.89 ||
              typeof row.observation !== 'number' || row.observation < 1 ||
              typeof row.identity !== 'string' || row.identity.length>4096 ||
              typeof row.relative !== 'string' || typeof row.root !== 'string') continue;
          file.style = {root:row.root,relative:row.relative,observation:row.observation,identity:row.identity,
            primaryGenre:row.genre,source:row.source,confidence:row.confidence};
          if (++count % 512 === 0) yield;
        }
      } catch { for (const file of out.values()) delete file.style; }
    }
    // 只取已校准的预测。验证原件、向量及留出统计属于同一代，旧库缺表时仍可浏览。
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acoustic_decisions_v1'").get()) {
      const pending = new Map<string, VerifiedStyle>();
      try {
        const candidates = db.prepare(
          "SELECT d.*, v.vector, h.tested, h.agree FROM acoustic_decisions_v1 d " +
          "JOIN acoustic_vectors_v1 v ON v.track=d.track AND v.asset=d.asset AND v.revision=d.revision " +
          "AND v.generation=d.generation AND v.purpose='target' AND length(v.vector)=1024 " +
          "JOIN acoustic_validation_v1 h ON h.generation=d.generation AND h.genre=d.genre" + (ids ? " WHERE d."+filter : "")
        );
        let processed = 0;
        for (const r of candidates.iterate(...params)) {
          if (++processed % 256 === 0) yield;
          const track = String(r.track);
          const file = out.get(track);
          if (!file || file.style || file.asset!==r.asset || file.revision!==r.revision ||
              !isPrimaryGenreCode(r.genre) || typeof r.generation!=='string' || !r.generation ||
              typeof r.tested!=='number' || !Number.isSafeInteger(r.tested) || r.tested<50 ||
              typeof r.agree!=='number' || !Number.isSafeInteger(r.agree) || r.agree>r.tested ||
              r.agree/r.tested < (r.genre==='pop' ? 0.975 : 0.94) ||
              typeof r.confidence!=='number' || !(r.confidence>=0.70 && r.confidence<=0.84) ||
              typeof r.relative!=='string' || typeof r.root!=='string' || typeof r.identity!=='string' ||
              typeof r.observation!=='number' || !Number.isSafeInteger(r.observation) || r.observation<1 ||
              !(r.vector instanceof Uint8Array) || createHash('sha256').update(r.vector).digest('hex')!==r.digest) continue;
          pending.set(track,{root:r.root,relative:r.relative,observation:r.observation,identity:r.identity,
            primaryGenre:r.genre,source:'clap_coreml',confidence:r.confidence});
        }
        for (const [id,style] of pending) out.get(id)!.style=style;
      } catch { /* 损坏的附表不能使曲库不可用，也不能发布部分判断。 */ }
    }
  } catch { out.clear(); } finally { db?.close(); }
  return out;
}

export function evidenceFor(evidence: ReadonlyMap<string,FileEvidence>, track:string, asset:string, revision:unknown) {
  const hit=evidence.get(track);
  return hit && hit.asset===asset && hit.revision===revision ? hit : undefined;
}

export interface FileEvidencePointReader {
  get(trackId: string): FileEvidence | undefined;
  close(): void;
}

/**
 * 按主键点查单条曲目文件证据（O(log N)），避免每日推荐刷新全表扫描 15 万行阻塞 Core 事件循环。
 */
export function openFileEvidencePointReader(storePath: string): FileEvidencePointReader {
  if (!storePath || storePath === ':memory:') {
    return { get: () => undefined, close: () => {} };
  }
  const file = path.join(path.dirname(storePath), 'library-genre-evidence.v2.sqlite');
  if (!existsSync(file)) {
    return { get: () => undefined, close: () => {} };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=1000;');
    const hasStyleSupport = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='style_support_v1'").get(),
    );
    const hasAcousticDecisions = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='acoustic_decisions_v1'").get(),
    );
    const genreStmt = db.prepare(
      'SELECT track,asset,revision,genres,has_lyrics,has_art FROM genre_evidence WHERE track = ? AND length(genres) <= 8192',
    );
    const styleStmt = hasStyleSupport
      ? db.prepare('SELECT * FROM style_support_v1 WHERE track = ?')
      : null;
    const acousticStmt = hasAcousticDecisions
      ? db.prepare(
          "SELECT d.*, v.vector, h.tested, h.agree FROM acoustic_decisions_v1 d " +
          "JOIN acoustic_vectors_v1 v ON v.track=d.track AND v.asset=d.asset AND v.revision=d.revision " +
          "AND v.generation=d.generation AND v.purpose='target' AND length(v.vector)=1024 " +
          "JOIN acoustic_validation_v1 h ON h.generation=d.generation AND h.genre=d.genre WHERE d.track = ?",
        )
      : null;
    let closed = false;
    return {
      get(trackId: string): FileEvidence | undefined {
        if (closed || !trackId) return undefined;
        try {
          const row = genreStmt.get(trackId) as Record<string, unknown> | undefined;
          if (!row) return undefined;
          const genres: unknown = JSON.parse(String(row.genres));
          if (!Array.isArray(genres) || genres.length > 64 || genres.some(s => typeof s !== 'string' || s.length > 512 || /[\x00-\x1f]|:\/\//u.test(s))) {
            return undefined;
          }
          const result: FileEvidence = {
            asset: String(row.asset),
            revision: String(row.revision),
            genres,
            embeddedLyrics: row.has_lyrics === 1,
            embeddedArt: row.has_art === 1,
          };
          if (styleStmt) {
            try {
              const s = styleStmt.get(trackId) as Record<string, unknown> | undefined;
              if (
                s && result.asset === s.asset && result.revision === s.revision &&
                isPrimaryGenreCode(s.genre) && (s.source === 'album_evidence' || s.source === 'clap_coreml') &&
                typeof s.confidence === 'number' && s.confidence >= 0.7 && s.confidence <= 0.89 &&
                typeof s.observation === 'number' && s.observation >= 1 &&
                typeof s.identity === 'string' && s.identity.length <= 4096 &&
                typeof s.relative === 'string' && typeof s.root === 'string'
              ) {
                result.style = {
                  root: s.root,
                  relative: s.relative,
                  observation: s.observation,
                  identity: s.identity,
                  primaryGenre: s.genre,
                  source: s.source,
                  confidence: s.confidence,
                };
              }
            } catch { /* ignore style_support_v1 corruption */ }
          }
          if (!result.style && acousticStmt) {
            try {
              const r = acousticStmt.get(trackId) as Record<string, unknown> | undefined;
              if (
                r && result.asset === r.asset && result.revision === r.revision &&
                isPrimaryGenreCode(r.genre) && typeof r.generation === 'string' && r.generation &&
                typeof r.tested === 'number' && Number.isSafeInteger(r.tested) && r.tested >= 50 &&
                typeof r.agree === 'number' && Number.isSafeInteger(r.agree) && r.agree <= r.tested &&
                r.agree / r.tested >= (r.genre === 'pop' ? 0.975 : 0.94) &&
                typeof r.confidence === 'number' && r.confidence >= 0.70 && r.confidence <= 0.84 &&
                typeof r.relative === 'string' && typeof r.root === 'string' && typeof r.identity === 'string' &&
                typeof r.observation === 'number' && Number.isSafeInteger(r.observation) && r.observation >= 1 &&
                r.vector instanceof Uint8Array && createHash('sha256').update(r.vector).digest('hex') === r.digest
              ) {
                result.style = {
                  root: r.root,
                  relative: r.relative,
                  observation: r.observation,
                  identity: r.identity,
                  primaryGenre: r.genre,
                  source: 'clap_coreml',
                  confidence: r.confidence,
                };
              }
            } catch { /* ignore acoustic_decisions_v1 corruption */ }
          }
          return result;
        } catch {
          return undefined;
        }
      },
      close(): void {
        if (closed) return;
        closed = true;
        try { db?.close(); } catch { /* ignore */ }
      },
    };
  } catch {
    try { db?.close(); } catch { /* ignore */ }
    return { get: () => undefined, close: () => {} };
  }
}
