<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { CanonicalReference } from '@music-bridge/contracts'
import { cassetteAssetUrl, type CassetteReferenceAsset, type CassetteReferenceDetail } from '../../../../shared/cassette-catalog'
import CollectionReferenceImage from './CollectionReferenceImage.vue'
import { hasReferenceImage, referenceImageUrl, type PublishedCassetteReference, type ReferenceCatalogSelection } from './reference-images'

const props = defineProps<{ item: PublishedCassetteReference }>()
const emit = defineEmits<{ bookYear: [item: PublishedCassetteReference, year: string | null]; close: []; review: [selection: ReferenceCatalogSelection]; openModel: [modelId: string]; receive: [reference: CanonicalReference] }>()
const heading = ref<HTMLHeadingElement>()
const archiveDetail = shallowRef<CassetteReferenceDetail>()
const loading = ref(false), error = ref('')
const primaryAssetFailed = ref(false)
const photoDialog = ref<HTMLDialogElement>()
const enlarged = shallowRef<{ src: string; caption: string }>()
let alive = true, readGeneration = 0
const reference = computed(() => props.item.reference)
const primaryAsset = computed(() => {
  const id = reference.value.archive?.primaryAssetId
  if (!id) return
  const assets = archiveDetail.value?.assets ?? []
  return assets.find(asset => asset.origin === 'book' && asset.id === `${id}:original`)
    ?? assets.find(asset => asset.origin === 'book' && asset.id === id)
})
const primaryAssetUrl = computed(() => primaryAsset.value ? assetUrl(primaryAsset.value) : undefined)
const coverUrl = computed(() => (!primaryAssetFailed.value && primaryAssetUrl.value) || referenceImageUrl(reference.value))
const bookAssets = computed(() => {
  const id = reference.value.archive?.primaryAssetId
  return archiveDetail.value?.assets.filter(asset => asset.origin === 'book' && (!id || asset.id !== id && asset.id !== `${id}:original`)) ?? []
})
const photoAssets = computed(() => archiveDetail.value?.assets.filter(asset => asset.origin === 'real-photo-reference') ?? [])
const displayAssets = computed(() => archiveDetail.value?.assets.filter(asset => asset.origin === 'opaque-display') ?? [])
const linkedModels = computed(() => props.item.current?.matches.filter(match => match.modelId !== null) ?? [])
const matchLabel = (status: string) => status === 'confirmed' ? '已确认关联' : status === 'candidate' ? '候选关联' : '待复核关联'
const ownershipLabel = computed(() => props.item.historical
  ? props.item.current?.state === 'owned' ? `旧版关联 · 当前库存 ${props.item.current.stockCount} 盘` : props.item.current?.state === 'missing' ? '旧版已核对：明确缺少' : '旧版拥有情况未知'
  : props.item.current?.state === 'owned' ? `已确认拥有 · 库存 ${props.item.current.stockCount}` : props.item.current?.state === 'missing' ? '已核对：明确缺少' : '拥有情况未知')
function assetUrl(asset: CassetteReferenceAsset): string | undefined {
  if (!reference.value.archive) return
  try { return cassetteAssetUrl(reference.value.archive.sha256, asset.id) } catch { return }
}
async function loadDetail(): Promise<void> {
  const generation = ++readGeneration, current = reference.value
  archiveDetail.value = undefined; primaryAssetFailed.value = false; error.value = ''; loading.value = !!current.archive
  if (!current.archive) return
  try {
    const detail = await window.musicBridge.getCassetteReferenceDetail({ sha256: current.archive.sha256, referenceId: current.referenceId })
    if (alive && generation === readGeneration) {
      if (detail.referenceId !== current.referenceId) throw new Error('REFERENCE_ID_CHANGED')
      archiveDetail.value = detail
      emit('bookYear', props.item, detail.bookYearLabel)
    }
  } catch { if (alive && generation === readGeneration) error.value = '完整原书资料暂时无法读取。已发布条目与库存关联保留，请重试。' }
  finally { if (alive && generation === readGeneration) loading.value = false }
}
function review(): void { if (!props.item.historical) emit('review', { sourceId: props.item.source.id, referenceId: reference.value.referenceId, step: 'review' }) }
function enlarge(src: string | null | undefined, caption: string): void {
  if (!src) return
  enlarged.value = { src, caption }
  void nextTick(() => photoDialog.value?.showModal())
}
watch(() => props.item, () => { void loadDetail() }, { immediate: true })
onMounted(() => { void nextTick(() => { heading.value?.focus({ preventScroll: true }); heading.value?.scrollIntoView({ block: 'start', behavior: 'auto' }) }) })
onBeforeUnmount(() => { alive = false; readGeneration++ })
</script>

