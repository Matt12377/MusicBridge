import { testElectronArguments } from '../scripts/test-keychain.mjs'
import { runStartupProcess } from '../scripts/startup-gate-process.mjs'
import { openCollectionView, selectModelPage } from './collection-navigation.js'
import { waitForCoreReady, waitForMainWindow } from './main-window.js'
import { connectLibraryReadFixtures } from './library-read-fixtures.js'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { AxeResults } from 'axe-core'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm, stat, writeFile, realpath, mkdir, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { roonTrackIdFromReference, type PlaybackSnapshot, type PlaybackStreamSnapshot } from '@music-bridge/contracts'
import { loseNextOutboxReceipt, verifyBackupRestoreWorkflow, verifyInactiveWindowRestore } from './task-066-workflows.js'

const desktopRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const electronEntry = path.join(desktopRoot, 'dist/main/index.js')
const require = createRequire(import.meta.url)
const axeSource = await readFile(require.resolve('axe-core/axe.min.js'), 'utf8')

function electronEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  const values: [string, string][] = []
  for (const [name, value] of Object.entries(environment)) {
    if (typeof value === 'string') values.push([name, value])
  }
  return Object.fromEntries(values)
}

let electronApp: ElectronApplication
let page: Page
let diagnosticDirectory: string
let diagnosticPath: string
let crashProbeCleanup: ReturnType<typeof runStartupProcess> | undefined
const syntheticScreenshotPath = process.env.MUSIC_BRIDGE_SCREENSHOT_PATH ?? path.join(os.tmpdir(), 'musicbridge-task-034-home.png')
const syntheticSettingsScreenshotPath = path.join(os.tmpdir(), 'musicbridge-task-034-settings.png')
const syntheticDailyScreenshotPath = path.join(os.tmpdir(), 'musicbridge-task-034-daily.png')
const syntheticSearchScreenshotPath = process.env.MUSIC_BRIDGE_SEARCH_SCREENSHOT_PATH ?? path.join(os.tmpdir(), 'musicbridge-v1-search.png')
const syntheticNowPlayingScreenshotPath = path.join(os.tmpdir(), 'musicbridge-task-037-now-playing.png')
const syntheticLyricsScreenshotPath = path.join(os.tmpdir(), 'musicbridge-task-037-lyrics-focus.png')
const syntheticControlsScreenshotPath = path.join(os.tmpdir(), 'musicbridge-task-037-controls.png')
const syntheticCoverUrl = 'https://p1.music.126.net/synthetic-cover.jpg'
const syntheticAvatarUrl = 'https://p1.music.126.net/synthetic-avatar.jpg'
const syntheticCoverSvg = `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800">
    <defs>
      <linearGradient id="cover" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#6b7cff"/>
        <stop offset="0.48" stop-color="#d568b7"/>
        <stop offset="1" stop-color="#f3a85f"/>
      </linearGradient>
      <filter id="soft"><feGaussianBlur stdDeviation="34"/></filter>
    </defs>
    <rect width="800" height="800" fill="#171b38"/>
    <circle cx="160" cy="180" r="230" fill="#7dd8ff" opacity=".85" filter="url(#soft)"/>
    <circle cx="620" cy="210" r="250" fill="#ff8cbd" opacity=".76" filter="url(#soft)"/>
    <circle cx="450" cy="680" r="290" fill="#ffbd73" opacity=".78" filter="url(#soft)"/>
    <rect x="88" y="88" width="624" height="624" rx="48" fill="url(#cover)" opacity=".62"/>
    <circle cx="400" cy="400" r="175" fill="none" stroke="#ffffff" stroke-opacity=".7" stroke-width="3"/>
    <circle cx="400" cy="400" r="28" fill="#ffffff" fill-opacity=".9"/>
  </svg>
`

function sourceButton(source: 'home' | 'roon-favorites') {
  return page.locator(`[data-sidebar-source="${source}"]`)
}

function sidebarSearch() {
  return page.getByRole('combobox', { name: '搜索歌曲、专辑或艺术家', exact: true })
}

async function waitForRestoredWindow(): Promise<void> {
  page = await waitForMainWindow(electronApp)
  await waitForCoreReady(page)
}

async function expandRecordingDetails(): Promise<void> {
  const details = page.locator('.extra-steps')
  if (!await details.evaluate(element => (element as HTMLDetailsElement).open)) await details.locator(':scope > summary').click()
}

/** 这些用例各自创建唯一的规划/布局；显式选定它们，不依赖生产页自动沿用最新版本。 */
async function selectFixtureRecordingContext(draftId: string, mode: 'direct' | 'prep', preparedId?: string): Promise<void> {
  const facts = await page.evaluate(async id => ({ plans: await window.musicBridge.listMediaPlans(id), versions: await window.musicBridge.listMasterVersions(id), preparations: await window.musicBridge.listPreparations(id) }), draftId)
  expect(facts.plans.plans).toHaveLength(1)
  expect(facts.versions.layouts).toHaveLength(1)
  const context = page.getByTestId('recording-next-step')
  const details = context.locator('.next-details')
  if (!await details.evaluate(element => (element as HTMLDetailsElement).open)) await details.locator(':scope > summary').click()
  const plan = context.getByRole('combobox', { name: '本次媒体规划', exact: true })
  await expect(plan).toBeEnabled(); await plan.selectOption(facts.plans.plans[0]!.id)
  const layout = context.getByRole('combobox', { name: '本次冻结布局', exact: true })
  await expect(layout).toBeEnabled(); await layout.selectOption(facts.versions.layouts[0]!.id)
  const processing = context.getByRole('combobox', { name: '本次处理路径', exact: true })
  await expect(processing).toBeEnabled(); await processing.selectOption(mode)
  if (mode === 'prep') {
    expect(facts.preparations.workspaces).toHaveLength(1)
    const workspace = context.getByRole('combobox', { name: '本次 Logic 工作区', exact: true })
    await expect(workspace).toBeEnabled(); await workspace.selectOption(facts.preparations.workspaces[0]!.id)
    if (preparedId) {
      const prepared = context.getByRole('combobox', { name: '本次 PREP 版本', exact: true })
      await expect(prepared).toBeEnabled(); await prepared.selectOption(preparedId)
    }
  }
}

test('六项修复：收藏封面与打开播放、专辑播放全部、零专辑过滤和玻璃布局', async () => {
  test.setTimeout(60_000)
  await reloadWithZones([{ zoneId: 'synthetic-zone', displayName: '合成播放设备', selected: true }])
  const cover = Array.from(await readFile(path.join(desktopRoot, '../../prototypes/sakura-glass/assets/cover-1.jpg')))
  const playback = await page.evaluate(() => window.musicBridge.getPlaybackState())
  await electronApp.evaluate(({ ipcMain }, input) => {
    const ref = (id: number) => `musicbridge-v2-entity-22222222-2222-4222-8222-${String(id).padStart(12, '0')}`
    const artworkReference = 'musicbridge-v2-image-22222222-2222-4222-8222-000000000001'
    const album = { reference: ref(1), kind: 'album', title: '收藏验收专辑', subtitle: '收藏验收艺人', artworkReference }
    const artist = { reference: ref(2), kind: 'artist', title: '收藏验收艺人', subtitle: '1 album', artworkReference }
    const tracks = Array.from({ length: 26 }, (_, i) => ({ reference: ref(i + 10), kind: 'track', title: `收藏歌曲 ${i + 1}`, artist: artist.title, album: album.title, trackNumber: i + 1, durationMs: 180000, artworkReference }))
    const records = [
      { kind: 'track', title: tracks[0]!.title, artist: artist.title, album: album.title, trackNumber: 1 },
      { kind: 'album', title: album.title, subtitle: artist.title },
      { kind: 'artist', title: artist.title },
    ].map((item, index) => ({ ...item, favoriteId: `33333333-3333-4333-8333-${String(index).padStart(12, '0')}`, createdAt: 1, updatedAt: 1 }))
    const calls: Array<{ reference: string; queue?: string[] }> = []
    ;(globalThis as typeof globalThis & { sixFixPlayCalls: typeof calls }).sixFixPlayCalls = calls
    for (const name of ['favorites:list', 'favorites:set', 'favorites:check', 'roon:library:albums', 'roon:library:artists', 'roon:library:search', 'roon:library:album', 'roon:library:artist', 'roon:library:image', 'roon:library:play']) ipcMain.removeHandler(name)
    const result = (items: unknown[], page: { offset: number; limit: number }) => ({ ...page, items: items.slice(page.offset, page.offset + page.limit), total: items.length, hasMore: page.offset + page.limit < items.length })
    ipcMain.handle('favorites:list', (_e, kind, page) => result(records.filter(x => x.kind === kind), page))
    ipcMain.handle('favorites:check', (_e, descriptor) => ({ favorite: records.some(x => x.kind === descriptor.kind && x.title === descriptor.title && x.subtitle === descriptor.subtitle) }))
    ipcMain.handle('favorites:set', (_e, descriptor) => { const index = records.findIndex(x => x.kind === descriptor.kind && x.title === descriptor.title); if (index >= 0) records.splice(index, 1); return { favorite: false } })
    ipcMain.handle('roon:library:albums', (_e, page) => result([album], page))
    ipcMain.handle('roon:library:artists', (_e, page) => result([artist, { ...artist, reference: ref(3), title: '零专辑艺人', subtitle: '0 albums', albumCount: 0 }, { ...artist, reference: ref(4), title: '未知专辑数艺人', subtitle: undefined }], page))
    ipcMain.handle('roon:library:search', (_e, _query, page, kind) => result(kind === 'album' ? [album] : kind === 'artist' ? [artist] : tracks, page))
    ipcMain.handle('roon:library:album', (_e, _ref, page) => result(tracks, page))
    ipcMain.handle('roon:library:artist', (_e, _ref, page) => result([album], page))
    ipcMain.handle('roon:library:image', () => ({ ok: true, value: { contentType: 'image/jpeg', body: Uint8Array.from(input.cover) } }))
    ipcMain.handle('roon:library:play', (_e, reference, _zone, queue) => { calls.push({ reference, queue }); return input.playback })
  }, { cover, playback })
  await page.locator('[data-sidebar-source="roon-favorites"]').click()
  await expect(page.getByRole('button', { name: '播放 收藏歌曲 1', exact: true })).toBeEnabled()
  await expect(page.locator('.favorite-entity-art img')).toBeVisible()
  await page.getByRole('button', { name: '播放 收藏歌曲 1', exact: true }).click()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { sixFixPlayCalls: unknown[] }).sixFixPlayCalls.length)).toBe(1)
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await page.locator('[data-sidebar-source="roon-favorites"]').click()
  await page.getByRole('tab', { name: '喜欢的专辑', exact: true }).click()
  await page.getByRole('button', { name: '打开 收藏验收专辑', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏验收专辑', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '♥ 已收藏', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '播放全部', exact: true }).click()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { sixFixPlayCalls: Array<{ queue?: string[] }> }).sixFixPlayCalls.at(-1)?.queue?.length)).toBe(26)
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await page.locator('[data-sidebar-source="roon-favorites"]').click()
  await page.getByRole('tab', { name: '喜欢的艺术家', exact: true }).click()
  await page.getByRole('button', { name: '打开 收藏验收艺人', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏验收艺人', exact: true })).toBeVisible()
  await page.locator('[aria-labelledby="roon-artist-heading"] .back-link').click()
  await expect(page.getByRole('heading', { name: '收藏', exact: true })).toBeVisible()
  const transparencyMedia = await page.context().newCDPSession(page)
  const originalTheme = await page.evaluate(() => document.documentElement.dataset.theme)
  const originalReducedTransparency = await page.evaluate(() => matchMedia('(prefers-reduced-transparency: reduce)').matches)
  try {
    await transparencyMedia.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'no-preference' }] })
    await expect.poll(() => page.evaluate(() => ({
      reduce: matchMedia('(prefers-reduced-transparency: reduce)').matches,
      normal: matchMedia('(prefers-reduced-transparency: no-preference)').matches,
    }))).toEqual({ reduce: false, normal: true })
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value }, theme)
      for (const width of [1980, 1440, 720]) {
        await page.setViewportSize({ width, height: 820 })
        // 截图须等待主题和侧栏宽度的有限 CSS 过渡结束，不能把中间帧当最终外观。
        await page.evaluate(async () => {
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          await Promise.all(document.getAnimations().filter(animation => animation.effect?.getComputedTiming().iterations !== Infinity).map(animation => animation.finished.catch(() => undefined)))
        })
        const layout = await page.evaluate(() => {
          const player = document.querySelector('.global-player')!, rect = player.getBoundingClientRect(), style = getComputedStyle(player)
          const children = [...player.querySelectorAll('button,input')].map(e => e.getBoundingClientRect())
          const center = (selector: string) => { const r = document.querySelector(selector)!.getBoundingClientRect(); return r.top + r.height / 2 }
          return { background: style.backgroundImage, blur: style.backdropFilter, padding: getComputedStyle(document.querySelector('[aria-labelledby="roon-favorites-heading"]')!).paddingBottom,
            art: document.querySelector('.favorite-entity-art')!.getBoundingClientRect().width,
            overflow: document.documentElement.scrollWidth > innerWidth,
            fits: children.every(r => r.left >= rect.left && r.right <= rect.right + 1 && r.top >= rect.top && r.bottom <= rect.bottom + 1),
            center: rect.top + rect.height / 2, trackCenter: center('.player-track'), metaCenter: center('.player-meta') }
        })
        expect(layout.background).toContain('linear-gradient(')
        const opacity = [...layout.background.matchAll(/rgba\([^)]+, ([\d.]+)\)/g)].map(match => Number(match[1]))
        expect(opacity.length).toBeGreaterThanOrEqual(2)
        expect(opacity.every(alpha => alpha > 0 && alpha < 0.7)).toBe(true)
        expect(layout.blur).toContain('blur(14px)')
        expect(layout.padding).toBe('24px'); expect(layout.art).toBeGreaterThanOrEqual(180)
        expect(layout.overflow).toBe(false); expect(layout.fits).toBe(true)
        if (width > 1350) { expect(Math.abs(layout.center - layout.trackCenter)).toBeLessThan(3); expect(Math.abs(layout.center - layout.metaCenter)).toBeLessThan(3) }
        await page.screenshot({ path: test.info().outputPath(`favorites-${theme}-${width}.png`) })
      }
    }
    await transparencyMedia.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] })
    await expect.poll(() => page.evaluate(() => ({
      reduce: matchMedia('(prefers-reduced-transparency: reduce)').matches,
      normal: matchMedia('(prefers-reduced-transparency: no-preference)').matches,
    }))).toEqual({ reduce: true, normal: false })
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value }, theme)
      await expect(page.locator('.global-player')).toHaveCSS('background-color', 'rgb(117, 124, 128)')
      await expect(page.locator('.global-player')).toHaveCSS('backdrop-filter', 'none')
    }
  } finally {
    if (!page.isClosed()) {
      await transparencyMedia.send('Emulation.setEmulatedMedia', { features: [] })
      await page.evaluate(value => {
        if (value === undefined) delete document.documentElement.dataset.theme
        else document.documentElement.dataset.theme = value
      }, originalTheme)
      await expect.poll(() => page.evaluate(() => matchMedia('(prefers-reduced-transparency: reduce)').matches)).toBe(originalReducedTransparency)
    }
    await transparencyMedia.detach().catch(() => undefined)
  }
  await page.getByRole('button', { name: '取消收藏 收藏验收艺人', exact: true }).click()
  await expect(page.getByRole('heading', { name: '还没有喜欢的艺术家', exact: true })).toBeVisible()
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  await page.getByRole('navigation', { name: '艺术家音乐库' }).getByRole('button', { name: 'Roon', exact: true }).click()
  await expect(page.locator('.roon-album-card')).toHaveCount(2)
  await expect(page.getByText('零专辑艺人', { exact: true })).toHaveCount(0)
  await expect(page.getByText('未知专辑数艺人', { exact: true })).toBeVisible()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await page.locator('.roon-album-card').first().click()
  await expect(page.locator('.roon-track-row')).toHaveCount(24)
  await page.locator('.content-scroll').evaluate(e => { e.scrollTop = e.scrollHeight })
  await page.getByRole('button', { name: '加载更多曲目', exact: true }).click()
  await expect(page.locator('.roon-track-row')).toHaveCount(26)
  await page.locator('.content-scroll').evaluate(e => { e.scrollTop = e.scrollHeight })
  const lastTrack = page.locator('.roon-track-row').last()
  await expect(lastTrack).toBeInViewport({ ratio: 1 })
  const clearance = await lastTrack.evaluate(row => {
    const player = document.querySelector('.global-player')!
    return { gap: player.getBoundingClientRect().top - row.getBoundingClientRect().bottom,
      reserved: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--mb-player-clearance')) }
  })
  expect(clearance.gap).toBeGreaterThanOrEqual(0)
  expect(clearance.gap).toBeLessThanOrEqual(clearance.reserved)
})

test('读取生命周期：实际页面离开取消原读取，返回使用新身份且拒绝旧结果', async () => {
  await reloadWithZones([{ zoneId: 'synthetic-zone', displayName: '合成播放设备', selected: true }])
  await electronApp.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, ...args: unknown[]) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const read = handlers.get('library:read')!, cancel = handlers.get('library:cancel-read')!
    const facts = { ids: [] as string[], cancelled: [] as string[], calls: 0, release: undefined as (() => void) | undefined }
    ;(globalThis as typeof globalThis & { readLifecycleFacts: typeof facts }).readLifecycleFacts = facts
    ipcMain.removeHandler('library:read')
    ipcMain.handle('library:read', (event, request: { id: string; command: string }) => {
      if (request.command === 'roon.library.albums') facts.ids.push(request.id)
      return read(event, request)
    })
    ipcMain.removeHandler('library:cancel-read')
    ipcMain.handle('library:cancel-read', (event, id: string) => {
      if (facts.ids.includes(id)) facts.cancelled.push(id)
      return cancel(event, id)
    })
    ipcMain.removeHandler('roon:library:albums')
    ipcMain.handle('roon:library:albums', (_event, page) => {
      const number = ++facts.calls
      const result = { ...page, total: 1, hasMore: false, items: [{
        reference: `musicbridge-v2-entity-22222222-2222-4222-8222-${String(number).padStart(12, '0')}`,
        kind: 'album', title: number === 1 ? '迟到的旧专辑' : '返回后的当前专辑',
      }] }
      return number === 1 ? new Promise(resolve => { facts.release = () => resolve(result) }) : result
    })
  })
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { readLifecycleFacts: { calls: number } }).readLifecycleFacts.calls)).toBe(1)
  await sourceButton('home').click()
  await expect(page.locator('#home-heading')).toBeVisible()
  await expect.poll(() => electronApp.evaluate(() => {
    const facts = (globalThis as typeof globalThis & { readLifecycleFacts: { ids: string[]; cancelled: string[] } }).readLifecycleFacts
    return facts.cancelled.includes(facts.ids[0]!)
  })).toBe(true)
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(page.getByText('返回后的当前专辑', { exact: true })).toBeVisible()
  const identities = await electronApp.evaluate(() => {
    const facts = (globalThis as typeof globalThis & { readLifecycleFacts: { ids: string[]; calls: number } }).readLifecycleFacts
    return { ids: facts.ids, calls: facts.calls }
  })
  expect(identities.calls).toBe(2)
  expect(identities.ids).toHaveLength(2)
  expect(identities.ids[1]).not.toBe(identities.ids[0])
  await electronApp.evaluate(async () => {
    (globalThis as typeof globalThis & { readLifecycleFacts: { release: () => void } }).readLifecycleFacts.release()
    await new Promise<void>(resolve => setImmediate(resolve))
  })
  await page.evaluate(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))) })
  await expect(page.getByText('迟到的旧专辑', { exact: true })).toHaveCount(0)
  await expect(page.getByText('返回后的当前专辑', { exact: true })).toBeVisible()
})

function settingsTab(label: string) {
  return page.getByRole('tablist', { name: '设置分类' }).getByRole('tab')
    .filter({ has: page.getByText(label, { exact: true }) })
}

async function openAccountSettings() {
  await page.locator('.music-sidebar').getByRole('button', { name: '打开设置', exact: true }).click()
  await expect(page.getByRole('heading', { name: '设置', exact: true }).first()).toBeVisible()
  const accountTab = settingsTab('账户')
  if (await accountTab.isVisible()) await accountTab.click()
}

async function openDiagnostics() {
  await page.locator('.music-sidebar').getByRole('button', { name: '打开设置', exact: true }).click()
  await settingsTab('高级').click()
  await page.getByRole('button', { name: '打开诊断', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Diagnostics', exact: true }).first()).toBeVisible()
}

interface ZoneFixture {
  zoneId: string
  displayName: string
  selected: boolean
  seekAllowed?: boolean
}

async function replaceZoneList(zones: readonly ZoneFixture[], delayMs = 0) {
  await electronApp.evaluate(({ ipcMain }, input) => {
    ipcMain.removeHandler('roon:list-zones')
    ipcMain.handle('roon:list-zones', async () => {
      if (input.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, input.delayMs))
      return { zones: input.zones }
    })
  }, { zones, delayMs })
}

async function installSyntheticLocalLyricsMatch() {
  await electronApp.evaluate(({ ipcMain }) => {
    let state: {
      status: 'needs-choice' | 'matched' | 'no-match'
      matchSessionId?: string
      candidates: Array<{ candidateId: string; title: string; artists: string[]; album: string; durationMs: number }>
      canRevoke: boolean
    } = {
      status: 'needs-choice',
      matchSessionId: 'session-0123456789abcdef',
      candidates: [
        { candidateId: 'candidate-0123456789abcdef', title: 'Synthetic Track 2', artists: ['Synthetic Artist'], album: 'Synthetic Album', durationMs: 210_000 },
        { candidateId: 'candidate-fedcba9876543210', title: 'Synthetic Track 2', artists: ['Synthetic Artist'], album: 'Synthetic Collection', durationMs: 212_000 },
      ],
      canRevoke: false,
    }
    for (const channel of ['lyrics:match:get', 'lyrics:match:select', 'lyrics:match:revoke']) ipcMain.removeHandler(channel)
    ipcMain.handle('lyrics:match:get', async () => state)
    ipcMain.handle('lyrics:match:select', async (_event, sessionId: unknown, candidateId: unknown) => {
      if (sessionId !== state.matchSessionId || !state.candidates.some((candidate) => candidate.candidateId === candidateId)) {
        throw new Error('Synthetic stale lyrics session')
      }
      state = { status: 'matched', candidates: [], canRevoke: true }
      return state
    })
    ipcMain.handle('lyrics:match:revoke', async () => {
      state = { status: 'no-match', candidates: [], canRevoke: false }
      return state
    })
  })
}

async function reloadWithZones(zones: readonly ZoneFixture[]) {
  await replaceZoneList(zones)
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
}

function playerZoneButton() {
  return page.locator('.player-zone-button')
}

function playerQualityButton() {
  return page.getByRole('button', { name: '选择下次播放音质' })
}

async function openPlayerZonePopover() {
  const button = playerZoneButton()
  await expect(button).toBeVisible()
  await button.click()
  const popover = page.getByRole('dialog', { name: '播放设备' })
  await expect(popover).toBeVisible()
  return popover
}

async function emitCoreEvent(
  event: 'core.ready' | 'roon.changed',
  roon: 'disconnected' | 'paired' | 'ready',
) {
  await electronApp.evaluate(({ BrowserWindow }, input) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send('core:event', {
      version: 1,
      event: input.event,
      payload: {
        state: {
          runtime: 'ready',
          roon: input.roon,
          provider: 'configured',
          activeStreamCount: 0,
          activePlaybackPresent: false,
        },
      },
    })
  }, { event, roon })
}

async function emitRemoteCoreEvent(status: 'ready' | 'stopping') {
  await electronApp.evaluate(({ BrowserWindow }, remoteStatus) => {
    BrowserWindow.getAllWindows()[0]?.webContents.send('remote-core:event', {
      mode: 'remote-core-development',
      status: remoteStatus,
      sshTarget: 'synthetic-core',
      localStreamPort: 38502,
      remoteStreamPort: 38512,
      remoteHealth: remoteStatus === 'ready' ? 'available' : 'unavailable',
      autoReconnect: true,
    })
  }, status)
}

async function resetZoneListCalls() {
  await electronApp.evaluate(() => {
    const runtime = globalThis as typeof globalThis & { zoneListCalls?: number }
    runtime.zoneListCalls = 0
  })
}

async function readZoneListCalls() {
  return electronApp.evaluate(() => {
    const runtime = globalThis as typeof globalThis & { zoneListCalls?: number }
    return runtime.zoneListCalls ?? 0
  })
}

test('Roon Display 歌词设置校验、来源显示与断连清词', async () => {
  await reloadWithZones([{ zoneId: 'synthetic-zone', displayName: '合成播放设备', selected: true }]);
  await electronApp.evaluate(({ ipcMain }) => {
    let state = { url: '', status: 'disabled' };
    ipcMain.removeHandler('lyrics:display:get');
    ipcMain.removeHandler('lyrics:display:configure');
    ipcMain.handle('lyrics:display:get', () => state);
    ipcMain.handle('lyrics:display:configure', (_event, url: string) => { state = { url, status: url ? 'connected' : 'disabled' }; return state; });
  });
  await page.getByRole('button', { name: '打开设置', exact: true }).click();
  await settingsTab('播放').click();
  const input = page.getByLabel('Web Display 地址', { exact: true });
  await input.fill('https://example.com/display/');
  await page.getByRole('button', { name: '保存并连接', exact: true }).click();
  await expect(page.locator('.roon-display-settings [role="alert"]')).toContainText('局域网');
  await input.fill('http://127.0.0.1:9330/display/');
  await page.getByRole('button', { name: '保存并连接', exact: true }).click();
  await expect(page.locator('.roon-display-settings [role="status"]')).toHaveText('已连接');
  for (const theme of ['light', 'dark'] as const) {
    await settingsTab('通用').click();
    await page.locator(`input[name="appearance-theme"][value="${theme}"]`).check();
    await settingsTab('播放').click();
    await page.locator('.roon-display-settings').screenshot({ path: test.info().outputPath(`roon-display-settings-${theme}.png`), animations: 'disabled' });
  }
  await page.getByRole('button', { name: '停用，恢复网易云匹配', exact: true }).click();
  await expect(page.locator('.roon-display-settings [role="status"]')).toHaveText('未启用');
  await sourceButton('home').click();
  await page.locator('.daily-recommendation-tile').and(page.getByRole('button', { name: '播放 Synthetic Track 1', exact: true })).click();
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible();
  await expect(page.locator('#listening-heading')).not.toContainText('还没有正在播放');
  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('musicbridge://'))!;
    window.webContents.send('core:event', { version: 1, event: 'lyrics.changed', payload: { state: {
      status: 'ready', source: 'roon-display', timingSource: 'roon-time', activeLineIndex: 1,
      lines: [{ startMs: 0, endMs: 5000, text: '合成 LRC 第一行' }, { startMs: 5000, text: '合成 LRC 当前行' }],
    } } });
  });
  await expect(page.getByText('歌词来源：Roon Web Display', { exact: true })).toBeVisible();
  await expect(page.locator('.lyrics-line.active')).toContainText('合成 LRC 当前行');
  await page.screenshot({ path: test.info().outputPath('roon-display-lyrics.png') });
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('musicbridge://'))!.webContents.send('core:event', {
      version: 1, event: 'lyrics.changed', payload: { state: { status: 'unavailable', source: 'roon-display', lines: [], activeLineIndex: -1, timingSource: 'static' } },
    });
  });
  await expect(page.getByText('合成 LRC 当前行', { exact: true })).toHaveCount(0);
  await expect(page.locator('.now-playing-lyrics')).toContainText('暂无歌词');
});

test.beforeEach(async () => {
  if (test.info().title.includes('固定原生构建')) test.skip(process.env.MUSIC_BRIDGE_NATIVE_GATE !== '1', '需要显式构建并核定的原生候选')
  diagnosticDirectory = await mkdtemp(path.join(os.tmpdir(), 'musicbridge-ui-diagnostics-'))
  if (test.info().title.includes('固定原生构建')) {
    await mkdir(test.info().outputDir, { recursive: true })
    await writeFile(test.info().outputPath('synthetic-user-data-path.txt'), await realpath(diagnosticDirectory))
  }
  diagnosticPath = path.join(diagnosticDirectory, 'diagnostics.json')
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    MUSIC_BRIDGE_UI_E2E: '1',
    MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory,
    MUSIC_BRIDGE_CORE_TEST_MODE: '1',
    MUSIC_BRIDGE_DIAGNOSTIC_EXPORT_PATH: diagnosticPath,
  }
  if (test.info().title.includes('V3 Logic 工作区')) environment.MUSIC_BRIDGE_UI_E2E_OFFLINE = '1'
  if (test.info().title.includes('资料不可用')) {
    environment.MUSIC_BRIDGE_SYNTHETIC_ACCOUNT_MODE = 'profile-unavailable'
  } else if (test.info().title.includes('登录过期')) {
    environment.MUSIC_BRIDGE_SYNTHETIC_ACCOUNT_MODE = 'expired'
  }
  delete environment.NETEASE_COOKIE
  delete environment.MUSIC_BRIDGE_BUNDLED_CONVERTER_GATE
  if (test.info().title.includes('固定原生构建')) environment.MUSIC_BRIDGE_BUNDLED_CONVERTER_GATE = '1'
  if ((test.info().title.includes('V3 Roon 关联闭环') || test.info().title.includes('V3 录音选曲') || test.info().title.includes('V3 分面') || test.info().title.includes('V3 母版') || test.info().title.includes('V3 Logic 工作区') || test.info().title.includes('V3 PREP') || test.info().title.includes('V3 执行资产'))) environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY = '1'
  electronApp = await electron.launch({
    args: testElectronArguments([electronEntry]),
    cwd: desktopRoot,
    env: electronEnvironment(environment),
  })
  page = await waitForMainWindow(electronApp)
  // 读取夹具包装正式处理器，必须等主窗口完成注册后安装。
  await waitForCoreReady(page)
  await connectLibraryReadFixtures(electronApp)
  const startupExceptions: string[] = []
  if (test.info().title.includes('V3 Logic 工作区')) {
    await mkdir(test.info().outputDir, { recursive: true })
    page.on('pageerror', error => startupExceptions.push(error.message))
    page.on('console', message => {
      if (message.type() !== 'error') return
      if (/^(?:ReferenceError|TypeError):/u.test(message.text())) startupExceptions.push(message.text())
      process.stdout.write(`J09_STARTUP_CONSOLE=${message.text()}\n`)
    })
    page.on('response', response => { if (response.status() >= 400) process.stdout.write(`J09_STARTUP_HTTP=${response.status()} ${response.url()}\n`) })
  }
  if (!test.info().title.includes('V3 Logic 工作区')) {
    await page.route(syntheticCoverUrl, async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: syntheticCoverSvg })
    })
    await page.route(syntheticAvatarUrl, async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: syntheticCoverSvg })
    })
  }
  await page.waitForLoadState('domcontentloaded')
  await expect(page).toHaveURL('musicbridge://app/index.html')
  if (test.info().title.includes('V3 Logic 工作区')) {
    await writeFile(test.info().outputPath('j09-before-reload.html'), await page.content())
    await writeFile(test.info().outputPath('j09-before-reload.json'), JSON.stringify({
      url: page.url(), body: await page.locator('body').innerText(),
      windows: await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => ({ id: window.id, url: window.webContents.getURL(), visible: window.isVisible() }))),
    }, null, 2))
  }
  await page.evaluate(() => {
    localStorage.removeItem('music-bridge.sidebar-expanded')
    localStorage.removeItem('musicbridge.qualityPreference')
    localStorage.removeItem('musicbridge.remoteCore.autoStart')
  })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await expect(page).toHaveURL('musicbridge://app/index.html')
  if (test.info().title.includes('V3 Logic 工作区')) {
    await writeFile(test.info().outputPath('j09-after-reload.html'), await page.content())
    await writeFile(test.info().outputPath('j09-after-reload.json'), JSON.stringify({
      url: page.url(), body: await page.locator('body').innerText(),
      windows: await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => ({ id: window.id, url: window.webContents.getURL(), visible: window.isVisible() }))),
    }, null, 2))
  }
  await expect(page.locator('#home-heading')).toBeVisible()
  expect(startupExceptions, '启动时的页面脚本错误').toEqual([])
})

