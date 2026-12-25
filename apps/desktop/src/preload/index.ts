import type { IngestApi } from '../shared/ingest.js'
import { createLocalAlbumClient } from './local-album-client.js'
import { createArtistCatalogClient } from './artist-catalog-client.js'
import { createLocalWorkbenchClient, installTrustedDirectoryDrop, type TrustedDirectoryDropEvent } from './local-workbench-client.js'
import { createLocalOrganizerClient } from './local-organizer-client.js'
import { createLocalArtworkClient } from './local-artwork-client.js'
import {createMBQueueClient} from './mb-queue-client.js'
import {createLocalLibraryClient} from './local-library-client.js'
import { PerformanceTraceRecorder, isCollectionReadonlySettings, isCollectionRefreshResult } from '@music-bridge/contracts'
import { createPerformanceInvoker, createPerformanceInteractions } from '../shared/performance-transport.js'
import { createLibraryReadTerminalClient } from './library-read-terminal.js'
import { createRecordingPrintClient } from './recording-print-client.js'
import { createRecordingReplicaClient } from './recording-replica-client.js'
import { createRecordingDeviceClient } from './recording-device-client.js'
import { createRecordingRecordClient } from './recording-record-client.js'
import { createRecordingWorkspaceClient } from './recording-workspace-client.js'
import { createRecordingCandidateClient } from './recording-candidate-client.js'
import { createPreparationZipClient } from './preparation-zip-client.js'
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createMobileConnectionClient } from './mobile-connection-client.js'
import { createMousaOneClient } from './mousa-one-client.js'
import { createAudioEngineClient } from './audio-engine-client.js'
import { createAcousticsClient } from './acoustics-client.js'
import { createKaraokeClient, createMusicAnalysisClient } from './karaoke-client.js'
import { createEnginesClient } from './engines-client.js'
import type {
  RemoteCoreTunnelState,
  RoonImageResult,
  TrackSummary,
  TypedIpcEvent,
} from '@music-bridge/contracts'

import { createPreloadApi } from './api.js'
import { createRecordingAttemptClient } from './recording-attempt-client.js'
import { createCommandOutboxClient, createCommandOutboxDatasetScope } from './command-outbox-client.js'
import { summarizePreloadRoonImage } from './image-diagnostic.js'
import { unwrapRoonImageIpc, type RoonImageIpcEnvelope } from '../roon-image-ipc.js'

if (!process.contextIsolated) {
  throw new Error('Music Bridge requires contextIsolation')
}

const recordRoonImageShape =
  process.env.MUSIC_BRIDGE_ROON_IMAGE_GATE === '1'
  && /^\/tmp\/musicbridge-roon-image-gate-[A-Za-z0-9._-]+\.jsonl$/u.test(
    process.env.MUSIC_BRIDGE_ROON_IMAGE_GATE_PATH ?? '',
  )

// 偏好消息与DOM/module完成独立，避免Renderer等待Main、Main又等待DOMContentLoaded。
const startupNonceArguments = process.argv?.filter(value => value.startsWith('--music-bridge-startup-nonce=')) ?? []
const startupNonce = startupNonceArguments.length === 1 ? startupNonceArguments[0]!.slice('--music-bridge-startup-nonce='.length) : undefined
let initialBootstrapReady = startupNonce === undefined
const initialBootstrap = startupNonce === undefined ? Promise.resolve() : (async () => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(startupNonce)) throw new Error('[NOT_READY] 启动窗口身份无效。')
  let readable = false, autoStart = false, sshTarget: string | null = null
  try {
    autoStart = window.localStorage.getItem('musicbridge.remoteCore.autoStart') === '1'
    sshTarget = window.localStorage.getItem('musicbridge.remoteCore.sshTarget')
    readable = sshTarget === null || sshTarget.length <= 255
    if (!readable) { autoStart = false; sshTarget = null }
  } catch { autoStart = false; sshTarget = null }
  // 同窗口重载只会收到已消费的偏好回执，再等待/复用原终态，不重新派发autoStart。
  await ipcRenderer.invoke('remote-core:bootstrap-preference', { version: 1, nonce: startupNonce, readable, autoStart, sshTarget }).catch(() => undefined)
  await ipcRenderer.invoke('remote-core:bootstrap-ready', { version: 1, nonce: startupNonce })
  initialBootstrapReady = true
})()
void initialBootstrap.catch(() => undefined)

const rendererPerformance = new PerformanceTraceRecorder({ component: 'renderer', enabled: process.argv?.includes('--music-bridge-performance-trace=1') ?? false })
const interactions = createPerformanceInteractions(rendererPerformance)
const invokeObserved: typeof ipcRenderer.invoke = createPerformanceInvoker(
  (channel, ...args) => ipcRenderer.invoke(channel, ...args), rendererPerformance,
  callback => { if (typeof requestAnimationFrame === 'function') requestAnimationFrame(callback) },
  interactions.consume,
) as typeof ipcRenderer.invoke
const invokePerformance: typeof ipcRenderer.invoke = (channel, ...args) => {
  // 固定的应用壳能力不依赖资料库/账号/播放；Main仍验证当前窗口与参数。
  if (initialBootstrapReady || channel === 'app:get-info' || channel === 'app:set-appearance-theme' || channel === 'app:get-login-item' || channel === 'app:set-login-item') return invokeObserved(channel, ...args)
  // 原启动序列从静态info继续到remote状态；只允许这两个纯读等待，不排队业务意图。
  if (channel === 'remote-core:get-state' || channel === 'commandOutbox:context') return initialBootstrap.then(() => invokeObserved(channel, ...args))
  return Promise.reject(new Error('[NOT_READY] 应用正在准备，请稍后操作。'))
}
const invokeScoped = (channel: string, value?: unknown): Promise<unknown> => invokePerformance(channel, value)
const preparedDatasetId = createCommandOutboxDatasetScope(invokeScoped)
// 纯context可以预取；业务不能挂在它后面，在准备完成后自动发送旧点击。
const getDatasetId = (): Promise<string> => initialBootstrapReady
  ? preparedDatasetId()
  : Promise.reject(new Error('[NOT_READY] 应用正在准备，请稍后操作。'))
