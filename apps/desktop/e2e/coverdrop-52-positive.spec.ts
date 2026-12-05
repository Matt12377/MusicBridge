import { _electron as electron, expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { verifiedElectronExecution } from '../scripts/electron-identity.mjs'
import { testElectronArguments } from '../scripts/test-keychain.mjs'
import { e2eTemporaryRoot } from './temporary-root.js'
import { waitForMainWindow } from './main-window.js'

/** 独立合成PCM，原图/歌词/文件及真实账号不进入这个自动化窗口。 */
function wave(): Buffer {
  const format = Buffer.alloc(24); format.write('fmt '); format.writeUInt32LE(16, 4); format.writeUInt16LE(1, 8); format.writeUInt16LE(2, 10); format.writeUInt32LE(44100, 12); format.writeUInt32LE(176400, 16); format.writeUInt16LE(4, 20); format.writeUInt16LE(16, 22)
  const data = Buffer.alloc(8 + 44100 * 4); data.write('data'); data.writeUInt32LE(data.length - 8, 4)
  for (let at = 8; at < data.length; at += 4) { data.writeInt16LE(123 + at % 127, at); data.writeInt16LE(-123 - at % 127, at + 2) }
  const body = Buffer.concat([Buffer.from('WAVE'), format, data]), header = Buffer.alloc(8); header.write('RIFF'); header.writeUInt32LE(body.length, 4); return Buffer.concat([header, body])
}
const hash = (raw: Uint8Array) => createHash('sha256').update(raw).digest('hex')
test('5.2 设置工作台多专辑选择及本地缺封面筛选', async () => {
  test.setTimeout(120000)
  const run = await mkdtemp(path.join(e2eTemporaryRoot(), 'v39-coverdrop-ui-'))
  const profile = await mkdtemp(path.join(e2eTemporaryRoot(), 'musicbridge-ui-e2e-v39-coverdrop-'))
  const source = path.join(run, '合成专辑库'); await mkdir(source)
  const audio = path.join(source, '合成曲目.wav'), raw = wave(); await writeFile(audio, raw, { flag: 'wx', mode: 0o600 })
  // 第二个自有目录由真实扫描分组七张专辑；不更改原单专辑输入。
  const layoutSource = path.join(run, '合成七专辑库'); await mkdir(layoutSource)
  const layoutAssets: { file: string; sha256: string }[] = []
  const coverPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQqNjyHwAEdAJUVL0nqQAAAABJRU5ErkJggg==', 'base64')
  for (let album = 1; album <= 7; album++) {
    const directory = path.join(layoutSource, `专辑${String(album).padStart(2, '0')}`); await mkdir(directory)
    const file = path.join(directory, '合成曲目.wav'); await writeFile(file, raw, { flag: 'wx', mode: 0o600 }); layoutAssets.push({ file, sha256: hash(raw) })
    if (album % 2 === 0) {
      const cover = path.join(directory, 'cover.png'); await writeFile(cover, coverPng, { flag: 'wx', mode: 0o600 }); layoutAssets.push({ file: cover, sha256: hash(coverPng) })
    }
  }
  const identity = verifiedElectronExecution(), desktop = path.resolve(import.meta.dirname, '..')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !/^(MUSIC_BRIDGE_|NETEASE_|ROON_)/u.test(key))) as Record<string, string>
  Object.assign(env, { MUSIC_BRIDGE_UI_E2E: '1', MUSIC_BRIDGE_UI_E2E_OFFLINE: '1', MUSIC_BRIDGE_CORE_TEST_MODE: '1', MUSIC_BRIDGE_TEST_KEYCHAIN_MODE: 'mock', MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR: profile })
  const app = await electron.launch({ executablePath: path.join(identity.packageRoot, 'dist', 'Electron.app/Contents/MacOS/Electron'), args: testElectronArguments([path.join(desktop, 'dist/main/index.js')], 'mock'), cwd: desktop, env })
  try {
    const page = await waitForMainWindow(app), errors: string[] = []; page.on('pageerror', error => errors.push(error.message))
    // 原系统选择结果仍为受控输入：只转发固定library prompt到自有Node子进程，不替换Main/Preload/Owner或目录许可。
    const ts = await import('typescript')
    const chooserSource = await readFile(path.join(desktop, 'src/main/local-library-workbench/native-chooser.ts'), 'utf8')
    const chooserAst = ts.createSourceFile('native-chooser.ts', chooserSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const promptDeclarations = chooserAst.statements.filter((node): node is import('typescript').FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'localWorkbenchNativePromptScript')
    expect(promptDeclarations).toHaveLength(1)
    const originalPrompt = promptDeclarations[0]!
    const privatePrompt = ts.factory.updateFunctionDeclaration(originalPrompt, originalPrompt.modifiers?.filter(item => item.kind !== ts.SyntaxKind.ExportKeyword), originalPrompt.asteriskToken, originalPrompt.name, originalPrompt.typeParameters, originalPrompt.parameters, originalPrompt.type, originalPrompt.body)
    const promptCode = ts.transpileModule(ts.createPrinter().printNode(ts.EmitHint.Unspecified, privatePrompt, chooserAst), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText
    const expectedPrompt = (new Function(`${promptCode}\nreturn localWorkbenchNativePromptScript;`)() as (mode: 'library') => string)('library')
    await app.evaluate(async (_electron, selected) => {
      // Electron Main evaluate独立realm没有动态import callback；只取同进程原Node内建对象。
      const childProcess = process.getBuiltinModule('node:child_process') as typeof import('node:child_process') | undefined
      const builtinModule = process.getBuiltinModule('node:module') as typeof import('node:module') | undefined
      if (!childProcess || typeof childProcess.spawn !== 'function' || !builtinModule || typeof builtinModule.syncBuiltinESMExports !== 'function') throw new Error('Main原Node内建选择模块尚未确认。')
      const { syncBuiltinESMExports } = builtinModule
      const originalSpawn = childProcess.spawn
      const rows: { pid: number | null; closed: boolean; code: number | null; signal: string | null; failed: boolean }[] = []
      const nodeCode = (root: string) => `let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',part=>{input+=part;if(Buffer.byteLength(input)>65536)throw Error('受控picker输入超限');});process.stdin.on('end',()=>{if(input!==${JSON.stringify(selected.expectedPrompt)}){process.stderr.write('非原library prompt');process.exitCode=1;return;}process.stdout.write(JSON.stringify({cancelled:false,value:${JSON.stringify(root)}}));});`
      childProcess.spawn = ((file: string, args: readonly string[], options: import('node:child_process').SpawnOptionsWithoutStdio) => {
        if (file !== '/usr/bin/osascript') return originalSpawn(file, args, options)
        if (args.length !== 2 || args[0] !== '-l' || args[1] !== 'JavaScript') throw new Error('受控picker只接受原固定调用。')
        const chosenRoot = [selected.root, selected.layoutRoot][rows.length]
        if (!chosenRoot) throw new Error('受控picker没有另一原授权目录。')
        const child = originalSpawn(process.execPath, ['-e', nodeCode(chosenRoot)], { ...options, env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' } })
        const row = { pid: child.pid ?? null, closed: false, code: null as number | null, signal: null as string | null, failed: false }; rows.push(row)
        child.once('error', () => { row.failed = true })
        child.once('close', (code, signal) => { row.closed = true; row.code = code; row.signal = signal })
        return child
      }) as typeof childProcess.spawn
      syncBuiltinESMExports()
      ;(globalThis as typeof globalThis & { __musicBridgeV39ControlledPicker?: { evidence(): typeof rows } }).__musicBridgeV39ControlledPicker = { evidence: () => rows.map(row => ({ ...row })) }
    }, { root: layoutSource, layoutRoot: source, expectedPrompt })
    // 按当前 5.2 用户入口添加合成目录，保留原 Main 与 Owner 扫描。
    await page.getByRole('button', { name: '打开设置', exact: true }).click()
    await page.getByRole('tab', { name: '音乐库', exact: true }).click()
    await page.getByRole('button', { name: '添加音乐文件夹并扫描', exact: true }).click()
    const library = page.getByRole('list', { name: '持久多库选择' }).locator('li').filter({ hasText: '合成七专辑库' })
    await expect(library).toContainText('已完成', { timeout: 60000 })
    await expect(library).toContainText(/7\s*首曲目/u)
    await page.getByRole('button', { name: '打开 CoverDrop 工作台', exact: true }).click()
    const studio = page.getByTestId('coverdrop-workspace')
    await expect(studio.getByRole('heading', { name: 'CoverDrop', exact: true })).toBeVisible()
    await studio.getByRole('checkbox', { name: /^选择 专辑01，/u }).check()
    await studio.getByRole('checkbox', { name: /^选择 专辑03，/u }).check()
    await studio.getByRole('button', { name: '整理明确选择的 2 张', exact: true }).click()
    await expect(page.getByText('此次明确选择 2 张专辑。候选与建议。', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '信息与文件整理', exact: true }).click()
    await page.getByRole('button', { name: '整理 MB 信息', exact: true }).click()
    const organizer = page.locator('dialog.local-organizer-dialog')
    await expect(organizer).toContainText('明确选择的 2 首')
    await organizer.getByLabel('年份更正方式', { exact: true }).selectOption('set')
    await organizer.getByLabel('年份更正值', { exact: true }).fill('2026')
    await organizer.getByRole('button', { name: '预览更正', exact: true }).click()
    await expect(organizer.locator('.organizer-preview-item')).toHaveCount(2)
    await expect(organizer.locator('.organizer-preview-item').filter({ hasText: '2026' })).toHaveCount(2)
    await organizer.getByRole('button', { name: '保存这些更正', exact: true }).click()
    await expect(organizer.locator('.organizer-preview-item').filter({ hasText: '已保存' })).toHaveCount(2)
    await organizer.getByRole('button', { name: '关闭信息整理', exact: true }).click()
    await page.locator('[data-sidebar-source="local-library"]').click()
    const browser = page.getByTestId('local-album-browser')
    await browser.getByRole('button', { name: '仅缺封面', exact: true }).click()
    await expect(browser.getByRole('button', { name: '仅缺封面', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await expect(browser.locator('button[data-local-album-id]')).toHaveCount(4)
    await browser.getByRole('button', { name: '全部格式', exact: true }).click()
    await expect(browser.locator('button[data-local-album-id]')).toHaveCount(7)
    for (const asset of layoutAssets) expect(hash(await readFile(asset.file))).toBe(asset.sha256)
    expect(errors).toEqual([])
  } finally { await app.close() }
})
