import * as performanceContracts from '@music-bridge/contracts'
import * as performanceTransport from '../src/shared/performance-transport.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

import type {
  Page,
  PlaylistDetail,
  PlaylistSummary,
  LyricsSnapshot,
  PlaybackSnapshot,
  PublicAuthState,
  PublicAccountState,
  PublicBridgeState,
  DailyRecommendationsSnapshot,
  TrackSummary,
} from '@music-bridge/contracts'
import { createPreloadApi, PUBLIC_API_KEYS } from '../src/preload/api.js'
import { createLibraryReadTerminalClient } from '../src/preload/library-read-terminal.js'
import {createMBQueueClient} from '../src/preload/mb-queue-client.js'
import { createLocalLibraryClient } from '../src/preload/local-library-client.js'
import { createLocalAlbumClient } from '../src/preload/local-album-client.js'
import { createArtistCatalogClient } from '../src/preload/artist-catalog-client.js'
import { createLocalWorkbenchClient, installTrustedDirectoryDrop } from '../src/preload/local-workbench-client.js'
import { createLocalArtworkClient } from '../src/preload/local-artwork-client.js'
import { createLocalOrganizerClient } from '../src/preload/local-organizer-client.js'
import { summarizePreloadRoonImage } from '../src/preload/image-diagnostic.js'
import { createRecordingAttemptClient } from '../src/preload/recording-attempt-client.js'
import { createRecordingDeviceClient } from '../src/preload/recording-device-client.js'
import { createRecordingWorkspaceClient } from '../src/preload/recording-workspace-client.js'
import { createRecordingCandidateClient } from '../src/preload/recording-candidate-client.js'
import { createPreparationZipClient } from '../src/preload/preparation-zip-client.js'
import { createCommandOutboxClient, createCommandOutboxDatasetScope } from '../src/preload/command-outbox-client.js'
import { unwrapRoonImageIpc } from '../src/roon-image-ipc.js'

