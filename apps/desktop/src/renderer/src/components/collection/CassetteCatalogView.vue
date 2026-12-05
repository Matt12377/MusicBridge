<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { CanonicalReference } from '@music-bridge/contracts'
import CollectionReferenceImage from './CollectionReferenceImage.vue'
import CassetteCatalogDetail from './CassetteCatalogDetail.vue'
import { cassetteEditionCaption, cassetteModelGroupKey, filterCassetteCatalog, groupCassetteCatalog, hasReferenceImage, type CassetteCatalogBrandGroup, type CassetteCatalogModelGroup, type PublishedCassetteReference, type ReferenceCatalogSelection } from './reference-images'

const props = defineProps<{ items: readonly PublishedCassetteReference[]; loading: boolean; error: string; scope?: string;
  scopes?: readonly { key: string; label: string; count: number }[]; historyLoading?: boolean; historyError?: string }>()
const emit = defineEmits<{ refresh: []; importArchive: []; selectScope: [scope: string]; manage: [selection?: ReferenceCatalogSelection]; openModel: [modelId: string]; receive: [reference: CanonicalReference] }>()
const query = ref(''), brand = ref(''), iec = ref(''), offset = ref(0), selectedKey = ref('')
const selectedBrand = ref(''), selectedModelKey = ref('')
const browseMode = ref<'brands' | 'editions'>('brands')
const heading = ref<HTMLHeadingElement>()
const pageSize = 48
const itemKey = (item: PublishedCassetteReference) => `${item.revisionId}/${item.reference.referenceId}`
const bookYears = ref(new Map<string, string | null>())
function rememberBookYear(item: PublishedCassetteReference, year: string | null): void {
  bookYears.value.set(itemKey(item), year)
}
function editionCaption(item: PublishedCassetteReference): string {
  return cassetteEditionCaption(item.reference, bookYears.value.get(itemKey(item)))
}
const brands = computed(() => [...new Set(props.items.map(item => item.reference.brand))].sort((a, b) => a.localeCompare(b, 'zh-CN')))
const filtered = computed(() => filterCassetteCatalog(props.items, { query: query.value, brand: brand.value, iec: iec.value }))
const groups = computed(() => groupCassetteCatalog(props.items))
const currentBrand = computed(() => groups.value.find(group => group.brand === selectedBrand.value))
const currentModel = computed(() => currentBrand.value?.models.find(group => group.key === selectedModelKey.value))
const selected = computed(() => props.items.find(item => itemKey(item) === selectedKey.value))
const hasFilter = computed(() => !!(query.value.trim() || brand.value || iec.value))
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
  for (const model of group.models) {
    const image = model.items.find(item => hasReferenceImage(item.reference))
    if (image) return image
  }
  return group.models[0]!.items[0]!
}
const brandCards = computed(() => groups.value.map(group => ({ group, preview: brandPreview(group) })))
const featured = computed(() => brandCards.value
  .filter(card => hasReferenceImage(card.preview.reference))
  .sort((a, b) => b.group.referenceCount - a.group.referenceCount)
  .slice(0, 3))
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
function clearFilters(): void { query.value = ''; brand.value = ''; iec.value = '' }
function showBrands(): void { clearFilters(); browseMode.value = 'brands'; selectedKey.value = ''; selectedBrand.value = ''; selectedModelKey.value = ''; offset.value = 0; focusHeading() }
function setBrowseMode(mode: 'brands' | 'editions'): void { browseMode.value = mode; offset.value = 0 }
function showBrand(value: string): void { clearFilters(); selectedKey.value = ''; selectedBrand.value = value; selectedModelKey.value = ''; offset.value = 0; focusHeading() }
function showModel(group: CassetteCatalogModelGroup): void { clearFilters(); selectedKey.value = ''; selectedBrand.value = group.brand; selectedModelKey.value = group.key; offset.value = 0; focusHeading() }
const iecLabel = (value: string) => value === 'unknown' ? '带型未知' : value === 'dat' ? 'DAT' : `IEC ${value}`
const groupPreview = (group: CassetteCatalogModelGroup) => group.items.find(item => hasReferenceImage(item.reference)) ?? group.items[0]!
function ownershipLabel(item: PublishedCassetteReference): string {
  return item.historical ? item.current?.state === 'owned' ? '旧版关联 · 当前库存' : item.current?.state === 'missing' ? '旧版已核对缺少' : '旧版拥有情况未知'
    : item.current?.state === 'owned' ? `我的库存 · ${item.current.stockCount} 盘` : item.current?.state === 'missing' ? '已核对缺少' : '拥有情况未知'
}
function selectScope(event: Event): void { emit('selectScope', (event.target as HTMLSelectElement).value) }
watch(() => props.scope, () => { showBrands() })
watch([query, brand, iec], () => { offset.value = 0 })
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
  <CassetteCatalogDetail v-if="selected" :item="selected" @book-year="rememberBookYear" @close="closeDetail" @review="emit('manage', $event)" @open-model="emit('openModel', $event)" @receive="emit('receive', $event)" />
  <section v-else class="cassette-catalog" aria-labelledby="cassette-catalog-title">
    <header class="catalog-heading" :class="{ 'gallery-heading': !hasFilter && !currentBrand && featured.length }">
      <div class="heading-copy">
        <h2 id="cassette-catalog-title" ref="heading" tabindex="-1">{{ hasFilter ? '磁带资料搜索' : currentModel ? currentModel.model : currentBrand ? currentBrand.brand : '磁带图鉴' }}</h2>
        <p v-if="hasFilter">找到 <b>{{ filtered.length }}</b> 条资料</p>
        <p v-else-if="currentModel">{{ currentModel.brand }} · {{ iecLabel(currentModel.iec) }} · {{ currentModel.items.length }} 个版次</p>
        <p v-else-if="currentBrand">{{ currentBrand.models.length }} 组型号 · {{ currentBrand.referenceCount }} 条资料</p>
        <dl v-else-if="items.length" class="catalog-counts">
          <div><dt>品牌</dt><dd>{{ groups.length }}</dd></div>
          <div><dt>资料条目</dt><dd>{{ items.length }}</dd></div>
          <div><dt>已有主图</dt><dd>{{ items.length - missingPrimaryCount }}</dd></div>
        </dl>
      </div>
      <div v-if="!hasFilter && !currentBrand && featured.length" class="featured" aria-label="打开磁带资料">
        <button v-for="{ preview } in featured" :key="itemKey(preview)" type="button" data-catalog-origin="featured" :data-catalog-reference="itemKey(preview)"
          :aria-label="`查看 ${preview.reference.brand} ${preview.reference.model} 资料`" @click="openDetail(preview)">
          <span class="featured-image" aria-hidden="true"><CollectionReferenceImage :reference="preview.reference" /></span>
          <span class="featured-caption">{{ preview.reference.brand }} <strong>{{ preview.reference.model }}</strong></span>
        </button>
      </div>
    </header>

    <form v-if="items.length || hasFilter" class="catalog-filters" aria-label="搜索全部磁带资料" @submit.prevent="offset = 0">
      <label class="query"><span>搜索图鉴</span><input v-model="query" type="search" maxlength="120" placeholder="品牌、型号、版次或原书说明"></label>
      <label><span>品牌</span><select v-model="brand"><option value="">所有品牌</option><option v-for="value in brands" :key="value" :value="value">{{ value }}</option></select></label>
      <label><span>带型</span><select v-model="iec"><option value="">所有带型</option><option v-for="value in ['I', 'II', 'III', 'IV']" :key="value" :value="value">IEC {{ value }}</option><option value="dat">DAT</option><option value="unknown">带型未知</option></select></label>
      <button v-if="hasFilter" type="button" @click="clearFilters">清除筛选</button>
    </form>
    <div class="catalog-tools">
      <div v-if="items.length && !currentBrand && !hasFilter" class="views" role="group" aria-label="图鉴浏览方式">
        <button type="button" :aria-pressed="browseMode === 'brands'" @click="setBrowseMode('brands')">按品牌</button>
        <button type="button" :aria-pressed="browseMode === 'editions'" @click="setBrowseMode('editions')">全部版次</button>
      </div>
      <div class="catalog-actions">
        <label v-if="scopes && scopes.length > 1" class="catalog-scope"><span>资料版次</span><select :value="scope || 'current'" :disabled="loading" @change="selectScope"><option v-for="entry in scopes" :key="entry.key" :value="entry.key">{{ entry.label }} · {{ entry.count }} 条</option></select></label>
        <button type="button" :disabled="loading" @click="emit('refresh')">{{ loading ? '读取中…' : '刷新资料' }}</button>
        <button type="button" @click="emit('manage')">参考目录与版次</button>
        <button v-if="items.length || loading || error" type="button" aria-haspopup="dialog" @click="emit('importArchive')">导入完整资料 ZIP</button>
      </div>
    </div>
    <p v-if="loading" role="status">正在读取已发布磁带资料…</p>
    <p v-if="error" class="error" role="alert">{{ error }} <button type="button" @click="emit('refresh')">重试资料</button></p>

    <div v-if="!hasFilter && !currentBrand && browseMode === 'brands' && groups.length" class="catalog-grid brand-grid">
      <button v-for="{ group, preview } in brandCards" :key="group.brand" class="catalog-card" type="button" @click="showBrand(group.brand)">
        <span class="catalog-card-media" aria-hidden="true"><CollectionReferenceImage :reference="preview.reference" /></span>
        <span class="catalog-card-body"><strong>{{ group.brand }}</strong><span>{{ group.models.length }} 组型号 · {{ group.referenceCount }} 条资料</span></span>
      </button>
    </div>
    <div v-else-if="!hasFilter && currentBrand && !currentModel" class="catalog-grid">
      <button v-for="group in currentBrand.models" :key="group.key" class="catalog-card" type="button" @click="showModel(group)">
        <span class="catalog-card-media" aria-hidden="true"><CollectionReferenceImage :reference="groupPreview(group).reference" /></span>
        <span class="catalog-card-body"><strong>{{ group.model }}</strong><span>{{ iecLabel(group.iec) }} · {{ group.items.length }} 个版次</span><small v-if="group.series && group.series !== group.model">{{ group.series }}</small></span>
      </button>
    </div>
    <div v-else-if="page.length" class="catalog-grid">
      <button v-for="item in page" :key="itemKey(item)" class="catalog-card" type="button" :data-catalog-reference="itemKey(item)" @click="openDetail(item)">
        <span class="catalog-card-media" aria-hidden="true"><CollectionReferenceImage :reference="item.reference" /></span>
        <span class="catalog-card-body"><small>{{ item.reference.brand }} · {{ iecLabel(item.reference.iec) }}</small><strong>{{ item.reference.model }}</strong><span>{{ editionCaption(item) }}</span><span v-if="item.current && item.current.state !== 'unknown'" class="ownership">{{ ownershipLabel(item) }}</span></span>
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
  </section>
