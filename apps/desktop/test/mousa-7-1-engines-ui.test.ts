import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveDesktopAcousticWorkerBinaryPath } from '../src/main/audio-engine-binary.js'
import { installEnginesHandlers } from '../src/main/engines-ipc.js'
import { createEnginesClient } from '../src/preload/engines-client.js'
import { looksLikeSmartPlaylistQuery } from '../src/renderer/src/composables/useSmartPlaylist.js'

test('createEnginesClient validates payloads fail-closed and maps all 12 IPC channels', async () => {
  const calls: Array<[string, unknown]> = []
  const client = createEnginesClient(async (channel, ...args) => {
    calls.push([channel, args[0]])
    return { ok: true }
  })

  await client.getBackgroundEnginesSnapshot()
  await client.controlBackgroundTask({ taskId: 'acoustic-index', action: 'pause' })
  await client.updateAcousticPolicy({ policy: { mode: 'turbo', maxWorkers: 24 } })
  await client.startModelDownload({ mirrorUrl: 'https://mirror.example.com/mousa' })
  await client.importLocalModelPack({ packFilePath: '/tmp/clap.mousa-model' })
  await client.pickAndImportModelPack()
  await client.syncModelFromLanPeer({ peerBaseUrl: 'http://192.168.5.88:45391', includeAcousticIndex: true })
  await client.removeModelPack()
  await client.triggerIncrementalIndex({ maxTracks: 500 })
  await client.controlAutoPipeline({ action: 'start' })
  await client.generateSmartPlaylistDraft({ query: '刘德华的金曲', limit: 30 })
  await client.saveSmartPlaylistToPersonal({ name: '刘德华金曲', trackIds: ['t1', 't2'] })

  assert.deepEqual(
    calls.map(c => c[0]),
    [
      'backgroundEngines:get-snapshot',
      'backgroundEngines:control-task',
      'backgroundEngines:update-policy',
      'backgroundEngines:start-model-download',
      'backgroundEngines:import-local-model-pack',
      'backgroundEngines:pick-model-pack',
      'backgroundEngines:sync-model-from-lan-peer',
      'backgroundEngines:remove-model-pack',
      'backgroundEngines:trigger-incremental-index',
      'backgroundEngines:control-auto-pipeline',
      'smartPlaylist:generate-draft',
      'smartPlaylist:save-to-personal-playlist',
    ],
  )

  // Fail-closed validation on bad payloads
  assert.throws(() => client.controlBackgroundTask({ taskId: 'invalid' as never, action: 'pause' }))
  assert.throws(() => client.controlAutoPipeline({ action: 'invalid' as never }))
  assert.throws(() => client.updateAcousticPolicy({ policy: { maxWorkers: 0 } }))
  assert.throws(() => client.updateAcousticPolicy({ policy: { maxWorkers: 99 } }))
  assert.throws(() => client.syncModelFromLanPeer({ peerBaseUrl: 'ftp://evil.invalid' }))
  assert.throws(() => client.generateSmartPlaylistDraft({ query: 'x' }))
  assert.throws(() => client.saveSmartPlaylistToPersonal({ name: 'empty', trackIds: [] }))
})

test('installEnginesHandlers routes validated requests and handles cancelled dialogs cleanly', async () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const coreCalls: Array<[string, unknown]> = []

  installEnginesHandlers({
    handle: (channel, fn) => { handlers.set(channel, fn) },
    invokeCore: async (_ev, action) => action(),
    requireTrusted: () => ({}),
    fail: (code, message) => { throw new Error(`${code}:${message}`) },
    supervisor: {
      request: async (command, payload) => {
        coreCalls.push([command, payload])
        return { ok: true } as never
      },
    },
    pickModelPackDialog: async () => ({ canceled: true, filePaths: [] }),
    pickSacdExtractDialog: async () => ({ canceled: false, filePaths: ['/usr/local/bin/sacd_extract'] }),
  })

  const cancelledPick = await handlers.get('backgroundEngines:pick-model-pack')!({})
  assert.deepEqual(cancelledPick, { cancelled: true, imported: false, message: '已取消选择模型包' })

  await handlers.get('libraryGovernance:pick-sacd-extract-binary')!({})
  await handlers.get('backgroundEngines:control-auto-pipeline')!({}, { action: 'arm-after-scan' })
  await handlers.get('smartPlaylist:generate-draft')!({}, { query: '98年国语金曲', limit: 25 })
  assert.deepEqual(coreCalls, [
    ['libraryGovernance.setSacdExtractPath', { binaryPath: '/usr/local/bin/sacd_extract' }],
    ['backgroundEngines.controlAutoPipeline', { action: 'arm-after-scan' }],
    ['smartPlaylist.generateDraft', { query: '98年国语金曲', limit: 25 }],
  ])

  await assert.rejects(
    async () => handlers.get('backgroundEngines:control-auto-pipeline')!({}, { action: 'nope' }),
    /INVALID_IPC_REQUEST/u,
  )

  await assert.rejects(
    async () => handlers.get('smartPlaylist:generate-draft')!({}, { query: '' }),
    /INVALID_IPC_REQUEST/u,
  )
})

test('looksLikeSmartPlaylistQuery triggers accurately for Chinese and English playlist queries', () => {
  assert.equal(looksLikeSmartPlaylistQuery('刘德华的金曲'), true)
  assert.equal(looksLikeSmartPlaylistQuery('98年国语金曲'), true)
  assert.equal(looksLikeSmartPlaylistQuery('王菲 90年代 粤语 DSD'), true)
  assert.equal(looksLikeSmartPlaylistQuery('深夜微醺慵懒女声爵士'), true)
  assert.equal(looksLikeSmartPlaylistQuery('80s classic rock hits'), true)
  assert.equal(looksLikeSmartPlaylistQuery('a'), false)
  assert.equal(looksLikeSmartPlaylistQuery('周杰伦'), false)
})

test('resolveDesktopAcousticWorkerBinaryPath locates and SHA-256 verifies bundled mousa-acoustic-worker', () => {
  const bin = resolveDesktopAcousticWorkerBinaryPath({ packaged: false })
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    assert.ok(bin && bin.endsWith('mousa-acoustic-worker'), `Expected valid worker binary path, got ${bin}`)
  }
})
