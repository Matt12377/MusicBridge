import { createHash, randomUUID } from 'node:crypto';
import {
  MOBILE_ONE_LIMITS,
  type AudioEngineSnapshot,
  type MobileOneConflictResolutionAction,
  type MobileOneRecordingDraftRecord,
} from '@music-bridge/contracts';
import {
  OneSyncConflictError,
  OneSyncStore,
  oneEditionItemId,
  type OneDeviceScope,
  type OnePlaylistFollowSlotInput,
  type OneRecordingDraftWorkbenchProvenance,
} from '../../../../packages/bridge-core/src/mobile/one-sync-store.js';
import { classifyOneOriginalFormat } from '../../../../packages/bridge-core/src/mobile/one-original-service.js';
import {
  planOneRecordingDraft,
  type OneDraftResolvedCatalogTrack,
} from '../../../../packages/bridge-core/src/mobile/one-batch4-assets.js';
import {
  filterAndPaginateCollectionTapes,
  type MobileOneCollectionTapeStockProvider,
} from '../../../../packages/bridge-core/src/mobile/one-tape-collection-service.js';
import type { OneTrialAllowlistController } from '../../../../packages/bridge-core/src/mobile/one-trial-allowlist.js';
import type { FamilyDirectory } from './family-directory.js';
import type { MobileOneCatalogTrackRecord, MobileOnePort } from './mobile-one-backend.js';
import type { MobileOnePersonalPlaylistProvider } from './mobile-one-personal-playlists.js';
import type { OneQueueBridgeAdvanceResult, OneQueueBridgeAttachResult, OneQueueBridgeStatus, OneQueuePlaybackBridge } from './mobile-one-queue-bridge.js';
import {
  isMousaOneDesktopCollectionTapesFilter,
  isMousaOneDesktopConfirmDraftRequest,
  isMousaOneDesktopCreateTapeDraftRequest,
  isMousaOneDesktopFollowRequest,
  isMousaOneDesktopQueueResumeRequest,
  isMousaOneDesktopRelayBindingSetRequest,
  isMousaOneDesktopResolveConflictRequest,
  isMousaOneDesktopSendRequest,
  isMousaOneDesktopTapePlanPreviewRequest,
  isMousaOneDesktopUnfollowRequest,
  isMousaOneDesktopUpdateSavedPlaylistRequest,
  type MousaOneDesktopCollectionTapesFilter,
  type MousaOneDesktopCollectionTapesResult,
  type MousaOneDesktopConfirmDraftResult,
  type MousaOneDesktopCreateTapeDraftRequest,
  type MousaOneDesktopCreateTapeDraftResult,
  type MousaOneDesktopDevice,
  type MousaOneDesktopFollowResult,
  type MousaOneDesktopQueueResumeRequest,
  type MousaOneDesktopRecordingDraftSummary,
  type MousaOneDesktopRecordingDraftsResult,
  type MousaOneDesktopRelayBindingSetRequest,
  type MousaOneDesktopRelayBindingState,
  type MousaOneDesktopResolveConflictResult,
  type MousaOneDesktopSavedPlaylistsResult,
  type MousaOneDesktopSendResult,
  type MousaOneDesktopSummary,
  type MousaOneDesktopTapePlanPreviewRequest,
  type MousaOneDesktopTapePlanPreviewResult,
  type MousaOneDesktopUnfollowResult,
  type MousaOneDesktopUpdateSavedPlaylistRequest,
  type MousaOneDesktopUpdateSavedPlaylistResult,
} from '../shared/mousa-one-desktop.js';

function normalizeLocalTrackId(raw: string): string {
  const trimmed = raw.trim();
  const prefixed = /^(?:mt|lt):[^:]+:([^:]+)/u.exec(trimmed);
  if (prefixed?.[1]) return prefixed[1];
  if (trimmed.startsWith('local:')) return trimmed.slice(6).trim();
  return trimmed;
}

function isOriginalSendable(track: MobileOneCatalogTrackRecord): boolean {
  if (!track.available || track.source !== 'local' || track.isCueSegment) return false;
  return classifyOneOriginalFormat(track.audio, track.isCueSegment).eligible;
}

export interface MousaOneDesktopServiceOptions {
  family: FamilyDirectory;
  store: OneSyncStore;
  port: MobileOnePort;
  currentDataset: () => Promise<string>;
  getActiveMemberId: () => string;
  enabled: () => boolean;
  /** Human-confirmed importer into Mac's real Recording Workbench (`master_drafts`); NEVER starts recording! */
  importWorkbenchDraft?: (input: {
    datasetId: string;
    memberId: string;
    draft: MobileOneRecordingDraftRecord;
  }) => Promise<{
    macMasterDraftId: string;
    trackIds: string[];
    provenance?: OneRecordingDraftWorkbenchProvenance;
  }>;
  /** Strictly read-only "我的磁带" collection stock provider for Mac standalone tape matching. */
  collectionStockProvider?: MobileOneCollectionTapeStockProvider;
  /** Authoritative personal playlist reader for automatic follow refresh when playlists change on Mac. */
  personalPlaylistProvider?: MobileOnePersonalPlaylistProvider;
  /** Optional explicit Mac/N200 shared long-queue continuation bridge (never auto-activates on reconnect). */
  queueBridge?: OneQueuePlaybackBridge;
  /** Optional audio engine snapshot reader for listing discovered UPnP renderers by stable UDN/zoneId for explicit N200 binding. */
  getAudioEngineSnapshot?: () => Promise<AudioEngineSnapshot | null>;
  /** Optional strict trial allowlist controller guarding against accidental sends/writes during 6-track trial. */
  trialAllowlist?: OneTrialAllowlistController;
}

