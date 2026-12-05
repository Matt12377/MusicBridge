import type { DatabaseSync } from 'node:sqlite';
import type * as dto from '@music-bridge/contracts';
import type { RelinkLibraryRoot } from './local-catalog-store.js';
import type { LocalLyricsRootProjection } from './local-library-workbench/owner-journal.js';
import type { LocalLibraryManagementProjection } from './local-library-workbench/owner-journal.js';
import type { LocalLyricsPhysicalRecord } from '../library/lyrics-source-format.js';
import type { LocalLyricsPhysicalProjection, LocalLyricsPhysicalPublication } from './local-library-workbench/owner-journal.js';
import type { LocalWorkbenchMBOnlyProjection } from './local-library-workbench/owner-journal.js';
import type { LocalCueOwnerProjection, LocalScanSettingsOwnerProjection } from './local-library-workbench/owner-journal.js';
import type { LocalWorkbenchJournalProjection, LocalLyricsJournalProjection } from './local-library-workbench/owner-journal.js';
import type { SourceWritesProjection } from './local-source-writes-journal.js';
import type { RelocationProjection } from './local-relocation-journal.js';

export class LocalCatalogBudgetError extends Error {
  constructor(readonly domain: string, readonly actual: number, readonly limit: number) {
    super(`本地目录资源预算超限：${domain}为${actual}，预算${limit}；现有数据保留，需要明确扩容方案。`);
    this.name = 'LocalCatalogBudgetError';
  }
}

interface IntegrityPoint { changes: number; version: number; schema: number; userVersion: number; foreignKeys: number }
export const catalogIntegrityProofs = new WeakMap<DatabaseSync, IntegrityPoint>();
export function readCatalogIntegrityPoint(db: DatabaseSync): IntegrityPoint | undefined {
  if (!db.isTransaction) return undefined;
  const row = db.prepare('SELECT total_changes() changes,(SELECT data_version FROM pragma_data_version) version,(SELECT schema_version FROM pragma_schema_version) schema,(SELECT user_version FROM pragma_user_version) userVersion,(SELECT foreign_keys FROM pragma_foreign_keys) foreignKeys').get();
  if (!row) return undefined;
  const point: IntegrityPoint = { changes: Number(row.changes), version: Number(row.version), schema: Number(row.schema), userVersion: Number(row.userVersion), foreignKeys: Number(row.foreignKeys) };
  if (Object.values(point).some(v => !Number.isSafeInteger(v) || v < 0) || point.foreignKeys !== 1) return undefined;
  return point;
}
/** 仅在同一保护事务且 SQLite 水位完全未变时向同事务扫描核验共享刚刚通过的整库 integrity/fk 证明。 */
export function hasCurrentCatalogIntegrityCheck(db: DatabaseSync): boolean {
  const saved = catalogIntegrityProofs.get(db);
  if (!saved || !db.isTransaction) return false;
  const current = readCatalogIntegrityPoint(db);
  return !!current && current.changes === saved.changes && current.version === saved.version
    && current.schema === saved.schema && current.userVersion === saved.userVersion && current.foreignKeys === saved.foreignKeys;
}

export const sourceWritesAudits=new WeakMap<DatabaseSync,SourceWritesProjection>();
export const relocationAudits = new WeakMap<DatabaseSync, RelocationProjection>();
export interface RootRelinkReceipt {commandId:string;ledgerSequence:string;requestFingerprint:string;request:RelinkLibraryRoot;result:dto.LibraryRoot;beforeRoot?:dto.LibraryRoot}
export interface WorkbenchAudit {highWater:number; rootRelinks:Map<string,RootRelinkReceipt>;workbench:Map<string,LocalWorkbenchJournalProjection>; lyrics:Map<string,LocalLyricsJournalProjection>;cue:Map<string,LocalCueOwnerProjection>;scanSettings:Map<string,LocalScanSettingsOwnerProjection>;mbOnly:Map<string,LocalWorkbenchMBOnlyProjection>;lyricsPhysical:Map<string,LocalLyricsPhysicalProjection>;management:Map<string,LocalLibraryManagementProjection>;lyricsRoot:Map<string,LocalLyricsRootProjection>}
export const workbenchAudits=new WeakMap<DatabaseSync,WorkbenchAudit>();

