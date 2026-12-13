<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { LocalAlbumFilter, LocalWorkbenchArtworkCandidate } from '@music-bridge/contracts'
import { applyArtworkRow, artworkBinding, artworkOptions, batchAlbum, batchHeader, batchRows, enumerateArtworkBatch, finishArtworkBatch, releaseBatchArtwork, saveBatchRow, startArtworkBatch, suggestedArtwork,
  type ArtworkBatchHeader, type ArtworkBatchRow, type ArtworkSuggestion, type BatchAlbum, type BatchSource, type BatchState } from '../../../composables/application/local-library-workbench/artwork-batch.js'

const props = defineProps<{ datasetId: string; rootId: string | null; selected: readonly BatchAlbum[]; filter: LocalAlbumFilter; query: string; filteredCount: number }>()
const emit = defineEmits<{ close: []; updated: [] }>()
const dialog = ref<HTMLDialogElement>(), heading = ref<HTMLElement>(), scope = ref<'selected'|'filtered'|'library'>(props.selected.length ? 'selected' : 'filtered')
const header = shallowRef<ArtworkBatchHeader>(), rows = shallowRef<ArtworkBatchRow[]>([])
const page = ref(0), limit = 10, busy = ref(false), stop = ref(false), error = ref(''), status = ref('')
const edit = shallowRef<ArtworkBatchRow>(), query = ref(''), country = ref('CN'), options = shallowRef<readonly LocalWorkbenchArtworkCandidate[]>([])
const optionMembers = ref('')
const optionSource = ref<BatchSource>('local'), optionQuery = ref(''), optionCountry = ref(''), optionFile = shallowRef<File>(), inspecting = ref(false)
const fileInput = ref<HTMLInputElement>(), returnFocus = ref<HTMLButtonElement>(), confirmDiscard = ref(false)
const stateLabels: Record<BatchState, string> = { review: '待选图', ready: '待保存', skipped: '已跳过', sending: '待核对回执', applied: '已保存', failed: '保存失败' }
const counts = computed(() => {
  const out = { review: 0, ready: 0, skipped: 0, sending: 0, applied: 0, failed: 0 }
  for (const row of rows.value) out[row.state]++
  return out
})
const lookupFailed = computed(() => rows.value.filter(row => row.lookup === 'failed').length)
const adoptableRows = computed(() => rows.value.filter(row => row.state === 'review' && (row.suggestions?.length ?? 0) > 0))
const visible = computed(() => rows.value.slice(page.value * limit, (page.value + 1) * limit))
let alive = true, generation = 0
function message(error: unknown) { return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, '') : '此步未完成，请重试。' }
function setRow(row: ArtworkBatchRow) {
  const next = rows.value.slice()
  if (next[row.index]?.batch !== row.batch) return
  next[row.index] = row; rows.value = next
}
function bestSuggestion(list: readonly ArtworkSuggestion[]): ArtworkSuggestion | undefined {
  return [...list].sort((a, b) => (b.width * b.height) - (a.width * a.height))[0]
}
function rowThumbnail(row: ArtworkBatchRow): string | null {
  if (row.choice && row.suggestions?.length) {
    const matched = row.suggestions.find(s => s.hash === row.choice!.hash)
    if (matched?.thumbnail) return matched.thumbnail
  }
  return row.suggestions?.[0]?.thumbnail ?? null
}
async function locked(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true; error.value = ''; stop.value = false
  try {
    await navigator.locks.request('mousa-artwork-' + props.datasetId, { ifAvailable: true }, async lock => {
      if (!lock) throw new Error('此批次正在另一个窗口中处理。')
      if (header.value) {
        if ((await batchHeader(props.datasetId))?.id !== header.value.id) throw new Error('此批次已在其他窗口结束。')
        rows.value = await batchRows(header.value)
      }
      await action()
    })
  } catch (failure) { error.value = message(failure) } finally { busy.value = false }
}
onMounted(async () => {
  dialog.value?.showModal()
  try { header.value = await batchHeader(props.datasetId); if (header.value) rows.value = await batchRows(header.value) }
  catch (failure) { error.value = message(failure) }
})
onBeforeUnmount(() => { alive = false; stop.value = true; generation++; dialog.value?.close() })
function close() { if (busy.value) { stop.value = true; status.value = '处理完当前专辑后停止。'; return } emit('close') }
async function create() {
  await locked(async () => {
    const label = { selected: '勾选的专辑', filtered: '当前筛选的全部专辑', library: '整个音乐库' }[scope.value]
    if (scope.value !== 'selected' && !props.rootId) throw new Error('请先选择一个音乐库。')
    const albums = scope.value === 'selected' ? props.selected.map(batchAlbum) : await enumerateArtworkBatch(window.musicBridge, {
      rootId: props.rootId!, filter: scope.value === 'library' ? 'all' : props.filter, query: scope.value === 'library' ? '' : props.query,
    }, () => alive && !stop.value)
    if (!alive || stop.value) return
    header.value = await startArtworkBatch(props.datasetId, label, albums)
    rows.value = await batchRows(header.value); page.value = 0
  })
}
function review(row: ArtworkBatchRow, event: Event) {
  ++generation; edit.value = row; query.value = [row.album.artists.join(' '), row.album.title, row.album.versionLabel].filter(Boolean).join(' ')
  options.value = []; optionFile.value = undefined; inspecting.value = false; error.value = ''; status.value = ''; returnFocus.value = event.currentTarget as HTMLButtonElement
  void nextTick(() => heading.value?.focus())
}
function back() { ++generation; edit.value = undefined; options.value = []; optionFile.value = undefined; inspecting.value = false; error.value = ''; status.value = ''; void nextTick(() => returnFocus.value?.focus()) }
async function lookup(source: BatchSource, file?: File) {
  const row = edit.value, owner = ++generation
  if (!row) return
  const search = query.value.trim(), region = country.value
  inspecting.value = true; options.value = []; error.value = ''; status.value = '正在查找候选…'
  let temporary: Awaited<ReturnType<typeof artworkBinding>> | undefined
  try {
    temporary = await artworkBinding(window.musicBridge, props.datasetId, row.album)
    const {request: binding, members} = temporary
    const found = await artworkOptions(window.musicBridge, binding, source, search, region, file)
    if (!alive || owner !== generation) return
    optionMembers.value = members; optionSource.value = source; optionFile.value = file; optionQuery.value = search; optionCountry.value = region
    options.value = found.filter(item => item.albumId === row.album.id && item.contentSha256)
    status.value = options.value.length ? '请核对版本并选择封面。' : '未找到候选。可以换搜索词、选本机图片或跳过。'
  } catch (failure) { if (owner === generation) { error.value = message(failure); status.value = '' } }
  finally {
    try { if (temporary) await releaseBatchArtwork(window.musicBridge, temporary.request) }
    catch (failure) { if (owner === generation) error.value = message(failure) }
    if (owner === generation) inspecting.value = false
  }
}
function pickFile(event: Event) { const el = event.target as HTMLInputElement, file = el.files?.[0]; el.value = ''; if (file) void lookup('file', file) }
async function findForBatch(retry: boolean) {
  await locked(async () => {
    const work = rows.value.filter(row => row.state === 'review' && (retry ? row.lookup === 'failed' : row.lookup === undefined))
    let processed = 0
    for (const row of work) {
      if (!alive || stop.value) break
      status.value = '正在查找 ' + (processed + 1) + ' / ' + work.length + ' · ' + row.album.title
      let binding: Awaited<ReturnType<typeof artworkBinding>> | undefined
      try {
        binding = await artworkBinding(window.musicBridge, props.datasetId, row.album)
        const search = [...row.album.artists, row.album.title, row.album.versionLabel].filter(Boolean).join(' ').slice(0, 256)
        let source: BatchSource = 'local'
        let found = await artworkOptions(window.musicBridge, binding.request, source, search, country.value)
        if (!found.length) { source = 'online'; found = await artworkOptions(window.musicBridge, binding.request, source, search, country.value) }
        const members = binding.members
        const choices = await Promise.allSettled(found.filter(item => item.albumId === row.album.id).slice(0, 4)
          .map(item => suggestedArtwork(item, { source, query: search, country: country.value, members })))
        const suggestions = choices.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
        const next: ArtworkBatchRow = { ...row, suggestions, lookup: suggestions.length ? 'found' : 'empty', message: suggestions.length ? '已找到 ' + suggestions.length + ' 张候选，可一键选用或逐张挑选。' : '未找到候选，可换词搜索或选本机图片。' }
        await saveBatchRow(next); setRow(next)
      } catch (failure) {
        const next: ArtworkBatchRow = { ...row, lookup: 'failed', message: message(failure) }
        await saveBatchRow(next); setRow(next)
      } finally { if (binding) await releaseBatchArtwork(window.musicBridge, binding.request) }
      processed++
    }
    status.value = '本次查找了 ' + processed + ' 张专辑，找到候选 ' + rows.value.filter(row => row.lookup === 'found').length + ' 张，无候选 ' + rows.value.filter(row => row.lookup === 'empty').length + ' 张，查找失败 ' + lookupFailed.value + ' 张。'
  })
}
async function adoptBestSuggestions() {
  await locked(async () => {
    const targets = rows.value.filter(row => row.state === 'review' && (row.suggestions?.length ?? 0) > 0)
    let adopted = 0
    for (const row of targets) {
      if (!alive || stop.value) break
      const best = bestSuggestion(row.suggestions ?? [])
      if (!best) continue
      const choice = { hash: best.hash, label: best.label, source: best.source, query: best.query, country: best.country, ...(best.members ? { members: best.members } : {}) }
      const next: ArtworkBatchRow = { ...row, choice, state: 'ready', message: `已选 ${best.width}×${best.height} 最高清候选` }
      delete next.request
      await saveBatchRow(next, null); setRow(next)
      adopted++
    }
    status.value = `已一键选用 ${adopted} 张最高清封面候选；请核对缩略图后点击「保存到 Mousa」。`
  })
}
async function chooseSuggestion(suggestion: ArtworkSuggestion) {
  const original = edit.value
  if (!original) return
  await locked(async () => {
    const row = rows.value[original.index]
    if (row?.state !== 'review' && row?.state !== 'ready' && row?.state !== 'failed') return
    const match = row.suggestions?.find(item => item.hash === suggestion.hash && item.members === suggestion.members)
    if (!match) throw new Error('候选已变化，请重新查找。')
    const choice = { hash: match.hash, label: match.label, source: match.source, query: match.query, country: match.country, ...(match.members ? { members: match.members } : {}) }
    const next: ArtworkBatchRow = { ...row, choice, state: 'ready', message: '' }
    delete next.request
    await saveBatchRow(next, null); setRow(next); back()
  })
}
async function choose(candidate: LocalWorkbenchArtworkCandidate) {
  const original = edit.value
  if (!original || !candidate.contentSha256 || !options.value.includes(candidate)) return
  const choice = { members: optionMembers.value, hash: candidate.contentSha256, label: candidate.label, source: optionSource.value, query: optionQuery.value, country: optionCountry.value }
  await locked(async () => {
    const row = rows.value[original.index]
    if (!row || !['review','ready','failed','skipped'].includes(row.state)) throw new Error('这张专辑状态已变化。')
    const next: ArtworkBatchRow = { ...row, request: undefined, choice, state: 'ready', message: '' }
    await saveBatchRow(next, optionFile.value ?? null); setRow(next); back()
  })
}
async function skip(item: ArtworkBatchRow) {
  await locked(async () => {
    const row = rows.value[item.index]
    if (!row || ['sending','applied'].includes(row.state)) return
    const next: ArtworkBatchRow = { ...row, state: row.state === 'skipped' ? 'review' : 'skipped', choice: undefined, request: undefined, message: '' }
    await saveBatchRow(next, null); setRow(next)
  })
}
async function apply(target: 'ready'|'failed'|'sending') {
  await locked(async () => {
    const work = rows.value.filter(row => row.state === target)
    let done = 0
    for (const row of work) {
      if (!alive || stop.value) break
      status.value = '正在保存 ' + (done + 1) + ' / ' + work.length + ' · ' + row.album.title
      try { setRow(await applyArtworkRow(window.musicBridge, props.datasetId, row, async next => { await saveBatchRow(next); setRow(next) })) }
      catch (failure) {
        const current = rows.value[row.index]!
        const next: ArtworkBatchRow = { ...current, state: current.state === 'sending' ? 'sending' : 'failed', message: message(failure) }
        await saveBatchRow(next); setRow(next)
      }
      done++
    }
    status.value = (stop.value ? '已停止' : '本次保存结束') + '，已处理 ' + done + ' 张。'
    emit('updated')
  })
}
async function finish() {
  await locked(async () => {
    if (!header.value || rows.value.some(row => row.state === 'sending')) throw new Error('请先核对尚未返回的保存结果。')
    await finishArtworkBatch(header.value); header.value = undefined; rows.value = []; confirmDiscard.value = false; status.value = ''
  })
}
</script>
<template>
  <dialog ref="dialog" class="art-batch" aria-labelledby="batch-title" @cancel.prevent="close">
    <header class="batch-head">
      <div>
        <p class="batch-kicker">COVERDROP BATCH ARTWORK</p>
        <h2 id="batch-title">批量补封面</h2>
        <p v-if="header" class="batch-sub">{{ header.label }} · 共 {{ header.count }} 张专辑</p>
      </div>
      <button type="button" class="ghost-btn" @click="close">{{ busy ? '停止处理' : '关闭' }}</button>
    </header>

    <ol class="batch-steps" aria-label="批量补封面步骤">
      <li :class="{ active: !header, done: !!header }"><span>1</span> 选定专辑范围</li>
      <li :class="{ active: !!header && !counts.ready && !counts.applied, done: counts.ready > 0 || counts.applied > 0 }"><span>2</span> 自动查找并选用候选</li>
      <li :class="{ active: counts.ready > 0, done: counts.applied > 0 && counts.ready === 0 }"><span>3</span> 核对缩略图并保存</li>
    </ol>

    <p v-if="error" class="batch-alert is-error" role="alert">{{ error }}</p>
    <p v-if="status" class="batch-alert" role="status">{{ status }}</p>

    <template v-if="!header">
      <fieldset class="batch-scope-box">
        <legend>选择要补齐封面的专辑范围</legend>
        <label class="scope-option"><input v-model="scope" value="selected" type="radio" :disabled="!selected.length"><span>勾选的专辑（{{ selected.length }} 张）</span></label>
        <label class="scope-option"><input v-model="scope" value="filtered" type="radio" :disabled="!rootId"><span>当前筛选的全部结果（{{ filteredCount }} 张）</span></label>
        <label class="scope-option"><input v-model="scope" value="library" type="radio" :disabled="!rootId"><span>整个音乐库</span></label>
      </fieldset>
      <div class="batch-footer-actions">
        <button type="button" class="primary-button" :disabled="busy || (scope === 'selected' ? !selected.length : !rootId)" @click="create">建立补封面批次 →</button>
      </div>
    </template>

    <section v-else-if="edit" class="batch-editor">
      <button type="button" class="ghost-btn" :disabled="busy" @click="back">‹ 返回批次列表</button>
      <h3 ref="heading" tabindex="-1">{{ edit.album.title }}</h3>
      <p class="batch-sub">{{ [...edit.album.artists, edit.album.year, edit.album.versionLabel].filter(Boolean).join(' · ') }}</p>
      <div class="batch-tools">
        <label class="batch-field"><span>搜索词</span><input v-model="query" type="search" maxlength="256" @keydown.enter="lookup('online')"></label>
        <label class="batch-field is-region"><span>地区</span><select v-model="country"><option v-for="region in ['CN','HK','TW','US','JP','GB']" :key="region">{{ region }}</option></select></label>
        <button type="button" class="primary-button" :disabled="inspecting || !query.trim()" @click="lookup('online')">在线搜索封面</button>
        <button type="button" :disabled="inspecting" @click="lookup('local')">目录/内嵌图</button>
        <button type="button" :disabled="inspecting" @click="fileInput?.click()">选本机图片</button>
        <input ref="fileInput" hidden type="file" accept="image/*" @change="pickFile">
      </div>
      <div v-if="!options.length && edit.suggestions?.length" class="batch-candidates">
        <button v-for="item in edit.suggestions" :key="item.hash" type="button" :disabled="busy" @click="chooseSuggestion(item)">
          <img :src="item.thumbnail" :alt="item.label">
          <strong>选用 {{ item.label }}</strong>
          <small>{{ item.width }} × {{ item.height }}</small>
        </button>
      </div>
      <div v-if="options.length" class="batch-candidates">
        <button v-for="item in options" :key="item.candidateId" type="button" :disabled="busy" @click="choose(item)">
          <img v-if="item.previewUrl" :src="item.previewUrl" :alt="item.label">
          <strong>选用 {{ item.label }}</strong>
          <small>{{ item.width }} × {{ item.height }} · {{ item.sourceLabel }}</small>
        </button>
      </div>
    </section>

    <template v-else>
      <p class="batch-counts">
        <span v-for="(label, key) in stateLabels" :key="key" class="count-chip" :class="`state-${key}`">{{ label }} <b>{{ counts[key] }}</b></span>
        <span v-if="lookupFailed" class="count-chip state-failed">查找失败 <b>{{ lookupFailed }}</b></span>
      </p>
      <div class="batch-tools">
        <button v-if="rows.some(row => row.state === 'review' && !row.lookup)" type="button" class="primary-button" :disabled="busy" @click="findForBatch(false)">自动查找封面候选</button>
        <button v-if="adoptableRows.length" type="button" class="accent-soft-btn" :disabled="busy" @click="adoptBestSuggestions">★ 一键选用最高清候选（{{ adoptableRows.length }}）</button>
        <button v-if="rows.some(row => row.state === 'review' && row.lookup === 'failed')" type="button" :disabled="busy" @click="findForBatch(true)">重试查找失败项</button>
        <button type="button" class="primary-button" :disabled="busy || !counts.ready" @click="apply('ready')">保存到 Mousa（{{ counts.ready }}）</button>
        <button v-if="counts.failed" type="button" :disabled="busy" @click="apply('failed')">只重试失败项（{{ counts.failed }}）</button>
        <button v-if="counts.sending" type="button" :disabled="busy" @click="apply('sending')">核对原回执（{{ counts.sending }}）</button>
        <button v-if="busy" type="button" @click="stop = true">处理完当前项后停止</button>
      </div>
      <ol class="batch-albums" :start="page * limit + 1">
        <li v-for="row in visible" :key="row.album.id">
          <div class="row-thumb">
            <img v-if="rowThumbnail(row)" :src="rowThumbnail(row)!" :alt="row.album.title">
            <span v-else aria-hidden="true">♪</span>
          </div>
          <div class="row-info">
            <strong>{{ row.album.title }}</strong>
            <small>{{ [...row.album.artists, row.album.year, row.album.versionLabel].filter(Boolean).join(' · ') }}</small>
            <small v-if="row.choice" class="row-chosen">{{ row.choice.label }}</small>
            <small v-if="row.message" class="row-msg">{{ row.message }}</small>
          </div>
          <span class="state-pill" :class="`state-${row.state}`">{{ stateLabels[row.state] }}</span>
          <button v-if="row.state !== 'sending' && row.state !== 'applied'" type="button" :disabled="busy" @click="review(row, $event)">{{ row.choice ? '换图' : '选图' }}</button>
          <button v-if="row.state !== 'sending' && row.state !== 'applied'" type="button" class="ghost-btn" :disabled="busy" @click="skip(row)">{{ row.state === 'skipped' ? '恢复' : '跳过' }}</button>
        </li>
      </ol>
      <footer class="batch-pager">
        <button type="button" :disabled="!page" @click="page--">上一页</button>
        <span>第 {{ page + 1 }} / {{ Math.ceil(rows.length / limit) || 1 }} 页</span>
        <button type="button" :disabled="(page + 1) * limit >= rows.length" @click="page++">下一页</button>
        <button type="button" class="ghost-btn end-btn" :disabled="busy || !!counts.sending" @click="confirmDiscard = true">结束批次</button>
      </footer>
      <div v-if="confirmDiscard" class="confirm-discard-box">
        <p>结束后清除本次选图草稿，已保存的封面会保留。</p>
        <button type="button" @click="confirmDiscard = false">继续保留批次</button>
        <button type="button" class="danger-btn" :disabled="busy" @click="finish">确认结束</button>
      </div>
    </template>
  </dialog>