test.afterEach(async () => {
  if (test.info().status === 'skipped') return
  const ownedProbe = crashProbeCleanup, ownedApp = electronApp
  crashProbeCleanup = undefined
  try {
    if (ownedProbe) await ownedProbe
  } finally {
    // 保留正文的首发UI错误；清理只等待本次自有进程，不把close当验收成功。
    if (ownedApp) await ownedApp.close()
  }
  if (test.info().title.includes('固定原生构建')) return // 显式 Gate 的隔离合成目录随测试产物保留，供打包应用核验。
  if (test.info().title.includes('V3 Logic 工作区')) {
    await writeFile(test.info().outputPath('synthetic-user-data-path.txt'), await realpath(diagnosticDirectory))
    return // J09 合成库、ZIP 原字节及失败恢复事实随外置证据保留，供冷启后审计。
  }
  await rm(diagnosticDirectory, { recursive: true, force: true })
})

test('Core 后连接时自动刷新 Zone 列表', async () => {
  await reloadWithZones([])
  await expect(page.getByRole('button', { name: '查看连接状态' })).toHaveCount(0)
  await emitCoreEvent('roon.changed', 'disconnected')
  await expect(playerZoneButton()).toContainText('Core 已断开')
  const zonePopover = await openPlayerZonePopover()
  await expect(zonePopover.getByText('Core 已断开', { exact: true })).toBeVisible()

  await replaceZoneList([{ zoneId: 'delayed-zone', displayName: 'Delayed Zone', selected: false }])
  await emitCoreEvent('roon.changed', 'paired')

  await expect(zonePopover.getByRole('button', { name: 'Delayed Zone', exact: true })).toBeVisible()
})

test('Remote Core ready 时自动刷新 Zone 列表', async () => {
  await reloadWithZones([])
  await emitCoreEvent('core.ready', 'ready')
  const zonePopover = await openPlayerZonePopover()
  await expect(zonePopover.getByText('没有可用播放设备', { exact: true })).toBeVisible()

  await replaceZoneList([{ zoneId: 'remote-zone', displayName: 'Remote Zone', selected: false }])
  await emitRemoteCoreEvent('ready')

  await expect(zonePopover.getByRole('button', { name: 'Remote Zone', exact: true })).toBeVisible()
})

test('Remote Core 停止时清空旧 Zone 并显示 Core 已断开', async () => {
  await reloadWithZones([
    { zoneId: 'remote-stale-zone', displayName: 'Remote Stale Zone', selected: true },
  ])

  const zoneButton = playerZoneButton()
  await expect(zoneButton).toContainText('Remote Stale Zone')
  await emitRemoteCoreEvent('stopping')

  await expect(zoneButton).toContainText('Core 已断开')
  const zonePopover = await openPlayerZonePopover()
  await expect(zonePopover.getByText('Core 已断开', { exact: true })).toBeVisible()
  await expect(zonePopover.getByText('Remote Stale Zone', { exact: true })).toHaveCount(0)
})

test('连续 Core 生命周期事件只触发一次 Zone 刷新', async () => {
  await electronApp.evaluate(({ ipcMain }) => {
    const runtime = globalThis as typeof globalThis & { zoneListCalls?: number }
    runtime.zoneListCalls = 0
    ipcMain.removeHandler('roon:list-zones')
    ipcMain.handle('roon:list-zones', () => {
      runtime.zoneListCalls = (runtime.zoneListCalls ?? 0) + 1
      return {
        zones: [{ zoneId: 'coalesced-zone', displayName: 'Coalesced Zone', selected: false }],
      }
    })
  })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await expect(playerZoneButton()).toBeVisible()
  await resetZoneListCalls()

  await electronApp.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    const state = {
      runtime: 'ready',
      roon: 'paired',
      provider: 'configured',
      activeStreamCount: 0,
      activePlaybackPresent: false,
    }
    window?.webContents.send('core:event', { version: 1, event: 'core.ready', payload: { state } })
    window?.webContents.send('core:event', { version: 1, event: 'roon.changed', payload: { state } })
    window?.webContents.send('core:event', { version: 1, event: 'roon.changed', payload: { state } })
  })
  await expect.poll(readZoneListCalls).toBe(1)
  const zonePopover = await openPlayerZonePopover()
  await expect(zonePopover.getByRole('button', {
    name: 'Coalesced Zone',
    exact: true,
  })).toBeVisible()
})

test('较旧的空 Zone 响应不会覆盖较新的设备列表', async () => {
  await reloadWithZones([])
  const zonePopover = await openPlayerZonePopover()
  await expect(zonePopover.getByText('没有可用播放设备', { exact: true })).toBeVisible()

  await electronApp.evaluate(({ ipcMain }) => {
    const runtime = globalThis as typeof globalThis & {
      zoneListCalls?: number
      releaseOlderZoneList?: () => void
      olderZoneListResolved?: boolean
    }
    runtime.zoneListCalls = 0
    runtime.olderZoneListResolved = false
    ipcMain.removeHandler('roon:list-zones')
    ipcMain.handle('roon:list-zones', async () => {
      runtime.zoneListCalls = (runtime.zoneListCalls ?? 0) + 1
      if (runtime.zoneListCalls === 1) {
        await new Promise<void>((resolve) => {
          runtime.releaseOlderZoneList = resolve
        })
        runtime.olderZoneListResolved = true
        return { zones: [] }
      }
      return {
        zones: [{ zoneId: 'latest-zone', displayName: 'Latest Zone', selected: false }],
      }
    })
  })

  await emitCoreEvent('core.ready', 'paired')
  await expect.poll(readZoneListCalls).toBe(1)
  await emitCoreEvent('roon.changed', 'ready')
  await expect.poll(readZoneListCalls).toBe(2)

  const latestZone = zonePopover.getByRole('button', { name: 'Latest Zone', exact: true })
  await expect(latestZone).toBeVisible()
  await electronApp.evaluate(() => {
    const runtime = globalThis as typeof globalThis & { releaseOlderZoneList?: () => void }
    runtime.releaseOlderZoneList?.()
  })
  await expect.poll(() => electronApp.evaluate(() => {
    const runtime = globalThis as typeof globalThis & { olderZoneListResolved?: boolean }
    return runtime.olderZoneListResolved ?? false
  })).toBe(true)
  await expect(latestZone).toBeVisible()
})

test('Roon 断连时立即清空陈旧 Zone 且不再读取设备', async () => {
  await electronApp.evaluate(({ ipcMain }) => {
    const runtime = globalThis as typeof globalThis & { zoneListCalls?: number }
    runtime.zoneListCalls = 0
    ipcMain.removeHandler('roon:list-zones')
    ipcMain.handle('roon:list-zones', () => {
      runtime.zoneListCalls = (runtime.zoneListCalls ?? 0) + 1
      return {
        zones: [{ zoneId: 'stale-zone', displayName: 'Stale Zone', selected: false }],
      }
    })
  })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  const zonePopover = await openPlayerZonePopover()
  await expect(zonePopover.getByRole('button', { name: 'Stale Zone', exact: true })).toBeVisible()
  await resetZoneListCalls()
  await emitCoreEvent('roon.changed', 'disconnected')
  await page.waitForTimeout(100)

  await expect(zonePopover.getByText('Core 已断开', { exact: true })).toBeVisible()
  await expect(zonePopover.getByText('Roon 未连接', { exact: true })).toBeVisible()
  expect(await readZoneListCalls()).toBe(0)
})

test('Core 已连接但 Zone 尚未返回时显示加载状态', async () => {
  await reloadWithZones([])
  const zonePopover = await openPlayerZonePopover()
  await expect(zonePopover.getByText('没有可用播放设备', { exact: true })).toBeVisible()

  await electronApp.evaluate(({ ipcMain }) => {
    const runtime = globalThis as typeof globalThis & { releaseLoadingZones?: () => void }
    ipcMain.removeHandler('roon:list-zones')
    ipcMain.handle('roon:list-zones', () => new Promise(resolve => {
      runtime.releaseLoadingZones = () => resolve({ zones: [{ zoneId: 'loading-zone', displayName: 'Loaded Zone', selected: false }] })
    }))
  })
  try {
    await emitCoreEvent('roon.changed', 'paired')
    await expect(zonePopover.getByText('正在读取播放设备', { exact: true })).toBeVisible()
  } finally {
    await electronApp.evaluate(() => { (globalThis as typeof globalThis & { releaseLoadingZones?: () => void }).releaseLoadingZones?.() })
  }
  await expect(zonePopover.getByRole('button', { name: 'Loaded Zone', exact: true })).toBeVisible()
})

test('Settings 与 Bottom Player 共享 Core 断连的 Zone 状态', async () => {
  await replaceZoneList([])
  await emitCoreEvent('roon.changed', 'disconnected')

  const zoneButton = playerZoneButton()
  await expect(zoneButton).toContainText('Core 已断开')
  await zoneButton.click()
  await expect(page.getByRole('dialog', { name: '播放设备' }).getByText('Core 已断开', {
    exact: true,
  })).toBeVisible()
  await page.keyboard.press('Escape')

  await openAccountSettings()
  await settingsTab('设备与连接').click()
  await expect(page.getByRole('tabpanel').getByRole('paragraph').filter({ hasText: /^Core 已断开$/u })).toBeVisible()
})

test('Settings 可手动刷新已连接 Core 的 Zone 列表', async () => {
  await reloadWithZones([])
  await openAccountSettings()
  await settingsTab('设备与连接').click()
  const roonPane = page.locator('.settings-pane:visible')
  await expect(roonPane.getByRole('paragraph').filter({ hasText: /^没有可用播放设备$/ })).toBeVisible()

  await replaceZoneList([{ zoneId: 'manual-zone', displayName: 'Manual Zone', selected: false }])
  await roonPane.getByRole('button', { name: '刷新设备', exact: true }).click()

  await expect(roonPane.getByLabel('当前设备', { exact: true }).getByRole('option', {
    name: 'Manual Zone',
    exact: true,
  })).toHaveCount(1)
  await expect(roonPane.getByRole('paragraph').filter({ hasText: /^尚未选择播放设备$/ })).toBeVisible()
})

test('v5 Home、设置 Footer、Settings、每日推荐和 Renderer isolation', async ({}, testInfo) => {
  const crashEnvironment: NodeJS.ProcessEnv = {
    ...process.env,
    MUSIC_BRIDGE_UI_E2E: '1',
    MUSIC_BRIDGE_STARTUP_TEST: '1',
    MUSIC_BRIDGE_CORE_TEST_MODE: '1',
    MUSIC_BRIDGE_CORE_CRASH_GATE: '1',
  }
  const crashUserDataDirectory = await mkdtemp(
    path.join(os.tmpdir(), 'musicbridge-task036-startup-'),
  )
  crashEnvironment.MUSIC_BRIDGE_STARTUP_USER_DATA_DIR = crashUserDataDirectory
  delete crashEnvironment.NETEASE_COOKIE
  const crashCaptureDirectory = await mkdtemp(path.join(os.tmpdir(), 'musicbridge-task036-crash-capture-'))
  // 探针仅核Core生命周期；提前spawn并私有捕获完整输出，末尾仍等真实stdio关闭。
  const crashFlight = runStartupProcess(require('electron') as string, testElectronArguments([electronEntry]), {
    cwd: desktopRoot, env: crashEnvironment, expectedMarker: 'CORE_CRASH_GATE_PASS', rawCaptureDirectory: crashCaptureDirectory,
  })
  // UI主体先失败也要等探针关闭并附上原输出；不把exit代替stdio close。
  crashProbeCleanup = crashFlight.then(async result => {
    for (const name of ['stdout.log', 'stderr.log', 'capture.json']) {
      const file = path.join(crashCaptureDirectory, name)
      if (await stat(file).then(() => true, () => false)) await testInfo.attach('synthetic-core-crash-' + name, { path: file, contentType: name.endsWith('.json') ? 'application/json' : 'text/plain' })
    }
    return result
  })
  expect(await electronApp.evaluate(({ app }) => app.getName())).toBe('Music Bridge for Roon')
  await expect(page.getByRole('navigation', { name: '音乐来源' })).toBeVisible()
  await expect(page.getByRole('button', { name: '查看连接状态' })).toHaveCount(0)
  await expect(page.locator('.topbar')).toHaveCount(0)
  await expect(page.locator('[data-ui-reference="simple-music-player-2"]')).toBeVisible()
  await expect(page.getByRole('region', { name: '每日推荐' })).toBeVisible()
  await expect(page.locator('.daily-recommendation-tile')).toHaveCount(5)
  await expect.poll(() => page.locator('.daily-recommendation-art img').first().evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.locator('.sidebar-settings-footer')).toBeVisible()
  await expect(page.locator('.sidebar-settings-footer').getByRole('button', { name: '打开设置', exact: true })).toContainText('设置')
  await expect(page.locator('.sidebar-settings-footer img')).toHaveCount(0)
  await expect(page.locator('.global-player')).toBeVisible()
  const themeTokens = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement)
    return {
      background: styles.getPropertyValue('--mb-bg-deep').trim(),
      accent: styles.getPropertyValue('--mb-accent').trim(),
    }
  })
  expect(themeTokens).toEqual({ background: '#f2edf1', accent: '#a84c72' })
  await expect(sourceButton('home')).toHaveAttribute('aria-current', 'page')
  await expect(sourceButton('roon-favorites')).toHaveAccessibleName('收藏')
  await expect(page.getByRole('region', { name: '歌单', exact: true })).toBeVisible()
  await expect(page.getByRole('navigation', { name: '音乐来源' }).getByRole('button', { name: /Synthetic Playlist/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Synthetic Zone|选择播放设备/ })).toBeVisible()
  await expect(page.getByRole('button', { name: '播放当前歌曲' })).toBeDisabled()
  await page.locator('.daily-recommendation-tile').and(page.getByRole('button', { name: '播放 Synthetic Track 1', exact: true })).click()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await playerQualityButton().click()
  const qualityPopover = page.getByRole('dialog', { name: '下次播放音质' })
  await expect(qualityPopover).toBeVisible()
  await expect(qualityPopover.getByRole('listbox', { name: '可选音质' })).toBeVisible()
  await expect(qualityPopover.getByRole('option', { selected: true })).toContainText('自动')
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await playerQualityButton().click()
  await expect(qualityPopover.getByRole('option', { selected: true })).toContainText('Hi-Res')
  await page.keyboard.press('Escape')
  await openAccountSettings()
  await expect(settingsTab('账户')).toBeVisible()
  await expect(settingsTab('播放')).toBeVisible()
  await expect(settingsTab('设备与连接')).toBeVisible()
  await expect(settingsTab('通用')).toBeVisible()
  await expect(settingsTab('高级')).toBeVisible()
  for (const category of ['通用', '音乐库', '播放', '设备与连接', '账户', '高级']) {
    await settingsTab(category).click()
    await expect(page.locator('.settings-pane:visible')).toHaveCount(1)
    await page.screenshot({ path: path.join(os.tmpdir(), 'musicbridge-v1-settings-' + category + '.png') })
  }
  await settingsTab('播放').click()
  await expect(page.locator('#quality-select')).toHaveValue('hires')
  await page.locator('#quality-select').selectOption('standard')
  await playerQualityButton().click()
  await expect(qualityPopover.getByRole('option', { selected: true })).toContainText('Standard')
  await page.keyboard.press('Escape')
  await sourceButton('home').click()
  for (const name of ['Home', 'Search', 'Library', 'Now Playing', 'Queue', 'Settings', 'Diagnostics']) {
    await expect(page.getByRole('navigation', { name: '音乐来源' }).getByRole('button', { name, exact: true })).toHaveCount(0)
  }
  await page.screenshot({ path: syntheticScreenshotPath })
  expect((await stat(syntheticScreenshotPath)).size).toBeGreaterThan(20_000)

  await page.getByRole('button', { name: '查看全部 →' }).first().click()
  await expect(page.getByRole('heading', { name: '每日推荐', exact: true }).last()).toBeVisible()
  await expect(page.getByRole('table', { name: '歌曲列表' })).toBeVisible()
  await expect.poll(() => page.locator('.track-art img').first().evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.getByRole('button', { name: '返回主页' })).toBeVisible()
  await page.getByRole('button', { name: '返回主页' }).click()
  await expect(page.locator('#home-heading')).toBeVisible()
  await page.screenshot({ path: syntheticDailyScreenshotPath })
  expect((await stat(syntheticDailyScreenshotPath)).size).toBeGreaterThan(20_000)

  await sourceButton('home').click()
  await page.getByRole('button', { name: /^播放 Synthetic Track 1(?: · .+)?$/ }).first().click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect(page.locator('.now-playing-lyrics')).toBeVisible()
  await expect(page.getByRole('progressbar', { name: '播放进度' })).toBeVisible()
  await expect(page.locator('.now-playing-quality-next')).toHaveCount(0)
  const nowPlayingQualityButton = page.getByRole('button', { name: /来源返回音质/ })
  await expect(nowPlayingQualityButton).toBeVisible()
  await expect(nowPlayingQualityButton).toContainText('Standard')
  await nowPlayingQualityButton.click()
  await expect(page.locator('.now-playing-fullscreen [aria-label="音质证据详情"]').getByText('Roon 实际输入、处理与输出：未知', { exact: true })).toBeVisible()
  await expect(page.locator('.now-playing-quality-menu')).toHaveCount(0)
  await expect(nowPlayingQualityButton).toContainText(/1,411 kbps|1411 kbps/)
  await expect(page.locator('.now-playing-progress')).toBeVisible()
  await expect(page.locator('.music-sidebar')).toHaveCount(0)
  await expect(page.locator('.topbar')).toHaveCount(0)
  await expect(page.locator('.global-player')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '退出全屏播放' })).toBeVisible()
  await page.screenshot({ path: syntheticNowPlayingScreenshotPath })
  const normalTransportBounds = await page.locator('.transport-controls').boundingBox()
  const normalViewportHeight = await page.evaluate(() => window.innerHeight)
  expect(normalTransportBounds).not.toBeNull()
  expect(normalTransportBounds!.y + normalTransportBounds!.height).toBeLessThanOrEqual(normalViewportHeight + 1)
  expect((await stat(syntheticNowPlayingScreenshotPath)).size).toBeGreaterThan(20_000)
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await expect(page.locator('.global-player')).toBeVisible()
  await page.getByRole('button', { name: '暂停', exact: true }).last().click()
  await page.getByRole('button', { name: '恢复播放', exact: true }).last().click()
  await expect(page.getByRole('button', { name: '暂停', exact: true }).last()).toBeVisible()
  await page.getByRole('button', { name: '打开正在播放' }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await page.getByRole('button', { name: '暂停', exact: true }).last().click()
  await sourceButton('home').click()
  await page.getByRole('button', { name: '播放全部', exact: true }).first().click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await page.getByRole('button', { name: '打开播放队列' }).click()
  await expect(page.getByText('12 首').last()).toBeVisible()
  await page.getByRole('button', { name: '打开正在播放' }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await page.getByRole('button', { name: '暂停', exact: true }).last().click()
  await sourceButton('home').click()

  for (const [width, expectedColumns] of [[720, 3], [1024, 5], [1280, 5], [1600, 5], [1920, 5]] as const) {
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(() => page.locator('.daily-recommendation-grid').evaluate((grid) => {
      return getComputedStyle(grid).gridTemplateColumns.split(' ').length
    })).toBe(expectedColumns)
  }
  await page.setViewportSize({ width: 1440, height: 900 })

  for (const width of [1280, 1440, 1728, 2048]) {
    await page.setViewportSize({ width, height: 900 })
    await page.screenshot({ path: path.join(os.tmpdir(), `musicbridge-v1-home-${width}.png`) })
  }
  await page.setViewportSize({ width: 1440, height: 900 })

  await openAccountSettings()
  await settingsTab('高级').click()
  await page.locator('summary').filter({ hasText: 'SSH 回退' }).click()
  await expect(page.locator('[data-remote-core-settings]')).toBeVisible()
  await expect(page.locator('[data-remote-core-settings]')).toContainText('SSH 不会在启动时自动启用')
  await expect(page.getByRole('button', { name: '启用 SSH 回退', exact: true })).toBeVisible()
  await settingsTab('账户').click()
  await expect(page.locator('.account-settings-hero')).toContainText('Synthetic Listener')
  await expect(page.locator('.account-settings-copy').getByText('已连接', { exact: true })).toBeVisible()
  await expect.poll(() => page.locator('.account-settings-avatar img').evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await page.screenshot({ path: syntheticSettingsScreenshotPath })
  expect((await stat(syntheticSettingsScreenshotPath)).size).toBeGreaterThan(20_000)
  await page.getByRole('button', { name: '刷新账户' }).click()
  await expect(page.locator('.account-settings-copy').getByText('已连接', { exact: true })).toBeVisible()

  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: '退出登录' }).click()
  await expect(page.getByRole('button', { name: '扫码登录' })).toBeVisible()
  await page.getByRole('button', { name: '扫码登录' }).click()
  await expect(page.getByText('请使用网易云音乐扫码确认')).toBeVisible()
  await expect
    .poll(
      () =>
        page.locator('img[alt="网易云登录二维码"]').evaluate((image) => {
          return (image as HTMLImageElement).naturalWidth
        }),
      { message: 'Provider 登录二维码必须是浏览器可解码的图片' },
    )
    .toBeGreaterThan(0)
  await page.getByRole('button', { name: '取消' }).click()
  await expect(page.getByRole('button', { name: '扫码登录' })).toBeVisible()
  await sourceButton('home').click()
  await expect(page.getByRole('region', { name: '每日推荐' })).toContainText('需要网易云登录')

  await page.locator('.music-sidebar').getByRole('button', { name: '打开设置', exact: true }).click()
  await settingsTab('设备与连接').click()
  await expect(page.locator('#settings-pane-roon .settings-status-pill')).toContainText('已连接')

  await sidebarSearch().focus()
  await page.keyboard.press('Meta+L')
  await expect(sidebarSearch()).toBeFocused()

  await openDiagnostics()
  await page.getByRole('button', { name: '导出诊断文件' }).click()
  await expect(page.getByText('诊断文件已导出，仅包含脱敏运行信息。')).toBeVisible()
  const report = JSON.parse(await readFile(diagnosticPath, 'utf8')) as {
    schemaVersion?: number
  }
  expect(report.schemaVersion).toBe(1)
  expect((await stat(diagnosticPath)).mode & 0o777).toBe(0o600)
  expect(await readFile(diagnosticPath, 'utf8')).not.toMatch(
    /NETEASE_COOKIE|MUSIC_U|__csrf|Cookie|Authorization|Bearer|https?:\/\/|[?&][A-Za-z0-9_-]+=/i,
  )

  expect(await page.evaluate(() => ({ process: typeof (globalThis as { process?: unknown }).process, require: typeof (globalThis as { require?: unknown }).require }))).toEqual({ process: 'undefined', require: 'undefined' })
  expect(await page.evaluate(() => window.open('https://example.invalid'))).toBeNull()

  const crashResult = await crashProbeCleanup
  expect(crashResult, '双崩溃只重启一次且须成功关闭；测试目录保留为证据').toMatchObject({
    failure: null, markerSeen: true, closed: true, code: 0, signal: null,
  })
})

test('合成 Profile 资料不可用但登录仍有效', async () => {
  await expect(page.getByRole('button', { name: '打开设置' })).toBeVisible()
  await expect(page.getByRole('region', { name: '每日推荐' })).toContainText('每日推荐')
  await expect(page.locator('.daily-recommendation-tile')).toHaveCount(5)

  await openAccountSettings()
  await expect(page.getByText('资料暂不可用')).toBeVisible()
  await expect(page.getByText('登录仍然有效')).toBeVisible()
  await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible()
  await page.getByRole('button', { name: '刷新账户' }).click()
  await expect(page.getByText('资料暂不可用')).toBeVisible()
})

test('合成登录过期后清空账户与每日推荐', async () => {
  const dailyRecommendations = page.getByRole('region', { name: '每日推荐' })
  await expect(dailyRecommendations.getByRole('button', { name: '打开设置', exact: true })).toBeVisible()
  await expect(dailyRecommendations).toContainText('需要网易云登录')

  await openAccountSettings()
  await expect(page.locator('.settings-view').getByText('登录已过期')).toBeVisible()
  await expect(page.getByRole('button', { name: '重新扫码' })).toBeVisible()
  await page.getByRole('button', { name: '重新扫码' }).click()
  await expect(page.getByText('请使用网易云音乐扫码确认')).toBeVisible()
})

