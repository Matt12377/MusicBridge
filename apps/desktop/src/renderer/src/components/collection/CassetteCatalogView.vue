<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import type { CanonicalReference, CollectionModel } from '@music-bridge/contracts'
import type {
  CassetteBookBrandChapter,
  CassetteBookEssay,
  CassetteBookMonograph,
  CassetteBookPageImage,
} from '../../../../shared/cassette-catalog'
import CollectionReferenceImage from './CollectionReferenceImage.vue'
import CassetteCatalogDetail from './CassetteCatalogDetail.vue'
import CassetteBookChapters from './CassetteBookChapters.vue'
import CassetteBookReaderDialog, { type BookReaderPayload } from './CassetteBookReaderDialog.vue'
import {
  cassetteEditionCaption,
  cassetteModelGroupKey,
  filterCassetteCatalog,
  groupCassetteCatalog,
  hasReferenceImage,
  type CassetteCatalogBrandGroup,
  type CassetteCatalogModelGroup,
  type PublishedCassetteReference,
  type ReferenceCatalogSelection,
} from './reference-images'
import { canonicalBrandKey, stripCassetteModelDecorators } from '../../../../shared/cassette-match'

const props = defineProps<{
  items: readonly PublishedCassetteReference[]
  loading: boolean
  error: string
  scope?: string
  scopes?: readonly { key: string; label: string; count: number }[]
  historyLoading?: boolean
  historyError?: string
  ownedModels?: readonly CollectionModel[]
}>()

const emit = defineEmits<{
  refresh: []
  importArchive: []
  selectScope: [scope: string]
  manage: [selection?: ReferenceCatalogSelection]
  openModel: [modelId: string]
  receive: [reference: CanonicalReference]
}>()

const query = ref(''), brand = ref(''), iec = ref(''), onlyOwned = ref(false), offset = ref(0), selectedKey = ref('')
const selectedBrand = ref(''), selectedModelKey = ref('')
const browseMode = ref<'brands' | 'editions'>('brands')
const brandSubView = ref<'models' | 'timeline'>('models')
const brandIecFilter = ref('')
const heading = ref<HTMLHeadingElement>()
const pageSize = 48
const itemKey = (item: PublishedCassetteReference) => `${item.revisionId}/${item.reference.referenceId}`
const bookYears = ref(new Map<string, string | null>())

// 只读加载原书专著索引（品牌传记、进化史、旗舰专题、原书扫描页与每条版次简介）
const monograph = shallowRef<CassetteBookMonograph | null>(null)
const readerPayload = shallowRef<BookReaderPayload | null>(null)
let monographEpoch = 0

const archiveSha256 = computed(() => {
  for (const item of props.items) {
    if (item.reference.archive?.sha256) return item.reference.archive.sha256
  }
  return ''
})

watch(archiveSha256, async (sha256) => {
  const epoch = ++monographEpoch
  if (!sha256) { monograph.value = null; return }
  const api = typeof window !== 'undefined' ? window.musicBridge?.cassetteBook : undefined
  if (!api) { monograph.value = null; return }
  try {
    const loaded = await api.getMonograph({ sha256 })
    if (epoch === monographEpoch) monograph.value = loaded
  } catch {
    if (epoch === monographEpoch) monograph.value = null
  }
}, { immediate: true })

function rememberBookYear(item: PublishedCassetteReference, year: string | null): void {
  bookYears.value.set(itemKey(item), year)
}
function editionCaption(item: PublishedCassetteReference): string {
  return cassetteEditionCaption(item.reference, bookYears.value.get(itemKey(item)))
}

