<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type {
  MobileOneCollectionTapeCandidate,
  MobileOneCollectionTapePreference,
  MobileOneRecordingDraftPlan,
  MobileOneSavedPlaylistRecord,
  MobilePersonalPlaylistRecord,
} from '@music-bridge/contracts'
import type {
  MousaOneDesktopTapeTrackInput,
} from '../../../../shared/mousa-one-desktop'

export interface MatcherInitialPlaylist {
  sourceKind: 'personal' | 'saved_box'
  playlistId: string
  playlistRevision: string
  title: string
  tracks: readonly MousaOneDesktopTapeTrackInput[]
}

const props = defineProps<{
  initialPlaylist?: MatcherInitialPlaylist | null
}>()

const emit = defineEmits<{
  close: []
  'draft-created': [draftId: string]
  'open-workbench-draft': [macMasterDraftId: string]
}>()

const COMMON_LENGTHS = [46, 54, 60, 74, 90, 100, 120] as const
const WORKBENCH_SINGLE_IMPORT_LIMIT = 100

let mountedAlive = true
let sourceRequestSeq = 0
let previewRequestSeq = 0
let collectionRequestSeq = 0
let currentDraftOpId: string | null = null
let currentDraftOpFingerprint = ''

const loadingSources = ref(false)
const loadingCollection = ref(false)
const loadingMoreCollection = ref(false)
const planning = ref(false)
const planStale = ref(false)
const saving = ref(false)
const editingSaved = ref(false)
const error = ref('')
const notice = ref('')

const personalPlaylists = shallowRef<readonly MobilePersonalPlaylistRecord[]>([])
const savedBoxPlaylists = shallowRef<readonly MobileOneSavedPlaylistRecord[]>([])
const selectedSourceKey = ref('')
const activeTitle = ref('')
const activePlaylistId = ref<string | null>(null)
const activePlaylistRevision = ref<string | null>(null)
const activeSourceKind = ref<'personal' | 'saved_box' | 'custom'>('custom')
const activeTracks = ref<MousaOneDesktopTapeTrackInput[]>([])

const lengthMode = ref<'auto' | 'preset' | 'custom'>('auto')
const presetLength = ref<number>(74)
const customLengthInput = ref<string>('74')
const splitMode = ref<'auto' | 'explicit'>('auto')
const explicitSplitAfter = ref<number>(1)
const availableOnlyFilter = ref(true)
const lengthFilter = ref<string>('')

const collectionRevision = ref<string | null>(null)
const collectionAuthorized = ref(false)
const totalAvailableBlankCopies = ref(0)
const collectionFilteredTotal = ref(0)
const collectionNextCursor = ref<string | null>(null)
const collectionHasMore = ref(false)
const collectionItems = shallowRef<readonly MobileOneCollectionTapeCandidate[]>([])
const preferredCollection = ref<MobileOneCollectionTapePreference | null>(null)
const planResult = shallowRef<MobileOneRecordingDraftPlan | null>(null)

const effectiveRequestedLength = computed<number | null>(() => {
  if (lengthMode.value === 'auto') return null
  if (lengthMode.value === 'preset') return presetLength.value
  const raw = customLengthInput.value.trim()
  if (!/^\d+$/u.test(raw)) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 360) return null
  return parsed
})

const customLengthError = computed(() => {
  if (lengthMode.value !== 'custom') return ''
  const raw = customLengthInput.value.trim()
  if (!/^\d+$/u.test(raw)) {
    return '请输入 1 到 360 之间的整盒标称分钟整数（例如 46、54、74、75、90、120）。'
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 360) {
    return '请输入 1 到 360 之间的整盒标称分钟整数（例如 46、54、74、75、90、120）。'
  }
  return ''
})

const splitError = computed(() => {
  if (splitMode.value !== 'explicit') return ''
  if (!activeTracks.value.length) return ''
  const v = explicitSplitAfter.value
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > activeTracks.value.length) {
    return `手动翻面点须为 1 到 ${activeTracks.value.length} 之间的整数。`
  }
  return ''
})

const overWorkbenchLimit = computed(() => activeTracks.value.length > WORKBENCH_SINGLE_IMPORT_LIMIT)

const canSaveDraft = computed(() =>
  !saving.value
  && !planning.value
  && !planStale.value
  && activeTracks.value.length > 0
  && Boolean(planResult.value)
  && !customLengthError.value
  && !splitError.value,
)

