export const LIBRARY_GOVERNANCE_BUCKETS = [
  'overlapping-roots',
  'whole-disc-with-splits',
  'standalone-whole-disc',
  'uncued-whole-disc',
  'mojibake',
  'artist-aliases',
  'missing-metadata',
  'generic-track-names',
  'edition-badges',
  'multi-editions',
  'missing-artwork',
  'low-res-artwork',
  'non-square-artwork',
  'missing-lyrics',
  'unclassified-genre',
  'sacd-iso-masters',
  'rejected-files',
] as const;
export type LibraryGovernanceBucket = (typeof LIBRARY_GOVERNANCE_BUCKETS)[number];

export const LIBRARY_GOVERNANCE_FIX_KINDS = [
  'mark-whole-disc-masters',
  'repair-mojibake',
  'normalize-artists',
  'infer-missing-metadata',
  'extract-editions',
  'classify-genre-language',
  'link-sacd-iso-masters',
] as const;
export type LibraryGovernanceFixKind = (typeof LIBRARY_GOVERNANCE_FIX_KINDS)[number];

export const LIBRARY_GOVERNANCE_TRACK_ROLES = [
  'playable_track',
  'whole_disc_master',
  'sacd_iso_master',
] as const;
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
  genericTrackDirsCount: number;
  genericTrackCount: number;
  editionPendingCount: number;
  editionTaggedCount: number;
  multiEditionGroupsCount: number;
  multiEditionAlbumsCount: number;
  multiEditionPinnedCount?: number;
  governedOverlayCount: number;
  durationResolvedCount: number;
  durationMissingCount: number;
  /** 已尝试扫头但未读到有效时长（如流损坏、容器索引异常或不支持封装）的曲目数，单独呈报避免误报 100% 已就绪。 */
  durationUnresolvedCount?: number;
  artworkTotalBindings: number;
  artworkMissingCount: number;
  artworkLowResCount: number;
  artworkNonSquareCount: number;
  artworkOverridesCount: number;
  missingLyricsCount: number;
  lyricsFilledCount: number;
  lyricsLocalLrcCount?: number;
  lyricsPrivateDbCount?: number;
  /** 仅统计未命中同名文件的内嵌线索，尚未检查的目录单列。 */
  lyricsEmbeddedCount?: number;
  lyricsUncheckedCount?: number;
  lyricsExcludedInstrumentalCount?: number;
  lyricsLrcScanPendingDirs?: number;
  unclassifiedGenreCount?: number;
  autoClassifiableGenreCount?: number;
  classifiedGenreCount?: number;
  sacdIsoMastersTotal?: number;
  sacdIsoLinkedDsfCount?: number;
  sacdIsoPendingExtractCount?: number;
  /** 已隔离/手动隐藏曲目总数（封存可核验，绝不计入丢失或待治理目标）。 */
  suppressedTracksCount?: number;
  /** 当前「受控源文件写入」全局开关是否已启用（供分轨/虚拟 CUE 弹窗前置提示）。 */
  sourceWriteEnabled?: boolean;
  recognitionSummary?: {
    exactEdition: number;
    releaseGroup: number;
    localCurated: number;
    conflictPending: number;
    unmatched: number;
    independentLocal: number;
    retryPending: number;
    /** 当前在用目录的有效核验计数（与历史审计分离，避免全部隐藏的旧单元抬高当前覆盖率）。 */
    activeCheckedTotal?: number;
    activeExactEdition?: number;
    activeConflictPending?: number;
    archivedOrHiddenCount?: number;
  };
  rejectedFilesCount: number;
  rejectedByReason: Readonly<Record<string, number>>;
  durationJob: LibraryGovernanceDurationJobStatus;
  releaseRecognitionJob?: LibraryGovernanceReleaseRecognitionJobStatus;
  artworkBatchJob?: LibraryGovernanceArtworkBatchJobStatus;
  lyricsBatchJob?: LibraryGovernanceLyricsBatchJobStatus;
  genreEnrichJob?: LibraryGovernanceOnlineGenreEnrichJobStatus;
  sacdExtractJob?: LibraryGovernanceSacdExtractJobStatus;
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
  primaryGenre?: string;
  subGenres?: readonly string[];
  language?: string;
  proposedPrimaryGenre?: string;
  proposedSubGenres?: readonly string[];
  genreSource?: string;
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
  source: 'itunes' | 'netease' | 'deezer' | 'local-folder' | 'embedded';
  sourceLabel: string;
  albumName: string;
  artistName: string;
  imageUrl: string;
  previewUrl: string;
  localFilePath?: string;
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
  invalidExisting?: readonly { fileName: string; reason: string }[];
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

export interface LibraryGovernanceArtworkBatchJobStatus {
  state: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  totalAlbums: number;
  processedAlbums: number;
  appliedCount: number;
  localExtractedCount: number;
  onlineMatchedCount: number;
  skippedLowConfidence: number;
  failedCount: number;
  currentAlbumLabel?: string;
  startedAt?: number;
  updatedAt: number;
  error?: string;
}

export interface LibraryGovernanceLyricsCandidate {
  id: string;
  source: 'lrclib' | 'netease' | 'qq' | 'kugou' | 'kuwo';
  sourceLabel: string;
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  synced: boolean;
  lrcText: string;
  previewLines: readonly string[];
}

export interface LibraryGovernanceLyricsBatchJobStatus {
  state: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  totalTracks: number;
  processedTracks: number;
  writtenCount: number;
  skippedCount: number;
  failedCount: number;
  currentTrackLabel?: string;
  startedAt?: number;
  updatedAt: number;
  error?: string;
}

export interface LibraryGovernanceMultiEditionItem {
  rootId: string;
  relativeDir: string;
  albumName: string;
  editionLabel?: string;
  primaryFormat: string;
  formats: readonly string[];
  trackCount: number;
  priorityScore: number;
  isAutoWinner: boolean;
  isPinnedPrimary: boolean;
}

export interface LibraryGovernanceMultiEditionGroup {
  groupKey: string;
  canonicalArtist: string;
  pureAlbum: string;
  pinnedRelativeDir?: string;
  editions: readonly LibraryGovernanceMultiEditionItem[];
}

export interface LibraryGovernanceMultiEditionPage {
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: readonly LibraryGovernanceMultiEditionGroup[];
}

export interface LibraryGovernanceSnapshotSyncResult {
  filePath: string;
  overlaysCount: number;
  aliasesCount: number;
  primaryEditionsCount: number;
  durationsCount: number;
  matchedTracksCount?: number;
  unmatchedTracksCount?: number;
  timestamp: number;
}