test('实际Preload入口将输出、Attempt与档案有限API直接送到IPC，不经过outbox或打开设备', async t => {
  const source = await readFile(path.resolve('src/preload/index.ts'), 'utf8')
  const calls: Array<[string, unknown]> = [], runId = '73000000-0000-4000-8000-000000000001'
  const contextPlayCalls: unknown[][] = []
  let exposed: ReturnType<typeof createPreloadApi> | undefined
  let catalog: ReturnType<typeof createArtistCatalogClient> | undefined
  let native: { subscribeDirectoryDrop(listener: () => boolean): () => void } | undefined
  const exposedNames: string[] = [], layoutSends: string[] = [], frames = new Map<number, () => void>()
  const documentListeners = new Map<string, (event?: unknown) => void>(), windowListeners = new Map<string, () => void>()
  let nextFrame = 0, layoutObservations = 0
  class Element { closest() { return null } }
  class NativeFile {}
  class DragEvent {}
  // 只提供正式Preload装配所需的DOM与事件；不造可信drop，也不接触本机文件。
  const window = { Element, File: NativeFile, DragEvent,
    addEventListener(name: string, listener: () => void) { windowListeners.set(name, listener) },
  }
  const document = { readyState: 'complete', documentElement: new Element(), defaultView: window,
    querySelector(selector: string) { assert.equal(selector, '[data-musicbridge-artwork-web-host]'); return null },
    contains() { return false },
    addEventListener(name: string, listener: (event?: unknown) => void) { documentListeners.set(name, listener) },
    removeEventListener(name: string, listener: (event?: unknown) => void) { assert.equal(documentListeners.get(name), listener); documentListeners.delete(name) },
  }
  class ResizeObserver { constructor(_callback: () => void) {} observe() {} disconnect() {} }
  class MutationObserver { constructor(_callback: () => void) {} observe(target: unknown) { assert.equal(target, document.documentElement); layoutObservations++ } }
  t.after(() => { windowListeners.get('unload')?.(); assert.equal(documentListeners.has('drop'), false); assert.equal(documentListeners.has('dragover'), false) })
  const recordModule = await import('../src/preload/recording-record-client.js').catch(() => ({}))
  const replicaModule = await import('../src/preload/recording-replica-client.js').catch(() => ({}))
  const printModule = await import('../src/preload/recording-print-client.js')
  const mobileModule = await import('../src/preload/mobile-connection-client.js')
  const mousaOneModule = await import('../src/preload/mousa-one-client.js')
  const audioModule = await import('../src/preload/audio-engine-client.js')
  const acousticsModule = await import('../src/preload/acoustics-client.js')
  const karaokeModule = await import('../src/preload/karaoke-client.js')
  const enginesModule = await import('../src/preload/engines-client.js')
  const modules: Record<string, unknown> = {
    '@music-bridge/contracts': performanceContracts,
    '../shared/performance-transport.js': performanceTransport,
    './library-read-terminal.js': { createLibraryReadTerminalClient },
    './local-library-client.js': { createLocalLibraryClient },
    './local-album-client.js': { createLocalAlbumClient },
    './artist-catalog-client.js': { createArtistCatalogClient },
    './local-workbench-client.js': { createLocalWorkbenchClient, installTrustedDirectoryDrop },
    './local-artwork-client.js': { createLocalArtworkClient },
    './local-organizer-client.js': { createLocalOrganizerClient },
    './mb-queue-client.js': {createMBQueueClient},
    './recording-print-client.js': printModule,
    './mobile-connection-client.js': mobileModule,
    './mousa-one-client.js': mousaOneModule,
    './audio-engine-client.js': audioModule,
    './acoustics-client.js': acousticsModule,
    './karaoke-client.js': karaokeModule,
    './engines-client.js': enginesModule,
    './recording-replica-client.js': replicaModule,
    './recording-record-client.js': recordModule,
    electron: { contextBridge: { exposeInMainWorld: (name: string, api: unknown) => {
      assert.ok(name === 'musicBridgeCatalog' || name === 'musicBridge' || name === 'musicBridgeNative', `非预期公开入口 ${name}`); assert.equal(exposedNames.includes(name), false); exposedNames.push(name)
      if (name === 'musicBridge') exposed = api as ReturnType<typeof createPreloadApi>
      else if (name === 'musicBridgeCatalog') catalog = api as typeof catalog
      else native = api as typeof native
    } }, webUtils: { getPathForFile() { throw new Error('本例不得读取原生文件路径') } }, ipcRenderer: {
      send(channel: string) { assert.equal(channel, 'localWorkbench:web-layout'); layoutSends.push(channel) },
      invoke: async (channel: string, payload: unknown, ...args: unknown[]) => { calls.push([channel, structuredClone(payload)]); if (channel === 'roon:library:play') contextPlayCalls.push([payload, ...args]); return channel === 'collection:readonly-settings' || channel === 'collection:set-readonly-enabled' ? { schemaVersion: 1, enabled: payload === true, mode: 'node', state: 'off' } : channel === 'collection:refresh' ? { schemaVersion: 1, refreshed: false, settings: { schemaVersion: 1, enabled: false, mode: 'node', state: 'off' } } : channel === 'commandOutbox:context' ? { datasetId: runId } : { reply: channel } },
    } },
    './recording-attempt-client.js': { createRecordingAttemptClient }, './recording-device-client.js': { createRecordingDeviceClient }, './recording-workspace-client.js': { createRecordingWorkspaceClient }, './recording-candidate-client.js': { createRecordingCandidateClient }, './preparation-zip-client.js': { createPreparationZipClient }, './api.js': { createPreloadApi }, './command-outbox-client.js': { createCommandOutboxClient, createCommandOutboxDatasetScope },
    './image-diagnostic.js': { summarizePreloadRoonImage }, '../roon-image-ipc.js': { unwrapRoonImageIpc },
  }
  runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports: {}, process: { contextIsolated: true, env: {} }, document, window, ResizeObserver, MutationObserver,
    requestAnimationFrame(callback: () => void) { frames.set(++nextFrame, callback); return nextFrame },
    require: (name: string) => { assert.ok(Object.hasOwn(modules, name), `非预期依赖 ${name}`); return modules[name] },
  })
  assert.ok(exposed)
  assert.deepEqual(exposedNames, ['musicBridgeCatalog', 'musicBridge', 'musicBridgeNative']);
  assert.ok(catalog); assert.equal(Object.isFrozen(catalog), true)
  assert.deepEqual(Object.keys(catalog), ['listArtists', 'getArtist', 'listArtistAlbums', 'listArtistTracks', 'search', 'suggest', 'artistMatches', 'bindArtist', 'playLocalSelection'])
  assert.ok(Object.values(catalog).every(value => typeof value === 'function'));  assert.ok(native); assert.equal(Object.isFrozen(native), true)
  assert.deepEqual(Object.keys(native), ['subscribeDirectoryDrop'])
  const unsubscribeNative = native.subscribeDirectoryDrop(() => false); assert.equal(typeof unsubscribeNative, 'function'); unsubscribeNative()
  assert.equal(layoutObservations, 1); assert.ok(documentListeners.has('drop')); assert.ok(documentListeners.has('dragover')); assert.ok(windowListeners.has('unload'))
  assert.equal(frames.size, 1); windowListeners.get('resize')?.(); documentListeners.get('scroll')?.(); assert.equal(frames.size, 1, '原布局观察合并到同一受控帧')
  for (const [id, callback] of frames) { frames.delete(id); callback() }
  assert.deepEqual(layoutSends, ['localWorkbench:web-layout'])
  assert.equal(calls.filter(([channel]) => channel === 'commandOutbox:context').length, 6, '共享读写范围一次，Attempt、档案、Replica、打印、设备五个独立客户端各采集一次工作库身份')
  const streamApi = exposed as unknown as { getPlaybackStreamSnapshot: () => Promise<unknown> }
  assert.equal(typeof streamApi.getPlaybackStreamSnapshot, 'function')
  calls.length = 0
  assert.deepEqual(await streamApi.getPlaybackStreamSnapshot(), { reply: 'playback:get-stream-snapshot' })
  assert.deepEqual(calls, [['playback:get-stream-snapshot', undefined]])
  const libraryRead = { id: 'renderer-read', command: 'library.search' as const, payload: { query: '合成查询', page: { offset: 0, limit: 24 } }, deadlineAtMs: Date.now() + 1000 }
  assert.equal(typeof exposed.readLibrary, 'function'); assert.equal(typeof exposed.cancelLibraryRead, 'function')
  assert.deepEqual(await exposed.readLibrary!(libraryRead), { reply: 'library:read' })
  assert.equal(await exposed.cancelLibraryRead!(libraryRead.id), undefined)
  assert.deepEqual(calls.slice(-2), [['library:read', libraryRead], ['library:cancel-read', libraryRead.id]])
  await exposed.playRoonTrack(`musicbridge-v2-entity-${runId}`, 'zone', undefined, runId)
  await exposed.playRoonTrack(`musicbridge-v2-entity-${runId}`, 'zone', [`musicbridge-v2-entity-${runId}`])
  assert.deepEqual(contextPlayCalls, [[`musicbridge-v2-entity-${runId}`, 'zone', undefined, runId], [`musicbridge-v2-entity-${runId}`, 'zone', [`musicbridge-v2-entity-${runId}`]]])

  for (const name of ['getMasterArtwork', 'pickMasterArtwork', 'saveMasterArtwork', 'listRecordingPrints', 'requestRecordingPrint', 'retryRecordingPrint', 'getRecordingPrint', 'exportRecordingPrint']) assert.equal(typeof (exposed as unknown as Record<string, unknown>)[name], 'function', name)
  for (const name of ['getRecordingOutputStatus', 'checkRecordingOutput', 'cancelRecordingOutputCheck']) assert.equal(typeof (exposed as unknown as Record<string, unknown>)[name], 'function', name)
  calls.length = 0
  const request = { runId, planVersionId: '73000000-0000-4000-8000-000000000002', side: 'Program' as const }
  assert.deepEqual(await exposed.getRecordingOutputStatus(), { reply: 'recordingOutput:status' })
  assert.deepEqual(await exposed.checkRecordingOutput(request), { reply: 'recordingOutput:check' })
  assert.deepEqual(await exposed.cancelRecordingOutputCheck(runId), { reply: 'recordingOutput:cancel' })
  assert.deepEqual(calls, [['recordingOutput:status', {}], ['recordingOutput:check', request], ['recordingOutput:cancel', { runId }]])
  const attemptApi = exposed as unknown as Record<string, (request: unknown) => Promise<unknown>>
  const attemptCalls: Array<[string, string, unknown, unknown]> = [
    ['listRecordingAttempts', 'list', { page: { offset: 0, limit: 25 } }, { page: { offset: 0, limit: 25 } }],
    ['getRecordingAttempt', 'get', runId, { attemptId: runId }],
    ['beginRecordingAttempt', 'begin', { commandId: runId, planVersionId: runId, planContentHash: 'a'.repeat(64), userConfirmed: true }, undefined],
    ['confirmRecordingAttempt', 'confirm', { commandId: runId, attemptId: runId, expectedRevision: 1, kind: 'flip', userConfirmed: true }, undefined],
    ['beginRecordingAttemptSide', 'beginSide', { commandId: runId, attemptId: runId, expectedRevision: 2, side: 'B', userConfirmed: true }, undefined],
    ['stopRecordingAttempt', 'stop', { commandId: runId, attemptId: runId }, undefined],
  ]
  calls.length = 0
  for (const [name, channel, payload] of attemptCalls) {
    assert.equal(typeof attemptApi[name], 'function', `缺少Attempt Preload入口${name}`)
    assert.deepEqual(await attemptApi[name]!(payload), { reply: `recordingAttempts:${channel}` })
  }
  assert.deepEqual(calls, attemptCalls.map(([, channel, payload, wire]) => [`recordingAttempts:${channel}`, { datasetId: runId, payload: wire ?? payload }]))
  const preview = { physicalId: 'MB-C-00427', expectedPhysicalRevision: 1, expectedContentRevision: 0, expectedAttempt: null, intent: { action: 'mark-content-unknown' } }
  const recordCalls: Array<[string, string, unknown, unknown?]> = [
    ['listRecordingRecords', 'list', { page: { offset: 0, limit: 25 } }],
    ['getRecordingRecord', 'get', runId, { id: runId }],
    ['getRecordingRecordVisual', 'visual', { recordingId: runId, attachmentId: runId }],
    ['getPhysicalRecordingHistory', 'history', { physicalId: preview.physicalId, page: { offset: 0, limit: 25 } }],
    ['previewPhysicalRecordingDisposition', 'previewDisposition', preview],
    ['applyPhysicalRecordingDisposition', 'applyDisposition', { ...preview, commandId: runId, proposalFingerprint: 'a'.repeat(64), userConfirmed: true }],
  ]
  calls.length = 0
  for (const [name, channel, payload] of recordCalls) {
    assert.equal(typeof attemptApi[name], 'function', `缺少档案Preload入口${name}`)
    assert.deepEqual(await attemptApi[name]!(payload), { reply: `recordingRecords:${channel}` })
  }
  assert.deepEqual(calls, recordCalls.map(([, channel, payload, wire]) => [`recordingRecords:${channel}`, { datasetId: runId, payload: wire ?? payload }]))
  const replicaCalls: Array<[string, string, unknown, unknown?]> = [
    ['getRecordingReplicaStatus', 'status', undefined, {}],
    ['inspectRecordingReplica', 'inspect', { readId: runId, recordingId: runId }],
    ['cancelRecordingReplicaRead', 'cancelRead', runId, { readId: runId }],
    ['startRecordingReplica', 'start', { runId, recordingId: runId, target: 'actual-execution', side: 'A', expectedFingerprint: 'a'.repeat(64), userConfirmed: true }],
    ['getRecordingReplicaRun', 'get', runId, { runId }],
    ['stopRecordingReplica', 'stop', runId, { runId }],
  ]
  calls.length = 0
  for (const [name, channel, payload] of replicaCalls) {
    assert.equal(typeof attemptApi[name], 'function', `缺少Replica Preload入口${name}`)
    assert.deepEqual(await attemptApi[name]!(payload), { reply: `recordingReplica:${channel}` })
  }
  assert.deepEqual(calls, replicaCalls.map(([, channel, payload, wire]) => [`recordingReplica:${channel}`, { datasetId: runId, payload: wire ?? payload }]))
  calls.length = 0
  assert.deepEqual(await exposed.listRecordingDeviceCandidates(), { reply: 'recordingDevice:candidates' })
  assert.deepEqual(await exposed.selectRecordingDevice({ endpointId: 'endpoint-a' }), { reply: 'recordingDevice:select' })
  assert.deepEqual(calls, [
    ['recordingDevice:candidates', { datasetId: runId, payload: {} }],
    ['recordingDevice:select', { datasetId: runId, payload: { endpointId: 'endpoint-a' } }],
  ])
  calls.length = 0
  await exposed.getVolume()
  assert.deepEqual(calls.pop(), ['roon:volume:get', undefined])
  const volumeRequest = {zoneId:'zone',outputId:'output',how:'absolute' as const,value:30}
  await exposed.setVolume(volumeRequest)
  assert.deepEqual(calls.pop(), ['roon:volume:set', volumeRequest])
  await exposed.setAppearanceTheme('dark')
  assert.deepEqual(calls.pop(), ['app:set-appearance-theme', 'dark'])
  assert.deepEqual(await exposed.startRemoteCore('roonstation@macmini'), { reply: 'remote-core:start' })
  assert.deepEqual(calls, [['remote-core:start', 'roonstation@macmini']])
  calls.length = 0
  assert.equal((await exposed.getCollectionReadonlySettings()).enabled, false)
  assert.equal((await exposed.setCollectionReadonlyEnabled(true)).enabled, true)
  assert.equal((await exposed.refreshCollection()).refreshed, false)
  await assert.rejects(exposed.setCollectionReadonlyEnabled('true' as unknown as boolean))
  assert.deepEqual(calls, [['collection:readonly-settings', undefined], ['collection:set-readonly-enabled', true], ['collection:refresh', undefined]])
})

