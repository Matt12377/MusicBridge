<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { roonTrackIdFromReference, type MasterDraft, type RecordingPlaybackTarget } from '@music-bridge/contracts'

interface SideGroup {
  name: string
  tracks: MasterDraft['tracks']
}

interface ZoneOption {
  zoneId: string
  displayName: string
  selected: boolean
}

type DeckPhase = 'idle' | 'preroll' | 'playing' | 'gap' | 'side-complete' | 'stopped' | 'starting' | 'stopping' | 'confirm-end' | 'unconfirmed'

const props = defineProps<{
  draft?: MasterDraft
  sides: readonly SideGroup[]
}>()

const emit = defineEmits<{ activity: [active: boolean] }>()
const api = window.musicBridge
const zones = ref<ZoneOption[]>([])
const selectedZoneId = ref('')
const loadingZones = ref(false)
const selectedSideName = ref('A')
const preRollSeconds = ref(5)
const gapSeconds = ref(5)

const phase = ref<DeckPhase>('idle')
const countdownSec = ref(0)
const currentTrackIndex = ref(-1)
const trackElapsedSec = ref(0)
const sideElapsedSec = ref(0)
const statusMessage = ref('')
const error = ref('')
const completedSides = ref<string[]>([])
const cueLog = ref<{ side: string; index: number; title: string; startSec: number; durationSec?: number }[]>([])

let tickTimer: ReturnType<typeof setInterval> | null = null
let runToken = 0
let owned: RecordingPlaybackTarget | undefined
let launching: Promise<RecordingPlaybackTarget> | undefined
let outputRequested = false
let sideStart = 0
const active = computed(() => !['idle', 'stopped', 'side-complete'].includes(phase.value))
watch(active, value => emit('activity', value), { flush: 'sync' })
defineExpose({ canLeave: () => !active.value })

const activeSide = computed(() =>
  props.sides.find(side => side.name === selectedSideName.value) ?? props.sides[0],
)
const activeTracks = computed(() => activeSide.value?.tracks ?? [])
const totalSideDurationSec = computed(() => {
  const tracks = activeTracks.value
  if (tracks.some(item => item.metadata.durationMs == null)) return undefined
  const musicSec = tracks.reduce((sum, item) => sum + Math.round((item.metadata.durationMs ?? 0) / 1000), 0)
  const gaps = Math.max(0, tracks.length - 1) * gapSeconds.value
  return musicSec + gaps
})
const hasSideB = computed(() => props.sides.some(side => side.name === 'B' && side.tracks.length > 0))
const currentTrack = computed(() => (currentTrackIndex.value >= 0 ? activeTracks.value[currentTrackIndex.value] : undefined))