<template>
  <section class="cassette-detail" aria-labelledby="cassette-detail-title">
    <button class="back" type="button" @click="emit('close')">← 返回资料列表</button>
    <header class="detail-heading">
      <div><p class="eyebrow">{{ reference.brand }}<span v-if="reference.series && reference.series !== reference.model"> · {{ reference.series }}</span><span v-if="item.historical"> · 历史资料</span></p>
        <h2 id="cassette-detail-title" ref="heading" tabindex="-1">{{ reference.brand }} {{ reference.model }}</h2>
      </div>
      <div class="inventory-actions"><p>{{ ownershipLabel }}</p><p v-if="item.historical">历史目录关联只读</p>
        <div class="detail-actions"><button class="primary" type="button" @click="emit('receive', reference)">添加到我的收藏</button><button v-if="!item.historical" type="button" @click="review">关联已有库存</button></div>
      </div>
    </header>
    <div class="overview">
      <figure class="primary-image">
        <button v-if="coverUrl" type="button" class="photo-button cover" aria-label="放大原书主图" @click="enlarge(coverUrl, reference.brand + ' ' + reference.model + ' · 原书主图')">
          <img v-if="primaryAssetUrl && !primaryAssetFailed" class="primary-original" :src="primaryAssetUrl" :alt="`${reference.brand} ${reference.model} 原书主图`" @error="primaryAssetFailed = true">
          <CollectionReferenceImage v-else :reference="reference" />
          <span class="zoom-label" aria-hidden="true">放大</span>
        </button>
        <CollectionReferenceImage v-else :reference="reference" />
        <figcaption>{{ hasReferenceImage(reference) ? '原书主图' : archiveDetail?.missingPrimaryReason || '原书未收录主图' }}
          <small v-if="primaryAssetFailed">原图暂时无法读取，当前显示资料缩略图。</small>
        </figcaption>
      </figure>
      <div class="specs"><h3>磁带资料</h3>
        <dl class="metadata">
          <div><dt>品牌</dt><dd>{{ reference.brand }}</dd></div>
          <div><dt>型号</dt><dd>{{ reference.model }}</dd></div>
          <div v-if="reference.series && reference.series !== reference.model"><dt>系列</dt><dd>{{ reference.series }}</dd></div>
          <div><dt>带型</dt><dd>{{ reference.iec === 'unknown' ? '未知' : reference.iec === 'dat' ? 'DAT' : `IEC ${reference.iec}` }}</dd></div>
          <div><dt>时长</dt><dd>{{ reference.lengths.length ? `${reference.lengths.join(' / ')} 分钟` : '未收录' }}</dd></div>
          <div><dt>资料版次</dt><dd>{{ reference.edition || '未标注' }}</dd></div>
          <div v-if="reference.archive"><dt>原书年代标注</dt><dd>{{ archiveDetail ? archiveDetail.bookYearLabel ?? '原书年份未标注' : loading ? '正在读取' : '暂未读取' }}</dd></div>
          <div v-if="reference.era || !reference.archive"><dt>资料年代</dt><dd>{{ reference.era || '未知' }}</dd></div>
        </dl>
      </div>
    </div>
    <p v-if="loading" role="status">正在读取原书资料与照片…</p>
    <p v-if="error" class="error" role="alert">{{ error }} <button type="button" @click="loadDetail">重试完整资料</button></p>
    <template v-if="archiveDetail">
      <section v-if="photoAssets.length" class="detail-section" aria-label="真实照片参考">
        <h3>真实照片参考 <small>{{ photoAssets.length }} 张</small></h3>
        <div class="asset-gallery"><figure v-for="asset in photoAssets" :key="asset.id">
          <button type="button" class="photo-button" :aria-label="'放大真实照片 ' + (asset.caption || reference.model)" @click="enlarge(assetUrl(asset), asset.caption || '真实照片参考')"><img :src="assetUrl(asset)" :alt="asset.caption || reference.model + ' 真实照片参考'" loading="lazy"></button>
          <figcaption>{{ asset.caption || '真实照片参考' }}<small v-if="asset.source">照片来源 · {{ asset.source }}</small></figcaption>
        </figure></div>
      </section>
      <section v-for="(section, index) in archiveDetail.sections.filter(part => !part.technical)" :key="index" class="transcription detail-section">
        <h3>{{ section.title || '原书介绍' }}</h3><p>{{ section.text }}</p>
      </section>
      <section v-for="gallery in [{ title: '原书辅助图', items: bookAssets }, { title: '展示用素材', items: displayAssets }].filter(group => group.items.length)" :key="gallery.title" class="detail-section" :aria-label="gallery.title">
        <h3>{{ gallery.title }}</h3>
        <div class="asset-gallery"><figure v-for="asset in gallery.items" :key="asset.id">
          <button type="button" class="photo-button" :aria-label="'放大' + gallery.title + ' ' + (asset.caption || reference.model)" @click="enlarge(assetUrl(asset), asset.caption || gallery.title)"><img :src="assetUrl(asset)" :alt="asset.caption || reference.model + ' ' + gallery.title" loading="lazy"></button>
          <figcaption>{{ asset.caption || gallery.title }}<small v-if="asset.source">{{ asset.source }}</small></figcaption>
        </figure></div>
      </section>
    </template>
    <section v-else-if="!reference.archive && reference.notes" class="transcription detail-section"><h3>资料说明</h3><p>{{ reference.notes }}</p></section>
    <details class="sources">
      <summary>资料来源与版次依据</summary>
      <dl class="metadata">
        <div><dt>原书来源页</dt><dd>{{ reference.pages.join('、') || '页码未提供' }}</dd></div>
        <div><dt>资料来源</dt><dd>{{ archiveDetail?.bookTitle || item.source.title }} · {{ archiveDetail?.sourceVersion || item.source.sourceVersion }}</dd></div>
        <div><dt>参考 ID</dt><dd>{{ reference.referenceId }}</dd></div>
        <template v-if="archiveDetail"><div><dt>版次依据</dt><dd>{{ archiveDetail.editionBasis || '未提供' }}</dd></div><div><dt>时长依据</dt><dd>{{ archiveDetail.lengthsEvidence || '未提供' }}</dd></div></template>
      </dl>
      <template v-if="archiveDetail"><p v-if="archiveDetail.missingPrimaryReason">{{ archiveDetail.missingPrimaryReason }}</p>
        <p v-if="!photoAssets.length">此条目没有已归档的真实照片参考。</p>
        <section v-if="archiveDetail.unknownFields.length"><h3>仍未知的信息</h3><ul><li v-for="(field, index) in archiveDetail.unknownFields" :key="index">{{ field }}</li></ul></section>
        <details v-if="archiveDetail.sections.some(part => part.technical)"><summary>查看原始来源字段</summary><section v-for="part in archiveDetail.sections.filter(part => part.technical)" :key="part.title"><h3>{{ part.title }}</h3><pre>{{ part.text }}</pre></section></details>
      </template>
    </details>
    <section v-if="linkedModels.length" class="detail-section" aria-label="已有库存关联"><h3>已有库存关联</h3>
      <div class="detail-actions"><button v-for="match in linkedModels" :key="`${match.modelId}-${match.status}`" type="button" @click="match.modelId && emit('openModel', match.modelId)">{{ matchLabel(match.status) }} · 查看已有型号</button></div>
    </section>
    <dialog ref="photoDialog" class="photo-dialog" aria-labelledby="enlarged-photo-caption" @close="enlarged = undefined" @click.self="photoDialog?.close()">
      <template v-if="enlarged"><header><strong id="enlarged-photo-caption">{{ enlarged.caption }}</strong><button type="button" autofocus @click="photoDialog?.close()">关闭大图</button></header><img :src="enlarged.src" :alt="enlarged.caption"></template>
    </dialog>
  </section>