test('search, library pagination, playlist detail, queue controls and lyrics states', async () => {
  const search = sidebarSearch()
  await search.fill('synthetic')
  await search.press('Enter')
  await expect(page.getByText('Synthetic Track 1', { exact: true })).toBeVisible()
  const searchView = page.getByRole('region', { name: '搜索结果', exact: true })
  await expect(searchView.getByRole('heading', { name: '艺术家', exact: true })).toBeVisible()
  await expect(searchView.getByRole('heading', { name: '歌曲', exact: true })).toBeVisible()
  await expect(searchView.getByRole('heading', { name: '专辑', exact: true })).toBeVisible()
  await expect(searchView.getByText('歌单', { exact: true })).toHaveCount(0)
  await searchView.getByRole('button', { name: /^打开 .+ 的艺术家详情$/u }).first().click()
  await expect(searchView.locator('.catalog-detail-hero .section-kicker').filter({ hasText: /艺术家$/u })).toBeVisible()
  await expect(searchView.getByRole('table', { name: '歌曲列表' })).toBeVisible()
  await searchView.getByRole('button', { name: /返回搜索结果/u }).click()
  await expect(searchView.getByRole('heading', { name: '艺术家', exact: true })).toBeVisible()
  await searchView.locator('button.catalog-album-card').first().click()
  await expect(searchView.locator('.catalog-detail-hero .section-kicker').filter({ hasText: /专辑$/u })).toBeVisible()
  await searchView.getByRole('button', { name: /返回搜索结果/u }).click()
  for (const query of ['青花瓷', '周杰伦', '张学友']) {
    await search.fill(query)
    await search.press('Enter')
    await expect(searchView.getByRole('heading', { name: '艺术家', exact: true })).toBeVisible()
    await expect(searchView.getByRole('heading', { name: '专辑', exact: true })).toBeVisible()
  }
  await search.fill('无结果字符串')
  await search.press('Enter')
  await expect(searchView.getByText('没有可显示的艺术家', { exact: true })).toBeVisible()
  await expect(searchView.getByText('没有可显示的专辑', { exact: true })).toBeVisible()
  await search.fill('synthetic')
  await search.press('Enter')
  await expect(page.getByText('Synthetic Track 1', { exact: true })).toBeVisible()
  await expect(searchView.locator('.track-row .track-art').first()).toBeVisible()
  await expect.poll(async () => searchView.locator('.catalog-result-section h3').allTextContents()).toEqual(['艺术家', '专辑', '歌曲'])
  await page.screenshot({ path: syntheticSearchScreenshotPath })
  expect((await stat(syntheticSearchScreenshotPath)).size).toBeGreaterThan(20_000)
  await expect(searchView.locator('.track-row')).toHaveCount(6)
  await searchView.getByRole('navigation', { name: '搜索分类' }).getByRole('button', { name: '歌曲', exact: true }).click()
  const searchTrack21 = page.getByText('Synthetic Track 21', { exact: true })
  await searchView.getByRole('button', { name: '加载更多网易云歌曲', exact: true }).click()
  await expect(searchTrack21).toBeVisible()
  await search.fill('另一首歌')
  await search.press('Enter')
  await expect.poll(() => page.locator('.content-scroll').evaluate((element) => element.scrollTop)).toBe(0)

  await page.keyboard.press('Meta+2')
  await expect(page.getByText('Synthetic Track 1', { exact: true })).toBeVisible()
  await page.keyboard.press('Meta+3')
  const playlistRow = page.getByRole('navigation', { name: '音乐来源' }).getByRole('button', { name: /Synthetic Playlist/ })
  await expect(playlistRow).toBeVisible()
  await playlistRow.click()
  await expect(page.getByRole('heading', { name: 'Synthetic Playlist', exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: '加载更多歌曲' })).toBeVisible()
  const playlistView = page.locator('.view-playlist')
  const playlistScrollTop = await page.locator('.content-scroll').evaluate((element) => {
    element.scrollTop = 240
    return element.scrollTop
  })
  await playlistView.getByRole('button', { name: /^播放 Synthetic Track 1(?: · .+)?$/ }).click()
  await expect(page.locator('.now-playing-fullscreen')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Synthetic Playlist', exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '打开正在播放' }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await expect.poll(() => page.locator('.content-scroll').evaluate((element) => element.scrollTop)).toBe(playlistScrollTop)

  await search.fill('synthetic')
  await search.press('Enter')
  await searchView.getByRole('navigation', { name: '搜索分类' }).getByRole('button', { name: '歌曲', exact: true }).click()
  await expect(searchView.getByRole('table', { name: '歌曲列表' }).getByText('Synthetic Track 1', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^播放 Synthetic Track 1(?: · .+)?$/ }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect(page.locator('.app-shell.is-now-playing .album-ambient-cover')).toBeVisible()
  await expect(page.locator('.app-shell.is-now-playing .album-ambient-cover')).toHaveCSS('animation-name', 'none')
  await expect.poll(() => page.locator('.now-playing-art img').evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.locator('.now-playing-lyrics')).toContainText('暂无歌词')
  await expect(page.locator('.global-player')).toHaveCount(0)
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await expect(page.locator('.global-player')).toBeVisible()
  await page.getByRole('button', { name: '打开播放队列' }).click()
  const queueInspector = page.getByRole('complementary', { name: '播放队列检查器' })
  await expect(queueInspector.getByText('119 首', { exact: true })).toBeVisible()
  await expect(queueInspector.getByRole('button', { name: /02 Synthetic Track 2 封面/u })).toBeVisible()
  await page.getByRole('button', { name: '关闭播放检查器' }).click()
  await page.getByRole('button', { name: '打开正在播放' }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await search.fill('synthetic')
  await search.press('Enter')
  await searchView.getByRole('navigation', { name: '搜索分类' }).getByRole('button', { name: '歌曲', exact: true }).click()
  await page.getByRole('button', { name: /^播放 Synthetic Track 2(?: · .+)?$/ }).click()
  await expect(page.getByText('Midnight finds us wide awake', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()

  await openAccountSettings()
  await settingsTab('播放').click()
  await page.locator('#quality-select').selectOption('hires')
  await search.fill('synthetic')
  await search.press('Enter')
  await searchView.getByRole('navigation', { name: '搜索分类' }).getByRole('button', { name: '歌曲', exact: true }).click()
  await page.getByRole('button', { name: /^播放 Synthetic Track 1(?: · .+)?$/ }).click()
  await expect(page.locator('.now-playing-quality-next')).toHaveCount(0)
  const actualQualityButton = page.getByRole('button', { name: /来源返回音质/ })
  await expect(actualQualityButton).toContainText('Lossless')
  await expect(actualQualityButton).not.toContainText('Hi-Res')
  await actualQualityButton.click()
  await expect(page.locator('.now-playing-fullscreen [aria-label="音质证据详情"]').getByText('Roon 实际输入、处理与输出：未知', { exact: true })).toBeVisible()
  await expect(actualQualityButton).toContainText(/1,411 kbps|1411 kbps/)
  await page.waitForTimeout(1_500)
  await expect(actualQualityButton).toContainText(/1,411 kbps|1411 kbps/)
  await expect(page.getByText(/请求质量已被安全降级/)).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()

  await search.fill('synthetic')
  await search.press('Enter')
  await searchView.getByRole('navigation', { name: '搜索分类' }).getByRole('button', { name: '歌曲', exact: true }).click()
  await expect(page.getByText('Synthetic Track 2', { exact: true }).last()).toBeVisible()
  await page.getByRole('button', { name: '打开 Synthetic Track 2 的更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '加入队列' }).click()
  await expect(page.getByRole('status')).toContainText('已加入播放队列')
  await expect(page.locator('.now-playing-fullscreen')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'synthetic', exact: true }).last()).toBeVisible()
  await expect(page.getByRole('button', { name: '下一首', exact: true }).last()).toBeEnabled()
  await page.getByRole('button', { name: '下一首', exact: true }).last().click()
  await expect(page.getByText('Synthetic Track 2', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '上一首', exact: true }).last().click()
  await expect(page.getByText('Synthetic Track 1', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '暂停', exact: true }).last().click()
  await expect(page.getByRole('button', { name: '恢复播放', exact: true }).last()).toBeVisible()
  await expect(page.locator('.app-shell.is-now-playing .album-ambient-cover')).toHaveCount(0)
})

test('TASK-037 Now Playing geometry, real queue names and full collection loading', async () => {
  const search = sidebarSearch()
  await search.fill('synthetic')
  await search.press('Enter')
  await expect(page.getByText('Synthetic Track 1', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^播放 Synthetic Track 1(?: · .+)?$/ }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()

  for (const viewport of [
    { width: 960, height: 640 },
    { width: 1440, height: 900 },
    { width: 2048, height: 1152 },
  ]) {
    await page.setViewportSize(viewport)
    const geometry = await page.evaluate(() => {
      const art = document.querySelector<HTMLElement>('.now-playing-art')?.getBoundingClientRect()
      const lyrics = document.querySelector<HTMLElement>('.now-playing-lyrics')?.getBoundingClientRect()
      const stage = document.querySelector<HTMLElement>('.now-playing-stage')?.getBoundingClientRect()
      if (!art || !lyrics || !stage) throw new Error('Now Playing geometry nodes are missing')
      const overlap = !(art.right <= lyrics.left || lyrics.right <= art.left || art.bottom <= lyrics.top || lyrics.bottom <= art.top)
      return {
        art: { width: art.width, height: art.height, left: art.left, right: art.right, top: art.top, bottom: art.bottom },
        lyrics: { width: lyrics.width, height: lyrics.height, left: lyrics.left, right: lyrics.right, top: lyrics.top, bottom: lyrics.bottom, rightInset: window.innerWidth - lyrics.right },
        stage: { left: stage.left, right: stage.right },
        overlap,
        horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
      }
    })
    expect(geometry.art.width).toBeGreaterThan(0)
    expect(geometry.art.height).toBeGreaterThan(0)
    expect(geometry.lyrics.width).toBeGreaterThan(0)
    expect(geometry.lyrics.bottom).toBeGreaterThan(0)
    expect(geometry.lyrics.top).toBeLessThan(viewport.height)
    expect(geometry.lyrics.rightInset).toBeGreaterThanOrEqual(11)
    expect(geometry.lyrics.rightInset).toBeLessThanOrEqual(13)
    expect(geometry.overlap).toBe(false)
    expect(geometry.horizontalOverflow).toBeLessThanOrEqual(1)
    expect(geometry.stage.right).toBeLessThanOrEqual(viewport.width + 1)
    if (viewport.width >= 1440) {
      expect(geometry.art.width).toBeGreaterThanOrEqual(360)
      expect(geometry.art.width).toBeLessThanOrEqual(500)
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  const songResults = page.locator('.catalog-result-section').filter({ has: page.getByRole('heading', { name: '歌曲', exact: true }) })
  await songResults.getByRole('button', { name: '查看全部 →', exact: true }).click()
  await expect(songResults.getByRole('table', { name: '歌曲列表' })).toBeVisible()
  await songResults.getByRole('button', { name: '打开 Synthetic Track 2 的更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '加入队列' }).click()
  await expect(page.getByRole('status')).toContainText('已加入播放队列')
  await page.getByRole('button', { name: '打开播放队列' }).click()
  await expect(page.getByText('队列歌曲')).toHaveCount(0)
  await expect(page.getByText('Synthetic Track 2', { exact: true }).last()).toBeVisible()
  await expect(page.getByText('Synthetic Artist · Synthetic Album', { exact: true }).last()).toBeVisible()
  await page.getByRole('button', { name: '关闭播放检查器' }).click()

  await page.keyboard.press('Meta+3')
  const playlistRow = page.getByRole('navigation', { name: '音乐来源' }).getByRole('button', { name: /Synthetic Playlist/ })
  await playlistRow.click()
  await expect(page.getByRole('heading', { name: 'Synthetic Playlist', exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '播放全部', exact: true }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await page.getByRole('button', { name: '打开播放队列' }).click()
  await expect(page.getByText('119 首', { exact: true })).toBeVisible()
  await expect(page.getByText('Synthetic Track 120', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '关闭播放检查器' }).click()

  await page.keyboard.press('Meta+2')
  await expect(page.getByRole('table', { name: '歌曲列表' }).getByText('Synthetic Track 1', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '加载更多歌曲' }).click()
  await expect(page.getByText('Synthetic Track 21', { exact: true })).toBeVisible()
  await expect(page.getByRole('table', { name: '歌曲列表' }).getByText('Synthetic Track 1', { exact: true })).toBeVisible()
})

test('Now Playing 歌词保留多行上下文并标记当前焦点', async () => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const search = sidebarSearch()
  await search.fill('synthetic')
  await search.press('Enter')
  await expect(page.getByText('Synthetic Track 2', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^播放 Synthetic Track 2(?: · .+)?$/ }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()

  const lines = page.locator('.now-playing-lyrics-lines .lyrics-line')
  await expect(lines).toHaveCount(8)
  await expect(lines.nth(0)).toHaveAttribute('data-line-distance', '0')
  await expect(lines.nth(0)).toHaveClass(/active/)
  await expect(lines.nth(1)).toHaveAttribute('data-line-distance', '1')
  await expect(lines.nth(4)).toHaveAttribute('data-line-distance', '4')
  await expect(lines.nth(7)).toHaveAttribute('data-line-distance', '7')
  await expect.poll(() => page.locator('.now-playing-lyrics-lines').evaluate((element) => {
    const active = element.querySelector<HTMLElement>('.lyrics-line.active')
    if (!active) return Number.POSITIVE_INFINITY
    const host = element.getBoundingClientRect()
    const line = active.getBoundingClientRect()
    return Math.abs((line.top + line.height / 2) - (host.top + host.height / 2))
  })).toBeLessThanOrEqual(12)

  const lyricsGeometry = await page.locator('.now-playing-lyrics').evaluate((element) => {
    const stage = element.closest<HTMLElement>('.now-playing-stage')
    const line = element.querySelector<HTMLElement>('.lyrics-line.active')
    if (!stage || !line) throw new Error('Now Playing lyrics geometry nodes are missing')
    const lyricsBounds = element.getBoundingClientRect()
    const stageBounds = stage.getBoundingClientRect()
    const lineStyle = getComputedStyle(line)
    return {
      rightInset: window.innerWidth - lyricsBounds.right,
      widthRatio: lyricsBounds.width / stageBounds.width,
      activeFontSize: Number.parseFloat(lineStyle.fontSize),
      fontFamily: lineStyle.fontFamily,
      wordSpacing: Number.parseFloat(lineStyle.wordSpacing),
    }
  })
  expect(lyricsGeometry.rightInset).toBeGreaterThanOrEqual(11)
  expect(lyricsGeometry.rightInset).toBeLessThanOrEqual(13)
  expect(lyricsGeometry.widthRatio).toBeGreaterThan(0.62)
  expect(lyricsGeometry.activeFontSize).toBeGreaterThanOrEqual(50)
  expect(lyricsGeometry.fontFamily).toContain('SF Pro Rounded')
  expect(lyricsGeometry.wordSpacing).toBeGreaterThan(0)

  const controls = await page.locator('.transport-controls').boundingBox()
  expect(controls).not.toBeNull()
  expect(controls!.y + controls!.height).toBeLessThanOrEqual(901)
  await page.screenshot({ path: syntheticLyricsScreenshotPath })
  await page.locator('.transport-controls').screenshot({ path: syntheticControlsScreenshotPath })
  expect((await stat(syntheticLyricsScreenshotPath)).size).toBeGreaterThan(20_000)
  expect((await stat(syntheticControlsScreenshotPath)).size).toBeGreaterThan(1_000)
})

test('本地歌词候选抽屉支持来源提示、键盘焦点、窄窗口和不重启播放的手动选择', async () => {
  await installSyntheticLocalLyricsMatch()
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await page.setViewportSize({ width: 720, height: 820 })
  await page.getByRole('button', { name: /^播放 Synthetic Track 2(?: · .+)?$/ }).first().click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect(page.getByText('歌词来源：网易云', { exact: true })).toBeVisible()

  const trigger = page.getByRole('button', { name: '选择匹配歌词' })
  await trigger.click()
  const drawer = page.getByRole('dialog', { name: '候选歌曲' })
  await expect(drawer).toBeVisible()
  await expect(drawer.getByText('Synthetic Collection', { exact: false })).toBeVisible()
  await expect(drawer).not.toContainText(/score|confidence|evidence|algorithmVersion|signature|trackId/iu)
  await expect(drawer.getByRole('button', { name: '关闭歌词匹配' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(drawer.getByRole('button', { name: '关闭', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(drawer.getByRole('button', { name: '关闭歌词匹配' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(drawer).toHaveCount(0)
  await expect(trigger).toBeFocused()

  await trigger.click()
  await expect.poll(() => drawer.evaluate((element) => {
    const bounds = element.getBoundingClientRect()
    return Math.max(0, bounds.right - window.innerWidth)
  })).toBeLessThanOrEqual(1)
  await expect.poll(() => drawer.evaluate((element) =>
    Math.abs(element.getBoundingClientRect().bottom - window.innerHeight),
  )).toBeLessThanOrEqual(1)
  await page.evaluate((source) => window.eval(source), axeSource)
  const candidateViolations = await page.evaluate(async () =>
    (await (window as typeof window & { axe: { run: (root: Element) => Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe.run(
      document.querySelector('.lyrics-match-drawer')!,
    )).violations.filter((violation) => violation.impact === 'critical' || violation.impact === 'serious'))
  expect(candidateViolations).toEqual([])
  await page.screenshot({ path: path.join(os.tmpdir(), 'musicbridge-task-046-lyrics-candidates.png') })
  const playbackBefore = await page.getByRole('button', { name: '暂停', exact: true }).isVisible()
  await drawer.getByRole('button', { name: /选择 Synthetic Track 2，Synthetic Artist/ }).last().click()
  await expect(drawer.getByText('当前歌词已经匹配。')).toBeVisible()
  expect(playbackBefore).toBe(true)
  await expect(page.getByRole('button', { name: '暂停', exact: true })).toBeVisible()
  await expect(drawer.getByRole('button', { name: '取消匹配' })).toBeVisible()
  await expect(drawer.getByRole('button', { name: '关闭歌词匹配' })).toBeFocused()

  const accessibility = await page.evaluate(async (source) => {
    window.eval(source)
    return (await (window as typeof window & { axe: { run: (root: Element) => Promise<{ violations: { impact: string | null }[] }> } }).axe.run(
      document.querySelector('.lyrics-match-drawer')!,
    )).violations.filter((violation) => violation.impact === 'critical' || violation.impact === 'serious')
  }, axeSource)
  expect(accessibility).toEqual([])
  await drawer.getByRole('button', { name: '取消匹配' }).click()
  await expect(drawer.getByText('没有找到可用候选。')).toBeVisible()
  await expect(page.getByRole('button', { name: '暂停', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.getByRole('button', { name: '歌词匹配', exact: true }).click()
  await expect(drawer).toHaveCSS('animation-name', 'none')
})

test('手动匹配请求的旧响应不覆盖更新的 Core 匹配事件', async () => {
  await installSyntheticLocalLyricsMatch()
  await electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('lyrics:match:select')
    ipcMain.handle('lyrics:match:select', (event) => {
      event.sender.send('core:event', {
        version: 1,
        event: 'lyrics.match.changed',
        payload: { state: { status: 'no-match', candidates: [], canRevoke: false } },
      })
      return { status: 'matched', candidates: [], canRevoke: true }
    })
  })
  await page.reload()
  await page.getByRole('button', { name: /^播放 Synthetic Track 2(?: · .+)?$/ }).first().click()
  await page.getByRole('button', { name: '选择匹配歌词' }).click()
  const drawer = page.getByRole('dialog', { name: '候选歌曲' })
  await drawer.getByRole('button', { name: /选择 Synthetic Track 2，Synthetic Artist/ }).first().click()
  await expect(drawer.getByText('没有找到可用候选。')).toBeVisible()
  await expect(drawer.getByText('当前歌词已经匹配。')).toHaveCount(0)
})

test('初始化匹配查询的延迟失败不清空已推送的新状态', async () => {
  await electronApp.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('lyrics:match:get')
    ipcMain.handle('lyrics:match:get', (event) => {
      event.sender.send('core:event', {
        version: 1,
        event: 'lyrics.match.changed',
        payload: { state: { status: 'no-match', candidates: [], canRevoke: false } },
      })
      throw new Error('Synthetic delayed initial request failure')
    })
  })
  await page.reload()
  await page.getByRole('button', { name: /^播放 Synthetic Track 2(?: · .+)?$/ }).first().click()
  const trigger = page.getByRole('button', { name: '歌词匹配', exact: true })
  await expect(trigger).toBeVisible()
  await trigger.click()
  await expect(page.getByRole('dialog', { name: '候选歌曲' }).getByText('没有找到可用候选。')).toBeVisible()
})

test('Music Source Sidebar supports source recovery, Zone Popover and collapsed rail', async () => {
  await page.keyboard.press('Meta+2')
  await expect(page.getByRole('heading', { name: '我喜欢的音乐', exact: true }).first()).toBeVisible()
  await page.keyboard.press('Meta+3')
  await expect(page.getByRole('heading', { name: '所有歌单', exact: true }).first()).toBeVisible()
  await page.keyboard.press('Meta+1')
  await expect(page.locator('#home-heading')).toBeVisible()

  await sourceButton('roon-favorites').click()
  await expect(page.getByRole('heading', { name: '收藏', exact: true }).first()).toBeVisible()

  const search = sidebarSearch()
  await search.fill('synthetic')
  await search.press('Enter')
  await expect(page.getByRole('heading', { name: 'synthetic', exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '清除搜索', exact: true }).click()
  await expect(page.getByRole('heading', { name: '收藏', exact: true }).first()).toBeVisible()
  await expect(sourceButton('roon-favorites')).toHaveAttribute('aria-current', 'page')

  const zoneButton = page.getByRole('button', { name: /Synthetic Zone|选择播放设备/ }).first()
  await zoneButton.click()
  const zonePopover = page.getByRole('dialog', { name: '播放设备' })
  await expect(zonePopover).toBeVisible()
  await expect(zonePopover.getByText('Roon 已连接', { exact: true })).toBeVisible()
  await zonePopover.getByRole('button', { name: 'Synthetic Zone', exact: true }).click()
  await expect(zonePopover).toHaveCount(0)

  await page.getByRole('button', { name: '收起侧栏' }).click()
  await expect(page.locator('.music-sidebar')).toHaveClass(/is-collapsed/)
  await expect(page.getByRole('button', { name: '搜索歌曲、专辑或艺术家 (⌘L)', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '歌单', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '歌单' }).getByText('Synthetic Playlist', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '歌单', exact: true }).click()
  await page.keyboard.press('Meta+Shift+L')
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await page.keyboard.press('Meta+Shift+Q')
  await expect(page.locator('.playback-inspector').getByRole('heading', { name: '播放队列', exact: true }).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.playback-inspector')).toHaveCount(0)
  const queueTrigger = page.getByRole('button', { name: '打开播放队列' }).first()
  await queueTrigger.focus()
  await queueTrigger.press('Enter')
  await expect(page.locator('.playback-inspector').getByRole('heading', { name: '播放队列', exact: true }).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.playback-inspector')).toHaveCount(0)
  await expect(queueTrigger).toBeFocused()
  await page.setViewportSize({ width: 720, height: 900 })
  await expect(page.locator('.music-sidebar')).toHaveCSS('flex-basis', '66px')
  await page.screenshot({ path: path.join(os.tmpdir(), 'musicbridge-task-033-sidebar-720.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: '展开侧栏' }).click()
  await expect(page.locator('.music-sidebar')).not.toHaveClass(/is-collapsed/)
})

test('关闭窗口只隐藏，激活恢复同一窗口并保留播放状态', async () => {
  await verifyInactiveWindowRestore({ electronApp, page })
})

test('退出命令完成 Core 清理并结束 Electron 进程', async () => {
  const child = electronApp.process()
  const exited = new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Electron 退出超时')), 10_000)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })

  await electronApp.evaluate(({ app }) => app.quit())
  const exitCode = await exited
  expect(exitCode).toBe(0)
})

test('V3 收藏与录音分开，收藏视图支持键盘、搜索返回和收起侧栏', async () => {
  const collection = page.locator('[data-sidebar-source="collection"]')
  const recording = page.locator('[data-sidebar-source="recording"]')
  await expect(collection).toBeVisible()
  await expect(recording).toBeVisible()
  await expect(page.locator('[data-sidebar-source="roon-favorites"]')).toHaveAccessibleName('收藏')
  await collection.click()
  await expect(collection).toHaveAttribute('aria-expanded', 'true')
  const group = page.getByRole('group', { name: '实物收藏分类', exact: true })
  await expect(group).toBeVisible()
  const tapes = group.getByRole('button', { name: '磁带收藏', exact: true })
  const music = group.getByRole('button', { name: '实体音乐库', exact: true })
  await expect(tapes).toHaveAttribute('aria-current', 'page')
  // 两库是原生侧栏按钮，Enter 与 Space 都必须导航并保留焦点。
  await tapes.focus(); await tapes.press('Space')
  await expect(tapes).toBeFocused()
  await expect(tapes).toHaveAttribute('aria-current', 'page')
  await music.focus(); await music.press('Enter')
  await expect(music).toBeFocused()
  await expect(music).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('region', { name: '实体音乐库', exact: true })).toBeVisible()
  await tapes.focus(); await tapes.press('Enter')
  await expect(tapes).toBeFocused()
  await expect(tapes).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('region', { name: '磁带收藏', exact: true })).toBeVisible()
  await music.focus(); await music.press('Space')
  await expect(music).toBeFocused()
  await expect(music).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('region', { name: '实体音乐库', exact: true })).toBeVisible()

  await recording.click()
  await expect(page.locator('[data-component="RecordingView"]')).toBeVisible()
  await expect(page.locator('[data-component="CollectionView"]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '新建制作', exact: true })).toBeEnabled()
  await expect(page.getByRole('region', { name: '制作一盘磁带', exact: true }).getByText('选一张专辑，或把喜欢的曲目编成自己的 A、B 面。', { exact: true })).toBeVisible()
  await collection.click()
  await expect(music).toHaveAttribute('aria-current', 'page')
  const search = page.getByRole('combobox', { name: '搜索歌曲、专辑或艺术家', exact: true })
  await search.fill('synthetic')
  await search.press('Enter')
  await expect(page.locator('.view-search')).toBeVisible()
  await page.getByRole('button', { name: '清除搜索', exact: true }).click()
  await expect(page.getByRole('region', { name: '实体音乐库', exact: true })).toBeVisible()

  await page.getByRole('button', { name: '收起侧栏' }).click()
  await recording.focus()
  await recording.press('Enter')
  await expect(recording).toHaveAttribute('aria-current', 'page')
  await expect(recording).toHaveAttribute('title', '录音')
  await expect(page.locator('.music-sidebar')).toHaveCount(1)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(概览|设备|Overview|Equipment)$/ })).toHaveCount(0)
  await page.getByRole('button', { name: '前往实物收藏 →', exact: true }).click()
  await openCollectionView(page, 'tapes')
  await expect(tapes).toHaveAttribute('aria-current', 'page')
  await expect(collection).toHaveAttribute('aria-expanded', 'true')
})

test('V3 导航不触发播放变更 IPC，保留正在播放的曲目、队列和 Zone', async () => {
  const search = page.getByRole('combobox', { name: '搜索歌曲、专辑或艺术家', exact: true })
  await search.fill('synthetic')
  await search.press('Enter')
  await page.getByRole('button', { name: /^播放 Synthetic Track 1(?: · .+)?$/ }).click()
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect.poll(async () => (await page.evaluate(() => window.musicBridge.getPlaybackState())).state).toBe('playing')
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  const before = await page.evaluate(() => window.musicBridge.getPlaybackState())
  await electronApp.evaluate(({ ipcMain }) => {
    const runtime = globalThis as typeof globalThis & { v3PlaybackMutations?: string[] }
    runtime.v3PlaybackMutations = []
    // 只在本例的隔离 Electron 实例中拦截变更请求；任何尝试都将使末尾断言失败。
    for (const channel of [
      'playback:play', 'playback:pause', 'playback:resume', 'playback:stop',
      'playback:next', 'playback:previous', 'playback:play-queue-index',
      'playback:replace-queue', 'playback:append-queue', 'playback:insert-next',
      'playback:seek', 'roon:select-zone', 'roon:library:play',
    ]) {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, () => { runtime.v3PlaybackMutations?.push(channel); return undefined })
    }
  })
  await openCollectionView(page, 'music')
  await page.locator('[data-sidebar-source="recording"]').click()
  await expect(page.locator('[data-component="RecordingView"]')).toBeVisible()
  await expect(page.locator('.global-player')).toBeVisible()
  await page.getByRole('button', { name: '前往实物收藏 →', exact: true }).click()
  await sourceButton('home').click()
  await expect(search).toHaveValue('synthetic')
  const restoredSearch = page.getByRole('region', { name: '搜索结果', exact: true })
  await expect(restoredSearch.getByRole('heading', { name: 'synthetic', exact: true })).toBeVisible()
  await expect(restoredSearch.getByRole('button', { name: /^播放 Synthetic Track 1(?: · .+)?$/ })).toBeVisible()
  const after = await page.evaluate(() => window.musicBridge.getPlaybackState())
  expect(after.state).toBe('playing')
  expect(after.currentTrack?.id).toBe(before.currentTrack?.id)
  expect(after.queue).toEqual(before.queue)
  expect(after.selectedZoneId).toBe(before.selectedZoneId)
  expect(await electronApp.evaluate(() => (globalThis as typeof globalThis & { v3PlaybackMutations?: string[] }).v3PlaybackMutations)).toEqual([])
})

test('V3 页面在桌面和最小窗口无横向溢出，未接入状态与无障碍检查清晰', async () => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size)
    for (const view of ['collection', 'recording']) {
      if (view === 'collection') await openCollectionView(page, 'tapes')
      else await page.locator('[data-sidebar-source="recording"]').click()
      if (view === 'collection') {
        await expect(page.getByRole('region', { name: '磁带收藏', exact: true }).getByText('还没有磁带库存', { exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: '添加磁带', exact: true })).toBeEnabled()
      }
      expect(await page.locator('.content-scroll').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      await page.evaluate((source) => window.eval(source), axeSource)
      // 新页面单独验收；整页 V2 检查仍由下方既有测试执行。闲置播放器的已复现对比度问题另记 carryover。
      const violations = await page.evaluate(async (activeView) => {
        const root = document.querySelector(`[data-component="${activeView === 'collection' ? 'CollectionView' : 'RecordingView'}"]`)
        if (!root) throw new Error('V3 页面未挂载')
        const result = await (window as typeof window & { axe: { run: (root: Element) => Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe.run(root)
        return result.violations.filter((item) => item.impact === 'critical' || item.impact === 'serious')
      }, view)
      expect(violations).toEqual([])
      await page.screenshot({ path: path.join(os.tmpdir(), `musicbridge-task-048-${view}-${size.width}.png`) })
    }
  }
  expect(errors).toEqual([])
})

test('V3 真实库存录入、实例化与刷新后数量保持一致', async () => {
  test.setTimeout(90_000)
  await waitForCoreReady(page)
  await openCollectionView(page, 'tapes')
  await expect(page.getByRole('button', { name: '添加磁带', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: '添加磁带', exact: true }).click()
  const form = page.getByRole('dialog', { name: '添加磁带' })
  await form.getByLabel('品牌', { exact: true }).fill('合成品牌')
  await form.getByLabel('型号', { exact: true }).fill('库存验收磁带')
  await form.getByLabel('版次 / 包装版本', { exact: true }).fill('验收版')
  await form.getByLabel('时长（分钟）', { exact: true }).fill('90')
  await form.getByLabel('未开封空白', { exact: true }).fill('8')
  await page.screenshot({ path: path.join(os.tmpdir(), 'musicbridge-task-049-receive.png') })
  await form.getByRole('button', { name: '保存库存', exact: true }).click()
  await expect(form).toHaveCount(0)
  await page.getByRole('button', { name: /合成品牌 库存验收磁带/ }).click()
  const detail = page.getByRole('region', { name: '磁带型号详情' })
  await selectModelPage(page, '概览')
  await expect(detail.getByTestId('inventory-total')).toHaveText('8')
  await selectModelPage(page, '我的库存')
  await detail.getByRole('button', { name: '拆封一盘', exact: true }).click()
  await selectModelPage(page, '实体磁带')
  await expect(detail.getByText('MB-C-00001', { exact: true })).toBeVisible()
  await selectModelPage(page, '概览')
  await expect(detail.getByTestId('inventory-total')).toHaveText('8')
  await expect(detail.getByTestId('inventory-sealed')).toHaveText('7')
  await expect(detail.getByTestId('inventory-opened')).toHaveText('1')
  await selectModelPage(page, '实体磁带')
  await detail.getByRole('button', { name: '预留', exact: true }).click()
  await selectModelPage(page, '概览')
  await expect(detail.getByTestId('inventory-reserved')).toHaveText('1')
  await selectModelPage(page, '实体磁带')
  await detail.getByRole('button', { name: '取消库存预留', exact: true }).click()
  await selectModelPage(page, '概览')
  await expect(detail.getByTestId('inventory-opened')).toHaveText('1')
  await detail.getByText('收藏保护设置', { exact: true }).click()
  await detail.getByRole('combobox', { name: '收藏策略', exact: true }).selectOption('preserve-sealed')
  await detail.getByRole('button', { name: '保存保护设置', exact: true }).click()
  await selectModelPage(page, '我的库存')
  await expect(detail.getByRole('button', { name: '拆封一盘', exact: true })).toBeDisabled()
  await page.reload()
  await openCollectionView(page, 'tapes')
  await page.getByRole('button', { name: /合成品牌 库存验收磁带/ }).click()
  await selectModelPage(page, '概览')
  await expect(detail.getByTestId('inventory-total')).toHaveText('8')
  await selectModelPage(page, '实体磁带')
  await expect(detail.getByText('MB-C-00001', { exact: true })).toBeVisible()
  // 完全退出 Electron，再用同一个独立测试目录启动，证明数据不只保存在 Renderer 或 Core 内存。
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) })
  await waitForRestoredWindow()
  await openCollectionView(page, 'tapes')
  await page.getByRole('button', { name: /合成品牌 库存验收磁带/ }).click()
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-total')).toHaveText('8')
  await selectModelPage(page, '实体磁带')
  await expect(page.getByText('MB-C-00001', { exact: true })).toBeVisible()
  await selectModelPage(page, '概览')
  await page.getByText('收藏保护设置', { exact: true }).click()
  await expect(page.getByRole('combobox', { name: '收藏策略', exact: true })).toHaveValue('preserve-sealed')
  await page.screenshot({ path: path.join(os.tmpdir(), 'musicbridge-task-049-detail.png') })
})

test('V3 未分类不冒充空白，旧录音登记守恒；表单和详情支持最小窗口', async () => {
  await openCollectionView(page, 'tapes')
  await page.getByRole('button', { name: '添加磁带', exact: true }).click()
  const form = page.getByRole('dialog', { name: '添加磁带' })
  await form.getByLabel('品牌', { exact: true }).fill('测试品牌')
  await form.getByLabel('型号', { exact: true }).fill('混合状态')
  await form.getByRole('button', { name: '保存库存', exact: true }).click()
  await expect(form.getByRole('alert')).toContainText('每批合计')
  await form.getByLabel('旧录音待登记', { exact: true }).fill('3')
  await form.getByLabel('未分类', { exact: true }).fill('7')
  await page.setViewportSize({ width: 720, height: 480 })
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await page.evaluate(source => window.eval(source), axeSource)
  const inspectAccessibility = async (selector: string) => page.evaluate(async selector => {
    const root = document.querySelector(selector)!
    const result = await (window as typeof window & { axe: { run: (root: Element) => Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe.run(root)
    return result.violations.filter(item => item.impact === 'critical' || item.impact === 'serious')
  }, selector)
  expect(await inspectAccessibility('dialog')).toEqual([])
  await form.getByRole('button', { name: '保存库存', exact: true }).click()
  await expect(form).toHaveCount(0)
  await page.getByRole('button', { name: /测试品牌 混合状态/ }).click()
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-total')).toHaveText('10')
  await expect(page.getByTestId('inventory-sealed')).toHaveText('0')
  await selectModelPage(page, '我的库存')
  await page.getByRole('button', { name: '登记旧录音', exact: true }).click()
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-legacy')).toHaveText('2')
  await expect(page.getByTestId('inventory-recorded')).toHaveText('1')
  await selectModelPage(page, '我的库存')
  await page.getByRole('button', { name: '建立待确认档案', exact: true }).click()
  await selectModelPage(page, '实体磁带')
  await expect(page.getByText('MB-C-00002', { exact: true })).toBeVisible()
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-unknown')).toHaveText('7')
  await expect(page.getByTestId('inventory-total')).toHaveText('10')
  await selectModelPage(page, '实体磁带')
  await expect(page.getByRole('button', { name: '预留', exact: true })).toHaveCount(0)
  expect(await page.locator('.content-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  expect(await inspectAccessibility('[data-component="CollectionView"]')).toEqual([])
  await page.screenshot({ path: path.join(os.tmpdir(), 'musicbridge-task-049-detail-720.png') })
})

test('V3 库存读取失败不显示空库，重试原命令且提交回执丢失不重复录入', async () => {
  await electronApp.evaluate(({ ipcMain }) => {
    // 仅在隔离测试进程注入一次读取故障和一次提交后的回执故障；写入仍调用正式 Core/SQLite 通路。
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers
    const list = handlers.get('collection:list')!
    ipcMain.removeHandler('collection:list')
    let readFailed = false
    ipcMain.handle('collection:list', (...args) => { if (!readFailed) { readFailed = true; throw new Error('[INVENTORY_UNAVAILABLE] 合成读取故障') } return list(...args) })
  })
  await loseNextOutboxReceipt(electronApp, 'collection.receive', '[INVENTORY_UNAVAILABLE] 合成回执丢失')
  await page.locator('[data-sidebar-source="collection"]').click()
  await expect(page.getByRole('alert')).toContainText('无法读取库存')
  await expect(page.getByText('还没有磁带库存', { exact: true })).toHaveCount(0)
  await page.getByRole('alert').getByRole('button', { name: '刷新库存', exact: true }).click()
  await page.getByRole('button', { name: '添加磁带', exact: true }).click()
  const form = page.getByRole('dialog', { name: '添加磁带' })
  await form.getByLabel('品牌', { exact: true }).fill('测试重试')
  await form.getByLabel('型号', { exact: true }).fill('只入库一次')
  await form.getByLabel('未开封空白', { exact: true }).fill('2')
  await form.getByRole('button', { name: '保存库存', exact: true }).click()
  await expect(form.getByRole('alert')).toContainText('尚未确认保存结果')
  await expect(form.getByRole('button', { name: '保存库存', exact: true })).toBeDisabled()
  await form.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(form).toHaveCount(0)
  await page.getByRole('button', { name: /测试重试 只入库一次/ }).click()
  await expect(page.getByTestId('inventory-total')).toHaveText('2')
})

test('V3 实物照片原生导入、代表图与重启持久化，不预分配单盘编号', async () => {
  test.setTimeout(60_000)
  const stock = await page.evaluate(() => window.musicBridge.receiveCollectionStock({
    commandId: crypto.randomUUID(),
    model: { brand: '照片验收品牌', name: '照片验收型号', edition: '合成版次', year: 1990, format: 'cassette', tapeType: 'II', identification: 'verified' },
    lengthMinutes: 90, quantities: { sealedBlank: 5, openedBlank: 0, legacyUsed: 0, unclassified: 0 },
  }))
  await openCollectionView(page, 'tapes')
  await page.getByRole('button', { name: /照片验收品牌 照片验收型号/ }).click()
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-total')).toHaveText('5')
  await selectModelPage(page, '资料照片')
  await expect(page.getByRole('button', { name: '添加实物照片', exact: true })).toBeVisible()
  const detail = () => page.evaluate(modelId => window.musicBridge.getCollectionModel(modelId, { offset: 0, limit: 20 }), stock.modelId)
  expect((await detail()).copies.total).toBe(0)
  // 仅代替原生选择器的选择动作。解码、缩放、IPC、SQLite 与图片显示均走正式代码。
  async function makePhoto(filename: string, channel: number): Promise<string> {
    const bytes = await electronApp.evaluate(({ nativeImage }, channel) => {
      const width = 2400, height = 1500, bitmap = Buffer.alloc(width * height * 4)
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const p = (y * width + x) * 4
        const reel = (x - 700) ** 2 + (y - 750) ** 2 < 220 ** 2 || (x - 1700) ** 2 + (y - 750) ** 2 < 220 ** 2
        bitmap[p] = reel ? 35 : 110; bitmap[p + 1] = reel ? 35 : channel; bitmap[p + 2] = reel ? 35 : 180; bitmap[p + 3] = 255
      }
      const image = nativeImage.createFromBitmap(bitmap, { width, height })
      return Array.from(channel === 100 ? image.toPNG() : image.toJPEG(90))
    }, channel)
    const filePath = path.join(diagnosticDirectory, filename)
    await writeFile(filePath, Buffer.from(bytes))
    return filePath
  }
  async function selectPhoto(filePath: string | null): Promise<void> {
    await electronApp.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({ canceled: filePath === null, filePaths: filePath ? [filePath] : [] })
    }, filePath)
    await page.getByRole('button', { name: '添加实物照片', exact: true }).click()
    await expect(page.getByRole('button', { name: '添加实物照片', exact: true })).toBeEnabled()
  }
  const firstPath = await makePhoto('synthetic-photo.png', 100)
  const original = await readFile(firstPath)
  await selectPhoto(firstPath)
  const photos = page.getByRole('region', { name: '实物照片', exact: true })
  await expect(photos.locator('figure')).toHaveCount(1)
  await expect.poll(() => photos.locator('img').first().evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1200)
  const saved = (await detail()).photos![0]!
  expect([saved.width, saved.height]).toEqual([1200, 750])
  expect((await detail()).copies.total).toBe(0)
  await selectPhoto(null)
  await expect(photos.locator('figure')).toHaveCount(1)
  await selectPhoto(firstPath)
  await expect(photos.locator('figure')).toHaveCount(1)
  const secondPath = await makePhoto('synthetic-photo-2.jpeg', 200)
  await selectPhoto(secondPath)
  await expect(photos.locator('figure')).toHaveCount(2)
  await photos.locator('figure').nth(1).getByRole('button', { name: '设为代表图', exact: true }).click()
  await expect(photos.locator('figure').nth(1).getByText('收藏墙代表图', { exact: true })).toBeVisible()
  const selected = (await detail()).model.featuredPhoto!.id
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size)
    expect(await page.locator('.content-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await photos.getByRole('button', { name: '查看实物照片 1', exact: true }).press('Enter')
    const dialog = page.getByRole('dialog', { name: '实物照片大图' })
    await expect(dialog).toBeVisible()
    if (size.width === 720) {
      // 原生 close 通知异步投递；模拟上一轮关闭的通知晚于重新打开，不能清空当前照片。
      await dialog.evaluate(el => el.dispatchEvent(new Event('close')))
    }
    await expect.poll(() => dialog.locator('img').evaluate(el => (el as HTMLImageElement).naturalHeight)).toBe(750)
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const violations = await page.evaluate(async () => {
      const root = document.querySelector('dialog[open]')!
      const result = await (window as typeof window & { axe: { run: (root: Element) => Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe.run(root)
      return result.violations.filter(item => item.impact === 'critical' || item.impact === 'serious')
    })
    expect(violations).toEqual([])
    await page.screenshot({ path: test.info().outputPath(`photos-dialog-${size.width}.png`) })
    await dialog.getByRole('button', { name: '关闭大图', exact: true }).click()
    await expect(photos.getByRole('button', { name: '查看实物照片 1', exact: true })).toBeFocused()
  }
  await page.getByRole('button', { name: '← 返回收藏', exact: true }).click()
  const card = page.getByRole('button', { name: /照片验收品牌 照片验收型号/ })
  await card.locator('.collection-photo').scrollIntoViewIfNeeded()
  await expect(card.locator('.collection-photo')).toBeInViewport()
  await expect.poll(() => card.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1200)
  await page.getByRole('textbox', { name: '关键词', exact: true }).fill('不会命中的筛选')
  await page.getByRole('form', { name: '搜索我的磁带' }).getByRole('button', { name: '搜索', exact: true }).click()
  await expect(page.getByText('没有符合筛选的型号', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '清除筛选', exact: true }).click()
  await expect(card).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('photos-wall.png') })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.screenshot({ path: test.info().outputPath('photos-wall-1440.png') })
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) })
  await waitForRestoredWindow()
  await openCollectionView(page, 'tapes')
  await page.getByRole('button', { name: /照片验收品牌 照片验收型号/ }).click()
  expect((await detail()).model.featuredPhoto!.id).toBe(selected)
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-total')).toHaveText('5')
  await selectModelPage(page, '资料照片')
  await page.getByRole('region', { name: '实物照片', exact: true }).locator('.collection-photo').first().scrollIntoViewIfNeeded()
  await expect.poll(() => page.getByRole('region', { name: '实物照片', exact: true }).locator('img').first().evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1200)
  const restored = page.getByRole('region', { name: '实物照片', exact: true })
  await restored.locator('figure').nth(1).getByRole('button', { name: '移除照片', exact: true }).click()
  await restored.getByRole('button', { name: '确认移除', exact: true }).click()
  await expect(restored.locator('figure')).toHaveCount(1)
  expect((await detail()).model.featuredPhoto!.id).toBe(saved.id)
  expect((await detail()).copies.total).toBe(0)
  expect(await readFile(firstPath)).toEqual(original)
})

test('V3 单盘照片拒绝非法文件；加载失败可重试且不丢库存', async () => {
  const stock = await page.evaluate(() => window.musicBridge.receiveCollectionStock({
    commandId: crypto.randomUUID(),
    model: { brand: '单盘照片', name: '失败恢复验收', edition: '合成版次', year: null, format: 'cassette', tapeType: 'I', identification: 'verified' },
    lengthMinutes: 60, quantities: { sealedBlank: 0, openedBlank: 1, legacyUsed: 0, unclassified: 0 },
  }))
  const copy = await page.evaluate(lotId => window.musicBridge.materializeCollectionCopy({ commandId: crypto.randomUUID(), lotId, bucket: 'openedBlank', action: 'identify' }), stock.lotId!)
  await openCollectionView(page, 'tapes')
  await page.getByRole('button', { name: /单盘照片 失败恢复验收/ }).click()
  await selectModelPage(page, '资料照片')
  const invalid = path.join(diagnosticDirectory, 'invalid.jpg')
  await writeFile(invalid, '这不是一张照片')
  await electronApp.evaluate(({ dialog }, filePath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] }) }, invalid)
  await page.getByRole('button', { name: '添加实物照片', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('照片未导入')
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-total')).toHaveText('1')
  const bytes = await electronApp.evaluate(({ nativeImage }) => Array.from(nativeImage.createFromBitmap(Buffer.from([80, 100, 120, 255]), { width: 1, height: 1 }).toPNG()))
  const valid = path.join(diagnosticDirectory, 'valid.png')
  await writeFile(valid, Buffer.from(bytes))
  await electronApp.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, valid)
  await selectModelPage(page, '实体磁带')
  await page.getByRole('button', { name: `添加单盘照片 ${copy.physicalId}`, exact: true }).click()
  // 同一照片也用于详情头图；先确认头图读取，再把单次故障留给可见照片页。
  const heroPhoto = page.locator('.model-detail .hero-media .collection-photo')
  await heroPhoto.scrollIntoViewIfNeeded()
  await expect.poll(() => heroPhoto.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1)
  await electronApp.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers
    const photo = handlers.get('collection:photo')!
    ipcMain.removeHandler('collection:photo')
    let failed = false
    ipcMain.handle('collection:photo', (...args) => { if (!failed) { failed = true; throw new Error('[INVENTORY_UNAVAILABLE] 合成图片读取失败') } return photo(...args) })
  })
  await selectModelPage(page, '资料照片')
  const photos = page.getByRole('region', { name: '实物照片', exact: true })
  await photos.locator('.collection-photo').scrollIntoViewIfNeeded()
  await expect(photos.getByText('照片读取失败，可打开大图重试', { exact: true })).toBeVisible()
  await expect(photos.getByText(copy.physicalId!, { exact: true })).toBeVisible()
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-total')).toHaveText('1')
  await selectModelPage(page, '资料照片')
  await expect(photos.getByRole('button', { name: '重新加载照片', exact: true })).toBeVisible()
  await photos.getByRole('button', { name: '重新加载照片', exact: true }).click()
  await expect.poll(() => photos.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1)
  await photos.getByRole('button', { name: '移除照片', exact: true }).click()
  await photos.getByRole('button', { name: '取消', exact: true }).click()
  await expect(photos.locator('figure')).toHaveCount(1)
  await page.setViewportSize({ width: 720, height: 480 })
  await page.evaluate(source => window.eval(source), axeSource)
  const violations = await page.evaluate(async () => {
    const root = document.querySelector('[data-component="CollectionView"]')!
    const result = await (window as typeof window & { axe: { run: (root: Element) => Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe.run(root)
    return result.violations.filter(item => item.impact === 'critical' || item.impact === 'serious')
  })
  expect(violations).toEqual([])
  await page.screenshot({ path: test.info().outputPath('single-copy-photo-720.png') })
  const detail = await page.evaluate(modelId => window.musicBridge.getCollectionModel(modelId, { offset: 0, limit: 20 }), stock.modelId)
  expect(detail.photos?.[0]?.physicalId).toBe(copy.physicalId)
  expect(detail.copies.total).toBe(1)
  expect(detail.model.counts.openedBlank).toBe(1)
})

test('packaged UI has no critical or serious axe findings', async () => {
  const results: AxeResults = await electronApp.evaluate(async ({ BrowserWindow }, source) => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) throw new Error('没有找到 Electron 窗口')
    return window.webContents.executeJavaScript(
      `${source}\n; axe.run(document)`,
      true,
    )
  }, axeSource)
  expect(results.violations.filter((violation) => violation.impact === 'critical' || violation.impact === 'serious')).toEqual([])
})


test('V3 实体音乐库录入原版 CD，重启后仍在且不改变空白库存', async () => {
  test.setTimeout(60_000)
  await openCollectionView(page, 'music')
  const add = page.getByRole('button', { name: '添加实体音乐', exact: true })
  await expect(add).toBeEnabled()
  await add.click()
  const form = page.getByRole('dialog', { name: '添加实体音乐', exact: true })
  await form.getByLabel('艺术家', { exact: true }).fill('合成艺术家')
  await form.getByLabel('专辑 / 录音标题', { exact: true }).fill('合成唱片')
  await form.getByLabel('版次', { exact: true }).fill('首版')
  await form.getByRole('button', { name: '保存音乐资料', exact: true }).click()
  await expect(page.getByRole('heading', { name: '合成唱片', exact: true })).toBeVisible()
  await expect(page.getByText('原版 CD · 基础资料', { exact: true })).toBeVisible()
  expect((await page.evaluate(() => window.musicBridge.listCollection({ offset: 0, limit: 20 }))).total).toBe(0)
  const id = (await page.evaluate(() => window.musicBridge.listPhysicalMusic({ offset: 0, limit: 20 }))).items[0]!.id
  const bytes = await electronApp.evaluate(({ nativeImage }) => Array.from(nativeImage.createFromBitmap(Buffer.from([80, 100, 120, 255]), { width: 1, height: 1 }).toPNG()))
  const filePath = path.join(diagnosticDirectory, 'release-photo.png')
  await writeFile(filePath, Buffer.from(bytes))
  await electronApp.evaluate(({ dialog }, filePath) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] }) }, filePath)
  await page.getByRole('button', { name: '添加发行版照片', exact: true }).click()
  const photos = page.getByRole('region', { name: '发行版实物照片', exact: true })
  await expect.poll(() => photos.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1)
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size)
    await photos.getByRole('button', { name: '查看发行版照片 1', exact: true }).press('Enter')
    const viewer = page.getByRole('dialog', { name: '发行版照片大图', exact: true })
    await expect.poll(() => viewer.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(1)
    await viewer.getByRole('button', { name: '关闭大图', exact: true }).click()
    await expect(photos.getByRole('button', { name: '查看发行版照片 1', exact: true })).toBeFocused()
    expect(await page.locator('.content-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const serious = await page.evaluate(async () => {
      const result = await (window as typeof window & { axe: { run: (root: Element) => Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe.run(document.querySelector('.music-library')!)
      return result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')
    })
    expect(serious).toEqual([])
    await page.screenshot({ path: test.info().outputPath(`physical-music-${size.width}.png`) })
  }
  await page.getByRole('button', { name: '编辑资料', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '编辑实体音乐', exact: true })
  await editor.getByLabel('实物数量', { exact: true }).fill('2')
  await editor.getByRole('button', { name: '保存音乐资料', exact: true }).click()
  await expect(page.getByText('实物数量 2', { exact: true })).toBeVisible()
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) })
  await waitForRestoredWindow()
  await openCollectionView(page, 'music')
  const card = page.getByRole('button', { name: /原版 CD · 2 张 合成唱片/ })
  await card.click()
  const restored = await page.evaluate(id => window.musicBridge.getPhysicalMusic(id), id)
  expect(restored.release?.quantity).toBe(2); expect(restored.release?.edition).toBe('首版'); expect(restored.photos).toHaveLength(1)
  await page.getByRole('button', { name: '← 返回音乐库', exact: true }).click()
  await page.getByLabel('搜索音乐', { exact: true }).fill('不会匹配')
  await page.getByRole('button', { name: '筛选音乐', exact: true }).click()
  await expect(page.getByRole('heading', { name: '没有符合筛选的音乐', exact: true })).toBeVisible()
  expect(await readFile(filePath)).toEqual(Buffer.from(bytes))
})

test('V3 旧录音补录 A/B 曲目后两库指向同一盘，库存不增加', async () => {
  const stock = await page.evaluate(() => window.musicBridge.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: '旧录音', name: '双库验收', edition: '', year: null, format: 'cassette', tapeType: 'II', identification: 'unidentified' }, lengthMinutes: 90, quantities: { sealedBlank: 0, openedBlank: 0, legacyUsed: 1, unclassified: 0 } }))
  const copy = await page.evaluate(lotId => window.musicBridge.materializeCollectionCopy({ commandId: crypto.randomUUID(), lotId, bucket: 'legacyUsed', action: 'register-legacy' }), stock.lotId!)
  await openCollectionView(page, 'tapes')
  await page.getByRole('button', { name: /旧录音 双库验收/ }).click()
  await selectModelPage(page, '实体磁带')
  await page.getByRole('button', { name: '查看录音内容', exact: true }).click()
  await expect(page.getByRole('region', { name: '藏品概况', exact: true }).getByText(`编号：${copy.physicalId!}`, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '补录录音内容', exact: true }).click()
  const form = page.getByRole('dialog', { name: '补录历史录音内容', exact: true })
  await form.getByLabel('专辑 / 录音标题', { exact: true }).fill('夏日两面精选')
  await form.getByLabel('艺术家', { exact: true }).fill('多位艺术家')
  await form.locator('summary').filter({ hasText: '曲目' }).click()
  for (const side of ['A', 'B']) {
    await form.getByRole('button', { name: '添加曲目', exact: true }).click()
    const track = form.getByRole('article', { name: `曲目 ${side === 'A' ? 1 : 2}`, exact: true })
    await track.getByRole('combobox', { name: '面', exact: true }).selectOption(side)
    await track.getByLabel('曲名', { exact: true }).fill(`${side} 面的歌`)
  }
  await page.setViewportSize({ width: 720, height: 480 })
  expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await form.getByRole('button', { name: '保存音乐资料', exact: true }).click()
  await expect(page.getByRole('heading', { name: '夏日两面精选', exact: true })).toBeVisible()
  await expect(page.getByText('A 面的歌', { exact: true })).toBeVisible()
  await expect(page.getByText('B 面的歌', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '查看磁带型号与单盘', exact: true }).click()
  await selectModelPage(page, '概览')
  await expect(page.getByTestId('inventory-total')).toHaveText('1')
  await selectModelPage(page, '实体磁带')
  await expect(page.getByText(/已录音 · 夏日两面精选/)).toBeVisible()
  await page.getByRole('button', { name: '查看录音内容', exact: true }).click()
  await expect(page.getByRole('heading', { name: '夏日两面精选', exact: true })).toBeVisible()
  expect((await page.evaluate(() => window.musicBridge.listPhysicalMusic({ offset: 0, limit: 20 }))).total).toBe(1)
  const content = await page.evaluate(id => window.musicBridge.getPhysicalMusic(id), copy.physicalId!)
  expect(content.entry.contentStatus).toBe('legacy'); expect(content.entry.modelId).toBe(stock.modelId)
})

test('V3 实体音乐库读取失败不冒充空库，保存回执丢失重试只保留一条', async () => {
  await electronApp.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers
    const list = handlers.get('physicalMusic:list')!
    let readFailed = false
    ipcMain.removeHandler('physicalMusic:list')
    ipcMain.handle('physicalMusic:list', (...args) => { if (!readFailed) { readFailed = true; throw new Error('合成读取故障') } return list(...args) })
  })
  await loseNextOutboxReceipt(electronApp, 'physicalMusic.saveRelease', '合成回执丢失')
  await openCollectionView(page, 'music')
  await expect(page.getByRole('alert')).toContainText('音乐库暂时无法读取')
  await expect(page.getByRole('heading', { name: '还没有实体音乐记录', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: '刷新音乐库', exact: true }).click()
  await page.getByRole('button', { name: '添加实体音乐', exact: true }).click()
  const form = page.getByRole('dialog', { name: '添加实体音乐', exact: true })
  await form.getByLabel('艺术家', { exact: true }).fill('合成艺术家')
  await form.getByLabel('专辑 / 录音标题', { exact: true }).fill('只登记一次')
  await form.getByRole('combobox', { name: '介质', exact: true }).selectOption('cassette')
  await form.getByRole('button', { name: '保存音乐资料', exact: true }).click()
  await expect(form.getByRole('alert')).toContainText('尚未确认')
  await expect(form.getByRole('button', { name: '保存音乐资料', exact: true })).toBeDisabled()
  await form.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(page.getByRole('heading', { name: '只登记一次', exact: true })).toBeVisible()
  const saved = await page.evaluate(() => window.musicBridge.listPhysicalMusic({ offset: 0, limit: 20 }))
  expect(saved.total).toBe(1); expect(saved.items[0]?.kind).toBe('cassette')
})

test('V3 原版实体详情提供明确的 Roon 关联入口', async () => {
  const result = await page.evaluate(() => window.musicBridge.savePhysicalRelease({ commandId: crypto.randomUUID(), release: { format: 'cd', title: '关联验收专辑', artist: '关联验收艺术家', quantity: 1, completeness: 'basic', tracks: [] } }))
  await openCollectionView(page, 'music')
  await page.getByRole('button', { name: /原版 CD · 1 张 关联验收专辑/ }).click()
  await expect(page.getByRole('button', { name: '关联 Roon 专辑', exact: true })).toBeEnabled()
  const detail = await page.evaluate(id => window.musicBridge.getPhysicalMusic(id), result.id)
  expect(detail.entry.contentStatus).toBe('commercial')
})

test('V3 Roon 关联闭环：取消、确认、矩阵、双向导航与重启重新定位', async () => {
  test.setTimeout(90_000)
  const physical = await page.evaluate(() => window.musicBridge.savePhysicalRelease({ commandId: crypto.randomUUID(), release: { format: 'cd', title: '关联验收专辑', artist: '关联验收艺术家', quantity: 2, completeness: 'basic', tracks: [] } }))
  async function enterPhysical() {
    await openCollectionView(page, 'music')
    await page.getByRole('button', { name: /原版 CD · 2 张 关联验收专辑/ }).click()
  }
  await enterPhysical()
  await page.getByRole('button', { name: '关联 Roon 专辑', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '选择 Roon 专辑', exact: true })
  await picker.getByRole('radio', { name: /关联验收专辑/ }).check()
  await expect(picker.getByRole('button', { name: '确认关联', exact: true })).toBeDisabled()
  await picker.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByRole('button', { name: '关联 Roon 专辑', exact: true })).toBeFocused()
  expect((await page.evaluate(id => window.musicBridge.getPhysicalLinks(id), physical.id)).links).toHaveLength(0)
  await page.getByRole('button', { name: '关联 Roon 专辑', exact: true }).click()
  await picker.getByRole('radio', { name: /关联验收专辑/ }).check()
  await picker.getByRole('combobox', { name: '关系类型', exact: true }).selectOption('exact')
  await picker.getByLabel('确认此数字版本由这张原版 CD 抓轨', { exact: true }).check()
  await picker.getByLabel('确认或更正理由', { exact: true }).fill('合成验收：核对原版 CD 与数字版及抓轨来源')
  await picker.getByLabel('我已核对候选信息并确认本次选择', { exact: true }).check()
  await picker.getByRole('button', { name: '确认关联', exact: true }).click()
  const links = page.getByRole('region', { name: 'Roon 数字关联', exact: true })
  await expect(links.getByText('Exact · 用户确认同版', { exact: true })).toBeVisible()
  await expect(links.getByText('CD Rip · 用户单独确认', { exact: true })).toBeVisible()
  const digitalId = (await page.evaluate(id => window.musicBridge.getPhysicalLinks(id), physical.id)).links[0]!.album.id
  await links.getByRole('button', { name: '查看数字关联详情', exact: true }).click()
  await expect(page.getByText('当前 Roon 链接可用', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '查看关联实物', exact: true }).click()
  await expect(page.getByRole('region', { name: '数字关联详情', exact: true })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '关联验收专辑', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '← 返回音乐库', exact: true }).click()
  await page.getByRole('button', { name: '收藏矩阵', exact: true }).click()
  const matrix = page.getByRole('region', { name: '收藏矩阵内容', exact: true })
  await expect(matrix.getByText('CD 2', { exact: true })).toBeVisible()
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory, MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY: '1' }
  delete environment.NETEASE_COOKIE
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  expect((await page.evaluate(id => window.musicBridge.getDigitalRuntime(id), digitalId)).status).toBe('needs-resolution')
  await enterPhysical()
  await page.getByRole('button', { name: '查看数字关联详情', exact: true }).click()
  await expect(page.getByText('链接待重新定位，收藏关系已保留', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '重新定位 Roon 专辑', exact: true }).click()
  const relocation = page.getByRole('dialog', { name: '选择 Roon 专辑', exact: true })
  await relocation.getByRole('radio', { name: /关联验收专辑/ }).check()
  await relocation.getByLabel('我已核对候选信息并确认本次选择', { exact: true }).check()
  await relocation.getByRole('button', { name: '确认重新定位', exact: true }).click()
  await expect(page.getByText('当前 Roon 链接可用', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '查看 Roon 曲目 / 试听', exact: true }).click()
  await expect(page.getByRole('region', { name: '关联专辑曲目', exact: true })).toContainText('合成关联曲目')
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size)
    expect(await page.locator('.content-scroll').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('.physical-relations')!))
    expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await page.screenshot({ path: test.info().outputPath(`physical-links-${size.width}.png`) })
  }
  await emitCoreEvent('roon.changed', 'disconnected')
  await expect(page.getByText('当前 Roon 不可用，收藏关系已保留', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '查看 Roon 曲目 / 试听', exact: true })).toBeDisabled()
})

test('V3 Roon 关联闭环：候选不符后可重新选择，不形成无法退出的重试', async () => {
  const digital = await page.evaluate(async () => {
    const candidate = (await window.musicBridge.searchPhysicalRoonAlbums('关联验收专辑', { offset: 0, limit: 20 })).items[0]!
    return window.musicBridge.registerDigitalAlbum({ commandId: crypto.randomUUID(), reference: candidate.reference, physicalAbsenceConfirmed: false, userConfirmed: true })
  })
  await openCollectionView(page, 'music')
  await page.getByRole('button', { name: '收藏矩阵', exact: true }).click()
  await page.getByRole('button', { name: '查看数字关联详情', exact: true }).click()
  await page.getByRole('button', { name: '重新定位 Roon 专辑', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '选择 Roon 专辑', exact: true })
  await picker.getByRole('radio', { name: /另一张合成专辑/ }).check()
  await picker.getByLabel('我已核对候选信息并确认本次选择', { exact: true }).check()
  await picker.getByRole('button', { name: '确认重新定位', exact: true }).click()
  await expect(picker.getByRole('alert')).toContainText('未保存')
  await expect(picker.getByRole('button', { name: '取消', exact: true })).toBeEnabled()
  expect((await page.evaluate(id => window.musicBridge.getDigitalAlbum(id), digital.digitalId!)).album.metadata.title).toBe('关联验收专辑')
  await picker.getByRole('radio', { name: /关联验收专辑/ }).check()
  await expect(picker.getByRole('button', { name: '确认重新定位', exact: true })).toBeDisabled()
  await picker.getByLabel('我已核对候选信息并确认本次选择', { exact: true }).check()
  await picker.getByRole('button', { name: '确认重新定位', exact: true }).click()
  await expect(picker).toHaveCount(0)
})

test('V3 录音选曲入口可用，选曲前不要求库存或设备', async () => {
  await page.locator('[data-sidebar-source="recording"]').click()
  await expect(page.getByRole('button', { name: '新建制作', exact: true })).toBeEnabled()
  expect((await page.evaluate(() => window.musicBridge.listCollection({ offset: 0, limit: 20 }))).total).toBe(0)
})

test('V3 录音选曲草稿：取消不写入、跨专辑选曲、排序与重启保留未验证来源', async () => {
  test.setTimeout(90_000)
  await page.locator('[data-sidebar-source="recording"]').click()
  const start = page.getByRole('button', { name: '新建制作', exact: true })
  await start.click()
  const picker = page.locator('section.source-picker.is-inline')
  await picker.getByRole('button', { name: '查看曲目 关联验收专辑', exact: true }).click()
  await picker.getByLabel('选择 合成关联曲目', { exact: true }).check()
  await picker.getByRole('button', { name: '取消', exact: true }).click()
  await expect(start).toBeFocused()
  expect((await page.evaluate(() => window.musicBridge.listMasterDrafts({ offset: 0, limit: 20 }))).total).toBe(0)
  await start.click()
  await picker.getByLabel('草稿标题', { exact: true }).fill('跨专辑私人精选')
  await picker.getByRole('button', { name: '查看曲目 关联验收专辑', exact: true }).click()
  await picker.getByLabel('选择 合成关联曲目', { exact: true }).check()
  await picker.getByRole('button', { name: '返回专辑列表', exact: true }).click()
  await picker.getByRole('button', { name: '查看曲目 另一张合成专辑', exact: true }).click()
  await picker.getByLabel('选择 另一首合成曲目', { exact: true }).check()
  await page.setViewportSize({ width: 720, height: 480 })
  expect(await picker.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await page.evaluate(source => window.eval(source), axeSource)
  const pickerAxe = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('section.source-picker.is-inline')!))
  expect(pickerAxe.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
  await page.screenshot({ path: test.info().outputPath('master-picker-720.png') })
  await expect(picker.getByRole('button', { name: '加入录音草稿', exact: true })).toBeDisabled()
  await picker.getByLabel('我确认将所选曲目按选择顺序加入草稿', { exact: true }).check()
  await picker.getByRole('button', { name: '加入录音草稿', exact: true }).click()
  await expect(page.getByRole('heading', { name: '跨专辑私人精选', exact: true })).toBeVisible()
  await expect(page.getByTestId('recording-next-action')).toHaveAttribute('data-action', 'media')
  expect((await page.evaluate(async () => { const list = await window.musicBridge.listMasterDrafts({ offset: 0, limit: 20 }); return window.musicBridge.listMasterVersions(list.items[0]!.id) })).masters).toHaveLength(0)
  const id = (await page.evaluate(() => window.musicBridge.listMasterDrafts({ offset: 0, limit: 20 }))).items[0]!.id
  const before = await page.evaluate(id => window.musicBridge.getMasterDraft(id), id)
  expect(before.trackCount).toBe(2); expect(before.sourceLockEligible).toBe(false)
  await page.getByRole('button', { name: '上移 另一首合成曲目', exact: true }).click()
  await expect(page.getByText('这一组已在本段边缘；跨面请使用“移至另一面”。', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '保存标题与曲序', exact: true })).toBeDisabled()
  expect((await page.evaluate(id => window.musicBridge.getMasterDraft(id), id)).tracks.map(track => track.id)).toEqual(before.tracks.map(track => track.id))
  await page.locator('.side-tracks li').filter({ hasText: '另一首合成曲目' }).getByRole('button', { name: '移至 A 面', exact: true }).click()
  await page.getByRole('button', { name: '上移 另一首合成曲目', exact: true }).click()
  await page.getByRole('button', { name: '保存标题与曲序', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: '草稿已保存' })).toBeVisible()
  const after = await page.evaluate(id => window.musicBridge.getMasterDraft(id), id)
  expect(after.tracks.map(t => t.id)).toEqual(before.tracks.map(t => t.id).reverse())
  expect((await page.evaluate(() => window.musicBridge.listCollection({ offset: 0, limit: 20 }))).total).toBe(0)
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size)
    expect(await page.locator('.recording-view').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('.recording-view')!))
    expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await page.screenshot({ path: test.info().outputPath(`master-draft-${size.width}.png`) })
  }
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE; delete environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  await page.locator('[data-sidebar-source="recording"]').click()
  await page.locator('.draft-card').filter({ hasText: '跨专辑私人精选' }).click()
  const restored = await page.evaluate(id => window.musicBridge.getMasterDraft(id), id)
  expect(restored.tracks.map(t => t.id)).toEqual(after.tracks.map(t => t.id))
  await page.locator('.side-tracks li').filter({ hasText: '另一首合成曲目' }).getByRole('button', { name: '试听', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('当前曲目链接待重新定位')
  await page.getByRole('button', { name: '移除 另一首合成曲目', exact: true }).click()
  await page.getByRole('button', { name: '保存标题与曲序', exact: true }).click()
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getMasterDraft(id), id)).trackCount).toBe(1)
})