test('Preload 图片诊断保持 sandbox 本地实现，不引入 contracts 运行期依赖', async () => {
  const source = await readFile(path.resolve('src/preload/index.ts'), 'utf8')
  assert.match(source, /import type \{[\s\S]*?\} from '@music-bridge\/contracts'/u)
  assert.doesNotMatch(source, /summarizeRoonImageBinary/u)
  assert.deepEqual(summarizePreloadRoonImage({
    contentType: 'image/jpeg',
    body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]),
  }), {
    layer: 'preload',
    contentType: 'image/jpeg',
    byteLength: 8,
    magic8: 'ffd8ffe000104a46',
    bodyType: 'Uint8Array',
    isBuffer: false,
    isUint8Array: true,
    isArrayBuffer: false,
    valid: true,
  })
})

test('Preload exposes only sanitized business methods', async () => {
  const appInfo = {
    version: '0.1.0-beta.2',
    buildMode: 'development' as const,
    platform: 'darwin',
  }
  const state: PublicBridgeState = {
    runtime: 'ready',
    roon: 'paired',
    provider: 'missing',
    activeStreamCount: 0,
    activePlaybackPresent: false,
  }
  const authState: PublicAuthState = { status: 'idle' }
  const accountState: PublicAccountState = {
    status: 'ready',
    profile: { displayName: 'Synthetic Account', avatarUrl: 'https://p1.music.126.net/avatar.jpg' },
  }
  const dailyRecommendations: DailyRecommendationsSnapshot = {
    dayKey: '2026-08-22',
    tracks: [],
  }
  const page: Page<TrackSummary> = {
    items: [],
    offset: 0,
    limit: 20,
    total: 0,
    hasMore: false,
  }
  const playlists: readonly PlaylistSummary[] = []
  const playlist: PlaylistDetail = {
    id: '301',
    name: 'Synthetic Playlist',
    trackCount: 0,
    tracks: page,
  }
  const playbackState: PlaybackSnapshot = {
    state: 'idle',
    queue: { items: [], index: -1, hasNext: false, hasPrevious: false },
    positionMs: 0,
    canNext: false,
    canPrevious: false,
    canStop: false,
    canPause: false,
    canResume: false,
  }
  const lyrics: LyricsSnapshot = {
    status: 'unavailable',
    lines: [],
    activeLineIndex: -1,
    timingSource: 'static',
  }
  const api = createPreloadApi(
    async () => appInfo,
    async () => state,
    async () => state,
    async () => ({ pong: true as const }),
    async () => ({ exported: true }),
    async () => authState,
    async () => authState,
    async () => authState,
    async () => authState,
    async () => authState,
    async () => accountState,
    async () => accountState,
    async () => page,
    async () => page,
    async () => playlists,
    async () => playlist,
    async () => dailyRecommendations,
    async () => ({ zones: [] }),
    async () => state,
    async () => lyrics,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    async () => playbackState,
    () => () => undefined,
    () => () => undefined,
  )

  for (const name of ['listRecordingAttempts', 'getRecordingAttempt', 'beginRecordingAttempt', 'confirmRecordingAttempt', 'beginRecordingAttemptSide', 'stopRecordingAttempt', 'getRecordingOutputStatus', 'checkRecordingOutput', 'cancelRecordingOutputCheck', 'listRecordingPlans', 'getRecordingPlanVersion', 'previewRecordingPlan', 'freezeRecordingPlan', 'preflightRecordingPlan', 'cancelRecordingPlanRead']) {
    assert.equal(typeof (api as unknown as Record<string, unknown>)[name], 'function', `缺少受限业务API ${name}`)
  }
  assert.deepEqual(PUBLIC_API_KEYS, [
    'queryLocalAlbums',
    'queryLocalAlbumsVersioned',
    'getLocalAlbumTracks',
    'getLocalAlbumArtwork',
    'requestLocalWorkbenchRead',
    'cancelLocalWorkbenchRead',
    'localWorkbenchCapabilities',
    'readLocalWorkbenchAlbums',
    'findLocalWorkbenchArtwork',
    'searchLocalWorkbenchArtwork',
    'chooseLocalWorkbenchArtwork',
    'importLocalWorkbenchArtwork',
    'previewLocalWorkbenchArtwork',
    'suggestLocalWorkbenchNames',
    'previewLocalWorkbenchNames',
    'chooseLocalWorkbenchCueTarget',
    'previewLocalWorkbenchCue',
    'applyLocalWorkbenchPlan',
    'readLocalWorkbenchReceipt',
    'cancelLocalWorkbenchPlan',
    'openLocalWorkbenchExisting',
    'localLibraryManagement',
    'localNameSettings',
    'localLibraryLyrics',
    'previewLocalOrganizer',
    'getLocalOrganizerPlan',
    'listLocalOrganizerHistory',
    'confirmLocalOrganizer',
    'undoLocalOrganizer',
    'cancelLocalOrganizer',
    'getLocalArtworkContext',
    'findLocalArtworkCandidates',
    'searchLocalArtworkCandidates',
    'chooseLocalArtworkFile',
    'importLocalArtworkBytes',
    'applyLocalArtworkSelection',
    'createLocalArtworkEdition',
    'cancelLocalArtworkLookup',
    'listLocalLibraryRoots',
    'chooseLocalLibraryRoot',
    'chooseLocalRelocationCandidates',
    'confirmLocalRelocation',
    'relinkLocalLibraryRoot',
    'queryLocalLibraryTracks',
    'getLocalLibraryTrackDetail',
    'getLocalLibraryPlaybackTarget',
    'overrideLocalLibraryMetadata',
    'localLibraryScan',
    'listLocalLibraryTracks',
    'getLocalLibraryAsset',
    'getLocalLibraryMetadata',

    'setAppearanceTheme',
    'getLoginItemSettings',
    'setLoginItemSettings',
    'getCollectionReadonlySettings',
    'setCollectionReadonlyEnabled',
    'refreshCollection',
    'getRoonDisplaySettings',
    'configureRoonDisplay',
    'getVolume',
    'setVolume',
    'getMasterArtwork',
    'pickMasterArtwork',
    'pickRecordingPrintImage',
    'saveMasterArtwork',
    'listRecordingPrints',
    'requestRecordingPrint',
    'retryRecordingPrint',
    'getRecordingPrint',
    'exportRecordingPrint',

    'getRecordingReplicaStatus',
    'inspectRecordingReplica',
    'cancelRecordingReplicaRead',
    'startRecordingReplica',
    'getRecordingReplicaRun',
    'stopRecordingReplica',
    'controlRecordingReplica',
    'listRecordingDeviceCandidates',
    'selectRecordingDevice',
    'listRecordingRecords',
    'getRecordingRecord',
    'getRecordingRecordVisual',
    'getPhysicalRecordingHistory',
    'previewPhysicalRecordingDisposition',
    'applyPhysicalRecordingDisposition',
    'listRecordingAttempts',
    'getRecordingAttempt',
    'beginRecordingAttempt',
    'confirmRecordingAttempt',
    'beginRecordingAttemptSide',
    'stopRecordingAttempt',
    'getRecordingOutputStatus',
    'checkRecordingOutput',
    'cancelRecordingOutputCheck',
    'listRecordingPlans',
    'getRecordingPlanVersion',
    'previewRecordingPlan',
    'freezeRecordingPlan',
    'preflightRecordingPlan',
    'cancelRecordingPlanRead',
    'getRecordingWorkspaceContext',
    'putRecordingWorkspaceContext',
    'getCommandOutbox',
    'retryCommandOutbox',
    'dismissCommandOutbox',
    'acknowledgeCommandOutbox',
    'activateRestoredDataset',
    'getBackupOverview',
    'chooseBackupRoot',
    'startBackupJob',
    'cancelBackupJob',
    'revokeBackupRoot',
    'listArchiveRoots',
    'chooseArchiveRoot',
    'initializeArchiveRoot',
    'revokeArchiveRoot',
    'previewArchive',
    'startArchive',
    'listArchives',
    'getArchiveOperation',
    'cancelArchive',
    'resumeArchive',
    'verifyArchive',
    'cancelArchiveRead',
    'listRecordingProfiles',
    'getRecordingProfileHistory',
    'getRecordingProfileVersion',
    'saveRecordingProfile',
    'getRecordingSession',
    'saveRecordingSession',
    'listExecutionAssets',
    'previewExecutionAsset',
    'startExecutionAsset',
    'getExecutionJob',
    'cancelExecutionJob',
    'cancelExecutionRead',
    'verifyExecutionAsset',
    'chooseSpreadsheetWorkbook',
    'listSpreadsheetSources',
    'getSpreadsheetSource',
    'getSpreadsheetSourceRows',
    'previewSpreadsheetImport',
    'applySpreadsheetImport',
    'getSpreadsheetImportRevision',
    'listSpreadsheetImportHistory',
    'previewSpreadsheetAdjustment',
    'adjustSpreadsheetInventory',
    'listSpreadsheetAdjustments',
    'pickCassetteArchive',
    'controlCassettePreview',
    'importCassetteArchive',
    'getCassetteReferenceDetail',
    'registerReferenceSource',
    'previewReferenceSourceZip',
    'registerReferenceSourceZip',
    'listReferenceSourceZipReceipts',
    'listReferenceSources',
    'getReferenceSource',
    'previewCatalogRevision',
    'publishCatalogRevision',
    'getCatalogRevision',
    'setCatalogMatch',
    'getCatalogSnapshot',
    'getCatalogHistory',
    'listWantEntries', 'saveWantEntry', 'cancelWantEntry', 'getWantEntryHistory', 'getCollectionProgress',
    'captureCollectionProgress', 'listCollectionProgressSnapshots', 'getCollectionProgressSnapshot', 'getCollectionModelLengths',
    'listPrepared',
    'listPreparedSelections',
    'choosePreparedRender',
    'revokePreparedSelection',
    'revokePreparedSelections',
    'previewPreparedImport',
    'startPreparedImport',
    'getPreparedImportJob',
    'cancelPreparedImport',
    'reviewPrepared',
    'freezePrepared',
    'listPreparationDestinations',
    'choosePreparationDestination',
    'revokePreparationDestination',
    'listPreparations',
    'previewPreparation',
    'startPreparation',
    'getPreparationJob',
    'cancelPreparationJob',
    'openPreparationWorkspace',
    'choosePreparationZipTarget',
    'previewPreparationZip',
    'startPreparationZip',
    'listPreparationZips',
    'getPreparationZipJob',
    'getPreparationZipReceipt',
    'cancelPreparationZipJob',
    'listMasterVersions',
    'previewMasterVersions',
    'freezeMasterVersions',
    'getMasterVersionJob',
    'cancelMasterVersionJob',
    'listMediaPlans',
  'getMediaPlan',
  'previewMediaPlan',
  'balanceMediaPlan',
  'saveMediaPlan',
  'reserveMediaPlan',
  'releaseMediaPlan',
  'listRecordingSourceRoots',
    'chooseRecordingSourceRoot',
    'revokeRecordingSourceRoot',
    'chooseRecordingSource',
    'getDraftSources',
    'getRecordingSourceJob',
    'cancelRecordingSourceJob',
    'recheckRecordingSource',
    'confirmRecordingSource',
    'startRecordingSourceCandidateScan',
    'getRecordingSourceCandidateScan',
    'cancelRecordingSourceCandidateScan',
    'selectRecordingSourceCandidate',
    'listMasterDrafts',
    'getMasterDraft',
    'appendMasterDraft',
    'updateMasterDraft',
    'getMasterDraftTrackRuntime',
    'searchPhysicalRoonAlbums',
    'listDigitalAlbums',
    'getDigitalAlbum',
    'getPhysicalLinks',
    'getPhysicalLinkHistory',
    'getDigitalRuntime',
    'confirmPhysicalLink',
    'relocateDigitalAlbum',
    'registerDigitalAlbum',
    'removePhysicalLink',
    'confirmPhysicalAbsence',
    'getCollectionMatrix',
    'listPhysicalMusic',
    'getPhysicalMusic',
    'getCommercialCopies',
    'savePhysicalRelease',
    'materializeCommercialCopy',
    'saveCommercialCopyDetails',
    'assignCommercialCopyPhoto',
    'saveLegacyRecording',
    'addPhysicalMusicPhoto',
    'getPhysicalMusicPhoto',
    'removePhysicalMusicPhoto',
    'pickCollectionPhoto',
    'addCollectionPhoto',
    'getCollectionPhoto',
    'changeCollectionPhoto',
    'listCollection',
    'getCollectionModel',
    'getCollectionCopy',
    'receiveCollectionStock',
    'materializeCollectionCopy',
    'updateCollectionCopy',
    'setCollectionPolicy',
    'getAppInfo',
    'getCoreHealth',
    'getCoreState',
    'pingCore',
    'exportDiagnostics',
    'performanceDiagnostics',
    'getAuthState',
    'beginQrLogin',
    'pollQrLogin',
    'cancelQrLogin',
    'logout',
    'getAccountState',
  'refreshAccountProfile',
  'searchTracks',
  'searchArtists',
  'searchAlbums',
  'getArtist',
  'getAlbum',
    'getLikedTracks',
    'getTrackLikeStatus',
    'setTrackLiked',
    'matchLibraryTrack',
    'aggregateSearch',
    'seek',
    'getUserPlaylists',
    'getPlaylist',
    'getDailyRecommendations',
    'listFavorites',
    'checkFavorite',
    'setFavorite',
    'listZones',
    'selectZone',
    'listRoonAlbums',
    'listRoonArtists',
    'listRoonGenres',
    'listRoonPlaylists',
    'getRoonAlbumTracks',
    'getRoonArtistAlbums',
    'getRoonGenreItems',
    'getRoonPlaylistTracks',
    'searchRoonLibrary',
    'getRoonImage',
    'playRoonTrack',
    'queueRoonTrack',
    'stopRoonTransport',
    'getLyrics',
    'getLocalLyricsMatch',
    'selectLocalLyricsMatch',
    'revokeLocalLyricsMatch',
    'getPlaybackState',
    'getPlaybackStreamSnapshot',
    'play',
    'pause',
    'resume',
    'stop',
    'recoverLocalPlaybackUnconfirmed',
    'next',
    'previous',
    'setPlaybackMode',
    'personalContent',
    'editPlaybackQueue',
    'playQueueEntry',
    'queueLocalEdition',
    'playQueueIndex',
    'replaceQueue',
    'appendQueue',
    'insertNext',
    'onCoreEvent',
    'onAppCommand',
    'getRemoteCoreState',
    'startRemoteCore',
    'stopRemoteCore',
    'reconnectRemoteCore',
    'onRemoteCoreEvent',
    'readLocalLegacyLinks',
    'historyLocalLegacyLinks',
    'previewLocalLegacyLink',
    'confirmLocalLegacyLink',
    'revokeLocalLegacyLink',
    'undoLocalLegacyLink',
    'previewLocalSourceWrites',
    'getLocalSourceWrites',
    'listLocalSourceWritesHistory',
    'confirmLocalSourceWrites',
    'undoLocalSourceWrites',
    'cancelLocalSourceWrites',
    'setLocalSourceWritesPolicy',
    'localRelocationPlan',
  ])
  const localPlaybackAt = PUBLIC_API_KEYS.indexOf('cancelLocalArtworkLookup') + 1
  assert.ok(localPlaybackAt > 0, '本地点播仍紧接原封面业务入口')
  assert.deepEqual(Object.keys(api), [...PUBLIC_API_KEYS.slice(0, localPlaybackAt), 'playLocalLibraryTrack', ...PUBLIC_API_KEYS.slice(localPlaybackAt)])
  assert.equal(Object.isFrozen(api), true)
  assert.deepEqual(await api.getAppInfo(), appInfo)
  assert.deepEqual(await api.getCoreHealth(), state)
  assert.deepEqual(await api.getCoreState(), state)
  assert.deepEqual(await api.pingCore(), { pong: true })
  assert.deepEqual(await api.exportDiagnostics(), { exported: true })
  assert.deepEqual(await api.getAuthState(), authState)
  assert.deepEqual(await api.beginQrLogin(), authState)
  assert.deepEqual(await api.pollQrLogin('challenge-1'), authState)
  assert.deepEqual(await api.cancelQrLogin('challenge-1'), authState)
  assert.deepEqual(await api.logout(), authState)
  assert.deepEqual(await api.getAccountState(), accountState)
  assert.deepEqual(await api.refreshAccountProfile(), accountState)
  assert.deepEqual(await api.searchTracks('synthetic', { offset: 0, limit: 20 }), page)
  assert.deepEqual(await api.getLikedTracks({ offset: 0, limit: 20 }), page)
  await assert.rejects(
    () => api.matchLibraryTrack({ id: '301', title: 'Synthetic Song', artists: ['Synthetic Artist'], album: 'Synthetic Album' }),
    /Roon matching API is unavailable/,
  )
  await assert.rejects(
    () => api.aggregateSearch('synthetic', { offset: 0, limit: 20 }),
    /Aggregated search API is unavailable/,
  )
  await assert.rejects(
    () => api.seek(12_345),
    /Roon Transport seek API is unavailable/,
  )
  assert.deepEqual(await api.getUserPlaylists(), playlists)
  assert.deepEqual(await api.getPlaylist('301', { offset: 0, limit: 20 }), playlist)
  assert.deepEqual(await api.getDailyRecommendations(), dailyRecommendations)
  assert.deepEqual(await api.listZones(), { zones: [] })
  assert.deepEqual(await api.selectZone('zone-1'), state)
  assert.deepEqual(await api.getLyrics('301'), lyrics)
  assert.deepEqual(await api.getLocalLyricsMatch(), { status: 'hidden', candidates: [], canRevoke: false })
  await assert.rejects(() => api.selectLocalLyricsMatch('session-0123456789abcdef', 'candidate-0123456789abcdef'), /unavailable/iu)
  await assert.rejects(() => api.revokeLocalLyricsMatch(), /unavailable/iu)
  assert.deepEqual(await api.getPlaybackState(), playbackState)
  assert.deepEqual(await api.play('301', 'lossless'), playbackState)
  assert.deepEqual(await api.pause(), playbackState)
  assert.deepEqual(await api.resume(), playbackState)
  assert.deepEqual(await api.stop(), playbackState)
  assert.deepEqual(await api.next(), playbackState)
  assert.deepEqual(await api.previous(), playbackState)
  await assert.rejects(
    () => api.playQueueIndex(0),
    /Queue index API is unavailable/,
  )
  assert.deepEqual(
    await api.replaceQueue([{ trackId: '301', qualityPreference: 'lossless' }], 0),
    playbackState,
  )
})

