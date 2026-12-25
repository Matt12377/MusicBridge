import { withLocalAlbumPreparedTrace } from './local-album-client.js'
import { isLocalAlbumQuery, isLocalAlbumPage, isLocalAlbumVersionedQuery, isLocalAlbumVersionedPage, isLocalAlbumTrackQuery, isLocalAlbumTrackPage, isLocalAlbumArtworkRequest, isLocalAlbumArtworkReply } from '@music-bridge/contracts'
import type { LocalAlbumLibraryPublicApi, LocalWorkbenchPublicApi } from '@music-bridge/contracts'
import type { LocalWorkbenchLyricsPublicApi } from './local-workbench-client.js'
import type {LocalLibraryPublicApi,LocalArtworkPublicApi,LocalOrganizerPublicApi,LocalLegacyLinksPublicApi,LocalSourceWritesPublicApi,LocalRelocationPlanPublicApi} from '@music-bridge/contracts'
import { createLocalRelocationClient, type LocalRelocationTransport } from './local-relocation-client.js'
import { createLocalLegacyLinksClient, type LocalLegacyLinksTransport } from './local-legacy-links-client.js'
import { createLocalSourceWritesClient, type LocalSourceWritesTransport } from './local-source-writes-client.js'
import type { LibraryReadPublicApi, CollectionReadonlyPublicApi } from '@music-bridge/contracts'
import type { VolumeRequest, VolumeSnapshot } from '@music-bridge/contracts'
import type { RecordingPrintsPublicApi } from '@music-bridge/contracts'
import type { RecordingWorkspacePublicApi } from '@music-bridge/contracts'
import type { RecordingReplicaPublicApi } from '@music-bridge/contracts'
import type { RecordingDeviceSelectionPublicApi } from '@music-bridge/contracts'
import type { RecordingRecordsPublicApi } from '@music-bridge/contracts'
import type { RecordingAttemptsPublicApi } from '@music-bridge/contracts'
import type { RecordingPlansPublicApi } from '@music-bridge/contracts'
import type { RecordingOutputPublicApi } from '@music-bridge/contracts'
import type { CollectionProgressPublicApi } from '@music-bridge/contracts'
import type { SpreadsheetImportPublicApi } from '@music-bridge/contracts'
import type { ReferenceCatalogPublicApi } from '@music-bridge/contracts'
import type { CassetteBookPublicApi, CassetteCatalogApi } from '../shared/cassette-catalog.js'
import type { CommandOutboxPublicApi } from '@music-bridge/contracts'
import type { RecordingProfilesPublicApi, RecordingExecutionPublicApi, RecordingArchivePublicApi, RecordingBackupsPublicApi } from '@music-bridge/contracts'
import type { PreparedPublicApi } from '@music-bridge/contracts'
import type { PreparationPublicApi } from '@music-bridge/contracts'
import type { PreparationZipPublicApi } from '@music-bridge/contracts'
import type { MasterVersionsPublicApi } from '@music-bridge/contracts'
import type { MediaPlanningPublicApi } from '@music-bridge/contracts'
import type { RecordingSourcesPublicApi } from '@music-bridge/contracts'
import type { SourceCandidatesPublicApi } from '@music-bridge/contracts'
import type { MasterDraftsPublicApi } from '@music-bridge/contracts'
import type { PhysicalLinksPublicApi } from '@music-bridge/contracts'
import type { PhysicalMusicPublicApi } from '@music-bridge/contracts'
import type {
  AlbumDetail,
  CollectionPublicApi,
  AlbumSummary,
  ArtistDetail,
  ArtistSummary,
  Page,
  PageRequest,
  PlaylistDetail,
  PlaylistSummary,
  LyricsSnapshot,
  RoonDisplaySettings,
  LocalLyricsMatchSnapshot,
  PlaybackQueueRequestItem,
  PlaybackQualityPreference,
  PlaybackSnapshot,
  PlaybackStreamSnapshot,
  PublicAuthState,
  PublicAccountState,
  PublicBridgeState,
  PublicRoonZone,
  RoonImageOptions,
  RoonImageResult,
  RoonLibraryPage,
  RemoteCoreTunnelState,
  DailyRecommendationsSnapshot,
  FavoriteEntityDescriptor,
  FavoriteKind,
  FavoritePage,
  FavoriteRecord,
  TrackSummary,
  PublicTrackMatchResult,
  PublicAggregatedSearchResult,
  TypedIpcEvent,
  MousaDaily35CommandPayloads,
  MousaDaily35CommandResults,
  MousaDaily35Issue,
  MousaFeedbackResult,
  MousaHeartPlaylistPage,
  MousaHeartToggleRequest,
  MousaHeartToggleResult,
  MousaLocalArtworkBatchResult,
  MousaLocalChannelPlaylist,
  MousaLocalChannelPreviewsResult,
  MousaRecentLocalAlbumsResult,
  MousaTasteProfileSummary,
  LibraryGovernanceCommandPayloads,
  LibraryGovernanceCommandResults,
} from '@music-bridge/contracts'

