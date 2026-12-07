<script setup lang="ts">
import { inventoryCsv } from './inventory-csv'
import { collectionModelLabel } from './collection-display'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { CanonicalReference, CollectionFilter, CollectionModel, CollectionReceiveRequest } from '@music-bridge/contracts'
import { collectionPrefillForReference, loadCassetteCatalogWithBuiltin, loadHistoricalCassetteCatalogs, smartReferenceImagesForModel, type CollectionReferencePrefill, type PublishedCassetteReference, type HistoricalCassetteCatalog, type ReferenceCatalogSelection } from './reference-images'
import CollectionReferenceImage from './CollectionReferenceImage.vue'
import { useCollection } from '../../composables/useCollection'
import CollectionReceiveDialog from './CollectionReceiveDialog.vue'
import CollectionModelDetail from './CollectionModelDetail.vue'
import CollectionPhoto from './CollectionPhoto.vue'
import PhysicalMusicView from './PhysicalMusicView.vue'
import RecordingRecordsPanel from '../recording/RecordingRecordsPanel.vue'
import ReferenceCatalogPanel from './ReferenceCatalogPanel.vue'
import CassetteCatalogView from './CassetteCatalogView.vue'
import CassetteArchiveImportPanel from './CassetteArchiveImportPanel.vue'
import SpreadsheetImportPanel from './SpreadsheetImportPanel.vue'
import CollectionProgressPanel from './CollectionProgressPanel.vue'
import type { CollectionReservationEntry, CollectionReturnLocation, CollectionStartEntry, RecordingPhysicalSelection, RecordingReservationSelection } from './collection-recording-navigation'

const props = defineProps<{ returnLocation?: CollectionReturnLocation }>()
const emit = defineEmits<{ startRecording: [selection: CollectionStartEntry]; openReservation: [selection: CollectionReservationEntry] }>()

const recordPhysicalId = ref('')
type LeaveGuard = { canLeave(): boolean; leaveBlockReason(): string | null }
const recordsPanel = ref<LeaveGuard | null>(null), musicView = ref<LeaveGuard | null>(null), leaveError = ref('')
// 面板在 v-for 内，字符串 ref 会被 Vue 收集为数组；离开守卫需要唯一组件实例。
function bindMusicView(instance: unknown): void {
  musicView.value = instance && typeof instance === 'object'
    && 'canLeave' in instance && typeof instance.canLeave === 'function'
    && 'leaveBlockReason' in instance && typeof instance.leaveBlockReason === 'function'
    ? instance as LeaveGuard : null
}
function leaveBlockReason(): string | null {
  if (recordPhysicalId.value && recordsPanel.value?.canLeave() !== true) return recordsPanel.value?.leaveBlockReason() ?? '录音档案中的设备运行尚未安全收口。'
  if (musicView.value?.canLeave() === false) return musicView.value.leaveBlockReason() ?? '实体音乐库中的设备运行尚未安全收口。'
  if (selectedView.value === 'music' && !musicView.value) return '实体音乐库正在加载，请稍后再切换页面。'
  return null
}
const canLeave = (): boolean => leaveBlockReason() === null
function guardLeave(): boolean { if (canLeave()) { leaveError.value = ''; return true }; leaveError.value = leaveBlockReason()!; return false }
defineExpose({ canLeave, leaveBlockReason })
let recordOrigin: HTMLElement | undefined
function showRecords(id: string): void { if (!guardLeave()) return; recordOrigin = document.activeElement as HTMLElement; recordPhysicalId.value = id }
function closeRecords(): void { if (!guardLeave()) return; recordPhysicalId.value = ''; void nextTick(() => recordOrigin?.isConnected && recordOrigin.focus({ preventScroll: true })) }
const progressOpen = ref(false)
const progressTrigger = ref<HTMLButtonElement | HTMLButtonElement[]>()
const progressSection = ref<'progress' | 'wants'>('progress')
let progressOrigin: HTMLElement | undefined
function openProgress(section: 'progress' | 'wants' = 'progress'): void {
  if (!guardLeave()) return
  progressOrigin = document.activeElement as HTMLElement
  progressSection.value = section; progressOpen.value = true
}
function closeProgress(): void { progressOpen.value = false; void nextTick(() => focusCollectionTrigger(progressOrigin?.isConnected ? progressOrigin : progressTrigger.value)) }

const spreadsheetOpen = ref(false)
const spreadsheetTrigger = ref<HTMLButtonElement | HTMLButtonElement[]>()
function closeSpreadsheet(): void { spreadsheetOpen.value = false; void nextTick(() => focusCollectionTrigger(spreadsheetTrigger.value)) }

const exportingCsv = ref(false)
async function exportInventoryCsv(): Promise<void> {
  if (exportingCsv.value) return
  exportingCsv.value = true
  error.value = ''
  notice.value = ''
  try {
    const selectedFilter = { ...filter.value }
    const dataset = (await collectionApi.getCommandOutbox()).datasetId
    const { csv, count } = await inventoryCsv(offset => collectionApi.listCollection({ offset, limit: 100 }, selectedFilter))
    if (dataset !== (await collectionApi.getCommandOutbox()).datasetId) throw new Error('资料库已切换，请重新导出。')
    const stamp = new Date().toISOString().slice(0, 10)
    const res = await collectionApi.personalContent({ action: 'exportCsv', filename: `mousa-tapes-${stamp}.csv`, content: csv })
    if (!res.available || res.action !== 'exported') throw new Error('暂时无法导出，请检查资料库后重试。')
    if (res.exported) notice.value = `已导出 ${count} 个磁带型号到 CSV 文件。`
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '导出 CSV 失败，请稍后重试。'
  } finally {
    exportingCsv.value = false
  }
}

const referenceOpen = ref(false)
const referenceTrigger = ref<HTMLButtonElement | HTMLButtonElement[]>()
const referenceSelection = shallowRef<ReferenceCatalogSelection>()
let referenceOrigin: HTMLElement | undefined
function openReference(selection?: ReferenceCatalogSelection): void {
  if (!guardLeave()) return
  referenceOrigin = document.activeElement as HTMLElement
  referenceSelection.value = selection; referenceOpen.value = true
}
// 循环中的字符串ref可能是数组；关闭后仍回到当前页面内的原入口。
function focusCollectionTrigger(trigger: HTMLElement | HTMLElement[] | undefined): void {
  const target = Array.isArray(trigger) ? trigger.find((element: HTMLElement) => element.isConnected) : trigger
  target?.focus({ preventScroll: true })
}
function closeReference(): void { referenceOpen.value = false; referenceSelection.value = undefined; void loadReferenceImages(); void nextTick(() => focusCollectionTrigger(referenceOrigin?.isConnected ? referenceOrigin : referenceTrigger.value)) }

