<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type {
  LibraryGovernanceDualAxisFacets,
  LibraryGovernanceFacetTrackItem,
  LibraryGovernanceFacetTrackPage,
} from '@music-bridge/contracts'

const emit = defineEmits<{
  'open-governance': []
  'reveal-in-finder': [payload: { rootId: string; relativePath: string }]
}>()

const facets = ref<LibraryGovernanceDualAxisFacets | null>(null)
const facetsLoading = ref(false)
const tracksPage = ref<LibraryGovernanceFacetTrackPage | null>(null)
const tracksLoading = ref(false)
const error = ref('')

const selectedLanguage = ref<string>('')
const selectedPrimaryGenre = ref<string>('')
const selectedSubGenre = ref<string>('')
const searchQuery = ref('')

const activePrimaryNode = computed(() =>
  facets.value?.genres.find(g => g.code === selectedPrimaryGenre.value) ?? null,
)

const hasActiveFilter = computed(() =>
  Boolean(selectedLanguage.value || selectedPrimaryGenre.value || selectedSubGenre.value || searchQuery.value.trim()),
)

async function loadFacets(): Promise<void> {
  const api = window.musicBridge?.libraryGovernance
  if (!api?.getGenreFacets) return
  facetsLoading.value = true
  error.value = ''
  try {
    facets.value = await api.getGenreFacets({
      ...(selectedLanguage.value ? { language: selectedLanguage.value } : {}),
      ...(selectedPrimaryGenre.value ? { primaryGenre: selectedPrimaryGenre.value } : {}),
    })
  } catch (err) {
    error.value = err instanceof Error ? err.message : '读取双轴流派统计失败'
  } finally {
    facetsLoading.value = false
  }
}

