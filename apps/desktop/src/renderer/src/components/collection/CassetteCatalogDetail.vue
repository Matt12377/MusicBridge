<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { CanonicalReference, CollectionModel } from '@music-bridge/contracts'
import {
  cassetteAssetUrl,
  type CassetteBookPageImage,
  type CassetteReferenceAsset,
  type CassetteReferenceDetail,
} from '../../../../shared/cassette-catalog'
import CollectionReferenceImage from './CollectionReferenceImage.vue'
import { hasReferenceImage, referenceImageUrl, type PublishedCassetteReference, type ReferenceCatalogSelection } from './reference-images'

const props = defineProps<{
  item: PublishedCassetteReference
  matchedOwnedModels?: readonly CollectionModel[]
  fallbackSourcePage?: CassetteBookPageImage | null
}>()

const emit = defineEmits<{
  bookYear: [item: PublishedCassetteReference, year: string | null]
  close: []
  review: [selection: ReferenceCatalogSelection]
  openModel: [modelId: string]
  receive: [reference: CanonicalReference]
}>()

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
const sourcePages = computed<readonly CassetteBookPageImage[]>(() => {
  if (archiveDetail.value?.sourcePages?.length) return archiveDetail.value.sourcePages
  return props.fallbackSourcePage ? [props.fallbackSourcePage] : []
})

const linkedModels = computed(() => props.item.current?.matches.filter(match => match.modelId !== null) ?? [])
const unmatchedOwnedModels = computed(() => {
  const linkedIds = new Set(linkedModels.value.map(m => m.modelId).filter(Boolean))
  return (props.matchedOwnedModels ?? []).filter(m => !linkedIds.has(m.id))
})
const matchLabel = (status: string) => status === 'confirmed' ? '已确认关联' : status === 'candidate' ? '候选关联' : '待复核关联'
const iecToneClass = computed(() => ['I', 'II', 'III', 'IV'].includes(reference.value.iec) ? `tone-${reference.value.iec.toLowerCase()}` : 'tone-other')
const iecDisplay = computed(() => {
  const map: Record<string, string> = {
    I: 'IEC I · Normal 铁氧体',
    II: 'IEC II · High 铬带',
    III: 'IEC III · FeCr 铁铬',
    IV: 'IEC IV · Metal 金属带',
    dat: 'DAT · 数字磁带',
  }
  return map[reference.value.iec] ?? '带型未知'
})

const ownershipLabel = computed(() => {
  if (props.item.historical) {
    return props.item.current?.state === 'owned'
      ? `旧版关联 · 当前库存 ${props.item.current.stockCount} 盘`
      : props.item.current?.state === 'missing'
        ? '旧版已核对：明确缺少'
        : '旧版拥有情况未知'
  }
  if (props.item.current?.state === 'owned') return `已确认拥有 · 库存 ${props.item.current.stockCount} 盘`
  if (props.item.current?.state === 'missing') return '已核对：明确缺少'
  if (props.matchedOwnedModels?.length) {
    const count = props.matchedOwnedModels.reduce((sum, m) => sum + m.counts.total, 0)
    return `书架持有同型号 · ${count} 盘`
  }
  return '尚未收入个人书架'
})

const SPEC_SECTION_TITLES = new Set(['磁性材料', '带壳与结构', '特性', '用途', '版次变化', '其他规格'])
// F09: 将内部编纂/校对过程用语从默认读者正文剥离，归入底部折叠「原始来源字段」
const EDITORIAL_PROCESS_NOTE_RE = /父端独立复核|独立复核本页|复核本页元数据|内部校订|建库复核|入库复核|原书扫描校对|编纂复核|人工复核本页/u

function isEditorialNoteSection(part: { title: string; text: string; technical?: boolean }): boolean {
  if (part.technical) return true
  if (part.title === '来源备注' && EDITORIAL_PROCESS_NOTE_RE.test(part.text)) return true
  return EDITORIAL_PROCESS_NOTE_RE.test(part.text)
}

