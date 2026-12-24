import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type { LibraryGovernanceIngestRecognitionResult } from '@music-bridge/contracts'
import type { LibraryGovernancePublicApi } from '../src/preload/api.js'
import { fetchRecognitionArtworkDataUrl, hydrateIngestRecognitionArtwork } from '../src/main/ingest/ports.js'
import { loadGovernanceVisibilityReadonly } from '../src/main/mobile-one-port.js'
import { LibraryGovernanceStore } from '../../../packages/bridge-core/src/governance/store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DESKTOP_ROOT = path.resolve(__dirname, '..')

const require = createRequire(import.meta.url)
const vue = require('vue') as typeof import('vue')
const { useGridWindow } = require('../src/renderer/src/composables/useGridWindow.ts') as typeof import('../src/renderer/src/composables/useGridWindow.js')
const { useLibraryGovernance, formatGovernanceError } = require('../src/renderer/src/composables/application/useLibraryGovernance.ts') as typeof import('../src/renderer/src/composables/application/useLibraryGovernance.js')

const turn = async () => {
  await vue.nextTick()
  await new Promise<void>(done => setImmediate(done))
  await vue.nextTick()
}

function mount(t: test.TestContext, setup: () => void) {
  type H = { parent: H | null; children: H[] }
  const renderer = vue.createRenderer<H, H>({
    createElement: () => ({ parent: null, children: [] }),
    createText: () => ({ parent: null, children: [] }),
    createComment: () => ({ parent: null, children: [] }),
    setText() {},
    setElementText() {},
    patchProp() {},
    insert(n, p) { n.parent = p; p.children.push(n) },
    remove() {},
    parentNode: n => n.parent,
    nextSibling: () => null,
  })
  const app = renderer.createApp({ setup() { setup(); return () => null } })
  app.mount({ parent: null, children: [] })
  let active = true
  const unmount = () => { if (active) { active = false; app.unmount() } }
  t.after(unmount)
  return unmount
}

test('7.10.21: Suno 主题实测行高 (>280px) 下追加分页或封面回填刷新时绝不自动往下滚动', async t => {
  const oldStyle = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  const oldDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'getComputedStyle', {
    configurable: true,
    value: () => ({ gridTemplateColumns: '212px 212px 212px 212px 212px', columnGap: '24px', rowGap: '28px' }),
  })
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: { dataset: { uiStyle: 'suno' } },
      activeElement: null,
    },
  })
  t.after(() => {
    if (oldStyle) Object.defineProperty(globalThis, 'getComputedStyle', oldStyle)
    else Reflect.deleteProperty(globalThis, 'getComputedStyle')
    if (oldDoc) Object.defineProperty(globalThis, 'document', oldDoc)
    else Reflect.deleteProperty(globalThis, 'document')
  })

  const MEASURED_CARD_HEIGHT = 336 // > 默认 280px；此前漏 styleScope 会导致每次 items 刷新把 scrollTop 往下推
  const ROW_STEP = MEASURED_CARD_HEIGHT + 28
  let scrollHandler: (() => void) | undefined
  const port = {
    scrollTop: 0,
    clientTop: 0,
    clientHeight: 720,
    getBoundingClientRect: () => ({ top: 0 }),
    addEventListener(_kind: string, handler: () => void) { scrollHandler = handler },
    removeEventListener() { scrollHandler = undefined },
  }
  const makeProbe = () => {
    const node: Record<string, unknown> = {
      childNodes: [],
      style: {},
      cloneNode: () => makeProbe(),
      removeAttribute() {},
      setAttribute() {},
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ width: 212, height: MEASURED_CARD_HEIGHT, left: 0, top: 0 }),
      remove() {},
    }
    return node
  }
  const element = {
    getBoundingClientRect: () => ({ width: 1156, height: 10_000, left: 0, top: -port.scrollTop }),
    closest: () => port,
    querySelector: (sel: string) => (sel === '[data-grid-index]' ? makeProbe() : null),
    querySelectorAll: () => [],
    append() {},
    parentElement: null,
  } as unknown as HTMLElement

  const items = vue.ref(Array.from({ length: 100 }, (_, i) => ({ id: `alb-${i}`, rev: 1 })))
  let grid!: ReturnType<typeof useGridWindow<{ id: string; rev: number }>>
  mount(t, () => {
    grid = useGridWindow(items, vue.ref(element), { itemKey: item => item.id, profile: () => 'plain' })
  })
  await turn()
  assert.equal(grid.attrs.value['data-grid-measured'], 'true', '应已完成 Suno 主题真实行高测量')

  // 滚动到第 10 行中部，再连续模拟 5 次后台分页追加和封面状态回填刷新
  port.scrollTop = 10 * ROW_STEP + 52
  scrollHandler?.()
  await turn()
  const anchoredTop = port.scrollTop

  for (let page = 1; page <= 3; page += 1) {
    const start = items.value.length
    items.value = [...items.value, ...Array.from({ length: 100 }, (_, i) => ({ id: `alb-${start + i}`, rev: 1 }))]
    await turn()
    assert.equal(port.scrollTop, anchoredTop, `追加第 ${page} 页后 scrollTop 不得自动下滑`)
  }

  for (let flush = 1; flush <= 3; flush += 1) {
    items.value = items.value.map((item, idx) => (idx === 50 + flush ? { ...item, rev: item.rev + 1 } : item))
    await turn()
    assert.equal(port.scrollTop, anchoredTop, `第 ${flush} 次封面观测回填后 scrollTop 不得自动下滑`)
  }

  // 在可见锚点前插入 2 行（10 张专辑），应精确下移 2 * ROW_STEP（使用实测 336px，而非 280px）
  const inserted = Array.from({ length: 10 }, (_, i) => ({ id: `new-${i}`, rev: 1 }))
  items.value = [...inserted, ...items.value]
  await turn()
  assert.equal(port.scrollTop, anchoredTop + 2 * ROW_STEP, '前插 2 行时应按真实行高 364px/行 精确保持锚点')
})

