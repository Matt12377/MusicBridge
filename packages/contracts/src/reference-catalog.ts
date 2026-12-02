import { isCollectionId, isCollectionPhotoImage, type CollectionPhotoImage } from './collection.js';

/** ZIP 选择后的只读工作量。数量分别是已复制字节和已解包条目。 */
export type CassetteArchiveReadProgress =
  | { stage: 'copying'; completed: number; total: number }
  | { stage: 'extracting'; completed: number }
  | { stage: 'indexing' | 'verifying' };

export const MAX_REFERENCE_SOURCE_PACK_BYTES = 1_048_576;
/** C11 只接受一个根目录 JSON 的有界容器；原 ZIP 仅在预览/确认时短暂校验，不长期归档。 */
export const MAX_REFERENCE_SOURCE_ZIP_BYTES = 4 * 1024 * 1024;
export const MAX_REFERENCE_SOURCE_ZIP_BASE64_CHARS = Math.ceil(MAX_REFERENCE_SOURCE_ZIP_BYTES / 3) * 4;
/** 带图目录修订与原始文字资料分别限额，避免放大原文入口。 */
export const MAX_REFERENCE_REVISION_BYTES = 4 * 1024 * 1024;
export const MAX_CATALOG_REFERENCES = 2_000;
export const MAX_CATALOG_MATCHES = 5_000;
export interface CanonicalReference {
  referenceId: string; bookId: string; brand: string; series: string; edition: string; model: string;
  lengths: readonly number[]; iec: 'I' | 'II' | 'III' | 'IV' | 'dat' | 'unknown'; era: string | null;
  image: { kind: 'none' } | { kind: 'reference'; image: CollectionPhotoImage; caption: string };
  pages: readonly string[]; notes: string; confidence: 'high' | 'medium' | 'low' | 'unknown';
  /** 仅供参考图候选匹配；必须有核对说明，不确认库存身份或实物版次。 */
  imageAliases?: readonly { brand: string; model: string; reason: string }[];
  /** 完整原 ZIP 的身份与逻辑主图编号；原文和资产由应用自有档案保存，不携带本地路径。 */
  archive?: { sha256: string; primaryAssetId: string | null };
}
export interface SourcePack { schemaVersion: 1; bookId: string; title: string; sourceVersion: string; items: readonly CanonicalReference[] }
export interface ReferenceSourceVersion { id: string; bookId: string; title: string; sourceVersion: string; packHash: string; itemCount: number; createdAt: string }
export interface ReferenceSourceDetail { source: ReferenceSourceVersion; rawPack: string }
export interface RegisterReferenceSourceRequest { commandId: string; rawPack: string; packHash: string; userConfirmed: true }
export type ReferenceSourceZipEntryName = 'catalog.json' | 'source.json';
export interface PreviewReferenceSourceZipRequest { zipBase64: string }
export interface ReferenceSourceZipPreview {
  entryName: ReferenceSourceZipEntryName; zipSha256: string; zipBytes: number; rawPackHash: string;
  bookId: string; title: string; sourceVersion: string; itemCount: number;
}
export interface RegisterReferenceSourceZipRequest extends PreviewReferenceSourceZipRequest {
  commandId: string; expectedZipSha256: string; expectedRawPackHash: string; userConfirmed: true;
}
/** 同一 JSON 的不同 ZIP 可各留不可变容器回执，但不新增目录分母。 */
export interface ReferenceSourceZipReceipt {
  id: string; sourceId: string; zipSha256: string; zipBytes: number;
  entryName: ReferenceSourceZipEntryName; rawPackHash: string; createdAt: string;
}
export interface RegisterReferenceSourceZipResult { source: ReferenceSourceVersion; receipt: ReferenceSourceZipReceipt }
export interface ReferenceSourceZipReceiptListRequest { sourceId: string; offset: number; limit: number }
export interface ReferenceSourceZipReceiptPage { items: readonly ReferenceSourceZipReceipt[]; total: number; offset: number; limit: number }
export interface ReferenceSourceListRequest { bookId?: string; offset: number; limit: number }
export interface ReferenceSourcePage { items: readonly ReferenceSourceVersion[]; total: number; offset: number; limit: number }
export interface CatalogIdRequest { id: string }
export interface CatalogMapping { fromReferenceIds: readonly string[]; toReferenceIds: readonly string[] }
export interface PreviewCatalogRevisionRequest { sourceId: string; expectedCurrentRevisionId: string | null; items: readonly CanonicalReference[]; mappings: readonly CatalogMapping[] }
export interface PublishCatalogRevisionRequest extends PreviewCatalogRevisionRequest { commandId: string; baselineFingerprint: string; userConfirmed: true }
/** 只引用已经校验并稳定保存的应用档案；原文和图片字节不进入此请求。 */
export interface PreviewReferenceArchiveCatalogRequest { archiveSha256: string; expectedDatasetId: string; expectedCurrentRevisionId: string | null }
export interface ImportReferenceArchiveCatalogRequest extends PreviewReferenceArchiveCatalogRequest { commandId: string; baselineFingerprint: string; userConfirmed: true }
export interface CatalogRevision {
  id: string; bookId: string; sourceId: string; packHash: string; sequence: number; previousRevisionId: string | null;
  items: readonly CanonicalReference[]; mappings: readonly CatalogMapping[]; createdAt: string;
}
export interface CatalogRevisionSummary extends Omit<CatalogRevision, 'items' | 'mappings'> { itemCount: number }
/** Missing 只能是用户明确的未匹配声明，不能从候选或缺少信息推断。 */
export type CatalogMatch =
  | { referenceId: string; modelId: string; status: 'confirmed' | 'candidate' | 'needs-review'; availability: 'unknown' }
  | { referenceId: string; modelId: null; status: 'unmatched'; availability: 'missing' | 'unknown' };