const outbox = createCommandOutboxClient(invokeScoped, getDatasetId)
const workspaceClient = createRecordingWorkspaceClient(invokeScoped, request => outbox.submit('recordingWorkspace.put', request), getDatasetId)
const candidateClient = createRecordingCandidateClient(invokeScoped, request => outbox.submit('recordingCandidates.select', request), getDatasetId)
const preparationZipClient = createPreparationZipClient(invokeScoped, getDatasetId)
const localAlbumClient = createLocalAlbumClient(invokeScoped, getDatasetId)
const localWorkbenchClient = createLocalWorkbenchClient(invokeScoped, getDatasetId)

// 文件路径只在原生拖放事件栈内获取，网页仅能一次性兑取该次拖入。
function ingestClient(invoke:(channel:string,...args:unknown[])=>Promise<any>,getPath:(file:File)=>string):IngestApi {
  let listener:((ticket:string)=>void)|undefined
  let grant:{ticket:string;dir:string;until:number}|undefined
  const target=(e:DragEvent)=>e.isTrusted && e.target instanceof Element && e.target.closest('[data-mousa-ingest-drop]') && listener
  const over=(event:DragEvent)=>{
    if(target(event)&&event.dataTransfer) {event.preventDefault();event.dataTransfer.dropEffect='copy'}
  }
  const drop=(event:DragEvent)=>{
    if(!target(event))return
    event.preventDefault();event.stopPropagation()
    const files=event.dataTransfer?.files
    if(files?.length!==1||!(files[0] instanceof File))return
    const dir=getPath(files[0])
    if(!dir?.startsWith('/'))return
    grant={ticket:crypto.randomUUID(),dir,until:Date.now()+10000}
    listener?.(grant.ticket)
  }
  document.addEventListener('dragover',over,true)
  document.addEventListener('drop',drop,true)
  window.addEventListener('unload',()=>{
    document.removeEventListener('dragover',over,true)
    document.removeEventListener('drop',drop,true)
    listener=undefined;grant=undefined
  },{once:true})
  const request=(op:string,...args:unknown[])=>invoke('libraryIngest:command',op,...args)
  return {
    list:source=>request('list',source),
    open:(id,category)=>request('open',id,category),
    choose:category=>request('choose',category),
    onDrop(handler){
      if(typeof handler!=='function')throw new Error('请重新打开预检台。')
      listener=handler
      return ()=>{if(listener===handler){listener=undefined;grant=undefined}}
    },
    async drop(ticket,category){
      const current=grant;grant=undefined
      if(!current||current.ticket!==ticket||current.until<Date.now())throw new Error('请重新拖入专辑目录。')
      return request('drop',current.dir,category)
    },
    prepare:(id,options,supplement)=>request('prepare',id,options,supplement),
    recognize:(id)=>request('recognize',id),
    commit:(id,decision)=>request('commit',id,decision),
    retryScan:()=>request('retryScan'),
    pendingScan:()=>request('pendingScan'),
    progress:()=>request('progress'),
  }
}
if (process.argv?.includes('--music-bridge-library-ingest=v1')) {
  contextBridge.exposeInMainWorld('mousaIngest', Object.freeze(ingestClient(invokePerformance, file => webUtils.getPathForFile(file))))
}
contextBridge.exposeInMainWorld('musicBridgeCatalog', Object.freeze(createArtistCatalogClient(invokeScoped, getDatasetId)))