test('7.10.21: formatGovernanceError 剥离 Electron IPC 包装，虚拟 CUE 分轨成功后立刻从当前列表移出防重点击', async t => {
  assert.equal(
    formatGovernanceError(
      new Error("Error invoking remote method 'libraryGovernance:apply-virtual-cue-split': PublicIpcError: [INVENTORY_CONFLICT] 受控源目录写入当前已关闭（虚拟 CUE 无损分轨）：请先开启。"),
      '默认错误',
    ),
    '受控源目录写入当前已关闭（虚拟 CUE 无损分轨）：请先开启。',
  )

  let resolveSlowHealth!: () => void
  const slowHealthPromise = new Promise<void>(resolve => { resolveSlowHealth = resolve })
  const fakeApi = {
    getHealth: async () => {
      await slowHealthPromise
      return {
        generatedAt: Date.now(),
        healthScore: 90,
        totalTracks: 10,
        effectivePlayableTracks: 10,
        albumDirs: 1,
        formats: { WAV: 1 },
        roots: [],
        overlappingRootsCount: 0,
        overlappingDuplicateTracks: 0,
        wholeDiscWithSplitsTotal: 1,
        wholeDiscMarkedCount: 1,
        standaloneWholeDiscCount: 0,
        rescuedCueCount: 0,
        uncuedWholeDiscCount: 0,
        mojibakePendingCount: 0,
        mojibakeFixedCount: 0,
        artistAliasPendingCount: 0,
        artistAliasAppliedCount: 0,
        missingTitleCount: 0,
        missingArtistCount: 0,
        missingAlbumCount: 0,
        missingYearCount: 0,
        inferableMissingMetadataCount: 0,
        genericTrackDirsCount: 0,
        genericTrackCount: 0,
        editionPendingCount: 0,
        editionTaggedCount: 0,
        multiEditionGroupsCount: 0,
        multiEditionAlbumsCount: 0,
        governedOverlayCount: 1,
        durationResolvedCount: 10,
        durationMissingCount: 0,
        artworkTotalBindings: 1,
        artworkMissingCount: 0,
        artworkLowResCount: 0,
        artworkNonSquareCount: 0,
        artworkOverridesCount: 0,
        missingLyricsCount: 0,
        lyricsFilledCount: 0,
        rejectedFilesCount: 0,
        rejectedByReason: {},
        durationJob: { state: 'idle', totalTracks: 10, scannedTracks: 10, cachedCount: 10, failedCount: 0, skippedCount: 0 },
        recentBatches: [],
        sourceWriteEnabled: true,
      }
    },
    listIssues: async () => ({
      bucket: 'uncued-whole-disc' as const,
      total: 0,
      offset: 0,
      limit: 50,
      hasMore: false,
      items: [],
    }),
    applyVirtualCueSplit: async () => ({
      trackId: 't-cheer',
      sourceRelativePath: '陈绮贞/Sentimental Kills/CDImage.wav',
      targetDirRelative: '陈绮贞/Sentimental Kills',
      outputFormat: 'WAV',
      createdFiles: ['01 Sentimental Kills.wav'],
      skippedExisting: [],
      markedAsMaster: true,
      batchId: 'b-1',
      cueFilePath: '/tmp/CDImage.cue',
    }),
  } as unknown as LibraryGovernancePublicApi

  let gov!: ReturnType<typeof useLibraryGovernance>
  mount(t, () => {
    gov = useLibraryGovernance({ api: fakeApi })
  })
  gov.issuePage.value = {
    bucket: 'uncued-whole-disc',
    total: 1,
    offset: 0,
    limit: 50,
    hasMore: false,
    items: [{
      id: 'ucwd:t-cheer',
      bucket: 'uncued-whole-disc',
      trackId: 't-cheer',
      rootId: 'r1',
      relativePath: '陈绮贞/Sentimental Kills/CDImage.wav',
      audioFormat: 'WAV',
      title: 'CDImage',
      artist: '陈绮贞',
      album: 'Sentimental Kills',
      role: 'playable_track',
      applied: false,
      confidence: 0.9,
      reason: '无 CUE 疑似整轨',
    }],
  }
  gov.virtualCuePlan.value = {
    trackId: 't-cheer',
    sourceRelativePath: '陈绮贞/Sentimental Kills/CDImage.wav',
    targetDirRelative: '陈绮贞/Sentimental Kills',
    sourceFormat: 'WAV',
    outputFormat: 'WAV',
    outputFormatLabel: 'WAV',
    album: 'Sentimental Kills - Single',
    artist: '陈绮贞',
    year: 2003,
    audioTotalDurationMs: 249_000,
    silenceValleyCount: 0,
    gaplessWarningCount: 0,
    tracks: [{
      trackNumber: 1,
      title: 'Sentimental Kills',
      artist: '陈绮贞',
      album: 'Sentimental Kills - Single',
      expectedStartMs: 0,
      startMs: 0,
      endMs: 249_000,
      snapStatus: 'start',
      outputFileName: '01 Sentimental Kills.wav',
      alreadyExists: false,
    }],
  }

  const pendingConfirm = gov.confirmVirtualCueSplit([{ trackNumber: 1, title: 'Sentimental Kills', artist: '陈绮贞', startMs: 0, endMs: 249_000 }])
  await turn()
  // 此时慢速 getHealth 尚未返回，待处理列表必须已立刻清掉 t-cheer，防止误点第二次！
  assert.equal(gov.issuePage.value?.items.length, 0, '分轨成功后应在重建全库快照前立即从当前列表移除已完成项')
  assert.equal(gov.issuePage.value?.total, 0)
  assert.match(gov.actionNotice.value, /扫描新歌/)

  resolveSlowHealth()
  await pendingConfirm
})

