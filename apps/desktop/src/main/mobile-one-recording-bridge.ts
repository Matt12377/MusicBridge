import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  MOBILE_ONE_LIMITS,
  type CollectionPhotoImage,
  type DraftTrackMetadata,
  type MasterDraftTapeIntent,
  type MasterDraftTrackSource,
  type MasterDraftTrackSourceIdentity,
  type MobileOnePhysicalTapePrintVersion,
  type MobileOnePhysicalTapeRecord,
  type MobileOnePhysicalTapeSide,
  type MobileOneRecordingDraftRecord,
  type PageRequest,
  type RecordingPrintResult,
  type RecordingPrintsPage,
  type RecordingRecordDetail,
  type RecordingRecordsPage,
} from '@music-bridge/contracts';
import { findActiveCollectionDatabaseFile } from '../../../../packages/bridge-core/src/audio-engine/local-loudness-candidates.js';
import type {
  OneRecordingDraftWorkbenchLink,
  OneRecordingDraftWorkbenchProvenance,
} from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { createMasterDraftsRepository } from '../../../../packages/bridge-core/src/recording/drafts.js';
import { owner } from './family-directory.js';

const MAX_ARCHIVE_SCAN_PAGES = 200;
const ARCHIVE_PAGE_LIMIT = 25;

export interface MobileOnePhysicalTapeArchiveBridge {
  /** Strictly read-only listing of real Mac recording archives for the bound member (exhausts all pages; fails closed on error). */
  listRealTapes(
    datasetId: string,
    memberId: string,
    signal: AbortSignal,
  ): Promise<MobileOnePhysicalTapeRecord[]>;
  /** Strictly read-only single physical tape lookup. */
  getRealTape(
    datasetId: string,
    memberId: string,
    physicalId: string,
    signal: AbortSignal,
  ): Promise<MobileOnePhysicalTapeRecord | null>;
  /** Strictly read-only fetch of stored J-Card preview image bytes (never triggers real print or PDF export!). */
  getRealJCardAsset(
    input: {
      datasetId: string;
      memberId: string;
      physicalId: string;
      recordingArchiveId: string;
      artifactId: string;
      variant: 'front' | 'spine' | 'inside' | 'thumbnail';
    },
    signal: AbortSignal,
  ): Promise<{ contentType: 'image/png' | 'image/jpeg'; sha256: string; bytes: Uint8Array } | null>;
}

export interface ReadonlyMacRecordingArchivePorts {
  listRecordingRecords(page: PageRequest): Promise<RecordingRecordsPage>;
  getRecordingRecord(id: string): Promise<{ record: RecordingRecordDetail | null }>;
  listRecordingPrints(recordingId: string, page: PageRequest): Promise<RecordingPrintsPage>;
  getRecordingPrint(recordingId: string, artifactId: string): Promise<RecordingPrintResult>;
  /** Optional bounded image shrinker when a stored preview exceeds 512 KiB. */
  shrinkPreviewToPng?(bytes: Uint8Array): Uint8Array | null;
  /** Optional read-only lookup to resolve Mousa One draft provenance by Mac master_drafts ID. */
  lookupDraftLinkByMacDraftId?(
    datasetId: string,
    memberId: string,
    macMasterDraftId: string,
  ): OneRecordingDraftWorkbenchLink | null;
}

function parsePhotoDataUrl(image: CollectionPhotoImage | undefined): {
  contentType: 'image/png' | 'image/jpeg';
  bytes: Uint8Array;
} | null {
  if (!image || typeof image.dataUrl !== 'string') return null;
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/u.exec(image.dataUrl.trim());
  if (!match) return null;
  const contentType = match[1] as 'image/png' | 'image/jpeg';
  const buf = Buffer.from(match[2]!, 'base64');
  if (buf.byteLength < 8) return null;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (contentType === 'image/png' ? !isPng : !isJpeg) return null;
  return { contentType, bytes: new Uint8Array(buf) };
}