/** 按 referenceId 整体替换；合并迁移可保留多个 model，但只贡献一个 canonical。 */
export interface SetCatalogMatchRequest { commandId: string; revisionId: string; expectedMatchVersion: number; match: CatalogMatch; userConfirmed: true }
export interface CatalogCompletion { total: number; owned: number; missing: number; unknown: number; candidate: number; needsReview: number }
export interface CatalogSnapshotEntry { referenceId: string; state: 'owned' | 'missing' | 'unknown'; matches: readonly CatalogMatch[]; stockCount: number }
export interface CatalogSnapshot { id: string; bookId: string; revisionId: string; matchVersion: number; createdAt: string; counts: CatalogCompletion; entries: readonly CatalogSnapshotEntry[] }
export type CatalogSnapshotSummary = Omit<CatalogSnapshot, 'entries'>;
export interface CatalogRevisionDetail {
  revision: CatalogRevision; matches: readonly CatalogMatch[]; matchVersion: number; snapshot: CatalogSnapshot;
  currentCounts: CatalogCompletion; currentEntries: readonly CatalogSnapshotEntry[];
}
export interface CatalogRevisionDelta {
  addedReferenceIds: readonly string[]; removedReferenceIds: readonly string[]; retainedReferenceIds: readonly string[];
  /** 保留身份但说明、图片、时长等资料改变的项目；旧修订预览可以省略。 */
  updatedReferenceIds?: readonly string[];
  /** 退出新版分母的编号仍在原修订和快照完整保留；不是旧到新编号的推测映射。 */
  preservedHistory?: CatalogHistoryRetention;
  merged: number; split: number; before: CatalogCompletion | null; after: CatalogCompletion;
}
export interface CatalogHistoryRetention {
  revisionId: string; snapshotId: string; matchVersion: number; referenceIds: readonly string[]; fingerprint: string;
}
export interface CatalogRevisionPreview { baselineFingerprint: string; expectedCurrentRevisionId: string | null; counts: CatalogCompletion; entries: readonly CatalogSnapshotEntry[]; delta: CatalogRevisionDelta }
export interface CatalogHistoryRequest { bookId: string; offset: number; limit: number }
export interface CatalogHistory {
  bookId: string; currentRevisionId: string | null; revisions: readonly CatalogRevisionSummary[]; snapshots: readonly CatalogSnapshotSummary[];
  total: number; offset: number; limit: number;
}
export interface ReferenceCatalogPublicApi {
  registerReferenceSource(request: RegisterReferenceSourceRequest): Promise<ReferenceSourceVersion>;
  previewReferenceSourceZip(request: PreviewReferenceSourceZipRequest): Promise<ReferenceSourceZipPreview>;
  registerReferenceSourceZip(request: RegisterReferenceSourceZipRequest): Promise<RegisterReferenceSourceZipResult>;
  listReferenceSourceZipReceipts(request: ReferenceSourceZipReceiptListRequest): Promise<ReferenceSourceZipReceiptPage>;
  listReferenceSources(request: ReferenceSourceListRequest): Promise<ReferenceSourcePage>;
  getReferenceSource(request: CatalogIdRequest): Promise<ReferenceSourceDetail>;
  previewCatalogRevision(request: PreviewCatalogRevisionRequest): Promise<CatalogRevisionPreview>;
  publishCatalogRevision(request: PublishCatalogRevisionRequest): Promise<CatalogRevisionDetail>;
  getCatalogRevision(request: CatalogIdRequest): Promise<CatalogRevisionDetail>;
  setCatalogMatch(request: SetCatalogMatchRequest): Promise<CatalogRevisionDetail>;
  getCatalogSnapshot(request: CatalogIdRequest): Promise<CatalogSnapshot>;
  getCatalogHistory(request: CatalogHistoryRequest): Promise<CatalogHistory>;
}

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(v).every(k => allowed.includes(k));
const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const text = (v: unknown, max = 120, empty = false): v is string => typeof v === 'string' && v.length <= max && (empty || v.trim().length > 0) && !/[\u0000-\u001f\u007f]/u.test(v);
export const isReferenceCatalogKey = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u.test(v);
const hash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v);
const timestamp = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(v) && Number.isFinite(Date.parse(v));
const nullableId = (v: unknown): v is string | null => v === null || isCollectionId(v);
function array<T>(v: unknown, guard: (v: unknown) => v is T, max: number, min = 0): v is T[] {
  return Array.isArray(v) && v.length >= min && v.length <= max && Array.from(v).every(guard);
}
const unique = (v: readonly unknown[]): boolean => new Set(v).size === v.length;
const referenceKeys = (v: unknown): v is string[] => array(v, isReferenceCatalogKey, MAX_CATALOG_REFERENCES) && unique(v);
function boundedJson(v: unknown, limit = MAX_REFERENCE_SOURCE_PACK_BYTES): boolean {
  try { return new TextEncoder().encode(JSON.stringify(v)).byteLength <= limit; } catch { return false; }
}
const itemKeys = ['referenceId', 'bookId', 'brand', 'series', 'edition', 'model', 'lengths', 'iec', 'era', 'image', 'pages', 'notes', 'confidence', 'imageAliases', 'archive'];
function referenceArchive(v: unknown): boolean {
  return v === undefined || record(v) && keys(v, ['sha256', 'primaryAssetId']) && hash(v.sha256)
    && (v.primaryAssetId === null || isReferenceCatalogKey(v.primaryAssetId));
}
function imageAliases(v: unknown): boolean {
  return v === undefined || array(v, (a): a is { brand: string; model: string; reason: string } => record(a)
    && keys(a, ['brand', 'model', 'reason']) && text(a.brand) && text(a.model) && text(a.reason, 240), 16)
    && unique(v.map(a => JSON.stringify([a.brand, a.model].map(s => s.normalize('NFKC').trim().toLowerCase()))));
}
export function isCanonicalReference(v: unknown): v is CanonicalReference {
  if (!record(v) || !keys(v, itemKeys) || !isReferenceCatalogKey(v.referenceId) || !isReferenceCatalogKey(v.bookId)
    || !text(v.brand) || !text(v.series, 120, true) || !text(v.edition, 120, true) || !text(v.model) || !imageAliases(v.imageAliases) || !referenceArchive(v.archive)
    || !array(v.lengths, (n): n is number => integer(n, 1, 360), 32)
    || typeof v.iec !== 'string' || !['I', 'II', 'III', 'IV', 'dat', 'unknown'].includes(v.iec) || !(v.era === null || text(v.era))
    || !array(v.pages, (p): p is string => text(p, 40), 100) || !text(v.notes, 2_000, true)
    || typeof v.confidence !== 'string' || !['high', 'medium', 'low', 'unknown'].includes(v.confidence) || !record(v.image)) return false;
  return v.image.kind === 'none' ? keys(v.image, ['kind'])
    : v.image.kind === 'reference' && keys(v.image, ['kind', 'image', 'caption']) && isCollectionPhotoImage(v.image.image) && text(v.image.caption, 240);
}
/** 身份不含页码、时长与参考图；这些不能增加收藏分母。 */
function identity(item: CanonicalReference): string {
  return JSON.stringify([item.bookId, item.brand, item.series, item.edition, item.model, item.iec, item.era]
    .map(v => typeof v === 'string' ? v.normalize('NFKC').trim().toLowerCase() : v));
}
function metadata(item: CanonicalReference): string {
  const image = item.image.kind === 'none' ? ['none'] : ['reference', item.image.image.dataUrl, item.image.image.width, item.image.image.height, item.image.caption];
  return JSON.stringify([identity(item), image, item.notes, item.confidence, item.imageAliases ?? [], item.archive?.sha256 ?? null, item.archive?.primaryAssetId ?? null]);
}
/** 只归并同身份重复页；冲突不得通过挑选第一条悄悄丢失事实。 */
export function normalizeReferenceItems(value: unknown): CanonicalReference[] | null {
  if (!array(value, isCanonicalReference, MAX_CATALOG_REFERENCES, 1)) return null;
  const byId = new Map<string, CanonicalReference>(), byIdentity = new Map<string, string>();
  for (const item of value) {
    const key = identity(item), priorIdentityId = byIdentity.get(key), prior = byId.get(item.referenceId);
    if (priorIdentityId !== undefined && priorIdentityId !== item.referenceId || prior && metadata(prior) !== metadata(item)) return null;
    byIdentity.set(key, item.referenceId);
    byId.set(item.referenceId, { ...structuredClone(item), lengths: [...new Set([...(prior?.lengths ?? []), ...item.lengths])].sort((a, b) => a - b), pages: [...new Set([...(prior?.pages ?? []), ...item.pages])].sort() });
  }
  const result = [...byId.values()];
  return result.every(isCanonicalReference) ? result : null;
}
export function isSourcePack(v: unknown): v is SourcePack {
  return record(v) && keys(v, ['schemaVersion', 'bookId', 'title', 'sourceVersion', 'items']) && v.schemaVersion === 1
    && isReferenceCatalogKey(v.bookId) && text(v.title, 240) && text(v.sourceVersion) && array(v.items, isCanonicalReference, MAX_CATALOG_REFERENCES, 1)
    && v.items.every(item => item.bookId === v.bookId) && normalizeReferenceItems(v.items) !== null && boundedJson(v);
}
/** Hash/保存均由调用方使用原文；仅解析副本容忍首 BOM。 */
export function parseReferenceSourcePack(rawPack: unknown): SourcePack | null {
  if (typeof rawPack !== 'string' || rawPack.length > MAX_REFERENCE_SOURCE_PACK_BYTES) return null;
  const bytes = new TextEncoder().encode(rawPack);
  if (bytes.byteLength > MAX_REFERENCE_SOURCE_PACK_BYTES || new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) !== rawPack) return null;
  try { const value: unknown = JSON.parse(rawPack.startsWith('\uFEFF') ? rawPack.slice(1) : rawPack); return isSourcePack(value) ? value : null; } catch { return null; }
}
export function isRegisterReferenceSourceRequest(v: unknown): v is RegisterReferenceSourceRequest {
  return record(v) && keys(v, ['commandId', 'rawPack', 'packHash', 'userConfirmed']) && isCollectionId(v.commandId) && hash(v.packHash) && v.userConfirmed === true && parseReferenceSourcePack(v.rawPack) !== null;
}
const zipBase64 = (v: unknown): v is string => typeof v === 'string' && v.length >= 4
  && v.length <= MAX_REFERENCE_SOURCE_ZIP_BASE64_CHARS && v.length % 4 === 0
  && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(v);
