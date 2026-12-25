import { playbackIdleWindow } from './mobile/playback-idle.js';
import { AudioEngineCoordinator } from './audio-engine/coordinator.js';
import { AcousticsCoordinator } from './acoustics/coordinator.js';
import { KaraokeService } from './karaoke/karaoke-service.js';
import { MusicAnalysisService } from './music-analysis/music-analysis-service.js';
import type { LoudnessScanCandidate, PortableLoudnessEntry } from './audio-engine/loudness-store.js';
import type { PortableAudioEngineState } from './audio-engine/dsp-store.js';
import { createScanReadAdmission, type ScanReadAdmission } from './library/scan-read-admission.js';
import { createScanPlaybackBudget } from './library/scan-playback-budget.js';
import { runLibraryShutdownStep } from './shared/library-shutdown-log.js';
import { traceLibraryStartup } from './shared/library-operation-log.js';
import { createTestDatasetDomain } from './collection/dataset-domain.js';
import type { DatasetOwnerEndpoint } from './collection/dataset-owner-protocol.js';
import { createMobileContentRuntime } from './mobile/content-runtime.js';
import type { MobileContentCoreRequest, MobileContentCoreResponse, MobileContentCoreSettlementObserver } from './mobile/content-rpc.js';
import { MobileServiceError } from './mobile/types.js';
import { assertLibraryReadCurrent, currentLibraryRead, type LibraryReadLifetime } from './shared/library-read-lifetime.js';
import { createNodePerformanceTrace, currentPerformanceContext } from './diagnostics/performance-trace.js';
import type { VolumeRequest, VolumeSnapshot } from '@music-bridge/contracts';
import { createRecordingPrintCoordinator, type RecordingPrintCoordinator } from './recording/print-coordinator.js';
import { createRecordingReplicaInput } from './recording/replica-input.js';
import { createReplicaDeviceSessionCoordinator } from './recording/replica-device-session.js';
import { createReplicaDeviceOutputProvider } from './recording/replica-device-output-provider.js';
import { createRecordingDeviceSelectionBroker, type RecordingDeviceSelectionBroker } from './recording/device-selection-broker.js';
import { createNativeReadonlyDeviceCatalog } from './recording/native-device-catalog.js';
import { createProductionGateBAdmission, type GateBCandidateIdentity, type GateBAdmissionSource } from './recording/gate-b-admission.js';
import { createFormalDeviceAttemptProvider } from './recording/formal-device-attempt-provider.js';
import type { PinnedDeviceOutputHelper } from './recording/bundled-device-output-helper.js';
import type { OutputRunRecoveryState } from './recording/output-run-recovery.js';
import { createRecordingReplicaCoordinator, type RecordingReplicaCoordinator } from './recording/replica-coordinator.js';
import { createRecordingRecordCoordinator, type RecordingRecordCoordinator } from './recording/record-coordinator.js';
import { createRecordingAttemptCoordinator, type RecordingAttemptCoordinator, type RecordingAttemptAdmissionProvider } from './recording/attempt-coordinator.js';
import { createRecordingOutputService, type RecordingOutputService } from './recording/output-service.js';
import type { PinnedOutputHelper } from './recording/bundled-output-helper.js';
import { createRecordingPlanCoordinator, type RecordingPlanCoordinator } from './recording/plan-coordinator.js';
import { randomUUID } from 'node:crypto';
import type { RoonDisplayLyricsEvent } from '@music-bridge/contracts';
import { RoonDisplayLyricsStore } from './lyrics/roon-display-store.js';
import {
  createReadOnlyLocalCatalogReader,
  FileAudioIndexPort,
  MousaDaily35Service,
  RecommendationsStore,
} from './recommendations/index.js';
import {
  GovernanceOverlayProjector,
  LibraryGovernanceService,
  LibraryGovernanceStore,
} from './governance/index.js';
import { BackgroundEngineManager } from './background-engines/manager.js';
import {
  buildSmartPlaylistDraft,
  normalizeSmartMatchKey,
  parseSmartPlaylistIntent,
} from './smart-playlist/engine.js';
import { normalizeCanonicalText, stripVersionParentheticals } from './recommendations/recording-identity.js';
import { createDatasetCommandBoundary, type DatasetIdentity } from './recording/dataset-identity.js';
import type { ArchiveContentBinding } from './recording/backup-package.js';
import type { RootCapability } from './recording/source-files.js';
import { createBackupCoordinator, type BackupCoordinator } from './recording/backup-coordinator.js';
import { createBackupWorkflowStore, type BackupWorkflowStore } from './recording/backup-workflow-store.js';
import { createExecutionCoordinator, type ExecutionCoordinator } from './recording/execution-coordinator.js';
import { createArchiveCoordinator, type ArchiveCoordinator } from './recording/archive-coordinator.js';
import { assertSourceOutsideArchives } from './recording/archive-input.js';
import type { FfmpegConverter } from './recording/audio-converter.js';
import { createPreparedCoordinator, type PreparedCoordinator } from './recording/prepared-coordinator.js';
import { createMasterVersionsCoordinator, type MasterVersionsCoordinator } from './recording/versions-coordinator.js';
import { createPreparationCoordinator, type PreparationCoordinator } from './recording/preparation-coordinator.js';
import { createPreparationZipCoordinator, type PreparationZipCoordinator } from './recording/preparation-export-coordinator.js';
import { createMediaPlanningCoordinator, type MediaPlanningCoordinator } from './recording/media-coordinator.js';
import { createSourceEvidenceService, type SourceEvidenceService } from './recording/source-evidence.js';
import { createSourceCandidateService, type SourceCandidateService } from './recording/source-candidates.js';
import { createMasterDraftsCoordinator, type MasterDraftsCoordinator } from './recording/drafts-coordinator.js';
import { createPhysicalLinksCoordinator, type PhysicalLinksCoordinator } from './collection/physical-links-coordinator.js';
import type { RoonPublicLibrary } from './roon/public-library.js';
import fs from 'node:fs';
import path from 'node:path';
import { createTrustedRoonMediaPeer } from './stream/roon-media-listener.js';
import { createRoonIntegrationDiagnostics } from './roon/integration-diagnostics.js';
import { createCollectionRepository, type CollectionRepository } from './collection/repository.js';
import {
  DiagnosticRingBuffer,
  type DiagnosticComponentSnapshot,
  type DiagnosticGateResult,
  type DiagnosticResourceCounters,
} from '@music-bridge/contracts';
import type {
  Page,
  PageRequest,
  PlaylistDetail,
  PlaylistSummary,
  LyricsSnapshot,
  LocalLyricsMatchSnapshot,
  DailyRecommendationsSnapshot,
  ArtistDetail,
  FavoriteEntityDescriptor,
  FavoriteKind,
  FavoritePage,
  FavoriteRecord,
  PlaybackQueueItem,
  PlaybackQueueRequestItem,
  PlaybackQuality,
  PlaybackQualityPreference,
  PlaybackSnapshot,
  PlaybackEventProtocol,
  PlaybackEventProtocolAck,
  PlaybackStreamSnapshot,
  PublicAuthState,
  PublicAggregatedSearchResult,
  PublicAccountState,
  PublicBridgeState,
  PublicRoonZone,
  RoonImageOptions,
  RoonImageResult,
  RoonImageShapeSummary,
  RoonLibraryPage,
  TrackSummary,
  ArtistSummary,
  AlbumDetail,
  AlbumSummary,
  PublicTrackMatchResult,
  TypedIpcEvent,
} from '@music-bridge/contracts';
import {
  BridgeController,
  type BridgeState,
  type PlaybackStartupStage,
  type SmartRoonResolution,
} from './application/bridge-controller.js';
import { createPlaybackEventPublisher } from './application/playback-event-publisher.js';
import { loadConfig } from './config/config.js';
import { ControlServer } from './control/server.js';
import { NeteaseClient } from './netease/client.js';
import type { CredentialVerificationStatus } from './netease/types.js';
import { emptyLyricsSnapshot } from './netease/lyrics.js';
import { QrLoginStateMachine } from './netease/qr-login.js';
import { RoonAudioInputAdapter, type RoonTimeShapeSummary } from './roon/adapter.js';
import { createRoonPublicLibrary } from './roon/public-library.js';
import type { RoonBrowseShapeSummary } from './roon/library.js';
import { switchRoonZoneAfterStop } from './roon/zone-switch.js';
import { runConfirmedTrackAction } from './roon/confirmed-track-action.js';
import type { RoonSdk } from './roon/sdk.js';
import type { RoonOperationOptions } from './roon/types.js';
import { asBridgeError, BridgeError } from './shared/errors.js';
import { createLogger, type Logger } from './shared/logger.js';
import { StreamGateway } from './stream/gateway.js';
import { StreamRegistry } from './stream/registry.js';
import {
  LyricsCoordinator,
  createLyricsRequestContext,
} from './lyrics/coordinator.js';
import { isLocalSourceLyricsSnapshot } from './collection/local-source-ticket-types.js';
import { createMobileLyricsMatcher } from './lyrics-matching/mobile-matcher.js';
import { LYRICS_MATCH_ALGORITHM_VERSION } from './lyrics-matching/index.js';
import { LyricsMatchResolver } from './lyrics-matching/resolver.js';
import { LocalLyricsManualMatchController } from './lyrics-matching/manual-controller.js';
import {
  createLyricsMatchRepository,
  type LyricsMatchRepository,
} from './lyrics-matching/repository.js';
import {
  createLocalFavoriteRepository,
  type LocalFavoriteRepository,
} from './favorites/repository.js';
import {
  createMatchCache,
  isCacheableMatchResult,
  MATCH_ALGORITHM_VERSION,
  type LogicalRecording,
  type MatchResult,
} from './matching/index.js';
import { resolveRoonMatch } from './matching/candidate-resolution.js';

export type CoreRuntimeEvent = TypedIpcEvent;

export interface CoreRuntime {
  familyRuntime?(id:string): { runtime:CoreRuntime; provider:NeteaseClient };
  noteMobilePlaybackActivity?(): void;
  readonly datasetOwnerEndpoint?: DatasetOwnerEndpoint;
  readonly audioEngine?: AudioEngineCoordinator;
  readonly acoustics?: AcousticsCoordinator;
  readonly karaoke?: KaraokeService;
  readonly musicAnalysis?: MusicAnalysisService;
  /** 仅可信Main私有消息；不增加Renderer或公开Control API。 */
  mobileContentRpc?(request: unknown, signal: AbortSignal, onSettled?: MobileContentCoreSettlementObserver): Promise<MobileContentCoreResponse>;
  /** 仅可信所有者元数据桥接使用，不属于公开IPC对象。 */
  getDatasetRoonLibrary?(): RoonPublicLibrary;
  /** 只供唯一DatasetOwner私有投影使用，不进入普通IPC DTO。 */
  getDatasetScanReadAdmission?(): ScanReadAdmission;
  getLibraryReadScope?(command: import('@music-bridge/contracts').IpcCommand): string;
  readonly performance?: import('@music-bridge/contracts').PerformanceTraceRecorder;
  readonly commandOutbox?: ReturnType<typeof createDatasetCommandBoundary>;
  physicalLinks?: PhysicalLinksCoordinator;
  masterDrafts?: MasterDraftsCoordinator;
  sources?: SourceEvidenceService;
  sourceCandidates?: SourceCandidateService;
  mediaPlanning?: MediaPlanningCoordinator;
  masterVersions?: MasterVersionsCoordinator;
  preparation?: PreparationCoordinator;
  preparationZips?: PreparationZipCoordinator;
  prepared?: PreparedCoordinator;
  execution?: ExecutionCoordinator;
  archive?: ArchiveCoordinator;
  recordingPlans?: RecordingPlanCoordinator;
  recordingOutput?: RecordingOutputService;
  recordingAttempts?: RecordingAttemptCoordinator;
  recordingRecords?: RecordingRecordCoordinator;
  recordingPrints?: RecordingPrintCoordinator;
  recordingReplica?: RecordingReplicaCoordinator;
  recordingDeviceSelection?: RecordingDeviceSelectionBroker;
  backups?: BackupCoordinator;
  readonly collection?: CollectionRepository;
  start(): Promise<void>;
  shutdown(): Promise<void>;
  ping(): { pong: true };
  getHealth(): PublicBridgeState;
  getState(): PublicBridgeState;
  getDiagnostics(): DiagnosticComponentSnapshot;
  verifyProviderCredential(credential: string): Promise<{ status: CredentialVerificationStatus }>;
  setProviderCredential(credential: string): Promise<PublicBridgeState>;
  clearProviderCredential(): Promise<PublicBridgeState>;
  getAuthState(): PublicAuthState;
  beginQrLogin(): Promise<PublicAuthState>;
  pollQrLogin(challengeId: string): Promise<{
    state: PublicAuthState;
    credential?: string;
  }>;
  cancelQrLogin(challengeId: string): PublicAuthState;
  logoutProvider(): Promise<PublicAuthState>;
  getAccountState(): PublicAccountState;
  refreshAccountProfile(): Promise<PublicAccountState>;
  getDailyRecommendations(): Promise<DailyRecommendationsSnapshot>;
  searchTracks(query: string, page: PageRequest): Promise<Page<TrackSummary>>;
  searchArtists(query: string, page: PageRequest): Promise<Page<ArtistSummary>>;
  searchAlbums(query: string, page: PageRequest): Promise<Page<AlbumSummary>>;
  searchSuggestions(query: string): Promise<{ keywords: string[] }>;
  getArtistProfile(artistId: string): Promise<import('@music-bridge/contracts').NeteaseArtistProfile>;
  getArtistAlbums(artistId: string, page: PageRequest): Promise<Page<AlbumSummary>>;
  getArtist(artistId: string, page: PageRequest): Promise<ArtistDetail>;
  getAlbum(albumId: string, page: PageRequest): Promise<AlbumDetail>;
  aggregateSearch(query: string, page: PageRequest): Promise<PublicAggregatedSearchResult>;
  getLikedTracks(page: PageRequest): Promise<Page<TrackSummary>>;
  getTrackLikeStatus(trackId: string): Promise<{ liked: boolean }>;
  likeTrack(trackId: string, liked: boolean): Promise<{ liked: boolean }>;
  matchLibraryTrack(track: TrackSummary): Promise<PublicTrackMatchResult>;
  getUserPlaylists(): Promise<readonly PlaylistSummary[]>;
  getPlaylist(playlistId: string, page: PageRequest): Promise<PlaylistDetail>;
  listFavorites(kind: FavoriteKind | undefined, page: PageRequest): Promise<FavoritePage>;
  checkFavorite(descriptor: FavoriteEntityDescriptor): Promise<{ favorite: boolean }>;
  setFavorite(descriptor: FavoriteEntityDescriptor, favorite: boolean): Promise<{ favorite: boolean; item?: FavoriteRecord }>;
  mousaDaily35?: MousaDaily35Service;
  libraryGovernance?: LibraryGovernanceService;
  governanceProjector?: GovernanceOverlayProjector;
  backgroundEngines?: BackgroundEngineManager;
  generateSmartPlaylistDraft?(
    request: import('@music-bridge/contracts').IpcCommandPayloads['smartPlaylist.generateDraft'],
  ): Promise<import('@music-bridge/contracts').SmartPlaylistDraftResult>;
  legacySmartPlaylists?(): { id: string; title: string; trackIds: string[] }[];
  saveSmartPlaylistDraft?(
    request: import('@music-bridge/contracts').IpcCommandPayloads['smartPlaylist.saveToPersonalPlaylist'],
  ): Promise<import('@music-bridge/contracts').SmartPlaylistCommandResults['smartPlaylist.saveToPersonalPlaylist']>;
  getLyrics(trackId: string): Promise<LyricsSnapshot>;
  updateRoonDisplayLyrics(event: RoonDisplayLyricsEvent): Promise<{ applied: boolean }>;
  mobileLyricsMatch?(request: import('@music-bridge/contracts').IpcCommandPayloads['lyrics.mobileMatch']): Promise<import('@music-bridge/contracts').IpcCommandResults['lyrics.mobileMatch']>;
  getLocalLyricsMatch(): LocalLyricsMatchSnapshot;
  selectLocalLyricsMatch(matchSessionId: string, candidateId: string): Promise<LocalLyricsMatchSnapshot>;
  revokeLocalLyricsMatch(): Promise<LocalLyricsMatchSnapshot>;
  getPlaybackState(): PlaybackSnapshot;
  getPlaybackStreamSnapshot(): PlaybackStreamSnapshot | null;
  getPlaybackEventProtocol(): PlaybackEventProtocolAck | null;
  restoreLogicalQueue?(): Promise<void>;
  playbackEditLogicalQueue?(request: import('@music-bridge/contracts').MBQueueEditRequest): Promise<PlaybackSnapshot>;
  playbackPlayQueueEntry?(request:import('@music-bridge/contracts').MBQueuePlayEntryRequest):Promise<PlaybackSnapshot>;
  applyListeningQueue?(request: import('@music-bridge/contracts').MBListeningQueueRequest): Promise<PlaybackSnapshot>;
  playbackPlayTempRelay?(request: import('@music-bridge/contracts').IpcCommandPayloads['playback.playTempRelay']): Promise<PlaybackSnapshot>;
  playbackQueueLocalEdition?(request:import('@music-bridge/contracts').MBEditionQueueRequest):Promise<PlaybackSnapshot>;
  playbackPlayLocal?(request: import('@music-bridge/contracts').LocalPlayRequest): Promise<import('@music-bridge/contracts').LocalPlayAccepted | import('@music-bridge/contracts').LocalSourceUnsupported>;
  getLocalPlayReceipt?(request: import('@music-bridge/contracts').LocalPlayRequest): import('@music-bridge/contracts').LocalPlayReceipt;
  getLocalLibraryPlaybackTarget?(): import('@music-bridge/contracts').LocalPlayTarget | null;
  playbackPlay(
    trackId: string,
    quality: PlaybackQualityPreference,
    rendererClickAtMs?: number,
  ): Promise<PlaybackSnapshot>;
  playbackPause(target?: import('@music-bridge/contracts').RecordingPlaybackTarget): Promise<PlaybackSnapshot>;
  playbackResume(): Promise<PlaybackSnapshot>;
  getVolume(): VolumeSnapshot;
  setVolume(request: VolumeRequest): Promise<VolumeSnapshot>;
  seekPlayback(positionMs: number): Promise<{ positionMs: number }>;
  playbackStop(): Promise<PlaybackSnapshot>;
  playbackRecoverLocalUnconfirmed?(): Promise<PlaybackSnapshot>;
  playbackNext(): Promise<PlaybackSnapshot>;
  playbackPrevious(): Promise<PlaybackSnapshot>;
  playbackSetMode?(request: import('@music-bridge/contracts').PlaybackModeRequest): Promise<PlaybackSnapshot>;
  playbackPlayQueueIndex(index: number): Promise<PlaybackSnapshot>;
  replacePlaybackQueue(
    items: readonly PlaybackQueueRequestItem[],
    index: number,
  ): Promise<PlaybackSnapshot>;
  appendPlaybackQueue(items: readonly PlaybackQueueRequestItem[]): Promise<PlaybackSnapshot>;
  insertNextPlayback(items: readonly PlaybackQueueRequestItem[]): Promise<PlaybackSnapshot>;
  browseRoonAlbums(page: PageRequest): Promise<RoonLibraryPage>;
  browseRoonArtists(page: PageRequest): Promise<RoonLibraryPage>;
  browseRoonGenres(page: PageRequest): Promise<RoonLibraryPage>;
  browseRoonPlaylists(page: PageRequest): Promise<RoonLibraryPage>;
  browseRoonAlbum(reference: string, page: PageRequest): Promise<RoonLibraryPage>;
  browseRoonArtist(reference: string, page: PageRequest): Promise<RoonLibraryPage>;
  browseRoonGenre(reference: string, page: PageRequest): Promise<RoonLibraryPage>;
  browseRoonPlaylist(reference: string, page: PageRequest): Promise<RoonLibraryPage>;
  searchRoonLibrary(query: string, page: PageRequest, kind?: 'track' | 'album' | 'artist'): Promise<RoonLibraryPage>;
  getRoonImage(reference: string, options?: RoonImageOptions): Promise<RoonImageResult>;
  playRoonTrack(reference: string, zoneId: string, queueReferences?: readonly string[], contextHandle?: string): Promise<{ started: true }>;
  queueRoonTrack(reference: string, zoneId: string): Promise<{ queued: true }>;
  stopRoonTransport(): Promise<{ stopped: true }>;
  listZones(): readonly PublicRoonZone[];
  selectZone(zoneId: string): Promise<PublicBridgeState>;
}