contextBridge.exposeInMainWorld(
  'musicBridge',
  createPreloadApi(
    () => invokePerformance('app:get-info'),
    () => invokePerformance('core:get-health'),
    () => invokePerformance('core:get-state'),
    () => invokePerformance('core:ping'),
    () => invokePerformance('diagnostics:export'),
    () => invokePerformance('auth:get-state'),
    () => invokePerformance('auth:begin-qr'),
    (challengeId: string) => invokePerformance('auth:poll-qr', challengeId),
    (challengeId: string) => invokePerformance('auth:cancel-qr', challengeId),
    () => invokePerformance('auth:logout'),
    () => invokePerformance('account:get-state'),
    () => invokePerformance('account:refresh'),
    (query: string, page: { offset: number; limit: number }) =>
      invokePerformance('library:search', query, page),
    (page: { offset: number; limit: number }) => invokePerformance('library:liked', page),
    () => invokePerformance('library:playlists'),
    (playlistId: string, page: { offset: number; limit: number }) =>
      invokePerformance('library:playlist', playlistId, page),
    () => invokePerformance('library:daily-recommendations'),
    () => invokePerformance('roon:list-zones'),
    (zoneId: string) => invokePerformance('roon:select-zone', zoneId),
    (trackId: string) => invokePerformance('lyrics:get', trackId),
    () => invokePerformance('playback:get-state'),
    (trackId: string, qualityPreference: string, rendererClickAtMs?: number) =>
      invokePerformance('playback:play', trackId, qualityPreference, rendererClickAtMs),
    target => target ? invokePerformance('playback:pause', target) : invokePerformance('playback:pause'),
    () => invokePerformance('playback:resume'),
    () => invokePerformance('playback:stop'),
    () => invokePerformance('playback:next'),
    () => invokePerformance('playback:previous'),
    (items, index) => invokePerformance('playback:replace-queue', items, index),
    (items) => invokePerformance('playback:append-queue', items),
    (items) => invokePerformance('playback:insert-next', items),
    (listener: (event: TypedIpcEvent) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, message: TypedIpcEvent): void => {
        listener(message)
      }
      ipcRenderer.on('core:event', handler)
      return () => ipcRenderer.removeListener('core:event', handler)
    },
    (listener: (command: 'show-queue') => void) => {
      const handler = (_event: Electron.IpcRendererEvent, command: 'show-queue'): void => {
        if (command === 'show-queue') listener(command)
      }
      ipcRenderer.on('app:command', handler)
      return () => ipcRenderer.removeListener('app:command', handler)
    },
    () => invokePerformance('remote-core:get-state'),
    (sshTarget: string) => invokePerformance('remote-core:start', sshTarget),
    () => invokePerformance('remote-core:stop'),
    () => invokePerformance('remote-core:reconnect'),
    (listener: (state: RemoteCoreTunnelState) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: RemoteCoreTunnelState): void => {
        listener(state)
      }
      ipcRenderer.on('remote-core:event', handler)
      return () => ipcRenderer.removeListener('remote-core:event', handler)
    },
    (query: string, page: { offset: number; limit: number }) =>
      invokePerformance('library:search-artists', query, page),
    (query: string, page: { offset: number; limit: number }) =>
      invokePerformance('library:search-albums', query, page),
    (artistId: string, page: { offset: number; limit: number }) =>
      invokePerformance('library:artist', artistId, page),
    (albumId: string, page: { offset: number; limit: number }) =>
      invokePerformance('library:album', albumId, page),
    (page: { offset: number; limit: number }) => invokePerformance('roon:library:albums', page),
    (page: { offset: number; limit: number }) => invokePerformance('roon:library:artists', page),
    (page: { offset: number; limit: number }) => invokePerformance('roon:library:genres', page),
    (page: { offset: number; limit: number }) => invokePerformance('roon:library:playlists', page),
    (reference: string, page: { offset: number; limit: number }) =>
      invokePerformance('roon:library:album', reference, page),
    (reference: string, page: { offset: number; limit: number }) =>
      invokePerformance('roon:library:artist', reference, page),
    (reference: string, page: { offset: number; limit: number }) =>
      invokePerformance('roon:library:genre', reference, page),
    (reference: string, page: { offset: number; limit: number }) =>
      invokePerformance('roon:library:playlist', reference, page),
    (query: string, page: { offset: number; limit: number }, kind?: 'track' | 'album' | 'artist') =>
      invokePerformance('roon:library:search', query, page, kind),
    async (reference: string, options?: { scale?: 'fit' | 'fill' | 'stretch'; width?: number; height?: number; format?: 'image/jpeg' | 'image/png' }) => {
      const envelope = await invokePerformance(
        'roon:library:image',
        reference,
        options,
      ) as RoonImageIpcEnvelope
      const result: RoonImageResult = unwrapRoonImageIpc(envelope)
      if (recordRoonImageShape) {
        try {
          await invokePerformance(
            'roon:image:diagnostic',
            summarizePreloadRoonImage(result),
          )
        } catch {
          // 诊断采样不得改变图片行为。
        }
      }
      return result
    },
    (reference: string, zoneId: string, queueReferences?: readonly string[], contextHandle?: string) => contextHandle === undefined
      ? invokePerformance('roon:library:play', reference, zoneId, queueReferences)
      : invokePerformance('roon:library:play', reference, zoneId, queueReferences, contextHandle),
    (reference: string, zoneId: string) => invokePerformance('roon:library:queue', reference, zoneId),
    (kind: 'track' | 'album' | 'artist' | undefined, page: { offset: number; limit: number }) =>
      invokePerformance('favorites:list', kind, page),
    (descriptor) => invokePerformance('favorites:check', descriptor),
    (descriptor, favorite) => invokePerformance('favorites:set', descriptor, favorite),
    (trackId: string) => invokePerformance('library:like-status', trackId),
    (trackId: string, liked: boolean) => invokePerformance('library:like', trackId, liked),
    (track: TrackSummary) => invokePerformance('library:match', track),
    (query: string, page: { offset: number; limit: number }) => invokePerformance('library:aggregate-search', query, page),
    (positionMs: number) => invokePerformance('playback:seek', positionMs),
    () => invokePerformance('roon:transport:stop'),
    (index: number) => invokePerformance('playback:play-queue-index', index),
    () => invokePerformance('lyrics:match:get'),
    (matchSessionId: string, candidateId: string) =>
      invokePerformance('lyrics:match:select', matchSessionId, candidateId),
    () => invokePerformance('lyrics:match:revoke'),
    {
      pickCollectionPhoto: () => invokePerformance('collection:pick-photo'),
      addCollectionPhoto: request => outbox.submit('collection.addPhoto', request),
      getCollectionPhoto: photoId => invokePerformance('collection:photo', photoId),
      changeCollectionPhoto: request => outbox.submit('collection.changePhoto', request),
      listCollection: (page, filter) => invokePerformance('collection:list', page, filter),
      getCollectionModel: (modelId, page) => invokePerformance('collection:detail', modelId, page),
      getCollectionCopy: workspaceClient.getCollectionCopy,
      receiveCollectionStock: request => outbox.submit('collection.receive', request),
      materializeCollectionCopy: request => outbox.submit('collection.materialize', request),
      updateCollectionCopy: request => outbox.submit('collection.updateCopy', request),
      setCollectionPolicy: request => outbox.submit('collection.setPolicy', request),
    },
    {
      listPhysicalMusic: (page, filter) => invokePerformance('physicalMusic:list', page, filter),
      getPhysicalMusic: id => invokePerformance('physicalMusic:detail', id),
      getCommercialCopies: (releaseId, page) => invokePerformance('physicalMusic:copies', releaseId, page),
      savePhysicalRelease: request => outbox.submit('physicalMusic.saveRelease', request),
      materializeCommercialCopy: request => outbox.submit('physicalMusic.materializeCopy', request),
      saveCommercialCopyDetails: request => outbox.submit('physicalMusic.saveCopyDetails', request),
      assignCommercialCopyPhoto: request => outbox.submit('physicalMusic.assignCopyPhoto', request),
      saveLegacyRecording: request => outbox.submit('physicalMusic.saveLegacy', request),
      addPhysicalMusicPhoto: request => outbox.submit('physicalMusic.addPhoto', request),
      getPhysicalMusicPhoto: photoId => invokePerformance('physicalMusic:photo', photoId),
      removePhysicalMusicPhoto: request => outbox.submit('physicalMusic.removePhoto', request),
    },
    {
      searchPhysicalRoonAlbums: (query, page) => invokePerformance('physicalLinks:search', query, page),
      listDigitalAlbums: page => invokePerformance('physicalLinks:digitalList', page),
      getDigitalAlbum: id => invokePerformance('physicalLinks:digitalDetail', id),
      getPhysicalLinks: releaseId => invokePerformance('physicalLinks:physical', releaseId),
      getPhysicalLinkHistory: (releaseId, page) => invokePerformance('physicalLinks:history', releaseId, page),
      getDigitalRuntime: id => invokePerformance('physicalLinks:runtime', id),
      confirmPhysicalLink: request => outbox.submit('physicalLinks.confirmWithEvidence', request),
      relocateDigitalAlbum: request => outbox.submit('physicalLinks.relocate', request),
      registerDigitalAlbum: request => outbox.submit('physicalLinks.register', request),
      removePhysicalLink: request => outbox.submit('physicalLinks.removeWithEvidence', request),
      confirmPhysicalAbsence: request => outbox.submit('physicalLinks.absence', request),
      getCollectionMatrix: (page, query) => invokePerformance('physicalLinks:matrix', page, query),
    },
    {
      listMasterDrafts: page => invokePerformance('recordingDrafts:list', page),
      getMasterDraft: id => invokePerformance('recordingDrafts:detail', id),
      appendMasterDraft: request => outbox.submit('recordingDrafts.append', request),
      updateMasterDraft: request => outbox.submit('recordingDrafts.update', request),
      getMasterDraftTrackRuntime: (draftId, trackId) => invokePerformance('recordingDrafts:runtime', draftId, trackId),
    },
    {
      listRecordingSourceRoots: () => invokePerformance('recordingSources:roots'),
      chooseRecordingSourceRoot: commandId => outbox.submit('recordingSources.chooseRoot', { commandId }),
      revokeRecordingSourceRoot: request => outbox.submit('recordingSources.revoke', request),
      chooseRecordingSource: request => outbox.submit('recordingSources.choose', request),
      getDraftSources: draftId => invokePerformance('recordingSources:snapshot', draftId),
      getRecordingSourceJob: id => invokePerformance('recordingSources:job', id),
      cancelRecordingSourceJob: request => outbox.submit('recordingSources.cancel', request),
      recheckRecordingSource: request => outbox.submit('recordingSources.recheck', request),
      confirmRecordingSource: request => outbox.submit('recordingSources.confirm', request),
    },
    {
      listMediaPlans: draftId => invokePerformance('recordingMedia:plans', draftId),
      getMediaPlan: id => invokePerformance('recordingMedia:detail', id),
      previewMediaPlan: request => invokePerformance('recordingMedia:preview', request),
      balanceMediaPlan: (draftId, spec) => invokePerformance('recordingMedia:balance', draftId, spec),
      saveMediaPlan: request => outbox.submit('recordingMedia.save', request),
      reserveMediaPlan: request => outbox.submit('recordingMedia.reserve', request),
      releaseMediaPlan: request => outbox.submit('recordingMedia.release', request),
    },
    {
      listMasterVersions: draftId => invokePerformance('recordingVersions:list', draftId),
      previewMasterVersions: request => invokePerformance('recordingVersions:preview', request),
      freezeMasterVersions: request => outbox.submit('recordingVersions.freeze', request),
      getMasterVersionJob: id => invokePerformance('recordingVersions:job', id),
      cancelMasterVersionJob: request => outbox.submit('recordingVersions.cancel', request),
    },
    {
      listPreparationDestinations: () => invokePerformance('recordingPreparation:destinations'),
      choosePreparationDestination: commandId => outbox.submit('recordingPreparation.chooseDestination', { commandId }),
      revokePreparationDestination: request => outbox.submit('recordingPreparation.revoke', request),
      listPreparations: draftId => invokePerformance('recordingPreparation:list', draftId),
      previewPreparation: request => invokePerformance('recordingPreparation:preview', request),
      startPreparation: request => outbox.submit('recordingPreparation.start', request),
      getPreparationJob: id => invokePerformance('recordingPreparation:job', id),
      cancelPreparationJob: request => outbox.submit('recordingPreparation.cancel', request),
      openPreparationWorkspace: id => invokePerformance('recordingPreparation:open', id),
    },
    {
      listPrepared: draftId => invokePerformance('recordingPrepared:list', draftId),
      listPreparedSelections: preparationId => invokePerformance('recordingPrepared:selections', preparationId),
      choosePreparedRender: request => outbox.submit('recordingPrepared.choose', request),
      revokePreparedSelection: request => outbox.submit('recordingPrepared.revoke', request),
      revokePreparedSelections: requests => outbox.submitPreparedRevocations(requests),
      previewPreparedImport: request => invokePerformance('recordingPrepared:previewImport', request),
      startPreparedImport: request => outbox.submit('recordingPrepared.startImport', request),
      getPreparedImportJob: id => invokePerformance('recordingPrepared:job', id),
      cancelPreparedImport: request => outbox.submit('recordingPrepared.cancel', request),
      reviewPrepared: request => invokePerformance('recordingPrepared:review', request),
      freezePrepared: request => outbox.submit('recordingPrepared.freeze', request),
    },
    {
      listRecordingProfiles: () => invokePerformance('recordingProfiles:list'),
      getRecordingProfileHistory: profileId => invokePerformance('recordingProfiles:history', profileId),
      getRecordingProfileVersion: versionId => invokePerformance('recordingProfiles:version', versionId),
      saveRecordingProfile: request => outbox.submit('recordingProfiles.save', request),
      getRecordingSession: draftId => invokePerformance('recordingProfiles:session', draftId),
      saveRecordingSession: request => outbox.submit('recordingProfiles.saveSession', request),
    },
    {
      listExecutionAssets: draftId => invokePerformance('recordingExecution:list', draftId),
      previewExecutionAsset: request => invokePerformance('recordingExecution:preview', request),
      startExecutionAsset: request => outbox.submit('recordingExecution.start', request),
      getExecutionJob: id => invokePerformance('recordingExecution:job', id),
      cancelExecutionJob: request => outbox.submit('recordingExecution.cancel', request),
      cancelExecutionRead: id => invokePerformance('recordingExecution:cancelRead', id),
      verifyExecutionAsset: request => invokePerformance('recordingExecution:verify', request),
    },
    {
      listArchiveRoots: () => invokePerformance('recordingArchive:roots'),
      chooseArchiveRoot: commandId => outbox.submit('recordingArchive.choose', { commandId }),
      initializeArchiveRoot: request => outbox.submit('recordingArchive.initialize', request),
      revokeArchiveRoot: request => outbox.submit('recordingArchive.revokeRoot', request),
      previewArchive: request => invokePerformance('recordingArchive:preview', request),
      startArchive: request => outbox.submit('recordingArchive.start', request),
      listArchives: draftId => invokePerformance('recordingArchive:list', draftId),
      getArchiveOperation: id => invokePerformance('recordingArchive:operation', id),
      cancelArchive: request => outbox.submit('recordingArchive.cancel', request),
      resumeArchive: request => outbox.submit('recordingArchive.resume', request),
      verifyArchive: request => invokePerformance('recordingArchive:verify', request),
      cancelArchiveRead: id => invokePerformance('recordingArchive:cancelRead', id),
    },
    {
      activateRestoredDataset: request => outbox.submit('recordingBackups.activate', request),
      getBackupOverview: () => invokePerformance('recordingBackups:overview'),
      chooseBackupRoot: request => outbox.submit('recordingBackups.choose', request),
      startBackupJob: request => outbox.submit('recordingBackups.start', request),
      cancelBackupJob: request => outbox.submit('recordingBackups.cancel', request),
      revokeBackupRoot: request => outbox.submit('recordingBackups.revoke', request),
    },
    {
      getCommandOutbox: () => invokePerformance('commandOutbox:overview'),
      retryCommandOutbox: request => invokePerformance('commandOutbox:retry', request),
      dismissCommandOutbox: request => invokePerformance('commandOutbox:dismiss', request),
      acknowledgeCommandOutbox: request => invokePerformance('commandOutbox:acknowledge', request),
    },
    {
      registerReferenceSource: request => outbox.submit('referenceCatalog.registerSource', request),
      pickCassetteArchive: id => invokePerformance('cassetteCatalog:pick-archive', id),
      controlCassettePreview: request => invokePerformance('cassetteCatalog:control-preview', request),
      importCassetteArchive: request => outbox.submit('referenceCatalog.importArchive', request),
      getCassetteReferenceDetail: request => invokePerformance('cassetteCatalog:detail', request),
      previewReferenceSourceZip: request => invokePerformance('referenceCatalog:previewSourceZip', request),
      registerReferenceSourceZip: request => outbox.submit('referenceCatalog.registerSourceZip', request),
      listReferenceSourceZipReceipts: request => invokePerformance('referenceCatalog:sourceZipReceipts', request),
      listReferenceSources: request => invokePerformance('referenceCatalog:sources', request),
      getReferenceSource: request => invokePerformance('referenceCatalog:source', request),
      previewCatalogRevision: request => invokePerformance('referenceCatalog:previewRevision', request),
      publishCatalogRevision: request => outbox.submit('referenceCatalog.publishRevision', request),
      getCatalogRevision: request => invokePerformance('referenceCatalog:revision', request),
      setCatalogMatch: request => outbox.submit('referenceCatalog.setMatch', request),
      getCatalogSnapshot: request => invokePerformance('referenceCatalog:snapshot', request),
      getCatalogHistory: request => invokePerformance('referenceCatalog:history', request),
    },
    {
      chooseSpreadsheetWorkbook: request => outbox.submit('spreadsheetImports.chooseWorkbook', request),
      listSpreadsheetSources: request => invokePerformance('spreadsheetImports:sources', request),
      getSpreadsheetSource: request => invokePerformance('spreadsheetImports:source', request),
      getSpreadsheetSourceRows: request => invokePerformance('spreadsheetImports:sourceRows', request),
      previewSpreadsheetImport: request => invokePerformance('spreadsheetImports:preview', request),
      applySpreadsheetImport: request => outbox.submit('spreadsheetImports.apply', request),
      getSpreadsheetImportRevision: request => invokePerformance('spreadsheetImports:revision', request),
      listSpreadsheetImportHistory: request => invokePerformance('spreadsheetImports:history', request),
      previewSpreadsheetAdjustment: request => invokePerformance('spreadsheetImports:adjustmentPreview', request),
      adjustSpreadsheetInventory: request => outbox.submit('spreadsheetImports.adjust', request),
      listSpreadsheetAdjustments: request => invokePerformance('spreadsheetImports:adjustments', request),
    },
    {
      listWantEntries: request => invokePerformance('collectionProgress:wants', request),
      saveWantEntry: request => outbox.submit('collectionProgress.saveWant', request),
      cancelWantEntry: request => outbox.submit('collectionProgress.cancelWant', request),
      getWantEntryHistory: request => invokePerformance('collectionProgress:wantHistory', request),
      getCollectionProgress: request => invokePerformance('collectionProgress:current', request),
      captureCollectionProgress: request => outbox.submit('collectionProgress.capture', request),
      listCollectionProgressSnapshots: request => invokePerformance('collectionProgress:snapshots', request),
      getCollectionProgressSnapshot: request => invokePerformance('collectionProgress:snapshot', request),
      getCollectionModelLengths: request => invokePerformance('collectionProgress:modelLengths', request),
    },
    {
      listRecordingPlans: draftId => invokePerformance('recordingPlans:list', { draftId }),
      getRecordingPlanVersion: id => invokePerformance('recordingPlans:version', { id }),
      previewRecordingPlan: request => invokePerformance('recordingPlans:preview', request),
      freezeRecordingPlan: request => outbox.submit('recordingPlans.freeze', request),
      preflightRecordingPlan: request => invokePerformance('recordingPlans:preflight', request),
      cancelRecordingPlanRead: id => invokePerformance('recordingPlans:cancelRead', { id }),
    },
    {
      getRecordingOutputStatus: () => invokePerformance('recordingOutput:status', {}),
      checkRecordingOutput: request => invokePerformance('recordingOutput:check', request),
      cancelRecordingOutputCheck: runId => invokePerformance('recordingOutput:cancel', { runId }),
    },
    createRecordingAttemptClient((channel, value) => invokePerformance(channel, value), () => initialBootstrapReady),
    createRecordingRecordClient((channel, value) => invokePerformance(channel, value), () => initialBootstrapReady),
    createRecordingReplicaClient((channel, value) => invokePerformance(channel, value), () => initialBootstrapReady),
    createRecordingPrintClient((channel, value) => invokePerformance(channel, value), () => initialBootstrapReady),
    theme => invokePerformance('app:set-appearance-theme', theme),
    {getVolume: () => invokePerformance('roon:volume:get'), setVolume: request => invokePerformance('roon:volume:set', request)},
    { getRoonDisplaySettings: () => invokePerformance('lyrics:display:get'), configureRoonDisplay: url => invokePerformance('lyrics:display:configure', url) },
    workspaceClient,
    candidateClient,
    preparationZipClient,
    createRecordingDeviceClient((channel, value) => invokePerformance(channel, value), () => initialBootstrapReady),
    interactions.api,
    createLibraryReadTerminalClient(invokePerformance, process.argv?.includes('--music-bridge-library-read-trace=1') ?? false),
    { getPlaybackStreamSnapshot: () => invokePerformance('playback:get-stream-snapshot') },
    {
      getCollectionReadonlySettings: async () => { const value: unknown = await invokePerformance('collection:readonly-settings'); if (!isCollectionReadonlySettings(value)) throw new Error('收藏查询设置回执无效。'); return value },
      setCollectionReadonlyEnabled: async enabled => { if (typeof enabled !== 'boolean') throw new Error('收藏查询开关无效。'); const value: unknown = await invokePerformance('collection:set-readonly-enabled', enabled); if (!isCollectionReadonlySettings(value)) throw new Error('收藏查询设置回执无效。'); return value },
      refreshCollection: async () => { const value: unknown = await invokePerformance('collection:refresh'); if (!isCollectionRefreshResult(value)) throw new Error('收藏刷新回执无效。'); return value },
    },
    createLocalLibraryClient(invokeScoped,getDatasetId,{chooseRoot:commandId=>outbox.submit('localLibrary.chooseRoot',{commandId}),confirm:request=>outbox.submit('localRelocation.confirm',request),relink:request=>outbox.submit('localRelocation.relinkRoot',request),override:request=>outbox.submit('localCatalog.overrideMetadata',request)}),
    createMBQueueClient(invokeScoped),
    createLocalArtworkClient(invokeScoped,getDatasetId,{apply:request=>outbox.submit('localArtwork.apply',request),create:request=>outbox.submit('localArtwork.createEdition',request)}),
    createLocalOrganizerClient(invokeScoped,getDatasetId,{confirm:request=>outbox.submit('localOrganizer.confirm',request),undo:request=>outbox.submit('localOrganizer.undo',request)}),
    { invoke: invokeScoped, scope: getDatasetId, confirm: request => outbox.submit('localLegacyLinks.confirm', request), revoke: request => outbox.submit('localLegacyLinks.revoke', request), undo: request => outbox.submit('localLegacyLinks.undo', request) },
    { invoke: invokeScoped, scope: getDatasetId },
    { invoke: invokeScoped, scope: getDatasetId },
    localAlbumClient,
    localWorkbenchClient,
    localWorkbenchClient,
    {
      getLoginItemSettings: () => invokePerformance('app:get-login-item'),
      setLoginItemSettings: (openAtLogin: boolean) => invokePerformance('app:set-login-item', openAtLogin),
    },
    (request) => invokePerformance('playback:set-mode', request),
    (request) => invokePerformance('desktop:personal-content', request),
    {
      listHearts: (request) => invokePerformance('mousaDaily35:hearts-list', request ?? {}),
      toggleHeart: (request) => invokePerformance('mousaDaily35:hearts-toggle', request),
      syncHearts: (request) => invokePerformance('mousaDaily35:hearts-sync', request ?? {}),
      getIssue: (request) => invokePerformance('mousaDaily35:get-issue', request ?? {}),
      submitFeedback: (request) => invokePerformance('mousaDaily35:submit-feedback', request),
      getProfileSummary: () => invokePerformance('mousaDaily35:profile-summary', {}),
      getLocalChannel: (request) => invokePerformance('mousaDaily35:local-channel', request),
      getLocalChannelPreviews: (request) => invokePerformance('mousaDaily35:local-channel-previews', request ?? {}),
      getLocalArtworkBatch: (request) => invokePerformance('mousaDaily35:local-artwork-batch', request),
      getRecentLocalAlbums: (request) => invokePerformance('mousaDaily35:recent-local-albums', request ?? {}),
      heartbeatStart: (request) => invokePerformance('mousaDaily35:heartbeat-start', request ?? {}),
      heartbeatNext: (request) => invokePerformance('mousaDaily35:heartbeat-next', request),
      heartbeatFeedback: (request) => invokePerformance('mousaDaily35:heartbeat-feedback', request),
    },
    {
      getMonograph: (request) => invokePerformance('cassetteCatalog:book-monograph', request),
      getBuiltinCatalog: () => invokePerformance('cassetteCatalog:builtin-catalog'),
    },
    {
      getHealth: (request) => invokePerformance('libraryGovernance:get-health', request ?? {}),
      manualAction: request => invokePerformance('libraryGovernance:manual-action', request),
      listIssues: (request) => invokePerformance('libraryGovernance:list-issues', request),
      previewFix: (request) => invokePerformance('libraryGovernance:preview-fix', request),
      applyFix: (request) => invokePerformance('libraryGovernance:apply-fix', request),
      undoBatch: (request) => invokePerformance('libraryGovernance:undo-batch', request),
      listBatches: (request) => invokePerformance('libraryGovernance:list-batches', request ?? {}),
      startDurationScan: () => invokePerformance('libraryGovernance:start-duration-scan', {}),
      stopDurationScan: () => invokePerformance('libraryGovernance:stop-duration-scan', {}),
      getDurationScanStatus: () => invokePerformance('libraryGovernance:duration-scan-status', {}),
      listArtistAliases: () => invokePerformance('libraryGovernance:list-artist-aliases', {}),
      upsertArtistAlias: (request) => invokePerformance('libraryGovernance:upsert-artist-alias', request),
      deleteArtistAlias: (request) => invokePerformance('libraryGovernance:delete-artist-alias', request),
      searchAlbumCovers: (request) => invokePerformance('libraryGovernance:search-album-covers', request),
      applyAlbumCover: (request) => invokePerformance('libraryGovernance:apply-album-cover', request),
      setTrackRole: (request) => invokePerformance('libraryGovernance:set-track-role', request),
      previewCueSplit: (request) => invokePerformance('libraryGovernance:preview-cue-split', request),
      splitWholeDisc: (request) => invokePerformance('libraryGovernance:split-whole-disc', request),
      startCueSplitBatch: (request) => invokePerformance('libraryGovernance:start-cue-split-batch', request ?? {}),
      stopCueSplitBatch: () => invokePerformance('libraryGovernance:stop-cue-split-batch', {}),
      getCueSplitBatchStatus: () => invokePerformance('libraryGovernance:cue-split-batch-status', {}),
      searchOnlineAlbums: (request) => invokePerformance('libraryGovernance:search-online-albums', request),
      buildVirtualCue: (request) => invokePerformance('libraryGovernance:build-virtual-cue', request),
      applyVirtualCueSplit: (request) => invokePerformance('libraryGovernance:apply-virtual-cue-split', request),
      previewFolderAlign: (request) => invokePerformance('libraryGovernance:preview-folder-align', request),
      applyFolderAlign: (request) => invokePerformance('libraryGovernance:apply-folder-align', request),
      listLocalCoverCandidates: (request) => invokePerformance('libraryGovernance:list-local-cover-candidates', request),
      applyLocalAlbumCover: (request) => invokePerformance('libraryGovernance:apply-local-album-cover', request),
      startArtworkBatch: (request) => invokePerformance('libraryGovernance:start-artwork-batch', request ?? {}),
      stopArtworkBatch: () => invokePerformance('libraryGovernance:stop-artwork-batch', {}),
      getArtworkBatchStatus: () => invokePerformance('libraryGovernance:artwork-batch-status', {}),
      updateTrackMetadata: (request) => invokePerformance('libraryGovernance:update-track-metadata', request),
      revealInFinder: (request) => invokePerformance('libraryGovernance:reveal-in-finder', request),
      buildSilenceOnlyVirtualCue: (request) => invokePerformance('libraryGovernance:build-silence-only-virtual-cue', request),
      listMultiEditionGroups: (request) => invokePerformance('libraryGovernance:list-multi-edition-groups', request ?? {}),
      setPrimaryEdition: (request) => invokePerformance('libraryGovernance:set-primary-edition', request),
      searchTrackLyrics: (request) => invokePerformance('libraryGovernance:search-track-lyrics', request),
      applyTrackLyrics: (request) => invokePerformance('libraryGovernance:apply-track-lyrics', request),
      startLyricsBatch: (request) => invokePerformance('libraryGovernance:start-lyrics-batch', request ?? {}),
      stopLyricsBatch: () => invokePerformance('libraryGovernance:stop-lyrics-batch', {}),
      getLyricsBatchStatus: () => invokePerformance('libraryGovernance:lyrics-batch-status', {}),
      exportSnapshot: (request) => invokePerformance('libraryGovernance:export-snapshot', request ?? {}),
      importSnapshot: (request) => invokePerformance('libraryGovernance:import-snapshot', request ?? {}),
      getGenreFacets: (request) => invokePerformance('libraryGovernance:get-genre-facets', request ?? {}),
      listTracksByFacet: (request) => invokePerformance('libraryGovernance:list-tracks-by-facet', request ?? {}),
      batchSetGenreLanguage: (request) => invokePerformance('libraryGovernance:batch-set-genre-language', request),
      startOnlineGenreEnrich: (request) => invokePerformance('libraryGovernance:start-online-genre-enrich', request ?? {}),
      stopOnlineGenreEnrich: () => invokePerformance('libraryGovernance:stop-online-genre-enrich', {}),
      getOnlineGenreEnrichStatus: () => invokePerformance('libraryGovernance:online-genre-enrich-status', {}),
      scanSacdMasters: () => invokePerformance('libraryGovernance:scan-sacd-masters', {}),
      listSacdMasters: (request) => invokePerformance('libraryGovernance:list-sacd-masters', request ?? {}),
      setSacdExtractPath: (request) => invokePerformance('libraryGovernance:set-sacd-extract-path', request),
      pickSacdExtractBinary: () => invokePerformance('libraryGovernance:pick-sacd-extract-binary', {}),
      startSacdExtract: (request) => invokePerformance('libraryGovernance:start-sacd-extract', request ?? {}),
      stopSacdExtract: () => invokePerformance('libraryGovernance:stop-sacd-extract', {}),
      getSacdExtractStatus: () => invokePerformance('libraryGovernance:sacd-extract-status', {}),
      getRecognitionConfig: () => invokePerformance('libraryGovernance:recognition-config-get', {}),
      setRecognitionConfig: (request) => invokePerformance('libraryGovernance:recognition-config-set', request ?? {}),
      listReleaseRecognitions: (request) => invokePerformance('libraryGovernance:list-release-recognitions', request ?? {}),
      startReleaseRecognition: (request) => invokePerformance('libraryGovernance:start-release-recognition', request ?? {}),
      stopReleaseRecognition: () => invokePerformance('libraryGovernance:stop-release-recognition', {}),
      getReleaseRecognitionStatus: () => invokePerformance('libraryGovernance:release-recognition-status', {}),
      resolveReleaseConflict: (request) => invokePerformance('libraryGovernance:resolve-release-conflict', request),
    },
    () => invokePerformance('playback:recover-local-unconfirmed'),
  ),
)

