<script setup lang="ts">
import { useCorrections } from '../../../manual-corrections.js'
const corrections = useCorrections()
import { desktopArtworkKey } from '../../../../../../../../packages/bridge-core/src/shared/desktop-artwork-trace.js'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { logLibraryOperation } from '../../../../../../../../packages/bridge-core/src/shared/library-operation-log.js'
const isRoonAlbumReference = (v: unknown): v is string => typeof v === 'string' && /^musicbridge-v2-entity-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(v)
import type { FoldedAlbumEditionRef } from '../../../../../../../../packages/bridge-core/src/governance/work-folding.js'
import type { LocalAlbumArtworkState, LocalAlbumSummary, LocalAlbumTrackItem } from '../../../composables/application/local-library-browser/types.js'
import { localAlbumTrackPresentation } from '../../../composables/application/local-library-browser/presentation.js'
import LocalAlbumTrackList from './LocalAlbumTrackList.vue'
import LocalAlbumArtwork from './LocalAlbumArtwork.vue'
import { localAlbumDetailBadges, localAlbumIdentity, localAlbumIssueLabel } from './presentation.js'
import { extractArtworkPalette } from '../../../composables/artworkPalette.js'
import { useMousaOne } from '../../../composables/useMousaOne.js'

const props = withDefaults(defineProps<{
  album: LocalAlbumSummary
  workEditions?: readonly FoldedAlbumEditionRef[]
  tracks: readonly LocalAlbumTrackItem[]
  artwork?: LocalAlbumArtworkState
  total?: number
  hasMore?: boolean
  initialLoading?: boolean
  loadingMore?: boolean
  error?: string
  refreshError?: string
  loadMoreError?: string
  stale?: boolean
  playbackPending?: boolean
  readAvailable?: boolean
  sourceUnavailable?: boolean
  sourceStatus?: string
  backLabel?: string
}>(), {
  total: 0, hasMore: false, initialLoading: false, loadingMore: false, error: '', refreshError: '',
  loadMoreError: '', stale: false, playbackPending: false, readAvailable: true,
  sourceUnavailable: false, sourceStatus: '目录状态暂未读取', backLabel: '本地专辑',
})
const emit = defineEmits<{
  back: []
  'select-edition': [edition: FoldedAlbumEditionRef]
  play: [trackId: string]
  queue: [trackId: string]
  'play-next': [trackId: string]
  'open-track': [trackId: string]
  retry: []
  'load-more': []
  'retry-artwork': [album: LocalAlbumSummary]
}>()
const heading = ref<HTMLElement | null>(null), imageFailed = ref(false), imageRetry = ref(0)
const playbackLocked = computed(() => props.playbackPending || props.initialLoading || props.sourceUnavailable || !props.readAvailable)
const itemsById = computed(() => new Map(props.tracks.map(item => [item.facts.track.id, item])))
const tracks = computed(() => props.tracks.map(item => {
  const summary = localAlbumTrackPresentation(item, props.album)
  const sequence = [item.disc ? `碟 ${item.disc}` : '', item.trackNumber ? `曲序 ${item.trackNumber}` : '', summary.version || ''].filter(Boolean).join(' · ')
  return { ...summary, ...(sequence ? { version: sequence } : {}) }
}))
const readableTrackIds = computed<ReadonlySet<string>>(() => new Set(
  props.stale || props.sourceUnavailable || !props.readAvailable ? []
    : props.tracks.filter(item => item.facts.track.segment === null).map(item => item.facts.track.id)))