function extractNormalizedJCardPreview(
  res: RecordingPrintResult | null,
  variant: 'front' | 'spine' | 'inside' | 'thumbnail',
  shrinkPreviewToPng?: (bytes: Uint8Array) => Uint8Array | null,
): { contentType: 'image/png' | 'image/jpeg'; sha256: string; bytes: Uint8Array } | null {
  if (!res) return null;
  let chosenImage: CollectionPhotoImage | undefined = res.preview;
  if (variant === 'inside' && res.previewPages && res.previewPages.length > 1) {
    chosenImage = res.previewPages[1];
  } else if (variant === 'front' && res.previewPages && res.previewPages.length > 0) {
    chosenImage = res.previewPages[0];
  }
  const decoded = parsePhotoDataUrl(chosenImage) ?? parsePhotoDataUrl(res.preview);
  if (!decoded) return null;

  let finalBytes = decoded.bytes;
  let finalType = decoded.contentType;
  if (finalBytes.byteLength > MOBILE_ONE_LIMITS.maxCoverAssetBytes) {
    if (shrinkPreviewToPng) {
      const shrunk = shrinkPreviewToPng(finalBytes);
      if (shrunk && shrunk.byteLength > 0 && shrunk.byteLength <= MOBILE_ONE_LIMITS.maxCoverAssetBytes) {
        finalBytes = shrunk;
        finalType = 'image/png';
      } else {
        return null;
      }
    } else {
      return null;
    }
  }
  const sha256 = createHash('sha256').update(finalBytes).digest('hex');
  return { contentType: finalType, sha256, bytes: finalBytes };
}

function isoToMs(iso: string | undefined, fallback = 0): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

async function listAllPrintJobsForRecording(
  ports: ReadonlyMacRecordingArchivePorts,
  recordingId: string,
  signal: AbortSignal,
): Promise<RecordingPrintsPage['items'][number][]> {
  const all: RecordingPrintsPage['items'][number][] = [];
  let offset = 0;
  for (let pageNo = 0; pageNo < MAX_ARCHIVE_SCAN_PAGES; pageNo++) {
    if (signal.aborted) break;
    const page = await ports.listRecordingPrints(recordingId, { offset, limit: ARCHIVE_PAGE_LIMIT });
    if (page.items.length === 0) break;
    all.push(...page.items);
    offset += page.items.length;
    if (!page.hasMore) break;
  }
  return all;
}

