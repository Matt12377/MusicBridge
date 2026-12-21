import {
  isMousaOneDesktopCollectionTapesFilter,
  isMousaOneDesktopCollectionTapesResult,
  isMousaOneDesktopConfirmDraftRequest,
  isMousaOneDesktopConfirmDraftResult,
  isMousaOneDesktopCreateTapeDraftRequest,
  isMousaOneDesktopCreateTapeDraftResult,
  isMousaOneDesktopFollowRequest,
  isMousaOneDesktopFollowResult,
  isMousaOneDesktopQueueAdvanceResult,
  isMousaOneDesktopQueueResumeRequest,
  isMousaOneDesktopQueueResumeResult,
  isMousaOneDesktopQueueStatus,
  isMousaOneDesktopRecordingDraftsResult,
  isMousaOneDesktopRelayBindingSetRequest,
  isMousaOneDesktopRelayBindingState,
  isMousaOneDesktopResolveConflictRequest,
  isMousaOneDesktopResolveConflictResult,
  isMousaOneDesktopSavedPlaylistsResult,
  isMousaOneDesktopSendRequest,
  isMousaOneDesktopSendResult,
  isMousaOneDesktopSummary,
  isMousaOneDesktopTapePlanPreviewRequest,
  isMousaOneDesktopTapePlanPreviewResult,
  isMousaOneDesktopUnfollowRequest,
  isMousaOneDesktopUnfollowResult,
  isMousaOneDesktopUpdateSavedPlaylistRequest,
  isMousaOneDesktopUpdateSavedPlaylistResult,
  type MousaOneDesktopApi,
} from '../shared/mousa-one-desktop.js';