export function createMousaOneDesktopService(options: MousaOneDesktopServiceOptions) {
  function assertTrialWritesAllowed(datasetId: string): void {
    const ev = options.trialAllowlist?.evaluate(datasetId);
    if (!ev || ev.state === 'unrestricted') return;
    throw new Error('当前处于 Mousa One 六首首测限定模式，已禁止手动发送、歌单跟进、队列及音响接力写操作。');
  }
  function listMemberOneDevices(memberId: string) {
    return options.family.devicesForMember(memberId).filter(d => !d.pendingTransfer && d.deviceType === 'mousa_one');
  }

  function requireOwnedOneDevice(memberId: string, deviceId: string) {
    const dev = listMemberOneDevices(memberId).find(d => d.deviceId === deviceId);
    if (!dev) throw new Error('目标 Mousa One 设备不存在或不属于当前成员。');
    return dev;
  }

  async function resolveDataset(): Promise<string> {
    const datasetId = await options.currentDataset();
    if (!datasetId || typeof datasetId !== 'string') throw new Error('本地音乐库尚未就绪，请稍后再试。');
    return datasetId;
  }

  async function getSummary(): Promise<MousaOneDesktopSummary> {
    const memberId = options.getActiveMemberId();
    const isEnabled = options.enabled();
    if (!isEnabled) {
      return { schemaVersion: 1, enabled: false, activeMemberId: memberId, devices: [], follows: [], conflicts: [] };
    }
    const datasetId = await resolveDataset();
    const trialEval = options.trialAllowlist?.evaluate(datasetId);
    const trialRestricted = Boolean(trialEval && trialEval.state !== 'unrestricted');
    if (options.personalPlaylistProvider && !trialRestricted) {
      await refreshFollowedPersonalPlaylists().catch(() => undefined);
    }
    const bound = listMemberOneDevices(memberId);
    const devices: MousaOneDesktopDevice[] = bound.map(dev => {
      const scope: OneDeviceScope = {
        datasetId,
        memberId,
        deviceId: dev.deviceId,
        deviceEpoch: dev.deviceEpoch,
      };
      const items = options.store.listStoredInboxItems(scope);
      let verifiedPlayable = 0;
      let transferredUnverified = 0;
      let inProgress = 0;
      let failed = 0;
      let needEditionChoice = 0;
      for (const item of items) {
        if (!item.trackId || !item.versionId) {
          needEditionChoice++;
          continue;
        }
        const st = item.receipt.state;
        if (st === 'verified_playable') verifiedPlayable++;
        else if (st === 'transferred_unverified') transferredUnverified++;
        else if (st === 'failed') failed++;
        else inProgress++;
      }
      return {
        deviceId: dev.deviceId,
        deviceName: dev.label,
        model: dev.model ?? null,
        boundEpoch: dev.deviceEpoch,
        summary: {
          total: items.length,
          verifiedPlayable,
          transferredUnverified,
          inProgress,
          failed,
          needEditionChoice,
        },
      };
    });

    const boundSet = new Set(bound.map(d => d.deviceId));
    const follows = trialRestricted
      ? []
      : options.store
          .listPlaylistFollows(datasetId, memberId)
          .filter(f => boundSet.has(f.targetDeviceId))
          .slice(0, 200)
          .map(f => ({
            playlistId: f.playlistId,
            deviceId: f.targetDeviceId,
            title: f.playlistTitle,
            updatedAtMs: f.updatedAt,
          }));

    const conflicts = trialRestricted
      ? []
      : options.store
          .listConflicts(datasetId, memberId, { status: 'open', limit: 100 })
          .items.map(c => ({
            conflictId: c.conflictId,
            kind: c.kind,
            entityId: c.entityId,
            summary: c.summary,
            detectedAtMs: c.createdAt,
          }));

    return {
      schemaVersion: 1,
      enabled: true,
      activeMemberId: memberId,
      devices,
      follows,
      conflicts,
    };
  }

  async function resolveTracksMap(datasetId: string, rawIds: readonly string[]): Promise<{
    slotIds: string[];
    orderedIds: string[];
    byId: Map<string, MobileOneCatalogTrackRecord>;
  }> {
    const slotIds = rawIds.map(normalizeLocalTrackId).filter(Boolean);
    const orderedIds = [...new Set(slotIds)];
    const byId = new Map<string, MobileOneCatalogTrackRecord>();
    if (orderedIds.length === 0) return { slotIds, orderedIds, byId };
    const controller = new AbortController();
    const lookupIds = [...new Set(rawIds.map((r) => r.trim()).filter(Boolean).concat(orderedIds.flatMap(id => [id, `local:${id}`])))];
    const records = await options.port.findTracksByIds(datasetId, lookupIds, controller.signal);
    for (const rec of records) {
      byId.set(rec.trackId, rec);
      if (rec.localTrackUuid) byId.set(rec.localTrackUuid, rec);
      byId.set(rec.sourceItemId, rec);
      byId.set(normalizeLocalTrackId(rec.trackId), rec);
    }
    return { slotIds, orderedIds, byId };
  }

  async function sendTracks(input: { deviceId: string; trackIds: readonly string[]; label?: string }): Promise<MousaOneDesktopSendResult> {
    if (!options.enabled()) throw new Error('Mousa One 同步功能已关闭。');
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    const dev = requireOwnedOneDevice(memberId, input.deviceId);
    const scope: OneDeviceScope = { datasetId, memberId, deviceId: dev.deviceId, deviceEpoch: dev.deviceEpoch };
    const existingItemIds = new Set(options.store.listStoredInboxItems(scope).map(i => i.itemId));
    const { orderedIds, byId } = await resolveTracksMap(datasetId, input.trackIds);

    const failed: { trackId: string; reason: string }[] = [];
    let sentCount = 0;
    let alreadyRetainedCount = 0;
    const batchRef = `mac:${randomUUID()}`;

    for (const trackId of orderedIds) {
      const rec = byId.get(trackId);
      if (!rec || !isOriginalSendable(rec)) {
        failed.push({ trackId, reason: '未找到可直传原件的本地曲目' });
        continue;
      }
      const itemId = oneEditionItemId(rec.versionId);
      const already = existingItemIds.has(itemId);
      options.store.addRetention(scope, {
        itemId,
        recordingId: rec.recordingId,
        trackId: rec.trackId,
        versionId: rec.versionId,
        contentRevision: rec.contentRevision,
        reasonKind: 'manual_send',
        reasonRefId: batchRef,
      });
      existingItemIds.add(itemId);
      if (already) alreadyRetainedCount++;
      else sentCount++;
    }

    return {
      schemaVersion: 1,
      deviceId: dev.deviceId,
      sentCount,
      alreadyRetainedCount,
      failed,
    };
  }

  async function followPlaylist(input: {
    deviceId: string;
    playlistId: string;
    title?: string;
    trackIds: readonly string[];
    slotTitles?: readonly (string | null | undefined)[];
    sourceRevision?: string | null;
  }): Promise<MousaOneDesktopFollowResult> {
    if (!options.enabled()) throw new Error('Mousa One 同步功能已关闭。');
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    const dev = requireOwnedOneDevice(memberId, input.deviceId);
    const scope: OneDeviceScope = { datasetId, memberId, deviceId: dev.deviceId, deviceEpoch: dev.deviceEpoch };
    const { byId } = await resolveTracksMap(datasetId, input.trackIds);

    const slots: OnePlaylistFollowSlotInput[] = [];
    let failedCount = 0;

    for (let i = 0; i < input.trackIds.length; i += 1) {
      const rawId = input.trackIds[i]!.trim();
      const normId = normalizeLocalTrackId(rawId);
      const fallbackTitle = input.slotTitles?.[i] ?? null;
      const rec = byId.get(rawId) ?? byId.get(normId);
      if (!rec || !isOriginalSendable(rec)) {
        failedCount += 1;
        const reason = !rec
          ? (rawId.startsWith('nt:') ? 'online_only' : 'NOT_FOUND')
          : rec.source !== 'local'
            ? 'online_only'
            : rec.isCueSegment
              ? 'cue_segment_not_yet_supported'
              : !rec.available
                ? 'source_unavailable'
                : classifyOneOriginalFormat(rec.audio, rec.isCueSegment).eligible
                  ? 'source_unavailable'
                  : (classifyOneOriginalFormat(rec.audio, rec.isCueSegment) as { eligible: false; reason: string }).reason;
        slots.push({
          status: 'unavailable',
          inboxItemId: null,
          recordingId: rec?.recordingId ?? null,
          trackId: rec?.trackId ?? rawId,
          versionId: rec?.versionId ?? null,
          contentRevision: rec?.contentRevision ?? null,
          title: rec?.title ?? fallbackTitle,
          artists: Array.isArray(rec?.artists) ? [...rec.artists] : [],
          album: rec?.album ?? null,
          durationMs: rec?.durationMs ?? null,
          reason,
        });
        options.store.recordConflict(scope, {
          kind: 'specified_version_unavailable',
          entityId: `${input.playlistId}:${normId || rawId}`,
          summary: `歌单「${input.title ?? input.playlistId}」中的曲目 ${normId || rawId} 无法直接同步原件，已跳过并保留其余曲目。`,
          serverState: { playlistId: input.playlistId, trackId: normId || rawId, reason },
        });
        continue;
      }
      const itemId = oneEditionItemId(rec.versionId);
      slots.push({
        status: 'resolved',
        inboxItemId: itemId,
        recordingId: rec.recordingId ?? null,
        trackId: rec.trackId,
        versionId: rec.versionId,
        contentRevision: rec.contentRevision,
        title: rec.title ?? fallbackTitle,
        artists: Array.isArray(rec.artists) ? [...rec.artists] : [],
        album: rec.album ?? null,
        durationMs: rec.durationMs ?? null,
        reason: null,
      });
    }

    const replaced = options.store.replacePlaylistFollowSnapshot(scope, {
      playlistId: input.playlistId,
      playlistTitle: input.title?.trim() || input.playlistId,
      source: 'personal',
      ...(input.sourceRevision !== undefined ? { sourceRevision: input.sourceRevision } : {}),
      slots,
    });

    return {
      schemaVersion: 1,
      deviceId: dev.deviceId,
      playlistId: input.playlistId,
      addedCount: replaced.addedRetentions,
      alreadyRetainedCount: replaced.alreadyRetainedCount,
      failedCount,
    };
  }

  /**
   * Auto-refreshes followed personal playlists against Mac's authoritative personal playlist store.
   * Never resurrects manually unfollowed playlists and never wipes on unavailable/stale sources!
   */
  async function refreshFollowedPersonalPlaylists(targetPlaylistId?: string): Promise<void> {
    if (!options.enabled() || !options.personalPlaylistProvider) return;
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset().catch(() => null);
    if (!datasetId) return;
    const trialEval = options.trialAllowlist?.evaluate(datasetId);
    if (trialEval && trialEval.state !== 'unrestricted') return;
    const bound = listMemberOneDevices(memberId);
    const signal = AbortSignal.timeout(15_000);
    for (const dev of bound) {
      const scope: OneDeviceScope = { datasetId, memberId, deviceId: dev.deviceId, deviceEpoch: dev.deviceEpoch };
      const follows = options.store
        .listPlaylistFollows(datasetId, memberId, dev.deviceId, dev.deviceEpoch)
        .filter((f) => f.source === 'personal' && (!targetPlaylistId || f.playlistId === targetPlaylistId));
      for (const follow of follows) {
        const res = await options.personalPlaylistProvider
          .readAuthoritativePlaylist(
            {
              datasetId,
              memberId,
              playlistId: follow.playlistId,
              knownSourceRevision: follow.sourceRevision ?? null,
            },
            signal,
          )
          .catch(() => ({ status: 'unavailable' as const, reason: 'provider_error' }));
        if (res.status === 'unchanged') {
          if (follow.syncState !== 'synced') {
            options.store.markPlaylistFollowSyncState(scope, follow.playlistId, 'synced');
          }
          continue;
        }
        if (res.status === 'unavailable') {
          options.store.markPlaylistFollowSyncState(scope, follow.playlistId, 'source_unavailable');
          continue;
        }
        if (res.status === 'stale') {
          options.store.markPlaylistFollowSyncState(scope, follow.playlistId, 'source_stale');
          continue;
        }
        if (res.status === 'deleted') {
          options.store.removePlaylistFollow(scope, follow.playlistId);
          continue;
        }
        const hasRecordingOnly = res.items.some((it) => !it.trackId && Boolean(it.recordingId));
        if (!hasRecordingOnly) {
          const validItems = res.items.filter((it) => Boolean(it.trackId));
          await followPlaylist({
            deviceId: dev.deviceId,
            playlistId: follow.playlistId,
            title: res.playlistTitle,
            trackIds: validItems.map((it) => it.trackId!),
            slotTitles: validItems.map((it) => it.title ?? null),
            sourceRevision: res.sourceRevision,
          });
        } else {
          const explicitIds = [...new Set(res.items.map((it) => it.trackId).filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
          const recIds = [...new Set(res.items.map((it) => (!it.trackId ? it.recordingId : undefined)).filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];
          const [{ byId }, byRec] = await Promise.all([
            explicitIds.length ? resolveTracksMap(datasetId, explicitIds) : Promise.resolve({ slotIds: [], orderedIds: [], byId: new Map<string, MobileOneCatalogTrackRecord>() }),
            recIds.length ? options.port.findTracksByRecordingIds(datasetId, recIds, signal) : Promise.resolve(new Map<string, MobileOneCatalogTrackRecord[]>()),
          ]);
          const prefs = options.store.listHeartEditionPrefs(datasetId, memberId);
          const slots: OnePlaylistFollowSlotInput[] = [];
          for (const entry of res.items) {
            if (entry.trackId) {
              const rawId = entry.trackId.trim();
              const normId = normalizeLocalTrackId(rawId);
              const rec = byId.get(rawId) ?? byId.get(normId);
              if (!rec || !isOriginalSendable(rec)) {
                const reason = !rec
                  ? (rawId.startsWith('nt:') ? 'online_only' : 'NOT_FOUND')
                  : rec.source !== 'local'
                    ? 'online_only'
                    : rec.isCueSegment
                      ? 'cue_segment_not_yet_supported'
                      : !rec.available
                        ? 'source_unavailable'
                        : 'unsupported_format';
                slots.push({
                  status: 'unavailable',
                  inboxItemId: null,
                  recordingId: rec?.recordingId ?? entry.recordingId ?? null,
                  trackId: rec?.trackId ?? rawId,
                  versionId: rec?.versionId ?? null,
                  contentRevision: rec?.contentRevision ?? null,
                  title: rec?.title ?? entry.title ?? null,
                  artists: Array.isArray(rec?.artists) ? [...rec.artists] : [],
                  album: rec?.album ?? null,
                  durationMs: rec?.durationMs ?? null,
                  reason,
                });
                continue;
              }
              slots.push({
                status: 'resolved',
                inboxItemId: oneEditionItemId(rec.versionId),
                recordingId: rec.recordingId ?? null,
                trackId: rec.trackId,
                versionId: rec.versionId,
                contentRevision: rec.contentRevision,
                title: rec.title ?? entry.title ?? null,
                artists: Array.isArray(rec.artists) ? [...rec.artists] : [],
                album: rec.album ?? null,
                durationMs: rec.durationMs ?? null,
                reason: null,
              });
            } else if (entry.recordingId) {
              const candidates = (byRec.get(entry.recordingId) ?? []).filter(isOriginalSendable);
              const pref = prefs.get(entry.recordingId) ?? null;
              const chosen = pref
                ? candidates.find((c) => c.trackId === pref.trackId && c.versionId === pref.versionId) ?? null
                : candidates.length === 1
                  ? candidates[0]!
                  : null;
              if (chosen) {
                slots.push({
                  status: 'resolved',
                  inboxItemId: oneEditionItemId(chosen.versionId),
                  recordingId: entry.recordingId,
                  trackId: chosen.trackId,
                  versionId: chosen.versionId,
                  contentRevision: chosen.contentRevision,
                  title: chosen.title ?? entry.title ?? null,
                  artists: Array.isArray(chosen.artists) ? [...chosen.artists] : [],
                  album: chosen.album ?? null,
                  durationMs: chosen.durationMs ?? null,
                  reason: null,
                });
              } else if (candidates.length > 1) {
                const candidateTrackIds = candidates.map((c) => c.trackId);
                const first = candidates[0];
                slots.push({
                  status: 'ambiguous',
                  inboxItemId: null,
                  recordingId: entry.recordingId,
                  trackId: null,
                  versionId: null,
                  contentRevision: null,
                  title: entry.title ?? first?.title ?? null,
                  artists: Array.isArray(first?.artists) ? [...first.artists] : [],
                  album: first?.album ?? null,
                  durationMs: first?.durationMs ?? null,
                  reason: 'edition_selection_required',
                  candidateCount: candidates.length,
                  candidateTrackIds,
                });
                options.store.upsertOpenEditionConflict(scope, {
                  playlistId: follow.playlistId,
                  playlistTitle: res.playlistTitle,
                  recordingId: entry.recordingId,
                  candidateTrackIds,
                });
              } else {
                slots.push({
                  status: 'unavailable',
                  inboxItemId: null,
                  recordingId: entry.recordingId,
                  trackId: null,
                  versionId: null,
                  contentRevision: null,
                  title: entry.title ?? null,
                  artists: [],
                  album: null,
                  durationMs: null,
                  reason: pref ? 'specified_version_unavailable' : 'source_unavailable',
                });
              }
            }
          }
          options.store.replacePlaylistFollowSnapshot(scope, {
            playlistId: follow.playlistId,
            playlistTitle: res.playlistTitle,
            source: 'personal',
            sourceRevision: res.sourceRevision,
            slots,
          });
        }
      }
    }
  }

  async function unfollowPlaylist(input: { deviceId: string; playlistId: string }): Promise<MousaOneDesktopUnfollowResult> {
    if (!options.enabled()) throw new Error('Mousa One 同步功能已关闭。');
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    const dev = requireOwnedOneDevice(memberId, input.deviceId);
    const scope: OneDeviceScope = { datasetId, memberId, deviceId: dev.deviceId, deviceEpoch: dev.deviceEpoch };
    const result = options.store.removePlaylistFollow(scope, input.playlistId);
    return {
      schemaVersion: 1,
      deviceId: dev.deviceId,
      playlistId: input.playlistId,
      unfollowed: result.found,
      removedCount: result.removedCount,
    };
  }

  async function resolveConflict(input: {
    conflictId: string;
    resolution: MobileOneConflictResolutionAction;
    selectedTrackId?: string;
    selectedVersionId?: string;
    selectedContentRevision?: string;
  }): Promise<MousaOneDesktopResolveConflictResult> {
    if (!options.enabled()) {
      return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
    }
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    try {
      // 1. Pre-check member ownership, open status, and kind BEFORE any mutation
      const existing = options.store.getConflict(datasetId, memberId, input.conflictId);
      if (!existing || existing.status !== 'open') {
        return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
      }
      if (input.resolution === 'select_edition') {
        if (existing.kind !== 'edition_selection_required' || !input.selectedTrackId?.trim()) {
          return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
        }
      } else {
        if (
          input.selectedTrackId !== undefined ||
          input.selectedVersionId !== undefined ||
          input.selectedContentRevision !== undefined
        ) {
          return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
        }
        if (
          input.resolution === 'apply_client' &&
          existing.kind !== 'heart_revision_conflict' &&
          existing.kind !== 'queue_revision_conflict'
        ) {
          return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
        }
      }

      // 2. For select_edition, validate track existence, recordingId, candidates, version/revision & eligibility BEFORE mutating
      let editionPref:
        | {
            recordingId: string;
            trackId: string;
            versionId: string;
            contentRevision: string;
            title?: string | null;
            artists?: readonly string[];
            album?: string | null;
            durationMs?: number | null;
            matchIds?: readonly string[];
          }
        | undefined;
      if (input.resolution === 'select_edition') {
        const rawTrackId = input.selectedTrackId!.trim();
        let serverState: Record<string, unknown> | null = null;
        try {
          const decoded = JSON.parse(existing.serverStateJson);
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            serverState = decoded as Record<string, unknown>;
          }
        } catch {
          serverState = null;
        }
        const targetRecordingId =
          typeof serverState?.recordingId === 'string' && serverState.recordingId.trim().length > 0
            ? serverState.recordingId.trim()
            : existing.entityId;
        const rawCandidates = Array.isArray(serverState?.candidateTrackIds)
          ? serverState.candidateTrackIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : [];
        const candidateSet = rawCandidates.length > 0 ? new Set(rawCandidates) : null;

        const { byId } = await resolveTracksMap(datasetId, [rawTrackId]);
        const track = byId.get(rawTrackId) ?? byId.get(normalizeLocalTrackId(rawTrackId));
        if (!track || !isOriginalSendable(track)) {
          return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
        }
        if (!track.recordingId || track.recordingId !== targetRecordingId) {
          return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
        }
        if (
          candidateSet &&
          !candidateSet.has(rawTrackId) &&
          !candidateSet.has(track.trackId) &&
          (!track.localTrackUuid || !candidateSet.has(track.localTrackUuid)) &&
          !candidateSet.has(track.sourceItemId)
        ) {
          return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
        }
        if (
          (input.selectedVersionId && track.versionId !== input.selectedVersionId) ||
          (input.selectedContentRevision && track.contentRevision !== input.selectedContentRevision)
        ) {
          return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
        }
        editionPref = {
          recordingId: targetRecordingId,
          trackId: track.trackId,
          versionId: track.versionId,
          contentRevision: track.contentRevision,
          title: track.title ?? null,
          artists: Array.isArray(track.artists) ? [...track.artists] : [],
          album: track.album ?? null,
          durationMs: track.durationMs ?? null,
          matchIds: [
            rawTrackId,
            track.trackId,
            ...(track.localTrackUuid ? [track.localTrackUuid] : []),
            track.sourceItemId,
          ],
        };
      }

      const bumpScopes: OneDeviceScope[] = editionPref
        ? listMemberOneDevices(memberId).map((d) => ({
            datasetId,
            memberId,
            deviceId: d.deviceId,
            deviceEpoch: d.deviceEpoch,
          }))
        : [];
      options.store.resolveConflictAtomically({
        datasetId,
        memberId,
        conflictId: input.conflictId,
        resolution: input.resolution,
        ...(input.resolution === 'select_edition' ? { expectedKind: 'edition_selection_required' as const } : {}),
        ...(editionPref ? { editionPref, bumpScopes } : {}),
      });
      return { schemaVersion: 1, conflictId: input.conflictId, resolved: true };
    } catch {
      return { schemaVersion: 1, conflictId: input.conflictId, resolved: false };
    }
  }

  function isMacStandaloneDraft(draft: MobileOneRecordingDraftRecord): boolean {
    return draft.origin === 'mac_standalone' || draft.draftId.startsWith('dr_mac_');
  }

  function toDesktopDraftSummary(
    d: MobileOneRecordingDraftRecord,
    link?: { macMasterDraftId: string; confirmedAtMs: number } | null,
  ): MousaOneDesktopRecordingDraftSummary {
    const prefEval = d.plan.preferredCandidateEvaluation;
    const preferredModelLabel = prefEval
      ? `${prefEval.brand} ${prefEval.name}${prefEval.lengthMinutes !== null ? ` C${prefEval.lengthMinutes}` : ''}`
      : d.preferredCollection?.modelId ?? null;
    const origin: 'mac_standalone' | 'mousa_one' = isMacStandaloneDraft(d) ? 'mac_standalone' : 'mousa_one';
    return {
      draftId: d.draftId,
      origin,
      title: d.title,
      status: d.status,
      mode: d.mode,
      format: d.format,
      tapeLengthMinutes: d.tapeLengthMinutes,
      effectiveTapeLengthMinutes: d.plan.effectiveTapeLengthMinutes ?? d.tapeLengthMinutes,
      recommendedTapeLengthMinutes: d.plan.recommendedTapeLengthMinutes,
      ...(d.plan.canRecordWithCurrentStock !== undefined ? { canRecordWithCurrentStock: d.plan.canRecordWithCurrentStock } : {}),
      preferredModelLabel,
      fit: d.plan.fit,
      trackCount: d.tracks.length,
      totalMusicMs: d.plan.totalMusicMs,
      issueCount: d.plan.issues.length,
      macMasterDraftId: link?.macMasterDraftId ?? null,
      confirmedAtMs: link?.confirmedAtMs ?? null,
      updatedAtMs: d.updatedAtMs,
      executionStarted: false as const,
    };
  }

  async function listRecordingDrafts(): Promise<MousaOneDesktopRecordingDraftsResult> {
    const memberId = options.getActiveMemberId();
    const isEnabled = options.enabled();
    const datasetId = await resolveDataset();
    const allDrafts = options.store.listRecordingDrafts(datasetId, memberId, 100);
    // When Mousa One sync is disabled, Mac's own standalone drafts remain visible for the active member,
    // while Mousa One-submitted drafts stay hidden until One sync is enabled!
    const visibleDrafts = isEnabled
      ? allDrafts.slice(0, 50)
      : allDrafts.filter(isMacStandaloneDraft).slice(0, 50);
    const links = options.store.listRecordingDraftWorkbenchLinks(datasetId, memberId);
    return {
      schemaVersion: 1,
      enabled: isEnabled,
      activeMemberId: memberId,
      items: visibleDrafts.map((d) => toDesktopDraftSummary(d, links.get(d.draftId))),
    };
  }

  async function confirmDraftToWorkbench(input: {
    draftId: string;
    userConfirmed: true;
  }): Promise<MousaOneDesktopConfirmDraftResult> {
    if (input.userConfirmed !== true) {
      throw new Error('导入录音工作台必须经过人工明确确认。');
    }
    if (!options.importWorkbenchDraft) throw new Error('当前环境未启用 Mac 录音工作台草稿桥接。');
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    const draft = options.store.getRecordingDraft(datasetId, memberId, input.draftId);
    if (!draft) {
      throw new Error('未找到当前成员对应的录音草稿。');
    }
    // Mac standalone drafts do NOT depend on the Mousa One sync switch; Mousa One drafts still respect it.
    if (!isMacStandaloneDraft(draft) && !options.enabled()) {
      throw new Error('Mousa One 同步功能当前已关闭，无法导入来自 706 的送录草稿。');
    }
    if (draft.plan.fit === 'overflow') {
      throw new Error('该草稿按当前曲序超出目标带长容量，请先调整曲目或带长后再导入工作台。');
    }
    if (draft.tracks.length === 0 || draft.tracks.length > 100) {
      throw new Error(
        `草稿曲目数（${draft.tracks.length} 首）超出 Mac 录音工作台单次导入上限（100 首），请先删减曲目或分盘后再导入，不会进行部分导入。`,
      );
    }
    const existingLink = options.store.getRecordingDraftWorkbenchLink(datasetId, memberId, draft.draftId);
    if (existingLink) {
      return {
        schemaVersion: 1,
        draftId: draft.draftId,
        macMasterDraftId: existingLink.macMasterDraftId,
        alreadyImported: true,
        trackCount: draft.tracks.length,
        executionStarted: false,
      };
    }
    const imported = await options.importWorkbenchDraft({ datasetId, memberId, draft });
    options.store.linkRecordingDraftToWorkbench(
      datasetId,
      memberId,
      draft.draftId,
      imported.macMasterDraftId,
      Date.now(),
      imported.provenance ?? null,
    );
    return {
      schemaVersion: 1,
      draftId: draft.draftId,
      macMasterDraftId: imported.macMasterDraftId,
      alreadyImported: false,
      trackCount: imported.trackIds.length,
      executionStarted: false,
    };
  }

  async function listCollectionTapes(
    filter?: MousaOneDesktopCollectionTapesFilter,
  ): Promise<MousaOneDesktopCollectionTapesResult> {
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    const signal = AbortSignal.timeout(10_000);
    const snapshot = options.collectionStockProvider
      ? await options.collectionStockProvider.readSnapshot(datasetId, memberId, signal)
      : {
          authorized: false,
          available: false,
          unavailableReason: 'not_authorized' as const,
          collectionRevision: null,
          candidates: [],
        };
    const normLen = typeof filter?.lengthMinutes === 'number' ? filter.lengthMinutes : null;
    const normModelId = filter?.modelId?.trim() || null;
    const normBrand = filter?.brand?.trim() || null;
    const normAvail = Boolean(filter?.availableOnly);
    let offset = 0;
    if (filter?.cursor) {
      if (!filter.cursor.startsWith('ct1:') || filter.cursor.length > 512) {
        throw new Error('磁带收藏翻页游标无效。');
      }
      const rawPayload = filter.cursor.slice(4);
      interface CollectionCursorPayload {
        ds?: string;
        m?: string;
        rev?: string | null;
        l?: number | null;
        mid?: string | null;
        b?: string | null;
        av?: boolean;
        o?: number;
      }
      let decoded: CollectionCursorPayload | null = null;
      try {
        const parsed: unknown = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          decoded = parsed as CollectionCursorPayload;
        }
      } catch {
        decoded = null;
      }
      if (!decoded || typeof decoded.o !== 'number' || !Number.isSafeInteger(decoded.o) || decoded.o < 0) {
        throw new Error('磁带收藏翻页游标格式无效。');
      }
      if (decoded.ds !== datasetId || decoded.m !== memberId) {
        throw new Error('当前成员或曲库已切换，请重新刷新「我的磁带」列表。');
      }
      if ((decoded.rev ?? null) !== (snapshot.collectionRevision ?? null)) {
        throw new Error('COLLECTION_CURSOR_EXPIRED: 「我的磁带」库存已变化，请重新刷新列表。');
      }
      if (
        (decoded.l ?? null) !== normLen ||
        (decoded.mid ?? null) !== normModelId ||
        (decoded.b ?? null) !== normBrand ||
        Boolean(decoded.av) !== normAvail
      ) {
        throw new Error('筛选条件已变更，请从第一页重新读取「我的磁带」。');
      }
      offset = decoded.o;
    }
    const paged = filterAndPaginateCollectionTapes(snapshot, {
      ...(normLen !== null ? { lengthMinutes: normLen } : {}),
      ...(normModelId ? { modelId: normModelId } : {}),
      ...(normBrand ? { query: normBrand } : {}),
      onlyAvailableBlank: normAvail,
      offset,
      ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
    });
    // Use reservableCount (respecting collectorPolicy / preserve-sealed / minimumSealedReserve) — NEVER over-report protected blanks!
    const totalAvailableBlankCopies = snapshot.candidates.reduce(
      (sum, c) => sum + (c.selectableForRecording ? c.counts.reservableCount : 0),
      0,
    );
    const nextCursor =
      paged.hasMore && snapshot.collectionRevision
        ? `ct1:${Buffer.from(
            JSON.stringify({
              ds: datasetId,
              m: memberId,
              rev: snapshot.collectionRevision,
              l: normLen,
              mid: normModelId,
              b: normBrand,
              av: normAvail,
              o: paged.offset + paged.items.length,
            }),
            'utf8',
          ).toString('base64url')}`
        : null;
    return {
      schemaVersion: 1,
      collectionRevision: snapshot.collectionRevision,
      collectionAuthorized: snapshot.authorized,
      stockMutated: false,
      totalModels: snapshot.candidates.length,
      filteredTotal: paged.total,
      totalAvailableBlankCopies,
      items: paged.items,
      nextCursor,
      hasMore: paged.hasMore,
    };
  }

  async function buildResolvedDraftCatalogMap(
    datasetId: string,
    rawIds: readonly string[],
  ): Promise<Map<string, OneDraftResolvedCatalogTrack>> {
    const { byId } = await resolveTracksMap(datasetId, rawIds);
    const resolved = new Map<string, OneDraftResolvedCatalogTrack>();
    for (const [key, rec] of byId.entries()) {
      const entry: OneDraftResolvedCatalogTrack = {
        trackId: rec.trackId,
        versionId: rec.versionId,
        contentRevision: rec.contentRevision,
        title: rec.title,
        artists: rec.artists,
        durationMs: rec.durationMs,
        available: rec.available,
        source: rec.source,
      };
      resolved.set(key, entry);
      resolved.set(rec.trackId, entry);
      if (rec.localTrackUuid) resolved.set(rec.localTrackUuid, entry);
    }
    return resolved;
  }

  async function previewTapePlan(
    request: MousaOneDesktopTapePlanPreviewRequest,
  ): Promise<MousaOneDesktopTapePlanPreviewResult> {
    if (!isMousaOneDesktopTapePlanPreviewRequest(request)) {
      throw new Error('磁带分面试排参数无效（带长需为 1..360 整数或留空自动建议，翻面曲位需在曲目范围内）。');
    }
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    const signal = AbortSignal.timeout(10_000);
    const [resolvedCatalog, collectionSnapshot] = await Promise.all([
      buildResolvedDraftCatalogMap(
        datasetId,
        request.tracks.map((t) => t.trackId),
      ),
      options.collectionStockProvider
        ? options.collectionStockProvider.readSnapshot(datasetId, memberId, signal).catch(() => null)
        : Promise.resolve(null),
    ]);

    const normalizedTracks = request.tracks.map((tr) => {
      const norm = normalizeLocalTrackId(tr.trackId);
      const hit = resolvedCatalog.get(tr.trackId) ?? resolvedCatalog.get(norm);
      return {
        trackId: hit?.trackId ?? tr.trackId,
        versionId: tr.versionId ?? hit?.versionId ?? '',
        contentRevision: tr.contentRevision ?? hit?.contentRevision ?? '',
        ...(tr.title !== undefined ? { title: tr.title } : hit ? { title: hit.title } : {}),
        ...(tr.artists !== undefined ? { artists: tr.artists } : hit ? { artists: hit.artists } : {}),
        ...(tr.durationMs !== undefined ? { durationMs: tr.durationMs } : hit ? { durationMs: hit.durationMs } : {}),
      };
    });

    const planned = planOneRecordingDraft(
      {
        format: request.format,
        tapeLengthMinutes: request.tapeLengthMinutes,
        ...(request.explicitSplitAfter !== undefined ? { explicitSplitAfter: request.explicitSplitAfter } : {}),
        ...(request.leadInMs !== undefined ? { leadInMs: request.leadInMs } : {}),
        ...(request.tailMs !== undefined ? { tailMs: request.tailMs } : {}),
        ...(request.defaultGapMs !== undefined ? { defaultGapMs: request.defaultGapMs } : {}),
        ...(request.preferredCollection !== undefined ? { preferredCollection: request.preferredCollection } : {}),
        tracks: normalizedTracks,
      },
      resolvedCatalog,
      collectionSnapshot,
    );

    return {
      schemaVersion: 1,
      stockMutated: false,
      collectionRevision: collectionSnapshot?.collectionRevision ?? null,
      collectionAuthorized: collectionSnapshot?.authorized ?? false,
      plan: planned.plan,
    };
  }

  async function createTapeDraft(
    request: MousaOneDesktopCreateTapeDraftRequest,
  ): Promise<MousaOneDesktopCreateTapeDraftResult> {
    if (!isMousaOneDesktopCreateTapeDraftRequest(request)) {
      throw new Error('创建配带草稿参数无效（带长需为 1..360 整数或留空自动建议，翻面曲位需在曲目范围内）。');
    }
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    const signal = AbortSignal.timeout(10_000);
    const [resolvedCatalog, collectionSnapshot] = await Promise.all([
      buildResolvedDraftCatalogMap(
        datasetId,
        request.tracks.map((t) => t.trackId),
      ),
      options.collectionStockProvider
        ? options.collectionStockProvider.readSnapshot(datasetId, memberId, signal).catch(() => null)
        : Promise.resolve(null),
    ]);

    const normalizedTracks = request.tracks.map((tr) => {
      const norm = normalizeLocalTrackId(tr.trackId);
      const hit = resolvedCatalog.get(tr.trackId) ?? resolvedCatalog.get(norm);
      return {
        trackId: hit?.trackId ?? tr.trackId,
        versionId: tr.versionId ?? hit?.versionId ?? '',
        contentRevision: tr.contentRevision ?? hit?.contentRevision ?? '',
        ...(tr.title !== undefined ? { title: tr.title } : hit ? { title: hit.title } : {}),
        ...(tr.artists !== undefined ? { artists: tr.artists } : hit ? { artists: hit.artists } : {}),
        ...(tr.durationMs !== undefined ? { durationMs: tr.durationMs } : hit ? { durationMs: hit.durationMs } : {}),
      };
    });

    const planned = planOneRecordingDraft(
      {
        format: request.format,
        tapeLengthMinutes: request.tapeLengthMinutes,
        ...(request.explicitSplitAfter !== undefined ? { explicitSplitAfter: request.explicitSplitAfter } : {}),
        ...(request.leadInMs !== undefined ? { leadInMs: request.leadInMs } : {}),
        ...(request.tailMs !== undefined ? { tailMs: request.tailMs } : {}),
        ...(request.defaultGapMs !== undefined ? { defaultGapMs: request.defaultGapMs } : {}),
        ...(request.preferredCollection !== undefined ? { preferredCollection: request.preferredCollection } : {}),
        tracks: normalizedTracks,
      },
      resolvedCatalog,
      collectionSnapshot,
    );

    const mode = request.mode ?? 'save_draft';
    const status: MobileOneRecordingDraftRecord['status'] =
      planned.plan.fit === 'overflow'
        ? 'needs_replan'
        : mode === 'submit_for_recording'
          ? 'submitted_pending_mac'
          : 'draft_saved';
    const nowMs = Date.now();
    // Deterministic draftId when clientOperationId is supplied prevents duplicate drafts on double-clicks!
    const draftId = request.clientOperationId
      ? `dr_mac_${createHash('sha256')
          .update(`mac-draft-op-v1|${datasetId}|${memberId}|${request.clientOperationId}`)
          .digest('hex')
          .slice(0, 16)}`
      : `dr_mac_${randomUUID().slice(0, 12)}`;
    if (request.clientOperationId) {
      const existing = options.store.getRecordingDraft(datasetId, memberId, draftId);
      if (existing) {
        const existingLink = options.store.getRecordingDraftWorkbenchLink(datasetId, memberId, existing.draftId);
        return {
          schemaVersion: 1,
          stockMutated: false,
          executionStarted: false,
          draft: toDesktopDraftSummary(existing, existingLink),
          plan: existing.plan,
        };
      }
    }
    const draftRecord: MobileOneRecordingDraftRecord = {
      draftId,
      origin: 'mac_standalone',
      status,
      mode,
      title: request.title.trim(),
      sourcePlaylistId: request.sourcePlaylistId ?? null,
      sourcePlaylistRevision: request.sourcePlaylistRevision ?? null,
      sourceTapeSessionId: null,
      coverDesignId: null,
      format: request.format,
      tapeLengthMinutes: request.tapeLengthMinutes,
      lengthSelectionMode: planned.lengthSelectionMode,
      preferredCollection: request.preferredCollection ?? null,
      defaultGapMs: request.defaultGapMs ?? 2_000,
      leadInMs: request.leadInMs ?? 0,
      tailMs: request.tailMs ?? 0,
      plan: planned.plan,
      tracks: planned.tracks,
      executionStarted: false,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    const saved = options.store.saveRecordingDraft(datasetId, memberId, draftRecord);

    return {
      schemaVersion: 1,
      stockMutated: false,
      executionStarted: false,
      draft: toDesktopDraftSummary(saved, null),
      plan: saved.plan,
    };
  }

  async function listSavedPlaylists(): Promise<MousaOneDesktopSavedPlaylistsResult> {
    const memberId = options.getActiveMemberId();
    const isEnabled = options.enabled();
    if (!isEnabled) {
      return { schemaVersion: 1, enabled: false, activeMemberId: memberId, items: [] };
    }
    const datasetId = await resolveDataset();
    const items = options.store.listSavedPlaylists(datasetId, memberId, 200);
    return {
      schemaVersion: 1,
      enabled: true,
      activeMemberId: memberId,
      items,
    };
  }

  async function updateSavedPlaylist(
    request: MousaOneDesktopUpdateSavedPlaylistRequest,
  ): Promise<MousaOneDesktopUpdateSavedPlaylistResult> {
    if (!options.enabled()) throw new Error('Mousa One 同步功能已关闭。');
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    let tracksToSave:
      | Array<{
          trackId: string;
          versionId: string;
          contentRevision: string;
          title: string;
          artists: string[];
          album: string;
          durationMs: number | null;
        }>
      | undefined;

    if (request.tracks !== undefined) {
      if (request.tracks.length === 0 || request.tracks.length > MOBILE_ONE_LIMITS.maxSavedPlaylistTracks) {
        throw new Error(`个人歌单曲目数须在 1..${MOBILE_ONE_LIMITS.maxSavedPlaylistTracks} 首之间，原文件不受影响。`);
      }
      const { byId } = await resolveTracksMap(
        datasetId,
        request.tracks.map((t) => t.trackId),
      );
      tracksToSave = request.tracks.map((tr) => {
        const norm = normalizeLocalTrackId(tr.trackId);
        const rec = byId.get(tr.trackId) ?? byId.get(norm);
        return {
          trackId: rec?.trackId ?? tr.trackId,
          versionId: tr.versionId ?? rec?.versionId ?? '',
          contentRevision: tr.contentRevision ?? rec?.contentRevision ?? '',
          title: tr.title?.trim() || rec?.title || tr.trackId,
          artists: tr.artists ? [...tr.artists] : rec ? [...rec.artists] : [],
          album: tr.album?.trim() ?? rec?.album ?? '',
          durationMs: tr.durationMs !== undefined ? tr.durationMs : (rec?.durationMs ?? null),
        };
      });
    }

    try {
      const playlist = options.store.updateSavedPlaylist(datasetId, memberId, request.playlistId, {
        expectedPlaylistRevision: request.expectedPlaylistRevision,
        ...(request.title !== undefined ? { title: request.title.trim() } : {}),
        ...(request.description !== undefined ? { description: request.description } : {}),
        ...(tracksToSave !== undefined ? { tracks: tracksToSave } : {}),
      });
      return {
        schemaVersion: 1,
        playlist,
      };
    } catch (error) {
      if (error instanceof OneSyncConflictError) {
        throw new Error(error.message);
      }
      throw error;
    }
  }

  async function getSharedQueueBridgeState(): Promise<OneQueueBridgeStatus> {
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    if (options.queueBridge) {
      return options.queueBridge.getStatus({ datasetId, memberId });
    }
    const head = options.store.getQueueHead(datasetId, memberId);
    return {
      attached: false,
      mode: 'detached',
      datasetId,
      memberId,
      activeEntryId: null,
      activeIndex: null,
      activeTrackId: null,
      queueRevision: head.queueRevision,
      entriesRevision: head.entriesRevision ?? null,
      roundId: head.roundId,
      totalEntries: head.totalEntries,
      repeatMode: head.repeatMode,
      shuffleMode: head.shuffleMode,
      lastSyncedPositionMs: head.positionMs,
      lastError: null,
    };
  }

  async function resumeSharedQueue(input?: MousaOneDesktopQueueResumeRequest): Promise<OneQueueBridgeAttachResult> {
    if (!options.enabled()) throw new Error('Mousa One 功能已关闭。');
    if (!options.queueBridge) throw new Error('共享队列续播桥接尚未就绪。');
    const memberId = options.getActiveMemberId();
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    return options.queueBridge.attachAndPlay({
      datasetId,
      memberId,
      ...(input?.entryId !== undefined ? { entryId: input.entryId } : {}),
      ...(input?.positionMs !== undefined ? { positionMs: input.positionMs } : {}),
      ...(input?.expectedEntriesRevision !== undefined ? { expectedEntriesRevision: input.expectedEntriesRevision } : {}),
    });
  }

  async function advanceSharedQueue(direction: 'next' | 'previous'): Promise<OneQueueBridgeAdvanceResult> {
    if (!options.queueBridge) throw new Error('共享队列续播桥接尚未就绪。');
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    return options.queueBridge.advance(direction, { reason: 'manual' });
  }

  async function detachSharedQueue(): Promise<OneQueueBridgeStatus> {
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    if (!options.queueBridge) return getSharedQueueBridgeState();
    return options.queueBridge.detach();
  }

  async function getRelayOutputBinding(): Promise<MousaOneDesktopRelayBindingState> {
    const datasetId = await resolveDataset();
    const boundRec = options.store.getRelayOutputBinding(datasetId);
    const engine = options.getAudioEngineSnapshot ? await options.getAudioEngineSnapshot().catch(() => null) : null;
    const candidates = (engine?.upnpDevices ?? []).slice(0, 64).map((dev) => ({
      targetId: dev.udn?.trim() ? `upnp-udn:${dev.udn.trim()}` : dev.zoneId,
      zoneId: dev.zoneId,
      udn: dev.udn,
      friendlyName: dev.friendlyName,
      modelName: dev.modelName,
      online: Boolean(dev.online),
    }));
    return {
      schemaVersion: 1,
      bound: boundRec
        ? {
            targetId: boundRec.targetId,
            zoneId: boundRec.zoneId,
            udn: boundRec.udn,
            displayName: boundRec.displayName,
            updatedAtMs: boundRec.updatedAtMs,
          }
        : null,
      candidates,
    };
  }

  async function setRelayOutputBinding(
    request: MousaOneDesktopRelayBindingSetRequest,
  ): Promise<MousaOneDesktopRelayBindingState> {
    const datasetId = await resolveDataset();
    assertTrialWritesAllowed(datasetId);
    if ('clear' in request && request.clear === true) {
      options.store.setRelayOutputBinding(datasetId, null);
    } else if ('targetId' in request) {
      options.store.setRelayOutputBinding(datasetId, {
        targetId: request.targetId,
        zoneId: request.zoneId ?? null,
        udn: request.udn ?? null,
        displayName: request.displayName ?? null,
      });
    }
    return getRelayOutputBinding();
  }

  return {
    getSummary,
    sendTracks,
    followPlaylist,
    unfollowPlaylist,
    resolveConflict,
    listRecordingDrafts,
    confirmDraftToWorkbench,
    listCollectionTapes,
    previewTapePlan,
    createTapeDraft,
    listSavedPlaylists,
    updateSavedPlaylist,
    refreshFollowedPersonalPlaylists,
    getSharedQueueBridgeState,
    resumeSharedQueue,
    advanceSharedQueue,
    detachSharedQueue,
    getRelayOutputBinding,
    setRelayOutputBinding,
  };
}

export function installMousaOneDesktopHandlers<Event>(options: {
  handle: (channel: string, handler: (event: Event, ...args: unknown[]) => Promise<unknown>) => void;
  requireTrusted: (event: Event) => void;
  service: ReturnType<typeof createMousaOneDesktopService>;
}): void {
  const reject = (): Promise<never> => Promise.reject(new Error('Mousa One 请求参数无效。'));
  const safe = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); }
    catch (error) {
      throw new Error(error instanceof Error && error.message.length <= 200 ? error.message : 'Mousa One 操作未完成，请稍后重试。');
    }
  };
  options.handle('mousaOne:summary', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 0) return reject();
    return safe(() => options.service.getSummary());
  });
  options.handle('mousaOne:send-tracks', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopSendRequest(args[0])) return reject();
    return safe(() => options.service.sendTracks(args[0] as Parameters<typeof options.service.sendTracks>[0]));
  });
  options.handle('mousaOne:follow-playlist', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopFollowRequest(args[0])) return reject();
    return safe(() => options.service.followPlaylist(args[0] as Parameters<typeof options.service.followPlaylist>[0]));
  });
  options.handle('mousaOne:unfollow-playlist', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopUnfollowRequest(args[0])) return reject();
    return safe(() => options.service.unfollowPlaylist(args[0] as Parameters<typeof options.service.unfollowPlaylist>[0]));
  });
  options.handle('mousaOne:resolve-conflict', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopResolveConflictRequest(args[0])) return reject();
    return safe(() => options.service.resolveConflict(args[0] as Parameters<typeof options.service.resolveConflict>[0]));
  });
  options.handle('mousaOne:recording-drafts', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 0) return reject();
    return safe(() => options.service.listRecordingDrafts());
  });
  options.handle('mousaOne:confirm-draft-to-workbench', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopConfirmDraftRequest(args[0])) return reject();
    return safe(() => options.service.confirmDraftToWorkbench(args[0] as Parameters<typeof options.service.confirmDraftToWorkbench>[0]));
  });
  options.handle('mousaOne:collection-tapes', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length > 1) return reject();
    const raw = args[0];
    if (raw !== undefined) {
      if (!isMousaOneDesktopCollectionTapesFilter(raw)) return reject();
      return safe(() => options.service.listCollectionTapes(raw));
    }
    return safe(() => options.service.listCollectionTapes());
  });
  options.handle('mousaOne:preview-tape-plan', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopTapePlanPreviewRequest(args[0])) return reject();
    return safe(() => options.service.previewTapePlan(args[0] as MousaOneDesktopTapePlanPreviewRequest));
  });
  options.handle('mousaOne:create-tape-draft', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopCreateTapeDraftRequest(args[0])) return reject();
    return safe(() => options.service.createTapeDraft(args[0] as MousaOneDesktopCreateTapeDraftRequest));
  });
  options.handle('mousaOne:saved-playlists-list', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 0) return reject();
    return safe(() => options.service.listSavedPlaylists());
  });
  options.handle('mousaOne:saved-playlist-update', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopUpdateSavedPlaylistRequest(args[0])) return reject();
    return safe(() => options.service.updateSavedPlaylist(args[0] as MousaOneDesktopUpdateSavedPlaylistRequest));
  });
  options.handle('mousaOne:queue-status', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 0) return reject();
    return safe(() => options.service.getSharedQueueBridgeState());
  });
  options.handle('mousaOne:queue-resume', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length > 1) return reject();
    const raw = args[0];
    if (raw !== undefined) {
      if (!isMousaOneDesktopQueueResumeRequest(raw)) return reject();
      return safe(() => options.service.resumeSharedQueue(raw));
    }
    return safe(() => options.service.resumeSharedQueue());
  });
  options.handle('mousaOne:queue-advance', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || (args[0] !== 'next' && args[0] !== 'previous')) return reject();
    return safe(() => options.service.advanceSharedQueue(args[0] as 'next' | 'previous'));
  });
  options.handle('mousaOne:queue-detach', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 0) return reject();
    return safe(() => options.service.detachSharedQueue());
  });
  options.handle('mousaOne:relay-binding-get', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 0) return reject();
    return safe(() => options.service.getRelayOutputBinding());
  });
  options.handle('mousaOne:relay-binding-set', (event, ...args) => {
    options.requireTrusted(event);
    if (args.length !== 1 || !isMousaOneDesktopRelayBindingSetRequest(args[0])) return reject();
    return safe(() => options.service.setRelayOutputBinding(args[0] as MousaOneDesktopRelayBindingSetRequest));
  });
}