const proseSections = computed(() =>
  (archiveDetail.value?.sections ?? []).filter(part => !isEditorialNoteSection(part) && !SPEC_SECTION_TITLES.has(part.title)),
)
const specSections = computed(() =>
  (archiveDetail.value?.sections ?? []).filter(part => !isEditorialNoteSection(part) && SPEC_SECTION_TITLES.has(part.title)),
)
const technicalSections = computed(() =>
  (archiveDetail.value?.sections ?? []).filter(part => isEditorialNoteSection(part)),
)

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
      <div class="heading-main">
        <p class="eyebrow">
          <span>{{ reference.brand }}</span>
          <span v-if="reference.series && reference.series !== reference.model"> · {{ reference.series }}</span>
          <span v-if="item.historical"> · 历史资料</span>
          <span class="iec-pill" :class="iecToneClass">{{ iecDisplay }}</span>
        </p>
        <h2 id="cassette-detail-title" ref="heading" tabindex="-1">{{ reference.brand }} {{ reference.model }}</h2>
      </div>
      <div class="inventory-actions">
        <p class="ownership-pill" :class="{ owned: item.current?.state === 'owned' || !!matchedOwnedModels?.length }">{{ ownershipLabel }}</p>
        <p v-if="item.historical" class="history-note">历史目录关联只读</p>
        <div class="detail-actions">
          <button class="primary" type="button" @click="emit('receive', reference)">添加到我的收藏</button>
          <button v-if="!item.historical" type="button" @click="review">关联已有库存</button>
        </div>
      </div>
    </header>

    <div class="overview">
      <figure class="primary-image">
        <button v-if="coverUrl" type="button" class="photo-button cover" aria-label="放大原书主图" @click="enlarge(coverUrl, reference.brand + ' ' + reference.model + ' · 原书主图')">
          <img v-if="primaryAssetUrl && !primaryAssetFailed" class="primary-original" :src="primaryAssetUrl" :alt="`${reference.brand} ${reference.model} 原书主图`" @error="primaryAssetFailed = true">
          <CollectionReferenceImage v-else :reference="reference" />
          <span class="zoom-label" aria-hidden="true">放大欣赏</span>
        </button>
        <CollectionReferenceImage v-else :reference="reference" />
        <figcaption class="stage-caption">
          <span>{{ hasReferenceImage(reference) ? '原书主图' : archiveDetail?.missingPrimaryReason || '原书未收录主图' }}</span>
          <small v-if="primaryAssetFailed">原图暂时无法读取，当前显示资料缩略图。</small>
          <div v-if="sourcePages.length" class="source-page-triggers">
            <button
              v-for="sp in sourcePages"
              :key="sp.pageId"
              type="button"
              class="page-scan-btn"
              @click="enlarge(sp.url, `${reference.brand} ${reference.model} · 原书扫描页 ${sp.printedPage ? 'p.' + sp.printedPage : sp.pageId}`)"
            >查看原书整页扫描{{ sp.printedPage ? ` (p.${sp.printedPage})` : '' }}</button>
          </div>
        </figcaption>
      </figure>

      <div class="specs">
        <h3>磁带档案</h3>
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

    <p v-if="loading" role="status" class="status-line">正在读取原书资料与照片…</p>
    <p v-if="error" class="error" role="alert">{{ error }} <button type="button" @click="loadDetail">重试完整资料</button></p>

    <template v-if="archiveDetail">
      <!-- 真实高清照片画廊 -->
      <section v-if="photoAssets.length" class="detail-section" aria-label="真实照片参考">
        <h3>真实照片参考 <small>{{ photoAssets.length }} 张</small></h3>
        <div class="asset-gallery"><figure v-for="asset in photoAssets" :key="asset.id">
          <button type="button" class="photo-button" :aria-label="'放大真实照片 ' + (asset.caption || reference.model)" @click="enlarge(assetUrl(asset), asset.caption || '真实照片参考')"><img :src="assetUrl(asset)" :alt="asset.caption || reference.model + ' 真实照片参考'" loading="lazy"></button>
          <figcaption>{{ asset.caption || '真实照片参考' }}<small v-if="asset.source">照片来源 · {{ asset.source }}</small></figcaption>
        </figure></div>
      </section>

      <!-- 原书导读与正文排版 -->
      <section
        v-for="(section, index) in proseSections"
        :key="`prose-${index}`"
        class="transcription detail-section"
        :class="{ 'is-summary': section.title === '资料摘要' }"
      >
        <h3>{{ section.title || '原书介绍' }}</h3>
        <p>{{ section.text }}</p>
      </section>

      <!-- 工艺与结构卡片矩阵 -->
      <section v-if="specSections.length" class="detail-section" aria-label="工艺与特性笔记">
        <h3>工艺与收藏笔记</h3>
        <div class="spec-notes-grid">
          <article v-for="(section, index) in specSections" :key="`spec-${index}`" class="spec-note-card">
            <h4>{{ section.title }}</h4>
            <p>{{ section.text }}</p>
          </article>
        </div>
      </section>

      <!-- 原书辅助图与展示素材 -->
      <section v-for="gallery in [{ title: '原书辅助图', items: bookAssets }, { title: '展示用素材', items: displayAssets }].filter(group => group.items.length)" :key="gallery.title" class="detail-section" :aria-label="gallery.title">
        <h3>{{ gallery.title }}</h3>
        <div class="asset-gallery"><figure v-for="asset in gallery.items" :key="asset.id">
          <button type="button" class="photo-button" :aria-label="'放大' + gallery.title + ' ' + (asset.caption || reference.model)" @click="enlarge(assetUrl(asset), asset.caption || gallery.title)"><img :src="assetUrl(asset)" :alt="asset.caption || reference.model + ' ' + gallery.title" loading="lazy"></button>
          <figcaption>{{ asset.caption || gallery.title }}<small v-if="asset.source">{{ asset.source }}</small></figcaption>
        </figure></div>
      </section>
    </template>
    <section v-else-if="!reference.archive && reference.notes" class="transcription detail-section"><h3>资料说明</h3><p>{{ reference.notes }}</p></section>

    <section v-if="linkedModels.length" class="detail-section" aria-label="已有库存关联">
      <h3>已有库存关联</h3>
      <div class="detail-actions">
        <button v-for="match in linkedModels" :key="`${match.modelId}-${match.status}`" type="button" @click="match.modelId && emit('openModel', match.modelId)">{{ matchLabel(match.status) }} · 查看已有型号</button>
      </div>
    </section>

    <section v-if="unmatchedOwnedModels.length" class="detail-section owned-bridge-box" aria-label="书架同型号">
      <h3>个人书架同型号</h3>
      <p class="bridge-hint">以下为你书架中同品牌同型号的磁带；点击可直接打开库存档案，或使用上方「关联已有库存」完成版次核对。</p>
      <div class="detail-actions">
        <button v-for="model in unmatchedOwnedModels" :key="model.id" type="button" class="bridge-btn" @click="emit('openModel', model.id)">
          {{ model.brand }} {{ model.name }} · {{ model.counts.total }} 盘 →
        </button>
      </div>
    </section>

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
        <details v-if="technicalSections.length"><summary>查看原始来源字段</summary><section v-for="part in technicalSections" :key="part.title"><h3>{{ part.title }}</h3><pre>{{ part.text }}</pre></section></details>
      </template>
    </details>

    <dialog ref="photoDialog" class="photo-dialog" aria-labelledby="enlarged-photo-caption" @close="enlarged = undefined" @click.self="photoDialog?.close()">
      <template v-if="enlarged"><header><strong id="enlarged-photo-caption">{{ enlarged.caption }}</strong><button type="button" autofocus @click="photoDialog?.close()">关闭大图</button></header><img :src="enlarged.src" :alt="enlarged.caption"></template>
    </dialog>
  </section>