test('Audit P1-1 & P1-4 & P2-7a: recognize-ingest-draft removed from Renderer IPC, Vue labels complete, catalog timeout extended', () => {
  const preloadIndex = fs.readFileSync(path.join(DESKTOP_ROOT, 'src/preload/index.ts'), 'utf8')
  const preloadApi = fs.readFileSync(path.join(DESKTOP_ROOT, 'src/preload/api.ts'), 'utf8')
  const mainIndex = fs.readFileSync(path.join(DESKTOP_ROOT, 'src/main/index.ts'), 'utf8')
  assert.equal(preloadIndex.includes('recognize-ingest-draft'), false, 'Preload 不得向 Renderer 暴露 recognize-ingest-draft')
  assert.equal(preloadIndex.includes('recognizeIngestDraft'), false, 'Preload 不得暴露 recognizeIngestDraft 方法')
  assert.equal(preloadApi.includes('recognizeIngestDraft'), false, 'Preload API 类型不得暴露 recognizeIngestDraft')
  assert.equal(mainIndex.includes('libraryGovernance:recognize-ingest-draft'), false, 'Main 不得注册面向 Renderer 的 libraryGovernance:recognize-ingest-draft')

  const workbenchVue = fs.readFileSync(
    path.join(DESKTOP_ROOT, 'src/renderer/src/components/views/ReleaseRecognitionWorkbench.vue'),
    'utf8',
  )
  assert.ok(workbenchVue.includes('mismatched_disc_log:'), 'ReleaseRecognitionWorkbench 应包含 mismatched_disc_log 翻译')
  assert.ok(workbenchVue.includes('cue_cross_sheet_same_source_conflict:'), 'ReleaseRecognitionWorkbench 应包含 cue_cross_sheet_same_source_conflict 翻译')

  const mobileHttps = fs.readFileSync(path.join(DESKTOP_ROOT, 'src/main/mobile-https-server.ts'), 'utf8')
  assert.ok(
    mobileHttps.includes("target.path.startsWith('/mobile/v1/one/catalog/')"),
    'mobile-https-server 应为 /mobile/v1/one/catalog/ 启用 60s 读超时',
  )
})