test('V3 录音选曲回执丢失重试不重复草稿或曲目', async () => {
  await loseNextOutboxReceipt(electronApp, 'recordingDrafts.append', '合成草稿回执丢失')
  await page.locator('[data-sidebar-source="recording"]').click()
  await page.getByRole('button', { name: '新建制作', exact: true }).click()
  const picker = page.locator('section.source-picker.is-inline')
  await picker.getByRole('button', { name: '查看曲目 关联验收专辑', exact: true }).click()
  await picker.getByLabel('选择 合成关联曲目', { exact: true }).check()
  await picker.getByLabel('我确认将所选曲目按选择顺序加入草稿', { exact: true }).check()
  await picker.getByRole('button', { name: '加入录音草稿', exact: true }).click()
  await expect(picker.getByRole('alert')).toContainText('尚未确认')
  await expect(picker.getByRole('button', { name: '加入录音草稿', exact: true })).toBeDisabled()
  await picker.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(picker).toHaveCount(0)
  const saved = await page.evaluate(() => window.musicBridge.listMasterDrafts({ offset: 0, limit: 20 }))
  expect(saved.total).toBe(1); expect(saved.items[0]?.trackCount).toBe(1); expect(saved.items[0]?.sourceLockEligible).toBe(false)
})

test('V3 录音选曲源绑定入口不要求默认目录授权', async () => {
  const saved = await page.evaluate(async () => {
    const albums = await window.musicBridge.searchPhysicalRoonAlbums('', { offset: 0, limit: 20 })
    const tracks = await window.musicBridge.getRoonAlbumTracks(albums.items[0]!.reference, { offset: 0, limit: 20 })
    return window.musicBridge.appendMasterDraft({ commandId: crypto.randomUUID(), title: '源验证入口', programType: 'compilation', references: [tracks.items[0]!.reference], userConfirmed: true })
  })
  await page.locator('[data-sidebar-source="recording"]').click()
  await page.locator('.draft-card').filter({ hasText: '源验证入口' }).click()
  await expect(page.getByRole('button', { name: '核对音源', exact: true }).first()).toBeEnabled()
  await page.getByRole('button', { name: '核对音源', exact: true }).first().click()
  await expect(page.locator('section.source-panel.is-inline')).toBeVisible()
  await expect(page.getByRole('button', { name: '授权一个源目录', exact: true })).toBeEnabled()
  expect(saved.trackIds).toHaveLength(1)
})

