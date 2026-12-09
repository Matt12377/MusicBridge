<script setup lang="ts">
import { computed } from 'vue'
import {
  getLanguageLabel,
  getPrimaryGenreLabel,
  type SmartPlaylistDraftResult,
  type SmartPlaylistDraftTrack,
} from '@music-bridge/contracts'

const props = defineProps<{
  draft: SmartPlaylistDraftResult | null
  loading: boolean
  saving: boolean
  error: string
  savedNotice: string
  playlistTitle: string
  selectedIds: ReadonlySet<string>
}>()

const emit = defineEmits<{
  'update:playlistTitle': [value: string]
  'toggle-track': [trackId: string]
  'toggle-all': [checked: boolean]
  shuffle: []
  'play-selected': [tracks: readonly SmartPlaylistDraftTrack[]]
  'save-playlist': []
  'try-example': [query: string]
  'reveal-track': [track: SmartPlaylistDraftTrack]
}>()

const examples = [
  '刘德华的金曲',
  '98年国语金曲',
  '王菲 90年代 粤语 DSD',
  '深夜微醺慵懒女声爵士',
] as const

const selectedTracks = computed(() =>
  (props.draft?.tracks ?? []).filter(t => props.selectedIds.has(t.trackId)),
)

const allSelected = computed(() =>
  Boolean(props.draft?.tracks.length && selectedTracks.value.length === props.draft.tracks.length),
)

const intentChips = computed(() => {
  const i = props.draft?.intent
  if (!i) return []
  const out: string[] = []
  if (i.canonicalArtist || i.artist) out.push(`艺人：${i.canonicalArtist || i.artist}`)
  if (i.yearFrom !== undefined) {
    out.push(i.yearTo && i.yearTo !== i.yearFrom ? `年代：${i.yearFrom}–${i.yearTo}` : `年份：${i.yearFrom}`)
  }
  if (i.language) out.push(`语种：${getLanguageLabel(i.language)}`)
  if (i.primaryGenre) out.push(`风格：${getPrimaryGenreLabel(i.primaryGenre)}`)
  if (i.audioFormatFilter) out.push(`音质：${i.audioFormatFilter.toUpperCase()}`)
  if (props.draft?.usedNeteasePopularity) out.push('网易云热度对齐')
  if (props.draft?.usedCompilationCooccurrence) out.push('精选集共现优选')
  if (props.draft?.usedClapTextTower) out.push('CLAP 声学氛围检索')
  return out
})

function formatBadge(t: SmartPlaylistDraftTrack): string {
  const f = (t.audioFormat || '').toUpperCase()
  if (f === 'DSF' || f === 'DFF' || f.startsWith('DSD')) return 'DSD'
  if ((t.bitDepth ?? 16) >= 24 || (t.sampleRate ?? 44100) > 48000) return 'Hi-Res'
  return f || 'FLAC'
}
</script>

<template>
  <section v-if="loading || draft || error" class="smart-playlist-card" aria-label="自然语言智能歌单草案">
    <div class="sp-head">
      <div>
        <p class="section-kicker">Mousa 7.1 · 智能搜歌单（同曲自动优选 DSD / Hi-Res 去重）</p>
        <div v-if="draft" class="sp-title-row">
          <input
            :value="playlistTitle"
            type="text"
            class="sp-title-input"
            maxlength="120"
            aria-label="歌单名称"
            @input="emit('update:playlistTitle', ($event.target as HTMLInputElement).value)"
          />
          <span class="sp-count tabular-nums">
            已选 {{ selectedTracks.length }} / {{ draft.tracks.length }} 首（候选库 {{ draft.totalCandidates }} 首）
          </span>
        </div>
        <h3 v-else class="sp-loading-title">正在为你从本地曲库与声学索引挑选专属歌单…</h3>
      </div>

      <div v-if="draft && draft.tracks.length > 0" class="sp-actions">
        <button type="button" class="secondary-button" :disabled="loading" @click="emit('shuffle')">
          换一批
        </button>
        <button
          type="button"
          class="secondary-button"
          :disabled="selectedTracks.length === 0"
          @click="emit('play-selected', selectedTracks)"
        >
          一键播放
        </button>
        <button
          type="button"
          class="primary-button"
          :disabled="saving || selectedTracks.length === 0"
          @click="emit('save-playlist')"
        >
          {{ saving ? '保存中…' : '保存为自建歌单' }}
        </button>
      </div>
    </div>

    <div v-if="intentChips.length > 0" class="sp-chips">
      <span v-for="chip in intentChips" :key="chip" class="sp-chip">{{ chip }}</span>
    </div>

    <p v-if="savedNotice" class="sp-saved-notice" role="status">{{ savedNotice }}</p>
    <p v-if="error" class="persistent-error" role="alert">{{ error }}</p>

    <div v-if="draft && draft.tracks.length > 0" class="sp-table">
      <div class="sp-table-head">
        <label class="sp-check-all">
          <input type="checkbox" :checked="allSelected" @change="emit('toggle-all', ($event.target as HTMLInputElement).checked)" />
          <span>全选 / 反选</span>
        </label>
        <span class="muted-copy">已按同曲最优音质自动去重</span>
      </div>
      <div v-for="(tr, idx) in draft.tracks" :key="tr.trackId" class="sp-row">
        <label class="sp-row-check">
          <input type="checkbox" :checked="selectedIds.has(tr.trackId)" @change="emit('toggle-track', tr.trackId)" />
          <span class="sp-idx tabular-nums">{{ idx + 1 }}</span>
        </label>
        <div class="sp-row-info">
          <strong>{{ tr.title }}</strong>
          <small>{{ tr.artist }} · {{ tr.album }}<template v-if="tr.year"> · {{ tr.year }}</template></small>
        </div>
        <div class="sp-row-reasons">
          <span class="sp-badge is-fmt">{{ formatBadge(tr) }}</span>
          <span v-for="r in tr.matchReasons.slice(0, 2)" :key="r" class="sp-badge">{{ r }}</span>
          <button type="button" class="text-button sp-tiny-btn" @click="emit('reveal-track', tr)">定位</button>
        </div>
      </div>
    </div>
    <p v-else-if="draft && !loading" class="muted-copy">
      当前本地曲库中未找到同时满足全部筛选条件的曲目，可尝试放宽年份或格式要求。
    </p>
  </section>

  <!-- 轻提示快捷示例（当未触发草案时给用户 1 行可点示例） -->
  <div v-else class="sp-hint-strip">
    <span class="sp-hint-label">试试一句话生成歌单：</span>
    <button v-for="ex in examples" :key="ex" type="button" class="sp-example-chip" @click="emit('try-example', ex)">
      “{{ ex }}”
    </button>
  </div>
