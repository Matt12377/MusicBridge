import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  MOBILE_ONE_LIMITS,
  type CollectionModel,
  type MediaLayout,
  type MediaLayoutSpec,
  type MobileOneCollectionTapeCandidate,
  type MobileOneCollectionTapeProtectionState,
} from '@music-bridge/contracts';
import { assessMediaCandidate, type MediaStockCandidate } from '../recording/media-planner.js';

export interface MobileOneCollectionTapeStockSnapshot {
  readonly authorized: boolean;
  readonly available: boolean;
  readonly unavailableReason: 'not_authorized' | 'collection_unavailable' | null;
  readonly collectionRevision: string | null;
  readonly candidates: readonly MobileOneCollectionTapeCandidate[];
}

export interface MobileOneCollectionTapeStockProvider {
  readSnapshot(
    datasetId: string,
    memberId: string,
    signal?: AbortSignal,
  ): Promise<MobileOneCollectionTapeStockSnapshot>;
}

export interface CollectionTapeFilterQuery {
  readonly format?: 'cassette' | 'dat';
  readonly lengthMinutes?: number | 'unknown';
  readonly modelId?: string;
  readonly query?: string;
  readonly onlyAvailableBlank?: boolean;
  readonly offset?: number;
  readonly limit?: number;
}

export interface CollectionTapeRawSkuRow {
  readonly model: CollectionModel;
  readonly skuId: string;
  readonly lengthMinutes: number | null;
  readonly openedBlank: number;
  readonly sealedBlank: number;
  readonly reservedCount: number;
  readonly recordedCount: number;
  readonly legacyUsedCount: number;
  readonly unavailableCount: number;
  readonly unknownCount: number;
  readonly ownedTotal: number;
}

const NEUTRAL_LAYOUT: MediaLayout = {
  timebase: 'milliseconds',
  executionReady: false,
  sides: [{ name: 'A', tracks: [], musicMs: 0, gapMs: 0, leadInMs: 0, tailMs: 0, durationMs: 0 }],
  constraints: [],
};

function makeNeutralSpec(format: 'cassette' | 'dat'): MediaLayoutSpec {
  return {
    format,
    splitAfter: format === 'dat' ? 0 : 1,
    leadInMs: 0,
    tailMs: 0,
    defaultGapMs: 0,
    rules: [],
    compatibility: {
      confirmed: true,
      cassetteTypes: ['I', 'II', 'III', 'IV'],
      dat: true,
    },
  };
}

function classifyProtectionState(input: {
  lengthMinutes: number | null;
  availableBlankCount: number;
  reasons: readonly string[];
}): MobileOneCollectionTapeProtectionState {
  if (input.reasons.includes('collector-protected')) return 'collector_protected';
  if (input.reasons.includes('sealed-protected')) return 'sealed_protected';
  if (input.reasons.includes('minimum-reserve')) return 'minimum_reserve_reached';
  if (input.availableBlankCount <= 0) return 'no_blank_stock';
  if (input.lengthMinutes === null || input.reasons.includes('capacity-unknown')) return 'length_unknown';
  return 'available';
}