test('V3 录音选曲源验证：原生选择到 SQLite、人工确认、离线与重启', async () => {
  test.setTimeout(90_000)
  const sourceRoot = await realpath(diagnosticDirectory), sourceFile = path.join(sourceRoot, 'source-e2e.wav')
  const bytes = Buffer.alloc(44 + 176400)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(176400, 40)
  await writeFile(sourceFile, bytes)
  const saved = await page.evaluate(async () => {
    const albums = await window.musicBridge.searchPhysicalRoonAlbums('', { offset: 0, limit: 20 })
    const tracks = await window.musicBridge.getRoonAlbumTracks(albums.items[0]!.reference, { offset: 0, limit: 20 })
    return window.musicBridge.appendMasterDraft({ commandId: crypto.randomUUID(), title: '实际源验证合成', programType: 'compilation', references: [tracks.items[0]!.reference], userConfirmed: true })
  })
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '实际源验证合成' }).click()
  const trigger = page.getByRole('button', { name: '核对音源', exact: true }).first(); await trigger.click()
  const panel = page.locator('section.source-panel.is-inline')
  expect((await page.evaluate(() => window.musicBridge.listRecordingSourceRoots())).roots).toEqual([])
  await electronApp.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }) })
  await panel.getByRole('button', { name: '授权一个源目录', exact: true }).click()
  await expect(panel.getByRole('button', { name: '授权一个源目录', exact: true })).toBeEnabled()
  expect((await page.evaluate(() => window.musicBridge.listRecordingSourceRoots())).roots).toEqual([])
  await electronApp.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }) }, sourceRoot)
  await panel.getByRole('button', { name: '授权一个源目录', exact: true }).click()
  await expect(panel.getByRole('button', { name: '选择文件并校验', exact: true })).toBeEnabled()
  await electronApp.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, sourceFile)
  await loseNextOutboxReceipt(electronApp, 'recordingSources.choose', '合成校验回执丢失')
  await panel.getByRole('button', { name: '选择文件并校验', exact: true }).click()
  await expect(panel.getByText('source-e2e.wav', { exact: true })).toBeVisible()
  // 原操作的校验任务已经落库，丢失传输回执后应恢复同一份结果。
  await expect(panel.getByRole('button', { name: '重试原操作', exact: true })).toHaveCount(0)
  const jobsBeforeConfirm = (await page.evaluate(id => window.musicBridge.getDraftSources(id), saved.draftId)).tracks[0]!.jobs
  expect(jobsBeforeConfirm).toHaveLength(1)
  await expect(panel.getByRole('button', { name: '确认曲目对应', exact: true })).toBeDisabled()
  await panel.getByLabel('我已核对这份文件对应「合成关联曲目」', { exact: true }).check()
  await panel.getByRole('button', { name: '确认曲目对应', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: '源验证条件已满足' })).toBeVisible()
  expect((await page.evaluate(id => window.musicBridge.getMasterDraft(id), saved.draftId)).sourceLockEligible).toBe(true)
  expect((await page.evaluate(id => window.musicBridge.getDraftSources(id), saved.draftId)).sourceLockEligible).toBe(true)
  expect((await page.evaluate(id => window.musicBridge.getDraftSources(id), saved.draftId)).tracks[0]!.jobs.map(job => job.id)).toEqual([jobsBeforeConfirm[0]!.id])
  expect(JSON.stringify(await page.evaluate(id => window.musicBridge.getDraftSources(id), saved.draftId))).not.toContain(sourceRoot)
  expect(await readFile(sourceFile)).toEqual(bytes)
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('section.source-panel.is-inline')!))
    expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await page.screenshot({ path: test.info().outputPath(`source-evidence-${size.width}.png`) })
    await panel.evaluate(el => { el.scrollTop = 0 })
    await page.screenshot({ path: test.info().outputPath(`source-panel-top-${size.width}.png`) })
  }
  await panel.getByRole('button', { name: '关闭', exact: true }).click(); await expect(trigger).toBeFocused()
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE; delete environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '实际源验证合成' }).click()
  expect((await page.evaluate(id => window.musicBridge.getDraftSources(id), saved.draftId)).sourceLockEligible).toBe(true)
  expect((await page.evaluate(() => window.musicBridge.listCollection({ offset: 0, limit: 20 }))).total).toBe(0)
  await rm(sourceFile)
  expect((await page.evaluate(id => window.musicBridge.getDraftSources(id), saved.draftId)).tracks[0]!.binding!.availability).toBe('MISSING')
  expect((await page.evaluate(id => window.musicBridge.getMasterDraft(id), saved.draftId)).sourceLockEligible).toBe(false)
})

test('V3 分面与库存：浏览不写入，明确预留、取消与冷启动保持实体守恒', async () => {
  test.setTimeout(90_000)
  const fixture = await page.evaluate(async () => {
    const api = window.musicBridge
    const albums = await api.searchPhysicalRoonAlbums('', { offset: 0, limit: 20 })
    const tracks = await api.getRoonAlbumTracks(albums.items[0]!.reference, { offset: 0, limit: 20 })
    const draft = await api.appendMasterDraft({ commandId: crypto.randomUUID(), title: '分面预留合成', programType: 'compilation', references: tracks.items.slice(0, 2).map(t => t.reference), userConfirmed: true })
    const stock = await api.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: '合成', name: '规划磁带', edition: '测试版', year: 1990, format: 'cassette', tapeType: 'II', identification: 'verified' }, lengthMinutes: 90, quantities: { sealedBlank: 2, openedBlank: 1, legacyUsed: 0, unclassified: 0 } })
    return { draftId: draft.draftId, modelId: stock.modelId }
  })
  const before = await page.evaluate(() => window.musicBridge.getPlaybackState())
  await page.locator('[data-sidebar-source="recording"]').click()
  await page.locator('.draft-card').filter({ hasText: '分面预留合成' }).click()
  const trigger = page.locator('.workbench-main').getByRole('button', { name: '估算分面与选带', exact: true })
  await expect(trigger).toBeEnabled(); await trigger.click()
  const panel = page.locator('section.media-panel.is-inline')
  await expect(panel.getByText('Roon 估算', { exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '保存分面规划', exact: true })).toBeEnabled()
  await panel.getByRole('button', { name: '关闭', exact: true }).click(); await expect(trigger).toBeFocused()
  expect((await page.evaluate(id => window.musicBridge.listMediaPlans(id), fixture.draftId)).plans).toEqual([])
  expect((await page.evaluate(id => window.musicBridge.getCollectionModel(id, { offset: 0, limit: 20 }), fixture.modelId)).copies.total).toBe(0)
  await trigger.click()
  await panel.getByLabel('确认所选设备支持这些介质').check()
  await panel.getByLabel('Type II', { exact: true }).check()
  await panel.getByRole('button', { name: '重新计算', exact: true }).click()
  await panel.getByRole('button', { name: '辅助平衡 A/B', exact: true }).click()
  await panel.getByRole('button', { name: '保存分面规划', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: '规划已保存' })).toBeVisible()
  const opened = panel.locator('[data-media-packaging="opened"]')
  await opened.getByRole('button', { name: '查看这类磁带与单盘', exact: true }).click()
  await expect(panel.getByRole('button', { name: '确认自动分配预留', exact: true })).toBeDisabled()
  await panel.getByLabel('我确认自动分配并预留一盘可用库存，暂不开始录音', { exact: true }).check()
  await panel.getByRole('button', { name: '确认自动分配预留', exact: true }).click()
  await expect(panel.getByText('MB-C-00001', { exact: true })).toBeVisible()
  const reserved = await page.evaluate(id => window.musicBridge.getCollectionModel(id, { offset: 0, limit: 20 }), fixture.modelId)
  expect(reserved.model.counts).toMatchObject({ total: 3, reserved: 1, openedBlank: 0, sealedBlank: 2 })
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { id: string; impact: string | null }[] }> } }).axe.run(document.querySelector('section.media-panel.is-inline')!))
    expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await panel.evaluate(el => { el.scrollTop = 0 })
    await page.screenshot({ path: test.info().outputPath(`media-planning-${size.width}.png`) })
  }
  await panel.getByRole('button', { name: '关闭', exact: true }).click()
  const reservedPlans = (await page.evaluate(id => window.musicBridge.listMediaPlans(id), fixture.draftId)).plans
  expect(reservedPlans).toHaveLength(1)
  expect(reservedPlans[0]!.reservation?.physicalId).toBe('MB-C-00001')
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getRecordingWorkspaceContext(id), fixture.draftId))?.selection.planId).toBe(reservedPlans[0]!.id)
  const after = await page.evaluate(() => window.musicBridge.getPlaybackState())
  expect(after.queue).toEqual(before.queue); expect(after.selectedZoneId).toEqual(before.selectedZoneId); expect(after.state).toEqual(before.state)
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.ELECTRON_RUN_AS_NODE
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  expect((await page.evaluate(id => window.musicBridge.getRecordingWorkspaceContext(id), fixture.draftId))?.selection.planId).toBe(reservedPlans[0]!.id)
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '分面预留合成' }).click()
  await page.locator('.workbench-main').getByRole('button', { name: '估算分面与选带', exact: true }).click()
  const restored = page.locator('section.media-panel.is-inline')
  await expect(restored.getByText('MB-C-00001', { exact: true })).toBeVisible()
  await restored.getByRole('button', { name: '取消这盘预留', exact: true }).click()
  await restored.getByRole('button', { name: '确认取消预留', exact: true }).click()
  await expect(restored.getByText('MB-C-00001', { exact: true })).toHaveCount(0)
  const released = await page.evaluate(id => window.musicBridge.getCollectionModel(id, { offset: 0, limit: 20 }), fixture.modelId)
  expect(released.model.counts).toMatchObject({ total: 3, reserved: 0, openedBlank: 1, sealedBlank: 2 })
  expect(released.copies.total).toBe(1); expect(released.copies.items[0]!.physicalId).toBe('MB-C-00001')
})

test('V3 分面回执丢失重试不重复预留，规划变化需确认且 DAT 不伪造双面', async () => {
  test.setTimeout(60_000)
  const fixture = await page.evaluate(async () => {
    const api = window.musicBridge, albums = await api.searchPhysicalRoonAlbums('', { offset: 0, limit: 20 })
    const tracks = await api.getRoonAlbumTracks(albums.items[0]!.reference, { offset: 0, limit: 20 })
    const draft = await api.appendMasterDraft({ commandId: crypto.randomUUID(), title: '规划回执故障合成', programType: 'continuous', references: [tracks.items[0]!.reference], userConfirmed: true })
    const stock = await api.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: '合成', name: 'DAT 规划', edition: '测试版', year: 1990, format: 'dat', tapeType: 'dat', identification: 'verified' }, lengthMinutes: 60, quantities: { sealedBlank: 0, openedBlank: 1, legacyUsed: 0, unclassified: 0 } })
    return { draftId: draft.draftId, modelId: stock.modelId }
  })
  await loseNextOutboxReceipt(electronApp, 'recordingMedia.reserve', '合成预留回执丢失')
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '规划回执故障合成' }).click()
  await page.locator('.workbench-main').getByRole('button', { name: '估算分面与选带', exact: true }).click()
  const panel = page.locator('section.media-panel.is-inline')
  // 内联子页独占录音内容区，草稿工作台不应在底层继续显示。
  await expect(page.locator('.workbench')).toHaveCount(0)
  await expect(panel).toBeVisible()
  await expect(panel.getByRole('button', { name: '保存分面规划', exact: true })).toBeEnabled()
  await panel.getByLabel('介质格式', { exact: true }).selectOption('dat')
  await panel.getByLabel('确认所选设备支持这些介质').check(); await panel.getByLabel('DAT', { exact: true }).check()
  await panel.getByRole('button', { name: '重新计算', exact: true }).click()
  await expect(panel.getByRole('heading', { name: 'Program', exact: true })).toBeVisible()
  await expect(panel.getByRole('heading', { name: 'A 面', exact: true })).toHaveCount(0)
  await expect(panel.getByLabel('默认曲间间隔（毫秒）', { exact: true })).toHaveValue('0')
  await panel.getByRole('button', { name: '保存分面规划', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: '规划已保存' })).toBeVisible()
  await panel.getByRole('button', { name: '查看这类磁带与单盘', exact: true }).click()
  await panel.getByLabel('我确认自动分配并预留一盘可用库存，暂不开始录音', { exact: true }).check(); await panel.getByRole('button', { name: '确认自动分配预留', exact: true }).click()
  await expect(panel.getByRole('alert')).toContainText('回执尚未确认')
  await expect(panel.getByRole('button', { name: '确认自动分配预留', exact: true })).toBeDisabled()
  await panel.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(panel.getByText('MB-D-00001', { exact: true })).toBeVisible()
  const stock = await page.evaluate(id => window.musicBridge.getCollectionModel(id, { offset: 0, limit: 20 }), fixture.modelId)
  expect(stock.model.counts).toMatchObject({ total: 1, reserved: 1 }); expect(stock.copies.total).toBe(1)
  await page.evaluate(async id => {
    const draft = await window.musicBridge.getMasterDraft(id)
    await window.musicBridge.updateMasterDraft({ commandId: crypto.randomUUID(), draftId: id, expectedRevision: draft.revision, title: '草稿已在其他入口修改', programType: draft.programType, trackIds: draft.tracks.map(t => t.id) })
  }, fixture.draftId)
  await panel.getByRole('button', { name: '重新计算', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: '需要重新计算并保存确认' })).toBeVisible()
  await expect(panel.getByText('MB-D-00001', { exact: true })).toBeVisible()
  await panel.getByRole('button', { name: '保存分面规划', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: '需要重新计算并保存确认' })).toHaveCount(0)
  const after = (await page.evaluate(id => window.musicBridge.listMediaPlans(id), fixture.draftId)).plans
  expect(after).toHaveLength(1); expect(after[0]!.reservation?.physicalId).toBe('MB-D-00001')
})

test('V3 母版冻结：正式 IPC 复核源、回执重试、帧级历史与冷启动', async () => {
  test.setTimeout(90_000)
  const sourceRoot = await realpath(diagnosticDirectory), sourceFile = path.join(sourceRoot, 'version-source.wav')
  const bytes = Buffer.alloc(44 + 44101 * 4)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  await writeFile(sourceFile, bytes)
  const draft = await page.evaluate(async () => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }
    const albums = await api.searchPhysicalRoonAlbums('', page), trackPages = await Promise.all(albums.items.slice(0, 2).map(album => api.getRoonAlbumTracks(album.reference, page)))
    return api.appendMasterDraft({ commandId: crypto.randomUUID(), title: '版本冻结合成', programType: 'compilation', references: trackPages.map(tracks => tracks.items[0]!.reference), userConfirmed: true })
  })
  await electronApp.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }) }, sourceRoot)
  const root = await page.evaluate(() => window.musicBridge.chooseRecordingSourceRoot(crypto.randomUUID()))
  expect(root).toBeTruthy()
  await electronApp.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, sourceFile)
  for (const trackId of draft.trackIds) {
    const result = await page.evaluate(({ draftId, trackId, rootId }) => window.musicBridge.chooseRecordingSource({ commandId: crypto.randomUUID(), draftId, trackId, rootId, acquisition: 'userFileBind' }), { draftId: draft.draftId, trackId, rootId: root!.id })
    await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getRecordingSourceJob(id), result!.id)).job?.state).toBe('completed')
    await page.evaluate(async ({ draftId, trackId }) => { const snapshot = await window.musicBridge.getDraftSources(draftId), binding = snapshot.tracks.find(t => t.trackId === trackId)!.binding!; await window.musicBridge.confirmRecordingSource({ commandId: crypto.randomUUID(), id: binding.id, draftId, trackId, userConfirmed: true }) }, { draftId: draft.draftId, trackId })
  }
  const plan = await page.evaluate(async draftId => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }
    await api.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: 'TDK', name: 'SA', edition: '合成母版验证', year: 1990, format: 'cassette', tapeType: 'II', identification: 'verified' }, lengthMinutes: 60, quantities: { openedBlank: 2, sealedBlank: 0, legacyUsed: 0, unclassified: 0 } })
    const spec = { format: 'cassette' as const, splitAfter: 2, leadInMs: 1000, tailMs: 1000, defaultGapMs: 5000, rules: [], compatibility: { confirmed: true, cassetteTypes: ['II' as const], dat: true } }
    const preview = await api.previewMediaPlan({ draftId, spec, page }), saved = await api.saveMediaPlan({ commandId: crypto.randomUUID(), draftId, expectedDraftRevision: preview.draftRevision, inputFingerprint: preview.inputFingerprint, spec })
    return api.reserveMediaPlan({ commandId: crypto.randomUUID(), planId: saved.id, expectedRevision: saved.revision, skuId: preview.candidates.items[0]!.skuId, packaging: 'opened', userConfirmed: true })
  }, draft.draftId)
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '版本冻结合成' }).click()
  await expandRecordingDetails()
  const trigger = page.locator('.extra-steps').getByRole('button', { name: '母版与版本', exact: true }); await expect(trigger).toBeVisible(); await trigger.click()
  const panel = page.locator('section.versions-panel.is-inline')
  await expect(panel.getByText('还没有冻结版本。', { exact: true })).toBeVisible()
  await panel.getByLabel('已保存的规划', { exact: true }).selectOption(plan.id)
  await panel.getByLabel('规划采样率', { exact: true }).selectOption('96000')
  await panel.getByRole('button', { name: '预览冻结提案', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '创建新母版', exact: true })).toBeVisible()
  await expect(panel.getByText('480,000 帧曲间静音', { exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '确认并复核冻结', exact: true })).toBeDisabled()
  expect((await page.evaluate(id => window.musicBridge.listMasterVersions(id), draft.draftId)).masters).toEqual([])
  await loseNextOutboxReceipt(electronApp, 'recordingVersions.freeze', '合成冻结回执丢失')
  await panel.getByLabel('我确认曲目、源、曲间规则和此布局，冻结后保留历史版本', { exact: true }).check()
  await panel.getByRole('button', { name: '确认并复核冻结', exact: true }).click()
  await expect(panel.getByRole('button', { name: '重试原操作', exact: true })).toBeVisible()
  await panel.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: '母版与布局已冻结' })).toBeVisible()
  const history = await page.evaluate(id => window.musicBridge.listMasterVersions(id), draft.draftId)
  expect(history.masters).toHaveLength(1); expect(history.layouts).toHaveLength(1); expect(history.jobs).toHaveLength(1)
  expect(history.layouts[0]!.timeline.sides[0]!.tracks[0]!.endFrame).toBe(192002)
  expect(history.layouts[0]!.reservation.physicalId).toBe(plan.reservation!.physicalId)
  expect(JSON.stringify(history)).not.toContain(sourceRoot); expect(await readFile(sourceFile)).toEqual(bytes)
  await panel.getByText('查看布局 L1', { exact: true }).click()
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size); expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('section.versions-panel.is-inline')!))
    expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await panel.evaluate(el => { el.scrollTop = 0 })
    await page.screenshot({ path: test.info().outputPath(`master-versions-${size.width}.png`) })
    await panel.locator('.history-item').first().scrollIntoViewIfNeeded()
    await page.screenshot({ path: test.info().outputPath(`master-versions-history-${size.width}.png`) })
  }
  await panel.getByRole('button', { name: '关闭', exact: true }).click(); await expect(trigger).toBeFocused()
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE; delete environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '版本冻结合成' }).click()
  await expandRecordingDetails(); await page.locator('.extra-steps').getByRole('button', { name: '母版与版本', exact: true }).click()
  await expect(page.getByText('查看布局 L1', { exact: true })).toBeVisible()
  expect(await page.evaluate(id => window.musicBridge.listMasterVersions(id), draft.draftId)).toEqual(history)
})