</template>

<style scoped>
.cassette-detail { color: var(--collection-text); font-size: 14px; line-height: 1.65; }
button { min-height: 36px; padding: 7px 14px; border: 1px solid var(--collection-line); border-radius: 9px; background: var(--collection-surface); color: var(--collection-text); font: inherit; font-size: 13px; cursor: pointer; transition: border-color 160ms cubic-bezier(0.23, 1, 0.32, 1), transform 120ms ease; }
button:active { transform: scale(0.985); }
.back { padding-inline: 0; border: 0; background: transparent; color: var(--collection-accent); font-weight: 600; }
.detail-heading, .detail-actions, .photo-dialog header { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.detail-heading { justify-content: space-between; align-items: flex-end; gap: 16px; margin: 10px 0 24px; padding-bottom: 18px; border-bottom: 1px solid var(--collection-line); }
h2 { margin: 0; font-size: clamp(26px, 3.8cqi, 40px); font-weight: 720; line-height: 1.18; overflow-wrap: anywhere; letter-spacing: -.03em; scroll-margin-block-start: 68px; }
h3 { margin: 0 0 12px; font-size: 17px; font-weight: 680; line-height: 1.35; letter-spacing: -0.015em; }
h3 small { display: inline; margin-left: 6px; color: var(--collection-muted); font-size: 12px; font-weight: 400; }
.eyebrow { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin: 0 0 8px; color: var(--collection-muted); font-size: 12px; font-weight: 600; }
.iec-pill {
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  background: var(--collection-subtle);
  border: 1px solid var(--collection-line);
}
.iec-pill.tone-i { color: #f0b27a; border-color: rgba(217, 138, 74, 0.4); }
.iec-pill.tone-ii { color: #7db4ff; border-color: rgba(59, 130, 246, 0.4); }
.iec-pill.tone-iii { color: #56dfa8; border-color: rgba(16, 185, 129, 0.4); }
.iec-pill.tone-iv { color: #f0d592; border-color: rgba(212, 175, 99, 0.48); }

.inventory-actions { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
.ownership-pill {
  margin: 0;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 620;
  background: var(--collection-subtle);
  color: var(--collection-muted);
}
.ownership-pill.owned {
  background: color-mix(in srgb, var(--collection-accent) 16%, transparent);
  color: var(--collection-accent);
}
.history-note { margin: 0; font-size: 12px; color: var(--collection-muted); }
.primary { background: var(--collection-accent); color: var(--mb-on-accent, #ffffff); border-color: var(--collection-accent); font-weight: 650; }

.overview { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, .85fr); gap: clamp(18px, 3.8cqi, 42px); align-items: start; }
figure { margin: 0; min-width: 0; }
.photo-button { display: block; position: relative; width: 100%; padding: 0; overflow: hidden; border: 1px solid var(--collection-line); border-radius: 16px; background: var(--collection-media); cursor: zoom-in; }
.cover, .primary-image > :deep(.reference-image) { box-sizing: border-box; aspect-ratio: 1.55; padding: 20px; border-radius: 16px; }
.cover :deep(.reference-image), .primary-original { display: block; width: 100%; height: 100%; min-height: 0; object-fit: contain; background: transparent; filter: drop-shadow(0 12px 24px rgba(0, 0, 0, 0.34)); }
.zoom-label { position: absolute; right: 12px; bottom: 11px; padding: 3px 9px; border-radius: 999px; background: rgba(18, 18, 22, 0.72); color: #ffffff; font-size: 11px; font-weight: 600; backdrop-filter: blur(8px); }
.stage-caption { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; color: var(--collection-muted); font-size: 12px; }
.source-page-triggers { display: flex; flex-wrap: wrap; gap: 6px; }
.page-scan-btn { min-height: 30px; padding: 4px 11px; border-radius: 999px; font-size: 11.5px; font-weight: 620; background: var(--collection-subtle); color: var(--collection-accent); border-color: color-mix(in srgb, var(--collection-accent) 32%, var(--collection-line)); }

.specs {
  padding: 20px 22px;
  border: 1px solid var(--collection-line);
  border-radius: 16px;
  background: var(--collection-surface);
}
.metadata { margin: 0; }
.metadata > div { display: grid; grid-template-columns: minmax(76px, .55fr) minmax(0, 1.45fr); gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--collection-line); }
.metadata > div:last-child { border-bottom: 0; padding-bottom: 0; }
dt { color: var(--collection-muted); font-size: 12.5px; }
dd { margin: 0; overflow-wrap: anywhere; font-weight: 560; }

.detail-section, .sources { margin-top: 28px; }
.status-line { color: var(--collection-muted); font-size: 13px; margin-top: 18px; }
.transcription.is-summary {
  padding: 18px 22px;
  border-radius: 14px;
  border: 1px solid var(--collection-line);
  border-left: 3px solid var(--collection-accent);
  background: var(--collection-surface);
}
.transcription p { max-width: 74ch; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; line-height: 1.88; font-size: 14.5px; }
pre { max-width: 74ch; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }

.spec-notes-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(260px, 100%), 1fr));
  gap: 12px;
}
.spec-note-card {
  padding: 15px 17px;
  border-radius: 13px;
  border: 1px solid var(--collection-line);
  background: var(--collection-surface);
}
.spec-note-card h4 { margin: 0 0 6px; font-size: 12.5px; font-weight: 700; color: var(--collection-accent); letter-spacing: 0.02em; }
.spec-note-card p { margin: 0; font-size: 13px; line-height: 1.7; color: var(--collection-text); white-space: pre-wrap; overflow-wrap: anywhere; }

.asset-gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr)); gap: 18px; }
.asset-gallery img { display: block; width: 100%; aspect-ratio: 1.55; object-fit: contain; padding: 8px; box-sizing: border-box; }
.asset-gallery figcaption { margin-top: 7px; font-size: 12px; color: var(--collection-muted); }
small { display: block; overflow-wrap: anywhere; }

.owned-bridge-box {
  padding: 18px 20px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--collection-accent) 28%, var(--collection-line));
  background: color-mix(in srgb, var(--collection-accent) 6%, var(--collection-surface));
}
.bridge-hint { margin: 0 0 12px; font-size: 12.5px; color: var(--collection-muted); }
.bridge-btn { border-color: color-mix(in srgb, var(--collection-accent) 42%, var(--collection-line)); color: var(--collection-accent); font-weight: 620; }

