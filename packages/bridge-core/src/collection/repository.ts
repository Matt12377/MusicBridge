import { CollectionError } from './collection-error.js';
import { createLocalAlbumDisplayCache } from './local-album-browser/display-cache.js';
import { createLocalAlbumArtworkResourceStore } from './local-album-browser/artwork-resource-store.js';
import { createLocalAlbumArtworkQueue } from './local-album-browser/artwork-background-queue.js';
import { createLocalAlbumArtworkObservationStore } from './local-album-browser/artwork-observation-store.js';
import { MobileServiceError } from '../mobile/types.js';
import { localArtworkMigration, verifyLocalArtworkDatabase, createLocalArtworkStore, type LocalArtworkStore } from './local-artwork-store.js';
import { mbQueueMigration, verifyMBQueueDatabase, createMBQueueStore, MBQueueStoreError, type MBQueueStore } from './mb-queue-store.js';
import { LocalFactsFenceBusy, LocalFactsCommitFatal } from '../stream/local-source-fence.js';
import { LegacyLinksError } from './local-legacy-links-journal.js';
import { SourceWritesError } from './local-source-writes-journal.js';
import { LocalRelocationError } from './local-relocation-journal.js';
import { traceDatabase } from '../diagnostics/performance-instrumentation.js';
import { logLibraryOperation } from '../shared/library-operation-log.js';
import { saveLocalStartupAuditCache, captureLocalStartupAuditForActor, captureLiveLocalAuditForActor, type PreparedLocalStartupAudit, type LiveLocalAuditHandoff } from './local-startup-audit-cache.js';
import { runLocalLibraryStartupAudit } from './local-library-startup-audit.js';
import { isDatasetCollectionModels, isDatasetLargeCollectionModels, MAX_DATASET_COLLECTION_MODELS, MAX_DATASET_LARGE_COLLECTION_MODELS } from './dataset-owner-protocol.js';
import { createRecordingPrintStore, migrateRecordingPrints, migrateRecordingPrintVersions, recoverRecordingPrints, type RecordingPrintStore } from '../recording/print-store.js';
import { RecordingPrintError } from '../recording/print-integrity.js';
import { createRecordingRecordStore, migrateRecordingRecords, type RecordingRecordStore } from '../recording/record-store.js';
import { RecordingRecordError, verifyRecordingRecordDatabase } from '../recording/record-integrity.js';
import { getRecordingCopyProjection } from '../recording/record-projections.js';
import { createRecordingPlanStore, recordingPlansMigration, type RecordingPlanStore } from '../recording/plan-store.js';
import { RecordingPlanError } from '../recording/plan-integrity.js';
import { AttemptError, recordingAttemptsMigration, assertRecordingAttemptCopyReleasable, createRecordingAttemptAudit } from '../recording/attempt-integrity.js';
import { createRecordingAttemptStore, recoverRecordingAttempts, type RecordingAttemptStore } from '../recording/attempt-store.js';
import { createObjectAuditCertificateManager } from '../recording/object-audit-certificate.js';
import { createCollectionProgressStore, collectionProgressMigration, type CollectionProgressStore } from './collection-progress-store.js';
import { createSpreadsheetImportStore, spreadsheetImportMigration, type SpreadsheetImportStore } from './spreadsheet-import-store.js';
import { createCollectionSnapshot, type CollectionSnapshot } from '../recording/backup-snapshot.js';
import { createReferenceCatalogStore, referenceCatalogMigration, referenceCatalogZipMigration, verifyReferenceCatalogZipDatabase, type ReferenceCatalogStore } from './reference-catalog-store.js';
import { recordingRecordPageMigration, migrateRecordingRecordPageSearch, verifyRecordingRecordPageIndex, verifyRecordingRecordPageSearch } from '../recording/record-page-index.js';
import type { RootCapability } from '../recording/source-files.js';
import { archiveWorkflowMigration } from '../recording/archive-workflow-store.js';
import { archiveMigration, createArchiveStore, type ArchiveStore } from '../recording/archive-store.js';
import { executionMigration, createExecutionStore, type ExecutionStore } from '../recording/execution-store.js';
import { recordingProfilesMigration, createRecordingProfilesStore, type RecordingProfilesStore } from '../recording/profile-store.js';
import { preparedMigration, createPreparedStore, type PreparedStore } from '../recording/prepared-store.js';
import { masterVersionsMigration, createMasterVersionsStore, verifyVersionDistributionDatabase, type MasterVersionsStore } from '../recording/versions-store.js';
import { preparationMigration, createPreparationStore, type PreparationStore } from '../recording/preparation-store.js';
import { mediaPlanningMigration, createMediaPlanningStore, type MediaPlanningStore } from '../recording/media-store.js';
import type { MediaStockCandidate } from '../recording/media-planner.js';
import type { MediaReservation, ReserveMediaRequest, ReleaseMediaRequest } from '@music-bridge/contracts';
import { sourceEvidenceMigration, createSourceStore, type SourceStore } from '../recording/source-store.js';
import { localScanMigration, verifyLocalScanDatabase, recoverLocalScanJobs, createLocalScanStore, type LocalScanStore } from './local-scan-store.js';
import { captureScanOriginSourceRemountWrite } from './local-scan-origin-index.js';
import { localCatalogMigration, ensureLocalCatalogQueryIndexes, verifyLocalCatalogDatabase, commitLocalCatalogStartupAudit, createLocalCatalogStore, type LocalCatalogStore } from './local-catalog-store.js';
import { masterDraftsMigration, createMasterDraftsRepository, type MasterDraftsRepository } from '../recording/drafts.js';
import { recordingWorkspaceMigration, createRecordingWorkspaceStore, verifyRecordingWorkspaceDatabase, type RecordingWorkspaceStore } from '../recording/workspace-context-store.js';
import { physicalLinksMigration, createPhysicalLinksRepository, type PhysicalLinksRepository } from './physical-links.js';
import { physicalMusicMigration, createPhysicalMusicRepository, type PhysicalMusicRepository } from './physical-music.js';
import { migrateCommercialProvenance, verifyCommercialProvenanceDatabase } from './commercial-provenance.js';
import { migrateOutputRunBarriers, verifyOutputRunBarrierDatabase } from '../recording/output-run-barrier.js';
import { createPreparationZipStore, preparationZipMigration, preparationZipSessionMigration, verifyPreparationZipDatabase, verifyPreparationZipSessionDatabase, type PreparationZipStore } from '../recording/preparation-export-store.js';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { createSourceProtectionStore, type SourceProtectionStore } from '../recording/source-protection-store.js';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  isCollectionId, isCollectionReceiveRequest, isCollectionMaterializeRequest,
  isCollectionUpdateCopyRequest, isCollectionPolicyRequest, isCollectionModel,
  isCollectionDetail, isCollectionMutationResult,
  isCollectionCopyDetail, isPhysicalId,
  isCollectionFilter, isCollectionAddPhotoRequest, isCollectionChangePhotoRequest, isCollectionPhotoImage,
  MAX_COLLECTION_PHOTO_BYTES, MAX_COLLECTION_PHOTOS_PER_MODEL,
  type CollectionFilter, type CollectionPhoto, type CollectionPhotoImage, type CollectionAddPhotoRequest, type CollectionChangePhotoRequest,
  type CollectionModel, type CollectionDetail, type CollectionCopyDetail, type CollectionLot, type CollectionCopy, type CollectionReservationOwner,
  type CollectionReceiveRequest, type CollectionMaterializeRequest,
  type CollectionUpdateCopyRequest, type CollectionPolicyRequest, type CollectionMutationResult,
  type CollectionDescriptor, type CollectionCounts, type CollectorPolicy, type Page, type PageRequest,
} from '@music-bridge/contracts';

export { CollectionError } from './collection-error.js';
const conflict = (message: string): never => { throw new CollectionError('INVENTORY_CONFLICT', message); };
const unavailable = (): never => { throw new CollectionError('INVENTORY_UNAVAILABLE', '库存暂时不可用，请重试；现有数据不会被自动清除。'); };