test('V3 Logic 工作区：原生授权、确认复制、回执重试、Finder 与冷启动历史', async () => {
  test.setTimeout(210_000)
  const step = async <T>(name: string, run: () => Promise<T>, limitMs = 15_000): Promise<T> => {
    const log = test.info().outputPath('logic-steps.jsonl')
    await appendFile(log, JSON.stringify({ name, state: 'start', at: Date.now() }) + '\n')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([run(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`J09步骤超时：${name}`)), limitMs) })])
      await appendFile(log, JSON.stringify({ name, state: 'complete', at: Date.now() }) + '\n')
      return result
    } catch (error) {
      await appendFile(log, JSON.stringify({ name, state: 'failed', at: Date.now(), error: String(error) }) + '\n')
      await writeFile(test.info().outputPath('logic-browser-evidence-at-failure.json'), JSON.stringify(browserEvidence, null, 2))
      if (name === 'accepted-recovery-close-app') {
        // 失败仍然是失败；只结束本例自行启动的合成进程，避免挂起污染后续用例。
        await writeFile(test.info().outputPath('logic-forced-stop.json'), JSON.stringify({ pid: electronApp.process().pid, reason: '退出步骤超过独立期限，保留失败证据后清理本例进程' }))
        electronApp.process().kill('SIGKILL')
      }
      throw error
    } finally { if (timer) clearTimeout(timer) }
  }
  const directory = await realpath(diagnosticDirectory), sourceRoot = path.join(directory, 'preparation-source'), target = path.join(directory, 'logic-target'), zipTarget = path.join(directory, 'Logic-Workspace.zip'); await mkdir(sourceRoot); await mkdir(target)
  const browserEvidence = { consoleErrors: [] as string[], pageErrors: [] as string[], failedRequests: [] as string[], httpErrors: [] as string[] }
  const mainExceptions: { message: string; stack?: string }[] = []
  const captureMainLifecycle = (app: ElectronApplication): void => {
    const child = app.process()
    const lifecyclePath = test.info().outputPath('logic-main-lifecycle.jsonl'), inspectorPath = test.info().outputPath('logic-inspector-stderr.log'), exitPath = test.info().outputPath('logic-process-exit.jsonl'), exceptionPath = test.info().outputPath('logic-main-uncaught.jsonl')
    let pending = ''
    child.stdout?.on('data', (chunk: Buffer | string) => {
      pending += chunk.toString()
      const lines = pending.split('\n'); pending = lines.pop() ?? ''
      for (const line of lines) if (line.startsWith('TASK078_LIFECYCLE ')) {
        void appendFile(lifecyclePath, line.slice('TASK078_LIFECYCLE '.length) + '\n').catch(() => undefined)
      }
      for (const line of lines) if (line.startsWith('TASK078_UNCAUGHT ')) {
        mainExceptions.push(JSON.parse(line.slice('TASK078_UNCAUGHT '.length)) as { message: string; stack?: string })
        void appendFile(exceptionPath, line.slice('TASK078_UNCAUGHT '.length) + '\n').catch(() => undefined)
      }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const lines = chunk.toString().split('\n').filter(line => /Debugger|debugger|DevTools/u.test(line))
      if (lines.length) void appendFile(inspectorPath, lines.join('\n') + '\n').catch(() => undefined)
    })
    child.once('exit', (code, signal) => { void appendFile(exitPath, JSON.stringify({ pid: child.pid, code, signal }) + '\n').catch(() => undefined) })
  }
  captureMainLifecycle(electronApp)
  await electronApp.evaluate(() => { process.on('uncaughtExceptionMonitor', error => { process.stdout.write('TASK078_UNCAUGHT ' + JSON.stringify({ message: error.message, stack: error.stack }) + '\n') }) })
  const observePage = (window: Page): void => {
    window.on('console', message => { if (message.type() === 'error') browserEvidence.consoleErrors.push(message.text()) })
    window.on('pageerror', error => browserEvidence.pageErrors.push(error.message))
    window.on('requestfailed', request => browserEvidence.failedRequests.push(`${request.url()} ${request.failure()?.errorText ?? ''}`))
    window.on('response', response => { if (response.status() >= 400) browserEvidence.httpErrors.push(`${response.status()} ${response.url()}`) })
  }
  const captureGeometry = async (label: string): Promise<void> => {
    const native = await electronApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('musicbridge://app/'))
      if (!window) throw new Error('正式主窗口未找到')
      return { bounds: window.getBounds(), contentBounds: window.getContentBounds(), zoomFactor: window.webContents.getZoomFactor() }
    })
    const renderer = await page.evaluate(() => ({ innerWidth, innerHeight, devicePixelRatio, visualViewport: window.visualViewport
      ? { width: window.visualViewport.width, height: window.visualViewport.height, scale: window.visualViewport.scale } : null }))
    await writeFile(test.info().outputPath(`${label}-geometry.json`), JSON.stringify({ native, renderer }, null, 2))
  }
  observePage(page)
  const preloadStatus = await page.evaluate(() => ({
    available: typeof window.musicBridge === 'object',
    canChoosePreparationZipTarget: typeof window.musicBridge?.choosePreparationZipTarget === 'function',
    canListPreparations: typeof window.musicBridge?.listPreparations === 'function',
  }))
  expect(preloadStatus).toEqual({ available: true, canChoosePreparationZipTarget: true, canListPreparations: true })
  const offlineCover = await page.evaluate(url => new Promise<{ loaded: boolean; width: number; height: number }>(resolve => {
    const image = new Image()
    image.onload = () => resolve({ loaded: true, width: image.naturalWidth, height: image.naturalHeight })
    image.onerror = () => resolve({ loaded: false, width: image.naturalWidth, height: image.naturalHeight })
    image.src = url
  }), syntheticCoverUrl)
  expect(offlineCover).toMatchObject({ loaded: true, width: 160, height: 160 })
  await writeFile(test.info().outputPath('logic-startup-preload.json'), JSON.stringify({
    observationBoundary: '首次取得 Playwright 主窗口后、合成业务设置前；不是导航前网络或 preload 执行时刻。',
    preloadStatus,
  }, null, 2))
  const sourceFile = path.join(sourceRoot, 'preparation-source.wav')
  const bytes = Buffer.alloc(44 + 44101 * 4)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  await writeFile(sourceFile, bytes)
  const draft = await page.evaluate(async () => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }
    const albums = await api.searchPhysicalRoonAlbums('', page), trackPages = await Promise.all(albums.items.slice(0, 2).map(album => api.getRoonAlbumTracks(album.reference, page)))
    return api.appendMasterDraft({ commandId: crypto.randomUUID(), title: 'Logic 工作区合成', programType: 'compilation', references: trackPages.map(tracks => tracks.items[0]!.reference), userConfirmed: true })
  })
  await electronApp.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }) }, sourceRoot)
  const root = await page.evaluate(() => window.musicBridge.chooseRecordingSourceRoot(crypto.randomUUID()))
  expect(root).toBeTruthy()
  await electronApp.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, sourceFile)
  for (const trackId of draft.trackIds) {
    const result = await page.evaluate(({ draftId, trackId, rootId }) => window.musicBridge.chooseRecordingSource({ commandId: crypto.randomUUID(), draftId, trackId, rootId, acquisition: 'userFileBind' }), { draftId: draft.draftId, trackId, rootId: root!.id })
    await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getRecordingSourceJob(id), result!.id)).job?.state).toBe('completed')
    await page.evaluate(async ({ draftId, trackId }) => { const snapshot = await window.musicBridge.getDraftSources(draftId), binding = snapshot.tracks.find(t => t.trackId === trackId)!.binding!; await window.musicBridge.confirmRecordingSource({ commandId: crypto.randomUUID(), id: binding.id, draftId, trackId, userConfirmed: true }) }, { draftId: draft.draftId, trackId })
  }
  const plan = await page.evaluate(async draftId => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }
    await api.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: 'TDK', name: 'SA', edition: '合成工作区验证', year: 1990, format: 'cassette', tapeType: 'II', identification: 'verified' }, lengthMinutes: 60, quantities: { openedBlank: 2, sealedBlank: 0, legacyUsed: 0, unclassified: 0 } })
    const spec = { format: 'cassette' as const, splitAfter: 2, leadInMs: 1000, tailMs: 1000, defaultGapMs: 5000, rules: [], compatibility: { confirmed: true, cassetteTypes: ['II' as const], dat: true } }
    const preview = await api.previewMediaPlan({ draftId, spec, page }), saved = await api.saveMediaPlan({ commandId: crypto.randomUUID(), draftId, expectedDraftRevision: preview.draftRevision, inputFingerprint: preview.inputFingerprint, spec })
    return api.reserveMediaPlan({ commandId: crypto.randomUUID(), planId: saved.id, expectedRevision: saved.revision, skuId: preview.candidates.items[0]!.skuId, packaging: 'opened', userConfirmed: true })
  }, draft.draftId)

  const frozen = await page.evaluate(async planId => { const api = window.musicBridge, p = await api.previewMasterVersions({ planId, sampleRate: 96000 }); return api.freezeMasterVersions({ commandId: crypto.randomUUID(), planId, sampleRate: 96000, proposalFingerprint: p.proposalFingerprint, userConfirmed: true }) }, plan.id)
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getMasterVersionJob(id), frozen.id)).job?.state).toBe('completed')
  const versions = await page.evaluate(id => window.musicBridge.listMasterVersions(id), draft.draftId)
  expect(versions.layouts).toHaveLength(1)
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: 'Logic 工作区合成' }).click()
  const context = page.getByTestId('recording-next-step')
  await context.locator('.next-details > summary').click()
  await context.getByRole('combobox', { name: '本次媒体规划', exact: true }).selectOption(plan.id)
  await expect(context.getByRole('combobox', { name: '本次冻结布局', exact: true })).toBeEnabled()
  await context.getByRole('combobox', { name: '本次冻结布局', exact: true }).selectOption(versions.layouts[0]!.id)
  await context.getByRole('combobox', { name: '本次处理路径', exact: true }).selectOption('logic')
  await expect(context.getByRole('combobox', { name: '本次处理路径', exact: true })).toHaveValue('logic')
  await page.screenshot({ path: test.info().outputPath('logic-explicit-context.png') })
  await expandRecordingDetails()
  const trigger = page.locator('.extra-steps').getByRole('button', { name: 'Logic 工作区', exact: true }); await expect(trigger).toBeVisible(); await trigger.click()
  const panel = page.locator('.recording-subpage .preparation-panel')
  await expect(panel).toBeVisible()
  await expect(panel.getByText('尚无工作区。先选择冻结布局和目标目录。', { exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '预览工作区', exact: true })).toBeDisabled()
  await electronApp.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }) })
  await panel.getByRole('button', { name: '选择目标目录', exact: true }).click()
  expect((await page.evaluate(() => window.musicBridge.listPreparationDestinations())).destinations).toEqual([])
  await electronApp.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, sourceRoot)
  await panel.getByRole('button', { name: '选择目标目录', exact: true }).click()
  await expect(panel.getByRole('alert')).toContainText('请求未接受')
  await expect(panel.getByRole('button', { name: '关闭', exact: true })).toBeEnabled()
  expect((await page.evaluate(() => window.musicBridge.listPreparationDestinations())).destinations).toEqual([])
  await electronApp.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, target)
  await panel.getByRole('button', { name: '选择目标目录', exact: true }).click()
  await expect(panel.getByLabel('工作区目标', { exact: true })).not.toHaveValue('')
  await panel.getByRole('button', { name: '预览工作区', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '准备交给 Logic', exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '确认并生成工作副本', exact: true })).toBeDisabled()
  expect(await readdir(target)).toEqual([])
  await loseNextOutboxReceipt(electronApp, 'recordingPreparation.start', '合成工作区回执丢失')
  await panel.getByLabel('我确认生成独立工作副本；不修改源文件，不自动控制 Logic', { exact: true }).check()
  await panel.getByRole('button', { name: '确认并生成工作副本', exact: true }).click()
  await expect(panel.getByRole('button', { name: '重试原操作', exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '关闭', exact: true })).toBeDisabled()
  await panel.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(panel.getByRole('status').filter({ hasText: '工作区已生成' })).toBeVisible()
  const history = await page.evaluate(id => window.musicBridge.listPreparations(id), draft.draftId)
  expect(history.workspaces).toHaveLength(1); expect(history.jobs).toHaveLength(1); expect(history.workspaces[0]!.executionReady).toBe(false)
  expect(JSON.stringify(history)).not.toContain(target); expect(JSON.stringify(history)).not.toContain(sourceRoot)
  const directories = await readdir(target); expect(directories).toHaveLength(1)
  const workspace = path.join(target, directories[0]!), manifest = JSON.parse(await readFile(path.join(workspace, 'Manifest.json'), 'utf8'))
  expect(manifest.layoutVersionId).toBe(history.workspaces[0]!.layoutVersionId)
  expect(await readFile(path.join(workspace, 'Sources', '001.wav'))).toEqual(bytes); expect(await readFile(sourceFile)).toEqual(bytes)
  expect((await stat(path.join(workspace, 'Bounce Targets', 'A'))).isDirectory()).toBe(true)
  // 草稿、源绑定、选带与冻结布局由上面的合成 API 夹具建立；以下 ZIP 闭环使用正式页面与原生另存对话框。
  const zip = panel.locator('.preparation-zip-panel')
  await expect(zip.getByRole('heading', { name: '导出 Logic ZIP', exact: true })).toBeVisible()
  await expect(zip).toContainText('ZIP 不会启动 Logic，也不是 PREP 或正式录音资产。')
  await zip.getByRole('combobox', { name: '选择 ZIP 工作区', exact: true }).selectOption(history.workspaces[0]!.id)
  await expect(zip.getByRole('button', { name: '预览 ZIP 内容', exact: true })).toBeDisabled()
  await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog }, zipTarget)
  await zip.getByRole('button', { name: '选择 ZIP 另存位置', exact: true }).click()
  await expect(zip).toContainText('Logic-Workspace.zip')
  expect(await readdir(directory)).not.toContain('Logic-Workspace.zip')
  await zip.getByRole('button', { name: '预览 ZIP 内容', exact: true }).click()
  await expect(zip.getByText(/工作区 Manifest SHA-256：/u)).toBeVisible()
  await expect(zip.getByRole('button', { name: '确认并生成 ZIP', exact: true })).toBeDisabled()
  expect(await readdir(directory)).not.toContain('Logic-Workspace.zip')
  await zip.scrollIntoViewIfNeeded()
  await page.screenshot({ path: test.info().outputPath('logic-zip-preview-before-approval.png') })
  await zip.getByRole('checkbox', { name: '我确认将此工作区打包另存为 ZIP；不覆盖已有文件、不自动处理音频', exact: true }).check()
  await zip.getByRole('button', { name: '确认并生成 ZIP', exact: true }).click()
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.listPreparationZips(id), draft.draftId)).jobs[0]?.state).toBe('completed')
  const zipHistory = await page.evaluate(id => window.musicBridge.listPreparationZips(id), draft.draftId)
  expect(zipHistory.jobs).toHaveLength(1)
  const zipBytes = await readFile(zipTarget)
  const zipHash = createHash('sha256').update(zipBytes).digest('hex')
  expect(zipHistory.jobs[0]).toMatchObject({ workspaceId: history.workspaces[0]!.id, targetLabel: 'Logic-Workspace.zip', zipSha256: zipHash, zipBytes: zipBytes.length })
  const archiveEntries = execFileSync('unzip', ['-Z1', zipTarget], { encoding: 'utf8' }).trim().split('\n')
  expect(archiveEntries).toEqual(expect.arrayContaining(['Manifest.json', 'Sources/001.wav', 'Bounce Targets/A/']))
  expect(execFileSync('unzip', ['-p', zipTarget, 'Sources/001.wav'])).toEqual(bytes)
  expect(await readFile(path.join(workspace, 'Sources', '001.wav'))).toEqual(bytes)
  expect(await readFile(sourceFile)).toEqual(bytes)
  const zipHistoryDetails = zip.locator('details').filter({ hasText: 'ZIP 导出记录' })
  await expect(zipHistoryDetails.locator('summary')).toBeVisible()
  await zipHistoryDetails.locator('summary').click()
  await expect(zipHistoryDetails).toContainText(zipHash)
  await page.setViewportSize({ width: 1440, height: 900 })
  await captureGeometry('logic-zip-light-1440')
  await zip.scrollIntoViewIfNeeded()
  await page.screenshot({ path: test.info().outputPath('logic-zip-completed-light-1440.png') })
  await zip.getByRole('button', { name: '选择 ZIP 另存位置', exact: true }).click()
  await expect(zip.getByRole('alert')).toContainText('另存目标未获授权')
  expect(createHash('sha256').update(await readFile(zipTarget)).digest('hex')).toBe(zipHash)
  expect((await page.evaluate(id => window.musicBridge.listPreparationZips(id), draft.draftId)).jobs).toEqual(zipHistory.jobs)
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size); expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('.recording-subpage .preparation-panel')!))
    expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await panel.evaluate(el => { el.scrollTop = 0 }); await page.screenshot({ path: test.info().outputPath(`logic-preparation-${size.width}.png`) })
    await panel.locator('.workspace-item').first().scrollIntoViewIfNeeded(); await page.screenshot({ path: test.info().outputPath(`logic-preparation-history-${size.width}.png`) })
    if (size.width === 720) {
      const narrowGeometry = async (): Promise<unknown> => page.evaluate(() => {
        const scroller = document.querySelector('.content-scroll'), summary = document.querySelector('.preparation-zip-panel details summary'), player = document.querySelector('.global-player')
        if (!scroller || !summary || !player) throw new Error('窄窗可达性几何节点缺失')
        const target = summary.getBoundingClientRect(), cover = player.getBoundingClientRect()
        const x = Math.max(target.left, Math.min(target.right - 1, target.left + target.width / 2)), y = Math.max(target.top, Math.min(target.bottom - 1, target.top + target.height / 2))
        return { scrollTop: scroller.scrollTop, clientHeight: scroller.clientHeight, scrollHeight: scroller.scrollHeight,
          target: { top: target.top, bottom: target.bottom, left: target.left, right: target.right },
          player: { top: cover.top, bottom: cover.bottom, left: cover.left, right: cover.right },
          hit: document.elementFromPoint(x, y)?.className ?? null }
      })
      await writeFile(test.info().outputPath('logic-zip-narrow-before-wheel.json'), JSON.stringify(await narrowGeometry(), null, 2))
      await page.mouse.move(500, 180)
      await page.mouse.wheel(0, 10_000)
      await expect.poll(async () => (await page.locator('.content-scroll').evaluate(el => el.scrollTop + el.clientHeight >= el.scrollHeight - 1))).toBe(true)
      await writeFile(test.info().outputPath('logic-zip-narrow-after-wheel.json'), JSON.stringify(await narrowGeometry(), null, 2))
      await page.screenshot({ path: test.info().outputPath('logic-zip-narrow-after-wheel.png') })
      await step('narrow-history-close', () => zipHistoryDetails.locator('summary').click({ timeout: 5_000 }))
      await step('narrow-history-open', () => zipHistoryDetails.locator('summary').click({ timeout: 5_000 }))
    }
  }
  await step('finder-hook-main', () => electronApp.evaluate(({ shell }) => { shell.openPath = async p => { (globalThis as typeof globalThis & { preparationOpened?: string }).preparationOpened = p; return '' } }))
  await step('finder-click', () => panel.getByRole('button', { name: '在 Finder 中打开', exact: true }).click({ timeout: 5_000 }))
  await step('finder-receipt', () => expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { preparationOpened?: string }).preparationOpened)).toBe(workspace))
  await step('close-preparation', () => panel.getByRole('button', { name: '关闭', exact: true }).click({ timeout: 5_000 }))
  const closeFocus = await step('close-focus-read', () => page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? null,
    label: document.activeElement?.textContent?.trim() ?? null,
    detailsOpen: document.querySelector<HTMLDetailsElement>('.extra-steps')?.open ?? null,
  })))
  // 合成第二份独立 ZIP 仅用于制造“Core 已接受、Renderer 待核对”的冷启原号；不替代上方的正式 UI 操作证据。
  const receiptTarget = path.join(directory, 'Logic-Receipt.zip')
  await step('accepted-recovery-dialog', () => electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog }, receiptTarget))
  const acceptedRecovery = await step('accepted-recovery-public-api', () => page.evaluate(async workspaceId => {
    const api = window.musicBridge, target = await api.choosePreparationZipTarget(workspaceId)
    if (!target) throw new Error('合成回执目标未选择')
    const proposal = await api.previewPreparationZip({ workspaceId, targetId: target.id })
    const request = { commandId: crypto.randomUUID(), workspaceId, targetId: target.id, proposalFingerprint: proposal.proposalFingerprint, userConfirmed: true as const }
    const job = await api.startPreparationZip(request)
    const { datasetId } = await api.getCommandOutbox()
    const windowEpoch = sessionStorage.getItem('musicbridge.preparationZip.windowEpoch.v1')
    if (!windowEpoch) throw new Error('ZIP 窗口恢复身份不存在')
    localStorage.setItem(`musicbridge.preparationZip.pending.v1.${datasetId}.${proposal.draftId}`,
      JSON.stringify({ kind: 'start', request, draftId: proposal.draftId, workspaceId, windowEpoch }))
    return { request, jobId: job.id, datasetId }
  }, history.workspaces[0]!.id))
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getPreparationZipJob(id), acceptedRecovery.jobId)).job?.state).toBe('completed')
  const recoveryHistory = await page.evaluate(id => window.musicBridge.listPreparationZips(id), draft.draftId)
  expect(recoveryHistory.jobs.map(job => job.id)).toContain(acceptedRecovery.jobId)
  const firstLaunchNetworkEvidence = await electronApp.evaluate(() => (globalThis as typeof globalThis & {
    __musicBridgeUiE2eNetworkEvidence?: { installedBeforeWindow: boolean; localCoverResponses: number; localAvatarResponses: number; blockedExternalAttempts: number; blockedHosts: string[] }
  }).__musicBridgeUiE2eNetworkEvidence)
  expect(firstLaunchNetworkEvidence).toMatchObject({ installedBeforeWindow: true, blockedExternalAttempts: 0, blockedHosts: [] })
  const firstProcess = electronApp.process()
  await step('accepted-recovery-close-app', () => electronApp.close())
  expect(firstProcess.exitCode).toBe(0)
  expect(mainExceptions).toEqual([])
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_UI_E2E_OFFLINE: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE; delete environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  captureMainLifecycle(electronApp)
  await electronApp.evaluate(() => { process.on('uncaughtExceptionMonitor', error => { process.stdout.write('TASK078_UNCAUGHT ' + JSON.stringify({ message: error.message, stack: error.stack }) + '\n') }) })
  observePage(page)
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: 'Logic 工作区合成' }).click()
  await expandRecordingDetails(); await page.locator('.extra-steps').getByRole('button', { name: 'Logic 工作区', exact: true }).click()
  await expect(page.getByRole('button', { name: '在 Finder 中打开', exact: true })).toBeVisible()
  expect(await page.evaluate(id => window.musicBridge.listPreparations(id), draft.draftId)).toEqual(history)
  expect(await page.evaluate(id => window.musicBridge.listPreparationZips(id), draft.draftId)).toEqual(recoveryHistory)
  expect(createHash('sha256').update(await readFile(zipTarget)).digest('hex')).toBe(zipHash)
  const coldZip = page.locator('.recording-subpage .preparation-panel .preparation-zip-panel')
  await expect(coldZip.getByRole('combobox', { name: '选择 ZIP 工作区', exact: true })).toHaveValue(history.workspaces[0]!.id)
  await expect.poll(() => page.evaluate(({ datasetId, draftId }) => localStorage.getItem(`musicbridge.preparationZip.pending.v1.${datasetId}.${draftId}`),
    { datasetId: acceptedRecovery.datasetId, draftId: draft.draftId })).toBeNull()
  expect((await page.evaluate(id => window.musicBridge.listPreparationZips(id), draft.draftId)).jobs).toHaveLength(2)
  const coldZipHistory = coldZip.locator('details').filter({ hasText: 'ZIP 导出记录' })
  await expect(coldZipHistory.locator('summary')).toBeVisible()
  await coldZipHistory.locator('summary').click()
  await expect(coldZipHistory).toContainText(zipHash)
  await coldZipHistory.scrollIntoViewIfNeeded()
  await page.screenshot({ path: test.info().outputPath('logic-zip-cold-boot-history.png') })
  await captureGeometry('logic-zip-cold-boot')
  const rejectedTarget = path.join(directory, 'Logic-Rejected.zip')
  await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog }, rejectedTarget)
  const rejectedRecovery = await page.evaluate(async workspaceId => {
    const api = window.musicBridge, target = await api.choosePreparationZipTarget(workspaceId)
    if (!target) throw new Error('拒绝恢复目标未选择')
    const proposal = await api.previewPreparationZip({ workspaceId, targetId: target.id })
    const request = { commandId: crypto.randomUUID(), workspaceId, targetId: target.id, proposalFingerprint: '0'.repeat(64), userConfirmed: true as const }
    let rejection = ''
    try { await api.startPreparationZip(request) } catch (error) { rejection = String(error) }
    if (!rejection.includes('INVALID_IPC_REQUEST')) throw new Error(`预期明确拒绝，实际：${rejection}`)
    const receipt = await api.getPreparationZipReceipt({ kind: 'start', request })
    if (receipt.job !== null) throw new Error('明确拒绝的原号不应有已接受回执')
    const { datasetId } = await api.getCommandOutbox()
    const windowEpoch = sessionStorage.getItem('musicbridge.preparationZip.windowEpoch.v1')
    if (!windowEpoch) throw new Error('ZIP 窗口恢复身份不存在')
    localStorage.setItem(`musicbridge.preparationZip.pending.v1.${datasetId}.${proposal.draftId}`,
      JSON.stringify({ kind: 'start', request, draftId: proposal.draftId, workspaceId, windowEpoch }))
    return { request, datasetId, rejection, preRestartStatus: receipt.status }
  }, history.workspaces[0]!.id)
  await electronApp.close()
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  observePage(page)
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: 'Logic 工作区合成' }).click()
  // 第二次退出时仍在 Logic 子页；冷启应恢复同一页与原回执，而不是回到工作台重新选择。
  await expect(page.locator('.recording-subpage .preparation-panel')).toBeVisible()
  const rejectedPanel = page.locator('.recording-subpage .preparation-panel .preparation-zip-panel')
  await expect(rejectedPanel.getByRole('alert')).toContainText('未被 Core 接受，旧目标已失效且不会再提交')
  await expect.poll(() => page.evaluate(({ datasetId, draftId }) => localStorage.getItem(`musicbridge.preparationZip.pending.v1.${datasetId}.${draftId}`),
    { datasetId: rejectedRecovery.datasetId, draftId: draft.draftId })).toBeNull()
  await expect(stat(rejectedTarget)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await page.evaluate(id => window.musicBridge.listPreparationZips(id), draft.draftId)).jobs).toEqual(recoveryHistory.jobs)
  await page.screenshot({ path: test.info().outputPath('logic-zip-cold-boot-rejected-recovery.png') })
  const mainNetworkEvidence = await electronApp.evaluate(() => (globalThis as typeof globalThis & {
    __musicBridgeUiE2eNetworkEvidence?: { installedBeforeWindow: boolean; localCoverResponses: number; localAvatarResponses: number; blockedExternalAttempts: number; blockedHosts: string[] }
  }).__musicBridgeUiE2eNetworkEvidence)
  expect(mainNetworkEvidence).toMatchObject({ installedBeforeWindow: true, blockedExternalAttempts: 0, blockedHosts: [] })
  expect(mainExceptions).toEqual([])
  await writeFile(test.info().outputPath('logic-zip-evidence.json'), JSON.stringify({
    sourceHash: createHash('sha256').update(bytes).digest('hex'), zipHash, zipBytes: zipBytes.length, archiveEntries,
    workspaceId: history.workspaces[0]!.id, zipJobId: zipHistory.jobs[0]!.id,
    acceptedRecovery, rejectedRecovery, recoveryHistoryJobIds: recoveryHistory.jobs.map(job => job.id),
    setupBoundary: '合成草稿、源绑定、库存、分面与冻结布局经正式 Preload API 建立；工作区和 ZIP 的原生选择、预览、批准、拒写及冷启经正式 App 界面。',
    observationBoundary: 'Renderer console/pageError 监听在首次窗口创建后安装；HTTP(S) 主进程拦截在建窗前安装。本台账分别记录两者，不把 CSP meta 提示算为 pageError。',
    mainNetworkEvidence: { firstLaunch: firstLaunchNetworkEvidence, coldLaunch: mainNetworkEvidence },
    closeFocus, browserEvidence, offlineCover,
  }, null, 2))
  expect(closeFocus).toMatchObject({ tag: 'BUTTON', label: 'Logic 工作区', detailsOpen: true })
})

for (const emptyB of [false, true]) test(`V3 PREP：原始 Render 保存、人工 Marker、差异接受与冷启动历史 · ${emptyB ? '空 B 面' : 'A/B'}`, async () => {
  test.setTimeout(90_000)
  const directory = await realpath(diagnosticDirectory), sourceRoot = path.join(directory, 'preparation-source'), target = path.join(directory, 'logic-target'); await mkdir(sourceRoot); await mkdir(target)
  const sourceFile = path.join(sourceRoot, 'preparation-source.wav')
  const bytes = Buffer.alloc(44 + 44101 * 4)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  await writeFile(sourceFile, bytes)
  const draft = await page.evaluate(async () => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }
    const albums = await api.searchPhysicalRoonAlbums('', page), trackPages = await Promise.all(albums.items.slice(0, 2).map(album => api.getRoonAlbumTracks(album.reference, page)))
    return api.appendMasterDraft({ commandId: crypto.randomUUID(), title: 'PREP 合成草稿', programType: 'compilation', references: trackPages.map(tracks => tracks.items[0]!.reference), userConfirmed: true })
  })
  await electronApp.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }) }, sourceRoot)
  const root = await page.evaluate(() => window.musicBridge.chooseRecordingSourceRoot(crypto.randomUUID()))
  expect(root).toBeTruthy()
  await electronApp.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, sourceFile)
  for (const trackId of draft.trackIds) {
    const result = await page.evaluate(({ draftId, trackId, rootId }) => window.musicBridge.chooseRecordingSource({ commandId: crypto.randomUUID(), draftId, trackId, rootId, acquisition: 'userFileBind' }), { draftId: draft.draftId, trackId, rootId: root!.id })
    await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getRecordingSourceJob(id), result!.id)).job?.state).toBe('completed')
    await page.evaluate(async ({ draftId, trackId }) => { const snapshot = await window.musicBridge.getDraftSources(draftId), binding = snapshot.tracks.find(t => t.trackId === trackId)!.binding!; await window.musicBridge.confirmRecordingSource({ commandId: crypto.randomUUID(), id: binding.id, draftId, trackId, userConfirmed: true }) }, { draftId: draft.draftId, trackId })
  }
  const plan = await page.evaluate(async ({ draftId, emptyB }) => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }
    await api.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: 'TDK', name: 'SA', edition: '合成工作区验证', year: 1990, format: 'cassette', tapeType: 'II', identification: 'verified' }, lengthMinutes: 60, quantities: { openedBlank: 2, sealedBlank: 0, legacyUsed: 0, unclassified: 0 } })
    const spec = { format: 'cassette' as const, splitAfter: emptyB ? 2 : 1, leadInMs: 1000, tailMs: 1000, defaultGapMs: 5000, rules: [], compatibility: { confirmed: true, cassetteTypes: ['II' as const], dat: true } }
    const preview = await api.previewMediaPlan({ draftId, spec, page }), saved = await api.saveMediaPlan({ commandId: crypto.randomUUID(), draftId, expectedDraftRevision: preview.draftRevision, inputFingerprint: preview.inputFingerprint, spec })
    return api.reserveMediaPlan({ commandId: crypto.randomUUID(), planId: saved.id, expectedRevision: saved.revision, skuId: preview.candidates.items[0]!.skuId, packaging: 'opened', userConfirmed: true })
  }, { draftId: draft.draftId, emptyB })

  const frozen = await page.evaluate(async planId => { const api = window.musicBridge, p = await api.previewMasterVersions({ planId, sampleRate: 96000 }); return api.freezeMasterVersions({ commandId: crypto.randomUUID(), planId, sampleRate: 96000, proposalFingerprint: p.proposalFingerprint, userConfirmed: true }) }, plan.id)
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getMasterVersionJob(id), frozen.id)).job?.state).toBe('completed')
  const context = await page.evaluate(async draftId => {
    const api = window.musicBridge, history = await api.listMasterVersions(draftId); return { master: history.masters[0]!, layout: history.layouts[0]! }
  }, draft.draftId)
  await electronApp.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, target)
  const destination = await page.evaluate(() => window.musicBridge.choosePreparationDestination(crypto.randomUUID()))
  const prepJob = await page.evaluate(async ({ layoutId, destinationId }) => { const api = window.musicBridge, proposal = await api.previewPreparation({ layoutVersionId: layoutId, destinationId }); return api.startPreparation({ commandId: crypto.randomUUID(), layoutVersionId: layoutId, destinationId, proposalFingerprint: proposal.proposalFingerprint, userConfirmed: true }) }, { layoutId: context.layout.id, destinationId: destination!.id })
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getPreparationJob(id), prepJob.id)).job?.state).toBe('completed')
  const renders: { file: string; bytes: Buffer; side: string }[] = []
  for (const side of context.layout.timeline.sides.filter(s => s.tracks.length > 0)) {
    const raw = Buffer.alloc(44 + side.totalFrames * 4); bytes.copy(raw, 0, 0, 44); raw.writeUInt32LE(raw.length - 8, 4); raw.writeUInt32LE(96000, 24); raw.writeUInt32LE(96000 * 4, 28); raw.writeUInt32LE(raw.length - 44, 40)
    const file = path.join(directory, `final-${side.name}.wav`); await writeFile(file, raw); renders.push({ file, bytes: raw, side: side.name })
  }
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: 'PREP 合成草稿' }).click()
  await selectFixtureRecordingContext(draft.draftId, 'prep')
  await expandRecordingDetails()
  const trigger = page.locator('.extra-steps').getByRole('button', { name: 'Render 与 PREP', exact: true }); await expect(trigger).toBeVisible(); await trigger.click()
  const panel = page.locator('section.prepared-panel.is-inline')
  await expect(panel.getByRole('button', { name: '核对原始 Render', exact: true })).toBeDisabled()
  await panel.getByRole('combobox', { name: /^原始 Render 保存目标/u }).selectOption(destination!.id)
  await expect(panel.getByRole('combobox', { name: /^原始 Render 保存目标/u })).toHaveValue(destination!.id)
  await electronApp.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }) })
  await panel.getByRole('button', { name: '选择 A 面 WAV', exact: true }).click()
  expect((await page.evaluate(id => window.musicBridge.listPreparedSelections(id), prepJob.id)).selections).toEqual([])
  for (const raw of renders) {
    await electronApp.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, raw.file)
    await panel.getByRole('button', { name: `选择 ${raw.side} 面 WAV`, exact: true }).click()
    await expect(panel.getByText(path.basename(raw.file), { exact: true }).first()).toBeVisible()
  }
  await panel.getByRole('button', { name: '核对原始 Render', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '确认独立保存原始 Render', exact: true })).toBeVisible()
  expect(await readdir(target)).toHaveLength(1)
  await expect(panel.getByRole('button', { name: '确认保存原始 Render', exact: true })).toBeDisabled()
  await panel.getByLabel('我确认在所选目标保存独立原始 Render；不覆盖源文件，也不作为执行派生文件', { exact: true }).check()
  await panel.getByRole('button', { name: '确认保存原始 Render', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '确认实际曲目标记', exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '生成 Conformance 报告', exact: true })).toBeDisabled()
  const importHistory = await page.evaluate(id => window.musicBridge.listPrepared(id), draft.draftId)
  expect(importHistory.jobs).toHaveLength(1)
  expect(importHistory.jobs[0]!.preparationId).toBe(prepJob.id)
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.listPrepared(id), draft.draftId)).jobs[0]?.state).toBe('completed')
  await panel.getByRole('combobox', { name: /^已保存的原始 Render/u }).selectOption(importHistory.jobs[0]!.id)
  await expect(panel.getByRole('combobox', { name: /^已保存的原始 Render/u })).toHaveValue(importHistory.jobs[0]!.id)
  await panel.getByLabel('处理谱系', { exact: true }).fill('合成 WAV；保持源与曲序，人工核对每曲边界。')
  await panel.getByRole('button', { name: '生成 Conformance 报告', exact: true }).click()
  await expect(panel.getByTestId('conformance-status')).toContainText('REJECTED')
  for (const check of await panel.getByLabel(/我已核对本曲、Exact Source 和实际帧边界/).all()) await check.check()
  const firstStart = panel.getByLabel('A 面第 1 曲实际开始帧', { exact: true }); await firstStart.fill(String(context.layout.timeline.sides[0]!.tracks[0]!.startFrame + 2))
  await panel.getByLabel(/我已核对本曲、Exact Source 和实际帧边界/).first().check()
  await panel.getByRole('button', { name: '生成 Conformance 报告', exact: true }).click(); await expect(panel.getByTestId('conformance-status')).toContainText('REJECTED')
  await panel.getByLabel('我明确接受保持曲目、源、曲序和分面的时间差异', { exact: true }).check()
  await panel.getByLabel('差异原因', { exact: true }).fill('人工确认两帧起点偏移，仍适配介质。')
  await panel.getByRole('button', { name: '生成 Conformance 报告', exact: true }).click(); await expect(panel.getByTestId('conformance-status')).toContainText('ACCEPTED_VARIANCE')
  await expect(panel.getByRole('button', { name: '冻结 PREP', exact: true })).toBeDisabled()
  await panel.getByLabel('我确认上述实际时间线，并冻结到此母版与布局；后续不得再次插入 Gap', { exact: true }).check()
  await loseNextOutboxReceipt(electronApp, 'recordingPrepared.freeze', '合成 PREP 回执丢失')
  await panel.getByRole('button', { name: '冻结 PREP', exact: true }).click(); await expect(panel.getByRole('button', { name: '重试原操作', exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '关闭', exact: true })).toBeDisabled(); await panel.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(panel.getByRole('heading', { name: 'PREP 1', exact: true })).toBeVisible()
  const history = await page.evaluate(id => window.musicBridge.listPrepared(id), draft.draftId)
  expect(history.preps).toHaveLength(1); expect(history.jobs).toHaveLength(1); expect(history.preps[0]!.conformance.status).toBe('ACCEPTED_VARIANCE'); expect(history.preps[0]!.transitionRenderingMode).toBe('Baked Into Render'); expect(history.preps[0]!.executionReady).toBe(false)
  expect(JSON.stringify(history)).not.toContain(directory)
  const rawFolder = path.join(target, `MusicBridge-OriginalRender-${history.jobs[0]!.id}`)
  for (const raw of renders) { expect(await readFile(raw.file)).toEqual(raw.bytes); expect(await readFile(path.join(rawFolder, `Originals/${raw.side}.wav`))).toEqual(raw.bytes) }
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size); expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('section.prepared-panel.is-inline')!))
    expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await panel.evaluate(el => { el.scrollTop = 0 }); await page.screenshot({ path: test.info().outputPath(`prepared-render-${size.width}.png`) })
    await panel.locator('.marker').first().evaluate(el => el.scrollIntoView({ block: 'start' })); await page.screenshot({ path: test.info().outputPath(`prepared-markers-${size.width}.png`) })
    await panel.getByRole('heading', { name: 'PREP 1', exact: true }).scrollIntoViewIfNeeded(); await page.screenshot({ path: test.info().outputPath(`prepared-history-${size.width}.png`) })
  }
  await panel.getByRole('button', { name: '关闭', exact: true }).click(); await expect(trigger).toBeFocused()
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }; delete environment.NETEASE_COOKIE; delete environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: 'PREP 合成草稿' }).click(); await expandRecordingDetails(); await page.locator('.extra-steps').getByRole('button', { name: 'Render 与 PREP', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'PREP 1', exact: true })).toBeVisible(); expect(await page.evaluate(id => window.musicBridge.listPrepared(id), draft.draftId)).toEqual(history)
  await page.locator('section.prepared-panel.is-inline').getByRole('button', { name: '关闭', exact: true }).click()
  await page.evaluate(async draftId => {
    const api = window.musicBridge
    const profile = await api.saveRecordingProfile({ commandId: crypto.randomUUID(), userConfirmed: true, content: {
      name: 'PREP 合成执行链', signalChain: [{ id: crypto.randomUUID(), kind: 'audio-interface', label: '合成链，不输出音频' }],
      defaults: { noiseReduction: null, calibration: null, recordLevel: null, preRollMs: 2000 }, compatibility: { confirmed: true, cassetteTypes: ['II'], dat: false },
      executionFormat: { sampleRate: 96000, channelCount: 2, channelLayout: 'stereo', internalProcessingPrecision: 'integer-bit-copy', outputSampleFormat: 'pcm-s16le', resamplerImplementation: 'none', resamplerVersion: 'not-applied', ditherPolicy: 'none', channelMapping: 'identity', outputBackend: { id: 'isolated-no-output', version: '1' } },
    } })
    await api.saveRecordingSession({ commandId: crypto.randomUUID(), draftId, expectedRevision: 0, profileVersionId: profile.id, overrides: {}, userConfirmed: true })
  }, draft.draftId)
  await selectFixtureRecordingContext(draft.draftId, 'prep', history.preps[0]!.id)
  await page.getByRole('button', { name: '录音参数与执行资产', exact: true }).click()
  const executionPanel = page.locator('section.execution-panel.is-inline')
  await executionPanel.getByRole('combobox', { name: '执行来源', exact: true }).selectOption('prepared-reference')
  await executionPanel.getByRole('combobox', { name: '兼容 PREP', exact: true }).selectOption(history.preps[0]!.id)
  const beforeExecution = await readdir(target)
  await executionPanel.getByRole('button', { name: '预览执行资产', exact: true }).click()
  await expect(executionPanel.getByRole('heading', { name: '确认执行资产', exact: true })).toBeVisible()
  expect(await readdir(target)).toEqual(beforeExecution)
  await executionPanel.getByLabel('我确认准备上述执行资产；不开始录音，不自动删除文件', { exact: true }).check()
  await executionPanel.getByRole('button', { name: '确认并准备执行资产', exact: true }).click()
  await expect(executionPanel.getByRole('heading', { name: '执行资产 1', exact: true })).toBeVisible()
  const execution = await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId)
  expect(execution.assets).toHaveLength(1); expect(execution.assets[0]!.mode).toBe('prepared-reference')
  expect(execution.assets[0]!.preparedVersionId).toBe(history.preps[0]!.id)
  expect(execution.assets[0]!.audio).toHaveLength(emptyB ? 1 : 2)
  expect(await readdir(path.join(target, `MusicBridge-Execution-${execution.jobs[0]!.id}`, 'Audio'))).toEqual([])
  for (const raw of renders) {
    expect(await readFile(raw.file)).toEqual(raw.bytes)
    expect(await readFile(path.join(rawFolder, `Originals/${raw.side}.wav`))).toEqual(raw.bytes)
    const receipt = execution.assets[0]!.audio.find(a => a.recipe.side === raw.side)!
    expect(receipt.origin).toBe('retained-render'); expect(receipt.audio.frameCount).toBe((raw.bytes.length - 44) / 4)
  }
  await executionPanel.getByRole('button', { name: '重新验证此资产', exact: true }).click()
  await expect(executionPanel.getByText('本次文件验证通过', { exact: true })).toBeVisible()
})