export interface BridgeRuntimeOptions {
  /** 仅可信 Owner 组合选择；不从 IPC、env 或用户设置取得容量。 */
  localScanReadProfile?: 'bulk-v2';
  localMediaNetwork?: import('./config/config.js').TrustedLocalMediaNetwork;
  /** 仅可信桌面组合层注入原生音频引擎与 64-bit DSP 配置目录。 */
  audioEngine?: {
    binaryPath: string | null;
    acousticsBinaryPath?: string | null;
    karaokeBinaryPath?: string | null;
    acousticWorkerBinaryPath?: string | null;
    ffmpegPath?: string | null;
    dataDirectory: string;
    listLoudnessCandidates?: (signal?: AbortSignal, tracks?: ReadonlySet<string>) => Promise<readonly LoudnessScanCandidate[]>;
  };
  /** 仅可信桌面组合层启用；不读取环境、Renderer 或公开配置。 */
  enableRoonLanMedia?: boolean;
  datasetOwnerEndpoint?: DatasetOwnerEndpoint;
  collectionDatasetIdentity?: DatasetIdentity;
  /** 仅由受信任的 Core 组合层注入；不从 Renderer 或系统 PATH 自动配置。 */
  recordingConverter?: FfmpegConverter;
  recordingOutputHelper?: PinnedOutputHelper;
  recordingDeviceOutputHelper?: PinnedDeviceOutputHelper;
  /** 编译期可信候选；缺失为 null，绝不从 env/IPC/普通配置补造。 */
  recordingGateBCandidate?: GateBCandidateIdentity | null;
  /** 由已打开的数据集选择层给出，不能使用默认路径猜测恢复库。 */
  recordingLeaseDatabaseFile?: string;
  /** 仅Core冷启按实际dataset与持久pending运行核验；缺省不得在持久库开放设备。 */
  recordingOutputRunRecovery?: OutputRunRecoveryState;
  collectionRepository?: CollectionRepository;
  backupWorkflowStore?: BackupWorkflowStore;
  backupPrivateRoot?: RootCapability;
  backupContentBinding?: ArchiveContentBinding;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  roonSdk?: RoonSdk;
  now?: () => number;
  onEvent?: (event: CoreRuntimeEvent) => void;
  playbackEventProtocol?: PlaybackEventProtocol;
  onRoonTimeShape?: (summary: RoonTimeShapeSummary) => void;
  onRoonBrowseShape?: (summary: RoonBrowseShapeSummary) => void;
  onRoonImageShape?: (summary: RoonImageShapeSummary) => void;
  favoriteRepository?: LocalFavoriteRepository;
  lyricsMatchRepository?: LyricsMatchRepository;
  recommendationsDbPath?: string;
  governanceDbPath?: string;
  collectionDbPath?: string;
  /** 宿主固定签入的 cue-ffmpeg 信任锚（null 表示显式不可用并 fail-closed）。 */
  cueNative?: { root: string; manifestSha256: string } | null;
}

function publicRoonStatus(
  status: BridgeState['roon']['status'],
): PublicBridgeState['roon'] {
  switch (status) {
    case 'discovering':
      return 'discovering';
    case 'paired':
      return 'paired';
    case 'ready':
    case 'playing':
    case 'paused':
      return 'ready';
    case 'error':
      return 'disconnected';
  }
}

export function toPublicBridgeState(
  state: BridgeState,
  runtime: PublicBridgeState['runtime'],
): PublicBridgeState {
  return {
    runtime,
    roon: publicRoonStatus(state.roon.status),
    provider: state.neteaseConfigured ? 'configured' : 'missing',
    activeStreamCount: state.activeStreamCount,
    activePlaybackPresent:
      state.activePlayback !== undefined || state.activeRoonPlayback !== undefined,
  };
}

function eventWithState(
  event: 'core.ready' | 'core.health' | 'roon.changed',
  state: PublicBridgeState,
): CoreRuntimeEvent {
  return {
    version: 1,
    event,
    payload: { state },
  } as TypedIpcEvent;
}

function eventWithAuthState(state: PublicAuthState): CoreRuntimeEvent {
  return {
    version: 1,
    event: 'auth.changed',
    payload: { state },
  } as TypedIpcEvent;
}

function emptyPlaybackState(): PlaybackSnapshot {
  return {
    state: 'idle',
    queue: {
      items: [],
      index: -1,
      hasNext: false,
      hasPrevious: false,
    },
    positionMs: 0,
    canNext: false,
    canPrevious: false,
    canStop: false,
    canPause: false,
    canResume: false,
  };
}

