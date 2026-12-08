export const LIBRARY_GOVERNANCE_BUCKETS = [
  'overlapping-roots',
  'whole-disc-with-splits',
  'standalone-whole-disc',
  'uncued-whole-disc',
  'mojibake',
  'artist-aliases',
  'missing-metadata',
  'edition-badges',
  'missing-artwork',
  'low-res-artwork',
  'non-square-artwork',
  'rejected-files',
] as const;
export type LibraryGovernanceBucket = (typeof LIBRARY_GOVERNANCE_BUCKETS)[number];

export const LIBRARY_GOVERNANCE_FIX_KINDS = [
  'mark-whole-disc-masters',
  'repair-mojibake',
  'normalize-artists',
  'infer-missing-metadata',
  'extract-editions',
] as const;
export type LibraryGovernanceFixKind = (typeof LIBRARY_GOVERNANCE_FIX_KINDS)[number];

export const LIBRARY_GOVERNANCE_TRACK_ROLES = ['playable_track', 'whole_disc_master'] as const;
export type LibraryGovernanceTrackRole = (typeof LIBRARY_GOVERNANCE_TRACK_ROLES)[number];

export interface LibraryGovernanceRootSummary {
  rootId: string;
  sourceRootId: string;
  label: string;
  path: string;
  trackCount: number;
  overlappedByRootId?: string;
  overlappedByPath?: string;
}

export interface LibraryGovernanceDurationJobStatus {
  state: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  totalTracks: number;
  cachedCount: number;
  scannedInRun: number;
  resolvedInRun: number;
  skippedInRun: number;
  startedAt?: number;
  updatedAt: number;
  error?: string;
}

export interface LibraryGovernanceBatchSummary {
  batchId: string;
  action: string;
  title: string;
  affectedCount: number;
  createdAt: number;
  revertedAt?: number;
}

export interface LibraryGovernanceArtistAliasRule {
  aliasKey: string;
  aliasDisplay: string;
  canonicalName: string;
  builtIn: boolean;
  updatedAt: number;
}

export interface LibraryGovernanceHealthReport {
  generatedAt: number;
  healthScore: number;
  totalTracks: number;
  effectivePlayableTracks: number;
  albumDirs: number;
  formats: Readonly<Record<string, number>>;
  roots: readonly LibraryGovernanceRootSummary[];
  overlappingRootsCount: number;
  overlappingDuplicateTracks: number;
  wholeDiscWithSplitsTotal: number;
  wholeDiscMarkedCount: number;
  standaloneWholeDiscCount: number;
  rescuedCueCount: number;
  uncuedWholeDiscCount: number;
  mojibakePendingCount: number;
  mojibakeFixedCount: number;
  artistAliasPendingCount: number;
  artistAliasAppliedCount: number;
  missingTitleCount: number;
  missingArtistCount: number;
  missingAlbumCount: number;
  missingYearCount: number;
  inferableMissingMetadataCount: number;
  editionPendingCount: number;
  editionTaggedCount: number;
  governedOverlayCount: number;
  durationResolvedCount: number;
  durationMissingCount: number;
  artworkTotalBindings: number;
  artworkMissingCount: number;
  artworkLowResCount: number;
  artworkNonSquareCount: number;
  artworkOverridesCount: number;
  rejectedFilesCount: number;
  rejectedByReason: Readonly<Record<string, number>>;
  durationJob: LibraryGovernanceDurationJobStatus;
  recentBatches: readonly LibraryGovernanceBatchSummary[];
}

export interface LibraryGovernanceIssueItem {
  id: string;
  bucket: LibraryGovernanceBucket;
  trackId?: string;
  rootId?: string;
  relativePath: string;
  audioFormat?: string;
  title?: string;
  artist?: string;
  album?: string;
  year?: number;
  proposedTitle?: string;
  proposedArtist?: string;
  proposedAlbum?: string;
  proposedYear?: number;
  proposedLanguage?: string;
  proposedRegion?: string;
  proposedEdition?: string;
  editionLabel?: string;
  proposedEditionLabel?: string;
  confidence?: number;
  reason: string;
  detail?: string;
  role?: LibraryGovernanceTrackRole;
  applied?: boolean;
  artworkWidth?: number;
  artworkHeight?: number;
  artworkContentHash?: string;
  overrideCoverDataUrl?: string;
}