test('outbox预加载在编辑前固定scope，等待期间的原DTO不被外部修改，成功后确认接收', async () => {
  const module = await import('../src/preload/command-outbox-client.js').catch(() => ({}))
  assert.ok('createCommandOutboxClient' in module, '缺少持久命令预加载接线')
  const create = (module as typeof import('../src/preload/command-outbox-client.js')).createCommandOutboxClient
  const scope = '11111111-1111-4111-8111-111111111111', id = '22222222-2222-4222-8222-222222222222'
  let release!: (value: unknown) => void
  const calls: Array<[string, unknown]> = []
  const client = create(async (channel, value) => {
    calls.push([channel, value])
    if (channel === 'commandOutbox:context') return new Promise(resolve => { release = resolve })
    if (channel === 'commandOutbox:submit') return { ok: true, outboxId: id, result: { modelId: id } }
    return undefined
  })
  const request = { commandId: id, model: { brand: '合成', name: '编辑时原文', edition: '测试', year: 1990, format: 'cassette' as const, tapeType: 'II' as const, identification: 'verified' as const }, lengthMinutes: 60, quantities: { sealedBlank: 1, openedBlank: 0, legacyUsed: 0, unclassified: 0 } }
  const pending = client.submit('collection.receive', request); request.model.name = '迟到的修改'
  release({ datasetId: scope })
  assert.deepEqual(await pending, { modelId: id })
  assert.equal(calls.filter(([channel]) => channel === 'commandOutbox:context').length, 1)
  assert.deepEqual(calls[1], ['commandOutbox:submit', { request: { datasetId: scope, command: 'collection.receive', payload: { ...request, model: { ...request.model, name: '编辑时原文' } } } }])
  assert.deepEqual(calls[2], ['commandOutbox:acknowledge', { id }])
})