function localDayKey(now = Date.now()): string {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const PLAYBACK_STARTUP_DIAGNOSTIC_EVENTS: Record<PlaybackStartupStage, string> = {
  'metadata-ready': 'playback_metadata_ready',
  'stream-url-ready': 'playback_stream_url_ready',
  'gateway-preflight-ready': 'playback_gateway_preflight_ready',
  'roon-session-began': 'playback_roon_session_began',
  'roon-playing': 'playback_roon_playing',
};

export function createBridgeRuntime(options: BridgeRuntimeOptions = {}): CoreRuntime {
  if (options.datasetOwnerEndpoint && (options.collectionRepository || options.backupWorkflowStore || options.collectionDatasetIdentity)) {
    throw new Error('远程数据集所有者不能与本地数据库实例并存。');
  }
  const config = loadConfig(options.env);
  const logger = options.logger ?? createLogger(config.logLevel);
  const diagnostics = new DiagnosticRingBuffer();
  const localRoonDiagnostics = new DiagnosticRingBuffer(50);
  const roonIntegration = createRoonIntegrationDiagnostics(diagnostics);
  let localDiagnosticSequence = 0;
  const registry = new StreamRegistry();
  const netease = new NeteaseClient(config.neteaseCookie, undefined, undefined, {
    requestMaximumActive: 14,
    requestMaximumInteractive: 10,
    requestMaximumQueued: 64,
  });
  const qrLogin = new QrLoginStateMachine(netease);
  if (netease.configured) qrLogin.markAuthorized();
  // 仅原生停止的闭集阶段进入既有导出ring；其余Adapter日志保持原通道。
  const adapterLogger: Logger = {
    debug: (event, fields) => logger.debug(event, fields),
    warn: (event, fields) => { try { roonIntegration.log(event, fields); } catch { /* 诊断不影响原流程。 */ } logger.warn(event, fields); },
    error: (event, fields) => logger.error(event, fields),
    info: (event, fields) => {
      try { roonIntegration.log(event, fields); } catch { /* 诊断不影响原流程。 */ }
      if (event === 'roon_transport_stop_stage') {
        try {
          const value = fields ?? {};
          const { phase, outcome, code, diagnosticId, durationMs } = value;
          const matchKeys = ['coreMatches', 'connectionMatches', 'targetMatches', 'zoneMatches',
            'outputsMatch', 'beforeInactive', 'currentInactive', 'revisionAdvanced'] as const;
          if (['dispatch', 'callback', 'zone-confirm'].includes(phase as string)
            && ['begin', 'success', 'error', 'timeout', 'rejected', 'idempotent', 'fresh'].includes(outcome as string)
            && ['NONE', 'UNKNOWN', 'ROON_TIMEOUT', 'ROON_ZONE_NOT_SELECTED', 'ROON_TRANSPORT_UNAVAILABLE', 'BAD_REQUEST', 'INTERNAL_ERROR'].includes(code as string)
            && (diagnosticId === undefined || (typeof diagnosticId === 'string'
              && /^roon-stop-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(diagnosticId)))
            && Number.isSafeInteger(durationMs) && (durationMs as number) >= 0 && (durationMs as number) <= 86_400_000
            && matchKeys.every(key => value[key] === null || typeof value[key] === 'boolean')) {
            diagnostics.record({ component: 'core', level: ['error', 'timeout', 'rejected'].includes(outcome as string) ? 'warn' : 'info',
              event: 'roon_transport_stop_stage', code: code as string,
              ...(typeof diagnosticId === 'string' ? { diagnosticId } : {}),
              durationMs: durationMs as number,
              // 匹配位顺序由上方闭数组固定，?仅表示本次尚未取得，不能当作匹配。
              state: `${phase}.${outcome}|${matchKeys.map(key => value[key] === null ? '?' : value[key] ? '1' : '0').join('')}` });
          }
        } catch { /* 诊断复制失败不改变原Logger或停止结果。 */ }
      }
      logger.info(event, fields);
    },
  };
  const roon = new RoonAudioInputAdapter(adapterLogger, options.roonSdk, {
    mode: config.mode,
    iconPort: config.remoteStreamPort ?? config.streamPort,
    ...(config.roonCoreHost ? { coreHost: config.roonCoreHost } : {}),
    ...(config.roonCorePort ? { corePort: config.roonCorePort } : {}),
    ...(options.enableRoonLanMedia === true && config.mode === 'local-core' ? {
      onCoreNetworkChanged: async (connection: { localAddress: string; remoteAddress: string } | undefined) => {
        // 回环 Core 使用原入口；远端只使用本次配对连接实际采用的网卡和 peer。
        const loopback = connection?.remoteAddress === '127.0.0.1' || connection?.remoteAddress === '::1';
        await gateway.configureRoonMedia(connection && !loopback ? createTrustedRoonMediaPeer(connection) : undefined);
      },
      isTrustedMediaOrigin: (origin: string) => gateway.isTrustedRoonMediaOrigin(origin),
    } : {}),
    onIntegrationDiagnostic: (request, event) => {
      try { roonIntegration.playback(gateway.getMediaDiagnosticId(request.mediaUrl), event); } catch { /* 诊断不改变播放。 */ }
    },
    ...(options.onRoonTimeShape ? { onTimeShape: options.onRoonTimeShape } : {}),
    ...(options.onRoonBrowseShape ? { onBrowseShape: options.onRoonBrowseShape } : {}),
    ...(options.onRoonImageShape ? { onImageShape: options.onRoonImageShape } : {}),
  });
  let emitAudioEngineSnapshot: (state: import('@music-bridge/contracts').AudioEngineSnapshot) => void = () => undefined;
  let emitAcousticsSnapshot: (state: import('@music-bridge/contracts').AcousticsSnapshot) => void = () => undefined;
  let emitBackgroundEnginesSnapshot: (state: import('@music-bridge/contracts').BackgroundEngineSnapshot) => void = () => undefined;
  let emitKaraokeSnapshot: (state: import('@music-bridge/contracts').KaraokeSnapshot) => void = () => undefined;
  let emitMusicAnalysisOverview: (state: import('@music-bridge/contracts').MusicAnalysisOverview) => void = () => undefined;
  let pauseOrdinaryForAcoustics: () => Promise<void> = async () => undefined;
  let shouldYieldLoudnessScanFn: () => boolean = () => false;
  let getLoudnessConcurrencyFn: () => number = () => 6;
  const audioEngine = options.audioEngine
    ? new AudioEngineCoordinator({
        binaryPath: options.audioEngine.binaryPath,
        ...(options.audioEngine.ffmpegPath !== undefined ? { ffmpegPath: options.audioEngine.ffmpegPath } : {}),
        dataDirectory: options.audioEngine.dataDirectory,
        roon,
        logger,
        ...(options.audioEngine.listLoudnessCandidates
          ? { listLoudnessCandidates: options.audioEngine.listLoudnessCandidates }
          : {}),
        shouldYieldLoudnessScan: () => shouldYieldLoudnessScanFn(),
        getLoudnessConcurrency: () => getLoudnessConcurrencyFn(),
        onSnapshotChanged: (state) => emitAudioEngineSnapshot(state),
      })
    : undefined;
  const acoustics = options.audioEngine
    ? new AcousticsCoordinator({
        binaryPath: options.audioEngine.acousticsBinaryPath ?? null,
        dataDirectory: options.audioEngine.dataDirectory,
        logger,
        ...(audioEngine
          ? {
              audioBridge: {
                getConfig: () => audioEngine.store.getConfig(),
                applyRoomCorrectionRuntime: (rc) => audioEngine.applyRoomCorrectionRuntime(rc),
                restoreDspConfigSnapshot: (cfg) => audioEngine.restoreDspConfigSnapshot(cfg),
                isRecordingLocked: () => audioEngine.isRecordingPureDirectLocked(),
                pauseOrdinaryPlaybackForAcoustics: () => pauseOrdinaryForAcoustics(),
              },
            }
          : {}),
        onSnapshotChanged: (state) => emitAcousticsSnapshot(state),
      })
    : undefined;
  const activeOutputPort = audioEngine ? audioEngine.outputPort : roon;
  const roonLibrary = createRoonPublicLibrary(
    () => roon.getLibraryService(),
    {
      incrementalPlaybackContexts: (options.env ?? process.env).MUSIC_BRIDGE_INCREMENTAL_ROON_QUEUE !== '0',
      // 仅在实际读取时求值；构造阶段尚未建立 Controller 和凭据代。
      getPageCacheScope: () => JSON.stringify([shutdownStarted, credentialGeneration, ...getRoonReadIdentity()]),
      ...(options.onRoonImageShape ? { onImageShape: options.onRoonImageShape } : {}),
    },
  );
  const favoriteRepository = options.favoriteRepository ?? createLocalFavoriteRepository(
    path.join(process.cwd(), '.musicbridge-favorites.json'),
  );
  const recommendationsDbPath = options.recommendationsDbPath
    ?? (options.favoriteRepository ? ':memory:' : path.join(process.cwd(), 'recommendations.v1.sqlite'));
  const governanceDbPath = options.governanceDbPath
    ?? (options.favoriteRepository ? ':memory:' : path.join(process.cwd(), 'library-governance.v1.sqlite'));
  const collectionDbPath = options.collectionDbPath ?? path.join(process.cwd(), 'collection.v1.sqlite');
  let recommendationsStore: RecommendationsStore | undefined;
  let mousaDaily35: MousaDaily35Service | undefined;
  let sharedLocalCatalogReader: ReturnType<typeof createReadOnlyLocalCatalogReader> | undefined;
  let governanceStore: LibraryGovernanceStore | undefined;
  let governanceProjector: GovernanceOverlayProjector | undefined;
  let libraryGovernance: LibraryGovernanceService | undefined;
  let refreshConfirmedLyrics: ((id:string) => void) | undefined;
  // 独立 Mousa 个人身份：主账号固定为稳定 `mousa:owner`（Mayers），绝不随网易云登录/登出/切换账号而变动。
  const resolveDaily35AccountDomain = (): string => 'mousa:owner';
  try {
    governanceStore = new LibraryGovernanceStore(governanceDbPath);
    governanceProjector = new GovernanceOverlayProjector(governanceStore);
  } catch {
    governanceStore = undefined;
    governanceProjector = undefined;
  }
  const exportAudioSyncData = audioEngine
    ? () => ({
        loudnessByRelative: audioEngine.loudnessStore.exportByRelativePath(),
        portableState: audioEngine.store.exportPortableState(),
      })
    : undefined;
  const importAudioSyncData = audioEngine
    ? (
        data: { loudnessByRelative?: Record<string, unknown>; portableState?: unknown },
        resolveTrackByRelative: (relativePath: string) => {
          trackKey: string;
          albumKey: string;
          relativePath: string;
          fileSignature?: string;
        } | null,
      ) => {
        if (data.loudnessByRelative && typeof data.loudnessByRelative === 'object') {
          audioEngine.loudnessStore.importByRelativePath(
            data.loudnessByRelative as Record<string, PortableLoudnessEntry>,
            (rel) => resolveTrackByRelative(rel),
          );
        }
        if (data.portableState && typeof data.portableState === 'object') {
          audioEngine.store.importPortableState(data.portableState as Partial<PortableAudioEngineState>);
        }
        audioEngine.emitSnapshotNow();
      }
    : undefined;
  let acousticIndex: FileAudioIndexPort | undefined;
  let musicAnalysis: MusicAnalysisService | undefined;
  try {
    recommendationsStore = new RecommendationsStore(recommendationsDbPath);
    try {
      recommendationsStore.migrateOwnerLegacyDomainsToStable('mousa:owner', options.now?.() ?? Date.now());
    } catch {
      // non-fatal idempotent owner migration
    }
    const localCatalogReader = createReadOnlyLocalCatalogReader(
      collectionDbPath,
      governanceStore,
      () => musicAnalysis?.getSemanticInsightLookup(),
    );
    sharedLocalCatalogReader = localCatalogReader;
    const acousticIndexDir = path.join(path.dirname(recommendationsDbPath), 'recommendations-index');
    acousticIndex = new FileAudioIndexPort(acousticIndexDir);
    mousaDaily35 = new MousaDaily35Service({
      store: recommendationsStore,
      getAccountDomain: resolveDaily35AccountDomain,
      netease,
      enableCloudTaste: true,
      localCatalog: localCatalogReader,
      audioIndex: acousticIndex,
      getSemanticInsights: () => musicAnalysis?.getSemanticInsightLookup(),
      allowDesktopCueSegments: true,
      ...(options.now ? { now: options.now } : {}),
    });
    if (recommendationsDbPath !== ':memory:' && collectionDbPath) {
      const warmTimer = setTimeout(() => {
        if (shutdownStarted) return;
        void mousaDaily35?.getLocalChannelPreviewsAsync().catch(() => {});
      }, 12_000);
      warmTimer.unref();
    }
    if (governanceStore) {
      libraryGovernance = new LibraryGovernanceService({
        collectionDbPath,
        store: governanceStore,
        netease,
        isOnlineAllowed: () => fs.existsSync(path.join(path.dirname(path.resolve(collectionDbPath)), 'recognition-online.enabled')),
        onLyricsConfirmed: id => refreshConfirmedLyrics?.(id),
        onGovernanceMutated: () => {
          localCatalogReader.invalidateCache?.();
          mousaDaily35?.invalidateLocalChannelCache();
          governanceProjector?.invalidate();
        },
        ...(exportAudioSyncData ? { exportAudioSyncData } : {}),
        ...(importAudioSyncData ? { importAudioSyncData } : {}),
        ...(options.cueNative !== undefined ? { cueNative: options.cueNative } : {}),
      });
    }
  } catch {
    recommendationsStore = undefined;
    mousaDaily35 = undefined;
  }
  if (!libraryGovernance && governanceStore) {
    try {
      libraryGovernance = new LibraryGovernanceService({
        collectionDbPath,
        store: governanceStore,
        netease,
        isOnlineAllowed: () => fs.existsSync(path.join(path.dirname(path.resolve(collectionDbPath)), 'recognition-online.enabled')),
        onLyricsConfirmed: id => refreshConfirmedLyrics?.(id),
        onGovernanceMutated: () => {
          governanceProjector?.invalidate();
        },
        ...(exportAudioSyncData ? { exportAudioSyncData } : {}),
        ...(importAudioSyncData ? { importAudioSyncData } : {}),
        ...(options.cueNative !== undefined ? { cueNative: options.cueNative } : {}),
      });
    } catch {
      libraryGovernance = undefined;
    }
  }
  const bgDataDir = options.audioEngine?.dataDirectory
    ?? (governanceDbPath !== ':memory:' ? path.dirname(governanceDbPath) : process.cwd());
  const bgModelsDir = path.resolve(bgDataDir, '..', 'models');
  let backgroundEngines: BackgroundEngineManager | undefined;
  let mediaBusy = () => true;
  try {
    const mapJobState = (s: string | undefined): import('@music-bridge/contracts').BackgroundTaskState => {
      if (s === 'running') return 'running';
      if (s === 'completed') return 'completed';
      if (s === 'error') return 'error';
      if (s === 'stopped') return 'idle';
      return 'idle';
    };
    backgroundEngines = new BackgroundEngineManager({
      dataDir: bgDataDir,
      modelsDir: bgModelsDir,
      ...(options.audioEngine?.acousticWorkerBinaryPath ? { workerBinaryPath: options.audioEngine.acousticWorkerBinaryPath } : {}),
      ...(options.audioEngine?.ffmpegPath ? { ffmpegBinaryPath: options.audioEngine.ffmpegPath } : {}),
      probes: {
        getLibraryScanStatus: () => backgroundEngines?.scanActivity() ?? null,
        automaticEnabled: () => libraryGovernance?.automaticProcessingEnabled() === true,
        onlineAllowed: () => fs.existsSync(path.join(bgDataDir,'recognition-online.enabled')),
        isMediaBusy: () => mediaBusy(),
        getDurationScanStatus: () => {
          const st = libraryGovernance?.getDurationScanStatus();
          if (!st) return null;
          const mapped = mapJobState(st.state);
          return {
            state: mapped,
            startedAt: st.startedAt ?? 0,
            detail: st.state === 'stopped' ? '已停止时长分析' : '本批补齐 ' + st.resolvedInRun + ' 首 · 跳过 ' + st.skippedInRun + ' 首',
            current: st.cachedCount,
            total: st.totalTracks,
            ...(st.error ? { error: st.error } : {}),
            updatedAt: st.updatedAt,
            canStart: mapped !== 'running',
            canStop: mapped === 'running',
          };
        },
        controlDurationScan: async (action,scope) => {
          if (!libraryGovernance) return false;
          if (action === 'start' || action === 'resume') {
            const job = libraryGovernance.startDurationScan(scope);
            return job.state === 'running' || job.scannedInRun > 0;
          }
          if (action === 'stop' || action === 'pause') {
            libraryGovernance.stopDurationScan();
            return true;
          }
          return false;
        },
        getArtworkQueueStatus: () => {
          const st = libraryGovernance?.getArtworkBatchStatus();
          if (!st) return null;
          const mapped = mapJobState(st.state);
          return {
            state: mapped,
            current: st.processedAlbums,
            total: st.totalAlbums,
            startedAt: st.startedAt ?? 0,
            detail: mapped === 'running' ? st.currentAlbumLabel ?? '正在核对封面'
              : '采用 ' + st.appliedCount + ' 张 · 低置信跳过 ' + st.skippedLowConfidence + ' 张 · 失败 ' + st.failedCount + ' 张',
            ...(st.failedCount > 0 && st.appliedCount === 0 && st.skippedLowConfidence === 0 && mapped === 'completed' ? { state: 'error' as const } : {}),
            ...(st.error ? { error: st.error } : {}),
            updatedAt: st.updatedAt,
            canStart: mapped !== 'running',
            canStop: mapped === 'running',
          };
        },
        controlArtworkQueue: async (action) => {
          if (!libraryGovernance) return false;
          if (action === 'start' || action === 'resume') {
            libraryGovernance.startArtworkBatch({ privateOnly: true });
            return true;
          }
          if (action === 'stop' || action === 'pause') {
            libraryGovernance.stopArtworkBatch();
            return true;
          }
          return false;
        },
        getLoudnessScanStatus: () => {
          const snap = audioEngine?.getSnapshot();
          if (!snap) return null;
          const ls = snap.loudnessStatus;
          const run = audioEngine!.loudnessScanner.lastRun;
          const workers = backgroundEngines?.getEffectiveWorkerCount();
          const detail = ls.scanning && ls.currentTrackTitle
            ? (workers ? `并行 ${workers} 核 · ${ls.currentTrackTitle}` : ls.currentTrackTitle)
            : ls.currentTrackTitle ?? undefined;
          return {
            state: ls.scanning ? 'running' : run.state === 'stopped' ? 'idle' : run.state,
            startedAt: run.startedAt,
            current: ls.analyzedTracks,
            total: ls.totalTracks,
            detail: ls.scanning ? detail ?? '正在分析响度' : '本批分析 ' + run.analyzed + ' 首 · 失败 ' + run.failed + ' 首',
            updatedAt: Date.now(),
            canStart: !ls.scanning,
            canStop: ls.scanning,
          };
        },
        controlLoudnessScan: async (action, scope) => {
          if (!audioEngine) return false;
          if (action === 'start' || action === 'resume') {
            const status = await audioEngine.startLoudnessScan(scope?.tracks);
            return status.scanning;
          }
          if (action === 'stop' || action === 'pause') {
            audioEngine.stopLoudnessScan();
            return true;
          }
          return false;
        },
        getReleaseRecognitionStatus: () => {
          const st = libraryGovernance?.getReleaseRecognitionStatus();
          if (!st) return null;
          const mapped = mapJobState(st.state);
          const summaryParts: string[] = [];
          if (mapped === 'running' && st.totalReleases > 0) {
            summaryParts.push(`本批 ${st.processedReleases}/${st.totalReleases}`);
          }
          if (st.exactEditionCount > 0) summaryParts.push(`精确版 ${st.exactEditionCount}`);
          if (st.conflictCount > 0) summaryParts.push(`待确认 ${st.conflictCount}`);
          if (st.remainingReleases && st.remainingReleases > 0) summaryParts.push(`余 ${st.remainingReleases} 张`);
          const detail = st.currentRelease
            ? `${st.currentRelease}${summaryParts.length ? ` · ${summaryParts.join(' · ')}` : ''}`
            : summaryParts.join(' · ') || undefined;
          return {
            state: mapped,
            current: st.processedReleases,
            total: st.totalEligibleReleases ?? st.totalReleases,
            ...(detail ? { detail } : {}),
            ...(st.error ? { error: st.error } : {}),
            ...(st.startedAt ? { startedAt: st.startedAt } : {}),
            updatedAt: st.updatedAt,
            canStart: mapped !== 'running',
            canStop: mapped === 'running',
          };
        },
        controlReleaseRecognition: async (action, opts) => {
          if (!libraryGovernance) return false;
          if (action === 'start' || action === 'resume') {
            const st = libraryGovernance.startReleaseRecognition({
              onlyPending: opts?.onlyPending ?? true,
              maxReleases: opts?.maxReleases ?? 200,
              ...(opts?.cursor ? { cursor: opts.cursor } : {}),
              ...(opts?.scope ? { trackIds: opts.scope.tracks } : {}),
            });
            if (st.state === 'error') return { ok: false, message: st.error ?? '整张发行识别启动失败' };
            return true;
          }
          if (action === 'stop' || action === 'pause') {
            libraryGovernance.stopReleaseRecognition();
            return true;
          }
          return false;
        },
        waitForReleaseRecognition: async () => {
          if (!libraryGovernance) return null;
          return libraryGovernance.waitForReleaseRecognitionJob();
        },
        getReleaseRecognitionBackfillState: () => {
          if (!libraryGovernance) return null;
          const cfg = libraryGovernance.getRecognitionConfig();
          return {
            enabled: cfg.autoBackfillEnabled !== false,
            cursor: libraryGovernance.getRecognitionBackfillCursor(),
            retryPendingCount: cfg.retryPendingCount ?? 0,
          };
        },
        setReleaseRecognitionBackfillCursor: (cursor) => {
          libraryGovernance?.setRecognitionBackfillCursor(cursor);
        },
        getAutoPipelineUserPaused: () => libraryGovernance?.getAutoPipelineUserPaused() ?? false,
        setAutoPipelineUserPaused: (paused) => {
          libraryGovernance?.setAutoPipelineUserPaused(paused);
        },
        getLyricsBatchStatus: () => {
          const st = libraryGovernance?.getLyricsBatchStatus();
          if (!st) return null;
          const mapped = mapJobState(st.state);
          const detailParts: string[] = [];
          detailParts.push(`已补全 ${st.writtenCount} 首 · 跳过 ${st.skippedCount} 首 · 失败 ${st.failedCount} 首`);
          if (st.currentTrackLabel) detailParts.push(st.currentTrackLabel);
          const detail = detailParts.length > 0 ? detailParts.join(' · ') : undefined;
          return {
            state: mapped,
            current: st.processedTracks,
            total: st.totalTracks,
            startedAt: st.startedAt ?? 0,
            ...(st.failedCount > 0 && st.writtenCount === 0 && st.skippedCount === 0 && mapped === 'completed' ? { state: 'error' as const } : {}),
            ...(detail ? { detail } : {}),
            ...(st.error ? { error: st.error } : {}),
            updatedAt: st.updatedAt,
            canStart: mapped !== 'running',
            canStop: mapped === 'running',
          };
        },
        controlLyricsBatch: async (action) => {
          if (!libraryGovernance) return false;
          if (action === 'start' || action === 'resume') {
            const st = libraryGovernance.startLyricsBatch({ privateOnly: true });
            if (st.state === 'error') return { ok: false, message: st.error ?? '歌词批量补全启动失败' };
            return { ok: true, message: '已启动歌词补齐，结果仅存入 Mousa 私有库' };
          }
          if (action === 'stop' || action === 'pause') {
            libraryGovernance.stopLyricsBatch();
            return true;
          }
          return false;
        },
        getCueSplitBatchStatus: () => {
          const st = libraryGovernance?.getCueSplitBatchStatus();
          if (!st) return null;
          const mapped = mapJobState(st.state);
          return {
            state: mapped,
            current: st.processedDiscs,
            total: st.totalDiscs,
            ...(st.currentDiscLabel ? { detail: st.currentDiscLabel } : {}),
            ...(st.error ? { error: st.error } : {}),
            updatedAt: st.updatedAt,
            canStart: mapped !== 'running',
            canStop: mapped === 'running',
          };
        },
        controlCueSplitBatch: async (action) => {
          if (!libraryGovernance) return false;
          if (action === 'start' || action === 'resume') {
            const st = libraryGovernance.startCueSplitBatch({});
            if (st.state === 'error') return { ok: false, message: st.error ?? '整轨分轨启动失败' };
            return true;
          }
          if (action === 'stop' || action === 'pause') {
            libraryGovernance.stopCueSplitBatch();
            return true;
          }
          return false;
        },
        getGenreEnrichStatus: () => {
          const st = libraryGovernance?.getOnlineGenreEnrichStatus();
          if (!st) return null;
          const mapped = mapJobState(st.state);
          return {
            state: mapped,
            current: st.processedAlbums,
            total: st.totalAlbums,
            ...(st.currentAlbum ? { detail: st.currentAlbum } : {}),
            ...(st.error ? { error: st.error } : {}),
            updatedAt: st.updatedAt,
            canStart: mapped !== 'running',
            canStop: mapped === 'running',
          };
        },
        controlGenreEnrich: async (action) => {
          if (!libraryGovernance) return false;
          if (action === 'start' || action === 'resume') {
            const st = libraryGovernance.startOnlineGenreEnrich({});
            if (st.state === 'error') return { ok: false, message: st.error ?? '双轴流派在线补全启动失败' };
            return true;
          }
          if (action === 'stop' || action === 'pause') {
            libraryGovernance.stopOnlineGenreEnrich();
            return true;
          }
          return false;
        },
        getSacdExtractStatus: () => {
          const st = libraryGovernance?.getSacdExtractStatus();
          if (!st) return null;
          const mapped = st.sacdExtractAvailable ? mapJobState(st.state) : 'unavailable';
          return {
            state: mapped,
            current: st.processedMasters,
            total: st.totalMasters,
            ...(st.currentIso ? { detail: st.currentIso } : {}),
            ...(st.error ? { error: st.error } : {}),
            updatedAt: st.updatedAt,
            canStart: st.sacdExtractAvailable && mapped !== 'running',
            canStop: mapped === 'running',
          };
        },
        controlSacdExtract: async (action) => {
          if (!libraryGovernance) return false;
          if (action === 'start' || action === 'resume') {
            const st = libraryGovernance.startSacdExtract({});
            if (st.state === 'error') return { ok: false, message: st.error ?? 'SACD DSF 提取启动失败' };
            return true;
          }
          if (action === 'stop' || action === 'pause') {
            libraryGovernance.stopSacdExtract();
            return true;
          }
          return false;
        },
        getAudioIndexStats: () => {
          const stats = acousticIndex?.getIndexStats();
          if (!stats) return null;
          return {
            indexVersion: stats.indexVersion,
            schemaVersion: 2,
            trackCount: stats.trackCount,
            cueTrackCount: stats.cueTrackCount,
          };
        },
        getTotalCatalogTracks: () => {
          try {
            return libraryGovernance?.cachedPlayableCount() ?? 0;
          } catch {
            return 0;
          }
        },
        getPendingAcousticTrackCount: () => {
          try {
            return acousticIndex?.countUnindexedTracks?.(path.join(bgDataDir, 'collection.v1.sqlite')) ?? 0;
          } catch {
            return 0;
          }
        },
        reloadAudioIndex: () => {
          acousticIndex?.reload?.();
        },
        isHiResPlaybackActive: () => {
          const tel = audioEngine?.getSnapshot().telemetry;
          if (!tel || tel.state !== 'playing') return false;
          return tel.dopActive || (tel.outputSampleRateHz ?? 0) > 48000 || (tel.inputSampleRateHz ?? 0) > 48000;
        },
        isAcousticsMeasurementActive: () => {
          const ac = acoustics?.getSnapshot();
          if (!ac) return false;
          return ['preflight', 'level_testing', 'measuring', 'reverifying', 'capturing'].includes(String(ac.sessionState));
        },
        runSafeAutoRules: scope => {
          if (!libraryGovernance) return { appliedTotal: 0, appliedRules: [], summary: '媒体治理服务未就绪' };
          return libraryGovernance.runSafeAutoRules(scope);
        },
        startPrivateArtworkBatch: (scope,localOnly) => {
          if (!libraryGovernance) return false;
          const st = libraryGovernance.startArtworkBatch({ bucket: 'missing-artwork', overwriteExisting: false, privateOnly: true, scope, localOnly });
          return st.state === 'running';
        },
        startPrivateLyricsBatch: scope => {
          if (!libraryGovernance) return false;
          const st = libraryGovernance.startLyricsBatch({ privateOnly: true, scope });
          return st.state === 'running';
        },
        runSemanticTagging: () => musicAnalysis
          ? musicAnalysis.runSemanticTaggingForPipeline()
          : Promise.resolve({ taggedCount: 0, skipped: true, summary: '未挂载声学语义分析服务' }),
        stopSemanticTagging: () => musicAnalysis?.stopJob(),
        getPendingSemanticCount: () => musicAnalysis?.getPendingSemanticCount() ?? 0,
        getAutoPipelinePendingCounts: () => {
          try {
            // 始终优先读取零阻塞缓存快照，严禁在同步探针回调里触发 15 万首冷重建卡死 Roon 心跳。
            const h = libraryGovernance?.getCachedHealthReport();
            if (!h) return null;
            const ls = audioEngine?.getSnapshot().loudnessStatus;
            const rulesPending = h
              ? h.mojibakePendingCount
                + h.artistAliasPendingCount
                + h.inferableMissingMetadataCount
                + h.editionPendingCount
                + (h.autoClassifiableGenreCount ?? 0)

              : 0;
            return {
              rulesPending,
              durationMissing: h?.durationMissingCount ?? 0,
              loudnessPending: ls?.pendingTracks ?? 0,
              artworkMissing: h?.artworkMissingCount ?? 0,
              lyricsMissing: h?.missingLyricsCount ?? 0,
            };
          } catch {
            return null;
          }
        },
        onPolicyChanged: () => {
          audioEngine?.loudnessScanner.notifyConcurrencyChanged();
        },
        onSnapshotChanged: (state) => emitBackgroundEnginesSnapshot(state),
      },
    });
    getLoudnessConcurrencyFn = () => backgroundEngines?.getEffectiveWorkerCount() ?? 6;
  } catch {
    backgroundEngines = undefined;
  }
  let karaoke: KaraokeService | undefined;
  if (options.audioEngine) {
    try {
      const runtimeDataDir = options.audioEngine.dataDirectory;
      const resolvedCollectionDb = path.isAbsolute(collectionDbPath)
        ? collectionDbPath
        : path.join(runtimeDataDir, 'collection.v1.sqlite');
      const acousticDir = path.join(runtimeDataDir, 'recommendations-index');
      karaoke = new KaraokeService({
        collectionDbPath: resolvedCollectionDb,
        karaokeEngineBinaryPath: options.audioEngine.karaokeBinaryPath ?? null,
        ffmpegPath: options.audioEngine.ffmpegPath ?? null,
        privateLyricsReader: (trackId) => libraryGovernance?.getCachedLyricsSnapshot(trackId) ?? null,
        onlineLyricsFetcher: async (meta) => {
          try {
            if (!libraryGovernance) return null;
            const cands = await libraryGovernance.searchTrackLyrics({
              trackId: meta.trackId,
              query: `${meta.title} ${meta.artist}`.trim(),
            });
            const best = cands.find((c) => c.synced && c.lrcText?.trim());
            return best?.lrcText ?? null;
          } catch {
            return null;
          }
        },
        onBeforeAcquireAudioDevice: () => pauseOrdinaryForAcoustics(),
        onTrackAnalyzed: (info) => {
          musicAnalysis?.upsertTheoryInsight(info);
        },
        onChanged: (state) => emitKaraokeSnapshot(state),
        logger,
      });
      musicAnalysis = new MusicAnalysisService({
        dataDir: runtimeDataDir,
        acousticIndexDir: acousticDir,
        collectionDbPath: resolvedCollectionDb,
        karaokeEngine: karaoke.engine,
        ffmpegPath: options.audioEngine.ffmpegPath ?? null,
        ...(backgroundEngines
          ? { encodeTextPrompt: (promptEn: string) => backgroundEngines!.encodeTextPrompt(promptEn) }
          : {}),
        getHeartedSourceEntityIds: async () => {
          const set = new Set<string>();
          try {
            const hearts = await mousaDaily35?.listHearts({ limit: 2000, offset: 0 });
            for (const h of hearts?.items ?? []) {
              for (const src of h.sources) {
                if (src.sourceEntityId) set.add(src.sourceEntityId);
              }
            }
          } catch { /* ignore */ }
          return set;
        },
        onChanged: (overview) => emitMusicAnalysisOverview(overview),
        onMutated: () => {
          sharedLocalCatalogReader?.invalidateCache?.();
          mousaDaily35?.invalidateLocalChannelCache();
        },
        logger,
      });
    } catch (err) {
      logger.warn('karaoke/musicAnalysis init failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  const lyricsMatchRepository = options.lyricsMatchRepository ?? createLyricsMatchRepository();
  const matchCache = createMatchCache();
  let matchLibraryAvailable = roon.getLibraryService() !== undefined;
  let scanReadAdmission: ScanReadAdmission | undefined;
  let scanPlaybackBudget: ReturnType<typeof createScanPlaybackBudget> | undefined;
  let observedRoonReadBusy = false;
  let observedRoonDisplayActivity = false;
  const sampleRoonReadBusy = () => {
    const state = activeOutputPort.getSelectedZonePlaybackState();
    if (state === 'playing' || state === 'loading') observedRoonReadBusy = true;
    else if (state === 'stopped') observedRoonReadBusy = false;
    // 暂停或观测丢失不证明已停止；初始从未活跃的离线来源仍可扫描。
    if (state === 'playing' || state === 'paused' || state === 'loading') observedRoonDisplayActivity = true;
    return state;
  };
  const gateway = new StreamGateway({
    host: config.streamHost,
    port: config.streamPort,
    publicBaseUrl: config.publicStreamBaseUrl,
    registry,
    logger: { ...logger,
      info: (event, fields) => { try { roonIntegration.log(event, fields); } catch { /* 诊断不改变传输。 */ } logger.info(event, fields); },
      warn: (event, fields) => { try { roonIntegration.log(event, fields); } catch { /* 诊断不改变传输。 */ } logger.warn(event, fields); },
    },
    remoteDevelopmentMode: config.mode === 'remote-core-development',
    ...(options.localMediaNetwork ? { localMediaNetwork: options.localMediaNetwork } : {}),
    onMediaReadActivityChanged: () => {
      scanPlaybackBudget?.interrupt();
      scanReadAdmission?.observe();
      if (gateway.getActiveMediaReadCount() > 0) {
        libraryGovernance?.interruptRecognitionForPlayback();
        audioEngine?.loudnessScanner.abortIfIdleBackfill();
      }
    },
  });
  let notifyProviderExpired: () => void = () => undefined;
  let resolveSmartSource: (track: TrackSummary) => Promise<SmartRoonResolution | undefined> = async () => undefined;
  const playbackObservation = (operation: RoonOperationOptions, zoneId?: string) => {
    if (operation.signal?.aborted) {
      throw new BridgeError('BAD_REQUEST', '播放操作已取消', {
        httpStatus: 409, details: { reason: 'operation_cancelled' }, cause: operation.signal.reason,
      });
    }
    const selected = roon.getSelectedZonePlaybackObservation();
    if (!selected || (zoneId !== undefined && selected.zoneId !== zoneId)
      || (operation.expectedZoneId !== undefined && selected.zoneId !== operation.expectedZoneId)) {
      throw new BridgeError('ROON_ZONE_NOT_SELECTED', '播放设备在准备期间已切换', { httpStatus: 409 });
    }
    return selected;
  };
  const controller = new BridgeController({
    isLocalPlaybackAllowed: () => publishPlaybackEvents.getProtocol()?.protocol==='compact-v1',
    onReadPriorityChanged: () => {
      scanReadAdmission?.observe();
      if (controller.hasDisplayReadPriorityBlocker() === true) {
        libraryGovernance?.interruptRecognitionForPlayback();
        audioEngine?.loudnessScanner.abortIfIdleBackfill();
      }
    },
    netease,
    roon: activeOutputPort,
    registry,
    gateway,
    logger,
    ...(options.datasetOwnerEndpoint?{localSources:options.datasetOwnerEndpoint}:{}),
    localPlaybackDiagnostics: () => {
      const diagnosticId='diag-local-'+String(++localDiagnosticSequence);
      return event => localRoonDiagnostics.record({component:'core',level:event.event==='roon_session_timeout' || event.event==='roon_startup_failed'?'warn':'info',
        event:event.event,diagnosticId,roonStage:event.stage,...(event.event==='roon_session_timeout'?{code:'ROON_TIMEOUT'}:event.stage.eventName==='MediaError'?{code:'ROON_MEDIA_ERROR'}:{})});
    },
    roonLibrary: {
      resolveArtwork: imageKey => roonLibrary.registerNowPlayingArtwork(imageKey),
      play: async (reference, zoneId, track, operation: RoonOperationOptions & {
        onDispatch?: () => void;
        onDispatchCompletion?: (completion: Promise<void>) => void;
      } = {}) => {
        const selected = playbackObservation(operation, zoneId);
        let dispatchRevision = selected.revision;
        const startupId = randomUUID();
        return runConfirmedTrackAction({
          ...(operation.signal ? { signal: operation.signal } : {}),
          onDispatch: () => {
            playbackObservation(operation, zoneId);
            operation.onDispatch?.();
          },
          dispatch: async onDispatch => {
            let finishDispatch!: () => void;
            const completion = new Promise<void>(resolve => { finishDispatch = resolve; });
            try {
              return await roonLibrary.playTrack(reference, zoneId, () => {
                onDispatch();
                // Transport确认可先到；设备写链另行等待真实Browse回执或既有截止。
                operation.onDispatchCompletion?.(completion);
                playbackObservation(operation, zoneId);
              });
            } finally { finishDispatch(); }
          },
          confirm: () => {
            const before = playbackObservation(operation, zoneId);
            dispatchRevision = before.revision;
            return roon.waitForSelectedZonePlayback({
              zoneId, state: 'playing', afterRevision: dispatchRevision, track,
              allowMetadataAliases: true,
              ...(operation.signal ? { signal: operation.signal } : {}),
            });
          },
          onStage: (stage, elapsedMs) => {
            const observed = roon.getSelectedZonePlaybackObservation();
            logger.info('roon_native_startup_stage', {
              startupId, stage, elapsedMs,
              sameZone: observed?.zoneId === zoneId,
              observationAdvanced: (observed?.revision ?? -1) > dispatchRevision,
              observedState: observed?.state ?? 'unknown',
              hasObservedTitle: observed?.nowPlaying?.title !== undefined,
            });
          },
        });
      },
      pause: async (operation: RoonOperationOptions = {}) => {
        const before = playbackObservation(operation);
        await roon.control('pause', { ...operation, expectedZoneId: before.zoneId });
        await roon.waitForSelectedZonePlayback({
          zoneId: before.zoneId,
          state: 'paused',
          afterRevision: before.revision,
          ...(operation.signal ? { signal: operation.signal } : {}),
        });
      },
      resume: async (operation: RoonOperationOptions = {}) => {
        const before = playbackObservation(operation);
        await roon.control('play', { ...operation, expectedZoneId: before.zoneId });
        await roon.waitForSelectedZonePlayback({
          zoneId: before.zoneId,
          state: 'playing',
          afterRevision: before.revision,
          requirePosition: true,
          ...(operation.signal ? { signal: operation.signal } : {}),
        });
      },
      seek: async (positionMs, operation: RoonOperationOptions = {}) => {
        if (!roon.seek) {
          throw new BridgeError('ROON_TRANSPORT_UNAVAILABLE', 'Roon seek is not available', {
            httpStatus: 409,
          });
        }
        await roon.seek(positionMs, operation);
      },
      stop: async (operation: RoonOperationOptions = {}) => {
        if (!roon.control) {
          throw new BridgeError('ROON_TRANSPORT_UNAVAILABLE', 'Roon transport control is not available', {
            httpStatus: 409,
          });
        }
        await roon.control('stop', operation);
      },
    },
    resolveSmartSource: (track) => resolveSmartSource(track),
    ...(options.now ? { now: options.now } : {}),
    onProviderAuthExpired: () => {
      netease.clearCredential();
      notifyProviderExpired();
    },
  });
  let runtime: PublicBridgeState['runtime'] = 'starting';
  const selectZoneOrdered = async (zoneId: string): Promise<void> => {
    await switchRoonZoneAfterStop({
      hasActivePlayback: controller.hasPlaybackOwnership(),
      stop: () => controller.stop(),
      select: () => {
        activeOutputPort.selectZone(zoneId);
      },
    });
    if (audioEngine) {
      await audioEngine.outputPort.stopInactiveBackends(zoneId);
    }
  };
  const control = new ControlServer({
    host: config.controlHost,
    port: config.controlPort,
    defaultQuality: config.defaultQuality,
    controller,
    roon: {
      listZones: () => audioEngine
        ? audioEngine.outputPort.listAllZones()
        : roon.listZones().map((zone) => ({
            zoneId: zone.zone_id,
            displayName: zone.display_name ?? zone.zone_id,
            selected: zone.zone_id === controller.getState().roon.selectedZoneId,
            ...(zone.is_seek_allowed !== undefined ? { seekAllowed: zone.is_seek_allowed === true } : {}),
          })),
      selectZone: async (zoneId) => {
        await selectZoneOrdered(zoneId);
        return toPublicBridgeState(controller.getState(), runtime);
      },
      browseRoonAlbums: (page) => roonLibrary.browseAlbums(page),
      browseRoonAlbum: (reference, page) => roonLibrary.browseAlbum(reference, page),
      getRoonImage: (reference, options) => roonLibrary.getImage(reference, options),
      async playRoonTrack(reference, zoneId) {
        await controller.playRoon({ reference, zoneId, track: roonLibrary.getTrackSummary(reference) });
        return { started: true as const };
      },
      async queueRoonTrack(reference, zoneId) {
        await controller.appendRoon({ reference, zoneId, track: roonLibrary.getTrackSummary(reference) });
        return { queued: true as const };
      },
      async seekRoonTransport(positionMs) {
        await controller.seekRoonTransport(positionMs);
        return {
          positionMs:
            roon.getSelectedZonePlaybackObservation()?.positionMs ?? positionMs,
        };
      },
      async stopRoonTransport() {
        await controller.stopRoonTransport();
        return { stopped: true as const };
      },
    },
    logger,
  });

  const mobilePlayback = playbackIdleWindow();
  let shutdownStarted = false;
  let shutdownFlight: Promise<void> | undefined;
  const mobileContentRuntimes = new Set<ReturnType<typeof createMobileContentRuntime>>();
  const notifyAllMobileContentProviderChanged = async (): Promise<void> => {
    await Promise.allSettled([...mobileContentRuntimes].map(candidate => candidate.providerChanged()));
  };
  const forgetDeviceScopeExcept = (source: ReturnType<typeof createMobileContentRuntime> | undefined, deviceId: string): void => {
    for (const candidate of mobileContentRuntimes) {
      if (candidate !== source) candidate.forgetDeviceScope(deviceId);
    }
  };
  const mobileContent = options.datasetOwnerEndpoint ? createMobileContentRuntime({
    owner: options.datasetOwnerEndpoint, netease,
    onDeviceScopeUpdated: (deviceId) => forgetDeviceScopeExcept(mobileContent, deviceId),
    assertCurrent: () => { if (runtime !== 'ready' || shutdownStarted) throw new MobileServiceError(503, 'BUSY'); },
  }) : undefined;
  if (mobileContent) mobileContentRuntimes.add(mobileContent);
  scanPlaybackBudget = createScanPlaybackBudget({ idleConcurrency: options.localScanReadProfile === 'bulk-v2' ? 8 : 2, observe: () => {
    const state = sampleRoonReadBusy();
    if (runtime !== 'ready' || shutdownStarted || controller.hasDisplayReadPriorityBlocker() !== false) return { mode: 'blocked' };
    if (controller.hasPlaybackOwnership()) {
      // 显示资格本身不是扫描许可：还须原所有权、同代确认、无NEXT准备和实际媒体请求归属。
      if ((state === 'playing' || state === 'paused') && controller.canReadBackgroundScanDuringPlayback()) {
        return { mode: 'stable-owned', generation: controller.getPlaybackGeneration() };
      }
      return { mode: 'blocked' };
    }
    if (observedRoonReadBusy || gateway.getActiveMediaReadCount() > 0) return { mode: 'blocked' };
    if (state === 'stopped') return { mode: 'idle' };
    if (state === undefined && !observedRoonDisplayActivity) {
      const connection = activeOutputPort.getState();
      if (!connection.selectedZoneId || !['ready', 'playing', 'paused'].includes(connection.status)) return { mode: 'idle' };
    }
    // 有活动后失观测、外部paused或未知Zone都不冒充已确认空闲。
    return { mode: 'blocked' };
  } });
  // 若已彻底停播且无任何播放所有权/活动流、仅残留历史 error 提示横幅（如 Roon 曾断连），
  // 绝不得让后台自动补词/补图/响度引擎永久冻死（原 hasDisplayReadPriorityBlocker 仍原样服务扫描准入契约）。
  const hasActivePlaybackMediaBlocker = (): boolean => {
    if (controller.hasDisplayReadPriorityBlocker() !== true) return false;
    if (!controller.hasPlaybackOwnership() && controller.getPlaybackState().state === 'error') {
      return false;
    }
    return true;
  };
  mediaBusy = () => shutdownStarted || runtime !== 'ready' || mobilePlayback.busy()
    || audioEngine?.getSnapshot().telemetry.state === 'playing'
    || activeOutputPort.getState().status === 'playing'
    || hasActivePlaybackMediaBlocker() || gateway.getActiveMediaReadCount() > 0
    || ['preflight', 'level_testing', 'measuring', 'reverifying', 'capturing'].includes(String(acoustics?.getSnapshot()?.sessionState ?? ''));
  shouldYieldLoudnessScanFn = () => mediaBusy() || (scanPlaybackBudget?.read() ?? 1) === 0 && activeOutputPort.getState().status === 'playing';
  scanReadAdmission = createScanReadAdmission({ concurrency: options.localScanReadProfile === 'bulk-v2' ? 8 : 2,
    getScanConcurrency: () => scanPlaybackBudget?.read() ?? 0,
    isBusy: () => (scanPlaybackBudget?.read() ?? 0) === 0,
    isDisplayBusy: () => {
    const state = sampleRoonReadBusy();
    if (runtime !== 'ready' || shutdownStarted || controller.hasDisplayReadPriorityBlocker() !== false) return true;
    if (state === 'playing' || state === 'paused' || state === 'stopped') return false;
    if (state === undefined && !observedRoonDisplayActivity) {
      const connection = activeOutputPort.getState();
      // 冷启动未连或无Zone不阻本地图；已有活动后失观测不能冒充这个初始状态。
      return Boolean(connection.selectedZoneId && ['ready', 'playing', 'paused'].includes(connection.status));
    }
    return true;
  } });
  const performanceMonitor = createNodePerformanceTrace({ component: 'core', enabled: (options.env ?? process.env).MUSIC_BRIDGE_PERFORMANCE_TRACE === '1', monitorEventLoop: true });
  const performanceTrace = performanceMonitor.recorder;
  const runtimeStartedAt = Date.now();
  let startupLatencyMs: number | undefined;
  let lastPlayLatencyMs: number | undefined;
  let credentialGeneration = netease.configured ? 1 : 0;
  let accountState: PublicAccountState = {
    status: netease.configured ? 'loading' : 'missing',
  };
  let accountRequest: Promise<PublicAccountState> | undefined;
  let accountRequestGeneration = -1;
  let dailyCache:
    | { generation: number; dayKey: string; snapshot: DailyRecommendationsSnapshot }
    | undefined;
  let dailyRequest: Promise<DailyRecommendationsSnapshot> | undefined;
  let dailyRequestGeneration = -1;
  let dailyRequestRead: LibraryReadLifetime | undefined;
  let dailyRequestDayKey = '';
  let dailyFailureUntil = 0;
  const gateResults: DiagnosticGateResult[] = [
    { name: 'startup', status: 'not-run' },
    { name: 'queue-state-machine', status: 'not-run' },
    { name: 'crash-recovery', status: 'not-run' },
    { name: 'resource-cleanup', status: 'not-run' },
    { name: 'secret-scan', status: 'not-run' },
  ];
  const recordDiagnostic = (
    level: 'info' | 'warn' | 'error',
    event: string,
    fields: { code?: string; diagnosticId?: string; state?: string; durationMs?: number } = {},
  ): void => {
    diagnostics.record({ component: 'core', level, event, ...fields });
  };
  let performanceEventSequence = 0;
  const emit = (event: CoreRuntimeEvent): void => {
    if (performanceTrace.isEnabled()) {
      performanceTrace.increment('eventCount');
      if (event.event === 'playback.changed') performanceTrace.setGauge('queueItemCount', event.payload.state.queue.items.length);
      if (event.event === 'playback.snapshot') performanceTrace.setGauge('queueItemCount', event.payload.snapshot.queue.items.length);
      if (event.event === 'playback.state' && event.payload.queue) performanceTrace.setGauge('queueItemCount', event.payload.queue.items.length);
      // 抽样估计 JSON 负载；不在每次进度通知中再次序列化全队列。
      if (++performanceEventSequence % 40 === 1) {
        try { performanceTrace.mark('event', 'sample', currentPerformanceContext()?.context, { estimatedBytes: Buffer.byteLength(JSON.stringify(event)) }, { eventName: event.event }); } catch { /* 诊断不影响业务事件。 */ }
      }
    }
    options.onEvent?.(event);
  };
  emitAudioEngineSnapshot = (state) => {
    if (state.telemetry.state === 'playing') {
      libraryGovernance?.interruptRecognitionForPlayback();
      audioEngine?.loudnessScanner.abortIfIdleBackfill();
    }
    emit({
      version: 1,
      event: 'audioEngine.changed',
      payload: { state },
    });
  };
  emitAcousticsSnapshot = (state) => {
    backgroundEngines?.notifyYieldStateChanged();
    emit({
      version: 1,
      event: 'acoustics.changed',
      payload: { state },
    });
  };
  emitBackgroundEnginesSnapshot = (state) => {
    emit({
      version: 1,
      event: 'backgroundEngines.changed',
      payload: { state },
    });
  };
  emitKaraokeSnapshot = (state) => {
    emit({
      version: 1,
      event: 'karaoke.changed',
      payload: { state },
    });
  };
  emitMusicAnalysisOverview = (state) => {
    emit({
      version: 1,
      event: 'musicAnalysis.changed',
      payload: { state },
    });
  };
  pauseOrdinaryForAcoustics = async () => {
    try {
      await controller.pause();
    } catch {
      // ignore if already idle/paused
    }
  };
  const publicState = (): PublicBridgeState =>
    toPublicBridgeState(controller.getState(), runtime);
  const emitHealth = (): void => emit(eventWithState('core.health', publicState()));
  const emitAccount = (): void => {
    emit({
      version: 1,
      event: 'account.changed',
      payload: { state: accountState },
    });
  };
  const clearAccount = (status: PublicAccountState['status']): void => {
    credentialGeneration += 1;
    accountRequest = undefined;
    accountRequestGeneration = -1;
    dailyCache = undefined;
    dailyRequest = undefined;
    dailyRequestGeneration = -1;
    dailyRequestDayKey = '';
    dailyFailureUntil = 0;
    accountState = { status };
    emitAccount();
  };
  const startAccountLoading = (): number => {
    const generation = credentialGeneration;
    accountState = { status: 'loading' };
    emitAccount();
    return generation;
  };

  const withProviderRecovery = async <T>(operation: () => Promise<T>): Promise<T> => {
    const generation = credentialGeneration;
    try {
      return await operation();
    } catch (error) {
      if (generation === credentialGeneration && asBridgeError(error).code === 'AUTH_EXPIRED') {
        netease.clearCredential();
        notifyProviderExpired();
      }
      throw error;
    }
  };

  const refreshAccountProfileState = async (): Promise<PublicAccountState> => {
    if (!netease.configured) {
      if (accountState.status !== 'missing') clearAccount('missing');
      return accountState;
    }
    dailyFailureUntil = 0;
    if (accountRequest && accountRequestGeneration === credentialGeneration) {
      return accountRequest;
    }
    const generation = startAccountLoading();
    const request = (async (): Promise<PublicAccountState> => {
      try {
        const profile = await withProviderRecovery(() => netease.getPublicAccountProfile());
        if (generation !== credentialGeneration || !netease.configured) return accountState;
        accountState = { status: 'ready', profile };
        emitAccount();
        return accountState;
      } catch (error) {
        if (generation !== credentialGeneration || !netease.configured) return accountState;
        assertLibraryReadCurrent();
        const bridgeError = asBridgeError(error);
        if (generation !== credentialGeneration || ['AUTH_EXPIRED', 'READ_CANCELLED', 'READ_DEADLINE'].includes(bridgeError.code)) throw error;
        accountState = { status: 'unavailable' };
        emitAccount();
        return accountState;
      }
    })();
    accountRequest = request;
    accountRequestGeneration = generation;
    try {
      return await request;
    } finally {
      if (accountRequest === request) {
        accountRequest = undefined;
        accountRequestGeneration = -1;
      }
    }
  };

  const getDailyRecommendationSnapshot = async (): Promise<DailyRecommendationsSnapshot> => {
    if (!netease.configured) {
      throw new BridgeError('NETEASE_NOT_CONFIGURED', 'NetEase account is not configured', {
        httpStatus: 503,
      });
    }
    const now = options.now?.() ?? Date.now();
    const dayKey = localDayKey(now);
    if (dailyCache?.generation === credentialGeneration && dailyCache.dayKey === dayKey) {
      return dailyCache.snapshot;
    }
    if (
      dailyRequest &&
      (!dailyRequestRead || (!dailyRequestRead.signal.aborted && dailyRequestRead.isCurrent() && dailyRequestRead.now() < dailyRequestRead.deadlineAtMs)) &&
      dailyRequestGeneration === credentialGeneration &&
      dailyRequestDayKey === dayKey
    ) {
      return dailyRequest;
    }
    if (dailyFailureUntil > now) {
      throw new BridgeError(
        'DAILY_RECOMMENDATIONS_UNAVAILABLE',
        'Daily recommendations are temporarily unavailable',
        { httpStatus: 503 },
      );
    }
    const generation = credentialGeneration;
    const request = (async (): Promise<DailyRecommendationsSnapshot> => {
      try {
        const snapshot = await withProviderRecovery(() => netease.getDailyRecommendations());
        if (generation !== credentialGeneration || !netease.configured) {
          return { dayKey, tracks: [] };
        }
        assertLibraryReadCurrent();
        const normalized = { ...snapshot, dayKey };
        dailyCache = { generation, dayKey, snapshot: normalized };
        return normalized;
      } catch (error) {
        assertLibraryReadCurrent();
        const bridgeError = asBridgeError(error);
        if (generation !== credentialGeneration || ['AUTH_EXPIRED', 'READ_CANCELLED', 'READ_DEADLINE'].includes(bridgeError.code)) throw error;
        dailyFailureUntil = (options.now?.() ?? Date.now()) + 5_000;
        if (bridgeError.code === 'DAILY_RECOMMENDATIONS_UNAVAILABLE') throw error;
        throw new BridgeError(
          'DAILY_RECOMMENDATIONS_UNAVAILABLE',
          'Daily recommendations are temporarily unavailable',
          { httpStatus: 503, cause: error },
        );
      }
    })();
    dailyRequest = request;
    dailyRequestRead = currentLibraryRead();
    dailyRequestGeneration = generation;
    dailyRequestDayKey = dayKey;
    try {
      return await request;
    } finally {
      if (dailyRequest === request) {
        dailyRequestRead = undefined;
        dailyRequest = undefined;
        dailyRequestGeneration = -1;
        dailyRequestDayKey = '';
      }
    }
  };

  const matchLibraryTrack = async (track: TrackSummary): Promise<PublicTrackMatchResult> => {
    const recording: LogicalRecording = {
      neteaseTrackId: track.id,
      title: track.title,
      artists: track.artists,
      album: track.album,
      ...(track.durationMs !== undefined ? { durationMs: track.durationMs } : {}),
    };
    const cached = matchCache.get(recording);
    if (cached) return { trackId: track.id, ...cached };

    try {
      const result = await resolveRoonMatch(recording, roonLibrary);
      assertLibraryReadCurrent();
      if (isCacheableMatchResult(result)) matchCache.set(recording, result);
      return { trackId: track.id, ...result };
    } catch (error) {
      const code = asBridgeError(error).code;
      if (code !== 'ROON_LIBRARY_UNAVAILABLE' && code !== 'ROON_LIBRARY_REQUEST_FAILED') {
        throw error;
      }
      const result: MatchResult = {
        state: 'NONE' as const,
        confidence: 0,
        evidence: ['roon-library-unavailable'],
        candidates: [],
        algorithmVersion: MATCH_ALGORITHM_VERSION,
      };
      assertLibraryReadCurrent();
      if (isCacheableMatchResult(result)) matchCache.set(recording, result);
      return { trackId: track.id, ...result };
    }
  };

  resolveSmartSource = async (track: TrackSummary): Promise<SmartRoonResolution | undefined> => {
    if (audioEngine && audioEngine.outputPort.getActiveKind() !== 'roon') return undefined;
    const zoneId = roon.getState().selectedZoneId;
    if (!zoneId) return undefined;
    const match = await matchLibraryTrack(track);
    if (match.state !== 'CONFIRMED' || match.candidate?.kind !== 'track') return undefined;
    return { reference: match.candidate.reference, zoneId };
  };

  const aggregateSearch = async (
    query: string,
    page: PageRequest,
    client: NeteaseClient = netease,
  ): Promise<PublicAggregatedSearchResult> => {
    const [neteaseResult, roonResult] = await Promise.all([
      client===netease ? withProviderRecovery(() => netease.searchTracks(query, page)) : client.searchTracks(query,page),
      roonLibrary.searchLibrary(query, page)
        .then((roon) => ({ roon, roonAvailable: true as const }))
        .catch((error: unknown) => {
          const code = asBridgeError(error).code;
          if (code !== 'ROON_LIBRARY_UNAVAILABLE' && code !== 'ROON_LIBRARY_REQUEST_FAILED') {
            throw error;
          }
          return {
            roon: { items: [], offset: page.offset, limit: page.limit, hasMore: false },
            roonAvailable: false as const,
          };
        }),
    ]);
    return {
      query,
      netease: neteaseResult,
      roon: roonResult.roon,
      roonAvailable: roonResult.roonAvailable,
    };
  };

  notifyProviderExpired = (): void => {
    netease.clearCredential();
    clearAccount('missing');
    emit(eventWithAuthState(qrLogin.markExpired()));
    emitHealth();
  };

  const lyricsResolver = new LyricsMatchResolver({
    provider: {
      get configured() {
        return netease.configured;
      },
      searchTracks: (query, page) => withProviderRecovery(() => netease.searchTracks(query, page)),
      getLyrics: (trackId) => withProviderRecovery(() => netease.getLyrics(trackId)),
    },
    repository: lyricsMatchRepository,
  });
  let lyrics!: LyricsCoordinator;
  const displayLyrics = new RoonDisplayLyricsStore(() => {
    const observation = activeOutputPort.getSelectedZonePlaybackObservation();
    const identity = observation?.nowPlaying;
    if (!observation || !identity?.title || (observation.state !== 'playing' && observation.state !== 'paused')) return undefined;
    return { zoneId: observation.zoneId, track: {
      title: identity.title, artist: identity.artist ?? '', album: identity.album ?? '', durationMs: identity.durationMs ?? 0,
    } };
  });
  const manualLyrics = new LocalLyricsManualMatchController({
    repository: lyricsMatchRepository,
    reload: async (context) => {
      lyricsResolver.invalidate(context.signature.key);
      await lyrics.reloadActiveLocalLyrics(context);
    },
    onChange: (snapshot) => {
      emit({
        version: 1,
        event: 'lyrics.match.changed',
        payload: { state: snapshot },
      });
    },
  });
  refreshConfirmedLyrics = id => {
    const ctx = createLyricsRequestContext(controller.getPlaybackState(), controller.getPlaybackGeneration());
    if (ctx?.kind === 'local-file' && ctx.localTrackId === id && ctx.signature) {
      lyricsResolver.invalidate(ctx.signature.key);
      void lyrics.reloadActiveLocalLyrics({...ctx, signature:ctx.signature, manualEligible:true}).catch(()=>{});
    }
  };
  lyrics = new LyricsCoordinator({
    localFile: {
      isCurrent: context => controller.isCurrentLocalLyrics(context),
      read: async context => {
        const locked = libraryGovernance?.getLockedLyrics(context.localTrackId);
        if (locked && isLocalSourceLyricsSnapshot(locked)) return locked;
        if (context.signature) {
          const binding = await lyricsMatchRepository.get(context.signature.key, LYRICS_MATCH_ALGORITHM_VERSION);
          if (binding?.source === 'MANUAL') {
            const chosen = await withProviderRecovery(() => netease.getLyrics(binding.neteaseTrackId)).catch(() => null);
            if (chosen?.status === 'ready' && controller.isCurrentLocalLyrics(context)) return chosen;
          }
        }
        const local = await controller.readLocalLyrics(context);
        if (local.status !== 'unavailable') return local;
        const cached = libraryGovernance?.getCachedLyricsSnapshot(context.localTrackId);
        if (cached && isLocalSourceLyricsSnapshot(cached)) return cached;
        return local;
      },
    },
    localDisplay: displayLyrics,
    load: (trackId) => withProviderRecovery(() => netease.getLyrics(trackId)),
    localResolver: lyricsResolver,
    onLocalMatchContext: context => manualLyrics.observeContext(context),
    onLocalResolution: (context, resolution) => {
      manualLyrics.observeResolution(context, resolution);
    },
    scheduleEstimatedUpdates: (callback) => {
      const timer = setInterval(callback, 100);
      return () => clearInterval(timer);
    },
    onChange: (snapshot) => {
      emit({
        version: 1,
        event: 'lyrics.changed',
        payload: { state: snapshot },
      });
    },
  });

  const usesRoonDisplayLyrics = () => displayLyrics.enabled
    && createLyricsRequestContext(controller.getPlaybackState(), controller.getPlaybackGeneration())?.kind === 'local';
  const publishPlaybackEvents = createPlaybackEventPublisher(emit, { ...(options.playbackEventProtocol ? { protocol: options.playbackEventProtocol } : {}) });
  const playbackMetadata = () => ({ generation: controller.getPlaybackGeneration(), kind: 'full' as const });
  const capturePlayback = () => options.playbackEventProtocol
    ? publishPlaybackEvents.capture(controller.getPlaybackPublication(), playbackMetadata()) : null;
  const readPlayback = () => options.playbackEventProtocol
    ? publishPlaybackEvents.stamp(controller.getPlaybackPublication(), playbackMetadata()) : controller.getPlaybackState();
  const removeControllerListener = controller.subscribe((snapshot, metadata) => {
    if (snapshot.state === 'playing' || snapshot.state === 'preparing' || snapshot.state === 'resolving' || snapshot.state === 'resuming') {
      libraryGovernance?.interruptRecognitionForPlayback();
      audioEngine?.loudnessScanner.abortIfIdleBackfill();
    }
    const generation = controller.getPlaybackGeneration();
    const lyricsContext = createLyricsRequestContext(snapshot, generation);
    lyrics.onPlaybackChanged(snapshot, lyricsContext);
    publishPlaybackEvents(snapshot, { generation, kind: metadata?.kind ?? 'full' });
  });

  roon.setStateHandler(() => {
    sampleRoonReadBusy(); scanReadAdmission?.observe();
    const libraryAvailable = roon.getLibraryService() !== undefined;
    if (!libraryAvailable) roonLibrary.invalidateReferences();
    if (libraryAvailable !== matchLibraryAvailable) {
      matchLibraryAvailable = libraryAvailable;
      matchCache.invalidate();
    }
    if (!audioEngine || audioEngine.outputPort.getActiveKind() === 'roon') {
      controller.syncRoonTransportState();
      controller.handleRoonPlaybackState(roon.getSelectedZonePlaybackState());
    }
    const state = publicState();
    emit(eventWithState('roon.changed', state));
    emit(eventWithState('core.health', state));
  });
  activeOutputPort.setTimeHandler?.((event) => {
    if (controller.updateRoonTime(event)) lyrics.updateRoonTime(event.positionMs);
  });

  const sources = options.collectionRepository ? createSourceEvidenceService({ store: options.collectionRepository.sources, drafts: options.collectionRepository.drafts, validateAuthorization: root => assertSourceOutsideArchives(root.path, options.collectionRepository!.archive) }) : undefined;
  const sourceCandidates = options.collectionRepository && sources ? createSourceCandidateService({ store: options.collectionRepository.sources, drafts: options.collectionRepository.drafts, sources }) : undefined;
  const mediaPlanning = options.collectionRepository ? createMediaPlanningCoordinator({ store: options.collectionRepository.media, drafts: options.collectionRepository.drafts, ...(sources ? { sources } : {}) }) : undefined;
  const masterVersions = options.collectionRepository && sources && mediaPlanning ? createMasterVersionsCoordinator({ store: options.collectionRepository.versions, mediaStore: options.collectionRepository.media, media: mediaPlanning, drafts: options.collectionRepository.drafts, sourceStore: options.collectionRepository.sources, sources }) : undefined;
  const preparation = options.collectionRepository && sources ? createPreparationCoordinator({ store: options.collectionRepository.preparations, sourceStore: options.collectionRepository.sources, sources, ...(options.recordingConverter ? { converter: options.recordingConverter } : {}) }) : undefined;
  const preparationZips = options.collectionRepository && options.collectionDatasetIdentity ? createPreparationZipCoordinator({
    store: options.collectionRepository.preparationZips,
    preparations: options.collectionRepository.preparations,
    datasetId: options.collectionDatasetIdentity.datasetId,
    assertDataset: options.collectionDatasetIdentity.assertCurrent,
    protectedRoots: () => [
      ...options.collectionRepository!.sources.roots(),
      ...options.collectionRepository!.preparations.destinations(),
      ...options.collectionRepository!.archive.candidates().map(candidate => candidate.parent),
      ...options.collectionRepository!.archive.operations().flatMap(operation => operation.owned ? [operation.owned.archive.root] : []),
      ...(options.backupContentBinding?.protectedRoots ?? []),
      ...(options.backupPrivateRoot ? [options.backupPrivateRoot] : []),
    ],
  }) : undefined;
  const prepared = options.collectionRepository && preparation ? createPreparedCoordinator({ store: options.collectionRepository.prepared, preparationStore: options.collectionRepository.preparations, preparation, sourceStore: options.collectionRepository.sources }) : undefined;
  const execution = options.collectionRepository && sources && preparation ? createExecutionCoordinator({ store: options.collectionRepository.execution, profiles: options.collectionRepository.recordingProfiles, preparationStore: options.collectionRepository.preparations, preparedStore: options.collectionRepository.prepared, mediaStore: options.collectionRepository.media, sourceStore: options.collectionRepository.sources, sources, preparation, ...(options.recordingConverter ? { converter: options.recordingConverter } : {}) }) : undefined;
  const backups = options.backupWorkflowStore && options.collectionRepository ? createBackupCoordinator({ store: options.backupWorkflowStore, repository: options.collectionRepository, ...(options.backupPrivateRoot ? { privateRoot: options.backupPrivateRoot } : {}), ...(options.backupContentBinding ? { contentBinding: options.backupContentBinding } : {}) }) : undefined;
  const archive = options.collectionRepository && sources && preparation ? createArchiveCoordinator({ store: options.collectionRepository.archive, executionStore: options.collectionRepository.execution, preparationStore: options.collectionRepository.preparations, sourceStore: options.collectionRepository.sources, sources, preparation }) : undefined;
  const assertReplicaCurrent = () => {
    if (options.collectionDatasetIdentity) options.collectionDatasetIdentity.assertCurrent();
    else options.collectionRepository!.list({ offset: 0, limit: 1 });
  };
  let recordingReplica: RecordingReplicaCoordinator | undefined;
  let recordingAttempts: RecordingAttemptCoordinator | undefined;
  const devicePin = options.recordingDeviceOutputHelper;
  const outputRecoveryReady = () => !options.collectionDatasetIdentity || options.recordingOutputRunRecovery?.safe === true;
  const recordingDeviceSelection = options.collectionRepository ? createRecordingDeviceSelectionBroker({
    ...(devicePin ? { catalog: createNativeReadonlyDeviceCatalog(devicePin), pin: devicePin } : {}),
    assertCurrent: assertReplicaCurrent,
    assertIdle: () => { recordingAttempts?.assertExecutionIdle(); recordingReplica?.assertExecutionIdle(); },
    outputRecoveryReady,
  }) : undefined;
  const gateB = devicePin && recordingDeviceSelection ? createProductionGateBAdmission({
    recordPath: path.join(path.dirname(path.dirname(devicePin.path)), 'GateBComplete.json'),
    candidate: options.recordingGateBCandidate ?? null,
    observeExact: recordingDeviceSelection.observeExactForAdmission,
  }) : undefined;
  const recordingPlans = options.collectionRepository ? createRecordingPlanCoordinator({
    store: options.collectionRepository.recordingPlans,
    ...(recordingDeviceSelection ? { deviceSelection: recordingDeviceSelection } : {}),
    ...(gateB ? { gateB } : {}),
  }) : undefined;
  const recordingOutput = createRecordingOutputService({ ...(options.collectionRepository ? { store: options.collectionRepository.recordingPlans } : {}), ...(options.recordingOutputHelper ? { helper: options.recordingOutputHelper } : {}) });
  let recordingPureDirectDepth = 0;
  const acquireRecordingPureDirectLock = async (): Promise<() => Promise<void>> => {
    recordingPureDirectDepth += 1;
    if (recordingPureDirectDepth === 1 && audioEngine) {
      try {
        await audioEngine.setRecordingPureDirectLock(true);
      } catch (err) {
        recordingPureDirectDepth = Math.max(0, recordingPureDirectDepth - 1);
        throw err;
      }
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      recordingPureDirectDepth = Math.max(0, recordingPureDirectDepth - 1);
      if (recordingPureDirectDepth === 0 && audioEngine) {
        await audioEngine.setRecordingPureDirectLock(false).catch(() => undefined);
      }
    };
  };
  const rawAdmissionProvider = devicePin && recordingDeviceSelection && gateB ? createFormalDeviceAttemptProvider({
    pin: devicePin, deviceSelection: recordingDeviceSelection, gateB, outputRecoveryReady,
    ...(options.collectionDatasetIdentity && options.recordingLeaseDatabaseFile ? { leaseScope: {
      databaseFile: options.recordingLeaseDatabaseFile, datasetId: options.collectionDatasetIdentity.datasetId,
    } } : {}),
  }) : undefined;
  const admissionProvider: RecordingAttemptAdmissionProvider | undefined = rawAdmissionProvider
    ? {
        authorize: req => rawAdmissionProvider.authorize(req),
        start: async req => {
          const releaseLock = await acquireRecordingPureDirectLock();
          try {
            const driver = await rawAdmissionProvider.start(req);
            return {
              stop: () => driver.stop(),
              close: async () => {
                try { await driver.close(); }
                finally { await releaseLock(); }
              },
            };
          } catch (error) {
            await releaseLock();
            throw error;
          }
        },
      }
    : undefined;
  recordingAttempts = options.collectionRepository ? createRecordingAttemptCoordinator({ store: options.collectionRepository.recordingAttempts,
    ...(admissionProvider ? { admissionProvider } : {}), assertReplicaIdle: () => recordingReplica?.assertExecutionIdle(), assertCurrent: () => {
    if (options.collectionDatasetIdentity) options.collectionDatasetIdentity.assertCurrent();
    else options.collectionRepository!.list({ offset: 0, limit: 1 });
  } }) : undefined;
  const recordingRecords = options.collectionRepository && recordingAttempts ? createRecordingRecordCoordinator({
    store: options.collectionRepository.recordingRecords,
    assertCurrent: () => {
      if (options.collectionDatasetIdentity) options.collectionDatasetIdentity.assertCurrent();
      else options.collectionRepository!.list({ offset: 0, limit: 1 });
    },
    assertExecutionIdle: () => recordingAttempts.assertExecutionIdle(),
  }) : undefined;
  const recordingPrints = options.collectionRepository ? createRecordingPrintCoordinator({ store: options.collectionRepository.recordingPrints, assertCurrent: assertReplicaCurrent }) : undefined;
  const replicaInput = options.collectionRepository && recordingAttempts ? createRecordingReplicaInput({ repository: options.collectionRepository, assertCurrent: assertReplicaCurrent, ...(options.backupContentBinding ? { contentBinding: options.backupContentBinding } : {}) }) : undefined;
  const rawReplicaProvider = replicaInput && devicePin && recordingDeviceSelection && recordingAttempts
    ? createReplicaDeviceOutputProvider({ pin: devicePin, deviceSelection: recordingDeviceSelection })
    : undefined;
  const wrappedReplicaProvider = rawReplicaProvider
    ? {
        verify: (value: Parameters<typeof rawReplicaProvider.verify>[0], signal: AbortSignal) =>
          rawReplicaProvider.verify(value, signal),
        start: async (request: Parameters<typeof rawReplicaProvider.start>[0]) => {
          const releaseLock = await acquireRecordingPureDirectLock();
          try {
            const segment = await rawReplicaProvider.start(request);
            return {
              ...segment,
              handle: {
                ...segment.handle,
                close: async () => {
                  try { await segment.handle.close(); }
                  finally { await releaseLock(); }
                },
              },
            };
          } catch (error) {
            await releaseLock();
            throw error;
          }
        },
      }
    : undefined;
  const replicaDeviceSession = replicaInput && devicePin && recordingDeviceSelection && recordingAttempts && wrappedReplicaProvider
    ? createReplicaDeviceSessionCoordinator({ input: replicaInput,
      provider: wrappedReplicaProvider,
      currentSelection: recordingDeviceSelection.current, assertCurrent: assertReplicaCurrent,
      assertAttemptIdle: () => recordingAttempts.assertExecutionIdle(), outputRecoveryReady }) : undefined;
  recordingReplica = replicaInput && recordingAttempts ? createRecordingReplicaCoordinator({
    input: replicaInput, ...(replicaDeviceSession ? { deviceSession: replicaDeviceSession } : {}),
    assertCurrent: assertReplicaCurrent, assertAttemptIdle: () => recordingAttempts.assertExecutionIdle(),
  }) : undefined;
  const cleanup = async (): Promise<void> => {
    scanReadAdmission?.close();
    options.datasetOwnerEndpoint?.sealLocalSources?.();
    let localCloseError:unknown;
    try{await runLibraryShutdownStep('runtime.controller', () => controller.shutdown());}catch(error){localCloseError=error;}
    await runLibraryShutdownStep('runtime.registry', () => registry.closeLocal());
    familySeed?.key.fill(0);familySeed=undefined;
    await Promise.allSettled([...members.values()].map(member=>member.close()));
    members.clear();
    try { await runLibraryShutdownStep('runtime.mobile', () => mobileContent?.close()); } catch (error) { localCloseError ??= error; }
    let ownerCloseFailed = false;
    let ownerCloseError: unknown;
    try { await runLibraryShutdownStep('runtime.owner', () => options.datasetOwnerEndpoint?.close()); }
    catch (error) { ownerCloseFailed = true; ownerCloseError = error; }
    await runLibraryShutdownStep('runtime.replica', () => recordingReplica?.close());
    await runLibraryShutdownStep('runtime.prints', () => recordingPrints?.close());
    await runLibraryShutdownStep('runtime.records', () => recordingRecords?.close());
    await runLibraryShutdownStep('runtime.attempts', () => recordingAttempts?.close());
    await runLibraryShutdownStep('runtime.devices', () => recordingDeviceSelection?.close());
    await runLibraryShutdownStep('runtime.output', () => recordingOutput.close());
    await runLibraryShutdownStep('runtime.plans', () => recordingPlans?.close());
    await runLibraryShutdownStep('runtime.backups', () => backups?.close());
    await runLibraryShutdownStep('runtime.archive', () => archive?.close());
    await runLibraryShutdownStep('runtime.execution', () => execution?.close());
    await runLibraryShutdownStep('runtime.prepared', () => prepared?.close());
    await runLibraryShutdownStep('runtime.zip', () => preparationZips?.close());
    await runLibraryShutdownStep('runtime.preparation', () => preparation?.close());
    await runLibraryShutdownStep('runtime.versions', () => masterVersions?.close());
    await runLibraryShutdownStep('runtime.candidates', () => sourceCandidates?.close());
    await runLibraryShutdownStep('runtime.sources', () => sources?.close());
    await runLibraryShutdownStep('runtime.connections', () => options.collectionRepository?.close());
    await runLibraryShutdownStep('runtime.control', () => control.stop());
    removeControllerListener();
    let roonShutdownError: unknown;
    try { await acoustics?.shutdown(); } catch (error) { roonShutdownError ??= error; }
    try { await karaoke?.close(); } catch (error) { roonShutdownError ??= error; }
    try { await musicAnalysis?.close(); } catch (error) { roonShutdownError ??= error; }
    try { await audioEngine?.shutdown(); } catch (error) { roonShutdownError ??= error; }
    try { await runLibraryShutdownStep('runtime.roon', () => roon.shutdown()); } catch (error) { roonShutdownError ??= error; }
    try { await runLibraryShutdownStep('runtime.lyrics', () => lyrics.shutdown()); } catch (error) { roonShutdownError ??= error; }
    registry.revokeAll();
    await runLibraryShutdownStep('runtime.gateway', () => gateway.stop());
    if (ownerCloseFailed) throw ownerCloseError;
    if(localCloseError)throw localCloseError;
    if (roonShutdownError) throw roonShutdownError;
  };

  const diagnosticCounters = (): DiagnosticResourceCounters => {
    const controllerCounters = controller.getDiagnosticResourceCounters();
    const roonCounters = activeOutputPort.getDiagnosticResourceCounters?.() ?? {
      activeSessionCount: controllerCounters.activeSessionCount,
      listenerCount: 0,
      timerCount: 0,
    };
    const gatewayCounters = gateway.getDiagnosticResourceCounters();
    return {
      ...controllerCounters,
      activeSessionCount: Math.max(
        controllerCounters.activeSessionCount,
        roonCounters.activeSessionCount,
      ),
      listenerCount:
        controllerCounters.listenerCount + roonCounters.listenerCount + gatewayCounters.listenerCount,
      timerCount: controllerCounters.timerCount + roonCounters.timerCount + gatewayCounters.timerCount,
    };
  };

  const getDiagnostics = (): DiagnosticComponentSnapshot => {
    const counters = diagnosticCounters();
    const resourceClean =
      counters.activeStreamCount === 0 &&
      counters.activePlaybackCount === 0 &&
      counters.activeSessionCount === 0 &&
      counters.activeTokenCount === 0 &&
      counters.timerCount === 0;
    const gates = gateResults.map((gate) =>
      gate.name === 'startup' && runtime === 'ready'
        ? { ...gate, status: 'pass' as const }
        : gate.name === 'resource-cleanup' && resourceClean
          ? { ...gate, status: 'pass' as const }
          : { ...gate },
    );
    return {
      ...(performanceTrace.isEnabled() ? { performance: performanceTrace.snapshot() } : {}),
      component: 'core',
      health: publicState(),
      timeline: [...diagnostics.snapshot().slice(-150),...localRoonDiagnostics.snapshot()].sort((a,b)=>a.at.localeCompare(b.at)),
      memory: {
        rssBytes: process.memoryUsage().rss,
        heapUsedBytes: process.memoryUsage().heapUsed,
        heapTotalBytes: process.memoryUsage().heapTotal,
        externalBytes: process.memoryUsage().external,
      },
      counters,
      latency: {
        ...(startupLatencyMs !== undefined ? { startupMs: startupLatencyMs } : {}),
        ...(lastPlayLatencyMs !== undefined ? { lastPlayMs: lastPlayLatencyMs } : {}),
      },
      gates,
    };
  };

  let familySeed: Extract<MobileContentCoreRequest,{action:'initialize'}> | undefined;
  async function primaryContent(input:unknown,signal:AbortSignal,onSettled?:MobileContentCoreSettlementObserver) {
    const request=input as MobileContentCoreRequest;
    const seed=request.action==='initialize' ? {...request,key:new Uint8Array(request.key)} : undefined;
    try {
      const answer=await mobileContent!.request(input,signal,onSettled);
      if(seed && 'ok' in answer && answer.ok && !familySeed) familySeed=seed;
      return answer;
    } finally { if(seed && seed!==familySeed) seed.key.fill(0); }
  }
  const members=new Map<string,{runtime:CoreRuntime;provider:NeteaseClient;close():Promise<void>}>();
  const runtimeNetease=new WeakMap<object, NeteaseClient>();
  // 每个成员拥有独立的红心、今日私藏、收藏与个人歌单，共享家庭只读本地曲库、网易云云端曲库、声学索引与音响输出。
  function openMember(id:string, shared:CoreRuntime) {
    if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id) || shutdownStarted) throw new MobileServiceError(403,'RESOURCE_REVOKED');
    const existing=members.get(id);
    if(existing) return existing;
    if(members.size>=15) throw new MobileServiceError(429,'BUSY');
    const domain='member:'+id;
    const directory=path.dirname(recommendationsDbPath);
    const favoriteRepository=createLocalFavoriteRepository(recommendationsDbPath===':memory:'?undefined:path.join(directory,'favorites-'+id+'.json'));
    const store=new RecommendationsStore(recommendationsDbPath===':memory:'?':memory:':path.join(directory,'recommendations-'+id+'.sqlite'));
    // U4-1: 复用同一只读 LocalCatalogReader，确保媒体治理更新后所有家庭成员立即可见最新元数据与封面
    const memberLocalCatalog = sharedLocalCatalogReader ?? createReadOnlyLocalCatalogReader(collectionDbPath, governanceStore);
    const mousaDaily35=new MousaDaily35Service({store,getAccountDomain:()=>domain,
      netease,enableCloudTaste:true,
      localCatalog:memberLocalCatalog,...(acousticIndex?{audioIndex:acousticIndex}:{}),
      getSemanticInsights:()=>musicAnalysis?.getSemanticInsightLookup(),
      allowDesktopCueSegments:true,...(options.now?{now:options.now}:{})});
    // U1: 网易云作为家庭共用云端曲库，各成员共享主账号的 NetEase 会话，但个人红心/歌单/今日私藏严格按 memberDomain 隔离
    const mobile=options.datasetOwnerEndpoint?createMobileContentRuntime({owner:options.datasetOwnerEndpoint,netease,memberDomain:domain,
      onDeviceScopeUpdated:(deviceId)=>forgetDeviceScopeExcept(mobile,deviceId),
      assertCurrent:()=>{if(runtime!=='ready'||shutdownStarted)throw new MobileServiceError(503,'BUSY');}}):undefined;
    if (mobile) mobileContentRuntimes.add(mobile);
    let initialization:Promise<void>|undefined;
    const personal:Partial<CoreRuntime>={
      mousaDaily35,
      async mobileContentRpc(call,signal,onSettled) {
        if(!mobile || !familySeed) throw new MobileServiceError(503,'BUSY');
        // 同成员 Mac 和手机同时首次进入时共享初始化，单台设备取消不能撤销另一台。
        if(!initialization){
          const seed={...familySeed,id:randomUUID(),key:new Uint8Array(familySeed.key)};
          initialization=mobile.request(seed,new AbortController().signal).then(ready=>{
            if(!('ok' in ready) || !ready.ok) throw new MobileServiceError(503,'BUSY');
          }).catch(error=>{initialization=undefined;throw error;}).finally(()=>seed.key.fill(0));
        }
        await initialization;
        signal.throwIfAborted();
        return mobile.request(call,signal,onSettled);
      },
      async clearProviderCredential(){
        throw new BridgeError('BAD_REQUEST','网易云曲库为家庭共用，请切回主账号退出登录',{httpStatus:403});
      },
      async logoutProvider(){
        throw new BridgeError('BAD_REQUEST','网易云曲库为家庭共用，请切回主账号退出登录',{httpStatus:403});
      },
      listFavorites: (kind, page) => favoriteRepository.listFavorites(kind, page),
      async checkFavorite(descriptor) {
        return { favorite: await favoriteRepository.isFavorite(descriptor) };
      },
      async setFavorite(descriptor, favorite) {
        const item = await favoriteRepository.setFavorite(descriptor, favorite);
        return { favorite, ...(item !== undefined ? { item } : {}) };
      },
    };
    const memberRuntime = Object.assign(Object.create(shared) as CoreRuntime, personal);
    runtimeNetease.set(memberRuntime, netease);
    const layer={runtime:memberRuntime,provider:netease,
      async close(){try{if(mobile) mobileContentRuntimes.delete(mobile); await mobile?.close();}finally{store.close();}}};
    members.set(id,layer);
    return layer;
  }

  let scopeService = roon.getLibraryService();
  let serviceEpoch = 0;
  function getRoonReadIdentity(): [number, string, string] {
    const current = roon.getLibraryService();
    if (current !== scopeService) { scopeService = current; serviceEpoch++; }
    return [serviceEpoch, roonLibrary.getReadScope(), controller.getState().roon.selectedZoneId ?? ''];
  }
  return {
    familyRuntime(id) {return openMember(id,this);},
    getLibraryReadScope(command) {
      const roonScope = getRoonReadIdentity();
      const combined = command === 'library.match' || command === 'library.aggregateSearch';
      return JSON.stringify([shutdownStarted, ...(combined || command.startsWith('library.') ? [credentialGeneration] : []), ...(combined || !command.startsWith('library.') ? roonScope : [])]);
    },
    performance: performanceTrace,
    noteMobilePlaybackActivity() {
      mobilePlayback.note();
      backgroundEngines?.notifyYieldStateChanged();
      libraryGovernance?.interruptRecognitionForPlayback();
      audioEngine?.loudnessScanner.abortIfIdleBackfill();
    },
    ...(options.datasetOwnerEndpoint ? { datasetOwnerEndpoint: options.datasetOwnerEndpoint } : {}),
    ...(audioEngine ? { audioEngine } : {}),
    ...(acoustics ? { acoustics } : {}),
    ...(karaoke ? { karaoke } : {}),
    ...(musicAnalysis ? { musicAnalysis } : {}),
    ...(mobileContent ? { mobileContentRpc: primaryContent } : {}),
    getDatasetRoonLibrary: () => roonLibrary,
    getDatasetScanReadAdmission: () => scanReadAdmission!,
    async start(): Promise<void> {
      if (runtime === 'ready') return;
      if (shutdownStarted) {
        throw new Error('Bridge runtime has already shut down');
      }
      runtime = 'starting';
      try {
        await traceLibraryStartup('runtime.gateway', () => gateway.start());
        if (audioEngine) {
          await audioEngine.outputPort.start();
        }
        await traceLibraryStartup('runtime.roon', () => roon.start());
        if (audioEngine) {
          audioEngine.tryRestorePersistedZone();
        }
        await traceLibraryStartup('runtime.control', () => control.start());
        runtime = 'ready';
        if (libraryGovernance && options.datasetOwnerEndpoint && governanceDbPath !== ':memory:') {
          // 后台治理与自动流水线严格延后到 core ready、Roon Display 恢复与网易云凭据校验全部完成之后异步启动，
          // 避免同步全库治理批次阻塞 CoreSupervisor 启动超时或与 auth.verifyCredential 争用事件循环。
          const bgStartTimer = setTimeout(() => {
            if (shutdownStarted || runtime !== 'ready') return;
            void options.datasetOwnerEndpoint!.prepare().then(identity => {
              if (shutdownStarted || runtime !== 'ready') return;
              const maintenanceBusy=()=>!!backgroundEngines?.hasMediaBatch()
                || ['running','paused','unavailable'].includes(backgroundEngines?.scanActivity().state ?? '');
              libraryGovernance?.startRecognition(identity.datasetId,mediaBusy,maintenanceBusy,audioEngine ? {
                ready:()=>audioEngine.loudnessScanner.allowsBackfill && !shouldYieldLoudnessScanFn(),
                measured:ids=>audioEngine.loudnessStore.measuredIds(ids),
                launch:async(ids,stop)=>audioEngine.loudnessScanner.runIdleBatch(ids,stop),
              } : undefined);
              backgroundEngines?.watchScans(path.join(bgDataDir,'collection.v1.sqlite'),identity.datasetId,6000,60_000);
            }).catch(() => undefined);
          }, 10_000);
          bgStartTimer.unref();
        }
        scanReadAdmission?.observe();
        startupLatencyMs = Date.now() - runtimeStartedAt;
        recordDiagnostic('info', 'core_ready', { state: runtime, durationMs: startupLatencyMs });
        emit(eventWithState('core.ready', publicState()));
        emitHealth();
        if (netease.configured) void refreshAccountProfileState().catch(() => undefined);
        logger.info('bridge_started', {
          controlAddress: `${config.controlHost}:${config.controlPort}`,
          streamAddress: `${config.streamHost}:${config.streamPort}`,
          neteaseConfigured: netease.configured,
          defaultQuality: config.defaultQuality,
        });
      } catch (error) {
        runtime = 'failed';
        try {
          await cleanup();
        } catch (cleanupError) {
          logger.warn('bridge_start_cleanup_failed', {
            code: asBridgeError(cleanupError).code,
          });
        }
        performanceMonitor.dispose();
        throw error;
      }
    },

    shutdown(): Promise<void> {
      if (shutdownFlight) return shutdownFlight;
      shutdownStarted = true;
      let sealFailed=false,sealError:unknown;
      // 先保存共享flight，再进入任何可能触发Owner fatal的关闭回调；拒绝也保持同一收据。
      shutdownFlight = Promise.resolve().then(async () => {
        try { await cleanup();if(sealFailed)throw sealError; }
        finally {
          try { backgroundEngines?.dispose(); } catch { /* ignore */ }
          try { await libraryGovernance?.shutdown(); } catch { /* ignore */ }
          try { governanceStore?.close(); } catch { /* ignore */ }
          try { acousticIndex?.close(); } catch { /* ignore */ }
          try { recommendationsStore?.close(); } catch { /* ignore */ }
          performanceMonitor.dispose();
          runtime = 'stopped';
          recordDiagnostic('info', 'core_shutdown', { state: runtime });
          emitHealth();
        }
      });
      try {scanReadAdmission?.close();options.datasetOwnerEndpoint?.sealLocalSources?.();}
      catch(error){sealFailed=true;sealError=error;}
      return shutdownFlight;
    },

    ping: () => ({ pong: true as const }),
    getHealth: publicState,
    getState: publicState,
    getDiagnostics,

    async verifyProviderCredential(credential: string) {
      const status = await netease.verifyCredentialStatus(credential);
      if (status === 'expired') {
        netease.clearCredential();
        notifyProviderExpired();
        await notifyAllMobileContentProviderChanged();
      }
      return { status };
    },

    async setProviderCredential(credential: string): Promise<PublicBridgeState> {
      netease.setCredential(credential);
      await notifyAllMobileContentProviderChanged();
      credentialGeneration += 1;
      accountRequest = undefined;
      accountRequestGeneration = -1;
      dailyCache = undefined;
      dailyRequest = undefined;
      dailyRequestGeneration = -1;
      dailyRequestDayKey = '';
      dailyFailureUntil = 0;
      emit(eventWithAuthState(qrLogin.markAuthorized()));
      accountState = { status: 'loading' };
      emitAccount();
      const state = publicState();
      emitHealth();
      await refreshAccountProfileState().catch((error) => {
        if (asBridgeError(error).code === 'AUTH_EXPIRED') throw error;
      });
      return state;
    },

    async clearProviderCredential(): Promise<PublicBridgeState> {
      netease.clearCredential();
      await notifyAllMobileContentProviderChanged();
      clearAccount('missing');
      emit(eventWithAuthState(qrLogin.markMissing()));
      const state = publicState();
      emitHealth();
      return state;
    },

    getAuthState: () => qrLogin.getState(),

    async beginQrLogin(): Promise<PublicAuthState> {
      const state = await qrLogin.begin();
      emit(eventWithAuthState(state));
      return state;
    },

    async pollQrLogin(challengeId: string) {
      const result = await qrLogin.poll(challengeId);
      // 扫码确认返回新凭据时，等待 Main 落盘并调用 setProviderCredential 后再广播 authorized，
      // 避免 Renderer 在凭据尚未生效前并发请求私有曲库。
      if (result.credential === undefined) {
        emit(eventWithAuthState(result.state));
      }
      return result;
    },

    cancelQrLogin(challengeId: string): PublicAuthState {
      const state = qrLogin.cancel(challengeId);
      emit(eventWithAuthState(state));
      return state;
    },

    async logoutProvider(): Promise<PublicAuthState> {
      const state = await qrLogin.logout();
      netease.clearCredential();
      try {
        await notifyAllMobileContentProviderChanged();
      } catch {
        // 移动内容层通知失败不应阻止本地登出收口。
      }
      try {
        await controller.clearQueue();
      } catch {
        // 停止或清空队列异常（如 Roon 未连接）不应留下“已授权但账户未登录”的半登出态。
      } finally {
        clearAccount('missing');
        emit(eventWithAuthState(state));
        emitHealth();
      }
      return state;
    },

    searchTracks: (query, page) => withProviderRecovery(() => netease.searchTracks(query, page)),
    searchArtists: (query, page) => withProviderRecovery(() => netease.searchArtists(query, page)),
    searchAlbums: (query, page) => withProviderRecovery(() => netease.searchAlbums(query, page)),
    searchSuggestions: query => withProviderRecovery(() => netease.searchSuggestions?.(query) ?? Promise.resolve({ keywords: [] })),
    getArtistProfile: artistId => withProviderRecovery(() => {
      if (!netease.getArtistProfile) throw new BridgeError('NETEASE_REQUEST_FAILED', '人物资料暂不可用');
      return netease.getArtistProfile(artistId);
    }),
    getArtistAlbums: (artistId, page) => withProviderRecovery(() => {
      if (!netease.getArtistAlbums) throw new BridgeError('NETEASE_REQUEST_FAILED', '艺人专辑暂不可用');
      return netease.getArtistAlbums(artistId, page);
    }),
    getArtist: (artistId, page) => withProviderRecovery(() => netease.getArtist(artistId, page)),
    getAlbum: (albumId, page) => withProviderRecovery(() => netease.getAlbum(albumId, page)),
    aggregateSearch,
    getLikedTracks: (page) => withProviderRecovery(() => netease.getLikedTracks(page)),
    getTrackLikeStatus: (trackId) => withProviderRecovery(() => netease.isTrackLiked(trackId)),
    likeTrack: async (trackId, liked) => withProviderRecovery(() => netease.likeTrack(trackId, liked)),
    matchLibraryTrack,
    getUserPlaylists: () => withProviderRecovery(() => netease.getUserPlaylists()),
    getPlaylist: (playlistId, page) =>
      withProviderRecovery(() => netease.getPlaylist(playlistId, page)),
    getAccountState: () => ({
      ...accountState,
      ...(accountState.profile ? { profile: { ...accountState.profile } } : {}),
    }),
    refreshAccountProfile: refreshAccountProfileState,
    getDailyRecommendations: getDailyRecommendationSnapshot,
    getLyrics: (trackId) => lyrics.getLyrics(trackId),
    async updateRoonDisplayLyrics(event) {
      displayLyrics.update(event);
      const snapshot = controller.getPlaybackState();
      const context = createLyricsRequestContext(snapshot, controller.getPlaybackGeneration());
      if (event.type === 'reset') {
        lyrics.clearLocalCache();
      }
      if (context?.kind === 'local' && (event.type === 'reset' || event.zoneId === snapshot.selectedZoneId)) {
        await lyrics.reloadActiveLocalLyrics(context);
      }
      return { applied: true };
    },
    mobileLyricsMatch: createMobileLyricsMatcher(lyricsMatchRepository, {
      get configured() { return netease.configured; },
      searchTracks: (query, page) => withProviderRecovery(() => netease.searchTracks(query, page)),
      getLyrics: id => withProviderRecovery(() => netease.getLyrics(id)),
    }, trackId => {
      const ctx = createLyricsRequestContext(controller.getPlaybackState(), controller.getPlaybackGeneration());
      return ctx?.kind === 'local-file' && ctx.localTrackId === trackId ? ctx.signature : undefined;
    }, async signature => {
      lyricsResolver.invalidate(signature.key);
      const ctx = createLyricsRequestContext(controller.getPlaybackState(), controller.getPlaybackGeneration());
      if (ctx?.kind === 'local-file' && ctx.signature?.key === signature.key) {
        await lyrics.reloadActiveLocalLyrics({ ...ctx, signature, manualEligible: true });
      }
    }),
    getLocalLyricsMatch: () => usesRoonDisplayLyrics() ? { status: 'hidden', candidates: [], canRevoke: false } : manualLyrics.getSnapshot(),
    selectLocalLyricsMatch: (matchSessionId, candidateId) => {
      if (usesRoonDisplayLyrics()) return Promise.reject(new BridgeError('BAD_REQUEST', '当前本地歌词使用 Roon Web Display', { httpStatus: 409 }));
      return manualLyrics.select(matchSessionId, candidateId);
    },
    revokeLocalLyricsMatch: () => manualLyrics.revoke(),
    getPlaybackState: readPlayback,
    getPlaybackStreamSnapshot: capturePlayback,
    getPlaybackEventProtocol: publishPlaybackEvents.getProtocol,
    restoreLogicalQueue: () => controller.restoreLogicalQueue(),
    playbackEditLogicalQueue: async request => {await controller.editLogicalQueue(request);return readPlayback();},
    playbackPlayQueueEntry: async request => {await controller.playQueueEntry(request);return readPlayback();},
    applyListeningQueue: async request => {
      await controller.applyListeningQueue(request);
      return readPlayback();
    },
    playbackPlayTempRelay: async request => {
      await controller.playTempRelay(request);
      return readPlayback();
    },
    playbackQueueLocalEdition: async request => {if(publishPlaybackEvents.getProtocol()?.protocol!=='compact-v1')throw new BridgeError('BAD_REQUEST','LOCAL_PLAYBACK_PROTOCOL_UNSUPPORTED',{httpStatus:409});await controller.queueLocalEdition(request);return readPlayback();},
    async playbackPlayLocal(request) {
      if(publishPlaybackEvents.getProtocol()?.protocol!=='compact-v1')return {status:'unsupported',reason:'LOCAL_PLAYBACK_PROTOCOL_UNSUPPORTED'};
      localRoonDiagnostics.record({component:'core',level:'info',event:'local_play_request_received'});
      try {
        const result=await controller.playLocal(request);
        localRoonDiagnostics.record({component:'core',level:'info',event:'local_play_receipt_returned',state:controller.getPlaybackState().local?.phase ?? result.status});
        return result;
      }catch(error){
        localRoonDiagnostics.record({component:'core',level:'warn',event:'local_play_failed',code:asBridgeError(error).code});
        throw error;
      }
    },
    getLocalPlayReceipt: request => {
      const receipt=controller.getLocalPlayReceipt(request);
      localRoonDiagnostics.record({component:'core',level:'info',event:'local_play_receipt_checked',state:receipt.status});
      return receipt;
    },
    getLocalLibraryPlaybackTarget: () => controller.getLocalPlaybackTarget(),
    async playbackPlay(trackId, qualityPreference, rendererClickAtMs) {
      const coreReceivedAtMs = options.now?.() ?? Date.now();
      const startedAt = Math.min(rendererClickAtMs ?? coreReceivedAtMs, coreReceivedAtMs);
      recordDiagnostic('info', 'playback_core_request_received', {
        durationMs: coreReceivedAtMs - startedAt,
      });
      try {
        await controller.play({
          trackId,
          qualityPreference,
          startupTrace: {
            startedAtMs: startedAt,
            onStage: (stage, elapsedMs) => {
              performanceTrace.mark('playback', stage, currentPerformanceContext()?.context);
              recordDiagnostic('info', PLAYBACK_STARTUP_DIAGNOSTIC_EVENTS[stage], {
                durationMs: elapsedMs,
              });
            },
          },
        });
        lastPlayLatencyMs = Math.max(0, (options.now?.() ?? Date.now()) - startedAt);
        recordDiagnostic('info', 'play_completed', {
          state: 'playing',
          durationMs: lastPlayLatencyMs,
        });
        return readPlayback();
      } catch (error) {
        lastPlayLatencyMs = Math.max(0, (options.now?.() ?? Date.now()) - startedAt);
        recordDiagnostic('warn', 'play_failed', {
          code: asBridgeError(error).code,
          state: 'error',
          durationMs: lastPlayLatencyMs,
        });
        throw error;
      }
    },
    getVolume: () => activeOutputPort.getVolume(),
    setVolume: request => activeOutputPort.setVolume(request),
    async seekPlayback(positionMs: number): Promise<{ positionMs: number }> {
      await controller.seek(positionMs);
      return { positionMs: controller.getPlaybackState().positionMs };
    },
    async playbackStop() {
      await controller.stop();
      return readPlayback();
    },
    async playbackRecoverLocalUnconfirmed() {
      await controller.recoverLocalUnconfirmed();
      return readPlayback();
    },
    async playbackPause(target) {
      await controller.pause(target);
      return readPlayback();
    },
    async playbackResume() {
      await controller.resume();
      return readPlayback();
    },
    async playbackNext() {
      await controller.next();
      return readPlayback();
    },
    async playbackPrevious() {
      await controller.previous();
      return readPlayback();
    },
    async playbackSetMode(request) {
      await controller.setPlaybackMode(request);
      return readPlayback();
    },
    async playbackPlayQueueIndex(index) {
      await controller.playQueueIndex(index);
      return readPlayback();
    },
    async replacePlaybackQueue(items, index) {
      try {
        await controller.replaceQueue(items, index);
        return readPlayback();
      } catch (error) {
        const issue = asBridgeError(error);
        if (issue.details?.reason !== 'operation_cancelled') {
          const candidate = issue.details?.reason;
          const reason = typeof candidate === 'string'
            && ['request-budget', 'request-timeout', 'upstream-response', 'request-cancelled', 'runtime-prepare'].includes(candidate)
            ? candidate : 'unclassified';
          recordDiagnostic('warn', 'queue_replace_failed', { code: issue.code, state: reason === 'unclassified' ? 'error' : reason });
          logger.warn('queue_replace_failed', { code: issue.code, reason });
        }
        throw error;
      }
    },
    async appendPlaybackQueue(items) {
      await controller.appendQueue(items);
      return readPlayback();
    },
    async insertNextPlayback(items) {
      await controller.insertNext(items);
      return readPlayback();
    },

    browseRoonAlbums: (page) => roonLibrary.browseAlbums(page),
    browseRoonArtists: (page) => roonLibrary.browseArtists(page),
    browseRoonGenres: (page) => roonLibrary.browseGenres(page),
    browseRoonPlaylists: (page) => roonLibrary.browsePlaylists(page),
    browseRoonAlbum: (reference, page) => roonLibrary.browseAlbum(reference, page),
    browseRoonArtist: (reference, page) => roonLibrary.browseArtist(reference, page),
    browseRoonGenre: (reference, page) => roonLibrary.browseGenre(reference, page),
    browseRoonPlaylist: (reference, page) => roonLibrary.browsePlaylist(reference, page),
    searchRoonLibrary: (query, page, kind) => roonLibrary.searchLibrary(query, page, kind),
    getRoonImage: (reference, options) => roonLibrary.getImage(reference, options),
    async playRoonTrack(reference, zoneId, queueReferences, contextHandle) {
      if (zoneId.startsWith('mousa-dac:') || zoneId.startsWith('mousa-upnp:')) {
        throw new BridgeError('BAD_REQUEST', 'Roon 曲库原生点播仅支持 Roon Zone；本地曲库与网易云音乐已支持本机直出与 UPnP 网播。', {
          httpStatus: 409,
        });
      }
      if (contextHandle !== undefined) {
        if (queueReferences !== undefined || typeof contextHandle !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(contextHandle)) {
          throw new BridgeError('BAD_REQUEST', '播放上下文请求无效', { httpStatus: 400 });
        }
        // 同步验证已授权窗口；无效句柄不能先停止现有播放或回退单曲。
        const lease = roonLibrary.acquirePlaybackContext(contextHandle, reference, zoneId);
        try { await controller.replaceRoonContext(lease); } catch (error) { lease.release(); throw error; }
        return { started: true as const };
      }
      const references = queueReferences ?? [reference];
      await controller.replaceRoonQueue(references.map((entry) => ({
        reference: entry, zoneId, track: roonLibrary.getTrackSummary(entry),
      })), references.indexOf(reference));
      return { started: true as const };
    },
    async queueRoonTrack(reference, zoneId) {
      if (zoneId.startsWith('mousa-dac:') || zoneId.startsWith('mousa-upnp:')) {
        throw new BridgeError('BAD_REQUEST', 'Roon 曲库原生排队仅支持 Roon Zone。', {
          httpStatus: 409,
        });
      }
      await controller.appendRoon({
        reference,
        zoneId,
        track: roonLibrary.getTrackSummary(reference),
      });
      return { queued: true as const };
    },
    async stopRoonTransport() {
      await controller.stopRoonTransport();
      return { stopped: true as const };
    },

    ...(sources ? { sources } : {}),
    ...(sourceCandidates ? { sourceCandidates } : {}),
    ...(mediaPlanning ? { mediaPlanning } : {}),
    ...(masterVersions ? { masterVersions } : {}),
    ...(preparation ? { preparation } : {}),
    ...(preparationZips ? { preparationZips } : {}),
    ...(prepared ? { prepared } : {}),
    ...(execution ? { execution } : {}),
    ...(archive ? { archive } : {}),
    ...(recordingPlans ? { recordingPlans } : {}),
    ...(recordingAttempts ? { recordingAttempts } : {}),
    ...(recordingRecords ? { recordingRecords } : {}),
    ...(recordingPrints ? { recordingPrints } : {}),
    ...(recordingReplica ? { recordingReplica } : {}),
    ...(recordingDeviceSelection ? { recordingDeviceSelection } : {}),
    recordingOutput,
    ...(backups ? { backups } : {}),
    ...(options.collectionRepository ? { collection: options.collectionRepository, physicalLinks: createPhysicalLinksCoordinator({ repository: options.collectionRepository.links, library: roonLibrary }), masterDrafts: createMasterDraftsCoordinator({ repository: options.collectionRepository.drafts, library: roonLibrary }) } : {}),
    ...(options.collectionDatasetIdentity ? { commandOutbox: createDatasetCommandBoundary(options.collectionDatasetIdentity) } : {}),
    listFavorites: (kind, page) => favoriteRepository.listFavorites(kind, page),
    async checkFavorite(descriptor) {
      return { favorite: await favoriteRepository.isFavorite(descriptor) };
    },
    async setFavorite(descriptor, favorite) {
      const item = await favoriteRepository.setFavorite(descriptor, favorite);
      return { favorite, ...(item !== undefined ? { item } : {}) };
    },
    ...(mousaDaily35 ? { mousaDaily35 } : {}),
    ...(libraryGovernance ? { libraryGovernance } : {}),
    ...(governanceProjector ? { governanceProjector } : {}),
    ...(backgroundEngines ? { backgroundEngines } : {}),
    async generateSmartPlaylistDraft(request) {
      if (!libraryGovernance) {
        throw new BridgeError('INTERNAL_ERROR', '本地曲库服务未就绪，无法生成智能歌单', { httpStatus: 503 });
      }
      const heartedIds = new Set<string>();
      const mousaDaily35=this.mousaDaily35;
      if (mousaDaily35) {
        try {
          const hearts = await mousaDaily35.listHearts({ limit: 2000, offset: 0 });
          for (const h of hearts.items) heartedIds.add(h.recording.recordingId);
        } catch {
          // ignore hearts read error
        }
      }
      const { candidates, knownArtists } = libraryGovernance.getSmartPlaylistCandidates(heartedIds);
      const intent = parseSmartPlaylistIntent(request.query, knownArtists, request.limit ?? 30);

      // Only query DSP physics from acousticIndex when the query has DSP hints,
      // and ONLY for candidates passing fast structured pre-filters (never scan all 88,000+ rows synchronously!).
      const hasDspHints = Boolean(intent.dspHints && Object.keys(intent.dspHints).length > 0);
      if (acousticIndex && hasDspHints) {
        const artistNeedle = intent.canonicalArtist ? normalizeSmartMatchKey(intent.canonicalArtist) : undefined;
        let lookedUp = 0;
        for (const c of candidates) {
          if (lookedUp >= 3000) break;
          if (artistNeedle) {
            const ca = normalizeSmartMatchKey(c.canonicalArtist || c.artist);
            const ra = normalizeSmartMatchKey(c.artist);
            if (ca !== artistNeedle && !ca.includes(artistNeedle) && !ra.includes(artistNeedle)) continue;
          }
          if (intent.primaryGenre && c.primaryGenre !== intent.primaryGenre) continue;
          if (intent.language && c.language !== intent.language) continue;
          if (intent.yearFrom !== undefined && c.year && (c.year < intent.yearFrom || (intent.yearTo !== undefined && c.year > intent.yearTo))) continue;
          lookedUp += 1;
          const prof = acousticIndex.lookupTrackProfile?.({
            recordingId: c.recordingId,
            title: c.title,
            artists: [c.canonicalArtist],
            album: c.album,
          });
          if (prof?.dsp) {
            c.dsp = {
              subBass30_60: prof.dsp.subBass30_60,
              dynamicRangeDb: prof.dsp.dynamicRangeDb,
              vocalRatio: prof.dsp.vocalRatio,
              onsetDensity: prof.dsp.onsetDensity,
            };
          }
        }
      }

      // Parallel best-effort online NetEase popularity + CLAP FP16 Text Tower semantic vibe scan (strict 2.5s budget)
      const activeNetease = runtimeNetease.get(this) ?? netease;
      const [neteasePopularityByWorkKey, clapVibeScoreByRecordingId] = await Promise.all([
        (async (): Promise<Map<string, number>> => {
          const map = new Map<string, number>();
          if (!activeNetease.configured || (!intent.artist && intent.sortStrategy !== 'greatest_hits')) return map;
          const searchQ = intent.canonicalArtist
            ? intent.canonicalArtist
            : `${intent.yearFrom ? `${intent.yearFrom} ` : ''}${intent.language === 'zh-yue' ? '粤语 ' : intent.language === 'zh-cmn' ? '国语 ' : ''}经典金曲`;
          const expectedArtist = intent.canonicalArtist ? normalizeSmartMatchKey(intent.canonicalArtist) : undefined;
          try {
            const page = await Promise.race([
              activeNetease.searchTracks(searchQ, { limit: 50, offset: 0 }),
              new Promise<null>(resolve => setTimeout(() => resolve(null), 2500)),
            ]);
            if (page?.items?.length) {
              let matchedRank = 0;
              for (const tr of page.items) {
                if (expectedArtist) {
                  const artistMatch = (tr.artists ?? []).some(a => {
                    const ak = normalizeSmartMatchKey(a);
                    return ak === expectedArtist || ak.includes(expectedArtist);
                  });
                  if (!artistMatch) continue;
                }
                const rankScore = Math.max(0.35, 1.0 - matchedRank * 0.016);
                matchedRank += 1;
                const key = normalizeSmartMatchKey(stripVersionParentheticals(tr.title));
                if (key && !map.has(key)) map.set(key, rankScore);
              }
            }
          } catch {
            // offline or NetEase transient error -> seamless local fallback
          }
          return map;
        })(),
        (async (): Promise<Map<string, number>> => {
          if (!intent.vibePromptEn || !backgroundEngines || !acousticIndex?.queryByTextEmbedding) {
            return new Map<string, number>();
          }
          try {
            const textEmb = await Promise.race([
              backgroundEngines.encodeTextPrompt(intent.vibePromptEn),
              new Promise<null>(resolve => setTimeout(() => resolve(null), 3000)),
            ]);
            if (!textEmb || textEmb.length === 0) return new Map<string, number>();
            return await acousticIndex.queryByTextEmbedding(textEmb, { limit: 600, allowCueSegments: true });
          } catch {
            return new Map<string, number>();
          }
        })(),
      ]);

      const excludeSet = request.excludeRecordingIds?.length
        ? new Set(request.excludeRecordingIds)
        : undefined;

      const semanticInsights = musicAnalysis?.getSemanticInsightLookup() ?? null;
      return buildSmartPlaylistDraft(
        request.query,
        {
          candidates,
          knownArtists,
          ...(neteasePopularityByWorkKey.size > 0 ? { neteasePopularityByWorkKey } : {}),
          ...(clapVibeScoreByRecordingId.size > 0 ? { clapVibeScoreByRecordingId } : {}),
          ...(semanticInsights ? { semanticInsights } : {}),
          ...(request.shuffleSeed !== undefined ? { shuffleSeed: request.shuffleSeed } : {}),
          ...(excludeSet ? { excludeRecordingIds: excludeSet } : {}),
        },
        request.limit,
      );
    },
    legacySmartPlaylists() {
      const raw = governanceStore?.getSetting('saved_smart_playlists');
      if (!raw) return [];
      const items: unknown = JSON.parse(raw);
      if (!Array.isArray(items)) throw new BridgeError('INTERNAL_ERROR', '旧版智能歌单无法读取。');
      return items.slice(0, 100).flatMap(row => row && typeof row.playlistId === 'string' && /^smart-[a-f0-9-]{36}$/u.test(row.playlistId)
        && typeof row.name === 'string' && Array.isArray(row.trackIds) && row.trackIds.length <= 200
        && row.trackIds.every((id: unknown) => typeof id === 'string' && /^[a-f0-9-]{36}$/u.test(id))
        ? [{ id: row.playlistId as string, title: row.name.slice(0,120) as string, trackIds: row.trackIds as string[] }] : []);
    },
    async saveSmartPlaylistDraft(request) {
      // 未启用两端连接时保留 Mac 原有的本地草稿，随后可按同一标识导入个人歌单。
      if (!governanceStore) throw new BridgeError('INTERNAL_ERROR', '本地歌单存储尚未就绪。');
      const raw = governanceStore.getSetting('saved_smart_playlists');
      const drafts: unknown = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(drafts)) throw new BridgeError('INTERNAL_ERROR', '已有智能歌单无法读取。');
      const playlistId = 'smart-' + randomUUID(), name = request.name.trim(), trackIds = [...new Set(request.trackIds)];
      drafts.unshift({ playlistId, name, description: request.description?.trim() ?? '', trackIds, createdAt: Date.now() });
      governanceStore.setSetting('saved_smart_playlists', JSON.stringify(drafts.slice(0,100)));
      return { playlistId, name, savedCount: trackIds.length, skippedCount: request.trackIds.length - trackIds.length };
    },

    listZones: () => audioEngine
      ? audioEngine.outputPort.listAllZones()
      : roon.listZones().map((zone) => ({
          zoneId: zone.zone_id,
          displayName: zone.display_name ?? zone.zone_id,
          selected: zone.zone_id === controller.getState().roon.selectedZoneId,
          ...(zone.is_seek_allowed !== undefined ? { seekAllowed: zone.is_seek_allowed === true } : {}),
        })),

    async selectZone(zoneId: string): Promise<PublicBridgeState> {
      await selectZoneOrdered(zoneId);
      const state = publicState();
      emit(eventWithState('roon.changed', state));
      emitHealth();
      return state;
    },
  };
}

const SYNTHETIC_QR_IMAGE = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNTYiIGhlaWdodD0iMjU2IiB2aWV3Qm94PSIwIDAgMzMgMzMiIHNoYXBlLXJlbmRlcmluZz0iY3Jpc3BFZGdlcyI+PHBhdGggZmlsbD0iI2ZmZmZmZiIgZD0iTTAgMGgzM3YzM0gweiIvPjxwYXRoIHN0cm9rZT0iIzAwMDAwMCIgZD0iTTIgMi41aDdtMSAwaDFtMSAwaDJtNCAwaDFtMSAwaDNtMSAwaDdNMiAzLjVoMW01IDBoMW0xIDBoMW0xIDBoMW0xIDBoMm04IDBoMW01IDBoMU0yIDQuNWgxbTEgMGgzbTEgMGgxbTMgMGgybTEgMGgzbTIgMGgybTIgMGgxbTEgMGgzbTEgMGgxTTIgNS41aDFtMSAwaDNtMSAwaDFtMSAwaDFtNCAwaDJtMiAwaDNtMiAwaDFtMSAwaDNtMSAwaDFNMiA2LjVoMW0xIDBoM20xIDBoMW0zIDBoMW0zIDBoM20yIDBoMW0yIDBoMW0xIDBoM20xIDBoMU0yIDcuNWgxbTUgMGgxbTIgMGgybTIgMGgybTIgMGgzbTIgMGgxbTUgMGgxTTIgOC41aDdtMSAwaDFtMSAwaDFtMSAwaDFtMSAwaDFtMSAwaDFtMSAwaDFtMSAwaDFtMSAwaDdNMTAgOS41aDFtMiAwaDJtMyAwaDNNMiAxMC41aDFtMSAwaDJtMSAwaDNtMSAwaDJtMiAwaDFtMiAwaDVtMSAwaDFtMiAwaDFtMSAwaDJNNCAxMS41aDFtMiAwaDFtMiAwaDNtMSAwaDJtMiAwaDFtMiAwaDRtMSAwaDFtMSAwaDNNMiAxMi41aDFtMiAwaDJtMSAwaDFtNSAwaDJtMyAwaDJtMiAwaDdNMiAxMy41aDFtMSAwaDFtMSAwaDFtMiAwaDFtMSAwaDNtNyAwaDNtMiAwaDFtMiAwaDFNMiAxNC41aDNtMiAwaDJtMiAwaDJtMSAwaDFtMSAwaDFtMiAwaDFtMyAwaDFtMSAwaDFtMiAwaDJNMiAxNS41aDFtMSAwaDFtMSAwaDJtMiAwaDVtMSAwaDRtMSAwaDFtMiAwaDJtMiAwaDNNNSAxNi41aDFtMiAwaDFtMSAwaDFtMiAwaDFtMSAwaDFtMiAwaDFtMSAwaDJtMSAwaDFtMSAwaDFtMiAwaDNNNCAxNy41aDRtMSAwaDJtNSAwaDNtNSAwaDRNNCAxOC41aDFtMSAwaDFtMSAwaDFtMSAwaDFtMSAwaDJtMiAwaDJtMiAwaDRtMSAwaDJtMiAwaDFNMyAxOS41aDNtNCAwaDRtMiAwaDJtMiAwaDFtMSAwaDJtMSAwaDFtMSAwaDFtMSAwaDFNMiAyMC41aDFtMiAwaDFtMiAwaDFtMSAwaDNtMiAwaDZtMiAwaDFtMSAwaDFtMiAwaDFNMTEgMjEuNWgxbTMgMGgybTIgMGgybTIgMGgybTIgMGgzTTMgMjIuNWg2bTMgMGg1bTEgMGg5bTEgMGgyTTEwIDIzLjVoMW0xIDBoMW0xIDBoMW0zIDBoMW0yIDBoMm0zIDBoMW0yIDBoMk0yIDI0LjVoN20xIDBoMW0xIDBoMm0yIDBoMW0yIDBoNG0xIDBoMW0xIDBoMW0yIDBoMU0yIDI1LjVoMW01IDBoMW0xIDBoMW0yIDBoNG0xIDBoMW0zIDBoMW0zIDBoMU0yIDI2LjVoMW0xIDBoM20xIDBoMW0zIDBoMW02IDBoMm0xIDBoNW0xIDBoMU0yIDI3LjVoMW0xIDBoM20xIDBoMW0xIDBoMW0yIDBoMW0zIDBoMm00IDBoMW0xIDBoMm0zIDBoMU0yIDI4LjVoMW0xIDBoM20xIDBoMW0xIDBoMW0yIDBoMW0xIDBoMW00IDBoMW0xIDBoMm0xIDBoMW00IDBoMU0yIDI5LjVoMW01IDBoMW0yIDBoMW0xIDBoMm03IDBoM20xIDBoMm0xIDBoMU0yIDMwLjVoN20xIDBoMW0yIDBoMW0xIDBoMm0zIDBoNG01IDBoMSIvPjwvc3ZnPgo='

export interface TestBridgeRuntimeOptions {
  localScanReadProfile?: 'bulk-v2';
  datasetOwnerEndpoint?: DatasetOwnerEndpoint;
  collectionDatasetIdentity?: DatasetIdentity;
  recordingConverter?: FfmpegConverter;
  recordingOutputHelper?: PinnedOutputHelper;
  recordingDeviceOutputHelper?: PinnedDeviceOutputHelper;
  /** 仅离线合成测试直接注入；正式Runtime、环境变量与Renderer均不能提供此资格。 */
  recordingAttemptAdmissionProvider?: RecordingAttemptAdmissionProvider;
  /** 仅私有测试入口使用；正式Runtime始终枚举真实只读目录并独立核验Gate B。 */
  recordingPlanDeviceSelection?: RecordingDeviceSelectionBroker;
  recordingPlanGateB?: GateBAdmissionSource;
  roonLibrary?: RoonPublicLibrary;
  collectionRepository?: CollectionRepository;
  backupWorkflowStore?: BackupWorkflowStore;
  backupPrivateRoot?: RootCapability;
  backupContentBinding?: ArchiveContentBinding;
  authorized?: boolean
  accountMode?: 'ready' | 'profile-unavailable' | 'expired'
  onEvent?: (event: CoreRuntimeEvent) => void;
  playbackEventProtocol?: PlaybackEventProtocol;
}

export function createTestBridgeRuntime(options: TestBridgeRuntimeOptions = {}): CoreRuntime {
  if (options.datasetOwnerEndpoint && (options.collectionRepository || options.backupWorkflowStore || options.collectionDatasetIdentity)) {
    throw new Error('远程数据集所有者不能与本地数据库实例并存。');
  }
  const datasetDomain = options.datasetOwnerEndpoint ? undefined : createTestDatasetDomain(options);
  const datasetRoonLibrary = options.roonLibrary ?? createRoonPublicLibrary(() => undefined);
  const accountMode = options.accountMode ?? 'ready'
  const syntheticAuthorized = options.authorized === true && accountMode !== 'expired'
  const favoriteRepository = createLocalFavoriteRepository()
  const syntheticRecStore = new RecommendationsStore(':memory:')
  const syntheticDaily35 = new MousaDaily35Service({
    store: syntheticRecStore,
    getAccountDomain: () => syntheticAuthorized ? 'netease:Synthetic Listener' : 'local-default',
    localFavorites: favoriteRepository,
  })
  const fixtureTracks: readonly TrackSummary[] = Array.from({ length: 120 }, (_, index) => ({
    id: String(1000 + index),
    title: `Synthetic Track ${index + 1}`,
    artists: ['Synthetic Artist'],
    album: 'Synthetic Album',
    durationMs: 180_000 + index * 1_000,
    artworkUrl: 'https://p1.music.126.net/synthetic-cover.jpg',
  }));
  const fixtureArtists: readonly ArtistSummary[] = [
    { id: '2000', name: 'Synthetic Artist', artworkUrl: 'https://p1.music.126.net/synthetic-cover.jpg', albumCount: 3, trackCount: fixtureTracks.length },
    { id: '2001', name: 'Synthetic Guest', albumCount: 1, trackCount: 4 },
  ];
  const fixtureAlbums: readonly AlbumSummary[] = [
    { id: '3000', name: 'Synthetic Album', artistId: '2000', artistName: 'Synthetic Artist', artworkUrl: 'https://p1.music.126.net/synthetic-cover.jpg', trackCount: fixtureTracks.length },
    { id: '3001', name: 'Synthetic Sessions', artistId: '2001', artistName: 'Synthetic Guest', trackCount: 4 },
  ];
  const fixturePlaylistId = '301';
  const fixtureZoneId = 'synthetic-zone';
  const pageOf = <T>(items: readonly T[], page: PageRequest): Page<T> => {
    const start = Math.min(page.offset, items.length);
    const end = Math.min(start + page.limit, items.length);
    return {
      items: items.slice(start, end),
      offset: start,
      limit: page.limit,
      total: items.length,
      hasMore: end < items.length,
    };
  };
  const syntheticSearchPage = <T>(items: readonly T[], query: string, page: PageRequest): Page<T> =>
    query.trim() === '无结果字符串' ? pageOf([], page) : pageOf(items, page);
  let state: PublicBridgeState = {
    runtime: 'starting',
    roon: 'disconnected',
    provider: syntheticAuthorized ? 'configured' : 'missing',
    activeStreamCount: 0,
    activePlaybackPresent: false,
  };
  let shutdownStarted = false;
  let shutdownFlight: Promise<void> | undefined;
  // 内容沿原唯一Owner；桌面合成授权不转成Provider账号或播放资格。
  const mobileContent = options.datasetOwnerEndpoint ? createMobileContentRuntime({
    owner: options.datasetOwnerEndpoint, netease: new NeteaseClient(undefined),
    assertCurrent: () => { if (state.runtime !== 'ready' || shutdownStarted) throw new MobileServiceError(503, 'BUSY'); },
  }) : undefined;
  let authState: PublicAuthState = {
    status: syntheticAuthorized ? 'authorized' : accountMode === 'expired' ? 'expired' : 'idle',
  };
  const dailyDayKey = localDayKey();
  const dailyRecommendations: DailyRecommendationsSnapshot = {
    dayKey: dailyDayKey,
    tracks: fixtureTracks.slice(0, 12).map((track, index) => ({
      ...track,
      recommendationReason: index === 0 ? 'Synthetic taste match' : 'Synthetic daily pick',
    })),
  };
  let accountState: PublicAccountState = syntheticAuthorized
    ? accountMode === 'profile-unavailable'
      ? { status: 'unavailable' }
      : {
          status: 'ready',
          profile: {
            displayName: 'Synthetic Listener',
            avatarUrl: 'https://p1.music.126.net/synthetic-avatar.jpg',
          },
        }
    : { status: 'missing' };
  let playbackState = emptyPlaybackState();
  // 仅安全合成runtime的自身状态驱动；复用真实票据本体，不冒生产Controller或设备所有权。
  const syntheticScanReadAdmission = createScanReadAdmission({ concurrency: options.localScanReadProfile === 'bulk-v2' ? 8 : 2, isBusy: () => state.runtime !== 'ready'
    || playbackState.state !== 'idle' || playbackState.canStop || state.activePlaybackPresent || state.activeStreamCount > 0 });
  // 合成流程独立模拟 owner 代次，不能冒称真实设备所有权。
  let syntheticGeneration = 0;
  const publishPlaybackEvents = createPlaybackEventPublisher(event => options.onEvent?.(event), { ...(options.playbackEventProtocol ? { protocol: options.playbackEventProtocol } : {}) });
  const playbackMetadata = () => ({ generation: syntheticGeneration, kind: 'full' as const });
  const readPlayback = () => publishPlaybackEvents.stamp(playbackState, playbackMetadata());
  const publishPlayback = () => { syntheticScanReadAdmission.observe(); publishPlaybackEvents(playbackState, playbackMetadata()); return readPlayback(); };
  publishPlaybackEvents(playbackState, playbackMetadata());
  let syntheticVolume = 40;
  let selectedZoneId: string | undefined;
  const diagnostics = new DiagnosticRingBuffer();
  const performanceMonitor = createNodePerformanceTrace({ component: 'core', enabled: process.env.MUSIC_BRIDGE_PERFORMANCE_TRACE === '1', monitorEventLoop: true });
  const performanceTrace = performanceMonitor.recorder;
  const trackFor = (trackId: string): TrackSummary | undefined =>
    fixtureTracks.find((track) => track.id === trackId);
  const verifiedQueueItem = (item: PlaybackQueueRequestItem): PlaybackQueueItem => {
    const track = trackFor(item.trackId);
    return track ? { ...item, track } : { ...item };
  };
  const setPlayingTrack = (trackId: string, qualityPreference: PlaybackQualityPreference): void => {
    const requestedQuality: PlaybackQuality = qualityPreference === 'auto' ? 'hires' : qualityPreference;
    const actualQuality: PlaybackQuality = requestedQuality === 'hires' ? 'lossless' : requestedQuality;
    const currentTrack = trackFor(trackId);
    const {
      currentTrack: _previousTrack,
      selectedZoneId: _previousZone,
      qualityNotice: _previousQualityNotice,
      ...basePlaybackState
    } = playbackState;
    const nextState: PlaybackSnapshot = {
      ...basePlaybackState,
      state: 'playing',
      ...(currentTrack ? { currentTrack } : {}),
      qualityPreference,
      requestedQuality,
      actualQuality,
      positionMs: 0,
      format: 'flac',
      bitrate: 1_411_200,
      ...(selectedZoneId ? { selectedZoneId } : {}),
      ...(qualityPreference !== 'auto' && actualQuality !== requestedQuality
        ? {
            qualityNotice: {
              code: 'QUALITY_DOWNGRADED' as const,
              message: 'Requested quality was downgraded for this synthetic flow',
              retryable: false,
              diagnosticId: 'diag-synthetic-quality',
              action: 'none' as const,
            },
          }
        : {}),
      canNext: playbackState.queue.index < playbackState.queue.items.length - 1,
      canPrevious: playbackState.queue.index > 0,
      canStop: true,
      canPause: true,
      canResume: false,
    };
    playbackState = nextState;
    syntheticGeneration += 1;
  };
  const getDiagnostics = (): DiagnosticComponentSnapshot => {
    const queueStateMachinePassed = playbackState.queue.items.length >= 100;
    const resourcesClean =
      playbackState.queue.items.length === 0 &&
      !playbackState.canStop &&
      state.activeStreamCount === 0 &&
      !state.activePlaybackPresent;
    return {
      ...(performanceTrace.isEnabled() ? { performance: performanceTrace.snapshot() } : {}),
      component: 'core',
      health: state,
      timeline: diagnostics.snapshot(),
      memory: {
        rssBytes: process.memoryUsage().rss,
        heapUsedBytes: process.memoryUsage().heapUsed,
        heapTotalBytes: process.memoryUsage().heapTotal,
        externalBytes: process.memoryUsage().external,
      },
      counters: {
        queueItemCount: playbackState.queue.items.length,
        activeStreamCount: 0,
        activePlaybackCount: playbackState.canStop ? 1 : 0,
        activeSessionCount: 0,
        activeTokenCount: 0,
        listenerCount: 0,
        timerCount: 0,
      },
      latency: {},
      gates: [
        { name: 'startup', status: state.runtime === 'ready' ? 'pass' : 'not-run' },
        { name: 'queue-state-machine', status: queueStateMachinePassed ? 'pass' : 'not-run' },
        { name: 'crash-recovery', status: 'not-run' },
        { name: 'resource-cleanup', status: resourcesClean ? 'pass' : 'not-run' },
        { name: 'secret-scan', status: 'not-run' },
      ],
    };
  };
  return {
    getLibraryReadScope: command => {
      const combined = command === 'library.match' || command === 'library.aggregateSearch';
      return JSON.stringify([state.runtime,
        ...(combined || command.startsWith('library.') ? [state.provider] : []),
        ...(combined || !command.startsWith('library.') ? [state.roon, selectedZoneId ?? ''] : [])]);
    },
    performance: performanceTrace,
    ...(options.datasetOwnerEndpoint ? { datasetOwnerEndpoint: options.datasetOwnerEndpoint } : {}),
    ...(mobileContent ? { mobileContentRpc: (request: unknown, signal: AbortSignal, onSettled?: MobileContentCoreSettlementObserver) => mobileContent.request(request, signal, onSettled) } : {}),
    getDatasetRoonLibrary: () => datasetRoonLibrary,
    getDatasetScanReadAdmission: () => syntheticScanReadAdmission,
    async start() {
      if (shutdownStarted) throw new MobileServiceError(503, 'BUSY');
      datasetDomain?.commandOutbox.context();
      state = { ...state, runtime: 'ready', roon: 'ready' };
      syntheticScanReadAdmission.observe();
      diagnostics.record({ component: 'core', level: 'info', event: 'core_ready', state: 'ready' });
    },
    shutdown(): Promise<void> {
      if (shutdownFlight) return shutdownFlight;
      shutdownStarted = true;
      // 保存共享flight后封Content，再关闭原Owner；失败保持同次拒绝且不宣称已停止。
      shutdownFlight = Promise.resolve().then(async () => {
        try {
          await mobileContent?.close();
          await options.datasetOwnerEndpoint?.close();
          await datasetDomain?.close();
          playbackState = emptyPlaybackState();
          state = {
            ...state,
            runtime: 'stopped',
            roon: 'disconnected',
            activeStreamCount: 0,
            activePlaybackPresent: false,
          };
          diagnostics.record({ component: 'core', level: 'info', event: 'core_shutdown', state: 'stopped' });
        } finally { performanceMonitor.dispose(); }
      });
      // 先撤销watch；未确认quiet的票据仍由本体保留，不能伪造归零。
      syntheticScanReadAdmission.close();
      return shutdownFlight;
    },
    ping: () => ({ pong: true as const }),
    getHealth: () => state,
    getState: () => state,
    getDiagnostics,
    async verifyProviderCredential() {
      return { status: 'authorized' as const };
    },
    async setProviderCredential() {
      state = { ...state, provider: 'configured' };
      authState = { status: 'authorized' };
      accountState = {
        status: 'ready',
        profile: {
          displayName: 'Synthetic Listener',
          avatarUrl: 'https://p1.music.126.net/synthetic-avatar.jpg',
        },
      };
      return state;
    },
    async clearProviderCredential() {
      state = { ...state, provider: 'missing' };
      authState = { status: 'idle' };
      accountState = { status: 'missing' };
      playbackState = emptyPlaybackState();
      syntheticScanReadAdmission.observe();
      return state;
    },
    getAccountState: () => ({
      ...accountState,
      ...(accountState.profile ? { profile: { ...accountState.profile } } : {}),
    }),
    async refreshAccountProfile() {
      return {
        ...accountState,
        ...(accountState.profile ? { profile: { ...accountState.profile } } : {}),
      };
    },
    async getDailyRecommendations() {
      return authState.status === 'authorized'
        ? dailyRecommendations
        : { dayKey: dailyDayKey, tracks: [] };
    },
    getAuthState: () => ({ ...authState }),
    async beginQrLogin() {
      authState = {
        status: 'waiting',
        challengeId: 'test-challenge',
        qrImage: SYNTHETIC_QR_IMAGE,
        expiresAt: Date.now() + 180_000,
      };
      return { ...authState };
    },
    async pollQrLogin() {
      authState = {
        status: 'waiting',
        challengeId: 'test-challenge',
        qrImage: SYNTHETIC_QR_IMAGE,
        expiresAt: Date.now() + 180_000,
      };
      return { state: { ...authState } };
    },
    cancelQrLogin() {
      authState = { status: 'cancelled' };
      return { ...authState };
    },
    async logoutProvider() {
      state = { ...state, provider: 'missing' };
      authState = { status: 'idle' };
      accountState = { status: 'missing' };
      playbackState = emptyPlaybackState();
      syntheticScanReadAdmission.observe();
      return { ...authState };
    },
    async searchTracks(query, page) {
      return syntheticSearchPage(fixtureTracks, query, page);
    },
    async searchArtists(query, page) {
      return syntheticSearchPage(fixtureArtists, query, page);
    },
    async searchAlbums(query, page) {
      return syntheticSearchPage(fixtureAlbums, query, page);
    },
    async searchSuggestions(query) { return { keywords: fixtureArtists.filter(item => item.name.includes(query)).map(item => item.name).slice(0, 10) }; },
    async getArtistProfile(artistId) {
      const artist = fixtureArtists.find(item => item.id === artistId);
      if (!artist) throw new BridgeError('NETEASE_REQUEST_FAILED', '合成人物不存在');
      return { ...artist, albumCount: artist.albumCount ?? 0, trackCount: artist.trackCount ?? 0, biography: '' };
    },
    async getArtistAlbums(_artistId, page) { return pageOf(fixtureAlbums, page); },
    async getArtist(artistId, page) {
      const artist = fixtureArtists.find((item) => item.id === artistId) ?? fixtureArtists[0];
      if (!artist) throw new BridgeError('NETEASE_REQUEST_FAILED', 'Synthetic artist detail unavailable', { httpStatus: 404 });
      return { ...artist, tracks: pageOf(fixtureTracks, page) };
    },
    async getAlbum(albumId, page) {
      const album = fixtureAlbums.find((item) => item.id === albumId) ?? fixtureAlbums[0];
      if (!album) throw new BridgeError('NETEASE_REQUEST_FAILED', 'Synthetic album detail unavailable', { httpStatus: 404 });
      return { ...album, tracks: pageOf(fixtureTracks, page) };
    },
    async aggregateSearch(query, page) {
      return {
        query,
        netease: pageOf(fixtureTracks, page),
        roon: { items: [], offset: page.offset, limit: page.limit, hasMore: false },
        roonAvailable: false,
      };
    },
    async getLikedTracks(page) {
      return pageOf(fixtureTracks, page);
    },
    async getTrackLikeStatus() {
      return { liked: false };
    },
    async likeTrack(_trackId, liked) {
      return { liked };
    },
    async matchLibraryTrack(track) {
      return {
        trackId: track.id,
        state: 'NONE' as const,
        confidence: 0,
        evidence: ['roon-library-unavailable'],
        candidates: [],
        algorithmVersion: MATCH_ALGORITHM_VERSION,
      };
    },
    async getUserPlaylists() {
      return [{ id: fixturePlaylistId, name: 'Synthetic Playlist', trackCount: fixtureTracks.length }];
    },
    async getPlaylist(playlistId, page) {
      return {
        id: playlistId,
        name: 'Synthetic Playlist',
        trackCount: fixtureTracks.length,
        tracks: pageOf(fixtureTracks, page),
      };
    },
    async updateRoonDisplayLyrics() { return { applied: false }; },
    async getLyrics(trackId) {
      if (Number(trackId) % 2 === 0) return emptyLyricsSnapshot('unavailable');
      return {
        status: 'ready',
        lines: [
          { startMs: 0, text: 'Midnight finds us wide awake', translation: '午夜让我们保持清醒' },
          { startMs: 4_500, text: 'A quiet light across the room', translation: '一束安静的光穿过房间' },
          { startMs: 9_000, text: 'We leave the windows open', translation: '我们把窗户留在夜风里' },
          { startMs: 13_500, text: 'And let the city bloom', translation: '让城市在眼前慢慢盛开' },
          { startMs: 18_000, text: 'Every small sound pulls us closer', translation: '每一个细小声音都让我们靠近' },
          { startMs: 22_500, text: 'Every shadow turns to gold', translation: '每一道影子都变成金色' },
          { startMs: 27_000, text: 'Stay a little longer', translation: '再多停留一会儿' },
          { startMs: 31_500, text: 'Before the morning takes us home', translation: '在清晨带我们回家之前' },
        ],
        activeLineIndex: 0,
        timingSource: 'static',
        source: 'netease',
      };
    },
    getLocalLyricsMatch: () => ({ status: 'hidden', candidates: [], canRevoke: false }),
    async selectLocalLyricsMatch() {
      throw new BridgeError('BAD_REQUEST', 'Synthetic local lyrics matching is unavailable', { httpStatus: 409 });
    },
    async revokeLocalLyricsMatch() {
      throw new BridgeError('BAD_REQUEST', 'Synthetic local lyrics matching is unavailable', { httpStatus: 409 });
    },
    getPlaybackState: readPlayback,
    getPlaybackStreamSnapshot: () => publishPlaybackEvents.capture(playbackState, playbackMetadata()),
    getPlaybackEventProtocol: publishPlaybackEvents.getProtocol,
    getVolume: () => ({zoneId: selectedZoneId ?? '', outputs: selectedZoneId ? [{outputId:'synthetic-output',name:'模拟音箱',type:'number',min:0,max:100,step:1,value:syntheticVolume}] : []}),
    async setVolume(request) {
      if (request.zoneId !== selectedZoneId || request.outputId !== 'synthetic-output' || request.how !== 'absolute' || !Number.isFinite(request.value) || request.value < 0 || request.value > 100) throw new BridgeError('BAD_REQUEST', '模拟音量请求无效', {httpStatus:400});
      syntheticVolume = Math.round(request.value);
      return {zoneId:selectedZoneId!,outputs:[{outputId:'synthetic-output',name:'模拟音箱',type:'number',min:0,max:100,step:1,value:syntheticVolume}]};
    },
    async seekPlayback(positionMs) {
      playbackState = { ...playbackState, positionMs };
      publishPlayback();
      return { positionMs };
    },
    async playbackPlay(trackId, qualityPreference) {
      playbackState = {
        ...playbackState,
        positionMs: 0,
        queue: { items: [verifiedQueueItem({ trackId, qualityPreference })], index: 0, hasNext: false, hasPrevious: false },
      };
      setPlayingTrack(trackId, qualityPreference);
      return publishPlayback();
    },
    async playbackPause() {
      if (playbackState.canPause) {
        playbackState = { ...playbackState, state: 'paused', canPause: false, canResume: true };
      }
      return publishPlayback();
    },
    async playbackResume() {
      if (playbackState.canResume) {
        playbackState = { ...playbackState, state: 'playing', canPause: true, canResume: false };
      }
      return publishPlayback();
    },
    async playbackStop() {
      syntheticGeneration += 1;
      playbackState = {
        ...playbackState,
        state: 'idle',
        positionMs: 0,
        canStop: false,
        canPause: false,
        canResume: false,
      };
      return publishPlayback();
    },
    async playbackRecoverLocalUnconfirmed() {
      syntheticGeneration += 1;
      const { local: _droppedLocal, lastError: _droppedErr, lastIssue: _droppedIssue, ...rest } = playbackState;
      playbackState = {
        ...rest,
        state: 'idle',
        positionMs: 0,
        canStop: false,
        canPause: false,
        canResume: false,
      };
      return publishPlayback();
    },
    async playbackNext() {
      if (playbackState.queue.hasNext) {
        const index = playbackState.queue.index + 1;
        const item = playbackState.queue.items[index];
        playbackState = {
          ...playbackState,
          queue: {
            ...playbackState.queue,
            index,
            hasNext: index < playbackState.queue.items.length - 1,
            hasPrevious: index > 0,
          },
        };
        if (item) setPlayingTrack(item.trackId, item.qualityPreference);
      }
      return publishPlayback();
    },
    async playbackPrevious() {
      if (playbackState.queue.hasPrevious) {
        const index = playbackState.queue.index - 1;
        const item = playbackState.queue.items[index];
        playbackState = {
          ...playbackState,
          queue: {
            ...playbackState.queue,
            index,
            hasNext: index < playbackState.queue.items.length - 1,
            hasPrevious: index > 0,
          },
        };
        if (item) setPlayingTrack(item.trackId, item.qualityPreference);
      }
      return publishPlayback();
    },
    async playbackSetMode(request) {
      playbackState = {
        ...playbackState,
        ...(request.shuffle !== undefined ? { shuffle: request.shuffle } : {}),
        ...(request.repeatMode !== undefined ? { repeatMode: request.repeatMode } : {}),
      };
      return publishPlayback();
    },
    async playbackPlayQueueIndex(index) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= playbackState.queue.items.length) {
        throw new BridgeError('BAD_REQUEST', 'Playback queue index is invalid', { httpStatus: 400 });
      }
      const item = playbackState.queue.items[index];
      playbackState = {
        ...playbackState,
        state: 'playing',
        queue: {
          ...playbackState.queue,
          index,
          hasNext: index < playbackState.queue.items.length - 1,
          hasPrevious: index > 0,
        },
      };
      if (item) setPlayingTrack(item.trackId, item.qualityPreference);
      return publishPlayback();
    },
    async replacePlaybackQueue(items, index) {
      const verifiedItems = items.map(verifiedQueueItem);
      playbackState = {
        ...playbackState,
        state: 'playing',
        queue: {
          items: verifiedItems,
          index,
          hasNext: index < verifiedItems.length - 1,
          hasPrevious: index > 0,
        },
      };
      const item = verifiedItems[index];
      if (item) setPlayingTrack(item.trackId, item.qualityPreference);
      return publishPlayback();
    },
    async appendPlaybackQueue(items) {
      const verifiedItems = items.map(verifiedQueueItem);
      const nextItems = [...playbackState.queue.items, ...verifiedItems];
      const hasNext = playbackState.queue.index >= 0
        ? playbackState.queue.index < nextItems.length - 1
        : false;
      playbackState = {
        ...playbackState,
        queue: {
          ...playbackState.queue,
          items: nextItems,
          hasNext,
        },
        canNext: hasNext,
        canPrevious: playbackState.queue.index > 0,
      };
      return publishPlayback();
    },
    async insertNextPlayback(items) {
      const verifiedItems = items.map(verifiedQueueItem);
      const insertionIndex = playbackState.queue.index >= 0
        ? playbackState.queue.index + 1
        : 0;
      const nextItems = [...playbackState.queue.items];
      nextItems.splice(insertionIndex, 0, ...verifiedItems);
      const hasNext = playbackState.queue.index >= 0
        ? playbackState.queue.index < nextItems.length - 1
        : false;
      playbackState = {
        ...playbackState,
        queue: {
          ...playbackState.queue,
          items: nextItems,
          hasNext,
        },
        canNext: hasNext,
        canPrevious: playbackState.queue.index > 0,
      };
      return publishPlayback();
    },
    async browseRoonAlbums(page) {
      if (options.roonLibrary) return options.roonLibrary.browseAlbums(page);
      return { items: [], offset: page.offset, limit: page.limit };
    },
    async browseRoonArtists(page) {
      return { items: [], offset: page.offset, limit: page.limit };
    },
    async browseRoonGenres(page) {
      return { items: [], offset: page.offset, limit: page.limit };
    },
    async browseRoonPlaylists(page) {
      return { items: [], offset: page.offset, limit: page.limit };
    },
    async browseRoonAlbum(reference, page) {
      if (options.roonLibrary) return options.roonLibrary.browseAlbum(reference, page);
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async browseRoonArtist() {
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async browseRoonGenre() {
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async browseRoonPlaylist() {
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async searchRoonLibrary() {
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async getRoonImage() {
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async playRoonTrack() {
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async queueRoonTrack() {
      throw new BridgeError('ROON_LIBRARY_UNAVAILABLE', 'Synthetic runtime has no Roon Library', {
        httpStatus: 503,
      });
    },
    async stopRoonTransport() {
      return { stopped: true as const };
    },
    ...(datasetDomain ?? {}),
    listFavorites: (kind, page) => favoriteRepository.listFavorites(kind, page),
    async checkFavorite(descriptor) {
      return { favorite: await favoriteRepository.isFavorite(descriptor) };
    },
    async setFavorite(descriptor, favorite) {
      const item = await favoriteRepository.setFavorite(descriptor, favorite);
      return { favorite, ...(item !== undefined ? { item } : {}) };
    },
    mousaDaily35: syntheticDaily35,
    listZones: () => ({
      zones: [{ zoneId: fixtureZoneId, displayName: 'Synthetic Zone', seekAllowed:true, selected: selectedZoneId === fixtureZoneId }],
    }).zones,
    async selectZone(zoneId) {
      if (playbackState.state !== 'idle') {
        syntheticGeneration += 1;
        const {
          currentTrack: _currentTrack,
          source: _source,
          qualityPreference: _qualityPreference,
          requestedQuality: _requestedQuality,
          actualQuality: _actualQuality,
          format: _format,
          bitrate: _bitrate,
          lastError: _lastError,
          lastIssue: _lastIssue,
          qualityNotice: _qualityNotice,
          ...stoppedPlayback
        } = playbackState;
        playbackState = {
          ...stoppedPlayback,
          state: 'idle',
          positionMs: 0,
          canNext: false,
          canPrevious: false,
          canStop: false,
          canPause: false,
          canResume: false,
        };
      }
      selectedZoneId = zoneId;
      state = { ...state, roon: 'ready' };
      playbackState = { ...playbackState, selectedZoneId };
      publishPlayback();
      return state;
    },
  };
}