export function createMousaOneClient(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
): MousaOneDesktopApi {
  return {
    async getSummary() {
      const value = await invoke('mousaOne:summary');
      if (!isMousaOneDesktopSummary(value)) throw new Error('Mousa One 状态回执无效。');
      return value;
    },
    async sendTracks(request) {
      if (!isMousaOneDesktopSendRequest(request)) throw new Error('发送到 Mousa One 的参数无效。');
      const value = await invoke('mousaOne:send-tracks', {
        deviceId: request.deviceId,
        trackIds: [...request.trackIds],
        ...(request.label !== undefined ? { label: request.label } : {}),
      });
      if (!isMousaOneDesktopSendResult(value)) throw new Error('发送到 Mousa One 的回执无效。');
      return value;
    },
    async followPlaylist(request) {
      if (!isMousaOneDesktopFollowRequest(request)) throw new Error('跟进歌单到 Mousa One 的参数无效。');
      const value = await invoke('mousaOne:follow-playlist', {
        deviceId: request.deviceId,
        playlistId: request.playlistId,
        ...(request.title !== undefined ? { title: request.title } : {}),
        trackIds: [...request.trackIds],
      });
      if (!isMousaOneDesktopFollowResult(value)) throw new Error('跟进歌单回执无效。');
      return value;
    },
    async unfollowPlaylist(request) {
      if (!isMousaOneDesktopUnfollowRequest(request)) throw new Error('取消跟进歌单的参数无效。');
      const value = await invoke('mousaOne:unfollow-playlist', {
        deviceId: request.deviceId,
        playlistId: request.playlistId,
      });
      if (!isMousaOneDesktopUnfollowResult(value)) throw new Error('取消跟进回执无效。');
      return value;
    },
    async resolveConflict(request) {
      if (!isMousaOneDesktopResolveConflictRequest(request)) throw new Error('处理同步冲突的参数无效。');
      const value = await invoke('mousaOne:resolve-conflict', {
        conflictId: request.conflictId,
        resolution: request.resolution,
        ...(request.selectedTrackId !== undefined ? { selectedTrackId: request.selectedTrackId } : {}),
        ...(request.selectedVersionId !== undefined ? { selectedVersionId: request.selectedVersionId } : {}),
        ...(request.selectedContentRevision !== undefined ? { selectedContentRevision: request.selectedContentRevision } : {}),
      });
      if (!isMousaOneDesktopResolveConflictResult(value)) throw new Error('冲突处理回执无效。');
      return value;
    },
    async listRecordingDrafts() {
      const value = await invoke('mousaOne:recording-drafts');
      if (!isMousaOneDesktopRecordingDraftsResult(value)) throw new Error('Mousa One 录音草稿列表回执无效。');
      return value;
    },
    async confirmDraftToWorkbench(request) {
      if (!isMousaOneDesktopConfirmDraftRequest(request)) throw new Error('导入录音工作台需人工明确确认。');
      const value = await invoke('mousaOne:confirm-draft-to-workbench', {
        draftId: request.draftId,
        userConfirmed: true,
      });
      if (!isMousaOneDesktopConfirmDraftResult(value)) throw new Error('录音工作台导入回执无效。');
      return value;
    },
    async listCollectionTapes(filter) {
      let value: unknown;
      if (filter !== undefined) {
        if (!isMousaOneDesktopCollectionTapesFilter(filter)) throw new Error('磁带收藏筛选参数无效。');
        value = await invoke('mousaOne:collection-tapes', {
          ...(filter.lengthMinutes !== undefined ? { lengthMinutes: filter.lengthMinutes } : {}),
          ...(filter.modelId !== undefined ? { modelId: filter.modelId } : {}),
          ...(filter.brand !== undefined ? { brand: filter.brand } : {}),
          ...(filter.availableOnly !== undefined ? { availableOnly: filter.availableOnly } : {}),
          ...(filter.cursor !== undefined ? { cursor: filter.cursor } : {}),
          ...(filter.limit !== undefined ? { limit: filter.limit } : {}),
        });
      } else {
        value = await invoke('mousaOne:collection-tapes');
      }
      if (!isMousaOneDesktopCollectionTapesResult(value)) throw new Error('「我的磁带」候选列表回执无效。');
      return value;
    },
    async previewTapePlan(request) {
      if (!isMousaOneDesktopTapePlanPreviewRequest(request)) throw new Error('磁带分面试排参数无效。');
      const value = await invoke('mousaOne:preview-tape-plan', {
        format: request.format,
        tapeLengthMinutes: request.tapeLengthMinutes,
        ...(request.explicitSplitAfter !== undefined ? { explicitSplitAfter: request.explicitSplitAfter } : {}),
        ...(request.leadInMs !== undefined ? { leadInMs: request.leadInMs } : {}),
        ...(request.tailMs !== undefined ? { tailMs: request.tailMs } : {}),
        ...(request.defaultGapMs !== undefined ? { defaultGapMs: request.defaultGapMs } : {}),
        ...(request.preferredCollection !== undefined ? { preferredCollection: request.preferredCollection } : {}),
        tracks: request.tracks.map((tr) => ({
          trackId: tr.trackId,
          ...(tr.versionId !== undefined ? { versionId: tr.versionId } : {}),
          ...(tr.contentRevision !== undefined ? { contentRevision: tr.contentRevision } : {}),
          ...(tr.title !== undefined ? { title: tr.title } : {}),
          ...(tr.artists !== undefined ? { artists: [...tr.artists] } : {}),
          ...(tr.album !== undefined ? { album: tr.album } : {}),
          ...(tr.durationMs !== undefined ? { durationMs: tr.durationMs } : {}),
        })),
      });
      if (!isMousaOneDesktopTapePlanPreviewResult(value)) throw new Error('磁带分面试排回执无效。');
      return value;
    },
    async createTapeDraft(request) {
      if (!isMousaOneDesktopCreateTapeDraftRequest(request)) throw new Error('创建配带草稿参数无效。');
      const value = await invoke('mousaOne:create-tape-draft', {
        ...(request.clientOperationId !== undefined ? { clientOperationId: request.clientOperationId } : {}),
        title: request.title,
        format: request.format,
        tapeLengthMinutes: request.tapeLengthMinutes,
        ...(request.mode !== undefined ? { mode: request.mode } : {}),
        ...(request.explicitSplitAfter !== undefined ? { explicitSplitAfter: request.explicitSplitAfter } : {}),
        ...(request.leadInMs !== undefined ? { leadInMs: request.leadInMs } : {}),
        ...(request.tailMs !== undefined ? { tailMs: request.tailMs } : {}),
        ...(request.defaultGapMs !== undefined ? { defaultGapMs: request.defaultGapMs } : {}),
        ...(request.preferredCollection !== undefined ? { preferredCollection: request.preferredCollection } : {}),
        ...(request.sourcePlaylistId !== undefined ? { sourcePlaylistId: request.sourcePlaylistId } : {}),
        ...(request.sourcePlaylistRevision !== undefined ? { sourcePlaylistRevision: request.sourcePlaylistRevision } : {}),
        tracks: request.tracks.map((tr) => ({
          trackId: tr.trackId,
          ...(tr.versionId !== undefined ? { versionId: tr.versionId } : {}),
          ...(tr.contentRevision !== undefined ? { contentRevision: tr.contentRevision } : {}),
          ...(tr.title !== undefined ? { title: tr.title } : {}),
          ...(tr.artists !== undefined ? { artists: [...tr.artists] } : {}),
          ...(tr.album !== undefined ? { album: tr.album } : {}),
          ...(tr.durationMs !== undefined ? { durationMs: tr.durationMs } : {}),
        })),
      });
      if (!isMousaOneDesktopCreateTapeDraftResult(value)) throw new Error('创建配带草稿回执无效。');
      return value;
    },
    async listSavedPlaylists() {
      const value = await invoke('mousaOne:saved-playlists-list');
      if (!isMousaOneDesktopSavedPlaylistsResult(value)) throw new Error('已保存个人歌单列表回执无效。');
      return value;
    },
    async updateSavedPlaylist(request) {
      if (!isMousaOneDesktopUpdateSavedPlaylistRequest(request)) throw new Error('更新个人歌单参数无效。');
      const value = await invoke('mousaOne:saved-playlist-update', {
        playlistId: request.playlistId,
        expectedPlaylistRevision: request.expectedPlaylistRevision,
        ...(request.title !== undefined ? { title: request.title } : {}),
        ...(request.description !== undefined ? { description: request.description } : {}),
        ...(request.tracks !== undefined
          ? {
              tracks: request.tracks.map((tr) => ({
                trackId: tr.trackId,
                ...(tr.versionId !== undefined ? { versionId: tr.versionId } : {}),
                ...(tr.contentRevision !== undefined ? { contentRevision: tr.contentRevision } : {}),
                ...(tr.title !== undefined ? { title: tr.title } : {}),
                ...(tr.artists !== undefined ? { artists: [...tr.artists] } : {}),
                ...(tr.album !== undefined ? { album: tr.album } : {}),
                ...(tr.durationMs !== undefined ? { durationMs: tr.durationMs } : {}),
              })),
            }
          : {}),
      });
      if (!isMousaOneDesktopUpdateSavedPlaylistResult(value)) throw new Error('更新个人歌单回执无效。');
      return value;
    },
    async getQueueStatus() {
      const value = await invoke('mousaOne:queue-status');
      if (!isMousaOneDesktopQueueStatus(value)) throw new Error('共享队列续播状态回执无效。');
      return value;
    },
    async resumeQueue(request) {
      let value: unknown;
      if (request !== undefined) {
        if (!isMousaOneDesktopQueueResumeRequest(request)) throw new Error('共享队列续播参数无效。');
        value = await invoke('mousaOne:queue-resume', {
          ...(request.entryId !== undefined ? { entryId: request.entryId } : {}),
          ...(request.positionMs !== undefined ? { positionMs: request.positionMs } : {}),
          ...(request.expectedEntriesRevision !== undefined ? { expectedEntriesRevision: request.expectedEntriesRevision } : {}),
        });
      } else {
        value = await invoke('mousaOne:queue-resume');
      }
      if (!isMousaOneDesktopQueueResumeResult(value)) throw new Error('共享队列续播回执无效。');
      return value;
    },
    async advanceQueue(direction) {
      if (direction !== 'next' && direction !== 'previous') throw new Error('共享队列切曲方向无效。');
      const value = await invoke('mousaOne:queue-advance', direction);
      if (!isMousaOneDesktopQueueAdvanceResult(value)) throw new Error('共享队列切曲回执无效。');
      return value;
    },
    async detachQueue() {
      const value = await invoke('mousaOne:queue-detach');
      if (!isMousaOneDesktopQueueStatus(value)) throw new Error('共享队列脱钩回执无效。');
      return value;
    },
    async getRelayOutputBinding() {
      const value = await invoke('mousaOne:relay-binding-get');
      if (!isMousaOneDesktopRelayBindingState(value)) throw new Error('N200 输出绑定状态回执无效。');
      return value;
    },
    async setRelayOutputBinding(request) {
      if (!isMousaOneDesktopRelayBindingSetRequest(request)) throw new Error('N200 输出绑定参数无效。');
      const payload =
        'clear' in request
          ? { clear: true as const }
          : {
              targetId: request.targetId,
              ...(request.zoneId !== undefined ? { zoneId: request.zoneId } : {}),
              ...(request.udn !== undefined ? { udn: request.udn } : {}),
              ...(request.displayName !== undefined ? { displayName: request.displayName } : {}),
            };
      const value = await invoke('mousaOne:relay-binding-set', payload);
      if (!isMousaOneDesktopRelayBindingState(value)) throw new Error('N200 输出绑定更新回执无效。');
      return value;
    },
  };
}