test('outbox预加载只在同会话明确再调用时带retryConfirmed，冷启不发送业务', async () => {
  const module = await import('../src/preload/command-outbox-client.js').catch(() => ({}))
  assert.ok('createCommandOutboxClient' in module)
  const create = (module as typeof import('../src/preload/command-outbox-client.js')).createCommandOutboxClient
  const id = '22222222-2222-4222-8222-222222222222', calls: Array<[string, unknown]> = []
  let attempts = 0
  const client = create(async (channel, value) => {
    calls.push([channel, value])
    if (channel === 'commandOutbox:context') return { datasetId: id }
    if (channel === 'commandOutbox:submit') return ++attempts === 1 ? { ok: false, code: 'OUTBOX_RESULT_UNKNOWN' } : { ok: true, outboxId: id, result: { revoked: true } }
    throw new Error('模拟确认回执丢失，不暴露内容')
  })
  await Promise.resolve(); assert.deepEqual(calls.map(([channel]) => channel), ['commandOutbox:context'])
  const request = { commandId: id, id }
  await assert.rejects(client.submit('recordingSources.revoke', request), /OUTBOX_RESULT_UNKNOWN/u)
  assert.deepEqual(await client.submit('recordingSources.revoke', request), { revoked: true })
  assert.equal((calls.filter(([channel]) => channel === 'commandOutbox:submit')[0]![1] as { retryConfirmed?: boolean }).retryConfirmed, undefined)
  assert.equal((calls.filter(([channel]) => channel === 'commandOutbox:submit')[1]![1] as { retryConfirmed?: boolean }).retryConfirmed, true)
})