const playableTrackIds = computed<ReadonlySet<string>>(() => playbackLocked.value ? new Set<string>() : readableTrackIds.value)
const firstPlayableId = computed(() => props.tracks.find(item => playableTrackIds.value.has(item.facts.track.id))?.facts.track.id)
const hasCueSegments = computed(() => props.tracks.some(item => item.facts.track.segment !== null))
const artworkError = computed(() => imageFailed.value || props.artwork?.status === 'error')
const artworkCoverage = computed(() => props.album.artworkState ?? (props.album.artworkAvailable ? 'available' : 'missing'))
const artworkIdentity = computed(() => JSON.stringify([props.album.id, props.album.rootId, props.album.editionId, props.album.representativeTrackId, props.album.revision]))
const canRetryArtwork = computed(() => props.readAvailable && props.artwork?.status !== 'loading' && (imageFailed.value || props.artwork?.canRetry))
const hasMultipleEditions = computed(() => (props.workEditions?.length ?? 0) >= 2)
function editionPillLabel(edition: FoldedAlbumEditionRef): string {
  const base = edition.versionLabel?.trim() || (edition.isWholeDiscBackup ? '整轨母带备份' : edition.year ? `${edition.year} 版` : edition.title)
  const formats = edition.audioFormats.length ? edition.audioFormats.slice(0, 2).map(f => f.toUpperCase()).join('/') : ''
  const parts = [base]
  if (edition.isWholeDiscBackup && !/整轨/u.test(base)) parts.push('整轨备份')
  if (formats && !base.toUpperCase().includes(formats)) parts.push(formats)
  return parts.join(' · ')
}

const albumTintRgb = ref<string>('')
let tintSeq = 0
watch(() => [props.artwork?.dataUrl, props.artwork?.status] as const, ([url]) => {
  imageFailed.value = false
  const token = ++tintSeq
  if (!url) {
    albumTintRgb.value = ''
    return
  }
  void extractArtworkPalette(url).then(p => {
    if (token === tintSeq) albumTintRgb.value = p.accentRgb
  })
}, { immediate: true })
function requestPlayback(action: 'play' | 'queue' | 'play-next', trackId: string | undefined): void {
  if (!trackId || !playableTrackIds.value.has(trackId)) return
  if (action === 'play') emit('play', trackId)
  else if (action === 'queue') emit('queue', trackId)
  else emit('play-next', trackId)
}
function openTrack(trackId: string): void { if (itemsById.value.has(trackId)) emit('open-track', trackId) }
function retryArtwork(): void {
  if (!canRetryArtwork.value) return
  imageRetry.value++; imageFailed.value = false; emit('retry-artwork', props.album)
}
// 先只读当前曲目。关闭或换版立即撤下旧内容，不创建写入会话或等待整理页。
const lyricsDialog = ref<HTMLDialogElement | null>(null)
const preview = ref<{ id: string; title: string; state: 'loading' | 'ready' | 'missing' | 'error'; text: string } | null>(null)
let previewTurn = 0
function closePreview(): void {
  ++previewTurn
  if (lyricsDialog.value?.open) lyricsDialog.value.close()
  preview.value = null
}
watch(() => [props.album.id, props.album.rootId, props.album.revision, props.sourceUnavailable, props.stale] as const,
  (now, old) => { if (now.some((value,index) => value !== old[index])) closePreview() }, { flush: 'sync' })