</template>

<style scoped>
.smart-playlist-card { margin-bottom: 18px; padding: 16px; border-radius: 16px; border: 1px solid rgba(250, 45, 72, 0.25); background: linear-gradient(135deg, rgba(250, 45, 72, 0.06) 0%, var(--mb-surface-subtle, rgba(128,128,128,.06)) 100%); display: grid; gap: 12px; }
.sp-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; flex-wrap: wrap; }
.sp-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 4px; }
.sp-title-input { font-size: 16px; font-weight: 700; min-width: 240px; padding: 4px 10px; border-radius: 8px; }
.sp-loading-title { margin: 4px 0 0; font-size: 15px; }
.sp-count { font-size: 12px; color: var(--mb-text-secondary); }
.sp-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sp-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.sp-chip { font-size: 11.5px; padding: 3px 9px; border-radius: 999px; background: var(--mb-surface-subtle, rgba(128,128,128,.12)); color: var(--mb-text-secondary); }
.sp-saved-notice { margin: 0; padding: 8px 12px; border-radius: 10px; background: rgba(34, 197, 94, 0.14); color: #15803d; font-size: 13px; font-weight: 600; }
.sp-table { display: grid; gap: 4px; max-height: 360px; overflow-y: auto; padding-right: 4px; }
.sp-table-head { display: flex; justify-content: space-between; align-items: center; font-size: 12px; padding: 4px 8px; border-bottom: 1px solid var(--mb-divider); }
.sp-check-all { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
.sp-row { display: flex; align-items: center; gap: 10px; padding: 6px 8px; border-radius: 8px; }
.sp-row:hover { background: var(--mb-surface-hover, rgba(128,128,128,.08)); }
.sp-row-check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
.sp-idx { font-size: 12px; color: var(--mb-text-secondary); min-width: 20px; text-align: right; }
.sp-row-info { flex: 1; min-width: 0; display: grid; gap: 1px; }
.sp-row-info strong { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sp-row-info small { font-size: 11.5px; color: var(--mb-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sp-row-reasons { display: flex; align-items: center; gap: 5px; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; }
.sp-badge { font-size: 10.5px; padding: 2px 6px; border-radius: 6px; background: rgba(128,128,128,.14); }
.sp-badge.is-fmt { background: rgba(250, 45, 72, 0.14); color: var(--mb-accent, #fa2d48); font-weight: 600; }
.sp-tiny-btn { font-size: 11px; padding: 2px 6px; }
.sp-hint-strip { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 14px; padding: 8px 12px; border-radius: 12px; background: var(--mb-surface-subtle, rgba(128,128,128,.06)); }
.sp-hint-label { font-size: 12px; color: var(--mb-text-secondary); }
.sp-example-chip { font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--mb-divider); background: transparent; color: inherit; cursor: pointer; }
.sp-example-chip:hover { border-color: var(--mb-accent, #fa2d48); color: var(--mb-accent, #fa2d48); }
.tabular-nums { font-variant-numeric: tabular-nums; }
</style>