function buildCandidateForPackaging(
  row: CollectionTapeRawSkuRow,
  packaging: 'opened' | 'sealed' | 'unknown',
  packagingBlankCount: number,
): MobileOneCollectionTapeCandidate {
  const { model } = row;
  const spec = makeNeutralSpec(model.format);
  let reservableCount = 0;
  let reasons: string[] = [];

  if (packaging !== 'unknown' && packagingBlankCount > 0) {
    const stock: MediaStockCandidate = {
      skuId: row.skuId,
      model,
      lengthMinutes: row.lengthMinutes,
      packaging,
      availableCount: packagingBlankCount,
    };
    const assessed = assessMediaCandidate(stock, NEUTRAL_LAYOUT, spec, 'verified-sources');
    reasons = [...assessed.reasons];
    // Preserve exact real media-planner protection/reserve rules.
    // Note: if tapeType is 'unknown', compatibility-unknown alone makes status='pending' in media-planner;
    // we still surface compatibility-unknown honestly and compute reservableCount strictly from assessed rules!
    if (assessed.status === 'recommended') {
      reservableCount = assessed.reservableCount;
    } else if (
      assessed.status === 'pending' &&
      assessed.reasons.every((r) => r === 'compatibility-unknown')
    ) {
      // Unknown tapeType (e.g. legacy imported model) still respects collectorPolicy / sealed reserve / length!
      let remaining = packagingBlankCount;
      if (model.collectorPolicy === 'collector') remaining = 0;
      if (packaging === 'sealed') {
        if (model.collectorPolicy === 'preserve-sealed') remaining = 0;
        remaining = Math.min(remaining, Math.max(0, model.counts.sealedBlank - model.minimumSealedReserve));
      }
      reservableCount = row.lengthMinutes === null ? 0 : remaining;
    } else {
      reservableCount = 0;
    }
  } else {
    if (model.collectorPolicy === 'collector') reasons.push('collector-protected');
    if (row.lengthMinutes === null) reasons.push('capacity-unknown');
    if (packagingBlankCount <= 0) reasons.push('no-blank-stock');
  }

  const protectionState = classifyProtectionState({
    lengthMinutes: row.lengthMinutes,
    availableBlankCount: packagingBlankCount,
    reasons,
  });
  const selectableForRecording =
    protectionState === 'available' && row.lengthMinutes !== null && reservableCount > 0;

  return {
    candidateId: `${row.skuId}:${packaging}`,
    modelId: model.id,
    skuId: row.skuId,
    brand: model.brand,
    name: model.name,
    edition: model.edition,
    year: model.year,
    format: model.format,
    tapeType: model.tapeType,
    lengthMinutes: row.lengthMinutes,
    lengthUnknown: row.lengthMinutes === null,
    packaging,
    collectorPolicy: model.collectorPolicy,
    protectionState,
    selectableForRecording,
    counts: {
      ownedTotal: row.ownedTotal,
      sealedBlank: row.sealedBlank,
      openedBlank: row.openedBlank,
      availableBlankCount: packagingBlankCount,
      reservableCount,
      reservedCount: row.reservedCount,
      recordedCount: row.recordedCount,
      legacyUsedCount: row.legacyUsedCount,
      unavailableCount: row.unavailableCount,
      unknownCount: row.unknownCount,
      minimumSealedReserve: model.minimumSealedReserve,
    },
    reasons,
    modelRevision: model.revision,
  };
}

/**
 * Converts owned collection SKUs into read-only Mousa One tape candidates using exact
 * `media-planner.ts` (`assessMediaCandidate`) protection, reserve, and unknown-length rules.
 * Reference catalog entries are NEVER treated as stock.
 */
export function buildCollectionTapeCandidatesFromRows(
  rows: readonly CollectionTapeRawSkuRow[],
): MobileOneCollectionTapeCandidate[] {
  const candidates: MobileOneCollectionTapeCandidate[] = [];
  for (const row of rows) {
    let emitted = false;
    if (row.openedBlank > 0) {
      candidates.push(buildCandidateForPackaging(row, 'opened', row.openedBlank));
      emitted = true;
    }
    if (row.sealedBlank > 0) {
      candidates.push(buildCandidateForPackaging(row, 'sealed', row.sealedBlank));
      emitted = true;
    }
    if (!emitted && row.ownedTotal > 0) {
      // Surface owned non-blank SKUs (reserved / recorded / legacyUsed / unavailable / unknown)
      // explicitly with selectableForRecording=false so callers see truthful inventory state.
      candidates.push(buildCandidateForPackaging(row, 'unknown', 0));
    }
  }
  return sortCollectionTapeCandidates(candidates);
}

export function sortCollectionTapeCandidates(
  candidates: readonly MobileOneCollectionTapeCandidate[],
): MobileOneCollectionTapeCandidate[] {
  const packagingOrder = (p: MobileOneCollectionTapeCandidate['packaging']): number =>
    p === 'opened' ? 0 : p === 'sealed' ? 1 : 2;
  return [...candidates].sort((a, b) => {
    if (a.selectableForRecording !== b.selectableForRecording) {
      return a.selectableForRecording ? -1 : 1;
    }
    if (a.packaging !== b.packaging) {
      return packagingOrder(a.packaging) - packagingOrder(b.packaging);
    }
    const aKnown = a.lengthMinutes !== null ? 0 : 1;
    const bKnown = b.lengthMinutes !== null ? 0 : 1;
    if (aKnown !== bKnown) return aKnown - bKnown;
    if (a.lengthMinutes !== null && b.lengthMinutes !== null && a.lengthMinutes !== b.lengthMinutes) {
      return a.lengthMinutes - b.lengthMinutes;
    }
    const brandCmp = a.brand.localeCompare(b.brand);
    if (brandCmp !== 0) return brandCmp;
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.candidateId.localeCompare(b.candidateId);
  });
}