onBeforeUnmount(closePreview)
async function previewLyrics(id: string): Promise<void> {
  const offset = props.tracks.findIndex(item => item.facts.track.id === id)
  const item = props.tracks[offset]
  if (!item || props.stale || props.sourceUnavailable || item.facts.track.segment !== null) return
  const request = { albumKey: props.album.id, rootId: props.album.rootId, offset, limit: 1,
    lyricsFor: { trackId: id, revision: props.album.revision, fileRevision: item.facts.asset.fileRevision } }
  const title = localAlbumTrackPresentation(item, props.album).title
  const turn = ++previewTurn
  preview.value = { id, title, state: 'loading', text: '' }
  await nextTick()
  if (turn !== previewTurn) return
  if (!lyricsDialog.value?.open) lyricsDialog.value?.showModal()
  const start = performance.now()
  logLibraryOperation('ui','lyrics.lookup','start')
  try {
    const result = await window.musicBridge.getLocalAlbumTracks(request)
    if (turn !== previewTurn) return
    const current = props.tracks[offset]?.facts
    if (current?.track.id !== id || current.asset.fileRevision !== request.lyricsFor.fileRevision
      || result.album.revision !== request.lyricsFor.revision || result.items[0]?.facts.track.id !== id) throw new Error('原曲目已变化')
    preview.value = { id, title, state: result.lyricsText ? 'ready' : 'missing', text: result.lyricsText ?? '' }
    logLibraryOperation('ui','lyrics.lookup',result.lyricsText ? 'complete' : 'miss',{elapsedMs:performance.now()-start,count:result.lyricsText ? 1 : 0})
  } catch {
    if (turn !== previewTurn) return
    preview.value = { id, title, state: 'error', text: '' }
    logLibraryOperation('ui','lyrics.lookup','error',{elapsedMs:performance.now()-start})
  }
}
const sendingToRecording = ref(false), recordingNotice = ref('')
const mousaOne = useMousaOne()
mousaOne.ensureLoaded()
const sendingToOne = ref(false), oneNotice = ref('')
async function sendAlbumToMousaOne(): Promise<void> {
  if (sendingToOne.value || !props.tracks.length) return
  const ids = props.tracks.filter(item => item.facts.track.segment === null).map(item => item.facts.track.id)
  if (!ids.length) {
    oneNotice.value = '该专辑暂无可直接发送原件的分轨本地曲目。'
    return
  }
  sendingToOne.value = true
  oneNotice.value = ''
  try {
    const res = await mousaOne.sendTracks(ids, props.album.title)
    oneNotice.value = res.message
  } finally {
    sendingToOne.value = false
  }
}
async function sendAlbumToRecordingDraft(): Promise<void> {
  if (sendingToRecording.value || !props.tracks.length) return
  sendingToRecording.value = true
  recordingNotice.value = ''
  try {
    const candidates = props.tracks.slice(0, 100)
    const references: string[] = []
    const seen = new Set<string>()
    for (const item of candidates) {
      const summary = localAlbumTrackPresentation(item, props.album)
      if (typeof window.musicBridge.matchLibraryTrack !== 'function') break
      try {
        const matched = await window.musicBridge.matchLibraryTrack({
          id: summary.id,
          title: summary.title,
          artists: [...summary.artists],
          album: summary.album,
          ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
        })
        const ref = (matched.state === 'CONFIRMED' || matched.state === 'MANUAL') ? matched.candidate?.reference : undefined
        if (ref && isRoonAlbumReference(ref) && !seen.has(ref)) {
          seen.add(ref)
          references.push(ref)
        }
      } catch {
        // 单曲匹配失败不中断其余曲目核对
      }
    }
    if (!references.length) {
      recordingNotice.value = `录音草稿目前需要 Roon 曲库引用；未能在当前 Roon 中匹配到「${props.album.title}」的曲目。请先确认 Roon 已连接并索引该目录，或在左侧「录音」工作台中直接从 Roon 选曲。`
      return
    }
    await window.musicBridge.appendMasterDraft({
      commandId: crypto.randomUUID(),
      title: `${props.album.title} · 磁带母带`,
      programType: 'compilation',
      references,
      userConfirmed: true,
    })
    recordingNotice.value = references.length === candidates.length
      ? `已将「${props.album.title}」匹配到的 ${references.length} 首 Roon 曲目发送到录音草稿，请前往左侧「录音」查看。`
      : `已将「${props.album.title}」中匹配到的 ${references.length}/${candidates.length} 首 Roon 曲目发送到录音草稿，请前往左侧「录音」查看。`
  } catch (err) {
    recordingNotice.value = err instanceof Error ? err.message : '发送到录音草稿失败，请稍后重试。'
  } finally {
    sendingToRecording.value = false
  }
}
defineExpose({ focusHeading: () => heading.value?.focus({ preventScroll: true }) })
</script>

