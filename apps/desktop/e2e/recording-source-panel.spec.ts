import path from 'node:path'
import { copyFile, mkdir, mkdtemp } from 'node:fs/promises'
import { _electron as electron, expect, test } from '@playwright/test'
import { waitForMainWindow, waitForCoreReady } from './main-window.js'
import { testElectronArguments } from '../scripts/test-keychain.mjs'

type Delay = { choose(): void; acknowledge(): void; acknowledgeConfirmation(): void; picks: number; ackPending: boolean; confirmationAckPending: boolean }

test('源文件回执延迟时可离开、重新进入并人工确认同一份 DSF', async () => {
  test.setTimeout(120_000)
  const cwd = path.resolve(import.meta.dirname, '..')
  const directory = await mkdtemp(path.join(process.env.TMPDIR!, 'musicbridge-ui-e2e-source-'))
  const authorized = path.join(directory, '源文件')
  await mkdir(authorized)
  const filename = 'synthetic-balanced-dsd64.dsf'
  const file = path.join(authorized, filename)
  await copyFile(path.join(cwd, '../../packages/bridge-core/test/fixtures/mbrs003/dsd', filename), file)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/^(MUSIC_BRIDGE_|NETEASE_|ROON_)/u.test(key))) as Record<string, string>
  const app = await electron.launch({ cwd, args: testElectronArguments([path.join(cwd, 'dist/main/index.js')], 'mock'), env: {
    ...env, MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_UI_E2E_OFFLINE: '1', MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY: '1',
    MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: directory,
  } })
  try {
    const page = await waitForMainWindow(app)
    await waitForCoreReady(page)
    const draft = await page.evaluate(async () => {
      const api = window.musicBridge
      const albums = await api.searchPhysicalRoonAlbums('', { offset: 0, limit: 1 })
      const tracks = await api.getRoonAlbumTracks(albums.items[0]!.reference, { offset: 0, limit: 1 })
      return api.appendMasterDraft({ commandId: crypto.randomUUID(), title: '源文件延迟回执', programType: 'compilation', references: [tracks.items[0]!.reference], userConfirmed: true })
    })
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }) }, authorized)
    await page.evaluate(() => window.musicBridge.chooseRecordingSourceRoot(crypto.randomUUID()))
    await page.locator('[data-sidebar-source="recording"]').click()
    await page.getByRole('button', { name: /^源文件延迟回执 /u }).click()
    const open = page.getByRole('button', { name: '核对音源', exact: true })
    const panel = page.getByRole('region', { name: '实际源文件', exact: true })
    const choose = panel.getByRole('button', { name: '选择文件并校验' })
    const close = panel.getByRole('button', { name: '关闭', exact: true })
    await open.click()
    await expect(choose).toBeEnabled()

    // 只延迟这个窗口中下一次选文件及其回执。每次提交、确认和工作库读取都使用原处理程序。
    await app.evaluate(({ dialog, ipcMain }, selectedPath) => {
      type Invoke = (event: Electron.IpcMainInvokeEvent, payload: { id?: string; request?: { command: string } }) => Promise<{ outboxId?: string }>
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Invoke> })._invokeHandlers
      const submit = handlers.get('commandOutbox:submit')!
      const acknowledge = handlers.get('commandOutbox:acknowledge')!
      let outboxId: string | undefined, confirmationId: string | undefined
      const delays: Delay = { choose() {}, acknowledge() {}, acknowledgeConfirmation() {}, picks: 0, ackPending: false, confirmationAckPending: false }
      const selecting = new Promise<void>(resolve => { delays.choose = resolve })
      const acknowledging = new Promise<void>(resolve => { delays.acknowledge = resolve })
      const confirming = new Promise<void>(resolve => { delays.acknowledgeConfirmation = resolve })
      Object.assign(globalThis, { sourcePanelDelay: delays })
      dialog.showOpenDialog = async () => {
        delays.picks++
        await selecting
        return { canceled: false, filePaths: [selectedPath] }
      }
      ipcMain.removeHandler('commandOutbox:submit')
      ipcMain.handle('commandOutbox:submit', async (event, payload: Parameters<Invoke>[1]) => {
        const result = await submit(event, payload)
        if (payload.request?.command === 'recordingSources.choose') outboxId = result.outboxId
        if (payload.request?.command === 'recordingSources.confirm') confirmationId = result.outboxId
        return result
      })
      ipcMain.removeHandler('commandOutbox:acknowledge')
      ipcMain.handle('commandOutbox:acknowledge', async (event, payload: Parameters<Invoke>[1]) => {
        if (outboxId && payload.id === outboxId) {
          delays.ackPending = true
          await acknowledging
          delays.ackPending = false
        }
        if (confirmationId && payload.id === confirmationId) {
          delays.confirmationAckPending = true
          await confirming
          delays.confirmationAckPending = false
        }
        return acknowledge(event, payload)
      })
    }, file)

    const state = () => app.evaluate(() => {
      const { picks, ackPending, confirmationAckPending } = (globalThis as unknown as { sourcePanelDelay: Delay }).sourcePanelDelay
      return { picks, ackPending, confirmationAckPending }
    })
    await choose.click()
    await expect.poll(state).toMatchObject({ picks: 1 })
    await expect(choose).toBeDisabled()
    await expect(panel.getByRole('status').filter({ hasText: '系统选择窗口' })).toBeVisible()
    await close.click()
    await expect(panel).toBeHidden()
    await open.click()
    await expect(choose).toBeDisabled()
    await choose.click({ force: true })
    expect((await state()).picks).toBe(1)
    await app.evaluate(() => (globalThis as unknown as { sourcePanelDelay: Delay }).sourcePanelDelay.choose())
    await expect.poll(state).toMatchObject({ picks: 1, ackPending: true })
    await expect(panel.getByText('校验完成', { exact: true })).toBeVisible({ timeout: 12_000 })
    await expect(panel.getByText(filename, { exact: true })).toBeVisible()
    const checkbox = panel.getByRole('checkbox', { name: /我已核对/u })
    await checkbox.check()
    await expect(panel.getByRole('button', { name: '确认曲目对应' })).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await open.click()
    await checkbox.check()
    await app.evaluate(() => (globalThis as unknown as { sourcePanelDelay: Delay }).sourcePanelDelay.acknowledge())
    await expect.poll(state).toMatchObject({ picks: 1, ackPending: false })
    await expect(checkbox).toBeChecked()
    await panel.getByRole('button', { name: '确认曲目对应' }).click()
    await expect.poll(state).toMatchObject({ confirmationAckPending: true })
    await expect(panel.getByText(/源验证条件已满足/u)).toBeVisible({ timeout: 12_000 })
    const persisted = await page.evaluate(id => window.musicBridge.getDraftSources(id), draft.draftId)
    expect(persisted.tracks[0]?.jobs).toHaveLength(1)
    expect(persisted.tracks[0]?.binding?.userConfirmed).toBe(true)
    const recheck = panel.getByRole('button', { name: '重新完整校验' })
    await expect(recheck).toBeEnabled()
    await panel.getByRole('heading', { name: '校验记录' }).click()
    await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(open).toBeFocused()
    await open.click()
    await recheck.click()
    await expect.poll(async () => (await page.evaluate(id => window.musicBridge.getDraftSources(id), draft.draftId)).tracks[0]?.jobs.filter(job => job.state === 'completed').length).toBe(2)
    expect(await state()).toMatchObject({ picks: 1, confirmationAckPending: true })
    await app.evaluate(() => (globalThis as unknown as { sourcePanelDelay: Delay }).sourcePanelDelay.acknowledgeConfirmation())
    await expect.poll(state).toMatchObject({ confirmationAckPending: false })
    await panel.getByRole('heading', { name: '校验记录' }).click()
    await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(panel).toBeHidden()
    await expect(open).toBeFocused()
  } finally { await app.close() }
})