async function mapDetailToPhysicalTape(
  detail: RecordingRecordDetail,
  printJobs: readonly RecordingPrintsPage['items'][number][],
  ports: ReadonlyMacRecordingArchivePorts,
  draftLink: OneRecordingDraftWorkbenchLink | null,
  signal: AbortSignal,
): Promise<MobileOnePhysicalTapeRecord | null> {
  const rec = detail.record;
  const plan = detail.plan;
  const physicalId = detail.current?.physicalId || plan.physicalCopy?.physicalId;
  if (!physicalId) return null;

  const readyJobs = printJobs
    .filter((job) => job.state === 'ready' && typeof job.artifactId === 'string' && job.artifactId.length > 0)
    .sort((a, b) => isoToMs(a.createdAt) - isoToMs(b.createdAt) || a.id.localeCompare(b.id));

  const recordedAtMs = isoToMs(rec.completion?.endedAt || rec.createdAt);
  const printVersions: MobileOnePhysicalTapePrintVersion[] = [];
  for (let idx = 0; idx < readyJobs.length; idx++) {
    if (signal.aborted) break;
    const job = readyJobs[idx]!;
    const printResult = await ports.getRecordingPrint(rec.id, job.artifactId!).catch(() => null);
    const pdfSha256 =
      typeof printResult?.artifact?.pdfSha256 === 'string' && /^[a-f0-9]{64}$/u.test(printResult.artifact.pdfSha256)
        ? printResult.artifact.pdfSha256
        : null;
    // Compute previewSha256 from the EXACT normalized thumbnail bytes that getRealJCardAsset serves!
    // Never substitute job.request.factsHash / inputHash / rec.contentHash!
    const normalizedThumb = extractNormalizedJCardPreview(printResult, 'thumbnail', ports.shrinkPreviewToPng);
    printVersions.push({
      artifactId: job.artifactId!,
      templateId: job.request.templateId,
      printRevision: idx + 1,
      designHash: job.request.designHash ?? job.request.factsHash ?? job.request.inputHash,
      pdfSha256,
      previewSha256: normalizedThumb?.sha256 ?? null,
      isFormalPrint: true,
      pdfAvailable: pdfSha256 !== null,
      previewAvailable: normalizedThumb !== null,
      previewSource: normalizedThumb ? 'printed_artifact_preview' : 'unavailable',
      createdAtMs: isoToMs(job.updatedAt || job.createdAt, recordedAtMs),
    });
  }

  // Strictly NO fabricated placeholder print when no formal print exists!
  const currentPrint = printVersions.length > 0 ? printVersions[printVersions.length - 1]! : null;
  const printStatus: 'printed' | 'unprinted' = currentPrint ? 'printed' : 'unprinted';
  const updatedAtMs = Math.max(recordedAtMs, currentPrint?.createdAtMs ?? 0);

  const trackById = new Map((plan.master?.content?.tracks ?? []).map((tr) => [tr.trackId, tr]));
  const provenanceByMacTrackId = new Map(
    (draftLink?.provenance?.tracks ?? []).map((pt) => [pt.macTrackId, pt]),
  );

  const sides: MobileOnePhysicalTapeSide[] = [];
  const timeline = plan.layout?.timeline;
  const sampleRate = timeline?.sampleRate || 44100;
  let runningPosition = 0;
  for (const side of timeline?.sides ?? []) {
    if (side.name !== 'A' && side.name !== 'B') continue;
    const sideDurationMs = Math.round((side.totalFrames / sampleRate) * 1000);
    const tracks = side.tracks.map((lt) => {
      runningPosition += 1;
      const mTrack = trackById.get(lt.trackId);
      const prov = provenanceByMacTrackId.get(lt.trackId);
      const frameSpan = Math.max(0, lt.endFrame - lt.startFrame);
      const durMs = Math.round((frameSpan / sampleRate) * 1000);
      return {
        position: prov?.position ?? runningPosition,
        trackId: prov?.trackId ?? lt.trackId,
        versionId:
          prov?.versionId ??
          (mTrack?.source?.sha256 ? `lv:${mTrack.source.sha256}` : `lv:${plan.master.contentHash}`),
        contentRevision: prov?.contentRevision ?? `lc:${plan.contentHash}`,
        title: prov?.title ?? mTrack?.metadata?.title ?? `曲目 ${runningPosition}`,
        artists:
          prov?.artists && prov.artists.length > 0
            ? [...prov.artists]
            : mTrack?.metadata?.artist
              ? [mTrack.metadata.artist]
              : ['未知艺人'],
        album: prov?.album ?? mTrack?.metadata?.album ?? plan.master?.title ?? '',
        durationMs: Math.max(0, durMs),
        sourceStatus: 'available_exact' as const,
      };
    });
    sides.push({ side: side.name, durationMs: Math.max(0, sideDurationMs), tracks });
  }

  const descriptor = rec.media.snapshotSource === 'completion' ? rec.media.descriptor : null;
  const title = plan.master?.title || physicalId;
  // Preserve real archived lengthMinutes (or null when unknown — NEVER fabricate 60!)
  const realLengthMinutes =
    typeof rec.media.lengthMinutes === 'number' &&
    Number.isSafeInteger(rec.media.lengthMinutes) &&
    rec.media.lengthMinutes >= MOBILE_ONE_LIMITS.minTapeLengthMinutes &&
    rec.media.lengthMinutes <= MOBILE_ONE_LIMITS.maxTapeLengthMinutes
      ? rec.media.lengthMinutes
      : null;

  return {
    physicalId,
    recordingArchiveId: rec.id,
    title,
    spineText: `${physicalId} · ${title}`,
    recordedAtMs,
    updatedAtMs,
    sourcePlaylistId: draftLink?.provenance?.sourcePlaylistId ?? null,
    sourceDraftId: draftLink?.draftId ?? null,
    macMasterDraftId: plan.draftId ?? null,
    planVersionId: plan.id ?? null,
    planContentHash: plan.contentHash ?? null,
    recordingContentHash: rec.contentHash ?? null,
    immutableArchive: true,
    printStatus,
    tapeModel: {
      brand: descriptor?.brand ?? 'Unknown',
      model: descriptor?.name || descriptor?.edition || rec.media.modelId,
      tapeType: descriptor?.tapeType ? `Type ${descriptor.tapeType}` : 'Cassette',
      lengthMinutes: realLengthMinutes,
    },
    currentPrint,
    printRevisions: printVersions,
    sides,
  };
}