test('outbox预加载无有效scope不发送，结果信封非法不确认，错误不透传内部内容', async () => {
  const module = await import('../src/preload/command-outbox-client.js').catch(() => ({}))
  assert.ok('createCommandOutboxClient' in module)
  const create = (module as typeof import('../src/preload/command-outbox-client.js')).createCommandOutboxClient
  const id = '22222222-2222-4222-8222-222222222222', calls: string[] = []
  const invalid = create(async channel => { calls.push(channel); return { datasetId: '/private/untrusted' } })
  await assert.rejects(invalid.submit('recordingSources.revoke', { commandId: id, id }), /OUTBOX_UNAVAILABLE/u)
  assert.deepEqual(calls, ['commandOutbox:context'])
  const badResult = create(async channel => { if (channel === 'commandOutbox:context') return { datasetId: id }; if (channel === 'commandOutbox:submit') return { ok: true, outboxId: '/private/untrusted', result: {} }; throw new Error('不能到达ack') })
  await assert.rejects(badResult.submit('recordingSources.revoke', { commandId: id, id }), /OUTBOX_RESULT_UNKNOWN/u)
})

test('PREP批次在等待scope前捕获整组原请求，单次发送，失败后只在人工重试恢复并逐项确认', async () => {
  const { createCommandOutboxClient } = await import('../src/preload/command-outbox-client.js')
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
  const requests = ids.map(id => ({ id, commandId: id })), original = structuredClone(requests)
  const calls: Array<[string, unknown]> = []; let release!: (value: unknown) => void, attempts = 0
  const results = ids.map(id => ({ id, preparationId: ids[0], side: 'A', label: '合成', authorized: false }))
  const client = createCommandOutboxClient(async (channel, value) => {
    calls.push([channel, value])
    if (channel === 'commandOutbox:context') return new Promise(resolve => { release = resolve })
    if (channel === 'commandOutbox:revokePreparedBatch') return ++attempts === 1 ? { ok: false, code: 'OUTBOX_RESULT_UNKNOWN' } : { ok: true, submissions: ids.map((id, index) => ({ outboxId: id, result: results[index] })) }
    return undefined
  })
  assert.equal(typeof client.submitPreparedRevocations, 'function')
  const pending = client.submitPreparedRevocations(requests); requests[1]!.id = ids[0]!
  release({ datasetId: ids[0] })
  await assert.rejects(pending, /OUTBOX_RESULT_UNKNOWN/u)
  const first = calls.find(([channel]) => channel === 'commandOutbox:revokePreparedBatch')![1]
  assert.deepEqual(first, { requests: original.map(payload => ({ datasetId: ids[0], command: 'recordingPrepared.revoke', payload })) })
  assert.deepEqual(await client.submitPreparedRevocations(original), results)
  assert.equal((calls.filter(([channel]) => channel === 'commandOutbox:revokePreparedBatch')[1]![1] as { retryConfirmed: boolean }).retryConfirmed, true)
  assert.deepEqual(calls.filter(([channel]) => channel === 'commandOutbox:acknowledge').map(([, value]) => value), ids.map(id => ({ id })))
  assert.equal(calls.some(([channel]) => channel === 'commandOutbox:submit'), false)
})