const canImportWorkbench = computed(() =>
  canSaveDraft.value
  && !overWorkbenchLimit.value
  && planResult.value?.fit !== 'overflow',
)

function invalidatePreview(): void {
  ++previewRequestSeq
  planResult.value = null
  planStale.value = true
  currentDraftOpId = null
  currentDraftOpFingerprint = ''
}

function clearActiveSelection(): void {
  ++previewRequestSeq
  activeSourceKind.value = 'custom'
  activePlaylistId.value = null
  activePlaylistRevision.value = null
  activeTitle.value = ''
  activeTracks.value = []
  preferredCollection.value = null
  planResult.value = null
  planStale.value = false
  planning.value = false
  currentDraftOpId = null
  currentDraftOpFingerprint = ''
}

function formatMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—'
  const safe = Math.max(0, Math.round(ms))
  const totalSec = Math.floor(safe / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`
}

function protectionLabel(state: MobileOneCollectionTapeCandidate['protectionState']): string {
  switch (state) {
    case 'available':
      return '可用空白带'
    case 'collector_protected':
      return '收藏保护'
    case 'sealed_protected':
      return '原封保留'
    case 'minimum_reserve_reached':
      return '保留量保护'
    case 'length_unknown':
      return '带长未知'
    case 'no_blank_stock':
      return '无可用空白带'
    default:
      return '当前不可录'
  }
}

async function loadPlaylists(): Promise<void> {
  loadingSources.value = true
  try {
    const personalRes = await window.musicBridge.personalContent({ action: 'listPlaylists' }).catch(() => null)
    if (!mountedAlive) return
    if (personalRes && personalRes.available && personalRes.action === 'listPlaylists') {
      personalPlaylists.value = personalRes.items
    }
    const bridge = window.mousaOne
    if (bridge && typeof bridge.listSavedPlaylists === 'function') {
      const savedRes = await bridge.listSavedPlaylists().catch(() => null)
      if (!mountedAlive) return
      if (savedRes?.enabled) {
        savedBoxPlaylists.value = savedRes.items
      }
    }
  } finally {
    if (mountedAlive) loadingSources.value = false
  }
}

async function loadCollectionTapes(append = false): Promise<void> {
  const bridge = window.mousaOne
  if (!bridge || typeof bridge.listCollectionTapes !== 'function') return
  if (append && (!collectionNextCursor.value || loadingMoreCollection.value || loadingCollection.value)) return
  const seq = ++collectionRequestSeq
  if (append) {
    loadingMoreCollection.value = true
  } else {
    loadingCollection.value = true
    collectionNextCursor.value = null
    collectionHasMore.value = false
  }
  try {
    const rawLenFilter = lengthFilter.value.trim()
    const parsedLen = /^\d+$/u.test(rawLenFilter) ? Number(rawLenFilter) : undefined
    const validLen = parsedLen !== undefined && Number.isSafeInteger(parsedLen) && parsedLen >= 1 && parsedLen <= 360
      ? parsedLen
      : undefined
    const res = await bridge.listCollectionTapes({
      availableOnly: availableOnlyFilter.value,
      ...(validLen !== undefined ? { lengthMinutes: validLen } : {}),
      ...(append && collectionNextCursor.value ? { cursor: collectionNextCursor.value } : {}),
      limit: 50,
    })
    if (!mountedAlive || seq !== collectionRequestSeq) return
    const revChanged = Boolean(collectionRevision.value && res.collectionRevision && collectionRevision.value !== res.collectionRevision)
    collectionRevision.value = res.collectionRevision
    collectionAuthorized.value = res.collectionAuthorized
    totalAvailableBlankCopies.value = res.totalAvailableBlankCopies
    collectionFilteredTotal.value = res.filteredTotal ?? (append ? collectionItems.value.length + res.items.length : res.items.length)
    collectionNextCursor.value = res.nextCursor
    collectionHasMore.value = res.hasMore
    if (append) {
      const seen = new Set(collectionItems.value.map((c) => c.candidateId))
      const merged = [...collectionItems.value]
      for (const item of res.items) {
        if (!seen.has(item.candidateId)) {
          seen.add(item.candidateId)
          merged.push(item)
        }
      }
      collectionItems.value = merged
    } else {
      collectionItems.value = res.items
    }
    if (revChanged && activeTracks.value.length && !customLengthError.value && !splitError.value) {
      invalidatePreview()
      void runPreview()
    }
  } catch (err) {
    if (!mountedAlive || seq !== collectionRequestSeq) return
    const msg = err instanceof Error ? err.message : '读取「我的磁带」候选列表失败。'
    if (append && (msg.includes('COLLECTION_CURSOR_EXPIRED') || msg.includes('已变化') || msg.includes('已切换') || msg.includes('筛选条件已变更'))) {
      notice.value = '「我的磁带」库存或筛选条件已变化，正在从第一页重新读取。'
      loadingMoreCollection.value = false
      void loadCollectionTapes(false)
      return
    }
    error.value = msg
  } finally {
    if (mountedAlive && seq === collectionRequestSeq) {
      loadingCollection.value = false
      loadingMoreCollection.value = false
    }
  }
}

async function selectSource(key: string): Promise<void> {
  const seq = ++sourceRequestSeq
  selectedSourceKey.value = key
  error.value = ''
  notice.value = ''
  // Immediately clear prior source & preview so an unreadable/empty selection can NEVER reuse old tracks!
  clearActiveSelection()
  if (!key) return
  if (key.startsWith('saved:')) {
    const id = key.slice(6)
    const found = savedBoxPlaylists.value.find((p) => p.playlistId === id)
    if (!found) {
      error.value = '未找到对应的已保存磁带歌单，已清空原曲序。'
      return
    }
    activeSourceKind.value = 'saved_box'
    activePlaylistId.value = found.playlistId
    activePlaylistRevision.value = found.playlistRevision
    activeTitle.value = found.title
    activeTracks.value = found.tracks.map((t) => ({
      trackId: t.trackId,
      versionId: t.versionId,
      contentRevision: t.contentRevision,
      title: t.title,
      artists: [...t.artists],
      album: t.album,
      durationMs: t.durationMs,
    }))
    if (explicitSplitAfter.value > activeTracks.value.length) {
      explicitSplitAfter.value = Math.max(1, Math.min(explicitSplitAfter.value, activeTracks.value.length))
    }
    await runPreview()
    return
  }
  if (key.startsWith('personal:')) {
    const id = key.slice(9)
    const found = personalPlaylists.value.find((p) => p.playlistId === id)
    if (!found) {
      error.value = '未找到该个人歌单，已清空原曲序。'
      return
    }
    const tracksRes = await window.musicBridge
      .personalContent({ action: 'listPlaylistTracks', playlistId: found.playlistId, playlistRevision: found.playlistRevision })
      .catch(() => null)
    if (!mountedAlive || seq !== sourceRequestSeq) return
    if (!tracksRes || !tracksRes.available || tracksRes.action !== 'listPlaylistTracks') {
      error.value = '读取该个人歌单曲目失败，已清空原曲序以防误保存。'
      return
    }
    activeSourceKind.value = 'personal'
    activePlaylistId.value = found.playlistId
    activePlaylistRevision.value = found.playlistRevision
    activeTitle.value = found.title
    activeTracks.value = tracksRes.items.map((t) => ({
      trackId: t.source === 'local' ? (t.sourceItemId || t.id) : t.id,
      versionId: t.versionId,
      contentRevision: t.contentRevision,
      title: t.title,
      artists: [...t.artists],
      durationMs: t.durationMs ?? null,
    }))
    if (explicitSplitAfter.value > activeTracks.value.length) {
      explicitSplitAfter.value = Math.max(1, Math.min(explicitSplitAfter.value, activeTracks.value.length))
    }
    await runPreview()
  }
}

async function runPreview(): Promise<void> {
  const bridge = window.mousaOne
  if (!bridge || typeof bridge.previewTapePlan !== 'function') return
  const seq = ++previewRequestSeq
  if (!activeTracks.value.length || customLengthError.value || splitError.value) {
    planResult.value = null
    planStale.value = false
    planning.value = false
    return
  }
  planning.value = true
  planStale.value = true
  planResult.value = null
  error.value = ''
  try {
    const res = await bridge.previewTapePlan({
      format: 'cassette',
      tapeLengthMinutes: effectiveRequestedLength.value,
      ...(splitMode.value === 'explicit' ? { explicitSplitAfter: explicitSplitAfter.value } : { explicitSplitAfter: null }),
      ...(preferredCollection.value ? { preferredCollection: preferredCollection.value } : { preferredCollection: null }),
      tracks: activeTracks.value,
    })
    if (!mountedAlive || seq !== previewRequestSeq) return
    collectionRevision.value = res.collectionRevision
    collectionAuthorized.value = res.collectionAuthorized
    planResult.value = res.plan
    planStale.value = false
  } catch (err) {
    if (!mountedAlive || seq !== previewRequestSeq) return
    planResult.value = null
    planStale.value = true
    error.value = err instanceof Error ? err.message : '试排磁带分面失败。'
  } finally {
    if (mountedAlive && seq === previewRequestSeq) {
      planning.value = false
    }
  }
}

function chooseCollectionCandidate(candidate: MobileOneCollectionTapeCandidate): void {
  if (!candidate.selectableForRecording) return
  invalidatePreview()
  if (preferredCollection.value?.modelId === candidate.modelId && preferredCollection.value?.skuId === candidate.skuId) {
    preferredCollection.value = null
  } else {
    preferredCollection.value = {
      modelId: candidate.modelId,
      skuId: candidate.skuId,
      ...(candidate.packaging !== 'unknown' ? { packaging: candidate.packaging } : {}),
      ...(candidate.lengthMinutes !== null ? { lengthMinutes: candidate.lengthMinutes } : {}),
    }
    if (candidate.lengthMinutes !== null) {
      if ((COMMON_LENGTHS as readonly number[]).includes(candidate.lengthMinutes)) {
        lengthMode.value = 'preset'
        presetLength.value = candidate.lengthMinutes
      } else {
        lengthMode.value = 'custom'
        customLengthInput.value = String(candidate.lengthMinutes)
      }
    }
  }
  void runPreview()
}

function moveTrack(index: number, delta: -1 | 1): void {
  const nextIdx = index + delta
  if (nextIdx < 0 || nextIdx >= activeTracks.value.length) return
  invalidatePreview()
  const copy = [...activeTracks.value]
  const [moved] = copy.splice(index, 1)
  copy.splice(nextIdx, 0, moved!)
  activeTracks.value = copy
  void runPreview()
}

function removeTrack(index: number): void {
  if (activeTracks.value.length <= 1) return
  invalidatePreview()
  const copy = [...activeTracks.value]
  copy.splice(index, 1)
  activeTracks.value = copy
  if (explicitSplitAfter.value > copy.length) {
    explicitSplitAfter.value = copy.length
  }
  void runPreview()
}

async function saveEditsToSavedBoxPlaylist(): Promise<void> {
  const bridge = window.mousaOne
  if (!bridge || activeSourceKind.value !== 'saved_box' || !activePlaylistId.value || !activePlaylistRevision.value) return
  editingSaved.value = true
  error.value = ''
  notice.value = ''
  try {
    const res = await bridge.updateSavedPlaylist({
      playlistId: activePlaylistId.value,
      expectedPlaylistRevision: activePlaylistRevision.value,
      title: activeTitle.value.trim() || '未命名磁带歌单',
      tracks: activeTracks.value.map((t) => ({
        trackId: t.trackId,
        versionId: t.versionId ?? '',
        contentRevision: t.contentRevision ?? '',
        title: t.title ?? t.trackId,
        artists: [...(t.artists ?? [])],
        album: t.album ?? '',
        durationMs: t.durationMs ?? null,
      })),
    })
    if (!mountedAlive) return
    activePlaylistRevision.value = res.playlist.playlistRevision
    notice.value = `已保存歌单修改（修订 ${res.playlist.playlistRevision}），不会影响已送录的录音草稿或实录档案。`
    await loadPlaylists()
  } catch (err) {
    if (mountedAlive) error.value = err instanceof Error ? err.message : '保存个人歌单修改失败。'
  } finally {
    if (mountedAlive) editingSaved.value = false
  }
}

function draftOperationIdForCurrentIntent(openInWorkbench: boolean): string {
  const fp = JSON.stringify({
    title: activeTitle.value.trim() || 'Mac 配带精选',
    len: effectiveRequestedLength.value,
    split: splitMode.value === 'explicit' ? explicitSplitAfter.value : null,
    pref: preferredCollection.value,
    mode: openInWorkbench ? 'submit_for_recording' : 'save_draft',
    tracks: activeTracks.value.map((t) => `${t.trackId}|${t.versionId ?? ''}|${t.contentRevision ?? ''}`),
  })
  if (currentDraftOpId && currentDraftOpFingerprint === fp) {
    return currentDraftOpId
  }
  currentDraftOpFingerprint = fp
  currentDraftOpId = `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
  return currentDraftOpId
}