test('Audit P2-6: 主进程受限代取入库候选封面为 data: URI，拒绝非白名单/非图/超大响应，且保持严格 CSP', async () => {
  const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url === 'https://coverartarchive.org/release/abc/front-250') {
      return new Response(null, {
        status: 307,
        headers: { location: 'https://ia800100.us.archive.org/1/items/mbid-abc/front.jpg' },
      })
    }
    if (url === 'https://ia800100.us.archive.org/1/items/mbid-abc/front.jpg') {
      return new Response(fakeJpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } })
    }
    if (url === 'https://coverartarchive.org/release/evil-redirect/front-250') {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/pixel.jpg' },
      })
    }
    if (url === 'https://i.discogs.com/html-fake.jpg') {
      return new Response('<html>not-an-image</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    }
    if (url === 'https://i.discogs.com/too-large.jpg') {
      return new Response(Buffer.concat([fakeJpeg, Buffer.alloc(600 * 1024)]), { status: 200 })
    }
    return new Response(null, { status: 404 })
  }

  const okDataUrl = await fetchRecognitionArtworkDataUrl('https://coverartarchive.org/release/abc/front-250', mockFetch)
  assert.ok(okDataUrl?.startsWith('data:image/jpeg;base64,'), '允许的白名单跳转应转为 data:image/jpeg')

  assert.equal(await fetchRecognitionArtworkDataUrl('https://coverartarchive.org/release/evil-redirect/front-250', mockFetch), undefined)
  assert.equal(await fetchRecognitionArtworkDataUrl('https://i.discogs.com/html-fake.jpg', mockFetch), undefined)
  assert.equal(await fetchRecognitionArtworkDataUrl('https://i.discogs.com/too-large.jpg', mockFetch), undefined)
  assert.equal(await fetchRecognitionArtworkDataUrl('http://coverartarchive.org/insecure.jpg', mockFetch), undefined)
  assert.equal(await fetchRecognitionArtworkDataUrl('https://127.0.0.1/ssrf.jpg', mockFetch), undefined)

  const candA: LibraryGovernanceIngestRecognitionResult['candidates'][number] = {
    source: 'musicbrainz',
    evidenceTier: 'strong',
    method: 'barcode',
    externalReleaseId: 'rel-1',
    title: 'Album A',
    artist: 'Artist A',
    artworkUrl: 'https://coverartarchive.org/release/abc/front-250',
    trackCount: 1,
    score: 0.96,
    avgDurationDeltaMs: 0,
    maxDurationDeltaMs: 0,
    hardConflicts: [],
    alignments: [],
  }
  const candB: LibraryGovernanceIngestRecognitionResult['candidates'][number] = {
    source: 'discogs',
    evidenceTier: 'strong',
    method: 'barcode',
    externalReleaseId: 'rel-2',
    title: 'Album B',
    artist: 'Artist B',
    artworkUrl: 'https://i.discogs.com/html-fake.jpg',
    trackCount: 1,
    score: 0.7,
    avgDurationDeltaMs: 0,
    maxDurationDeltaMs: 0,
    hardConflicts: [],
    alignments: [],
  }
  const sampleResult: LibraryGovernanceIngestRecognitionResult = {
    state: 'exact_edition',
    method: 'barcode',
    confidence: 0.96,
    isCompilation: false,
    isClassical: false,
    conflictReasons: [],
    hardEvidenceSummary: {
      hasDiscId: false,
      barcodes: ['123'],
      catalogNumbers: [],
      labels: [],
      editionHints: [],
      ripLogCount: 0,
    },
    selected: candA,
    candidates: [candA, candB],
  }
  const hydrated = await hydrateIngestRecognitionArtwork(sampleResult, mockFetch)
  assert.ok(hydrated.selected?.artworkUrl?.startsWith('data:image/jpeg;base64,'))
  assert.ok(hydrated.candidates[0]?.artworkUrl?.startsWith('data:image/jpeg;base64,'))
  assert.equal(hydrated.candidates[1]?.artworkUrl, undefined, '非法/失败外链不得透传给 Renderer 触发 CSP 报错')

  const securityTs = fs.readFileSync(path.join(DESKTOP_ROOT, 'src/main/security.ts'), 'utf8')
  assert.ok(securityTs.includes("img-src 'self' blob: data: https://*.music.126.net"), '严格 CSP 不得放宽')
})