/**
 * Strictly read-only bridge projecting Mac's real `recordingRecords` and stored `recordingPrints`
 * into Mousa One's physical tape shelf and versioned J-Card thumbnail APIs.
 *
 * Invariants:
 * - ZERO writes, ZERO auto-recording, ZERO print/PDF export triggers.
 * - Exhausts ALL pages of `listRecordingRecords` & `listRecordingPrints` (no 25-item truncation).
 * - Fails closed on archive read errors instead of swallowing into an empty list.
 * - Never fabricates placeholder print revisions, fake PDF/preview SHA-256 digests, or default length=60.
 * - Strict member isolation: Mac's real recording archive belongs to `owner` only (non-owners see []).
 */
export function createReadonlyPhysicalTapeArchiveBridge(
  ports: ReadonlyMacRecordingArchivePorts,
): MobileOnePhysicalTapeArchiveBridge {
  return {
    async listRealTapes(datasetId, memberId, signal): Promise<MobileOnePhysicalTapeRecord[]> {
      if (memberId !== owner || signal.aborted) return [];
      const summaries: RecordingRecordsPage['items'][number][] = [];
      let offset = 0;
      let exhausted = false;
      for (let pageNo = 0; pageNo < MAX_ARCHIVE_SCAN_PAGES; pageNo++) {
        if (signal.aborted) {
          throw new Error('PHYSICAL_ARCHIVE_ABORTED');
        }
        const page = await ports.listRecordingRecords({ offset, limit: ARCHIVE_PAGE_LIMIT });
        if (page.items.length === 0) {
          exhausted = true;
          break;
        }
        summaries.push(...page.items);
        offset += page.items.length;
        if (!page.hasMore) {
          exhausted = true;
          break;
        }
      }
      if (!exhausted) {
        throw new Error('PHYSICAL_ARCHIVE_INCOMPLETE');
      }

      const results: MobileOnePhysicalTapeRecord[] = [];
      for (const summary of summaries) {
        if (signal.aborted) {
          throw new Error('PHYSICAL_ARCHIVE_ABORTED');
        }
        const [detailRes, printJobs] = await Promise.all([
          ports.getRecordingRecord(summary.id),
          listAllPrintJobsForRecording(ports, summary.id, signal),
        ]);
        if (!detailRes?.record) continue;
        const draftId = detailRes.record.plan.draftId;
        const link =
          draftId && ports.lookupDraftLinkByMacDraftId
            ? ports.lookupDraftLinkByMacDraftId(datasetId, memberId, draftId)
            : null;
        const mapped = await mapDetailToPhysicalTape(detailRes.record, printJobs, ports, link, signal);
        if (mapped) results.push(mapped);
      }
      return results;
    },

    async getRealTape(datasetId, memberId, physicalId, signal): Promise<MobileOnePhysicalTapeRecord | null> {
      if (memberId !== owner || signal.aborted) return null;
      const all = await this.listRealTapes(datasetId, memberId, signal);
      return all.find((t) => t.physicalId === physicalId) ?? null;
    },

    async getRealJCardAsset(input, signal) {
      if (input.memberId !== owner || signal.aborted) return null;
      if (input.artifactId.startsWith('readonly-fallback:')) return null;
      const res = await ports.getRecordingPrint(input.recordingArchiveId, input.artifactId).catch(() => null);
      return extractNormalizedJCardPreview(res, input.variant, ports.shrinkPreviewToPng);
    },
  };
}

/**
 * Deterministic UUIDv4 derived from `(datasetId, memberId, draftId)` for idempotent
 * `MasterDraftsRepository.append` commits when a human confirms importing a Mousa One draft
 * into Mac's Recording Workbench.
 */