export interface LibraryGovernanceIssuePage {
  bucket: LibraryGovernanceBucket;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: readonly LibraryGovernanceIssueItem[];
}

export interface LibraryGovernanceFixPreview {
  kind: LibraryGovernanceFixKind;
  title: string;
  description: string;
  totalCandidates: number;
  tierACount: number;
  tierBCount: number;
  samples: readonly LibraryGovernanceIssueItem[];
}

export interface LibraryGovernanceBatchReceipt {
  batchId: string;
  kind: LibraryGovernanceFixKind;
  title: string;
  affectedCount: number;
  createdAt: number;
}

export interface LibraryGovernanceCoverCandidate {
  id: string;
  source: 'itunes' | 'netease' | 'deezer';
  sourceLabel: string;
  albumName: string;
  artistName: string;
  imageUrl: string;
  previewUrl: string;
  width?: number;
  height?: number;
}

export interface LibraryGovernanceCueSplitTrackPlan {
  trackNumber: number;
  title: string;
  artist: string;
  album: string;
  year?: number;
  startCdFrames: number;
  endCdFrames?: number;
  startMs: number;
  endMs?: number;
  durationMs?: number;
  outputFileName: string;
  alreadyExists: boolean;
}

export interface LibraryGovernanceCueSplitPreview {
  trackId: string;
  assetId: string;
  rootId: string;
  sourceRelativePath: string;
  cueRelativePath: string;
  targetDirRelative: string;
  sourceFormat: string;
  outputFormat: 'WAV' | 'FLAC';
  outputFormatLabel: string;
  album: string;
  artist: string;
  year?: number;
  totalTracks: number;
  alreadyExistingCount: number;
  isAlreadyMaster: boolean;
  tracks: readonly LibraryGovernanceCueSplitTrackPlan[];
}

export interface LibraryGovernanceCueSplitReceipt {
  trackId: string;
  sourceRelativePath: string;
  targetDirRelative: string;
  outputFormat: 'WAV' | 'FLAC';
  createdFiles: readonly string[];
  skippedExisting: readonly string[];
  markedAsMaster: boolean;
  batchId?: string;
  cueFilePath?: string;
}

export interface LibraryGovernanceOnlineAlbumTrack {
  trackNumber: number;
  title: string;
  artist: string;
  durationMs?: number;
}

export interface LibraryGovernanceOnlineAlbumCandidate {
  id: string;
  source: 'itunes' | 'netease' | 'deezer';
  sourceLabel: string;
  albumName: string;
  artistName: string;
  year?: number;
  artworkUrl?: string;
  trackCount: number;
  totalDurationMs?: number;
  tracks: readonly LibraryGovernanceOnlineAlbumTrack[];
}

export interface LibraryGovernanceVirtualCueTrackPlan {
  trackNumber: number;
  title: string;
  artist: string;
  album: string;
  year?: number;
  expectedStartMs: number;
  startMs: number;
  endMs?: number;
  durationMs?: number;
  officialDurationMs?: number;
  snapStatus: 'start' | 'snapped' | 'gapless-warning';
  snapOffsetMs?: number;
  outputFileName: string;
  alreadyExists: boolean;
}

export interface LibraryGovernanceVirtualCuePlan {
  trackId: string;
  sourceRelativePath: string;
  targetDirRelative: string;
  sourceFormat: string;
  outputFormat: 'WAV' | 'FLAC';
  outputFormatLabel: string;
  album: string;
  artist: string;
  year?: number;
  audioTotalDurationMs: number;
  officialTotalDurationMs?: number;
  durationDeltaMs?: number;
  silenceValleyCount: number;
  gaplessWarningCount: number;
  tracks: readonly LibraryGovernanceVirtualCueTrackPlan[];
}

export interface LibraryGovernanceFolderTrackMatch {
  trackId: string;
  relativePath: string;
  audioFormat: string;
  currentTitle?: string;
  currentArtist?: string;
  currentAlbum?: string;
  currentDurationMs?: number;
  matchedTrackNumber?: number;
  proposedTitle?: string;
  proposedArtist?: string;
  proposedAlbum?: string;
  proposedYear?: number;
  officialDurationMs?: number;
  durationDeltaMs?: number;
  matched: boolean;
}