const fold = (value: string): string => value.normalize('NFKC').toUpperCase().replace(/[\s\-.'’]/gu, '')

function cleanOwnedModelName(model: CollectionModel): string {
  const name = model.name.normalize('NFKC').trim()
  const note = /^(.+?)\s*\(\s*(?:首版|初版|black|white|red|purple|blue|green|yellow|pink|silver|gold|[黑白红紫蓝绿黄粉银金]色?)\s*\)$/iu.exec(name)
  if (note) return note[1]!
  const duration = /^(.*?[a-z])[-\s]*(\d{2,3})\s*(?:min|分钟)?$/iu.exec(name)
  if (duration && model.lengths.includes(Number(duration[2]))) return duration[1]!
  return name
}

interface OwnedMatchInfo {
  count: number
  confirmed: boolean
  models: CollectionModel[]
}

const ownershipIndex = computed(() => {
  const byRef = new Map<string, OwnedMatchInfo>()
  const byBrand = new Map<string, number>()
  const models = props.ownedModels ?? []
  let totalTapes = 0
  for (const model of models) {
    totalTapes += model.counts.total
    const bKey = fold(model.brand)
    if (bKey) byBrand.set(bKey, (byBrand.get(bKey) ?? 0) + model.counts.total)
  }
  const byId = new Map(models.map(m => [m.id, m]))
  // 1) 已确认目录关联优先
  for (const item of props.items) {
    if (item.current?.state === 'owned') {
      const linked = item.current.matches
        .filter(m => m.status === 'confirmed' && m.modelId)
        .map(m => byId.get(m.modelId!))
        .filter((m): m is CollectionModel => m !== undefined)
      byRef.set(item.reference.referenceId, { count: item.current.stockCount, confirmed: true, models: linked })
    }
  }
  // 2) 非破坏性品牌+型号智能匹配，让 235 个已购型号在图鉴中自然点亮
  if (models.length) {
    const modelsByBrandName = new Map<string, CollectionModel[]>()
    for (const model of models) {
      if (model.counts.total <= 0) continue
      const bKey = canonicalBrandKey(model.brand)
      const keys = new Set<string>([
        `${bKey}::${fold(model.name)}`,
        `${bKey}::${fold(cleanOwnedModelName(model))}`,
        ...stripCassetteModelDecorators(model.name).map(v => `${bKey}::${v}`),
      ])
      for (const k of keys) {
        const list = modelsByBrandName.get(k) ?? []
        if (!list.includes(model)) list.push(model)
        modelsByBrandName.set(k, list)
      }
    }
    for (const item of props.items) {
      if (byRef.has(item.reference.referenceId)) continue
      const ref = item.reference
      const aliases = [{ brand: ref.brand, model: ref.model }, ...(ref.imageAliases ?? [])]
      const matched = new Set<CollectionModel>()
      for (const alias of aliases) {
        const bKey = canonicalBrandKey(alias.brand)
        const nameKeys = new Set([fold(alias.model), ...stripCassetteModelDecorators(alias.model)])
        for (const nKey of nameKeys) {
          const list = modelsByBrandName.get(`${bKey}::${nKey}`)
          if (!list) continue
          for (const model of list) {
            if ((model.format === 'dat') !== (ref.iec === 'dat')) continue
            matched.add(model)
          }
        }
      }
      if (matched.size) {
        const matchedList = [...matched]
        byRef.set(item.reference.referenceId, {
          count: matchedList.reduce((sum, m) => sum + m.counts.total, 0),
          confirmed: false,
          models: matchedList,
        })
      }
    }
  }
  return { byRef, byBrand, totalTapes, totalModels: models.length }
})

function ownedForItem(item: PublishedCassetteReference): OwnedMatchInfo | undefined {
  return ownershipIndex.value.byRef.get(item.reference.referenceId)
}

function ownedCountForGroup(group: CassetteCatalogModelGroup): number {
  const uniqueModels = new Set<string>()
  let confirmedTotal = 0
  for (const item of group.items) {
    const info = ownedForItem(item)
    if (!info) continue
    if (info.models.length) {
      for (const m of info.models) uniqueModels.add(m.id)
    } else if (info.confirmed) {
      confirmedTotal = Math.max(confirmedTotal, info.count)
    }
  }
  if (uniqueModels.size) {
    return (props.ownedModels ?? []).filter(m => uniqueModels.has(m.id)).reduce((s, m) => s + m.counts.total, 0)
  }
  return confirmedTotal
}

function ownedCountForBrand(brandName: string): number {
  return ownershipIndex.value.byBrand.get(fold(brandName)) ?? 0
}

function refBookMeta(item: PublishedCassetteReference) {
  return monograph.value?.refMeta[item.reference.referenceId] ?? null
}

function yearNumberForItem(item: PublishedCassetteReference): number {
  const candidates = [
    bookYears.value.get(itemKey(item)) ?? '',
    refBookMeta(item)?.bookYear ?? '',
    item.reference.era ?? '',
    item.reference.edition,
  ]
  for (const raw of candidates) {
    const m = /\b(19[6-9]\d|20[0-2]\d)\b/u.exec(raw)
    if (m) return Number(m[1])
  }
  return 9999
}

function chapterForBrand(brandName: string): CassetteBookBrandChapter | null {
  const chapters = monograph.value?.brandChapters
  if (!chapters) return null
  const upper = brandName.trim().toUpperCase()
  if (chapters[brandName]) return chapters[brandName]!
  for (const [k, ch] of Object.entries(chapters)) {
    if (k.toUpperCase() === upper) return ch
  }
  if (upper.includes('COLUMBIA') || upper.includes('DENON')) return chapters.DENON ?? null
  if (upper.includes('FUJI') || upper.includes('AXIA')) return chapters.FUJI ?? chapters.AXIA ?? null
  return chapters.OTHER ?? null
}

const BOOK_BRAND_ORDER = ['TDK', 'SONY', 'maxell', 'AXIA', 'FUJI', 'DENON', "That's"]
const brands = computed(() => [...new Set(props.items.map(item => item.reference.brand))].sort((a, b) => a.localeCompare(b, 'zh-CN')))
const iecCounts = computed(() => {
  const counts: Record<string, number> = { I: 0, II: 0, III: 0, IV: 0 }
  for (const item of props.items) {
    if (item.reference.iec in counts) counts[item.reference.iec] = (counts[item.reference.iec] ?? 0) + 1
  }
  return counts
})
const filtered = computed(() => {
  const base = filterCassetteCatalog(props.items, { query: query.value, brand: brand.value, iec: iec.value })
  return onlyOwned.value ? base.filter(item => Boolean(ownedForItem(item))) : base
})
const groups = computed(() => groupCassetteCatalog(props.items))
const currentBrand = computed(() => groups.value.find(group => group.brand === selectedBrand.value))
const currentBrandChapter = computed(() => currentBrand.value ? chapterForBrand(currentBrand.value.brand) : null)
const currentBrandIecCounts = computed(() => {
  const counts: Record<string, number> = { I: 0, II: 0, III: 0, IV: 0 }
  if (!currentBrand.value) return counts
  for (const m of currentBrand.value.models) {
    if (m.iec in counts) counts[m.iec] = (counts[m.iec] ?? 0) + m.items.length
  }
  return counts
})
const filteredBrandModels = computed(() => {
  if (!currentBrand.value) return []
  return currentBrand.value.models.filter(m => !brandIecFilter.value || m.iec === brandIecFilter.value)
})
const brandTimelineDecades = computed(() => {
  if (!currentBrand.value) return []
  const all = currentBrand.value.models
    .filter(m => !brandIecFilter.value || m.iec === brandIecFilter.value)
    .flatMap(m => m.items)
    .slice()
    .sort((a, b) => yearNumberForItem(a) - yearNumberForItem(b) || a.reference.model.localeCompare(b.reference.model, 'zh-CN'))
  const buckets = new Map<string, PublishedCassetteReference[]>()
  for (const item of all) {
    const y = yearNumberForItem(item)
    const label = y < 9999 ? `${Math.floor(y / 10) * 10}s` : '年份未标'
    const list = buckets.get(label) ?? []
    list.push(item)
    buckets.set(label, list)
  }
  return [...buckets.entries()].map(([decade, items]) => ({ decade, items }))
})
const currentModel = computed(() => currentBrand.value?.models.find(group => group.key === selectedModelKey.value))
const selected = computed(() => props.items.find(item => itemKey(item) === selectedKey.value))
const hasFilter = computed(() => !!(query.value.trim() || brand.value || iec.value || onlyOwned.value))
const visibleRows = computed(() => {
  if (hasFilter.value) return filtered.value
  if (currentModel.value) return currentModel.value.items
  return !currentBrand.value && browseMode.value === 'editions' ? props.items : []
})
const page = computed(() => visibleRows.value.slice(offset.value, offset.value + pageSize))
const breadcrumbBrand = computed(() => selected.value?.reference.brand ?? currentBrand.value?.brand)
const breadcrumbModel = computed(() => selected.value ? groups.value.find(group => group.brand === selected.value!.reference.brand)?.models.find(group => group.key === cassetteModelGroupKey(selected.value!.reference)) : currentModel.value)
const missingPrimaryCount = computed(() => props.items.filter(item => !hasReferenceImage(item.reference)).length)
let detailOrigin: HTMLElement | undefined

function brandPreview(group: CassetteCatalogBrandGroup): PublishedCassetteReference {
  // 优先展示经典标志性型号作为品牌封面
  const preferredKeywords: Record<string, string[]> = {
    TDK: ['MA-R', 'SA-X', 'SA', 'AD'],
    SONY: ['SUPER METAL MASTER', 'METAL MASTER', 'UX-PRO', 'HF'],
    MAXELL: ['METAL VERTEX', 'XLII-S', 'UD', 'XLII'],
    AXIA: ['AU-IV', 'PS-II', 'J\'Z'],
    FUJI: ['FR-METAL', 'GT-II', 'DR'],
    DENON: ['MG-X', 'HD-M', 'DX'],
  }
  const prefs = preferredKeywords[group.brand.toUpperCase()] ?? []
  for (const kw of prefs) {
    for (const model of group.models) {
      if (model.model.toUpperCase().includes(kw)) {
        const hit = model.items.find(item => hasReferenceImage(item.reference))
        if (hit) return hit
      }
    }
  }
  for (const model of group.models) {
    const image = model.items.find(item => hasReferenceImage(item.reference))
    if (image) return image
  }
  return group.models[0]!.items[0]!
}

const brandCards = computed(() => {
  const mapped = groups.value.map(group => ({
    group,
    preview: brandPreview(group),
    chapter: chapterForBrand(group.brand),
    ownedCount: ownedCountForBrand(group.brand),
  }))
  // 当存在书本章节时，按原书阅读顺序排列御三家与主要厂牌，其余按条目数排序
  if (mapped.length > 4) {
    return mapped.sort((a, b) => {
      const ai = BOOK_BRAND_ORDER.findIndex(x => x.toUpperCase() === a.group.brand.toUpperCase())
      const bi = BOOK_BRAND_ORDER.findIndex(x => x.toUpperCase() === b.group.brand.toUpperCase())
      if (ai !== -1 || bi !== -1) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi)
      return b.group.referenceCount - a.group.referenceCount || a.group.brand.localeCompare(b.group.brand, 'zh-CN')
    })
  }
  return mapped
})

const featured = computed(() => {
  // 优先展示书中三大传奇旗舰（1979 TDK MA-R / SONY Super Metal Master / 1989 maxell Metal Vertex）
  const targets = [
    { brand: 'TDK', keyword: 'MA-R' },
    { brand: 'SONY', keyword: 'SUPER METAL MASTER' },
    { brand: 'MAXELL', keyword: 'METAL VERTEX' },
  ]
  const picked: Array<{ group: CassetteCatalogBrandGroup; preview: PublishedCassetteReference }> = []
  for (const t of targets) {
    const card = brandCards.value.find(c => c.group.brand.toUpperCase() === t.brand)
    if (!card) continue
    const item = card.group.models
      .flatMap(m => m.items)
      .find(i => i.reference.model.toUpperCase().includes(t.keyword) && hasReferenceImage(i.reference))
    if (item) picked.push({ group: card.group, preview: item })
  }
  if (picked.length === 3) return picked
  return brandCards.value
    .filter(card => hasReferenceImage(card.preview.reference))
    .sort((a, b) => b.group.referenceCount - a.group.referenceCount)
    .slice(0, 3)
})

function focusHeading(): void { void nextTick(() => { heading.value?.focus({ preventScroll: true }); heading.value?.scrollIntoView({ block: 'start', behavior: 'auto' }) }) }
function openDetail(item: PublishedCassetteReference): void { detailOrigin = document.activeElement as HTMLElement; selectedKey.value = itemKey(item) }
function closeDetail(): void {
  const key = selectedKey.value; selectedKey.value = ''
  void nextTick(() => {
    const origin = detailOrigin?.dataset?.catalogOrigin
    const target = detailOrigin?.isConnected ? detailOrigin : Array.from(document.querySelectorAll<HTMLElement>('[data-catalog-reference]'))
      .find(element => element.dataset.catalogReference === key && element.dataset.catalogOrigin === origin)
    const focusTarget = target ?? heading.value
    focusTarget?.focus()
  })
}
function clearFilters(): void { query.value = ''; brand.value = ''; iec.value = ''; onlyOwned.value = false }
function showBrands(): void { clearFilters(); browseMode.value = 'brands'; brandSubView.value = 'models'; brandIecFilter.value = ''; selectedKey.value = ''; selectedBrand.value = ''; selectedModelKey.value = ''; offset.value = 0; focusHeading() }
function setBrowseMode(mode: 'brands' | 'editions'): void { browseMode.value = mode; offset.value = 0 }
function showBrand(value: string): void { clearFilters(); selectedKey.value = ''; selectedBrand.value = value; selectedModelKey.value = ''; brandSubView.value = 'models'; brandIecFilter.value = ''; offset.value = 0; focusHeading() }
function showModel(group: CassetteCatalogModelGroup): void { clearFilters(); selectedKey.value = ''; selectedBrand.value = group.brand; selectedModelKey.value = group.key; offset.value = 0; focusHeading() }
const iecLabel = (value: string) => value === 'unknown' ? '带型未知' : value === 'dat' ? 'DAT' : `IEC ${value}`
const iecToneClass = (value: string) => ['I', 'II', 'III', 'IV'].includes(value) ? `tone-${value.toLowerCase()}` : 'tone-other'
const groupPreview = (group: CassetteCatalogModelGroup) => group.items.find(item => hasReferenceImage(item.reference)) ?? group.items[0]!

function ownershipLabel(item: PublishedCassetteReference): string {
  if (item.historical) {
    return item.current?.state === 'owned' ? '旧版关联 · 当前库存' : item.current?.state === 'missing' ? '旧版已核对缺少' : '旧版拥有情况未知'
  }
  if (item.current?.state === 'owned') return `我的库存 · ${item.current.stockCount} 盘`
  if (item.current?.state === 'missing') return '已核对缺少'
  const smart = ownedForItem(item)
  if (smart) return `书架持有 · ${smart.count} 盘`
  return '拥有情况未知'
}

function showOwnershipBadge(item: PublishedCassetteReference): boolean {
  return Boolean((item.current && item.current.state !== 'unknown') || ownedForItem(item))
}

function openEssayReader(essay: CassetteBookEssay, eyebrow: string): void {
  readerPayload.value = {
    eyebrow,
    title: essay.title,
    subtitle: essay.subtitle,
    printedPages: essay.printedPages,
    body: essay.body,
    pages: essay.pages,
    ...(essay.featuredModelQuery ? {
      actionLabel: `在图鉴中查看 ${essay.featuredModelQuery} →`,
      actionBrand: essay.featuredBrand,
      actionModelQuery: essay.featuredModelQuery,
    } : {}),
  }
}

function openBookCoverReader(): void {
  const mono = monograph.value
  if (!mono) return
  const pages = [mono.coverPage, mono.contentsPage, ...(mono.preface?.pages ?? [])].filter((p): p is CassetteBookPageImage => p !== null)
  readerPayload.value = {
    eyebrow: '原书封面与目录',
    title: mono.bookTitle,
    subtitle: mono.bookSubtitle,
    printedPages: '封面 · 目录 · 序言',
    body: mono.preface?.body ?? '',
    pages,
  }
}

function openBrandIntroReader(chapter: CassetteBookBrandChapter): void {
  readerPayload.value = {
    eyebrow: `品牌章节传记 · ${chapter.displayName}`,
    title: `${chapter.displayName} 品牌发展史`,
    printedPages: chapter.printedPage,
    body: chapter.body,
    pages: chapter.introPage ? [chapter.introPage] : [],
  }
}

function openBrandChronologyReader(chapter: CassetteBookBrandChapter): void {
  readerPayload.value = {
    eyebrow: '原书产品年份总表',
    title: `${chapter.displayName} 盒式磁带年代总表`,
    subtitle: '点击扫描页可放大阅览全部年代与带型脉络',
    printedPages: chapter.chronologyPages.map(p => p.printedPage ? `p.${p.printedPage}` : '').filter(Boolean).join(' – '),
    pages: chapter.chronologyPages,
  }
}

function jumpFromReader(target: { brand?: string; query?: string }): void {
  clearFilters()
  selectedKey.value = ''
  selectedBrand.value = ''
  selectedModelKey.value = ''
  if (target.brand) {
    const exactBrand = brands.value.find(b => b.toUpperCase() === target.brand!.toUpperCase())
    if (exactBrand) brand.value = exactBrand
  }
  if (target.query) query.value = target.query
}

function toggleIecFilter(code: string): void {
  iec.value = code
}

function selectScope(event: Event): void { emit('selectScope', (event.target as HTMLSelectElement).value) }
watch(() => props.scope, () => { showBrands() })
watch([query, brand, iec, onlyOwned], () => { offset.value = 0 })
watch(visibleRows, items => { if (offset.value >= items.length) offset.value = 0 })
</script>

<template>
  <p v-if="historyLoading" role="status">正在读取旧版资料…</p>
  <p v-if="historyError" class="error" role="alert">{{ historyError }}</p>
  <nav v-if="breadcrumbBrand || hasFilter" class="catalog-breadcrumb" aria-label="磁带资料层级">
    <button type="button" @click="showBrands">全部品牌</button>
    <template v-if="breadcrumbBrand"><span aria-hidden="true">/</span><button type="button" @click="showBrand(breadcrumbBrand)">{{ breadcrumbBrand }}</button></template>
    <template v-if="breadcrumbModel"><span aria-hidden="true">/</span><button type="button" @click="showModel(breadcrumbModel)">{{ breadcrumbModel.model }} · {{ iecLabel(breadcrumbModel.iec) }}</button></template>
    <template v-if="selected"><span aria-hidden="true">/</span><span>{{ editionCaption(selected) }}</span></template>
    <template v-else-if="hasFilter"><span aria-hidden="true">/</span><span>搜索结果</span></template>
  </nav>

  <CassetteCatalogDetail
    v-if="selected"
    :item="selected"
    :matched-owned-models="ownedForItem(selected)?.models"
    :fallback-source-page="refBookMeta(selected)?.pageUrl ? { pageId: refBookMeta(selected)!.sourcePageId!, printedPage: refBookMeta(selected)!.printedPage || '', role: 'catalogue', url: refBookMeta(selected)!.pageUrl! } : null"
    @book-year="rememberBookYear"
    @close="closeDetail"
    @review="emit('manage', $event)"
    @open-model="emit('openModel', $event)"
    @receive="emit('receive', $event)"
  />

  <section v-else class="cassette-catalog" aria-labelledby="cassette-catalog-title">
    <!-- 顶部画报：顶级原书封面展陈 / 品牌章节展陈 / 搜索头 -->
    <header
      class="catalog-heading"
      :class="{
        'gallery-heading': !hasFilter && !currentBrand && featured.length,
        'brand-chapter-heading': !hasFilter && currentBrand && !currentModel,
      }"
    >
      <div class="heading-copy">
        <template v-if="!hasFilter && !currentBrand && monograph">
          <div class="book-title-row">
            <button
              v-if="monograph.coverPage"
              type="button"
              class="book-cover-thumb"
              aria-label="查看原书封面与目录"
              @click="openBookCoverReader"
            >
              <img :src="monograph.coverPage.url" alt="《磁带·随身听 完全收藏手册》封面">
            </button>
            <div class="book-title-meta">
              <p class="book-kicker">{{ monograph.bookSubtitle }}</p>
              <h2 id="cassette-catalog-title" ref="heading" tabindex="-1">{{ monograph.bookTitle }}</h2>
              <p class="book-lead">按原书脉络收录全球经典磁带厂牌传记、IEC 带型工艺、年代演进与个人藏品进度。</p>
            </div>
          </div>
        </template>
        <template v-else-if="!hasFilter && currentBrand && !currentModel">
          <p class="book-kicker">
            BRAND CHAPTER
            <template v-if="currentBrandChapter?.printedPage"> · 原书 {{ currentBrandChapter.printedPage }}</template>
          </p>
          <h2 id="cassette-catalog-title" ref="heading" tabindex="-1">{{ currentBrand.brand }}</h2>
          <p class="chapter-stats">
            {{ currentBrand.models.length }} 组型号 · {{ currentBrand.referenceCount }} 条版次
            <span v-if="ownedCountForBrand(currentBrand.brand)" class="owned-inline-pill">你已收藏 {{ ownedCountForBrand(currentBrand.brand) }} 盘</span>
          </p>
          <p v-if="currentBrandChapter?.summary" class="chapter-summary">{{ currentBrandChapter.summary }}</p>
          <div v-if="currentBrandChapter" class="chapter-actions">
            <button v-if="currentBrandChapter.body" type="button" class="chapter-pill primary" @click="openBrandIntroReader(currentBrandChapter)">
              阅读品牌传记
            </button>
            <button v-if="currentBrandChapter.chronologyPages.length" type="button" class="chapter-pill" @click="openBrandChronologyReader(currentBrandChapter)">
              查看原书年代总表 ({{ currentBrandChapter.chronologyPages.map(p => p.printedPage ? `p.${p.printedPage}` : '').filter(Boolean).join('–') }})
            </button>
            <button
              v-if="currentBrandChapter.featureArticle"
              type="button"
              class="chapter-pill"
              @click="openEssayReader(currentBrandChapter.featureArticle, `${currentBrand.brand} 传奇旗舰专题`)"
            >
              旗舰专题 · {{ currentBrandChapter.featureArticle.title }}
            </button>
          </div>
        </template>
        <template v-else>
          <h2 id="cassette-catalog-title" ref="heading" tabindex="-1">{{ hasFilter ? '磁带资料搜索' : currentModel ? currentModel.model : currentBrand ? currentBrand.brand : '磁带图鉴' }}</h2>
          <p v-if="hasFilter">找到 <b>{{ filtered.length }}</b> 条资料</p>
          <p v-else-if="currentModel">{{ currentModel.brand }} · {{ iecLabel(currentModel.iec) }} · {{ currentModel.items.length }} 个版次</p>
          <p v-else-if="currentBrand">{{ currentBrand.models.length }} 组型号 · {{ currentBrand.referenceCount }} 条资料</p>
        </template>

        <dl v-if="!hasFilter && !currentBrand && items.length" class="catalog-counts">
          <div><dt>品牌</dt><dd>{{ groups.length }}</dd></div>
          <div><dt>典藏版次</dt><dd>{{ items.length }}</dd></div>
          <div v-if="ownershipIndex.totalTapes > 0"><dt>你已收藏</dt><dd class="accent-num">{{ ownershipIndex.totalTapes }} 盘</dd></div>
          <div v-else><dt>已有主图</dt><dd>{{ items.length - missingPrimaryCount }}</dd></div>
        </dl>

        <div v-if="!hasFilter && !currentBrand && monograph" class="hero-reading-actions">
          <button
            v-if="monograph.historyEssays[0]"
            type="button"
            class="chapter-pill primary"
            @click="openEssayReader(monograph.historyEssays[0], 'PART.1 · 磁带进化史')"
          >阅读磁带进化史 (p.002–003)</button>
          <button
            v-if="monograph.coverPage || monograph.contentsPage"
            type="button"
            class="chapter-pill"
            @click="openBookCoverReader"
          >翻阅原书封面与目录</button>
        </div>
      </div>

      <div v-if="!hasFilter && !currentBrand && featured.length" class="featured" aria-label="打开磁带资料">
        <button
          v-for="{ preview } in featured"
          :key="itemKey(preview)"
          type="button"
          class="featured-specimen"
          data-catalog-origin="featured"
          :data-catalog-reference="itemKey(preview)"
          :aria-label="`查看 ${preview.reference.brand} ${preview.reference.model} 资料`"
          @click="openDetail(preview)"
        >
          <span class="featured-image" aria-hidden="true"><CollectionReferenceImage :reference="preview.reference" /></span>
          <span class="featured-caption">{{ preview.reference.brand }} <strong>{{ preview.reference.model }}</strong></span>
        </button>
      </div>
    </header>

    <!-- 原书四类工艺图鉴 + 进化史与传奇旗舰专题（仅在顶级图鉴书页展示） -->
    <CassetteBookChapters
      v-if="!hasFilter && !currentBrand && browseMode === 'brands' && items.length"
      :monograph="monograph"
      :iec-counts="iecCounts"
      :selected-iec="iec"
      @open-essay="openEssayReader"
      @toggle-iec="toggleIecFilter"
    />

    <!-- 精简清爽的搜索与筛选栏 -->
    <form v-if="items.length || hasFilter" class="catalog-filters" aria-label="搜索全部磁带资料" @submit.prevent="offset = 0">
      <label class="query"><span>搜索图鉴</span><input v-model="query" type="search" maxlength="120" placeholder="搜索品牌、型号、版次或原书说明…"></label>
      <label><span>品牌</span><select v-model="brand"><option value="">所有品牌</option><option v-for="value in brands" :key="value" :value="value">{{ value }}</option></select></label>
      <label><span>带型</span><select v-model="iec"><option value="">所有带型</option><option v-for="value in ['I', 'II', 'III', 'IV']" :key="value" :value="value">IEC {{ value }}</option><option value="dat">DAT</option><option value="unknown">带型未知</option></select></label>
      <button
        v-if="ownershipIndex.totalTapes > 0"
        type="button"
        class="owned-filter-pill"
        :aria-pressed="onlyOwned"
        @click="onlyOwned = !onlyOwned"
      >{{ onlyOwned ? '★ 仅看已藏' : '☆ 只看已藏' }}</button>
      <button v-if="hasFilter" type="button" @click="clearFilters">清除筛选</button>
    </form>

    <!-- 浏览方式切换 + 折叠资料维护菜单 -->
    <div class="catalog-tools">
      <div v-if="items.length && !currentBrand && !hasFilter" class="views" role="group" aria-label="图鉴浏览方式">
        <button type="button" :aria-pressed="browseMode === 'brands'" @click="setBrowseMode('brands')">按品牌章节</button>
        <button type="button" :aria-pressed="browseMode === 'editions'" @click="setBrowseMode('editions')">全部版次</button>
      </div>
      <div v-else-if="!hasFilter && currentBrand && !currentModel" class="brand-controls-bar">
        <div class="views" role="group" aria-label="品牌浏览方式">
          <button type="button" :aria-pressed="brandSubView === 'models'" @click="brandSubView = 'models'">型号画廊</button>
          <button type="button" :aria-pressed="brandSubView === 'timeline'" @click="brandSubView = 'timeline'">年代演进轴</button>
        </div>
        <div class="brand-iec-pills" role="group" aria-label="按带型筛选该品牌">
          <button type="button" :aria-pressed="brandIecFilter === ''" @click="brandIecFilter = ''">全部</button>
          <button
            v-for="code in (['I', 'II', 'III', 'IV'] as const)"
            :key="code"
            v-show="(currentBrandIecCounts[code] ?? 0) > 0"
            type="button"
            :class="`pill-${code.toLowerCase()}`"
            :aria-pressed="brandIecFilter === code"
            @click="brandIecFilter = brandIecFilter === code ? '' : code"
          >IEC {{ code }} · {{ currentBrandIecCounts[code] }}</button>
        </div>
      </div>

      <details class="catalog-tools-menu">
        <summary>图鉴维护 ⋯</summary>
        <div class="catalog-actions">
          <label v-if="scopes && scopes.length > 1" class="catalog-scope"><span>资料版次</span><select :value="scope || 'current'" :disabled="loading" @change="selectScope"><option v-for="entry in scopes" :key="entry.key" :value="entry.key">{{ entry.label }} · {{ entry.count }} 条</option></select></label>
          <button type="button" :disabled="loading" @click="emit('refresh')">{{ loading ? '读取中…' : '刷新资料' }}</button>
          <button type="button" @click="emit('manage')">参考目录与版次</button>
          <button v-if="items.length || loading || error" type="button" aria-haspopup="dialog" @click="emit('importArchive')">导入完整资料 ZIP</button>
        </div>
      </details>
    </div>

    <p v-if="loading" role="status">正在读取已发布磁带资料…</p>
    <p v-if="error" class="error" role="alert">{{ error }} <button type="button" @click="emit('refresh')">重试资料</button></p>

    <!-- 视图 1：品牌书架画廊 -->
    <div v-if="!hasFilter && !currentBrand && browseMode === 'brands' && groups.length" class="catalog-grid brand-grid">
      <button v-for="{ group, preview, chapter, ownedCount } in brandCards" :key="group.brand" class="catalog-card brand-card" type="button" @click="showBrand(group.brand)">
        <span class="catalog-card-media" aria-hidden="true">
          <span v-if="chapter?.printedPage && chapter.brandKey !== 'OTHER'" class="media-badge page-chip">{{ chapter.printedPage }}</span>
          <span v-if="ownedCount > 0" class="media-badge owned-chip">已藏 {{ ownedCount }} 盘</span>
          <CollectionReferenceImage :reference="preview.reference" />
        </span>
        <span class="catalog-card-body">
          <strong>{{ group.brand }}</strong>
          <span>{{ group.models.length }} 组型号 · {{ group.referenceCount }} 条版次</span>
          <small v-if="chapter?.summary && chapter.brandKey !== 'OTHER'" class="card-excerpt">{{ chapter.summary }}</small>
        </span>
      </button>
    </div>

    <!-- 视图 2A：品牌章节内部 —— 型号画廊 -->
    <div v-else-if="!hasFilter && currentBrand && !currentModel && brandSubView === 'models'" class="catalog-grid">
      <button v-for="group in filteredBrandModels" :key="group.key" class="catalog-card" type="button" @click="showModel(group)">
        <span class="catalog-card-media" aria-hidden="true">
          <span class="media-badge iec-chip" :class="iecToneClass(group.iec)">{{ iecLabel(group.iec) }}</span>
          <span v-if="ownedCountForGroup(group) > 0" class="media-badge owned-chip">持有 {{ ownedCountForGroup(group) }} 盘</span>
          <CollectionReferenceImage :reference="groupPreview(group).reference" />
        </span>
        <span class="catalog-card-body">
          <strong>{{ group.model }}</strong>
          <span>{{ iecLabel(group.iec) }} · {{ group.items.length }} 个版次</span>
          <small v-if="group.series && group.series !== group.model">{{ group.series }}</small>
        </span>
      </button>
    </div>

    <!-- 视图 2B：品牌章节内部 —— 年代演进轴 -->
    <div v-else-if="!hasFilter && currentBrand && !currentModel && brandSubView === 'timeline'" class="timeline-sections">
      <section v-for="bucket in brandTimelineDecades" :key="bucket.decade" class="decade-group">
        <header class="decade-header">
          <h3>{{ bucket.decade }}</h3>
          <span>{{ bucket.items.length }} 个版次</span>
        </header>
        <div class="catalog-grid">
          <button
            v-for="item in bucket.items"
            :key="itemKey(item)"
            class="catalog-card"
            type="button"
            :data-catalog-reference="itemKey(item)"
            @click="openDetail(item)"
          >
            <span class="catalog-card-media" aria-hidden="true">
              <span class="media-badge iec-chip" :class="iecToneClass(item.reference.iec)">{{ iecLabel(item.reference.iec) }}</span>
              <span v-if="ownedForItem(item)" class="media-badge owned-chip">{{ ownedForItem(item)!.confirmed ? '已收藏' : '书架持有' }} · {{ ownedForItem(item)!.count }}</span>
              <CollectionReferenceImage :reference="item.reference" />
            </span>
            <span class="catalog-card-body">
              <small>{{ refBookMeta(item)?.bookYear || item.reference.edition || '年份未标' }} · {{ iecLabel(item.reference.iec) }}</small>
              <strong>{{ item.reference.model }}</strong>
              <span>{{ editionCaption(item) }}</span>
              <small v-if="refBookMeta(item)?.summary" class="card-excerpt">{{ refBookMeta(item)!.summary }}</small>
            </span>
          </button>
        </div>
      </section>
    </div>

    <!-- 视图 3：版次列表 / 搜索结果 -->
    <div v-else-if="page.length" class="catalog-grid">
      <button v-for="item in page" :key="itemKey(item)" class="catalog-card" type="button" :data-catalog-reference="itemKey(item)" @click="openDetail(item)">
        <span class="catalog-card-media" aria-hidden="true">
          <span class="media-badge iec-chip" :class="iecToneClass(item.reference.iec)">{{ iecLabel(item.reference.iec) }}</span>
          <span v-if="ownedForItem(item)" class="media-badge owned-chip">{{ ownedForItem(item)!.confirmed ? '已收藏' : '持有' }} · {{ ownedForItem(item)!.count }}</span>
          <CollectionReferenceImage :reference="item.reference" />
        </span>
        <span class="catalog-card-body">
          <small>{{ item.reference.brand }} · {{ iecLabel(item.reference.iec) }}</small>
          <strong>{{ item.reference.model }}</strong>
          <span>{{ editionCaption(item) }}</span>
          <small v-if="refBookMeta(item)?.summary" class="card-excerpt">{{ refBookMeta(item)!.summary }}</small>
          <span v-if="showOwnershipBadge(item)" class="ownership">{{ ownershipLabel(item) }}</span>
        </span>
      </button>
    </div>

    <div v-else-if="!loading && !error" class="catalog-empty">
      <h3>{{ hasFilter ? '没有符合筛选的磁带资料' : '尚未发布磁带资料' }}</h3>
      <p>{{ hasFilter ? '试试其他型号，或清除已有筛选。' : '导入磁带资料包，开始按品牌和型号浏览。购买记录可以在「我的磁带」导入。' }}</p>
      <button v-if="hasFilter" type="button" @click="clearFilters">清除筛选</button>
      <button v-else type="button" @click="emit('importArchive')">导入完整资料 ZIP</button>
    </div>

    <nav v-if="visibleRows.length > pageSize" class="catalog-pagination" aria-label="磁带资料分页">
      <button type="button" :disabled="offset === 0" @click="offset = Math.max(0, offset - pageSize); focusHeading()">上一页</button>
      <span>{{ Math.floor(offset / pageSize) + 1 }} / {{ Math.ceil(visibleRows.length / pageSize) }}</span>
      <button type="button" :disabled="offset + pageSize >= visibleRows.length" @click="offset += pageSize; focusHeading()">下一页</button>
    </nav>

    <CassetteBookReaderDialog
      :payload="readerPayload"
      @close="readerPayload = null"
      @jump-to-model="jumpFromReader"
    />
  </section>
