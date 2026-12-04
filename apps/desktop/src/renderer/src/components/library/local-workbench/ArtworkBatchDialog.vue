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
const visible = computed(() => rows.value.slice(page.value * limit, (page.value + 1) * limit))
let alive = true, generation = 0
function message(error: unknown) { return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, '') : '此步未完成，请重试。' }
function setRow(row: ArtworkBatchRow) {
  const next = rows.value.slice()
  if (next[row.index]?.batch !== row.batch) return
  next[row.index] = row; rows.value = next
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
        const next: ArtworkBatchRow = { ...row, suggestions, lookup: suggestions.length ? 'found' : 'empty', message: suggestions.length ? '有 ' + suggestions.length + ' 张候选待核对。' : '没有候选，可换词搜索或选本机图片。' }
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
      status.value = '正在处理 ' + (done + 1) + ' / ' + work.length + ' · ' + row.album.title
      try { setRow(await applyArtworkRow(window.musicBridge, props.datasetId, row, async next => { await saveBatchRow(next); setRow(next) })) }
      catch (failure) {
        const current = rows.value[row.index]!
        const next: ArtworkBatchRow = { ...current, state: current.state === 'sending' ? 'sending' : 'failed', message: message(failure) }
        await saveBatchRow(next); setRow(next)
      }
      done++
    }
    status.value = (stop.value ? '已停止' : '本次处理结束') + '，已处理 ' + done + ' 张。'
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
    <header><div><h2 id="batch-title">批量补封面</h2><p v-if="header">{{ header.label }} · {{ header.count }} 张专辑</p></div><button type="button" @click="close">{{ busy ? '停止处理' : '关闭' }}</button></header>
    <p v-if="error" role="alert">{{ error }}</p><p v-if="status" role="status">{{ status }}</p>
    <template v-if="!header"><fieldset><legend>选择处理范围</legend>
      <label><input v-model="scope" value="selected" type="radio" :disabled="!selected.length">勾选的专辑（{{ selected.length }}）</label>
      <label><input v-model="scope" value="filtered" type="radio" :disabled="!rootId">当前筛选的全部结果（{{ filteredCount }}）</label>
      <label><input v-model="scope" value="library" type="radio" :disabled="!rootId">整个音乐库</label></fieldset>
      <button type="button" class="primary-button" :disabled="busy || (scope === 'selected' ? !selected.length : !rootId)" @click="create">建立批次</button></template>
    <section v-else-if="edit"><button type="button" :disabled="busy" @click="back">‹ 返回批次</button><h3 ref="heading" tabindex="-1">{{ edit.album.title }}</h3><p>{{ [...edit.album.artists, edit.album.year, edit.album.versionLabel].filter(Boolean).join(' · ') }}</p>
      <div class="batch-tools"><label>搜索词 <input v-model="query" type="search" maxlength="256" @keydown.enter="lookup('online')"></label><label>地区 <select v-model="country"><option v-for="region in ['CN','HK','TW','US','JP','GB']" :key="region">{{ region }}</option></select></label><button :disabled="inspecting || !query.trim()" @click="lookup('online')">搜索封面</button><button :disabled="inspecting" @click="lookup('local')">查找目录和内嵌封面</button><button :disabled="inspecting" @click="fileInput?.click()">选本机图片</button><input ref="fileInput" hidden type="file" accept="image/*" @change="pickFile"></div>
      <div v-if="!options.length && edit.suggestions?.length" class="batch-candidates"><button v-for="item in edit.suggestions" :key="item.hash" :disabled="busy" @click="chooseSuggestion(item)"><img :src="item.thumbnail" :alt="item.label"><strong>选用 {{ item.label }}</strong><small>{{ item.width }} × {{ item.height }}</small></button></div>
      <div class="batch-candidates"><button v-for="item in options" :key="item.candidateId" :disabled="busy" @click="choose(item)"><img v-if="item.previewUrl" :src="item.previewUrl" :alt="item.label"><strong>选用 {{ item.label }}</strong><small>{{ item.width }} × {{ item.height }} · {{ item.sourceLabel }}</small></button></div>
    </section>
    <template v-else><p class="batch-counts"><span>查找失败 {{ lookupFailed }}</span><span v-for="(label, key) in stateLabels" :key="key">{{ label }} {{ counts[key] }}</span></p>
      <div class="batch-tools"><button v-if="rows.some(row => row.state === 'review' && !row.lookup)" :disabled="busy" @click="findForBatch(false)">为待选专辑查找候选</button><button v-if="rows.some(row => row.state === 'review' && row.lookup === 'failed')" :disabled="busy" @click="findForBatch(true)">重试查找失败的专辑</button><button class="primary-button" :disabled="busy || !counts.ready" @click="apply('ready')">保存到 Mousa（{{ counts.ready }}）</button><button v-if="counts.failed" :disabled="busy" @click="apply('failed')">只重试失败项（{{ counts.failed }}）</button><button v-if="counts.sending" :disabled="busy" @click="apply('sending')">核对原回执（{{ counts.sending }}）</button><button v-if="busy" @click="stop = true">处理完当前项后停止</button></div>
      <ol class="batch-albums" :start="page * limit + 1"><li v-for="row in visible" :key="row.album.id"><div><strong>{{ row.album.title }}</strong><small>{{ [...row.album.artists, row.album.year, row.album.versionLabel].filter(Boolean).join(' · ') }}</small><small v-if="row.choice">{{ row.choice.label }}</small><small v-if="row.message">{{ row.message }}</small></div><span>{{ stateLabels[row.state] }}</span><button v-if="row.state !== 'sending' && row.state !== 'applied'" :disabled="busy" @click="review(row, $event)">{{ row.choice ? '换图' : '选图' }}</button><button v-if="row.state !== 'sending' && row.state !== 'applied'" :disabled="busy" @click="skip(row)">{{ row.state === 'skipped' ? '恢复' : '跳过' }}</button></li></ol>
      <footer><button :disabled="!page" @click="page--">上一页</button><span>第 {{ page + 1 }} / {{ Math.ceil(rows.length / limit) || 1 }} 页</span><button :disabled="(page + 1) * limit >= rows.length" @click="page++">下一页</button><button :disabled="busy || !!counts.sending" @click="confirmDiscard = true">结束批次</button></footer>
      <div v-if="confirmDiscard"><p>结束后清除本次选图草稿，已保存的封面会保留。</p><button @click="confirmDiscard = false">继续保留批次</button><button :disabled="busy" @click="finish">确认结束</button></div>
    </template>
  </dialog>
</template>
<style scoped>
.art-batch{width:min(760px,90vw);max-height:84vh;overflow:auto;border:1px solid var(--border-color,#aaa6);border-radius:16px;background:var(--surface,#f9f9f8);color:var(--text-primary,#282828);padding:24px;box-shadow:0 14px 55px #0003}
.art-batch::backdrop{background:#15141666}.art-batch header,.art-batch footer,.batch-tools,.batch-counts{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.art-batch header{justify-content:space-between}.art-batch h2,.art-batch h3{margin:0 0 6px}.art-batch fieldset{display:grid;gap:12px;margin:18px 0;padding:16px}.art-batch button{min-height:34px;cursor:pointer}.art-batch button:disabled{cursor:default}.batch-albums{padding:0;list-style:none}.batch-albums li{display:flex;align-items:center;gap:10px;border-bottom:1px solid #8884;padding:10px 0}.batch-albums li>div{flex:1}.art-batch small{display:block}.batch-candidates{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:10px;margin:14px 0}.batch-candidates img{width:100%;height:110px;object-fit:contain}.batch-counts span{white-space:nowrap}
</style>