export function deterministicWorkbenchCommandId(datasetId: string, memberId: string, draftId: string): string {
  const hex = createHash('sha256')
    .update(`mousa-one-workbench-import-v1|${datasetId}|${memberId}|${draftId}`)
    .digest('hex');
  // Set RFC 4122 UUID v4 version & variant bits to satisfy `isCollectionId`
  const b6 = ((Number.parseInt(hex.slice(12, 14), 16) & 0x0f) | 0x40).toString(16).padStart(2, '0');
  const b8 = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${b6}${hex.slice(14, 16)}-${b8}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

export function buildWorkbenchDraftMetadata(draft: MobileOneRecordingDraftRecord): DraftTrackMetadata[] {
  return draft.tracks.map((tr) => ({
    title: tr.title.trim().slice(0, 240) || tr.trackId.slice(0, 240),
    ...(tr.artists.length > 0 && tr.artists.join(' / ').trim()
      ? { artist: tr.artists.join(' / ').trim().slice(0, 240) }
      : {}),
    ...(tr.versionId ? { version: tr.versionId.slice(0, 240) } : {}),
    ...(typeof tr.durationMs === 'number' && Number.isSafeInteger(tr.durationMs) && tr.durationMs >= 1
      ? { durationMs: tr.durationMs }
      : {}),
  }));
}

/**
 * Imports a human-confirmed Mousa One recording draft into Mac's real `master_drafts` table
 * via `createMasterDraftsRepository().append(...)`, returning complete per-slot provenance so
 * downstream recording archives can trace back to exact original positions and edition triples.
 *
 * Strictly NEVER starts recording, NEVER reserves media, NEVER deducts stock, and NEVER opens audio/deck hardware.
 */
export function importOneDraftIntoCollectionDb(input: {
  collectionDbPath: string;
  datasetId: string;
  memberId: string;
  draft: MobileOneRecordingDraftRecord;
}): {
  macMasterDraftId: string;
  trackIds: string[];
  provenance: OneRecordingDraftWorkbenchProvenance;
} {
  if (input.draft.tracks.length === 0 || input.draft.tracks.length > 100) {
    throw new Error(
      `草稿曲目数（${input.draft.tracks.length} 首）超出 Mac 录音工作台单次导入范围（1..100 首），请先删减曲目或分盘后再导入，未执行部分导入。`,
    );
  }
  if (!existsSync(input.collectionDbPath)) {
    throw new Error('Mac 录音工作台数据库尚未就绪，请先打开本地曲库后再确认导入。');
  }
  const metadata = buildWorkbenchDraftMetadata(input.draft);
  const trackSources: MasterDraftTrackSource[] = input.draft.tracks.map((tr) => {
    if (tr.sourceStatus === 'online_only' || tr.trackId.startsWith('netease:') || tr.trackId.startsWith('nt:')) {
      return 'netease';
    }
    return 'local';
  });
  const sourceIdentities: MasterDraftTrackSourceIdentity[] = input.draft.tracks.map((tr) => ({
    trackId: tr.trackId,
    versionId: tr.versionId,
    contentRevision: tr.contentRevision,
    sourceStatus: tr.sourceStatus,
  }));

  const resolvedOrigin: 'mac_standalone' | 'mousa_one' =
    input.draft.origin ?? (input.draft.draftId.startsWith('dr_mac_') ? 'mac_standalone' : 'mousa_one');
  const requestedTapeLengthMinutes = input.draft.tapeLengthMinutes;
  const effectiveTapeLengthMinutes =
    input.draft.plan.effectiveTapeLengthMinutes ?? input.draft.tapeLengthMinutes ?? input.draft.plan.recommendedTapeLengthMinutes ?? null;
  const recommendedTapeLengthMinutes = input.draft.plan.recommendedTapeLengthMinutes ?? null;
  const lengthSelectionMode =
    input.draft.lengthSelectionMode ?? (requestedTapeLengthMinutes !== null ? 'explicit' : 'auto_suggest');
  const splitMode = input.draft.plan.splitMode ?? 'auto';
  const splitAfter = input.draft.plan.splitAfter;
  const firstRecommended = input.draft.plan.recommendedCandidates?.[0] ?? null;
  const recommendedModel = firstRecommended
    ? {
        modelId: firstRecommended.modelId,
        skuId: firstRecommended.skuId,
        brand: firstRecommended.brand,
        name: firstRecommended.name,
        packaging: firstRecommended.packaging,
        lengthMinutes: firstRecommended.lengthMinutes,
      }
    : null;

  const tapeIntent: MasterDraftTapeIntent = {
    format: input.draft.format,
    requestedTapeLengthMinutes,
    effectiveTapeLengthMinutes,
    recommendedTapeLengthMinutes,
    lengthSelectionMode,
    splitMode,
    splitAfter,
    defaultGapMs: input.draft.defaultGapMs,
    leadInMs: input.draft.leadInMs,
    tailMs: input.draft.tailMs,
    preferredCollection: input.draft.preferredCollection ?? null,
    recommendedModel,
    estimatedBasis: 'tape_plan_estimate',
    sourceVerificationRequired: true,
    origin: resolvedOrigin,
    sourceDraftId: input.draft.draftId,
  };

  const commandId = deterministicWorkbenchCommandId(input.datasetId, input.memberId, input.draft.draftId);
  const title = input.draft.title.trim().slice(0, 240) || 'Mousa One 送录草稿';
  const programType = 'compilation' as const;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ commandId, title, programType, metadata, trackSources, sourceIdentities, tapeIntent }))
    .digest('hex');

  const db = new DatabaseSync(input.collectionDbPath);
  try {
    db.exec('PRAGMA busy_timeout = 1500; PRAGMA foreign_keys = ON;');
    const repo = createMasterDraftsRepository({
      read: (fn) => fn(db),
      conflict: (message) => {
        throw new Error(message);
      },
      unavailable: () => {
        throw new Error('录音工作台草稿写入校验未通过。');
      },
    });
    const result = repo.append({
      commandId,
      fingerprint,
      title,
      programType,
      metadata,
      trackSources,
      sourceIdentities,
      tapeIntent,
    });
    const trackIds = [...result.trackIds];
    const provenance: OneRecordingDraftWorkbenchProvenance = {
      sourceDraftId: input.draft.draftId,
      origin: resolvedOrigin,
      sourcePlaylistId: input.draft.sourcePlaylistId,
      sourcePlaylistRevision: input.draft.sourcePlaylistRevision,
      sourceTapeSessionId: input.draft.sourceTapeSessionId,
      format: input.draft.format,
      tapeLengthMinutes: effectiveTapeLengthMinutes,
      requestedTapeLengthMinutes,
      effectiveTapeLengthMinutes,
      recommendedTapeLengthMinutes,
      lengthSelectionMode,
      splitMode,
      splitAfter,
      defaultGapMs: input.draft.defaultGapMs,
      leadInMs: input.draft.leadInMs,
      tailMs: input.draft.tailMs,
      preferredCollection: input.draft.preferredCollection ?? null,
      recommendedCandidate: recommendedModel,
      tracks: input.draft.tracks.map((tr, idx) => ({
        macTrackId: trackIds[idx] ?? tr.trackId,
        position: tr.position,
        trackId: tr.trackId,
        versionId: tr.versionId,
        contentRevision: tr.contentRevision,
        title: tr.title,
        artists: [...tr.artists],
        durationMs: tr.durationMs,
      })),
    };
    return { macMasterDraftId: result.draftId, trackIds, provenance };
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

export function createDesktopWorkbenchDraftImporter(getDataDirectory: () => string | null) {
  return async (input: {
    datasetId: string;
    memberId: string;
    draft: MobileOneRecordingDraftRecord;
  }): Promise<{
    macMasterDraftId: string;
    trackIds: string[];
    provenance: OneRecordingDraftWorkbenchProvenance;
  }> => {
    const dataDir = getDataDirectory();
    if (!dataDir) throw new Error('Mac 录音工作台目录尚未就绪。');
    const dbPath = findActiveCollectionDatabaseFile(dataDir);
    if (!dbPath) throw new Error('未找到当前工作库的录音草稿数据库。');
    return importOneDraftIntoCollectionDb({ collectionDbPath: dbPath, ...input });
  };
}