const archiveImportOpen = ref(false)
let archiveImportOrigin: HTMLElement | undefined
function openArchiveImport(): void { if (!guardLeave()) return; archiveImportOrigin = document.activeElement as HTMLElement; archiveImportOpen.value = true }
function closeArchiveImport(): void { archiveImportOpen.value = false; void nextTick(() => archiveImportOrigin?.isConnected && archiveImportOrigin.focus({ preventScroll: true })) }
function archiveImported(): void { catalogScope.value = 'current'; tapeView.value = 'catalog'; void loadReferenceImages() }

const inventory = useCollection()
const collectionApi = window.musicBridge
const { catalog, detail, filter, loading, saving, refreshing, error, notice, pending, blocked } = inventory
const tapeView = ref<'inventory' | 'catalog'>(props.returnLocation ? 'inventory' : 'catalog')
function selectTapeView(view: 'inventory' | 'catalog'): void { if (!blocked.value && guardLeave()) tapeView.value = view }
const inventoryView = ref<'wall' | 'inventory'>('wall')
const onlyMissingCover = ref(false)
const draggingModelId = ref<string | null>(null)
const allOwnedModels = shallowRef<readonly CollectionModel[]>([])
let ownedIndexRead = 0
async function loadAllOwnedModels(): Promise<void> {
  if (typeof collectionApi?.listCollection !== 'function') return
  const read = ++ownedIndexRead
  try {
    const items: CollectionModel[] = []
    for (let offset = 0;;) {
      const page = await collectionApi.listCollection({ offset, limit: 100 })
      if (!alive || read !== ownedIndexRead) return
      items.push(...page.items)
      offset += page.items.length
      if (offset >= page.total || !page.items.length || offset >= 1200) break
    }
    if (alive && read === ownedIndexRead) allOwnedModels.value = items
  } catch { /* 图鉴持有徽标为增强展示，读取失败时静默降级。 */ }
}
const reviewTotal = ref<number>()
let reviewRead = 0
async function loadReviewSummary(): Promise<void> {
  const read = ++reviewRead
  reviewTotal.value = undefined
  try {
    const page = await collectionApi.listCollection({ offset: 0, limit: 1 }, { stockState: 'needs-review' })
    if (alive && read === reviewRead) reviewTotal.value = page.total
  } catch { /* 汇总不可用时保留库存入口，不把未读取写成零。 */ }
}
watch(catalog, () => { void loadReviewSummary(); void loadAllOwnedModels() })
const brandSuggestions = computed(() => [...new Set([
  ...(catalog.value?.items.map(model => model.brand.trim()) ?? []),
  ...referenceImages.value.map(item => item.brand.trim()),
  filterDraft.value.brand,
].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN')))
function modelStatus(model: CollectionModel): string {
  if (!model.counts.total) return '暂无库存'
  return model.identification !== 'verified' || model.counts.unknown > 0 ? '尚待核实' : '已收藏'
}
function modelSummaryLine(model: CollectionModel): string {
  const parts: string[] = []
  if (model.year) parts.push(String(model.year))
  const blank = model.counts.sealedBlank + model.counts.openedBlank
  if (blank > 0) parts.push(`空白 ${blank}`)
  if (model.counts.recorded > 0) parts.push(`已录 ${model.counts.recorded}`)
  if (!parts.length) return model.edition || '年代待确认'
  return parts.join(' · ')
}
const modelIecTone = (model: CollectionModel) => ['I', 'II', 'III', 'IV'].includes(model.tapeType) ? `tone-${model.tapeType.toLowerCase()}` : 'tone-other'
const modelIecLabel = (model: CollectionModel) => model.format === 'dat' || model.tapeType === 'dat' ? 'DAT' : ['I', 'II', 'III', 'IV'].includes(model.tapeType) ? `IEC ${model.tapeType}` : ''
let modelOrigin: HTMLElement | undefined
function openModel(id: string): void { modelOrigin = document.activeElement as HTMLElement; tapeView.value = 'inventory'; void inventory.openModel(id) }
function closeModel(): void { inventory.closeModel(); void nextTick(() => modelOrigin?.isConnected && modelOrigin.focus({ preventScroll: true })) }
const returnLocationStale = ref(false), relocating = ref(false)
const referenceImages = shallowRef<readonly CanonicalReference[]>([])
const publishedReferences = shallowRef<readonly PublishedCassetteReference[]>([])
const historicalCatalogs = shallowRef<readonly HistoricalCassetteCatalog[]>([])
const catalogScope = ref('current'), historyLoading = ref(false), historyError = ref('')
const catalogReferences = computed(() => catalogScope.value === 'current' ? publishedReferences.value
  : historicalCatalogs.value.find(value => value.revisionId === catalogScope.value)?.items ?? [])
const catalogScopes = computed(() => [
  { key: 'current', label: '当前资料', count: publishedReferences.value.length },
  ...historicalCatalogs.value.map(value => ({ key: value.revisionId,
    label: `${publishedReferences.value.some(item => item.previousRevisionId === value.revisionId) ? '导入前资料' : '历史资料'} · 版次 ${value.revisionSequence}`,
    count: value.items.length })),
])
function selectCatalogScope(scope: string): void { if (catalogScopes.value.some(item => item.key === scope)) catalogScope.value = scope }
const referenceLoading = ref(false), referenceError = ref('')
let referenceRead = 0
function updateReferenceCandidates(current: readonly PublishedCassetteReference[], history: readonly HistoricalCassetteCatalog[]): void {
  // 浏览范围不改变库存候选池；同一旧编号优先保留其最近版本，不自动认定实物身份。
  const references = new Map<string, CanonicalReference>()
  for (const item of [...current, ...history.flatMap(value => value.items)]) {
    const key = JSON.stringify([item.reference.bookId, item.reference.referenceId])
    if (!references.has(key)) references.set(key, item.reference)
  }
  referenceImages.value = [...references.values()]
}
async function loadReferenceImages(): Promise<void> {
  const read = ++referenceRead
  referenceLoading.value = true; referenceError.value = ''; historyLoading.value = false; historyError.value = ''
  try {
    const items = await loadCassetteCatalogWithBuiltin(collectionApi, collectionApi.cassetteBook)
    if (!alive || read !== referenceRead) return
    publishedReferences.value = items; updateReferenceCandidates(items, historicalCatalogs.value)
    referenceLoading.value = false
    historyLoading.value = items.some(item => !!item.previousRevisionId || item.revisionSequence > 1)
    try {
      const history = items.length ? await loadHistoricalCassetteCatalogs(collectionApi, items) : []
      if (!alive || read !== referenceRead) return
      historicalCatalogs.value = history; updateReferenceCandidates(items, history)
      if (!catalogScopes.value.some(item => item.key === catalogScope.value)) catalogScope.value = 'current'
    } catch { if (alive && read === referenceRead) historyError.value = '旧资料暂时无法完整读取；已读取的资料和库存参考候选保留，请重试。' }
    finally { if (alive && read === referenceRead) historyLoading.value = false }
  }
  catch { if (read === referenceRead) referenceError.value = '磁带参考资料暂时无法读取；已读取的目录、库存和实物照片保留。' }
  finally { if (read === referenceRead) referenceLoading.value = false }
}
const candidatesByModel = computed(() => new Map(catalog.value?.items.map(model => [model.id, smartReferenceImagesForModel(model, referenceImages.value)])))
const referenceCandidates = (model: CollectionModel) => candidatesByModel.value.get(model.id) ?? smartReferenceImagesForModel(model, referenceImages.value)
const missingCoverCount = computed(() => (catalog.value?.items ?? []).filter(m => !m.featuredPhoto && !referenceCandidates(m).length).length)
const visibleInventoryItems = computed(() => {
  const items = catalog.value?.items ?? []
  if (!onlyMissingCover.value) return items
  return items.filter(m => !m.featuredPhoto && !referenceCandidates(m).length)
})
function onCardDragOver(modelId: string, event: DragEvent): void {
  if (blocked.value) return
  event.preventDefault()
  draggingModelId.value = modelId
}
function onCardDragLeave(modelId: string): void {
  if (draggingModelId.value === modelId) draggingModelId.value = null
}
function onCardDrop(modelId: string, event: DragEvent): void {
  event.preventDefault()
  draggingModelId.value = null
  if (blocked.value) return
  const file = event.dataTransfer?.files?.[0]
  if (file) void inventory.addPhotoFromFile(file, modelId)
}
let restoreEpoch = 0, userFocusEpoch = 0, alive = true
function noteUserFocusAction(): void { userFocusEpoch++ }
onMounted(() => {
  document.addEventListener('pointerdown', noteUserFocusAction, true)
  document.addEventListener('keydown', noteUserFocusAction, true)
  void loadReferenceImages(); void loadAllOwnedModels(); void restorePhysicalLocation()
})
onBeforeUnmount(() => {
  referenceRead++; reviewRead++; ownedIndexRead++; restoreEpoch++; alive = false
  document.removeEventListener('pointerdown', noteUserFocusAction, true)
  document.removeEventListener('keydown', noteUserFocusAction, true)
})
const filtersOpen = ref(false)
const filterDraft = ref({ query: '', brand: '', decade: '', stockState: '' as '' | NonNullable<CollectionFilter['stockState']> })
function applyFilter(): void {
  filter.value = { query: filterDraft.value.query, brand: filterDraft.value.brand,
    ...(filterDraft.value.stockState ? { stockState: filterDraft.value.stockState } : {}),
    ...(filterDraft.value.decade ? { decade: filterDraft.value.decade === 'unknown' ? 'unknown' as const : Number(filterDraft.value.decade) } : {}) }
  void inventory.load(0)
}
const hasFilter = computed(() => !!(filter.value.query || filter.value.brand || filter.value.decade || filter.value.stockState))
function clearFilter(): void { filterDraft.value = { query: '', brand: '', decade: '', stockState: '' }; applyFilter() }
function reviewInventory(): void { filtersOpen.value = true; filterDraft.value = { query: '', brand: '', decade: '', stockState: 'needs-review' }; applyFilter() }
const musicId = ref<string>()
const musicNavigation = ref(0)
function startRecording(selection: RecordingPhysicalSelection): void {
  if (!guardLeave()) return
  emit('startRecording', { ...selection, returnOffset: detail.value?.copies.offset ?? 0 })
}
function openReservation(selection: RecordingReservationSelection): void {
  if (!guardLeave()) return
  emit('openReservation', { ...selection, returnOffset: detail.value?.copies.offset ?? 0 })
}
async function restorePhysicalLocation(location = props.returnLocation): Promise<void> {
  if (!location) return
  tapeView.value = 'inventory'
  const epoch = ++restoreEpoch, focusEpoch = userFocusEpoch
  const stillCurrent = () => alive && epoch === restoreEpoch && focusEpoch === userFocusEpoch
    && props.returnLocation?.physicalId === location.physicalId && selectedView.value === 'tapes'
  await inventory.openModel(location.modelId, location.returnOffset)
  if (!stillCurrent() || detail.value?.model.id !== location.modelId || detail.value.copies.offset !== location.returnOffset) return
  if (detail.value.copies.items.some(copy => copy.physicalId === location.physicalId)) {
    await nextTick()
    if (stillCurrent() && detail.value?.model.id === location.modelId && detail.value.copies.offset === location.returnOffset) {
      returnLocationStale.value = false
      document.querySelector<HTMLElement>('[data-returned-copy="true"]')?.focus({ preventScroll: true })
    }
  } else if (!error.value) {
    returnLocationStale.value = true
    notice.value = `已返回 ${location.physicalId} 所在型号；实体分页已变化，尚未定位到这盘。`
  }
}
async function relocatePhysical(): Promise<void> {
  const physicalId = props.returnLocation?.physicalId
  if (!physicalId || relocating.value) return
  const focusEpoch = userFocusEpoch, epoch = restoreEpoch, modelId = detail.value?.model.id, offset = detail.value?.copies.offset
  relocating.value = true
  try {
    const result = await collectionApi.getCollectionCopy(physicalId)
    if (!alive || props.returnLocation?.physicalId !== physicalId || focusEpoch !== userFocusEpoch || epoch !== restoreEpoch
      || detail.value?.model.id !== modelId || detail.value?.copies.offset !== offset || selectedView.value !== 'tapes') return
    if (result.copy.physicalId !== physicalId || result.copyIndex === undefined) {
      notice.value = '单盘当前位置尚未得到确认，请稍后再试。'
      return
    }
    await restorePhysicalLocation({ physicalId, modelId: result.modelId, returnOffset: Math.floor(result.copyIndex / 20) * 20 })
  } catch { if (alive && props.returnLocation?.physicalId === physicalId) notice.value = '重新定位失败；已保留当前型号与单盘编号，请稍后重试。' }
  finally { relocating.value = false }
}
function showRecording(id: string): void { if (!guardLeave()) return; musicId.value = id; musicNavigation.value++; selectedView.value = 'music' }
function showModel(id: string): void { if (!guardLeave()) return; selectedView.value = 'tapes'; tapeView.value = 'inventory'; void inventory.openModel(id) }
const receiving = ref(false)
const receiveModel = ref<CollectionModel>()
const receivePrefill = shallowRef<CollectionReferencePrefill>()
let receiveOrigin: HTMLElement | undefined
function beginReceive(model?: CollectionModel): void { receiveOrigin = document.activeElement as HTMLElement; receivePrefill.value = undefined; receiveModel.value = model; receiving.value = true }
function beginReceiveFromReference(reference: CanonicalReference): void {
  if (blocked.value || receiving.value || !guardLeave()) return
  receiveOrigin = document.activeElement as HTMLElement
  receiveModel.value = undefined; receivePrefill.value = collectionPrefillForReference(reference); receiving.value = true
}
function closeReceive(): void { receiving.value = false; receivePrefill.value = undefined; void nextTick(() => receiveOrigin?.isConnected && receiveOrigin.focus({ preventScroll: true })) }
function finishReceive(): void { if (receivePrefill.value) notice.value = '库存已保存；资料库关联仍待单独核对，未自动确认拥有。'; closeReceive() }
async function receive(request: CollectionReceiveRequest): Promise<void> {
  if (await inventory.mutate(() => window.musicBridge.receiveCollectionStock(request))) finishReceive()
}
async function retry(): Promise<void> { if (await inventory.retry()) finishReceive() }

const selectedView = defineModel<'tapes' | 'music'>({ required: true })
const views = [
  { id: 'tapes', label: '磁带收藏' },
  { id: 'music', label: '实体音乐库' },
] as const
</script>

<template>
  <RecordingRecordsPanel v-if="recordPhysicalId" ref="recordsPanel" :physical-id="recordPhysicalId" @close="closeRecords" @changed="detail && inventory.openModel(detail.model.id)" />
  <section class="collection-view" data-component="CollectionView" aria-label="实体收藏">
    <p v-if="leaveError" role="alert">{{ leaveError }}</p>


    <div v-for="view in views" v-show="selectedView === view.id" :id="`collection-panel-${view.id}`" :key="view.id"
      class="collection-panel" role="region" :aria-label="view.label">
      <div v-if="view.id === 'tapes'" class="tapes-topbar">
        <nav class="inventory-subviews tape-subviews" aria-label="磁带资料与我的收藏">
          <button type="button" :aria-pressed="tapeView === 'catalog'" :disabled="blocked" @click="selectTapeView('catalog')">磁带图鉴</button>
          <button type="button" :aria-pressed="tapeView === 'inventory'" :disabled="blocked" @click="selectTapeView('inventory')">
            我的磁带<span v-if="catalog?.total" class="tab-count">{{ catalog.total }}</span>
          </button>
        </nav>
        <div class="tapes-topbar-actions">
          <button class="collection-add" type="button" :disabled="blocked || !catalog" @click="beginReceive()"><span aria-hidden="true">＋</span> 登记磁带</button>
          <details class="collection-tools-popover">
            <summary>藏品工具 ⋯</summary>
            <div class="tools-popover-list">
              <button ref="progressTrigger" type="button" aria-label="完成度与求购" aria-haspopup="dialog" @click="openProgress()">收藏进度 / 求购</button>
              <button ref="spreadsheetTrigger" type="button" aria-label="库存表导入" @click="spreadsheetOpen = true">导入库存表格</button>
              <button type="button" :disabled="loading || blocked || exportingCsv || !catalog" @click="exportInventoryCsv">{{ exportingCsv ? '导出中…' : '导出库存 CSV' }}</button>
              <button ref="referenceTrigger" type="button" @click="openReference()">参考目录与版次</button>
              <button type="button" aria-haspopup="dialog" @click="openArchiveImport()">导入完整资料 ZIP</button>
              <button type="button" :disabled="loading || blocked" @click="inventory.refresh()">{{ refreshing ? '刷新中…' : '刷新库存' }}</button>
            </div>
          </details>
        </div>
      </div>
      <p v-if="view.id === 'tapes' && tapeView === 'catalog' && notice" class="collection-status" role="status">{{ notice }}</p>
      <CassetteCatalogView v-if="view.id === 'tapes' && tapeView === 'catalog'" :items="catalogReferences" :owned-models="allOwnedModels" :loading="referenceLoading" :error="referenceError" :scope="catalogScope" :scopes="catalogScopes" :history-loading="historyLoading" :history-error="historyError" @select-scope="selectCatalogScope" @refresh="loadReferenceImages" @manage="openReference" @import-archive="openArchiveImport" @open-model="openModel" @receive="beginReceiveFromReference" />
      <div v-if="view.id === 'tapes' && tapeView === 'inventory'" class="inventory-feedback" aria-live="polite">
        <p v-if="error" role="alert">{{ error }} <button v-if="pending && !receiving" :disabled="saving" @click="retry">重试原操作</button><button v-else-if="!pending" :disabled="loading || blocked" @click="inventory.refresh()">刷新库存</button></p>
        <p v-else-if="notice" role="status">{{ notice }} <button v-if="returnLocationStale" type="button" :disabled="relocating || blocked" @click="relocatePhysical">重新定位这盘</button></p>
      </div>
      <div v-if="view.id === 'tapes' && tapeView === 'inventory' && detail" class="collection-actions collection-detail-actions">
        <button class="reference-entry" type="button" :disabled="loading || blocked" @click="inventory.refresh()">{{ refreshing ? '刷新中…' : '刷新库存' }}</button>
      </div>
      <CollectionModelDetail v-if="view.id === 'tapes' && tapeView === 'inventory' && detail" :detail="detail" :busy="blocked"
        :focus-physical-id="returnLocation?.physicalId" :reference-candidates="referenceCandidates(detail.model)"
        @show-records="showRecords" @show-recording="showRecording" @start-recording="startRecording" @open-reservation="openReservation" @close="closeModel" @receive="beginReceive(detail.model)" @page="inventory.openModel(detail.model.id, $event)"
        @materialize="request => inventory.mutate(() => collectionApi.materializeCollectionCopy(request))"
        @update-copy="request => inventory.mutate(() => collectionApi.updateCollectionCopy(request))"
        @add-photo="inventory.addPhoto" @drop-photo="file => inventory.addPhotoFromFile(file)" @change-photo="request => inventory.mutate(() => collectionApi.changeCollectionPhoto(request))"
        @policy="request => inventory.mutate(() => collectionApi.setCollectionPolicy(request))" />
      <PhysicalMusicView :key="musicNavigation" v-if="view.id === 'music'" :ref="bindMusicView" :requested-id="musicId" :active="selectedView === 'music'" @model="showModel" />

      <template v-if="view.id === 'tapes' && tapeView === 'inventory' && !detail">
        <header class="collection-heading">
          <div>
            <h2>我的磁带书架</h2>
            <p>已收录 {{ catalog?.total ?? 0 }} 个磁带型号；点开卡片可查阅原书档案、持有长度与每盘录音状态。</p>
          </div>
          <div v-if="reviewTotal" class="collection-actions">
            <button class="collection-review-entry" type="button" :disabled="loading" aria-label="待整理库存" title="未知库存仍计入拥有数量；整理不会自动确认版次或空白状态。" @click="reviewInventory">{{ reviewTotal }} 型号待整理 →</button>
          </div>
        </header>
        <div v-if="catalog?.total || hasFilter" class="collection-header-tools"><form class="quick-search" aria-label="搜索我的磁带" @submit.prevent="applyFilter"><label class="collection-search"><span class="filter-label">关键词</span><input v-model.trim="filterDraft.query" maxlength="120" placeholder="搜索品牌、型号、版次…"></label><button type="submit" :disabled="loading">搜索</button><button type="button" :aria-expanded="filtersOpen" aria-controls="collection-filters" @click="filtersOpen = !filtersOpen">筛选条件{{ filter.brand || filter.decade || filter.stockState ? ' · 已选' : '' }}</button><button v-if="hasFilter" type="button" :disabled="loading" @click="clearFilter">清除</button></form>
        <form v-show="filtersOpen" id="collection-filters" class="inventory-filters" aria-label="筛选磁带收藏" @submit.prevent="applyFilter">
          <label class="brand-filter"><span class="filter-label">品牌</span><input v-model.trim="filterDraft.brand" list="collection-brand-options" maxlength="120" placeholder="所有品牌"><datalist id="collection-brand-options"><option v-for="brand in brandSuggestions" :key="brand" :value="brand" /></datalist></label>
          <label><span class="filter-label">年代</span><select v-model="filterDraft.decade" @change="applyFilter"><option value="">所有年代</option><option value="unknown">年代待确认</option><option v-for="decade in [1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020, 2030]" :key="decade" :value="String(decade)">{{ decade }} 年代</option></select></label>
          <label class="state-filter"><span class="filter-label">收藏状态</span><select v-model="filterDraft.stockState" @change="applyFilter"><option value="">全部收藏状态</option><option value="identified">版次已确认</option><option value="needs-review">信息待整理</option><option value="blank">有空白库存</option><option value="recorded">已录音 / 已用库存</option></select></label>
          <button type="submit" :disabled="loading">应用筛选</button>
        </form>
          </div>

        <div class="inventory-toolbar"><nav v-if="catalog?.total || hasFilter" class="inventory-subviews" aria-label="磁带收藏内容">
          <button type="button" :aria-pressed="inventoryView === 'wall'" @click="inventoryView = 'wall'">封面墙</button>
          <button type="button" :aria-pressed="inventoryView === 'inventory'" @click="inventoryView = 'inventory'">库存清册</button>
          <button v-if="missingCoverCount > 0 || onlyMissingCover" type="button" class="missing-cover-pill" :aria-pressed="onlyMissingCover" @click="onlyMissingCover = !onlyMissingCover">仅看缺图 · {{ missingCoverCount }}</button>
        </nav>

        <div class="collection-list-tools" :class="{ 'empty-tools': catalog && !catalog.total && !hasFilter }"><span v-if="catalog?.total || hasFilter">{{ hasFilter ? '筛选结果' : '已登记' }} · {{ catalog?.total ?? 0 }} 个型号 · 支持将图片直接拖到卡片上设为封面</span></div></div>
        <p v-if="loading" role="status" class="collection-status">正在读取库存…</p>
        <p v-if="referenceLoading" role="status" class="collection-status">正在读取图鉴封面…</p>
        <p v-else-if="referenceError" role="alert" class="collection-status">{{ referenceError }} <button type="button" @click="loadReferenceImages">重试参考图</button></p>

        <div v-if="visibleInventoryItems.length && inventoryView === 'wall'" class="inventory-grid">
          <article v-for="model in visibleInventoryItems" :key="model.id" class="inventory-tile" :class="{ 'is-drop-target': draggingModelId === model.id }" @dragover="onCardDragOver(model.id, $event)" @dragleave="onCardDragLeave(model.id)" @drop="onCardDrop(model.id, $event)">
            <button class="inventory-card" type="button" @click="openModel(model.id)">
              <div class="inventory-card-media" :title="model.featuredPhoto ? '实物照片' : referenceCandidates(model).length ? '书籍参考 · 版次未核' : '实物照片待添加（支持直接拖入图片）'">
                <span v-if="modelIecLabel(model)" class="shelf-badge iec" :class="modelIecTone(model)">{{ modelIecLabel(model) }}</span>
                <span v-if="model.counts.total > 0" class="shelf-badge qty">×{{ model.counts.total }}</span>
                <div v-if="model.featuredPhoto" class="inventory-card-photo"><CollectionPhoto :photo="model.featuredPhoto" :alt="`${collectionModelLabel(model)} 实物代表图`" /></div>
                <div v-else-if="referenceCandidates(model).length" class="inventory-card-photo"><CollectionReferenceImage :reference="referenceCandidates(model)[0]!" /></div>
                <div v-else class="inventory-placeholder" aria-hidden="true"><svg viewBox="0 0 240 155" fill="none"><rect x="12" y="10" width="216" height="136" rx="9" fill="var(--collection-media)" stroke="currentColor" stroke-width="2"/><rect x="35" y="34" width="170" height="75" rx="23" fill="currentColor" fill-opacity=".1" stroke="currentColor" stroke-opacity=".3"/><circle cx="94" cy="78" r="14" fill="var(--collection-surface)" stroke="currentColor" stroke-opacity=".3"/><circle cx="146" cy="78" r="14" fill="var(--collection-surface)" stroke="currentColor" stroke-opacity=".3"/><circle cx="94" cy="78" r="6" fill="currentColor"/><circle cx="146" cy="78" r="6" fill="currentColor"/><path d="M53 137l8-16h118l8 16H53Z" fill="currentColor" fill-opacity=".1" stroke="currentColor" stroke-opacity=".3"/></svg></div>
                <span v-if="draggingModelId === model.id" class="drop-cover-overlay">松开设为封面</span>
              </div>
              <div class="inventory-card-body">
                <span class="inventory-card-title">{{ collectionModelLabel(model) }}</span>
                <span class="inventory-card-top"><span class="inventory-card-year">{{ modelSummaryLine(model) }}</span><span class="inventory-card-state" :class="{ 'needs-review': modelStatus(model) === '尚待核实' }">{{ modelStatus(model) }}</span></span>
              </div>
            </button>
          </article>
        </div>
        <div v-else-if="visibleInventoryItems.length && inventoryView === 'inventory'" class="inventory-table-wrap" tabindex="0" aria-label="磁带库存表格滚动区">
          <table class="inventory-table" aria-label="磁带库存"><thead><tr><th scope="col">型号 / 版次</th><th scope="col">拥有</th><th scope="col">未开封</th><th scope="col">已拆空白</th><th scope="col">已录音 / 待登记</th><th scope="col">已预留</th><th scope="col">待整理</th></tr></thead><tbody><tr v-for="model in visibleInventoryItems" :key="model.id"><th scope="row"><button type="button" @click="openModel(model.id)">{{ collectionModelLabel(model) }}</button><small>{{ model.edition || '版次待确认' }} · {{ modelStatus(model) }}</small></th><td>{{ model.counts.total }}</td><td>{{ model.counts.sealedBlank }}</td><td>{{ model.counts.openedBlank }}</td><td>{{ model.counts.recorded }} / {{ model.counts.legacyUsed }}</td><td>{{ model.counts.reserved }}</td><td>{{ model.counts.unknown }}</td></tr></tbody></table>
        </div>
        <div v-if="catalog && !catalog.total && !loading" class="collection-empty" :class="{ 'first-inventory': !hasFilter }">
          <svg v-if="!hasFilter" class="collection-art" viewBox="0 0 220 150" fill="none" aria-hidden="true"><rect x="20" y="21" width="180" height="110" rx="12" stroke="currentColor"/><rect x="37" y="38" width="146" height="54" rx="7" stroke="currentColor"/><circle cx="66" cy="65" r="16" stroke="currentColor"/><circle cx="154" cy="65" r="16" stroke="currentColor"/><path d="M82 65h56M57 130l12-25h82l12 25" stroke="currentColor"/></svg>
          <div class="empty-copy"><h3>{{ hasFilter ? '没有符合筛选的型号' : '还没有磁带库存' }}</h3><p class="collection-description">{{ hasFilter ? '试着清除筛选，或换一个品牌、年代和收藏状态。' : '登记手上的第一盘，或先去图鉴里找到它的品牌、型号和版次。' }}</p><button v-if="hasFilter" type="button" @click="clearFilter">清除筛选</button><button v-else type="button" class="empty-browse" @click="selectTapeView('catalog')">浏览磁带图鉴 <span aria-hidden="true">→</span></button></div>
        </div>
        <nav v-if="catalog && catalog.total > catalog.limit" class="inventory-pagination" aria-label="收藏分页"><button :disabled="loading || catalog.offset === 0" @click="inventory.load(Math.max(0, catalog.offset - catalog.limit))">上一页</button><span>{{ Math.floor(catalog.offset / catalog.limit) + 1 }} / {{ Math.ceil(catalog.total / catalog.limit) }}</span><button :disabled="loading || !catalog.hasMore" @click="inventory.load(catalog.offset + catalog.limit)">下一页</button></nav>
      </template>
    </div>
    <SpreadsheetImportPanel v-if="spreadsheetOpen" @close="closeSpreadsheet" @changed="inventory.load(); detail && inventory.openModel(detail.model.id)" />
    <ReferenceCatalogPanel v-if="referenceOpen" :initial-selection="referenceSelection" @close="closeReference" />
    <CassetteArchiveImportPanel v-if="archiveImportOpen" @close="closeArchiveImport" @imported="archiveImported" />
    <CollectionProgressPanel v-if="progressOpen" :initial-section="progressSection" @close="closeProgress" />
    <CollectionReceiveDialog v-if="receiving" :model="receiveModel" :prefill="receivePrefill" :busy="saving" :error="error" :retryable="!!pending" @close="closeReceive" @save="receive" @retry="retry" />
  </section>
</template>

<style scoped>
.collection-view {
  --collection-surface: var(--mb-content-glass); --collection-media: var(--mb-frosted-control);
  --collection-subtle: var(--mb-glass-clear); --collection-line: var(--mb-glass-border);
  --collection-accent: var(--mb-accent); --collection-text: var(--mb-text-primary);
  --collection-muted: var(--mb-text-secondary); --collection-background: var(--mb-frosted-plane);
  /* 内容与磨砂层一起铺满可用宽度，卡片列数随窗口增加。 */
  box-sizing: border-box; width: 100%; min-height: 100%; min-width: 0; margin: 0;
  padding: 30px 40px 160px;
  color: var(--collection-text); background: var(--collection-background); container-type: inline-size;
  -webkit-backdrop-filter: blur(25px) saturate(1.08); backdrop-filter: blur(25px) saturate(1.08);
}
.collection-breadcrumb { margin: 0 0 28px; color: var(--collection-muted); font-size: 12px; }
.collection-panel { min-width: 0; outline-offset: 4px; }
.collection-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; margin: 20px 0 24px; }
.collection-kicker { margin: 0 0 6px; color: var(--collection-accent); font-size: 11px; font-weight: 650; letter-spacing: .15em; }
h2 { margin: 0; font-size: 28px; font-weight: 650; letter-spacing: -.035em; line-height: 1.4; }
.collection-heading p:not(.collection-kicker) { margin: 10px 0 0; color: var(--collection-muted); font-size: 13px; line-height: 1.8; }
.collection-actions { display: flex; gap: 10px; align-items: center; flex: 0 0 auto; }
.collection-header-tools { display: flex; flex-direction: column; align-items: flex-end; gap: 12px; flex: 0 1 600px; min-width: 0; max-width: 100%; }
.collection-search { display: block; width: 100%; }
.collection-search input { box-sizing: border-box; width: 100%; min-height: 42px; padding: 10px 14px; border: 1px solid var(--collection-line); border-radius: 9px; background: var(--collection-surface); color: var(--collection-text); font: inherit; font-size: 13px; }
.collection-search input::placeholder { color: var(--collection-muted); }
.collection-view button { font: inherit; cursor: pointer; }
.collection-view button:disabled { opacity: .5; cursor: not-allowed; }
.collection-view .reference-entry, .inventory-filters button, .inventory-feedback button, .inventory-pagination button, .collection-empty button {
  min-height: 38px; padding: 8px 12px; border: 1px solid var(--collection-line); border-radius: 8px; color: var(--collection-text); background: var(--collection-surface); font-size: 12px;
}
.collection-view .collection-add { min-height: 44px; padding: 9px 15px; border: 1px solid var(--collection-accent); border-radius: 9px; color: var(--mb-on-accent); background: var(--collection-accent); font-size: 13px; font-weight: 650; }
.collection-add:hover:not(:disabled) { background: var(--mb-accent-hover); }
.inventory-subviews { display: flex; align-items: center; gap: 4px; padding: 4px; margin-bottom: 18px; border-radius: 10px; background: var(--collection-subtle); }
.inventory-subviews button { min-height: 34px; padding: 7px 13px; border: 0; border-radius: 7px; background: transparent; color: var(--collection-text); font-size: 12px; }
.inventory-subviews button[aria-pressed='true'] { color: var(--collection-accent); background: var(--collection-surface); box-shadow: 0 2px 6px #17392e0a; font-weight: 650; }
.inventory-filters { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; width: 100%; gap: 8px; margin: 0; }
.inventory-filters label { display: block; min-width: 0; flex: 1 1 110px; }
.inventory-filters .brand-filter { flex-basis: 120px; }
.inventory-filters .state-filter { flex-basis: 150px; }
.filter-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.inventory-filters input, .inventory-filters select { box-sizing: border-box; width: 100%; min-width: 0; min-height: 42px; padding: 9px 11px; border: 1px solid var(--collection-line); border-radius: 7px; background: var(--collection-surface); color: var(--collection-text); font: inherit; font-size: 13px; }
.inventory-filters input::placeholder { color: var(--collection-muted); }
.inventory-filters button { flex-shrink: 0; }
.collection-list-tools { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 0 0 14px; font-size: 12px; color: var(--collection-muted); }
.collection-list-tools .reference-entry { min-height: 30px; padding-block: 5px; background: transparent; }
.collection-list-actions { display: flex; align-items: center; justify-content: flex-end; gap: 18px; flex-wrap: wrap; }
.collection-view .collection-review-entry { min-height: 30px; padding: 5px 0; border: 0; background: transparent; color: var(--collection-accent); font-size: 12px; }
.collection-review-entry:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 3px; }
.inventory-feedback { font-size: 13px; line-height: 1.8; }.inventory-feedback p { margin: 12px 0; }
.collection-status { margin: 0 0 14px; color: var(--collection-muted); font-size: 12px; line-height: 1.7; }
.inventory-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr)); gap: 28px; }
.inventory-tile { position: relative; min-width: 0; min-height: 0; border: 1px solid var(--collection-line); border-radius: 13px; background: var(--collection-surface); overflow: hidden; }
.inventory-tile:hover { border-color: var(--collection-accent); }
.collection-view .inventory-card { display: flex; flex-direction: column; width: 100%; min-width: 0; height: 100%; padding: 0; border: 0; border-radius: 0; background: transparent; color: var(--collection-text); box-shadow: none; text-align: left; }
.inventory-card-media { position: relative; width: 100%; aspect-ratio: 8 / 5; flex: 0 0 auto; min-height: 0; overflow: hidden; background: var(--collection-media); }
.collection-view .inventory-card-photo { position: absolute; inset: 0; box-sizing: border-box; width: 100%; height: 100%; padding: 0; background: var(--collection-media); }
/* 图片区统一为接近横版参考图的 8:5，减少上下留白；竖图仍完整缩放。 */
.inventory-card-photo :deep(.collection-photo), .inventory-card-photo :deep(.reference-image) { height: 100%; min-height: 0; background: transparent; }
.inventory-card-photo :deep(img) { width: 100%; height: 100%; object-fit: contain; }
.inventory-placeholder { display: flex; align-items: center; justify-content: center; height: 100%; min-height: 0; color: var(--collection-muted); }
.inventory-placeholder svg { width: 235px; max-width: 82%; height: 100%; filter: drop-shadow(0 5px 5px #20352e0b); }
.inventory-missing-photo { position: absolute; top: 9px; left: 9px; padding: 2px 5px; border-radius: 3px; background: var(--collection-surface); color: var(--collection-muted); font-size: 10px; }
.inventory-photo-source { position: absolute; right: 9px; bottom: 7px; max-width: calc(100% - 18px); padding: 2px 5px; border-radius: 3px; background: var(--collection-surface); color: var(--collection-muted); font-size: 10px; overflow-wrap: anywhere; }
.inventory-card-body { display: flex; flex-direction: column; flex: 0 0 64px; justify-content: space-between; min-height: 0; overflow: hidden; gap: 6px; width: 100%; box-sizing: border-box; padding: 9px 12px; }
.inventory-card-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.inventory-card-year { font-size: 12px; color: var(--collection-muted); }
.inventory-card-state { flex-shrink: 0; padding: 3px 7px; border-radius: 4px; font-size: 10px; line-height: 1.3; background: var(--mb-accent-soft); color: var(--collection-accent); }
.inventory-card-state.needs-review { background: var(--collection-subtle); color: var(--collection-muted); }
.collection-view .inventory-card-title { padding: 0; font-size: 16px; font-weight: 650; line-height: 1.4; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden; }
.inventory-table-wrap { max-width: 100%; overflow-x: auto; border: 1px solid var(--collection-line); border-radius: 10px; background: var(--collection-surface); }
.inventory-table { width: 100%; min-width: 700px; border-collapse: collapse; font-size: 12px; }
.inventory-table th, .inventory-table td { padding: 15px 12px; text-align: left; border-bottom: 1px solid var(--collection-line); font-variant-numeric: tabular-nums; }
.inventory-table thead { background: var(--collection-subtle); }.inventory-table tbody tr:last-child > * { border-bottom: 0; }.inventory-table tbody th { min-width: 190px; max-width: 310px; }
.inventory-table button { padding: 0; background: transparent; border: 0; color: var(--collection-accent); text-align: left; overflow-wrap: anywhere; font-size: 13px; font-weight: 650; }
.inventory-table small { display: block; margin-top: 6px; color: var(--collection-muted); font-weight: 400; overflow-wrap: anywhere; }
.collection-view .collection-empty { display: flex; min-height: 310px; padding: 32px; align-items: center; justify-content: center; flex-direction: column; border: 1px dashed var(--collection-line); border-radius: 12px; background: var(--collection-surface); box-shadow: none; text-align: center; }
.collection-art { width: 170px; height: 116px; margin-bottom: 20px; color: var(--collection-muted); opacity: .65; }
h3 { margin: 0; font-size: 19px; font-weight: 650; }.collection-description { max-width: 390px; margin: 12px 0 18px; color: var(--collection-muted); font-size: 13px; line-height: 1.8; }
.inventory-pagination { display: flex; justify-content: center; align-items: center; gap: 20px; margin-top: 22px; font-size: 13px; }
.collection-view :is(button, input, select, textarea, summary):focus-visible, .collection-panel:focus-visible, .inventory-table-wrap:focus-visible { outline: 2px solid var(--collection-accent); outline-offset: 3px; }
.inventory-card:focus-visible { outline-offset: -4px !important; }
@media (max-width: 900px) { .collection-view { padding: 22px 20px 160px; }.collection-heading { flex-wrap: wrap; }.collection-actions { flex-wrap: wrap; }.collection-heading h2 { font-size: 25px; } }
@container (max-width: 820px) { .inventory-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; }.collection-heading { flex-wrap: wrap; }.collection-header-tools { flex: 1 1 100%; }.collection-search { min-width: 0; }.inventory-filters { flex-wrap: wrap; }.inventory-filters label { flex: 1 1 120px; } }
@container (max-width: 480px) { .inventory-grid { grid-template-columns: minmax(0, 1fr); }.collection-header-tools { min-width: 0; flex-wrap: wrap; }.collection-search { flex-basis: 100%; }.collection-actions { margin-left: auto; }.collection-list-tools { align-items: flex-start; flex-direction: column; }.collection-list-actions { justify-content: flex-start; gap: 12px; }.inventory-subviews { flex-wrap: wrap; }.collection-breadcrumb { margin-bottom: 20px; } }
:global(.app-shell:not(.is-now-playing) .content-scroll:has(> .collection-view)) { padding-bottom: 0; }
.tape-subviews { margin:0; }
.collection-view .first-inventory { flex-direction:row; gap:clamp(12px,4vw,42px); min-height:160px; text-align:left; border:1px solid var(--collection-line); background:linear-gradient(125deg,var(--collection-surface),var(--mb-accent-soft)); }
.first-inventory .collection-art { flex:0 1 150px; width:30%; height:auto; margin:0; color:var(--collection-accent); opacity:.64; }
.first-inventory .collection-description { max-width:32em; margin:8px 0 12px; }
.collection-view .empty-browse { padding:3px 0; background:transparent; color:var(--collection-accent); border:0; font-weight:650; }
.collection-list-tools.empty-tools { justify-content:flex-start; margin:0 0 14px; }
.collection-heading { align-items:center; flex-wrap:wrap; margin: 24px 0 18px; }
.collection-heading h2 { font-size:clamp(24px, 3vw, 36px); }
.collection-heading .collection-actions { flex-wrap:wrap; }
.collection-header-tools { display:grid; grid-template-columns:minmax(160px, 1fr) minmax(300px, 1.6fr); align-items:center; padding:14px; margin:0 0 18px; box-sizing:border-box; width:100%; background:var(--collection-subtle); border:1px solid var(--collection-line); border-radius:14px; }
.tape-subviews { width:fit-content; max-width:100%; }
@container (max-width:720px) { .collection-header-tools {grid-template-columns:1fr;} .collection-actions {flex-wrap:wrap;} }
.collection-header-tools {display:block;padding:9px 11px;}
.quick-search {display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.quick-search .collection-search {flex:1 1 160px;margin:0;}
.inventory-filters {margin-top:9px;}
.inventory-toolbar {display:flex;justify-content:space-between;align-items:center;gap:8px 16px;flex-wrap:wrap;margin:0 0 16px;}
.inventory-toolbar .inventory-subviews,.inventory-toolbar .collection-list-tools {margin:0;}
.inventory-toolbar .collection-list-tools,.inventory-toolbar .collection-list-actions {gap:8px;flex-wrap:wrap;}
.inventory-toolbar .collection-list-tools {flex:1 1 auto;}
@container (max-width:540px) { .inventory-toolbar {align-items:flex-start;} }
.tapes-topbar { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:12px; margin-bottom:14px; }
.tapes-topbar-actions { display:flex; align-items:center; gap:8px; }
.tapes-topbar .collection-add { min-height:36px; padding:7px 14px; border-radius:9px; font-size:12.5px; }
.tab-count { display:inline-block; margin-left:5px; padding:1px 6px; border-radius:999px; font-size:11px; background:var(--collection-subtle); color:var(--collection-muted); font-variant-numeric:tabular-nums; }
.collection-tools-popover { position:relative; }
.collection-tools-popover summary { list-style:none; cursor:pointer; min-height:36px; display:inline-flex; align-items:center; padding:6px 12px; border:1px solid var(--collection-line); border-radius:9px; background:var(--collection-surface); color:var(--collection-text); font-size:12.5px; font-weight:600; }
.collection-tools-popover summary::-webkit-details-marker { display:none; }
.collection-tools-popover[open] .tools-popover-list { position:absolute; right:0; top:calc(100% + 6px); z-index:25; min-width:190px; display:grid; gap:2px; padding:6px; border:1px solid var(--collection-line); border-radius:12px; background:var(--collection-surface); box-shadow:0 18px 44px rgba(0,0,0,.44); }
.tools-popover-list button { min-height:34px; padding:6px 10px; border:0; border-radius:7px; background:transparent; color:var(--collection-text); text-align:left; font-size:12.5px; }
.tools-popover-list button:hover:not(:disabled) { background:var(--collection-subtle); color:var(--collection-accent); }
.shelf-badge { position:absolute; top:8px; z-index:2; padding:2px 7px; border-radius:999px; font-size:10.5px; font-weight:700; backdrop-filter:blur(8px); }
.shelf-badge.iec { left:9px; background:rgba(18,18,22,.72); color:var(--collection-muted); border:1px solid rgba(255,255,255,.1); }
.shelf-badge.iec.tone-i { color:#f0b27a; border-color:rgba(217,138,74,.38); }
.shelf-badge.iec.tone-ii { color:#7db4ff; border-color:rgba(59,130,246,.38); }
.shelf-badge.iec.tone-iii { color:#56dfa8; border-color:rgba(16,185,129,.38); }
.shelf-badge.iec.tone-iv { color:#f0d592; border-color:rgba(212,175,99,.45); }
.shelf-badge.qty { right:9px; background:color-mix(in srgb,var(--collection-accent) 88%,#000); color:#fff; font-variant-numeric:tabular-nums; }
.inventory-card-photo :deep(img) { padding:10px; box-sizing:border-box; filter:drop-shadow(0 6px 12px rgba(0,0,0,.26)); transition:transform 180ms cubic-bezier(.23,1,.32,1); }
.inventory-tile { border-radius:14px; transition:border-color 160ms cubic-bezier(.23,1,.32,1), transform 140ms ease; }
.inventory-tile:hover .inventory-card-photo :deep(img) { transform:translateY(-2px) scale(1.025); }
.inventory-tile.is-drop-target .inventory-card { border-color:var(--collection-accent); box-shadow:0 0 0 2px color-mix(in srgb,var(--collection-accent) 40%,transparent); }
.drop-cover-overlay { position:absolute; inset:0; z-index:4; display:grid; place-items:center; background:rgba(16,16,20,.72); color:#fff; font-size:13px; font-weight:700; backdrop-filter:blur(4px); }
.missing-cover-pill[aria-pressed='true'] { border-color:var(--collection-accent); color:var(--collection-accent); background:color-mix(in srgb,var(--collection-accent) 14%,transparent); }
</style>
