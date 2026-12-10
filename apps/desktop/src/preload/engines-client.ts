import {
  isBackgroundEngineCommandPayload,
  isSmartPlaylistCommandPayload,
  type BackgroundEngineCommandPayloads,
  type BackgroundEngineCommandResults,
  type BackgroundEngineSnapshot,
  type SmartPlaylistCommandPayloads,
  type SmartPlaylistCommandResults,
} from '@music-bridge/contracts';

export interface EnginesPublicApi {
  getBackgroundEnginesSnapshot: () => Promise<BackgroundEngineSnapshot>;
  controlBackgroundTask: (
    request: BackgroundEngineCommandPayloads['backgroundEngines.controlTask'],
  ) => Promise<BackgroundEngineCommandResults['backgroundEngines.controlTask']>;
  updateAcousticPolicy: (
    request: BackgroundEngineCommandPayloads['backgroundEngines.updateAcousticPolicy'],
  ) => Promise<BackgroundEngineCommandResults['backgroundEngines.updateAcousticPolicy']>;
  startModelDownload: (
    request?: BackgroundEngineCommandPayloads['backgroundEngines.startModelDownload'],
  ) => Promise<BackgroundEngineCommandResults['backgroundEngines.startModelDownload']>;
  importLocalModelPack: (
    request: BackgroundEngineCommandPayloads['backgroundEngines.importLocalModelPack'],
  ) => Promise<BackgroundEngineCommandResults['backgroundEngines.importLocalModelPack']>;
  pickAndImportModelPack: () => Promise<
    | { cancelled: true; imported: false; message: string }
    | ({ cancelled: false } & BackgroundEngineCommandResults['backgroundEngines.importLocalModelPack'])
  >;
  syncModelFromLanPeer: (
    request: BackgroundEngineCommandPayloads['backgroundEngines.syncModelFromLanPeer'],
  ) => Promise<BackgroundEngineCommandResults['backgroundEngines.syncModelFromLanPeer']>;
  removeModelPack: () => Promise<BackgroundEngineCommandResults['backgroundEngines.removeModelPack']>;
  triggerIncrementalIndex: (
    request?: BackgroundEngineCommandPayloads['backgroundEngines.triggerIncrementalIndex'],
  ) => Promise<BackgroundEngineCommandResults['backgroundEngines.triggerIncrementalIndex']>;
  controlAutoPipeline: (
    request: BackgroundEngineCommandPayloads['backgroundEngines.controlAutoPipeline'],
  ) => Promise<BackgroundEngineCommandResults['backgroundEngines.controlAutoPipeline']>;
  generateSmartPlaylistDraft: (
    request: SmartPlaylistCommandPayloads['smartPlaylist.generateDraft'],
  ) => Promise<SmartPlaylistCommandResults['smartPlaylist.generateDraft']>;
  saveSmartPlaylistToPersonal: (
    request: SmartPlaylistCommandPayloads['smartPlaylist.saveToPersonalPlaylist'],
  ) => Promise<SmartPlaylistCommandResults['smartPlaylist.saveToPersonalPlaylist']>;
}

export function createEnginesClient(
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>,
): EnginesPublicApi {
  return {
    getBackgroundEnginesSnapshot: () =>
      invoke('backgroundEngines:get-snapshot') as Promise<BackgroundEngineSnapshot>,
    controlBackgroundTask: (request) => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.controlTask', request)) {
        throw new Error('后台任务控制参数无效。');
      }
      return invoke('backgroundEngines:control-task', request) as Promise<
        BackgroundEngineCommandResults['backgroundEngines.controlTask']
      >;
    },
    updateAcousticPolicy: (request) => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.updateAcousticPolicy', request)) {
        throw new Error('声学引擎策略参数无效。');
      }
      return invoke('backgroundEngines:update-policy', request) as Promise<
        BackgroundEngineCommandResults['backgroundEngines.updateAcousticPolicy']
      >;
    },
    startModelDownload: (request = {}) => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.startModelDownload', request)) {
        throw new Error('模型下载参数无效。');
      }
      return invoke('backgroundEngines:start-model-download', request) as Promise<
        BackgroundEngineCommandResults['backgroundEngines.startModelDownload']
      >;
    },
    importLocalModelPack: (request) => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.importLocalModelPack', request)) {
        throw new Error('本地模型包路径无效。');
      }
      return invoke('backgroundEngines:import-local-model-pack', request) as Promise<
        BackgroundEngineCommandResults['backgroundEngines.importLocalModelPack']
      >;
    },
    pickAndImportModelPack: () =>
      invoke('backgroundEngines:pick-model-pack') as Promise<
        | { cancelled: true; imported: false; message: string }
        | ({ cancelled: false } & BackgroundEngineCommandResults['backgroundEngines.importLocalModelPack'])
      >,
    syncModelFromLanPeer: (request) => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.syncModelFromLanPeer', request)) {
        throw new Error('局域网主机地址无效。');
      }
      return invoke('backgroundEngines:sync-model-from-lan-peer', request) as Promise<
        BackgroundEngineCommandResults['backgroundEngines.syncModelFromLanPeer']
      >;
    },
    removeModelPack: () =>
      invoke('backgroundEngines:remove-model-pack') as Promise<
        BackgroundEngineCommandResults['backgroundEngines.removeModelPack']
      >,
    triggerIncrementalIndex: (request = {}) => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.triggerIncrementalIndex', request)) {
        throw new Error('增量声学索引参数无效。');
      }
      return invoke('backgroundEngines:trigger-incremental-index', request) as Promise<
        BackgroundEngineCommandResults['backgroundEngines.triggerIncrementalIndex']
      >;
    },
    controlAutoPipeline: (request) => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.controlAutoPipeline', request)) {
        throw new Error('自动流水线控制参数无效。');
      }
      return invoke('backgroundEngines:control-auto-pipeline', request) as Promise<
        BackgroundEngineCommandResults['backgroundEngines.controlAutoPipeline']
      >;
    },
    generateSmartPlaylistDraft: (request) => {
      if (!isSmartPlaylistCommandPayload('smartPlaylist.generateDraft', request)) {
        throw new Error('智能歌单检索条件无效。');
      }
      return invoke('smartPlaylist:generate-draft', request) as Promise<
        SmartPlaylistCommandResults['smartPlaylist.generateDraft']
      >;
    },
    saveSmartPlaylistToPersonal: (request) => {
      if (!isSmartPlaylistCommandPayload('smartPlaylist.saveToPersonalPlaylist', request)) {
        throw new Error('保存智能歌单参数无效。');
      }
      return invoke('smartPlaylist:save-to-personal-playlist', request) as Promise<
        SmartPlaylistCommandResults['smartPlaylist.saveToPersonalPlaylist']
      >;
    },
  };
}