// 可信 Main 明确交付版本化的移动设置能力，旧 musicBridge 公共 API 保持原闭集。
if (process.argv?.includes('--music-bridge-mobile-settings=v1')) {
  contextBridge.exposeInMainWorld('musicBridgeMobile', Object.freeze(createMobileConnectionClient((channel, ...args) => invokePerformance(channel, ...args))))
  contextBridge.exposeInMainWorld('mousaOne', Object.freeze(createMousaOneClient((channel, ...args) => invokePerformance(channel, ...args))))
}
// 可信 Main 明确交付版本化的原生音频引擎与 64-bit DSP / 声学测量 / 后台引擎与智能歌单能力，旧 musicBridge 公共 API 保持原闭集。
if (process.argv?.includes('--music-bridge-audio-engine=v1')) {
  contextBridge.exposeInMainWorld('musicBridgeAudio', Object.freeze(createAudioEngineClient((channel, ...args) => invokePerformance(channel, ...args))))
  contextBridge.exposeInMainWorld('musicBridgeAcoustics', Object.freeze(createAcousticsClient((channel, ...args) => invokePerformance(channel, ...args))))
  contextBridge.exposeInMainWorld('musicBridgeEngines', Object.freeze(createEnginesClient((channel, ...args) => invokePerformance(channel, ...args))))
  const subscribeCoreEvent = (listener: (event: { event?: string; payload?: { state?: unknown } }) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: { event?: string; payload?: { state?: unknown } }) => {
      listener(payload)
    }
    ipcRenderer.on('core:event', wrapped)
    return () => { ipcRenderer.removeListener('core:event', wrapped) }
  }
  contextBridge.exposeInMainWorld('musicBridgeKaraoke', Object.freeze(createKaraokeClient((channel, ...args) => invokePerformance(channel, ...args), subscribeCoreEvent)))
  contextBridge.exposeInMainWorld('musicBridgeMusicAnalysis', Object.freeze(createMusicAnalysisClient((channel, ...args) => invokePerformance(channel, ...args), subscribeCoreEvent)))
}

