import {
  classifiedAlbumKey,
  extractAlbumDiscNumber,
  inferDirectoryRelease,
  inferMultiDiscRelease,
  isWholeDiscBackupEvidence,
  recoverAdvertisedArtist,
  releaseParentDirectory,
  type MultiDiscInput,
  type ReleaseEvidence,
} from './release-classification.js'
import type { MobileStructureAlbum, MobileStructureRow, MobileStructurePage } from './mobile-structure.js'
import { createLocalAlbumArtworkMembershipIssuer } from './artwork-membership-projection.js'
import { createHash, type Hash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { performance } from 'node:perf_hooks'
import { captureLocalAlbumContext, localAlbumPhase, emitLocalAlbumNodeTrace } from '../../shared/local-album-read-trace-node.js'
import { logLibraryOperation } from '../../shared/library-operation-log.js'
import type { LocalAlbumTraceStage } from '../../shared/library-read-trace.js'
import { classifyDirectoryName } from '../../library/local-name-rules.js'
import { readProjectedLocalMetadata } from '../../library/local-artist-fields.js'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import * as dto from '@music-bridge/contracts'
import {
  classifyLocalAlbumTrackFormats,
  isLocalAlbumPrivateRelative,
  isSplitTrackFilename,
  isStudioMasterAlbum,
  isWholeDiscImageFilename,
  LocalAlbumReadError,
} from './grouping.js'
import { LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES, LOCAL_ALBUM_SQL_DERIVED_MAX_BYTES, LOCAL_ALBUM_SQL_DERIVED_ALLOCATION_BYTES, LOCAL_ALBUM_SQL_DERIVED_MAX_ITEMS, type LocalAlbumSqlCodec, type LocalAlbumSqlScope, type LocalAlbumSqlSource, type LocalAlbumSqlMemberPage, type LocalAlbumSqlIssuePage, type LocalAlbumSqlIssueReadOptions, type LocalAlbumSqlPageEnvelope, type LocalAlbumSqlMobileQuery, type LocalAlbumSqlMobileRow, type LocalAlbumSqlMobilePage } from './sql-types.js'
import type { LocalAlbumArtworkReadContext, LocalAlbumGroupMember, LocalAlbumIssue, LocalAlbumTrackFact } from './types.js'
import type { LocalAlbumSourceMemberRequest, LocalAlbumSourceMemberIdentity, LocalAlbumSourceMemberResult } from './source-member-identity.js'
import type { LocalAlbumSqlObservationHistory, LocalAlbumSqlObservationPoint } from './sql-types.js'
import { localAlbumScanScopeOrigin, localAlbumScanPath, type LocalAlbumScanPoint, type LocalAlbumScanScopeOrigin, type LocalAlbumScanPath } from './scan-delta.js'
import { isLocalAlbumBackgroundCandidateQuery, isLocalAlbumBackgroundCandidatePage, LOCAL_ALBUM_BACKGROUND_CANDIDATE_BYTES,
  type LocalAlbumBackgroundCandidateQuery, type LocalAlbumBackgroundCandidatePage } from './artwork-background-candidates.js'
import { currentLocalAuditWritePoint, isLocalAuditWritePointCurrent, type LocalAuditWritePoint } from '../local-audit-write-observer.js'

const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const invalid = (): never => { throw new LocalAlbumReadError('INVALID_REQUEST', '本地专辑请求无效，请重新选择。') }
const unavailable = (): never => { throw new LocalAlbumReadError('UNAVAILABLE', '本地专辑事实暂时无法读取，请重试。') }
const changed = (): never => { throw new LocalAlbumReadError('SNAPSHOT_CHANGED', '音乐库或来源信息已变化，请重新读取。') }
/** 仅artwork已核当前组的错配或完整当前集合/目标SQL确认缺组；一次消费，公开code或旧异常重放均无资格。 */
const artworkClaimMismatches = new WeakSet<LocalAlbumReadError>()
/** 仅当完整当前集合（derived/compact/无hint全根SQL）或目标目录SQL确认该album_key已不存在时标记；供后台封面队列退场过期任务。 */
const missingArtworkAlbums = new WeakSet<LocalAlbumReadError>()
export function consumeMissingArtworkAlbumError(error: unknown): boolean {
  return error instanceof LocalAlbumReadError && missingArtworkAlbums.delete(error)
}
const staleArtworkClaim = (): never => {
  const error = new LocalAlbumReadError('SNAPSHOT_CHANGED', '音乐库或来源信息已变化，请重新读取。')
  artworkClaimMismatches.add(error); throw error
}
const missingArtworkAlbum = (): never => {
  const error = new LocalAlbumReadError('SNAPSHOT_CHANGED', '音乐库或来源信息已变化，请重新读取。')
  artworkClaimMismatches.add(error)
  missingArtworkAlbums.add(error)
  throw error
}
const limited = (): never => { throw new LocalAlbumReadError('CONTENT_LIMIT_EXCEEDED', '本地专辑读取范围超过预算，本次未返回截断内容。') }
function noteSqlTiming(stage: LocalAlbumTraceStage, outcome: 'begin' | 'ok'): void {
  try {
    const context = captureLocalAlbumContext(); if (!context) return
    const previous = context.stage
    try { localAlbumPhase(stage); emitLocalAlbumNodeTrace(outcome) } finally { context.stage = previous }
  } catch { /* 私有计时旁注不能改变原SQL结果、异常或首拒绝阶段。 */ }
}
const parent = (relative: string): string => relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : ''
const basename = (relative: string): string => relative.slice(relative.lastIndexOf('/') + 1)
const ordinal = (value: unknown): number | null => { const text = typeof value === 'string' ? value.trim() : ''; const n = /^(?:[1-9]\d*)(?:\/[1-9]\d*)?$/u.test(text) ? Number(text.split('/')[0]) : NaN; return Number.isSafeInteger(n) && n <= 1_000_000 ? n : null }
const fields = [...dto.LOCAL_METADATA_TEXT_FIELDS, ...dto.LOCAL_METADATA_ARTIST_FIELDS]
const sourceColumns = ['id','asset_id','data','asset_record_id','root_id','source_root_id','relative','sha256','asset_data',...fields.flatMap(field => [`raw_${field}`,`effective_${field}`])]
const statuses = dto.LOCAL_ALBUM_STATUSES
const statusColumns = ['missing_artwork', 'has_artwork', 'cue_unsplit', 'metadata_issue', 'name_failed', 'loose_audio', 'track_named_audio', 'missing_lyrics'] as const
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,255}$/u.test(value)
function closed(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false
  return required.every(key => Object.hasOwn(value, key)) && Reflect.ownKeys(value).every(key => typeof key === 'string' && [...required, ...optional].includes(key)
    && Object.getOwnPropertyDescriptor(value, key)?.enumerable === true && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'))
}
function dense(value: unknown, maximum: number): value is unknown[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length <= maximum
    && Reflect.ownKeys(value).length === value.length + 1 && Reflect.ownKeys(value).every(key => key === 'length' || typeof key === 'string' && /^(0|[1-9][0-9]*)$/u.test(key)
      && Number(key) < value.length && Object.getOwnPropertyDescriptor(value, key)?.enumerable === true && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'))
}

/** 与SQL组织边界共用的纯步骤；不打开目录、不产生读取或Source写许可。 */
export function localAlbumOrganizationBoundaryStep(role: dto.LocalLibraryRole | null, directory: string,
  directCount: number, numberedSiblings: number, trackSiblings: number): string {
  if (role !== null && !['catalog','artist','album','container'].includes(role)
    || typeof directory !== 'string' || !isLocalAlbumPrivateRelative(directory,true)) return unavailable()
  if (role === 'album') return ''
  if (role !== 'artist' || !directory || !parent(directory)) return directory
  if (!Number.isSafeInteger(directCount) || directCount < 0 || !Number.isSafeInteger(numberedSiblings) || numberedSiblings < 0
    || trackSiblings !== 0 && trackSiblings !== 1) return unavailable()
  const kind = classifyDirectoryName(basename(directory))
  return kind === 'disc' || kind === 'format'
    || /^\d{1,2}$/u.test(basename(directory).trim()) && Number(basename(directory)) > 0 && numberedSiblings >= 2
    || directCount <= 1 && trackSiblings === 1 ? parent(directory) : directory
}
/** 从同一原目录事实全集复演organization_boundary_steps；资产去重与兄弟判据和SQL相同。 */
export function localAlbumOrganizationDirectoryBoundaries(
  audio: Iterable<Readonly<{rootId: string; assetId: string; relative: string}>>,
  roles: ReadonlyMap<string,dto.LocalLibraryRole>,
): ReadonlyMap<string,ReadonlyMap<string,string>> {
  if (roles.size > 100 || [...roles].some(([id,role]) => !dto.isCollectionId(id) || !['catalog','artist','album','container'].includes(role))) return unavailable()
  const roots = new Map<string,Map<string,Set<string>>>(), assets = new Map<string,string>()
  let rows = 0
  for (const row of audio) {
    if (++rows > 300_000) return limited()
    if (!closed(row,['rootId','assetId','relative']) || !dto.isCollectionId(row.rootId) || !dto.isCollectionId(row.assetId)
      || !isLocalAlbumPrivateRelative(row.relative)) return unavailable()
    if (roles.get(row.rootId) !== 'artist') continue
    const directory = parent(row.relative)
    if (directory && directory.split('/').length > 64) return limited()
    const key = JSON.stringify([row.rootId,row.assetId]), previous = assets.get(key)
    if (previous !== undefined && previous !== row.relative) return unavailable()
    assets.set(key,row.relative)
    const directories = roots.get(row.rootId) ?? new Map<string,Set<string>>()
    const selected = directories.get(directory) ?? new Set<string>()
    selected.add(row.assetId); directories.set(directory,selected); roots.set(row.rootId,directories)
  }
  const result = new Map<string,ReadonlyMap<string,string>>()
  for (const [rootId,directories] of roots) {
    const siblings = new Map<string,{count: number; numbered: number; allTrack: boolean}>()
    for (const [directory,ids] of directories) {
      const key = parent(directory), value = siblings.get(key) ?? {count:0,numbered:0,allTrack:true}
      value.count++; value.numbered += /^\d{1,2}$/u.test(basename(directory).trim()) && Number(basename(directory)) > 0 ? 1 : 0
      value.allTrack &&= ids.size <= 1 && classifyDirectoryName(basename(directory)) === 'track'
      siblings.set(key,value)
    }
    const boundaries = new Map<string,string>()
    for (const physicalDirectory of directories.keys()) {
      let directory = physicalDirectory
      for (let depth = 0; depth < 64; depth++) {
        const sibling = siblings.get(parent(directory))
        const next = localAlbumOrganizationBoundaryStep('artist',directory,directories.get(directory)?.size ?? 0,
          sibling?.numbered ?? 0,sibling && sibling.count >= 2 && sibling.allTrack ? 1 : 0)
        if (next === directory) break
        directory = next
      }
      // SQL min(directory)取仅逐层parent链的最后祖先；无需生成最多64倍的祖先集合。
      boundaries.set(physicalDirectory,directory)
    }
    result.set(rootId,boundaries)
  }
  return result
}

/** 只有同一实际连接、同一完整读屏障的派生索引；不保存FD或写许可。 */
interface DerivedItem { ordinal: number; category: number; tie: string; raw: string }
interface DerivedSnapshot {
  groups: Map<string, string>
  members: Map<string, DerivedItem[]>
  issues: Map<string, DerivedItem[]>
  rejected: Map<string, DerivedItem[]>
}
type SqlAuthor = readonly unknown[]
const observationHistories = new WeakMap<object, { db: DatabaseSync; point: string; ordinal(trackId: string, rowId: bigint): number | undefined; current(): boolean }>()
const observationPoint = (point: LocalAlbumSqlObservationPoint): string => JSON.stringify([point.changes,point.version,point.schema,point.transaction])
/** CAST(rowid AS TEXT)的规范有符号64位身份不经JS number；0也是合法SQLite行号。 */
function observationRowId(value: unknown): bigint | undefined {
  if (typeof value !== 'string' || value.length > 20 || !/^(?:0|[1-9][0-9]*|-[1-9][0-9]*)$/u.test(value)) return undefined
  const rowId = BigInt(value)
  return rowId >= -9223372036854775808n && rowId <= 9223372036854775807n ? rowId : undefined
}
/** 仅供目录完整冷核成功后注册；任意外部对象/跨连接句柄均不能成为SQL事实索引。 */
export function createLocalAlbumSqlObservationHistory(db: DatabaseSync, point: LocalAlbumSqlObservationPoint,
  ordinal: (trackId: string, rowId: bigint) => number | undefined, current: () => boolean): LocalAlbumSqlObservationHistory {
  const handle = Object.freeze(Object.create(null)) as LocalAlbumSqlObservationHistory
  observationHistories.set(handle, { db, point: observationPoint(point), ordinal, current }); return handle
}
/** 同一只读作者已证明只有队列变化时续接原观察索引，不换作者或任何元数据。 */
export function continueReadonlyQueueObservationHistory(db: DatabaseSync, handle: LocalAlbumSqlObservationHistory,
  before: LocalAlbumSqlObservationPoint, after: LocalAlbumSqlObservationPoint): void {
  const saved = observationHistories.get(handle)
  if (!saved || saved.db !== db || saved.point !== observationPoint(before) || !saved.current()
    || !db.isTransaction || db.prepare('PRAGMA query_only').get()?.query_only !== 1
    || before.changes !== after.changes || before.schema !== after.schema) throw new Error('只读队列观察作者水位不匹配。')
  saved.point = observationPoint(after)
}
function currentObservationHistory(db:DatabaseSync,handle:LocalAlbumSqlObservationHistory|undefined,point:string|undefined) {
  try { const history=handle&&observationHistories.get(handle);return history&&history.db===db&&history.point===point&&history.current()?history:undefined } catch { return undefined }
}
const sameAuthor = (left: SqlAuthor, right: SqlAuthor): boolean => left.length === right.length && left.every((value, index) => value === right[index])
interface DerivedEntry { barrier: string; author: SqlAuthor; inventory: LocalAlbumSqlScope['lyricsInventory']; artworkInventory: LocalAlbumSqlScope['artworkInventory']; snapshot: DerivedSnapshot | null }
const derivedSnapshots = new WeakMap<DatabaseSync, DerivedEntry>()
/** 卡片全集只保摘要和每组一个读图索引；不持有全曲目、问题或图片。 */
interface CompactOrder { key: string; keys: readonly string[]; offsets: readonly number[]; total: number; bytes: number }
interface CompactSnapshot { groups: Map<string, string>; bytes: number; byDirectory?: Map<string, string[]>; byAlbumKey?: Map<string, string[]> }
interface ScanCacheOrigin { point: LocalAlbumScanPoint; origin: LocalAlbumScanScopeOrigin; base: string }
interface CompactEntry extends Omit<DerivedEntry, 'snapshot'> { rootId: string | null; snapshot: CompactSnapshot | null; scan?: ScanCacheOrigin; mobileOrder?: CompactOrder }
const compactSnapshots = new WeakMap<DatabaseSync, CompactEntry>()
// 面向 10 万～50 万首大型本地发烧曲库（~1.3 万～6.5 万张专辑），避免超过 16 MiB 掉出 Compact 缓存
// 退化为全库 8 万行同步 SQL 扫描锁死 Dataset Owner 线程（与 384 MiB 启动核验缓存保持充分余量）。
// 超界仍严格保存弃缓存哨兵，不能返回缓存前缀。
const COMPACT_MAX_GROUPS = 65_536, COMPACT_MAX_BYTES = 64 * 1024 * 1024, COMPACT_MAX_ALLOCATION = 256 * 1024 * 1024
// 结构格式或分组UDF语义变化时推进此版本；完整实现身份另由已核启动缓存绑定。
const COMPACT_STARTUP_IMPLEMENTATION = 'local-album-compact-v8'
interface CompactStartupState {
  schema: 1; implementation: typeof COMPACT_STARTUP_IMPLEMENTATION; scope: string; structureOnly: boolean
  rootId: string | null; bytes: number; digest: string; rows: string[]
}
interface CompactStartupPoint { changes: number; version: number; schema: number; catalog?: LocalAuditWritePoint; scan?: LocalAuditWritePoint }
interface CompactStartupCandidate { state: CompactStartupState; snapshot: CompactSnapshot; point: CompactStartupPoint }
interface CompactStartupWitness { entry: CompactEntry; scope: string; structureOnly: boolean; point: CompactStartupPoint }
const compactStartupCandidates = new WeakMap<DatabaseSync, CompactStartupCandidate>()
const compactStartupWitnesses = new WeakMap<DatabaseSync, CompactStartupWitness>()
const compactStartupCaptures = new WeakMap<DatabaseSync, () => CompactStartupState | undefined>()
const compactStartupDigest = /^[a-f0-9]{64}$/u
function compactStartupPoint(db: DatabaseSync): CompactStartupPoint {
  const row = db.prepare('SELECT total_changes() changes,(SELECT data_version FROM pragma_data_version) version,(SELECT schema_version FROM pragma_schema_version) schema').get()
  if (!row || !['changes', 'version', 'schema'].every(key => typeof row[key] === 'number' && Number.isSafeInteger(row[key]) && Number(row[key]) >= 0)) return unavailable()
  const catalog = currentLocalAuditWritePoint(db, 'catalog'), scan = currentLocalAuditWritePoint(db, 'scan')
  return { changes: Number(row.changes), version: Number(row.version), schema: Number(row.schema), ...(catalog && scan ? { catalog, scan } : {}) }
}
const sameCompactStartupPoint = (left: CompactStartupPoint, right: CompactStartupPoint): boolean => left.changes === right.changes && left.version === right.version && left.schema === right.schema
function currentCompactStartupPoint(db: DatabaseSync, saved: CompactStartupPoint, current: CompactStartupPoint): boolean {
  if (saved.version !== current.version || saved.schema !== current.schema) return false
  const observed = !!saved.catalog && !!saved.scan
  if (observed && (!isLocalAuditWritePointCurrent(db, 'catalog', saved.catalog!) || !isLocalAuditWritePointCurrent(db, 'scan', saved.scan!))) return false
  // ZIP会话等非目录写只推进total_changes；两域原作者及写计数都未变化才允许续接。
  return saved.changes === current.changes || observed
}

/** 仅导出完整末屏障通过且仍当前的结构；函数作者、活水位、库存与来源许可不进入纯状态。 */
export function captureLocalAlbumStartupState(db: DatabaseSync): unknown | undefined {
  try {
    const candidate = compactStartupCandidates.get(db)
    if (candidate) {
      if (db.isTransaction && db.prepare('PRAGMA query_only').get()?.query_only !== 1) return undefined
      const point = compactStartupPoint(db)
      if (currentCompactStartupPoint(db, candidate.point, point)) {
        // 尚未创建reader也可以继续保存已核纯候选；不发布Compact、作者或读取权限。
        const state = { ...candidate.state, rows: [...candidate.state.rows] }
        if (sameCompactStartupPoint(point, compactStartupPoint(db)) && currentCompactStartupPoint(db, candidate.point, point)) return state
      }
      compactStartupCandidates.delete(db)
    }
    return compactStartupCaptures.get(db)?.()
  } catch { return undefined }
}
/** 内容身份必须先由可信启动层核准；这里仅验证纯载荷并停放候选，不安装作者或发放读取许可。 */
export function restoreLocalAlbumStartupState(db: DatabaseSync, value: unknown): boolean {
  compactStartupCandidates.delete(db); compactStartupWitnesses.delete(db); compactSnapshots.delete(db)
  try {
    if (!closed(value, ['schema', 'implementation', 'scope', 'structureOnly', 'rootId', 'bytes', 'digest', 'rows'])
      || value.schema !== 1 || value.implementation !== COMPACT_STARTUP_IMPLEMENTATION
      || typeof value.scope !== 'string' || !compactStartupDigest.test(value.scope) || typeof value.structureOnly !== 'boolean'
      || value.rootId !== null && !dto.isCollectionId(value.rootId)
      || typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.bytes > COMPACT_MAX_BYTES
      || typeof value.digest !== 'string' || !compactStartupDigest.test(value.digest) || !dense(value.rows, COMPACT_MAX_GROUPS)) return false
    const point = compactStartupPoint(db), snapshot: CompactSnapshot = { groups: new Map(), bytes: 0 }, rows: string[] = []
    let allocation = 0
    for (const payload of value.rows) {
      if (typeof payload !== 'string') return false
      const payloadBytes = Buffer.byteLength(payload)
      snapshot.bytes += payloadBytes; allocation += payloadBytes * 4 + 512
      if (snapshot.bytes > COMPACT_MAX_BYTES || allocation > COMPACT_MAX_ALLOCATION) return false
      const raw: unknown = JSON.parse(payload)
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
      const record = raw as Record<string, unknown>
      if (!dto.isCollectionId(record.root_id) || !opaque(record.album_key) || value.rootId !== null && record.root_id !== value.rootId) return false
      const key = groupIdentity(record.root_id, record.album_key), keyBytes = Buffer.byteLength(key)
      snapshot.bytes += keyBytes; allocation += keyBytes * 2
      if (snapshot.groups.has(key) || snapshot.bytes > COMPACT_MAX_BYTES || allocation > COMPACT_MAX_ALLOCATION) return false
      snapshot.groups.set(key, payload); rows.push(payload)
    }
    if (snapshot.bytes !== value.bytes || hash(rows) !== value.digest || !sameCompactStartupPoint(point, compactStartupPoint(db))) return false
    const state: CompactStartupState = { schema: 1, implementation: COMPACT_STARTUP_IMPLEMENTATION, scope: value.scope,
      structureOnly: value.structureOnly, rootId: value.rootId as string | null, bytes: snapshot.bytes, digest: value.digest, rows }
    compactStartupCandidates.set(db, { state, snapshot, point }); return true
  } catch { compactStartupCandidates.delete(db); return false }
}
interface DirectoryHint { directory: string; rootPin: string; organizationPin: string }
interface DirectoryHints { entries: Map<string, DirectoryHint>; bytes: number }
/** 位置提示允许跨扫描批次；每次仍重算当前目录，提示本身不是快照或读取许可。 */
const directoryHints = new WeakMap<DatabaseSync, DirectoryHints>()
const HINT_MAX_ITEMS = 4096, HINT_MAX_BYTES = 2 * 1024 * 1024
interface CueSnapshot {
  payloads: Map<number, string>; rootRows: Map<string, number[]>; directories: Map<string, number[]>; unsafe: Set<string>; unknownRoots: Set<string>; staleRoots: Set<string>; bytes: number
  bySubtree?: Map<string, number[]>; unsafeSubtree?: Set<string>
}
interface CueEntry { barrier: string; author: SqlAuthor; rootId: string | null; snapshot: CueSnapshot | null }
const cueSnapshots = new WeakMap<DatabaseSync, CueEntry>()
// 只保最新CUE轻量payload及目录归属，不缓存全资产路径；原始CUE、源许可和FD均不进入缓存。
const CUE_MAX_ITEMS = 65_536, CUE_MAX_BYTES = 16 * 1024 * 1024, CUE_MAX_ALLOCATION = 64 * 1024 * 1024
const currentReaders = new WeakMap<DatabaseSync, object>()
const installedAuthors = new WeakMap<DatabaseSync, { author: SqlAuthor; scope: string; inventory: LocalAlbumSqlScope['lyricsInventory']; artworkInventory: LocalAlbumSqlScope['artworkInventory'] }>()
/** 仅丢弃被同连接另一SQL作者替换的缓存；不授予读取或写入许可。 */
export const isCurrentLocalAlbumSqlReader = (db: DatabaseSync, reader: object): boolean => currentReaders.get(db) === reader
const groupIdentity = (rootId: string, albumKey: string): string => JSON.stringify([rootId, albumKey])
const binaryCompare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b))

/** 原guard只认识原闭集错误。新读模型在回调内封送自己的code，离开guard后重建固定中文错误。 */
export function readWithLocalAlbumSqlErrors<T>(
  read: <V>(action: (db: DatabaseSync) => V) => V,
  action: (db: DatabaseSync) => T,
): T {
  const messages: Record<LocalAlbumReadError['code'], string> = {
    INVALID_REQUEST: '本地专辑请求无效，请重新选择。',
    SNAPSHOT_CHANGED: '音乐库或来源信息已变化，请重新读取。',
    CONTENT_LIMIT_EXCEEDED: '本地专辑读取范围超过预算，本次未返回截断内容。',
    UNAVAILABLE: '本地专辑事实暂时无法读取，请重试。',
  }
  type Outcome = { ok: true; value: T } | { ok: false; code: LocalAlbumReadError['code']; missingAlbum?: boolean }
  const result = read<Outcome>(db => {
    try { return { ok: true, value: action(db) } }
    catch (error) {
      // 原完整性、资源预算、未知异常继续由原guard处理；不能按message猜测业务码。
      if (!(error instanceof LocalAlbumReadError) || !Object.hasOwn(messages, error.code)) throw error
      return { ok: false, code: error.code, ...(missingArtworkAlbums.delete(error) ? { missingAlbum: true } : {}) }
    }
  })
  if (result.ok) return result.value
  const rebuilt = new LocalAlbumReadError(result.code, messages[result.code])
  if (result.missingAlbum) missingArtworkAlbums.add(rebuilt)
  throw rebuilt
}

/** 每次读取都校验完整当前scope；回调身份由原catalog缓存另行比较。 */
export function localAlbumSqlScopeFingerprint(scope: LocalAlbumSqlScope): string {
  if (!closed(scope, ['revision', 'roots'], ['nameEnhancements', 'artworkObservations', 'artworkInventory', 'lyricsInventory', 'libraryOrganizations', 'assertReadActive']) || !opaque(scope.revision) || !dense(scope.roots, 100) || !scope.roots.every(dto.isLocalRootView) || new Set(scope.roots.map(view => view.root.id)).size !== scope.roots.length || scope.assertReadActive !== undefined && typeof scope.assertReadActive !== 'function') return unavailable()
  if (scope.lyricsInventory && (typeof scope.lyricsInventory.revision !== 'function' || typeof scope.lyricsInventory.read !== 'function' || !opaque(scope.lyricsInventory.revision()))) return unavailable()
  if (scope.artworkInventory && (typeof scope.artworkInventory.revision !== 'function' || typeof scope.artworkInventory.read !== 'function' || !opaque(scope.artworkInventory.revision()))) return unavailable()
  const organization = scope.libraryOrganizations ?? []
  if (!dense(organization, 100) || new Set(organization.map(item => item.rootId)).size !== organization.length
    || new Set(organization.map(item => item.datasetId)).size > 1
    || !organization.every(item => closed(item, ['datasetId','rootId','sourceRootId','rootRevision','bindingRevision','recordSha256','role','rootName','parentName'])
      && dto.isCommandOutboxDatasetId(item.datasetId) && dto.isCollectionId(item.rootId) && dto.isCollectionId(item.sourceRootId)
      && dto.isLocalCatalogRevision(item.rootRevision) && Number.isSafeInteger(item.bindingRevision) && item.bindingRevision > 0
      && typeof item.recordSha256 === 'string' && /^[a-f0-9]{64}$/u.test(item.recordSha256)
      && typeof item.role === 'string' && ['catalog','artist','album','container'].includes(item.role) && dto.isLocalCatalogText(item.rootName) && dto.isLocalCatalogText(item.parentName)
      && scope.roots.some(view => view.root.id === item.rootId && view.root.role === 'library'
        && view.root.sourceRootId === item.sourceRootId && view.root.revision === item.rootRevision))) return unavailable()
  const allRoots = new Set(scope.roots.map(view => view.root.id))
  const roots = new Map(scope.roots.filter(view => view.root.role === 'library').map(view => [view.root.id, view]))
  const names = scope.nameEnhancements ?? [], observations = scope.artworkObservations ?? []
  if (!dense(names, 600_000) || !names.every(item => closed(item, ['rootId','directory','revision','state']) && typeof item.rootId === 'string' && allRoots.has(item.rootId)
    && isLocalAlbumPrivateRelative(item.directory, true) && opaque(item.revision) && ['failed','ready','cancelled','not-run'].includes(String(item.state)))
    || !dense(observations, 512) || !observations.every(item => closed(item, ['albumKey','rootId','sourceRevision','state','revision']) && opaque(item.albumKey) && typeof item.rootId === 'string'
      && roots.has(item.rootId) && item.sourceRevision === scope.revision && ['available','missing'].includes(String(item.state)) && opaque(item.revision))
    || new Set(observations.map(item => JSON.stringify([item.rootId, item.albumKey]))).size !== observations.length) return unavailable()
  const original = [scope.revision, scope.roots, names, observations, scope.lyricsInventory?.revision() ?? null,
    ...(scope.artworkInventory ? [scope.artworkInventory.revision()] : [])]
  return hash(organization.length ? [...original, organization] : original)
}

/** 原作者单个 guarded read 内使用；只执行SELECT及受控函数注册，不写表或打开新连接。 */
type MobileSqlRow = LocalAlbumSqlMobileRow | MobileStructureRow
type MobileSqlPage = { revision: string; total: number; items: readonly MobileSqlRow[] }

