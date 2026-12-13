import type {
  KaraokeCommandResults,
  KaraokePublicApi,
  KaraokeSnapshot,
  MusicAnalysisOverview,
  MusicAnalysisPublicApi,
  MusicAnalysisQueryResult,
  MusicAnalysisTrackInsight,
} from '@music-bridge/contracts';

type CoreEventSubscribe = (listener: (event: { event?: string; payload?: { state?: unknown } }) => void) => () => void;

export function createKaraokeClient(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
  subscribeCoreEvent: CoreEventSubscribe,
): KaraokePublicApi {
  return {
    getSnapshot: () => invoke('karaoke:get-snapshot') as Promise<KaraokeSnapshot>,
    refreshDevices: () => invoke('karaoke:refresh-devices') as Promise<KaraokeSnapshot>,
    setDeviceConfig: (request) => invoke('karaoke:set-device-config', request) as Promise<KaraokeSnapshot>,
    startSeparation: (request) =>
      invoke('karaoke:start-separation', request) as Promise<KaraokeCommandResults['karaoke.startSeparation']>,
    cancelSeparation: (jobId) =>
      invoke('karaoke:cancel-separation', jobId ? { jobId } : {}) as Promise<KaraokeSnapshot>,
    loadStem: (request) => invoke('karaoke:load-stem', request) as Promise<KaraokeSnapshot>,
    deleteStem: (stemId) => invoke('karaoke:delete-stem', stemId) as Promise<KaraokeSnapshot>,
    clearUnlockedCache: () =>
      invoke('karaoke:clear-unlocked-cache') as Promise<KaraokeCommandResults['karaoke.clearUnlockedCache']>,
    transportPlay: (request) => invoke('karaoke:transport-play', request ?? {}) as Promise<KaraokeSnapshot>,
    transportPause: () => invoke('karaoke:transport-pause') as Promise<KaraokeSnapshot>,
    transportResume: () => invoke('karaoke:transport-resume') as Promise<KaraokeSnapshot>,
    transportSeek: (positionMs) => invoke('karaoke:transport-seek', positionMs) as Promise<KaraokeSnapshot>,
    transportStop: () => invoke('karaoke:transport-stop') as Promise<KaraokeSnapshot>,
    setGains: (request) => invoke('karaoke:set-gains', request) as Promise<KaraokeSnapshot>,
    setPitch: (request) => invoke('karaoke:set-pitch', request) as Promise<KaraokeSnapshot>,
    startRecord: (request) => invoke('karaoke:start-record', request ?? {}) as Promise<KaraokeSnapshot>,
    stopRecord: (request) =>
      invoke('karaoke:stop-record', request ?? {}) as Promise<KaraokeCommandResults['karaoke.stopRecord']>,
    updateTakeMix: (request) =>
      invoke('karaoke:update-take-mix', request) as Promise<KaraokeCommandResults['karaoke.updateTakeMix']>,
    deleteTake: (takeId) => invoke('karaoke:delete-take', takeId) as Promise<KaraokeSnapshot>,
    exportMix: (request) =>
      invoke('karaoke:export-mix', request) as Promise<KaraokeCommandResults['karaoke.exportMix']>,
    deleteRender: (renderId) => invoke('karaoke:delete-render', renderId) as Promise<KaraokeSnapshot>,
    fetchLyrics: (stemId) => invoke('karaoke:fetch-lyrics', stemId) as Promise<KaraokeSnapshot>,
    revealInFinder: (targetPath) => invoke('karaoke:reveal-in-finder', targetPath) as Promise<{ ok: boolean }>,
    onChanged: (listener) =>
      subscribeCoreEvent((ev) => {
        if (ev?.event === 'karaoke.changed' && ev.payload?.state) {
          listener(ev.payload.state as KaraokeSnapshot);
        }
      }),
  };
}

export function createMusicAnalysisClient(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
  subscribeCoreEvent: CoreEventSubscribe,
): MusicAnalysisPublicApi {
  return {
    getOverview: () => invoke('musicAnalysis:get-overview') as Promise<MusicAnalysisOverview>,
    startSemanticTagging: () => invoke('musicAnalysis:start-semantic-tagging') as Promise<MusicAnalysisOverview>,
    startTheoryScan: (request) =>
      invoke('musicAnalysis:start-theory-scan', request ?? {}) as Promise<MusicAnalysisOverview>,
    stopJob: () => invoke('musicAnalysis:stop-job') as Promise<MusicAnalysisOverview>,
    queryTracks: (request) =>
      invoke('musicAnalysis:query-tracks', request ?? {}) as Promise<MusicAnalysisQueryResult>,
    getTrackInsight: (request) =>
      invoke('musicAnalysis:get-track-insight', request) as Promise<{ insight: MusicAnalysisTrackInsight | null }>,
    onChanged: (listener) =>
      subscribeCoreEvent((ev) => {
        if (ev?.event === 'musicAnalysis.changed' && ev.payload?.state) {
          listener(ev.payload.state as MusicAnalysisOverview);
        }
      }),
  };
}