</template>

<style scoped>
.cassette-catalog { min-width: 0; color: var(--collection-text); font-size: 13px; line-height: 1.5; }
button, input, select { min-height: 36px; padding: 7px 12px; border: 1px solid var(--collection-line); border-radius: 9px; background: var(--collection-surface); color: var(--collection-text); font: inherit; }
button { cursor: pointer; transition: border-color 160ms cubic-bezier(0.23, 1, 0.32, 1), background-color 160ms ease, transform 120ms cubic-bezier(0.23, 1, 0.32, 1); }
button:active:not(:disabled) { transform: scale(0.985); }
button:disabled { opacity: .48; cursor: default; }

.catalog-heading { margin: 14px 0 22px; }
h2 { margin: 0; font-size: clamp(25px, 3.4cqi, 38px); font-weight: 700; line-height: 1.18; letter-spacing: -.03em; scroll-margin-top: 68px; }
h3 { margin: 0; font-size: 19px; font-weight: 680; }
.heading-copy > p, .catalog-empty p { color: var(--collection-muted); }

/* 顶级画报书页头（Apple 质感 + 兼容 Suno/Classic） */
.gallery-heading {
  display: grid;
  grid-template-columns: minmax(260px, 1.05fr) minmax(0, 1.15fr);
  align-items: center;
  gap: clamp(18px, 3.6cqi, 44px);
  padding: clamp(20px, 3cqi, 34px);
  border: 1px solid var(--collection-line);
  border-radius: 18px;
  background: linear-gradient(135deg, var(--collection-surface), color-mix(in srgb, var(--collection-accent) 7%, var(--collection-surface)));
}
.book-title-row { display: flex; align-items: flex-start; gap: 16px; }
.book-cover-thumb {
  flex: 0 0 74px;
  width: 74px;
  height: 104px;
  padding: 0;
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid var(--collection-line);
  background: var(--collection-media);
  box-shadow: 0 10px 26px rgba(0, 0, 0, 0.34);
}
.book-cover-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.book-title-meta { min-width: 0; }
.book-kicker { margin: 0 0 4px; font-size: 10.5px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--collection-accent); }
.book-lead { margin: 8px 0 0; font-size: 13px; line-height: 1.65; color: var(--collection-muted); max-width: 44ch; }