test('PREP批次不确认不完整的成功信封，不把残缺结果当整批成功', async () => {
  const { createCommandOutboxClient } = await import('../src/preload/command-outbox-client.js')
  const id = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222'
  let acknowledgements = 0
  const client = createCommandOutboxClient(async channel => {
    if (channel === 'commandOutbox:context') return { datasetId: id }
    if (channel === 'commandOutbox:acknowledge') { acknowledgements++; return undefined }
    return { ok: true, submissions: [{ outboxId: id, result: {} }] }
  })
  assert.equal(typeof client.submitPreparedRevocations, 'function')
  await assert.rejects(client.submitPreparedRevocations([{ commandId: id, id }, { commandId: other, id: other }]), /OUTBOX_RESULT_UNKNOWN/u)
  assert.equal(acknowledgements, 0)
})


test('Attempt客户端固定Renderer工作库、先复制确认意图且绝不自动重放', async () => {
  const module = await import('../src/preload/recording-attempt-client.js').catch(() => ({}))
  assert.ok('createRecordingAttemptClient' in module, '缺少绑定原工作库的Attempt客户端')
  const calls: Array<[string, unknown]> = []
  let resolveScope!: (value: unknown) => void
  const scope = new Promise(resolve => { resolveScope = resolve })
  const datasetId = '74000000-0000-4000-8000-000000000001'
  const client = (module as typeof import('../src/preload/recording-attempt-client.js')).createRecordingAttemptClient(async (channel, value) => {
    calls.push([channel, structuredClone(value)])
    if (channel === 'commandOutbox:context') return scope
    return { captured: true }
  })
  const request = { commandId: datasetId, planVersionId: datasetId, planContentHash: 'a'.repeat(64), userConfirmed: true as const }
  const started = client.beginRecordingAttempt(request)
  request.planContentHash = 'b'.repeat(64)
  resolveScope({ datasetId })
  await started
  await client.stopRecordingAttempt({ commandId: datasetId, attemptId: datasetId })
  await client.getRecordingAttemptReceipt!({ action: 'begin', request: { ...request, planContentHash: 'a'.repeat(64) } })
  assert.deepEqual(calls.map(([channel]) => channel), ['commandOutbox:context', 'recordingAttempts:begin', 'recordingAttempts:stop', 'recordingAttempts:receipt'])
  assert.deepEqual(calls[3]![1], { datasetId, payload: { action: 'begin', request: { ...request, planContentHash: 'a'.repeat(64) } } })
  assert.deepEqual(calls[1]![1], { datasetId, payload: { ...request, planContentHash: 'a'.repeat(64) } })
  const invalid = (module as typeof import('../src/preload/recording-attempt-client.js')).createRecordingAttemptClient(async () => ({ datasetId: '/private/invalid-scope' }))
  await assert.rejects(invalid.listRecordingAttempts({ page: { offset: 0, limit: 25 } }), error => error instanceof Error && error.message.includes('OUTBOX_SCOPE_MISMATCH') && !error.message.includes('/private'))
})