function fmtSec(total?: number): string {
  if (total === undefined) return '时长待确认'
  const safe = Math.max(0, Math.floor(total))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function clearTimers(): void {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
}

async function refreshZones(): Promise<void> {
  if (active.value || loadingZones.value) return
  loadingZones.value = true
  error.value = ''
  try {
    const result = await api.listZones()
    zones.value = result.zones
      .filter(z => !z.zoneId.startsWith('mousa-dac:') && !z.zoneId.startsWith('mousa-upnp:'))
      .map(z => ({ zoneId: z.zoneId, displayName: z.displayName, selected: !!z.selected }))
    if (!selectedZoneId.value || !zones.value.some(z => z.zoneId === selectedZoneId.value)) {
      selectedZoneId.value = ''
    }
  } catch {
    error.value = '无法读取 Roon 播放区域列表；请先确保 Roon Core 已连接。'
  } finally {
    loadingZones.value = false
  }
}

async function pauseOwned(): Promise<void> {
  const target = owned
  if (!target) {
    if (outputRequested) throw new Error('无法确认原播放目标。')
    return
  }
  const state = await api.getPlaybackState()
  const entry = state.queue.items[state.queue.index]
  if (state.selectedZoneId !== target.zoneId || entry?.entryId !== target.entryId ||
      entry.trackId !== target.trackId || (state.currentTrack && state.currentTrack.id !== target.trackId)) {
    throw new Error('播放已被接管，请检查卡座和原输出区域。')
  }
  if (state.state !== 'idle' && state.state !== 'paused') {
    const result = await api.pause(target)
    if (result.state !== 'paused' || result.selectedZoneId !== target.zoneId) throw new Error('暂停结果待确认。')
  }
  owned = undefined
  outputRequested = false
}

function interrupted(message: string): void {
  clearTimers()
  phase.value = 'unconfirmed'
  statusMessage.value = ''
  error.value = message
}

async function advance(token: number): Promise<void> {
  if (token !== runToken) return
  const next = currentTrackIndex.value + 1
  if (next === activeTracks.value.length) {
    const side = selectedSideName.value
    phase.value = 'side-complete'
    if (!completedSides.value.includes(side)) completedSides.value = [...completedSides.value, side]
    statusMessage.value = side === 'A' && hasSideB.value ? 'A 面已结束。请停止卡座，翻面后再开始 B 面。' : '本面播放已结束，请停止卡座。'
    return
  }
  if (!gapSeconds.value) { await startTrackAt(next, token); return }
  phase.value = 'gap'
  countdownSec.value = gapSeconds.value
  const resumeAt = performance.now() + gapSeconds.value * 1000
  tickTimer = setInterval(() => {
    if (token !== runToken) return
    countdownSec.value = Math.max(0, Math.ceil((resumeAt - performance.now()) / 1000))
    if (!countdownSec.value) { clearTimers(); void startTrackAt(next, token) }
  }, 200)
}

async function startTrackAt(index: number, token: number): Promise<void> {
  if (token !== runToken || !props.draft) return
  const track = activeTracks.value[index]
  if (!track) return
  const draftId = props.draft.id, zoneId = selectedZoneId.value
  currentTrackIndex.value = index
  trackElapsedSec.value = 0
  phase.value = 'starting'
  statusMessage.value = '正在连接所选区域…'
  clearTimers()
  const launch = async (): Promise<RecordingPlaybackTarget> => {
    const previous = await api.getPlaybackState()
    if (token !== runToken) throw new Error('本次启动已取消。')
    if (!['idle', 'paused'].includes(previous.state) || (previous.repeatMode && previous.repeatMode !== 'none')) {
      throw new Error('请先暂停播放器并关闭循环，再开始直出录带。')
    }
    const runtime = await api.getMasterDraftTrackRuntime(draftId, track.id)
    if (token !== runToken || !runtime.reference) throw new Error('无法读取该曲目的 Roon 来源。')
    const trackId = roonTrackIdFromReference(runtime.reference)
    await api.selectZone(zoneId)
    if (token !== runToken) throw new Error('本次启动已取消。')
    outputRequested = true
    await api.playRoonTrack(runtime.reference, zoneId)
    const state = await api.getPlaybackState()
    const entry = state.queue.items[state.queue.index]
    if (state.selectedZoneId !== zoneId || entry?.trackId !== trackId || !entry.entryId || state.currentTrack?.id !== trackId)
      throw new Error('无法确认当前播放曲目，请检查卡座和所选区域。')
    return { zoneId, trackId, entryId: entry.entryId }
  }
  try {
    launching = launch()
    owned = await launching
    if (token !== runToken) return
    phase.value = 'playing'
    const durationMs = track.metadata.durationMs
    cueLog.value = [...cueLog.value, { side: selectedSideName.value, index: index + 1, title: track.metadata.title,
      startSec: (performance.now() - sideStart) / 1000, durationSec: durationMs === undefined ? undefined : durationMs / 1000 }]
    const target = owned
    const observe = async (): Promise<void> => {
      try {
        const state = await api.getPlaybackState()
        if (token !== runToken || phase.value !== 'playing') return
        const entry = state.queue.items[state.queue.index]
        if (state.selectedZoneId !== zoneId || entry?.entryId !== target.entryId || entry.trackId !== target.trackId ||
            (state.currentTrack && state.currentTrack.id !== target.trackId)) throw new Error('曲目或输出区域已变化，请检查卡座。')
        if (state.repeatMode && state.repeatMode !== 'none') {
          await pauseOwned()
          throw new Error('播放循环已开启，录带已中断。请检查卡座后重新开始。')
        }
        sideElapsedSec.value = (performance.now() - sideStart) / 1000
        if (state.state === 'idle') {
          outputRequested = false
          owned = undefined
          // Roon 的停止快照没有区分自然曲终和外部停止，接近曲长也可能缺少末尾音频。
          phase.value = 'confirm-end'
          statusMessage.value = '播放区域已停止。确认末尾录完整后继续，或停止本次录带。'
          return
        }
        if (state.state !== 'playing' || state.source !== 'roon') throw new Error('播放已中断，请检查卡座，再决定是否重新录制。')
        trackElapsedSec.value = state.positionMs / 1000
        tickTimer = setTimeout(() => void observe(), 500)
      } catch (cause) {
        if (token === runToken) interrupted(cause instanceof Error ? cause.message : '暂时无法读取输出状态。')
      }
    }
    void observe()
  } catch (cause) {
    if (token === runToken) {
      const message = cause instanceof Error ? cause.message : '无法确认播放状态。'
      if (outputRequested) interrupted(message)
      else { phase.value = 'stopped'; error.value = message; statusMessage.value = '本次尚未开始播放。' }
    }
  } finally { launching = undefined }
}

function startRecordingSide(): void {
  if (active.value || loadingZones.value) return
  sideStart = performance.now()
  error.value = ''
  if (!props.draft || !activeTracks.value.length) {
    error.value = '当前面没有曲目，请先在工作台添加并分配曲目。'
    return
  }
  if (!selectedZoneId.value) {
    error.value = '请先选择目标输出区域（连接卡座的 DAC / Roon Zone）。'
    return
  }
  clearTimers()
  const token = ++runToken
  currentTrackIndex.value = -1
  trackElapsedSec.value = 0
  sideElapsedSec.value = 0
  cueLog.value = cueLog.value.filter(entry => entry.side !== (activeSide.value?.name ?? selectedSideName.value))

  if (preRollSeconds.value > 0) {
    phase.value = 'preroll'
    countdownSec.value = preRollSeconds.value
    statusMessage.value = `预卷倒计时 ${preRollSeconds.value} 秒：请立即按下卡座 REC + PLAY！`
    tickTimer = setInterval(() => {
      if (token !== runToken) { clearTimers(); return }
      countdownSec.value -= 1
      if (countdownSec.value <= 0) {
        clearTimers()
        void startTrackAt(0, token)
      }
    }, 1000)
  } else {
    void startTrackAt(0, token)
  }
}

async function finishTrack(): Promise<void> {
  if (!['playing', 'confirm-end'].includes(phase.value)) return
  const token = ++runToken
  clearTimers()
  phase.value = 'stopping'
  try { await pauseOwned(); await advance(token) }
  catch { interrupted('暂停尚未确认，请检查原输出区域和卡座。') }
}

async function stopRecording(): Promise<void> {
  if (phase.value === 'stopping' || (phase.value === 'unconfirmed' && !owned)) return
  ++runToken
  clearTimers()
  phase.value = 'stopping'
  try {
    if (launching) { try { owned = await launching } catch (cause) { if (outputRequested) throw cause } }
    await pauseOwned()
    phase.value = 'stopped'
    statusMessage.value = '本次播放已停止，请确认卡座也已停止。'
  } catch { interrupted('无法确认输出已停止，请手动检查所选区域和卡座。') }
}

function acknowledgeStopped(): void {
  if (phase.value !== 'unconfirmed') return
  owned = undefined
  outputRequested = false
  phase.value = 'stopped'
  error.value = ''
  statusMessage.value = '已记录本次手动停止。'
}

function switchToSideB(): void {
  selectedSideName.value = 'B'
  phase.value = 'idle'
  currentTrackIndex.value = -1
  trackElapsedSec.value = 0
  sideElapsedSec.value = 0
  statusMessage.value = '已切至 B 面。确认磁带已翻面并拉过片头后，点击「开始 B 面直出录带」。'
}

watch(() => props.sides, (list) => {
  if (list.length && !list.some(s => s.name === selectedSideName.value)) {
    selectedSideName.value = list[0]!.name
  }
}, { immediate: true })

onMounted(() => { void refreshZones() })
onBeforeUnmount(() => {
  emit('activity', false)
  ++runToken
  clearTimers()
  if (launching) void launching.then(target => { owned = target; return pauseOwned() }).catch(() => {})
  else if (owned) void pauseOwned().catch(() => {})
})
</script>

<template>
  <section class="deck-panel" data-testid="recording-direct-deck-panel" aria-labelledby="deck-panel-title">
    <header class="deck-header">
      <div>
        <h4 id="deck-panel-title">用 Roon 播放到卡座</h4>
      </div>
      <span class="deck-badge">手动录带</span>
    </header>

    <p class="deck-note">
      选择连接卡座的播放区域。开始时会替换当前播放队列，请先暂停音乐并关闭循环。A 面结束后手动翻面。
    </p>

    <ol class="deck-checklist" aria-label="直出录带三步指引">
      <li><strong>① 选输出区</strong><span>选连接卡座的 DAC / Roon Zone</span></li>
      <li><strong>② 确认面与留白</strong><span>默认预卷 5 秒，让你从容按卡座键</span></li>
      <li><strong>③ 倒计时按 REC</strong><span>点击下方开始后，在倒计时内按下卡座 REC+PLAY</span></li>
    </ol>

    <div v-if="!draft" class="deck-empty">
      请先在「我的制作」打开一份录音草稿，即可按 A/B 面播放到卡座。
    </div>

    <template v-else>
      <div class="deck-config">
        <label class="deck-field">
          <span>目标输出区域（连接卡座的 DAC / Roon Zone）</span>
          <div class="deck-row">
            <select v-model="selectedZoneId" :disabled="active">
              <option value="">请选择输出区域</option>
              <option v-for="z in zones" :key="z.zoneId" :value="z.zoneId">{{ z.displayName }}{{ z.selected ? '（当前已选）' : '' }}</option>
            </select>
            <button type="button" :disabled="loadingZones || active" @click="refreshZones">{{ loadingZones ? '刷新中…' : '刷新区域' }}</button>
          </div>
        </label>

        <div class="deck-inline-fields">
          <label class="deck-field">
            <span>录制面</span>
            <select v-model="selectedSideName" :disabled="active">
              <option v-for="side in sides" :key="side.name" :value="side.name">
                {{ side.name === 'Program' ? '连续节目 (Program)' : `SIDE ${side.name}` }}（{{ side.tracks.length }} 首）{{ completedSides.includes(side.name) ? ' ✓ 已录' : '' }}
              </option>
            </select>
          </label>
          <label class="deck-field">
            <span>预卷倒计时（秒）</span>
            <select v-model.number="preRollSeconds" :disabled="active">
              <option :value="0">0 秒（立即开始）</option>
              <option :value="3">3 秒</option>
              <option :value="5">5 秒（推荐）</option>
              <option :value="8">8 秒</option>
              <option :value="10">10 秒</option>
            </select>
          </label>
          <label class="deck-field">
            <span>曲间静音间隔（秒）</span>
            <select v-model.number="gapSeconds" :disabled="active">
              <option :value="0">0 秒（无缝连播）</option>
              <option :value="2">2 秒</option>
              <option :value="3">3 秒（标准）</option>
              <option :value="5">5 秒</option>
            </select>
          </label>
        </div>
      </div>

      <div class="deck-transport">
        <div class="deck-status">
          <strong v-if="phase === 'preroll'" class="deck-countdown">预卷倒计时 {{ countdownSec }} 秒 · 请立即按下卡座 REC + PLAY！</strong>
          <strong v-else-if="phase === 'playing' && currentTrack">
            正在录制 {{ activeSide?.name === 'Program' ? 'Program' : `SIDE ${activeSide?.name}` }} · 第 {{ currentTrackIndex + 1 }}/{{ activeTracks.length }} 首：{{ currentTrack.metadata.title }}
          </strong>
          <strong v-else-if="phase === 'gap'">曲间静音间隔中… 还剩 {{ countdownSec }} 秒</strong>
          <strong v-else-if="phase === 'side-complete'" class="deck-done">{{ statusMessage }}</strong>
          <span v-else>{{ statusMessage || `已就绪：共 ${activeTracks.length} 首，预计总时长 ${fmtSec(totalSideDurationSec)}` }}</span>

          <div class="deck-progress-line">
            <span>本次用时：{{ fmtSec(sideElapsedSec) }} / {{ fmtSec(totalSideDurationSec) }}</span>
            <span v-if="currentTrack">当前曲目：{{ fmtSec(trackElapsedSec) }} / {{ fmtSec(currentTrack.metadata.durationMs === undefined ? undefined : currentTrack.metadata.durationMs / 1000) }}</span>
          </div>
        </div>

        <div class="deck-actions">
          <button
            v-if="phase === 'idle' || phase === 'stopped' || phase === 'side-complete'"
            type="button"
            class="deck-primary"
            :disabled="!activeTracks.length || !selectedZoneId || loadingZones"
            @click="startRecordingSide"
          >
            开始 {{ activeSide?.name === 'Program' ? '连续节目' : `SIDE ${activeSide?.name}` }} 直出录带
          </button>
          <button
            v-if="phase === 'playing' || phase === 'confirm-end'"
            type="button"
            @click="finishTrack"
          >
            {{ phase === 'confirm-end' ? '已完整录下，继续' : '提前结束本曲' }}
          </button>
          <button
            v-if="active && phase !== 'unconfirmed'"
            type="button"
            class="deck-stop" :disabled="phase === 'stopping'"
            @click="stopRecording"
          >
            立即停止录带
          </button>
          <button v-if="phase === 'unconfirmed'" type="button" @click="acknowledgeStopped">我已手动停止输出和卡座</button>
          <button
            v-if="phase === 'side-complete' && activeSide?.name === 'A' && hasSideB"
            type="button"
            class="deck-primary"
            @click="switchToSideB"
          >
            我已翻面，准备录制 SIDE B →
          </button>
        </div>
      </div>

      <p v-if="error" class="deck-error" role="alert">{{ error }}</p>

      <details v-if="cueLog.length" class="deck-cuelog" open>
        <summary>本次直出录带时间码记录（可用于手写 J-Card 卡片，共 {{ cueLog.length }} 首）</summary>
        <ol>
          <li v-for="item in cueLog" :key="`${item.side}-${item.index}`">
            <code>{{ item.side }} · {{ fmtSec(item.startSec) }}</code> — {{ item.title }}（约 {{ fmtSec(item.durationSec) }}）
          </li>
        </ol>
      </details>
    </template>
  </section>
</template>

<style scoped>
.deck-panel{box-sizing:border-box;padding:18px;border:1px solid var(--mb-glass-border);border-radius:12px;background:var(--mb-glass-clear);color:var(--mb-text-primary);margin:14px 0}
.deck-header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.deck-kicker{margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.08em;color:var(--mb-accent)}
.deck-header h4{margin:0;font-size:17px}
.deck-badge{padding:4px 10px;border-radius:999px;font-size:11px;font-weight:650;background:var(--mb-accent-soft, rgba(39,116,73,.16));color:var(--mb-accent);border:1px solid var(--mb-glass-border)}
.deck-note{margin:10px 0 12px;padding-left:12px;border-left:3px solid var(--mb-accent);font-size:12px;color:var(--mb-text-secondary);line-height:1.6}
.deck-checklist{list-style:none;margin:0 0 16px;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.deck-checklist li{padding:10px 12px;border:1px solid var(--mb-glass-border);border-radius:10px;background:var(--mb-bg-base);display:grid;gap:3px}
.deck-checklist strong{font-size:12.5px;color:var(--mb-accent)}
.deck-checklist span{font-size:11.5px;color:var(--mb-text-secondary);line-height:1.45}
@media(max-width:780px){.deck-checklist{grid-template-columns:1fr}}
.deck-empty{padding:16px;border-radius:10px;background:var(--mb-bg-base);font-size:13px;color:var(--mb-text-secondary)}
.deck-config{display:grid;gap:12px;margin-bottom:16px}
.deck-inline-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.deck-field{display:grid;gap:6px;font-size:12px}
.deck-row{display:flex;gap:8px}
.deck-row select{flex:1;min-width:0}
.deck-field select,.deck-row button,.deck-actions button{min-height:38px;padding:6px 12px;border-radius:8px;border:1px solid var(--mb-glass-border);background:var(--mb-bg-base);color:var(--mb-text-primary);font:inherit;font-size:13px;cursor:pointer}
.deck-actions button:disabled,.deck-field select:disabled{opacity:.5;cursor:not-allowed}
.deck-transport{padding:14px;border:1px solid var(--mb-glass-border);border-radius:10px;background:var(--mb-bg-base);display:grid;gap:12px}
.deck-status{display:grid;gap:6px;font-size:13px}
.deck-countdown{color:#e07b00;font-size:15px}
.deck-done{color:var(--mb-accent)}
.deck-progress-line{display:flex;gap:18px;flex-wrap:wrap;font-size:12px;color:var(--mb-text-secondary);font-variant-numeric:tabular-nums}
.deck-actions{display:flex;gap:10px;flex-wrap:wrap}
.deck-primary{background:var(--mb-accent) !important;border-color:var(--mb-accent) !important;color:var(--mb-on-accent, #fff) !important;font-weight:650}
.deck-stop{background:#c63737 !important;border-color:#c63737 !important;color:#fff !important;font-weight:650}
.deck-error{margin:10px 0 0;color:#d93838;font-size:12px}
.deck-cuelog{margin-top:14px;font-size:12px}
.deck-cuelog summary{cursor:pointer;font-weight:600;padding:6px 0}
.deck-cuelog ol{margin:6px 0 0;padding-left:20px;line-height:1.7}
@media(max-width:780px){.deck-inline-fields{grid-template-columns:1fr}}
</style>