/* 品牌章节展开头 */
.brand-chapter-heading {
  padding: clamp(18px, 2.8cqi, 28px);
  border: 1px solid var(--collection-line);
  border-radius: 16px;
  background: linear-gradient(135deg, var(--collection-surface), color-mix(in srgb, var(--collection-accent) 6%, var(--collection-surface)));
}
.chapter-stats { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin: 8px 0 0; font-size: 13px; color: var(--collection-muted); }
.owned-inline-pill {
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 650;
  background: color-mix(in srgb, var(--collection-accent) 16%, transparent);
  color: var(--collection-accent);
}
.chapter-summary { margin: 12px 0 0; max-width: 74ch; font-size: 13.5px; line-height: 1.75; color: var(--collection-text); opacity: 0.88; }
.chapter-actions, .hero-reading-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.chapter-pill {
  min-height: 34px;
  padding: 6px 13px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 620;
  background: var(--collection-subtle);
  border-color: var(--collection-line);
}
.chapter-pill.primary {
  background: var(--collection-accent);
  border-color: var(--collection-accent);
  color: var(--mb-on-accent, #ffffff);
}

.catalog-counts { display: flex; flex-wrap: wrap; gap: 10px 26px; margin: 18px 0 0; }
.catalog-counts > div { display: flex; flex-direction: column-reverse; }
.catalog-counts dt, .featured-caption, .catalog-card-body small { color: var(--collection-muted); font-size: 12px; }
.catalog-counts dd { margin: 0; font-size: 22px; font-variant-numeric: tabular-nums; font-weight: 680; letter-spacing: -0.02em; }
.catalog-counts dd.accent-num { color: var(--collection-accent); }

.featured { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: start; gap: clamp(8px, 1.4cqi, 16px); }
.featured button.featured-specimen {
  background: color-mix(in srgb, var(--collection-media) 65%, transparent);
  border: 1px solid var(--collection-line);
  border-radius: 13px;
  min-width: 0;
  padding: 12px 10px 11px;
  text-align: center;
}
.featured-image { display: block; height: clamp(78px, 11.5cqi, 134px); }
.featured-image :deep(.reference-image), .catalog-card-media :deep(.reference-image) { min-height: 0; height: 100%; background: transparent; }
.featured-image :deep(img), .catalog-card-media :deep(img) { filter: drop-shadow(0 6px 12px rgba(0, 0, 0, 0.28)); transition: transform 180ms cubic-bezier(0.23, 1, 0.32, 1); }
.featured-caption { display: block; margin-top: 9px; overflow-wrap: anywhere; text-align: center; line-height: 1.35; }
.featured-caption strong { display: block; color: var(--collection-text); font-weight: 660; font-size: 13px; }

.catalog-filters { display: flex; align-items: end; flex-wrap: wrap; gap: 10px; }
.catalog-filters label { flex: 1 1 110px; }
.catalog-filters .query { flex: 3 1 220px; }
label { display: grid; gap: 5px; min-width: 0; }
label > span { color: var(--collection-muted); font-size: 11.5px; font-weight: 560; }
input, select { width: 100%; min-width: 0; box-sizing: border-box; }
.owned-filter-pill { white-space: nowrap; font-size: 12px; font-weight: 620; }
.owned-filter-pill[aria-pressed="true"] {
  background: color-mix(in srgb, var(--collection-accent) 16%, var(--collection-surface));
  border-color: var(--collection-accent);
  color: var(--collection-accent);
}

.catalog-tools, .catalog-actions, .views, .catalog-breadcrumb, .catalog-pagination, .brand-controls-bar, .brand-iec-pills { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.catalog-tools { justify-content: space-between; margin: 16px 0 18px; }
.views { gap: 2px; padding: 3px; border-radius: 10px; background: var(--collection-subtle); border: 1px solid var(--collection-line); }
.views button { min-height: 30px; padding: 5px 12px; border: 0; border-radius: 7px; background: transparent; font-size: 12px; font-weight: 560; }
.views button[aria-pressed="true"] { background: var(--collection-surface); color: var(--collection-accent); box-shadow: 0 1px 4px rgba(0, 0, 0, 0.16); font-weight: 660; }

.brand-iec-pills button { min-height: 30px; padding: 4px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 620; background: var(--collection-subtle); }
.brand-iec-pills button[aria-pressed="true"] { border-color: var(--collection-accent); color: var(--collection-accent); background: color-mix(in srgb, var(--collection-accent) 14%, var(--collection-surface)); }

.catalog-tools-menu { position: relative; margin-left: auto; }
.catalog-tools-menu summary {
  list-style: none;
  cursor: pointer;
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  padding: 5px 11px;
  border-radius: 8px;
  border: 1px solid var(--collection-line);
  background: var(--collection-subtle);
  color: var(--collection-muted);
  font-size: 12px;
  font-weight: 600;
}
.catalog-tools-menu summary::-webkit-details-marker { display: none; }
.catalog-tools-menu[open] .catalog-actions {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 20;
  min-width: 220px;
  flex-direction: column;
  align-items: stretch;
  padding: 10px;
  border-radius: 12px;
  border: 1px solid var(--collection-line);
  background: var(--collection-surface);
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.42);
}
.catalog-actions button { min-height: 34px; padding: 6px 10px; border-color: transparent; background: transparent; color: var(--collection-text); text-align: left; font-size: 12.5px; }
.catalog-actions button:hover { background: var(--collection-subtle); color: var(--collection-accent); }
.catalog-scope { display: grid; gap: 4px; padding: 4px 6px 8px; border-bottom: 1px solid var(--collection-line); }
.catalog-scope select { width: 100%; }

/* Apple 封面墙级磁带标本卡片网格 */
.catalog-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(212px, 100%), 1fr)); gap: 18px; }
.catalog-card {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  min-width: 0;
  overflow: hidden;
  padding: 0;
  border: 1px solid var(--collection-line);
  border-radius: 14px;
  background: var(--collection-surface);
  text-align: left;
}
.catalog-card-media {
  position: relative;
  display: block;
  box-sizing: border-box;
  width: 100%;
  aspect-ratio: 1.68;
  padding: 16px 14px 12px;
  background: var(--collection-media);
}
.media-badge {
  position: absolute;
  top: 8px;
  z-index: 2;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.02em;
  backdrop-filter: blur(8px);
}
.iec-chip, .page-chip { left: 9px; background: rgba(18, 18, 22, 0.72); color: var(--collection-muted); border: 1px solid rgba(255, 255, 255, 0.1); }
.iec-chip.tone-i { color: #f0b27a; border-color: rgba(217, 138, 74, 0.35); }
.iec-chip.tone-ii { color: #7db4ff; border-color: rgba(59, 130, 246, 0.35); }
.iec-chip.tone-iii { color: #56dfa8; border-color: rgba(16, 185, 129, 0.35); }
.iec-chip.tone-iv { color: #f0d592; border-color: rgba(212, 175, 99, 0.42); }
.owned-chip {
  right: 9px;
  background: color-mix(in srgb, var(--collection-accent) 88%, #000000);
  color: #ffffff;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
}

.catalog-card-body { display: grid; gap: 4px; padding: 13px 15px 15px; overflow-wrap: anywhere; }
.catalog-card-body strong { font-size: 17px; font-weight: 680; line-height: 1.28; letter-spacing: -0.015em; }
.catalog-card-body > span { color: var(--collection-muted); font-size: 12px; }
.catalog-card-body .ownership { color: var(--collection-accent); font-weight: 620; margin-top: 2px; }
.card-excerpt {
  margin-top: 3px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--collection-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* 年代演进轴 */
.timeline-sections { display: grid; gap: 28px; }
.decade-header {
  display: flex;
  align-items: baseline;
  gap: 12px;
  margin-bottom: 14px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--collection-line);
}
.decade-header h3 { font-size: 21px; font-weight: 720; letter-spacing: -0.03em; color: var(--collection-text); font-variant-numeric: tabular-nums; }
.decade-header span { font-size: 12px; color: var(--collection-muted); }

.catalog-breadcrumb { margin: 6px 0 10px; color: var(--collection-muted); }
.catalog-breadcrumb button { min-height: 30px; padding: 4px 6px; border: 0; background: transparent; color: var(--collection-accent); font-weight: 600; }
.catalog-empty { padding: 40px 20px; border: 1px dashed var(--collection-line); border-radius: 14px; text-align: center; }
.catalog-pagination { justify-content: center; margin-top: 24px; }
.error { color: var(--collection-text); }
:where(button, input, select, summary):focus-visible { outline: 2px solid var(--collection-accent); outline-offset: 2px; }

@media (hover: hover) {
  .catalog-card:hover,
  .featured-specimen:hover {
    border-color: color-mix(in srgb, var(--collection-accent) 60%, var(--collection-line));
  }
  .catalog-card:hover .catalog-card-media :deep(img),
  .featured-specimen:hover .featured-image :deep(img) {
    transform: translateY(-2px) scale(1.025);
  }
}
@container (max-width: 720px) {
  .gallery-heading { grid-template-columns: 1fr; gap: 18px; }
  .catalog-counts { margin-top: 14px; gap: 14px; }
  .catalog-grid { grid-template-columns: repeat(auto-fill, minmax(min(156px, 100%), 1fr)); gap: 12px; }
  .catalog-tools-menu { margin-left: 0; }
}
</style>