/** 布局变化只通知Main重新读取真实占位；不向Renderer暴露网页对象或坐标许可。 */
function observeLocalWorkbenchWebLayout():void {
  let frame:number|undefined,observed:Element|null=null
  const schedule=()=>{if(frame===undefined)frame=requestAnimationFrame(()=>{frame=undefined;ipcRenderer.send('localWorkbench:web-layout')})}
  const scheduleIfObserved=()=>{if(observed!==null)schedule()}
  const resize=new ResizeObserver(scheduleIfObserved)
  const refresh=()=>{
    const next=document.querySelector('[data-musicbridge-artwork-web-host]')
    const changed=next!==observed
    if(changed){resize.disconnect();observed=next;if(next)resize.observe(next)}
    if(changed||observed!==null)schedule()
  }
  const onMutation=(mutations: MutationRecord[])=>{
    if(observed!==null||mutations.some(m=>m.type==='attributes'||m.addedNodes.length>0)) refresh()
  }
  new MutationObserver(onMutation).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['data-musicbridge-artwork-web-identity','data-musicbridge-artwork-web-host']})
  document.addEventListener('scroll',scheduleIfObserved,true);document.addEventListener('visibilitychange',scheduleIfObserved);window.addEventListener('resize',scheduleIfObserved)
  refresh();schedule()
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',observeLocalWorkbenchWebLayout,{once:true});else observeLocalWorkbenchWebLayout()

