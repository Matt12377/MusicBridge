import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileScript, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import * as vue from 'vue'
import type { MousaDaily35Issue, MousaDaily35Item } from '@music-bridge/contracts'
import * as radar from '../src/renderer/src/composables/application/daily35Radar.js'

interface Host { type: string; text: string; props: Record<string, any>; children: Host[]; parent: Host | null }
const node = (type = '', text = ''): Host => ({ type, text, props: {}, children: [], parent: null })
const detach = (child: Host) => {
  if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
  child.parent = null
}
const renderer = vue.createRenderer<Host, Host>({
  createElement: tag => node(tag), createText: text => node('text', text), createComment: () => node('comment'),
  setText: (el, text) => { el.text = text },
  setElementText: (el, text) => { el.text = text; el.children = [] },
  patchProp: (el, key, _old, value) => { el.props[key] = value },
  insert: (el, parent, anchor) => {
    detach(el)
    el.parent = parent
    const i = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(i < 0 ? parent.children.length : i, 0, el)
  },
  remove: detach,
  parentNode: el => el.parent,
  nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
})

// 编译真实 SFC 与组别逻辑。只隔离封面加载、文件系统操作和宿主皮肤。
async function view() {
  const file = new URL('../src/renderer/src/components/views/MousaDaily35View.vue', import.meta.url)
  const { descriptor, errors } = parse(await readFile(file, 'utf8'), { filename: file.pathname })
  assert.deepEqual(errors, [])
  const script = compileScript(descriptor, { id: 'daily35', inlineTemplate: true })
  const js = ts.transpileModule(script.content, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const mod = { exports: {} as { default: vue.Component } }
  const load = (id: string) => {
    if (id === 'vue') return vue
    if (id.endsWith('daily35Radar.js')) return radar
    if (id.endsWith('appearance.js')) return { appearanceKey: Symbol('appearance') }
    if (id.endsWith('mousa-artwork-context.js')) return { mousaArtworkKey: Symbol('art') }
    if (id.endsWith('manual-corrections.js')) return { useCorrections: () => undefined }
    if (id.endsWith('resolveTrackAlbumTarget.js')) return { canOpenRecordingAlbum: () => false }
    if (id.endsWith('.vue')) return { default: { render: () => vue.h('span') } }
    throw Error(id)
  }
  new Function('require', 'module', 'exports', js)(load, mod, mod.exports)
  return mod.exports.default
}

const track = (slotIndex: number, radarKind?: MousaDaily35Item['radarKind']): MousaDaily35Item => ({
  slotIndex, slotTier: 'core', radarKind, familiarity: 'unheard_in_mousa',
  reasonText: '同一艺人的另一张专辑' + slotIndex,
  recallChannels: ['local-library-meta'], replacedCount: 0, aggregatedLiked: false, activeHeartSources: [],
  recording: {
    recordingId: 'rec:' + slotIndex, title: '歌' + slotIndex, artists: ['歌手'], workKey: '歌曲',
    language: 'zh', versionMarkers: ['日版' + slotIndex], sources: [],
  },
})

test('私藏页面切组、点歌、随机、反馈、换批和换成员使用当前可见的原始条目', async t => {
  const component = await view()
  const first: MousaDaily35Issue = {
    issueId: 'issue', accountDomain: 'A', recommendationDate: '2026-12-17', timeZone: 'Asia/Shanghai',
    revision: 1, status: 'ready', seedCount: 3, targetCount: 35, generatedAt: 1,
    tierCounts: { core: 3, adjacent: 0, explore: 0 },
    items: [track(5, 'match'), track(15, 'adjacent'), track(21, 'artist_deep')],
  }
  const plays: radar.Daily35PlayRequest[] = []
  const dislikes: number[] = []
  const issue = vue.shallowRef(first)
  const root = node()
  const app = renderer.createApp({ render: () => vue.h(component, {
    issue: issue.value, loading: false, auditionExcludeMode: false,
    onPlay: (event: radar.Daily35PlayRequest) => plays.push(event),
    onDislike: (_: unknown, slot: number) => dislikes.push(slot),
  }) })
  app.mount(root)
  t.after(() => app.unmount())
  const all = (el: Host = root): Host[] => [el, ...el.children.flatMap(all)]
  const named = (name: string) => all().find(el => el.props['aria-label'] === name)
  const byClass = (name: string) => all().filter(el => String(el.props.class).split(' ').includes(name))
  async function click(el: Host | undefined, detail = 1) {
    assert.ok(el)
    el.props.onClick({ detail, stopPropagation() {} })
    await vue.nextTick()
  }
  assert.equal(byClass('mousa-radar-group').length, 3)
  await click(named('遗珠拾光，2 首'))
  assert.equal(named('遗珠拾光，2 首')!.props['aria-pressed'], true)
  assert.deepEqual(byClass('mousa-track-title').map(x => x.text), ['歌5', '歌21'])
  assert.deepEqual(byClass('mousa-ver-tag').map(x => x.text), ['日版5', '日版21'])
  await click(named('播放遗珠拾光'))
  await click(named('随机播放遗珠拾光'))
  await click(named('播放歌21，歌手'))
  await click(named('播放歌21，歌手'), 2)
  assert.deepEqual(plays.map(p => [p.shuffle, ...radar.daily35PlayItems(first, p).map(i => i.slotIndex)]), [
    [false, 5, 21], [true, 5, 21], [false, 21],
  ])
  await click(named('不再推荐这版录音'))
  assert.deepEqual(dislikes, [5])
  await click(named('查看推荐依据'))
  assert.ok(byClass('mousa-reason-drawer').length)
  issue.value = { ...first, revision: 2 }
  await vue.nextTick()
  assert.equal(named('全部，3 首')!.props['aria-pressed'], true)
  assert.equal(byClass('mousa-reason-drawer').length, 0)
  await click(named('意外发现，1 首'))
  assert.equal(named('随机播放意外发现')!.props.disabled, true)
  issue.value = { ...issue.value, accountDomain: 'B' }
  await vue.nextTick()
  assert.equal(named('全部，3 首')!.props['aria-pressed'], true)
  issue.value = { ...issue.value, items: [track(1)] }
  await vue.nextTick()
  assert.equal(byClass('mousa-radar-group').length, 0)
  assert.deepEqual(byClass('mousa-track-title').map(x => x.text), ['歌1'])
  await click(named('播放今日私藏'))
  assert.equal(plays.at(-1)!.issue.accountDomain, 'B')
})