test('V3 执行资产：Profile 与本次参数、明确编译、回执重试和冷启动历史', async () => {
  test.setTimeout(90_000)
  const directory = await realpath(diagnosticDirectory), sourceRoot = path.join(directory, 'execution-source'), target = path.join(directory, 'execution-target'); await mkdir(sourceRoot); await mkdir(target)
  const sourceFile = path.join(sourceRoot, 'source.wav'), bytes = Buffer.alloc(44 + 44101 * 4)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40); bytes.writeInt16LE(12345, 44); await writeFile(sourceFile, bytes)
  const draft = await page.evaluate(async () => { const api = window.musicBridge, page = { offset: 0, limit: 20 }, albums = await api.searchPhysicalRoonAlbums('', page), tracks = await Promise.all(albums.items.slice(0, 2).map(a => api.getRoonAlbumTracks(a.reference, page))); return api.appendMasterDraft({ commandId: crypto.randomUUID(), title: '执行资产合成草稿', programType: 'compilation', references: tracks.map(p => p.items[0]!.reference), userConfirmed: true }) })
  await electronApp.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }) }, sourceRoot)
  const root = await page.evaluate(() => window.musicBridge.chooseRecordingSourceRoot(crypto.randomUUID())); expect(root).toBeTruthy()
  await electronApp.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, sourceFile)
  for (const trackId of draft.trackIds) {
    const job = await page.evaluate(({ draftId, trackId, rootId }) => window.musicBridge.chooseRecordingSource({ commandId: crypto.randomUUID(), draftId, trackId, rootId, acquisition: 'userFileBind' }), { draftId: draft.draftId, trackId, rootId: root!.id })
    await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getRecordingSourceJob(id), job!.id)).job?.state).toBe('completed')
    await page.evaluate(async ({ draftId, trackId }) => { const api = window.musicBridge, binding = (await api.getDraftSources(draftId)).tracks.find(t => t.trackId === trackId)!.binding!; await api.confirmRecordingSource({ commandId: crypto.randomUUID(), id: binding.id, draftId, trackId, userConfirmed: true }) }, { draftId: draft.draftId, trackId })
  }
  const frozen = await page.evaluate(async draftId => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }, spec = { format: 'cassette' as const, splitAfter: 2, leadInMs: 1000, tailMs: 1000, defaultGapMs: 5000, rules: [], compatibility: { confirmed: true, cassetteTypes: ['II' as const], dat: true } }
    await api.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: 'TDK', name: 'SA', edition: '执行合成', year: 1990, format: 'cassette', tapeType: 'II', identification: 'verified' }, lengthMinutes: 60, quantities: { openedBlank: 1, sealedBlank: 0, legacyUsed: 0, unclassified: 0 } })
    const preview = await api.previewMediaPlan({ draftId, spec, page }), saved = await api.saveMediaPlan({ commandId: crypto.randomUUID(), draftId, expectedDraftRevision: preview.draftRevision, inputFingerprint: preview.inputFingerprint, spec }), plan = await api.reserveMediaPlan({ commandId: crypto.randomUUID(), planId: saved.id, expectedRevision: saved.revision, skuId: preview.candidates.items[0]!.skuId, packaging: 'opened', userConfirmed: true }), version = await api.previewMasterVersions({ planId: plan.id, sampleRate: 96000 })
    return api.freezeMasterVersions({ commandId: crypto.randomUUID(), planId: plan.id, sampleRate: 96000, proposalFingerprint: version.proposalFingerprint, userConfirmed: true })
  }, draft.draftId)
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getMasterVersionJob(id), frozen.id)).job?.state).toBe('completed')
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '执行资产合成草稿' }).click()
  await selectFixtureRecordingContext(draft.draftId, 'direct')
  const trigger = page.getByRole('button', { name: '录音参数与执行资产', exact: true }); await trigger.click()
  const panel = page.locator('section.execution-panel.is-inline')
  await expect(panel.getByRole('combobox', { name: '执行来源', exact: true }).locator('option')).toHaveCount(4)
  await panel.getByRole('button', { name: '新建 Profile', exact: true }).click()
  await panel.getByLabel('模板名称', { exact: true }).fill('桌面合成链')
  await panel.getByLabel('设备或连接 1', { exact: true }).fill('合成声卡；不连接设备')
  await panel.getByLabel('默认降噪', { exact: true }).fill('Off')
  await panel.getByLabel('默认校准', { exact: true }).fill('合成校准')
  await panel.getByLabel('手动预卷（秒）', { exact: true }).fill('2')
  await panel.getByLabel('计划后端标识', { exact: true }).fill('isolated-test-no-output')
  await panel.getByLabel('计划后端版本', { exact: true }).fill('1')
  await panel.getByLabel('兼容 Type II', { exact: true }).check()
  await panel.getByLabel('我已确认上述介质兼容性', { exact: true }).check()
  await panel.getByLabel('我确认保存 Profile；这些参数不构成设备认证', { exact: true }).check()
  await panel.getByRole('button', { name: '保存 Profile 版本', exact: true }).click()
  await expect(panel.getByRole('combobox', { name: '所选 Profile 版本', exact: true })).not.toHaveValue('')
  await panel.getByRole('combobox', { name: '本次降噪选择', exact: true }).selectOption('unset')
  await panel.getByRole('combobox', { name: '本次电平选择', exact: true }).selectOption('custom')
  await panel.getByLabel('本次电平', { exact: true }).fill('人工合成 -3 dB')
  await panel.getByLabel('我确认本次参数；后续修改模板不改写此版本', { exact: true }).check()
  await panel.getByRole('button', { name: '保存本次参数', exact: true }).click()
  await expect(panel.getByText('本次参数已保存', { exact: true })).toBeVisible()
  await electronApp.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, target)
  await panel.getByRole('button', { name: '选择执行目标', exact: true }).click()
  await panel.getByRole('combobox', { name: '执行来源', exact: true }).selectOption('direct-converted')
  await panel.getByRole('button', { name: '预览执行资产', exact: true }).click()
  await expect(panel.getByRole('alert')).toContainText('固定转换器')
  await expect(panel.getByRole('heading', { name: '确认执行资产', exact: true })).toHaveCount(0)
  expect(await readdir(target)).toEqual([])
  await panel.getByRole('combobox', { name: '执行来源', exact: true }).selectOption('direct')
  // 仅替换一次预览回执来验证 V2 呈现，不启动转换，不作为真实转换或发布证据。
  const previewFixture = await page.evaluate(async draftId => {
    const api = window.musicBridge, versions = await api.listMasterVersions(draftId), layout = versions.layouts[0]!, session = (await api.getRecordingSession(draftId)).session!, destination = (await api.listPreparationDestinations()).destinations.find(d => d.authorized)!
    const proposal = await api.previewExecutionAsset({ readId: crypto.randomUUID(), layoutVersionId: layout.id, destinationId: destination.id, mode: 'direct', sessionRevision: session.revision })
    return { proposal, layout, master: versions.masters.find(m => m.id === layout.masterVersionId)! }
  }, draft.draftId)
  const { planConvertedDirectExecution } = await import('../../../packages/bridge-core/src/recording/execution-plan.js')
  const { conversionFixture } = await import('../../../packages/bridge-core/test/helpers/conversion-fixture.js')
  const { executionAudioSize, isExecutionProposal } = await import('@music-bridge/contracts')
  const recipes = planConvertedDirectExecution(previewFixture.master, previewFixture.layout, previewFixture.proposal.settings.format, conversionFixture().plan)
  const convertedProposal = { ...previewFixture.proposal, mode: 'direct-converted' as const, recipes, audioBytesToWrite: recipes.reduce((sum,r) => sum + executionAudioSize(r),0) }
  expect(isExecutionProposal(convertedProposal)).toBe(true)
  await electronApp.evaluate(({ ipcMain }, proposal) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers, original = handlers.get('recordingExecution:preview')!
    ipcMain.removeHandler('recordingExecution:preview'); ipcMain.handle('recordingExecution:preview', (...args) => {
      ipcMain.removeHandler('recordingExecution:preview'); ipcMain.handle('recordingExecution:preview', original)
      return proposal
    })
  }, convertedProposal)
  await panel.getByRole('combobox', { name: '执行来源', exact: true }).selectOption('direct-converted')
  await panel.getByRole('button', { name: '预览执行资产', exact: true }).click()
  await expect(panel.getByText(/预计 .*发布后记录实际帧数/).first()).toBeVisible()
  await panel.getByText('A 面转换计划与构建身份', { exact: true }).click()
  await expect(panel.getByText('固定转换器 fixture / 1（未认证）').first()).toBeVisible()
  await expect(panel.getByText('构建 SHA-256').first()).toBeVisible()
  await expect(panel.getByRole('button', { name: '确认并准备执行资产', exact: true })).toBeDisabled()
  await page.screenshot({ path: test.info().outputPath('conversion-preview-fixture.png') })
  expect(await readdir(target)).toEqual([])
  await panel.getByRole('combobox', { name: '执行来源', exact: true }).selectOption('direct')
  await expect(panel.getByRole('heading', { name: '确认执行资产', exact: true })).toHaveCount(0)
  await electronApp.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers, original = handlers.get('recordingExecution:preview')!
    let paused = false
    ipcMain.removeHandler('recordingExecution:preview'); ipcMain.handle('recordingExecution:preview', async (...args) => {
      if (!paused) { paused = true; await new Promise<void>(resolve => { (globalThis as typeof globalThis & { releaseExecutionPreview?: () => void }).releaseExecutionPreview = resolve }) }
      return original(...args)
    })
  })
  await panel.getByRole('button', { name: '预览执行资产', exact: true }).click()
  await expect(panel.getByRole('button', { name: '取消本次读取', exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '关闭', exact: true })).toBeDisabled()
  await panel.getByRole('button', { name: '取消本次读取', exact: true }).click()
  await expect(panel.getByText('本次读取已取消；没有撤销目录授权。', { exact: true })).toBeVisible()
  await electronApp.evaluate(() => { (globalThis as typeof globalThis & { releaseExecutionPreview?: () => void }).releaseExecutionPreview?.() })
  expect(await readdir(target)).toEqual([])
  expect((await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId)).jobs).toHaveLength(0)
  await panel.getByRole('button', { name: '预览执行资产', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '确认执行资产', exact: true })).toBeVisible()
  expect(await readdir(target)).toEqual([])
  await expect(panel.getByRole('button', { name: '确认并准备执行资产', exact: true })).toBeDisabled()
  await loseNextOutboxReceipt(electronApp, 'recordingExecution.start', '合成执行回执丢失', true)
  await panel.getByLabel('我确认准备上述执行资产；不开始录音，不自动删除文件', { exact: true }).check()
  await panel.getByRole('button', { name: '确认并准备执行资产', exact: true }).click()
  await expect(panel.getByRole('button', { name: '重试原操作', exact: true })).toBeVisible(); await expect(panel.getByRole('button', { name: '关闭', exact: true })).toBeDisabled()
  await panel.getByRole('button', { name: '重试原操作', exact: true }).click(); await expect(panel.getByRole('heading', { name: '执行资产 1', exact: true })).toBeVisible()
  await expect(panel.getByText(/^正在准备并校验 \d+ \/ \d+ 面$/)).toHaveCount(0)
  const history = await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId), asset = history.assets[0]!
  expect(history.assets).toHaveLength(1); expect(history.jobs).toHaveLength(1); expect(asset.formalReady).toBe(false); expect(asset.settings.effective.noiseReduction).toBeNull(); expect(asset.settings.effective.recordLevel).toBe('人工合成 -3 dB'); expect(asset.settings.effective.preRollMs).toBe(2000)
  if (asset.recipes[1]!.schemaVersion !== 1) throw new Error('合成空 B 面必须使用 schemaVersion 1 执行配方')
  expect(asset.audio).toHaveLength(1); expect(asset.recipes[1]!.totalFrames).toBe(0); expect(asset.audio[0]!.audio.frameCount).toBe(396902)
  expect(JSON.stringify(history)).not.toContain(directory)
  const outputDirectory = path.join(target, `MusicBridge-Execution-${history.jobs[0]!.id}`); expect(await readdir(path.join(outputDirectory, 'Audio'))).toEqual(['A.execution.wav']); expect(await readFile(sourceFile)).toEqual(bytes)
  await writeFile(test.info().outputPath('synthetic-source.wav'), bytes)
  await writeFile(test.info().outputPath('published-A.execution.wav'), await readFile(path.join(outputDirectory, 'Audio', 'A.execution.wav')))
  await writeFile(test.info().outputPath('execution-public-history.json'), JSON.stringify(history, null, 2))
  await writeFile(test.info().outputPath('execution-manifest.json'), await readFile(path.join(outputDirectory, 'Manifest.json')))
  await panel.getByRole('button', { name: '重新验证此资产', exact: true }).click(); await expect(panel.getByText('本次文件验证通过', { exact: true })).toBeVisible()
  const archiveParent = path.join(directory, 'archive-parent'); await mkdir(archiveParent)
  const archiveTrigger = panel.getByRole('button', { name: '归档此执行资产', exact: true })
  await expect(archiveTrigger).toBeVisible({ timeout: 3000 }); await archiveTrigger.click()
  await expect(panel.getByRole('heading', { name: '归档执行资产', exact: true })).toBeVisible()
  await expect(panel.getByRole('combobox', { name: '精确源文件政策', exact: true })).toHaveValue('')
  await expect(panel.getByRole('button', { name: '预览归档内容', exact: true })).toBeDisabled()
  await electronApp.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, archiveParent)
  await panel.getByRole('button', { name: '选择归档父目录', exact: true }).click()
  expect(await readdir(archiveParent)).toEqual([])
  await expect(panel.getByRole('button', { name: '确认初始化归档目录', exact: true })).toBeDisabled()
  await panel.getByLabel('我确认在所选父目录中新建独立归档目录', { exact: true }).check()
  await panel.getByRole('button', { name: '确认初始化归档目录', exact: true }).click()
  await expect(panel.getByText('归档目录已就绪。', { exact: true })).toBeVisible()
  const archiveRoot = (await page.evaluate(() => window.musicBridge.listArchiveRoots())).roots[0]!
  const archivePath = path.join(archiveParent, `MusicBridge-Archive-${archiveRoot.id}`)
  await panel.getByRole('combobox', { name: '精确源文件政策', exact: true }).selectOption('preserve-exact-sources')
  await panel.getByRole('button', { name: '预览归档内容', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '确认归档内容', exact: true })).toBeVisible()
  expect(await readdir(path.join(archivePath, 'Objects'))).toEqual([]); expect(await readdir(path.join(archivePath, 'Operations'))).toEqual([])
  await expect(panel.getByRole('button', { name: '确认并开始归档', exact: true })).toBeDisabled()
  await loseNextOutboxReceipt(electronApp, 'recordingArchive.start', '合成归档回执丢失')
  await panel.getByLabel('我确认归档以上内容和源文件政策；不开始录音', { exact: true }).check()
  await panel.getByRole('button', { name: '确认并开始归档', exact: true }).click()
  await expect(panel.getByRole('button', { name: '重试归档原操作', exact: true })).toBeVisible()
  await expect(panel.getByRole('button', { name: '关闭', exact: true })).toBeDisabled()
  await panel.getByRole('button', { name: '重试归档原操作', exact: true }).click()
  await expect(panel.getByText('归档已完成；尚未开始录音。', { exact: true })).toBeVisible()
  const archives = await page.evaluate(id => window.musicBridge.listArchives(id), draft.draftId)
  expect(archives.operations).toHaveLength(1); expect(archives.operations[0]!.formalReady).toBe(false)
  expect(await readdir(path.join(archivePath, 'Objects'))).toHaveLength(archives.operations[0]!.objectCount)
  expect(await readdir(path.join(archivePath, 'Operations'))).toHaveLength(1); expect(await readFile(sourceFile)).toEqual(bytes)
  await panel.getByRole('button', { name: '重新核验归档', exact: true }).click()
  await expect(panel.getByText('本次归档完整性核验通过', { exact: true })).toBeVisible()
  await page.setViewportSize({ width: 720, height: 480 }); expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await page.evaluate(source => window.eval(source), axeSource)
  const archiveAxe = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('section.archive-panel')!))
  expect(archiveAxe.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
  await panel.getByRole('heading', { name: '归档记录', exact: true }).scrollIntoViewIfNeeded(); await page.screenshot({ path: test.info().outputPath('archive-history-720.png') })
  await panel.getByRole('button', { name: '返回执行资产', exact: true }).click(); await expect(archiveTrigger).toBeFocused()
  for (const size of [{ width: 1440, height: 900 }, { width: 720, height: 480 }]) {
    await page.setViewportSize(size); expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.evaluate(source => window.eval(source), axeSource)
    const result = await page.evaluate(async () => (window as typeof window & { axe: { run(root: Element): Promise<{ violations: { impact: string | null }[] }> } }).axe.run(document.querySelector('section.execution-panel.is-inline')!)); expect(result.violations.filter(v => v.impact === 'critical' || v.impact === 'serious')).toEqual([])
    await panel.evaluate(el => { el.scrollTop = 0 }); await page.screenshot({ path: test.info().outputPath(`execution-parameters-${size.width}.png`) }); await panel.getByRole('heading', { name: '执行资产 1', exact: true }).scrollIntoViewIfNeeded(); await page.screenshot({ path: test.info().outputPath(`execution-history-${size.width}.png`) })
  }
  await panel.getByRole('button', { name: '关闭', exact: true }).click(); await expect(trigger).toBeFocused(); await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }; delete environment.NETEASE_COOKIE; delete environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '执行资产合成草稿' }).click(); await page.getByRole('button', { name: '录音参数与执行资产', exact: true }).click()
  await expect(page.getByRole('heading', { name: '执行资产 1', exact: true })).toBeVisible(); expect(await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId)).toEqual(history)
  await page.getByRole('button', { name: '归档此执行资产', exact: true }).click()
  await expect(page.getByText('归档已完成；尚未开始录音。', { exact: true })).toBeVisible()
  expect(await page.evaluate(id => window.musicBridge.listArchives(id), draft.draftId)).toEqual(archives)
  await page.getByRole('button', { name: '重新核验归档', exact: true }).click(); await expect(page.getByText('本次归档完整性核验通过', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回执行资产', exact: true }).click()
  const outputFile = path.join(outputDirectory, 'Audio', 'A.execution.wav'), changed = await readFile(outputFile); changed[44] = changed[44]! ^ 1; await writeFile(outputFile, changed)
  await page.getByRole('button', { name: '重新验证此资产', exact: true }).click(); await expect(page.getByText('文件不可用或完整性验证未通过', { exact: true })).toBeVisible()
  const currentPanel = page.locator('section.execution-panel.is-inline')
  const originalSession = await page.evaluate(id => window.musicBridge.getRecordingSession(id), draft.draftId)
  await currentPanel.getByRole('button', { name: '编辑默认值并建立新版本', exact: true }).click()
  await currentPanel.getByLabel('默认降噪', { exact: true }).fill('Dolby B')
  await currentPanel.getByLabel('我确认保存 Profile；这些参数不构成设备认证', { exact: true }).check()
  await currentPanel.getByRole('button', { name: '保存 Profile 版本', exact: true }).click()
  await expect(currentPanel.getByRole('combobox', { name: '所选 Profile 版本', exact: true })).not.toHaveValue(asset.settings.profile.id)
  expect(await page.evaluate(id => window.musicBridge.getRecordingSession(id), draft.draftId)).toEqual(originalSession)
  expect(await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId)).toEqual(history)
  await currentPanel.getByRole('combobox', { name: '所选 Profile 版本', exact: true }).selectOption(asset.settings.profile.id)
  await currentPanel.getByLabel('本次电平', { exact: true }).fill('尚未保存的人工电平')
  await electronApp.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers, original = handlers.get('recordingProfiles:history')!
    let failed = false
    ipcMain.removeHandler('recordingProfiles:history'); ipcMain.handle('recordingProfiles:history', async (...args) => { if (!failed) { failed = true; throw new Error('合成历史读取失败') }; return original(...args) })
  })
  await currentPanel.getByRole('button', { name: '查看旧版本', exact: true }).click()
  await expect(currentPanel.getByText('版本历史暂时无法读取。', { exact: true })).toBeVisible()
  await currentPanel.getByRole('button', { name: '刷新参数', exact: true }).click()
  await expect(currentPanel.getByLabel('本次电平', { exact: true })).toHaveValue('尚未保存的人工电平')
  await currentPanel.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(currentPanel.getByRole('button', { name: '放弃未保存编辑并关闭', exact: true })).toBeVisible()
  await currentPanel.getByRole('button', { name: '继续编辑', exact: true }).click()
  await currentPanel.getByLabel('本次使用临时设备链', { exact: true }).check()
  await currentPanel.getByLabel('临时设备或连接 1', { exact: true }).fill('本次合成链；不操作设备')
  await loseNextOutboxReceipt(electronApp, 'recordingProfiles.saveSession', '合成本次参数回执丢失')
  await currentPanel.getByLabel('我确认本次参数；后续修改模板不改写此版本', { exact: true }).check()
  await currentPanel.getByRole('button', { name: '保存本次参数', exact: true }).click()
  await expect(currentPanel.getByRole('button', { name: '重试原操作', exact: true })).toBeVisible()
  await expect(currentPanel.getByRole('button', { name: '关闭', exact: true })).toBeDisabled()
  await currentPanel.getByRole('button', { name: '重试原操作', exact: true }).click()
  await expect(currentPanel.getByText('本次参数已保存', { exact: true })).toBeVisible()
  const updated = await page.evaluate(id => window.musicBridge.getRecordingSession(id), draft.draftId)
  expect(updated.session!.revision).toBe(originalSession.session!.revision + 1)
  expect(updated.session!.profileVersionId).toBe(asset.settings.profile.id)
  expect(updated.session!.overrides.signalChain![0]!.label).toBe('本次合成链；不操作设备')
  expect(updated.session!.overrides.recordLevel).toBe('尚未保存的人工电平')
  expect(await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId)).toEqual(history)
})


test('V3 执行资产固定原生构建：真实转换、文件验证与冷启动', async () => {
  test.setTimeout(90_000)
  const directory = await realpath(diagnosticDirectory), sourceRoot = path.join(directory, 'execution-source'), target = path.join(directory, 'execution-target'); await mkdir(sourceRoot); await mkdir(target)
  const sourceFile = path.join(sourceRoot, 'source.wav'), bytes = Buffer.alloc(44 + 44101 * 4)
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22); bytes.writeUInt32LE(44100, 24); bytes.writeUInt32LE(176400, 28); bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40); bytes.writeInt16LE(12345, 44); await writeFile(sourceFile, bytes)
  const draft = await page.evaluate(async () => { const api = window.musicBridge, page = { offset: 0, limit: 20 }, albums = await api.searchPhysicalRoonAlbums('', page), tracks = await Promise.all(albums.items.slice(0, 2).map(a => api.getRoonAlbumTracks(a.reference, page))); return api.appendMasterDraft({ commandId: crypto.randomUUID(), title: '固定原生构建合成草稿', programType: 'compilation', references: tracks.map(p => p.items[0]!.reference), userConfirmed: true }) })
  await electronApp.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }) }, sourceRoot)
  const root = await page.evaluate(() => window.musicBridge.chooseRecordingSourceRoot(crypto.randomUUID())); expect(root).toBeTruthy()
  await electronApp.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, sourceFile)
  for (const trackId of draft.trackIds) {
    const job = await page.evaluate(({ draftId, trackId, rootId }) => window.musicBridge.chooseRecordingSource({ commandId: crypto.randomUUID(), draftId, trackId, rootId, acquisition: 'userFileBind' }), { draftId: draft.draftId, trackId, rootId: root!.id })
    await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getRecordingSourceJob(id), job!.id)).job?.state).toBe('completed')
    await page.evaluate(async ({ draftId, trackId }) => { const api = window.musicBridge, binding = (await api.getDraftSources(draftId)).tracks.find(t => t.trackId === trackId)!.binding!; await api.confirmRecordingSource({ commandId: crypto.randomUUID(), id: binding.id, draftId, trackId, userConfirmed: true }) }, { draftId: draft.draftId, trackId })
  }
  const frozen = await page.evaluate(async draftId => {
    const api = window.musicBridge, page = { offset: 0, limit: 20 }, spec = { format: 'cassette' as const, splitAfter: 2, leadInMs: 1000, tailMs: 1000, defaultGapMs: 5000, rules: [], compatibility: { confirmed: true, cassetteTypes: ['II' as const], dat: true } }
    await api.receiveCollectionStock({ commandId: crypto.randomUUID(), model: { brand: 'TDK', name: 'SA', edition: '执行合成', year: 1990, format: 'cassette', tapeType: 'II', identification: 'verified' }, lengthMinutes: 60, quantities: { openedBlank: 1, sealedBlank: 0, legacyUsed: 0, unclassified: 0 } })
    const preview = await api.previewMediaPlan({ draftId, spec, page }), saved = await api.saveMediaPlan({ commandId: crypto.randomUUID(), draftId, expectedDraftRevision: preview.draftRevision, inputFingerprint: preview.inputFingerprint, spec }), plan = await api.reserveMediaPlan({ commandId: crypto.randomUUID(), planId: saved.id, expectedRevision: saved.revision, skuId: preview.candidates.items[0]!.skuId, packaging: 'opened', userConfirmed: true }), version = await api.previewMasterVersions({ planId: plan.id, sampleRate: 96000 })
    return api.freezeMasterVersions({ commandId: crypto.randomUUID(), planId: plan.id, sampleRate: 96000, proposalFingerprint: version.proposalFingerprint, userConfirmed: true })
  }, draft.draftId)
  await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getMasterVersionJob(id), frozen.id)).job?.state).toBe('completed')
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '固定原生构建合成草稿' }).click()
  await selectFixtureRecordingContext(draft.draftId, 'direct')
  const trigger = page.getByRole('button', { name: '录音参数与执行资产', exact: true }); await trigger.click()
  const panel = page.locator('section.execution-panel.is-inline')
  await expect(panel.getByRole('combobox', { name: '执行来源', exact: true }).locator('option')).toHaveCount(4)
  await panel.getByRole('button', { name: '新建 Profile', exact: true }).click()
  await panel.getByLabel('模板名称', { exact: true }).fill('桌面合成链')
  await panel.getByLabel('设备或连接 1', { exact: true }).fill('合成声卡；不连接设备')
  await panel.getByLabel('默认降噪', { exact: true }).fill('Off')
  await panel.getByLabel('默认校准', { exact: true }).fill('合成校准')
  await panel.getByLabel('手动预卷（秒）', { exact: true }).fill('2')
  await panel.getByLabel('计划后端标识', { exact: true }).fill('isolated-test-no-output')
  await panel.getByLabel('计划后端版本', { exact: true }).fill('1')
  await panel.getByLabel('兼容 Type II', { exact: true }).check()
  await panel.getByLabel('我已确认上述介质兼容性', { exact: true }).check()
  await panel.getByLabel('采样率（Hz）', { exact: true }).fill('48000')
  await panel.getByRole('combobox', { name: /^输出样本格式/ }).selectOption('pcm-s24le')
  await panel.getByRole('combobox', { name: /^内部精度/ }).selectOption('float64')
  await panel.getByText('转换与声道策略', { exact: true }).click()
  await panel.getByLabel('重采样器标识', { exact: true }).fill('ffmpeg-swr')
  await panel.getByLabel('重采样器版本', { exact: true }).fill('6.3.102')
  await panel.getByLabel('我确认保存 Profile；这些参数不构成设备认证', { exact: true }).check()
  await panel.getByRole('button', { name: '保存 Profile 版本', exact: true }).click()
  await expect(panel.getByRole('combobox', { name: '所选 Profile 版本', exact: true })).not.toHaveValue('')
  await panel.getByRole('combobox', { name: '本次降噪选择', exact: true }).selectOption('unset')
  await panel.getByRole('combobox', { name: '本次电平选择', exact: true }).selectOption('custom')
  await panel.getByLabel('本次电平', { exact: true }).fill('人工合成 -3 dB')
  await panel.getByLabel('我确认本次参数；后续修改模板不改写此版本', { exact: true }).check()
  await panel.getByRole('button', { name: '保存本次参数', exact: true }).click()
  await expect(panel.getByText('本次参数已保存', { exact: true })).toBeVisible()
  await electronApp.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, target)
  await panel.getByRole('button', { name: '选择执行目标', exact: true }).click()
  await panel.getByRole('combobox', { name: '执行来源', exact: true }).selectOption('direct-converted')
  await panel.getByRole('button', { name: '预览执行资产', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '确认执行资产', exact: true })).toBeVisible()
  expect(await readdir(target)).toEqual([])
  await panel.getByText('A 面转换计划与构建身份', { exact: true }).click()
  await expect(panel.getByText('固定转换器 ffmpeg / 8.1.2（未认证）').first()).toBeVisible()
  await expect(panel.getByRole('button', { name: '确认并准备执行资产', exact: true })).toBeDisabled()
  await panel.getByLabel('我确认准备上述执行资产；不开始录音，不自动删除文件', { exact: true }).check()
  await panel.getByRole('button', { name: '确认并准备执行资产', exact: true }).click()
  await expect(panel.getByRole('heading', { name: '执行资产 1', exact: true })).toBeVisible({ timeout: 30_000 })
  const history = await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId), asset = history.assets[0]!
  expect(history.jobs).toHaveLength(1); expect(history.jobs[0]!.state).toBe('completed')
  expect(asset.mode).toBe('direct-converted'); expect(asset.formalReady).toBe(false)
  expect(asset.audio[0]!.audio.frameCount).toBe(432004)
  expect(JSON.stringify(asset)).toContain('ffmpeg'); expect(JSON.stringify(asset)).not.toContain(directory)
  expect(await readFile(sourceFile)).toEqual(bytes)
  const published = await readFile(path.join(target, `MusicBridge-Execution-${history.jobs[0]!.id}`, 'Audio', 'A.execution.wav'))
  await writeFile(test.info().outputPath('published-A.execution.wav'), published)
  await writeFile(test.info().outputPath('execution-public-history.json'), JSON.stringify(history, null, 2))
  await panel.getByRole('button', { name: '重新验证此资产', exact: true }).click()
  await expect(panel.getByText('本次文件验证通过', { exact: true })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('native-conversion.png') })
  await electronApp.close()
  const environment: NodeJS.ProcessEnv = { ...process.env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_BUNDLED_CONVERTER_GATE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: diagnosticDirectory }
  delete environment.NETEASE_COOKIE; delete environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY
  electronApp = await electron.launch({ args: testElectronArguments([electronEntry]), cwd: desktopRoot, env: electronEnvironment(environment) }); await waitForRestoredWindow()
  await page.locator('[data-sidebar-source="recording"]').click(); await page.locator('.draft-card').filter({ hasText: '固定原生构建合成草稿' }).click()
  const restoredPanel = page.locator('section.execution-panel.is-inline')
  await expect(restoredPanel.getByRole('heading', { name: '录音参数与执行资产', exact: true })).toBeVisible()
  await expect(restoredPanel.getByRole('heading', { name: '执行资产 1', exact: true })).toBeVisible()
  expect(await page.evaluate(id => window.musicBridge.listExecutionAssets(id), draft.draftId)).toEqual(history)
  await page.getByRole('button', { name: '重新验证此资产', exact: true }).click()
  await expect(page.getByText('本次文件验证通过', { exact: true })).toBeVisible()
})

test('V3 备份恢复工作流保留明确确认、真实文件、回执重试和冷启动历史', async () => {
  const session = { electronApp, page }
  try {
    await verifyBackupRestoreWorkflow({ session, electronEntry, desktopRoot, diagnosticDirectory, axeSource })
  } finally {
    electronApp = session.electronApp
    page = session.page
  }
})


test('搜索原生曲目连续点击只派发一次播放，失败后可以重试', async () => {
  await reloadWithZones([{ zoneId: 'synthetic-zone', displayName: '合成播放设备', selected: true }])
  await expect(playerZoneButton()).toContainText('合成播放设备')
  await electronApp.evaluate(({ ipcMain }) => {
    const reference = 'musicbridge-v2-entity-11111111-1111-4111-8111-111111111111'
    const trackReference = 'musicbridge-v2-entity-22222222-2222-4222-8222-222222222222'
    const state = globalThis as typeof globalThis & { nativePlayCalls?: number }
    state.nativePlayCalls = 0
    for (const channel of ['roon:library:search', 'roon:library:album', 'roon:library:play']) ipcMain.removeHandler(channel)
    ipcMain.handle('roon:library:search', (_event, _query, page, kind) => ({ ...page, hasMore: false, items: kind === 'album' ? [{ reference, kind: 'album', title: '合成原生专辑' }] : [] }))
    ipcMain.handle('roon:library:album', (_event, _reference, page) => ({ ...page, hasMore: false, items: [{ reference: trackReference, kind: 'track', title: '合成原生歌曲', artist: '合成艺人' }] }))
    ipcMain.handle('roon:library:play', async () => {
      state.nativePlayCalls! += 1
      await new Promise(resolve => setTimeout(resolve, 300))
      throw new Error('合成可恢复播放失败')
    })
  })
  await sidebarSearch().fill('synthetic')
  await sidebarSearch().press('Enter')
  await page.getByRole('button', { name: '合成原生专辑 · Roon', exact: true }).click()
  const play = page.getByRole('button', { name: '播放 合成原生歌曲', exact: true })
  await expect(play).toBeVisible()
  await play.evaluate(button => {
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    ;(button as HTMLButtonElement).click()
    ;(button as HTMLButtonElement).click()
    button.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
  await expect(page.locator('.now-playing-fullscreen')).toBeVisible()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { nativePlayCalls: number }).nativePlayCalls)).toBe(1)
  await page.waitForTimeout(400)
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await expect(play).toBeVisible()
  await play.click()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { nativePlayCalls: number }).nativePlayCalls)).toBe(2)
})

type CompactPlaybackFixture = {
  current: PlaybackStreamSnapshot
  publishSnapshot: (snapshot: PlaybackSnapshot) => void
  publishProgress: (positionMs: number) => void
  publishState: (snapshot: PlaybackSnapshot) => void
}