test('UI04原entry：Owner/Main/Preload绑定原job专辑范围并拒绝跨scope或非read投影', async () => {
  const [{ isDatasetWorkbenchLyricsResult }, { isLocalWorkbenchLyricsMainResult: mainResult }, { createLocalWorkbenchClient, isLocalWorkbenchLyricsResult: preloadResult }] = await Promise.all([
    import('../../../packages/bridge-core/src/collection/dataset-owner-protocol.js'), import('../src/main/local-library-workbench/service.js'), import('../src/preload/local-workbench-client.js'),
  ])
  const datasetId = '82110000-0000-4000-8000-000000000001', library = { datasetId, libraryId: 'original-library-not-root', captureId: 'original-library-capture' }
  const snapshot: performanceContracts.LocalLyricsJobSnapshot = { jobId: 'original-job', library, state: 'unknown', totalAlbums: 1, processedAlbums: 1, savedAlbums: 0, reviewAlbumIds: [], failedAlbumIds: [], unknownAlbumIds: ['album'], sidecars: 0, embedded: 0, inspectionFailures: 0, revision: 7 }
  const originalEntry: performanceContracts.LocalLyricsJobOriginalEntry = { scope: { ...library, albumId: 'album', captureId: 'original-album-capture' }, sessionId: 'original-session', saveRequest: { sessionId: 'original-session', commandId: 'original-save', embed: true } }, projected = { ...snapshot, originalEntry }
  const validators = [isDatasetWorkbenchLyricsResult, mainResult, preloadResult]
  for (const validate of validators) {
    assert.equal(validate('localLyrics.job.read', snapshot, { jobId: snapshot.jobId }, datasetId), true)
    assert.equal(validate('localLyrics.job.read', projected, { jobId: snapshot.jobId, albumId: 'album' }, datasetId), true)
    assert.equal(validate('localLyrics.job.read', { ...snapshot, originalEntry: null }, { jobId: snapshot.jobId, albumId: 'missing' }, datasetId), true)
    assert.equal(validate('localLyrics.job.read', projected, { jobId: snapshot.jobId }, datasetId), false)
    assert.equal(validate('localLyrics.job.read', snapshot, { jobId: snapshot.jobId, albumId: 'album' }, datasetId), false)
    assert.equal(validate('localLyrics.job.read', projected, { jobId: 'other-job', albumId: 'album' }, datasetId), false)
    assert.equal(validate('localLyrics.job.read', projected, { jobId: snapshot.jobId, albumId: 'other-album' }, datasetId), false)
    for (const value of [ { ...projected, originalEntry: { ...originalEntry, scope: { ...originalEntry.scope, datasetId: 'other-dataset' } } }, { ...projected, originalEntry: { ...originalEntry, scope: { ...originalEntry.scope, libraryId: 'source-root-substitution' } } }, { ...projected, originalEntry: { ...originalEntry, saveRequest: { ...originalEntry.saveRequest!, sessionId: 'other-session' } } }, { ...projected, originalEntry: { ...originalEntry, privateGroup: [] } }, { ...projected, originalEntry: undefined }, { ...projected, revision: -1 } ]) assert.equal(validate('localLyrics.job.read', value, { jobId: snapshot.jobId, albumId: 'album' }, datasetId), false)
    assert.equal(validate('localLyrics.job.start', projected, { commandId: snapshot.jobId, library, embed: true }, datasetId), false)
    for (const command of ['localLyrics.job.stop', 'localLyrics.job.resume'] as const) assert.equal(validate(command, projected, { jobId: snapshot.jobId }, datasetId), false)
    assert.equal(validate('localLyrics.job.retry', projected, { jobId: snapshot.jobId, albumIds: ['album'] }, datasetId), false)
  }
  const calls: unknown[] = []; let result: unknown = projected, current = datasetId
  const client = createLocalWorkbenchClient(async (channel, request) => { assert.equal(channel, 'localWorkbench:lyrics'); calls.push(structuredClone(request)); return result }, async () => current)
  const reply = await client.localLibraryLyrics('localLyrics.job.read', { jobId: snapshot.jobId, albumId: 'album' }); assert.deepEqual(reply, projected); assert.deepEqual(calls[0], { datasetId, command: 'localLyrics.job.read', payload: { jobId: snapshot.jobId, albumId: 'album' } })
  result = { ...snapshot, originalEntry: null }; assert.equal((await client.localLibraryLyrics('localLyrics.job.read', { jobId: snapshot.jobId, albumId: 'missing' }))?.originalEntry, null)
  result = { ...projected, originalEntry: { ...originalEntry, scope: { ...originalEntry.scope, libraryId: 'other-library' } } }; await assert.rejects(client.localLibraryLyrics('localLyrics.job.read', { jobId: snapshot.jobId, albumId: 'album' }), /INVALID_IPC_REQUEST/u)
  const priorCalls = calls.length, invalidStop = { jobId: snapshot.jobId, albumId: 'album' }; await assert.rejects(client.localLibraryLyrics('localLyrics.job.stop', invalidStop), /INVALID_IPC_REQUEST/u); assert.equal(calls.length, priorCalls)
  const changedClient = createLocalWorkbenchClient(async () => { current = '82110000-0000-4000-8000-000000000002'; return projected }, async () => current)
  await assert.rejects(changedClient.localLibraryLyrics('localLyrics.job.read', { jobId: snapshot.jobId, albumId: 'album' }), /DATASET_CHANGED/u)
})
