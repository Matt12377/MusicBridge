import type {
  LocalLibraryTrackDetail, MobileAlbum, MobileCatalogIdentityBinding, MobileCatalogProjection,
  MobileDecodedRequest, MobileHeaderPairs, MobileOperationId, MobilePairingClaim,
  MobileRefreshRequest, MobileSafeErrorFacts, MobileServerInfo, MobileTokenPair, MobileTrack,
} from '@music-bridge/contracts';
import type { MobileOwnerSourceRequest, MobileOwnerSourceResult } from './source-protocol.js';
import type { MobileContentOwnerRequest, MobileContentOwnerResult } from './owner-content-protocol.js';
import type { PlaybackHistoryRequest, PlaybackHistoryReply } from './playback-history-types.js';
import type { MobileServiceError } from './content-errors.js';
export { MobileServiceError } from './content-errors.js';

/** 本域私有端口；不是新增公开 HTTP 或普通 Renderer IPC。 */
export const MOBILE001_OPERATIONS = [
  'getServer', 'claimPairing', 'refreshToken', 'logout', 'getCapabilities',
  'listAlbums', 'getAlbum', 'listTracks', 'getTrack', 'getArtwork',
] as const satisfies readonly MobileOperationId[];
export type Mobile001Operation = typeof MOBILE001_OPERATIONS[number];
export const MOBILE_AUTH_STATE_MAX_BYTES = 2 * 1024 * 1024;
export const MOBILE_AUTH_SEALED_MAX_BYTES = 4 * 1024 * 1024;
export const MOBILE_AUTH_MAX_DEVICES = 32;
export const MOBILE_AUTH_MAX_PAIRINGS = 32;
export const MOBILE_AUTH_MAX_RECEIPTS = 4096;

/** 不确定提交只允许读取原记录；此错误不携带路径、正文或底层异常。 */
export class MobileAuthPersistenceError extends Error {
  constructor(readonly outcome: 'not-sent' | 'unknown') {
    super('移动认证存储结果尚未确认。');
  }
}

export type MobileSealedState =
  | { kind: 'missing'; datasetId: string; revision: 0 }
  | { kind: 'sealed'; datasetId: string; revision: number; commitId: string; sealed: Uint8Array };
export interface MobileSealedSave {
  datasetId: string; expectedRevision: number; commitId: string; sealed: Uint8Array;
}
export type MobileSealedSaveResult =
  | { kind: 'saved'; datasetId: string; revision: number; commitId: string }
  | { kind: 'conflict'; datasetId: string; currentRevision: number };
export interface MobileAuthPersistence {
  load(datasetId: string): Promise<MobileSealedState>;
  save(request: MobileSealedSave): Promise<MobileSealedSaveResult>;
}
export interface MobileAuthCrypto {
  seal(plain: Uint8Array, aad: Uint8Array): Uint8Array;
  open(sealed: Uint8Array, aad: Uint8Array): Uint8Array;
}
export interface MobilePrincipal {
  serverId: string; deviceId: string; datasetId: string; accountDomain: string;
  deviceEpoch: number; generation: number; accessTokenHash: string; accessExpiresAt: string;
}
export interface MobilePairingPermit { pairingSecret: string; expiresAt: string }
export interface MobileDeviceView { deviceId: string; deviceName: string; createdAt: string; revoked: boolean }
export interface MobileAuthService {
  serverInfo(): Promise<MobileServerInfo>;
  issuePairing(): Promise<MobilePairingPermit>;
  devices(): Promise<readonly MobileDeviceView[]>;
  revokeDevice(deviceId: string): Promise<void>;
  claim(body: MobilePairingClaim, idempotencyKey: string): Promise<MobileTokenPair>;
  refresh(body: MobileRefreshRequest, idempotencyKey: string): Promise<MobileTokenPair>;
  authenticate(accessToken: string): Promise<MobilePrincipal>;
  assertCurrent(principal: MobilePrincipal): Promise<void>;
  /** 仅可信媒体票据端口；正常access轮换不撤销设备epoch。 */
  assertDeviceCurrent(deviceId: string, deviceEpoch: number): Promise<void>;
  logout(principal: MobilePrincipal): Promise<void>;
  close(): Promise<void>;
}

