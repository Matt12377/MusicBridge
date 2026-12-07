<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CassetteBookPageImage } from '../../../../shared/cassette-catalog'

export interface BookReaderPayload {
  eyebrow: string
  title: string
  subtitle?: string
  printedPages?: string
  body?: string
  pages: readonly CassetteBookPageImage[]
  actionLabel?: string
  actionBrand?: string
  actionModelQuery?: string
}

const props = defineProps<{ payload: BookReaderPayload | null }>()
const emit = defineEmits<{
  close: []
  jumpToModel: [target: { brand?: string; query?: string }]
}>()

const dialogRef = ref<HTMLDialogElement>()
const pageIndex = ref(0)
const zoomed = ref(false)

const currentPage = computed(() => props.payload?.pages[pageIndex.value] ?? null)
const hasBody = computed(() => Boolean(props.payload?.body?.trim()))
const paragraphs = computed(() =>
  (props.payload?.body ?? '')
    .split(/\n{2,}/u)
    .map(p => p.trim())
    .filter(Boolean),
)

watch(() => props.payload, async (next) => {
  pageIndex.value = 0
  zoomed.value = false
  if (next) {
    await nextTick()
    if (dialogRef.value && !dialogRef.value.open) {
      dialogRef.value.showModal()
    }
  } else if (dialogRef.value?.open) {
    dialogRef.value.close()
  }
}, { immediate: true })

function prevPage(): void {
  if (!props.payload?.pages.length) return
  pageIndex.value = (pageIndex.value - 1 + props.payload.pages.length) % props.payload.pages.length
}

function nextPage(): void {
  if (!props.payload?.pages.length) return
  pageIndex.value = (pageIndex.value + 1) % props.payload.pages.length
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.payload) return
  if (event.key === 'ArrowLeft') {
    event.preventDefault()
    prevPage()
  } else if (event.key === 'ArrowRight') {
    event.preventDefault()
    nextPage()
  }
}

function handleJump(): void {
  if (!props.payload) return
  const target = { brand: props.payload.actionBrand, query: props.payload.actionModelQuery }
  emit('close')
  emit('jumpToModel', target)
}

onMounted(() => { document.addEventListener('keydown', onKeydown) })
onBeforeUnmount(() => { document.removeEventListener('keydown', onKeydown) })
</script>

<template>
  <dialog
    ref="dialogRef"
    class="book-reader-dialog"
    :class="{ 'is-scan-only': !hasBody, 'is-zoomed': zoomed }"
    aria-labelledby="book-reader-title"
    @close="emit('close')"
    @click.self="dialogRef?.close()"
  >
    <div v-if="payload" class="book-reader-shell">
      <header class="book-reader-header">
        <div class="book-reader-titles">
          <p class="book-reader-eyebrow">
            <span>{{ payload.eyebrow }}</span>
            <span v-if="payload.printedPages" class="book-reader-page-badge">{{ payload.printedPages }}</span>
          </p>
          <h3 id="book-reader-title">{{ payload.title }}</h3>
          <p v-if="payload.subtitle" class="book-reader-subtitle">{{ payload.subtitle }}</p>
        </div>
        <div class="book-reader-controls">
          <button
            v-if="payload.actionLabel"
            type="button"
            class="reader-jump-btn"
            @click="handleJump"
          >{{ payload.actionLabel }}</button>
          <button
            v-if="currentPage"
            type="button"
            class="reader-ghost-btn"
            @click="zoomed = !zoomed"
          >{{ zoomed ? '适应窗口' : '放大原书扫描' }}</button>
          <button type="button" class="reader-close-btn" autofocus aria-label="关闭阅读器" @click="dialogRef?.close()">关闭</button>
        </div>
      </header>

      <div class="book-reader-body" :class="{ 'has-both': hasBody && payload.pages.length > 0 }">
        <div v-if="currentPage" class="book-reader-scan-pane">
          <div class="scan-frame" :class="{ 'is-zoomed': zoomed }" @click="zoomed = !zoomed">
            <img
              :src="currentPage.url"
              :alt="`${payload.title} 原书扫描页 ${currentPage.printedPage || currentPage.pageId}`"
            >
          </div>
          <div v-if="payload.pages.length > 1" class="scan-pager">
            <button type="button" @click="prevPage">← 上一页</button>
            <span>
              第 {{ pageIndex + 1 }} / {{ payload.pages.length }} 页
              <template v-if="currentPage.printedPage"> · 原书 p.{{ currentPage.printedPage }}</template>
            </span>
            <button type="button" @click="nextPage">下一页 →</button>
          </div>
          <p v-else-if="currentPage.printedPage" class="scan-caption">原书扫描页 · p.{{ currentPage.printedPage }}（点击图片可缩放）</p>
        </div>

        <article v-if="hasBody" class="book-reader-prose">
          <p v-for="(para, idx) in paragraphs" :key="idx">{{ para }}</p>
        </article>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