</template>
<style scoped>
.art-batch{box-sizing:border-box;width:min(820px,92vw);max-height:88vh;overflow:auto;border:1px solid var(--mb-glass-border,rgba(255,255,255,.12));border-radius:18px;background:var(--mb-bg-base,#1f1f22);color:var(--mb-text-primary,#f5f5f7);padding:24px;box-shadow:0 28px 72px rgba(0,0,0,.58)}
.art-batch::backdrop{background:rgba(0,0,0,.68);backdrop-filter:blur(10px)}
.batch-head,.batch-pager,.batch-tools,.batch-counts,.batch-footer-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.batch-head{justify-content:space-between;align-items:flex-start;margin-bottom:14px}
.batch-kicker{margin:0 0 3px;font-size:10.5px;font-weight:700;letter-spacing:.1em;color:var(--mb-accent,#fa2d48)}
.art-batch h2{margin:0;font-size:21px;font-weight:700}
.art-batch h3{margin:10px 0 4px;font-size:17px}
.batch-sub{margin:4px 0 0;font-size:12.5px;color:var(--mb-text-secondary,rgba(235,235,245,.6))}
.batch-steps{list-style:none;margin:0 0 16px;padding:10px 14px;display:flex;gap:16px;flex-wrap:wrap;border-radius:12px;background:var(--mb-glass-clear,rgba(255,255,255,.04));border:1px solid var(--mb-glass-border,rgba(255,255,255,.08));font-size:12px;color:var(--mb-text-secondary)}
.batch-steps li{display:inline-flex;align-items:center;gap:6px}
.batch-steps li span{width:20px;height:20px;display:inline-grid;place-items:center;border-radius:999px;font-size:11px;font-weight:700;background:rgba(255,255,255,.08)}
.batch-steps li.active{color:var(--mb-text-primary);font-weight:650}
.batch-steps li.active span{background:var(--mb-accent,#fa2d48);color:var(--mb-on-accent,#fff)}
.batch-steps li.done span{background:rgba(34,197,94,.2);color:#4ade80}
.batch-alert{margin:0 0 12px;padding:10px 13px;border-radius:10px;background:var(--mb-glass-clear,rgba(255,255,255,.05));border:1px solid var(--mb-glass-border);font-size:12.5px}
.batch-alert.is-error{border-color:rgba(239,68,68,.5);color:#fca5a5}
.batch-scope-box{display:grid;gap:10px;margin:14px 0 18px;padding:16px;border-radius:12px;border:1px solid var(--mb-glass-border);background:var(--mb-glass-clear)}
.batch-scope-box legend{padding:0 6px;font-size:12.5px;color:var(--mb-text-secondary)}
.scope-option{display:flex;align-items:center;gap:9px;font-size:13.5px;cursor:pointer}
.art-batch button{min-height:34px;padding:6px 13px;border:1px solid var(--mb-glass-border);border-radius:9px;background:var(--mb-glass-clear);color:var(--mb-text-primary);font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;transition:border-color 150ms ease,transform 120ms ease}
.art-batch button:active:not(:disabled){transform:scale(.985)}
.art-batch button:disabled{opacity:.45;cursor:default}
.art-batch button.primary-button{background:var(--mb-accent,#fa2d48);border-color:var(--mb-accent,#fa2d48);color:var(--mb-on-accent,#fff)}
.art-batch button.accent-soft-btn{background:var(--mb-accent-soft,rgba(250,45,72,.15));border-color:color-mix(in srgb,var(--mb-accent,#fa2d48) 45%,transparent);color:var(--mb-accent,#fa2d48)}
.art-batch button.ghost-btn{background:transparent;border-color:transparent;color:var(--mb-text-secondary)}
.art-batch button.ghost-btn:hover:not(:disabled){color:var(--mb-text-primary)}
.art-batch button.danger-btn{background:#dc2626;border-color:#dc2626;color:#fff}
.batch-counts{margin:0 0 12px}
.count-chip{padding:3px 9px;border-radius:999px;font-size:11.5px;background:var(--mb-glass-clear);border:1px solid var(--mb-glass-border);color:var(--mb-text-secondary);white-space:nowrap}
.count-chip b{color:var(--mb-text-primary);margin-left:3px;font-variant-numeric:tabular-nums}
.batch-tools{margin-bottom:14px}
.batch-field{display:grid;gap:4px;flex:1 1 200px;font-size:11.5px;color:var(--mb-text-secondary)}
.batch-field.is-region{flex:0 0 84px}
.batch-field input,.batch-field select{min-height:34px;padding:5px 10px;border-radius:8px;border:1px solid var(--mb-glass-border);background:var(--mb-glass-clear);color:var(--mb-text-primary);font:inherit}
.batch-albums{padding:0;margin:0;list-style:none;border-top:1px solid var(--mb-glass-border)}
.batch-albums li{display:flex;align-items:center;gap:12px;border-bottom:1px solid var(--mb-glass-border);padding:10px 0}
.row-thumb{width:44px;height:44px;flex:0 0 44px;border-radius:8px;overflow:hidden;background:var(--mb-glass-clear);border:1px solid var(--mb-glass-border);display:grid;place-items:center;color:var(--mb-text-secondary);font-size:15px}
.row-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.row-info{flex:1;min-width:0}
.row-info strong{display:block;font-size:13.5px;overflow-wrap:anywhere}
.art-batch small{display:block;font-size:11.5px;color:var(--mb-text-secondary)}
.row-chosen{color:var(--mb-accent,#fa2d48) !important}
.state-pill{padding:2px 8px;border-radius:999px;font-size:11px;font-weight:620;background:var(--mb-glass-clear);color:var(--mb-text-secondary);white-space:nowrap}
.state-pill.state-ready{background:var(--mb-accent-soft);color:var(--mb-accent)}
.state-pill.state-applied{background:rgba(34,197,94,.16);color:#4ade80}
.state-pill.state-failed{background:rgba(239,68,68,.16);color:#f87171}
.batch-candidates{display:grid;grid-template-columns:repeat(auto-fill,minmax(145px,1fr));gap:12px;margin:14px 0}
.batch-candidates button{display:flex;flex-direction:column;gap:6px;padding:10px;text-align:left;height:auto}
.batch-candidates img{width:100%;height:120px;object-fit:contain;border-radius:6px;background:rgba(0,0,0,.2)}
.batch-pager{margin-top:16px}
.batch-pager .end-btn{margin-left:auto}
.confirm-discard-box{margin-top:14px;padding:14px;border-radius:12px;border:1px solid var(--mb-glass-border);background:var(--mb-glass-clear);display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.confirm-discard-box p{margin:0;flex:1 1 240px;font-size:12.5px}
</style>