export type MobileOwnerCatalogOperation = 'listAlbums' | 'getAlbum' | 'listTracks' | 'getTrack';
export interface MobileOwnerCatalogRequest {
  operation: MobileOwnerCatalogOperation; serverId: string;
  offset: number; limit: number; q: string; albumId: string | null; itemId: string | null;
  expectedRevision: string | null;
  /** 仅可信 Main 在播放后端已激活后设置；缺省仍为 001 只读目录。 */
  catalogPlaybackEnabled?: boolean;
  /** 可信 Main 下发的只读截止时刻（Epoch ms），用于过期请求在进入 SQL 前或让路期间及时退出。 */
  deadlineAtMs?: number;
}
export interface MobileOwnerCatalogSnapshot {
  datasetId: string; ownerEpoch: string; libraryRevision: string;
  operation: MobileOwnerCatalogOperation; offset: number; limit: number; total: number;
  items: readonly (MobileAlbum | MobileTrack)[];
}
/** Artist 索引只贡献选择与原作者版本；完整 DTO 仍由当前 Owner 投影。 */
export interface MobileCatalogSelectedQuery {
  kind: 'albums' | 'tracks'; ids: readonly string[]; sourceRevision: string;
}
export interface MobileOwnerCatalogSelectedRequest extends MobileCatalogSelectedQuery {
  serverId: string; catalogPlaybackEnabled?: boolean; deadlineAtMs?: number;
}
export interface MobileOwnerCatalogSelectedSnapshot {
  datasetId: string; ownerEpoch: string; sourceRevision: string; libraryRevision: string;
  kind: 'albums' | 'tracks'; items: readonly (MobileAlbum | MobileTrack)[];
}
export interface MobileOwnerLocalTrackFacts {
  detail: LocalLibraryTrackDetail; binding: MobileCatalogIdentityBinding;
  projection: MobileCatalogProjection;
}
export interface MobileOwnerArtworkSnapshot {
  datasetId: string; ownerEpoch: string; libraryRevision: string;
  artworkId: string; selectionRevision: string;
  contentType: 'image/jpeg'; bytes: Uint8Array;
}
export interface MobileCatalogReadPort {
  read(request: MobileOwnerCatalogRequest): Promise<MobileOwnerCatalogSnapshot>;
  selected?(request: MobileOwnerCatalogSelectedRequest): Promise<MobileOwnerCatalogSelectedSnapshot>;
  artwork(request: { serverId: string; artworkId: string }): Promise<MobileOwnerArtworkSnapshot>;
}
/** 仅控制后台新入场的RAM提示；不携授权结果、不改变请求或Source的期限。 */
export const MOBILE_PLAYBACK_ACTIVITY_LEASE_MS = 10_000;
export const MOBILE_PLAYBACK_ACTIVITY_MAX_LEASES = 32;
export const MOBILE_PLAYBACK_ACTIVITY_ACQUIRE_MS = 100;
export type MobileOwnerPlaybackActivityRequest =
  | { operation: 'begin' }
  | { operation: 'end'; ownerEpoch: string; leaseId: string };
export interface MobileOwnerPlaybackActivityResult {
  kind: 'playback-activity'; datasetId: string; ownerEpoch: string;
  operation: 'begin' | 'end'; leaseId: string | null;
}
export type MobileOwnerPrivateRequest =
  | { kind: 'load'; datasetId: string }
  | { kind: 'playback-load'; datasetId: string }
  | { kind: 'save'; datasetId: string; request: MobileSealedSave }
  | { kind: 'playback-save'; datasetId: string; request: MobileSealedSave }
  | { kind: 'playback-history'; datasetId: string; request: PlaybackHistoryRequest }
  | { kind: 'playback-activity'; datasetId: string; request: MobileOwnerPlaybackActivityRequest }
  | { kind: 'media-source'; datasetId: string; request: MobileOwnerSourceRequest }
  | { kind: 'content'; datasetId: string; request: MobileContentOwnerRequest }
  | { kind: 'catalog'; datasetId: string; request: MobileOwnerCatalogRequest }
  | { kind: 'catalog-selected'; datasetId: string; request: MobileOwnerCatalogSelectedRequest }
  | { kind: 'artwork'; datasetId: string; request: { serverId: string; artworkId: string } };
export type MobileOwnerPrivateResult = MobileSealedState | MobileSealedSaveResult | MobileOwnerPlaybackActivityResult
  | MobileOwnerCatalogSnapshot | MobileOwnerCatalogSelectedSnapshot | MobileOwnerArtworkSnapshot | MobileOwnerSourceResult | MobileContentOwnerResult | PlaybackHistoryReply | MobileOwnerPrivateFailure;
export interface MobileOwnerPrivateFailure {
  kind: 'mobile-error'; status: MobileServiceError['status']; code: MobileSafeErrorFacts['code'];
  retryable: boolean; retryAfterMs?: number; outcome: 'not-sent' | 'unknown' | null;
}

export interface Mobile001BackendRequest {
  operation: Mobile001Operation; request: MobileDecodedRequest<unknown>;
  accessToken: string | null; signal: AbortSignal;
}
export interface Mobile001BackendReply {
  status: number; headers: MobileHeaderPairs; body: Uint8Array;
  /** 在实际发送前再次检查设备/工作库；回调只存在于可信 Main 内存。 */
  beforeSend?: () => Promise<void>;
}
export interface Mobile001Backend {
  dispatch(request: Mobile001BackendRequest): Promise<Mobile001BackendReply>;
}