export type LibraryManualAction =
  | { action: 'settings' }
  | { action: 'inspect' | 'hide' | 'unhide'; trackId: string }
  | { action: 'group'; albumId: string; group: string }
  | { action: 'review'; bucket: LibraryGovernanceBucket; issueId: string; state: 'verified' | 'ignore' | 'clear' }
  | { action: 'write'; trackId: string; field: 'lyrics' | 'tags'; confirmed: true }
  | { action: 'write'; rootId: string; relativeDir: string; field: 'cover'; confirmed: true };

export interface LibraryManualStatus {
  enabled: boolean;
  item?: LibraryGovernanceIssueItem;
  chinese?: boolean;
  groups?: [string,string][];
  reviews?: [string,string][];
  hidden?: [string,string][];
}

export const LIBRARY_GOVERNANCE_COMMANDS = [
  'libraryGovernance.manualAction',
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
  'libraryGovernance.listLocalCoverCandidates',
  'libraryGovernance.applyAlbumCover',
  'libraryGovernance.applyLocalAlbumCover',
  'libraryGovernance.startArtworkBatch',
  'libraryGovernance.stopArtworkBatch',
  'libraryGovernance.getArtworkBatchStatus',
  'libraryGovernance.setTrackRole',
  'libraryGovernance.updateTrackMetadata',
  'libraryGovernance.resolvePath',
  'libraryGovernance.previewCueSplit',
  'libraryGovernance.splitWholeDisc',
  'libraryGovernance.startCueSplitBatch',
  'libraryGovernance.stopCueSplitBatch',
  'libraryGovernance.getCueSplitBatchStatus',
  'libraryGovernance.searchOnlineAlbums',
  'libraryGovernance.buildVirtualCue',
  'libraryGovernance.buildSilenceOnlyVirtualCue',
  'libraryGovernance.applyVirtualCueSplit',
  'libraryGovernance.previewFolderAlign',
  'libraryGovernance.applyFolderAlign',
  'libraryGovernance.listMultiEditionGroups',
  'libraryGovernance.setPrimaryEdition',
  'libraryGovernance.searchTrackLyrics',
  'libraryGovernance.applyTrackLyrics',
  'libraryGovernance.startLyricsBatch',
  'libraryGovernance.stopLyricsBatch',
  'libraryGovernance.getLyricsBatchStatus',
  'libraryGovernance.exportSnapshot',
  'libraryGovernance.importSnapshot',
  'libraryGovernance.getGenreFacets',
  'libraryGovernance.listTracksByFacet',
  'libraryGovernance.batchSetGenreLanguage',
  'libraryGovernance.startOnlineGenreEnrich',
  'libraryGovernance.stopOnlineGenreEnrich',
  'libraryGovernance.getOnlineGenreEnrichStatus',
  'libraryGovernance.listSacdMasters',
  'libraryGovernance.scanSacdMasters',
  'libraryGovernance.setSacdExtractPath',
  'libraryGovernance.startSacdExtract',
  'libraryGovernance.stopSacdExtract',
  'libraryGovernance.getSacdExtractStatus',
  'libraryGovernance.getRecognitionConfig',
  'libraryGovernance.setRecognitionConfig',
  'libraryGovernance.listReleaseRecognitions',
  'libraryGovernance.startReleaseRecognition',
  'libraryGovernance.stopReleaseRecognition',
  'libraryGovernance.getReleaseRecognitionStatus',
  'libraryGovernance.resolveReleaseConflict',
  'libraryGovernance.recognizeIngestDraft',
] as const;
export type LibraryGovernanceCommand = (typeof LIBRARY_GOVERNANCE_COMMANDS)[number];

export interface LibraryGovernanceDualAxisSubCount {
  code: string;
  label: string;
  trackCount: number;
}

export interface LibraryGovernanceDualAxisPrimaryCount {
  code: string;
  label: string;
  trackCount: number;
  subGenres: readonly LibraryGovernanceDualAxisSubCount[];
}

export interface LibraryGovernanceLanguageCount {
  code: string;
  label: string;
  trackCount: number;
}

export interface LibraryGovernanceDualAxisFacets {
  totalClassified: number;
  totalUnclassified: number;
  languages: readonly LibraryGovernanceLanguageCount[];
  genres: readonly LibraryGovernanceDualAxisPrimaryCount[];
  updatedAt: number;
}

export interface LibraryGovernanceFacetTrackItem {
  trackId: string;
  rootId: string;
  relativePath: string;
  title: string;
  artist: string;
  album: string;
  year?: number;
  editionLabel?: string;
  role?: LibraryGovernanceTrackRole;
  audioFormat?: string;
  durationMs?: number;
  language?: string;
  primaryGenre?: string;
  subGenres: readonly string[];
  genreConfidence?: number;
  genreSource?: string;
  hasLinkedSacdMaster?: boolean;
}

export interface LibraryGovernanceFacetTrackPage {
  revision?: string;
  total: number;
  offset: number;
  limit: number;
  items: readonly LibraryGovernanceFacetTrackItem[];
}

export interface LibraryGovernanceOnlineGenreEnrichJobStatus {
  state: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  totalAlbums: number;
  processedAlbums: number;
  enrichedAlbums: number;
  enrichedTracks: number;
  skippedAlbums: number;
  failedAlbums: number;
  currentAlbum?: string;
  startedAt?: number;
  updatedAt: number;
  error?: string;
}

export interface LibraryGovernanceSacdMasterRecord {
  assetId: string;
  rootId: string;
  relativePath: string;
  albumDir: string;
  fileSizeBytes: number;
  tocTitle?: string;
  tocArtist?: string;
  stereoTrackCount?: number;
  multichannelTrackCount?: number;
  extractionStatus: 'master_only' | 'linked_dsf' | 'extracting' | 'error';
  linkedDsfCount: number;
  linkedEditionKey?: string;
  updatedAt: number;
}

export interface LibraryGovernanceSacdExtractJobStatus {
  state: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  sacdExtractBinaryPath?: string;
  sacdExtractAvailable: boolean;
  totalMasters: number;
  processedMasters: number;
  extractedMasters: number;
  failedMasters: number;
  currentIso?: string;
  startedAt?: number;
  updatedAt: number;
  error?: string;
}

export type LibraryGovernanceReleaseRecognitionState =
  | 'exact_edition'
  | 'release_group'
  | 'local_curated'
  | 'conflict_pending'
  | 'unmatched'
  | 'independent_local';