async function submitDraft(openInWorkbench: boolean): Promise<void> {
  const bridge = window.mousaOne
  if (!bridge) return
  if (openInWorkbench ? !canImportWorkbench.value : !canSaveDraft.value) return
  if (openInWorkbench && overWorkbenchLimit.value) {
    error.value = `当前共 ${activeTracks.value.length} 首，超出 Mac 录音工作台单次导入上限（${WORKBENCH_SINGLE_IMPORT_LIMIT} 首），请先删减或分盘，未进行部分导入。`
    return
  }
  const previewSeqAtSubmit = previewRequestSeq
  saving.value = true
  error.value = ''
  notice.value = ''
  try {
    const clientOperationId = draftOperationIdForCurrentIntent(openInWorkbench)
    const created = await bridge.createTapeDraft({
      clientOperationId,
      title: activeTitle.value.trim() || 'Mac 配带精选',
      format: 'cassette',
      tapeLengthMinutes: effectiveRequestedLength.value,
      mode: openInWorkbench ? 'submit_for_recording' : 'save_draft',
      ...(splitMode.value === 'explicit' ? { explicitSplitAfter: explicitSplitAfter.value } : { explicitSplitAfter: null }),
      ...(preferredCollection.value ? { preferredCollection: preferredCollection.value } : { preferredCollection: null }),
      ...(activePlaylistId.value ? { sourcePlaylistId: activePlaylistId.value } : {}),
      ...(activePlaylistRevision.value ? { sourcePlaylistRevision: activePlaylistRevision.value } : {}),
      tracks: activeTracks.value,
    })
    if (!mountedAlive) return
    if (previewSeqAtSubmit === previewRequestSeq) {
      planResult.value = created.plan
      planStale.value = false
    }
    emit('draft-created', created.draft.draftId)
    if (openInWorkbench) {
      if (created.plan.fit === 'overflow') {
        error.value = '当前曲序超出目标带长容量，已保存为待调整草稿，未导入录音工作台。'
        return
      }
      const imported = await bridge.confirmDraftToWorkbench({
        draftId: created.draft.draftId,
        userConfirmed: true,
      })
      if (!mountedAlive) return
      notice.value = `已导入 Mac 录音工作台（共 ${imported.trackCount} 首），保留原曲序与配带意图，未占用或扣减任何库存、未启动录音或印刷。`
      emit('open-workbench-draft', imported.macMasterDraftId)
    } else {
      notice.value = `已保存配带草稿「${created.draft.title}」（只读选带，未预留库存、未启动录音）。`
    }
  } catch (err) {
    if (mountedAlive) error.value = err instanceof Error ? err.message : '保存配带草稿失败。'
  } finally {
    if (mountedAlive) saving.value = false
  }
}