async function loadTracks(append = false): Promise<void> {
  const api = window.musicBridge?.libraryGovernance
  if (!api?.listTracksByFacet) return
  if (!hasActiveFilter.value) {
    tracksPage.value = null
    return
  }
  tracksLoading.value = true
  try {
    const offset = append && tracksPage.value ? tracksPage.value.items.length : 0
    const res = await api.listTracksByFacet({
      ...(selectedLanguage.value ? { language: selectedLanguage.value } : {}),
      ...(selectedPrimaryGenre.value ? { primaryGenre: selectedPrimaryGenre.value } : {}),
      ...(selectedSubGenre.value ? { subGenre: selectedSubGenre.value } : {}),
      ...(searchQuery.value.trim() ? { query: searchQuery.value.trim() } : {}),
      offset,
      limit: 50,
    })
    if (append && tracksPage.value) {
      tracksPage.value = {
        ...res,
        items: [...tracksPage.value.items, ...res.items],
      }
    } else {
      tracksPage.value = res
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '读取流派曲目失败'
  } finally {
    tracksLoading.value = false
  }
}

function selectLanguage(code: string): void {
  selectedLanguage.value = selectedLanguage.value === code ? '' : code
  void loadFacets()
  void loadTracks(false)
}

function selectPrimaryGenre(code: string): void {
  if (selectedPrimaryGenre.value === code) {
    selectedPrimaryGenre.value = ''
    selectedSubGenre.value = ''
  } else {
    selectedPrimaryGenre.value = code
    selectedSubGenre.value = ''
  }
  void loadFacets()
  void loadTracks(false)
}

function selectSubGenre(code: string): void {
  selectedSubGenre.value = selectedSubGenre.value === code ? '' : code
  void loadTracks(false)
}

function clearFilters(): void {
  selectedLanguage.value = ''
  selectedPrimaryGenre.value = ''
  selectedSubGenre.value = ''
  searchQuery.value = ''
  tracksPage.value = null
  void loadFacets()
}

function formatDuration(ms?: number): string {
  if (!ms || ms <= 0) return '—'
  const sec = Math.round(ms / 1000)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

function formatBadge(item: LibraryGovernanceFacetTrackItem): string {
  const fmt = (item.audioFormat || '').toUpperCase()
  if (fmt === 'DSF' || fmt === 'DFF') return 'DSD'
  return fmt || '无损'
}

let queryTimer: ReturnType<typeof setTimeout> | null = null
watch(searchQuery, () => {
  if (queryTimer) clearTimeout(queryTimer)
  queryTimer = setTimeout(() => {
    void loadTracks(false)
  }, 260)
})

onMounted(() => {
  void loadFacets()
})
</script>

<template>
  <section class="hub-section dual-axis-browser" aria-labelledby="dual-axis-heading">
    <div class="hub-section-head">
      <div>
        <h3 id="dual-axis-heading">双轴流派星海 · 语种 × 风格</h3>
        <p class="hub-section-desc">
          将「语种/地区（8 类）」与「音乐风格（9 大类 · 55 细分子流派）」正交拆分，支持任意交叉筛选。
        </p>
      </div>
      <div class="dual-axis-head-actions">
        <span v-if="facets" class="hub-pure-pill tabular-nums">
          已分类 {{ facets.totalClassified.toLocaleString() }} / {{ (facets.totalClassified + facets.totalUnclassified).toLocaleString() }} 首
        </span>
        <button v-if="facets && facets.totalUnclassified > 0" type="button" class="text-button" @click="emit('open-governance')">
          去治理 {{ facets.totalUnclassified.toLocaleString() }} 首待分类 →
        </button>
      </div>
    </div>

    <p v-if="error" class="persistent-error">{{ error }}</p>

    <!-- 轴 1：语种胶囊条 -->
    <div v-if="facets" class="axis-row" role="group" aria-label="语种筛选">
      <button
        type="button"
        class="axis-pill"
        :class="{ active: !selectedLanguage }"
        @click="selectedLanguage = ''; loadFacets(); loadTracks(false)"
      >
        全部语种 <span class="axis-count tabular-nums">{{ (facets.totalClassified + facets.totalUnclassified).toLocaleString() }}</span>
      </button>
      <button
        v-for="lang in facets.languages"
        :key="lang.code"
        type="button"
        class="axis-pill"
        :class="{ active: selectedLanguage === lang.code, 'is-zero': lang.trackCount === 0 }"
        @click="selectLanguage(lang.code)"
      >
        {{ lang.label }} <span class="axis-count tabular-nums">{{ lang.trackCount.toLocaleString() }}</span>
      </button>
    </div>

    <!-- 轴 2：9 大主风格卡片网格 -->
    <div v-if="facets" class="primary-genre-grid" role="group" aria-label="主风格筛选">
      <button
        v-for="g in facets.genres"
        :key="g.code"
        type="button"
        class="primary-genre-card"
        :class="{ active: selectedPrimaryGenre === g.code, 'is-zero': g.trackCount === 0 }"
        @click="selectPrimaryGenre(g.code)"
      >
        <div class="pg-top">
          <strong>{{ g.label }}</strong>
          <span class="pg-count tabular-nums">{{ g.trackCount.toLocaleString() }}</span>
        </div>
        <small>{{ g.subGenres.length }} 个细分子流派</small>
      </button>
    </div>

    <!-- 轴 2 展开：二级细分子流派胶囊 -->
    <div v-if="activePrimaryNode" class="subgenre-bar" role="group" :aria-label="`${activePrimaryNode.label} 二级子流派`">
      <span class="subgenre-prefix">{{ activePrimaryNode.label }} · 细分风格：</span>
      <button
        type="button"
        class="axis-pill is-sub"
        :class="{ active: !selectedSubGenre }"
        @click="selectedSubGenre = ''; loadTracks(false)"
      >
        全部 {{ activePrimaryNode.label }}
      </button>
      <button
        v-for="sub in activePrimaryNode.subGenres"
        :key="sub.code"
        type="button"
        class="axis-pill is-sub"
        :class="{ active: selectedSubGenre === sub.code, 'is-zero': sub.trackCount === 0 }"
        @click="selectSubGenre(sub.code)"
      >
        {{ sub.label }} <span class="axis-count tabular-nums">{{ sub.trackCount.toLocaleString() }}</span>
      </button>
    </div>

    <!-- 交叉筛选结果列表 -->
    <div v-if="hasActiveFilter" class="facet-results-panel">
      <div class="facet-results-toolbar">
        <input
          v-model="searchQuery"
          type="search"
          class="facet-search-input"
          placeholder="在当前语种/流派结果中继续按歌名、艺人或专辑筛选…"
          aria-label="结果内筛选"
        />
        <span v-if="tracksPage" class="muted-copy tabular-nums">匹配 {{ tracksPage.total.toLocaleString() }} 首</span>
        <button type="button" class="text-button" @click="clearFilters">清空筛选</button>
      </div>

      <p v-if="tracksLoading && !tracksPage" class="muted-copy">正在检索曲目…</p>
      <div v-else-if="tracksPage && tracksPage.items.length > 0" class="facet-track-table">
        <div v-for="tr in tracksPage.items" :key="tr.trackId" class="facet-track-row">
          <div class="ft-main">
            <strong class="ft-title">{{ tr.title }}</strong>
            <span class="ft-meta">
              {{ tr.artist }} · {{ tr.album }}
              <template v-if="tr.year"> · {{ tr.year }}</template>
            </span>
          </div>
          <div class="ft-badges">
            <span class="ft-badge">{{ formatBadge(tr) }}</span>
            <span v-if="tr.hasLinkedSacdMaster" class="ft-badge is-sacd">SACD 母盘</span>
            <span class="ft-dur tabular-nums">{{ formatDuration(tr.durationMs) }}</span>
            <button
              type="button"
              class="text-button is-tiny"
              title="在 Finder 中定位"
              @click="emit('reveal-in-finder', { rootId: tr.rootId, relativePath: tr.relativePath })"
            >
              定位
            </button>
          </div>
        </div>
        <div v-if="tracksPage.items.length < tracksPage.total" class="facet-load-more">
          <button type="button" class="secondary-button" :disabled="tracksLoading" @click="loadTracks(true)">
            {{ tracksLoading ? '加载中…' : `加载更多（已显示 ${tracksPage.items.length} / ${tracksPage.total}）` }}
          </button>
        </div>
      </div>
      <p v-else class="muted-copy">当前交叉筛选组合下暂无匹配曲目。</p>
    </div>
  </section>
</template>

<style scoped>
.dual-axis-browser { display: grid; gap: 12px; }
.dual-axis-head-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.axis-row { display: flex; flex-wrap: wrap; gap: 6px; }
.axis-pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px; border: 1px solid var(--mb-divider, rgba(128,128,128,.2)); background: var(--mb-surface-subtle, rgba(128,128,128,.06)); color: inherit; font-size: 12px; cursor: pointer; transition: background .15s, border-color .15s; }
.axis-pill:hover { border-color: var(--mb-accent, #fa2d48); }
.axis-pill.active { background: var(--mb-accent, #fa2d48); color: #fff; border-color: transparent; font-weight: 600; }
.axis-pill.is-zero:not(.active) { opacity: 0.55; }
.axis-count { font-size: 11px; opacity: 0.78; }
.primary-genre-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(158px, 1fr)); gap: 8px; }
.primary-genre-card { text-align: left; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--mb-divider, rgba(128,128,128,.16)); background: var(--mb-surface-subtle, rgba(128,128,128,.06)); color: inherit; cursor: pointer; display: grid; gap: 3px; transition: border-color .15s, background .15s; }
.primary-genre-card:hover { border-color: var(--mb-accent, #fa2d48); }
.primary-genre-card.active { border-color: var(--mb-accent, #fa2d48); background: rgba(250, 45, 72, 0.12); }
.primary-genre-card.is-zero:not(.active) { opacity: 0.55; }
.pg-top { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
.pg-top strong { font-size: 13px; }
.pg-count { font-size: 12px; font-weight: 600; color: var(--mb-accent, #fa2d48); }
.primary-genre-card small { font-size: 11px; color: var(--mb-text-secondary); }
.subgenre-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 10px 12px; border-radius: 12px; background: var(--mb-surface-subtle, rgba(128,128,128,.06)); }
.subgenre-prefix { font-size: 12px; font-weight: 600; color: var(--mb-text-secondary); margin-right: 4px; }
.axis-pill.is-sub { font-size: 11.5px; padding: 4px 10px; }
.facet-results-panel { display: grid; gap: 10px; padding: 12px; border-radius: 14px; border: 1px solid var(--mb-divider); background: var(--mb-surface-subtle, rgba(128,128,128,.04)); }
.facet-results-toolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.facet-search-input { flex: 1; min-width: 200px; }
.facet-track-table { display: grid; gap: 4px; }
.facet-track-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 10px; border-radius: 8px; }
.facet-track-row:hover { background: var(--mb-surface-hover, rgba(128,128,128,.09)); }
.ft-main { min-width: 0; display: grid; gap: 2px; }
.ft-title { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ft-meta { font-size: 11.5px; color: var(--mb-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ft-badges { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.ft-badge { font-size: 10.5px; padding: 2px 6px; border-radius: 6px; background: rgba(128,128,128,.14); font-weight: 600; }
.ft-badge.is-edition { background: rgba(245, 158, 11, 0.16); color: #b45309; }
.ft-badge.is-sacd { background: rgba(139, 92, 246, 0.16); color: #7c3aed; }
.ft-dur { font-size: 11.5px; color: var(--mb-text-secondary); min-width: 38px; text-align: right; }
.is-tiny { font-size: 11.5px; padding: 2px 6px; }
.facet-load-more { text-align: center; padding-top: 8px; }
.tabular-nums { font-variant-numeric: tabular-nums; }
</style>
