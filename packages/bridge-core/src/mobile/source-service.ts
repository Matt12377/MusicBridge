import { createHash } from 'node:crypto';
import {
  isFileAudioParameters, isMobileAudioInfo, isMobileDsdSourceAudio, type FileAudioParameters, type MobileAudioInfo,
} from '@music-bridge/contracts';
import type { CollectionRepository } from '../collection/repository.js';
import type { createLocalSourceTickets } from '../collection/local-source-tickets.js';
import { isLocalSourceCaptureResult, type LocalSourceCaptureResult } from '../collection/local-source-ticket-types.js';
import { LocalSourcePreparationError } from '../application/local-source-resolver.js';
import { LocalFileLeaseError, LocalFileSourcePool, type AssetLease, type ConfirmedLocalSession } from '../stream/local-file-source.js';
import { LocalSourceFence } from '../stream/local-source-fence.js';
import { PhysicalResourceBusy } from '../stream/physical-resource-locks.js';
import { SourceFileError } from '../recording/source-files.js';
import { isMobileOwnerSourceRequest, isMobileOwnerSourceResult, type MobileOwnerSourceRequest, type MobileOwnerSourceResult } from './source-protocol.js';
import type { MobilePlaybackPreparedSource, MobilePlaybackPreparingSource, MobilePlaybackSourceRequest } from './source-types.js';
import { openMobileDsdSource, closeMobileDsdSource } from './dsd-converter.js';
import { MobileDsdError, type MobilePreparedCache, type MobileDsdSourceAccess } from './prepared-cache-types.js';
import { MobileServiceError, type MobileOwnerPrivateFailure } from './types.js';
import { createMobileLocalAlbumProjection, type MobileLocalAlbums } from './local-album-projection.js';
import type { GovernanceOverlayProjector } from '../governance/overlay-projector.js';
import { mobileLocalContentDigest } from './local-album-identity.js';
import { allocateOwnedSourceBytes } from './owned-source-bytes.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const MAX_RECORDS = 2048, MAX_READ_IDS = 4096, MAX_READERS = 32, MAX_RESOURCE_READERS = 4;
type SourceFailure = MobileOwnerPrivateFailure;
class SourceError extends Error {
  constructor(readonly failure: SourceFailure) { super('手机原文件读取能力当前不可用。'); }
}
const failure = (status: SourceFailure['status'], code: SourceFailure['code'], retryable = false): SourceFailure =>
  Object.freeze({ kind: 'mobile-error', status, code, retryable, outcome: null });
const fail = (status: SourceFailure['status'], code: SourceFailure['code'], retryable = false): never => { throw new SourceError(failure(status, code, retryable)); };
const released = (): never => fail(410, 'RESOURCE_RELEASED');
const busy = (): never => fail(429, 'RESOURCE_BUSY', true);
const fingerprint = (selection: MobilePlaybackSourceRequest): string => JSON.stringify([
  selection.resourceId, selection.trackId, selection.versionId, selection.contentRevision, selection.acceptedProcessingModes ?? null, selection.preparationWindow ?? null, selection.dsdTarget ?? null,
]);
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

interface Lane { ownerId: string; attempt: number; record: SourceRecord | null }
interface ReadRecord {
  handle: string; readId: string; controller: AbortController; closed: boolean;
  nextOffset: number | null; pending: Promise<Uint8Array> | null;
  last: { start: number; maxBytes: number; bytes: Uint8Array | null } | null;
  closing: Promise<void> | null; releaseActivity?: () => void;
}
interface SourceRecord {
  handle: string; selection: MobilePlaybackSourceRequest | null; fingerprint: string | null;
  state: 'preparing' | 'active' | 'releasing' | 'released'; explicitRelease: boolean;
  controller: AbortController; lane: Lane | null; attempt: number;
  capture: LocalSourceCaptureResult | null; fence: LocalSourceFence | null;
  releaseHold: (() => void) | null; lease: AssetLease | null;
  prepared: MobilePlaybackPreparedSource | MobilePlaybackPreparingSource | null; dsd: MobileDsdSourceAccess | null; cached: boolean; failure: SourceFailure | null;
  preparation: Promise<MobilePlaybackPreparedSource | MobilePlaybackPreparingSource> | null; closing: Promise<void> | null;
  readers: Set<ReadRecord>; releasePreparationActivity?: () => void;
  verifiedSelectionRevision: string | null; verifiedRootId: string | null; verifiedRootRevision: string | null;
}