export interface LibraryGovernanceFolderAlignPreview {
  rootId: string;
  relativeDir: string;
  albumName: string;
  artistName: string;
  year?: number;
  localTrackCount: number;
  officialTrackCount: number;
  matchedCount: number;
  items: readonly LibraryGovernanceFolderTrackMatch[];
}

export interface LibraryGovernanceCueSplitJobStatus {
  state: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  totalDiscs: number;
  processedDiscs: number;
  succeededDiscs: number;
  failedDiscs: number;
  createdTracksTotal: number;
  currentDiscLabel?: string;
  startedAt?: number;
  updatedAt: number;
  error?: string;
}

export const LIBRARY_GOVERNANCE_COMMANDS = [
  'libraryGovernance.getHealth',
  'libraryGovernance.listIssues',
  'libraryGovernance.previewFix',
  'libraryGovernance.applyFix',
  'libraryGovernance.undoBatch',
  'libraryGovernance.listBatches',
  'libraryGovernance.startDurationScan',
  'libraryGovernance.stopDurationScan',
  'libraryGovernance.getDurationScanStatus',
  'libraryGovernance.listArtistAliases',
  'libraryGovernance.upsertArtistAlias',
  'libraryGovernance.deleteArtistAlias',
  'libraryGovernance.searchAlbumCovers',
  'libraryGovernance.applyAlbumCover',
  'libraryGovernance.setTrackRole',
  'libraryGovernance.previewCueSplit',
  'libraryGovernance.splitWholeDisc',
  'libraryGovernance.startCueSplitBatch',
  'libraryGovernance.stopCueSplitBatch',
  'libraryGovernance.getCueSplitBatchStatus',
  'libraryGovernance.searchOnlineAlbums',
  'libraryGovernance.buildVirtualCue',
  'libraryGovernance.applyVirtualCueSplit',
  'libraryGovernance.previewFolderAlign',
  'libraryGovernance.applyFolderAlign',
] as const;
export type LibraryGovernanceCommand = (typeof LIBRARY_GOVERNANCE_COMMANDS)[number];

export interface LibraryGovernanceCommandPayloads {
  'libraryGovernance.getHealth': { refresh?: boolean };
  'libraryGovernance.listIssues': {
    bucket: LibraryGovernanceBucket;
    offset?: number;
    limit?: number;
    query?: string;
  };
  'libraryGovernance.previewFix': {
    kind: LibraryGovernanceFixKind;
    limit?: number;
  };
  'libraryGovernance.applyFix': {
    kind: LibraryGovernanceFixKind;
    trackIds?: readonly string[];
  };
  'libraryGovernance.undoBatch': { batchId: string };
  'libraryGovernance.listBatches': { limit?: number };
  'libraryGovernance.startDurationScan': Record<string, never>;
  'libraryGovernance.stopDurationScan': Record<string, never>;
  'libraryGovernance.getDurationScanStatus': Record<string, never>;
  'libraryGovernance.listArtistAliases': Record<string, never>;
  'libraryGovernance.upsertArtistAlias': { aliasDisplay: string; canonicalName: string };
  'libraryGovernance.deleteArtistAlias': { aliasKey: string };
  'libraryGovernance.searchAlbumCovers': { query: string; artist?: string; album?: string };
  'libraryGovernance.applyAlbumCover': {
    rootId: string;
    relativeDir: string;
    imageUrl: string;
    sourceLabel?: string;
    overwriteExisting?: boolean;
  };
  'libraryGovernance.setTrackRole': { trackId: string; role: LibraryGovernanceTrackRole };
  'libraryGovernance.previewCueSplit': { trackId: string };
  'libraryGovernance.splitWholeDisc': { trackId: string; markAsMaster?: boolean };
  'libraryGovernance.startCueSplitBatch': { trackIds?: readonly string[]; markAsMaster?: boolean };
  'libraryGovernance.stopCueSplitBatch': Record<string, never>;
  'libraryGovernance.getCueSplitBatchStatus': Record<string, never>;
  'libraryGovernance.searchOnlineAlbums': { query: string; artist?: string; album?: string };
  'libraryGovernance.buildVirtualCue': { trackId: string; album: LibraryGovernanceOnlineAlbumCandidate };
  'libraryGovernance.applyVirtualCueSplit': {
    trackId: string;
    album: string;
    artist: string;
    year?: number;
    writeCueFile?: boolean;
    markAsMaster?: boolean;
    tracks: readonly {
      trackNumber: number;
      title: string;
      artist: string;
      startMs: number;
      endMs?: number;
    }[];
  };
  'libraryGovernance.previewFolderAlign': {
    rootId: string;
    relativeDir: string;
    album: LibraryGovernanceOnlineAlbumCandidate;
  };
  'libraryGovernance.applyFolderAlign': {
    rootId: string;
    relativeDir: string;
    album: LibraryGovernanceOnlineAlbumCandidate;
  };
}