export interface LibraryGovernanceRecognitionCandidateItem {
  source: 'musicbrainz' | 'discogs' | 'acoustid' | 'netease' | 'itunes';
  evidenceTier: 'strong' | 'weak';
  method: string;
  externalReleaseId: string;
  externalGroupId?: string;
  title: string;
  artist: string;
  year?: number;
  country?: string;
  media?: string;
  label?: string;
  catalogNumber?: string;
  barcode?: string;
  editionLabel?: string;
  artworkUrl?: string;
  trackCount: number;
  score: number;
  avgDurationDeltaMs: number;
  maxDurationDeltaMs: number;
  hardConflicts: readonly string[];
  softConflicts?: readonly string[];
  alignments: readonly {
    localTrackId: string;
    discNumber: number;
    trackNumber: number;
    externalTitle: string;
    externalArtist?: string;
    localDurationMs?: number | null;
    externalDurationMs?: number;
    durationDeltaMs?: number;
    withinTolerance: boolean;
  }[];
}

export type LibraryGovernanceUpstreamLookupStatus =
  | 'ok'
  | 'not_found'
  | 'auth_error'
  | 'rate_limited'
  | 'unavailable'
  | 'partial_failed';

export type LibraryGovernanceSourceHealthStatus =
  | 'unconfigured'
  | 'configured'
  | 'ok'
  | 'auth_error'
  | 'rate_limited'
  | 'unavailable';

export interface LibraryGovernanceReleaseRecognitionItem {
  releaseUnitKey: string;
  rootId: string;
  relativeDir: string;
  displayTitle: string;
  displayArtist: string;
  localYear?: number;
  localEditionLabel?: string;
  state: LibraryGovernanceReleaseRecognitionState;
  evidenceFingerprint: string;
  primarySource?: string;
  externalReleaseId?: string;
  externalGroupId?: string;
  confidence: number;
  confirmedByUser: boolean;
  batchId?: string;
  lastQueryStatus?: LibraryGovernanceUpstreamLookupStatus;
  lastCheckedAt?: number;
  conflictReasons: readonly string[];
  selected?: LibraryGovernanceRecognitionCandidateItem;
  candidates: readonly LibraryGovernanceRecognitionCandidateItem[];
  mappingAudit?: {
    kind: 'exact' | 'rekeyed' | 'merged' | 'split' | 'mapping_pending';
    sourceSkeletonKeys?: readonly string[];
    memberCount?: number;
  };
  borrowedBatches?: readonly {
    batchId: string;
    source: string;
    externalReleaseId: string;
    title: string;
    fields: readonly string[];
    affectedCount: number;
    createdAt: number;
  }[];
  /** 单调递增乐观并发版本号（防同毫秒重放覆盖最新人工决定） */
  recordVersion?: number;
  updatedAt: number;
}

export interface LibraryGovernanceRecognitionConfig {
  discogsConfigured: boolean;
  acoustIdConfigured: boolean;
  fpcalcAvailable: boolean;
  storageBackend?: 'safe_storage' | 'memory_only';
  /** 1A：空闲时自动续批巡航存量与新歌（默认开启） */
  autoBackfillEnabled?: boolean;
  /** 2B：唯一强证据且零冲突的精确版次自动规范未锁定展示字段（仅写私有库可撤回，默认开启） */
  autoNormalizeExactEnabled?: boolean;
  retryPendingCount?: number;
  sourceHealth?: {
    musicbrainz: LibraryGovernanceSourceHealthStatus;
    discogs: LibraryGovernanceSourceHealthStatus;
    acoustid: LibraryGovernanceSourceHealthStatus;
    itunes: LibraryGovernanceSourceHealthStatus;
    netease: LibraryGovernanceSourceHealthStatus;
  };
  stateCounts: Record<LibraryGovernanceReleaseRecognitionState, number>;
}

export interface LibraryGovernanceReleaseRecognitionJobStatus {
  state: 'idle' | 'running' | 'completed' | 'stopped' | 'error';
  onlyPending?: boolean;
  rootId?: string;
  totalReleases: number;
  totalEligibleReleases?: number;
  remainingReleases?: number;
  nextCursor?: string;
  processedReleases: number;
  exactEditionCount: number;
  releaseGroupCount: number;
  localCuratedCount: number;
  conflictCount: number;
  unmatchedCount: number;
  skippedCount: number;
  mappingPendingCount?: number;
  currentRelease?: string;
  startedAt?: number;
  updatedAt: number;
  error?: string;
}

export interface LibraryGovernanceIngestRecognitionTrackInput {
  trackId: string;
  relativePath: string;
  audioFormat: string;
  discNumber?: number | null;
  trackNumber?: number | null;
  durationMs?: number | null;
  title: string;
  artist: string;
  album: string;
  albumArtist?: string;
  year?: number | null;
  rawFields?: Readonly<Record<string, unknown>>;
}

export interface LibraryGovernanceIngestRecognitionResult {
  state: LibraryGovernanceReleaseRecognitionState;
  method: string;
  confidence: number;
  isCompilation: boolean;
  isClassical: boolean;
  classicalComposer?: string;
  totalUnits?: number;
  coveredTrackIds?: readonly string[];
  uncoveredTrackIds?: readonly string[];
  lookupStatus?: LibraryGovernanceUpstreamLookupStatus;
  partialFailure?: boolean;
  hardEvidenceSummary: {
    hasDiscId: boolean;
    musicBrainzDiscId?: string;
    barcodes: readonly string[];
    catalogNumbers: readonly string[];
    labels: readonly string[];
    editionHints: readonly string[];
    ripLogCount: number;
    cueSafetyWarnings?: readonly string[];
  };
  selected?: LibraryGovernanceRecognitionCandidateItem;
  candidates: readonly LibraryGovernanceRecognitionCandidateItem[];
  conflictReasons: readonly string[];
}

