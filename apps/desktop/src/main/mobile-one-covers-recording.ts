import { createHash, randomUUID } from 'node:crypto';
import {
  MOBILE_CODEC_LIMITS,
  MOBILE_ONE_BATCH4_CONTRACT_VERSION,
  MOBILE_ONE_LIMITS,
  MOBILE_ONE_PATH_PREFIX,
  isMobileOneCoverDesignUpsertRequest,
  isMobileOneRecordingDraftRequest,
  isMobileOneRecordingPlanPreviewRequest,
  isValidMobileOneTapeLengthMinutes,
  parseMobileJson,
  type MobileHeaderPairs,
  type MobileOneCollectionTapesResponse,
  type MobileOneCoverDesignUpsertResponse,
  type MobileOneCoverDesignsResponse,
  type MobileOneCoverTargetKind,
  type MobileOneErrorCode,
  type MobileOnePhysicalTapeDetailResponse,
  type MobileOnePhysicalTapePrintVersion,
  type MobileOnePhysicalTapeRecord,
  type MobileOnePhysicalTapeSide,
  type MobileOnePhysicalTapesResponse,
  type MobileOneRecordingDraftRecord,
  type MobileOneRecordingDraftResponse,
  type MobileOneRecordingDraftsResponse,
  type MobileOneRecordingPlanPreviewResponse,
} from '@music-bridge/contracts';
import {
  planOneRecordingDraft,
  renderOneDeterministicPng,
  resolveOneCoverDesignWithArtwork,
  type MobileOneResolvedArtworkAsset,
  type OneDraftResolvedCatalogTrack,
} from '../../../../packages/bridge-core/src/mobile/one-batch4-assets.js';
import {
  onePayloadHash,
  type OneDeviceScope,
  type OneSyncStore,
} from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';
import {
  filterAndPaginateCollectionTapes,
  type MobileOneCollectionTapeStockProvider,
} from '../../../../packages/bridge-core/src/mobile/one-tape-collection-service.js';
import type { MobileOneBackendReply, MobileOnePort } from './mobile-one-backend.js';
import type { MobileOnePhysicalTapeArchiveBridge } from './mobile-one-recording-bridge.js';

export const COVER_DESIGNS_PATH = `${MOBILE_ONE_PATH_PREFIX}/covers/designs`;
export const COVER_DESIGN_ASSET_RE = /^\/mobile\/v1\/one\/covers\/designs\/([^/]+)\/asset$/u;
export const COLLECTION_TAPES_PATH = `${MOBILE_ONE_PATH_PREFIX}/collection/tapes`;
export const RECORDING_PLAN_PREVIEW_PATH = `${MOBILE_ONE_PATH_PREFIX}/recording/plan/preview`;
export const RECORDING_DRAFTS_PATH = `${MOBILE_ONE_PATH_PREFIX}/recording/drafts`;
export const RECORDING_DRAFT_ID_RE = /^\/mobile\/v1\/one\/recording\/drafts\/([^/]+)$/u;
export const PHYSICAL_TAPES_PATH = `${MOBILE_ONE_PATH_PREFIX}/physical/tapes`;
export const PHYSICAL_TAPE_ID_RE = /^\/mobile\/v1\/one\/physical\/tapes\/([^/]+)$/u;
export const PHYSICAL_TAPE_JCARD_RE = /^\/mobile\/v1\/one\/physical\/tapes\/([^/]+)\/jcard$/u;

export const MOBILE_ONE_COVER_UPSERT_JSON_MAX_BYTES = 1024 * 1024;

export function isBatch4MobileOneRequest(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return (
      pathname === COVER_DESIGNS_PATH ||
      pathname === COLLECTION_TAPES_PATH ||
      pathname === RECORDING_DRAFTS_PATH ||
      pathname === PHYSICAL_TAPES_PATH ||
      COVER_DESIGN_ASSET_RE.test(pathname) ||
      RECORDING_DRAFT_ID_RE.test(pathname) ||
      PHYSICAL_TAPE_ID_RE.test(pathname) ||
      PHYSICAL_TAPE_JCARD_RE.test(pathname)
    );
  }
  if (method === 'POST') {
    return (
      pathname === COVER_DESIGNS_PATH ||
      pathname === RECORDING_PLAN_PREVIEW_PATH ||
      pathname === RECORDING_DRAFTS_PATH
    );
  }
  return false;
}

export type MobileOneBackendCoverArtworkResolver = (
  input: {
    readonly datasetId: string;
    readonly memberId: string;
    readonly artworkId: string;
    readonly albumId?: string | null;
  },
  signal: AbortSignal,
) => Promise<MobileOneResolvedArtworkAsset | null>;

