<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type {
  LibraryGovernanceDualAxisFacets,
  LibraryGovernanceFacetTrackItem,
  LibraryGovernanceFacetTrackPage,
} from '@music-bridge/contracts'
import SidebarIcon from '../sidebar/SidebarIcon.vue'

const emit = defineEmits<{
  'open-governance': []
  'reveal-in-finder': [payload: { rootId: string; relativePath: string }]
  'play-tracks': [tracks: readonly LibraryGovernanceFacetTrackItem[]]
}>()

const GENRE_ACCENTS: Record<string, string> = {
  pop: '#fa2d48',
  classical: '#d99b38',
  jazz: '#6366f1',
  rock: '#ea580c',
  rnb_soul_blues: '#a855f7',
  folk_country_world: '#10b981',
  instrumental_newage_electronic: '#06b6d4',
  soundtrack_stage: '#ec4899',
  hiphop_rap: '#f59e0b',
}

const facets = ref<LibraryGovernanceDualAxisFacets | null>(null)
const facetsLoading = ref(false)
const tracksPage = ref<LibraryGovernanceFacetTrackPage | null>(null)
const tracksLoading = ref(false)
const error = ref('')

const selectedLanguage = ref<string>('')
const selectedPrimaryGenre = ref<string>('')
const selectedSubGenre = ref<string>('')
const searchQuery = ref('')
const showEmptyLanguages = ref(false)
const showEmptySubGenres = ref(false)

const totalLibraryTracks = computed(() =>
  facets.value ? facets.value.totalClassified + facets.value.totalUnclassified : 0,
)

const populatedLanguages = computed(() =>
  (facets.value?.languages ?? []).filter(l => l.trackCount > 0 || l.code === selectedLanguage.value),
)

const emptyLanguages = computed(() =>
  (facets.value?.languages ?? []).filter(l => l.trackCount === 0 && l.code !== selectedLanguage.value),
)

const visibleLanguages = computed(() =>
  showEmptyLanguages.value ? (facets.value?.languages ?? []) : populatedLanguages.value,
)

const orderedGenres = computed(() => {
  const list = [...(facets.value?.genres ?? [])]
  return list.sort((a, b) => {
    const aHas = a.trackCount > 0 ? 1 : 0
    const bHas = b.trackCount > 0 ? 1 : 0
    if (aHas !== bHas) return bHas - aHas
    return b.trackCount - a.trackCount
  })
})

const activePrimaryNode = computed(() =>
  facets.value?.genres.find(g => g.code === selectedPrimaryGenre.value) ?? null,
)

const populatedSubGenres = computed(() =>
  (activePrimaryNode.value?.subGenres ?? []).filter(s => s.trackCount > 0 || s.code === selectedSubGenre.value),
)

const emptySubGenres = computed(() =>
  (activePrimaryNode.value?.subGenres ?? []).filter(s => s.trackCount === 0 && s.code !== selectedSubGenre.value),
)

const visibleSubGenres = computed(() =>
  showEmptySubGenres.value ? (activePrimaryNode.value?.subGenres ?? []) : populatedSubGenres.value,
)

const hasActiveFilter = computed(() =>
  Boolean(selectedLanguage.value || selectedPrimaryGenre.value || selectedSubGenre.value || searchQuery.value.trim()),
)

function genreAccent(code: string): string {
  return GENRE_ACCENTS[code] ?? '#fa2d48'
}

function genrePreviewSummary(g: LibraryGovernanceDualAxisFacets['genres'][number]): string {
  const ranked = [...g.subGenres].sort((a, b) => b.trackCount - a.trackCount)
  const top = ranked.slice(0, 3).map(s => s.label)
  return top.join(' · ')
}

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
    error.value = err instanceof Error ? err.message : '读取流派统计失败'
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
    showEmptySubGenres.value = false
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