/** 仅转换原 Scanner 真正报告的编码词汇；扩展名不创造音频参数。 */
function audio(parameters: FileAudioParameters | undefined): { source: MobileAudioInfo; contentType: MobilePlaybackPreparedSource['contentType']; durationMs: number } {
  if (!parameters || !isFileAudioParameters(parameters) || parameters.durationMs === null) return fail(409, 'UNSUPPORTED_FORMAT');
  const codec = parameters.codec.toLowerCase(), bits = parameters.bitsPerSample;
  let normalized: string, container: string, contentType: string;
  if (['DSF', 'DFF'].includes(parameters.container) && /^dsd(?:_[a-z_]+)?$/iu.test(codec) && bits === 1) {
    normalized = 'dsd'; container = parameters.container.toLowerCase(); contentType = 'audio/flac';
  } else if (parameters.container === 'FLAC' && codec === 'flac' && parameters.lossless === true && bits !== null) {
    normalized = 'flac'; container = 'flac'; contentType = 'audio/flac';
  } else if (parameters.container === 'MP4' && /^(?:alac|apple lossless)$/u.test(codec) && parameters.lossless === true && bits !== null) {
    normalized = 'alac'; container = 'm4a'; contentType = 'audio/mp4';
  } else if (parameters.container === 'MPEG' && /^(?:mp3|mpeg (?:1|2|2\.5) layer (?:3|iii))$/u.test(codec) && parameters.lossless !== true) {
    normalized = 'mp3'; container = 'mp3'; contentType = 'audio/mpeg';
  } else if (['WAVE', 'AIFF'].includes(parameters.container) && parameters.lossless === true && bits !== null && [8, 16, 24, 32].includes(bits)) {
    const expected = bits === 8 ? parameters.container === 'WAVE' ? 'pcm_u8' : 'pcm_s8'
      : `pcm_s${bits}${parameters.container === 'WAVE' ? 'le' : 'be'}`;
    if (codec !== 'pcm' && codec !== expected) return fail(409, 'UNSUPPORTED_FORMAT');
    normalized = expected; container = parameters.container === 'WAVE' ? 'wav' : 'aiff';
    contentType = parameters.container === 'WAVE' ? 'audio/wav' : 'audio/aiff';
  } else return fail(409, 'UNSUPPORTED_FORMAT');
  const source: MobileAudioInfo = { codec: normalized, container, sampleRateHz: parameters.sampleRateHz, channels: parameters.channels,
    ...(bits === null ? {} : { bitsPerSample: bits }) };
  if (!isMobileAudioInfo(source)) return fail(409, 'UNSUPPORTED_FORMAT');
  return { source: Object.freeze(source), contentType, durationMs: parameters.durationMs };
}