// Clear incompatible preferred collection when manually switching tape length!
watch([lengthMode, presetLength, customLengthInput], () => {
  if (
    preferredCollection.value?.lengthMinutes !== undefined
    && preferredCollection.value?.lengthMinutes !== null
    && lengthMode.value !== 'auto'
    && effectiveRequestedLength.value !== null
    && preferredCollection.value.lengthMinutes !== effectiveRequestedLength.value
  ) {
    preferredCollection.value = null
  }
  if (activeTracks.value.length) {
    invalidatePreview()
    if (!customLengthError.value && !splitError.value) {
      void runPreview()
    }
  }
})

watch([splitMode, explicitSplitAfter], () => {
  if (activeTracks.value.length) {
    invalidatePreview()
    if (!customLengthError.value && !splitError.value) {
      void runPreview()
    }
  }
})

watch([availableOnlyFilter, lengthFilter], () => {
  void loadCollectionTapes(false)
})

onMounted(async () => {
  mountedAlive = true
  await Promise.all([loadPlaylists(), loadCollectionTapes(false)])
  if (!mountedAlive) return
  if (props.initialPlaylist) {
    activeSourceKind.value = props.initialPlaylist.sourceKind
    activePlaylistId.value = props.initialPlaylist.playlistId
    activePlaylistRevision.value = props.initialPlaylist.playlistRevision
    activeTitle.value = props.initialPlaylist.title
    activeTracks.value = props.initialPlaylist.tracks.map((t) => ({ ...t }))
    selectedSourceKey.value = `${props.initialPlaylist.sourceKind === 'saved_box' ? 'saved' : 'personal'}:${props.initialPlaylist.playlistId}`
    await runPreview()
  }
})

