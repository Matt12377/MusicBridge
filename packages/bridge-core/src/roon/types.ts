import type { LocalPlayTarget } from '@music-bridge/contracts';
import type { TrackMetadata } from '../netease/types.js';

export type RoonConnectionStatus =
  | 'discovering'
  | 'paired'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'error';

export type RoonTransportState = 'playing' | 'paused' | 'loading' | 'stopped';

export interface RoonState {
  status: RoonConnectionStatus;
  coreName?: string;
  selectedZoneId?: string;
  selectedZoneName?: string;
  transportState?: RoonTransportState;
  canPause?: boolean;
  canResume?: boolean;
  lastError?: string;
}

export type RoonGatewayStage =
  | 'none'
  | 'headers'
  | 'streaming'
  | 'completed'
  | 'aborted'
  | 'error';

/** Core内部的操作身份与取消；不进入公开DTO或IPC。 */
export interface RoonOperationOptions {
  assertCurrent?(): void;
  withDispatch?<T>(send: () => T): T;
  signal?: AbortSignal;
  expectedZoneId?: string;
}

export interface LocalRoonSessionObservation {
  event: 'DISPATCHED' | 'SESSION' | 'PLAYING' | 'PAUSED' | 'UNKNOWN' | 'ENDED' | 'OWNERSHIP_LOST';
  generation: number; sessionId?: string; isConfirmed(): boolean; isOwned(): boolean;
}
export interface RoonPlayRequest extends RoonOperationOptions {
  /** 原本地启动的有限脱敏阶段，不包含会话身份、URL或响应正文。 */
  onLocalDiagnostic?(event: import('@music-bridge/contracts').LocalRoonStartupDiagnostic): void;
  /** 私有会话事实，不进入公开IPC。 */
  onLocalSession?(observation: LocalRoonSessionObservation): void;
  mediaUrl: string;
  iconUrl: string;
  metadata: TrackMetadata;
  /** 可选内部源提示（供原生音频引擎 / UPnP 使用，不进入公开 IPC）。 */
  formatHint?: string;
  /** 强制原样透传（不转码、不经 DSP 重编码），供 Mousa One 本机独占无损临时接力使用。 */
  forcePassthrough?: boolean;
  localFilePath?: string;
  relativePath?: string;
  cueSegmentId?: string;
  segmentStartMs?: number;
  segmentEndMs?: number;
  preferAlbumLeveling?: boolean;
  gatewayStage?: () => RoonGatewayStage;
  onStartupStage?: (stage: 'roon-session-began' | 'roon-playing') => void;
  /** 首个实际SDK写入前同步登记，取消或Zone变化时可以拒绝派发。 */
  onDispatch?: () => void;
}

export type RoonTerminalReason =
  | 'ended'
  | 'stopped'
  | 'media_error'
  | 'zone_lost';

export type RoonNativePlaybackState = 'playing' | 'paused' | 'loading' | 'stopped';

export interface RoonNowPlayingIdentity {
  title?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
}

export interface RoonPlaybackObservation {
  revision: number;
  zoneId: string;
  state?: RoonNativePlaybackState;
  positionMs?: number;
  nowPlaying?: RoonNowPlayingIdentity;
  /** 仅 Core 内部使用，映射为不透明封面引用后才能进入公开快照。 */
  imageKey?: string;
  canNext?: boolean;
  canPrevious?: boolean;
}

export interface RoonPlaybackConfirmationRequest {
  signal?: AbortSignal;
  zoneId: string;
  state: 'playing' | 'paused' | 'stopped' | 'inactive';
  afterRevision: number;
  track?: {
    title: string;
    artists: readonly string[];
    album: string;
    durationMs?: number;
  };
  /** 仅供已定位并派发的原生曲目动作使用，允许 Browse 与 Transport 元数据别名。 */
  allowMetadataAliases?: boolean;
  requirePosition?: boolean;
  positionMs?: number;
}

export interface RoonTimeEvent {
  positionMs: number;
  source: 'audio-input' | 'zone';
  zoneId: string;
  revision: number;
  playbackEpoch?: number;
  nowPlaying?: RoonNowPlayingIdentity;
}

export interface RoonGaplessAdvanceEvent {
  fromSessionId: string;
  toSessionId: string;
  request: RoonPlayRequest;
  generation: number;
}

export interface RoonPort {
  captureLocalTarget?(): {target: LocalPlayTarget; isCurrent(): boolean} | null;
  /** 非 Roon 本机直出 / UPnP 后端应始终走 127.0.0.1 回环取流，避免受 Roon LAN 监听白名单阻断。 */
  prefersLoopbackMedia?(): boolean;
  setTerminalHandler(handler: (reason: RoonTerminalReason) => void): void;
  setTimeHandler?(handler: (event: RoonTimeEvent) => void): void;
  /** Audit D03: Fired when native CoreAudio or UPnP renderer seamlessly promotes a pre-staged next track. */
  setGaplessAdvanceHandler?(handler: (event: RoonGaplessAdvanceEvent) => void): void;
  start(): Promise<void>;
  stop(options?: RoonOperationOptions): Promise<void>;
  shutdown(): Promise<void>;
  play(request: RoonPlayRequest): Promise<void>;
  /** Audit #14: Gapless next-track pre-staging on native CoreAudio / UPnP backends (optional; ignored on Roon). */
  queueNext?(request: RoonPlayRequest): Promise<boolean>;
  /** Audit #14: Cancel any previously pre-staged gapless next track when queue mutates or stops. */
  cancelQueuedNext?(): Promise<void>;
  pause(options?: RoonOperationOptions): Promise<void>;
  resume(options?: RoonOperationOptions): Promise<void>;
  seek?(positionMs: number, options?: RoonOperationOptions): Promise<void>;
  control?(control: 'play' | 'pause' | 'playpause' | 'stop' | 'previous' | 'next', options?: RoonOperationOptions): Promise<void>;
  getSelectedZonePlaybackState?(): RoonNativePlaybackState | undefined;
  getSelectedZonePlaybackObservation?(): RoonPlaybackObservation | undefined;
  waitForSelectedZonePlayback?(
    request: RoonPlaybackConfirmationRequest,
  ): Promise<RoonPlaybackObservation>;
  getActivePlaybackEpoch?(): number | undefined;
  getState(): RoonState;
  getDiagnosticResourceCounters?(): {
    activeSessionCount: number;
    listenerCount: number;
    timerCount: number;
  };
}