.book-reader-dialog {
  box-sizing: border-box;
  width: min(94vw, 1180px);
  max-height: 92vh;
  padding: 0;
  border: 1px solid var(--collection-line, rgba(255, 255, 255, 0.12));
  border-radius: 18px;
  background: var(--collection-background, #1c1c1e);
  color: var(--collection-text, #ffffff);
  box-shadow: 0 32px 84px rgba(0, 0, 0, 0.62);
  overflow: hidden;
}
.book-reader-dialog::backdrop {
  background: rgba(0, 0, 0, 0.72);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
}
.book-reader-shell {
  display: flex;
  flex-direction: column;
  max-height: 92vh;
}
.book-reader-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 22px 14px;
  border-bottom: 1px solid var(--collection-line, rgba(255, 255, 255, 0.08));
  background: var(--collection-surface, #262629);
}
.book-reader-titles {
  min-width: 0;
}
.book-reader-eyebrow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 4px;
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--collection-accent, #fa2d48);
}
.book-reader-page-badge {
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--collection-subtle, rgba(255, 255, 255, 0.06));
  color: var(--collection-muted, rgba(235, 235, 245, 0.65));
  letter-spacing: 0.02em;
  text-transform: none;
}
.book-reader-header h3 {
  margin: 0;
  font-size: 20px;
  font-weight: 680;
  letter-spacing: -0.02em;
  line-height: 1.3;
}
.book-reader-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--collection-muted, rgba(235, 235, 245, 0.6));
}
.book-reader-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.book-reader-controls button,
.scan-pager button {
  min-height: 34px;
  padding: 6px 12px;
  border: 1px solid var(--collection-line, rgba(255, 255, 255, 0.1));
  border-radius: 8px;
  background: var(--collection-subtle, rgba(255, 255, 255, 0.06));
  color: var(--collection-text, #ffffff);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 160ms cubic-bezier(0.23, 1, 0.32, 1), background-color 160ms cubic-bezier(0.23, 1, 0.32, 1), transform 120ms ease;
}
.book-reader-controls button:active,
.scan-pager button:active {
  transform: scale(0.97);
}
.reader-jump-btn {
  background: var(--collection-accent, #fa2d48) !important;
  border-color: var(--collection-accent, #fa2d48) !important;
  color: #ffffff !important;
}
.book-reader-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
}
.book-reader-body.has-both {
  grid-template-columns: minmax(0, 1.15fr) minmax(300px, 0.85fr);
}
.book-reader-dialog.is-zoomed .book-reader-body.has-both {
  grid-template-columns: minmax(0, 1fr);
}
.book-reader-scan-pane {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 18px 20px;
  background: var(--collection-media, #141416);
  min-height: 0;
}
.scan-frame {
  width: 100%;
  display: flex;
  justify-content: center;
  overflow: auto;
  cursor: zoom-in;
}
.scan-frame.is-zoomed {
  cursor: zoom-out;
}
.scan-frame img {
  display: block;
  max-width: 100%;
  max-height: 68vh;
  border-radius: 8px;
  object-fit: contain;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.44);
}
.scan-frame.is-zoomed img {
  max-height: none;
  width: min(100%, 1040px);
}
.scan-pager {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-top: 14px;
  font-size: 12px;
  color: var(--collection-muted, rgba(235, 235, 245, 0.65));
  font-variant-numeric: tabular-nums;
}
.scan-caption {
  margin: 10px 0 0;
  font-size: 12px;
  color: var(--collection-muted, rgba(235, 235, 245, 0.56));
}
.book-reader-prose {
  padding: 24px 28px 32px;
  overflow: auto;
  border-left: 1px solid var(--collection-line, rgba(255, 255, 255, 0.08));
  font-size: 14.5px;
  line-height: 1.9;
  letter-spacing: 0.01em;
  color: var(--collection-text, #f5f5f7);
}
.book-reader-prose p {
  margin: 0 0 16px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.book-reader-prose p:last-child {
  margin-bottom: 0;
}
@media (max-width: 820px) {
  .book-reader-header {
    flex-direction: column;
  }
  .book-reader-body.has-both {
    grid-template-columns: minmax(0, 1fr);
  }
  .book-reader-prose {
    border-left: 0;
    border-top: 1px solid var(--collection-line, rgba(255, 255, 255, 0.08));
  }
}
</style>
