import {
  isBackgroundEngineCommandPayload,
  isSmartPlaylistCommandPayload,
  type BackgroundEngineCommandPayloads,
  type IpcCommand,
  type IpcCommandPayloads,
  type IpcCommandResults,
  type SmartPlaylistCommandPayloads,
  type SmartPlaylistCommandResults,
} from '@music-bridge/contracts';

export interface EnginesSupervisorPort {
  request<C extends IpcCommand>(command: C, payload: IpcCommandPayloads[C]): Promise<IpcCommandResults[C]>;
}

export interface InstallEnginesHandlersOptions<TEvent> {
  handle: (channel: string, listener: (event: TEvent, ...args: unknown[]) => unknown) => void;
  invokeCore: <T>(event: TEvent, action: () => Promise<T>) => Promise<T>;
  requireTrusted: (event: TEvent) => unknown;
  fail: (code: 'INVALID_IPC_REQUEST' | 'NOT_READY' | 'INTERNAL_ERROR', message: string) => never;
  supervisor: EnginesSupervisorPort;
  saveSharedPlaylist?: (request: SmartPlaylistCommandPayloads['smartPlaylist.saveToPersonalPlaylist']) => Promise<SmartPlaylistCommandResults['smartPlaylist.saveToPersonalPlaylist'] | null>;
  pickModelPackDialog: (event: TEvent) => Promise<{ canceled: boolean; filePaths: string[] }>;
  pickSacdExtractDialog: (event: TEvent) => Promise<{ canceled: boolean; filePaths: string[] }>;
}

export function installEnginesHandlers<TEvent>(options: InstallEnginesHandlersOptions<TEvent>): void {
  const {
    handle,
    invokeCore,
    requireTrusted,
    fail,
    supervisor,
    pickModelPackDialog,
    pickSacdExtractDialog,
  } = options;

  handle('backgroundEngines:get-snapshot', (event) =>
    invokeCore(event, () => supervisor.request('backgroundEngines.getSnapshot', {})),
  );

  handle('backgroundEngines:control-task', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.controlTask', payload)) {
        fail('INVALID_IPC_REQUEST', '后台任务控制参数无效。');
      }
      return supervisor.request(
        'backgroundEngines.controlTask',
        payload as BackgroundEngineCommandPayloads['backgroundEngines.controlTask'],
      );
    }),
  );

  handle('backgroundEngines:update-policy', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.updateAcousticPolicy', payload)) {
        fail('INVALID_IPC_REQUEST', '声学引擎策略参数无效。');
      }
      return supervisor.request(
        'backgroundEngines.updateAcousticPolicy',
        payload as BackgroundEngineCommandPayloads['backgroundEngines.updateAcousticPolicy'],
      );
    }),
  );

  handle('backgroundEngines:start-model-download', (event, payload: unknown) =>
    invokeCore(event, () => {
      const normalized = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      if (!isBackgroundEngineCommandPayload('backgroundEngines.startModelDownload', normalized)) {
        fail('INVALID_IPC_REQUEST', '模型下载参数无效。');
      }
      return supervisor.request(
        'backgroundEngines.startModelDownload',
        normalized as BackgroundEngineCommandPayloads['backgroundEngines.startModelDownload'],
      );
    }),
  );

  handle('backgroundEngines:import-local-model-pack', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.importLocalModelPack', payload)) {
        fail('INVALID_IPC_REQUEST', '本地模型包路径无效。');
      }
      return supervisor.request(
        'backgroundEngines.importLocalModelPack',
        payload as BackgroundEngineCommandPayloads['backgroundEngines.importLocalModelPack'],
      );
    }),
  );

  handle('backgroundEngines:pick-model-pack', (event) =>
    invokeCore(event, async () => {
      requireTrusted(event);
      const picked = await pickModelPackDialog(event);
      if (picked.canceled || !picked.filePaths[0]) {
        return { cancelled: true, imported: false, message: '已取消选择模型包' };
      }
      const res = await supervisor.request('backgroundEngines.importLocalModelPack', {
        packFilePath: picked.filePaths[0],
      });
      return { cancelled: false, ...res };
    }),
  );

  handle('backgroundEngines:sync-model-from-lan-peer', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.syncModelFromLanPeer', payload)) {
        fail('INVALID_IPC_REQUEST', '局域网主机地址无效。');
      }
      return supervisor.request(
        'backgroundEngines.syncModelFromLanPeer',
        payload as BackgroundEngineCommandPayloads['backgroundEngines.syncModelFromLanPeer'],
      );
    }),
  );

  handle('backgroundEngines:remove-model-pack', (event) =>
    invokeCore(event, () => supervisor.request('backgroundEngines.removeModelPack', {})),
  );

  handle('backgroundEngines:trigger-incremental-index', (event, payload: unknown) =>
    invokeCore(event, () => {
      const normalized = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
      if (!isBackgroundEngineCommandPayload('backgroundEngines.triggerIncrementalIndex', normalized)) {
        fail('INVALID_IPC_REQUEST', '声学增量索引参数无效。');
      }
      return supervisor.request(
        'backgroundEngines.triggerIncrementalIndex',
        normalized as BackgroundEngineCommandPayloads['backgroundEngines.triggerIncrementalIndex'],
      );
    }),
  );

  handle('backgroundEngines:control-auto-pipeline', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isBackgroundEngineCommandPayload('backgroundEngines.controlAutoPipeline', payload)) {
        fail('INVALID_IPC_REQUEST', '自动流水线控制参数无效。');
      }
      return supervisor.request(
        'backgroundEngines.controlAutoPipeline',
        payload as BackgroundEngineCommandPayloads['backgroundEngines.controlAutoPipeline'],
      );
    }),
  );

  handle('smartPlaylist:generate-draft', (event, payload: unknown) =>
    invokeCore(event, () => {
      if (!isSmartPlaylistCommandPayload('smartPlaylist.generateDraft', payload)) {
        fail('INVALID_IPC_REQUEST', '智能歌单检索条件无效。');
      }
      return supervisor.request(
        'smartPlaylist.generateDraft',
        payload as SmartPlaylistCommandPayloads['smartPlaylist.generateDraft'],
      );
    }),
  );

  handle('smartPlaylist:save-to-personal-playlist', (event, payload: unknown) =>
    invokeCore(event, async () => {
      if (!isSmartPlaylistCommandPayload('smartPlaylist.saveToPersonalPlaylist', payload)) {
        fail('INVALID_IPC_REQUEST', '保存智能歌单参数无效。');
      }
      const request = payload as SmartPlaylistCommandPayloads['smartPlaylist.saveToPersonalPlaylist'];
      const shared = await options.saveSharedPlaylist?.(request);
      return shared ?? supervisor.request('smartPlaylist.saveToPersonalPlaylist', request);
    }),
  );

  handle('libraryGovernance:pick-sacd-extract-binary', (event) =>
    invokeCore(event, async () => {
      requireTrusted(event);
      const picked = await pickSacdExtractDialog(event);
      if (picked.canceled || !picked.filePaths[0]) {
        return { cancelled: true, binaryPath: '', available: false };
      }
      const res = await supervisor.request('libraryGovernance.setSacdExtractPath', {
        binaryPath: picked.filePaths[0],
      });
      return { cancelled: false, ...res };
    }),
  );
}