export interface Batch4DispatchContext {
  readonly method: string;
  readonly path: string;
  readonly query: Map<string, string>;
  readonly headers: MobileHeaderPairs;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
  readonly datasetId: string;
  readonly boundMemberId: string;
  readonly memberScope: string;
  readonly callerScope: OneDeviceScope;
  readonly store: OneSyncStore;
  readonly port: MobileOnePort;
  readonly physicalArchiveBridge?: MobileOnePhysicalTapeArchiveBridge;
  readonly collectionStockProvider?: MobileOneCollectionTapeStockProvider;
  readonly coverArtworkResolver?: MobileOneBackendCoverArtworkResolver;
  readonly beforeSend: () => Promise<void>;
  readonly requireIdempotencyKey: (headers: MobileHeaderPairs) => string;
  readonly encodeJson: (
    status: number,
    value: unknown,
    extraHeaders?: MobileHeaderPairs,
    beforeSend?: () => Promise<void>,
  ) => Extract<MobileOneBackendReply, { kind: 'json' }>;
  readonly encodeBinary: (
    status: number,
    contentType: string,
    body: Uint8Array,
    extraHeaders?: MobileHeaderPairs,
    beforeSend?: () => Promise<void>,
  ) => Extract<MobileOneBackendReply, { kind: 'binary' }>;
  readonly encodeError: (
    status: number,
    code: MobileOneErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      retryAfterMs?: number;
      detail?: Record<string, string | number | boolean | null>;
      extraHeaders?: MobileHeaderPairs;
    },
  ) => Extract<MobileOneBackendReply, { kind: 'json' }>;
}

async function hydratePhysicalTapeProvenance(
  datasetId: string,
  tape: MobileOnePhysicalTapeRecord,
  port: MobileOnePort,
  signal: AbortSignal,
): Promise<MobileOnePhysicalTapeRecord> {
  const trackIds = [...new Set(tape.sides.flatMap((s) => s.tracks.map((tr) => tr.trackId)))];
  if (trackIds.length === 0) return tape;
  const found = await port.findTracksByIds(datasetId, trackIds, signal);
  const byId = new Map(found.map((t) => [t.trackId, t]));
  const sides: MobileOnePhysicalTapeSide[] = tape.sides.map((side) => ({
    ...side,
    tracks: side.tracks.map((tr) => {
      const live = byId.get(tr.trackId);
      let sourceStatus: 'available_exact' | 'version_changed' | 'source_missing';
      if (!live || !live.available) {
        sourceStatus = 'source_missing';
      } else if (live.versionId === tr.versionId && live.contentRevision === tr.contentRevision) {
        sourceStatus = 'available_exact';
      } else {
        sourceStatus = 'version_changed';
      }
      return { ...tr, sourceStatus };
    }),
  }));
  return { ...tape, immutableArchive: true, sides };
}

function computePhysicalShelfRevision(tapes: readonly MobileOnePhysicalTapeRecord[]): string {
  const h = createHash('sha256');
  for (const t of tapes) {
    h.update(
      [
        t.physicalId,
        t.recordingArchiveId,
        String(t.recordedAtMs),
        String(t.updatedAtMs),
        t.printStatus ?? (t.currentPrint ? 'printed' : 'unprinted'),
        t.currentPrint ? `${t.currentPrint.printRevision}:${t.currentPrint.previewSha256 ?? ''}:${t.currentPrint.pdfSha256 ?? ''}` : 'unprinted',
      ].join('|'),
    );
    h.update('\n');
  }
  return `ps:${h.digest('hex').slice(0, 16)}`;
}

