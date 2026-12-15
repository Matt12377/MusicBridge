<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import type { LibraryGovernanceFacetTrackItem, MusicAnalysisTrackInsight } from '@music-bridge/contracts'
import { useMusicAnalysis } from '../../composables/useMusicAnalysis.js'
import { karaokeLauncherKey } from '../../karaoke-context.js'

const emit = defineEmits<{
  'play-tracks': [tracks: readonly LibraryGovernanceFacetTrackItem[]]
}>()

const ma = useMusicAnalysis()
const karaokeLauncher = inject(karaokeLauncherKey, undefined)

const selectedTag = ref<string>('')
const selectedBpm = ref<string>('')
const searchQuery = ref('')
const starting = ref(false)
const savingPlaylist = ref(false)
const playlistNotice = ref('')
const playlistError = ref('')

const overview = computed(() => ma.overview.value)
const job = computed(() => overview.value?.job ?? null)
const running = computed(() => starting.value || job.value?.status === 'running')
const progressPct = computed(() => {
  if (!job.value || job.value.total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((job.value.processed / job.value.total) * 100)))
})
const tracks = computed(() => ma.queryResult.value?.items ?? [])
const totalMatches = computed(() => ma.queryResult.value?.total ?? 0)

watch(() => job.value?.status, (next, prev) => {
  if (prev === 'running' && (next === 'completed' || next === 'stopped')) {
    void runQuery()
  }
})

async function handleStartSemantic(): Promise<void> {
  if (running.value) return
  starting.value = true
  try {
    await ma.startSemanticTagging()
  } finally {
    starting.value = false
  }
}

async function runQuery(): Promise<void> {
  const bpmBucket = overview.value?.bpmBuckets.find((b) => b.id === selectedBpm.value)
  await ma.queryTracks({
    ...(selectedTag.value ? { tag: selectedTag.value } : {}),
    ...(bpmBucket ? { bpmMin: bpmBucket.minBpm, bpmMax: bpmBucket.maxBpm } : {}),
    ...(searchQuery.value.trim() ? { query: searchQuery.value.trim() } : {}),
    limit: 30,
    offset: 0,
  })
}

async function selectTag(tag: string): Promise<void> {
  selectedTag.value = selectedTag.value === tag ? '' : tag
  await runQuery()
}

async function selectBpm(id: string): Promise<void> {
  selectedBpm.value = selectedBpm.value === id ? '' : id
  await runQuery()
}

function resolvePlayableTrackId(item: MusicAnalysisTrackInsight): string | null {
  if (item.playable === false) return null
  if (typeof item.resolvedLocalTrackId === 'string' && item.resolvedLocalTrackId) return item.resolvedLocalTrackId
  if (item.resolvedLocalTrackId === null) return null
  return item.isCueSegment ? null : item.sourceEntityId
}

function toPlayableFacetTrack(item: MusicAnalysisTrackInsight): LibraryGovernanceFacetTrackItem | null {
  const trackId = resolvePlayableTrackId(item)
  if (!trackId) return null
  return {
    trackId,
    rootId: item.resolvedRootId ?? '',
    relativePath: item.resolvedRelativePath ?? '',
    title: item.title,
    artist: item.artist,
    album: item.album,
    subGenres: [],
  }
}

const playableTracks = computed(() => tracks.value.map(toPlayableFacetTrack).filter((t): t is LibraryGovernanceFacetTrackItem => t !== null))

function playSingleTrack(item: MusicAnalysisTrackInsight): void {
  const playable = toPlayableFacetTrack(item)
  if (!playable) return
  emit('play-tracks', [playable])
}

function playAllMatched(): void {
  if (!playableTracks.value.length) return
  emit('play-tracks', playableTracks.value)
}