const nativeDirectoryListeners=new Set<(event:TrustedDirectoryDropEvent)=>boolean|void>()
if (process.argv?.includes('--music-bridge-family=v1')) {
  contextBridge.exposeInMainWorld('mousaFamily',Object.freeze({
    manage:(request:unknown)=>request && typeof request==='object' && (request as {action?:unknown}).action==='read'
      ? initialBootstrap.then(()=>invokeObserved('family:manage',{action:'read'}))
      : invokePerformance('family:manage',request),
  }))
}
if (process.argv?.includes('--music-bridge-cold-start-splash=1')) {
  contextBridge.exposeInMainWorld('mousaStartupSplash', Object.freeze({ enabled: true }))
}
contextBridge.exposeInMainWorld('musicBridgeNative',Object.freeze({
  subscribeDirectoryDrop(listener:(event:TrustedDirectoryDropEvent)=>boolean|void):()=>void {
    if(typeof listener!=='function')throw new Error('原生目录订阅无效。')
    nativeDirectoryListeners.add(listener)
    return ()=>{nativeDirectoryListeners.delete(listener)}
  },
}))
const nativeDirectoryDrop=installTrustedDirectoryDrop({document,scope:getDatasetId,getPathForFile:file=>webUtils.getPathForFile(file),invoke:invokeScoped,deliver:event=>{
  // 同一窗口只交一个当前工作区；start必须同步锁住原界面意图。
  if(nativeDirectoryListeners.size!==1)return false
  const listener=[...nativeDirectoryListeners][0]!
  return listener(event)===true
}})
window.addEventListener('unload',()=>{nativeDirectoryDrop.dispose();nativeDirectoryListeners.clear()},{once:true})