export interface LibraryGovernanceCommandPayloads {
  'libraryGovernance.manualAction': LibraryManualAction;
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
  'libraryGovernance.listLocalCoverCandidates': { rootId: string; relativeDir: string };
  'libraryGovernance.applyAlbumCover': {
    rootId: string;
    relativeDir: string;
    imageUrl: string;
    sourceLabel?: string;
    overwriteExisting?: boolean;
  };
  'libraryGovernance.applyLocalAlbumCover': {
    rootId: string;
    relativeDir: string;
    bytesBase64?: string;
    localFilePath?: string;
    imageUrl?: string;
    sourceLabel?: string;
    overwriteExisting?: boolean;
  };
  'libraryGovernance.startArtworkBatch': {
    bucket?: 'missing-artwork' | 'low-res-artwork' | 'non-square-artwork';
    overwriteExisting?: boolean;
  };
  'libraryGovernance.stopArtworkBatch': Record<string, never>;
  'libraryGovernance.getArtworkBatchStatus': Record<string, never>;
  'libraryGovernance.setTrackRole': { trackId: string; role: LibraryGovernanceTrackRole };
  'libraryGovernance.updateTrackMetadata': {
    trackId: string;
    albumTrackIds?: readonly string[];
    title?: string;
    artist?: string;
    album?: string;
    year?: number | null;
    editionLabel?: string | null;
    language?: string | null;
    region?: string | null;
    primaryGenre?: string | null;
    subGenres?: readonly string[] | null;
    role?: LibraryGovernanceTrackRole;
  };
  'libraryGovernance.resolvePath': { rootId: string; relativePath: string };
  'libraryGovernance.previewCueSplit': { trackId: string };
  'libraryGovernance.splitWholeDisc': { trackId: string; markAsMaster?: boolean };
  'libraryGovernance.startCueSplitBatch': { trackIds?: readonly string[]; markAsMaster?: boolean };
  'libraryGovernance.stopCueSplitBatch': Record<string, never>;
  'libraryGovernance.getCueSplitBatchStatus': Record<string, never>;
  'libraryGovernance.searchOnlineAlbums': { query: string; artist?: string; album?: string };
  'libraryGovernance.buildVirtualCue': { trackId: string; album: LibraryGovernanceOnlineAlbumCandidate };
  'libraryGovernance.buildSilenceOnlyVirtualCue': { trackId: string };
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
  'libraryGovernance.listMultiEditionGroups': { query?: string; offset?: number; limit?: number };
  'libraryGovernance.setPrimaryEdition': {
    groupKey: string;
    rootId?: string;
    relativeDir?: string;
    editionLabel?: string;
    clear?: boolean;
  };
  'libraryGovernance.searchTrackLyrics': { trackId: string; query?: string };
  'libraryGovernance.applyTrackLyrics': { trackId: string; lrcText: string; overwriteExisting?: boolean };
  'libraryGovernance.startLyricsBatch': { maxTracks?: number };
  'libraryGovernance.stopLyricsBatch': Record<string, never>;
  'libraryGovernance.getLyricsBatchStatus': Record<string, never>;
  'libraryGovernance.exportSnapshot': { rootId?: string };
  'libraryGovernance.importSnapshot': { rootId?: string };
  'libraryGovernance.getGenreFacets': { language?: string; primaryGenre?: string };
  'libraryGovernance.listTracksByFacet': {
    language?: string;
    primaryGenre?: string;
    subGenre?: string;
    semanticTag?: string;
    query?: string;
    offset?: number;
    limit?: number;
  };
  'libraryGovernance.batchSetGenreLanguage': {
    trackIds: readonly string[];
    primaryGenre?: string | null;
    subGenres?: readonly string[] | null;
    language?: string | null;
    region?: string | null;
  };
  'libraryGovernance.startOnlineGenreEnrich': { maxAlbums?: number };
  'libraryGovernance.stopOnlineGenreEnrich': Record<string, never>;
  'libraryGovernance.getOnlineGenreEnrichStatus': Record<string, never>;
  'libraryGovernance.listSacdMasters': {
    status?: 'all' | 'master_only' | 'linked_dsf';
    query?: string;
    offset?: number;
    limit?: number;
  };
  'libraryGovernance.scanSacdMasters': Record<string, never>;
  'libraryGovernance.setSacdExtractPath': { binaryPath: string };
  'libraryGovernance.startSacdExtract': { assetIds?: readonly string[] };
  'libraryGovernance.stopSacdExtract': Record<string, never>;
  'libraryGovernance.getSacdExtractStatus': Record<string, never>;
  'libraryGovernance.getRecognitionConfig': Record<string, never>;
  'libraryGovernance.setRecognitionConfig': {
    discogsToken?: string | null;
    acoustIdClientKey?: string | null;
    storageBackend?: 'safe_storage' | 'memory_only';
    autoBackfillEnabled?: boolean;
    autoNormalizeExactEnabled?: boolean;
  };
  'libraryGovernance.listReleaseRecognitions': {
    state?: 'all' | LibraryGovernanceReleaseRecognitionState;
    query?: string;
    offset?: number;
    limit?: number;
  };
  'libraryGovernance.startReleaseRecognition': {
    maxReleases?: number;
    onlyPending?: boolean;
    rootId?: string;
    cursor?: string;
    unmatchedCooldownMs?: number;
  };
  'libraryGovernance.stopReleaseRecognition': Record<string, never>;
  'libraryGovernance.getReleaseRecognitionStatus': Record<string, never>;
  'libraryGovernance.resolveReleaseConflict': {
    releaseUnitKey: string;
    action: 'confirm_candidate' | 'mark_independent' | 'unmark_independent' | 'revert';
    candidateSource?: 'musicbrainz' | 'discogs' | 'acoustid' | 'netease' | 'itunes';
    externalReleaseId?: string;
    confirmMode?: 'borrow_metadata' | 'confirm_edition' | 'mark_edition_only';
    applyFields?: readonly ('title' | 'artist' | 'album' | 'year' | 'editionLabel')[];
    onlyFillMissing?: boolean;
    keepOpenForVerification?: boolean;
    expectedState?: LibraryGovernanceReleaseRecognitionState;
    expectedUpdatedAt?: number;
    expectedVersion?: number;
  };
  'libraryGovernance.recognizeIngestDraft': {
    albumDirPath?: string;
    cueTexts?: readonly string[];
    tracks: readonly LibraryGovernanceIngestRecognitionTrackInput[];
  };
}