export const isReferenceSourceZipEntryName = (v: unknown): v is ReferenceSourceZipEntryName => v === 'catalog.json' || v === 'source.json';
export function isPreviewReferenceSourceZipRequest(v: unknown): v is PreviewReferenceSourceZipRequest {
  return record(v) && keys(v, ['zipBase64']) && zipBase64(v.zipBase64);
}
export function isReferenceSourceZipPreview(v: unknown): v is ReferenceSourceZipPreview {
  return record(v) && keys(v, ['entryName','zipSha256','zipBytes','rawPackHash','bookId','title','sourceVersion','itemCount'])
    && isReferenceSourceZipEntryName(v.entryName) && hash(v.zipSha256) && integer(v.zipBytes, 1, MAX_REFERENCE_SOURCE_ZIP_BYTES)
    && hash(v.rawPackHash) && isReferenceCatalogKey(v.bookId) && text(v.title, 240)
    && text(v.sourceVersion) && integer(v.itemCount, 1, MAX_CATALOG_REFERENCES);
}
export function isRegisterReferenceSourceZipRequest(v: unknown): v is RegisterReferenceSourceZipRequest {
  return record(v) && keys(v, ['commandId','zipBase64','expectedZipSha256','expectedRawPackHash','userConfirmed'])
    && isPreviewReferenceSourceZipRequest({ zipBase64: v.zipBase64 }) && isCollectionId(v.commandId)
    && hash(v.expectedZipSha256) && hash(v.expectedRawPackHash) && v.userConfirmed === true;
}
export function isReferenceSourceZipReceipt(v: unknown): v is ReferenceSourceZipReceipt {
  return record(v) && keys(v, ['id','sourceId','zipSha256','zipBytes','entryName','rawPackHash','createdAt'])
    && isCollectionId(v.id) && isCollectionId(v.sourceId) && hash(v.zipSha256)
    && integer(v.zipBytes, 1, MAX_REFERENCE_SOURCE_ZIP_BYTES) && isReferenceSourceZipEntryName(v.entryName)
    && hash(v.rawPackHash) && timestamp(v.createdAt);
}
export function isRegisterReferenceSourceZipResult(v: unknown): v is RegisterReferenceSourceZipResult {
  return record(v) && keys(v, ['source','receipt']) && isReferenceSourceVersion(v.source)
    && isReferenceSourceZipReceipt(v.receipt) && v.receipt.sourceId === v.source.id
    && v.receipt.rawPackHash === v.source.packHash;
}
export function isReferenceSourceZipReceiptListRequest(v: unknown): v is ReferenceSourceZipReceiptListRequest {
  return record(v) && keys(v, ['sourceId','offset','limit']) && isCollectionId(v.sourceId) && paging(v);
}
export function isReferenceSourceZipReceiptPage(v: unknown): v is ReferenceSourceZipReceiptPage {
  return record(v) && keys(v, ['items','total','offset','limit']) && paging(v) && integer(v.total)
    && array(v.items, isReferenceSourceZipReceipt, 25) && v.items.length <= (v.limit as number) && v.items.length <= (v.total as number)
    && unique(v.items.map(item => item.id));
}
const sourceKeys = ['id', 'bookId', 'title', 'sourceVersion', 'packHash', 'itemCount', 'createdAt'];
export function isReferenceSourceVersion(v: unknown): v is ReferenceSourceVersion {
  return record(v) && keys(v, sourceKeys) && isCollectionId(v.id) && isReferenceCatalogKey(v.bookId) && text(v.title, 240) && text(v.sourceVersion)
    && hash(v.packHash) && integer(v.itemCount, 1, MAX_CATALOG_REFERENCES) && timestamp(v.createdAt);
}
export function isReferenceSourceDetail(v: unknown): v is ReferenceSourceDetail {
  if (!record(v) || !keys(v, ['source', 'rawPack']) || !isReferenceSourceVersion(v.source)) return false;
  const pack = parseReferenceSourcePack(v.rawPack);
  return pack !== null && pack.bookId === v.source.bookId && pack.title === v.source.title && pack.sourceVersion === v.source.sourceVersion && normalizeReferenceItems(pack.items)?.length === v.source.itemCount;
}
const paging = (v: Record<string, unknown>): boolean => integer(v.offset, 0, 1_000_000) && integer(v.limit, 1, 25);
export function isReferenceSourceListRequest(v: unknown): v is ReferenceSourceListRequest { return record(v) && keys(v, ['bookId', 'offset', 'limit']) && (v.bookId === undefined || isReferenceCatalogKey(v.bookId)) && paging(v); }
export function isReferenceSourcePage(v: unknown): v is ReferenceSourcePage {
  return record(v) && keys(v, ['items', 'total', 'offset', 'limit']) && paging(v) && integer(v.total) && array(v.items, isReferenceSourceVersion, 25)
    && v.items.length <= (v.limit as number) && unique(v.items.map(i => i.id)) && v.items.length <= v.total;
}
export function isCatalogIdRequest(v: unknown): v is CatalogIdRequest { return record(v) && keys(v, ['id']) && isCollectionId(v.id); }
export function isCatalogHistoryRequest(v: unknown): v is CatalogHistoryRequest { return record(v) && keys(v, ['bookId', 'offset', 'limit']) && isReferenceCatalogKey(v.bookId) && paging(v); }
export function isCatalogMapping(v: unknown): v is CatalogMapping {
  return record(v) && keys(v, ['fromReferenceIds', 'toReferenceIds']) && referenceKeys(v.fromReferenceIds) && referenceKeys(v.toReferenceIds)
    && v.fromReferenceIds.length > 0 && v.toReferenceIds.length > 0 && (v.fromReferenceIds.length === 1 || v.toReferenceIds.length === 1);
}
function mappings(v: unknown): v is CatalogMapping[] {
  return array(v, isCatalogMapping, MAX_CATALOG_REFERENCES) && unique(v.flatMap(m => m.fromReferenceIds)) && unique(v.flatMap(m => m.toReferenceIds));
}
function canonicalItems(v: unknown): v is CanonicalReference[] {
  return array(v, isCanonicalReference, MAX_CATALOG_REFERENCES, 1) && unique(v.map(i => i.referenceId)) && unique(v.map(identity))
    && v.every(i => i.bookId === v[0]?.bookId && unique(i.lengths) && unique(i.pages)) && boundedJson(v, MAX_REFERENCE_REVISION_BYTES);
}
const previewKeys = ['sourceId', 'expectedCurrentRevisionId', 'items', 'mappings'];
function previewFields(v: Record<string, unknown>): boolean {
  return isCollectionId(v.sourceId) && nullableId(v.expectedCurrentRevisionId) && canonicalItems(v.items) && mappings(v.mappings)
    && v.mappings.every(m => m.toReferenceIds.every(id => (v.items as CanonicalReference[]).some(i => i.referenceId === id))) && boundedJson(v, MAX_REFERENCE_REVISION_BYTES);
}
export function isPreviewCatalogRevisionRequest(v: unknown): v is PreviewCatalogRevisionRequest { return record(v) && keys(v, previewKeys) && previewFields(v); }
export function isPublishCatalogRevisionRequest(v: unknown): v is PublishCatalogRevisionRequest {
  return record(v) && keys(v, [...previewKeys, 'commandId', 'baselineFingerprint', 'userConfirmed']) && previewFields(v) && isCollectionId(v.commandId) && hash(v.baselineFingerprint) && v.userConfirmed === true;
}
const archivePreviewKeys = ['archiveSha256', 'expectedDatasetId', 'expectedCurrentRevisionId'];
// 与 outbox 的工作库 UUID 规则一致；避免反向导入 command-outbox 造成合同循环依赖。
const archiveDatasetId = (v: unknown): boolean => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
function archivePreviewFields(v: Record<string, unknown>): boolean { return hash(v.archiveSha256) && archiveDatasetId(v.expectedDatasetId) && nullableId(v.expectedCurrentRevisionId); }
export function isPreviewReferenceArchiveCatalogRequest(v: unknown): v is PreviewReferenceArchiveCatalogRequest {
  return record(v) && keys(v, archivePreviewKeys) && archivePreviewFields(v);
}
export function isImportReferenceArchiveCatalogRequest(v: unknown): v is ImportReferenceArchiveCatalogRequest {
  return record(v) && keys(v, [...archivePreviewKeys, 'commandId', 'baselineFingerprint', 'userConfirmed']) && archivePreviewFields(v)
    && isCollectionId(v.commandId) && hash(v.baselineFingerprint) && v.userConfirmed === true;
}
const revisionKeys = ['id', 'bookId', 'sourceId', 'packHash', 'sequence', 'previousRevisionId', 'createdAt'];
function revisionFields(v: Record<string, unknown>): boolean {
  return isCollectionId(v.id) && isReferenceCatalogKey(v.bookId) && isCollectionId(v.sourceId) && hash(v.packHash) && integer(v.sequence, 1) && nullableId(v.previousRevisionId) && timestamp(v.createdAt);
}
export function isCatalogRevision(v: unknown): v is CatalogRevision {
  if (!(record(v) && keys(v, [...revisionKeys, 'items', 'mappings']) && revisionFields(v) && canonicalItems(v.items) && v.items.every(i => i.bookId === v.bookId) && mappings(v.mappings))) return false;
  // 本次完整校验内复用成员集合；每个映射仍必须指向修订中的真实条目。
  const references = new Set(v.items.map(i => i.referenceId));
  return v.mappings.every(m => m.toReferenceIds.every(id => references.has(id)));
}
export function isCatalogRevisionSummary(v: unknown): v is CatalogRevisionSummary { return record(v) && keys(v, [...revisionKeys, 'itemCount']) && revisionFields(v) && integer(v.itemCount, 1, MAX_CATALOG_REFERENCES); }
export function isCatalogMatch(v: unknown): v is CatalogMatch {
  if (!record(v) || !keys(v, ['referenceId', 'modelId', 'status', 'availability']) || !isReferenceCatalogKey(v.referenceId)) return false;
  return v.status === 'unmatched' ? v.modelId === null && typeof v.availability === 'string' && ['missing', 'unknown'].includes(v.availability)
    : typeof v.status === 'string' && ['confirmed', 'candidate', 'needs-review'].includes(v.status) && isCollectionId(v.modelId) && v.availability === 'unknown';
}
export function isSetCatalogMatchRequest(v: unknown): v is SetCatalogMatchRequest {
  return record(v) && keys(v, ['commandId', 'revisionId', 'expectedMatchVersion', 'match', 'userConfirmed']) && isCollectionId(v.commandId) && isCollectionId(v.revisionId)
    && integer(v.expectedMatchVersion) && isCatalogMatch(v.match) && v.userConfirmed === true;
}
const completionKeys = ['total', 'owned', 'missing', 'unknown', 'candidate', 'needsReview'] as const;
export function isCatalogCompletion(v: unknown): v is CatalogCompletion {
  return record(v) && keys(v, completionKeys) && completionKeys.every(k => integer(v[k], 0, MAX_CATALOG_REFERENCES))
    && v.total === (v.owned as number) + (v.missing as number) + (v.unknown as number) && (v.candidate as number) <= (v.unknown as number) && (v.needsReview as number) <= (v.unknown as number);
}
function matches(v: unknown): v is CatalogMatch[] {
  return array(v, isCatalogMatch, MAX_CATALOG_MATCHES) && unique(v.map(m => JSON.stringify([m.referenceId, m.modelId])))
    && unique(v.filter(m => m.status === 'confirmed').map(m => m.modelId));
}
export function isCatalogSnapshotEntry(v: unknown): v is CatalogSnapshotEntry {
  if (!record(v) || !keys(v, ['referenceId', 'state', 'matches', 'stockCount']) || !isReferenceCatalogKey(v.referenceId) || !integer(v.stockCount) || !matches(v.matches)
    || !v.matches.every(m => m.referenceId === v.referenceId) || v.matches.some(m => m.status === 'unmatched') && v.matches.length !== 1) return false;
  const confirmed = v.matches.some(m => m.status === 'confirmed');
  const expected = confirmed && v.stockCount > 0 ? 'owned' : v.matches.some(m => m.availability === 'missing') ? 'missing' : 'unknown';
  return v.state === expected && (confirmed || v.stockCount === 0);
}
function completionEntries(counts: unknown, entries: unknown): entries is CatalogSnapshotEntry[] {
  if (!isCatalogCompletion(counts) || !array(entries, isCatalogSnapshotEntry, MAX_CATALOG_REFERENCES) || !unique(entries.map(e => e.referenceId)) || !matches(entries.flatMap(e => e.matches))) return false;
  return counts.total === entries.length && counts.owned === entries.filter(e => e.state === 'owned').length
    && counts.missing === entries.filter(e => e.state === 'missing').length && counts.unknown === entries.filter(e => e.state === 'unknown').length
    && counts.candidate === entries.filter(e => e.state === 'unknown' && e.matches.some(m => m.status === 'candidate')).length
    && counts.needsReview === entries.filter(e => e.state === 'unknown' && e.matches.some(m => m.status === 'needs-review')).length;
}
const snapshotKeys = ['id', 'bookId', 'revisionId', 'matchVersion', 'createdAt', 'counts'];
function snapshotFields(v: Record<string, unknown>): boolean { return isCollectionId(v.id) && isReferenceCatalogKey(v.bookId) && isCollectionId(v.revisionId) && integer(v.matchVersion) && timestamp(v.createdAt) && isCatalogCompletion(v.counts); }
export function isCatalogSnapshot(v: unknown): v is CatalogSnapshot { return record(v) && keys(v, [...snapshotKeys, 'entries']) && snapshotFields(v) && completionEntries(v.counts, v.entries); }
export function isCatalogSnapshotSummary(v: unknown): v is CatalogSnapshotSummary { return record(v) && keys(v, snapshotKeys) && snapshotFields(v); }
const matchFacts = (value: readonly CatalogMatch[]): string => JSON.stringify(value.map(m => JSON.stringify([m.referenceId, m.modelId, m.status, m.availability])).sort());
export function isCatalogRevisionDetail(v: unknown): v is CatalogRevisionDetail {
  if (!(record(v) && keys(v, ['revision', 'matches', 'matchVersion', 'snapshot', 'currentCounts', 'currentEntries']) && isCatalogRevision(v.revision) && matches(v.matches) && integer(v.matchVersion)
    && isCatalogSnapshot(v.snapshot) && v.snapshot.bookId === v.revision.bookId && v.snapshot.revisionId === v.revision.id && v.snapshot.matchVersion <= v.matchVersion
    && v.snapshot.entries.length === v.revision.items.length)) return false;
  const references = new Set(v.revision.items.map(i => i.referenceId));
  return v.snapshot.entries.every(e => references.has(e.referenceId))
    && completionEntries(v.currentCounts, v.currentEntries) && v.currentEntries.length === v.revision.items.length
    && v.currentEntries.every(e => references.has(e.referenceId))
    && matchFacts(v.matches) === matchFacts(v.currentEntries.flatMap(e => e.matches));
}
export function isCatalogRevisionDelta(v: unknown): v is CatalogRevisionDelta {
  return record(v) && keys(v, ['addedReferenceIds', 'removedReferenceIds', 'retainedReferenceIds', 'updatedReferenceIds', 'preservedHistory', 'merged', 'split', 'before', 'after'])
    && referenceKeys(v.addedReferenceIds) && referenceKeys(v.removedReferenceIds) && referenceKeys(v.retainedReferenceIds)
    && (v.updatedReferenceIds === undefined || referenceKeys(v.updatedReferenceIds) && v.updatedReferenceIds.every(id => (v.retainedReferenceIds as string[]).includes(id)))
    && preservedHistoryReferences(v.preservedHistory, v.removedReferenceIds as string[])
    && unique([...v.addedReferenceIds, ...v.removedReferenceIds, ...v.retainedReferenceIds]) && integer(v.merged, 0, MAX_CATALOG_REFERENCES) && integer(v.split, 0, MAX_CATALOG_REFERENCES)
    && (v.before === null || isCatalogCompletion(v.before)) && isCatalogCompletion(v.after);
}
function preservedHistoryReferences(value: unknown, removed: readonly string[]): boolean {
  if (value === undefined) return true;
  if (!isCatalogHistoryRetention(value) || value.referenceIds.length !== removed.length) return false;
  const references = new Set(removed);
  return value.referenceIds.every(id => references.has(id));
}
export function isCatalogHistoryRetention(v: unknown): v is CatalogHistoryRetention {
  return record(v) && keys(v, ['revisionId', 'snapshotId', 'matchVersion', 'referenceIds', 'fingerprint'])
    && isCollectionId(v.revisionId) && isCollectionId(v.snapshotId) && integer(v.matchVersion)
    && referenceKeys(v.referenceIds) && v.referenceIds.length > 0 && hash(v.fingerprint);
}
export function isCatalogRevisionPreview(v: unknown): v is CatalogRevisionPreview {
  return record(v) && keys(v, ['baselineFingerprint', 'expectedCurrentRevisionId', 'counts', 'entries', 'delta']) && hash(v.baselineFingerprint) && nullableId(v.expectedCurrentRevisionId)
    && completionEntries(v.counts, v.entries) && isCatalogRevisionDelta(v.delta)
    && (v.delta.preservedHistory === undefined || v.delta.preservedHistory.revisionId === v.expectedCurrentRevisionId)
    && completionKeys.every(k => (v.counts as CatalogCompletion)[k] === (v.delta as CatalogRevisionDelta).after[k]);
}
export function isCatalogHistory(v: unknown): v is CatalogHistory {
  return record(v) && keys(v, ['bookId', 'currentRevisionId', 'revisions', 'snapshots', 'total', 'offset', 'limit']) && isReferenceCatalogKey(v.bookId) && nullableId(v.currentRevisionId) && paging(v) && integer(v.total)
    && array(v.revisions, isCatalogRevisionSummary, 25) && v.revisions.length <= (v.limit as number) && v.revisions.length <= v.total && unique(v.revisions.map(r => r.id)) && v.revisions.every(r => r.bookId === v.bookId)
    && array(v.snapshots, isCatalogSnapshotSummary, 75) && unique(v.snapshots.map(s => s.id)) && v.snapshots.every(s => s.bookId === v.bookId && (v.revisions as CatalogRevisionSummary[]).some(r => r.id === s.revisionId));
}