export interface LibraryGovernanceCommandResults {
  'libraryGovernance.getHealth': LibraryGovernanceHealthReport;
  'libraryGovernance.listIssues': LibraryGovernanceIssuePage;
  'libraryGovernance.previewFix': LibraryGovernanceFixPreview;
  'libraryGovernance.applyFix': LibraryGovernanceBatchReceipt;
  'libraryGovernance.undoBatch': { batchId: string; revertedCount: number };
  'libraryGovernance.listBatches': { batches: readonly LibraryGovernanceBatchSummary[] };
  'libraryGovernance.startDurationScan': LibraryGovernanceDurationJobStatus;
  'libraryGovernance.stopDurationScan': LibraryGovernanceDurationJobStatus;
  'libraryGovernance.getDurationScanStatus': LibraryGovernanceDurationJobStatus;
  'libraryGovernance.listArtistAliases': { rules: readonly LibraryGovernanceArtistAliasRule[] };
  'libraryGovernance.upsertArtistAlias': { rule: LibraryGovernanceArtistAliasRule };
  'libraryGovernance.deleteArtistAlias': { deleted: boolean };
  'libraryGovernance.searchAlbumCovers': { candidates: readonly LibraryGovernanceCoverCandidate[] };
  'libraryGovernance.applyAlbumCover': {
    applied: boolean;
    filePath: string;
    width: number;
    height: number;
    dataUrl?: string;
  };
  'libraryGovernance.setTrackRole': { trackId: string; role: LibraryGovernanceTrackRole };
  'libraryGovernance.previewCueSplit': LibraryGovernanceCueSplitPreview;
  'libraryGovernance.splitWholeDisc': LibraryGovernanceCueSplitReceipt;
  'libraryGovernance.startCueSplitBatch': LibraryGovernanceCueSplitJobStatus;
  'libraryGovernance.stopCueSplitBatch': LibraryGovernanceCueSplitJobStatus;
  'libraryGovernance.getCueSplitBatchStatus': LibraryGovernanceCueSplitJobStatus;
  'libraryGovernance.searchOnlineAlbums': { candidates: readonly LibraryGovernanceOnlineAlbumCandidate[] };
  'libraryGovernance.buildVirtualCue': LibraryGovernanceVirtualCuePlan;
  'libraryGovernance.applyVirtualCueSplit': LibraryGovernanceCueSplitReceipt;
  'libraryGovernance.previewFolderAlign': LibraryGovernanceFolderAlignPreview;
  'libraryGovernance.applyFolderAlign': LibraryGovernanceBatchReceipt;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, maxLen = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen;
}

function isOptionalString(value: unknown, maxLen = 512): boolean {
  return value === undefined || (typeof value === 'string' && value.length <= maxLen);
}