export interface LibraryGovernanceCommandResults {
  'libraryGovernance.manualAction': LibraryManualStatus;
  'libraryGovernance.getHealth': LibraryGovernanceHealthReport;
  'libraryGovernance.listIssues': LibraryGovernanceIssuePage;
  'libraryGovernance.previewFix': LibraryGovernanceFixPreview;
  'libraryGovernance.applyFix': LibraryGovernanceBatchReceipt;
  'libraryGovernance.undoBatch': { batchId: string; revertedCount: number; preservedConflictCount?: number };
  'libraryGovernance.listBatches': { batches: readonly LibraryGovernanceBatchSummary[] };
  'libraryGovernance.startDurationScan': LibraryGovernanceDurationJobStatus;
  'libraryGovernance.stopDurationScan': LibraryGovernanceDurationJobStatus;
  'libraryGovernance.getDurationScanStatus': LibraryGovernanceDurationJobStatus;
  'libraryGovernance.listArtistAliases': { rules: readonly LibraryGovernanceArtistAliasRule[] };
  'libraryGovernance.upsertArtistAlias': { rule: LibraryGovernanceArtistAliasRule };
  'libraryGovernance.deleteArtistAlias': { deleted: boolean };
  'libraryGovernance.searchAlbumCovers': { candidates: readonly LibraryGovernanceCoverCandidate[] };
  'libraryGovernance.listLocalCoverCandidates': { candidates: readonly LibraryGovernanceCoverCandidate[] };
  'libraryGovernance.applyAlbumCover': {
    applied: boolean;
    filePath: string;
    width: number;
    height: number;
    dataUrl?: string;
  };
  'libraryGovernance.applyLocalAlbumCover': {
    applied: boolean;
    filePath: string;
    width: number;
    height: number;
    dataUrl?: string;
  };
  'libraryGovernance.startArtworkBatch': LibraryGovernanceArtworkBatchJobStatus;
  'libraryGovernance.stopArtworkBatch': LibraryGovernanceArtworkBatchJobStatus;
  'libraryGovernance.getArtworkBatchStatus': LibraryGovernanceArtworkBatchJobStatus;
  'libraryGovernance.setTrackRole': { trackId: string; role: LibraryGovernanceTrackRole };
  'libraryGovernance.updateTrackMetadata': LibraryGovernanceBatchReceipt;
  'libraryGovernance.resolvePath': { fullPath: string; exists: boolean };
  'libraryGovernance.previewCueSplit': LibraryGovernanceCueSplitPreview;
  'libraryGovernance.splitWholeDisc': LibraryGovernanceCueSplitReceipt;
  'libraryGovernance.startCueSplitBatch': LibraryGovernanceCueSplitJobStatus;
  'libraryGovernance.stopCueSplitBatch': LibraryGovernanceCueSplitJobStatus;
  'libraryGovernance.getCueSplitBatchStatus': LibraryGovernanceCueSplitJobStatus;
  'libraryGovernance.searchOnlineAlbums': { candidates: readonly LibraryGovernanceOnlineAlbumCandidate[] };
  'libraryGovernance.buildVirtualCue': LibraryGovernanceVirtualCuePlan;
  'libraryGovernance.buildSilenceOnlyVirtualCue': LibraryGovernanceVirtualCuePlan;
  'libraryGovernance.applyVirtualCueSplit': LibraryGovernanceCueSplitReceipt;
  'libraryGovernance.previewFolderAlign': LibraryGovernanceFolderAlignPreview;
  'libraryGovernance.applyFolderAlign': LibraryGovernanceBatchReceipt;
  'libraryGovernance.listMultiEditionGroups': LibraryGovernanceMultiEditionPage;
  'libraryGovernance.setPrimaryEdition': { groupKey: string; pinnedRelativeDir?: string };
  'libraryGovernance.searchTrackLyrics': { candidates: readonly LibraryGovernanceLyricsCandidate[] };
  'libraryGovernance.applyTrackLyrics': { written: boolean; lrcFilePath: string };
  'libraryGovernance.startLyricsBatch': LibraryGovernanceLyricsBatchJobStatus;
  'libraryGovernance.stopLyricsBatch': LibraryGovernanceLyricsBatchJobStatus;
  'libraryGovernance.getLyricsBatchStatus': LibraryGovernanceLyricsBatchJobStatus;
  'libraryGovernance.exportSnapshot': LibraryGovernanceSnapshotSyncResult;
  'libraryGovernance.importSnapshot': LibraryGovernanceSnapshotSyncResult;
  'libraryGovernance.getGenreFacets': LibraryGovernanceDualAxisFacets;
  'libraryGovernance.listTracksByFacet': LibraryGovernanceFacetTrackPage;
  'libraryGovernance.batchSetGenreLanguage': LibraryGovernanceBatchReceipt;
  'libraryGovernance.startOnlineGenreEnrich': LibraryGovernanceOnlineGenreEnrichJobStatus;
  'libraryGovernance.stopOnlineGenreEnrich': LibraryGovernanceOnlineGenreEnrichJobStatus;
  'libraryGovernance.getOnlineGenreEnrichStatus': LibraryGovernanceOnlineGenreEnrichJobStatus;
  'libraryGovernance.listSacdMasters': {
    total: number;
    linkedCount: number;
    pendingCount: number;
    sacdExtractAvailable: boolean;
    sacdExtractBinaryPath?: string;
    items: readonly LibraryGovernanceSacdMasterRecord[];
  };
  'libraryGovernance.scanSacdMasters': {
    scannedCount: number;
    sacdMastersFound: number;
    linkedDsfCount: number;
    dataIsoIgnored: number;
  };
  'libraryGovernance.setSacdExtractPath': {
    binaryPath: string;
    available: boolean;
    versionText?: string;
  };
  'libraryGovernance.startSacdExtract': LibraryGovernanceSacdExtractJobStatus;
  'libraryGovernance.stopSacdExtract': LibraryGovernanceSacdExtractJobStatus;
  'libraryGovernance.getSacdExtractStatus': LibraryGovernanceSacdExtractJobStatus;
  'libraryGovernance.getRecognitionConfig': LibraryGovernanceRecognitionConfig;
  'libraryGovernance.setRecognitionConfig': LibraryGovernanceRecognitionConfig;
  'libraryGovernance.listReleaseRecognitions': {
    total: number;
    counts: Record<LibraryGovernanceReleaseRecognitionState, number>;
    items: readonly LibraryGovernanceReleaseRecognitionItem[];
  };
  'libraryGovernance.startReleaseRecognition': LibraryGovernanceReleaseRecognitionJobStatus;
  'libraryGovernance.stopReleaseRecognition': LibraryGovernanceReleaseRecognitionJobStatus;
  'libraryGovernance.getReleaseRecognitionStatus': LibraryGovernanceReleaseRecognitionJobStatus;
  'libraryGovernance.resolveReleaseConflict': {
    releaseUnitKey: string;
    state: LibraryGovernanceReleaseRecognitionState;
    affectedCount: number;
    preservedConflictCount?: number;
    batchId?: string;
  };
  'libraryGovernance.recognizeIngestDraft': LibraryGovernanceIngestRecognitionResult;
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
    case 'libraryGovernance.manualAction': {
      const keys = (...allowed: string[]) => Object.keys(payload).every(k=>k==='action'||allowed.includes(k));
      const id = (v: unknown) => isNonEmptyString(v, 512) && !/[\u0000-\u001f]/u.test(String(v));
      switch (payload.action) {
        case 'settings': return keys();
        case 'inspect': case 'hide': case 'unhide': return keys('trackId') && id(payload.trackId);
        case 'group': return keys('albumId','group') && id(payload.albumId) && typeof payload.group==='string' && payload.group.length<=160 && !/[\u0000-\u001f]/u.test(payload.group);
        case 'review': return keys('bucket','issueId','state') && isLibraryGovernanceBucket(payload.bucket) && isNonEmptyString(payload.issueId,4096)
          && (payload.state==='verified'||payload.state==='ignore'||payload.state==='clear');
        case 'write':
          if (payload.confirmed !== true) return false;
          if (payload.field==='cover') return keys('confirmed','field','rootId','relativeDir') && id(payload.rootId)
            && isNonEmptyString(payload.relativeDir,2048) && !/[\u0000-\u001f\\]/u.test(String(payload.relativeDir))
            && !String(payload.relativeDir).split('/').some(s=> !s || s==='.' || s==='..');
          return keys('confirmed','field','trackId') && id(payload.trackId) && (payload.field==='lyrics'||payload.field==='tags');
        default: return false;
      }
    }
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
    case 'libraryGovernance.listLocalCoverCandidates':
      return isNonEmptyString(payload.rootId, 160)
        && typeof payload.relativeDir === 'string' && payload.relativeDir.length <= 2048;
    case 'libraryGovernance.applyAlbumCover':
      return isNonEmptyString(payload.rootId, 160)
        && typeof payload.relativeDir === 'string' && payload.relativeDir.length <= 2048
        && isNonEmptyString(payload.imageUrl, 2048)
        && /^https?:\/\//u.test(payload.imageUrl)
        && isOptionalString(payload.sourceLabel, 120)
        && (payload.overwriteExisting === undefined || typeof payload.overwriteExisting === 'boolean');
    case 'libraryGovernance.applyLocalAlbumCover':
      return isNonEmptyString(payload.rootId, 160)
        && typeof payload.relativeDir === 'string' && payload.relativeDir.length <= 2048
        && (
          (typeof payload.bytesBase64 === 'string' && payload.bytesBase64.length > 0 && payload.bytesBase64.length <= 12_000_000)
          || isNonEmptyString(payload.localFilePath, 4096)
          || (isNonEmptyString(payload.imageUrl, 2048) && /^https?:\/\//u.test(payload.imageUrl))
        )
        && isOptionalString(payload.sourceLabel, 120)
        && (payload.overwriteExisting === undefined || typeof payload.overwriteExisting === 'boolean');
    case 'libraryGovernance.startArtworkBatch':
      return (payload.bucket === undefined || ['missing-artwork', 'low-res-artwork', 'non-square-artwork'].includes(String(payload.bucket)))
        && (payload.overwriteExisting === undefined || typeof payload.overwriteExisting === 'boolean');
    case 'libraryGovernance.stopArtworkBatch':
    case 'libraryGovernance.getArtworkBatchStatus':
      return Reflect.ownKeys(payload).length === 0;
    case 'libraryGovernance.setTrackRole':
      return isNonEmptyString(payload.trackId, 256) && isLibraryGovernanceTrackRole(payload.role);
    case 'libraryGovernance.updateTrackMetadata':
      return isNonEmptyString(payload.trackId, 256)
        && (payload.albumTrackIds === undefined || (Array.isArray(payload.albumTrackIds)
          && payload.albumTrackIds.length <= 1000 && payload.albumTrackIds.includes(payload.trackId)
          && payload.albumTrackIds.every(id => isNonEmptyString(id, 256))))
        && isOptionalString(payload.title, 300)
        && isOptionalString(payload.artist, 200)
        && isOptionalString(payload.album, 300)
        && (payload.year === undefined || payload.year === null || (typeof payload.year === 'number' && Number.isSafeInteger(payload.year) && payload.year >= 1900 && payload.year <= 2100))
        && (payload.editionLabel === undefined || payload.editionLabel === null || (typeof payload.editionLabel === 'string' && payload.editionLabel.length <= 200))
        && (payload.role === undefined || isLibraryGovernanceTrackRole(payload.role));
    case 'libraryGovernance.resolvePath':
      return isNonEmptyString(payload.rootId, 160)
        && typeof payload.relativePath === 'string' && payload.relativePath.length <= 2048;
    case 'libraryGovernance.previewCueSplit':
    case 'libraryGovernance.buildSilenceOnlyVirtualCue':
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
    case 'libraryGovernance.listMultiEditionGroups':
      return isOptionalString(payload.query, 200)
        && isOptionalNonNegInt(payload.offset)
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 100));
    case 'libraryGovernance.setPrimaryEdition':
      return isNonEmptyString(payload.groupKey, 300)
        && isOptionalString(payload.rootId, 160)
        && isOptionalString(payload.relativeDir, 2048)
        && isOptionalString(payload.editionLabel, 200)
        && (payload.clear === undefined || typeof payload.clear === 'boolean');
    case 'libraryGovernance.searchTrackLyrics':
      return isNonEmptyString(payload.trackId, 256) && isOptionalString(payload.query, 300);
    case 'libraryGovernance.applyTrackLyrics':
      return isNonEmptyString(payload.trackId, 256)
        && isNonEmptyString(payload.lrcText, 200_000)
        && (payload.overwriteExisting === undefined || typeof payload.overwriteExisting === 'boolean');
    case 'libraryGovernance.startLyricsBatch':
      return payload.maxTracks === undefined || (typeof payload.maxTracks === 'number' && Number.isSafeInteger(payload.maxTracks) && payload.maxTracks >= 1 && payload.maxTracks <= 50_000);
    case 'libraryGovernance.stopLyricsBatch':
    case 'libraryGovernance.getLyricsBatchStatus':
      return Reflect.ownKeys(payload).length === 0;
    case 'libraryGovernance.exportSnapshot':
    case 'libraryGovernance.importSnapshot':
      return isOptionalString(payload.rootId, 160);
    case 'libraryGovernance.getGenreFacets':
      return isOptionalString(payload.language, 40) && isOptionalString(payload.primaryGenre, 64);
    case 'libraryGovernance.listTracksByFacet':
      return isOptionalString(payload.language, 40)
        && isOptionalString(payload.primaryGenre, 64)
        && isOptionalString(payload.subGenre, 64)
        && isOptionalString(payload.semanticTag, 100)
        && isOptionalString(payload.query, 200)
        && isOptionalNonNegInt(payload.offset)
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 200));
    case 'libraryGovernance.batchSetGenreLanguage':
      return Array.isArray(payload.trackIds)
        && payload.trackIds.length >= 1
        && payload.trackIds.length <= 5000
        && payload.trackIds.every(id => isNonEmptyString(id, 256))
        && (payload.primaryGenre === undefined || payload.primaryGenre === null || isNonEmptyString(payload.primaryGenre, 64))
        && (payload.subGenres === undefined || payload.subGenres === null || (Array.isArray(payload.subGenres) && payload.subGenres.length <= 5 && payload.subGenres.every(s => isNonEmptyString(s, 64))))
        && (payload.language === undefined || payload.language === null || isNonEmptyString(payload.language, 40))
        && (payload.region === undefined || payload.region === null || isNonEmptyString(payload.region, 64));
    case 'libraryGovernance.startOnlineGenreEnrich':
      return payload.maxAlbums === undefined || (typeof payload.maxAlbums === 'number' && Number.isSafeInteger(payload.maxAlbums) && payload.maxAlbums >= 1 && payload.maxAlbums <= 5000);
    case 'libraryGovernance.stopOnlineGenreEnrich':
    case 'libraryGovernance.getOnlineGenreEnrichStatus':
    case 'libraryGovernance.scanSacdMasters':
    case 'libraryGovernance.stopSacdExtract':
    case 'libraryGovernance.getSacdExtractStatus':
    case 'libraryGovernance.getRecognitionConfig':
    case 'libraryGovernance.stopReleaseRecognition':
    case 'libraryGovernance.getReleaseRecognitionStatus':
      return Reflect.ownKeys(payload).length === 0;
    case 'libraryGovernance.setRecognitionConfig':
      return (payload.discogsToken === undefined || payload.discogsToken === null || (typeof payload.discogsToken === 'string' && payload.discogsToken.length <= 256))
        && (payload.acoustIdClientKey === undefined || payload.acoustIdClientKey === null || (typeof payload.acoustIdClientKey === 'string' && payload.acoustIdClientKey.length <= 128))
        && (payload.storageBackend === undefined || payload.storageBackend === 'safe_storage' || payload.storageBackend === 'memory_only')
        && (payload.autoBackfillEnabled === undefined || typeof payload.autoBackfillEnabled === 'boolean')
        && (payload.autoNormalizeExactEnabled === undefined || typeof payload.autoNormalizeExactEnabled === 'boolean');
    case 'libraryGovernance.listReleaseRecognitions':
      return (payload.state === undefined || ['all', 'exact_edition', 'release_group', 'local_curated', 'conflict_pending', 'unmatched', 'independent_local'].includes(String(payload.state)))
        && isOptionalString(payload.query, 200)
        && isOptionalNonNegInt(payload.offset)
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 200));
    case 'libraryGovernance.startReleaseRecognition':
      return (payload.maxReleases === undefined || (typeof payload.maxReleases === 'number' && Number.isSafeInteger(payload.maxReleases) && payload.maxReleases >= 1 && payload.maxReleases <= 10_000))
        && (payload.onlyPending === undefined || typeof payload.onlyPending === 'boolean')
        && isOptionalString(payload.rootId, 256)
        && isOptionalString(payload.cursor, 300)
        && (payload.unmatchedCooldownMs === undefined || (typeof payload.unmatchedCooldownMs === 'number' && Number.isFinite(payload.unmatchedCooldownMs) && payload.unmatchedCooldownMs >= 0));
    case 'libraryGovernance.resolveReleaseConflict': {
      const action = String(payload.action);
      const isConfirm = action === 'confirm_candidate';
      const hasValidMode =
        payload.confirmMode === 'borrow_metadata' ||
        payload.confirmMode === 'confirm_edition' ||
        payload.confirmMode === 'mark_edition_only';
      const hasValidSource = ['musicbrainz', 'discogs', 'acoustid', 'netease', 'itunes'].includes(
        String(payload.candidateSource),
      );
      return isNonEmptyString(payload.releaseUnitKey, 300)
        && ['confirm_candidate', 'mark_independent', 'unmark_independent', 'revert'].includes(action)
        && (isConfirm
          ? (hasValidSource && isNonEmptyString(payload.externalReleaseId, 256) && hasValidMode)
          : ((payload.candidateSource === undefined || hasValidSource)
            && isOptionalString(payload.externalReleaseId, 256)
            && (payload.confirmMode === undefined || hasValidMode)))
        && (payload.onlyFillMissing === undefined || typeof payload.onlyFillMissing === 'boolean')
        && (payload.keepOpenForVerification === undefined || typeof payload.keepOpenForVerification === 'boolean')
        && (payload.expectedState === undefined || ['exact_edition', 'release_group', 'local_curated', 'conflict_pending', 'unmatched', 'independent_local'].includes(String(payload.expectedState)))
        && (payload.expectedUpdatedAt === undefined || (typeof payload.expectedUpdatedAt === 'number' && Number.isSafeInteger(payload.expectedUpdatedAt) && payload.expectedUpdatedAt >= 0))
        && (payload.expectedVersion === undefined || (typeof payload.expectedVersion === 'number' && Number.isSafeInteger(payload.expectedVersion) && payload.expectedVersion >= 1))
        && (payload.applyFields === undefined
          ? !(isConfirm && payload.confirmMode !== 'mark_edition_only')
          : (Array.isArray(payload.applyFields) && payload.applyFields.length >= 1 && payload.applyFields.length <= 8 && payload.applyFields.every((f) => ['title', 'artist', 'album', 'year', 'editionLabel'].includes(String(f)))));
    }
    case 'libraryGovernance.recognizeIngestDraft': {
      const cueTextsOk = payload.cueTexts === undefined
        || (Array.isArray(payload.cueTexts)
          && payload.cueTexts.length <= 32
          && payload.cueTexts.every((c) => typeof c === 'string' && c.length <= 1024 * 1024)
          && payload.cueTexts.reduce((sum, c) => sum + c.length, 0) <= 2 * 1024 * 1024);
      return isOptionalString(payload.albumDirPath, 4096)
        && cueTextsOk
        && Array.isArray(payload.tracks)
        && payload.tracks.length >= 1
        && payload.tracks.length <= 500
        && payload.tracks.every((t) => isPlainRecord(t) && isNonEmptyString(t.trackId, 256) && typeof t.relativePath === 'string' && typeof t.title === 'string' && typeof t.artist === 'string' && typeof t.album === 'string');
    }
    case 'libraryGovernance.listSacdMasters':
      return (payload.status === undefined || ['all', 'master_only', 'linked_dsf'].includes(String(payload.status)))
        && isOptionalString(payload.query, 200)
        && isOptionalNonNegInt(payload.offset)
        && (payload.limit === undefined || (typeof payload.limit === 'number' && Number.isSafeInteger(payload.limit) && payload.limit >= 1 && payload.limit <= 200));
    case 'libraryGovernance.setSacdExtractPath':
      return typeof payload.binaryPath === 'string' && payload.binaryPath.length <= 4096;
    case 'libraryGovernance.startSacdExtract':
      return payload.assetIds === undefined || (Array.isArray(payload.assetIds) && payload.assetIds.length <= 200 && payload.assetIds.every(id => isNonEmptyString(id, 256)));
  }
}

