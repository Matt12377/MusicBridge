import {
  isCollectionId, mobileCanonicalJson,
  type CollectionFilter, type CollectionModel, type MusicEntry, type MusicFilter,
  type Page, type RecordingRecordDetail, type RecordingRecordSummary, type WantEntryView,
  type MobileHeaderPairs, type MobileJsonValue,
} from '@music-bridge/contracts';
import { MobileServiceError, type MobileAuthService } from '../../../../packages/bridge-core/src/mobile/types.js';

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

export interface MobileCollectionReadPort {
  listTapes(page: { offset: number; limit: number }, filter?: CollectionFilter): Promise<Page<CollectionModel>>;
  listPhysicalMusic(page: { offset: number; limit: number }, filter?: MusicFilter): Promise<Page<MusicEntry>>;
  listWants(page: { offset: number; limit: number }): Promise<Page<WantEntryView>>;
  listRecordings(page: { offset: number; limit: number }, query?: string): Promise<Page<RecordingRecordSummary>>;
  getRecording(id: string): Promise<RecordingRecordDetail | null>;
}

const TAPES_PATH = '/mobile/v1/collection/tapes';
const MUSIC_PATH = '/mobile/v1/collection/music';
const WANTS_PATH = '/mobile/v1/collection/wants';
const RECORDINGS_PATH = '/mobile/v1/collection/recordings';
const RECORDING_DETAIL_RE = /^\/mobile\/v1\/collection\/recordings\/([^/]+)$/u;

export function isMobileCollectionRequest(method: string, pathname: string): boolean {
  if (method !== 'GET') return false;
  return pathname === TAPES_PATH
    || pathname === MUSIC_PATH
    || pathname === WANTS_PATH
    || pathname === RECORDINGS_PATH
    || RECORDING_DETAIL_RE.test(pathname);
}

function encodeJsonReply(status: number, value: MobileJsonValue): { status: number; headers: MobileHeaderPairs; body: Uint8Array } {
  const bytes = new TextEncoder().encode(mobileCanonicalJson(value));
  return {
    status,
    headers: [['Content-Type', 'application/json; charset=utf-8'], ['Content-Length', String(bytes.byteLength)]],
    body: bytes,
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
  const rawOffset = Number(map.get('offset') ?? '0');
  const rawLimit = Number(map.get('limit') ?? '30');
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const limit = Number.isSafeInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, maxLimit) : 30;
  return { offset, limit };
}

function cleanText(raw: string | undefined, max = 120): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : undefined;
}

export function createMobileCollectionBackend(options: {
  auth: MobileAuthService;
  port: MobileCollectionReadPort;
  assertCurrent(): void;
}): MobileCollectionBackend {
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      await options.auth.authenticate(input.accessToken);
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');

      const query = parseQueryMap(input.query);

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
        const items = result.items.map((model) => ({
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
        }));
        return encodeJsonReply(200, {
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          hasMore: result.hasMore,
          items,
        } as unknown as MobileJsonValue);
      }

      if (input.path === MUSIC_PATH) {
        const page = parsePage(query, 60);
        const q = cleanText(query.get('q'));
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
        return encodeJsonReply(200, {
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          hasMore: result.hasMore,
          items,
        } as unknown as MobileJsonValue);
      }

      if (input.path === WANTS_PATH) {
        const page = parsePage(query, 60);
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
        return encodeJsonReply(200, {
          offset: result.offset,
          limit: result.limit,
          total: result.total,
          hasMore: result.hasMore,
          items,
        } as unknown as MobileJsonValue);
      }

      if (input.path === RECORDINGS_PATH) {
        const page = parsePage(query, 25);
        const q = cleanText(query.get('q'));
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
        return encodeJsonReply(200, {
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
        const trackMap = new Map(detail.plan.master.content.tracks.map((t) => [t.trackId, t]));
        const sides = detail.plan.layout.timeline.sides.map((side) => ({
          name: side.name,
          totalSeconds: Math.round(side.totalFrames / Math.max(1, detail.plan.profileSnapshot.settings.format.sampleRate)),
          tracks: side.tracks.map((slot, idx) => {
            const meta = trackMap.get(slot.trackId);
            return {
              index: idx + 1,
              title: meta?.metadata.title ?? `Track ${idx + 1}`,
              artist: meta?.metadata.artist ?? '',
              album: meta?.metadata.album ?? '',
              durationSeconds: Math.round((meta?.metadata.durationMs ?? 0) / 1000),
            };
          }),
        }));
        const mediaLabel = detail.record.media.snapshotSource === 'completion'
          ? [detail.record.media.descriptor.brand, detail.record.media.descriptor.name, detail.record.media.descriptor.edition].filter(Boolean).join(' ')
          : detail.record.completion.physicalId;
        return encodeJsonReply(200, {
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