function isOptionalNonNegInt(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

export function isLibraryGovernanceBucket(value: unknown): value is LibraryGovernanceBucket {
  return typeof value === 'string' && (LIBRARY_GOVERNANCE_BUCKETS as readonly string[]).includes(value);
}

export function isLibraryGovernanceFixKind(value: unknown): value is LibraryGovernanceFixKind {
  return typeof value === 'string' && (LIBRARY_GOVERNANCE_FIX_KINDS as readonly string[]).includes(value);
}

export function isLibraryGovernanceTrackRole(value: unknown): value is LibraryGovernanceTrackRole {
  return typeof value === 'string' && (LIBRARY_GOVERNANCE_TRACK_ROLES as readonly string[]).includes(value);
}

export function isLibraryGovernanceCommand(command: string): command is LibraryGovernanceCommand {
  return (LIBRARY_GOVERNANCE_COMMANDS as readonly string[]).includes(command);
}

export function isLibraryGovernanceCommandPayload(command: LibraryGovernanceCommand, payload: unknown): boolean {
  if (!isPlainRecord(payload)) return false;
  switch (command) {
    case 'libraryGovernance.getHealth':
      return payload.refresh === undefined || typeof payload.refresh === 'boolean';
    case 'libraryGovernance.listIssues':
      return isLibraryGovernanceBucket(payload.bucket)
        && isOptionalNonNegInt(payload.offset)
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 200))
        && isOptionalString(payload.query, 200);
    case 'libraryGovernance.previewFix':
      return isLibraryGovernanceFixKind(payload.kind)
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 200));
    case 'libraryGovernance.applyFix':
      return isLibraryGovernanceFixKind(payload.kind)
        && (payload.trackIds === undefined || (Array.isArray(payload.trackIds) && payload.trackIds.length <= 20_000 && payload.trackIds.every(id => isNonEmptyString(id, 256))));
    case 'libraryGovernance.undoBatch':
      return isNonEmptyString(payload.batchId, 160);
    case 'libraryGovernance.listBatches':
      return payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 100);
    case 'libraryGovernance.startDurationScan':
    case 'libraryGovernance.stopDurationScan':
    case 'libraryGovernance.getDurationScanStatus':
    case 'libraryGovernance.listArtistAliases':
      return Reflect.ownKeys(payload).length === 0;
    case 'libraryGovernance.upsertArtistAlias':
      return isNonEmptyString(payload.aliasDisplay, 200) && isNonEmptyString(payload.canonicalName, 200);
    case 'libraryGovernance.deleteArtistAlias':
      return isNonEmptyString(payload.aliasKey, 200);
    case 'libraryGovernance.searchAlbumCovers':
      return isNonEmptyString(payload.query, 300)
        && isOptionalString(payload.artist, 200)
        && isOptionalString(payload.album, 300);
    case 'libraryGovernance.applyAlbumCover':
      return isNonEmptyString(payload.rootId, 160)
        && typeof payload.relativeDir === 'string' && payload.relativeDir.length <= 2048
        && isNonEmptyString(payload.imageUrl, 2048)
        && /^https?:\/\//u.test(payload.imageUrl)
        && isOptionalString(payload.sourceLabel, 120)
        && (payload.overwriteExisting === undefined || typeof payload.overwriteExisting === 'boolean');
    case 'libraryGovernance.setTrackRole':
      return isNonEmptyString(payload.trackId, 256) && isLibraryGovernanceTrackRole(payload.role);
    case 'libraryGovernance.previewCueSplit':
      return isNonEmptyString(payload.trackId, 256);
    case 'libraryGovernance.splitWholeDisc':
      return isNonEmptyString(payload.trackId, 256)
        && (payload.markAsMaster === undefined || typeof payload.markAsMaster === 'boolean');
    case 'libraryGovernance.startCueSplitBatch':
      return (payload.trackIds === undefined || (Array.isArray(payload.trackIds) && payload.trackIds.length <= 2000 && payload.trackIds.every(id => isNonEmptyString(id, 256))))
        && (payload.markAsMaster === undefined || typeof payload.markAsMaster === 'boolean');
    case 'libraryGovernance.stopCueSplitBatch':
    case 'libraryGovernance.getCueSplitBatchStatus':
      return Reflect.ownKeys(payload).length === 0;
    case 'libraryGovernance.searchOnlineAlbums':
      return isNonEmptyString(payload.query, 300)
        && isOptionalString(payload.artist, 200)
        && isOptionalString(payload.album, 300);
    case 'libraryGovernance.buildVirtualCue':
      return isNonEmptyString(payload.trackId, 256)
        && isPlainRecord(payload.album)
        && Array.isArray(payload.album.tracks)
        && payload.album.tracks.length >= 1
        && payload.album.tracks.length <= 200;
    case 'libraryGovernance.applyVirtualCueSplit':
      return isNonEmptyString(payload.trackId, 256)
        && isNonEmptyString(payload.album, 300)
        && isNonEmptyString(payload.artist, 200)
        && Array.isArray(payload.tracks)
        && payload.tracks.length >= 1
        && payload.tracks.length <= 200;
    case 'libraryGovernance.previewFolderAlign':
    case 'libraryGovernance.applyFolderAlign':
      return isNonEmptyString(payload.rootId, 160)
        && typeof payload.relativeDir === 'string' && payload.relativeDir.length <= 2048
        && isPlainRecord(payload.album)
        && Array.isArray(payload.album.tracks)
        && payload.album.tracks.length >= 1
        && payload.album.tracks.length <= 200;
  }
}