/** 先借当前 Main 的只读基准取得可信域，夹具不能用普通事件自授新实例。 */
async function installCompactPlaybackFixture(recordContinuationControls = false): Promise<void> {
  const seed = await page.evaluate(() => window.musicBridge.getPlaybackStreamSnapshot())
  if (!seed) throw new Error('本组夹具要求实际 Main 已协商 compact-v1 并返回可信基准。')
  await electronApp.evaluate(({ ipcMain, BrowserWindow }, input) => {
    const runtime = globalThis as typeof globalThis & { compactPlaybackFixture: CompactPlaybackFixture; continuationControls?: string[] }
    const send = (event: string, payload: unknown) => BrowserWindow.getAllWindows()[0]?.webContents.send('core:event', { version: 1, event, payload })
    const commit = (snapshot: PlaybackSnapshot, newOwner: boolean): { envelope: PlaybackStreamSnapshot; queueChanged: boolean } => {
      const { stream: _stream, ...state } = snapshot
      const previous = runtime.compactPlaybackFixture.current
      const queueChanged = JSON.stringify(previous.snapshot.queue) !== JSON.stringify(state.queue)
      const envelope: PlaybackStreamSnapshot = {
        stamp: {
          ...previous.stamp,
          sequence: previous.stamp.sequence + 1,
          generation: previous.stamp.generation + (newOwner ? 1 : 0),
          queueRevision: previous.stamp.queueRevision + (queueChanged ? 1 : 0),
          selectedZoneId: state.selectedZoneId ?? null,
          trackId: state.currentTrack?.id ?? null,
          source: state.source ?? null,
        },
        snapshot: state,
      }
      runtime.compactPlaybackFixture.current = envelope
      return { envelope, queueChanged }
    }
    runtime.compactPlaybackFixture = {
      current: input.seed,
      publishSnapshot(snapshot) { send('playback.snapshot', commit(snapshot, true).envelope) },
      publishProgress(positionMs) {
        const previous = runtime.compactPlaybackFixture.current
        const stamp = { ...previous.stamp, sequence: previous.stamp.sequence + 1 }
        runtime.compactPlaybackFixture.current = { stamp, snapshot: { ...previous.snapshot, positionMs } }
        send('playback.progress', { stamp, positionMs })
      },
      publishState(snapshot) {
        const previous = runtime.compactPlaybackFixture.current.stamp
        if ((snapshot.currentTrack?.id ?? null) !== previous.trackId || (snapshot.source ?? null) !== previous.source
          || (snapshot.selectedZoneId ?? null) !== previous.selectedZoneId) throw new Error('所有权变化必须发布新代完整基准。')
        const { envelope, queueChanged } = commit(snapshot, false)
        const { queue, ...state } = envelope.snapshot
        send('playback.state', { stamp: envelope.stamp, state, ...(queueChanged ? { queue } : {}) })
      },
    }
    for (const channel of ['playback:get-state', 'playback:get-stream-snapshot', 'playback:next', 'playback:previous']) ipcMain.removeHandler(channel)
    const receipt = () => {
      const current = runtime.compactPlaybackFixture.current
      return { ...current.snapshot, stream: current.stamp }
    }
    ipcMain.handle('playback:get-state', receipt)
    ipcMain.handle('playback:get-stream-snapshot', () => runtime.compactPlaybackFixture.current)
    for (const command of ['next', 'previous']) ipcMain.handle(`playback:${command}`, () => {
      if (input.recordContinuationControls) runtime.continuationControls!.push(command)
      return receipt()
    })
  }, { seed, recordContinuationControls })
}

async function publishCompactPlaybackSnapshot(snapshot: PlaybackSnapshot): Promise<void> {
  await electronApp.evaluate((_electron, value) => {
    ;(globalThis as typeof globalThis & { compactPlaybackFixture: CompactPlaybackFixture }).compactPlaybackFixture.publishSnapshot(value)
  }, snapshot)
}

test('Roon 自动续播事件更新底栏及正在播放页，不残留第一首元数据', async () => {
  const cover = Array.from(await readFile(path.join(desktopRoot, '../../prototypes/sakura-glass/assets/cover-1.jpg')))
  await electronApp.evaluate(({ ipcMain }, coverBytes) => {
    ipcMain.removeHandler('roon:library:image')
    ipcMain.handle('roon:library:image', () => ({ ok: true, value: { contentType: 'image/jpeg', body: Uint8Array.from(coverBytes) } }))
    const calls: string[] = []
    ;(globalThis as typeof globalThis & { continuationControls: string[] }).continuationControls = calls
  }, cover)
  const tracks = [
    { id: '9101', title: '本地第一首', artists: ['甲艺人'], album: '甲专辑', durationMs: 180_000 },
    { id: '9102', title: '本地第二首', artists: ['乙艺人'], album: '乙专辑', durationMs: 240_000 },
    { id: '9103', title: 'Roon 队列外歌曲', artists: ['丙艺人'], album: '丙专辑', durationMs: 210_000,
      artworkReference: 'musicbridge-v2-image-44444444-4444-4444-8444-444444444444' },
  ]
  await installCompactPlaybackFixture(true)
  const publish = async (index: number) => {
    const snapshot: PlaybackSnapshot = {
      state: 'playing', source: 'roon', currentTrack: tracks[index],
      queue: { items: tracks.slice(0, 2).map(track => ({ trackId: track.id, track, qualityPreference: 'auto', preferredSource: 'roon', resolvedSource: 'roon' })),
        index: index < 2 ? index : -1, hasNext: index === 0, hasPrevious: index === 1 },
      positionMs: 2000, actualQuality: 'unknown', selectedZoneId: 'synthetic-zone',
      canNext: index !== 1, canPrevious: index !== 0, canStop: true, canPause: true, canResume: false,
    }
    await publishCompactPlaybackSnapshot(snapshot)
  }
  await publish(0)
  await expect(page.locator('.global-player')).toContainText('本地第一首')
  await page.getByRole('button', { name: '打开正在播放', exact: true }).click()
  await publish(1)
  await expect(page.locator('.now-playing-fullscreen')).toContainText('本地第二首')
  await expect(page.locator('.now-playing-fullscreen')).toContainText('乙艺人')
  await expect(page.locator('.now-playing-fullscreen')).not.toContainText('本地第一首')
  await publish(2)
  await expect(page.locator('.now-playing-fullscreen')).toContainText('Roon 队列外歌曲')
  await expect(page.locator('.now-playing-fullscreen')).toContainText('丙专辑')
  await expect.poll(() => page.locator('.now-playing-art img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.locator('.now-playing-fullscreen').getByRole('button', { name: '上一首', exact: true })).toBeEnabled()
  await expect(page.locator('.now-playing-fullscreen').getByRole('button', { name: '下一首', exact: true })).toBeEnabled()
  await page.locator('.now-playing-fullscreen').getByRole('button', { name: '下一首', exact: true }).click()
  await page.locator('.now-playing-fullscreen').getByRole('button', { name: '上一首', exact: true }).click()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { continuationControls: string[] }).continuationControls)).toEqual(['next', 'previous'])
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await expect(page.locator('.global-player')).toContainText('Roon 队列外歌曲')
  await expect(page.locator('.global-player')).not.toContainText('本地第一首')
  const progress = page.locator('.global-player').getByRole('slider', { name: '播放栏进度', exact: true })
  await expect(progress).toHaveAttribute('aria-valuetext', / \/ 3:30$/u)
  await expect(page.locator('.global-player').getByRole('button', { name: '上一首', exact: true })).toBeEnabled()
  await expect(page.locator('.global-player').getByRole('button', { name: '下一首', exact: true })).toBeEnabled()
  await expect(page.locator('.home-view').getByRole('button', { name: '播放 Roon 队列外歌曲', exact: true })).toHaveCount(0)
})

test('同曲连续进度不重复读取歌词和收藏，先到歌词与导航仍可见', async () => {
  test.setTimeout(60_000)
  await reloadWithZones([{ zoneId: 'synthetic-zone', displayName: '合成播放设备', selected: true, seekAllowed: true }])
  const nextCoverUrl = 'https://p1.music.126.net/synthetic-cover-next.jpg'
  await page.route(nextCoverUrl, route => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: syntheticCoverSvg }))
  const track = { id: '1001', title: '合成进度歌曲', artists: ['合成艺人'], album: '合成专辑', durationMs: 180_000, artworkUrl: syntheticCoverUrl }
  const neteaseSnapshot: PlaybackSnapshot = {
    state: 'playing', source: 'netease', currentTrack: track, positionMs: 4_000,
    queue: { items: [{ trackId: track.id, track, qualityPreference: 'auto', preferredSource: 'netease', resolvedSource: 'netease' }], index: 0, hasNext: false, hasPrevious: false },
    selectedZoneId: 'synthetic-zone', canNext: false, canPrevious: false, canStop: true, canPause: true, canResume: false,
  }
  await installCompactPlaybackFixture()
  await electronApp.evaluate(({ ipcMain }, snapshot) => {
    const calls = { lyrics: 0, like: 0, favorite: 0, setFavorite: 0, queued: 0, favoriteDescriptors: [] as string[] }
    ;(globalThis as typeof globalThis & { decouplingCalls: typeof calls }).decouplingCalls = calls
    for (const channel of ['lyrics:get', 'library:like-status', 'favorites:check', 'favorites:set']) ipcMain.removeHandler(channel)
    ipcMain.handle('lyrics:get', () => {
      calls.lyrics += 1
      return { status: 'ready', source: 'netease', lines: [{ startMs: 0, text: '合成旧曲歌词' }], activeLineIndex: 0, timingSource: 'static' }
    })
    ipcMain.handle('library:like-status', () => { calls.like += 1; return { liked: false } })
    ipcMain.handle('favorites:check', (_event, descriptor) => { calls.favorite += 1; calls.favoriteDescriptors.push(`${descriptor.kind}:${descriptor.title}`); return { favorite: false } })
    ipcMain.handle('favorites:set', (_event, _descriptor, favorite) => { calls.setFavorite += 1; return { favorite } })
  }, neteaseSnapshot)
  await publishCompactPlaybackSnapshot(neteaseSnapshot)
  await expect(page.locator('.global-player')).toContainText(track.title)
  await expect.poll(() => electronApp.evaluate(() => {
    const calls = (globalThis as typeof globalThis & { decouplingCalls: { lyrics: number; like: number } }).decouplingCalls
    return [calls.lyrics, calls.like]
  })).toEqual([1, 1])
  const beforeNeteaseProgress = await electronApp.evaluate(() => (globalThis as typeof globalThis & {
    decouplingCalls: { lyrics: number; like: number; favorite: number; setFavorite: number }
  }).decouplingCalls)
  await electronApp.evaluate((_electron, input) => {
    const fixture = (globalThis as typeof globalThis & { compactPlaybackFixture: CompactPlaybackFixture }).compactPlaybackFixture
    for (let index = 1; index <= 100; index += 1) {
      fixture.publishProgress(4_000 + index * 1_000)
    }
    fixture.publishState({ ...input.snapshot, positionMs: 104_000, canNext: true,
      currentTrack: { ...input.snapshot.currentTrack!, artworkUrl: input.nextCoverUrl } })
  }, { snapshot: neteaseSnapshot, nextCoverUrl })
  await expect.poll(() => page.locator('.global-player input[aria-label="播放栏进度"]').evaluate(input => Number((input as HTMLInputElement).value))).toBeGreaterThanOrEqual(104_000)
  await expect(page.locator('.global-player').getByRole('button', { name: '下一首', exact: true })).toBeEnabled()
  await expect(page.locator('.global-player .player-art img')).toHaveAttribute('src', nextCoverUrl)
  expect(await electronApp.evaluate(() => (globalThis as typeof globalThis & { decouplingCalls: typeof beforeNeteaseProgress }).decouplingCalls)).toEqual(beforeNeteaseProgress)

  const album = { reference: 'musicbridge-v2-entity-11111111-1111-4111-8111-111111111111', kind: 'album', title: '合成进度专辑' }
  const roonItem = { reference: 'musicbridge-v2-entity-22222222-2222-4222-8222-222222222222', kind: 'track', title: '合成进度 Roon 曲目', artist: '合成艺人', album: album.title, durationMs: 180_000 }
  const roonTrack = { id: roonTrackIdFromReference(roonItem.reference), title: roonItem.title, artists: [roonItem.artist], album: roonItem.album, durationMs: roonItem.durationMs }
  const roonSnapshot: PlaybackSnapshot = {
    state: 'playing', source: 'roon', currentTrack: roonTrack, positionMs: 2_000,
    queue: { items: [{ trackId: roonTrack.id, track: roonTrack, qualityPreference: 'auto', preferredSource: 'roon', resolvedSource: 'roon' }], index: 0, hasNext: false, hasPrevious: false },
    selectedZoneId: 'synthetic-zone', canNext: false, canPrevious: false, canStop: true, canPause: true, canResume: false,
  }
  await electronApp.evaluate(({ ipcMain }, input) => {
    for (const channel of ['roon:library:albums', 'roon:library:album', 'roon:library:queue']) ipcMain.removeHandler(channel)
    const pageOf = (page: { offset: number; limit: number }, items: unknown[]) => ({ ...page, items, total: items.length, hasMore: false })
    ipcMain.handle('roon:library:albums', (_event, page) => pageOf(page, [input.album]))
    ipcMain.handle('roon:library:album', (_event, _reference, page) => pageOf(page, [input.roonItem]))
    ipcMain.handle('roon:library:queue', () => { (globalThis as typeof globalThis & { decouplingCalls: { queued: number } }).decouplingCalls.queued += 1; return { queued: true } })
  }, { album, roonItem })
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await page.locator('.roon-album-card').first().click()
  await page.getByRole('button', { name: `将 ${roonItem.title} 加入队列`, exact: true }).click()
  await expect(page.getByRole('status')).toContainText('已将 Roon 曲目加入队列')
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { decouplingCalls: { queued: number } }).decouplingCalls.queued)).toBe(1)
  const favoriteReadsBeforeRoonSwitch = await electronApp.evaluate(() => (globalThis as typeof globalThis & {
    decouplingCalls: { favorite: number }
  }).decouplingCalls.favorite)
  await electronApp.evaluate(({ ipcMain, BrowserWindow }, snapshot) => {
    const window = BrowserWindow.getAllWindows()[0]
    window?.webContents.send('core:event', { version: 1, event: 'lyrics.changed', payload: { state: {
      status: 'ready', source: 'roon-display', lines: [{ startMs: 0, text: '合成新曲歌词' }], activeLineIndex: 0, timingSource: 'roon-time',
    } } })
  }, roonSnapshot)
  await publishCompactPlaybackSnapshot(roonSnapshot)
  await expect(page.locator('.global-player')).toContainText(roonItem.title)
  await page.getByRole('button', { name: '打开正在播放', exact: true }).click()
  await expect(page.locator('.now-playing-lyrics')).toContainText('合成新曲歌词')
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { decouplingCalls: { favorite: number } }).decouplingCalls.favorite)).toBeGreaterThan(favoriteReadsBeforeRoonSwitch)
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { decouplingCalls: { favoriteDescriptors: string[] } }).decouplingCalls.favoriteDescriptors)).toContain(`track:${roonItem.title}`)
  const beforeRoonProgress = await electronApp.evaluate(() => (globalThis as typeof globalThis & {
    decouplingCalls: { lyrics: number; like: number; favorite: number; setFavorite: number }
  }).decouplingCalls)
  await electronApp.evaluate(() => {
    const fixture = (globalThis as typeof globalThis & { compactPlaybackFixture: CompactPlaybackFixture }).compactPlaybackFixture
    for (let index = 1; index <= 100; index += 1) {
      fixture.publishProgress(2_000 + index * 1_000)
    }
  })
  await expect.poll(() => page.locator('.now-playing-progress input').evaluate(input => Number((input as HTMLInputElement).value))).toBeGreaterThanOrEqual(102_000)
  expect(await electronApp.evaluate(() => (globalThis as typeof globalThis & { decouplingCalls: typeof beforeRoonProgress }).decouplingCalls)).toEqual(beforeRoonProgress)
  await page.getByRole('button', { name: '喜欢这首歌', exact: true }).click()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { decouplingCalls: { setFavorite: number } }).decouplingCalls.setFavorite)).toBe(1)
  await expect(page.getByRole('button', { name: '喜欢这首歌', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '退出全屏播放' }).click()
  await sourceButton('home').click()
  await expect(page.locator('.global-player')).toContainText(roonItem.title)
})

test('仅网易云来源的正在播放按钮连续收藏与取消，只写网易云 API', async () => {
  const track = { id: '1001', title: '合成单来源网易云曲目', artists: ['合成艺人'], album: '合成专辑', durationMs: 180_000 }
  const snapshot: PlaybackSnapshot = {
    state: 'playing', source: 'netease', currentTrack: track, positionMs: 2_000,
    queue: { items: [{ trackId: track.id, track, qualityPreference: 'auto', preferredSource: 'netease', resolvedSource: 'netease' }], index: 0, hasNext: false, hasPrevious: false },
    canNext: false, canPrevious: false, canStop: true, canPause: true, canResume: false,
  }
  await installCompactPlaybackFixture()
  await electronApp.evaluate(({ ipcMain }, input) => {
    const calls = { neteaseWrites: [] as boolean[], localWrites: [] as boolean[] }
    ;(globalThis as typeof globalThis & { singleNeteaseFavoriteCalls: typeof calls }).singleNeteaseFavoriteCalls = calls
    for (const channel of ['library:like-status', 'library:like', 'favorites:set']) ipcMain.removeHandler(channel)
    ipcMain.handle('library:like-status', () => ({ liked: false }))
    ipcMain.handle('library:like', (_event, _trackId, liked: boolean) => { calls.neteaseWrites.push(liked); return { liked } })
    ipcMain.handle('favorites:set', (_event, _descriptor, favorite: boolean) => { calls.localWrites.push(favorite); return { favorite } })
  }, snapshot)
  await publishCompactPlaybackSnapshot(snapshot)
  await expect(page.locator('.global-player')).toContainText(track.title)
  await page.getByRole('button', { name: '打开正在播放', exact: true }).click()
  const like = page.getByRole('button', { name: '喜欢这首歌', exact: true })
  await expect(like).toBeEnabled()
  await expect(like).toHaveAttribute('aria-pressed', 'false')
  await like.click()
  await expect(like).toHaveAttribute('aria-pressed', 'true')
  await like.click()
  await expect(like).toHaveAttribute('aria-pressed', 'false')
  expect(await electronApp.evaluate(() => (globalThis as typeof globalThis & {
    singleNeteaseFavoriteCalls: { neteaseWrites: boolean[]; localWrites: boolean[] }
  }).singleNeteaseFavoriteCalls)).toEqual({ neteaseWrites: [true, false], localWrites: [] })
})

test('仅本地 Roon 来源的正在播放按钮连续收藏与取消，不写网易云 API', async () => {
  await reloadWithZones([{ zoneId: 'synthetic-zone', displayName: '合成播放设备', selected: true }])
  const album = { reference: 'musicbridge-v2-entity-11111111-1111-4111-8111-111111111112', kind: 'album', title: '合成单来源专辑' }
  const item = { reference: 'musicbridge-v2-entity-22222222-2222-4222-8222-222222222223', kind: 'track', title: '合成单来源 Roon 曲目', artist: '本地艺人', album: album.title, durationMs: 180_000 }
  const track = { id: roonTrackIdFromReference(item.reference), title: item.title, artists: [item.artist], album: item.album, durationMs: item.durationMs }
  const snapshot: PlaybackSnapshot = {
    state: 'playing', source: 'roon', currentTrack: track, positionMs: 2_000,
    queue: { items: [{ trackId: track.id, track, qualityPreference: 'auto', preferredSource: 'roon', resolvedSource: 'roon' }], index: 0, hasNext: false, hasPrevious: false },
    selectedZoneId: 'synthetic-zone', canNext: false, canPrevious: false, canStop: true, canPause: true, canResume: false,
  }
  await electronApp.evaluate(({ ipcMain }, input) => {
    const calls = { neteaseWrites: [] as boolean[], localWrites: [] as Array<{ kind: string; title: string; favorite: boolean }> }
    ;(globalThis as typeof globalThis & { singleRoonFavoriteCalls: typeof calls }).singleRoonFavoriteCalls = calls
    const pageOf = (page: { offset: number; limit: number }, items: unknown[]) => ({ ...page, items, total: items.length, hasMore: false })
    for (const channel of ['roon:library:albums', 'roon:library:album', 'roon:library:queue', 'library:like', 'favorites:check', 'favorites:set']) ipcMain.removeHandler(channel)
    ipcMain.handle('roon:library:albums', (_event, page) => pageOf(page, [input.album]))
    ipcMain.handle('roon:library:album', (_event, _reference, page) => pageOf(page, [input.item]))
    ipcMain.handle('roon:library:queue', () => ({ queued: true }))
    ipcMain.handle('library:like', (_event, _trackId, liked: boolean) => { calls.neteaseWrites.push(liked); return { liked } })
    ipcMain.handle('favorites:check', () => ({ favorite: false }))
    ipcMain.handle('favorites:set', (_event, descriptor: { kind: string; title: string }, favorite: boolean) => {
      calls.localWrites.push({ kind: descriptor.kind, title: descriptor.title, favorite })
      return { favorite }
    })
  }, { album, item, snapshot })
  await installCompactPlaybackFixture()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await page.locator('.roon-album-card').first().click()
  await page.getByRole('button', { name: `将 ${item.title} 加入队列`, exact: true }).click()
  await expect(page.getByRole('status')).toContainText('已将 Roon 曲目加入队列')
  await publishCompactPlaybackSnapshot(snapshot)
  await expect(page.locator('.global-player')).toContainText(item.title)
  await page.getByRole('button', { name: '打开正在播放', exact: true }).click()
  const like = page.getByRole('button', { name: '喜欢这首歌', exact: true })
  await expect(like).toBeEnabled()
  await expect(like).toHaveAttribute('aria-pressed', 'false')
  await like.click()
  await expect(like).toHaveAttribute('aria-pressed', 'true')
  await like.click()
  await expect(like).toHaveAttribute('aria-pressed', 'false')
  expect(await electronApp.evaluate(() => (globalThis as typeof globalThis & {
    singleRoonFavoriteCalls: { neteaseWrites: boolean[]; localWrites: Array<{ kind: string; title: string; favorite: boolean }> }
  }).singleRoonFavoriteCalls)).toEqual({
    neteaseWrites: [],
    localWrites: [
      { kind: 'track', title: item.title, favorite: true },
      { kind: 'track', title: item.title, favorite: false },
    ],
  })
})

test('本地搜索范围隔离，切页恢复原页面，新搜索清除旧路径，主页仍聚合', async () => {
  await electronApp.evaluate(({ ipcMain }) => {
    const calls: Array<{ query: string; kind: string; offset: number }> = []
    ;(globalThis as typeof globalThis & { localSearchCalls: typeof calls }).localSearchCalls = calls
    const ref = (id: number) => `musicbridge-v2-entity-11111111-1111-4111-8111-${String(id).padStart(12, '0')}`
    for (const name of ['roon:library:albums', 'roon:library:artists', 'roon:library:search', 'roon:library:album', 'roon:library:artist', 'library:search', 'library:search-artists', 'library:search-albums']) ipcMain.removeHandler(name)
    const empty = (page: { offset: number; limit: number }) => ({ ...page, items: [], hasMore: false })
    ipcMain.handle('roon:library:albums', (_event, page) => ({ ...empty(page), items: [{ reference: ref(1), kind: 'album', title: '全部本地专辑' }] }))
    ipcMain.handle('roon:library:artists', (_event, page) => ({ ...empty(page), items: [{ reference: ref(2), kind: 'artist', title: '全部本地艺术家' }] }))
    ipcMain.handle('roon:library:search', async (_event, query, page, kind) => {
      calls.push({ query, kind, offset: page.offset })
      if (query === '无匹配') return empty(page)
      const all = Array.from({ length: 26 }, (_, i) => ({ reference: ref(i + 10), kind, title: `${query} 本地${kind === 'album' ? '专辑' : '艺人'} ${i + 1}` }))
      return { ...page, total: all.length, hasMore: page.offset + page.limit < all.length, items: all.slice(page.offset, page.offset + page.limit) }
    })
    ipcMain.handle('roon:library:album', async (_event, _ref, page) => { await new Promise(resolve => setTimeout(resolve, 250)); return empty(page) })
    ipcMain.handle('roon:library:artist', (_event, _ref, page) => ({ ...empty(page), items: [{ reference: ref(99), kind: 'album', title: '艺术家的专辑' }] }))
    for (const name of ['library:search', 'library:search-artists', 'library:search-albums']) ipcMain.handle(name, (_event, query, page) => {
      calls.push({ query, kind: name, offset: page.offset }); return empty(page)
    })
  })
  // 虚拟网格只挂可见窗口；逐段核对26条逻辑结果，保留分页、次序和首尾可达保护。
  async function expectCompleteAlbumResults(): Promise<void> {
    const scroll = page.locator('.content-scroll')
    const grid = page.locator('.roon-album-grid')
    const savedScroll = await scroll.evaluate(element => element.scrollTop)
    await scroll.evaluate(element => { element.scrollTop = element.scrollHeight })
    await expect(grid).toHaveAttribute('data-grid-window', 'true')
    await expect(grid).toHaveAttribute('data-grid-end', '26')
    await expect(grid.locator('[data-grid-index="25"] .roon-album-copy strong')).toHaveText('逆光 本地专辑 26')
    const titles = new Map<number, string>()
    for (const fraction of [0, 0.5, 1]) {
      await scroll.evaluate(async (element, value) => {
        element.scrollTop = (element.scrollHeight - element.clientHeight) * value
        await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      }, fraction)
      for (const entry of await grid.locator('[data-grid-index]').evaluateAll(elements => elements.map(element => ({
        index: Number((element as HTMLElement).dataset.gridIndex),
        title: element.querySelector('.roon-album-copy strong')?.textContent ?? '',
      })))) titles.set(entry.index, entry.title)
    }
    expect([...titles].sort((left, right) => left[0] - right[0])).toEqual(
      Array.from({ length: 26 }, (_, index) => [index, `逆光 本地专辑 ${index + 1}`]),
    )
    await scroll.evaluate((element, value) => { element.scrollTop = value }, savedScroll)
    await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(savedScroll)
  }
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  const albumsSearch = page.getByRole('searchbox', { name: '搜索本地专辑', exact: true })
  await albumsSearch.fill('逆光')
  await expect(page.locator('.roon-album-card').first()).toContainText('逆光 本地专辑 1')
  await expect(page.locator('.view-search')).toHaveCount(0)
  await page.locator('.content-scroll').evaluate(e => { e.scrollTop = e.scrollHeight })
  await expectCompleteAlbumResults()
  await page.screenshot({ path: path.join(os.tmpdir(), 'musicbridge-local-search-albums.png') })
  await page.locator('.content-scroll').evaluate(element => { element.scrollTop = 0 })
  await page.getByRole('button', { name: /逆光 本地专辑 1 封面/ }).first().click()
  await expect(page.getByRole('heading', { name: '逆光 本地专辑 1', exact: true })).toBeVisible()
  // 详情请求尚未完成就切页，迟到响应不能把页面切回去。
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  await page.waitForTimeout(300)
  await expect(page.getByRole('heading', { name: '艺术家', exact: true })).toBeVisible()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(page.getByRole('heading', { name: '逆光 本地专辑 1', exact: true })).toBeVisible()
  await expect(albumsSearch).toHaveValue('逆光')
  await page.locator('.roon-album-detail-view .back-link').click()
  await expect(albumsSearch).toHaveValue('逆光')
  await page.waitForTimeout(300)
  await expectCompleteAlbumResults()
  await page.locator('.content-scroll').evaluate(e => { e.scrollTop = 200 })
  const retainedScrollTop = await page.locator('.content-scroll').evaluate(e => e.scrollTop)
  expect(retainedScrollTop).toBeGreaterThan(0)
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(albumsSearch).toHaveValue('逆光')
  await expectCompleteAlbumResults()
  await expect.poll(() => page.locator('.content-scroll').evaluate(e => e.scrollTop)).toBe(retainedScrollTop)
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  const artistsSearch = page.getByRole('searchbox', { name: '搜索本地艺术家', exact: true })
  await expect(artistsSearch).toHaveValue('')
  await artistsSearch.fill('孙燕姿')
  await page.getByRole('button', { name: /孙燕姿 本地艺人 1 封面/ }).first().click()
  await page.getByRole('button', { name: /艺术家的专辑 封面/ }).click()
  await expect(page.locator('.roon-album-detail-view .back-link')).toContainText('孙燕姿 本地艺人 1')
  await page.locator('.roon-album-detail-view .back-link').click()
  await expect(page.getByRole('heading', { name: '孙燕姿 本地艺人 1', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /艺术家的专辑 封面/ })).toBeVisible()
  await page.waitForTimeout(300)
  await expect(page.getByRole('heading', { name: '孙燕姿 本地艺人 1', exact: true })).toBeVisible()
  // 保存已打开的艺术家详情，而不只恢复搜索结果列表。
  await page.getByRole('button', { name: '打开设置', exact: true }).first().click()
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  await expect(page.getByRole('heading', { name: '孙燕姿 本地艺人 1', exact: true })).toBeVisible()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await page.getByRole('button', { name: /全部本地专辑 封面/ }).click()
  await expect(page.getByRole('heading', { name: '全部本地专辑', exact: true })).toBeVisible()
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  await expect(page.getByRole('heading', { name: '孙燕姿 本地艺人 1', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /艺术家的专辑 封面/ })).toBeVisible()
  await page.locator('[aria-labelledby="roon-artist-heading"] .back-link').click()
  await expect(artistsSearch).toHaveValue('孙燕姿')
  await expect(page.getByRole('heading', { name: '艺术家', exact: true })).toBeVisible()
  const localCalls = await electronApp.evaluate(() => (globalThis as typeof globalThis & { localSearchCalls: Array<{query: string;kind: string;offset: number}> }).localSearchCalls)
  expect(localCalls.every(x => x.query === '逆光' ? x.kind === 'album' : x.kind === 'artist')).toBe(true)
  expect(localCalls.some(x => x.query === '逆光' && x.offset === 24)).toBe(true)
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(albumsSearch).toHaveValue('')
  await expect(page.getByText('全部本地专辑', { exact: true })).toBeVisible()
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  await expect(artistsSearch).toHaveValue('孙燕姿')
  await expect(page.getByRole('button', { name: /孙燕姿 本地艺人 1 封面/ }).first()).toBeVisible()
  await artistsSearch.fill('无匹配')
  await expect(page.getByText('没有匹配的本地艺术家', { exact: true })).toBeVisible()
  await artistsSearch.press('Escape')
  await expect(page.getByText('全部本地艺术家', { exact: true })).toBeVisible()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(albumsSearch).toHaveValue('')
  await albumsSearch.fill('无匹配')
  await expect(page.getByText('没有匹配的本地专辑', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '清除搜索', exact: true }).click()
  await expect(page.getByText('全部本地专辑', { exact: true })).toBeVisible()
  await sourceButton('home').click()
  await sidebarSearch().fill('聚合验证')
  await expect(page.locator('.view-search')).toBeVisible()
  await expect.poll(() => electronApp.evaluate(() => (globalThis as typeof globalThis & { localSearchCalls: Array<{kind: string}> }).localSearchCalls.filter(x => x.kind.startsWith('library:')).length)).toBe(3)
  await page.getByRole('button', { name: '艺人', exact: true }).click()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(albumsSearch).toHaveValue('')
  await sourceButton('home').click()
  await expect(sidebarSearch()).toHaveValue('聚合验证')
  await expect(page.getByRole('button', { name: '艺人', exact: true })).toHaveAttribute('aria-current', 'page')
  await page.getByRole('button', { name: '打开 聚合验证 本地艺人 1', exact: true }).click()
  await page.getByRole('button', { name: /艺术家的专辑 封面/ }).click()
  await expect(page.locator('.roon-album-detail-view .back-link')).toContainText('聚合验证 本地艺人 1')
  await page.locator('[data-sidebar-source="roon-artists"]').click()
  await sourceButton('home').click()
  await expect(page.getByRole('heading', { name: '艺术家的专辑', exact: true })).toBeVisible()
  await page.locator('.roon-album-detail-view .back-link').click()
  await expect(page.getByRole('heading', { name: '聚合验证 本地艺人 1', exact: true })).toBeVisible()
  await page.locator('[aria-labelledby="roon-artist-heading"] .back-link').click()
  await expect(page.locator('.view-search')).toBeVisible()
  await expect(sidebarSearch()).toHaveValue('聚合验证')
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(albumsSearch).toHaveValue('')
  await albumsSearch.fill('新查询')
  await expect(page.locator('.roon-album-card').first()).toContainText('新查询 本地专辑 1')
  await sourceButton('home').click()
  await expect(sidebarSearch()).toHaveValue('')
  await expect(page.locator('.view-search')).toHaveCount(0)
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(albumsSearch).toHaveValue('新查询')
  await expect(page.locator('.roon-album-card').first()).toContainText('新查询 本地专辑 1')
  await sourceButton('home').click()
  await sidebarSearch().fill('替换本地搜索')
  await expect(page.locator('.view-search')).toBeVisible()
  await page.locator('[data-sidebar-source="roon-albums"]').click()
  await expect(albumsSearch).toHaveValue('')
  await expect(page.getByText('全部本地专辑', { exact: true })).toBeVisible()
})