export function createLocalAlbumSqlReader(db: DatabaseSync, source: LocalAlbumSqlSource, codec: LocalAlbumSqlCodec, scope: LocalAlbumSqlScope) {
  const { fullReader } = createSqlReader(db, source, codec, scope, false)
  return fullReader as Omit<typeof fullReader, 'queryMobile'> & { queryMobile(request: LocalAlbumSqlMobileQuery): LocalAlbumSqlMobilePage }
}
/** 专用移动候选不生成旧 LocalAlbumSummary，也不读取库存或歌词。 */
export function createLocalAlbumMobileStructureSqlReader(db: DatabaseSync, source: LocalAlbumSqlSource, codec: LocalAlbumSqlCodec, scope: LocalAlbumSqlScope) {
  return createSqlReader(db, source, codec, scope, true).structureReader
}
function createSqlReader(db: DatabaseSync, source: LocalAlbumSqlSource, codec: LocalAlbumSqlCodec, scope: LocalAlbumSqlScope, structureOnly: boolean) {
  localAlbumSqlScopeFingerprint(scope)
  const readAuthor = (): SqlAuthor => [source.sourceLookup, source.observationHistory, codec.track, codec.asset, codec.versionTokens, codec.boundedRow, codec.scanState, codec.scanStateProjected, codec.cue, scope.assertReadActive, scope.artworkInventory?.readPersistedProjected]
  // 独立索引连接的只读事务也须逐 UDF 检查 SAB；原显式写事务的事实重核纪律不变。
  const readOnlyConnection = db.prepare('PRAGMA query_only').get()?.query_only === 1
  const assertReadActive = (): void => { if (structureOnly || readOnlyConnection || !db.isTransaction) scope.assertReadActive?.() }
  const initialAuthor = readAuthor()
  const roots = new Map(scope.roots.filter(view => view.root.role === 'library').map(view => [view.root.id, view]))
  const names = scope.nameEnhancements ?? [], observations = scope.artworkObservations ?? []
  const organizationFacts = scope.libraryOrganizations ?? []
  const organizations = new Map(organizationFacts.map(item => [item.rootId, item]))
  const organized = organizationFacts.some(item => item.role === 'artist' || item.role === 'album')
  currentReaders.delete(db)
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  let statementBytes = 0
  const hasTable = (table: string): boolean => !!statement("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
  const aggregates = new Map<number, { hash?: Hash; values?: string[]; many?: boolean }>(); let serial = 0
  const smallCache = new Map<string, string>(); let smallBytes = 0
  const cached = (key: string, read: () => string): string => { const found = smallCache.get(key); if (found !== undefined) { smallCache.delete(key); smallCache.set(key, found); return found }; const value = read(); const bytes = Buffer.byteLength(value) + Buffer.byteLength(key); while (smallCache.size && (smallBytes + bytes > 1024 * 1024 || smallCache.size >= 32)) { const first = smallCache.keys().next().value!; smallBytes -= Buffer.byteLength(first) + Buffer.byteLength(smallCache.get(first)!); smallCache.delete(first) }; if (bytes <= 1024 * 1024) { smallCache.set(key, value); smallBytes += bytes }; return value }
  const install = (name: string, action: (...args: SQLOutputValue[]) => string | number | null): void => {
    const checked = (...args: SQLOutputValue[]) => { assertReadActive(); return action(...args) }
    // node:sqlite以函数length确定SQL参数个数，包装不能改变原UDF签名。
    Object.defineProperty(checked, 'length', { value: action.length })
    db.function(name, { deterministic: true }, checked)
  }
  let operationObservationPoint: string | undefined, lastObservationPoint: string | undefined
  if (source.observationHistory) install('mb_album_observation_after', (trackId,rowId,anchor) => {
    try {
      const history = currentObservationHistory(db,source.observationHistory,operationObservationPoint)
      const observedRowId = observationRowId(rowId)
      if (!history
        || typeof trackId !== 'string' || observedRowId === undefined
        || typeof anchor !== 'number' || !Number.isSafeInteger(anchor) || anchor < 1) return null
      const ordinal = history.ordinal(trackId,observedRowId)
      return typeof ordinal === 'number' && Number.isSafeInteger(ordinal) && ordinal > 0 ? ordinal > anchor ? 1 : 0 : null
    } catch { return null }
  })
  // 未取得观察索引时独立读取同一账本，不把整段历史查询展开到每一个专辑子查询。
  install('mb_album_observation_committed', (id, anchorText) => {
    if (anchorText === null) return 1
    const anchor = observationRowId(anchorText)
    if (typeof id !== 'string' || anchor === undefined) return unavailable()
    return Number(cached(JSON.stringify(['observation',id,anchorText]), () => {
      const row = statement(`SELECT 1 FROM local_catalog_ledger WHERE rowid>? AND operation='observe-metadata'
        AND CAST(json_extract(result,'$.id') AS TEXT)=? LIMIT 1`).get(anchor,id)
      return row ? '1' : '0'
    }))
  })
  install('mb_album_root', value => typeof value === 'string' && roots.has(value) ? 1 : 0)
  install('mb_album_root_view', value => JSON.stringify(roots.get(String(value)) ?? null))
  install('mb_album_root_label', value => roots.get(String(value))?.label ?? '本地来源')
  install('mb_album_online', value => roots.get(String(value))?.availability === 'ONLINE' ? 1 : 0)
  const resolveArtworkState = (albumKey: unknown, rootId: unknown, editionId: unknown, representativeTrackId: unknown, membershipDigest: unknown): string | null => {
    if (typeof albumKey !== 'string' || typeof rootId !== 'string' || !roots.has(rootId)) return unavailable()
    // 同组的三处状态表达式共用本次run的有界缓存；空串只代表内部unknown，finally即清除。
    const result = cached(JSON.stringify(['artwork-state', albumKey, rootId]), () => {
      const projected = operationMembership && editionId === null && typeof representativeTrackId === 'string' && typeof membershipDigest === 'string'
        ? operationMembership.read({ albumKey, rootId, editionId: null, representativeTrackId, membership: membershipDigest }, proof => scope.artworkInventory!.readPersistedProjected!(proof)) : undefined
      const persisted = projected === undefined ? scope.artworkInventory?.readPersisted?.(albumKey, rootId) ?? null : projected
      if (persisted !== null) { if (!['available', 'missing'].includes(persisted)) return unavailable(); return persisted }
      const value = scope.artworkInventory?.read(albumKey, rootId) ?? 'unknown'
      if (!['available', 'missing', 'unknown'].includes(value)) return unavailable()
      return roots.get(rootId)?.availability === 'ONLINE' && value !== 'unknown' ? value : ''
    })
    return result || null
  }
  install('mb_album_artwork_state', resolveArtworkState)
  install('mb_album_organization', value => organizations.get(String(value))?.role ?? null)
  install('mb_album_organization_revision', value => { const fact=organizations.get(String(value)); return fact ? JSON.stringify(fact) : null })
  install('mb_album_root_name', value => organizations.get(String(value))?.rootName ?? '')
  install('mb_album_artist_fallback', value => {
    const fact=organizations.get(String(value)); if(!fact)return ''
    return fact.role==='album' || classifyDirectoryName(fact.rootName)==='album-container' ? fact.parentName
      : fact.rootName.replace(/\s+\d+\s*[张張](?:\[[^\]]+\])?\s*$/u,'').trim()
  })
  install('mb_album_directory_parent', value => typeof value === 'string' && isLocalAlbumPrivateRelative(value,true) ? parent(value) : unavailable())
  install('mb_album_directory_depth', value => { if(typeof value!=='string'||!isLocalAlbumPrivateRelative(value,true))return unavailable();const depth=value?value.split('/').length:0;if(depth>64)return limited();return depth })
  install('mb_album_directory_kind', value => classifyDirectoryName(basename(String(value))))
  install('mb_album_event_boundary', (rootId,value) => {
    if(typeof value!=='string'||!isLocalAlbumPrivateRelative(value,true))return unavailable()
    const role=organizations.get(String(rootId))?.role;if(role==='album')return '';if(role!=='artist')return value
    let directory=value;for(let depth=0;depth<64;depth++){
      if(!directory||!parent(directory))return directory
      const kind=classifyDirectoryName(basename(directory));if(kind!=='disc'&&kind!=='format')return directory
      directory=parent(directory)
    }
    return limited()
  })
  install('mb_album_directory_numbered', value => /^\d{1,2}$/u.test(basename(String(value)).trim()) && Number(basename(String(value)))>0 ? 1 : 0)
  // 与原目录规则使用同一classification；同SQL真实直接成员数决定数字碟和单轨目录折叠。
  install('mb_album_boundary', (rootId,directory,directCount,numberedSiblings,trackSiblings) => {
    if(typeof directory!=='string')return unavailable()
    return localAlbumOrganizationBoundaryStep(organizations.get(String(rootId))?.role ?? null,directory,
      Number(directCount),Number(numberedSiblings),Number(trackSiblings))
  })
  install('mb_album_lyrics', (trackId, rootId, fileRevision) => {
    if (!scope.lyricsInventory || typeof fileRevision !== 'string') return 0
    if (roots.get(String(rootId))?.availability !== 'ONLINE') {
      const last = scope.lyricsInventory.details?.(String(trackId), String(rootId), fileRevision)
      return last?.presence === 'false' ? 1 : last?.presence === 'true' ? 2 : 0
    }
    const observed = scope.lyricsInventory.read(String(trackId), String(rootId), fileRevision)
    if (!['unknown', 'false', 'true'].includes(observed)) return unavailable()
    return observed === 'true' ? 2 : observed === 'false' ? 1 : 0
  })
  install('mb_album_lyrics_checked', (trackId,rootId,revision) => typeof revision === 'string'
    ? scope.lyricsInventory?.details?.(String(trackId),String(rootId),revision)?.checkedAt ?? null : null)
  install('mb_album_parent', value => typeof value === 'string' && isLocalAlbumPrivateRelative(value) ? parent(value) : unavailable())
  install('mb_album_basename', value => basename(String(value)))
  install('mb_album_trim', value => typeof value === 'string' ? value.trim() : '')
  install('mb_album_ordinal', value => ordinal(value))
  install('mb_album_named', value => /^track(?:\d+)?$/iu.test(basename(String(value)).replace(/\.[^.]+$/u, '')) ? 1 : 0)
  install('mb_album_track_formats', (relative, rawAlbum, versions) => JSON.stringify(
    classifyLocalAlbumTrackFormats(
      typeof relative === 'string' ? relative : '',
      typeof rawAlbum === 'string' ? rawAlbum : null,
      typeof versions === 'string' ? JSON.parse(versions) as string[] : null,
    ),
  ))
  install('mb_album_studio_master', (title, versionLabel, directory) => isStudioMasterAlbum(
    typeof title === 'string' ? title : null,
    typeof versionLabel === 'string' ? versionLabel : null,
    typeof directory === 'string' ? directory : null,
  ) ? 1 : 0)
  install('mb_album_missing', (title, artist, album) => JSON.stringify((['title','artist','album'] as const).filter((_, index) => !String([title,artist,album][index] ?? '').trim())))
  const albumSortKey = (value: unknown): string => String(value).normalize('NFKD').toLocaleLowerCase('en').replace(/\d+/gu, raw => { const number = raw.replace(/^0+(?=\d)/u, ''); return `${String(number.length).padStart(6, '0')}:${number}` })
  install('mb_album_sort', albumSortKey)
  const tokenCount = (field: 'title' | 'artist', value: SQLOutputValue): number => typeof value === 'string' && value
    ? Number(cached(JSON.stringify(['token-count', field, value]), () => String(codec.versionTokens({ [field]: value }).length))) : 0
  install('mb_album_version', (title, artist, album) => {
    // 原codec按title→artist→album拼接后截64；输出memo必须保留前两字段占用的预算。
    const titleCount = tokenCount('title', title), remaining = Math.max(0, 64 - titleCount - (titleCount >= 64 ? 0 : tokenCount('artist', artist)))
    if (typeof album !== 'string' || !album || remaining === 0) return '[]'
    return cached(JSON.stringify(['version', album, remaining]), () => {
      const tokens = JSON.parse(cached(JSON.stringify(['album-tokens', album]), () => JSON.stringify(codec.versionTokens({ album })))) as dto.VersionNameToken[]
      return JSON.stringify([...new Set(tokens.slice(0, remaining).filter(token => token.source === 'album' && (token.kind === 'edition' || token.kind === 'format')).map(token => token.raw))].sort())
    })
  })
  const memberAlbumKey = (rootId: unknown, editionId: unknown, directory: unknown, rawAlbum: unknown, versions: unknown): string => {
    if(editionId!==null)return `edition-${hash([rootId,editionId])}`
    const role=organizations.get(String(rootId))?.role
    if(role==='artist'||role==='album')return `directory-${hash([rootId,directory,'',[]])}`
    return `directory-${hash([rootId,directory,directory===''?'':String(rawAlbum??'').trim(),directory===''?[]:JSON.parse(String(versions))])}`
  }
  install('mb_album_key', memberAlbumKey)
  install('mb_release_plan', (directory, evidence) => {
    const plan = inferDirectoryRelease(String(directory), JSON.parse(String(evidence)) as ReleaseEvidence[])
    return plan ? JSON.stringify(plan) : null
  })
  install('mb_release_parent', directory => releaseParentDirectory(String(directory))?.parentDir ?? null)
  install('mb_release_disc', directory => releaseParentDirectory(String(directory))?.discNumber ?? null)
  install('mb_multidisc_plan', (parentDir, discsJson) => {
    const plan = inferMultiDiscRelease(String(parentDir), JSON.parse(String(discsJson)) as MultiDiscInput[])
    return plan ? JSON.stringify(plan) : null
  })
  install('mb_release_key', (root, directory, title) => classifiedAlbumKey(String(root), String(directory), String(title)))
  install('mb_release_artist', (relative, artist, owner) => recoverAdvertisedArtist(String(relative), String(artist ?? ''), String(owner ?? '')) || null)
  install('mb_release_backup_row', (relative, rawAlbum, track) => isWholeDiscBackupEvidence(String(relative), rawAlbum == null ? null : String(rawAlbum), typeof track === 'number' ? track : null) ? 1 : 0)
  install('mb_release_album_disc', rawAlbum => extractAlbumDiscNumber(rawAlbum == null ? null : String(rawAlbum)))
  install('mb_album_digest', value => hash(JSON.parse(String(value))))
  install('mb_album_group_hash', (rootId, albumKey) => typeof rootId === 'string' && roots.has(rootId) && opaque(albumKey) ? hash([rootId, albumKey]) : unavailable())
  // 输入只由固定SQL的json_object/json_array构造；按完整编码字节分层hash，不生成全库JS对象。
  install('mb_album_fact_digest', value => createHash('sha256').update(String(value)).digest('hex'))
  install('mb_album_match', (title, artists, year, version, label, query) => {
    const needle = String(query)
    if (needle === '') return 1
    return [title, ...JSON.parse(String(artists)), year ?? '', version ?? '', label].join(' ').toLocaleLowerCase('zh').includes(needle.toLocaleLowerCase('zh')) ? 1 : 0
  })
  const scanPayload = (state: ReturnType<LocalAlbumSqlCodec['scanState']>): string => JSON.stringify(state ? { rootId: state.libraryRootId, relative: state.relative, outcome: state.outcome, assetId: state.assetId, trackId: state.trackId, embedded: !!state.readFacts?.coverEvidence.length, revision: hash([state.signature, state.parserVersion, state.failureCode, state.readFacts?.coverEvidence ?? []]), signature: state.signature, metadataFailed: state.failureCode === 'PARSE_FAILED' } : null)
  install('mb_album_scan', (rootId, relative) => cached(JSON.stringify(['scan', rootId, relative]), () => scanPayload(codec.scanState(String(rootId), String(relative)))))
  if (codec.scanStateProjected) install('mb_album_scan_projected', (rootId, relative, data, count, assetRootId, assetRelative) => cached(JSON.stringify(['scan', rootId, relative]),
    () => scanPayload(codec.scanStateProjected!(String(rootId), String(relative), data, count, assetRootId, assetRelative))))
  function decodeCue(raw: unknown): { payload: string; rootId: string; directory: string; physical: Set<string>; unknown: boolean; stale: boolean } {
    const cue = codec.cue(raw), result = cue.item.result; let current = cue.item.outcome === 'accepted' && result !== null
    const physical = new Set<string>(); let unknown = false
    // 整轨 CUE 常有十几段共享同一文件。仅在本条 CUE 内复用同一资产的读取，每段仍单独校验引用。
    const inspect = (ref: NonNullable<typeof result>['tracks'][number]['assetReference']) => {
      const row = statement('SELECT * FROM local_catalog_assets WHERE id=?').get(ref.assetId)
      return { row, asset: row ? codec.asset(row) : null, scan: codec.scanState(ref.libraryRootId, ref.relative) }
    }
    let previous: { id: string; root: string; relative: string; value: ReturnType<typeof inspect> } | undefined
    if (current) for (const item of result!.tracks) {
      const ref = item.assetReference, root = roots.get(ref.libraryRootId)?.root
      if (!previous || previous.id !== ref.assetId || previous.root !== ref.libraryRootId || previous.relative !== ref.relative) {
        previous = { id: ref.assetId, root: ref.libraryRootId, relative: ref.relative, value: inspect(ref) }
      }
      const { row, asset, scan } = previous.value
      if (row && asset?.libraryRootId === cue.libraryRootId && typeof row.relative === 'string' && isLocalAlbumPrivateRelative(row.relative)) physical.add(parent(row.relative)); else unknown = true
      if (!root || !asset || root.id !== cue.libraryRootId || ref.sourceRootId !== cue.sourceRootId || root.sourceRootId !== ref.sourceRootId || root.revision !== ref.rootRevision || row!.relative !== ref.relative || asset.fileRevision !== ref.fileRevision || asset.locationRevision !== ref.locationRevision || scan?.signature !== ref.signature) current = false }
    const ids = result?.tracks.map(item => item.assetReference.assetId) ?? []
    const uniqueIds = [...new Set(ids)]
    // 所有引用资产都已在当前库核出真实物理目录时，即使根/文件修订已变(unresolved)，其影响目录闭包仍完全确定；仅缺资产/未知目录才标 unknown，陈旧引用单记 stale。
    if (ids.length && !physical.size) unknown = true
    const stale = ids.length > 0 && !current
    const directory = parent(cue.item.relative)
    let alreadySplit = current && ids.length > 0 && uniqueIds.length === ids.length
    let wholeDiscMaster = false
    // 同目录整轨母带已切分识别：当单文件多轨 CUE 指向非曲序命名的整轨镜像，且同目录已存在 >= ceil(N*0.8) 个曲序分轨音频时，不再误报为未分轨。
    if (current && ids.length >= 2 && uniqueIds.length === 1 && physical.size === 1) {
      const imgAssetId = uniqueIds[0]!
      const imgDir = [...physical][0]!
      const imgRel = previous?.id === imgAssetId && typeof previous.value.row?.relative === 'string' ? previous.value.row.relative : ''
      if (imgRel && imgDir === directory && isWholeDiscImageFilename(basename(imgRel))) {
        wholeDiscMaster = true
        const siblingRows = directory === ''
          ? statement("SELECT relative FROM local_catalog_assets WHERE root_id=? AND instr(relative,'/')=0 AND id<>?").all(cue.libraryRootId, imgAssetId)
          : statement("SELECT relative FROM local_catalog_assets WHERE root_id=? AND relative>=? AND relative<? AND instr(substr(relative,?),'/')=0 AND id<>?").all(
              cue.libraryRootId, `${directory}/`, `${directory}0`, directory.length + 2, imgAssetId,
            )
        let splitSiblings = 0
        for (const sib of siblingRows) {
          if (typeof sib.relative === 'string' && isSplitTrackFilename(basename(sib.relative))) splitSiblings++
        }
        if (splitSiblings >= Math.max(2, Math.ceil(ids.length * 0.8))) {
          alreadySplit = true
        }
      }
    }
    return { rootId: cue.libraryRootId, directory, physical, unknown, stale, payload: JSON.stringify({ rootId: cue.libraryRootId, directory, relative: cue.item.relative, revision: hash(cue), status: cue.item.outcome === 'rejected' ? 'failed' : current ? 'ready' : 'unresolved', audioAssetIds: uniqueIds, alreadySplit, wholeDiscMaster }) }
  }
  install('mb_album_cue_row', (rowId, raw) => {
    const saved = operationCue ?? cueSnapshots.get(db)
    const value = saved?.barrier === operationStructureBarrier && sameAuthor(saved.author, initialAuthor) ? saved.snapshot?.payloads.get(Number(rowId)) : undefined
    return value ?? cached(JSON.stringify(['cue', rowId, raw]), () => decodeCue(raw).payload)
  })
  // 兼容只投影九字段的旧测试夹具；正式投影包含 genres 时同步读取，避免与 trackDetail 的 effective 失配。
  const hasGenresProjection = /\braw_genres\b/u.test(source.projectionSql) && /\beffective_genres\b/u.test(source.projectionSql)
  const projectedFields = hasGenresProjection ? [...fields, 'genres' as const] : fields
  const projectedSourceColumns = hasGenresProjection ? [...sourceColumns, 'raw_genres', 'effective_genres'] : sourceColumns
  const makeFact = (row: Record<string, unknown>, selected: string | null, scanning: string | null): LocalAlbumTrackFact => {
    // 原64KiB行预算只计原投影；聚合键、hash输入等派生重复项不能压缩合法原字段域。
    const sourceRow = Object.fromEntries(projectedSourceColumns.map(column => [column,row[column]]))
    codec.boundedRow(sourceRow); const rawMetadata = readProjectedLocalMetadata(row, 'raw'), metadata = readProjectedLocalMetadata(row, 'effective')
    const track = codec.track(sourceRow), asset = codec.asset({ id: row.asset_record_id, root_id: row.root_id, source_root_id: row.source_root_id, relative: row.relative, sha256: row.sha256, data: row.asset_data })
    const summary = { track, asset, metadata, versionTokens: codec.versionTokens(rawMetadata) }, scan = scanning ? JSON.parse(scanning) as { outcome: string; assetId: string; trackId: string; embedded: boolean; revision: string } | null : null
    const embedded = scan?.outcome === 'accepted' && scan.assetId === asset.id && scan.trackId === track.id && scan.embedded, available = selected !== null || !!embedded
    if (!dto.isLocalLibraryTrackSummary(summary) || !dto.isLocalMetadata(rawMetadata) || !isLocalAlbumPrivateRelative(row.relative)) return unavailable()
    return { relative: row.relative, summary, rawMetadata, hasArtwork: available, artworkRevision: available ? hash([selected, embedded ? scan!.revision : null]) : null, artworkState: available ? 'available' : 'unknown' }
  }
  // 代表行仍经原完整codec/字段/64-token预算；不把裸json_extract摘要当作已验证成员。
  install('mb_album_membership', (raw, rootId) => {
    if (typeof raw !== 'string' || typeof rootId !== 'string' || !roots.has(rootId)) return unavailable()
    const fact = makeFact(JSON.parse(raw) as Record<string, unknown>, null, null), root = roots.get(rootId)!.root
    if (fact.summary.asset.libraryRootId !== rootId || fact.summary.asset.sourceRootId !== root.sourceRootId || fact.summary.asset.rootRevision !== root.revision) return null
    const versions = [...new Set(fact.summary.versionTokens.filter(token => token.source === 'album' && (token.kind === 'edition' || token.kind === 'format')).map(token => token.raw))].sort()
    return hash(['album-membership-v1', fact.summary.track.id, fact.summary.track.assetId, fact.relative, fact.summary.asset.locationRevision, null, fact.rawMetadata.album?.trim() ?? '', versions])
  })
  function aggregate(name: string, type: 'hash' | 'artists' | 'consensus' | 'versions' | 'formats'): void {
    db.aggregate<number>(name, { start() { assertReadActive(); const key = ++serial; aggregates.set(key, type === 'hash' ? { hash: createHash('sha256') } : { values: [] }); return key }, step(key, value) {
      assertReadActive()
      const state = aggregates.get(key)!; if (type === 'hash') { if (value !== null) state.hash!.update(String(value)).update('\n'); return key }
      const values = type === 'versions' || type === 'formats' ? JSON.parse(String(value ?? '[]')) as string[] : typeof value === 'string' && value.trim() ? [value.trim()] : []
      if (!state.many) for (const item of values) if (!state.values!.includes(item)) { state.values!.push(item); if ((type === 'artists' && state.values!.length > 32) || (type === 'consensus' && state.values!.length > 1) || (type === 'versions' && state.values!.join(' · ').length > 512)) { state.many = true; state.values = []; break } }; return key
    }, result(key) { assertReadActive(); const state = aggregates.get(key)!; aggregates.delete(key); if (type === 'hash') return state.hash!.digest('hex'); if (type === 'artists') return JSON.stringify(state.many ? ['多位艺人'] : state.values); if (type === 'versions') return state.many ? '多个版本' : state.values!.join(' · ') || null; if (type === 'formats') return JSON.stringify(dto.LOCAL_ALBUM_AUDIO_FORMATS.filter(format => state.values!.includes(format))); return state.many ? null : state.values![0] ?? null } })
  }
  aggregate('mb_album_hash', 'hash'); aggregate('mb_album_artists', 'artists'); aggregate('mb_album_consensus', 'consensus'); aggregate('mb_album_versions', 'versions'); aggregate('mb_album_formats', 'formats')
  let projection = source.projectionSql
  const directoryGuard = (column: string): string => `(@hintDirectory IS NULL OR mb_album_parent(${column})=@hintDirectory)`
  function directorySql(text: string, directory: string, subtree = false): string {
    // SQL内置BINARY范围只选直属文件；多碟合并子树范围同时涵盖父目录及其子碟目录。
    for (const column of ['a.relative', 'c.relative', 'relative']) text = text.replaceAll(directoryGuard(column), directory === ''
      ? `instr(${column},'/')=0`
      : subtree
        ? `(${column}>=@hintPrefix AND ${column}<@hintUpper)`
        : `(${column}>=@hintPrefix AND ${column}<@hintUpper AND instr(substr(${column},length(@hintPrefix)+1),'/')=0)`)
    if (subtree && directory !== '') {
      text = text.replaceAll("(@hintDirectory IS NULL OR json_extract(value,'$.directory')=@hintDirectory)",
        "(@hintDirectory IS NULL OR json_extract(value,'$.directory')=@hintDirectory OR (json_extract(value,'$.directory')>=@hintPrefix AND json_extract(value,'$.directory')<@hintUpper))")
    } else {
      text = text.replaceAll('AND mb_release_parent(directory) IS NOT NULL', 'AND 0')
    }
    return rootScopedSql(text)
  }
  function rootScopedSql(text: string): string {
    for (const column of ['a.root_id', 'c.root_id', 'library_root_id']) text = text.replaceAll(`(@root IS NULL OR ${column}=@root)`, `${column}=@root`)
    return text
  }
  const sourceMarks = (membersOnly: boolean): string => `SELECT t.id,mb_album_source_ordinal(t.id) ordinal FROM local_catalog_tracks t
    JOIN local_catalog_assets a ON a.id=t.asset_id WHERE (@root IS NULL OR a.root_id=@root)
    AND ${directoryGuard('a.relative')}
    ${membersOnly ? "AND t.id IN(SELECT json_extract(value,'$.id') FROM json_each(@memberPage))" : ''}`
  // 每条guarded SQL只物化基础来源位置；完整字段仍由原raw/effective的COALESCE按需读取。
  // 无锚点的位置已经由NULL证明；缺失新增字段也不能触发无意义的完整字段回读。
  if (source.sourceLookup) { install('mb_album_source_ordinal', value => source.sourceLookup!(String(value))?.ordinal ?? null); install('mb_album_source_fields', value => { const found = source.sourceLookup!(String(value)); return found ? JSON.stringify(found.fields) : null }); const end = projection.indexOf('),candidates AS ('); if (end < 0) return unavailable(); projection = `WITH source_marks AS MATERIALIZED(${sourceMarks(false)}),source_full AS (SELECT id track_id,ordinal,CASE WHEN ordinal IS NOT NULL THEN mb_album_source_fields(id) END fields FROM source_marks),candidates AS (` + projection.slice(end + '),candidates AS ('.length) }
  const memberProjection = (): string => source.sourceLookup
    ? projection.replace(sourceMarks(false), sourceMarks(true)) : projection
  if(organized){if(!/^WITH\s/iu.test(projection))return unavailable();projection=projection.replace(/^WITH\s+(?:RECURSIVE\s+)?/iu,'WITH RECURSIVE ')}
  const packedBase = `json_object('id',t.id,'asset_id',t.asset_id,'data',t.data,'asset_record_id',a.id,'root_id',a.root_id,'source_root_id',a.source_root_id,'relative',a.relative,'sha256',a.sha256,'asset_data',a.data,${fields.flatMap(field => [`'raw_${field}',m.raw_${field}`, `'effective_${field}',m.effective_${field}`]).join(',')})`
  const packed = hasGenresProjection
    ? `json_object('id',t.id,'asset_id',t.asset_id,'data',t.data,'asset_record_id',a.id,'root_id',a.root_id,'source_root_id',a.source_root_id,'relative',a.relative,'sha256',a.sha256,'asset_data',a.data,${projectedFields.flatMap(field => [`'raw_${field}',m.raw_${field}`, `'effective_${field}',m.effective_${field}`]).join(',')})`
    : packedBase
  // 无 genres 曲目保持原 source_digest 字节一致，避免无谓失效既有专辑封面与移动端缓存。
  const sourceDigestInput = hasGenresProjection
    ? `CASE WHEN m.raw_genres IS NULL AND m.effective_genres IS NULL THEN ${packedBase} ELSE ${packed} END`
    : packedBase
  const factColumns = `t.id,t.asset_id,t.data,a.id asset_record_id,a.root_id,a.source_root_id,a.relative,a.sha256,a.data asset_data,${projectedFields.flatMap(field => [`m.raw_${field}`, `m.effective_${field}`]).join(',')}`
  const representativePacked = packed.replaceAll('t.', 'representative_track.').replaceAll('a.', 'representative_asset.').replaceAll('m.', 'representative_metadata.')
  const hasMembership = Boolean(scope.artworkInventory?.readPersistedProjected)
  const membershipExpression = `CASE WHEN i.edition_id IS NULL AND m.representative_track_id IS NOT NULL THEN
    (SELECT mb_album_membership(${representativePacked},i.root_id) FROM local_catalog_tracks representative_track
      JOIN local_catalog_assets representative_asset ON representative_asset.id=representative_track.asset_id
      JOIN source_metadata representative_metadata ON representative_metadata.id=representative_track.id
      WHERE representative_track.id=m.representative_track_id) ELSE NULL END`
  const membershipSql = hasMembership ? membershipExpression : 'NULL'
  const selection = hasTable('local_artwork_selections') ? `LEFT JOIN local_artwork_selections art ON art.edition_id=l.edition_id AND json_extract(art.data,'$.candidate') IS NOT NULL` : `LEFT JOIN (SELECT NULL edition_id,NULL data) art ON 0`
  const selectedRevision = `CASE WHEN art.data IS NOT NULL THEN json_array(l.edition_id,json_extract(art.data,'$.revision')) ELSE NULL END`
  // 复用同一次SQL已由原codec核过的相同位置；未覆盖或SQL NULL仍走原resolver。
  // JSON文本'null'必须原样复用，不能当作缺缓存；这里不解码或相信scan表的raw JSON。
  // 所有子查询仍在原SQLite连接/同一语句中执行；LIMIT 2保留原歧义哨兵，不持久缓存状态。
  // json_valid只保护定位用assetId提取；原codec仍按64KiB闭集校验全部direct.data。
  const scanLookup = (rootId: string, relative: string): string => codec.scanStateProjected ? `(SELECT mb_album_scan_projected(${rootId},${relative},
    scan_projection_state.data,(SELECT count(*) FROM (SELECT 1 FROM local_catalog_assets scan_projection_locator
      WHERE scan_projection_locator.root_id=${rootId} AND scan_projection_locator.relative=${relative} LIMIT 2)),
    scan_projection_asset.root_id,scan_projection_asset.relative)
    FROM (SELECT 1) scan_projection_anchor
    LEFT JOIN local_scan_file_state scan_projection_state ON scan_projection_state.library_root_id=${rootId} AND scan_projection_state.relative=${relative}
    LEFT JOIN local_catalog_assets scan_projection_asset ON scan_projection_asset.id=CASE WHEN json_valid(scan_projection_state.data) THEN json_extract(scan_projection_state.data,'$.assetId') END)`
    : `mb_album_scan(${rootId},${relative})`
  const scanFiles = hasTable('local_scan_file_state') ? `SELECT coalesce((SELECT e.scan_json FROM scan_evidence e
    WHERE e.root_id=local_scan_file_state.library_root_id AND e.relative=local_scan_file_state.relative LIMIT 1),
    ${scanLookup('local_scan_file_state.library_root_id','local_scan_file_state.relative')}) payload FROM local_scan_file_state WHERE mb_album_root(library_root_id)=1
    AND (@root IS NULL OR library_root_id=@root) AND ${directoryGuard('relative')}` : `SELECT NULL payload WHERE 0`
  const scanFor = (rootId: string, relative: string, assetId: string): string => hasTable('local_scan_file_state') ? `CASE WHEN EXISTS(SELECT 1 FROM local_scan_file_state f WHERE f.library_root_id=${rootId} AND f.relative=${relative})
    OR EXISTS(SELECT 1 FROM local_scan_file_state f WHERE f.asset_id=${assetId}) THEN ${scanLookup(rootId,relative)} ELSE NULL END` : `NULL`
  const memberScan = scanFor('s.root_id', 's.relative', 's.asset_record_id'), pageScan = scanFor('a.root_id', 'a.relative', 'a.id')
  const cueRows = hasTable('local_cue_sources') ? `SELECT rowid cue_rowid,library_root_id,relative,data FROM local_cue_sources WHERE rowid IN(SELECT max(rowid) FROM local_cue_sources
    WHERE (@root IS NULL OR library_root_id=@root) GROUP BY library_root_id,relative) AND mb_album_root(library_root_id)=1
    AND (@root IS NULL OR library_root_id=@root)` : `SELECT NULL cue_rowid,NULL library_root_id,NULL relative,NULL data WHERE 0`
  const cues = `SELECT value payload FROM json_each(@cuePayloads) WHERE @cuePayloads IS NOT NULL
    UNION ALL SELECT mb_album_cue_row(cue_rowid,data) payload FROM (${cueRows}) WHERE @cuePayloads IS NULL`
  // 十二标签先按原投影计算一次；完整track/asset与字段编码只进入digest，不穿过成员排序。
  // 详情再按当页真实ID取同一标签屏障和原行，不能用卡片汇总代替原facts。
  // 扫描证据按基础来源身份在关系展开前计算；窄行保留原resolver及完整payload。
  // 每个真实关系只计算一次分组键；三列屏障保留无关系行及全部活动关系，不提前分页。
  // 目录递归独立编译一次，避免 SQLite 为专辑成员、扫描、CUE 和名称反复展开同一棵树。
  const boundarySql = `${projection},
    source_audio AS MATERIALIZED(SELECT c.root_id,c.asset_record_id,mb_album_parent(c.relative) physical_directory
      FROM candidates c WHERE c.root_id=@root AND ${directoryGuard('c.relative')}),
    organization_paths(root_id,directory) AS(SELECT DISTINCT root_id,physical_directory FROM source_audio
      WHERE mb_album_organization(root_id)='artist' AND mb_album_directory_depth(physical_directory)<=64
      UNION SELECT root_id,mb_album_directory_parent(directory) FROM organization_paths WHERE directory<>''),
    organization_direct_audio AS(SELECT root_id,physical_directory,count(DISTINCT asset_record_id) direct_count
      FROM source_audio WHERE mb_album_organization(root_id)='artist' GROUP BY root_id,physical_directory),
    organization_directory_facts AS MATERIALIZED(SELECT p.root_id,p.directory physical_directory,mb_album_directory_parent(p.directory) parent_directory,
      coalesce(a.direct_count,0) direct_count,mb_album_directory_numbered(p.directory) numbered,
      mb_album_directory_kind(p.directory) directory_kind FROM organization_paths p LEFT JOIN organization_direct_audio a ON a.root_id=p.root_id AND a.physical_directory=p.directory),
    organization_siblings AS(SELECT root_id,parent_directory,sum(numbered) numbered_siblings,
      count(*)>=2 AND min(direct_count<=1 AND directory_kind='track') track_siblings FROM organization_directory_facts WHERE direct_count>0 GROUP BY root_id,parent_directory),
    organization_boundary_steps(root_id,physical_directory,directory,depth) AS(SELECT root_id,physical_directory,physical_directory,0
      FROM organization_directory_facts WHERE direct_count>0
      UNION ALL SELECT p.root_id,p.physical_directory,
        mb_album_boundary(p.root_id,p.directory,f.direct_count,coalesce(g.numbered_siblings,0),coalesce(g.track_siblings,0)),p.depth+1
      FROM organization_boundary_steps p JOIN organization_directory_facts f ON f.root_id=p.root_id AND f.physical_directory=p.directory
      LEFT JOIN organization_siblings g ON g.root_id=f.root_id AND g.parent_directory=f.parent_directory
      WHERE p.depth<64 AND mb_album_boundary(p.root_id,p.directory,f.direct_count,coalesce(g.numbered_siblings,0),coalesce(g.track_siblings,0))<>p.directory)
    SELECT physical_directory,min(directory) directory FROM organization_boundary_steps GROUP BY physical_directory`
  const operationBoundaries = new Map<string, { hint: string | null; directories: Map<string,string> }>()
  if (organized) install('mb_album_observed_boundary', (root, physical, hint) => {
    if (!operationBarrier || typeof root !== 'string' || !roots.has(root) || organizations.get(root)?.role !== 'artist'
      || typeof physical !== 'string' || (hint !== null && typeof hint !== 'string')) return unavailable()
    let index = operationBoundaries.get(root)
    if (!index || index.hint !== hint) {
      const directories = new Map<string,string>()
      for (const row of statement(boundarySql).iterate({ ...rootBindings(root), hintDirectory: hint })) {
        assertReadActive()
        if (typeof row.physical_directory !== 'string' || typeof row.directory !== 'string') return unavailable()
        directories.set(row.physical_directory,row.directory)
      }
      index = { hint, directories }
      operationBoundaries.set(root,index)
    }
    return index.directories.get(physical) ?? null
  })
  const organizedDirectory = (root: string, physical: string, fallback: string): string => organized
    ? `CASE mb_album_organization(${root}) WHEN 'album' THEN '' WHEN 'artist' THEN
      coalesce(mb_album_observed_boundary(${root},${physical},@hintDirectory),${fallback}) ELSE ${physical} END`
    : physical
  const sourceRowsSql = `source_rows AS ${organized ? 'MATERIALIZED' : ''}(SELECT t.id,a.id asset_record_id,a.root_id,a.relative,
      ${organizedDirectory('a.root_id','mb_album_parent(a.relative)','mb_album_parent(a.relative)')} directory,mb_album_sort(a.relative) sort_relative,
      m.raw_album,m.effective_artist,m.effective_album,m.effective_year,m.effective_albumArtist release_owner,m.effective_title release_title,
      mb_album_version(m.raw_title,m.raw_artist,m.raw_album) versions,
      mb_album_ordinal(m.effective_disc) source_disc,mb_album_ordinal(m.effective_track) source_track,mb_album_named(a.relative) track_named_audio,
      ${structureOnly ? 'NULL' : "mb_album_lyrics(t.id,a.root_id,json_extract(a.data,'$.fileRevision'))"} lyrics_presence,
      ${structureOnly ? 'NULL' : "mb_album_lyrics_checked(t.id,a.root_id,json_extract(a.data,'$.fileRevision'))"} lyrics_checked,
      mb_album_fact_digest(${sourceDigestInput}) source_digest FROM source_metadata m CROSS JOIN local_catalog_tracks t ON t.id=m.id CROSS JOIN local_catalog_assets a ON a.id=t.asset_id)`
  const eventDirectory = (root: string, directory: string): string =>
    organizedDirectory(root,directory,`mb_album_event_boundary(${root},${directory})`)
  const buildFactsSql = (membership: string): string => `${projection},
    source_metadata AS MATERIALIZED(SELECT c.id,${projectedFields.flatMap(field => [`c.raw_${field}`, `c.effective_${field}`]).join(',')} FROM candidates c WHERE mb_album_root(c.root_id)=1
      AND (@root IS NULL OR c.root_id=@root) AND ${directoryGuard('c.relative')}),
    ${sourceRowsSql},
    scan_evidence AS MATERIALIZED(SELECT s.*,${memberScan} scan_json FROM source_rows s),
    release_candidates AS MATERIALIZED(
      SELECT root_id,directory FROM scan_evidence
      WHERE directory<>'' AND coalesce(mb_album_organization(root_id),'catalog')='catalog'
      GROUP BY root_id,directory HAVING count(*) BETWEEN 2 AND 200
        AND min(coalesce(raw_album,''))<>max(coalesce(raw_album,''))
        AND sum(length(relative)+length(coalesce(raw_album,''))+length(coalesce(effective_artist,''))+
          length(coalesce(release_owner,''))+length(coalesce(release_title,''))+length(versions))<=262144),
    release_plans AS MATERIALIZED(
      SELECT s.root_id,s.directory,mb_release_plan(s.directory,json_group_array(json_array(
        s.relative,s.raw_album,s.effective_artist,s.release_owner,s.source_track,s.source_disc,s.release_title,s.versions))) plan,
        CASE WHEN sum(mb_release_backup_row(s.relative,s.raw_album,s.source_track)) BETWEEN 1 AND 8
          AND count(*)-sum(mb_release_backup_row(s.relative,s.raw_album,s.source_track))>=4 THEN 1 ELSE 0 END has_backup_split
      FROM release_candidates r JOIN scan_evidence s ON s.root_id=r.root_id AND s.directory=r.directory
      GROUP BY s.root_id,s.directory
      HAVING max(EXISTS(SELECT 1 FROM local_catalog_edition_tracks et WHERE et.track_id=s.id AND json_extract(et.data,'$.active')=1))=0
        AND max(EXISTS(SELECT 1 FROM local_catalog_overrides ov WHERE ov.track_id=s.id))=0),
    multidisc_dirs AS MATERIALIZED(
      SELECT root_id,directory,mb_release_parent(directory) release_parent,mb_release_disc(directory) release_disc
      FROM scan_evidence
      WHERE directory<>'' AND coalesce(mb_album_organization(root_id),'catalog')='catalog'
        AND mb_release_parent(directory) IS NOT NULL
      GROUP BY root_id,directory
      HAVING count(*) BETWEEN 1 AND 200
        AND max(EXISTS(SELECT 1 FROM local_catalog_edition_tracks et WHERE et.track_id=scan_evidence.id AND json_extract(et.data,'$.active')=1))=0
        AND max(EXISTS(SELECT 1 FROM local_catalog_overrides ov WHERE ov.track_id=scan_evidence.id))=0
        AND sum(length(relative)+length(coalesce(raw_album,''))+length(coalesce(effective_artist,''))+
          length(coalesce(release_owner,''))+length(coalesce(release_title,''))+length(versions))<=262144),
    multidisc_parents AS MATERIALIZED(
      SELECT root_id,release_parent FROM multidisc_dirs
      GROUP BY root_id,release_parent
      HAVING count(*) BETWEEN 2 AND 32 AND count(DISTINCT release_disc)=count(*)),
    multidisc_dir_evidence AS MATERIALIZED(
      SELECT d.root_id,d.release_parent,d.directory,d.release_disc,
        json_group_array(json_array(s.relative,s.raw_album,s.effective_artist,s.release_owner,s.source_track,s.source_disc,s.release_title,s.versions)) evidence
      FROM multidisc_parents p
      JOIN multidisc_dirs d ON d.root_id=p.root_id AND d.release_parent=p.release_parent
      JOIN scan_evidence s ON s.root_id=d.root_id AND s.directory=d.directory
      GROUP BY d.root_id,d.release_parent,d.directory,d.release_disc),
    multidisc_plans AS MATERIALIZED(
      SELECT root_id,release_parent,
        mb_multidisc_plan(release_parent,json_group_array(json_object('directory',directory,'discNumber',release_disc,'rows',json(evidence)))) multi_plan
      FROM multidisc_dir_evidence
      GROUP BY root_id,release_parent),
    prepared AS(SELECT s.*,l.id relation_id,l.data relation_data,l.edition_id,
      CASE WHEN coalesce(r.has_backup_split,0)=1 AND mb_release_backup_row(s.relative,s.raw_album,s.source_track)=1 THEN NULL ELSE r.plan END plan,
      mp.multi_plan,mp.release_parent multi_parent,
      CASE WHEN mp.multi_plan IS NOT NULL AND l.edition_id IS NULL THEN mp.release_parent ELSE s.directory END album_directory,
      CASE WHEN mp.multi_plan IS NOT NULL AND l.edition_id IS NULL THEN mb_release_key(s.root_id,mp.release_parent,json_extract(mp.multi_plan,'$.title'))
        WHEN (CASE WHEN coalesce(r.has_backup_split,0)=1 AND mb_release_backup_row(s.relative,s.raw_album,s.source_track)=1 THEN NULL ELSE r.plan END) IS NOT NULL AND l.edition_id IS NULL
          THEN mb_release_key(s.root_id,s.directory,json_extract(r.plan,'$.title'))
        ELSE mb_album_key(s.root_id,l.edition_id,s.directory,s.raw_album,s.versions) END album_key,
      ${selectedRevision} selected_revision,
      CASE WHEN l.data IS NOT NULL THEN json_extract(l.data,'$.disc')
        WHEN mp.multi_plan IS NOT NULL THEN mb_release_disc(s.directory)
        WHEN s.source_disc IS NOT NULL THEN s.source_disc
        WHEN (CASE WHEN coalesce(r.has_backup_split,0)=1 AND mb_release_backup_row(s.relative,s.raw_album,s.source_track)=1 THEN NULL ELSE r.plan END) IS NOT NULL
          AND json_extract(r.plan,'$.discFromAlbumTag')=1 THEN mb_release_album_disc(s.raw_album)
        ELSE s.source_disc END disc,
      CASE WHEN l.data IS NOT NULL THEN json_extract(l.data,'$.trackNumber') ELSE s.source_track END track_number,
      json_extract(l.data,'$.sequence') relation_sequence
      FROM scan_evidence s LEFT JOIN release_plans r ON r.root_id=s.root_id AND r.directory=s.directory
      LEFT JOIN multidisc_plans mp ON mp.root_id=s.root_id AND mp.release_parent=mb_release_parent(s.directory) AND mp.multi_plan IS NOT NULL
      LEFT JOIN local_catalog_edition_tracks l ON l.track_id=s.id AND json_extract(l.data,'$.active')=1 ${selection}),
    member_evidence AS MATERIALIZED(SELECT id,asset_record_id,root_id,directory,album_directory,sort_relative,raw_album,
      CASE WHEN multi_plan IS NOT NULL AND json_extract(multi_plan,'$.owner') IS NOT NULL THEN json_extract(multi_plan,'$.owner')
        WHEN multi_plan IS NULL AND plan IS NOT NULL AND json_extract(plan,'$.owner') IS NOT NULL THEN json_extract(plan,'$.owner')
        WHEN instr(effective_artist,'.')>0 THEN mb_release_artist(relative,effective_artist,release_owner)
        ELSE effective_artist END effective_artist,
      coalesce(json_extract(multi_plan,'$.title'),json_extract(plan,'$.title'),effective_album) effective_album,effective_year,
      coalesce(json_extract(multi_plan,'$.versions'),json_extract(plan,'$.versions'),versions) versions,
      mb_album_track_formats(relative,raw_album,versions) audio_formats,
      relation_id,edition_id,album_key,disc,track_number,relation_sequence,track_named_audio,lyrics_presence,lyrics_checked,
      coalesce(selected_revision IS NOT NULL OR json_extract(scan_json,'$.outcome')='accepted' AND json_extract(scan_json,'$.assetId')=asset_record_id AND json_extract(scan_json,'$.trackId')=id AND json_extract(scan_json,'$.embedded')=1,0) has_artwork,
      mb_album_fact_digest(json_array(source_digest,json(relation_data),selected_revision,json(scan_json))) member_digest FROM prepared),
    members AS MATERIALIZED(SELECT id,asset_record_id,root_id,directory,album_directory,raw_album,effective_artist,effective_album,effective_year,versions,audio_formats,
      relation_id,edition_id,album_key,disc,track_number,track_named_audio,has_artwork,member_digest,lyrics_presence,lyrics_checked,
      ROW_NUMBER() OVER(PARTITION BY album_key ORDER BY coalesce(disc,1000001),coalesce(track_number,1000001),coalesce(relation_sequence,1000001),sort_relative,id) sequence FROM member_evidence),
    directories AS(SELECT root_id,directory,count(DISTINCT album_key) n,max(edition_id IS NOT NULL) has_edition,min(album_key) only_key FROM members GROUP BY root_id,directory),
    scan_files AS MATERIALIZED(${scanFiles}),
    rejected AS(SELECT json_extract(payload,'$.rootId') root_id,${eventDirectory("json_extract(payload,'$.rootId')","mb_album_parent(json_extract(payload,'$.relative'))")} directory,json_extract(payload,'$.relative') relative,json_extract(payload,'$.revision') revision,json_extract(payload,'$.metadataFailed') metadata_issue FROM scan_files WHERE json_extract(payload,'$.outcome')='rejected'),
    cue_facts AS MATERIALIZED(${cues}),
    cue_members AS(SELECT DISTINCT json_extract(c.payload,'$.rootId') root_id,${organized ? "CASE WHEN mb_album_organization(m.root_id) IN ('artist','album') THEN m.directory ELSE json_extract(c.payload,'$.directory') END" : "json_extract(c.payload,'$.directory')"} directory,m.album_key,c.payload FROM cue_facts c CROSS JOIN json_each(c.payload,'$.audioAssetIds') a CROSS JOIN members m WHERE m.root_id=json_extract(c.payload,'$.rootId') AND m.asset_record_id=a.value),
    cue_whole_disc_assets AS(SELECT m.album_key,count(DISTINCT m.id) whole_disc_tracks,max(coalesce(json_extract(c.payload,'$.alreadySplit'),0)) has_split_whole_disc FROM cue_facts c CROSS JOIN json_each(c.payload,'$.audioAssetIds') a JOIN members m ON m.root_id=json_extract(c.payload,'$.rootId') AND m.asset_record_id=a.value WHERE coalesce(json_extract(c.payload,'$.wholeDiscMaster'),0)=1 GROUP BY m.album_key),
    cue_fallback AS(SELECT json_extract(c.payload,'$.rootId') root_id,${eventDirectory("json_extract(c.payload,'$.rootId')","json_extract(c.payload,'$.directory')")} directory,c.payload FROM cue_facts c WHERE NOT EXISTS(SELECT 1 FROM cue_members x WHERE x.payload=c.payload)),
    fallback_events AS(SELECT root_id,directory,revision,metadata_issue,0 cue_unsplit,0 name_failed,CASE WHEN metadata_issue THEN json_object('kind','metadata-read-failed','relative',relative) ELSE NULL END issue_json FROM rejected
      UNION ALL SELECT root_id,directory,json_extract(payload,'$.revision'),0,NOT json_extract(payload,'$.alreadySplit'),0,json_object('kind','cue','relative',json_extract(payload,'$.relative'),'status',json_extract(payload,'$.status')) FROM cue_fallback),
    directory_events AS(SELECT f.root_id,f.directory,CASE WHEN d.n=1 AND d.has_edition=0 THEN d.only_key ELSE mb_album_key(f.root_id,NULL,f.directory,'','[]') END album_key,f.revision,f.metadata_issue,f.cue_unsplit,f.name_failed,f.issue_json FROM fallback_events f LEFT JOIN directories d ON d.root_id=f.root_id AND d.directory=f.directory),
    names AS(SELECT json_extract(value,'$.rootId') root_id,${eventDirectory("json_extract(value,'$.rootId')","json_extract(value,'$.directory')")} directory,json_extract(value,'$.revision') revision FROM json_each(@names) WHERE json_extract(value,'$.state')='failed' AND mb_album_root(json_extract(value,'$.rootId'))=1
      AND (@root IS NULL OR json_extract(value,'$.rootId')=@root) AND (@hintDirectory IS NULL OR json_extract(value,'$.directory')=@hintDirectory)),
    name_events AS(SELECT DISTINCT n.root_id,n.directory,m.album_key,n.revision,0 metadata_issue,0 cue_unsplit,1 name_failed,json_object('kind','name-enhancement-failed','revision',n.revision) issue_json FROM names n JOIN members m ON m.root_id=n.root_id AND (m.directory=n.directory OR m.album_directory=n.directory)
      UNION ALL SELECT n.root_id,n.directory,mb_album_key(n.root_id,NULL,n.directory,'','[]'),n.revision,0,0,1,json_object('kind','name-enhancement-failed','revision',n.revision) FROM names n WHERE NOT EXISTS(SELECT 1 FROM members m WHERE m.root_id=n.root_id AND (m.directory=n.directory OR m.album_directory=n.directory))),
    events AS(SELECT * FROM directory_events UNION ALL SELECT root_id,directory,album_key,json_extract(payload,'$.revision'),0,NOT json_extract(payload,'$.alreadySplit'),0,json_object('kind','cue','relative',json_extract(payload,'$.relative'),'status',json_extract(payload,'$.status')) FROM cue_members UNION ALL SELECT * FROM name_events),
    seeds AS(SELECT album_key,root_id,edition_id,CASE WHEN edition_id IS NULL THEN album_directory ELSE NULL END directory,mb_album_trim(raw_album) raw_album FROM members UNION ALL SELECT album_key,root_id,NULL,directory,'' FROM events),
    identities AS(SELECT album_key,root_id,max(edition_id) edition_id,CASE WHEN max(edition_id) IS NOT NULL THEN NULL ELSE min(directory) END directory,max(raw_album) raw_album FROM seeds GROUP BY album_key),
    member_summary AS(SELECT album_key,count(*) track_count,count(DISTINCT id) distinct_tracks,mb_album_artists(effective_artist ORDER BY sequence) artists,mb_album_consensus(effective_album) album_title,mb_album_consensus(effective_year) year,mb_album_versions(versions ORDER BY sequence) version_label,mb_album_formats(audio_formats) audio_formats,max(has_artwork) has_artwork,max(track_named_audio) track_named_audio,CASE WHEN max(lyrics_presence=1)=1 THEN 1 ELSE min(lyrics_presence) END lyrics_presence,sum(lyrics_presence=1) missing_tracks,sum(lyrics_presence=0) unchecked_tracks,max(lyrics_checked) checked_at,
      min(CASE WHEN sequence=1 THEN id END) representative_track_id,mb_album_hash(member_digest ORDER BY sequence) fingerprint FROM members GROUP BY album_key),
    event_summary AS(SELECT album_key,max(metadata_issue) metadata_issue,max(cue_unsplit) cue_unsplit,max(name_failed) name_failed,mb_album_hash(json_array(directory,revision,metadata_issue,cue_unsplit,name_failed) ORDER BY directory,revision) fingerprint FROM events GROUP BY album_key),
    group_facts AS MATERIALIZED(SELECT i.*,coalesce(m.track_count,0) track_count,coalesce(m.distinct_tracks,0) distinct_tracks,CASE WHEN i.edition_id IS NULL AND mb_album_organization(i.root_id) IN ('artist','album') AND coalesce(m.artists,'[]')='[]' AND mb_album_artist_fallback(i.root_id)<>'' THEN json_array(mb_album_artist_fallback(i.root_id)) ELSE coalesce(m.artists,'[]') END artists,
      CASE WHEN i.edition_id IS NOT NULL THEN json_extract(ed.data,'$.title') WHEN mb_album_organization(i.root_id)='album' THEN coalesce(m.album_title,nullif(mb_album_root_name(i.root_id),''),'来源目录') WHEN i.directory='' THEN CASE WHEN coalesce(m.track_count,0)>0 THEN '散落音频' ELSE '根目录待处理记录' END ELSE coalesce(m.album_title,CASE WHEN mb_album_organization(i.root_id)='artist' THEN NULL ELSE nullif(i.raw_album,'') END,nullif(mb_album_basename(i.directory),''),'来源目录') END title,m.year,
      coalesce(nullif(json_extract(ed.data,'$.edition'),''),m.version_label) version_label,
      coalesce(m.audio_formats,'[]') audio_formats,
      CASE WHEN coalesce(e.cue_unsplit,0)=1 AND coalesce(m.track_count,0)>0 THEN 'whole-disc-unsplit'
        WHEN coalesce(w.whole_disc_tracks,0)>0 AND coalesce(w.whole_disc_tracks,0)=coalesce(m.track_count,0) AND coalesce(w.has_split_whole_disc,0)=1 THEN 'whole-disc-split'
        WHEN mb_album_studio_master(
          CASE WHEN i.edition_id IS NOT NULL THEN json_extract(ed.data,'$.title') WHEN mb_album_organization(i.root_id)='album' THEN coalesce(m.album_title,nullif(mb_album_root_name(i.root_id),''),'来源目录') WHEN i.directory='' THEN CASE WHEN coalesce(m.track_count,0)>0 THEN '散落音频' ELSE '根目录待处理记录' END ELSE coalesce(m.album_title,CASE WHEN mb_album_organization(i.root_id)='artist' THEN NULL ELSE nullif(i.raw_album,'') END,nullif(mb_album_basename(i.directory),''),'来源目录') END,
          coalesce(nullif(json_extract(ed.data,'$.edition'),''),m.version_label),
          i.directory
        )=1 THEN 'studio-master'
        ELSE NULL END master_kind,
      coalesce(m.has_artwork,0) source_has_artwork,coalesce(e.metadata_issue,0) metadata_issue,coalesce(e.cue_unsplit,0) cue_unsplit,coalesce(e.name_failed,0) name_failed,
      mb_album_digest(json_array(i.album_key,i.root_id,mb_album_root_view(i.root_id),json(ed.data),m.fingerprint,e.fingerprint,mb_album_organization_revision(i.root_id))) artwork_source_revision,
      i.directory='' AND coalesce(m.track_count,0)>0 AND coalesce(mb_album_organization(i.root_id),'')<>'album' loose_audio,coalesce(m.track_named_audio,0) track_named_audio,
      CASE WHEN mb_album_online(i.root_id)=1 THEN coalesce(m.lyrics_presence,0) ELSE 0 END lyrics_presence,
      coalesce(m.track_count,0)>0 AND m.lyrics_presence=1 missing_lyrics,
      coalesce(m.missing_tracks,0) missing_tracks,coalesce(m.unchecked_tracks,0) unchecked_tracks,m.checked_at checked_at,
      m.representative_track_id,${membership} membership_digest,
      mb_album_digest(CASE WHEN mb_album_organization_revision(i.root_id) IS NULL THEN json_array(mb_album_root_view(i.root_id),json(ed.data),m.fingerprint,e.fingerprint,m.lyrics_presence,@lyricsRevision) ELSE json_array(mb_album_root_view(i.root_id),json(ed.data),m.fingerprint,e.fingerprint,m.lyrics_presence,@lyricsRevision,mb_album_organization_revision(i.root_id)) END) revision,
      mb_album_root_label(i.root_id) source_label,mb_album_online(i.root_id) online FROM identities i LEFT JOIN local_catalog_editions ed ON ed.id=i.edition_id LEFT JOIN member_summary m ON m.album_key=i.album_key LEFT JOIN event_summary e ON e.album_key=i.album_key LEFT JOIN cue_whole_disc_assets w ON w.album_key=i.album_key)
  `
  const factsSql = buildFactsSql(membershipSql)
  const artworkOverlay = (base: string, where = '1'): string => `artwork_observations AS(SELECT json_extract(value,'$.albumKey') album_key,json_extract(value,'$.rootId') root_id,json_extract(value,'$.state') state FROM json_each(@artwork)),
    artwork_states AS MATERIALIZED(SELECT b.*,coalesce(mb_album_artwork_state(b.album_key,b.root_id,b.edition_id,b.representative_track_id,b.membership_digest),o.state) current_artwork_state FROM ${base} b
      LEFT JOIN artwork_observations o ON o.album_key=b.album_key AND o.root_id=b.root_id AND b.online=1 WHERE ${where}),
    groups AS MATERIALIZED(SELECT s.*,CASE WHEN current_artwork_state='missing' THEN 0 WHEN current_artwork_state='available' THEN 1 ELSE source_has_artwork END has_artwork,
      online=1 AND coalesce(current_artwork_state='missing',0) missing_artwork FROM artwork_states s)`
  const sql = `${factsSql},${artworkOverlay('group_facts')}`
  const bindings = { sourceRaw: source.sourceRaw ?? '[]', root: null as string | null, hintDirectory: null as string | null,
    hintPrefix: null as string | null, hintUpper: null as string | null, cuePayloads: null as string | null,
    names: JSON.stringify(names), artwork: JSON.stringify(observations), lyricsRevision: scope.lyricsInventory?.revision() ?? null }
  const coverageRoot = (rootId: string | null): string | null => rootId ?? (roots.size === 1 ? roots.keys().next().value! : null)
  const rootBindings = (rootId: string | null) => ({ ...bindings, root: coverageRoot(rootId) })
  // 原sourceLookup替换后不再需要sourceRaw参数；此处只有可信作者组装的固定参数集合。
  function statement(text: string) {
    const saved = statements.get(text)
    if (saved) { statements.delete(text); statements.set(text, saved); return saved }
    const value = db.prepare(text); value.setAllowUnknownNamedParameters(true)
    const bytes = Buffer.byteLength(text)
    while (statements.size && (statements.size >= 32 || statementBytes + bytes > 1024 * 1024)) {
      const oldest = statements.keys().next().value!; statementBytes -= Buffer.byteLength(oldest); statements.delete(oldest)
    }
    if (bytes <= 1024 * 1024) { statements.set(text, value); statementBytes += bytes }
    return value
  }
  // scope.revision由原Owner组合Source/catalog/scan/作者修订；全部roots/私有观测仍逐次完整绑定。
  const scopeFingerprint = (): string => {
    const original=[scope.revision,scope.roots,names,observations,source.projectionSql,source.sourceRaw??null,!!source.sourceLookup,
      ...(scope.artworkInventory ? [scope.artworkInventory.revision()] : [])]
    return hash(organizationFacts.length?[...original,organizationFacts]:original)
  }
  const initialScope = scopeFingerprint()
  let startupPlan: string | undefined, startupMembershipPlan: string | undefined
  // 不含连接水位、函数身份或封面库存；根在线状态和歌词仍属于结构，必须精确匹配。
  function compactStartupScope(withMembership = hasMembership): string {
    const lyricsRevision = scope.lyricsInventory?.revision() ?? null
    if (lyricsRevision !== null && !opaque(lyricsRevision)) return unavailable()
    const plan = withMembership
      ? (startupMembershipPlan ??= hash([COMPACT_STARTUP_IMPLEMENTATION, structureOnly, compactGroupSql(true)]))
      : (startupPlan ??= hash([COMPACT_STARTUP_IMPLEMENTATION, structureOnly, compactGroupSql(false)]))
    return hash([plan, scope.revision, scope.roots, names, organizationFacts,
      source.projectionSql, source.sourceRaw ?? null, !!source.sourceLookup, lyricsRevision])
  }
  let lastStructureBarrier = '', lastScanBase = ''
  let lastScanPoint: LocalAlbumScanPoint | undefined
  function readBarrier(): string {
    assertReadActive()
    const installed = installedAuthors.get(db)
    if (scopeFingerprint() !== initialScope || !sameAuthor(initialAuthor, readAuthor()) || !installed
      || installed.scope !== initialScope || !sameAuthor(installed.author, initialAuthor)
      || installed.inventory !== scope.lyricsInventory || installed.artworkInventory !== scope.artworkInventory) return changed()
    const lyricsRevision = scope.lyricsInventory?.revision() ?? null
    if (lyricsRevision !== null && !opaque(lyricsRevision)) return unavailable()
    bindings.lyricsRevision = lyricsRevision
    const changes = statement('SELECT total_changes() changes').get()?.changes
    const dataVersion = statement('PRAGMA data_version').get()?.data_version
    const schemaVersion = statement('PRAGMA schema_version').get()?.schema_version
    if (![changes, dataVersion, schemaVersion].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return unavailable()
    lastObservationPoint = observationPoint({changes:Number(changes),version:Number(dataVersion),schema:Number(schemaVersion),transaction:db.isTransaction})
    const observationAuthorCurrent = currentObservationHistory(db,source.observationHistory,lastObservationPoint) !== undefined
    // 结构不依赖资源库存/临时读图观测；主库全部物理水位、Source、根、组织、名称和歌词仍完整绑定。
    lastStructureBarrier = hash([scope.revision, scope.roots, names, organizationFacts, source.projectionSql, source.sourceRaw ?? null,
      lyricsRevision, changes, dataVersion, schemaVersion, db.isTransaction,observationAuthorCurrent])
    lastScanBase = hash([scope.roots,names,organizationFacts,source.projectionSql,source.sourceRaw ?? null,lyricsRevision,observationAuthorCurrent])
    // 隔离只读事务只消费原Owner队列证明；普通写事务仍不能发布或借用跨帧路径。
    const readonlyActor = localAlbumScanScopeOrigin(scope)?.readonlyActor === true && statement('PRAGMA query_only').get()?.query_only === 1
    lastScanPoint = db.isTransaction && !readonlyActor ? undefined : {changes:Number(changes),version:Number(dataVersion),schema:Number(schemaVersion)}
    return hash([initialScope, lyricsRevision, changes, dataVersion, schemaVersion, db.isTransaction,observationAuthorCurrent])
  }
  // 精确页与一个完整有序键索引共用原4MiB；索引仅含纯输出，不保存权限、FD或图片。
  const QUERY_PAGE_MAX_BYTES = 4 * 1024 * 1024
  interface QueryIndex { key: string; keys: readonly string[]; counts: string; offsets?: readonly number[]; total: number; bytes: number; structureBarrier?: string }
  const queryPages = new Map<string, string>()
  let queryIndex: QueryIndex | undefined, operationQueryIndex: QueryIndex | undefined
  let queryPageBytes = 0, queryPageBarrier = ''
  const queryBytes = (): number => queryPageBytes + (queryIndex?.bytes ?? 0)
  let queryPageLyricsInventory = scope.lyricsInventory, queryPageArtworkInventory = scope.artworkInventory
  function evictQueryPage(): number {
    const oldest = queryPages.keys().next().value!, value = queryPages.get(oldest)!
    const bytes = Buffer.byteLength(oldest) + Buffer.byteLength(value)
    queryPages.delete(oldest); queryPageBytes -= bytes; return bytes
  }
  function clearQueryPages(code: 'READ_BARRIER_CHANGED' | 'READ_BARRIER_FAILED' | 'READ_FAILED', preserveStructureIndex = false): void {
    if (!queryPages.size && !queryIndex) return
    const started = performance.now(), count = queryPages.size, bytes = queryBytes()
    queryPages.clear(); queryPageBytes = 0; if (!preserveStructureIndex) queryIndex = undefined
    logLibraryOperation('cache', 'albums.query-page.evict', 'complete', { code, count, bytes, elapsedMs: performance.now() - started })
  }
  function retainQueryPage(key: string, result: dto.LocalAlbumPage): void {
    assertReadActive()
    const started = performance.now(), raw = JSON.stringify(result), bytes = Buffer.byteLength(key) + Buffer.byteLength(raw)
    const reserved = operationQueryIndex?.bytes ?? queryIndex?.bytes ?? 0
    let removed = 0, removedBytes = 0
    while (queryPages.size && (queryPages.size >= 8 || queryPageBytes + reserved + bytes > QUERY_PAGE_MAX_BYTES)) {
      removedBytes += evictQueryPage(); removed++
    }
    if (reserved + bytes <= QUERY_PAGE_MAX_BYTES) { queryPages.set(key, raw); queryPageBytes += bytes }
    if (removed) logLibraryOperation('cache', 'albums.query-page.evict', 'complete', { code: 'CAPACITY', count: removed, bytes: removedBytes, elapsedMs: performance.now() - started })
  }
  function retainQueryIndex(value: QueryIndex): void {
    assertReadActive()
    while (queryPages.size && queryPageBytes + value.bytes > QUERY_PAGE_MAX_BYTES) evictQueryPage()
    queryIndex = value
  }
  let operationBarrier = '', operationStructureBarrier = '', operationScanBase = ''
  let operationScanPoint: LocalAlbumScanPoint | undefined
  let operationStartupPoint: CompactStartupPoint | undefined
  let operationMembership: ReturnType<typeof createLocalAlbumArtworkMembershipIssuer> | undefined
  let operationCompact: CompactEntry | undefined, operationCue: CueEntry | undefined
  let operationCompactOrder: { snapshot: CompactSnapshot; order: CompactOrder } | undefined
  function scanCacheOrigin(): ScanCacheOrigin | undefined {
    const origin=localAlbumScanScopeOrigin(scope)
    return origin&&operationScanPoint ? {origin,point:operationScanPoint,base:operationScanBase}:undefined
  }
  function run<T>(action: () => T): T {
    noteSqlTiming('sql.run.enter', 'begin')
    let failureCode: 'READ_BARRIER_CHANGED' | 'READ_BARRIER_FAILED' | 'READ_FAILED' = 'READ_BARRIER_FAILED'
    try {
      operationBarrier = readBarrier()
      operationObservationPoint = lastObservationPoint
      failureCode = 'READ_FAILED'
      operationStructureBarrier = lastStructureBarrier
      operationScanBase=lastScanBase;operationScanPoint=lastScanPoint
      operationStartupPoint = compactStartupPoint(db)
      if (operationScanPoint && scope.artworkInventory?.readPersistedProjected) operationMembership = createLocalAlbumArtworkMembershipIssuer(db, operationScanPoint, scope.artworkInventory)
      if (queryPageBarrier !== operationBarrier || queryPageLyricsInventory !== scope.lyricsInventory || queryPageArtworkInventory !== scope.artworkInventory) {
        clearQueryPages('READ_BARRIER_CHANGED', queryIndex?.structureBarrier === operationStructureBarrier); queryPageBarrier = operationBarrier
        queryPageLyricsInventory = scope.lyricsInventory; queryPageArtworkInventory = scope.artworkInventory
      }
      if (memberLocations && memberLocations.barrier !== operationBarrier) memberLocations = undefined
      const saved = derivedSnapshots.get(db)
      if (saved && (saved.barrier !== operationBarrier || !sameAuthor(saved.author, initialAuthor) || saved.inventory !== scope.lyricsInventory || saved.artworkInventory !== scope.artworkInventory)) derivedSnapshots.delete(db)
      const compact = compactSnapshots.get(db)
      if (compact && (compact.barrier !== operationStructureBarrier || !sameAuthor(compact.author, initialAuthor) || compact.inventory !== scope.lyricsInventory || compact.artworkInventory !== scope.artworkInventory)) {
        // 只输出闭集失效原因与物理计数；不记录根、路径、标签或作者内容。
        const physical = { ...(compact.scan ? { count: compact.scan.point.changes } : {}),
          ...(operationScanPoint ? { total: operationScanPoint.changes } : {}) }
        if (compact.barrier !== operationStructureBarrier) logLibraryOperation('cache','albums.compact-invalidate','skipped',{code:'STRUCTURE_CHANGED',...physical})
        if (!sameAuthor(compact.author,initialAuthor)) logLibraryOperation('cache','albums.compact-invalidate','skipped',{code:'AUTHOR_CHANGED',...physical})
        if (compact.inventory !== scope.lyricsInventory) logLibraryOperation('cache','albums.compact-invalidate','skipped',{code:'LYRICS_INVENTORY_CHANGED',...physical})
        if (compact.artworkInventory !== scope.artworkInventory) logLibraryOperation('cache','albums.compact-invalidate','skipped',{code:'ARTWORK_INVENTORY_CHANGED',...physical})
        if(!advanceScanCompact(compact)) {
          logLibraryOperation('cache','albums.compact-invalidate','complete',{code:'FULL_REBUILD_REQUIRED',...physical})
          compactSnapshots.delete(db)
        }
      }
      const cue = cueSnapshots.get(db)
      if (cue && (cue.barrier !== operationStructureBarrier || !sameAuthor(cue.author, initialAuthor))) cueSnapshots.delete(db)
      restoreStartupCompact()
      const result = action()
      failureCode = 'READ_BARRIER_FAILED'
      if (readBarrier() !== operationBarrier) { failureCode = 'READ_BARRIER_CHANGED'; return changed() }
      assertReadActive()
      // 脏目录重建只在本次读取内可见；完整末屏障成功后一次发布，失败不留下半成品。
      if (operationCompact) compactSnapshots.set(db, operationCompact)
      if (operationCue) cueSnapshots.set(db, operationCue)
      if (operationQueryIndex) retainQueryIndex(operationQueryIndex)
      if (operationCompactOrder) {
        const published = compactSnapshots.get(db)
        if (published && published.barrier === operationStructureBarrier && published.snapshot === operationCompactOrder.snapshot) {
          published.mobileOrder = operationCompactOrder.order
        }
      }
      publishCompactStartupWitness()
      return result
    } catch (error) {
      let failure = error, retain = false
      const rejectedClaim = error instanceof LocalAlbumReadError && artworkClaimMismatches.delete(error)
      const rejectedInput = error instanceof LocalAlbumReadError && error.code === 'INVALID_REQUEST'
      if ((rejectedClaim || rejectedInput) && operationBarrier) {
        // 请求修订不匹配或输入参数拒绝本身不是信任证明；拒绝路径也必须重新通过真实完整末屏障。
        try {
          if (readBarrier() === operationBarrier) {
            assertReadActive()
            if (operationCompact) compactSnapshots.set(db, operationCompact)
            if (operationCue) cueSnapshots.set(db, operationCue)
            publishCompactStartupWitness()
            retain = true
          } else failureCode = 'READ_BARRIER_CHANGED'
        } catch (barrierError) { failure = barrierError; failureCode = 'READ_BARRIER_FAILED' }
      }
      if (retain) logLibraryOperation('cache', 'albums.read-cache', 'hit', { code: rejectedInput ? 'INVALID_REQUEST_RETAINED' : 'ARTWORK_CLAIM_STALE' })
      else {
        clearQueryPages(failureCode)
        memberLocations = undefined
        derivedSnapshots.delete(db); compactSnapshots.delete(db); cueSnapshots.delete(db); currentReaders.delete(db)
        compactStartupWitnesses.delete(db)
        statements.clear(); statementBytes = 0
        logLibraryOperation('cache', 'albums.read-cache.evict', 'complete', { code: failureCode })
      }
      if (failure instanceof LocalAlbumReadError) throw failure
      return unavailable()
    }
    finally { operationBoundaries.clear(); operationMembership?.close(); operationMembership=undefined; aggregates.clear(); smallCache.clear(); smallBytes = 0; operationBarrier = ''; operationStructureBarrier = ''; lastStructureBarrier = ''; operationScanBase='';lastScanBase='';operationScanPoint=undefined;lastScanPoint=undefined;operationStartupPoint=undefined;operationCompact=undefined;operationCue=undefined;operationQueryIndex=undefined;operationCompactOrder=undefined }
  }
  function structureAlbum(row: Record<string, unknown>): MobileStructureAlbum {
    const value: MobileStructureAlbum = { id: String(row.album_key), rootId: String(row.root_id),
      editionId: row.edition_id === null ? null : String(row.edition_id), title: dto.isLocalCatalogText(row.title) ? row.title : '来源目录',
      artists: JSON.parse(String(row.artists)), versionLabel: row.version_label === null ? null : String(row.version_label),
      trackCount: Number(row.track_count), representativeTrackId: row.representative_track_id === null ? null : String(row.representative_track_id) }
    if (Number(row.track_count) !== Number(row.distinct_tracks) || !dto.isCollectionId(value.rootId)
      || value.editionId !== null && !dto.isCollectionId(value.editionId) || !Array.isArray(value.artists)
      || value.artists.some(item => !dto.isLocalCatalogText(item)) || !Number.isSafeInteger(value.trackCount) || value.trackCount < 0
      || value.representativeTrackId !== null && !dto.isCollectionId(value.representativeTrackId)) return unavailable()
    return value
  }
  function summary(row: Record<string, unknown>): dto.LocalAlbumSummary {
    if (Number(row.track_count) !== Number(row.distinct_tracks)) return unavailable()
    const available = Number(row.has_artwork) === 1, artworkState = available ? 'available' : Number(row.online) !== 1 ? 'source-unavailable' : Number(row.missing_artwork) === 1 ? 'missing' : 'unknown'
    const audioFormats = typeof row.audio_formats === 'string' ? JSON.parse(row.audio_formats) as dto.LocalAlbumAudioFormat[] : []
    const masterKind = typeof row.master_kind === 'string' && (dto.LOCAL_ALBUM_MASTER_KINDS as readonly string[]).includes(row.master_kind)
      ? row.master_kind as dto.LocalAlbumMasterKind : undefined
    const value: dto.LocalAlbumSummary = { id: String(row.album_key), kind: row.edition_id === null ? 'source-directory' : 'edition', rootId: String(row.root_id), editionId: row.edition_id === null ? null : String(row.edition_id), title: dto.isLocalCatalogText(row.title) ? row.title : '来源目录', artists: JSON.parse(String(row.artists)), year: row.year === null ? null : String(row.year), versionLabel: row.version_label === null ? null : String(row.version_label), sourceLabel: dto.isLocalCatalogText(row.source_label) ? row.source_label : '本地来源', trackCount: Number(row.track_count), representativeTrackId: row.representative_track_id === null ? null : String(row.representative_track_id), revision: String(row.revision), artworkAvailable: available, artworkState,
      lyricsStats: {missing: Number(row.missing_tracks), unchecked: Number(row.unchecked_tracks), online: Number(row.online) === 1, checkedAt: typeof row.checked_at === 'string' ? row.checked_at : null},
      lyricsPresence: Number(row.lyrics_presence) === 2 ? 'true' : Number(row.lyrics_presence) === 1 ? 'false' : 'unknown',
      ...(audioFormats.length ? { audioFormats } : {}),
      ...(masterKind ? { masterKind } : {}),
      statuses: statuses.filter((_, index) => Number(row[statusColumns[index]!]) === 1) }
    if (!dto.isLocalAlbumSummary(value)) return unavailable(); return value
  }
  install('mb_album_page_item', raw => JSON.stringify(summary(JSON.parse(String(raw)) as Record<string, unknown>)))
  const publicSummaryColumns = ['album_key','edition_id','root_id','title','artists','year','version_label','audio_formats','master_kind','source_label','track_count','distinct_tracks','representative_track_id','revision','online','lyrics_presence','missing_tracks','unchecked_tracks','checked_at',...statusColumns]
  const pageFactJoins = `JOIN source_metadata m ON m.id=p.id JOIN local_catalog_tracks t ON t.id=p.id JOIN local_catalog_assets a ON a.id=t.asset_id LEFT JOIN local_catalog_edition_tracks l ON l.id=p.relation_id ${selection}`
  const memberIndexColumns = ['id','asset_record_id','root_id','album_key','relation_id','directory','disc','track_number','sequence','cue_member','has_artwork',...(organized ? ['name_failed_member'] : [])]
  const cueMember = `EXISTS(SELECT 1 FROM cue_members c JOIN json_each(c.payload,'$.audioAssetIds') a WHERE c.album_key=p.album_key AND a.value=p.asset_record_id AND NOT json_extract(c.payload,'$.alreadySplit'))
    OR EXISTS(SELECT 1 FROM cue_fallback c LEFT JOIN directories d ON d.root_id=c.root_id AND d.directory=c.directory WHERE json_array_length(c.payload,'$.audioAssetIds')=0 AND NOT json_extract(c.payload,'$.alreadySplit')
      AND CASE WHEN d.n=1 AND d.has_edition=0 THEN d.only_key ELSE mb_album_key(c.root_id,NULL,c.directory,'','[]') END=p.album_key)`
  const issuesCte = `issues AS(SELECT p.album_key,p.root_id,0 category,p.sequence ordinal,json_object('kind','missing-metadata','trackId',p.id,'fields',json(mb_album_missing(m.raw_title,m.raw_artist,m.raw_album))) issue_json
    FROM members p JOIN source_metadata m ON m.id=p.id WHERE json_array_length(mb_album_missing(m.raw_title,m.raw_artist,m.raw_album))>0 UNION ALL SELECT album_key,root_id,1,0,issue_json FROM events WHERE issue_json IS NOT NULL)`
  const rejectedCte = `rejected_files AS(SELECT r.*,CASE WHEN d.n=1 AND d.has_edition=0 THEN d.only_key ELSE mb_album_key(r.root_id,NULL,r.directory,'','[]') END album_key FROM rejected r LEFT JOIN directories d ON d.root_id=r.root_id AND d.directory=r.directory)`
  // 单页/单图只复用同屏障已完成的全组索引；冷读和整件弃缓存均走原目标SQL。
  function cachedDerived(): DerivedSnapshot | null {
    const previous = derivedSnapshots.get(db)
    return previous?.barrier === operationBarrier && sameAuthor(previous.author, initialAuthor) && previous.inventory === scope.lyricsInventory && previous.artworkInventory === scope.artworkInventory ? previous.snapshot : null
  }
  function derived(): DerivedSnapshot | null {
    const previous = derivedSnapshots.get(db)
    if (previous?.barrier === operationBarrier && sameAuthor(previous.author, initialAuthor) && previous.inventory === scope.lyricsInventory && previous.artworkInventory === scope.artworkInventory) return previous.snapshot
    noteSqlTiming('sql.derived', 'begin')
    const value: DerivedSnapshot = { groups: new Map(), members: new Map(), issues: new Map(), rejected: new Map() }
    const counts = { group: 0, member: 0, issue: 0, rejected: 0 }; let bytes = 0, allocation = 0
    // 一个完整CTE共享真实分组/成员/事件。只索引ID和排序，不将完整track/asset/标签复制到内存。
    const text = `${sql}, ${issuesCte}, ${rejectedCte}, indexed_members AS(SELECT p.*,(${cueMember}) cue_member${organized ? ',EXISTS(SELECT 1 FROM names n WHERE n.root_id=p.root_id AND n.directory=p.directory) name_failed_member' : ''} FROM members p)
      SELECT 'group' kind,json_object(${[...publicSummaryColumns,'directory','artwork_source_revision'].map(column=>`'${column}',${column}`).join(',')}) payload FROM groups
      UNION ALL SELECT 'member',json_object(${memberIndexColumns.map(column=>`'${column}',${column}`).join(',')}) FROM indexed_members
      UNION ALL SELECT 'issue',json_object('album_key',album_key,'root_id',root_id,'category',category,'ordinal',ordinal,'issue_json',issue_json) FROM issues
      UNION ALL SELECT 'rejected',json_object('album_key',album_key,'root_id',root_id,'relative',relative,'revision',revision) FROM rejected_files /* mb_album_derived_snapshot */`
    let complete = true
    for (const row of statement(text).iterate(bindings)) {
      assertReadActive()
      if (!['group','member','issue','rejected'].includes(String(row.kind)) || typeof row.payload !== 'string') return unavailable()
      const kind = row.kind as keyof typeof counts, length = Buffer.byteLength(row.payload)
      // 超界只放弃整件缓存。后续原SQL仍返回完整页/全部counts，不拿缓存前缀冒充全集。
      bytes += length; allocation += length * 4 + 512
      if (++counts[kind] > LOCAL_ALBUM_SQL_DERIVED_MAX_ITEMS || bytes > LOCAL_ALBUM_SQL_DERIVED_MAX_BYTES || allocation > LOCAL_ALBUM_SQL_DERIVED_ALLOCATION_BYTES) { complete = false; break }
      const item: unknown = JSON.parse(row.payload)
      if (!item || typeof item !== 'object' || Array.isArray(item)) return unavailable()
      const raw = item as Record<string, unknown>
      if (!opaque(raw.album_key) || typeof raw.root_id !== 'string' || !roots.has(raw.root_id)) return unavailable()
      const key = groupIdentity(raw.root_id, raw.album_key)
      if (kind === 'group') {
        summary(raw)
        if (value.groups.has(key) || raw.directory !== null && !isLocalAlbumPrivateRelative(raw.directory, true)) return unavailable()
        value.groups.set(key, row.payload)
      } else {
        const target = kind === 'member' ? value.members : kind === 'issue' ? value.issues : value.rejected
        const ordinal = kind === 'member' ? Number(raw.sequence) : kind === 'issue' ? Number(raw.ordinal) : 0
        const category = kind === 'issue' ? Number(raw.category) : 0
        if (kind === 'member' && raw.has_artwork !== 0 && raw.has_artwork !== 1) return unavailable()
        if (!Number.isSafeInteger(ordinal) || ordinal < (kind === 'member' ? 1 : 0) || !Number.isSafeInteger(category) || category < 0) return unavailable()
        const tie = kind === 'issue' ? raw.issue_json : kind === 'rejected' ? raw.relative : ''
        if (typeof tie !== 'string') return unavailable()
        const list = target.get(key) ?? []; list.push({ ordinal, category, tie, raw: row.payload }); target.set(key, list)
      }
    }
    if (readBarrier() !== operationBarrier) return changed()
    if (complete) {
      for (const [key, group] of value.groups) {
        const members = value.members.get(key) ?? []
        if (members.length !== Number((JSON.parse(group) as Record<string, unknown>).track_count)) return unavailable()
        members.sort((a,b)=>a.ordinal-b.ordinal)
        if (members.some((member,index)=>member.ordinal !== index+1)) return unavailable()
      }
      for (const [key] of value.members) if (!value.groups.has(key)) return unavailable()
      for (const list of value.issues.values()) list.sort((a,b)=>a.category-b.category || a.ordinal-b.ordinal || binaryCompare(a.tie,b.tie))
      for (const list of value.rejected.values()) list.sort((a,b)=>binaryCompare(a.tie,b.tie))
    }
    const snapshot = complete ? value : null
    assertReadActive()
    derivedSnapshots.set(db, { barrier: operationBarrier, author: initialAuthor, inventory: scope.lyricsInventory, artworkInventory: scope.artworkInventory, snapshot })
    noteSqlTiming('sql.derived', 'ok')
    return snapshot
  }
  function cueEntry(rootId: string | null): CueEntry | undefined {
    const previous = operationCue ?? cueSnapshots.get(db), selectedRoot = coverageRoot(rootId)
    if (!previous || previous.barrier !== operationStructureBarrier || !sameAuthor(previous.author, initialAuthor)) return undefined
    return previous.rootId === selectedRoot || previous.rootId === null && previous.snapshot !== null ? previous : undefined
  }
  function currentCues(rootId: string | null): CueSnapshot | null {
    const previous = cueEntry(rootId)
    if (previous) return previous.snapshot
    const selectedRoot = coverageRoot(rootId)
    const buildFor = (targetRoot: string | null): CueSnapshot | null => {
      const started = performance.now(), value: CueSnapshot = { payloads: new Map(), rootRows: new Map(), directories: new Map(), unsafe: new Set(), unknownRoots: new Set(), staleRoots: new Set(), bytes: 0 }
      let complete = true, allocation = 0
      for (const row of statement(cueRows).iterate(rootBindings(targetRoot))) {
        assertReadActive()
        const rowId = Number(row.cue_rowid)
        if (!Number.isSafeInteger(rowId) || rowId <= 0 || typeof row.data !== 'string') return unavailable()
        const cue = decodeCue(row.data)
        if (cue.rootId !== row.library_root_id || !roots.has(cue.rootId) || typeof row.relative !== 'string' || parent(row.relative) !== cue.directory) return unavailable()
        const size = Buffer.byteLength(cue.payload) + 8
        value.bytes += size; allocation += size * 4 + 512
        if (value.payloads.size >= CUE_MAX_ITEMS || value.bytes > CUE_MAX_BYTES || allocation > CUE_MAX_ALLOCATION) { complete = false; break }
        value.payloads.set(rowId, cue.payload)
        if (!value.rootRows.has(cue.rootId)) { const bytes = Buffer.byteLength(cue.rootId); value.bytes += bytes; allocation += bytes * 4 + 256 }
        const rootRows = value.rootRows.get(cue.rootId) ?? []; rootRows.push(rowId); value.rootRows.set(cue.rootId, rootRows)
        value.bytes += 8; allocation += 16
        if (cue.unknown && !value.unknownRoots.has(cue.rootId)) { value.unknownRoots.add(cue.rootId); value.bytes += Buffer.byteLength(cue.rootId); allocation += 256 }
        if (cue.stale && !value.staleRoots.has(cue.rootId)) { value.staleRoots.add(cue.rootId); value.bytes += Buffer.byteLength(cue.rootId); allocation += 256 }
        const directories = new Set([cue.directory, ...cue.physical])
        for (const directory of directories) {
          const key = groupIdentity(cue.rootId, directory), list = value.directories.get(key) ?? []
          if (!value.directories.has(key)) { const bytes = Buffer.byteLength(key); value.bytes += bytes; allocation += bytes * 4 + 256 }
          list.push(rowId); value.directories.set(key, list); value.bytes += 8; allocation += 16
          if (directories.size > 1 && !value.unsafe.has(key)) { value.unsafe.add(key); const bytes = Buffer.byteLength(key); value.bytes += bytes; allocation += bytes * 4 + 128 }
        }
        if (value.directories.size > CUE_MAX_ITEMS || value.bytes > CUE_MAX_BYTES || allocation > CUE_MAX_ALLOCATION) { complete = false; break }
      }
      const snapshot = complete ? value : null
      assertReadActive()
      const entry: CueEntry = { barrier: operationStructureBarrier, author: initialAuthor, rootId: coverageRoot(targetRoot), snapshot }
      if (operationCue) operationCue = entry
      cueSnapshots.set(db, entry)
      logLibraryOperation('cache', 'albums.cue-projection', complete ? 'miss' : 'skipped', { code: complete ? 'CUE_BUILT' : 'CAPACITY', count: value.payloads.size, bytes: value.bytes, elapsedMs: performance.now() - started })
      return snapshot
    }
    // 同屏障已缓存另一单根 CUE 时直接升格全根一次，避免多根交错点击/分页反复驱逐并重扫 CUE；全根超预算时再退回当前单根。
    const existing = operationCue ?? cueSnapshots.get(db)
    if (selectedRoot !== null && roots.size > 1 && existing && existing.barrier === operationStructureBarrier
      && sameAuthor(existing.author, initialAuthor) && existing.rootId !== null && existing.rootId !== selectedRoot) {
      const allRoots = buildFor(null)
      if (allRoots !== null) return allRoots
    }
    return buildFor(rootId)
  }
  function packCues(snapshot: CueSnapshot, rootId: string | null, directory?: string): string {
    const ids = directory !== undefined ? snapshot.directories.get(groupIdentity(rootId!, directory)) ?? []
      : rootId === null ? [...snapshot.payloads.keys()] : snapshot.rootRows.get(rootId) ?? []
    return `[${ids.map(id => snapshot.payloads.get(id)!).join(',')}]`
  }
  function hasUnsafeSubtreeCue(snapshot: CueSnapshot, rootId: string, parentDir: string): boolean {
    if (snapshot.unsafe.size === 0) return false
    let unsafeSubtree = snapshot.unsafeSubtree
    if (!unsafeSubtree) {
      unsafeSubtree = new Set<string>()
      for (const key of snapshot.unsafe) {
        const [r, dir] = JSON.parse(key) as [string, string]
        let cur = dir
        for (;;) {
          unsafeSubtree.add(groupIdentity(r, cur))
          const slash = cur.lastIndexOf('/')
          if (slash < 0) break
          cur = cur.slice(0, slash)
        }
      }
      snapshot.unsafeSubtree = unsafeSubtree
    }
    return unsafeSubtree.has(groupIdentity(rootId, parentDir))
  }
  function packSubtreeCues(snapshot: CueSnapshot, rootId: string, parentDir: string): string {
    let bySubtree = snapshot.bySubtree
    if (!bySubtree) {
      bySubtree = new Map<string, number[]>()
      const seenByKey = new Map<string, Set<number>>()
      for (const [key, list] of snapshot.directories) {
        const [r, dir] = JSON.parse(key) as [string, string]
        let cur = dir
        for (;;) {
          const ancestorKey = groupIdentity(r, cur)
          let out = bySubtree.get(ancestorKey)
          let seen = seenByKey.get(ancestorKey)
          if (!out) { out = []; bySubtree.set(ancestorKey, out); seen = new Set<number>(); seenByKey.set(ancestorKey, seen) }
          for (const id of list) {
            if (seen!.has(id)) continue
            seen!.add(id)
            out.push(id)
          }
          const slash = cur.lastIndexOf('/')
          if (slash < 0) break
          cur = cur.slice(0, slash)
        }
      }
      snapshot.bySubtree = bySubtree
    }
    const ids = bySubtree.get(groupIdentity(rootId, parentDir))
    if (!ids?.length) return '[]'
    return `[${ids.map(id => snapshot.payloads.get(id)!).join(',')}]`
  }
  function cueBindings(rootId: string | null) {
    const selectedRoot = coverageRoot(rootId), snapshot = currentCues(rootId)
    return { ...rootBindings(rootId), cuePayloads: snapshot ? packCues(snapshot, selectedRoot) : null }
  }
  const compactGroupColumns = [...publicSummaryColumns.filter(column => column !== 'has_artwork' && column !== 'missing_artwork'), 'directory', 'artwork_source_revision', 'source_has_artwork', 'membership_digest']
  function compactEntry(rootId: string | null): CompactEntry | undefined {
    const previous = operationCompact ?? compactSnapshots.get(db), selectedRoot = coverageRoot(rootId)
    if (!previous || previous.barrier !== operationStructureBarrier || !sameAuthor(previous.author, initialAuthor) || previous.inventory !== scope.lyricsInventory || previous.artworkInventory !== scope.artworkInventory) return undefined
    // 全集可以回答其中一个根；单根结果不能冒充多根全集。超预算哨兵只适用于原覆盖范围。
    return previous.rootId === selectedRoot || previous.rootId === null && previous.snapshot !== null ? previous : undefined
  }
  function cachedCompact(rootId: string | null): CompactSnapshot | null { return compactEntry(rootId)?.snapshot ?? null }
  function compactGroupSql(includeMembership = hasMembership): string {
    const index = ['id', 'asset_record_id', 'relation_id'].map(column => `'${column}',p.${column}`).join(',')
    const baseFacts = includeMembership === hasMembership ? factsSql : buildFactsSql(includeMembership ? membershipExpression : 'NULL')
    return `${baseFacts}, compact_choices AS MATERIALIZED(SELECT root_id,album_key,min(directory) physical_min,max(directory) physical_max,
      coalesce(min(sequence) FILTER(WHERE has_artwork=1),min(sequence)) selected_sequence FROM members GROUP BY root_id,album_key)
      SELECT json_object(${compactGroupColumns.map(column => `'${column}',g.${column}`).join(',')},
        'physical_directory',CASE WHEN g.edition_id IS NULL AND c.physical_min=c.physical_max THEN c.physical_min ELSE NULL END,
        'artwork_index',json(CASE WHEN p.id IS NULL THEN NULL ELSE json_object(${index}) END)) payload
      FROM group_facts g LEFT JOIN compact_choices c ON c.root_id=g.root_id AND c.album_key=g.album_key
      LEFT JOIN members p ON p.root_id=g.root_id AND p.album_key=g.album_key AND p.sequence=c.selected_sequence /* mb_album_compact_groups */`
  }
  function restoreStartupCompact(): void {
    const candidate = compactStartupCandidates.get(db)
    if (!candidate) return
    // 一次消费；后续源变化不能再让旧候选复活，也不覆盖本次已核的增量结构。
    compactStartupCandidates.delete(db)
    let matched = false
    try {
      // 无 readPersistedProjected 的读者（如 artist-index worker）不消费 membership_digest，可安全复用 Owner 带 membership_digest 的纯候选；
      // 反向（无 membership_digest -> 需要 readPersistedProjected）仍严格拒绝，避免丢失持久封面投影。
      const scopeMatched = candidate.state.scope === compactStartupScope()
        || (!hasMembership && candidate.state.scope === compactStartupScope(true))
      if (operationCompact || compactSnapshots.has(db) || !operationStartupPoint
        || !currentCompactStartupPoint(db, candidate.point, operationStartupPoint)
        || candidate.state.structureOnly !== structureOnly || !scopeMatched
        || candidate.state.rootId !== null && !roots.has(candidate.state.rootId)) return
      for (const [key, payload] of candidate.snapshot.groups) {
        assertReadActive()
        const raw: unknown = JSON.parse(payload)
        if (!closed(raw, [...compactGroupColumns, 'physical_directory', 'artwork_index'])) return
        const album = structureOnly ? structureAlbum(raw) : summary({ ...raw, has_artwork: raw.source_has_artwork, missing_artwork: 0 })
        if (!roots.has(album.rootId) || groupIdentity(album.rootId, album.id) !== key
          || !opaque(raw.revision) || !opaque(raw.artwork_source_revision)
          || raw.online !== (roots.get(album.rootId)!.availability === 'ONLINE' ? 1 : 0)
          || raw.source_has_artwork !== 0 && raw.source_has_artwork !== 1
          || raw.membership_digest !== null && (typeof raw.membership_digest !== 'string' || !compactStartupDigest.test(raw.membership_digest))
          || raw.directory !== null && !isLocalAlbumPrivateRelative(raw.directory, true)
          || raw.physical_directory !== null && !isLocalAlbumPrivateRelative(raw.physical_directory, true)
          || (raw.artwork_index === null) !== (album.trackCount === 0)) return
        if (raw.artwork_index !== null && (!closed(raw.artwork_index, ['id', 'asset_record_id', 'relation_id'])
          || !dto.isCollectionId(raw.artwork_index.id) || !dto.isCollectionId(raw.artwork_index.asset_record_id)
          || raw.artwork_index.relation_id !== null && !dto.isCollectionId(raw.artwork_index.relation_id))) return
      }
      const scan = scanCacheOrigin()
      operationCompact = { barrier: operationStructureBarrier, author: initialAuthor, inventory: scope.lyricsInventory,
        artworkInventory: scope.artworkInventory, rootId: candidate.state.rootId, snapshot: candidate.snapshot,
        ...(scan ? { scan } : {}) }
      matched = true
    } catch { /* 派生候选失效时仍由原SQL完整重建，不把缓存故障变成曲库故障。 */ }
    finally {
      logLibraryOperation('cache', 'albums.compact-startup', matched ? 'hit' : 'miss', {
        code: matched ? 'COMPACT_REBOUND' : 'RECHECK_REQUIRED', count: candidate.snapshot.groups.size, bytes: candidate.snapshot.bytes,
      })
    }
  }
  function publishCompactStartupWitness(): void {
    const entry = compactSnapshots.get(db)
    // 普通写事务可能回滚；只读Actor仍由真实BEGIN和调用方内容核验约束。
    if (!entry?.snapshot || !operationStartupPoint || db.isTransaction && !readOnlyConnection
      || entry.barrier !== operationStructureBarrier || !sameAuthor(entry.author, initialAuthor)
      || entry.inventory !== scope.lyricsInventory || entry.artworkInventory !== scope.artworkInventory) {
      compactStartupWitnesses.delete(db); return
    }
    compactStartupWitnesses.set(db, { entry, scope: compactStartupScope(), structureOnly, point: operationStartupPoint })
  }
  // sqlite3_step 返回首行之前，Node 会保留 UDF 参数。按完整顶层目录分批，
  // 独立的直存文件也只读一次。明确版次、跨目录 CUE、目录组织规则沿用原根查询。
  function* compactGroupRows(rootId: string | null, text = compactGroupSql()) {
    if (!roots.size || !statement('SELECT 1 FROM local_catalog_tracks LIMIT 1 OFFSET 8192 /* mb_album_large_catalog */').get()) {
      yield* statement(text).iterate(cueBindings(rootId))
      return
    }
    const scoped = rootScopedSql(text)
    const query = statement(scoped)
    const cues = currentCues(rootId)
    const explicit = statement('SELECT 1 FROM local_catalog_edition_tracks LIMIT 1').get()
    const top = (directory: string) => directory ? directory.split('/')[0]! + '/' : ''
    const unsafeRoots = new Set(cues ? [...cues.unsafe].map(key => JSON.parse(key)[0] as string) : [])
    // 采用 BINARY 顺序，目录名的前缀、中文和非 BMP 字符都保持原比较语义。
    let ranged = scoped
    for (const column of ['a.relative', 'c.relative', 'relative']) {
      ranged = ranged.replaceAll(directoryGuard(column),
        '((' + column + '>=@batchLow AND ' + column + '<@batchHigh AND instr(' + column + ", '/')>0)" +
        ' OR (@batchLoose=1 AND instr(' + column + ", '/')=0))")
    }
    const selected = coverageRoot(rootId)
    for (const root of selected === null ? roots.keys() : [selected]) {
      assertReadActive()
      const params = { ...rootBindings(root), cuePayloads: cues ? packCues(cues, root) : null }
      const regular = !explicit && !organized && cues && !cues.unknownRoots.has(root) && !unsafeRoots.has(root)
      if (!regular || !statement('SELECT 1 FROM local_catalog_assets WHERE root_id=? LIMIT 1 OFFSET 8192').get(root)) {
        yield* query.iterate(params)
        continue
      }
      // 所有路径都由首段分界覆盖，含只出现在扫描、名称或 CUE 里的目录。
      const starts: string[] = ['']
      let count = 0
      for (const row of statement("SELECT substr(relative,1,instr(relative,'/')) prefix,count(*) n FROM local_catalog_assets WHERE root_id=? GROUP BY prefix ORDER BY prefix COLLATE BINARY").iterate(root)) {
        assertReadActive()
        if (count && count + Number(row.n) > 7000 && row.prefix) { starts.push(String(row.prefix)); count = 0 }
        count += Number(row.n)
      }
      const borders = starts.map(v => Buffer.from(v))
      const batch = statement(ranged)
      const cueRows = (cues.rootRows.get(root) ?? []).map(id => cues.payloads.get(id)!)
      for (let i = 0; i < starts.length; i++) {
        assertReadActive()
        const belongs = (directory: string) => {
          const prefix = Buffer.from(top(directory))
          return prefix.compare(borders[i]!) >= 0 && (!borders[i+1] || prefix.compare(borders[i+1]!) < 0)
        }
        // 直存文件只进第一批。末批上界用 BLOB，按 SQLite 类型顺序排在所有 TEXT 之后。
        const cuePayloads = '[' + cueRows.filter(payload => belongs(JSON.parse(payload).directory)).join(',') + ']'
        yield* batch.iterate({ ...params, batchLow: starts[i]!, batchHigh: starts[i+1] ?? Buffer.from([255]),
          batchLoose: i === 0 ? 1 : 0, cuePayloads,
          names: JSON.stringify(names.filter(n => n.rootId === root && belongs(n.directory))) })
      }
    }
  }
  function compactGroups(rootId: string | null): CompactSnapshot | null {
    const previous = compactEntry(rootId)
    if (previous) {
      logLibraryOperation('cache', 'albums.compact-groups', previous.snapshot ? 'hit' : 'skipped', { code: previous.snapshot ? 'COMPACT_HIT' : 'CAPACITY', count: previous.snapshot?.groups.size ?? 0, bytes: previous.snapshot?.bytes ?? 0 })
      return previous.snapshot
    }
    const started = performance.now(), value: CompactSnapshot = { groups: new Map(), bytes: 0 }
    let complete = true, allocation = 0
    for (const row of compactGroupRows(rootId)) {
      assertReadActive()
      if (typeof row.payload !== 'string') return unavailable()
      const bytes = Buffer.byteLength(row.payload)
      value.bytes += bytes; allocation += bytes * 4 + 512
      if (value.groups.size >= COMPACT_MAX_GROUPS || value.bytes > COMPACT_MAX_BYTES || allocation > COMPACT_MAX_ALLOCATION) { complete = false; break }
      const raw = JSON.parse(row.payload) as Record<string, unknown>, album = structureOnly ? structureAlbum(raw) : summary({ ...raw, has_artwork: raw.source_has_artwork, missing_artwork: 0 }), key = groupIdentity(album.rootId, album.id)
      const keyBytes = Buffer.byteLength(key); value.bytes += keyBytes; allocation += keyBytes * 2
      if (value.bytes > COMPACT_MAX_BYTES || allocation > COMPACT_MAX_ALLOCATION) { complete = false; break }
      if (!roots.has(album.rootId) || value.groups.has(key) || !opaque(raw.artwork_source_revision) || raw.membership_digest !== null && (typeof raw.membership_digest !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.membership_digest))
        || raw.directory !== null && !isLocalAlbumPrivateRelative(raw.directory, true)
        || raw.physical_directory !== null && !isLocalAlbumPrivateRelative(raw.physical_directory, true)
        || (raw.artwork_index === null) !== (album.trackCount === 0)) return unavailable()
      value.groups.set(key, row.payload)
    }
    const snapshot = complete ? value : null
    const scan = scanCacheOrigin()
    assertReadActive()
    compactSnapshots.set(db, { barrier: operationStructureBarrier, author: initialAuthor, inventory: scope.lyricsInventory, artworkInventory: scope.artworkInventory, rootId: coverageRoot(rootId), snapshot, ...(scan ? { scan } : {}) })
    logLibraryOperation('cache', 'albums.compact-groups', complete ? 'miss' : 'skipped', { code: complete ? 'COMPACT_BUILT' : 'CAPACITY', count: value.groups.size, bytes: value.bytes, elapsedMs: performance.now() - started })
    return snapshot
  }
  // 只有独立只读索引线程可复用这些位置。它们不进入启动缓存、移动端响应或 Owner，
  // 不包含来源路径、标签或读许可。完整 Compact、物理水位和前后读屏障必须仍然相同。
  let memberLocations: { snapshot: CompactSnapshot; barrier: string; rows: Map<string,string> | null } | undefined
  function indexMemberLocations(snapshot: CompactSnapshot, total: number): Map<string,string> | null {
    if (memberLocations?.snapshot === snapshot && memberLocations.barrier === operationBarrier) return memberLocations.rows
    const started = performance.now(), rows = new Map<string,string>()
    let bytes = 0, allocation = 0, count = 0
    // 与 cueMember 相同的两支 EXISTS 先按键去重，避免逐曲重扫所有 CUE。
    // 用原 members 的真实 sequence 和发行关系，保留同曲多版、跨目录及无引用的失败侧车。
    const text = `${factsSql},
      unsplit_members AS MATERIALIZED(SELECT DISTINCT c.album_key,CAST(a.value AS TEXT) asset_id
        FROM cue_members c JOIN json_each(c.payload,'$.audioAssetIds') a WHERE NOT json_extract(c.payload,'$.alreadySplit')),
      unsplit_groups AS MATERIALIZED(SELECT DISTINCT CASE WHEN d.n=1 AND d.has_edition=0 THEN d.only_key
          ELSE mb_album_key(c.root_id,NULL,c.directory,'','[]') END album_key
        FROM cue_fallback c LEFT JOIN directories d ON d.root_id=c.root_id AND d.directory=c.directory
        WHERE json_array_length(c.payload,'$.audioAssetIds')=0 AND NOT json_extract(c.payload,'$.alreadySplit'))
      SELECT p.root_id,p.album_key,count(*) n,json_group_array(json_array(t.rowid,l.rowid,p.disc,p.track_number,p.sequence,
        u.asset_id IS NOT NULL OR g.album_key IS NOT NULL${organized ? ',EXISTS(SELECT 1 FROM names n WHERE n.root_id=p.root_id AND n.directory=p.directory)' : ''})
        ORDER BY p.sequence) positions
      FROM members p JOIN local_catalog_tracks t ON t.id=p.id LEFT JOIN local_catalog_edition_tracks l ON l.id=p.relation_id
        LEFT JOIN unsplit_members u ON u.album_key=p.album_key AND u.asset_id=p.asset_record_id
        LEFT JOIN unsplit_groups g ON g.album_key=p.album_key
      GROUP BY p.root_id,p.album_key /* mb_album_index_locations */`
    for (const row of compactGroupRows(null, text)) {
      assertReadActive()
      const key = groupIdentity(String(row.root_id), String(row.album_key)), group = snapshot.groups.get(key)
      if (!group || rows.has(key) || typeof row.positions !== 'string'
        || JSON.parse(group).track_count !== row.n || !Number.isSafeInteger(row.n)) return changed()
      count += Number(row.n)
      const size = Buffer.byteLength(row.positions) + Buffer.byteLength(key)
      bytes += size; allocation += size * 2 + 256
      if (bytes > LOCAL_ALBUM_SQL_DERIVED_MAX_BYTES || allocation > LOCAL_ALBUM_SQL_DERIVED_ALLOCATION_BYTES
        || Buffer.byteLength(row.positions) > LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES) {
        memberLocations = { snapshot, barrier: operationBarrier, rows: null }
        return null
      }
      rows.set(key, row.positions)
    }
    if (count !== total) return changed()
    assertReadActive()
    memberLocations = { snapshot, barrier: operationBarrier, rows }
    logLibraryOperation('cache','albums.index-locations','miss',{code:'POSITIONS_BUILT',count,bytes,elapsedMs:performance.now()-started})
    return rows
  }
  function scanCueProjection(previous: CueSnapshot, path: LocalAlbumScanPath): CueSnapshot | null {
    const selected=new Map<string,{rootId:string;relative:string}>()
    for(const item of path.directories){
      const key=groupIdentity(item.rootId,item.directory)
      if(previous.unknownRoots.has(item.rootId)||previous.unsafe.has(key))return null
      for(const rowId of previous.directories.get(key)??[]){
        const payload=previous.payloads.get(rowId)
        if(!payload)return null
        const row=JSON.parse(payload) as {rootId:string;relative:string}
        selected.set(groupIdentity(row.rootId,row.relative),row)
        if(selected.size>512)return null
      }
    }
    for(const cue of path.cues)selected.set(groupIdentity(cue.rootId,cue.relative),cue)
    if(selected.size>512)return null
    if(!selected.size)return previous
    const value:CueSnapshot={payloads:new Map(previous.payloads),rootRows:new Map([...previous.rootRows].map(([key,list])=>[key,[...list]])),
      directories:new Map([...previous.directories].map(([key,list])=>[key,[...list]])),unsafe:new Set(previous.unsafe),unknownRoots:new Set(previous.unknownRoots),staleRoots:new Set(previous.staleRoots),bytes:0}
    for(const selectedCue of selected.values()){
      assertReadActive()
      const directory=parent(selectedCue.relative),key=groupIdentity(selectedCue.rootId,directory)
      if(previous.unsafe.has(key)||previous.unknownRoots.has(selectedCue.rootId))return null
      const row=statement('SELECT rowid cue_rowid,library_root_id,relative,data FROM local_cue_sources WHERE library_root_id=? AND relative=? ORDER BY rowid DESC LIMIT 1').get(selectedCue.rootId,selectedCue.relative)
      if(!row||typeof row.data!=='string'||!Number.isSafeInteger(row.cue_rowid)||Number(row.cue_rowid)<=0)return null
      const cue=decodeCue(row.data),rowId=Number(row.cue_rowid)
      // 新CUE可更新本目录；任何跨目录或尚未核实的引用仍走原root全集，不按sidecar早裁。
      if(cue.rootId!==selectedCue.rootId||cue.directory!==directory||cue.unknown||[...cue.physical].some(value=>value!==directory))return null
      if(cue.stale)value.staleRoots.add(cue.rootId)
      for(const oldId of [...(value.directories.get(key)??[])]){
        const raw=value.payloads.get(oldId)
        if(!raw||JSON.parse(raw).relative!==selectedCue.relative)continue
        value.payloads.delete(oldId)
        const roots=(value.rootRows.get(cue.rootId)??[]).filter(id=>id!==oldId)
        if(roots.length)value.rootRows.set(cue.rootId,roots);else value.rootRows.delete(cue.rootId)
        const members=(value.directories.get(key)??[]).filter(id=>id!==oldId)
        if(members.length)value.directories.set(key,members);else value.directories.delete(key)
      }
      if(value.payloads.has(rowId))return null
      value.payloads.set(rowId,cue.payload)
      const rootRows=value.rootRows.get(cue.rootId)??[];rootRows.push(rowId);value.rootRows.set(cue.rootId,rootRows)
      const directoryRows=value.directories.get(key)??[];directoryRows.push(rowId);value.directories.set(key,directoryRows)
    }
    let allocation=0
    for(const payload of value.payloads.values()){assertReadActive();const bytes=Buffer.byteLength(payload)+8;value.bytes+=bytes;allocation+=bytes*4+512}
    for(const [key,list] of value.rootRows){assertReadActive();const bytes=Buffer.byteLength(key);value.bytes+=bytes+list.length*8;allocation+=bytes*4+256+list.length*16}
    for(const [key,list] of value.directories){assertReadActive();const bytes=Buffer.byteLength(key);value.bytes+=bytes+list.length*8;allocation+=bytes*4+256+list.length*16}
    for(const key of value.unsafe){assertReadActive();const bytes=Buffer.byteLength(key);value.bytes+=bytes;allocation+=bytes*4+128}
    for(const key of value.unknownRoots){assertReadActive();value.bytes+=Buffer.byteLength(key);allocation+=256}
    for(const key of value.staleRoots){assertReadActive();value.bytes+=Buffer.byteLength(key);allocation+=256}
    // 共享原字符串，但旧/新Map、数组及本次拼包的临时分配也计入原独立CUE预算。
    allocation+=(previous.payloads.size+previous.rootRows.size+previous.directories.size+previous.unsafe.size+previous.unknownRoots.size)*64
    return value.payloads.size<=CUE_MAX_ITEMS&&value.directories.size<=CUE_MAX_ITEMS&&value.bytes<=CUE_MAX_BYTES&&allocation<=CUE_MAX_ALLOCATION?value:null
  }
  function advanceScanCompact(previous: CompactEntry): boolean {
    const current=scanCacheOrigin(),old=previous.scan
    const reject=(code:'DELTA_CURRENT_ORIGIN_UNAVAILABLE'|'DELTA_PREVIOUS_ORIGIN_UNAVAILABLE'|'DELTA_OWNER_CHANGED'|'DELTA_STABLE_DEPENDENCY_CHANGED'|'DELTA_BASE_CHANGED'
      |'DELTA_AUTHOR_CHANGED'|'DELTA_LYRICS_INVENTORY_CHANGED'|'DELTA_ARTWORK_INVENTORY_CHANGED'|'DELTA_SCHEMA_CHANGED'|'DELTA_EXTERNAL_DATABASE_CHANGED'|'DELTA_CHANGE_RANGE_INVALID'|'DELTA_CHAIN_MISSING'):false=>{
      logLibraryOperation('cache','albums.compact-delta','skipped',{code,...(old?{count:old.point.changes}:{}),...(current?{total:current.point.changes}:{})})
      return false
    }
    if(!current)return reject('DELTA_CURRENT_ORIGIN_UNAVAILABLE')
    if(!old)return reject('DELTA_PREVIOUS_ORIGIN_UNAVAILABLE')
    if(current.origin.owner!==old.origin.owner)return reject('DELTA_OWNER_CHANGED')
    if(current.origin.stable!==old.origin.stable)return reject('DELTA_STABLE_DEPENDENCY_CHANGED')
    if(current.base!==old.base)return reject('DELTA_BASE_CHANGED')
    if(!sameAuthor(previous.author,initialAuthor))return reject('DELTA_AUTHOR_CHANGED')
    if(previous.inventory!==scope.lyricsInventory)return reject('DELTA_LYRICS_INVENTORY_CHANGED')
    if(previous.artworkInventory!==scope.artworkInventory)return reject('DELTA_ARTWORK_INVENTORY_CHANGED')
    const path=localAlbumScanPath(db,old.point,current.point)
    if(!path)return reject(old.point.schema!==current.point.schema?'DELTA_SCHEMA_CHANGED':old.point.version!==current.point.version?'DELTA_EXTERNAL_DATABASE_CHANGED'
      :old.point.changes>current.point.changes?'DELTA_CHANGE_RANGE_INVALID':'DELTA_CHAIN_MISSING')
    const started=performance.now(),oldCue=cueSnapshots.get(db)
    if(!path.directories.length&&!path.cues.length){
      assertReadActive()
      operationCompact={...previous,barrier:operationStructureBarrier,scan:current}
      if(oldCue?.barrier===previous.barrier&&sameAuthor(oldCue.author,initialAuthor))operationCue={...oldCue,barrier:operationStructureBarrier}
      logLibraryOperation('cache','albums.compact-groups','hit',{code:'COMPACT_SCAN_UNCHANGED',count:previous.snapshot?.groups.size??0,elapsedMs:performance.now()-started})
      return true
    }
    if(!previous.snapshot||!oldCue?.snapshot||oldCue.barrier!==previous.barrier||oldCue.rootId!==previous.rootId||!sameAuthor(oldCue.author,initialAuthor))return false
    const dirty=new Map<string,{rootId:string;directory:string}>(),rootIds=new Set<string>()
    for(const item of path.directories){
      const view=roots.get(item.rootId),role=organizations.get(item.rootId)?.role??null
      if(!view||view.root.sourceRootId!==item.sourceRootId||view.root.revision!==item.rootRevision
        ||role!==null&&role!=='catalog'||previous.rootId!==null&&previous.rootId!==item.rootId
        ||releaseParentDirectory(item.directory)!==null)return false
      dirty.set(groupIdentity(item.rootId,item.directory),item);rootIds.add(item.rootId)
    }
    // 扫描本身不编辑发行关系；任何现存发行或组织分组均保守回原root全集。
    for(const rootId of rootIds)if(statement(`SELECT 1 FROM local_catalog_edition_tracks l JOIN local_catalog_tracks t ON t.id=l.track_id
      JOIN local_catalog_assets a ON a.id=t.asset_id WHERE a.root_id=? AND json_extract(l.data,'$.active')=1 LIMIT 1`).get(rootId))return false
    const cue=scanCueProjection(oldCue.snapshot,path)
    if(!cue)return false
    const value:CompactSnapshot={groups:new Map(previous.snapshot.groups),bytes:0}
    // 这里只遍历有界卡片摘要；不解码全成员、不重新执行全root事实CTE。
    for(const [key,payload] of value.groups){
      assertReadActive()
      const row=JSON.parse(payload) as Record<string,unknown>
      if(rootIds.has(String(row.root_id))&&row.edition_id!==null)return false
      if(typeof row.directory==='string'&&dirty.has(groupIdentity(String(row.root_id),row.directory)))value.groups.delete(key)
    }
    for(const item of dirty.values()){
      assertReadActive()
      const text=directorySql(compactGroupSql(),item.directory).replace('/* mb_album_compact_groups */','/* mb_album_compact_delta */')
      for(const row of statement(text).iterate({...rootBindings(item.rootId),hintDirectory:item.directory,hintPrefix:`${item.directory}/`,hintUpper:`${item.directory}0`,cuePayloads:packCues(cue,item.rootId,item.directory)})){
        assertReadActive()
        if(typeof row.payload!=='string')return unavailable()
        const raw=JSON.parse(row.payload) as Record<string,unknown>,album=summary({...raw,has_artwork:raw.source_has_artwork,missing_artwork:0}),key=groupIdentity(album.rootId,album.id)
        if(album.rootId!==item.rootId||album.editionId!==null||raw.directory!==item.directory
          ||raw.physical_directory!==null&&raw.physical_directory!==item.directory||!opaque(raw.artwork_source_revision)
          ||(raw.artwork_index===null)!==(album.trackCount===0)||value.groups.has(key))return false
        value.groups.set(key,row.payload)
        if(value.groups.size>COMPACT_MAX_GROUPS)return false
      }
    }
    let allocation=previous.snapshot.groups.size*64
    for(const [key,payload] of value.groups){
      assertReadActive();const bytes=Buffer.byteLength(payload),keyBytes=Buffer.byteLength(key);value.bytes+=bytes+keyBytes;allocation+=bytes*4+512+keyBytes*2
      if(value.bytes>COMPACT_MAX_BYTES||allocation>COMPACT_MAX_ALLOCATION)return false}
    assertReadActive()
    const { mobileOrder: _staleOrder, ...previousWithoutOrder } = previous
    operationCompact={...previousWithoutOrder,barrier:operationStructureBarrier,snapshot:value,scan:current}
    operationCue={...oldCue,barrier:operationStructureBarrier,snapshot:cue}
    logLibraryOperation('cache','albums.compact-groups','miss',{code:'COMPACT_SCAN_DELTA',count:dirty.size,total:value.groups.size,bytes:value.bytes,elapsedMs:performance.now()-started})
    return true
  }
  function compactFactsSql(): string {
    return `WITH group_facts AS MATERIALIZED(SELECT ${compactGroupColumns.map(column => `json_extract(value,'$.${column}') ${column}`).join(',')} FROM json_each(@compactRows))`
  }
  function compactRowsSql(rows: readonly string[]): { sql: string; compactRows: string } {
    return { sql: `${compactFactsSql()},${artworkOverlay('group_facts')}`,
      compactRows: `[${rows.join(',')}]` }
  }
  function compactSql(snapshot: CompactSnapshot, albumKey?: string, rootId?: string): { sql: string; compactRows: string } {
    // 用同一SQLite函数保留原自然排序、搜索与counts语义，不另写一份JS分组算法。
    const rows = albumKey === undefined ? [...snapshot.groups.values()] : [snapshot.groups.get(groupIdentity(rootId!, albumKey))].filter((row): row is string => row !== undefined)
    return compactRowsSql(rows)
  }
  const rootPin = (rootId: string): string => JSON.stringify(roots.get(rootId) ?? null)
  const organizationPin = (rootId: string): string => JSON.stringify(organizations.get(rootId) ?? null)
  function retainDirectoryHints(snapshot: CompactSnapshot | null, page: dto.LocalAlbumPage): void {
    assertReadActive()
    if (!snapshot) return
    const saved = directoryHints.get(db) ?? { entries: new Map<string, DirectoryHint>(), bytes: 0 }
    for (const album of page.items) {
      const role = organizations.get(album.rootId)?.role ?? null
      if (album.trackCount === 0 || album.editionId !== null || role !== null && role !== 'catalog') continue
      const key = groupIdentity(album.rootId, album.id), value = snapshot.groups.get(key)
      if (!value) continue
      const raw = JSON.parse(value) as Record<string, unknown>
      // groups.directory可能被跨目录CUE的事件改变；这里只接受真实members的唯一物理目录。
      if (typeof raw.physical_directory !== 'string' || !isLocalAlbumPrivateRelative(raw.physical_directory, true)) continue
      const hint: DirectoryHint = { directory: raw.physical_directory, rootPin: rootPin(album.rootId), organizationPin: organizationPin(album.rootId) }
      const size = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(hint)), previous = saved.entries.get(key)
      if (previous) { saved.bytes -= Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(previous)); saved.entries.delete(key) }
      while (saved.entries.size && (saved.entries.size >= HINT_MAX_ITEMS || saved.bytes + size > HINT_MAX_BYTES)) {
        const oldest = saved.entries.keys().next().value!
        saved.bytes -= Buffer.byteLength(oldest) + Buffer.byteLength(JSON.stringify(saved.entries.get(oldest)!)); saved.entries.delete(oldest)
      }
      if (size <= HINT_MAX_BYTES) { saved.entries.set(key, hint); saved.bytes += size }
    }
    assertReadActive()
    directoryHints.set(db, saved)
  }
  function currentHint(request: Pick<dto.LocalAlbumArtworkRequest, 'albumKey' | 'rootId' | 'editionId'>): { directory: string; subtree?: boolean; cuePayloads: string } | null {
    const saved = directoryHints.get(db), key = groupIdentity(request.rootId, request.albumKey), hint = saved?.entries.get(key)
    const role = organizations.get(request.rootId)?.role ?? null
    if (!hint || request.editionId !== null || role !== null && role !== 'catalog'
      || hint.rootPin !== rootPin(request.rootId) || hint.organizationPin !== organizationPin(request.rootId)) return null
    // 同当前结构水位的原CUE全集已经逐项核过；这里只取sidecar或实际引用涉及目标目录的完整闭包。
    const cue = currentCues(request.rootId)
    if (!cue || cue.unknownRoots.has(request.rootId) || cue.staleRoots.has(request.rootId) || cue.unsafe.has(groupIdentity(request.rootId, hint.directory))) return null
    saved!.entries.delete(key); saved!.entries.set(key, hint)
    return { directory: hint.directory, cuePayloads: packCues(cue, request.rootId, hint.directory) }
  }
  /** 冷读只借当前代表成员证明位置；原目录全集SQL仍重算组、修订、选图和全部事件。 */
  function coldArtworkHint(request: Pick<dto.LocalAlbumArtworkRequest, 'albumKey' | 'rootId' | 'editionId' | 'representativeTrackId'>, allowClassified = false): { directory: string; subtree?: boolean; cuePayloads: string } | null {
    assertReadActive()
    const role = organizations.get(request.rootId)?.role ?? null, root = roots.get(request.rootId)?.root
    if (!root || request.editionId !== null || !request.representativeTrackId || role !== null && role !== 'catalog' || !source.sourceLookup) return null
    // sourceLookup仅是Source写回锚点；原candidates还会合并其后真实observation及当前override。
    // 复用原单ID来源投影，不能把缺锚点当作缺曲目，也不能按旧锚点猜当前分组键。
    const row = statement(`${memberProjection()} SELECT * FROM candidates WHERE id=@seedTrackId`).get({ ...rootBindings(request.rootId),
      memberPage: JSON.stringify([{ id: request.representativeTrackId }]), seedTrackId: request.representativeTrackId })
    if (!row) return null
    const seed = makeFact(row, null, null), { track, asset, versionTokens } = seed.summary
    if (track.id !== request.representativeTrackId || asset.id !== track.assetId || asset.libraryRootId !== request.rootId
      || asset.sourceRootId !== root.sourceRootId || asset.rootRevision !== root.revision
      || statement("SELECT 1 FROM local_catalog_edition_tracks WHERE track_id=? AND json_extract(data,'$.active')=1 LIMIT 1").get(track.id)) return null
    const versions = [...new Set(versionTokens.filter(token => token.source === 'album'
      && (token.kind === 'edition' || token.kind === 'format')).map(token => token.raw))].sort()
    const directory = parent(seed.relative)
    const cue = currentCues(request.rootId)
    if (!cue || cue.unknownRoots.has(request.rootId) || cue.staleRoots.has(request.rootId)) return null
    // 与mb_album_key共用原codec的title→artist→album预算；根目录组仍忽略原标题与版本词。
    const rawAlbumKey = `directory-${hash([request.rootId, directory, directory === '' ? '' : seed.rawMetadata.album?.trim() ?? '', directory === '' ? [] : versions])}`
    if (request.albumKey === rawAlbumKey) {
      if (cue.unsafe.has(groupIdentity(request.rootId, directory))) return null
      assertReadActive()
      return { directory, cuePayloads: packCues(cue, request.rootId, directory) }
    }
    // 分类收束与多碟合并同样属于 directory-* 组；成员查询缩小到当前目录或其父碟子树后仍由完整CTE核验成员、组键与修订，未命中则回退全根。
    if (!allowClassified || directory === '' || !request.albumKey.startsWith('directory-')) return null
    const discInfo = releaseParentDirectory(directory)
    if (discInfo) {
      if (hasUnsafeSubtreeCue(cue, request.rootId, discInfo.parentDir)) return null
      assertReadActive()
      return { directory: discInfo.parentDir, subtree: true, cuePayloads: packSubtreeCues(cue, request.rootId, discInfo.parentDir) }
    }
    if (cue.unsafe.has(groupIdentity(request.rootId, directory))) return null
    assertReadActive()
    return { directory, cuePayloads: packCues(cue, request.rootId, directory) }
  }
  /** 详情只借同屏障完整Compact的位置；原目录facts/成员/事件和末屏障仍逐次实读。 */
  function currentMemberHint(request: dto.LocalAlbumTrackQuery): { directory: string; subtree?: boolean; cuePayloads: string } | null {
    assertReadActive()
    const role = organizations.get(request.rootId)?.role ?? null
    if (role !== null && role !== 'catalog') return null
    const value = cachedCompact(request.rootId)?.groups.get(groupIdentity(request.rootId, request.albumKey))
    if (!value) return null
    const raw = JSON.parse(value) as Record<string, unknown>
    if (raw.root_id !== request.rootId || raw.album_key !== request.albumKey || raw.edition_id !== null
      || Number(raw.track_count) <= 0) return null
    const cue = currentCues(request.rootId)
    if (!cue || cue.unknownRoots.has(request.rootId) || cue.staleRoots.has(request.rootId)) return null
    if (typeof raw.physical_directory === 'string' && raw.directory === raw.physical_directory
      && isLocalAlbumPrivateRelative(raw.physical_directory, true)) {
      if (cue.unsafe.has(groupIdentity(request.rootId, raw.physical_directory))) return null
      assertReadActive()
      return { directory: raw.physical_directory, cuePayloads: packCues(cue, request.rootId, raw.physical_directory) }
    }
    if (raw.physical_directory === null && typeof raw.directory === 'string' && raw.directory !== ''
      && isLocalAlbumPrivateRelative(raw.directory, true)) {
      if (hasUnsafeSubtreeCue(cue, request.rootId, raw.directory)) return null
      assertReadActive()
      return { directory: raw.directory, subtree: true, cuePayloads: packSubtreeCues(cue, request.rootId, raw.directory) }
    }
    return null
  }
  function find(albumKey: string, rootId: string, hint?: ReturnType<typeof currentMemberHint>): { album: dto.LocalAlbumSummary; directory: string | null; artworkSourceRevision: string } {
    const snapshot = cachedDerived(), raw = snapshot?.groups.get(groupIdentity(rootId, albumKey))
    const targetSql = hint ? directorySql(sql, hint.directory, hint.subtree) : sql
    const row = snapshot ? raw ? JSON.parse(raw) as Record<string, unknown> : undefined
      : statement(`${targetSql} SELECT * FROM groups WHERE album_key=@albumKey AND root_id=@rootId`).get({ ...rootBindings(rootId),
        hintDirectory: hint?.directory ?? null, hintPrefix: hint ? hint.directory + '/' : null,
        hintUpper: hint ? hint.directory + '0' : null, cuePayloads: hint?.cuePayloads ?? null, albumKey, rootId })
    if (!row) return changed()
    if (!opaque(row.artwork_source_revision)) return unavailable()
    return { album: summary(row), directory: row.directory === null ? null : String(row.directory), artworkSourceRevision: String(row.artwork_source_revision) }
  }
  function indexedRows(snapshot: DerivedSnapshot, albumKey: string, rootId: string, offset: number, limit: number): Record<string, unknown>[] {
    const memberPage = `[${(snapshot.members.get(groupIdentity(rootId,albumKey)) ?? []).slice(offset,offset+limit).map(item=>item.raw).join(',')}]`
    const rows = indexedFactRows(memberPage, rootId)
    if (rows.length !== Math.min(limit,Math.max(0,(snapshot.members.get(groupIdentity(rootId,albumKey))?.length ?? 0)-offset))) return changed()
    return rows
  }
  function indexedFactRows(memberPage: string, rootId: string): Record<string, unknown>[] {
    // 原Source字段仅对实际索引页ID求值；其余原tag/asset/关系/扫描解码仍由当前SQLite行提供。
    const pageProjection = memberProjection()
    const text = `${pageProjection}, source_metadata AS(SELECT c.id,${projectedFields.flatMap(field=>[`c.raw_${field}`,`c.effective_${field}`]).join(',')} FROM candidates c),
      page_members AS MATERIALIZED(SELECT ${memberIndexColumns.map(column=>`json_extract(value,'$.${column}') ${column}`).join(',')} FROM json_each(@memberPage))
      SELECT ${factColumns},${selectedRevision} selected_revision,${pageScan} scan_json,p.directory,l.data relation_data,p.disc,p.track_number,p.sequence,p.cue_member${organized ? ',p.name_failed_member' : ''}
      FROM page_members p ${pageFactJoins} ORDER BY p.sequence`
    return statement(text).all({ ...rootBindings(rootId), memberPage })
  }
  function queryAlbums(request: dto.LocalAlbumQuery): dto.LocalAlbumPage {
    const started = performance.now(); let hit = false, code: 'ORDERED_INDEX_HIT' | 'ORDERED_INDEX_BUILT' | undefined
    let hintSnapshot: CompactSnapshot | null = null
    const result = run(() => { if (!dto.isLocalAlbumQuery(request) || request.rootId !== null && !roots.has(request.rootId)) return invalid()
      const key = JSON.stringify([request.rootId, request.query, request.filter, request.offset, request.limit]), cached = queryPages.get(key)
      if (cached !== undefined) {
        const result: unknown = JSON.parse(cached)
        if (!dto.isLocalAlbumPage(result, request)) return unavailable()
        hintSnapshot = cachedCompact(request.rootId)
        queryPages.delete(key); queryPages.set(key, cached); hit = true; return result
      }
      const where = `(@rootId IS NULL OR root_id=@rootId) AND mb_album_match(title,artists,year,version_label,source_label,@query)=1`, filter = request.filter === 'all' ? '1' : `${statusColumns[statuses.indexOf(request.filter)]}=1`
      const indexKey = JSON.stringify([request.rootId, request.query, request.filter]), compact = compactGroups(request.rootId)
      const ordered = compact && queryIndex?.key === indexKey ? queryIndex : undefined
      const selected = ordered?.keys.slice(request.offset, request.offset + request.limit)
      const compactSource = compact ? selected ? compactRowsSql(selected.map(identity => {
        const raw = compact.groups.get(identity); if (raw === undefined) return changed(); return raw
      })) : compactSql(compact) : null
      hintSnapshot = compact
      // 首次仍由原SQLite计算完整counts/自然排序；后续同屏障只对本页重新执行库存overlay和公开摘要。
      const countsSql = ordered ? 'SELECT @orderedCounts counts,@orderedTotal total'
        : `SELECT json_object('all',count(*),${statuses.map((status,index)=>`'${status}',coalesce(sum(${statusColumns[index]}),0)`).join(',')}) counts,
          coalesce(sum(CASE WHEN ${filter} THEN 1 ELSE 0 END),0) total FROM scoped`
      const orderedKeysSql = compact && !ordered ? `(SELECT json_group_array(json_array(root_id,album_key)) FROM
        (SELECT root_id,album_key FROM scoped WHERE ${filter} ORDER BY mb_album_sort(title),album_key LIMIT ${COMPACT_MAX_GROUPS + 1}))` : 'NULL'
      const row = statement(`${compactSource?.sql ?? sql}, scoped AS MATERIALIZED(SELECT * FROM groups WHERE ${where}),
        counts AS(${countsSql}),
        page_rows AS MATERIALIZED(SELECT ${publicSummaryColumns.join(',')} FROM scoped WHERE ${filter} ORDER BY mb_album_sort(title),album_key LIMIT @limit OFFSET @offset),
        page AS(SELECT mb_album_page_item(json_object(${publicSummaryColumns.map(column=>`'${column}',${column}`).join(',')})) item_json FROM page_rows),
        public_page AS(SELECT json_object('counts',json(counts),'total',total,'items',json(coalesce((SELECT json_group_array(json(item_json)) FROM page),'[]'))) envelope FROM counts)
        SELECT envelope,${orderedKeysSql} ordered_keys FROM public_page`)
        .get({ ...rootBindings(request.rootId), ...(compactSource ? { compactRows: compactSource.compactRows } : {}),
          ...(ordered ? { orderedCounts: ordered.counts, orderedTotal: ordered.total } : {}), rootId: request.rootId, query: request.query, limit: request.limit, offset: ordered ? 0 : request.offset })
      if (!row || typeof row.envelope !== 'string') return unavailable()
      // 私有键列独立预算；公开信封仍按原UTF8上限拒绝，不能截断卡片或返回部分counts。
      if (Buffer.byteLength(row.envelope, 'utf8') > LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES) return limited()
      const parsed: unknown = JSON.parse(row.envelope)
      if (!closed(parsed, ['counts','total','items']) || !dense(parsed.items, request.limit)) return unavailable()
      const { total, counts, items } = parsed as unknown as LocalAlbumSqlPageEnvelope
      const result = { ...request, total, counts, hasMore: request.offset + items.length < total, items }; if (!dto.isLocalAlbumPage(result, request)) return unavailable()
      if (selected) {
        if (selected.length !== items.length || items.some((item,index) => groupIdentity(item.rootId,item.id) !== selected[index])) return changed()
        code = 'ORDERED_INDEX_HIT'
      } else if (compact && typeof row.ordered_keys === 'string' && Buffer.byteLength(row.ordered_keys) + Buffer.byteLength(indexKey) + Buffer.byteLength(JSON.stringify(counts)) <= QUERY_PAGE_MAX_BYTES) {
        const pairs: unknown = JSON.parse(row.ordered_keys)
        if (!dense(pairs,COMPACT_MAX_GROUPS) || pairs.length !== total) return unavailable()
        const keys = pairs.map(pair => {
          if (!dense(pair,2) || pair.length !== 2 || typeof pair[0] !== 'string' || !roots.has(pair[0]) || !opaque(pair[1])) return unavailable()
          const identity = groupIdentity(pair[0],pair[1]); if (!compact.groups.has(identity)) return unavailable(); return identity
        })
        if (new Set(keys).size !== keys.length) return unavailable()
        const pageKeys = keys.slice(request.offset,request.offset+request.limit)
        if (pageKeys.length !== items.length || items.some((item,index) => groupIdentity(item.rootId,item.id) !== pageKeys[index])) return unavailable()
        const encodedCounts = JSON.stringify(counts)
        operationQueryIndex = { key:indexKey,keys,counts:encodedCounts,total,
          bytes:Buffer.byteLength(indexKey)+Buffer.byteLength(row.ordered_keys)+Buffer.byteLength(encodedCounts) }
        code = 'ORDERED_INDEX_BUILT'
      }
      retainQueryPage(key, result); return result
    })
    // 只有真实公开页连末屏障也成功后，才把位置加入跨批次提示。
    retainDirectoryHints(hintSnapshot, result)
    logLibraryOperation('cache', 'albums.query-page', hit ? 'hit' : 'miss', { ...(code ? {code} : {}), count: queryPages.size, bytes: queryBytes(), elapsedMs: performance.now() - started })
    return result
  }
  /** 后台只发现原group身份；不调用封面状态overlay，不构造或冒充公开counts。 */
  function queryBackgroundCandidates(request: LocalAlbumBackgroundCandidateQuery): LocalAlbumBackgroundCandidatePage {
    const started = performance.now(); let code = 'FULL_FACTS'
    const page = run(() => {
      if (!isLocalAlbumBackgroundCandidateQuery(request) || !roots.has(request.rootId)) return invalid()
      const compact = compactGroups(request.rootId)
      const columns = ['album_key','root_id','edition_id','representative_track_id','revision','title']
      const compactRows = compact ? `[${[...compact.groups.values()].join(',')}]` : null
      const sourceSql = compact ? `WITH group_facts AS MATERIALIZED(SELECT ${columns.map(column => `json_extract(value,'$.${column}') ${column}`).join(',')}
        FROM json_each(@compactRows) WHERE json_extract(value,'$.root_id')=@rootId)` : factsSql
      if (compact) code = 'COMPACT_PAGE'
      const row = statement(`${sourceSql}, candidates AS MATERIALIZED(SELECT ${columns.join(',')} FROM group_facts WHERE root_id=@rootId),
        page_rows AS MATERIALIZED(SELECT * FROM candidates ORDER BY mb_album_sort(title),album_key LIMIT @limit OFFSET @offset),
        page AS(SELECT json_object('albumKey',album_key,'rootId',root_id,'editionId',edition_id,'representativeTrackId',representative_track_id,'revision',revision) item_json FROM page_rows)
        SELECT json_object('total',(SELECT count(*) FROM candidates),'items',json(coalesce((SELECT json_group_array(json(item_json)) FROM page),'[]'))) envelope`)
        .get({ ...(compact ? rootBindings(request.rootId) : cueBindings(request.rootId)), ...(compactRows === null ? {} : { compactRows }), rootId: request.rootId, offset: request.offset, limit: request.limit })
      if (!row || typeof row.envelope !== 'string') return unavailable()
      if (Buffer.byteLength(row.envelope) > LOCAL_ALBUM_BACKGROUND_CANDIDATE_BYTES) return limited()
      const value: unknown = JSON.parse(row.envelope)
      if (!closed(value, ['total','items']) || typeof value.total !== 'number' || !dense(value.items, request.limit)) return unavailable()
      const result = { ...request, total: value.total, hasMore: request.offset + value.items.length < value.total, items: value.items }
      if (!isLocalAlbumBackgroundCandidatePage(result, request)) return unavailable()
      return result
    })
    logLibraryOperation('cache', 'albums.background-candidates', 'complete', { code, count: page.items.length, total: page.total, elapsedMs: performance.now() - started })
    return page
  }
  function memberLocation(request: dto.LocalAlbumTrackQuery, anchorTrackId?: string) {
    const hint = currentMemberHint(request)
    if (hint || !anchorTrackId || !request.albumKey.startsWith('directory-')) return hint
    return currentHint({ ...request, editionId: null })
      ?? coldArtworkHint({ ...request, editionId: null, representativeTrackId: anchorTrackId }, true)
  }
  function queryAlbumMembers(request: dto.LocalAlbumTrackQuery, anchorTrackId?: string): LocalAlbumSqlMemberPage {
    const started = performance.now(); let derivedHit: boolean | undefined, directoryScoped = false, completed = false
    try {
      const result = run(() => {
        if (!dto.isLocalAlbumTrackQuery(request)) return invalid()
        const snapshot = cachedDerived(); derivedHit = snapshot !== null
        let found: ReturnType<typeof find>, rows: Record<string, unknown>[]
        if (snapshot) {
          found = find(request.albumKey, request.rootId)
          rows = indexedRows(snapshot, request.albumKey, request.rootId, request.offset, request.limit)
        } else {
          // 仅借目录定位，点击曲必须仍属于该组。冷读复核目录键及 CUE 闭包，失败回退完整查询。
          const hint = memberLocation(request, anchorTrackId)
          const selectMembers = (scopedHint: typeof hint) => {
            const targetSql = scopedHint ? directorySql(sql, scopedHint.directory, scopedHint.subtree) : sql
            return statement(`${targetSql}, current_group AS MATERIALIZED(SELECT * FROM groups WHERE album_key=@albumKey AND root_id=@rootId),
            page_members AS MATERIALIZED(SELECT * FROM members WHERE album_key=@albumKey AND root_id=@rootId ORDER BY sequence LIMIT @limit OFFSET @offset)
            SELECT json_object(${[...publicSummaryColumns,'directory','artwork_source_revision'].map(column=>`'${column}',g.${column}`).join(',')}) group_json,
              ${factColumns},${selectedRevision} selected_revision,${pageScan} scan_json,p.directory,l.data relation_data,p.disc,p.track_number,p.sequence,
              ${organized ? 'EXISTS(SELECT 1 FROM names n WHERE n.root_id=p.root_id AND n.directory=p.directory) name_failed_member,' : ''}
              ${cueMember} cue_member
            FROM current_group g LEFT JOIN page_members p ON 1 LEFT JOIN source_metadata m ON m.id=p.id
            LEFT JOIN local_catalog_tracks t ON t.id=p.id LEFT JOIN local_catalog_assets a ON a.id=t.asset_id
            LEFT JOIN local_catalog_edition_tracks l ON l.id=p.relation_id ${selection} ORDER BY p.sequence`).all({ ...rootBindings(request.rootId),
              hintDirectory: scopedHint?.directory ?? null, hintPrefix: scopedHint ? scopedHint.directory + '/' : null,
              hintUpper: scopedHint ? scopedHint.directory + '0' : null, cuePayloads: scopedHint?.cuePayloads ?? null,
              albumKey: request.albumKey, rootId: request.rootId, offset: request.offset, limit: request.limit })
          }
          directoryScoped = hint !== null
          // 同一原CTE完整重算目标物理目录；外层LEFT JOIN保留零成员组及越界空页的total。
          let selected = selectMembers(hint)
          if (hint !== null && !selected.length) {
            directoryScoped = false
            selected = selectMembers(null)
          }
          if (!selected.length) return changed()
          const group = JSON.parse(String(selected[0]!.group_json)) as Record<string, unknown>
          if (!opaque(group.artwork_source_revision)) return unavailable()
          found = { album: summary(group), directory: group.directory === null ? null : String(group.directory), artworkSourceRevision: group.artwork_source_revision }
          rows = selected.filter(row => row.id !== null)
        }
        const items: LocalAlbumGroupMember[] = rows.map(row => { const fact = makeFact(row, row.selected_revision === null ? null : String(row.selected_revision), row.scan_json === null ? null : String(row.scan_json)), directory = String(row.directory)
          return { fact, editionLink: row.relation_data === null ? null : JSON.parse(String(row.relation_data)) as dto.AlbumEditionTrack, disc: row.disc === null ? null : Number(row.disc), trackNumber: row.track_number === null ? null : Number(row.track_number), sequence: Number(row.sequence), statuses: [...(fact.hasArtwork ? ['has-artwork' as const] : []), ...(Number(row.cue_member) === 1 && !fact.summary.track.segment ? ['cue-unsplit' as const] : []), ...((organized ? Number(row.name_failed_member) === 1 : names.some(item => item.state === 'failed' && item.rootId === request.rootId && item.directory === directory)) ? ['parse-failed' as const] : []), ...(found.directory === '' && organizations.get(request.rootId)?.role !== 'album' ? ['loose-audio' as const] : []), ...(/^track(?:\d+)?$/iu.test(basename(fact.relative).replace(/\.[^.]+$/u, '')) ? ['track-named-audio' as const] : [])] } })
        return { ...request, album: found.album, directory: found.directory, total: found.album.trackCount, hasMore: request.offset + items.length < found.album.trackCount, items }
      })
      completed = true; return result
    } finally {
      logLibraryOperation('cache', 'albums.members-page', completed ? derivedHit ? 'hit' : 'miss' : 'error', {
        code: derivedHit === undefined ? 'NOT_CHECKED' : derivedHit ? 'DERIVED_HIT' : directoryScoped ? 'DIRECTORY_HINT' : 'DERIVED_MISS', elapsedMs: performance.now() - started,
      })
    }
  }
  // 缓存活动曲目的精确SELECT与反复使用的全库修订首行；原run/readBarrier和完整scope每次仍校验。
  // 沿原2MiB信封上限约束全部条目，来源/SQL/库存水位变化立即丢弃，不能替代授权或业务目录。
  const mobileExactPages = new Map<string, { page: MobileSqlPage; bytes: number }>()
  let mobileExactBarrier = '', mobileExactBytes = 0
  /** 原seeds每个新key必有成员、拒收、无成员CUE或failed-name见证；全表多计只会收紧窄证明。 */
  // 同一结构水位共用一次容量证明。已接受的扫描状态与成员指向同一组，不会额外生成专辑。
  let pointCapacityBarrier: string | undefined
  function pointCapacityKnown(): boolean {
    if (pointCapacityBarrier === operationBarrier || sourceMemberCapacityKnown()) return true
    let upper = names.length
    for (const table of ['local_catalog_tracks','local_catalog_edition_tracks','local_scan_file_state','local_cue_sources']) {
      if (!hasTable(table)) continue
      const condition = table === 'local_scan_file_state' ? " WHERE json_extract(data,'$.outcome') IS NOT 'accepted'" : ''
      const count = Number(statement(`SELECT count(*) n FROM ${table}${condition}`).get()?.n)
      if (!Number.isSafeInteger(count) || count < 0 || (upper += count) > 300_000) return false
    }
    pointCapacityBarrier = operationBarrier
    return true
  }
  function sourceMemberCapacityKnown(): boolean {
    let upper = names.length
    for (const table of ['local_catalog_tracks','local_catalog_edition_tracks','local_scan_file_state','local_cue_sources']) {
      if (!hasTable(table)) continue
      const count = Number(statement(`SELECT count(*) n FROM ${table}`).get()?.n)
      if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(upper + count)) return false
      upper += count
    }
    // CUE多音频、name多成员事件只复用既有member key；无成员时每原payload才至多新增一个key。
    // 超过保守上界不等于实际超限：必须回原精确作者，不拒绝合法库，也不省略原容量检查。
    return upper <= 300_000
  }
  function sourceMemberDirectory(rootId: string, relative: string): string | null {
    const role = organizations.get(rootId)?.role ?? null
    if (role === 'album') return ''
    let directory = parent(relative)
    if (role !== 'artist') return directory
    if (directory && directory.split('/').length > 64) return null
    for (let depth = 0; depth < 64; depth++) {
      if (!directory || !parent(directory)) return directory
      const kind = classifyDirectoryName(basename(directory))
      if (kind === 'disc' || kind === 'format') {
        directory = localAlbumOrganizationBoundaryStep(role, directory, 0, 0, 0); continue
      }
      const numbered = /^\d{1,2}$/u.test(basename(directory).trim()) && Number(basename(directory)) > 0
      if (!numbered && kind !== 'track') return directory
      const selectedParent = parent(directory), prefix = selectedParent + '/'
      const siblings = statement(`SELECT directory,count(DISTINCT asset_id) direct_count FROM (
        SELECT a.id asset_id,mb_album_parent(a.relative) directory FROM local_catalog_assets a
        JOIN local_catalog_tracks t ON t.asset_id=a.id WHERE a.root_id=@memberRoot
        AND a.relative COLLATE BINARY>=@memberPrefix AND a.relative COLLATE BINARY<@memberUpper)
        WHERE mb_album_directory_parent(directory)=@memberParent GROUP BY directory`)
        .iterate({ memberRoot: rootId, memberPrefix: prefix, memberUpper: selectedParent + '0', memberParent: selectedParent })
      let direct = 0, siblingCount = 0, numberedSiblings = 0, allTrack = true
      for (const sibling of siblings) {
        assertReadActive()
        const name = sibling.directory, count = Number(sibling.direct_count)
        if (typeof name !== 'string' || !isLocalAlbumPrivateRelative(name,true) || !Number.isSafeInteger(count) || count < 1) return unavailable()
        if (++siblingCount > 300_000) return null
        if (name === directory) direct = count
        numberedSiblings += /^\d{1,2}$/u.test(basename(name).trim()) && Number(basename(name)) > 0 ? 1 : 0
        allTrack &&= count <= 1 && classifyDirectoryName(basename(name)) === 'track'
      }
      const next = localAlbumOrganizationBoundaryStep(role, directory, direct, numberedSiblings, siblingCount >= 2 && allTrack ? 1 : 0)
      if (next === directory) return directory
      directory = next
    }
    return null
  }
  /** 只证明Source所需的当前成员；完整detail由原Owner再核，不制造整组summary或库存状态。 */
  function sourceMemberIdentity(request: LocalAlbumSourceMemberRequest): LocalAlbumSourceMemberResult | null {
    const started = performance.now(); let completed = false, result: LocalAlbumSourceMemberResult | null = null
    try {
    result = run(() => {
      if (!closed(request,['trackId','groupHash','editionId']) || !dto.isCollectionId(request.trackId)
        || (request.groupHash === null) === (request.editionId === null)
        || request.groupHash !== null && !/^[a-f0-9]{64}$/u.test(request.groupHash)
        || request.editionId !== null && !dto.isCollectionId(request.editionId)) return invalid()
      if (!source.sourceLookup || !pointCapacityKnown()) return null
      const row = statement(`${memberProjection()} SELECT * FROM candidates WHERE id=@seedTrackId AND mb_album_root(root_id)=1`)
        .get({ ...rootBindings(null), memberPage: JSON.stringify([{ id: request.trackId }]), seedTrackId: request.trackId })
      let legacyGroupCount: number | null = null
      if (request.editionId !== null) {
        const seen = new Set<string>()
        for (const root of statement(`SELECT DISTINCT a.root_id FROM local_catalog_edition_tracks l
          JOIN local_catalog_tracks t ON t.id=l.track_id JOIN local_catalog_assets a ON a.id=t.asset_id
          WHERE l.edition_id=? AND json_extract(l.data,'$.active')=1`).iterate(request.editionId)) {
          if (typeof root.root_id !== 'string') return unavailable()
          if (roots.has(root.root_id)) seen.add(root.root_id)
          if (seen.size > 1) break
        }
        legacyGroupCount = seen.size
        if (legacyGroupCount !== 1) return { legacyGroupCount, items: [] }
      }
      if (!row) return { legacyGroupCount, items: [] }
      const selected = makeFact(row, null, null), { track, asset, versionTokens } = selected.summary
      const rootId = asset.libraryRootId, root = roots.get(rootId)?.root
      if (!root || track.id !== request.trackId || track.assetId !== asset.id) return unavailable()
      // Root与asset修订/来源错配仍交原detailFor公共作者判409，不在此降成临时503。
      const fact = { relative: selected.relative, summary: selected.summary, rawMetadata: selected.rawMetadata }
      const versions = [...new Set(versionTokens.filter(token => token.source === 'album' && (token.kind === 'edition' || token.kind === 'format')).map(token => token.raw))].sort()
      const items: LocalAlbumSourceMemberIdentity[] = []
      let relations = 0
      for (const saved of statement("SELECT data,edition_id FROM local_catalog_edition_tracks WHERE track_id=? AND json_extract(data,'$.active')=1").iterate(track.id)) {
        relations++
        const albumKey = memberAlbumKey(rootId,saved.edition_id,'',fact.rawMetadata.album,JSON.stringify(versions)), groupHash = hash([rootId,albumKey])
        if (request.groupHash !== null ? request.groupHash !== groupHash : request.editionId !== saved.edition_id) continue
        const link = JSON.parse(String(saved.data)) as dto.AlbumEditionTrack
        if (!dto.isAlbumEditionTrack(link) || !link.active || link.trackId !== track.id || link.editionId !== saved.edition_id) return unavailable()
        items.push({ rootId,albumKey,groupHash,editionId:link.editionId,fact,editionLink:link })
        if (items.length === 2) break
      }
      if (!relations && request.editionId === null) {
        const directory = sourceMemberDirectory(rootId, fact.relative)
        if (directory === null) return null
        let albumKey = memberAlbumKey(rootId,null,directory,fact.rawMetadata.album,JSON.stringify(versions))
        // 冷启动时 Owner 未必拥有子进程的专辑缓存。先用路径索引排除不满足发行推断数量的目录，
        // 其余只重核当前物理目录的同一套规则，不能因缺缓存回退成全库来源解码。
        if (directory && (organizations.get(rootId)?.role ?? 'catalog') === 'catalog') {
          const compact = cachedCompact(rootId) ?? cachedCompact(null)
          if (!compact?.groups.has(groupIdentity(rootId, albumKey))) {
            const discInfo = releaseParentDirectory(directory)
            const scopeDir = discInfo ? discInfo.parentDir : directory
            const subtree = discInfo !== null
            const params = { ...rootBindings(rootId), hintDirectory: scopeDir, hintPrefix: scopeDir + '/',
              hintUpper: scopeDir + '0', seedTrackId: track.id }
            const maxScan = subtree ? 1001 : 201
            const countSql = subtree
              ? `SELECT count(*) n FROM (SELECT 1 FROM local_catalog_assets a
                  JOIN local_catalog_tracks t ON t.asset_id=a.id WHERE a.root_id=@root AND a.relative COLLATE BINARY>=@hintPrefix
                  AND a.relative COLLATE BINARY<@hintUpper LIMIT ${maxScan})`
              : `SELECT count(*) n FROM (SELECT 1 FROM local_catalog_assets a
                  JOIN local_catalog_tracks t ON t.asset_id=a.id WHERE a.root_id=@root AND a.relative COLLATE BINARY>=@hintPrefix
                  AND a.relative COLLATE BINARY<@hintUpper AND instr(substr(a.relative,length(@hintPrefix)+1),'/')=0 LIMIT ${maxScan})`
            const count = Number(statement(countSql).get(params)?.n)
            if (subtree ? (count >= 2 && count <= 1000) : (count >= 4 && count <= 200)) {
              const current = statement(directorySql(`${factsSql} SELECT album_key FROM prepared WHERE id=@seedTrackId`, scopeDir, subtree)).get(params)
              if (typeof current?.album_key !== 'string') return null
              albumKey = current.album_key
            }
          }
        }
        const groupHash = hash([rootId,albumKey])
        if (groupHash === request.groupHash) items.push({ rootId,albumKey,groupHash,editionId:null,fact,editionLink:null })
      }
      const result = { legacyGroupCount, items }
      if (Buffer.byteLength(JSON.stringify(result)) > LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES) return limited()
      return result
    })
    completed = true; return result
    } finally {
      // 沿原有界指标只记录point/保留精确路径、耗时和0/1/多义计数，不记请求身份或字段正文。
      logLibraryOperation('cache','albums.mobile-members',completed ? 'complete' : 'error', {
        code: completed ? result === null ? 'SOURCE_MEMBER_EXACT' : 'SOURCE_MEMBER_POINT' : 'SOURCE_MEMBER_NOT_CHECKED',
        elapsedMs: performance.now() - started, ...(result ? {count:result.items.length} : {}),
      })
    }
  }
  /** 手机分组复用原有完整摘要与库存overlay；成员事实仍沿原SELECT读取。 */
  function queryMobile(request: LocalAlbumSqlMobileQuery): MobileSqlPage {
    const started = performance.now(); let code = 'NOT_CHECKED', completed = false, metricAction: 'albums.mobile-groups' | 'albums.mobile-members' = 'albums.mobile-groups', observedTotal: number | undefined, observedCount: number | undefined
    try {
    const result = run(() => {
      if (!closed(request, ['kind','offset','limit','query','rootId','albumKey','trackId','editionId','groupHash'])
        || !['groups','members'].includes(request.kind) || !Number.isSafeInteger(request.offset) || request.offset < 0
        || !Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 100
        || !dto.isLocalCatalogText(request.query, true) || [...request.query].length > 200
        || request.rootId !== null && (!dto.isCollectionId(request.rootId) || !roots.has(request.rootId))
        || request.albumKey !== null && !opaque(request.albumKey) || request.trackId !== null && !dto.isCollectionId(request.trackId)
        || request.editionId !== null && !dto.isCollectionId(request.editionId)
        || request.groupHash !== null && (typeof request.groupHash !== 'string' || !/^[a-f0-9]{64}$/u.test(request.groupHash))) return invalid()
      metricAction = request.kind === 'members' ? 'albums.mobile-members' : 'albums.mobile-groups'
      if (mobileExactBarrier !== operationBarrier) { mobileExactPages.clear(); mobileExactBytes = 0; mobileExactBarrier = operationBarrier }
      const scopeRevision = request.kind === 'groups' && request.limit === 1 && request.rootId === null
        && request.albumKey === null && request.trackId === null && request.editionId === null && request.groupHash === null
      const exact = request.offset === 0 && request.limit <= 2 && request.query === ''
        && (request.kind === 'members' && request.trackId !== null || request.kind === 'groups' && request.editionId !== null || scopeRevision)
      const exactKey = exact ? JSON.stringify(request) : null, previous = exactKey === null ? undefined : mobileExactPages.get(exactKey)
      if (previous) { code = 'EXACT_CACHE'; return structuredClone(previous.page) }
      // 容量属于整个scope；局部页不能把其它根或未命中筛选的专辑排除在30万闭包之外。
      const params = { ...rootBindings(null), ...request, query: request.query.trim() }
      const readTotal = (text: string, values = params): number => {
        const row = statement(text).get(values), globalTotal = Number(row?.global_total)
        if (!Number.isSafeInteger(globalTotal) || globalTotal < 0) return unavailable()
        if (globalTotal > 300_000) return limited()
        return Number(row?.total)
      }
      const groupWhere = `(@rootId IS NULL OR g.root_id=@rootId) AND (@albumKey IS NULL OR g.album_key=@albumKey)
        AND (@editionId IS NULL OR g.edition_id=@editionId)
        AND (@groupHash IS NULL OR mb_album_group_hash(g.root_id,g.album_key)=@groupHash)`
      const order = 'mb_album_sort(g.title),g.album_key'
      const groupColumns = [...publicSummaryColumns, 'directory', 'artwork_source_revision', ...(structureOnly ? ['source_has_artwork'] : [])]
      const groupJson = `json_object(${groupColumns.map(column => `'${column}',g.${column}`).join(',')})`
      const projectGroup = (row: Record<string, unknown>): MobileSqlRow => {
        const album = structureOnly ? structureAlbum(row) : summary(row)
        if (!roots.has(album.rootId) || row.root_id !== album.rootId || row.album_key !== album.id
          || typeof row.artwork_source_revision !== 'string' || !/^[a-f0-9]{64}$/u.test(row.artwork_source_revision)) return unavailable()
        if (structureOnly) {
          if (typeof row.revision !== 'string' || !/^[a-f0-9]{64}$/u.test(row.revision)) return unavailable()
          return { album, groupHash: hash([album.rootId, album.id]), artworkSourceRevision: row.artwork_source_revision,
            structureRevision: row.revision, sourceHasArtwork: Number(row.source_has_artwork) === 1, online: Number(row.online) === 1, member: null }
        }
        return { album: album as dto.LocalAlbumSummary, groupHash: hash([album.rootId, album.id]), artworkSourceRevision: row.artwork_source_revision, member: null }
      }
      let selectedCompact: { snapshot: CompactSnapshot; rows: readonly string[] } | undefined
      function mobileRows(compact: CompactSnapshot): readonly string[] {
        if (selectedCompact?.snapshot === compact) return selectedCompact.rows
        if (request.rootId !== null && request.albumKey !== null) {
          const identity = groupIdentity(request.rootId, request.albumKey)
          const raw = compact.groups.get(identity)
          const rows: string[] = []
          if (raw !== undefined
            && (request.groupHash === null || hash([request.rootId, request.albumKey]) === request.groupHash)
            && (request.editionId === null || (JSON.parse(raw) as Record<string, unknown>).edition_id === request.editionId)) {
            rows.push(raw)
          }
          selectedCompact = { snapshot: compact, rows }; return rows
        }
        if (request.rootId === null && request.albumKey !== null) {
          let byAlbumKey = compact.byAlbumKey
          if (!byAlbumKey) {
            byAlbumKey = new Map<string, string[]>()
            for (const identity of compact.groups.keys()) {
              const pair = JSON.parse(identity) as [string, string]
              const list = byAlbumKey.get(pair[1])
              if (list) list.push(identity); else byAlbumKey.set(pair[1], [identity])
            }
            compact.byAlbumKey = byAlbumKey
          }
          const rows: string[] = []
          for (const identity of byAlbumKey.get(request.albumKey) ?? []) {
            const raw = compact.groups.get(identity)
            if (raw === undefined) continue
            if (request.groupHash !== null && hash(JSON.parse(identity)) !== request.groupHash) continue
            if (request.editionId !== null && (JSON.parse(raw) as Record<string, unknown>).edition_id !== request.editionId) continue
            rows.push(raw)
          }
          selectedCompact = { snapshot: compact, rows }; return rows
        }
        const rows: string[] = []
        for (const [identity, raw] of compact.groups) {
          // 精确地址先按已核两列键选候选；仍由下方原SQLite筛选和库存overlay证明输出。
          if (request.rootId !== null || request.albumKey !== null || request.groupHash !== null) {
            const pair = JSON.parse(identity) as [string, string]
            if (request.rootId !== null && pair[0] !== request.rootId || request.albumKey !== null && pair[1] !== request.albumKey
              || request.groupHash !== null && hash(pair) !== request.groupHash) continue
          }
          if (request.editionId !== null && (JSON.parse(raw) as Record<string, unknown>).edition_id !== request.editionId) continue
          rows.push(raw)
        }
        selectedCompact = { snapshot: compact, rows }; return rows
      }
      // 和桌面页共用原4MiB位置索引预算。只缓存原SQLite算出的顺序及成员偏移，
      // 每页仍经run完整屏障，再对本页执行当前库存overlay或原成员SELECT。
      function mobileOrder(compact: CompactSnapshot): { keys: readonly string[]; offsets: readonly number[] } | null {
        if (request.trackId !== null || request.kind === 'members' && request.query !== '') return null
        const key = JSON.stringify(['mobile-order', request.query, request.rootId, request.albumKey, request.editionId, request.groupHash])
        const unfiltered = request.query === '' && request.rootId === null && request.albumKey === null && request.editionId === null && request.groupHash === null
        const saved = queryIndex?.key === key && queryIndex.structureBarrier === operationStructureBarrier ? queryIndex : undefined
        if (saved) {
          const currentCounts = { ...params, orderedTotal: saved.total, mobileGlobalTotal: compact.groups.size }
          if (readTotal('SELECT @orderedTotal total,@mobileGlobalTotal global_total', currentCounts) !== saved.total) return changed()
          return { keys: saved.keys, offsets: saved.offsets ?? (saved.offsets = JSON.parse(saved.counts) as number[]) }
        }
        if (unfiltered) {
          const entry = operationCompact ?? compactSnapshots.get(db)
          const cachedOrder = entry && entry.snapshot === compact && entry.barrier === operationStructureBarrier
            && sameAuthor(entry.author, initialAuthor) && entry.inventory === scope.lyricsInventory
            && entry.artworkInventory === scope.artworkInventory && entry.mobileOrder?.key === key
            ? entry.mobileOrder : undefined
          if (cachedOrder) {
            const currentCounts = { ...params, orderedTotal: cachedOrder.total, mobileGlobalTotal: compact.groups.size }
            if (readTotal('SELECT @orderedTotal total,@mobileGlobalTotal global_total', currentCounts) !== cachedOrder.total) return changed()
            operationQueryIndex = { key, keys: cachedOrder.keys, counts: '', offsets: cachedOrder.offsets, total: cachedOrder.total, bytes: cachedOrder.bytes, structureBarrier: operationStructureBarrier }
            return { keys: cachedOrder.keys, offsets: cachedOrder.offsets }
          }
        }
        const values = { ...params, compactRows: `[${mobileRows(compact).join(',')}]`, mobileGlobalTotal: compact.groups.size }
        // 全scope容量与自然排序首次仍由原SQLite证明；只提取筛选与排序列，单次扫描完成count与有序键。
        const orderSql = unfiltered
          ? `WITH group_facts AS MATERIALIZED(SELECT json_extract(value,'$.root_id') root_id,json_extract(value,'$.album_key') album_key,json_extract(value,'$.title') title,json_extract(value,'$.track_count') track_count FROM json_each(@compactRows))
            SELECT count(*) total,@mobileGlobalTotal global_total,
              coalesce((SELECT json_group_array(json_array(root_id,album_key,track_count)) FROM (SELECT g.root_id,g.album_key,g.track_count FROM group_facts g ORDER BY ${order} LIMIT ${COMPACT_MAX_GROUPS + 1})),'[]') ordered_keys
            FROM group_facts g`
          : `WITH group_facts AS MATERIALIZED(SELECT json_extract(value,'$.root_id') root_id,json_extract(value,'$.album_key') album_key,json_extract(value,'$.edition_id') edition_id,json_extract(value,'$.title') title,json_extract(value,'$.artists') artists,json_extract(value,'$.year') year,json_extract(value,'$.version_label') version_label,json_extract(value,'$.source_label') source_label,json_extract(value,'$.track_count') track_count FROM json_each(@compactRows)),
              matched_groups AS MATERIALIZED(SELECT g.root_id,g.album_key,g.title,g.track_count FROM group_facts g WHERE ${groupWhere} AND mb_album_match(g.title,g.artists,g.year,g.version_label,g.source_label,@query)=1)
            SELECT count(*) total,@mobileGlobalTotal global_total,
              coalesce((SELECT json_group_array(json_array(root_id,album_key,track_count)) FROM (SELECT g.root_id,g.album_key,g.track_count FROM matched_groups g ORDER BY ${order} LIMIT ${COMPACT_MAX_GROUPS + 1})),'[]') ordered_keys
            FROM matched_groups g`
        const row = statement(orderSql).get(values)
        const globalTotal = Number(row?.global_total)
        if (!Number.isSafeInteger(globalTotal) || globalTotal < 0) return unavailable()
        if (globalTotal > 300_000) return limited()
        const total = Number(row?.total)
        if (!Number.isSafeInteger(total) || total < 0) return unavailable()
        if (!row || typeof row.ordered_keys !== 'string' || Buffer.byteLength(row.ordered_keys) > QUERY_PAGE_MAX_BYTES) return null
        const pairs: unknown = JSON.parse(row.ordered_keys)
        if (!dense(pairs, COMPACT_MAX_GROUPS) || pairs.length !== total) return unavailable()
        const keys: string[] = [], offsets = [0]
        for (const pair of pairs) {
          if (!dense(pair, 3) || pair.length !== 3 || typeof pair[0] !== 'string' || !roots.has(pair[0]) || !opaque(pair[1])
            || !Number.isSafeInteger(pair[2]) || Number(pair[2]) < 0) return unavailable()
          const identity = groupIdentity(pair[0], pair[1]), next = offsets[offsets.length - 1]! + Number(pair[2])
          if (!compact.groups.has(identity) || !Number.isSafeInteger(next)) return unavailable()
          keys.push(identity); offsets.push(next)
        }
        if (new Set(keys).size !== keys.length) return unavailable()
        const counts = JSON.stringify(offsets), bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(keys)) + Buffer.byteLength(counts)
        if (bytes > QUERY_PAGE_MAX_BYTES) return null
        // 高频单封面地址不挤走整库分页的位置索引；其候选本就只有少数行。
        if (request.rootId === null && request.albumKey === null && request.editionId === null && request.groupHash === null) {
          operationQueryIndex = { key, keys, counts, offsets, total, bytes, structureBarrier: operationStructureBarrier }
          if (unfiltered) operationCompactOrder = { snapshot: compact, order: { key, keys, offsets, total, bytes } }
        }
        return { keys, offsets }
      }
      let total: number, items: readonly MobileSqlRow[]
      if (request.kind === 'groups') {
        // Compact只含分组摘要，带trackId的筛选仍须由原members证明实际关系。
        const compact = request.trackId === null ? compactGroups(null) : null
        const where = `${groupWhere} AND mb_album_match(g.title,g.artists,g.year,g.version_label,g.source_label,@query)=1
          AND ${request.trackId === null ? '1' : 'EXISTS(SELECT 1 FROM members p WHERE p.root_id=g.root_id AND p.album_key=g.album_key AND p.id=@trackId)'}`
        if (compact) {
          const ordered = mobileOrder(compact)
          if (ordered) {
            code = 'COMPACT_FAST'
            total = ordered.keys.length
            const selected = ordered.keys.slice(request.offset, request.offset + request.limit)
            const rows = selected.map(identity => { const row = compact.groups.get(identity); if (row === undefined) return changed(); return row })
            items = statement(`${compactFactsSql()}, mobile_page_groups AS MATERIALIZED(SELECT * FROM group_facts),${artworkOverlay('mobile_page_groups')}
              SELECT g.* FROM groups g ORDER BY ${order}`).all({ ...params, compactRows: `[${rows.join(',')}]` }).map(projectGroup)
            if (items.length !== selected.length || items.some((item, index) => groupIdentity(item.album.rootId, item.album.id) !== selected[index])) return changed()
          } else {
            const compactSource = compactRowsSql(mobileRows(compact))
            if (compactSource) {
              code = 'COMPACT_FAST'
              const groupParams = { ...params, compactRows: compactSource.compactRows }
              // 搜索、范围和顺序只依赖结构摘要；先选页，再核该页库存，不能为count读取全部封面。
              total = readTotal(`${compactFactsSql()} SELECT count(*) total,(SELECT count(*) FROM group_facts) global_total FROM group_facts g WHERE ${where}`, groupParams)
              items = statement(`${compactFactsSql()}, mobile_page_groups AS MATERIALIZED(SELECT g.* FROM group_facts g WHERE ${where}
                ORDER BY ${order} LIMIT @limit OFFSET @offset),${artworkOverlay('mobile_page_groups')}
                SELECT g.* FROM groups g ORDER BY ${order}`).all(groupParams).map(projectGroup)
            } else {
              code = 'FULL_FALLBACK'
              total = readTotal(`${sql} SELECT count(*) total,(SELECT count(*) FROM groups) global_total FROM groups g WHERE ${where}`, params)
              items = statement(`${sql} SELECT g.* FROM groups g WHERE ${where} ORDER BY ${order} LIMIT @limit OFFSET @offset`).all(params).map(projectGroup)
            }
          }
        } else {
          code = 'FULL_FALLBACK'
          total = readTotal(`${sql} SELECT count(*) total,(SELECT count(*) FROM groups) global_total FROM groups g WHERE ${where}`, params)
          items = statement(`${sql} SELECT g.* FROM groups g WHERE ${where} ORDER BY ${order} LIMIT @limit OFFSET @offset`).all(params).map(projectGroup)
        }
      } else {
        // 保留原移动曲目完整搜索域；不从标题另建分组或提前裁剪真实成员关系。
        // 发行候选与当前曲目无相关依赖；SQLite只构建一次集合，避免按每首歌扫描活动关系。
        const search = `(@query='' OR ${['title','artist','album','year'].flatMap(field => [`instr(lower(coalesce(mobile_metadata.raw_${field},'')),lower(@query))>0`, `instr(lower(coalesce(mobile_metadata.effective_${field},'')),lower(@query))>0`]).join(' OR ')}
          OR mobile_metadata.id IN(SELECT search_link.track_id FROM local_catalog_edition_tracks search_link JOIN local_catalog_editions search_edition ON search_edition.id=search_link.edition_id
            WHERE json_extract(search_link.data,'$.active')=1
              AND (instr(lower(json_extract(search_edition.data,'$.title')),lower(@query))>0 OR instr(lower(json_extract(search_edition.data,'$.edition')),lower(@query))>0)))`
        const from = `FROM members p JOIN groups g ON g.root_id=p.root_id AND g.album_key=p.album_key
          JOIN source_metadata mobile_metadata ON mobile_metadata.id=p.id WHERE ${groupWhere} AND (@trackId IS NULL OR p.id=@trackId) AND ${search}`
        const readMembers = (targetSql: string, values: typeof params) => statement(`${targetSql}, page_members AS MATERIALIZED(SELECT p.*,${groupJson} album_json ${from}
          ORDER BY ${order},p.sequence,p.id LIMIT @limit OFFSET @offset)
          SELECT ${factColumns},${selectedRevision} selected_revision,${pageScan} scan_json,p.directory,l.data relation_data,
            p.root_id member_root_id,p.album_key member_album_key,p.id member_track_id,p.asset_record_id member_asset_id,
            p.disc,p.track_number,p.sequence,p.album_json,(${cueMember}) cue_member${organized ? ',EXISTS(SELECT 1 FROM names n WHERE n.root_id=p.root_id AND n.directory=p.directory) name_failed_member' : ''}
          FROM page_members p ${pageFactJoins}
          ORDER BY mb_album_sort(json_extract(p.album_json,'$.title')),p.album_key,p.sequence,p.id`).all(values)
        const projectMember = (row: Record<string, unknown>): MobileSqlRow => {
          const rawGroup = JSON.parse(String(row.album_json)) as Record<string, unknown>, group = projectGroup(rawGroup)
          const fact = makeFact(row, row.selected_revision === null ? null : String(row.selected_revision), row.scan_json === null ? null : String(row.scan_json))
          if (row.member_root_id !== group.album.rootId || row.member_album_key !== group.album.id
            || row.member_track_id !== fact.summary.track.id || row.member_asset_id !== fact.summary.asset.id
            || fact.summary.asset.libraryRootId !== group.album.rootId) return unavailable()
          const editionLink = row.relation_data === null ? null : JSON.parse(String(row.relation_data)) as dto.AlbumEditionTrack
          if (editionLink === null ? group.album.editionId !== null : !dto.isAlbumEditionTrack(editionLink) || !editionLink.active
            || editionLink.editionId !== group.album.editionId || editionLink.trackId !== fact.summary.track.id) return unavailable()
          const directory = String(row.directory)
          const member: LocalAlbumGroupMember = { fact, editionLink, disc: row.disc === null ? null : Number(row.disc),
            trackNumber: row.track_number === null ? null : Number(row.track_number), sequence: Number(row.sequence),
            statuses: [...(fact.hasArtwork ? ['has-artwork' as const] : []), ...(Number(row.cue_member) === 1 && !fact.summary.track.segment ? ['cue-unsplit' as const] : []),
              ...((organized ? Number(row.name_failed_member) === 1 : names.some(item => item.state === 'failed' && item.rootId === group.album.rootId && item.directory === directory)) ? ['parse-failed' as const] : []),
              ...(rawGroup.directory === '' && organizations.get(group.album.rootId)?.role !== 'album' ? ['loose-audio' as const] : []),
              ...(/^track(?:\d+)?$/iu.test(basename(fact.relative).replace(/\.[^.]+$/u, '')) ? ['track-named-audio' as const] : [])] }
          return { ...group, member }
        }
        type DirectoryPlan = { rootId: string; albumKey: string; offset: number; limit: number;
          hint: NonNullable<ReturnType<typeof currentMemberHint>>; size: number; revision: unknown; artworkRevision: unknown }
        /** 只合并本次同步run中已证明的静态目录计划；成员、扫描和库存仍由原CTE逐行实读。 */
        function readPlanMembers(plans: readonly DirectoryPlan[]): Record<string, unknown>[] | null {
          // 复杂组织或多碟子树计划仍逐组读取；单目录没有重复物化需要消除。
          if (!source.sourceLookup || organized || plans.length < 2 || plans.length > 100
            || plans.some(plan => plan.hint.subtree) || !sql.startsWith('WITH ')) return null
          const packedPlans = JSON.stringify(plans.map((plan, index) => ({ ordinal: index, rootId: plan.rootId, albumKey: plan.albumKey,
            directory: plan.hint.directory, prefix: plan.hint.directory + '/', upper: plan.hint.directory + '0', offset: plan.offset, limit: plan.limit })))
          if (Buffer.byteLength(packedPlans) > LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES) return null
          // hint已在本次同步run核过完整CUE闭包。只借同屏障的原行号并集，
          // 不按payload去重，也不把跨目录、未知引用或复杂组织当普通目录。
          let cuePayloads = '[]'
          if (plans.some(plan => plan.hint.cuePayloads !== '[]')) {
            const cue = cueEntry(request.rootId)?.snapshot
            if (!cue) return null
            const selected = new Set<number>(), payloads: string[] = []
            let bytes = Buffer.byteLength(packedPlans) + 2
            for (const plan of plans) {
              const key = groupIdentity(plan.rootId, plan.hint.directory)
              if (cue.unknownRoots.has(plan.rootId) || cue.unsafe.has(key)
                || packCues(cue, plan.rootId, plan.hint.directory) !== plan.hint.cuePayloads) return null
              for (const rowId of cue.directories.get(key) ?? []) {
                if (selected.has(rowId)) continue
                const payload = cue.payloads.get(rowId)
                if (typeof payload !== 'string') return unavailable()
                bytes += Buffer.byteLength(payload) + (payloads.length ? 1 : 0)
                if (bytes > LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES) return null
                selected.add(rowId); payloads.push(payload)
              }
            }
            cuePayloads = `[${payloads.join(',')}]`
          }
          const inDirectory = (root: string, relative: string): string => `EXISTS(SELECT 1 FROM mobile_plan_directories mobile_directory
            WHERE mobile_directory.root_id=${root} AND (mobile_directory.directory='' AND instr(${relative},'/')=0
              OR mobile_directory.directory<>'' AND ${relative}>=mobile_directory.prefix AND ${relative}<mobile_directory.upper
              AND instr(substr(${relative},length(mobile_directory.prefix)+1),'/')=0))`
          // plans是本次run已核的互不重叠直属目录。先由原位置索引定位，再执行原事实CTE；
          // 相关EXISTS只用于这些候选，不能让每个暖页重新过滤所有根的assets/scan行。
          const positions = (table: string, root: string, relative: string, columns: string): string => `SELECT ${columns}
            FROM mobile_plan_directories mobile_position CROSS JOIN ${table}
            WHERE mobile_position.directory<>'' AND ${root}=mobile_position.root_id
              AND ${relative}>=mobile_position.prefix AND ${relative}<mobile_position.upper
              AND instr(substr(${relative},length(mobile_position.prefix)+1),'/')=0
            UNION ALL SELECT ${columns} FROM mobile_plan_directories mobile_position CROSS JOIN ${table}
            WHERE mobile_position.directory='' AND ${root}=mobile_position.root_id AND instr(${relative},'/')=0`
          const sourceMarkSql = sourceMarks(false)
          if (!sql.includes(sourceMarkSql) || !sql.includes('FROM candidates c WHERE')) return null
          let plannedSql = sql.replace(sourceMarkSql, `SELECT t.id,mb_album_source_ordinal(t.id) ordinal
            FROM mobile_plan_assets mobile_asset CROSS JOIN local_catalog_tracks t ON t.asset_id=mobile_asset.id`)
          const hasScanPositions = scanFiles.includes('FROM local_scan_file_state WHERE')
          if (hasScanPositions) plannedSql = plannedSql.replace(scanFiles, scanFiles.replace('FROM local_scan_file_state WHERE',
            `FROM mobile_plan_scan_positions mobile_scan_position CROSS JOIN local_scan_file_state
              ON local_scan_file_state.library_root_id=mobile_scan_position.mobile_root_id
                AND local_scan_file_state.relative=mobile_scan_position.mobile_relative WHERE`))
          for (const [root, relative] of [['a.root_id', 'a.relative'], ['c.root_id', 'c.relative'], ['library_root_id', 'relative']] as const) {
            plannedSql = plannedSql.replaceAll(directoryGuard(relative), inDirectory(root, relative))
              .replaceAll(`(@root IS NULL OR ${root}=@root)`, `${root} IN(SELECT root_id FROM mobile_plan_directories)`)
          }
          // candidates原来允许没有Source字段的行；此路只物化本次原source_marks完整选中的位置。
          // readPlanMembers 仅用于已证明的单目录分组（subtree=false），禁止跨批内偶然同页的子碟目录触发局部多碟合并。
          plannedSql = plannedSql.replace('FROM candidates c WHERE', 'FROM source_marks mobile_mark CROSS JOIN candidates c ON mobile_mark.id=c.id WHERE')
            .replaceAll('AND mb_release_parent(directory) IS NOT NULL', 'AND 0')
            .replace("(@hintDirectory IS NULL OR json_extract(value,'$.directory')=@hintDirectory)",
              "EXISTS(SELECT 1 FROM mobile_plan_directories mobile_name WHERE mobile_name.root_id=json_extract(value,'$.rootId') AND mobile_name.directory=json_extract(value,'$.directory'))")
          const planSql = `WITH mobile_plans AS MATERIALIZED(SELECT CAST(key AS INTEGER) plan_ordinal,
              json_extract(value,'$.rootId') root_id,json_extract(value,'$.albumKey') album_key,json_extract(value,'$.directory') directory,
              json_extract(value,'$.prefix') prefix,json_extract(value,'$.upper') upper,json_extract(value,'$.offset') start_offset,json_extract(value,'$.limit') page_limit
              FROM json_each(@mobilePlans)),
            mobile_plan_directories AS MATERIALIZED(SELECT DISTINCT root_id,directory,prefix,upper FROM mobile_plans),
            mobile_plan_assets AS MATERIALIZED(${positions('local_catalog_assets a', 'a.root_id', 'a.relative', 'a.id')}),
            ${hasScanPositions ? `mobile_plan_scan_positions AS MATERIALIZED(${positions('local_scan_file_state mobile_scan', 'mobile_scan.library_root_id', 'mobile_scan.relative', 'mobile_scan.library_root_id mobile_root_id,mobile_scan.relative mobile_relative')}),` : ''}
            ${plannedSql.slice('WITH '.length)},
            mobile_ranked AS MATERIALIZED(SELECT p.*,${groupJson} album_json,mp.plan_ordinal,mp.start_offset,mp.page_limit,
              ROW_NUMBER() OVER(PARTITION BY mp.plan_ordinal ORDER BY ${order},p.sequence,p.id) plan_position
              ${from.replace('FROM members p', 'FROM mobile_plans mp JOIN members p ON p.root_id=mp.root_id AND p.album_key=mp.album_key')}),
            page_members AS MATERIALIZED(SELECT * FROM mobile_ranked WHERE plan_position>start_offset AND plan_position<=start_offset+page_limit)
            SELECT ${factColumns},${selectedRevision} selected_revision,${pageScan} scan_json,p.directory,l.data relation_data,
              p.root_id member_root_id,p.album_key member_album_key,p.id member_track_id,p.asset_record_id member_asset_id,
              p.disc,p.track_number,p.sequence,p.album_json,(${cueMember}) cue_member,p.plan_ordinal,p.plan_position
            FROM page_members p ${pageFactJoins} ORDER BY p.plan_ordinal,p.plan_position`
          return statement(planSql).all({ ...params, root: coverageRoot(null), hintDirectory: null, hintPrefix: null, hintUpper: null,
            cuePayloads, mobilePlans: packedPlans })
        }
        function searchDirectoryPage(): MobileSqlPage | null {
          const compact = cachedCompact(null)
          if (!compact || !source.sourceLookup || organized || request.trackId !== null) return null
          const values = { ...params, mobileGlobalTotal: compact.groups.size }
          // 原raw/effective及任一活动发行的匹配谓词先找无发行目录分组及精确命中数；不构造scan、摘要或全库成员排序。
          // 有活动发行的匹配曲目或与Compact物理目录不一致的组仍交回原完整关系SQL，不能凭目录提示推断跨目录发行。
          const candidates = statement(`${projection.replace('source_full AS (SELECT', 'source_full AS MATERIALIZED(SELECT')},
            matched_candidates AS (SELECT c.root_id,mb_album_parent(c.relative) directory,
              mb_album_key(c.root_id,NULL,mb_album_parent(c.relative),c.raw_album,mb_album_version(c.raw_title,c.raw_artist,c.raw_album)) album_key,
              EXISTS(SELECT 1 FROM local_catalog_edition_tracks l WHERE l.track_id=c.id AND json_extract(l.data,'$.active')=1) linked
              FROM candidates c WHERE mb_album_root(c.root_id)=1 AND (@root IS NULL OR c.root_id=@root)
                AND ${search.replaceAll('mobile_metadata.', 'c.')})
            SELECT root_id,directory,album_key,count(*) matched,max(linked) linked
            FROM matched_candidates GROUP BY root_id,directory,album_key LIMIT ${COMPACT_MAX_GROUPS + 1} /* mb_album_mobile_search_candidates */`).all(params)
          if (candidates.length > COMPACT_MAX_GROUPS || candidates.some(row => Number(row.linked) !== 0)) return null
          // 即使零命中，容量仍属于已通过同屏障完整核验的原scope，不用筛选后的0掩盖全局超限。
          readTotal('SELECT 0 total,@mobileGlobalTotal global_total', values)
          if (!candidates.length) { code = 'SEARCH_DIRECTORY_FAST'; return { revision: scope.revision, total: 0, items: [] } }
          const rows: string[] = [], matchedCounts = new Map<string, number>()
          for (const row of candidates) {
            assertReadActive()
            const matched = Number(row.matched)
            if (typeof row.root_id !== 'string' || !roots.has(row.root_id)
              || typeof row.directory !== 'string' || !isLocalAlbumPrivateRelative(row.directory, true)
              || typeof row.album_key !== 'string' || !opaque(row.album_key)
              || !Number.isSafeInteger(matched) || matched <= 0) return unavailable()
            const identity = groupIdentity(row.root_id, row.album_key)
            if (matchedCounts.has(identity)) return null
            const raw = compact.groups.get(identity)
            if (raw === undefined) return null
            const group = JSON.parse(raw) as Record<string, unknown>
            if (group.edition_id !== null || typeof group.physical_directory !== 'string'
              || group.directory !== row.directory || group.physical_directory !== row.directory
              || matched > Number(group.track_count)) return null
            matchedCounts.set(identity, matched)
            rows.push(raw)
          }
          const groups = statement(`${compactFactsSql()} SELECT g.* FROM group_facts g WHERE ${groupWhere} ORDER BY ${order}`)
            .all({ ...values, compactRows: `[${rows.join(',')}]` })
          const plans: Array<{ group: Record<string, unknown>; hint: NonNullable<ReturnType<typeof currentMemberHint>>;
            values: typeof params; offset: number; limit: number }> = []
          // 多根搜索分页（尤其 COMPACT_REBOUND 恢复后）先建一次全根 CUE 视图，避免逐专辑按单根反复驱逐重扫。
          if (request.rootId === null && roots.size > 1 && groups.length > 0) currentCues(null)
          let total = 0
          for (const group of groups) {
            assertReadActive()
            const rootId = String(group.root_id), albumKey = String(group.album_key)
            const count = matchedCounts.get(groupIdentity(rootId, albumKey))
            if (count === undefined || !Number.isSafeInteger(count) || count <= 0 || count > Number(group.track_count)
              || !Number.isSafeInteger(total + count)) return unavailable()
            const start = total; total += count
            const offset = Math.max(0, request.offset - start)
            const limit = Math.min(count - offset, request.offset + request.limit - start - offset)
            if (limit <= 0) continue
            const hint = currentMemberHint({ rootId, albumKey, offset: 0, limit: request.limit })
            if (!hint) return null
            const local = { ...params, ...rootBindings(rootId), rootId, albumKey,
              hintDirectory: hint.directory, hintPrefix: hint.directory + '/', hintUpper: hint.directory + '0', cuePayloads: hint.cuePayloads }
            plans.push({ group, hint, values: local, offset, limit })
          }
          const items: MobileSqlRow[] = []
          for (const plan of plans) {
            const selected = readMembers(directorySql(sql, plan.hint.directory, plan.hint.subtree), { ...plan.values, offset: plan.offset, limit: plan.limit })
            if (selected.length !== plan.limit) return changed()
            for (const row of selected) {
              const item = projectMember(row), group = plan.group
              if (item.album.rootId !== group.root_id || item.album.id !== group.album_key || item.album.trackCount !== Number(group.track_count)
                || ('structureRevision' in item ? item.structureRevision : item.album.revision) !== group.revision
                || item.artworkSourceRevision !== group.artwork_source_revision) return changed()
              items.push(item)
            }
          }
          code = 'SEARCH_DIRECTORY_FAST'
          return { revision: scope.revision, total, items }
        }
        function directoryPage(): MobileSqlPage | null {
          // 今日私藏按本地曲目主键定位。仅在原始目录就是完整分组范围时走窄查询，
          // 保留全库容量、跨目录 CUE、人工发行关系和原 SQL 的分组、封面及曲目校验。
          if (request.trackId !== null && request.query === '' && !organized && request.rootId === null
            && request.albumKey === null && request.editionId === null && request.groupHash === null && source.sourceLookup
            && !cachedCompact(null) && pointCapacityKnown()) {
            const located = statement(`SELECT a.root_id,a.relative FROM local_catalog_tracks t
              JOIN local_catalog_assets a ON a.id=t.asset_id WHERE t.id=?
              AND NOT EXISTS(SELECT 1 FROM local_catalog_edition_tracks l WHERE l.track_id=t.id AND json_extract(l.data,'$.active')=1)`).get(request.trackId)
            if (!located && !statement('SELECT 1 FROM local_catalog_tracks WHERE id=?').get(request.trackId)) {
              code = 'DIRECTORY_FAST'
              return { revision: scope.revision, total: 0, items: [] }
            }
            if (located && typeof located.root_id === 'string' && roots.has(located.root_id)
              && typeof located.relative === 'string' && isLocalAlbumPrivateRelative(located.relative)) {
              const rootId = located.root_id, directory = parent(located.relative)
              const discInfo = releaseParentDirectory(directory)
              const scopeDir = discInfo ? discInfo.parentDir : directory
              const subtree = discInfo !== null
              const role = organizations.get(rootId)?.role ?? null
              const cue = currentCues(rootId)
              if ((role === null || role === 'catalog') && cue && !cue.unknownRoots.has(rootId)
                && !cue.staleRoots.has(rootId)
                && (subtree ? !hasUnsafeSubtreeCue(cue, rootId, scopeDir) : !cue.unsafe.has(groupIdentity(rootId, directory)))) {
                const target = directorySql(sql, scopeDir, subtree)
                const values = { ...params, ...rootBindings(rootId), hintDirectory: scopeDir,
                  hintPrefix: scopeDir + '/', hintUpper: scopeDir + '0',
                  cuePayloads: subtree ? packSubtreeCues(cue, rootId, scopeDir) : packCues(cue, rootId, directory) }
                const total = Number(statement(`${target} SELECT count(*) total ${from}`).get(values)?.total)
                const items = readMembers(target, values).map(projectMember)
                if (!Number.isSafeInteger(total) || total < 0 || total > 1 || items.some(row => row.album.rootId !== rootId
                  || row.album.editionId !== null || row.member?.fact.summary.track.id !== request.trackId)) return changed()
                code = 'DIRECTORY_FAST'
                return { revision: scope.revision, total, items }
              }
            }
          }
          // 只借已完成的同屏障全scope摘要，不为新请求另建完整曲目索引；
          // 仅按 trackId 增量查询在未预热时补建一次 Compact 摘要，避免大库每首退回 FULL_FALLBACK。
          const canWarmTrackIdCompact = request.trackId !== null && request.rootId === null && request.albumKey === null && request.editionId === null && request.groupHash === null && !organized
          const compact = params.query === '' ? (cachedCompact(null) ?? (canWarmTrackIdCompact ? compactGroups(null) : null)) : null
          if (!compact) return null
          code = 'DIRECTORY_FAST'
          let cachedValues: (typeof params & { compactRows: string; mobileGlobalTotal: number }) | undefined
          const compactValues = () => cachedValues ??= { ...params, compactRows: `[${mobileRows(compact).join(',')}]`, mobileGlobalTotal: compact.groups.size }
          if (request.trackId !== null) {
            if (request.rootId === null && request.albumKey === null && request.editionId === null && request.groupHash === null && !organized) {
              // 仅按 trackId 增量读取时先用主键定位直属目录与非发行归属，避免大库每首退回全库 FULL_FALLBACK。
              const located = statement('SELECT a.root_id,a.relative FROM local_catalog_tracks t JOIN local_catalog_assets a ON a.id=t.asset_id WHERE t.id=@trackId').get({ trackId: request.trackId })
              if (!located || typeof located.root_id !== 'string' || !roots.has(located.root_id)
                || typeof located.relative !== 'string' || !isLocalAlbumPrivateRelative(located.relative)) {
                const emptyValues = { ...params, mobileGlobalTotal: compact.groups.size }
                readTotal('SELECT 0 total,@mobileGlobalTotal global_total', emptyValues)
                return { revision: scope.revision, total: 0, items: [] }
              }
              const hasActiveEdition = !!statement("SELECT 1 FROM local_catalog_edition_tracks WHERE track_id=@trackId AND json_extract(data,'$.active')=1 LIMIT 1").get({ trackId: request.trackId })
              if (!hasActiveEdition) {
                const rootId = located.root_id, directory = parent(located.relative)
                let byDirectory = compact.byDirectory
                if (!byDirectory) {
                  byDirectory = new Map<string, string[]>()
                  for (const [identity, raw] of compact.groups) {
                    const g = JSON.parse(raw) as Record<string, unknown>
                    if (g.edition_id !== null || typeof g.root_id !== 'string') continue
                    const dir = typeof g.physical_directory === 'string' && g.directory === g.physical_directory
                      ? g.physical_directory
                      : g.physical_directory === null && typeof g.directory === 'string' && g.directory !== ''
                        ? g.directory
                        : null
                    if (dir === null) continue
                    const dirKey = groupIdentity(g.root_id, dir)
                    let list = byDirectory.get(dirKey)
                    if (!list) { list = []; byDirectory.set(dirKey, list) }
                    list.push(identity)
                  }
                  compact.byDirectory = byDirectory
                }
                const discInfo = releaseParentDirectory(directory)
                const dirCandidates = byDirectory.get(groupIdentity(rootId, directory))
                  ?? (discInfo ? byDirectory.get(groupIdentity(rootId, discInfo.parentDir)) : undefined)
                if (dirCandidates && dirCandidates.length > 0) {
                  const firstPair = JSON.parse(dirCandidates[0]!) as [string, string]
                  const hint = currentMemberHint({ rootId: firstPair[0], albumKey: firstPair[1], offset: request.offset, limit: request.limit })
                  if (hint && (hint.directory === directory || (hint.subtree && discInfo?.parentDir === hint.directory))) {
                    const targetSql = directorySql(sql, hint.directory, hint.subtree)
                    const localValues = { ...params, ...rootBindings(rootId), mobileGlobalTotal: compact.groups.size,
                      hintDirectory: hint.directory, hintPrefix: hint.directory + '/', hintUpper: hint.directory + '0', cuePayloads: hint.cuePayloads }
                    const count = readTotal(`${targetSql} SELECT count(*) total,@mobileGlobalTotal global_total ${from}`, localValues)
                    const items = readMembers(targetSql, localValues).map(row => {
                      const item = projectMember(row)
                      const raw = compact.groups.get(groupIdentity(item.album.rootId, item.album.id))
                      if (!raw) return changed()
                      const group = JSON.parse(raw) as Record<string, unknown>
                      if (item.album.rootId !== group.root_id || item.album.id !== group.album_key || item.album.trackCount !== Number(group.track_count)
                        || ('structureRevision' in item ? item.structureRevision : item.album.revision) !== group.revision || item.artworkSourceRevision !== group.artwork_source_revision) return changed()
                      return item
                    })
                    return { revision: scope.revision, total: count, items }
                  }
                }
              }
            }
            const values = compactValues()
            // 单曲地址只选候选组；完整当前摘要必须唯一定位，实际成员关系仍由原SQL证明。
            const selected = statement(`${compactFactsSql()} SELECT g.* FROM group_facts g WHERE ${groupWhere} LIMIT 2`).all(values)
            if (selected.length !== 1) return null
            const group = selected[0]!, rootId = String(group.root_id), albumKey = String(group.album_key)
            const hint = currentMemberHint({ rootId, albumKey, offset: request.offset, limit: request.limit })
            if (!hint) return null
            const targetSql = directorySql(sql, hint.directory, hint.subtree), localValues = { ...values, ...rootBindings(rootId), rootId, albumKey,
              hintDirectory: hint.directory, hintPrefix: hint.directory + '/', hintUpper: hint.directory + '0', cuePayloads: hint.cuePayloads }
            // track_count不是过滤后的单曲总数；保留p.id和原groupWhere，并核完整scope的分组容量。
            const count = readTotal(`${targetSql} SELECT count(*) total,@mobileGlobalTotal global_total ${from}`, localValues)
            const items = readMembers(targetSql, localValues).map(row => {
              const item = projectMember(row)
              if (item.album.rootId !== rootId || item.album.id !== albumKey || item.album.trackCount !== Number(group.track_count)
                || ('structureRevision' in item ? item.structureRevision : item.album.revision) !== group.revision || item.artworkSourceRevision !== group.artwork_source_revision) return changed()
              return item
            })
            return { revision: scope.revision, total: count, items }
          }
          const ordered = mobileOrder(compact)
          const count = ordered ? ordered.offsets[ordered.offsets.length - 1]! : readTotal(`${compactFactsSql()} SELECT coalesce(sum(g.track_count),0) total,
            @mobileGlobalTotal global_total FROM group_facts g WHERE ${groupWhere}`, compactValues())
          if (!Number.isSafeInteger(count) || count < 0) return unavailable()
          if (request.offset >= count) return { revision: scope.revision, total: count, items: [] }
          const selected: Record<string, unknown>[] = (() => {
            if (!ordered) {
              return statement(`${compactFactsSql()}, scoped_groups AS MATERIALIZED(SELECT g.* FROM group_facts g WHERE ${groupWhere}),
                ranked_groups AS MATERIALIZED(SELECT g.*,coalesce(sum(g.track_count) OVER(ORDER BY ${order}
                  ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) member_offset FROM scoped_groups g)
                SELECT g.* FROM ranked_groups g WHERE g.track_count>0 AND g.member_offset<@pageEnd
                  AND g.member_offset+g.track_count>@offset ORDER BY ${order}`).all({ ...compactValues(), pageEnd: Math.min(count, request.offset + request.limit) })
            }
            const pageEnd = Math.min(count, request.offset + request.limit), rows: Record<string, unknown>[] = []
            // offsets 单调递增；二分定位首个 end > request.offset 的专辑，避免每页线性扫描全库专辑。
            let low = 0, high = ordered.keys.length
            while (low < high) {
              const mid = (low + high) >>> 1
              if (ordered.offsets[mid + 1]! <= request.offset) low = mid + 1
              else high = mid
            }
            for (let index = low; index < ordered.keys.length; index++) {
              const start = ordered.offsets[index]!, end = ordered.offsets[index + 1]!
              if (start >= pageEnd) break
              if (end <= start) continue
              const raw = compact.groups.get(ordered.keys[index]!); if (raw === undefined) return changed()
              rows.push({ ...JSON.parse(raw) as Record<string, unknown>, member_offset: start })
            }
            return rows
          })()
          // 绝不将未知 CUE 或版次当作安全目录。只读索引枚举一旦需要全集，则整页用同一份完整位置表，
          // 本页仍逐条核原 Source、资产、扫描、版次及当前库存，不让每 100 首再做一次全库排序。
          function locationPage(): MobileSqlPage | null {
            if (!compact || !readOnlyConnection || !db.isTransaction || structureOnly || !source.sourceLookup
              || localAlbumScanScopeOrigin(scope)?.readonlyActor !== true || !operationScanPoint
              || request.query !== '' || request.rootId !== null || request.albumKey !== null
              || request.editionId !== null || request.groupHash !== null || request.trackId !== null) return null
            const locations = indexMemberLocations(compact, count)
            if (!locations) return null
            const page: unknown[] = [], groups: string[] = []
            for (const row of selected) {
              const key = groupIdentity(String(row.root_id), String(row.album_key)), packed = locations.get(key)
              if (!packed) return changed()
              groups.push(compact.groups.get(key)!)
              const positions = JSON.parse(packed) as (number | null)[][], start = Number(row.member_offset)
              const end = Math.min(positions.length, request.offset + request.limit - start)
              for (let i = Math.max(0, request.offset - start); i < end; i++) {
                const pos = positions[i]!
                if (!Number.isSafeInteger(pos[0]) || pos[1] !== null && !Number.isSafeInteger(pos[1]) || pos[4] !== i + 1) return changed()
                page.push([row.root_id,row.album_key,...pos])
              }
            }
            const projected = projection.replace(sourceMarks(false), `SELECT DISTINCT t.id,mb_album_source_ordinal(t.id) ordinal
              FROM json_each(@memberPage) j CROSS JOIN local_catalog_tracks t ON t.rowid=json_extract(j.value,'$[2]')`)
            const text = `${projected},${compactFactsSql().slice('WITH '.length)},${artworkOverlay('group_facts')},
              source_metadata AS(SELECT c.id,${projectedFields.flatMap(field=>[`c.raw_${field}`,`c.effective_${field}`]).join(',')} FROM candidates c),
              page_members AS MATERIALIZED(SELECT j.key position,json_extract(j.value,'$[0]') root_id,json_extract(j.value,'$[1]') album_key,
                t.id,t.asset_id asset_record_id,l.id relation_id,json_extract(j.value,'$[4]') disc,json_extract(j.value,'$[5]') track_number,
                json_extract(j.value,'$[6]') sequence,json_extract(j.value,'$[7]') cue_member,json_extract(j.value,'$[8]') name_failed_member
                FROM json_each(@memberPage) j CROSS JOIN local_catalog_tracks t ON t.rowid=json_extract(j.value,'$[2]')
                LEFT JOIN local_catalog_edition_tracks l ON l.rowid=json_extract(j.value,'$[3]'))
              SELECT ${factColumns},${selectedRevision} selected_revision,${pageScan} scan_json,mb_album_parent(a.relative) directory,l.data relation_data,
                p.root_id member_root_id,p.album_key member_album_key,p.id member_track_id,p.asset_record_id member_asset_id,
                p.disc,p.track_number,p.sequence,${groupJson} album_json,p.cue_member,p.name_failed_member
              FROM page_members p ${pageFactJoins} JOIN groups g ON g.root_id=p.root_id AND g.album_key=p.album_key ORDER BY p.position`
            const items = statement(text).all({ ...params, memberPage: JSON.stringify(page), compactRows: '[' + groups.join(',') + ']' }).map(projectMember)
            if (items.length !== page.length) return changed()
            code = 'INDEX_POSITIONS'
            return { revision: scope.revision, total: count, items }
          }
          if (memberLocations?.snapshot === compact && memberLocations.rows) {
            const located = locationPage()
            if (located) return located
          }
          const plans: DirectoryPlan[] = []
          // 多根成员分页（尤其 COMPACT_REBOUND 恢复后）先建一次全根 CUE 视图，避免跨根专辑逐个驱逐单根缓存并让 readPlanMembers 命中全根 CUE。
          if (request.rootId === null && roots.size > 1 && selected.length > 0) currentCues(null)
          for (const row of selected) {
            assertReadActive()
            const rootId = String(row.root_id), albumKey = String(row.album_key), size = Number(row.track_count), start = Number(row.member_offset)
            if (!roots.has(rootId) || !Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(start) || start < 0) return unavailable()
            const offset = Math.max(0, request.offset - start), limit = Math.min(size - offset, request.offset + request.limit - start - offset)
            const hint = currentMemberHint({ rootId, albumKey, offset, limit })
            // 必须先证明全部待读组；任何一个不具备目录/CUE闭包就整页使用原全集。
            if (!hint) return locationPage()
            plans.push({ rootId, albumKey, offset, limit, hint, size, revision: row.revision, artworkRevision: row.artwork_source_revision })
          }
          const pageItems: MobileSqlRow[] = []
          const singleDirPlans: DirectoryPlan[] = []
          const singleDirBatchOrdinal = new Map<number, number>()
          for (let index = 0; index < plans.length; index++) {
            const plan = plans[index]!
            if (!plan.hint.subtree) {
              singleDirBatchOrdinal.set(index, singleDirPlans.length)
              singleDirPlans.push(plan)
            }
          }
          const plannedRows = singleDirPlans.length >= 2 ? readPlanMembers(singleDirPlans) : null
          let plannedOffset = 0
          for (let index = 0; index < plans.length; index++) {
            const plan = plans[index]!
            assertReadActive()
            const batchOrdinal = plannedRows !== null ? singleDirBatchOrdinal.get(index) : undefined
            const rows = batchOrdinal === undefined ? readMembers(directorySql(sql, plan.hint.directory, plan.hint.subtree), { ...params, ...rootBindings(plan.rootId),
              rootId: plan.rootId, albumKey: plan.albumKey, offset: plan.offset, limit: plan.limit,
              hintDirectory: plan.hint.directory, hintPrefix: plan.hint.directory + '/', hintUpper: plan.hint.directory + '0', cuePayloads: plan.hint.cuePayloads })
              : plannedRows!.slice(plannedOffset, plannedOffset + plan.limit)
            if (rows.length !== plan.limit) return changed()
            for (let ordinal = 0; ordinal < rows.length; ordinal++) {
              const row = rows[ordinal]!
              if (batchOrdinal !== undefined && (row.plan_ordinal !== batchOrdinal || row.plan_position !== plan.offset + ordinal + 1)) return changed()
              const item = projectMember(row)
              if (item.album.rootId !== plan.rootId || item.album.id !== plan.albumKey || item.album.trackCount !== plan.size
                || ('structureRevision' in item ? item.structureRevision : item.album.revision) !== plan.revision || item.artworkSourceRevision !== plan.artworkRevision) return changed()
              pageItems.push(item)
            }
            if (batchOrdinal !== undefined) plannedOffset += plan.limit
          }
          if (plannedRows !== null && plannedRows.length !== plannedOffset) return changed()
          return { revision: scope.revision, total: count, items: pageItems }
        }
        const selected = params.query === '' ? directoryPage() : searchDirectoryPage()
        if (selected) { if (code !== 'INDEX_POSITIONS') code = params.query === '' ? 'DIRECTORY_FAST' : 'SEARCH_DIRECTORY_FAST'; total = selected.total; items = selected.items }
        else {
          code = 'FULL_FALLBACK'
          // 仅本条非空成员搜索物化Source字段，避免12个字段表达式重复跨入JS；不跨语句或请求缓存。
          const memberSql = params.query !== '' && source.sourceLookup
            ? sql.replace('source_full AS (SELECT', 'source_full AS MATERIALIZED(SELECT') : sql
          total = readTotal(`${memberSql} SELECT count(*) total,(SELECT count(*) FROM groups) global_total ${from}`)
          // count已核完整scope容量；零命中无需再物化同一份完整事实，首末读屏障仍由run核验。
          items = total === 0 ? [] : readMembers(memberSql, params).map(projectMember)
        }
      }
      if (!Number.isSafeInteger(total) || total < 0 || items.length !== Math.min(request.limit, Math.max(0, total - request.offset))) return unavailable()
      const page = { revision: scope.revision, total, items }
      if (exactKey !== null) {
        const bytes = Buffer.byteLength(exactKey) + Buffer.byteLength(JSON.stringify(page))
        if (bytes <= LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES) {
          while (mobileExactPages.size && (mobileExactPages.size >= 32 || mobileExactBytes + bytes > LOCAL_ALBUM_SQL_ENVELOPE_MAX_BYTES)) {
            const key = mobileExactPages.keys().next().value!
            mobileExactBytes -= mobileExactPages.get(key)!.bytes; mobileExactPages.delete(key)
          }
          assertReadActive()
          mobileExactPages.set(exactKey, { page: structuredClone(page), bytes }); mobileExactBytes += bytes
        }
      }
      return page
    })
    observedTotal = result.total; observedCount = result.items.length; completed = true; return result
    } finally {
      logLibraryOperation('cache', metricAction, completed ? 'complete' : 'error', {
        code, elapsedMs: Math.max(0, performance.now() - started), ...(observedTotal === undefined ? {} : { total: observedTotal }),
        ...(observedCount === undefined ? {} : { count: observedCount }),
      })
    }
  }
  function queryAlbumIssues(request: dto.LocalAlbumTrackQuery, readOptions?: LocalAlbumSqlIssueReadOptions): LocalAlbumSqlIssuePage {
    return run(() => {
      if (!dto.isLocalAlbumTrackQuery(request)) return invalid()
      // 完整成员与问题使用同一已核物理目录/CUE闭包；未知范围仍走原全根SQL。
      const hint = readOptions?.buildDerivedIndex === false ? memberLocation(request, readOptions.anchorTrackId) : null
      let snapshot = readOptions?.buildDerivedIndex === false ? cachedDerived() : null
      if (readOptions?.buildDerivedIndex !== false || snapshot) {
        find(request.albumKey, request.rootId, hint)
        if (readOptions?.buildDerivedIndex !== false) snapshot = derived()
      }
      if (snapshot) {
        const key = groupIdentity(request.rootId, request.albumKey), issues = snapshot.issues.get(key) ?? [], rejected = snapshot.rejected.get(key) ?? []
        return { total: issues.length, items: issues.slice(request.offset,request.offset+request.limit).map(item=>JSON.parse(String((JSON.parse(item.raw) as Record<string, unknown>).issue_json)) as LocalAlbumIssue),
          rejectedTotal: rejected.length, rejectedFiles: rejected.slice(request.offset,request.offset+request.limit).map(item=>{const raw=JSON.parse(item.raw) as Record<string, unknown>;return {relative:String(raw.relative),revision:String(raw.revision)}}) }
      }
      const selectIssues = (scopedHint: typeof hint) => {
        const targetSql = scopedHint ? directorySql(sql, scopedHint.directory, scopedHint.subtree) : sql
        const params = { ...rootBindings(request.rootId), hintDirectory: scopedHint?.directory ?? null, hintPrefix: scopedHint ? scopedHint.directory + '/' : null,
          hintUpper: scopedHint ? scopedHint.directory + '0' : null, cuePayloads: scopedHint?.cuePayloads ?? null,
                albumKey: request.albumKey, rootId: request.rootId, offset: request.offset, limit: request.limit }
        // 同一真实SELECT共享原全根CTE；目标、总数与两类有序页仍在本次完整前后屏障内核验。
        return statement(`${targetSql}, ${issuesCte}, ${rejectedCte},
        issue_result AS(SELECT count(*) total,
          json_group_array(json(issue_json) ORDER BY position) FILTER (WHERE position>@offset AND position<=@offset+@limit) issues_json
          FROM (SELECT issue_json,row_number() OVER (ORDER BY category,ordinal,issue_json) position
            FROM issues WHERE album_key=@albumKey AND root_id=@rootId)),
        rejected_result AS(SELECT count(*) rejected_total,
          json_group_array(json_object('relative',relative,'revision',revision) ORDER BY position) FILTER (WHERE position>@offset AND position<=@offset+@limit) rejected_json
          FROM (SELECT relative,revision,row_number() OVER (ORDER BY relative) position
            FROM rejected_files WHERE album_key=@albumKey AND root_id=@rootId))
        SELECT g.*,i.total,r.rejected_total,i.issues_json,r.rejected_json
        FROM groups g CROSS JOIN issue_result i CROSS JOIN rejected_result r WHERE g.album_key=@albumKey AND g.root_id=@rootId /* mb_album_issues_page */`).get(params)
      }
      let row = selectIssues(hint)
      if (hint !== null && !row) row = selectIssues(null)
      if (!row) return changed()
      if (!opaque(row.artwork_source_revision)) return unavailable()
      summary(row)
      return { total: Number(row.total), items: JSON.parse(String(row.issues_json)) as LocalAlbumIssue[],
        rejectedTotal: Number(row.rejected_total), rejectedFiles: JSON.parse(String(row.rejected_json)) as LocalAlbumSqlIssuePage['rejectedFiles'] }
    })
  }
  function getArtworkContext(request: dto.LocalAlbumArtworkRequest): LocalAlbumArtworkReadContext {
    const started = performance.now(); let derivedHit: boolean | undefined, completed = false
    let cacheCode: 'NOT_CHECKED' | 'DERIVED_HIT' | 'DERIVED_MISS' | 'COMPACT_HIT' | 'DIRECTORY_HINT' | 'DIRECTORY_SEED' = 'NOT_CHECKED'
    try {
      const result = run(() => {
        if (!dto.isLocalAlbumArtworkRequest(request)) return invalid()
        if (!roots.has(request.rootId)) return changed()
        const snapshot = cachedDerived()
        let compact = snapshot ? null : cachedCompact(request.rootId)
        let hint = snapshot || compact ? null : currentHint(request), seeded = false
        if (!snapshot && !compact && !hint) { hint = coldArtworkHint(request); seeded = hint !== null }
        // 无法证明当前目录闭包时，持久发现已完成的冷读仍保原完整结构缓存与全根回退。
        // 每DB只有一个Compact槽，原预算内保全集供各根共用；超界仍按原完整SQL回退。
        if (!snapshot && !compact && !hint) compact = compactGroups(null)
        derivedHit = snapshot !== null || compact !== null
        cacheCode = snapshot ? 'DERIVED_HIT' : compact ? 'COMPACT_HIT' : 'DERIVED_MISS'
        let found: ReturnType<typeof find>, row: Record<string, unknown> | undefined
        if (snapshot) {
          if (!snapshot.groups.has(groupIdentity(request.rootId, request.albumKey))) return missingArtworkAlbum()
          found = find(request.albumKey, request.rootId)
          if (found.album.revision !== request.revision || found.album.editionId !== request.editionId || found.album.representativeTrackId !== request.representativeTrackId) return staleArtworkClaim()
          // 公开代表成员保持原顺序；物理图源只从同组当前证据选取，再读原track/asset/扫描行。
          const artworkIndex = snapshot.members.get(groupIdentity(request.rootId,request.albumKey))?.findIndex(item => (JSON.parse(item.raw) as Record<string, unknown>).has_artwork === 1) ?? -1
          row = indexedRows(snapshot,request.albumKey,request.rootId,Math.max(0,artworkIndex),1)[0]
        } else if (compact) {
          const raw = compact.groups.get(groupIdentity(request.rootId, request.albumKey))
          if (!raw) return missingArtworkAlbum()
          const group = JSON.parse(raw) as Record<string, unknown>
          const current = compactSql(compact, request.albumKey, request.rootId)
          const overlaid = statement(`${current.sql} SELECT * FROM groups`).get({ ...rootBindings(request.rootId), compactRows: current.compactRows })
          if (!overlaid) return changed()
          found = { album: summary(overlaid), directory: group.directory === null ? null : String(group.directory), artworkSourceRevision: String(group.artwork_source_revision) }
          if (found.album.revision !== request.revision || found.album.editionId !== request.editionId || found.album.representativeTrackId !== request.representativeTrackId) return staleArtworkClaim()
          if (group.artwork_index !== null) {
            const rows = indexedFactRows(JSON.stringify([group.artwork_index]), request.rootId)
            if (rows.length !== 1) return changed()
            row = rows[0]
          }
        } else {
          const targetSql = hint ? directorySql(sql, hint.directory, hint.subtree) : sql
          if (hint) cacheCode = seeded ? 'DIRECTORY_SEED' : 'DIRECTORY_HINT'
          const selected = statement(`${targetSql}, current_group AS MATERIALIZED(SELECT * FROM groups WHERE album_key=@albumKey AND root_id=@rootId),
            page_members AS MATERIALIZED(SELECT * FROM members WHERE album_key=@albumKey AND root_id=@rootId ORDER BY has_artwork DESC,sequence LIMIT 1)
            SELECT json_object(${[...publicSummaryColumns,'directory','artwork_source_revision'].map(column=>`'${column}',g.${column}`).join(',')}) group_json,
              ${factColumns},${selectedRevision} selected_revision,${pageScan} scan_json
            FROM current_group g LEFT JOIN page_members p ON 1
            LEFT JOIN source_metadata m ON m.id=p.id LEFT JOIN local_catalog_tracks t ON t.id=p.id LEFT JOIN local_catalog_assets a ON a.id=t.asset_id
            LEFT JOIN local_catalog_edition_tracks l ON l.id=p.relation_id ${selection}`).get({ ...rootBindings(request.rootId), hintDirectory: hint?.directory ?? null,
              hintPrefix: hint ? hint.directory + '/' : null, hintUpper: hint ? hint.directory + '0' : null, cuePayloads: hint?.cuePayloads ?? null,
              albumKey: request.albumKey, rootId: request.rootId })
          if (!selected) return missingArtworkAlbum()
          const group = JSON.parse(String(selected.group_json)) as Record<string, unknown>
          if (!opaque(group.artwork_source_revision)) return unavailable()
          found = { album: summary(group), directory: group.directory === null ? null : String(group.directory), artworkSourceRevision: group.artwork_source_revision }
          row = selected.id === null ? undefined : selected
        }
        if (found.album.revision !== request.revision || found.album.editionId !== request.editionId || found.album.representativeTrackId !== request.representativeTrackId) return staleArtworkClaim()
        return { ...found, representative: row ? makeFact(row, row.selected_revision === null ? null : String(row.selected_revision), row.scan_json === null ? null : String(row.scan_json)) : null }
      })
      completed = true; return result
    } finally {
      logLibraryOperation('cache', 'albums.artwork-context', completed ? derivedHit ? 'hit' : 'miss' : 'error', {
        code: cacheCode, elapsedMs: performance.now() - started,
      })
    }
  }
  // 在原读屏障内尝试复用或增量推进。只有独立只读线程才获准在这里重算全部分组。
  function warmGroups(build: boolean): boolean {
    return run(() => {
      const groups = build ? compactGroups(null) : cachedCompact(null)
      if (!groups) return false
      // 恢复的结构快照不含 CUE 的反向引用；补齐后下一批扫描才能安全地按目录更新。
      currentCues(null)
      return true
    })
  }
  function queryAllMobileGroups(): LocalAlbumSqlMobilePage {
    return run(() => {
      const compact = compactGroups(null)
      if (compact) {
        if (compact.groups.size === 0) return { revision: scope.revision, total: 0, items: [] }
        const obsByKey = new Map<string, string>()
        for (const obs of observations) obsByKey.set(`${obs.rootId}\0${obs.albumKey}`, obs.state)
        const keyed: Array<{ sortKey: string; albumKey: string; row: LocalAlbumSqlMobileRow }> = []
        for (const payload of compact.groups.values()) {
          assertReadActive()
          const raw = JSON.parse(payload) as Record<string, unknown>
          const rootId = String(raw.root_id), albumKey = String(raw.album_key)
          const invState = resolveArtworkState(albumKey, rootId, raw.edition_id ?? null, raw.representative_track_id ?? null, raw.membership_digest ?? null)
          const online = Number(raw.online) === 1
          const currentState = invState ?? (online ? (obsByKey.get(`${rootId}\0${albumKey}`) ?? null) : null)
          const hasArtwork = currentState === 'missing' ? 0 : currentState === 'available' ? 1 : Number(raw.source_has_artwork)
          const missingArtwork = online && currentState === 'missing' ? 1 : 0
          const album = summary({ ...raw, has_artwork: hasArtwork, missing_artwork: missingArtwork })
          if (!roots.has(album.rootId) || rootId !== album.rootId || albumKey !== album.id
            || typeof raw.artwork_source_revision !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.artwork_source_revision)) return unavailable()
          const directory = typeof raw.directory === 'string' ? raw.directory : null
          keyed.push({
            sortKey: albumSortKey(raw.title),
            albumKey: album.id,
            row: { album, groupHash: hash([album.rootId, album.id]), artworkSourceRevision: raw.artwork_source_revision, member: null, directory },
          })
        }
        keyed.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.albumKey < b.albumKey ? -1 : a.albumKey > b.albumKey ? 1 : 0))
        const items = keyed.map(entry => entry.row)
        return { revision: scope.revision, total: items.length, items }
      }
      const order = 'mb_album_sort(g.title),g.album_key'
      const rows = statement(`${sql} SELECT g.* FROM groups g ORDER BY ${order}`).all(cueBindings(null))
      const items: LocalAlbumSqlMobileRow[] = rows.map(row => {
        const album = summary(row)
        if (!roots.has(album.rootId) || row.root_id !== album.rootId || row.album_key !== album.id
          || typeof row.artwork_source_revision !== 'string' || !/^[a-f0-9]{64}$/u.test(row.artwork_source_revision)) return unavailable()
        const directory = typeof row.directory === 'string' ? row.directory : null
        return { album, groupHash: hash([album.rootId, album.id]), artworkSourceRevision: row.artwork_source_revision, member: null, directory }
      })
      return { revision: scope.revision, total: items.length, items }
    })
  }
  const fullReader = { warmGroups, queryAlbums, queryBackgroundCandidates, queryAlbumMembers, queryMobile, queryAllMobileGroups, queryAlbumIssues, getArtworkContext, sourceMemberIdentity }
  const structureReader = { queryMobile: (request: LocalAlbumSqlMobileQuery): MobileStructurePage => queryMobile(request) as MobileStructurePage }
  const current: object = structureOnly ? structureReader : fullReader
  installedAuthors.set(db, { author: initialAuthor, scope: initialScope, inventory: scope.lyricsInventory, artworkInventory: scope.artworkInventory })
  currentReaders.set(db, current)
  compactStartupCaptures.set(db, () => {
    const witness = compactStartupWitnesses.get(db), entry = compactSnapshots.get(db), installed = installedAuthors.get(db)
    if (operationBarrier || !witness || !entry?.snapshot || witness.entry !== entry || witness.structureOnly !== structureOnly
      || currentReaders.get(db) !== current || !installed || !sameAuthor(installed.author, initialAuthor)
      || !sameAuthor(initialAuthor, readAuthor()) || !sameAuthor(entry.author, initialAuthor)
      || entry.inventory !== scope.lyricsInventory || entry.artworkInventory !== scope.artworkInventory
      || db.isTransaction && !readOnlyConnection || witness.scope !== compactStartupScope()) return undefined
    const point = compactStartupPoint(db)
    if (!currentCompactStartupPoint(db, witness.point, point)) return undefined
    const rows = [...entry.snapshot.groups.values()]
    const state: CompactStartupState = { schema: 1, implementation: COMPACT_STARTUP_IMPLEMENTATION,
      scope: witness.scope, structureOnly, rootId: entry.rootId, bytes: entry.snapshot.bytes, digest: hash(rows), rows }
    if (!sameCompactStartupPoint(point, compactStartupPoint(db)) || !currentCompactStartupPoint(db, witness.point, point) || state.scope !== compactStartupScope()) return undefined
    return state
  })
  return { fullReader, structureReader }
}
