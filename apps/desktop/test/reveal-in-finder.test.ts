import assert from 'node:assert/strict'
import test from 'node:test'
import { ref } from 'vue'
import type { LibraryManualAction, LibraryManualStatus, MousaRecordingSummary } from '@music-bridge/contracts'
import {
  localRevealTrackIdFromRecording,
  manualCorrections,
  normalizeLocalRevealTrackId,
} from '../src/renderer/src/manual-corrections.js'

const TRACK_ID = '11111111-1111-4111-8111-000000000042'
const PARENT_ID = '11111111-1111-4111-8111-000000000099'
const ROOT_ID = '22222222-2222-4222-8222-000000000001'

function makeEditorStub() {
  return {
    manualEditSaving: ref(false),
    coverApplyingUrl: ref(''),
    lyricsApplyingId: ref(''),
    actionError: ref(''),
    actionNotice: ref(''),
    openLyricsModal() {},
    openCoverPicker() {},
    openManualEdit() {},
  } as unknown as Parameters<typeof manualCorrections>[0]
}

function installBridgeMock(
  t: test.TestContext,
  libraryGovernance: Record<string, unknown>,
) {
  const prevWindow = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = {
    musicBridge: { libraryGovernance },
  }
  t.after(() => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = prevWindow
    }
  })
}

test('normalizeLocalRevealTrackId 规范化裸 UUID、移动端前缀和 local: 前缀', () => {
  assert.equal(normalizeLocalRevealTrackId(TRACK_ID), TRACK_ID)
  assert.equal(normalizeLocalRevealTrackId(`  ${TRACK_ID}  `), TRACK_ID)
  assert.equal(normalizeLocalRevealTrackId(`lt:${ROOT_ID}:${TRACK_ID}`), TRACK_ID)
  assert.equal(normalizeLocalRevealTrackId(`mt:${ROOT_ID}:${TRACK_ID}:rev1`), TRACK_ID)
  assert.equal(normalizeLocalRevealTrackId(`local:${TRACK_ID}`), TRACK_ID)
  assert.equal(normalizeLocalRevealTrackId(''), undefined)
  assert.equal(normalizeLocalRevealTrackId('   '), undefined)
  assert.equal(normalizeLocalRevealTrackId(null), undefined)
  assert.equal(normalizeLocalRevealTrackId(undefined), undefined)
})

test('localRevealTrackIdFromRecording 优先提取本地来源的 parentTrackId / trackId / sourceEntityId', () => {
  const base: Omit<MousaRecordingSummary, 'sources'> = {
    recordingId: 'rec-1',
    workKey: 'work-1',
    title: '测试歌曲',
    artists: ['测试歌手'],
    album: '测试专辑',
    durationMs: 240_000,
    versionMarkers: [],
    language: 'zh',
  }
  assert.equal(
    localRevealTrackIdFromRecording({
      ...base,
      sources: [
        { sourceKind: 'netease', sourceEntityId: '12345', playable: true },
        { sourceKind: 'local', sourceEntityId: 'seg-1', trackId: TRACK_ID, parentTrackId: PARENT_ID, playable: true, isCueSegment: true },
      ],
    }),
    PARENT_ID,
  )
  assert.equal(
    localRevealTrackIdFromRecording({
      ...base,
      sources: [{ sourceKind: 'local', sourceEntityId: `lt:${ROOT_ID}:${TRACK_ID}`, playable: true }],
    }),
    TRACK_ID,
  )
  assert.equal(
    localRevealTrackIdFromRecording({
      ...base,
      sources: [{ sourceKind: 'netease', sourceEntityId: '12345', playable: true }],
    }),
    undefined,
  )
})

test('manualCorrections.reveal 通过 inspect + revealInFinder 打开所在文件夹并选中原文件', async t => {
  const manualCalls: LibraryManualAction[] = []
  const revealCalls: Array<{ rootId: string; relativePath: string }> = []
  installBridgeMock(t, {
    async manualAction(payload: LibraryManualAction): Promise<LibraryManualStatus> {
      manualCalls.push(payload)
      return {
        enabled: true,
        item: {
          id: `manual-edit:${TRACK_ID}`,
          bucket: 'missing-metadata',
          trackId: TRACK_ID,
          rootId: ROOT_ID,
          relativePath: '华语/王杰/一场游戏一场梦/01.wav',
          reason: '人工确认',
        },
      }
    },
    async revealInFinder(payload: { rootId: string; relativePath: string }) {
      revealCalls.push(payload)
      return { revealed: true, fullPath: '/Volumes/NAS/华语/王杰/一场游戏一场梦/01.wav' }
    },
  })

  const mc = manualCorrections(makeEditorStub(), () => {})
  const ok = await mc.reveal(`lt:${ROOT_ID}:${TRACK_ID}`)
  assert.equal(ok, true)
  assert.equal(mc.error.value, '')
  assert.equal(mc.revealing.value, false)
  assert.deepEqual(manualCalls, [{ action: 'inspect', trackId: TRACK_ID }])
  assert.deepEqual(revealCalls, [{ rootId: ROOT_ID, relativePath: '华语/王杰/一场游戏一场梦/01.wav' }])
})

test('manualCorrections.reveal 在磁盘路径离线或接口失败时通过全局提示反馈错误', async t => {
  installBridgeMock(t, {
    async manualAction(): Promise<LibraryManualStatus> {
      return {
        enabled: false,
        item: {
          id: `manual-edit:${TRACK_ID}`,
          bucket: 'missing-metadata',
          trackId: TRACK_ID,
          rootId: ROOT_ID,
          relativePath: '欧美/Mariah Carey/01.flac',
          reason: '人工确认',
        },
      }
    },
    async revealInFinder() {
      return { revealed: false, fullPath: '/Volumes/NAS/欧美/Mariah Carey/01.flac' }
    },
  })

  const mc = manualCorrections(makeEditorStub(), () => {})
  const ok = await mc.reveal(TRACK_ID)
  assert.equal(ok, false)
  assert.match(mc.error.value, /磁盘路径当前不可访问.*\/Volumes\/NAS\/欧美\/Mariah Carey\/01\.flac/u)
  assert.equal(mc.revealing.value, false)
})

test('manualCorrections.reveal 空 ID 直接跳过且并发点击不会重复触发两次访达定位', async t => {
  let resolveInspect!: (value: LibraryManualStatus) => void
  let inspectCount = 0
  let revealCount = 0
  installBridgeMock(t, {
    manualAction(): Promise<LibraryManualStatus> {
      inspectCount += 1
      return new Promise(resolve => {
        resolveInspect = resolve
      })
    },
    async revealInFinder() {
      revealCount += 1
      return { revealed: true, fullPath: '/Volumes/NAS/test.wav' }
    },
  })

  const mc = manualCorrections(makeEditorStub(), () => {})
  assert.equal(await mc.reveal(''), false)
  assert.equal(inspectCount, 0)

  const first = mc.reveal(TRACK_ID)
  const second = mc.reveal(TRACK_ID)
  assert.equal(await second, false)
  resolveInspect({
    enabled: false,
    item: {
      id: `manual-edit:${TRACK_ID}`,
      bucket: 'missing-metadata',
      trackId: TRACK_ID,
      rootId: ROOT_ID,
      relativePath: 'test.wav',
      reason: '人工确认',
    },
  })
  assert.equal(await first, true)
  assert.equal(inspectCount, 1)
  assert.equal(revealCount, 1)
})