export async function dispatchBatch4OneRoute(ctx: Batch4DispatchContext): Promise<MobileOneBackendReply | null> {
  const {
    method,
    path: pathname,
    query: q,
    headers,
    body,
    signal,
    datasetId,
    boundMemberId,
    memberScope,
    callerScope,
    store,
    port,
    physicalArchiveBridge,
    collectionStockProvider,
    coverArtworkResolver,
    beforeSend,
    requireIdempotencyKey,
    encodeJson,
    encodeBinary,
    encodeError,
  } = ctx;

  // 41. GET /mobile/v1/one/collection/tapes (C17 — strictly read-only, paginated, revision-checked "我的磁带" stock)
  if (method === 'GET' && pathname === COLLECTION_TAPES_PATH) {
    const rawFormat = q.get('format');
    if (rawFormat !== undefined && rawFormat !== 'cassette' && rawFormat !== 'dat') {
      return encodeError(400, 'INVALID_REQUEST', 'format 必须为 cassette 或 dat。');
    }
    const rawLength = q.get('lengthMinutes');
    let lengthFilter: number | 'unknown' | undefined;
    if (rawLength !== undefined) {
      if (rawLength === 'unknown') {
        lengthFilter = 'unknown';
      } else {
        const parsedLen = Number(rawLength);
        if (!isValidMobileOneTapeLengthMinutes(parsedLen)) {
          return encodeError(400, 'INVALID_REQUEST', 'lengthMinutes 必须为 1..360 的整数或 unknown。');
        }
        lengthFilter = parsedLen;
      }
    }
    const modelIdFilter = q.get('modelId')?.trim() || undefined;
    const textQuery = q.get('query')?.trim() || undefined;
    if (textQuery && textQuery.length > 120) {
      return encodeError(400, 'INVALID_REQUEST', 'query 长度超出 120 字符限制。');
    }
    const rawOnlyAvail = q.get('onlyAvailableBlank');
    if (rawOnlyAvail !== undefined && rawOnlyAvail !== 'true' && rawOnlyAvail !== 'false') {
      return encodeError(400, 'INVALID_REQUEST', 'onlyAvailableBlank 必须为 true 或 false。');
    }
    const onlyAvailableBlank = rawOnlyAvail === 'true';

    const rawLimit = q.get('limit');
    const limit = rawLimit === undefined ? 25 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxCollectionTapesPageSize) {
      return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxCollectionTapesPageSize} 之间。`);
    }

    const snapshot = collectionStockProvider
      ? await collectionStockProvider.readSnapshot(datasetId, boundMemberId, signal)
      : {
          authorized: true,
          available: false,
          unavailableReason: 'collection_unavailable' as const,
          collectionRevision: null,
          candidates: [],
        };

    let offset = Number(q.get('offset') ?? 0);
    const rawCursor = q.get('cursor');
    if (rawCursor !== undefined) {
      if (!rawCursor.startsWith('ct1:') || rawCursor.length > 512) {
        return encodeError(400, 'INVALID_REQUEST', '收藏磁带分页游标格式无效。');
      }
      try {
        const dec = JSON.parse(Buffer.from(rawCursor.slice(4), 'base64url').toString('utf8')) as {
          ds?: string;
          ms?: string;
          rev?: string | null;
          f?: string | null;
          l?: number | 'unknown' | null;
          m?: string | null;
          q?: string | null;
          av?: boolean;
          o?: number;
        };
        if (dec.ds !== datasetId) return encodeError(409, 'SOURCE_CHANGED', '收藏磁带游标数据集已变更。');
        if (dec.ms !== memberScope) return encodeError(409, 'MEMBER_BINDING_CHANGED', '收藏磁带游标成员已变更。');
        if (dec.rev !== snapshot.collectionRevision) {
          return encodeError(409, 'COLLECTION_CURSOR_EXPIRED', '收藏库存已变化，请重新从首页拉取候选列表。', {
            retryable: true,
            detail: { currentCollectionRevision: snapshot.collectionRevision },
          });
        }
        if (
          (dec.f ?? null) !== (rawFormat ?? null) ||
          (dec.l ?? null) !== (lengthFilter ?? null) ||
          (dec.m ?? null) !== (modelIdFilter ?? null) ||
          (dec.q ?? null) !== (textQuery ?? null) ||
          Boolean(dec.av) !== onlyAvailableBlank
        ) {
          return encodeError(400, 'INVALID_REQUEST', '收藏磁带分页游标与当前筛选条件不匹配。');
        }
        if (typeof dec.o !== 'number' || !Number.isSafeInteger(dec.o) || dec.o < 0) {
          return encodeError(400, 'INVALID_REQUEST', '收藏磁带游标偏移无效。');
        }
        offset = dec.o;
      } catch {
        return encodeError(400, 'INVALID_REQUEST', '收藏磁带游标解码失败。');
      }
    } else if (!Number.isSafeInteger(offset) || offset < 0) {
      return encodeError(400, 'INVALID_REQUEST', 'offset 必须为非负整数。');
    }

    const paged = filterAndPaginateCollectionTapes(snapshot, {
      ...(rawFormat ? { format: rawFormat } : {}),
      ...(lengthFilter !== undefined ? { lengthMinutes: lengthFilter } : {}),
      ...(modelIdFilter ? { modelId: modelIdFilter } : {}),
      ...(textQuery ? { query: textQuery } : {}),
      onlyAvailableBlank,
      offset,
      limit,
    });
    const nextCursor = paged.hasMore
      ? `ct1:${Buffer.from(
          JSON.stringify({
            ds: datasetId,
            ms: memberScope,
            rev: snapshot.collectionRevision,
            f: rawFormat ?? null,
            l: lengthFilter ?? null,
            m: modelIdFilter ?? null,
            q: textQuery ?? null,
            av: onlyAvailableBlank,
            o: offset + paged.items.length,
          }),
          'utf8',
        ).toString('base64url')}`
      : null;

    const response: MobileOneCollectionTapesResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      collectionAuthorized: snapshot.authorized,
      collectionAvailable: snapshot.available,
      unavailableReason: snapshot.unavailableReason,
      collectionRevision: snapshot.collectionRevision,
      availableLengths: paged.availableLengths,
      ownedLengths: paged.ownedLengths,
      total: paged.total,
      nextCursor,
      items: paged.items,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 42. POST /mobile/v1/one/recording/plan/preview (C17 — pure read-only trial layout, zero stock/DB mutation!)
  if (method === 'POST' && pathname === RECORDING_PLAN_PREVIEW_PATH) {
    const parsed = parseMobileJson(body, MOBILE_CODEC_LIMITS, 'request');
    if (!parsed.ok || !isMobileOneRecordingPlanPreviewRequest(parsed.value)) {
      return encodeError(400, 'INVALID_REQUEST', '试排请求参数无效（支持 1..360 整数分钟或空值自动建议）。');
    }
    const req = parsed.value;
    const uniqueTrackIds = [...new Set(req.tracks.map((t) => t.trackId))];
    const [foundTracks, collectionSnapshot] = await Promise.all([
      uniqueTrackIds.length ? port.findTracksByIds(datasetId, uniqueTrackIds, signal) : Promise.resolve([]),
      collectionStockProvider
        ? collectionStockProvider.readSnapshot(datasetId, boundMemberId, signal).catch(() => null)
        : Promise.resolve(null),
    ]);
    const catalogMap = new Map<string, OneDraftResolvedCatalogTrack>(
      foundTracks.map((t) => [
        t.trackId,
        {
          source: t.source,
          trackId: t.trackId,
          versionId: t.versionId,
          contentRevision: t.contentRevision,
          title: t.title,
          artists: t.artists,
          durationMs: t.durationMs,
          available: t.available,
        },
      ]),
    );
    const planned = planOneRecordingDraft(req, catalogMap, collectionSnapshot);
    const response: MobileOneRecordingPlanPreviewResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      format: req.format,
      tapeLengthMinutes: planned.requestedTapeLengthMinutes,
      lengthSelectionMode: planned.lengthSelectionMode,
      preferredCollection: req.preferredCollection ?? null,
      defaultGapMs: req.defaultGapMs ?? 2_000,
      leadInMs: req.leadInMs ?? 0,
      tailMs: req.tailMs ?? 0,
      plan: planned.plan,
      tracks: planned.tracks,
      executionStarted: false,
      stockMutated: false,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 31. GET /mobile/v1/one/covers/designs (MO-10)
  if (method === 'GET' && pathname === COVER_DESIGNS_PATH) {
    const rawTargetKind = q.get('targetKind');
    if (
      rawTargetKind !== undefined &&
      rawTargetKind !== 'tape_session' &&
      rawTargetKind !== 'playlist' &&
      rawTargetKind !== 'recording_draft' &&
      rawTargetKind !== 'physical_tape'
    ) {
      return encodeError(400, 'INVALID_REQUEST', 'targetKind 参数无效。');
    }
    const targetId = q.get('targetId');
    const rawLimit = q.get('limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return encodeError(400, 'INVALID_REQUEST', 'limit 必须在 1..100 之间。');
    }
    const items = store.listCoverDesigns(datasetId, boundMemberId, {
      ...(rawTargetKind ? { targetKind: rawTargetKind as MobileOneCoverTargetKind } : {}),
      ...(targetId ? { targetId } : {}),
      limit,
    });
    const response: MobileOneCoverDesignsResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      items,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 32. POST /mobile/v1/one/covers/designs (MO-10 — real artwork resolution + strict VA/artist/typography rules)
  if (method === 'POST' && pathname === COVER_DESIGNS_PATH) {
    const opKey = requireIdempotencyKey(headers);
    if (body.byteLength > MOBILE_ONE_COVER_UPSERT_JSON_MAX_BYTES) {
      return encodeError(400, 'INVALID_REQUEST', '封面设计请求体超出 1 MiB 上限。');
    }
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      return encodeError(400, 'INVALID_REQUEST', '封面设计请求不是合法 UTF-8 JSON。');
    }
    if (!isMobileOneCoverDesignUpsertRequest(rawJson)) {
      return encodeError(400, 'INVALID_REQUEST', '封面设计请求参数无效。');
    }
    const req = rawJson;
    const reqHash = onePayloadHash(['covers.designs.upsert', req]);
    const priorOp = store.getOperationReceipt(callerScope, `cover.design:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的封面设计请求。');
      }
      return encodeJson(priorOp.statusCode, { ...JSON.parse(priorOp.responseJson), replayed: true }, [], beforeSend);
    }

    let resolved: Awaited<ReturnType<typeof resolveOneCoverDesignWithArtwork>>;
    try {
      resolved = await resolveOneCoverDesignWithArtwork(
        req,
        coverArtworkResolver
          ? (artInput) =>
              coverArtworkResolver(
                {
                  datasetId,
                  memberId: boundMemberId,
                  artworkId: artInput.artworkId,
                  albumId: artInput.albumId ?? null,
                },
                signal,
              )
          : undefined,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : '封面设计输入校验失败。';
      return encodeError(400, 'INVALID_REQUEST', msg);
    }

    const saved = store.saveCoverDesignVersion(datasetId, boundMemberId, {
      ...(req.designId !== undefined ? { designId: req.designId } : { designId: `cv:${randomUUID()}` }),
      targetKind: req.targetKind,
      targetId: req.targetId,
      strategy: resolved.strategy,
      primaryTitle: resolved.primaryTitle,
      subtitle: resolved.subtitle,
      spineText: resolved.spineText,
      paletteHex: resolved.paletteHex,
      patternId: resolved.patternId,
      assetContentType: resolved.assetContentType,
      assetSha256: resolved.assetSha256,
      assetBytes: resolved.assetBytes,
      artworkSource: resolved.artworkSource,
      resolvedArtworkId: resolved.resolvedArtworkId,
      fallbackReason: resolved.fallbackReason,
    });

    const response: MobileOneCoverDesignUpsertResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      operationId: opKey,
      replayed: false,
      design: saved,
    };
    store.saveOperationReceipt(callerScope, `cover.design:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  // 33. GET /mobile/v1/one/covers/designs/:designId/asset (MO-10 — bounded PNG/JPEG cover/spine/label)
  const coverAssetMatch = method === 'GET' ? COVER_DESIGN_ASSET_RE.exec(pathname) : null;
  if (coverAssetMatch) {
    const designId = decodeURIComponent(coverAssetMatch[1]!);
    const rawVariant = q.get('variant') ?? 'cover';
    if (rawVariant !== 'cover' && rawVariant !== 'spine' && rawVariant !== 'label') {
      return encodeError(400, 'INVALID_REQUEST', 'variant 必须为 cover、spine 或 label。');
    }
    const rawVer = q.get('version');
    let version: number | undefined;
    if (rawVer !== undefined) {
      const parsedVer = Number(rawVer);
      if (!Number.isSafeInteger(parsedVer) || parsedVer < 1) {
        return encodeError(400, 'INVALID_REQUEST', 'version 必须为正整数。');
      }
      version = parsedVer;
    }

    const stored = store.getCoverDesignAsset(datasetId, boundMemberId, designId, version);
    if (!stored) {
      return encodeError(404, 'COVER_DESIGN_NOT_FOUND', '未找到对应的封面设计版本。');
    }

    if (rawVariant === 'cover') {
      return encodeBinary(
        200,
        stored.contentType,
        stored.bytes,
        [
          ['ETag', `"sha256:${stored.sha256}"`],
          ['X-Mousa-Design-Version', String(stored.designVersion)],
          ['X-Mousa-Asset-Variant', 'cover'],
        ],
        beforeSend,
      );
    }

    const rendered = renderOneDeterministicPng({
      width: rawVariant === 'spine' ? 48 : 192,
      height: rawVariant === 'spine' ? 160 : 72,
      paletteHex: stored.paletteHex,
      variant: rawVariant,
      seed: `${designId}:v${stored.designVersion}:${stored.sha256}`,
    });
    return encodeBinary(
      200,
      rendered.contentType,
      rendered.bytes,
      [
        ['ETag', `"sha256:${rendered.sha256}"`],
        ['X-Mousa-Design-Version', String(stored.designVersion)],
        ['X-Mousa-Asset-Variant', rawVariant],
      ],
      beforeSend,
    );
  }

  // 34. POST /mobile/v1/one/recording/drafts (MO-11 — 1..360 + auto-suggest + collection stock hints, NEVER reserves or starts!)
  if (method === 'POST' && pathname === RECORDING_DRAFTS_PATH) {
    const opKey = requireIdempotencyKey(headers);
    const parsed = parseMobileJson(body, MOBILE_CODEC_LIMITS, 'request');
    if (!parsed.ok || !isMobileOneRecordingDraftRequest(parsed.value)) {
      return encodeError(400, 'INVALID_REQUEST', '录音草稿请求参数无效（带长须为 1..360 整数或空值自动建议）。');
    }
    const req = parsed.value;
    const reqHash = onePayloadHash(['recording.drafts.create', req]);
    const priorOp = store.getOperationReceipt(callerScope, `rec.draft:${opKey}`);
    if (priorOp) {
      if (priorOp.payloadHash !== reqHash) {
        return encodeError(409, 'IDEMPOTENCY_CONFLICT', '同一操作键对应不同的录音草稿请求。');
      }
      const priorParsed = JSON.parse(priorOp.responseJson) as Record<string, unknown>;
      return encodeJson(
        priorOp.statusCode,
        priorOp.statusCode === 200 ? { ...priorParsed, replayed: true } : priorParsed,
        [],
        beforeSend,
      );
    }

    const uniqueTrackIds = [...new Set(req.tracks.map((t) => t.trackId))];
    const [foundTracks, collectionSnapshot] = await Promise.all([
      uniqueTrackIds.length ? port.findTracksByIds(datasetId, uniqueTrackIds, signal) : Promise.resolve([]),
      collectionStockProvider
        ? collectionStockProvider.readSnapshot(datasetId, boundMemberId, signal).catch(() => null)
        : Promise.resolve(null),
    ]);
    const catalogMap = new Map<string, OneDraftResolvedCatalogTrack>(
      foundTracks.map((t) => [
        t.trackId,
        {
          source: t.source,
          trackId: t.trackId,
          versionId: t.versionId,
          contentRevision: t.contentRevision,
          title: t.title,
          artists: t.artists,
          durationMs: t.durationMs,
          available: t.available,
        },
      ]),
    );

    const planned = planOneRecordingDraft(req, catalogMap, collectionSnapshot);

    // On submit_for_recording with side overflow: strictly reject with 409 DRAFT_OVERFLOW; NEVER truncate, reorder, or mutate tapeLength!
    if (req.mode === 'submit_for_recording' && planned.plan.fit === 'overflow') {
      const recLen = planned.plan.recommendedTapeLengthMinutes;
      const errBody = {
        code: 'DRAFT_OVERFLOW' as const,
        message: recLen
          ? `按当前曲序分面将超出目标磁带单面容量，请调整曲目或换用更长带长（建议 C${recLen}），禁止静默截短或换序。`
          : '按当前曲序分面将超出目标磁带单面容量，请调整曲目或拆盘，禁止静默截短或换序。',
        retryable: false,
        detail: {
          recommendedTapeLengthMinutes: recLen,
          recommendationBasis: planned.plan.recommendationBasis ?? null,
          canRecordWithCurrentStock: Boolean(planned.plan.canRecordWithCurrentStock),
          format: req.format,
          tapeLengthMinutes: planned.requestedTapeLengthMinutes,
          splitMode: planned.plan.splitMode ?? 'auto',
          splitAfter: planned.plan.splitAfter,
        },
      };
      store.saveOperationReceipt(callerScope, `rec.draft:${opKey}`, reqHash, 409, errBody);
      return encodeError(409, 'DRAFT_OVERFLOW', errBody.message, { detail: errBody.detail });
    }

    const nowMs = Date.now();
    const existingDraft = req.draftId ? store.getRecordingDraft(datasetId, boundMemberId, req.draftId) : null;
    const draftId = req.draftId ?? `dr:${randomUUID()}`;
    const status: MobileOneRecordingDraftRecord['status'] =
      req.mode === 'save_draft'
        ? 'draft_saved'
        : planned.plan.fit === 'fits'
          ? 'submitted_pending_mac'
          : 'needs_replan';

    const record: MobileOneRecordingDraftRecord = {
      draftId,
      status,
      mode: req.mode,
      title: req.title.trim(),
      sourcePlaylistId: req.sourcePlaylistId ?? null,
      sourcePlaylistRevision: req.sourcePlaylistRevision ?? null,
      sourceTapeSessionId: req.sourceTapeSessionId ?? null,
      coverDesignId: req.coverDesignId ?? null,
      format: req.format,
      // Strictly preserve exact user-chosen integer 1..360 or null (auto-suggest) — NEVER replace with a default!
      tapeLengthMinutes: planned.requestedTapeLengthMinutes,
      lengthSelectionMode: planned.lengthSelectionMode,
      ...(req.preferredCollection !== undefined ? { preferredCollection: req.preferredCollection } : {}),
      defaultGapMs: req.defaultGapMs ?? 2_000,
      leadInMs: req.leadInMs ?? 0,
      tailMs: req.tailMs ?? 0,
      plan: planned.plan,
      tracks: planned.tracks,
      // Strictly never auto-starts real recording, reserves stock, or opens audio/deck hardware!
      executionStarted: false,
      createdAtMs: existingDraft?.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
    };

    const saved = store.saveRecordingDraft(datasetId, boundMemberId, record);
    const response: MobileOneRecordingDraftResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      operationId: opKey,
      replayed: false,
      draft: saved,
    };
    store.saveOperationReceipt(callerScope, `rec.draft:${opKey}`, reqHash, 200, response);
    return encodeJson(200, response, [], beforeSend);
  }

  // 35. GET /mobile/v1/one/recording/drafts (MO-11)
  if (method === 'GET' && pathname === RECORDING_DRAFTS_PATH) {
    const rawLimit = q.get('limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return encodeError(400, 'INVALID_REQUEST', 'limit 必须在 1..100 之间。');
    }
    const items = store.listRecordingDrafts(datasetId, boundMemberId, limit);
    const response: MobileOneRecordingDraftsResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      items,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 36. GET /mobile/v1/one/recording/drafts/:draftId (MO-11)
  const draftIdMatch = method === 'GET' ? RECORDING_DRAFT_ID_RE.exec(pathname) : null;
  if (draftIdMatch) {
    const draftId = decodeURIComponent(draftIdMatch[1]!);
    const draft = store.getRecordingDraft(datasetId, boundMemberId, draftId);
    if (!draft) {
      return encodeError(404, 'DRAFT_NOT_FOUND', '未找到对应的录音草稿。');
    }
    const response: MobileOneRecordingDraftResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      operationId: `read:${draftId}`,
      replayed: false,
      draft,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 37. GET /mobile/v1/one/physical/tapes (MO-12 — complete un-truncated merged pagination + shelfRevision cursor guard)
  if (method === 'GET' && pathname === PHYSICAL_TAPES_PATH) {
    const rawSince = q.get('sinceUpdatedAt');
    let sinceUpdatedAt: number | undefined;
    if (rawSince !== undefined) {
      const parsedSince = Number(rawSince);
      if (!Number.isSafeInteger(parsedSince) || parsedSince < 0) {
        return encodeError(400, 'INVALID_REQUEST', 'sinceUpdatedAt 必须为非负整数。');
      }
      sinceUpdatedAt = parsedSince;
    }
    const rawLimit = q.get('limit');
    const limit = rawLimit === undefined ? 25 : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MOBILE_ONE_LIMITS.maxPhysicalTapesPageSize) {
      return encodeError(400, 'INVALID_REQUEST', `limit 必须在 1..${MOBILE_ONE_LIMITS.maxPhysicalTapesPageSize} 之间。`);
    }

    // Fail-closed: if real archive bridge fails or aborts, return retryable 503 instead of empty list!
    let realTapes: MobileOnePhysicalTapeRecord[] = [];
    if (physicalArchiveBridge) {
      try {
        realTapes = await physicalArchiveBridge.listRealTapes(datasetId, boundMemberId, signal);
      } catch {
        return encodeError(503, 'RELAY_UNAVAILABLE', '实录实体带档案库暂时不可用，已中止本次分页以防止误清空。', {
          retryable: true,
        });
      }
    }

    const storeAll = store.listAllPhysicalTapes(datasetId, boundMemberId, {
      ...(sinceUpdatedAt !== undefined ? { sinceUpdatedAt } : {}),
    });

    // Merge sidecar + read-only real Mac recording archives (deduplicated by physicalId; strictly member-scoped)
    const mergedById = new Map<string, MobileOnePhysicalTapeRecord>();
    for (const rt of realTapes) {
      if (sinceUpdatedAt === undefined || rt.updatedAtMs > sinceUpdatedAt) {
        mergedById.set(rt.physicalId, rt);
      }
    }
    for (const st of storeAll) {
      mergedById.set(st.physicalId, st);
    }
    const mergedSorted = [...mergedById.values()].sort(
      (a, b) => b.recordedAtMs - a.recordedAtMs || a.physicalId.localeCompare(b.physicalId),
    );
    const shelfRevision = computePhysicalShelfRevision(mergedSorted);

    let offset = Number(q.get('offset') ?? 0);
    const rawCursor = q.get('cursor');
    if (rawCursor !== undefined) {
      if (!rawCursor.startsWith('pt1:') || rawCursor.length > 512) {
        return encodeError(400, 'INVALID_REQUEST', '实体带架分页游标格式无效。');
      }
      try {
        const dec = JSON.parse(Buffer.from(rawCursor.slice(4), 'base64url').toString('utf8')) as {
          ds?: string;
          ms?: string;
          rev?: string;
          since?: number | null;
          o?: number;
        };
        if (dec.ds !== datasetId) return encodeError(409, 'SOURCE_CHANGED', '实体带架游标数据集已变更。');
        if (dec.ms !== memberScope) return encodeError(409, 'MEMBER_BINDING_CHANGED', '实体带架游标成员已变更。');
        if (dec.since !== undefined && (dec.since ?? null) !== (sinceUpdatedAt ?? null)) {
          return encodeError(400, 'INVALID_REQUEST', '实体带架游标与当前 sinceUpdatedAt 条件不匹配。');
        }
        if (dec.rev !== undefined && dec.rev !== shelfRevision) {
          return encodeError(409, 'PHYSICAL_SHELF_CURSOR_EXPIRED', '实体带架快照已变化，请从首页重新分页以保持完整一致。', {
            retryable: true,
            detail: { currentShelfRevision: shelfRevision },
          });
        }
        if (typeof dec.o !== 'number' || !Number.isSafeInteger(dec.o) || dec.o < 0) {
          return encodeError(400, 'INVALID_REQUEST', '实体带架游标偏移无效。');
        }
        offset = dec.o;
      } catch {
        return encodeError(400, 'INVALID_REQUEST', '实体带架游标解码失败。');
      }
    } else if (!Number.isSafeInteger(offset) || offset < 0) {
      return encodeError(400, 'INVALID_REQUEST', 'offset 必须为非负整数。');
    }

    const pageSlice = mergedSorted.slice(offset, offset + limit);
    const hydrated = await Promise.all(pageSlice.map((t) => hydratePhysicalTapeProvenance(datasetId, t, port, signal)));
    const hasMore = offset + hydrated.length < mergedSorted.length;
    const nextCursor = hasMore
      ? `pt1:${Buffer.from(
          JSON.stringify({
            ds: datasetId,
            ms: memberScope,
            rev: shelfRevision,
            since: sinceUpdatedAt ?? null,
            o: offset + hydrated.length,
          }),
          'utf8',
        ).toString('base64url')}`
      : null;
    const response: MobileOnePhysicalTapesResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      shelfRevision,
      total: mergedSorted.length,
      nextCursor,
      items: hydrated,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 38. GET /mobile/v1/one/physical/tapes/:physicalId (MO-12)
  const physicalIdMatch = method === 'GET' ? PHYSICAL_TAPE_ID_RE.exec(pathname) : null;
  if (physicalIdMatch) {
    const physicalId = decodeURIComponent(physicalIdMatch[1]!);
    let tape = store.getPhysicalTape(datasetId, boundMemberId, physicalId);
    if (!tape && physicalArchiveBridge) {
      try {
        tape = await physicalArchiveBridge.getRealTape(datasetId, boundMemberId, physicalId, signal);
      } catch {
        return encodeError(503, 'RELAY_UNAVAILABLE', '实录实体带档案库暂时不可用。', { retryable: true });
      }
    }
    if (!tape) {
      return encodeError(404, 'PHYSICAL_TAPE_NOT_FOUND', '未找到对应的实体实录磁带。');
    }
    const hydrated = await hydratePhysicalTapeProvenance(datasetId, tape, port, signal);
    const response: MobileOnePhysicalTapeDetailResponse = {
      contractVersion: MOBILE_ONE_BATCH4_CONTRACT_VERSION,
      datasetId,
      memberScope,
      tape: hydrated,
    };
    return encodeJson(200, response, [], beforeSend);
  }

  // 39. GET /mobile/v1/one/physical/tapes/:physicalId/jcard (MO-12 — verified stored/archived J-Card asset ONLY; NEVER fabricates mismatched preview!)
  const jcardMatch = method === 'GET' ? PHYSICAL_TAPE_JCARD_RE.exec(pathname) : null;
  if (jcardMatch) {
    const physicalId = decodeURIComponent(jcardMatch[1]!);
    const rawVariant = q.get('variant') ?? 'thumbnail';
    if (rawVariant !== 'front' && rawVariant !== 'spine' && rawVariant !== 'inside' && rawVariant !== 'thumbnail') {
      return encodeError(400, 'INVALID_REQUEST', 'variant 必须为 front、spine、inside 或 thumbnail。');
    }
    const storeTape = store.getPhysicalTape(datasetId, boundMemberId, physicalId);
    let realTape: MobileOnePhysicalTapeRecord | null = null;
    if (!storeTape && physicalArchiveBridge) {
      try {
        realTape = await physicalArchiveBridge.getRealTape(datasetId, boundMemberId, physicalId, signal);
      } catch {
        return encodeError(503, 'RELAY_UNAVAILABLE', '实录实体带档案库暂时不可用。', { retryable: true });
      }
    }
    const tape = storeTape ?? realTape;
    if (!tape) {
      return encodeError(404, 'PHYSICAL_TAPE_NOT_FOUND', '未找到对应的实体实录磁带。');
    }

    if (!tape.currentPrint && tape.printRevisions.length === 0) {
      return encodeError(404, 'JCARD_ASSET_UNAVAILABLE', `实体带 ${physicalId} 尚未进行正式 J-Card 印刷，无可用缩图资产。`, {
        detail: { reason: 'unprinted', physicalId },
      });
    }

    const allRevs: MobileOnePhysicalTapePrintVersion[] = [
      ...(tape.currentPrint ? [tape.currentPrint] : []),
      ...tape.printRevisions.filter((r) => !tape.currentPrint || r.printRevision !== tape.currentPrint.printRevision),
    ];
    let targetPrint: MobileOnePhysicalTapePrintVersion | undefined = tape.currentPrint ?? allRevs[allRevs.length - 1];
    const rawRev = q.get('printRevision');
    if (rawRev !== undefined) {
      const parsedRev = Number(rawRev);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 1) {
        return encodeError(400, 'INVALID_REQUEST', 'printRevision 必须为正整数。');
      }
      targetPrint = allRevs.find((r) => r.printRevision === parsedRev);
      if (!targetPrint) {
        return encodeError(404, 'PHYSICAL_TAPE_NOT_FOUND', `未找到实体带 ${physicalId} 的第 ${parsedRev} 版 J-Card 记录。`);
      }
    }
    if (!targetPrint) {
      return encodeError(404, 'JCARD_ASSET_UNAVAILABLE', `实体带 ${physicalId} 尚未有可用 J-Card 印刷版本。`, {
        detail: { reason: 'unprinted', physicalId },
      });
    }

    const storedAsset = store.getPhysicalTapeAsset(datasetId, boundMemberId, physicalId, targetPrint.printRevision, rawVariant);
    if (storedAsset) {
      const actualSha = createHash('sha256').update(storedAsset.bytes).digest('hex');
      if (rawVariant === 'thumbnail' && targetPrint.previewSha256 && actualSha !== targetPrint.previewSha256) {
        return encodeError(404, 'JCARD_ASSET_UNAVAILABLE', '已存缩图字节摘要与印刷档案 previewSha256 不一致，已拒绝返回失真图像。', {
          detail: { reason: 'digest_mismatch', printRevision: targetPrint.printRevision },
        });
      }
      return encodeBinary(
        200,
        storedAsset.contentType,
        storedAsset.bytes,
        [
          ['ETag', `"sha256:${actualSha}"`],
          ['X-Mousa-Preview-Sha256', actualSha],
          ...(targetPrint.pdfSha256 ? ([['X-Mousa-Pdf-Sha256', targetPrint.pdfSha256]] as MobileHeaderPairs) : []),
          ['X-Mousa-Print-Revision', String(targetPrint.printRevision)],
          ['X-Mousa-Template-Id', targetPrint.templateId],
          ['X-Mousa-Asset-Variant', rawVariant],
        ],
        beforeSend,
      );
    }

    if (realTape && physicalArchiveBridge) {
      const realAsset = await physicalArchiveBridge
        .getRealJCardAsset(
          {
            datasetId,
            memberId: boundMemberId,
            physicalId,
            recordingArchiveId: realTape.recordingArchiveId,
            artifactId: targetPrint.artifactId,
            variant: rawVariant,
          },
          signal,
        )
        .catch(() => null);
      if (realAsset) {
        if (rawVariant === 'thumbnail' && targetPrint.previewSha256 && realAsset.sha256 !== targetPrint.previewSha256) {
          return encodeError(404, 'JCARD_ASSET_UNAVAILABLE', '实录档案缩图字节摘要与 previewSha256 不一致，已拒绝返回。', {
            detail: { reason: 'digest_mismatch', printRevision: targetPrint.printRevision },
          });
        }
        return encodeBinary(
          200,
          realAsset.contentType,
          realAsset.bytes,
          [
            ['ETag', `"sha256:${realAsset.sha256}"`],
            ['X-Mousa-Preview-Sha256', realAsset.sha256],
            ...(targetPrint.pdfSha256 ? ([['X-Mousa-Pdf-Sha256', targetPrint.pdfSha256]] as MobileHeaderPairs) : []),
            ['X-Mousa-Print-Revision', String(targetPrint.printRevision)],
            ['X-Mousa-Template-Id', targetPrint.templateId],
            ['X-Mousa-Asset-Variant', rawVariant],
            ['X-Mousa-Archive-Source', 'real-readonly'],
          ],
          beforeSend,
        );
      }
    }

    // Honest refusal: NEVER fabricate a synthetic PNG whose SHA-256 disagrees with previewSha256!
    return encodeError(404, 'JCARD_ASSET_UNAVAILABLE', `实体带 ${physicalId} 第 ${targetPrint.printRevision} 版暂未提供 ${rawVariant} 缩图资产。`, {
      detail: {
        reason: 'preview_unavailable',
        physicalId,
        printRevision: targetPrint.printRevision,
        variant: rawVariant,
      },
    });
  }

  return null;
}
