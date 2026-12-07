import {
  isCollectionId, isCollectionAddPhotoRequest, mobileCanonicalJson, isSaveReleaseRequest, parseMobileJson, MOBILE_CODEC_LIMITS,
  MAX_COLLECTION_PROGRESS_PAGE_SIZE, MAX_RECORDING_RECORD_PAGE_SIZE,
  type CollectionAddPhotoRequest, type CollectionMutationResult,
  type SaveReleaseRequest, type MusicMutationResult,
  type CollectionFilter, type CollectionModel, type MusicEntry, type MusicFilter,
  type Page, type RecordingRecordDetail, type RecordingRecordSummary, type WantEntryView,
  type MobileHeaderPairs, type MobileJsonValue,
} from '@music-bridge/contracts';
import { MobileServiceError, type MobileAuthService } from '../../../../packages/bridge-core/src/mobile/types.js';

import type { createMobileCassetteCatalog } from './mobile-cassette-catalog.js';

export interface MobileCollectionBackend {
  dispatch(input: {
    method: string;
    path: string;
    query: MobileHeaderPairs;
    headers: MobileHeaderPairs;
    body: Uint8Array;
    accessToken: string | null;
    signal: AbortSignal;
  }): Promise<{ status: number; headers: MobileHeaderPairs; body: Uint8Array; beforeSend?: () => Promise<void> }>;
}

export interface MobileCollectionPort {
  cassettes?: Pick<ReturnType<typeof createMobileCassetteCatalog>, 'purchaseVersions' | 'list' | 'detail' | 'ownedDetail' | 'image'>
    & Partial<Pick<ReturnType<typeof createMobileCassetteCatalog>, 'monograph' | 'pageImage' | 'resolveTapeCovers'>>;
  importPhoto(datasetId: string, request: SaveReleaseRequest): Promise<MusicMutationResult>;
  importTapePhoto?(datasetId: string, request: CollectionAddPhotoRequest): Promise<CollectionMutationResult>;
  listTapes(page: { offset: number; limit: number }, filter?: CollectionFilter): Promise<Page<CollectionModel>>;
  listPhysicalMusic(page: { offset: number; limit: number }, filter?: MusicFilter): Promise<Page<MusicEntry>>;
  listWants(page: { offset: number; limit: number }): Promise<Page<WantEntryView>>;
  listRecordings(page: { offset: number; limit: number }, query?: string): Promise<Page<RecordingRecordSummary>>;
  getRecording(id: string): Promise<RecordingRecordDetail | null>;
}

const TAPES_PATH = '/mobile/v1/collection/tapes';
const CATALOG_PATH = '/mobile/v1/collection/cassette-catalog';
const CASSETTE_READS = new Set([CATALOG_PATH, CATALOG_PATH + '/detail', CATALOG_PATH + '/image', CATALOG_PATH + '/monograph', CATALOG_PATH + '/page-image', TAPES_PATH + '/detail']);
const MUSIC_PATH = '/mobile/v1/collection/music';
const WANTS_PATH = '/mobile/v1/collection/wants';
const RECORDINGS_PATH = '/mobile/v1/collection/recordings';
const RECORDING_DETAIL_RE = /^\/mobile\/v1\/collection\/recordings\/([^/]+)$/u;

export function isMobileCollectionRequest(method: string, pathname: string): boolean {
  if (method === 'POST') return pathname === MUSIC_PATH + '/photo-import' || pathname === TAPES_PATH + '/photo-import';
  if (method !== 'GET') return false;
  return CASSETTE_READS.has(pathname) || pathname === TAPES_PATH
    || pathname === MUSIC_PATH
    || pathname === WANTS_PATH
    || pathname === RECORDINGS_PATH
    || RECORDING_DETAIL_RE.test(pathname);
}

function encodeJsonReply(value: MobileJsonValue, beforeSend: () => Promise<void>) {
  const bytes = new TextEncoder().encode(mobileCanonicalJson(value));
  return {
    status: 200,
    headers: [['Content-Type', 'application/json; charset=utf-8'], ['Content-Length', String(bytes.byteLength)]] as MobileHeaderPairs,
    body: bytes, beforeSend,
  };
}

function parseQueryMap(pairs: MobileHeaderPairs): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of pairs) {
    if (!map.has(k)) map.set(k, v);
  }
  return map;
}