export interface CollectionRepository {
  /** 唯一Owner安装的同步提交资格接点，不进入公开IPC。 */
  privateInstallLocalFactsFence(check: () => void, seal: () => void): void;
  /** 派生副库仅保存自动浏览缩略图，不参与主库schema或Source授权。 */
  privateLocalAlbumDisplayCache?: ReturnType<typeof createLocalAlbumDisplayCache>;
  /** 已验证封面资源与稳定专辑绑定；本地读取不取得源文件许可。 */
  privateLocalAlbumArtworkResources?: ReturnType<typeof createLocalAlbumArtworkResourceStore>;
  /** 重开后恢复的后台封面任务，独立于Renderer请求生命周期。 */
  privateLocalAlbumArtworkQueue?: ReturnType<typeof createLocalAlbumArtworkQueue>;
  /** 成功封面观察独立持久化，不随显示LRU淘汰，不参与主库水位。 */
  privateLocalAlbumArtworkObservations?: ReturnType<typeof createLocalAlbumArtworkObservationStore>;
  localCatalog: LocalCatalogStore;
  localArtwork: LocalArtworkStore;
  localScan: LocalScanStore;
  mbQueue: MBQueueStore;
  recordingRecords: RecordingRecordStore;
  recordingPrints: RecordingPrintStore;
  recordingAttempts: RecordingAttemptStore;
  recordingPlans: RecordingPlanStore;
  collectionProgress: CollectionProgressStore;
  spreadsheetImports: SpreadsheetImportStore;
  catalog: ReferenceCatalogStore;
  recordingProfiles: RecordingProfilesStore;
  execution: ExecutionStore;
  archive: ArchiveStore;
  music: PhysicalMusicRepository;
  drafts: MasterDraftsRepository;
  workspace: RecordingWorkspaceStore;
  sources: SourceStore;
  /** 原作者私有派生保护，不作为公开源写许可。 */
  sourceProtection: SourceProtectionStore;
  privateSourceWritesDirectory():string|null;
  /** 仅同Owner本地构造移动只读适配；不接受跨端口回调。 */
  privateMobileCatalogAccess?<T>(read: (db: DatabaseSync) => T): T;
  privateMobileDataDirectory?(): string | null;
  privateReferenceArchiveDirectory?(): string | null;
  media: MediaPlanningStore;
  versions: MasterVersionsStore;
  preparations: PreparationStore;
  preparationZips: PreparationZipStore;
  prepared: PreparedStore;
  links: PhysicalLinksRepository;
  list(page: PageRequest, filter?: CollectionFilter): Page<CollectionModel>;
  exportReadonlyModels(): readonly CollectionModel[];
  exportLargeReadonlyModels(): readonly CollectionModel[];
  readonlySnapshotStamp(): { dataVersion: number; totalChanges: number };
  addPhoto(request: CollectionAddPhotoRequest): CollectionMutationResult;
  photo(photoId: string): CollectionPhotoImage;
  changePhoto(request: CollectionChangePhotoRequest): CollectionMutationResult;
  detail(modelId: string, page: PageRequest): CollectionDetail;
  copy(physicalId: string): CollectionCopyDetail;
  receive(request: CollectionReceiveRequest): CollectionMutationResult;
  materialize(request: CollectionMaterializeRequest): CollectionMutationResult;
  updateCopy(request: CollectionUpdateCopyRequest): CollectionMutationResult;
  setPolicy(request: CollectionPolicyRequest): CollectionMutationResult;
  backupSnapshot(destination: RootCapability): Promise<CollectionSnapshot>;
  /** 只保存原连接已核实的派生状态，不签发Source许可。 */
  privateSaveStartupAuditCache?(): Promise<boolean>;
  privateCaptureStartupAudit?(): PreparedLocalStartupAudit | undefined;
  privateCaptureLiveAudit?(): LiveLocalAuditHandoff | undefined;
  readonly privateStartupAuditReused?: boolean;
  close(): void;
}
interface ModelRow { id: string; descriptor: string; policy: CollectorPolicy; minimum_sealed: number; revision: number }
interface LotRow { quantity_adjustment: number; id: string; sku_id: string; model_id: string; minutes: number; acquired: number; sealed: number; opened: number; legacy: number; unknown: number }
interface CopyRow { recording_title?: string | null; physical_id: string; lot_id: string; sku_id: string; model_id: string; minutes: number; packaging: CollectionCopy['packaging']; usage: CollectionCopy['usage']; available: number; origin: CollectionCopy['origin']; revision: number; reserved_from: string | null }
interface PhotoRow { id: string; model_id: string; physical_id: string | null; width: number; height: number }

// 列表筛选与型号计数共用库存分类；未知、预留和不可用不得充作可用空白。
const poolCountExpressions = { sealed: 'l.sealed', opened: 'l.opened', legacy: 'l.legacy', unknown: 'l.unknown' };
const copyCountExpressions = {
  unavailable: 'c.available=0', reserved: "c.available=1 AND c.usage='reserved'", recorded: "c.available=1 AND c.usage='recorded'",
  sealed: "c.available=1 AND c.usage IN ('blank','erased') AND c.packaging='sealed'",
  opened: "c.available=1 AND c.usage IN ('blank','erased') AND c.packaging='opened'",
  unknown: "c.available=1 AND (c.usage='unknown' OR (c.usage IN ('blank','erased') AND c.packaging='unknown'))",
};
const poolCountFrom = 'inventory_lots l JOIN collection_skus s ON s.id=l.sku_id';
const copyCountFrom = 'physical_copies c JOIN inventory_lots l ON l.id=c.lot_id JOIN collection_skus s ON s.id=l.sku_id';
const sumProjection = (expressions: Record<string, string>): string => Object.entries(expressions).map(([key, expression]) => `COALESCE(SUM(${expression}),0) AS ${key}`).join(', ');
function stockCountPredicate(poolKeys: readonly (keyof typeof poolCountExpressions)[], copyKeys: readonly (keyof typeof copyCountExpressions)[]): string {
  const sums: string[] = [];
  if (poolKeys.length) sums.push(`COALESCE((SELECT SUM(${poolKeys.map(key => `(${poolCountExpressions[key]})`).join(' + ')}) FROM ${poolCountFrom} WHERE s.model_id=collection_models.id),0)`);
  if (copyKeys.length) sums.push(`COALESCE((SELECT SUM(${copyKeys.map(key => `(${copyCountExpressions[key]})`).join(' + ')}) FROM ${copyCountFrom} WHERE s.model_id=collection_models.id),0)`);
  return `(${sums.join(' + ')}) > 0`;
}

const schema = `
CREATE TABLE collection_models (
  id TEXT PRIMARY KEY, identity_key TEXT NOT NULL UNIQUE, descriptor TEXT NOT NULL,
  policy TEXT NOT NULL DEFAULT 'normal' CHECK(policy IN ('normal','prefer-opened','preserve-sealed','collector')),
  minimum_sealed INTEGER NOT NULL DEFAULT 0 CHECK(minimum_sealed BETWEEN 0 AND 1000000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0)
) STRICT;
CREATE TABLE collection_skus (
  id TEXT PRIMARY KEY, model_id TEXT NOT NULL REFERENCES collection_models(id),
  minutes INTEGER NOT NULL CHECK(minutes BETWEEN 0 AND 360), UNIQUE(model_id, minutes)
) STRICT;
CREATE TABLE inventory_lots (
  id TEXT PRIMARY KEY, sku_id TEXT NOT NULL REFERENCES collection_skus(id),
  acquired INTEGER NOT NULL CHECK(acquired BETWEEN 1 AND 10000),
  sealed INTEGER NOT NULL CHECK(sealed >= 0), opened INTEGER NOT NULL CHECK(opened >= 0),
  legacy INTEGER NOT NULL CHECK(legacy >= 0), unknown INTEGER NOT NULL CHECK(unknown >= 0),
  CHECK(sealed + opened + legacy + unknown <= acquired)
) STRICT;
CREATE TABLE physical_sequences (format TEXT PRIMARY KEY, next_value INTEGER NOT NULL CHECK(next_value > 0)) STRICT;
INSERT INTO physical_sequences VALUES ('cassette',1),('dat',1);
CREATE TABLE physical_copies (
  physical_id TEXT PRIMARY KEY, lot_id TEXT NOT NULL REFERENCES inventory_lots(id),
  packaging TEXT NOT NULL CHECK(packaging IN ('sealed','opened','unknown')),
  usage TEXT NOT NULL CHECK(usage IN ('blank','reserved','recorded','unknown','erased')),
  available INTEGER NOT NULL CHECK(available IN (0,1)),
  origin TEXT NOT NULL CHECK(origin IN ('blank-pool','legacy-registration','unclassified')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0), reserved_from TEXT,
  CHECK((usage='reserved' AND reserved_from IN ('blank','erased')) OR (usage<>'reserved' AND reserved_from IS NULL))
) STRICT;
CREATE TABLE inventory_ledger (
  command_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, action TEXT NOT NULL,
  result TEXT NOT NULL, event_data TEXT NOT NULL, created_at TEXT NOT NULL
) STRICT;
CREATE INDEX inventory_lots_sku ON inventory_lots(sku_id);
CREATE INDEX physical_copies_lot ON physical_copies(lot_id);
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON inventory_ledger BEGIN SELECT RAISE(ABORT,'immutable ledger'); END;
CREATE TRIGGER ledger_no_delete BEFORE DELETE ON inventory_ledger BEGIN SELECT RAISE(ABORT,'immutable ledger'); END;
PRAGMA user_version=1;
`;
const photoMigration = `
CREATE TABLE collection_photos (
  id TEXT PRIMARY KEY, model_id TEXT NOT NULL REFERENCES collection_models(id),
  physical_id TEXT REFERENCES physical_copies(physical_id),
  content BLOB NOT NULL CHECK(length(content) BETWEEN 4 AND 1048576),
  content_hash TEXT NOT NULL, width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 1200),
  height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 1200)
) STRICT;
CREATE UNIQUE INDEX collection_photo_identity ON collection_photos(model_id,COALESCE(physical_id,''),content_hash);
CREATE TABLE collection_featured_photos (
  model_id TEXT PRIMARY KEY REFERENCES collection_models(id),
  photo_id TEXT NOT NULL REFERENCES collection_photos(id) ON DELETE CASCADE
) STRICT;
PRAGMA user_version=2;
`;
function publicPhoto(row: PhotoRow): CollectionPhoto {
  return { id: row.id, modelId: row.model_id, ...(row.physical_id ? { physicalId: row.physical_id } : {}), width: row.width, height: row.height, source: 'user-photo' };
}
const lotSelect = 'SELECT l.*, s.model_id, s.minutes FROM inventory_lots l JOIN collection_skus s ON s.id=l.sku_id';
const copySelect = "SELECT c.*, l.sku_id, s.model_id, s.minutes,json_extract(r.data,'$.title') recording_title FROM physical_copies c JOIN inventory_lots l ON l.id=c.lot_id JOIN collection_skus s ON s.id=l.sku_id LEFT JOIN legacy_recording_content r ON r.physical_id=c.physical_id";
const columns = { sealedBlank: 'sealed', openedBlank: 'opened', legacyUsed: 'legacy', unclassified: 'unknown' } as const;
const normalized = (value: string): string => value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
function validPage(page: PageRequest): boolean {
  return Number.isSafeInteger(page?.offset) && page.offset >= 0 && page.offset <= 1_000_000
    && Number.isSafeInteger(page?.limit) && page.limit >= 1 && page.limit <= 100;
}
function paged<T>(items: T[], page: PageRequest, total: number): Page<T> {
  return { items, ...page, total, hasMore: page.offset + items.length < total };
}

