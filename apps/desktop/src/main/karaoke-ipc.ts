import path from 'node:path';
import os from 'node:os';
import {
  isKaraokeCommandPayload,
  isMusicAnalysisCommandPayload,
  type IpcCommand,
  type IpcCommandPayloads,
  type IpcCommandResults,
  type KaraokeCommandPayloads,
  type MusicAnalysisCommandPayloads,
} from '@music-bridge/contracts';

export interface KaraokeSupervisorPort {
  request<C extends IpcCommand>(command: C, payload: IpcCommandPayloads[C]): Promise<IpcCommandResults[C]>;
}

export interface InstallKaraokeHandlersOptions<TEvent> {
  handle: (channel: string, listener: (event: TEvent, ...args: unknown[]) => unknown) => void;
  invokeCore: <T>(event: TEvent, action: () => Promise<T>) => Promise<T>;
  requireTrusted: (event: TEvent) => unknown;
  fail: (code: 'INVALID_IPC_REQUEST' | 'NOT_READY' | 'INTERNAL_ERROR', message: string) => never;
  supervisor: KaraokeSupervisorPort;
  ensureMicrophoneAccess?: () => Promise<'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown'>;
  revealInFinder?: (targetPath: string) => void;
}

export function installKaraokeHandlers<TEvent>(options: InstallKaraokeHandlersOptions<TEvent>): void {
  const { handle, invokeCore, requireTrusted, fail, supervisor, ensureMicrophoneAccess, revealInFinder } = options;

  handle('karaoke:get-snapshot', (event) =>
    invokeCore(event, () => supervisor.request('karaoke.getSnapshot', {})),
  );

  handle('karaoke:refresh-devices', (event) =>
    invokeCore(event, async () => {
      if (ensureMicrophoneAccess) {
        await ensureMicrophoneAccess().catch(() => 'unknown' as const);
      }
      return supervisor.request('karaoke.refreshDevices', {});
    }),
  );

  handle('karaoke:set-device-config', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isKaraokeCommandPayload('karaoke.setDeviceConfig', payload)) {
        fail('INVALID_IPC_REQUEST', '音频设备配置参数无效。');
      }
      return supervisor.request('karaoke.setDeviceConfig', payload as KaraokeCommandPayloads['karaoke.setDeviceConfig']);
    }),
  );

  handle('karaoke:start-separation', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isKaraokeCommandPayload('karaoke.startSeparation', payload)) {
        fail('INVALID_IPC_REQUEST', '伴奏分离请求参数无效。');
      }
      return supervisor.request('karaoke.startSeparation', payload as KaraokeCommandPayloads['karaoke.startSeparation']);
    }),
  );

  handle('karaoke:cancel-separation', (event, payload: unknown) =>
    invokeCore(event, () => {
      const normalized = payload && typeof payload === 'object' ? payload : {};
      if (!isKaraokeCommandPayload('karaoke.cancelSeparation', normalized)) {
        fail('INVALID_IPC_REQUEST', '取消分离参数无效。');
      }
      return supervisor.request('karaoke.cancelSeparation', normalized as KaraokeCommandPayloads['karaoke.cancelSeparation']);
    }),
  );

  handle('karaoke:load-stem', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isKaraokeCommandPayload('karaoke.loadStem', payload)) {
        fail('INVALID_IPC_REQUEST', '加载伴奏参数无效。');
      }
      return supervisor.request('karaoke.loadStem', payload as KaraokeCommandPayloads['karaoke.loadStem']);
    }),
  );

  handle('karaoke:delete-stem', (event, stemId: unknown) =>
    invokeCore(event, () => {
      const payload = { stemId };
      if (!isKaraokeCommandPayload('karaoke.deleteStem', payload)) {
        fail('INVALID_IPC_REQUEST', '伴奏编号无效。');
      }
      return supervisor.request('karaoke.deleteStem', payload as KaraokeCommandPayloads['karaoke.deleteStem']);
    }),
  );

  handle('karaoke:clear-unlocked-cache', (event) =>
    invokeCore(event, () => supervisor.request('karaoke.clearUnlockedCache', {})),
  );

  handle('karaoke:transport-play', (event, payload: unknown) =>
    invokeCore(event, () => {
      const normalized = payload && typeof payload === 'object' ? payload : {};
      if (!isKaraokeCommandPayload('karaoke.transportPlay', normalized)) {
        fail('INVALID_IPC_REQUEST', '播放参数无效。');
      }
      return supervisor.request('karaoke.transportPlay', normalized as KaraokeCommandPayloads['karaoke.transportPlay']);
    }),
  );

  handle('karaoke:transport-pause', (event) =>
    invokeCore(event, () => supervisor.request('karaoke.transportPause', {})),
  );

  handle('karaoke:transport-resume', (event) =>
    invokeCore(event, () => supervisor.request('karaoke.transportResume', {})),
  );

  handle('karaoke:transport-seek', (event, positionMs: unknown) =>
    invokeCore(event, () => {
      const payload = { positionMs };
      if (!isKaraokeCommandPayload('karaoke.transportSeek', payload)) {
        fail('INVALID_IPC_REQUEST', '跳转时间无效。');
      }
      return supervisor.request('karaoke.transportSeek', payload as KaraokeCommandPayloads['karaoke.transportSeek']);
    }),
  );

  handle('karaoke:transport-stop', (event) =>
    invokeCore(event, () => supervisor.request('karaoke.transportStop', {})),
  );

  handle('karaoke:set-gains', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isKaraokeCommandPayload('karaoke.setGains', payload)) {
        fail('INVALID_IPC_REQUEST', '音量参数无效。');
      }
      return supervisor.request('karaoke.setGains', payload as KaraokeCommandPayloads['karaoke.setGains']);
    }),
  );

  handle('karaoke:set-pitch', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isKaraokeCommandPayload('karaoke.setPitch', payload)) {
        fail('INVALID_IPC_REQUEST', '升降调参数无效。');
      }
      return supervisor.request('karaoke.setPitch', payload as KaraokeCommandPayloads['karaoke.setPitch']);
    }),
  );

  handle('karaoke:start-record', (event, payload: unknown) =>
    invokeCore(event, async () => {
      const normalized = payload && typeof payload === 'object' ? payload : {};
      if (!isKaraokeCommandPayload('karaoke.startRecord', normalized)) {
        fail('INVALID_IPC_REQUEST', '录音参数无效。');
      }
      if (ensureMicrophoneAccess) {
        const perm = await ensureMicrophoneAccess().catch(() => 'unknown' as const);
        if (perm === 'denied' || perm === 'restricted') {
          fail('NOT_READY', 'macOS 麦克风权限被拒绝，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 Mousa。');
        }
      }
      return supervisor.request('karaoke.startRecord', normalized as KaraokeCommandPayloads['karaoke.startRecord']);
    }),
  );

  handle('karaoke:stop-record', (event, payload: unknown) =>
    invokeCore(event, () => {
      const normalized = payload && typeof payload === 'object' ? payload : {};
      if (!isKaraokeCommandPayload('karaoke.stopRecord', normalized)) {
        fail('INVALID_IPC_REQUEST', '停止录音参数无效。');
      }
      return supervisor.request('karaoke.stopRecord', normalized as KaraokeCommandPayloads['karaoke.stopRecord']);
    }),
  );

  handle('karaoke:update-take-mix', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isKaraokeCommandPayload('karaoke.updateTakeMix', payload)) {
        fail('INVALID_IPC_REQUEST', '人声混音参数无效。');
      }
      return supervisor.request('karaoke.updateTakeMix', payload as KaraokeCommandPayloads['karaoke.updateTakeMix']);
    }),
  );

  handle('karaoke:delete-take', (event, takeId: unknown) =>
    invokeCore(event, () => {
      const payload = { takeId };
      if (!isKaraokeCommandPayload('karaoke.deleteTake', payload)) {
        fail('INVALID_IPC_REQUEST', '录音轨编号无效。');
      }
      return supervisor.request('karaoke.deleteTake', payload as KaraokeCommandPayloads['karaoke.deleteTake']);
    }),
  );

  handle('karaoke:export-mix', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isKaraokeCommandPayload('karaoke.exportMix', payload)) {
        fail('INVALID_IPC_REQUEST', '无损混音导出参数无效。');
      }
      return supervisor.request('karaoke.exportMix', payload as KaraokeCommandPayloads['karaoke.exportMix']);
    }),
  );

  handle('karaoke:delete-render', (event, renderId: unknown) =>
    invokeCore(event, () => {
      const payload = { renderId };
      if (!isKaraokeCommandPayload('karaoke.deleteRender', payload)) {
        fail('INVALID_IPC_REQUEST', '作品编号无效。');
      }
      return supervisor.request('karaoke.deleteRender', payload as KaraokeCommandPayloads['karaoke.deleteRender']);
    }),
  );

  handle('karaoke:fetch-lyrics', (event, stemId: unknown) =>
    invokeCore(event, () => {
      const payload = { stemId };
      if (!isKaraokeCommandPayload('karaoke.fetchLyrics', payload)) {
        fail('INVALID_IPC_REQUEST', '伴奏编号无效。');
      }
      return supervisor.request('karaoke.fetchLyrics', payload as KaraokeCommandPayloads['karaoke.fetchLyrics']);
    }),
  );

  handle('karaoke:reveal-in-finder', (event, targetPath: unknown) => {
    requireTrusted(event);
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || targetPath.includes('\0')) {
      return { ok: false };
    }
    // Strictly restrict Finder reveal to the isolated Karaoke vault directory
    const vaultRoot = path.resolve(path.join(os.homedir(), 'Music', 'MousaKaraoke'));
    const resolved = path.resolve(targetPath);
    if (resolved !== vaultRoot && !resolved.startsWith(`${vaultRoot}${path.sep}`)) {
      return { ok: false };
    }
    revealInFinder?.(resolved);
    return { ok: true };
  });

  // --- Music Analysis IPC Handlers ---
  handle('musicAnalysis:get-overview', (event) =>
    invokeCore(event, () => supervisor.request('musicAnalysis.getOverview', {})),
  );

  handle('musicAnalysis:start-semantic-tagging', (event) =>
    invokeCore(event, () => supervisor.request('musicAnalysis.startSemanticTagging', {})),
  );

  handle('musicAnalysis:start-theory-scan', (event, payload: unknown) =>
    invokeCore(event, () => {
      const normalized = payload && typeof payload === 'object' ? payload : {};
      if (!isMusicAnalysisCommandPayload('musicAnalysis.startTheoryScan', normalized)) {
        fail('INVALID_IPC_REQUEST', 'BPM/调性扫描参数无效。');
      }
      return supervisor.request(
        'musicAnalysis.startTheoryScan',
        normalized as MusicAnalysisCommandPayloads['musicAnalysis.startTheoryScan'],
      );
    }),
  );

  handle('musicAnalysis:stop-job', (event) =>
    invokeCore(event, () => supervisor.request('musicAnalysis.stopJob', {})),
  );

  handle('musicAnalysis:query-tracks', (event, payload: unknown) =>
    invokeCore(event, () => {
      const normalized = payload && typeof payload === 'object' ? payload : {};
      if (!isMusicAnalysisCommandPayload('musicAnalysis.queryTracks', normalized)) {
        fail('INVALID_IPC_REQUEST', '声学标签查询参数无效。');
      }
      return supervisor.request(
        'musicAnalysis.queryTracks',
        normalized as MusicAnalysisCommandPayloads['musicAnalysis.queryTracks'],
      );
    }),
  );

  handle('musicAnalysis:get-track-insight', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isMusicAnalysisCommandPayload('musicAnalysis.getTrackInsight', payload)) {
        fail('INVALID_IPC_REQUEST', '单曲分析查询参数无效。');
      }
      return supervisor.request(
        'musicAnalysis.getTrackInsight',
        payload as MusicAnalysisCommandPayloads['musicAnalysis.getTrackInsight'],
      );
    }),
  );
}