/** 内存候选也只接纳有界纯数据；不复制连接、函数、访问器、端口或活权限品牌。 */
export function copyLocalAuditSnapshotData<T>(input: T): T {
  const seen = new Set<object>(), active = new Set<object>();
  let allocation = 0, nodes = 0;
  const reject = (): never => { throw new Error('本地审计快照不是完整的有界纯数据。'); };
  function visit(value: unknown, depth: number): void {
    if (++nodes > 2_000_000 || depth > 128) return reject();
    allocation += 16;
    if (typeof value === 'string') allocation += value.length * 2;
    else if (typeof value === 'number') { if (!Number.isFinite(value)) return reject(); }
    else if (typeof value === 'bigint') { if (value < -9223372036854775808n || value > 9223372036854775807n) return reject(); allocation += 16; }
    else if (value !== null && typeof value === 'object') {
      if (active.has(value)) return reject();
      if (seen.has(value)) return;
      seen.add(value); active.add(value); allocation += 64;
      const prototype = Object.getPrototypeOf(value);
      if (prototype === Map.prototype || prototype === Set.prototype) {
        if (Reflect.ownKeys(value).length) return reject();
        if (value instanceof Map) for (const [key, entry] of value) { allocation += 48; visit(key, depth + 1); visit(entry, depth + 1); }
        else if (value instanceof Set) for (const entry of value) { allocation += 32; visit(entry, depth + 1); }
        else return reject();
      } else {
        const array = Array.isArray(value);
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return reject();
        const descriptors = Object.getOwnPropertyDescriptors(value), names = Reflect.ownKeys(descriptors);
        if (array && names.length !== value.length + 1) return reject();
        for (const name of names) {
          if (typeof name !== 'string') return reject();
          const descriptor = descriptors[name]!;
          if (array && name === 'length') continue;
          if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
            || array && (!/^(0|[1-9][0-9]*)$/u.test(name) || Number(name) >= value.length)) return reject();
          allocation += name.length * 2 + 16; visit(descriptor.value, depth + 1);
        }
      }
      active.delete(value);
    } else if (value !== null && value !== undefined && typeof value !== 'boolean') return reject();
    if (allocation > 128 * 1024 * 1024) return reject();
  }
  visit(input, 0);
  return structuredClone(input);
}

/** 只供原扫描冷核/参数证据；不签grant、不暴露数据库给服务。 */
export function sourceWritesProjectionForDatabase(db:DatabaseSync):SourceWritesProjection|undefined{return sourceWritesAudits.get(db);}
/** 独立LYRICS来源证明；不会转换成TAGS计划或铸造Source许可。 */
export function lyricsPhysicalPublicationsForDatabase(db:DatabaseSync):readonly {publication:LocalLyricsPhysicalPublication;record:LocalLyricsPhysicalRecord;sequence:number}[]{
  const result:{publication:LocalLyricsPhysicalPublication;record:LocalLyricsPhysicalRecord;sequence:number}[]=[];
  for(const p of workbenchAudits.get(db)?.lyricsPhysical.values()??[])for(const item of p.records.values())
    if(item.publication&&item.publicationSequence!==null)result.push({publication:item.publication,record:item.record,sequence:item.publicationSequence});
  return result.sort((a,b)=>a.sequence-b.sequence);
}
/** 原Scanner只消费已经由目录账本完整冷核的本域事实；此投影不能铸造读取能力。 */
export function relocationProjectionForDatabase(db: DatabaseSync): RelocationProjection | undefined { return relocationAudits.get(db); }