onUnmounted(() => {
  mountedAlive = false
  ++sourceRequestSeq
  ++previewRequestSeq
  ++collectionRequestSeq
})
</script>

<template>
  <section class="tape-matcher-panel" data-component="TapeCollectionMatcherPanel" aria-label="精选集匹配我的磁带">
    <header class="matcher-header">
      <div>
        <h3>精选集匹配「我的磁带」</h3>
        <p class="matcher-sub">Mac 独立完成选带、原序分面与余量核对，并衔接录音工作台与 J-Card（无需开启 Mousa One 同步）。查看、试排与保存绝不预留或扣减库存。</p>
      </div>
      <button type="button" class="secondary-btn" @click="emit('close')">关闭</button>
    </header>

    <p v-if="error" role="alert" class="matcher-alert error">{{ error }}</p>
    <p v-if="notice" role="status" class="matcher-alert ok">{{ notice }}</p>
    <p v-if="overWorkbenchLimit" role="alert" class="matcher-alert error">
      当前共 {{ activeTracks.length }} 首，超出 Mac 录音工作台单次导入上限（{{ WORKBENCH_SINGLE_IMPORT_LIMIT }} 首）。可先试排或保存配带草稿，导入前请先删减曲目或分盘，绝不部分导入。
    </p>

    <div class="matcher-row">
      <label class="matcher-field">
        <span>选择精选集 / 已保存磁带歌单</span>
        <select :value="selectedSourceKey" :disabled="loadingSources" @change="selectSource(($event.target as HTMLSelectElement).value)">
          <option value="">请选择一个个人歌单或已保存磁带歌单…</option>
          <optgroup v-if="personalPlaylists.length" label="Mac 个人歌单">
            <option v-for="pl in personalPlaylists" :key="`p:${pl.playlistId}`" :value="`personal:${pl.playlistId}`">
              {{ pl.title }}（{{ pl.trackCount }} 首）
            </option>
          </optgroup>
          <optgroup v-if="savedBoxPlaylists.length" label="已保存的磁带歌单（支持多版与重复曲位）">
            <option v-for="pl in savedBoxPlaylists" :key="`s:${pl.playlistId}`" :value="`saved:${pl.playlistId}`">
              {{ pl.title }}（{{ pl.trackCount }} 首 · 修订 {{ pl.playlistRevision }}）
            </option>
          </optgroup>
        </select>
      </label>

      <label class="matcher-field">
        <span>草稿 / 歌单标题</span>
        <input v-model="activeTitle" type="text" maxlength="200" placeholder="例如：深夜自录 C74 精选" />
      </label>
    </div>

    <div class="matcher-section">
      <div class="section-head">
        <strong>整盒标称时长（1–360 分钟）</strong>
        <span class="muted">不按年代猜测；绝不覆盖你的手选带长</span>
      </div>
      <div class="length-pills" role="group" aria-label="选择磁带时长">
        <button type="button" :class="{ active: lengthMode === 'auto' }" @click="lengthMode = 'auto'">交给 Mac 建议</button>
        <button
          v-for="len in COMMON_LENGTHS"
          :key="len"
          type="button"
          :class="{ active: lengthMode === 'preset' && presetLength === len }"
          @click="lengthMode = 'preset'; presetLength = len"
        >C{{ len }}</button>
        <button type="button" :class="{ active: lengthMode === 'custom' }" @click="lengthMode = 'custom'">其他时长</button>
        <input
          v-if="lengthMode === 'custom'"
          v-model="customLengthInput"
          type="number"
          min="1"
          max="360"
          step="1"
          class="custom-len-input"
          aria-label="自定义整盒标称分钟数"
        />
      </div>
      <p v-if="customLengthError" role="alert" class="matcher-alert error">{{ customLengthError }}</p>

      <div class="split-row">
        <label><input v-model="splitMode" type="radio" value="auto" /> 自动原序分面</label>
        <label><input v-model="splitMode" type="radio" value="explicit" /> 手动指定翻面点</label>
        <label v-if="splitMode === 'explicit' && activeTracks.length > 0" class="inline-num">
          第
          <input v-model.number="explicitSplitAfter" type="number" min="1" :max="Math.max(1, activeTracks.length)" />
          首后翻到 B 面
        </label>
      </div>
      <p v-if="splitError" role="alert" class="matcher-alert error">{{ splitError }}</p>
    </div>

    <div class="matcher-grid">
      <div class="matcher-col">
        <div class="section-head">
          <strong>我的磁带（只读库存 · 可预留空白 {{ totalAvailableBlankCopies }} 盘）</strong>
          <div class="filter-bar">
            <label><input v-model="availableOnlyFilter" type="checkbox" /> 仅看可用空白带</label>
            <input v-model="lengthFilter" type="number" min="1" max="360" placeholder="按带长筛选" class="len-filter-input" />
          </div>
        </div>
        <p v-if="!collectionAuthorized && !loadingCollection" class="muted">当前成员无权查看实物收藏或收藏库暂未启用，仍可自由手填带长试排。</p>
        <p v-else-if="loadingCollection" class="muted">正在读取「我的磁带」只读库存…</p>
        <template v-else>
          <ul class="collection-list">
            <li
              v-for="item in collectionItems"
              :key="item.candidateId"
              class="collection-item"
              :class="{
                selected: preferredCollection?.modelId === item.modelId && preferredCollection?.skuId === item.skuId,
                disabled: !item.selectableForRecording,
              }"
              @click="chooseCollectionCandidate(item)"
            >
              <div class="item-main">
                <strong>{{ item.brand }} {{ item.name }}</strong>
                <span class="badge">{{ item.lengthMinutes !== null ? `C${item.lengthMinutes}` : '带长未知' }} · Type {{ item.tapeType }}</span>
              </div>
              <div class="item-meta">
                <span>可预留 {{ item.counts.reservableCount }} / 实有 {{ item.counts.ownedTotal }}（已拆 {{ item.counts.openedBlank }} · 未拆 {{ item.counts.sealedBlank }}）</span>
                <small>{{ protectionLabel(item.protectionState) }}<template v-if="item.reasons.length"> · {{ item.reasons.join('；') }}</template></small>
              </div>
            </li>
          </ul>
          <div v-if="collectionHasMore && collectionNextCursor" class="collection-pager">
            <button
              type="button"
              class="secondary-btn"
              :disabled="loadingMoreCollection || loadingCollection"
              @click="loadCollectionTapes(true)"
            >{{ loadingMoreCollection ? '正在加载更多…' : `继续加载更多（已显示 ${collectionItems.length} / ${collectionFilteredTotal}）` }}</button>
          </div>
        </template>
      </div>

      <div class="matcher-col">
        <div class="section-head">
          <strong>原序分面与每面余量（估算预排）</strong>
          <span v-if="planResult && !planStale" class="badge" :class="planResult.fit">
            {{ planResult.fit === 'fits' ? '分面通过' : planResult.fit === 'overflow' ? '超出容量（需调整）' : '含待核实音源' }}
          </span>
        </div>

        <p v-if="planning" class="muted">正在按原曲序计算分面与余量…</p>
        <div v-else-if="planResult && !planStale" class="plan-box">
          <p class="plan-summary">
            有效带长：<strong>{{ planResult.effectiveTapeLengthMinutes !== null ? `C${planResult.effectiveTapeLengthMinutes}` : '待定' }}</strong>
            <template v-if="planResult.recommendedTapeLengthMinutes !== null"> · 建议：C{{ planResult.recommendedTapeLengthMinutes }}</template>
            · {{ planResult.canRecordWithCurrentStock ? '当前收藏有可用空白带' : '当前收藏无匹配空白带（仅作建议）' }}
          </p>
          <p v-if="planResult.preferredCandidateEvaluation" class="muted">
            所选型号复核：{{ planResult.preferredCandidateEvaluation.brand }} {{ planResult.preferredCandidateEvaluation.name }}
            （{{ protectionLabel(planResult.preferredCandidateEvaluation.protectionState) }}<template v-if="planResult.preferredCandidateEvaluation.reasons.length"> · {{ planResult.preferredCandidateEvaluation.reasons.join('；') }}</template>）
          </p>

          <div class="sides-grid">
            <div v-for="side in planResult.sides" :key="side.side" class="side-card">
              <div class="side-head">
                <strong>{{ side.side }} 面（{{ side.trackPositions.length }} 首）</strong>
                <span>已用 {{ formatMs(side.totalDurationMs) }} / 容量 {{ formatMs(side.capacityMs) }}</span>
              </div>
              <small v-if="side.overflowMs > 0" class="overflow-text">超出 {{ formatMs(side.overflowMs) }}</small>
              <small v-else class="remaining-text">余量 {{ formatMs(side.remainingMs) }}</small>
            </div>
          </div>

          <ul v-if="planResult.adjustmentSuggestions?.length" class="suggestions">
            <li v-for="(s, idx) in planResult.adjustmentSuggestions" :key="idx">{{ s }}</li>
          </ul>
        </div>
        <p v-else class="muted">请先选择歌单查看原序分面、每面占用与余量。</p>

        <div v-if="activeTracks.length" class="tracks-preview">
          <div class="section-head">
            <strong>当前曲序（{{ activeTracks.length }} 首 · 保留原序与重复曲位）</strong>
            <button
              v-if="activeSourceKind === 'saved_box'"
              type="button"
              class="secondary-btn"
              :disabled="editingSaved"
              @click="saveEditsToSavedBoxPlaylist"
            >{{ editingSaved ? '保存中…' : '保存对此个人歌单的修改' }}</button>
          </div>
          <ol class="track-mini-list">
            <li v-for="(tr, idx) in activeTracks" :key="`${idx}:${tr.trackId}:${tr.versionId ?? ''}`">
              <span class="tr-title">{{ idx + 1 }}. {{ tr.title || tr.trackId }}</span>
              <span class="tr-dur">{{ tr.durationMs ? formatMs(tr.durationMs) : '未知' }}</span>
              <span class="tr-ops">
                <button type="button" :disabled="idx === 0" @click="moveTrack(idx, -1)">↑</button>
                <button type="button" :disabled="idx === activeTracks.length - 1" @click="moveTrack(idx, 1)">↓</button>
                <button type="button" :disabled="activeTracks.length <= 1" @click="removeTrack(idx)">删</button>
              </span>
            </li>
          </ol>
        </div>
      </div>
    </div>

    <footer class="matcher-footer">
      <button type="button" class="secondary-btn" :disabled="!canSaveDraft" @click="submitDraft(false)">
        保存配带草稿（仅保存）
      </button>
      <button
        type="button"
        class="primary-btn"
        :disabled="!canImportWorkbench"
        @click="submitDraft(true)"
      >
        {{ saving ? '正在处理…' : '人工确认导入 Mac 录音工作台 →' }}
      </button>
    </footer>
  </section>