test('Audit P2-7b: mobile-one-port governance fingerprint catches undoBatch rollback via governance_revisions even when size and max updated_at stay unchanged', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousa-audit-p27b-'))
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }))
  const govDbPath = path.join(tmpDir, 'library-governance.v1.sqlite')
  const store = new LibraryGovernanceStore(govDbPath)
  t.after(() => store.close())

  // 1. 轨道 1 初始覆盖
  store.applyOverlayBatch({
    action: 'manual',
    title: 'init track 1',
    patches: [{ trackId: 'local:t1', title: 'Track 1 Original', artist: 'Artist', album: 'Album', confidence: 1, ruleSource: 'manual' }],
  })
  // 2. 轨道 1 被批量改写，记录批次 id 供后续撤回
  const batchToUndo = store.applyOverlayBatch({
    action: 'manual',
    title: 'edit track 1',
    patches: [{ trackId: 'local:t1', title: 'Track 1 Edited', artist: 'Artist', album: 'Album', confidence: 1, ruleSource: 'manual' }],
  }).batchId
  // 3. 轨道 2 在更晚时间写入覆盖，使 MAX(updated_at) 始终由 t2 决定
  store.applyOverlayBatch({
    action: 'manual',
    title: 'init track 2',
    patches: [{ trackId: 'local:t2', title: 'Track 2 Newer', artist: 'Artist', album: 'Album', confidence: 1, ruleSource: 'manual' }],
  })

  const beforeUndo = loadGovernanceVisibilityReadonly(tmpDir, null)
  assert.equal(beforeUndo.snapshot.metadataFallbackByTrackId.get('local:t1')?.title, 'Track 1 Edited')

  // 4. 撤回轨道 1 的批次：行数仍为 2，t1 的 updated_at 回到较早值，MAX(updated_at) 仍由 t2 决定！
  const undoRes = store.undoBatch(batchToUndo)
  assert.equal(undoRes.revertedCount, 1)

  // 传 null prevCache 绕过同毫秒 statKey，直接验证 fingerprint 本身是否变化
  const afterUndo = loadGovernanceVisibilityReadonly(tmpDir, null)
  assert.equal(afterUndo.snapshot.metadataFallbackByTrackId.get('local:t1')?.title, 'Track 1 Original')
  assert.equal(afterUndo.snapshot.metadataFallbackByTrackId.size, beforeUndo.snapshot.metadataFallbackByTrackId.size)
  assert.notEqual(
    afterUndo.snapshot.fingerprint,
    beforeUndo.snapshot.fingerprint,
    'undoBatch 回退旧覆盖行时，即便行数与最大 updated_at 未变，governance_revisions seq 递增也必须推进 fingerprint',
  )
})
