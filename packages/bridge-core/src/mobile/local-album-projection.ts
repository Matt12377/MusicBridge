import { releaseTrackMetadata } from '../collection/local-album-browser/release-classification.js';
import type { MobileProjectionRow, MobileProjectionPage } from '../collection/local-album-browser/mobile-structure.js';
import type { LocalAlbumSourceMemberIdentity } from '../collection/local-album-browser/source-member-identity.js';
import { catalogTraceStep, catalogTraceEvent } from './catalog-private-trace.js';
import { createHash } from 'node:crypto';
import { localMetadataArtists } from '../library/local-artist-fields.js';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as waitOwner, setImmediate as yieldOwner } from 'node:timers/promises';
import {
  isLocalLibraryTrackDetail, isLocalCatalogText, mapMobileFileAudioParameters, mobileCatalogResponseSnapshot, mobileDataSnapshot,
  type LocalLibraryTrackDetail, type MobileAlbum, type MobileTrack,
} from '@music-bridge/contracts';
import type { CollectionRepository } from '../collection/repository.js';
import type { LocalAlbumOwnerService } from '../collection/local-album-browser/owner-port.js';
import type { LocalAlbumSqlMobileQuery, LocalAlbumSqlMobileRow } from '../collection/local-album-browser/sql-types.js';
import { LocalAlbumReadError } from '../collection/local-album-browser/grouping.js';
import {
  mobileAlbumId, mobileArtworkId, mobileArtworkRevisionHash, mobileGroupHash, mobileLocalContentDigest,
  mobileTrackId, parseMobileSourceLookup, parseMobileAlbumId, parseMobileArtworkId, parseMobileTrackId,
} from './local-album-identity.js';
import { MobileServiceError, type MobileOwnerArtworkSnapshot, type MobileOwnerCatalogRequest, type MobileOwnerCatalogSnapshot,
  type MobileOwnerCatalogSelectedRequest, type MobileOwnerCatalogSelectedSnapshot } from './types.js';
import { isMobileOwnerCatalogSelectedRequest } from './owner-protocol.js';
import { projectMobileOwnerLocalTrack } from './catalog-service.js';
import type { GovernanceOverlayProjector } from '../governance/overlay-projector.js';
import { foldAlbumsIntoWorks } from '../governance/work-folding.js';

type ProjectionRow = LocalAlbumSqlMobileRow | MobileProjectionRow;
type GroupHeader = Pick<ProjectionRow, 'album' | 'groupHash' | 'artworkSourceRevision'>;
export type MobileLocalAlbums = Pick<LocalAlbumOwnerService, 'privateMobile' | 'getArtwork'>;
const missing = (): never => { throw new MobileServiceError(404, 'INVALID_REQUEST'); };
const changed = (): never => { throw new MobileServiceError(409, 'SOURCE_CHANGED'); };
const unavailable = (): never => { throw new MobileServiceError(503, 'BUSY'); };
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const same = isDeepStrictEqual;
const query = (value: Partial<LocalAlbumSqlMobileQuery>): LocalAlbumSqlMobileQuery => ({
  kind: 'groups', offset: 0, limit: 1, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null, ...value,
});

const DISC_SUBDIR_RE = /(?:^|\/)(?:cd|disc)[\s_-]*\d+$/iu;

export interface RecentDirectoryAlbumCandidate {
  rootId: string;
  dir: string;
  albumDir: string;
  trackId: string;
  addedAt: string;
}