export function isLibraryGovernanceCommandResult(command: LibraryGovernanceCommand, value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  switch (command) {
    case 'libraryGovernance.getHealth':
      return typeof value.healthScore === 'number'
        && typeof value.totalTracks === 'number'
        && Array.isArray(value.roots)
        && isPlainRecord(value.durationJob)
        && Array.isArray(value.recentBatches);
    case 'libraryGovernance.listIssues':
      return isLibraryGovernanceBucket(value.bucket)
        && typeof value.total === 'number'
        && Array.isArray(value.items);
    case 'libraryGovernance.previewFix':
      return isLibraryGovernanceFixKind(value.kind)
        && typeof value.totalCandidates === 'number'
        && Array.isArray(value.samples);
    case 'libraryGovernance.applyFix':
      return isNonEmptyString(value.batchId, 160)
        && isLibraryGovernanceFixKind(value.kind)
        && typeof value.affectedCount === 'number';
    case 'libraryGovernance.undoBatch':
      return isNonEmptyString(value.batchId, 160) && typeof value.revertedCount === 'number';
    case 'libraryGovernance.listBatches':
      return Array.isArray(value.batches);
    case 'libraryGovernance.startDurationScan':
    case 'libraryGovernance.stopDurationScan':
    case 'libraryGovernance.getDurationScanStatus':
      return typeof value.state === 'string' && typeof value.totalTracks === 'number';
    case 'libraryGovernance.listArtistAliases':
      return Array.isArray(value.rules);
    case 'libraryGovernance.upsertArtistAlias':
      return isPlainRecord(value.rule);
    case 'libraryGovernance.deleteArtistAlias':
      return typeof value.deleted === 'boolean';
    case 'libraryGovernance.searchAlbumCovers':
      return Array.isArray(value.candidates);
    case 'libraryGovernance.applyAlbumCover':
      return typeof value.applied === 'boolean' && typeof value.filePath === 'string';
    case 'libraryGovernance.setTrackRole':
      return isNonEmptyString(value.trackId, 256) && isLibraryGovernanceTrackRole(value.role);
    case 'libraryGovernance.previewCueSplit':
      return isNonEmptyString(value.trackId, 256) && Array.isArray(value.tracks);
    case 'libraryGovernance.splitWholeDisc':
      return isNonEmptyString(value.trackId, 256) && Array.isArray(value.createdFiles);
    case 'libraryGovernance.startCueSplitBatch':
    case 'libraryGovernance.stopCueSplitBatch':
    case 'libraryGovernance.getCueSplitBatchStatus':
      return typeof value.state === 'string' && typeof value.totalDiscs === 'number';
    case 'libraryGovernance.searchOnlineAlbums':
      return Array.isArray(value.candidates);
    case 'libraryGovernance.buildVirtualCue':
      return isNonEmptyString(value.trackId, 256) && Array.isArray(value.tracks);
    case 'libraryGovernance.applyVirtualCueSplit':
      return isNonEmptyString(value.trackId, 256) && Array.isArray(value.createdFiles);
    case 'libraryGovernance.previewFolderAlign':
      return typeof value.matchedCount === 'number' && Array.isArray(value.items);
    case 'libraryGovernance.applyFolderAlign':
      return isNonEmptyString(value.batchId, 160) && typeof value.affectedCount === 'number';
  }
}