</template>

<style scoped>
.cassette-detail { color: var(--collection-text); font-size: 14px; line-height: 1.6; }
button { min-height: 38px; padding: 7px 13px; border: 1px solid var(--collection-line); border-radius: 8px; background: var(--collection-surface); color: var(--collection-text); font: inherit; cursor: pointer; }
.back { padding-inline: 0; border: 0; background: transparent; color: var(--collection-accent); }
.detail-heading, .detail-actions, .photo-dialog header { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.detail-heading { justify-content: space-between; gap: 16px; margin: 8px 0 22px; }
h2 { margin: 0; font-size: clamp(27px, 4cqi, 42px); line-height: 1.2; overflow-wrap: anywhere; letter-spacing: -.03em; scroll-margin-block-start: 68px; }
h3 { margin: 0 0 12px; font-size: 18px; line-height: 1.35; }
h3 small { display: inline; margin-left: 5px; color: var(--collection-muted); font-size: 12px; font-weight: 400; }
.eyebrow, .inventory-actions p, figcaption { margin: 0 0 6px; color: var(--collection-muted); font-size: 12px; }
.primary { color: var(--collection-accent); border-color: var(--collection-accent); font-weight: 650; }
.overview { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, .85fr); gap: clamp(16px, 4cqi, 42px); align-items: start; }
figure { margin: 0; min-width: 0; }
.photo-button { display: block; position: relative; width: 100%; padding: 0; overflow: hidden; border: 1px solid var(--collection-line); border-radius: 12px; background: var(--collection-media); cursor: zoom-in; }
.cover, .primary-image > :deep(.reference-image) { box-sizing: border-box; aspect-ratio: 1.55; padding: 14px; border-radius: 12px; }
.cover :deep(.reference-image), .primary-original { display: block; width: 100%; height: 100%; min-height: 0; object-fit: contain; background: transparent; }
.zoom-label { position: absolute; right: 10px; bottom: 9px; padding: 2px 7px; border-radius: 4px; background: var(--collection-surface); color: var(--collection-text); font-size: 11px; }
figcaption { margin: 6px 0 0; overflow-wrap: anywhere; }
small { display: block; overflow-wrap: anywhere; }
.metadata { margin: 0; }
.metadata > div { display: grid; grid-template-columns: minmax(70px, .6fr) minmax(0, 1.4fr); gap: 10px; padding: 7px 0; border-bottom: 1px solid var(--collection-line); }
dt { color: var(--collection-muted); } dd { margin: 0; overflow-wrap: anywhere; }
.detail-section, .sources { margin-top: 26px; }
.transcription p, pre { max-width: 72ch; white-space: pre-wrap; overflow-wrap: anywhere; }
.asset-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr)); gap: 18px; }
.asset-gallery img { display: block; width: 100%; aspect-ratio: 1.55; object-fit: contain; }
.sources { padding: 13px 16px; border: 1px solid var(--collection-line); border-radius: 9px; background: var(--collection-subtle); }
summary { cursor: pointer; font-weight: 600; }
.sources .metadata { margin-top: 12px; }
.sources section, .sources details { margin-top: 18px; }
.photo-dialog { box-sizing: border-box; width: min(92vw, 1080px); max-height: 92vh; padding: 16px; border: 1px solid var(--collection-line); border-radius: 14px; background: var(--mb-bg-base); color: var(--collection-text); }
.photo-dialog::backdrop { background: rgb(0 0 0 / .65); }
.photo-dialog header { justify-content: space-between; flex-wrap: nowrap; margin-bottom: 12px; }
.photo-dialog header strong { overflow-wrap: anywhere; }
.photo-dialog img { display: block; width: 100%; max-height: 72vh; object-fit: contain; }
:where(button, summary):focus-visible { outline: 2px solid var(--collection-accent); outline-offset: 2px; }
@container (max-width: 600px) { .overview { grid-template-columns: minmax(0, 1fr); } }
</style>
