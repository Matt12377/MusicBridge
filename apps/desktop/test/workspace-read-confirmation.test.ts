import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { readFileSync } from 'node:fs'
import { parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { ref } from 'vue'
import type * as contracts from '@music-bridge/contracts'
import { useLocalWorkbenchLibrary, type LocalLibraryWorkspaceApi } from '../src/renderer/src/composables/application/local-library-workbench/library.js'

// 执行实际App入口与真实library组合函数；合成API不代表Owner、目录或普通App证据。
const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`
const datasetId = id(1), libraryId = id(2)
const nameSettings: contracts.LocalNameSettings = { revision: '1', backend: 'ollama',
  ollama: { endpoint: 'http://127.0.0.1:11434', model: 'synthetic-local' },
  vllm: { endpoint: 'http://127.0.0.1:8000/v1', model: 'synthetic-vllm' },
  cloud: { endpoint: 'https://example.invalid/v1', model: 'synthetic-cloud', keyConfigured: false } }
function gate() {
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const promise = new Promise<void>(resolve => { release = resolve })
  return { entered, promise, enter, release }
}
function appEntryCode(): string {
  const { descriptor } = parse(readFileSync(new URL('../src/renderer/src/App.vue', import.meta.url), 'utf8'))
  const source = ts.createSourceFile('App.vue.ts', descriptor.scriptSetup!.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const functions = ['loadWorkspace'].map(name => {
    const matches = source.statements.filter((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name)
    assert.equal(matches.length, 1); return matches[0]!.getText(source)
  })
  const declarations = source.statements.filter(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(value => ts.isIdentifier(value.name) && value.name.text === 'workspaceLoading'))
  assert.equal(declarations.length, 1)
  return ts.transpileModule(declarations[0]!.getText(source) + '\n' + functions[0], {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText
}
const entryCode = appEntryCode()
function fixture(t: TestContext) {
  const calls: { command: string; payload: unknown }[] = []
  const control = { datasetId, libraries: [libraryId] as string[], libraryFailure: false, nameFailure: false, contextFailure: false,
    foreignAlbum: false, blockOpen: false, nextRead: null as ReturnType<typeof gate> | null,
    nextName: null as ReturnType<typeof gate> | null, nextContext: null as ReturnType<typeof gate> | null }
  const libraryState = (): contracts.LocalLibraryManagementReadback => ({ datasetId: control.datasetId, revision: '1', scanConcurrency: 12,
    libraries: control.libraries.map(libraryId => ({ libraryId, label: '合成原音乐库', role: 'catalog', online: true, watching: false,
      latestSnapshotId: id(3), totalAlbums: 1, totalTracks: 1, scanState: 'complete' })) })
  const api: LocalLibraryWorkspaceApi = {
    async localLibraryManagement<C extends contracts.LocalLibraryManagementMainCommand>(command: C, payload: contracts.LocalLibraryManagementMainPayloads[C]): Promise<contracts.LocalLibraryManagementMainResults[C]> {
      calls.push({ command, payload: structuredClone(payload) })
      let value: unknown
      if (command === 'library.read') {
        const held = control.nextRead; control.nextRead = null
        if (held) { held.enter(); await held.promise }
        if (control.libraryFailure) throw new Error('合成列表失败 /private-only')
        value = libraryState()
      } else if (command === 'library.album.capture' || command === 'library.albums.capture') throw new Error('不应调用旧专辑捕获')
      else if (command === 'library.capture') {
        const held = control.nextContext; control.nextContext = null
        if (held) { held.enter(); await held.promise }
        if (control.contextFailure) throw new Error('合成范围失败 /private-only')
        const ids = (payload as contracts.LocalLibraryManagementPayloads['library.capture']).libraryIds
        value = { datasetId: control.datasetId, captureId: id(6), libraryIds: [...ids], revision: '1',
          lyricsLibraries: ids.map(libraryId => ({ datasetId: control.datasetId, libraryId, captureId: id(7) })) }
      } else throw new Error('合成未知原写请求')
      return value as contracts.LocalLibraryManagementMainResults[C]
    },
    async localNameSettings<C extends contracts.LocalNameSettingsCommand>(command: C, payload: contracts.LocalNameSettingsPayloads[C]): Promise<contracts.LocalNameSettingsResults[C]> {
      calls.push({ command, payload: structuredClone(payload) })
      if (command !== 'name.settings.read') throw new Error('合成未知原名称写请求')
      const held = control.nextName; control.nextName = null
      if (held) { held.enter(); await held.promise }
      if (control.nameFailure) throw new Error('合成名称失败 /private-only')
      return structuredClone(nameSettings) as contracts.LocalNameSettingsResults[C]
    },
  }
  const model = useLocalWorkbenchLibrary({ api, makeCommandId: () => id(8) }); t.after(model.dispose)
  const app = new Function('workbenchLibrary', 'desktopReadReady', entryCode + '\nreturn {loadWorkspace}')(
    model, ref(true)) as { loadWorkspace(): Promise<boolean> }
  const captures = () => calls.filter(item => item.command === 'library.capture')
  const mutations = () => calls.filter(item => !['library.read','name.settings.read','library.capture'].includes(item.command))
  return { model, app, control, calls, captures, mutations }
}

for (const failure of ['libraryFailure', 'nameFailure'] as const) test('未就绪不进入专辑捕获，解析失败不影响目录读取 ' + failure, async t => {
  const f = fixture(t)
  assert.ok(await f.app.loadWorkspace())
  const before = structuredClone({ state: f.model.state.value, settings: f.model.settings.value })
  f.control[failure] = true
  assert.equal(await f.app.loadWorkspace(),failure === 'nameFailure')
  assert.deepEqual({ state: f.model.state.value, settings: f.model.settings.value }, before)
  f.control[failure] = false
  assert.ok(await f.app.loadWorkspace())
  assert.equal(f.captures().length, 0)
  assert.deepEqual(f.mutations(), [])
})

for (const succeeds of [true, false]) test(`整理并发列表读取共享一次真实结算：${succeeds}`, { timeout: 5000 }, async t => {
  const f = fixture(t), held = gate(); f.control.nextRead = held; f.control.libraryFailure = !succeeds
  const first = f.model.read(), joined = f.model.read()
  await held.entered
  assert.equal(f.calls.filter(value => value.command === 'library.read').length, 1)
  held.release()
  assert.deepEqual(await Promise.all([first, joined]), [succeeds, succeeds])
  assert.equal(f.model.busy.value, false)
  assert.equal(f.model.state.value !== null, succeeds)
})

test('整理列表旧generation迟到：原读取和共享者都false，旧显示不被覆盖', { timeout: 5000 }, async t => {
  const f = fixture(t); assert.equal(await f.model.read(), true)
  const before = f.model.state.value, held = gate(); f.control.nextRead = held
  const first = f.model.read(), joined = f.model.read(); await held.entered
  f.model.dispose(); f.control.datasetId = id(99); held.release()
  assert.deepEqual(await Promise.all([first, joined]), [false, false]); assert.equal(f.model.state.value, before)
  assert.equal(await f.model.read(), false); assert.equal(f.calls.filter(value => value.command === 'library.read').length, 2)
})

test('整理名称旧generation迟到：返回false并保留旧配置', { timeout: 5000 }, async t => {
  const f = fixture(t); assert.equal(await f.model.readNameSettings(), true)
  const before = f.model.settings.value, held = gate(); f.control.nextName = held
  const reading = f.model.readNameSettings(); await held.entered; f.model.dispose(); held.release()
  assert.equal(await reading, false); assert.equal(f.model.settings.value, before)
  assert.equal(await f.model.readNameSettings(), false); assert.equal(f.calls.filter(value => value.command === 'name.settings.read').length, 2)
})

test('整理其他流程占busy不是成功读取，不借原列表进入捕获', { timeout: 5000 }, async t => {
  const f = fixture(t); assert.equal(await f.model.read(), true)
  const finish = f.model.beginNativeImport(); assert.ok(finish)
  assert.equal(await f.app.loadWorkspace(), false)
  assert.equal(f.calls.filter(value => value.command === 'library.read').length, 1)
  assert.equal(f.captures().length, 0); assert.equal(f.mutations().length, 0)
  assert.equal(finish(null), true)
})

test('目录读取与解析配置不会附带打开歌词或建库任务，包含空库和多库', async t => {
  for (const libraries of [[], [libraryId], [libraryId,id(3)]]) {
    const f = fixture(t)
    f.control.libraries = libraries
    assert.ok(await f.app.loadWorkspace())
    assert.deepEqual(f.calls.map(call => call.command), ['library.read','name.settings.read'])
  }
})

test('显式捕获目录失败时保留上一条记录，不再向其他流程绑定', async t => {
  const f = fixture(t)
  assert.ok(await f.model.read())
  assert.ok(await f.model.captureLibraries([libraryId]))
  const previous = f.model.capture.value
  f.control.contextFailure = true
  assert.equal(await f.model.captureLibraries([libraryId]), null)
  assert.equal(f.model.capture.value, previous)
  assert.deepEqual(f.mutations(), [])
})