</template>

<style scoped>
.tape-matcher-panel {
  margin: 16px 0;
  padding: 16px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.03);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.matcher-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.matcher-header h3 {
  margin: 0;
}
.matcher-sub, .muted {
  margin: 4px 0 0;
  font-size: 12px;
  opacity: 0.78;
}
.matcher-alert {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 13px;
}
.matcher-alert.error {
  background: rgba(235, 87, 87, 0.16);
  border: 1px solid rgba(235, 87, 87, 0.4);
}
.matcher-alert.ok {
  background: rgba(46, 204, 113, 0.14);
  border: 1px solid rgba(46, 204, 113, 0.36);
}
.matcher-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.matcher-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.matcher-field select, .matcher-field input {
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(0, 0, 0, 0.25);
  color: inherit;
}
.matcher-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.length-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.length-pills button {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.length-pills button.active {
  background: rgba(255, 110, 72, 0.24);
  border-color: rgba(255, 110, 72, 0.72);
}
.custom-len-input, .len-filter-input {
  width: 96px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(0, 0, 0, 0.25);
  color: inherit;
}
.split-row {
  display: flex;
  gap: 14px;
  align-items: center;
  flex-wrap: wrap;
  font-size: 13px;
}
.inline-num input {
  width: 60px;
  margin: 0 4px;
}
.matcher-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
  gap: 14px;
}
.matcher-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.filter-bar {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 12px;
}
.collection-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 280px;
  overflow-y: auto;
}
.collection-pager {
  display: flex;
  justify-content: center;
  padding-top: 4px;
}
.collection-item {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  cursor: pointer;
}
.collection-item.selected {
  border-color: rgba(255, 110, 72, 0.8);
  background: rgba(255, 110, 72, 0.12);
}
.collection-item.disabled {
  opacity: 0.56;
  cursor: not-allowed;
}
.item-main, .item-meta {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  flex-wrap: wrap;
}
.plan-box {
  padding: 10px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.plan-summary {
  margin: 0;
  font-size: 13px;
}
.sides-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
}
.side-card {
  padding: 8px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.04);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.side-head {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
}
.remaining-text {
  color: #7ee2a8;
}
.overflow-text {
  color: #ff8c8c;
}
.suggestions {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
}
.track-mini-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 180px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.track-mini-list li {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  padding: 4px 6px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.03);
}
.tr-title {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tr-ops {
  display: flex;
  gap: 4px;
}
.matcher-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}
.badge {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.1);
}
.badge.fits {
  background: rgba(46, 204, 113, 0.22);
}
.badge.overflow {
  background: rgba(235, 87, 87, 0.24);
}
</style>