export function isLibraryGovernanceCommandResult(command: LibraryGovernanceCommand, value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  switch (command) {
    case 'libraryGovernance.manualAction':
      return typeof value.enabled === 'boolean'
        && (value.item === undefined || (isPlainRecord(value.item) && isNonEmptyString(value.item.trackId,512) && typeof value.item.relativePath==='string'))
        && [value.groups,value.reviews,value.hidden].every(list=>list===undefined || (Array.isArray(list) && list.every(pair=>Array.isArray(pair) && pair.length===2 && pair.every(s=>typeof s==='string'))));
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
    case 'libraryGovernance.updateTrackMetadata':
    case 'libraryGovernance.applyFolderAlign':
      return isNonEmptyString(value.batchId, 160) && typeof value.affectedCount === 'number';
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
    case 'libraryGovernance.listLocalCoverCandidates':
      return Array.isArray(value.candidates);
    case 'libraryGovernance.applyAlbumCover':
    case 'libraryGovernance.applyLocalAlbumCover':
      return typeof value.applied === 'boolean' && typeof value.filePath === 'string';
    case 'libraryGovernance.startArtworkBatch':
    case 'libraryGovernance.stopArtworkBatch':
    case 'libraryGovernance.getArtworkBatchStatus':
      return typeof value.state === 'string' && typeof value.totalAlbums === 'number';
    case 'libraryGovernance.setTrackRole':
      return isNonEmptyString(value.trackId, 256) && isLibraryGovernanceTrackRole(value.role);
    case 'libraryGovernance.resolvePath':
      return isNonEmptyString(value.fullPath, 4096) && typeof value.exists === 'boolean';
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
    case 'libraryGovernance.buildSilenceOnlyVirtualCue':
      return isNonEmptyString(value.trackId, 256) && Array.isArray(value.tracks);
    case 'libraryGovernance.applyVirtualCueSplit':
      return isNonEmptyString(value.trackId, 256) && Array.isArray(value.createdFiles);
    case 'libraryGovernance.previewFolderAlign':
      return typeof value.matchedCount === 'number' && Array.isArray(value.items);
    case 'libraryGovernance.listMultiEditionGroups':
      return typeof value.total === 'number' && Array.isArray(value.items);
    case 'libraryGovernance.setPrimaryEdition':
      return isNonEmptyString(value.groupKey, 300);
    case 'libraryGovernance.searchTrackLyrics':
      return Array.isArray(value.candidates);
    case 'libraryGovernance.applyTrackLyrics':
      return typeof value.written === 'boolean' && typeof value.lrcFilePath === 'string';
    case 'libraryGovernance.startLyricsBatch':
    case 'libraryGovernance.stopLyricsBatch':
    case 'libraryGovernance.getLyricsBatchStatus':
      return typeof value.state === 'string' && typeof value.totalTracks === 'number';
    case 'libraryGovernance.exportSnapshot':
    case 'libraryGovernance.importSnapshot':
      return isNonEmptyString(value.filePath, 4096) && typeof value.overlaysCount === 'number';
    case 'libraryGovernance.getGenreFacets':
      return Array.isArray(value.languages) && Array.isArray(value.genres);
    case 'libraryGovernance.listTracksByFacet':
      return typeof value.total === 'number' && Array.isArray(value.items);
    case 'libraryGovernance.batchSetGenreLanguage':
      return isNonEmptyString(value.batchId, 160) && typeof value.affectedCount === 'number';
    case 'libraryGovernance.startOnlineGenreEnrich':
    case 'libraryGovernance.stopOnlineGenreEnrich':
    case 'libraryGovernance.getOnlineGenreEnrichStatus':
      return typeof value.state === 'string' && typeof value.totalAlbums === 'number';
    case 'libraryGovernance.listSacdMasters':
      return typeof value.total === 'number' && Array.isArray(value.items);
    case 'libraryGovernance.scanSacdMasters':
      return typeof value.scannedCount === 'number' && typeof value.sacdMastersFound === 'number';
    case 'libraryGovernance.setSacdExtractPath':
      return typeof value.available === 'boolean';
    case 'libraryGovernance.startSacdExtract':
    case 'libraryGovernance.stopSacdExtract':
    case 'libraryGovernance.getSacdExtractStatus':
      return typeof value.state === 'string' && typeof value.totalMasters === 'number';
    case 'libraryGovernance.getRecognitionConfig':
    case 'libraryGovernance.setRecognitionConfig':
      return typeof value.discogsConfigured === 'boolean' && typeof value.acoustIdConfigured === 'boolean' && isPlainRecord(value.stateCounts);
    case 'libraryGovernance.listReleaseRecognitions':
      return typeof value.total === 'number' && Array.isArray(value.items) && isPlainRecord(value.counts);
    case 'libraryGovernance.startReleaseRecognition':
    case 'libraryGovernance.stopReleaseRecognition':
    case 'libraryGovernance.getReleaseRecognitionStatus':
      return typeof value.state === 'string' && typeof value.totalReleases === 'number';
    case 'libraryGovernance.resolveReleaseConflict':
      return isNonEmptyString(value.releaseUnitKey, 300) && typeof value.state === 'string' && typeof value.affectedCount === 'number';
    case 'libraryGovernance.recognizeIngestDraft':
      return typeof value.state === 'string' && typeof value.method === 'string' && Array.isArray(value.candidates) && isPlainRecord(value.hardEvidenceSummary);
  }
}