async function saveMatchedAsPlaylist(): Promise<void> {
  if (savingPlaylist.value || !tracks.value.length) return
  const enginesApi = window.musicBridgeEngines
  if (!enginesApi?.saveSmartPlaylistToPersonal) {
    playlistError.value = '个人歌单服务尚未就绪'
    return
  }
  savingPlaylist.value = true
  playlistNotice.value = ''
  playlistError.value = ''
  try {
    const tagLabel = overview.value?.tagBuckets.find((b) => b.tag === selectedTag.value)?.label
    const bpmLabel = overview.value?.bpmBuckets.find((b) => b.id === selectedBpm.value)?.label
    const q = searchQuery.value.trim()
    const parts = [tagLabel, bpmLabel, q].filter(Boolean)
    const name = parts.length > 0 ? `声学精选 · ${parts.join(' · ')}` : '声学高动态精选'
    const ids = playableTracks.value.map((t) => t.trackId)
    if (!ids.length) {
      playlistError.value = '当前筛选结果暂无可唯一匹配的现役本地曲目'
      return
    }
    const res = await enginesApi.saveSmartPlaylistToPersonal({
      name,
      description: `由 Mousa 声学语义筛选生成（共 ${ids.length} 首无损曲目）`,
      trackIds: ids,
    })
    playlistNotice.value = res.playlistId.startsWith('smart-')
      ? `已在 Mac 暂存歌单「${res.name}」（${res.savedCount} 首）`
      : `已保存到个人歌单「${res.name}」（${res.savedCount} 首）`
  } catch (err) {
    playlistError.value = err instanceof Error ? err.message : '保存歌单失败，请稍后重试'
  } finally {
    savingPlaylist.value = false
  }
}

function sendTrackToKaraoke(item: MusicAnalysisTrackInsight): void {
  const trackId = resolvePlayableTrackId(item)
  if (!trackId) return
  karaokeLauncher?.openTrackForKaraoke({
    sourceTrackId: trackId,
    title: item.title,
    artist: item.artist,
    album: item.album,
  })
}

onMounted(async () => {
  await ma.refreshOverview()
  if ((ma.overview.value?.semanticTaggedTracks ?? 0) > 0) {
    await runQuery()
  }
})
</script>