export function computeCollectionRevision(
  candidates: readonly MobileOneCollectionTapeCandidate[],
): string {
  const h = createHash('sha256');
  for (const c of candidates) {
    h.update(
      [
        c.candidateId,
        c.modelId,
        String(c.modelRevision),
        c.collectorPolicy,
        c.protectionState,
        String(c.lengthMinutes ?? 'null'),
        String(c.counts.ownedTotal),
        String(c.counts.sealedBlank),
        String(c.counts.openedBlank),
        String(c.counts.reservableCount),
        String(c.counts.reservedCount),
        String(c.counts.recordedCount),
        String(c.counts.minimumSealedReserve),
      ].join('|'),
    );
    h.update('\n');
  }
  return `col:${h.digest('hex').slice(0, 16)}`;
}

export function filterAndPaginateCollectionTapes(
  snapshot: MobileOneCollectionTapeStockSnapshot,
  query: CollectionTapeFilterQuery,
): {
  availableLengths: number[];
  ownedLengths: Array<number | null>;
  total: number;
  offset: number;
  limit: number;
  items: MobileOneCollectionTapeCandidate[];
  hasMore: boolean;
} {
  const formatFilter = query.format;
  const scoped = snapshot.candidates.filter((c) => (!formatFilter ? true : c.format === formatFilter));
  const availableLengths = [
    ...new Set(
      scoped
        .filter((c) => c.selectableForRecording && c.lengthMinutes !== null)
        .map((c) => c.lengthMinutes as number),
    ),
  ].sort((a, b) => a - b);
  const ownedLengthSet = new Set<number | null>(scoped.map((c) => c.lengthMinutes));
  const ownedLengths = [...ownedLengthSet].sort((a, b) => {
    if (a === null) return 1;
    if (b === null) return -1;
    return a - b;
  });

  const qLower = query.query?.trim().toLowerCase() ?? '';
  const filtered = scoped.filter((c) => {
    if (query.onlyAvailableBlank && !c.selectableForRecording) return false;
    if (query.modelId && c.modelId !== query.modelId) return false;
    if (query.lengthMinutes === 'unknown') {
      if (c.lengthMinutes !== null) return false;
    } else if (typeof query.lengthMinutes === 'number') {
      if (c.lengthMinutes !== query.lengthMinutes) return false;
    }
    if (qLower) {
      const hay = `${c.brand} ${c.name} ${c.edition} ${c.tapeType} ${c.lengthMinutes !== null ? `c${c.lengthMinutes}` : 'unknown'}`.toLowerCase();
      if (!hay.includes(qLower)) return false;
    }
    return true;
  });

  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.min(Math.max(1, query.limit ?? 25), MOBILE_ONE_LIMITS.maxCollectionTapesPageSize);
  const items = filtered.slice(offset, offset + limit);
  return {
    availableLengths,
    ownedLengths,
    total: filtered.length,
    offset,
    limit,
    items,
    hasMore: offset + items.length < filtered.length,
  };
}

/**
 * Strictly READ-ONLY SQLite reader over Mac's real `collection.v1.sqlite` ("我的磁带").
 * Opens SQLite with `{ readOnly: true }`: physically incapable of reserving, opening,
 * deducting, or mutating any inventory record, and NEVER treats reference catalog as stock.
 */