.sources { padding: 14px 18px; border: 1px solid var(--collection-line); border-radius: 12px; background: var(--collection-subtle); }
summary { cursor: pointer; font-weight: 600; font-size: 13px; color: var(--collection-muted); }
.sources .metadata { margin-top: 12px; }
.sources section, .sources details { margin-top: 18px; }

.photo-dialog { box-sizing: border-box; width: min(92vw, 1120px); max-height: 92vh; padding: 18px; border: 1px solid var(--collection-line); border-radius: 16px; background: var(--collection-background, #1c1c1e); color: var(--collection-text); box-shadow: 0 32px 84px rgba(0, 0, 0, 0.65); }
.photo-dialog::backdrop { background: rgb(0 0 0 / .72); backdrop-filter: blur(10px); }
.photo-dialog header { justify-content: space-between; flex-wrap: nowrap; margin-bottom: 14px; }
.photo-dialog header strong { overflow-wrap: anywhere; font-size: 15px; }
.photo-dialog img { display: block; width: 100%; max-height: 76vh; object-fit: contain; border-radius: 8px; }
:where(button, summary):focus-visible { outline: 2px solid var(--collection-accent); outline-offset: 2px; }
@container (max-width: 680px) {
  .overview { grid-template-columns: minmax(0, 1fr); }
  .detail-heading { align-items: flex-start; }
  .inventory-actions { align-items: flex-start; }
}
</style>