</template>

<style scoped>
.cassette-catalog { min-width: 0; color: var(--collection-text); font-size: 13px; line-height: 1.5; }
button, input, select { min-height: 38px; padding: 7px 12px; border: 1px solid var(--collection-line); border-radius: 8px; background: var(--collection-surface); color: var(--collection-text); font: inherit; }
button { cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
.catalog-heading { margin: 18px 0 22px; }
h2 { margin: 0; font-size: clamp(27px, 4cqi, 42px); line-height: 1.15; letter-spacing: -.035em; scroll-margin-top: 68px; }
h3 { margin: 0; font-size: 20px; }
.heading-copy > p, .catalog-empty p { color: var(--collection-muted); }
.gallery-heading { display: grid; grid-template-columns: minmax(150px, .85fr) minmax(0, 1.35fr); align-items: center; gap: clamp(18px, 4cqi, 48px); padding: clamp(18px, 3.4cqi, 40px); border: 1px solid var(--collection-line); border-radius: 16px; background: linear-gradient(120deg, var(--collection-surface), var(--mb-accent-soft)); }
.catalog-counts { display: flex; flex-wrap: wrap; gap: 10px 22px; margin: 20px 0 0; }
.catalog-counts > div { display: flex; flex-direction: column-reverse; }
.catalog-counts dt, .featured-caption, .catalog-card-body small { color: var(--collection-muted); font-size: 12px; }
.catalog-counts dd { margin: 0; font-size: 22px; font-variant-numeric: tabular-nums; font-weight: 640; }
.featured { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: start; gap: clamp(6px, 1.4cqi, 16px); }
.featured button { background: transparent; border: 0; min-width: 0; padding: 0; text-align: left; }
.featured-image { display: block; height: clamp(78px, 12cqi, 145px); }
.featured-image :deep(.reference-image), .catalog-card-media :deep(.reference-image) { min-height: 0; height: 100%; background: transparent; }
.featured-image :deep(img) { filter: drop-shadow(0 2px 3px rgb(0 0 0 / .16)); }
.featured-caption { display: block; margin-top: 8px; overflow-wrap: anywhere; text-align: center; line-height: 1.35; }
.featured-caption strong { color: var(--collection-text); font-weight: 600; }
.catalog-filters { display: flex; align-items: end; flex-wrap: wrap; gap: 10px; }
.catalog-filters label { flex: 1 1 105px; }
.catalog-filters .query { flex: 3 1 210px; }
label { display: grid; gap: 5px; min-width: 0; }
label > span { color: var(--collection-muted); font-size: 12px; }
input, select { width: 100%; min-width: 0; box-sizing: border-box; }
.catalog-tools, .catalog-actions, .views, .catalog-breadcrumb, .catalog-pagination { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.catalog-tools { justify-content: space-between; margin: 18px 0 16px; }
.catalog-actions { margin-left: auto; }
.catalog-actions button, .catalog-breadcrumb button { min-height: 34px; padding: 5px 8px; border-color: transparent; background: transparent; color: var(--collection-muted); }
.catalog-scope { display: flex; align-items: center; gap: 5px; }
.catalog-scope select { width: auto; max-width: 200px; }
.views { gap: 2px; padding: 3px; border-radius: 9px; background: var(--collection-media); }
.views button { min-height: 32px; border: 0; background: transparent; }
.views button[aria-pressed="true"] { background: var(--collection-surface); color: var(--collection-accent); box-shadow: 0 1px 3px rgb(0 0 0 / .13); font-weight: 650; }
.catalog-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(194px, 100%), 1fr)); gap: 16px; }
.catalog-card { display: flex; flex-direction: column; align-items: stretch; min-width: 0; overflow: hidden; padding: 0; border: 1px solid var(--collection-line); border-radius: 12px; text-align: left; }
.catalog-card-media { display: block; box-sizing: border-box; width: 100%; aspect-ratio: 1.85; padding: 12px; background: var(--collection-media); }
.catalog-card-body { display: grid; gap: 4px; padding: 13px 15px 15px; overflow-wrap: anywhere; }
.catalog-card-body strong { font-size: 19px; line-height: 1.25; }
.catalog-card-body > span { color: var(--collection-muted); font-size: 12px; }
.catalog-card-body .ownership { color: var(--collection-accent); }
.catalog-breadcrumb { margin: 9px 0; color: var(--collection-muted); }
.catalog-breadcrumb button { color: var(--collection-accent); }
.catalog-empty { padding: 36px 20px; border: 1px dashed var(--collection-line); border-radius: 12px; text-align: center; }
.catalog-pagination { justify-content: center; margin-top: 22px; }
.error { color: var(--collection-text); }
:where(button, input, select):focus-visible { outline: 2px solid var(--collection-accent); outline-offset: 2px; }
@media (hover: hover) { .catalog-card:hover { border-color: var(--collection-accent); } .featured button:hover .featured-caption, .catalog-actions button:hover { color: var(--collection-accent); } }
@media (prefers-reduced-motion: no-preference) { .catalog-card { transition: border-color 140ms ease-out; } }
@container (max-width: 620px) {
  .gallery-heading { grid-template-columns: 1fr; gap: 16px; }
  .gallery-heading .heading-copy { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
  .catalog-counts { margin: 0; gap: 12px; } .catalog-counts dd { font-size: 18px; }
  .catalog-grid { grid-template-columns: repeat(auto-fill, minmax(min(145px, 100%), 1fr)); gap: 10px; }
  .catalog-actions { margin-left: 0; } .catalog-card-media { padding: 8px; }
}
</style>