export function createCollectionRepository(options: { filePath: string; stagingRoot?: string; referenceArchiveRoot?: string; requireCurrentSchema?: true; startupAudit?: PreparedLocalStartupAudit; beforeCommit?: (action: string) => void }): CollectionRepository {
  let privateFactsFence: (() => void) | undefined;
  let privateSealLocalFacts:(() => void)|undefined, localFactsFatal=false;
  const checkLocalFacts = () => privateFactsFence?.();
  const failLocalFacts=()=>{localFactsFatal=true;privateSealLocalFacts?.();};
  let database: DatabaseSync | undefined;
  let startupAuditReused = false;
  let closed = false;
  let activeSnapshots = 0;
  const attemptAudit = createRecordingAttemptAudit();
  const objectCertificates = createObjectAuditCertificateManager(options.beforeCommit !== undefined);

  function startupStage<T>(stage: string, work: () => T): T {
    const started = performance.now();
    logLibraryOperation('library', 'startup.repository.' + stage, 'start');
    try {
      const value = work();
      logLibraryOperation('library', 'startup.repository.' + stage, 'complete', { elapsedMs: performance.now() - started, slowAfterMs: 100 });
      return value;
    } catch (error) {
      // 只标记固定阶段及耗时；保留原异常，不输出路径、SQL或用户资料。
      logLibraryOperation('library', 'startup.repository.' + stage, 'error', { code: 'VALIDATION_FAILED', elapsedMs: performance.now() - started, slowAfterMs: 100 });
      throw error;
    }
  }

  function open(): DatabaseSync {
    if (closed) return unavailable();
    if (database) return database;
    if (options.filePath !== ':memory:') {
      if (!path.isAbsolute(options.filePath)) return unavailable();
      const directory = path.dirname(options.filePath);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (lstatSync(directory).isSymbolicLink()) return unavailable();
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          const info = lstatSync(options.filePath + suffix);
          if (!info.isFile() || info.isSymbolicLink()) return unavailable();
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      const fd = openSync(options.filePath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try { if ((fstatSync(fd).mode & 0o777) !== 0o600) fchmodSync(fd, 0o600); } finally { closeSync(fd); }
    }
    const connection = new DatabaseSync(options.filePath, { enableForeignKeyConstraints: true, allowExtension: false });
    const db = process.env.MUSIC_BRIDGE_PERFORMANCE_TRACE === '1' ? traceDatabase(connection) : connection;
    try {
      // WAL 恢复期间，首次版本读取也可能遇到短暂锁；先设置等待，再访问数据库内容。
      db.exec('PRAGMA busy_timeout=1000');
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      // 当前版启动路径只拒迁移；仍在本连接原事务完整核验，不能沿用只读连接的证书。
      if (options.requireCurrentSchema && version !== 34) return unavailable();
      if (![0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34].includes(version)) return unavailable();
      if (version === 0 && Number(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get()?.n) !== 0) return unavailable();
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-65536;');
      if (version < 34) {
        // 重建被其他表引用的批次表：事务外暂关检查，提交前核验，退出时始终恢复。
        db.exec('PRAGMA foreign_keys=OFF');
        db.exec('BEGIN IMMEDIATE');
        try {
          // 等待写锁后重读版本，避免两个首次连接同时执行迁移。
          const currentVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version);
          if (![0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34].includes(currentVersion)) return unavailable();
          if (currentVersion === 0) db.exec(schema);
          if (currentVersion < 2) { db.exec(photoMigration); options.beforeCommit?.('migrate-photos'); }
          if (currentVersion < 3) { db.exec(physicalMusicMigration); options.beforeCommit?.('migrate-music'); }
          if (currentVersion < 4) { db.exec(physicalLinksMigration); options.beforeCommit?.('migrate-links'); }
          if (currentVersion < 5) { db.exec(masterDraftsMigration); options.beforeCommit?.('migrate-drafts'); }
          if (currentVersion < 6) { db.exec(sourceEvidenceMigration); options.beforeCommit?.('migrate-sources'); }
          if (currentVersion < 7) { db.exec(mediaPlanningMigration); options.beforeCommit?.('migrate-media-planning'); }
          if (currentVersion < 8) { db.exec(masterVersionsMigration); options.beforeCommit?.('migrate-master-versions'); }
          if (currentVersion < 9) { db.exec(preparationMigration); options.beforeCommit?.('migrate-preparation'); }
          if (currentVersion < 10) { db.exec(preparedMigration); options.beforeCommit?.('migrate-prepared'); }
          if (currentVersion < 11) { db.exec(recordingProfilesMigration); options.beforeCommit?.('migrate-recording-profiles'); }
          if (currentVersion < 12) { db.exec(executionMigration); options.beforeCommit?.('migrate-execution'); }
          if (currentVersion < 13) { db.exec(archiveMigration); options.beforeCommit?.('migrate-archive'); }
          if (currentVersion < 14) { db.exec(archiveWorkflowMigration); options.beforeCommit?.('migrate-archive-workflow'); }
          if (currentVersion < 15) { db.exec(referenceCatalogMigration); options.beforeCommit?.('migrate-reference-catalog'); }
          if (currentVersion < 16) { db.exec(spreadsheetImportMigration); options.beforeCommit?.('migrate-spreadsheet-imports'); }
          if (currentVersion < 17) { db.exec(collectionProgressMigration); options.beforeCommit?.('migrate-collection-progress'); }
          if (currentVersion < 18) { db.exec(recordingPlansMigration); options.beforeCommit?.('migrate-recording-plans'); }
          if (currentVersion < 19) { db.exec(recordingAttemptsMigration); options.beforeCommit?.('migrate-recording-attempts'); }
          if (currentVersion < 20) { migrateRecordingRecords(db); options.beforeCommit?.('migrate-recording-records'); }
          if (currentVersion < 21) { verifyRecordingRecordDatabase(db); migrateRecordingPrints(db); options.beforeCommit?.('migrate-recording-prints'); }
          if (currentVersion < 22) { db.exec(recordingWorkspaceMigration); options.beforeCommit?.('migrate-recording-workspace'); }
          if (currentVersion < 23) { migrateRecordingPrintVersions(db); options.beforeCommit?.('migrate-recording-print-versions'); }
          if (currentVersion < 24) { migrateCommercialProvenance(db); options.beforeCommit?.('migrate-commercial-provenance'); }
          if (currentVersion < 25) { migrateOutputRunBarriers(db); db.exec('PRAGMA user_version=25'); options.beforeCommit?.('migrate-output-run-barriers'); }
          if (currentVersion < 26) { db.exec(preparationZipMigration); db.exec('PRAGMA user_version=26'); options.beforeCommit?.('migrate-preparation-zips'); }
          if (currentVersion < 27) { db.exec(recordingRecordPageMigration); options.beforeCommit?.('migrate-recording-record-page'); }
          if (currentVersion < 28) { db.exec(referenceCatalogZipMigration); options.beforeCommit?.('migrate-reference-source-zips'); }
          if (currentVersion < 29) { migrateRecordingRecordPageSearch(db); options.beforeCommit?.('migrate-recording-record-page-search'); }
          if (currentVersion < 30) { db.exec(preparationZipSessionMigration); options.beforeCommit?.('migrate-preparation-zip-session'); }
          if (currentVersion < 31) { db.exec(localCatalogMigration); verifyLocalCatalogDatabase(db); options.beforeCommit?.('migrate-local-catalog'); }
          if (currentVersion < 32) { db.exec(localScanMigration); verifyLocalScanDatabase(db); options.beforeCommit?.('migrate-local-scan'); }
          if (currentVersion < 33) { db.exec(mbQueueMigration); verifyMBQueueDatabase(db); options.beforeCommit?.('migrate-mb-queue'); }
          if (currentVersion < 34) { db.exec(localArtworkMigration); verifyLocalArtworkDatabase(db); options.beforeCommit?.('migrate-local-artwork'); }
          if (db.prepare('PRAGMA foreign_key_check').get()) return unavailable();
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
        finally { db.exec('PRAGMA foreign_keys=ON'); }
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (options.requireCurrentSchema && Number(db.prepare('PRAGMA user_version').get()?.user_version) !== 34) return unavailable();
        const queryIndexesCreated = ensureLocalCatalogQueryIndexes(db);
        if (queryIndexesCreated) options.beforeCommit?.('ensure-local-catalog-query-indexes');
        startupStage('versions', () => verifyVersionDistributionDatabase(db));
        startupStage('recording-records', () => verifyRecordingRecordDatabase(db, { scopedForeignKeyCheck: true }));
        startupStage('recording-workspace', () => verifyRecordingWorkspaceDatabase(db));
        startupStage('provenance', () => verifyCommercialProvenanceDatabase(db));
        startupStage('output-barriers', () => verifyOutputRunBarrierDatabase(db));
        startupStage('preparation-zips', () => verifyPreparationZipDatabase(db));
        startupStage('recording-page-index', () => verifyRecordingRecordPageIndex(db));
        startupStage('reference-zips', () => verifyReferenceCatalogZipDatabase(db));
        startupStage('recording-page-search', () => verifyRecordingRecordPageSearch(db));
        startupStage('preparation-sessions', () => verifyPreparationZipSessionDatabase(db));
        startupStage('recording-prints', () => recoverRecordingPrints(db, { scopedForeignKeyCheck: true }));
        // 同事务未提交DDL不保证已改变物理文件戳；实际补建时必须完整重核，不能给旧候选重盖新schema点。
        startupAuditReused = runLocalLibraryStartupAudit({
          db,
          filePath: options.filePath,
          ...(!queryIndexesCreated && options.startupAudit ? { candidate: options.startupAudit } : {}),
          stage: startupStage,
        });
        startupStage('queue', () => verifyMBQueueDatabase(db, false));
        const publishScanAudit = startupStage('scan-recovery', () => recoverLocalScanJobs(db, 'cold-open'));
        const attemptCandidate = startupStage('attempt-recovery', () => recoverRecordingAttempts(db, new Date().toISOString(), options.beforeCommit ? undefined : attemptAudit, { scopedForeignKeyCheck: true }));
        options.beforeCommit?.('recover-recording-attempts');
        if(options.beforeCommit)db.exec('COMMIT');else commitLocalCatalogStartupAudit(db);
        publishScanAudit();
        if (!options.beforeCommit) attemptAudit.publish(db, attemptCandidate);
      }
      catch (error) { attemptAudit.clear(db); db.exec('ROLLBACK'); throw error; }
      database = db;
      return db;
    } catch (error) { db.close(); throw error; }
  }
  function guarded<T>(operation: (db: DatabaseSync) => T): T {
    try { if(localFactsFatal)throw new LocalFactsCommitFatal();return operation(open()); }
    catch (error) { if (error instanceof MobileServiceError) throw error; if (error instanceof MBQueueStoreError) throw error;
      if (error instanceof LocalRelocationError || error instanceof SourceWritesError || error instanceof LegacyLinksError || error instanceof LocalFactsCommitFatal || error instanceof LocalFactsFenceBusy || error instanceof CollectionError || error instanceof RecordingPlanError || error instanceof AttemptError || error instanceof RecordingRecordError || error instanceof RecordingPrintError) throw error; return unavailable(); }
  }
  function exportReadonlyModels(maxModels: number, modelsGuard: typeof isDatasetCollectionModels): readonly CollectionModel[] {
    return guarded(db => {
      // 同步读事务覆盖型号、库存和全部水合批次；不拼接公开分页，也不持有写锁。
      db.exec('BEGIN');
      try {
        const rows = many<ModelRow>(db, 'SELECT id,descriptor,policy,minimum_sealed,revision FROM collection_models ORDER BY rowid DESC LIMIT ?', maxModels + 1);
        if (rows.length > maxModels) return unavailable();
        const models = listedModels(db, rows);
        if (!modelsGuard(models)) return unavailable();
        db.exec('COMMIT');
        return models;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    });
  }
  function one<T>(db: DatabaseSync, sql: string, ...values: SQLInputValue[]): T | undefined {
    return db.prepare(sql).get(...values) as unknown as T | undefined;
  }
  function many<T>(db: DatabaseSync, sql: string, ...values: SQLInputValue[]): T[] {
    return db.prepare(sql).all(...values) as unknown as T[];
  }
  const count = (db: DatabaseSync, sql: string, ...values: SQLInputValue[]): number => Number(db.prepare(sql).get(...values)?.n ?? 0);

  function counts(db: DatabaseSync, modelId: string): CollectionCounts {
    const pools = db.prepare(`SELECT ${sumProjection(poolCountExpressions)} FROM ${poolCountFrom} WHERE s.model_id=?`).get(modelId)!;
    const copies = db.prepare(`SELECT COUNT(*) AS n, ${sumProjection(copyCountExpressions)} FROM ${copyCountFrom} WHERE s.model_id=?`).get(modelId)!;
    return {
      total: Number(pools.sealed) + Number(pools.opened) + Number(pools.legacy) + Number(pools.unknown) + Number(copies.n),
      sealedBlank: Number(pools.sealed) + Number(copies.sealed), openedBlank: Number(pools.opened) + Number(copies.opened),
      legacyUsed: Number(pools.legacy), unknown: Number(pools.unknown) + Number(copies.unknown),
      recorded: Number(copies.recorded), reserved: Number(copies.reserved), unavailable: Number(copies.unavailable),
    };
  }
  function model(db: DatabaseSync, id: string): CollectionModel {
    const row = one<ModelRow>(db, 'SELECT * FROM collection_models WHERE id=?', id);
    if (!row) return conflict('型号不存在，请刷新收藏。');
    const featured = one<PhotoRow>(db, 'SELECT p.id,p.model_id,p.physical_id,p.width,p.height FROM collection_photos p LEFT JOIN collection_featured_photos f ON f.model_id=p.model_id WHERE p.model_id=? ORDER BY (f.photo_id=p.id) DESC,p.rowid LIMIT 1', id);
    const result = { ...JSON.parse(row.descriptor) as CollectionDescriptor, id: row.id,
      collectorPolicy: row.policy, minimumSealedReserve: row.minimum_sealed, revision: row.revision,
      lengths: many<{ minutes: number }>(db, 'SELECT minutes FROM collection_skus WHERE model_id=? ORDER BY minutes', id).map(s => s.minutes || null),
      counts: counts(db, id), photoCount: count(db, 'SELECT COUNT(*) AS n FROM collection_photos WHERE model_id=?', id),
      ...(featured ? { featuredPhoto: publicPhoto(featured) } : {}) };
    if (!isCollectionModel(result)) return unavailable();
    return result;
  }
  function listedModels(db: DatabaseSync, rows: ModelRow[]): CollectionModel[] {
    const ids = [...new Set(rows.map(row => row.id))];
    const lengths = new Map<string, (number | null)[]>();
    const pools = new Map<string, { sealed: number; opened: number; legacy: number; unknown: number }>();
    const copies = new Map<string, { n: number; sealed: number; opened: number; unknown: number; recorded: number; reserved: number; unavailable: number }>();
    const photos = new Map<string, { count: number; featured: PhotoRow }>();
    // 批量水合列表页或封闭只读快照；每条语句最多50个绑定参数，不持久缓存或改变连接所有权。
    for (let offset = 0; offset < ids.length; offset += 50) {
      const chunk = ids.slice(offset, offset + 50);
      const bindings = chunk.map(() => '?').join(',');
      for (const sku of many<{ model_id: string; minutes: number }>(db, `SELECT model_id,minutes FROM collection_skus WHERE model_id IN (${bindings}) ORDER BY model_id,minutes`, ...chunk)) {
        const values = lengths.get(sku.model_id) ?? [];
        values.push(sku.minutes || null); lengths.set(sku.model_id, values);
      }
      // 池与实体分别聚合，避免多批次和多副本的联接放大；所有实体仍计入持有总数。
      for (const pool of many<{ model_id: string; sealed: number; opened: number; legacy: number; unknown: number }>(db,
        `SELECT s.model_id,${sumProjection(poolCountExpressions)} FROM ${poolCountFrom} WHERE s.model_id IN (${bindings}) GROUP BY s.model_id`, ...chunk)) pools.set(pool.model_id, pool);
      for (const copy of many<{ model_id: string; n: number; sealed: number; opened: number; unknown: number; recorded: number; reserved: number; unavailable: number }>(db,
        `SELECT s.model_id,COUNT(*) AS n,${sumProjection(copyCountExpressions)} FROM ${copyCountFrom} WHERE s.model_id IN (${bindings}) GROUP BY s.model_id`, ...chunk)) copies.set(copy.model_id, copy);
      // 照片每型号有24张上限，只取元数据；首条保留原featured优先与最早rowid回退。
      for (const photo of many<PhotoRow>(db,
        `SELECT p.id,p.model_id,p.physical_id,p.width,p.height FROM collection_photos p LEFT JOIN collection_featured_photos f ON f.model_id=p.model_id WHERE p.model_id IN (${bindings}) ORDER BY p.model_id,(f.photo_id=p.id) DESC,p.rowid`, ...chunk)) {
        const prior = photos.get(photo.model_id);
        if (prior) prior.count++;
        else photos.set(photo.model_id, { count: 1, featured: photo });
      }
    }
    // 批查询内部顺序不充作列表顺序；严格恢复查询的rowid倒序，逐型号校验完整DTO。
    return rows.map(row => {
      const pool = pools.get(row.id) ?? { sealed: 0, opened: 0, legacy: 0, unknown: 0 };
      const copy = copies.get(row.id) ?? { n: 0, sealed: 0, opened: 0, unknown: 0, recorded: 0, reserved: 0, unavailable: 0 };
      const photo = photos.get(row.id);
      const result = { ...JSON.parse(row.descriptor) as CollectionDescriptor, id: row.id,
        collectorPolicy: row.policy, minimumSealedReserve: row.minimum_sealed, revision: row.revision,
        lengths: lengths.get(row.id) ?? [],
        counts: {
          total: Number(pool.sealed) + Number(pool.opened) + Number(pool.legacy) + Number(pool.unknown) + Number(copy.n),
          sealedBlank: Number(pool.sealed) + Number(copy.sealed), openedBlank: Number(pool.opened) + Number(copy.opened),
          legacyUsed: Number(pool.legacy), unknown: Number(pool.unknown) + Number(copy.unknown),
          recorded: Number(copy.recorded), reserved: Number(copy.reserved), unavailable: Number(copy.unavailable),
        }, photoCount: photo?.count ?? 0,
        ...(photo ? { featuredPhoto: publicPhoto(photo.featured) } : {}) };
      if (!isCollectionModel(result)) return unavailable();
      return result;
    });
  }
  function ensureConsumable(db: DatabaseSync, modelId: string, sealed: boolean): void {
    const m = model(db, modelId);
    if (m.collectorPolicy === 'collector') conflict('该型号设为收藏保护，请先明确修改保护策略。');
    if (sealed && (m.collectorPolicy === 'preserve-sealed' || m.counts.sealedBlank <= m.minimumSealedReserve)) conflict('该操作触及封存保护或最低保留数量。');
  }
  function reservationOwner(db: DatabaseSync, row: CopyRow): CollectionReservationOwner {
    const owner = one<{ reservation_plan_id: string; reservation_data: string; plan_id: string | null; draft_id: string | null; plan_data: string | null }>(db,
      'SELECT r.plan_id AS reservation_plan_id,r.data AS reservation_data,p.id AS plan_id,p.draft_id,p.data AS plan_data FROM media_reservations r LEFT JOIN media_plans p ON p.id=r.plan_id WHERE r.physical_id=?', row.physical_id);
    if (!owner) return { kind: 'inventory' };
    try {
      const reservation = JSON.parse(owner.reservation_data) as Record<string, unknown>;
      const plan = JSON.parse(owner.plan_data ?? 'null') as Record<string, unknown> | null;
      if (isCollectionId(owner.reservation_plan_id) && owner.plan_id === owner.reservation_plan_id && isCollectionId(owner.draft_id)
        && reservation.physicalId === row.physical_id && reservation.modelId === row.model_id && reservation.skuId === row.sku_id && reservation.packaging === row.packaging
        && plan?.id === owner.plan_id && plan.draftId === owner.draft_id) {
        return { kind: 'recording-plan', draftId: owner.draft_id, planId: owner.plan_id };
      }
    } catch { /* 归属证据异常时不提供任何可取消的猜测。 */ }
    return { kind: 'unknown' };
  }
  function publicCopy(db: DatabaseSync, row: CopyRow): CollectionCopy {
    return { physicalId: row.physical_id, lotId: row.lot_id, skuId: row.sku_id, lengthMinutes: row.minutes || null,
      packaging: row.packaging, usage: row.usage, available: row.available === 1, origin: row.origin, revision: row.revision,
      ...(row.usage === 'reserved' ? { reservationOwner: reservationOwner(db, row) } : {}),
      ...(getRecordingCopyProjection(db, row.physical_id) ?? (row.usage === 'recorded' && row.recording_title ? { recordingTitle: row.recording_title } : {})) };
  }
  function transaction<T extends { commandId: string }>(action: string, request: T, valid: boolean,
    operation: (db: DatabaseSync) => { result: CollectionMutationResult; evidence: unknown }): CollectionMutationResult {
    if (!valid) return conflict('库存请求无效，请检查输入。');
    const fingerprint = createHash('sha256').update(canonical({ action, request })).digest('hex');
    return guarded(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const prior = one<{ fingerprint: string; result: string }>(db, 'SELECT fingerprint,result FROM inventory_ledger WHERE command_id=?', request.commandId);
        if (prior) {
          if (prior.fingerprint !== fingerprint) return conflict('同一操作编号不能用于不同内容，请刷新后重新操作。');
          const result: unknown = JSON.parse(prior.result);
          if (!isCollectionMutationResult(result)) return unavailable();
          db.exec('COMMIT'); return result;
        }
        const { result, evidence } = operation(db);
        if (!isCollectionMutationResult(result)) return unavailable();
        // 写入余额、永久编号与幂等结果处于同一事务；不在提交后自动重试不同操作。
        db.prepare('INSERT INTO inventory_ledger VALUES (?,?,?,?,?,?)').run(request.commandId, fingerprint, action, JSON.stringify(result), JSON.stringify(evidence), new Date().toISOString());
        options.beforeCommit?.(action);
        db.exec('COMMIT'); return result;
      } catch (error) { try { db.exec('ROLLBACK'); } catch { /* 保留原故障；下次由 SQLite 恢复。 */ } throw error; }
    });
  }

  const mediaStockSql = `WITH pools AS (
    SELECT sku_id,SUM(opened) opened,SUM(sealed) sealed FROM inventory_lots GROUP BY sku_id
  ), copies AS (
    SELECT l.sku_id,SUM(c.packaging='opened') opened,SUM(c.packaging='sealed') sealed
    FROM physical_copies c JOIN inventory_lots l ON l.id=c.lot_id
    WHERE c.available=1 AND c.usage IN ('blank','erased') AND NOT EXISTS(SELECT 1 FROM recording_record_current rc WHERE rc.physical_id=c.physical_id) AND c.packaging IN ('opened','sealed') GROUP BY l.sku_id
  ), balances AS (
    SELECT s.id sku_id,s.model_id,s.minutes,COALESCE(p.opened,0)+COALESCE(c.opened,0) opened,COALESCE(p.sealed,0)+COALESCE(c.sealed,0) sealed
    FROM collection_skus s LEFT JOIN pools p ON p.sku_id=s.id LEFT JOIN copies c ON c.sku_id=s.id
  ), candidates AS (
    SELECT sku_id,model_id,minutes,'opened' packaging,opened amount FROM balances WHERE opened>0
    UNION ALL SELECT sku_id,model_id,minutes,'sealed' packaging,sealed amount FROM balances WHERE sealed>0
  ) SELECT candidates.*,m.policy,json_extract(m.descriptor,'$.format') format FROM candidates JOIN collection_models m ON m.id=candidates.model_id`;
  interface StockRow { sku_id: string; model_id: string; minutes: number; packaging: 'opened' | 'sealed'; amount: number }
  function stockCandidate(db: DatabaseSync, row: StockRow): MediaStockCandidate { return { skuId: row.sku_id, model: model(db, row.model_id), lengthMinutes: row.minutes || null, packaging: row.packaging, availableCount: Number(row.amount) }; }
  function mediaStock(db: DatabaseSync, page: PageRequest, format: 'cassette' | 'dat'): Page<MediaStockCandidate> {
    if (!validPage(page) || !['cassette','dat'].includes(format)) return conflict('库存候选查询无效。');
    const sql = `SELECT * FROM (${mediaStockSql}) WHERE format=?`;
    const total = count(db, `SELECT COUNT(*) n FROM (${sql})`, format);
    const rows = many<StockRow>(db, `${sql} ORDER BY (policy='collector' OR (policy='preserve-sealed' AND packaging='sealed')),packaging='opened' DESC,minutes=0,minutes,model_id,sku_id LIMIT ? OFFSET ?`, format, page.limit, page.offset);
    return paged(rows.map(row => stockCandidate(db, row)), page, total);
  }
  function mediaStockOne(db: DatabaseSync, skuId: string, packaging: 'opened' | 'sealed'): MediaStockCandidate | undefined {
    const row = one<StockRow>(db, `SELECT * FROM (${mediaStockSql}) WHERE sku_id=? AND packaging=?`, skuId, packaging);
    return row ? stockCandidate(db, row) : undefined;
  }
  function reservedMediaStock(db: DatabaseSync, reservation: MediaReservation): MediaStockCandidate | undefined {
    const copy = one<CopyRow>(db, `${copySelect} WHERE c.physical_id=?`, reservation.physicalId);
    if (!copy || copy.usage !== 'reserved' || !copy.available || copy.sku_id !== reservation.skuId || copy.packaging !== reservation.packaging) return undefined;
    const current = model(db, copy.model_id);
    // 复核已有预留时把它计回可用基数，不能把最低保留线重复扣减一遍。
    const adjusted = copy.packaging === 'sealed' ? { ...current, counts: { ...current.counts, sealedBlank: current.counts.sealedBlank + 1 } } : current;
    return { skuId: copy.sku_id, model: adjusted, lengthMinutes: copy.minutes || null, packaging: reservation.packaging, availableCount: 1 };
  }
  function mediaStockLedger(db: DatabaseSync, action: string, request: ReserveMediaRequest | ReleaseMediaRequest, result: CollectionMutationResult, evidence: unknown): void {
    const fingerprint = createHash('sha256').update(canonical({ action, request })).digest('hex');
    db.prepare('INSERT INTO inventory_ledger VALUES (?,?,?,?,?,?)').run(request.commandId, fingerprint, action, JSON.stringify(result), JSON.stringify(evidence), new Date().toISOString());
  }
  function reserveMediaStock(db: DatabaseSync, request: ReserveMediaRequest): MediaReservation {
    const sku = one<{ id: string; model_id: string }>(db, 'SELECT id,model_id FROM collection_skus WHERE id=?', request.skuId);
    if (!sku) return conflict('库存时长规格不存在。');
    let copy = request.physicalId
      ? one<CopyRow>(db, `${copySelect} WHERE c.physical_id=?`, request.physicalId)
      : one<CopyRow>(db, `${copySelect} WHERE l.sku_id=? AND c.available=1 AND c.usage IN ('blank','erased') AND NOT EXISTS(SELECT 1 FROM recording_record_current rc WHERE rc.physical_id=c.physical_id) AND c.packaging=? ORDER BY c.physical_id LIMIT 1`, request.skuId, request.packaging);
    if (request.physicalId && (!copy || copy.revision !== request.expectedPhysicalRevision || copy.sku_id !== request.skuId || copy.packaging !== request.packaging || copy.available !== 1 || !['blank','erased'].includes(copy.usage) || db.prepare('SELECT 1 FROM recording_record_current WHERE physical_id=?').get(request.physicalId))) return conflict('指定磁带已改变或不可预留，请刷新后重新选择。');
    ensureConsumable(db, sku.model_id, request.packaging === 'sealed');
    let poolEvidence: unknown;
    if (!copy && !request.physicalId) {
      const column = request.packaging === 'opened' ? 'opened' : 'sealed';
      const lot = one<{ id: string }>(db, `SELECT id FROM inventory_lots WHERE sku_id=? AND ${column}>0 ORDER BY rowid LIMIT 1`, request.skuId);
      if (!lot) return conflict('这类空白磁带已无可用数量。');
      const materialized = materializeInTransaction(db, { commandId: request.commandId, lotId: lot.id, bucket: request.packaging === 'opened' ? 'openedBlank' : 'sealedBlank', action: 'identify' });
      poolEvidence = materialized.evidence;
      copy = one<CopyRow>(db, `${copySelect} WHERE c.physical_id=?`, materialized.result.physicalId);
    }
    if (!copy || !['blank','erased'].includes(copy.usage)) return conflict('副本已被其他操作占用。');
    const before = publicCopy(db, copy);
    const changed = db.prepare("UPDATE physical_copies SET usage='reserved',reserved_from=usage,revision=revision+1 WHERE physical_id=? AND revision=? AND available=1 AND usage IN ('blank','erased')").run(copy.physical_id, copy.revision);
    if (changed.changes !== 1) return conflict('副本已被其他操作占用。');
    const reservation: MediaReservation = { physicalId: copy.physical_id, modelId: sku.model_id, skuId: sku.id, packaging: request.packaging };
    mediaStockLedger(db, 'recording-reserve', request, { modelId: sku.model_id, lotId: copy.lot_id, physicalId: copy.physical_id }, { planId: request.planId, before, reservation, ...(poolEvidence ? { poolEvidence } : {}) });
    return reservation;
  }
  function releaseMediaStock(db: DatabaseSync, request: ReleaseMediaRequest, reservation: MediaReservation): void {
    assertRecordingAttemptCopyReleasable(db, reservation.physicalId, conflict);
    const copy = one<CopyRow>(db, `${copySelect} WHERE c.physical_id=?`, reservation.physicalId);
    if (!copy || copy.usage !== 'reserved' || !['blank','erased'].includes(copy.reserved_from ?? '')) return conflict('预留副本状态不一致，请停止并检查库存。');
    db.prepare('UPDATE physical_copies SET usage=reserved_from,reserved_from=NULL,revision=revision+1 WHERE physical_id=?').run(copy.physical_id);
    mediaStockLedger(db, 'recording-release', request, { modelId: copy.model_id, lotId: copy.lot_id, physicalId: copy.physical_id }, { planId: request.planId, before: publicCopy(db, copy), restoredUsage: copy.reserved_from });
  }
  function materializeInTransaction(db: DatabaseSync, request: CollectionMaterializeRequest) {
    const lot = one<LotRow>(db, `${lotSelect} WHERE l.id=?`, request.lotId);
    if (!lot || lot[columns[request.bucket]] < 1) return conflict('库存不足，请刷新后重试。');
    if (request.action === 'open') ensureConsumable(db, lot.model_id, true);
    const descriptor = model(db, lot.model_id);
    const sequence = one<{ next_value: number }>(db, 'SELECT next_value FROM physical_sequences WHERE format=?', descriptor.format)!.next_value;
    if (sequence > 999_999_999) return conflict('实体编号已达当前上限。');
    const physicalId = `MB-${descriptor.format === 'cassette' ? 'C' : 'D'}-${String(sequence).padStart(5, '0')}`;
    db.prepare('UPDATE physical_sequences SET next_value=next_value+1 WHERE format=?').run(descriptor.format);
    const column = columns[request.bucket];
    db.prepare(`UPDATE inventory_lots SET ${column}=${column}-1 WHERE id=?`).run(request.lotId);
    const packaging = request.bucket === 'unclassified' ? 'unknown' : request.bucket === 'sealedBlank' && request.action !== 'open' ? 'sealed' : 'opened';
    const usage = request.bucket === 'legacyUsed' ? 'recorded' : request.bucket === 'unclassified' ? 'unknown' : 'blank';
    const origin = request.bucket === 'legacyUsed' ? 'legacy-registration' : request.bucket === 'unclassified' ? 'unclassified' : 'blank-pool';
    db.prepare('INSERT INTO physical_copies(physical_id,lot_id,packaging,usage,available,origin) VALUES (?,?,?,?,1,?)').run(physicalId, request.lotId, packaging, usage, origin);
    return { result: { modelId: lot.model_id, lotId: lot.id, physicalId }, evidence: { kind: 'POOL_TO_COPY', bucket: request.bucket, before: lot[column], after: lot[column] - 1, packaging, usage, origin } };
  }
  function receiveInTransaction(db: DatabaseSync, request: CollectionReceiveRequest, privateIdentity?: string): { result: CollectionMutationResult; evidence: unknown } {
        const descriptor = { ...request.model, brand: normalized(request.model.brand), name: normalized(request.model.name), edition: normalized(request.model.edition) };
        const { identification: _identification, ...identity } = descriptor;
        const identityKey = privateIdentity ?? createHash('sha256').update(canonical({ ...identity, brand: identity.brand.toLocaleLowerCase('en-US'), name: identity.name.toLocaleLowerCase('en-US'), edition: identity.edition.toLocaleLowerCase('en-US') })).digest('hex');
        let modelId = one<{ id: string }>(db, 'SELECT id FROM collection_models WHERE identity_key=?', identityKey)?.id;
        if (!modelId) {
          if (count(db, 'SELECT COUNT(*) AS n FROM collection_models') >= 10_000) return conflict('型号数量已达当前上限。');
          modelId = randomUUID(); db.prepare('INSERT INTO collection_models(id,identity_key,descriptor) VALUES (?,?,?)').run(modelId, identityKey, JSON.stringify(descriptor));
        }
        const amount = Object.values(request.quantities).reduce((sum, n) => sum + n, 0);
        if (counts(db, modelId).total + amount > 1_000_000) return conflict('该型号库存已达当前上限。');
        let skuId = one<{ id: string }>(db, 'SELECT id FROM collection_skus WHERE model_id=? AND minutes=?', modelId, request.lengthMinutes ?? 0)?.id;
        if (!skuId) {
          if (count(db, 'SELECT COUNT(*) AS n FROM collection_skus WHERE model_id=?', modelId) >= 100) return conflict('该型号时长种类已达当前上限。');
          skuId = randomUUID(); db.prepare('INSERT INTO collection_skus VALUES (?,?,?)').run(skuId, modelId, request.lengthMinutes ?? 0);
        }
        const lotId = randomUUID(), q = request.quantities;
        db.prepare('INSERT INTO inventory_lots(id,sku_id,acquired,sealed,opened,legacy,unknown) VALUES (?,?,?,?,?,?,?)').run(lotId, skuId, amount, q.sealedBlank, q.openedBlank, q.legacyUsed, q.unclassified);
        return { result: { modelId, lotId }, evidence: { kind: 'RECEIVE', quantityAcquired: amount, quantities: q } };
  }

  const music = createPhysicalMusicRepository({ read: guarded, conflict, unavailable, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) });
  const sources = createSourceStore({ read: guarded, conflict, beforeLocalFactsCommit: checkLocalFacts, onLocalFactsFatal:failLocalFacts, captureRemountOriginWrite: captureScanOriginSourceRemountWrite, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) });
  const links = createPhysicalLinksRepository({ read: guarded, conflict, unavailable, music, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) });
  const media = createMediaPlanningStore({ read: guarded, conflict, unavailable, stock: mediaStock, stockOne: mediaStockOne, reservationStock: reservedMediaStock, reserve: reserveMediaStock, release: releaseMediaStock, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) });
  const localCatalog = createLocalCatalogStore({ read: guarded, sources, conflict, beforeLocalFactsCommit: checkLocalFacts, onLocalFactsFatal:failLocalFacts, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) });
  const albumDisplayCache = createLocalAlbumDisplayCache({ filePath: options.filePath === ':memory:' ? ':memory:' : options.filePath + '.album-display-cache.sqlite' });
  const albumArtworkResources = createLocalAlbumArtworkResourceStore({ filePath: options.filePath === ':memory:' ? ':memory:' : options.filePath + '.album-artwork-resources.sqlite' });
  const albumArtworkQueue = createLocalAlbumArtworkQueue({ filePath: options.filePath === ':memory:' ? ':memory:' : options.filePath + '.album-artwork-queue.sqlite' });
  const albumArtworkObservations = createLocalAlbumArtworkObservationStore({ filePath: options.filePath === ':memory:' ? ':memory:' : options.filePath + '.album-artwork-observations.sqlite' });
  return {
    privateLocalAlbumDisplayCache: albumDisplayCache,
    privateLocalAlbumArtworkResources: albumArtworkResources,
    privateLocalAlbumArtworkQueue: albumArtworkQueue,
    privateLocalAlbumArtworkObservations: albumArtworkObservations,
    privateInstallLocalFactsFence(check,seal) { if (privateFactsFence) throw new Error('本地来源提交接点不能重复安装。'); privateFactsFence = check; privateSealLocalFacts=seal; },
    localCatalog,
    localArtwork: createLocalArtworkStore({ read: guarded, catalog: localCatalog, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    mbQueue: createMBQueueStore({ read: guarded, onFatal: failLocalFacts, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    localScan: createLocalScanStore({ read: guarded, catalog: localCatalog, sources, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    recordingPrints: createRecordingPrintStore({ read: guarded, objectCertificates, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    recordingRecords: createRecordingRecordStore({ read: guarded, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    recordingAttempts: createRecordingAttemptStore({ read: guarded, attemptAudit, objectCertificates, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    recordingPlans: createRecordingPlanStore({ read: guarded, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    collectionProgress: createCollectionProgressStore({ read: guarded, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    spreadsheetImports: createSpreadsheetImportStore({ read: guarded, conflict, receive: receiveInTransaction, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    catalog: createReferenceCatalogStore({ read: guarded, model, conflict,
      ...(options.filePath !== ':memory:' || options.stagingRoot ? { stagingRoot: options.stagingRoot ?? path.join(path.dirname(options.filePath), 'reference-source-zip-staging') } : {}),
      ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    music, links,
    archive: createArchiveStore({ read: guarded, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    execution: createExecutionStore({ read: guarded, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    recordingProfiles: createRecordingProfilesStore({ read: guarded, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    prepared: createPreparedStore({ read: guarded, conflict, onCommitFatal: failLocalFacts, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    preparations: createPreparationStore({ read: guarded, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    preparationZips: createPreparationZipStore({ read: guarded, conflict, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    versions: createMasterVersionsStore({ read: guarded, conflict, media, onCommitFatal: failLocalFacts, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    media,
    sources,
    sourceProtection: createSourceProtectionStore({ read: guarded }),
    privateMobileCatalogAccess: read => guarded(read),
    privateMobileDataDirectory: () => options.filePath !== ':memory:' ? path.dirname(options.filePath) : options.stagingRoot ?? null,
    /** 档案属于应用管理资料目录，恢复库切换不能改变图片和原文的受限读取根。 */
    privateReferenceArchiveDirectory: () => options.referenceArchiveRoot ?? (options.filePath !== ':memory:' ? path.join(path.dirname(options.filePath), 'reference-archives') : options.stagingRoot ? path.join(options.stagingRoot, 'reference-archives') : null),
    privateSourceWritesDirectory(){return options.filePath!==':memory:'?path.join(path.dirname(options.filePath),'source-writes'):options.stagingRoot?path.join(options.stagingRoot,'source-writes'):null;},
    drafts: createMasterDraftsRepository({ read: guarded, conflict, unavailable, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    workspace: createRecordingWorkspaceStore({ read: guarded, conflict, unavailable, ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}) }),
    readonlySnapshotStamp() {
      // 两个计数只来自同一作者连接；读取不产生写入，也不与其他连接的序号比较。
      return guarded(db => {
        const dataVersion = Number(db.prepare('PRAGMA data_version').get()?.data_version);
        const totalChanges = Number(db.prepare('SELECT total_changes() AS n').get()?.n);
        if (!Number.isSafeInteger(dataVersion) || dataVersion < 0 || !Number.isSafeInteger(totalChanges) || totalChanges < 0) return unavailable();
        return { dataVersion, totalChanges };
      });
    },
    exportReadonlyModels() {
      return exportReadonlyModels(MAX_DATASET_COLLECTION_MODELS, isDatasetCollectionModels);
    },
    exportLargeReadonlyModels() {
      return exportReadonlyModels(MAX_DATASET_LARGE_COLLECTION_MODELS, isDatasetLargeCollectionModels);
    },
    list(page, filter = {}) {
      if (!validPage(page) || !isCollectionFilter(filter)) return conflict('库存请求无效，请检查分页和筛选。');
      const conditions: string[] = [], values: SQLInputValue[] = [];
      if (filter.query?.trim()) {
        conditions.push("instr(lower(json_extract(descriptor,'$.brand') || ' ' || json_extract(descriptor,'$.name') || ' ' || json_extract(descriptor,'$.edition')), ?) > 0");
        values.push(normalized(filter.query).toLowerCase());
      }
      if (filter.brand?.trim()) { conditions.push("lower(json_extract(descriptor,'$.brand'))=?"); values.push(normalized(filter.brand).toLowerCase()); }
      if (filter.decade === 'unknown') conditions.push("json_extract(descriptor,'$.year') IS NULL");
      else if (filter.decade !== undefined) { conditions.push("json_extract(descriptor,'$.year') BETWEEN ? AND ?"); values.push(filter.decade, filter.decade + 9); }
      if (filter.stockState === 'identified') conditions.push("json_extract(descriptor,'$.identification')='verified'");
      else if (filter.stockState === 'needs-review') conditions.push(`(json_extract(descriptor,'$.identification')<>'verified' OR ${stockCountPredicate(['unknown'], ['unknown'])})`);
      else if (filter.stockState === 'blank') conditions.push(stockCountPredicate(['sealed', 'opened'], ['sealed', 'opened']));
      else if (filter.stockState === 'recorded') conditions.push(stockCountPredicate(['legacy'], ['recorded']));
      const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
      return guarded(db => paged(listedModels(db, many<ModelRow>(db, `SELECT id,descriptor,policy,minimum_sealed,revision FROM collection_models${where} ORDER BY rowid DESC LIMIT ? OFFSET ?`, ...values, page.limit, page.offset)), page, count(db, `SELECT COUNT(*) AS n FROM collection_models${where}`, ...values)));
    },
    detail(modelId, page) {
      if (!isCollectionId(modelId) || !validPage(page)) return conflict('库存请求无效，请检查型号和分页。');
      return guarded(db => {
        const lots = many<LotRow>(db, `${lotSelect} WHERE s.model_id=? ORDER BY l.rowid DESC LIMIT ? OFFSET ?`, modelId, page.limit, page.offset);
        const copies = many<CopyRow>(db, `${copySelect} WHERE s.model_id=? ORDER BY c.rowid DESC LIMIT ? OFFSET ?`, modelId, page.limit, page.offset);
        const detail: CollectionDetail = { model: model(db, modelId),
          photos: many<PhotoRow>(db, 'SELECT id,model_id,physical_id,width,height FROM collection_photos WHERE model_id=? ORDER BY rowid', modelId).map(publicPhoto),
          lots: paged(lots.map((r): CollectionLot => ({ id: r.id, skuId: r.sku_id, lengthMinutes: r.minutes || null, quantityAcquired: r.acquired, quantityAdjustment: r.quantity_adjustment,
            quantities: { sealedBlank: r.sealed, openedBlank: r.opened, legacyUsed: r.legacy, unclassified: r.unknown } })), page,
          count(db, 'SELECT COUNT(*) AS n FROM inventory_lots l JOIN collection_skus s ON s.id=l.sku_id WHERE s.model_id=?', modelId)),
          copies: paged(copies.map(row => publicCopy(db, row)), page, count(db, 'SELECT COUNT(*) AS n FROM physical_copies c JOIN inventory_lots l ON l.id=c.lot_id JOIN collection_skus s ON s.id=l.sku_id WHERE s.model_id=?', modelId)),
        };
        if (!isCollectionDetail(detail)) return unavailable();
        return detail;
      });
    },
    copy(physicalId) {
      if (!isPhysicalId(physicalId)) return conflict('实体副本编号无效。');
      return guarded(db => {
        db.exec('BEGIN');
        try {
          const row = one<CopyRow>(db, `${copySelect} WHERE c.physical_id=?`, physicalId);
          if (!row) return conflict('实体副本不存在，请刷新收藏。');
          const copyIndex = count(db, 'SELECT COUNT(*) AS n FROM physical_copies c JOIN inventory_lots l ON l.id=c.lot_id JOIN collection_skus s ON s.id=l.sku_id WHERE s.model_id=? AND c.rowid>(SELECT rowid FROM physical_copies WHERE physical_id=?)', row.model_id, physicalId);
          const result: CollectionCopyDetail = { modelId: row.model_id, copy: publicCopy(db, row), copyIndex };
          if (!isCollectionCopyDetail(result) || result.copy.physicalId !== physicalId) return unavailable();
          db.exec('COMMIT');
          return result;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      });
    },
    receive(request) { return transaction('receive', request, isCollectionReceiveRequest(request), db => receiveInTransaction(db, request)); },
    materialize(request) { return transaction('materialize', request, isCollectionMaterializeRequest(request), db => materializeInTransaction(db, request)); },
    updateCopy(request) {
      return transaction('update-copy', request, isCollectionUpdateCopyRequest(request), db => {
        const copy = one<CopyRow>(db, `${copySelect} WHERE c.physical_id=?`, request.physicalId);
        if (!copy || copy.revision !== request.expectedRevision) return conflict('副本已改变，请刷新后重试。');
        let usage = copy.usage, available = copy.available, reservedFrom = copy.reserved_from;
        if (request.action === 'reserve') {
          if (!available || !['blank', 'erased'].includes(usage) || copy.packaging === 'unknown') return conflict('仅可预留状态已确认且可用的空白副本。');
          ensureConsumable(db, copy.model_id, copy.packaging === 'sealed');
          reservedFrom = usage; usage = 'reserved';
        } else if (request.action === 'cancel-reservation') {
          assertRecordingAttemptCopyReleasable(db, request.physicalId, conflict);
          if (reservationOwner(db, copy).kind !== 'inventory') return conflict('这盘磁带属于录音规划或归属未确认，请从该规划核对并取消预留。');
          if (usage !== 'reserved' || !['blank', 'erased'].includes(reservedFrom ?? '')) return conflict('该副本没有可取消的预留。');
          usage = reservedFrom as 'blank' | 'erased'; reservedFrom = null;
        } else available = request.action === 'mark-available' ? 1 : 0;
        db.prepare('UPDATE physical_copies SET usage=?,available=?,reserved_from=?,revision=revision+1 WHERE physical_id=?').run(usage, available, reservedFrom, request.physicalId);
        return { result: { modelId: copy.model_id, lotId: copy.lot_id, physicalId: copy.physical_id }, evidence: { kind: request.action, before: publicCopy(db, copy), after: { usage, available: available === 1, revision: copy.revision + 1 } } };
      });
    },
    setPolicy(request) {
      return transaction('set-policy', request, isCollectionPolicyRequest(request), db => {
        const prior = model(db, request.modelId);
        if (prior.revision !== request.expectedRevision) return conflict('型号已改变，请刷新后重试。');
        db.prepare('UPDATE collection_models SET policy=?,minimum_sealed=?,revision=revision+1 WHERE id=?').run(request.collectorPolicy, request.minimumSealedReserve, request.modelId);
        return { result: { modelId: request.modelId }, evidence: { kind: 'POLICY_CHANGED', before: { policy: prior.collectorPolicy, minimumSealedReserve: prior.minimumSealedReserve }, after: { policy: request.collectorPolicy, minimumSealedReserve: request.minimumSealedReserve } } };
      });
    },
    addPhoto(request) {
      return transaction('add-photo', request, isCollectionAddPhotoRequest(request), db => {
        model(db, request.modelId);
        if (request.physicalId) {
          const copy = one<CopyRow>(db, `${copySelect} WHERE c.physical_id=?`, request.physicalId);
          if (!copy || copy.model_id !== request.modelId) return conflict('该单盘不属于此型号。');
        }
        const content = Buffer.from(request.image.dataUrl.slice(23), 'base64');
        if (content.length > MAX_COLLECTION_PHOTO_BYTES || content.toString('base64') !== request.image.dataUrl.slice(23) || content.at(-2) !== 0xff || content.at(-1) !== 0xd9) return conflict('照片内容无效。');
        const hash = createHash('sha256').update(content).digest('hex');
        const duplicate = one<{ id: string }>(db, "SELECT id FROM collection_photos WHERE model_id=? AND COALESCE(physical_id,'')=? AND content_hash=?", request.modelId, request.physicalId ?? '', hash);
        if (duplicate) return { result: { modelId: request.modelId, photoId: duplicate.id }, evidence: { kind: 'PHOTO_DUPLICATE', hash } };
        if (count(db, 'SELECT COUNT(*) AS n FROM collection_photos WHERE model_id=?', request.modelId) >= MAX_COLLECTION_PHOTOS_PER_MODEL) return conflict('每个型号最多保存 24 张照片，请先移除不需要的照片。');
        const photoId = randomUUID();
        db.prepare('INSERT INTO collection_photos VALUES (?,?,?,?,?,?,?)').run(photoId, request.modelId, request.physicalId ?? null, content, hash, request.image.width, request.image.height);
        db.prepare('UPDATE collection_models SET revision=revision+1 WHERE id=?').run(request.modelId);
        return { result: { modelId: request.modelId, photoId }, evidence: { kind: 'PHOTO_ADDED', hash, physicalId: request.physicalId ?? null } };
      });
    },
    photo(photoId) {
      if (!isCollectionId(photoId)) return conflict('照片编号无效。');
      return guarded(db => {
        const row = one<PhotoRow & { content: Uint8Array; content_hash: string }>(db, 'SELECT * FROM collection_photos WHERE id=?', photoId);
        if (!row) return conflict('照片不存在或已移除。');
        const bytes = Buffer.from(row.content);
        if (createHash('sha256').update(bytes).digest('hex') !== row.content_hash) return unavailable();
        const result = { dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`, width: row.width, height: row.height };
        if (!isCollectionPhotoImage(result)) return unavailable();
        return result;
      });
    },
    changePhoto(request) {
      return transaction('change-photo', request, isCollectionChangePhotoRequest(request), db => {
        const current = model(db, request.modelId);
        if (current.revision !== request.expectedRevision) return conflict('型号已改变，请刷新后重试。');
        const photo = one<PhotoRow>(db, 'SELECT id,model_id,physical_id,width,height FROM collection_photos WHERE id=?', request.photoId);
        if (!photo || photo.model_id !== request.modelId) return conflict('照片不存在或不属于此型号。');
        if (request.action === 'remove') db.prepare('DELETE FROM collection_photos WHERE id=?').run(request.photoId);
        else db.prepare('INSERT INTO collection_featured_photos VALUES (?,?) ON CONFLICT(model_id) DO UPDATE SET photo_id=excluded.photo_id').run(request.modelId, request.photoId);
        db.prepare('UPDATE collection_models SET revision=revision+1 WHERE id=?').run(request.modelId);
        return { result: { modelId: request.modelId, photoId: request.photoId }, evidence: { kind: request.action === 'remove' ? 'PHOTO_REMOVED' : 'FEATURED_PHOTO', photoId: request.photoId } };
      });
    },
    backupSnapshot(destination) {
      return guarded(db => {
        activeSnapshots++;
        return createCollectionSnapshot(db, destination).finally(() => {
          activeSnapshots--;
          if (closed && activeSnapshots === 0) { database?.close(); database = undefined; }
        });
      });
    },
    get privateStartupAuditReused() { return startupAuditReused; },
    privateCaptureStartupAudit() {
      if (closed || !database || activeSnapshots || options.beforeCommit) return undefined;
      return captureLocalStartupAuditForActor(database, options.filePath);
    },
    privateCaptureLiveAudit() {
      if (closed || !database || activeSnapshots || options.beforeCommit) return undefined;
      return captureLiveLocalAuditForActor(database, options.filePath);
    },
    async privateSaveStartupAuditCache() {
      if (closed || !database || activeSnapshots || options.beforeCommit) return false;
      activeSnapshots++;
      try { return await saveLocalStartupAuditCache(database, options.filePath); }
      finally {
        activeSnapshots--;
        if (closed && activeSnapshots === 0) { database?.close(); database = undefined; }
      }
    },
    close() {
      closed = true;
      try { albumArtworkQueue.close(); } finally {
        try { albumArtworkResources.close(); } finally {
          try { albumArtworkObservations.close(); } finally {
            try { albumDisplayCache.close(); } finally {
              if (activeSnapshots === 0) { database?.close(); database = undefined; }
            }
          }
        }
      }
    },
  };
}
