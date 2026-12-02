import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import * as vue from 'vue'
import { compileScript, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { roonTrackIdFromReference } from '@music-bridge/contracts'

/** 执行两个实际面板的组合式逻辑。替身仅提供设备、Roon 和时钟边界。 */
async function panel(name: string, props: object, window: object, navigator: object = {}) {
  const source = await readFile(new URL('../src/renderer/src/components/recording/' + name + '.vue', import.meta.url), 'utf8')
  const script = compileScript(parse(source).descriptor, { id: name })
  const code = ts.transpileModule(script.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const cleanup: Array<() => void> = []
  let poll: (() => void) | undefined
  const scope = vue.effectScope(), module = { exports: { default: { setup: (..._args: unknown[]): Record<string, any> => ({}) } } }
  const load = (key: string) => key === 'vue' ? { ...vue, onMounted: () => {}, onBeforeUnmount: (callback: () => void) => cleanup.push(callback) } : { roonTrackIdFromReference }
  new Function('require', 'module', 'exports', 'window', 'navigator', 'setTimeout', 'clearInterval', code)(
    load, module, module.exports, window, navigator, (next: () => void) => { poll = next; return 1 }, () => { poll = undefined },
  )
  const state = scope.run(() => module.exports.default.setup(props, { emit: () => {}, expose: () => {} }))!
  return { state, poll: () => poll?.(), close: () => { cleanup.forEach(fn => fn()); scope.stop() } }
}
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const ref = 'musicbridge-v2-entity-' + randomUUID()
const track = { id: randomUUID(), metadata: { title: '无时长曲目' } }
const zoneId = 'test-zone', entryId = randomUUID(), trackId = roonTrackIdFromReference(ref)

test('直出等待实际曲终，区域被接管时不暂停其他播放，也不自动翻面', async () => {
  let state = 'idle', zone = zoneId, pauses = 0
  const api = {
    getMasterDraftTrackRuntime: async () => ({ reference: ref }), selectZone: async () => {},
    playRoonTrack: async () => { state = 'playing' },
    getPlaybackState: async () => ({ state, source: 'roon', repeatMode: 'none', selectedZoneId: zone,
      currentTrack: { id: trackId }, queue: { items: [{ entryId, trackId }], index: 0 }, positionMs: 300000 }),
    pause: async () => { pauses++; return { state: 'paused', selectedZoneId: zoneId } },
  }
  const fixture = await panel('RecordingDirectDeckPanel', { draft: { id: randomUUID() }, sides: [{ name: 'A', tracks: [track] }, { name: 'B', tracks: [track] }] }, { musicBridge: api })
  try {
    const d = fixture.state
    d.selectedZoneId.value = zoneId; d.preRollSeconds.value = 0
    d.startRecordingSide(); await settle()
    assert.equal(d.phase.value, 'playing')
    fixture.poll(); await settle(); assert.equal(d.phase.value, 'playing')
    state = 'idle'; fixture.poll(); await settle(); assert.equal(d.phase.value, 'confirm-end')
    await d.finishTrack(); assert.equal(d.phase.value, 'side-complete')
    assert.equal(d.selectedSideName.value, 'A')
    d.switchToSideB(); d.startRecordingSide(); await settle()
    zone = 'other-zone'; fixture.poll(); await settle(); assert.equal(d.phase.value, 'unconfirmed')
    await d.stopRecording(); assert.equal(pauses, 0)
    d.acknowledgeStopped(); assert.equal(d.phase.value, 'stopped')
  } finally { fixture.close() }
})

test('已知时长的曲目在接近末尾被外部停止时，须确认实录结果后才能完成这一面', async () => {
  let state = 'idle'
  const api = {
    getMasterDraftTrackRuntime: async () => ({ reference: ref }), selectZone: async () => {},
    playRoonTrack: async () => { state = 'playing' },
    getPlaybackState: async () => ({ state, source: 'roon', selectedZoneId: zoneId,
      currentTrack: { id: trackId }, queue: { items: [{ entryId, trackId }], index: 0 }, positionMs: 299500 }),
  }
  const source = { ...track, metadata: { title: '已知时长曲目', durationMs: 300000 } }
  const fixture = await panel('RecordingDirectDeckPanel', { draft: { id: randomUUID() }, sides: [{ name: 'A', tracks: [source] }] }, { musicBridge: api })
  try {
    const d = fixture.state
    d.selectedZoneId.value = zoneId
    d.preRollSeconds.value = 0
    d.startRecordingSide()
    await settle()
    state = 'idle'
    fixture.poll()
    await settle()
    assert.equal(d.phase.value, 'confirm-end')
    assert.deepEqual(d.completedSides.value, [])
    await d.finishTrack()
    assert.deepEqual(d.completedSides.value, ['A'])
  } finally { fixture.close() }
})

test('校准选定声卡失败时不会连接信号源或恢复音频播放', async () => {
  let starts = 0, resumes = 0, closes = 0
  const node = () => ({ gain: { value: 0, setTargetAtTime() {}, cancelScheduledValues() {} }, connect() {} })
  class FakeContext {
    currentTime = 0
    state = 'suspended'
    createGain = node
    createChannelMerger = node
    createAnalyser = node
    async setSinkId() { throw new Error('声卡已断开') }
    async resume() { resumes++ }
    createOscillator() { starts++; return node() }
    async close() { closes++ }
  }
  const fixture = await panel('RecordingCalibrationPanel', {}, { AudioContext: FakeContext, musicBridge: { getPlaybackState: async () => ({ state: 'idle' }) } })
  try {
    fixture.state.selectedSinkId.value = 'selected-device'
    await fixture.state.startSignal()
    assert.match(fixture.state.error.value, /重新选择声卡/u)
    assert.equal(fixture.state.running.value, false)
    assert.equal(starts, 0)
    assert.equal(resumes, 0)
  } finally { fixture.close() }
  assert.equal(closes, 1)
})