function parsePage(map: Map<string, string>, maxLimit = 50): { offset: number; limit: number } {
  const defaultLimit = Math.min(30, maxLimit);
  const rawOffset = Number(map.get('offset') ?? 0);
  const rawLimit = Number(map.get('limit') ?? defaultLimit);
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, maxLimit) : defaultLimit;
  return { offset, limit };
}

function cleanText(raw: string | undefined, max = 120): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length > max || /[\u0000-\u001f\u007f]/u.test(trimmed)) throw new MobileServiceError(400, 'INVALID_REQUEST');
  return trimmed || undefined;
}

/** 面长使用最终输出回执。逐曲使用执行帧边界或用户确认的 Logic 标记。 */
export function mobileRecordingSides(plan: RecordingRecordDetail['plan']) {
  const metadata = new Map(plan.master.content.tracks.map(track => [track.trackId, track.metadata]));
  return plan.layout.timeline.sides.map(side => {
    const output = plan.execution.audio.find(item => item.recipe.side === side.name);
    if (!output && side.totalFrames !== 0) throw new MobileServiceError(503, 'BUSY');
    const rate = output?.recipe.format.sampleRate ?? plan.layout.timeline.sampleRate;
    const times = new Map<string, number>();
    const render = plan.prepared?.renderTimeline.sides.find(item => item.name === side.name);
    if (render) {
      for (const mark of render.markers) times.set(mark.trackId, (mark.actualEndFrame - mark.actualStartFrame) / render.sampleRate);
    } else if (output) {
      for (const [index, part] of output.recipe.segments.entries()) {
        if (part.kind !== 'source') continue;
        const frames = 'startFrame' in part ? part : 'segments' in output ? output.segments[index] : undefined;
        if (frames) times.set(part.trackId, (frames.endFrame - frames.startFrame) / rate);
      }
    }
    return {
      name: side.name,
      totalSeconds: Math.round((output?.audio.frameCount ?? 0) / rate),
      tracks: side.tracks.map((slot, index) => {
        const meta = metadata.get(slot.trackId), seconds = times.get(slot.trackId);
        if (!meta || seconds === undefined) throw new MobileServiceError(503, 'BUSY');
        return { index: index + 1, title: meta.title, artist: meta.artist ?? '', album: meta.album ?? '', durationSeconds: Math.round(seconds) };
      }),
    };
  });
}