/** 复用原SQL、Root scope和成员事实；派生身份不写发行关系，也不构造另一份业务目录。 */
export function createMobileLocalAlbumProjection(options: {
  collection: CollectionRepository; datasetId: string; ownerEpoch: string; assertCurrent(): void;
  localAlbums: MobileLocalAlbums; playbackAvailable?(detail: LocalLibraryTrackDetail): boolean;
  playbackAvailableAsync?(detail: LocalLibraryTrackDetail): Promise<boolean>;
  dsdToPcmAvailable?: () => boolean; isPlaybackBusy?: () => boolean;
  governanceProjector?: GovernanceOverlayProjector;
}) {
  const { collection, datasetId, ownerEpoch, localAlbums } = options;
  // 只约束跨yield暂存的纯准备量；超界回原同步整页，不改变任何公开容量。
  const preparationLimit = 2 * 1024 * 1024, preparationFull = Symbol('mobile-catalog-preparation-full');
  let preparationBytes = 0;
  function guarded<T>(action: () => T): T {
    try { options.assertCurrent(); const result = action(); options.assertCurrent(); return result; }
    catch (error) {
      if (error instanceof LocalAlbumReadError) {
        if (error.code === 'SNAPSHOT_CHANGED') return changed();
        if (error.code === 'INVALID_REQUEST') return missing();
        if (error.code === 'CONTENT_LIMIT_EXCEEDED') throw new MobileServiceError(503, 'CONTENT_LIMIT_EXCEEDED');
        return unavailable();
      }
      throw error;
    }
  }
  async function refresh(): Promise<void> {
    options.assertCurrent();
    try { await localAlbums.privateMobile.refresh(); }
    catch (error) { guarded(() => { throw error; }); }
    options.assertCurrent();
  }
  const read = (request: LocalAlbumSqlMobileQuery) => guarded(() => {
    const page = localAlbums.privateMobile.current(request);
    if (page.total > 300000) throw new MobileServiceError(503, 'CONTENT_LIMIT_EXCEEDED');
    return page;
  });
  const currentRevision = () => guarded(() => localAlbums.privateMobile.revision());
  function single(request: LocalAlbumSqlMobileQuery): LocalAlbumSqlMobileRow {
    const page = read({ ...request, offset: 0, limit: 2 });
    if (page.total > 1) return changed();
    if (page.total !== 1 || page.items.length !== 1) return missing();
    const row = page.items[0]!;
    if (row.groupHash !== mobileGroupHash(row.album.rootId, row.album.id)) return changed();
    return row;
  }
  function group(id: string): { row: LocalAlbumSqlMobileRow; legacyEditionId: string | null } {
    const identity = parseMobileAlbumId(id, datasetId); if (!identity) return missing();
    if (identity.kind === 'canonical') return { row: single(query({ rootId: identity.rootId, albumKey: identity.albumKey })), legacyEditionId: null };
    const row = single(query({ editionId: identity.editionId }));
    if (row.album.editionId !== identity.editionId) return changed();
    return { row, legacyEditionId: identity.editionId };
  }
  function detailFor(row: ProjectionRow, legacyEditionId: string | null): LocalLibraryTrackDetail {
    const member = row.member; if (!member) return changed();
    return detailForMember(row.album.rootId, row.album.editionId, member.fact, member.editionLink, legacyEditionId);
  }
  function detailForMember(rootId: string, editionId: string | null, original: LocalAlbumSourceMemberIdentity['fact'],
    editionLink: LocalAlbumSourceMemberIdentity['editionLink'], legacyEditionId: string | null): LocalLibraryTrackDetail {
    const fact = original.summary, detail = collection.localCatalog.trackDetail(fact.track.id);
    if (!isLocalLibraryTrackDetail(detail) || !same(detail.track, fact.track) || !same(detail.asset, fact.asset)
      || !same(detail.metadata.effective, fact.metadata) || detail.track.assetId !== detail.asset.id
      || detail.asset.libraryRootId !== rootId) return changed();
    const root = collection.localCatalog.root(rootId), source = collection.sources.root(root.sourceRootId);
    if (root.role !== 'library' || root.revision !== detail.asset.rootRevision || !source.authorized
      || detail.asset.sourceRootId !== root.sourceRootId) return changed();
    if (legacyEditionId !== null && (editionId !== legacyEditionId || !editionLink
      || editionLink.editionId !== legacyEditionId || editionLink.trackId !== detail.track.id
      || !detail.editions.some(edition => edition.id === legacyEditionId))) return changed();
    options.assertCurrent(); return detail;
  }
  function resolveTrack(id: string) {
    return guarded(() => {
      const identity = parseMobileTrackId(id, datasetId); if (!identity) return missing();
      const legacy = identity.kind === 'legacy' ? identity.editionId : null;
      const selected = identity.kind === 'canonical'
        ? query({ kind: 'members', trackId: identity.trackId, groupHash: identity.groupHash })
        : (() => {
          // 先证明旧发行只对应一个实际分组，再核该组中的原成员关系。
          const album = single(query({ editionId: identity.editionId }));
          return query({ kind: 'members', rootId: album.album.rootId, albumKey: album.album.id,
            trackId: identity.trackId, editionId: identity.editionId });
        })();
      const row = single(selected), detail = detailFor(row, legacy);
      return { row, detail, legacyEditionId: legacy };
    });
  }
  function resolveSourceTrack(id: string): { detail: LocalLibraryTrackDetail } {
    return guarded(() => {
      const identity = parseMobileTrackId(id, datasetId); if (!identity) return missing();
      const reader = localAlbums.privateMobile.memberIdentity;
      if (!reader) return { detail: resolveTrack(id).detail };
      const result = reader({ trackId: identity.trackId, groupHash: identity.kind === 'canonical' ? identity.groupHash : null,
        editionId: identity.kind === 'legacy' ? identity.editionId : null });
      // 组织或全scope容量无法用窄作者证明时，保留原精确行为，不把合法库改成拒绝。
      if (result === null) return { detail: resolveTrack(id).detail };
      if (identity.kind === 'legacy') {
        if (result.legacyGroupCount !== 0 && result.legacyGroupCount !== 1) return changed();
        if (result.legacyGroupCount !== 1) return missing();
      }
      if (result.items.length > 1) return changed();
      if (result.items.length !== 1) return missing();
      const member = result.items[0]!;
      if (member.fact.summary.track.id !== identity.trackId || member.groupHash !== mobileGroupHash(member.rootId,member.albumKey)
        || (identity.kind === 'canonical' ? member.groupHash !== identity.groupHash : member.editionId !== identity.editionId)) return changed();
      return { detail: detailForMember(member.rootId,member.editionId,member.fact,member.editionLink,
        identity.kind === 'legacy' ? identity.editionId : null) };
    });
  }
  const dirOfRelative = (rel: string | undefined): string | undefined => {
    if (typeof rel !== 'string') return undefined;
    const slash = rel.lastIndexOf('/');
    return slash >= 0 ? rel.slice(0, slash) : '';
  };
  const trackDirMemo = new Map<string, string | undefined>();
  function resolveTrackDir(trackId: string): string | undefined {
    const gov = options.governanceProjector;
    const boundDir = gov?.getBoundDirForTrack(trackId);
    if (boundDir !== undefined) return boundDir;
    if (trackDirMemo.has(trackId)) return trackDirMemo.get(trackId);
    let resolved: string | undefined;
    try {
      const cat = collection?.localCatalog as Partial<CollectionRepository['localCatalog']> | undefined;
      if (cat && typeof cat.privateRead === 'function') {
        const rel = cat.privateRead(db => {
          const hit = db.prepare('SELECT a.relative FROM local_catalog_tracks t JOIN local_catalog_assets a ON a.id = t.asset_id WHERE t.id = ?').get(trackId);
          return typeof hit?.relative === 'string' ? hit.relative : undefined;
        });
        resolved = dirOfRelative(rel);
      } else if (cat && typeof cat.trackDetail === 'function' && typeof cat.privateAssetLocator === 'function') {
        const detail = cat.trackDetail(trackId);
        const loc = detail?.asset?.id ? cat.privateAssetLocator(detail.asset.id) : undefined;
        resolved = dirOfRelative(loc?.relative);
      }
    } catch {
      resolved = undefined;
    }
    if (trackDirMemo.size >= 32_768) trackDirMemo.clear();
    trackDirMemo.set(trackId, resolved);
    return resolved;
  }
  function resolveRowDir(row: GroupHeader): string | undefined {
    if ('directory' in row && typeof (row as { directory?: unknown }).directory === 'string') {
      return (row as { directory: string }).directory;
    }
    const memberRel = 'member' in row ? (row as { member?: { fact?: { relative?: string } } | null }).member?.fact?.relative : undefined;
    const memberDir = dirOfRelative(memberRel);
    if (memberDir !== undefined) return memberDir;
    const cachedDir = foldedMobileCache?.dirByAlbumKey.get(`${row.album.rootId}\0${row.album.id}`);
    if (cachedDir !== undefined) return cachedDir;
    const rep = row.album.representativeTrackId;
    if (rep) {
      const found = resolveTrackDir(rep);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  function resolveArtworkOverrideForRow(row: GroupHeader) {
    const gov = options.governanceProjector;
    if (!gov || !gov.hasArtworkOverrideForRoot(row.album.rootId)) return undefined;
    const byKey = gov.getArtworkOverrideByAlbumKey(row.album.rootId, row.album.id);
    if (byKey) return byKey;
    const dir = resolveRowDir(row);
    return dir !== undefined ? gov.getArtworkOverride(row.album.rootId, dir, row.album.id) : undefined;
  }
  function effectiveArtworkSourceRevision(row: GroupHeader): string {
    const rec = resolveArtworkOverrideForRow(row);
    if (rec) return hash([row.artworkSourceRevision, 'gov-art', rec.filePath, rec.updatedAt]);
    return row.artworkSourceRevision;
  }
  function cover(row: GroupHeader): string | undefined {
    const rec = resolveArtworkOverrideForRow(row);
    if (rec) {
      return mobileArtworkId(datasetId, row.album.id, hash([row.artworkSourceRevision, 'gov-art', rec.filePath, rec.updatedAt]));
    }
    return row.album.artworkState === 'missing' || row.album.artworkState === 'source-unavailable' ? undefined
      : mobileArtworkId(datasetId, row.album.id, row.artworkSourceRevision);
  }
  const filteredAlbumMembersCache = new Map<string, readonly ProjectionRow[]>();
  function cacheFilteredMembers(key: string, rows: readonly ProjectionRow[]): void {
    if (filteredAlbumMembersCache.size >= 8) {
      const oldest = filteredAlbumMembersCache.keys().next().value;
      if (oldest !== undefined) filteredAlbumMembersCache.delete(oldest);
    }
    filteredAlbumMembersCache.set(key, rows);
  }
  let foldedMobileCache: {
    key: string;
    rows: readonly LocalAlbumSqlMobileRow[];
    editionCountByKey: ReadonlyMap<string, number>;
    projectedByKey: ReadonlyMap<string, LocalAlbumSqlMobileRow['album']>;
    dirByAlbumKey: ReadonlyMap<string, string>;
    rowByDir: ReadonlyMap<string, LocalAlbumSqlMobileRow>;
    rowByRepTrackId: ReadonlyMap<string, LocalAlbumSqlMobileRow>;
  } | null = null;
  function indexMobileRowsByDir(
    items: readonly LocalAlbumSqlMobileRow[],
    projectedByKey?: ReadonlyMap<string, LocalAlbumSqlMobileRow['album']>,
  ): {
    rowByDir: Map<string, LocalAlbumSqlMobileRow>;
    rowByRepTrackId: Map<string, LocalAlbumSqlMobileRow>;
  } {
    const rowByDir = new Map<string, LocalAlbumSqlMobileRow>();
    const rowByRepTrackId = new Map<string, LocalAlbumSqlMobileRow>();
    const preferRow = (existing: LocalAlbumSqlMobileRow | undefined, candidate: LocalAlbumSqlMobileRow): boolean => {
      if (!existing) return true;
      const existingProj = projectedByKey?.get(`${existing.album.rootId}\0${existing.album.id}`) ?? existing.album;
      const candidateProj = projectedByKey?.get(`${candidate.album.rootId}\0${candidate.album.id}`) ?? candidate.album;
      return candidateProj.trackCount > existingProj.trackCount;
    };
    for (const row of items) {
      const k = `${row.album.rootId}\0${row.album.id}`;
      const projected = projectedByKey?.get(k) ?? row.album;
      if (projected.trackCount <= 0 || projected.masterKind === 'whole-disc-split') continue;
      if (row.album.representativeTrackId && preferRow(rowByRepTrackId.get(row.album.representativeTrackId), row)) {
        rowByRepTrackId.set(row.album.representativeTrackId, row);
      }
      const dir = typeof row.directory === 'string' ? row.directory : '';
      if (!dir) continue;
      const dirKey = `${row.album.rootId}\0${dir}`;
      if (preferRow(rowByDir.get(dirKey), row)) {
        rowByDir.set(dirKey, row);
      }
      if (DISC_SUBDIR_RE.test(dir)) {
        const parentDir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
        if (parentDir) {
          const parentKey = `${row.album.rootId}\0${parentDir}`;
          if (!rowByDir.has(parentKey)) {
            rowByDir.set(parentKey, row);
          }
        }
      }
    }
    return { rowByDir, rowByRepTrackId };
  }
  function getFoldedMobileAlbums(initial: string): {
    rows: readonly LocalAlbumSqlMobileRow[];
    editionCountByKey: ReadonlyMap<string, number>;
    projectedByKey: ReadonlyMap<string, LocalAlbumSqlMobileRow['album']>;
    rowByDir: ReadonlyMap<string, LocalAlbumSqlMobileRow>;
    rowByRepTrackId: ReadonlyMap<string, LocalAlbumSqlMobileRow>;
  } | null {
    const gov = options.governanceProjector;
    const readAll = localAlbums.privateMobile.allGroups;
    if (!gov || !readAll) return null;
    const key = `${initial}\0${gov.foldingRevision()}`;
    if (foldedMobileCache && foldedMobileCache.key === key) {
      return {
        rows: foldedMobileCache.rows,
        editionCountByKey: foldedMobileCache.editionCountByKey,
        projectedByKey: foldedMobileCache.projectedByKey,
        rowByDir: foldedMobileCache.rowByDir,
        rowByRepTrackId: foldedMobileCache.rowByRepTrackId,
      };
    }
    const all = guarded(() => readAll());
    if (all.revision !== initial) return changed();
    const rowByKey = new Map<string, LocalAlbumSqlMobileRow>();
    const projectedByKey = new Map<string, LocalAlbumSqlMobileRow['album']>();
    const dirByAlbumKey = new Map<string, string>();
    const projectedSummaries = all.items.map(row => {
      const k = `${row.album.rootId}\0${row.album.id}`;
      rowByKey.set(k, row);
      if (typeof row.directory === 'string') dirByAlbumKey.set(k, row.directory);
      const dirResolver = typeof row.directory === 'string' ? () => row.directory as string : resolveTrackDir;
      const projected = gov.projectLocalAlbumSummary(row.album, dirResolver);
      projectedByKey.set(k, projected);
      return projected;
    });
    const folded = foldAlbumsIntoWorks(projectedSummaries, {
      foldMultiEditions: true,
      includeWholeDiscBackups: false,
      includeEmptyAlbums: false,
      canonicalizeArtist: name => gov.canonicalizeArtistName(name),
      isPinnedPrimary: item => gov.isPinnedPrimaryAlbum(item.rootId, item.sourceLabel),
    });
    const rows: LocalAlbumSqlMobileRow[] = [];
    const editionCountByKey = new Map<string, number>();
    for (const work of folded.works) {
      const k = `${work.primary.rootId}\0${work.primary.id}`;
      const orig = rowByKey.get(k);
      if (!orig) continue;
      rows.push(orig);
      if (work.editionCount >= 2) editionCountByKey.set(k, work.editionCount);
    }
    const { rowByDir, rowByRepTrackId } = indexMobileRowsByDir(all.items, projectedByKey);
    foldedMobileCache = { key, rows, editionCountByKey, projectedByKey, dirByAlbumKey, rowByDir, rowByRepTrackId };
    return { rows, editionCountByKey, projectedByKey, rowByDir, rowByRepTrackId };
  }
  function resolveRecentDirectoryAlbums(
    entries: readonly RecentDirectoryAlbumCandidate[],
    expectedRevision: string,
    limit: number,
  ): { items: Array<{ album: MobileAlbum; addedAt: string }>; libraryRevision: string } | null {
    const readAll = localAlbums.privateMobile.allGroups;
    if (!readAll) return null;
    const initial = currentRevision();
    const start = revision(initial, true);
    if (start !== expectedRevision) return changed();
    let rowByDir: ReadonlyMap<string, LocalAlbumSqlMobileRow>;
    let rowByRepTrackId: ReadonlyMap<string, LocalAlbumSqlMobileRow>;
    let editionCountByKey: ReadonlyMap<string, number> | undefined;
    let projectedByKey: ReadonlyMap<string, LocalAlbumSqlMobileRow['album']> | undefined;
    const folded = getFoldedMobileAlbums(initial);
    if (folded) {
      rowByDir = folded.rowByDir;
      rowByRepTrackId = folded.rowByRepTrackId;
      editionCountByKey = folded.editionCountByKey;
      projectedByKey = folded.projectedByKey;
    } else {
      const all = guarded(() => readAll());
      if (all.revision !== initial) return changed();
      const indexed = indexMobileRowsByDir(all.items);
      rowByDir = indexed.rowByDir;
      rowByRepTrackId = indexed.rowByRepTrackId;
    }
    const items: Array<{ album: MobileAlbum; addedAt: string }> = [];
    const seenIds = new Set<string>();
    for (const entry of entries) {
      if (items.length >= limit) break;
      const row = rowByDir.get(`${entry.rootId}\0${entry.dir}`)
        ?? rowByDir.get(`${entry.rootId}\0${entry.albumDir}`)
        ?? rowByRepTrackId.get(entry.trackId);
      if (!row) continue;
      const k = `${row.album.rootId}\0${row.album.id}`;
      const resolvedAlbum = guarded(() => album(initial, row, null, editionCountByKey?.get(k), projectedByKey?.get(k)));
      if (seenIds.has(resolvedAlbum.id)) continue;
      seenIds.add(resolvedAlbum.id);
      items.push({ album: resolvedAlbum, addedAt: entry.addedAt });
    }
    if (currentRevision() !== initial) return changed();
    return { items, libraryRevision: start };
  }
  function album(
    initial: string,
    row: GroupHeader,
    legacyEditionId: string | null = null,
    foldedEditionCount?: number,
    preProjectedSummary?: GroupHeader['album'],
  ): MobileAlbum {
    const artworkId = cover(row);
    const dirResolver = 'directory' in row && typeof (row as { directory?: unknown }).directory === 'string'
      ? () => (row as { directory: string }).directory
      : resolveTrackDir;
    const projected = preProjectedSummary ?? (options.governanceProjector
      ? options.governanceProjector.projectLocalAlbumSummary(row.album, dirResolver)
      : row.album);
    // 已完成版本折叠后再展示当前发行的已核准艺人，避免改变版本组或首选版。
    const summary = options.governanceProjector?.presentAlbumCredits?.(projected, initial) ?? projected;
    const baseEdition = summary.versionLabel ?? '';
    const editionLabel = foldedEditionCount !== undefined && foldedEditionCount >= 2
      ? (baseEdition ? `${baseEdition} · ${foldedEditionCount}版` : `${foldedEditionCount} 个版本`)
      : baseEdition;
    const result = mobileCatalogResponseSnapshot('album', {
      id: legacyEditionId === null ? mobileAlbumId(datasetId, summary.rootId, summary.id) : `la:${datasetId}:${legacyEditionId}`,
      title: summary.title, artists: [...summary.artists], source: 'local', editionLabel,
      trackCount: summary.trackCount, ...(artworkId === undefined ? {} : { artworkId }),
    });
    if (!result.ok) return unavailable(); return result.value;
  }
  interface PreparedTrackParts {
    detail: LocalLibraryTrackDetail;
    checkAvailability: boolean;
    rowOrdinal: number | null;
    build(available: boolean): MobileTrack;
  }
  function prepareTrackParts(row: GroupHeader, relative: string | undefined, original: LocalLibraryTrackDetail, enabled: boolean,
    legacyEditionId: string | null, rowOrdinal: number | null, retain?: (value: unknown) => void): PreparedTrackParts {
    const detail = { ...original, fileParameters: catalogTraceStep('owner.item.file-parameters', () => {
      const parameters = enabled ? collection.localScan.privateDisplayFileParameters(original.track.id, original.asset, 'mobile-catalog')
        : collection.localScan.privateDisplayFileParameters(original.track.id, original.asset);
      if (!parameters) return unavailable(); return parameters;
    }, rowOrdinal) };
    const title = catalogTraceStep('owner.item.title', () => {
      if (detail.metadata.effective.title) return detail.metadata.effective.title;
      // 只借原同scope页内位置的末组件展示，不读取源文件或把回退写回元数据/内容身份。
      if (typeof relative === 'string') {
        const name = relative.slice(relative.lastIndexOf('/') + 1), dot = name.lastIndexOf('.');
        const stem = dot < 0 ? name : name.slice(0, dot);
        if (isLocalCatalogText(stem) && !/[\u0080-\u009f\\]/u.test(stem) && stem !== '.' && stem !== '..') return stem;
      }
      return '来源未提供标题';
    }, rowOrdinal);
    let durationMs = detail.fileParameters.durationMs;
    const segment = detail.track.segment;
    if (segment !== null) durationMs = catalogTraceStep('owner.item.segment', () => {
      if (detail.asset.sampleFrames === null || detail.asset.timebaseHz !== segment.timebaseHz) return unavailable();
      const start = BigInt(segment.startFrame), end = BigInt(segment.endFrameExclusive), rate = BigInt(segment.timebaseHz);
      if (start >= end || end > BigInt(detail.asset.sampleFrames)) return unavailable();
      const duration = ((end - start) * 1000n + rate / 2n) / rate;
      if (duration > BigInt(Number.MAX_SAFE_INTEGER)) return unavailable(); return Number(duration);
    }, rowOrdinal);
    const rawArtists = localMetadataArtists(relative ? releaseTrackMetadata(detail.metadata.effective, relative, row.album) : detail.metadata.effective);
    const projectedMobile = options.governanceProjector
      ? options.governanceProjector.projectMobileTrackFields({
        trackId: detail.track.id,
        assetId: detail.asset.id,
        title,
        artists: rawArtists,
        editionLabel: row.album.versionLabel ?? '',
        durationMs,
      })
      : { title, artists: rawArtists, editionLabel: row.album.versionLabel ?? '', durationMs };
    const effectiveTitle = projectedMobile.title;
    const effectiveArtists = projectedMobile.artists;
    const effectiveEditionLabel = projectedMobile.editionLabel;
    // 没有准确时长时保留本地展示行，不补零、不按文件大小猜测，也不授予播放资格。
    const duration = catalogTraceStep('owner.item.duration', () => projectedMobile.durationMs, rowOrdinal);
    const effectiveFileParams = duration !== null && detail.fileParameters.durationMs === null
      ? { ...detail.fileParameters, durationMs: duration }
      : detail.fileParameters;
    const detailForAvailability = effectiveFileParams === detail.fileParameters
      ? detail
      : { ...detail, fileParameters: effectiveFileParams };
    const audio = catalogTraceStep('owner.item.audio-map', () => { const mapped = mapMobileFileAudioParameters(effectiveFileParams); if (!mapped.ok) return unavailable(); return mapped; }, rowOrdinal);
    const content = catalogTraceStep('owner.item.dto', () => mobileLocalContentDigest(datasetId, detail), rowOrdinal),
      artworkId = catalogTraceStep('owner.item.artwork', () => cover(row), rowOrdinal);
    const rootId = row.album.rootId, albumKey = row.album.id, groupHash = row.groupHash, versionLabel = effectiveEditionLabel || row.album.versionLabel;
    retain?.({ detail: detailForAvailability, rootId, albumKey, groupHash, versionLabel, title: effectiveTitle, duration, audio: audio.value,
      content, artworkId: artworkId ?? null, enabled, legacyEditionId, rowOrdinal });
    const suppressed = options.governanceProjector?.isSuppressedTrack(detail.track.id) === true;
    const checkAvailability = !suppressed && duration !== null && enabled;
    const build = (available: boolean): MobileTrack => {
      const availability = available ? 'available' as const : 'unavailable' as const;
      if (legacyEditionId !== null) {
        const edition = detail.editions.find(value => value.id === legacyEditionId); if (!edition) return changed();
        // 旧引用保留公共mapper原有发行/修订守门；目录分支不向detail.editions补造关系。
        return catalogTraceStep('owner.item.dto-validation', () => projectMobileOwnerLocalTrack({ detail: detailForAvailability, binding: {
          localTrackId: detail.track.id, assetId: detail.asset.id, fileRevision: detail.asset.fileRevision,
          selectionRevision: detail.track.selectionRevision, segmentId: segment?.id ?? null,
          editionId: legacyEditionId, editionRevision: edition.revision,
          trackId: `lt:${datasetId}:${detail.track.id}:${legacyEditionId}`, sourceItemId: `ls:${datasetId}:${detail.asset.id}`,
          albumId: `la:${datasetId}:${legacyEditionId}`, versionId: `lv:${content}`, contentRevision: `lc:${content}`,
        }, projection: { title: effectiveTitle, artists: effectiveArtists,
          editionLabel: effectiveEditionLabel || edition.edition, availability,
          ...(artworkId === undefined ? {} : { artworkId }) } }), rowOrdinal);
      }
      const result = catalogTraceStep('owner.item.dto-validation', () => mobileCatalogResponseSnapshot('track', {
        id: legacyEditionId === null ? mobileTrackId(datasetId, detail.track.id, groupHash) : `lt:${datasetId}:${detail.track.id}:${legacyEditionId}`,
        title: effectiveTitle, artists: effectiveArtists,
        albumId: legacyEditionId === null ? mobileAlbumId(datasetId, rootId, albumKey) : `la:${datasetId}:${legacyEditionId}`,
        source: 'local', sourceItemId: `ls:${datasetId}:${detail.asset.id}`, versionId: `lv:${content}`, contentRevision: `lc:${content}`,
        editionLabel: effectiveEditionLabel, durationMs: duration, audio: audio.value,
        availability,
        ...(artworkId === undefined ? {} : { artworkId }),
      }), rowOrdinal);
      return catalogTraceStep('owner.item.dto', () => { if (!result.ok) return unavailable(); return result.value; }, rowOrdinal);
    };
    return { detail: detailForAvailability, checkAvailability, rowOrdinal, build };
  }
  function prepareTrack(row: ProjectionRow, enabled: boolean, legacyEditionId: string | null = null,
    rowOrdinal: number|null = null, retain?: (value: unknown) => void): () => MobileTrack {
    const original = catalogTraceStep('owner.item.detail', () => detailFor(row, legacyEditionId), rowOrdinal);
    return prepareTrackFact(row, row.member?.fact.relative, original, enabled, legacyEditionId, rowOrdinal, retain);
  }
  function prepareTrackFact(row: GroupHeader, relative: string | undefined, original: LocalLibraryTrackDetail, enabled: boolean,
    legacyEditionId: string | null, rowOrdinal: number | null, retain?: (value: unknown) => void): () => MobileTrack {
    const parts = prepareTrackParts(row, relative, original, enabled, legacyEditionId, rowOrdinal, retain);
    return () => {
      const available = catalogTraceStep('owner.item.availability',
        () => parts.checkAvailability && options.playbackAvailable?.(parts.detail) === true, parts.rowOrdinal);
      return parts.build(available);
    };
  }
  async function resolveTrackPartsAsync(parts: PreparedTrackParts, afterCheck?: () => void): Promise<MobileTrack> {
    if (!parts.checkAvailability) return guarded(() => parts.build(false));
    if (!options.playbackAvailableAsync) {
      return guarded(() => {
        const available = catalogTraceStep('owner.item.availability', () => options.playbackAvailable?.(parts.detail) === true, parts.rowOrdinal);
        return parts.build(available);
      });
    }
    options.assertCurrent();
    const available = await options.playbackAvailableAsync(parts.detail);
    afterCheck?.();
    return guarded(() => parts.build(available));
  }
  const track = (row: ProjectionRow, enabled: boolean, legacyEditionId: string | null = null, rowOrdinal: number|null = null): MobileTrack =>
    prepareTrack(row, enabled, legacyEditionId, rowOrdinal)();
  const revision = (scopeRevision: string, enabled: boolean): string => 'mr:' + hash([
    datasetId, ownerEpoch, scopeRevision, 'MOBILE_DIRECTORY_V1', enabled, options.dsdToPcmAvailable?.() === true,
    ...(options.governanceProjector ? ['GOV_FOLD_V2', options.governanceProjector.foldingRevision(),
      options.governanceProjector.albumCreditRevision?.(scopeRevision) ?? ''] : []),
  ]);
  // 与目录 DTO 共用唯一修订作者；内容围栏不为取得水位执行整页 SQL。
  const catalogRevision = (enabled = false): string => guarded(() => revision(currentRevision(), enabled));
  function catalogPage(request: MobileOwnerCatalogRequest) {
      const enabled = request.catalogPlaybackEnabled === true, initial = catalogTraceStep('owner.revision', currentRevision), start = revision(initial, enabled);
      catalogTraceStep('owner.revision', () => { if (request.expectedRevision !== null && request.expectedRevision !== start) return changed(); });
      const albums = request.operation === 'listAlbums' || request.operation === 'getAlbum';
      let filter = query({ kind: albums ? 'groups' : 'members', offset: request.offset, limit: request.limit, query: request.q });
      let legacyEditionId: string | null = null;
      if (request.albumId !== null || request.operation === 'getAlbum') {
        const selected = group(request.operation === 'getAlbum' ? request.itemId! : request.albumId!);
        filter = { ...filter, rootId: selected.row.album.rootId, albumKey: selected.row.album.id };
        legacyEditionId = selected.legacyEditionId;
      }
      if (request.operation === 'getTrack') {
        const sourceTrackId = parseMobileSourceLookup(request.itemId!);
        const selected = sourceTrackId ? (() => {
          const row = single(query({ kind: 'members', trackId: sourceTrackId }));
          if (row.member?.fact.summary.track.id !== sourceTrackId) return changed();
          return { row, detail: detailFor(row, null), legacyEditionId: null };
        })() : resolveTrack(request.itemId!);
        if (sourceTrackId) {
          return { enabled, initial, start, albums, legacyEditionId: null,
            page: { revision: initial, total: 1, items: [selected.row] } };
        }
        filter = { ...filter, rootId: selected.row.album.rootId, albumKey: selected.row.album.id, trackId: selected.detail.track.id };
        legacyEditionId = selected.legacyEditionId;
      }
      if (request.operation === 'listAlbums' && request.q === '' && request.albumId === null) {
        const folded = getFoldedMobileAlbums(initial);
        if (folded) {
          const items = folded.rows.slice(request.offset, request.offset + request.limit);
          return {
            enabled, initial, start, albums, legacyEditionId: null,
            editionCountByKey: folded.editionCountByKey,
            projectedByKey: folded.projectedByKey,
            page: { revision: initial, total: folded.rows.length, items },
          };
        }
      }
      const rawPage = catalogTraceStep('owner.sql-page', () => read(filter));
      catalogTraceEvent('owner.sql-page','ok',{count:rawPage.items.length});
      if (request.operation.startsWith('get') && rawPage.total !== 1) return missing();
      const page = !albums && request.operation === 'listTracks' && request.albumId !== null && options.governanceProjector?.hasSuppressedTracks()
        ? (() => {
          const gov = options.governanceProjector!;
          const sampleRow = rawPage.items[0];
          const sampleRoot = filter.rootId ?? sampleRow?.album.rootId ?? '';
          const sampleDir = sampleRow ? resolveRowDir(sampleRow) : undefined;
          const albumAffected = gov.hasSuppressedTracksInDirScope(sampleRoot, sampleDir)
            || rawPage.items.some(row => row.member && gov.isSuppressedTrack(row.member.fact.summary.track.id));
          if (!albumAffected) return rawPage;
          const cacheKey = `${initial}\0${gov.foldingRevision()}\0${filter.rootId ?? ''}\0${filter.albumKey ?? ''}`;
          let kept = filteredAlbumMembersCache.get(cacheKey) as LocalAlbumSqlMobileRow[] | undefined;
          if (!kept) {
            const allMembers: LocalAlbumSqlMobileRow[] = [];
            if (request.offset === 0 && rawPage.total <= request.limit) {
              allMembers.push(...rawPage.items);
            } else {
              for (let off = 0; off < rawPage.total; off += 100) {
                const chunk = off === request.offset && request.limit === 100
                  ? rawPage
                  : read({ ...filter, offset: off, limit: 100 });
                if (chunk.revision !== initial) return changed();
                allMembers.push(...chunk.items);
                if (chunk.items.length === 0) break;
              }
            }
            kept = allMembers.filter(row => !row.member || !gov.isSuppressedTrack(row.member.fact.summary.track.id));
            cacheFilteredMembers(cacheKey, kept);
          }
          return { ...rawPage, total: kept.length, items: kept.slice(request.offset, request.offset + request.limit) };
        })()
        : rawPage;
      return { enabled, initial, start, albums, legacyEditionId, editionCountByKey: undefined as ReadonlyMap<string, number> | undefined, projectedByKey: undefined as ReadonlyMap<string, LocalAlbumSqlMobileRow['album']> | undefined, page };
  }
  function withParametersFrame<T>(read: () => T): T {
    return typeof collection.localScan.privateWithDisplayFileParametersRead === 'function'
      ? collection.localScan.privateWithDisplayFileParametersRead(read) : read();
  }
  /** 同一原作者水位下最多100项；索引不提供元数据、播放资格或文件身份。 */
  async function selected(input: MobileOwnerCatalogSelectedRequest): Promise<MobileOwnerCatalogSelectedSnapshot> {
    const captured = mobileDataSnapshot(input, undefined, 'request');
    if (!captured.ok || !isMobileOwnerCatalogSelectedRequest(captured.value)) throw new MobileServiceError(400, 'INVALID_REQUEST');
    const request = captured.value, enabled = request.catalogPlaybackEnabled === true;
    const initial = currentRevision(), stamp = collection.readonlySnapshotStamp(), start = revision(initial, enabled);
    const check = (): void => guarded(() => {
      if (currentRevision() !== initial || request.sourceRevision !== initial || !same(collection.readonlySnapshotStamp(), stamp)) return changed();
    });
    check();
    let held = 0;
    const retain = (value: unknown): number => {
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (preparationBytes + bytes > preparationLimit) throw new MobileServiceError(503, 'CONTENT_LIMIT_EXCEEDED');
      preparationBytes += bytes; held += bytes; return bytes;
    };
    const release = (bytes: number): void => { preparationBytes -= bytes; held -= bytes; };
    type SelectedGroup = { row: ProjectionRow; legacyEditionId: string | null };
    const structure = localAlbums.privateMobile.structure, headers = new Map<string, SelectedGroup>();
    const headerFlights = new Map<string, Promise<SelectedGroup>>();
    async function isolatedOne(filter: LocalAlbumSqlMobileQuery): Promise<MobileProjectionRow> {
      let page: MobileProjectionPage;
      try { page = await structure!({ ...filter, offset: 0, limit: 2 }); }
      catch (error) { check(); return guarded(() => { throw error; }); }
      check();
      if (page.revision !== initial || page.total > 1) return changed();
      if (page.total !== 1 || page.items.length !== 1) return missing();
      const row = page.items[0]!;
      if (row.groupHash !== mobileGroupHash(row.album.rootId, row.album.id)) return changed();
      return row;
    }
    async function header(id: string): Promise<SelectedGroup> {
      const saved = headers.get(id); if (saved) return saved;
      const inflight = headerFlights.get(id); if (inflight) return inflight;
      const load = (async (): Promise<SelectedGroup> => {
        let value: SelectedGroup;
        if (!structure) value = guarded(() => group(id));
        else {
          const identity = parseMobileAlbumId(id, datasetId); if (!identity) return missing();
          const row = await isolatedOne(query(identity.kind === 'canonical'
            ? { rootId: identity.rootId, albumKey: identity.albumKey } : { editionId: identity.editionId }));
          if (identity.kind === 'legacy' && row.album.editionId !== identity.editionId) return changed();
          value = { row, legacyEditionId: identity.kind === 'legacy' ? identity.editionId : null };
        }
        check();
        const existing = headers.get(id);
        if (existing) return existing;
        retain(value); headers.set(id, value); return value;
      })();
      headerFlights.set(id, load);
      try { return await load; }
      finally { if (headerFlights.get(id) === load) headerFlights.delete(id); }
    }
    async function exactTrack(id: string): Promise<SelectedGroup> {
      if (!structure) return guarded(() => resolveTrack(id));
      const identity = parseMobileTrackId(id, datasetId); if (!identity) return missing();
      const legacy = identity.kind === 'legacy' ? await header(`la:${datasetId}:${identity.editionId}`) : null;
      const row = await isolatedOne(query(identity.kind === 'canonical'
        ? { kind: 'members', trackId: identity.trackId, groupHash: identity.groupHash }
        : { kind: 'members', rootId: legacy!.row.album.rootId, albumKey: legacy!.row.album.id,
          trackId: identity.trackId, editionId: identity.editionId }));
      return { row, legacyEditionId: legacy?.legacyEditionId ?? null };
    }
    const items: Array<MobileAlbum | MobileTrack> = [];
    try {
      if (request.kind === 'albums') {
        const folded = getFoldedMobileAlbums(initial);
        const editionCountByKey = folded?.editionCountByKey;
        const projectedByKey = folded?.projectedByKey;
        const editionFor = (row: GroupHeader) => editionCountByKey?.get(`${row.album.rootId}\0${row.album.id}`);
        const projectedFor = (row: GroupHeader, legacy: string | null) => legacy === null ? projectedByKey?.get(`${row.album.rootId}\0${row.album.id}`) : undefined;
        if (structure && request.ids.length > 1) {
          const uniqueIds = [...new Set(request.ids)];
          const HEADER_CONCURRENCY = 12;
          let nextIdx = 0, firstError: unknown = null, hasError = false;
          await Promise.all(Array.from({ length: Math.min(HEADER_CONCURRENCY, uniqueIds.length) }, async () => {
            while (!hasError && nextIdx < uniqueIds.length) {
              const targetId = uniqueIds[nextIdx++]!;
              try {
                check();
                await header(targetId);
              } catch (error) {
                if (!hasError) { hasError = true; firstError = error; }
                return;
              }
            }
          }));
          if (hasError) throw firstError;
          await yieldOwner();
          check();
          for (const id of request.ids) {
            const value = headers.get(id) ?? await header(id);
            const item = guarded(() => album(initial, value.row, value.legacyEditionId, editionFor(value.row), projectedFor(value.row, value.legacyEditionId)));
            if (item.id !== id) return changed();
            retain(item); items.push(item);
          }
        } else {
          for (let index = 0; index < request.ids.length; index++) {
            check();
            const id = request.ids[index]!;
            const value = await header(id); check();
            const item = guarded(() => album(initial, value.row, value.legacyEditionId, editionFor(value.row), projectedFor(value.row, value.legacyEditionId)));
            if (item.id !== id) return changed();
            retain(item); items.push(item);
            if (index + 1 < request.ids.length) await yieldOwner();
          }
        }
      } else {
        type ParsedTrackId = NonNullable<ReturnType<typeof parseMobileTrackId>>;
        type MemberFact = NonNullable<ReturnType<NonNullable<typeof localAlbums.privateMobile.memberIdentity>>>['items'][number];
        interface TrackSelectionEntry {
          index: number;
          id: string;
          identity: ParsedTrackId;
          member: MemberFact | null;
          value?: SelectedGroup;
        }
        const entries: TrackSelectionEntry[] = [];
        let temporaryMemberBytes = 0;
        try {
          for (let index = 0; index < request.ids.length; index++) {
            check();
            const id = request.ids[index]!;
            const identity = parseMobileTrackId(id, datasetId); if (!identity) return missing();
            const member = guarded(() => {
              const result = localAlbums.privateMobile.memberIdentity?.({ trackId: identity.trackId,
                groupHash: identity.kind === 'canonical' ? identity.groupHash : null, editionId: identity.kind === 'legacy' ? identity.editionId : null });
              if (result === undefined || result === null) return null;
              if (identity.kind === 'legacy') {
                if (result.legacyGroupCount !== 0 && result.legacyGroupCount !== 1) return changed();
                if (result.legacyGroupCount !== 1) return missing();
              }
              if (result.items.length > 1) return changed();
              if (result.items.length !== 1) return missing();
              const fact = result.items[0]!;
              if (fact.fact.summary.track.id !== identity.trackId || fact.groupHash !== mobileGroupHash(fact.rootId, fact.albumKey)
                || (identity.kind === 'canonical' ? fact.groupHash !== identity.groupHash : fact.editionId !== identity.editionId)) return changed();
              return fact;
            });
            if (member !== null) temporaryMemberBytes += retain(member);
            entries.push({ index, id, identity, member });
          }
          // 保留一次事件循环让出，确保扫描/主库并发变更及前台调度在读取头与校验前立即可见。
          if (entries.length > 1) { await yieldOwner(); check(); }
          for (const entry of entries) {
            check();
            if (entry.member === null) {
              // 窄证明不足仍读原精确成员；生产在隔离SQL中执行，不能阻塞原Owner重建整库。
              entry.value = await exactTrack(entry.id);
            } else {
              entry.value = await header(entry.identity.kind === 'canonical'
                ? mobileAlbumId(datasetId, entry.member.rootId, entry.member.albumKey)
                : `la:${datasetId}:${entry.identity.editionId}`);
            }
            check();
          }
          const prepared: Array<{ id: string; parts: PreparedTrackParts }> = guarded(() => withParametersFrame(() =>
            entries.map(entry => {
              const value = entry.value!;
              if (entry.member === null) {
                const original = catalogTraceStep('owner.item.detail', () => detailFor(value.row, value.legacyEditionId), entry.index + 1);
                return { id: entry.id, parts: prepareTrackParts(value.row, value.row.member?.fact.relative, original, enabled, value.legacyEditionId, entry.index + 1) };
              }
              if (value.row.groupHash !== entry.member.groupHash || value.row.album.rootId !== entry.member.rootId
                || value.row.album.id !== entry.member.albumKey || value.row.album.editionId !== entry.member.editionId) return changed();
              // await后从真实Owner重读detail和资格，不能把窄成员当完整投影行。
              const detail = detailForMember(entry.member.rootId, entry.member.editionId, entry.member.fact, entry.member.editionLink, value.legacyEditionId);
              return { id: entry.id, parts: prepareTrackParts(value.row, entry.member.fact.relative, detail, enabled, value.legacyEditionId, entry.index + 1) };
            }),
          ));
          release(temporaryMemberBytes);
          temporaryMemberBytes = 0;
          const resolved = new Array<MobileTrack>(prepared.length);
          if (options.playbackAvailableAsync && enabled && prepared.length > 1) {
            const AVAILABILITY_CONCURRENCY = 16;
            let cursor = 0, firstError: unknown = null, hasError = false;
            await Promise.all(Array.from({ length: Math.min(AVAILABILITY_CONCURRENCY, prepared.length) }, async () => {
              while (cursor < prepared.length && !hasError) {
                const idx = cursor++;
                try {
                  const item = await resolveTrackPartsAsync(prepared[idx]!.parts, check);
                  if (item.id !== prepared[idx]!.id) changed();
                  resolved[idx] = item;
                } catch (error) {
                  if (!hasError) { hasError = true; firstError = error; }
                  return;
                }
              }
            }));
            if (hasError) throw firstError;
          } else {
            for (let index = 0; index < prepared.length; index++) {
              check();
              const item = await resolveTrackPartsAsync(prepared[index]!.parts, check);
              if (item.id !== prepared[index]!.id) return changed();
              resolved[index] = item;
            }
          }
          for (const item of resolved) { retain(item); items.push(item); }
        } finally {
          if (temporaryMemberBytes > 0) release(temporaryMemberBytes);
        }
      }
      check();
      return { datasetId, ownerEpoch, sourceRevision: initial, libraryRevision: start, kind: request.kind, items };
    } finally { preparationBytes -= held; }
  }
  function sealCatalog(request: MobileOwnerCatalogRequest, selected: { page: { revision: string; total: number }; initial: string; start: string }, items: Array<MobileAlbum | MobileTrack>): MobileOwnerCatalogSnapshot {
    const { page, initial, start } = selected;
    catalogTraceStep('owner.page-seal', () => { if (page.revision !== initial || currentRevision() !== initial) return changed(); });
    return { datasetId, ownerEpoch, libraryRevision: start, operation: request.operation,
      offset: request.offset, limit: request.limit, total: page.total, items };
  }
  function catalog(request: MobileOwnerCatalogRequest): MobileOwnerCatalogSnapshot {
    return guarded(() => {
      const selected = catalogPage(request), { page, initial, enabled, albums, legacyEditionId, editionCountByKey, projectedByKey } = selected;
      const mapItems = () => page.items.map((row,index) => {
        const k = `${row.album.rootId}\0${row.album.id}`;
        return albums
          ? album(initial, row, legacyEditionId, editionCountByKey?.get(k), projectedByKey?.get(k))
          : track(row, enabled, legacyEditionId, index + 1);
      });
      // 旧只读注入端口仍走原逐项核验；真实Store只为同步曲目页建立解析帧。
      const items = !albums ? withParametersFrame(mapItems) : mapItems();
      return sealCatalog(request, selected, items);
    });
  }
  async function catalogIsolated(request: MobileOwnerCatalogRequest): Promise<MobileOwnerCatalogSnapshot> {
    const checkDeadline = (): void => {
      options.assertCurrent();
      if (request.deadlineAtMs !== undefined && Date.now() >= request.deadlineAtMs) throw new MobileServiceError(503, 'BUSY', true, 1000);
    };
    checkDeadline();
    const structure = localAlbums.privateMobile.structure!;
    const enabled = request.catalogPlaybackEnabled === true, initial = currentRevision(), start = revision(initial, enabled);
    if (request.expectedRevision !== null && request.expectedRevision !== start) return changed();
    const readPage = async (filter: LocalAlbumSqlMobileQuery): Promise<MobileProjectionPage> => {
      checkDeadline();
      try {
        const page = await structure(filter, request.deadlineAtMs !== undefined ? { deadlineAtMs: request.deadlineAtMs } : undefined);
        checkDeadline();
        return guarded(() => page);
      } catch (error) {
        if (error instanceof MobileServiceError) throw error;
        return guarded(() => { throw error; });
      }
    };
    const one = async (filter: LocalAlbumSqlMobileQuery): Promise<{ row: MobileProjectionRow; revision: string }> => {
      const page = await readPage({ ...filter, offset: 0, limit: 2 });
      if (page.total > 1) return changed();
      if (page.total !== 1 || page.items.length !== 1) return missing();
      return { row: page.items[0]!, revision: page.revision };
    };
    const selectAlbum = async (id: string) => {
      const identity = parseMobileAlbumId(id, datasetId); if (!identity) return missing();
      if (identity.kind === 'canonical') {
        const found = await one(query({ rootId: identity.rootId, albumKey: identity.albumKey }));
        return { row: found.row, revision: found.revision, legacyEditionId: null };
      }
      const found = await one(query({ editionId: identity.editionId }));
      if (found.row.album.editionId !== identity.editionId) return changed();
      return { row: found.row, revision: found.revision, legacyEditionId: identity.editionId };
    };
    const albums = request.operation === 'listAlbums' || request.operation === 'getAlbum';
    let filter = query({ kind: albums ? 'groups' : 'members', offset: request.offset, limit: request.limit, query: request.q });
    let legacyEditionId: string | null = null;
    let directPage: MobileProjectionPage | undefined;
    if (request.albumId !== null || request.operation === 'getAlbum') {
      const selected = await selectAlbum(request.operation === 'getAlbum' ? request.itemId! : request.albumId!);
      legacyEditionId = selected.legacyEditionId;
      if (request.operation === 'getAlbum') {
        directPage = { revision: selected.revision, total: 1, items: [selected.row] };
      } else {
        filter = { ...filter, rootId: selected.row.album.rootId, albumKey: selected.row.album.id };
      }
    }
    if (request.operation === 'getTrack') {
      const rawTrackId = parseMobileSourceLookup(request.itemId!);
      const identity = parseMobileTrackId(request.itemId!, datasetId);
      let found: { row: MobileProjectionRow; revision: string };
      if (rawTrackId) found = await one(query({ kind: 'members', trackId: rawTrackId }));
      else if (!identity) return missing();
      else if (identity.kind === 'canonical') found = await one(query({ kind: 'members', trackId: identity.trackId, groupHash: identity.groupHash }));
      else {
        const selected = await one(query({ editionId: identity.editionId }));
        found = await one(query({ kind: 'members', rootId: selected.row.album.rootId, albumKey: selected.row.album.id,
          trackId: identity.trackId, editionId: identity.editionId })); legacyEditionId = identity.editionId;
      }
      guarded(() => detailFor(found.row, legacyEditionId));
      directPage = { revision: found.revision, total: 1, items: [found.row] };
    }
    if (request.operation === 'listAlbums' && request.q === '' && request.albumId === null) {
      const folded = getFoldedMobileAlbums(initial);
      if (folded) {
        const sliced = folded.rows.slice(request.offset, request.offset + request.limit);
        const items: MobileAlbum[] = guarded(() => sliced.map(row => {
          const k = `${row.album.rootId}\0${row.album.id}`;
          return album(initial, row, null, folded.editionCountByKey.get(k), folded.projectedByKey.get(k));
        }));
        return guarded(() => sealCatalog(request, { page: { revision: initial, total: folded.rows.length }, initial, start }, items));
      }
    }
    const rawPage = directPage ?? await readPage(filter);
    if (request.operation.startsWith('get') && rawPage.total !== 1) return missing();
    const page = !albums && request.operation === 'listTracks' && request.albumId !== null && options.governanceProjector?.hasSuppressedTracks()
      ? await (async () => {
        const gov = options.governanceProjector!;
        const sampleRow = rawPage.items[0];
        const sampleRoot = filter.rootId ?? sampleRow?.album.rootId ?? '';
        const sampleDir = sampleRow ? resolveRowDir(sampleRow) : undefined;
        const albumAffected = gov.hasSuppressedTracksInDirScope(sampleRoot, sampleDir)
          || rawPage.items.some(row => row.member && gov.isSuppressedTrack(row.member.fact.summary.track.id));
        if (!albumAffected) return rawPage;
        const cacheKey = `${initial}\0${gov.foldingRevision()}\0${filter.rootId ?? ''}\0${filter.albumKey ?? ''}`;
        let kept = filteredAlbumMembersCache.get(cacheKey);
        if (!kept) {
          const allMembers: MobileProjectionRow[] = [];
          if (request.offset === 0 && rawPage.total <= request.limit) {
            allMembers.push(...rawPage.items);
          } else {
            for (let off = 0; off < rawPage.total; off += 100) {
              const chunk = off === request.offset && request.limit === 100
                ? rawPage
                : await readPage({ ...filter, offset: off, limit: 100 });
              if (chunk.revision !== initial) return changed();
              allMembers.push(...chunk.items);
              if (chunk.items.length === 0) break;
            }
          }
          kept = allMembers.filter(row => !row.member || !gov.isSuppressedTrack(row.member.fact.summary.track.id));
          cacheFilteredMembers(cacheKey, kept);
        }
        return { ...rawPage, total: kept.length, items: kept.slice(request.offset, request.offset + request.limit) };
      })()
      : rawPage;
    let held = 0;
    const retain = (value: unknown): number => {
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (preparationBytes + bytes > preparationLimit) throw new MobileServiceError(503, 'CONTENT_LIMIT_EXCEEDED');
      preparationBytes += bytes; held += bytes; return bytes;
    };
    try {
      retain(page);
      let items: Array<MobileAlbum | MobileTrack>;
      if (albums) {
        items = guarded(() => page.items.map(row => album(initial, row, legacyEditionId)));
      } else {
        const parts = guarded(() => withParametersFrame(() => page.items.map((row, index) => {
          const original = catalogTraceStep('owner.item.detail', () => detailFor(row, legacyEditionId), index + 1);
          return prepareTrackParts(row, row.member?.fact.relative, original, enabled, legacyEditionId, index + 1);
        })));
        if (options.playbackAvailableAsync && parts.some(part => part.checkAvailability)) {
          const backgroundContinuation = request.operation === 'listTracks' && request.offset > 0 && request.albumId === null && request.q === '';
          let remainingWaitMs = 2_000;
          const waitForPlayback = async (): Promise<void> => {
            options.assertCurrent();
            if (!backgroundContinuation || !options.isPlaybackBusy || remainingWaitMs <= 0) return;
            while (options.isPlaybackBusy()) {
              options.assertCurrent();
              const started = performance.now();
              await waitOwner(Math.min(20, remainingWaitMs));
              options.assertCurrent();
              remainingWaitMs -= Math.max(0, performance.now() - started);
              if (remainingWaitMs <= 0) return;
            }
          };
          const output = new Array<MobileTrack>(parts.length);
          const concurrency = Math.min(16, parts.length);
          let next = 0, filled = 0, firstError: unknown = null, hasError = false;
          // 并发上限 16，任一项（含截止时间过期）出错后仍等待全部已派发文件句柄安全关闭再统一抛出，杜绝稀疏空位页。
          const workers = Array.from({ length: concurrency }, async () => {
            while (!hasError && next < parts.length) {
              const index = next++;
              try {
                checkDeadline();
                await waitForPlayback();
                checkDeadline();
                output[index] = await resolveTrackPartsAsync(parts[index]!);
                filled += 1;
              } catch (error) {
                if (!hasError) { hasError = true; firstError = error; }
                return;
              }
            }
          });
          const settled = await Promise.allSettled(workers);
          for (const entry of settled) {
            if (entry.status === 'rejected' && !hasError) { hasError = true; firstError = entry.reason; }
          }
          if (hasError) throw firstError;
          if (filled !== parts.length || output.some(item => item === undefined)) {
            throw new MobileServiceError(503, 'BUSY', true, 1000);
          }
          items = output;
        } else {
          items = guarded(() => parts.map(part => {
            const available = catalogTraceStep('owner.item.availability',
              () => part.checkAvailability && options.playbackAvailable?.(part.detail) === true, part.rowOrdinal);
            return part.build(available);
          }));
        }
      }
      return guarded(() => sealCatalog(request, { page, initial, start }, items));
    } finally { preparationBytes -= held; }
  }
  /** 直接目录及内容读取共用隔离路径；旧同步调用仍保留 catalog。
   * 解析帧在任何await前结束；逐行原facts/FD闭环不中断，最后仍按原水位整页收口。
   */
  async function catalogAsync(input: MobileOwnerCatalogRequest): Promise<MobileOwnerCatalogSnapshot> {
    if (localAlbums.privateMobile.structure) return catalogIsolated({ ...input });
    if (input.operation !== 'listTracks') return catalog(input);
    const request = { ...input };
    const backgroundContinuation = request.offset > 0 && request.albumId === null && request.q === '';
    // 一页共用两秒让步预算；持续播放到期只回原完整处理，不制造新的BUSY或无限暂停。
    let remainingWaitMs = 2_000;
    async function waitForPlayback(): Promise<void> {
      options.assertCurrent();
      if (!backgroundContinuation || !options.isPlaybackBusy || remainingWaitMs <= 0) return;
      while (options.isPlaybackBusy()) {
        options.assertCurrent();
        const started = performance.now();
        await waitOwner(Math.min(20, remainingWaitMs));
        options.assertCurrent();
        remainingWaitMs -= Math.max(0, performance.now() - started);
        if (remainingWaitMs <= 0) return;
      }
    }
    let held = 0, prepared: Array<() => MobileTrack> = [];
    let temporaryPage: ReturnType<typeof catalogPage> | undefined;
    const release = () => { temporaryPage = undefined; prepared = []; preparationBytes -= held; held = 0; };
    const retain = (value: unknown): number => {
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (preparationBytes + bytes > preparationLimit) throw preparationFull;
      preparationBytes += bytes; held += bytes; return bytes;
    };
    try {
      let selected: ReturnType<typeof catalogPage>;
      try {
        if (backgroundContinuation) {
          // SQL前先经过poll，让已排队的真实播放活动消息先落地；这里只持有有界请求。
          await yieldOwner(); await yieldOwner();
        }
        await waitForPlayback();
        temporaryPage = guarded(() => catalogPage(request));
        // SQL页与准备闭包共用原逻辑预算；超界仍同步整页，不把原始页无界跨yield持有。
        const pageBytes = retain(temporaryPage);
        // 两个check轮次之间经过poll，给SQL期间已到达的Owner消息处理机会；解析帧尚未建立。
        await yieldOwner(); await yieldOwner();
        await waitForPlayback();
        selected = guarded(() => {
          const result = temporaryPage!;
          prepared = withParametersFrame(() => result.page.items.map((row, index) => prepareTrack(row, result.enabled,
            result.legacyEditionId, index + 1, retain)));
          // 跨yield只保留已计费的准备闭包及seal所需水位/总数，不额外持有原SQL整页树。
          return { ...result, page: { revision: result.page.revision, total: result.page.total, items: [] } };
        });
        temporaryPage = undefined; preparationBytes -= pageBytes; held -= pageBytes;
      } catch (error) {
        if (error !== preparationFull) throw error;
        release();
        await waitForPlayback();
        catalogTraceEvent('owner.catalog.prepare-fallback', 'ok', { matched: false, count: 1 });
        return catalog(request);
      }
      const items: MobileTrack[] = [];
      for (let index = 0; index < prepared.length; index++) {
        await waitForPlayback();
        items.push(guarded(prepared[index]!));
        if (index + 1 < prepared.length) await yieldOwner();
      }
      return guarded(() => sealCatalog(request, selected, items));
    } finally { release(); }
  }
  const hotArtworkCache = new Map<string, { selectionRevision: string; bytes: Uint8Array }>();
  let hotArtworkCacheBytes = 0;
  const MAX_HOT_ARTWORK_ENTRIES = 128;
  const MAX_HOT_ARTWORK_BYTES = 24 * 1024 * 1024;
  function getHotArtwork(revKey: string): { selectionRevision: string; bytes: Uint8Array } | undefined {
    const hit = hotArtworkCache.get(revKey);
    if (!hit) return undefined;
    hotArtworkCache.delete(revKey);
    hotArtworkCache.set(revKey, hit);
    return hit;
  }
  function putHotArtwork(revKey: string, value: { selectionRevision: string; bytes: Uint8Array }): void {
    if (value.bytes.byteLength > 1024 * 1024) return;
    const prev = hotArtworkCache.get(revKey);
    if (prev) { hotArtworkCache.delete(revKey); hotArtworkCacheBytes -= prev.bytes.byteLength; }
    while (hotArtworkCache.size >= MAX_HOT_ARTWORK_ENTRIES || hotArtworkCacheBytes + value.bytes.byteLength > MAX_HOT_ARTWORK_BYTES) {
      const oldest = hotArtworkCache.keys().next().value;
      if (oldest === undefined) break;
      const victim = hotArtworkCache.get(oldest)!;
      hotArtworkCache.delete(oldest);
      hotArtworkCacheBytes -= victim.bytes.byteLength;
    }
    hotArtworkCache.set(revKey, value);
    hotArtworkCacheBytes += value.bytes.byteLength;
  }
  async function artwork(request: { serverId: string; artworkId: string }): Promise<MobileOwnerArtworkSnapshot> {
    const identity = parseMobileArtworkId(request.artworkId, datasetId); if (!identity) return missing();
    await refresh(); const initial = currentRevision();
    const { structure, cachedArtwork } = localAlbums.privateMobile;
    const lookup = async (filter: LocalAlbumSqlMobileQuery, compact: boolean): Promise<{ row: ProjectionRow; effRev: string }> => {
      const requestPage = { ...filter, offset: 0, limit: 2 };
      // 无索引的目录同样要在打开文件前核对封面归属和修订，不能从 single 提前返回。
      if (!compact && !localAlbums.privateMobile.indexRead) {
        const found = single(filter);
        const effRev = effectiveArtworkSourceRevision(found);
        if (found.album.id !== identity.albumKey || (filter.rootId !== null && filter.rootId !== found.album.rootId)
          || mobileArtworkRevisionHash(effRev) !== identity.artworkRevisionHash) return changed();
        return { row: found, effRev };
      }
      let page: { revision: string; total: number; items: readonly ProjectionRow[] };
      try { page = compact ? await structure!(requestPage) : await localAlbums.privateMobile.indexRead!(requestPage); }
      catch (error) { return guarded(() => { throw error; }); }
      if (page.revision !== initial || page.total > 1) return changed();
      if (page.total !== 1 || page.items.length !== 1) return missing();
      const found = page.items[0]!;
      const effRev = effectiveArtworkSourceRevision(found);
      if (found.groupHash !== mobileGroupHash(found.album.rootId, found.album.id)
        || found.album.id !== identity.albumKey || (filter.rootId !== null && filter.rootId !== found.album.rootId)
        || mobileArtworkRevisionHash(effRev) !== identity.artworkRevisionHash) return changed();
      return { row: found, effRev };
    };
    const filter = query({ albumKey: identity.albumKey });
    // 热封面只走已就绪的目录结构和本地绑定。避免首屏的每一张图都排队等完整歌词索引。
    // 读不到经过核验的副本时，仍由完整摘要提供真实修订，再进入原来的源文件读口。
    const canUseCache = structure && cachedArtwork && localAlbums.privateMobile.isPrepared?.() !== false;
    let looked = await lookup(filter, !!canUseCache);
    let row = looked.row;
    let effRev = looked.effRev;
    const hotKey = `${row.album.rootId}\0${row.album.id}\0${effRev}`;
    const hotHit = getHotArtwork(hotKey);
    if (hotHit) {
      options.assertCurrent();
      if (currentRevision() !== initial) return changed();
      return { datasetId, ownerEpoch, libraryRevision: revision(initial, false), artworkId: request.artworkId,
        selectionRevision: hotHit.selectionRevision, contentType: 'image/jpeg', bytes: new Uint8Array(hotHit.bytes) };
    }
    const gov = options.governanceProjector;
    let govOverrideImg: ReturnType<GovernanceOverlayProjector['readGovernanceArtworkImage']> = null;
    if (gov?.hasArtworkOverrideForRoot(row.album.rootId)) {
      const rec = resolveArtworkOverrideForRow(row);
      if (rec) {
        govOverrideImg = gov.readGovernanceArtworkImage(row.album.rootId, rec.relativeDir, row.album.id);
      }
    }
    const cached = !govOverrideImg && canUseCache && 'structureRevision' in row ? guarded(() => cachedArtwork!(row as MobileProjectionRow)) : null;
    let result: Pick<Awaited<ReturnType<MobileLocalAlbums['getArtwork']>>, 'image' | 'status'>;
    if (govOverrideImg) {
      result = { image: govOverrideImg, status: 'ready' };
    } else if (cached) {
      result = cached;
    } else {
      if (canUseCache) {
        looked = await lookup(filter, false);
        row = looked.row;
        effRev = looked.effRev;
      }
      const summary = row.album;
      if (!('revision' in summary)) return unavailable();
      try { result = await localAlbums.getArtwork({ albumKey: summary.id, rootId: summary.rootId, editionId: summary.editionId,
        representativeTrackId: summary.representativeTrackId, revision: summary.revision }); }
      catch (error) { return guarded(() => { throw error; }); }
    }
    const latest = await lookup(query({ rootId: row.album.rootId, albumKey: row.album.id }), !!cached || !!govOverrideImg);
    if (latest.effRev !== effRev || currentRevision() !== initial) return changed();
    if (result.status === 'source-unavailable') {
      // 有效目录中的源读取槽短暂紧张时，允许 Main 在原请求期限内重试一次。
      // 已离线、身份变化、校验失败仍按原错误返回。
      if (row.album.artworkState !== 'source-unavailable') throw new MobileServiceError(503, 'BUSY', true, 150);
      return unavailable();
    }
    if (!result.image) return missing();
    const display = result.image.display, encoded = display.dataUrl.slice(23), bytes = Buffer.from(encoded, 'base64');
    if (bytes.length !== display.bytes || bytes.length > 1024 * 1024 || bytes.length < 4
      || (!cached && bytes.toString('base64') !== encoded) || createHash('sha256').update(bytes).digest('hex') !== display.sha256
      || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return unavailable();
    options.assertCurrent();
    const selRev = 'ar:' + hash([effRev, result.image.original.sha256, display.sha256]);
    const outBytes = new Uint8Array(bytes);
    putHotArtwork(hotKey, { selectionRevision: selRev, bytes: outBytes });
    return { datasetId, ownerEpoch, libraryRevision: revision(initial, false), artworkId: request.artworkId,
      selectionRevision: selRev,
      contentType: 'image/jpeg', bytes: new Uint8Array(outBytes) };
  }
  return { refresh, catalogRevision, catalog, catalogAsync, selected, resolveTrack, resolveSourceTrack, resolveAlbum: group, resolveRecentDirectoryAlbums, artwork };
}