<template>
  <section v-if="ma.available.value" class="ma-panel" data-component="MusicAnalysisPanel">
    <div class="ma-header">
      <div>
        <h3>声学语义标签（CLAP 盘活）</h3>
        <p>利用已有 CLAP 向量零重算打出场景、乐器与氛围标签；歌曲送入 K 歌台时会自动提取 BPM 与调性并同步回写。</p>
      </div>
      <div class="ma-actions">
        <button type="button" class="primary-button" :disabled="running" @click="handleStartSemantic()">
          <i class="bi bi-stars" aria-hidden="true"></i> {{ running && job?.kind === 'semantic' ? `CLAP 打标中 (${progressPct}%)…` : '一键盘活 CLAP 语义打标' }}
        </button>
        <button v-if="job?.status === 'running'" type="button" class="secondary-button" @click="ma.stopJob()">停止</button>
      </div>
    </div>

    <div class="ma-stats">
      <div class="ma-stat">
        <span>已建库 CLAP 向量</span>
        <strong>{{ (overview?.indexedAcousticTracks ?? 0).toLocaleString() }} 首</strong>
      </div>
      <div class="ma-stat">
        <span>声学语义已打标</span>
        <strong>{{ (overview?.semanticTaggedTracks ?? 0).toLocaleString() }} 首</strong>
      </div>
      <div class="ma-stat">
        <span>K 歌已解析 BPM / 调性</span>
        <strong>{{ (overview?.theoryAnalyzedTracks ?? 0).toLocaleString() }} 首</strong>
      </div>
    </div>

    <div v-if="job && job.status !== 'idle'" class="ma-job-strip" :class="`is-${job.status}`">
      <div class="ma-job-row">
        <span>{{ job.stageText }}</span>
        <span v-if="job.total > 0" class="ma-job-pct">
          {{ job.processed.toLocaleString() }} / {{ job.total.toLocaleString() }} ({{ progressPct }}%)
        </span>
      </div>
      <div v-if="job.status === 'running'" class="ma-progress-track">
        <div class="ma-progress-fill" :style="{ width: `${Math.max(4, progressPct)}%` }"></div>
      </div>
    </div>
    <div v-if="ma.error.value" class="ma-error">{{ ma.error.value }}</div>

    <!-- Interactive Tag Cloud & BPM Filter -->
    <div v-if="(overview?.tagBuckets.length ?? 0) > 0" class="ma-filters">
      <div class="ma-tag-row">
        <button
          v-for="b in overview!.tagBuckets"
          :key="b.tag"
          type="button"
          class="ma-tag-chip"
          :class="{ 'is-active': selectedTag === b.tag }"
          @click="selectTag(b.tag)"
        >
          {{ b.label }} <small>{{ b.count.toLocaleString() }}</small>
        </button>
      </div>

      <div class="ma-search-row">
        <div v-if="(overview?.theoryAnalyzedTracks ?? 0) > 0" class="ma-bpm-pills">
          <button
            v-for="b in overview!.bpmBuckets"
            :key="b.id"
            type="button"
            class="ma-bpm-chip"
            :class="{ 'is-active': selectedBpm === b.id }"
            :disabled="b.count === 0"
            @click="selectBpm(b.id)"
          >
            {{ b.label }} ({{ b.count }})
          </button>
        </div>
        <input
          v-model="searchQuery"
          type="search"
          class="ma-search-input"
          placeholder="在已打标曲目中按歌名/艺人筛选…"
          @keydown.enter="runQuery()"
        />
        <button type="button" class="secondary-button" :disabled="ma.querying.value" @click="runQuery()">筛选</button>
      </div>
    </div>

    <!-- Matched Insights Preview -->
    <div v-if="tracks.length > 0" class="ma-results">
      <div class="ma-results-head">
        <span>命中 {{ totalMatches.toLocaleString() }} 首（展示前 {{ tracks.length }} 首，按高动态录音优先排序）</span>
        <div class="ma-results-actions">
          <button type="button" class="secondary-button ma-ks-btn" :disabled="!playableTracks.length" @click="playAllMatched()">
            <i class="bi bi-play-fill" aria-hidden="true"></i> 播放列表
          </button>
          <button type="button" class="secondary-button ma-ks-btn" :disabled="savingPlaylist || !playableTracks.length" @click="saveMatchedAsPlaylist()">
            <i class="bi bi-music-note-list" aria-hidden="true"></i> {{ savingPlaylist ? '保存中…' : '存为个人歌单' }}
          </button>
        </div>
      </div>
      <div v-if="playlistNotice" class="ma-notice">{{ playlistNotice }}</div>
      <div v-if="playlistError" class="ma-error">{{ playlistError }}</div>
      <div class="ma-track-list">
        <div v-for="item in tracks" :key="item.sourceEntityId" class="ma-track-row">
          <div class="ma-track-info">
            <strong>{{ item.title }}</strong>
            <span>{{ item.artist }}<template v-if="item.album"> · {{ item.album }}</template></span>
          </div>
          <div class="ma-track-badges">
            <span v-if="item.keyName" class="ma-mini">{{ item.keyName }}</span>
            <span v-if="item.bpm" class="ma-mini">{{ Math.round(item.bpm) }} BPM</span>
            <span v-if="item.dynamicRangeDb" class="ma-mini is-dr">DR {{ item.dynamicRangeDb.toFixed(1) }}</span>
            <span v-if="!resolvePlayableTrackId(item)" class="ma-mini">未匹配现役曲目</span>
          </div>
          <div class="ma-row-btns">
            <button
              type="button"
              class="secondary-button ma-ks-btn"
              :disabled="!resolvePlayableTrackId(item)"
              :title="resolvePlayableTrackId(item) ? '立即播放' : '该分析条目为整轨 CUE 分段或尚未在现役曲库唯一匹配'"
              @click="playSingleTrack(item)"
            >
              <i class="bi bi-play-fill" aria-hidden="true"></i> 播放
            </button>
            <button
              v-if="karaokeLauncher"
              type="button"
              class="secondary-button ma-ks-btn"
              :disabled="!resolvePlayableTrackId(item)"
              @click="sendTrackToKaraoke(item)"
            >
              <i class="bi bi-mic-fill" aria-hidden="true"></i> K 歌
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ma-panel { display: flex; flex-direction: column; gap: 12px; padding: 16px; border-radius: 14px; background: var(--mb-surface-elevated, rgba(255,255,255,0.035)); border: 1px solid var(--mb-divider); }
.ma-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
.ma-header h3 { margin: 0 0 4px; font-size: 15px; }
.ma-header p { margin: 0; font-size: 12px; color: var(--mb-text-secondary); max-width: 560px; line-height: 1.5; }
.ma-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.ma-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.ma-stat { padding: 10px 12px; border-radius: 10px; background: rgba(255,255,255,0.03); border: 1px solid var(--mb-divider); display: flex; flex-direction: column; gap: 3px; }
.ma-stat span { font-size: 11px; color: var(--mb-text-secondary); }
.ma-stat strong { font-size: 18px; font-variant-numeric: tabular-nums; }
.ma-job-strip { display: flex; flex-direction: column; gap: 6px; padding: 9px 12px; border-radius: 9px; font-size: 12px; background: rgba(59,130,246,0.12); color: #bfdbfe; }
.ma-job-row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.ma-progress-track { height: 6px; border-radius: 99px; background: rgba(255,255,255,0.12); overflow: hidden; }
.ma-progress-fill { height: 100%; background: var(--mb-accent, #fa243c); transition: width 0.25s ease; }
.ma-job-strip.is-completed { background: rgba(34,197,94,0.12); color: #bbf7d0; }
.ma-job-strip.is-failed { background: rgba(239,68,68,0.12); color: #fecaca; }
.ma-error { font-size: 12px; color: #fca5a5; }
.ma-filters { display: flex; flex-direction: column; gap: 10px; }
.ma-tag-row, .ma-bpm-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.ma-tag-chip, .ma-bpm-chip { border: 1px solid var(--mb-divider); background: rgba(255,255,255,0.03); color: var(--mb-text-secondary); padding: 4px 10px; border-radius: 99px; font-size: 12px; cursor: pointer; }
.ma-tag-chip small { opacity: 0.7; margin-left: 4px; }
.ma-tag-chip.is-active, .ma-bpm-chip.is-active { border-color: var(--mb-accent, #fa243c); background: rgba(250,36,60,0.16); color: var(--mb-text-primary); }
.ma-search-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ma-search-input { flex: 1 1 200px; height: 32px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--mb-divider); background: var(--mb-bg, #161618); color: var(--mb-text-primary); font-size: 12px; }
.ma-results { display: flex; flex-direction: column; gap: 6px; }
.ma-results-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; color: var(--mb-text-secondary); }
.ma-results-actions, .ma-row-btns { display: flex; align-items: center; gap: 6px; }
.ma-notice { font-size: 12px; color: #86efac; }
.ma-track-list { display: flex; flex-direction: column; gap: 4px; max-height: 280px; overflow-y: auto; }
.ma-track-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 9px; background: rgba(255,255,255,0.025); }
.ma-track-info { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.ma-track-info strong { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ma-track-info span { font-size: 11px; color: var(--mb-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ma-track-badges { display: flex; gap: 5px; }
.ma-mini { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: rgba(255,255,255,0.07); color: var(--mb-text-secondary); font-variant-numeric: tabular-nums; }
.ma-mini.is-dr { background: rgba(34,197,94,0.14); color: #86efac; }
.ma-ks-btn { height: 28px; padding: 0 10px; font-size: 11px; white-space: nowrap; }
</style>