/** 原 Owner/SAB 域内组合；手机确认与家庭 Roon 会话完全独立。 */
export function createMobileOwnerSourceService(options: {
  collection: CollectionRepository; tickets: ReturnType<typeof createLocalSourceTickets>;
  datasetId: string; ownerEpoch: string; assertCurrent(): void; preparedCache?: MobilePreparedCache;
  localAlbums?: MobileLocalAlbums;
  governanceProjector?: GovernanceOverlayProjector;
  /** 同Owner内的调度提示；不能进入RPC或替代任何原授权。 */
  beginActivity?: () => () => void;
}) {
  const { collection, tickets, datasetId, ownerEpoch } = options;
  if (!UUID.test(datasetId) || !UUID.test(ownerEpoch)) throw new Error('手机源服务需要原 Owner 的完整工作库身份。');
  const pool = new LocalFileSourcePool({ maxLeases: 8 });
  // 固定八条 lane，退休后只推进 attempt；不能让资源 UUID 无界增长 Pool 的 owner 表。
  const lanes: Lane[] = Array.from({ length: 8 }, (_, index) => ({ ownerId: `mobile-${ownerEpoch}-${index}`, attempt: 0, record: null }));
  const records = new Map<string, SourceRecord>(), reads = new Map<string, ReadRecord>();
  let closed = false, closing: Promise<void> | null = null;
  const directory = options.localAlbums ? createMobileLocalAlbumProjection({ ...options, localAlbums: options.localAlbums }) : undefined;

  function ownerCurrent(): void {
    if (closed) return fail(503, 'BUSY', true);
    try { options.assertCurrent(); } catch { return fail(503, 'BUSY', true); }
  }
  function asFailure(error: unknown): SourceFailure {
    if (error instanceof SourceError) return error.failure;
    if (error instanceof MobileServiceError) return failure(error.status, error.code);
    if (error instanceof MobileDsdError) return error.code === 'RESOURCE_BUSY' ? failure(429, 'RESOURCE_BUSY', true)
      : error.code === 'RESOURCE_RELEASED' ? failure(410, 'RESOURCE_RELEASED') : failure(409, error.code);
    if (error instanceof LocalFileLeaseError) {
      if (error.code === 'CAPACITY') return failure(429, 'RESOURCE_BUSY', true);
      if (error.code === 'CLOSED' || error.code === 'EXPIRED') return failure(410, 'RESOURCE_RELEASED');
      return failure(409, 'SOURCE_CHANGED');
    }
    if (error instanceof LocalSourcePreparationError) return error.code === 'SEGMENT_UNSUPPORTED'
      ? failure(409, 'UNSUPPORTED_FORMAT') : failure(409, 'SOURCE_CHANGED');
    if (error instanceof PhysicalResourceBusy) return failure(429, 'RESOURCE_BUSY', true);
    if (error instanceof SourceFileError) return failure(409, 'SOURCE_CHANGED');
    return failure(503, 'BUSY', true);
  }
  function makeRecord(handle: string): SourceRecord {
    if (records.size >= MAX_RECORDS) return busy();
    const record: SourceRecord = { handle, selection: null, fingerprint: null, state: 'released', explicitRelease: true,
      controller: new AbortController(), lane: null, attempt: 0, capture: null, fence: null, releaseHold: null,
      lease: null, prepared: null, dsd: null, cached: false, failure: null, preparation: null, closing: null, readers: new Set(),
      verifiedSelectionRevision: null, verifiedRootId: null, verifiedRootRevision: null };
    records.set(handle, record); return record;
  }
  function selected(selection: MobilePlaybackSourceRequest) {
    ownerCurrent();
    const detail = (() => {
      if (directory) {
        try { return directory.resolveSourceTrack(selection.trackId).detail; }
        catch (error) { if (error instanceof MobileServiceError) return fail(error.status, error.code); throw error; }
      }
      const pieces = selection.trackId.split(':');
      if (pieces.length !== 4 || pieces[0] !== 'lt' || pieces[1] !== datasetId || !UUID.test(pieces[2]!) || !UUID.test(pieces[3]!)) return fail(404, 'INVALID_REQUEST');
      const found = collection.localCatalog.privateMobileCandidates({ kind: 'tracks', offset: 0, limit: 1, query: '', editionId: pieces[3]!, trackId: pieces[2]! });
      if (found.total !== 1 || found.items.length !== 1 || found.items[0]!.trackId !== pieces[2] || found.items[0]!.editionId !== pieces[3]) return fail(404, 'INVALID_REQUEST');
      const original = collection.localCatalog.trackDetail(pieces[2]!);
      if (!original.editions.some(edition => edition.id === pieces[3])) return fail(404, 'INVALID_REQUEST');
      return original;
    })();
    if (detail.track.segment !== null) return fail(409, 'UNSUPPORTED_FORMAT');
    const content = mobileLocalContentDigest(datasetId, detail);
    if (selection.versionId !== 'lv:' + content || selection.contentRevision !== 'lc:' + content) return fail(409, 'SOURCE_CHANGED');
    const root = collection.localCatalog.root(detail.asset.libraryRootId);
    if (root.role !== 'library' || root.revision !== detail.asset.rootRevision) return fail(409, 'SOURCE_CHANGED');
    return detail;
  }
  function currentLease(record: SourceRecord, preparing = false): void {
    if (record.explicitRelease || record.controller.signal.aborted || record.state !== 'active' && !(preparing && record.state === 'preparing')) {
      if (!record.explicitRelease && record.failure) throw new SourceError(record.failure);
      return released();
    }
    ownerCurrent();
    if (!record.lane || record.lane.record !== record || record.lane.attempt !== record.attempt) return fail(409, 'SOURCE_CHANGED');
    if (!record.capture || !record.fence?.current) return fail(409, 'SOURCE_CHANGED');
  }
  function selectionRevision(): string {
    return directory
      ? options.localAlbums!.privateMobile.revision()
      : `${collection.localCatalog.privateAlbumBrowserRevision()}:${collection.localScan.privateAlbumBrowserRevision()}`;
  }
  function current(record: SourceRecord, preparing = false): void {
    currentLease(record, preparing);
    if (!mobileRangeWindowCoreFacts(() => tickets.revalidate(record.capture!.ticketId))) return fail(409, 'SOURCE_CHANGED');
    try {
      if (record.verifiedSelectionRevision !== null && record.verifiedRootId !== null && record.verifiedRootRevision !== null) {
        const currentRevision = selectionRevision();
        const root = collection.localCatalog.root(record.verifiedRootId);
        if (currentRevision === record.verifiedSelectionRevision && root.role === 'library' && root.revision === record.verifiedRootRevision) {
          return;
        }
      }
      const detail = selected(record.selection!);
      record.verifiedSelectionRevision = selectionRevision();
      record.verifiedRootId = detail.asset.libraryRootId;
      record.verifiedRootRevision = detail.asset.rootRevision;
    } catch (error) {
      record.verifiedSelectionRevision = null;
      record.verifiedRootId = null;
      record.verifiedRootRevision = null;
      if (error instanceof SourceError && error.failure.status === 404) return fail(409, 'SOURCE_CHANGED');
      throw error;
    }
  }
  function permission(record: SourceRecord): ConfirmedLocalSession {
    return { sessionId: record.handle, attempt: record.attempt, isConfirmed() {
      try { current(record); return true; } catch { return false; }
    } };
  }
  function countReaders(): number { let count = 0; for (const record of records.values()) count += record.readers.size; return count; }
  async function closeReader(record: SourceRecord | undefined, read: ReadRecord): Promise<void> {
    if (read.closing) return read.closing;
    read.closed = true; read.controller.abort();
    read.closing = (async () => {
      if (read.pending) await Promise.allSettled([read.pending]);
      read.last = null; record?.readers.delete(read);
      read.releaseActivity?.(); delete read.releaseActivity;
    })();
    return read.closing;
  }
  function releaseRecord(record: SourceRecord, explicit = false): Promise<void> {
    if (explicit) record.explicitRelease = true;
    if (record.closing) return record.closing;
    record.state = 'releasing'; record.controller.abort();
    for (const read of record.readers) read.controller.abort();
    record.closing = (async () => {
      // 迟到 prepare 必须先实际退出；它不能在 ACK 之后才打开 FD。
      if (record.preparation) await Promise.allSettled([record.preparation]);
      await Promise.all([...record.readers].map(read => closeReader(record, read)));
      if (record.lease) await record.lease.close();
      if (record.cached) await options.preparedCache!.release(record.handle);
      else if (record.dsd) await closeMobileDsdSource(record.dsd);
      record.dsd = null; record.cached = false;
      // close 拒绝意味着 FD/claims quiet 未确认，以下保护和 lane 不释放。
      record.releaseHold?.(); record.releaseHold = null;
      if (record.capture) tickets.release(record.capture.ticketId);
      record.capture = null; record.fence = null;
      record.verifiedSelectionRevision = null; record.verifiedRootId = null; record.verifiedRootRevision = null;
      if (record.lane?.record === record) record.lane.record = null;
      record.lane = null; record.lease = null; record.prepared = null; record.state = 'released';
      // 失败prepare直到原真实FD/claims全部收口才让后台取得新准入。
      record.releasePreparationActivity?.(); delete record.releasePreparationActivity;
    })();
    return record.closing;
  }
  function retireOnSignal(record: SourceRecord): void {
    const leaseFailure = record.lease?.failureCode;
    if (!record.explicitRelease && record.failure === null && leaseFailure) record.failure = asFailure(new LocalFileLeaseError(leaseFailure));
    void releaseRecord(record).catch(() => { record.failure = failure(503, 'BUSY', true); });
  }
  async function prepareRecord(record: SourceRecord): Promise<MobilePlaybackPreparedSource | MobilePlaybackPreparingSource> {
    try {
      if (record.controller.signal.aborted || record.explicitRelease) return released();
      // 手机首次访问自行取得原真实Root scope；后续块间current仍同步复核原成员与票据。
      if (directory) await directory.refresh();
      if (record.controller.signal.aborted || record.explicitRelease) return released();
      const verifiedRevision = selectionRevision();
      const detail = selected(record.selection!);
      const captured = tickets.captureMobile({ local_track_id: detail.track.id, asset_id: detail.asset.id, expected_asset_revision: detail.asset.fileRevision });
      record.capture = captured;
      if (!isLocalSourceCaptureResult(captured) || captured.datasetId !== datasetId || captured.epoch !== ownerEpoch
        || captured.facts.track.id !== detail.track.id || captured.facts.asset.id !== detail.asset.id
        || captured.facts.asset.fileRevision !== detail.asset.fileRevision || captured.facts.track.selectionRevision !== detail.track.selectionRevision) return fail(409, 'SOURCE_CHANGED');
      record.fence = new LocalSourceFence(captured.buffer); record.releaseHold = record.fence.retain();
      const effectiveFileParameters = captured.fileParameters && captured.fileParameters.durationMs === null && options.governanceProjector
        ? (() => {
          const cachedDur = options.governanceProjector.getCachedDurationMs(detail.asset.id);
          return cachedDur !== undefined ? { ...captured.fileParameters, durationMs: cachedDur } : captured.fileParameters;
        })()
        : captured.fileParameters;
      const technical = audio(effectiveFileParameters);
      // 同一轮同步选源已经核对发行版本。仍由 current 检查票据、目录和版本变化。
      record.verifiedSelectionRevision = verifiedRevision;
      record.verifiedRootId = detail.asset.libraryRootId;
      record.verifiedRootRevision = detail.asset.rootRevision;
      current(record, true);
      if (isMobileDsdSourceAudio(technical.source)) {
        // 旧无采纳请求在任何缓存/converter 调用前明确拒绝，不产生新 mode 的 202。
        if (record.selection!.acceptedProcessingModes?.[0] !== 'dsd_to_pcm' || !record.selection!.preparationWindow || !record.selection!.dsdTarget?.accepts24Bit48KhzFlac || technical.source.channels! > record.selection!.dsdTarget!.maxChannels || !options.preparedCache?.qualified) return fail(409, 'UNSUPPORTED_FORMAT');
        const observation = captured.facts.observation;
        if (!observation) return fail(409, 'SOURCE_CHANGED');
        const access = await openMobileDsdSource({root:captured.facts.sourceRoot,relative:captured.facts.relative,
          signature:observation.signature,datasetId,identity:digest([datasetId,captured.facts]),sourceAudio:technical.source,
          assertCurrent(){ownerCurrent();const latest=selected(record.selection!);if(JSON.stringify(latest.track)!==JSON.stringify(captured.facts.track)
            || JSON.stringify(latest.asset)!==JSON.stringify(captured.facts.asset))return fail(409,'SOURCE_CHANGED');}},record.controller.signal);
        record.dsd = access; current(record,true);
        const source = await options.preparedCache.begin({resourceId:record.handle,source:access,window:record.selection!.preparationWindow,...(options.beginActivity ? { beginActivity: options.beginActivity } : {})},record.controller.signal);
        record.cached = true; record.prepared = source;
        if (!('preparing' in source)) record.state='active';
        current(record,true);return source;
      }
      const lease = await pool.prepare({ source_kind: 'local_file', status: 'prepared_descriptor', facts: captured.facts }, {
        // 租约内部反复核验原子撤销/Owner；完整目录事实由每次源操作前后核验。
        ownerId: record.lane!.ownerId, attempt: record.attempt, isCurrent() { try { currentLease(record, true); return true; } catch { return false; } },
      });
      record.lease = lease;
      lease.signal.addEventListener('abort', () => retireOnSignal(record), { once: true });
      if (lease.signal.aborted) return released();
      current(record, true); record.state = 'active';
      lease.confirmSession(permission(record));
      if (captured.fileParameters?.container === 'WAVE' || captured.fileParameters?.container === 'AIFF') {
        // Scanner 的通用 PCM 名称不包含字节序；只接受真实 FD 的标准 RIFF/WAVE 或 FORM/AIFF。
        // AIFC 的压缩/字节序不能仅凭 AIFF 容器标签猜成 pcm_s*be。
        if (lease.size < 12) return fail(409, 'UNSUPPORTED_FORMAT');
        const head = lease.readSlice(0, 11, record.controller.signal);
        try {
          const item = await head.next(); if (item.done || item.value.length !== 12) return fail(409, 'SOURCE_CHANGED');
          const magic = item.value.subarray(0, 4).toString('ascii'), kind = item.value.subarray(8, 12).toString('ascii');
          if (captured.fileParameters.container === 'WAVE' ? magic !== 'RIFF' || kind !== 'WAVE' : magic !== 'FORM' || kind !== 'AIFF') return fail(409, 'UNSUPPORTED_FORMAT');
        } finally { await head.return(undefined); }
      }
      await lease.verify(); current(record);
      const source: MobilePlaybackPreparedSource = Object.freeze({ handle: record.handle,
        sourceAudio: technical.source, actualAudio: Object.freeze({ ...technical.source }),
        processing: Object.freeze({ mode: 'direct', reason: '原工作库当前扫描文件的直接只读传输。', fromPreparedCache: false }),
        contentType: technical.contentType, size: lease.size, durationMs: technical.durationMs, seekable: true });
      if (!isMobileOwnerSourceResult({ kind: 'mobile-source-prepared', source }, { operation: 'prepare', selection: record.selection! })) return fail(503, 'BUSY', true);
      record.prepared = source; return source;
    } catch (error) {
      const final = record.explicitRelease ? new SourceError(failure(410, 'RESOURCE_RELEASED')) : error;
      record.failure = asFailure(final); record.state = 'releasing'; record.controller.abort(); throw final;
    }
  }
  async function prepare(selection: MobilePlaybackSourceRequest): Promise<MobileOwnerSourceResult> {
    ownerCurrent();
    let record = records.get(selection.resourceId);
    if (record) {
      if (record.fingerprint !== null && record.fingerprint !== fingerprint(selection)) return fail(409, 'IDEMPOTENCY_CONFLICT');
      if (record.explicitRelease) return released();
      if (!record.preparation) return released();
    } else {
      const lane = lanes.find(item => item.record === null && item.attempt < Number.MAX_SAFE_INTEGER);
      if (!lane) return busy();
      record = makeRecord(selection.resourceId); record.selection = selection; record.fingerprint = fingerprint(selection);
      record.state = 'preparing'; record.explicitRelease = false; record.lane = lane; record.attempt = ++lane.attempt; lane.record = record;
      // 先登记原 id/promise，再允许异步打开；release-before-prepare 有真实 tombstone。
      if (options.beginActivity) record.releasePreparationActivity = options.beginActivity();
      record.preparation = Promise.resolve().then(() => prepareRecord(record!)).then(source => {
        record!.releasePreparationActivity?.(); delete record!.releasePreparationActivity;
        return source;
      });
    }
    try {
      const source = await record.preparation;
      current(record, true); return 'preparing' in source ? {kind:'mobile-source-preparing',source:structuredClone(source)} : { kind: 'mobile-source-prepared', source: structuredClone(source) };
    } catch (error) {
      await releaseRecord(record); throw error;
    }
  }
  async function status(handle:string):Promise<MobileOwnerSourceResult>{
    const record=records.get(handle);if(!record)return released();
    try{current(record,true);if(record.cached){const source=await options.preparedCache!.status(handle);current(record,true);record.prepared=source;
      if(!('preparing' in source))record.state='active';}
      const source=record.prepared;if(!source)return busy();
      return 'preparing' in source?{kind:'mobile-source-preparing',source:structuredClone(source)}:{kind:'mobile-source-prepared',source:structuredClone(source)};
    }catch(error){record.failure=asFailure(error);await releaseRecord(record);throw error;}
  }
  async function verifyRecord(record:SourceRecord):Promise<void>{
    if(record.cached)await options.preparedCache!.verify(record.handle);else await record.lease!.verify();current(record);
  }
  async function active(handle: string): Promise<SourceRecord> {
    const record = records.get(handle); if (!record) return released();
    try { current(record); return record; }
    catch (error) { record.failure = asFailure(error); await releaseRecord(record); throw error; }
  }
  function reclaimClosedReads(): void {
    for (const [id, entry] of reads) {
      const owner = records.get(entry.handle);
      if (entry.closed && !entry.pending && (!owner || owner.state === 'released')) {
        reads.delete(id);
        if (reads.size < MAX_READ_IDS) return;
      }
    }
    for (const [id, entry] of reads) {
      if (entry.closed && !entry.pending) {
        reads.delete(id);
        if (reads.size < MAX_READ_IDS) return;
      }
    }
  }
  function readRecord(record: SourceRecord, readId: string): ReadRecord {
    const previous = reads.get(readId);
    if (previous) {
      if (previous.handle !== record.handle) return fail(409, 'INVALID_REQUEST');
      if (previous.closed) return released();
      return previous;
    }
    if (reads.size >= MAX_READ_IDS) reclaimClosedReads();
    if (reads.size >= MAX_READ_IDS || countReaders() >= MAX_READERS || record.readers.size >= MAX_RESOURCE_READERS) return busy();
    const read: ReadRecord = { handle: record.handle, readId, controller: new AbortController(), closed: false,
      nextOffset: null, pending: null, last: null, closing: null };
    // 依原32个活reader预算持有，跨块间隙不伪装quiet，closeReader只归还本项。
    if (options.beginActivity) read.releaseActivity = options.beginActivity();
    reads.set(readId, read); record.readers.add(read); return read;
  }
  async function readSource(request: Extract<MobileOwnerSourceRequest, { operation: 'read' }>): Promise<MobileOwnerSourceResult> {
    const record = await active(request.handle);
    // active 的异步 quiet 路径不能给并发 release 留一个晚建 reader 的窗口。
    current(record);
    if (request.start > (record.prepared as MobilePlaybackPreparedSource).size) return fail(400, 'INVALID_REQUEST');
    const read = readRecord(record, request.readId);
    const same = read.last?.start === request.start && read.last.maxBytes === request.maxBytes;
    if (read.pending && !same) return busy();
    if (!same && read.nextOffset !== null && request.start !== read.nextOffset) return fail(409, 'INVALID_REQUEST');
    try {
      let bytes: Uint8Array;
      if (same && read.pending) bytes = await read.pending;
      else if (same && read.last?.bytes) {
        await verifyRecord(record); bytes = read.last.bytes;
      } else {
        read.last = { start: request.start, maxBytes: request.maxBytes, bytes: null };
        const pending = (async () => {
          currentLease(record); read.controller.signal.throwIfAborted();
          if(record.cached){await verifyRecord(record);read.controller.signal.throwIfAborted();
            const result=await options.preparedCache!.read(record.handle,request.start,request.maxBytes,read.controller.signal);
            current(record);read.controller.signal.throwIfAborted();if(read.closed)return released();
            read.nextOffset=request.start+result.byteLength;read.last!.bytes=result;return result;}
          const lease = record.lease!;
          let result = new Uint8Array(0);
          if (request.start < lease.size) {
            // readSlice 在实际 FD 读前后已核验文件，外层不再重复相同的异步验证。
            const end = Math.min(lease.size - 1, request.start + Math.min(request.maxBytes, lease.size - request.start) - 1);
            const iterator = lease.readSlice(request.start, end, read.controller.signal);
            try {
              const next = await iterator.next();
              if (next.done || next.value.byteLength !== end - request.start + 1) return fail(409, 'SOURCE_CHANGED');
              result = new Uint8Array(next.value);
            } finally { await iterator.return(undefined); }
          } else await lease.verify(); // EOF 没有进入 readSlice，仍需真实文件核验。
          current(record); read.controller.signal.throwIfAborted();
          if (read.closed) return released();
          read.nextOffset = request.start + result.byteLength; read.last!.bytes = result;
          return result;
        })();
        read.pending = pending;
        try { bytes = await pending; } finally { if (read.pending === pending) read.pending = null; }
      }
      current(record); if (read.closed || read.controller.signal.aborted) return released();
      // 仍复制原内部字节；资格只属于这个新建、不可扩展的fixed副本，不携带授权或内容证明。
      const outgoing = allocateOwnedSourceBytes(bytes.byteLength); Uint8Array.prototype.set.call(outgoing, bytes);
      return { kind: 'mobile-source-read', handle: request.handle, readId: request.readId, start: request.start, bytes: outgoing };
    } catch (error) {
      // lease 的真实验证错误先同步 abort；自动退休关闭 reader 不能遮掉随后返回的 SOURCE_CHANGED。
      // 显式资源 release 和仅关闭原 HTTP readId 仍返回原释放语义。
      if (record.explicitRelease || read.closed && !record.controller.signal.aborted) return released();
      record.failure = asFailure(error); await releaseRecord(record); throw new SourceError(record.failure);
    }
  }
  async function closeRead(handle: string, readId: string): Promise<void> {
    let read = reads.get(readId);
    if (read && read.handle !== handle) return fail(409, 'INVALID_REQUEST');
    if (!read) {
      if (reads.size >= MAX_READ_IDS) reclaimClosedReads();
      if (reads.size >= MAX_READ_IDS) return busy();
      // 原 close RPC 先到时，该 readId 不能稍后重新取得读取能力。
      read = { handle, readId, controller: new AbortController(), closed: true, nextOffset: null, pending: null, last: null, closing: null };
      reads.set(readId, read);
    }
    await closeReader(records.get(handle), read);
  }
  async function dispatch(raw: MobileOwnerSourceRequest): Promise<MobileOwnerSourceResult | MobileOwnerPrivateFailure> {
    if (!isMobileOwnerSourceRequest(raw)) return failure(400, 'INVALID_REQUEST');
    let request: MobileOwnerSourceRequest;
    try { request = structuredClone(raw); } catch { return failure(400, 'INVALID_REQUEST'); }
    try {
      let result: MobileOwnerSourceResult;
      switch (request.operation) {
        case 'prepare': result = await prepare(request.selection); break;
        case 'status': result=await status(request.handle);break;
        case 'capabilities': ownerCurrent();result={kind:'mobile-source-capabilities',resourceDsdToPcm:options.preparedCache?.qualified===true};break;
        case 'read': result = await readSource(request); break;
        case 'verify': case 'renew': {
          const record = await active(request.handle);
          try { current(record); await verifyRecord(record); if (request.operation === 'renew') {
            if(record.cached)await options.preparedCache!.renew(record.handle);else record.lease!.renew(permission(record));current(record); } }
          catch (error) { record.failure = asFailure(error); await releaseRecord(record); throw new SourceError(record.failure); }
          result = { kind: 'mobile-source-ack', operation: request.operation, handle: request.handle, readId: null, quiet: true }; break;
        }
        case 'close-read':
          await closeRead(request.handle, request.readId);
          result = { kind: 'mobile-source-ack', operation: request.operation, handle: request.handle, readId: request.readId, quiet: true }; break;
        case 'release': {
          const record = records.get(request.handle) ?? makeRecord(request.handle);
          await releaseRecord(record, true);
          result = { kind: 'mobile-source-ack', operation: request.operation, handle: request.handle, readId: null, quiet: true }; break;
        }
      }
      if (!isMobileOwnerSourceResult(result, request)) return failure(503, 'BUSY', true);
      return result;
    } catch (error) { return asFailure(error); }
  }
  function close(): Promise<void> {
    if (closing) return closing; closed = true;
    closing = (async () => {
      await Promise.all([...records.values()].map(record => releaseRecord(record, true)));
      await pool.close(); await options.preparedCache?.close();
    })(); return closing;
  }
  function resourceSnapshot() {
    let liveResources = 0, preparing = 0, releasing = 0, activeIo = 0, retainedFences = 0, ownedTickets = 0;
    for (const record of records.values()) {
      if (record.state === 'active') liveResources++;
      if (record.state === 'preparing') preparing++;
      if (record.state === 'releasing') releasing++;
      if (record.releaseHold) retainedFences++;
      if (record.capture) ownedTickets++;
      activeIo += record.lease?.resourceSnapshot().activeIo ?? 0;
    }
    return { liveResources, preparing, releasing, readers: countReaders(), activeIo, ...pool.resourceSnapshot(),
      tickets: ownedTickets, retainedFences, lanes: lanes.filter(lane => lane.record !== null).length,
      records: records.size, readTombstones: [...reads.values()].filter(read => read.closed).length, closing: closed };
  }
  return { dispatch, close, resourceSnapshot };
}
import { mobileRangeWindowCoreFacts } from './range-window-observer.js';