function playTrackFrom(index: number): void {
  const items = tracksPage.value?.items
  if (!items?.length) return
  const ordered = index > 0 ? [...items.slice(index), ...items.slice(0, index)] : items
  emit('play-tracks', ordered)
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
  <section class="hub-section hub-genre-section" aria-labelledby="dual-axis-heading">
    <div class="hub-section-head">
      <div>
        <h3 id="dual-axis-heading">按流派与语种探索</h3>
        <p class="hub-section-desc">按语种与音乐风格交叉筛选本地无损曲库，点选即可预览并一键起播。</p>
      </div>
      <div class="genre-head-meta">
        <span v-if="facets" class="hub-pure-pill tabular-nums">
          已归类 {{ facets.totalClassified.toLocaleString() }} 首
        </span>
        <button
          v-if="facets && facets.totalUnclassified > 0"
          type="button"
          class="genre-gov-link"
          @click="emit('open-governance')"
        >
          完善 {{ facets.totalUnclassified.toLocaleString() }} 首待归类 →
        </button>
      </div>
    </div>

    <p v-if="error" class="persistent-error">{{ error }}</p>

    <div v-if="facets" class="hub-genre-stage">
      <!-- 轴 1：克制清爽的语种分段条（默认只展开有曲目的语种，零噪声） -->
      <div class="genre-lang-bar" role="group" aria-label="语种筛选">
        <button
          type="button"
          class="genre-lang-chip"
          :class="{ 'is-active': !selectedLanguage }"
          @click="selectedLanguage = ''; loadFacets(); loadTracks(false)"
        >
          <span>全部语种</span>
          <span class="genre-chip-count tabular-nums">{{ totalLibraryTracks.toLocaleString() }}</span>
        </button>
        <button
          v-for="lang in visibleLanguages"
          :key="lang.code"
          type="button"
          class="genre-lang-chip"
          :class="{ 'is-active': selectedLanguage === lang.code, 'is-empty': lang.trackCount === 0 }"
          @click="selectLanguage(lang.code)"
        >
          <span>{{ lang.label }}</span>
          <span class="genre-chip-count tabular-nums">{{ lang.trackCount.toLocaleString() }}</span>
        </button>
        <button
          v-if="emptyLanguages.length > 0"
          type="button"
          class="genre-lang-more"
          @click="showEmptyLanguages = !showEmptyLanguages"
        >
          {{ showEmptyLanguages ? '收起空语种' : `+ ${emptyLanguages.length} 个暂无曲目语种` }}
        </button>
      </div>

      <!-- 轴 2：与首页 bento / 封面墙完全同源的玻璃质感 9 大流派卡片墙 -->
      <div class="genre-editorial-grid" role="group" aria-label="主风格筛选">
        <button
          v-for="g in orderedGenres"
          :key="g.code"
          type="button"
          class="hub-genre-tile"
          :class="{ 'is-active': selectedPrimaryGenre === g.code, 'is-empty': g.trackCount === 0 }"
          :style="{ '--genre-accent': genreAccent(g.code) }"
          @click="selectPrimaryGenre(g.code)"
        >
          <span class="hub-genre-tile-glow" aria-hidden="true"></span>
          <div class="hub-genre-tile-top">
            <span class="hub-genre-dot" aria-hidden="true"></span>
            <strong class="hub-genre-name">{{ g.label }}</strong>
            <span class="hub-genre-count tabular-nums">{{ g.trackCount.toLocaleString() }}</span>
          </div>
          <p class="hub-genre-subcopy">{{ genrePreviewSummary(g) }}</p>
        </button>
      </div>

      <!-- 二级细分子流派胶囊条（仅在选中主风格后展开） -->
      <div v-if="activePrimaryNode" class="genre-sub-strip" role="group" :aria-label="`${activePrimaryNode.label} 细分风格`">
        <span class="genre-sub-title">{{ activePrimaryNode.label }}</span>
        <button
          type="button"
          class="genre-sub-chip"
          :class="{ 'is-active': !selectedSubGenre }"
          @click="selectedSubGenre = ''; loadTracks(false)"
        >
          全部
        </button>
        <button
          v-for="sub in visibleSubGenres"
          :key="sub.code"
          type="button"
          class="genre-sub-chip"
          :class="{ 'is-active': selectedSubGenre === sub.code, 'is-empty': sub.trackCount === 0 }"
          @click="selectSubGenre(sub.code)"
        >
          <span>{{ sub.label }}</span>
          <span class="genre-chip-count tabular-nums">{{ sub.trackCount.toLocaleString() }}</span>
        </button>
        <button
          v-if="emptySubGenres.length > 0"
          type="button"
          class="genre-lang-more"
          @click="showEmptySubGenres = !showEmptySubGenres"
        >
          {{ showEmptySubGenres ? '收起' : `+${emptySubGenres.length} 更多细分` }}
        </button>
      </div>

      <!-- 筛选结果抽屉：支持直接播放全部 / 单曲起播 / Finder 定位 -->
      <div v-if="hasActiveFilter" class="genre-results-drawer">
        <div class="genre-results-bar">
          <div class="genre-search-wrap">
            <input
              v-model="searchQuery"
              type="search"
              class="genre-search-input"
              placeholder="在当前筛选中按歌名、艺人或专辑查找…"
              aria-label="结果内筛选"
            />
          </div>
          <div class="genre-results-actions">
            <span v-if="tracksPage" class="genre-results-count tabular-nums">
              共 {{ tracksPage.total.toLocaleString() }} 首
            </span>
            <button
              v-if="tracksPage && tracksPage.items.length > 0"
              type="button"
              class="genre-play-all-btn"
              @click="emit('play-tracks', tracksPage.items)"
            >
              <SidebarIcon name="play" :size="13" />
              <span>播放精选</span>
            </button>
            <button type="button" class="genre-clear-btn" @click="clearFilters">清除筛选</button>
          </div>
        </div>

        <p v-if="tracksLoading && !tracksPage" class="genre-empty-copy">正在筛选曲库…</p>
        <div v-else-if="tracksPage && tracksPage.items.length > 0" class="genre-track-list">
          <div
            v-for="(tr, idx) in tracksPage.items"
            :key="tr.trackId"
            class="genre-track-row"
            @dblclick="playTrackFrom(idx)"
          >
            <button
              type="button"
              class="genre-row-play"
              :aria-label="`播放 ${tr.title}`"
              title="播放"
              @click="playTrackFrom(idx)"
            >
              <SidebarIcon name="play" :size="12" />
            </button>
            <div class="genre-row-info">
              <strong class="genre-row-title">{{ tr.title }}</strong>
              <span class="genre-row-meta">
                {{ tr.artist }} · {{ tr.album }}
                <template v-if="tr.year"> · {{ tr.year }}</template>
              </span>
            </div>
            <div class="genre-row-tail">
              <span class="genre-fmt-pill" :class="{ 'is-dsd': formatBadge(tr) === 'DSD' }">{{ formatBadge(tr) }}</span>
              <span v-if="tr.hasLinkedSacdMaster" class="genre-fmt-pill is-sacd">SACD 母盘</span>
              <span class="genre-row-dur tabular-nums">{{ formatDuration(tr.durationMs) }}</span>
              <button
                type="button"
                class="genre-row-reveal"
                title="在 Finder 中定位"
                @click="emit('reveal-in-finder', { rootId: tr.rootId, relativePath: tr.relativePath })"
              >
                定位
              </button>
            </div>
          </div>
          <div v-if="tracksPage.items.length < tracksPage.total" class="genre-load-more">
            <button type="button" class="genre-clear-btn" :disabled="tracksLoading" @click="loadTracks(true)">
              {{ tracksLoading ? '加载中…' : `继续加载（已显示 ${tracksPage.items.length} / ${tracksPage.total.toLocaleString()} 首）` }}
            </button>
          </div>
        </div>
        <p v-else class="genre-empty-copy">当前语种与风格组合下暂无匹配曲目。</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hub-genre-section {
  display: grid;
  gap: 0;
}
.genre-head-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.genre-gov-link {
  border: 0;
  background: transparent;
  color: var(--mb-text-secondary);
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
  padding: 4px 6px;
  border-radius: 8px;
  transition: color 150ms ease, background-color 150ms ease;
}
.genre-gov-link:hover {
  color: var(--mb-text-primary);
  background: rgba(128, 128, 128, 0.12);
}

/* 统一玻璃舞台容器：消除零散拼凑的割裂感 */
.hub-genre-stage {
  display: grid;
  gap: 16px;
  padding: 20px;
  border-radius: 20px;
  border: 1px solid rgba(255, 255, 255, 0.84);
  background: rgba(255, 255, 255, 0.54);
  box-shadow: 0 8px 26px rgba(53, 37, 60, 0.08);
}

/* 语种分段条 */
.genre-lang-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.genre-lang-chip,
.genre-sub-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 13px;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.16);
  background: rgba(255, 255, 255, 0.52);
  color: var(--mb-text-primary);
  font-size: 12.5px;
  font-weight: 540;
  cursor: pointer;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1), background-color 150ms ease, border-color 150ms ease, color 150ms ease;
}
.genre-lang-chip:hover,
.genre-sub-chip:hover {
  border-color: color-mix(in srgb, var(--mb-accent, #fa2d48) 48%, transparent);
}
.genre-lang-chip:active,
.genre-sub-chip:active {
  transform: scale(0.97);
}
.genre-lang-chip.is-active,
.genre-sub-chip.is-active {
  background: var(--mb-accent, #fa2d48);
  border-color: transparent;
  color: #fff;
  font-weight: 620;
  box-shadow: 0 4px 14px color-mix(in srgb, var(--mb-accent, #fa2d48) 32%, transparent);
}
.genre-lang-chip.is-empty:not(.is-active),
.genre-sub-chip.is-empty:not(.is-active) {
  opacity: 0.45;
}
.genre-chip-count {
  font-size: 11px;
  opacity: 0.72;
}
.genre-lang-more {
  border: 0;
  background: transparent;
  color: var(--mb-text-secondary);
  font-size: 11.5px;
  padding: 4px 8px;
  border-radius: 999px;
  cursor: pointer;
  transition: color 150ms ease, background-color 150ms ease;
}
.genre-lang-more:hover {
  color: var(--mb-text-primary);
  background: rgba(128, 128, 128, 0.12);
}

/* 9 大流派编辑卡片墙：与上方 Bento / 封面墙统一 16px 圆角、呼吸留白与触觉反馈 */
.genre-editorial-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}
.hub-genre-tile {
  position: relative;
  overflow: hidden;
  text-align: left;
  display: grid;
  gap: 7px;
  padding: 15px 16px;
  border-radius: 16px;
  border: 1px solid rgba(255, 255, 255, 0.82);
  background: rgba(255, 255, 255, 0.68);
  box-shadow: 0 4px 14px rgba(53, 37, 60, 0.06);
  color: var(--mb-text-primary);
  cursor: pointer;
  transition: transform 180ms cubic-bezier(0.23, 1, 0.32, 1), border-color 160ms ease, background-color 160ms ease, box-shadow 180ms ease;
}
.hub-genre-tile-glow {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: linear-gradient(135deg, color-mix(in srgb, var(--genre-accent, #fa2d48) 14%, transparent) 0%, transparent 62%);
  opacity: 0.72;
  transition: opacity 180ms ease;
}
.hub-genre-tile:hover {
  transform: translateY(-2px);
  border-color: color-mix(in srgb, var(--genre-accent, #fa2d48) 44%, transparent);
  box-shadow: 0 10px 24px rgba(24, 18, 32, 0.12);
}
.hub-genre-tile:hover .hub-genre-tile-glow {
  opacity: 1;
}
.hub-genre-tile:active {
  transform: scale(0.98);
}
.hub-genre-tile.is-active {
  border-color: var(--genre-accent, #fa2d48);
  box-shadow: 0 0 0 1.5px var(--genre-accent, #fa2d48), 0 10px 26px color-mix(in srgb, var(--genre-accent, #fa2d48) 22%, transparent);
}
.hub-genre-tile.is-empty:not(.is-active) {
  opacity: 0.46;
}
.hub-genre-tile-top {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  gap: 8px;
}
.hub-genre-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: 0 0 8px;
  background: var(--genre-accent, #fa2d48);
  box-shadow: 0 0 8px color-mix(in srgb, var(--genre-accent, #fa2d48) 55%, transparent);
}
.hub-genre-name {
  font-size: 14.5px;
  font-weight: 650;
  letter-spacing: -0.2px;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hub-genre-count {
  font-size: 12.5px;
  font-weight: 640;
  color: var(--mb-text-secondary);
}
.hub-genre-tile.is-active .hub-genre-count {
  color: var(--genre-accent, #fa2d48);
}
.hub-genre-subcopy {
  position: relative;
  z-index: 1;
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--mb-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 二级细分子流派条 */
.genre-sub-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  padding-top: 12px;
  border-top: 1px solid rgba(128, 128, 128, 0.14);
}
.genre-sub-title {
  font-size: 12px;
  font-weight: 640;
  color: var(--mb-text-secondary);
  margin-right: 4px;
}
.genre-sub-chip {
  height: 28px;
  padding: 0 11px;
  font-size: 12px;
}

/* 可直接起播的结果抽屉 */
.genre-results-drawer {
  display: grid;
  gap: 12px;
  padding-top: 14px;
  border-top: 1px solid rgba(128, 128, 128, 0.14);
}
.genre-results-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.genre-search-wrap {
  flex: 1 1 240px;
  min-width: 180px;
}
.genre-search-input {
  width: 100%;
  box-sizing: border-box;
  height: 34px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid rgba(128, 128, 128, 0.18);
  background: rgba(255, 255, 255, 0.56);
  color: inherit;
  font-size: 12.5px;
}
.genre-results-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.genre-results-count {
  font-size: 12px;
  color: var(--mb-text-secondary);
}
.genre-play-all-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: 999px;
  background: var(--mb-accent, #fa2d48);
  color: #fff;
  font-size: 12.5px;
  font-weight: 620;
  cursor: pointer;
  transition: transform 150ms cubic-bezier(0.23, 1, 0.32, 1), opacity 140ms ease;
}
.genre-play-all-btn:hover {
  opacity: 0.92;
}
.genre-play-all-btn:active {
  transform: scale(0.96);
}
.genre-clear-btn {
  height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.22);
  background: transparent;
  color: var(--mb-text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: color 140ms ease, border-color 140ms ease, transform 140ms ease;
}
.genre-clear-btn:hover {
  color: var(--mb-text-primary);
  border-color: rgba(128, 128, 128, 0.42);
}
.genre-clear-btn:active {
  transform: scale(0.97);
}
.genre-track-list {
  display: grid;
  gap: 2px;
  max-height: 400px;
  overflow-y: auto;
}
.genre-track-row {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 8px 10px;
  border-radius: 10px;
  transition: background-color 130ms ease;
}
.genre-track-row:hover {
  background: rgba(128, 128, 128, 0.10);
}
.genre-row-play {
  width: 28px;
  height: 28px;
  flex: 0 0 28px;
  display: grid;
  place-items: center;
  border-radius: 999px;
  border: 0;
  background: rgba(128, 128, 128, 0.14);
  color: inherit;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease, transform 130ms ease;
}
.genre-track-row:hover .genre-row-play {
  background: var(--mb-accent, #fa2d48);
  color: #fff;
}
.genre-row-play:active {
  transform: scale(0.93);
}
.genre-row-info {
  flex: 1 1 auto;
  min-width: 0;
  display: grid;
  gap: 2px;
}
.genre-row-title {
  font-size: 13px;
  font-weight: 560;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.genre-row-meta {
  font-size: 11.5px;
  color: var(--mb-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.genre-row-tail {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 0 0 auto;
}
.genre-fmt-pill {
  font-size: 10px;
  font-weight: 640;
  letter-spacing: 0.2px;
  padding: 2px 7px;
  border-radius: 6px;
  background: rgba(128, 128, 128, 0.14);
  color: var(--mb-text-secondary);
}
.genre-fmt-pill.is-dsd {
  background: color-mix(in srgb, var(--mb-accent, #fa2d48) 18%, transparent);
  color: var(--mb-accent, #fa2d48);
}
.genre-fmt-pill.is-sacd {
  background: rgba(168, 85, 247, 0.16);
  color: #c084fc;
}
.genre-row-dur {
  font-size: 11.5px;
  color: var(--mb-text-secondary);
  min-width: 38px;
  text-align: right;
}
.genre-row-reveal {
  border: 0;
  background: transparent;
  color: var(--mb-text-secondary);
  font-size: 11.5px;
  padding: 3px 6px;
  border-radius: 6px;
  cursor: pointer;
  opacity: 0.72;
  transition: opacity 130ms ease, background-color 130ms ease;
}
.genre-row-reveal:hover {
  opacity: 1;
  background: rgba(128, 128, 128, 0.14);
}
.genre-load-more {
  text-align: center;
  padding-top: 10px;
}
.genre-empty-copy {
  margin: 4px 0;
  font-size: 12.5px;
  color: var(--mb-text-secondary);
}
.tabular-nums {
  font-variant-numeric: tabular-nums;
}
@media (max-width: 980px) {
  .genre-editorial-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 620px) {
  .genre-editorial-grid {
    grid-template-columns: 1fr;
  }
}
</style>