<template>
  <section
    class="roon-album-detail-view local-album-detail"
    :data-has-tint="albumTintRgb ? 'true' : undefined"
    :style="albumTintRgb ? { '--album-tint-rgb': albumTintRgb } : undefined"
    aria-labelledby="local-album-detail-heading"
    @keydown.esc.stop.prevent="emit('back')"
  >
    <button type="button" class="back-link" @click="emit('back')"><i class="bi bi-arrow-left" aria-hidden="true"></i> {{ props.backLabel }}</button>
    <div class="roon-album-detail-hero">
      <div class="local-album-detail-cover">
        <LocalAlbumArtwork :key="imageRetry" class="roon-artwork roon-album-detail-art" :artwork="props.artwork" :identity-key="artworkIdentity" :trace-key="desktopArtworkKey(artworkIdentity)" :source-state="artworkCoverage" :alt="`${props.album.title} 封面`" eager @image-error="imageFailed = true" />
        <button v-if="artworkError" type="button" class="secondary-button local-detail-cover-retry" :disabled="!canRetryArtwork" @click="retryArtwork">重试封面</button>
      </div>
      <div class="roon-album-detail-copy">
        <div class="local-album-detail-heading">
          <h2 id="local-album-detail-heading" ref="heading" tabindex="-1">{{ props.album.title }}</h2>
          <p class="lede">{{ props.album.artists.join('、') || '未提供专辑艺术家' }}</p>
          <div v-if="localAlbumDetailBadges(props.album).length" class="local-album-detail-badges" aria-label="母带与分轨形态">
            <span v-for="badge in localAlbumDetailBadges(props.album)" :key="`${badge.tone}:${badge.label}`" class="local-album-detail-badge" :class="`is-${badge.tone}`">{{ badge.label }}</span>
          </div>
          <p class="roon-album-detail-meta">{{ localAlbumIdentity(props.album) }} · {{ props.total || props.album.trackCount }} 首</p>
          <p class="local-album-source-status" role="status">{{ props.sourceStatus }}<span v-if="props.stale"> · 正在显示上次成功读取的详情</span></p>
        </div>
        <div class="local-album-detail-controls">
          <div class="button-row local-album-detail-actions">
            <button type="button" class="primary-button" :disabled="!firstPlayableId || props.initialLoading" @click="requestPlayback('play', firstPlayableId)"><i class="bi bi-play-fill" aria-hidden="true"></i> {{ props.playbackPending ? '正在准备播放…' : '播放首曲' }}</button>
            <template v-if="corrections && tracks.length">
              <button type="button" class="secondary-button" @click="corrections.open('cover', tracks[0]?.id, album)">更换封面</button>
              <button type="button" class="secondary-button" @click="corrections.open('info', tracks.find(t=>t.id===album.representativeTrackId)?.id || tracks[0]?.id, album, tracks)">整理专辑信息</button>
              <button type="button" class="secondary-button" @click="corrections.reveal(tracks.find(t=>t.id===album.representativeTrackId)?.id || tracks[0]?.id)"><i class="bi bi-folder2-open" aria-hidden="true"></i> 在访达中打开</button>
            </template>
            <button type="button" class="secondary-button" :disabled="sendingToRecording || !props.tracks.length" @click="sendAlbumToRecordingDraft"><i class="bi bi-vinyl" aria-hidden="true"></i> {{ sendingToRecording ? '正在发送…' : '发送到录音草稿' }}</button>
            <template v-if="mousaOne.hasBoundDevices.value">
              <select
                v-if="mousaOne.devices.value.length > 1"
                v-model="mousaOne.selectedDeviceId.value"
                class="secondary-button"
                aria-label="选择目标 Mousa One 设备"
              >
                <option v-for="dev in mousaOne.devices.value" :key="dev.deviceId" :value="dev.deviceId">{{ dev.deviceName }}</option>
              </select>
              <button
                type="button"
                class="secondary-button"
                data-mousa-one-send-album
                :disabled="sendingToOne || mousaOne.busy.value || !props.tracks.length"
                @click="sendAlbumToMousaOne"
              ><i class="bi bi-send" aria-hidden="true"></i> {{ sendingToOne ? '正在发送…' : `发送到 ${mousaOne.activeDevice.value?.deviceName ?? 'Mousa One'}` }}</button>
            </template>
          </div>
          <p v-if="oneNotice" class="local-album-hint" role="status">{{ oneNotice }}</p>
          <p v-if="recordingNotice" class="local-album-hint" role="status">{{ recordingNotice }}</p>
          <p v-if="props.sourceUnavailable" class="local-album-hint">源目录离线或许可已撤销，恢复目录后可播放原文件。</p>
          <p v-else-if="!props.readAvailable" class="local-album-hint">专辑读取服务尚未接入，播放资格暂不可确认。</p>
          <p v-if="props.album.masterKind === 'whole-disc-split'" class="local-album-hint">此条目为原始整轨备份文件（共 {{ props.album.trackCount }} 轨），同目录已存在已分轨的独立多曲专辑；搜索专辑名或前往艺人主页即可优先看到已分轨版本。</p>
          <p v-if="hasCueSegments" class="local-album-hint">CUE 段落直送尚不支持，段落信息保留；可播放的完整音轨仍沿用原播放入口。</p>
        </div>
      </div>
    </div>

    <div v-if="hasMultipleEditions" class="local-album-editions-strip" role="region" aria-label="同作品发行版本切换">
      <div class="local-album-editions-header">
        <span class="local-album-editions-title">发行版本切换</span>
        <span class="local-album-editions-count">共 {{ props.workEditions!.length }} 版</span>
      </div>
      <div class="local-album-editions-pills">
        <button
          v-for="ed in props.workEditions"
          :key="`${ed.rootId}:${ed.id}`"
          type="button"
          class="local-album-edition-pill"
          :class="{ 'is-current': ed.id === props.album.id && ed.rootId === props.album.rootId, 'is-backup': ed.isWholeDiscBackup }"
          :aria-pressed="ed.id === props.album.id && ed.rootId === props.album.rootId"
          @click="emit('select-edition', ed)"
        >
          <span class="edition-pill-label">{{ editionPillLabel(ed) }}</span>
          <span class="edition-pill-tracks">{{ ed.trackCount }} 首</span>
        </button>
      </div>
    </div>

    <p v-if="props.error || props.refreshError" class="persistent-error" role="alert">{{ props.error || props.refreshError }} <button type="button" class="inline-action" :disabled="props.initialLoading" @click="emit('retry')">重试曲目读取</button></p>
    <LocalAlbumTrackList v-if="!props.error || props.tracks.length" :key="artworkIdentity" :tracks="tracks" @view-lyrics="previewLyrics" :readable-track-ids="readableTrackIds" :playable-track-ids="playableTrackIds" :busy="playbackLocked" :initial-loading="props.initialLoading" :loading-more="props.loadingMore" :has-more="props.hasMore" :total="props.total" :load-more-error="props.loadMoreError" @play="requestPlayback('play', $event.id)" @queue="requestPlayback('queue', $event.id)" @play-next="requestPlayback('play-next', $event.id)" @open-track="openTrack($event.id)" @load-more="emit('load-more')" />

    <dialog ref="lyricsDialog" class="local-song-lyrics" aria-labelledby="local-song-lyrics-heading" @cancel.prevent="closePreview" @keydown.esc.stop.prevent="closePreview">
      <template v-if="preview">
        <header><h3 id="local-song-lyrics-heading">{{ preview.title }}</h3><button type="button" autofocus class="secondary-button" @click="closePreview">关闭</button></header>
        <p v-if="preview.state === 'loading'" role="status">正在读取本地歌词…</p>
        <template v-else-if="preview.state === 'ready'">
          <p class="local-album-hint">同步歌词</p>
          <pre tabindex="0">{{ preview.text }}</pre>
        </template>
        <template v-else-if="preview.state === 'missing'">
          <p>暂未找到可显示的同步歌词。可在媒体处理中心查看补齐进度。</p>
        </template>
        <template v-else>
          <p role="alert">暂时无法读取这首歌的歌词，请重试或重新进入专辑。</p>
          <button type="button" class="secondary-button" @click="previewLyrics(preview.id)">重试</button>
        </template>
      </template>
    </dialog>
    <details class="local-album-tools">
      <summary>版本与来源</summary>
      <dl class="local-album-facts"><div><dt>收录身份</dt><dd>{{ props.album.kind === 'edition' ? '独立发行' : '源目录中的专辑' }} · <code>{{ props.album.id }}</code></dd></div><div><dt>版本</dt><dd>{{ props.album.versionLabel || '未注明版本' }}<span v-if="props.album.editionId"> · 发行 <code>{{ props.album.editionId }}</code></span></dd></div><div><dt>来源</dt><dd>{{ props.album.sourceLabel || '本地原文件' }}</dd></div><div v-if="localAlbumIssueLabel(props.album.statuses)"><dt>待整理</dt><dd>{{ localAlbumIssueLabel(props.album.statuses) }}</dd></div></dl>
    </details>

  </section>