export interface LibraryGovernancePublicApi {
  getHealth: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.getHealth']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.getHealth']>
  manualAction: (request: LibraryGovernanceCommandPayloads['libraryGovernance.manualAction']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.manualAction']>
  listIssues: (request: LibraryGovernanceCommandPayloads['libraryGovernance.listIssues']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.listIssues']>
  previewFix: (request: LibraryGovernanceCommandPayloads['libraryGovernance.previewFix']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.previewFix']>
  applyFix: (request: LibraryGovernanceCommandPayloads['libraryGovernance.applyFix']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.applyFix']>
  undoBatch: (request: LibraryGovernanceCommandPayloads['libraryGovernance.undoBatch']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.undoBatch']>
  listBatches: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.listBatches']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.listBatches']>
  startDurationScan: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.startDurationScan']>
  stopDurationScan: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.stopDurationScan']>
  getDurationScanStatus: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getDurationScanStatus']>
  listArtistAliases: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.listArtistAliases']>
  upsertArtistAlias: (request: LibraryGovernanceCommandPayloads['libraryGovernance.upsertArtistAlias']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.upsertArtistAlias']>
  deleteArtistAlias: (request: LibraryGovernanceCommandPayloads['libraryGovernance.deleteArtistAlias']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.deleteArtistAlias']>
  searchAlbumCovers: (request: LibraryGovernanceCommandPayloads['libraryGovernance.searchAlbumCovers']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.searchAlbumCovers']>
  applyAlbumCover: (request: LibraryGovernanceCommandPayloads['libraryGovernance.applyAlbumCover']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.applyAlbumCover']>
  setTrackRole: (request: LibraryGovernanceCommandPayloads['libraryGovernance.setTrackRole']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.setTrackRole']>
  previewCueSplit: (request: LibraryGovernanceCommandPayloads['libraryGovernance.previewCueSplit']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.previewCueSplit']>
  splitWholeDisc: (request: LibraryGovernanceCommandPayloads['libraryGovernance.splitWholeDisc']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.splitWholeDisc']>
  startCueSplitBatch: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.startCueSplitBatch']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.startCueSplitBatch']>
  stopCueSplitBatch: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.stopCueSplitBatch']>
  getCueSplitBatchStatus: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getCueSplitBatchStatus']>
  searchOnlineAlbums: (request: LibraryGovernanceCommandPayloads['libraryGovernance.searchOnlineAlbums']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.searchOnlineAlbums']>
  buildVirtualCue: (request: LibraryGovernanceCommandPayloads['libraryGovernance.buildVirtualCue']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.buildVirtualCue']>
  applyVirtualCueSplit: (request: LibraryGovernanceCommandPayloads['libraryGovernance.applyVirtualCueSplit']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.applyVirtualCueSplit']>
  previewFolderAlign: (request: LibraryGovernanceCommandPayloads['libraryGovernance.previewFolderAlign']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.previewFolderAlign']>
  applyFolderAlign: (request: LibraryGovernanceCommandPayloads['libraryGovernance.applyFolderAlign']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.applyFolderAlign']>
  listLocalCoverCandidates: (request: LibraryGovernanceCommandPayloads['libraryGovernance.listLocalCoverCandidates']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.listLocalCoverCandidates']>
  applyLocalAlbumCover: (request: LibraryGovernanceCommandPayloads['libraryGovernance.applyLocalAlbumCover']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.applyLocalAlbumCover']>
  startArtworkBatch: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.startArtworkBatch']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.startArtworkBatch']>
  stopArtworkBatch: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.stopArtworkBatch']>
  getArtworkBatchStatus: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getArtworkBatchStatus']>
  updateTrackMetadata: (request: LibraryGovernanceCommandPayloads['libraryGovernance.updateTrackMetadata']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.updateTrackMetadata']>
  revealInFinder: (request: LibraryGovernanceCommandPayloads['libraryGovernance.resolvePath']) => Promise<{ revealed: boolean; fullPath: string }>
  buildSilenceOnlyVirtualCue: (request: LibraryGovernanceCommandPayloads['libraryGovernance.buildSilenceOnlyVirtualCue']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.buildSilenceOnlyVirtualCue']>
  listMultiEditionGroups: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.listMultiEditionGroups']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.listMultiEditionGroups']>
  setPrimaryEdition: (request: LibraryGovernanceCommandPayloads['libraryGovernance.setPrimaryEdition']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.setPrimaryEdition']>
  searchTrackLyrics: (request: LibraryGovernanceCommandPayloads['libraryGovernance.searchTrackLyrics']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.searchTrackLyrics']>
  applyTrackLyrics: (request: LibraryGovernanceCommandPayloads['libraryGovernance.applyTrackLyrics']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.applyTrackLyrics']>
  startLyricsBatch: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.startLyricsBatch']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.startLyricsBatch']>
  stopLyricsBatch: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.stopLyricsBatch']>
  getLyricsBatchStatus: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getLyricsBatchStatus']>
  exportSnapshot: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.exportSnapshot']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.exportSnapshot']>
  importSnapshot: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.importSnapshot']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.importSnapshot']>
  getGenreFacets: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.getGenreFacets']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.getGenreFacets']>
  listTracksByFacet: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.listTracksByFacet']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.listTracksByFacet']>
  batchSetGenreLanguage: (request: LibraryGovernanceCommandPayloads['libraryGovernance.batchSetGenreLanguage']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.batchSetGenreLanguage']>
  startOnlineGenreEnrich: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.startOnlineGenreEnrich']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.startOnlineGenreEnrich']>
  stopOnlineGenreEnrich: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.stopOnlineGenreEnrich']>
  getOnlineGenreEnrichStatus: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getOnlineGenreEnrichStatus']>
  scanSacdMasters: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.scanSacdMasters']>
  listSacdMasters: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.listSacdMasters']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.listSacdMasters']>
  setSacdExtractPath: (request: LibraryGovernanceCommandPayloads['libraryGovernance.setSacdExtractPath']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.setSacdExtractPath']>
  pickSacdExtractBinary: () => Promise<{ cancelled: boolean; binaryPath: string; available: boolean; versionText?: string }>
  startSacdExtract: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.startSacdExtract']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.startSacdExtract']>
  stopSacdExtract: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.stopSacdExtract']>
  getSacdExtractStatus: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getSacdExtractStatus']>
  getRecognitionConfig: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getRecognitionConfig']>
  setRecognitionConfig: (request: LibraryGovernanceCommandPayloads['libraryGovernance.setRecognitionConfig']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.setRecognitionConfig']>
  listReleaseRecognitions: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.listReleaseRecognitions']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.listReleaseRecognitions']>
  startReleaseRecognition: (request?: LibraryGovernanceCommandPayloads['libraryGovernance.startReleaseRecognition']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.startReleaseRecognition']>
  stopReleaseRecognition: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.stopReleaseRecognition']>
  getReleaseRecognitionStatus: () => Promise<LibraryGovernanceCommandResults['libraryGovernance.getReleaseRecognitionStatus']>
  resolveReleaseConflict: (request: LibraryGovernanceCommandPayloads['libraryGovernance.resolveReleaseConflict']) => Promise<LibraryGovernanceCommandResults['libraryGovernance.resolveReleaseConflict']>
}

export interface MousaDaily35PublicApi {
  listHearts: (request?: MousaDaily35CommandPayloads['mousaDaily35.heartsList']) => Promise<MousaHeartPlaylistPage>
  toggleHeart: (request: MousaHeartToggleRequest) => Promise<MousaHeartToggleResult>
  syncHearts: (request?: { force?: boolean }) => Promise<{ synced: number; totalActive: number }>
  getIssue: (request?: MousaDaily35CommandPayloads['mousaDaily35.getIssue']) => Promise<MousaDaily35Issue>
  submitFeedback: (request: MousaDaily35CommandPayloads['mousaDaily35.submitFeedback']) => Promise<MousaFeedbackResult>
  getProfileSummary: () => Promise<MousaTasteProfileSummary>
  getLocalChannel: (request: MousaDaily35CommandPayloads['mousaDaily35.getLocalChannel']) => Promise<MousaLocalChannelPlaylist>
  getLocalChannelPreviews: (request?: MousaDaily35CommandPayloads['mousaDaily35.getLocalChannelPreviews']) => Promise<MousaLocalChannelPreviewsResult>
  getLocalArtworkBatch: (request: MousaDaily35CommandPayloads['mousaDaily35.getLocalArtworkBatch']) => Promise<MousaLocalArtworkBatchResult>
  getRecentLocalAlbums?: (request?: MousaDaily35CommandPayloads['mousaDaily35.getRecentLocalAlbums']) => Promise<MousaRecentLocalAlbumsResult>
  heartbeatStart?: (request?: MousaDaily35CommandPayloads['mousaDaily35.heartbeatStart']) => Promise<MousaDaily35CommandResults['mousaDaily35.heartbeatStart']>
  heartbeatNext?: (request: MousaDaily35CommandPayloads['mousaDaily35.heartbeatNext']) => Promise<MousaDaily35CommandResults['mousaDaily35.heartbeatNext']>
  heartbeatFeedback?: (request: MousaDaily35CommandPayloads['mousaDaily35.heartbeatFeedback']) => Promise<MousaDaily35CommandResults['mousaDaily35.heartbeatFeedback']>
}

export type AppCommand = 'show-queue'

export interface AppInfo {
  version: string
  buildMode: 'development' | 'production'
  platform: string
}

export interface LoginItemSettings {
  openAtLogin: boolean
  supported: boolean
}

export const DEFAULT_REMOTE_CORE_STATE: RemoteCoreTunnelState = {
  mode: 'local-core',
  status: 'idle',
  localStreamPort: 38502,
  remoteHealth: 'unavailable',
  autoReconnect: false,
}

export interface MusicBridgePublicApi extends LocalAlbumLibraryPublicApi, LocalWorkbenchPublicApi, LocalWorkbenchLyricsPublicApi, LocalRelocationPlanPublicApi, LocalSourceWritesPublicApi, LocalLegacyLinksPublicApi, LocalOrganizerPublicApi, LocalArtworkPublicApi, LocalLibraryPublicApi, Partial<LibraryReadPublicApi>, CollectionReadonlyPublicApi, RecordingWorkspacePublicApi, RecordingPrintsPublicApi, RecordingReplicaPublicApi, RecordingDeviceSelectionPublicApi, RecordingRecordsPublicApi, RecordingAttemptsPublicApi, RecordingOutputPublicApi, RecordingPlansPublicApi, CollectionProgressPublicApi, SpreadsheetImportPublicApi, ReferenceCatalogPublicApi, CommandOutboxPublicApi, RecordingBackupsPublicApi, RecordingArchivePublicApi, RecordingProfilesPublicApi, RecordingExecutionPublicApi, PreparedPublicApi, PreparationPublicApi, PreparationZipPublicApi, MasterVersionsPublicApi, MediaPlanningPublicApi, RecordingSourcesPublicApi, SourceCandidatesPublicApi, CollectionPublicApi, PhysicalMusicPublicApi, PhysicalLinksPublicApi, MasterDraftsPublicApi {
  performanceDiagnostics?: import('../shared/performance-transport.js').PerformanceInteractionDiagnostics
  pickCassetteArchive: CassetteCatalogApi['pickCassetteArchive']
  controlCassettePreview: CassetteCatalogApi['controlCassettePreview']
  importCassetteArchive: CassetteCatalogApi['importCassetteArchive']
  getCassetteReferenceDetail: CassetteCatalogApi['getCassetteReferenceDetail']
  getVolume: () => Promise<VolumeSnapshot>
  setVolume: (request: VolumeRequest) => Promise<VolumeSnapshot>
  setAppearanceTheme: (theme: 'light' | 'dark') => Promise<void>
  getLoginItemSettings: () => Promise<LoginItemSettings>
  setLoginItemSettings: (openAtLogin: boolean) => Promise<LoginItemSettings>
  getAppInfo: () => Promise<AppInfo>
  getCoreHealth: () => Promise<PublicBridgeState>
  getCoreState: () => Promise<PublicBridgeState>
  pingCore: () => Promise<{ pong: true }>
  exportDiagnostics: () => Promise<{ exported: boolean }>
  getAuthState: () => Promise<PublicAuthState>
  beginQrLogin: () => Promise<PublicAuthState>
  pollQrLogin: (challengeId: string) => Promise<PublicAuthState>
  cancelQrLogin: (challengeId: string) => Promise<PublicAuthState>
  logout: () => Promise<PublicAuthState>
  getAccountState: () => Promise<PublicAccountState>
  refreshAccountProfile: () => Promise<PublicAccountState>
  searchTracks: (query: string, page: PageRequest) => Promise<Page<TrackSummary>>
  searchArtists: (query: string, page: PageRequest) => Promise<Page<ArtistSummary>>
  searchAlbums: (query: string, page: PageRequest) => Promise<Page<AlbumSummary>>
  getArtist: (artistId: string, page: PageRequest) => Promise<ArtistDetail>
  getAlbum: (albumId: string, page: PageRequest) => Promise<AlbumDetail>
  getLikedTracks: (page: PageRequest) => Promise<Page<TrackSummary>>
  getTrackLikeStatus: (trackId: string) => Promise<{ liked: boolean }>
  setTrackLiked: (trackId: string, liked: boolean) => Promise<{ liked: boolean }>
  matchLibraryTrack: (track: TrackSummary) => Promise<PublicTrackMatchResult>
  aggregateSearch: (query: string, page: PageRequest) => Promise<PublicAggregatedSearchResult>
  seek: (positionMs: number) => Promise<{ positionMs: number }>
  getUserPlaylists: () => Promise<readonly PlaylistSummary[]>
  getPlaylist: (playlistId: string, page: PageRequest) => Promise<PlaylistDetail>
  getDailyRecommendations: () => Promise<DailyRecommendationsSnapshot>
  listFavorites: (kind: FavoriteKind | undefined, page: PageRequest) => Promise<FavoritePage>
  checkFavorite: (descriptor: FavoriteEntityDescriptor) => Promise<{ favorite: boolean }>
  setFavorite: (descriptor: FavoriteEntityDescriptor, favorite: boolean) => Promise<{ favorite: boolean; item?: FavoriteRecord }>
  listZones: () => Promise<{ zones: readonly PublicRoonZone[] }>
  selectZone: (zoneId: string) => Promise<PublicBridgeState>
  listRoonAlbums: (page: PageRequest) => Promise<RoonLibraryPage>
  listRoonArtists: (page: PageRequest) => Promise<RoonLibraryPage>
  listRoonGenres: (page: PageRequest) => Promise<RoonLibraryPage>
  listRoonPlaylists: (page: PageRequest) => Promise<RoonLibraryPage>
  getRoonAlbumTracks: (reference: string, page: PageRequest) => Promise<RoonLibraryPage>
  getRoonArtistAlbums: (reference: string, page: PageRequest) => Promise<RoonLibraryPage>
  getRoonGenreItems: (reference: string, page: PageRequest) => Promise<RoonLibraryPage>
  getRoonPlaylistTracks: (reference: string, page: PageRequest) => Promise<RoonLibraryPage>
  searchRoonLibrary: (query: string, page: PageRequest, kind?: 'track' | 'album' | 'artist') => Promise<RoonLibraryPage>
  getRoonImage: (reference: string, options?: RoonImageOptions) => Promise<RoonImageResult>
  playRoonTrack: (reference: string, zoneId: string, queueReferences?: readonly string[], contextHandle?: string) => Promise<{ started: true }>
  queueRoonTrack: (reference: string, zoneId: string) => Promise<{ queued: true }>
  stopRoonTransport: () => Promise<{ stopped: true }>
  getLyrics: (trackId: string) => Promise<LyricsSnapshot>
  getRoonDisplaySettings: () => Promise<RoonDisplaySettings>
  configureRoonDisplay: (url: string) => Promise<RoonDisplaySettings>
  getLocalLyricsMatch: () => Promise<LocalLyricsMatchSnapshot>
  selectLocalLyricsMatch: (matchSessionId: string, candidateId: string) => Promise<LocalLyricsMatchSnapshot>
  revokeLocalLyricsMatch: () => Promise<LocalLyricsMatchSnapshot>
  getPlaybackState: () => Promise<PlaybackSnapshot>
  getPlaybackStreamSnapshot: () => Promise<PlaybackStreamSnapshot | null>
  play: (
    trackId: string,
    quality: PlaybackQualityPreference,
    rendererClickAtMs?: number,
  ) => Promise<PlaybackSnapshot>
  pause: (target?: import('@music-bridge/contracts').RecordingPlaybackTarget) => Promise<PlaybackSnapshot>
  resume: () => Promise<PlaybackSnapshot>
  stop: () => Promise<PlaybackSnapshot>
  recoverLocalPlaybackUnconfirmed: () => Promise<PlaybackSnapshot>
  next: () => Promise<PlaybackSnapshot>
  previous: () => Promise<PlaybackSnapshot>
  setPlaybackMode: (request: import('@music-bridge/contracts').PlaybackModeRequest) => Promise<PlaybackSnapshot>
  personalContent: (request: import('../main/desktop-personal-content.js').DesktopPersonalContentRequest) => Promise<import('../main/desktop-personal-content.js').DesktopPersonalContentResult>
  editPlaybackQueue: import('@music-bridge/contracts').MBQueuePublicApi['editPlaybackQueue']
  playQueueEntry: import('@music-bridge/contracts').MBQueuePublicApi['playQueueEntry']
  queueLocalEdition: import('@music-bridge/contracts').MBQueuePublicApi['queueLocalEdition']
  playQueueIndex: (index: number) => Promise<PlaybackSnapshot>
  replaceQueue: (items: readonly PlaybackQueueRequestItem[], index: number) => Promise<PlaybackSnapshot>
  appendQueue: (items: readonly PlaybackQueueRequestItem[]) => Promise<PlaybackSnapshot>
  insertNext: (items: readonly PlaybackQueueRequestItem[]) => Promise<PlaybackSnapshot>
  onCoreEvent: (listener: (event: TypedIpcEvent) => void) => () => void
  onAppCommand: (listener: (command: AppCommand) => void) => () => void
  getRemoteCoreState: () => Promise<RemoteCoreTunnelState>
  startRemoteCore: (sshTarget: string) => Promise<RemoteCoreTunnelState>
  stopRemoteCore: () => Promise<RemoteCoreTunnelState>
  reconnectRemoteCore: () => Promise<RemoteCoreTunnelState>
  onRemoteCoreEvent: (listener: (state: RemoteCoreTunnelState) => void) => () => void
  mousaDaily35?: MousaDaily35PublicApi
  cassetteBook?: CassetteBookPublicApi
  libraryGovernance?: LibraryGovernancePublicApi
}

/** 可选的只读能力；旧客户端仍只暴露下面的固定具名入口。 */
export const PUBLIC_LIBRARY_READ_API_KEYS = ['readLibrary', 'cancelLibraryRead'] as const
export const PUBLIC_API_KEYS = [
  'queryLocalAlbums', 'queryLocalAlbumsVersioned', 'getLocalAlbumTracks', 'getLocalAlbumArtwork', 'requestLocalWorkbenchRead', 'cancelLocalWorkbenchRead', 'localWorkbenchCapabilities', 'readLocalWorkbenchAlbums', 'findLocalWorkbenchArtwork', 'searchLocalWorkbenchArtwork', 'chooseLocalWorkbenchArtwork', 'importLocalWorkbenchArtwork', 'previewLocalWorkbenchArtwork', 'suggestLocalWorkbenchNames', 'previewLocalWorkbenchNames', 'chooseLocalWorkbenchCueTarget', 'previewLocalWorkbenchCue', 'applyLocalWorkbenchPlan', 'readLocalWorkbenchReceipt', 'cancelLocalWorkbenchPlan', 'openLocalWorkbenchExisting', 'localLibraryManagement', 'localNameSettings', 'localLibraryLyrics',
  'previewLocalOrganizer', 'getLocalOrganizerPlan', 'listLocalOrganizerHistory', 'confirmLocalOrganizer', 'undoLocalOrganizer', 'cancelLocalOrganizer',
  'getLocalArtworkContext', 'findLocalArtworkCandidates', 'searchLocalArtworkCandidates', 'chooseLocalArtworkFile', 'importLocalArtworkBytes', 'applyLocalArtworkSelection', 'createLocalArtworkEdition', 'cancelLocalArtworkLookup',
  'listLocalLibraryRoots',
  'chooseLocalLibraryRoot',
  'chooseLocalRelocationCandidates',
  'confirmLocalRelocation',
  'relinkLocalLibraryRoot',
  'queryLocalLibraryTracks',
  'getLocalLibraryTrackDetail',
  'getLocalLibraryPlaybackTarget',
  'overrideLocalLibraryMetadata',
  'localLibraryScan',
  'listLocalLibraryTracks',
  'getLocalLibraryAsset',
  'getLocalLibraryMetadata',

  'setAppearanceTheme',
  'getLoginItemSettings',
  'setLoginItemSettings',
  'getCollectionReadonlySettings',
  'setCollectionReadonlyEnabled',
  'refreshCollection',
  'getRoonDisplaySettings',
  'configureRoonDisplay',
  'getVolume',
  'setVolume',
  'getMasterArtwork',
  'pickMasterArtwork',
  'pickRecordingPrintImage',
  'saveMasterArtwork',
  'listRecordingPrints',
  'requestRecordingPrint',
  'retryRecordingPrint',
  'getRecordingPrint',
  'exportRecordingPrint',

  'getRecordingReplicaStatus',
  'inspectRecordingReplica',
  'cancelRecordingReplicaRead',
  'startRecordingReplica',
  'getRecordingReplicaRun',
  'stopRecordingReplica',
  'controlRecordingReplica',
  'listRecordingDeviceCandidates',
  'selectRecordingDevice',
  'listRecordingRecords',
  'getRecordingRecord',
  'getRecordingRecordVisual',
  'getPhysicalRecordingHistory',
  'previewPhysicalRecordingDisposition',
  'applyPhysicalRecordingDisposition',
  'listRecordingAttempts',
  'getRecordingAttempt',
  'beginRecordingAttempt',
  'confirmRecordingAttempt',
  'beginRecordingAttemptSide',
  'stopRecordingAttempt',
  'getRecordingOutputStatus',
  'checkRecordingOutput',
  'cancelRecordingOutputCheck',
  'listRecordingPlans',
  'getRecordingPlanVersion',
  'previewRecordingPlan',
  'freezeRecordingPlan',
  'preflightRecordingPlan',
  'cancelRecordingPlanRead',
  'getRecordingWorkspaceContext',
  'putRecordingWorkspaceContext',
  'getCommandOutbox',
  'retryCommandOutbox',
  'dismissCommandOutbox',
  'acknowledgeCommandOutbox',
  'activateRestoredDataset',
  'getBackupOverview',
  'chooseBackupRoot',
  'startBackupJob',
  'cancelBackupJob',
  'revokeBackupRoot',
  'listArchiveRoots',
  'chooseArchiveRoot',
  'initializeArchiveRoot',
  'revokeArchiveRoot',
  'previewArchive',
  'startArchive',
  'listArchives',
  'getArchiveOperation',
  'cancelArchive',
  'resumeArchive',
  'verifyArchive',
  'cancelArchiveRead',
  'listRecordingProfiles',
  'getRecordingProfileHistory',
  'getRecordingProfileVersion',
  'saveRecordingProfile',
  'getRecordingSession',
  'saveRecordingSession',
  'listExecutionAssets',
  'previewExecutionAsset',
  'startExecutionAsset',
  'getExecutionJob',
  'cancelExecutionJob',
  'cancelExecutionRead',
  'verifyExecutionAsset',
  'chooseSpreadsheetWorkbook',
  'listSpreadsheetSources',
  'getSpreadsheetSource',
  'getSpreadsheetSourceRows',
  'previewSpreadsheetImport',
  'applySpreadsheetImport',
  'getSpreadsheetImportRevision',
  'listSpreadsheetImportHistory',
  'previewSpreadsheetAdjustment',
  'adjustSpreadsheetInventory',
  'listSpreadsheetAdjustments',
  'pickCassetteArchive',
  'controlCassettePreview',
  'importCassetteArchive',
  'getCassetteReferenceDetail',
  'registerReferenceSource',
  'previewReferenceSourceZip',
  'registerReferenceSourceZip',
  'listReferenceSourceZipReceipts',
  'listReferenceSources',
  'getReferenceSource',
  'previewCatalogRevision',
  'publishCatalogRevision',
  'getCatalogRevision',
  'setCatalogMatch',
  'getCatalogSnapshot',
  'getCatalogHistory',
  'listWantEntries',
  'saveWantEntry',
  'cancelWantEntry',
  'getWantEntryHistory',
  'getCollectionProgress',
  'captureCollectionProgress',
  'listCollectionProgressSnapshots',
  'getCollectionProgressSnapshot',
  'getCollectionModelLengths',
  'listPrepared',
  'listPreparedSelections',
  'choosePreparedRender',
  'revokePreparedSelection',
    'revokePreparedSelections',
  'previewPreparedImport',
  'startPreparedImport',
  'getPreparedImportJob',
  'cancelPreparedImport',
  'reviewPrepared',
  'freezePrepared',
  'listPreparationDestinations',
  'choosePreparationDestination',
  'revokePreparationDestination',
  'listPreparations',
  'previewPreparation',
  'startPreparation',
  'getPreparationJob',
  'cancelPreparationJob',
  'openPreparationWorkspace',
  'choosePreparationZipTarget',
  'previewPreparationZip',
  'startPreparationZip',
  'listPreparationZips',
  'getPreparationZipJob',
  'getPreparationZipReceipt',
  'cancelPreparationZipJob',

  'listMasterVersions',
  'previewMasterVersions',
  'freezeMasterVersions',
  'getMasterVersionJob',
  'cancelMasterVersionJob',
  'listMediaPlans',
  'getMediaPlan',
  'previewMediaPlan',
  'balanceMediaPlan',
  'saveMediaPlan',
  'reserveMediaPlan',
  'releaseMediaPlan',
  'listRecordingSourceRoots',
  'chooseRecordingSourceRoot',
  'revokeRecordingSourceRoot',
  'chooseRecordingSource',
  'getDraftSources',
  'getRecordingSourceJob',
  'cancelRecordingSourceJob',
  'recheckRecordingSource',
  'confirmRecordingSource',
  'startRecordingSourceCandidateScan',
  'getRecordingSourceCandidateScan',
  'cancelRecordingSourceCandidateScan',
  'selectRecordingSourceCandidate',
  'listMasterDrafts',
  'getMasterDraft',
  'appendMasterDraft',
  'updateMasterDraft',
  'getMasterDraftTrackRuntime',

  'searchPhysicalRoonAlbums',
  'listDigitalAlbums',
  'getDigitalAlbum',
  'getPhysicalLinks',
  'getPhysicalLinkHistory',
  'getDigitalRuntime',
  'confirmPhysicalLink',
  'relocateDigitalAlbum',
  'registerDigitalAlbum',
  'removePhysicalLink',
  'confirmPhysicalAbsence',
  'getCollectionMatrix',
  'listPhysicalMusic',
  'getPhysicalMusic',
  'getCommercialCopies',
  'savePhysicalRelease',
  'materializeCommercialCopy',
  'saveCommercialCopyDetails',
  'assignCommercialCopyPhoto',
  'saveLegacyRecording',
  'addPhysicalMusicPhoto',
  'getPhysicalMusicPhoto',
  'removePhysicalMusicPhoto',
  'pickCollectionPhoto',
  'addCollectionPhoto',
  'getCollectionPhoto',
  'changeCollectionPhoto',
  'listCollection',
  'getCollectionModel',
  'getCollectionCopy',
  'receiveCollectionStock',
  'materializeCollectionCopy',
  'updateCollectionCopy',
  'setCollectionPolicy',
  'getAppInfo',
  'getCoreHealth',
  'getCoreState',
  'pingCore',
  'exportDiagnostics',
  'performanceDiagnostics',
  'getAuthState',
  'beginQrLogin',
  'pollQrLogin',
  'cancelQrLogin',
  'logout',
  'getAccountState',
  'refreshAccountProfile',
  'searchTracks',
  'searchArtists',
  'searchAlbums',
  'getArtist',
  'getAlbum',
  'getLikedTracks',
  'getTrackLikeStatus',
  'setTrackLiked',
  'matchLibraryTrack',
  'aggregateSearch',
  'seek',
  'getUserPlaylists',
  'getPlaylist',
  'getDailyRecommendations',
  'listFavorites',
  'checkFavorite',
  'setFavorite',
  'listZones',
  'selectZone',
  'listRoonAlbums',
  'listRoonArtists',
  'listRoonGenres',
  'listRoonPlaylists',
  'getRoonAlbumTracks',
  'getRoonArtistAlbums',
  'getRoonGenreItems',
  'getRoonPlaylistTracks',
  'searchRoonLibrary',
  'getRoonImage',
  'playRoonTrack',
  'queueRoonTrack',
  'stopRoonTransport',
  'getLyrics',
  'getLocalLyricsMatch',
  'selectLocalLyricsMatch',
  'revokeLocalLyricsMatch',
  'getPlaybackState',
  'getPlaybackStreamSnapshot',
  'play',
  'pause',
  'resume',
  'stop',
  'recoverLocalPlaybackUnconfirmed',
  'next',
  'previous',
  'setPlaybackMode',
  'personalContent',
  'editPlaybackQueue',
  'playQueueEntry',
  'queueLocalEdition',
  'playQueueIndex',
  'replaceQueue',
  'appendQueue',
  'insertNext',
  'onCoreEvent',
  'onAppCommand',
  'getRemoteCoreState',
  'startRemoteCore',
  'stopRemoteCore',
  'reconnectRemoteCore',
  'onRemoteCoreEvent',
  'readLocalLegacyLinks',
  'historyLocalLegacyLinks',
  'previewLocalLegacyLink',
  'confirmLocalLegacyLink',
  'revokeLocalLegacyLink',
  'undoLocalLegacyLink',
  'previewLocalSourceWrites',
  'getLocalSourceWrites',
  'listLocalSourceWritesHistory',
  'confirmLocalSourceWrites',
  'undoLocalSourceWrites',
  'cancelLocalSourceWrites',
  'setLocalSourceWritesPolicy',
  'localRelocationPlan',
] as const

export function createPreloadApi(
  getAppInfo: () => Promise<AppInfo>,
  getCoreHealth: () => Promise<PublicBridgeState>,
  getCoreState: () => Promise<PublicBridgeState>,
  pingCore: () => Promise<{ pong: true }>,
  exportDiagnostics: () => Promise<{ exported: boolean }>,
  getAuthState: () => Promise<PublicAuthState>,
  beginQrLogin: () => Promise<PublicAuthState>,
  pollQrLogin: (challengeId: string) => Promise<PublicAuthState>,
  cancelQrLogin: (challengeId: string) => Promise<PublicAuthState>,
  logout: () => Promise<PublicAuthState>,
  getAccountState: () => Promise<PublicAccountState>,
  refreshAccountProfile: () => Promise<PublicAccountState>,
  searchTracks: (query: string, page: PageRequest) => Promise<Page<TrackSummary>>,
  getLikedTracks: (page: PageRequest) => Promise<Page<TrackSummary>>,
  getUserPlaylists: () => Promise<readonly PlaylistSummary[]>,
  getPlaylist: (playlistId: string, page: PageRequest) => Promise<PlaylistDetail>,
  getDailyRecommendations: () => Promise<DailyRecommendationsSnapshot>,
  listZones: () => Promise<{ zones: readonly PublicRoonZone[] }>,
  selectZone: (zoneId: string) => Promise<PublicBridgeState>,
  getLyrics: (trackId: string) => Promise<LyricsSnapshot>,
  getPlaybackState: () => Promise<PlaybackSnapshot>,
  play: (
    trackId: string,
    quality: PlaybackQualityPreference,
    rendererClickAtMs?: number,
  ) => Promise<PlaybackSnapshot>,
  pause: (target?: import('@music-bridge/contracts').RecordingPlaybackTarget) => Promise<PlaybackSnapshot>,
  resume: () => Promise<PlaybackSnapshot>,
  stop: () => Promise<PlaybackSnapshot>,
  next: () => Promise<PlaybackSnapshot>,
  previous: () => Promise<PlaybackSnapshot>,
  replaceQueue: (items: readonly PlaybackQueueRequestItem[], index: number) => Promise<PlaybackSnapshot>,
  appendQueue: (items: readonly PlaybackQueueRequestItem[]) => Promise<PlaybackSnapshot>,
  insertNext: (items: readonly PlaybackQueueRequestItem[]) => Promise<PlaybackSnapshot>,
  onCoreEvent: (listener: (event: TypedIpcEvent) => void) => () => void,
  onAppCommand: (listener: (command: AppCommand) => void) => () => void,
  getRemoteCoreState: () => Promise<RemoteCoreTunnelState> = async () => DEFAULT_REMOTE_CORE_STATE,
  startRemoteCore: (_sshTarget: string) => Promise<RemoteCoreTunnelState> = async () => DEFAULT_REMOTE_CORE_STATE,
  stopRemoteCore: () => Promise<RemoteCoreTunnelState> = async () => DEFAULT_REMOTE_CORE_STATE,
  reconnectRemoteCore: () => Promise<RemoteCoreTunnelState> = async () => DEFAULT_REMOTE_CORE_STATE,
  onRemoteCoreEvent: (
    _listener: (state: RemoteCoreTunnelState) => void,
  ) => (() => void) = () => () => undefined,
  searchArtists: (_query: string, page: PageRequest) => Promise<Page<ArtistSummary>> = async (_query, page) => ({
    items: [],
    offset: page.offset,
    limit: page.limit,
    total: 0,
    hasMore: false,
  } satisfies Page<ArtistSummary>),
  searchAlbums: (_query: string, page: PageRequest) => Promise<Page<AlbumSummary>> = async (_query, page) => ({
    items: [],
    offset: page.offset,
    limit: page.limit,
    total: 0,
    hasMore: false,
  } satisfies Page<AlbumSummary>),
  getArtist: (_artistId: string, page: PageRequest) => Promise<ArtistDetail> = async (_artistId, page) => ({
    id: '1',
    name: '未知艺人',
    tracks: { items: [], offset: page.offset, limit: page.limit, total: 0, hasMore: false },
  }),
  getAlbum: (_albumId: string, page: PageRequest) => Promise<AlbumDetail> = async (_albumId, page) => ({
    id: '1',
    name: '未知专辑',
    artistName: '未知艺人',
    tracks: { items: [], offset: page.offset, limit: page.limit, total: 0, hasMore: false },
  }),
  listRoonAlbums: (_page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  listRoonArtists: (_page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  listRoonGenres: (_page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  listRoonPlaylists: (_page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  getRoonAlbumTracks: (_reference: string, _page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  getRoonArtistAlbums: (_reference: string, _page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  getRoonGenreItems: (_reference: string, _page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  getRoonPlaylistTracks: (_reference: string, _page: PageRequest) => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  searchRoonLibrary: (_query: string, _page: PageRequest, _kind?: 'track' | 'album' | 'artist') => Promise<RoonLibraryPage> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  getRoonImage: (_reference: string, _options?: RoonImageOptions) => Promise<RoonImageResult> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  playRoonTrack: (_reference: string, _zoneId: string, _queueReferences?: readonly string[], _contextHandle?: string) => Promise<{ started: true }> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  queueRoonTrack: (_reference: string, _zoneId: string) => Promise<{ queued: true }> = async () => {
    throw new Error('Roon Library API is unavailable')
  },
  listFavorites: (_kind: FavoriteKind | undefined, _page: PageRequest) => Promise<FavoritePage> = async () => {
    throw new Error('Local favorites API is unavailable')
  },
  checkFavorite: (_descriptor: FavoriteEntityDescriptor) => Promise<{ favorite: boolean }> = async () => {
    throw new Error('Local favorites API is unavailable')
  },
  setFavorite: (_descriptor: FavoriteEntityDescriptor, _favorite: boolean) => Promise<{ favorite: boolean; item?: FavoriteRecord }> = async () => {
    throw new Error('Local favorites API is unavailable')
  },
  getTrackLikeStatus: (_trackId: string) => Promise<{ liked: boolean }> = async () => {
    throw new Error('NetEase like API is unavailable')
  },
  setTrackLiked: (_trackId: string, _liked: boolean) => Promise<{ liked: boolean }> = async () => {
    throw new Error('NetEase like API is unavailable')
  },
  matchLibraryTrack: (_track: TrackSummary) => Promise<PublicTrackMatchResult> = async () => {
    throw new Error('Roon matching API is unavailable')
  },
  aggregateSearch: (_query: string, _page: PageRequest) => Promise<PublicAggregatedSearchResult> = async () => {
    throw new Error('Aggregated search API is unavailable')
  },
  seek: (_positionMs: number) => Promise<{ positionMs: number }> = async () => {
    throw new Error('Roon Transport seek API is unavailable')
  },
  stopRoonTransport: () => Promise<{ stopped: true }> = async () => {
    throw new Error('Roon Transport stop API is unavailable')
  },
  playQueueIndex: (_index: number) => Promise<PlaybackSnapshot> = async () => {
    throw new Error('Queue index API is unavailable')
  },
  getLocalLyricsMatch: () => Promise<LocalLyricsMatchSnapshot> = async () => ({
    status: 'hidden', candidates: [], canRevoke: false,
  }),
  selectLocalLyricsMatch: (_matchSessionId: string, _candidateId: string) => Promise<LocalLyricsMatchSnapshot> = async () => {
    throw new Error('Local lyrics matching API is unavailable')
  },
  revokeLocalLyricsMatch: () => Promise<LocalLyricsMatchSnapshot> = async () => {
    throw new Error('Local lyrics matching API is unavailable')
  },
  collectionApi?: CollectionPublicApi,
  physicalMusicApi?: PhysicalMusicPublicApi,
  physicalLinksApi?: PhysicalLinksPublicApi,
  masterDraftsApi?: MasterDraftsPublicApi,
  recordingSourcesApi?: RecordingSourcesPublicApi,
  mediaPlanningApi?: MediaPlanningPublicApi,
  masterVersionsApi?: MasterVersionsPublicApi,
  preparationApi?: PreparationPublicApi,
  preparedApi?: PreparedPublicApi,
  recordingProfilesApi?: RecordingProfilesPublicApi,
  recordingExecutionApi?: RecordingExecutionPublicApi,
  recordingArchiveApi?: RecordingArchivePublicApi,
  recordingBackupsApi?: RecordingBackupsPublicApi,
  commandOutboxApi?: CommandOutboxPublicApi,
  referenceCatalogApi?: ReferenceCatalogPublicApi & Partial<CassetteCatalogApi>,
  spreadsheetImportApi?: SpreadsheetImportPublicApi,
  collectionProgressApi?: CollectionProgressPublicApi,
  recordingPlansApi?: RecordingPlansPublicApi,
  recordingOutputApi?: RecordingOutputPublicApi,
  recordingAttemptsApi?: RecordingAttemptsPublicApi,
  recordingRecordsApi?: RecordingRecordsPublicApi,
  recordingReplicaApi?: RecordingReplicaPublicApi,
  recordingPrintsApi?: RecordingPrintsPublicApi,
  setAppearanceTheme: (theme: 'light' | 'dark') => Promise<void> = async () => {},
  volumeApi?: {getVolume: () => Promise<VolumeSnapshot>; setVolume: (request: VolumeRequest) => Promise<VolumeSnapshot>},
  displayApi?: { getRoonDisplaySettings: () => Promise<RoonDisplaySettings>; configureRoonDisplay: (url: string) => Promise<RoonDisplaySettings> },
  recordingWorkspaceApi?: RecordingWorkspacePublicApi,
  sourceCandidatesApi?: SourceCandidatesPublicApi,
  preparationZipApi?: PreparationZipPublicApi,
  recordingDeviceApi?: RecordingDeviceSelectionPublicApi,
  performanceDiagnostics: import('../shared/performance-transport.js').PerformanceInteractionDiagnostics = { begin: () => undefined, use: () => {}, end: () => {} },
  libraryReadApi?: LibraryReadPublicApi,
  playbackStreamApi?: { getPlaybackStreamSnapshot: () => Promise<PlaybackStreamSnapshot | null> },
  collectionReadonlyApi?: CollectionReadonlyPublicApi,
  localLibraryApi?:LocalLibraryPublicApi,
  mbQueueApi?:import('@music-bridge/contracts').MBQueuePublicApi,
  localArtworkApi?:LocalArtworkPublicApi,
  localOrganizerApi?:LocalOrganizerPublicApi,
  localLegacyTransport?: LocalLegacyLinksTransport,
  localSourceWritesTransport?: LocalSourceWritesTransport,
  localRelocationTransport?: LocalRelocationTransport,
  localAlbumApi?: LocalAlbumLibraryPublicApi,
  localWorkbenchApi?: LocalWorkbenchPublicApi,
  localLyricsApi?: LocalWorkbenchLyricsPublicApi,
  loginItemApi?: { getLoginItemSettings: () => Promise<LoginItemSettings>; setLoginItemSettings: (openAtLogin: boolean) => Promise<LoginItemSettings> },
  setPlaybackMode?: (request: import('@music-bridge/contracts').PlaybackModeRequest) => Promise<PlaybackSnapshot>,
  personalContent?: (request: import('../main/desktop-personal-content.js').DesktopPersonalContentRequest) => Promise<import('../main/desktop-personal-content.js').DesktopPersonalContentResult>,
  mousaDaily35Api?: MousaDaily35PublicApi,
  cassetteBookApi?: CassetteBookPublicApi,
  libraryGovernanceApi?: LibraryGovernancePublicApi,
  recoverLocalPlaybackUnconfirmed?: () => Promise<PlaybackSnapshot>,
): MusicBridgePublicApi {
  const collectionUnavailable = async (): Promise<never> => { throw new Error('库存服务暂时不可用') }
  const legacyUnavailable = async (): Promise<never> => { throw new Error('[NOT_READY] 本地关联服务尚未就绪，请重新读取；已有记录保留。') }
  const localLegacyApi = localLegacyTransport ? createLocalLegacyLinksClient(localLegacyTransport) : { readLocalLegacyLinks: legacyUnavailable, historyLocalLegacyLinks: legacyUnavailable, previewLocalLegacyLink: legacyUnavailable, confirmLocalLegacyLink: legacyUnavailable, revokeLocalLegacyLink: legacyUnavailable, undoLocalLegacyLink: legacyUnavailable }
  const sourceUnavailable = async (): Promise<never> => { throw new Error('[NOT_READY] 源写服务尚未就绪；MB 信息与封面仍可保存。') }
  const sourceApi: LocalSourceWritesPublicApi = localSourceWritesTransport ? createLocalSourceWritesClient(localSourceWritesTransport) : { previewLocalSourceWrites: sourceUnavailable, getLocalSourceWrites: sourceUnavailable, listLocalSourceWritesHistory: sourceUnavailable, confirmLocalSourceWrites: sourceUnavailable, undoLocalSourceWrites: sourceUnavailable, cancelLocalSourceWrites: sourceUnavailable, setLocalSourceWritesPolicy: sourceUnavailable }
  const relocationApi: LocalRelocationPlanPublicApi = localRelocationTransport ? createLocalRelocationClient(localRelocationTransport) : { localRelocationPlan: async () => { throw new Error('[NOT_READY] 搬迁服务尚未就绪；原文件与现有记录保留。') } }
  const outputUnavailable = async (): Promise<never> => { throw new Error('输出核验服务暂时不可用；未访问设备。') }
  const albumInvalid = (): never => { throw new Error('[INVALID_IPC_REQUEST] 本地专辑原请求或结果身份无效。') }
  // factory与固定client均在首次await前保存调用时原body；两层各自核验，不允许等待期间改写意图。
  const localAlbumPrepared: LocalAlbumLibraryPublicApi | undefined = localAlbumApi ? {
    queryLocalAlbums(payload) { return withLocalAlbumPreparedTrace(localAlbumApi, async (reader, trace) => {
      const inputValid = isLocalAlbumQuery(payload); trace.matches.dto = inputValid
      if (!inputValid) return albumInvalid()
      const original = structuredClone(payload), result = await reader.queryLocalAlbums(structuredClone(original))
      const resultValid = isLocalAlbumPage(result, original); trace.matches.dto = resultValid
      if (!resultValid) return albumInvalid()
      return result
    }) },
    queryLocalAlbumsVersioned(payload) { return withLocalAlbumPreparedTrace(localAlbumApi, async (reader, trace) => {
      const inputValid = isLocalAlbumVersionedQuery(payload); trace.matches.dto = inputValid
      if (!inputValid) return albumInvalid()
      const original = structuredClone(payload)
      if (!reader.queryLocalAlbumsVersioned) throw new Error('[NOT_READY] 版本化专辑读取尚未就绪，请重新连接后重试。')
      const result = await reader.queryLocalAlbumsVersioned(structuredClone(original))
      const resultValid = isLocalAlbumVersionedPage(result, original); trace.matches.dto = resultValid
      if (!resultValid) return albumInvalid()
      return result
    }) },
    getLocalAlbumTracks(payload) { return withLocalAlbumPreparedTrace(localAlbumApi, async (reader, trace) => {
      const inputValid = isLocalAlbumTrackQuery(payload); trace.matches.dto = inputValid
      if (!inputValid) return albumInvalid()
      const original = structuredClone(payload), result = await reader.getLocalAlbumTracks(structuredClone(original))
      const resultValid = isLocalAlbumTrackPage(result, original, result.album); trace.matches.dto = resultValid
      if (!resultValid) return albumInvalid()
      return result
    }) },
    getLocalAlbumArtwork(payload) { return withLocalAlbumPreparedTrace(localAlbumApi, async (reader, trace) => {
      const inputValid = isLocalAlbumArtworkRequest(payload); trace.matches.dto = inputValid
      if (!inputValid) return albumInvalid()
      const original = structuredClone(payload), result = await reader.getLocalAlbumArtwork(structuredClone(original))
      const resultValid = isLocalAlbumArtworkReply(result, original); trace.matches.dto = resultValid
      if (!resultValid) return albumInvalid()
      return result
    }) },
  } : undefined
  const workbenchUnavailable = async (): Promise<never> => { throw new Error('[NOT_READY] 本地整理服务尚未正式装配，请重新读取；原请求与源文件保留。') }
  return Object.freeze({
    ...(localAlbumPrepared ?? { queryLocalAlbums: workbenchUnavailable, queryLocalAlbumsVersioned: workbenchUnavailable, getLocalAlbumTracks: workbenchUnavailable, getLocalAlbumArtwork: workbenchUnavailable }),
    ...(localWorkbenchApi ?? { requestLocalWorkbenchRead: workbenchUnavailable, cancelLocalWorkbenchRead: workbenchUnavailable, localWorkbenchCapabilities: workbenchUnavailable, readLocalWorkbenchAlbums: workbenchUnavailable, findLocalWorkbenchArtwork: workbenchUnavailable, searchLocalWorkbenchArtwork: workbenchUnavailable, chooseLocalWorkbenchArtwork: workbenchUnavailable, importLocalWorkbenchArtwork: workbenchUnavailable, previewLocalWorkbenchArtwork: workbenchUnavailable, suggestLocalWorkbenchNames: workbenchUnavailable, previewLocalWorkbenchNames: workbenchUnavailable, chooseLocalWorkbenchCueTarget: workbenchUnavailable, previewLocalWorkbenchCue: workbenchUnavailable, applyLocalWorkbenchPlan: workbenchUnavailable, readLocalWorkbenchReceipt: workbenchUnavailable, cancelLocalWorkbenchPlan: workbenchUnavailable, openLocalWorkbenchExisting: workbenchUnavailable, localLibraryManagement: workbenchUnavailable, localNameSettings: workbenchUnavailable }),
    ...(localLyricsApi ?? { localLibraryLyrics: workbenchUnavailable }),
    ...(localOrganizerApi ?? {previewLocalOrganizer:collectionUnavailable,getLocalOrganizerPlan:collectionUnavailable,listLocalOrganizerHistory:collectionUnavailable,confirmLocalOrganizer:collectionUnavailable,undoLocalOrganizer:collectionUnavailable,cancelLocalOrganizer:collectionUnavailable}),
    ...(localArtworkApi ?? {getLocalArtworkContext:collectionUnavailable,findLocalArtworkCandidates:collectionUnavailable,searchLocalArtworkCandidates:collectionUnavailable,chooseLocalArtworkFile:collectionUnavailable,importLocalArtworkBytes:collectionUnavailable,applyLocalArtworkSelection:collectionUnavailable,createLocalArtworkEdition:collectionUnavailable,cancelLocalArtworkLookup:collectionUnavailable}),
    ...(localLibraryApi ?? { playLocalLibraryTrack:collectionUnavailable,listLocalLibraryRoots:collectionUnavailable, chooseLocalLibraryRoot:collectionUnavailable, chooseLocalRelocationCandidates:collectionUnavailable, confirmLocalRelocation:collectionUnavailable, relinkLocalLibraryRoot:collectionUnavailable,queryLocalLibraryTracks:collectionUnavailable,getLocalLibraryTrackDetail:collectionUnavailable,getLocalLibraryPlaybackTarget:collectionUnavailable,overrideLocalLibraryMetadata:collectionUnavailable,localLibraryScan:collectionUnavailable, listLocalLibraryTracks:collectionUnavailable, getLocalLibraryAsset:collectionUnavailable, getLocalLibraryMetadata:collectionUnavailable}),
    ...(libraryReadApi ? { readLibrary: libraryReadApi.readLibrary, cancelLibraryRead: libraryReadApi.cancelLibraryRead } : {}),
    setAppearanceTheme,
    getLoginItemSettings: loginItemApi?.getLoginItemSettings ?? (async () => ({ openAtLogin: false, supported: false })),
    setLoginItemSettings: loginItemApi?.setLoginItemSettings ?? (async () => ({ openAtLogin: false, supported: false })),
    ...(collectionReadonlyApi ?? { getCollectionReadonlySettings: collectionUnavailable, setCollectionReadonlyEnabled: collectionUnavailable, refreshCollection: collectionUnavailable }),
    ...(displayApi ?? { getRoonDisplaySettings: async () => ({ url: '', status: 'disabled' as const }), configureRoonDisplay: collectionUnavailable }),
    ...(volumeApi ?? {getVolume: async () => ({zoneId: '', outputs: []}), setVolume: collectionUnavailable}),
    ...(recordingPrintsApi ?? { getMasterArtwork: collectionUnavailable, pickMasterArtwork: collectionUnavailable, pickRecordingPrintImage: collectionUnavailable, saveMasterArtwork: collectionUnavailable, listRecordingPrints: collectionUnavailable, requestRecordingPrint: collectionUnavailable, retryRecordingPrint: collectionUnavailable, getRecordingPrint: collectionUnavailable, exportRecordingPrint: collectionUnavailable }),
    ...(recordingReplicaApi ?? { getRecordingReplicaStatus: collectionUnavailable, inspectRecordingReplica: collectionUnavailable, cancelRecordingReplicaRead: collectionUnavailable, startRecordingReplica: collectionUnavailable, getRecordingReplicaRun: collectionUnavailable, stopRecordingReplica: collectionUnavailable, controlRecordingReplica: collectionUnavailable }),
    ...(recordingDeviceApi ?? { listRecordingDeviceCandidates: collectionUnavailable, selectRecordingDevice: collectionUnavailable }),
    ...(recordingRecordsApi ?? { listRecordingRecords: collectionUnavailable, getRecordingRecord: collectionUnavailable, getRecordingRecordVisual: collectionUnavailable, getPhysicalRecordingHistory: collectionUnavailable, previewPhysicalRecordingDisposition: collectionUnavailable, applyPhysicalRecordingDisposition: collectionUnavailable }),
    ...(recordingAttemptsApi ?? { listRecordingAttempts: collectionUnavailable, getRecordingAttempt: collectionUnavailable, beginRecordingAttempt: collectionUnavailable, confirmRecordingAttempt: collectionUnavailable, beginRecordingAttemptSide: collectionUnavailable, stopRecordingAttempt: collectionUnavailable }),
    ...(recordingOutputApi ?? { getRecordingOutputStatus: outputUnavailable, checkRecordingOutput: outputUnavailable, cancelRecordingOutputCheck: outputUnavailable }),
    ...(recordingPlansApi ?? { listRecordingPlans: collectionUnavailable, getRecordingPlanVersion: collectionUnavailable, previewRecordingPlan: collectionUnavailable, freezeRecordingPlan: collectionUnavailable, preflightRecordingPlan: collectionUnavailable, cancelRecordingPlanRead: collectionUnavailable }),
    ...(recordingWorkspaceApi ?? { getRecordingWorkspaceContext: collectionUnavailable, putRecordingWorkspaceContext: collectionUnavailable }),
    ...(commandOutboxApi ?? { getCommandOutbox: collectionUnavailable, retryCommandOutbox: collectionUnavailable, dismissCommandOutbox: collectionUnavailable, acknowledgeCommandOutbox: collectionUnavailable }),
    ...(recordingBackupsApi ?? { activateRestoredDataset: collectionUnavailable, getBackupOverview: collectionUnavailable, chooseBackupRoot: collectionUnavailable, startBackupJob: collectionUnavailable, cancelBackupJob: collectionUnavailable, revokeBackupRoot: collectionUnavailable }),
    ...(recordingArchiveApi ?? { listArchiveRoots: collectionUnavailable, chooseArchiveRoot: collectionUnavailable, initializeArchiveRoot: collectionUnavailable, revokeArchiveRoot: collectionUnavailable, previewArchive: collectionUnavailable, startArchive: collectionUnavailable, listArchives: collectionUnavailable, getArchiveOperation: collectionUnavailable, cancelArchive: collectionUnavailable, resumeArchive: collectionUnavailable, verifyArchive: collectionUnavailable, cancelArchiveRead: collectionUnavailable }),
    ...(recordingProfilesApi ?? { listRecordingProfiles: collectionUnavailable, getRecordingProfileHistory: collectionUnavailable, getRecordingProfileVersion: collectionUnavailable, saveRecordingProfile: collectionUnavailable, getRecordingSession: collectionUnavailable, saveRecordingSession: collectionUnavailable }),
    ...(recordingExecutionApi ?? { listExecutionAssets: collectionUnavailable, previewExecutionAsset: collectionUnavailable, startExecutionAsset: collectionUnavailable, getExecutionJob: collectionUnavailable, cancelExecutionJob: collectionUnavailable, cancelExecutionRead: collectionUnavailable, verifyExecutionAsset: collectionUnavailable }),
    ...(spreadsheetImportApi ?? { chooseSpreadsheetWorkbook: collectionUnavailable, listSpreadsheetSources: collectionUnavailable, getSpreadsheetSource: collectionUnavailable, getSpreadsheetSourceRows: collectionUnavailable, previewSpreadsheetImport: collectionUnavailable, applySpreadsheetImport: collectionUnavailable, getSpreadsheetImportRevision: collectionUnavailable, listSpreadsheetImportHistory: collectionUnavailable, previewSpreadsheetAdjustment: collectionUnavailable, adjustSpreadsheetInventory: collectionUnavailable, listSpreadsheetAdjustments: collectionUnavailable }),
    pickCassetteArchive: referenceCatalogApi?.pickCassetteArchive ?? collectionUnavailable,
    controlCassettePreview: referenceCatalogApi?.controlCassettePreview ?? collectionUnavailable,
    importCassetteArchive: referenceCatalogApi?.importCassetteArchive ?? collectionUnavailable,
    getCassetteReferenceDetail: referenceCatalogApi?.getCassetteReferenceDetail ?? collectionUnavailable,
    ...(referenceCatalogApi ?? { registerReferenceSource: collectionUnavailable, previewReferenceSourceZip: collectionUnavailable, registerReferenceSourceZip: collectionUnavailable, listReferenceSourceZipReceipts: collectionUnavailable, listReferenceSources: collectionUnavailable, getReferenceSource: collectionUnavailable, previewCatalogRevision: collectionUnavailable, publishCatalogRevision: collectionUnavailable, getCatalogRevision: collectionUnavailable, setCatalogMatch: collectionUnavailable, getCatalogSnapshot: collectionUnavailable, getCatalogHistory: collectionUnavailable }),
    ...(collectionProgressApi ?? { listWantEntries: collectionUnavailable, saveWantEntry: collectionUnavailable, cancelWantEntry: collectionUnavailable, getWantEntryHistory: collectionUnavailable, getCollectionProgress: collectionUnavailable, captureCollectionProgress: collectionUnavailable, listCollectionProgressSnapshots: collectionUnavailable, getCollectionProgressSnapshot: collectionUnavailable, getCollectionModelLengths: collectionUnavailable }),
    ...(preparedApi ?? { listPrepared: collectionUnavailable, listPreparedSelections: collectionUnavailable, choosePreparedRender: collectionUnavailable, revokePreparedSelection: collectionUnavailable, revokePreparedSelections: collectionUnavailable, previewPreparedImport: collectionUnavailable, startPreparedImport: collectionUnavailable, getPreparedImportJob: collectionUnavailable, cancelPreparedImport: collectionUnavailable, reviewPrepared: collectionUnavailable, freezePrepared: collectionUnavailable }),
    ...(preparationApi ?? { listPreparationDestinations: collectionUnavailable, choosePreparationDestination: collectionUnavailable, revokePreparationDestination: collectionUnavailable, listPreparations: collectionUnavailable, previewPreparation: collectionUnavailable, startPreparation: collectionUnavailable, getPreparationJob: collectionUnavailable, cancelPreparationJob: collectionUnavailable, openPreparationWorkspace: collectionUnavailable }),
    ...(preparationZipApi ?? { choosePreparationZipTarget: collectionUnavailable, previewPreparationZip: collectionUnavailable, startPreparationZip: collectionUnavailable, listPreparationZips: collectionUnavailable, getPreparationZipJob: collectionUnavailable, getPreparationZipReceipt: collectionUnavailable, cancelPreparationZipJob: collectionUnavailable }),
    ...(masterVersionsApi ?? { listMasterVersions: collectionUnavailable, previewMasterVersions: collectionUnavailable, freezeMasterVersions: collectionUnavailable, getMasterVersionJob: collectionUnavailable, cancelMasterVersionJob: collectionUnavailable }),
    ...(mediaPlanningApi ?? { listMediaPlans: collectionUnavailable, getMediaPlan: collectionUnavailable, previewMediaPlan: collectionUnavailable, balanceMediaPlan: collectionUnavailable, saveMediaPlan: collectionUnavailable, reserveMediaPlan: collectionUnavailable, releaseMediaPlan: collectionUnavailable }),
    ...(recordingSourcesApi ?? {
      listRecordingSourceRoots: collectionUnavailable,
      chooseRecordingSourceRoot: collectionUnavailable,
      revokeRecordingSourceRoot: collectionUnavailable,
      chooseRecordingSource: collectionUnavailable,
      getDraftSources: collectionUnavailable,
      getRecordingSourceJob: collectionUnavailable,
      cancelRecordingSourceJob: collectionUnavailable,
      recheckRecordingSource: collectionUnavailable,
      confirmRecordingSource: collectionUnavailable,
    }),
    ...(sourceCandidatesApi ?? { startRecordingSourceCandidateScan: collectionUnavailable, getRecordingSourceCandidateScan: collectionUnavailable, cancelRecordingSourceCandidateScan: collectionUnavailable, selectRecordingSourceCandidate: collectionUnavailable }),
    ...(masterDraftsApi ?? {
      listMasterDrafts: collectionUnavailable,
      getMasterDraft: collectionUnavailable,
      appendMasterDraft: collectionUnavailable,
      updateMasterDraft: collectionUnavailable,
      getMasterDraftTrackRuntime: collectionUnavailable,
    }),
    ...(physicalLinksApi ?? {
      searchPhysicalRoonAlbums: collectionUnavailable,
      listDigitalAlbums: collectionUnavailable,
      getDigitalAlbum: collectionUnavailable,
      getPhysicalLinks: collectionUnavailable,
      getPhysicalLinkHistory: collectionUnavailable,
      getDigitalRuntime: collectionUnavailable,
      confirmPhysicalLink: collectionUnavailable,
      relocateDigitalAlbum: collectionUnavailable,
      registerDigitalAlbum: collectionUnavailable,
      removePhysicalLink: collectionUnavailable,
      confirmPhysicalAbsence: collectionUnavailable,
      getCollectionMatrix: collectionUnavailable,
    }),
    ...(physicalMusicApi ?? {
      listPhysicalMusic: collectionUnavailable,
      getPhysicalMusic: collectionUnavailable,
      getCommercialCopies: collectionUnavailable,
      savePhysicalRelease: collectionUnavailable,
      materializeCommercialCopy: collectionUnavailable,
      saveCommercialCopyDetails: collectionUnavailable,
      assignCommercialCopyPhoto: collectionUnavailable,
      saveLegacyRecording: collectionUnavailable,
      addPhysicalMusicPhoto: collectionUnavailable,
      getPhysicalMusicPhoto: collectionUnavailable,
      removePhysicalMusicPhoto: collectionUnavailable,
    }),
    ...(collectionApi ?? {
      pickCollectionPhoto: collectionUnavailable, addCollectionPhoto: collectionUnavailable,
      getCollectionPhoto: collectionUnavailable, changeCollectionPhoto: collectionUnavailable,
      listCollection: collectionUnavailable, getCollectionModel: collectionUnavailable, getCollectionCopy: collectionUnavailable,
      receiveCollectionStock: collectionUnavailable, materializeCollectionCopy: collectionUnavailable,
      updateCollectionCopy: collectionUnavailable, setCollectionPolicy: collectionUnavailable,
    }),
    getAppInfo,
    getCoreHealth,
    getCoreState,
    pingCore,
    exportDiagnostics,
    performanceDiagnostics,
    getAuthState,
    beginQrLogin,
    pollQrLogin,
    cancelQrLogin,
    logout,
    getAccountState,
    refreshAccountProfile,
    searchTracks,
    searchArtists,
    searchAlbums,
    getArtist,
    getAlbum,
    getLikedTracks,
    getTrackLikeStatus,
    setTrackLiked,
    matchLibraryTrack,
    aggregateSearch,
    seek,
    getUserPlaylists,
    getPlaylist,
    getDailyRecommendations,
    listFavorites,
    checkFavorite,
    setFavorite,
    listZones,
    selectZone,
    listRoonAlbums,
    listRoonArtists,
    listRoonGenres,
    listRoonPlaylists,
    getRoonAlbumTracks,
    getRoonArtistAlbums,
    getRoonGenreItems,
    getRoonPlaylistTracks,
    searchRoonLibrary,
    getRoonImage,
    playRoonTrack,
    queueRoonTrack,
    stopRoonTransport,
    getLyrics,
    getLocalLyricsMatch,
    selectLocalLyricsMatch,
    revokeLocalLyricsMatch,
    getPlaybackState,
    getPlaybackStreamSnapshot: playbackStreamApi?.getPlaybackStreamSnapshot ?? (async () => null),
    play,
    pause,
    resume,
    stop,
    recoverLocalPlaybackUnconfirmed: recoverLocalPlaybackUnconfirmed ?? stop,
    next,
    previous,
    setPlaybackMode: setPlaybackMode ?? collectionUnavailable,
    personalContent: personalContent ?? collectionUnavailable,
    editPlaybackQueue:mbQueueApi?.editPlaybackQueue ?? collectionUnavailable,
    playQueueEntry:mbQueueApi?.playQueueEntry ?? collectionUnavailable,
    queueLocalEdition:mbQueueApi?.queueLocalEdition ?? collectionUnavailable,
    playQueueIndex,
    replaceQueue,
    appendQueue,
    insertNext,
    onCoreEvent,
    onAppCommand,
    getRemoteCoreState,
    startRemoteCore,
    stopRemoteCore,
    reconnectRemoteCore,
    onRemoteCoreEvent,
    ...localLegacyApi,
    ...sourceApi,
    ...relocationApi,
    ...(mousaDaily35Api ? { mousaDaily35: Object.freeze(mousaDaily35Api) } : {}),
    ...(cassetteBookApi ? { cassetteBook: Object.freeze(cassetteBookApi) } : {}),
    ...(libraryGovernanceApi ? { libraryGovernance: Object.freeze(libraryGovernanceApi) } : {}),
  })
}
