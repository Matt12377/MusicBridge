import { commitLocalFacts, rollbackLocalFacts } from '../stream/local-source-fence.js';
import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { SourceSelection, SourceJob, SourceFailure, SourceAction, SourceConfirmation } from '@music-bridge/contracts';
import type { RootCapability, FileEvidence } from './source-files.js';
import { createSourceRemountProof } from './source-remount-proof.js';

const rootStatements = new WeakMap<DatabaseSync, ReturnType<DatabaseSync['prepare']>>();
/** 仅在原 Owner 的同步 guarded read 内读取同连接 Source 事实；不缓存授权或路径。 */
export function readSourceRootForDatabase(db: DatabaseSync, id: string, conflict: (message: string) => never): RootCapability {
  let statement = rootStatements.get(db);
  if (!statement) { statement = db.prepare('SELECT data FROM source_roots WHERE id=?'); rootStatements.set(db, statement); }
  const row = statement.get(id);
  return (row ? JSON.parse(String(row.data)) as RootCapability : undefined) ?? conflict('源目录不存在。');
}

export const sourceEvidenceMigration = `
CREATE TABLE source_roots (id TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT;
CREATE TABLE source_bindings (id TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT;
CREATE TABLE draft_source_links (draft_id TEXT NOT NULL REFERENCES master_drafts(id),track_id TEXT NOT NULL,binding_id TEXT NOT NULL REFERENCES source_bindings(id),PRIMARY KEY(draft_id,track_id)) STRICT;
CREATE TABLE source_jobs (id TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT;
CREATE TABLE source_ledger (command_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;
CREATE TRIGGER source_ledger_no_update BEFORE UPDATE ON source_ledger BEGIN SELECT RAISE(ABORT,'immutable ledger'); END;
CREATE TRIGGER source_ledger_no_delete BEFORE DELETE ON source_ledger BEGIN SELECT RAISE(ABORT,'immutable ledger'); END;
PRAGMA user_version=6;
`;
export interface StoredBinding { id: string; rootId: string; relative: string; acquisition: SourceSelection['acquisition']; evidence: FileEvidence; userConfirmed: boolean; invalidated: boolean }
/** 只由 Core 扫描器提供，不接受 Renderer 自报的文件/根身份。 */
export interface CandidateFileConstraint { fileSignature: string; directoryIds: readonly string[]; rootDev: string; rootIno: string }
export interface StoredJob { public: SourceJob; selection: SourceSelection; relative: string; previousBindingId: string | null; recheck: boolean; candidateConstraint?: CandidateFileConstraint }
export interface SourceRemountReauthorization { commandId: string; captured: RootCapability; current: RootCapability; evidenceSha256: string; mountSourceSha256?: string }
interface Access { read<T>(fn: (db: DatabaseSync) => T): T; conflict(message: string): never; beforeCommit?: (action: string) => void; beforeLocalFactsCommit?: () => void; beforeRemountMutation?: () => void; onLocalFactsFatal?: () => void; captureRemountOriginWrite?: (db: DatabaseSync) => { approve(expectedChanges: number): void; publish(): void } }
export const sourceFingerprint = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function createSourceStore({ read, conflict, beforeCommit, beforeLocalFactsCommit, beforeRemountMutation, onLocalFactsFatal, captureRemountOriginWrite }: Access) {
  const get = <T>(db: DatabaseSync, table: string, id: string): T | undefined => { const row = db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id); return row ? JSON.parse(String(row.data)) as T : undefined; };
  const all = <T>(db: DatabaseSync, table: string): T[] => db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(r => JSON.parse(String(r.data)) as T);
  const put = (db: DatabaseSync, table: string, id: string, data: unknown): void => { db.prepare(`INSERT INTO ${table} VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(id, JSON.stringify(data)); };
  const root = (db: DatabaseSync, id: string): RootCapability => readSourceRootForDatabase(db, id, conflict);
  const binding = (db: DatabaseSync, id: string): StoredBinding => get<StoredBinding>(db, 'source_bindings', id) ?? conflict('源绑定不存在。');
  const linked = (db: DatabaseSync, draftId: string, trackId: string): string | null => { const row = db.prepare('SELECT binding_id FROM draft_source_links WHERE draft_id=? AND track_id=?').get(draftId, trackId); return row ? String(row.binding_id) : null; };
  function assertTrack(db: DatabaseSync, draftId: string, trackId: string): void {
    const draft = get<{ tracks: { id: string }[] }>(db, 'master_drafts', draftId);
    if (!draft?.tracks.some(t => t.id === trackId)) conflict('草稿曲目已改变，请刷新。');
  }
  function transaction<T>(action: string, fn: (db: DatabaseSync) => T): T {
    return read(db => { db.exec('BEGIN IMMEDIATE'); try { const result = fn(db); beforeCommit?.(action); if (action === 'revoke-source-root' || action === 'reauthorize-source-remount') beforeLocalFactsCommit?.(); commitLocalFacts(db,onLocalFactsFatal); return result; } catch (error) { rollbackLocalFacts(db,error,onLocalFactsFatal); } });
  }
  function cached(db: DatabaseSync, commandId: string, fingerprint: string): string | undefined {
    const row = db.prepare('SELECT fingerprint,result FROM source_ledger WHERE command_id=?').get(commandId);
    if (!row) return undefined;
    if (row.fingerprint !== fingerprint) return conflict('同一操作编号不能用于不同源操作。');
    return String(row.result);
  }
  function receipt(db: DatabaseSync, id: string, fingerprint: string, result: string): void { db.prepare('INSERT INTO source_ledger VALUES (?,?,?,?)').run(id, fingerprint, result, new Date().toISOString()); }
  function reauthorizeRemounts(entries: readonly SourceRemountReauthorization[]): RootCapability[] {
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 100
      || new Set(entries.map(item => item.commandId)).size !== entries.length || new Set(entries.map(item => item.captured.id)).size !== entries.length) return conflict('共享盘恢复批次必须是有界且不重复的原根集合。');
    const prepared = entries.map(({ commandId, captured, current, evidenceSha256, mountSourceSha256 }) => {
      const next = { ...current, readonlyRemountProof: createSourceRemountProof(captured, current, evidenceSha256, mountSourceSha256) };
      return { commandId, captured, next, fingerprint: sourceFingerprint(['reauthorize-remount', captured, next]) };
    });
    return read(db => {
      const originWrite = captureRemountOriginWrite?.(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        beforeRemountMutation?.();
        let written = 0;
        const result = prepared.map(({ commandId, captured, next, fingerprint }) => {
          const prior = cached(db, commandId, fingerprint), stored = root(db, captured.id);
          if (prior !== undefined) {
            if (prior !== captured.id || sourceFingerprint(stored) !== sourceFingerprint(next)) return conflict('共享盘重新授权后的目录事实已改变。');
            return stored;
          }
          if (sourceFingerprint(stored) !== sourceFingerprint(captured) || !stored.authorized) return conflict('共享盘原授权已改变，请重新核对。');
          put(db, 'source_roots', next.id, next);
          // 原账本的 result 仍是根 ID；完整前后事实和证据摘要进入不可变 fingerprint。
          receipt(db, commandId, fingerprint, captured.id);
          written++;
          return next;
        });
        beforeCommit?.('reauthorize-source-remount');
        beforeLocalFactsCommit?.();
        originWrite?.approve(written * 2);
        commitLocalFacts(db, onLocalFactsFatal);
        originWrite?.publish();
        return result;
      } catch (error) {
        rollbackLocalFacts(db, error, onLocalFactsFatal);
      }
    });
  }
  return {
    roots: (): RootCapability[] => read(db => all(db, 'source_roots')),
    root: (id: string): RootCapability => read(db => root(db, id)),
    rootReceipt(commandId: string): RootCapability | undefined { return read(db => { const row = db.prepare('SELECT result FROM source_ledger WHERE command_id=? AND fingerprint=?').get(commandId, sourceFingerprint(['authorize', commandId])); return row ? root(db, String(row.result)) : undefined; }); },
    authorize(commandId: string, capability: Omit<RootCapability, 'id'>): RootCapability {
      return transaction('authorize-source-root', db => {
        const fingerprint = sourceFingerprint(['authorize', commandId]), prior = cached(db, commandId, fingerprint); if (prior) return root(db, prior);
        if (all(db, 'source_roots').length >= 100) return conflict('最多保存 100 个源目录授权。');
        const result = { ...capability, id: randomUUID() }; put(db, 'source_roots', result.id, result); receipt(db, commandId, fingerprint, result.id); return result;
      });
    },
    /** 仅供原 Owner 的显式重新授权；调用方先捕获真实共享盘身份并留存证据，不接受 Renderer 自报。 */
    privateReauthorizeRemount(commandId: string, captured: RootCapability, current: RootCapability, evidenceSha256: string, mountSourceSha256?: string): RootCapability {
      return reauthorizeRemounts([{ commandId, captured, current, evidenceSha256, ...(mountSourceSha256 === undefined ? {} : { mountSourceSha256 }) }])[0]!;
    },
    privateReauthorizeRemounts: reauthorizeRemounts,
    revoke(request: SourceAction): RootCapability {
      return transaction('revoke-source-root', db => {
        const fingerprint = sourceFingerprint(['revoke', request.id]), prior = cached(db, request.commandId, fingerprint); if (prior) return root(db, prior);
        const result = { ...root(db, request.id), authorized: false }; put(db, 'source_roots', result.id, result); receipt(db, request.commandId, fingerprint, result.id); return result;
      });
    },
    binding: (id: string): StoredBinding => read(db => binding(db, id)),
    linked: (draftId: string, trackId: string): StoredBinding | undefined => read(db => { const id = linked(db, draftId, trackId); return id ? binding(db, id) : undefined; }),
    job: (id: string): StoredJob | undefined => read(db => get(db, 'source_jobs', id)),
    jobs: (draftId: string, trackId: string): SourceJob[] => read(db => db.prepare("SELECT data FROM source_jobs WHERE json_extract(data,'$.public.draftId')=? AND json_extract(data,'$.public.trackId')=? ORDER BY rowid DESC LIMIT 20").all(draftId, trackId).map(r => (JSON.parse(String(r.data)) as StoredJob).public)),
    start(selection: SourceSelection, relative: string, recheck: boolean, candidateConstraint?: CandidateFileConstraint): StoredJob {
      return transaction('start-source-probe', db => {
        const prior = get<StoredJob>(db, 'source_jobs', selection.commandId);
        if (prior) { if (sourceFingerprint(prior.selection) !== sourceFingerprint(selection) || prior.recheck !== recheck) return conflict('校验操作编号已被另一请求使用。'); return prior; }
        const fingerprint = sourceFingerprint(['probe', selection, recheck]); cached(db, selection.commandId, fingerprint);
        assertTrack(db, selection.draftId, selection.trackId);
        if (selection.candidate) {
          const row = db.prepare('SELECT revision FROM master_drafts WHERE id=?').get(selection.draftId);
          if (!row || Number(row.revision) !== selection.candidate.expectedDraftRevision || !candidateConstraint) return conflict('候选对应的草稿或扫描证据已失效，请重新扫描。');
        } else if (candidateConstraint) return conflict('普通源选择不能携带候选扫描约束。');
        if (!root(db, selection.rootId).authorized) return conflict('源目录授权已撤销。');
        const previousBindingId = linked(db, selection.draftId, selection.trackId);
        if (selection.relocateBindingId && selection.relocateBindingId !== previousBindingId) return conflict('只能重新定位当前曲目的源绑定。');
        const result: StoredJob = { selection, relative, previousBindingId, recheck, ...(candidateConstraint ? { candidateConstraint } : {}), public: { id: selection.commandId, draftId: selection.draftId, trackId: selection.trackId, rootId: selection.rootId, state: 'running' } };
        put(db, 'source_jobs', selection.commandId, result); receipt(db, selection.commandId, fingerprint, selection.commandId); return result;
      });
    },
    finish(id: string, evidence: FileEvidence): SourceJob {
      return transaction('complete-source-probe', db => {
        const job = get<StoredJob>(db, 'source_jobs', id) ?? conflict('校验任务不存在。');
        if (job.public.state !== 'running') return job.public;
        let failure: SourceFailure | undefined;
        const draft = get<{ tracks: { id: string }[] }>(db, 'master_drafts', job.selection.draftId);
        const draftRevision = job.selection.candidate ? Number(db.prepare('SELECT revision FROM master_drafts WHERE id=?').get(job.selection.draftId)?.revision) : undefined;
        if (!root(db, job.selection.rootId).authorized) failure = 'REVOKED';
        else if (!draft?.tracks.some(t => t.id === job.selection.trackId) || linked(db, job.selection.draftId, job.selection.trackId) !== job.previousBindingId) failure = 'DRAFT_CHANGED';
        else if (job.selection.candidate && draftRevision !== job.selection.candidate.expectedDraftRevision) failure = 'DRAFT_CHANGED';
        else if (job.selection.candidate && (!job.candidateConstraint || evidence.signature !== job.candidateConstraint.fileSignature
          || root(db, job.selection.rootId).dev !== job.candidateConstraint.rootDev || root(db, job.selection.rootId).ino !== job.candidateConstraint.rootIno)) failure = 'CANDIDATE_CHANGED';
        const prior = job.previousBindingId ? binding(db, job.previousBindingId) : undefined;
        if (!failure && job.selection.relocateBindingId && prior?.evidence.sha256 !== evidence.sha256) failure = job.recheck ? 'CONTENT_CHANGED' : 'HASH_MISMATCH';
        if (failure) {
          if (job.recheck && prior && failure === 'CONTENT_CHANGED') put(db, 'source_bindings', prior.id, { ...prior, invalidated: true, userConfirmed: false });
          job.public = { ...job.public, state: 'failed', failure };
        } else {
          const keepIdentity = !!job.selection.relocateBindingId && !!prior;
          const result: StoredBinding = { id: keepIdentity ? prior!.id : randomUUID(), rootId: job.selection.rootId, relative: job.relative, acquisition: keepIdentity ? prior!.acquisition : job.selection.acquisition, evidence, userConfirmed: keepIdentity && prior!.userConfirmed, invalidated: false };
          put(db, 'source_bindings', result.id, result);
          db.prepare('INSERT INTO draft_source_links VALUES (?,?,?) ON CONFLICT(draft_id,track_id) DO UPDATE SET binding_id=excluded.binding_id').run(job.selection.draftId, job.selection.trackId, result.id);
          job.public = { ...job.public, state: 'completed', bindingId: result.id };
          // 内容证据与定位历史只追加，定位改变不抹掉旧证据。
          receipt(db, randomUUID(), sourceFingerprint(['binding-snapshot', result]), JSON.stringify(result));
        }
        put(db, 'source_jobs', id, job); return job.public;
      });
    },
    fail(id: string, failure: SourceFailure): SourceJob {
      return transaction('fail-source-probe', db => { const job = get<StoredJob>(db, 'source_jobs', id) ?? conflict('校验任务不存在。'); if (job.public.state === 'running') { job.public = { ...job.public, state: failure === 'CANCELLED' ? 'cancelled' : 'failed', failure }; put(db, 'source_jobs', id, job); } return job.public; });
    },
    cancel(request: SourceAction): SourceJob {
      return transaction('cancel-source-probe', db => {
        const fingerprint = sourceFingerprint(['cancel', request.id]), prior = cached(db, request.commandId, fingerprint);
        const job = get<StoredJob>(db, 'source_jobs', request.id) ?? conflict('校验任务不存在。');
        if (!prior) { if (job.public.state === 'running') { job.public = { ...job.public, state: 'cancelled', failure: 'CANCELLED' }; put(db, 'source_jobs', request.id, job); } receipt(db, request.commandId, fingerprint, request.id); }
        return job.public;
      });
    },
    confirm(request: SourceConfirmation): StoredBinding {
      return transaction('confirm-source-mapping', db => {
        const fingerprint = sourceFingerprint(['confirm', request.id, request.draftId, request.trackId]), prior = cached(db, request.commandId, fingerprint);
        if (prior) return binding(db, prior);
        assertTrack(db, request.draftId, request.trackId);
        if (linked(db, request.draftId, request.trackId) !== request.id) return conflict('源绑定已改变，请重新核对。');
        const result = binding(db, request.id); if (!root(db, result.rootId).authorized || result.invalidated) return conflict('源文件验证已失效。');
        result.userConfirmed = true; put(db, 'source_bindings', result.id, result); receipt(db, request.commandId, fingerprint, result.id); return result;
      });
    },
    recover(): void { transaction('interrupt-source-jobs', db => { for (const job of all<StoredJob>(db, 'source_jobs')) if (job.public.state === 'running') { job.public = { ...job.public, state: 'interrupted' }; put(db, 'source_jobs', job.public.id, job); } }); },
  };
}
export type SourceStore = ReturnType<typeof createSourceStore>;