export function createMobileCollectionBackend(options: {
  auth: Pick<MobileAuthService, 'authenticate' | 'assertCurrent'>;
  port: MobileCollectionPort;
  datasetId: string;
  assertCurrent(): void;
}): MobileCollectionBackend {
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      const principal = await options.auth.authenticate(input.accessToken);
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');

      const assertCurrent = async () => {
        await options.auth.assertCurrent(principal);
        options.assertCurrent();
        if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
      };
      const reply = (value: MobileJsonValue) => encodeJsonReply(value, assertCurrent);
      if (principal.datasetId !== options.datasetId) throw new MobileServiceError(409, 'SOURCE_CHANGED');
      if (!isMobileCollectionRequest(input.method, input.path)) throw new MobileServiceError(404, 'INVALID_REQUEST');
      if (input.method === 'POST') {
        const contentTypes = input.headers.filter(([name]) => name.toLowerCase() === 'content-type');
        const keys = input.headers.filter(([name]) => name.toLowerCase() === 'idempotency-key');
        const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
        if (input.query.length !== 1 || input.query[0]![0] !== 'datasetId' || contentTypes.length !== 1 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(contentTypes[0]![1])
          || !parsed.ok || keys.length !== 1) throw new MobileServiceError(400, 'INVALID_REQUEST');
        if (input.query[0]![1] !== options.datasetId) throw new MobileServiceError(409, 'SOURCE_CHANGED');
        if (input.path === TAPES_PATH + '/photo-import') {
          if (!options.port.importTapePhoto) throw new MobileServiceError(503, 'BUSY');
          if (!isCollectionAddPhotoRequest(parsed.value) || keys[0]![1] !== parsed.value.commandId) throw new MobileServiceError(400, 'INVALID_REQUEST');
          await assertCurrent();
          const result = await options.port.importTapePhoto(options.datasetId, parsed.value);
          options.assertCurrent();
          if (!isCollectionId(result.modelId) || !isCollectionId(result.photoId)) throw new MobileServiceError(503, 'BUSY');
          return reply({ modelId: result.modelId, photoId: result.photoId });
        }
        if (!isSaveReleaseRequest(parsed.value) || !parsed.value.coverPhoto || parsed.value.id !== undefined
          || keys[0]![1] !== parsed.value.commandId) throw new MobileServiceError(400, 'INVALID_REQUEST');
        await assertCurrent();
        const result = await options.port.importPhoto(options.datasetId, parsed.value);
        options.assertCurrent();
        if (!isCollectionId(result.id) || !isCollectionId(result.photoId)) throw new MobileServiceError(503, 'BUSY');
        return reply({ id: result.id, photoId: result.photoId });
      }
      const query = parseQueryMap(input.query);

      if (CASSETTE_READS.has(input.path)) {
        const catalog = options.port.cassettes;
        if (!catalog) throw new MobileServiceError(503, 'BUSY');
        const dataset = options.datasetId;
        if (query.size !== input.query.length) throw new MobileServiceError(400, 'INVALID_REQUEST');
        if ((input.path !== CATALOG_PATH && input.path !== CATALOG_PATH + '/monograph' || query.has('datasetId')) && query.get('datasetId') !== dataset)
          throw new MobileServiceError(409, 'SOURCE_CHANGED');
        if (input.path === CATALOG_PATH) {
          return reply(await catalog.list(dataset, parsePage(query, 50), cleanText(query.get('q')), cleanText(query.get('brand')), cleanText(query.get('iec'))));
        }
        if (input.path === CATALOG_PATH + '/monograph') {
          if (!catalog.monograph) throw new MobileServiceError(404, 'INVALID_REQUEST');
          return reply(await catalog.monograph(dataset) as unknown as MobileJsonValue);
        }
        if (input.path === CATALOG_PATH + '/page-image') {
          if (!catalog.pageImage) throw new MobileServiceError(404, 'INVALID_REQUEST');
          const bytes = await catalog.pageImage(dataset, query);
          return { status: 200, headers: [['Content-Type','image/jpeg'], ['Content-Length',String(bytes.byteLength)], ['Cache-Control','no-store']] as MobileHeaderPairs, body: bytes, beforeSend: assertCurrent };
        }
        if (input.path === TAPES_PATH + '/detail') return reply(await catalog.ownedDetail(dataset, query));
        if (input.path === CATALOG_PATH + '/detail') return reply(await catalog.detail(dataset, query));
        const bytes = await catalog.image(dataset, query);
        return { status: 200, headers: [['Content-Type','image/jpeg'], ['Content-Length',String(bytes.byteLength)], ['Cache-Control','no-store']] as MobileHeaderPairs, body: bytes, beforeSend: assertCurrent };
      }

      if (input.path === TAPES_PATH) {
        const page = parsePage(query, 60);
        const q = cleanText(query.get('q'));
        const brand = cleanText(query.get('brand'));
        const rawStock = query.get('stockState');
        const stockState = rawStock && ['identified', 'needs-review', 'blank', 'recorded'].includes(rawStock)
          ? (rawStock as CollectionFilter['stockState'])
          : undefined;
        const filter: CollectionFilter | undefined = (q || brand || stockState)
          ? { ...(q ? { query: q } : {}), ...(brand ? { brand } : {}), ...(stockState ? { stockState } : {}) }
          : undefined;
        const result = await options.port.listTapes(page, filter);
        const versions = query.get('withVersions') === '1' && options.port.cassettes
          ? await options.port.cassettes.purchaseVersions(options.datasetId) : undefined;
        const covers = options.port.cassettes?.resolveTapeCovers
          ? await options.port.cassettes.resolveTapeCovers(options.datasetId, result.items).catch(() => undefined) : undefined;
        const items = result.items.map((model) => {
          const coverRef = covers?.get(model.id);
          return {
          ...(versions ? { purchaseVersions: versions.get(model.id) ?? [] } : {}),
          ...(coverRef ? { coverRef } : {}),
          ...(model.featuredPhoto?.id ? { featuredPhotoId: model.featuredPhoto.id } : {}),
          id: model.id,
          brand: model.brand,
          name: model.name,
          edition: model.edition,
          year: model.year,
          format: model.format,
          tapeType: model.tapeType,
          identification: model.identification,
          lengths: model.lengths.filter((len): len is number => typeof len === 'number'),
          total: model.counts.total,
          sealedBlank: model.counts.sealedBlank,
          openedBlank: model.counts.openedBlank,
          recorded: model.counts.recorded,
          legacyUsed: model.counts.legacyUsed,
          reserved: model.counts.reserved,
          unknown: model.counts.unknown,
        };
        });
        return reply({
          datasetId: options.datasetId,
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          hasMore: result.hasMore,
          items,
        } as unknown as MobileJsonValue);
      }

      if (input.path === MUSIC_PATH) {
        const page = parsePage(query, 60);
        const q = cleanText(query.get('q'), 240);
        const rawKind = query.get('kind');
        const kind = rawKind && ['cd', 'cassette', 'personal-cassette', 'personal-dat'].includes(rawKind)
          ? (rawKind as MusicFilter['kind'])
          : undefined;
        const filter: MusicFilter | undefined = (q || kind)
          ? { ...(q ? { query: q } : {}), ...(kind ? { kind } : {}) }
          : undefined;
        const result = await options.port.listPhysicalMusic(page, filter);
        const items = result.items.map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          title: entry.title,
          artist: entry.artist,
          quantity: entry.quantity,
          contentStatus: entry.contentStatus,
          ...(entry.modelId ? { modelId: entry.modelId } : {}),
        }));
        return reply({
          datasetId: options.datasetId,
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          hasMore: result.hasMore,
          items,
        } as unknown as MobileJsonValue);
      }

      if (input.path === WANTS_PATH) {
        const page = parsePage(query, MAX_COLLECTION_PROGRESS_PAGE_SIZE);
        const result = await options.port.listWants(page);
        const items = result.items.map(({ entry, needsReview }) => ({
          id: entry.id,
          brand: entry.brand,
          series: entry.series,
          model: entry.model,
          edition: entry.edition,
          priority: entry.priority,
          preferredCondition: entry.preferredCondition,
          packagingTarget: entry.packagingTarget,
          targetLengthMinutes: entry.targetLengthMinutes,
          priceTarget: entry.priceTarget ? `${entry.priceTarget.currency} ${entry.priceTarget.amount}` : null,
          notes: entry.notes,
          needsReview,
          updatedAt: entry.updatedAt,
        }));
        return reply({
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          hasMore: result.hasMore,
          items,
        } as unknown as MobileJsonValue);
      }

      if (input.path === RECORDINGS_PATH) {
        const page = parsePage(query, MAX_RECORDING_RECORD_PAGE_SIZE);
        const q = cleanText(query.get('q'), 240);
        const result = await options.port.listRecordings(page, q);
        const items = result.items.map((rec) => ({
          id: rec.id,
          physicalId: rec.physicalId,
          title: rec.title,
          artist: rec.artist ?? '',
          format: rec.format,
          mediaBrand: rec.mediaBrand,
          mediaSeries: rec.mediaSeries,
          completedAt: rec.completedAt,
        }));
        return reply({
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          hasMore: result.hasMore,
          items,
        } as unknown as MobileJsonValue);
      }

      const detailMatch = RECORDING_DETAIL_RE.exec(input.path);
      if (detailMatch) {
        let id: string;
        try { id = decodeURIComponent(detailMatch[1]!); } catch { throw new MobileServiceError(400, 'INVALID_REQUEST'); }
        if (!isCollectionId(id)) throw new MobileServiceError(400, 'INVALID_REQUEST');
        const detail = await options.port.getRecording(id);
        if (!detail) throw new MobileServiceError(404, 'INVALID_REQUEST');
        const sides = mobileRecordingSides(detail.plan);
        const mediaLabel = detail.record.media.snapshotSource === 'completion'
          ? [detail.record.media.descriptor.brand, detail.record.media.descriptor.name, detail.record.media.descriptor.edition].filter(Boolean).join(' ')
          : detail.record.completion.physicalId;
        return reply({
          id: detail.record.id,
          physicalId: detail.record.completion.physicalId,
          title: detail.plan.master.title,
          format: detail.plan.layout.spec.format,
          mediaLabel,
          lengthMinutes: detail.record.media.lengthMinutes,
          completedAt: detail.record.completion.endedAt,
          noiseReduction: detail.plan.profileSnapshot.settings.effective.noiseReduction,
          calibration: detail.plan.profileSnapshot.settings.effective.calibration,
          recordLevel: detail.plan.profileSnapshot.settings.effective.recordLevel,
          sides,
        } as unknown as MobileJsonValue);
      }

      throw new MobileServiceError(404, 'INVALID_REQUEST');
    },
  };
}