export function createReadonlySqliteCollectionTapeProvider(options: {
  resolveCollectionDbPath: (datasetId: string) => string | null;
  isAuthorizedMember: (datasetId: string, memberId: string) => boolean;
}): MobileOneCollectionTapeStockProvider {
  return {
    async readSnapshot(datasetId: string, memberId: string): Promise<MobileOneCollectionTapeStockSnapshot> {
      if (!options.isAuthorizedMember(datasetId, memberId)) {
        return {
          authorized: false,
          available: false,
          unavailableReason: 'not_authorized',
          collectionRevision: null,
          candidates: [],
        };
      }
      const dbPath = options.resolveCollectionDbPath(datasetId);
      if (!dbPath || !existsSync(dbPath)) {
        return {
          authorized: true,
          available: false,
          unavailableReason: 'collection_unavailable',
          collectionRevision: null,
          candidates: [],
        };
      }
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const hasModelsTable = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collection_models'").get(),
        );
        if (!hasModelsTable) {
          return {
            authorized: true,
            available: false,
            unavailableReason: 'collection_unavailable',
            collectionRevision: null,
            candidates: [],
          };
        }
        const hasRecordingCurrent = Boolean(
          db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recording_record_current'").get(),
        );
        const recordingExcludeClause = hasRecordingCurrent
          ? 'AND NOT EXISTS (SELECT 1 FROM recording_record_current rc WHERE rc.physical_id = c.physical_id)'
          : '';

        const modelRows = db
          .prepare(`
            SELECT id, descriptor, policy, minimum_sealed, revision
            FROM collection_models
            ORDER BY id ASC
          `)
          .all() as Array<{
            id: string;
            descriptor: string;
            policy: CollectionModel['collectorPolicy'];
            minimum_sealed: number;
            revision: number;
          }>;

        const skuRows = db
          .prepare(`
            SELECT
              s.id AS sku_id,
              s.model_id AS model_id,
              s.minutes AS minutes,
              COALESCE((SELECT SUM(l.sealed) FROM inventory_lots l WHERE l.sku_id = s.id), 0)
                + COALESCE((
                    SELECT COUNT(*) FROM physical_copies c
                    JOIN inventory_lots l ON l.id = c.lot_id
                    WHERE l.sku_id = s.id AND c.available = 1
                      AND c.usage IN ('blank', 'erased') AND c.packaging = 'sealed'
                      ${recordingExcludeClause}
                  ), 0) AS sealed_blank,
              COALESCE((SELECT SUM(l.opened) FROM inventory_lots l WHERE l.sku_id = s.id), 0)
                + COALESCE((
                    SELECT COUNT(*) FROM physical_copies c
                    JOIN inventory_lots l ON l.id = c.lot_id
                    WHERE l.sku_id = s.id AND c.available = 1
                      AND c.usage IN ('blank', 'erased') AND c.packaging = 'opened'
                      ${recordingExcludeClause}
                  ), 0) AS opened_blank,
              COALESCE((SELECT SUM(l.legacy) FROM inventory_lots l WHERE l.sku_id = s.id), 0) AS legacy_used,
              COALESCE((
                SELECT COUNT(*) FROM physical_copies c
                JOIN inventory_lots l ON l.id = c.lot_id
                WHERE l.sku_id = s.id AND c.available = 1 AND c.usage = 'recorded'
              ), 0) AS recorded_cnt,
              COALESCE((
                SELECT COUNT(*) FROM physical_copies c
                JOIN inventory_lots l ON l.id = c.lot_id
                WHERE l.sku_id = s.id AND c.available = 1 AND c.usage = 'reserved'
              ), 0) AS reserved_cnt,
              COALESCE((
                SELECT COUNT(*) FROM physical_copies c
                JOIN inventory_lots l ON l.id = c.lot_id
                WHERE l.sku_id = s.id AND c.available = 0
              ), 0) AS unavailable_cnt,
              COALESCE((SELECT SUM(l.unknown) FROM inventory_lots l WHERE l.sku_id = s.id), 0)
                + COALESCE((
                    SELECT COUNT(*) FROM physical_copies c
                    JOIN inventory_lots l ON l.id = c.lot_id
                    WHERE l.sku_id = s.id AND c.available = 1
                      AND (c.usage = 'unknown' OR (c.usage IN ('blank', 'erased') AND c.packaging = 'unknown'))
                  ), 0) AS unknown_cnt
            FROM collection_skus s
            ORDER BY s.model_id ASC, s.minutes ASC, s.id ASC
          `)
          .all() as Array<{
            sku_id: string;
            model_id: string;
            minutes: number;
            sealed_blank: number;
            opened_blank: number;
            legacy_used: number;
            recorded_cnt: number;
            reserved_cnt: number;
            unavailable_cnt: number;
            unknown_cnt: number;
          }>;

        const skusByModel = new Map<string, typeof skuRows>();
        for (const sr of skuRows) {
          const list = skusByModel.get(sr.model_id) ?? [];
          list.push(sr);
          skusByModel.set(sr.model_id, list);
        }

        const rawRows: CollectionTapeRawSkuRow[] = [];
        for (const mr of modelRows) {
          let desc: Partial<CollectionModel> = {};
          try {
            desc = JSON.parse(mr.descriptor) as Partial<CollectionModel>;
          } catch {
            continue;
          }
          const mSkus = skusByModel.get(mr.id) ?? [];
          const modelCounts = {
            total: 0,
            sealedBlank: 0,
            openedBlank: 0,
            legacyUsed: 0,
            recorded: 0,
            reserved: 0,
            unavailable: 0,
            unknown: 0,
          };
          const lengthSet = new Set<number | null>();
          for (const s of mSkus) {
            const len = s.minutes === 0 ? null : s.minutes;
            lengthSet.add(len);
            modelCounts.sealedBlank += s.sealed_blank;
            modelCounts.openedBlank += s.opened_blank;
            modelCounts.legacyUsed += s.legacy_used;
            modelCounts.recorded += s.recorded_cnt;
            modelCounts.reserved += s.reserved_cnt;
            modelCounts.unavailable += s.unavailable_cnt;
            modelCounts.unknown += s.unknown_cnt;
          }
          modelCounts.total =
            modelCounts.sealedBlank +
            modelCounts.openedBlank +
            modelCounts.legacyUsed +
            modelCounts.recorded +
            modelCounts.reserved +
            modelCounts.unavailable +
            modelCounts.unknown;

          const model: CollectionModel = {
            id: mr.id,
            brand: typeof desc.brand === 'string' ? desc.brand : '',
            name: typeof desc.name === 'string' ? desc.name : '',
            edition: typeof desc.edition === 'string' ? desc.edition : '',
            year: typeof desc.year === 'number' ? desc.year : null,
            format: desc.format === 'dat' ? 'dat' : 'cassette',
            tapeType:
              desc.tapeType === 'I' ||
              desc.tapeType === 'II' ||
              desc.tapeType === 'III' ||
              desc.tapeType === 'IV' ||
              desc.tapeType === 'dat'
                ? desc.tapeType
                : 'unknown',
            identification:
              desc.identification === 'verified' ||
              desc.identification === 'candidate' ||
              desc.identification === 'partial'
                ? desc.identification
                : 'unidentified',
            collectorPolicy: mr.policy,
            minimumSealedReserve: mr.minimum_sealed,
            revision: mr.revision,
            lengths: [...lengthSet],
            counts: modelCounts,
          };

          for (const s of mSkus) {
            const ownedTotal =
              s.sealed_blank +
              s.opened_blank +
              s.legacy_used +
              s.recorded_cnt +
              s.reserved_cnt +
              s.unavailable_cnt +
              s.unknown_cnt;
            rawRows.push({
              model,
              skuId: s.sku_id,
              lengthMinutes: s.minutes === 0 ? null : s.minutes,
              openedBlank: s.opened_blank,
              sealedBlank: s.sealed_blank,
              reservedCount: s.reserved_cnt,
              recordedCount: s.recorded_cnt,
              legacyUsedCount: s.legacy_used,
              unavailableCount: s.unavailable_cnt,
              unknownCount: s.unknown_cnt,
              ownedTotal,
            });
          }
        }

        const candidates = buildCollectionTapeCandidatesFromRows(rawRows);
        return {
          authorized: true,
          available: true,
          unavailableReason: null,
          collectionRevision: computeCollectionRevision(candidates),
          candidates,
        };
      } catch {
        return {
          authorized: true,
          available: false,
          unavailableReason: 'collection_unavailable',
          collectionRevision: null,
          candidates: [],
        };
      } finally {
        try {
          db?.close();
        } catch {
          // ignore
        }
      }
    },
  };
}

/**
 * In-memory synthetic collection provider for isolated tests and dev-harness.
 * Enforces identical member authorization and real `media-planner.ts` rules with zero disk mutation.
 */
export function createInMemoryCollectionTapeProvider(options: {
  authorizedMemberIds: ReadonlySet<string>;
  getRows: (datasetId: string, memberId: string) => readonly CollectionTapeRawSkuRow[] | null;
}): MobileOneCollectionTapeStockProvider {
  return {
    async readSnapshot(datasetId: string, memberId: string): Promise<MobileOneCollectionTapeStockSnapshot> {
      if (!options.authorizedMemberIds.has(memberId)) {
        return {
          authorized: false,
          available: false,
          unavailableReason: 'not_authorized',
          collectionRevision: null,
          candidates: [],
        };
      }
      const rows = options.getRows(datasetId, memberId);
      if (rows === null) {
        return {
          authorized: true,
          available: false,
          unavailableReason: 'collection_unavailable',
          collectionRevision: null,
          candidates: [],
        };
      }
      const candidates = buildCollectionTapeCandidatesFromRows(rows);
      return {
        authorized: true,
        available: true,
        unavailableReason: null,
        collectionRevision: computeCollectionRevision(candidates),
        candidates,
      };
    },
  };
}