</template>

<style scoped>
.local-album-detail { --local-album-cover-size: clamp(280px, 22cqw, 480px); width: 100%; max-width: none; min-width: 0; }
.local-album-detail .roon-album-detail-hero { grid-template-columns: var(--local-album-cover-size) minmax(0, 1fr); gap: 36px; align-items: stretch; margin: 20px 0 24px; padding: 0; border: 0; }
.local-album-detail-cover { position: relative; }
.local-album-detail-cover { position: relative; width: 100%; min-width: 0; align-self: start; }
.local-album-detail .roon-album-detail-art { width: 100%; border-radius: 12px; }
.local-detail-cover-retry { position: absolute; top: 8px; right: 8px; min-height: 44px; }
.local-album-detail .roon-album-detail-copy { display: flex; flex-direction: column; justify-content: space-between; min-width: 0; min-height: var(--local-album-cover-size); gap: 24px; padding-top: 38px; }
.local-album-detail .roon-album-detail-copy h2 { width: fit-content; max-width: 100%; margin: 0 0 6px; color: var(--mb-text-primary); font-size: clamp(28px, 2.2vw, 36px); line-height: 1.2; letter-spacing: -.025em; overflow-wrap: anywhere; outline: none; }
.local-album-detail .roon-album-detail-copy h2:focus:not(:focus-visible) { outline: none; }
.local-album-detail .roon-album-detail-copy .lede { max-width: none; margin: 0 0 8px; color: var(--mb-accent); font-size: clamp(22px, 1.7vw, 28px); line-height: 1.25; overflow-wrap: anywhere; }
.local-album-detail-badges { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 8px; }
.local-album-detail-badge { display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 600; line-height: 1.5; }
.local-album-detail-badge.is-master { background: rgba(245, 211, 128, 0.14); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.38); }
.local-album-detail-badge.is-dsd { background: rgba(192, 174, 255, 0.14); color: #d1c4ff; border: 1px solid rgba(192, 174, 255, 0.38); }
.local-album-detail-badge.is-hires { background: rgba(140, 206, 255, 0.14); color: #9fd8ff; border: 1px solid rgba(140, 206, 255, 0.36); }
.local-album-detail-badge.is-whole-disc-split { background: rgba(130, 222, 198, 0.14); color: #a7e4d4; border: 1px solid rgba(130, 222, 198, 0.38); }
.local-album-detail-badge.is-whole-disc-unsplit { background: rgba(255, 168, 112, 0.16); color: #ffb98a; border: 1px solid rgba(255, 168, 112, 0.45); }
.local-album-detail-badge.is-split { background: rgba(255, 255, 255, 0.08); color: var(--mb-text-secondary); border: 1px solid var(--mb-glass-border); }
.local-album-detail .roon-album-detail-meta { margin: 0; font-size: 12px; line-height: 1.6; }
.local-album-detail-actions { margin: 0; gap: 12px; }
.local-album-detail-actions button { min-height: 44px; border-radius: 999px; }
.local-album-detail-actions .primary-button { min-width: 148px; justify-content: center; }
.local-album-source-status, .local-album-hint { color: var(--mb-text-secondary); font-size: 12px; line-height: 1.6; }
.local-album-source-status { margin: 6px 0 0; }
.local-album-hint { margin: 10px 0 0; }
.local-album-editions-strip { margin: 0 0 22px; padding: 14px 16px; border-radius: 12px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-clear); }
.local-album-editions-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
.local-album-editions-title { font-size: 12px; font-weight: 600; color: var(--mb-text-primary); letter-spacing: 0.02em; }
.local-album-editions-count { font-size: 11px; color: var(--mb-text-secondary); }
.local-album-editions-pills { display: flex; flex-wrap: nowrap; gap: 8px; overflow-x: auto; padding-bottom: 2px; scrollbar-width: thin; }
.local-album-edition-pill { display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto; min-height: 34px; padding: 5px 12px; border-radius: 999px; border: 1px solid var(--mb-glass-border); background: rgba(255, 255, 255, 0.04); color: var(--mb-text-secondary); font-size: 12px; cursor: pointer; transition: background 140ms ease, color 140ms ease, border-color 140ms ease; }
.local-album-edition-pill:hover { color: var(--mb-text-primary); background: rgba(255, 255, 255, 0.09); }
.local-album-edition-pill.is-current { background: rgba(245, 211, 128, 0.16); color: #f5d380; border-color: rgba(245, 211, 128, 0.48); font-weight: 600; }
.local-album-edition-pill.is-backup:not(.is-current) { border-style: dashed; color: #a7e4d4; border-color: rgba(130, 222, 198, 0.36); }
.edition-pill-tracks { font-size: 11px; opacity: 0.72; }
.local-album-tools { margin: 24px 0 0; border-top: 1px solid var(--mb-divider); }
.local-album-tools summary { min-height: 44px; line-height: 44px; color: var(--mb-text-secondary); cursor: pointer; }
.local-album-facts { display: grid; gap: 10px; margin: 0 0 16px; font-size: 12px; }
.local-album-facts > div { display: grid; grid-template-columns: 72px minmax(0, 1fr); gap: 12px; }
.local-album-facts dt { color: var(--mb-text-secondary); }
.local-album-facts dd { margin: 0; overflow-wrap: anywhere; }
.local-album-facts code { font-size: 11px; }
.local-album-detail button:focus-visible, .local-album-detail summary:focus-visible, .local-album-detail .roon-album-detail-copy h2:focus-visible { outline: 2px solid var(--mb-accent); outline-offset: 3px; border-radius: 6px; }
@container (max-width: 760px) { .local-album-detail { --local-album-cover-size: 240px; } .local-album-detail .roon-album-detail-hero { gap: 24px; } .local-album-detail .roon-album-detail-copy { padding-top: 12px; } }
@container (max-width: 560px) { .local-album-detail { --local-album-cover-size: 180px; } .local-album-detail .roon-album-detail-hero { grid-template-columns: minmax(0, 1fr); gap: 18px; } .local-album-detail-cover { width: var(--local-album-cover-size); } .local-album-detail .roon-album-detail-copy { min-height: 0; gap: 20px; padding-top: 0; } }
.local-song-lyrics { color: inherit; background: var(--mb-bg-surface, Canvas); backdrop-filter: blur(40px); width: min(560px, 86vw); padding: 22px 26px; border: 1px solid color-mix(in srgb, currentColor 15%, transparent); border-radius: 18px; max-height: 80vh; box-shadow: 0 16px 62px #0003; }
.local-song-lyrics::backdrop { background: #0006; }
.local-song-lyrics header { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.local-song-lyrics h3 { margin: 0; overflow-wrap: anywhere; }
.local-song-lyrics pre { white-space: pre-wrap; font: inherit; font-variant-numeric: tabular-nums; line-height: 2; max-height: 54vh; overflow: auto; overflow-wrap: anywhere; user-select: text; margin-bottom: 0; }
</style>
